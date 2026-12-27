/**
 * MessagingGateway — orchestrator for messaging platform adapters.
 *
 * Runs in-process alongside SessionManager. Wires adapters, router,
 * renderer, and binding store together. One instance per workspace.
 */

import type { ISessionManager } from '@polo-ai/server-core/handlers'
import type { PushTarget } from '@polo-ai/shared/protocol'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { CONNECTOR_PACKAGES } from '@polo-ai/shared/connectors'
import {
  evaluateBindingAccess,
  evaluatePreBindingAccess,
  executeRejection,
} from './access-control'
import { BindingStore } from './binding-store'
import { Router, resolveIncomingAttachments } from './router'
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
  MessagingConfig,
  MessagingLogger,
  PlatformOwner,
  ConnectorChannelDeps,
  ConnectorMessagingCopy,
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

  constructor(opts: GatewayOptions) {
    this.sessionManager = opts.sessionManager
    this.workspaceId = opts.workspaceId
    this.log = (opts.logger ?? consoleLogger).child({
      component: 'gateway',
      workspaceId: opts.workspaceId,
    })
    this.connectorChannel = opts.connectorChannel
    this.onInbound = opts.onInbound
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
      },
    )
    this.planTokens = new PlanTokenRegistry()
    this.renderer = new Renderer({
      planTokens: this.planTokens,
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
      recordOutbound: (binding, sent) => {
        this.outboundLog.record({
          platform: sent.platform,
          messageId: sent.messageId,
          sessionId: binding.sessionId,
          at: Date.now(),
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
    for (const adapter of this.adapters.values()) {
      this.wireAdapter(adapter)
    }
    this.log.info('gateway started', { event: 'gateway_started' })
  }

  async stop(): Promise<void> {
    if (!this.started) return
    this.started = false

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

    await this.routeOwnerMessage(adapter, msg, deps, copy)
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
  ): Promise<void> {
    const platform = adapter.platform
    const replyOpts = msg.threadId !== undefined ? { threadId: msg.threadId } : {}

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
          )
          this.log.info('quote-reply rebound channel to quoted session', {
            event: 'quote_reply_rebound',
            platform,
            channelId: msg.channelId,
            quotedSessionId: hit.sessionId,
            previousSessionId: existing?.sessionId,
          })
        }
        await this.sendToSession(adapter, msg, hit.sessionId)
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
        await this.sendToSession(adapter, msg, binding.sessionId)
        return
      }
    }

    // 3. Free text → the host's transitional session resolver (过渡落会话).
    const target = await deps.resolveUnboundTarget(this.workspaceId, platform, msg)
    if (!target) {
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
    )
    this.log.info('unbound owner message resolved to session (final_only)', {
      event: 'owner_unbound_resolved',
      platform,
      channelId: msg.channelId,
      sessionId: target,
    })
    await this.sendToSession(adapter, msg, target)
  }

  /** Send one inbound message's text/attachments into a session (router parity, no access re-check). */
  private async sendToSession(
    adapter: PlatformAdapter,
    msg: IncomingMessage,
    sessionId: string,
  ): Promise<void> {
    const fileAttachments = resolveIncomingAttachments(msg)
    this.log.info('routing managed-platform owner message to session', {
      event: 'message_routed_managed',
      platform: msg.platform,
      channelId: msg.channelId,
      sessionId,
      attachmentCount: fileAttachments?.length ?? 0,
    })
    try {
      await this.sessionManager.sendMessage(
        sessionId,
        msg.text,
        fileAttachments,
        undefined,
        { invocationSource: 'messaging' },
      )
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Unknown error'
      this.log.error('failed to route managed-platform message', {
        event: 'message_route_managed_failed',
        platform: msg.platform,
        channelId: msg.channelId,
        sessionId,
        error: err,
      })
      await adapter.sendText(
        msg.channelId,
        `Failed to send message to session: ${errorMsg}`,
        { threadId: msg.threadId },
      )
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

    const bindings = this.bindingStore.findBySession(event.sessionId)
    if (bindings.length === 0) return

    for (const binding of bindings) {
      const adapter = this.adapters.get(binding.platform)
      if (!adapter || !adapter.isConnected()) {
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
      })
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
