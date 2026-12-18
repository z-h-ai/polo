/**
 * POO-421 B4 — throttled mirror of a fast-changing value.
 *
 * While `throttleActive` is true the rendered value changes at most once per
 * `intervalMs`: a leading application when the interval has elapsed since the
 * last change, otherwise ONE trailing update that carries the LATEST value
 * when the interval fires (only one timer at a time — newer values only
 * refresh what the pending timer will land). When `throttleActive` turns
 * false the final value is applied immediately (and any pending timer is
 * cancelled); the next activation starts on a fresh leading edge.
 *
 * Used for the TurnCard header preview text: while the turn streams, the
 * preview follows the streamed thinking content, which used to change on
 * every chunk and restart the crossfade animation per chunk (rule 09).
 *
 * POO-423 (rule 05): the value no longer lands from a useLayoutEffect. A
 * setState scheduled while React is committing a tree is queued on the
 * SyncLane and flushed by commitRoot's tail `flushSyncCallbacks()` — a second
 * root commit nested inside the first, 0 ms after it. Objective facts,
 * measured in the POO-423 isolated harness (happy-dom + react-dom dev build
 * + DevTools-hook commit counter): the pre-POO-423 layout-effect apply
 * produced exactly that nested `priority=1 via flushSyncCallbacks` commit.
 * The per-landing commit PAIR on the real client is a different source at
 * the ChatPage layer (still under investigation — do not attribute it to
 * this hook). With the render-phase derivation below the throttle adds ZERO
 * root commits of its own, and the value still lands within the same render
 * pass — before the frame paints, which is what review L7 required for the
 * stream-end frame. The trailing update keeps its timer, which fires outside
 * React's work loop like before.
 *
 * POO-423 review r1 (StrictMode): the render-phase derivation must compare
 * against STATE, not refs. StrictLegacyMode calls renderWithHooks twice per
 * render: hook state is re-cloned from the last commit for the second pass,
 * while refs mutated by the first pass keep the mutated value. With the
 * last-applied anchors in refs, the second pass saw
 * `Object.is(value, lastAppliedValueRef.current)`, skipped the setDisplayed
 * and returned the stale `displayed` — the leading edge was lost (probe:
 * preview stuck on the first think chunk). The anchors therefore live in one
 * state object, and the trailing ≤interval timer is arranged ONLY in an
 * effect: a discarded render must not schedule timers or fire setState.
 */
import { useEffect, useRef, useState } from 'react'

/** POO-421 B4 rule 09: the preview line changes at most every 500 ms while
 * the turn streams. */
export const PREVIEW_TEXT_THROTTLE_INTERVAL_MS = 500

/** Anchor of the last applied change. STATE, not refs (StrictMode — see the
 * header note). `at` is NaN = fresh session: the next equal-value active
 * render stamps it (so the first changed chunk does not get a spurious
 * leading edge 20 ms later), and the first CHANGED value applies as a
 * leading edge. NaN instead of a 0 sentinel: performance.now() (review L4)
 * legitimately IS 0 at a fake-clock/test origin, and 0 - 0 arithmetic would
 * misread that as "no last applied" forever. */
interface LastApplied<T> {
  value: T
  at: number
}

export function useThrottledValue<T>(
  value: T,
  throttleActive: boolean,
  intervalMs: number = PREVIEW_TEXT_THROTTLE_INTERVAL_MS,
): T {
  const [displayed, setDisplayed] = useState<T>(value)
  const [lastApplied, setLastApplied] = useState<LastApplied<T>>({ value, at: Number.NaN })
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The pending trailing timer always lands the LATEST value, so keep it in a
  // ref the callback can read at fire time. Mirroring a prop into a ref is
  // idempotent, so StrictMode's double render cannot desync it.
  const latestValueRef = useRef(value)
  latestValueRef.current = value

  // Clear the trailing timer on unmount.
  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    }
  }, [])

  // The trailing ≤interval timer is arranged ONLY here, in an effect — never
  // in the render body (a discarded StrictMode/concurrent render must not
  // schedule timers, and timers may only be arranged in effects). The
  // branches mirror the render derivation below.
  useEffect(() => {
    // Inactive: the final value landed in render; drop any pending timer.
    if (!throttleActive) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      return
    }
    // Everything delivered is already on screen (the render derivation
    // applied a leading edge, or the value is unchanged): nothing pending —
    // cancel a stale timer instead of leaving a phantom behind.
    if (Object.is(value, lastApplied.value)) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      return
    }
    // Leading edges land in render — nothing to schedule here.
    const elapsed = performance.now() - lastApplied.at
    if (Number.isNaN(elapsed) || elapsed >= intervalMs) return
    // Inside the interval: ONE trailing timer carrying the latest value. A
    // pending timer is left alone — it already fires at the right moment and
    // reads the newest value from the ref.
    if (timerRef.current !== null) return
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      const latest = latestValueRef.current
      setLastApplied({ value: latest, at: performance.now() })
      setDisplayed(latest)
    }, intervalMs - elapsed)
  }, [value, throttleActive, intervalMs, lastApplied])

  if (!throttleActive) {
    // Inactive (typically the turn finished): show the final value now and
    // reset the anchors so the next streaming session opens on a leading
    // edge. The adjustment happens in THIS render pass (no layout effect, no
    // sync-lane nested commit — see the POO-423 note above), so the frame
    // that ends a stream already shows the final text.
    if (!Object.is(displayed, value)) setDisplayed(value)
    if (!Number.isNaN(lastApplied.at) || !Object.is(lastApplied.value, value)) {
      setLastApplied({ value, at: Number.NaN })
    }
    return displayed
  }

  // Nothing new to show (identical to what was last applied). On the FIRST
  // active render the initial state display itself counts as the last
  // change — stamp its time so the next chunk does not get a spurious
  // leading edge 20 ms later.
  if (Object.is(value, lastApplied.value)) {
    if (Number.isNaN(lastApplied.at)) setLastApplied({ value: lastApplied.value, at: performance.now() })
    return displayed
  }

  // Review L4: performance.now — a monotonic clock; Date.now() jumping
  // backward (wall-clock correction) would stretch the current window and
  // delay the trailing update by the size of the jump.
  const now = performance.now()
  const elapsed = now - lastApplied.at
  if (Number.isNaN(elapsed) || elapsed >= intervalMs) {
    // Leading edge: at least one interval since the last change. Land the
    // value in THIS render pass (same commit, still pre-paint) instead of a
    // layout effect — no SyncLane nested commit (POO-423 rule 05). Any stale
    // trailing timer is cancelled by the effect above, which re-runs when
    // `lastApplied` changes.
    if (!Object.is(displayed, value)) setDisplayed(value)
    setLastApplied({ value, at: now })
    return displayed
  }

  // Inside the interval: the trailing timer carries the LATEST value; the
  // effect above owns the scheduling.
  return displayed
}
