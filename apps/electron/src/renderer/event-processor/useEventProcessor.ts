/**
 * Event Processor Hook
 *
 * Provides the event processor for use in App.tsx.
 * Manages streaming state per session and returns processed events.
 */

import { useCallback, useRef } from 'react'
import * as Sentry from '@sentry/electron/renderer'
import type { Session } from '../../shared/types'
import { processEvent } from './processor'
import type { SessionState, AgentEvent, Effect, StreamingState, ErrorEvent, TypedErrorEvent } from './types'
import { createEmptySession } from './helpers'

/**
 * Report agent error/typed_error events to Sentry as exceptions (not messages).
 * Using captureException gives proper stack traces and better error grouping in Sentry.
 * Called as a side effect after the pure processEvent function returns.
 * Keeps the event processor handlers pure while capturing every agent error shown in chat.
 */
function captureAgentError(event: AgentEvent): void {
  if (event.type === 'error') {
    const errorEvent = event as ErrorEvent
    Sentry.captureException(new Error(errorEvent.error), {
      tags: { errorSource: 'agent' },
      extra: { sessionId: event.sessionId },
    })
  } else if (event.type === 'typed_error') {
    const typedEvent = event as TypedErrorEvent
    const title = typedEvent.error.title ?? 'Agent Error'
    Sentry.captureException(new Error(`${title}: ${typedEvent.error.message}`), {
      tags: {
        errorSource: 'agent',
        errorCode: typedEvent.error.code ?? 'unknown',
      },
      extra: {
        sessionId: event.sessionId,
        // Include error metadata for debugging but omit details/originalError
        // which may contain sensitive user content or file paths
        canRetry: typedEvent.error.canRetry,
      },
    })
  }
}

interface UseEventProcessorResult {
  /**
   * Process an agent event and return the updated session + any side effects
   *
   * @param event - The agent event to process
   * @param currentSession - Current session state (or null if not found)
   * @param workspaceId - Workspace ID for creating new sessions
   * @returns Updated session and any side effects to execute
   */
  processAgentEvent: (
    event: AgentEvent,
    currentSession: Session | null,
    workspaceId: string
  ) => { session: Session; effects: Effect[] }

  /**
   * Clear streaming state for a session (e.g., on error or complete)
   */
  clearStreamingState: (sessionId: string) => void

  /**
   * POO-421: clear the late-delta target for one session, or for ALL sessions
   * when no id is given (account exit / space switch / whole-population
   * rewrite). Used by the same teardown paths that drop the pending
   * text-delta buffers — the target is renderer-only state that must never
   * outlive the session it points into.
   */
  clearLateDeltaTargets: (sessionId?: string) => void

  /**
   * Get current streaming state for a session (for debugging/testing)
   */
  getStreamingState: (sessionId: string) => StreamingState | null
}

/**
 * Hook that provides the event processor
 *
 * Manages streaming state per session (replaces streamingTextRef).
 * All event processing goes through pure functions.
 */
export function useEventProcessor(): UseEventProcessorResult {
  // Streaming state per session (not in React state - just a ref for accumulation)
  const streamingStates = useRef<Map<string, StreamingState>>(new Map())
  // POO-421: the Stop-finalized late-delta target per session (see
  // SessionState.lateDeltaTarget). This hook rebuilds `currentState` for
  // every event, so the target set by handleInterrupted must be carried here
  // for the straggler text_delta (~≤50 ms later) to still see it. Renderer
  // ref only — never persisted, never transmitted.
  const lateDeltaTargets = useRef<Map<string, NonNullable<SessionState['lateDeltaTarget']>>>(new Map())

  const processAgentEvent = useCallback((
    event: AgentEvent,
    currentSession: Session | null,
    workspaceId: string
  ): { session: Session; effects: Effect[] } => {
    // Create empty session if needed
    const session = currentSession ?? createEmptySession(event.sessionId, workspaceId)

    // Build current state
    const currentState: SessionState = {
      session,
      streaming: streamingStates.current.get(event.sessionId) ?? null,
      lateDeltaTarget: lateDeltaTargets.current.get(event.sessionId),
    }

    // Process through pure function
    const result = processEvent(currentState, event)

    // Side effect: capture error events to Sentry (outside the pure processor)
    if (event.type === 'error' || event.type === 'typed_error') {
      captureAgentError(event)
    }

    // Update streaming state ref
    if (result.state.streaming) {
      streamingStates.current.set(event.sessionId, result.state.streaming)
    } else {
      streamingStates.current.delete(event.sessionId)
    }

    // Update the late-delta target ref. Most handlers don't participate in
    // the target's lifecycle (they rebuild SessionState without the field),
    // so an absent field only counts as an explicit clear on text_delta — the
    // one handler that owns the consume-or-clear decision (POO-421: the
    // target must survive `complete` and a queued `user_message` between a
    // Stop and the straggler).
    if (result.state.lateDeltaTarget !== undefined) {
      lateDeltaTargets.current.set(event.sessionId, result.state.lateDeltaTarget)
    } else if (event.type === 'text_delta') {
      lateDeltaTargets.current.delete(event.sessionId)
    }

    return {
      session: result.state.session,
      effects: result.effects,
    }
  }, [])

  const clearStreamingState = useCallback((sessionId: string) => {
    streamingStates.current.delete(sessionId)
    // A session refresh/replace brings fresh messages from the server — any
    // late-delta target pinned to the previous transcript is stale (POO-421).
    lateDeltaTargets.current.delete(sessionId)
  }, [])

  const getStreamingState = useCallback((sessionId: string): StreamingState | null => {
    return streamingStates.current.get(sessionId) ?? null
  }, [])

  const clearLateDeltaTargets = useCallback((sessionId?: string) => {
    if (sessionId === undefined) {
      lateDeltaTargets.current.clear()
    } else {
      lateDeltaTargets.current.delete(sessionId)
    }
  }, [])

  return {
    processAgentEvent,
    clearStreamingState,
    clearLateDeltaTargets,
    getStreamingState,
  }
}
