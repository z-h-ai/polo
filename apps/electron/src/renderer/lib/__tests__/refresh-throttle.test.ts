import { describe, expect, test } from 'bun:test'
import { FOCUS_REFRESH_MIN_INTERVAL_MS, shouldRefreshOnFocus } from '../refresh-throttle'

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

  test('works with any interval, not just the shipped one', () => {
    expect(shouldRefreshOnFocus(LAST, LAST + 5_000, 5_000)).toBe(true)
    expect(shouldRefreshOnFocus(LAST, LAST + 4_999, 5_000)).toBe(false)
  })
})
