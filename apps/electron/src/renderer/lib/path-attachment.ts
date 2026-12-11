/**
 * POO-330 (D1-2) — renderer-side helpers for the path-based attachment flow.
 *
 * The composer's gate (FreeFormInput) decides BEFORE any read: when a dropped
 * / picked file has a real OS path, the workspace is NOT remote, and
 * `file:describeAttachment` answers `status:'file'` + `allowed`, the
 * attachment is staged BY POSITION — metadata only, the bytes never cross to
 * the renderer. Every other case (paste, web-drag, out-of-scope or sensitive
 * paths, describe failure, remote workspace) stages through the unchanged
 * base64 flow.
 *
 * The send fork (App / lib/attachment-send) re-recognizes these attachments
 * with {@link isPathFlowAttachment} and hands them to
 * `file:storeAttachmentByPath` instead of the old byte channel. A restored
 * Track P draft (lib/drafts.ts `attachmentFromPathRef`) has the exact same
 * shape — absolute path, no in-band content — so a restored draft closes the
 * A3 loop and rides the path flow at send time too.
 */

import { FOLDER_ATTACHMENT_MIME_TYPE, type DescribeAttachmentResult, type FileAttachment, type FolderStats } from '@polo-ai/shared/protocol'
import { isAbsolutePath } from './drafts'

type DescribedFile = Extract<DescribeAttachmentResult, { status: 'file' }>
export type DescribedDirectory = Extract<DescribeAttachmentResult, { status: 'directory' }>

/**
 * True when the attachment rides the path-based flow: a REAL local path and
 * NO in-band content. The composer only stages content-less attachments when
 * the describe gate allowed the path, and the A3 draft restore builds the
 * same shape, so "absolute path + no base64/text" is the single criterion —
 * no extra flag field, nothing new on the wire.
 */
export function isPathFlowAttachment(attachment: FileAttachment): boolean {
  return isAbsolutePath(attachment.path)
    && attachment.base64 === undefined
    && attachment.text === undefined
}

/**
 * Build the staged attachment from an allowed `file:describeAttachment`
 * result — path, name, size, type, mimeType and the image thumbnail ONLY.
 * `overrideName` (pasted-image-N naming) wins when the caller assigned one.
 */
export function pathFlowAttachmentFromDescribe(described: DescribedFile, overrideName?: string): FileAttachment {
  return {
    type: described.type,
    path: described.path,
    name: overrideName || described.name,
    mimeType: described.mimeType,
    size: described.size,
    ...(described.thumbnailBase64 !== undefined
      ? { thumbnailBase64: described.thumbnailBase64 }
      : {}),
  }
}

/**
 * POO-330 (D2): build the staged FOLDER attachment from an allowed directory
 * `file:describeAttachment` result — the folder is staged BY POSITION like any
 * path-flow attachment (absolute path, no base64/text), plus the bounded-walk
 * stats snapshot for the chip's「N 个文件 · X MB」line. The folder is never
 * copied: at send time the persisted entry's `storedPath` IS this location.
 */
export function folderFlowAttachmentFromDescribe(described: DescribedDirectory): FileAttachment {
  const folderStats: FolderStats = {
    fileCount: described.fileCount,
    totalBytes: described.totalBytes,
    truncated: described.truncated,
    statsIncluded: described.statsIncluded,
  }
  return {
    type: 'folder',
    path: described.path,
    name: described.name,
    mimeType: FOLDER_ATTACHMENT_MIME_TYPE,
    size: described.totalBytes,
    folderStats,
  }
}
