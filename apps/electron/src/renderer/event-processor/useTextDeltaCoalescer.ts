/**
 * useTextDeltaCoalescer (POO-421 B1)
 *
 * Owns the renderer's text-delta coalescer in a ref and exposes the
 * schedule/flush/drop/dropAll surface App.tsx's `onSessionEvent` routing
 * (routeAgentEvent) and teardown paths go through. Kept OUT of
 * `useEventProcessor.ts` on purpose (that file is being touched by another
 * card); `clearStreamingState` callers flush first via `flush(sessionId)`
 * before clearing the streaming accumulator, so a session refresh/switch
 * never lands stale text after the fresh state.
 *
 * The applier is captured in a ref: the coalescer always commits through the
 * CURRENT `commitAgentEvent` closure (same commit path as non-deferred
 * events), while the coalescer instance itself survives re-renders so its
 * per-session buffers and timers persist across them.
 *
 * On unmount every pending buffer is landed (nothing streamed is lost).
 */

import { useEffect, useRef } from 'react'
import { createTextDeltaCoalescer, type TextDeltaCoalescer } from './text-delta-coalescer'
import type { TextDeltaEvent } from './types'

export interface UseTextDeltaCoalescerResult {
  /** Offer one text_delta; `true` = deferred into the pending buffer. */
  schedule: (sessionId: string, event: TextDeltaEvent) => boolean
  /** Land the session's pending buffer immediately, if any. */
  flush: (sessionId: string) => void
  /** Discard the session's pending buffer (session deleted). */
  drop: (sessionId: string) => void
  /** Discard EVERY pending buffer (account exit / space switch — review L1). */
  dropAll: () => void
}

export function useTextDeltaCoalescer(
  apply: (event: TextDeltaEvent) => void,
): UseTextDeltaCoalescerResult {
  const applyRef = useRef(apply)
  applyRef.current = apply

  const coalescerRef = useRef<TextDeltaCoalescer | null>(null)
  if (!coalescerRef.current) {
    coalescerRef.current = createTextDeltaCoalescer(
      {
        // Review L4: a monotonic clock — Date.now() jumps BACKWARD on wall
        // clock corrections, which would stretch a trailing window by the
        // size of the jump. performance.now() is monotonic (and mocked by
        // the test runners' fake timers, so tests stay deterministic).
        now: () => performance.now(),
        setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
        clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      },
      (event) => applyRef.current(event),
    )
  }

  // Teardown: land every pending buffer so nothing streamed is lost.
  useEffect(() => {
    const coalescer = coalescerRef.current
    return () => {
      coalescer?.flushAll()
    }
  }, [])

  const { schedule, flush, drop, dropAll } = coalescerRef.current
  return { schedule, flush, drop, dropAll }
}
