/**
 * POO-665 U1 — the INBOUND MERGE layer (合并在认主之后).
 *
 * Same channel + same sender messages arriving within a short window are
 * merged into ONE dispatch before any routing happens (POO-662 定案):
 *
 *   - ~1s silence window, RESET on every arrival (连发一条一条重置);
 *   - 「先图后字」 pairing: a batch that has an image/file but NO text yet
 *     waits ~10s for the caption (表情先贴、等到的话就是图的说明);
 *   - caps: 5 messages / 4000 chars — hit → flush immediately, the next
 *     message starts a fresh batch (防无限等);
 *   - commands NEVER merge (直通): slash commands, bare number replies,
 *     「重试」 (664's isChatRetryText, unconditionally) and host gestures —
 *     an exempt message first FLUSHES the pending batch, then dispatches
 *     itself as a single-message batch immediately;
 *   - the window keys on `platform|channelId|senderId|threadId` — 跨人不并
 *     (红线), and different threads/senders dispatch independently;
 *   - dispatches are DETACHED promises — batches never wait on each other
 *     (sendMessage runs a whole turn; serializing would stall the second
 *     message for minutes).
 *
 * Position: AFTER the owner gate (handleManagedInbound) — strangers and
 * claim codes never reach this layer (no waiting, no state). PAGE-03 首条
 * 标志 and 664's feedback `begin` stay on the RAW message, BEFORE push.
 *
 * Tests inject a manual {@link MergeScheduler} (bun test does not pump real
 * timers); production uses {@link defaultMergeScheduler}. `drain()` is the
 * TEST-side wait face — production `push()` resolves at admission and never
 * waits for a window.
 */

import { isChatRetryText } from './processing-feedback'
import type { IncomingMessage, MessagingLogger, PlatformType } from './types'

/** The silence window (约 1 秒真机手感，常量＋接缝可注入). */
export const MERGE_SILENCE_MS = 1_000
/** The 「先图后字」 pairing window. */
export const MERGE_IMAGE_PAIR_WAIT_MS = 10_000
/** Max messages in one batch. */
export const MERGE_MAX_MESSAGES = 5
/** Max accumulated text chars in one batch. */
export const MERGE_MAX_CHARS = 4_000
/** The enrichment stage's whole-batch media prepare budget (U2). */
export const MERGE_MEDIA_PREPARE_TIMEOUT_MS = 90_000

export interface MergeConfig {
  silenceMs: number
  imagePairWaitMs: number
  maxMessages: number
  maxChars: number
}

export const DEFAULT_MERGE_CONFIG: MergeConfig = {
  silenceMs: MERGE_SILENCE_MS,
  imagePairWaitMs: MERGE_IMAGE_PAIR_WAIT_MS,
  maxMessages: MERGE_MAX_MESSAGES,
  maxChars: MERGE_MAX_CHARS,
}

/** Injectable time source — tests drive a manual clock (防 bun 假时钟). */
export interface MergeScheduler {
  set(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
  now(): number
}

export const defaultMergeScheduler: MergeScheduler = {
  set(fn, ms) {
    const handle = setTimeout(fn, ms)
    // The app must never be held open by a merge window.
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  },
  clear(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
  now: () => Date.now(),
}

/**
 * The built-in merge-exempt predicate (命令不参与合并): slash commands
 * (same shape as gestures.isSlashCommand), bare number replies (same shape
 * as matchNumberReply — a pending ask's answer must never sit in a window),
 * and the chat retry word — UNCONDITIONALLY through 664's exported
 * {@link isChatRetryText} (七语重试词、去引号标点；a local regex would miss
 * quoted/English retry words and break the interception when both arrive in
 * the same second).
 */
export function isMergeExemptBuiltIn(text: string): boolean {
  const trimmed = text.trim()
  if (/^\s*\/\S+/.test(text)) return true
  if (/^[1-9]\s*[。.!！?？]?$/.test(trimmed)) return true
  if (isChatRetryText(text)) return true
  return false
}

/** Why a batch left the window (diag only). */
export type MergeFlushMode = 'silence' | 'pair' | 'limit' | 'single'

/** The pure batch composer: many raw messages → ONE dispatchable message. */
export function composeBatchMessage(messages: IncomingMessage[]): IncomingMessage {
  const last = messages[messages.length - 1]!
  const texts = messages
    .map((message) => message.text)
    .filter((text) => text.trim().length > 0)
  const attachments = messages.flatMap((message) => message.attachments ?? [])
  // The quote rides the LAST message that carried one (a later quote wins);
  // enrichment surfaces a message may already carry (adapter-rendered
  // forward line / notes) survive the compose the same way — the enrichment
  // stage runs on the COMPOSED object and would otherwise never see them.
  let replyToMessageId: string | undefined
  let quotedText: string | undefined
  let quoteLine: string | undefined
  let attachmentNotes: string[] | undefined
  for (const message of messages) {
    if (message.replyToMessageId !== undefined) replyToMessageId = message.replyToMessageId
    if (message.quotedText !== undefined) quotedText = message.quotedText
    if (message.quoteLine !== undefined) quoteLine = message.quoteLine
    if (message.attachmentNotes !== undefined) attachmentNotes = message.attachmentNotes
  }
  return {
    platform: last.platform,
    channelId: last.channelId,
    ...(last.chatType !== undefined ? { chatType: last.chatType } : {}),
    ...(last.threadId !== undefined ? { threadId: last.threadId } : {}),
    messageId: last.messageId,
    senderId: last.senderId,
    ...(last.senderName !== undefined ? { senderName: last.senderName } : {}),
    ...(last.senderUsername !== undefined ? { senderUsername: last.senderUsername } : {}),
    ...(last.senderIsBot !== undefined ? { senderIsBot: last.senderIsBot } : {}),
    text: texts.join('\n'),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
    ...(quotedText !== undefined ? { quotedText } : {}),
    ...(quoteLine !== undefined ? { quoteLine } : {}),
    ...(attachmentNotes !== undefined ? { attachmentNotes } : {}),
    timestamp: last.timestamp,
    raw: last.raw,
    merged: {
      batchId: last.messageId,
      messageIds: messages.map((message) => message.messageId),
    },
  }
}

/** Whether the batch arms the 「先图后字」 window: has a REAL image/file
 * (not an unsupported stub) and no text yet. */
function armsPairWindow(messages: IncomingMessage[]): boolean {
  const hasText = messages.some((message) => message.text.trim().length > 0)
  if (hasText) return false
  return messages.some((message) =>
    (message.attachments ?? []).some(
      (attachment) => (attachment.type === 'photo' || attachment.type === 'document') && attachment.error === undefined,
    ))
}

interface PendingBatch {
  messages: IncomingMessage[]
  handle: unknown
  /** The wait the CURRENT timer was armed with (diag). */
  mode: MergeFlushMode
}

export interface InboundMergeLayerDeps {
  scheduler?: MergeScheduler
  config?: Partial<MergeConfig>
  /** Host extra exempt predicate (gestures) — OR-ed with the built-in set. */
  isMergeExempt?: (text: string) => boolean
  log: MessagingLogger
  dispatch: (msg: IncomingMessage) => Promise<void>
}

export class InboundMergeLayer {
  private readonly scheduler: MergeScheduler
  private readonly config: MergeConfig
  private readonly isMergeExempt: (text: string) => boolean
  private readonly log: MessagingLogger
  private readonly dispatch: (msg: IncomingMessage) => Promise<void>
  /** platform|channelId|senderId|threadId → the open window. */
  private readonly batches = new Map<string, PendingBatch>()
  /** Detached dispatches in flight (drain waits on these too). */
  private inFlight = 0
  private readonly drainWaiters: Array<() => void> = []

  constructor(deps: InboundMergeLayerDeps) {
    this.scheduler = deps.scheduler ?? defaultMergeScheduler
    this.config = { ...DEFAULT_MERGE_CONFIG, ...deps.config }
    this.isMergeExempt = (text) => isMergeExemptBuiltIn(text) || (deps.isMergeExempt?.(text) ?? false)
    this.log = deps.log
    this.dispatch = deps.dispatch
  }

  /** The live window keys (tests / diagnostics). */
  pendingKeys(): string[] {
    return [...this.batches.keys()]
  }

  /**
   * Admit one accepted owner message. Resolves AT ADMISSION — the window
   * (if any) is the merge layer's business; the gateway's inbound chain
   * never waits on it (生产路径不等待). Use {@link drain} in tests.
   */
  push(msg: IncomingMessage): Promise<void> {
    const key = this.batchKey(msg)
    if (this.isMergeExempt(msg.text)) {
      // Commands escape: flush whatever this sender had pending (their
      // sentence is a command's context now), then dispatch immediately.
      this.flushKey(key)
      this.dispatchDetached(composeBatchMessage([msg]), 'single')
      return Promise.resolve()
    }
    const existing = this.batches.get(key)
    const messages = existing ? [...existing.messages, msg] : [msg]
    const chars = messages.reduce((total, message) => total + message.text.length, 0)
    if (messages.length >= this.config.maxMessages || chars >= this.config.maxChars) {
      // Caps hit → flush NOW; the next message starts a fresh batch.
      if (existing) this.clearTimer(existing)
      this.dispatchBatch(key, messages, 'limit')
      return Promise.resolve()
    }
    const mode: MergeFlushMode = armsPairWindow(messages) ? 'pair' : 'silence'
    const waitMs = mode === 'pair' ? this.config.imagePairWaitMs : this.config.silenceMs
    if (existing) this.clearTimer(existing)
    const batch: PendingBatch = {
      messages,
      mode,
      handle: this.scheduler.set(() => {
        // The window closed — flush whatever is in the batch NOW (the map
        // entry is deleted by the flush itself).
        this.dispatchBatch(key, [...batch.messages], mode)
      }, waitMs),
    }
    this.batches.set(key, batch)
    return Promise.resolve()
  }

  /**
   * TEST-side wait face: resolves when no window is pending AND no dispatch
   * is in flight. Production never calls this (push resolves at admission).
   */
  async drain(): Promise<void> {
    while (this.batches.size > 0 || this.inFlight > 0) {
      await new Promise<void>((resolve) => {
        this.drainWaiters.push(resolve)
      })
    }
  }

  /** App shutdown / adapter drop: abandon every open window (no dispatch). */
  abandonAll(): void {
    for (const batch of this.batches.values()) this.clearTimer(batch)
    this.batches.clear()
  }

  // -- internals ------------------------------------------------------------

  private batchKey(msg: IncomingMessage): string {
    return `${msg.platform}|${msg.channelId}|${msg.senderId}|${msg.threadId ?? ''}`
  }

  private clearTimer(batch: PendingBatch): void {
    if (batch.handle !== undefined) this.scheduler.clear(batch.handle)
    batch.handle = undefined
  }

  /** Flush one key's pending batch (its own recorded wait mode) now. */
  private flushKey(key: string): void {
    const existing = this.batches.get(key)
    if (!existing) return
    this.clearTimer(existing)
    this.batches.delete(key)
    this.dispatchDetached(composeBatchMessage(existing.messages), existing.mode)
  }

  /** Move a message set out of the map and dispatch it as one batch. */
  private dispatchBatch(key: string, messages: IncomingMessage[], mode: MergeFlushMode): void {
    this.batches.delete(key)
    this.dispatchDetached(composeBatchMessage(messages), mode)
  }

  /**
   * DETACHED dispatch — batches never serialize behind each other (one
   * sendMessage = one whole turn). Failures are logged, never thrown into
   * the admission path.
   */
  private dispatchDetached(msg: IncomingMessage, mode: MergeFlushMode): void {
    this.inFlight += 1
    try {
      this.depsDispatch(msg, mode)
    } catch (err) {
      this.inFlight -= 1
      this.notifyDrain()
      this.log.warn('inbound merge dispatch failed synchronously', {
        event: 'merge_dispatch_failed',
        platform: msg.platform,
        channelId: msg.channelId,
        error: err,
      })
    }
  }

  private depsDispatch(msg: IncomingMessage, mode: MergeFlushMode): void {
    void this.dispatch(msg)
      .catch((err) => {
        this.log.warn('inbound merge dispatch failed', {
          event: 'merge_dispatch_failed',
          platform: msg.platform,
          channelId: msg.channelId,
          messageId: msg.messageId,
          error: err,
        })
      })
      .finally(() => {
        try {
          this.log.info('inbound merge batch dispatched', {
            event: 'messaging_inbound_merged',
            platform: msg.platform as PlatformType,
            count: msg.merged?.messageIds.length ?? 1,
            mode,
          })
        } catch {
          // Diagnostics are best-effort.
        }
        this.inFlight -= 1
        this.notifyDrain()
      })
  }

  private notifyDrain(): void {
    if (this.batches.size > 0 || this.inFlight > 0) return
    const waiters = [...this.drainWaiters]
    this.drainWaiters.length = 0
    for (const resolve of waiters) resolve()
  }
}
