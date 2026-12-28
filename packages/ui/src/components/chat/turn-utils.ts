/**
 * turn-utils.ts
 *
 * Utilities for grouping messages by turn for TurnCard rendering.
 * Converts the flat Message[] array into grouped turns for email-like display.
 */

import type { Message, StoredMessage, MessageRole } from '@polo-ai/core'
import { isParentTaskTool } from '@polo-ai/shared/utils/toolNames'
import { storedToMessage } from '@polo-ai/core'
import i18n from 'i18next'
import { normalizePreviewItems, parseMarkdownPreviewSpec } from '../markdown/markdown-preview-helpers'

export { storedToMessage }
import type { ActivityItem, ActivityStatus, ActivityType, ResponseContent, TodoItem, TodoStatus } from './TurnCard'

// Re-export ActivityItem for consumers
export type { ActivityItem }

// ============================================================================
// Helpers
// ============================================================================

/**
 * Strip error wrapper tags and prefixes from tool error messages.
 * The Claude Agent SDK wraps errors in tags like <error><tool_use_error>...</tool_use_error></error>
 * which aren't user-friendly. Additionally, errorResponse() and blockWithReason() prefix
 * messages with "[ERROR] " so the Codex model can detect failures (the OpenAI API has no
 * error signaling field). We strip that prefix here for clean UI display.
 */
function stripErrorTags(content: string | undefined): string | undefined {
  if (!content) return content
  return content
    .replace(/<\/?error>/gi, '')
    .replace(/<\/?tool_use_error>/gi, '')
    .replace(/^\[ERROR]\s*/i, '')
    .trim()
}

// ============================================================================
// Types
// ============================================================================

/**
 * One skill a turn actually used (POO-293). Sourced either from the starting
 * user message's resolved `skillMentions` snapshot (named) or from a completed
 * top-level tool activity carrying `toolDisplayMeta.skill` (automatic).
 */
export interface UsedSkill {
  slug: string
  name: string
  source: 'project' | 'space'
  skillId?: string
}

/** Represents one complete assistant turn */
export interface AssistantTurn {
  type: 'assistant'
  turnId: string
  activities: ActivityItem[]
  response?: ResponseContent
  intent?: string
  isStreaming: boolean
  isComplete: boolean
  timestamp: number
  /** Extracted from TodoWrite tool - latest todo state in this turn */
  todos?: TodoItem[]
  /**
   * POO-293: skills this turn used, named mentions first, deduped by slug.
   * Absent when the turn used no skills — the row is not rendered then.
   */
  usedSkills?: UsedSkill[]
}

/** Represents a user message */
export interface UserTurn {
  type: 'user'
  message: Message
  timestamp: number
}

/** Represents a system/info/error message that stands alone */
export interface SystemTurn {
  type: 'system'
  message: Message
  timestamp: number
}

/** Represents an auth request (credential input, OAuth flow) */
export interface AuthRequestTurn {
  type: 'auth-request'
  message: Message
  timestamp: number
}

export type Turn = AssistantTurn | UserTurn | SystemTurn | AuthRequestTurn

// ============================================================================
// POO-416 C3 — Structural sharing across groupMessagesByTurn calls
// ============================================================================

/**
 * What a freshly built turn was made of. A previous turn object may only be
 * reused when its recorded provenance is EXACTLY the same:
 * - `sourceMessages` — the sorted message references that produced the turn
 *   (contiguous slice of the sorted array), compared element-wise by
 *   reference;
 * - `consumedExternalMessages` — message references OUTSIDE the turn whose
 *   data the flush read (the unanswered-queue head's `skillMentions` and any
 *   steered rows drained into this turn). Same references ⇒ same reads ⇒
 *   same output, so reuse is sound;
 * - `flushSiteMessage` — POO-416 review fix 1: WHICH message triggered the
 *   closing flush. The site is an input to the turn's output: the user /
 *   auth-request / error / warning sites complete the open turn before
 *   flushing, the info site flushes it `interrupted` (running activities →
 *   error, open todos → interrupted, and the intermediate-promotion branch
 *   suppressed), the plan and final-response sites flush a finished turn,
 *   and the array-end fallback completes it only when processing has
 *   stopped. `undefined` = the array-end fallback (no site message). Same
 *   site message reference ⇒ same site behavior ⇒ same output;
 * - `isSessionProcessing` — the option value that shaped the turn.
 *
 * Recorded in a module-level WeakMap keyed by the turn object: the `Turn`
 * type stays free of bookkeeping fields (the shared UI package and the
 * playground keep their shape), and entries die with their turns.
 */
interface TurnProvenance {
  sourceMessages: Message[]
  consumedExternalMessages: Message[]
  flushSiteMessage: Message | undefined
  isSessionProcessing: boolean | undefined
}

const turnProvenanceByTurn = new WeakMap<Turn, TurnProvenance>()

function recordTurnProvenance(
  turn: Turn,
  sourceMessages: Message[],
  consumedExternalMessages: Message[],
  flushSiteMessage: Message | undefined,
  isSessionProcessing: boolean | undefined,
): void {
  turnProvenanceByTurn.set(turn, { sourceMessages, consumedExternalMessages, flushSiteMessage, isSessionProcessing })
}

/** Reuse identity key: assistant turns by turnId, standalone turns by their
 * single message's id (they carry no turnId). */
function turnReuseKey(turn: Turn): string {
  switch (turn.type) {
    case 'assistant': return `assistant:${turn.turnId}`
    case 'auth-request': return `auth-request:${turn.message.id}`
    case 'user': return `user:${turn.message.id}`
    case 'system': return `system:${turn.message.id}`
  }
}

/** Element-wise reference equality of the full provenance. Any difference —
 * one swapped message, one extra/missing key, another flush site, another
 * option value — means NO reuse (fresh object), never a guessed reuse. */
function provenanceMatches(a: TurnProvenance, b: TurnProvenance): boolean {
  if (a.isSessionProcessing !== b.isSessionProcessing) return false
  if (a.flushSiteMessage !== b.flushSiteMessage) return false
  if (a.sourceMessages.length !== b.sourceMessages.length) return false
  for (let i = 0; i < a.sourceMessages.length; i++) {
    if (a.sourceMessages[i] !== b.sourceMessages[i]) return false
  }
  if (a.consumedExternalMessages.length !== b.consumedExternalMessages.length) return false
  for (let i = 0; i < a.consumedExternalMessages.length; i++) {
    if (a.consumedExternalMessages[i] !== b.consumedExternalMessages[i]) return false
  }
  return true
}

/**
 * Build a stable UI identity key for an assistant turn card.
 *
 * Why this exists:
 * - Backend turnId can be reused across visually split assistant cards
 *   (e.g., steer/interruption boundaries).
 * - Expansion state must be keyed by UI-card identity, not raw backend turnId.
 */
export function getAssistantTurnUiKey(turn: AssistantTurn, index: number): string {
  if (turn.response?.messageId) {
    return `assistant:msg:${turn.response.messageId}`
  }
  return `assistant:turn:${turn.turnId}:${turn.timestamp}:${index}`
}

// ============================================================================
// Turn Lifecycle Phase
// ============================================================================

/**
 * TurnPhase represents the current lifecycle state of an assistant turn.
 *
 * State Machine:
 * ┌─────────────────────────────────────────────────────────────────────────────┐
 * │  PENDING ──(tool_start)──► TOOL_ACTIVE ──(all_tools_done)──► AWAITING      │
 * │     │                          │                                  │        │
 * │     │ text_delta               │ text_delta                       │        │
 * │     ▼                          ▼                                  │        │
 * │  STREAMING ◄───────────── STREAMING (intermediate) ◄──────────────┘        │
 * │     │                          │                                           │
 * │     │ text_complete            │ text_complete + more work coming          │
 * │     ▼                          ▼                                           │
 * │  COMPLETE                   AWAITING                                       │
 * └─────────────────────────────────────────────────────────────────────────────┘
 *
 * Key insight: The "awaiting" phase is the GAP between tool completion and
 * the next action. This was previously invisible, causing the turn card to
 * "disappear" after a tool completed.
 */
export type TurnPhase =
  | 'pending'      // Turn created, waiting for first activity
  | 'tool_active'  // At least one tool is currently running
  | 'awaiting'     // All tools done, waiting for next action (THE GAP!)
  | 'streaming'    // Final response text is actively streaming
  | 'complete'     // Turn is finished

/**
 * Derives the current phase of a turn from its data.
 *
 * This is a pure function that examines turn state to determine phase.
 * The phase is derived (not tracked), making it testable and consistent.
 *
 * Priority order (first match wins):
 * 1. complete - turn.isComplete is true
 * 2. streaming - response exists and is streaming (final response)
 * 3. tool_active - any TOOL activity has status 'running'
 * 4. awaiting - has activities but no tools running (the gap!)
 * 5. pending - no activities yet
 *
 * Note: Only `type: 'tool'` activities count for tool_active phase.
 * Intermediate text (type: 'intermediate') and status activities (type: 'status')
 * with 'running' status do NOT trigger tool_active - they show "Thinking..." instead.
 */
export function deriveTurnPhase(turn: AssistantTurn): TurnPhase {
  // Complete takes precedence - turn is definitively done
  if (turn.isComplete) {
    return 'complete'
  }

  // Check if final response is streaming
  // Note: turn.response only exists for final responses, not intermediate text
  if (turn.response && turn.response.isStreaming) {
    return 'streaming'
  }

  // Check if any TOOL activities are currently running.
  // Only tool-type activities count - intermediate text and status activities
  // with 'running' status should show "Thinking...", not tool spinners.
  const hasRunningTools = turn.activities.some(a => a.type === 'tool' && a.status === 'running')
  if (hasRunningTools) {
    return 'tool_active'
  }

  // Has activities but none running = the "gap" state
  // This is the critical state that was previously not represented,
  // causing the UI to hide the turn card after tool completion.
  if (turn.activities.length > 0) {
    return 'awaiting'
  }

  // No activities yet - turn is pending first action
  return 'pending'
}

/**
 * Determines if the "Thinking..." indicator should be shown.
 *
 * The thinking indicator appears when the turn is active but there's
 * nothing visible to show the user (no running tools, no streaming response).
 * This covers both the initial pending state and the gap after tools complete.
 *
 * @param phase - The current turn phase
 * @param isBuffering - Whether response text is still being buffered
 */
export function shouldShowThinkingIndicator(phase: TurnPhase, isBuffering: boolean): boolean {
  // Show thinking indicator during:
  // - pending: waiting for first activity
  // - awaiting: gap between tool completion and next action
  // - streaming but buffering: text started but not ready to display
  return phase === 'pending' || phase === 'awaiting' || (phase === 'streaming' && isBuffering)
}

// ============================================================================
// Helper Functions
// ============================================================================

/** Convert tool status from message to ActivityStatus */
function getToolStatus(message: Message): ActivityStatus {
  // response_too_large is success (data was saved, just too large for inline display)
  if (message.errorCode === 'response_too_large') return 'completed'
  if (message.isError) return 'error'
  // Backgrounded takes priority — tool_result arrives before task_backgrounded,
  // so toolResult is set but the task is still running in the background
  if (message.toolStatus === 'backgrounded') return 'backgrounded'
  // Check explicit toolStatus first (set by tool_result handler)
  if (message.toolStatus === 'completed') return 'completed'
  // Fallback: check if toolResult exists (handles empty string results)
  if (message.toolResult !== undefined) return 'completed'
  if (message.toolStatus === 'pending') return 'pending'
  return 'running'
}

/**
 * Convert message to ActivityItem with incremental depth calculation.
 * Depth is calculated immediately using existing activities, enabling
 * correct tree view rendering during streaming (not just on flush).
 *
 * @param message - The message to convert
 * @param existingActivities - Activities already in the turn (for depth lookup)
 */
function messageToActivity(message: Message, existingActivities: ActivityItem[] = []): ActivityItem {
  const activity: ActivityItem = {
    id: message.id,
    type: 'tool' as ActivityType,
    status: getToolStatus(message),
    toolName: message.toolName,
    toolUseId: message.toolUseId,  // For parent-child matching
    toolInput: message.toolInput,
    content: message.toolResult || message.content,
    intent: message.toolIntent,
    displayName: message.toolDisplayName,  // LLM-generated human-friendly name
    toolDisplayMeta: message.toolDisplayMeta,  // Embedded metadata with base64 icon for viewer
    timestamp: message.timestamp,
    error: message.isError ? stripErrorTags(message.toolResult || message.content) : undefined,
    // parentId: The toolUseId of the parent tool (e.g., Task subagent).
    // This is tracked by session manager's parentToolStack, NOT the SDK's
    // parent_tool_use_id which is for result-matching, not hierarchy.
    parentId: message.parentToolUseId,
    // Background task fields
    taskId: message.taskId,
    shellId: message.shellId,
    elapsedSeconds: message.elapsedSeconds,
    isBackground: message.isBackground,
  }

  // Calculate depth incrementally using existing activities
  // This enables correct tree view rendering during streaming
  if (activity.parentId) {
    const parent = existingActivities.find(a => a.toolUseId === activity.parentId)
    activity.depth = parent ? (parent.depth || 0) + 1 : 1
  } else {
    activity.depth = 0
  }

  return activity
}

/**
 * Calculate nesting depths for activities based on parent-child relationships.
 * Modifies activities in place, adding depth field (0 = root, 1 = child, etc.)
 *
 * Note: With incremental depth calculation in messageToActivity(), this function
 * serves as a safety net for edge cases (e.g., parent arrives after child) and
 * ensures all depths are correctly set when a turn is flushed.
 */
function calculateActivityDepths(activities: ActivityItem[]): void {
  // Build a map of toolUseId -> activity for fast parent lookup
  const toolIdToActivity = new Map<string, ActivityItem>()
  for (const activity of activities) {
    if (activity.toolUseId) {
      toolIdToActivity.set(activity.toolUseId, activity)
    }
  }

  // Calculate depth for each activity (recalculates to handle edge cases)
  for (const activity of activities) {
    let depth = 0
    let parentId = activity.parentId

    // Walk up the parent chain, max 10 levels to prevent infinite loops
    while (parentId && depth < 10) {
      depth++
      const parent = toolIdToActivity.get(parentId)
      parentId = parent?.parentId
    }

    activity.depth = depth
  }
}

// ============================================================================
// TodoWrite Extraction
// ============================================================================

/**
 * Extract todos from TodoWrite tool results in activities.
 * Returns the latest todo state (from the most recent TodoWrite call).
 */
function extractTodosFromActivities(activities: ActivityItem[]): TodoItem[] | undefined {
  // Find all TodoWrite tool results, get the latest one
  const todoWriteActivities = activities
    .filter(a => a.toolName === 'TodoWrite' && a.status === 'completed' && a.content)
    .sort((a, b) => b.timestamp - a.timestamp) // Most recent first

  const latestActivity = todoWriteActivities[0]
  if (!latestActivity) return undefined

  const latestResult = latestActivity.content
  if (!latestResult) return undefined

  try {
    // TodoWrite result is typically a success message, but the input contains the todos
    // We need to get the toolInput which has the todos array
    const input = latestActivity.toolInput
    if (input && Array.isArray(input.todos)) {
      return input.todos.map((todo: { content: string; status: string; activeForm?: string }) => ({
        content: todo.content,
        // POO-481 U7: the type widening only — the todo tool's
        // awaiting_confirmation state flows through untouched so the
        // TodoRow renders its accent question mark + small label.
        status: todo.status as TodoStatus,
        activeForm: todo.activeForm,
      }))
    }
  } catch {
    // Failed to parse, return undefined
  }

  return undefined
}

// ============================================================================
// Used Skills (POO-293)
// ============================================================================

/**
 * POO-293 B5 (arbiter re-ruling, supersedes the B3 turnId lookahead): dequeue
 * decision a flush site passes to `flushCurrentTurn`. The B3 one-message
 * lookahead ("next message's turnId differs = turn ended") is deleted —
 * real-session data shows turnId does NOT identify a user-visible turn
 * (Claude mints a new `msg_…` per API message — 37 distinct ids inside one
 * real user turn; Pi text segments carry a `__mK` suffix while tools use the
 * bare `pi-turn-N`), so the lookahead mis-split the most common queued
 * continuation shape. Dequeue rules now depend only on WHICH flush site
 * fires, never on turnId.
 * - `false` — keep the queue head (user split, auth-request: never dequeue).
 * - `true` — release the head when this flush actually ends a turn.
 * - `'always'` — release the head even without a flushed turn (error/warning
 *   still ends whatever the queued message awaited).
 */
type FlushDequeueDecision = boolean | 'always'

/**
 * Compute the `usedSkills` list for one assistant turn (POO-293, Plan D3):
 * 1. Named — the starting user message's `skillMentions` snapshot entries with
 *    `state === 'resolved'`, in snapshot order.
 * 2. Absorbed (POO-293 patch B7) — the resolved mention snapshots of steered
 *    rows the terminal flush drained (the steer was answered by THIS turn),
 *    positioned after the head's named entries and before the automatic ones.
 * 3. Automatic — this turn's completed top-level tool activities carrying a
 *    `toolDisplayMeta.skill` marker, in timestamp order (activities are
 *    already sorted by the caller). Sub-agent reads (`parentId` set) and
 *    failed tools are not counted (Plan D3「不计入」).
 * Named entries come first; duplicates collapse to the first occurrence by
 * slug. Returns undefined when the turn used no skills so the row stays
 * unrendered.
 */
function computeUsedSkills(
  mentionSnapshot: Message['skillMentions'],
  activities: ActivityItem[],
  absorbedMentionSnapshots: Message['skillMentions'][] = []
): UsedSkill[] | undefined {
  const resolvedFromSnapshot = (snapshot: Message['skillMentions']): UsedSkill[] =>
    (snapshot ?? [])
      .filter(mention => mention.state === 'resolved')
      .map(mention => ({
        slug: mention.slug,
        name: mention.name ?? mention.slug,
        source: mention.source ?? 'project',
        skillId: mention.skillId,
      }))

  const named: UsedSkill[] = resolvedFromSnapshot(mentionSnapshot)
  const absorbed: UsedSkill[] = absorbedMentionSnapshots.flatMap(resolvedFromSnapshot)

  const automatic: UsedSkill[] = []
  for (const activity of activities) {
    if (activity.type !== 'tool') continue
    if (activity.parentId) continue
    if (activity.status !== 'completed') continue
    const skill = activity.toolDisplayMeta?.skill
    if (!skill) continue
    automatic.push({
      slug: skill.slug,
      name: skill.name,
      source: skill.source,
      skillId: skill.skillId,
    })
  }

  const seen = new Set<string>()
  const usedSkills: UsedSkill[] = []
  for (const skill of [...named, ...absorbed, ...automatic]) {
    if (seen.has(skill.slug)) continue
    seen.add(skill.slug)
    usedSkills.push(skill)
  }
  return usedSkills.length > 0 ? usedSkills : undefined
}

// ============================================================================
// Main Grouping Function
// ============================================================================

export interface GroupTurnsOptions {
  /**
   * Whether the session is still actively processing.
   *
   * When `false`, the open turn (if any has activities) is marked complete
   * before the final flush, so the existing "promote last intermediate text
   * to response" branch fires and the chat doesn't sit on "Thinking…" forever
   * when a turn ends on a tool call with no non-intermediate `text_complete`.
   *
   * Mirrors the messaging-gateway/renderer.ts lastAssistantText fallback.
   */
  isSessionProcessing?: boolean
}

/**
 * Groups messages into turns for TurnCard rendering
 *
 * Rules:
 * - User messages flush and start fresh context
 * - Tool messages + intermediate assistant messages belong to current turn
 * - Final assistant message (non-streaming, non-intermediate) flushes the turn
 * - Error/status/info messages are standalone system turns
 *
 * Note: We intentionally ignore turnId for grouping. The SDK generates a new
 * turnId for each API message, but from a user perspective, all work between
 * a user message and the final response should be ONE turn. We use isIntermediate
 * as the signal: isIntermediate=true means more work coming, isIntermediate=false
 * means final response.
 *
 * POO-293 B5: the used-skills FIFO dequeue rules are likewise turnId-free —
 * they depend only on WHICH flush site fires (see the rules comment inside).
 *
 * POO-416 C3: pass the PREVIOUS result as `previous` (backward-compatible
 * optional third argument) to let unchanged turns be reused as the SAME
 * objects. For every fresh turn the function records what it was built from
 * (sorted message references + the external messages the flush consumed +
 * the message that triggered the closing flush + the option value, in a
 * module-level WeakMap); a previous turn with the same key (turnId, or the
 * standalone message id) whose recorded provenance matches element-wise is
 * returned in place of the fresh one. The returned value is field-for-field
 * identical to a call without `previous`.
 */
export function groupMessagesByTurn(messages: Message[], options: GroupTurnsOptions = {}, previous?: Turn[]): Turn[] {
  // Sort by timestamp for correct chronological order
  // This ensures correct turn grouping even if messages are added out of order during streaming
  const sortedMessages = [...messages].sort((a, b) => a.timestamp - b.timestamp)

  const turns: Turn[] = []
  let currentTurn: AssistantTurn | null = null
  // POO-416 C3: the sorted message references that built the OPEN turn —
  // recorded into the WeakMap when the turn is flushed, then reset.
  let currentTurnSourceMessages: Message[] = []
  // POO-293: FIFO queue of user messages that have not been answered yet. An
  // assistant turn's named used-skills come from the QUEUE HEAD's
  // skillMentions snapshot, so a queued / steer message the user sends while
  // the assistant is still replying does not steal attribution from the
  // reply still in progress (review P2-3).
  // POO-293 B5 (arbiter re-ruling, supersedes the B3 turnId lookahead):
  // whether a flush releases the head depends ONLY on which flush site fires
  // — never on turnId (see FlushDequeueDecision above):
  //   1. final response          → dequeue (true)
  //   2. session-complete flush  → dequeue when processing has stopped
  //   3. plan                    → dequeue (the plan is the turn's final output)
  //   4. info interruption       → dequeue (with an open turn)
  //   5. error / warning         → 'always' dequeue (with or without an open turn)
  //   6. user-message split      → NEVER dequeue (B2 semantics restored)
  //   7. auth-request            → NEVER dequeue (protects a mid-turn credential pause)
  //   8. every terminal dequeue (final response, plan, session-complete
  //      fallback, info interruption, error/warning 'always') releases the
  //      head, then FOLLOWING heads stamped `steered === true` (the server's
  //      persisted admission flag — steered into the turn just answered) are
  //      drained too — they would otherwise sit at the head forever and
  //      mis-attribute every later turn. Patch B7 (P1-B) makes the drain
  //      DELAYED-JUDGED: only when no tool/assistant message sits between
  //      the flush site and the next user message (role lookahead, see
  //      lookAfterCurrentFlushSite) — otherwise the steer starts its own
  //      segment (Pi two-phase) and the next segment's terminal flush
  //      answers it. Anything else (`steered` undefined or falsy: plain
  //      direct sends, queued-for-replay, legacy data) does NOT drain. Patch
  //      B8 (arbiter re-ruling, supersedes the B7 P2 gate): EVERY terminal
  //      flush that drained merges each drained row's resolved mentions into
  //      THAT turn's named list — unconditional, because the steer went into
  //      the turn's model input regardless of how the turn ended or whether
  //      another user message follows (see flushCurrentTurn).
  const unansweredUserMessages: Message[] = []

  // POO-293 B7: index of the message the main loop is currently visiting —
  // the flush site's position for the delayed-drain lookahead below. Written
  // at the top of every iteration; after the loop it stays on the LAST
  // message's index, so the session-complete fallback's lookahead scans an
  // empty range ('array-end'), which is exactly the post-array answer.
  let currentFlushSiteIndex = -1

  // POO-293 B7 (rule 8 delayed judgment, P1-B): role lookahead from the
  // CURRENT flush site — what follows it decides whether a steered head may
  // drain. Scans the remaining sorted messages from the flush site + 1 up to
  // the first user message; a tool/assistant message in between (intermediate
  // assistant text included — it is real turn work) means the live turn did
  // or will do more work AFTER this flush: a Pi two-phase steer, whose steered
  // message starts its OWN segment and must stay queued for that segment's
  // terminal flush. Status/info/plan-like roles in between do not block.
  // Patch B9: a steered user row in between is SKIPPED, not a stop site — in
  // the Pi two-phase gap (F1 landed, F2 not started) `redirect()` always
  // succeeds, so a message sent there is stamped `steered` too and belongs to
  // the conversation still being generated, not to a new question. Only a
  // PLAIN user message stops the scan ('user-next').
  // turnId-free by design (see FlushDequeueDecision). Runs once per terminal
  // flush, O(remaining array) — chat-scale arrays make a precomputed
  // next-user index table unnecessary.
  const lookAfterCurrentFlushSite = (): 'user-next' | 'work-first' | 'array-end' => {
    for (let scanIndex = currentFlushSiteIndex + 1; scanIndex < sortedMessages.length; scanIndex++) {
      const role = sortedMessages[scanIndex]!.role
      if (role === 'user') {
        // Patch B9: skip the steered row and keep scanning — stopping here
        // would report 'user-next' and let this flush drain the queued head
        // one segment early (the gap re-steer mis-merge). Accepted cost (B9
        // arbiter ruling): U(a) T Us(b) F1 Us(c) T F2 — a second steer after
        // F1, before another tool — moves from [a+b] / [c] to [a] / [b+c];
        // both are narrow shapes, and the new semantics match "a gap steer
        // belongs to the conversation still being generated".
        if (sortedMessages[scanIndex]!.steered === true) continue
        return 'user-next'
      }
      if (role === 'tool' || role === 'assistant') return 'work-first'
    }
    return 'array-end'
  }

  const flushCurrentTurn = (
    interrupted = false,
    dequeueAnsweredUserMessage: FlushDequeueDecision = false,
    // POO-416 review fix 1: the message whose arrival triggered this flush
    // (every in-loop site passes `message`; the array-end fallback passes
    // `undefined`). Recorded into the provenance — the site shapes the
    // flushed turn's output (isComplete / interrupted / promotion), so two
    // flushes of the same source slice at DIFFERENT sites must never share.
    flushSiteMessage?: Message
  ) => {
    const flushedTurn = currentTurn
    // POO-293 B7: captured before the dequeue below — the dequeued head
    // remains the flushed turn's named-skills source, exactly as when the
    // dequeue used to happen after the computation.
    const queueHeadAtFlush = unansweredUserMessages[0]
    const lookahead = lookAfterCurrentFlushSite()
    const drainedMentionSnapshots: Message['skillMentions'][] = []
    // POO-416 C3: the steered rows drained INTO this turn are inputs to its
    // usedSkills — captured as references and recorded in the provenance so
    // structural sharing can verify them.
    const drainedSteeredMessages: Message[] = []
    if (dequeueAnsweredUserMessage === 'always' || (dequeueAnsweredUserMessage && flushedTurn)) {
      unansweredUserMessages.shift()
      // POO-293 B6 (rule 8) with the B7 delayed judgment: the drain rides
      // EVERY terminal dequeue — final response, plan, session-complete
      // fallback, info interruption, error/warning 'always' — but ONLY when
      // no tool/assistant message sits between this flush site and the next
      // user message. Signal: the server-stamped persisted `steered` flag —
      // NOT `isQueued`. `isQueued` is rewritten by two unrelated flows that
      // both pollute it: the replay flip (processNextQueuedMessage)
      // re-persists `isQueued: false` for ordinary queued messages, so after
      // a reload a normally-replayed message waiting for its own reply looks
      // "steered", and the renderer flips it on 'processing' too — either
      // way the previous turn's final reply would prematurely drain it and
      // drop its own「已使用技能」row. Only an explicit `steered === true`
      // drains; `undefined` (direct sends, queued, legacy rows) never.
      if (lookahead !== 'work-first') {
        while (unansweredUserMessages[0]?.steered === true) {
          const steeredRow = unansweredUserMessages.shift()!
          drainedSteeredMessages.push(steeredRow)
          drainedMentionSnapshots.push(steeredRow.skillMentions)
        }
      }
    }

    if (currentTurn) {
      // Sort activities by timestamp to ensure correct chronological order
      // This is necessary because buffering can delay when messages are added
      // to the array, causing commentary to appear after tools that started later
      currentTurn.activities.sort((a, b) => a.timestamp - b.timestamp)

      // Calculate nesting depths for parent-child tool relationships
      calculateActivityDepths(currentTurn.activities)

      // Extract todos from TodoWrite tool results
      currentTurn.todos = extractTodosFromActivities(currentTurn.activities)

      // If interrupted, mark any running activities as error and todos as interrupted
      if (interrupted) {
        currentTurn.activities = currentTurn.activities.map(activity =>
          activity.status === 'running'
            ? { ...activity, status: 'error' as ActivityStatus, error: 'Interrupted' }
            : activity
        )
        if (currentTurn.todos) {
          currentTurn.todos = currentTurn.todos.map(todo =>
            todo.status === 'in_progress'
              ? { ...todo, status: 'interrupted' as const }
              : todo
          )
        }
        currentTurn.isStreaming = false
        currentTurn.isComplete = true
      }

      // If no response but we have intermediate text, promote the last one to response
      // Don't do this for interrupted turns - respect user interruptions
      // Don't do this for turns with plans - the plan is the final output
      // Only promote when turn is complete (processing indicator hidden)
      const hasPlan = currentTurn.activities.some(a => a.type === 'plan')
      if (!interrupted && !hasPlan && !currentTurn.response && currentTurn.isComplete && currentTurn.activities.length > 0) {
        // Find the last intermediate text activity (reverse to get most recent)
        const lastTextActivity = [...currentTurn.activities]
          .reverse()
          .find(a => a.type === 'intermediate' && a.content)

        if (lastTextActivity?.content) {
          currentTurn.response = {
            text: lastTextActivity.content,
            isStreaming: false,
            messageId: lastTextActivity.id,
          }
        }
      }

      // POO-293: compute the turn's used skills from the resolved mentions of
      // the oldest still-unanswered user message (the queue head — captured
      // as queueHeadAtFlush before this flush's dequeue) plus this turn's
      // successful top-level skill reads, plus — patch B7 — the steered rows
      // this flush drained when they were absorbed by THIS turn. Computed
      // AFTER the interrupted remap above, so tools that were running when
      // interrupted (now error) are not counted.
      // POO-293 patch B8 (arbiter re-ruling, supersedes the B7 P2 gate): the
      // merge is UNCONDITIONAL — every terminal flush that drained (final
      // response, plan, info interruption, error/warning 'always',
      // session-complete fallback) merges the drained rows' resolved mentions
      // into THIS turn's named list (after the head's named entries, before
      // the automatic ones): the steer was absorbed into the model input of
      // the turn it answers, no matter how that turn ended or whether another
      // user message follows. lookAfterCurrentFlushSite stays only for the
      // delayed drain itself — 'work-first' never drains, so it never merges;
      // 'user-next' and 'array-end' merge alike. The drained rows leave the
      // queue in this same flush, so their mentions cannot leak into any
      // later turn.
      const usedSkills = computeUsedSkills(
        queueHeadAtFlush?.skillMentions,
        currentTurn.activities,
        drainedMentionSnapshots
      )
      if (usedSkills) {
        currentTurn.usedSkills = usedSkills
      }

      turns.push(currentTurn)
      // POO-416 C3: record what built this flushed turn — its own sorted
      // message references plus the external messages the flush consumed
      // (queue head read for usedSkills, and any steered rows drained in),
      // plus the message that triggered the flush (review fix 1).
      recordTurnProvenance(
        currentTurn,
        currentTurnSourceMessages,
        queueHeadAtFlush ? [queueHeadAtFlush, ...drainedSteeredMessages] : drainedSteeredMessages,
        flushSiteMessage,
        options.isSessionProcessing,
      )
      currentTurn = null
      currentTurnSourceMessages = []
    }
  }

  for (let messageIndex = 0; messageIndex < sortedMessages.length; messageIndex++) {
    const message = sortedMessages[messageIndex]!
    // POO-293 B7: publish the flush-site position for the delayed-drain
    // lookahead (lookAfterCurrentFlushSite) before any flush can fire.
    currentFlushSiteIndex = messageIndex
    // Auth-request messages are standalone turns (credential input, OAuth flows)
    if (message.role === 'auth-request') {
      // If there's a current turn, it's complete (something follows it)
      if (currentTurn) currentTurn.isComplete = true
      // POO-293 B5 (rule 7): NEVER dequeue here (B2 semantics restored). An
      // auth request mid-turn is a credential pause — the same turn resumes
      // after the credentials are entered, and the continuation segment must
      // keep the queue head's attribution. turnId cannot disambiguate this
      // (see FlushDequeueDecision), so the head is simply kept; the next
      // turn-ending flush releases it.
      flushCurrentTurn(false, false, message)
      const authRequestTurn: Turn = {
        type: 'auth-request',
        message,
        timestamp: message.timestamp,
      }
      // A standalone turn's output does not depend on any flush — its own
      // message reference is its whole source — so no flush site is recorded.
      recordTurnProvenance(authRequestTurn, [message], [], undefined, options.isSessionProcessing)
      turns.push(authRequestTurn)
      continue
    }

    // User messages are their own turn
    if (message.role === 'user') {
      // If there's a current turn, it's complete (something follows it)
      if (currentTurn) currentTurn.isComplete = true
      // POO-293 B5 (rule 6): a user-message split NEVER dequeues (B2
      // semantics restored, B3 lookahead deleted). turnId does not identify
      // a user-visible turn — Claude mints a new `msg_…` per API message and
      // Pi suffixes text segments — so "next turnId differs = turn ended"
      // mis-split the most common queued continuation shape (the previous
      // turn's reply was attributed to the NEXT message's skill and the
      // next message lost its own). The head stays queued until a real
      // turn-ending flush below releases it.
      flushCurrentTurn(false, false, message)
      const userTurn: Turn = {
        type: 'user',
        message,
        timestamp: message.timestamp,
      }
      recordTurnProvenance(userTurn, [message], [], undefined, options.isSessionProcessing)
      turns.push(userTurn)
      // POO-293: flushed turns read the queue head BEFORE this message is
      // enqueued — the enqueue must stay after flushCurrentTurn().
      unansweredUserMessages.push(message)
      continue
    }

    // Status messages become activities within the current turn (don't break turn)
    if (message.role === 'status') {
      if (!currentTurn) {
        // Start a new turn for this status
        currentTurn = {
          type: 'assistant',
          turnId: message.id,
          activities: [],
          response: undefined,
          intent: undefined,
          isStreaming: true,
          isComplete: false,
          timestamp: message.timestamp,
        }
        currentTurnSourceMessages = []
      }
      currentTurnSourceMessages.push(message)
      const statusActivity: ActivityItem = {
        id: message.id,
        type: 'status',
        status: 'running',
        content: message.content,
        timestamp: message.timestamp,
        statusType: message.statusType,
        depth: 0,
      }
      currentTurn.activities.push(statusActivity)
      continue
    }

    // Info messages with compaction_complete update the matching status activity
    if (message.role === 'info' && message.statusType === 'compaction_complete') {
      if (currentTurn) {
        const statusIdx = currentTurn.activities.findIndex(
          a => a.type === 'status' && a.statusType === 'compacting'
        )
        const existingActivity = currentTurn.activities[statusIdx]
        if (statusIdx !== -1 && existingActivity) {
          currentTurn.activities[statusIdx] = {
            ...existingActivity,
            status: 'completed',
            content: message.content,
          }
          // POO-416 C3: this message's content landed in the turn — it is
          // part of the turn's provenance.
          currentTurnSourceMessages.push(message)
        }
      }
      continue  // Don't create a separate system turn
    }

    // Error/info/warning messages are standalone
    if (message.role === 'error' || message.role === 'info' || message.role === 'warning') {
      // Flush current turn first (mark as interrupted if info message)
      const isInterruption = message.role === 'info'
      // For error/warning (not info), the previous turn is complete
      if (currentTurn && !isInterruption) currentTurn.isComplete = true
      // POO-293 B5: an info interruption truly ends the turn (rule 4,
      // unchanged — dequeue requires an open turn). Error/warning (rule 5)
      // release the head 'always' — with or without an open turn the error
      // ended whatever the queued message awaited.
      flushCurrentTurn(isInterruption, isInterruption ? true : 'always', message)
      const systemTurn: Turn = {
        type: 'system',
        message,
        timestamp: message.timestamp,
      }
      recordTurnProvenance(systemTurn, [message], [], undefined, options.isSessionProcessing)
      turns.push(systemTurn)
      continue
    }

    // Plan messages are added as activities to be time-sorted with tool calls
    // This ensures SubmitPlan tool appears before the plan content chronologically
    if (message.role === 'plan') {
      if (!currentTurn) {
        // Edge case: plan without preceding activities
        currentTurn = {
          type: 'assistant',
          turnId: message.turnId || message.id,
          activities: [],
          response: undefined,
          intent: undefined,
          isStreaming: false,
          isComplete: false,
          timestamp: message.timestamp,
        }
        currentTurnSourceMessages = []
      }
      currentTurnSourceMessages.push(message)
      // Add plan as an activity so it gets time-sorted with other activities
      currentTurn.activities.push({
        id: message.id,
        type: 'plan' as ActivityType,
        status: 'completed',
        content: message.content,
        messageId: message.id,
        annotations: message.annotations,
        // POO-565 U4 / POO-567: the review resolution stamped on the plan
        // message — absent = awaiting review (the exits show), accepted =
        // approved head, superseded/discarded = historical card.
        planReviewState: message.planReviewState,
        // POO-567 review P2-1: the base mode recorded at accept time — the
        // approved header reads it so a later base-mode switch never rewrites
        // history (undefined on pre-stamp records → the caller's fallback).
        planApprovedBaseMode: message.planApprovedBaseMode,
        planPath: message.planPath,
        displayName: 'Plan',
        timestamp: message.timestamp,
      })
      currentTurn.isStreaming = false
      currentTurn.isComplete = true
      // POO-293 B5 (rule 3): the plan is this turn's final output — release
      // the queue head.
      flushCurrentTurn(false, true, message)
      continue
    }

    // Tool messages belong to current assistant turn
    if (message.role === 'tool') {
      // Tool is complete if toolStatus is 'completed' OR toolResult exists (but NOT if backgrounded)
      const isToolComplete = (message.toolStatus === 'completed' || message.toolResult !== undefined) && message.toolStatus !== 'backgrounded'
      if (!currentTurn) {
        // Start a new turn
        currentTurn = {
          type: 'assistant',
          turnId: message.turnId || message.id,
          activities: [],
          response: undefined,
          intent: message.toolIntent,
          isStreaming: !isToolComplete,
          isComplete: false,
          timestamp: message.timestamp,
        }
        currentTurnSourceMessages = []
      }
      currentTurnSourceMessages.push(message)
      // Always add to current turn (ignoring turnId differences)
      // Pass existing activities for incremental depth calculation
      currentTurn.activities.push(messageToActivity(message, currentTurn.activities))
      currentTurn.isStreaming = !isToolComplete
      continue
    }

    // Assistant messages are the response part of a turn
    if (message.role === 'assistant') {
      // Intermediate messages OR pending messages (don't know yet) are activities, not responses
      // Pending: streaming text where we don't yet know if it's intermediate - treat as intermediate
      // until text_complete arrives with the definitive isIntermediate flag
      if (message.isIntermediate || message.isPending) {
        if (!currentTurn) {
          // Start a new turn for this intermediate message
          currentTurn = {
            type: 'assistant',
            turnId: message.turnId || message.id,
            activities: [],
            response: undefined,
            intent: undefined,
            isStreaming: !!message.isPending,
            isComplete: false,
            timestamp: message.timestamp,
          }
          currentTurnSourceMessages = []
        }
        currentTurnSourceMessages.push(message)
        // Always add to current turn as activity (ignoring turnId differences)
        // Pending messages show as 'running' until we know they're complete
        // Include parentId for intermediate messages to support nesting within subagents
        const intermediateActivity: ActivityItem = {
          id: message.id,
          type: 'intermediate',
          status: message.isPending ? 'running' : 'completed',
          content: message.content,
          timestamp: message.timestamp,
          parentId: message.parentToolUseId,
        }
        // Calculate depth for intermediate messages too
        if (intermediateActivity.parentId) {
          const parent = currentTurn.activities.find(a => a.toolUseId === intermediateActivity.parentId)
          intermediateActivity.depth = parent ? (parent.depth || 0) + 1 : 1
        } else {
          intermediateActivity.depth = 0
        }
        currentTurn.activities.push(intermediateActivity)

        // Update turn streaming state based on this message
        // If message is no longer pending/streaming, update turn state accordingly
        if (!message.isPending && !message.isStreaming) {
          currentTurn.isStreaming = false
        }
        continue
      }

      // Non-intermediate assistant message = final response
      if (!currentTurn) {
        // This is a response-only turn (no tools)
        currentTurn = {
          type: 'assistant',
          turnId: message.turnId || message.id,
          activities: [],
          response: undefined,
          intent: undefined,
          isStreaming: !!message.isStreaming,
          isComplete: !message.isStreaming,
          timestamp: message.timestamp,
        }
        currentTurnSourceMessages = []
      }
      currentTurnSourceMessages.push(message)

      // Set as response on current turn (ignoring turnId differences)
      currentTurn.response = {
        text: message.content,
        isStreaming: !!message.isStreaming,
        streamStartTime: message.isStreaming ? message.timestamp : undefined,
        messageId: message.id,
        annotations: message.annotations,
      }
      currentTurn.isStreaming = !!message.isStreaming
      currentTurn.isComplete = !message.isStreaming

      // Flush when turn is complete (non-streaming = final response received).
      // POO-293 B5 (rule 1): a final response truly ends the turn — release
      // the queue head (unchanged from B2). The B6 steered-head drain lives
      // inside flushCurrentTurn and follows EVERY terminal dequeue; patch B7
      // adds the delayed judgment to that drain, and patch B8 (arbiter
      // re-ruling, supersedes the B7 P2 gate) makes every draining flush —
      // this site included — merge the drained rows' resolved mentions into
      // the turn's named list.
      if (!message.isStreaming) {
        flushCurrentTurn(false, true, message)
      }
      continue
    }
  }

  // Session-complete fallback (mirrors messaging-gateway/renderer.ts lastAssistantText fallback).
  // When the session has stopped processing and the open turn has activities but never received
  // a non-intermediate assistant final, mark it complete so the existing "promote last
  // intermediate to response" branch in flushCurrentTurn fires. Without this the chat sits on
  // "Thinking…" forever when a turn ends on a tool call.
  if (
    options.isSessionProcessing === false
    && currentTurn
    && (currentTurn as AssistantTurn).activities.length > 0
  ) {
    (currentTurn as AssistantTurn).isComplete = true
  }

  // Flush any remaining turn. POO-293 B5 (rule 2): only when the session has
  // stopped processing does this final flush truly end the turn (release the
  // queue head); while the session is live this is a snapshot of the turn
  // still in progress, so the queued user message stays queued. POO-416
  // review fix 1: no site message — `undefined` IS this site's provenance
  // entry, so a turn closed here never shares with one closed by a message.
  flushCurrentTurn(false, options.isSessionProcessing === false, undefined)

  // POO-416 C3: swap fresh turns for previous turns whose recorded provenance
  // matches exactly. Anything that cannot prove identity — a turn the caller
  // built by hand (no provenance entry), a different turnId, one changed
  // source message, another option value — stays a fresh object. With
  // identical inputs the reused object is field-for-field what the fresh
  // computation produced (same sources ⇒ same deterministic output).
  if (previous && previous.length > 0 && turns.length > 0) {
    const reuseCandidates = new Map<string, Turn[]>()
    for (const prevTurn of previous) {
      if (!turnProvenanceByTurn.has(prevTurn)) continue
      const key = turnReuseKey(prevTurn)
      const queue = reuseCandidates.get(key)
      if (queue) queue.push(prevTurn)
      else reuseCandidates.set(key, [prevTurn])
    }
    if (reuseCandidates.size > 0) {
      for (let turnIndex = 0; turnIndex < turns.length; turnIndex++) {
        const freshTurn = turns[turnIndex]!
        const freshProvenance = turnProvenanceByTurn.get(freshTurn)
        if (!freshProvenance) continue
        const queue = reuseCandidates.get(turnReuseKey(freshTurn))
        if (!queue || queue.length === 0) continue
        for (let candidateIndex = 0; candidateIndex < queue.length; candidateIndex++) {
          const candidate = queue[candidateIndex]!
          const candidateProvenance = turnProvenanceByTurn.get(candidate)
          if (!candidateProvenance) continue
          if (!provenanceMatches(candidateProvenance, freshProvenance)) continue
          queue.splice(candidateIndex, 1)
          turns[turnIndex] = candidate
          break
        }
      }
    }
  }

  return turns
}

/**
 * Get the primary intent for a turn (first available intent from activities)
 */
export function getTurnIntent(turn: AssistantTurn): string | undefined {
  // First check explicit turn intent
  if (turn.intent) return turn.intent

  // Then look for activity intents
  for (const activity of turn.activities) {
    if (activity.intent) return activity.intent
  }

  return undefined
}

/**
 * Check if any activity in the turn is still running
 */
export function hasPendingActivities(turn: AssistantTurn): boolean {
  return turn.activities.some(a => a.status === 'running' || a.status === 'pending' || a.status === 'backgrounded')
}

/**
 * Check if any activity in the turn has an error
 */
export function hasErrorActivities(turn: AssistantTurn): boolean {
  return turn.activities.some(a => a.status === 'error')
}

/**
 * Get a summary of completed activities
 */
export function getActivitySummary(turn: AssistantTurn): string {
  const completed = turn.activities.filter(a => a.status === 'completed').length
  const running = turn.activities.filter(a => a.status === 'running').length
  const errors = turn.activities.filter(a => a.status === 'error').length

  // POO-179: counts are display copy resolved at call time; the numbers themselves stay raw.
  const parts: string[] = []
  if (running > 0) parts.push(i18n.t('turnDetails.summaryRunning', { count: running }))
  if (completed > 0) parts.push(i18n.t('turnDetails.summaryCompleted', { count: completed }))
  if (errors > 0) parts.push(i18n.t('turnDetails.summaryFailed', { count: errors }))

  return parts.join(', ') || i18n.t('turnDetails.noActivities')
}

/**
 * Format an AssistantTurn as markdown for detailed viewing in Monaco
 * Shows full tool inputs, results, and response.
 *
 * POO-179: this is a temporary display copy rendered in the turn-details
 * overlay — nothing produced here is written back to messages or JSONL.
 * Labels resolve at call time; tool names, inputs, results and response
 * text stay verbatim.
 */
export function formatTurnAsMarkdown(turn: AssistantTurn): string {
  const lines: string[] = []

  // Header with intent if available
  if (turn.intent) {
    lines.push(`# ${turn.intent}`)
  } else {
    lines.push(`# ${i18n.t('chat.turnDetails')}`)
  }
  lines.push('')

  // Summary
  const summary = getActivitySummary(turn)
  const statusLabel = turn.isComplete ? i18n.t('turnDetails.statusComplete') : i18n.t('turnDetails.statusInProgress')
  lines.push(i18n.t('turnDetails.statusLine', { status: statusLabel, summary }))
  lines.push('')

  // Activities section
  if (turn.activities.length > 0) {
    lines.push('---')
    lines.push('')
    lines.push(i18n.t('turnDetails.activitiesSection'))
    lines.push('')

    for (const activity of turn.activities) {
      if (activity.type === 'intermediate') {
        // Intermediate text (thinking/commentary)
        lines.push(i18n.t('turnDetails.commentarySection'))
        lines.push('')
        if (activity.content) {
          lines.push(activity.content)
        }
        lines.push('')
      } else if (activity.toolName) {
        // Tool call
        const statusEmoji = activity.status === 'completed' ? '✅' :
                           activity.status === 'error' ? '❌' :
                           activity.status === 'running' ? '⏳' : '⏸️'

        lines.push(`### ${statusEmoji} ${activity.toolName}`)
        lines.push('')

        // Intent if available
        if (activity.intent) {
          lines.push(`> ${activity.intent}`)
          lines.push('')
        }

        // Input
        if (activity.toolInput && Object.keys(activity.toolInput).length > 0) {
          lines.push(i18n.t('turnDetails.inputLabel'))
          lines.push('```json')
          lines.push(JSON.stringify(activity.toolInput, null, 2))
          lines.push('```')
          lines.push('')
        }

        // Result/Output
        if (activity.content) {
          lines.push(i18n.t('turnDetails.resultLabel'))
          // Check if result looks like JSON
          const trimmed = activity.content.trim()
          if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
              const parsed = JSON.parse(trimmed)
              lines.push('```json')
              lines.push(JSON.stringify(parsed, null, 2))
              lines.push('```')
            } catch {
              // Not valid JSON, show as text
              lines.push('```')
              lines.push(activity.content)
              lines.push('```')
            }
          } else {
            lines.push('```')
            lines.push(activity.content)
            lines.push('```')
          }
          lines.push('')
        }

        // Error if present
        if (activity.error) {
          lines.push(i18n.t('turnDetails.errorLabel'))
          lines.push('```')
          lines.push(activity.error)
          lines.push('```')
          lines.push('')
        }
      }
    }
  }

  // Response section
  if (turn.response?.text) {
    lines.push('---')
    lines.push('')
    lines.push(i18n.t('turnDetails.responseSection'))
    lines.push('')
    lines.push(turn.response.text)
  }

  return lines.join('\n')
}

/**
 * Format a single ActivityItem as markdown for detailed viewing in Monaco
 */
export function formatActivityAsMarkdown(activity: ActivityItem): string {
  const lines: string[] = []

  if (activity.type === 'intermediate') {
    // Commentary/thinking
    lines.push('# Commentary')
    lines.push('')
    if (activity.content) {
      lines.push(activity.content)
    }
    return lines.join('\n')
  }

  // Tool activity
  const statusEmoji = activity.status === 'completed' ? '✅' :
                     activity.status === 'error' ? '❌' :
                     activity.status === 'running' ? '⏳' : '⏸️'

  lines.push(`# ${statusEmoji} ${activity.toolName || 'Tool'}`)
  lines.push('')

  // Intent if available
  if (activity.intent) {
    lines.push(`> ${activity.intent}`)
    lines.push('')
  }

  // Input
  if (activity.toolInput && Object.keys(activity.toolInput).length > 0) {
    lines.push('## Input')
    lines.push('')
    lines.push('```json')
    lines.push(JSON.stringify(activity.toolInput, null, 2))
    lines.push('```')
    lines.push('')
  }

  // Result/Output
  if (activity.content) {
    lines.push('## Result')
    lines.push('')
    // Check if result looks like JSON
    const trimmed = activity.content.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        lines.push('```json')
        lines.push(JSON.stringify(parsed, null, 2))
        lines.push('```')
      } catch {
        // Not valid JSON, show as text
        lines.push('```')
        lines.push(activity.content)
        lines.push('```')
      }
    } else {
      lines.push('```')
      lines.push(activity.content)
      lines.push('```')
    }
    lines.push('')
  }

  // Error if present
  if (activity.error) {
    lines.push('## Error')
    lines.push('')
    lines.push('```')
    lines.push(activity.error)
    lines.push('```')
  }

  return lines.join('\n')
}

// ============================================================================
// Last Turn/Message Utilities
// ============================================================================

/**
 * Get the last assistant turn from a list of turns.
 * Useful for determining the current/most recent assistant response.
 */
export function getLastAssistantTurn(turns: Turn[]): AssistantTurn | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]
    if (turn?.type === 'assistant') {
      return turn as AssistantTurn
    }
  }
  return undefined
}

/**
 * Get the timestamp of the last user message from turns.
 * Useful for calculating elapsed time since user sent their message.
 */
export function getLastUserMessageTime(turns: Turn[]): number | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]
    if (turn?.type === 'user') {
      return (turn as UserTurn).timestamp
    }
  }
  return undefined
}

/**
 * Check if the last assistant turn is still streaming/processing.
 */
export function isLastTurnStreaming(turns: Turn[]): boolean {
  const lastAssistant = getLastAssistantTurn(turns)
  return lastAssistant?.isStreaming ?? false
}

/**
 * Pre-compute which activities are the last child at their depth level.
 * Returns a Set of activity IDs that are last children.
 * This is O(n) instead of O(n²) for checking during render.
 */
export function computeLastChildSet(activities: ActivityItem[]): Set<string> {
  // Track the last activity for each parentId
  const lastByParent = new Map<string | undefined, string>()

  for (const activity of activities) {
    if (activity.depth && activity.depth > 0) {
      // This activity has a parent - mark it as the (potentially) last child
      lastByParent.set(activity.parentId, activity.id)
    }
  }

  return new Set(lastByParent.values())
}

// ============================================================================
// Formatting Helpers
// ============================================================================

/**
 * Format duration in milliseconds to human-readable string.
 * @example formatDuration(1234) => "1.2s"
 * @example formatDuration(65000) => "1m 5s"
 * @example formatDuration(125000) => "2m+"
 */
export function formatDuration(ms: number): string {
  // Guard against invalid inputs
  if (!Number.isFinite(ms) || ms < 0) {
    return '--'
  }
  const seconds = ms / 1000
  if (seconds < 60) {
    return `${seconds.toFixed(1)}s`
  }
  const minutes = Math.floor(seconds / 60)
  const remainingSeconds = Math.round(seconds % 60)
  if (minutes >= 2) {
    return `${minutes}m+`
  }
  return `${minutes}m ${remainingSeconds}s`
}

/**
 * Format token count to human-readable string.
 * @example formatTokens(500) => "500"
 * @example formatTokens(1500) => "1.5k"
 * @example formatTokens(15000) => "15k"
 */
export function formatTokens(count: number): string {
  // Guard against invalid inputs
  if (!Number.isFinite(count) || count < 0) {
    return '0'
  }
  count = Math.floor(count) // Tokens are integers
  if (count < 1000) {
    return count.toString()
  }
  const k = count / 1000
  if (k < 10) {
    return `${k.toFixed(1)}k`
  }
  return `${Math.round(k)}k`
}

// ============================================================================
// Activity Grouping for Task Subagents
// ============================================================================

/**
 * Data extracted from TaskOutput tool result
 */
export interface TaskOutputData {
  durationMs?: number
  inputTokens?: number
  outputTokens?: number
}

/**
 * Represents a Task tool with its child activities grouped together
 */
export interface ActivityGroup {
  type: 'group'
  parent: ActivityItem
  children: ActivityItem[]
  /** Data from TaskOutput result (duration, tokens) */
  taskOutputData?: TaskOutputData
}

/**
 * Type guard to check if an item is an ActivityGroup
 */
export function isActivityGroup(item: ActivityItem | ActivityGroup): item is ActivityGroup {
  return 'type' in item && item.type === 'group' && 'parent' in item && 'children' in item
}

/**
 * Extract TaskOutput data from an activity's result content.
 * TaskOutput results are JSON with: result, usage, total_cost_usd, duration_ms
 */
function extractTaskOutputData(activity: ActivityItem): TaskOutputData | undefined {
  if (!activity.content) return undefined

  try {
    const parsed = JSON.parse(activity.content)
    const data: TaskOutputData = {}

    if (typeof parsed.duration_ms === 'number') {
      data.durationMs = parsed.duration_ms
    }

    if (parsed.usage) {
      if (typeof parsed.usage.input_tokens === 'number') {
        data.inputTokens = parsed.usage.input_tokens
      }
      if (typeof parsed.usage.output_tokens === 'number') {
        data.outputTokens = parsed.usage.output_tokens
      }
    }

    // Only return if we have some data
    if (data.durationMs !== undefined || data.inputTokens !== undefined || data.outputTokens !== undefined) {
      return data
    }
  } catch {
    // Not valid JSON or missing fields
  }

  return undefined
}

/**
 * Groups activities by their parent Task tool.
 *
 * This transforms a flat chronological list into a grouped structure:
 * - Maintains chronological order of top-level items (orphans and Task groups)
 * - Each Task tool becomes a group containing its child activities
 * - Maintains chronological order within each group
 * - TaskOutput activities are hidden but their data enriches the parent Task
 *
 * @param activities - Flat list of activities sorted by timestamp
 * @returns Mixed array of standalone activities and activity groups
 */
export function groupActivitiesByParent(
  activities: ActivityItem[]
): (ActivityItem | ActivityGroup)[] {
  // First, build a set of valid Task toolUseIds (parents that actually exist)
  const taskToolUseIds = new Set<string>()
  for (const activity of activities) {
    if (isParentTaskTool(activity.toolName ?? '') && activity.toolUseId) {
      taskToolUseIds.add(activity.toolUseId)
    }
  }

  // Build a map of parentId -> children for efficient lookup
  // Only include children whose parent Task actually exists
  const childrenByParent = new Map<string, ActivityItem[]>()
  for (const activity of activities) {
    if (activity.parentId && taskToolUseIds.has(activity.parentId)) {
      const existing = childrenByParent.get(activity.parentId) || []
      existing.push(activity)
      childrenByParent.set(activity.parentId, existing)
    }
  }

  // Build set of child activity IDs to skip (they're included in their parent's group)
  // Activities with parentId pointing to non-existent parents are NOT added here,
  // so they'll appear as orphan activities at root level instead of being dropped
  const childIds = new Set<string>()
  for (const children of childrenByParent.values()) {
    for (const child of children) {
      childIds.add(child.id)
    }
  }

  // Build a map of task_id (agent ID) -> TaskOutput data
  // TaskOutput.toolInput.task_id contains the agent ID returned when Task runs in background
  const taskOutputByAgentId = new Map<string, TaskOutputData>()
  for (const activity of activities) {
    if (activity.toolName === 'TaskOutput' && activity.status === 'completed') {
      const taskId = activity.toolInput?.task_id as string | undefined
      if (taskId) {
        const data = extractTaskOutputData(activity)
        if (data) {
          taskOutputByAgentId.set(taskId, data)
        }
      }
    }
  }

  // Build a map of Task toolUseId -> agent ID (extracted from Task result content)
  // When Task runs with run_in_background: true, the result contains "agentId: xyz"
  const taskToAgentId = new Map<string, string>()
  for (const activity of activities) {
    if (isParentTaskTool(activity.toolName ?? '') && (activity.status === 'completed' || activity.status === 'backgrounded') && activity.content) {
      // Parse agent ID from Task result - look for "agentId: xyz" pattern
      const agentIdMatch = activity.content.match(/agentId:\s*([a-zA-Z0-9_-]+)/)
      const capturedAgentId = agentIdMatch?.[1]
      if (capturedAgentId && activity.toolUseId) {
        taskToAgentId.set(activity.toolUseId, capturedAgentId)
      }
    }
  }

  // Build the grouped result maintaining chronological order
  const result: (ActivityItem | ActivityGroup)[] = []

  for (const activity of activities) {
    // Skip activities that are children of a Task (they're in their parent's group)
    if (childIds.has(activity.id)) {
      continue
    }

    // Skip TaskOutput activities - their data is attached to parent Task groups
    if (activity.toolName === 'TaskOutput') {
      continue
    }

    // Task/Agent tools become groups with their children
    if (isParentTaskTool(activity.toolName ?? '')) {
      const children = activity.toolUseId
        ? (childrenByParent.get(activity.toolUseId) || [])
        : []

      // Look up TaskOutput data for this Task via the agent ID chain:
      // Task.toolUseId -> agentId -> TaskOutput data
      let taskOutputData: TaskOutputData | undefined
      if (activity.toolUseId) {
        const agentId = taskToAgentId.get(activity.toolUseId)
        if (agentId) {
          taskOutputData = taskOutputByAgentId.get(agentId)
        }
      }

      result.push({
        type: 'group',
        parent: activity,
        children: children.sort((a, b) => a.timestamp - b.timestamp),
        taskOutputData,
      })
    } else {
      // Orphan activity - add directly
      result.push(activity)
    }
  }

  return result
}

/**
 * Counts the total number of activities including those inside groups
 */
export function countTotalActivities(items: (ActivityItem | ActivityGroup)[]): number {
  let count = 0
  for (const item of items) {
    if (isActivityGroup(item)) {
      count += 1 + item.children.length // Parent + children
    } else {
      count += 1
    }
  }
  return count
}

/**
 * POO-533 (M11, 审查中项 17 修订): count activities EXCLUDING ONLY delegate
 * sub-activities — a delegate brain's child is PART of its parent row (one
 * delegation counts as exactly 1, W6 定案), but native Task/Agent children
 * keep today's counting exactly (关着不变 / VA-06: the flag-off fold line is
 * byte-identical to before this card).
 */
export function countTopLevelActivities(activities: ActivityItem[]): number {
  return topLevelActivities(activities).length
}

/**
 * POO-533 (M11, 审查中项 17 修订): the activities that count as their own
 * step — everything EXCEPT children of an existing DELEGATE parent. Every
 * collapsed-summary text/count computation must consume THIS, never the full
 * set, so a delegate brain's sub-activities never leak into the fold line —
 * while Task/Agent sub-activities are counted exactly as before (their
 * children were never excluded).
 */
export function topLevelActivities(activities: ActivityItem[]): ActivityItem[] {
  const delegateParentIds = new Set<string>()
  for (const activity of activities) {
    const name = activity.toolName ?? ''
    if (activity.toolUseId && (name === 'delegate' || name === 'mcp__session__delegate')) {
      delegateParentIds.add(activity.toolUseId)
    }
  }
  return activities.filter(a => !a.parentId || !delegateParentIds.has(a.parentId))
}

// ============================================================================
// 保存到项目文件 entry helpers (POO-367 unit 2/3)
// ============================================================================

/** The controller's originKey convention for a direct file upload. */
export function saveToProjectFileOriginKey(filePath: string): string {
  return `file:${filePath}`
}

/** The controller's originKey convention for a turn-level text save. */
export function saveToProjectTurnOriginKey(messageId: string): string {
  return `turn:${messageId}`
}

/**
 * The controller's originKey convention for a TURN-SCOPED file upload
 * (review P2-3): keyed by the turn FIRST so the green face reflects "did
 * THIS turn upload this file" — a later turn editing the same file starts
 * fresh (its re-upload then walks the conflict dialog into a version bump,
 * PFU-11). The card-header entry keys by block and stays turn-independent.
 */
export function saveToProjectTurnFileOriginKey(messageId: string, filePath: string): string {
  return `turn:${messageId}:file:${filePath}`
}

/** Tool activities whose `toolInput.file_path` names a file the assistant wrote this turn. */
const SAVE_TO_PROJECT_WRITE_TOOLS = new Set(['Write', 'Edit'])

/**
 * The uploadable file set behind the response footer's「保存到项目文件」:
 * files the assistant WROTE this turn (completed Write/Edit tool activities —
 * the tool-result file blocks; TODAY only Write/Edit tool outputs are
 * collected — Bash-written files carry no deterministic path) plus the files
 * the reply's own ```markdown-preview blocks render from (their
 * `src`/`items[].src`).
 * Plain referenced links in the text (old files the reply merely mentions)
 * never appear as preview fences, so they are not collected.
 * Deduped by path, in first-seen order; empty → the reply is text-only and
 * the entry opens the naming dialog instead.
 */
export function turnSaveToProjectFiles(activities: ActivityItem[], responseText: string | undefined): string[] {
  const files: string[] = []
  const seen = new Set<string>()
  const push = (path: string) => {
    if (path.length === 0 || seen.has(path)) return
    seen.add(path)
    files.push(path)
  }
  for (const activity of activities) {
    if (activity.type !== 'tool') continue
    if (!SAVE_TO_PROJECT_WRITE_TOOLS.has(activity.toolName ?? '')) continue
    if (activity.status !== 'completed') continue
    const filePath = activity.toolInput?.file_path
    if (typeof filePath === 'string') push(filePath)
  }
  if (responseText) {
    // ```markdown-preview fenced JSON blocks — the same shape Markdown.tsx
    // renders as preview cards (fences always start at line start).
    const fence = /^[ \t]*```[ \t]*markdown-preview[ \t]*\r?\n([\s\S]*?)```[ \t]*$/gm
    let match: RegExpExecArray | null
    while ((match = fence.exec(responseText)) !== null) {
      for (const item of normalizePreviewItems(parseMarkdownPreviewSpec(match[1] ?? ''))) {
        push(item.src)
      }
    }
  }
  return files
}
