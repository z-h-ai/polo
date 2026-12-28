/**
 * ISessionManager — abstract interface for the session lifecycle engine.
 *
 * Handler code in server-core programs against this interface;
 * concrete implementations (Electron SessionManager, headless, etc.)
 * satisfy it at runtime.
 */

import type { Workspace, WorkspaceInfo, ActiveSessionInfo } from '@polo-ai/core/types'
import type { StoredAttachment, AnnotationV1 } from '@polo-ai/core/types'
import type { PermissionMode } from '@polo-ai/shared/agent/mode-types'
import type { ThinkingLevel } from '@polo-ai/shared/agent/thinking-levels'
import type { AuthResult } from '@polo-ai/shared/agent'
import type {
  Session,
  SessionStatus,
  CreateSessionOptions,
  FileAttachment,
  SendMessageOptions,
  PermissionResponseOptions,
  CredentialResponse,
  PermissionModeState,
  UnreadSummary,
  ShareResult,
  QuestionRequest,
  QuestionResolution,
  QuestionResolutionResult,
  GoalProjection,
  PlanProjection,
  NotificationCenterSnapshot,
  MarkNotificationsSeenResult,
} from '@polo-ai/shared/protocol'
import type { SessionBundle, DispatchMode } from '@polo-ai/shared/sessions'
import type { EventSink } from '../transport'
import type { FrontDeskCoordinator } from '../messaging-front-desk/index.ts'

export interface ISessionManager {
  /** Present only on the execution host; CLI RPC registration fails closed without it. */
  assertCliSessionOwned?(sessionId: string): void

  /**
   * POO-514 V6: the messaging front desk (the gateway seam's brain), wired
   * to THIS manager. Optional — hosts without messaging traffic never build
   * it; the electron gateway adapter (V7) consumes it via
   * ConnectorChannelDeps.routeWithFrontDesk.
   */
  frontDesk?: FrontDeskCoordinator

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  waitForInit(): Promise<void>
  initialize(): Promise<void>
  cleanup(): Promise<void>
  setEventSink(sink: EventSink): void
  flushAllSessions(): Promise<void>
  /**
   * POO-438: best-effort pre-spawn of ONE managed-desktop assistant
   * subprocess for this server (single slot, TTL-managed). `callerWorkspaceId`
   * is the caller's Main-owned Workspace binding — the warm child's cwd and
   * POLO_AI_WORKSPACE_PATH must be THAT project directory or the sessions
   * opened from this page could never adopt it. No payload, no result; every
   * failure is swallowed inside.
   */
  prewarmManagedDesktopAssistant(callerWorkspaceId?: string | null): void

  // ---------------------------------------------------------------------------
  // Session CRUD
  // ---------------------------------------------------------------------------

  getSessions(workspaceId?: string): Session[]
  getSessionsRoot(workspaceId: string): string | null
  getSession(sessionId: string): Promise<Session | null>
  createSession(workspaceId: string, options?: CreateSessionOptions): Promise<Session>
  deleteSession(sessionId: string): Promise<void>

  // ---------------------------------------------------------------------------
  // Session state
  // ---------------------------------------------------------------------------

  flagSession(sessionId: string): Promise<void>
  unflagSession(sessionId: string): Promise<void>
  archiveSession(sessionId: string): Promise<void>
  unarchiveSession(sessionId: string): Promise<void>
  renameSession(sessionId: string, name: string): Promise<void>
  setSessionStatus(sessionId: string, status: SessionStatus): Promise<void>
  markSessionRead(sessionId: string): Promise<void>
  markSessionUnread(sessionId: string): Promise<void>
  markAllSessionsRead(
    workspaceId: string,
    scope?: { productSpaceId: string; accountId: string; workspaceId?: string } | null,
    options?: { projectId?: string },
  ): Promise<void>
  /**
   * Shell-owned token registration (one token per chat view; ownership model,
   * 真机验证过的 leak-fix chain). Each registration carries a FRESH token so
   * out-of-order shell events resolve independently — the CAS clear of the
   * old token can never hurt the successor's binding.
   * POO-467 整合修复: `webContentsId` (from the RPC context) records the
   * token's OWNING WINDOW — the bell's attention layer requires that window
   * to hold focus (失焦＝不看了); the ownership return chain never reads it.
   * 整合修复二轮: the RPC layer passes the claim only when the host wires a
   * focus source (windowManager recognizes the window) — null/undefined
   * (headless callers, remote servers) keeps the legacy "registered = viewed"
   * semantics.
   * 整合修复二轮 (C): returns whether the registration TOOK EFFECT — false
   * for a tombstoned (already-cleared) token, whose late replayed set must
   * not rebind the server-owned client active session (cf. main 7b9996272).
   */
  setActiveViewingSession(sessionId: string, workspaceId: string, token: string, webContentsId?: number | null): boolean
  /**
   * Session-scoped token CAS clear: only removes the binding when `token` is
   * currently bound to `sessionId` in `workspaceId`.
   * POO-467 (A5): the window/panel STOPPED looking at this session (view
   * move-off, tab leave, teardown) — the missing half that made completed
   * sessions ring the bell as fake unread (BUG-032). In the token ownership
   * model the CAS is per-token: a newer binding (another view's token) is
   * never clobbered by a stale clear.
   */
  clearActiveViewingSession(token: string, sessionId: string, workspaceId: string): void
  /** Workspace-wide clear (workspace switch with no windows left behind). */
  clearWorkspaceActiveViewing(workspaceId: string): void
  // POO-467: bell aggregate + seen ledger + stale-viewing clear.
  getNotificationCenter(scope?: { productSpaceId: string; accountId: string } | null): NotificationCenterSnapshot
  markNotificationsSeen(
    sessionIds: string[],
    // POO-467 (nit review): account + space only — the panel's mark is
    // all-workspace (m6), so the scope carries no workspaceId.
    scope?: { productSpaceId: string; accountId: string } | null,
  ): Promise<MarkNotificationsSeenResult>
  /**
   * POO-467 (A5): server-side clear of EVERY viewing token bound to
   * `sessionId` in `workspaceId` — read-state only, never touches tokens
   * bound to other sessions (a newer binding is never clobbered). The
   * token-ownership equivalent of main's per-workspace-binding clear.
   */
  clearActiveViewingSessionFor(sessionId: string, workspaceId: string): void

  // ---------------------------------------------------------------------------
  // Session configuration
  // ---------------------------------------------------------------------------

  setSessionPermissionMode(sessionId: string, mode: PermissionMode): void
  /** POO-565: toggle the session-level plan-mode overlay. `{ok:false}` (with
   *  the U7 `backend_unsupported` reason) when the backend cannot host it. */
  setSessionPlanMode(sessionId: string, value: boolean): { ok: boolean; reason?: 'backend_unsupported' }
  /** POO-565 U4: resolve the pending plan review (accept / revise / discard). */
  resolvePlanReview(sessionId: string, action: { action: 'accept'; planPath: string } | { action: 'revise'; planPath: string; feedback: string } | { action: 'discard'; planPath: string }): Promise<void>
  /** POO-565 U8 (Q22): resolve the pending plan-mode confirmation (capsule click). */
  resolvePlanModeRequest(sessionId: string, requestId: string, action: 'enter' | 'execute'): Promise<void>
  setSessionThinkingLevel(sessionId: string, level: ThinkingLevel): void
  /**
   * POO-435: re-resolve the effective thinking level of sessions without a
   * caller override after the backend thinking policy changed (live agents
   * get the new level pushed before their next turn).
   */
  applyThinkingPolicyChange?(): void
  updateWorkingDirectory(sessionId: string, path: string): void
  setSessionSources(sessionId: string, sourceSlugs: string[]): Promise<void>
  setSessionLabels(sessionId: string, labels: string[]): void
  setSessionConnection(sessionId: string, connectionSlug: string): Promise<void>
  updateSessionModel(sessionId: string, workspaceId: string, model: string | null, connection?: string): Promise<void>

  // ---------------------------------------------------------------------------
  // Messaging
  // ---------------------------------------------------------------------------

  sendMessage(
    sessionId: string,
    message: string,
    attachments?: FileAttachment[],
    storedAttachments?: StoredAttachment[],
    options?: SendMessageOptions,
    existingMessageId?: string,
    _isAuthRetry?: boolean,
    onAck?: (messageId: string) => void,
    rpcContext?: { callerClientId?: string; forceQueue?: boolean },
  ): Promise<void>
  cancelProcessing(sessionId: string, silent?: boolean): Promise<void>
  cancelAllProcessing(): Promise<void>
  /**
   * POO-265 U3a (decision E): set the session's agent browser-control mode
   * (user take-over / stop / hand-back). The `sessions.browserControl` RPC
   * performs the same scope assertions as `CANCEL` before calling this.
   */
  setBrowserControl(
    sessionId: string,
    mode: import('@polo-ai/shared/agent/browser-tools').AgentBrowserControlMode,
  ): { mode: import('@polo-ai/shared/agent/browser-tools').AgentBrowserControlMode }
  // POO-134: Goal lifecycle commands (server-authoritative; all fail closed
  // against unknown/stale/terminal Goal states).
  goalPause(sessionId: string): Promise<{ ok: boolean; flushed: boolean; error?: string }>
  goalResume(sessionId: string): Promise<{ ok: boolean; error?: string }>
  goalEnd(sessionId: string): Promise<{ ok: boolean; error?: string }>
  goalProjection(sessionId: string): GoalProjection | undefined
  // POO-481 U4: explicit resume of the session's paused/stopped plan (task
  // list) — activates it, zeroes the counters and sends the「继续」message.
  planResume(sessionId: string): Promise<{ ok: boolean; error?: string }>
  /** POO-481 U4: the current authoritative plan projection for a session (or undefined). */
  planProjection(sessionId: string): PlanProjection | undefined
  killShell(sessionId: string, shellId: string): Promise<{ success: boolean; error?: string }>
  getTaskOutput(
    taskId: string,
    scope?: { productSpaceId: string; accountId: string; workspaceId: string } | null,
  ): Promise<string | null>
  addMessageAnnotation(sessionId: string, messageId: string, annotation: AnnotationV1): void
  removeMessageAnnotation(sessionId: string, messageId: string, annotationId: string): void
  updateMessageAnnotation(
    sessionId: string,
    messageId: string,
    annotationId: string,
    patch: Partial<AnnotationV1>,
  ): void

  // ---------------------------------------------------------------------------
  // Permissions & credentials
  // ---------------------------------------------------------------------------

  respondToPermission(
    sessionId: string,
    requestId: string,
    allowed: boolean,
    alwaysAllow: boolean,
    options?: PermissionResponseOptions,
  ): boolean
  respondToCredential(sessionId: string, requestId: string, response: CredentialResponse): Promise<boolean>
  getSessionPermissionModeState(sessionId: string): PermissionModeState | null

  // ---------------------------------------------------------------------------
  // Questions (request_user_input)
  // ---------------------------------------------------------------------------

  getPendingQuestion(sessionId: string): QuestionRequest | null
  /**
   * R40-1: `scopeToken` is the trusted session-scope token captured at the
   * RESPOND_TO_QUESTION RPC entry. When present, it is revalidated inside
   * the question-state lock before the durable answer/cancel commit and
   * again before the agent resume — a scope drift mid-await fails closed
   * (the RPC rejects, zero persistence, zero resume side effects).
   */
  respondToQuestion(sessionId: string, resolution: QuestionResolution, scopeToken?: import('../handlers/rpc/trusted-product-space-account').TrustedSessionScopeToken | null): Promise<QuestionResolutionResult>
  /**
   * Locate the Edit Popover session that still owns an active pending
   * question for the given workspace + popover owner (hidden session — not
   * reachable through the session list). Exact match only; returns null when
   * no scoped popover session is waiting for an answer.
   * R40-3: `scopeToken` (captured at the RPC entry) filters BOTH live and
   * cold candidates by the complete trusted scope and is revalidated after
   * every await — before hydration adoption and before disclosure.
   */
  getEditPopoverPendingSession(workspaceId: string, popoverOwner: string, scopeToken?: import('../handlers/rpc/trusted-product-space-account').TrustedSessionScopeToken | null): Promise<{ sessionId: string; request: QuestionRequest } | null>
  /**
   * Dedicated, trusted creation path for the renderer Edit Popover session:
   * stamps the server-verified 'edit-popover' origin + owner identity. The
   * generic createSession path strips any caller-provided 'edit-popover'.
   * R41-2: `scopeToken` (captured at the RPC entry, BEFORE the first create
   * await) identifies the whole privileged operation — it gates the
   * continuation gap after createSession, the durable stamp and the
   * post-flush publication, together with an exact managed
   * account/ProductSpace/Workspace identity match; any mismatch tears the
   * hidden session down with owner-identity-aware cleanup whose incomplete
   * outcome is reported.
   */
  createEditPopoverSession(workspaceId: string, options: import('@polo-ai/shared/protocol').CreateEditPopoverSessionOptions, scopeToken?: import('../handlers/rpc/trusted-product-space-account').TrustedSessionScopeToken | null): Promise<import('@polo-ai/shared/protocol').Session>

  // ---------------------------------------------------------------------------
  // Plans
  // ---------------------------------------------------------------------------

  setPendingPlanExecution(sessionId: string, planPath: string, draftInputSnapshot?: string): Promise<void>
  markPendingPlanExecutionDispatched(sessionId: string): Promise<void>
  clearPendingPlanExecution(sessionId: string): Promise<void>
  getPendingPlanExecution(sessionId: string): { planPath: string; draftInputSnapshot?: string; awaitingCompaction: boolean; executionDispatched: boolean } | null
  markCompactionComplete(sessionId: string): Promise<void>
  // POO-569 B2: the approved-plan marker (compaction reinjection, D6).
  setApprovedPlan(sessionId: string, planPath: string): Promise<void>
  clearApprovedPlan(sessionId: string): Promise<void>
  getApprovedPlan(sessionId: string): { planPath: string; approvedAt: number } | null

  /**
   * Send the plan-approval "I approve this plan, please execute it" message
   * to the session as if the user had clicked "Accept plan" in the desktop UI.
   * If the session is in Explore (safe) mode, also switches it to allow-all
   * so the plan can actually run without per-tool prompts.
   *
   * Used by the messaging gateway so Telegram/WhatsApp accept buttons produce
   * the same server-side effect as the desktop accept button.
   */
  acceptPlan(sessionId: string, planPath?: string): Promise<void>

  // ---------------------------------------------------------------------------
  // Sharing
  // ---------------------------------------------------------------------------

  shareToViewer(sessionId: string): Promise<ShareResult>
  updateShare(sessionId: string): Promise<ShareResult>
  revokeShare(sessionId: string): Promise<ShareResult>

  // ---------------------------------------------------------------------------
  // Export / Import
  // ---------------------------------------------------------------------------

  /**
   * Export a session as a portable bundle.
   * Flushes pending writes, serializes session data + files.
   * Session must be stopped before export.
   */
  exportSession(sessionId: string, workspaceId: string): Promise<SessionBundle | null>

  /**
   * Export a session as a summary-based payload for cross-server transfer.
   * Generates a mini-model summary instead of shipping the full transcript.
   */
  exportRemoteSessionTransfer(
    sessionId: string,
    workspaceId: string,
  ): Promise<import('@polo-ai/shared/protocol').RemoteSessionTransferPayload | null>

  /**
   * Import a session bundle into a target workspace.
   * Creates session directory, writes JSONL + files, registers in memory.
   * Returns the new session ID and any compatibility warnings.
   * POO-205 C6: an enterprise destination must name its project
   * (`options.projectId`) — the import lands in that project's store; a
   * personal destination must not carry one (shared creation gate).
   */
  importSession(
    workspaceId: string,
    bundle: SessionBundle,
    mode: DispatchMode,
    options?: { projectId?: string },
  ): Promise<{ sessionId: string; warnings?: string[] }>

  /**
   * Import a summary-based remote transfer payload into a target workspace.
   */
  importRemoteSessionTransfer(
    workspaceId: string,
    payload: import('@polo-ai/shared/protocol').RemoteSessionTransferPayload,
  ): Promise<import('@polo-ai/shared/protocol').ImportRemoteSessionTransferResult>

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------

  getSessionPath(sessionId: string): string | null
  /**
   * POO-373 F1: every directory the Agent may write session artifacts into —
   * the project STORAGE directory (where session.jsonl / attachments /
   * downloads live) plus the legacy `{workspaceRoot}/sessions/{id}` layout
   * the backend falls back to when it never learns the storage dir. Deduped;
   * empty for an unknown session. Consumed by the upload tool's
   * confirm-exemption boundary. Optional: hosts older than POO-373 F1 do
   * not wire it.
   */
  getSessionArtifactRoots?(sessionId: string): string[]
  /**
   * POO-205 (G4): the physical store root a managed session lives under —
   * `{workspaceRoot}/project-sessions/{projectId}/` for a project session,
   * or the workspace root itself for a legacy session. Pass this root as the
   * `workspaceRootPath` argument to `SessionStorage` path helpers
   * (`getSessionsRoot` / `getSessionPath` / `getAttachmentsPath`).
   */
  getSessionStoreRoot(sessionId: string): string | null
  refreshTitle(sessionId: string): Promise<{ success: boolean; title?: string; error?: string }>
  refreshBadge(): void
  getUnreadSummary(scope?: { productSpaceId: string; accountId: string } | null): UnreadSummary

  // ---------------------------------------------------------------------------
  // Workspace
  // ---------------------------------------------------------------------------

  getWorkspaces(): Workspace[]
  /** Return client-safe workspace list (no rootPath) for remote clients. */
  getWorkspacesInfo(): WorkspaceInfo[]
  setupConfigWatcher(workspaceRootPath: string, workspaceId: string): void
  /**
   * Manually notify the ConfigWatcher of a file change.
   * Workaround for Bun's fs.watch on Linux not detecting atomic renames.
   */
  notifyConfigFileChange(workspaceRootPath: string, relativePath: string): void

  // ---------------------------------------------------------------------------
  // Server-level observability
  // ---------------------------------------------------------------------------

  /** Count of sessions with active backend processes. Pass workspaceId to scope. */
  getActiveSessionCount(workspaceId?: string): number
  /** Automation summary for a workspace (count of configured automations + scheduler state). */
  getWorkspaceAutomationSummary(workspaceId: string): { automationCount: number; schedulerRunning: boolean }
  /** Active sessions across all workspaces (sessions with running backend processes). */
  getActiveSessionsInfo(): ActiveSessionInfo[]

  // ---------------------------------------------------------------------------
  // Auth
  // ---------------------------------------------------------------------------

  reinitializeAuth(connectionSlug?: string): Promise<void>
  /**
   * Push runtime updates (e.g. capability toggles) to every active session
   * that uses the given connection. Backstopped by the lazy refresh path in
   * `getOrCreateAgent`.
   */
  refreshConnectionRuntime(connectionSlug: string): Promise<void>
  completeAuthRequest(sessionId: string, result: AuthResult): Promise<void>
  executePromptAutomation(input: ExecutePromptAutomationInput): Promise<{ sessionId: string }>

  /**
   * POO-496: the project automation scheduler (null before setup or in
   * hosts that don't run it). The RUN_NOW RPC handler delegates to it.
   */
  getProjectAutomationScheduler?(): unknown | null

  /**
   * Install a callback invoked from `executePromptAutomation` after a session
   * is created when the matcher declared `telegramTopic`. Wired by the
   * messaging-gateway bootstrap so the SessionManager doesn't need to import
   * the messaging package (avoids a circular package-level import).
   *
   * The callback should be best-effort: failures must not block the session.
   */
  setAutomationBinder?(
    fn: (input: { workspaceId: string; sessionId: string; topicName: string }) => Promise<void>,
  ): void

  // ---------------------------------------------------------------------------
  // POO-552 (U3/D1): inbound chat media
  // ---------------------------------------------------------------------------

  /**
   * POO-552 (U3): turn ONE downloaded chat attachment (the adapter's tmp
   * file) into the session's durable attachment pair and hand back the
   * sendMessage shapes — `FileAttachment` (with `storedPath`, no base64) for
   * the 3rd arg and `StoredAttachment` for the 4th, byte-identical to the
   * desktop path-flow store. The source must be a non-empty regular file
   * realpath-contained inside the OS tmpdir; anything else (and any storage
   * failure) lands the closed failure vocabulary. Optional: hosts that don't
   * implement it make the gateway fall back to the legacy inline read.
   */
  ingestInboundChatAttachment?(input: {
    sessionId: string
    localPath: string
    name: string
    mimeType?: string
    platform: string
  }): Promise<
    | { ok: true; fileAttachment: FileAttachment; storedAttachment: StoredAttachment }
    | { ok: false; reason: 'source_rejected' | 'source_unreadable' | 'empty' | 'store_failed' }
  >

  /**
   * POO-552 (U4): archive one already-ingested chat attachment into the
   * session's bound project library, in the background, best-effort — this
   * NEVER throws and NEVER retries (Plan §6). Outcomes: `archived` (with the
   * admin-side asset id/version/final name), `skipped` (no_project for a
   * session without a project binding; not_authorized when the live
   * authorization gate fails; too_large beyond the library's per-file cap,
   * carrying `maxBytes` when known), or `failed` with a short reason.
   * `storedPath` is the bytes to archive — the caller passes
   * `originalPath ?? storedPath` so the unresized original lands in the
   * library. Optional: hosts that don't implement it make the gateway skip
   * the archive leg entirely.
   */
  archiveSessionAttachment?(input: {
    sessionId: string
    storedPath: string
    name: string
    platform: string
  }): Promise<
    | {
        status: 'archived'
        assetId: string
        version: number
        name: string
        /**
         * POO-552 (U5): the bound project's display name for the chat
         * receipt (messagingMedia.archived{,Renamed} 的 {project} 词槽).
         * The production implementation resolves it on the archived path
         * only (skipped paths stay zero-admin-call) and falls back to the
         * project id when the name lookup fails — the receipt always has a
         * word to put between the brackets.
         */
        projectName?: string
      }
    | { status: 'skipped'; reason: 'no_project' | 'not_authorized' | 'too_large'; maxBytes?: number }
    | { status: 'failed'; reason: string }
  >
}

/**
 * Input for executePromptAutomation. Options-object form replaces the
 * previous positional-args signature once the param list grew past
 * readability — new optional fields (thinkingLevel, future cwd/permissions
 * overrides) can be added without churn at every call site.
 */
export interface ExecutePromptAutomationInput {
  workspaceId: string
  workspaceRootPath: string
  prompt: string
  labels?: string[]
  permissionMode?: PermissionMode
  mentions?: string[]
  llmConnection?: string
  model?: string
  /** Override the workspace default thinking level for the spawned session. */
  thinkingLevel?: ThinkingLevel
  automationName?: string
  /**
   * Optional Telegram forum-topic name. When set and the workspace has a
   * paired supergroup, the new session is bound to a topic of this name
   * (created on first use). Silently ignored when prerequisites aren't met.
   */
  telegramTopic?: string
  /**
   * POO-496: create the run session INSIDE this project (project resources,
   * skills and instructions inject as they do for manual project sessions).
   * Omitted = workspace-level session (legacy workspace automations).
   */
  projectId?: string
  /**
   * POO-496: correlation id for project-automation runs — stored on the
   * session's triggeredBy so the turn settlement can write the run record
   * back through the scheduler.
   */
  automationRunId?: string
}
