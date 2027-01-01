/**
 * Text Event Handlers
 *
 * Handles text_delta and text_complete events.
 * Pure functions that return new state - no side effects.
 */

import type { SessionState, StreamingState, TextDeltaEvent, TextCompleteEvent } from '../types'
import type { Message } from '../../../shared/types'
import {
  findStreamingMessage,
  findAssistantMessage,
  updateMessageAt,
  appendMessage,
  generateMessageId
} from '../helpers'

/**
 * POO-421: how long the message a user Stop JUST finalized stays the
 * legitimate target for a late `text_delta`. The straggler this exists for is
 * the main process's pending delta batch (≤50 ms, DELTA_BATCH_INTERVAL_MS)
 * landing right after the Stop's terminal `interrupted` + `complete` events —
 * a matter of milliseconds. The window therefore only has to rule out a much
 * later delta that merely RE-USES the same turnId, which happens with Pi: its
 * turn ids are `pi-turn-${turnIndex}__m${subTurnCounter}` with turnIndex
 * restarting at 0 per agent instance, so an old settled answer can carry the
 * identical turnId as a new turn after a restart/rebuild. 5 s is far beyond
 * any real batch straggler while ending that aliasing risk.
 *
 * The window is measured on the MONOTONIC clock (`performance.now()`, both
 * here and at the `interrupted` side that stamps the target — review item):
 * a wall-clock correction jumping backward would stretch the window (and
 * forward would cut it short), while `performance.now()` cannot jump. Same
 * reasoning as the text-delta coalescer's injected `now`.
 */
export const LATE_DELTA_WINDOW_MS = 5000

/**
 * Handle text_delta - accumulate streaming content
 *
 * Creates a new streaming message if none exists, otherwise updates existing.
 * Streaming messages are looked up by turnId, never position.
 *
 * POO-421: a delta can also land just AFTER a user Stop finalized its turn
 * (`interrupted` + `complete` first, then the main process's pending delta
 * batch flushes). Such a straggler is appended to the exact message the Stop
 * settled — `state.lateDeltaTarget`, matched by message id AND turnId within
 * LATE_DELTA_WINDOW_MS — instead of spawning a stray fragment card, without
 * re-opening streaming state. The strict target match (never "the last
 * message with this turnId") is what keeps Pi sessions correct: Pi turn ids
 * restart per agent instance, so an old settled answer can share the new
 * turn's turnId; without a Stop there is no target and a delta still creates
 * a NEW streaming message.
 */
export function handleTextDelta(
  state: SessionState,
  event: TextDeltaEvent
): SessionState {
  const { session, streaming } = state

  // Accumulate in streaming state
  const newStreaming: StreamingState = streaming
    ? {
        ...streaming,
        content: streaming.content + event.delta,
        turnId: event.turnId ?? streaming.turnId
      }
    : {
        content: event.delta,
        turnId: event.turnId
      }

  // Find existing streaming message by turnId
  const streamingIndex = findStreamingMessage(session.messages, event.turnId)

  if (streamingIndex !== -1) {
    // Message exists - update its content
    const currentMsg = session.messages[streamingIndex]
    const updatedSession = updateMessageAt(session, streamingIndex, {
      content: currentMsg.content + event.delta,
    })
    return { session: updatedSession, streaming: newStreaming, lateDeltaTarget: state.lateDeltaTarget }
  }

  // A delta can land AFTER the turn's terminal events of a user Stop: the
  // main process batches deltas for up to 50 ms and sends them after
  // `interrupted` + `complete`. Append it to the exact message the Stop
  // settled (`lateDeltaTarget`) — matched by message id AND turnId, never by
  // position and never by "last message with this turnId" (Pi turn ids
  // restart per agent instance and can alias an older settled answer). The
  // target is KEPT: several straggler batches may follow within the window.
  // `streaming` is returned unchanged — a settled turn must not re-open
  // streaming state — and `lastMessageAt` is not bumped (intermediate text).
  if (
    event.turnId !== undefined &&
    state.lateDeltaTarget !== undefined &&
    state.lateDeltaTarget.turnId === event.turnId &&
    performance.now() - state.lateDeltaTarget.at <= LATE_DELTA_WINDOW_MS
  ) {
    const targetIndex = session.messages.findIndex(
      m => m.id === state.lateDeltaTarget?.messageId
    )
    if (targetIndex !== -1) {
      const target = session.messages[targetIndex]
      const updatedSession = updateMessageAt(session, targetIndex, {
        content: target.content + event.delta,
      })
      return { session: updatedSession, streaming, lateDeltaTarget: state.lateDeltaTarget }
    }
  }

  // No streaming message and no live late-delta target: a genuinely new turn
  // began. Create a new streaming message and drop a stale target.
  // Don't update lastMessageAt for streaming messages (they're intermediate)
  const newMessage: Message = {
    id: generateMessageId(),
    role: 'assistant',
    content: event.delta,
    timestamp: Date.now(),
    isStreaming: true,
    isPending: true,
    turnId: event.turnId,
  }

  return {
    session: appendMessage(session, newMessage, false),
    streaming: newStreaming,
    lateDeltaTarget: undefined,
  }
}

/**
 * Handle text_complete - finalize the streaming message
 *
 * Sets isStreaming: false, isPending: false.
 * If message not found, CREATES it (fixes race condition bug).
 * Uses complete text from SDK (event.text), not accumulated content.
 */
export function handleTextComplete(
  state: SessionState,
  event: TextCompleteEvent
): SessionState {
  const { session, streaming } = state

  // Find message by turnId (try streaming first, then any assistant)
  let msgIndex = findStreamingMessage(session.messages, event.turnId)
  if (msgIndex === -1) {
    msgIndex = findAssistantMessage(session.messages, event.turnId)
  }

  if (msgIndex !== -1) {
    const existingMsg = session.messages[msgIndex]

    // Don't overwrite a completed intermediate message with another intermediate —
    // each thinking block (e.g. Codex reasoning between tool calls) should be distinct
    if (!existingMsg.isStreaming && existingMsg.isIntermediate && event.isIntermediate) {
      msgIndex = -1
    }
  }

  if (msgIndex !== -1) {
    // Update existing message with final content
    // Only update lastMessageAt for final (non-intermediate) messages
    const shouldUpdateTimestamp = !event.isIntermediate
    const existingMsg = session.messages[msgIndex]
    // Fallback chain: SDK event text → accumulated streaming content → existing message content.
    // Guards against SDK quirks or race conditions where event.text arrives empty.
    const resolvedContent = event.text || streaming?.content || existingMsg?.content || ''
    const updatedSession = updateMessageAt(session, msgIndex, {
      // Replace temporary renderer-generated ID with authoritative main-process ID
      // so branchFromMessageId always resolves against persisted session.jsonl.
      ...(event.messageId ? { id: event.messageId } : {}),
      content: resolvedContent,
      isStreaming: false,
      isPending: false,
      isIntermediate: event.isIntermediate,
      turnId: event.turnId,
      parentToolUseId: event.parentToolUseId,
      // POO-260 U-C12（批 3 复查 P1-2）：注入集落消息——实时会话与重载同面。
      ...(event.memoryReferences ? { memoryReferences: event.memoryReferences } : {}),
      // Overwrite text_delta's Date.now() with main process monotonic timestamp
      // This ensures reload order matches live order
      ...(event.timestamp ? { timestamp: event.timestamp } : {}),
    }, shouldUpdateTimestamp)
    // POO-421 review: when the updated message IS the late-delta target and
    // text_complete carries the authoritative main-process id (replacing the
    // temporary renderer id above), rewrite the target to the new id — a kept
    // target would point at a missing id and the ≤50 ms straggler would fall
    // through to a fragment card.
    let lateDeltaTarget = state.lateDeltaTarget
    if (lateDeltaTarget !== undefined && event.messageId && lateDeltaTarget.messageId === existingMsg.id) {
      lateDeltaTarget = { ...lateDeltaTarget, messageId: event.messageId }
    }
    // Keep a pending late-delta target: a Stop's terminal sequence can include
    // a text_complete, and the ≤50 ms delta straggler may still follow it.
    return { session: updatedSession, streaming: null, lateDeltaTarget }
  }

  // Message not found - CREATE IT
  // This handles the race condition where text_complete arrives
  // before text_delta's setSessions has been processed
  const newMessage: Message = {
    id: event.messageId ?? generateMessageId(),
    role: 'assistant',
    content: event.text || streaming?.content || '',
    timestamp: event.timestamp ?? Date.now(),
    isStreaming: false,
    isPending: false,
    isIntermediate: event.isIntermediate,
    turnId: event.turnId,
    parentToolUseId: event.parentToolUseId,
    // POO-260 U-C12（批 3 复查 P1-2）：race 分支同样落注入集。
    ...(event.memoryReferences ? { memoryReferences: event.memoryReferences } : {}),
  }

  // Only update lastMessageAt for final (non-intermediate) messages
  const shouldUpdateTimestamp = !event.isIntermediate

  return {
    session: appendMessage(session, newMessage, shouldUpdateTimestamp),
    streaming: null,
    // Same as above: keep a pending late-delta target alive across
    // text_complete (a Stop straggler may still follow).
    lateDeltaTarget: state.lateDeltaTarget,
  }
}
