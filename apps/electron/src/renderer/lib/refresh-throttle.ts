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
 * fires; nothing waits for a strict exceedance). A clock stepped BACK past
 * the last sync (nowMs < lastSyncAtMs) counts as elapsed — the window's
 * purpose is rate limiting, not correctness of the wall clock, and a
 * negative delta must never silently wedge the refresh off.
 */
export function shouldRefreshOnFocus(
  lastSyncAtMs: number | null | undefined,
  nowMs: number,
  minIntervalMs: number,
): boolean {
  if (lastSyncAtMs === null || lastSyncAtMs === undefined || !Number.isFinite(lastSyncAtMs)) return true
  const elapsedMs = nowMs - lastSyncAtMs
  // Clock stepped back past the last sync: treat the window as spent — a
  // negative delta must never silently wedge the refresh off.
  if (elapsedMs < 0) return true
  return elapsedMs >= minIntervalMs
}

/**
 * POO-271 review r2 — whether a SILENT connection sync may start at all.
 *
 * `adminSyncConnections` is DESTRUCTIVE on non-auth failure: the Main RPC
 * handler wipes the managed connection store on any rejected lookup
 * (server-core admin.ts — pinned by its "temporary connection sync outage"
 * test), so re-syncing a HEALTHY space from a silent trigger (payment-tab
 * leave, window focus) could drop its connections mid-session on a network
 * blip or sleep/wake. The product decision narrows the silent triggers to
 * spaces that are ALREADY blocked: only when the scoped connection list is
 * EMPTY is there nothing left to lose and a re-sync is purely recovery.
 * Anything else (including an unknown/NaN count) must NOT sync — the gate
 * syncs only on provably-zero, never on unproven.
 */
export function shouldSilentlyResyncConnections(input: { connectionCount: number }): boolean {
  return input.connectionCount === 0
}
