/** Browser-safe protocol. This is the only bridge DTO source for SDK/Main/preload. */
export const SDK_PROTOCOL_VERSION = 1 as const
export const SDK_CHANNEL = 'polo-app-sdk:v1' as const
export const SDK_STATUS_CHANNEL = 'polo-app-sdk:status:v1' as const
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
export interface QueryInput {
  prompt: string
  systemPrompt?: string
  responseFormat?: 'text' | 'json_object'
  maxOutputTokens?: number
  timeoutMs?: number
  /** Optional per-call model request; validated against the space's open model list host-side. */
  model?: string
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
export type HostFeature = 'single_query' | 'cancel' | 'status' | 'storage' | 'publish' | 'model_selection'
export interface HostInfo { protocolVersion: 1; features: readonly HostFeature[] }
export type Reply<T> = { ok: true; data: T } | { ok: false; error: { code: PoloErrorCode } }
export interface StorageEntry { path: string; kind: 'file' | 'dir'; bytes: number; modifiedAt: number }
export interface StorageInfo { usedBytes: number; fileCount: number; limits: { maxWriteBytes: number; maxTotalBytes: number } }
/** Direct children of the requested directory, sorted by path. */
export interface StorageList { entries: StorageEntry[] }
export interface StorageRead { text: string; modifiedAt: number; bytes: number }
export interface StorageWriteResult { path: string; bytes: number; modifiedAt: number }
export type PublishProvider = 'airdrop'
export interface PublishStatus { bound: boolean; provider: PublishProvider; account?: { id: string; name: string } }
export interface PublishBindResult { bound: true; provider: PublishProvider; account: { id: string; name: string } }
/** UTF-8 text only. */
export interface PublishFile { path: string; content: string }
export interface PublishDeployInput { name: string; files: PublishFile[]; projectId?: string }
/** `version` is 0 when AirDrop reported no number (a new project on today's AirDrop); it is unknown, not an error. */
export interface PublishDeployResult { provider: PublishProvider; projectId: string; slug: string; url: string; version: number; isPublic: boolean }
export interface PublishVisibilityResult { provider: PublishProvider; projectId: string; isPublic: boolean }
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
}
export function validCallId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}
/**
 * Model identifier accepted by `QueryInput.model`: 1–128 characters of
 * lowercase letters, digits, `.`, `_`, `/` or `-`, starting alphanumeric.
 * Keep byte-identical with the shared host schema's `APP_AI_MODEL_ID_PATTERN`
 * in `packages/shared/src/product-spaces/app-runtime.ts` (the SDK is
 * browser-only and cannot import it).
 */
export const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._\/-]{0,127}$/
/** Defense in depth; the Main also applies the authoritative shared schema. */
export function validQuery(value: unknown): value is QueryInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  if (Object.keys(v).some(k => !['prompt', 'systemPrompt', 'responseFormat', 'maxOutputTokens', 'timeoutMs', 'model'].includes(k))) return false
  const bytes = (s: string) => new TextEncoder().encode(s).length
  return typeof v.prompt === 'string' && !!v.prompt.trim() && bytes(v.prompt) <= 1_048_576
    && (v.systemPrompt === undefined || typeof v.systemPrompt === 'string' && bytes(v.systemPrompt) <= 524_288)
    && (v.responseFormat === undefined || v.responseFormat === 'text' || v.responseFormat === 'json_object')
    && (v.maxOutputTokens === undefined || Number.isInteger(v.maxOutputTokens) && (v.maxOutputTokens as number) >= 1 && (v.maxOutputTokens as number) <= 131_072)
    && (v.timeoutMs === undefined || Number.isInteger(v.timeoutMs) && (v.timeoutMs as number) >= 1000 && (v.timeoutMs as number) <= 3_600_000)
    && (v.model === undefined || typeof v.model === 'string' && MODEL_ID_PATTERN.test(v.model))
}

// ---- Storage and publish (protocol 1, additive) --------------------------------
// The SDK rejects early with `invalid_request`; preload repeats the check before
// invoking; Main re-validates and answers with the specific storage/publish code.

export const STORAGE_MAX_SEGMENTS = 8
export const STORAGE_MAX_SEGMENT_LENGTH = 128
export const STORAGE_MAX_PATH_LENGTH = 512
export const PUBLISH_MAX_NAME_LENGTH = 200
export const PUBLISH_MAX_FILES = 200
export const PUBLISH_MAX_PROJECT_ID_LENGTH = 200
/** Sum of the UTF-8 byte lengths of all file contents. */
export const PUBLISH_MAX_TOTAL_BYTES = 10_485_760
/** With the `u` flag this class matches only unpaired surrogates, never a valid pair. */
const LONE_SURROGATE = /\p{Surrogate}/u
const CONTROL_CHARACTER = /\p{Cc}/u
const FORBIDDEN_SEGMENT_CHARACTER = /[\\/:*?"<>|]/u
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
 * Deploy input: non-blank `name` ≤ 200 characters, 1–200 files whose paths
 * follow the storage rule and whose contents are JS strings, total ≤ 10 MiB of
 * UTF-8, and an optional non-blank `projectId` ≤ 200 characters. A repeated
 * path is left to the host (the last content wins).
 */
export function validPublishDeployInput(value: unknown): value is PublishDeployInput {
  if (!isPlainObject(value) || Object.keys(value).some(k => !['name', 'files', 'projectId'].includes(k))) return false
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > PUBLISH_MAX_NAME_LENGTH) return false
  if (value.projectId !== undefined && !validPublishProjectId(value.projectId)) return false
  if (!Array.isArray(value.files) || value.files.length < 1 || value.files.length > PUBLISH_MAX_FILES) return false
  let total = 0
  for (const file of value.files) {
    if (!isPlainObject(file) || Object.keys(file).some(k => k !== 'path' && k !== 'content')) return false
    if (!validStoragePath(file.path) || !validText(file.content)) return false
    total += utf8Bytes(file.content)
    if (total > PUBLISH_MAX_TOTAL_BYTES) return false
  }
  return true
}
