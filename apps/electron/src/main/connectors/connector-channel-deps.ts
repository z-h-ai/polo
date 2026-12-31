/**
 * POO-513 U6 — the MAIN-PROCESS ConnectorChannelDeps implementation
 * (Plan §1.3): the owner-gate knowledge + the transitional unbound-target
 * resolver + the PAGE-03 first-inbound flag, bridging the messaging gateway
 * (workspace-scoped) onto the connector instance store (account×space
 * scoped) and pushing `connectors:changed` on every row mutation.
 *
 * Platform identity mapping: the GATEWAY speaks messaging platform ids
 * ('lark', 'wechat', …); the connector store speaks CATALOG ids ('feishu',
 * 'wechat', …). Every row read/write here goes through
 * {@link gatewayPlatformToConnectorId} — 'lark' ↔ 'feishu', everything else
 * is identity.
 *
 * The transitional resolver (POO-514 前的临时语义 — Plan §1.3 ④): where an
 * owner's free-text message lands when its channel has NO binding:
 *   ① the space's settled DEFAULT-PROJECT marker
 *      (getDefaultProjectEntry — the DEVICE-LOCAL preferences.json marker;
 *      readable without a request-context token, which is exactly why
 *      pmEnsureDefaultProject itself must NEVER be called from this path —
 *      it re-proves a trusted scope that messaging turns don't have);
 *   ② no marker → the most recent session of the space carries a projectId;
 *   ③ a projectId → sessionManager.createSession(workspaceId, { projectId })
 *      (the generic create path; only the projectId rides in — SessionManager
 *      derives everything else itself);
 *      no projectId at all → null.
 *   A space that is not the CURRENTLY ACTIVE space answers null too (the
 *   gateway replies the package's targetUnavailable sentence — the
 *   scopeInactive distinction intentionally does NOT exist at this seam:
 *   §1.3 says resolver-null → targetUnavailable, and one honest sentence
 *   covers both).
 */

import { getDefaultProjectEntry } from '@polo-ai/shared/config/default-project-entry'
import { createProductSpaceContextKey } from '@polo-ai/shared/product-spaces'
import { CONNECTOR_PACKAGES, type ConnectionInstance, type ConnectorId } from '@polo-ai/shared/connectors'
import { readConnectorInstances, upsertConnectorInstance } from '@polo-ai/shared/connectors/storage'
import type { RpcServer } from '@polo-ai/server-core/transport'
import { pushTyped } from '@polo-ai/server-core/transport'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { ISessionManager } from '@polo-ai/server-core/handlers'
import type { ConnectorChannelDeps, ConnectorInboundMediaPort, FrontDeskRouteContext, PlatformAdapter, PlatformType } from '@polo-ai/messaging-gateway'
import { isFrontDeskGesturePhrase } from '@polo-ai/server-core/messaging-front-desk'
import { ownerClaimCodeStore, type ClaimCodeScope } from './owner-claim-codes'
import { listVisibleProjectsForScope } from '@polo-ai/server-core/project-members/project-context-resolver'

/** Gateway platform id → connector store catalog id ('lark' ↔ 'feishu'). */
export function gatewayPlatformToConnectorId(platform: PlatformType): ConnectorId | null {
  if (platform === 'lark') return 'feishu'
  if (platform === 'telegram' || platform === 'whatsapp') return null
  return platform
}

export interface ConnectorChannelHost {
  /** Push transport for the connectors:changed fan-out. */
  server: RpcServer
  /** Session creation + the recent-session lookup (level ③ / ②). */
  sessionManager: ISessionManager
  /**
   * workspaceId → the account+ProductSpace whose card owns this gateway
   * channel (the wechatWorkspaceSpaces map + the handler's last-known fence
   * cache). SYNC on purpose: §1.3's `isManaged` is a SYNC member and the
   * inbound chain consults it per message. Null → the workspace is unknown
   * to the connector store; nothing is managed there.
   */
  resolveScope(workspaceId: string): { accountId: string; productSpaceId: string } | null
  /** The CURRENTLY ACTIVE product space id (runtime fence), or null. */
  getActiveProductSpaceId(): Promise<string | null>
  /** The CURRENTLY ACTIVE account+space pair (runtime fence), or null. */
  getActiveScope(): Promise<{ accountId: string; productSpaceId: string } | null>
  /** POO-514 V9: the workspace id for deep-link URLs (null when unknown). */
  getActiveWorkspaceId?: () => Promise<string | null>
  /**
   * POO-514 V7: the platform adapter accessor — the front desk's 'replied'
   * decisions are delivered BY THIS CONTROLLER through the platform's own
   * adapter (易错六处 #3: the front desk never touches adapters).
   */
  getAdapter(workspaceId: string, platform: PlatformType): PlatformAdapter | null
  /**
   * POO-665 U6: the platform's inbound media port (download + quote fetch).
   * null/absent = no media surface — the gateway's enrichment stage passes
   * messages through unchanged.
   */
  getInboundMediaPort?(workspaceId: string, platform: PlatformType): ConnectorInboundMediaPort | null
}

/** Read one scope's row for a gateway platform (null when unconnected). */
function readRow(
  scope: { accountId: string; productSpaceId: string },
  platform: PlatformType,
): ConnectionInstance | null {
  const connectorId = gatewayPlatformToConnectorId(platform)
  if (!connectorId) return null
  try {
    return readConnectorInstances(scope.accountId, scope.productSpaceId)
      .find(row => row.connectorId === connectorId) ?? null
  } catch {
    // Unreadable store — nothing is managed there.
    return null
  }
}

export function createConnectorChannelDeps(host: ConnectorChannelHost): ConnectorChannelDeps {
  // POO-513 U8: the active-space check rides a FUNCTION VARIABLE so
  // setConnectorChannelDeps callers (e.g. the e2e harness overriding the
  // fence check) can replace it via setActiveSpaceResolver.
  let getActiveSpaceId: () => Promise<string | null> = () => host.getActiveProductSpaceId()
  let getActiveScope: () => Promise<{ accountId: string; productSpaceId: string } | null> = () => host.getActiveScope()
  const pushChanged = (scope: { accountId: string; productSpaceId: string }): void => {
    try {
      const instances = readConnectorInstances(scope.accountId, scope.productSpaceId)
      pushTyped(host.server, RPC_CHANNELS.connectors.CHANGED, { to: 'all' }, {
        accountId: scope.accountId,
        productSpaceId: scope.productSpaceId,
        instances,
      })
    } catch {
      // The store vanished mid-push — the next GET re-syncs.
    }
  }

  /** Merge-write owner/messaging onto the row (never a blind overwrite). */
  const mergeRowFields = (
    scope: { accountId: string; productSpaceId: string },
    platform: PlatformType,
    patch: { owner?: ConnectionInstance['owner']; messaging?: ConnectionInstance['messaging'] },
  ): ConnectionInstance[] => {
    const connectorId = gatewayPlatformToConnectorId(platform)
    if (!connectorId) throw new Error('CONNECTORS_ID_INVALID')
    const existing = readConnectorInstances(scope.accountId, scope.productSpaceId)
      .find(row => row.connectorId === connectorId)
    const next: ConnectionInstance = {
      connectorId,
      status: existing?.status ?? 'connected',
      ...(existing?.connectedAt ? { connectedAt: existing.connectedAt } : {}),
      ...(existing?.error ? { error: existing.error } : {}),
      // 读旧合并（U8 收尾修复）：patch 不带 owner 时保留已有主人 —— 否则
      // onOwnerMessageAccepted 的 messaging 标志会把认主结果整个抹掉
      // （e2e C8 的主人消息落标志后，同通道立刻退化为陌生人）。
      ...(patch.owner
        ? { owner: patch.owner }
        : existing?.owner
          ? { owner: existing.owner }
          : {}),
      ...(patch.messaging ? { messaging: patch.messaging } : {}),
    }
    return upsertConnectorInstance(scope.accountId, scope.productSpaceId, next)
  }

  const depsObj: ConnectorChannelDeps = {
    // §1.3 member 1 — managed = a connected row exists for this platform.
    // SYNC (§1.3 signature): the gateway's inbound chain asks this per
    // message; row reads are sync fs.
    isManaged(workspaceId, platform) {
      const scope = host.resolveScope(workspaceId)
      if (!scope) return false
      const row = readRow(scope, platform)
      return row?.status === 'connected'
    },

    // §1.3 member 2 — the row's owner ids ([] = unclaimed).
    async getOwnerIds(workspaceId, platform) {
      const scope = host.resolveScope(workspaceId)
      if (!scope) return []
      return readRow(scope, platform)?.owner?.ids ?? []
    },

    // §1.3 member 3 — redeem the claim code; success promotes the sender to
    // row owner (source 'claim_code') and pushes the new row.
    async redeemClaimCode(workspaceId, platform, senderId, code) {
      const scope = host.resolveScope(workspaceId)
      if (!scope) return false
      const connectorId = gatewayPlatformToConnectorId(platform)
      if (!connectorId) return false
      const row = readRow(scope, platform)
      // A claimed row never re-redeems (the gateway already routes owner
      // messages around the claim branch; defense in depth here too).
      if (!row || row.status !== 'connected' || row.owner !== undefined) return false
      const claimScope: ClaimCodeScope = {
        accountId: scope.accountId,
        productSpaceId: scope.productSpaceId,
        connectorId,
      }
      if (!ownerClaimCodeStore.redeem(claimScope, senderId, code)) {
        // N4（修复轮 2）: the wrong-attempt cap just VOIDED the live code —
        // push connectors:changed so the pairing dialog re-requests a fresh
        // one (the
        // counter reset with the void, so the next code starts clean).
        if (ownerClaimCodeStore.consumeVoidedFlag(claimScope)) {
          try {
            pushChanged(scope)
          } catch {
            // The store vanished mid-push — the next GET re-syncs.
          }
        }
        return false
      }
      mergeRowFields(scope, platform, {
        owner: { ids: [senderId], source: 'claim_code', claimedAt: new Date().toISOString() },
      })
      pushChanged(scope)
      return true
    },

    // §1.3 member 4 — the transitional unbound-target resolver.
    async resolveUnboundTarget(workspaceId, platform, _msg) {
      const scope = host.resolveScope(workspaceId)
      if (!scope) return null
      // 空间不是当前活动空间：no transitional session may be born into a
      // background space — the gateway answers targetUnavailable (the
      // scopeInactive distinction deliberately does NOT exist at this seam).
      const active = await getActiveSpaceId()
      if (!active || active !== scope.productSpaceId) return null

      const connectorId = gatewayPlatformToConnectorId(platform)
      if (!connectorId) return null
      const contextKey = createProductSpaceContextKey(
        scope.accountId as never,
        scope.productSpaceId as never,
      )

      // ① the device-local default-project marker (no trusted token needed).
      const marker = getDefaultProjectEntry(contextKey)
      const markerProjectId = marker?.defaultProjectId ?? null

      // ② no marker → the most recent session of this space carries the
      //    project the user actually works in.
      let projectId = markerProjectId
      if (!projectId) {
        try {
          // "最近会话的项目": the NEWEST lastMessageAt wins (getSessions
          // order is not contractual — sort defensively here).
          const sessions = [...host.sessionManager.getSessions(workspaceId)]
            .sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))
          for (const sessionRow of sessions) {
            const candidate = (sessionRow as { projectId?: string }).projectId
            if (candidate) {
              projectId = candidate
              break
            }
          }
        } catch {
          // Listing failed → fall through to null (targetUnavailable).
        }
      }
      if (!projectId) return null

      // ③ create the transitional session (ONLY the projectId rides in).
      try {
        const created = await host.sessionManager.createSession(workspaceId, { projectId })
        return created?.id ?? null
      } catch {
        // Creation refused (guard rails, personal-space projectId, …) → the
        // honest targetUnavailable, never a fabricated session.
        return null
      }
    },

    // §1.3 member 5 — PAGE-03 首条标志: the FIRST accepted owner message
    // stamps messaging.firstInboundAt (read-old-merge write; the field only
    // ever disappears together with the whole row). Idempotent per row: the
    // stamp is written once and never overwritten.
    onOwnerMessageAccepted(workspaceId, platform, _msg) {
      void (async () => {
      const scope = host.resolveScope(workspaceId)
      if (!scope) return
      const row = readRow(scope, platform)
      if (!row || row.status !== 'connected') return
      if (row.messaging?.firstInboundAt) return
      try {
        const instances = mergeRowFields(scope, platform, {
          messaging: { state: 'ready', firstInboundAt: new Date().toISOString() },
        })
        pushChanged(scope)
        void instances
      } catch {
        // The store vanished — the next accepted message re-tries.
      }
      })()
    },

    // §1.3-additive — the package-declared fixed replies (U4's recommended
    // source: read straight from CONNECTOR_PACKAGES; 'lark' ↔ 'feishu').
    getMessagingCopy(_workspaceId, platform) {
      const packageId = platform === 'lark' ? 'feishu' : platform
      const pkg = CONNECTOR_PACKAGES.find(candidate => candidate.id === packageId)
      return pkg?.components.messaging?.copy ?? null
    },

    // POO-514 V7 — the FRONT DESK delegation. The controller sends the
    // decision's reply text through the platform adapter (问句由前台层直发 →
    // 返回结构让网关发) and maps the FrontDeskDecision onto the gateway's
    // locked V1 Decision surface; 'passthrough' passes through unchanged so
    // the gateway falls back to its legacy chain.
    // POO-665: the merge batch's media face (attachments/quoteLine/notes)
    // passes through so the front desk can land it; a 'session' decision
    // carries the composed landing TEXT (the gateway's pipeline delivers it
    // together with the media) and may carry an ack `reply` (the correction).
    async routeWithFrontDesk(workspaceId, platform, msg, ctx: FrontDeskRouteContext) {
      const frontDesk = host.sessionManager.frontDesk
      if (!frontDesk) return { kind: 'passthrough' }
      const scope = host.resolveScope(workspaceId)
      const sourceTag = gatewayPlatformToConnectorId(platform) ?? platform
      const decision = await frontDesk.routeMessage({
        sourceTag,
        channelKey: `${platform}:${msg.channelId}`,
        text: msg.text,
        ...(msg.quotedText !== undefined ? { quotedText: msg.quotedText } : {}),
        ...(msg.attachments !== undefined ? { attachments: msg.attachments } : {}),
        ...(msg.quoteLine !== undefined ? { quoteLine: msg.quoteLine } : {}),
        ...(msg.attachmentNotes !== undefined ? { attachmentNotes: msg.attachmentNotes } : {}),
        ctx,
      })
      if (decision.kind === 'replied') {
        // The controller delivers the reply text through the platform adapter
        // (问句由前台层直发 → 返回结构让网关发). No adapter (registry gap) →
        // the reply is honestly dropped — never a fabricated delivery.
        if (decision.reply) {
          const adapter = host.getAdapter(workspaceId, platform)
          await adapter?.sendText(msg.channelId, decision.reply.text, {
            ...(msg.threadId !== undefined ? { threadId: msg.threadId } : {}),
          })
        }
        // 修复轮（P1-1）: the landing rides the mapped decision — the gateway
        // keeps the reply-delivery binding (and releases a stale pin, ROUTE-14).
        // POO-664 r2: `dispatched` passes through AS-IS (absent stays absent —
        // the gateway reads the absent shape as an old front desk); `replySent`
        // is true ONLY when a reply text actually went out on the platform.
        return {
          kind: 'replied',
          ...(decision.landedSessionId !== undefined ? { landedSessionId: decision.landedSessionId } : {}),
          ...(decision.dispatched !== undefined ? { dispatched: decision.dispatched } : {}),
          ...(decision.reply ? { replySent: true } : {}),
        }
      }
      if (decision.kind === 'passthrough') return { kind: 'passthrough' }
      if (decision.kind === 'unavailable') return { kind: 'unavailable' }
      // POO-665: the attachment-bearing landing. The ack reply (纠正的「好，
      // 转到…」) goes out FIRST (same controller-delivered discipline as
      // 'replied'); the gateway then delivers text+media through sendToSession.
      if (decision.reply !== undefined) {
        const adapter = host.getAdapter(workspaceId, platform)
        await adapter?.sendText(msg.channelId, decision.reply, {
          ...(msg.threadId !== undefined ? { threadId: msg.threadId } : {}),
        })
      }
      return {
        kind: 'session',
        sessionId: decision.sessionId,
        ...(decision.pin !== undefined ? { pin: decision.pin } : {}),
        ...(decision.text !== undefined ? { text: decision.text } : {}),
      }
    },

    // POO-514 V7 — the 来源行 ({项目名} › {会话标题}). The deep link lands
    // with V9; this seam returns text only for now.
    async getSessionSourceLine(sessionId, _platform) {
      const session = await host.sessionManager.getSession(sessionId)
      const projectId = (session as { projectId?: string } | null)?.projectId
      if (!session?.name || !projectId) return null
      const scope = await getActiveScope()
      if (!scope) return null
      const projects = await listVisibleProjectsForScope({ accountId: scope.accountId, productSpaceId: scope.productSpaceId })
      const project = projects?.find(candidate => candidate.id === projectId)
      if (!project) return null
      // POO-514 V9: the deep link URL — the renderer switches to the project
      // AND opens the session in one navigation. Requires the workspace id.
      const workspaceId = await host.getActiveWorkspaceId?.() ?? null
      const linkUrl = workspaceId
        ? `poloai://workspace/${encodeURIComponent(workspaceId)}/project/${encodeURIComponent(projectId)}/session/${encodeURIComponent(sessionId)}`
        : undefined
      return { text: `${project.name} › ${session.name}`, ...(linkUrl !== undefined ? { linkUrl } : {}) }
    },

    // POO-665 U6 — the platform's inbound media port (delegated to the host;
    // today only the feishu channel carries one).
    getInboundMediaPort(workspaceId, platform) {
      try {
        return host.getInboundMediaPort?.(workspaceId, platform) ?? null
      } catch {
        return null
      }
    },

    // POO-665 U1 — the host's merge-exempt predicate: a FRONT DESK GESTURE
    // must never sit in a merge window (「新开一个」+「帮我写个周报」 in one
    // batch would lose the gesture). OR-ed with the built-ins by the layer.
    isMergeExempt(text) {
      return isFrontDeskGesturePhrase(text)
    },
  }

  // POO-513 U8: attach the setter so callers can replace the active-space
  // check (the e2e harness overrides the fence with its own space).
  ;(depsObj as ConnectorChannelDeps & {
    setActiveSpaceResolver(resolver: () => Promise<string | null>): void
    setActiveScopeResolver(resolver: () => Promise<{ accountId: string; productSpaceId: string } | null>): void
  })
    .setActiveSpaceResolver = (resolver: () => Promise<string | null>) => {
      getActiveSpaceId = resolver
    }
  ;(depsObj as unknown as { setActiveScopeResolver(resolver: () => Promise<{ accountId: string; productSpaceId: string } | null>): void })
    .setActiveScopeResolver = (resolver: () => Promise<{ accountId: string; productSpaceId: string } | null>) => {
      getActiveScope = resolver
    }

  return depsObj as ConnectorChannelDeps & {
    setActiveSpaceResolver(resolver: () => Promise<string | null>): void
  }
}
