import { z } from 'zod'

import { MAX_OUTPUT_TOKENS_MAX } from '../agent/host-llm-contract.ts'

export const PRODUCT_SPACE_APP_RUNTIME_IDENTITY_CONTRACT =
  'product-space-app-runtime-identity.v1' as const
export const LOCAL_APP_API_CONTRACT = 'local-app-api.v1' as const
export const RUNTIME_PROJECTION_CONTRACT = 'runtime-projection.v1' as const
export const RUNTIME_PROJECTION_CONTRACT_VERSION = 1
export const LOCAL_APP_API_CONTRACT_VERSION = 1
export const APP_API_CAPABILITY_TTL_MS = 24 * 60 * 60 * 1000

/**
 * Immutable runtime identity. `workspaceId` is deliberately NOT part of the
 * runtime key (POO-47 tuple); it is an independent execution/projection field.
 * `catalogEntryId` is a launch-time re-verification index only.
 */
export interface ProductSpaceAppRuntimeIdentity {
  accountId: string
  productSpaceId: string
  artifactInstanceId: string
  versionId: string
  version: string
}

export function createProductSpaceAppRuntimeIdentityKey(
  identity: ProductSpaceAppRuntimeIdentity,
): string {
  return JSON.stringify([
    'product-space-app-runtime',
    1,
    identity.accountId,
    identity.productSpaceId,
    identity.artifactInstanceId,
    identity.versionId,
  ])
}

export type AppApiStableErrorCode =
  | 'invalid_request'
  | 'capability_invalid'
  | 'route_not_found'
  | 'method_not_allowed'
  | 'request_too_large'
  | 'unsupported_media_type'
  | 'request_in_progress'
  | 'idempotency_conflict'
  | 'run_state_conflict'
  | 'run_finalized'
  | 'insufficient_credit'
  /** POO-239: post-paid in-flight ceiling — a DEFINITIVE admission/run-start
   * rejection (HTTP 409), never an unknown outcome. */
  | 'in_flight_limit'
  | 'request_cancelled'
  | 'host_auth_failed'
  | 'host_failed'
  | 'host_configuration_unavailable'
  | 'metering_unconfirmed'
  | 'sink_unavailable'
  | 'shutting_down'
  | 'response_cache_full'
  | 'run_registry_full'
  | 'host_timed_out'
  | 'no_output'
  /** POO-241: the App requested a per-call `model` that is not on the
   * connection's open model list (host worker `selectExactModel` refused).
   * Pre-dispatch and definitive, like invalid_request — no provider receipt. */
  | 'model_not_allowed'
  /** POO-250: image generation stable error codes. */
  | 'image_unavailable'
  | 'image_invalid_input'
  | 'image_failed'
  | 'image_model_not_allowed'
  | 'image_timeout'

export interface AppApiSuccessBody<T> {
  contractVersion: typeof LOCAL_APP_API_CONTRACT_VERSION
  ok: true
  data: T
}
export interface AppApiErrorBody {
  contractVersion: typeof LOCAL_APP_API_CONTRACT_VERSION
  ok: false
  error: { code: AppApiStableErrorCode }
}

const APP_API_UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** Content-free identifiers are strict UUID v4 — v1/v5/nil are rejected. */
const appApiUuid = z
  .string()
  .regex(APP_API_UUID_V4_PATTERN, 'must be a UUID v4')

/** Plan wire limits are UTF-8 BYTE bounds, not JS character counts. */
const byteBoundedString = (maxBytes: number, minBytes = 1) =>
  z
    .string()
    .refine(
      value => {
        const bytes = Buffer.byteLength(value, 'utf8')
        return bytes >= minBytes && bytes <= maxBytes
      },
      { message: `must be between ${minBytes} and ${maxBytes} UTF-8 bytes` },
    )

export const AppApiRunStartSchema = z.object({ runId: appApiUuid }).strict()
/**
 * Model identifier accepted by `AppAiQuerySchema.model` (POO-241): 1–128
 * characters of lowercase letters, digits, `.`, `_`, `/` or `-`, starting
 * alphanumeric. Keep byte-identical with the SDK's `MODEL_ID_PATTERN` in
 * `packages/sdk/src/protocol.ts` (the SDK is browser-only and cannot import
 * this module). Only checked for shape here; membership in the connection's
 * open model list is enforced by the host worker (`selectExactModel`).
 */
export const APP_AI_MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._\/-]{0,127}$/

/** POO-250: inline data URL accepted by `AppAiQuerySchema.images` and `AppImageQuerySchema.referenceImages`. */
export const APP_AI_IMAGE_DATA_URL_PATTERN = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/]+={0,2})$/
export const APP_AI_IMAGE_MAX_SINGLE_BYTES = 4 * 1024 * 1024
export const APP_AI_IMAGES_MAX_COUNT = 8
export const APP_AI_IMAGES_MAX_TOTAL_BYTES = 22 * 1024 * 1024
export const APP_IMAGE_PROMPT_MAX_BYTES = 8000
export const APP_IMAGE_SIZE_MIN = 128
export const APP_IMAGE_SIZE_MAX = 4096
export const APP_IMAGE_OUTPUT_DIR_MAX_SEGMENTS = 7
export const APP_IMAGE_OUTPUT_DIR_MAX_LENGTH = 450

function decodedBase64Bytes(b64: string): number | null {
  if (b64.length === 0 || b64.length % 4 !== 0) return null
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
  const decoded = (b64.length / 4) * 3 - padding
  return decoded > 0 ? decoded : null
}

function validInlineImageDataUrl(value: string, maxBytes = APP_AI_IMAGE_MAX_SINGLE_BYTES): number | null {
  const match = APP_AI_IMAGE_DATA_URL_PATTERN.exec(value)
  if (!match) return null
  const decoded = decodedBase64Bytes(match[2]!)
  return decoded !== null && decoded <= maxBytes ? decoded : null
}

const CONTROL_CHAR_PATTERN = /\p{Cc}/u
const FORBIDDEN_PATH_CHAR_PATTERN = /[\\/:*?"<>|]/u

function validAppSandboxPath(value: string): boolean {
  if (!value || value.length > 512) return false
  const segments = value.split('/')
  if (segments.length > 8) return false
  return segments.every(segment =>
    segment.length >= 1
    && segment.length <= 128
    && !CONTROL_CHAR_PATTERN.test(segment)
    && !FORBIDDEN_PATH_CHAR_PATTERN.test(segment)
    && !segment.startsWith('.'),
  )
}

function validAppImageOutputDir(value: string): boolean {
  if (!value) return false
  const normalized = value.endsWith('/') ? value.slice(0, -1) : value
  if (!normalized || normalized.length > APP_IMAGE_OUTPUT_DIR_MAX_LENGTH) return false
  if (normalized.split('/').length > APP_IMAGE_OUTPUT_DIR_MAX_SEGMENTS) return false
  return validAppSandboxPath(normalized)
}

function validAppImageSize(value: string): boolean {
  const match = /^(\d+)x(\d+)$/.exec(value)
  if (!match) return false
  const width = Number(match[1])
  const height = Number(match[2])
  return Number.isInteger(width) && Number.isInteger(height)
    && width >= APP_IMAGE_SIZE_MIN && width <= APP_IMAGE_SIZE_MAX
    && height >= APP_IMAGE_SIZE_MIN && height <= APP_IMAGE_SIZE_MAX
}

export const AppAiQuerySchema = z.object({
  runId: appApiUuid,
  requestId: appApiUuid,
  prompt: byteBoundedString(1_048_576),
  systemPrompt: byteBoundedString(524_288, 0).optional(),
  responseFormat: z.enum(['text', 'json_object']).optional(),
  /** Omitted = the selected model's own output limit (per-model cap, resolved by the host worker). */
  maxOutputTokens: z.number().int().min(1).max(MAX_OUTPUT_TOKENS_MAX).optional(),
  timeoutMs: z.number().int().min(1000).max(3_600_000),
  /** POO-241: optional per-call model request; omitted = the space default model. */
  model: z.string().regex(APP_AI_MODEL_ID_PATTERN, 'must be a model identifier').optional(),
  /** POO-250: optional inline base64 images (1–8, each <= 4 MiB, total <= 22 MiB decoded). */
  images: z
    .array(z.string())
    .min(1)
    .max(APP_AI_IMAGES_MAX_COUNT)
    .refine(
      items => {
        let total = 0
        for (const item of items) {
          const decoded = validInlineImageDataUrl(item, APP_AI_IMAGE_MAX_SINGLE_BYTES)
          if (decoded === null) return false
          total += decoded
          if (total > APP_AI_IMAGES_MAX_TOTAL_BYTES) return false
        }
        return true
      },
      { message: 'images must be 1-8 inline data:image/(png|jpeg|jpg|webp);base64 URLs (<= 4 MiB each, <= 22 MiB total)' },
    )
    .optional(),
}).strict()

/** POO-250: image generation request contract for `/ai/image` and `dispatchBrowserImage`. */
export const AppImageQuerySchema = z.object({
  runId: appApiUuid,
  requestId: appApiUuid,
  prompt: byteBoundedString(APP_IMAGE_PROMPT_MAX_BYTES).refine(value => value.trim().length > 0, {
    message: 'prompt must be non-blank',
  }),
  model: z.string().regex(APP_AI_MODEL_ID_PATTERN, 'must be a model identifier').optional(),
  size: z.string().refine(validAppImageSize, {
    message: 'size must be WxH with dimensions between 128 and 4096',
  }).optional(),
  n: z.number().int().min(1).max(4).optional(),
  referenceImages: z
    .array(
      z.string().refine(
        value => validInlineImageDataUrl(value, APP_AI_IMAGE_MAX_SINGLE_BYTES) !== null,
        { message: 'reference image must be an inline data:image/(png|jpeg|jpg|webp);base64 URL (<= 4 MiB)' },
      ),
    )
    .min(1)
    .max(4)
    .optional(),
  outputDir: z.string().refine(validAppImageOutputDir, {
    message: 'outputDir must be a valid sandbox relative directory (<= 7 segments, <= 450 chars)',
  }).optional(),
}).strict()
export const AppApiRunFinishSchema = z.object({
  runId: appApiUuid,
  status: z.enum(['completed', 'failed', 'cancelled', 'unknown']),
}).strict()
export const AppApiResultReportSchema = z.object({
  runId: appApiUuid,
  requestId: appApiUuid,
  resultId: appApiUuid,
  title: z.string().min(1).max(256),
  summary: z.string().min(1).max(1024).optional(),
  associatedFileIds: z.array(appApiUuid).max(32).optional(),
}).strict()
export const AppApiFileReportSchema = z.object({
  runId: appApiUuid,
  requestId: appApiUuid,
  fileId: appApiUuid,
  source: z.enum(['app_import', 'app_export']),
  displayName: z.string().min(1).max(512),
  candidatePath: z.string().min(1).max(4096),
}).strict()

/** Non-secret runtime projection owned by the single AppRuntimeCenter. */
export interface AppRuntimeProjection {
  contractVersion: typeof RUNTIME_PROJECTION_CONTRACT_VERSION
  identityKey: string
  identity: ProductSpaceAppRuntimeIdentity
  workspaceId: string
  executionId: string
  runtimeGeneration: number
  scopeGeneration: number
  runtimeKind: 'python' | 'js' | 'static'
  status: 'starting' | 'running' | 'stopped' | 'failed'
  revision: number
  error?: { code: string }
}
