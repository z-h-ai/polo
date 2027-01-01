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
import { FEATURE_FLAGS } from '@polo-ai/shared/feature-flags'
import { i18n } from '@polo-ai/shared/i18n'
import type { RpcServer } from '@polo-ai/server-core/transport'
import { pushTyped } from '@polo-ai/server-core/transport'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { onRuntimeScopeChanged, getRuntimeActiveProductSpace } from '@polo-ai/server-core/runtime/product-space-executions'
import type { ConnectorChannelDeps, ConnectorInboundMediaPort, PlatformType } from '@polo-ai/messaging-gateway'
import { attachmentCopy, BridgedAdapter } from '@polo-ai/messaging-gateway'
import { formatBytes, getPlatformAttachmentLimits } from '@polo-ai/shared/utils'
import {
  FeishuMessageConsumer,
  sendBotText,
  startBusReconnectWatch,
  startChannelHealthProbe,
  stopFeishuEventDaemon,
  type ConsumerExitKind,
  type FeishuChannelContext,
  type FeishuInboundEvent,
  type HealthProbeHandle,
} from './feishu-message-channel'
import { downloadMessageResource, fetchQuotedMessage, sendBotFile } from './feishu-media'
import { disposeLarkCliHome, ensureLarkCliHome, type LarkCliHomePlan } from './lark-cli-home'
import { instanceCliEnv } from './feishu-driver'
import type { FeishuConnectorDriver, FeishuConnectOutcome } from './feishu-driver'
import { createFeishuReactionFeedback } from './feishu-reactions'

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
    /**
     * P2-A (复审修复): the adapter-slot reader for the bounce's identity
     * gate — the concrete registry exposes it (handlers/connectors.ts reads
     * it the same optional-structural way); doubles may omit it.
     */
    getAdapterFor?(workspaceId: string, platform: PlatformType): unknown | undefined
  }
  /** The Feishu driver (ctx resolution + owner identity). */
  driver: FeishuConnectorDriver
  /** The message stage + channels run only when true (main: always true). */
  enableMessaging: boolean
  /** Health probe cadence (tests inject a fast tick; default 10 min). */
  healthProbeIntervalMs?: number
  /**
   * POO-578 真机缺口①: the bus reconnect watch cadence. Injectable so the
   * reconnect verdicts are testable in seconds. Default 60s.
   */
  busReconnectWatchIntervalMs?: number
  /**
   * POO-576 review (P1): the boot-restore readiness wait budget (onReady or
   * this deadline). Injectable so the restore watch's verdicts are testable
   * in seconds. Default 30s.
   */
  restoreReadinessWaitMs?: number
  logger?: OrchestratorLogger
}

interface LiveChannel {
  consumer: FeishuMessageConsumer
  adapter: BridgedAdapter
  health: HealthProbeHandle
  /** POO-578 真机缺口①: tails the daemon's bus.log for reconnect sequences. */
  reconnectWatch: HealthProbeHandle
  /**
   * POO-665 U6: the channel's inbound media port (download + quote fetch).
   * The gateway's merge-layer enrichment stage calls it AFTER dispatch —
   * the consumer itself stays synchronous so 664's 表情 fires on arrival.
   */
  media: ConnectorInboundMediaPort
  workspaceId: string
  scope: FeishuChannelScope
  /**
   * POO-576 U3: the lark-cli home plan the channel's CLI calls run under —
   * refreshed by the health-probe ticks, disposed when the channel stops.
   */
  homePlan: LarkCliHomePlan
  /** The plan-derived spawn context (consumer + daemon stop + probes). */
  ctx: FeishuChannelContext
}

const instKey = (scope: FeishuChannelScope): string =>
  `${scope.accountId}::${scope.productSpaceId}::feishu`

/**
 * POO-576 U3 (FROOT-05): the boot-restore readiness wait — onReady or this
 * budget. Runs DETACHED from the restore caller (启动不阻塞); the verdicts:
 * ready → messaging 'ready'; permanent/revoked/dead-at-deadline → row reset
 * (`connector_boot_reset`); alive-but-slow / network-transient → row kept on
 * 'starting' for the health probe + restart backoff.
 */
const RESTORE_READINESS_WAIT_MS = 30_000
/** The restore watch's poll cadence. */
const RESTORE_WATCH_POLL_MS = 250

/**
 * POO-664 U5 (FEED-08): the recovery notice's per-instance cooldown — 多次
 * 抖动 10 分钟内只发一句，不逐条轰炸.
 */
const RECOVERY_NOTICE_COOLDOWN_MS = 10 * 60 * 1000

export class FeishuChannelOrchestrator {
  private config: FeishuChannelOrchestratorConfig | null = null
  private readonly channels = new Map<string, LiveChannel>()
  private readonly workspaceScopes = new Map<string, FeishuChannelScope>()
  private offScopeChange: (() => void) | null = null
  /** POO-576 复审 (P1): one restore per instance key at a time (preflight await window). */
  private readonly restoreInFlight = new Map<string, Promise<void>>()
  /** POO-578 审查修复 (P1-3): one bounce per instance key at a time — same
   * restoreInFlight pattern; the bounce's consumer.stop + daemon stop awaits
   * are a long window a second reconnect trigger must not double-run.
   * P3-c (复审, 注释不改行为): the dedup's narrow window — after the run
   * settles and the finally clears this entry — is benign: a further trigger
   * still carries the PRE-bounce channel ref, which the doBounce stale-watch
   * guard (`channels.get(key) !== channel`) no-ops; only the restarted
   * channel's own watch may bounce again. */
  private readonly bounceInFlight = new Map<string, Promise<void>>()
  /** POO-664 U5: in-process observation of "this instance went transient" —
   * the reconnecting→ready recovery trigger (never survives a restart). */
  private readonly reconnectingSince = new Map<string, number>()
  /** POO-664 U5 (FEED-08): the last recovery-notice send per instance key. */
  private readonly recoveryNoticeAt = new Map<string, number>()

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
    onChannelConsumer?: (consumer: FeishuMessageConsumer, homePlan: LarkCliHomePlan) => void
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
      onChannelConsumer: (consumer, homePlan) => {
        void this.startChannelFromConsumer(workspaceId, scope, consumer, homePlan)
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
      // POO-576 复审 (P2): a live channel serves its OWN ctx (with ensureEnv
      // — the entry-refreshing env); the driver's real-home ctx would mix
      // two HOMEs for one instance.
      const ctx = channel.ctx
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
      channel.reconnectWatch.stop()
      await channel.consumer.stop()
      await config?.registry.unregisterExternalAdapter(workspaceId, 'lark').catch(() => {})
      // POO-576 U3: the channel's home entry dies with the channel (the
      // consumer's daemon stops above ran under the same entry).
      disposeLarkCliHome(channel.homePlan)
    } else {
      // No live channel (row connected across restart): still stop a
      // potentially orphaned daemon — through a fresh short entry when one
      // is available (a new entry can see and stop an old daemon).
      await this.stopDaemonForScope(scope)
    }
    // Restore the manual channel — restorePlatform itself no-ops when the
    // workspace's lark is not configured (手填凭据不被读写: the restore only
    // READS its own saved credential; the connector credential key is never
    // touched here).
    await config?.registry.restorePlatform(workspaceId, 'lark').catch(() => {})
    // POO-577 U4-D-1: a feishu cancel/disconnect is a USER cancel — a
    // distinguishable, non-failing diag event (系统失败 keeps ok:false).
    writeDiagEvent({ event: 'connector_connect_finished', connector: 'feishu', ok: true, reason: 'user_cancelled' })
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
    channel.reconnectWatch.stop()
    await channel.consumer.stop()
    await this.config?.registry.unregisterExternalAdapter(channel.workspaceId, 'lark').catch(() => {})
    disposeLarkCliHome(channel.homePlan)
  }

  /**
   * POO-578 真机缺口① — the bus-reconnect bounce. After the daemon's
   * websocket reconnects, its delivery to the connected consumer is dead
   * SILENTLY (events arrive upstream, never surface) — and a fresh consumer
   * alone would re-subscribe to the same broken daemon. So the bounce is the
   * full disconnect sequence MINUS the row/owner teardown (the user's
   * connection must survive): stop the watch + probe + consumer, unregister
   * the adapter, stop the daemon, then respawn the whole chain through
   * startChannel. The home entry is intentionally NOT disposed — the channel
   * continues on the same real home (startChannel re-resolves the entry).
   */
  private bounceChannelAfterBusReconnect(channel: LiveChannel): Promise<void> {
    // POO-578 审查修复 (P1-3): one bounce per instance key at a time — the
    // same restoreInFlight pattern as restoreChannelsForActiveSpace; a
    // second reconnect trigger during the long stop-await window joins the
    // in-flight bounce instead of double-running the chain teardown.
    const key = instKey(channel.scope)
    const inFlight = this.bounceInFlight.get(key)
    if (inFlight) return inFlight
    const run = this.doBounceChannelAfterBusReconnect(channel).finally(() => {
      this.bounceInFlight.delete(key)
    })
    this.bounceInFlight.set(key, run)
    return run
  }

  private async doBounceChannelAfterBusReconnect(channel: LiveChannel): Promise<void> {
    const config = this.config
    if (!config) return
    const key = instKey(channel.scope)
    // Re-entrancy: only the LIVE channel's bounce proceeds (a stale watch
    // from a channel already torn down must be a no-op).
    if (this.channels.get(key) !== channel) return
    this.channels.delete(key)
    // POO-664 U5 (FEED-06): the bounce IS a transient interruption — the row
    // must stop pretending online while the chain respawns. The NEW channel's
    // first 'ready' (markReady) walks the same recovery path (一次说明、冷却
    // 共用).
    try {
      this.writeChannelState(channel.scope, 'reconnecting')
    } catch {
      // A store hiccup must not abort the bounce.
    }
    writeDiagEvent({ event: 'connector_channel_reconnecting', connector: 'feishu', reason: 'bus_bounce' })
    this.reconnectingSince.set(key, Date.now())
    channel.reconnectWatch.stop()
    channel.health.stop()
    config.logger?.warn('feishu bus websocket reconnected; bouncing the consumer chain', {
      event: 'feishu_channel_bounce_started',
      workspaceId: channel.workspaceId,
    })
    await channel.consumer.stop().catch(() => {})
    // P2-A (复审修复): the consumer stop is a LONG await window (≥3s) during
    // which doRestoreChannel may start a fresh channel — adoptChannel sets
    // this key and registers a NEW adapter BEFORE the bounce resumes. The
    // channel_present recheck therefore moved HERE, BEFORE the destructive
    // teardown: the old post-teardown placement let this bounce's
    // unconditional unregister rip the fresh channel's adapter out (outbound
    // dead, row still 'connected').
    if (this.channels.has(key)) {
      config.logger?.warn('feishu bus bounce abandoned — a channel re-appeared mid-flight', {
        event: 'feishu_channel_bounce_abandoned',
        workspaceId: channel.workspaceId,
        reason: 'channel_present',
      })
      return
    }
    // P2-A: the identity gate — the slot may only be torn down while it
    // holds OUR adapter. An EMPTY slot is fine (the unregister is a no-op
    // there; a concurrent teardown path already removed it); a DIFFERENT
    // adapter means another chain (e.g. a manual restore after a user
    // disconnect in the window) owns lark — the bounce neither unregisters
    // it nor stops the daemon (`event stop` rides the shared home env and
    // would kill the NEW registrant's daemon). Same recheck discipline as
    // doRestoreChannel's post-preflight guard continues below: (b) the row
    // is still connected AND the scope is still the ACTIVE space — a user
    // disconnect or a scope switch inside the window would otherwise orphan
    // the freshly started chain. Any miss abandons the bounce (logged, no
    // start).
    const slotAdapter = config.registry.getAdapterFor?.(channel.workspaceId, 'lark')
    if (slotAdapter !== undefined && slotAdapter !== channel.adapter) {
      config.logger?.warn('feishu bus bounce abandoned — the lark adapter slot is owned by another chain', {
        event: 'feishu_channel_bounce_abandoned',
        workspaceId: channel.workspaceId,
        reason: 'adapter_superseded',
      })
      return
    }
    await config.registry.unregisterExternalAdapter(channel.workspaceId, 'lark').catch(() => {})
    // P2-A: the daemon stop rides the same gate — only while this channel is
    // still the registrant of the slot it shares the home with.
    await stopFeishuEventDaemon(channel.ctx).catch(() => {})
    const activeSpace = getRuntimeActiveProductSpace()
    if (!activeSpace || activeSpace !== channel.scope.productSpaceId) {
      config.logger?.warn('feishu bus bounce abandoned — scope is no longer the active space', {
        event: 'feishu_channel_bounce_abandoned',
        workspaceId: channel.workspaceId,
        reason: 'scope_inactive',
      })
      return
    }
    let stillConnected = false
    try {
      stillConnected = readConnectorInstances(channel.scope.accountId, channel.scope.productSpaceId)
        .some(candidate => candidate.connectorId === 'feishu' && candidate.status === 'connected')
    } catch {
      stillConnected = false
    }
    if (!stillConnected) {
      config.logger?.warn('feishu bus bounce abandoned — the row disconnected mid-flight', {
        event: 'feishu_channel_bounce_abandoned',
        workspaceId: channel.workspaceId,
        reason: 'row_disconnected',
      })
      return
    }
    let restarted: LiveChannel | null = null
    try {
      restarted = await this.startChannel(channel.workspaceId, channel.scope, {})
    } catch (err) {
      config.logger?.error('feishu channel restart after bus reconnect threw', {
        event: 'feishu_channel_bounce_restart_failed',
        workspaceId: channel.workspaceId,
        error: err,
      })
    }
    if (restarted) {
      // P3 (审查修复): the outcome diag lands AFTER the restart result — the
      // old pre-announced ok:true lied about a failed restart.
      writeDiagEvent({ event: 'connector_channel_bounce', connector: 'feishu', ok: true, reason: 'bus_reconnect' })
      config.logger?.info('feishu channel restarted after bus reconnect', {
        event: 'feishu_channel_bounced',
        workspaceId: channel.workspaceId,
      })
    } else {
      try {
        this.writeChannelState(channel.scope, 'unavailable')
      } catch {
        // A store hiccup must not mask the failure log below.
      }
      writeDiagEvent({ event: 'connector_channel_bounce', connector: 'feishu', ok: false, reason: 'restart_failed' })
      config.logger?.warn('feishu channel restart after bus reconnect failed to start', {
        event: 'feishu_channel_bounce_restart_failed',
        workspaceId: channel.workspaceId,
      })
    }
  }

  /** Stop every live channel (cancelAll + the quit chain). */
  async stopAllChannels(): Promise<void> {
    const stops: Array<Promise<void>> = []
    for (const [key, channel] of this.channels) {
      this.channels.delete(key)
      channel.health.stop()
      channel.reconnectWatch.stop()
      // POO-576 review (P2): the entry's dispose is strictly AFTER the
      // consumer stop completed — the CLI's `event stop` one-shots must
      // never run against a deleted temp entry.
      stops.push((async () => {
        await channel.consumer.stop()
        await this.config?.registry.unregisterExternalAdapter(channel.workspaceId, 'lark').catch(() => {})
        disposeLarkCliHome(channel.homePlan)
      })())
    }
    await Promise.all(stops)
  }

  /**
   * POO-577 U4-F: the QUIT-path fast stop — every consumer stops with the
   * fast recipe (stdin end → SIGTERM → 1s → SIGKILL, NO `event stop`
   * one-shots; the official daemon self-exits ~30s after its last consumer
   * leaves and anything lingering is handled by the existing boot sweep),
   * then the adapter unregisters and the temp entries are disposed (both
   * local, no CLI). Total budget: 3 seconds — whatever has not finished by
   * then is abandoned; the process is quitting anyway.
   */
  async stopAllChannelsFast(): Promise<void> {
    const stops: Array<Promise<void>> = []
    for (const [key, channel] of this.channels) {
      this.channels.delete(key)
      channel.health.stop()
      channel.reconnectWatch.stop()
      stops.push((async () => {
        await channel.consumer.stop({ fast: true })
        await this.config?.registry.unregisterExternalAdapter(channel.workspaceId, 'lark').catch(() => {})
        disposeLarkCliHome(channel.homePlan)
      })())
    }
    const work = Promise.all(stops)
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        const budget = setTimeout(resolve, 3_000)
        budget.unref?.()
      }),
    ])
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
   * was already greeted when they first connected).
   *
   * POO-576 U3 (FROOT-04/05): the restore NEVER blindly stamps 'ready'
   * anymore. A connected row whose instance home is GONE means the driver
   * state died with the previous process: stop the orphan daemon (through a
   * fresh short entry when one fits), then the row goes with a
   * `connector_boot_reset` diag. Otherwise the channel starts under its
   * resolved home entry and a DETACHED readiness watch decides:
   *   onReady within 30s            → messaging 'ready'
   *   permanent exit                → row reset, reason 'permanent_exit'
   *   revoked                       → row reset, reason 'revoked'
   *   deadline + dead process       → row reset, reason 'not_ready'
   *   alive-but-slow / network exit → row kept on messaging 'starting'
   */
  async restoreChannelsForActiveSpace(workspaceId: string, scope: FeishuChannelScope): Promise<void> {
    // POO-576 复审 (P1): one restore PER INSTANCE at a time — the preflight
    // await is a long window; two concurrent restores for the same instance
    // key (e.g. two workspaces of one space restoring simultaneously) would
    // both start a consumer and only one would end up registered in
    // `channels` (the other becomes an orphaned consumer + daemon). A second
    // caller joins the in-flight promise instead.
    const key = instKey(scope)
    const inFlight = this.restoreInFlight.get(key)
    if (inFlight) return inFlight
    const run = this.doRestoreChannel(workspaceId, scope).finally(() => {
      this.restoreInFlight.delete(key)
    })
    this.restoreInFlight.set(key, run)
    return run
  }

  private async doRestoreChannel(workspaceId: string, scope: FeishuChannelScope): Promise<void> {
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
      // Orphan daemon first (易错清单 order — through a fresh short entry so
      // a NEW entry can see and stop an old daemon), then the row goes.
      await this.stopDaemonForScope(scope)
      try {
        const instances = removeConnectorInstance(scope.accountId, scope.productSpaceId, 'feishu')
        this.pushChanged(scope, instances)
      } catch {
        // Same store tolerance.
      }
      writeDiagEvent({ event: 'connector_boot_reset', connector: 'feishu', reason: 'home_missing' })
      return
    }
    if (this.channels.has(instKey(scope))) return
    // POO-576 review (P2): the restore PREFLIGHT — one `--dry-run` consume
    // BEFORE any consumer spawn. A row whose messaging permission was never
    // granted can never become ready; it resets HERE with the
    // `permission_missing` boot-reset reason (NO 'revoked' push — the
    // authorization itself is fine). Network-flavored / other failures
    // start the channel as usual (the readiness watch + backoff own them).
    const config = this.config!
    let homePlan: LarkCliHomePlan
    let channelCtx: FeishuChannelContext
    try {
      const resolved = this.larkCliHomeFor(scope)
      homePlan = resolved.homePlan
      channelCtx = resolved.ctx
    } catch {
      return // not configured — nothing to restore here.
    }
    try {
      ensureLarkCliHome(homePlan)
    } catch {
      // Degrade: the preflight still runs (against the plan's ctx); the CLI
      // reports its own (classified) failure if the entry is truly unusable.
    }
    let preflightMissingPermission = false
    try {
      const verdict = await config.driver.runChannelPreflight(channelCtx)
      preflightMissingPermission = verdict.kind === 'missing_permission'
    } catch {
      // Preflight infrastructure failure — start the channel as usual (the
      // readiness watch keeps its old authority).
    }
    // POO-576 复审 (P1): the preflight was an AWAIT — recheck BOTH guards
    // before starting anything: (a) a channel may have appeared meanwhile
    // (concurrent restore path / the connected path), (b) the user may have
    // disconnected during the window (row deleted + instance home burned) —
    // starting a consumer then would orphan it with no row to serve.
    if (this.channels.has(instKey(scope))) {
      disposeLarkCliHome(homePlan)
      return
    }
    let stillConnected = false
    try {
      stillConnected = readConnectorInstances(scope.accountId, scope.productSpaceId)
        .some(candidate => candidate.connectorId === 'feishu' && candidate.status === 'connected')
    } catch {
      stillConnected = false
    }
    if (!stillConnected) {
      disposeLarkCliHome(homePlan)
      return
    }
    if (preflightMissingPermission) {
      try {
        const instances = removeConnectorInstance(scope.accountId, scope.productSpaceId, 'feishu')
        this.pushChanged(scope, instances)
      } catch {
        // Same store tolerance as every reset path.
      }
      disposeLarkCliHome(homePlan)
      writeDiagEvent({ event: 'connector_boot_reset', connector: 'feishu', reason: 'permission_missing' })
      return
    }
    // POO-576 U3: the restored channel starts under its resolved entry; the
    // optimistic 'starting' stamp replaces the old blind 'ready', and the
    // detached watch upgrades/resets it (启动不阻塞).
    let readySignaled = false
    const channel = await this.startChannel(workspaceId, scope, {
      homePlan,
      ctx: channelCtx,
      onReady: () => { readySignaled = true },
      manageExits: false,
    })
    if (!channel) return
    try {
      this.writeChannelState(scope, 'starting')
    } catch {
      // A store hiccup must not fail the restore itself.
    }
    this.runRestoreWatch(workspaceId, scope, channel, () => readySignaled)
  }

  /**
   * POO-576 U3 (FROOT-05) + review rounds: the detached restore readiness
   * watch. Exits are NOT wired to the standard handlers while the watch owns
   * the channel (`manageExits: false`) — the watch's verdicts win; a
   * successful readiness hands the exit wiring over (revoked/permanent
   * mid-run paths).
   *
   * Verdicts:
   *  - revoked → the row goes with the revoked push;
   *  - the FIRST permanent exit restarts the consumer ONCE (one permanent
   *    exit is not proof the tool is broken forever — the second one deletes);
   *  - the deadline resets the row ('not_ready') ONLY when the consumer is
   *    dead AND no restart is pending. This is a DEFENSIVE fallback, not the
   *    regular path: every transient exit schedules a backoff restart
   *    (restartPending covers it — a backoff window at the deadline is
   *    normal operation, not a broken channel), so a genuinely scheduled-
   *    -less death is rare; the guard exists so a future change that removes
   *    or delays the restart scheduling cannot strand a dead channel under a
   *    green-looking row forever.
   */
  private runRestoreWatch(
    workspaceId: string,
    scope: FeishuChannelScope,
    channel: LiveChannel,
    isReady: () => boolean,
  ): void {
    const deadline = Date.now() + (this.config?.restoreReadinessWaitMs ?? RESTORE_READINESS_WAIT_MS)
    let timer: ReturnType<typeof setTimeout> | null = null
    /** The exit-seq of the permanent exit the watch already restarted once. */
    let restartedPermanentSeq: number | null = null
    const stop = (): void => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    }
    const tick = (): void => {
      // The channel was torn down meanwhile (disconnect / space switch) —
      // the teardown owns whatever happens next.
      if (this.channels.get(instKey(scope)) !== channel) return
      if (isReady()) {
        stop()
        this.wireConsumerExitHandler(channel)
        try {
          this.writeChannelState(scope, 'ready')
        } catch {
          // Same store tolerance.
        }
        return
      }
      const lastExit = channel.consumer.lastExit
      if (channel.consumer.revoked) {
        stop()
        void this.resetRestoredRow(scope, channel, 'revoked')
        return
      }
      if (lastExit?.kind === 'permanent') {
        // POO-576 review (P1): the FIRST permanent exit gets ONE restart —
        // the seq check keeps the STALE verdict from re-triggering the same
        // branch every tick; a NEW permanent exit (second spawn) deletes.
        if (restartedPermanentSeq === null) {
          restartedPermanentSeq = channel.consumer.lastExitSeq
          channel.consumer.start()
          timer = setTimeout(tick, RESTORE_WATCH_POLL_MS)
          timer.unref?.()
          return
        }
        if (channel.consumer.lastExitSeq !== restartedPermanentSeq) {
          stop()
          void this.resetRestoredRow(scope, channel, 'permanent_exit')
          return
        }
      }
      if (Date.now() >= deadline) {
        stop()
        if (!channel.consumer.running && !channel.consumer.restartPending) {
          // Defensive fallback (see the header): dead AND nothing scheduled.
          // Regular transient deaths always carry a backoff restart, so this
          // arm is rare — it exists so the row can never outlive a channel
          // that is gone with no recovery scheduled.
          void this.resetRestoredRow(scope, channel, 'not_ready')
          return
        }
        // Alive (or a restart/backoff already scheduled) but still not ready
        // — keep the row on 'starting'; the health probe + restart backoff
        // carry it from here.
        this.wireConsumerExitHandler(channel)
        return
      }
      timer = setTimeout(tick, RESTORE_WATCH_POLL_MS)
      timer.unref?.()
    }
    timer = setTimeout(tick, RESTORE_WATCH_POLL_MS)
    timer.unref?.()
  }

  /**
   * POO-576 U3: the boot-restore negative verdict — stop the channel (易错
   * 清单 order), dispose the entry, delete the row, push, and write the
   * `connector_boot_reset` diag with the reason. A 'revoked' verdict also
   * carries the revoked failure push (same vocabulary as a mid-run revoke).
   */
  private async resetRestoredRow(
    scope: FeishuChannelScope,
    channel: LiveChannel,
    reason: 'revoked' | 'permanent_exit' | 'not_ready',
  ): Promise<void> {
    const key = instKey(scope)
    if (this.channels.get(key) !== channel) return
    this.channels.delete(key)
    channel.health.stop()
    channel.reconnectWatch.stop()
    await channel.consumer.stop()
    await stopFeishuEventDaemon(channel.ctx)
    await this.config?.registry.unregisterExternalAdapter(channel.workspaceId, 'lark').catch(() => {})
    disposeLarkCliHome(channel.homePlan)
    try {
      const rows = readConnectorInstances(scope.accountId, scope.productSpaceId)
      if (!rows.some(row => row.connectorId === 'feishu')) return
      const instances = removeConnectorInstance(scope.accountId, scope.productSpaceId, 'feishu')
      this.pushChanged(
        scope,
        instances,
        ...(reason === 'revoked'
          ? [{ connectorId: 'feishu' as ConnectorId, reason: 'revoked' as const }]
          : []),
      )
      writeDiagEvent({ event: 'connector_boot_reset', connector: 'feishu', reason })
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
   * the LIVE consumer with the plan the driver handed over, register the
   * bridged adapter, arm the health probe.
   */
  private async startChannelFromConsumer(
    workspaceId: string,
    scope: FeishuChannelScope,
    consumer: FeishuMessageConsumer,
    homePlan: LarkCliHomePlan,
  ): Promise<void> {
    await this.adoptChannel(workspaceId, scope, consumer, homePlan)
  }

  /** POO-576 U3: the plan-derived spawn context (HOME = the entry path). */
  private ctxFromPlan(homePlan: LarkCliHomePlan): FeishuChannelContext {
    const driver = this.config?.driver
    if (!driver) throw new Error('FEISHU_ORCHESTRATOR_NOT_CONFIGURED')
    return {
      cliPath: driver.resolveCliPath(),
      home: homePlan.home,
      env: instanceCliEnv(homePlan.home),
    }
  }

  /**
   * POO-576 U3: resolve the channel's home entry (alias only when the real
   * home cannot fit a bus socket path). POO-576 review (P2): the resolution
   * goes through the DRIVER's public entry method (its test-injection guard
   * included) — the orchestrator never re-implements it. A failed resolution
   * degrades to the real home — the consumer then dies with its own
   * (classified) permanent exit instead of the orchestrator inventing a
   * verdict.
   */
  private larkCliHomeFor(scope: FeishuChannelScope): { homePlan: LarkCliHomePlan; ctx: FeishuChannelContext } {
    const driver = this.config?.driver
    if (!driver) throw new Error('FEISHU_ORCHESTRATOR_NOT_CONFIGURED')
    let homePlan: LarkCliHomePlan
    try {
      homePlan = driver.resolveLarkCliHomeEntry(scope.accountId, scope.productSpaceId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.config?.logger?.warn('feishu channel home entry unavailable; using the real home', {
        event: 'feishu_channel_home_entry_unavailable',
        error: message,
      })
      const realHome = driver.instanceHomeDir(scope.accountId, scope.productSpaceId)
      homePlan = { home: realHome, usedAlias: false, realHome }
    }
    return { homePlan, ctx: this.ctxFromPlan(homePlan) }
  }

  /**
   * POO-576 U3: stop a potentially orphaned event bus daemon for a scope.
   * A live channel's ctx is authoritative (the daemon runs under ITS entry);
   * otherwise a fresh entry is resolved for the call (a NEW entry can see
   * and stop an old daemon) and disposed right after.
   */
  private async stopDaemonForScope(scope: FeishuChannelScope): Promise<void> {
    const channel = this.channels.get(instKey(scope))
    if (channel) {
      await stopFeishuEventDaemon(channel.ctx)
      return
    }
    let homePlan: LarkCliHomePlan = { home: '', usedAlias: false, realHome: '' }
    try {
      const resolved = this.larkCliHomeFor(scope)
      homePlan = resolved.homePlan
      await stopFeishuEventDaemon(resolved.ctx)
    } catch {
      // Not configured / resolution failed — nothing more to stop here.
    } finally {
      disposeLarkCliHome(homePlan)
    }
  }

  private async startChannel(
    workspaceId: string,
    scope: FeishuChannelScope,
    opts: {
      homePlan?: LarkCliHomePlan
      ctx?: FeishuChannelContext
      onReady?: () => void
      manageExits?: boolean
    } = {},
  ): Promise<LiveChannel | null> {
    const config = this.config
    if (!config) return null
    const resolved = opts.homePlan
      ? { homePlan: opts.homePlan, ctx: opts.ctx ?? this.ctxFromPlan(opts.homePlan) }
      : this.larkCliHomeFor(scope)
    const ctxWithEnsure = this.ctxWithEnsureEnv(resolved.homePlan, resolved.ctx)
    const consumer = new FeishuMessageConsumer({
      ctx: ctxWithEnsure,
      onEvent: () => {}, // replaced at adopt time (the adapter door)
      ...(opts.onReady ? { onReady: opts.onReady } : {}),
      logger: {
        info: (message, meta) => config.logger?.info(message, meta),
        warn: (message, meta) => config.logger?.warn(message, meta),
        error: (message, meta) => config.logger?.error(message, meta),
      },
    })
    consumer.start()
    return this.adoptChannel(workspaceId, scope, consumer, resolved.homePlan, ctxWithEnsure, {
      manageExits: opts.manageExits ?? true,
    })
  }

  /**
   * POO-576 review (P2): every spawn under one channel ctx re-resolves its
   * env — a temp entry the temp cleaner ate is rebuilt (ensureLarkCliHome)
   * before the CLI runs; an unprovidable entry degrades to the REAL home
   * (the CLI then fails with its own classified error, never a dangling
   * HOME). The orchestrator's ONE ensureEnv factory — the consumer, the
   * welcome send and the adapter's sendText all share it (never two HOMEs
   * for one instance).
   */
  private ctxWithEnsureEnv(homePlan: LarkCliHomePlan, base?: FeishuChannelContext): FeishuChannelContext {
    const ctx = base ?? this.ctxFromPlan(homePlan)
    return {
      ...ctx,
      ensureEnv: () => {
        try {
          ensureLarkCliHome(homePlan)
          return instanceCliEnv(homePlan.home)
        } catch {
          return instanceCliEnv(homePlan.realHome)
        }
      },
    }
  }

  private async adoptChannel(
    workspaceId: string,
    scope: FeishuChannelScope,
    consumer: FeishuMessageConsumer,
    homePlan: LarkCliHomePlan,
    ctx?: FeishuChannelContext,
    opts: { manageExits?: boolean } = {},
  ): Promise<LiveChannel> {
    const config = this.config
    if (!config) throw new Error('FEISHU_ORCHESTRATOR_NOT_CONFIGURED')
    // Every channel ctx carries ensureEnv (also when the ctx argument was
    // omitted — the driver-transferred consumer path).
    const channelCtx = this.ctxWithEnsureEnv(homePlan, ctx)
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
        // POO-576 复审 (P2): the send rides the CHANNEL's own ctx (entry
        // refreshing env) — not the driver's real-home ctx.
        const rich = /\[(?:[^\]\\]|\\.)+\]\([^)\\]+\)/.test(text)
        const sent = await sendBotText(channelCtx, channelId, text, { rich })
        // POO-666 U8 立证修复（run1b 实证）：OutboundLog.record 按 platform 分桶，
        // 缺 platform 的返回值被整条无声丢弃——outbound-messages.json 恒空，
        // 引用按 messageId 反查与验收的「送达」判据全部断链（wecom 形状对齐：
        // platform + messageId 两个都带）。
        return { platform: 'lark' as const, messageId: sent.messageId ?? `local-${Date.now()}` }
      },
      // POO-666 U8 立证修复（run3 A/B 实证）：不再声明 outboundLinks——
      // rich/--markdown POST 消息在飞书网页端渲染为空气泡（服务端收帖成功、
      // msg_type=post，网页端零正文；纯文本 --text 全部正常渲染）。来源行
      // 回退纯文本形态（poloai:// 链接以文本呈现）。rich POST 的网页渲染
      // 修复后可再单独恢复该声明（ROUTE-17 的可点击深链接特性）。
      // outboundLinks: true,
      // POO-664 U3: the processing-feedback surface (Typing 表情 on the
      // user's message, CrossMark on failure). Lazy ctx — the channel's own
      // ctx with ensureEnv (a rebuilt temp entry never dangles mid-flight).
      processingFeedback: createFeishuReactionFeedback(() => channelCtx, {
        logger: { warn: (message, meta) => config.logger?.warn(message, meta) },
      }),
      // POO-665 U6: the outbound file delegate (send_chat_file's delivery
      // leg) + the inbound media face. The channelId of a p2p channel IS the
      // peer open id (the consumer maps sender_id → channelId).
      sendFile: async (channelId, file, filename, caption) => {
        const sent = await sendBotFile(channelCtx, channelId, file, filename, caption)
        return { messageId: sent.messageId ?? `local-file-${Date.now()}` }
      },
      inboundMedia: ['photo', 'document'],
      logger: config.logger as never,
    })
    // POO-578 真机缺口①: the bus reconnect watch rides every channel — a
    // daemon websocket reconnect leaves the consumer silently deaf (events
    // received upstream, never delivered), so the watch bounces the chain.
    let liveChannelRef: LiveChannel | null = null
    const reconnectWatch = startBusReconnectWatch({
      home: homePlan.home,
      onReconnect: () => {
        if (liveChannelRef) return this.bounceChannelAfterBusReconnect(liveChannelRef)
      },
      intervalMs: config.busReconnectWatchIntervalMs,
    })
    // POO-665 U6: the receipt leg needs the peer id — the consumer's events
    // carry it (p2p channelId IS the peer open id); toIncoming stays pure.
    const recentPeer: { id: string } = { id: '' }
    const channel: LiveChannel = {
      consumer,
      adapter,
      media: this.buildMediaPort(channelCtx, recentPeer, config),
      health: startChannelHealthProbe({
        ctx: channelCtx,
        onRevoked: () => { void this.handleRevoked(workspaceId, scope) },
        // POO-576 U3: every probe tick refreshes the alias entry's access
        // times so the 3-day temp cleaner never eats a live channel's entry.
        onTick: () => {
          try {
            ensureLarkCliHome(homePlan)
          } catch {
            // Best-effort: the next official-tool call rebuilds the entry.
          }
        },
        // POO-576 review (P2): an entry that cannot be provided SKIPS this
        // round's probe — the authorization check never runs on a stale env
        // (a null return keeps the cadence alive for the next tick).
        ensureCtx: () => {
          try {
            ensureLarkCliHome(homePlan)
            return channelCtx
          } catch {
            return null
          }
        },
        intervalMs: config.healthProbeIntervalMs,
      }),
      workspaceId,
      scope,
      homePlan,
      ctx: channelCtx,
      reconnectWatch,
    }
    liveChannelRef = channel
    this.channels.set(instKey(scope), channel)
    // The gateway wires its owner-gate chain onto the adapter at registration.
    await config.registry.registerExternalAdapter(workspaceId, adapter)
    // The consumer's events → the (now wired) adapter door.
    ;(consumer as unknown as { opts: { onEvent: (event: FeishuInboundEvent) => void } }).opts.onEvent =
      (event) => {
        recentPeer.id = event.channelId
        channel.adapter.emitIncoming(this.toIncoming(event))
      }
    if (opts.manageExits ?? true) {
      this.wireConsumerExitHandler(channel)
    }
    config.logger?.info('feishu channel started', {
      event: 'feishu_channel_started',
      workspaceId,
    })
    return channel
  }

  /**
   * FCHAT-10 + POO-576 U3: the consumer's exit classification drives the
   * orchestrator — 'revoked' → the revocation path immediately (row gone);
   * 'permanent' → the channel is torn down but the ROW STAYS (the next boot
   * restore retries with a fresh entry); 'transient' keeps the consumer's
   * own restart-with-backoff contract (no orchestrator action here).
   *
   * POO-664 U5: the SAME wiring point also arms the state seam
   * (`onState` — 'unavailable' during transient-exit backoff, 'ready' from
   * the consumer's once-per-process markReady). Wiring rides the SAME gate
   * as the exits (adoptChannel's manageExits / the restore watch's
   * readiness hand-off) — an unconditional wire would stamp 'reconnecting'
   * during the boot restore and could fire a spurious recovery notice
   * (the isolated :481 'starting' pin).
   */
  private wireConsumerExitHandler(channel: LiveChannel): void {
    ;(channel.consumer as unknown as { opts: { onExit?: (kind: ConsumerExitKind) => void } }).opts.onExit =
      (kind) => {
        if (kind === 'revoked') {
          void this.handleRevoked(channel.workspaceId, channel.scope).catch(() => {})
          return
        }
        if (kind === 'permanent') {
          void this.handlePermanentExit(channel).catch(() => {})
        }
      }
    ;(channel.consumer as unknown as { opts: { onState?: (state: 'ready' | 'unavailable') => void } }).opts.onState =
      (state) => {
        try {
          this.handleChannelState(channel, state)
        } catch {
          // The honesty row write must never break the consumer loop.
        }
      }
    // POO-678: the ready line can fire BEFORE this wiring (the spawn→wiring
    // window contains an await; CNB Linux hit it deterministically on the
    // first spawn) — the consumer holds that one-shot signal; replay it now
    // that the seam exists. No-op when nothing was held.
    ;(channel.consumer as unknown as { flushPendingReady?: () => void }).flushPendingReady?.()
  }

  /**
   * POO-664 U5 — the honest channel state (断线不装在线):
   *   'unavailable' (transient exit → backoff window) → row 'reconnecting' +
   *   diag; 'ready' → row 'ready', and when THIS process observed the
   *   interruption, one recovery notice (10-minute cooldown, FEED-08).
   */
  private handleChannelState(channel: LiveChannel, state: 'ready' | 'unavailable'): void {
    const key = instKey(channel.scope)
    if (state === 'unavailable') {
      try {
        this.writeChannelState(channel.scope, 'reconnecting')
      } catch {
        // A store hiccup must not break the consumer loop.
      }
      writeDiagEvent({ event: 'connector_channel_reconnecting', connector: 'feishu', reason: 'consumer_transient_exit' })
      this.reconnectingSince.set(key, Date.now())
      return
    }
    // 'ready' — the row is back.
    try {
      this.writeChannelState(channel.scope, 'ready')
    } catch {
      // Same store tolerance.
    }
    const since = this.reconnectingSince.get(key)
    if (since === undefined) return
    this.reconnectingSince.delete(key)
    // 仅对本进程内观察到的 reconnecting → ready 触发（上面的 since check）。
    void this.deliverRecoveryNotice(channel, Math.max(0, Date.now() - since))
  }

  /**
   * POO-664 U5 (FEED-07/08): ONE plain-language recovery notice after the
   * channel came back — 10-minute cooldown per instance (multiple flaps in
   * the window send a single line), operator-switch off sends nothing. The
   * recipient is the row's primary owner id.
   */
  private async deliverRecoveryNotice(channel: LiveChannel, outageMs: number): Promise<void> {
    const config = this.config
    const key = instKey(channel.scope)
    let noticeSent = false
    const last = this.recoveryNoticeAt.get(key)
    const cooledDown = last === undefined || Date.now() - last >= RECOVERY_NOTICE_COOLDOWN_MS
    if (cooledDown && config && FEATURE_FLAGS.chatFeedback) {
      let ownerId: string | undefined
      try {
        ownerId = readConnectorInstances(channel.scope.accountId, channel.scope.productSpaceId)
          .find(row => row.connectorId === 'feishu')?.owner?.ids[0]
      } catch {
        ownerId = undefined
      }
      if (ownerId) {
        try {
          await sendBotText(channel.ctx, ownerId, i18n.t('messaging.feedback.recovered'))
          noticeSent = true
          this.recoveryNoticeAt.set(key, Date.now())
          config.logger?.info('feishu channel recovery notice delivered', {
            event: 'feishu_channel_recovery_notice',
            workspaceId: channel.workspaceId,
          })
        } catch (err) {
          config.logger?.warn('feishu channel recovery notice failed (non-fatal)', {
            event: 'feishu_channel_recovery_notice_failed',
            workspaceId: channel.workspaceId,
            error: err,
          })
        }
      }
    }
    try {
      writeDiagEvent({
        event: 'connector_channel_recovered',
        connector: 'feishu',
        durationMs: outageMs,
        noticeSent,
      })
    } catch {
      // Diagnostics are best-effort.
    }
  }

  /**
   * POO-576 U3 + review round: the official tool died a PERMANENT death
   * mid-run (event bus daemon cannot start). Same teardown discipline as a
   * revocation — stop consumer + daemon, unregister the adapter, dispose the
   * entry — but the connected row is KEPT (1A) and now carries the honest
   * messaging state 'unavailable' (pushed): the channel is down, the
   * connection is not. The next boot restore retries with a fresh entry and
   * its own readiness watch.
   */
  private async handlePermanentExit(channel: LiveChannel): Promise<void> {
    const key = instKey(channel.scope)
    if (this.channels.get(key) !== channel) return
    this.channels.delete(key)
    channel.health.stop()
    channel.reconnectWatch.stop()
    await channel.consumer.stop()
    await stopFeishuEventDaemon(channel.ctx)
    await this.config?.registry.unregisterExternalAdapter(channel.workspaceId, 'lark').catch(() => {})
    disposeLarkCliHome(channel.homePlan)
    try {
      this.writeChannelState(channel.scope, 'unavailable')
    } catch {
      // A store hiccup must not turn a teardown into an error.
    }
    this.config?.logger?.warn('feishu channel exited permanently; the row stays (messaging unavailable)', {
      event: 'feishu_channel_permanent_exit',
      workspaceId: channel.workspaceId,
    })
  }

  private toIncoming(event: FeishuInboundEvent): Parameters<BridgedAdapter['emitIncoming']>[0] {
    // POO-665 U6: keys only (downloads ride the merge layer's enrichment
    // stage); unsupported kinds become error-stamped stubs so the gateway
    // answers ONE honest sentence per batch; sourceMessageId keeps every
    // attachment addressable to ITS message (a merge batch dispatches under
    // the LAST id, but the resource key is scoped to its own message).
    const attachments = [
      ...(event.attachments ?? []).map(attachment => ({
        type: attachment.type,
        fileId: attachment.fileId,
        ...(attachment.fileName !== undefined ? { fileName: attachment.fileName } : {}),
        sourceMessageId: event.messageId,
      })),
      ...(event.unsupported ?? []).map(kind => ({
        type: kind as 'voice' | 'video' | 'sticker' | 'other',
        fileId: event.messageId,
        sourceMessageId: event.messageId,
        error: 'unsupported' as const,
      })),
    ]
    return {
      platform: 'lark',
      channelId: event.channelId,
      messageId: event.messageId,
      senderId: event.senderId,
      ...(event.senderName ? { senderName: event.senderName } : {}),
      text: event.text,
      timestamp: event.timestamp,
      ...(event.replyToMessageId ? { replyToMessageId: event.replyToMessageId } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      raw: event,
    }
  }

  /**
   * POO-665 U6: the channel's inbound media port. Downloads run through the
   * CLI with the platform's inbound byte cap; a failure sends the SAME
   * receipt wording as the lark adapter (inboundDownloadFailed /
   * inboundTooLarge) — the user hears an honest no, never silence — and
   * writes the connector_inbound_media_failed diag (machine codes only).
   */
  private buildMediaPort(
    channelCtx: FeishuChannelContext,
    recentPeer: { id: string },
    config: NonNullable<FeishuChannelOrchestratorConfig>,
  ): ConnectorInboundMediaPort {
    const limits = getPlatformAttachmentLimits('lark')
    const kindCopy = (attachmentType: string): string =>
      attachmentType === 'photo' ? '图片' : '文件'
    /** The receipt leg — best-effort, never throws into the gateway. */
    const sendReceipt = async (key: string, params: Record<string, string>): Promise<void> => {
      const peer = recentPeer.id
      if (!peer) return
      try {
        await sendBotText(channelCtx, peer, attachmentCopy(key, params))
      } catch (err) {
        config.logger?.warn('media receipt send failed (non-fatal)', {
          event: 'connector_inbound_media_failed',
          connector: 'feishu',
          ok: false,
          reason: 'receipt_send_failed',
          error: err,
        })
      }
    }
    return {
      downloadAttachment: async ({ messageId, attachment }) => {
        const isImage = attachment.type === 'photo'
        const limitBytes = isImage
          ? (limits?.inboundImageBytes ?? limits?.inboundFileBytes ?? null)
          : (limits?.inboundFileBytes ?? null)
        const result = await downloadMessageResource(channelCtx, {
          messageId,
          fileKey: attachment.fileId,
          type: isImage ? 'image' : 'file',
          ...(attachment.fileName !== undefined ? { fileName: attachment.fileName } : {}),
          limitBytes,
        })
        if (result.outcome === 'ok') {
          return {
            ...attachment,
            localPath: result.localPath,
            ...(attachment.fileSize === undefined ? { fileSize: result.size } : {}),
          }
        }
        if (result.outcome === 'too_large') {
          try {
            writeDiagEvent({ event: 'connector_inbound_media_failed', connector: 'feishu', ok: false, reason: 'too_large' })
          } catch {
            // Diagnostics are best-effort.
          }
          await sendReceipt('messagingMedia.inboundTooLarge', {
            platform: '飞书',
            kind: kindCopy(attachment.type),
            limit: formatBytes(limitBytes ?? 0),
          })
          return { ...attachment, error: 'too_large' }
        }
        try {
          writeDiagEvent({ event: 'connector_inbound_media_failed', connector: 'feishu', ok: false, reason: 'download_failed', ...(result.cliDetail ? { cliDetail: result.cliDetail } : {}) })
        } catch {
          // Diagnostics are best-effort.
        }
        await sendReceipt('messagingMedia.inboundDownloadFailed', {
          platform: '飞书',
          kind: kindCopy(attachment.type),
        })
        return { ...attachment, error: 'download_failed' }
      },
      fetchQuotedOriginal: async (messageId) => fetchQuotedMessage(channelCtx, messageId),
    }
  }

  /**
   * POO-665 U6: the workspace→platform media port accessor (the
   * ConnectorChannelDeps' getInboundMediaPort routes through here). null =
   * no live channel (or a non-lark platform) — the gateway's enrichment
   * stage passes messages through unchanged.
   */
  mediaPortFor(workspaceId: string, platform: PlatformType): ConnectorInboundMediaPort | null {
    if (platform !== 'lark') return null
    const scope = this.resolveScope(workspaceId)
    if (!scope) return null
    const channel = this.channels.get(instKey(scope))
    return channel?.media ?? null
  }

  /** messaging.state merge-write + push (hook path). POO-664: 'reconnecting'
   *  joins for the transient-interruption window. */
  private writeChannelState(scope: FeishuChannelScope, state: 'ready' | 'starting' | 'unavailable' | 'reconnecting'): void {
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
        channel.reconnectWatch.stop()
        await channel.consumer.stop()
        await this.config?.registry.unregisterExternalAdapter(channel.workspaceId, 'lark').catch(() => {})
        disposeLarkCliHome(channel.homePlan)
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
      channel.reconnectWatch.stop()
      await channel.consumer.stop()
      disposeLarkCliHome(channel.homePlan)
    }
    // The consumer's stop already ran `event stop` under its own entry; the
    // explicit pass mops up any other daemon for the scope.
    await this.stopDaemonForScope(scope)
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
