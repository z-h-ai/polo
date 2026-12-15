import * as React from 'react'

/**
 * POO-384 U9 (Q12) — the resume signal behind the project surfaces'
 * event-driven refresh. Listens for `visibilitychange`→visible and window
 * `focus` (the App.tsx / projectPrompts precedent), coalesces the burst one
 * user action produces (a tab switch fires both events) behind one throttle
 * window, and answers an EVER-INCREASING counter: consumers add it to an
 * effect's dependency array so each new count runs exactly one quiet
 * background revalidation (PFR-57) — no interval polling anywhere. Events
 * inside the throttle window are merged into the bump they were too late
 * for; the accepted visibility trade-off (Q12 裁决) is that a throttled
 * window is skipped entirely.
 *
 * `enabled=false` keeps no listeners and the counter parked; enabling re-arms
 * with a fresh throttle window.
 */
export function useResumeSignal(enabled: boolean, throttleMs = 15_000): number {
  const [signal, setSignal] = React.useState(0)
  React.useEffect(() => {
    if (!enabled) return
    let lastAt = 0
    const bump = () => {
      const now = Date.now()
      if (now - lastAt < throttleMs) return
      lastAt = now
      setSignal((count) => count + 1)
    }
    const handleFocus = () => bump()
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') bump()
    }
    window.addEventListener('focus', handleFocus)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      window.removeEventListener('focus', handleFocus)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [enabled, throttleMs])
  return signal
}
