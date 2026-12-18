/**
 * Text Delta Coalescer (POO-421 B1)
 *
 * Bounds the per-session CONTENT commit frequency during streaming: without
 * it, every streamed `text_delta` triggers one full React commit (~9 ms of
 * main-thread work each), while the visible response text only refreshes
 * every 300 ms anyway.
 *
 * Semantics per session (rules 01–04 of card POO-421 / PERF2B):
 * - only `text_delta` events are coalesced — any other event lands the
 *   session's pending buffer first (`flush`), so event order never changes;
 * - the first delta after ≥ `STREAM_TEXT_COMMIT_MIN_INTERVAL_MS` idle is
 *   applied immediately (leading edge — 首片立即落地);
 * - deltas arriving within the interval of the last apply are merged into
 *   ONE `text_delta` event (`delta` concatenated in arrival order, all other
 *   fields copied from the FIRST merged event) that lands when the timer
 *   fires;
 * - a delta whose `turnId` differs from the pending buffer's flushes the
 *   buffer first (thinking segments never bleed into each other);
 * - `flush` lands a pending buffer immediately (the App routing flushes
 *   before every non-delta event: stop, complete, error, tool, status, …);
 *   `flushAll` lands everything (teardown); `drop` discards a session's
 *   buffer AND its last-applied timestamp (session deleted); `dropAll`
 *   discards every buffer and timestamp (account exit / space switch —
 *   text for sessions about to be evicted must neither land nor linger);
 * - different sessions coalesce independently.
 *
 * Equivalence guarantee: `handleTextDelta` is a pure concatenation, so a
 * merged delta produces byte-identical session content to applying the
 * deltas one by one (message id/timestamp come from the first delta either
 * way — see __tests__/text-delta-coalescer.isolated.ts, which runs the REAL
 * `processEvent` through both paths).
 *
 * The clock and timer are injected so the timing rules are unit-testable
 * without real timers.
 */

import type { TextDeltaEvent } from './types'

/** Rule 02: minimum interval between content commits of ONE session. */
export const STREAM_TEXT_COMMIT_MIN_INTERVAL_MS = 100

export interface TextDeltaCoalescerDeps {
  /** Current time in ms (injected for tests). */
  now: () => number
  /** Schedule `callback` after `delayMs` (injected for tests). */
  setTimer: (callback: () => void, delayMs: number) => unknown
  /** Cancel a previously scheduled timer (injected for tests). */
  clearTimer: (handle: unknown) => void
}

/** The commit sink: applies one (possibly merged) `text_delta` through the
 * SAME path a non-deferred event takes. */
export type TextDeltaApplier = (event: TextDeltaEvent) => void

interface PendingBuffer {
  /** The FIRST merged event — the landed event copies all of its fields. */
  firstEvent: TextDeltaEvent
  /** Deltas concatenated in arrival order. */
  delta: string
  timer: unknown
}

export interface TextDeltaCoalescer {
  /**
   * Offer one `text_delta`. Returns `true` when the delta was DEFERRED into
   * the pending buffer (it will land via the applier on timer fire or flush);
   * `false` means the applier has ALREADY been called with this exact delta
   * (leading edge) and the caller must not apply it again.
   */
  schedule: (sessionId: string, event: TextDeltaEvent) => boolean
  /** Land the session's pending buffer immediately, if any. */
  flush: (sessionId: string) => void
  /** Land every pending buffer (teardown). */
  flushAll: () => void
  /** Discard the session's pending buffer and last-applied timestamp
   * without landing it (deleted session). */
  drop: (sessionId: string) => void
  /** Discard EVERY pending buffer and last-applied timestamp without
   * landing them (account exit / space switch). */
  dropAll: () => void
  /** True while the session has a pending (deferred) buffer. */
  hasPending: (sessionId: string) => boolean
}

export function createTextDeltaCoalescer(
  deps: TextDeltaCoalescerDeps,
  apply: TextDeltaApplier,
): TextDeltaCoalescer {
  const { now, setTimer, clearTimer } = deps
  const minIntervalMs = STREAM_TEXT_COMMIT_MIN_INTERVAL_MS

  /** sessionId → deferred buffer (at most ONE per session — rule 02). */
  const pending = new Map<string, PendingBuffer>()
  /** sessionId → ms timestamp of the last landed apply (immediate or timer). */
  const lastAppliedAt = new Map<string, number>()

  const landBuffer = (sessionId: string): void => {
    const buffer = pending.get(sessionId)
    if (!buffer) return
    pending.delete(sessionId)
    if (buffer.timer !== null) clearTimer(buffer.timer)
    lastAppliedAt.set(sessionId, now())
    apply({ ...buffer.firstEvent, delta: buffer.delta })
  }

  const schedule = (sessionId: string, event: TextDeltaEvent): boolean => {
    const existing = pending.get(sessionId)
    if (existing) {
      // Rule 03: a delta of ANOTHER turn never merges into the pending one —
      // land what came before, then treat this delta on its own.
      if (existing.firstEvent.turnId !== event.turnId) {
        landBuffer(sessionId)
      } else {
        existing.delta += event.delta
        return true
      }
    }

    // Leading edge (rule 02): the session has been idle for at least the
    // interval — apply this delta immediately and open a fresh window.
    const appliedAt = lastAppliedAt.get(sessionId)
    const elapsed = appliedAt === undefined ? Number.POSITIVE_INFINITY : now() - appliedAt
    if (elapsed >= minIntervalMs) {
      lastAppliedAt.set(sessionId, now())
      apply(event)
      return false
    }

    // Inside the interval: buffer this delta as the FIRST of a new merged
    // event; the single timer lands it when the window closes.
    const buffer: PendingBuffer = {
      firstEvent: event,
      delta: event.delta,
      timer: null,
    }
    buffer.timer = setTimer(() => {
      landBuffer(sessionId)
    }, minIntervalMs - elapsed)
    pending.set(sessionId, buffer)
    return true
  }

  const flush = (sessionId: string): void => {
    landBuffer(sessionId)
  }

  const flushAll = (): void => {
    for (const sessionId of [...pending.keys()]) {
      landBuffer(sessionId)
    }
  }

  // Review N4: the drop paths also forget the last-applied timestamp —
  // otherwise the map grows with every session id ever seen, and a deleted
  // + recreated id would inherit the dead session's throttle window.
  const drop = (sessionId: string): void => {
    const buffer = pending.get(sessionId)
    if (buffer) {
      pending.delete(sessionId)
      if (buffer.timer !== null) clearTimer(buffer.timer)
    }
    lastAppliedAt.delete(sessionId)
  }

  const dropAll = (): void => {
    for (const buffer of pending.values()) {
      if (buffer.timer !== null) clearTimer(buffer.timer)
    }
    pending.clear()
    lastAppliedAt.clear()
  }

  const hasPending = (sessionId: string): boolean => pending.has(sessionId)

  return { schedule, flush, flushAll, drop, dropAll, hasPending }
}
