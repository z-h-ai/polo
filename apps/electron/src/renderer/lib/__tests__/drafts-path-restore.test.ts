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

  it('drops the attachment for a directory result (folders are not draft attachments here)', async () => {
    const describe = makeDescribe({
      status: 'directory',
      allowed: true,
      path: '/Users/me/DropHere',
      name: 'DropHere',
      fileCount: 3,
      totalBytes: 100,
      truncated: false,
      statsIncluded: true,
    })
    expect(await attachmentFromPathRef(pathRef, describe)).toBeNull()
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
