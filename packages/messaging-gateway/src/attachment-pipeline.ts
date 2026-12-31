/**
 * POO-552 (U5/D1) — the inbound chat media pipeline shared by BOTH gateway
 * routing paths: the legacy Router.route and the managed-platform
 * sendToSession (阶段二 front desk). Two halves, per Plan §5 U5:
 *
 *   materializeIncomingAttachments — per attachment with a `localPath`:
 *     ingest (ISessionManager.ingestInboundChatAttachment) into the
 *     session's durable store → FileAttachment (storedPath, no base64) for
 *     sendMessage arg 3 + StoredAttachment for arg 4. An ingest failure
 *     falls back to the LEGACY inline read (readFileAttachment, base64
 *     model face) plus one chat line (messagingMedia.ingestFailed); a host
 *     without the ingest seam runs the legacy path alone, byte-identical.
 *
 *   startBackgroundArchive — AFTER sendMessage resolved (易错清单 8: the
 *     archive never runs before the reply), enqueue one
 *     archiveSessionAttachment per stored attachment on a PER-SESSION
 *     serial queue (后台串行、失败不重试、永不阻塞回合) and send one chat
 *     line per outcome (archived / archivedRenamed / no_project /
 *     too_large / failed) through the caller's sendLine — the gateway
 *     binds that to the same outbound record the reply path uses
 *     (易错清单 11).
 *
 * Nothing here throws: a pipeline fault degrades to the legacy inline
 * behavior, an archive fault to its failure receipt.
 */

import { basename } from 'node:path'
import type { StoredAttachment } from '@polo-ai/core/types'
import type { FileAttachment } from '@polo-ai/shared/protocol'
import { formatBytes, readFileAttachment } from '@polo-ai/shared/utils'
import type { ISessionManager } from '@polo-ai/server-core/handlers'
import { attachmentCopy } from './attachment-copy'
import type { IncomingMessage, MessagingLogger } from './types'

/** One best-effort chat line (never throws — implementations swallow). */
export type AttachmentSendLine = (text: string) => Promise<void> | void

export interface MaterializedInboundAttachments {
  /** sendMessage arg 3 — undefined when nothing materialized (legacy shape). */
  fileAttachments?: FileAttachment[]
  /** sendMessage arg 4 — set only for ingest successes. */
  storedAttachments?: StoredAttachment[]
  /**
   * POO-665: the archive-queue subset of `storedAttachments` — quoted
   * attachments (`role === 'quote'`) ingest but NEVER re-archive (their
   * first arrival already archived them; a second pass would fire a
   * 同名改名 receipt). Undefined when it equals `storedAttachments`.
   */
  archiveStoredAttachments?: StoredAttachment[]
}

export interface MaterializeInboundInput {
  sessionManager: ISessionManager
  sessionId: string
  msg: IncomingMessage
  log: MessagingLogger
  /** Chat receipts (ingestFailed); omitted → silent (log-only) fallbacks. */
  sendLine?: AttachmentSendLine
}

/**
 * Turn an inbound message's downloaded attachments into the sendMessage
 * pair. Attachments without a `localPath` are skipped (unchanged legacy
 * rule); every per-attachment fault degrades to the legacy inline read.
 */
export async function materializeIncomingAttachments(
  input: MaterializeInboundInput,
): Promise<MaterializedInboundAttachments> {
  const entries = (input.msg.attachments ?? []).filter(
    (attachment) => typeof attachment.localPath === 'string' && attachment.localPath.length > 0,
  )
  if (entries.length === 0) return {}

  const fileAttachments: FileAttachment[] = []
  const storedAttachments: StoredAttachment[] = []
  // POO-665: parallel quote-role flags — a quoted attachment's stored row
  // lands in the session but stays OUT of the archive queue.
  const quoteRoles: boolean[] = []

  for (const entry of entries) {
    const localPath = entry.localPath as string
    const name = entry.fileName ?? basename(localPath)
    if (input.sessionManager.ingestInboundChatAttachment) {
      let ingested: Awaited<
        ReturnType<NonNullable<ISessionManager['ingestInboundChatAttachment']>>
      > | null = null
      try {
        ingested = await input.sessionManager.ingestInboundChatAttachment({
          sessionId: input.sessionId,
          localPath,
          name,
          ...(entry.mimeType !== undefined ? { mimeType: entry.mimeType } : {}),
          platform: input.msg.platform,
        })
      } catch (err) {
        // The SessionManager implementation never throws by contract; a
        // faulting host still gets the legacy fallback below.
        input.log.warn('inbound chat attachment ingest threw — falling back to inline', {
          event: 'inbound_attachment_ingest_threw',
          platform: input.msg.platform,
          sessionId: input.sessionId,
          name,
          error: err,
        })
      }
      if (ingested?.ok) {
        fileAttachments.push(ingested.fileAttachment)
        storedAttachments.push(ingested.storedAttachment)
        quoteRoles.push(entry.role === 'quote')
        continue
      }
      if (ingested && !ingested.ok) {
        input.log.warn('inbound chat attachment ingest failed — falling back to inline', {
          event: 'inbound_attachment_ingest_failed',
          platform: input.msg.platform,
          sessionId: input.sessionId,
          name,
          reason: ingested.reason,
        })
      }

      // Fallback + one chat line. A file the legacy read also cannot load
      // stays silently skipped (the adapter already reported the download
      // failure upstream — unchanged legacy discipline).
      const inline = readInlineAttachment(localPath, entry.fileName)
      if (inline) {
        fileAttachments.push(inline)
        await sendLineSafe(
          input.sendLine,
          attachmentCopy('messagingMedia.ingestFailed', { name }),
          input.log,
        )
      }
      continue
    }

    // Host without the ingest seam → legacy behavior byte-identical.
    const inline = readInlineAttachment(localPath, entry.fileName)
    if (inline) fileAttachments.push(inline)
  }

  return {
    ...(fileAttachments.length > 0 ? { fileAttachments } : {}),
    ...(storedAttachments.length > 0 ? { storedAttachments } : {}),
    ...(storedAttachments.length > 0 && quoteRoles.some((quote) => quote)
      ? { archiveStoredAttachments: storedAttachments.filter((_, index) => !quoteRoles[index]) }
      : {}),
  }
}

/** Legacy inline read with the adapter's display name preserved. */
function readInlineAttachment(localPath: string, fileName?: string): FileAttachment | null {
  const inline = readFileAttachment(localPath)
  if (!inline) return null
  if (fileName) inline.name = fileName
  return inline
}

async function sendLineSafe(
  sendLine: AttachmentSendLine | undefined,
  text: string,
  log: MessagingLogger,
): Promise<void> {
  if (!sendLine) return
  try {
    await sendLine(text)
  } catch (err) {
    log.warn('inbound attachment chat receipt failed to send', {
      event: 'inbound_attachment_receipt_failed',
      error: err,
    })
  }
}

// ---------------------------------------------------------------------------
// Background archive leg
// ---------------------------------------------------------------------------

/**
 * Per-session serial archive queue — one in-flight archive chain per
 * session (Plan §8: 后台串行、每会话一队列); entries are replaced as new
 * attachments arrive so the map holds at most one promise per session.
 */
const archiveQueues = new Map<string, Promise<void>>()

export interface BackgroundArchiveInput {
  sessionManager: ISessionManager
  sessionId: string
  platform: string
  storedAttachments: StoredAttachment[]
  log: MessagingLogger
  sendLine?: AttachmentSendLine
}

/**
 * Enqueue the archive leg for one message's ingest successes. Fire-and-
 * forget: callers MUST NOT await it (the reply must not wait — 易错清单 8).
 * The bytes archived are `originalPath ?? storedPath` (the unresized
 * original), read from the SESSION store — never from the adapter tmp file,
 * which the caller deletes on its own exit.
 */
export function startBackgroundArchive(input: BackgroundArchiveInput): void {
  if (input.storedAttachments.length === 0) return
  if (!input.sessionManager.archiveSessionAttachment) return
  const previous = archiveQueues.get(input.sessionId) ?? Promise.resolve()
  const next = previous
    .then(() => runArchiveTasks(input))
    .catch((err) => {
      // runArchiveTasks never rejects; this guard only pins the invariant.
      input.log.warn('inbound attachment archive queue fault', {
        event: 'inbound_archive_queue_fault',
        sessionId: input.sessionId,
        error: err,
      })
    })
  archiveQueues.set(input.sessionId, next)
}

/** Run every queued archive for one message, one receipt line per outcome. */
async function runArchiveTasks(input: BackgroundArchiveInput): Promise<void> {
  const archive = input.sessionManager.archiveSessionAttachment
  if (!archive) return
  for (const stored of input.storedAttachments) {
    const result = await archive
      .call(input.sessionManager, {
        sessionId: input.sessionId,
        storedPath: stored.originalPath ?? stored.storedPath,
        name: stored.name,
        platform: input.platform,
      })
      .catch((err) => {
        input.log.warn('inbound attachment archive call threw', {
          event: 'inbound_archive_threw',
          sessionId: input.sessionId,
          name: stored.name,
          error: err,
        })
        return null
      })
    const line = archiveReceiptLine(result, stored.name)
    input.log.info('inbound attachment archive outcome', {
      event: 'inbound_archive_outcome',
      sessionId: input.sessionId,
      name: stored.name,
      outcome: result ?? 'thrown',
    })
    await sendLineSafe(input.sendLine, line, input.log)
  }
}

/** The user-visible one-liner for one archive outcome (Plan 附录 B). */
function archiveReceiptLine(
  result:
    | Awaited<ReturnType<NonNullable<ISessionManager['archiveSessionAttachment']>>>
    | null,
  name: string,
): string {
  if (!result) return attachmentCopy('messagingMedia.archiveFailed', { name })
  if (result.status === 'archived') {
    // Same-name collision → the store renamed (自动改名裁决); the receipt
    // names the FINAL library name so the user can find it.
    if (result.name !== name) {
      return attachmentCopy('messagingMedia.archivedRenamed', {
        project: result.projectName ?? '',
        newName: result.name,
      })
    }
    return attachmentCopy('messagingMedia.archived', {
      project: result.projectName ?? '',
      name,
    })
  }
  if (result.status === 'skipped') {
    if (result.reason === 'no_project') {
      return attachmentCopy('messagingMedia.archiveSkippedNoProject', { name })
    }
    if (result.reason === 'too_large') {
      return attachmentCopy('messagingMedia.archiveSkippedTooLarge', {
        name,
        limit: result.maxBytes !== undefined ? formatBytes(result.maxBytes) : '?',
      })
    }
  }
  return attachmentCopy('messagingMedia.archiveFailed', { name })
}
