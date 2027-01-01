/**
 * MessagingGateway — orchestrator for messaging platform adapters.
 *
 * Runs in-process alongside SessionManager. Wires adapters, router,
 * renderer, and binding store together. One instance per workspace.
 */

import type { ISessionManager } from '@polo-ai/server-core/handlers'
import type { PushTarget } from '@polo-ai/shared/protocol'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { FEATURE_FLAGS } from '@polo-ai/shared/feature-flags'
import { CONNECTOR_PACKAGES } from '@polo-ai/shared/connectors'
import {
  evaluateBindingAccess,
  evaluatePreBindingAccess,
  executeRejection,
} from './access-control'
import {
  materializeIncomingAttachments,
  startBackgroundArchive,
} from './attachment-pipeline'
import { attachmentCopy } from './attachment-copy'
import { cleanupInboundTmpFiles, sweepStaleInboundTmp } from './attachment-tmp'
import { BindingStore } from './binding-store'
import { ProcessingFeedbackCoordinator, isChatRetryText, type FeedbackToken } from './processing-feedback'
import { InboundMergeLayer, type MergeConfig, type MergeScheduler } from './inbound-merge'
import { enrichInboundBatch, landingTextOf } from './inbound-enrich'
import { normalizeBindingConfig } from './types'
import { Router } from './router'
import { Commands, type AccessControlDeps, type PairingCodeConsumer } from './commands'
import { Renderer, type SessionEvent } from './renderer'
import { PendingSendersStore } from './pending-senders'
import { PlanTokenRegistry } from './plan-tokens'
import { OwnerGate } from './owner-gate'
import { OutboundLog } from './outbound-log'
import type {
  PlatformAdapter,
  PlatformType,
  IncomingMessage,
  ButtonPress,
  ChannelBinding,
  MessagingConfig,
  MessagingLogger,
  PlatformOwner,
  ConnectorChannelDeps,
  ConnectorMessagingCopy,
  FrontDeskRouteContext,
} from './types'

const consoleLogger: MessagingLogger = {
  info: (message, meta) => console.log('[MessagingGateway]', message, meta ?? ''),
  warn: (message, meta) => console.warn('[MessagingGateway]', message, meta ?? ''),
  error: (message, meta) => console.error('[MessagingGateway]', message, meta ?? ''),
  child(context) {
    return {
      info: (message, meta) => console.log('[MessagingGateway]', context, message, meta ?? ''),
      warn: (message, meta) => console.warn('[MessagingGateway]', context, message, meta ?? ''),
      error: (message, meta) => console.error('[MessagingGateway]', context, message, meta ?? ''),
      child: (next) => consoleLogger.child({ ...context, ...next }),
    }
  },
}

export interface GatewayOptions {
  sessionManager: ISessionManager
  workspaceId: string
  /** Absolute path to the messaging storage directory. */
  storageDir: string
  /** Optional legacy directory for one-shot migration of bindings.json. */
  legacyStorageDir?: string
  /** Optional consumer that resolves /pair codes issued elsewhere. */
  pairingConsumer?: PairingCodeConsumer
  /** Fired after any binding mutation (bind/unbind). */
  onBindingChanged?: () => void
  /**
   * Reads the workspace's MessagingConfig. Called per-message so config
   * edits (toggling accessMode, adding owners) take effect without restart.
   * Optional — when omitted, the gateway falls back to a permissive
   * "everything is open" config (useful for legacy callers and unit tests).
   */
  getWorkspaceConfig?: () => MessagingConfig
  /**
   * Append `candidate` to the platform's owners list iff the list is
   * currently empty. No-op otherwise. Used by Commands.handlePair to
   * bootstrap ownership the first time anyone redeems a code.
   */
  seedOwnerOnFirstPair?: (
    platform: PlatformType,
    candidate: PlatformOwner,
  ) => Promise<PlatformOwner[]>
  /**
   * Fires after the pending-senders store mutates, so the registry can push
   * an event to the renderer. Mirrors `onBindingChanged`.
   */
  onPendingChanged?: () => void
  /**
   * POO-512/513 U4 (§1.3): the connector-channel seam. When present, every
   * platform the deps report as MANAGED runs the OWNER GATE in front of the
   * legacy inbound chain (§1.3 裁决序); unmanaged platforms keep the legacy
   * chain byte-identical. Mutable at runtime via
   * {@link MessagingGateway.setConnectorChannelDeps}.
   */
  connectorChannel?: ConnectorChannelDeps
  /**
   * POO-512/513 U4: fired after an owner message passed the gate and is
   * being routed — the alias landing spot for
   * `ConnectorChannelDeps.onOwnerMessageAccepted` (the PAGE-03 首条标志
   * source; all managed platforms, uniformly). Optional; hosts wire either
   * this or the deps member.
   */
  onInbound?: (workspaceId: string, platform: PlatformType, msg: IncomingMessage) => void
  /**
   * POO-665 U1: the inbound merge layer's seams. `scheduler` is the test
   * clock injection (bun test does not pump real timers); `config` shrinks
   * the windows (the e2e harness). Absent → defaults (1s silence / 10s pair
   * / 5 msgs / 4000 chars). The production registry passes NOTHING.
   */
  merge?: { scheduler?: MergeScheduler; config?: Partial<MergeConfig> }
  /** Optional logger — defaults to console. Pass a structured host logger in Electron. */
  logger?: MessagingLogger
}

/**
 * Per-plan metadata tracked while a plan approval button is live on a chat.
 * Used to disable the inline keyboard after a tap. Keyed by plan token.
 */
interface PlanMessageRecord {
  bindingId: string
  platform: PlatformType
  channelId: string
  messageId: string
}

/**
 * Per-permission-prompt metadata tracked while inline Approve/Deny buttons
 * are live on a chat. Keyed by `requestId`. Two roles:
 *
 *  1. Idempotency claim — `handleButtonPress` removes the entry before doing
 *     anything visible, so a second tap on the same prompt finds nothing and
 *     silently no-ops. Stops the duplicate "✅ Allowed / ❌ Denied" flood.
 *  2. Stale-prompt cleanup — when the agent moves past the permission
 *     (resolved from any channel — desktop, MCP, etc.), `onSessionEvent`
 *     sweeps the entry and clears the inline keyboard so the user can't
 *     even produce a callback by tapping a stale button.
 */
interface PermissionMessageRecord {
  bindingId: string
  sessionId: string
  platform: PlatformType
  channelId: string
  messageId: string
  threadId?: number
}

interface PendingCompactAccept {
  token: string
  sessionId: string
  bindingId: string
  platform: PlatformType
  channelId: string
  /** Forum topic id where the press came from (Telegram supergroup), if any. */
  threadId?: number
  messageId: string
  planPath: string
  createdAt: number
}

const COMPACT_ACCEPT_TTL_MS = 10 * 60 * 1000

/**
 * POO-665 U2: the copy key for the FIRST unsupported attachment of a batch
 * (one honest sentence per batch; `audio` answers as 语音). null = the batch
 * has no unsupported media.
 */
function firstUnsupportedCopyKey(msg: IncomingMessage): string | null {
  for (const attachment of msg.attachments ?? []) {
    if (attachment.error !== 'unsupported') continue
    switch (attachment.type) {
      case 'voice':
      case 'audio':
        return 'messagingMedia.unsupportedVoice'
      case 'video':
        return 'messagingMedia.unsupportedVideo'
      case 'sticker':
        return 'messagingMedia.unsupportedSticker'
      default:
        return 'messagingMedia.unsupportedOther'
    }
  }
  return null
}

/**
 * POO-516 修复轮（P1-8）: the recorded quote-prefix length. Short enough to
 * survive client-side quote truncation (a quote carrying only the head of
 * the message must still `startsWith` it), long enough to keep 200 archived
 * sends distinguishable.
 */
const OUTBOUND_TEXT_PREFIX_CHARS = 16

/**
 * R2 B2 (ROUTE-16): a delivery route lives until its session's turn settles.
 * A turn that never completes (crash, cancel-without-event) releases the
 * route after this window — a lost reply is preferable to a permanently
 * pinned phantom route.
 */
const DELIVERY_ROUTE_TTL_MS = 24 * 60 * 60 * 1000

/**
 * POO-666 U8 立证修复（2027-01-01 真机实证）：新会话首条消息的 complete 扇出与
 * front-desk landing 的路由注册存在竞态——landing 判定（judge 回调可秒级超时后
 * 回落）慢于回合完成时，complete 以零投递目标扇出、回复静默蒸发，而 ①A 引导句
 * 因 lastChatOrigins 由同一次迟到注册写入也静默不发。真机观测路由在 complete
 * 之后 ~9ms 注册。本值是重派发前的等待：覆盖观测延迟，又不拖慢真正无目标的
 * 引导路径多少。
 */
const UNBOUND_COMPLETE_RETRY_MS = 1_500

/** One in-flight reply-delivery route (R2 B2). */
interface DeliveryRoute {
  sessionId: string
  platform: PlatformType
  channelId: string
  threadId?: number
  at: number
  /**
   * POO-666 U8：投递能力随路由走——路由由通道网关注册，绑定该通道的适配器；
   * 跨网关扇出（会话工作区网关处理会话事件时）凭此交付，无需本网关持有适配器。
   * 生命周期与路由同生死（TTL/complete 清理），无独立悬挂面。缺省时扇出回落
   * 本网关适配器表（兼容既有同网关路径）。
   */
  adapter?: PlatformAdapter
}

/**
 * POO-666 U8：投递路由注册表**进程级全局化**——同住一个 Electron 主进程的多个
 * 工作区网关共享一张路由表（与 capability-registry 的 globalThis 模式同款先例）。
 * 真机实证（run1b/run2）：路由注册在通道工作区网关、会话事件扇出到会话工作区
 * 网关——实例级路由表使跨网关扇出恒零目标，新会话首条回复静默蒸发。键已含
 * 通道维度（sessionId|platform|channelId|thread），共享无碰撞。
 */
const globalDeliveryRoutes = new Map<string, DeliveryRoute>()

export class MessagingGateway {
  private readonly sessionManager: ISessionManager
  private readonly workspaceId: string
  private readonly bindingStore: BindingStore
  private readonly pendingStore: PendingSendersStore
  private readonly router: Router
  private readonly commands: Commands
  private readonly renderer: Renderer
  private readonly planTokens: PlanTokenRegistry
  private readonly planMessages = new Map<string, PlanMessageRecord>()
  /** Live permission prompts, keyed by `requestId`. See PermissionMessageRecord. */
  private readonly permissionMessages = new Map<string, PermissionMessageRecord>()
  private readonly pendingCompactAccepts = new Map<string, PendingCompactAccept>()
  /** R2 B2 (ROUTE-16): the in-flight reply-delivery routes (see fanOutTargets)。
   * POO-666 U8：路由表进程级全局化——此字段是全局表的**同表引用**（读写字段降级为
   * 全局表操作，跨网关扇出查的就是这张表）。 */
  private readonly deliveryRoutes: Map<string, DeliveryRoute> = globalDeliveryRoutes
  /**
   * POO-578 ①A: where each session's chat lives (recorded at delivery-route
   * registration, TTL'd like the routes) — the unbound-reply guidance needs
   * a destination when the route is gone but the conversation continues.
   */
  private readonly lastChatOrigins = new Map<string, { platform: PlatformType; channelId: string; threadId?: number; at: number }>()
  /** Sessions already told how placement works — once each, never a nag. */
  private readonly guidedUnboundSessions = new Set<string>()
  /**
   * POO-666 U8 立证修复：complete 以零目标扇出且聊天标记在手时，等待 landing
   * 路由注册的**在途重派发**（每会话至多一次；防 landing 永不注册时无限重试）。
   */
  private readonly unboundCompleteRetries = new Set<string>()
  /**
   * R3 P1: sessions whose last settlement was a PAUSE (计划送审/授权请求/
   * 结构化提问 — SessionManager emits `complete` for these too). The next
   * `complete` RESUMES the same turn, so it must not clear the delivery
   * routes: the final answer after approval still has somewhere to go.
   */
  private readonly pausedTurnSessions = new Set<string>()
  /**
   * POO-578 审查修复 (P1-2): sessions whose CURRENT turn was started from a
   * chat landing (set at registerDeliveryRoute, cleared on the turn's
   * `complete`/`interrupted`). The unbound guidance only speaks for a turn
   * that actually came from the chat — without this marker a DESKTOP turn of
   * the same session (zero targets after the chat route settled) would
   * mis-fire the guidance line into the chat.
   */
  private readonly sessionsInChatTurn = new Set<string>()
  /**
   * POO-552 (U6/D2): per-session inbound recency, one entry per session —
   * the send_chat_file target selection reads it to pick "最近入站那条"
   * when a session carries several enabled bindings. In-memory on purpose:
   * it is a best-effort disambiguator, not state (a fresh process simply
   * answers ambiguous until the next inbound message lands).
   */
  private readonly lastInboundBySession = new Map<string, { platform: PlatformType; channelId: string; threadId?: number; at: number }>()
  private readonly adapters = new Map<PlatformType, PlatformAdapter>()
  private readonly log: MessagingLogger
  private started = false
  /**
   * Access-control surface — `getWorkspaceConfig` is called per-button so
   * config edits take effect without restart, mirroring the text path.
   * `recentRejectReplies` is a separate cooldown map from Router/Commands
   * so callback-button rejection rate-limiting is independent of text
   * rejection rate-limiting (a stranger spamming buttons doesn't lock
   * out their text-channel reply, and vice versa).
   */
  private readonly accessDeps: AccessControlDeps
  private readonly buttonRecentRejectReplies = new Map<string, number>()
  /** POO-513 U4: owner-gate verdicts + the per-sender stranger-reply cooldown. */
  private readonly ownerGate = new OwnerGate()
  /** POO-513 U4: the quote-reply lookup side (`<messaging dir>/outbound-messages.json`). */
  private readonly outboundLog: OutboundLog
  /** POO-512/513 U4: the connector-channel seam (§1.3), settable at runtime. */
  private connectorChannel: ConnectorChannelDeps | undefined
  private readonly onInbound: GatewayOptions['onInbound']
  /**
   * POO-664 U2: the chat processing-feedback coordinator (表情/typing、还在
   * 办、办砸人话＋回「重试」). One instance per gateway; the channel surfaces
   * live on the adapters (`processingFeedback`), the lifecycle lives here.
   */
  private readonly feedback: ProcessingFeedbackCoordinator
  /**
   * POO-665 U1: the inbound merge layer — accepted owner messages wait in a
   * short same-sender window and dispatch as ONE batch. Built in the
   * constructor; the dispatch closure reads the RUNTIME-SWAPPABLE
   * connectorChannel seam per batch (setConnectorChannelDeps honored).
   */
  private readonly inboundMerge: InboundMergeLayer
  /**
   * POO-665: the feedback tokens armed BEFORE push (原始消息到达即贴表情),
   * keyed by messageId until their batch dispatches. The dispatch collects
   * the whole batch's tokens (664 r2 契约: 批次全量绑定 — binding only the
   * last message's token would strand the other messages' marks forever).
   */
  private readonly feedbackTokensInFlight = new Map<string, FeedbackToken>()

  constructor(opts: GatewayOptions) {
    this.sessionManager = opts.sessionManager
    this.workspaceId = opts.workspaceId
    this.log = (opts.logger ?? consoleLogger).child({
      component: 'gateway',
      workspaceId: opts.workspaceId,
    })
    this.connectorChannel = opts.connectorChannel
    this.onInbound = opts.onInbound
    // POO-664 U2: the feedback coordinator reads the RUNTIME-SWAPPABLE
    // connectorChannel seam through a closure (setConnectorChannelDeps
    // swaps are honored per message), and its direct feedback lines ride
    // the same outbound log the reply path records (引用续聊 on a 还在办 /
    // 失败说明 keeps routing back to the session).
    this.feedback = new ProcessingFeedbackCoordinator({
      send: async (adapter, target, sessionId, text) => {
        try {
          const sent = await adapter.sendText(
            target.channelId,
            text,
            target.threadId !== undefined ? { threadId: target.threadId } : {},
          )
          this.outboundLog.record({
            platform: sent.platform,
            messageId: sent.messageId,
            sessionId,
            at: Date.now(),
            ...(text.trim().length > 0
              ? { textPrefix: text.trim().slice(0, OUTBOUND_TEXT_PREFIX_CHARS) }
              : {}),
          })
        } catch (err) {
          this.log.warn('feedback line send failed (non-fatal)', {
            event: 'feedback_line_send_failed',
            platform: adapter.platform,
            channelId: target.channelId,
            sessionId,
            error: err,
          })
        }
      },
      isManaged: (platform) => {
        const deps = this.connectorChannel
        if (!deps) return false
        try {
          return deps.isManaged(this.workspaceId, platform)
        } catch {
          return false
        }
      },
      log: { warn: (message, meta) => this.log.warn(message, meta) },
    })
    // POO-665 U1: the merge layer sits between the owner gate and the route.
    // Its exempt predicate ORs in the host's runtime-swappable one (gesture
    // bypass must follow a setConnectorChannelDeps swap); the dispatch goes
    // through this.dispatchMergedBatch (enrich → route → tmp cleanup).
    this.inboundMerge = new InboundMergeLayer({
      ...(opts.merge?.scheduler ? { scheduler: opts.merge.scheduler } : {}),
      ...(opts.merge?.config ? { config: opts.merge.config } : {}),
      isMergeExempt: (text) => {
        try {
          return this.connectorChannel?.isMergeExempt?.(text) ?? false
        } catch {
          return false
        }
      },
      log: this.log,
      dispatch: (msg) => this.dispatchMergedBatch(msg),
    })
    this.bindingStore = new BindingStore(
      opts.storageDir,
      opts.legacyStorageDir,
      this.log.child({ component: 'binding-store' }),
    )
    if (opts.onBindingChanged) {
      this.bindingStore.onChange(opts.onBindingChanged)
    }

    this.pendingStore = new PendingSendersStore(
      opts.storageDir,
      this.log.child({ component: 'pending-senders' }),
    )
    if (opts.onPendingChanged) {
      this.pendingStore.onChange(opts.onPendingChanged)
    }

    // POO-513 U4: the outbound archive lives beside bindings.json in the
    // workspace's messaging dir; quote-reply routing reads it back.
    this.outboundLog = new OutboundLog(opts.storageDir, this.log)

    this.accessDeps = {
      getWorkspaceConfig:
        opts.getWorkspaceConfig ?? (() => ({ enabled: false, platforms: {} })),
      seedOwnerOnFirstPair:
        opts.seedOwnerOnFirstPair ?? (async () => []),
      pendingStore: this.pendingStore,
    }

    this.commands = new Commands(
      opts.sessionManager,
      this.bindingStore,
      opts.workspaceId,
      opts.pairingConsumer,
      this.log.child({ component: 'commands' }),
      this.accessDeps,
    )
    this.router = new Router(
      opts.sessionManager,
      this.bindingStore,
      this.commands,
      this.log.child({ component: 'router' }),
      {
        getWorkspaceConfig: this.accessDeps.getWorkspaceConfig,
        pendingStore: this.pendingStore,
        // POO-552 (U5): media receipts ride the same outbound record as the
        // reply path (易错清单 11).
        sendNotice: async (input) => {
          await this.sendRecordedNotice(input.adapter, input.msg, input.sessionId, input.text)
        },
        // POO-552 (U6): inbound recency for send_chat_file target selection.
        onRoutedInbound: (input) => {
          this.recordInboundTarget(input.sessionId, input.msg)
        },
      },
    )
    this.planTokens = new PlanTokenRegistry()
    this.renderer = new Renderer({
      planTokens: this.planTokens,
      // POO-664 U2: managed platforms get the plain-language failure line
      // (分类人话 + 视类别附「回『重试』」); unmanaged platforms keep the
      // legacy `❌ ${原文}` (renderer.test.ts:517 pins the old chain).
      errorPresenter: async (event, binding, adapter) =>
        this.feedback.presentFailure(adapter, binding, event),
      // POO-514 V7: the 来源行 ({项目名} › {会话标题}) prepended to session
      // replies on managed platforms (问句/固定回复不带 — they are not
      // session replies). linkUrl rides only when the adapter declares
      // outboundLinks (V9 deep link lands later).
      sourceLine: async (binding) => {
        const deps = this.connectorChannel
        if (!deps?.getSessionSourceLine) return null
        if (!deps.isManaged(this.workspaceId, binding.platform)) return null
        try {
          return await deps.getSessionSourceLine(binding.sessionId, binding.platform)
        } catch {
          return null
        }
      },
      // The renderer hands us the exact binding that sent the message.
      // We must not resolve it ourselves — `findBySession` returns every
      // binding and picking the first Telegram binding attributes the
      // message to the wrong chat whenever the session has more than one.
      recordPlanMessage: (binding, token, messageId) => {
        this.planMessages.set(token, {
          bindingId: binding.id,
          platform: binding.platform,
          channelId: binding.channelId,
          messageId,
        })
      },
      recordPermissionMessage: (binding, requestId, messageId) => {
        this.permissionMessages.set(requestId, {
          bindingId: binding.id,
          sessionId: binding.sessionId,
          platform: binding.platform,
          channelId: binding.channelId,
          messageId,
          ...(binding.threadId !== undefined ? { threadId: binding.threadId } : {}),
        })
      },
      // POO-513 U4: archive every chat-side send for quote-reply routing.
      // POO-516 修复轮（P1-8）: the record now carries a textPrefix (first
      // 16 chars of what was sent) — the quotedText prefix lookup needs it;
      // entries without a prefix can never match (read-tolerant by design),
      // so without this the wecom/wechat quote-reply seam was dead code.
      recordOutbound: (binding, sent, text) => {
        const prefix = typeof text === 'string'
          ? text.trim().slice(0, OUTBOUND_TEXT_PREFIX_CHARS)
          : undefined
        this.outboundLog.record({
          platform: sent.platform,
          messageId: sent.messageId,
          sessionId: binding.sessionId,
          at: Date.now(),
          ...(prefix ? { textPrefix: prefix } : {}),
        })
      },
    })
  }

  // -------------------------------------------------------------------------
  // Adapter registration
  // -------------------------------------------------------------------------

  registerAdapter(adapter: PlatformAdapter): void {
    const existing = this.adapters.get(adapter.platform)
    if (existing) {
      existing.destroy().catch((err) => {
        this.log.warn('failed to destroy existing adapter during replacement', {
          event: 'adapter_replace_destroy_failed',
          platform: adapter.platform,
          error: err,
        })
      })
    }
    this.adapters.set(adapter.platform, adapter)
    if (this.started) {
      this.wireAdapter(adapter)
    }
  }

  /**
   * POO-513 U4: registration entry for EXTERNAL adapters (the connector
   * channel's BridgedAdapter). Deliberately a separate door from
   * {@link registerAdapter} so host orchestration (U7) is auditable in the
   * logs — but the slot semantics are the same: one adapter per platform,
   * and an occupant is destroyed first because two wired adapters on one
   * platform would double-handle every event. Hosts that need a graceful
   * hand-off stop their own adapter BEFORE calling this.
   */
  registerExternalAdapter(adapter: PlatformAdapter): void {
    this.log.info('registering external connector adapter', {
      event: 'external_adapter_registering',
      platform: adapter.platform,
    })
    this.registerAdapter(adapter)
  }

  /** POO-512/513 U4: swap the connector-channel seam at runtime (registry fan-out). */
  setConnectorChannelDeps(deps: ConnectorChannelDeps): void {
    this.connectorChannel = deps
  }

  async unregisterAdapter(platform: PlatformType): Promise<void> {
    const adapter = this.adapters.get(platform)
    if (!adapter) return
    this.adapters.delete(platform)
    // POO-664 触发点 8: the platform's feedback tokens settle (cancelled)
    // and its retry records die with the adapter slot — no 还在办 after the
    // channel is gone.
    this.feedback.dropPlatform(platform)
    try {
      await adapter.destroy()
      this.log.info('adapter unregistered', {
        event: 'adapter_unregistered',
        platform,
      })
    } catch (err) {
      this.log.error('failed to destroy adapter', {
        event: 'adapter_destroy_failed',
        platform,
        error: err,
      })
    }
  }

  getAdapter(platform: PlatformType): PlatformAdapter | undefined {
    return this.adapters.get(platform)
  }

  hasConnectedAdapter(platform: PlatformType): boolean {
    return this.adapters.get(platform)?.isConnected() ?? false
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    // POO-552 (U5): sweep adapter tmp leftovers older than 24h — a crash
    // between download and route leaves files nobody owns (Plan §3 tmp
    // 纪律). Idempotent, so per-gateway invocation is fine; detached so a
    // slow tmpdir scan never delays startup.
    void sweepStaleInboundTmp(this.log.child({ component: 'attachment-tmp' })).catch(() => {})
    for (const adapter of this.adapters.values()) {
      this.wireAdapter(adapter)
    }
    this.log.info('gateway started', { event: 'gateway_started' })
  }

  async stop(): Promise<void> {
    if (!this.started) return
    this.started = false
    // POO-664 触发点 8: clear every feedback timer + in-memory state.
    this.feedback.stop()
    // POO-665: abandon every open merge window (no dispatch after stop).
    this.inboundMerge.abandonAll()
    this.feedbackTokensInFlight.clear()

    for (const [platform, adapter] of this.adapters) {
      try {
        await adapter.destroy()
        this.log.info('adapter stopped', {
          event: 'adapter_stopped',
          platform,
        })
      } catch (err) {
        this.log.error('failed to stop adapter', {
          event: 'adapter_stop_failed',
          platform,
          error: err,
        })
      }
    }
    this.adapters.clear()
  }

  private wireAdapter(adapter: PlatformAdapter): void {
    adapter.onMessage(async (msg: IncomingMessage) => {
      // POO-512/513 U4 (§1.3 裁决序): the owner gate runs BEFORE the slash
      // commands for managed platforms — a stranger must never reach /pair.
      // Unmanaged platforms keep the legacy chain byte-identical.
      const deps = this.connectorChannel
      if (deps && deps.isManaged(this.workspaceId, adapter.platform)) {
        await this.handleManagedInbound(adapter, msg, deps)
        return
      }
      const isCommand = msg.text.trim().startsWith('/')
      if (isCommand) {
        const handled = await this.commands.handleCommand(adapter, msg)
        if (handled) return
      }
      await this.router.route(adapter, msg)
    })

    adapter.onButtonPress(async (press: ButtonPress) => {
      await this.handleButtonPress(adapter.platform, press)
    })

    this.log.info('adapter registered', {
      event: 'adapter_registered',
      platform: adapter.platform,
      capabilities: adapter.capabilities,
    })
  }

  // -------------------------------------------------------------------------
  // Connector channel — managed-platform inbound (POO-512/513 U4, §1.3)
  // -------------------------------------------------------------------------

  /**
   * The managed-platform inbound chain: owner gate → verdict-specific
   * action → routing. Strangers never touch sessions, bindings, the
   * pending store, or commands. Owners route quote-first, then via the
   * channel binding, then through the unbound-target resolver.
   */
  private async handleManagedInbound(
    adapter: PlatformAdapter,
    msg: IncomingMessage,
    deps: ConnectorChannelDeps,
  ): Promise<void> {
    const platform = adapter.platform
    const replyOpts = msg.threadId !== undefined ? { threadId: msg.threadId } : {}
    const copy = this.messagingCopy(deps, platform)

    let verdict
    try {
      verdict = await this.ownerGate.verdict(this.workspaceId, platform, msg, deps)
    } catch (err) {
      // Fail CLOSED: owner knowledge unavailable → treat as stranger text.
      this.log.error('owner gate failed; treating message as stranger', {
        event: 'owner_gate_failed',
        platform,
        channelId: msg.channelId,
        error: err,
      })
      verdict = { action: 'stranger' as const }
    }

    if (verdict.action === 'stranger') {
      // One fixed reply per sender per hour; no pending record, no session,
      // no command execution.
      if (this.ownerGate.strangerCooldown.shouldReply(platform, msg.senderId)) {
        await adapter.sendText(msg.channelId, copy.strangerReply, replyOpts)
      }
      this.log.info('stranger message ignored on managed platform', {
        event: 'owner_gate_stranger_ignored',
        platform,
        channelId: msg.channelId,
        senderId: msg.senderId,
      })
      return
    }

    if (verdict.action === 'claim') {
      const redeemed = await deps.redeemClaimCode(this.workspaceId, platform, msg.senderId, verdict.code)
      if (!redeemed) {
        // A wrong / already-consumed code is INDISTINGUISHABLE from any
        // other stranger text (same sentence, same cooldown).
        if (this.ownerGate.strangerCooldown.shouldReply(platform, msg.senderId)) {
          await adapter.sendText(msg.channelId, copy.strangerReply, replyOpts)
        }
        this.log.info('claim code rejected', {
          event: 'owner_gate_claim_rejected',
          platform,
          channelId: msg.channelId,
        })
        return
      }
      await adapter.sendText(msg.channelId, copy.claimAccepted, replyOpts)
      this.log.info('claim code redeemed — sender promoted to owner', {
        event: 'owner_gate_claim_accepted',
        platform,
        channelId: msg.channelId,
      })
      // P2-4（审查修复轮）: the claim message itself is a CONTROL message —
      // it must NOT route into a session (a bare 6-digit code landing in a
      // transitional session is noise, and `/claim 123456` must not fall
      // through to the help prompt). PAGE-03 timing is preserved: the
      // first-inbound stamp below still runs BEFORE the return (认主即首条,
      // the C11/C15 e2e contract).
      deps.onOwnerMessageAccepted?.(this.workspaceId, platform, msg)
      try {
        this.onInbound?.(this.workspaceId, platform, msg)
      } catch (err) {
        this.log.warn('onInbound callback failed', {
          event: 'gateway_on_inbound_failed',
          platform,
          error: err,
        })
      }
      return
    }

    // The owner message (freshly claimed or already owner) is ACCEPTED.
    // PAGE-03 首条标志唯一来源 — every managed platform, uniformly.
    try {
      deps.onOwnerMessageAccepted?.(this.workspaceId, platform, msg)
    } catch (err) {
      this.log.warn('onOwnerMessageAccepted callback failed', {
        event: 'owner_message_accepted_callback_failed',
        platform,
        error: err,
      })
    }
    try {
      this.onInbound?.(this.workspaceId, platform, msg)
    } catch (err) {
      this.log.warn('onInbound callback failed', {
        event: 'gateway_on_inbound_failed',
        platform,
        error: err,
      })
    }

    // POO-664 触发点 1 — moved BEFORE the merge layer (POO-665): 原始消息到
    // 达即贴表情, not at batch dispatch (a merge window would delay the mark
    // past the event). Slash messages NEVER begin (P1-3②: the old position
    // sat behind the slash short-circuit; that structural guarantee must
    // survive the move), and neither do retry words — `begin` voids the
    // channel's pending RetryRecord, which would eat the interception that
    // runs one step later in routeOwnerMessage (the retry re-arms its own
    // marks there; an in-flight retry word re-arms on its fall-through).
    // Tokens ride feedbackTokensInFlight until the batch dispatch collects
    // them (批次全量绑定).
    if (!msg.text.trim().startsWith('/') && !isChatRetryText(msg.text)) {
      const feedbackToken = this.beginFeedback(adapter, msg)
      if (feedbackToken) this.feedbackTokensInFlight.set(msg.messageId, feedbackToken)
    }

    // POO-665 U1 — the merge layer owns the dispatch from here: push admits
    // the message (a command dispatches immediately, ordinary text waits its
    // same-sender window) and resolves AT ADMISSION.
    await this.inboundMerge.push(msg)
  }

  /**
   * POO-665 U1: one merge batch leaves the window — enrich (media downloads
   * + quote fetch + forward-line rendering), then route, then clean the tmp
   * files on EVERY exit. The tokens of EVERY original message in the batch
   * ride along (664 r2 契约: dispatched 透传 / 批次全量绑定 / drain 无等待).
   */
  private async dispatchMergedBatch(msg: IncomingMessage): Promise<void> {
    const adapter = this.adapters.get(msg.platform)
    const deps = this.connectorChannel
    if (!adapter || !deps) {
      // The adapter slot vanished mid-window — drop honestly (logged).
      this.log.warn('merge batch dropped — adapter or channel seam gone', {
        event: 'merge_dispatch_failed',
        platform: msg.platform,
        channelId: msg.channelId,
      })
      this.releaseFeedbackTokens(msg)
      return
    }
    const copy = this.messagingCopy(deps, adapter.platform)
    const tokens = this.takeFeedbackTokens(msg)
    try {
      const mediaPort = deps.getInboundMediaPort?.(this.workspaceId, adapter.platform) ?? null
      const enriched = await enrichInboundBatch(msg, { mediaPort, log: this.log })
      await this.routeOwnerMessage(adapter, enriched, deps, copy, tokens)
    } finally {
      await cleanupInboundTmpFiles(msg, this.log)
    }
  }

  /** Collect the batch's in-flight tokens (arrival order) and unbook them. */
  private takeFeedbackTokens(msg: IncomingMessage): FeedbackToken[] {
    const ids = msg.merged?.messageIds ?? [msg.messageId]
    const tokens: FeedbackToken[] = []
    for (const id of ids) {
      const token = this.feedbackTokensInFlight.get(id)
      if (token) {
        tokens.push(token)
        this.feedbackTokensInFlight.delete(id)
      }
    }
    return tokens
  }

  /** Abandon the batch's booked tokens (adapter gone mid-window). */
  private releaseFeedbackTokens(msg: IncomingMessage): void {
    const ids = msg.merged?.messageIds ?? [msg.messageId]
    for (const id of ids) this.feedbackTokensInFlight.delete(id)
  }

  /** TEST/diagnostic wait face over the merge layer (生产路径不等待). */
  drainInboundMerge(): Promise<void> {
    return this.inboundMerge.drain()
  }

  /**
   * Routing for an accepted owner message (§1.3):
   *   1. replyToMessageId hitting the outbound log → THAT message's session
   *      (rebinding the channel when it points elsewhere);
   *   2. the channel's binding;
   *   3. slash commands (owner-gated, pre-binding);
   *   4. free text → resolveUnboundTarget → final_only binding + route,
   *      or targetUnavailable when the resolver answers null.
   */
  private async routeOwnerMessage(
    adapter: PlatformAdapter,
    msg: IncomingMessage,
    deps: ConnectorChannelDeps,
    copy: ConnectorMessagingCopy,
    tokens: FeedbackToken[] = [],
  ): Promise<void> {
    const platform = adapter.platform
    const replyOpts = msg.threadId !== undefined ? { threadId: msg.threadId } : {}

    // POO-664 触发点 3 (r2 契约): bind EVERY original message's token to the
    // session it lands in (composeBatchMessage tops only the LAST id onto
    // `messageId` — binding just that one would strand the others' marks).
    const bindTokens = (sessionId: string): void => {
      for (const token of tokens) {
        if (!token.settled) this.feedback.bindToSession(token, sessionId)
      }
    }
    // POO-664 触发点 4: settle every token of the batch (a decision that
    // will never see session events must not strand marks).
    const settleTokens = (input: Parameters<ProcessingFeedbackCoordinator['settleFrontDeskReply']>[1]): void => {
      for (const token of tokens) {
        if (!token.settled) this.feedback.settleFrontDeskReply(token, input)
      }
    }

    // POO-664 触发点 2 — the chat retry word, intercepted BEFORE the slash
    // layer (commands.ts' regex only knows ASCII slash commands, so 回「重试」
    // can never ride that channel). Armed ONLY while a RetryRecord exists —
    // otherwise the text falls through as an ordinary message. When the
    // channel still has an IN-FLIGHT token (回合进行中), the word routes
    // normally: swallowing it would silently drop a user message (裁决定案
    // 2026-12-31 — 落进会话无害且可见).
    if (isChatRetryText(msg.text)) {
      const inFlight = this.feedback.hasInFlight(platform, msg.channelId, msg.threadId)
      const record = inFlight ? undefined : this.feedback.consumeRetry(platform, msg.channelId, msg.threadId)
      if (record) {
        // 路由是内存态，重启即失 — the retry must RE-register the delivery
        // route before the turn's reply events fan out, or the reply has
        // nowhere to go.
        this.registerDeliveryRoute(record.sessionId, platform, msg.channelId, msg.threadId)
        // Re-arm the feedback marks on the ORIGINAL messages (触发点 1's
        // semantics for a synthetic replay), then bind EXPLICITLY — the
        // synthetic message id (`${orig}#retry:${n}`) can never hit the
        // messageId lookup in sendToSession, so without this bind the retry
        // turn would never settle.
        const token = this.feedback.begin(
          adapter,
          record.originalTargets.length > 0
            ? record.originalTargets
            : [{ channelId: msg.channelId, ...(msg.threadId !== undefined ? { threadId: msg.threadId } : {}), messageId: msg.messageId }],
          { text: record.text },
        )
        this.feedback.bindToSession(token, record.sessionId)
        const retryMessageId = `${record.originalTargets[0]?.messageId ?? msg.messageId}#retry:${this.feedback.nextRetrySeq()}`
        this.log.info('chat retry accepted — resending the original text', {
          event: 'chat_retry_accepted',
          platform,
          channelId: msg.channelId,
          sessionId: record.sessionId,
        })
        await this.sendToSession(
          adapter,
          {
            ...msg,
            messageId: retryMessageId,
            // 重试语义＝重发该消息原文进同一会话 — the synthetic carries the
            // ORIGINAL text, never the literal retry word.
            ...(record.text ? { text: record.text } : {}),
          },
          record.sessionId,
          undefined,
          tokens,
        )
        return
      }
      // No record (or in-flight turn): fall through — the word routes as an
      // ordinary message (front desk / binding / session). POO-665: its
      // processing mark arms HERE (the general begin moved before the merge
      // layer but skips retry words — see handleManagedInbound — so an
      // in-flight retry word keeps its baseline mark).
      if (tokens.length === 0) {
        const feedbackToken = this.beginFeedback(adapter, msg)
        if (feedbackToken) tokens = [...tokens, feedbackToken]
      }
    }

    // P2-5（审查修复轮）+ N5（修复轮 2）: slash commands escape FIRST —
    // before any quote or binding consult — via handleCommand, whose
    // boolean verdict lets UNKNOWN slash-prefixed text fall through to the
    // normal routing (与旧链路一致: `/api/v1/users 这个接口怎么设计` is a
    // session message, not a command; `/new`/`/unbind` stay usable as the
    // dead-binding escape hatch).
    if (msg.text.trim().startsWith('/')) {
      const handled = await this.commands.handleCommand(adapter, msg)
      if (handled) return
    }

    // POO-665 U2 — the unsupported-kind sentence (语音/视频/表情包如实回,
    // 不静默吞): ONE per batch (取第一个不支持类型; audio 归语音). A batch
    // with NEITHER text NOR a usable (downloaded) attachment has nothing to
    // route — log + diag, settle the marks (the sentence IS the response),
    // stop. Otherwise the batch continues (the model gets the notes).
    const unsupportedKey = firstUnsupportedCopyKey(msg)
    if (unsupportedKey) {
      await adapter.sendText(msg.channelId, attachmentCopy(unsupportedKey), replyOpts)
    }
    if (!msg.text.trim() && !(msg.attachments ?? []).some((attachment) => attachment.localPath)) {
      this.log.info('merge batch has nothing routable (unsupported media only)', {
        event: 'connector_inbound_media_failed',
        platform,
        channelId: msg.channelId,
        ok: false,
        reason: 'unsupported',
      })
      settleTokens({})
      return
    }

    // (POO-664 触发点 1 moved to handleManagedInbound, BEFORE the merge
    // layer — 原始消息到达即贴表情; the batch's tokens arrive as `tokens`.)

    // POO-514 V7 — the FRONT DESK branch. ONLY when the host supplies
    // routeWithFrontDesk; absent → the legacy chain below runs
    // byte-identical (gateway-connector-channel.test.ts pins that).
    if (deps.routeWithFrontDesk) {
      const ctx: FrontDeskRouteContext = {}
      // POO-578 真机缺口③: the route must exist before the FIRST reply —
      // the controller dispatches into the session during the pick, so a
      // fast turn's reply can outrun the decision-time registration. Sync
      // pre-registration here; the pin-release / unpin-ack side effects stay
      // with writeFrontDeskDeliveryBinding on the returned decision.
      // POO-664 触发点 3: the CLOSURE captures THIS message's token (连发
      // 时三次路由并发 — a "current channel token" read would cross-bind).
      // POO-665: the closure binds EVERY token of the batch (批次全量绑定).
      ctx.onLanded = (landedSessionId) => {
        this.registerDeliveryRoute(landedSessionId, platform, msg.channelId, msg.threadId)
        bindTokens(landedSessionId)
      }

      // ② 引用命中（出站留档 message id 或 quotedText 前缀反查）→
      //    ctx.quotedSessionId。引用命中不再改绑（易错 #2）— the quoted
      //    conversation is handed to the front desk, the channel binding
      //    stays untouched.
      if (msg.replyToMessageId) {
        const hit = this.outboundLog.findByMessage(platform, msg.replyToMessageId)
        if (hit) ctx.quotedSessionId = hit.sessionId
      }
      if (!ctx.quotedSessionId && msg.quotedText) {
        const prefixHit = this.outboundLog.findByTextPrefix(platform, msg.quotedText)
        if (prefixHit) ctx.quotedSessionId = prefixHit.sessionId
      }

      // ③ 绑定只认 pinned===true（兼容规则）→ ctx.pinnedSessionId; a
      //    non-pinned legacy binding on a managed platform UNBINDS on first
      //    hit — the 迁移 moment (裁决 2: 存量过渡绑定失效下一条走前台).
      //    修复轮（P1-1）: the front desk's own non-pinned DELIVERY binding
      //    (config.routeSource==='front-desk') is NOT legacy — it carries the
      //    reply fan-out only and stays (sweeping it would kill delivery
      //    after the very next inbound).
      const binding = this.bindingStore.findByChannel(platform, msg.channelId, msg.threadId)
      if (binding) {
        if (binding.pinned === true) {
          ctx.pinnedSessionId = binding.sessionId
        } else if (binding.config?.routeSource !== 'front-desk') {
          this.bindingStore.unbind(platform, msg.channelId, msg.threadId)
          this.log.info('legacy non-pinned binding migrated to the front desk', {
            event: 'legacy_binding_unbound_for_front_desk',
            platform,
            channelId: msg.channelId,
            sessionId: binding.sessionId,
          })
        }
      }

      try {
        const decision = await deps.routeWithFrontDesk(this.workspaceId, platform, msg, ctx)
        if (decision.kind === 'session') {
          // POO-665 U2: `decision.text` present ⇒ the attachment-bearing
          // landing — the gateway's sendToSession pipeline delivers it
          // (ingest → archive → tmp cleanup; the port path would DROP the
          // media). Absent ⇒ pure text, byte-identical to the baseline.
          await this.sendToSession(adapter, msg, decision.sessionId, decision.text, tokens)
          // 易错 #1: the front desk owns routing — NO binding write unless
          // the decision explicitly pins (否则第二条绕过前台). POO-665: the
          // NON-pin branch still registers the reply-delivery route (and
          // releases a stale pin — ROUTE-14 semantics must cover the
          // attachment-bearing landing too).
          if (decision.pin === true) {
            this.bindingStore.bind(
              this.workspaceId,
              decision.sessionId,
              platform,
              msg.channelId,
              undefined,
              { responseMode: 'final_only' },
              msg.threadId,
              true,
              msg.chatType,
            )
            this.log.info('front-desk decision pinned the channel', {
              event: 'front_desk_pinned',
              platform,
              channelId: msg.channelId,
              sessionId: decision.sessionId,
            })
          } else {
            await this.writeFrontDeskDeliveryBinding(adapter, platform, msg, decision.sessionId, copy)
          }
          return
        }
        if (decision.kind === 'replied') {
          // The controller already delivered the reply text (问句由前台层直
          // 发 → 返回结构让网关发) — the gateway consumes the message.
          // 修复轮（P1-1）: a landing decision names its session — keep the
          // reply-delivery binding so the assistant's eventual final reply
          // reaches the platform (the reviewer's delivery gap).
          if (decision.landedSessionId) {
            this.writeFrontDeskDeliveryBinding(adapter, platform, msg, decision.landedSessionId, copy)
          }
          // POO-664 触发点 4 (r2 dispatched 真值表): dispatched=true keeps
          // the token bound (replySent=true additionally clears the marks —
          // 问句即回应, FEED-10); dispatched=false / 老形状缺省 → settle now
          // (永远等不到会话事件的决策不能卡死表情). POO-665: EVERY token of
          // the batch rides the same truth table.
          settleTokens({
            ...(decision.landedSessionId !== undefined ? { landedSessionId: decision.landedSessionId } : {}),
            ...(decision.dispatched !== undefined ? { dispatched: decision.dispatched } : {}),
            ...(decision.replySent !== undefined ? { replySent: decision.replySent } : {}),
          })
          return
        }
        if (decision.kind === 'unavailable') {
          // POO-664 触发点 4: no session, no turn — the honest reply IS the
          // response; settle the token (缺省形状 → 全量结算).
          settleTokens({})
          await adapter.sendText(msg.channelId, copy.targetUnavailable, replyOpts)
          return
        }
        // 'passthrough' → the legacy chain below (defensive: the gateway
        // already handled slash commands, so this rarely fires).
      } catch (err) {
        this.log.error('front-desk routing failed — falling back to the legacy chain', {
          event: 'front_desk_route_failed',
          platform,
          channelId: msg.channelId,
          error: err,
        })
      }
    }

    // 1. Quote continuation (引用续聊): the owner replies quoting one of the
    //    bot's messages → route to the session that message belonged to.
    if (msg.replyToMessageId) {
      const hit = this.outboundLog.findByMessage(platform, msg.replyToMessageId)
      if (hit) {
        const existing = this.bindingStore.findByChannel(platform, msg.channelId, msg.threadId)
        if (!existing || existing.sessionId !== hit.sessionId) {
          // 必要时改绑 — preserve the previous binding's config when there
          // was one (a fresh managed binding is final_only anyway).
          this.bindingStore.bind(
            this.workspaceId,
            hit.sessionId,
            platform,
            msg.channelId,
            existing?.channelName,
            existing?.config,
            msg.threadId,
            undefined,
            msg.chatType,
          )
          this.log.info('quote-reply rebound channel to quoted session', {
            event: 'quote_reply_rebound',
            platform,
            channelId: msg.channelId,
            quotedSessionId: hit.sessionId,
            previousSessionId: existing?.sessionId,
          })
        }
        await this.sendToSession(adapter, msg, hit.sessionId, undefined, tokens)
        return
      }
    }

    // 2. The channel binding — but a binding whose session NO LONGER EXISTS
    //    (deleted from the desktop) must not swallow the message forever:
    //    unbind and fall through to the unbound path (P2-5 死绑定恢复).
    const binding = this.bindingStore.findByChannel(platform, msg.channelId, msg.threadId)
    if (binding) {
      let sessionExists: boolean
      try {
        sessionExists = Boolean(await this.sessionManager.getSession(binding.sessionId))
      } catch {
        // Probe failed (SM unavailable) — keep the binding and let
        // sendToSession surface the delivery error honestly.
        sessionExists = true
      }
      if (!sessionExists) {
        this.bindingStore.unbind(platform, msg.channelId, msg.threadId)
        this.log.info('dead binding unbound — session no longer exists', {
          event: 'dead_binding_unbound',
          platform,
          channelId: msg.channelId,
          sessionId: binding.sessionId,
        })
      } else {
        await this.sendToSession(adapter, msg, binding.sessionId, undefined, tokens)
        return
      }
    }

    // 3. Free text → the host's transitional session resolver (过渡落会话).
    const target = await deps.resolveUnboundTarget(this.workspaceId, platform, msg)
    if (!target) {
      // POO-664 触发点 4: the honest targetUnavailable reply IS the
      // response — settle the token (no session, nothing to wait for).
      settleTokens({})
      await adapter.sendText(msg.channelId, copy.targetUnavailable, replyOpts)
      return
    }
    // A fresh transitional binding is silent-until-complete (final_only) —
    // the whole point of the 过渡落会话 seam.
    this.bindingStore.bind(
      this.workspaceId,
      target,
      platform,
      msg.channelId,
      undefined,
      { responseMode: 'final_only' },
      msg.threadId,
      undefined,
      msg.chatType,
    )
    this.log.info('unbound owner message resolved to session (final_only)', {
      event: 'owner_unbound_resolved',
      platform,
      channelId: msg.channelId,
      sessionId: target,
    })
    await this.sendToSession(adapter, msg, target, undefined, tokens)
  }

  /**
   * POO-516 修复轮（P1-1 + ROUTE-14）: keep a NON-pinned final_only binding
   * for the session a front-desk message landed in — the reply-delivery
   * route. Inbound routing is untouched (the owner-gate branch consults
   * pinned bindings exclusively; the delivery binding survives via its
   * routeSource marker). When the landing DIFFERS from the channel's pinned
   * session, the pin is released first (ROUTE-14: 新开一个/换个话题 不被旧钉
   * 绑定拖回) with the UNPIN_ACK confirmation.
   */
  private async writeFrontDeskDeliveryBinding(
    adapter: PlatformAdapter,
    platform: PlatformType,
    msg: IncomingMessage,
    sessionId: string,
    copy: ConnectorMessagingCopy,
  ): Promise<void> {
    // R2 B2 (ROUTE-16): the landing registers an EPHEMERAL delivery route for
    // THIS (channel, session) pair — one channel can carry several parallel
    // tasks, each keeping its own reply route until its turn completes.
    // Bindings (the BindingStore) stay purely USER-DECLARED: pinned stays
    // authoritative for inbound, and the legacy fallback chain (front-desk
    // error → legacy) can no longer route through a delivery route (易错 #1:
    // 第二条绕不过前台 — the reviewer's scenario E).
    const existing = this.bindingStore.findByChannel(platform, msg.channelId, msg.threadId)
    if (existing?.pinned === true && existing.sessionId !== sessionId) {
      this.bindingStore.unbind(platform, msg.channelId, msg.threadId)
      this.log.info('front-desk landing released the pinned binding', {
        event: 'front_desk_pin_released',
        platform,
        channelId: msg.channelId,
        pinnedSessionId: existing.sessionId,
        landedSessionId: sessionId,
      })
      try {
        await adapter.sendText(
          msg.channelId,
          copy.unpinAck ?? '好，这个聊天软件不再固定在刚才那个会话上。',
          msg.threadId !== undefined ? { threadId: msg.threadId } : {},
        )
      } catch {
        // The confirmation is best-effort — the unpin itself already happened.
      }
    }
    this.registerDeliveryRoute(sessionId, platform, msg.channelId, msg.threadId)
  }

  /**
   * R2 B2 (ROUTE-16): the in-flight reply-delivery routes. Keyed by
   * (session | platform | channel | thread) — one session → at most one route
   * per channel; one channel → many sessions (parallel tasks). Cleared when
   * the session's turn completes (the fan-out sweeps them after a `complete`
   * event) and swept on TTL (a turn that never completes cannot pin the
   * route forever).
   */
  private registerDeliveryRoute(
    sessionId: string,
    platform: PlatformType,
    channelId: string,
    threadId?: number,
  ): void {
    this.sweepDeliveryRoutes()
    const key = `${sessionId}|${platform}|${channelId}|${threadId ?? ''}`
    this.deliveryRoutes.set(key, {
      sessionId,
      platform,
      channelId,
      ...(threadId !== undefined ? { threadId } : {}),
      at: Date.now(),
      // POO-666 U8：投递能力随路由走（通道网关在本网关注册时绑定自己的适配器；
      // 跨网关扇出凭 route.adapter 交付——通道工作区与会话工作区解耦后仍可达）。
      ...(this.adapters.has(platform) ? { adapter: this.adapters.get(platform)! } : {}),
    })
    // POO-578 ①A: remember where this session's chat lives — when a later
    // turn's output finds zero targets (route expired/cleared mid-conversation)
    // the user gets the fixed placement guidance instead of silence.
    this.lastChatOrigins.set(sessionId, {
      platform,
      channelId,
      ...(threadId !== undefined ? { threadId } : {}),
      at: Date.now(),
    })
    this.sessionsInChatTurn.add(sessionId)
    this.guidedUnboundSessions.delete(sessionId)
    this.log.info('front-desk landing delivery route registered', {
      event: 'front_desk_delivery_route',
      platform,
      channelId,
      sessionId,
    })
  }

  /** TTL sweep: routes older than the window are dropped (a turn that never
   * completes must not pin its reply route forever). Same rhythm also keeps
   * the guidance bookkeeping (lastChatOrigins / sessionsInChatTurn /
   * guidedUnboundSessions) from growing without bound (POO-578 审查修复
   * P2-2; the sessionsInChatTurn sweep rides the origin TTL — P3-d 复审修复). */
  private sweepDeliveryRoutes(): void {
    const cutoff = Date.now() - DELIVERY_ROUTE_TTL_MS
    for (const [key, route] of this.deliveryRoutes) {
      if (route.at < cutoff) {
        this.deliveryRoutes.delete(key)
        this.log.info('delivery route expired', { event: 'delivery_route_expired', key })
      }
    }
    for (const [sessionId, origin] of this.lastChatOrigins) {
      if (origin.at < cutoff) this.lastChatOrigins.delete(sessionId)
    }
    // P3-d (复审修复): the in-chat-turn markers sweep by the SAME origin TTL
    // — a marker whose chat origin expired (or vanished) can never fire the
    // guidance again and must not outlive it.
    for (const sessionId of this.sessionsInChatTurn) {
      const origin = this.lastChatOrigins.get(sessionId)
      if (!origin || origin.at < cutoff) this.sessionsInChatTurn.delete(sessionId)
    }
    if (this.guidedUnboundSessions.size > 500) this.guidedUnboundSessions.clear()
  }

  /** Clear every delivery route of a session (after its `complete` event). */
  private clearDeliveryRoutesForSession(sessionId: string): void {
    for (const key of this.deliveryRoutes.keys()) {
      if (key.startsWith(`${sessionId}|`)) this.deliveryRoutes.delete(key)
    }
  }

  /** Test/diagnostic accessor — the live delivery routes of one session. */
  deliveryRoutesFor(sessionId: string): Array<{ platform: PlatformType; channelId: string; sessionId: string }> {
    return [...this.deliveryRoutes.values()]
      .filter(route => route.sessionId === sessionId)
      .map(({ platform, channelId, sessionId }) => ({ platform, channelId, sessionId }))
  }

  /**
   * POO-552 (U6): record an inbound message's session target (called from
   * BOTH routing paths — the Router dep and the managed sendToSession).
   */
  private recordInboundTarget(sessionId: string, msg: IncomingMessage): void {
    this.lastInboundBySession.set(sessionId, {
      platform: msg.platform,
      channelId: msg.channelId,
      ...(msg.threadId !== undefined ? { threadId: msg.threadId } : {}),
      at: Date.now(),
    })
  }

  /**
   * POO-552 (U6): the channel this session last received a message from —
   * the "最近入站那条" answer of send_chat_file's target selection.
   * Undefined until this process has routed something for the session.
   */
  lastInboundTargetFor(sessionId: string): { platform: PlatformType; channelId: string; threadId?: number; at: number } | undefined {
    return this.lastInboundBySession.get(sessionId)
  }

  /**
   * R2 B2: the fan-out targets for a session event — the USER-DECLARED
   * bindings (findBySession: pinned, legacy transitional) PLUS the ephemeral
   * delivery routes. A channel that appears in both is rendered ONCE (the
   * real binding wins — it carries the user's own config).
   */
  private fanOutTargets(event: SessionEvent): Array<{ binding: ChannelBinding; adapter: PlatformAdapter }> {
    const targets: Array<{ binding: ChannelBinding; adapter: PlatformAdapter }> = []
    const seenChannels = new Set<string>()
    for (const binding of this.bindingStore.findBySession(event.sessionId)) {
      const adapter = this.adapters.get(binding.platform)
      if (!adapter) continue
      seenChannels.add(`${binding.platform}|${binding.channelId}|${binding.threadId ?? ''}`)
      targets.push({ binding, adapter })
    }
    this.sweepDeliveryRoutes()
    // POO-666 U8：路由直读全局表并携带 route.adapter（投递能力随路由走——
    // 跨网关扇出时本网关适配器表里没有该通道的适配器）。
    for (const route of this.deliveryRoutes.values()) {
      if (route.sessionId !== event.sessionId) continue
      const binding = this.deliveryRouteBindingOf(route)
      const channelKey = `${binding.platform}|${binding.channelId}|${binding.threadId ?? ''}`
      if (seenChannels.has(channelKey)) continue
      const adapter = route.adapter ?? this.adapters.get(binding.platform)
      if (!adapter) continue
      seenChannels.add(channelKey)
      targets.push({ binding, adapter })
    }
    return targets
  }

  /** POO-666 U8：单条路由 → 合成 binding（deliveryRouteBindings 的逐条形状）。 */
  private deliveryRouteBindingOf(route: DeliveryRoute): ChannelBinding {
    return {
      id: `route:${route.sessionId}:${route.channelId}`,
      workspaceId: this.workspaceId,
      platform: route.platform,
      channelId: route.channelId,
      sessionId: route.sessionId,
      pinned: false,
      enabled: true,
      createdAt: route.at,
      config: normalizeBindingConfig(route.platform, { responseMode: 'final_only', accessMode: 'inherit' }),
    }
  }

  /**
   * POO-665 U2: the EPHEMERAL delivery routes as synthesized bindings (the
   * same shape `fanOutTargets` fans out): `enabled:true`, final_only, no
   * chatType. The `accessMode` is EXPLICITLY `'inherit'` — a partial config
   * through normalizeBindingConfig would fall back to `'open'`, and the
   * registry's send_chat_file refuses open channels (the tool would be
   * visible but every send rejected). A delivery route exists only behind
   * the owner gate (主人消息才落地), so 'inherit' (platform owners) states
   * exactly the truth — it is NOT the 公开频道拒发 ruling's public channel.
   */
  deliveryRouteBindings(sessionId: string): ChannelBinding[] {
    this.sweepDeliveryRoutes()
    const out: ChannelBinding[] = []
    for (const route of this.deliveryRoutes.values()) {
      if (route.sessionId !== sessionId) continue
      out.push({
        id: `delivery|${route.sessionId}|${route.platform}|${route.channelId}|${route.threadId ?? ''}`,
        workspaceId: this.workspaceId,
        sessionId: route.sessionId,
        platform: route.platform,
        channelId: route.channelId,
        ...(route.threadId !== undefined ? { threadId: route.threadId } : {}),
        enabled: true,
        createdAt: route.at,
        config: normalizeBindingConfig(route.platform, { responseMode: 'final_only', accessMode: 'inherit' }),
      })
    }
    return out
  }

  /**
   * POO-578 ①A (2026-12-29 用户裁决): a turn that finished with ZERO delivery
   * targets used to vanish silently — the user saw their message answered
   * nowhere (真机实证: the reply raced the route registration and hit this
   * branch). When we know where that session's chat lives, say the one fixed
   * guidance line instead of silence; 每条丢失的回复提示一次（路由重新登记即重新武装）。
   */
  private maybeSendUnboundGuidance(event: SessionEvent): void {
    if (event.type !== 'complete') return
    // P1-2 (审查修复): only a turn that STARTED from the chat may speak. A
    // desktop continuation of the same session also completes with zero
    // targets — the chat turn's own `complete` already consumed the marker,
    // so this check is false for the desktop turn. The marker clear runs
    // later in this same event dispatch (complete → 判定 → 发引导 → 清标记).
    if (!this.sessionsInChatTurn.has(event.sessionId)) return
    const origin = this.lastChatOrigins.get(event.sessionId)
    if (!origin) return
    if (Date.now() - origin.at > DELIVERY_ROUTE_TTL_MS) {
      this.lastChatOrigins.delete(event.sessionId)
      return
    }
    if (this.guidedUnboundSessions.has(event.sessionId)) return
    const adapter = this.adapters.get(origin.platform)
    if (!adapter || !adapter.isConnected()) return
    this.guidedUnboundSessions.add(event.sessionId)
    void adapter
      .sendText(
        origin.channelId,
        '这条回复还没落到具体会话。请先回复上面的数字选择放哪儿，再继续对话。',
        origin.threadId !== undefined ? { threadId: origin.threadId } : {},
      )
      .then(() => {
        this.log.info('unbound-reply guidance sent', {
          event: 'unbound_reply_guidance',
          sessionId: event.sessionId,
          platform: origin.platform,
          channelId: origin.channelId,
        })
      })
      .catch((err) => {
        this.log.warn('unbound-reply guidance send failed', {
          event: 'unbound_reply_guidance_failed',
          sessionId: event.sessionId,
          platform: origin.platform,
          channelId: origin.channelId,
          error: err,
        })
      })
  }

  /**
   * POO-664 触发点 1 的入口辅助: arm the feedback token for an accepted
   * owner message. Returns undefined when the platform has no surface or
   * the operator switch is off (no token, no state, nothing to clean up).
   */
  private beginFeedback(adapter: PlatformAdapter, msg: IncomingMessage): FeedbackToken | undefined {
    if (!FEATURE_FLAGS.chatFeedback) return undefined
    if (!adapter.processingFeedback) return undefined
    return this.feedback.begin(
      adapter,
      [{
        channelId: msg.channelId,
        messageId: msg.messageId,
        ...(msg.threadId !== undefined ? { threadId: msg.threadId } : {}),
      }],
      {
        text: msg.text,
        hasAttachments: (msg.attachments?.length ?? 0) > 0,
      },
    )
  }

  /**
   * Send one inbound message's text/attachments into a session (router
   * parity, no access re-check).
   *
   * POO-552 (U5): the SAME attachment pipeline as Router.route — ingest
   * into the session store with the legacy inline fallback, the archive leg
   * started only after sendMessage resolved, and every exit (including this
   * catch) deletes the adapter tmp files.
   */
  private async sendToSession(
    adapter: PlatformAdapter,
    msg: IncomingMessage,
    sessionId: string,
    /** POO-665: the front desk's composed landing text (absent = the msg's own). */
    textOverride?: string,
    /** POO-665: the whole batch's feedback tokens (批次全量绑定). */
    tokens: FeedbackToken[] = [],
  ): Promise<void> {
    // POO-664 触发点 3: bind the message's token to the session it actually
    // landed in (quote / binding / unbound-resolve paths — the front-desk
    // landing bound its own closure token in ctx.onLanded; this lookup is
    // idempotent for that path and covers everything else). The synthetic
    // retry message (`${orig}#retry:${n}`) never matches — its token was
    // bound explicitly at the interception.
    this.feedback.bindByMessageId(msg.messageId, sessionId)
    // POO-665: the batch's OTHER messages bind too (P1-3① — only the last
    // id rides msg.messageId; bindToSession is idempotent for the first).
    for (const token of tokens) {
      if (!token.settled) this.feedback.bindToSession(token, sessionId)
    }
    try {
      const sendLine = async (text: string) => {
        await this.sendRecordedNotice(adapter, msg, sessionId, text)
      }
      // POO-552 (U6): the managed path records inbound recency too (the
      // Router dep only covers the legacy bound path).
      this.recordInboundTarget(sessionId, msg)
      const materialized = await materializeIncomingAttachments({
        sessionManager: this.sessionManager,
        sessionId,
        msg,
        log: this.log,
        sendLine,
      })
      // POO-665 U2: the landing text = the front desk's composed override,
      // else the enriched message's own composition (quote line first, user
      // words, model notes). No enrichment ⇒ byte-identical to msg.text. A
      // media-only landing carries text:'' — the composition from the msg
      // itself (quoteLine/notes) must win over an empty override.
      const landingText = textOverride !== undefined && textOverride.length > 0 ? textOverride : landingTextOf(msg)
      this.log.info('routing managed-platform owner message to session', {
        event: 'message_routed_managed',
        platform: msg.platform,
        channelId: msg.channelId,
        sessionId,
        attachmentCount: materialized.fileAttachments?.length ?? 0,
        storedAttachmentCount: materialized.storedAttachments?.length ?? 0,
      })
      await this.sessionManager.sendMessage(
        sessionId,
        landingText,
        materialized.fileAttachments,
        materialized.storedAttachments,
        {
          invocationSource: 'messaging',
          // POO-565 U5 (D17): Telegram/Lark render the approval card; WeChat,
          // WhatsApp and WeCom only get the plain ready notice, so their
          // plans are UNATTENDED (the turn continues).
          planReviewCapable: msg.platform === 'telegram' || msg.platform === 'lark',
        },
      )
      // POO-665: quoted attachments ingest but NEVER re-archive (首次到达
      // 已归档 — a second pass would fire the 同名改名 receipt).
      const archiveTargets = materialized.archiveStoredAttachments ?? materialized.storedAttachments
      if (archiveTargets?.length) {
        startBackgroundArchive({
          sessionManager: this.sessionManager,
          sessionId,
          platform: msg.platform,
          storedAttachments: archiveTargets,
          log: this.log,
          sendLine,
        })
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Unknown error'
      this.log.error('failed to route managed-platform message', {
        event: 'message_route_managed_failed',
        platform: msg.platform,
        channelId: msg.channelId,
        sessionId,
        error: err,
      })
      // POO-664 触发点 5: the raw English string becomes the plain-language
      // failure line (presentFailure classifies — a route failure is usually
      // network/generic), and the tokens settle IMMEDIATELY afterwards so
      // no Typing lingers and no 还在办 fires for a turn that never was.
      // The synthetic event carries the raw message as the error text; the
      // classification regexes read it (network shapes → retry hint).
      const synthetic: SessionEvent = {
        type: 'error',
        sessionId,
        error: `Failed to send message to session: ${errorMsg}`,
      }
      const presented = await this.feedback.presentFailure(
        adapter,
        {
          platform: msg.platform,
          channelId: msg.channelId,
          sessionId,
          ...(msg.threadId !== undefined ? { threadId: msg.threadId } : {}),
        },
        synthetic,
      )
      if (!presented) {
        // 开关关 / 非托管 → the legacy raw-English reply, byte-identical.
        await adapter.sendText(
          msg.channelId,
          `Failed to send message to session: ${errorMsg}`,
          { threadId: msg.threadId },
        )
        // The tokens still settle (只撤不加叉 inside the coordinator).
        this.feedback.onEventDelivered(adapter, {
          platform: msg.platform,
          channelId: msg.channelId,
          sessionId,
        }, synthetic)
      }
    } finally {
      await cleanupInboundTmpFiles(msg, this.log)
    }
  }

  /**
   * POO-552 (U5): one-line media notice (ingest fallback / archive
   * receipt) — sent through the adapter and recorded into the SAME outbound
   * log the reply path uses (易错清单 11), so quoting a receipt routes back
   * to its session. Best-effort: a failed notice is logged, never thrown —
   * receipts must not break routing or the archive queue.
   */
  private async sendRecordedNotice(
    adapter: PlatformAdapter,
    msg: IncomingMessage,
    sessionId: string,
    text: string,
  ): Promise<void> {
    try {
      const sent = await adapter.sendText(
        msg.channelId,
        text,
        msg.threadId !== undefined ? { threadId: msg.threadId } : {},
      )
      if (!sent) return
      this.outboundLog.record({
        platform: sent.platform,
        messageId: sent.messageId,
        sessionId,
        at: Date.now(),
        ...(text.trim().length > 0 ? { textPrefix: text.trim().slice(0, OUTBOUND_TEXT_PREFIX_CHARS) } : {}),
      })
    } catch (err) {
      this.log.warn('failed to send media notice', {
        event: 'media_notice_send_failed',
        platform: msg.platform,
        channelId: msg.channelId,
        sessionId,
        error: err,
      })
    }
  }

  /**
   * The owner gate's fixed replies. The §1.3 five members keep their
   * signatures — copy rides an ADDITIVE getter on the deps; when the host
   * doesn't supply it, fall back to the shipped package declarations
   * (`PlatformType 'lark'` ↔ package id `'feishu'`) so the gateway always
   * speaks the words the connector page promised.
   */
  private messagingCopy(deps: ConnectorChannelDeps, platform: PlatformType): ConnectorMessagingCopy {
    const supplied = deps.getMessagingCopy?.(this.workspaceId, platform)
    if (supplied) return supplied
    const packageId = platform === 'lark' ? 'feishu' : platform
    const pkg = CONNECTOR_PACKAGES.find((candidate) => candidate.id === packageId)
    if (pkg?.components.messaging) return pkg.components.messaging.copy
    // Unreachable for the managed set ('lark'/'wechat' both carry a
    // messaging component); a defensive zh-Hans fallback keeps the gate
    // speaking even if a future platform joins without declared copy.
    return {
      strangerReply: '你好，我只服务我的主人。这条通道连不通其他会话。',
      claimAccepted: '认主成功，以后这里就是我们的对话。',
      targetUnavailable: '收到了，但现在暂时没法开工，稍后再试。',
      scopeInactive: '这个空间现在不是 Polo 正在看的空间，先在 Polo 里切过去再聊。',
    }
  }

  // -------------------------------------------------------------------------
  // Event handling (called by fan-out EventSink)
  // -------------------------------------------------------------------------

  onSessionEvent(channel: string, _target: PushTarget, ...args: any[]): void {
    if (channel !== RPC_CHANNELS.sessions.EVENT) return

    const event = args[0] as SessionEvent | undefined
    if (!event?.sessionId) return

    // If this session has a pending "accept & compact" that is now finishing
    // compaction, dispatch the approval now. Before the fan-out so the
    // renderer's own `info:compaction_complete` path doesn't race.
    if (
      event.type === 'info' &&
      (event as { statusType?: string }).statusType === 'compaction_complete'
    ) {
      void this.finishPendingCompactAccept(event.sessionId)
    }

    // Drop stale permission prompts for this session. The agent halts while
    // a permission is pending, so any non-permission_request event implies
    // the prior prompt was resolved (from the desktop, an MCP allow-list,
    // remember-window auto-approval, etc.). Without this sweep the inline
    // keyboard stays live in Telegram and users keep tapping stale buttons,
    // which is the visible side of #726.
    this.sweepStalePermissions(event)

    // R2 B2: user bindings + ephemeral delivery routes (parallel tasks).
    const targets = this.fanOutTargets(event)
    if (targets.length === 0) {
      // POO-666 U8 立证修复：complete 以零目标扇出且该会话尚未重派发过 → 延迟
      // UNBOUND_COMPLETE_RETRY_MS 原样重派发。真机实证（run1b）：front-desk
      // landing 的路由注册与回合完成竞态（landing 判定秒级超时回落时晚 ~9ms），
      // 回复静默蒸发且 ①A 引导句因 lastChatOrigins 同样未注册而静默——注意
      // 不能拿 sessionsInChatTurn 当门槛：它与路由**同时**注册，竞态窗口里恰恰
      // 是未武装的。桌面会话的零目标 complete 也会多走一次 1.5s 后的空扇出，
      // 终态与原路径一致（无害）；真竞态则路由已就位、回复正常投递。
      if (event.type === 'complete' && !this.unboundCompleteRetries.has(event.sessionId)) {
        this.unboundCompleteRetries.add(event.sessionId)
        this.log.info('zero-target complete — deferring re-dispatch for landing route', {
          event: 'unbound_complete_retry',
          sessionId: event.sessionId,
        })
        setTimeout(() => {
          // 旗标在重派发**之后**才清：派发体里零目标分支要看到它已用过，
          // 才会走引导/清理而不是再次推迟（否则无限循环）。
          this.onSessionEvent(RPC_CHANNELS.sessions.EVENT, {} as Parameters<MessagingGateway['onSessionEvent']>[1], event)
          this.unboundCompleteRetries.delete(event.sessionId)
        }, UNBOUND_COMPLETE_RETRY_MS)
        return
      }
      this.maybeSendUnboundGuidance(event)
      // P3-d (复审修复): the early return below SKIPS the complete-branch
      // cleanup — the in-chat-turn marker must still die WITH the turn's own
      // complete, whether or not the guidance fired. Left set, a later
      // zero-target complete of the same session would find the marker
      // armed and the stale guidance could fire again.
      if (event.type === 'complete') {
        this.sessionsInChatTurn.delete(event.sessionId)
      }
      return
    }

    for (const { binding, adapter } of targets) {
      if (!adapter.isConnected()) {
        this.log.warn('dropping session event — adapter not connected', {
          event: 'adapter_not_connected',
          sessionId: event.sessionId,
          platform: binding.platform,
          eventType: event.type,
        })
        continue
      }
      this.renderer.handle(event, binding, adapter).catch((err) => {
        this.log.error('renderer failed to emit event to chat', {
          event: 'renderer_failed',
          sessionId: event.sessionId,
          bindingId: binding.id,
          platform: binding.platform,
          channelId: binding.channelId,
          error: err,
        })
      }).then(() => {
        // POO-664 触发点 6: the feedback settles ONLY after the event was
        // delivered — 撤表情严格在回复发送之后 (FEED-01: the Typing mark
        // outlives the send, never the reverse). Runs after a renderer
        // failure too (the turn still settled somewhere — the marks must
        // not linger either way). A not-connected adapter skipped above
        // never settles here (its channel is down; the next inbound or the
        // adapter drop cleans up).
        this.feedback.onEventDelivered(adapter, binding, event)
      })
    }

    // R3 P1 (R4 收窄): track PAUSE settlements — 计划送审/凭证/登录交接 also
    // emit `complete` while the turn is NOT done; consuming the marker on the
    // resuming `complete` keeps the route alive until the REAL end. A PLAIN
    // tool permission prompt is NOT a pause (SessionManager does NOT emit a
    // pause-complete after it — the turn just continues), so marking it here
    // would leak the marker past the REAL final complete and silently pin
    // the route: the session's next DESKTOP replies would leak into the chat
    // (the reviewer's repro 3). Only credential_request / auth_request /
    // plan_submitted count.
    if (event.type === 'credential_request' || event.type === 'auth_request'
      || (event.type === 'plan_submitted' && event.review !== 'unattended')) {
      // POO-565 U5: an UNATTENDED plan submission does NOT pause the turn —
      // the model keeps working, so the route must not be pinned as paused.
      this.pausedTurnSessions.add(event.sessionId)
    }

    // R3 顺手: an INTERRUPTED (cancelled) turn is over — its route must not
    // linger and leak later DESKTOP replies of that session into the chat.
    if (event.type === 'interrupted') {
      this.clearDeliveryRoutesForSession(event.sessionId)
      this.sessionsInChatTurn.delete(event.sessionId)
      this.pausedTurnSessions.delete(event.sessionId)
    }

    // R2 B2 cleanup (R3 P1 refined): the turn SETTLED for real — routes
    // delivered their final reply and are gone. A PAUSED settlement keeps
    // them (the approval → resume → final answer must still arrive). The
    // user's BindingStore rows are untouched (bindings are not turn-scoped).
    if (event.type === 'complete') {
      // P1-2 (审查修复): the chat turn settled — the "in chat turn" marker
      // dies WITH the turn (after maybeSendUnboundGuidance's decision above,
      // which is exactly the ordering the guidance relies on).
      this.sessionsInChatTurn.delete(event.sessionId)
      if (this.pausedTurnSessions.has(event.sessionId)) {
        this.pausedTurnSessions.delete(event.sessionId)
        this.log.info('paused turn resumed — delivery routes kept', {
          event: 'delivery_routes_kept_paused_resume',
          sessionId: event.sessionId,
        })
      } else {
        this.clearDeliveryRoutesForSession(event.sessionId)
      }
    }
  }

  /**
   * Drop entries from `permissionMessages` whose requestId differs from the
   * event's current permission request (or all of them, for non-permission
   * events). For each dropped entry we also fire-and-forget a `clearButtons`
   * so Telegram won't deliver any further callbacks for the stale prompt.
   *
   * Same-requestId `permission_request` events are preserved so a re-render
   * (rare but possible when the renderer retries) doesn't blow away the
   * record we'd then need to re-create.
   */
  private sweepStalePermissions(event: SessionEvent): void {
    if (this.permissionMessages.size === 0) return

    const eventRequestId =
      event.type === 'permission_request'
        ? ((event.request as { requestId?: string } | undefined)?.requestId ?? null)
        : null

    for (const [requestId, record] of this.permissionMessages) {
      if (record.sessionId !== event.sessionId) continue
      if (requestId === eventRequestId) continue
      this.permissionMessages.delete(requestId)

      const adapter = this.adapters.get(record.platform)
      if (adapter?.clearButtons && adapter.isConnected()) {
        adapter.clearButtons(record.channelId, record.messageId).catch(() => {})
      }
      this.log.info('cleared stale permission prompt after agent moved on', {
        event: 'perm_prompt_cleared_stale',
        requestId,
        sessionId: record.sessionId,
        triggerEventType: event.type,
      })
    }
  }

  // -------------------------------------------------------------------------
  // Button handling
  // -------------------------------------------------------------------------

  private async handleButtonPress(platform: PlatformType, press: ButtonPress): Promise<void> {
    const adapter = this.adapters.get(platform)
    if (!adapter) return

    // Press metadata reused across all branches so responses post back into
    // the same topic (Telegram supergroup) the button was tapped from.
    const pressOpts = press.threadId !== undefined ? { threadId: press.threadId } : {}

    // Access gate. Inline buttons in supergroup topics are visible to
    // every member of the chat, so without this gate any non-owner could
    // tap `bind:`/`perm:`/`plan:` and bypass the text-side filter. The
    // text path is locked but callbacks would not be — that's exactly
    // the "looks locked but isn't" UX the access control is meant to
    // prevent.
    const allowed = await this.gateButtonPress(adapter, press)
    if (!allowed) return

    if (press.buttonId.startsWith('bind:')) {
      const sessionId = press.buttonId.slice('bind:'.length)
      const session = await this.sessionManager.getSession(sessionId)
      if (!session) {
        await adapter.sendText(press.channelId, 'Session not found.', pressOpts)
        return
      }

      this.bindingStore.bind(
        this.workspaceId,
        session.id,
        platform,
        press.channelId,
        undefined,
        undefined,
        press.threadId,
      )

      await adapter.sendText(
        press.channelId,
        `Bound to "${session.name || session.id}"`,
        pressOpts,
      )
      return
    }

    if (press.buttonId.startsWith('perm:')) {
      if (platform === 'whatsapp') {
        this.log.warn('ignored chat-side permission interaction for WhatsApp', {
          event: 'whatsapp_permission_button_ignored',
          channelId: press.channelId,
          buttonId: press.buttonId,
        })
        await adapter.sendText(
          press.channelId,
          '⏸ Permission required. Approve it in the desktop app to continue.',
          pressOpts,
        )
        return
      }

      await this.handlePermissionButton(adapter, press)
      return
    }

    if (press.buttonId.startsWith('plan:')) {
      await this.handlePlanButton(platform, adapter, press)
      return
    }
  }

  /**
   * Handle an inline `perm:allow:<id>` / `perm:deny:<id>` press.
   *
   * Brought to parity with `handlePlanButton` (#726): claim the prompt via
   * `permissionMessages.delete()` before any visible action so a second tap
   * silently no-ops, clear the inline keyboard so Telegram won't even
   * deliver further callbacks for it, and only post the user-facing
   * `✅ Allowed / ❌ Denied` confirmation when `respondToPermission` reports
   * the response was actually delivered to a live agent.
   */
  private async handlePermissionButton(
    adapter: PlatformAdapter,
    press: ButtonPress,
  ): Promise<void> {
    const startedAt = Date.now()
    const pressOpts = press.threadId !== undefined ? { threadId: press.threadId } : {}

    const parts = press.buttonId.split(':')
    const action = parts[1]
    const requestId = parts[2]
    if (!requestId || (action !== 'allow' && action !== 'deny')) return

    // Idempotency claim: remove the entry up-front. A concurrent second tap
    // (or a race with the stale-prompt sweep in onSessionEvent) finds nothing
    // here and exits silently — no duplicate "✅ Allowed" message.
    const record = this.permissionMessages.get(requestId)
    if (!record) {
      this.log.info('perm press dropped: no live prompt for requestId', {
        event: 'perm_press_stale',
        requestId,
        channelId: press.channelId,
        senderId: press.senderId,
      })
      return
    }
    this.permissionMessages.delete(requestId)

    // Clear the inline keyboard before doing anything else so Telegram won't
    // deliver further callbacks for this prompt at all.
    if (adapter.clearButtons) {
      await adapter.clearButtons(record.channelId, record.messageId).catch(() => {})
    }

    const allowed = action === 'allow'
    const delivered = this.sessionManager.respondToPermission(
      record.sessionId,
      requestId,
      allowed,
      false,
    )

    this.log.info('perm response routed to session manager', {
      event: 'perm_response_routed',
      requestId,
      sessionId: record.sessionId,
      action,
      delivered,
      elapsedMs: Date.now() - startedAt,
    })

    if (!delivered) {
      // Session/agent gone or the prompt was already resolved by another
      // channel between our `permissionMessages.get()` and here. Don't post a
      // misleading "✅ Allowed" — the action did not take effect on this side.
      return
    }

    await adapter.sendText(press.channelId, allowed ? '✅ Allowed' : '❌ Denied', pressOpts)
  }

  private async handlePlanButton(
    platform: PlatformType,
    adapter: PlatformAdapter,
    press: ButtonPress,
  ): Promise<void> {
    const parts = press.buttonId.split(':')
    const action = parts[1]
    const token = parts[2]
    if (!token || (action !== 'accept' && action !== 'compact')) return

    const pressOpts = press.threadId !== undefined ? { threadId: press.threadId } : {}

    const entry = this.planTokens.resolve(token)
    if (!entry) {
      await adapter.sendText(
        press.channelId,
        '⚠️ This plan has expired. Retry from the desktop app.',
        pressOpts,
      )
      return
    }

    // Disable the buttons so the user can't tap twice. Non-fatal if it fails.
    const record = this.planMessages.get(token)
    if (record && adapter.clearButtons) {
      await adapter.clearButtons(record.channelId, record.messageId).catch(() => {})
    }

    this.planTokens.revoke(token)
    this.planMessages.delete(token)

    if (action === 'accept') {
      try {
        await this.sessionManager.acceptPlan(entry.sessionId, entry.planPath)
        await adapter.sendText(press.channelId, '✅ Plan accepted. Agent resuming.', pressOpts)
      } catch (err) {
        this.log.error('acceptPlan failed', {
          event: 'plan_accept_failed',
          sessionId: entry.sessionId,
          error: err,
        })
        await adapter.sendText(
          press.channelId,
          '❌ Couldn\'t accept the plan. Check the desktop app.',
          pressOpts,
        )
      }
      return
    }

    // action === 'compact': persist the "waiting for compaction" intent, send
    // /compact, and let onSessionEvent → finishPendingCompactAccept dispatch
    // the approval once compaction finishes.
    const binding = this.bindingStore.findByChannel(platform, press.channelId, press.threadId)
    if (!binding) return

    this.pendingCompactAccepts.set(entry.sessionId, {
      token,
      sessionId: entry.sessionId,
      bindingId: binding.id,
      platform,
      channelId: press.channelId,
      ...(press.threadId !== undefined ? { threadId: press.threadId } : {}),
      messageId: record?.messageId ?? '',
      planPath: entry.planPath,
      createdAt: Date.now(),
    })

    try {
      // POO-569 B2: the approved-plan marker lands BEFORE /compact (写入标记
      // 先于发消息) — the manual compaction injects nothing itself; the next
      // turn's reinjection reads this marker (D6, the messaging accept path).
      await this.sessionManager.setApprovedPlan(entry.sessionId, entry.planPath)
      await this.sessionManager.setPendingPlanExecution(entry.sessionId, entry.planPath)
      await this.sessionManager.sendMessage(entry.sessionId, '/compact')
      await adapter.sendText(
        press.channelId,
        '♻️ Compacting conversation, then executing the plan…',
        pressOpts,
      )
    } catch (err) {
      this.pendingCompactAccepts.delete(entry.sessionId)
      this.log.error('compact dispatch failed', {
        event: 'plan_compact_failed',
        sessionId: entry.sessionId,
        error: err,
      })
      await adapter.sendText(
        press.channelId,
        '❌ Couldn\'t start compaction. Check the desktop app.',
        pressOpts,
      )
    }
  }

  /**
   * Decide whether a button press may proceed. `bind:` is workspace-owner
   * only (matches the `/bind` text command); `perm:` and `plan:` are gated
   * by the binding's access policy (matches the routing-time check in
   * Router.route). Bot senders are silent-dropped before any other logic.
   *
   * Returns true to proceed, false on reject (caller must return early).
   * The reject path emits the friendly reply and records the sender in
   * the pending-senders store via the shared `executeRejection` helper.
   */
  private async gateButtonPress(
    adapter: PlatformAdapter,
    press: ButtonPress,
  ): Promise<boolean> {
    const senderShape: import('./access-control').RejectableSender = {
      platform: press.platform,
      channelId: press.channelId,
      ...(press.threadId !== undefined ? { threadId: press.threadId } : {}),
      senderId: press.senderId,
      ...(press.senderName ? { senderName: press.senderName } : {}),
      ...(press.senderUsername ? { senderUsername: press.senderUsername } : {}),
    }

    let verdict: import('./access-control').AccessDecision
    let extra: { bindingId?: string; sessionId?: string } = {}

    if (press.buttonId.startsWith('bind:')) {
      // `bind:` runs the same gate as the `/bind` text command — the
      // operator who emitted the keyboard is offering session-binding
      // privileges, but only owners may take them.
      verdict = evaluatePreBindingAccess({
        msg: this.synthesizeMsgForGate(press),
        workspaceConfig: this.accessDeps.getWorkspaceConfig(),
      })
    } else if (
      press.buttonId.startsWith('perm:') ||
      press.buttonId.startsWith('plan:')
    ) {
      // `perm:`/`plan:` are session-level approvals; the sender must have
      // routing access to the binding the button was attached to.
      const binding = this.bindingStore.findByChannel(
        press.platform,
        press.channelId,
        press.threadId,
      )
      if (!binding) {
        // No binding to evaluate against — fall through to the existing
        // "not bound" handling in the caller (which will silently no-op
        // for perm/plan since they require a binding lookup anyway).
        return true
      }
      extra = { bindingId: binding.id, sessionId: binding.sessionId }
      verdict = evaluateBindingAccess({
        msg: this.synthesizeMsgForGate(press),
        workspaceConfig: this.accessDeps.getWorkspaceConfig(),
        binding,
      })
    } else {
      // Unknown button prefix — let the caller handle it.
      return true
    }

    if (verdict.allow) return true

    await executeRejection(
      adapter,
      senderShape,
      verdict.reason,
      {
        recentRejectReplies: this.buttonRecentRejectReplies,
        pendingStore: this.pendingStore,
      },
      this.log,
      extra,
    )
    return false
  }

  /**
   * Build the minimum `IncomingMessage` shape the access evaluators read.
   * The evaluators only consult `platform`, `senderId`, `senderIsBot` —
   * everything else is dummy/empty for the button-press path.
   */
  private synthesizeMsgForGate(press: ButtonPress): IncomingMessage {
    return {
      platform: press.platform,
      channelId: press.channelId,
      ...(press.threadId !== undefined ? { threadId: press.threadId } : {}),
      messageId: press.messageId,
      senderId: press.senderId,
      ...(press.senderName ? { senderName: press.senderName } : {}),
      ...(press.senderUsername ? { senderUsername: press.senderUsername } : {}),
      ...(press.senderIsBot ? { senderIsBot: true } : {}),
      text: '',
      timestamp: Date.now(),
      raw: press,
    }
  }

  private async finishPendingCompactAccept(sessionId: string): Promise<void> {
    const entry = this.pendingCompactAccepts.get(sessionId)
    if (!entry) return
    this.pendingCompactAccepts.delete(sessionId)

    if (Date.now() - entry.createdAt > COMPACT_ACCEPT_TTL_MS) {
      this.log.warn('dropping stale compact-accept entry', {
        event: 'plan_compact_stale',
        sessionId,
      })
      return
    }

    const adapter = this.adapters.get(entry.platform)
    const opts = entry.threadId !== undefined ? { threadId: entry.threadId } : {}
    try {
      await this.sessionManager.acceptPlan(sessionId, entry.planPath)
      await this.sessionManager.clearPendingPlanExecution(sessionId)
      if (adapter?.isConnected()) {
        await adapter.sendText(entry.channelId, '✅ Plan executing after compaction.', opts)
      }
    } catch (err) {
      this.log.error('post-compaction acceptPlan failed', {
        event: 'plan_post_compact_accept_failed',
        sessionId,
        error: err,
      })
      if (adapter?.isConnected()) {
        await adapter.sendText(
          entry.channelId,
          '❌ Compaction finished but the plan couldn\'t execute. Check the desktop app.',
          opts,
        )
      }
    }
  }

  // -------------------------------------------------------------------------
  // Accessors
  // -------------------------------------------------------------------------

  getBindingStore(): BindingStore {
    return this.bindingStore
  }

  getPendingStore(): PendingSendersStore {
    return this.pendingStore
  }

  isStarted(): boolean {
    return this.started
  }
}
