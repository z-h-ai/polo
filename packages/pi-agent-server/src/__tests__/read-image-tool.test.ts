/**
 * POO-399 — tool-level regression for the read tool's image path with the
 * image library AVAILABLE (RDIMG-01 small image, RDIMG-02 large resize,
 * RDIMG-06 behavioral-parity regressions).
 *
 * The image path is patched INSIDE the pinned upstream package
 * (`@mariozechner/pi-coding-agent` 0.73.1, via
 * `patches/@mariozechner__pi-coding-agent@0.73.1.patch`), so these tests
 * drive the real `createReadToolDefinition` and only replace the filesystem
 * through the tool's injectable `operations` (dist/core/tools/read.js:21-25,
 * accepted at :134) — images live in memory, nothing touches the disk, and
 * the REAL photon wasm decode/resize runs exactly as it does in production.
 *
 * Locked behaviors:
 * - small image → text + image content, image bytes identical to the input;
 * - 3000×3000 image → resized to 2000×2000, dimension note in the text;
 * - corrupt PNG (library available) → text only, VERBATIM the pre-patch
 *   message (the honest "component unavailable" message must only trigger
 *   when the library itself is down — covered by the isolated sibling test);
 * - text file / non-image binary → byte-for-byte the original text path;
 * - non-vision model → the pre-existing omission notice is appended as before.
 *
 * Run per-file: `bun test packages/pi-agent-server/src/__tests__/read-image-tool.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { createReadToolDefinition } from '@mariozechner/pi-coding-agent'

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

/** In-memory `operations` injection — the tool never touches the real disk. */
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

async function runRead(
  files: MemoryFiles,
  args: { path: string; offset?: number; limit?: number },
  model?: { input: string[] },
): Promise<{ content: ReadToolContentItem[]; details?: unknown }> {
  const tool = createReadToolDefinition(MEM_ROOT, {
    autoResizeImages: true,
    operations: memoryOperations(files),
  })
  // execute(_toolCallId, params, signal, onUpdate, ctx) — the implementation
  // only reads ctx?.model for the non-vision notice.
  const ctx = { model } as never
  return (tool.execute as (
    id: string,
    params: { path: string; offset?: number; limit?: number },
    signal: undefined,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<{ content: ReadToolContentItem[]; details?: unknown }>)(
    'poo399-test-call',
    args,
    undefined,
    undefined,
    ctx,
  )
}

// ---------------------------------------------------------------------------
// Minimal PNG encoder (stdlib only) so the tests feed REAL decodable images
// to the photon wasm without shipping binary fixtures.
// ---------------------------------------------------------------------------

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

/** A valid 8-bit RGB PNG of the requested size, filled with a fixed pattern. */
function makePng(width: number, height: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type: RGB
  const stride = 1 + width * 3
  const raw = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride
    raw[rowStart] = 0 // filter: none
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

describe('read tool image path with the image library available (POO-399)', () => {
  it('a small image comes back as text + image content, image bytes identical to the input', async () => {
    const bytes = makePng(160, 209)
    const result = await runRead(
      { [`${MEM_ROOT}/small.png`]: { bytes, mimeType: 'image/png' } },
      { path: `${MEM_ROOT}/small.png` },
    )
    expect(result.content).toHaveLength(2)
    const [textPart, imagePart] = result.content
    expect(textPart!.type).toBe('text')
    expect(textPart!.text).toBe('Read image file [image/png]')
    expect(imagePart!.type).toBe('image')
    expect(imagePart!.mimeType).toBe('image/png')
    // The library is available and the image fits every limit: shipped AS-IS.
    expect(imagePart!.data).toBe(bytes.toString('base64'))
  })

  it('a 3000x3000 image is resized to 2000x2000 and carries the dimension note', async () => {
    const bytes = makePng(3000, 3000)
    const result = await runRead(
      { [`${MEM_ROOT}/large.png`]: { bytes, mimeType: 'image/png' } },
      { path: `${MEM_ROOT}/large.png` },
    )
    expect(result.content).toHaveLength(2)
    const [textPart, imagePart] = result.content
    expect(textPart!.type).toBe('text')
    // Upstream re-encodes as the smaller of PNG/JPEG, so the exact container
    // is its choice; the contract is the dimension note (RDIMG-02).
    expect(textPart!.text!.startsWith('Read image file [image/')).toBe(true)
    expect(textPart!.text).toContain(
      '[Image: original 3000x3000, displayed at 2000x2000. Multiply coordinates by 1.50 to map to original image.]',
    )
    expect(imagePart!.type).toBe('image')
    const reportedMime = textPart!.text!.split('\n')[0]!.slice('Read image file ['.length, -1)
    expect(imagePart!.mimeType).toBe(reportedMime)
    expect(imagePart!.data).toBeDefined()
    // The resize must actually have happened, not a bypass.
    expect(imagePart!.data!.length).toBeLessThan(bytes.toString('base64').length)
    expect(Buffer.from(imagePart!.data!, 'base64').length).toBeGreaterThan(0)
  }, 60000)

  it('a corrupt PNG with the library available returns text only, VERBATIM the pre-patch message', async () => {
    // PNG magic bytes followed by garbage: the injected detector still flags
    // it image/png, photon's decoder throws, resizeImage → null.
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04, 0x05])
    const result = await runRead(
      { [`${MEM_ROOT}/corrupt.png`]: { bytes, mimeType: 'image/png' } },
      { path: `${MEM_ROOT}/corrupt.png` },
    )
    expect(result.content).toHaveLength(1)
    expect(result.content[0]!.type).toBe('text')
    // RDIMG-06: the honest-unavailable message is reserved for a DOWN
    // library; a corrupt image with a WORKING library keeps the original
    // wording byte-for-byte (patch branch: isImageProcessorAvailable → true).
    expect(result.content[0]!.text).toBe(
      'Read image file [image/png]\n[Image omitted: could not be resized below the inline image size limit.]',
    )
  })

  it('a text file returns exactly what the original text path computes', async () => {
    const bytes = Buffer.from('alpha\nbeta\ngamma\n', 'utf-8')
    const result = await runRead(
      { [`${MEM_ROOT}/notes.txt`]: { bytes, mimeType: null } },
      { path: `${MEM_ROOT}/notes.txt` },
    )
    // No truncation at this size: truncateHead passes the content through,
    // which is precisely what the untouched text branch emits.
    expect(result.content).toEqual([{ type: 'text', text: 'alpha\nbeta\ngamma\n' }])
  })

  it('a non-image binary returns exactly what the original text path computes', async () => {
    const bytes = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x7f])
    const result = await runRead(
      { [`${MEM_ROOT}/blob.bin`]: { bytes, mimeType: null } },
      { path: `${MEM_ROOT}/blob.bin` },
    )
    // The text branch reads the buffer as utf-8 — byte-identical passthrough.
    expect(result.content).toEqual([{ type: 'text', text: bytes.toString('utf-8') }])
  })

  it('a non-vision model still gets the pre-existing omission notice appended', async () => {
    const bytes = makePng(160, 209)
    const result = await runRead(
      { [`${MEM_ROOT}/small.png`]: { bytes, mimeType: 'image/png' } },
      { path: `${MEM_ROOT}/small.png` },
      { input: ['text'] },
    )
    expect(result.content).toHaveLength(2)
    expect(result.content[0]!.text).toBe(
      'Read image file [image/png]\n'
        + '[Current model does not support images. The image will be omitted from this request.]',
    )
    expect(result.content[1]!.type).toBe('image')
  })

  it('a vision model gets no omission notice', async () => {
    const bytes = makePng(160, 209)
    const result = await runRead(
      { [`${MEM_ROOT}/small.png`]: { bytes, mimeType: 'image/png' } },
      { path: `${MEM_ROOT}/small.png` },
      { input: ['text', 'image'] },
    )
    expect(result.content[0]!.text).toBe('Read image file [image/png]')
    expect(result.content.join('')).not.toContain('Current model does not support images')
  })

  it('the byte budget the boundary tests rely on equals the upstream DEFAULT_MAX_BYTES', () => {
    // Guards the boundary tests in read-image-unavailable.isolated.ts against
    // a silent upstream change of DEFAULT_MAX_BYTES. The package does NOT
    // export the constant, so read it out of the installed dist source
    // (dist/utils/image-resize.js:3-4) — the value the runtime actually uses.
    const source = readFileSync(
      join(
        import.meta.dir,
        '..',
        '..',
        '..',
        '..',
        'node_modules',
        '@mariozechner',
        'pi-coding-agent',
        'dist',
        'utils',
        'image-resize.js',
      ),
      'utf-8',
    )
    const match = /const DEFAULT_MAX_BYTES\s*=\s*([\d.\s*()+-]+);/.exec(source)
    if (!match) {
      throw new Error(
        'DEFAULT_MAX_BYTES not found in the installed pi-coding-agent dist/utils/image-resize.js — re-derive the byte-budget guard in the tests',
      )
    }
    // The upstream initializer is a numeric expression (e.g. `4.5 * 1024 * 1024`);
    // multiply its factors. Any factor that stops being a plain number yields
    // NaN and fails the comparison loudly.
    const upstreamMaxBytes = match[1]!
      .split('*')
      .map((factor) => Number(factor.trim()))
      .reduce((product, factor) => product * factor)
    expect(upstreamMaxBytes).toBe(4_718_592)
  })
})
