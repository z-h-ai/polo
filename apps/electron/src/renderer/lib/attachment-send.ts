/**
 * POO-330 (D1-2) — the send-time attachment store step, extracted verbatim
 * from App.handleSendMessage so the path-flow fork is testable in isolation.
 *
 * Two flows side by side, chosen per attachment by
 * {@link isPathFlowAttachment}:
 *   - Path flow (absolute OS path, no in-band content — composer describe
 *     gate or a restored Track P draft): `file:storeAttachmentByPath` with a
 *     caller-chosen `progressKey` (A4 storing chip), which stream-copies the
 *     file into the session attachment dir. NO base64 ever rides along.
 *   - Byte flow (paste, web-drag, long-text conversion — everything without
 *     a real path): the unchanged `file:storeAttachment` base64 channel.
 *
 * Failures of either flow surface through the same warning path the byte
 * flow always had (`failedAttachments`) — a failed path-flow attachment is
 * never silently dropped.
 */

import type { StoreAttachmentByPathInput } from '@polo-ai/shared/protocol'
import type { StoredAttachment } from '@polo-ai/core/types'
import type { FileAttachment } from '../../shared/types'
import { isPathFlowAttachment } from './path-attachment'
import type { StoringAttachmentProgress } from '../atoms/attachment-store'

export interface AttachmentStoreIo {
  storeAttachment: (sessionId: string, attachment: FileAttachment) => Promise<StoredAttachment>
  storeAttachmentByPath: (sessionId: string, input: StoreAttachmentByPathInput) => Promise<StoredAttachment>
  /** A4: register the transient storing chip (percent + thin bar) for one store. */
  beginStoreProgress: (entry: StoringAttachmentProgress) => void
  /** A4: remove the storing chip when the store settled (returned or rejected). */
  endStoreProgress: (progressKey: string) => void
}

export interface AttachmentStoreOutcome {
  storedAttachments: StoredAttachment[]
  successfulAttachments: FileAttachment[]
  failedAttachments: FileAttachment[]
}

let attachmentProgressKeySeq = 0

/** Caller-chosen key for `attachment_store_progress` events (A4). */
export function nextAttachmentProgressKey(): string {
  attachmentProgressKeySeq += 1
  return `attach-store-${Date.now().toString(36)}-${attachmentProgressKeySeq}`
}

/**
 * Store every staged attachment for a send. One failure never kills the
 * others (allSettled, as the byte flow always behaved); failures are listed
 * on the outcome so the caller's warning path stays in charge.
 */
export async function storeAttachmentsForSend(
  sessionId: string,
  attachments: FileAttachment[],
  io: AttachmentStoreIo,
): Promise<AttachmentStoreOutcome> {
  const storeResults = await Promise.allSettled(
    attachments.map(attachment => {
      if (isPathFlowAttachment(attachment)) {
        // Path flow: the position goes to the local channel, never the bytes.
        const progressKey = nextAttachmentProgressKey()
        io.beginStoreProgress({
          progressKey,
          name: attachment.name,
          type: attachment.type,
          mimeType: attachment.mimeType,
          copiedBytes: 0,
          totalBytes: attachment.size,
        })
        return io.storeAttachmentByPath(sessionId, {
          sourcePath: attachment.path,
          name: attachment.name,
          mimeType: attachment.mimeType,
          type: attachment.type,
          progressKey,
        }).finally(() => io.endStoreProgress(progressKey))
      }
      return io.storeAttachment(sessionId, attachment)
    }),
  )

  const storedAttachments: StoredAttachment[] = []
  const successfulAttachments: FileAttachment[] = []
  const failedAttachments: FileAttachment[] = []
  storeResults.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      storedAttachments.push(result.value)
      successfulAttachments.push(attachments[i])
    } else {
      console.warn(`Failed to store attachment "${attachments[i].name}":`, result.reason)
      failedAttachments.push(attachments[i])
    }
  })
  return { storedAttachments, successfulAttachments, failedAttachments }
}

/**
 * Model-facing attachments for a successful store batch — the Step-2 mapping
 * from App.handleSendMessage verbatim: `storedPath` (+ `markdownPath` for
 * Office) on every entry, and for byte-flow resized images the resized base64
 * replaces the original. Path-flow entries keep `base64` undefined — the
 * server hydrates those bytes from the session attachment dir
 * (attachment-model-input.ts) precisely because they never crossed here.
 */
export function buildModelAttachments(
  storedAttachments: StoredAttachment[],
  successfulAttachments: FileAttachment[],
): FileAttachment[] {
  return successfulAttachments.map((attachment, i) => {
    const stored = storedAttachments[i]
    if (!stored) {
      console.error(`Missing stored attachment at index ${i}`)
      return attachment // Fall back to original
    }
    // Include storedPath and markdownPath for all attachment types
    // Agent will use Read tool to access text/office files via these paths
    // If image was resized, use the resized base64 for Claude API
    return {
      ...attachment,
      storedPath: stored.storedPath,
      markdownPath: stored.markdownPath,
      // Use resized base64 if available (for images that exceeded size limits)
      base64: stored.resizedBase64 ?? attachment.base64,
    }
  })
}
