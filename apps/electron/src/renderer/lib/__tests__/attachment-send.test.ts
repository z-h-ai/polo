/** POO-330 (D1-2/D10) focus tests: the send-time attachment store fork and
 *  the "no base64 in the message path" probe.
 *
 *  - Path-flow attachments (composer describe gate output, or a restored
 *    Track P draft) MUST go through file:storeAttachmentByPath with a
 *    progressKey (A4 chip) and the model-facing attachment must carry
 *    storedPath with NO base64 — the bytes never crossed to the renderer,
 *    so none may ride back (probe assertion, shared discipline with the
 *    AFH-11 harness).
 *  - Byte-flow attachments (paste / web-drag / long-text conversion) ride
 *    the unchanged file:storeAttachment channel verbatim.
 *  - A failed path-flow store lands in failedAttachments — the same warning
 *    path the byte flow always had, never a silent drop. */
import { describe, expect, it } from 'bun:test'
import type { StoreAttachmentByPathInput } from '@polo-ai/shared/protocol'
import type { StoredAttachment } from '@polo-ai/core/types'
import type { FileAttachment } from '../../../shared/types'
import { isPathFlowAttachment, pathFlowAttachmentFromDescribe } from '../path-attachment'
import {
  buildModelAttachments,
  nextAttachmentProgressKey,
  storeAttachmentsForSend,
  type AttachmentStoreIo,
} from '../attachment-send'

function storedFrom(attachment: FileAttachment, overrides: Partial<StoredAttachment> = {}): StoredAttachment {
  return {
    id: `stored-${attachment.name}`,
    type: attachment.type,
    name: attachment.name,
    mimeType: attachment.mimeType,
    size: attachment.size,
    storedPath: `/sessions/s1/attachments/${attachment.name}`,
    ...overrides,
  }
}

interface IoSpy extends AttachmentStoreIo {
  byteCalls: Array<{ sessionId: string; attachment: FileAttachment }>
  byPathCalls: Array<{ sessionId: string; input: StoreAttachmentByPathInput }>
  began: Array<Record<string, unknown>>
  ended: string[]
}

function makeIo(byteResult: (a: FileAttachment) => Promise<StoredAttachment> = a => Promise.resolve(storedFrom(a))): IoSpy {
  const spy: IoSpy = {
    byteCalls: [],
    byPathCalls: [],
    began: [],
    ended: [],
    storeAttachment: (sessionId, attachment) => {
      spy.byteCalls.push({ sessionId, attachment })
      return byteResult(attachment)
    },
    storeAttachmentByPath: (sessionId, input) => {
      spy.byPathCalls.push({ sessionId, input })
      return Promise.resolve(storedFrom(
        { type: input.type, name: input.name, mimeType: input.mimeType, size: 1, path: input.sourcePath },
        { contentSha256: 'abc123' },
      ))
    },
    beginStoreProgress: entry => { spy.began.push(entry as unknown as Record<string, unknown>) },
    endStoreProgress: key => { spy.ended.push(key) },
  }
  return spy
}

const describeGateOutput: FileAttachment = pathFlowAttachmentFromDescribe({
  status: 'file',
  allowed: true,
  path: '/Users/me/Exports/annual-report-500mb.pdf',
  name: 'annual-report-500mb.pdf',
  size: 500_000_000,
  mimeType: 'application/pdf',
  type: 'pdf',
})

const restoredTrackPDraft: FileAttachment = {
  // lib/drafts.ts attachmentFromPathRef output — the exact same shape.
  type: 'pdf',
  path: '/Users/me/Exports/annual-report-500mb.pdf',
  name: 'annual-report-500mb.pdf',
  mimeType: 'application/pdf',
  size: 500_000_000,
}

/** POO-332: the composer gate's output for the真机 smoke zip
 *  (accept-smoke-skill.zip, 697B, from the acceptance fixtures root). An
 *  archive has no extension mapping, so describe stamps the unknown-extension
 *  defaults — type 'text' (getFileType fallthrough), mimeType
 *  'application/octet-stream' (getMimeType fallthrough) — exactly like the
 *  .bin control; the shape is staged BY POSITION with no in-band content and
 *  must ride the path channel. */
const stagedZip: FileAttachment = pathFlowAttachmentFromDescribe({
  status: 'file',
  allowed: true,
  path: '/var/folders/xx/T/polo-ai-e2e/fixtures/accept-smoke-skill.zip',
  name: 'accept-smoke-skill.zip',
  size: 697,
  mimeType: 'application/octet-stream',
  type: 'text',
})

/** POO-332: the same zip as a PASTE/WEB-DRAG shape — a fabricated File has no
 *  OS path and its bytes crossed via FileReader (readFileAsAttachment's
 *  unknown-type branch), so it must keep riding the byte channel. */
const pastedZip: FileAttachment = {
  type: 'unknown',
  path: 'accept-smoke-skill.zip',
  name: 'accept-smoke-skill.zip',
  mimeType: 'application/zip',
  base64: 'UEsDBAAAAA==',
  size: 8,
}

const pastedImage: FileAttachment = {
  type: 'image',
  path: 'pasted-image-1.png',
  name: 'pasted-image-1.png',
  mimeType: 'image/png',
  base64: 'aGVsbG8=',
  size: 5,
}

/** POO-330 (D2): the composer's folderFlowAttachmentFromDescribe output —
 *  position-only, no in-band content, bounded stats snapshot attached. */
const droppedFolder: FileAttachment = {
  type: 'folder',
  path: '/Users/me/设计素材包',
  name: '设计素材包',
  mimeType: 'inode/directory',
  size: 36_700_160,
  folderStats: {
    fileCount: 12,
    totalBytes: 36_700_160,
    truncated: false,
    statsIncluded: true,
  },
}

describe('isPathFlowAttachment (POO-330 D1-2 recognition)', () => {
  it('recognizes describe-gate output and restored Track P drafts; byte-flow shapes are excluded', () => {
    expect(isPathFlowAttachment(describeGateOutput)).toBe(true)
    expect(isPathFlowAttachment(restoredTrackPDraft)).toBe(true)
    expect(isPathFlowAttachment(pastedImage)).toBe(false) // no real path, has base64
    expect(isPathFlowAttachment({ ...describeGateOutput, base64: 'aGk=' })).toBe(false)
    expect(isPathFlowAttachment({ ...describeGateOutput, text: 'inline' })).toBe(false)
    expect(isPathFlowAttachment({ ...describeGateOutput, path: 'pasted-image-1.png' })).toBe(false)
  })

  it('POO-330 (D2): the folder marker rides the same recognition — absolute path + no base64/text', () => {
    // The composer's folder gate stages exactly this shape (folderFlowAttachmentFromDescribe),
    // so the single "absolute path + no content" criterion recognizes folders too —
    // no extra flag field.
    expect(isPathFlowAttachment(droppedFolder)).toBe(true)
    expect(isPathFlowAttachment({ ...droppedFolder, base64: 'aGk=' })).toBe(false)
    expect(isPathFlowAttachment({ ...droppedFolder, text: 'inline' })).toBe(false)
    expect(isPathFlowAttachment({ ...droppedFolder, path: 'just-a-name' })).toBe(false)
  })

  it('progress keys are unique', () => {
    expect(nextAttachmentProgressKey()).not.toBe(nextAttachmentProgressKey())
  })
})

describe('storeAttachmentsForSend (POO-330 D1-2 send fork)', () => {
  it('sends path-flow attachments through storeAttachmentByPath WITH a progressKey and registers/unregisters the A4 chip', async () => {
    const io = makeIo()
    const outcome = await storeAttachmentsForSend('s1', [describeGateOutput], io)

    expect(io.byteCalls).toHaveLength(0) // the old byte channel is never touched
    expect(io.byPathCalls).toHaveLength(1)
    const call = io.byPathCalls[0]!
    expect(call.sessionId).toBe('s1')
    expect(call.input.sourcePath).toBe('/Users/me/Exports/annual-report-500mb.pdf')
    expect(call.input.name).toBe('annual-report-500mb.pdf')
    expect(call.input.mimeType).toBe('application/pdf')
    expect(call.input.type).toBe('pdf')
    expect(typeof call.input.progressKey).toBe('string')
    expect(call.input.progressKey!.length).toBeGreaterThan(0)

    expect(io.began).toHaveLength(1)
    expect(io.began[0]).toMatchObject({
      progressKey: call.input.progressKey,
      name: 'annual-report-500mb.pdf',
      type: 'pdf',
      totalBytes: 500_000_000,
      copiedBytes: 0,
    })
    expect(io.ended).toEqual([call.input.progressKey!]) // chip removed on settle
    expect(outcome.failedAttachments).toHaveLength(0)
    expect(outcome.storedAttachments[0]!.storedPath).toContain('annual-report-500mb.pdf')
    expect(outcome.storedAttachments[0]!.contentSha256).toBe('abc123')
  })

  it('PROBE: the model-facing attachment for a path-flow store carries storedPath and NO base64 anywhere', async () => {
    const io = makeIo()
    const outcome = await storeAttachmentsForSend('s1', [describeGateOutput], io)
    const modelAttachments = buildModelAttachments(outcome.storedAttachments, outcome.successfulAttachments)

    expect(modelAttachments).toHaveLength(1)
    const probe = modelAttachments[0]!
    expect(probe.storedPath).toContain('annual-report-500mb.pdf')
    // The probe: no base64 in the send payload — not in the model attachment…
    expect(probe.base64).toBeUndefined()
    expect(probe.text).toBeUndefined()
    // …and not in the persisted StoredAttachment either.
    const serialized = JSON.stringify({ attachments: outcome.storedAttachments, model: modelAttachments })
    expect(serialized).not.toMatch(/"base64"\s*:/)
    expect(serialized).not.toMatch(/"resizedBase64"\s*:/)
  })

  it('byte-flow attachments ride the unchanged storeAttachment channel verbatim (paste shape)', async () => {
    const io = makeIo()
    const outcome = await storeAttachmentsForSend('s1', [pastedImage], io)

    expect(io.byPathCalls).toHaveLength(0)
    expect(io.byteCalls).toHaveLength(1)
    expect(io.byteCalls[0]!.attachment.base64).toBe('aGVsbG8=')
    expect(io.began).toHaveLength(0) // no A4 chip for the byte flow

    const modelAttachments = buildModelAttachments(outcome.storedAttachments, outcome.successfulAttachments)
    expect(modelAttachments[0]!.base64).toBe('aGVsbG8=')
    expect(modelAttachments[0]!.storedPath).toContain('pasted-image-1.png')
  })

  it('POO-332: the真机 zip shape rides the path channel — storeAttachmentByPath is called and the message attachment carries storedPath (never a silent drop)', async () => {
    const io = makeIo()
    const outcome = await storeAttachmentsForSend('s1', [stagedZip], io)

    // POO-325: an archive is an unknown-type attachment — identical channel
    // treatment to the .bin control. The fork keys on "absolute path + no
    // in-band content", NOT on the type, so the describe 'text' fallthrough
    // for a zip cannot divert it.
    expect(io.byteCalls).toHaveLength(0)
    expect(io.byPathCalls).toHaveLength(1)
    const call = io.byPathCalls[0]!
    expect(call.input.sourcePath).toBe('/var/folders/xx/T/polo-ai-e2e/fixtures/accept-smoke-skill.zip')
    expect(call.input.name).toBe('accept-smoke-skill.zip')
    expect(call.input.mimeType).toBe('application/octet-stream')
    expect(call.input.type).toBe('text')
    expect(typeof call.input.progressKey).toBe('string')

    expect(outcome.failedAttachments).toHaveLength(0)
    expect(outcome.successfulAttachments).toEqual([stagedZip])
    const modelAttachments = buildModelAttachments(outcome.storedAttachments, outcome.successfulAttachments)
    const probe = modelAttachments[0]!
    expect(probe.storedPath).toContain('accept-smoke-skill.zip')
    expect(probe.base64).toBeUndefined()
    expect(probe.text).toBeUndefined()
  })

  it('POO-332: the paste-shape zip (fabricated File, no OS path) keeps riding the byte channel', async () => {
    const io = makeIo()
    const outcome = await storeAttachmentsForSend('s1', [pastedZip], io)

    expect(io.byPathCalls).toHaveLength(0)
    expect(io.byteCalls).toHaveLength(1)
    expect(io.byteCalls[0]!.attachment.base64).toBe('UEsDBAAAAA==')
    expect(io.began).toHaveLength(0)

    expect(outcome.failedAttachments).toHaveLength(0)
    const modelAttachments = buildModelAttachments(outcome.storedAttachments, outcome.successfulAttachments)
    expect(modelAttachments[0]!.base64).toBe('UEsDBAAAAA==')
    expect(modelAttachments[0]!.storedPath).toContain('accept-smoke-skill.zip')
  })

  it('partitions a mixed batch: one path-flow + one paste attachment each take their own channel', async () => {
    const io = makeIo()
    const outcome = await storeAttachmentsForSend('s1', [describeGateOutput, pastedImage], io)

    expect(io.byPathCalls).toHaveLength(1)
    expect(io.byteCalls).toHaveLength(1)
    expect(outcome.storedAttachments).toHaveLength(2)
    expect(outcome.failedAttachments).toHaveLength(0)
  })

  it('a FAILED path-flow store lands in failedAttachments (warning path, never silent) and still removes its chip', async () => {
    const io = makeIo()
    io.storeAttachmentByPath = () => Promise.reject(new Error('Cannot attach empty file'))
    const outcome = await storeAttachmentsForSend('s1', [describeGateOutput, pastedImage], io)

    expect(outcome.failedAttachments).toEqual([describeGateOutput])
    expect(outcome.successfulAttachments).toEqual([pastedImage])
    expect(outcome.storedAttachments).toHaveLength(1)
    expect(io.ended).toHaveLength(1) // the chip is removed even on rejection
  })

  it('a restored Track P draft rides the path flow — the A3 restore closes the send loop', async () => {
    const io = makeIo()
    const outcome = await storeAttachmentsForSend('s1', [restoredTrackPDraft], io)

    expect(io.byteCalls).toHaveLength(0)
    expect(io.byPathCalls).toHaveLength(1)
    expect(io.byPathCalls[0]!.input.sourcePath).toBe('/Users/me/Exports/annual-report-500mb.pdf')
    expect(outcome.failedAttachments).toHaveLength(0)
  })
})

describe('storeAttachmentsForSend folder flow (POO-330 D2)', () => {
  it('a folder attachment calls NEITHER store channel — the persisted entry is the position itself', async () => {
    const io = makeIo()
    const outcome = await storeAttachmentsForSend('s1', [droppedFolder], io)

    // No copy, no bytes, no progress chip — zero channel traffic of any kind.
    expect(io.byteCalls).toHaveLength(0)
    expect(io.byPathCalls).toHaveLength(0)
    expect(io.began).toHaveLength(0)
    expect(io.ended).toHaveLength(0)

    expect(outcome.failedAttachments).toHaveLength(0)
    expect(outcome.successfulAttachments).toEqual([droppedFolder])
    const stored = outcome.storedAttachments[0]!
    expect(stored.type).toBe('folder')
    expect(stored.name).toBe('设计素材包')
    expect(stored.mimeType).toBe('inode/directory')
    expect(stored.storedPath).toBe('/Users/me/设计素材包') // the location IS the storage
    expect(stored.sourcePath).toBe('/Users/me/设计素材包')
    expect(stored.fileCount).toBe(12)
    expect(stored.size).toBe(36_700_160) // the bounded walk's total bytes
    expect(stored.contentSha256).toBeUndefined() // nothing was hashed — nothing was read
  })

  it('PROBE: the model-facing folder attachment carries the location and no content anywhere', async () => {
    const io = makeIo()
    const outcome = await storeAttachmentsForSend('s1', [droppedFolder], io)
    const modelAttachments = buildModelAttachments(outcome.storedAttachments, outcome.successfulAttachments)

    const probe = modelAttachments[0]!
    expect(probe.type).toBe('folder')
    expect(probe.storedPath).toBe('/Users/me/设计素材包')
    expect(probe.base64).toBeUndefined()
    expect(probe.text).toBeUndefined()
    const serialized = JSON.stringify({ attachments: outcome.storedAttachments, model: modelAttachments })
    expect(serialized).not.toMatch(/"base64"\s*:/)
  })

  it('a mixed batch keeps order: folder (no channel) + path-flow file + paste each take their own lane', async () => {
    const io = makeIo()
    const outcome = await storeAttachmentsForSend('s1', [droppedFolder, describeGateOutput, pastedImage], io)

    expect(io.byPathCalls).toHaveLength(1) // the file
    expect(io.byteCalls).toHaveLength(1) // the paste
    expect(outcome.storedAttachments).toHaveLength(3)
    expect(outcome.storedAttachments[0]!.type).toBe('folder')
    expect(outcome.storedAttachments[0]!.storedPath).toBe('/Users/me/设计素材包')
    expect(outcome.storedAttachments[1]!.contentSha256).toBe('abc123') // the path-flow copy
    expect(outcome.failedAttachments).toHaveLength(0)
  })

  it('a folder without stats still persists the position (stats are display metadata, not the payload)', async () => {
    const io = makeIo()
    const bare: FileAttachment = { ...droppedFolder, folderStats: undefined, size: 0 }
    const outcome = await storeAttachmentsForSend('s1', [bare], io)

    expect(io.byteCalls).toHaveLength(0)
    expect(io.byPathCalls).toHaveLength(0)
    const stored = outcome.storedAttachments[0]!
    expect(stored.storedPath).toBe('/Users/me/设计素材包')
    expect(stored.fileCount).toBeUndefined()
    expect(stored.size).toBe(0)
  })
})
