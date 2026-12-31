import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import {
  FIRST_INSIGHT_MAX_RUNS_PER_SPACE,
  getSetupEntry,
  getUserNoteEntries,
  getDismissedInsightIds,
  setFirstRunSuggestions,
  updateSetupEntry,
  upsertUserNoteEntry,
} from '@polo-ai/shared/config'
import { listVisibleProjectsForScope } from '@polo-ai/server-core/project-members/project-context-resolver'
import { join } from 'node:path'
import type { RpcServer } from '@polo-ai/server-core/transport'
import { pushTyped } from '@polo-ai/server-core/transport'
// Catalog guards come from the renderer-safe barrel; the node-only instance
// storage rides its own subpath (never pulled into the renderer bundle).
import { CONNECTOR_PACKAGES, getConnectorCatalogEntry, isAnyConnectorId, isConnectorId, isMessagingConnectorId, isToolConnectorId, type AnyConnectorId, type ConnectionInstance, type ConnectorConnectFailureReason, type ConnectorFailureDetail, type ConnectorId, type ToolConnectorId } from '@polo-ai/shared/connectors'
import { readConnectorInstances, readConnectorSpaces, removeConnectorInstance, upsertConnectorInstance } from '@polo-ai/shared/connectors/storage'
import { cancelToolOAuth, connectTool, startToolOAuth } from '../connectors/tool-connector-flow'
import { getCredentialManager } from '@polo-ai/shared/credentials'
import { writeDiagEvent } from '@polo-ai/shared/diagnostics'
import type { WechatEventSubscriber } from '@polo-ai/messaging-gateway'
import { getDingtalkConnectorDriver } from '../connectors/dingtalk-data-plane'
import type { DingtalkConnectSession } from '../connectors/dingtalk-driver'
import { getFeishuConnectorDriver } from '../connectors/feishu-data-plane'
import type { FeishuConnectSession } from '../connectors/feishu-driver'
import { getWecomConnectorDriver } from '../connectors/wecom-data-plane'
import { getWecomChannelOrchestrator } from '../connectors/wecom-channel-orchestrator'
import type { PlatformType } from '@polo-ai/messaging-gateway'
import { parseWecomCredentialValue, type WecomConnectSession, type WecomCredentials, type WecomQrPairingSession } from '../connectors/wecom-driver'
import { createProductSpaceContextKey } from '@polo-ai/shared/product-spaces'
import { createConnectorChannelDeps, gatewayPlatformToConnectorId } from '../connectors/connector-channel-deps'
import { ownerClaimCodeStore } from '../connectors/owner-claim-codes'
import { getFeishuChannelOrchestrator } from '../connectors/feishu-channel-orchestrator'
import type { ConnectorAuthFlow } from '@polo-ai/shared/connectors'
import type { HandlerDeps } from './handler-deps'
import { deriveTrustedScopeTriple, type TrustedScopeTriple } from './tab-browser'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.connectors.GET,
  RPC_CHANNELS.connectors.CONNECT,
  RPC_CHANNELS.connectors.DISCONNECT,
  RPC_CHANNELS.connectors.CLAIM_CODE,
  // POO-635 card B: the 应用连接 (tool connector) RPC family.
  RPC_CHANNELS.connectors.CONNECT_TOOL,
  RPC_CHANNELS.connectors.START_TOOL_OAUTH,
  RPC_CHANNELS.connectors.CANCEL_TOOL_OAUTH,
] as const

export interface ConnectorHandlerDeps {
  windowManager?: HandlerDeps['windowManager']
  /** POO-486 U4: the WeChat channel lives in the workspace messaging gateway. */
  messagingRegistry?: HandlerDeps['messagingRegistry']
  /**
   * POO-513 U6: the session manager — the gateway connector channel's
   * transitional unbound-target resolver (过渡落会话) creates sessions
   * through it; the CLAIM_CODE handler and the boot identity backfill ride
   * the same deps. Optional (headless/test hosts without sessions degrade:
   * the resolver answers null → targetUnavailable).
   */
  sessionManager?: HandlerDeps['sessionManager']
}

/**
 * POO-486 U0/U2/U3/U4 — connector instance handlers (LOCAL_ONLY, GUI group).
 *
 * Scope discipline is the tab-browser/payment one: the trusted
 * account+ProductSpace+Workspace triple is derived Main-side on EVERY call
 * (deriveTrustedScopeTriple); the renderer never names the scope. A signed-out
 * local-account window (null triple) has no connector store — GET answers an
 * empty list and CONNECT/DISCONNECT fail closed (CONNECTORS_SCOPE_REQUIRED).
 *
 * U2/U3/U4: the Feishu, DingTalk, WeCom and WeChat bundles run their REAL
 * flows through their drivers (../connectors/*-driver.ts).
 *
 * P1-5 (review round): a connect flips the row to 'connecting' ONLY AFTER
 * its driver session exists — a synchronous driver failure (CLI missing /
 * session whitelist) fails the RPC with the row untouched, never a stuck
 * spinner. Stale 'connecting' rows from a crash/kill are zeroed at boot
 * (sweepStaleConnectingRows) and every 'connecting' card carries a cancel
 * entry (the renderer's X rides the existing DISCONNECT).
 */

/** Live Feishu device-code sessions, keyed like the instances they flip. */
const pendingFeishuSessions = new Map<string, FeishuConnectSession>()

/** POO-486 U3: live DingTalk device-code sessions, keyed like the instances. */
const pendingDingtalkSessions = new Map<string, DingtalkConnectSession>()

/** POO-486 U3: live WeCom long connections, keyed like the instances. */
const pendingWecomSessions = new Map<string, WecomConnectSession>()

/**
 * POO-486 U4: workspaceId → the account+ProductSpace whose WeChat card
 * started the connect. The gateway channel is workspace-scoped while the
 * market cards are space-scoped; the WeChat event subscription resolves
 * workspace events back onto the right card. Re-seeded at boot from the
 * connector store (P1-6: the in-memory map used to die with the process,
 * leaving restored gateway connections unable to update their cards).
 */
const wechatWorkspaceSpaces = new Map<string, { accountId: string; productSpaceId: string }>()

/**
 * POO-486 U4: gateway `unavailable`/auth-rejection reasons → the shared
 * connect-failure families the renderer's single toast map knows.
 */
function wechatFailureReason(reason: string): ConnectorConnectFailureReason {
  if (reason === 'qr_exhausted') return 'timeout'
  if (reason === 'auth') return 'auth_failed'
  return 'network_error'
}

function clearPendingConnect(key: string): void {
  pendingFeishuSessions.get(key)?.cancel()
  pendingDingtalkSessions.get(key)?.cancel()
  pendingWecomSessions.get(key)?.cancel()
  // POO-486 真机重设计: the WeCom QR pairing session rides the same key —
  // a disconnect during pairing cancels the wizard poll too.
  const parts = key.split('::')
  if (parts.length === 3 && parts[2] === 'wecom') {
    getWecomConnectorDriver().cancelQrPairing(parts[0], parts[1])
  }
}

// ---------------------------------------------------------------------------
// POO-577 U4-B — the connector auth-window close guard
// ---------------------------------------------------------------------------

/**
 * POO-577 U4-B: the close-guard verdict budget. When the user (or the page)
 * closes the auth window mid-flow, the window hides at once and the flow has
 * THIS long to produce its own verdict (已授权 → destroy + continue; nothing
 * → cancel). Plan 附录实测: the page self-closes ~0.44s after「授权」and the
 * flow's own authorization signal lands ≤8s later — 20s is ~2.5x headroom.
 */
export const CONNECT_CLOSE_VERDICT_MS = 20_000
/** The verdict poll cadence (≤1s per the unit brief). */
const CONNECT_CLOSE_POLL_MS = 1_000

/**
 * POO-577 U4-B testability seam: the isolated lane shortens the verdict
 * budget (and its poll cadence) through these setters. Module state is safe
 * here — every *.isolated.ts file runs in its own process, and production
 * never calls the setters.
 */
let connectCloseVerdictMs = CONNECT_CLOSE_VERDICT_MS
let connectClosePollMs = CONNECT_CLOSE_POLL_MS
export function setConnectCloseVerdictForTests(verdictMs: number | null, pollMs?: number): void {
  connectCloseVerdictMs = verdictMs ?? CONNECT_CLOSE_VERDICT_MS
  if (pollMs !== undefined) connectClosePollMs = pollMs
}

interface ConnectorCloseGuardOptions {
  deps: ConnectorHandlerDeps
  connectorId: 'feishu' | 'dingtalk' | 'wecom'
  /** True while the connect flow's own session is still live. */
  stillLive: () => boolean
  /**
   * The flow's OWN authorization signal (Plan 附录实测红线: NO independent
   * auth-status probe — the CLI's config lock starves it mid-flow). The
   * feishu gate additionally reads the session's auth-window-needed flag
   * (复审 2: a 补开页 still waiting for a grant answers FALSE).
   */
  isAuthorized: () => boolean
  /**
   * The timeout verdict (上限仍无授权信号 → 取消): cancel clearPendingConnect-style,
   * put the row back to「+」, never a lastConnectFailure push (U4-D-2). The
   * per-connector cancel diag rides the connector's own funnel (U4-D-1).
   */
  onTimeout: () => void
}

/**
 * Arm the auth window's close guard for one connect flow. The guard runs in
 * the WindowManager's `close` event: while the flow's session is live a
 * close request is taken over (window hides immediately) and the verdict
 * wait starts; once the flow settled (or no guard was armed) closes pass
 * through untouched.
 *
 * Returns the ownership handles the wire's settle `.finally` uses:
 * - `disarm()` — remove the guard ONLY if this flow's registration is still
 *   the current one (复审 3: a residual session's late settle must never tear
 *   down a newer session's guard/window);
 * - `ownsGuard()` — whether this flow's guard is (still) registered.
 */
function armConnectorCloseGuard(options: ConnectorCloseGuardOptions): { disarm: () => void; ownsGuard: () => boolean } {
  const { deps, connectorId, stillLive, isAuthorized, onTimeout } = options
  const wm = deps.windowManager
  if (typeof wm?.setConnectorAuthCloseGuard !== 'function') return { disarm: () => {}, ownsGuard: () => false }
  let verdictWaitStarted = false
  let settled = false
  const windowVisible = (): boolean => {
    try {
      return typeof wm.isConnectorAuthWindowVisible === 'function' && wm.isConnectorAuthWindowVisible(connectorId)
    } catch {
      return false
    }
  }
  const runVerdictWait = async (): Promise<void> => {
    // The budget anchors at the CLOSE (卡文: 至多 20 秒内停止) — the first
    // poll's lead time eats into it, not on top of it (二轮 4③).
    const deadline = Date.now() + connectCloseVerdictMs
    // The window was JUST hidden by the interception (win.hide() runs after
    // the guard returns, in both the real WindowManager and any faithful
    // double) — visibility only counts from the SECOND tick on, so the first
    // tick waits one poll cadence before the loop (复审 1's abort must not
    // fire on the hide itself).
    await new Promise((resolve) => setTimeout(resolve, connectClosePollMs))
    while (!settled && Date.now() < deadline) {
      // The flow settled on its own — the wire's finally owns the window.
      if (!stillLive()) return
      // POO-577 复审 1: the window is BACK on screen (the user re-opened it
      // via「重新打开授权页」, or the driver's automatic page re-issue called
      // openConnectorAuthWindow on the hidden window) — the verdict is off;
      // abort this wait and re-arm for the NEXT genuine close.
      if (windowVisible()) {
        verdictWaitStarted = false
        return
      }
      if (isAuthorized()) {
        // 已授权 → destroy the (hidden) window; the flow continues to green.
        // 复审 2: the guard registration SURVIVES (destroy-without-disarm) —
        // the flow's own settle path disarms it through the token in the
        // wire's `.finally`.
        // POO-577 二轮 3: NOT settled — only the wait is disarmed. The
        // authorization signal is gated by the driver's auth-window-needed
        // flag, so if the 补开页 opens later and the user closes it again, a
        // FRESH verdict arms here and cancels on its budget.
        if (typeof wm.destroyConnectorAuthWindow === 'function') wm.destroyConnectorAuthWindow(connectorId)
        verdictWaitStarted = false
        return
      }
      await new Promise((resolve) => setTimeout(resolve, connectClosePollMs))
    }
    if (settled || !stillLive()) return
    settled = true
    // Timeout verdict: destroy (bypasses the guard) then cancel — the row
    // goes back to「+」with NO failure push, the diag records a user cancel.
    if (typeof wm.destroyConnectorAuthWindow === 'function') wm.destroyConnectorAuthWindow(connectorId)
    onTimeout()
  }
  const guardToken = wm.setConnectorAuthCloseGuard(connectorId, () => {
    if (settled || !stillLive()) return false
    if (!verdictWaitStarted) {
      verdictWaitStarted = true
      void runVerdictWait()
    }
    return true
  })
  const ownsGuard = (): boolean => {
    // POO-577 二轮 4①: a windowManager without the token interface (older
    // test doubles) has exactly ONE registrar — us. Treating that as OWNING
    // keeps the settle-path close behavior correct there; production always
    // has the interface and answers by token.
    if (typeof wm.hasConnectorAuthCloseGuard !== 'function') return true
    try {
      return wm.hasConnectorAuthCloseGuard(connectorId, guardToken)
    } catch {
      return false
    }
  }
  return {
    ownsGuard,
    disarm: () => {
      settled = true
      try {
        if (typeof wm.removeConnectorAuthCloseGuard === 'function') wm.removeConnectorAuthCloseGuard(connectorId, guardToken)
      } catch {
        // Tolerance matches every other windowManager seam here.
      }
    },
  }
}

/**
 * POO-577 U4-C: the「重新打开授权页」click on a LIVE connect session —
 * focus the existing window WITHOUT reloading it (a mid-flow navigation can
 * drop a half-shown QR / device code); open a fresh window from the known
 * URL when the window is gone; ignore the click entirely while the URL has
 * not surfaced yet (the flow is still preparing) — the live row returns, no
 * error, no new session.
 */
function reopenConnectorAuthWindow(
  deps: ConnectorHandlerDeps,
  connectorId: 'feishu' | 'dingtalk' | 'wecom',
  url: string | null,
): void {
  const wm = deps.windowManager
  if (typeof wm?.focusConnectorAuthWindow === 'function' && wm.focusConnectorAuthWindow(connectorId)) return
  if (!url) return
  if (typeof wm?.openConnectorAuthWindow === 'function') wm.openConnectorAuthWindow(url, connectorId)
  else wm?.openExternalUrl(url, `connector-${connectorId}`)
}

/**
 * POO-577 U4-C-2: a live session WITHOUT a connecting card is residual (the
 * boot sweep zeroes rows but cannot see sessions) — settle the session
 * (clearPendingConnect 同款), close the auth window, and let the caller
 * start over from the first step.
 */
function settleResidualConnect(deps: ConnectorHandlerDeps, key: string, connectorId: 'feishu' | 'dingtalk' | 'wecom'): void {
  clearPendingConnect(key)
  if (typeof deps.windowManager?.closeConnectorAuthWindow === 'function') {
    deps.windowManager.closeConnectorAuthWindow(connectorId)
  }
}

/**
 * P1-5/P2: cancel EVERY live connect session (before-quit). The app dying
 * mid-flow must not leave a CLI child or a probe running against a store
 * that will be swept to「未连接」on the next boot. The WeChat channel lives
 * in the messaging gateway and is torn down by its own dispose chain.
 *
 * POO-577 复审 9: ASYNC now — the sessions cancel synchronously, but the
 * returned promise covers the channel stops (the feishu QUIT-path FAST stop
 * + the wecom stop), bounded at 3 seconds overall. The quit chain awaits it
 * so the fast stop and the temp-entry disposal actually finish before the
 * process dies.
 */
export async function cancelAllConnectorSessions(): Promise<void> {
  const channelStops = (async () => {
    // POO-577 U4-F: the feishu stop is the QUIT-path FAST stop — stdin →
    // SIGTERM → 1s → SIGKILL, no `event stop` daemon one-shots (each can burn
    // up to 15s; the official daemon self-exits ~30s after its last consumer,
    // residue is swept at the next boot).
    await getFeishuChannelOrchestrator().stopAllChannelsFast()
    await getWecomChannelOrchestrator().stopAllChannels()
  })()
  for (const session of pendingFeishuSessions.values()) session.cancel()
  for (const session of pendingDingtalkSessions.values()) session.cancel()
  for (const session of pendingWecomSessions.values()) session.cancel()
  pendingFeishuSessions.clear()
  pendingDingtalkSessions.clear()
  pendingWecomSessions.clear()
  getWecomConnectorDriver().cancelAllQrPairings()
  // 复审 9: bounded — the quit path must not hang on a wedged channel stop.
  await Promise.race([
    channelStops,
    new Promise<void>((resolve) => {
      const budget = setTimeout(resolve, 3_000)
      budget.unref?.()
    }),
  ])
}

/**
 * P1-5: the boot sweep — zero every 'connecting' row of this account. A
 * process crash (or a hard kill) between「翻 connecting」and the outcome
 * would otherwise leave a card spinning FOREVER: no session survives the
 * restart that could settle it. Best-effort per space; never throws.
 */
export function sweepStaleConnectingRows(accountId: string): void {
  if (!accountId) return
  try {
    const spaces = readConnectorSpaces(accountId)
    for (const [spaceId, rows] of Object.entries(spaces)) {
      const stale = rows.filter(row => row.status === 'connecting')
      if (stale.length === 0) continue
      for (const row of stale) {
        try {
          removeConnectorInstance(accountId, spaceId, row.connectorId)
          writeDiagEvent({ event: 'connector_connecting_sweep', connector: row.connectorId })
        } catch {
          // One stuck row must not block sweeping the others.
        }
      }
    }
  } catch {
    // No store / unreadable store — nothing to sweep.
  }
}

/**
 * POO-513 U6 (FCHAT-08): the boot identity backfill — connected rows that
 * predate the owner field get their owner seeded from the platform identity:
 *  - feishu → the instance's `auth status --json` (parseAuthStatusOwner);
 *  - wechat → the saved pairing grant's ilinkUserId (the scanning user).
 * Best-effort per row: an unreachable identity leaves the row UNTOUCHED —
 * the claim-code flow stays the fallback (the card offers a code whenever
 * the row is connected + messaging + unclaimed). Never blocks boot (the
 * caller fires it without await). Pushes connectors:changed when a row
 * gained its owner.
 */
export async function backfillConnectorOwners(accountId: string, server?: RpcServer): Promise<void> {
  if (!accountId) return
  let spaces: Record<string, ConnectionInstance[]> = {}
  try {
    spaces = readConnectorSpaces(accountId)
  } catch {
    return
  }
  for (const [spaceId, rows] of Object.entries(spaces)) {
    for (const row of rows) {
      if (row.status !== 'connected' || row.owner !== undefined) continue
      // POO-635/636 (易错防御): tool seats carry NO platform identity and NO
      // claim-code flow — the backfill is messaging-only; a widened store
      // must never feed a tool row into the feishu/wechat identity readers.
      if (!isMessagingConnectorId(row.connectorId)) continue
      try {
        if (row.connectorId === 'feishu') {
          const identity = await getFeishuConnectorDriver().readOwnerIdentity(accountId, spaceId)
          const ids = [identity?.openId, identity?.userId].filter((id): id is string => Boolean(id))
          if (ids.length === 0) continue
          const instances = upsertConnectorInstance(accountId, spaceId, {
            ...row,
            owner: { ids, source: 'connect_identity', claimedAt: new Date().toISOString() },
          })
          if (server) pushInstancesChanged(server, accountId, spaceId, instances)
          writeDiagEvent({ event: 'connector_owner_backfilled', connector: 'feishu' })
        } else if (row.connectorId === 'wechat') {
          for (const [workspaceId, scope] of wechatWorkspaceSpaces) {
            if (scope.accountId !== accountId || scope.productSpaceId !== spaceId) continue
            const cred = await getCredentialManager()
              .get({ type: 'messaging_bearer', workspaceId, name: 'wechat' })
              .catch(() => null)
            if (!cred?.value) continue
            let grantOwnerId: string | undefined
            try {
              grantOwnerId = (JSON.parse(cred.value) as { ilinkUserId?: string }).ilinkUserId
            } catch {
              continue
            }
            if (!grantOwnerId) continue
            const instances = upsertConnectorInstance(accountId, spaceId, {
              ...row,
              owner: { ids: [grantOwnerId], source: 'connect_identity', claimedAt: new Date().toISOString() },
            })
            if (server) pushInstancesChanged(server, accountId, spaceId, instances)
            writeDiagEvent({ event: 'connector_owner_backfilled', connector: 'wechat' })
            break
          }
        }
      } catch {
        // One row's backfill must never block the others.
      }
    }
  }
}

/**
 * P1-6: re-seed the workspace→space WeChat mapping from the connector store
 * at boot. The gateway restores a saved WeChat binding on ITS side (runtime
 * 'connecting'/'connected'), but the in-memory card mapping died with the
 * previous process — without this re-seed, gateway events for a restored
 * binding could never reach the market card again. Best-effort; a scope
 * without a wechat row simply maps to nothing.
 */
export function rebuildWechatWorkspaceMappings(
  workspaceIds: readonly string[],
  scope: { accountId: string; productSpaceId: string } | null,
): void {
  if (!scope || workspaceIds.length === 0) return
  try {
    const rows = readConnectorInstances(scope.accountId, scope.productSpaceId)
    // POO-513 U7 fix: feishu rows map too (the lark channel's restore path
    // needs the workspace→space mapping the same way wechat does).
    if (!rows.some(row => row.connectorId === 'wechat') && !rows.some(row => row.connectorId === 'feishu')) return
    for (const workspaceId of workspaceIds) {
      wechatWorkspaceSpaces.set(workspaceId, { accountId: scope.accountId, productSpaceId: scope.productSpaceId })
    }
  } catch {
    // Unreadable store — the next CONNECT re-seeds the mapping the hard way.
  }
}

function pushInstancesChanged(
  server: RpcServer,
  accountId: string,
  productSpaceId: string,
  instances: ConnectionInstance[],
  // POO-635/636 (评审修订 6): the failure id widens to AnyConnectorId — tool
  // seats ride the same failure push (tool_oauth_failed / key_invalid …).
  lastConnectFailure?: {
    connectorId: AnyConnectorId
    reason: ConnectorConnectFailureReason
    detail?: ConnectorFailureDetail
  },
): void {
  pushTyped(server, RPC_CHANNELS.connectors.CHANGED, { to: 'all' }, {
    accountId,
    productSpaceId,
    instances,
    ...(lastConnectFailure ? { lastConnectFailure } : {}),
  })
}

/**
 * POO-486 U4: structural mirror of the gateway's WeChat adapter event (the
 * concrete registry type is narrowed at the subscribe site above). Wide
 * enough to stay assignable in both directions without importing gateway
 * runtime code into the GUI handler.
 */
type WechatEventLike =
  | { type: 'qr'; qrcodeUrl: string; qrcode: string }
  | { type: 'qr_status'; status: string }
  | { type: 'connected'; credentials: { botToken: string; ilinkBotId?: string; ilinkUserId?: string; baseUrl?: string } }
  | { type: 'disconnected'; retriable: boolean; reason?: string }
  | { type: 'unavailable'; reason: string; message: string }
  | { type: 'error'; message: string }
  /**
   * POO-664 U6: the worker died (registry respawn in flight). The row must
   * say 'reconnecting' honestly while the ladder fights to bring the worker
   * back. `respawnExhausted` (the registry's synthetic marker) means the
   * ladder gave up — the row's messaging goes 'unavailable' (the card must
   * not say 正在重连 forever). NEVER broadcast to the UI (filtered in the
   * registry before WECHAT_UI_EVENT).
   */
  | { type: 'worker_exited'; code: number | null; signal: string | null; respawnExhausted?: boolean }

/**
 * P1-6: the ONE writer of WeChat card rows from gateway runtime events —
 * every path (market CONNECT, Settings 直连, boot-restored bindings) lands
 * here, so the card can never disagree with the gateway for long.
 *
 * Outcomes:
 * - 'connected' → upsert 'connected' (idempotent: repeated grants / a
 *   boot-restored binding re-affirm the green card).
 * - a TERMINAL failure ('unavailable', non-retriable 'disconnected',
 *   'error' while still 'connecting') → the row goes back to「未连接」.
 *   P2 dedupe: the failure push (and with it the renderer toast) fires ONLY
 *   when a row was actually removed — the gateway often announces the same
 *   death twice (error → unavailable), and two pushes meant two toasts.
 * - a retriable 'disconnected' / 'qr' / 'qr_status' → no row write: the
 *   flow continues, the card keeps its state.
 */
function reconcileWechatInstanceFromEvent(
  server: RpcServer,
  accountId: string,
  productSpaceId: string,
  event: WechatEventLike,
): void {
  if (event.type === 'worker_exited') {
    // POO-664 U6: the respawn ladder is running (or just gave up) — the row
    // stays and its messaging flips honestly: 'reconnecting' while the
    // ladder fights, 'unavailable' on exhaustion. Merge-write (firstInboundAt
    // preserved), pushed WITHOUT lastConnectFailure (no failure toast — this
    // is an in-place state flip, not a disconnect).
    try {
      const existing = readConnectorInstances(accountId, productSpaceId)
        .find(row => row.connectorId === 'wechat')
      if (!existing) return
      const instances = upsertConnectorInstance(accountId, productSpaceId, {
        ...existing,
        messaging: {
          state: event.respawnExhausted ? 'unavailable' : 'reconnecting',
          ...(existing.messaging?.firstInboundAt ? { firstInboundAt: existing.messaging.firstInboundAt } : {}),
        },
      })
      pushInstancesChanged(server, accountId, productSpaceId, instances)
    } catch {
      // Same store-vanished tolerance as the connected branch.
    }
    return
  }

  if (event.type === 'connected') {
    try {
      // POO-513 U6 (易错清单: 微信 connected 读旧行合并): this event fires on
      // EVERY reconnect (resume-after-restart, silent re-pair) — a blind
      // overwrite would WIPE the row's owner/messaging (FCHAT-08 微信主人
      // 保留). Merge instead: keep whatever the row already knows, and seed
      // the owner from the pairing grant's user id when the row has none
      // (the scanning user IS the master for a fresh pairing).
      // POO-664 U6 (易错 ④): a row that said 'reconnecting' during the
      // respawn window flips back to 'ready' HERE — any other pre-existing
      // messaging state is carried as-is (the old behavior).
      const existing = readConnectorInstances(accountId, productSpaceId)
        .find(row => row.connectorId === 'wechat')
      const grantOwnerId = event.credentials?.ilinkUserId
      const messaging = existing?.messaging?.state === 'reconnecting'
        ? {
            state: 'ready' as const,
            ...(existing.messaging.firstInboundAt ? { firstInboundAt: existing.messaging.firstInboundAt } : {}),
          }
        : existing?.messaging
      const next: ConnectionInstance = {
        connectorId: 'wechat',
        status: 'connected',
        connectedAt: existing?.connectedAt ?? new Date().toISOString(),
        ...(existing?.error ? { error: existing.error } : {}),
        ...(existing?.owner ? { owner: existing.owner } : {}),
        ...(messaging ? { messaging } : {}),
        ...(!existing?.owner && grantOwnerId
          ? { owner: { ids: [grantOwnerId], source: 'connect_identity', claimedAt: new Date().toISOString() } }
          : {}),
      }
      const instances = upsertConnectorInstance(accountId, productSpaceId, next)
      pushInstancesChanged(server, accountId, productSpaceId, instances)
    } catch {
      // The scope store vanished mid-connect (sandbox/tests) — the next
      // GET re-syncs the renderer to the real state.
    }
    writeDiagEvent({ event: 'connector_connect_finished', connector: 'wechat', ok: true })
    return
  }

  const terminalFailure = (reason: ConnectorConnectFailureReason, diagReason: string): void => {
    try {
      // Dedupe: only a REAL removal produces the lastConnectFailure push.
      const rows = readConnectorInstances(accountId, productSpaceId)
      if (!rows.some(row => row.connectorId === 'wechat')) return
      const instances = removeConnectorInstance(accountId, productSpaceId, 'wechat')
      pushInstancesChanged(server, accountId, productSpaceId, instances, {
        connectorId: 'wechat',
        reason,
      })
      writeDiagEvent({ event: 'connector_connect_finished', connector: 'wechat', ok: false, reason: diagReason })
    } catch {
      // Same store-vanished tolerance as above.
    }
  }

  if (event.type === 'unavailable' || (event.type === 'disconnected' && !event.retriable)) {
    // Terminal: the QR kept expiring / the binding was rejected / the
    // long-poll gave up. The card goes back to 「未连接」 with the honest
    // reason family.
    terminalFailure(
      event.type === 'unavailable' ? wechatFailureReason(event.reason) : 'auth_failed',
      event.type === 'unavailable' ? event.reason : (event.reason ?? 'auth'),
    )
    return
  }
  if (event.type === 'error') {
    // A worker-level error while the card is still 'connecting' means the
    // flow died before producing a verdict (e.g. the worker bundle exited
    // on startup) — never leave a stuck spinner. Errors AFTER a connect
    // are transient chatter; the runtime state owns those.
    try {
      const rows = readConnectorInstances(accountId, productSpaceId)
      const row = rows.find((r) => r.connectorId === 'wechat')
      if (row && row.status === 'connecting') {
        terminalFailure('network_error', event.message.slice(0, 120))
      }
    } catch {
      // Same store-vanished tolerance as above.
    }
    return
  }
  // 'qr' / 'qr_status' / retriable 'disconnected' — the card stays on
  // 'connecting' while the flow continues; the UI dialog paints the QR
  // and status from the WECHAT_UI_EVENT broadcast.
}

/**
 * Translate gateway WeChat events onto the space-scoped instance rows. The
 * workspace→space mapping is filled by CONNECT('wechat') and re-seeded at
 * boot (rebuildWechatWorkspaceMappings); an unknown workspace falls back to
 * the CURRENT committed fence when it carries a wechat row, which is what
 * puts the Settings 直连 startWechatConnect path (which never passes through
 * the market CONNECT handler) on the SAME mapping (P1-6). Events for other
 * workspaces with no resolvable scope are ignored.
 */
/**
 * Memoized fence resolution (async trusted state) shared by the WeChat
 * event subscriber AND the POO-513 U6 connector-channel deps (whose scope
 * accessor rides the same cached promise).
 */
let fenceScopePromise: Promise<{ accountId: string; productSpaceId: string } | null> | null = null
/**
 * The last RESOLVED fence scope — a sync snapshot for the connector-channel
 * deps' sync `isManaged` path (updated on every fence resolution; the map
 * lookup stays authoritative).
 */
let lastKnownFenceScope: { accountId: string; productSpaceId: string } | null = null
function resolveFenceScopeCached(): Promise<{ accountId: string; productSpaceId: string } | null> {
  fenceScopePromise ??= (async () => {
    try {
      const { resolveTrustedProductSpaceAccountId } = await import('@polo-ai/server-core/handlers/rpc/trusted-product-space-account')
      const { getRuntimeActiveProductSpace } = await import('@polo-ai/server-core/runtime/product-space-executions')
      const accountId = await resolveTrustedProductSpaceAccountId()
      const productSpaceId = getRuntimeActiveProductSpace()
      if (!accountId || !productSpaceId) return null
      lastKnownFenceScope = { accountId, productSpaceId }
      return lastKnownFenceScope
    } catch {
      return null
    }
  })()
  return fenceScopePromise
}

/**
 * P2-6（审查修复轮）: a SPACE SWITCH resets the memoized fence resolution
 * AND re-points the workspace→space mapping at the NEW fence — the same
 * onRuntimeScopeChanged trigger the channel orchestrator's 停旧起新 uses.
 * Without this, isManaged/owner kept judging by the PREVIOUS space after a
 * switch (the gateway answered managed for rows the user is no longer
 * looking at). An unresolvable fence clears the mapping entirely (nothing
 * managed — honest), matching the empty-boot semantics.
 */
function resetConnectorFenceCache(): void {
  fenceScopePromise = null
  lastKnownFenceScope = null
  void (async () => {
    const fence = await resolveFenceScopeCached()
    if (!fence) {
      wechatWorkspaceSpaces.clear()
      return
    }
    for (const workspaceId of wechatWorkspaceSpaces.keys()) {
      wechatWorkspaceSpaces.set(workspaceId, { accountId: fence.accountId, productSpaceId: fence.productSpaceId })
    }
  })()
}

/** Installed once per process (registerConnectorHandlers may run per window host in tests). */
let scopeListenerInstalled = false
function installConnectorScopeListener(): void {
  if (scopeListenerInstalled) return
  scopeListenerInstalled = true
  void (async () => {
    const { onRuntimeScopeChanged } = await import('@polo-ai/server-core/runtime/product-space-executions')
    onRuntimeScopeChanged(() => resetConnectorFenceCache())
  })()
}

/**
 * POO-516 R2 B1: the connect-success auto-trigger's view of the handler deps
 * (the wire*Outcome closures don't carry deps; set once per registration).
 */
let activeHandlerDeps: ConnectorHandlerDeps | null = null

/**
 * R2 B1 — 「以后连上再补」: a data-plane source (feishu/dingtalk/wecom) just
 * reached 'connected' → start the first-insight run for this space when the
 * first insight has not completed yet (insightDoneAt 缺失) and the per-space
 * budget has room. Fire-and-forget — a failed start must never touch the
 * green card. (wechat declares no data plane → never triggers.)
 */
async function maybeAutoStartInsightOnConnect(
  server: RpcServer,
  accountId: string,
  productSpaceId: string,
  workspaceId?: string,
): Promise<void> {
  try {
    const { getSetupEntry } = await import('@polo-ai/shared/config')
    const { maybeStartFirstInsightRun } = await import('./first-run')
    const key = createProductSpaceContextKey(accountId as never, productSpaceId as never)
    if (getSetupEntry(key).insightDoneAt !== undefined) return // 首次认识已完成 — 不再自动补
    if (!activeHandlerDeps?.sessionManager) return
    maybeStartFirstInsightRun({
      server,
      sessionManager: activeHandlerDeps.sessionManager,
      triple: { accountId: accountId as never, productSpaceId: productSpaceId as never, workspaceId },
    })
  } catch {
    // The trigger is best-effort; the SETUP exit / manual insight:start remain.
  }
}

/**
 * POO-516 R3.5 裁决 — 升级用户自动补跑一次认识: an upgraded user never sees
 * the SETUP window (SETUP-12 backfill) and the boot restore does not run the
 * insight engine, so their space would NEVER get the first insight. At boot
 * (after the backfill) fire-and-forget maybeStartFirstInsightRun for the
 * active scope — the helper's own gates apply (有已连数据来源 / runs<2 /
 * 去重；insightDoneAt 缺失在此把门), bounded and never blocking boot. The
 * user sees the 交底卡 appear = 如实交底.
 */
export async function autoStartInsightForUpgradedScope(input: {
  server: RpcServer
  sessionManager: unknown
  accountId: string
  productSpaceId: string
  workspaceId?: string
}): Promise<boolean> {
  try {
    const { getSetupEntry } = await import('@polo-ai/shared/config')
    const { maybeStartFirstInsightRun } = await import('./first-run')
    const key = createProductSpaceContextKey(input.accountId as never, input.productSpaceId as never)
    // 首次认识已完成 → 不补（每空间 2 次预算留给用户主动重跑）。
    if (getSetupEntry(key).insightDoneAt !== undefined) return false
    return maybeStartFirstInsightRun({
      server: input.server,
      sessionManager: input.sessionManager as Parameters<typeof maybeStartFirstInsightRun>[0]['sessionManager'],
      triple: { accountId: input.accountId as never, productSpaceId: input.productSpaceId as never, workspaceId: input.workspaceId },
    })
  } catch {
    // Best-effort — a failed auto-run must never block boot.
    return false
  }
}

function makeWechatEventSubscriber(server: RpcServer): (workspaceId: string, event: WechatEventLike) => void {
  return (workspaceId, event) => {
    const scope = wechatWorkspaceSpaces.get(workspaceId)
    if (scope) {
      reconcileWechatInstanceFromEvent(server, scope.accountId, scope.productSpaceId, event)
      return
    }
    // Unknown workspace: bind it to the current fence scope (when the store
    // there carries a wechat row, or the event will CREATE one — i.e. a
    // Settings-started flow), then reconcile.
    void (async () => {
      const fence = await resolveFenceScopeCached()
      if (!fence) return
      try {
        const rows = readConnectorInstances(fence.accountId, fence.productSpaceId)
        const hasWechatRow = rows.some(row => row.connectorId === 'wechat')
        if (!hasWechatRow && event.type !== 'connected') return
      } catch {
        return
      }
      wechatWorkspaceSpaces.set(workspaceId, fence)
      reconcileWechatInstanceFromEvent(server, fence.accountId, fence.productSpaceId, event)
    })()
  }
}

export function registerConnectorHandlers(server: RpcServer, deps: ConnectorHandlerDeps = {}): void {
  activeHandlerDeps = deps
  // POO-639 card D2: the session wiring's expiry push lives in the MAIN
  // process (shared/server-core cannot push or import the app layer) —
  // inject card B's notifyToolConnectorExpired into the session manager so
  // the pools' connector seats can fire auth_expired on a failed read-time
  // refresh. Both `server` and `sessionManager` are in scope exactly here;
  // re-registration overwrites the closure with an equivalent one. The
  // onExpired discipline (定盘) holds: this notifier ONLY deletes the row +
  // credential and pushes — no source reload (the consuming pool sync
  // re-registers the shrunken tool set itself).
  deps.sessionManager?.setConnectorExpiryNotifier?.((event) => {
    notifyToolConnectorExpired(server, event.accountId, event.productSpaceId, event.connectorId)
  })
  // POO-486 U4: the workspace messaging gateway owns the WeChat channel.
  // This subscription translates its workspace-scoped adapter events back
  // onto the space-scoped market cards: `connected` flips the card green,
  // a terminal failure returns it to 「未连接」 with the honest reason
  // family. A transient (`retriable`) disconnect keeps the row — the
  // worker is still fighting to recover. The concrete registry exposes
  // this beyond the RPC interface, hence the structural narrowing here.
  const registry = deps.messagingRegistry as
    | { subscribeWechatEvents?: (handler: WechatEventSubscriber) => () => void }
    | undefined
  registry?.subscribeWechatEvents?.(makeWechatEventSubscriber(server))
  // P2-6（审查修复轮）: the fence cache + mapping follow space switches.
  installConnectorScopeListener()

  // POO-513 U6: install the MAIN-PROCESS ConnectorChannelDeps on the
  // gateway registry (owner-gate knowledge + transitional resolver + the
  // PAGE-03 flag). Requires BOTH the concrete registry (setConnectorChannelDeps
  // is beyond the RPC interface — structural narrowing like subscribe above)
  // and the session manager (the resolver's createSession leg); hosts without
  // either skip the wiring — every managed check then answers false and the
  // gateway keeps its legacy inbound chain.
  if (deps.messagingRegistry && deps.sessionManager) {
    const channelRegistry = deps.messagingRegistry as
      | { setConnectorChannelDeps?: (channelDeps: import('@polo-ai/messaging-gateway').ConnectorChannelDeps) => void }
      | undefined
    channelRegistry?.setConnectorChannelDeps?.(createConnectorChannelDeps({
      server,
      sessionManager: deps.sessionManager,
      // Unknown workspace: bind to the CURRENT fence scope (the same P1-6
      // fallback the event subscriber uses — the Settings 直连 path never
      // passes through the market CONNECT handler); the row checks inside
      // the deps then decide managed-or-not.
      resolveScope: (workspaceId) => {
        const mapped = wechatWorkspaceSpaces.get(workspaceId)
        if (mapped) return mapped
        // Kick the async fence resolution for NEXT time; answer with the
        // last known fence right now (sync contract).
        void resolveFenceScopeCached()
        return lastKnownFenceScope
      },
      getActiveProductSpaceId: async () => {
        const fence = await resolveFenceScopeCached()
        return fence?.productSpaceId ?? null
      },
      // POO-514 V7: the fence pair for the front desk's source-line lookups.
      getActiveScope: async () => resolveFenceScopeCached(),
      // POO-514 V9: the workspace id for deep-link URLs in the source line.
      // The wechatWorkspaceSpaces map carries the workspace→space mapping
      // registered at CONNECT; the first match wins (one workspace per fence).
      getActiveWorkspaceId: async () => {
        const fence = await resolveFenceScopeCached()
        if (!fence) return null
        for (const [wsId, mapped] of wechatWorkspaceSpaces) {
          if (mapped.productSpaceId === fence.productSpaceId) return wsId
        }
        return null
      },
      // POO-514 V7: the adapter accessor — the front desk's 'replied'
      // decisions are delivered BY THIS CONTROLLER through the platform's
      // own adapter (易错六处 #3).
      getAdapter: (workspaceId, platform) => {
        const concrete = deps.messagingRegistry as
          | { getAdapterFor?: (ws: string, p: PlatformType) => import('@polo-ai/messaging-gateway').PlatformAdapter | undefined }
          | undefined
        return concrete?.getAdapterFor?.(workspaceId, platform) ?? null
      },
      // POO-665 U6: the feishu channel's inbound media port (download +
      // quote fetch) — the gateway's merge-layer enrichment routes here.
      getInboundMediaPort: (workspaceId, platform) => {
        if (platform !== 'lark') return null
        try {
          return getFeishuChannelOrchestrator().mediaPortFor(workspaceId, platform)
        } catch {
          return null
        }
      },
    }))
  }

  server.handle(RPC_CHANNELS.connectors.GET, async (ctx) => {
    const triple = await deriveTrustedScopeTriple(ctx.webContentsId, deps.windowManager)
    // Signed-out local-account window: no account → no store, all cards idle.
    if (!triple) return []
    return connectorGet(deps, triple)
  })

  server.handle(RPC_CHANNELS.connectors.CONNECT, async (ctx, rawConnectorId: unknown) => {
    if (typeof rawConnectorId !== 'string' || !isConnectorId(rawConnectorId)) {
      throw new Error('CONNECTORS_ID_INVALID')
    }
    const triple = await deriveTrustedScopeTriple(ctx.webContentsId, deps.windowManager)
    if (!triple) throw new Error('CONNECTORS_SCOPE_REQUIRED')
    return connectorConnect(deps, server, triple, rawConnectorId)
  })

  // POO-513 U6 / POO-578 U7 (FCHAT-04): the pairing prompt's code — a
  // connected, messaging capable, UNCLAIMED instance gets a one-time 6-digit
  // code the user sends to Polo from the platform chat. Already-claimed /
  // not-connected / non-messaging → null (the dialog states it plainly).
  // POO-578 复审 P2: PEEK FIRST — an already-live code is returned VERBATIM,
  // so the dialog's re-fetches (every instances push, the expiry refresh, the
  // null-retry) are idempotent and never invalidate the code the user is
  // about to send. A create only happens when nothing is live (never issued /
  // expired / redeemed / voided by the wrong-attempt cap); the rate-limited
  // create then falls back to the peek, answering null only when truly
  // nothing is live.
  server.handle(RPC_CHANNELS.connectors.CLAIM_CODE, async (ctx, rawConnectorId: unknown) => {
    if (typeof rawConnectorId !== 'string' || !isConnectorId(rawConnectorId)) {
      throw new Error('CONNECTORS_ID_INVALID')
    }
    const triple = await deriveTrustedScopeTriple(ctx.webContentsId, deps.windowManager)
    if (!triple) throw new Error('CONNECTORS_SCOPE_REQUIRED')
    const pkg = CONNECTOR_PACKAGES.find(candidate => candidate.id === rawConnectorId)
    if (!pkg?.components.messaging) return null
    const rows = readConnectorInstances(triple.accountId, triple.productSpaceId)
    const row = rows.find(candidate => candidate.connectorId === rawConnectorId)
    if (!row || row.status !== 'connected' || row.owner !== undefined) return null
    const scope = {
      accountId: triple.accountId,
      productSpaceId: triple.productSpaceId,
      connectorId: rawConnectorId,
    }
    let issued = ownerClaimCodeStore.peekFor(scope)
    if (!issued) {
      try {
        issued = ownerClaimCodeStore.createFor(scope)
      } catch (error) {
        if (error instanceof Error && error.message === 'CLAIM_CODE_RATE_LIMITED') {
          issued = ownerClaimCodeStore.peekFor(scope)
          if (!issued) return null
        } else {
          throw error
        }
      }
    }
    // The wire shape matches the pairing dialog's host hook: expiresAt is an
    // ISO string the hook parses for its refresh timer.
    return {
      code: issued.code,
      expiresAt: new Date(issued.expiresAt).toISOString(),
    }
  })

  server.handle(RPC_CHANNELS.connectors.DISCONNECT, async (ctx, rawConnectorId: unknown) => {
    // POO-635/636: the guard widens to isAnyConnectorId — tool seats
    // disconnect through this same channel. CONNECT/CLAIM_CODE below KEEP
    // the four-id isConnectorId guard (易错①: never widen those).
    if (typeof rawConnectorId !== 'string' || !isAnyConnectorId(rawConnectorId)) {
      throw new Error('CONNECTORS_ID_INVALID')
    }
    const triple = await deriveTrustedScopeTriple(ctx.webContentsId, deps.windowManager)
    if (!triple) throw new Error('CONNECTORS_SCOPE_REQUIRED')
    return connectorDisconnect(deps, server, triple, rawConnectorId)
  })

  // ---------------------------------------------------------------------------
  // POO-635 card B — the 应用连接 (tool connector) RPC family. The trusted
  // scope derives exactly like the messaging family (the renderer never names
  // it); the flows live in ../connectors/tool-connector-flow.ts (card D's
  // session wiring imports the same module).
  // ---------------------------------------------------------------------------

  server.handle(RPC_CHANNELS.connectors.CONNECT_TOOL, async (ctx, request: unknown) => {
    const triple = await deriveTrustedScopeTriple(ctx.webContentsId, deps.windowManager)
    if (!triple) throw new Error('CONNECTORS_SCOPE_REQUIRED')
    const payload = (typeof request === 'object' && request !== null ? request : {}) as {
      connectorId?: string
      fields?: Record<string, string>
    }
    // POO-637 评审修复 (P3-3): the wire shape is checked BEFORE the flow —
    // a non-string field value used to slip through to `.trim()` inside the
    // flow and surface as a misleading TypeError-driven error. A non-object
    // fields or any non-string value is a coded, honest rejection.
    if (payload.fields !== undefined) {
      const shapeOk = typeof payload.fields === 'object' && payload.fields !== null
        && !Array.isArray(payload.fields)
        && Object.values(payload.fields).every(value => typeof value === 'string')
      if (!shapeOk) throw new Error('CONNECTORS_TOOL_FIELD_INVALID')
    }
    return connectTool({
      server,
      accountId: triple.accountId,
      productSpaceId: triple.productSpaceId,
      ...(deps.sessionManager ? { sessionManager: deps.sessionManager } : {}),
      connectorId: payload.connectorId ?? '',
      ...(payload.fields !== undefined ? { fields: payload.fields } : {}),
    })
  })

  server.handle(RPC_CHANNELS.connectors.START_TOOL_OAUTH, async (ctx, rawConnectorId: unknown) => {
    // 评审修订 8: resolve = 授权完成进入校验步；reject = 用户取消或链路失败
    // (the wizard's waiting step rides exactly this promise semantics).
    if (typeof rawConnectorId !== 'string' || !isToolConnectorId(rawConnectorId)) {
      throw new Error('CONNECTORS_ID_INVALID')
    }
    const triple = await deriveTrustedScopeTriple(ctx.webContentsId, deps.windowManager)
    if (!triple) throw new Error('CONNECTORS_SCOPE_REQUIRED')
    await startToolOAuth({
      server,
      accountId: triple.accountId,
      productSpaceId: triple.productSpaceId,
      connectorId: rawConnectorId,
    })
  })

  server.handle(RPC_CHANNELS.connectors.CANCEL_TOOL_OAUTH, async (ctx, rawConnectorId: unknown) => {
    if (typeof rawConnectorId !== 'string' || !isToolConnectorId(rawConnectorId)) {
      throw new Error('CONNECTORS_ID_INVALID')
    }
    const triple = await deriveTrustedScopeTriple(ctx.webContentsId, deps.windowManager)
    if (!triple) throw new Error('CONNECTORS_SCOPE_REQUIRED')
    cancelToolOAuth(triple.accountId, triple.productSpaceId, rawConnectorId)
  })
}

// ---------------------------------------------------------------------------
// POO-672 (能力直通 C5) — the GET/CONNECT/DISCONNECT handler bodies,
// extracted VERBATIM after the trusted-triple derivation so the connector
// lifecycle capability executors (connectors/connector-lifecycle-facade.ts)
// can drive the same flows. PURE MOVE: the bodies are byte-identical to the
// pre-extraction handlers (the only textual deltas are the de-indent and
// the rawConnectorId→connectorId parameter naming); the wire handlers above
// stay thin wrappers (id guard → triple derivation → delegate), so behavior
// is unchanged and the isolated guard tests (connectors-handler.isolated.ts)
// keep passing untouched.
// ---------------------------------------------------------------------------

/** POO-672: the connectors:GET body (pure move — see the block comment above). */
export async function connectorGet(
  deps: ConnectorHandlerDeps,
  triple: TrustedScopeTriple,
): Promise<ConnectionInstance[]> {
  const instances = readConnectorInstances(triple.accountId, triple.productSpaceId)
  // POO-516 V12 (SETUP-12): the lazy connected-once backfill — the first
  // connectors:GET that observes a CONNECTED row for this space records
  // connectedOnceAt (once; never rewrites an existing marker), so upgrade
  // users who already connected never see the first-run SETUP window.
  // POO-635/636: MESSAGING rows only — an 应用连接 (tool seat) never counts
  // as「连过消息通道」, the first-run SETUP window stays for them (TCB-03).
  if (instances.some(row => row.status === 'connected' && isMessagingConnectorId(row.connectorId))) {
    try {
      const key = createProductSpaceContextKey(triple.accountId, triple.productSpaceId)
      if (getSetupEntry(key).connectedOnceAt === undefined) {
        updateSetupEntry(key, { connectedOnceAt: Date.now() })
      }
    } catch (error) {
      // The backfill is best-effort; a failed marker write never blocks
      // the instances read (the next GET retries).
      console.warn('[connectors] SETUP-12 connectedOnceAt backfill failed:', error)
    }
  }
  return instances
}

/** POO-672: the connectors:CONNECT body (pure move — see the block comment above). */
export async function connectorConnect(
  deps: ConnectorHandlerDeps,
  server: RpcServer,
  triple: TrustedScopeTriple,
  connectorId: ConnectorId,
): Promise<ConnectionInstance | null> {
  // Catalog proof (defense in depth — isConnectorId already implies this).
  if (!getConnectorCatalogEntry(connectorId)) throw new Error('CONNECTORS_ID_INVALID')
  // POO-578 U6: the manual-credential connect path is GONE from the wire —
  // every connect is credential-free. A legacy client's extra payload is
  // simply ignored (no dedicated error branch).
  // POO-486 U4: the WeChat channel runs in the workspace messaging
  // gateway — without it (headless/test hosts) the connect fails closed
  // BEFORE the row flips.
  if (connectorId === 'wechat' && !deps.messagingRegistry) {
    throw new Error('CONNECTORS_WECHAT_UNAVAILABLE')
  }
  // P1-5: each branch creates its driver session FIRST — a synchronous
  // driver failure (CLI missing / session whitelist) throws with the row
  // untouched, so the RPC fails closed WITHOUT a stuck 'connecting' card.
  // Only a successfully started flow flips the row.
  // POO-513 U7: the four connect bodies route by the PACKAGE's declared
  // auth.flow (the packages own the per-bundle truth; the handler never
  // per-id branches at the ROUTING layer). Bodies unchanged.
  const flow: ConnectorAuthFlow | undefined = CONNECTOR_PACKAGES
    .find(candidate => candidate.id === connectorId)?.auth.flow
  // Exhaustiveness guard: every declared flow MUST have a body here — a
  // new package without a handler body fails closed instead of falling
  // into a wrong branch.
  if (!flow) throw new Error('CONNECTORS_ID_INVALID')
  let instances: ConnectionInstance[]
  if (connectorId === 'wechat') {
    // POO-486 U4: the REAL ClawBot/iLink flow. The gateway spawns the
    // worker and drives the QR pairing; outcomes come back through the
    // reconcile translation below (rows) and the WECHAT_UI_EVENT
    // broadcast (the modal's QR + status lines). Credentials are
    // persisted gateway-side per workspace
    // (messaging_bearer::{workspaceId}::wechat) and a saved grant makes
    // the next connect resume WITHOUT a new scan.
    instances = upsertConnectorInstance(triple.accountId, triple.productSpaceId, {
      connectorId,
      status: 'connecting',
    })
    pushInstancesChanged(server, triple.accountId, triple.productSpaceId, instances)
    const registry = deps.messagingRegistry!
    wechatWorkspaceSpaces.set(triple.workspaceId, {
      accountId: triple.accountId,
      productSpaceId: triple.productSpaceId,
    })
    writeDiagEvent({ event: 'connector_connect_started', connector: 'wechat' })
    void registry.startWechatConnect(triple.workspaceId).catch((err) => {
      // The flow never started (worker missing, no gateway) — return the
      // card to「未连接」honestly instead of a stuck spinner.
      try {
        const rows = removeConnectorInstance(triple.accountId, triple.productSpaceId, 'wechat')
        pushInstancesChanged(server, triple.accountId, triple.productSpaceId, rows)
      } catch {
        // Same store-vanished tolerance as above.
      }
      writeDiagEvent({
        event: 'connector_connect_finished',
        connector: 'wechat',
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      })
    })
  } else if (connectorId === 'feishu') {
    // POO-486 U2: the REAL device-code flow. The session whitelist lives in
    // the driver (one live session per instance); a second click on the
    // card while one is running fails closed BEFORE the row flips.
    const feishuDriver = getFeishuConnectorDriver()
    if (feishuDriver.hasActiveSession(triple.accountId, triple.productSpaceId)) {
      const liveRow = readConnectorInstances(triple.accountId, triple.productSpaceId).find(row => row.connectorId === 'feishu')
      if (liveRow?.status === 'connecting') {
        // POO-577 U4-C-1: the「重新打开授权页」click — focus the window
        // without reloading; the session, its CLI and the row stay
        // untouched. No URL yet (still preparing) → the click is ignored.
        reopenConnectorAuthWindow(deps, 'feishu', feishuDriver.lastVerificationUrl(triple.accountId, triple.productSpaceId))
        return liveRow
      }
      // POO-577 U4-C-2: a live session behind a NON-connecting card is
      // residual — settle it, close the window, start over from step one.
      settleResidualConnect(deps, `${triple.accountId}::${triple.productSpaceId}::feishu`, 'feishu')
    }
    const orchestrator = getFeishuChannelOrchestrator()
    // POO-513 U6 交接 (U7 fix): the channel-deps resolveScope reads THIS
    // map for BOTH lark and wechat — without the feishu entry the gateway's
    // isManaged('lark') never engages and the owner gate silently no-ops.
    wechatWorkspaceSpaces.set(triple.workspaceId, {
      accountId: triple.accountId,
      productSpaceId: triple.productSpaceId,
    })
    const session = startFeishuSession(deps, triple.accountId, triple.productSpaceId, orchestrator.wantsMessagingStage()
      ? orchestrator.feishuConnectHooks(triple.workspaceId, {
          accountId: triple.accountId,
          productSpaceId: triple.productSpaceId,
        })
      : {})
    instances = upsertConnectorInstance(triple.accountId, triple.productSpaceId, {
      connectorId,
      status: 'connecting',
    })
    pushInstancesChanged(server, triple.accountId, triple.productSpaceId, instances)
    wireFeishuOutcome(deps, server, triple.workspaceId, triple.accountId, triple.productSpaceId, session)
  } else if (connectorId === 'dingtalk') {
    // POO-486 U3: the REAL dws device-code flow (admin-approval aware).
    // The row flips FIRST (P1-5's sanctioned alternative: catch → remove +
    // push) because the onAdminPending hook WRITES the row — a session
    // created before the flip could have its「等待管理员确认」marker
    // overwritten by this plain 'connecting' upsert. A synchronous driver
    // failure removes the row again; no stuck spinner either way.
    const dingtalkDriver = getDingtalkConnectorDriver()
    if (dingtalkDriver.hasActiveSession(triple.accountId, triple.productSpaceId)) {
      const liveRow = readConnectorInstances(triple.accountId, triple.productSpaceId).find(row => row.connectorId === 'dingtalk')
      if (liveRow?.status === 'connecting') {
        // POO-577 U4-C-1: same discipline as the Feishu branch — focus
        // without reload; ignore the click while no URL has surfaced.
        reopenConnectorAuthWindow(deps, 'dingtalk', dingtalkDriver.lastVerificationUrl(triple.accountId, triple.productSpaceId))
        return liveRow
      }
      // POO-577 U4-C-2: residual session cleanup (same as Feishu).
      settleResidualConnect(deps, `${triple.accountId}::${triple.productSpaceId}::dingtalk`, 'dingtalk')
    }
    instances = upsertConnectorInstance(triple.accountId, triple.productSpaceId, {
      connectorId,
      status: 'connecting',
    })
    pushInstancesChanged(server, triple.accountId, triple.productSpaceId, instances)
    let session: DingtalkConnectSession
    try {
      session = startDingtalkSession(server, deps, triple.accountId, triple.productSpaceId)
    } catch (error) {
      const rows = removeConnectorInstance(triple.accountId, triple.productSpaceId, 'dingtalk')
      pushInstancesChanged(server, triple.accountId, triple.productSpaceId, rows)
      throw error
    }
    wireDingtalkOutcome(deps, server, triple.accountId, triple.productSpaceId, session)
  } else if (connectorId === 'wecom') {
    // POO-578 U6 (定案): wecom connects ONLY through the QR pairing session
    // (the official「扫码接入智能机器人」open channel): the wizard page
    // opens in Polo's window, the user scans → 一键创建 → whole-capability
    // grant on their phone, and the poll hands back the BotID+Secret which
    // get stored and feed the same long connection. Saved credentials no
    // longer short-circuit the scan — the pairing wizard is the single
    // entry (the manual credentials modal is removed from the wire, U6-2).
    const wecomDriver = getWecomConnectorDriver()
    if (wecomDriver.hasActiveQrPairing(triple.accountId, triple.productSpaceId)) {
      const liveRow = readConnectorInstances(triple.accountId, triple.productSpaceId).find(row => row.connectorId === 'wecom')
      if (liveRow?.status === 'connecting') {
        // POO-577 U4-C-3: the QR wizard is live — focus the window without
        // reloading; open a fresh window from the known wizard URL when
        // the window is gone; ignore the click while the URL is still
        // minting.
        reopenConnectorAuthWindow(deps, 'wecom', wecomDriver.lastQrVerificationUrl(triple.accountId, triple.productSpaceId))
        return liveRow
      }
      // POO-577 U4-C-2: residual QR pairing behind a non-connecting card.
      settleResidualConnect(deps, `${triple.accountId}::${triple.productSpaceId}::wecom`, 'wecom')
    }
    // POO-578 跨线协调: the manual credentials path stays DELETED on
    // forward dev (readStoredWecomCredentials was restored by a release
    // sync that predated the POO-578 decision — re-removed here). WeCom
    // always walks the QR pairing flow.
    const qrSession = wecomDriver.startQrPairing(triple.accountId, triple.productSpaceId, {
      onVerificationUrl: (url) => {
        const wm = deps.windowManager
        if (typeof wm?.openConnectorAuthWindow === 'function') wm.openConnectorAuthWindow(url, 'wecom')
        else wm?.openExternalUrl(url, 'connector-wecom')
      },
    })
    wireWecomQrOutcome(deps, server, triple.accountId, triple.productSpaceId, qrSession, triple.workspaceId)
    instances = upsertConnectorInstance(triple.accountId, triple.productSpaceId, {
      connectorId,
      status: 'connecting',
    })
    pushInstancesChanged(server, triple.accountId, triple.productSpaceId, instances)
    return instances.find(row => row.connectorId === connectorId) ?? null
  } else {
    // Unreachable: every catalog connector has a real flow above and the
    // id+catalog guards closed the rest. Kept as a typed exhaustiveness
    // guard, NOT a stub.
    throw new Error('CONNECTORS_ID_INVALID')
  }
  return instances.find(row => row.connectorId === connectorId) ?? null
}

/** POO-672: the connectors:DISCONNECT body (pure move — see the block comment above). */
export async function connectorDisconnect(
  deps: ConnectorHandlerDeps,
  server: RpcServer,
  triple: TrustedScopeTriple,
  connectorId: AnyConnectorId,
): Promise<void> {
  clearPendingConnect(`${triple.accountId}::${triple.productSpaceId}::${connectorId}`)
  // POO-637 评审修复 (P3-2): a tool seat's DISCONNECT also cancels its
  // in-flight oauth sub-flow — a teardown must not leave a parked
  // START_TOOL_OAUTH awaiting an authorization nobody will grant.
  // Idempotent: no live flow is a no-op.
  if (isToolConnectorId(connectorId)) {
    cancelToolOAuth(triple.accountId, triple.productSpaceId, connectorId)
  }
  if (connectorId === 'feishu') {
    // POO-513 U7 (FCHAT-09 / 易错清单): the channel stop sequence runs
    // FIRST and in the fixed order — consumer stdin → event stop daemon →
    // adapter unregister → manual-channel restore — BEFORE the row/burn
    // below. The disconnect RPC awaits it so the quit path can't race.
    if (getFeishuChannelOrchestrator().wantsMessagingStage()) {
      await getFeishuChannelOrchestrator().disconnectFeishuChannel(
        triple.workspaceId,
        { accountId: triple.accountId, productSpaceId: triple.productSpaceId },
      )
    }
    // 断开 = 取消活会话 + 烧掉实例 config 目录（token 只活在里面）。
    getFeishuConnectorDriver().removeInstanceHome(triple.accountId, triple.productSpaceId)
  } else if (connectorId === 'dingtalk') {
    // POO-486 U3 + P1-3: same scorched-earth discipline as Feishu, with a
    // logout FIRST — dws persists its token into the OS keychain when
    // keychain isolation was off (legacy rows), and a bare directory
    // delete would strand that credential. Best-effort; the config home
    // burns either way, and new sessions (DWS_DISABLE_KEYCHAIN=1) never
    // write a keychain token at all.
    await getDingtalkConnectorDriver().logoutInstance(triple.accountId, triple.productSpaceId)
    getDingtalkConnectorDriver().removeInstanceHome(triple.accountId, triple.productSpaceId)
  } else if (connectorId === 'wecom') {
    // POO-486 U3: the long connection closes (the stored BotID/Secret
    // credential burns in the unified tail delete below)。
    getWecomConnectorDriver().cancelActiveSession(triple.accountId, triple.productSpaceId)
  } else if (connectorId === 'wechat') {
    // POO-486 U4: 断开 = 关 worker 长连接 + 卡回未连接。pairing grant 保留
    // （重新连接免扫码）；彻底清除走 Settings 的 forget（删 grant + 游标
    // 目录）。本通道的凭据行在 gateway 侧按 workspace 存
    // （messaging_bearer::{workspaceId}::wechat），不占 connector 凭据键。
    const registry = deps.messagingRegistry
    if (registry) {
      await registry.disconnectPlatform(triple.workspaceId, 'wechat').catch(() => {})
    }
    wechatWorkspaceSpaces.delete(triple.workspaceId)
  }
  // POO-635 card B (易错②): the three per-branch credential deletes folded
  // into ONE tail delete that runs AFTER the teardown chain — EVERY
  // connector EXCEPT wechat burns its connector-scoped credential (wechat's
  // pairing grant rides the gateway's workspace-scoped messaging_bearer key
  // and is deliberately KEPT so a reconnect resumes without a new scan).
  // Tool seats hit the same delete with their seat id. A missing key is a
  // no-op and never fails the disconnect.
  if (connectorId !== 'wechat') {
    try {
      await getCredentialManager().delete({
        type: 'connector',
        accountId: triple.accountId,
        spaceId: triple.productSpaceId,
        connectorId: connectorId,
      })
    } catch {
      // A missing key must not fail the disconnect.
    }
  }
  const instances = removeConnectorInstance(triple.accountId, triple.productSpaceId, connectorId)
  pushInstancesChanged(server, triple.accountId, triple.productSpaceId, instances)
  // POO-635 card B: tool seats ride MCP sources inside LIVE sessions —
  // reload the scope so running sessions drop the disconnected seat at
  // once. POO-637 评审修复 P2-3: this runs AFTER the row delete + push and
  // fire-and-forget (never blocking the RPC return) — the reload READS the
  // store, and running it before the delete raced a fresh read of
  // "row still present, credential already gone". Messaging bundles keep
  // their own channel teardown above; a reload hiccup never fails the
  // disconnect.
  const sessionManager = deps.sessionManager
  if (isToolConnectorId(connectorId) && sessionManager
    && typeof sessionManager.reloadSourcesForScope === 'function') {
    void sessionManager
      .reloadSourcesForScope({ accountId: triple.accountId, productSpaceId: triple.productSpaceId })
      .catch(() => {})
  }
}

/**
 * POO-635 card B (评审修订 3): the expiry hook for card D's session wiring —
 * a tool seat's stored token expired and the read-time refresh failed. The
 * row AND the credential go (types.ts: auth_expired = the row and the
 * credential go, the push explains why) and the CHANGED push carries
 * lastConnectFailure { reason: 'auth_expired' } so the renderer toast can
 * say it. Shared has no RPC push capability — the push stays in the main
 * process; card D calls this through the onExpired callback injected via
 * buildConnectorMcpServers(scope, { onExpired }). Never throws (the
 * extraServers chain is sync-wrapped by base-agent and a throw here would
 * skip the user sources' sync).
 */
export function notifyToolConnectorExpired(
  server: RpcServer,
  accountId: string,
  productSpaceId: string,
  // POO-637 评审修复 (P3-4): the expiry hook is TOOL-SEAT only (card D's
  // onExpired wiring) — the signature narrows from AnyConnectorId so a
  // messaging id cannot pass by accident.
  connectorId: ToolConnectorId,
): void {
  try {
    // wechat never holds a connector-slot credential (the pairing grant rides
    // the gateway's workspace key) — the unified disconnect rule inverted:
    // everything else burns its connector credential on the way out.
    // (评审修复 P3-4: unreachable for the narrowed ToolConnectorId signature —
    // kept as out-of-contract defense, compared on the widened union.)
    if ((connectorId as AnyConnectorId) !== 'wechat') {
      void getCredentialManager().delete({
        type: 'connector',
        accountId,
        spaceId: productSpaceId,
        connectorId,
      }).catch(() => {})
    }
    const instances = removeConnectorInstance(accountId, productSpaceId, connectorId)
    pushInstancesChanged(server, accountId, productSpaceId, instances, {
      connectorId,
      reason: 'auth_expired',
    })
    writeDiagEvent({ event: 'connector_connect_finished', connector: connectorId, ok: false, reason: 'auth_expired' })
  } catch {
    // Never throw — the session's source sync must keep running.
  }
}

/**
 * POO-486 U3 (真机重设计) — the WeCom QR pairing outcome wiring. The session
 * is created BEFORE the row flips (P1-5); outcomes drive the rows:
 * - connected → credentials stored (Secret rides ONLY this once) → the
 *   existing long-connection flow starts (beginWecomConnect) → the poll
 *   flips the card green;
 * - credential-save failure / long-connection start failure → back to
 *   未连接 with the honest reason family;
 * - cancelled (a disconnect during pairing) → the disconnect owns the row;
 * - failed (the 5-minute window lapsed without a grant) → back to 未连接.
 * The wizard window closes on every settle path.
 */
function wireWecomQrOutcome(
  deps: ConnectorHandlerDeps,
  server: RpcServer,
  accountId: string,
  productSpaceId: string,
  session: WecomQrPairingSession,
  workspaceId?: string,
): void {
  const wecomDriver = getWecomConnectorDriver()
  const scopeKey = `${accountId}::${productSpaceId}::wecom`
  // POO-577 U4-B: the QR wizard's close guard. The flow's own authorization
  // signal = the pairing session got its credentials (the poll's success
  // verdict). Timeout → a USER cancel; the cancelled outcome below carries
  // the U4-D-1 diag.
  const closeGuard = armConnectorCloseGuard({
    deps,
    connectorId: 'wecom',
    stillLive: () => wecomDriver.hasActiveQrPairing(accountId, productSpaceId),
    isAuthorized: () => wecomDriver.isQrPairingAuthorized(accountId, productSpaceId),
    onTimeout: () => {
      clearPendingConnect(scopeKey)
      try {
        const rows = removeConnectorInstance(accountId, productSpaceId, 'wecom')
        pushInstancesChanged(server, accountId, productSpaceId, rows)
      } catch {
        // Same store-vanished tolerance as every other path.
      }
    },
  })
  writeDiagEvent({ event: 'connector_connect_started', connector: 'wecom' })
  void session.done
    .then(async (outcome) => {
      if (outcome.outcome === 'connected') {
        try {
          await getCredentialManager().set({
            type: 'connector',
            accountId,
            spaceId: productSpaceId,
            connectorId: 'wecom',
          }, { value: JSON.stringify(outcome.credentials) })
        } catch (error) {
          try {
            const rows = removeConnectorInstance(accountId, productSpaceId, 'wecom')
            pushInstancesChanged(server, accountId, productSpaceId, rows, {
              connectorId: 'wecom',
              reason: 'network_error',
            })
          } catch {
            // Same store-vanished tolerance as every other path.
          }
          writeDiagEvent({
            event: 'connector_connect_finished',
            connector: 'wecom',
            ok: false,
            reason: error instanceof Error ? error.message : 'credential save failed',
          })
          return
        }
        try {
          await beginWecomConnect(server, accountId, productSpaceId, workspaceId)
        } catch (error) {
          try {
            const rows = removeConnectorInstance(accountId, productSpaceId, 'wecom')
            pushInstancesChanged(server, accountId, productSpaceId, rows, {
              connectorId: 'wecom',
              reason: 'network_error',
            })
          } catch {
            // Same store-vanished tolerance as above.
          }
          writeDiagEvent({
            event: 'connector_connect_finished',
            connector: 'wecom',
            ok: false,
            reason: error instanceof Error ? error.message : 'wecom connect failed',
          })
        }
        return
      }
      if (outcome.outcome === 'cancelled') {
        // POO-577 U4-D-1: a user cancel (×按钮 / close-guard timeout) is a
        // distinguishable, non-failing diag event — and (U4-D-2) NO
        // lastConnectFailure push. The disconnect owns the row/push.
        writeDiagEvent({ event: 'connector_connect_finished', connector: 'wecom', ok: true, reason: 'user_cancelled', durationMs: outcome.durationMs })
        return
      }
      try {
        const rows = removeConnectorInstance(accountId, productSpaceId, 'wecom')
        // POO-577 U4-E-5: the 5-minute window's lapse says WHY (qr_expired)
        // — the renderer's toast explains and offers「再试一次」.
        pushInstancesChanged(server, accountId, productSpaceId, rows, {
          connectorId: 'wecom',
          reason: outcome.reason,
          ...(outcome.reason === 'timeout' ? { detail: 'qr_expired' as const } : {}),
        })
      } catch {
        // Same store-vanished tolerance as above.
      }
      writeDiagEvent({
        event: 'connector_connect_finished',
        connector: 'wecom',
        ok: false,
        reason: outcome.reason,
        ...(outcome.reason === 'timeout' ? { detail: 'qr_expired' as const } : {}),
        durationMs: outcome.durationMs,
      })
    })
    .finally(() => {
      // POO-577 复审 3: ownership-checked settle (see the Feishu wire).
      const wasOurGuard = closeGuard.ownsGuard()
      closeGuard.disarm()
      // The wizard window's job is done (green / cancelled / failed) —
      // close it (the Today auto-close behavior), only while it is OURS.
      if (wasOurGuard && typeof deps.windowManager?.closeConnectorAuthWindow === 'function') {
        deps.windowManager.closeConnectorAuthWindow('wecom')
      }
    })
}

/**
 * POO-486 U2 — the Feishu device-code connect flow (spec §5.1/§5.2), split
 * for P1-5: the session is created FIRST (startFeishuSession — its sync
 * throws fail the RPC with the row untouched), the row flips after, and
 * wireFeishuOutcome drives the rows from the outcome:
 * - connected → upsert 'connected' (卡片翻绿),
 * - user_cancelled → back to 未连接 (row removed; a cancel rides DISCONNECT,
 *   which burns the instance home itself),
 * - failed (cli_exit / timeout / cli_error / spawn_failed) → back to 未连接
 *   AND the instance home BURNS (P1-4c): a session that died mid-flow may
 *   have already written config/device state — tokens never linger on disk.
 * Analytics (开始/完成/时长) ride the diag log — counts and codes only.
 */
function startFeishuSession(
  deps: ConnectorHandlerDeps,
  accountId: string,
  productSpaceId: string,
  extraHooks: Record<string, unknown> = {},
): FeishuConnectSession {
  const session = getFeishuConnectorDriver().startConnect(accountId, productSpaceId, {
    onVerificationUrl: (url) => {
      // The pairing page opens in Polo's OWN dedicated auth window (the
      // Today pattern — 独立小窗、连上自动关), never the user's browser.
      // Older windowManager doubles (tests) only know openExternalUrl.
      const wm = deps.windowManager
      if (typeof wm?.openConnectorAuthWindow === 'function') wm.openConnectorAuthWindow(url, 'feishu')
      else wm?.openExternalUrl(url, 'connector-feishu')
    },
    // POO-663 U5 (FCONN-01): the create stage settled — tear the stale
    // create-page window down NOW (the login page's URL re-opens a fresh one
    // through onVerificationUrl above). The conservative swap
    // (`swapConnectorAuthWindow`) keeps the close-guard registration, so the
    // NEW window's manual close still cancels (FCONN-08). Doubles without
    // the method (e2e harness stubs, older test doubles) skip the swap —
    // byte-identical to the pre-663 behavior.
    onCreateStageDone: () => {
      const wm = deps.windowManager
      if (typeof wm?.swapConnectorAuthWindow === 'function') wm.swapConnectorAuthWindow('feishu')
    },
    ...(extraHooks as Record<string, never>),
  })
  pendingFeishuSessions.set(`${accountId}::${productSpaceId}::feishu`, session)
  writeDiagEvent({ event: 'connector_connect_started', connector: 'feishu' })
  return session
}

function wireFeishuOutcome(
  deps: ConnectorHandlerDeps,
  server: RpcServer,
  workspaceId: string,
  accountId: string,
  productSpaceId: string,
  session: FeishuConnectSession,
): void {
  const orchestrator = getFeishuChannelOrchestrator()
  const scopeKey = `${accountId}::${productSpaceId}::feishu`
  const feishuDriver = getFeishuConnectorDriver()
  // POO-577 U4-B: arm the close guard — a user close on the auth window
  // hides it and waits for the flow's OWN authorization signal (the session
  // poll's authorized note / the L2 exchange's clean exit; 实测红线: no
  // independent probe). Timeout → a USER cancel (diag below, row back to
  // 「+」, no failure push).
  const closeGuard = armConnectorCloseGuard({
    deps,
    connectorId: 'feishu',
    stillLive: () => feishuDriver.hasActiveSession(accountId, productSpaceId),
    isAuthorized: () => feishuDriver.isSessionAuthorized(accountId, productSpaceId),
    onTimeout: () => {
      // U4-D-1: the close-guard cancel writes its own user_cancelled diag
      // (the driver's cancelled outcome deliberately stays silent — the
      // ×按钮/DISCONNECT funnel is the orchestrator's disconnect event).
      writeDiagEvent({ event: 'connector_connect_finished', connector: 'feishu', ok: true, reason: 'user_cancelled' })
      clearPendingConnect(scopeKey)
      try {
        const rows = removeConnectorInstance(accountId, productSpaceId, 'feishu')
        pushInstancesChanged(server, accountId, productSpaceId, rows)
      } catch {
        // Same store-vanished tolerance as every other path.
      }
      // POO-577 复审 5: the timeout cancel reuses the DISCONNECT cleanup —
      // the instance home burns only after the session settled: the settle
      // itself runs the connect flow's finish sequence (the message stage's
      // own consumer stop, then the entry dispose), so the removal never
      // pulls the temp entry out from under a consumer that is still
      // stopping. A half-finished grant must never quietly survive as
      //「续接」state for the next「+」click.
      void session.done.then(() => {
        try {
          feishuDriver.removeInstanceHome(accountId, productSpaceId)
        } catch {
          // Best-effort burn — matches the DISCONNECT tolerance.
        }
      })
    },
  })
  void session.done
    .then(async (outcome) => {
      if (outcome.outcome === 'connected') {
        if (orchestrator.wantsMessagingStage()) {
          // POO-513 U7: the row merge + channel adoption + welcome + push
          // are the orchestrator's (its onChannelState('ready') already
          // stamped messaging during the session).
          await orchestrator.handleFeishuConnected(workspaceId, {
            accountId,
            productSpaceId,
          }, outcome)
        } else {
          try {
            const instances = upsertConnectorInstance(accountId, productSpaceId, {
              connectorId: 'feishu',
              status: 'connected',
              connectedAt: new Date().toISOString(),
            })
            pushInstancesChanged(server, accountId, productSpaceId, instances)
          } catch {
            // The scope store vanished mid-connect (sandbox/tests) — the next
            // GET re-syncs the renderer to the real state.
          }
        }
        writeDiagEvent({ event: 'connector_connect_finished', connector: 'feishu', ok: true, durationMs: outcome.durationMs })
        // R2 B1: 以后连上再补 — the first-insight auto-trigger.
        maybeAutoStartInsightOnConnect(server, accountId, productSpaceId, workspaceId)
        return
      }
      if (outcome.outcome === 'cancelled') {
        // The disconnect owns the row/push AND the instance-home burn —
        // nothing to add here.
        return
      }
      // POO-513 U7 (易错清单): a started channel stops BEFORE the burn.
      if (orchestrator.wantsMessagingStage()) {
        await orchestrator.failFeishuChannel({ accountId, productSpaceId })
      }
      try {
        const instances = removeConnectorInstance(accountId, productSpaceId, 'feishu')
        // POO-576 review (P1): the failure push carries the coarse detail
        // bucket (path_too_long / tool_error / …) the driver classified.
        // detail 透传到此为止；人话文案由连接流程体验卡的渲染层单元落地
        // （U5，单独单元）。
        pushInstancesChanged(server, accountId, productSpaceId, instances, {
          connectorId: 'feishu',
          reason: outcome.reason,
          ...(outcome.detail ? { detail: outcome.detail } : {}),
        })
      } catch {
        // Same store-vanished tolerance as above.
      }
      // P1-4c: a FAILED session (cli_exit / timeout / …) burns the instance
      // config home — whatever the CLI already wrote (config, device code,
      // a half-finished grant) must never linger.
      getFeishuConnectorDriver().removeInstanceHome(accountId, productSpaceId)
      writeDiagEvent({
        event: 'connector_connect_finished',
        connector: 'feishu',
        ok: false,
        reason: outcome.reason,
        durationMs: outcome.durationMs,
      })
    })
    .finally(() => {
      // POO-577 复审 3: everything below is OWNERSHIP-checked — a residual
      // session's late settle must not delete a NEW session's pending
      // registration, guard, or window.
      if (pendingFeishuSessions.get(`${accountId}::${productSpaceId}::feishu`) === session) {
        pendingFeishuSessions.delete(`${accountId}::${productSpaceId}::feishu`)
      }
      // The close guard is disarmed first (a late close request must pass
      // through) — token-checked, only OUR registration.
      const wasOurGuard = closeGuard.ownsGuard()
      closeGuard.disarm()
      // The connect session settled (green / cancelled / failed) — the auth
      // window's job is done, close it (Today's auto-close behavior). Only
      // when OUR guard was still the registered one: a residual restart has
      // already re-armed a newer session's guard and window.
      if (wasOurGuard && typeof deps.windowManager?.closeConnectorAuthWindow === 'function') {
        deps.windowManager.closeConnectorAuthWindow('feishu')
      }
    })
}

/**
 * POO-486 U3 — the DingTalk device-code connect flow (bundled dws CLI,
 * `auth login --device`). The card sits on 'connecting' while the driver
 * runs the device flow and polls `auth status`; outcomes drive the rows:
 * - connected → upsert 'connected' (卡片翻绿),
 * - user_cancelled / any failure → back to 未连接 (row removed); the reason
 *   family (user_cancelled / timeout / admin_pending / cli_error /
 *   spawn_failed) rides the CHANGED push's lastConnectFailure for the one
 *   renderer toast;
 * - 审批卡住态: when the org's CLI access still awaits the admin's approval,
 *   the row flips to 'connecting' + error 'admin_pending' (a stable machine
 *   marker, not free text) — the card shows the explicit「等待管理员确认」
 *   state line with forwardable copy text; approval then flips it green
 *   through the SAME polling, with no further user action in Polo.
 * Analytics (开始/完成/时长) ride the diag log — counts and codes only.
 */
function startDingtalkSession(
  server: RpcServer,
  deps: ConnectorHandlerDeps,
  accountId: string,
  productSpaceId: string,
): DingtalkConnectSession {
  const session = getDingtalkConnectorDriver().startConnect(accountId, productSpaceId, {
    onVerificationUrl: (url) => {
      // The device-code page opens in Polo's OWN dedicated auth window (the
      // Today pattern), never the user's browser. Older windowManager
      // doubles (tests) only know openExternalUrl.
      const wm = deps.windowManager
      if (typeof wm?.openConnectorAuthWindow === 'function') wm.openConnectorAuthWindow(url, 'dingtalk')
      else wm?.openExternalUrl(url, 'connector-dingtalk')
    },
    onAdminPending: () => {
      // Mirror the stall into the row so the card can show the wait line.
      // The store-vanished tolerance matches every other upsert here.
      try {
        const instances = upsertConnectorInstance(accountId, productSpaceId, {
          connectorId: 'dingtalk',
          status: 'connecting',
          error: 'admin_pending',
        })
        pushInstancesChanged(server, accountId, productSpaceId, instances)
      } catch {
        // Same store-vanished tolerance as above.
      }
    },
  })
  pendingDingtalkSessions.set(`${accountId}::${productSpaceId}::dingtalk`, session)
  writeDiagEvent({ event: 'connector_connect_started', connector: 'dingtalk' })
  return session
}

function wireDingtalkOutcome(
  deps: ConnectorHandlerDeps,
  server: RpcServer,
  accountId: string,
  productSpaceId: string,
  session: DingtalkConnectSession,
): void {
  const dingtalkDriver = getDingtalkConnectorDriver()
  const scopeKey = `${accountId}::${productSpaceId}::dingtalk`
  // POO-577 U4-B: the close guard (same discipline as the Feishu wire) —
  // the session poll's authorized note is the flow's own signal. Timeout →
  // a USER cancel; the cancelled outcome below carries the U4-D-1 diag.
  const closeGuard = armConnectorCloseGuard({
    deps,
    connectorId: 'dingtalk',
    stillLive: () => dingtalkDriver.hasActiveSession(accountId, productSpaceId),
    isAuthorized: () => dingtalkDriver.isSessionAuthorized(accountId, productSpaceId),
    onTimeout: () => {
      clearPendingConnect(scopeKey)
      try {
        const rows = removeConnectorInstance(accountId, productSpaceId, 'dingtalk')
        pushInstancesChanged(server, accountId, productSpaceId, rows)
      } catch {
        // Same store-vanished tolerance as every other path.
      }
      // POO-577 复审 5: the timeout cancel reuses the DISCONNECT cleanup —
      // keychain logout first, then the scorched-earth home removal, both
      // after the session settled (children dead).
      void session.done.then(async () => {
        try {
          await dingtalkDriver.logoutInstance(accountId, productSpaceId)
        } catch {
          // Best-effort logout — matches the DISCONNECT tolerance.
        }
        try {
          dingtalkDriver.removeInstanceHome(accountId, productSpaceId)
        } catch {
          // Best-effort burn.
        }
      })
    },
  })
  void session.done
    .then((outcome) => {
      if (outcome.outcome === 'connected') {
        try {
          const instances = upsertConnectorInstance(accountId, productSpaceId, {
            connectorId: 'dingtalk',
            status: 'connected',
            connectedAt: new Date().toISOString(),
          })
          pushInstancesChanged(server, accountId, productSpaceId, instances)
        } catch {
          // The scope store vanished mid-connect — the next GET re-syncs.
        }
        writeDiagEvent({ event: 'connector_connect_finished', connector: 'dingtalk', ok: true, durationMs: outcome.durationMs })
        // R2 B1: 以后连上再补 — the first-insight auto-trigger (this flow has
        // no workspace binding; representative queries fall back to projects).
        void maybeAutoStartInsightOnConnect(server, accountId, productSpaceId)
        return
      }
      if (outcome.outcome === 'cancelled') {
        // POO-577 U4-D-1: a user cancel (×按钮 / close-guard timeout) is a
        // distinguishable, non-failing diag event — and (U4-D-2) NO
        // lastConnectFailure push.
        writeDiagEvent({ event: 'connector_connect_finished', connector: 'dingtalk', ok: true, reason: 'user_cancelled', durationMs: outcome.durationMs })
        // The disconnect owns the row/push AND the logout+burn — nothing to
        // add here.
        return
      }
      try {
        const instances = removeConnectorInstance(accountId, productSpaceId, 'dingtalk')
        pushInstancesChanged(server, accountId, productSpaceId, instances, {
          connectorId: 'dingtalk',
          reason: outcome.reason,
        })
      } catch {
        // Same store-vanished tolerance as above.
      }
      // P1-4c + P1-3: a FAILED session burns the instance state in the
      // background (best-effort keychain logout first, then the
      // scorched-earth dir removal) — the failure push above already went
      // out, and no partially-written dws config/token lingers on disk.
      void (async () => {
        await getDingtalkConnectorDriver().logoutInstance(accountId, productSpaceId)
        getDingtalkConnectorDriver().removeInstanceHome(accountId, productSpaceId)
      })()
      writeDiagEvent({
        event: 'connector_connect_finished',
        connector: 'dingtalk',
        ok: false,
        reason: outcome.reason,
        durationMs: outcome.durationMs,
      })
    })
    .finally(() => {
      // POO-577 复审 3: ownership-checked settle (see the Feishu wire).
      if (pendingDingtalkSessions.get(`${accountId}::${productSpaceId}::dingtalk`) === session) {
        pendingDingtalkSessions.delete(`${accountId}::${productSpaceId}::dingtalk`)
      }
      const wasOurGuard = closeGuard.ownsGuard()
      closeGuard.disarm()
      // Session settled (green / cancelled / admin-stall death) — close the
      // auth window (only while it is still OUR window). The admin-pending
      // stall keeps the SESSION alive (and the window open) until it
      // resolves or the deadline hits.
      if (wasOurGuard && typeof deps.windowManager?.closeConnectorAuthWindow === 'function') {
        deps.windowManager.closeConnectorAuthWindow('dingtalk')
      }
    })
}

/**
 * POO-486 U3 / POO-578 U6 — the WeCom robot long-connection flow. Called
 * ONLY from the QR pairing settlement (wireWecomQrOutcome), where the grant
 * handed back BotID+Secret and they were JUST persisted — the driver session
 * starts BEFORE the row flips (P1-5), so a refused session start
 * (CONNECT_SESSION_EXISTS / driver failure) throws with the row untouched
 * and the caller's catch returns the card to 未连接. The stored-credential
 * read itself cannot realistically miss (just-written); if it ever does, the
 * generic CONNECTORS_WECOM_CONNECT_FAILED throw rides the SAME caller catch
 * (row removed + network_error push) — the dedicated CREDENTIALS_REQUIRED
 * code is gone with the manual path (POO-578 U6-2).
 */
async function beginWecomConnect(
  server: RpcServer,
  accountId: string,
  productSpaceId: string,
  workspaceId?: string,
): Promise<ConnectionInstance[]> {
  const driver = getWecomConnectorDriver()
  let credentials: WecomCredentials | null = null
  try {
    const stored = await getCredentialManager().get({
      type: 'connector',
      accountId,
      spaceId: productSpaceId,
      connectorId: 'wecom',
    })
    credentials = stored?.value ? parseWecomCredentialValue(stored.value) : null
  } catch {
    credentials = null
  }
  // POO-578 U6: unreachable from the QR settlement (credentials were just
  // stored there) — kept fail-closed on the generic family, whose caller
  // catch is the existing failure path (row removal + honest push).
  if (!credentials) throw new Error('CONNECTORS_WECOM_CONNECT_FAILED')

  let session: WecomConnectSession
  try {
    // POO-516 V11: the wecom channel orchestrator owns the message stage —
    // the connect hooks (inbound door / ACK / three-state disconnected)
    // route through it; the credential read backs the boot restore's
    // orphan check with the same seam.
    const orchestrator = getWecomChannelOrchestrator()
    const orchestratorHooks = workspaceId !== undefined
      ? orchestrator.wecomConnectHooks(workspaceId, { accountId, productSpaceId })
      : {}
    session = driver.startConnect(accountId, productSpaceId, credentials, {
      ...orchestratorHooks,
      // POO-514 V7 收敛: the onDisconnected closure is the ORCHESTRATOR's —
      // its handleDisconnected is the single row-deletion + 人话 push point
      // (the handlers-side duplicate copy was folded there in V7).
    })
  } catch (error) {
    if (error instanceof Error && error.message === 'CONNECT_SESSION_EXISTS') throw error
    throw new Error('CONNECTORS_WECOM_CONNECT_FAILED')
  }
  // The session is live — NOW the row flips to connecting (P1-5).
  const instances = upsertConnectorInstance(accountId, productSpaceId, {
    connectorId: 'wecom',
    status: 'connecting',
  })
  pushInstancesChanged(server, accountId, productSpaceId, instances)
  pendingWecomSessions.set(`${accountId}::${productSpaceId}::wecom`, session)
  writeDiagEvent({ event: 'connector_connect_started', connector: 'wecom' })
  wireWecomOutcome(server, accountId, productSpaceId, session, workspaceId)
  return instances
}

function wireWecomOutcome(
  server: RpcServer,
  accountId: string,
  productSpaceId: string,
  session: WecomConnectSession,
  workspaceId?: string,
): void {
  void session.done
    .then(async (outcome) => {
      if (outcome.outcome === 'connected') {
        // POO-516 V11: the channel orchestrator owns the connected path —
        // row merge (no owner until the claim flow) + the bridged adapter
        // over the LIVE session + push (NO welcome: the owner speaks first).
        if (workspaceId !== undefined) {
          try {
            await getWecomChannelOrchestrator().handleWecomConnected(
              workspaceId,
              { accountId, productSpaceId },
              session,
            )
          } catch {
            // The registry hiccup must not fail the green card.
          }
        } else {
          try {
            const instances = upsertConnectorInstance(accountId, productSpaceId, {
              connectorId: 'wecom',
              status: 'connected',
              connectedAt: new Date().toISOString(),
            })
            pushInstancesChanged(server, accountId, productSpaceId, instances)
          } catch {
            // The scope store vanished mid-connect — the next GET re-syncs.
          }
        }
        writeDiagEvent({ event: 'connector_connect_finished', connector: 'wecom', ok: true, durationMs: outcome.durationMs })
        // R2 B1: 以后连上再补 — the first-insight auto-trigger.
        maybeAutoStartInsightOnConnect(server, accountId, productSpaceId, workspaceId)
        return
      }
      // POO-516 V11: 失败先停 — the started channel stops before the burn.
      void getWecomChannelOrchestrator().handleChannelStopped({ accountId, productSpaceId }).catch(() => {})
      if (outcome.outcome === 'cancelled') {
        // The disconnect owns the row/push — nothing to add here.
        return
      }
      try {
        const instances = removeConnectorInstance(accountId, productSpaceId, 'wecom')
        pushInstancesChanged(server, accountId, productSpaceId, instances, {
          connectorId: 'wecom',
          reason: outcome.reason,
        })
      } catch {
        // Same store-vanished tolerance as above.
      }
      writeDiagEvent({
        event: 'connector_connect_finished',
        connector: 'wecom',
        ok: false,
        reason: outcome.reason,
        durationMs: outcome.durationMs,
      })
    })
    .finally(() => {
      pendingWecomSessions.delete(`${accountId}::${productSpaceId}::wecom`)
    })
}
