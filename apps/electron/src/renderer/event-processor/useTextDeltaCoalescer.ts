/**
 * useTextDeltaCoalescer (POO-421 B1)
 *
 * Owns the renderer's text-delta coalescer in a ref and exposes the
 * schedule/flush/drop surface App.tsx's `onSessionEvent` handler routes
 * through. Kept OUT of `useEventProcessor.ts` on purpose (that file is being
 * touched by another card); `clearStreamingState` callers flush first via
 * `flush(sessionId)` before clearing the streaming accumulator, so a session
 * refresh/switch never lands stale text after the fresh state.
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
  /** True while the session has a pending (deferred) buffer. */
  hasPending: (sessionId: string) => boolean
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
        now: () => Date.now(),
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

  const { schedule, flush, drop, hasPending } = coalescerRef.current
  return { schedule, flush, drop, hasPending }
}
