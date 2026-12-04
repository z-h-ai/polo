import { contextBridge, ipcRenderer } from 'electron'
import {
  base64DecodedBytes, SDK_CHANNEL, SDK_SESSION_EVENT_CHANNEL, SDK_SESSION_TOOL_CALL_CHANNEL, SDK_STATUS_CHANNEL,
  STORAGE_BINARY_MAX_BYTES, validCallId, validImageBatchInput, validImageGenerateInput, validPublishDeployInput,
  validPublishToken, validPublishVisibilityInput, validQuery, validSessionCreateInput, validSessionPromptInput,
  validSessionToolCallResult, validStorageListingPath, validStoragePath, validStorageWriteBytesInput,
  validStorageWriteInput,
} from '../../../../packages/sdk/src/protocol'
import type {
  AppSdkHost, BundledSkillSummary, HostInfo, ImageBatchResult, ImageBatchWireInput, ImageGenerateWireInput, ImageResult,
  PoloResult, Reply, PublishBindResult, PublishDeployInput, PublishDeployResult, PublishStatus, PublishVisibilityResult,
  SessionCreateInput, SessionEventEnvelope, SessionMessage, SessionPromptInput, SessionToolCallRequest,
  SessionToolCallResult, SessionTurnResult, StorageInfo, StorageList, StorageRead, StorageReadBytes, StorageWriteResult,
} from '../../../../packages/sdk/src/protocol'
// Main supplies this one-use attach ticket only to the isolated preload argv.
// Electron omits preload/additionalArguments from getLastWebPreferences().
const attachNonce = process.argv.find(value => value.startsWith('--polo-app-sdk-attach='))?.slice('--polo-app-sdk-attach='.length)
const unavailable = (): Reply<never> => ({ ok: false, error: { code: 'host_unavailable' } })
const invalid = (): Reply<never> => ({ ok: false, error: { code: 'invalid_request' } })
const invoke = async <T>(request: unknown): Promise<Reply<T>> => {
  try { return await ipcRenderer.invoke(SDK_CHANNEL, request, attachNonce) as Reply<T> } catch { return unavailable() }
}
const host: AppSdkHost = {
  info: async () => {
    // Initial preload can precede did-attach/dom-ready. Bounded, read-only handshake.
    for (let attempt = 0; attempt < 40; attempt++) {
      const result = await invoke<HostInfo>({ action: 'info' })
      if (result.ok || result.error.code !== 'capability_invalid') return result
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    return unavailable()
  },
  start: (callId, input) => validCallId(callId) && validQuery(input)
    ? invoke<PoloResult>({ action: 'start', callId, input })
    : Promise.resolve(invalid()),
  cancel: callId => validCallId(callId) ? invoke({ action: 'cancel', callId }) : Promise.resolve(invalid()),
  onStatus: listener => {
    const handler = (_event: Electron.IpcRendererEvent, data: { callId: string; phase: string }) => {
      if (validCallId(data?.callId) && ['starting', 'running', 'settling', 'completed', 'cancelled', 'failed'].includes(data.phase)) listener({ callId: data.callId, phase: data.phase as Parameters<typeof listener>[0]['phase'] })
    }
    ipcRenderer.on(SDK_STATUS_CHANNEL, handler)
    return () => { ipcRenderer.removeListener(SDK_STATUS_CHANNEL, handler) }
  },
  // Storage and publish are validated with the SDK's own rules before they reach IPC;
  // Main re-validates everything and is the authority. Neither consumes a call ID.
  storage: Object.freeze({
    info: (): Promise<Reply<StorageInfo>> => invoke({ action: 'storage.info' }),
    list: (path: string): Promise<Reply<StorageList>> => validStorageListingPath(path) ? invoke({ action: 'storage.list', input: path }) : Promise.resolve(invalid()),
    read: (path: string): Promise<Reply<StorageRead>> => validStoragePath(path) ? invoke({ action: 'storage.read', input: path }) : Promise.resolve(invalid()),
    write: (path: string, content: string): Promise<Reply<StorageWriteResult>> => validStorageWriteInput({ path, content })
      ? invoke({ action: 'storage.write', input: { path, content } }) : Promise.resolve(invalid()),
    readBytes: (path: string): Promise<Reply<StorageReadBytes>> => validStoragePath(path)
      ? invoke({ action: 'storage.readBytes', input: path }) : Promise.resolve(invalid()),
    writeBytes: (path: string, base64: string, mimeType?: string): Promise<Reply<StorageWriteResult>> => {
      const payload = mimeType === undefined ? { path, base64 } : { path, base64, mimeType }
      if (!validStorageWriteBytesInput(payload)) return Promise.resolve(invalid())
      if ((base64DecodedBytes(base64) ?? 0) > STORAGE_BINARY_MAX_BYTES) return Promise.resolve({ ok: false, error: { code: 'storage_too_large' } })
      return invoke({ action: 'storage.writeBytes', input: payload })
    },
    remove: (path: string): Promise<Reply<{ path: string }>> => validStoragePath(path) ? invoke({ action: 'storage.remove', input: path }) : Promise.resolve(invalid()),
    reveal: (path: string): Promise<Reply<{ path: string }>> => validStoragePath(path) ? invoke({ action: 'storage.reveal', input: path }) : Promise.resolve(invalid()),
  }),
  publish: Object.freeze({
    status: (): Promise<Reply<PublishStatus>> => invoke({ action: 'publish.status' }),
    bind: (): Promise<Reply<PublishBindResult>> => invoke({ action: 'publish.bind' }),
    bindWithToken: (token: string): Promise<Reply<PublishBindResult>> => validPublishToken(token) ? invoke({ action: 'publish.bindWithToken', input: token }) : Promise.resolve(invalid()),
    deploy: (input: PublishDeployInput): Promise<Reply<PublishDeployResult>> => validPublishDeployInput(input) ? invoke({ action: 'publish.deploy', input }) : Promise.resolve(invalid()),
    setVisibility: (projectId: string, isPublic: boolean): Promise<Reply<PublishVisibilityResult>> => validPublishVisibilityInput({ projectId, isPublic })
      ? invoke({ action: 'publish.setVisibility', input: { projectId, isPublic } }) : Promise.resolve(invalid()),
    forget: (): Promise<Reply<{ bound: false }>> => invoke({ action: 'publish.forget' }),
  }),
  // Image generation consumes a call ID and shares single-flight with AI queries in Main.
  image: Object.freeze({
    generate: (callId: string, input: ImageGenerateWireInput): Promise<Reply<ImageResult>> => validCallId(callId) && validImageGenerateInput(input)
      ? invoke<ImageResult>({ action: 'image.generate', callId, input })
      : Promise.resolve(invalid()),
    batch: (callId: string, input: ImageBatchWireInput): Promise<Reply<ImageBatchResult>> => validCallId(callId) && validImageBatchInput(input)
      ? invoke<ImageBatchResult>({ action: 'image.batch', callId, input })
      : Promise.resolve(invalid()),
  }),
  // Sandboxed Agent session (POO-242): validated here and re-validated in Main.
  session: Object.freeze({
    create: (input: SessionCreateInput): Promise<Reply<{ sessionId: string; bundledSkills: BundledSkillSummary[] }>> =>
      validSessionCreateInput(input) ? invoke({ action: 'session.create', input }) : Promise.resolve(invalid()),
    prompt: (sessionId: string, turnId: string, input: SessionPromptInput): Promise<Reply<SessionTurnResult>> =>
      validCallId(sessionId) && validCallId(turnId) && validSessionPromptInput(input)
        ? invoke<SessionTurnResult>({ action: 'session.prompt', sessionId, turnId, input })
        : Promise.resolve(invalid()),
    cancel: (sessionId: string, turnId: string): Promise<Reply<{ accepted: boolean }>> =>
      validCallId(sessionId) && validCallId(turnId)
        ? invoke({ action: 'session.cancel', sessionId, turnId })
        : Promise.resolve(invalid()),
    getMessages: (sessionId: string): Promise<Reply<{ messages: SessionMessage[]; summary: string | null }>> =>
      validCallId(sessionId) ? invoke({ action: 'session.getMessages', sessionId }) : Promise.resolve(invalid()),
    dispose: (sessionId: string): Promise<Reply<{ disposed: boolean }>> =>
      validCallId(sessionId) ? invoke({ action: 'session.dispose', sessionId }) : Promise.resolve(invalid()),
    onEvent: (listener: (payload: SessionEventEnvelope) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: SessionEventEnvelope) => {
        if (validCallId(data?.sessionId) && validCallId(data?.turnId) && data?.event && typeof data.event.type === 'string') {
          listener(data)
        }
      }
      ipcRenderer.on(SDK_SESSION_EVENT_CHANNEL, handler)
      return () => { ipcRenderer.removeListener(SDK_SESSION_EVENT_CHANNEL, handler) }
    },
    onToolCall: (listener: (payload: SessionToolCallRequest) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: SessionToolCallRequest) => {
        if (validCallId(data?.sessionId) && validCallId(data?.turnId) && typeof data?.callId === 'string' && data.callId && typeof data?.name === 'string' && data.name) {
          listener(data)
        }
      }
      ipcRenderer.on(SDK_SESSION_TOOL_CALL_CHANNEL, handler)
      return () => { ipcRenderer.removeListener(SDK_SESSION_TOOL_CALL_CHANNEL, handler) }
    },
    submitToolResult: (callId: string, result: SessionToolCallResult, sessionId?: string): Promise<Reply<{ accepted: boolean }>> =>
      typeof callId === 'string' && callId.length > 0 && validSessionToolCallResult(result)
        && (sessionId === undefined || validCallId(sessionId))
        ? invoke({ action: 'session.submitToolResult', callId, result, ...(sessionId !== undefined ? { sessionId } : {}) })
        : Promise.resolve(invalid()),
  }),
  skills: Object.freeze({
    list: (): Promise<Reply<{ skills: BundledSkillSummary[] }>> => invoke({ action: 'skills.list' }),
  }),
}
if (process.isMainFrame) contextBridge.exposeInMainWorld('poloAppHost', Object.freeze(host))
