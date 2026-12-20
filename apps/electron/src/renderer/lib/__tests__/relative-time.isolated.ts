import { describe, expect, it } from 'bun:test'
import { formatHomeRelativeTime, resolveHomeRelativeTime } from '../relative-time'

/**
 * POO-430 U1 — the home relative-time buckets: justNow < 1min, minutes < 1h,
 * hours < 1d, days < 7d, then an absolute month/day date (「M月D日」 under
 * zh-Hans via the Intl default). Pure: the clock and the translator are
 * parameters, so boundaries are pinned without i18next or Date.now.
 */

const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000
const NOW = 1_800_000_000_000

const t = (key: string, values?: Record<string, unknown>): string =>
  values === undefined ? key : `${key}:${JSON.stringify(values)}`

describe('resolveHomeRelativeTime boundaries', () => {
  it('everything below one minute is justNow (including future/NaN clock skew)', () => {
    expect(resolveHomeRelativeTime(NOW, NOW)).toEqual({ kind: 'justNow' })
    expect(resolveHomeRelativeTime(NOW - 1, NOW)).toEqual({ kind: 'justNow' })
    expect(resolveHomeRelativeTime(NOW, NOW - 30_000)).toEqual({ kind: 'justNow' })
    expect(resolveHomeRelativeTime(NOW - MINUTE + 1, NOW)).toEqual({ kind: 'justNow' })
    expect(resolveHomeRelativeTime(Number.NaN, NOW)).toEqual({ kind: 'justNow' })
  })

  it('whole minutes from 1min to <1h, floored', () => {
    expect(resolveHomeRelativeTime(NOW - MINUTE, NOW)).toEqual({ kind: 'minutes', count: 1 })
    expect(resolveHomeRelativeTime(NOW - 90_000, NOW)).toEqual({ kind: 'minutes', count: 1 })
    expect(resolveHomeRelativeTime(NOW - 5 * MINUTE, NOW)).toEqual({ kind: 'minutes', count: 5 })
    expect(resolveHomeRelativeTime(NOW - HOUR + 1, NOW)).toEqual({ kind: 'minutes', count: 59 })
  })

  it('whole hours from 1h to <1d', () => {
    expect(resolveHomeRelativeTime(NOW - HOUR, NOW)).toEqual({ kind: 'hours', count: 1 })
    expect(resolveHomeRelativeTime(NOW - 3 * HOUR - 1, NOW)).toEqual({ kind: 'hours', count: 3 })
    expect(resolveHomeRelativeTime(NOW - DAY + 1, NOW)).toEqual({ kind: 'hours', count: 23 })
  })

  it('whole days from 1d to <7d, then the absolute-date bucket', () => {
    expect(resolveHomeRelativeTime(NOW - DAY, NOW)).toEqual({ kind: 'days', count: 1 })
    expect(resolveHomeRelativeTime(NOW - 6 * DAY, NOW)).toEqual({ kind: 'days', count: 6 })
    expect(resolveHomeRelativeTime(NOW - 7 * DAY + 1, NOW)).toEqual({ kind: 'days', count: 6 })
    expect(resolveHomeRelativeTime(NOW - 7 * DAY, NOW)).toEqual({ kind: 'older' })
    expect(resolveHomeRelativeTime(NOW - 30 * DAY, NOW)).toEqual({ kind: 'older' })
  })
})

describe('formatHomeRelativeTime', () => {
  it('maps buckets onto the home.time.* keys, with {{count}} for the counted ones', () => {
    expect(formatHomeRelativeTime(NOW, NOW, t)).toBe('home.time.justNow')
    expect(formatHomeRelativeTime(NOW - 5 * MINUTE, NOW, t)).toBe('home.time.minutesAgo:{"count":5}')
    expect(formatHomeRelativeTime(NOW - 2 * HOUR, NOW, t)).toBe('home.time.hoursAgo:{"count":2}')
    expect(formatHomeRelativeTime(NOW - 3 * DAY, NOW, t)).toBe('home.time.daysAgo:{"count":3}')
  })

  it('the older branch uses the injected formatter when provided', () => {
    const stamp = new Date(2026, 11, 3, 9, 30).getTime()
    const rendered = formatHomeRelativeTime(stamp, NOW, t, { formatDate: () => '12月3日' })
    expect(rendered).toBe('12月3日')
    const received: { date?: Date } = {}
    formatHomeRelativeTime(stamp, NOW, t, { formatDate: (date) => { received.date = date; return '' } })
    expect(received.date?.getTime()).toBe(stamp)
  })

  it('the older branch defaults to the locale month/day (zh-Hans renders 「M月D日」)', () => {
    // NOW's year, Jan 3 — always in NOW's past (NOW = mid-January), so the
    // same-year branch renders the bare month/day. Built from LOCAL date
    // parts, so the expectation holds in any timezone.
    const year = new Date(NOW).getFullYear()
    const date = new Date(year, 0, 3)
    const expected = new Intl.DateTimeFormat('zh-Hans', { month: 'long', day: 'numeric' }).format(date)
    expect(formatHomeRelativeTime(date.getTime(), NOW, t, { locale: 'zh-Hans' })).toBe(expected)
    // The zh-Hans month/day format is the「M月D日」shape (verified on Node/Bun).
    expect(expected).toMatch(/^\d{1,2}月\d{1,2}日$/)
  })

  it('POO-430 Fix-B: a cross-year stamp carries the year (a bare month/day would read as this year)', () => {
    // The dispatch's pin: now = 2026-12-19, the stamp = last year's 12-20 →
    // the year must ride along (「2025年12月20日」 under zh-Hans).
    const now = new Date(2026, 11, 19).getTime()
    const stamp = new Date(2025, 11, 20).getTime()
    const expected = new Intl.DateTimeFormat('zh-Hans', { year: 'numeric', month: 'long', day: 'numeric' }).format(new Date(2025, 11, 20))
    expect(formatHomeRelativeTime(stamp, now, t, { locale: 'zh-Hans' })).toBe(expected)
    expect(expected).toContain('2025')
    // A same-year stamp keeps the bare month/day (no year noise).
    const thisYear = new Date(2026, 11, 3).getTime()
    const expectedSame = new Intl.DateTimeFormat('zh-Hans', { month: 'long', day: 'numeric' }).format(new Date(2026, 11, 3))
    expect(formatHomeRelativeTime(thisYear, now, t, { locale: 'zh-Hans' })).toBe(expectedSame)
  })

  it('a broken locale tag degrades to the default locale instead of throwing', () => {
    const stamp = new Date(2026, 11, 3).getTime()
    expect(() => formatHomeRelativeTime(stamp, NOW, t, { locale: 'not_a_locale!' })).not.toThrow()
  })
})
