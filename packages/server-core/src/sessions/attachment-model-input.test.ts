import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { FileAttachment } from '@polo-ai/shared/protocol'
import { INLINE_PDF_LIMIT, hydrateStoredPathAttachmentBytes } from './attachment-model-input'

const tempDirs: string[] = []

afterEach(async () => {
  // Restore the production bundle before the next test file's temp cleanup.
  INLINE_PDF_LIMIT.maxBytes = 20 * 1024 * 1024
  await Promise.all(
    tempDirs.splice(0).map(path => rm(path, { recursive: true, force: true })),
  )
})

/**
 * The fixture dirs live under the REAL home spelling (the same POO-304
 * pattern as the files handler tests): resolve() containment judgments and
 * any validateFilePath-style comparisons must hold on a macOS symlinked
 * $TMPDIR too.
 */
function setupFixture() {
  const root = mkdtempSync(join(realpathSync.native(homedir()), 'poo330-model-input-'))
  tempDirs.push(root)
  const attachmentsDir = join(root, 'sessions', 'session-1', 'attachments')
  mkdirSync(attachmentsDir, { recursive: true })
  const outsideDir = join(root, 'outside')
  mkdirSync(outsideDir, { recursive: true })
  return { root, attachmentsDir, outsideDir }
}

function makeAttachment(overrides: Partial<FileAttachment> = {}): FileAttachment {
  return {
    type: 'image',
    path: 'photo.png',
    name: 'photo.png',
    mimeType: 'image/png',
    size: 4,
    ...overrides,
  }
}

describe('hydrateStoredPathAttachmentBytes (POO-330 A2)', () => {
  it('fills base64 for an image whose storedPath is inside the session attachment dir', async () => {
    const { attachmentsDir } = setupFixture()
    const bytes = Buffer.from('png-bytes-here')
    const storedPath = join(attachmentsDir, 'abc_photo.png')
    await Bun.write(storedPath, bytes)

    const result = await hydrateStoredPathAttachmentBytes(
      [makeAttachment({ storedPath })],
      attachmentsDir,
    )

    expect(result).toHaveLength(1)
    expect(result![0]!.base64).toBe(bytes.toString('base64'))
    expect(result![0]!.storedPath).toBe(storedPath)
  })

  it('fills base64 for a small PDF inside the dir', async () => {
    const { attachmentsDir } = setupFixture()
    const bytes = Buffer.from('%PDF-1.4 small doc')
    const storedPath = join(attachmentsDir, 'def_doc.pdf')
    await Bun.write(storedPath, bytes)

    const result = await hydrateStoredPathAttachmentBytes(
      [makeAttachment({ type: 'pdf', mimeType: 'application/pdf', name: 'doc.pdf', path: 'doc.pdf', storedPath })],
      attachmentsDir,
    )

    expect(result![0]!.base64).toBe(bytes.toString('base64'))
  })

  it('does NOT inline a PDF over the 20MB limit — the model rides by path only', async () => {
    const { attachmentsDir } = setupFixture()
    const storedPath = join(attachmentsDir, 'big.pdf')
    await Bun.write(storedPath, Buffer.alloc(INLINE_PDF_LIMIT.maxBytes + 1))

    const result = await hydrateStoredPathAttachmentBytes(
      [makeAttachment({ type: 'pdf', mimeType: 'application/pdf', name: 'big.pdf', path: 'big.pdf', storedPath })],
      attachmentsDir,
    )

    expect(result![0]!.base64).toBeUndefined()
    expect(result![0]!.storedPath).toBe(storedPath)
  })

  it('honours a shrunk PDF limit bundle', async () => {
    const { attachmentsDir } = setupFixture()
    const storedPath = join(attachmentsDir, 'medium.pdf')
    const bytes = Buffer.alloc(64)
    await Bun.write(storedPath, bytes)
    INLINE_PDF_LIMIT.maxBytes = 32

    const result = await hydrateStoredPathAttachmentBytes(
      [makeAttachment({ type: 'pdf', mimeType: 'application/pdf', path: 'medium.pdf', name: 'medium.pdf', storedPath })],
      attachmentsDir,
    )

    expect(result![0]!.base64).toBeUndefined()
  })

  it('skips a storedPath OUTSIDE the session attachment dir (traversal and sibling)', async () => {
    const { attachmentsDir, outsideDir } = setupFixture()
    const sibling = join(outsideDir, 'sneaky.png')
    await Bun.write(sibling, 'outside-bytes')
    const traversal = join(attachmentsDir, '..', '..', 'outside', 'sneaky2.png')
    await Bun.write(traversal, 'traversal-bytes')

    const result = await hydrateStoredPathAttachmentBytes(
      [
        makeAttachment({ name: 'sneaky.png', path: 'sneaky.png', storedPath: sibling }),
        makeAttachment({ name: 'sneaky2.png', path: 'sneaky2.png', storedPath: traversal }),
      ],
      attachmentsDir,
    )

    expect(result![0]!.base64).toBeUndefined()
    expect(result![1]!.base64).toBeUndefined()
    // The bytes exist but were never inlined.
    expect((await readFile(sibling)).toString()).toBe('outside-bytes')
  })

  it('leaves in-band attachments untouched (base64 or text already present)', async () => {
    const { attachmentsDir } = setupFixture()
    const storedPath = join(attachmentsDir, 'x.png')
    await Bun.write(storedPath, 'should-not-be-read')

    const result = await hydrateStoredPathAttachmentBytes(
      [
        makeAttachment({ base64: 'AAAA', storedPath }),
        makeAttachment({ type: 'text', mimeType: 'text/plain', path: 'note.txt', name: 'note.txt', text: 'inline text', storedPath }),
        // A base64 attachment WITHOUT storedPath — the old base64 flow.
        makeAttachment({ base64: 'BBBB' }),
      ],
      attachmentsDir,
    )

    expect(result![0]!.base64).toBe('AAAA')
    expect(result![1]!.text).toBe('inline text')
    expect(result![2]!.base64).toBe('BBBB')
  })

  it('only hydrates image and PDF types — unknown/text types with storedPath ride by path', async () => {
    const { attachmentsDir } = setupFixture()
    const storedPath = join(attachmentsDir, 'blob.bin')
    await Bun.write(storedPath, 'blob-bytes')

    const result = await hydrateStoredPathAttachmentBytes(
      [makeAttachment({ type: 'unknown', mimeType: 'application/octet-stream', path: 'blob.bin', name: 'blob.bin', storedPath })],
      attachmentsDir,
    )

    expect(result![0]!.base64).toBeUndefined()
  })

  it('skips silently when the stored copy vanished (send must not fail)', async () => {
    const { attachmentsDir } = setupFixture()
    const ghost = join(attachmentsDir, 'ghost.png')

    const result = await hydrateStoredPathAttachmentBytes(
      [makeAttachment({ storedPath: ghost })],
      attachmentsDir,
    )

    expect(result![0]!.base64).toBeUndefined()
  })

  it('returns the input untouched for undefined/empty attachments and empty dir', async () => {
    expect(await hydrateStoredPathAttachmentBytes(undefined, '/tmp/x')).toBeUndefined()
    const list: FileAttachment[] = []
    expect(await hydrateStoredPathAttachmentBytes(list, '/tmp/x')).toBe(list)
    const withStored = [makeAttachment({ storedPath: '/tmp/x/y.png' })]
    expect(await hydrateStoredPathAttachmentBytes(withStored, '')).toBe(withStored)
  })

  it('rejects a directory storedPath without reading', async () => {
    const { attachmentsDir } = setupFixture()
    const nested = join(attachmentsDir, 'sub')
    mkdirSync(nested)

    const result = await hydrateStoredPathAttachmentBytes(
      [makeAttachment({ storedPath: nested })],
      attachmentsDir,
    )

    expect(result![0]!.base64).toBeUndefined()
  })

  describe('POO-330 (D2) folder attachments are never read', () => {
    function makeFolderAttachment(overrides: Partial<FileAttachment> = {}): FileAttachment {
      return {
        type: 'folder',
        path: '/Users/me/设计素材包',
        name: '设计素材包',
        mimeType: 'inode/directory',
        size: 36_700_160,
        ...overrides,
      }
    }

    it('a folder attachment at its real (outside) location is returned untouched — no stat, no read', async () => {
      const { attachmentsDir } = setupFixture()
      const folder = makeFolderAttachment({ storedPath: '/Users/me/设计素材包' })

      const result = await hydrateStoredPathAttachmentBytes([folder], attachmentsDir)

      // The same object rides by position; no base64 appears anywhere.
      expect(result![0]).toBe(folder)
      expect(result![0]!.base64).toBeUndefined()
    })

    it('even a folder whose storedPath is INSIDE the attachments dir is not read (type gate)', async () => {
      const { attachmentsDir } = setupFixture()
      const nested = join(attachmentsDir, 'sub')
      mkdirSync(nested)
      await Bun.write(join(nested, 'inner.txt'), 'folder-inner-bytes')

      // Hypothetical shape: a folder entry pointing inside the dir. The type
      // gate (only image/pdf are hydratable) must keep it untouched.
      const folder = makeFolderAttachment({ storedPath: nested })
      const result = await hydrateStoredPathAttachmentBytes([folder], attachmentsDir)

      expect(result![0]).toBe(folder)
      expect(result![0]!.base64).toBeUndefined()
      // The bytes inside were never read into any attachment.
      expect((await readFile(join(nested, 'inner.txt'))).toString()).toBe('folder-inner-bytes')
    })

    it('a folder attachment mixed with an image: only the image hydrates', async () => {
      const { attachmentsDir } = setupFixture()
      const bytes = Buffer.from('png-bytes')
      const storedPath = join(attachmentsDir, 'abc_photo.png')
      await Bun.write(storedPath, bytes)

      const folder = makeFolderAttachment()
      const result = await hydrateStoredPathAttachmentBytes(
        [folder, makeAttachment({ storedPath })],
        attachmentsDir,
      )

      expect(result![0]).toBe(folder) // the folder entry keeps its identity, untouched
      expect(result![0]!.base64).toBeUndefined()
      expect(result![1]!.base64).toBe(bytes.toString('base64'))
    })
  })
})
