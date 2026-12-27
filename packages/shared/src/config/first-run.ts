import {
  createProductSpaceContextKey,
  type AccountId,
  type ProductSpaceId,
} from '../product-spaces/index.ts';

/**
 * POO-516 V2 — first-run SETUP + 首次认识 preference keys (pure data + sanitize).
 *
 * Every key is isolated by the versioned account/product-space context key
 * (`createProductSpaceContextKey`) — personal and enterprise spaces never
 * share first-run state (SETUP-09). All five keys are OPTIONAL on
 * UserPreferences and shallow-merge in `updatePreferences`: a write that
 * omits a context key keeps the stored one, and a write that omits a field
 * of `setupEntry` keeps that field (SETUP-12 惰性回填 merges
 * `connectedOnceAt` over an existing `dismissedAt` instead of wiping it).
 *
 * This module stays preference-IO-free (same leaf convention as
 * home-quick-access.ts) so the renderer-safe types can be imported without
 * dragging the config directory resolution onto the preload path.
 */

/** Where one「对这个空间的了解」entry came from (SETUP-08 edits both alike). */
export type UserNoteSource = 'insight' | 'user';

/**
 * One entry of the space-notes list (「让 AI 更懂你」/ 交底卡). `id` is the
 * fingerprint of the canonical text — editing the text rotates the id, so an
 * edited entry re-upserts instead of duplicating (接口约定: 条目 id=规范文本
 * 指纹). Deleting an insight entry removes it for good (SETUP-08 删掉不补).
 */
export interface UserNoteEntry {
  id: string
  text: string
  source: UserNoteSource
  /** Epoch millis of the last edit (SETUP-03 「更新于 x 分钟前」). */
  updatedAt: number
  /**
   * Optional provenance tag of the producing surface (e.g. the first-insight
   * run or the tool that wrote the entry). Free-form; display only.
   */
  origin?: string
}

/** One 「可以这样开始」 starter suggestion (SETUP-04, at most MAX 3). */
export interface FirstRunSuggestion {
  id: string
  text: string
  /**
   * POO-516 V16: the project this suggestion targets — the 「开始」 click
   * creates a session IN this project and sends `text` as the first message.
   * Absent = the front desk's own routing decides (no project binding).
   */
  projectId?: string
}

/**
 * The SETUP 小窗 lifecycle markers for one space (SETUP-05/06/12):
 *  - `dismissedAt`  — the user skipped / closed the window (点外部/Esc/×);
 *    never auto-open again (the home entry can still reopen it).
 *  - `connectedOnceAt` — a connector reached 'connected' in this space at
 *    least once; the window never shows again (SETUP-06, SETUP-12 backfill).
 *  - `insightDoneAt` — the first insight finished at least once.
 */
export interface SetupEntryPreference {
  connectedOnceAt?: number
  dismissedAt?: number
  insightDoneAt?: number
  /**
   * POO-516 V13: the number of first-insight RUNS attempted for this space
   * (每空间最多 FIRST_INSIGHT_MAX_RUNS_PER_SPACE 次). Additive on top of the
   * V2 three-field contract; absent on records written before V13 (= 0).
   */
  insightRunCount?: number
}

export type UserNotesByContext = Record<string, UserNoteEntry[]>
/** POO-516 V14 (删除 ledger): the deleted insight-sourced note fingerprints
 * per space — the engine's filter reads this set before writing. */
export type InsightDismissedByContext = Record<string, string[]>
export type SetupEntryByContext = Record<string, SetupEntryPreference>
export type FirstRunSuggestionsByContext = Record<string, FirstRunSuggestion[]>
/** POO-514 V2: project ids excluded from the messaging front desk (「不让前台看」). */
export type FrontDeskExcludedProjectsByContext = Record<string, string[]>

// ---------------------------------------------------------------------------
// Sanitizers (pure) — every writer funnels through these, mirroring the
// sanitizeHomeQuickAccess convention.
// ---------------------------------------------------------------------------

const MAX_NOTE_TEXT_LENGTH = 2000
const MAX_NOTE_ENTRIES_PER_SPACE = 50
const MAX_SUGGESTION_TEXT_LENGTH = 500
const MAX_SUGGESTIONS_PER_SPACE = 3
const MAX_EXCLUDED_PROJECTS_PER_SPACE = 500
const MAX_SETUP_ENTRY_ORIGIN_LENGTH = 200
/** POO-516 修复轮（P1-5a）: sanity bound for the run counter (cap is 2; a
 * corrupted larger value is clamped out rather than persisted verbatim). */
const MAX_INSIGHT_RUN_COUNT = 100

/** Max reasonable persisted context-key length (the JSON tuple budget, 6x-escaped). */
const MAX_CONTEXT_KEY_LENGTH = 4096

function isFiniteMillis(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function sanitizeText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLength) return null
  return trimmed
}

/** Sanitize one note entry; null = drop (invalid shape/text). */
function sanitizeUserNoteEntry(raw: unknown): UserNoteEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const candidate = raw as Partial<UserNoteEntry>
  const id = typeof candidate.id === 'string' ? candidate.id : ''
  const text = sanitizeText(candidate.text, MAX_NOTE_TEXT_LENGTH)
  if (id.length === 0 || id.length > 256 || !text) return null
  if (candidate.source !== 'insight' && candidate.source !== 'user') return null
  if (!isFiniteMillis(candidate.updatedAt)) return null
  const origin = typeof candidate.origin === 'string'
    ? candidate.origin.slice(0, MAX_SETUP_ENTRY_ORIGIN_LENGTH)
    : undefined
  return {
    id,
    text,
    source: candidate.source,
    updatedAt: candidate.updatedAt,
    ...(origin !== undefined ? { origin } : {}),
  }
}

export function sanitizeUserNoteEntries(value: unknown): UserNoteEntry[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const entries: UserNoteEntry[] = []
  for (const raw of value) {
    const entry = sanitizeUserNoteEntry(raw)
    if (!entry || seen.has(entry.id)) continue
    seen.add(entry.id)
    entries.push(entry)
    if (entries.length >= MAX_NOTE_ENTRIES_PER_SPACE) break
  }
  return entries
}

export function sanitizeFirstRunSuggestions(value: unknown): FirstRunSuggestion[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const suggestions: FirstRunSuggestion[] = []
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const candidate = raw as Partial<FirstRunSuggestion>
    const id = typeof candidate.id === 'string' ? candidate.id : ''
    const text = sanitizeText(candidate.text, MAX_SUGGESTION_TEXT_LENGTH)
    if (id.length === 0 || id.length > 256 || !text || seen.has(id)) continue
    seen.add(id)
    const projectId = typeof candidate.projectId === 'string' ? candidate.projectId : undefined
    suggestions.push({ id, text, ...(projectId !== undefined ? { projectId } : {}) })
    if (suggestions.length >= MAX_SUGGESTIONS_PER_SPACE) break
  }
  return suggestions
}

export function sanitizeSetupEntry(value: unknown): SetupEntryPreference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const candidate = value as Partial<SetupEntryPreference>
  const entry: SetupEntryPreference = {}
  if (isFiniteMillis(candidate.connectedOnceAt)) entry.connectedOnceAt = candidate.connectedOnceAt
  if (isFiniteMillis(candidate.dismissedAt)) entry.dismissedAt = candidate.dismissedAt
  if (isFiniteMillis(candidate.insightDoneAt)) entry.insightDoneAt = candidate.insightDoneAt
  // POO-516 修复轮（P1-5a）: the per-space run-cap counter survives the
  // sanitize round-trip — it was dropped here, so reserveRun's
  // read-increment-write kept reading 0 and the 每空间 2 次 cap never tripped.
  if (typeof candidate.insightRunCount === 'number'
    && Number.isFinite(candidate.insightRunCount)
    && Number.isInteger(candidate.insightRunCount)
    && candidate.insightRunCount >= 0
    && candidate.insightRunCount <= MAX_INSIGHT_RUN_COUNT) {
    entry.insightRunCount = candidate.insightRunCount
  }
  return entry
}

export function sanitizeFrontDeskExcludedProjects(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const ids: string[] = []
  for (const raw of value) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 256 || seen.has(raw)) continue
    seen.add(raw)
    ids.push(raw)
    if (ids.length >= MAX_EXCLUDED_PROJECTS_PER_SPACE) break
  }
  return ids
}

function sanitizeByContextMap<T>(value: unknown, sanitizeEntry: (entry: unknown) => T): Record<string, T> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result: Record<string, T> = {}
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (key.length === 0 || key.length > MAX_CONTEXT_KEY_LENGTH) continue
    const entry = sanitizeEntry(raw)
    // Boolean maps may legitimately sanitize to `false`; list maps collapse
    // empty results so the persisted file stays minimal.
    if (typeof entry === 'boolean' || (Array.isArray(entry) ? entry.length > 0 : entry !== null && entry !== undefined && (typeof entry !== 'object' || Object.keys(entry).length > 0))) {
      result[key] = entry
    }
  }
  return result
}

/**
 * Shallow-merge one by-context map: the incoming map's context keys REPLACE
 * their stored values; every other stored context key survives untouched.
 */
export function shallowMergeByContext<T>(
  current: Record<string, T> | undefined,
  updates: Record<string, T> | undefined,
): Record<string, T> {
  return { ...(current ?? {}), ...(updates ?? {}) }
}

/** Shallow-merge the SETUP entry: omitted markers keep their stored value. */
export function shallowMergeSetupEntry(
  current: SetupEntryPreference | undefined,
  patch: SetupEntryPreference | undefined,
): SetupEntryPreference {
  return { ...(current ?? {}), ...(patch ?? {}) }
}

// ---------------------------------------------------------------------------
// Pure decision helpers
// ---------------------------------------------------------------------------

/**
 * SETUP-01/05/06/12 — whether the SETUP 小窗 should open for a space:
 * shown until the user skips it (`dismissedAt`) or any connector has ever
 * reached 'connected' in the space (`connectedOnceAt`, incl. the SETUP-12
 * upgrade backfill).
 */
export function shouldShowFirstRunSetupFromEntry(
  entry: SetupEntryPreference | undefined | null,
): boolean {
  return !(entry?.dismissedAt !== undefined) && !(entry?.connectedOnceAt !== undefined)
}

/** The versioned context key every first-run preference is keyed by. */
export function createFirstRunContextKey(
  accountId: AccountId,
  productSpaceId: ProductSpaceId,
): string {
  return createProductSpaceContextKey(accountId, productSpaceId)
}
