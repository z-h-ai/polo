/**
 * POO-665 U2 — the inbound batch ENRICHMENT stage (media + quote).
 *
 * Runs between the merge layer's dispatch and routeOwnerMessage:
 *
 *   1. MEDIA PREPARE — every attachment without a `localPath` (and without
 *      an `error`) goes through the host's {@link ConnectorInboundMediaPort}
 *      download. The WHOLE batch is capped at
 *      {@link MERGE_MEDIA_PREPARE_TIMEOUT_MS}; entries still running at the
 *      deadline are marked `prepare_timeout` (the user is told honestly; a
 *      late-landed file is deleted — never leaked, never referenced).
 *      No port → pass-through unchanged (the pipeline skips pathless
 *      attachments, exactly as before).
 *   2. QUOTE — a `replyToMessageId` (or a bare `quotedText`) fetches the
 *      quoted message's ORIGINAL content through the port (mget): text is
 *      truncated to {@link QUOTE_TEXT_MAX_CHARS}, its image/file attachments
 *      download with `role:'quote'` (ingest YES, re-archive NO) and are
 *      appended to the batch. 微信/企微's platform `quotedText` rides as-is.
 *      Unretrievable → the unavailable line (id-only fact stays on
 *      `replyToMessageId`).
 *   3. RENDER — `quoteLine` (the 七语 forward line, FIRST line of the
 *      landing text) and `attachmentNotes` (zh-Hans model-face notes for
 *      media the model cannot see — it must tell the user honestly).
 *
 * Never throws: every port failure degrades to a note/line, the message
 * always comes back routable.
 */

import { unlink } from 'node:fs/promises'
import { attachmentCopy } from './attachment-copy'
import { isInboundTmpCandidate } from './attachment-tmp'
import { MERGE_MEDIA_PREPARE_TIMEOUT_MS } from './inbound-merge'
import type {
  ConnectorInboundMediaPort,
  IncomingAttachment,
  IncomingMessage,
  MessagingLogger,
  QuotedOriginal,
} from './types'

/** The quoted original's text cap (前置一行只带摘要). */
export const QUOTE_TEXT_MAX_CHARS = 500

/**
 * The landing text composer — ONE shared shape for every path that turns an
 * enriched message into what the session receives:
 * `[quoteLine, text, ...attachmentNotes].filter(非空).join('\n')`.
 * The front desk (server-core) holds a same-semantics twin (dependency
 * direction forbids a runtime import); both are pinned to the same samples.
 */
export function composeLandingText(input: {
  text?: string
  quoteLine?: string
  attachmentNotes?: string[]
}): string {
  return [input.quoteLine, input.text, ...(input.attachmentNotes ?? [])]
    .filter((part) => typeof part === 'string' && part.trim().length > 0)
    .join('\n')
}

/** composeLandingText over an enriched message. */
export function landingTextOf(msg: IncomingMessage): string {
  return composeLandingText({
    ...(msg.quoteLine !== undefined ? { quoteLine: msg.quoteLine } : {}),
    text: msg.text,
    ...(msg.attachmentNotes !== undefined ? { attachmentNotes: msg.attachmentNotes } : {}),
  })
}

export interface EnrichInboundBatchDeps {
  mediaPort: ConnectorInboundMediaPort | null
  /** Overrides the default whole-batch media budget (tests shrink this). */
  prepareTimeoutMs?: number
  log: MessagingLogger
}

/** The user's media kind, in words, for the model-face note. */
function mediaKindNoun(attachment: IncomingAttachment): string {
  switch (attachment.type) {
    case 'photo':
      return '一张图片'
    case 'document':
      return `文件「${attachment.fileName ?? '未命名'}」`
    case 'voice':
    case 'audio':
      return '一段语音'
    case 'video':
      return '一段视频'
    case 'sticker':
      return '一个表情包'
    default:
      return '一种你看不了的消息'
  }
}

/** The model-face note for one failed/unsupported attachment (zh-Hans literal). */
function attachmentNote(attachment: IncomingAttachment): string | null {
  if (attachment.error === 'download_failed' || attachment.error === 'too_large' || attachment.error === 'prepare_timeout') {
    return `（用户发了${mediaKindNoun(attachment)}，但没能接收下来，你看不到——如实告诉用户）`
  }
  if (attachment.error === 'unsupported') {
    return `（用户发了${mediaKindNoun(attachment)}）`
  }
  return null
}

/** Best-effort delete of a late-landed download (timeout discard path). */
async function deleteLateFile(localPath: string | undefined): Promise<void> {
  if (!localPath || !isInboundTmpCandidate(localPath)) return
  await unlink(localPath).catch(() => {})
}

export async function enrichInboundBatch(
  msg: IncomingMessage,
  deps: EnrichInboundBatchDeps,
): Promise<IncomingMessage> {
  const port = deps.mediaPort
  if (!port) {
    // No media surface: a platform quotedText still renders the forward line
    // (微信/企微 path — no download possible).
    return enrichQuoteOnly(msg, null)
  }

  // -- 1. media prepare -----------------------------------------------------
  const attachments = msg.attachments ?? []
  const needDownload = attachments.filter(
    (attachment) => !attachment.localPath && !attachment.error,
  )
  const settled = new Map<IncomingAttachment, IncomingAttachment>()
  if (needDownload.length > 0) {
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const budget = deps.prepareTimeoutMs ?? MERGE_MEDIA_PREPARE_TIMEOUT_MS
    const inflight = needDownload.map(async (attachment) => {
      const result = await port.downloadAttachment({
        messageId: attachment.sourceMessageId ?? msg.messageId,
        attachment,
      })
      if (!timedOut) settled.set(attachment, result)
      else void deleteLateFile(result.localPath)
      return result
    })
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        reject(new Error('media prepare timeout'))
      }, budget)
      ;(timer as unknown as { unref?: () => void }).unref?.()
    })
    try {
      await Promise.race([Promise.all(inflight), timeout])
    } catch {
      // timedOut — the inflight promises keep running; late landings delete
      // themselves (never leak, never referenced).
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  const enrichedAttachments: IncomingAttachment[] = attachments.map((attachment) => {
    const result = settled.get(attachment)
    if (!result) {
      if (attachment.localPath || attachment.error) return attachment
      // Still in flight at the deadline → honestly timed out.
      return { ...attachment, error: 'prepare_timeout' }
    }
    return result
  })

  // -- 2. quote --------------------------------------------------------------
  let quote: QuotedOriginal | null = null
  let quoteUnavailable = false
  if (msg.replyToMessageId) {
    try {
      quote = (await port.fetchQuotedOriginal?.(msg.replyToMessageId)) ?? null
    } catch (err) {
      deps.log.warn('quoted original fetch failed', {
        event: 'connector_quote_unavailable',
        platform: msg.platform,
        error: err,
      })
      quote = null
    }
    if (!quote) quoteUnavailable = true
  }

  const quoteAttachments: IncomingAttachment[] = []
  if (quote?.attachments?.length) {
    for (const entry of quote.attachments) {
      const candidate: IncomingAttachment = {
        type: entry.type,
        fileId: entry.fileId,
        ...(entry.fileName !== undefined ? { fileName: entry.fileName } : {}),
        role: 'quote',
      }
      let downloaded = candidate
      try {
        downloaded = await port.downloadAttachment({ messageId: msg.replyToMessageId!, attachment: candidate })
      } catch {
        downloaded = { ...candidate, error: 'download_failed' }
      }
      quoteAttachments.push(downloaded)
    }
  }

  const working: IncomingMessage = {
    ...msg,
    ...(enrichedAttachments.length > 0 || quoteAttachments.length > 0
      ? { attachments: [...enrichedAttachments, ...quoteAttachments] }
      : {}),
  }
  return enrichQuoteOnly(working, { quote, quoteUnavailable })
}

interface QuoteOutcome {
  quote: QuotedOriginal | null
  quoteUnavailable: boolean
}

/** Stage 3: render quoteLine + attachmentNotes onto the message. */
function enrichQuoteOnly(msg: IncomingMessage, outcome: QuoteOutcome | null): IncomingMessage {
  const attachments = msg.attachments ?? []

  // Model-face notes: one per failed/unsupported attachment (the model must
  // tell the user honestly; the USER sentence is one-per-batch at route time).
  const notes: string[] = []
  for (const attachment of attachments) {
    const note = attachmentNote(attachment)
    if (note) notes.push(note)
  }

  // The forward line. With a port: fetched text wins, then its media shape,
  // then unavailable. Without a port: the platform's own quotedText. A
  // quoteLine already riding the message (adapter-rendered, or a re-entry)
  // is preserved when this pass computes nothing.
  let quoteLine: string | undefined
  if (outcome) {
    const text = outcome.quote?.text?.trim()
    if (text) {
      const clipped = text.length > QUOTE_TEXT_MAX_CHARS ? text.slice(0, QUOTE_TEXT_MAX_CHARS) : text
      quoteLine = attachmentCopy('messagingMedia.quoteLine', { text: clipped })
    } else {
      const quoteAtts = outcome.quote?.attachments ?? []
      const doc = quoteAtts.find((entry) => entry.type === 'document')
      if (doc) {
        quoteLine = attachmentCopy('messagingMedia.quoteLineFile', { name: doc.fileName ?? '未命名' })
      } else if (quoteAtts.some((entry) => entry.type === 'photo')) {
        quoteLine = attachmentCopy('messagingMedia.quoteLineImage')
      }
    }
    if (!quoteLine && (outcome.quoteUnavailable || msg.replyToMessageId)) {
      // The original could not be retrieved — say so; the id-only fact rides
      // replyToMessageId.
      quoteLine = attachmentCopy('messagingMedia.quoteLineUnavailable')
    }
  } else if (msg.quotedText && msg.quotedText.trim()) {
    const text = msg.quotedText.trim()
    const clipped = text.length > QUOTE_TEXT_MAX_CHARS ? text.slice(0, QUOTE_TEXT_MAX_CHARS) : text
    quoteLine = attachmentCopy('messagingMedia.quoteLine', { text: clipped })
  }
  if (!quoteLine && msg.quoteLine) quoteLine = msg.quoteLine

  return {
    ...msg,
    ...(quoteLine !== undefined ? { quoteLine } : {}),
    ...(notes.length > 0 ? { attachmentNotes: notes } : {}),
  }
}
