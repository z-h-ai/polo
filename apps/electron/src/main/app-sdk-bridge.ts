import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import type { IpcMainInvokeEvent, WebContents, WebFrameMain, WebPreferences } from 'electron'
import { AppAiQuerySchema, AppImageQuerySchema } from '@polo-ai/shared/product-spaces'
import {
  base64DecodedBytes, PUBLISH_MAX_FILE_BYTES, SDK_PROTOCOL_VERSION, SDK_SESSION_EVENT_CHANNEL,
  SDK_SESSION_TOOL_CALL_CHANNEL, SDK_STATUS_CHANNEL, STORAGE_BINARY_MAX_BYTES, validCallId, validImageBatchInput,
  validImageGenerateInput, validPublishDeployInput, validPublishToken, validPublishVisibilityInput, validQuery,
  validSessionCreateInput, validSessionPromptInput, validSessionToolCallResult, validStorageBinaryMimeType,
  validStorageListingPath, validStoragePath, validText,
} from '../../../../packages/sdk/src/protocol'
import type {
  HostInfo, ImageBatchWireInput, ImageGenerateWireInput, ImageMimeType, PoloPhase, PoloResult, Reply, PoloErrorCode,
  PublishBindResult, PublishDeployInput, PublishDeployResult, PublishStatus, PublishVisibilityResult, SessionCreateInput,
  SessionPromptInput, SessionToolCallResult, Settlement, StorageBinaryMimeType, StorageInfo, StorageList, StorageRead,
  StorageWriteResult,
} from '../../../../packages/sdk/src/protocol'
import { AppSdkStorage, AppSdkStorageError } from './app-sdk-storage'
import { AppSdkPublishError, type PublishDeployOptions } from './app-sdk-publish'
import { AppSdkImageError, AppSdkImageService, type ImageGenerateDispatcher } from './app-sdk-image'
import { AppSdkSessionError, AppSdkSessionManager } from './app-sdk-session'
import { loadBundledAppSkills } from './app-sdk-skills'
import { catalogRuntimeScopeTupleKey, type ActiveRuntime, type LocalAppRuntimeCoordinator } from './local-app-runtime/runtime-coordinator'

interface Launch { runtime: ActiveRuntime; hostId: number; origin: string; guest?: DocumentBinding; dispose: () => void }
interface DocumentBinding {
  launch: Launch; guest: WebContents; generation: number; ready: boolean
  calls: Map<string, { controller: AbortController; generation: number }>
  used: Set<string>; cancelled: Set<string>; dispose: () => void
}
/** What a storage/publish/image action carries in `input`; `none` carries nothing. */
type CapabilityInput = 'none' | 'listing' | 'path' | 'write' | 'writeBytes' | 'token' | 'deploy' | 'visibility' | 'image' | 'imageBatch'
const STORAGE_ACTIONS = new Map<string, CapabilityInput>([
  ['storage.info', 'none'], ['storage.list', 'listing'], ['storage.read', 'path'], ['storage.write', 'write'],
  ['storage.readBytes', 'path'], ['storage.writeBytes', 'writeBytes'],
  ['storage.remove', 'path'], ['storage.reveal', 'path'],
])
const PUBLISH_ACTIONS = new Map<string, CapabilityInput>([
  ['publish.status', 'none'], ['publish.bind', 'none'], ['publish.bindWithToken', 'token'], ['publish.deploy', 'deploy'], ['publish.setVisibility', 'visibility'], ['publish.forget', 'none'],
])
const IMAGE_ACTIONS = new Map<string, CapabilityInput>([
  ['image.generate', 'image'], ['image.batch', 'imageBatch'],
])
/** All advertised capabilities in Main; an older client simply lists fewer features. */
const HOST_FEATURES = [
  'single_query', 'cancel', 'status', 'storage', 'publish', 'model_selection',
  'image_generation', 'vision_input', 'storage_binary', 'publish_binary',
  'session', 'app_skills',
  // POO-435 (review M5): session create accepts thinkingLevel; older SDKs
  // never send the field, older hosts simply don't list the feature.
  'thinking_level',
] as const satisfies HostInfo['features']
/** Storage/publish behaviour injected by Main; each call names the account from the launch record. */
export interface AppSdkPublishPort {
  status(accountId: string): Promise<PublishStatus>
  bind(accountId: string): Promise<PublishBindResult>
  bindWithToken(accountId: string, token: string): Promise<PublishBindResult>
  deploy(accountId: string, input: PublishDeployInput, options?: PublishDeployOptions): Promise<PublishDeployResult>
  setVisibility(accountId: string, projectId: string, isPublic: boolean): Promise<PublishVisibilityResult>
  forget(accountId: string): Promise<{ bound: false }>
}
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
/**
 * POO-247 BRC-04/05: failure replies keep their stable product code; the
 * optional settlement annex (`pending`/`unknown` only) rides beside it so
 * metering uncertainty never masks WHAT failed. `unknown` > `pending` when
 * both sources offer one; a missing annex stays absent.
 */
const failure = (code: PoloErrorCode, settlement?: Settlement): Reply<never> => ({
  ok: false,
  error: { code, ...(settlement === 'pending' || settlement === 'unknown' ? { settlement } : {}) },
})
const mergeSettlementAnnex = (a: Settlement | undefined, b: Settlement | undefined): Settlement | undefined =>
  a === 'unknown' || b === 'unknown' ? 'unknown' : a ?? b
export function sdkLocalOrigin(raw: string): string | null {
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && !!url.port && !url.username && !url.password ? url.origin : null
  } catch { return null }
}

/** Main's authoritative input check for binary storage writes. */
function storageBytesInputError(input: unknown): PoloErrorCode | undefined {
  if (!isRecord(input) || Object.keys(input).some(key => key !== 'path' && key !== 'base64' && key !== 'mimeType')) return 'invalid_request'
  if (!validStoragePath(input.path)) return 'storage_path_invalid'
  const decoded = base64DecodedBytes(input.base64)
  if (decoded === null) return 'invalid_request'
  if (decoded > STORAGE_BINARY_MAX_BYTES) return 'storage_too_large'
  if (input.mimeType !== undefined && !validStorageBinaryMimeType(input.mimeType)) return 'invalid_request'
  return undefined
}
/** Main's authoritative input check for storage; the SDK and preload already rejected these shapes. */
function storageInputError(kind: CapabilityInput, input: unknown): PoloErrorCode | undefined {
  switch (kind) {
    case 'none': return undefined
    case 'listing': return validStorageListingPath(input) ? undefined : 'storage_path_invalid'
    case 'path': return validStoragePath(input) ? undefined : 'storage_path_invalid'
    case 'write':
      if (!isRecord(input) || Object.keys(input).some(key => key !== 'path' && key !== 'content')) return 'invalid_request'
      if (!validStoragePath(input.path)) return 'storage_path_invalid'
      return typeof input.content === 'string' && validText(input.content) ? undefined : 'invalid_request'
    case 'writeBytes': return storageBytesInputError(input)
    default: return 'invalid_request'
  }
}
/** Main's authoritative input check for publish. */
function publishInputError(kind: CapabilityInput, input: unknown): PoloErrorCode | undefined {
  switch (kind) {
    case 'none': return undefined
    case 'token': return validPublishToken(input) ? undefined : 'publish_invalid_input'
    case 'deploy': return validPublishDeployInput(input) ? undefined : 'publish_invalid_input'
    case 'visibility': return validPublishVisibilityInput(input) ? undefined : 'publish_invalid_input'
    default: return 'invalid_request'
  }
}
/** Main's authoritative input check for image generation. */
function imageInputError(input: unknown): PoloErrorCode | undefined {
  return validImageGenerateInput(input) ? undefined : 'image_invalid_input'
}
/** Main's authoritative input check for batch image generation. */
function imageBatchInputError(input: unknown): PoloErrorCode | undefined {
  return validImageBatchInput(input) ? undefined : 'image_invalid_input'
}
/** All identity comes from a successful Main START, never from guest arguments. */
export class AppSdkBridge {
  private readonly launches = new Map<string, Launch>()
  private readonly pending = new Map<string, Launch>()
  private readonly attachedHosts = new WeakMap<WebContents, WebContents>()
  private readonly documents = new Map<number, DocumentBinding>()
  /** One sandbox per App identity (account × space × App instance); the key carries no version. */
  private readonly storages = new Map<string, AppSdkStorage>()
  private readonly imageService: AppSdkImageService
  private readonly sessionManager: AppSdkSessionManager | undefined
  constructor(private readonly options: {
    coordinator: LocalAppRuntimeCoordinator
    preloadPath: string
    workspaceForHost: (id: number) => string | null
    scopeCurrent: (runtime: ActiveRuntime) => boolean
    /** Absolute sandbox directory for one launch identity; absent means storage is unavailable. */
    storageRoot?: (identity: ActiveRuntime['identity']) => string
    /** Absolute installed version directory for one launch identity (for bundled `skills/`). */
    bundleRoot?: (identity: ActiveRuntime['identity']) => string
    /** Desktop file manager; receives a path already verified to be inside a sandbox. */
    showItemInFolder?: (absolutePath: string) => void
    publish?: AppSdkPublishPort
    imageService?: AppSdkImageService
    sessionManager?: AppSdkSessionManager
    dispatchBrowserImage?: LocalAppRuntimeCoordinator['dispatchBrowserImage']
  }) {
    this.imageService = options.imageService ?? new AppSdkImageService()
    this.sessionManager = options.sessionManager
  }

  registerLaunch(hostId: number, runtime: ActiveRuntime, uiUrl: string): void {
    const origin = sdkLocalOrigin(uiUrl)
    if (!origin || this.options.workspaceForHost(hostId) !== runtime.workspaceId || !this.options.scopeCurrent(runtime)) throw new Error('SDK launch binding unavailable')
    const key = JSON.stringify([hostId, runtime.executionId])
    this.launches.get(key)?.dispose()
    const launch: Launch = { hostId, runtime, origin, dispose: () => {} }
    const abort = () => launch.dispose()
    launch.dispose = () => {
      runtime.controller.signal.removeEventListener('abort', abort)
      launch.guest?.dispose()
      for (const [nonce, value] of this.pending) if (value === launch) this.pending.delete(nonce)
      if (this.launches.get(key) === launch) this.launches.delete(key)
      this.storages.delete(catalogRuntimeScopeTupleKey({
        accountId: runtime.identity.accountId, productSpaceId: runtime.identity.productSpaceId, artifactInstanceId: runtime.identity.artifactInstanceId,
      }))
    }
    runtime.controller.signal.addEventListener('abort', abort, { once: true })
    this.launches.set(key, launch)
    if (runtime.controller.signal.aborted) launch.dispose()
  }

  /** Called only after the existing Main partition/fence attach gate succeeds. */
  prepareGuest(hostId: number, src: string, prefs: WebPreferences): void {
    delete prefs.preload
    prefs.nodeIntegration = false
    prefs.nodeIntegrationInSubFrames = false
    prefs.contextIsolation = true
    prefs.sandbox = true
    prefs.webSecurity = true
    prefs.additionalArguments = []
    const origin = sdkLocalOrigin(src)
    const launch = [...this.launches.values()].find(candidate => candidate.hostId === hostId && candidate.origin === origin && this.live(candidate))
    if (!launch || launch.guest || [...this.pending.values()].includes(launch)) return
    const nonce = randomUUID()
    this.pending.set(nonce, launch)
    prefs.preload = this.options.preloadPath
    prefs.additionalArguments = [`--polo-app-sdk-attach=${nonce}`]
  }

  attachGuest(host: WebContents, guest: WebContents): void {
    if (guest.hostWebContents === host && guest.getType() === 'webview') this.attachedHosts.set(guest, host)
  }

  private claimGuest(guest: WebContents, frame: WebFrameMain, nonce: unknown): void {
    if (typeof nonce !== 'string' || frame !== guest.mainFrame) return
    const launch = this.pending.get(nonce)
    const host = this.attachedHosts.get(guest)
    if (!launch || !host || host.id !== launch.hostId || guest.hostWebContents !== host || launch.guest || !this.live(launch) || sdkLocalOrigin(frame.url) !== launch.origin) return
    this.pending.delete(nonce)
    const doc: DocumentBinding = { launch, guest, generation: 0, ready: !guest.isLoadingMainFrame(), calls: new Map(), used: new Set(), cancelled: new Set(), dispose: () => {} }
    const invalidate = () => {
      const staleDocKey = `${doc.guest.id}:${doc.generation}`
      doc.ready = false
      doc.generation++
      for (const call of doc.calls.values()) call.controller.abort()
      doc.calls.clear()
      doc.used.clear()
      doc.cancelled.clear()
      void this.sessionManager?.disposeDocumentSessions(staleDocKey).catch(() => {})
    }
    const navigate = (_event: unknown, _url: string, inPlace: boolean, isMainFrame: boolean) => { if (isMainFrame && !inPlace) invalidate() }
    const ready = () => { doc.ready = sdkLocalOrigin(guest.mainFrame.url) === launch.origin && this.live(launch) }
    const crashed = () => invalidate()
    const hostGone = () => launch.dispose()
    doc.dispose = () => {
      invalidate()
      guest.removeListener('did-start-navigation', navigate)
      guest.removeListener('dom-ready', ready)
      guest.removeListener('render-process-gone', crashed)
      guest.removeListener('destroyed', doc.dispose)
      host.removeListener('destroyed', hostGone)
      this.documents.delete(guest.id)
      if (launch.guest === doc) launch.guest = undefined
    }
    launch.guest = doc
    this.documents.set(guest.id, doc)
    guest.on('did-start-navigation', navigate)
    guest.on('dom-ready', ready)
    guest.on('render-process-gone', crashed)
    guest.once('destroyed', doc.dispose)
    host.once('destroyed', hostGone)
  }

  private live(launch: Launch): boolean {
    return !launch.runtime.controller.signal.aborted
      && this.options.workspaceForHost(launch.hostId) === launch.runtime.workspaceId
      && this.options.scopeCurrent(launch.runtime)
  }
  private matches(doc: DocumentBinding, frame: WebFrameMain, generation: number): boolean {
    return this.documents.get(doc.guest.id) === doc && doc.ready && doc.generation === generation
      && !doc.guest.isDestroyed() && doc.guest.hostWebContents?.id === doc.launch.hostId
      && doc.guest.mainFrame === frame && !frame.detached
      && sdkLocalOrigin(frame.url) === doc.launch.origin && this.live(doc.launch)
  }
  private async current(doc: DocumentBinding, frame: WebFrameMain, generation: number): Promise<boolean> {
    try {
      if (!this.matches(doc, frame, generation)) return false
      const valid = await this.options.coordinator.verifyBrowserRuntime(doc.launch.runtime)
      return valid && this.matches(doc, frame, generation)
    } catch { return false }
  }
  async invoke(event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>, raw: unknown, attachNonce?: unknown): Promise<Reply<unknown>> {
    const frame = event.senderFrame
    if (frame && !this.documents.has(event.sender.id)) this.claimGuest(event.sender, frame, attachNonce)
    const doc = this.documents.get(event.sender.id)
    if (!doc || !frame || event.sender !== doc.guest || frame !== event.sender.mainFrame) return failure('capability_invalid')
    const generation = doc.generation
    if (!await this.current(doc, frame, generation)) return failure('capability_invalid')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return failure('invalid_request')
    const request = raw as Record<string, unknown>
    const keys = Object.keys(request).sort().join(',')
    if (request.action === 'info' && keys === 'action') {
      return { ok: true, data: { protocolVersion: SDK_PROTOCOL_VERSION, features: [...HOST_FEATURES] } satisfies HostInfo }
    }
    if (request.action === 'skills.list' && keys === 'action') {
      return this.invokeSkillsList(doc, frame, generation)
    }
    if (typeof request.action === 'string' && request.action.startsWith('session.')) {
      return this.invokeSession(doc, frame, generation, request.action, keys, request)
    }
    // Storage and publish pass the same document gate above, are not billable and never touch the AI call registry.
    const capability = typeof request.action === 'string' ? STORAGE_ACTIONS.get(request.action) ?? PUBLISH_ACTIONS.get(request.action) : undefined
    if (capability !== undefined) return this.invokeCapability(doc, frame, generation, request.action as string, capability, keys, request.input)
    if (!validCallId(request.callId)) return failure('invalid_request')
    if (request.action === 'cancel' && keys === 'action,callId') {
      const call = doc.calls.get(request.callId)
      if (call?.generation === generation) call.controller.abort()
      else if (!doc.used.has(request.callId) && doc.cancelled.size < 256) doc.cancelled.add(request.callId)
      return { ok: true, data: { accepted: !!call } }
    }
    const imageKind = typeof request.action === 'string' ? IMAGE_ACTIONS.get(request.action) : undefined
    if (imageKind !== undefined) {
      return this.invokeImage(doc, frame, generation, request.callId, imageKind, keys, request.input)
    }
    if (request.action !== 'start' || keys !== 'action,callId,input' || !validQuery(request.input)) return failure('invalid_request')
    if (doc.cancelled.has(request.callId)) return failure('request_cancelled')
    if (doc.used.has(request.callId)) return failure('idempotency_conflict')
    if (doc.calls.size) return failure('request_in_progress')
    if (doc.used.size >= 256) return failure('run_registry_full')
    const runId = randomUUID(), requestId = randomUUID(), callId = request.callId
    // Omitted maxOutputTokens resolves to the selected model's own output limit (per-model cap).
    // 600s default covers full-budget generation at measured ~31-57 tok/s.
    const query = AppAiQuerySchema.safeParse({ timeoutMs: 600_000, ...request.input, runId, requestId })
    if (!query.success) return failure('invalid_request')
    const controller = new AbortController()
    const call = { controller, generation }
    doc.used.add(callId)
    doc.calls.set(callId, call)
    const runtime = doc.launch.runtime
    const abortRuntime = () => controller.abort()
    runtime.controller.signal.addEventListener('abort', abortRuntime, { once: true })
    const current = () => this.current(doc, frame, generation)
    const emit = async (phase: PoloPhase) => {
      if (await current()) { try { frame.send(SDK_STATUS_CHANNEL, { callId, phase }) } catch { /* Frame gone. */ } }
    }
    let startAccepted = false
    let finalStatus: 'completed' | 'failed' | 'cancelled' | 'unknown' = 'unknown'
    let reply: Reply<PoloResult> = failure('host_failed')
    try {
      await emit('starting')
      const started = await this.options.coordinator.dispatchBrowser(runtime, '/run/start', { runId }, controller.signal, current)
      if (started.errorCode) { finalStatus = controller.signal.aborted ? 'cancelled' : 'unknown'; reply = failure(started.errorCode) }
      else if (controller.signal.aborted || !await current()) { startAccepted = true; finalStatus = 'cancelled'; reply = failure('request_cancelled') }
      else {
        startAccepted = true
        await emit('running')
        const result = await this.options.coordinator.dispatchBrowser(runtime, '/ai/query', query.data, controller.signal, current)
        // Query outcome is immutable, including provider-completed/receipt-pending cancellation races.
        const data = result.data as { status?: string; text?: string; settlement?: PoloResult['settlement'] } | undefined
        if (data && (data.status === 'completed' || data.status === 'partial') && typeof data.text === 'string') {
          finalStatus = 'completed'
          reply = { ok: true, data: { requestId, text: data.text, status: data.status, settlement: data.settlement ?? 'unknown' } }
        } else {
          // POO-247 BRC-04: keep the product error code and its (optional)
          // settlement annex from the coordinator answer.
          const code = result.errorCode ?? 'no_output'
          finalStatus = code === 'request_cancelled' ? 'cancelled' : 'failed'
          reply = failure(code, result.settlement)
        }
      }
    } catch (error) {
      // POO-252: attribute dispatch crashes (the agent only sees host_failed).
      console.error('[app-sdk-bridge] dispatch crashed', error instanceof Error ? (error.stack ?? error.message) : String(error))
      reply = failure('host_failed')
    }
    finally {
      await emit('settling')
      // Cleanup has its own bounded signal and the original run/runtime/account.
      const cleanup = await this.options.coordinator.cleanupBrowserRun(runtime, runId, finalStatus).catch(() => ({ finished: false, settlement: undefined }))
      // POO-247 BRC-04/05: the settlement annex merges (unknown > pending)
      // WITHOUT ever overwriting the product error code — an unfinished
      // cleanup or a pending cleanup annexes onto the stable code instead of
      // masking it as metering_unconfirmed.
      const cleanupAnnex: Settlement | undefined = !cleanup.finished
        ? 'unknown'
        : cleanup.settlement === 'pending' ? 'pending' : undefined
      if (!cleanup.finished) {
        if (reply.ok) reply.data.settlement = 'unknown'
        else if (startAccepted) reply = failure(reply.error.code, mergeSettlementAnnex(reply.error.settlement, cleanupAnnex))
      } else if (reply.ok && (reply.data.settlement === 'pending' || cleanup.settlement === 'pending')) {
        reply.data.settlement = 'pending'
      } else if (!reply.ok && startAccepted) {
        reply = failure(reply.error.code, mergeSettlementAnnex(reply.error.settlement, cleanupAnnex))
      }
      await emit(reply.ok ? 'completed' : reply.error.code === 'request_cancelled' ? 'cancelled' : 'failed')
      runtime.controller.signal.removeEventListener('abort', abortRuntime)
      if (doc.calls.get(callId) === call) doc.calls.delete(callId)
    }
    return await current() ? reply : failure('request_cancelled')
  }

  /** The sandbox of one App identity, derived from the launch record only. */
  private storageFor(identity: ActiveRuntime['identity']): AppSdkStorage | undefined {
    const root = this.options.storageRoot?.(identity)
    if (!root) return undefined
    const key = catalogRuntimeScopeTupleKey({
      accountId: identity.accountId, productSpaceId: identity.productSpaceId, artifactInstanceId: identity.artifactInstanceId,
    })
    let storage = this.storages.get(key)
    if (!storage) { storage = new AppSdkStorage({ root }); this.storages.set(key, storage) }
    return storage
  }

  /**
   * Storage and publish dispatcher. The request shape and input are validated
   * here with the shared SDK rules (and again inside the module), the handler
   * is consulted only afterwards, and like AI results the reply is delivered
   * only while the same document is still authorized. Neither capability is
   * billable: neither takes a call ID nor touches the AI call registry.
   */
  private async invokeCapability(doc: DocumentBinding, frame: WebFrameMain, generation: number, action: string, kind: CapabilityInput, keys: string, input: unknown): Promise<Reply<unknown>> {
    if (keys !== (kind === 'none' ? 'action' : 'action,input')) return failure('invalid_request')
    const identity = doc.launch.runtime.identity
    const invalid = action.startsWith('storage.') ? storageInputError(kind, input) : publishInputError(kind, input)
    if (invalid) return failure(invalid)
    let reply: Reply<unknown>
    try {
      if (action.startsWith('storage.')) {
        const sandbox = this.storageFor(identity)
        const method = action.slice('storage.'.length)
        const show = this.options.showItemInFolder
        if (!sandbox || method === 'reveal' && !show) return failure('storage_unavailable')
        // The usage total is reused only within one document life; a write or removal drops it.
        let data: unknown
        if (method === 'info') data = await sandbox.info(`${doc.guest.id}:${generation}`)
        else if (method === 'list') data = await sandbox.list(input as string)
        else if (method === 'read') data = await sandbox.read(input as string)
        else if (method === 'readBytes') data = await sandbox.readBytes(input as string)
        else if (method === 'writeBytes') {
          const payload = input as { path: string; base64: string; mimeType?: StorageBinaryMimeType }
          data = await sandbox.writeBytes(payload.path, Buffer.from(payload.base64, 'base64'), {
            requireImageMagic: true,
            ...(payload.mimeType !== undefined ? { expectedMimeType: payload.mimeType } : {}),
          })
        }
        else if (method === 'remove') data = await sandbox.remove(input as string)
        else if (method === 'reveal') data = await sandbox.reveal(input as string, show!)
        else data = await sandbox.write((input as { path: string }).path, (input as { content: string }).content)
        reply = { ok: true, data }
      } else {
        const publish = this.options.publish
        if (!publish) return failure('publish_unavailable')
        const method = action.slice('publish.'.length), accountId = identity.accountId
        let data: unknown
        if (method === 'status') data = await publish.status(accountId)
        else if (method === 'bind') data = await publish.bind(accountId)
        else if (method === 'forget') data = await publish.forget(accountId)
        else if (method === 'bindWithToken') data = await publish.bindWithToken(accountId, input as string)
        else if (method === 'deploy') {
          const deployInput = input as PublishDeployInput
          const needsSandbox = deployInput.files.some(file => 'storagePath' in file)
          if (needsSandbox) {
            const sandbox = this.storageFor(identity)
            if (!sandbox) return failure('storage_unavailable')
            data = await publish.deploy(accountId, deployInput, {
              readStorageFile: async storagePath => (await sandbox.readRawBytes(storagePath, PUBLISH_MAX_FILE_BYTES)).data,
            })
          } else {
            data = await publish.deploy(accountId, deployInput)
          }
        }
        else data = await publish.setVisibility(accountId, (input as { projectId: string }).projectId, (input as { isPublic: boolean }).isPublic)
        reply = { ok: true, data }
      }
    } catch (error) {
      // Typed failures keep their stable code; anything else is a plain host failure with no detail.
      return failure(error instanceof AppSdkStorageError || error instanceof AppSdkPublishError ? error.code : 'host_failed')
    }
    return await this.current(doc, frame, generation) ? reply : failure('capability_invalid')
  }

  /** Shared metered image dispatcher for both `polo.image.*` and `polo_image_*` session tools. */
  private createMeteredImageDispatcher(
    runtime: ActiveRuntime,
    current: () => Promise<boolean>,
  ): ImageGenerateDispatcher {
    const dispatchImage = this.options.dispatchBrowserImage
      ? (body: Record<string, unknown>, sig: AbortSignal) => this.options.dispatchBrowserImage!(runtime, body, sig, current)
      : (body: Record<string, unknown>, sig: AbortSignal) => this.options.coordinator.dispatchBrowserImage(runtime, body, sig, current)
    return async (itemInput, itemSignal) => {
      const runId = randomUUID(), requestId = randomUUID()
      const parsed = AppImageQuerySchema.safeParse({ ...itemInput, runId, requestId })
      if (!parsed.success) throw new AppSdkImageError('image_invalid_input', 'invalid image query')
      let startAccepted = false
      let finalStatus: 'completed' | 'failed' | 'cancelled' | 'unknown' = 'unknown'
      let resolved: { images: Array<{ b64Json: string; mimeType?: ImageMimeType }>; settlement: Settlement } | undefined
      let errorCode: PoloErrorCode = 'image_failed'
      let settlementAnnex: Settlement | undefined
      let upstreamMessage: string | undefined
      try {
        const started = await this.options.coordinator.dispatchBrowser(runtime, '/run/start', { runId }, itemSignal, current)
        if (started.errorCode) {
          finalStatus = itemSignal.aborted ? 'cancelled' : 'unknown'
          errorCode = started.errorCode
        } else if (itemSignal.aborted || !await current()) {
          startAccepted = true
          finalStatus = 'cancelled'
          errorCode = 'request_cancelled'
        } else {
          startAccepted = true
          const result = await dispatchImage(parsed.data, itemSignal)
          const data = result.data as {
            status?: string
            images?: Array<{ b64Json: string; mimeType?: ImageMimeType }>
            settlement?: Settlement
            upstreamMessage?: unknown
          } | undefined
          if (data && data.status === 'completed' && Array.isArray(data.images) && data.images.length > 0) {
            finalStatus = 'completed'
            resolved = { images: data.images, settlement: data.settlement ?? 'unknown' }
          } else {
            const code = result.errorCode ?? 'image_failed'
            finalStatus = code === 'request_cancelled' ? 'cancelled' : 'failed'
            errorCode = code
            // POO-247 BRC-04: keep the product error code and its (optional)
            // settlement annex from the coordinator answer.
            settlementAnnex = result.settlement
            // POO-252: bounded upstream detail; the stable code stays untouched.
            if (typeof data?.upstreamMessage === 'string' && data.upstreamMessage.trim()) {
              upstreamMessage = data.upstreamMessage
            }
          }
        }
      } catch {
        errorCode = itemSignal.aborted ? 'request_cancelled' : 'image_failed'
        finalStatus = itemSignal.aborted ? 'cancelled' : 'failed'
      } finally {
        const cleanup = await this.options.coordinator.cleanupBrowserRun(runtime, runId, finalStatus)
          .catch(() => ({ finished: false, settlement: undefined }))
        // POO-247 BRC-04/05: settle the annex (unknown > pending) without
        // overwriting the product error code — an unfinished or pending
        // cleanup annexes onto it instead of masking it as metering_unconfirmed.
        const cleanupAnnex: Settlement | undefined = !cleanup.finished
          ? 'unknown'
          : cleanup.settlement === 'pending' ? 'pending' : undefined
        if (!cleanup.finished) {
          if (resolved) resolved.settlement = 'unknown'
          else if (startAccepted) settlementAnnex = mergeSettlementAnnex(settlementAnnex, cleanupAnnex)
        } else if (resolved && (resolved.settlement === 'pending' || cleanup.settlement === 'pending')) {
          resolved.settlement = 'pending'
        } else if (!resolved && startAccepted) {
          settlementAnnex = mergeSettlementAnnex(settlementAnnex, cleanupAnnex)
        }
      }
      if (!resolved) throw new AppSdkImageError(errorCode, upstreamMessage ?? 'image generation failed', settlementAnnex)
      return { requestId, images: resolved.images, settlement: resolved.settlement }
    }
  }

  /**
   * POO-250: Metered image generation / batch dispatcher. Shares `doc.calls`
   * single-flight and `doc.used` callId registry with AI queries; generated
   * binaries are written straight to the App sandbox and never cross IPC.
   */
  private async invokeImage(
    doc: DocumentBinding,
    frame: WebFrameMain,
    generation: number,
    callId: string,
    kind: CapabilityInput,
    keys: string,
    input: unknown,
  ): Promise<Reply<unknown>> {
    if (keys !== 'action,callId,input') return failure('invalid_request')
    const invalid = kind === 'image' ? imageInputError(input) : imageBatchInputError(input)
    if (invalid) return failure(invalid)
    if (doc.cancelled.has(callId)) return failure('request_cancelled')
    if (doc.used.has(callId)) return failure('idempotency_conflict')
    if (doc.calls.size) return failure('request_in_progress')
    if (doc.used.size >= 256) return failure('run_registry_full')
    const sandbox = this.storageFor(doc.launch.runtime.identity)
    if (!sandbox) return failure('image_unavailable')
    const controller = new AbortController()
    const call = { controller, generation }
    doc.used.add(callId)
    doc.calls.set(callId, call)
    const runtime = doc.launch.runtime
    const abortRuntime = () => controller.abort()
    runtime.controller.signal.addEventListener('abort', abortRuntime, { once: true })
    const current = () => this.current(doc, frame, generation)
    const dispatchOne = this.createMeteredImageDispatcher(runtime, current)
    let reply: Reply<unknown>
    try {
      const data = kind === 'image'
        ? await this.imageService.generate(input as ImageGenerateWireInput, { storage: sandbox, dispatch: dispatchOne, signal: controller.signal })
        : await this.imageService.batch(input as ImageBatchWireInput, { storage: sandbox, dispatch: dispatchOne, signal: controller.signal })
      reply = { ok: true, data }
    } catch (error) {
      // POO-247 BRC-04: the stable code stays; a typed image failure may
      // carry its settlement annex (pending/unknown only).
      reply = failure(
        error instanceof AppSdkImageError || error instanceof AppSdkStorageError
          ? error.code
          : controller.signal.aborted ? 'request_cancelled' : 'image_failed',
        error instanceof AppSdkImageError && (error.settlement === 'pending' || error.settlement === 'unknown')
          ? error.settlement
          : undefined,
      )
    } finally {
      runtime.controller.signal.removeEventListener('abort', abortRuntime)
      if (doc.calls.get(callId) === call) doc.calls.delete(callId)
    }
    return await current() ? reply : failure('request_cancelled')
  }

  /** POO-242: Lists validated read-only Skills shipped under the App's `<bundleDir>/skills/` folder. */
  private async invokeSkillsList(
    doc: DocumentBinding,
    frame: WebFrameMain,
    generation: number,
  ): Promise<Reply<unknown>> {
    const bundleDir = this.options.bundleRoot?.(doc.launch.runtime.identity)
    const loaded = bundleDir ? await loadBundledAppSkills(bundleDir) : { summaries: [] }
    return await this.current(doc, frame, generation)
      ? { ok: true, data: { skills: loaded.summaries } }
      : failure('capability_invalid')
  }

  /** POO-242: Dispatches `session.*` actions against `AppSdkSessionManager` scoped to one document generation. */
  private async invokeSession(
    doc: DocumentBinding,
    frame: WebFrameMain,
    generation: number,
    action: string,
    keys: string,
    request: Record<string, unknown>,
  ): Promise<Reply<unknown>> {
    const manager = this.sessionManager
    if (!manager) return failure('session_unavailable')
    const docKey = `${doc.guest.id}:${generation}`
    const current = () => this.current(doc, frame, generation)
    const runtime = doc.launch.runtime
    try {
      let data: unknown
      if (action === 'session.create') {
        if (keys !== 'action,input' || !validSessionCreateInput(request.input)) return failure('invalid_request')
        const storageRootDir = this.options.storageRoot?.(runtime.identity)
        const storage = this.storageFor(runtime.identity)
        if (!storageRootDir || !storage) return failure('session_unavailable')
        const bundleDir = this.options.bundleRoot?.(runtime.identity)
        const created = await manager.create(
          {
            docKey,
            runtime,
            storage,
            storageRootDir,
            ...(bundleDir ? { bundleDir } : {}),
            dispatchImage: this.createMeteredImageDispatcher(runtime, current),
            publish: this.options.publish,
            current,
            emitEvent: envelope => {
              if (this.matches(doc, frame, generation)) {
                try { frame.send(SDK_SESSION_EVENT_CHANNEL, envelope) } catch { /* Frame gone. */ }
              }
            },
            emitToolCall: req => {
              if (this.matches(doc, frame, generation)) {
                try { frame.send(SDK_SESSION_TOOL_CALL_CHANNEL, req) } catch { /* Frame gone. */ }
              }
            },
          },
          request.input as SessionCreateInput,
        )
        if (!(await current())) {
          await manager.dispose(docKey, created.sessionId).catch(() => {})
          return failure('capability_invalid')
        }
        return { ok: true, data: created }
      } else if (action === 'session.prompt') {
        if (
          keys !== 'action,input,sessionId,turnId'
          || !validCallId(request.sessionId)
          || !validCallId(request.turnId)
          || !validSessionPromptInput(request.input)
        ) {
          return failure('invalid_request')
        }
        data = await manager.prompt(docKey, request.sessionId, request.turnId, request.input as SessionPromptInput, current)
      } else if (action === 'session.cancel') {
        if (keys !== 'action,sessionId,turnId' || !validCallId(request.sessionId) || !validCallId(request.turnId)) {
          return failure('invalid_request')
        }
        data = await manager.cancel(docKey, request.sessionId, request.turnId)
      } else if (action === 'session.getMessages') {
        if (keys !== 'action,sessionId' || !validCallId(request.sessionId)) return failure('invalid_request')
        data = manager.getMessages(docKey, request.sessionId)
      } else if (action === 'session.dispose') {
        if (keys !== 'action,sessionId' || !validCallId(request.sessionId)) return failure('invalid_request')
        data = await manager.dispose(docKey, request.sessionId)
      } else if (action === 'session.submitToolResult') {
        const hasSessionId = keys === 'action,callId,result,sessionId'
        if (
          (!hasSessionId && keys !== 'action,callId,result')
          || typeof request.callId !== 'string'
          || !request.callId
          || !validSessionToolCallResult(request.result)
          || (hasSessionId && !validCallId(request.sessionId))
        ) {
          return failure('invalid_request')
        }
        data = manager.submitToolResult(
          docKey,
          request.callId,
          request.result as SessionToolCallResult,
          hasSessionId ? (request.sessionId as string) : undefined,
        )
      } else {
        return failure('invalid_request')
      }
      return await current() ? { ok: true, data } : failure('capability_invalid')
    } catch (error) {
      const code: PoloErrorCode = error instanceof AppSdkSessionError
        || error instanceof AppSdkStorageError
        || error instanceof AppSdkImageError
        || error instanceof AppSdkPublishError
        ? error.code
        : 'host_failed'
      // POO-252: attribute non-typed session failures (the agent only sees the code).
      if (!(error instanceof AppSdkSessionError)) {
        console.error('[app-sdk-bridge] session op failed', error instanceof Error ? (error.stack ?? error.message) : String(error))
      }
      return failure(code)
    }
  }

  dispose(): void {
    for (const launch of [...this.launches.values()]) launch.dispose()
    this.pending.clear()
    this.storages.clear()
    void this.sessionManager?.disposeAll().catch(() => {})
  }
}
