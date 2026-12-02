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
import type { ManagedBillingResult } from '@polo-ai/shared/credentials/managed-billing-observation'
import { parseProviderCorrelation, parseProviderObservation, type ProviderObservationV1 } from '@polo-ai/shared/admin/provider-observation'
import type { HostLlmAdmissionDecision, HostLlmBeforeSendFacts } from '@polo-ai/shared/agent/host-llm-executor'
import type { AppApiStableErrorCode } from '@polo-ai/shared/product-spaces'
import {
  IMAGE_DATA_URL_MAX_BYTES, validImageBatchInput, validImageGenerateInput,
} from '../../../../packages/sdk/src/protocol'
import type {
  ImageBatchInput, ImageBatchItemResult, ImageBatchResult, ImageGenerateWireInput, ImageMimeType,
  ImageResult, PoloErrorCode, Settlement,
} from '../../../../packages/sdk/src/protocol'
import { AppSdkStorage, AppSdkStorageError, detectImageMimeType, STORAGE_MAX_WRITE_BYTES } from './app-sdk-storage'

export const DEFAULT_IMAGE_MODEL = 'doubao-seedream-5-5-261028'
export const DEFAULT_IMAGE_OUTPUT_DIR = 'assets'
export const IMAGE_BATCH_CONCURRENCY = 3
export const IMAGE_DEFAULT_TIMEOUT_MS = 180_000

const SUPPORTED_RESULT_MIMES = new Set<ImageMimeType>(['image/png', 'image/jpeg', 'image/webp'])

export class AppSdkImageError extends Error {
  constructor(readonly code: PoloErrorCode, detail: string) {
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
  const requestBody: Record<string, unknown> = {
    model,
    prompt: options.prompt,
    n: options.n ?? 1,
    response_format: 'b64_json',
    ...(options.size ? { size: options.size } : {}),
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
    })
    const providerObservation = observeHeaders(response.status, response.headers)
    const rawText = await response.text()
    if (!response.ok) {
      if (response.status === 402 || rawText.includes('POLO_INSUFFICIENT_CREDIT')) {
        return { status: 'failed', model, providerObservation, errorCode: 'insufficient_credit' }
      }
      if (response.status === 409 && rawText.includes('POLO_IN_FLIGHT_LIMIT')) {
        return { status: 'failed', model, providerObservation, errorCode: 'in_flight_limit' }
      }
      if (response.status === 401 || response.status === 403) {
        return { status: 'failed', model, providerObservation, errorCode: 'host_auth_failed' }
      }
      if (response.status === 504) {
        return { status: 'timed_out', model, providerObservation, errorCode: 'image_timeout' }
      }
      return { status: 'failed', model, providerObservation, errorCode: 'image_failed' }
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
  beforeSend?: (facts: HostLlmBeforeSendFacts) => Promise<HostLlmAdmissionDecision | void>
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
      if (!conn || !conn.baseUrl) {
        return { status: 'failed', model: selectedModel, requestId, errorCode: 'host_configuration_unavailable' }
      }
      const openModels = (conn.models ?? []).map(m => (typeof m === 'string' ? m : m.id))
      if (openModels.length > 0 && !openModels.includes(selectedModel)) {
        return { status: 'failed', model: selectedModel, requestId, errorCode: 'model_not_allowed' }
      }
      const apiKey = await getCredentialManager().getLlmApiKey(conn.slug)
      if (!apiKey) {
        return { status: 'failed', model: selectedModel, requestId, errorCode: 'host_auth_failed' }
      }
      if (disposed || input.signal?.aborted) {
        return { status: 'cancelled', model: selectedModel, requestId, errorCode: 'request_cancelled' }
      }
      let proxy: InvocationCredentialProxy | undefined
      let observedBillingResult: ManagedBillingResult | undefined
      const timeoutMs = input.timeoutMs ?? IMAGE_DEFAULT_TIMEOUT_MS
      try {
        const transportBaseUrl = conn.baseUrl.trim().replace(/\/+$/, '')
        let targetBaseUrl = transportBaseUrl
        let targetApiKey = apiKey
        if (options.beforeSend) {
          let used = false
          const assertCurrent = () => {
            if (disposed || input.signal?.aborted) throw new Error('Image execution ended')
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
                beforeSend: async facts => {
                  if (used) throw new Error('Image request cannot be repeated')
                  used = true
                  assertCurrent()
                  const decision = await options.beforeSend!({
                    ...facts,
                    hostRequestId: requestId,
                    transportBaseUrl,
                  })
                  assertCurrent()
                  const correlation = parseProviderCorrelation(decision?.providerCorrelation)
                  if (!correlation) throw new Error('Managed admission correlation is invalid')
                  return {
                    providerCorrelation: correlation,
                    assertCurrent,
                    complete: async result => { observedBillingResult = result },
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
    if (item.ok) settlements.push(item.result.settlement)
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
      storage: AppSdkStorage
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
    let primary: ImageResult | undefined
    for (let index = 0; index < dispatched.images.length; index++) {
      const item = dispatched.images[index]!
      const decoded = Buffer.from(item.b64Json, 'base64')
      if (decoded.byteLength === 0) {
        throw new AppSdkImageError('image_failed', 'empty image payload')
      }
      const detected = detectImageMimeType(decoded)
      const mimeType: ImageMimeType = detected && SUPPORTED_RESULT_MIMES.has(detected as ImageMimeType)
        ? (detected as ImageMimeType)
        : (item.mimeType && SUPPORTED_RESULT_MIMES.has(item.mimeType) ? item.mimeType : 'image/png')
      const ext = extensionForMime(mimeType)
      const suffix = dispatched.images.length > 1 ? `-${index + 1}` : ''
      const relativePath = `${outputDir}/img-${dispatched.requestId}${suffix}.${ext}`
      const written = await context.storage.writeBytes(relativePath, decoded, { maxBytes: STORAGE_MAX_WRITE_BYTES })
      if (index === 0) {
        const dims = detectImageDimensions(decoded, mimeType)
        primary = {
          path: written.path,
          mimeType,
          bytes: written.bytes,
          ...(dims.width !== undefined ? { width: dims.width } : {}),
          ...(dims.height !== undefined ? { height: dims.height } : {}),
          requestId: dispatched.requestId,
          settlement: dispatched.settlement,
        }
      }
    }
    return primary!
  }

  async batch(
    input: Omit<ImageBatchInput, 'signal'>,
    context: {
      storage: AppSdkStorage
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
          results[index] = { index, ok: false, code }
        }
      }
    }
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    return { results, settlement: aggregateBatchSettlement(results) }
  }
}
