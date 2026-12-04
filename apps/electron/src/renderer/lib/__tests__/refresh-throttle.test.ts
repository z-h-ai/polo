import { describe, expect, test } from 'bun:test'
import { FOCUS_REFRESH_MIN_INTERVAL_MS, shouldRefreshOnFocus, shouldSilentlyResyncConnections } from '../refresh-throttle'

// POO-271 — pure throttle decision for the App-level focus/visibility
// AI-connection refresh. The shipped interval is 60s and the timestamp is a
// GLOBAL last-sync marker, but the decision itself only ever sees the three
// arguments.
describe('shouldRefreshOnFocus (POO-271 focus refresh throttle)', () => {
  const MIN = 60_000
  const LAST = 1_000_000

  test('shipped interval is 60 seconds', () => {
    expect(FOCUS_REFRESH_MIN_INTERVAL_MS).toBe(60_000)
  })

  test('under the interval stays silent', () => {
    expect(shouldRefreshOnFocus(LAST, LAST + MIN - 1, MIN)).toBe(false)
    expect(shouldRefreshOnFocus(LAST, LAST + 1, MIN)).toBe(false)
    expect(shouldRefreshOnFocus(LAST, LAST, MIN)).toBe(false)
  })

  test('at/over the interval refreshes', () => {
    expect(shouldRefreshOnFocus(LAST, LAST + MIN, MIN)).toBe(true)
    expect(shouldRefreshOnFocus(LAST, LAST + MIN + 1, MIN)).toBe(true)
    expect(shouldRefreshOnFocus(LAST, LAST + 10 * MIN, MIN)).toBe(true)
  })

  test('missing timestamp (never synced) refreshes', () => {
    expect(shouldRefreshOnFocus(null, LAST, MIN)).toBe(true)
    expect(shouldRefreshOnFocus(undefined, LAST, MIN)).toBe(true)
  })

  test('non-finite timestamp counts as never synced', () => {
    expect(shouldRefreshOnFocus(Number.NaN, LAST, MIN)).toBe(true)
  })

  test('clock stepped back past the last sync refreshes (review r2 nit 3)', () => {
    // A negative delta must never wedge the refresh off — the window is a
    // rate limit, not a wall-clock correctness proof.
    expect(shouldRefreshOnFocus(LAST, LAST - 1, MIN)).toBe(true)
    expect(shouldRefreshOnFocus(LAST, LAST - 10 * MIN, MIN)).toBe(true)
  })

  test('works with any interval, not just the shipped one', () => {
    expect(shouldRefreshOnFocus(LAST, LAST + 5_000, 5_000)).toBe(true)
    expect(shouldRefreshOnFocus(LAST, LAST + 4_999, 5_000)).toBe(false)
  })
})

// POO-271 review r2 MUST-FIX — the silent triggers may only run when the
// space is ALREADY blocked: adminSyncConnections is destructive on
// non-auth failure (the Main handler wipes the managed connection store),
// so a healthy space must never be re-synced from a silent trigger.
describe('shouldSilentlyResyncConnections (POO-271 review r2 destructive-sync gate)', () => {
  test('an already-blocked space (empty list) allows the silent recovery sync', () => {
    expect(shouldSilentlyResyncConnections({ connectionCount: 0 })).toBe(true)
  })

  test('a healthy space (any connections) never silently re-syncs', () => {
    expect(shouldSilentlyResyncConnections({ connectionCount: 1 })).toBe(false)
    expect(shouldSilentlyResyncConnections({ connectionCount: 5 })).toBe(false)
  })

  test('an unproven count is NOT treated as empty — sync only on provably-zero', () => {
    expect(shouldSilentlyResyncConnections({ connectionCount: Number.NaN })).toBe(false)
  })
})
