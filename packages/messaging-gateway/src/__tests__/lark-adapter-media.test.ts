/**
 * POO-552 (U2) — Lark adapter media tests.
 *
 * Covers the Plan §5 U2 acceptance points:
 *   - capabilities.media declares the inbound/outbound media surface
 *   - inbound stream-counted download: exactly-at-limit passes, limit+1
 *     aborts, deletes the half-written file, replies inboundTooLarge and
 *     never invokes the handler
 *   - SDK download failure → inboundDownloadFailed, no handler call
 *   - group-chat images/files are silently dropped (no download / reply /
 *     handler); voice/video types keep their legacy drop behaviour
 *   - image naming `image-<yyyyMMdd>-<HHmmss>-<4hex>.<ext>` + sniffed
 *     extension + fileSize/mimeType populated
 *   - outbound size pre-check happens BEFORE any SDK call and SDK failures
 *     map onto the closed PlatformAttachmentError vocabulary
 *
 * The adapter is driven through its narrow `LarkClient` projection (the
 * fake client is injected straight into the private field) — the real SDK
 * WSClient is unit-hostile by design, same boundary as lark-adapter.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { readdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { readdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import {
  LarkAdapter,
  downloadLarkResourceCounted,
  larkImageAttachmentName,
  normalizeLarkChatType,
  sniffImageExtension,
  type LarkMessageEvent,
  type LarkResourceDownload,
} from '../adapters/lark/index'
import { PlatformAttachmentError } from '../adapters/lark/attachment-errors'
import { PLATFORM_ATTACHMENT_LIMITS } from '@polo-ai/shared/utils'
import type { IncomingMessage } from '../types'

const LARK = PLATFORM_ATTACHMENT_LIMITS.lark

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Message create_time: 2026-12-26 12:34:56 local time. */
function fixedCreateTimeMs(): number {
  const d = new Date()
  d.setFullYear(2026, 11, 26)
  d.setHours(12, 34, 56, 0)
  return d.getTime()
}

interface FakeCreateCall {
  msgType: string
  content: string
}

interface FakeUploadCall {
  kind: 'image' | 'file'
  bytes?: number
  fileName?: string
}

function makeFakeClient() {
  const creates: FakeCreateCall[] = []
  const uploads: FakeUploadCall[] = []
  let resourceGet:
    | (() => Promise<LarkResourceDownload | null>)
    | null = null
  let uploadError: unknown = null
  const client = {
    im: {
      message: {
        create: async (args: { data: { msg_type: string; content: string } }) => {
          creates.push({ msgType: args.data.msg_type, content: args.data.content })
          return { data: { message_id: 'msg-1' } }
        },
        update: async () => ({}),
        patch: async () => ({}),
        resource: {
          get: async (args: { path: { message_id: string; file_key: string }; params: { type: string } }) => {
            if (!resourceGet) throw new Error('no resource handler configured')
            void args
            return resourceGet()
          },
        },
      },
      file: {
        create: async (args: { data: { file_type: string; file_name: string; file: Buffer } }) => {
          uploads.push({ kind: 'file', bytes: args.data.file.byteLength, fileName: args.data.file_name })
          if (uploadError) throw uploadError
          return { file_key: 'fk-1' }
        },
      },
      image: {
        create: async (args: { data: { image_type: string; image: Buffer } }) => {
          uploads.push({ kind: 'image', bytes: args.data.image.byteLength })
          if (uploadError) throw uploadError
          return { image_key: 'ik-1' }
        },
      },
    },
  }
  return {
    client,
    creates,
    uploads,
    setResourceGet: (fn: (() => Promise<LarkResourceDownload | null>) | null) => {
      resourceGet = fn
    },
    setUploadError: (err: unknown) => {
      uploadError = err
    },
  }
}

type ClientBox = { client: unknown }

function makeAdapter(fake: ReturnType<typeof makeFakeClient>): {
  adapter: LarkAdapter
  handlerCalls: IncomingMessage[]
  onHandler: (fn: (msg: IncomingMessage) => Promise<void>) => void
} {
  const adapter = new LarkAdapter()
  // Inject the fake client the same way initialize() would (cast through the
  // private field — the unit seam for this adapter).
  ;(adapter as unknown as ClientBox).client = fake.client
  const handlerCalls: IncomingMessage[] = []
  adapter.onMessage(async msg => {
    handlerCalls.push(msg)
  })
  return {
    adapter,
    handlerCalls,
    onHandler: fn => {
      adapter.onMessage(fn)
    },
  }
}

function driveInbound(adapter: LarkAdapter, event: LarkMessageEvent): Promise<void> {
  return (adapter as unknown as {
    handleIncomingMessage: (data: LarkMessageEvent) => Promise<void>
  }).handleIncomingMessage(event)
}

/** Assert the call rejects with a PlatformAttachmentError carrying `code`. */
async function expectSendRejected(promise: Promise<unknown>, code: PlatformAttachmentError['code']): Promise<void> {
  let caught: unknown = null
  try {
    await promise
  } catch (err) {
    caught = err
  }
  expect(caught).toBeInstanceOf(PlatformAttachmentError)
  expect((caught as PlatformAttachmentError).code).toBe(code)
}

function mediaEvent(overrides: Partial<LarkMessageEvent['message']> = {}): LarkMessageEvent {
  return {
    sender: { sender_id: { user_id: 'u1' } },
    message: {
      message_id: 'm-100',
      chat_id: 'oc_chat1',
      chat_type: 'p2p',
      message_type: 'image',
      content: JSON.stringify({ image_key: 'imgkey-1' }),
      create_time: String(fixedCreateTimeMs()),
      ...overrides,
    },
  }
}

/** A Readable emitting the given chunks (as stream 'data' events). */
function streamOf(...chunks: Buffer[]): Readable {
  return new Readable({
    read() {
      for (const chunk of chunks) this.push(chunk)
      this.push(null)
    },
  })
}

function resourceWithStream(stream: Readable): LarkResourceDownload {
  return {
    writeFile: async () => {
      throw new Error('writeFile must not be used when a stream is available')
    },
    getReadableStream: () => stream,
  }
}

let tmpScanBefore: Set<string>

beforeEach(() => {
  tmpScanBefore = new Set(readdirSync(tmpdir()))
})

afterEach(async () => {
  // No lark-* temp file may leak from an inbound media test.
  const now = new Set(readdirSync(tmpdir()))
  const leaked = [...now].filter(name => name.startsWith('lark-') && !tmpScanBefore.has(name))
  await Promise.all(leaked.map(name => rm(join(tmpdir(), name), { force: true })))
  expect(leaked).toEqual([])
})

// ---------------------------------------------------------------------------
// Static media contract
// ---------------------------------------------------------------------------

describe('LarkAdapter media capabilities (U2)', () => {
  it('declares media = inbound photo+document, outbound image+file', () => {
    const adapter = new LarkAdapter()
    expect(adapter.capabilities.media).toEqual({
      inbound: ['photo', 'document'],
      outboundImage: true,
      outboundFile: true,
    })
  })
})

// ---------------------------------------------------------------------------
// Inbound — counted download + replies + drops
// ---------------------------------------------------------------------------

describe('LarkAdapter inbound image download (U2)', () => {
  it('downloads an image exactly at the 10MB limit and forwards photo metadata', async () => {
    const fake = makeFakeClient()
    const { adapter, handlerCalls } = makeAdapter(fake)
    const bytes = Buffer.alloc(LARK.inboundImageBytes!)
    PNG_HEADER.copy(bytes, 0)
    fake.setResourceGet(() => Promise.resolve(resourceWithStream(streamOf(bytes))))

    await driveInbound(adapter, mediaEvent())

    expect(handlerCalls).toHaveLength(1)
    const msg = handlerCalls[0]!
    expect(msg.platform).toBe('lark')
    expect(msg.chatType).toBe('p2p')
    expect(msg.attachments).toHaveLength(1)
    const att = msg.attachments![0]!
    expect(att.type).toBe('photo')
    expect(att.fileSize).toBe(LARK.inboundImageBytes!)
    expect(att.mimeType).toBe('image/png')
    expect(att.fileName).toMatch(/^image-\d{8}-\d{6}-[0-9a-f]{4}\.png$/)
    expect(att.localPath).toBeTruthy()
    expect(existsSync(att.localPath!)).toBe(true)
    expect(att.localPath!.includes(tmpdir())).toBe(true)
    rmSync(att.localPath!, { force: true })
  })

  it('aborts at limit+1 bytes: deletes the half-written file, replies inboundTooLarge, never calls the handler', async () => {
    const fake = makeFakeClient()
    const { adapter, handlerCalls } = makeAdapter(fake)
    const bytes = Buffer.alloc(LARK.inboundImageBytes! + 1)
    PNG_HEADER.copy(bytes, 0)
    fake.setResourceGet(() => Promise.resolve(resourceWithStream(streamOf(bytes))))

    await driveInbound(adapter, mediaEvent())

    expect(handlerCalls).toHaveLength(0)
    expect(fake.creates).toHaveLength(1)
    const reply = fake.creates[0]!
    expect(reply.msgType).toBe('text')
    expect(reply.content).toContain('不支持超过 10MB 的图片')
    expect(reply.content).toContain('这份没有接收')
  })

  it('aborts a cross-chunk stream once the running total exceeds the file limit', async () => {
    const fake = makeFakeClient()
    const { adapter, handlerCalls } = makeAdapter(fake)
    const half = Buffer.alloc(LARK.inboundFileBytes! / 2)
    fake.setResourceGet(() => Promise.resolve(resourceWithStream(streamOf(half, half, Buffer.alloc(1)))))

    await driveInbound(adapter, mediaEvent({
      message_type: 'file',
      content: JSON.stringify({ file_key: 'fkey-1', file_name: 'big.bin' }),
    }))

    expect(handlerCalls).toHaveLength(0)
    const reply = fake.creates[0]!
    expect(reply.content).toContain('不支持超过 30MB 的文件')
  })

  it('maps an SDK resource failure onto the inboundDownloadFailed copy without calling the handler', async () => {
    const fake = makeFakeClient()
    const { adapter, handlerCalls } = makeAdapter(fake)
    fake.setResourceGet(() => Promise.reject(new Error('lark 500')))

    await driveInbound(adapter, mediaEvent())

    expect(handlerCalls).toHaveLength(0)
    expect(fake.creates).toHaveLength(1)
    expect(fake.creates[0]!.content).toContain('没能下载下来')
    expect(fake.creates[0]!.content).toContain('图片')
  })

  it('names a downloaded image with the message timestamp, 4-hex token and sniffed extension', async () => {
    const fake = makeFakeClient()
    const { adapter, handlerCalls } = makeAdapter(fake)
    const bytes = Buffer.concat([PNG_HEADER, Buffer.alloc(64)])
    fake.setResourceGet(() => Promise.resolve(resourceWithStream(streamOf(bytes))))

    await driveInbound(adapter, mediaEvent())

    const att = handlerCalls[0]!.attachments![0]!
    expect(att.fileName).toMatch(/^image-2026\d{4}-123456-[0-9a-f]{4}\.png$/)
    rmSync(att.localPath!, { force: true })
  })

  it('keeps the sender filename and octet-stream mime for a non-image attachment', async () => {
    const fake = makeFakeClient()
    const { adapter, handlerCalls } = makeAdapter(fake)
    fake.setResourceGet(() => Promise.resolve(resourceWithStream(streamOf(Buffer.from('pdf-bytes')))))

    await driveInbound(adapter, mediaEvent({
      message_type: 'file',
      content: JSON.stringify({ file_key: 'fkey-2', file_name: '报价单.pdf' }),
    }))

    const att = handlerCalls[0]!.attachments![0]!
    expect(att.type).toBe('document')
    expect(att.fileName).toBe('报价单.pdf')
    expect(att.mimeType).toBe('application/pdf')
    expect(att.fileSize).toBe(9)
    expect(att.localPath).toMatch(/lark-[0-9a-f]{16}\.pdf$/)
    rmSync(att.localPath!, { force: true })
  })
})

describe('LarkAdapter inbound drops (U2)', () => {
  it('silently drops a group-chat image: no download, no reply, no handler call', async () => {
    const fake = makeFakeClient()
    const { adapter, handlerCalls } = makeAdapter(fake)
    let resourceCalls = 0
    fake.setResourceGet(() => {
      resourceCalls += 1
      return Promise.resolve(resourceWithStream(streamOf(Buffer.from('x'))))
    })

    await driveInbound(adapter, mediaEvent({ chat_type: 'group' }))

    expect(handlerCalls).toHaveLength(0)
    expect(resourceCalls).toBe(0)
    expect(fake.creates).toHaveLength(0)
  })

  it('silently drops a group-chat file', async () => {
    const fake = makeFakeClient()
    const { adapter, handlerCalls } = makeAdapter(fake)
    fake.setResourceGet(() => Promise.resolve(resourceWithStream(streamOf(Buffer.from('x')))))

    await driveInbound(adapter, mediaEvent({
      chat_type: 'group',
      message_type: 'file',
      content: JSON.stringify({ file_key: 'fkey-3', file_name: 'a.zip' }),
    }))

    expect(handlerCalls).toHaveLength(0)
    expect(fake.creates).toHaveLength(0)
  })

  it('keeps the legacy drop for voice/video/sticker message types', async () => {
    const fake = makeFakeClient()
    const { adapter, handlerCalls } = makeAdapter(fake)
    fake.setResourceGet(() => Promise.resolve(resourceWithStream(streamOf(Buffer.from('x')))))

    await driveInbound(adapter, mediaEvent({
      message_type: 'audio',
      content: JSON.stringify({ file_key: 'akey' }),
    }))

    expect(handlerCalls).toHaveLength(0)
    expect(fake.creates).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// Outbound — size pre-check + error mapping
// ---------------------------------------------------------------------------

describe('LarkAdapter outbound media (U2)', () => {
  it('refuses an over-limit image BEFORE any SDK call', async () => {
    const fake = makeFakeClient()
    const { adapter } = makeAdapter(fake)
    const tooBig = Buffer.alloc(LARK.outboundImageBytes! + 1)

    await expectSendRejected(adapter.sendFile('oc_chat1', tooBig, 'big.png'), 'too_large')

    expect(fake.uploads).toHaveLength(0)
    expect(fake.creates).toHaveLength(0)
  })

  it('refuses an over-limit file BEFORE any SDK call', async () => {
    const fake = makeFakeClient()
    const { adapter } = makeAdapter(fake)
    const tooBig = Buffer.alloc(LARK.outboundFileBytes! + 1)

    await expectSendRejected(adapter.sendFile('oc_chat1', tooBig, 'big.zip'), 'too_large')

    expect(fake.uploads).toHaveLength(0)
    expect(fake.creates).toHaveLength(0)
  })

  it('uploads an at-limit image through the image endpoint and returns the messageId', async () => {
    const fake = makeFakeClient()
    const { adapter } = makeAdapter(fake)
    const bytes = Buffer.alloc(LARK.outboundImageBytes!)

    const sent = await adapter.sendFile('oc_chat1', bytes, 'photo.png')

    expect(sent.messageId).toBe('msg-1')
    expect(fake.uploads).toHaveLength(1)
    expect(fake.uploads[0]).toMatchObject({ kind: 'image', bytes: LARK.outboundImageBytes })
    expect(fake.creates[0]!.msgType).toBe('image')
  })

  it('uploads a non-image through the file endpoint with the sender filename and a caption follow-up', async () => {
    const fake = makeFakeClient()
    const { adapter } = makeAdapter(fake)

    const sent = await adapter.sendFile('oc_chat1', Buffer.from('doc-bytes'), '报告.pdf', '请查收')

    expect(sent.messageId).toBe('msg-1')
    expect(fake.uploads[0]).toMatchObject({ kind: 'file', fileName: '报告.pdf' })
    // First create is the file message, second is the caption text.
    expect(fake.creates[0]!.msgType).toBe('file')
    expect(fake.creates[1]!.msgType).toBe('text')
  })

  it('maps an HTTP 413 SDK rejection onto too_large', async () => {
    const fake = makeFakeClient()
    const { adapter } = makeAdapter(fake)
    fake.setUploadError(Object.assign(new Error('Request failed with status code 413'), {
      response: { status: 413, data: { code: 230013, msg: 'file size exceeds limit' } },
    }))

    await expectSendRejected(adapter.sendFile('oc_chat1', Buffer.from('x'), 'doc.pdf'), 'too_large')
  })

  it('maps an unclassified SDK rejection onto platform_rejected', async () => {
    const fake = makeFakeClient()
    const { adapter } = makeAdapter(fake)
    fake.setUploadError(Object.assign(new Error('Request failed'), {
      response: { status: 500, data: { code: 99991668, msg: 'internal error' } },
    }))

    await expectSendRejected(adapter.sendFile('oc_chat1', Buffer.from('x'), 'doc.pdf'), 'platform_rejected')
  })

  it('reports not_connected when the adapter has no client', async () => {
    const adapter = new LarkAdapter()
    await expectSendRejected(adapter.sendFile('oc_chat1', Buffer.from('x'), 'doc.pdf'), 'not_connected')
  })
})

// ---------------------------------------------------------------------------
// Pure helpers + writeFile fallback
// ---------------------------------------------------------------------------

describe('downloadLarkResourceCounted (U2 helper)', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'lark-media-test-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('keeps exactly-at-limit payloads and renames onto the sniffed extension', async () => {
    const bytes = Buffer.concat([PNG_HEADER, Buffer.alloc(32)])
    const result = await downloadLarkResourceCounted({
      fetchResource: () => Promise.resolve(resourceWithStream(streamOf(bytes))),
      limitBytes: bytes.length,
      sniffImage: true,
      fallbackName: 'whatever',
      tmpDir: dir,
    })
    expect(result.outcome).toBe('ok')
    if (result.outcome !== 'ok') return
    expect(result.size).toBe(bytes.length)
    expect(result.extension).toBe('png')
    expect(result.localPath).toMatch(/lark-[0-9a-f]{16}\.png$/)
    expect(existsSync(result.localPath)).toBe(true)
  })

  it('deletes the half-written file when the fallback writeFile lands over the limit', async () => {
    const bytes = Buffer.alloc(100)
    const result = await downloadLarkResourceCounted({
      fetchResource: () => Promise.resolve({
        writeFile: async (path: string) => {
          const { writeFileSync } = await import('node:fs')
          writeFileSync(path, bytes)
          return path
        },
      }),
      limitBytes: 99,
      sniffImage: false,
      fallbackName: 'f.bin',
      tmpDir: dir,
    })
    expect(result.outcome).toBe('too_large')
    expect(readdir(dir)).resolves.toEqual([])
  })

  it('lands download_failed and cleans up when the source stream faults mid-flight', async () => {
    let pushed = false
    const faulty = new Readable({
      read() {
        if (pushed) {
          this.destroy(new Error('socket reset'))
          return
        }
        pushed = true
        this.push(Buffer.alloc(10))
      },
    })
    const result = await downloadLarkResourceCounted({
      fetchResource: () => Promise.resolve(resourceWithStream(faulty)),
      limitBytes: 1000,
      sniffImage: true,
      fallbackName: 'x.jpg',
      tmpDir: dir,
    })
    expect(result.outcome).toBe('download_failed')
    expect(readdir(dir)).resolves.toEqual([])
  })
})

describe('naming + sniffing + chatType helpers (U2)', () => {
  it('formats image-<yyyyMMdd>-<HHmmss>-<4hex>.<ext>', () => {
    const ms = fixedCreateTimeMs()
    expect(larkImageAttachmentName(ms, 'ab12', 'png')).toMatch(/^image-2026\d{4}-123456-ab12\.png$/)
    expect(larkImageAttachmentName(ms, 'ab12', '.JPG')).toMatch(/^image-2026\d{4}-123456-ab12\.jpg$/)
    expect(larkImageAttachmentName(ms, 'ab12', '')).toMatch(/^image-2026\d{4}-123456-ab12\.jpg$/)
  })

  it('sniffs png/gif/webp/bmp and defaults to jpg', () => {
    expect(sniffImageExtension(PNG_HEADER)).toBe('png')
    expect(sniffImageExtension(Buffer.from('GIF89a....'))).toBe('gif')
    expect(sniffImageExtension(Buffer.from('RIFF1234WEBPVP8 '))).toBe('webp')
    expect(sniffImageExtension(Buffer.from('BM...'))).toBe('bmp')
    expect(sniffImageExtension(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpg')
    expect(sniffImageExtension(Buffer.alloc(0))).toBe('jpg')
  })

  it('normalizes lark chat types read-tolerantly', () => {
    expect(normalizeLarkChatType('p2p')).toBe('p2p')
    expect(normalizeLarkChatType('group')).toBe('group')
    expect(normalizeLarkChatType('meeting')).toBeUndefined()
    expect(normalizeLarkChatType(undefined)).toBeUndefined()
  })
})
