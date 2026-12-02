/**
 * POO-242: The 5 controlled host proxy tools exposed to `app-sandbox` sessions:
 *   1. `polo_image_generate`
 *   2. `polo_image_batch`
 *   3. `polo_image_crop`
 *   4. `polo_preview_screenshot`
 *   5. `polo_publish_airdrop`
 *
 * Every file path argument is strictly resolved inside the session's `projectDir`
 * within `AppSdkStorage`. No shell, Python/Pillow, Playwright, or external network
 * access is ever required or permitted.
 */
import { Buffer } from 'node:buffer'
import { constants as fsConstants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { extname, join, relative, resolve, sep } from 'node:path'
import { deflateSync, inflateSync } from 'node:zlib'
import {
  PUBLISH_MAX_FILE_BYTES,
  validImageBatchInput,
  validImageGenerateInput,
  validStoragePath,
} from '../../../../packages/sdk/src/protocol'
import type {
  AppSandboxHostToolName,
  ImageBatchItem,
  ImageGenerateWireInput,
  PublishFile,
} from '../../../../packages/sdk/src/protocol'
import {
  AppSdkImageError,
  AppSdkImageService,
  DEFAULT_IMAGE_MODEL,
  detectImageDimensions,
  type ImageGenerateDispatcher,
} from './app-sdk-image'
import { AppSdkPublishError } from './app-sdk-publish'
import { AppSdkStorage, AppSdkStorageError, STORAGE_MAX_WRITE_BYTES } from './app-sdk-storage'
import type { AppSdkPublishPort } from './app-sdk-bridge'

export interface HostProxyToolDefinition {
  name: string
  hostToolKey: Exclude<AppSandboxHostToolName, 'file_sandbox'>
  description: string
  inputSchema: Record<string, unknown>
}

export interface ImageCropRequest {
  bytes: Uint8Array
  box: { x: number; y: number; width: number; height: number }
  scale?: number
}

export interface ImageCropResult {
  pngBytes: Uint8Array
  width: number
  height: number
}

export type ImageCropAdapter = (request: ImageCropRequest) => Promise<ImageCropResult>

export interface PreviewCaptureRequest {
  projectRootDir: string
  entryPath: string
  viewport: 'desktop' | 'mobile'
  width: number
  height: number
  signal: AbortSignal
}

export interface PreviewCaptureResult {
  pngBytes: Uint8Array
  consoleErrors: string[]
  pageErrors: string[]
  failedRequests: string[]
  horizontalOverflow: boolean
}

export type PreviewCaptureAdapter = (request: PreviewCaptureRequest) => Promise<PreviewCaptureResult>

export interface HostSessionToolsContext {
  accountId: string
  projectDir: string
  /** Absolute physical directory corresponding to `projectDir` inside the sandbox. */
  projectRootDir: string
  storage: AppSdkStorage
  imageService: AppSdkImageService
  dispatchImage?: ImageGenerateDispatcher
  publish?: AppSdkPublishPort
  cropImage?: ImageCropAdapter
  capturePreview?: PreviewCaptureAdapter
}

export interface HostProxyToolExecutionResult {
  ok: boolean
  content: string
}

const HOST_TOOL_NAME_MAP: Record<Exclude<AppSandboxHostToolName, 'file_sandbox'>, string> = {
  image_generate: 'polo_image_generate',
  image_batch: 'polo_image_batch',
  image_crop: 'polo_image_crop',
  preview_screenshot: 'polo_preview_screenshot',
  publish_airdrop: 'polo_publish_airdrop',
}

export const ALL_HOST_PROXY_TOOL_DEFS: readonly HostProxyToolDefinition[] = [
  {
    name: 'polo_image_generate',
    hostToolKey: 'image_generate',
    description: 'Generate a single image (or reference-guided revision) into the project sandbox and return its relative path and metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Image generation prompt (1..8000 bytes).' },
        model: { type: 'string', description: `Image model id (default: ${DEFAULT_IMAGE_MODEL}).` },
        size: { type: 'string', description: 'Dimensions WxH (128..4096 each), e.g. "1024x1024".' },
        n: { type: 'integer', minimum: 1, maximum: 4, description: 'Number of images (1..4).' },
        referenceImagePaths: { type: 'array', items: { type: 'string' }, maxItems: 4, description: 'Up to 4 project-relative reference image paths.' },
        outputDir: { type: 'string', description: 'Project-relative output directory (default: "assets").' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'polo_image_batch',
    hostToolKey: 'image_batch',
    description: 'Batch-generate 1..20 images into the project sandbox in one call with per-item fault isolation. Never retries automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              prompt: { type: 'string' },
              model: { type: 'string' },
              size: { type: 'string' },
              n: { type: 'integer', minimum: 1, maximum: 4 },
              referenceImagePaths: { type: 'array', items: { type: 'string' }, maxItems: 4 },
              outputDir: { type: 'string' },
            },
            required: ['prompt'],
            additionalProperties: false,
          },
        },
        model: { type: 'string', description: `Default model for batch items (default: ${DEFAULT_IMAGE_MODEL}).` },
      },
      required: ['items'],
      additionalProperties: false,
    },
  },
  {
    name: 'polo_image_crop',
    hostToolKey: 'image_crop',
    description: 'Crop a rectangular region from a sandbox image (and optionally scale) and write a PNG file inside the project sandbox.',
    inputSchema: {
      type: 'object',
      properties: {
        srcPath: { type: 'string', description: 'Project-relative source image path.' },
        box: {
          type: 'object',
          properties: {
            x: { type: 'number', minimum: 0 },
            y: { type: 'number', minimum: 0 },
            width: { type: 'number', exclusiveMinimum: 0 },
            height: { type: 'number', exclusiveMinimum: 0 },
            w: { type: 'number', exclusiveMinimum: 0 },
            h: { type: 'number', exclusiveMinimum: 0 },
          },
          required: ['x', 'y'],
        },
        outPath: { type: 'string', description: 'Project-relative output PNG path.' },
        scale: { type: 'number', exclusiveMinimum: 0, maximum: 4, description: 'Optional resize scale factor (0..4].' },
      },
      required: ['srcPath', 'box', 'outPath'],
      additionalProperties: false,
    },
  },
  {
    name: 'polo_preview_screenshot',
    hostToolKey: 'preview_screenshot',
    description: 'Render the local project in an isolated offscreen preview (desktop 1440x900 or mobile 390x844), save a PNG screenshot, and report console/page/network errors and horizontal overflow.',
    inputSchema: {
      type: 'object',
      properties: {
        entryPath: { type: 'string', description: 'Project-relative HTML entry path (default: "index.html").' },
        viewport: { type: 'string', enum: ['desktop', 'mobile'], description: 'Preview viewport preset (default: "desktop").' },
        outPath: { type: 'string', description: 'Project-relative output PNG path (default: "verify/preview-<viewport>.png").' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'polo_publish_airdrop',
    hostToolKey: 'publish_airdrop',
    description: 'Package and deploy static text and binary assets from the project sandbox to Polo AirDrop, optionally reusing projectId and verifying the published URL.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Project display name / slug hint.' },
        projectDir: { type: 'string', description: 'Optional subdirectory inside the session projectDir to publish (e.g. "dist").' },
        projectId: { type: 'string', description: 'Existing AirDrop projectId to update in place.' },
        verifyUrl: { type: 'boolean', description: 'Probe the deployed URL after upload (default: true).' },
        includeDirs: { type: 'array', items: { type: 'string' }, description: 'Optional normally-skipped directories (such as "design" or "verify") to include.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
]

export function selectHostProxyToolDefs(
  enabledHostTools?: readonly AppSandboxHostToolName[],
): HostProxyToolDefinition[] {
  if (!enabledHostTools) return [...ALL_HOST_PROXY_TOOL_DEFS]
  const allowedNames = new Set<string>()
  for (const key of enabledHostTools) {
    if (key !== 'file_sandbox') allowedNames.add(HOST_TOOL_NAME_MAP[key])
  }
  return ALL_HOST_PROXY_TOOL_DEFS.filter(def => allowedNames.has(def.name))
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

function normalizeRelativeProjectPath(raw: string): string | null {
  let trimmed = raw.trim()
  if (trimmed.startsWith('./')) trimmed = trimmed.slice(2)
  if (trimmed.endsWith('/')) trimmed = trimmed.slice(0, -1)
  if (!trimmed || !validStoragePath(trimmed)) return null
  return trimmed
}

/** Resolves a project-relative path into an AppSdkStorage path strictly scoped inside `projectDir`. */
export function resolveScopedStoragePath(projectDir: string, rawRelPath: unknown): string {
  if (typeof rawRelPath !== 'string') {
    throw new AppSdkStorageError('storage_path_invalid', 'path must be a string')
  }
  const normalized = normalizeRelativeProjectPath(rawRelPath)
  if (!normalized) {
    throw new AppSdkStorageError('storage_path_invalid', 'path escapes or violates sandbox rules')
  }
  const full = projectDir ? `${projectDir}/${normalized}` : normalized
  if (!validStoragePath(full)) {
    throw new AppSdkStorageError('storage_path_invalid', 'scoped path exceeds storage bounds')
  }
  return full
}

function resolveScopedOutputDir(projectDir: string, rawDir: unknown, fallback: string): string {
  if (rawDir === undefined || rawDir === '') {
    return projectDir ? `${projectDir}/${fallback}` : fallback
  }
  if (typeof rawDir !== 'string') {
    throw new AppSdkStorageError('storage_path_invalid', 'outputDir must be a string')
  }
  let trimmed = rawDir.trim()
  if (trimmed === '.' || trimmed === './') {
    return projectDir || fallback
  }
  if (trimmed.startsWith('./')) trimmed = trimmed.slice(2)
  if (trimmed.endsWith('/')) trimmed = trimmed.slice(0, -1)
  if (!validStoragePath(trimmed)) {
    throw new AppSdkStorageError('storage_path_invalid', 'invalid outputDir')
  }
  const full = projectDir ? `${projectDir}/${trimmed}` : trimmed
  if (!validStoragePath(full)) {
    throw new AppSdkStorageError('storage_path_invalid', 'scoped outputDir exceeds storage bounds')
  }
  return full
}

export function stripProjectDirPrefix(projectDir: string, storagePath: string): string {
  if (!projectDir) return storagePath
  const prefix = `${projectDir}/`
  return storagePath.startsWith(prefix) ? storagePath.slice(prefix.length) : storagePath
}

// ---- Pure-JS PNG crop fallback (zero external dependencies; used when Electron nativeImage is unavailable) ----

const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[i] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length)
  const view = new DataView(chunk.buffer)
  view.setUint32(0, data.length, false)
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i)
  chunk.set(data, 8)
  const crc = crc32(chunk.subarray(4, 8 + data.length))
  view.setUint32(8 + data.length, crc, false)
  return chunk
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/** Encodes raw 8-bit RGBA pixels into a valid PNG buffer. Exported for test fixtures as well. */
export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const stride = width * 4
  const raw = new Uint8Array((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0 // Filter type 0 (None)
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1)
  }
  const ihdr = new Uint8Array(13)
  const view = new DataView(ihdr.buffer)
  view.setUint32(0, width, false)
  view.setUint32(4, height, false)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const idat = new Uint8Array(deflateSync(raw))
  const parts = [
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', new Uint8Array(0)),
  ]
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) { out.set(part, offset); offset += part.length }
  return out
}

/** Decodes an 8-bit RGB or RGBA non-interlaced PNG buffer into RGBA pixels. */
export function decodeRgbaPng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  if (bytes.byteLength < 33) throw new Error('PNG buffer too small')
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error('Invalid PNG signature')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 8
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0
  const idatChunks: Uint8Array[] = []
  while (offset + 12 <= bytes.byteLength) {
    const length = view.getUint32(offset, false)
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > bytes.byteLength) throw new Error('Truncated PNG chunk')
    const data = bytes.subarray(dataStart, dataEnd)
    if (type === 'IHDR') {
      width = view.getUint32(dataStart, false)
      height = view.getUint32(dataStart + 4, false)
      bitDepth = data[8]!
      colorType = data[9]!
      interlace = data[12]!
    } else if (type === 'IDAT') {
      idatChunks.push(data)
    } else if (type === 'IEND') {
      break
    }
    offset = dataEnd + 4
  }
  if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace})`)
  }
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const compressedLen = idatChunks.reduce((s, c) => s + c.byteLength, 0)
  const compressed = new Uint8Array(compressedLen)
  let cOff = 0
  for (const c of idatChunks) { compressed.set(c, cOff); cOff += c.byteLength }
  const inflated = new Uint8Array(inflateSync(compressed))
  const scanlineBytes = stride + 1
  if (inflated.byteLength < scanlineBytes * height) throw new Error('Decompressed PNG data truncated')

  const recon = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * scanlineBytes]!
    const srcRow = y * scanlineBytes + 1
    const dstRow = y * stride
    for (let x = 0; x < stride; x++) {
      const rawByte = inflated[srcRow + x]!
      const left = x >= bpp ? recon[dstRow + x - bpp]! : 0
      const up = y > 0 ? recon[dstRow - stride + x]! : 0
      const upLeft = (x >= bpp && y > 0) ? recon[dstRow - stride + x - bpp]! : 0
      let val: number
      if (filter === 0) val = rawByte
      else if (filter === 1) val = (rawByte + left) & 0xff
      else if (filter === 2) val = (rawByte + up) & 0xff
      else if (filter === 3) val = (rawByte + ((left + up) >> 1)) & 0xff
      else if (filter === 4) val = (rawByte + paethPredictor(left, up, upLeft)) & 0xff
      else throw new Error(`Unsupported PNG filter ${filter}`)
      recon[dstRow + x] = val
    }
  }

  const rgba = new Uint8Array(width * height * 4)
  if (bpp === 4) {
    rgba.set(recon)
  } else {
    for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
      rgba[j] = recon[i]!
      rgba[j + 1] = recon[i + 1]!
      rgba[j + 2] = recon[i + 2]!
      rgba[j + 3] = 255
    }
  }
  return { width, height, rgba }
}

/** Pure-Node PNG crop & nearest-neighbor scale adapter (usable in non-Electron `bun test`). */
export const cropPngPureNode: ImageCropAdapter = async ({ bytes, box, scale = 1 }) => {
  const { width: srcW, height: srcH, rgba } = decodeRgbaPng(bytes)
  const x = Math.floor(box.x)
  const y = Math.floor(box.y)
  const w = Math.min(Math.round(box.width), srcW - x)
  const h = Math.min(Math.round(box.height), srcH - y)
  if (x < 0 || y < 0 || x >= srcW || y >= srcH || w <= 0 || h <= 0) {
    throw new AppSdkImageError('image_invalid_input', 'crop box is out of image bounds')
  }
  const cropped = new Uint8Array(w * h * 4)
  for (let row = 0; row < h; row++) {
    const srcStart = ((y + row) * srcW + x) * 4
    cropped.set(rgba.subarray(srcStart, srcStart + w * 4), row * w * 4)
  }
  let outW = w
  let outH = h
  let outPixels = cropped
  if (scale !== 1) {
    outW = Math.max(1, Math.round(w * scale))
    outH = Math.max(1, Math.round(h * scale))
    outPixels = new Uint8Array(outW * outH * 4)
    for (let oy = 0; oy < outH; oy++) {
      const sy = Math.min(h - 1, Math.floor((oy * h) / outH))
      for (let ox = 0; ox < outW; ox++) {
        const sx = Math.min(w - 1, Math.floor((ox * w) / outW))
        const si = (sy * w + sx) * 4
        const di = (oy * outW + ox) * 4
        outPixels[di] = cropped[si]!
        outPixels[di + 1] = cropped[si + 1]!
        outPixels[di + 2] = cropped[si + 2]!
        outPixels[di + 3] = cropped[si + 3]!
      }
    }
  }
  return { pngBytes: encodeRgbaPng(outW, outH, outPixels), width: outW, height: outH }
}

/** Production Electron `nativeImage` cropper (zero Python/Pillow dependency). */
export async function cropWithElectronNativeImage(request: ImageCropRequest): Promise<ImageCropResult> {
  const electron = await import('electron')
  const img = electron.nativeImage.createFromBuffer(Buffer.from(request.bytes))
  if (img.isEmpty()) throw new AppSdkImageError('image_failed', 'unable to decode source image')
  const size = img.getSize()
  const x = Math.floor(request.box.x)
  const y = Math.floor(request.box.y)
  const width = Math.min(Math.round(request.box.width), size.width - x)
  const height = Math.min(Math.round(request.box.height), size.height - y)
  if (x < 0 || y < 0 || x >= size.width || y >= size.height || width <= 0 || height <= 0) {
    throw new AppSdkImageError('image_invalid_input', 'crop box is out of image bounds')
  }
  let out = img.crop({ x, y, width, height })
  const scale = request.scale ?? 1
  if (scale !== 1) {
    const targetW = Math.max(1, Math.round(width * scale))
    const targetH = Math.max(1, Math.round(height * scale))
    out = out.resize({ width: targetW, height: targetH })
  }
  const finalSize = out.getSize()
  const pngBuffer = out.toPNG()
  return {
    pngBytes: new Uint8Array(pngBuffer.buffer, pngBuffer.byteOffset, pngBuffer.byteLength),
    width: finalSize.width,
    height: finalSize.height,
  }
}

// ---- Loopback static preview server + offscreen Electron BrowserWindow capturer ----

const PREVIEW_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
}

const READ_ONLY_NOFOLLOW = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)

/**
 * Ephemeral `127.0.0.1` static HTTP server strictly jailed to `projectRootDir`.
 * Refuses `..`, dot-segments, and symbolic links on every component.
 */
export async function startSandboxStaticServer(projectRootDir: string): Promise<{
  origin: string
  close: () => Promise<void>
}> {
  const realRoot = await realpath(projectRootDir)
  const server: Server = createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405)
        res.end()
        return
      }
      let pathname = decodeURIComponent(reqUrl.pathname)
      if (pathname === '/' || pathname === '') pathname = '/index.html'
      if (pathname.endsWith('/')) pathname += 'index.html'
      const relPath = pathname.replace(/^\/+/, '')
      if (!validStoragePath(relPath)) {
        res.writeHead(403)
        res.end('Forbidden')
        return
      }
      const target = resolve(realRoot, relPath)
      if (target !== realRoot && !target.startsWith(realRoot + sep)) {
        res.writeHead(403)
        res.end('Forbidden')
        return
      }
      // Walk segments and reject any symlink component.
      const segments = relative(realRoot, target).split(sep).filter(Boolean)
      let current = realRoot
      for (const seg of segments) {
        current = join(current, seg)
        const st = await lstat(current)
        if (st.isSymbolicLink()) {
          res.writeHead(403)
          res.end('Forbidden')
          return
        }
      }
      const finalStat = await lstat(target)
      if (!finalStat.isFile()) {
        res.writeHead(404)
        res.end('Not found')
        return
      }
      const handle = await open(target, READ_ONLY_NOFOLLOW)
      let data: Uint8Array
      try { data = await handle.readFile() } finally { await handle.close() }
      const contentType = PREVIEW_MIME_TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream'
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': String(data.byteLength),
        'Cache-Control': 'no-store',
      })
      if (req.method === 'HEAD') res.end()
      else res.end(Buffer.from(data))
    } catch {
      res.writeHead(404)
      res.end('Not found')
    }
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectListen)
      resolveListen()
    })
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    server.close()
    throw new Error('Failed to bind sandbox static preview server')
  }
  let closePromise: Promise<void> | undefined
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => (closePromise ??= new Promise<void>(resolveClose => {
      server.close(() => resolveClose())
      server.closeAllConnections?.()
    })),
  }
}

export interface PreviewCaptureElectronDeps {
  BrowserWindow?: typeof import('electron').BrowserWindow
}

/** Production offscreen Electron BrowserWindow preview screenshot capturer (zero Playwright dependency). */
export async function capturePreviewWithElectron(
  request: PreviewCaptureRequest,
  deps?: PreviewCaptureElectronDeps,
): Promise<PreviewCaptureResult> {
  if (request.signal.aborted) {
    throw new Error('request_cancelled')
  }
  const BrowserWindowCtor = deps?.BrowserWindow ?? (await import('electron')).BrowserWindow
  if (request.signal.aborted) {
    throw new Error('request_cancelled')
  }
  const { origin, close } = await startSandboxStaticServer(request.projectRootDir)
  if (request.signal.aborted) {
    await close()
    throw new Error('request_cancelled')
  }
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  const failedRequests: string[] = []

  const partition = `temp-app-preview-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const win = new BrowserWindowCtor({
    show: false,
    width: request.width,
    height: request.height,
    useContentSize: true,
    webPreferences: {
      partition,
      offscreen: true,
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
    },
  })

  let rejectAbort!: (err: Error) => void
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject
  })
  abortPromise.catch(() => {})

  let settleTimer: ReturnType<typeof setTimeout> | undefined
  const onAbort = () => {
    if (settleTimer !== undefined) {
      clearTimeout(settleTimer)
      settleTimer = undefined
    }
    if (!win.isDestroyed()) {
      try { win.destroy() } catch { /* Best-effort teardown on abort. */ }
    }
    void close().catch(() => {})
    rejectAbort(new Error('request_cancelled'))
  }
  request.signal.addEventListener('abort', onAbort, { once: true })

  const raceAbort = <T>(promise: Promise<T>): Promise<T> => {
    if (request.signal.aborted) {
      promise.catch(() => {})
      return Promise.reject(new Error('request_cancelled'))
    }
    promise.catch(() => {})
    return Promise.race([promise, abortPromise])
  }

  try {
    if (request.signal.aborted) {
      throw new Error('request_cancelled')
    }
    const ses = win.webContents.session
    // Block every non-loopback external request so offscreen previews never exfiltrate data.
    ses.webRequest.onBeforeRequest((details, callback) => {
      const url = details.url
      const allowed = url.startsWith(`${origin}/`) || url === origin || url.startsWith('data:') || url.startsWith('blob:')
      if (!allowed) {
        failedRequests.push(`blocked external request: ${url}`)
        callback({ cancel: true })
        return
      }
      callback({})
    })
    ses.webRequest.onCompleted(details => {
      if (details.statusCode >= 400) {
        failedRequests.push(`HTTP ${details.statusCode} ${details.url}`)
      }
    })
    ses.webRequest.onErrorOccurred(details => {
      if (details.error !== 'net::ERR_BLOCKED_BY_CLIENT') {
        failedRequests.push(`${details.error} ${details.url}`)
      }
    })

    // Deny all popup / window.open attempts and cross-origin navigations.
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event, url) => {
      const allowed = url === origin || url.startsWith(`${origin}/`)
      if (!allowed) {
        event.preventDefault()
        failedRequests.push(`blocked navigation: ${url}`)
      }
    })

    win.webContents.on('console-message', (_event, level, message) => {
      // Electron console-message levels: 0=verbose, 1=info, 2=warning, 3=error
      if (level >= 3) consoleErrors.push(message)
    })
    win.webContents.on('render-process-gone', (_event, details) => {
      pageErrors.push(`render-process-gone: ${details.reason}`)
    })

    const targetUrl = `${origin}/${request.entryPath.replace(/^\/+/, '')}`
    await raceAbort(win.loadURL(targetUrl))

    // Allow fonts/layout/microtasks to settle briefly before measuring & capturing.
    await raceAbort(new Promise<void>(resolveWait => {
      settleTimer = setTimeout(() => {
        settleTimer = undefined
        resolveWait()
      }, 250)
    }))

    let horizontalOverflow = false
    try {
      const inspection = await raceAbort(win.webContents.executeJavaScript(`(() => {
        const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
        return { overflow };
      })()`, true)) as { overflow?: boolean }
      horizontalOverflow = Boolean(inspection?.overflow)
    } catch (error) {
      if (request.signal.aborted) throw error
      pageErrors.push(`inspection error: ${error instanceof Error ? error.message : String(error)}`)
    }

    const image = await raceAbort(win.webContents.capturePage())
    const pngBuffer = image.toPNG()
    return {
      pngBytes: new Uint8Array(pngBuffer.buffer, pngBuffer.byteOffset, pngBuffer.byteLength),
      consoleErrors,
      pageErrors,
      failedRequests,
      horizontalOverflow,
    }
  } finally {
    if (settleTimer !== undefined) {
      clearTimeout(settleTimer)
      settleTimer = undefined
    }
    request.signal.removeEventListener('abort', onAbort)
    if (!win.isDestroyed()) win.destroy()
    await close().catch(() => {})
  }
}

// ---- Tool Execution Dispatcher ----

const DEFAULT_PUBLISH_SKIP_DIRS = new Set(['design', 'verify', 'node_modules'])

async function collectPublishFiles(
  storage: AppSdkStorage,
  scanRootStorageDir: string,
  includeDirs: Set<string>,
): Promise<PublishFile[]> {
  const files: PublishFile[] = []
  const walk = async (relPrefix: string, isTopLevel: boolean): Promise<void> => {
    const storageListPath = scanRootStorageDir
      ? (relPrefix ? `${scanRootStorageDir}/${relPrefix}` : scanRootStorageDir)
      : relPrefix
    const listed = await storage.list(storageListPath)
    for (const entry of listed.entries) {
      if (entry.path.startsWith('.')) continue
      if (entry.kind === 'dir') {
        if (isTopLevel && DEFAULT_PUBLISH_SKIP_DIRS.has(entry.path) && !includeDirs.has(entry.path)) {
          continue
        }
        const nextPrefix = relPrefix ? `${relPrefix}/${entry.path}` : entry.path
        await walk(nextPrefix, false)
      } else {
        const deployPath = relPrefix ? `${relPrefix}/${entry.path}` : entry.path
        const fullStoragePath = scanRootStorageDir ? `${scanRootStorageDir}/${deployPath}` : deployPath
        files.push({ path: deployPath, storagePath: fullStoragePath })
      }
    }
  }
  await walk('', true)
  return files
}

export async function executeHostProxyTool(
  toolName: string,
  rawArgs: Record<string, unknown>,
  ctx: HostSessionToolsContext,
  signal: AbortSignal,
): Promise<HostProxyToolExecutionResult> {
  const args = isRecord(rawArgs) ? rawArgs : {}
  try {
    switch (toolName) {
      case 'polo_image_generate': {
        if (!ctx.dispatchImage) {
          return { ok: false, content: JSON.stringify({ error: 'image_unavailable', message: 'Image generation is not available in this session' }) }
        }
        const outputDir = resolveScopedOutputDir(ctx.projectDir, args.outputDir, 'assets')
        const referenceImagePaths = Array.isArray(args.referenceImagePaths)
          ? args.referenceImagePaths.map(p => resolveScopedStoragePath(ctx.projectDir, p))
          : undefined
        const wireInput: ImageGenerateWireInput = {
          prompt: String(args.prompt ?? ''),
          model: typeof args.model === 'string' && args.model ? args.model : DEFAULT_IMAGE_MODEL,
          ...(typeof args.size === 'string' ? { size: args.size as `${number}x${number}` } : {}),
          ...(typeof args.n === 'number' ? { n: args.n } : {}),
          ...(referenceImagePaths && referenceImagePaths.length > 0 ? { referenceImagePaths } : {}),
          outputDir,
        }
        if (!validImageGenerateInput(wireInput)) {
          return { ok: false, content: JSON.stringify({ error: 'image_invalid_input', message: 'Invalid image generation arguments' }) }
        }
        const generated = await ctx.imageService.generate(wireInput, {
          storage: ctx.storage,
          dispatch: ctx.dispatchImage,
          signal,
        })
        return {
          ok: true,
          content: JSON.stringify({
            path: stripProjectDirPrefix(ctx.projectDir, generated.path),
            mimeType: generated.mimeType,
            bytes: generated.bytes,
            ...(generated.width !== undefined ? { width: generated.width } : {}),
            ...(generated.height !== undefined ? { height: generated.height } : {}),
            ...(generated.allImages ? {
              allImages: generated.allImages.map(img => ({
                ...img,
                path: stripProjectDirPrefix(ctx.projectDir, img.path),
              })),
            } : {}),
            requestId: generated.requestId,
            settlement: generated.settlement,
          }),
        }
      }

      case 'polo_image_batch': {
        if (!ctx.dispatchImage) {
          return { ok: false, content: JSON.stringify({ error: 'image_unavailable', message: 'Image batch generation is not available in this session' }) }
        }
        if (!Array.isArray(args.items) || args.items.length < 1 || args.items.length > 20) {
          return { ok: false, content: JSON.stringify({ error: 'image_invalid_input', message: 'items must be an array of 1..20 entries' }) }
        }
        const batchModel = typeof args.model === 'string' && args.model ? args.model : DEFAULT_IMAGE_MODEL
        const mappedItems: ImageBatchItem[] = args.items.map(rawItem => {
          const item = isRecord(rawItem) ? rawItem : {}
          const outputDir = resolveScopedOutputDir(ctx.projectDir, item.outputDir, 'assets')
          const referenceImagePaths = Array.isArray(item.referenceImagePaths)
            ? item.referenceImagePaths.map(p => resolveScopedStoragePath(ctx.projectDir, p))
            : undefined
          return {
            prompt: String(item.prompt ?? ''),
            ...(typeof item.model === 'string' && item.model ? { model: item.model } : {}),
            ...(typeof item.size === 'string' ? { size: item.size as `${number}x${number}` } : {}),
            ...(typeof item.n === 'number' ? { n: item.n } : {}),
            ...(referenceImagePaths && referenceImagePaths.length > 0 ? { referenceImagePaths } : {}),
            outputDir,
          }
        })
        const batchInput = { items: mappedItems, model: batchModel }
        if (!validImageBatchInput(batchInput)) {
          return { ok: false, content: JSON.stringify({ error: 'image_invalid_input', message: 'Invalid image batch arguments' }) }
        }
        const batch = await ctx.imageService.batch(batchInput, {
          storage: ctx.storage,
          dispatch: ctx.dispatchImage,
          signal,
        })
        return {
          ok: true,
          content: JSON.stringify({
            results: batch.results.map(item =>
              item.ok
                ? {
                    index: item.index,
                    ok: true,
                    path: stripProjectDirPrefix(ctx.projectDir, item.result.path),
                    mimeType: item.result.mimeType,
                    bytes: item.result.bytes,
                    ...(item.result.width !== undefined ? { width: item.result.width } : {}),
                    ...(item.result.height !== undefined ? { height: item.result.height } : {}),
                    ...(item.result.allImages ? {
                      allImages: item.result.allImages.map(img => ({
                        ...img,
                        path: stripProjectDirPrefix(ctx.projectDir, img.path),
                      })),
                    } : {}),
                    settlement: item.result.settlement,
                  }
                : { index: item.index, ok: false, code: item.code },
            ),
            settlement: batch.settlement,
          }),
        }
      }

      case 'polo_image_crop': {
        const storageSrcPath = resolveScopedStoragePath(ctx.projectDir, args.srcPath)
        const storageOutPath = resolveScopedStoragePath(ctx.projectDir, args.outPath)
        if (!isRecord(args.box)) {
          return { ok: false, content: JSON.stringify({ error: 'image_invalid_input', message: 'box object is required' }) }
        }
        const x = Number(args.box.x)
        const y = Number(args.box.y)
        const width = Number(args.box.width ?? args.box.w)
        const height = Number(args.box.height ?? args.box.h)
        const scale = args.scale === undefined ? 1 : Number(args.scale)
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)
          || x < 0 || y < 0 || width <= 0 || height <= 0
          || !Number.isFinite(scale) || scale <= 0 || scale > 4) {
          return { ok: false, content: JSON.stringify({ error: 'image_invalid_input', message: 'Invalid crop box or scale' }) }
        }
        const source = await ctx.storage.readRawBytes(storageSrcPath)
        const cropper = ctx.cropImage ?? cropWithElectronNativeImage
        const cropped = await cropper({
          bytes: source.data,
          box: { x, y, width, height },
          scale,
        })
        const written = await ctx.storage.writeBytes(storageOutPath, cropped.pngBytes, {
          maxBytes: STORAGE_MAX_WRITE_BYTES,
          requireImageMagic: true,
          expectedMimeType: 'image/png',
        })
        const dims = detectImageDimensions(cropped.pngBytes, 'image/png')
        return {
          ok: true,
          content: JSON.stringify({
            path: stripProjectDirPrefix(ctx.projectDir, written.path),
            mimeType: 'image/png',
            bytes: written.bytes,
            width: dims.width ?? cropped.width,
            height: dims.height ?? cropped.height,
          }),
        }
      }

      case 'polo_preview_screenshot': {
        const rawEntry = typeof args.entryPath === 'string' && args.entryPath.trim() ? args.entryPath.trim() : 'index.html'
        const viewport: 'desktop' | 'mobile' = args.viewport === 'mobile' ? 'mobile' : 'desktop'
        const width = viewport === 'mobile' ? 390 : 1440
        const height = viewport === 'mobile' ? 844 : 900
        const rawOut = typeof args.outPath === 'string' && args.outPath.trim()
          ? args.outPath.trim()
          : `verify/preview-${viewport}.png`

        const storageEntryPath = resolveScopedStoragePath(ctx.projectDir, rawEntry)
        const storageOutPath = resolveScopedStoragePath(ctx.projectDir, rawOut)
        // Confirm entry file exists inside the sandbox before launching preview.
        await ctx.storage.readRawBytes(storageEntryPath)

        const capturer = ctx.capturePreview ?? capturePreviewWithElectron
        const captured = await capturer({
          projectRootDir: ctx.projectRootDir,
          entryPath: stripProjectDirPrefix(ctx.projectDir, storageEntryPath),
          viewport,
          width,
          height,
          signal,
        })
        const written = await ctx.storage.writeBytes(storageOutPath, captured.pngBytes, {
          maxBytes: STORAGE_MAX_WRITE_BYTES,
          requireImageMagic: true,
          expectedMimeType: 'image/png',
        })
        return {
          ok: true,
          content: JSON.stringify({
            path: stripProjectDirPrefix(ctx.projectDir, written.path),
            viewport,
            width,
            height,
            bytes: written.bytes,
            consoleErrors: captured.consoleErrors,
            pageErrors: captured.pageErrors,
            failedRequests: captured.failedRequests,
            horizontalOverflow: captured.horizontalOverflow,
          }),
        }
      }

      case 'polo_publish_airdrop': {
        if (!ctx.publish) {
          return { ok: false, content: JSON.stringify({ error: 'publish_unavailable', message: 'AirDrop publish is not available' }) }
        }
        const name = typeof args.name === 'string' ? args.name.trim() : ''
        if (!name || name.length > 200) {
          return { ok: false, content: JSON.stringify({ error: 'publish_invalid_input', message: 'name must be 1..200 non-blank characters' }) }
        }
        let scanRoot = ctx.projectDir
        if (typeof args.projectDir === 'string' && args.projectDir.trim() && args.projectDir.trim() !== '.' && args.projectDir.trim() !== './') {
          const requestedSub = args.projectDir.trim().replace(/^\.\//, '').replace(/\/+$/, '')
          // Allow callers to pass either the session projectDir itself or a subdirectory inside it.
          if (requestedSub !== ctx.projectDir) {
            scanRoot = resolveScopedStoragePath(ctx.projectDir, requestedSub)
          }
        }
        const includeDirs = new Set<string>(
          Array.isArray(args.includeDirs)
            ? args.includeDirs.filter((d): d is string => typeof d === 'string').map(d => d.replace(/^\/+|\/+$/g, ''))
            : [],
        )
        const files = await collectPublishFiles(ctx.storage, scanRoot, includeDirs)
        if (files.length === 0) {
          return { ok: false, content: JSON.stringify({ error: 'publish_invalid_input', message: 'No publishable files found in project directory' }) }
        }
        const projectId = typeof args.projectId === 'string' && args.projectId.trim() ? args.projectId.trim() : undefined
        const verifyUrl = typeof args.verifyUrl === 'boolean' ? args.verifyUrl : true
        const deployed = await ctx.publish.deploy(
          ctx.accountId,
          { name, files, ...(projectId ? { projectId } : {}), verifyUrl },
          {
            readStorageFile: async storagePath => (await ctx.storage.readRawBytes(storagePath, PUBLISH_MAX_FILE_BYTES)).data,
          },
        )
        return {
          ok: true,
          content: JSON.stringify({
            provider: deployed.provider,
            projectId: deployed.projectId,
            slug: deployed.slug,
            url: deployed.url,
            version: deployed.version,
            isPublic: deployed.isPublic,
            ...(deployed.verified !== undefined ? { verified: deployed.verified } : {}),
            ...(deployed.verifyStatus !== undefined ? { verifyStatus: deployed.verifyStatus } : {}),
          }),
        }
      }

      default:
        return { ok: false, content: JSON.stringify({ error: 'invalid_tool_call', message: `Unknown host tool: ${toolName}` }) }
    }
  } catch (error) {
    const code = error instanceof AppSdkStorageError || error instanceof AppSdkImageError || error instanceof AppSdkPublishError
      ? error.code
      : 'host_failed'
    const message = error instanceof Error ? error.message : 'Host tool execution failed'
    return { ok: false, content: JSON.stringify({ error: code, message }) }
  }
}
