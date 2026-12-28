/**
 * Session Event Handlers
 *
 * Handles complete, error, sources_changed, etc.
 * Pure functions that return new state - no side effects.
 */

import type {
  SessionState,
  ProcessResult,
  CompleteEvent,
  ErrorEvent,
  TypedErrorEvent,
  SourcesChangedEvent,
  LabelsChangedEvent,
  SessionStatusChangedEvent,
  SessionFlaggedEvent,
  SessionUnflaggedEvent,
  SessionArchivedEvent,
  SessionUnarchivedEvent,
  NameChangedEvent,
  PermissionRequestEvent,
  CredentialRequestEvent,
  PlanSubmittedEvent,
  StatusEvent,
  InfoEvent,
  InterruptedEvent,
  TitleGeneratedEvent,
  TitleRegeneratingEvent,
  AsyncOperationEvent,
  WorkingDirectoryChangedEvent,
  PermissionModeChangedEvent,
  SessionModelChangedEvent,
  LLMConnectionChangedEvent,
  UserMessageEvent,
  MessageAnnotationsUpdatedEvent,
  SessionSharedEvent,
  SessionUnsharedEvent,
  AuthRequestEvent,
  AuthCompletedEvent,
  QuestionRequestEvent,
  QuestionResolvedEvent,
  UsageUpdateEvent,
  GoalProjectionEvent,
  PlanProjectionEvent,
  ThinkingActivityEvent,
  Effect,
  PlanModeChangedEvent,
  PlanModeUnsupportedEvent,
  PlanModeRequestEvent,
  PlanModeRequestResolvedEvent,
  PlanReviewResolvedEvent,
} from '../types'
import type { Message } from '../../../shared/types'
import { i18n } from '@polo-ai/shared/i18n'
import { generateMessageId, appendMessage } from '../helpers'
import { localizeChatBillingError } from '../../lib/chat-billing-error'

/**
 * Handle complete - agent loop finished
 *
 * Sets isProcessing: false, clears streaming state.
 * Also marks any running tools as complete (fail-safe).
 */
export function handleComplete(
  state: SessionState,
  event: CompleteEvent
): ProcessResult {
  const { session } = state

  // Fail-safe: mark any non-terminal tools as complete.
  // Catches 'executing' (normal) and 'backgrounded' (spurious — e.g. foreground Agent
  // whose result contained agentId:). Genuinely backgrounded tasks have isBackground=true
  // AND a taskId, so they're excluded — task_completed will finalize them.
  const TERMINAL_TOOL_STATUSES = new Set(['completed', 'error'])
  let updatedMessages = session.messages
  const hasRunningTools = session.messages.some(
    m => m.role === 'tool'
      && !TERMINAL_TOOL_STATUSES.has(m.toolStatus ?? '')
      && !(m.isBackground && m.taskId)  // Don't force-complete genuine background tasks
  )

  if (hasRunningTools) {
    updatedMessages = session.messages.map(m => {
      if (
        m.role === 'tool'
        && !TERMINAL_TOOL_STATUSES.has(m.toolStatus ?? '')
        && !(m.isBackground && m.taskId)
      ) {
        return { ...m, toolStatus: 'completed' as const, toolResult: m.toolResult ?? '' }
      }
      return m
    })
  }

  // Clear isQueued from any user messages once the turn completes. Pi's steer
  // path never emits a 'processing' status update to clear it (the message is
  // injected mid-stream and absorbed into the current response), so this is
  // the natural place to drop the indicator. Claude's queued path has already
  // cleared via the 'processing' status update before this fires; this is
  // a safe no-op for that case.
  const hasQueuedUserBubbles = updatedMessages.some(m => m.role === 'user' && m.isQueued)
  if (hasQueuedUserBubbles) {
    updatedMessages = updatedMessages.map(m =>
      m.role === 'user' && m.isQueued ? { ...m, isQueued: false } : m
    )
  }

  return {
    state: {
      session: {
        ...session,
        messages: updatedMessages,
        isProcessing: false,
        currentStatus: undefined,  // Clear any lingering status
        thinkingSince: undefined,  // POO-436: clear any open thinking timer
        // Update tokenUsage from complete event (for real-time context counter updates)
        tokenUsage: event.tokenUsage ?? session.tokenUsage,
        // Update hasUnread flag from main process (state machine for NEW badge)
        // Only update if explicitly provided - undefined means "don't change"
        ...(event.hasUnread !== undefined && { hasUnread: event.hasUnread }),
      },
      streaming: null,
      // POO-421: a Stop's terminal sequence is interrupted → complete → the
      // ≤50 ms delta batch. Keep the late-delta target alive across complete.
      lateDeltaTarget: state.lateDeltaTarget,
    },
    effects: [],
  }
}

/**
 * Handle error - simple error event
 */
export function handleError(
  state: SessionState,
  event: ErrorEvent
): ProcessResult {
  const { session } = state

  // Fail-safe: Mark any running tools as failed
  const messagesWithFailedTools = session.messages.map(m =>
    m.role === 'tool' && m.toolResult === undefined && m.toolStatus !== 'completed' && m.toolStatus !== 'error'
      ? { ...m, toolStatus: 'error' as const, toolResult: 'Error occurred', isError: true }
      : m
  )

  // Journey #1: a known billing error (POLO_INSUFFICIENT_CREDIT sentinel from
  // the credential proxy / managed broker) shows its localized copy in the
  // bubble; the technical raw text rides errorOriginal into the collapsible
  // details instead of being the message. Anything else is untouched.
  const billingError = localizeChatBillingError(event.error)

  const errorMessage: Message = {
    id: generateMessageId(),
    role: 'error',
    content: billingError.content,
    timestamp: event.timestamp ?? Date.now(),
    ...(billingError.errorTitle !== undefined && { errorTitle: billingError.errorTitle }),
    ...(billingError.errorOriginal !== undefined && { errorOriginal: billingError.errorOriginal }),
  }

  return {
    state: {
      session: {
        ...session,
        messages: [...messagesWithFailedTools, errorMessage],
        isProcessing: false,
        currentStatus: undefined,  // Clear any lingering status
        thinkingSince: undefined,  // POO-436: clear any open thinking timer
      },
      streaming: null,
    },
    effects: [],
  }
}

/**
 * Handle typed_error - error with structured details
 */
export function handleTypedError(
  state: SessionState,
  event: TypedErrorEvent
): ProcessResult {
  const { session } = state

  // Fail-safe: Mark any running tools as failed
  const messagesWithFailedTools = session.messages.map(m =>
    m.role === 'tool' && m.toolResult === undefined && m.toolStatus !== 'completed' && m.toolStatus !== 'error'
      ? { ...m, toolStatus: 'error' as const, toolResult: 'Error occurred', isError: true }
      : m
  )

  const errorMessage: Message = {
    id: generateMessageId(),
    role: 'error',
    content: event.error.title
      ? `${event.error.title}: ${event.error.message}`
      : event.error.message,
    timestamp: event.timestamp ?? Date.now(),
    errorCode: event.error.code,
    errorTitle: event.error.title,
    errorDetails: event.error.details,
    errorOriginal: event.error.originalError,
    errorCanRetry: event.error.canRetry,
    errorActions: event.error.actions?.map(a => ({
      key: a.key,
      label: a.label,
      action: a.action,
      url: a.url,
      sourceSlug: a.sourceSlug,
    })),
  }

  return {
    state: {
      session: {
        ...session,
        messages: [...messagesWithFailedTools, errorMessage],
        isProcessing: false,
        currentStatus: undefined,  // Clear any lingering status
        thinkingSince: undefined,  // POO-436: clear any open thinking timer
      },
      streaming: null,
    },
    effects: [],
  }
}

/**
 * Handle status - status message (e.g., compacting)
 * Stores on session for ProcessingIndicator AND appends as message for TurnCard activity
 *
 * POO-479 unit 4 review (P2-2): the transcript row never renders the worker's
 * raw English string. The `compacting` row carries the localized
 * chat.processing.compacting copy (its statusType stays 'compacting' so the
 * compaction_end conversion still upgrades it to the compaction_complete
 * marker), and `continuing` appends NO transcript row at all — the bottom
 * ProcessingIndicator already renders the localized 接着写 line from
 * currentStatus (TC-BASE-02: 只有状态行这一行; TC-BASE-15: 中英文案都齐).
 * POO-481 U7: `verifying` (the independent plan check) appends no transcript
 * row either — the same currentStatus line renders chat.processing.verifying;
 * acceptance PLAN-08 pins「无多余转录行」.
 */
export function handleStatus(
  state: SessionState,
  event: StatusEvent
): ProcessResult {
  const { session, streaming } = state

  let updatedSession = session
  if (event.statusType !== 'continuing' && event.statusType !== 'verifying') {
    const statusMessage: Message = {
      id: generateMessageId(),
      role: 'status',
      content: event.statusType === 'compacting'
        ? i18n.t('chat.processing.compacting')
        : event.message,
      timestamp: event.timestamp ?? Date.now(),
      statusType: event.statusType,
    }
    updatedSession = appendMessage(session, statusMessage)
  }

  return {
    state: {
      session: {
        ...updatedSession,
        // Also store on session for ProcessingIndicator
        currentStatus: {
          message: event.message,
          statusType: event.statusType,
        },
      },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle info - info message (may update existing compacting message)
 */
export function handleInfo(
  state: SessionState,
  event: InfoEvent
): ProcessResult {
  const { session, streaming } = state

  // If this is a compaction complete, update the existing compacting message and clear currentStatus
  if (event.statusType === 'compaction_complete') {
    const updatedMessages = session.messages.map(m =>
      m.role === 'status' && m.statusType === 'compacting'
        ? { ...m, role: 'info' as const, content: event.message, statusType: 'compaction_complete' as const, infoLevel: event.level }
        : m
    )
    return {
      state: {
        session: {
          ...session,
          messages: updatedMessages,
          currentStatus: undefined,  // Clear status from ProcessingIndicator
        },
        streaming,
      },
      effects: [],
    }
  }

  // Otherwise, add as new info message. POO-479 unit 4: the turn-stop notes
  // carry a machine statusType the transcript renders as the localized
  // chat.turnStop.* copy (+ the resend affordance for no_response /
  // compaction_failed) — pass it through verbatim.
  // POO-481 U7: the plan notes carry their render payloads too —
  // planRemaining drives the note's「还剩 N 步没做」second line and
  // planSummary the plan_completed fold; both land on the stored Message so
  // a reloaded transcript renders the same rows.
  const infoMessage: Message = {
    id: generateMessageId(),
    role: 'info',
    content: event.message,
    timestamp: event.timestamp ?? Date.now(),
    infoLevel: event.level,
    statusType: event.statusType,
    ...(event.planRemaining !== undefined ? { planRemaining: event.planRemaining } : {}),
    ...(event.planSummary !== undefined ? { planSummary: event.planSummary } : {}),
  }

  return {
    state: {
      session: appendMessage(session, infoMessage),
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle interrupted - agent was interrupted.
 *
 * Two distinct shapes:
 * - **User-initiated stop** (`event.message` present): user clicked the Stop
 *   button. We render the "Response interrupted" notice, drop queued user
 *   bubbles, and restore their text to the input field so the user can edit
 *   and re-send.
 * - **Silent redirect** (`event.message` absent): the agent aborted internally
 *   so a new message could be processed. The backend's `processNextQueuedMessage`
 *   will auto-replay queued messages — we must NOT remove the queued bubbles
 *   nor restore them to the input, otherwise the user perceives a silent drop
 *   (#616).
 */
export function handleInterrupted(
  state: SessionState,
  event: InterruptedEvent
): ProcessResult {
  const { session } = state
  const effects: Effect[] = []
  const isUserInitiated = !!event.message

  // Clear transient streaming state (isPending, isStreaming) and mark running tools as interrupted
  // These fields are not persisted, so this matches the state after a reload
  // Also filter out status messages - they are transient UI state that shouldn't persist after interruption
  //
  // POO-421: remember the LAST assistant message this interruption settles.
  // The main process flushes its pending delta batch AFTER this terminal
  // event, so the straggler `text_delta` must append to THAT message instead
  // of spawning a stray fragment card (see handleTextDelta). When no
  // assistant message is settled, the field is left untouched.
  let lateDeltaTarget = state.lateDeltaTarget
  const updatedMessages = session.messages
    .filter(m => m.role !== 'status')  // Remove transient status messages
    // Only drop queued bubbles when the user explicitly stopped — silent
    // redirects auto-replay them so they must remain visible (#616).
    .filter(m => !(isUserInitiated && m.isQueued))
    .map(m => {
      // Mark running tools as interrupted
      if (m.role === 'tool' && m.toolResult === undefined && m.toolStatus !== 'completed' && m.toolStatus !== 'error') {
        return { ...m, toolStatus: 'error' as const, toolResult: 'Interrupted', isError: true }
      }
      // Clear pending state on assistant messages (transient streaming state)
      if (m.role === 'assistant' && m.isPending) {
        // Monotonic clock (review): the window comparison in handleTextDelta
        // uses the same clock — a wall-clock correction must not stretch or
        // shrink the 5 s window (same reasoning as the coalescer's injected
        // `now`).
        lateDeltaTarget = { messageId: m.id, turnId: m.turnId, at: performance.now() }
        return { ...m, isPending: false, isStreaming: false }
      }
      return m
    })

  // Only add the "Response interrupted" message if provided (not a silent redirect)
  const messages = event.message
    ? [...updatedMessages, event.message]
    : updatedMessages

  // Restore queued message text to the input field — only on user-initiated
  // stops. Silent redirects keep the bubble in chat and rely on the backend's
  // auto-replay (#616).
  if (isUserInitiated && event.queuedMessages && event.queuedMessages.length > 0) {
    effects.push({
      type: 'restore_input',
      text: event.queuedMessages.join('\n\n'),
    })
  }

  return {
    state: {
      session: {
        ...session,
        isProcessing: false,
        messages,
        currentStatus: undefined,  // Clear any lingering status
        thinkingSince: undefined,  // POO-436: clear any open thinking timer
      },
      streaming: null,
      // POO-421: the message this interruption settled is the legitimate
      // target for the ≤50 ms delta straggler that follows the Stop.
      lateDeltaTarget,
    },
    effects,
  }
}

/**
 * POO-436: handle thinking_activity — content-free thinking progress.
 *
 * `start` opens a stretch (thinkingSince = now); `end` closes it. The timer
 * is transient renderer state on the session (never persisted, never
 * transmitted) and is additionally cleared by every turn-end path
 * (complete / interrupted / error / typed_error) so a lost `end` cannot hang
 * the "深度思考中 · 已 N 秒" indicator.
 *
 * POO-436 (review): a `start` only opens a stretch while the session is
 * processing — a genuine stretch always begins mid-turn, after the
 * accepted/processing user_message. A `start` that lands after a terminal
 * event (out-of-order delivery past complete/interrupted/error) must not
 * leave a dangling timer on an idle session, so it is ignored. `end` stays
 * unconditional so a stray late end still clears.
 */
export function handleThinkingActivity(
  state: SessionState,
  event: ThinkingActivityEvent
): ProcessResult {
  const { session, streaming } = state

  return {
    state: {
      session: {
        ...session,
        thinkingSince: event.phase === 'end'
          ? undefined
          : session.isProcessing
            ? Date.now()
            : session.thinkingSince,
      },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle title_generated - update session title and clear regenerating state
 */
export function handleTitleGenerated(
  state: SessionState,
  event: TitleGeneratedEvent
): ProcessResult {
  const { session, streaming } = state

  return {
    state: {
      session: {
        ...session,
        name: event.title,
        // Clear regenerating state - title generation completed
        isRegeneratingTitle: false,
      },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle title_regenerating - set regenerating state for shimmer effect
 * @deprecated Use handleAsyncOperation instead
 */
export function handleTitleRegenerating(
  state: SessionState,
  event: TitleRegeneratingEvent
): ProcessResult {
  const { session, streaming } = state

  return {
    state: {
      session: {
        ...session,
        isRegeneratingTitle: event.isRegenerating,
      },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle async_operation - set async operation state for shimmer effect
 * Generic handler for any async operation (sharing, updating share, revoking, title regeneration)
 */
export function handleAsyncOperation(
  state: SessionState,
  event: AsyncOperationEvent
): ProcessResult {
  const { session, streaming } = state

  return {
    state: {
      session: {
        ...session,
        isAsyncOperationOngoing: event.isOngoing,
      },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle working_directory_changed - update session working directory (user-initiated via UI)
 */
export function handleWorkingDirectoryChanged(
  state: SessionState,
  event: WorkingDirectoryChangedEvent
): ProcessResult {
  const { session, streaming } = state

  return {
    state: {
      session: { ...session, workingDirectory: event.workingDirectory },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle permission_mode_changed - return effect for parent to handle session options
 */
export function handlePermissionModeChanged(
  state: SessionState,
  event: PermissionModeChangedEvent
): ProcessResult {
  return {
    state,
    effects: [{
      type: 'permission_mode_changed',
      sessionId: event.sessionId,
      permissionMode: event.permissionMode,
      previousPermissionMode: event.previousPermissionMode,
      transitionDisplay: event.transitionDisplay,
      modeVersion: event.modeVersion,
      changedAt: event.changedAt,
      changedBy: event.changedBy,
    }],
  }
}

/**
 * POO-565: handle plan_mode_changed — forward the overlay value to the App
 * layer as an effect (mirrors handlePermissionModeChanged).
 */
export function handlePlanModeChanged(
  state: SessionState,
  event: PlanModeChangedEvent
): ProcessResult {
  return {
    state,
    effects: [{
      type: 'plan_mode_changed',
      sessionId: event.sessionId,
      planMode: event.planMode,
      modeVersion: event.modeVersion,
      changedAt: event.changedAt,
      changedBy: event.changedBy,
    }],
  }
}

/**
 * POO-565 U7 (Q20): the plan overlay was refused — the session's backend
 * cannot host it. No state change; a toast effect carries the localized
 * notice (the server already settled the state by refusing).
 */
export function handlePlanModeUnsupported(
  state: SessionState,
  event: PlanModeUnsupportedEvent
): ProcessResult {
  return {
    state,
    effects: [{
      type: 'plan_mode_unsupported',
      sessionId: event.sessionId,
      reason: event.reason,
    }],
  }
}

/**
 * POO-567 (D4/Q7-C): handle plan_mode_request — forward the model's
 * plan-mode confirmation request to the App layer as an effect. The capsule
 * state itself is per-session App state (mirrors handlePlanModeChanged); the
 * persisted record rides Session.pendingPlanModeRequest for restart recovery.
 */
export function handlePlanModeRequest(
  state: SessionState,
  event: PlanModeRequestEvent
): ProcessResult {
  return {
    state,
    effects: [{
      type: 'plan_mode_request',
      sessionId: event.sessionId,
      request: event.request,
    }],
  }
}

/**
 * POO-567 (Q22): handle plan_mode_request_resolved — forward the outcome so
 * the App layer can collapse the capsule (requestId-conditional on the App
 * side, mirroring question_resolved).
 */
export function handlePlanModeRequestResolved(
  state: SessionState,
  event: PlanModeRequestResolvedEvent
): ProcessResult {
  return {
    state,
    effects: [{
      type: 'plan_mode_request_resolved',
      sessionId: event.sessionId,
      requestId: event.requestId,
      action: event.action,
    }],
  }
}

/**
 * Handle goal_projection (POO-134) — forward the server's authoritative Goal
 * projection to the App layer as an effect. Mirrors handlePermissionModeChanged:
 * the projection is per-session App state (not message state), so the session
 * passes through unchanged and the App store applies the revision gate.
 */
export function handleGoalProjection(
  state: SessionState,
  event: GoalProjectionEvent
): ProcessResult {
  return {
    state,
    effects: [{
      type: 'goal_projection',
      sessionId: event.sessionId,
      projection: event.projection,
    }],
  }
}

/**
 * Handle plan_projection (POO-481 U6) — forward the server's authoritative
 * task-list projection to the App layer as an effect. Mirrors
 * handleGoalProjection: the projection is per-session App state (not message
 * state), so the session passes through unchanged and the App store applies
 * the revision gate.
 */
export function handlePlanProjection(
  state: SessionState,
  event: PlanProjectionEvent
): ProcessResult {
  return {
    state,
    effects: [{
      type: 'plan_projection',
      sessionId: event.sessionId,
      projection: event.projection,
    }],
  }
}

/**
 * Handle session_model_changed - update session model
 */
export function handleSessionModelChanged(
  state: SessionState,
  event: SessionModelChangedEvent
): ProcessResult {
  const { session, streaming } = state

  return {
    state: {
      session: { ...session, model: event.model ?? undefined },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle connection_changed - sync session.llmConnection to renderer state
 */
export function handleConnectionChanged(
  state: SessionState,
  event: LLMConnectionChangedEvent
): ProcessResult {
  const { session, streaming } = state

  return {
    state: {
      session: {
        ...session,
        llmConnection: event.connectionSlug,
        ...(event.supportsBranching !== undefined && { supportsBranching: event.supportsBranching }),
      },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle user_message - confirms optimistic user message from backend
 *
 * Three statuses:
 * - 'accepted': Message is being processed (confirms optimistic message)
 * - 'queued': Message was queued during ongoing response (adds if not present, marks as queued)
 * - 'processing': Queued message is now being processed (updates status)
 */
export function handleUserMessage(
  state: SessionState,
  event: UserMessageEvent
): ProcessResult {
  const { session, streaming } = state
  const { message, status } = event

  // Find existing message by ID match (backend ID, optimistic ID, or content+timestamp fallback)
  const existingIndex = session.messages.findIndex(m =>
    m.role === 'user' && (
      m.id === message.id ||
      (event.optimisticMessageId && m.id === event.optimisticMessageId) ||
      (m.content === message.content && Math.abs(m.timestamp - message.timestamp) < 5000)
    )
  )

  let updatedMessages: Message[]

  if (existingIndex >= 0) {
    const existingMessage = session.messages[existingIndex]

    // Event sequence protection: don't regress from 'processing' back to 'queued'
    // This handles out-of-order events (e.g., 'processing' arrives before 'queued')
    if (status === 'queued' && existingMessage.isQueued === false) {
      // Already progressed past queued state, ignore this late 'queued' event
      return { state, effects: [] }
    }

    // Update existing message — clear isPending, set isQueued based on status.
    //
    // - 'queued'     → isQueued = true  (Claude path: backend queued for re-send)
    // - 'processing' → isQueued = false (queued message is now actually running)
    // - 'accepted'   → isQueued = false (Pi steer path: agent has the message)
    //
    // We deliberately do NOT swap `m.id` to the backend's canonical id here.
    // ChatDisplay's `getTurnKey` keys user-message bubbles by id, and a swap
    // would unmount/remount the UserMessageBubble — wiping its local timer
    // state and dropping the queued chip mid-flight. The canonical backend
    // id is irrelevant to subsequent events: they all use
    // `event.optimisticMessageId` for routing (see the findIndex above).
    //
    // POO-293: two exceptions are `skillMentions` and `steered` — the server
    // stamps its resolution snapshot (which slugs resolved / are disabled /
    // not found) and the steer admission flag onto this event's message. The
    // optimistic copy the renderer built has neither, so dropping the
    // server's fields would leave live sessions without the invalid-mention
    // badges and the「已使用技能」row (skillMentions), and the chat grouping
    // would lose the drain signal for the steered message until the session
    // is reopened (steered, patch B6). Merge them when present; every other
    // field stays optimistic-local, same as the id.
    //
    // POO-293 patch B9: on 'processing' the `steered` flag is NOT merged
    // conditionally — the server's value overrides unconditionally
    // (`message.steered ?? false`, mirroring how `isQueued` above is set
    // from the status). Reason: `steer_undelivered` clears the persisted
    // `steered` stamp when the row re-queues for replay WITHOUT emitting
    // any event, so the replay's 'processing' event is the only signal the
    // live copy ever gets; a merge-if-present would leave the stale
    // `steered: true` on it and the replayed turn's reply would show a
    // phantom「已使用技能」row until reload (and a failed replay would
    // keep it forever).
    //
    // D2 (staging acceptance): `fileSelectionReferences` joins that exception
    // set — the server persists the authoritative reference snapshots
    // (slideIndex/page/shapeName/text) and stamps them on this event's
    // message. Dropping them left the point-and-say bubble without its
    // reference chips (FileSelectionReferenceChips) even though the
    // session.jsonl carried the full data.
    updatedMessages = session.messages.map((m, i) => {
      if (i === existingIndex) {
        return {
          ...m,
          isPending: false,
          isQueued: status === 'queued',
          ...(message.skillMentions ? { skillMentions: message.skillMentions } : {}),
          ...(message.fileSelectionReferences ? { fileSelectionReferences: message.fileSelectionReferences } : {}),
          ...(status === 'processing'
            ? { steered: message.steered ?? false }
            : message.steered
              ? { steered: message.steered }
              : {}),
        }
      }
      return m
    })
  } else {
    // Message not found (e.g., queued message from backend) - add it
    const newMessage: Message = {
      ...message,
      isPending: false,
      isQueued: status === 'queued',
    }
    updatedMessages = [...session.messages, newMessage]
  }

  // POO-362: a user_message carrying `questionResolution` is the server's
  // retroactive record of a settled question (e.g. the skip note), broadcast
  // as 'accepted' while the server is actually idle — no turn follows. It
  // must not flip isProcessing: lighting it up on an idle session turns the
  // Stop button and double-Esc into no-ops until the watchdog fires.
  const isQuestionSettlementRecord = !!message.questionResolution

  return {
    state: {
      session: {
        ...session,
        messages: updatedMessages,
        lastMessageAt: Date.now(),
        lastMessageRole: 'user',  // Clear plan badge when user responds
        // Set isProcessing when message is accepted/processing (enables multi-window sync)
        isProcessing: isQuestionSettlementRecord
          ? session.isProcessing
          : status === 'accepted' || status === 'processing',
      },
      streaming,
      // POO-421: with queued messages a user_message can be processed between
      // a Stop's interrupted and the ≤50 ms delta straggler — the target must
      // survive it (the window + turnId/messageId match are the guard).
      lateDeltaTarget: state.lateDeltaTarget,
    },
    effects: [],
  }
}

/**
 * Handle message_annotations_updated - update annotations on a specific message.
 */
export function handleMessageAnnotationsUpdated(
  state: SessionState,
  event: MessageAnnotationsUpdatedEvent
): ProcessResult {
  const { session, streaming } = state

  return {
    state: {
      session: {
        ...session,
        messages: session.messages.map(m =>
          m.id === event.messageId
            ? { ...m, annotations: event.annotations }
            : m
        ),
      },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle sources_changed - update session's enabled sources
 */
export function handleSourcesChanged(
  state: SessionState,
  event: SourcesChangedEvent
): ProcessResult {
  const { session, streaming } = state

  return {
    state: {
      session: {
        ...session,
        enabledSourceSlugs: event.enabledSourceSlugs,
      },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle labels_changed - update session's labels
 */
export function handleLabelsChanged(
  state: SessionState,
  event: LabelsChangedEvent
): ProcessResult {
  const { session, streaming } = state

  return {
    state: {
      session: {
        ...session,
        labels: event.labels,
      },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle session_status_changed - update session's sessionStatus (external metadata change or agent tool)
 */
export function handleSessionStatusChanged(
  state: SessionState,
  event: SessionStatusChangedEvent
): ProcessResult {
  const { session, streaming } = state
  return {
    state: {
      session: { ...session, sessionStatus: event.sessionStatus },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle session_flagged - mark session as flagged
 */
export function handleSessionFlagged(
  state: SessionState,
  _event: SessionFlaggedEvent
): ProcessResult {
  const { session, streaming } = state
  return {
    state: {
      session: { ...session, isFlagged: true },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle session_unflagged - mark session as unflagged
 */
export function handleSessionUnflagged(
  state: SessionState,
  _event: SessionUnflaggedEvent
): ProcessResult {
  const { session, streaming } = state
  return {
    state: {
      session: { ...session, isFlagged: false },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle session_archived - mark session as archived
 */
export function handleSessionArchived(
  state: SessionState,
  _event: SessionArchivedEvent
): ProcessResult {
  const { session, streaming } = state
  return {
    state: {
      session: { ...session, isArchived: true, archivedAt: Date.now() },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle session_unarchived - mark session as unarchived
 */
export function handleSessionUnarchived(
  state: SessionState,
  _event: SessionUnarchivedEvent
): ProcessResult {
  const { session, streaming } = state
  return {
    state: {
      session: { ...session, isArchived: false, archivedAt: undefined },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle name_changed - update session name (external metadata change)
 */
export function handleNameChanged(
  state: SessionState,
  event: NameChangedEvent
): ProcessResult {
  const { session, streaming } = state
  return {
    state: {
      session: { ...session, name: event.name },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle permission_request - return effect for parent to handle
 */
export function handlePermissionRequest(
  state: SessionState,
  event: PermissionRequestEvent
): ProcessResult {
  return {
    state,
    effects: [{
      type: 'permission_request',
      request: event.request,
    }]
  }
}

/**
 * Handle credential_request - return effect for parent to handle
 */
export function handleCredentialRequest(
  state: SessionState,
  event: CredentialRequestEvent
): ProcessResult {
  return {
    state,
    effects: [{
      type: 'credential_request',
      request: event.request,
    }]
  }
}

/**
 * Handle question_request - return effect for parent to handle.
 * The pending question replaces any previous one for this session.
 */
export function handleQuestionRequest(
  state: SessionState,
  event: QuestionRequestEvent
): ProcessResult {
  // Always return a NEW state reference (apps/electron/CLAUDE.md — the event
  // processor contract; Jotai depends on reference changes to propagate).
  return {
    state: { ...state },
    effects: [{
      type: 'question_request',
      request: event.request,
    }]
  }
}

/**
 * Handle question_resolved - return effect for parent to handle.
 * Clears the pending question card in every renderer.
 */
export function handleQuestionResolved(
  state: SessionState,
  event: QuestionResolvedEvent
): ProcessResult {
  // Always return a NEW state reference (apps/electron/CLAUDE.md — the event
  // processor contract; Jotai depends on reference changes to propagate).
  return {
    state: { ...state },
    effects: [{
      type: 'question_resolved',
      requestId: event.requestId,
      action: event.action,
    }]
  }
}

/**
 * Handle plan_submitted - add plan message to session
 */
export function handlePlanSubmitted(
  state: SessionState,
  event: PlanSubmittedEvent
): ProcessResult {
  const { session, streaming } = state

  return {
    state: {
      session: appendMessage(session, event.message),
      streaming,
    },
    effects: [],
  }
}

/**
 * POO-565 U4: handle plan_review_resolved — stamp the plan message's review
 * state locally (the main process mutated its own copy in place).
 *
 * Review fix: a revise event carries `supersededMessageId` — the OLD plan
 * message's id. Match by id there: the revise turn may resubmit the SAME
 * planPath, and planPath matching would mislabel the NEW awaiting plan as
 * superseded. accept/discard keep the planPath match (they close the overlay;
 * only one awaiting-review plan exists at a time).
 */
export function handlePlanReviewResolved(
  state: SessionState,
  event: PlanReviewResolvedEvent
): ProcessResult {
  const { session, streaming } = state
  return {
    state: {
      session: {
        ...session,
        messages: session.messages.map(m => {
          const awaiting = (m as { planReviewState?: string }).planReviewState === undefined
          if (event.supersededMessageId !== undefined) {
            return m.id === event.supersededMessageId && awaiting
              ? { ...m, planReviewState: 'superseded' as const }
              : m
          }
          return m.role === 'plan' && m.planPath === event.planPath && awaiting
            ? {
              ...m,
              planReviewState: (event.action === 'accept' ? 'accepted' : event.action === 'revise' ? 'superseded' : 'discarded') as 'accepted' | 'superseded' | 'discarded',
              // POO-567 review round-2 P1-A: NO live planApprovedBaseMode
              // stamping here — session.permissionMode on this object is the
              // load-time value (never updated live; only sessionOptions are),
              // so stamping it made the card head show a stale mode until
              // reload. The head resolves via the options map live and the
              // persisted planApprovedBaseMode after reload.
            }
            : m
        }),
      },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle session_shared - session was shared to viewer
 */
export function handleSessionShared(
  state: SessionState,
  event: SessionSharedEvent
): ProcessResult {
  const { session, streaming } = state

  return {
    state: {
      session: {
        ...session,
        sharedUrl: event.sharedUrl,
      },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle session_unshared - session share was revoked
 */
export function handleSessionUnshared(
  state: SessionState,
  _event: SessionUnsharedEvent
): ProcessResult {
  const { session, streaming } = state

  return {
    state: {
      session: {
        ...session,
        sharedUrl: undefined,
        sharedId: undefined,
      },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle auth_request - add auth-request message to session
 * This is the unified auth flow - execution is paused until auth completes
 */
export function handleAuthRequest(
  state: SessionState,
  event: AuthRequestEvent
): ProcessResult {
  const { session, streaming } = state

  // Add auth-request message to session
  return {
    state: {
      session: {
        ...appendMessage(session, event.message),
        isProcessing: false,  // Agent execution is paused
        thinkingSince: undefined,  // POO-436: no stretch can be open while paused for auth
      },
      streaming: null,  // Clear any streaming state
    },
    effects: [],
  }
}

/**
 * Handle auth_completed - update auth-request message status
 * The agent will resume via a new user message (sent by session manager)
 */
export function handleAuthCompleted(
  state: SessionState,
  event: AuthCompletedEvent
): ProcessResult {
  const { session, streaming } = state

  // Update the auth-request message status
  const updatedMessages = session.messages.map(m => {
    if (
      m.role === 'auth-request' &&
      m.authRequestId === event.requestId &&
      m.authStatus === 'pending'
    ) {
      return {
        ...m,
        authStatus: event.success
          ? ('completed' as const)
          : event.cancelled
            ? ('cancelled' as const)
            : ('failed' as const),
        authError: event.error,
      }
    }
    return m
  })

  return {
    state: {
      session: {
        ...session,
        messages: updatedMessages,
      },
      streaming,
    },
    effects: [],
  }
}

/**
 * Handle usage_update - real-time context usage during processing
 * Merges usage update into existing tokenUsage (preserves outputTokens, costUsd, etc.)
 */
export function handleUsageUpdate(
  state: SessionState,
  event: UsageUpdateEvent
): ProcessResult {
  const { session, streaming } = state

  // Merge usage update into existing tokenUsage, providing defaults for required fields
  const updatedTokenUsage = {
    inputTokens: event.tokenUsage.inputTokens,
    outputTokens: session.tokenUsage?.outputTokens ?? 0,
    totalTokens: session.tokenUsage?.totalTokens ?? 0,
    contextTokens: session.tokenUsage?.contextTokens ?? 0,
    costUsd: session.tokenUsage?.costUsd ?? 0,
    ...(session.tokenUsage?.cacheReadTokens !== undefined && { cacheReadTokens: session.tokenUsage.cacheReadTokens }),
    ...(session.tokenUsage?.cacheCreationTokens !== undefined && { cacheCreationTokens: session.tokenUsage.cacheCreationTokens }),
    ...(event.tokenUsage.contextWindow && { contextWindow: event.tokenUsage.contextWindow }),
  }

  return {
    state: {
      session: {
        ...session,
        tokenUsage: updatedTokenUsage,
      },
      streaming,
    },
    effects: [],
  }
}

