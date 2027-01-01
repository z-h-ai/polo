/**
 * Server DTO types — data shapes used by RPC handlers and SessionManager.
 *
 * These were previously in apps/electron/src/shared/types.ts.
 * Extracted here so handler code in @polo-ai/server-core can import
 * from @polo-ai/shared/protocol without reaching into the app.
 */

import type {
  Message,
  TypedError,
  ContentBadge,
  WebElementReference,
  FileSelectionReference,
  ToolDisplayMeta,
  AnnotationV1,
  PermissionRequest as BasePermissionRequest,
} from '@polo-ai/core/types'
import type { PermissionMode } from '../agent/mode-types'
import type { ThinkingLevel } from '../agent/thinking-levels'
import type { AgentBrowserControlMode } from '../agent/browser-tools'
import type { CustomEndpointConfig } from '../config/llm-connections'
import type {
  AuthRequest as SharedAuthRequest,
  CredentialInputMode as SharedCredentialInputMode,
  CredentialAuthRequest as SharedCredentialAuthRequest,
} from '../agent/index'
import type { GoalProjection } from './goal'
import type { PlanProjection } from './plan'
import type { ProjectAssetReference } from './project-context'
import type { FileEditChangeRecord, FileEditNotDone } from './file-edit'
// POO-331 S3: the appDecision payload shape is canonicalized in the
// dependency-free session-tools-core (this import direction is the ONLY
// allowed one — session-tools-core never imports @polo-ai/shared).
import type { AppDecisionRequest } from '@polo-ai/session-tools-core'

// Re-export generateMessageId for handler convenience
export { generateMessageId } from '@polo-ai/core/types'

// ---------------------------------------------------------------------------
// Session types
// ---------------------------------------------------------------------------

/**
 * Dynamic status ID referencing workspace status config.
 * Validated at runtime via validateSessionStatus().
 * Falls back to 'todo' if status doesn't exist.
 */
export type SessionStatus = string

export type BuiltInStatusId = 'todo' | 'in-progress' | 'needs-review' | 'done' | 'cancelled'

/**
 * Electron-specific Session type (includes runtime state).
 * Extends core Session with messages array and processing state.
 */
export interface Session {
  id: string
  workspaceId: string
  workspaceName: string
  name?: string
  /**
   * Immutable ProductSpace binding recorded when the session was created.
   * Assigned once by the runtime from the trusted account context; renderer
   * values can never reclassify an existing session.
   */
  productSpaceId?: string
  /**
   * Immutable trusted Admin account binding recorded when the session was
   * created (R32-2). Assigned by the runtime from the trusted account
   * context; space-bound records without it are quarantined.
   */
  accountId?: string
  /**
   * POO-205 (Q2): the project this session lives in. Present exactly when
   * the session is bound to an enterprise space; the renderer uses it to
   * scope project surfaces (members, shared files, project instructions).
   */
  projectId?: string
  /** Preview of first user message (from JSONL header, for lazy-loaded sessions) */
  preview?: string
  lastMessageAt: number
  messages: Message[]
  isProcessing: boolean
  isFlagged?: boolean
  /** Permission mode for this session ('safe', 'ask', 'allow-all') */
  permissionMode?: PermissionMode
  /** POO-565: the session-level plan-mode overlay (read-only enforced when true). */
  planMode?: boolean
  sessionStatus?: SessionStatus
  /** Labels (additive tags, many-per-session — bare IDs or "id::value" entries) */
  labels?: string[]
  lastReadMessageId?: string
  /**
   * Explicit unread flag - single source of truth for NEW badge.
   * Set to true when assistant message completes while user is NOT viewing.
   * Set to false when user views the session (and not processing).
   */
  hasUnread?: boolean
  enabledSourceSlugs?: string[]
  workingDirectory?: string
  sessionFolderPath?: string
  sharedUrl?: string
  sharedId?: string
  model?: string
  llmConnection?: string
  thinkingLevel?: ThinkingLevel
  lastMessageRole?: 'user' | 'assistant' | 'plan' | 'tool' | 'error'
  lastFinalMessageId?: string
  isAsyncOperationOngoing?: boolean
  /** @deprecated Use isAsyncOperationOngoing instead */
  isRegeneratingTitle?: boolean
  currentStatus?: {
    message: string
    // POO-479 unit 4: the machine phase the ProcessingIndicator localizes from.
    // POO-481: gains 'verifying' (正在核对是否都做到了).
    statusType?: 'compacting' | 'continuing' | 'verifying'
  }
  /**
   * POO-436: epoch ms timestamp of the OPEN thinking stretch, set by the
   * renderer on `thinking_activity:start` and cleared on `end` and every
   * turn-end path (complete / interrupted / error / typed_error). Transient
   * renderer state only — never persisted, never transmitted by the renderer.
   */
  thinkingSince?: number
  createdAt?: number
  messageCount?: number
  tokenUsage?: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
    contextTokens: number
    costUsd: number
    cacheReadTokens?: number
    cacheCreationTokens?: number
    /** Model's context window size in tokens (from SDK modelUsage) */
    contextWindow?: number
  }
  /** When true, session is hidden from session list (e.g., mini edit sessions) */
  hidden?: boolean
  /**
   * Metadata for sessions created by automations. POO-498 S1-a: an
   * `automationRunId` marks a PROJECT automation run session — it never rides
   * the session list RPC (「所有会话」/labels/status surfaces filter it via
   * `isSessionListable` + the hidden flag) while by-id reads (运行记录
   * 「去看」) keep working. Legacy workspace automations omit the id.
   */
  triggeredBy?: { automationName?: string; event?: string; timestamp?: number; automationRunId?: string }
  /** Host experience that owns this session. */
  origin?: SessionOrigin
  /** Stable Edit Popover owner identity (fixed-length renderer hash) for popover-origin sessions. */
  popoverOwner?: string
  isArchived?: boolean
  archivedAt?: number
  supportsBranching?: boolean
  /** True when an agent question is awaiting an answer (session list badge). */
  hasPendingQuestion?: boolean
  /** requestId of the pending question, when hasPendingQuestion is true. */
  pendingQuestionRequestId?: string
  /**
   * Full pending question payload (present when hasPendingQuestion is true).
   * Lets renderers restore the question UI after refresh/switch/restart
   * without a dedicated RPC.
   */
  pendingQuestion?: QuestionRequest
  /**
   * POO-565 U8 (review P2-9): the persisted plan-mode confirmation record
   * (the capsule revives after a refresh/restart). Same seam discipline as
   * `pendingQuestion` above — POO-567's session pull renders it without a
   * dedicated RPC.
   */
  pendingPlanModeRequest?: { requestId: string; reason: string; createdAt: number }
}

/**
 * Host experiences that can own a session (persisted origin identity).
 * `edit-popover` marks the renderer Edit Popover's hidden+mini session. It is
 * stamped SERVER-SIDE by the dedicated trusted creation path and can NEVER be
 * requested through the generic creation API.
 */
export type SessionOrigin = 'cli-run' | 'cli-exec' | 'edit-popover'

/**
 * Origins a generic caller may request at session-creation time. The
 * privilege-granting `edit-popover` origin is deliberately excluded.
 */
export type CreatableSessionOrigin = Exclude<SessionOrigin, 'edit-popover'>

export interface CreateSessionOptions {
  name?: string
  permissionMode?: PermissionMode
  /** POO-565: initial plan-mode overlay for the new session (default: the workspace/global plan default). */
  planMode?: boolean
  /**
   * POO-565 U7 (Q20): what to do when the resolved backend cannot host the
   * plan overlay (this release limits the new chain to the Pi backend).
   * - 'prefer' (default): demote the overlay to OFF with a warning — automated
   *   callers (automation runs, spawn_session children) must not fail.
   * - 'require': throw PLAN_MODE_BACKEND_UNSUPPORTED — for callers whose
   *   default IS the plan state (CLI exec) and must not silently degrade.
   */
  planModePolicy?: 'prefer' | 'require'
  /**
   * Reasoning/thinking level override. When set, takes precedence over workspace
   * and global defaults. Silently ignored by the underlying SDK on non-reasoning
   * models (e.g. gpt-4o) — provider drivers don't attach the reasoning param to
   * the API request for models with `reasoning: false` in the Pi SDK catalog.
   */
  thinkingLevel?: ThinkingLevel
  /**
   * Working directory for the session:
   * - 'user_default' or undefined: Use workspace's configured default working directory
   * - 'none': No working directory (session folder only)
   * - Absolute path string: Use this specific path
   */
  workingDirectory?: string | 'user_default' | 'none'
  model?: string
  llmConnection?: string
  systemPromptPreset?: 'default' | 'mini' | string
  /**
   * POO-196 R3 P12-5, POO-205 revised: the committed project's identity
   * snapshot (name + optional introduction + optional member-editable
   * instructions). The server stores it ONLY when the session binds to an
   * enterprise product space, and every spawn/resume of that session
   * re-injects it into the model request context (as system context — never
   * as a fabricated user message). Instructions ride live per-send refresh
   * when the project is reachable.
   */
  projectContext?: { name: string; purpose?: string; instructions?: string }
  /**
   * POO-205 (Q2): the project this session belongs to. REQUIRED for
   * enterprise-space sessions (chat lives inside a project); rejected for
   * personal-space sessions. The server stamps it alongside the immutable
   * space/account bindings and routes the session's physical store to the
   * project root.
   */
  projectId?: string
  hidden?: boolean
  /**
   * Host experience that owns the session. Only the non-privileged values are
   * requestable here; the server-verified `edit-popover` origin is stamped
   * exclusively by the dedicated Edit Popover creation path — a value passed
   * through this generic field is stripped (fail closed).
   */
  origin?: CreatableSessionOrigin
  sessionStatus?: SessionStatus
  labels?: string[]
  isFlagged?: boolean
  enabledSourceSlugs?: string[]
  /**
   * Message ID to branch from. This is a hard context cutoff:
   * the new session must not include model context from later parent messages.
   */
  branchFromMessageId?: string
  /** Parent session ID used together with branchFromMessageId. */
  branchFromSessionId?: string
}

/**
 * Dedicated creation options for the renderer Edit Popover session. The
 * server stamps the 'edit-popover' origin here — this path is the ONLY way
 * that origin can be granted, and the popover owner identity is REQUIRED.
 */
export type CreateEditPopoverSessionOptions = Omit<CreateSessionOptions, 'origin'> & { popoverOwner: string }

export interface RemoteSessionTransferPayload {
  sourceSessionId: string
  name?: string
  sessionStatus?: SessionStatus
  labels?: string[]
  permissionMode?: PermissionMode
  summary: string
}

export interface ImportRemoteSessionTransferResult {
  sessionId: string
}

export interface PermissionModeState {
  permissionMode: PermissionMode
  /** POO-565: the session-level plan-mode overlay (absent on pre-U2 callers). */
  planMode?: boolean
  previousPermissionMode?: PermissionMode
  transitionDisplay?: string
  modeVersion: number
  changedAt: string
  changedBy: 'user' | 'system' | 'restore' | 'automation' | 'unknown'
}

// ---------------------------------------------------------------------------
// Question request types (request_user_input)
// ---------------------------------------------------------------------------

/**
 * Where the current chat turn was invoked from. Only `desktop` turns register
 * the request_user_input tool; every other source fails closed. Defaults to
 * `internal` when a caller doesn't pass an explicit source.
 */
export type InvocationSource = 'desktop' | 'messaging' | 'automation' | 'headless' | 'internal'

/** A preset option within one question. */
export interface QuestionRequestOption {
  id: string
  label: string
  description: string
  /** Marks the suggested option (at most one per question). */
  recommended?: boolean
  /** Multi-select only: selecting this option clears all other selections. */
  exclusive?: boolean
}

/** One question within a question request. */
export interface QuestionRequestQuestion {
  id: string
  header: string
  question: string
  /** When true the user may select multiple options. */
  multiple?: boolean
  options: QuestionRequestOption[]
}

/**
 * A pending question request originated by the agent via request_user_input.
 * `requestId` is generated by Polo (never by the model) and is the identity
 * used for persistence, idempotency, and stale detection.
 *
 * `invocationSource` records the trusted entry capability of the turn that
 * produced the question (validated at request time by the session layer). It
 * is persisted with the pending state so the post-answer resume, its failure
 * retries, and restart recovery all re-derive the same tool visibility instead
 * of re-inferring it.
 */
export interface QuestionRequest {
  requestId: string
  sessionId: string
  createdAt: number
  questions: QuestionRequestQuestion[]
  invocationSource?: InvocationSource
  /**
   * POO-331 S3: app-issued decision request (a chat-side write tool asking the
   * user to decide in the input box). ONLY the main process writes this field
   * — a model-side `request_user_input` question NEVER carries it, and the
   * renderer cannot choose which branch a later answer takes: the durable
   * branch decision reads ONLY the persisted question. The payload is kind +
   * data (an opaque transferId, project name, manifest summary, allowed
   * option ids, follow-up specs) — execution resolves the main-process token,
   * never anything the caller sent.
   */
  appDecision?: AppDecisionRequest
}

/** The answer to a single question. */
export interface QuestionAnswer {
  questionId: string
  selectedOptionIds: string[]
  /** Free-text "Other" answer (UI-reserved `__other__` option). */
  otherText?: string
  /**
   * POO-331 S3: follow-up text for an app decision (rename's new name /
   * overwrite's change note). Only read on the persisted-appDecision branch;
   * length and requiredness are validated main-process side per the token.
   */
  text?: string
}

/** Structured answer payload delivered through respondToQuestion. */
export interface QuestionResponse {
  requestId: string
  answers: QuestionAnswer[]
}

/** User decision for a pending question: answer it or skip it. */
export type QuestionResolution =
  | { action: 'answer'; response: QuestionResponse }
  | { action: 'cancel'; requestId: string }

/**
 * Result contract for respondToQuestion:
 * - accepted / cancelled: card cleared, input restored
 * - already_answered: idempotent success, card cleared
 * - stale / session_missing: one-time notice, stale card cleared
 * - transient_failure: keep selections and allow retry
 */
export type QuestionResolutionResult =
  | { status: 'accepted' }
  | { status: 'cancelled' }
  | { status: 'already_answered' }
  | { status: 'stale' }
  | { status: 'session_missing' }
  | { status: 'transient_failure'; message: string }

// ---------------------------------------------------------------------------
// Session events (main → renderer)
// ---------------------------------------------------------------------------

/**
 * POO-177: the structured billing classification a turn-terminating
 * error/typed_error event may carry. Optional and purely additive — a
 * producer that cannot classify the failure simply omits the field, and no
 * existing field changes meaning. Only trusted structured facts ride here
 * (the server-side admission code / HTTP status); message text is never
 * reinterpreted into a billing class by either side. The renderer classifies
 * this object through the SAME recognition table as a synchronously
 * rejected send, so a blocked admission (post-persist event stream) and a
 * provider 402 (in-stream typed_error) drive the same chat-access latch a
 * pre-persist rejection already does.
 */
export interface SessionBillingErrorClassification {
  /** Server-classified billing error code (Admin runtime dialect, e.g.
   * `insufficient_credit` / `budget_exhausted` — the shared
   * INSUFFICIENT_CREDIT_ERROR_CODES table). */
  errorCode?: string
  /** Server-classified admission HTTP status (`402` payer lacks allowance,
   * `429` period quota exhausted). */
  status?: number
}

// turnId: Correlation ID from the API's message.id, groups all events in an assistant turn
export type SessionEvent =
  | { type: 'text_delta'; sessionId: string; delta: string; turnId?: string }
  | { type: 'text_complete'; sessionId: string; text: string; isIntermediate?: boolean; turnId?: string; parentToolUseId?: string; timestamp?: number; messageId?: string; /** POO-260 U-C12（批 3 复查 P1-2）：注入集随事件走——实时会话的「参考了」行不再等重载。 */ memoryReferences?: Array<{ id: string; title?: string }> }
  | { type: 'tool_start'; sessionId: string; toolName: string; toolUseId: string; toolInput: Record<string, unknown>; toolIntent?: string; toolDisplayName?: string; toolDisplayMeta?: ToolDisplayMeta; turnId?: string; parentToolUseId?: string; timestamp?: number }
  | { type: 'tool_result'; sessionId: string; toolUseId: string; toolName: string; result: string; turnId?: string; parentToolUseId?: string; isError?: boolean; timestamp?: number }
  | { type: 'error'; sessionId: string; error: string; timestamp?: number; billingClassification?: SessionBillingErrorClassification }
  | { type: 'typed_error'; sessionId: string; error: TypedError; timestamp?: number; billingClassification?: SessionBillingErrorClassification }
  | { type: 'complete'; sessionId: string; tokenUsage?: Session['tokenUsage']; hasUnread?: boolean }
  | { type: 'interrupted'; sessionId: string; message?: Message; queuedMessages?: string[] }
  // POO-479 unit 4: status gains 'continuing' (接着写 phase); info gains the
  // four turn-stop markers the renderer maps to chat.turnStop.* copy.
  // POO-481: status gains 'verifying' (正在核对是否都做到了 phase).
  | { type: 'status'; sessionId: string; message: string; statusType?: 'compacting' | 'continuing' | 'verifying' }
  | { type: 'info'; sessionId: string; message: string; statusType?: 'compaction_complete' | 'no_response' | 'turn_incomplete' | 'turn_stalled' | 'compaction_failed' | 'compaction_loop_breaker' | 'plan_no_progress' | 'plan_paused' | 'plan_completed' | 'plan_mode_declined' | 'memory_notice'; level?: 'info' | 'warning' | 'error' | 'success'; timestamp?: number; planRemaining?: number; planSummary?: import('@polo-ai/core/types').PlanMessageSummary }
  | { type: 'title_generated'; sessionId: string; title: string }
  | { type: 'title_regenerating'; sessionId: string; isRegenerating: boolean }
  | { type: 'async_operation'; sessionId: string; isOngoing: boolean }
  | { type: 'working_directory_changed'; sessionId: string; workingDirectory: string }
  | { type: 'permission_request'; sessionId: string; request: PermissionRequest }
  | { type: 'credential_request'; sessionId: string; request: CredentialRequest }
  | { type: 'permission_mode_changed'; sessionId: string; permissionMode: PermissionMode; previousPermissionMode?: PermissionMode; transitionDisplay?: string; modeVersion?: number; changedAt?: string; changedBy?: PermissionModeState['changedBy'] }
  /** POO-565: the plan-mode overlay toggled (SHIFT+TAB / accept / discard / manual off). */
  | { type: 'plan_mode_changed'; sessionId: string; planMode: boolean; changedBy?: PermissionModeState['changedBy']; changedAt?: string; modeVersion?: number }
  /** POO-565 U7 (Q20): the plan overlay was refused because the session's backend cannot host it (this release limits the new chain to the Pi backend). */
  | { type: 'plan_mode_unsupported'; sessionId: string; reason: 'backend_unsupported' }
  /** POO-565 U8 (Q22): the model asked to enter plan mode — the confirmation capsule should render. */
  | { type: 'plan_mode_request'; sessionId: string; request: { requestId: string; reason: string } }
  /** POO-565 U8 (Q22): the confirmation settled — `timeout` keeps the record (the capsule revives after a restart). */
  | { type: 'plan_mode_request_resolved'; sessionId: string; requestId: string; action: 'enter' | 'execute' | 'feedback' | 'timeout' }
  /** POO-565 U4/U5: review = 'awaiting_review' (default) or 'unattended' (nobody can review). */
  | { type: 'plan_submitted'; sessionId: string; message: Message; review?: 'awaiting_review' | 'unattended' }
  /** POO-565 U4: the plan review reached one of the three exits. `supersededMessageId` (revise only) pins the OLD plan message so the renderer marks by id, not planPath. */
  | { type: 'plan_review_resolved'; sessionId: string; action: 'accept' | 'revise' | 'discard'; planPath: string; feedback?: string; supersededMessageId?: string }
  | { type: 'sources_changed'; sessionId: string; enabledSourceSlugs: string[] }
  | { type: 'labels_changed'; sessionId: string; labels: string[] }
  | { type: 'connection_changed'; sessionId: string; connectionSlug: string; supportsBranching?: boolean }
  | { type: 'task_backgrounded'; sessionId: string; toolUseId: string; taskId: string; intent?: string; turnId?: string }
  | { type: 'shell_backgrounded'; sessionId: string; toolUseId: string; shellId: string; intent?: string; command?: string; turnId?: string }
  | { type: 'task_progress'; sessionId: string; toolUseId: string; elapsedSeconds: number; turnId?: string }
  | { type: 'task_completed'; sessionId: string; taskId: string; status: 'completed' | 'failed' | 'stopped'; outputFile?: string; summary?: string; turnId?: string }
  | { type: 'shell_killed'; sessionId: string; shellId: string }
  | { type: 'user_message'; sessionId: string; message: Message; status: 'accepted' | 'queued' | 'processing'; optimisticMessageId?: string }
  | { type: 'session_flagged'; sessionId: string }
  | { type: 'session_unflagged'; sessionId: string }
  | { type: 'session_archived'; sessionId: string }
  | { type: 'session_unarchived'; sessionId: string }
  | { type: 'name_changed'; sessionId: string; name?: string }
  | { type: 'session_model_changed'; sessionId: string; model: string | null }
  | { type: 'session_status_changed'; sessionId: string; sessionStatus: SessionStatus }
  | { type: 'session_deleted'; sessionId: string }
  | { type: 'session_created'; sessionId: string }
  | { type: 'session_shared'; sessionId: string; sharedUrl: string }
  | { type: 'session_unshared'; sessionId: string }
  | { type: 'auth_request'; sessionId: string; message: Message; request: SharedAuthRequest }
  | { type: 'auth_completed'; sessionId: string; requestId: string; success: boolean; cancelled?: boolean; error?: string }
  | { type: 'question_request'; sessionId: string; request: QuestionRequest }
  | { type: 'question_resolved'; sessionId: string; requestId: string; action: 'answer' | 'cancel' }
  | { type: 'source_activated'; sessionId: string; sourceSlug: string; originalMessage: string }
  | { type: 'usage_update'; sessionId: string; tokenUsage: { inputTokens: number; contextWindow?: number } }
  | { type: 'message_annotations_updated'; sessionId: string; messageId: string; annotations: AnnotationV1[] }
  | { type: 'goal_projection'; sessionId: string; projection: GoalProjection }
  // POO-481 U4: the session's plan (task list) projection — mirrors the goal
  // projection pipeline (monotonic per-session revision is the ONLY ordering
  // consumers may trust; late joiners pull sessions:planProjection).
  | { type: 'plan_projection'; sessionId: string; projection: PlanProjection }
  | { type: 'working_directory_error'; sessionId: string; error: string }
  // P0-2 render_ui skeleton streaming (Wave-1): partial tool input for an
  // in-flight render_ui call, so the chat can preview "building <type> —
  // <title>" skeleton cards before the tool call completes.
  //
  // RENDERER-INTERNAL CHANNEL — three hard rules (guarded by
  // genui-tool-input-delta-isolation.test.ts):
  //   1. NEVER added to the tab protocol page whitelist (PoloaiProtocolEvent
  //      union / toProtocolEvent fan-out) — same discipline as ui_state.
  //   2. NEVER persisted — no message is created, nothing enters session JSONL.
  //   3. Emitted for render_ui only, throttled (GENUI_TOOL_INPUT_DELTA_FLUSH_MS)
  //      and capped (GENUI_TOOL_INPUT_DELTA_MAX_TOTAL_CHARS); the completed
  //      tool_start/tool_result pair remains the authoritative payload path.
  | { type: 'tool_input_delta'; sessionId: string; toolUseId: string; toolName: string; delta: string; seq: number; timestamp?: number }
  // POO-330 (A4/D1-5): live copy progress for ONE path-flow attachment being
  // stream-copied into the session attachment dir by `file:storeAttachmentByPath`.
  //
  // TRANSIENT UI CHANNEL — same discipline as tool_input_delta:
  //   1. NEVER added to the tab protocol page whitelist (PoloaiProtocolEvent
  //      union / toProtocolEvent fan-out) — it is purely the composer's
  //      attachment-chip affordance.
  //   2. NEVER persisted — no message is created; a session switch does not
  //      restore it (in-flight progress is ephemeral).
  //   3. Emitted client-targeted by the store handler (first block immediate,
  //      then ≥200 ms apart, completion once), keyed by the caller-chosen
  //      `progressKey`; the store RPC's own return/rejection is the terminal
  //      signal the UI clears on.
  | { type: 'attachment_store_progress'; sessionId: string; progressKey: string; copiedBytes: number; totalBytes: number }
  // POO-332 T3 (D5): live progress for ONE chat-side upload job
  // (`upload_project_files`). TRANSIENT UI CHANNEL — the same discipline as
  // attachment_store_progress above:
  //   1. NEVER persisted — the renderer keys the latest snapshot by toolUseId.
  //   2. Emitted by the chat-transfer executor through the facade seam
  //      (status transitions forced, byte ticks ≥300 ms apart, one terminal
  //      event), at most 200 non-terminal or failed rows per event.
  //   3. `toolUseId` rides the event once the app-question landing wires it
  //      (D7 #5) — absent in the direct-execution-only batch.
  | { type: 'chat_transfer_progress'; sessionId: string; jobId: string; transferId?: string; toolUseId: string; status: string; total: number; done: number; failed: number; skipped: number; rows?: Array<{ n: string; s?: number; t: string; r?: string; b?: number }>; isTerminal: boolean }
  // POO-436: thinking-progress signal ("深度思考中 · 已 N 秒").
  //
  // TRANSIENT UI CHANNEL — same discipline as tool_input_delta:
  //   1. Content-free by contract: phase + turnId only. The Pi adapter never
  //      puts thinking text on this event (`thinking_delta` yields nothing),
  //      so no thinking content can reach the renderer, the diagnostics log
  //      or Polo's session.jsonl.
  //   2. NEVER persisted — no message is created; nothing enters session JSONL.
  //   3. `start` opens a stretch; `end` closes it. The renderer also clears on
  //      every turn-end path so a missed `end` cannot hang the timer.
  | { type: 'thinking_activity'; sessionId: string; phase: 'start' | 'end'; turnId?: string }
  // POO-450 (interface D): the assistant's `edit_file_at` turn finished on
  // this file — applied changes, refused points, deferred (courtesy queue)
  // state. TRANSIENT UI CHANNEL — the same discipline as chat_transfer_progress
  // above:
  //   1. NEVER added to the tab protocol page whitelist (PoloaiProtocolEvent
  //      union / toProtocolEvent fan-out) — guarded by the file-edit
  //      isolation test (mirrors genui-tool-input-delta-isolation).
  //   2. NEVER persisted — no message is created, nothing enters session
  //      JSONL; the durable chat record is the tool_start/tool_result pair.
  //   3. `path` is the REALPATH — the tool refuses anything but the turn's
  //      named file, so the renderer keys dispatch by it.
  //   4. POO-450 review P2: `reason` rides blocked/failed events so the
  //      failure card can say WHY (非点名文件 / 需位置授权 / 仅管理员可改 /
  //      lease-timeout); applied/partial/deferred carry none.
  //   5. POO-450 R5 H4 (G4-b): `publishOutcome` marks the fire-and-forget
  //      PROJECT publish's settled outcome as a pure RECEIPT — it rides the
  //      SAME event type (no new event, no channel-snapshot churn) with
  //      status reused 'applied' and NO card payload (changes/notDone/note/
  //      needsReply/points/rev all absent). The renderer intake treats a
  //      receipt as sync-knowledge only: never queued, never re-opens the
  //      result card, never clears the queue. Without it a trusted-side
  //      publish failure was invisible to the renderer (phase stayed idle,
  //      the 「未同步」 chip never appeared, retry only logged).
  //   6. POO-450 R7 H4: `publishedChecksumSha256` rides a `publishOutcome:
  //      'published'` receipt — the sha256 of the bytes the trusted side
  //      ACTUALLY uploaded (project-sync's publish-time digest). The
  //      renderer gates the receipt's three knowledge advances on the
  //      registry's writtenRev EQUALING this checksum: without the gate a
  //      user self-save that settled inside the receipt window was certified
  //      published by a receipt about the assistant's older bytes, and its
  //      bytes were then on no journal (the 30s debounce deduped against the
  //      false knowledge) — silently lost on the next auto-rebind. Absent on
  //      retry/conflict (nothing landed) and on the catch-path retry.
  | { type: 'file_edit_result'; sessionId: string; toolUseId: string; path: string; status: 'applied' | 'partial' | 'nothing-to-do' | 'deferred' | 'blocked' | 'failed'; reason?: string; changes?: FileEditChangeRecord[]; notDone?: FileEditNotDone[]; note?: string; needsReply?: boolean; points?: { point: string; done: number; notDone: number }[]; rev?: string; heldBy?: string; appliedAfterWait?: boolean; forkedPath?: string; publishOutcome?: 'published' | 'retry' | 'conflict'; publishedChecksumSha256?: string }
  // POO-450 (interface D): the assistant asks the sidebar to open a file
  // (`open_file_in_sidebar`, and the forkOnWrite "另出一份" hand-off). The
  // renderer routes it to the existing `browserArea.openFile`. TRANSIENT UI
  // CHANNEL — same three rules as file_edit_result above.
  | { type: 'open_file_in_sidebar'; sessionId: string; path: string; title?: string; toolUseId?: string }

// ---------------------------------------------------------------------------
// POO-332 T3: chatTransfer:cancel / chatTransfer:retry (LOCAL_ONLY,
// accept-and-return — the job table lives in the local server's memory).
// ---------------------------------------------------------------------------

/** Input of `chatTransfer:cancel` / `chatTransfer:retry`. */
export interface ChatTransferControlInput {
  sessionId: string
  /** The opaque transfer/job id (the marker payload's transferId). */
  transferId: string
}

/**
 * Result of `chatTransfer:cancel` / `chatTransfer:retry` — accept-and-return:
 * `started` means the control was ACCEPTED (the abort fired / the retry pass
 * began); it never waits for the transfer to actually stop or finish.
 * `not_found` = unknown/expired id (or out of this session's scope);
 * `not_running` = the job is not in a state that can take the control
 * (already terminal without failed rows for retry, not running for cancel).
 */
export interface ChatTransferControlResult {
  status: 'started' | 'not_found' | 'not_running'
}

/**
 * POO-450 (interface C): one file-selection reference snapshot — the
 * renderer-local `FileSelection` reduced to its wire shape (≤500 chars of
 * text). Persisted verbatim on the user message as a point-in-time snapshot;
 * later file changes never rewrite it.
 *
 * The canonical shape lives on the core Message leaf (`@polo-ai/core/types`)
 * because the user message embeds it; re-exported here so the protocol
 * barrel keeps answering `FileSelectionReference` imports (U7 renderer).
 */
export type { FileSelectionAnchor, FileSelectionReference } from '@polo-ai/core/types'

export interface SendMessageOptions {
  skillSlugs?: string[]
  badges?: ContentBadge[]
  /** POO-565 U4: marker stamped on the REVISE feedback user message linking
   *  it to the superseded plan it revises. Internal — resolved by
   *  resolvePlanReview, never sent by clients (DTO field is host-consumed). */
  planReview?: { action: 'revise'; planPath: string }
  /** POO-567 review P1-3: stamps the RESTART plan-mode continuation user
   *  message with statusType 'plan_mode_declined' so the transcript renders
   *  the declined trail line instead of a chat bubble. Internal — set only by
   *  resolvePlanModeRequest, never sent by clients (host-consumed). */
  planModeDeclined?: boolean
  /**
   * POO-565 U5 (D17): messaging turns only — whether the platform can render
   * the plan approval card (Telegram/Lark true; WeChat/WhatsApp default
   * false). Bound to the turn's processing generation; a plan submitted on a
   * non-capable messaging turn is UNATTENDED (the turn continues and the
   * channel gets the plain ready notice). Non-messaging sources ignore it.
   * Host-consumed: set by the messaging gateway, not by RPC clients.
   */
  planReviewCapable?: boolean
  optimisticMessageId?: string
  /**
   * Where this turn was invoked from. Only `desktop` turns register the
   * request_user_input tool; omitted sources fall back to `internal`
   * (fail closed).
   */
  invocationSource?: InvocationSource
  /**
   * POO-668 C1 (patch 13): pairing fact carried PER TURN — stamped by the
   * sessions:sendMessage handler from ctx.caller (host-consumed; a
   * client-supplied value is ALWAYS dropped), queued with the message and
   * bound to the turn's processing generation (ManagedSession.
   * activeTurnPairedCaller). Only meaningful when invocationSource is
   * 'headless': true = a PAIRED CLI caller (the 13 capability tools arm),
   * false = legacy-cli (no tools). Renderer/browser/remote sends are never
   * stamped (今日行为不钳制).
   */
  pairedCaller?: boolean
  /**
   * POO-668 C1 (二轮审查 P1-2): the PAIRING IDENTITY for a paired turn —
   * stamped by the sessions:sendMessage handler from ctx.caller.pairId
   * (host-consumed; a client-supplied value is ALWAYS dropped, same
   * discipline as pairedCaller), queued with the message and bound to the
   * turn's processing generation (ManagedSession.activeTurnPairId) so the
   * capability gate can re-verify the pair (status + master switch) at
   * every call. Only stamped for `paired` callers; meaningless without
   * pairedCaller=true.
   */
  pairedPairId?: string
  /**
   * Picked web element reference snapshots carried by this send (POO-135).
   * The composer's draft references ride the SEND_MESSAGE chain and are
   * persisted verbatim on the user message — a point-in-time snapshot that
   * later page changes never rewrite.
   */
  elementReferences?: WebElementReference[]
  /**
   * Resolved @ project-asset references for this turn (POO-196), persisted on
   * the user message as a point-in-time snapshot. The server resolves each
   * mention and stamps the per-reference outcome (`status` + bounded
   * `snippet`) so the renderer can show which references did not resolve
   * (adjudication D7); later asset changes never rewrite it.
   */
  projectAssetRefs?: ProjectAssetReference[]
  /**
   * Resolved project-context model context for this turn — assembled
   * server-side and staged for a ONE-SHOT injection into this turn's model
   * prompt. Internal only — never persisted, never part of the message
   * record, and a client-supplied value is always dropped.
   */
  projectModelContext?: { block: string; docs: number; bytes: number }
  /**
   * POO-134 Goal intent carried by the send. Only `start` exists: pausing,
   * resuming and ending a Goal are dedicated server commands, so a client can
   * never complete, resume or overwrite a Goal through a send. The server
   * validates the intent against the session's authoritative Goal state — a
   * start while a non-terminal Goal is present fails closed (the user ends the
   * current Goal first; a running Goal is never replaced by a new task).
   */
  goalIntent?: { action: 'start' }
  /**
   * POO-450 (U7): the point-and-say file-edit target for this turn. The
   * reminder block (`<file_edit_target>`) is assembled by SessionManager
   * (U6) and never persisted; the option itself rides the send chain only.
   */
  fileEdit?: {
    target: {
      path: string
      fileName: string
      project?: { productSpaceId: string; projectId: string; assetId: string }
    }
    forkOnWrite?: boolean
  }
  /**
   * POO-450 (U7): file-selection reference snapshots carried by this send.
   * Persisted on the user message as a point-in-time snapshot (U6 stamps the
   * field on the message record); later file changes never rewrite it.
   */
  fileSelectionReferences?: FileSelectionReference[]
}

// ---------------------------------------------------------------------------
// Session commands (consolidated operations)
// ---------------------------------------------------------------------------

export type SessionCommand =
  | { type: 'flag' }
  | { type: 'unflag' }
  | { type: 'archive' }
  | { type: 'unarchive' }
  | { type: 'rename'; name: string }
  | { type: 'setSessionStatus'; state: SessionStatus }
  | { type: 'markRead' }
  | { type: 'markUnread' }
  | { type: 'setActiveViewing'; token: string; workspaceId: string }
  /**
   * POO-467 (A5): the window/panel STOPPED looking at this session (unmount,
   * window blur, panel blur). Complements `setActiveViewing` so「正在看」
   * reflects reality — the missing half that made completed sessions ring the
   * bell as fake unread (BUG-032).
   *
   * Ownership model (dev): `token` is the session-viewing ownership token
   * minted by `setActiveViewing`; clearing only takes effect when the caller
   * still owns the view (token matches), `sessionId` identifies the session
   * whose view is being released.
   */
  | { type: 'clearActiveViewing'; sessionId: string; token: string; workspaceId: string }
  | { type: 'setPermissionMode'; mode: PermissionMode }
  /** POO-565: toggle the session plan-mode overlay (SHIFT+TAB). */
  | { type: 'setPlanMode'; value: boolean }
  /** POO-565 U4: resolve the pending plan review through one of the three exits. */
  | { type: 'resolvePlanReview'; action: 'accept' | 'revise' | 'discard'; planPath: string; feedback?: string }
  /** POO-565 U8 (Q22): resolve the pending plan-mode confirmation (capsule click). `feedback` never rides this command — a user message IS the feedback and takes the normal send path. */
  | { type: 'resolvePlanModeRequest'; requestId: string; action: 'enter' | 'execute' }
  | { type: 'setThinkingLevel'; level: ThinkingLevel }
  | { type: 'updateWorkingDirectory'; dir: string }
  | { type: 'setSources'; sourceSlugs: string[] }
  | { type: 'setLabels'; labels: string[] }
  | { type: 'showInFinder' }
  | { type: 'copyPath' }
  | { type: 'shareToViewer' }
  | { type: 'updateShare' }
  | { type: 'revokeShare' }
  | { type: 'refreshTitle' }
  | { type: 'setConnection'; connectionSlug: string }
  | { type: 'setPendingPlanExecution'; planPath: string; draftInputSnapshot?: string }
  | { type: 'markCompactionComplete' }
  | { type: 'markPendingPlanExecutionDispatched' }
  | { type: 'clearPendingPlanExecution' }
  // POO-569 B2: the approved-plan marker (compaction reinjection, D6) —
  // independent of pendingPlanExecution; see StoredSession.approvedPlan.
  | { type: 'setApprovedPlan'; planPath: string }
  | { type: 'clearApprovedPlan' }
  | { type: 'addAnnotation'; messageId: string; annotation: AnnotationV1 }
  | { type: 'removeAnnotation'; messageId: string; annotationId: string }
  | { type: 'updateAnnotation'; messageId: string; annotationId: string; patch: Partial<AnnotationV1> }
  // POO-134 Goal lifecycle. Server-authoritative: each resolves against the
  // session's persisted Goal record and the current trusted scope; unknown,
  // stale or terminal states fail closed instead of resurrecting a Goal.
  | { type: 'goalPause' }
  | { type: 'goalResume' }
  | { type: 'goalEnd' }
  // POO-481 U4: explicit resume of a paused/stopped plan (task list) — sets
  // it active, zeroes the counters, and sends the visible「继续」message.
  | { type: 'planResume' }

export interface NewChatActionParams {
  input?: string
  name?: string
}

// ---------------------------------------------------------------------------
// Permission / credential types
// ---------------------------------------------------------------------------

export type { BasePermissionRequest }

/**
 * Permission request with session context (for multi-session Electron app)
 */
export interface PermissionRequest extends BasePermissionRequest {
  sessionId: string
}

export interface PermissionResponseOptions {
  browserActionDigest?: string;
  browserActionPhase?: "awaiting_authorization" | "invalidated_before_dispatch" | "dispatched_outcome_unknown";
  rememberForMinutes?: number
  /**
   * POO-425: 「始终允许」— persists the grant to the project-level
   * remembered-grants store. Cross-version safe: only honored when the card
   * actually offered the project level (`request.grant.project === true`);
   * servers that predate this field ignore it (grant degrades to session).
   */
  persistent?: boolean
}

// Re-export for handler convenience
export type { SharedCredentialInputMode as CredentialInputMode }
export type CredentialRequest = SharedCredentialAuthRequest
export type { SharedAuthRequest as AuthRequest }

export interface CredentialResponse {
  type: 'credential'
  value?: string
  username?: string
  password?: string
  headers?: Record<string, string>
  cancelled: boolean
}

// ---------------------------------------------------------------------------
// Directory browsing types (remote mode)
// ---------------------------------------------------------------------------

/** Server-side directory listing result (for remote directory browsing). */
export interface DirectoryListingResult {
  /** Normalized absolute path of the listed directory (after resolve(), not symlink-resolved). */
  currentPath: string
  /** Parent directory path, or null if at root. */
  parentPath: string | null
  /** Pre-split breadcrumb segments for display (computed server-side). */
  breadcrumbs: Array<{ name: string; path: string }>
  /** Server platform info. */
  platform: 'win32' | 'darwin' | 'linux'
  /** Whether the server truncated the directory list for safety/performance. */
  truncated: boolean
  /** Total number of matching child directories before truncation. */
  totalEntries: number
  /** Child directory entries. */
  entries: Array<{ name: string; path: string; isSymlink: boolean }>
}

// ---------------------------------------------------------------------------
// File types
// ---------------------------------------------------------------------------

/**
 * POO-330 (D2): mimeType recorded on folder attachments — folders carry a
 * position, never a byte payload.
 */
export const FOLDER_ATTACHMENT_MIME_TYPE = 'inode/directory'

/** POO-330 (D2): the bounded folder-stats walk — at most this many files are
 * counted (server-side cap, `truncated` marks the stop). */
export const FOLDER_ATTACHMENT_MAX_FILES = 10_000

/** POO-330 (D2): folder stats snapshot carried on a staged folder attachment. */
export interface FolderStats {
  /** Regular files counted by the bounded walk (symlinks never followed). */
  fileCount: number
  /** Summed bytes of the counted files. */
  totalBytes: number
  /** True when the walk stopped at {@link FOLDER_ATTACHMENT_MAX_FILES}. */
  truncated: boolean
  /** False when the stats walk was skipped (zeros, no display data yet). */
  statsIncluded: boolean
}

export interface FileAttachment {
  type: 'image' | 'text' | 'pdf' | 'office' | 'audio' | 'unknown' | 'folder'
  path: string
  name: string
  mimeType: string
  base64?: string
  text?: string
  size: number
  thumbnailBase64?: string
  /**
   * POO-330 (D1-4): session-attachment-dir copy of a path-flow attachment.
   * Set INSTEAD of `base64` when the bytes never crossed to the renderer; the
   * server hydrates the model input from this path inside the session
   * attachment dir (see SessionManager.sendMessage). Never set by the old
   * base64 flow. FOLDER attachments (D2): `storedPath` IS the folder's
   * location — folders are never copied into the session dir.
   */
  storedPath?: string
  /** POO-330 (D2): folder attachments only — the bounded-walk stats snapshot. */
  folderStats?: FolderStats
}

// ---------------------------------------------------------------------------
// POO-330 (D1): path-based attachment channels (LOCAL_ONLY)
// ---------------------------------------------------------------------------

/** Input of `file:describeAttachment`. */
export interface DescribeAttachmentRequest {
  /** Absolute local path (OS drag-drop / file picker). */
  path: string
  /** Skip the bounded directory walk when the caller does not need stats yet. */
  includeFolderStats?: boolean
}

/**
 * Result of `file:describeAttachment` — a closed set so the renderer can gate
 * the path-based flow on `status` + `allowed` and fall back to the base64
 * flow otherwise. `allowed` mirrors `validateFilePath` (allowed dirs ∪ not on
 * the sensitive list); a thumbnail is generated for IMAGES ONLY.
 */
export type DescribeAttachmentResult =
  | { status: 'missing' }
  | {
      status: 'file'
      /** True when the path may take the path-based flow. */
      allowed: boolean
      /** Absolute local path of the file (as requested, normalized). */
      path: string
      name: string
      size: number
      mimeType: string
      type: FileAttachment['type']
      /** Small PNG preview — images only, undefined otherwise. */
      thumbnailBase64?: string
    }
  | {
      status: 'directory'
      /** True when the path may take the path-based flow. */
      allowed: boolean
      /** Absolute local path of the directory (as requested, normalized). */
      path: string
      name: string
      /**
       * Bounded walk: symlinks are never followed and at most 10,000 files
       * are counted (server-side cap). `fileCount`/`totalBytes` are 0 when
       * `statsIncluded` is false.
       */
      fileCount: number
      totalBytes: number
      /** True when the walk stopped at the file cap. */
      truncated: boolean
      statsIncluded: boolean
    }

/** Input of `file:storeAttachmentByPath` (second argument, after sessionId). */
export interface StoreAttachmentByPathInput {
  /** Absolute local path of a REGULAR file to copy into the session dir. */
  sourcePath: string
  name: string
  mimeType: string
  type: FileAttachment['type']
  /**
   * Caller-chosen key for `attachment_store_progress` events (POO-330 A4).
   * When set, the stream-copy phase of the store emits throttled progress
   * events under this key (first block immediate, then ≥200 ms apart, one
   * completion event). Omit for stores the caller does not visualize.
   */
  progressKey?: string
}

export interface SessionFile {
  name: string
  path: string
  type: 'file' | 'directory'
  size?: number
  children?: SessionFile[]
}

export interface FileSearchResult {
  name: string
  path: string
  type: 'file' | 'directory'
  relativePath: string
}

// ---------------------------------------------------------------------------
// LLM connection types
// ---------------------------------------------------------------------------

export interface LlmConnectionSetup {
  slug: string
  credential?: string
  baseUrl?: string | null
  defaultModel?: string | null
  models?: string[] | null
  piAuthProvider?: string
  modelSelectionMode?: 'automaticallySyncedFromProvider' | 'userDefined3Tier'
  /** When true, reject setup if the connection doesn't already exist (reauth guard). */
  updateOnly?: boolean
  /** Custom endpoint protocol for arbitrary OpenAI/Anthropic-compatible APIs */
  customEndpoint?: CustomEndpointConfig
  /** IAM credentials for Pi+Bedrock (piAuthProvider='amazon-bedrock') connections */
  iamCredentials?: {
    accessKeyId: string
    secretAccessKey: string
    sessionToken?: string
  }
  /** AWS region for Pi+Bedrock connections */
  awsRegion?: string
  /** Bedrock authentication method — determines auth type for Pi+Bedrock connections */
  bedrockAuthMethod?: 'iam_credentials' | 'environment'
}

export interface TestLlmConnectionParams {
  provider: 'anthropic' | 'pi'
  apiKey: string
  baseUrl?: string
  model?: string
  piAuthProvider?: string
  /** Optional custom endpoint protocol hint so setup tests mirror runtime routing */
  customEndpoint?: CustomEndpointConfig
}

export interface TestLlmConnectionResult {
  success: boolean
  error?: string
}

// ---------------------------------------------------------------------------
// Source / skill types
// ---------------------------------------------------------------------------

export interface SkillFile {
  name: string
  type: 'file' | 'directory'
  size?: number
  children?: SkillFile[]
}

export interface OAuthResult {
  success: boolean
  error?: string
}

export interface McpValidationResult {
  success: boolean
  error?: string
  tools?: string[]
}

export interface McpToolWithPermission {
  name: string
  description?: string
  allowed: boolean
}

export interface McpToolsResult {
  success: boolean
  error?: string
  tools?: McpToolWithPermission[]
}

// ---------------------------------------------------------------------------
// Search types
// ---------------------------------------------------------------------------

export interface SessionSearchMatch {
  sessionId: string
  lineNumber: number
  snippet: string
}

export interface SessionSearchResult {
  sessionId: string
  matchCount: number
  matches: SessionSearchMatch[]
}

// ---------------------------------------------------------------------------
// Session result types
// ---------------------------------------------------------------------------

export interface UnreadSummary {
  totalUnreadSessions: number
  byWorkspace: Record<string, number>
  hasUnreadByWorkspace: Record<string, boolean>
}

// ---------------------------------------------------------------------------
// POO-467 notification center (bell panel) types
// ---------------------------------------------------------------------------

/** What a notification-center row talks about. The main-process snapshot
 * produces the first five; 'running' rows are synthesized renderer-side
 * (「正在进行」 group, merged from the session metadata mirror). */
export type NotificationCenterItemKind =
  | 'permission'
  | 'question'
  | 'credential'
  | 'done'
  | 'failed'
  | 'running'

/** One row of the notification center (needs / fresh groups). */
export interface NotificationCenterItem {
  sessionId: string
  /** Hosting workspace of the session (renderer tab routing). */
  workspaceId: string
  /** POO-205: owning project when the session is project-bound. */
  projectId?: string
  /** Session title at snapshot time (panel line 1). */
  title?: string
  kind: NotificationCenterItemKind
  /** WHAT happened / what is being waited on. */
  summary: string
  /** Message the row deep links to. */
  messageId?: string
  /** When the event happened (ms epoch). */
  at: number
  /** Present on 「看过的」 rows only (ms epoch, ledger write time). */
  seenAt?: number
}

/** Aggregate answer of `sessions:getNotificationCenter`. */
export interface NotificationCenterSnapshot {
  /** 等你处理 — the session blocks on the user (red badge). */
  needs: NotificationCenterItem[]
  /** 新动态 — finished/failed while the user was not looking. */
  fresh: NotificationCenterItem[]
  /** 看过的 — seen ledger, newest first, capped (≤20 per scope). */
  seen: NotificationCenterItem[]
  /** Sessions currently processing in scope (「正在进行」 count). */
  runningCount: number
}

/** Result of `sessions:markNotificationsSeen`. */
export interface MarkNotificationsSeenResult {
  /** Session ids that actually transitioned to seen. */
  marked: string[]
}

// ---------------------------------------------------------------------------
// POO-468 reminder channels (system notification + in-app nudge)
// ---------------------------------------------------------------------------

/** POO-468: payload of `notification:nudge` — the in-app 轻提示 the renderer
 *  draws (sonner toast, N6-A) while a Polo window has focus. Copy is composed
 *  in the MAIN process (one decision point; the system notification carries
 *  the same title/body). `kind: 'needs'` covers permission/question/credential
 *  waits-on-user; 'failed' is the 没跑成 turn. 做完了 never nudges (N5-B). */
export interface NotificationNudgePayload {
  sessionId: string
  /** Message the toast deep links to (the fresh event's message id; absent
   *  on some needs rows). */
  messageId?: string
  kind: 'needs' | 'failed'
  /** Display name: the project name (registry) or the session name. */
  title: string
  /** What happened — 「等你授权：…」/「没跑成：…」 copy, UI language. */
  body: string
  /** Session title for the toast's second line (「项目 · 对话」) — the
   *  renderer's session metadata may not hold this session yet. */
  sessionName?: string
  /** POO-499 (PA-NOTIFY): set when the event is a project automation fact
   *  (final failure / consecutive-failures pause) instead of a conversation
   *  event — the toast's 去看看 opens THAT task's detail page (via the
   *  `poloai:open-project-automation` pathway) instead of a session. */
  automationId?: string
}

/** POO-468: one registry row the renderer pushes on session-metadata changes:
 *  the display names the MAIN process needs to title reminders (Q9B: title =
 *  project name). In-memory on the main side; a session not present here
 *  falls back to its session name. Review m2: pushes MERGE — a row not
 *  carried by a push is retained, so a row is only ever cleared explicitly. */
export interface SessionDisplayName {
  /** Owning project name; absent when the renderer cannot resolve one (the
   *  main side then retains the last-known value). */
  projectName?: string
  /** Session title at push time. */
  sessionName?: string
  /** Tombstone (review m2): the session was deleted — the only removal path
   *  for a registry row on the main side. */
  deleted?: boolean
}

/** `sessions:registerDisplayNames` payload: registry updates merge into the
 *  main-side map (rows without a tombstone are never dropped for going
 *  quiet). */
export type SessionDisplayNameRegistry = Record<string, SessionDisplayName>

export interface ShareResult {
  success: boolean
  url?: string
  error?: string
}

export interface RefreshTitleResult {
  success: boolean
  title?: string
  error?: string
}

// ---------------------------------------------------------------------------
// Plan types
// ---------------------------------------------------------------------------

export interface PlanStep {
  id: string
  description: string
  tools?: string[]
  status?: 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped'
}

export interface Plan {
  id: string
  title: string
  summary?: string
  steps: PlanStep[]
  questions?: string[]
  state?: 'creating' | 'refining' | 'ready' | 'executing' | 'completed' | 'cancelled'
  createdAt?: number
  updatedAt?: number
}

// ---------------------------------------------------------------------------
// System types
// ---------------------------------------------------------------------------

export interface GitBashStatus {
  found: boolean
  path: string | null
  platform: 'win32' | 'darwin' | 'linux'
}

export interface UpdateInfo {
  available: boolean
  currentVersion: string
  latestVersion: string | null
  /**
   * POO-391 U6: `'available'` means a new version was found but NOT downloaded
   * — the auto-update toggle is off, so the check ran with autoDownload:false.
   * The About page then offers「下载并安装」(update:download). `'downloading'`
   * keeps its old meaning: the current check is allowed to auto-download.
   */
  downloadState: 'idle' | 'available' | 'downloading' | 'ready' | 'installing' | 'error'
  downloadProgress: number
  error?: string
}

// ---------------------------------------------------------------------------
// Workspace types
// ---------------------------------------------------------------------------

export interface WorkspaceSettings {
  name?: string
  model?: string
  permissionMode?: PermissionMode
  /** POO-565: default plan-mode overlay for new sessions of this workspace. */
  planMode?: boolean
  cyclablePermissionModes?: PermissionMode[]
  thinkingLevel?: ThinkingLevel
  workingDirectory?: string
  localMcpEnabled?: boolean
  defaultLlmConnection?: string
  enabledSourceSlugs?: string[]
}

// ---------------------------------------------------------------------------
// Auth result types
// ---------------------------------------------------------------------------

export interface ClaudeOAuthResult {
  success: boolean
  token?: string
  error?: string
}

// ---------------------------------------------------------------------------
// Automation types
// ---------------------------------------------------------------------------

export type TestAutomationAction =
  | { type: 'prompt'; prompt: string; llmConnection?: string; model?: string; thinkingLevel?: ThinkingLevel }
  | { type: 'webhook'; url: string; method?: string; headers?: Record<string, string>; bodyFormat?: 'json' | 'form' | 'raw'; body?: unknown; captureResponse?: boolean; auth?: { type: 'basic'; username: string; password: string } | { type: 'bearer'; token: string } }

export interface TestAutomationPayload {
  workspaceId: string
  automationId?: string
  automationName?: string
  actions: TestAutomationAction[]
  permissionMode?: PermissionMode
  labels?: string[]
  /** Forwarded from the matcher; routes test-run sessions into a Telegram topic when paired. */
  telegramTopic?: string
}

export type TestAutomationActionResult =
  | { type: 'prompt'; success: boolean; stderr?: string; sessionId?: string; duration: number }
  | { type: 'webhook'; success: boolean; url: string; statusCode: number; error?: string; duration: number }

export interface TestAutomationResult {
  actions: TestAutomationActionResult[]
}

// ---------------------------------------------------------------------------
// Window types
// ---------------------------------------------------------------------------

export type WindowCloseRequestSource = 'keyboard-shortcut' | 'window-button' | 'unknown'

export interface WindowCloseRequest {
  source: WindowCloseRequestSource
}

// ---------------------------------------------------------------------------
// Browser / navigation types (data shapes used by BroadcastEventMap)
// ---------------------------------------------------------------------------

export interface BrowserInstanceInfo {
  id: string
  url: string
  title: string
  favicon: string | null
  isLoading: boolean
  canGoBack: boolean
  canGoForward: boolean
  boundSessionId: string | null
  ownerType: 'session' | 'manual'
  ownerSessionId: string | null
  isVisible: boolean
  /**
   * POO-265 U3b r1 (contract, reviewed M4): "the assistant is OPERATING this
   * tab right now" — `agentControl.active && mode === 'none'`, the same
   * predicate as the main process's `isAssistantOperating` /
   * `agentControlWantsInputLock` and the input lock. A taken-over or stopped
   * control is NOT active driving: the page is user-operable (Spec D8), so
   * renderers must not derive the 置灰/lock visuals from this flag alone.
   */
  agentControlActive: boolean
  /**
   * POO-265 U3b r1 (review M4): the raw browser-control mode while the
   * session holds the tab this turn (`'none'` operating / `'taken_over'` /
   * `'stopped'`); absent when there is no control at all. Optional so older
   * managers stay compatible — the U3a `browserArea.controlChanged` broadcast
   * carries the same transitions.
   */
  agentControlMode?: AgentBrowserControlMode
  themeColor: string | null
  /**
   * Workspace that owns this browser instance, or `null` for unbound manual
   * windows. Renderers filter the tab strip / status badge by `activeWorkspaceId`
   * so a session in workspace A doesn't see windows opened by workspace B.
   * Missing/null entries always pass the filter — this keeps older renderers
   * and main processes that pre-date the field working unchanged.
   */
  workspaceId?: string | null
  /**
   * POO-135: where the instance's page view currently lives. `popup` (the
   * default and the pre-POO-135 behavior) means the dedicated frameless
   * BrowserWindow; `embedded` means the page view is attached to the main
   * window's right sidebar; `parked` (POO-265 U1b) means an area tab's view
   * is on the parking-window sink (or detached). Optional so older managers
   * stay compatible.
   */
  hostMode?: 'popup' | 'embedded' | 'parked'
  /**
   * POO-265 U1b (decision B): tab role. `'agent'` is a session's assistant
   * tab, `'user'` is a tab the user opened. User tabs are invisible and
   * non-drivable for the assistant on both the local and the remote path.
   * Undefined on legacy instances — absent keeps the pre-U1b semantics
   * (older desktops never emit the field).
   */
  role?: 'agent' | 'user'
  /** POO-265 U1b: content kind of an area tab (file tabs load via polo-file: in U8). */
  kind?: 'web' | 'file-html'
  /**
   * POO-265 U1a review r1 M-1: whether this tab is the ACTIVE tab of its
   * area (`activateAreaTab`); the other tabs of the same area lose the
   * marker. It never gates `automaticPresentationEligible`.
   */
  activeInArea?: boolean
  /** Main window that owns sidebar presentation; absent for legacy/headless instances. */
  sidebarHostWindowId?: number
}

// ---------------------------------------------------------------------------
// Browser area (POO-265 U2) — the main-process truth of a conversation's
// browser area, mirrored by the renderer through the browserArea channels.
// ---------------------------------------------------------------------------

/** Content kind of one browser area tab. `'file-html'` tabs arrive with U8. */
export type BrowserAreaTabKind = 'web' | 'file-html' | 'canvas'

/**
 * Deterministic tab id of a conversation's canvas tab for ONE app
 * (POO-341 — one tab per app, Spec Q3-A; was `canvas:<sessionId>` with one
 * canvas app per conversation). Web / file tabs carry their BPM instance id;
 * a canvas tab has NO backing instance — its carrier is keyed by the
 * (session id, app id) pair (CanvasPopupManager) — so the id is derived.
 * Main and renderer must agree on it (close-by-id, the ⋯ menu entries, close
 * confirmations).
 */
export function browserAreaCanvasTabId(sessionId: string, appId: string): string {
  return `canvas:${sessionId}:${appId}`
}

/**
 * One tab of a browser area. `id` is the backing BrowserPaneManager instance
 * id for web / file tabs; canvas tabs use {@link browserAreaCanvasTabId}.
 */
export interface BrowserAreaTabInfo {
  id: string
  kind: BrowserAreaTabKind
  /** `'agent'` = the conversation's assistant tab; `'user'` = a user-opened tab. */
  role: 'agent' | 'user'
  title: string
  url: string
  /**
   * U5, canvas tabs ONLY: the app bundle this tab hosts (same shape as
   * `CanvasPaneApp` without the import — the carrier is created/refreshed
   * from it and the derived renderer atoms read it). Absent on web / file
   * tabs. The address bar shows 「`title` · v`version`」 read-only (Spec D1).
   */
  app?: { appId: string; title: string; indexPath: string; version?: number }
  /**
   * POO-304 (D4): the file-tab SUB-STATE — project file / fact entry /
   * missing / recovered / source-only. Absent on plain local-file tabs (the
   * pre-POO-304 viewer / rendered shape) and on web / canvas tabs.
   */
  file?: BrowserAreaTabFileInfo
  /** POO-304 (D4): the file's size in bytes, recorded by Main at tab creation (`statSync`). */
  sizeBytes?: number
}

/**
 * POO-304 (D4) — the `file` sub-state of a `kind:'file-html'` tab. Main owns
 * this truth: the sidebar and the popout window are two React roots and must
 * mirror the same identity. A project-file tab that is not yet BOUND to its
 * local copy carries the internal marker URL `polo-ref://project/<assetId>`
 * (an entry tab `polo-ref://entry/<entryId>`) — NEVER a `polo-file://` prefix
 * (`file-tab-menu-items.ts` keys the native-document distinction on it).
 */
export type BrowserAreaTabFileInfo =
  /** A project file reference (bound = `url` is the local copy's absolute path). U2 复查批二: `version`/`refVersion` are a positive integer or null — the openFile wire guard rejects everything else, so a string spelling here would compile and then die on the wire. */
  | { state: 'project'; assetId: string; productSpaceId?: string; projectId?: string; version: number | null; refVersion: number | null }
  /** A fact entry reference (read-only; `url` stays the `polo-ref://entry/…` marker in U2). */
  | { state: 'entry'; entryId: string; productSpaceId?: string; projectId?: string; version: number | null }
  /** The clicked path does not exist; `candidates` are the same-name files found in the session dir. */
  | { state: 'missing'; requestedPath: string; candidates: Array<{ path: string; dir: string }>; sessionDir: string }
  /** The clicked path was missing but exactly one same-name file in the session dir was opened instead. */
  | { state: 'recovered'; requestedPath: string }
  /** Outside the web-render scope (e.g. an out-of-scope HTML) — shown as read-only source. */
  | { state: 'source-only' }

/**
 * Recently-closed entry (per-area stack, depth 10, dies with the area).
 * Restore granularity is a REOPEN: a fresh WebContents, no page state.
 * `app` re-opens the canvas carrier (U5); file entries re-validate on
 * restore (U8 implements the validation); POO-304 (D4) reference entries
 * re-open BY REF (`missing` tabs never enter the stack at all).
 */
export interface BrowserAreaRecentlyClosedEntry {
  kind: BrowserAreaTabKind
  /** Web tabs: the full URL to reopen. */
  url?: string
  /** File tabs (U8): absolute path + file kind for re-validation. */
  path?: string
  fileKind?: string
  /** POO-304 (D4): reference tabs re-open by id (the display title rides along). */
  ref?: BrowserAreaOpenFileRef
  title?: string
  /** Canvas tabs (U5): the app bundle to re-open the carrier with. */
  app?: { appId: string; title: string; indexPath: string; version?: number }
  closedAt: number
}

/**
 * POO-265 U6: the independent-window carrier state of a popped-out area.
 * `windowId` is the carrier window's webContents id (the same id the window
 * manager keys aux windows by); `manual` distinguishes a user pop-out (the
 * 「弹出」 button / chip) from the narrow-layout AUTO pop-out — only AUTO
 * carriers are returned automatically when the shell widens past 768px
 * (Spec D7; manual ones stay). `bounds` is the carrier window's last known
 * content bounds (best-effort restore hint, not a guarantee).
 */
export interface BrowserAreaPopoutInfo {
  windowId: number
  manual: boolean
  bounds: { x: number; y: number; width: number; height: number } | null
}

/**
 * A conversation's browser area — keyed by the COMPOUND `(local workspace id,
 * session id)` so a same-id session in another workspace is a different area.
 * Both workspace ids ride every broadcast and list payload: `workspaceId` is
 * the LOCAL id (`L`), `remoteWorkspaceId` the remote mirror (`R | null`) —
 * the renderer filters on both, exactly like the browserPane stream today.
 * The key set is FIXED (asserted verbatim by browser-area-manager.test.ts).
 */
export interface BrowserAreaInfo {
  /** Local workspace id (`L`); `null` when the workspace is unknown. */
  workspaceId: string | null
  /** Remote mirror workspace id (`R`); `null` for local-only workspaces. */
  remoteWorkspaceId: string | null
  sessionId: string
  /** Ordered tabs; index 0 renders first. */
  tabs: BrowserAreaTabInfo[]
  /** Active tab id, or `null` while the area has no active tab. */
  activeTabId: string | null
  /** Collapsed right-pane state; tabs stay alive while collapsed. */
  collapsed: boolean
  /** Recently-closed stack (most recent first), depth 10. */
  recentlyClosed: BrowserAreaRecentlyClosedEntry[]
  /**
   * POO-265 U6: independent-window carrier state. `null` while the area lives
   * in the right pane; non-null while its tabs are carried by the standalone
   * window (one window per conversation, Spec D6).
   */
  popout: BrowserAreaPopoutInfo | null
  /**
   * POO-304 (D11): a one-shot 「在文件页中显示 / 在事实页打开」 request. Main
   * stamps it onto the broadcast when an openFile carried `reveal: true` (or
   * its menu action re-opened the reference); the MAIN WINDOW's resident hook
   * (`use-project-reference-reveal`) consumes a NEW nonce into the file/facts
   * jump state. Present until the next reveal replaces it — the nonce is what
   * makes a repeat click fire afresh.
   */
  revealRequest?: { kind: 'asset' | 'entry'; id: string; nonce: number }
}

// ---------------------------------------------------------------------------
// Browser area request payloads (POO-265 U2)
// ---------------------------------------------------------------------------

/** browserArea.openUrl — open a web URL in the session's area. */
export interface BrowserAreaOpenUrlRequest {
  sessionId: string
  url: string
  /** `'active'` (default) activates the tab; `'background'` only appends it. */
  activation?: 'active' | 'background'
}

/** browserArea.closeTab — close one tab (agent tabs ask for confirmation in Main). */
export interface BrowserAreaCloseTabRequest {
  sessionId: string
  tabId: string
}

/** browserArea.moveTab — reorder a tab within its area. */
export interface BrowserAreaMoveTabRequest {
  sessionId: string
  tabId: string
  /** Destination index in the tabs array (clamped to [0, tabs.length)). */
  toIndex: number
}

/**
 * browserArea.openCanvasTab (POO-265 U5; POO-341: one tab PER app) —
 * create-or-switch THAT APP's canvas tab. The renderer passes the app bundle
 * it got from the GenUI event; Main validates the bundle identity against
 * the session directory (same gate as the legacy `canvasPane.embed`).
 */
export interface BrowserAreaOpenCanvasTabRequest {
  sessionId: string
  app: { appId: string; title: string; indexPath: string; version?: number }
}

/**
 * browserArea.pinCanvasTab (POO-265 U5) — 「保存到本机」 for the app tab's
 * ⋯ menu. MAIN only performs the AUDIT leg of the existing save flow
 * (the same validation + `audit.jsonl` record as `genui.auditAppPin`);
 * install + tab open stay renderer-side (GenUiAppPinBridge) — the flow is
 * forwarded, not changed.
 */
export interface BrowserAreaPinCanvasTabRequest {
  sessionId: string
  app: { appId: string; title: string; indexPath: string; version?: number }
}

/** browserArea.setCollapsed — collapse / expand the area's right pane. */
export interface BrowserAreaSetCollapsedRequest {
  sessionId: string
  collapsed: boolean
}

/** browserArea.setAreaFocus — renderer reports focus entering / leaving the area root. */
export interface BrowserAreaSetAreaFocusRequest {
  sessionId: string
  focused: boolean
}

/** browserArea.setControlSupported — renderer reports whether it can host take-over/stop UI (U3a/U3b). */
export interface BrowserAreaSetControlSupportedRequest {
  sessionId: string
  supported: boolean
}

/** browserArea.popOut — move the session's whole area into its standalone window (POO-265 U6). */
export interface BrowserAreaPopOutRequest {
  sessionId: string
  /**
   * `true` = user action (the 「弹出」 button / the narrow-layout 「显示」 chip):
   * the carrier window may take focus. `false` = narrow-layout AUTO pop-out:
   * the carrier must NEVER steal focus (Spec D7, `showInactive` only).
   */
  manual: boolean
}

/** browserArea.returnToSidebar — move the area back from its standalone window (POO-265 U6). */
export interface BrowserAreaReturnToSidebarRequest {
  sessionId: string
}

/** browserArea.focusPopout — focus the area's standalone window (POO-265 U6, Spec D5 narrow chip). */
export interface BrowserAreaFocusPopoutRequest {
  sessionId: string
}

/**
 * browserArea.openFile (POO-265 U8, Spec D9): open a conversation file in
 * the session's area. HTML/xhtml/svg/xml become browser-rendered file tabs
 * on `polo-file:`; everything else becomes a built-in-viewer tab; out of
 * preview scope / sensitive / missing paths fall back (D2: HTML outside the
 * render scope opens as a read-only SOURCE tab instead; missing paths open a
 * 「找不到文件」 tab when the session dir is known — D3).
 *
 * POO-304 (D4): `path` and `ref` are now ALTERNATIVES (`ref` = a project-file
 * / fact-entry reference opened by id). A path may carry
 * `relativeToSession` (Main resolves it against the session dir); `ref` may
 * carry a display `title`. `reveal: true` additionally asks the MAIN window
 * to locate the reference in the files / facts page (a one-shot
 * `revealRequest` rides the area broadcast).
 */
export interface BrowserAreaOpenFileRef {
  /** Which reference family the id belongs to. */
  type: 'project-file' | 'fact-entry'
  /** Asset id (`project-file`) or entry id (`fact-entry`). */
  id: string
  /** The version the reference was made against, when known (null = latest). U2 复查批二: a positive integer or null — the openFile wire guard rejects every other shape. */
  version?: number | null
  /** POO-304 (D4/U3): the referenced version (differs from `version` once the tab re-resolved to latest). Same positive-integer-or-null contract. */
  refVersion?: number | null
  /** POO-304 (D4/U3): the owning product space, when the caller knows it. */
  productSpaceId?: string
  /** POO-304 (D4/U3): the owning project, when the caller knows it. */
  projectId?: string
}

export interface BrowserAreaOpenFileRequest {
  sessionId: string
  /** Absolute file path as offered in the conversation; REQUIRED unless `ref` is given. */
  path?: string
  /**
   * POO-366: the UNDECODED href spelling (classifier steps ③④) that `path`
   * was decoded from. Optional and backward compatible — Main retries it
   * ONLY when `path` is missing on disk (a name that really contains `%XX`
   * text), through the same preview-scope gate.
   */
  rawPath?: string
  /** `'active'` (default) activates the tab; `'background'` only appends it. */
  activation?: 'active' | 'background'
  /** POO-304 (D4): the reference target when this open is by id, not by path. */
  ref?: BrowserAreaOpenFileRef
  /** POO-304 (D4): display title for a reference tab (file name / entry title). */
  title?: string
  /** POO-304 (D4): resolve `path` relative to the session directory (Main-side, D1 step ④ fallback). */
  relativeToSession?: boolean
  /** POO-304 (D11): also request the main window to locate the reference in the files / facts page. */
  reveal?: boolean
  /**
   * POO-304 (P3 review, 窄竞态): the caller's OWN tab id — set ONLY by the
   * reference binding call (`use-project-file-source`'s bindLocalCopy). When
   * Main has already closed that tab, the completed download must NOT
   * re-open it as a fresh tab: the answer is `tab-gone`, never a new tab.
   */
  tabId?: string
}

/**
 * Why an openFile fell back to the sandbox viewer. `invalid-path` covers
 * non-absolute input; `missing` covers remote-workspace paths that do not
 * exist locally and unresolvable session paths (Spec D9 remote fallback).
 */
export type BrowserAreaOpenFileFallbackReason = 'invalid-path' | 'missing' | 'outside-scope' | 'sensitive'

/** browserArea.openFile result — the caller branches on `status`. */
export type BrowserAreaOpenFileResult =
  | { status: 'opened'; tabId: string; area: BrowserAreaInfo }
  | { status: 'fallback'; path: string; reason: BrowserAreaOpenFileFallbackReason; area: BrowserAreaInfo | null }
  /** POO-304 (P3 review): the ref+tabId binding call raced a tab close — the caller's tab is gone and nothing was (re-)opened. */
  | { status: 'tab-gone'; area: BrowserAreaInfo }

/**
 * browserArea.fileFallback (POO-265 U8): an open fell back to the sandbox
 * viewer. Broadcast to ALL renderers so an in-page trusted click (which has
 * no RPC caller) still surfaces the preview overlay.
 */
export interface BrowserAreaFileFallbackPayload {
  workspaceId: string | null
  remoteWorkspaceId: string | null
  sessionId: string
  /** Absolute path that was requested (not resolved). */
  path: string
  reason: BrowserAreaOpenFileFallbackReason
}


/**
 * POO-265 U7: a browser-area shortcut opened the find bar / asked for the
 * address bar. Broadcast to ALL renderers with BOTH workspace ids — the host
 * that actually renders the area (right pane or the U6 carrier) reacts.
 */
export interface BrowserAreaShortcutNudgePayload {
  workspaceId: string | null
  remoteWorkspaceId: string | null
  sessionId: string
}

/**
 * POO-585 (plan §2.4): a zoom shortcut fired on a `kind:'file-html'` tab that
 * hosts a BUILT-IN VIEWER (not a rendered document — `polo-file://` URLs keep
 * the existing setTabZoom page-view behavior). Same dual-id broadcast shape
 * as the shortcut nudge, plus the action; the viewer host routes it through
 * the viewer chrome registry (`registry.requestZoom(action)`).
 */
export interface BrowserAreaZoomNudgePayload {
  workspaceId: string | null
  remoteWorkspaceId: string | null
  sessionId: string
  action: 'zoomIn' | 'zoomOut' | 'zoomReset'
}

/** POO-265 U7: one findInPage result (webContents `found-in-page`). */
export interface BrowserPaneFindResultPayload {
  /** The tab (BrowserPaneManager instance) the search ran on. */
  id: string
  /** Total matches for the current query. */
  matches: number
  /** 1-based index of the currently selected match. */
  activeMatchOrdinal: number
}

/** browserArea.removed — the area no longer exists (last tab closed, session deleted, logout). */
export interface BrowserAreaRemovedPayload {
  workspaceId: string | null
  remoteWorkspaceId: string | null
  sessionId: string
}

/** browserArea.flashTab — attention ping on one tab WITHOUT switching (Spec D8 / companion default 6). */
export interface BrowserAreaFlashTabPayload {
  workspaceId: string | null
  remoteWorkspaceId: string | null
  sessionId: string
  tabId: string
}

/**
 * POO-265 U3a (decision E): the session's agent browser-control mode changed.
 * Pushed by the SERVER that hosts the session (the authority). The workspace
 * id is the one the hosting server knows for the session — the local id `L`
 * on a local server, the remote id `R` on a remote-bridged server — matching
 * the id consumers already receive on the session/event streams.
 */
export interface BrowserAreaControlChangedPayload {
  workspaceId: string
  sessionId: string
  mode: AgentBrowserControlMode
}

/**
 * POO-135: rectangle of the sidebar's page area in main-window (content)
 * coordinates, used to position an embedded browser page view.
 */
export interface BrowserEmbedBounds {
  x: number
  y: number
  width: number
  height: number
}

/**
 * POO-135: outcome of the in-page element picker. `picked` carries the
 * whitelist snapshot fields (see WebElementReference); `cancelled` covers
 * Esc, host transitions (embed/detach/hide) and navigation; `unavailable`
 * reports content the picker refuses to reference (iframe, sensitive…).
 */
export type BrowserElementPickerEvent =
  | { instanceId: string; kind: 'picked'; reference: WebElementReference }
  | { instanceId: string; kind: 'cancelled'; reason: 'user' | 'navigation' | 'host' | 'destroyed' }
  | { instanceId: string; kind: 'unavailable'; reason: 'iframe' | 'sensitive' | 'hidden' }

/**
 * product-closure U11: terminal state of a browser download, pushed to the
 * renderer so it can toast the outcome (with a reveal-in-folder action).
 * Emitted once per download, only for `completed` / `failed` — a `cancelled`
 * download was the user's own choice and stays silent. `savePath` powers the
 * reveal action; `ownerType` distinguishes the session-bound instance path
 * (`sessions/<id>/downloads/`) from a manual window's user Downloads folder,
 * though both toast the same way.
 */
export interface BrowserDownloadUiEvent {
  instanceId: string
  downloadId: string
  filename: string
  savePath: string
  state: 'completed' | 'failed'
  /** Mirrors the manager's instance ownership: session-bound vs manual window. */
  ownerType: 'session' | 'manual'
}

/**
 * POO-135 验收修复 (SB-CANVAS-OUT): where a session's canvas app currently
 * lives. `poppedOut` means the dedicated canvas BrowserWindow hosts it (the
 * sidebar shows a placeholder + return entry); a `false` broadcast — also
 * emitted when the popup window closes by any route (explicit return, the
 * system close button) — returns the canvas to the sidebar. The canvas app
 * object itself (atoms/canvas-pane.ts) never moves: the sidebar and the
 * popup are two carriers of the same logical canvas.
 */
export interface CanvasPanePopoutState {
  loadFailed?: boolean
  closed?: boolean
  sessionId: string
  poppedOut: boolean
  /** Whether the popup window is currently visible (focus/restore affordance). */
  isVisible: boolean
}

/**
 * POO-135 验收修复 (SB-CANVAS-OUT): the canvas app a sidebar tab / popup
 * window hosts. Wire payload of `canvasPane.detachToPopup` — identified by
 * its on-disk bundle (indexPath), the same shape the renderer's canvas-pane
 * atom has always carried.
 */
export interface CanvasPaneApp {
  appId: string
  title: string
  /**
   * Absolute bundle path. The pane only hosts real bundles — cards built from
   * a data: fallback have no identity and never get a canvas entry.
   */
  indexPath: string
  version?: number
}

// ---------------------------------------------------------------------------
// POO-516 V2 — first-run SETUP + 首次认识 payloads (wire shapes for the
// preferences.* / insight.* channels declared this stage). The trusted
// account×space scope is derived MAIN-side per call (deriveTrustedScopeTriple,
// same discipline as the connectors family) — no request names a scope.
// ---------------------------------------------------------------------------

/** insight:progress push payload (main → renderer). */
export type FirstInsightProgressState = 'reading' | 'thinking' | 'done' | 'capped' | 'empty' | 'failed'

export interface FirstInsightProgress {
  state: FirstInsightProgressState
  /**
   * Which data source the progress describes (e.g. 'feishu') — present while
   * reading/thinking, absent on terminal pushes without a single source.
   */
  source?: string
}

/**
 * insight:start answer. V2 ships the channel as a PLACEHOLDER (the engine
 * arrives with V13): it accepts and reports `started: false` with
 * `unsupported: true` so an early renderer call degrades honestly instead of
 * hanging.
 */
export interface FirstInsightStartResult {
  started: boolean
  unsupported?: boolean
}

export interface FirstInsightCancelResult {
  cancelled: boolean
}

// ---------------------------------------------------------------------------
// POO-514 V2 — messaging connector pin payloads (channels + routing land
// this stage; the handlers arrive with V8)
// ---------------------------------------------------------------------------

/** One pinned channel row of messaging:listConnectorPins. */
export interface MessagingConnectorPin {
  sessionId: string
  /** 'lark' | 'wechat' | 'wecom' — the managed platforms. */
  platform: string
  /** Platform-side channel display name, best-effort. */
  channelName?: string
  /** Epoch millis of the pin. */
  pinnedAt: number
}

/** messaging:pinConnectorChannel request — pin the platform's channel to the session. */
export interface MessagingPinConnectorChannelRequest {
  sessionId: string
  platform: string
}

/** messaging:unpinConnectorChannel request — lift the pin from this platform's channel. */
export interface MessagingUnpinConnectorChannelRequest {
  platform: string
}

/** messaging:listConnectorPins answer. */
export interface MessagingConnectorPinsResult {
  pins: MessagingConnectorPin[]
}

export interface DeepLinkNavigation {
  view?: string
  tabType?: string
  tabParams?: Record<string, string>
  action?: string
  actionParams?: Record<string, string>
  callbackId?: string
  /** Opaque organization invitation/public-join token from poloai://join/<token>. */
  joinToken?: string
  /** ProductSpace list refresh signal from poloai://product-spaces/refresh. */
  productSpaceRefresh?: true
  /**
   * POO-433 (BUG-002): where the URL entered main. `'internal'` = the app's
   * own assembled link (openUrl's opt-in `{ origin: 'internal' }`); every
   * other entry into main defaults to `'external'` — the renderer reads this
   * to clamp the effective session permission for external new-session links
   * without an explicit mode (the app's default, when it is full access, is
   * downgraded to `ask`). Internal IPC field, optional: a payload without it
   * is treated as `'external'` (fail safe).
   */
  origin?: 'external' | 'internal'
}

// ---------------------------------------------------------------------------
// poloai:// bidirectional Web App protocol
// ---------------------------------------------------------------------------

export const POLOAI_CALLBACK_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/

export function isValidPoloaiCallbackId(value: unknown): value is string {
  return typeof value === 'string' && POLOAI_CALLBACK_ID_PATTERN.test(value)
}

export type PoloaiProtocolErrorCode =
  | 'invalid_action'
  | 'session_not_found'
  | 'not_authorized'
  | 'internal_error'
  // POO-103 ui-event loop (proposal §7.3): the six-step host validation maps
  // every rejection onto one of these codes over the existing poloai:error
  // channel — a canvas card always learns WHY its event was dropped.
  | 'invalid_payload'
  | 'card_not_registered'
  | 'capability_denied'
  | 'payload_too_large'
  | 'rate_limited'
  // POO-433 (BUG-002): the action was accepted but cannot produce a session in
  // this space — e.g. `new-session` in a committed space with no accessible
  // project. Distinct from `invalid_action` (bad request) and from
  // `internal_error` (something threw): the routing itself worked.
  | 'action_unavailable'

export interface PoloaiProtocolError {
  code: PoloaiProtocolErrorCode
  message: string
}

/**
 * POO-433 (BUG-002): terminal ack status for an action that was ACCEPTED but
 * will not create a session. `awaiting_user` means the input was placed (e.g.
 * the committed-space project composer) and no session — therefore no further
 * `poloai:event` stream — will ever exist for this callbackId.
 */
export type DeepLinkActionAwaitStatus = 'awaiting_user'

export interface DeepLinkActionResult {
  callbackId: string
  sessionId?: string
  status?: DeepLinkActionAwaitStatus
  error?: PoloaiProtocolError
}

export interface PoloaiProtocolEvent {
  type:
    | 'text_delta'
    | 'text_complete'
    | 'tool_start'
    | 'tool_result'
    | 'complete'
    | 'error'
    | 'interrupted'
    // POO-103: private widget state pushed back to exactly the card that sent
    // the ui-event (never broadcast — the SessionEvent union has no ui_state,
    // so handleSessionEvent can never leak one to other protocol pages).
    | 'ui_state'
  sessionId: string
  delta?: string
  text?: string
  toolName?: string
  error?: string
  /** ui_state: the card that owns this state snapshot. */
  cardId?: string
  /** ui_state: the app-declared privateState payload, card-local only. */
  state?: unknown
  /** ui_state: whether the paired modelContext exceeded the 2KB cap and was truncated. */
  modelContextTruncated?: boolean
}

export interface PoloaiProtocolMessage {
  type: 'poloai:ack' | 'poloai:event' | 'poloai:error'
  callbackId: string
  result?: { sessionId?: string; eventId?: string; status?: DeepLinkActionAwaitStatus }
  event?: PoloaiProtocolEvent
  error?: PoloaiProtocolError
}

// ---------------------------------------------------------------------------
// poloai://action/ui-event — GenUI canvas card event loop (POO-103)
// ---------------------------------------------------------------------------

/** Deep-link action name: poloai://action/ui-event/{sessionId}. */
export const GENUI_UI_EVENT_ACTION = 'ui-event'

/** Event types a canvas card may send; anything else is invalid_payload. */
export const GENUI_UI_EVENT_TYPES = ['button-click', 'value-change', 'submit'] as const
export type GenUiUiEventType = (typeof GENUI_UI_EVENT_TYPES)[number]

/** Hard cap on the inline `payload` URL parameter (UTF-8 bytes). */
export const GENUI_UI_EVENT_MAX_PAYLOAD_BYTES = 8 * 1024
/** Hard cap on a payloadSrc file read (UTF-8 bytes) — big objects live in data/. */
export const GENUI_UI_EVENT_MAX_PAYLOAD_SRC_BYTES = 1024 * 1024
/**
 * Hard cap on the modelContext segment injected into the next turn's context
 * (UTF-8 bytes, truncated — never rejected — per proposal §8 GENUI-09).
 */
export const GENUI_MODEL_CONTEXT_MAX_BYTES = 2048
/** Bounded per-session queue of pending GenUI model-context injections. */
export const GENUI_MODEL_CONTEXT_MAX_QUEUE = 8
/**
 * Per-card sliding-window rate limit: at most this many ui-events per second
 * (proposal §7.2 step 6); excess events are rate_limited.
 */
export const GENUI_UI_EVENT_RATE_LIMIT = 10
export const GENUI_UI_EVENT_RATE_WINDOW_MS = 1000

/**
 * The `<meta name="polo-bridge-capabilities" content="…">` declaration a
 * generate_app bundle uses to opt into host bridge features. Mechanism per
 * ADR-0020 (mount-time issuance, invalidated when the document changes) —
 * NOT its Catalog trust root: the declaration is read by Main from the exact
 * document the guest attaches with, so a stale or forged renderer claim can
 * never broaden it.
 */
export const GENUI_BRIDGE_CAPABILITIES_META_NAME = 'polo-bridge-capabilities'
/** The only bridge capability defined so far. Unknown tokens fail closed. */
export const GENUI_BRIDGE_CAPABILITY_UI_EVENT = 'ui-event'
export const GENUI_BRIDGE_CAPABILITIES = [GENUI_BRIDGE_CAPABILITY_UI_EVENT] as const

// ---------------------------------------------------------------------------
// P1-3 canvas app data channel — `<meta name="polo-app-data" content="…">`
// ---------------------------------------------------------------------------

/**
 * The `<meta name="polo-app-data" content="data/state.json">` declaration a
 * generate_app bundle uses to declare its mutable-state JSON files (P1-3).
 * Paths are relative to the session data/ directory. Main reads the meta from
 * the exact attached document (same issue-at-mount discipline as the bridge
 * capabilities above — no manifest trust root) and pushes the file contents
 * to the mounted card as ui_state; `update_app_data` iterates the same files.
 */
export const GENUI_APP_DATA_META_NAME = 'polo-app-data'
/** Hard cap on declared data files per card — a card cannot farm watchers. */
export const GENUI_APP_DATA_MAX_FILES_PER_CARD = 3
/**
 * Hard cap on one declared data file read/write (UTF-8 bytes). Mirrors the
 * payloadSrc confinement (big objects live in data/; the ui_state channel
 * stays bounded). session-tools-core pins the same value for the
 * update_app_data write cap — the parity guard lives in the shared-side test.
 */
export const GENUI_APP_DATA_MAX_FILE_BYTES = GENUI_UI_EVENT_MAX_PAYLOAD_SRC_BYTES
/** Max characters of one declared path token (mirrors payloadSrc's bound). */
export const GENUI_APP_DATA_MAX_SRC_LENGTH = 1024
/** P2-1: minimum quiet period before a data-file change is pushed to the card. */
export const GENUI_APP_DATA_WATCH_DEBOUNCE_MS = 1000

/**
 * Parse a Main-extracted `polo-app-data` meta content value into the declared
 * data file paths. Tokens are whitespace/comma separated (same grammar as the
 * bridge capabilities meta), deduped, and capped at
 * GENUI_APP_DATA_MAX_FILES_PER_CARD — a declaration above the cap keeps its
 * first entries and drops the rest (fail closed, never grows unbounded).
 * Malformed tokens (empty, NUL, over-length) are dropped.
 */
export function parseGenUiAppDataDeclaration(content: string | undefined | null): string[] {
  if (typeof content !== 'string') return []
  // Fail closed on NUL: it can never legitimately appear in a real attribute
  // value, so a content that carries one is malformed as a whole — the whole
  // declaration is voided instead of being split into plausible halves.
  if (content.includes('\0')) return []
  const tokens = content.split(/[\s,]+/).filter(Boolean)
  const seen = new Set<string>()
  for (const token of tokens) {
    if (token.length > GENUI_APP_DATA_MAX_SRC_LENGTH) continue
    if (token.includes('\0')) continue
    seen.add(token)
    if (seen.size >= GENUI_APP_DATA_MAX_FILES_PER_CARD) break
  }
  return [...seen]
}

// ---------------------------------------------------------------------------
// P0-2 render_ui skeleton streaming — emission parameters
// ---------------------------------------------------------------------------

/**
 * Minimum interval between two tool_input_delta emissions for the same
 * toolUseId (renderer-internal channel — see the SessionEvent comment).
 */
export const GENUI_TOOL_INPUT_DELTA_FLUSH_MS = 250

/**
 * Cap on tool_input_delta emission per toolUseId: once the emitter has
 * RECEIVED this many input characters for the call, it flushes what is
 * buffered and goes silent (the completed tool call remains the authoritative
 * payload path). Not a byte-exact output guarantee — the final flush at the
 * threshold carries everything accumulated since the previous flush, so the
 * emitted total may overshoot by up to one buffered chunk.
 */
export const GENUI_TOOL_INPUT_DELTA_MAX_TOTAL_CHARS = 8192

/** Strict cardId shape shared by the registry, the deep link and the renderer. */
export const GENUI_UI_CARD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export function isValidGenUiUiCardId(value: unknown): value is string {
  return typeof value === 'string' && GENUI_UI_CARD_ID_PATTERN.test(value)
}

export function isValidGenUiUiEventType(value: unknown): value is GenUiUiEventType {
  return typeof value === 'string' && (GENUI_UI_EVENT_TYPES as readonly string[]).includes(value)
}

/**
 * UTF-8-safe truncation for modelContext injection: cuts at a code-point
 * boundary (never mid-surrogate) and reports whether anything was dropped.
 * A context at or under the cap is returned untouched with truncated=false.
 */
export function truncateGenUiModelContext(
  context: string,
  maxBytes = GENUI_MODEL_CONTEXT_MAX_BYTES,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(context, 'utf8') <= maxBytes) {
    return { text: context, truncated: false }
  }
  let low = 0
  let high = context.length
  // Binary search the longest prefix that fits; adding one char at a time
  // would be O(n·m) on pathological multi-byte input.
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(context.slice(0, mid), 'utf8') <= maxBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  // `low` is the longest fitting char count; drop a trailing lone surrogate
  // half if the cut landed between a surrogate pair.
  let cut = low
  const tail = context.charCodeAt(cut - 1)
  if (tail >= 0xd800 && tail <= 0xdbff) cut -= 1
  return { text: context.slice(0, cut), truncated: true }
}

/**
 * Parse a Main-extracted `polo-bridge-capabilities` meta content value into
 * the known capability set. Unknown tokens are dropped (fail closed), not
 * carried — a future capability must be added here before a bundle can use it.
 */
export function parseGenUiBridgeCapabilities(content: string | undefined | null): string[] {
  if (typeof content !== 'string') return []
  const tokens = content.split(/[\s,]+/).filter(Boolean)
  const known = new Set<string>(GENUI_BRIDGE_CAPABILITIES)
  return [...new Set(tokens)].filter(token => known.has(token))
}

// ---------------------------------------------------------------------------
// poloai://circle-return — F1 versioned web→desktop return target protocol
// (POO-70 B1, P70-RETURN-BRIDGE-02/03)
//
// Wire format (implementation plan, bound here and in the F1 contract
// docs/client-journey-review/development-plan/member-circle-contract.json —
// NOT an existing provider fact, see G6):
//   poloai://circle-return?v=1&circleId=<uuid>&membershipId=<uuid>&orderId=<uuid>
// The three ids are optional but at least one must be present. The provider
// (POL-114) has not adopted this yet — until then the ONLY provider link is
// the parameter-less legacy launch entry polo://open, which is handled as a
// no-target launch and never guessed into an order/circle.
// ---------------------------------------------------------------------------

/** Wire protocol version. Links advertising a different version fail closed. */
export const CIRCLE_RETURN_PROTOCOL_VERSION = 1 as const

/** The only host that carries a circle-return target. */
export const CIRCLE_RETURN_DEEP_LINK_HOST = 'circle-return' as const

/**
 * Legacy published launch entry scheme (public-circle provider, F1 G6):
 * `polo://open` — scheme mismatch with the registered `poloai`, no params.
 * Registered best-effort for launch compatibility ONLY; it never carries a
 * return target.
 */
export const LEGACY_OPEN_DEEP_LINK_SCHEME = 'polo' as const

/** The only host accepted under the legacy scheme. */
export const LEGACY_OPEN_DEEP_LINK_HOST = 'open' as const

const POLO_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Strict UUID validation for circle-return target ids (fail closed). */
export function isValidPoloUuid(value: unknown): value is string {
  return typeof value === 'string' && POLO_UUID_PATTERN.test(value)
}

/**
 * The navigation target carried by a circle-return link. Ids only ADDRESS a
 * page — this is never an authorization, membership evidence or an order
 * receipt. Consumers re-verify every object/permission through the C1
 * memberCircles trusted bridge before rendering anything.
 */
export interface CircleReturnTargetIds {
  circleId?: string
  membershipId?: string
  orderId?: string
}

/**
 * A single pending web→desktop return candidate held by the Main process.
 * `candidateId` is Main-generated and is the dedup/consume handle for both
 * the typed event and the get/ack/cancel RPCs.
 */
export interface CircleReturnCandidate {
  candidateId: string
  protocolVersion: number
  target: CircleReturnTargetIds
  /** ISO timestamp of when Main recorded the candidate. */
  createdAt: string
}

/**
 * Result of circleReturn.getPending(). Delivery is gated on the trusted
 * account mirror: `unavailable` (startup not settled) never delivers and
 * never mutates; a signed-out viewer gets `none` (an account-bound candidate
 * is cleared — logout cleanup — while a pre-login candidate is retained for
 * delivery after the pending login verification).
 */
export type CircleReturnPendingState =
  | { status: 'pending'; candidate: CircleReturnCandidate }
  | { status: 'none' }
  | { status: 'unavailable'; reason: 'session_unavailable' }

export type CircleReturnAckResult =
  | { status: 'acked' }
  | { status: 'not_found' }

export type CircleReturnCancelResult =
  | { status: 'cancelled' }
  | { status: 'not_found' }

// ─────────────────────────────────────────────────────────────────────────────
// POO-117 P117-05/P117-07 — new-main-window outcome
// ─────────────────────────────────────────────────────────────────────────────

/** Product identity inherited by a main window, distinct from its runtime workspace. */
export interface WorkbenchWindowContext {
  accountId: string
  productSpaceId: string
}

/** Where a new-main-window request originated. */
export type NewWindowRequestSource = 'renderer' | 'native_menu' | 'webview_shortcut'

/** Why a new-main-window request did not produce a visible window. */
export type NewWindowFailureReason =
  | 'window_manager_missing'
  | 'workspace_unresolved'
  | 'create_failed'
  | 'show_timeout'
  | 'scope_unavailable'
  | 'show_failed'
