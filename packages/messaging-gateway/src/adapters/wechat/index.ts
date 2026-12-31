/**
 * WeChatAdapter — out-of-process adapter that spawns the
 * `@polo-ai/messaging-wechat-worker` subprocess (the OFFICIAL WeChat
 * ClawBot/iLink channel, gateway ilinkai.weixin.qq.com).
 *
 * The subprocess model mirrors WhatsAppAdapter:
 *   (a) a worker crash can't take down the Electron main process,
 *   (b) the long-poll HTTP loops and the NDJSON protocol stay off the
 *       main process's event loop,
 *   (c) session state (bot token, cursor, reply contexts) is isolated.
 *
 * The worker contract is defined in @polo-ai/messaging-wechat-worker.
 * This adapter owns the process lifecycle + translates events to the
 * PlatformAdapter interface. Capabilities mirror WhatsApp: no message
 * editing, no inline buttons; media send is not implemented in this build
 * (the channel's media rides an encrypted CDN — see the research notes).
 *
 * Official channel disclaimer: pairing is a QR scan in the user's WeChat
 * app (they tap "连接" to accept the ClawBot terms). The channel carries
 * ONLY the user↔bot conversation; there is no API for the user's other
 * chats, Moments or contacts — and this adapter must never imply one.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import {
  encodeMessage,
  parseFrames,
  type WechatCredentials,
  type WechatWorkerCommand,
  type WechatWorkerEvent,
} from '@polo-ai/messaging-wechat-worker'
import type { ProcessingFeedbackChannel } from '../../processing-feedback'
import type {
  PlatformAdapter,
  PlatformConfig,
  AdapterCapabilities,
  IncomingMessage,
  SendOptions,
  SentMessage,
  InlineButton,
  ButtonPress,
  MessagingLogger,
} from '../../types'

const NOOP_LOGGER: MessagingLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => NOOP_LOGGER,
}

/**
 * Hard ceiling for `sendText` awaits. If the worker wedges between command
 * dispatch and `send_result` we surface a real error instead of hanging
 * the renderer's `text_complete` path. Tests pass a much smaller value via
 * `WeChatConfig.sendTimeoutMs`.
 */
const DEFAULT_SEND_TIMEOUT_MS = 30_000

/**
 * POO-664 U4: the「正在输入」refresh cadence. The typing state decays on the
 * channel side, so an in-flight turn keeps re-sending `send_typing` every
 * 6s until the feedback coordinator settles the turn (finish clears the
 * loop). The 1s-interval probe that calibrated this lives in the card's
 * 开工前实测 — 6s stays well under the observed throttle.
 */
const TYPING_REFRESH_INTERVAL_MS = 6_000

type PendingEntry = {
  resolve: (r: { ok: boolean; messageId?: string; error?: string }) => void
  timer: ReturnType<typeof setTimeout>
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface WeChatConfig extends PlatformConfig {
  /** Saved pairing credentials — resume long-poll directly when present. */
  credentials?: WechatCredentials
  /** ClawBot API base override (tests point this at a fake server). */
  baseUrl?: string
  /** Directory the worker persists its getupdates cursor into. */
  authStateDir?: string
  /** Absolute path to the worker entry script. Required. */
  workerEntry: string
  /** Node binary path. Defaults to process.execPath. */
  nodeBin?: string
  /**
   * Override the default per-send timeout (30s). Used by tests; not
   * exposed through the registry or UI.
   */
  sendTimeoutMs?: number
  /**
   * POO-664 U4: override the typing refresh cadence (6000ms). Tests shrink
   * it; not exposed through the registry or UI.
   */
  typingIntervalMs?: number
}

// ---------------------------------------------------------------------------
// Event bus (adapter-level, surfaced via registry)
// ---------------------------------------------------------------------------

export type WeChatEvent =
  | { type: 'qr'; qrcodeUrl: string; qrcode: string }
  | { type: 'qr_status'; status: 'wait' | 'scaned' | 'confirmed' | 'expired' }
  | { type: 'connected'; credentials: WechatCredentials }
  | { type: 'disconnected'; retriable: boolean; reason?: string }
  | { type: 'unavailable'; reason: string; message: string }
  | { type: 'error'; message: string }
  /**
   * POO-664 U6 (POO-644 WR-01): the worker PROCESS died while the adapter
   * was not being destroyed — the registry's respawn ladder watches this
   * (never fired for an orderly destroy()). Fired BEFORE the follow-up
   * `{type:'error'}` so the trigger order is fixed. The registry may
   * synthesize this shape with `respawnExhausted` when the ladder gives up
   * (subscribers only — never broadcast to the UI).
   */
  | { type: 'worker_exited'; code: number | null; signal: string | null; respawnExhausted?: boolean }

type EventHandler = (event: WeChatEvent) => void

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export class WeChatAdapter implements PlatformAdapter {
  readonly platform = 'wechat' as const
  readonly capabilities: AdapterCapabilities = {
    messageEditing: false,
    inlineButtons: false,
    maxButtons: 0,
    maxMessageLength: 4096,
    markdown: 'whatsapp',
    webhookSupport: false,
  }

  private proc: ChildProcess | null = null
  private stdoutBuffer = ''
  private connected = false
  private started = false
  /**
   * POO-664 U6: true between destroy() entry and its completion — an orderly
   * shutdown (user disconnect / adapter replacement) must NEVER fire
   * `worker_exited` (the respawn ladder would fight the teardown, 易错 ⑤).
   */
  private stopping = false
  private log: MessagingLogger = NOOP_LOGGER
  private messageHandler: ((msg: IncomingMessage) => Promise<void>) | null = null
  private buttonHandler: ((press: ButtonPress) => Promise<void>) | null = null
  private eventHandlers = new Set<EventHandler>()
  private pending = new Map<string, PendingEntry>()
  private nextCmdId = 1
  private sendTimeoutMs = DEFAULT_SEND_TIMEOUT_MS
  private typingIntervalMs = TYPING_REFRESH_INTERVAL_MS
  /** POO-664 U4: the live typing loops, keyed by channelId (one per chat). */
  private readonly typingTimers = new Map<string, ReturnType<typeof setInterval>>()

  /**
   * POO-664 U4: the processing-feedback surface — 开始处理 = an immediate
   * `send_typing` plus a refresh loop (typing decays server-side); 终态 =
   * the loop cleared. Worker-side typing failures surface as `{type:'error'}`
   * events (worker.ts send_typing error path); the adapter stops ALL loops
   * on those (不再重试到回合结束 — the feedback coordinator's finish stays
   * the authoritative cleanup and is idempotent).
   */
  readonly processingFeedback: ProcessingFeedbackChannel = {
    start: async (targets) => {
      for (const target of targets) {
        if (!target.channelId) continue
        if (this.typingTimers.has(target.channelId)) continue // one loop per chat
        void this.sendTyping(target.channelId).catch(() => {})
        const timer = setInterval(() => {
          // A disconnected worker stays silent (no failed-send spam); the
          // loop itself is cleaned by finish / stopTypingLoops.
          if (!this.started || !this.connected) return
          void this.sendTyping(target.channelId).catch(() => {})
        }, this.typingIntervalMs)
        timer.unref?.()
        this.typingTimers.set(target.channelId, timer)
      }
    },
    finish: async (targets) => {
      for (const target of targets) this.stopTypingLoop(target.channelId)
    },
  }

  private stopTypingLoop(channelId: string): void {
    const timer = this.typingTimers.get(channelId)
    if (!timer) return
    clearInterval(timer)
    this.typingTimers.delete(channelId)
  }

  private stopTypingLoops(): void {
    for (const channelId of [...this.typingTimers.keys()]) this.stopTypingLoop(channelId)
  }

  async initialize(config: PlatformConfig): Promise<void> {
    const cfg = config as WeChatConfig
    if (!cfg.workerEntry) throw new Error('WeChat: workerEntry path is required')

    if (this.proc) {
      throw new Error('WeChat adapter already initialized')
    }

    this.log = (cfg.logger ?? NOOP_LOGGER).child({
      component: 'wechat-adapter',
      platform: 'wechat',
    })

    if (cfg.sendTimeoutMs !== undefined && cfg.sendTimeoutMs > 0) {
      this.sendTimeoutMs = cfg.sendTimeoutMs
    }
    if (cfg.typingIntervalMs !== undefined && cfg.typingIntervalMs > 0) {
      this.typingIntervalMs = cfg.typingIntervalMs
    }

    const nodeBin = cfg.nodeBin ?? process.execPath
    this.log.info('starting WeChat worker', {
      event: 'wechat_worker_starting',
      workerEntry: cfg.workerEntry,
      authStateDir: cfg.authStateDir,
      resume: Boolean(cfg.credentials),
      nodeBin,
    })

    this.proc = spawn(nodeBin, [cfg.workerEntry], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })

    this.proc.stdout?.setEncoding('utf8')
    this.proc.stdout?.on('data', (chunk: string) => {
      this.stdoutBuffer += chunk
      const { messages, rest } = parseFrames<WechatWorkerEvent>(this.stdoutBuffer)
      this.stdoutBuffer = rest
      for (const ev of messages) this.onWorkerEvent(ev)
    })

    this.proc.stderr?.on('data', (chunk: Buffer) => {
      const lines = chunk.toString('utf8').split('\n').filter(Boolean)
      for (const line of lines) {
        this.log.warn('WeChat worker stderr', {
          event: 'wechat_worker_stderr',
          line,
        })
      }
    })

    this.proc.on('exit', (code, signal) => {
      this.connected = false
      this.started = false
      this.proc = null
      this.drainPending(
        `worker exited with code ${code ?? 'null'}${signal ? ` (signal ${signal})` : ''}`,
      )
      this.log.warn('WeChat worker exited', {
        event: 'wechat_worker_exited',
        code,
        signal,
      })
      // POO-664 U6: the death is reported BEFORE the error event (fixed
      // trigger order — the registry's respawn ladder runs first and its
      // runtime lands 'disconnected', not 'error'). An orderly destroy()
      // never reports (易错 ⑤: a user disconnect must not trigger a respawn).
      if (!this.stopping) {
        this.fireEvent({ type: 'worker_exited', code, signal })
      }
      if (code !== 0) {
        this.fireEvent({
          type: 'error',
          message: `Worker exited with code ${code ?? 'null'}`,
        })
      }
    })

    const startCmd: WechatWorkerCommand = {
      type: 'start',
      ...(cfg.credentials ? { credentials: cfg.credentials } : {}),
      ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
      ...(cfg.authStateDir ? { authStateDir: cfg.authStateDir } : {}),
    }
    this.sendCommand(startCmd)
    this.started = true
  }

  async destroy(): Promise<void> {
    // POO-664 U6: flag FIRST — the SIGKILL timer below fires `exit`, which
    // must never read as a crash (worker_exited) while we are tearing down.
    this.stopping = true
    this.stopTypingLoops()
    if (!this.proc) return
    this.log.info('shutting down WeChat worker', { event: 'wechat_worker_shutdown' })
    try {
      this.sendCommand({ type: 'shutdown' })
    } catch (err) {
      this.log.warn('failed to send shutdown to WeChat worker', {
        event: 'wechat_worker_shutdown_signal_failed',
        error: err,
      })
    }
    const proc = this.proc
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL')
        } catch {
          // ignore
        }
        resolve()
      }, 2000)
      proc.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    // Defensive: `proc.on('exit')` normally drains first, but if the exit
    // event is delayed the promise above can resolve via the SIGKILL timer
    // before `exit` fires. Drain again so no caller is left hanging.
    this.drainPending('adapter destroyed')
    this.proc = null
    this.started = false
    this.connected = false
  }

  isConnected(): boolean {
    return this.connected
  }

  onMessage(handler: (msg: IncomingMessage) => Promise<void>): void {
    this.messageHandler = handler
  }

  onButtonPress(handler: (press: ButtonPress) => Promise<void>): void {
    this.buttonHandler = handler
  }

  /** Subscribe to adapter-level events (QR, status, connected, errors). */
  onEvent(handler: EventHandler): () => void {
    this.eventHandlers.add(handler)
    return () => this.eventHandlers.delete(handler)
  }

  async sendText(channelId: string, text: string, _opts?: SendOptions): Promise<SentMessage> {
    const id = String(this.nextCmdId++)
    const result = await this.sendWithResult({ id, type: 'send_text', channelId, text })
    if (!result.ok) throw new Error(result.error ?? 'Send failed')
    return {
      platform: 'wechat',
      channelId,
      messageId: result.messageId ?? id,
    }
  }

  async editMessage(
    _channelId: string,
    _messageId: string,
    _text: string,
    _opts?: SendOptions,
  ): Promise<void> {
    throw new Error('WeChat edit not supported in this adapter')
  }

  async sendButtons(
    channelId: string,
    text: string,
    buttons: InlineButton[],
    _opts?: SendOptions,
  ): Promise<SentMessage> {
    // No inline buttons on this channel — degrade to a numbered list, same
    // as the WhatsApp adapter.
    const numbered = buttons
      .map((b, i) => `${i + 1}. ${b.label}`)
      .join('\n')
    const combined = numbered ? `${text}\n\n${numbered}` : text
    return this.sendText(channelId, combined)
  }

  async sendTyping(channelId: string, _opts?: SendOptions): Promise<void> {
    // Best-effort — the worker logs failures as non-fatal errors and the
    // reply context may legitimately be missing (user never messaged yet).
    if (!this.started) return
    try {
      this.sendCommand({ type: 'send_typing', channelId })
    } catch (err) {
      this.log.warn('failed to send typing command to WeChat worker', {
        event: 'wechat_typing_command_failed',
        error: err,
      })
    }
  }

  async sendFile(
    _channelId: string,
    _file: Buffer,
    _filename: string,
    _caption?: string,
    _opts?: SendOptions,
  ): Promise<SentMessage> {
    // The channel's media rides novac2c CDN with AES-128-ECB envelopes —
    // out of scope for this build. Throw honestly instead of pretending.
    throw new Error('WeChat file send not supported in this adapter')
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private sendCommand(cmd: WechatWorkerCommand): void {
    if (!this.proc || !this.proc.stdin?.writable) {
      throw new Error('WeChat worker is not running')
    }
    this.proc.stdin.write(encodeMessage(cmd))
  }

  private sendWithResult(
    cmd: Extract<WechatWorkerCommand, { id: string }>,
  ): Promise<{ ok: boolean; messageId?: string; error?: string }> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        // `delete` returns false if `send_result` already arrived and cleared
        // the entry; in that race we've already resolved and must not redo it.
        if (this.pending.delete(cmd.id)) {
          this.log.warn('WeChat send timed out', {
            event: 'wechat_send_timeout',
            commandId: cmd.id,
            commandType: cmd.type,
            timeoutMs: this.sendTimeoutMs,
          })
          resolve({ ok: false, error: `send timed out after ${this.sendTimeoutMs}ms` })
        }
      }, this.sendTimeoutMs)
      this.pending.set(cmd.id, { resolve, timer })
      try {
        this.sendCommand(cmd)
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(cmd.id)
        this.log.error('failed to send command to WeChat worker', {
          event: 'wechat_worker_command_failed',
          commandType: cmd.type,
          error: err,
        })
        resolve({ ok: false, error: err instanceof Error ? err.message : String(err) })
      }
    })
  }

  /**
   * Resolve all pending sends with a failure. Called from `proc.on('exit')`
   * (worker crashed/quit) and from `destroy()` (orderly shutdown) so callers
   * never hang waiting for a worker that will never respond.
   */
  private drainPending(reason: string): void {
    if (this.pending.size === 0) return
    this.log.warn('draining pending WeChat sends', {
      event: 'wechat_pending_drain',
      count: this.pending.size,
      reason,
    })
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.resolve({ ok: false, error: reason })
    }
    this.pending.clear()
  }

  private fireEvent(event: WeChatEvent): void {
    for (const h of this.eventHandlers) {
      try {
        h(event)
      } catch {
        // isolate handler errors
      }
    }
  }

  private onWorkerEvent(ev: WechatWorkerEvent): void {
    switch (ev.type) {
      case 'ready':
        this.log.info('WeChat worker ready', {
          event: 'wechat_worker_ready',
          buildId: ev.buildId,
          gitSha: ev.gitSha,
        })
        return
      case 'qr':
        this.log.info('WeChat QR received', { event: 'wechat_qr_received' })
        this.fireEvent({ type: 'qr', qrcodeUrl: ev.qrcodeUrl, qrcode: ev.qrcode })
        return
      case 'qr_status':
        this.log.info('WeChat QR status', { event: 'wechat_qr_status', status: ev.status })
        this.fireEvent({ type: 'qr_status', status: ev.status })
        return
      case 'connected':
        this.connected = true
        this.log.info('WeChat connected', {
          event: 'wechat_connected',
          botId: ev.credentials.ilinkBotId,
        })
        this.fireEvent({ type: 'connected', credentials: ev.credentials })
        return
      case 'disconnected':
        this.connected = false
        this.log.warn('WeChat disconnected', {
          event: 'wechat_disconnected',
          retriable: ev.retriable,
          reason: ev.reason,
        })
        this.fireEvent({ type: 'disconnected', retriable: ev.retriable, reason: ev.reason })
        return
      case 'incoming':
        if (this.messageHandler) {
          const msg: IncomingMessage = {
            platform: 'wechat',
            channelId: ev.channelId,
            messageId: ev.messageId,
            senderId: ev.senderId,
            senderName: ev.senderName,
            text: ev.text,
            timestamp: ev.timestamp,
            // POO-513 U4 (FCHAT-07): the quoted message id, when the user
            // replied quoting one of the bot's messages — the gateway's
            // owner routing resolves it against the outbound log.
            ...(ev.refMessageId ? { replyToMessageId: ev.refMessageId } : {}),
            // POO-516 修复轮（P1-8）: the quoted message's text — the
            // gateway's quotedText prefix lookup (WeCom parity).
            ...(ev.refMessageText ? { quotedText: ev.refMessageText } : {}),
            raw: ev,
          }
          void this.messageHandler(msg)
        }
        return
      case 'send_result': {
        const entry = this.pending.get(ev.id)
        if (entry) {
          clearTimeout(entry.timer)
          this.pending.delete(ev.id)
          entry.resolve({ ok: ev.ok, messageId: ev.messageId, error: ev.error })
        }
        if (!ev.ok) {
          this.log.error('WeChat send failed', {
            event: 'wechat_send_failed',
            commandId: ev.id,
            error: ev.error,
          })
        }
        return
      }
      case 'error':
        this.log.error('WeChat worker reported error', {
          event: 'wechat_worker_error',
          error: ev.message,
        })
        // POO-664 U4: a worker-level failure (incl. send_typing failures) —
        // stop the typing loops instead of retrying until turn end.
        this.stopTypingLoops()
        this.fireEvent({ type: 'error', message: ev.message })
        return
      case 'unavailable':
        this.log.error('WeChat unavailable', {
          event: 'wechat_unavailable',
          reason: ev.reason,
          error: ev.message,
        })
        this.stopTypingLoops()
        this.fireEvent({ type: 'unavailable', reason: ev.reason, message: ev.message })
        return
    }
  }
}
