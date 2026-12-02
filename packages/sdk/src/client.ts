import { SDK_PROTOCOL_VERSION, validPublishDeployInput, validPublishProjectId, validPublishToken, validPublishVisibilityInput, validQuery, validStorageListingPath, validStoragePath, validStorageWriteInput } from './protocol'
import type {
  AppSdkHost, HostInfo, PoloErrorCode, PoloResult, PoloStatus, PublishBindResult, PublishDeployInput, PublishDeployResult,
  PublishStatus, PublishVisibilityResult, QueryInput, Reply, StorageInfo, StorageList, StorageRead, StorageWriteResult,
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
/** Per-App UTF-8 text sandbox. Paths are App-relative and never escape the sandbox. */
export interface PoloStorage {
  isAvailable(): Promise<boolean>
  /** `''` lists the sandbox root. */
  info(): Promise<StorageInfo>
  list(path?: string): Promise<StorageList>
  read(path: string): Promise<StorageRead>
  /** Atomic: a failed write keeps the previous content. */
  write(path: string, content: string): Promise<StorageWriteResult>
  remove(path: string): Promise<{ path: string }>
  /** Shows the path in the desktop file manager. */
  reveal(path: string): Promise<{ path: string }>
}
/** Publishes static text files to AirDrop. The AirDrop token never enters the App page. */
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
/** The same handshake as AI calls; a host without the feature (an older client) is `unsupported_host`. */
async function capabilityHost(feature: 'storage' | 'publish'): Promise<CapabilityMember> {
  const host = resolveHost()
  const info = await handshake(host)
  const member: unknown = host[feature]
  if (!info.features?.includes(feature) || !member || typeof member !== 'object'
    || (feature === 'storage' ? STORAGE_METHODS : PUBLISH_METHODS).some(name => typeof (member as Record<string, unknown>)[name] !== 'function')) throw new PoloError('unsupported_host')
  return member as CapabilityMember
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
const isAccount = shape({ id: is('string'), name: is('string') })
const isStorageInfo = shape({ usedBytes: is('number'), fileCount: is('number'), limits: shape({ maxWriteBytes: is('number'), maxTotalBytes: is('number') }) })
const isStorageList = shape({ entries: arrayOf(shape({ path: is('string'), kind: oneOf('file', 'dir'), bytes: is('number'), modifiedAt: is('number') })) })
const isStorageRead = shape({ text: is('string'), modifiedAt: is('number'), bytes: is('number') })
const isStorageWrite = shape({ path: is('string'), bytes: is('number'), modifiedAt: is('number') })
const isPath = shape({ path: is('string') })
const isPublishStatus = shape({ bound: is('boolean'), provider: oneOf('airdrop') }, { account: isAccount })
const isPublishBind = shape({ bound: literal(true), provider: oneOf('airdrop'), account: isAccount })
const isPublishDeploy = shape({ provider: oneOf('airdrop'), projectId: is('string'), slug: is('string'), url: is('string'), version: is('number'), isPublic: is('boolean') })
const isPublishVisibility = shape({ provider: oneOf('airdrop'), projectId: is('string'), isPublic: is('boolean') })
const isPublishForget = shape({ bound: literal(false) })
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
function publishCall<T>(method: PublishMethod, schema: (v: unknown) => boolean, validate: () => boolean, ...args: unknown[]): Promise<T> {
  return validate() ? capabilityCall<T>('publish', method, schema, args) : Promise.reject(new PoloError('invalid_request'))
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
        // An older host would reject the unknown key with invalid_request, so a
        // requested model is sent only when the host lists `model_selection`;
        // otherwise it is dropped here (same handshake, no extra info round
        // trip) and the host resolves its space default model instead.
        if (!info.features?.includes('model_selection')) delete input.model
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
  storage: Object.freeze<PoloStorage>({
    async isAvailable(): Promise<boolean> {
      try { await capabilityHost('storage'); return true } catch { return false }
    },
    info: () => storageCall('info', isStorageInfo, () => true),
    list: (path: string = '') => storageCall('list', isStorageList, () => validStorageListingPath(path), path),
    read: path => storageCall('read', isStorageRead, () => validStoragePath(path), path),
    write: (path, content) => storageCall('write', isStorageWrite, () => validStorageWriteInput({ path, content }), path, content),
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
    deploy: input => publishCall('deploy', isPublishDeploy, () => validPublishDeployInput(input), input),
    setVisibility: (projectId, isPublic) => publishCall('setVisibility', isPublishVisibility, () => validPublishVisibilityInput({ projectId, isPublic }), projectId, isPublic),
    forget: () => publishCall('forget', isPublishForget, () => true),
  }),
})
