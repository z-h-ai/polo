/**
 * POO-516 V11 — the WeCom channel orchestrator: the FULL LIFECYCLE MIRROR of
 * the feishu channel orchestrator (POO-513 U7), wecom-flavored:
 *
 *   连接成功  → row merge (status/connectedAt/messaging — NO owner here: the
 *              robot's master claims via the owner gate) → bridged adapter
 *              (platform 'wecom', inbound fed by the V10 driver hooks,
 *              sendText delegating to sendWecomResponse with the channel's
 *              last callback response echoed) → mapping write + fence
 *              warm-up → NO welcome (the platform forbids Polo speaking
 *              first — firstMessageHint) → push.
 *   断开      → FIXED order (停消费 session.cancel → 注销 adapter unregister
 *              → 恢复语义 n/a (wecom has no manual twin channel) → the row
 *              stays with the caller).
 *   失败      → the started channel stops BEFORE the burn logic.
 *   启动恢复  → connected rows of the ACTIVE space restart their channel
 *              (NO welcome); credentials unreadable = the driver state died
 *              with the previous process → orphan cleanup (row removed).
 *   空间切换  → other spaces' channels stop (cancel + unregister).
 *   撤销/互踢/权限拒绝 → three terminal states: kicked (close-code
 *              classified) removes the row with the wecomKicked push;
 *              permission_denied (subscribe classified) removes it with the
 *              permission push; transient rides the bounded reconnect.
 *
 * The wecom runtime row deliberately STAYS OUT of the gateway's built-in
 * restore/inspection arrays — this orchestrator owns the lifecycle (tests
 * pin the inspection non-interference).
 */
import type { PlatformType } from '@polo-ai/messaging-gateway'
import { BridgedAdapter } from '@polo-ai/messaging-gateway'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { pushTyped, type RpcServer } from '@polo-ai/server-core/transport'
import { writeDiagEvent } from '@polo-ai/shared/diagnostics'
import { getRuntimeActiveProductSpace } from '@polo-ai/server-core/runtime/product-space-executions'
import {
  CONNECTOR_PACKAGES,
  type ConnectorId,
  type ConnectionInstance,
} from '@polo-ai/shared/connectors'
import { readConnectorInstances, removeConnectorInstance, upsertConnectorInstance } from '@polo-ai/shared/connectors/storage'
import type { ConnectorChannelDeps } from '@polo-ai/messaging-gateway'
import { getWecomConnectorDriver } from './wecom-data-plane'
import type {
  WecomConnectSession,
  WecomCredentials,
  WecomInboundMessage,
} from './wecom-driver'
import type { OrchestratorLogger } from './feishu-channel-orchestrator'

export interface WecomChannelScope {
  accountId: string
  productSpaceId: string
}

export interface WecomChannelOrchestratorConfig {
  /** Push transport for connectors:changed. */
  server: RpcServer
  /** The messaging registry — the external-adapter door (structural). */
  registry: {
    registerExternalAdapter(workspaceId: string, adapter: unknown): Promise<void>
    unregisterExternalAdapter(workspaceId: string, platform: PlatformType): Promise<void>
  }
  /**
   * Credential resolution for the boot restore (the connector credential
   * key read). null/unreadable = the driver state died with the previous
   * process → orphan cleanup.
   */
  resolveCredentials: (scope: WecomChannelScope) => Promise<WecomCredentials | null>
  /** The message stage runs only when true (main: always true). */
  enableMessaging: boolean
  logger?: OrchestratorLogger
}

interface LiveWecomChannel {
  session: WecomConnectSession
  adapter: BridgedAdapter
  workspaceId: string
  scope: WecomChannelScope
  /** The channel's last callback response blob per sender (the reply echo). */
  lastResponse: Map<string, unknown>
}

const instKey = (scope: WecomChannelScope): string =>
  `${scope.accountId}::${scope.productSpaceId}::wecom`

export class WecomChannelOrchestrator {
  private config: WecomChannelOrchestratorConfig | null = null
  private readonly channels = new Map<string, LiveWecomChannel>()
  /** POO-513 U6 交接 mirror: workspaceId → the space whose card owns the channel. */
  readonly workspaceScopeMap = new Map<string, WecomChannelScope>()

  configure(config: WecomChannelOrchestratorConfig): void {
    this.config = config
  }

  get configured(): boolean {
    return this.config !== null
  }

  /** Whether new wecom connects should activate the message stage. */
  wantsMessagingStage(): boolean {
    return this.config !== null && this.config.enableMessaging
  }

  /** U6 交接 mirror: workspace→space mapping write + fence warm-up. */
  registerWorkspaceScope(workspaceId: string, scope: WecomChannelScope): void {
    this.workspaceScopeMap.set(workspaceId, scope)
    void getRuntimeActiveProductSpace()
  }

  /** N1 mirror: the PURE-LOCAL boot step (connector-store reads only). */
  learnWorkspaceScopes(workspaceId: string, scope: WecomChannelScope): void {
    try {
      const row = readConnectorInstances(scope.accountId, scope.productSpaceId)
        .find(candidate => candidate.connectorId === 'wecom')
      if (!row || row.status !== 'connected') return
      this.registerWorkspaceScope(workspaceId, scope)
    } catch {
      // Unreadable store — nothing to learn.
    }
  }

  /**
   * The driver hooks for ONE connect (the V10 surface): pre-adopt inbound
   * drops (the adapter exists only after connected), the ACK default stays
   * the driver's no-op, onAuthenticated stamps messaging ready, and the
   * three-state onDisconnected routes here.
   */
  wecomConnectHooks(workspaceId: string, scope: WecomChannelScope): {
    onAuthenticated?: () => void
    onInbound?: (message: WecomInboundMessage) => void
    onAck?: (message: WecomInboundMessage) => void
    onDisconnected?: (reason: string) => void
    onReconnecting?: () => void
  } {
    if (!this.wantsMessagingStage()) return {}
    this.registerWorkspaceScope(workspaceId, scope)
    return {
      onAuthenticated: () => {
        try {
          this.writeChannelState(scope, 'ready')
        } catch {
          // A store hiccup must not fail the connect flow.
        }
      },
      // POO-664 U5b (FEED-06): the bounded reconnect window (3×5s) flips the
      // row to 'reconnecting' — the row must not pretend online while the
      // session fights to come back. A success re-fires onAuthenticated
      // (→ 'ready'); exhaustion walks the existing row-removal path.
      // NO recovery notice — wecom replies ride the user-message callback's
      // response frame, the platform cannot be spoken to first.
      onReconnecting: () => {
        try {
          this.writeChannelState(scope, 'reconnecting')
        } catch {
          // A store hiccup must not fail the reconnect window.
        }
      },
      onInbound: (message) => {
        // Pre-registration inbound: dropped (the adapter exists only after
        // connected — the master has not been greeted yet).
        const channel = this.channels.get(instKey(scope))
        channel?.adapter.emitIncoming(this.toIncoming(message))
        // The reply echo: remember the callback's response blob per sender.
        channel?.lastResponse.set(message.userId, message.response)
      },
      onDisconnected: (reason) => {
        void this.handleDisconnected(workspaceId, scope, reason).catch(() => {})
      },
    }
  }

  /**
   * The connected outcome (handlers' wired result): merges the row (NO
   * owner — the claim flow lands it later), adopts the channel (the bridged
   * adapter over the LIVE driver session), and pushes. NO welcome — the
   * platform forbids Polo speaking first.
   */
  async handleWecomConnected(
    workspaceId: string,
    scope: WecomChannelScope,
    session: WecomConnectSession,
  ): Promise<void> {
    const config = this.config
    if (!config) return
    this.registerWorkspaceScope(workspaceId, scope)

    // ① Row merge: NO owner here (the owner gate's claim flow lands it);
    //    messaging.state='ready' (the session IS the message stage).
    try {
      const existing = readConnectorInstances(scope.accountId, scope.productSpaceId)
        .find(row => row.connectorId === 'wecom')
      const next: ConnectionInstance = {
        connectorId: 'wecom',
        status: 'connected',
        connectedAt: existing?.connectedAt ?? new Date().toISOString(),
        ...(existing?.error ? { error: existing.error } : {}),
        ...(existing?.owner ? { owner: existing.owner } : {}),
        messaging: {
          state: existing?.messaging?.state === 'unavailable' ? 'unavailable' : 'ready',
          ...(existing?.messaging?.firstInboundAt ? { firstInboundAt: existing.messaging.firstInboundAt } : {}),
        },
      }
      const instances = upsertConnectorInstance(scope.accountId, scope.productSpaceId, next)
      this.pushChanged(scope, instances)
    } catch {
      // The store vanished — the next push re-syncs.
    }

    // ② The channel: the bridged adapter over the LIVE driver session.
    if (!this.channels.has(instKey(scope))) {
      this.adoptChannel(workspaceId, scope, session)
    }

    // ③ Push the merged row.
    try {
      const instances = readConnectorInstances(scope.accountId, scope.productSpaceId)
      this.pushChanged(scope, instances)
    } catch {
      // Same store tolerance.
    }
    writeDiagEvent({ event: 'connector_connect_finished', connector: 'wecom', ok: true })
  }

  /**
   * The DISCONNECT stop sequence (order FIXED, 易错清单): 停消费
   * (session.cancel) → 注销 (adapter unregister) → 恢复语义 n/a (wecom has
   * no manual twin channel) → the ROW stays with the caller (the existing
   * DISCONNECT handler owns the removal/push).
   */
  async disconnectWecomChannel(workspaceId: string, scope: WecomChannelScope): Promise<void> {
    const key = instKey(scope)
    const channel = this.channels.get(key)
    if (channel) {
      this.channels.delete(key)
      try {
        channel.session.cancel()
      } catch {
        // Already gone.
      }
      await this.config?.registry.unregisterExternalAdapter(workspaceId, 'wecom').catch(() => {})
    }
    writeDiagEvent({ event: 'connector_connect_finished', connector: 'wecom', ok: false, reason: 'channel_disconnected' })
  }

  /**
   * The FAILURE path: stop a started channel BEFORE the existing burn logic
   * runs (失败先停).
   */
  async failWecomChannel(scope: WecomChannelScope): Promise<void> {
    const key = instKey(scope)
    const channel = this.channels.get(key)
    if (!channel) return
    this.channels.delete(key)
    try {
      channel.session.cancel()
    } catch {
      // Already gone.
    }
    await this.config?.registry.unregisterExternalAdapter(channel.workspaceId, 'wecom').catch(() => {})
  }

  /** Stop every live channel (before-quit; idempotent). */
  async stopAllChannels(): Promise<void> {
    const stops: Array<Promise<void>> = []
    for (const [key, channel] of this.channels) {
      this.channels.delete(key)
      try {
        channel.session.cancel()
      } catch {
        // Already gone.
      }
      stops.push(this.config?.registry.unregisterExternalAdapter(channel.workspaceId, 'wecom').catch(() => {}) ?? Promise.resolve())
    }
    await Promise.all(stops)
  }

  /**
   * Boot restore (after initializeWorkspaces): connected wecom rows of the
   * ACTIVE space restart their channel (NO welcome). Credentials unreadable
   * = the driver state died with the previous process → 孤儿清理 (row
   * removed with the push).
   */
  async restoreChannelsForActiveSpace(
    workspaceId: string,
    scope: WecomChannelScope,
    credentials: WecomCredentials | null,
  ): Promise<void> {
    this.registerWorkspaceScope(workspaceId, scope)
    let rows: ConnectionInstance[] = []
    try {
      rows = readConnectorInstances(scope.accountId, scope.productSpaceId)
    } catch {
      return
    }
    const row = rows.find(candidate => candidate.connectorId === 'wecom')
    if (!row || row.status !== 'connected') return
    // 孤儿清理: without credentials the long connection can never restart.
    if (!credentials) {
      try {
        const instances = removeConnectorInstance(scope.accountId, scope.productSpaceId, 'wecom')
        this.pushChanged(scope, instances)
      } catch {
        // Same store tolerance.
      }
      writeDiagEvent({ event: 'connector_connecting_sweep', connector: 'wecom' })
      return
    }
    if (this.channels.has(instKey(scope))) return
    this.startChannel(workspaceId, scope, credentials)
    // The restored row's messaging rides the started session: mark ready.
    try {
      const existing = readConnectorInstances(scope.accountId, scope.productSpaceId)
        .find(candidate => candidate.connectorId === 'wecom')
      if (existing) {
        const instances = upsertConnectorInstance(scope.accountId, scope.productSpaceId, {
          ...existing,
          messaging: {
            state: 'ready',
            ...(existing.messaging?.firstInboundAt ? { firstInboundAt: existing.messaging.firstInboundAt } : {}),
          },
        })
        this.pushChanged(scope, instances)
      }
    } catch {
      // Same store tolerance.
    }
  }

  /** Test/diagnostic accessor. */
  getLiveChannel(scope: WecomChannelScope): LiveWecomChannel | undefined {
    return this.channels.get(instKey(scope))
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  /** Start (restore path): driver session + hooks → adopt. */
  private startChannel(workspaceId: string, scope: WecomChannelScope, credentials: WecomCredentials): void {
    const config = this.config
    if (!config) return
    const session = getWecomConnectorDriver().startConnect(
      scope.accountId,
      scope.productSpaceId,
      credentials,
      this.wecomConnectHooks(workspaceId, scope),
    )
    this.adoptChannel(workspaceId, scope, session)
  }

  private adoptChannel(workspaceId: string, scope: WecomChannelScope, session: WecomConnectSession): void {
    const config = this.config
    if (!config) return
    const channel: LiveWecomChannel = {
      session,
      adapter: new BridgedAdapter({
        platform: 'wecom',
        sendText: async (channelId, text) => {
          // The reply echo: the callback's response blob rides the frame
          // (回复帧初值). Latest blob per sender wins.
          const response = channel.lastResponse.get(channelId)
          const sent = await session.sendWecomResponse(text, response)
          if (!sent.ok) throw new Error(sent.errmsg ?? sent.error ?? 'wecom respond failed')
          return { messageId: `wecom-${Date.now()}` }
        },
        logger: config.logger as never,
      }),
      workspaceId,
      scope,
      lastResponse: new Map(),
    }
    this.channels.set(instKey(scope), channel)
    // The gateway wires its owner-gate chain onto the adapter at registration.
    void config.registry.registerExternalAdapter(workspaceId, channel.adapter)
    config.logger?.info('wecom channel started', {
      event: 'wecom_channel_started',
      workspaceId,
    })
  }

  private toIncoming(message: WecomInboundMessage): Parameters<BridgedAdapter['emitIncoming']>[0] {
    return {
      platform: 'wecom',
      channelId: message.userId,
      messageId: message.msgid,
      senderId: message.userId,
      text: message.text,
      timestamp: Date.now(),
      // POO-516 修复轮（P1-8）: the quoted message's text rides the incoming
      // message — the gateway's quotedText prefix lookup resolves the quoted
      // session from it (the seam existed; no producer filled it).
      ...(message.quotedText !== undefined ? { quotedText: message.quotedText } : {}),
      raw: message.raw,
    }
  }

  /** messaging.state merge-write + push (hook path). POO-664 U5b: 'reconnecting'
   *  joins for the bounded reconnect window. */
  private writeChannelState(scope: WecomChannelScope, state: 'ready' | 'starting' | 'unavailable' | 'reconnecting'): void {
    const existing = readConnectorInstances(scope.accountId, scope.productSpaceId)
      .find(row => row.connectorId === 'wecom')
    if (!existing) return
    const instances = upsertConnectorInstance(scope.accountId, scope.productSpaceId, {
      ...existing,
      messaging: {
        state,
        ...(existing.messaging?.firstInboundAt ? { firstInboundAt: existing.messaging.firstInboundAt } : {}),
      },
    })
    this.pushChanged(scope, instances)
  }

  /** PAGE-12 mirror: stop channels of other spaces. */
  private async handleScopeChange(): Promise<void> {
    const activeSpace = getRuntimeActiveProductSpace()
    if (!activeSpace) return
    for (const [key, channel] of [...this.channels]) {
      if (channel.scope.productSpaceId !== activeSpace) {
        this.channels.delete(key)
        try {
          channel.session.cancel()
        } catch {
          // Already gone.
        }
        await this.config?.registry.unregisterExternalAdapter(channel.workspaceId, 'wecom').catch(() => {})
      }
    }
  }

  /**
   * POO-516 V11: the started channel stops before the terminal handling —
   * the handlers' onDisconnected delegates here (卡回+人话提示 push lives in
   * the handlers' own row removal).
   */
  async handleChannelStopped(scope: WecomChannelScope): Promise<void> {
    await this.failWecomChannel(scope)
  }

  /**
   * The three terminal states (撤销/互踢/权限拒绝): kicked (互踢) and
   * permission_denied (the admin never enabled the smart-robot permission)
   * remove the row and push the HUMAN reason (卡回+人话提示 — the renderer
   * maps the reason to connector.card.wecomKicked / wecomPermissionDenied);
   * transient reasons ride the reconnect budget (network_error keeps the
   * pre-V11 row-removal semantics).
   */
  async handleDisconnected(
    workspaceId: string,
    scope: WecomChannelScope,
    reason: string,
  ): Promise<void> {
    const key = instKey(scope)
    const channel = this.channels.get(key)
    this.channels.delete(key)
    if (channel) {
      try {
        channel.session.cancel()
      } catch {
        // Already gone.
      }
    }
    await this.config?.registry.unregisterExternalAdapter(workspaceId, 'wecom').catch(() => {})
    // POO-514 V7 收敛: THIS is the single row-deletion point for the wecom
    // channel's terminal states — the handlers' onDisconnected closure was
    // folded here (its duplicate remove+push copy deleted). The push reason
    // maps to the HUMAN copy keys: kicked → wecomKicked, permission_denied →
    // wecomPermissionDenied, transient (network exhaustion) → the honest
    // network_error family.
    const pushReason = reason === 'kicked'
      ? 'kicked'
      : reason === 'permission_denied'
        ? 'permission_denied'
        : 'network_error'
    try {
      const rows = readConnectorInstances(scope.accountId, scope.productSpaceId)
      if (!rows.some(row => row.connectorId === 'wecom')) return
      const instances = removeConnectorInstance(scope.accountId, scope.productSpaceId, 'wecom')
      this.pushChanged(scope, instances, {
        connectorId: 'wecom' as ConnectorId,
        reason: pushReason,
      })
      writeDiagEvent({
        event: 'connector_connect_finished',
        connector: 'wecom',
        ok: false,
        reason: pushReason,
      })
    } catch {
      // Same store tolerance.
    }
  }

  private pushChanged(
    scope: WecomChannelScope,
    instances: ConnectionInstance[],
    lastConnectFailure?: { connectorId: ConnectorId; reason: 'kicked' | 'permission_denied' | 'network_error' },
  ): void {
    const server = this.config?.server
    if (!server) return
    pushTyped(server, RPC_CHANNELS.connectors.CHANGED, { to: 'all' }, {
      accountId: scope.accountId,
      productSpaceId: scope.productSpaceId,
      instances,
      ...(lastConnectFailure ? { lastConnectFailure } : {}),
    })
  }
}

/** The process-wide orchestrator (lazy singleton, DISABLED until configured). */
let singleton: WecomChannelOrchestrator | null = null

export function getWecomChannelOrchestrator(): WecomChannelOrchestrator {
  singleton ??= new WecomChannelOrchestrator()
  return singleton
}

/** Configure the singleton (main process, after the wsServer exists). */
export function configureWecomChannelOrchestrator(config: WecomChannelOrchestratorConfig): void {
  getWecomChannelOrchestrator().configure(config)
}

/** Test hook: drop the singleton (per-process isolation). */
export function resetWecomChannelOrchestratorForTests(): void {
  singleton = null
}

/** Unused import guard for the type re-export used in docs. */
export type { ConnectorChannelDeps }
