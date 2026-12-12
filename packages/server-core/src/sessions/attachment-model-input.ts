/**
 * POO-330 (D1-4) — model-input hydration for path-flow attachments.
 *
 * Attachments that rode the path-based flow carry `storedPath` (their copy in
 * the session attachment dir) instead of `base64`: the bytes never crossed to
 * the renderer. The server reads them back here, at the ONE point every model
 * turn passes (direct sends, queued replays and auth retries all run through
 * SessionManager.sendMessage after the model-input filter).
 *
 * Guards:
 * - ONLY image and PDF attachments are hydrated (the types the model consumes
 *   as bytes); text/office attachments already carry their `text`/markdown.
 * - `storedPath` MUST resolve INSIDE the session attachment dir — anything
 *   else is skipped (the attachment keeps riding by path only).
 * - PDFs above {@link INLINE_PDF_LIMIT.maxBytes} are NOT inlined; the model
   gets the location only.
 * - Read failures (file vanished) skip the attachment instead of failing the
 *   turn.
 */

import { readFile, stat } from 'fs/promises'
import { isAbsolute, relative, resolve, sep } from 'path'
import type { FileAttachment } from '@polo-ai/shared/protocol'

/**
 * POO-330 (D1-4): the largest PDF that is read into the model input. Mutable
 * bundle so unit tests can shrink it; production always runs 20 MB.
 */
export const INLINE_PDF_LIMIT = {
  maxBytes: 20 * 1024 * 1024,
}

/**
 * Fill in `base64` for path-flow attachments (image/PDF with `storedPath` and
 * no in-band content) from copies INSIDE `attachmentsDir`. Returns the same
 * array object when there is nothing to hydrate; otherwise a new array whose
 * hydrated entries are shallow copies.
 */
export async function hydrateStoredPathAttachmentBytes(
  attachments: FileAttachment[] | undefined,
  attachmentsDir: string,
): Promise<FileAttachment[] | undefined> {
  if (!attachments?.length || !attachmentsDir) return attachments
  const dirRoot = resolve(attachmentsDir)
  if (!attachments.some(attachment => isHydratable(attachment, dirRoot))) return attachments
  return Promise.all(attachments.map(attachment => hydrateOne(attachment, dirRoot)))
}

function isHydratable(attachment: FileAttachment, dirRoot: string): boolean {
  if (attachment.base64 !== undefined || attachment.text !== undefined) return false
  if (attachment.type !== 'image' && attachment.type !== 'pdf') return false
  return isInsideDir(attachment.storedPath, dirRoot)
}

function isInsideDir(storedPath: string | undefined, dirRoot: string): boolean {
  if (!storedPath) return false
  const candidate = resolve(storedPath)
  const fromDir = relative(dirRoot, candidate)
  return fromDir !== ''
    && fromDir !== '..'
    && !fromDir.startsWith(`..${sep}`)
    && !isAbsolute(fromDir)
}

async function hydrateOne(attachment: FileAttachment, dirRoot: string): Promise<FileAttachment> {
  if (!isHydratable(attachment, dirRoot)) return attachment
  const storedPath = resolve(attachment.storedPath!)

  if (attachment.type === 'pdf') {
    // Oversized PDFs ride by location only — never inlined.
    const info = await stat(storedPath).catch(() => null)
    if (!info || !info.isFile() || info.size > INLINE_PDF_LIMIT.maxBytes) return attachment
  }

  const bytes = await readFile(storedPath).catch(() => null)
  if (!bytes) return attachment
  return { ...attachment, base64: bytes.toString('base64') }
}
