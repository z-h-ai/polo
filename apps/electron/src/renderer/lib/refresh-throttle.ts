/**
 * POO-271 — pure throttle decision for the focus/visibility AI-connection
 * refresh.
 *
 * AI connections used to re-sync only at startup and on space switch, so a
 * recharge / redemption / gift made outside those moments left the space
 * blocked until the next re-login. The App-level focus refresh re-runs the
 * scoped connection sync when the window regains focus (or the document
 * turns visible), throttled by a GLOBAL last-sync marker: every sync start —
 * startup, space switch, payment-tab leave, focus — refreshes the marker, so
 * whichever trigger fires first owns the interval window and the later ones
 * stay silent. Overlap (a second sync while one is still in flight) is the
 * caller's concern; here it is only about time.
 */

/** Focus refreshes are allowed at most once per interval. */
export const FOCUS_REFRESH_MIN_INTERVAL_MS = 60_000

/**
 * Whether a focus-triggered refresh may start now.
 *
 * A missing (null/undefined) or non-finite timestamp means "never synced" —
 * always refresh. Otherwise refresh only when at least `minIntervalMs` has
 * elapsed since the last sync START (>= is deliberate: "at 60s" already
 * fires; nothing waits for a strict exceedance).
 */
export function shouldRefreshOnFocus(
  lastSyncAtMs: number | null | undefined,
  nowMs: number,
  minIntervalMs: number,
): boolean {
  if (lastSyncAtMs === null || lastSyncAtMs === undefined || !Number.isFinite(lastSyncAtMs)) return true
  return nowMs - lastSyncAtMs >= minIntervalMs
}
