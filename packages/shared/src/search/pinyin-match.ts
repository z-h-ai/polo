/**
 * POO-306 D7 — pinyin-aware search matcher (rules from POO-305 CMD-11).
 *
 * Tiers, highest first (a name hits the highest tier it can; items sort by
 * tier, stable within a tier):
 *   1. `name`                 — raw substring of the name (case-insensitive)
 *   2. `initials-prefix`      — query chars equal the initials of the name's
 *                               FIRST characters, contiguous from the head
 *                               ("zlbz" → 整理本周周报)
 *   3. `initials-subsequence` — query chars appear in order in the initials
 *                               sequence, gaps allowed ("zb" → 整理本周周报)
 *   4. `full-pinyin`          — query is a substring of a full-pinyin
 *                               concatenation, boundary-aligned after the
 *                               first reading ("zhengli" → 整理本周周报)
 *   5. `description`          — raw substring of the description only
 *
 * Normalization rules (probed against pinyin-pro@3.29.5 real output — see
 * the probe record in the POO-306 card report; do NOT assume shapes):
 * - `pinyin(str, { multiple: true })` on a MULTI-char string returns ONE
 *   context-chosen reading per char as a space-joined STRING — polyphone
 *   alternates are lost. All readings therefore come from PER-CHAR calls
 *   with `type: 'array'`:
 *       pinyin(ch, { pattern: 'pinyin', multiple: true, toneType: 'none', type: 'array' })
 *       → string[] of every reading      (重 → ["zhong","chong"])
 *       pinyin(ch, { pattern: 'first',  multiple: true, type: 'array' })
 *       → string[] of every initial      (重 → ["z","c"])
 * - Latin letters and digits pass through as themselves (case-folded here);
 *   every other character (`-`, `_`, spaces, …) is a separator: it splits
 *   the name for the pinyin tiers and never matches inside them.
 * - Per-name normalization is cached (cap 2000, cleared wholesale on
 *   overflow) — the recursion below is cheap but the pinyin lookups are not.
 */

/** The `pinyin` function from pinyin-pro, resolved only via dynamic import. */
type PinyinFn = typeof import('pinyin-pro')['pinyin']

// POO-414 R5 — pinyin-pro (~large) must not sit in the first-screen static
// closure. The matcher starts in substring-only mode; `preloadPinyinMatcher()`
// dynamically imports the module and upgrades tiers 2–4 once it lands.
let pinyinFn: PinyinFn | null = null
let preloadPromise: Promise<void> | null = null

/**
 * Dynamically loads pinyin-pro and upgrades the matcher from substring-only
 * to the full pinyin tiers. Idempotent; safe to call repeatedly. Rejects if
 * the chunk fails to load — callers may retry (a failed attempt resets the
 * cached promise). Normalization cache entries built before the module
 * arrived read Han chars as themselves, so they are dropped on arrival.
 */
export function preloadPinyinMatcher(): Promise<void> {
  preloadPromise ??= import('pinyin-pro')
    .then((module) => {
      pinyinFn = module.pinyin
      normalizedByName.clear()
    })
    .catch((error: unknown) => {
      // Reset so a later call retries instead of caching the failure.
      preloadPromise = null
      throw error
    })
  return preloadPromise
}

export type PinyinMatchTier =
  | 'name'
  | 'initials-prefix'
  | 'initials-subsequence'
  | 'full-pinyin'
  | 'description'

const TIER_RANK: Record<PinyinMatchTier, number> = {
  name: 0,
  'initials-prefix': 1,
  'initials-subsequence': 2,
  'full-pinyin': 3,
  description: 4,
}

export interface PinyinMatchTarget {
  name: string
  description?: string
}

export interface PinyinMatchResult {
  matched: boolean
  tier: PinyinMatchTier | null
}

/** Anything that is not a letter/digit splits the name (see module doc). */
const SEPARATOR_RE = /[^\p{L}\p{N}]/u
const HAN_RE = /\p{Script=Han}/u

interface NormalizedName {
  /** Lowercased raw name (tier 1). */
  lowerName: string
  /** Per non-separator char: every pinyin reading, lowercase, deduped. Non-Han chars read as themselves. */
  readings: string[][]
  /** Per non-separator char: every pinyin initial, lowercase, deduped. Non-Han chars read as themselves. */
  initials: string[][]
}

const CACHE_CAP = 2000
const normalizedByName = new Map<string, NormalizedName>()

function normalizeChar(ch: string, pinyin: PinyinFn): { readings: string[]; initials: string[] } {
  if (HAN_RE.test(ch)) {
    // Probe record: only the per-char call with `type: 'array'` surfaces
    // every polyphone reading; whole-string calls collapse to one reading.
    const readings = pinyin(ch, { pattern: 'pinyin', multiple: true, toneType: 'none', type: 'array' })
      .map(r => r.toLowerCase())
    const initials = pinyin(ch, { pattern: 'first', multiple: true, type: 'array' })
      .map(r => r.toLowerCase())
    return { readings: dedupe(readings), initials: dedupe(initials) }
  }
  const self = ch.toLowerCase()
  return { readings: [self], initials: [self] }
}

function dedupe(values: string[]): string[] {
  return [...new Set(values.filter(v => v.length > 0))]
}

function normalizeName(name: string, pinyin: PinyinFn): NormalizedName {
  const cached = normalizedByName.get(name)
  if (cached) return cached

  const lowerName = name.toLowerCase()
  const readings: string[][] = []
  const initials: string[][] = []
  for (const ch of name) {
    if (SEPARATOR_RE.test(ch)) continue
    const normalized = normalizeChar(ch, pinyin)
    readings.push(normalized.readings)
    initials.push(normalized.initials)
  }

  if (normalizedByName.size >= CACHE_CAP) {
    // Plan D7: cap 2000 — clear wholesale rather than track LRU order.
    normalizedByName.clear()
  }
  const entry: NormalizedName = { lowerName, readings, initials }
  normalizedByName.set(name, entry)
  return entry
}

/** Query for the raw-substring tiers: trimmed, lowercased, kept verbatim. */
function rawQuery(query: string): string {
  return query.trim().toLowerCase()
}

/** Query for the pinyin tiers: separators stripped (they never match there). */
function pinyinQuery(query: string): string {
  return rawQuery(query).split('').filter(ch => !SEPARATOR_RE.test(ch)).join('')
}

/** Tier 2: query equals the initials of the first `query.length` name chars. */
function matchesInitialsPrefix(initials: string[][], query: string): boolean {
  if (query.length === 0 || query.length > initials.length) return false
  for (let i = 0; i < query.length; i++) {
    const charInitials = initials[i]
    const q = query[i]
    if (!charInitials || !q || !charInitials.includes(q)) return false
  }
  return true
}

/** Tier 3: query chars appear in order in the initials sequence (gaps ok). */
function matchesInitialsSubsequence(initials: string[][], query: string): boolean {
  if (query.length === 0 || query.length > initials.length) return false
  let at = 0
  for (const q of query) {
    let found = false
    while (at < initials.length) {
      if (initials[at]?.includes(q)) {
        found = true
        at++
        break
      }
      at++
    }
    if (!found) return false
  }
  return true
}

/**
 * Tier 4: query is a substring of some full-pinyin concatenation. The first
 * matched reading may start mid-reading (so "hengli" finds zheng|li); every
 * following char boundary must align; the query may end inside the last
 * reading. Memoized on (charIndex, queryPos) to stay polynomial.
 */
function matchesFullPinyin(readings: string[][], query: string): boolean {
  const n = readings.length
  if (query.length === 0 || n === 0) return false
  const failed = new Set<string>()

  const consume = (charIdx: number, pos: number, aligned: boolean): boolean => {
    if (pos === query.length) return true
    if (charIdx >= n) return false
    const key = `${charIdx}:${pos}:${aligned ? 1 : 0}`
    if (failed.has(key)) return false
    const options = readings[charIdx]
    if (!options) return false
    for (const reading of options) {
      if (aligned) {
        if (query.startsWith(reading, pos) && consume(charIdx + 1, pos + reading.length, true)) {
          return true
        }
        // The query may END inside this reading.
        if (reading.startsWith(query.slice(pos))) return true
      } else {
        // First consumed reading: any start offset is allowed.
        for (let offset = 0; offset < reading.length; offset++) {
          if (query.startsWith(reading.slice(offset), pos)
            && consume(charIdx + 1, pos + reading.length - offset, true)) {
            return true
          }
        }
      }
    }
    failed.add(key)
    return false
  }

  for (let start = 0; start < n; start++) {
    if (consume(start, 0, false)) return true
  }
  return false
}

/**
 * Matches `query` against one { name, description? } target and reports the
 * highest tier hit. Empty/whitespace-only queries match everything at the
 * top tier (keeps `filterBySearchQuery` trivially "keep all").
 */
export function matchSearchQuery(query: string, item: PinyinMatchTarget): PinyinMatchResult {
  const raw = rawQuery(query)
  if (!raw) return { matched: true, tier: 'name' }

  // POO-414 R5: until pinyin-pro is preloaded (idle prefetch), match the raw
  // substring tiers only — names and descriptions still search normally.
  if (!pinyinFn) {
    if (item.name.toLowerCase().includes(raw)) return { matched: true, tier: 'name' }
    const description = item.description?.trim().toLowerCase()
    if (description && description.includes(raw)) return { matched: true, tier: 'description' }
    return { matched: false, tier: null }
  }

  const target = normalizeName(item.name, pinyinFn)

  // 1. name raw substring (case-insensitive).
  if (target.lowerName.includes(raw)) return { matched: true, tier: 'name' }

  const pin = pinyinQuery(query)
  if (pin.length > 0) {
    // 2. initials contiguous from head.
    if (matchesInitialsPrefix(target.initials, pin)) return { matched: true, tier: 'initials-prefix' }
    // 3. initials in-order subsequence.
    if (matchesInitialsSubsequence(target.initials, pin)) return { matched: true, tier: 'initials-subsequence' }
    // 4. full-pinyin substring, boundary-aligned after the first reading.
    if (matchesFullPinyin(target.readings, pin)) return { matched: true, tier: 'full-pinyin' }
  }

  // 5. description raw substring only (never pinyin-matched).
  const description = item.description?.trim().toLowerCase()
  if (description && description.includes(raw)) return { matched: true, tier: 'description' }

  return { matched: false, tier: null }
}

/**
 * Filters `items` by `query` through {@link matchSearchQuery} and orders the
 * hits by tier (best first), keeping the original order inside one tier.
 * An empty query keeps every item in its original order.
 */
export function filterBySearchQuery<T>(items: T[], query: string, get: (item: T) => PinyinMatchTarget): T[] {
  if (!query.trim()) return [...items]
  const hits: Array<{ item: T; rank: number; index: number }> = []
  items.forEach((item, index) => {
    const result = matchSearchQuery(query, get(item))
    if (result.matched && result.tier) hits.push({ item, rank: TIER_RANK[result.tier], index })
  })
  // Stable: Array.prototype.sort is stable (ES2019+), and the index tiebreak
  // documents the within-tier original-order guarantee explicitly.
  hits.sort((a, b) => a.rank - b.rank || a.index - b.index)
  return hits.map(hit => hit.item)
}
