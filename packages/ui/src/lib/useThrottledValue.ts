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
  // Timestamp of the last applied change (0 = fresh session, next change is a
  // leading edge). The last applied value lets identical values no-op.
  const lastAppliedAtRef = useRef(0)
  const lastAppliedValueRef = useRef<T>(value)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The pending trailing timer always lands the LATEST value, so keep it in a
  // ref the callback can read at fire time.
  const latestValueRef = useRef(value)
  latestValueRef.current = value

  useEffect(() => {
    if (!throttleActive) {
      // Inactive (typically the turn finished): show the final value now and
      // reset so the next streaming session opens on a leading edge.
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      lastAppliedAtRef.current = 0
      lastAppliedValueRef.current = value
      setDisplayed(value)
      return
    }

    // Nothing new to show (identical to what was last applied). On the FIRST
    // active render the initial state display itself counts as the last
    // change — record its time so the next chunk does not get a spurious
    // leading edge 20 ms later.
    if (value === lastAppliedValueRef.current) {
      if (lastAppliedAtRef.current === 0) lastAppliedAtRef.current = Date.now()
      return
    }

    const now = Date.now()
    const elapsed = now - lastAppliedAtRef.current
    if (lastAppliedAtRef.current === 0 || elapsed >= intervalMs) {
      // Leading edge: at least one interval since the last change.
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      lastAppliedAtRef.current = now
      lastAppliedValueRef.current = value
      setDisplayed(value)
      return
    }

    // Inside the interval: schedule ONE trailing update carrying the latest
    // value. A pending timer is left alone — it already fires at the right
    // moment and reads the newest value from the ref.
    if (timerRef.current === null) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        const latest = latestValueRef.current
        lastAppliedAtRef.current = Date.now()
        lastAppliedValueRef.current = latest
        setDisplayed(latest)
      }, intervalMs - elapsed)
    }
  }, [value, throttleActive, intervalMs])

  // Clear the trailing timer on unmount.
  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    }
  }, [])

  return displayed
}
