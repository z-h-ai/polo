import {
  base64DecodedBytes, SDK_PROTOCOL_VERSION, SESSION_LIMITS_DEFAULTS, STORAGE_BINARY_MAX_BYTES, utf8Bytes,
  validImageBatchInput, validImageGenerateInput, validPublishDeployInput, validPublishProjectId, validPublishToken,
  validPublishVisibilityInput, validQuery, validSessionCreateInput, validSessionPromptInput, validStorageListingPath,
  validStoragePath, validStorageWriteBytesInput, validStorageWriteInput,
} from './protocol'
import type {
  AppSdkHost, BundledSkillSummary, HostInfo, ImageBatchInput, ImageBatchResult, ImageGenerateInput, ImageResult,
  PoloErrorCode, PoloResult, PoloStatus, PublishBindResult, PublishDeployInput, PublishDeployResult, PublishStatus,
  PublishVisibilityResult, QueryInput, Reply, SessionCreateInput, SessionEvent, SessionMessage, SessionPromptInput,
  SessionToolDef, SessionTurnResult, Settlement, StorageBinaryMimeType, StorageInfo, StorageList, StorageRead, StorageReadBytes,
  StorageWriteResult,
} from './protocol'
export class PoloError extends Error {
  /**
   * BRC-04 (POO-247): a host may annex the settlement (`pending`/`unknown`)
   * to a failed AI reply so callers keep the product code AND the metering
   * visibility. Absent on every other failure; validated by `unwrap`.
   */
  constructor(readonly code: PoloErrorCode, readonly settlement?: Settlement) { super(code); this.name = 'PoloError' }
}
export interface PromptOptions extends QueryInput { signal?: AbortSignal }
export interface PoloTask {
  readonly result: Promise<PoloResult>
  cancel(): Promise<void>
  onStatus(listener: (status: PoloStatus) => void): () => void
}
/** Per-App sandbox. Paths are App-relative and never escape the sandbox. */
export interface PoloStorage {
  isAvailable(): Promise<boolean>
  /** `''` lists the sandbox root. */
  info(): Promise<StorageInfo>
  list(path?: string): Promise<StorageList>
  read(path: string): Promise<StorageRead>
  /** Atomic: a failed write keeps the previous content. */
  write(path: string, content: string): Promise<StorageWriteResult>
  /** Requires host feature `storage_binary`. Reads binary image bytes as base64 (<= 8 MiB). */
  readBytes(path: string): Promise<StorageReadBytes>
  /** Requires host feature `storage_binary`. Atomic binary write (image MIME whitelist, <= 8 MiB). */
  writeBytes(path: string, base64: string, mimeType?: StorageBinaryMimeType): Promise<StorageWriteResult>
  remove(path: string): Promise<{ path: string }>
  /** Shows the path in the desktop file manager. */
  reveal(path: string): Promise<{ path: string }>
}
/** Publishes static files (text, base64 binary, or sandbox `storagePath`) to AirDrop. The AirDrop token never enters the App page. */
export interface PoloPublish {
  isAvailable(): Promise<boolean>
  status(): Promise<PublishStatus>
  /** Binds the account to AirDrop. Idempotent: a stored token AirDrop still accepts is kept; one is minted only when none is stored or AirDrop rejected it. */
  bind(): Promise<PublishBindResult>
  bindWithToken(token: string): Promise<PublishBindResult>
  deploy(input: PublishDeployInput): Promise<PublishDeployResult>
  setVisibility(projectId: string, isPublic: boolean): Promise<PublishVisibilityResult>
  forget(): Promise<{ bound: false }>
}
/** Host-mediated image generation. Generated binaries are written directly to the App sandbox by Main. */
export interface PoloImage {
  isAvailable(): Promise<boolean>
  generate(input: ImageGenerateInput): Promise<ImageResult>
  batch(input: ImageBatchInput): Promise<ImageBatchResult>
}
export type SessionToolHandler = (
  args: Record<string, unknown>,
  context: { callId: string; signal: AbortSignal },
) => unknown | Promise<unknown>
export interface SessionClientTool extends SessionToolDef {
  handler?: SessionToolHandler
}
export interface SessionCreateOptions extends Omit<SessionCreateInput, 'tools'> {
  tools?: SessionClientTool[]
}
export interface SessionPromptOptions {
  images?: string[]
  signal?: AbortSignal
}
export interface PoloSessionTurn {
  readonly turnId: string
  readonly result: Promise<SessionTurnResult>
  onEvent(listener: (event: SessionEvent) => void): () => void
  cancel(): Promise<void>
}
export interface PoloSession {
  readonly sessionId: string
  readonly bundledSkills: readonly BundledSkillSummary[]
  readonly messages: readonly SessionMessage[]
  readonly summary: string | null
  prompt(text: string, options?: SessionPromptOptions): PoloSessionTurn
  getMessages(): Promise<{ messages: SessionMessage[]; summary: string | null }>
  dispose(): Promise<void>
}
export interface PoloSessionNamespace {
  isAvailable(): Promise<boolean>
  create(options?: SessionCreateOptions): Promise<PoloSession>
}
export interface PoloSkillsNamespace {
  isAvailable(): Promise<boolean>
  list(): Promise<{ skills: BundledSkillSummary[] }>
}
function unwrap<T>(reply: Reply<T>): T {
  // BRC-04 (POO-247): the settlement annex is validated, not trusted — a host
  // that sends anything but the four canonical values is treated as having
  // sent none. `confirmed`/`no_charge` never ride the failure side.
  if (!reply.ok) throw new PoloError(reply.error.code, isSettlement(reply.error.settlement) ? reply.error.settlement : undefined)
  return reply.data
}
function resolveHost(): AppSdkHost {
  const host = (globalThis as typeof globalThis & { poloAppHost?: AppSdkHost }).poloAppHost
  if (!host || typeof host.info !== 'function' || typeof host.start !== 'function' || typeof host.cancel !== 'function' || typeof host.onStatus !== 'function') throw new PoloError('host_unavailable')
  return host
}
async function handshake(host: AppSdkHost): Promise<HostInfo> {
  let info: HostInfo
  try { info = unwrap(await host.info()) } catch (error) { throw error instanceof PoloError ? error : new PoloError('host_unavailable') }
  if (info.protocolVersion !== SDK_PROTOCOL_VERSION || !info.features?.includes('single_query')) throw new PoloError('unsupported_host')
  return info
}
type StorageMethod = 'info' | 'list' | 'read' | 'write' | 'remove' | 'reveal'
type PublishMethod = 'status' | 'bind' | 'bindWithToken' | 'deploy' | 'setVisibility' | 'forget'
type CapabilityMember = Record<string, (...args: unknown[]) => Promise<Reply<unknown>>>
const STORAGE_METHODS: readonly StorageMethod[] = ['info', 'list', 'read', 'write', 'remove', 'reveal']
const PUBLISH_METHODS: readonly PublishMethod[] = ['status', 'bind', 'bindWithToken', 'deploy', 'setVisibility', 'forget']
const IMAGE_METHODS = ['generate', 'batch'] as const
const SESSION_METHODS = ['create', 'prompt', 'cancel', 'getMessages', 'dispose', 'onEvent', 'onToolCall', 'submitToolResult'] as const
const SKILLS_METHODS = ['list'] as const
/** The same handshake as AI calls; a host without the feature (an older client) is `unsupported_host`. */
async function capabilityHostWithInfo(feature: 'storage' | 'publish'): Promise<{ host: AppSdkHost; info: HostInfo; member: CapabilityMember }> {
  const host = resolveHost()
  const info = await handshake(host)
  const member: unknown = host[feature]
  if (!info.features?.includes(feature) || !member || typeof member !== 'object'
    || (feature === 'storage' ? STORAGE_METHODS : PUBLISH_METHODS).some(name => typeof (member as Record<string, unknown>)[name] !== 'function')) throw new PoloError('unsupported_host')
  return { host, info, member: member as CapabilityMember }
}
async function capabilityHost(feature: 'storage' | 'publish'): Promise<CapabilityMember> {
  return (await capabilityHostWithInfo(feature)).member
}
async function imageHost(): Promise<{ host: AppSdkHost; info: HostInfo; member: NonNullable<AppSdkHost['image']> }> {
  const host = resolveHost()
  const info = await handshake(host)
  const member = host.image
  if (!info.features?.includes('image_generation') || !member || typeof member !== 'object'
    || IMAGE_METHODS.some(name => typeof (member as Record<string, unknown>)[name] !== 'function')) {
    throw new PoloError('unsupported_host')
  }
  return { host, info, member }
}
async function sessionHost(): Promise<{ host: AppSdkHost; info: HostInfo; member: NonNullable<AppSdkHost['session']> }> {
  const host = resolveHost()
  const info = await handshake(host)
  const member = host.session
  if (!info.features?.includes('session') || !member || typeof member !== 'object'
    || SESSION_METHODS.some(name => typeof (member as Record<string, unknown>)[name] !== 'function')) {
    throw new PoloError('unsupported_host')
  }
  return { host, info, member }
}
async function skillsHost(): Promise<{ host: AppSdkHost; info: HostInfo; member: NonNullable<AppSdkHost['skills']> }> {
  const host = resolveHost()
  const info = await handshake(host)
  const member = host.skills
  if (!info.features?.includes('app_skills') || !member || typeof member !== 'object'
    || SKILLS_METHODS.some(name => typeof (member as Record<string, unknown>)[name] !== 'function')) {
    throw new PoloError('unsupported_host')
  }
  return { host, info, member }
}
// Reply shapes are checked like `run` checks its result: a host that answers with something else is not trusted.
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const is = (...types: Array<'string' | 'number' | 'boolean'>) => (v: unknown) => types.some(t => typeof v === t)
const literal = (expected: unknown) => (v: unknown) => v === expected
const oneOf = (...values: string[]) => (v: unknown) => typeof v === 'string' && values.includes(v)
const arrayOf = (item: (v: unknown) => boolean) => (v: unknown) => Array.isArray(v) && v.every(item)
function shape(required: Record<string, (v: unknown) => boolean>, optional: Record<string, (v: unknown) => boolean> = {}) {
  return (v: unknown) => isRecord(v)
    && Object.entries(required).every(([key, ok]) => key in v && ok(v[key]))
    && Object.entries(optional).every(([key, ok]) => v[key] === undefined || ok(v[key]))
}
const isSettlement = oneOf('pending', 'confirmed', 'no_charge', 'unknown')
const isAccount = shape({ id: is('string'), name: is('string') })
const isStorageInfo = shape({ usedBytes: is('number'), fileCount: is('number'), limits: shape({ maxWriteBytes: is('number'), maxTotalBytes: is('number') }) })
const isStorageList = shape({ entries: arrayOf(shape({ path: is('string'), kind: oneOf('file', 'dir'), bytes: is('number'), modifiedAt: is('number') })) })
const isStorageRead = shape({ text: is('string'), modifiedAt: is('number'), bytes: is('number') })
const isStorageReadBytes = shape({ base64: is('string'), modifiedAt: is('number'), bytes: is('number') }, { mimeType: is('string') })
const isStorageWrite = shape({ path: is('string'), bytes: is('number'), modifiedAt: is('number') })
const isPath = shape({ path: is('string') })
const isPublishStatus = shape({ bound: is('boolean'), provider: oneOf('airdrop') }, { account: isAccount })
const isPublishBind = shape({ bound: literal(true), provider: oneOf('airdrop'), account: isAccount })
const isPublishDeploy = shape(
  { provider: oneOf('airdrop'), projectId: is('string'), slug: is('string'), url: is('string'), version: is('number'), isPublic: is('boolean') },
  { verified: is('boolean'), verifyStatus: is('number') },
)
const isPublishVisibility = shape({ provider: oneOf('airdrop'), projectId: is('string'), isPublic: is('boolean') })
const isPublishForget = shape({ bound: literal(false) })
const isImageFileMeta = shape(
  { path: is('string'), mimeType: oneOf('image/png', 'image/jpeg', 'image/webp'), bytes: is('number') },
  { width: is('number'), height: is('number') },
)
const isImageResult = shape(
  { path: is('string'), mimeType: oneOf('image/png', 'image/jpeg', 'image/webp'), bytes: is('number'), requestId: is('string'), settlement: isSettlement },
  { width: is('number'), height: is('number'), allImages: arrayOf(isImageFileMeta) },
)
const isImageBatchItem = (v: unknown): boolean => {
  if (!isRecord(v) || typeof v.index !== 'number' || !Number.isInteger(v.index) || v.index < 0) return false
  if (v.ok === true) return isImageResult(v.result)
  if (v.ok === false) {
    if (typeof v.code !== 'string' || v.code.length === 0) return false
    // BRC-04: validate the optional annex; a malformed value is dropped (the
    // stable code must survive a sloppy host), never the whole answer.
    if (v.settlement !== undefined && !isSettlement(v.settlement)) delete v.settlement
    return true
  }
  return false
}
const isImageBatchResult = shape({ results: arrayOf(isImageBatchItem), settlement: isSettlement })
const isBundledSkillSummary = shape({ slug: is('string'), name: is('string'), description: is('string') })
const isSkillsListResult = shape({ skills: arrayOf(isBundledSkillSummary) })
const isSessionCreateResult = shape({ sessionId: is('string'), bundledSkills: arrayOf(isBundledSkillSummary) })
const isSessionMessage = shape(
  { role: oneOf('user', 'assistant', 'tool', 'summary'), content: is('string'), at: is('number') },
  { toolName: is('string'), toolCallId: is('string') },
)
const isSessionMessagesResult = shape({
  messages: arrayOf(isSessionMessage),
  summary: (v: unknown) => v === null || typeof v === 'string',
})
const isSessionTurnResult = shape(
  { status: oneOf('completed', 'failed', 'cancelled'), text: is('string'), steps: is('number'), toolCalls: is('number'), settlement: isSettlement },
  { reason: is('string'), code: is('string') },
)
const isSessionDisposeResult = shape({ disposed: is('boolean') })
function truncateUtf8(text: string, maxBytes: number): { content: string; truncated: boolean } {
  if (utf8Bytes(text) <= maxBytes) return { content: text, truncated: false }
  const encoder = new TextEncoder()
  const encoded = encoder.encode(text)
  const slice = encoded.subarray(0, maxBytes)
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(slice).replace(/\uFFFD+$/, '')
  return { content: decoded, truncated: true }
}
function serializeToolReturn(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined) return ''
  try {
    const json = JSON.stringify(value)
    return typeof json === 'string' ? json : String(value)
  } catch {
    return String(value)
  }
}
/** Inputs are rejected before the host is touched; host errors keep their code; nothing else leaks; never retried. */
async function capabilityCall<T>(feature: 'storage' | 'publish', method: string, schema: (v: unknown) => boolean, args: unknown[]): Promise<T> {
  try {
    const host = await capabilityHost(feature)
    const data = unwrap(await host[method](...args))
    if (!schema(data)) throw new PoloError('unsupported_host')
    return data as T
  } catch (error) { throw error instanceof PoloError ? error : new PoloError('host_unavailable') }
}
function storageCall<T>(method: StorageMethod, schema: (v: unknown) => boolean, validate: () => boolean, ...args: unknown[]): Promise<T> {
  return validate() ? capabilityCall<T>('storage', method, schema, args) : Promise.reject(new PoloError('invalid_request'))
}
async function storageBinaryCall<T>(method: 'readBytes' | 'writeBytes', schema: (v: unknown) => boolean, validate: () => boolean, ...args: unknown[]): Promise<T> {
  if (!validate()) throw new PoloError('invalid_request')
  try {
    const { info, member } = await capabilityHostWithInfo('storage')
    if (!info.features?.includes('storage_binary') || typeof member[method] !== 'function') throw new PoloError('unsupported_host')
    const data = unwrap(await member[method](...args))
    if (!schema(data)) throw new PoloError('unsupported_host')
    return data as T
  } catch (error) { throw error instanceof PoloError ? error : new PoloError('host_unavailable') }
}
function publishCall<T>(method: PublishMethod, schema: (v: unknown) => boolean, validate: () => boolean, ...args: unknown[]): Promise<T> {
  return validate() ? capabilityCall<T>('publish', method, schema, args) : Promise.reject(new PoloError('invalid_request'))
}
async function imageCall<T>(
  method: 'generate' | 'batch',
  raw: unknown,
  validateWire: (value: unknown) => boolean,
  schema: (v: unknown) => boolean,
): Promise<T> {
  if (!isRecord(raw)) throw new PoloError('invalid_request')
  const { signal, ...wire } = raw
  if (!validateWire(wire) || (signal !== undefined && !(signal instanceof AbortSignal))) throw new PoloError('invalid_request')
  if (signal?.aborted) throw new PoloError('request_cancelled')
  let cancelled = false, submitted = false, terminal = false
  let host: AppSdkHost | undefined, callId = ''
  let cancelSent: Promise<void> | undefined
  const sendCancel = () => {
    if (!host || !submitted || terminal) return Promise.resolve()
    return cancelSent ??= host.cancel(callId).then(reply => { unwrap(reply) }, () => {})
  }
  const onAbort = () => { cancelled = true; void sendCancel().catch(() => {}) }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const resolved = await imageHost()
    host = resolved.host
    if (cancelled) throw new PoloError('request_cancelled')
    callId = crypto.randomUUID()
    submitted = true
    const response: Promise<Reply<unknown>> = method === 'generate'
      ? resolved.member.generate(callId, wire as any)
      : resolved.member.batch(callId, wire as any)
    if (cancelled) void sendCancel().catch(() => {})
    const data = unwrap(await response)
    if (!schema(data)) throw new PoloError('unsupported_host')
    return data as T
  } catch (error) {
    throw error instanceof PoloError ? error : new PoloError('host_unavailable')
  } finally {
    terminal = true
    signal?.removeEventListener('abort', onAbort)
  }
}
export const polo = Object.freeze({
  async isAvailable(): Promise<boolean> {
    try { await handshake(resolveHost()); return true } catch { return false }
  },
  run(options: PromptOptions): PoloTask {
    const listeners = new Set<(status: PoloStatus) => void>()
    let latest: PoloStatus | undefined, terminal = false, cancelled = false, submitted = false
    let host: AppSdkHost | undefined, callId = '', off = () => {}
    let cancelSent: Promise<void> | undefined
    const notify = (status: PoloStatus) => {
      if (terminal || latest?.phase === status.phase) return
      latest = status
      for (const listener of listeners) { try { listener(status) } catch { /* User callbacks do not control the query. */ } }
    }
    const sendCancel = () => {
      if (!host || !submitted || terminal) return Promise.resolve()
      return cancelSent ??= host.cancel(callId).then(reply => { unwrap(reply) }, () => { throw new PoloError('host_unavailable') })
    }
    const cancel = async () => { cancelled = true; await sendCancel() }
    const abort = () => { void cancel().catch(() => {}) }
    const signal = options?.signal
    const result = (async (): Promise<PoloResult> => {
      try {
        // Never spread arbitrary caller keys (identity/provider fields are forbidden).
        if (!options || typeof options !== 'object' || Array.isArray(options)) throw new PoloError('invalid_request')
        const { signal: _signal, ...input } = options
        if (!validQuery(input) || signal !== undefined && !(signal instanceof AbortSignal)) throw new PoloError('invalid_request')
        if (signal?.aborted) cancelled = true
        signal?.addEventListener('abort', abort, { once: true })
        if (cancelled) throw new PoloError('request_cancelled')
        host = resolveHost()
        const info = await handshake(host)
        if (cancelled) throw new PoloError('request_cancelled')
        callId = crypto.randomUUID()
        off = host.onStatus(event => { if (event.callId === callId) notify({ phase: event.phase }) })
        submitted = true
        // Older hosts reject unknown keys with invalid_request, so additive fields
        // are forwarded only when the host advertises their feature flag.
        if (!info.features?.includes('model_selection')) delete input.model
        if (!info.features?.includes('vision_input')) delete input.images
        // Omitted maxOutputTokens resolves to the selected model's own output limit host-side.
        // 600s default covers full-budget generation on measured ~31-57 tok/s models; callers
        // needing more pass an explicit timeoutMs (schema cap 3600s).
        const response = host.start(callId, { timeoutMs: 600_000, ...input })
        if (cancelled) void sendCancel().catch(() => {})
        const value = unwrap(await response)
        // A late cancel cannot overwrite a completed, metered provider outcome.
        if (!value || !['completed', 'partial'].includes(value.status) || typeof value.text !== 'string' || !['pending', 'confirmed', 'no_charge', 'unknown'].includes(value.settlement)) throw new PoloError('unsupported_host')
        notify({ phase: 'completed' })
        return value
      } catch (error) {
        const safe = error instanceof PoloError ? error : new PoloError('host_unavailable')
        notify({ phase: safe.code === 'request_cancelled' ? 'cancelled' : 'failed' })
        throw safe
      } finally {
        terminal = true
        off()
        listeners.clear()
        signal?.removeEventListener('abort', abort)
      }
    })()
    return Object.freeze({ result, cancel, onStatus(listener: (status: PoloStatus) => void) {
      if (!terminal) listeners.add(listener)
      if (latest) { try { listener(latest) } catch { /* Isolated subscriber. */ } }
      return () => { listeners.delete(listener) }
    } })
  },
  prompt(options: PromptOptions): Promise<PoloResult> { return polo.run(options).result },
  image: Object.freeze<PoloImage>({
    async isAvailable(): Promise<boolean> {
      try { await imageHost(); return true } catch { return false }
    },
    generate: input => imageCall<ImageResult>('generate', input, validImageGenerateInput, isImageResult),
    batch: input => imageCall<ImageBatchResult>('batch', input, validImageBatchInput, isImageBatchResult),
  }),
  storage: Object.freeze<PoloStorage>({
    async isAvailable(): Promise<boolean> {
      try { await capabilityHost('storage'); return true } catch { return false }
    },
    info: () => storageCall('info', isStorageInfo, () => true),
    list: (path: string = '') => storageCall('list', isStorageList, () => validStorageListingPath(path), path),
    read: path => storageCall('read', isStorageRead, () => validStoragePath(path), path),
    write: (path, content) => storageCall('write', isStorageWrite, () => validStorageWriteInput({ path, content }), path, content),
    readBytes: path => storageBinaryCall('readBytes', isStorageReadBytes, () => validStoragePath(path), path),
    writeBytes: (path, base64, mimeType) => {
      const payload = mimeType === undefined ? { path, base64 } : { path, base64, mimeType }
      if (!validStorageWriteBytesInput(payload)) return Promise.reject(new PoloError('invalid_request'))
      if ((base64DecodedBytes(base64) ?? 0) > STORAGE_BINARY_MAX_BYTES) return Promise.reject(new PoloError('storage_too_large'))
      return storageBinaryCall(
        'writeBytes',
        isStorageWrite,
        () => true,
        ...(mimeType === undefined ? [path, base64] : [path, base64, mimeType]),
      )
    },
    remove: path => storageCall('remove', isPath, () => validStoragePath(path), path),
    reveal: path => storageCall('reveal', isPath, () => validStoragePath(path), path),
  }),
  publish: Object.freeze<PoloPublish>({
    async isAvailable(): Promise<boolean> {
      try { await capabilityHost('publish'); return true } catch { return false }
    },
    status: () => publishCall('status', isPublishStatus, () => true),
    bind: () => publishCall('bind', isPublishBind, () => true),
    bindWithToken: token => publishCall('bindWithToken', isPublishBind, () => validPublishToken(token), token),
    async deploy(input: PublishDeployInput): Promise<PublishDeployResult> {
      if (!validPublishDeployInput(input)) throw new PoloError('invalid_request')
      try {
        const { info, member } = await capabilityHostWithInfo('publish')
        const hasBinary = input.files.some(file => 'contentBase64' in file || 'storagePath' in file)
        const supportsBinary = info.features?.includes('publish_binary')
        if (hasBinary && !supportsBinary) throw new PoloError('unsupported_host')
        const wireInput = !supportsBinary && input.verifyUrl !== undefined
          ? (() => { const { verifyUrl: _verifyUrl, ...rest } = input; return rest })()
          : input
        const data = unwrap(await member.deploy(wireInput))
        if (!isPublishDeploy(data)) throw new PoloError('unsupported_host')
        return data as PublishDeployResult
      } catch (error) { throw error instanceof PoloError ? error : new PoloError('host_unavailable') }
    },
    setVisibility: (projectId, isPublic) => publishCall('setVisibility', isPublishVisibility, () => validPublishVisibilityInput({ projectId, isPublic }), projectId, isPublic),
    forget: () => publishCall('forget', isPublishForget, () => true),
  }),
  skills: Object.freeze<PoloSkillsNamespace>({
    async isAvailable(): Promise<boolean> {
      try { await skillsHost(); return true } catch { return false }
    },
    async list(): Promise<{ skills: BundledSkillSummary[] }> {
      try {
        const { member } = await skillsHost()
        const data = unwrap(await member.list())
        if (!isSkillsListResult(data)) throw new PoloError('unsupported_host')
        return data
      } catch (error) { throw error instanceof PoloError ? error : new PoloError('host_unavailable') }
    },
  }),
  session: Object.freeze<PoloSessionNamespace>({
    async isAvailable(): Promise<boolean> {
      try { await sessionHost(); return true } catch { return false }
    },
    async create(options: SessionCreateOptions = {}): Promise<PoloSession> {
      if (!isRecord(options)) throw new PoloError('invalid_request')
      const { tools: rawTools, ...rest } = options
      const toolHandlers = new Map<string, SessionToolHandler>()
      let wireTools: SessionToolDef[] | undefined
      if (rawTools !== undefined) {
        if (!Array.isArray(rawTools)) throw new PoloError('invalid_request')
        wireTools = []
        for (const item of rawTools) {
          if (!isRecord(item)) throw new PoloError('invalid_request')
          const { handler, ...def } = item
          if (handler !== undefined && typeof handler !== 'function') throw new PoloError('invalid_request')
          wireTools.push(def as unknown as SessionToolDef)
          if (typeof handler === 'function' && typeof def.name === 'string') {
            toolHandlers.set(def.name, handler as SessionToolHandler)
          }
        }
      }
      const wireInput: SessionCreateInput = {
        ...(rest as SessionCreateInput),
        ...(wireTools !== undefined ? { tools: wireTools } : {}),
      }
      if (!validSessionCreateInput(wireInput)) throw new PoloError('invalid_request')
      const defaultToolTimeoutMs = wireInput.limits?.toolTimeoutMs ?? SESSION_LIMITS_DEFAULTS.toolTimeoutMs
      const maxToolResultBytes = wireInput.limits?.maxToolResultBytes ?? SESSION_LIMITS_DEFAULTS.maxToolResultBytes

      let created: { sessionId: string; bundledSkills: BundledSkillSummary[] }
      let member: NonNullable<AppSdkHost['session']>
      try {
        const resolved = await sessionHost()
        member = resolved.member
        // Older hosts reject unknown keys with invalid_request, so additive fields
        // are forwarded only when the host advertises their feature flag (same
        // convention as `model` above).
        if (!resolved.info.features?.includes('thinking_level')) delete wireInput.thinkingLevel
        const data = unwrap(await member.create(wireInput))
        if (!isSessionCreateResult(data)) throw new PoloError('unsupported_host')
        created = data
      } catch (error) {
        throw error instanceof PoloError ? error : new PoloError('host_unavailable')
      }

      const sessionId = created.sessionId
      const bundledSkills = Object.freeze(created.bundledSkills.map(s => Object.freeze({ ...s })))
      let cachedMessages: SessionMessage[] = []
      let cachedSummary: string | null = null
      let disposed = false
      const activeToolControllers = new Set<AbortController>()

      const offToolCall = toolHandlers.size > 0
        ? member.onToolCall(req => {
          if (disposed || !req || req.sessionId !== sessionId) return
          const handler = toolHandlers.get(req.name)
          if (!handler) {
            void member.submitToolResult(req.callId, { ok: false, content: `Unknown tool handler: ${req.name}` }, sessionId).catch(() => {})
            return
          }
          const controller = new AbortController()
          activeToolControllers.add(controller)
          const timeoutMs = typeof req.timeoutMs === 'number' && req.timeoutMs >= 1000 ? req.timeoutMs : defaultToolTimeoutMs
          let timer: ReturnType<typeof setTimeout> | undefined
          const timed = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              controller.abort()
              reject(new PoloError('tool_timeout'))
            }, timeoutMs)
          })
          void (async () => {
            try {
              const rawResult = await Promise.race([
                Promise.resolve().then(() => handler(req.args ?? {}, { callId: req.callId, signal: controller.signal })),
                timed,
              ])
              const serialized = serializeToolReturn(rawResult)
              const { content, truncated } = truncateUtf8(serialized, maxToolResultBytes)
              if (!disposed) {
                await member.submitToolResult(req.callId, { ok: true, content, ...(truncated ? { truncated: true } : {}) }, sessionId).catch(() => {})
              }
            } catch (error) {
              if (!disposed) {
                const msg = error instanceof PoloError
                  ? error.code
                  : error instanceof Error && error.message
                    ? error.message
                    : 'Tool execution failed'
                const { content, truncated } = truncateUtf8(msg, maxToolResultBytes)
                await member.submitToolResult(req.callId, { ok: false, content, ...(truncated ? { truncated: true } : {}) }, sessionId).catch(() => {})
              }
            } finally {
              if (timer !== undefined) clearTimeout(timer)
              activeToolControllers.delete(controller)
            }
          })()
        })
        : () => {}

      const sessionObj: PoloSession = {
        get sessionId() { return sessionId },
        get bundledSkills() { return bundledSkills },
        get messages() { return Object.freeze(cachedMessages.map(m => Object.freeze({ ...m }))) },
        get summary() { return cachedSummary },
        prompt(text: string, promptOptions?: SessionPromptOptions): PoloSessionTurn {
          const listeners = new Set<(event: SessionEvent) => void>()
          const turnId = crypto.randomUUID()
          let terminal = false, cancelled = false, submitted = false
          let offEvent = () => {}
          let cancelSent: Promise<void> | undefined
          const signal = promptOptions?.signal
          const sendCancel = () => {
            if (!submitted || terminal) return Promise.resolve()
            return cancelSent ??= member.cancel(sessionId, turnId).then(reply => { unwrap(reply) }, () => { throw new PoloError('host_unavailable') })
          }
          const cancel = async () => { cancelled = true; await sendCancel() }
          const abort = () => { void cancel().catch(() => {}) }
          let userMessageCommitted = false
          const pendingUserMessage: SessionMessage = { role: 'user', content: text, at: Date.now() }
          const commitUserMessage = () => {
            if (userMessageCommitted) return
            userMessageCommitted = true
            cachedMessages.push(pendingUserMessage)
          }
          const dispatchEvent = (event: SessionEvent) => {
            commitUserMessage()
            if (event.type === 'compaction') {
              cachedSummary = event.summary
              cachedMessages.push({ role: 'summary', content: event.summary, at: Date.now() })
            } else if (event.type === 'tool_result') {
              cachedMessages.push({
                role: 'tool',
                content: event.summary ?? '',
                at: Date.now(),
                toolName: event.name,
                toolCallId: event.callId,
              })
            } else if (event.type === 'done' && event.text) {
              cachedMessages.push({ role: 'assistant', content: event.text, at: Date.now() })
            }
            for (const listener of listeners) {
              try { listener(event) } catch { /* Isolated subscriber. */ }
            }
          }
          const result = (async (): Promise<SessionTurnResult> => {
            try {
              if (disposed) throw new PoloError('session_disposed')
              if (promptOptions !== undefined) {
                if (!isRecord(promptOptions)) throw new PoloError('invalid_request')
                if (Object.keys(promptOptions).some(k => k !== 'images' && k !== 'signal')) throw new PoloError('invalid_request')
              }
              if (signal !== undefined && !(signal instanceof AbortSignal)) throw new PoloError('invalid_request')
              const rawInput: Record<string, unknown> = {
                text,
                ...(promptOptions && promptOptions.images !== undefined ? { images: promptOptions.images } : {}),
              }
              if (!validSessionPromptInput(rawInput)) throw new PoloError('invalid_request')
              const input: SessionPromptInput = rawInput
              if (signal?.aborted) cancelled = true
              signal?.addEventListener('abort', abort, { once: true })
              // Yield one microtask so callers chaining `const turn = session.prompt(...); turn.onEvent(...)`
              // always subscribe before any synchronous host events fire.
              await Promise.resolve()
              if (disposed) throw new PoloError('session_disposed')
              if (cancelled) throw new PoloError('request_cancelled')
              offEvent = member.onEvent(envelope => {
                if (!envelope || envelope.sessionId !== sessionId || envelope.turnId !== turnId || terminal) return
                dispatchEvent(envelope.event)
              })
              submitted = true
              const pending = member.prompt(sessionId, turnId, input)
              if (cancelled) void sendCancel().catch(() => {})
              const data = unwrap(await pending)
              if (!isSessionTurnResult(data)) throw new PoloError('unsupported_host')
              commitUserMessage()
              return data
            } catch (error) {
              throw error instanceof PoloError ? error : new PoloError('host_unavailable')
            } finally {
              terminal = true
              offEvent()
              listeners.clear()
              signal?.removeEventListener('abort', abort)
            }
          })()
          return Object.freeze({
            turnId,
            result,
            cancel,
            onEvent(listener: (event: SessionEvent) => void) {
              if (!terminal) listeners.add(listener)
              return () => { listeners.delete(listener) }
            },
          })
        },
        async getMessages(): Promise<{ messages: SessionMessage[]; summary: string | null }> {
          if (disposed) throw new PoloError('session_disposed')
          try {
            const data = unwrap(await member.getMessages(sessionId))
            if (!isSessionMessagesResult(data)) throw new PoloError('unsupported_host')
            cachedMessages = data.messages.map(m => ({ ...m }))
            cachedSummary = data.summary
            return data
          } catch (error) {
            throw error instanceof PoloError ? error : new PoloError('host_unavailable')
          }
        },
        async dispose(): Promise<void> {
          if (disposed) return
          disposed = true
          offToolCall()
          for (const controller of activeToolControllers) controller.abort()
          activeToolControllers.clear()
          try {
            const data = unwrap(await member.dispose(sessionId))
            if (!isSessionDisposeResult(data)) throw new PoloError('unsupported_host')
          } catch (error) {
            if (error instanceof PoloError && (error.code === 'session_not_found' || error.code === 'session_disposed')) return
            throw error instanceof PoloError ? error : new PoloError('host_unavailable')
          }
        },
      }
      return Object.freeze(sessionObj)
    },
  }),
})
