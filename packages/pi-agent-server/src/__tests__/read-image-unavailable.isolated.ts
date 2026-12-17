/**
 * POO-399 — RDIMG-05: the read tool when the image library is UNAVAILABLE
 * (the state a packaged installation reaches when its photon wasm is
 * missing, e.g. the packaging regression this card fixes).
 *
 * ISOLATED BY DESIGN — it must run as ONE file in its own process:
 *
 *   bun test ./packages/pi-agent-server/src/__tests__/read-image-unavailable.isolated.ts
 *
 * `mock.module('@silvia-odwyer/photon-node', …)` is registered before the
 * first loadPhoton() call (the plan-verified behavior on bun 1.3.14: a
 * throwing factory makes the dynamic import inside loadPhoton fail, which
 * returns null — exactly what happens when the wasm cannot be loaded).
 * Running it in the same process as other suites would either poison them
 * or observe a photon module they already loaded.
 *
 * Locked behaviors (the patch's defense-in-depth branch):
 * - a small image is shipped AS-IS (byte-budget fallback), with NO dimension
 *   note — pixel dimensions are unknowable without the library;
 * - a base64 payload just below the inline limit (4,718,592, the upstream
 *   DEFAULT_MAX_BYTES in dist/utils/image-resize.js:3-4) is direct-sent;
 * - a payload reaching the limit returns text only;
 * - the text carries the HONEST "image processing component is unavailable"
 *   message and no longer the misleading "could not be resized below …".
 *
 * Run per-file (never batched with other test files):
 * `bun test ./packages/pi-agent-server/src/__tests__/read-image-unavailable.isolated.ts`
 */

import { describe, expect, it, mock } from 'bun:test'
import { deflateSync } from 'node:zlib'
import { createReadToolDefinition } from '@mariozechner/pi-coding-agent'

// MUST run before the first loadPhoton() call in this process.
mock.module('@silvia-odwyer/photon-node', () => {
  throw new Error('POO-399 isolated test: the image processing component is simulated unavailable')
})

/** The upstream inline image byte budget (dist/utils/image-resize.js:3-4). */
const INLINE_IMAGE_MAX_BYTES = 4.5 * 1024 * 1024

interface MemoryFile {
  bytes: Buffer
  mimeType: string | null
}

type MemoryFiles = Record<string, MemoryFile>

interface ReadToolContentItem {
  type: string
  text?: string
  data?: string
  mimeType?: string
}

const MEM_ROOT = '/poo399-mem'

function memoryOperations(files: MemoryFiles) {
  return {
    readFile: async (absolutePath: string): Promise<Buffer> => {
      const file = files[absolutePath]
      if (!file) {
        throw Object.assign(new Error(`ENOENT: no such file ${absolutePath}`), { code: 'ENOENT' })
      }
      return file.bytes
    },
    access: async (absolutePath: string): Promise<void> => {
      if (!files[absolutePath]) {
        throw Object.assign(new Error(`ENOENT: no such file ${absolutePath}`), { code: 'ENOENT' })
      }
    },
    detectImageMimeType: async (absolutePath: string): Promise<string | null> =>
      files[absolutePath]?.mimeType ?? null,
  }
}

async function runRead(files: MemoryFiles, path: string): Promise<{ content: ReadToolContentItem[] }> {
  const tool = createReadToolDefinition(MEM_ROOT, {
    autoResizeImages: true,
    operations: memoryOperations(files),
  })
  const ctx = { model: undefined } as never
  return (tool.execute as (
    id: string,
    params: { path: string },
    signal: undefined,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<{ content: ReadToolContentItem[] }>)('poo399-isolated-call', { path }, undefined, undefined, ctx)
}

// Minimal PNG encoder (stdlib only) — see the sibling read-image-tool.test.ts.
const CRC32_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (const byte of bytes) c = CRC32_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([length, body, crc])
}

function makePng(width: number, height: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const stride = 1 + width * 3
  const raw = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      const at = rowStart + 1 + x * 3
      raw[at] = (x + y) % 256
      raw[at + 1] = x % 256
      raw[at + 2] = y % 256
    }
  }
  const idat = deflateSync(raw, { level: 6 })
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', new Uint8Array(0))])
}

/**
 * A raw byte count whose base64 (no padding: the count is divisible by 3)
 * has exactly `target` ASCII characters — the quantity the fallback budget
 * is measured against (`Buffer.byteLength(img.data, 'utf-8')`).
 */
function bytesWithBase64Length(target: number): number {
  expect(target % 4).toBe(0)
  const byteCount = (target / 4) * 3
  expect(Buffer.from(Buffer.alloc(byteCount, 1)).toString('base64').length).toBe(target)
  return byteCount
}

describe('read tool with the image library unavailable (POO-399, isolated)', () => {
  it('simulates the component as unavailable: loadPhoton resolves null', async () => {
    // Direct probe of the patched export on the internal module semantics:
    // the read tool's behavior below depends on this exact state.
    // The patch deliberately does NOT touch the package's .d.ts (repo code
    // never imports this export), so the runtime-only export needs the
    // unknown-bridged cast here.
    const { isImageProcessorAvailable } = await import(
      '../../../../node_modules/@mariozechner/pi-coding-agent/dist/utils/image-resize.js'
    ) as unknown as { isImageProcessorAvailable: () => Promise<boolean> }
    expect(await isImageProcessorAvailable()).toBe(false)
  })

  it('a small image is shipped AS-IS with no dimension note', async () => {
    const bytes = makePng(160, 209)
    const result = await runRead(
      { [`${MEM_ROOT}/small.png`]: { bytes, mimeType: 'image/png' } },
      `${MEM_ROOT}/small.png`,
    )
    expect(result.content).toHaveLength(2)
    const [textPart, imagePart] = result.content
    // No "[Image: …]" dimension note — the library cannot measure pixels.
    expect(textPart!.text).toBe('Read image file [image/png]')
    expect(imagePart!.type).toBe('image')
    expect(imagePart!.mimeType).toBe('image/png')
    expect(imagePart!.data).toBe(bytes.toString('base64'))
  })

  it('a payload just BELOW the inline byte budget is direct-sent (boundary)', async () => {
    const byteCount = bytesWithBase64Length(INLINE_IMAGE_MAX_BYTES - 4)
    const bytes = Buffer.alloc(byteCount, 7)
    const result = await runRead(
      { [`${MEM_ROOT}/edge-small.png`]: { bytes, mimeType: 'image/png' } },
      `${MEM_ROOT}/edge-small.png`,
    )
    expect(result.content).toHaveLength(2)
    expect(result.content[1]!.type).toBe('image')
    expect(result.content[1]!.data).toBe(bytes.toString('base64'))
    expect(result.content[0]!.text).toBe('Read image file [image/png]')
  })

  it('a payload AT the inline byte budget returns text only, with the honest message', async () => {
    const byteCount = bytesWithBase64Length(INLINE_IMAGE_MAX_BYTES)
    const bytes = Buffer.alloc(byteCount, 7)
    const result = await runRead(
      { [`${MEM_ROOT}/edge-large.png`]: { bytes, mimeType: 'image/png' } },
      `${MEM_ROOT}/edge-large.png`,
    )
    expect(result.content).toHaveLength(1)
    expect(result.content[0]!.type).toBe('text')
    // Honest wording, verbatim from the patch; the misleading old message
    // ("could not be resized below …") must NOT appear.
    expect(result.content[0]!.text).toBe(
      'Read image file [image/png]\n'
        + '[Image omitted: the image processing component is unavailable in this installation, '
        + 'so the image could not be resized to fit the inline image size limit.]',
    )
    expect(result.content[0]!.text).not.toContain('could not be resized below')
  })
})
