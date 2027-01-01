/**
 * Event Processor Types
 *
 * Defines the state and event types for the centralized event processor.
 * All agent events flow through a single pure function for consistent state transitions.
 */

import type { Session, Message, PermissionRequest, CredentialRequest, TypedError, PermissionMode, SessionStatus, AuthRequest, ToolDisplayMeta, QuestionRequest, GoalProjection, PlanProjection } from '../../shared/types'

/**
 * Streaming state for a session - replaces streamingTextRef
 */
export interface StreamingState {
  content: string
  turnId?: string
  parentToolUseId?: string
}

/**
 * Complete state for a session - combines session + streaming
 */
export interface SessionState {
  session: Session
  streaming: StreamingState | null
  /**
   * POO-421: transient, renderer-only pointer to the assistant message a user
   * Stop JUST finalized (set by `handleInterrupted` for the last assistant
   * message it settles). The main process flushes its pending delta batch
   * right AFTER the terminal `interrupted` + `complete` events, so the first
   * straggler `text_delta` must append to THAT message instead of spawning a
   * stray fragment card. `handleTextDelta` consumes it only within
   * LATE_DELTA_WINDOW_MS and only on an exact message-id + turnId match.
   * Transient renderer state only — never persisted, never transmitted.
   */
  lateDeltaTarget?: {
    messageId: string
    turnId: string | undefined
    at: number
  }
}

/**
 * Text delta event - streaming text content
 */
export interface TextDeltaEvent {
  type: 'text_delta'
  sessionId: string
  delta: string
  turnId?: string
}

/**
 * Text complete event - finalizes streaming text
 */
export interface TextCompleteEvent {
  type: 'text_complete'
  sessionId: string
  text: string
  turnId?: string
  isIntermediate?: boolean
  parentToolUseId?: string
  /** Timestamp from main process for consistent ordering with session.jsonl */
  timestamp?: number
  /** Authoritative message ID from main process for persistence/branching parity */
  messageId?: string
  /** POO-260 U-C12（批 3 复查 P1-2）：注入集随事件走（server 盖在最终答复消息上）。 */
  memoryReferences?: Array<{ id: string; title?: string }>
}

/**
 * Tool start event - begins tool execution
 * Field names match SessionEvent from shared/types.ts
 */
export interface ToolStartEvent {
  type: 'tool_start'
  sessionId: string
  toolUseId: string
  toolName: string
  toolInput?: Record<string, unknown>
  /** Timestamp from main process for consistent ordering */
  timestamp?: number
  turnId?: string
  parentToolUseId?: string
  toolIntent?: string
  toolDisplayName?: string
  /** Tool display metadata with base64-encoded icon for viewer compatibility */
  toolDisplayMeta?: ToolDisplayMeta
}

/**
 * Tool result event - completes tool execution
 */
export interface ToolResultEvent {
  type: 'tool_result'
  sessionId: string
  toolUseId: string
  toolName?: string
  result: string
  isError?: boolean
  turnId?: string
  parentToolUseId?: string
  /** Timestamp from main process for consistent ordering */
  timestamp?: number
}

/**
 * Complete event - agent loop finished
 */
export interface CompleteEvent {
  type: 'complete'
  sessionId: string
  tokenUsage?: Session['tokenUsage']
  /** Explicit unread flag - set by main process based on viewing state */
  hasUnread?: boolean
}

/**
 * Error event - agent error occurred
 */
export interface ErrorEvent {
  type: 'error'
  sessionId: string
  error: string
  code?: string
  title?: string
  details?: string
  original?: string
  /** Timestamp from main process for consistent ordering */
  timestamp?: number
}

/**
 * Permission request event
 * Matches SessionEvent shape from shared/types.ts
 */
export interface PermissionRequestEvent {
  type: 'permission_request'
  sessionId: string
  request: PermissionRequest
}

/**
 * Sources changed event
 */
export interface SourcesChangedEvent {
  type: 'sources_changed'
  sessionId: string
  enabledSourceSlugs: string[]
}

/**
 * Labels changed event
 */
export interface LabelsChangedEvent {
  type: 'labels_changed'
  sessionId: string
  labels: string[]
}

/**
 * Todo state changed event (external metadata change or agent tool)
 */
export interface SessionStatusChangedEvent {
  type: 'session_status_changed'
  sessionId: string
  sessionStatus?: string
}

/**
 * Session flagged/unflagged events (external metadata change)
 */
export interface SessionFlaggedEvent {
  type: 'session_flagged'
  sessionId: string
}

export interface SessionUnflaggedEvent {
  type: 'session_unflagged'
  sessionId: string
}

/**
 * Session archived/unarchived events (external metadata change)
 */
export interface SessionArchivedEvent {
  type: 'session_archived'
  sessionId: string
}

export interface SessionUnarchivedEvent {
  type: 'session_unarchived'
  sessionId: string
}

/**
 * Session name changed event (external metadata change)
 */
export interface NameChangedEvent {
  type: 'name_changed'
  sessionId: string
  name?: string
}

/**
 * Plan submitted event
 */
export interface PlanSubmittedEvent {
  type: 'plan_submitted'
  sessionId: string
  message: Message
}

/**
 * Typed error event
 */
export interface TypedErrorEvent {
  type: 'typed_error'
  sessionId: string
  error: TypedError
  /** Timestamp from main process for consistent ordering */
  timestamp?: number
}

/**
 * Status event
 */
export interface StatusEvent {
  type: 'status'
  sessionId: string
  message: string
  // POO-479 unit 4: 'continuing' = the 接着写 phase (worker continuation).
  // POO-481 U2: accepts 'verifying' (protocol widening only — handlers keep
  // treating unknown phases as the default status line until U7).
  statusType?: 'compacting' | 'continuing' | 'verifying'
  /** Timestamp from main process for consistent ordering */
  timestamp?: number
}

/**
 * Info event
 */
export interface InfoEvent {
  type: 'info'
  sessionId: string
  message: string
  // POO-479 unit 4: the four turn-stop markers map to chat.turnStop.* copy.
  // POO-481 U7: the three plan info markers join — the appended info message
  // carries planRemaining (the note's second line) / planSummary (the
  // plan_completed fold) verbatim onto the stored Message.
  // POO-567 review P1-3: 'plan_mode_declined' rides the info event to live
  // sessions; POO-569 B4 adds 'compaction_loop_breaker'.
  statusType?: 'compaction_complete' | 'no_response' | 'turn_incomplete' | 'turn_stalled' | 'compaction_failed' | 'compaction_loop_breaker'
    | 'plan_no_progress' | 'plan_paused' | 'plan_completed' | 'plan_mode_declined' | 'memory_notice'
  level?: 'info' | 'warning' | 'error' | 'success'
  /** POO-481 U7: remaining (non-completed) step count at note time. */
  planRemaining?: number
  /** POO-481 U7: the finished-list snapshot a plan_completed row folds out to. */
  planSummary?: import('@polo-ai/core/types').PlanMessageSummary
  /** Timestamp from main process for consistent ordering */
  timestamp?: number
}

/**
 * Interrupted event
 */
export interface InterruptedEvent {
  type: 'interrupted'
  sessionId: string
  message?: Message
  /** Messages that were queued but not processed — should be restored to input field */
  queuedMessages?: string[]
}

/**
 * POO-436: content-free thinking-progress signal ("深度思考中 · 已 N 秒").
 * Carries phase + turnId only — NEVER thinking text (the Pi adapter emits
 * nothing for thinking_delta). Transient UI channel: never persisted.
 */
export interface ThinkingActivityEvent {
  type: 'thinking_activity'
  sessionId: string
  phase: 'start' | 'end'
  turnId?: string
}

/**
 * Title generated event
 */
export interface TitleGeneratedEvent {
  type: 'title_generated'
  sessionId: string
  title: string
  preview?: string  // First user message preview for sidebar fallback
}

/**
 * Title regenerating event - indicates title regeneration has started/finished
 * Used to show shimmer effect on title during regeneration
 * @deprecated Use AsyncOperationEvent instead
 */
export interface TitleRegeneratingEvent {
  type: 'title_regenerating'
  sessionId: string
  isRegenerating: boolean
}

/**
 * Generic async operation state event
 * Used to show shimmer effect during any async operation (sharing, updating, revoking, title regeneration)
 */
export interface AsyncOperationEvent {
  type: 'async_operation'
  sessionId: string
  isOngoing: boolean
}

/**
 * Working directory changed event (user-initiated via UI)
 */
export interface WorkingDirectoryChangedEvent {
  type: 'working_directory_changed'
  sessionId: string
  workingDirectory: string
}

/**
 * Working directory error event - server rejected the path (cross-platform, not found, etc.)
 */
export interface WorkingDirectoryErrorEvent {
  type: 'working_directory_error'
  sessionId: string
  error: string
}

/**
 * Permission mode changed event
 */
export interface PermissionModeChangedEvent {
  type: 'permission_mode_changed'
  sessionId: string
  permissionMode: PermissionMode
  previousPermissionMode?: PermissionMode
  transitionDisplay?: string
  modeVersion?: number
  changedAt?: string
  changedBy?: 'user' | 'system' | 'restore' | 'automation' | 'unknown'
}

/**
 * POO-565: the session-level plan-mode overlay toggled (SHIFT+TAB / accept /
 * discard / manual off). Mirrors PermissionModeChangedEvent's shape minus the
 * base-mode fields.
 */
/**
 * POO-565 U4: the pending plan review reached one of the three exits.
 * `supersededMessageId` (revise only) pins the OLD plan message by id — the
 * revise turn may resubmit the same planPath, so planPath matching would
 * mislabel the NEW awaiting plan as superseded.
 */
export interface PlanReviewResolvedEvent {
  type: 'plan_review_resolved'
  sessionId: string
  action: 'accept' | 'revise' | 'discard'
  planPath: string
  feedback?: string
  supersededMessageId?: string
}

export interface PlanModeChangedEvent {
  type: 'plan_mode_changed'
  sessionId: string
  planMode: boolean
  modeVersion?: number
  changedAt?: string
  changedBy?: 'user' | 'system' | 'restore' | 'automation' | 'unknown'
}

/** POO-565 U7 (Q20): the plan overlay was refused — the backend cannot host it. */
export interface PlanModeUnsupportedEvent {
  type: 'plan_mode_unsupported'
  sessionId: string
  reason: 'backend_unsupported'
}

/**
 * POO-567 (D4/Q7-C): the model proactively requested plan mode — the
 * confirmation capsule data. At most one live request per session; the
 * persisted record rides Session.pendingPlanModeRequest for restart recovery.
 */
export interface PlanModeRequestEvent {
  type: 'plan_mode_request'
  sessionId: string
  request: { requestId: string; reason: string }
}

/**
 * POO-567 (Q22): a plan-mode request reached an outcome. `enter`/`execute`
 * are the capsule clicks; `feedback` = the user sent a message instead;
 * `timeout` = the wait window closed (the record persists for restart).
 */
export interface PlanModeRequestResolvedEvent {
  type: 'plan_mode_request_resolved'
  sessionId: string
  requestId: string
  action: 'enter' | 'execute' | 'feedback' | 'timeout'
}

/**
 * Session model changed event
 */
export interface SessionModelChangedEvent {
  type: 'session_model_changed'
  sessionId: string
  model: string | null
}

/**
 * LLM connection changed event - syncs session.llmConnection to renderer
 */
export interface LLMConnectionChangedEvent {
  type: 'connection_changed'
  sessionId: string
  connectionSlug: string
  supportsBranching?: boolean
}

/**
 * Credential request event - prompts user for credentials
 */
export interface CredentialRequestEvent {
  type: 'credential_request'
  sessionId: string
  request: CredentialRequest
}

/**
 * Task backgrounded event - background agent started
 */
export interface TaskBackgroundedEvent {
  type: 'task_backgrounded'
  sessionId: string
  toolUseId: string
  taskId: string
  intent?: string
  turnId?: string
}

/**
 * Shell backgrounded event - background bash shell started
 */
export interface ShellBackgroundedEvent {
  type: 'shell_backgrounded'
  sessionId: string
  toolUseId: string
  shellId: string
  intent?: string
  turnId?: string
}

/**
 * Task progress event - live progress updates for background tasks
 */
export interface TaskProgressEvent {
  type: 'task_progress'
  sessionId: string
  toolUseId: string
  elapsedSeconds: number
  turnId?: string
}

/**
 * Task completed event - background task finished execution
 * Updates the tool message status and result when a background task completes.
 */
export interface TaskCompletedEvent {
  type: 'task_completed'
  sessionId: string
  taskId: string
  status: 'completed' | 'failed' | 'stopped'
  outputFile?: string
  summary?: string
  turnId?: string
}

/**
 * User message event - backend confirmation of optimistic user message
 * Used for optimistic UI: frontend shows message immediately,
 * backend confirms/updates status via this event
 */
export interface UserMessageEvent {
  type: 'user_message'
  sessionId: string
  message: Message
  status: 'accepted' | 'queued' | 'processing'
  /** Frontend's optimistic message ID for reliable matching */
  optimisticMessageId?: string
}

/**
 * Message annotation update event
 */
export interface MessageAnnotationsUpdatedEvent {
  type: 'message_annotations_updated'
  sessionId: string
  messageId: string
  annotations: NonNullable<Message['annotations']>
}

/**
 * Session shared event - session was shared to viewer
 */
export interface SessionSharedEvent {
  type: 'session_shared'
  sessionId: string
  sharedUrl: string
}

/**
 * Session unshared event - session share was revoked
 */
export interface SessionUnsharedEvent {
  type: 'session_unshared'
  sessionId: string
}

/**
 * Auth request event - unified auth flow (credential or OAuth)
 * Adds auth-request message to session and displays inline auth UI
 */
export interface AuthRequestEvent {
  type: 'auth_request'
  sessionId: string
  message: Message
  request: AuthRequest
}

/**
 * Auth completed event - auth request was completed (success, failure, or cancelled)
 * Updates the auth-request message status
 */
export interface AuthCompletedEvent {
  type: 'auth_completed'
  sessionId: string
  requestId: string
  success: boolean
  cancelled?: boolean
  error?: string
}

/**
 * Source activated event - a source was auto-activated mid-turn.
 * The server owns the auto-retry; renderers should treat this as UI feedback only.
 */
export interface SourceActivatedEvent {
  type: 'source_activated'
  sessionId: string
  sourceSlug: string
  originalMessage: string
}

/**
 * Question request event - the agent requested structured user input.
 * The App layer owns the pendingQuestions map (input-area takeover).
 */
export interface QuestionRequestEvent {
  type: 'question_request'
  sessionId: string
  request: QuestionRequest
}

/**
 * Question resolved event - a pending question was answered, skipped,
 * or cleared by a lifecycle transition (stop/archive/delete/replace).
 */
export interface QuestionResolvedEvent {
  type: 'question_resolved'
  sessionId: string
  requestId: string
  action: 'answer' | 'cancel'
}

/**
 * Usage update event - real-time context usage during processing
 * Allows UI to show growing context as agent processes, not just on complete
 */
export interface UsageUpdateEvent {
  type: 'usage_update'
  sessionId: string
  tokenUsage: {
    inputTokens: number
    contextWindow?: number
  }
}

/**
 * Goal projection event (POO-134) — the server's authoritative Goal state for
 * a session. The payload is forwarded to the App layer as an effect; the
 * revision monotonicity check (drop `revision <=` highest seen) lives with the
 * projection store so events and the hydration pull path share ONE gate.
 */
export interface GoalProjectionEvent {
  type: 'goal_projection'
  sessionId: string
  projection: GoalProjection
}

/**
 * Plan projection event (POO-481 U4/U6) — the server's authoritative task-list
 * state for a session. Mirrors GoalProjectionEvent: the payload is forwarded
 * to the App layer as an effect; the revision monotonicity gate (drop
 * `revision <=` highest seen) lives with the projection store so events and
 * the hydration pull path share ONE gate.
 */
export interface PlanProjectionEvent {
  type: 'plan_projection'
  sessionId: string
  projection: PlanProjection
}

/**
 * Union of all agent events
 */
export type AgentEvent =
  | TextDeltaEvent
  | TextCompleteEvent
  | ToolStartEvent
  | ToolResultEvent
  | CompleteEvent
  | ErrorEvent
  | TypedErrorEvent
  | PermissionRequestEvent
  | CredentialRequestEvent
  | SourcesChangedEvent
  | LabelsChangedEvent
  | SessionStatusChangedEvent
  | SessionFlaggedEvent
  | SessionUnflaggedEvent
  | SessionArchivedEvent
  | SessionUnarchivedEvent
  | NameChangedEvent
  | PlanSubmittedEvent
  | StatusEvent
  | InfoEvent
  | InterruptedEvent
  | TitleGeneratedEvent
  | TitleRegeneratingEvent
  | AsyncOperationEvent
  | WorkingDirectoryChangedEvent
  | WorkingDirectoryErrorEvent
  | PermissionModeChangedEvent
  | PlanModeChangedEvent
  | PlanModeUnsupportedEvent
  | PlanModeRequestEvent
  | PlanModeRequestResolvedEvent
  | PlanReviewResolvedEvent
  | SessionModelChangedEvent
  | LLMConnectionChangedEvent
  | TaskBackgroundedEvent
  | ShellBackgroundedEvent
  | TaskProgressEvent
  | TaskCompletedEvent
  | UserMessageEvent
  | MessageAnnotationsUpdatedEvent
  | SessionSharedEvent
  | SessionUnsharedEvent
  | AuthRequestEvent
  | AuthCompletedEvent
  | SourceActivatedEvent
  | QuestionRequestEvent
  | QuestionResolvedEvent
  | UsageUpdateEvent
  | GoalProjectionEvent
  | PlanProjectionEvent
  | ThinkingActivityEvent

/**
 * Side effects that need to be handled outside the pure processor
 */
export type Effect =
  | { type: 'permission_request'; request: PermissionRequest }
  | { type: 'credential_request'; request: CredentialRequest }
  | { type: 'question_request'; request: QuestionRequest }
  | { type: 'question_resolved'; requestId: string; action: 'answer' | 'cancel' }
  | { type: 'generate_title'; sessionId: string; userMessage: string }
  | { type: 'permission_mode_changed'; sessionId: string; permissionMode: PermissionMode; previousPermissionMode?: PermissionMode; transitionDisplay?: string; modeVersion?: number; changedAt?: string; changedBy?: 'user' | 'system' | 'restore' | 'automation' | 'unknown' }
  | { type: 'plan_mode_changed'; sessionId: string; planMode: boolean; modeVersion?: number; changedAt?: string; changedBy?: 'user' | 'system' | 'restore' | 'automation' | 'unknown' }
  | { type: 'plan_review_resolved'; sessionId: string; action: 'accept' | 'revise' | 'discard'; planPath: string; feedback?: string }
  | { type: 'plan_mode_unsupported'; sessionId: string; reason: 'backend_unsupported' }
  | { type: 'plan_mode_request'; sessionId: string; request: { requestId: string; reason: string } }
  | { type: 'plan_mode_request_resolved'; sessionId: string; requestId: string; action: 'enter' | 'execute' | 'feedback' | 'timeout' }
  | { type: 'restore_input'; text: string }
  | { type: 'toast_error'; message: string }
  | { type: 'goal_projection'; sessionId: string; projection: GoalProjection }
  | { type: 'plan_projection'; sessionId: string; projection: PlanProjection }

/**
 * Result of processing an event
 */
export interface ProcessResult {
  state: SessionState
  /** Side effects to execute (permissions, etc.) */
  effects: Effect[]
}
