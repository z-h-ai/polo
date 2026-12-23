import { parseProviderObservation, type ProviderObservationV1 } from './generated/provider-observation.ts'
import { stripPiPrefix, buildCustomEndpointModelDef, supplementalOutputLimit } from './custom-endpoint-models.ts'
import { canonicalTransportHref, failureResult, serializeHostResult, TIMEOUT_MS_WIRE_MAX, validateHostRequest, writeHostResultLine, type HostCompletionResultV1, type HostFailureKind, type HostWorkerCredential, type ValidatedHostRequest } from './host-completion-protocol.ts'
import { classifyTransportFailure, type InstalledTransportObservation } from './host-completion-policy.ts'
// POO-435 (review R4/F1): import the mapping from the zero-runtime-import leaf
// module — `backend/pi/constants.ts` is poison-listed by the host
// module-isolation guard (host-bootstrap.test.ts) and must stay out of the
// Host worker's import graph.
import { THINKING_TO_PI } from '../../shared/src/agent/thinking-levels.ts'


/** Only bounded facts from the original SDK response callback. */
export function createProviderResponseObserver() {
  let count = 0
  let observation: ProviderObservationV1 = { version: 1, state: 'missing' }
  return {
    onResponse(response: { status: number; headers: Record<string, string> }): void {
      count += 1
      const status = Number.isInteger(response.status) && response.status >= 100 && response.status <= 599 ? response.status : undefined
      const ids = Object.entries(response.headers).filter(([key]) => key.toLowerCase() === 'x-oneapi-request-id')
      const candidate = { version: 1, state: 'observed', providerRequestId: ids[0]?.[1], ...(status !== undefined ? { responseStatus: status } : {}) }
      if (count > 1 || ids.length > 1 || ids.length === 1 && !parseProviderObservation(candidate)) observation = { version: 1, state: 'ambiguous', ...(status !== undefined ? { responseStatus: status } : {}) }
      else if (ids.length === 1) observation = parseProviderObservation(candidate)!
      else observation = { version: 1, state: 'missing', ...(status !== undefined ? { responseStatus: status } : {}) }
    },
    snapshot(): ProviderObservationV1 { return { ...observation } },
  }
}

const REQUEST_BYTE_LIMIT = 2_097_152
const IMAGE_REQUEST_BYTE_LIMIT = 36 * 1024 * 1024
export const JSON_OBJECT_SYSTEM_CONSTRAINT = 'Respond with exactly one JSON object and no surrounding text, Markdown, or code fences.'
export const codexStreamExtras = (maxOutputTokens: number): { transport: 'sse'; onPayload: (payload: unknown) => Record<string, unknown> } => ({ transport: 'sse', onPayload: (payload) => ({ ...(payload as Record<string, unknown>), max_output_tokens: maxOutputTokens }) })
const API_KEY_CATALOG_PROVIDERS = new Set(['anthropic', 'google', 'openai', 'cerebras', 'deepseek', 'fireworks', 'groq', 'huggingface', 'kimi-coding', 'minimax', 'minimax-cn', 'mistral', 'moonshotai', 'moonshotai-cn', 'opencode', 'opencode-go', 'openrouter', 'vercel-ai-gateway', 'xai', 'xiaomi', 'xiaomi-token-plan-ams', 'xiaomi-token-plan-cn', 'xiaomi-token-plan-sgp', 'zai'])
const OAUTH_CATALOG_PROVIDERS = new Set(['anthropic', 'openai-codex', 'github-copilot'])
export const SANITIZED_ENV_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'OPENAI_API_KEY', 'AZURE_OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GROQ_API_KEY', 'CEREBRAS_API_KEY', 'XAI_API_KEY', 'OPENROUTER_API_KEY', 'AI_GATEWAY_API_KEY', 'ZAI_API_KEY', 'MISTRAL_API_KEY', 'MINIMAX_API_KEY', 'MINIMAX_CN_API_KEY', 'MOONSHOT_API_KEY', 'HF_TOKEN', 'FIREWORKS_API_KEY', 'OPENCODE_API_KEY', 'KIMI_API_KEY', 'CLOUDFLARE_API_KEY', 'XIAOMI_API_KEY', 'XIAOMI_TOKEN_PLAN_CN_API_KEY', 'XIAOMI_TOKEN_PLAN_AMS_API_KEY', 'XIAOMI_TOKEN_PLAN_SGP_API_KEY', 'COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_PROFILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_ROLE_ARN', 'AWS_ROLE_SESSION_NAME', 'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_BEARER_TOKEN_BEDROCK', 'AWS_BEDROCK_SKIP_AUTH', 'AWS_ENDPOINT_URL', 'AWS_ENDPOINT_URL_BEDROCK', 'AWS_USE_FIPS_ENDPOINT', 'AWS_USE_DUALSTACK_ENDPOINT', 'AWS_MAX_ATTEMPTS', 'AWS_EC2_METADATA_DISABLED', 'AWS_BEDROCK_FORCE_HTTP1', 'AWS_SDK_LOAD_CONFIG', 'AWS_RETRY_MODE', 'AWS_CA_BUNDLE', 'AWS_STS_REGIONAL_ENDPOINTS']
export const sanitizeEnvironment = (): void => { for (const key of SANITIZED_ENV_KEYS) delete process.env[key] }
export const isLoopback = (href: string): boolean => ['localhost', '127.0.0.1', '::1'].includes(new URL(href).hostname.replace(/^\[(.+)\]$/, '$1'))
const canonicalOf = (value: string): string | null => { try { return new URL(value).href } catch { return null } }
interface BedrockClientLike { config: { endpointProvider?: unknown }; destroy(): void }
export function checkDescriptor(request: ValidatedHostRequest): boolean {
  const credential = request.credential
  if (request.routeKind === 'catalog') {
    if (credential.type === 'api_key') return API_KEY_CATALOG_PROVIDERS.has(request.provider)
    if (credential.type === 'oauth_access') return OAUTH_CATALOG_PROVIDERS.has(request.provider)
    return credential.type === 'iam' && request.provider === 'amazon-bedrock' && credential.region.length > 0
  }
  const loopback = isLoopback(request.transportHref)
  if (credential.type === 'api_key') return request.transportHref.startsWith('https:') || loopback
  return credential.type === 'none' && loopback
}
async function resolveBedrockEndpointHref(constructor: new (config: any) => BedrockClientLike, credential: { accessKeyId: string; secretAccessKey: string; sessionToken?: string; region: string }, afterAwaitStop: () => boolean): Promise<string | null> {
  let client: BedrockClientLike | null = null
  try {
    const instance = client = new constructor({ region: credential.region, maxAttempts: 1, useFipsEndpoint: false, useDualstackEndpoint: false, credentials: { accessKeyId: credential.accessKeyId, secretAccessKey: credential.secretAccessKey, ...(credential.sessionToken !== undefined ? { sessionToken: credential.sessionToken } : {}) } })
    const endpointProvider = instance.config.endpointProvider as ((params: { Region: string; UseFIPS: boolean; UseDualStack: boolean }) => { url: { href: string } | string } | PromiseLike<{ url: { href: string } | string }>) | undefined
    if (typeof endpointProvider !== 'function') return null
    const resolved = await endpointProvider({ Region: credential.region, UseFIPS: false, UseDualStack: false })
    // The stop probe is the FIRST semantic operation after the await: a deadline that wins here
    // keeps every provider-controlled field (url, href) at zero reads (R14 §3.2, Review R6 issue 1).
    if (afterAwaitStop()) return null
    return canonicalOf(typeof resolved.url === 'string' ? resolved.url : resolved.url.href)
  } catch {
    return null
  } finally {
    client?.destroy()
  }
}
// Production-used route/model preparation, Pi registration and stream orchestration (R14 §3.2):
// three named phases with injectable bindings/importers. Tests import these exact functions and
// inject spies; production wires the sealed pi-ai module functions into the same shape.
export type HostPiImportStage = 'piAi' | 'bedrock' | 'oauth'
export type HostPiProbeStage =
  | 'route:after-await'
  | `import:${HostPiImportStage}:before`
  | `import:${HostPiImportStage}:after`
  | 'start:before-model'
  | 'start:before-register'
  | 'start:before-stream'
export interface HostPiModule {
  getModels: (provider: string) => Array<Record<string, any>>
  setBedrockProviderModule: (module: unknown) => void
  streamSimple: (model: unknown, context: unknown, options: Record<string, unknown>) => AsyncIterable<unknown>
}
export interface HostPiBindings {
  module: HostPiModule
  bedrockProviderModule: unknown
  getGitHubCopilotBaseUrl: (token: string) => string
  setBedrockProviderModule: (module: unknown) => void
  streamSimple: (model: unknown, context: unknown, options: Record<string, unknown>) => AsyncIterable<unknown>
}
export interface HostPiRuntime {
  bindings: HostPiBindings
  events: string[]
  registrationCount: number
  streamCount: number
}
export interface HostPiImporters {
  importPiAi: () => Promise<HostPiModule>
  importBedrockProvider: () => Promise<{ bedrockProviderModule: unknown }>
  importCopilotOAuth: () => Promise<{ getGitHubCopilotBaseUrl: (token: string) => string }>
}
export interface HostPiPhaseContext {
  request: ValidatedHostRequest
  credential: HostWorkerCredential
  observation: InstalledTransportObservation
  shouldStop: (stage: HostPiProbeStage) => boolean
}
export interface HostPiStreamInputs {
  onResponse?: (response: { status: number; headers: Record<string, string> }) => void
  systemPrompt: string
  userPrompt: string
  maxOutputTokens: number
  apiKey: string | undefined
  signal: AbortSignal
  timeoutRemainingMs: number
}
export type HostPiRoutePreparation = { ok: true } | { ok: false; failure: HostFailureKind; stopped?: true }
export type HostPiRuntimePreparation = { ok: true; runtime: HostPiRuntime } | { ok: false; failure: HostFailureKind; stopped?: true }
export type HostPiStreamStart = { ok: true; stream: AsyncIterable<unknown>; expectedModel: string } | { ok: false; failure: HostFailureKind; stopped?: true }
const stoppedResult = (budget: 'deadline_exceeded'): HostPiRoutePreparation => ({ ok: false, failure: budget, stopped: true })
// Phase 1: Bedrock zero-I/O endpoint resolution and exact anchor comparison. The FIRST semantic
// operation after the resolver await is the shouldStop probe — endpoint inspection, comparison
// and classification all obey deadline precedence (R14 §3.2).
export async function resolveHostPiRoute(context: HostPiPhaseContext): Promise<HostPiRoutePreparation> {
  const { request, credential, observation } = context
  if (request.routeKind === 'catalog' && request.provider === 'amazon-bedrock' && credential.type === 'iam') {
    const resolvedEndpoint = await resolveBedrockEndpointHref(
      observation.bedrockConstructor as unknown as new (config: any) => BedrockClientLike,
      credential,
      () => context.shouldStop('route:after-await'),
    )
    if (context.shouldStop('route:after-await')) return stoppedResult('deadline_exceeded')
    if (resolvedEndpoint === null) return { ok: false, failure: 'invalid_worker_message' }
    if (resolvedEndpoint !== request.transportHref) return { ok: false, failure: 'invalid_worker_message' }
  }
  return { ok: true }
}
// Phase 2: provider module loading in the fixed order pi-ai → bedrock-provider → optional Copilot
// oauth. Every import dispatch is preceded by a stop probe; after settle or after an exception the
// probe is the first semantic operation again. A deadline that wins inside import N keeps the
// already-started prefix; import N+1 and everything downstream stay at zero (R14 §3.2).
export async function loadHostPiRuntime(importers: HostPiImporters, context: HostPiPhaseContext): Promise<HostPiRuntimePreparation> {
  const { request, credential } = context
  if (context.shouldStop('import:piAi:before')) return { ok: false, failure: 'deadline_exceeded', stopped: true }
  let piAi: HostPiModule
  try {
    piAi = await importers.importPiAi()
  } catch (error) {
    if (context.shouldStop('import:piAi:after')) return { ok: false, failure: 'deadline_exceeded', stopped: true }
    throw error
  }
  if (context.shouldStop('import:piAi:after')) return { ok: false, failure: 'deadline_exceeded', stopped: true }
  if (context.shouldStop('import:bedrock:before')) return { ok: false, failure: 'deadline_exceeded', stopped: true }
  let bedrockModule: { bedrockProviderModule: unknown }
  try {
    bedrockModule = await importers.importBedrockProvider()
  } catch (error) {
    if (context.shouldStop('import:bedrock:after')) return { ok: false, failure: 'deadline_exceeded', stopped: true }
    throw error
  }
  if (context.shouldStop('import:bedrock:after')) return { ok: false, failure: 'deadline_exceeded', stopped: true }
  let copilot: { getGitHubCopilotBaseUrl: (token: string) => string } | null = null
  if (request.routeKind === 'catalog' && request.provider === 'github-copilot' && credential.type === 'oauth_access') {
    if (context.shouldStop('import:oauth:before')) return { ok: false, failure: 'deadline_exceeded', stopped: true }
    try {
      copilot = await importers.importCopilotOAuth()
    } catch (error) {
      if (context.shouldStop('import:oauth:after')) return { ok: false, failure: 'deadline_exceeded', stopped: true }
      throw error
    }
    if (context.shouldStop('import:oauth:after')) return { ok: false, failure: 'deadline_exceeded', stopped: true }
  }
  const module = piAi
  const runtime: HostPiRuntime = {
    bindings: {
      module,
      bedrockProviderModule: bedrockModule.bedrockProviderModule,
      getGitHubCopilotBaseUrl: (token: string): string => {
        if (copilot === null) throw new Error('host pi binding unavailable')
        return copilot.getGitHubCopilotBaseUrl(token)
      },
      setBedrockProviderModule: (providerModule: unknown): void => {
        module.setBedrockProviderModule(providerModule)
      },
      streamSimple: module.streamSimple,
    },
    events: [],
    registrationCount: 0,
    streamCount: 0,
  }
  return { ok: true, runtime }
}
/** Budget when no model-specific limit is discoverable — the protocol hard cap, matching
 *  ZCode's builtin-catalog stance of giving unknown models a full-size default (its `.*`
 *  fallback moved 32K → 128K for the same reason). */
const UNKNOWN_MODEL_OUTPUT_BUDGET = 131_072
/** Resolves the output budget ONCE, shared by the usage tracker and the provider stream:
 *  an explicit caller value wins; omission takes the selected model's own catalog limit
 *  (per-model cap, e.g. pi-ai Model.maxTokens) so new models inherit their real ceiling
 *  instead of a hardcoded global one. Custom endpoints have no catalog metadata, so they
 *  consult the polo supplemental table (vendor ceilings like glm-5.3 at 128K) before the
 *  hard cap (the synthetic def's 32000 is session-side metadata, not a provider limit). */
export function resolveHostOutputBudget(request: Pick<ValidatedHostRequest, 'maxOutputTokens' | 'routeKind' | 'provider' | 'model'>, runtime: HostPiRuntime): number {
  if (request.maxOutputTokens !== undefined) return request.maxOutputTokens
  if (request.routeKind !== 'catalog') return supplementalOutputLimit(request.model) ?? UNKNOWN_MODEL_OUTPUT_BUDGET
  const hit = runtime.bindings.module.getModels(request.provider).find((entry) => entry.id === stripPiPrefix(request.model))
  const max = (hit as Record<string, unknown> | undefined)?.['maxTokens']
  // A sealed-catalog maxTokens is trusted provider metadata (pi-ai's catalog is sealed and
  // Model.maxTokens is required): it is validated as an integer >= 1 but deliberately NOT
  // clamped to the wire hard cap — the same "the model's own ceiling wins" declaration as an
  // explicit maxOutputTokens, so new catalog entries keep their real per-model limit.
  return typeof max === 'number' && Number.isInteger(max) && max >= 1 ? max : UNKNOWN_MODEL_OUTPUT_BUDGET
}
// Phase 3 (synchronous): exact catalog hit or custom construction → Copilot/ordinary href
// comparison → setBedrockProviderModule exactly once → streamSimple exactly once, with stop
// probes before model, register and stream (R14 §3.2). Failures before registration leave zero
// registration and zero stream side effects.
export function startHostPiStream(runtime: HostPiRuntime, context: HostPiPhaseContext & HostPiStreamInputs): HostPiStreamStart {
  const { request, credential } = context
  if (context.shouldStop('start:before-model')) return { ok: false, failure: 'deadline_exceeded', stopped: true }
  let model: Record<string, any>
  const bareId = stripPiPrefix(request.model)
  if (request.routeKind === 'custom') {
    const hasImages = Array.isArray(request.images) && request.images.length > 0
    model = { ...buildCustomEndpointModelDef(bareId, hasImages ? { supportsImages: true } : undefined), id: bareId, name: bareId, provider: request.provider, api: request.api, baseUrl: request.transportHref }
  } else {
    const hit = runtime.bindings.module.getModels(request.provider).find((entry) => entry.id === bareId)
    if (hit === undefined) return { ok: false, failure: 'catalog_model_missing' }
    model = { ...hit }
    if (request.provider === 'github-copilot' && credential.type === 'oauth_access') {
      const derived = canonicalOf(runtime.bindings.getGitHubCopilotBaseUrl(credential.value))
      if (derived === null || derived !== request.transportHref) return { ok: false, failure: 'invalid_worker_message' }
      model.baseUrl = derived
    } else if (request.provider !== 'amazon-bedrock') {
      const canonical = canonicalOf(model.baseUrl)
      if (canonical === null || canonical !== request.transportHref) return { ok: false, failure: 'invalid_worker_message' }
    }
    if (request.provider === 'minimax-cn') model.id = model.id.replace(/^MiniMax-/, '')
  }
  runtime.events.push('model-constructed')
  if (context.shouldStop('start:before-register')) return { ok: false, failure: 'deadline_exceeded', stopped: true }
  runtime.registrationCount += 1
  runtime.events.push('registered')
  runtime.bindings.setBedrockProviderModule(runtime.bindings.bedrockProviderModule)
  if (context.shouldStop('start:before-stream')) return { ok: false, failure: 'deadline_exceeded', stopped: true }
  const composedSystem = request.responseFormat === 'json_object' ? (context.systemPrompt ? `${context.systemPrompt}\n\n${JSON_OBJECT_SYSTEM_CONSTRAINT}` : JSON_OBJECT_SYSTEM_CONSTRAINT) : context.systemPrompt
  runtime.streamCount += 1
  runtime.events.push('stream-started')
  const userContent = request.images && request.images.length > 0
    ? [
        { type: 'text' as const, text: context.userPrompt },
        ...request.images.map(img => ({ type: 'image' as const, data: img.data, mimeType: img.mimeType })),
      ]
    : context.userPrompt
  const stream = runtime.bindings.streamSimple(model, {
    systemPrompt: composedSystem,
    messages: [{ role: 'user', content: userContent, timestamp: Date.now() }],
  }, {
    ...(context.onResponse ? { onResponse: context.onResponse } : {}),
    ...(request.providerCorrelation ? { headers: { [request.providerCorrelation.header]: request.providerCorrelation.nonce } } : {}),
    // POO-435 (review R4): carry the EFFECTIVE level resolved by the host main
    // process (caller -> policy -> built-in default max). pi-ai clamps it
    // against the model definition's per-family thinkingLevelMap exactly like
    // sessions, so unknown families stay parameter-free. Absent (old host) =
    // previous behavior, which silently DISABLED thinking on reasoning families.
    ...(request.thinkingLevel !== undefined ? { reasoning: THINKING_TO_PI[request.thinkingLevel] } : {}),
    apiKey: context.apiKey, maxTokens: context.maxOutputTokens, maxRetries: 0, signal: context.signal, timeoutMs: context.timeoutRemainingMs,
    ...(request.routeKind === 'catalog' && request.provider === 'openai-codex' ? codexStreamExtras(context.maxOutputTokens) : {}),
  })
  return { ok: true, stream, expectedModel: model.id }
}
/** Deadline-arming state shared between the exported armDeadline and runHostCompletion's
 *  settle path (timer cleared on settle, deadlineAt read for the stream timeout and finish). */
export interface HostDeadlineState { deadlineAt: number; timer: NodeJS.Timeout | null }
/** Arms the worker deadline from the request line's timeoutMs. The gate's upper bound is the
 *  SAME TIMEOUT_MS_WIRE_MAX the wire schema accepts: every in-range explicit timeoutMs must
 *  arm. A non-armed deadline leaves deadlineAt at MAX_SAFE_INTEGER, so the stream's
 *  timeoutRemainingMs fallback (~9e15) reaches the provider SDK's setTimeout — Node/Bun clamp
 *  delays above 2^31-1 to 1ms and the request aborts instantly (POL-280 P1; the gate stayed at
 *  the baseline 600_000 when the wire max moved to 3_600_000 in 9cf0a26a). */
export function armDeadline(state: HostDeadlineState, onDeadline: () => void, line: string, firstByteAt: number): void {
  try {
    const timeout = (JSON.parse(line) as { timeoutMs?: unknown }).timeoutMs
    if (typeof timeout === 'number' && Number.isInteger(timeout) && timeout >= 100 && timeout <= TIMEOUT_MS_WIRE_MAX) {
      state.deadlineAt = firstByteAt + timeout
      state.timer = setTimeout(onDeadline, Math.max(0, state.deadlineAt - Date.now()))
    }
  } catch {
    // framing gate owns the post-EOF failure
  }
}
async function readRequestThroughEof(armDeadline: (line: string, firstByteAt: number) => void): Promise<{ ok: true; line: string; firstByteAt: number } | { ok: false; oversize: boolean }> {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = '', bytes = 0, firstByteAt = 0, announced = false
  for await (const chunk of process.stdin as AsyncIterable<Uint8Array>) {
    firstByteAt ||= Date.now(); bytes += chunk.length
    if (bytes > IMAGE_REQUEST_BYTE_LIMIT) return { ok: false, oversize: true }
    try { buffer += decoder.decode(chunk, { stream: true }) } catch { return { ok: false, oversize: false } }
    const newline = buffer.indexOf('\n')
    if (!announced && newline > 0) { announced = true; armDeadline(buffer.slice(0, newline), firstByteAt) }
  }
  try { buffer += decoder.decode() } catch { return { ok: false, oversize: false } }
  const newline = buffer.indexOf('\n')
  if (newline <= 0 || newline !== buffer.length - 1) return { ok: false, oversize: false }
  return { ok: true, line: buffer.slice(0, newline), firstByteAt }
}
export async function runHostCompletion(argvInvalid = false): Promise<void> {
  const providerResponse = createProviderResponseObserver()
  const deadlineState: HostDeadlineState = { deadlineAt: Number.MAX_SAFE_INTEGER, timer: null }
  let settled = false, activeRequestId = 'invalid', activeModel = 'invalid', installed: InstalledTransportObservation | null = null
  const controller = new AbortController()
  let settlePromise = Promise.resolve(true)
  const settle = (result: HostCompletionResultV1): void => {
    if (settled) return
    settled = true
    if (deadlineState.timer) clearTimeout(deadlineState.timer)
    controller.abort()
    process.stdin.destroy()
    settlePromise = writeHostResultLine(serializeHostResult({ ...result, providerObservation: providerResponse.snapshot() })).then((flushed) => { process.exitCode = flushed ? 0 : 1; return flushed })
  }
  const failWith = (kind: HostFailureKind): void => settle(failureResult(activeRequestId, activeModel, kind))
  const crash = (): void => failWith('provider_error_terminal'); process.on('uncaughtException', crash); process.on('unhandledRejection', crash)
  const armRequestDeadline = (line: string, firstByteAt: number): void => armDeadline(deadlineState, () => failWith('deadline_exceeded'), line, firstByteAt)
  if (argvInvalid) return failWith('invalid_worker_message')
  try {
    const read = await readRequestThroughEof(armRequestDeadline)
    if (!read.ok) return failWith(read.oversize ? 'result_too_large' : 'invalid_worker_message')
    let parsed: unknown
    try { parsed = JSON.parse(read.line) } catch { return failWith('invalid_worker_message') }
    const hasImages = !!parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).images) && ((parsed as Record<string, unknown>).images as unknown[]).length > 0
    if (!hasImages && Buffer.byteLength(read.line, 'utf8') + 1 > REQUEST_BYTE_LIMIT) return failWith('result_too_large')
    const parsedRequest = validateHostRequest(parsed)
    if (parsedRequest.kind !== 'valid') return failWith(parsedRequest.kind === 'oversize' ? 'result_too_large' : 'invalid_worker_message')
    const request = parsedRequest.request
    activeRequestId = request.requestId; activeModel = request.model
    if (settled) return
    const credential = request.credential
    const isBedrock = request.routeKind === 'catalog' && request.provider === 'amazon-bedrock'
    sanitizeEnvironment(); if (!checkDescriptor(request)) return failWith('invalid_worker_message')
    if (isBedrock && credential.type === 'iam') { for (const [key, value] of Object.entries({ AWS_ACCESS_KEY_ID: credential.accessKeyId, AWS_SECRET_ACCESS_KEY: credential.secretAccessKey, ...(credential.sessionToken !== undefined ? { AWS_SESSION_TOKEN: credential.sessionToken } : {}), AWS_REGION: credential.region, AWS_DEFAULT_REGION: credential.region, AWS_EC2_METADATA_DISABLED: 'true', AWS_MAX_ATTEMPTS: '1', AWS_BEDROCK_FORCE_HTTP1: '1', AWS_USE_FIPS_ENDPOINT: 'false', AWS_USE_DUALSTACK_ENDPOINT: 'false' })) process.env[key] = value }
    const [policy, streamModule] = await Promise.all([import('./host-completion-policy.ts'), import('./host-completion-stream.ts')])
    if (settled) return
    installed = policy.installTransportObservation(new URL(request.transportHref))
    // Named probe trace (R14 §4): bounded, wire-protocol-external, test-observable.
    const probeTrace: HostPiProbeStage[] = []
    const phaseShouldStop = (stage: HostPiProbeStage): boolean => {
      probeTrace.push(stage)
      return settled || controller.signal.aborted
    }
    const phaseContext: HostPiPhaseContext = { request, credential, observation: installed, shouldStop: phaseShouldStop }
    const route = await resolveHostPiRoute(phaseContext)
    if (settled) return
    if (!route.ok) {
      if (route.stopped === true) return
      return failWith(route.failure)
    }
    const runtimePreparation = await loadHostPiRuntime({
      importPiAi: async () => await import('@mariozechner/pi-ai') as unknown as HostPiModule,
      importBedrockProvider: async () => await import('@mariozechner/pi-ai/bedrock-provider'),
      importCopilotOAuth: async () => await import('@mariozechner/pi-ai/oauth') as unknown as { getGitHubCopilotBaseUrl: (token: string) => string },
    }, phaseContext)
    if (settled) return
    if (!runtimePreparation.ok) {
      if (runtimePreparation.stopped === true) return
      return failWith(runtimePreparation.failure)
    }
    const runtime = runtimePreparation.runtime
    const apiKey = credential.type === 'api_key' || credential.type === 'oauth_access' ? credential.value : credential.type === 'none' ? 'not-needed' : undefined
    // The tracker's expected response model must equal the SENT clone id the seam constructs:
    // bare id, plus one stripped MiniMax- prefix for the minimax-cn catalog route.
    const expectedModel = request.provider === 'minimax-cn' ? stripPiPrefix(request.model).replace(/^MiniMax-/, '') : stripPiPrefix(request.model)
    const outputBudget = resolveHostOutputBudget(request, runtime)
    const tracker = streamModule.createHostStreamTracker({ expectedModel, maxOutputTokens: outputBudget, jsonOutput: request.responseFormat === 'json_object', bedrock: isBedrock, route: { kind: request.routeKind, api: request.api }, claim: (kind) => failWith(kind) })
    const started = startHostPiStream(runtime, {
      ...phaseContext, onResponse: providerResponse.onResponse, systemPrompt: request.systemPrompt, userPrompt: request.prompt,
      maxOutputTokens: outputBudget, apiKey, signal: controller.signal,
      timeoutRemainingMs: Math.max(1, deadlineState.deadlineAt - Date.now()),
    })
    if (settled) return
    if (!started.ok) {
      if (started.stopped === true) return
      return failWith(started.failure)
    }
    try {
      for await (const event of started.stream as AsyncIterable<import('@mariozechner/pi-ai').AssistantMessageEvent>) { tracker.onEvent(event); if (settled) break }
    } catch {
      if (!settled) failWith(installed ? (classifyTransportFailure(installed.observation, { deadlineExpired: false, providerFailed: true }) ?? 'provider_error_terminal') : 'provider_error_terminal')
    }
    if (!settled) {
      const verdict = tracker.finish(installed.observation, Date.now() >= deadlineState.deadlineAt)
      if (verdict.kind === 'release') settle({ type: 'host_completion_result', version: 1, requestId: request.requestId, model: request.model, status: verdict.status, text: verdict.text, usage: verdict.usage })
      else settle(failureResult(request.requestId, request.model, verdict.failure, verdict.usage))
    }
  } catch {
    if (!settled) failWith('provider_error_terminal')
  }
  await settlePromise
}
