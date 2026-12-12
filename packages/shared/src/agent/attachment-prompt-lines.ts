/**
 * POO-330 (D2) — the per-attachment location block for the model input.
 *
 * File attachments tell the model where the session-dir COPY lives
 * (`[Attached file: …]` / `[Stored at: …]`). Folder attachments tell the model
 * where the folder IS: they are never copied, so the two lines use a distinct
 * verb pair — `[Attached folder: <name>]` / `[Located at: <path>]` — and never
 * carry a markdown line (a folder has none).
 *
 * Used by ALL message-assembly sites (pi-agent chat loop, claude-agent
 * buildTextPrompt and buildSDKUserMessage) so the wording cannot drift between
 * backends.
 */

import type { FileAttachment } from '../utils/files.ts'

/**
 * The location lines for ONE attachment in the model input.
 *
 * - Folder attachment → exactly `[Attached folder: <name>]\n[Located at: <loc>]`
 *   (loc = `storedPath` — for folders that IS the position — falling back to
 *   `path` for defensive symmetry with the pi image branch).
 * - Any other attachment with a `storedPath` → the unchanged
 *   `[Attached file: <name>]\n[Stored at: <path>]` (+ the Office markdown line).
 * - Anything else → null (the caller skips it — inline base64 images/PDFs).
 */
export function attachmentPromptLines(attachment: FileAttachment): string | null {
  if (attachment.type === 'folder') {
    const location = attachment.storedPath || attachment.path
    if (!location) return null
    return `[Attached folder: ${attachment.name}]\n[Located at: ${location}]`
  }
  if (!attachment.storedPath) return null
  let pathInfo = `[Attached file: ${attachment.name}]\n[Stored at: ${attachment.storedPath}]`
  if (attachment.markdownPath) {
    pathInfo += `\n[Markdown version: ${attachment.markdownPath}]`
  }
  return pathInfo
}
