/**
 * POO-330 (D2 / A6) — the model-input location block per attachment.
 *
 * Folder attachments must produce EXACTLY the two lines
 * `[Attached folder: <name>]` / `[Located at: <path>]` (and nothing else);
 * file attachments keep the unchanged `[Attached file: …]` / `[Stored at: …]`
 * pair (+ the Office markdown line). All three message-assembly sites
 * (pi-agent chat loop, claude-agent buildTextPrompt / buildSDKUserMessage)
 * delegate to this one helper, so the wording cannot drift between backends.
 */
import { describe, expect, it } from 'bun:test'
import type { FileAttachment } from '../../utils/files.ts'
import { attachmentPromptLines } from '../attachment-prompt-lines'

function folderAttachment(overrides: Partial<FileAttachment> = {}): FileAttachment {
  return {
    type: 'folder',
    path: '/Users/me/设计素材包',
    name: '设计素材包',
    mimeType: 'inode/directory',
    size: 36_700_160,
    storedPath: '/Users/me/设计素材包',
    ...overrides,
  }
}

describe('attachmentPromptLines (POO-330 D2 folder two-liner)', () => {
  it('folder attachment: EXACTLY the two lines [Attached folder:] + [Located at:] — no markdown line', () => {
    const lines = attachmentPromptLines(folderAttachment())
    expect(lines).toBe('[Attached folder: 设计素材包]\n[Located at: /Users/me/设计素材包]')
    expect(lines!.split('\n')).toHaveLength(2)
    expect(lines).not.toContain('Stored at')
    expect(lines).not.toContain('Markdown version')
  })

  it('folder attachment falls back to `path` when storedPath is missing (position IS the attachment)', () => {
    const lines = attachmentPromptLines(folderAttachment({ storedPath: undefined }))
    expect(lines).toBe('[Attached folder: 设计素材包]\n[Located at: /Users/me/设计素材包]')
  })

  it('file attachment: the unchanged [Attached file:] / [Stored at:] two lines', () => {
    const lines = attachmentPromptLines({
      type: 'text',
      path: 'notes.md',
      name: 'notes.md',
      mimeType: 'text/markdown',
      size: 10,
      storedPath: '/sessions/s1/attachments/abc_notes.md',
    })
    expect(lines).toBe('[Attached file: notes.md]\n[Stored at: /sessions/s1/attachments/abc_notes.md]')
    expect(lines!.split('\n')).toHaveLength(2)
  })

  it('office file attachment: the two lines PLUS the markdown line — untouched', () => {
    const lines = attachmentPromptLines({
      type: 'office',
      path: 'report.docx',
      name: 'report.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: 10,
      storedPath: '/sessions/s1/attachments/abc_report.docx',
      markdownPath: '/sessions/s1/attachments/abc_report.docx.md',
    })
    expect(lines).toBe(
      '[Attached file: report.docx]\n[Stored at: /sessions/s1/attachments/abc_report.docx]\n[Markdown version: /sessions/s1/attachments/abc_report.docx.md]',
    )
  })

  it('non-folder attachment without storedPath (inline base64 image) → null, caller skips it', () => {
    expect(attachmentPromptLines({
      type: 'image',
      path: 'pasted-image-1.png',
      name: 'pasted-image-1.png',
      mimeType: 'image/png',
      size: 5,
      base64: 'aGVsbG8=',
    })).toBeNull()
  })

  it('degenerate folder without any location → null instead of a pathless line', () => {
    expect(attachmentPromptLines(folderAttachment({ storedPath: undefined, path: '' }))).toBeNull()
  })
})
