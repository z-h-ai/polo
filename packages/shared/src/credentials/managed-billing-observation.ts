import { createHash, randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { BillingRuntimeAdmissionInput, BillingRuntimeUsageInput } from '../admin/billing-runtime-contract'
import { parseProviderObservation, type ProviderCorrelationV1 } from '../admin/provider-observation'

/**
 * Local, additive widening of the generated billing contract's bounds union
 * with the managed search shape (`POO-488`). The generated copy in
 * `../admin/billing-runtime-contract` still carries text|image only and is
 * regenerated from the admin source (sync-billing-runtime-contract.mjs) once
 * the admin-side search contract lands; until then the journal/HTTP boundary
 * rejects search admissions and the search tool degrades to its fallback.
 */
type SearchRequestBounds = { kind: 'search'; model: string; bodySha256: string }
export type { SearchRequestBounds }
export type BillingRequestBounds = NonNullable<BillingRuntimeAdmissionInput['requestBounds']> | SearchRequestBounds

export interface ManagedBillingFacts {
  model: string
  hostRequestId: string
  transportBaseUrl: string
  credentialFingerprint: string
  requestBounds?: BillingRequestBounds
}
export type ManagedBillingResult = Omit<BillingRuntimeUsageInput, 'productSpaceId' | 'runId' | 'requestId' | 'requestKind'> & { requestKind?: 'text' | 'image' | 'search' }
export interface ManagedBillingLease {
  providerCorrelation: ProviderCorrelationV1
  assertCurrent(): void
  /** POO-409 W6: persist the final observation durably (fsync). When it
   * resolves, the receipt is journaled and settlement visibility reads
   * `pending`. A disk failure throws and keeps the exact facts pending in
   * memory for the recovery sweep — never pretend an unjournaled receipt is
   * safe, even when provider output was already streamed. */
  stage(result: ManagedBillingResult): Promise<void>
  /** POO-409 W6: the network settlement. The caller invokes it at most once,
   * after the consumer has received the response, so the billing channel can
   * never delay the output. It must no-op unless `stage` resolved. */
  settle(): Promise<void>
}
/** Trusted Host callbacks only; never serialized to the model subprocess. */
export interface ManagedBillingContext { signal?: AbortSignal }
export interface ManagedBillingHooks {
  beforeSend(facts: ManagedBillingFacts, context?: ManagedBillingContext): Promise<ManagedBillingLease>
}

const MAX_MANAGED_REQUEST_BYTES = 32 * 1024 * 1024
const INLINE_IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/
const IMAGE_GEN_ALLOWED_KEYS = new Set([
  'model',
  'prompt',
  'n',
  'size',
  'response_format',
  'quality',
  'style',
  'user',
  'image',
])
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024
const MAX_CHAT_INLINE_IMAGES = 8
/** POO-488: managed search requests carry exactly a pseudo-model and the
 * provider-native payload object the gateway forwards verbatim. */
const SEARCH_ALLOWED_KEYS = new Set(['model', 'payload'])
const MAX_SEARCH_PAYLOAD_BYTES = 16 * 1024
/** Text block replacing each pruned oldest inline image; exported for tests. */
export const PRUNED_INLINE_IMAGE_PLACEHOLDER = `An earlier image was omitted to keep this request within the most recent ${MAX_CHAT_INLINE_IMAGES} inline images.`
const MAX_IMAGE_GEN_REFERENCES = 4
const IMAGE_TOKENS_PER_IMAGE = 4096
const MAX_IMAGE_OBSERVATION_BYTES = 40 * 1024 * 1024
const MAX_CHAT_OBSERVATION_BYTES = 1024 * 1024

function inlineImageDecodedBytes(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const match = INLINE_IMAGE_DATA_URL_RE.exec(value)
  if (!match) return null
  const b64 = match[2]!
  if (b64.length === 0 || b64.length % 4 !== 0) return null
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
  const decoded = (b64.length / 4) * 3 - padding
  return decoded > 0 && decoded <= MAX_INLINE_IMAGE_BYTES ? decoded : null
}

function isAllowedInlineImageUrlBlock(row: Record<string, unknown>): boolean {
  if (row.type !== 'image_url') return false
  const keys = Object.keys(row)
  if (keys.some(k => k !== 'type' && k !== 'image_url')) return false
  const img = row.image_url
  if (!img || typeof img !== 'object' || Array.isArray(img)) return false
  const imgRow = img as Record<string, unknown>
  if (Object.keys(imgRow).some(k => k !== 'url' && k !== 'detail')) return false
  if (imgRow.detail !== undefined && imgRow.detail !== 'auto' && imgRow.detail !== 'low' && imgRow.detail !== 'high') return false
  return inlineImageDecodedBytes(imgRow.url) !== null
}

export async function readManagedRequest(
  request: IncomingMessage,
  upstream: URL,
): Promise<{ body: Buffer; model: string; requestBounds: BillingRequestBounds; requestKind: 'text' | 'image' | 'search' }> {
  const isChat = upstream.pathname.endsWith('/chat/completions')
  const isImage = upstream.pathname.endsWith('/images/generations')
  const isSearch = upstream.pathname.endsWith('/v1/tools/search')
  if (request.method !== 'POST' || (!isChat && !isImage && !isSearch) || upstream.search) {
    throw new Error('Managed billing requires OpenAI chat completions, image generations, or tool search')
  }
  const chunks: Buffer[] = []; let bytes = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > MAX_MANAGED_REQUEST_BYTES) throw new Error('Managed request exceeds bounded input')
    chunks.push(buffer)
  }
  let body: any
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    // Engine JSON.parse error text quotes surrounding request-body fragments
    // (V8, Node >= 20). Those fragments reach error breadcrumbs, so only a
    // fixed message may leave this boundary.
    throw new Error('Managed request is not valid JSON')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.model !== 'string' || !body.model || body.model.length > 128) {
    throw new Error('Managed model is required')
  }
  if (isImage) {
    if (Object.keys(body).some(key => !IMAGE_GEN_ALLOWED_KEYS.has(key))) {
      throw new Error('Managed image request contains unsupported field')
    }
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw new Error('Managed image prompt is required')
    const imageCount = body.n ?? 1
    if (!Number.isSafeInteger(imageCount) || imageCount < 1 || imageCount > 4) throw new Error('Managed image count is invalid')
    if (body.image !== undefined) {
      const refs = Array.isArray(body.image) ? body.image : [body.image]
      if (refs.length === 0 || refs.length > MAX_IMAGE_GEN_REFERENCES || refs.some((item: unknown) => inlineImageDecodedBytes(item) === null)) {
        // No path separator in the fixed text: the proxy's rejection log runs
        // pathlessDiagSummary over it, which would hide this concrete reason
        // behind "[omitted]" if it carried a "/".
        throw new Error('Managed image references must be inline data URLs (data:image media type)')
      }
    }
    const wire = Buffer.from(JSON.stringify(body))
    if (wire.length > MAX_MANAGED_REQUEST_BYTES) throw new Error('Managed request exceeds bounded input')
    const requestBounds: BillingRequestBounds = {
      kind: 'image',
      imageCount,
      bodySha256: createHash('sha256').update(wire).digest('hex'),
    }
    return { model: body.model, body: wire, requestBounds, requestKind: 'image' }
  }
  if (isSearch) {
    // POO-488: the pseudo-model selects a gateway channel and a fixed price;
    // the provider-native payload object is forwarded verbatim. The text
    // branch's include_usage/max_tokens rewriting and inline-image pruning do
    // not apply here — the request shape is already bounded by this whitelist.
    if (Object.keys(body).some(key => !SEARCH_ALLOWED_KEYS.has(key))) {
      throw new Error('Managed search request contains unsupported field')
    }
    if (!body.model.endsWith('-web-search')) throw new Error('Managed search model is invalid')
    if (!body.payload || typeof body.payload !== 'object' || Array.isArray(body.payload)) throw new Error('Managed search payload is required')
    if (Buffer.byteLength(JSON.stringify(body.payload)) > MAX_SEARCH_PAYLOAD_BYTES) throw new Error('Managed search payload exceeds bounded input')
    const wire = Buffer.from(JSON.stringify(body))
    if (wire.length > MAX_MANAGED_REQUEST_BYTES) throw new Error('Managed request exceeds bounded input')
    const requestBounds: BillingRequestBounds = {
      kind: 'search',
      model: body.model,
      bodySha256: createHash('sha256').update(wire).digest('hex'),
    }
    return { model: body.model, body: wire, requestBounds, requestKind: 'search' }
  }
  if (body.stream) body.stream_options = { ...body.stream_options, include_usage: true }
  // Hosted text/vision requests carry a finite output limit on the actual wire.
  // Remote media cannot be bounded by its URL bytes: refuse before admission.
  // Bounded inline data:image/(png|jpeg|jpg|webp|gif);base64 blocks (<= 4 MiB each)
  // are allowed, and the oldest beyond MAX_CHAT_INLINE_IMAGES are replaced in
  // place by PRUNED_INLINE_IMAGE_PLACEHOLDER (see below).
  // Long sessions accumulate screenshots, so when more than MAX_CHAT_INLINE_IMAGES
  // legal inline images are present the oldest overflow is pruned in place into a
  // short text placeholder instead of failing the whole request. Media that is not
  // a legal inline image (remote URLs, > 4 MiB images, audio/video/file blocks) is
  // never pruned and still refuses via hasForbiddenMedia below.
  const pruners: Array<() => void> = []
  const collectPrunableInlineImages = (value: unknown): void => {
    if (Array.isArray(value)) {
      const items = value
      items.forEach((item, index) => {
        if (item && typeof item === 'object' && !Array.isArray(item) && isAllowedInlineImageUrlBlock(item as Record<string, unknown>)) {
          pruners.push(() => { items[index] = { type: 'text', text: PRUNED_INLINE_IMAGE_PLACEHOLDER } })
        } else collectPrunableInlineImages(item)
      })
      return
    }
    if (!value || typeof value !== 'object') return
    const row = value as Record<string, unknown>
    if (isAllowedInlineImageUrlBlock(row)) return
    for (const [key, item] of Object.entries(row)) {
      if (item && typeof item === 'object' && !Array.isArray(item) && isAllowedInlineImageUrlBlock(item as Record<string, unknown>)) {
        pruners.push(() => { row[key] = { type: 'text', text: PRUNED_INLINE_IMAGE_PLACEHOLDER } })
      } else collectPrunableInlineImages(item)
    }
  }
  collectPrunableInlineImages(body.messages)
  const overflow = pruners.length - MAX_CHAT_INLINE_IMAGES
  for (let i = 0; i < overflow; i++) pruners[i]!()
  let inlineImageCount = 0
  const hasForbiddenMedia = (value: unknown): boolean => {
    if (!value || typeof value !== 'object') return false
    if (Array.isArray(value)) return value.some(hasForbiddenMedia)
    const row = value as Record<string, unknown>
    if (isAllowedInlineImageUrlBlock(row)) {
      inlineImageCount += 1
      return inlineImageCount > MAX_CHAT_INLINE_IMAGES
    }
    return ['image_url', 'input_audio', 'audio', 'video', 'file', 'input_image', 'input_file'].includes(String(row.type))
      || ['image_url', 'input_audio', 'audio', 'video_url', 'file_data', 'file_id'].some(key => row[key] !== undefined)
      || Object.values(row).some(hasForbiddenMedia)
  }
  if (hasForbiddenMedia(body.messages) || body.modalities?.some((value: unknown) => value !== 'text')) {
    throw new Error('Managed reservation requires bounded text input')
  }
  const limits = ['max_tokens', 'max_completion_tokens'].filter(key => body[key] !== undefined)
  if (limits.length > 1) throw new Error('Managed output limit is ambiguous')
  if (!limits.length) body.max_tokens = 8192
  const output = body[limits[0] ?? 'max_tokens'], count = body.n ?? 1
  if (!Number.isSafeInteger(output) || output <= 0 || !Number.isSafeInteger(count) || count < 1 || output * count > 1073741823) throw new Error('Managed output limit is invalid')
  const wire = Buffer.from(JSON.stringify(body))
  if (wire.length > MAX_MANAGED_REQUEST_BYTES) throw new Error('Managed request exceeds bounded input')
  // UTF-8 bytes plus structural overhead deliberately overestimate ordinary
  // text tokenization; each inline image adds 4096 tokens to the upper bound.
  // Any supplier discrepancy is still capped at settlement.
  const maxInputTokens = wire.length + 256 + (Array.isArray(body.messages) ? body.messages.length * 64 : 0) + inlineImageCount * IMAGE_TOKENS_PER_IMAGE
  const requestBounds: BillingRequestBounds = { maxInputTokens, maxOutputTokens: output * count, bodySha256: createHash('sha256').update(wire).digest('hex') }
  return { model: body.model, body: wire, requestBounds, requestKind: 'text' }
}

/** Bounded in-memory wire observer. Prompts/output are never journaled. */
export class ManagedBillingObservation {
  private pending = ''
  private decoder = new TextDecoder()
  private usage?: Pick<ManagedBillingResult, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>
  private model?: string
  private usable = false
  private invalid = false
  private parsedJsonValid = false
  private providerEnded = false
  private readonly httpStatus: number
  private readonly streaming: boolean
  private readonly maxPendingLength: number
  readonly providerObservation: ManagedBillingResult['providerObservation']
  constructor(
    upstream: IncomingMessage,
    private readonly requestModel?: string,
    private readonly requestKind?: 'text' | 'image' | 'search',
  ) {
    // The billing identity is the model on the actual admitted HTTP request.
    // A provider's dated/version label is separate metadata, never an alias
    // remapping decision or a replacement for the verified NewAPI log model.
    this.model = requestModel
    this.httpStatus = upstream.statusCode || 502
    this.streaming = String(upstream.headers['content-type'] ?? '').includes('text/event-stream')
    this.maxPendingLength = requestKind === 'image' ? MAX_IMAGE_OBSERVATION_BYTES : MAX_CHAT_OBSERVATION_BYTES
    const candidates = ['x-oneapi-request-id'].flatMap(name => {
      const raw = upstream.headers[name]; return raw === undefined ? [] : Array.isArray(raw) ? raw : [raw]
    })
    const ids = [...new Set(candidates)]
    this.providerObservation = parseProviderObservation({ version: 1, responseStatus: this.httpStatus,
      state: ids.length === 1 ? 'observed' : ids.length ? 'ambiguous' : 'missing',
      ...(ids.length === 1 ? { providerRequestId: ids[0] } : {}),
    }) ?? { version: 1, state: 'ambiguous', responseStatus: this.httpStatus }
  }
  push(chunk: Buffer, final = false): void {
    if (this.invalid) return
    this.pending += this.decoder.decode(chunk, { stream: !final })
    if (this.pending.length > this.maxPendingLength) {
      this.invalid = true
      this.usable = false
      this.pending = ''
      this.usage = undefined
      return
    }
    if (this.streaming) {
      let end: number
      while ((end = this.pending.indexOf('\n')) >= 0) {
        const line = this.pending.slice(0, end).trim(); this.pending = this.pending.slice(end + 1)
        if (line.startsWith('data:')) this.consume(line.slice(5).trim())
      }
      if (final && this.pending.trim().startsWith('data:')) this.consume(this.pending.trim().slice(5).trim())
    } else if (final) this.consume(this.pending)
  }
  private consume(text: string): void {
    if (text === '[DONE]') { this.providerEnded = true; return }
    if (!text) return
    try {
      const row = JSON.parse(text)
      if (!row || typeof row !== 'object' || Array.isArray(row)) return
      this.parsedJsonValid = true
      if (!this.requestModel && typeof row.model === 'string' && row.model.length <= 128) this.model = row.model
      for (const choice of Array.isArray(row.choices) ? row.choices : []) {
        const message = choice.delta ?? choice.message
        if (message && (typeof message.content === 'string' && message.content.length > 0 || typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0 || Array.isArray(message.tool_calls) && message.tool_calls.length > 0)) this.usable = true
      }
      // Non-streaming OpenAI /images/generations response: `{ data: [{ b64_json | url }] }`
      if (Array.isArray(row.data) && row.data.length > 0) {
        const hasImage = row.data.some((item: unknown) => {
          if (!item || typeof item !== 'object') return false
          const entry = item as Record<string, unknown>
          return (typeof entry.b64_json === 'string' && entry.b64_json.length > 0)
            || (typeof entry.url === 'string' && entry.url.length > 0)
        })
        if (hasImage) this.usable = true
      }
      if (!row.usage) return
      const usage = row.usage
      const cacheRead = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0
      const cacheWrite = usage.cache_creation_input_tokens ?? 0
      const input = usage.prompt_tokens - cacheRead - cacheWrite, output = usage.completion_tokens
      if (![input, output, cacheRead, cacheWrite].every(n => Number.isSafeInteger(n) && n >= 0)) return
      this.usage = { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite }
    } catch { /* Invalid wire data cannot become provider-final usage. */ }
  }
  result(ended: boolean): ManagedBillingResult {
    if (this.requestKind === 'search') {
      // POO-488: fixed-price search — the success fact is transport-level
      // (2xx, complete, bounded, non-empty valid JSON body). Token counts
      // stay zero; the fixed-price settle and refund semantics ride the host
      // lease chain, so no per-token accounting exists here. A completed 2xx
      // without a readable non-empty body is a definitive no_output; error
      // statuses and interruptions stay unknown, like the image branch.
      const statusOk = this.httpStatus >= 200 && this.httpStatus < 300
      const providerFinal = statusOk && ended && !this.invalid && this.parsedJsonValid
      return {
        inputTokens: 0,
        outputTokens: 0,
        requestKind: 'search',
        ...(providerFinal ? { provenance: 'provider_final' as const } : {}),
        ...(this.model ? { actualModel: this.model } : {}),
        providerObservation: this.providerObservation,
        outputDisposition: providerFinal ? 'usable' : statusOk && ended && !this.invalid ? 'no_output' : 'unknown',
        terminalReason: ended ? 'transport_complete' : 'transport_interrupted',
      }
    }
    if (this.requestKind === 'image') {
      const providerFinal = this.httpStatus >= 200 && this.httpStatus < 300 && this.parsedJsonValid && ended && !this.invalid
      return {
        inputTokens: 0,
        outputTokens: 0,
        requestKind: 'image',
        ...(providerFinal ? { provenance: 'provider_final' as const } : {}),
        ...(this.model ? { actualModel: this.model } : {}),
        providerObservation: this.providerObservation,
        outputDisposition: providerFinal ? (this.usable ? 'usable' : 'no_output') : 'unknown',
        terminalReason: ended ? 'transport_complete' : 'transport_interrupted',
      }
    }
    return { inputTokens: 0, outputTokens: 0, ...this.usage,
      ...(this.usage && !this.invalid && (this.streaming ? this.providerEnded : ended) ? { provenance: 'provider_final' as const } : {}),
      ...(this.model ? { actualModel: this.model } : {}), providerObservation: this.providerObservation,
      outputDisposition: this.usable ? 'usable' : ended && !this.invalid ? 'no_output' : 'unknown',
      terminalReason: ended ? 'transport_complete' : 'transport_interrupted' }
  }
}
export const newManagedHostRequestId = () => `host-${randomUUID()}`
