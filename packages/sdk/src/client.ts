import {
  base64DecodedBytes, SDK_PROTOCOL_VERSION, STORAGE_BINARY_MAX_BYTES, validImageBatchInput, validImageGenerateInput,
  validPublishDeployInput, validPublishProjectId, validPublishToken, validPublishVisibilityInput, validQuery,
  validStorageListingPath, validStoragePath, validStorageWriteBytesInput, validStorageWriteInput,
} from './protocol'
import type {
  AppSdkHost, HostInfo, ImageBatchInput, ImageBatchResult, ImageGenerateInput, ImageResult, PoloErrorCode, PoloResult,
  PoloStatus, PublishBindResult, PublishDeployInput, PublishDeployResult, PublishStatus, PublishVisibilityResult,
  QueryInput, Reply, StorageBinaryMimeType, StorageInfo, StorageList, StorageRead, StorageReadBytes, StorageWriteResult,
} from './protocol'
export class PoloError extends Error {
  constructor(readonly code: PoloErrorCode) { super(code); this.name = 'PoloError' }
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
function unwrap<T>(reply: Reply<T>): T {
  if (!reply.ok) throw new PoloError(reply.error.code)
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
  if (v.ok === false) return typeof v.code === 'string' && v.code.length > 0
  return false
}
const isImageBatchResult = shape({ results: arrayOf(isImageBatchItem), settlement: isSettlement })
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
})
