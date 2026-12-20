/** Browser-safe protocol. This is the only bridge DTO source for SDK/Main/preload. */
export const SDK_PROTOCOL_VERSION = 1 as const
export const SDK_CHANNEL = 'polo-app-sdk:v1' as const
export const SDK_STATUS_CHANNEL = 'polo-app-sdk:status:v1' as const
export const SDK_SESSION_EVENT_CHANNEL = 'polo-app-sdk:session-event:v1' as const
export const SDK_SESSION_TOOL_CALL_CHANNEL = 'polo-app-sdk:session-tool-call:v1' as const
export type PoloErrorCode =
  | 'host_unavailable' | 'unsupported_host' | 'invalid_request'
  | 'capability_invalid' | 'route_not_found' | 'method_not_allowed'
  | 'request_too_large' | 'unsupported_media_type' | 'request_in_progress'
  | 'idempotency_conflict' | 'run_state_conflict' | 'run_finalized'
  | 'insufficient_credit' | 'in_flight_limit' | 'request_cancelled' | 'host_auth_failed'
  | 'host_failed' | 'host_configuration_unavailable' | 'metering_unconfirmed'
  | 'sink_unavailable' | 'shutting_down' | 'response_cache_full'
  | 'run_registry_full' | 'host_timed_out' | 'no_output'
  // Storage: a host that lacks the capability does not list the `storage` feature.
  | 'storage_unavailable' | 'storage_path_invalid' | 'storage_not_found'
  | 'storage_too_large' | 'storage_limit_exceeded' | 'storage_io_failed'
  // Publish: a host that lacks the capability does not list the `publish` feature.
  | 'publish_unavailable' | 'publish_unbound' | 'publish_bind_failed'
  | 'publish_invalid_input' | 'publish_failed'
  // Model selection: a host that lacks the capability does not list `model_selection`;
  // the requested model must also be on the space's open model list.
  | 'model_not_allowed'
  // POO-435: the host's backend thinking policy does not allow the requested
  // `thinkingLevel`; session creation fails instead of silently downgrading.
  | 'thinking_level_not_allowed'
  // Image generation (POO-250): a host that lacks the capability does not list `image_generation`.
  // Prefer `model_not_allowed` when the requested model is outside the space's open model list.
  | 'image_unavailable' | 'image_invalid_input' | 'image_failed'
  | 'image_model_not_allowed' | 'image_timeout'
  // Sandboxed Agent session (POO-242): a host that lacks the capability does not list `session`.
  | 'session_unavailable' | 'session_not_found' | 'session_busy'
  | 'session_disposed' | 'session_limit_exceeded' | 'step_limit'
  | 'tool_timeout' | 'tool_result_too_large' | 'time_limit'
  | 'credit_limit' | 'invalid_tool_call'
export interface QueryInput {
  prompt: string
  systemPrompt?: string
  responseFormat?: 'text' | 'json_object'
  maxOutputTokens?: number
  timeoutMs?: number
  /** Optional per-call model request; validated against the space's open model list host-side. */
  model?: string
  /** Optional inline base64 images (`data:image/(png|jpeg|jpg|webp);base64,...`, 1–8, <= 4 MiB each, <= 22 MiB total). Sent only when host lists `vision_input`. */
  images?: string[]
}
export type Settlement = 'pending' | 'confirmed' | 'no_charge' | 'unknown'
export interface PoloResult {
  status: 'completed' | 'partial'
  text: string
  requestId: string
  settlement: Settlement
}
export type PoloPhase = 'starting' | 'running' | 'settling' | 'completed' | 'cancelled' | 'failed'
export interface PoloStatus { phase: PoloPhase }
/** Protocol 1 only ever adds feature names; an older host simply lists fewer of them. */
export type HostFeature =
  | 'single_query' | 'cancel' | 'status' | 'storage' | 'publish' | 'model_selection'
  | 'image_generation' | 'vision_input' | 'storage_binary' | 'publish_binary'
  | 'session' | 'app_skills'
  // POO-435 (review M5): a host without this feature never sees
  // `thinkingLevel` — the client drops the field instead of tripping the
  // older host's unknown-key `invalid_request`.
  | 'thinking_level'
export interface HostInfo { protocolVersion: 1; features: readonly HostFeature[] }
export type Reply<T> = { ok: true; data: T } | { ok: false; error: { code: PoloErrorCode; settlement?: Settlement } }
export interface StorageEntry { path: string; kind: 'file' | 'dir'; bytes: number; modifiedAt: number }
export interface StorageInfo { usedBytes: number; fileCount: number; limits: { maxWriteBytes: number; maxTotalBytes: number } }
/** Direct children of the requested directory, sorted by path. */
export interface StorageList { entries: StorageEntry[] }
export interface StorageRead { text: string; modifiedAt: number; bytes: number }
export interface StorageReadBytes { base64: string; mimeType?: string; modifiedAt: number; bytes: number }
export interface StorageWriteResult { path: string; bytes: number; modifiedAt: number }
export type ImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp'
export interface ImageGenerateWireInput {
  prompt: string
  model?: string
  size?: `${number}x${number}`
  n?: number
  referenceImagePaths?: string[]
  outputDir?: string
}
export interface ImageGenerateInput extends ImageGenerateWireInput {
  signal?: AbortSignal
}
export interface ImageFileMeta {
  path: string
  mimeType: ImageMimeType
  bytes: number
  width?: number
  height?: number
}
export interface ImageResult {
  path: string
  mimeType: ImageMimeType
  bytes: number
  width?: number
  height?: number
  /** Present when `n > 1`: metadata for every image written to the App sandbox. */
  allImages?: ImageFileMeta[]
  requestId: string
  settlement: Settlement
}
export type ImageBatchItem = Omit<ImageGenerateInput, 'signal' | 'outputDir'> & { outputDir?: string }
export interface ImageBatchWireInput {
  items: ImageBatchItem[]
  model?: string
}
export interface ImageBatchInput extends ImageBatchWireInput {
  signal?: AbortSignal
}
/** BRC-04 (POO-247): a failed batch item may carry the settlement annex
 * (`pending`/`unknown` only) so hosts keep the product code instead of
 * overwriting it with `metering_unconfirmed`. Older clients that only read
 * `code` are unaffected; a missing field parses as `undefined`. */
export type ImageBatchItemResult =
  | { index: number; ok: true; result: ImageResult }
  | { index: number; ok: false; code: PoloErrorCode; settlement?: Settlement }
export interface ImageBatchResult {
  results: ImageBatchItemResult[]
  settlement: Settlement
}
export type PublishProvider = 'airdrop'
export interface PublishStatus { bound: boolean; provider: PublishProvider; account?: { id: string; name: string } }
export interface PublishBindResult { bound: true; provider: PublishProvider; account: { id: string; name: string } }
/** UTF-8 text, base64 binary, or a sandbox-relative `storagePath` read directly by Main. */
export type PublishFile =
  | { path: string; content: string }
  | { path: string; contentBase64: string; mimeType?: string }
  | { path: string; storagePath: string }
export interface PublishDeployInput { name: string; files: PublishFile[]; projectId?: string; verifyUrl?: boolean }
/** `version` is 0 when AirDrop reported no number (a new project on today's AirDrop); it is unknown, not an error. */
export interface PublishDeployResult {
  provider: PublishProvider
  projectId: string
  slug: string
  url: string
  version: number
  isPublic: boolean
  verified?: boolean
  verifyStatus?: number
}
export interface PublishVisibilityResult { provider: PublishProvider; projectId: string; isPublic: boolean }
export const APP_SANDBOX_HOST_TOOLS = [
  'file_sandbox',
  'image_generate',
  'image_batch',
  'image_crop',
  'preview_screenshot',
  'publish_airdrop',
] as const
export type AppSandboxHostToolName = (typeof APP_SANDBOX_HOST_TOOLS)[number]
export interface SessionToolDef {
  name: string
  description: string
  parameters: Record<string, unknown>
}
export interface SessionLimits {
  /**
   * Maximum model steps per session turn. Integer 1–32; 0 = unlimited steps
   * (POO-277). Absent → host default (16).
   */
  maxSteps?: number
  maxToolResultBytes?: number
  toolTimeoutMs?: number
  /**
   * Wall-clock cap for one session turn. Absent → host default (600_000, 10 min).
   * Allowed range [5_000, 1_800_000] (30 min): art-inclusive first builds can run
   * 16+ steps and exceed 10 minutes (POO-252 staging acceptance).
   */
  turnTimeoutMs?: number
  maxCreditsMicros?: number
}
export interface SessionCreateInput {
  projectDir?: string
  systemPrompt?: string
  model?: string
  /**
   * POO-435: caller-requested thinking level. Honored when the backend
   * thinking policy allows caller overrides and the level is in the allowed
   * set; otherwise session creation fails with `thinking_level_not_allowed`
   * (never a silent downgrade). Omitted → the backend policy, then the
   * built-in default (currently `max` — thinking stays on). Sent only when
   * the host lists the `thinking_level` feature; an older host receives the
   * create request WITHOUT this key (graceful downgrade, review M5).
   */
  thinkingLevel?: PoloThinkingLevel
  useBundledSkills?: boolean
  hostTools?: readonly AppSandboxHostToolName[]
  tools?: SessionToolDef[]
  compaction?: { instructions?: string }
  limits?: SessionLimits
}

/**
 * POO-435: the six thinking level ids, mirrored locally — this file is the
 * self-contained browser bridge DTO source and must not import workspace
 * packages. Keep in sync with `THINKING_LEVEL_IDS` in
 * `packages/shared/src/agent/thinking-levels.ts`.
 */
export const POLO_THINKING_LEVEL_IDS = ['off', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type PoloThinkingLevel = (typeof POLO_THINKING_LEVEL_IDS)[number]

export function validSessionThinkingLevel(value: unknown): value is PoloThinkingLevel {
  return typeof value === 'string' && (POLO_THINKING_LEVEL_IDS as readonly string[]).includes(value)
}
export interface SessionMessage {
  role: 'user' | 'assistant' | 'tool' | 'summary'
  content: string
  at: number
  toolName?: string
  toolCallId?: string
}
export type SessionEvent =
  | { type: 'step'; index: number; usage?: { inputTokens: number; outputTokens: number }; settlement?: Settlement }
  | { type: 'tool_call'; callId: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; callId: string; name: string; ok: boolean; summary?: string; truncated?: boolean }
  | { type: 'text'; text: string; delta?: boolean }
  | { type: 'compaction'; tokensBefore: number; tokensAfter: number; summary: string }
  | { type: 'done'; text: string; steps: number; toolCalls: number; settlement: Settlement }
  /** BRC-04 (POO-247): `settlement` rides failed events only when it is
   * `pending`/`unknown`, aligned with SessionTurnResult.settlement. */
  | { type: 'failed'; code: PoloErrorCode; reason: string; steps: number; partialText?: string; settlement?: Settlement }
export interface SessionPromptInput {
  text: string
  images?: string[]
}
export interface SessionTurnResult {
  status: 'completed' | 'failed' | 'cancelled'
  text: string
  steps: number
  toolCalls: number
  settlement: Settlement
  reason?: string
  code?: PoloErrorCode
}
export interface BundledSkillSummary {
  slug: string
  name: string
  description: string
}
export interface SessionEventEnvelope {
  sessionId: string
  turnId: string
  event: SessionEvent
}
export interface SessionToolCallRequest {
  sessionId: string
  turnId: string
  callId: string
  name: string
  args: Record<string, unknown>
  timeoutMs?: number
}
export interface SessionToolCallResult {
  ok: boolean
  content: string
  truncated?: boolean
}
/** Fixed capability surface; no channels, runtime identity, tokens, or raw IPC. */
export interface AppSdkHost {
  info(): Promise<Reply<HostInfo>>
  start(callId: string, input: QueryInput): Promise<Reply<PoloResult>>
  cancel(callId: string): Promise<Reply<{ accepted: boolean }>>
  onStatus(listener: (event: { callId: string; phase: PoloPhase }) => void): () => void
  /** Optional: present only when `HostInfo.features` lists `storage`. */
  storage?: {
    info(): Promise<Reply<StorageInfo>>
    list(path: string): Promise<Reply<StorageList>>
    read(path: string): Promise<Reply<StorageRead>>
    write(path: string, content: string): Promise<Reply<StorageWriteResult>>
    remove(path: string): Promise<Reply<{ path: string }>>
    reveal(path: string): Promise<Reply<{ path: string }>>
    /** Optional: present only when `HostInfo.features` also lists `storage_binary`. */
    readBytes?(path: string): Promise<Reply<StorageReadBytes>>
    writeBytes?(path: string, base64: string, mimeType?: string): Promise<Reply<StorageWriteResult>>
  }
  /** Optional: present only when `HostInfo.features` lists `publish`. */
  publish?: {
    status(): Promise<Reply<PublishStatus>>
    bind(): Promise<Reply<PublishBindResult>>
    bindWithToken(token: string): Promise<Reply<PublishBindResult>>
    deploy(input: PublishDeployInput): Promise<Reply<PublishDeployResult>>
    setVisibility(projectId: string, isPublic: boolean): Promise<Reply<PublishVisibilityResult>>
    forget(): Promise<Reply<{ bound: false }>>
  }
  /** Optional: present only when `HostInfo.features` lists `image_generation`. */
  image?: {
    generate(callId: string, input: ImageGenerateWireInput): Promise<Reply<ImageResult>>
    batch(callId: string, input: ImageBatchWireInput): Promise<Reply<ImageBatchResult>>
  }
  /** Optional: present only when `HostInfo.features` lists `session`. */
  session?: {
    create(input: SessionCreateInput): Promise<Reply<{ sessionId: string; bundledSkills: BundledSkillSummary[] }>>
    prompt(sessionId: string, turnId: string, input: SessionPromptInput): Promise<Reply<SessionTurnResult>>
    cancel(sessionId: string, turnId: string): Promise<Reply<{ accepted: boolean }>>
    getMessages(sessionId: string): Promise<Reply<{ messages: SessionMessage[]; summary: string | null }>>
    dispose(sessionId: string): Promise<Reply<{ disposed: boolean }>>
    onEvent(listener: (payload: SessionEventEnvelope) => void): () => void
    onToolCall(listener: (payload: SessionToolCallRequest) => void): () => void
    submitToolResult(callId: string, result: SessionToolCallResult, sessionId?: string): Promise<Reply<{ accepted: boolean }>>
  }
  /** Optional: present only when `HostInfo.features` lists `app_skills`. */
  skills?: {
    list(): Promise<Reply<{ skills: BundledSkillSummary[] }>>
  }
}
export function validCallId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}
/**
 * Model identifier accepted by `QueryInput.model` and image inputs: 1–128 characters
 * of lowercase letters, digits, `.`, `_`, `/` or `-`, starting alphanumeric.
 * Keep byte-identical with the shared host schema's `APP_AI_MODEL_ID_PATTERN`
 * in `packages/shared/src/product-spaces/app-runtime.ts` (the SDK is
 * browser-only and cannot import it).
 */
export const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._\/-]{0,127}$/
export const IMAGE_DATA_URL_MAX_BYTES = 4 * 1024 * 1024
export const QUERY_IMAGES_MAX_COUNT = 8
export const QUERY_IMAGES_MAX_TOTAL_BYTES = 22 * 1024 * 1024
const IMAGE_DATA_URL_PATTERN = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/]+={0,2})$/
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

/** Decoded byte length of a strict non-empty base64 string, or null if malformed. */
export function base64DecodedBytes(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) return null
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  const decoded = (value.length / 4) * 3 - padding
  return decoded > 0 ? decoded : null
}

/** Validates a `data:image/(png|jpeg|jpg|webp);base64,...` string within decoded byte bounds. */
export function validImageDataUrl(value: unknown, maxBytes = IMAGE_DATA_URL_MAX_BYTES): value is string {
  if (typeof value !== 'string') return false
  const match = IMAGE_DATA_URL_PATTERN.exec(value)
  if (!match) return false
  const decoded = base64DecodedBytes(match[2])
  return decoded !== null && decoded <= maxBytes
}

export function validQueryImages(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > QUERY_IMAGES_MAX_COUNT) return false
  let total = 0
  for (const item of value) {
    if (typeof item !== 'string') return false
    const match = IMAGE_DATA_URL_PATTERN.exec(item)
    if (!match) return false
    const decoded = base64DecodedBytes(match[2])
    if (decoded === null || decoded > IMAGE_DATA_URL_MAX_BYTES) return false
    total += decoded
    if (total > QUERY_IMAGES_MAX_TOTAL_BYTES) return false
  }
  return true
}

/** Defense in depth; the Main also applies the authoritative shared schema. */
export function validQuery(value: unknown): value is QueryInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  if (Object.keys(v).some(k => !['prompt', 'systemPrompt', 'responseFormat', 'maxOutputTokens', 'timeoutMs', 'model', 'images'].includes(k))) return false
  const bytes = (s: string) => new TextEncoder().encode(s).length
  return typeof v.prompt === 'string' && !!v.prompt.trim() && bytes(v.prompt) <= 1_048_576
    && (v.systemPrompt === undefined || typeof v.systemPrompt === 'string' && bytes(v.systemPrompt) <= 524_288)
    && (v.responseFormat === undefined || v.responseFormat === 'text' || v.responseFormat === 'json_object')
    && (v.maxOutputTokens === undefined || Number.isInteger(v.maxOutputTokens) && (v.maxOutputTokens as number) >= 1 && (v.maxOutputTokens as number) <= 131_072)
    && (v.timeoutMs === undefined || Number.isInteger(v.timeoutMs) && (v.timeoutMs as number) >= 1000 && (v.timeoutMs as number) <= 3_600_000)
    && (v.model === undefined || typeof v.model === 'string' && MODEL_ID_PATTERN.test(v.model))
    && (v.images === undefined || validQueryImages(v.images))
}

// ---- Storage, binary storage, image generation and publish (protocol 1, additive) ----
// The SDK rejects early with `invalid_request`; preload repeats the check before
// invoking; Main re-validates and answers with the specific capability error code.

export const STORAGE_MAX_SEGMENTS = 8
export const STORAGE_MAX_SEGMENT_LENGTH = 128
export const STORAGE_MAX_PATH_LENGTH = 512
export const STORAGE_BINARY_MAX_BYTES = 8 * 1024 * 1024
export const STORAGE_BINARY_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
] as const
export type StorageBinaryMimeType = (typeof STORAGE_BINARY_MIME_TYPES)[number]
export const IMAGE_PROMPT_MAX_BYTES = 8000
export const IMAGE_SIZE_MIN = 128
export const IMAGE_SIZE_MAX = 4096
export const IMAGE_MAX_N = 4
export const IMAGE_MAX_REFERENCE_PATHS = 4
export const IMAGE_BATCH_MAX_ITEMS = 20
export const IMAGE_OUTPUT_DIR_MAX_SEGMENTS = 7
export const IMAGE_OUTPUT_DIR_MAX_LENGTH = 450
export const PUBLISH_MAX_NAME_LENGTH = 200
export const PUBLISH_MAX_FILES = 500
export const PUBLISH_MAX_PROJECT_ID_LENGTH = 200
/** Single file upper bound (20 MiB) for publish.deploy. */
export const PUBLISH_MAX_FILE_BYTES = 20 * 1024 * 1024
/** Sum of the byte lengths of all file contents (50 MiB). */
export const PUBLISH_MAX_TOTAL_BYTES = 50 * 1024 * 1024
/** With the `u` flag this class matches only unpaired surrogates, never a valid pair. */
const LONE_SURROGATE = /\p{Surrogate}/u
const CONTROL_CHARACTER = /\p{Cc}/u
const FORBIDDEN_SEGMENT_CHARACTER = /[\\/:*?"<>|]/u
const GENERIC_MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
/** A JS string that encodes to UTF-8 losslessly. */
export function validText(value: unknown): value is string { return typeof value === 'string' && !LONE_SURROGATE.test(value) }
/**
 * App-relative sandbox path: `/`-separated, 1–8 segments of 1–128 characters,
 * total ≤ 512, no control characters or `\ / : * ? " < > |`, and no segment
 * that starts with `.` (which also excludes `.` and `..`). Never empty.
 */
export function validStoragePath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > STORAGE_MAX_PATH_LENGTH) return false
  const segments = value.split('/')
  if (segments.length > STORAGE_MAX_SEGMENTS) return false
  return segments.every(segment => segment.length >= 1 && segment.length <= STORAGE_MAX_SEGMENT_LENGTH
    && !CONTROL_CHARACTER.test(segment) && !FORBIDDEN_SEGMENT_CHARACTER.test(segment) && !segment.startsWith('.'))
}
/** `list` additionally accepts the empty string, meaning the sandbox root. */
export function validStorageListingPath(value: unknown): value is string { return value === '' || validStoragePath(value) }
export function validStorageWriteInput(value: unknown): value is { path: string; content: string } {
  return isPlainObject(value) && Object.keys(value).every(k => k === 'path' || k === 'content')
    && validStoragePath(value.path) && validText(value.content)
}
export function validStorageBinaryMimeType(value: unknown): value is StorageBinaryMimeType {
  return typeof value === 'string' && (STORAGE_BINARY_MIME_TYPES as readonly string[]).includes(value)
}
export function validStorageWriteBytesInput(value: unknown): value is { path: string; base64: string; mimeType?: StorageBinaryMimeType } {
  if (!isPlainObject(value) || Object.keys(value).some(k => k !== 'path' && k !== 'base64' && k !== 'mimeType')) return false
  if (!validStoragePath(value.path)) return false
  const decoded = base64DecodedBytes(value.base64)
  if (decoded === null) return false
  return value.mimeType === undefined || validStorageBinaryMimeType(value.mimeType)
}
export function validImageSize(value: unknown): value is `${number}x${number}` {
  if (typeof value !== 'string') return false
  const match = /^(\d+)x(\d+)$/.exec(value)
  if (!match) return false
  const width = Number(match[1])
  const height = Number(match[2])
  return Number.isInteger(width) && Number.isInteger(height)
    && width >= IMAGE_SIZE_MIN && width <= IMAGE_SIZE_MAX
    && height >= IMAGE_SIZE_MIN && height <= IMAGE_SIZE_MAX
}
export function validImageOutputDir(value: unknown): value is string {
  if (typeof value !== 'string' || !value) return false
  const normalized = value.endsWith('/') ? value.slice(0, -1) : value
  if (!normalized || normalized.length > IMAGE_OUTPUT_DIR_MAX_LENGTH) return false
  if (normalized.split('/').length > IMAGE_OUTPUT_DIR_MAX_SEGMENTS) return false
  return validStoragePath(normalized)
}
export function validImageGenerateInput(value: unknown): value is ImageGenerateWireInput {
  if (!isPlainObject(value)) return false
  if (Object.keys(value).some(k => !['prompt', 'model', 'size', 'n', 'referenceImagePaths', 'outputDir'].includes(k))) return false
  if (!validText(value.prompt) || !value.prompt.trim()) return false
  const promptBytes = utf8Bytes(value.prompt)
  if (promptBytes < 1 || promptBytes > IMAGE_PROMPT_MAX_BYTES) return false
  if (value.model !== undefined && (typeof value.model !== 'string' || !MODEL_ID_PATTERN.test(value.model))) return false
  if (value.size !== undefined && !validImageSize(value.size)) return false
  if (value.n !== undefined && (!Number.isInteger(value.n) || (value.n as number) < 1 || (value.n as number) > IMAGE_MAX_N)) return false
  if (value.referenceImagePaths !== undefined) {
    if (!Array.isArray(value.referenceImagePaths) || value.referenceImagePaths.length > IMAGE_MAX_REFERENCE_PATHS) return false
    if (!value.referenceImagePaths.every(validStoragePath)) return false
  }
  if (value.outputDir !== undefined && !validImageOutputDir(value.outputDir)) return false
  return true
}
export function validImageBatchInput(value: unknown): value is ImageBatchWireInput {
  if (!isPlainObject(value)) return false
  if (Object.keys(value).some(k => k !== 'items' && k !== 'model')) return false
  if (value.model !== undefined && (typeof value.model !== 'string' || !MODEL_ID_PATTERN.test(value.model))) return false
  if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > IMAGE_BATCH_MAX_ITEMS) return false
  return value.items.every(validImageGenerateInput)
}
/** AirDrop API token shape accepted by `bindWithToken`. */
export function validPublishToken(value: unknown): value is string {
  return typeof value === 'string' && /^airdrop_[0-9a-f]{32}$/.test(value)
}
export function validPublishVisibilityInput(value: unknown): value is { projectId: string; isPublic: boolean } {
  return isPlainObject(value) && Object.keys(value).every(k => k === 'projectId' || k === 'isPublic')
    && validPublishProjectId(value.projectId) && typeof value.isPublic === 'boolean'
}
export function validPublishProjectId(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= PUBLISH_MAX_PROJECT_ID_LENGTH
}
export function utf8Bytes(text: string): number { return new TextEncoder().encode(text).length }
/**
 * Deploy input: non-blank `name` ≤ 200 characters, 1–500 files whose paths
 * follow the storage rule and whose contents are UTF-8 text, base64 binary,
 * or a sandbox-relative `storagePath`, single file ≤ 20 MiB, total ≤ 50 MiB,
 * optional non-blank `projectId` ≤ 200 characters, and optional `verifyUrl`.
 * A repeated path is left to the host (the last content wins).
 */
export function validPublishDeployInput(value: unknown): value is PublishDeployInput {
  if (!isPlainObject(value) || Object.keys(value).some(k => !['name', 'files', 'projectId', 'verifyUrl'].includes(k))) return false
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > PUBLISH_MAX_NAME_LENGTH) return false
  if (value.projectId !== undefined && !validPublishProjectId(value.projectId)) return false
  if (value.verifyUrl !== undefined && typeof value.verifyUrl !== 'boolean') return false
  if (!Array.isArray(value.files) || value.files.length < 1 || value.files.length > PUBLISH_MAX_FILES) return false
  let total = 0
  for (const file of value.files) {
    if (!isPlainObject(file) || !validStoragePath(file.path)) return false
    const keys = Object.keys(file)
    const hasContent = 'content' in file
    const hasBase64 = 'contentBase64' in file
    const hasStoragePath = 'storagePath' in file
    // Exactly one source form per file.
    if (Number(hasContent) + Number(hasBase64) + Number(hasStoragePath) !== 1) return false
    if (hasContent) {
      if (keys.some(k => k !== 'path' && k !== 'content')) return false
      if (!validText(file.content)) return false
      const size = utf8Bytes(file.content)
      if (size > PUBLISH_MAX_FILE_BYTES) return false
      total += size
    } else if (hasBase64) {
      if (keys.some(k => k !== 'path' && k !== 'contentBase64' && k !== 'mimeType')) return false
      if (typeof file.contentBase64 !== 'string') return false
      if (file.mimeType !== undefined && (typeof file.mimeType !== 'string' || file.mimeType.length > 128 || !GENERIC_MIME_PATTERN.test(file.mimeType))) return false
      const size = file.contentBase64 === '' ? 0 : base64DecodedBytes(file.contentBase64)
      if (size === null || size > PUBLISH_MAX_FILE_BYTES) return false
      total += size
    } else {
      if (keys.some(k => k !== 'path' && k !== 'storagePath')) return false
      if (!validStoragePath(file.storagePath)) return false
    }
    if (total > PUBLISH_MAX_TOTAL_BYTES) return false
  }
  return true
}

// ---- Sandboxed Agent session (POO-242, protocol 1, additive) ----

export const SESSION_PROJECT_DIR_MAX_SEGMENTS = 6
export const SESSION_SYSTEM_PROMPT_MAX_BYTES = 524_288
export const SESSION_PROMPT_MAX_BYTES = 1_048_576
export const SESSION_MAX_TOOLS = 32
export const SESSION_TOOL_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/
export const SESSION_TOOL_DESCRIPTION_MAX_LENGTH = 2048
export const SESSION_COMPACTION_INSTRUCTIONS_MAX_LENGTH = 4096
export const SESSION_LIMITS_DEFAULTS = {
  maxSteps: 16,
  maxToolResultBytes: 65_536,
  toolTimeoutMs: 30_000,
  turnTimeoutMs: 600_000,
} as const
export const SESSION_LIMITS_BOUNDS = {
  maxSteps: { min: 1, max: 32 },
  maxToolResultBytes: { min: 1024, max: 65_536 },
  toolTimeoutMs: { min: 1000, max: 30_000 },
  turnTimeoutMs: { min: 5000, max: 1_800_000 },
} as const
/**
 * POO-277: `maxSteps: 0` means unlimited steps per session turn. The finite
 * range (1–32) lives in `SESSION_LIMITS_BOUNDS.maxSteps`.
 */
export const SESSION_MAX_STEPS_UNLIMITED = 0

export function validSessionProjectDir(value: unknown): value is string {
  if (value === '') return true
  if (!validStoragePath(value)) return false
  return value.split('/').length <= SESSION_PROJECT_DIR_MAX_SEGMENTS
}

export function validAppSandboxHostToolName(value: unknown): value is AppSandboxHostToolName {
  return typeof value === 'string' && (APP_SANDBOX_HOST_TOOLS as readonly string[]).includes(value)
}

export function validSessionToolDef(value: unknown): value is SessionToolDef {
  if (!isPlainObject(value)) return false
  if (Object.keys(value).some(k => k !== 'name' && k !== 'description' && k !== 'parameters')) return false
  if (typeof value.name !== 'string' || !SESSION_TOOL_NAME_PATTERN.test(value.name)) return false
  if (!validText(value.description) || !value.description.trim() || value.description.length > SESSION_TOOL_DESCRIPTION_MAX_LENGTH) return false
  if (!isPlainObject(value.parameters)) return false
  return true
}

export function validSessionLimits(value: unknown): value is SessionLimits {
  if (!isPlainObject(value)) return false
  if (Object.keys(value).some(k => !['maxSteps', 'maxToolResultBytes', 'toolTimeoutMs', 'turnTimeoutMs', 'maxCreditsMicros'].includes(k))) return false
  // POO-277: maxSteps 0 (SESSION_MAX_STEPS_UNLIMITED) = unlimited steps — allowed as a
  // special value on top of the finite 1–32 bounds; anything else non-integer or
  // out of range stays invalid.
  if (value.maxSteps !== undefined && value.maxSteps !== SESSION_MAX_STEPS_UNLIMITED && (!Number.isInteger(value.maxSteps) || (value.maxSteps as number) < SESSION_LIMITS_BOUNDS.maxSteps.min || (value.maxSteps as number) > SESSION_LIMITS_BOUNDS.maxSteps.max)) return false
  if (value.maxToolResultBytes !== undefined && (!Number.isInteger(value.maxToolResultBytes) || (value.maxToolResultBytes as number) < SESSION_LIMITS_BOUNDS.maxToolResultBytes.min || (value.maxToolResultBytes as number) > SESSION_LIMITS_BOUNDS.maxToolResultBytes.max)) return false
  if (value.toolTimeoutMs !== undefined && (!Number.isInteger(value.toolTimeoutMs) || (value.toolTimeoutMs as number) < SESSION_LIMITS_BOUNDS.toolTimeoutMs.min || (value.toolTimeoutMs as number) > SESSION_LIMITS_BOUNDS.toolTimeoutMs.max)) return false
  if (value.turnTimeoutMs !== undefined && (!Number.isInteger(value.turnTimeoutMs) || (value.turnTimeoutMs as number) < SESSION_LIMITS_BOUNDS.turnTimeoutMs.min || (value.turnTimeoutMs as number) > SESSION_LIMITS_BOUNDS.turnTimeoutMs.max)) return false
  if (value.maxCreditsMicros !== undefined && (!Number.isSafeInteger(value.maxCreditsMicros) || (value.maxCreditsMicros as number) < 1)) return false
  return true
}

export function validSessionCreateInput(value: unknown): value is SessionCreateInput {
  if (!isPlainObject(value)) return false
  if (Object.keys(value).some(k => !['projectDir', 'systemPrompt', 'model', 'thinkingLevel', 'useBundledSkills', 'hostTools', 'tools', 'compaction', 'limits'].includes(k))) return false
  if (value.projectDir !== undefined && !validSessionProjectDir(value.projectDir)) return false
  if (value.systemPrompt !== undefined && (!validText(value.systemPrompt) || utf8Bytes(value.systemPrompt) > SESSION_SYSTEM_PROMPT_MAX_BYTES)) return false
  if (value.model !== undefined && (typeof value.model !== 'string' || !MODEL_ID_PATTERN.test(value.model))) return false
  if (value.thinkingLevel !== undefined && !validSessionThinkingLevel(value.thinkingLevel)) return false
  if (value.useBundledSkills !== undefined && typeof value.useBundledSkills !== 'boolean') return false
  if (value.hostTools !== undefined) {
    if (!Array.isArray(value.hostTools) || !value.hostTools.every(validAppSandboxHostToolName)) return false
  }
  if (value.tools !== undefined) {
    if (!Array.isArray(value.tools) || value.tools.length > SESSION_MAX_TOOLS) return false
    const seen = new Set<string>()
    for (const tool of value.tools) {
      if (!validSessionToolDef(tool)) return false
      if (seen.has(tool.name)) return false
      seen.add(tool.name)
    }
  }
  if (value.compaction !== undefined) {
    if (!isPlainObject(value.compaction)) return false
    if (Object.keys(value.compaction).some(k => k !== 'instructions')) return false
    if (value.compaction.instructions !== undefined && (!validText(value.compaction.instructions) || value.compaction.instructions.length > SESSION_COMPACTION_INSTRUCTIONS_MAX_LENGTH)) return false
  }
  if (value.limits !== undefined && !validSessionLimits(value.limits)) return false
  return true
}

export function validSessionPromptInput(value: unknown): value is SessionPromptInput {
  if (!isPlainObject(value)) return false
  if (Object.keys(value).some(k => k !== 'text' && k !== 'images')) return false
  if (!validText(value.text) || !value.text.trim()) return false
  const size = utf8Bytes(value.text)
  if (size < 1 || size > SESSION_PROMPT_MAX_BYTES) return false
  if (value.images !== undefined && !validQueryImages(value.images)) return false
  return true
}

export function validSessionToolCallResult(value: unknown): value is SessionToolCallResult {
  if (!isPlainObject(value)) return false
  if (Object.keys(value).some(k => k !== 'ok' && k !== 'content' && k !== 'truncated')) return false
  if (typeof value.ok !== 'boolean') return false
  if (!validText(value.content)) return false
  if (utf8Bytes(value.content) > SESSION_LIMITS_BOUNDS.maxToolResultBytes.max + 1024) return false
  if (value.truncated !== undefined && typeof value.truncated !== 'boolean') return false
  return true
}
