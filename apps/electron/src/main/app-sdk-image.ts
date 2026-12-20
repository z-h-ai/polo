/**
 * POO-250: Host-mediated image generation service (`polo.image.generate` / `polo.image.batch`).
 *
 * Generated image binaries are decoded and written directly into the App's
 * sandbox (`AppSdkStorage`) by Main; only `{ path, mimeType, bytes, width, height,
 * requestId, settlement }` crosses IPC back to the page. Never retries
 * automatically. Batch concurrency is capped at 3 with per-item fault isolation.
 */
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { getLlmConnection } from '@polo-ai/shared/config'
import { getCredentialManager, startInvocationCredentialProxy, type InvocationCredentialProxy } from '@polo-ai/shared/credentials'
import type { ManagedBillingContext, ManagedBillingResult } from '@polo-ai/shared/credentials/managed-billing-observation'
import { parseProviderCorrelation, parseProviderObservation, type ProviderObservationV1 } from '@polo-ai/shared/admin/provider-observation'
import { normalizeCustomTransportHref } from '@polo-ai/shared/agent/host-llm-contract'
import type { HostLlmAdmissionDecision, HostLlmBeforeSendFacts } from '@polo-ai/shared/agent/host-llm-executor'
import type { AppApiStableErrorCode } from '@polo-ai/shared/product-spaces'
import {
  IMAGE_DATA_URL_MAX_BYTES, IMAGE_SIZE_MAX, IMAGE_SIZE_MIN, validImageBatchInput, validImageGenerateInput,
} from '../../../../packages/sdk/src/protocol'
import type {
  ImageBatchInput, ImageBatchItemResult, ImageBatchResult, ImageFileMeta, ImageGenerateWireInput, ImageMimeType,
  ImageResult, PoloErrorCode, Settlement,
} from '../../../../packages/sdk/src/protocol'
import { AppSdkStorage, AppSdkStorageError, detectImageMimeType, STORAGE_MAX_WRITE_BYTES } from './app-sdk-storage'

export const DEFAULT_IMAGE_MODEL = 'doubao-seedream-5-5-261028'
export const DEFAULT_IMAGE_OUTPUT_DIR = 'assets'
export const IMAGE_BATCH_CONCURRENCY = 3
export const IMAGE_DEFAULT_TIMEOUT_MS = 180_000
/**
 * POO-252 staging acceptance: Volcengine rejects sub-minimum image areas on the
 * managed `doubao-seedream` family with upstream HTTP 400
 * "The parameter 'size' specified in the request are not valid: image area must
 * be at least 921600 pixels". Sub-minimum sizes are scaled up before dispatch.
 */
export const SEEDREAM_MIN_AREA = 921_600
const SEEDREAM_MODEL_PREFIX = 'doubao-seedream'
const SIZE_ROUNDING_MULTIPLE = 16
const UPSTREAM_MESSAGE_MAX_LENGTH = 300
const MAX_IMAGE_RESPONSE_BYTES = 40 * 1024 * 1024
const MAX_REMOTE_IMAGE_BYTES = 20 * 1024 * 1024
const REMOTE_IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000
const REMOTE_IMAGE_MAX_REDIRECTS = 3

const SUPPORTED_RESULT_MIMES = new Set<ImageMimeType>(['image/png', 'image/jpeg', 'image/webp'])
class ResponseTooLargeError extends Error {}

function isPrivateOrReservedIpv4(a: number, b: number, c: number, d: number): boolean {
  if (![a, b, c, d].every(octet => Number.isInteger(octet) && octet >= 0 && octet <= 255)) return true
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 0 && c === 0) return true
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  return false
}

function isPrivateOrReservedIpv6(host: string): boolean {
  const lower = host.toLowerCase()
  if (lower === '::' || lower === '::1') return true
  // IPv4-mapped IPv6 in dotted form (::ffff:a.b.c.d) or normalized hex form (::ffff:7f00:1)
  const v4Dotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower)
  if (v4Dotted) {
    return isPrivateOrReservedIpv4(Number(v4Dotted[1]), Number(v4Dotted[2]), Number(v4Dotted[3]), Number(v4Dotted[4]))
  }
  const v4Hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower)
  if (v4Hex) {
    const hi = parseInt(v4Hex[1]!, 16)
    const lo = parseInt(v4Hex[2]!, 16)
    return isPrivateOrReservedIpv4((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff)
  }
  if (/^::ffff:0:/i.test(lower) || /^64:ff9b::/i.test(lower) || /^100::/i.test(lower) || /^2001:db8:/i.test(lower)) return true
  // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
  if (/^f[cd][0-9a-f]{0,2}:/i.test(lower)) return true
  if (/^fe[89ab][0-9a-f]?:/i.test(lower)) return true
  if (/^ff[0-9a-f]{0,2}:/i.test(lower)) return true
  return false
}

/** Validates a remote image URL returned by an upstream provider before downloading. */
export function isSafeRemoteImageUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:') return false
    if (parsed.username !== '' || parsed.password !== '') return false
    const host = parsed.hostname.toLowerCase().replace(/^\[(.+)\]$/, '$1').replace(/\.$/, '')
    if (!host) return false
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) {
      return false
    }
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
    if (v4) {
      return !isPrivateOrReservedIpv4(Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4]))
    }
    if (host.includes(':')) {
      return !isPrivateOrReservedIpv6(host)
    }
    return true
  } catch {
    return false
  }
}

async function readResponseBytesBounded(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = response.headers.get('content-length')
  if (declared !== null) {
    const parsedLen = Number(declared)
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await response.body?.cancel().catch(() => {})
      throw new ResponseTooLargeError()
    }
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer())
    if (buf.byteLength > maxBytes) throw new ResponseTooLargeError()
    return buf
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new ResponseTooLargeError()
    }
    chunks.push(value)
  }
  const joined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    joined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return joined
}

async function downloadRemoteImageBounded(
  rawUrl: string,
  fetchFn: ImageHttpFetch,
  parentSignal: AbortSignal,
): Promise<{ bytes: Uint8Array; mimeType: ImageMimeType }> {
  const dlController = new AbortController()
  const timer = setTimeout(() => dlController.abort(), REMOTE_IMAGE_DOWNLOAD_TIMEOUT_MS)
  const onParentAbort = () => dlController.abort()
  if (parentSignal.aborted) dlController.abort()
  else parentSignal.addEventListener('abort', onParentAbort, { once: true })
  try {
    let currentUrl = rawUrl
    for (let hop = 0; hop <= REMOTE_IMAGE_MAX_REDIRECTS; hop++) {
      if (!isSafeRemoteImageUrl(currentUrl)) throw new Error('unsafe remote image url')
      // Never forward upstream Authorization headers to third-party image CDN URLs.
      const res = await fetchFn(currentUrl, {
        method: 'GET',
        headers: { Accept: 'image/*' },
        signal: dlController.signal,
        redirect: 'manual',
      })
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        await res.body?.cancel().catch(() => {})
        const location = res.headers.get('location')
        if (!location || hop === REMOTE_IMAGE_MAX_REDIRECTS) throw new Error('remote image redirect limit')
        currentUrl = new URL(location, currentUrl).toString()
        continue
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        throw new Error(`remote image download HTTP ${res.status}`)
      }
      const bytes = await readResponseBytesBounded(res, MAX_REMOTE_IMAGE_BYTES)
      if (bytes.byteLength === 0) throw new Error('remote image empty')
      const detected = detectImageMimeType(bytes)
      if (!detected || !SUPPORTED_RESULT_MIMES.has(detected as ImageMimeType)) {
        throw new Error('remote image unsupported magic bytes')
      }
      return { bytes, mimeType: detected as ImageMimeType }
    }
    throw new Error('remote image redirect exhausted')
  } finally {
    clearTimeout(timer)
    parentSignal.removeEventListener('abort', onParentAbort)
  }
}

export class AppSdkImageError extends Error {
  /**
   * BRC-04 (POO-247): an optional settlement annex (`pending`/`unknown`)
   * rides the stable code when metering is unconfirmed, so the wire failure
   * side never replaces the product error code with `metering_unconfirmed`.
   */
  constructor(readonly code: PoloErrorCode, detail: string, readonly settlement?: Settlement) {
    super(`${code}: ${detail}`)
    this.name = 'AppSdkImageError'
  }
}

export interface GeneratedImagePayload {
  b64Json: string
  mimeType?: ImageMimeType
}

export interface ImageGenerateDispatchInput {
  prompt: string
  model?: string
  size?: `${number}x${number}`
  n?: number
  referenceImages?: string[]
  outputDir?: string
}

export interface ImageGenerateDispatchResult {
  requestId: string
  images: GeneratedImagePayload[]
  settlement: Settlement
}

export type ImageGenerateDispatcher = (
  input: ImageGenerateDispatchInput,
  signal: AbortSignal,
) => Promise<ImageGenerateDispatchResult>

export interface CoordinatorImageResult {
  status: 'completed' | 'no_output' | 'failed' | 'cancelled' | 'timed_out'
  images?: GeneratedImagePayload[]
  model: string
  requestId: string
  providerObservation?: ProviderObservationV1
  errorCode?: AppApiStableErrorCode
  /** POO-252: Bounded upstream error detail; `errorCode` stays the stable code. */
  upstreamMessage?: string
}

export interface CoordinatorImageExecutor {
  execute(input: {
    prompt: string
    model?: string
    size?: string
    n?: number
    referenceImages?: string[]
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<CoordinatorImageResult>
  dispose(): Promise<void>
}

export type ImageHttpFetch = (url: string, init: RequestInit) => Promise<Response>

/**
 * POO-286 D6: admission decision that may carry the managed-billing lease
 * members. App-side decisions only provide `providerCorrelation`; the
 * main-assistant billing coordinator's lease also provides `assertCurrent` and
 * the POO-409 W6 `stage`/`settle` pair, which the executor forwards so the
 * run's receipt is durably staged inside the trusted billing boundary and
 * settled after the response instead of being dropped.
 */
export interface ImageBillingAdmissionDecision extends HostLlmAdmissionDecision {
  assertCurrent?: () => void
  stage?: (result: ManagedBillingResult) => Promise<void>
  settle?: () => Promise<void>
}

/**
 * POO-286 D8: image IO needs exactly raw byte read/write. Hosts must NOT
 * construct an `AppSdkStorage` rooted at a session working directory —
 * `commit` walks the whole tree for quota on every write, which is slow on
 * large directories and fails on unreadable entries after a paid generation.
 */
export type ImageStorage = Pick<AppSdkStorage, 'readRawBytes' | 'writeBytes'>

/** Extracts image dimensions from PNG, JPEG, or WebP headers without external dependencies. */
export function detectImageDimensions(bytes: Uint8Array, mimeType: ImageMimeType): { width?: number; height?: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (mimeType === 'image/png' && bytes.byteLength >= 24) {
    // IHDR chunk starts at byte 12 ('IHDR'), width at 16, height at 20 (big-endian uint32).
    if (bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52) {
      const width = view.getUint32(16, false)
      const height = view.getUint32(20, false)
      if (width > 0 && height > 0) return { width, height }
    }
  }
  if (mimeType === 'image/webp' && bytes.byteLength >= 30) {
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!)
    if (chunk === 'VP8X' && bytes.byteLength >= 30) {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16))
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16))
      if (width > 0 && height > 0) return { width, height }
    } else if (chunk === 'VP8 ' && bytes.byteLength >= 30) {
      const width = view.getUint16(26, true) & 0x3fff
      const height = view.getUint16(28, true) & 0x3fff
      if (width > 0 && height > 0) return { width, height }
    } else if (chunk === 'VP8L' && bytes.byteLength >= 25) {
      const bits = view.getUint32(21, true)
      const width = (bits & 0x3fff) + 1
      const height = ((bits >> 14) & 0x3fff) + 1
      if (width > 0 && height > 0) return { width, height }
    }
  }
  if (mimeType === 'image/jpeg' && bytes.byteLength >= 4) {
    let offset = 2
    while (offset + 4 < bytes.byteLength) {
      if (bytes[offset] !== 0xff) break
      while (offset < bytes.byteLength && bytes[offset] === 0xff) offset++
      if (offset >= bytes.byteLength) break
      const marker = bytes[offset]!
      offset++
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue
      if (offset + 2 > bytes.byteLength) break
      const segmentLen = view.getUint16(offset, false)
      if (segmentLen < 2 || offset + segmentLen > bytes.byteLength) break
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        if (offset + 7 <= bytes.byteLength) {
          const height = view.getUint16(offset + 3, false)
          const width = view.getUint16(offset + 5, false)
          if (width > 0 && height > 0) return { width, height }
        }
        break
      }
      offset += segmentLen
    }
  }
  return {}
}

function extensionForMime(mimeType: ImageMimeType): 'png' | 'jpg' | 'webp' {
  if (mimeType === 'image/jpeg') return 'jpg'
  if (mimeType === 'image/webp') return 'webp'
  return 'png'
}

function normalizeOutputDir(outputDir?: string): string {
  if (!outputDir) return DEFAULT_IMAGE_OUTPUT_DIR
  return outputDir.endsWith('/') ? outputDir.slice(0, -1) : outputDir
}

/**
 * POO-252: Scales a `WxH` size up to the smallest `W'xH'` that (a) keeps the
 * requested aspect ratio, (b) reaches `SEEDREAM_MIN_AREA`, and (c) rounds each
 * side up to a multiple of 16 (clamped to protocol size bounds). Deterministic,
 * no silent aspect distortion. Sizes that already meet the minimum area, sizes
 * that do not parse or fall outside protocol bounds, and non-`doubao-seedream`
 * models pass through unchanged. Degenerate extreme aspects that cannot reach
 * the minimum area within protocol bounds are clamped to the bounds as-is.
 */
export function clampSeedreamImageSize(model: string, size: string): string {
  if (!model.startsWith(SEEDREAM_MODEL_PREFIX)) return size
  const match = /^(\d+)x(\d+)$/.exec(size)
  if (!match) return size
  const width = Number(match[1])
  const height = Number(match[2])
  if (!Number.isInteger(width) || !Number.isInteger(height)
    || width < IMAGE_SIZE_MIN || width > IMAGE_SIZE_MAX
    || height < IMAGE_SIZE_MIN || height > IMAGE_SIZE_MAX) {
    return size
  }
  if (width * height >= SEEDREAM_MIN_AREA) return size
  const scale = Math.sqrt(SEEDREAM_MIN_AREA / (width * height))
  const roundUpToMultiple = (value: number) =>
    Math.min(IMAGE_SIZE_MAX, Math.ceil(value / SIZE_ROUNDING_MULTIPLE) * SIZE_ROUNDING_MULTIPLE)
  return `${roundUpToMultiple(width * scale)}x${roundUpToMultiple(height * scale)}`
}

/**
 * POO-252: Extracts a bounded, human-readable message from an upstream error
 * body so agents can self-correct (e.g. resize after a `size` rejection) while
 * stable error codes stay unchanged. Parses the JSON body's `error.message`
 * field; falls back to the plain body text truncated to ~300 characters.
 */
export function extractUpstreamMessage(rawText: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(rawText)
    if (parsed && typeof parsed === 'object') {
      const error = (parsed as Record<string, unknown>).error
      if (error && typeof error === 'object' && typeof (error as Record<string, unknown>).message === 'string') {
        const message = ((error as Record<string, unknown>).message as string).trim()
        if (message) return message.slice(0, UPSTREAM_MESSAGE_MAX_LENGTH)
      }
    }
  } catch {
    // Not JSON: fall through to the plain-text fallback.
  }
  const plain = rawText.trim()
  return plain ? plain.slice(0, UPSTREAM_MESSAGE_MAX_LENGTH) : undefined
}

function resolveImagesGenerationsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (trimmed.endsWith('/images/generations')) return trimmed
  if (trimmed.endsWith('/v1')) return `${trimmed}/images/generations`
  return `${trimmed}/v1/images/generations`
}

function observeHeaders(status: number, headers: Headers): ProviderObservationV1 {
  const id = headers.get('x-oneapi-request-id') ?? undefined
  return parseProviderObservation({
    version: 1,
    responseStatus: status || 502,
    state: id ? 'observed' : 'missing',
    ...(id ? { providerRequestId: id } : {}),
  }) ?? { version: 1, state: 'ambiguous', responseStatus: status || 502 }
}

export interface ExecuteImageHttpOptions {
  baseUrl: string
  model?: string
  prompt: string
  n?: number
  size?: string
  referenceImages?: string[]
  apiKey?: string
  openModels?: readonly string[]
  fetch?: ImageHttpFetch
  timeoutMs?: number
  signal?: AbortSignal
}

/**
 * Sends a single OpenAI-compatible `POST {baseUrl}/v1/images/generations` call.
 * Enforces `openModels` membership before any network call and never retries.
 */
export async function executeImageHttpRequest(options: ExecuteImageHttpOptions): Promise<{
  status: 'completed' | 'no_output' | 'failed' | 'cancelled' | 'timed_out'
  model: string
  images?: GeneratedImagePayload[]
  providerObservation?: ProviderObservationV1
  errorCode?: AppApiStableErrorCode
  upstreamMessage?: string
}> {
  const model = options.model ?? DEFAULT_IMAGE_MODEL
  if (options.openModels && options.openModels.length > 0 && !options.openModels.includes(model)) {
    return { status: 'failed', model, errorCode: 'model_not_allowed' }
  }
  if (options.signal?.aborted) {
    return { status: 'cancelled', model, errorCode: 'request_cancelled' }
  }
  const fetchFn = options.fetch ?? fetch
  const controller = new AbortController()
  let timedOut = false
  const timeoutMs = options.timeoutMs ?? IMAGE_DEFAULT_TIMEOUT_MS
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
  const onAbort = () => controller.abort()
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const size = options.size ? clampSeedreamImageSize(model, options.size) : undefined
  const requestBody: Record<string, unknown> = {
    model,
    prompt: options.prompt,
    n: options.n ?? 1,
    response_format: 'b64_json',
    ...(size ? { size } : {}),
    ...(options.referenceImages && options.referenceImages.length > 0 ? { image: options.referenceImages } : {}),
  }
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
  }
  try {
    const response = await fetchFn(resolveImagesGenerationsUrl(options.baseUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: controller.signal,
      redirect: 'error',
    })
    const providerObservation = observeHeaders(response.status, response.headers)
    let rawBytes: Uint8Array
    try {
      rawBytes = await readResponseBytesBounded(response, MAX_IMAGE_RESPONSE_BYTES)
    } catch (error) {
      if (error instanceof ResponseTooLargeError) {
        return { status: 'failed', model, providerObservation, errorCode: 'image_failed' }
      }
      throw error
    }
    const rawText = new TextDecoder('utf-8').decode(rawBytes)
    if (!response.ok) {
      // POO-252: keep the stable errorCode but carry the upstream detail so the
      // agent can self-correct (e.g. resize after a minimum-area rejection).
      const upstreamMessage = extractUpstreamMessage(rawText)
      const detail = upstreamMessage ? { upstreamMessage } : {}
      if (response.status === 402 || rawText.includes('POLO_INSUFFICIENT_CREDIT')) {
        return { status: 'failed', model, providerObservation, errorCode: 'insufficient_credit', ...detail }
      }
      if (response.status === 409 && rawText.includes('POLO_IN_FLIGHT_LIMIT')) {
        return { status: 'failed', model, providerObservation, errorCode: 'in_flight_limit', ...detail }
      }
      if (response.status === 401 || response.status === 403) {
        return { status: 'failed', model, providerObservation, errorCode: 'host_auth_failed', ...detail }
      }
      if (response.status === 504) {
        return { status: 'timed_out', model, providerObservation, errorCode: 'image_timeout', ...detail }
      }
      return { status: 'failed', model, providerObservation, errorCode: 'image_failed', ...detail }
    }
    let parsed: unknown
    try { parsed = JSON.parse(rawText) } catch {
      return { status: 'failed', model, providerObservation, errorCode: 'image_failed' }
    }
    const data = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).data : undefined
    if (!Array.isArray(data) || data.length === 0) {
      return { status: 'no_output', model, providerObservation, errorCode: 'no_output' }
    }
    const images: GeneratedImagePayload[] = []
    for (const entry of data) {
      if (!entry || typeof entry !== 'object') continue
      const row = entry as Record<string, unknown>
      if (typeof row.b64_json === 'string' && row.b64_json.length > 0) {
        images.push({ b64Json: row.b64_json })
      } else if (typeof row.url === 'string' && row.url.length > 0) {
        try {
          const downloaded = await downloadRemoteImageBounded(row.url, fetchFn, controller.signal)
          const b64Json = Buffer.from(
            downloaded.bytes.buffer,
            downloaded.bytes.byteOffset,
            downloaded.bytes.byteLength,
          ).toString('base64')
          images.push({ b64Json, mimeType: downloaded.mimeType })
        } catch {
          if (options.signal?.aborted) {
            return { status: 'cancelled', model, providerObservation, errorCode: 'request_cancelled' }
          }
          // Upstream already produced an image URL (potentially billed); fail explicitly
          // with `image_failed` rather than `no_output`.
          return { status: 'failed', model, providerObservation, errorCode: 'image_failed' }
        }
      }
    }
    if (images.length === 0) {
      return { status: 'no_output', model, providerObservation, errorCode: 'no_output' }
    }
    return { status: 'completed', model, images, providerObservation }
  } catch {
    if (options.signal?.aborted) return { status: 'cancelled', model, errorCode: 'request_cancelled' }
    if (timedOut) return { status: 'timed_out', model, errorCode: 'image_timeout' }
    return { status: 'failed', model, errorCode: 'image_failed' }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Production image executor for `LocalAppRuntimeCoordinator`.
 * Validates model membership in the connection's `openModels` list before any
 * admission, then routes `POST /v1/images/generations` through
 * `InvocationCredentialProxy` so API key + `X-Polo-Request-Id` + billing bounds
 * and provider observations stay strictly inside the managed billing boundary.
 */
export function createElectronAppImageExecutor(options: {
  connectionSlug: string
  model?: string
  beforeSend?: (facts: HostLlmBeforeSendFacts, context?: ManagedBillingContext) => Promise<ImageBillingAdmissionDecision | void>
  fetch?: ImageHttpFetch
}): CoordinatorImageExecutor {
  let disposed = false
  return {
    async execute(input) {
      const requestId = `host-${randomUUID()}`
      const selectedModel = input.model ?? options.model ?? DEFAULT_IMAGE_MODEL
      if (disposed) return { status: 'cancelled', model: selectedModel, requestId, errorCode: 'request_cancelled' }
      if (input.signal?.aborted) return { status: 'cancelled', model: selectedModel, requestId, errorCode: 'request_cancelled' }
      const conn = getLlmConnection(options.connectionSlug)
      const canonicalHref = conn?.baseUrl ? normalizeCustomTransportHref(conn.baseUrl) : null
      if (!conn || !canonicalHref) {
        return { status: 'failed', model: selectedModel, requestId, errorCode: 'host_configuration_unavailable' }
      }
      const openModels = (conn.models ?? []).map(m => (typeof m === 'string' ? m : m.id))
      if (openModels.length > 0 && !openModels.includes(selectedModel)) {
        return { status: 'failed', model: selectedModel, requestId, errorCode: 'model_not_allowed' }
      }
      const connFingerprint = JSON.stringify({
        slug: conn.slug,
        baseUrl: conn.baseUrl,
        authType: conn.authType,
        providerType: conn.providerType,
        models: openModels,
      })
      const apiKey = await getCredentialManager().getLlmApiKey(conn.slug)
      if (!apiKey) {
        return { status: 'failed', model: selectedModel, requestId, errorCode: 'host_auth_failed' }
      }
      if (disposed || input.signal?.aborted) {
        return { status: 'cancelled', model: selectedModel, requestId, errorCode: 'request_cancelled' }
      }
      let proxy: InvocationCredentialProxy | undefined
      let observedBillingResult: ManagedBillingResult | undefined
      let decision: ImageBillingAdmissionDecision | void | undefined
      const timeoutMs = input.timeoutMs ?? IMAGE_DEFAULT_TIMEOUT_MS
      try {
        const transportBaseUrl = canonicalHref.replace(/\/+$/, '')
        let targetBaseUrl = transportBaseUrl
        let targetApiKey = apiKey
        if (options.beforeSend) {
          let used = false
          const assertCurrent = () => {
            if (disposed || input.signal?.aborted) throw new Error('Image execution ended')
            const latest = getLlmConnection(options.connectionSlug)
            const latestModels = (latest?.models ?? []).map(m => (typeof m === 'string' ? m : m.id))
            const latestFp = latest
              ? JSON.stringify({ slug: latest.slug, baseUrl: latest.baseUrl, authType: latest.authType, providerType: latest.providerType, models: latestModels })
              : ''
            if (!latest || latestFp !== connFingerprint) throw new Error('Image connection changed')
            // POO-286 D6: forward to the billing decision's own currency check
            // (assistant scope changed / turn aborted) after the local checks.
            decision?.assertCurrent?.()
          }
          proxy = await startInvocationCredentialProxy(
            {
              upstreamBaseUrl: transportBaseUrl,
              credential: apiKey,
              credentialHeaders: [{ name: 'authorization', format: 'bearer' }],
            },
            {
              assertExecutionCurrent: assertCurrent,
              billing: {
                beforeSend: async (facts, context) => {
                  if (used) throw new Error('Image request cannot be repeated')
                  used = true
                  assertCurrent()
                  if (context?.signal?.aborted) throw new Error('Image execution aborted')
                  decision = await options.beforeSend!(
                    {
                      ...facts,
                      hostRequestId: requestId,
                      transportBaseUrl,
                    },
                    context,
                  )
                  assertCurrent()
                  if (context?.signal?.aborted) throw new Error('Image execution aborted')
                  const correlation = parseProviderCorrelation(decision?.providerCorrelation)
                  if (!correlation) throw new Error('Managed admission correlation is invalid')
                  return {
                    providerCorrelation: correlation,
                    assertCurrent,
                    stage: async result => {
                      observedBillingResult = result
                      // POO-286 D6: forward the staged receipt to the billing
                      // decision. Without this the main-assistant lease never
                      // stages its outbox receipt, the run would only settle
                      // through the recovery sweep, and lease settlement
                      // visibility would stay `unknown` forever.
                      await decision?.stage?.(result)
                    },
                    settle: async () => { await decision?.settle?.() },
                  }
                },
              },
            },
          )
          targetBaseUrl = proxy.url
          targetApiKey = proxy.capability
        }
        const outcome = await executeImageHttpRequest({
          baseUrl: targetBaseUrl,
          model: selectedModel,
          prompt: input.prompt,
          n: input.n,
          size: input.size,
          referenceImages: input.referenceImages,
          apiKey: targetApiKey,
          fetch: options.fetch,
          timeoutMs,
          signal: input.signal,
        })
        const providerObservation = observedBillingResult?.providerObservation ?? outcome.providerObservation
        return {
          ...outcome,
          requestId,
          ...(providerObservation ? { providerObservation } : {}),
        }
      } finally {
        await proxy?.close()
      }
    },
    async dispose() {
      disposed = true
    },
  }
}

function aggregateBatchSettlement(items: readonly ImageBatchItemResult[]): Settlement {
  const settlements: Settlement[] = []
  for (const item of items) {
    if (item.ok) {
      settlements.push(item.result.settlement)
    } else {
      // BRC-04 (POO-247): a failed item may carry the settlement annex —
      // `unknown` dominates; a `pending` item contributes its pending answer
      // to the aggregate; anything else keeps the pre-POO-247 heuristics.
      if (item.settlement === 'unknown') return 'unknown'
      if (item.settlement === 'pending') settlements.push('pending')
      if (item.code === 'metering_unconfirmed' || item.code === 'host_timed_out' || item.code === 'image_timeout') {
        return 'unknown'
      }
    }
  }
  if (settlements.length === 0) return 'no_charge'
  if (settlements.includes('unknown')) return 'unknown'
  if (settlements.includes('pending')) return 'pending'
  if (settlements.every(s => s === 'confirmed')) return 'confirmed'
  if (settlements.every(s => s === 'no_charge')) return 'no_charge'
  return 'confirmed'
}

export interface AppSdkImageServiceOptions {
  concurrency?: number
}

/**
 * Orchestrates single and batch image generation: resolves sandbox reference
 * images to inline data URLs, dispatches generation through the coordinator
 * (or injected dispatcher), writes decoded binaries into the sandbox, and
 * returns lightweight `ImageResult` metadata without passing binaries over IPC.
 */
export class AppSdkImageService {
  private readonly concurrency: number

  constructor(options: AppSdkImageServiceOptions = {}) {
    this.concurrency = Math.max(1, Math.min(options.concurrency ?? IMAGE_BATCH_CONCURRENCY, IMAGE_BATCH_CONCURRENCY))
  }

  async generate(
    input: ImageGenerateWireInput,
    context: {
      storage: ImageStorage
      dispatch: ImageGenerateDispatcher
      signal: AbortSignal
    },
  ): Promise<ImageResult> {
    if (!validImageGenerateInput(input)) {
      throw new AppSdkImageError('image_invalid_input', 'invalid image generation input')
    }
    if (context.signal.aborted) {
      throw new AppSdkImageError('request_cancelled', 'aborted before generation')
    }
    let referenceImages: string[] | undefined
    if (input.referenceImagePaths && input.referenceImagePaths.length > 0) {
      referenceImages = []
      for (const refPath of input.referenceImagePaths) {
        if (context.signal.aborted) {
          throw new AppSdkImageError('request_cancelled', 'aborted while reading reference images')
        }
        const read = await context.storage.readRawBytes(refPath, IMAGE_DATA_URL_MAX_BYTES)
        const mime = read.mimeType
        if (!mime || !SUPPORTED_RESULT_MIMES.has(mime as ImageMimeType)) {
          throw new AppSdkImageError('image_invalid_input', 'reference image must be png, jpeg, or webp')
        }
        const b64 = Buffer.from(read.data.buffer, read.data.byteOffset, read.data.byteLength).toString('base64')
        referenceImages.push(`data:${mime};base64,${b64}`)
      }
    }
    const outputDir = normalizeOutputDir(input.outputDir)
    const dispatched = await context.dispatch(
      {
        prompt: input.prompt,
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.size !== undefined ? { size: input.size } : {}),
        ...(input.n !== undefined ? { n: input.n } : {}),
        ...(referenceImages ? { referenceImages } : {}),
        outputDir,
      },
      context.signal,
    )
    if (!dispatched.images || dispatched.images.length === 0) {
      throw new AppSdkImageError('image_failed', 'no images returned by provider')
    }
    const prepared: Array<{ decoded: Buffer; mimeType: ImageMimeType; dims: { width?: number; height?: number } }> = []
    for (const item of dispatched.images) {
      const decoded = Buffer.from(item.b64Json, 'base64')
      if (decoded.byteLength === 0) {
        throw new AppSdkImageError('image_failed', 'empty image payload')
      }
      const detected = detectImageMimeType(decoded)
      if (!detected || !SUPPORTED_RESULT_MIMES.has(detected as ImageMimeType)) {
        throw new AppSdkImageError('image_failed', 'unsupported image magic bytes')
      }
      const mimeType = detected as ImageMimeType
      prepared.push({ decoded, mimeType, dims: detectImageDimensions(decoded, mimeType) })
    }
    const writtenImages: ImageFileMeta[] = []
    for (let index = 0; index < prepared.length; index++) {
      const { decoded, mimeType, dims } = prepared[index]!
      const ext = extensionForMime(mimeType)
      const suffix = prepared.length > 1 ? `-${index + 1}` : ''
      const relativePath = `${outputDir}/img-${dispatched.requestId}${suffix}.${ext}`
      const written = await context.storage.writeBytes(relativePath, decoded, { maxBytes: STORAGE_MAX_WRITE_BYTES })
      writtenImages.push({
        path: written.path,
        mimeType,
        bytes: written.bytes,
        ...(dims.width !== undefined ? { width: dims.width } : {}),
        ...(dims.height !== undefined ? { height: dims.height } : {}),
      })
    }
    const first = writtenImages[0]!
    return {
      ...first,
      ...(writtenImages.length > 1 ? { allImages: writtenImages } : {}),
      requestId: dispatched.requestId,
      settlement: dispatched.settlement,
    }
  }

  async batch(
    input: Omit<ImageBatchInput, 'signal'>,
    context: {
      storage: ImageStorage
      dispatch: ImageGenerateDispatcher
      signal: AbortSignal
    },
  ): Promise<ImageBatchResult> {
    if (!validImageBatchInput(input)) {
      throw new AppSdkImageError('image_invalid_input', 'invalid image batch input')
    }
    if (context.signal.aborted) {
      throw new AppSdkImageError('request_cancelled', 'aborted before batch')
    }
    const items = input.items
    const results: ImageBatchItemResult[] = new Array(items.length)
    let cursor = 0
    const workerCount = Math.min(this.concurrency, items.length)
    const worker = async () => {
      for (;;) {
        const index = cursor++
        if (index >= items.length) return
        if (context.signal.aborted) {
          results[index] = { index, ok: false, code: 'request_cancelled' }
          continue
        }
        const item = items[index]!
        const effectiveInput: ImageGenerateWireInput = {
          ...item,
          ...(item.model === undefined && input.model !== undefined ? { model: input.model } : {}),
        }
        try {
          const result = await this.generate(effectiveInput, context)
          results[index] = { index, ok: true, result }
        } catch (error) {
          const code: PoloErrorCode = error instanceof AppSdkImageError || error instanceof AppSdkStorageError
            ? error.code
            : context.signal.aborted ? 'request_cancelled' : 'image_failed'
          // BRC-04 (POO-247): a failed item keeps its product code and passes
          // the settlement annex through (pending/unknown only).
          const settlement = error instanceof AppSdkImageError && (error.settlement === 'pending' || error.settlement === 'unknown')
            ? error.settlement
            : undefined
          results[index] = { index, ok: false, code, ...(settlement !== undefined ? { settlement } : {}) }
        }
      }
    }
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    return { results, settlement: aggregateBatchSettlement(results) }
  }
}
