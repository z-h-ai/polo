/**
 * POO-242: Sandboxed Agent Session Manager (`AppSdkSessionManager`).
 *
 * Bridges `polo.session.*` calls from authorized static Apps to a sandboxed
 * `pi-agent-server` worker (`toolExecutionPolicy: 'app-sandbox'`).
 *
 * Invariants:
 * - Up to 8 live sessions per document (`session_limit_exceeded`).
 * - Single-flight per session: at most 1 in-flight turn (`session_busy`).
 * - Tool allowlist: only enabled host proxy tools (`polo_*`) and registered
 *   App custom JS tools are executable; unknown tool names fail with `invalid_tool_call`.
 * - Enforces `maxSteps` (`step_limit`; 0 = unlimited steps, POO-277),
 *   `turnTimeoutMs` (`time_limit`), `toolTimeoutMs` (`tool_timeout`), and
 *   `maxToolResultBytes` truncation.
 * - Messages & compaction summaries stay in host memory only; document unload,
 *   navigation, crash, scope change, or runtime abort disposes all sessions and
 *   kills child processes.
 */
import { Buffer } from 'node:buffer'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { parseProviderCorrelation } from '@polo-ai/shared/admin/provider-observation'
import { resolveBackendRuntimePaths } from '@polo-ai/shared/agent/backend/internal/runtime-resolver'
import { normalizeCustomTransportHref } from '@polo-ai/shared/agent/host-llm-contract'
import { isCallerLevelAllowed, parseThinkingPolicy, resolveEffectiveThinkingLevel, type ThinkingLevel } from '@polo-ai/shared/agent/thinking-levels'
// POO-437: deep import on purpose - the sessions barrel pulls SessionManager
// (and its whole shared-config surface) into every module graph that loads
// this file; the tracker module alone is what the timing records need.
import { startSdkTurnTiming, type TurnTimingExitKind } from '@polo-ai/server-core/sessions/turn-timing'
import { getAdminThinkingPolicy, getLlmConnection, type LlmConnection } from '@polo-ai/shared/config'
import {
  getCredentialManager,
  startInvocationCredentialProxy,
  type InvocationCredentialProxy,
} from '@polo-ai/shared/credentials'
import {
  SESSION_LIMITS_DEFAULTS,
  SESSION_MAX_STEPS_UNLIMITED,
  validSessionCreateInput,
  validSessionPromptInput,
  validSessionToolCallResult,
} from '../../../../packages/sdk/src/protocol'
import type {
  BundledSkillSummary,
  PoloErrorCode,
  PoloThinkingLevel,
  SessionCreateInput,
  SessionEvent,
  SessionEventEnvelope,
  SessionMessage,
  SessionPromptInput,
  SessionToolCallRequest,
  SessionToolCallResult,
  SessionToolDef,
  SessionTurnResult,
  Settlement,
} from '../../../../packages/sdk/src/protocol'
import { AppSdkImageService, type ImageGenerateDispatcher } from './app-sdk-image'
import { isAdminAuthError } from './local-app-runtime/admin-session-refresh'
import {
  executeHostProxyTool,
  selectHostProxyToolDefs,
  type HostProxyToolDefinition,
  type HostSessionToolsContext,
  type ImageCropAdapter,
  type PreviewCaptureAdapter,
} from './app-sdk-session-tools'
import { loadBundledAppSkills } from './app-sdk-skills'
import type { AppSdkStorage } from './app-sdk-storage'
import type { AppSdkPublishPort } from './app-sdk-bridge'
import type { ActiveRuntime, LocalAppRuntimeCoordinator } from './local-app-runtime/runtime-coordinator'

export const MAX_SESSIONS_PER_DOCUMENT = 8
const BUILTIN_SANDBOX_TOOL_NAMES = new Set(['read', 'write', 'edit', 'ls'])
const WORKER_READY_TIMEOUT_MS = 15_000
const WORKER_STOP_GRACE_MS = 1_500
const ABORT_END_GRACE_MS = 5_000
const IMAGE_HOST_TOOL_MIN_TIMEOUT_MS = 180_000

export class AppSdkSessionError extends Error {
  constructor(readonly code: PoloErrorCode, detail: string) {
    super(`${code}: ${detail}`)
    this.name = 'AppSdkSessionError'
  }
}

export type SessionBackendEvent =
  | { type: 'step'; index?: number; usage?: { inputTokens: number; outputTokens: number }; settlement?: Settlement }
  | { type: 'tool_call'; callId: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; callId: string; name: string; ok: boolean; summary?: string; truncated?: boolean }
  | { type: 'text'; text: string; delta?: boolean }
  | { type: 'compaction'; tokensBefore: number; tokensAfter: number; summary: string }
  | { type: 'error'; code?: PoloErrorCode; message: string }

export interface SessionBackendTurnCallbacks {
  onEvent(event: SessionBackendEvent): void
  /** Optional pre-step gate invoked before dispatching a model request; returns false when maxSteps is reached. */
  onBeforeStep?(): boolean
  onToolExecuteRequest(req: {
    requestId: string
    toolCallId?: string
    toolName: string
    args: Record<string, unknown>
  }): Promise<{ content: string; isError: boolean }>
}

export interface SessionRuntimeBackend {
  runTurn(
    input: {
      turnId: string
      text: string
      systemPrompt: string
      /** Maximum model steps for the turn; 0 (SESSION_MAX_STEPS_UNLIMITED) = unlimited steps. */
      maxSteps: number
      images?: Array<{ type: 'image'; data: string; mimeType: string }>
      signal: AbortSignal
      current: () => Promise<boolean>
    },
    callbacks: SessionBackendTurnCallbacks,
  ): Promise<{ text: string; settlement?: Settlement; errorCode?: PoloErrorCode; errorMessage?: string }>
  abort(turnId?: string): Promise<void>
  dispose(): Promise<void>
}

export interface SessionBackendCreateArgs {
  sessionId: string
  runtime: ActiveRuntime
  projectRootDir: string
  bundledSkillsDir: string | null
  enableFileSandboxTools?: boolean
  model?: string
  /** POO-435: the caller's explicit thinking level (allowed by the policy or absent). */
  thinkingLevel?: PoloThinkingLevel
  compactionInstructions?: string
  proxyTools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
}

export type SessionRuntimeBackendFactory = (args: SessionBackendCreateArgs) => Promise<SessionRuntimeBackend>

export interface SessionOwnerContext {
  docKey: string
  runtime: ActiveRuntime
  storage: AppSdkStorage
  storageRootDir: string
  bundleDir?: string
  dispatchImage?: ImageGenerateDispatcher
  publish?: AppSdkPublishPort
  current: () => Promise<boolean>
  emitEvent: (envelope: SessionEventEnvelope) => void
  emitToolCall: (request: SessionToolCallRequest) => void
}

interface PendingPageToolCall {
  docKey: string
  sessionId: string
  resolve: (result: SessionToolCallResult) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface ResolvedSessionLimits {
  maxSteps: number
  maxToolResultBytes: number
  toolTimeoutMs: number
  turnTimeoutMs: number
  maxCreditsMicros?: number
}

interface LiveSession {
  sessionId: string
  docKey: string
  owner: SessionOwnerContext
  projectDir: string
  projectRootDir: string
  systemPrompt: string
  bundledSkills: BundledSkillSummary[]
  hostToolsByName: Map<string, HostProxyToolDefinition>
  customToolsByName: Map<string, SessionToolDef>
  limits: ResolvedSessionLimits
  backend: SessionRuntimeBackend
  messages: SessionMessage[]
  summary: string | null
  disposed: boolean
  activeTurn?: {
    turnId: string
    controller: AbortController
    cancelled: boolean
  }
}

/**
 * POO-277: step count reported for a turn outcome. A finite maxSteps clamps the
 * reported count to the limit; maxSteps === 0 (unlimited) reports the actual
 * count so a `time_limit` under unlimited steps is not misreported as 0 steps.
 */
function reportedSteps(steps: number, maxSteps: number): number {
  return maxSteps !== SESSION_MAX_STEPS_UNLIMITED ? Math.min(steps, maxSteps) : steps
}

function truncateUtf8Bytes(text: string, maxBytes: number): { content: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return { content: text, truncated: false }
  const sliced = buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '')
  return { content: sliced, truncated: true }
}

function parseInlineImageDataUrls(images: readonly string[]): Array<{ type: 'image'; data: string; mimeType: string }> {
  const out: Array<{ type: 'image'; data: string; mimeType: string }> = []
  for (const url of images) {
    const match = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(url)
    if (!match) continue
    const mimeType = match[1] === 'image/jpg' ? 'image/jpeg' : match[1]!
    out.push({ type: 'image', data: match[2]!, mimeType })
  }
  return out
}

function mergeSettlement(current: Settlement, next?: Settlement): Settlement {
  if (!next) return current
  if (current === 'unknown' || next === 'unknown') return 'unknown'
  if (current === 'pending' || next === 'pending') return 'pending'
  if (next === 'confirmed') return 'confirmed'
  return current === 'confirmed' ? 'confirmed' : next
}

function summarizeToolContent(content: string): string {
  return content.length <= 240 ? content : `${content.slice(0, 237)}...`
}

/**
 * POO-437: the timing facts each sandboxed session's backend factory resolves
 * at spawn — the model id (only its family is ever recorded). The prompt path
 * reads them to stamp the `sdk` turn-timing records; entries are removed when
 * the session or its worker goes away, and the cap bounds a leaked session's
 * footprint. (The session's admission fact is NOT recorded here: an SDK turn
 * does not ride the assistant admission chain, so its records carry
 * `billing: 'none'` and the assistant protocol dimension does not apply.)
 */
const sdkSessionTimingFacts = new Map<string, { modelId: string }>()
const SDK_SESSION_TIMING_FACTS_CAP = 256

function rememberSdkSessionTimingFacts(sessionId: string, facts: { modelId: string }): void {
  if (sdkSessionTimingFacts.size >= SDK_SESSION_TIMING_FACTS_CAP && !sdkSessionTimingFacts.has(sessionId)) {
    const oldest = sdkSessionTimingFacts.keys().next().value
    if (oldest !== undefined) sdkSessionTimingFacts.delete(oldest)
  }
  sdkSessionTimingFacts.set(sessionId, facts)
}

function sessionConnectionFingerprint(connection: LlmConnection | null | undefined): string {
  if (!connection) return ''
  return JSON.stringify({
    slug: connection.slug,
    managedBy: connection.managedBy,
    providerType: connection.providerType,
    type: connection.type,
    piAuthProvider: connection.piAuthProvider,
    authType: connection.authType,
    baseUrl: connection.baseUrl,
    api: connection.customEndpoint?.api,
    supportsImages: connection.customEndpoint?.supportsImages,
    models: connection.models?.map(m => (typeof m === 'string' ? m : m.id)).sort(),
    defaultModel: connection.defaultModel,
    adminConfigVersion: connection.adminConfigVersion,
  })
}

/**
 * Resolves and creates `projectDir` strictly inside `storageRootDir`, verifying
 * via `lstat` that neither `storageRootDir` nor any intermediate segment of
 * `projectDir` is a symbolic link and that the final `realpath` stays inside
 * `realpath(storageRootDir)`.
 */
async function resolveSafeProjectRootDir(storageRootDir: string, projectDir: string): Promise<string> {
  let rootStats
  try {
    rootStats = await lstat(storageRootDir)
  } catch {
    throw new AppSdkSessionError('storage_path_invalid', 'storage root directory is unavailable')
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new AppSdkSessionError('storage_path_invalid', 'storage root must be a non-symlink directory')
  }
  const realStorageRoot = await realpath(storageRootDir)
  if (!projectDir) {
    return realStorageRoot
  }

  const segments = projectDir.split('/')
  let current = realStorageRoot
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.startsWith('.')) {
      throw new AppSdkSessionError('storage_path_invalid', 'invalid projectDir segment')
    }
    current = join(current, segment)
    let st
    try {
      st = await lstat(current)
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code === 'ENOENT') {
        await mkdir(current, { mode: 0o700 })
        st = await lstat(current)
      } else {
        throw new AppSdkSessionError('storage_path_invalid', 'failed to inspect projectDir segment')
      }
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new AppSdkSessionError('storage_path_invalid', 'projectDir traverses a symbolic link or non-directory')
    }
  }

  const realProjectRoot = await realpath(current)
  if (realProjectRoot !== realStorageRoot && !realProjectRoot.startsWith(realStorageRoot + sep)) {
    throw new AppSdkSessionError('storage_path_invalid', 'projectDir escapes storage root')
  }
  return realProjectRoot
}

export interface AppSdkSessionManagerOptions {
  backendFactory?: SessionRuntimeBackendFactory
  imageService?: AppSdkImageService
  cropImage?: ImageCropAdapter
  capturePreview?: PreviewCaptureAdapter
}

export class AppSdkSessionManager {
  private readonly sessions = new Map<string, LiveSession>()
  private readonly sessionsByDoc = new Map<string, Set<string>>()
  private readonly docEpoch = new Map<string, number>()
  private globalEpoch = 0
  private readonly pendingToolCalls = new Map<string, PendingPageToolCall>()
  private readonly imageService: AppSdkImageService
  private readonly backendFactory: SessionRuntimeBackendFactory | undefined
  private readonly cropImage: ImageCropAdapter | undefined
  private readonly capturePreview: PreviewCaptureAdapter | undefined

  constructor(options: AppSdkSessionManagerOptions = {}) {
    this.backendFactory = options.backendFactory
    this.imageService = options.imageService ?? new AppSdkImageService()
    this.cropImage = options.cropImage
    this.capturePreview = options.capturePreview
  }

  async create(
    owner: SessionOwnerContext,
    input: SessionCreateInput,
  ): Promise<{ sessionId: string; bundledSkills: BundledSkillSummary[] }> {
    if (!this.backendFactory) {
      throw new AppSdkSessionError('session_unavailable', 'session backend is not configured')
    }
    if (!validSessionCreateInput(input)) {
      throw new AppSdkSessionError('invalid_request', 'invalid session create input')
    }

    const enableFileSandboxTools = !input.hostTools || input.hostTools.includes('file_sandbox')
    const enabledHostDefs = selectHostProxyToolDefs(input.hostTools)
    const hostToolsByName = new Map(enabledHostDefs.map(def => [def.name, def]))
    const customToolsByName = new Map<string, SessionToolDef>()
    for (const tool of input.tools ?? []) {
      if (BUILTIN_SANDBOX_TOOL_NAMES.has(tool.name.toLowerCase()) || hostToolsByName.has(tool.name)) {
        throw new AppSdkSessionError('invalid_request', `custom tool name "${tool.name}" collides with a reserved tool`)
      }
      customToolsByName.set(tool.name, tool)
    }

    // Reserve the document's session slot SYNCHRONOUSLY before the first await
    // so concurrent creates cannot bypass MAX_SESSIONS_PER_DOCUMENT.
    let docSet = this.sessionsByDoc.get(owner.docKey)
    if (!docSet) {
      docSet = new Set()
      this.sessionsByDoc.set(owner.docKey, docSet)
    }
    if (docSet.size >= MAX_SESSIONS_PER_DOCUMENT) {
      throw new AppSdkSessionError('session_limit_exceeded', `max ${MAX_SESSIONS_PER_DOCUMENT} active sessions per document`)
    }
    const sessionId = randomUUID()
    docSet.add(sessionId)
    const startDocEpoch = this.docEpoch.get(owner.docKey) ?? 0
    const startGlobalEpoch = this.globalEpoch

    const releaseSlot = () => {
      const currentSet = this.sessionsByDoc.get(owner.docKey)
      currentSet?.delete(sessionId)
      if (currentSet && currentSet.size === 0) {
        this.sessionsByDoc.delete(owner.docKey)
      }
    }
    const isStaleSync = () =>
      (this.docEpoch.get(owner.docKey) ?? 0) !== startDocEpoch
      || this.globalEpoch !== startGlobalEpoch
      || owner.runtime.controller.signal.aborted
      || !this.sessionsByDoc.get(owner.docKey)?.has(sessionId)

    let backend: SessionRuntimeBackend | undefined
    try {
      const projectDir = input.projectDir ?? ''
      // Ensure sandbox root exists via AppSdkStorage and verify segment-by-segment non-symlink projectDir.
      await owner.storage.info()
      if (isStaleSync() || !(await owner.current())) {
        throw new AppSdkSessionError('capability_invalid', 'document or runtime is no longer current')
      }
      const projectRootDir = await resolveSafeProjectRootDir(owner.storageRootDir, projectDir)

      const useBundledSkills = input.useBundledSkills !== false
      const loadedSkills = useBundledSkills && owner.bundleDir
        ? await loadBundledAppSkills(owner.bundleDir)
        : { skillsDir: null, skills: [], summaries: [], discoveryPrompt: '', diagnostics: [] }

      if (isStaleSync() || !(await owner.current())) {
        throw new AppSdkSessionError('capability_invalid', 'document or runtime is no longer current')
      }

      const proxyTools = [
        ...enabledHostDefs.map(def => ({
          name: def.name,
          description: def.description,
          inputSchema: def.inputSchema,
        })),
        ...[...customToolsByName.values()].map(def => ({
          name: def.name,
          description: def.description,
          inputSchema: def.parameters,
        })),
      ]

      backend = await this.backendFactory({
        sessionId,
        runtime: owner.runtime,
        projectRootDir,
        bundledSkillsDir: loadedSkills.skillsDir,
        enableFileSandboxTools,
        ...(input.model ? { model: input.model } : {}),
        ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
        ...(input.compaction?.instructions ? { compactionInstructions: input.compaction.instructions } : {}),
        proxyTools,
      })

      // Re-check document/runtime liveness after async backend startup; never leak an orphan worker/proxy.
      if (isStaleSync() || !(await owner.current()) || isStaleSync()) {
        await backend.dispose().catch(() => {})
        backend = undefined
        throw new AppSdkSessionError('capability_invalid', 'document disposed during session creation')
      }

      const promptParts: string[] = []
      if (input.systemPrompt?.trim()) promptParts.push(input.systemPrompt.trim())
      if (loadedSkills.discoveryPrompt) promptParts.push(loadedSkills.discoveryPrompt)

      const limits: ResolvedSessionLimits = {
        maxSteps: input.limits?.maxSteps ?? SESSION_LIMITS_DEFAULTS.maxSteps,
        maxToolResultBytes: input.limits?.maxToolResultBytes ?? SESSION_LIMITS_DEFAULTS.maxToolResultBytes,
        toolTimeoutMs: input.limits?.toolTimeoutMs ?? SESSION_LIMITS_DEFAULTS.toolTimeoutMs,
        turnTimeoutMs: input.limits?.turnTimeoutMs ?? SESSION_LIMITS_DEFAULTS.turnTimeoutMs,
        ...(input.limits?.maxCreditsMicros !== undefined ? { maxCreditsMicros: input.limits.maxCreditsMicros } : {}),
      }

      const live: LiveSession = {
        sessionId,
        docKey: owner.docKey,
        owner,
        projectDir,
        projectRootDir,
        systemPrompt: promptParts.join('\n\n'),
        bundledSkills: loadedSkills.summaries,
        hostToolsByName,
        customToolsByName,
        limits,
        backend,
        messages: [],
        summary: null,
        disposed: false,
      }

      this.sessions.set(sessionId, live)
      return { sessionId, bundledSkills: loadedSkills.summaries }
    } catch (error) {
      if (backend) {
        await backend.dispose().catch(() => {})
      }
      releaseSlot()
      throw error
    }
  }

  private resolveOwnedSession(docKey: string, sessionId: string): LiveSession {
    const session = this.sessions.get(sessionId)
    if (!session || session.docKey !== docKey) {
      throw new AppSdkSessionError('session_not_found', 'session does not exist for this document')
    }
    if (session.disposed) {
      throw new AppSdkSessionError('session_disposed', 'session has been disposed')
    }
    return session
  }

  async prompt(
    docKey: string,
    sessionId: string,
    turnId: string,
    input: SessionPromptInput,
    current: () => Promise<boolean>,
  ): Promise<SessionTurnResult> {
    if (!validSessionPromptInput(input)) {
      throw new AppSdkSessionError('invalid_request', 'invalid session prompt input')
    }
    const session = this.resolveOwnedSession(docKey, sessionId)
    if (session.activeTurn) {
      throw new AppSdkSessionError('session_busy', 'a turn is already in progress on this session')
    }

    const turnController = new AbortController()
    const turnState = { turnId, controller: turnController, cancelled: false }
    session.activeTurn = turnState

    // POO-437: one timing record per SDK turn, emitted once in the `finally`
    // below with the exit kind each branch resolves to. The model fact comes
    // from the backend factory's spawn-time resolution; a session without
    // recorded facts (a custom test backend) records no model family. An SDK
    // turn does not ride the assistant admission chain (its per-step
    // app-request bridge is a different mechanism), so the record carries
    // `billing: 'none'` — the tracker no longer accepts an admission flag
    // here, and the assistant v2/legacy dimension does not apply to sdk
    // records.
    const timingFacts = sdkSessionTimingFacts.get(sessionId)
    const turnTiming = startSdkTurnTiming(sessionId, turnId, {
      modelId: timingFacts?.modelId,
    })
    let turnTimingExit: TurnTimingExitKind = 'error'

    const runtimeAbort = () => {
      turnState.cancelled = true
      turnController.abort()
      void session.backend.abort(turnId).catch(() => {})
    }
    session.owner.runtime.controller.signal.addEventListener('abort', runtimeAbort, { once: true })

    let steps = 0
    let toolCalls = 0
    let accumulatedText = ''
    let settlement: Settlement = 'no_charge'
    let limitFailure: { code: PoloErrorCode; reason: string } | undefined
    let backendError: { code: PoloErrorCode; reason: string } | undefined
    const emittedToolCallIds = new Set<string>()
    const emittedToolResultIds = new Set<string>()

    const emit = (event: SessionEvent) => {
      if (session.disposed) return
      try {
        session.owner.emitEvent({ sessionId, turnId, event })
      } catch {
        /* Frame may be gone. */
      }
    }

    const turnTimer = setTimeout(() => {
      if (!limitFailure && !turnController.signal.aborted) {
        limitFailure = { code: 'time_limit', reason: `Turn exceeded ${session.limits.turnTimeoutMs}ms time limit` }
        turnController.abort()
        void session.backend.abort(turnId).catch(() => {})
      }
    }, session.limits.turnTimeoutMs)

    session.messages.push({ role: 'user', content: input.text, at: Date.now() })

    const hostToolsCtx: HostSessionToolsContext = {
      accountId: session.owner.runtime.identity.accountId,
      projectDir: session.projectDir,
      projectRootDir: session.projectRootDir,
      storage: session.owner.storage,
      imageService: this.imageService,
      dispatchImage: session.owner.dispatchImage,
      publish: session.owner.publish,
      cropImage: this.cropImage,
      capturePreview: this.capturePreview,
    }

    try {
      turnTiming?.markChatStarting()
      const outcome = await session.backend.runTurn(
        {
          turnId,
          text: input.text,
          systemPrompt: session.systemPrompt,
          maxSteps: session.limits.maxSteps,
          ...(input.images ? { images: parseInlineImageDataUrls(input.images) } : {}),
          signal: turnController.signal,
          current,
        },
        {
          onBeforeStep: () => {
            if (limitFailure || session.disposed) return false
            // POO-277: maxSteps === 0 means unlimited steps — no pre-step gate.
            if (session.limits.maxSteps !== SESSION_MAX_STEPS_UNLIMITED && steps >= session.limits.maxSteps) {
              limitFailure = { code: 'step_limit', reason: `Exceeded maxSteps (${session.limits.maxSteps})` }
              turnController.abort()
              void session.backend.abort(turnId).catch(() => {})
              return false
            }
            return true
          },
          onEvent: event => {
            if (limitFailure || session.disposed) return
            if (event.type === 'step') {
              steps++
              if (event.settlement) settlement = mergeSettlement(settlement, event.settlement)
              // POO-277: maxSteps === 0 means unlimited steps — no per-event gate.
              if (session.limits.maxSteps !== SESSION_MAX_STEPS_UNLIMITED && steps > session.limits.maxSteps) {
                limitFailure = { code: 'step_limit', reason: `Exceeded maxSteps (${session.limits.maxSteps})` }
                turnController.abort()
                void session.backend.abort(turnId).catch(() => {})
                return
              }
              emit({
                type: 'step',
                index: steps,
                ...(event.usage ? { usage: event.usage } : {}),
                ...(event.settlement ? { settlement: event.settlement } : {}),
              })
              return
            }
            if (event.type === 'tool_call') {
              if (!emittedToolCallIds.has(event.callId)) {
                emittedToolCallIds.add(event.callId)
                toolCalls++
                emit(event)
              }
              return
            }
            if (event.type === 'tool_result') {
              if (!emittedToolResultIds.has(event.callId)) {
                emittedToolResultIds.add(event.callId)
                session.messages.push({
                  role: 'tool',
                  content: event.summary ?? '',
                  at: Date.now(),
                  toolName: event.name,
                  toolCallId: event.callId,
                })
                emit(event)
              }
              return
            }
            if (event.type === 'text') {
              if (event.delta) accumulatedText += event.text
              else accumulatedText = event.text
              // POO-437: this backend's event surface (step / tool_call /
              // tool_result / text / compaction / error) carries no
              // thinking-activity event — POO-436's `thinking_activity:start`
              // exists only on the desktop Pi send path, where it supplies the
              // earlier first-activity mark. Here the first user-visible text
              // stays the earliest observable activity, so SDK turns keep
              // first-activity == first-text via the tracker's own fold.
              turnTiming?.markFirstText()
              emit(event)
              return
            }
            if (event.type === 'compaction') {
              session.summary = event.summary
              session.messages.push({ role: 'summary', content: event.summary, at: Date.now() })
              emit(event)
              return
            }
            if (event.type === 'error') {
              backendError = { code: event.code ?? 'host_failed', reason: event.message }
            }
          },
          onToolExecuteRequest: async req => {
            const callId = req.toolCallId || req.requestId || randomUUID()
            if (!emittedToolCallIds.has(callId)) {
              emittedToolCallIds.add(callId)
              toolCalls++
              emit({ type: 'tool_call', callId, name: req.toolName, args: req.args })
            }

            let ok = false
            let rawContent = ''
            let truncated = false

            if (session.hostToolsByName.has(req.toolName)) {
              const isImageGen = req.toolName === 'polo_image_generate' || req.toolName === 'polo_image_batch'
              const effectiveTimeout = isImageGen
                ? Math.max(session.limits.toolTimeoutMs, IMAGE_HOST_TOOL_MIN_TIMEOUT_MS)
                : session.limits.toolTimeoutMs
              const toolResult = await this.runWithTimeout(
                signal => executeHostProxyTool(req.toolName, req.args, hostToolsCtx, signal),
                effectiveTimeout,
                turnController.signal,
              )
              ok = toolResult.ok
              rawContent = toolResult.content
            } else if (session.customToolsByName.has(req.toolName)) {
              const pageResult = await this.dispatchCustomPageTool(
                session,
                turnId,
                req.toolName,
                req.args,
                turnController.signal,
              )
              ok = pageResult.ok
              rawContent = pageResult.content
              truncated = Boolean(pageResult.truncated)
            } else {
              ok = false
              rawContent = JSON.stringify({ error: 'invalid_tool_call', message: `Tool "${req.toolName}" is not registered` })
            }

            const bounded = truncateUtf8Bytes(rawContent, session.limits.maxToolResultBytes)
            truncated = truncated || bounded.truncated

            if (!emittedToolResultIds.has(callId)) {
              emittedToolResultIds.add(callId)
              const summary = summarizeToolContent(bounded.content)
              session.messages.push({
                role: 'tool',
                content: summary,
                at: Date.now(),
                toolName: req.toolName,
                toolCallId: callId,
              })
              emit({
                type: 'tool_result',
                callId,
                name: req.toolName,
                ok,
                summary,
                ...(truncated ? { truncated: true } : {}),
              })
            }

            return { content: bounded.content, isError: !ok }
          },
        },
      )

      if (outcome.settlement) settlement = mergeSettlement(settlement, outcome.settlement)
      const finalText = outcome.text || accumulatedText

      if (limitFailure) {
        turnTimingExit = 'error'
        emit({
          type: 'failed',
          code: limitFailure.code,
          reason: limitFailure.reason,
          steps: reportedSteps(steps, session.limits.maxSteps),
          ...(finalText ? { partialText: finalText } : {}),
          // POO-247 BRC-04: the failed event carries the settlement only when
          // it is pending/unknown, aligned with SessionTurnResult.settlement.
          ...(settlement === 'pending' || settlement === 'unknown' ? { settlement } : {}),
        })
        return {
          status: 'failed',
          code: limitFailure.code,
          reason: limitFailure.reason,
          text: finalText,
          steps: reportedSteps(steps, session.limits.maxSteps),
          toolCalls,
          settlement,
        }
      }

      if (turnState.cancelled || turnController.signal.aborted || session.disposed) {
        turnTimingExit = 'aborted'
        emit({
          type: 'failed',
          code: 'request_cancelled',
          reason: 'request_cancelled',
          steps,
          ...(finalText ? { partialText: finalText } : {}),
        })
        return {
          status: 'cancelled',
          code: 'request_cancelled',
          reason: 'request_cancelled',
          text: finalText,
          steps,
          toolCalls,
          settlement,
        }
      }

      if (outcome.errorCode || backendError) {
        turnTimingExit = 'error'
        const code = outcome.errorCode ?? backendError!.code
        const reason = outcome.errorMessage ?? backendError?.reason ?? code
        emit({
          type: 'failed',
          code,
          reason,
          steps,
          ...(finalText ? { partialText: finalText } : {}),
        })
        return {
          status: 'failed',
          code,
          reason,
          text: finalText,
          steps,
          toolCalls,
          settlement,
        }
      }

      if (finalText) {
        session.messages.push({ role: 'assistant', content: finalText, at: Date.now() })
      }
      turnTimingExit = 'complete'
      emit({ type: 'done', text: finalText, steps, toolCalls, settlement })
      return {
        status: 'completed',
        text: finalText,
        steps,
        toolCalls,
        settlement,
      }
    } catch (error) {
      if (limitFailure) {
        turnTimingExit = 'error'
        emit({
          type: 'failed',
          code: limitFailure.code,
          reason: limitFailure.reason,
          steps: reportedSteps(steps, session.limits.maxSteps),
          ...(accumulatedText ? { partialText: accumulatedText } : {}),
          ...(settlement === 'pending' || settlement === 'unknown' ? { settlement } : {}),
        })
        return {
          status: 'failed',
          code: limitFailure.code,
          reason: limitFailure.reason,
          text: accumulatedText,
          steps: reportedSteps(steps, session.limits.maxSteps),
          toolCalls,
          settlement,
        }
      }
      if (turnState.cancelled || turnController.signal.aborted || session.disposed) {
        turnTimingExit = 'aborted'
        return {
          status: 'cancelled',
          code: 'request_cancelled',
          reason: 'request_cancelled',
          text: accumulatedText,
          steps,
          toolCalls,
          settlement,
        }
      }
      const code = error instanceof AppSdkSessionError ? error.code : 'host_failed'
      const reason = error instanceof Error ? error.message : 'Session turn failed'
      // POO-252: structured failure log so ops can attribute host_failed turns
      // (the app UI only surfaces the stable code).
      console.warn('[app-sdk-session] turn failed', JSON.stringify({ code, reason, steps }))
      emit({
        type: 'failed',
        code,
        reason,
        steps,
        ...(accumulatedText ? { partialText: accumulatedText } : {}),
        // POO-247 BRC-04: the failed event carries the settlement only when
        // it is pending/unknown, aligned with SessionTurnResult.settlement.
        ...(settlement === 'pending' || settlement === 'unknown' ? { settlement } : {}),
      })
      return {
        status: 'failed',
        code,
        reason,
        text: accumulatedText,
        steps,
        toolCalls,
        settlement,
      }
    } finally {
      // POO-437: the turn's ONE timing record — whatever exit the branches
      // resolved to (dedupe lives in the tracker too).
      turnTiming?.recordExit(turnTimingExit, { steps })
      clearTimeout(turnTimer)
      session.owner.runtime.controller.signal.removeEventListener('abort', runtimeAbort)
      this.rejectPendingToolCallsForSession(sessionId, 'Turn finished')
      if (session.activeTurn === turnState) session.activeTurn = undefined
    }
  }

  private async runWithTimeout(
    fn: (signal: AbortSignal) => Promise<{ ok: boolean; content: string }>,
    timeoutMs: number,
    parentSignal: AbortSignal,
  ): Promise<{ ok: boolean; content: string }> {
    if (parentSignal.aborted) {
      return { ok: false, content: JSON.stringify({ error: 'request_cancelled', message: 'Tool cancelled' }) }
    }
    const controller = new AbortController()
    let timedOut = false
    let cancelled = false

    let resolveAbort!: (res: { ok: boolean; content: string }) => void
    const abortPromise = new Promise<{ ok: boolean; content: string }>(resolve => {
      resolveAbort = resolve
    })
    const onParentAbort = () => {
      cancelled = true
      controller.abort()
      resolveAbort({ ok: false, content: JSON.stringify({ error: 'request_cancelled', message: 'Tool cancelled' }) })
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true })

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<{ ok: boolean; content: string }>(resolve => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        resolve({ ok: false, content: JSON.stringify({ error: 'tool_timeout', message: `Tool timed out after ${timeoutMs}ms` }) })
      }, timeoutMs)
    })

    const fnPromise = Promise.resolve().then(() => fn(controller.signal))
    fnPromise.catch(() => {})

    try {
      const result = await Promise.race([fnPromise, timeoutPromise, abortPromise])
      if (cancelled || parentSignal.aborted) {
        return { ok: false, content: JSON.stringify({ error: 'request_cancelled', message: 'Tool cancelled' }) }
      }
      if (timedOut) {
        return { ok: false, content: JSON.stringify({ error: 'tool_timeout', message: `Tool timed out after ${timeoutMs}ms` }) }
      }
      return result
    } catch (error) {
      if (cancelled || parentSignal.aborted) {
        return { ok: false, content: JSON.stringify({ error: 'request_cancelled', message: 'Tool cancelled' }) }
      }
      if (timedOut) {
        return { ok: false, content: JSON.stringify({ error: 'tool_timeout', message: `Tool timed out after ${timeoutMs}ms` }) }
      }
      return { ok: false, content: JSON.stringify({ error: 'host_failed', message: error instanceof Error ? error.message : 'Tool error' }) }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      parentSignal.removeEventListener('abort', onParentAbort)
    }
  }

  private async dispatchCustomPageTool(
    session: LiveSession,
    turnId: string,
    toolName: string,
    args: Record<string, unknown>,
    turnSignal: AbortSignal,
  ): Promise<SessionToolCallResult> {
    if (turnSignal.aborted || session.disposed) {
      return { ok: false, content: 'request_cancelled' }
    }
    // Generate an independent opaque UUID for the page-side RPC channel so the
    // page cannot forge or predict callIds across sessions/documents.
    const rpcCallId = randomUUID()
    return new Promise<SessionToolCallResult>(resolve => {
      const onAbort = () => {
        const entry = this.pendingToolCalls.get(rpcCallId)
        if (!entry) return
        clearTimeout(entry.timer)
        this.pendingToolCalls.delete(rpcCallId)
        resolve({ ok: false, content: 'request_cancelled' })
      }
      turnSignal.addEventListener('abort', onAbort, { once: true })

      const timer = setTimeout(() => {
        turnSignal.removeEventListener('abort', onAbort)
        this.pendingToolCalls.delete(rpcCallId)
        resolve({ ok: false, content: 'tool_timeout' })
      }, session.limits.toolTimeoutMs)

      this.pendingToolCalls.set(rpcCallId, {
        docKey: session.docKey,
        sessionId: session.sessionId,
        timer,
        resolve: result => {
          clearTimeout(timer)
          turnSignal.removeEventListener('abort', onAbort)
          resolve(result)
        },
        reject: () => {
          clearTimeout(timer)
          turnSignal.removeEventListener('abort', onAbort)
          resolve({ ok: false, content: 'request_cancelled' })
        },
      })

      try {
        session.owner.emitToolCall({
          sessionId: session.sessionId,
          turnId,
          callId: rpcCallId,
          name: toolName,
          args,
          timeoutMs: session.limits.toolTimeoutMs,
        })
      } catch {
        clearTimeout(timer)
        turnSignal.removeEventListener('abort', onAbort)
        this.pendingToolCalls.delete(rpcCallId)
        resolve({ ok: false, content: 'host_unavailable' })
      }
    })
  }

  submitToolResult(
    docKey: string,
    callId: string,
    result: SessionToolCallResult,
    sessionId?: string,
  ): { accepted: boolean } {
    if (!validSessionToolCallResult(result)) {
      throw new AppSdkSessionError('invalid_request', 'invalid tool call result')
    }
    const pending = this.pendingToolCalls.get(callId)
    if (!pending || pending.docKey !== docKey) {
      return { accepted: false }
    }
    if (sessionId !== undefined && pending.sessionId !== sessionId) {
      return { accepted: false }
    }
    const liveSession = this.sessions.get(pending.sessionId)
    if (!liveSession || liveSession.docKey !== docKey || liveSession.disposed) {
      this.pendingToolCalls.delete(callId)
      clearTimeout(pending.timer)
      pending.reject(new Error('Session unavailable'))
      return { accepted: false }
    }
    // Single-use consumption: remove before resolving so replays are rejected.
    this.pendingToolCalls.delete(callId)
    pending.resolve(result)
    return { accepted: true }
  }

  async cancel(docKey: string, sessionId: string, turnId: string): Promise<{ accepted: boolean }> {
    const session = this.resolveOwnedSession(docKey, sessionId)
    const active = session.activeTurn
    if (!active || active.turnId !== turnId) {
      return { accepted: false }
    }
    active.cancelled = true
    active.controller.abort()
    await session.backend.abort(turnId).catch(() => {})
    return { accepted: true }
  }

  getMessages(docKey: string, sessionId: string): { messages: SessionMessage[]; summary: string | null } {
    const session = this.resolveOwnedSession(docKey, sessionId)
    return {
      messages: session.messages.map(m => ({ ...m })),
      summary: session.summary,
    }
  }

  async dispose(docKey: string, sessionId: string): Promise<{ disposed: boolean }> {
    const session = this.sessions.get(sessionId)
    if (!session || session.docKey !== docKey) {
      return { disposed: false }
    }
    await this.disposeLiveSession(session)
    return { disposed: true }
  }

  async disposeDocumentSessions(docKey: string): Promise<void> {
    // Bump document epoch synchronously so any in-flight `create()` observes invalidation
    // and immediately disposes its backend instead of leaking an orphan worker.
    this.docEpoch.set(docKey, (this.docEpoch.get(docKey) ?? 0) + 1)
    const ids = this.sessionsByDoc.get(docKey)
    if (!ids || ids.size === 0) return
    const snapshot = [...ids]
    this.sessionsByDoc.delete(docKey)
    await Promise.allSettled(
      snapshot.map(async id => {
        const session = this.sessions.get(id)
        if (session) await this.disposeLiveSession(session)
      }),
    )
  }

  async disposeAll(): Promise<void> {
    this.globalEpoch++
    const all = [...this.sessions.values()]
    this.sessions.clear()
    this.sessionsByDoc.clear()
    await Promise.allSettled(all.map(session => this.disposeLiveSession(session)))
  }

  private rejectPendingToolCallsForSession(sessionId: string, reason: string): void {
    for (const [callId, entry] of this.pendingToolCalls) {
      if (entry.sessionId !== sessionId) continue
      this.pendingToolCalls.delete(callId)
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
    }
  }

  private async disposeLiveSession(session: LiveSession): Promise<void> {
    if (session.disposed) return
    session.disposed = true
    this.sessions.delete(session.sessionId)
    this.sessionsByDoc.get(session.docKey)?.delete(session.sessionId)
    if (session.activeTurn) {
      session.activeTurn.cancelled = true
      session.activeTurn.controller.abort()
    }
    this.rejectPendingToolCallsForSession(session.sessionId, 'Session disposed')
    session.messages.length = 0
    session.summary = null
    await session.backend.dispose().catch(() => {})
  }
}

// ============================================================
// Production Sandboxed Pi Agent Server Backend Factory
// ============================================================

export interface PiSandboxBackendFactoryOptions {
  coordinator: LocalAppRuntimeCoordinator
  hostRuntime?: {
    appRootPath: string
    resourcesPath: string
    isPackaged: boolean
  }
  serverPath?: string
  nodeRuntimePath?: string
  /** Optional connection config lookup override (defaults to `@polo-ai/shared/config` `getLlmConnection`). */
  resolveConnectionConfig?: (slug: string) => LlmConnection | null | undefined
  /** Optional credential lookup override (defaults to `getCredentialManager().getLlmApiKey`). */
  resolveApiKey?: (slug: string) => Promise<string | null>
}

/**
 * Creates a production `SessionRuntimeBackendFactory` that spawns `pi-agent-server`
 * in `toolExecutionPolicy: 'app-sandbox'` mode, routes all model HTTP traffic through
 * `InvocationCredentialProxy`, and bills every model step via the coordinator's
 * managed `startAppRun` / `admitAppRequest` / `recordAppUsage` / `finishAppRun` flow.
 */
export function createPiSandboxBackendFactory(
  options: PiSandboxBackendFactoryOptions,
): SessionRuntimeBackendFactory {
  const resolveConnection = options.resolveConnectionConfig ?? getLlmConnection
  const resolveApiKey = options.resolveApiKey ?? ((slug: string) => getCredentialManager().getLlmApiKey(slug))

  return async args => {
    let resolvedConn: { connectionSlug: string; model?: string } | null
    try {
      resolvedConn = await options.coordinator.resolveSessionConnection(args.runtime)
    } catch (error) {
      // POO-242: a residual Admin 401 must surface as the stable
      // `host_auth_failed` code (like admitStep's residual-401 mapping), not
      // as a generic worker-start failure — the App can then prompt for
      // re-login instead of silently degrading to its legacy flow. No retry
      // happens on this spawn path: the Admin client inside
      // `syncAdminConnections` already retries once on 401 via its token
      // store; a residual 401 ends the Admin session
      // (`endAdminSession('sync_failed')`), so `host_auth_failed` is the
      // truthful code for the App.
      if (isAdminAuthError(error)) {
        throw new AppSdkSessionError('host_auth_failed', 'LLM connection resolution was rejected by Polo Admin')
      }
      throw error
    }
    if (!resolvedConn) {
      throw new AppSdkSessionError('host_configuration_unavailable', 'no LLM connection available for this ProductSpace')
    }
    const conn = resolveConnection(resolvedConn.connectionSlug)
    const canonicalHref = conn?.baseUrl ? normalizeCustomTransportHref(conn.baseUrl) : null
    if (!conn || !canonicalHref) {
      throw new AppSdkSessionError('host_configuration_unavailable', 'LLM connection transport is unavailable')
    }

    const openModels = (conn.models ?? []).map(m => (typeof m === 'string' ? m : m.id))
    const selectedModel = args.model ?? resolvedConn.model ?? conn.defaultModel ?? openModels[0]
    if (!selectedModel) {
      throw new AppSdkSessionError('host_configuration_unavailable', 'no model configured for session')
    }
    if (openModels.length > 0 && !openModels.includes(selectedModel)) {
      throw new AppSdkSessionError(
        args.model ? 'model_not_allowed' : 'host_configuration_unavailable',
        `model "${selectedModel}" is not on the space open model list`,
      )
    }

    // POO-435: an explicitly requested thinking level must be allowed by the
    // backend policy — creation FAILS with a stable code instead of silently
    // downgrading. Without a caller level the effective level follows the
    // policy (per-model → policy default), else the built-in default ('max'):
    // the App no longer hard-codes "no thinking". The stored policy is
    // re-parsed leniently so a corrupt value counts as "no policy".
    const storedPolicy = parseThinkingPolicy(getAdminThinkingPolicy())
    if (args.thinkingLevel !== undefined && storedPolicy && !isCallerLevelAllowed(storedPolicy, args.thinkingLevel)) {
      throw new AppSdkSessionError(
        'thinking_level_not_allowed',
        `thinking level "${args.thinkingLevel}" is not allowed by the backend thinking policy`,
      )
    }
    const effectiveThinkingLevel: ThinkingLevel = resolveEffectiveThinkingLevel({
      modelId: selectedModel,
      callerLevel: args.thinkingLevel,
      policy: storedPolicy,
    })

    const apiKey = await resolveApiKey(conn.slug)
    if (!apiKey) {
      throw new AppSdkSessionError('host_auth_failed', 'missing LLM API credential')
    }

    const runtimePaths = options.hostRuntime ? resolveBackendRuntimePaths(options.hostRuntime) : null
    const serverPath = options.serverPath ?? runtimePaths?.piServerPath
    const nodeRuntimePath = options.nodeRuntimePath ?? runtimePaths?.nodeRuntimePath ?? process.execPath
    if (!serverPath) {
      throw new AppSdkSessionError('session_unavailable', 'pi-agent-server executable path is unavailable')
    }

    const billing = options.coordinator.createSessionBillingBridge(args.runtime)
    // POO-437: hand the timing facts to the prompt path (see the map above).
    rememberSdkSessionTimingFacts(args.sessionId, { modelId: selectedModel })
    const transportBaseUrl = canonicalHref.replace(/\/+$/, '')
    const customApi = conn.providerType === 'anthropic' ? 'anthropic-messages' : 'openai-completions'
    const initialConnectionFingerprint = sessionConnectionFingerprint(conn)
    const credentialHeaders = conn.providerType === 'anthropic'
      ? [
          { name: 'authorization', format: 'bearer' as const },
          { name: 'x-api-key', format: 'raw' as const },
        ]
      : [{ name: 'authorization', format: 'bearer' as const }]

    let activeRunId: string | null = null
    let activeTurnSignal: AbortSignal | null = null
    let activeTurnCurrent: (() => Promise<boolean>) | null = null
    let activeTurnSettlement: Settlement = 'no_charge'
    let activeStepErrorCode: PoloErrorCode | undefined
    let activeTurnMaxSteps: number = SESSION_LIMITS_DEFAULTS.maxSteps
    let activeTurnDispatchedSteps = 0
    let activeTurnCompletedSteps = 0
    let activeTurnBeforeStep: (() => boolean) | null = null
    const pendingStepCompletions = new Set<Promise<void>>()
    let disposed = false

    const assertConnectionCurrent = () => {
      if (sessionConnectionFingerprint(resolveConnection(conn.slug)) !== initialConnectionFingerprint) {
        activeStepErrorCode = 'host_configuration_unavailable'
        throw new Error('Session LLM connection configuration changed')
      }
    }

    const proxy: InvocationCredentialProxy = await startInvocationCredentialProxy(
      {
        upstreamBaseUrl: transportBaseUrl,
        credential: apiKey,
        credentialHeaders,
      },
      {
        assertExecutionCurrent: () => {
          if (disposed || args.runtime.controller.signal.aborted || activeTurnSignal?.aborted) {
            throw new Error('Session execution ended')
          }
          assertConnectionCurrent()
          // POO-277: maxSteps === 0 means unlimited steps — no admission-side step gate.
          if (!billing.hasAdmission && activeTurnMaxSteps !== SESSION_MAX_STEPS_UNLIMITED && activeTurnCompletedSteps >= activeTurnMaxSteps) {
            activeStepErrorCode = 'step_limit'
            activeTurnBeforeStep?.()
            throw new Error('Session turn exceeded maxSteps')
          }
        },
        ...(billing.hasAdmission && openModels.length > 0 && customApi === 'openai-completions'
          ? { managedPolicy: { allowedModels: openModels } }
          : {}),
        billing: billing.hasAdmission
          ? {
              beforeSend: async (facts, context) => {
                if (!activeRunId || disposed) throw new Error('No active billed turn for session')
                assertConnectionCurrent()
                if (activeTurnCurrent && !(await activeTurnCurrent())) {
                  throw new Error('Session document is no longer current')
                }
                // Enforce maxSteps strictly BEFORE admitting or sending the (maxSteps + 1)-th request.
                // POO-277: maxSteps === 0 means unlimited steps — skip the pre-admission gate.
                if (activeTurnMaxSteps !== SESSION_MAX_STEPS_UNLIMITED && (activeTurnDispatchedSteps >= activeTurnMaxSteps || activeTurnCompletedSteps >= activeTurnMaxSteps)) {
                  activeStepErrorCode = 'step_limit'
                  activeTurnBeforeStep?.()
                  throw new Error(`Session turn exceeded maxSteps (${activeTurnMaxSteps})`)
                }
                const stepRequestId = randomUUID()
                const runIdForStep = activeRunId
                const admitted = await billing.admitStep(
                  runIdForStep,
                  stepRequestId,
                  {
                    ...facts,
                    transportBaseUrl,
                  },
                  context?.signal ?? activeTurnSignal ?? new AbortController().signal,
                )
                if (admitted.errorCode) {
                  activeStepErrorCode = admitted.errorCode
                  throw Object.assign(
                    new Error(`Session step admission denied: ${admitted.errorCode}`),
                    { errorCode: admitted.errorCode },
                  )
                }
                const correlation = parseProviderCorrelation(admitted.providerCorrelation)
                if (!correlation) {
                  billing.releaseStep(runIdForStep, stepRequestId)
                  activeStepErrorCode = 'metering_unconfirmed'
                  throw new Error('Invalid managed admission correlation')
                }
                activeTurnDispatchedSteps++
                return {
                  providerCorrelation: correlation,
                  assertCurrent: () => {
                    if (disposed || args.runtime.controller.signal.aborted) {
                      throw new Error('Session execution ended')
                    }
                    assertConnectionCurrent()
                  },
                  // POO-409 W6: the App session path records and releases the
                  // step atomically at stage time (the old combined complete
                  // semantics); its settlement already rode that round trip, so
                  // the post-response settle step is a no-op here.
                  stage: async result => {
                    const completion = (async () => {
                      try {
                        const stepSettlement = await billing.recordStepUsage(runIdForStep, stepRequestId, result)
                        activeTurnSettlement = mergeSettlement(activeTurnSettlement, stepSettlement)
                      } finally {
                        billing.releaseStep(runIdForStep, stepRequestId)
                      }
                    })()
                    pendingStepCompletions.add(completion)
                    void completion.finally(() => pendingStepCompletions.delete(completion))
                    await completion
                  },
                  settle: async () => {},
                }
              },
            }
          : undefined,
      },
    )

    const ephemeralSessionDir = await mkdtemp(join(tmpdir(), 'polo-app-pi-sess-'))
    const proxyBaseUrl = customApi === 'openai-completions' ? `${proxy.url}/v1` : proxy.url

    let child: ChildProcess | null = null
    let readyResolved = false
    let readyResolve!: () => void
    let readyReject!: (error: Error) => void
    const readyPromise = new Promise<void>((resolve, reject) => {
      readyResolve = resolve
      readyReject = reject
    })

    let turnHandler: {
      turnId: string
      callbacks: SessionBackendTurnCallbacks
      finish: (outcome: { text: string; errorCode?: PoloErrorCode; errorMessage?: string }) => void
      lastText: string
    } | null = null

    const sendJsonl = (payload: unknown) => {
      if (!child || !child.stdin || child.killed) return
      try {
        child.stdin.write(JSON.stringify(payload) + '\n')
      } catch {
        /* Worker exited. */
      }
    }

    try {
      child = spawn(nodeRuntimePath, [serverPath], {
        cwd: args.projectRootDir,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: ephemeralSessionDir, // real-config-exempt: HOME 指向临时会话目录，子进程 homedir() 随之隔离，解析不到真实 ~/.polo-ai
          TMPDIR: ephemeralSessionDir,
          TMP: ephemeralSessionDir,
          TEMP: ephemeralSessionDir,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      const rl = createInterface({ input: child.stdout! })
      rl.on('line', line => {
        if (!line.trim()) return
        let msg: Record<string, unknown>
        try { msg = JSON.parse(line) as Record<string, unknown> } catch { return }

        if (msg.type === 'ready' && !readyResolved) {
          readyResolved = true
          readyResolve()
          return
        }

        const active = turnHandler
        if (!active) return

        if (msg.type === 'tool_execute_request') {
          const requestId = String(msg.requestId ?? '')
          const toolCallId = typeof msg.toolCallId === 'string' && msg.toolCallId ? msg.toolCallId : undefined
          const toolName = String(msg.toolName ?? '')
          const toolArgs = (msg.args && typeof msg.args === 'object' ? msg.args : {}) as Record<string, unknown>
          void active.callbacks.onToolExecuteRequest({
            requestId,
            ...(toolCallId ? { toolCallId } : {}),
            toolName,
            args: toolArgs,
          })
            .then(result => {
              sendJsonl({ type: 'tool_execute_response', requestId, result })
            })
            .catch(error => {
              sendJsonl({
                type: 'tool_execute_response',
                requestId,
                result: { content: error instanceof Error ? error.message : 'Tool execution error', isError: true },
              })
            })
          return
        }

        if (msg.type === 'error') {
          const message = String(msg.message ?? 'Session worker error')
          const code: PoloErrorCode = activeStepErrorCode ?? 'host_failed'
          active.callbacks.onEvent({ type: 'error', code, message })
          return
        }

        if (msg.type === 'event' && msg.event && typeof msg.event === 'object') {
          const ev = msg.event as Record<string, unknown>
          if (ev.type === 'message_update') {
            const ae = ev.assistantMessageEvent as { type?: string; delta?: string } | undefined
            if (ae?.type === 'text_delta' && typeof ae.delta === 'string' && ae.delta.length > 0) {
              active.lastText += ae.delta
              active.callbacks.onEvent({ type: 'text', text: ae.delta, delta: true })
            }
          } else if (ev.type === 'message_end') {
            const message = ev.message as {
              role?: string
              content?: string | Array<{ type: string; text?: string }>
              usage?: { input?: number; output?: number; inputTokens?: number; outputTokens?: number }
              stopReason?: string
              errorMessage?: string
            } | undefined
            if (message?.role === 'assistant') {
              if (message.stopReason === 'error') {
                if (message.errorMessage) {
                  active.callbacks.onEvent({
                    type: 'error',
                    code: activeStepErrorCode ?? 'host_failed',
                    message: message.errorMessage,
                  })
                }
                if (activeStepErrorCode) return
              }
              const fullText = typeof message.content === 'string'
                ? message.content
                : Array.isArray(message.content)
                  ? message.content.filter(c => c.type === 'text' && typeof c.text === 'string').map(c => c.text!).join('')
                  : ''
              if (fullText) active.lastText = fullText
              const inputTokens = message.usage?.inputTokens ?? message.usage?.input ?? 0
              const outputTokens = message.usage?.outputTokens ?? message.usage?.output ?? 0
              activeTurnCompletedSteps++
              active.callbacks.onEvent({
                type: 'step',
                usage: { inputTokens, outputTokens },
                settlement: activeTurnSettlement,
              })
            }
          } else if (ev.type === 'tool_execution_start') {
            active.callbacks.onEvent({
              type: 'tool_call',
              callId: String(ev.toolCallId ?? randomUUID()),
              name: String(ev.toolName ?? 'unknown'),
              args: (ev.args && typeof ev.args === 'object' ? ev.args : {}) as Record<string, unknown>,
            })
          } else if (ev.type === 'tool_execution_end') {
            const res = ev.result as { content?: Array<{ type?: string; text?: string }> } | undefined
            const text = (res?.content ?? []).map(c => c.text ?? '').join('')
            active.callbacks.onEvent({
              type: 'tool_result',
              callId: String(ev.toolCallId ?? ''),
              name: String(ev.toolName ?? 'unknown'),
              ok: ev.isError !== true,
              summary: summarizeToolContent(text),
            })
          } else if (ev.type === 'compaction_end' || ev.type === 'auto_compaction_end') {
            const res = ev.result as { summary?: string; tokensBefore?: number } | undefined
            if (res?.summary) {
              active.callbacks.onEvent({
                type: 'compaction',
                tokensBefore: typeof res.tokensBefore === 'number' ? res.tokensBefore : 0,
                tokensAfter: Math.ceil(res.summary.length / 4),
                summary: res.summary,
              })
            }
          } else if (ev.type === 'agent_end') {
            const currentTurn = turnHandler
            turnHandler = null
            currentTurn?.finish({
              text: currentTurn.lastText,
              ...(activeStepErrorCode ? { errorCode: activeStepErrorCode } : {}),
            })
          }
        }
      })

      child.once('exit', () => {
        if (!readyResolved) {
          readyResolved = true
          readyReject(new Error('pi-agent-server exited before ready'))
        }
        const active = turnHandler
        turnHandler = null
        active?.finish({
          text: active.lastText,
          errorCode: activeStepErrorCode ?? 'session_unavailable',
          errorMessage: 'Session worker exited unexpectedly',
        })
      })

      sendJsonl({
        type: 'init',
        apiKey: proxy.capability,
        model: selectedModel,
        cwd: args.projectRootDir,
        // POO-435: the resolved effective level (policy / built-in default /
        // allowed caller override) — no longer hard-coded 'off'.
        thinkingLevel: effectiveThinkingLevel,
        workspaceRootPath: args.projectRootDir,
        sessionId: args.sessionId,
        sessionPath: ephemeralSessionDir,
        workingDirectory: args.projectRootDir,
        plansFolderPath: args.projectRootDir,
        baseUrl: proxyBaseUrl,
        customEndpoint: { api: customApi, supportsImages: true },
        customModels: [selectedModel],
        piAuth: { provider: 'openai', credential: { type: 'api_key', key: proxy.capability } },
        credentialProxy: { baseUrl: proxyBaseUrl, capability: proxy.capability },
        credentialIsolation: true,
        toolExecutionPolicy: 'app-sandbox',
        enableFileSandboxTools: args.enableFileSandboxTools ?? true,
        ...(args.bundledSkillsDir ? { bundledSkillsDir: args.bundledSkillsDir } : {}),
        ...(args.compactionInstructions ? { compactionInstructions: args.compactionInstructions } : {}),
      })

      await Promise.race([
        readyPromise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('pi-agent-server ready timeout')), WORKER_READY_TIMEOUT_MS)),
      ])

      if (args.proxyTools.length > 0) {
        sendJsonl({
          type: 'register_tools',
          scope: 'session',
          tools: args.proxyTools,
        })
      }
    } catch (error) {
      if (child && !child.killed && child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL') } catch {}
      }
      await proxy.close().catch(() => {})
      await rm(ephemeralSessionDir, { recursive: true, force: true }).catch(() => {})
      throw error instanceof AppSdkSessionError
        ? error
        : new AppSdkSessionError('session_unavailable', error instanceof Error ? error.message : 'failed to start session worker')
    }

    return {
      async runTurn(input, callbacks) {
        if (disposed || !child || child.killed || child.exitCode !== null || child.signalCode !== null) {
          throw new AppSdkSessionError('session_disposed', 'session worker is disposed')
        }
        const runId = randomUUID()
        activeRunId = runId
        activeTurnSignal = input.signal
        activeTurnCurrent = input.current
        activeTurnSettlement = 'no_charge'
        activeStepErrorCode = undefined
        activeTurnMaxSteps = input.maxSteps
        activeTurnDispatchedSteps = 0
        activeTurnCompletedSteps = 0
        activeTurnBeforeStep = callbacks.onBeforeStep ?? null

        let startAccepted = false
        let finalStatus: 'completed' | 'failed' | 'cancelled' | 'unknown' = 'unknown'
        let turnOutcome: { text: string; errorCode?: PoloErrorCode; errorMessage?: string } | undefined

        try {
          const started = await billing.startRun(runId, input.signal, input.current)
          if (started.errorCode) {
            finalStatus = input.signal.aborted ? 'cancelled' : 'unknown'
            turnOutcome = { text: '', errorCode: started.errorCode, errorMessage: started.errorCode }
          } else {
            startAccepted = true
            turnOutcome = await new Promise<{ text: string; errorCode?: PoloErrorCode; errorMessage?: string }>(resolve => {
              let settled = false
              let abortGraceTimer: ReturnType<typeof setTimeout> | undefined
              const finishOnce = (outcome: { text: string; errorCode?: PoloErrorCode; errorMessage?: string }) => {
                if (settled) return
                settled = true
                if (abortGraceTimer !== undefined) {
                  clearTimeout(abortGraceTimer)
                  abortGraceTimer = undefined
                }
                input.signal.removeEventListener('abort', onTurnAbort)
                if (turnHandler?.turnId === input.turnId) turnHandler = null
                resolve(outcome)
              }
              const onTurnAbort = () => {
                sendJsonl({ type: 'abort', canonicalTurnId: input.turnId })
                if (abortGraceTimer === undefined) {
                  abortGraceTimer = setTimeout(() => {
                    abortGraceTimer = undefined
                    finishOnce({
                      text: turnHandler?.lastText ?? '',
                      ...(activeStepErrorCode ? { errorCode: activeStepErrorCode } : {}),
                    })
                  }, ABORT_END_GRACE_MS)
                }
              }
              turnHandler = {
                turnId: input.turnId,
                callbacks,
                lastText: '',
                finish: finishOnce,
              }
              if (input.signal.aborted) {
                onTurnAbort()
                return
              }
              input.signal.addEventListener('abort', onTurnAbort, { once: true })
              sendJsonl({
                type: 'prompt',
                id: input.turnId,
                canonicalTurnId: input.turnId,
                message: input.text,
                systemPrompt: input.systemPrompt,
                ...(input.images && input.images.length > 0 ? { images: input.images } : {}),
              })
            })

            finalStatus = turnOutcome.errorCode
              ? 'failed'
              : input.signal.aborted
                ? 'cancelled'
                : 'completed'
          }
        } catch (error) {
          finalStatus = input.signal.aborted ? 'cancelled' : 'failed'
          turnOutcome = {
            text: '',
            errorCode: error instanceof AppSdkSessionError ? error.code : 'host_failed',
            errorMessage: error instanceof Error ? error.message : 'Session turn failed',
          }
        } finally {
          // Wait for all in-flight step complete() usage reports before finishing the run.
          if (pendingStepCompletions.size > 0) {
            await Promise.allSettled([...pendingStepCompletions])
          }
          const cleanup = await billing.finishRun(runId, finalStatus).catch(() => ({ finished: false, settlement: undefined }))
          if (!cleanup.finished && startAccepted) {
            activeTurnSettlement = 'unknown'
          } else if (cleanup.settlement) {
            activeTurnSettlement = mergeSettlement(activeTurnSettlement, cleanup.settlement)
          }
          activeRunId = null
          activeTurnSignal = null
          activeTurnCurrent = null
          activeTurnBeforeStep = null
          turnHandler = null
        }

        return {
          ...(turnOutcome ?? { text: '' }),
          settlement: activeTurnSettlement,
        }
      },
      async abort(turnId) {
        sendJsonl({ type: 'abort', ...(turnId ? { canonicalTurnId: turnId } : {}) })
      },
      async dispose() {
        if (disposed) return
        disposed = true
        sdkSessionTimingFacts.delete(args.sessionId)
        sendJsonl({ type: 'shutdown' })
        if (child && !child.killed && child.exitCode === null && child.signalCode === null) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(() => {
              try { child?.kill('SIGKILL') } catch {}
              resolve()
            }, WORKER_STOP_GRACE_MS)
            child!.once('exit', () => { clearTimeout(timer); resolve() })
          })
        }
        await proxy.close().catch(() => {})
        await rm(ephemeralSessionDir, { recursive: true, force: true }).catch(() => {})
      },
    }
  }
}
