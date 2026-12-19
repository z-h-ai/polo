/**
 * POO-430 U1 — relative time for the redesigned home (continue card, activity
 * hints). Buckets: 刚刚 → N 分钟前 → N 小时前 → N 天前 → an absolute
 * date (via the current locale's month/day format — zh-Hans renders
 *「12月3日」; POO-430 Fix-B: a stamp from a DIFFERENT year carries the year
 * too —「2025年12月20日」 — a bare month/day would read as this year).
 *
 * Why a NEW util instead of reuse (grep'd renderer, 2026-12):
 * - utils/session.ts:194 `shortTimeLocale` — date-fns formatDistanceToNowStrict
 *   locale for the COMPACT session-list style ("7m"/"2h"), not this shape.
 * - components/automations/utils.ts:14 `formatShortRelativeTime` — hardcoded
 *   English "3m/2h/5d", no i18n, no date fallback.
 * - components/project-skills/project-skills-utils.ts:165
 *   `formatSkillRelativeTime` — date-fns strict distance over an ISO string
 *   (its own month buckets, skills-scoped), copy not from home.time.* keys.
 * None matches the required copy source (home.time.*) or the M月D日 fallback,
 * so this module owns the home shape. Pure: the clock and the translator are
 * parameters, so tests pin behavior without i18next or Date.now.
 *
 * Beyond N days (7, one week — beyond it "N 天前" reads worse than a date)
 * the formatter falls back to an absolute month/day (plus the year when the
 * stamp is not in `now`'s year). Clock skew (future timestamps, NaN) clamps
 * to justNow — fail-safe, never "Invalid Date".
 */

export type HomeRelativeTime =
  | { kind: 'justNow' }
  | { kind: 'minutes'; count: number }
  | { kind: 'hours'; count: number }
  | { kind: 'days'; count: number }
  | { kind: 'older' }

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
/** "N 天前" ceiling: past one week an absolute date is the better copy. */
const RELATIVE_DAY_LIMIT = 7

/**
 * The pure bucketing behind formatHomeRelativeTime. `elapsed = now -
 * timestamp`; negative or non-finite elapsed (clock skew, missing timestamp)
 * lands on justNow so a bad input can never render garbage.
 */
export function resolveHomeRelativeTime(timestamp: number, now: number): HomeRelativeTime {
  const elapsed = now - timestamp
  if (!Number.isFinite(elapsed) || elapsed < MINUTE_MS) return { kind: 'justNow' }
  if (elapsed < HOUR_MS) return { kind: 'minutes', count: Math.floor(elapsed / MINUTE_MS) }
  if (elapsed < DAY_MS) return { kind: 'hours', count: Math.floor(elapsed / HOUR_MS) }
  if (elapsed < RELATIVE_DAY_LIMIT * DAY_MS) {
    return { kind: 'days', count: Math.floor(elapsed / DAY_MS) }
  }
  return { kind: 'older' }
}

export interface FormatHomeRelativeTimeOptions {
  /** BCP-47 locale for the older-branch month/day rendering. */
  locale?: string
  /** Test/DI seam overriding the older-branch date formatting. */
  formatDate?: (date: Date) => string
}

const KEY_BY_KIND: Record<Exclude<HomeRelativeTime['kind'], 'older'>, string> = {
  justNow: 'home.time.justNow',
  minutes: 'home.time.minutesAgo',
  hours: 'home.time.hoursAgo',
  days: 'home.time.daysAgo',
}

/**
 * Formats `timestamp` against `now` using the home.time.* keys (spec item 6):
 * justNow → minutesAgo → hoursAgo → daysAgo → locale month/day (「M月D日」
 * under zh-Hans; the year joins when the stamp is in another year).
 * `translate` is the injected i18next-style lookup so this stays pure; the
 * older branch defaults to Intl month/day for `options.locale`.
 */
export function formatHomeRelativeTime(
  timestamp: number,
  now: number,
  translate: (key: string, values?: Record<string, unknown>) => string,
  options: FormatHomeRelativeTimeOptions = {},
): string {
  const resolved = resolveHomeRelativeTime(timestamp, now)
  if (resolved.kind === 'older') {
    const date = new Date(timestamp)
    if (options.formatDate) return options.formatDate(date)
    // POO-430 Fix-B (review): a month/day alone reads as THIS year — a
    // cross-year stamp would lie (「12月20日」 in 2026 for a 2025 date). The
    // year rides along whenever it differs from `now`'s.
    const sameYear = date.getFullYear() === new Date(now).getFullYear()
    const formatOptions: Intl.DateTimeFormatOptions = sameYear
      ? { month: 'long', day: 'numeric' }
      : { year: 'numeric', month: 'long', day: 'numeric' }
    try {
      return new Intl.DateTimeFormat(options.locale, formatOptions).format(date)
    } catch {
      // A rejected locale (RangeError) degrades to the default locale.
      return new Intl.DateTimeFormat(undefined, formatOptions).format(date)
    }
  }
  return resolved.kind === 'justNow'
    ? translate(KEY_BY_KIND.justNow)
    : translate(KEY_BY_KIND[resolved.kind], { count: resolved.count })
}
