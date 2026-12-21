import { parseProviderCorrelation, type ProviderCorrelationV1, type ProviderObservationV1 } from './generated/provider-observation.ts'
import type { ThinkingLevel } from '../../shared/src/agent/thinking-levels.ts'
import { Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
export const HOST_PARENT_MARKER = 'sessionless-host-llm-executor.v1'
export const ID_LIMIT = 8192
/** Worker wire cap on a single retained result text. 2 MiB covers the maxOutputTokens hard cap
 *  (131_072 tokens) at worst-case UTF-8 density (CJK ~3 B/char, ~8-16 B/token), so a full-budget
 *  generation can never trip result_too_large. Sync obligation: apps/electron's
 *  QUERY_TEXT_RESERVATION_BYTES (apps/electron/src/main/local-app-runtime/app-api-run-state.ts)
 *  must stay >= this limit — the invariant "admission reservation >= final retained bytes". The
 *  two packages must not depend on each other; the contract is pinned by that package's
 *  __tests__/app-api-run-state.reservation.test.ts importing both constants. */
export const TEXT_LIMIT = 2 * 1024 * 1024
/** Upper bound of the wire timeoutMs range below. Exported so the worker deadline armer
 *  (host-completion.ts armDeadline) gates on the SAME value: an explicit timeoutMs the wire
 *  accepts must always arm the deadline, otherwise the stream's ~9e15 timeoutRemainingMs
 *  fallback reaches the provider SDK's setTimeout, which Node/Bun clamp to 1ms — the request
 *  aborts instantly (POL-280 P1). */
export const TIMEOUT_MS_WIRE_MAX = 3_600_000
const PROMPT_LIMIT = 1_048_576
const SYSTEM_LIMIT = 524_288
const CRED_LIMIT = 65_536
const REASON_LIMIT = 1024
const RESULT_LIMIT = 4_194_304
export type HostFailureKind = 'invalid_worker_message' | 'result_too_large' | 'catalog_model_missing' | 'deadline_exceeded' | 'retry_blocked'
  | 'provider_rejected_credentials' | 'provider_request_failed' | 'provider_error_terminal' | 'provider_aborted' | 'unexpected_terminal' | 'empty_text' | 'provider_usage_invalid' | 'json_object_required'
export const HOST_ERRORS: Readonly<Record<HostFailureKind, readonly [string, string, string, string]>> = {
  invalid_worker_message: ['failed', 'provider_protocol_error', 'invalid_worker_message', 'Host LLM worker protocol failed'],
  result_too_large: ['failed', 'provider_protocol_error', 'result_too_large', 'Host LLM worker result exceeds the wire limit'],
  catalog_model_missing: ['failed', 'provider_protocol_error', 'catalog_model_missing', 'Model is not available in the sealed provider catalog'],
  deadline_exceeded: ['timed_out', 'timed_out', 'deadline_exceeded', 'Host LLM request timed out'],
  retry_blocked: ['failed', 'provider_failed', 'retry_blocked', 'LLM provider attempted an unsupported retry'],
  provider_rejected_credentials: ['failed', 'auth_failed', 'provider_rejected_credentials', 'LLM provider rejected the connection credential'],
  provider_request_failed: ['failed', 'provider_failed', 'provider_request_failed', 'LLM provider request failed'],
  provider_error_terminal: ['failed', 'provider_failed', 'provider_error_terminal', 'LLM provider request failed'],
  provider_aborted: ['failed', 'provider_failed', 'provider_aborted', 'LLM provider request failed'],
  unexpected_terminal: ['failed', 'provider_protocol_error', 'unexpected_terminal', 'LLM provider returned an unsupported terminal event'],
  empty_text: ['no_output', 'no_output', 'empty_text', 'LLM provider returned no output'],
  provider_usage_invalid: ['failed', 'invalid_usage', 'provider_usage_invalid', 'LLM provider returned invalid usage'],
  json_object_required: ['failed', 'invalid_structured_output', 'json_object_required', 'LLM provider returned invalid structured output'],
}
export type HostWorkerCredential = { type: 'api_key'; value: string } | { type: 'oauth_access'; value: string } | { type: 'iam'; accessKeyId: string; secretAccessKey: string; sessionToken?: string; region: string } | { type: 'none' }
export interface ValidatedHostRequest {
  providerCorrelation?: ProviderCorrelationV1
  requestId: string; model: string; prompt: string; systemPrompt: string; responseFormat: 'text' | 'json_object'
  images?: Array<{ mimeType: string; data: string }>
  /** Omitted resolves to the selected model's own catalog limit inside the worker. */
  maxOutputTokens?: number; timeoutMs: number; routeKind: 'catalog' | 'custom'; provider: string; api: 'openai-completions' | 'anthropic-messages'
  /** POO-435 (review R4): effective thinking level resolved by the host main process
   *  (caller → policy → built-in default max). Absent on requests from older hosts —
   *  the worker then keeps the pre-POO-435 behavior (no reasoning option). */
  thinkingLevel?: ThinkingLevel
  transportHref: string; credential: HostWorkerCredential
}
export type HostRequestVerdict = { kind: 'valid'; request: ValidatedHostRequest } | { kind: 'invalid' } | { kind: 'oversize' }
export interface HostResultUsage {
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; totalTokens: number; reportedModel: string
  terminalReason: 'stop' | 'length'; provenance: 'provider_final'
}
export interface HostCompletionResultV1 {
  providerObservation?: ProviderObservationV1
  type: 'host_completion_result'; version: 1; requestId: string; model: string; status: 'completed' | 'partial' | 'no_output' | 'timed_out' | 'failed'
  text?: string; usage?: HostResultUsage; error?: { code: string; reason: string; message: string }
}
const credentialSchema = Type.Union([
  Type.Object({ type: Type.Literal('api_key'), value: Type.String() }, { additionalProperties: false }), Type.Object({ type: Type.Literal('oauth_access'), value: Type.String() }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('iam'), accessKeyId: Type.String(), secretAccessKey: Type.String(), sessionToken: Type.Optional(Type.String()), region: Type.String() }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('none') }, { additionalProperties: false }),
])
const routeSchema = Type.Union([
  Type.Object({ kind: Type.Literal('catalog'), provider: Type.String(), transportBaseUrl: Type.String() }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('custom'), provider: Type.Union([Type.Literal('openai'), Type.Literal('anthropic')]), api: Type.Union([Type.Literal('openai-completions'), Type.Literal('anthropic-messages')]), baseUrl: Type.String() }, { additionalProperties: false }),
])
/** Exported for cross-package contract tests: the real wire bounds are read straight off the
 *  TypeBox schema (properties.*.minimum/maximum) instead of hand-copied literals. */
export const requestSchema = Type.Object({
  providerCorrelation: Type.Optional(Type.Unknown()),
  type: Type.Literal('host_completion'), version: Type.Literal(1), parentValidation: Type.Literal(HOST_PARENT_MARKER),
  requestId: Type.String(), route: routeSchema, model: Type.String(), prompt: Type.String(), systemPrompt: Type.Optional(Type.String()),
  images: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 8 })),
  responseFormat: Type.Optional(Type.Union([Type.Literal('text'), Type.Literal('json_object')])),
  maxOutputTokens: Type.Optional(Type.Integer({ minimum: 1, maximum: 131_072 })), timeoutMs: Type.Integer({ minimum: 100, maximum: TIMEOUT_MS_WIRE_MAX }), credential: credentialSchema,
  // POO-435 (review R4): additive, optional — a request without it validates exactly as before.
  thinkingLevel: Type.Optional(Type.Union(['off', 'low', 'medium', 'high', 'xhigh', 'max'].map((l) => Type.Literal(l)))),
}, { additionalProperties: false })
const WIRE_IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/]+={0,2})$/
const WIRE_IMAGE_MAX_SINGLE_BYTES = 4 * 1024 * 1024
const WIRE_IMAGE_MAX_TOTAL_BYTES = 22 * 1024 * 1024
function parseWireImages(raw: string[] | undefined): { kind: 'ok'; images?: Array<{ mimeType: string; data: string }> } | { kind: 'invalid' } | { kind: 'oversize' } {
  if (raw === undefined) return { kind: 'ok' }
  if (raw.length < 1 || raw.length > 8) return { kind: 'invalid' }
  let total = 0
  const parsed: Array<{ mimeType: string; data: string }> = []
  for (const item of raw) {
    const match = WIRE_IMAGE_DATA_URL_RE.exec(item)
    if (!match) return { kind: 'invalid' }
    const subtype = match[1] === 'jpg' ? 'jpeg' : match[1]!
    const b64 = match[2]!
    if (b64.length === 0 || b64.length % 4 !== 0) return { kind: 'invalid' }
    const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
    const decoded = (b64.length / 4) * 3 - pad
    if (decoded <= 0) return { kind: 'invalid' }
    if (decoded > WIRE_IMAGE_MAX_SINGLE_BYTES) return { kind: 'oversize' }
    total += decoded
    if (total > WIRE_IMAGE_MAX_TOTAL_BYTES) return { kind: 'oversize' }
    parsed.push({ mimeType: `image/${subtype}`, data: b64 })
  }
  return { kind: 'ok', images: parsed }
}
function byteOver(value: string, limit: number): boolean { return Buffer.byteLength(value, 'utf8') > limit }
export function canonicalTransportHref(value: string): string | null {
  try { const parsed = new URL(value); return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' && parsed.hash === '' && parsed.href === value ? parsed.href : null } catch { return null }
}
export function validateHostRequest(raw: unknown): HostRequestVerdict {
  if (!Value.Check(requestSchema, raw)) return { kind: 'invalid' }
  const r = raw as { providerCorrelation?: unknown; requestId: string; model: string; prompt: string; systemPrompt?: string; images?: string[]; responseFormat?: 'text' | 'json_object'; maxOutputTokens?: number; timeoutMs: number; thinkingLevel?: ThinkingLevel; route: { kind: 'catalog'; provider: string; transportBaseUrl: string } | { kind: 'custom'; provider: 'openai' | 'anthropic'; api: 'openai-completions' | 'anthropic-messages'; baseUrl: string }; credential: HostWorkerCredential }
  const providerCorrelation = r.providerCorrelation === undefined ? undefined : parseProviderCorrelation(r.providerCorrelation)
  if (providerCorrelation === null) return { kind: 'invalid' }
  const parsedImages = parseWireImages(r.images)
  if (parsedImages.kind !== 'ok') return { kind: parsedImages.kind }
  const credential = r.credential
  const credStrings = credential.type === 'none' ? [] : credential.type === 'iam' ? [credential.accessKeyId, credential.secretAccessKey, credential.region, ...(credential.sessionToken !== undefined ? [credential.sessionToken] : [])] : [credential.value]
  if (byteOver(r.requestId, ID_LIMIT) || byteOver(r.model, ID_LIMIT) || byteOver(r.prompt, PROMPT_LIMIT) || (r.systemPrompt !== undefined && byteOver(r.systemPrompt, SYSTEM_LIMIT)) || credStrings.some((s) => byteOver(s, CRED_LIMIT))) return { kind: 'oversize' }
  if (r.requestId.length === 0 || r.model.length === 0 || credStrings.some((s) => s.length === 0)) return { kind: 'invalid' }
  const common = { ...(providerCorrelation ? { providerCorrelation } : {}), ...(parsedImages.images ? { images: parsedImages.images } : {}), requestId: r.requestId, model: r.model, prompt: r.prompt, systemPrompt: r.systemPrompt ?? '', responseFormat: r.responseFormat ?? 'text' as const, maxOutputTokens: r.maxOutputTokens, timeoutMs: r.timeoutMs, ...(r.thinkingLevel !== undefined ? { thinkingLevel: r.thinkingLevel } : {}), credential }
  if (r.route.kind === 'catalog') {
    if (byteOver(r.route.provider, ID_LIMIT) || byteOver(r.route.transportBaseUrl, ID_LIMIT)) return { kind: 'oversize' }
    const href = canonicalTransportHref(r.route.transportBaseUrl)
    return href && r.route.provider.length > 0 ? { kind: 'valid', request: { ...common, routeKind: 'catalog' as const, provider: r.route.provider, api: 'openai-completions' as const, transportHref: href } } : { kind: 'invalid' }
  }
  if ((r.route.provider === 'openai') !== (r.route.api === 'openai-completions') || r.route.provider.length === 0) return { kind: 'invalid' }
  if (byteOver(r.route.baseUrl, ID_LIMIT)) return { kind: 'oversize' }
  let href: string | null
  try {
    const parsed = unsafeSegments(r.route.baseUrl) ? null : new URL(r.route.baseUrl)
    href = parsed === null || parsed.protocol !== 'https:' && parsed.protocol !== 'http:' || parsed.username !== '' || parsed.password !== '' || parsed.hash !== '' ? null : parsed.href
  } catch { href = null }
  return href ? { kind: 'valid', request: { ...common, routeKind: 'custom' as const, provider: r.route.provider, api: r.route.api, transportHref: href } } : { kind: 'invalid' }
}
export function unsafeSegments(url: string): boolean {
  const path = url.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '').replace(/[?#].*$/, '')
  return path.split('/').some((segment) => { try { const decoded = decodeURIComponent(segment); return decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') } catch { return true } })
}
export function failureResult(requestId: string, model: string, kind: HostFailureKind, usage?: HostResultUsage): HostCompletionResultV1 {
  const [status, code, reason, message] = HOST_ERRORS[kind]
  return { type: 'host_completion_result', version: 1, requestId, status: status as HostCompletionResultV1['status'], model, ...(usage ? { usage } : {}), error: { code, reason, message } }
}
export const RESULT_TOO_LARGE_LINE = JSON.stringify(failureResult('invalid', 'invalid', 'result_too_large')) + '\n'; export const INVALID_RESULT_LINE = JSON.stringify(failureResult('invalid', 'invalid', 'invalid_worker_message')) + '\n'
export function serializeHostResult(result: HostCompletionResultV1): string {
  if (byteOver(result.requestId, ID_LIMIT) || byteOver(result.model, ID_LIMIT) || byteOver(result.usage?.reportedModel ?? '', ID_LIMIT) || byteOver(result.text ?? '', TEXT_LIMIT) || byteOver(result.error?.reason ?? '', REASON_LIMIT) || byteOver(result.error?.message ?? '', REASON_LIMIT)) return RESULT_TOO_LARGE_LINE
  const line = JSON.stringify(result) + '\n'
  return byteOver(line, RESULT_LIMIT) ? RESULT_TOO_LARGE_LINE : line
}
export function writeHostResultLine(line: string): Promise<boolean> {
  return new Promise((resolve) => { process.stdout.write(line, (error?: Error | null) => resolve(!error)) })
}
