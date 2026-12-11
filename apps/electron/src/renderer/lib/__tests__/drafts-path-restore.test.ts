import { describe, expect, it } from 'bun:test'
import type { DescribeAttachmentRequest, DescribeAttachmentResult } from '@polo-ai/shared/protocol'
import {
  CONTENT_PERSIST_CAP,
  attachmentFromContentRef,
  attachmentFromPathRef,
} from '../drafts'
import type { DraftAttachmentRef } from '@polo-ai/shared/config'

type DescribeSpy = (input: DescribeAttachmentRequest) => Promise<DescribeAttachmentResult>

function makeDescribe(result: DescribeAttachmentResult): DescribeSpy & { calls: DescribeAttachmentRequest[] } {
  const calls: DescribeAttachmentRequest[] = []
  const spy = (input: DescribeAttachmentRequest) => {
    calls.push(input)
    return Promise.resolve(result)
  }
  return Object.assign(spy, { calls })
}

const pathRef: DraftAttachmentRef = { path: '/Users/me/Exports/annual-report-500mb.pdf', name: 'annual-report-500mb.pdf' }

describe('attachmentFromPathRef (POO-330 A3 draft restore fork)', () => {
  it('restores a path-backed draft via describeAttachment with METADATA ONLY — no base64, no text', async () => {
    const describe = makeDescribe({
      status: 'file',
      allowed: true,
      path: pathRef.path,
      name: pathRef.name,
      size: 500_000_000,
      mimeType: 'application/pdf',
      type: 'pdf',
    })

    const attachment = await attachmentFromPathRef(pathRef, describe)

    expect(attachment).not.toBeNull()
    expect(attachment!.type).toBe('pdf')
    expect(attachment!.path).toBe('/Users/me/Exports/annual-report-500mb.pdf')
    expect(attachment!.name).toBe('annual-report-500mb.pdf')
    expect(attachment!.mimeType).toBe('application/pdf')
    expect(attachment!.size).toBe(500_000_000)
    expect(attachment!.base64).toBeUndefined()
    expect(attachment!.text).toBeUndefined()
    expect(describe.calls).toEqual([{ path: pathRef.path }])
  })

  it('carries the describe thumbnail and falls back to the describe name when the ref has none', async () => {
    const describe = makeDescribe({
      status: 'file',
      allowed: true,
      path: '/Users/me/pic.png',
      name: 'real-name.png',
      size: 12,
      mimeType: 'image/png',
      type: 'image',
      thumbnailBase64: 'THUMB',
    })

    const attachment = await attachmentFromPathRef({ path: '/Users/me/pic.png', name: '' }, describe)

    expect(attachment!.name).toBe('real-name.png')
    expect(attachment!.thumbnailBase64).toBe('THUMB')
    // A ref name wins over the on-disk name (it is what the user attached).
    const withName = await attachmentFromPathRef({ path: '/Users/me/pic.png', name: 'as-attached.png' }, describe)
    expect(withName!.name).toBe('as-attached.png')
  })

  it('does NOT apply any size cap — a 50MB+ file is no longer dropped at restore', async () => {
    // The old readUserAttachment path returned null above 50MB. describe returns
    // metadata for arbitrarily large files; restore must keep them.
    const describe = makeDescribe({
      status: 'file',
      allowed: true,
      path: pathRef.path,
      name: pathRef.name,
      size: 60_000_000,
      mimeType: 'application/pdf',
      type: 'pdf',
    })
    const attachment = await attachmentFromPathRef(pathRef, describe)
    expect(attachment).not.toBeNull()
    expect(attachment!.size).toBe(60_000_000)
  })

  it('drops the attachment when the file is missing', async () => {
    const describe = makeDescribe({ status: 'missing' })
    expect(await attachmentFromPathRef(pathRef, describe)).toBeNull()
    expect(describe.calls).toHaveLength(1)
  })

  it('drops the attachment when describe says NOT allowed (sensitive list / out of scope)', async () => {
    const describe = makeDescribe({
      status: 'file',
      allowed: false,
      path: pathRef.path,
      name: 'secret.env',
      size: 4,
      mimeType: 'text/plain',
      type: 'text',
    })
    expect(await attachmentFromPathRef(pathRef, describe)).toBeNull()
  })

  it('POO-330 (D2): restores a DIRECTORY ref as a folder attachment with the bounded stats', async () => {
    const describe = makeDescribe({
      status: 'directory',
      allowed: true,
      path: '/Users/me/设计素材包',
      name: '设计素材包',
      fileCount: 12,
      totalBytes: 36_700_160,
      truncated: false,
      statsIncluded: true,
    })
    const attachment = await attachmentFromPathRef({ path: '/Users/me/设计素材包', name: '设计素材包' }, describe)

    expect(attachment).not.toBeNull()
    expect(attachment!.type).toBe('folder')
    expect(attachment!.path).toBe('/Users/me/设计素材包')
    expect(attachment!.name).toBe('设计素材包')
    expect(attachment!.mimeType).toBe('inode/directory')
    expect(attachment!.size).toBe(36_700_160)
    expect(attachment!.folderStats).toEqual({
      fileCount: 12,
      totalBytes: 36_700_160,
      truncated: false,
      statsIncluded: true,
    })
    // Position-only, like every path-flow attachment: no content rides along.
    expect(attachment!.base64).toBeUndefined()
    expect(attachment!.text).toBeUndefined()
    expect(attachment!.thumbnailBase64).toBeUndefined()
    expect(describe.calls).toEqual([{ path: '/Users/me/设计素材包' }])
  })

  it('POO-330 (D2): a directory ref WITHOUT stats still restores the position (chip falls back gracefully)', async () => {
    const describe = makeDescribe({
      status: 'directory',
      allowed: true,
      path: '/Users/me/EmptyFolder',
      name: 'EmptyFolder',
      fileCount: 0,
      totalBytes: 0,
      truncated: false,
      statsIncluded: false,
    })
    const attachment = await attachmentFromPathRef({ path: '/Users/me/EmptyFolder', name: 'EmptyFolder' }, describe)
    expect(attachment!.type).toBe('folder')
    expect(attachment!.folderStats!.statsIncluded).toBe(false)
    expect(attachment!.folderStats!.fileCount).toBe(0)
  })

  it('POO-330 (D2): carries a truncated (10k-capped) walk through to the chip wording flag', async () => {
    const describe = makeDescribe({
      status: 'directory',
      allowed: true,
      path: '/Users/me/Huge',
      name: 'Huge',
      fileCount: 10_000,
      totalBytes: 5_000_000_000,
      truncated: true,
      statsIncluded: true,
    })
    const attachment = await attachmentFromPathRef({ path: '/Users/me/Huge', name: 'Huge' }, describe)
    expect(attachment!.folderStats!.truncated).toBe(true)
    expect(attachment!.folderStats!.fileCount).toBe(10_000)
  })

  it('drops a DIRECTORY ref when it is outside the allowed scope', async () => {
    const describe = makeDescribe({
      status: 'directory',
      allowed: false,
      path: '/private/etc',
      name: 'etc',
      fileCount: 0,
      totalBytes: 0,
      truncated: false,
      statsIncluded: false,
    })
    expect(await attachmentFromPathRef({ path: '/private/etc', name: 'etc' }, describe)).toBeNull()
  })

  it('drops the attachment when the describe call rejects (channel error) instead of throwing', async () => {
    const describe = () => Promise.reject(new Error('transport down'))
    expect(await attachmentFromPathRef(pathRef, describe)).toBeNull()
  })

  it('Track C content-backed refs hydrate unchanged from inlined bytes — no describe call', async () => {
    const contentRef: DraftAttachmentRef = {
      path: 'pasted-image-1.png',
      name: 'pasted-image-1.png',
      content: {
        type: 'image',
        mimeType: 'image/png',
        size: 4,
        base64: 'AAAA',
        thumbnailBase64: 'TTTT',
      },
    }
    let describeCalls = 0
    const describe = () => {
      describeCalls += 1
      return Promise.resolve<DescribeAttachmentResult>({ status: 'missing' })
    }

    // attachmentFromPathRef must not be consulted for content refs (the caller
    // forks on ref.content); assert the path helper itself never describes here
    // by confirming the content reconstruction carries the inline bytes.
    const attachment = attachmentFromContentRef(contentRef)
    expect(attachment!.base64).toBe('AAAA')
    expect(attachment!.thumbnailBase64).toBe('TTTT')
    expect(describeCalls).toBe(0)
    // And the content helper is unaffected by the path helper's existence.
    expect(await attachmentFromPathRef({ path: 'pasted-image-1.png', name: 'pasted-image-1.png' }, describe)).toBeNull()
  })

  it('guards: the Track C 20MB inline cap is untouched by this change', () => {
    expect(CONTENT_PERSIST_CAP).toBe(20 * 1024 * 1024)
  })
})
