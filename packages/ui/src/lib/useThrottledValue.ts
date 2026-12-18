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
 * setState scheduled while React is COMMITTING a landing's tree is queued on
 * the SyncLane and flushed by commitRoot's tail `flushSyncCallbacks()` — a
 * second root commit nested inside the first, 0 ms after it (measured on the
 * real client: every text landing produced exactly two commits). Both the
 * leading edge and the stream-end final value are now derived DURING RENDER
 * (the React-sanctioned "adjust state when props change" pattern): the value
 * lands within the same render pass — still before the frame paints, which is
 * what review L7 required for the stream-end frame — and the throttle adds
 * ZERO root commits of its own. The trailing update keeps its timer, which
 * fires outside React's work loop like before.
 */
import { useEffect, useRef, useState } from 'react'

/** POO-421 B4 rule 09: the preview line changes at most every 500 ms while
 * the turn streams. */
export const PREVIEW_TEXT_THROTTLE_INTERVAL_MS = 500

export function useThrottledValue<T>(
  value: T,
  throttleActive: boolean,
  intervalMs: number = PREVIEW_TEXT_THROTTLE_INTERVAL_MS,
): T {
  const [displayed, setDisplayed] = useState<T>(value)
  // Timestamp of the last applied change (NaN = fresh session, the next
  // change is a leading edge). NaN instead of a 0 sentinel: performance.now()
  // (review L4) legitimately IS 0 at a fake-clock/test origin, and 0 - 0
  // arithmetic would misread that as "no last applied" forever. The last
  // applied value lets identical values no-op.
  const lastAppliedAtRef = useRef(Number.NaN)
  const lastAppliedValueRef = useRef<T>(value)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The pending trailing timer always lands the LATEST value, so keep it in a
  // ref the callback can read at fire time.
  const latestValueRef = useRef(value)
  latestValueRef.current = value

  // Clear the trailing timer on unmount. Declared BEFORE the render-phase
  // branches below — hooks must run unconditionally on every render.
  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    }
  }, [])

  if (!throttleActive) {
    // Inactive (typically the turn finished): show the final value now and
    // reset so the next streaming session opens on a leading edge. The state
    // adjustment happens in THIS render pass (no layout effect, no sync-lane
    // nested commit — see the POO-423 note above), so the frame that ends a
    // stream already shows the final text.
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    lastAppliedAtRef.current = Number.NaN
    lastAppliedValueRef.current = value
    if (displayed !== value) setDisplayed(value)
    return displayed
  }

  // Nothing new to show (identical to what was last applied). On the FIRST
  // active render the initial state display itself counts as the last
  // change — record its time so the next chunk does not get a spurious
  // leading edge 20 ms later.
  if (value === lastAppliedValueRef.current) {
    if (Number.isNaN(lastAppliedAtRef.current)) lastAppliedAtRef.current = performance.now()
    return displayed
  }

  // Review L4: performance.now — a monotonic clock; Date.now() jumping
  // backward (wall-clock correction) would stretch the current window and
  // delay the trailing update by the size of the jump.
  const now = performance.now()
  const elapsed = now - lastAppliedAtRef.current
  if (Number.isNaN(elapsed) || elapsed >= intervalMs) {
    // Leading edge: at least one interval since the last change. Land the
    // value in THIS render pass (same commit, still pre-paint) instead of a
    // layout effect — no SyncLane nested commit (POO-423 rule 05).
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    lastAppliedAtRef.current = now
    lastAppliedValueRef.current = value
    if (displayed !== value) setDisplayed(value)
    return displayed
  }

  // Inside the interval: schedule ONE trailing update carrying the latest
  // value. A pending timer is left alone — it already fires at the right
  // moment and reads the newest value from the ref.
  if (timerRef.current === null) {
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      const latest = latestValueRef.current
      lastAppliedAtRef.current = performance.now()
      lastAppliedValueRef.current = latest
      setDisplayed(latest)
    }, intervalMs - elapsed)
  }

  return displayed
}
