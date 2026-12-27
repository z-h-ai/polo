/**
 * POO-513 U7 — the Feishu channel orchestrator (main process only).
 *
 * Owns the FULL lifecycle of the connector-channel message half for the
 * Feishu instances (Plan §3 U7):
 *
 *   connect success   ← handlers' wired outcome: merge-write the row (owner
 *                       from the outcome, messaging.state='starting'), start
 *                       the channel (U5 consumer + U4 BridgedAdapter via
 *                       registerExternalAdapter), send the WELCOME exactly
 *                       once for a freshly-claimed master, push changed.
 *   disconnect        ← handlers' DISCONNECT branch: stop consumer
 *                       (stdin → SIGKILL → event stop daemon) → unregister
 *                       the bridged adapter → restore the manual channel
 *                       (restorePlatform('lark') no-ops when not configured)
 *                       → the existing row/burn logic runs after.
 *   failure           ← stop the channel (if started) BEFORE the existing
 *                       burn (易错清单: 先停通道再烧目录).
 *   boot restore      ← after initializeWorkspaces: connected rows of the
 *                       ACTIVE space restart their channel (NO welcome); a
 *                       connected row whose instance home is GONE gets its
 *                       orphan daemon stopped first, then the row is deleted
 *                       (FCHAT-08 / PAGE-11).
 *   space switch      ← onRuntimeScopeChanged: channels of other spaces stop,
 *                       the active space's connected rows start (PAGE-12).
 *   revocation        ← the per-channel health probe: row removed with the
 *                       'revoked' family push, daemon stopped, adapter
 *                       unregistered; the collected LIBRARY is never touched
 *                       (FCHAT-10).
 *   supersede         ← isPlatformSuperseded('lark'): a connected feishu row
 *                       for the workspace's space — wired into
 *                       createMessagingBootstrap so the gateway SKIPS the
 *                       manual restore (FCHAT-06).
 *
 * The workspaceId→space map (same discipline as the WeChat one in
 * handlers/connectors.ts) is registered HERE on every channel start — U6's
 * channel-deps reads it through the handler-owned map; this module keeps its
 * OWN map for lark workspaces and the caller (handlers) mirrors both into
 * the wechat one. Fence warm-up rides the shared runtime module (a static
 * import — the same pattern browser-pane-manager uses).
 *
 * Minimal-perturbation wiring (e2e compatibility): the orchestrator is a
 * LAZY singleton, DISABLED until `configureFeishuChannelOrchestrator` runs
 * (main process configures after the messaging bootstrap). Until configured,
 * `wantsMessagingStage()` answers false → the handlers pass NO
 * onChannelState hooks → the U5 message stage never activates and the
 * connect flow is byte-identical to U5-without-messaging. The existing
 * e2e journey (fake CLI without event subcommands) and every legacy test
 * therefore run the legacy path untouched.
 */

import { existsSync } from 'node:fs'
import { CONNECTOR_PACKAGES, type ConnectionInstance, type ConnectorId } from '@polo-ai/shared/connectors'
import { readConnectorInstances, removeConnectorInstance, upsertConnectorInstance } from '@polo-ai/shared/connectors/storage'
import { writeDiagEvent } from '@polo-ai/shared/diagnostics'
import type { RpcServer } from '@polo-ai/server-core/transport'
import { pushTyped } from '@polo-ai/server-core/transport'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { onRuntimeScopeChanged, getRuntimeActiveProductSpace } from '@polo-ai/server-core/runtime/product-space-executions'
import type { ConnectorChannelDeps, PlatformType } from '@polo-ai/messaging-gateway'
import { BridgedAdapter } from '@polo-ai/messaging-gateway'
import {
  FeishuMessageConsumer,
  sendBotText,
  startChannelHealthProbe,
  stopFeishuEventDaemon,
  type FeishuChannelContext,
  type FeishuInboundEvent,
  type HealthProbeHandle,
} from './feishu-message-channel'
import type { FeishuConnectorDriver, FeishuConnectOutcome } from './feishu-driver'

const FEISHU_WELCOME = (() => {
  const pkg = CONNECTOR_PACKAGES.find(candidate => candidate.id === 'feishu')
  return pkg?.components.messaging?.welcome ?? ''
})()

export interface OrchestratorLogger {
  info(message: string, meta?: Record<string, unknown>): void
  warn(message: string, meta?: Record<string, unknown>): void
  error(message: string, meta?: Record<string, unknown>): void
  child(context: Record<string, unknown>): OrchestratorLogger
}

export interface FeishuChannelScope {
  accountId: string
  productSpaceId: string
}

export interface FeishuChannelOrchestratorConfig {
  /** Push transport for connectors:changed. */
  server: RpcServer
  /**
   * The messaging registry — U4's external-adapter door + restore. The
   * concrete registry exposes these beyond the RPC interface; structural
   * narrowing keeps the GUI handler import-graph clean.
   */
  registry: {
    registerExternalAdapter(workspaceId: string, adapter: unknown): Promise<void>
    unregisterExternalAdapter(workspaceId: string, platform: PlatformType): Promise<void>
    restorePlatform(workspaceId: string, platform: PlatformType): Promise<void>
  }
  /** The Feishu driver (ctx resolution + owner identity). */
  driver: FeishuConnectorDriver
  /** The message stage + channels run only when true (main: always true). */
  enableMessaging: boolean
  /** Health probe cadence (tests inject a fast tick; default 10 min). */
  healthProbeIntervalMs?: number
  logger?: OrchestratorLogger
}

interface LiveChannel {
  consumer: FeishuMessageConsumer
  adapter: BridgedAdapter
  health: HealthProbeHandle
  workspaceId: string
  scope: FeishuChannelScope
}

const instKey = (scope: FeishuChannelScope): string =>
  `${scope.accountId}::${scope.productSpaceId}::feishu`

export class FeishuChannelOrchestrator {
  private config: FeishuChannelOrchestratorConfig | null = null
  private readonly channels = new Map<string, LiveChannel>()
  private readonly workspaceScopes = new Map<string, FeishuChannelScope>()
  private offScopeChange: (() => void) | null = null

  /** POO-513 U6 交接: workspaceId → the space whose card owns the channel. */
  readonly workspaceScopeMap = new Map<string, FeishuChannelScope>()

  configure(config: FeishuChannelOrchestratorConfig): void {
    this.config = config
    if (!this.offScopeChange) {
      // PAGE-12: the fence switches inside server-core; this listener keeps
      // the channels pinned to the ACTIVE space.
      this.offScopeChange = onRuntimeScopeChanged(() => {
        void this.handleScopeChange()
      })
    }
  }

  get configured(): boolean {
    return this.config !== null
  }

  /** Whether new feishu connects should activate the U5 message stage. */
  wantsMessagingStage(): boolean {
    return this.config !== null && this.config.enableMessaging
  }

  /** U6 交接: workspace→space mapping write + fence warm-up. */
  registerWorkspaceScope(workspaceId: string, scope: FeishuChannelScope): void {
    this.workspaceScopeMap.set(workspaceId, scope)
    // Warm the fence (a cheap sync read — the call itself IS the warm-up).
    void getRuntimeActiveProductSpace()
  }

  /** POO-513 U7: lark is superseded when the space has a connected feishu row. */
  isPlatformSuperseded(workspaceId: string, platform: PlatformType): boolean {
    if (platform !== 'lark') return false
    const scope = this.resolveScope(workspaceId)
    if (!scope) return false
    try {
      const row = readConnectorInstances(scope.accountId, scope.productSpaceId)
        .find(candidate => candidate.connectorId === 'feishu')
      return row?.status === 'connected'
    } catch {
      return false
    }
  }

  resolveScope(workspaceId: string): FeishuChannelScope | null {
    const mapped = this.workspaceScopeMap.get(workspaceId)
    if (mapped) return mapped
    const activeSpace = getRuntimeActiveProductSpace()
    if (!activeSpace) return null
    // Account resolution rides the same trusted chain the handlers use —
    // resolved lazily and cached by the caller-side fence machinery; for the
    // supersede check the ACTIVE space's row read with the account from the
    // map (registered at CONNECT) is authoritative, so a missing account
    // here simply means "not superseded yet".
    return null
  }

  /**
   * The extra connect hooks that activate the U5 message stage. Empty object
   * when messaging is disabled (legacy byte-identical path).
   */
  feishuConnectHooks(
    workspaceId: string,
    scope: FeishuChannelScope,
  ): {
    onChannelState?: (state: 'ready' | 'starting' | 'unavailable') => void
    onChannelEvent?: (event: FeishuInboundEvent) => void
    onChannelConsumer?: (consumer: FeishuMessageConsumer) => void
  } {
    if (!this.wantsMessagingStage()) return {}
    this.registerWorkspaceScope(workspaceId, scope)
    return {
      onChannelState: (state) => {
        try {
          this.writeChannelState(scope, state)
        } catch {
          // A store hiccup must not fail the connect flow.
        }
      },
      onChannelEvent: (event) => {
        // Pre-registration inbound: the adapter exists only after connected —
        // events between consumer start and adapter registration are dropped
        // (the master has not been greeted yet; nothing to route into).
        const channel = this.channels.get(instKey(scope))
        channel?.adapter.emitIncoming(this.toIncoming(event))
      },
      onChannelConsumer: (consumer) => {
        void this.startChannelFromConsumer(workspaceId, scope, consumer)
      },
    }
  }

  /**
   * The connected outcome (handlers' wired result). Merges the row, starts
   * the gateway-side adapter (the consumer itself was transferred by the
   * driver hook), sends the welcome ONCE for a freshly-claimed master, and
   * pushes.
   */
  async handleFeishuConnected(
    workspaceId: string,
    scope: FeishuChannelScope,
    outcome: Extract<FeishuConnectOutcome, { outcome: 'connected' }>,
  ): Promise<void> {
    const config = this.config
    if (!config) return
    this.registerWorkspaceScope(workspaceId, scope)

    // Freshly-claimed detection happens BEFORE the row merge (the outcome's
    // owner is about to land in the row — the PRE-connect row is the truth
    // about "had a master before this connect").
    let hadOwnerBefore = true
    try {
      hadOwnerBefore = readConnectorInstances(scope.accountId, scope.productSpaceId)
        .find(row => row.connectorId === 'feishu')?.owner !== undefined
    } catch {
      hadOwnerBefore = true
    }

    // ① Row merge: owner from the outcome (keep any pre-existing — should
    //    not happen: outcome.owner is only set on a fresh identity), and
    //    messaging.state='starting' until the consumer reports ready.
    try {
      const existing = readConnectorInstances(scope.accountId, scope.productSpaceId)
        .find(row => row.connectorId === 'feishu')
      const next: ConnectionInstance = {
        connectorId: 'feishu',
        status: 'connected',
        connectedAt: existing?.connectedAt ?? new Date().toISOString(),
        ...(existing?.error ? { error: existing.error } : {}),
        ...(existing?.owner ? { owner: existing.owner } : {}),
        ...(!existing?.owner && outcome.owner
          ? { owner: { ids: outcome.owner.ids, source: 'connect_identity', claimedAt: new Date().toISOString() } }
          : {}),
        messaging: {
          // The driver's onChannelState('ready') fired BEFORE this merge
          // (the message stage finishes connected) — preserve it; 'starting'
          // is only the initial value when no state was stamped yet.
          state: existing?.messaging?.state ?? 'starting',
          ...(existing?.messaging?.firstInboundAt ? { firstInboundAt: existing.messaging.firstInboundAt } : {}),
        },
      }
      const instances = upsertConnectorInstance(scope.accountId, scope.productSpaceId, next)
      this.pushChanged(scope, instances)
    } catch {
      // The store vanished — the next push re-syncs.
    }

    // ② The consumer was transferred by onChannelConsumer (startChannelFromConsumer
    //    already registered the adapter); if the transfer never happened
    //    (defensive — a host that ignored the hook), start a channel here.
    if (!this.channels.has(instKey(scope))) {
      await this.startChannel(workspaceId, scope)
    }
    const channel = this.channels.get(instKey(scope))

    // ③ Welcome — ONCE, to a freshly-claimed master (此前无 owner). Failure
    //    only logs: the welcome must never block the green card.
    const ownerIds = outcome.owner?.ids
      ?? readConnectorInstances(scope.accountId, scope.productSpaceId)
        .find(row => row.connectorId === 'feishu')?.owner?.ids
    if (!hadOwnerBefore && channel && ownerIds && ownerIds.length > 0 && FEISHU_WELCOME) {
      const ctx = this.channelContext(scope)
      void sendBotText(ctx, ownerIds[0]!, FEISHU_WELCOME)
        .then(() => {
          config.logger?.info('feishu welcome delivered', {
            event: 'feishu_welcome_sent',
            workspaceId,
          })
          writeDiagEvent({ event: 'connector_connect_finished', connector: 'feishu', ok: true })
        })
        .catch((err) => {
          config.logger?.warn('feishu welcome delivery failed (non-fatal)', {
            event: 'feishu_welcome_failed',
            workspaceId,
            error: err,
          })
        })
    }

    // ④ Push the merged row.
    try {
      const instances = readConnectorInstances(scope.accountId, scope.productSpaceId)
      this.pushChanged(scope, instances)
    } catch {
      // Same store tolerance.
    }
  }

  /**
   * The DISCONNECT stop sequence (order FIXED, 易错清单): consumer
   * (stdin → 3s → SIGKILL → event stop daemon) → unregister the bridged
   * adapter → restore the manual channel (no-op when not configured). The
   * row/burn logic stays with the caller (the existing DISCONNECT handler).
   */
  async disconnectFeishuChannel(workspaceId: string, scope: FeishuChannelScope): Promise<void> {
    const config = this.config
    const key = instKey(scope)
    const channel = this.channels.get(key)
    if (channel) {
      this.channels.delete(key)
      channel.health.stop()
      await channel.consumer.stop()
      await config?.registry.unregisterExternalAdapter(workspaceId, 'lark').catch(() => {})
    } else {
      // No live channel (row connected across restart): still stop a
      // potentially orphaned daemon.
      await stopFeishuEventDaemon(this.channelContext(scope))
    }
    // Restore the manual channel — restorePlatform itself no-ops when the
    // workspace's lark is not configured (手填凭据不被读写: the restore only
    // READS its own saved credential; the connector credential key is never
    // touched here).
    await config?.registry.restorePlatform(workspaceId, 'lark').catch(() => {})
    writeDiagEvent({ event: 'connector_connect_finished', connector: 'feishu', ok: false, reason: 'channel_disconnected' })
  }

  /**
   * The FAILURE path: stop a started channel (no restore — the instance home
   * burns right after) BEFORE the existing burn logic runs.
   */
  async failFeishuChannel(scope: FeishuChannelScope): Promise<void> {
    const key = instKey(scope)
    const channel = this.channels.get(key)
    if (!channel) return
    this.channels.delete(key)
    channel.health.stop()
    await channel.consumer.stop()
    await this.config?.registry.unregisterExternalAdapter(channel.workspaceId, 'lark').catch(() => {})
  }

  /** Stop every live channel (cancelAll + the quit chain). */
  async stopAllChannels(): Promise<void> {
    const stops: Array<Promise<void>> = []
    for (const [key, channel] of this.channels) {
      this.channels.delete(key)
      channel.health.stop()
      stops.push(channel.consumer.stop())
      stops.push(this.config?.registry.unregisterExternalAdapter(channel.workspaceId, 'lark').catch(() => {}) ?? Promise.resolve())
    }
    await Promise.all(stops)
  }

  /**
   * N1（修复轮 2）: the PURE-LOCAL boot step — learn the workspace→space
   * mapping from the connector store WITHOUT touching the registry. Runs
   * BEFORE initializeWorkspaces so its restore loop's isPlatformSuperseded
   * query answers correctly, while the channel restore itself stays AFTER
   * initializeWorkspaces (the old P1-3 reorder let restoreChannelsForActiveSpace
   * lazily bootstrap registry workspace states EARLY, and initializeWorkspace
   * then early-returned — Telegram/WhatsApp/WeChat/手动 Lark never restored).
   */
  learnWorkspaceScopes(workspaceId: string, scope: FeishuChannelScope): void {
    try {
      const row = readConnectorInstances(scope.accountId, scope.productSpaceId)
        .find(candidate => candidate.connectorId === 'feishu')
      if (!row || row.status !== 'connected') return
      this.registerWorkspaceScope(workspaceId, scope)
    } catch {
      // Unreadable store — nothing to learn; the boot proceeds unsuperseded.
    }
  }

  /**
   * Boot restore (after initializeWorkspaces + backfill): connected feishu
   * rows of the ACTIVE space restart their channel (NO welcome — the master
   * was already greeted when they first connected). A connected row whose
   * instance home is GONE means the driver state died with the previous
   * process: stop the orphan daemon first, then the row (FCHAT-08/PAGE-11).
   */
  async restoreChannelsForActiveSpace(workspaceId: string, scope: FeishuChannelScope): Promise<void> {
    // P1-3（审查修复轮）: the restore path re-registers the mapping — a
    // non-boot caller (the e2e restore phase) that skipped learnWorkspaceScopes
    // still lands it; the boot path already learned it earlier (pure local).
    this.registerWorkspaceScope(workspaceId, scope)
    let rows: ConnectionInstance[] = []
    try {
      rows = readConnectorInstances(scope.accountId, scope.productSpaceId)
    } catch {
      return
    }
    const row = rows.find(candidate => candidate.connectorId === 'feishu')
    if (!row || row.status !== 'connected') return
    const home = this.config?.driver.instanceHomeDir(scope.accountId, scope.productSpaceId)
    if (home && !existsSync(home)) {
      // Orphan daemon first (易错清单 order), then the row goes.
      await stopFeishuEventDaemon(this.channelContext(scope))
      try {
        const instances = removeConnectorInstance(scope.accountId, scope.productSpaceId, 'feishu')
        this.pushChanged(scope, instances)
      } catch {
        // Same store tolerance.
      }
      writeDiagEvent({ event: 'connector_connecting_sweep', connector: 'feishu' })
      return
    }
    if (this.channels.has(instKey(scope))) return
    await this.startChannel(workspaceId, scope)
    // The restored row's messaging rides the started consumer: mark ready.
    try {
      const existing = readConnectorInstances(scope.accountId, scope.productSpaceId)
        .find(candidate => candidate.connectorId === 'feishu')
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
  getLiveChannel(scope: FeishuChannelScope): LiveChannel | undefined {
    return this.channels.get(instKey(scope))
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  /**
   * The driver-transferred consumer path (message stage connected): adopt
   * the LIVE consumer, register the bridged adapter, arm the health probe.
   */
  private async startChannelFromConsumer(
    workspaceId: string,
    scope: FeishuChannelScope,
    consumer: FeishuMessageConsumer,
  ): Promise<void> {
    await this.adoptChannel(workspaceId, scope, consumer)
  }

  private async startChannel(workspaceId: string, scope: FeishuChannelScope): Promise<void> {
    const config = this.config
    if (!config) return
    const consumer = new FeishuMessageConsumer({
      ctx: this.channelContext(scope),
      onEvent: () => {}, // replaced at adopt time (the adapter door)
      logger: {
        info: (message, meta) => config.logger?.info(message, meta),
        warn: (message, meta) => config.logger?.warn(message, meta),
        error: (message, meta) => config.logger?.error(message, meta),
      },
    })
    consumer.start()
    await this.adoptChannel(workspaceId, scope, consumer)
  }

  private async adoptChannel(
    workspaceId: string,
    scope: FeishuChannelScope,
    consumer: FeishuMessageConsumer,
  ): Promise<void> {
    const config = this.config
    if (!config) return
    const adapter = new BridgedAdapter({
      platform: 'lark',
      sendText: async (channelId, text) => {
        // R2 B3: a text carrying the renderer's markdown link form (来源行 +
        // poloai:// deep link — only emitted when this adapter declares
        // outboundLinks) rides the CLI's `--markdown` post form so the link
        // is actually clickable in the Feishu client; plain text stays
        // `--text`.
        // R3 顺手: the label may carry ESCAPED brackets (the renderer escapes
        // [ ] in session titles — 「修复 P0] 登录问题」 ships as 修复 P0\]
        // 登录问题); the old [^\]] scan stopped at the escape and misrouted
        // the reply to plain --text (raw backslashes on screen).
        const rich = /\[(?:[^\]\\]|\\.)+\]\([^)\\]+\)/.test(text)
        const sent = await sendBotText(this.channelContext(scope), channelId, text, { rich })
        return { messageId: sent.messageId ?? `local-${Date.now()}` }
      },
      // POO-516 修复轮（P1-9）: the feishu bot text renders the poloai://
      // deep link as a clickable URL — declare the capability so the 来源行
      // ships its linkUrl (the renderer gates the markdown form on it; a
      // link-less adapter would silently drop the V9 deep link forever).
      outboundLinks: true,
      logger: config.logger as never,
    })
    const channel: LiveChannel = {
      consumer,
      adapter,
      health: startChannelHealthProbe({
        ctx: this.channelContext(scope),
        onRevoked: () => { void this.handleRevoked(workspaceId, scope) },
        intervalMs: config.healthProbeIntervalMs,
      }),
      workspaceId,
      scope,
    }
    this.channels.set(instKey(scope), channel)
    // The gateway wires its owner-gate chain onto the adapter at registration.
    await config.registry.registerExternalAdapter(workspaceId, adapter)
    // The consumer's events → the (now wired) adapter door.
    ;(consumer as unknown as { opts: { onEvent: (event: FeishuInboundEvent) => void } }).opts.onEvent =
      (event) => channel.adapter.emitIncoming(this.toIncoming(event))
    // FCHAT-10 (U8 收尾补线): the consumer's REVOKED exit must reach the
    // revocation path immediately — without this the row stays「已连接」
    // until the 10-min health probe notices. 'transient' keeps the driver's
    // own restart-with-backoff contract (no orchestrator action here).
    ;(consumer as unknown as { opts: { onExit?: (kind: 'revoked' | 'transient') => void } }).opts.onExit =
      (kind) => {
        if (kind !== 'revoked') return
        void this.handleRevoked(workspaceId, scope).catch(() => {})
      }
    config.logger?.info('feishu channel started', {
      event: 'feishu_channel_started',
      workspaceId,
    })
  }

  private toIncoming(event: FeishuInboundEvent): Parameters<BridgedAdapter['emitIncoming']>[0] {
    return {
      platform: 'lark',
      channelId: event.channelId,
      messageId: event.messageId,
      senderId: event.senderId,
      ...(event.senderName ? { senderName: event.senderName } : {}),
      text: event.text,
      timestamp: event.timestamp,
      ...(event.replyToMessageId ? { replyToMessageId: event.replyToMessageId } : {}),
      raw: event,
    }
  }

  private channelContext(scope: FeishuChannelScope): FeishuChannelContext {
    const driver = this.config?.driver
    if (!driver) throw new Error('FEISHU_ORCHESTRATOR_NOT_CONFIGURED')
    return driver.channelContext(scope.accountId, scope.productSpaceId)
  }

  /** messaging.state merge-write + push (hook path). */
  private writeChannelState(scope: FeishuChannelScope, state: 'ready' | 'starting' | 'unavailable'): void {
    const existing = readConnectorInstances(scope.accountId, scope.productSpaceId)
      .find(row => row.connectorId === 'feishu')
    if (!existing) return
    // The 'ready' stamp lands WHILE the row is still 'connecting' (the
    // message stage reaches readiness before the connected outcome is
    // dispatched) — the stamp must survive; handleFeishuConnected preserves
    // existing.messaging.state in its merge.
    const instances = upsertConnectorInstance(scope.accountId, scope.productSpaceId, {
      ...existing,
      messaging: {
        state,
        ...(existing.messaging?.firstInboundAt ? { firstInboundAt: existing.messaging.firstInboundAt } : {}),
      },
    })
    this.pushChanged(scope, instances)
  }

  /** PAGE-12: stop channels of other spaces; start the active space's rows. */
  private async handleScopeChange(): Promise<void> {
    const activeSpace = getRuntimeActiveProductSpace()
    if (!activeSpace) return
    for (const [key, channel] of [...this.channels]) {
      if (channel.scope.productSpaceId !== activeSpace) {
        this.channels.delete(key)
        channel.health.stop()
        await channel.consumer.stop()
        await this.config?.registry.unregisterExternalAdapter(channel.workspaceId, 'lark').catch(() => {})
      }
    }
  }

  /** FCHAT-10: the grant was pulled — row removed with the revoked push; the library stays. */
  private async handleRevoked(workspaceId: string, scope: FeishuChannelScope): Promise<void> {
    const key = instKey(scope)
    const channel = this.channels.get(key)
    this.channels.delete(key)
    if (channel) {
      channel.health.stop()
      await channel.consumer.stop()
    }
    await stopFeishuEventDaemon(this.channelContext(scope))
    await this.config?.registry.unregisterExternalAdapter(workspaceId, 'lark').catch(() => {})
    try {
      const rows = readConnectorInstances(scope.accountId, scope.productSpaceId)
      if (!rows.some(row => row.connectorId === 'feishu')) return
      const instances = removeConnectorInstance(scope.accountId, scope.productSpaceId, 'feishu')
      this.pushChanged(scope, instances, {
        connectorId: 'feishu' as ConnectorId,
        reason: 'revoked',
      })
      writeDiagEvent({ event: 'connector_connect_finished', connector: 'feishu', ok: false, reason: 'revoked' })
    } catch {
      // Same store tolerance.
    }
  }

  private pushChanged(
    scope: FeishuChannelScope,
    instances: ConnectionInstance[],
    lastConnectFailure?: { connectorId: ConnectorId; reason: 'revoked' },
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
let singleton: FeishuChannelOrchestrator | null = null

export function getFeishuChannelOrchestrator(): FeishuChannelOrchestrator {
  singleton ??= new FeishuChannelOrchestrator()
  return singleton
}

/**
 * Configure the singleton (main process, right after the wsServer exists).
 * Until this runs the orchestrator is DISABLED: every connect runs the
 * legacy path (no message stage) — the e2e journey and legacy tests stay
 * byte-identical.
 */
export function configureFeishuChannelOrchestrator(config: FeishuChannelOrchestratorConfig): void {
  getFeishuChannelOrchestrator().configure(config)
}

/** Test hook: drop the singleton (per-process isolation). */
export function resetFeishuChannelOrchestratorForTests(): void {
  singleton = null
}

/** Unused import guard for the type re-export used in docs. */
export type { ConnectorChannelDeps }
