/**
 * OutboundLog — bounded, best-effort outbound message archive per workspace
 * (POO-513 U4, the 引用续聊 lookup side).
 *
 * Every chat-side send the renderer emits is recorded here, keyed per
 * platform, keeping the most recent 200 entries per platform in
 * `<workspace messaging dir>/outbound-messages.json` (the same directory the
 * BindingStore already uses — the workspace's messaging storage dir).
 *
 * Purpose: when the owner replies QUOTING one of the bot's messages, the
 * inbound `replyToMessageId` is looked up here to find which session that
 * outbound belonged to, so the reply routes to THAT conversation (FCHAT-07)
 * instead of whatever the channel is currently bound to.
 *
 * Best-effort by design: a failed read degrades to an empty log (quoting
 * falls back to the current binding), a failed write is swallowed with a
 * warning (quoting keeps working against the in-memory entries until
 * restart). Losing the file never blocks a send.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MessagingLogger, PlatformType } from './types'

const NOOP_LOGGER: MessagingLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => NOOP_LOGGER,
}

/** Per-platform retention cap (most recent entries kept). */
export const OUTBOUND_LOG_MAX_PER_PLATFORM = 200

/** One archived outbound message. */
export interface OutboundLogEntry {
  platform: PlatformType
  /** The platform-native message id the adapter reported for the send. */
  messageId: string
  /** The session the outbound belonged to (the reply routes here). */
  sessionId: string
  /** Unix-ms of the send. */
  at: number
  /**
   * POO-495/514 V1: the first characters of the sent text. Platforms whose
   * reply frames carry the QUOTED TEXT instead of a message id (WeCom) match
   * here by prefix: the quoted text starts with this prefix → same message.
   * Absent on every entry written before the field existed — those entries
   * are simply skipped by {@link OutboundLog.findByTextPrefix} (read-tolerant
   * compat, never matched).
   */
  textPrefix?: string
}

export class OutboundLog {
  private readonly filePath: string
  private readonly dirPath: string
  private readonly log: MessagingLogger
  /** Newest last, per platform, capped at 200. */
  private readonly entries = new Map<PlatformType, OutboundLogEntry[]>()

  constructor(messagingDir: string, logger: MessagingLogger = NOOP_LOGGER) {
    this.dirPath = messagingDir
    this.filePath = join(messagingDir, 'outbound-messages.json')
    this.log = logger.child({ component: 'outbound-log' })
    this.load()
  }

  /** Archive one outbound send (best-effort; never throws). */
  record(entry: OutboundLogEntry): void {
    if (!entry?.messageId || !entry.sessionId) return
    const list = this.entries.get(entry.platform) ?? []
    list.push({ ...entry, at: entry.at || Date.now() })
    if (list.length > OUTBOUND_LOG_MAX_PER_PLATFORM) {
      list.splice(0, list.length - OUTBOUND_LOG_MAX_PER_PLATFORM)
    }
    this.entries.set(entry.platform, list)
    this.save(entry.platform)
  }

  /**
   * Look up the session an outbound message belonged to (quote-reply
   * routing). Returns the most recent match, or null when unknown.
   */
  findByMessage(platform: PlatformType, messageId: string): OutboundLogEntry | null {
    if (!messageId) return null
    const list = this.entries.get(platform)
    if (!list) return null
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]!.messageId === messageId) return list[i]!
    }
    return null
  }

  /**
   * POO-495/514 V1: resolve a REPLY BY QUOTED TEXT (WeCom replies carry the
   * quoted message's text, not its id). Newest-first; the first entry whose
   * `textPrefix` is a non-empty prefix of `quotedText` wins. Entries without
   * a `textPrefix` (pre-field data) can never match — quoting against an old
   * log falls back to the current binding instead of a wrong hit.
   */
  findByTextPrefix(platform: PlatformType, quotedText: string): OutboundLogEntry | null {
    if (!quotedText) return null
    const list = this.entries.get(platform)
    if (!list) return null
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const prefix = list[i]!.textPrefix
      if (typeof prefix === 'string' && prefix.length > 0 && quotedText.startsWith(prefix)) {
        return list[i]!
      }
    }
    return null
  }

  /** Test/diagnostic accessor — the live list for one platform. */
  list(platform: PlatformType): OutboundLogEntry[] {
    return [...(this.entries.get(platform) ?? [])]
  }

  private load(): void {
    try {
      if (!existsSync(this.filePath)) return
      const raw = JSON.parse(readFileSync(this.filePath, 'utf-8')) as {
        platforms?: Record<string, OutboundLogEntry[]>
      }
      const platforms = raw?.platforms
      if (!platforms || typeof platforms !== 'object') return
      for (const [platform, list] of Object.entries(platforms)) {
        if (!Array.isArray(list)) continue
        const clean = list
          .filter((e) => e && typeof e.messageId === 'string' && typeof e.sessionId === 'string')
          .slice(-OUTBOUND_LOG_MAX_PER_PLATFORM)
        if (clean.length > 0) this.entries.set(platform as PlatformType, clean)
      }
    } catch (err) {
      // A corrupt file degrades to an empty log — quoting falls back to the
      // current binding; the next successful write replaces the file.
      this.log.warn('failed to load outbound log; starting empty', {
        event: 'outbound_log_load_failed',
        filePath: this.filePath,
        error: err,
      })
    }
  }

  private save(platform: PlatformType): void {
    try {
      if (!existsSync(this.dirPath)) {
        mkdirSync(this.dirPath, { recursive: true })
      }
      const payload: Record<string, OutboundLogEntry[]> = {}
      for (const [key, list] of this.entries) {
        payload[key] = list
      }
      writeFileSync(this.filePath, `${JSON.stringify({ platforms: payload }, null, 2)}\n`, 'utf-8')
    } catch (err) {
      // Never fail a send because its archive write failed.
      this.log.warn('failed to write outbound log', {
        event: 'outbound_log_write_failed',
        platform,
        filePath: this.filePath,
        error: err,
      })
    }
  }
}
