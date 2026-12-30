/**
 * POO-196 R3 (consensus P3/D6) — the home "项目" directory device state.
 *
 * One record is a SUCCESSFUL entry into a project on THIS device (P3: 只记
 * 成功进入 — the write happens only after the switch transaction committed
 * and the target scope was actually entered, D13 step 7; B4b/project-entry
 * owns that call site). The records drive ONLY the home card ordering —
 * never an authorization, membership or activity fact, and nothing here
 * fabricates server-side activity.
 *
 * Records are keyed per ACCOUNT (P3 按账号隔离): an account switch can never
 * leak one account's ordering into another's. Persistence is the renderer's
 * localStorage, best-effort and bounded; a corrupted or unavailable store
 * fails closed to an empty record set and the sort degrades to the stable
 * name fallback. Since POO-245 this module also hosts the per
 * account+space DIRECTORY CACHE that feeds the cards themselves (below).
 */

export interface ProjectVisitRecord {
  productSpaceId: string
  /** Epoch ms of the last committed entry on this device. */
  lastEnteredAt: number
}

/**
 * POO-624 (POL-422 members-summary slice): one member preview row of the
 * directory — verbatim the r5 wire item (`ProjectMembersSummaryItem`:
 * accountId / displayName / avatarUrl). `displayName`/`avatarUrl` are
 * nullable — an unnamed/unpictured member falls back to the client-side
 * initials block (existing UserAvatar semantics).
 */
export interface ProjectDirectoryMember {
  accountId: string
  displayName: string | null
  avatarUrl: string | null
}

/**
 * POO-624: read the wire-shaped `members` preview off a project row. A
 * non-array payload or ANY element failing the shape (accountId must be a
 * non-empty string, displayName/avatarUrl string or null) answers
 * `undefined` — fail-closed, the row then simply carries no preview (an
 * r1/r3/r4 row, or a corrupted one). Duplicate accountIds (a backend hiccup
 * or a hand-edited cache frame) keep the FIRST occurrence — one account
 * paints one face. Pure — the caller validates at the wire boundary, never
 * trusting the union's shape alone.
 */
export function projectDirectoryMembersOf(value: unknown): ProjectDirectoryMember[] | undefined {
  if (!Array.isArray(value)) return undefined
  const members: ProjectDirectoryMember[] = []
  const seenAccountIds = new Set<string>()
  for (const item of value) {
    if (!item || typeof item !== 'object') return undefined
    const member = item as Record<string, unknown>
    if (typeof member.accountId !== 'string' || member.accountId.length === 0) return undefined
    if (member.displayName !== null && typeof member.displayName !== 'string') return undefined
    if (member.avatarUrl !== null && typeof member.avatarUrl !== 'string') return undefined
    if (seenAccountIds.has(member.accountId)) continue
    seenAccountIds.add(member.accountId)
    members.push({
      accountId: member.accountId,
      displayName: member.displayName,
      avatarUrl: member.avatarUrl,
    })
  }
  return members
}

/**
 * POO-245 HOME-UI-02…05 — one row of the home project directory, verbatim
 * the projection `pm:listProjects` feeds the cards (name, role, the optional
 * purpose/instructions facts the ENTER path consumes, member count, and the
 * owning org ids the click needs). Moved here from HomePage so the cache
 * below and the page share ONE wire-shaped definition.
 */
export type ProjectDirectoryEntry = {
  id: string
  name: string
  purpose?: string
  /** POO-205: carried so the settings dialog edits the REAL saved value —
   * a projection missing it would blank the field and wipe on save. */
  instructions?: string
  role: 'owner' | 'manager' | 'member'
  memberCount?: number
  /** POO-269 D11: present for ENTERPRISE directory rows only; a personal
   * row (committed personal space) omits the key entirely. */
  organizationEnterpriseId?: string
  organizationProductSpaceId: string
  /** POL-379 (POO-358): the project's file edit policy when the directory
   * row came from an r3 answer. Absent = unknown (an r1 row — no key at all,
   * deliberately NOT null) — the settings view keeps its read-only posture
   * and the entry pipeline passes the absence through untouched. */
  fileEditPolicy?: import('@polo-ai/shared/protocol').ProjectFileEditPolicy
  /** POO-537 (POL-397 archive slice, spec D3): the project's archive moment
   * (ISO instant). ABSENT = unarchived — the rows a backend without the
   * archive slice serves carry no key, and every consumer treats absence as
   * 「未归档」 (spec D9: 后台未上线时一切按未归档处理). */
  archivedAt?: string
  /** POO-624 (POL-422 r5): the per-project members preview (wire-shaped —
   * the cache below and the page share it like every other field here).
   * ABSENT = an r1/r3/r4 row (an older backend, no key at all). */
  members?: ProjectDirectoryMember[]
}

const PROJECT_VISIT_STORAGE_PREFIX = 'poo196.projects:visit-order:'
const PROJECT_VISIT_MAX_ENTRIES = 200
const projectVisitsByAccount = new Map<string, Map<string, number>>()

function storageKey(accountId: string): string {
  return PROJECT_VISIT_STORAGE_PREFIX + accountId
}

function loadVisits(accountId: string): Map<string, number> {
  const cached = projectVisitsByAccount.get(accountId)
  if (cached) return cached
  const records = new Map<string, number>()
  try {
    const raw = window.localStorage.getItem(storageKey(accountId))
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (!key) continue
          if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
            records.set(key, value)
          }
        }
      }
    }
  } catch {
    // Fail closed to an empty record set — never block the directory.
  }
  projectVisitsByAccount.set(accountId, records)
  return records
}

function persistVisits(accountId: string, records: Map<string, number>): void {
  try {
    // Bound the record set: evict the OLDEST entry first.
    while (records.size > PROJECT_VISIT_MAX_ENTRIES) {
      let oldestKey: string | null = null
      let oldestAt = Infinity
      for (const [key, at] of records) {
        if (at < oldestAt) {
          oldestAt = at
          oldestKey = key
        }
      }
      if (oldestKey === null) break
      records.delete(oldestKey)
    }
    const payload: Record<string, number> = {}
    for (const [key, at] of records) payload[key] = at
    window.localStorage.setItem(storageKey(accountId), JSON.stringify(payload))
  } catch {
    // Persistence is best-effort: the in-memory records keep the session order.
  }
}

/**
 * Records one committed entry into `productSpaceId` for `accountId`.
 * Device-local sort preference only — callers must invoke this ONLY after the
 * project was actually entered (a failed entry must not reorder the cards).
 * POO-430 U1: the success path also bumps the per-account visit count (the
 * home onboarding trigger — a best-effort counter, see the module header).
 */
export function recordProjectVisit(accountId: string, productSpaceId: string, now = Date.now()): void {
  if (!accountId || !productSpaceId) return
  const records = loadVisits(accountId)
  records.set(productSpaceId, Math.max(now, 0))
  persistVisits(accountId, records)
  incrementVisitCount(accountId)
}

/**
 * The account's visit records, most recent first. Equal timestamps order by
 * stable productSpaceId (code point ascending) so a same-tick double entry
 * still produces a deterministic order.
 */
export function readProjectVisitOrder(accountId: string): ProjectVisitRecord[] {
  if (!accountId) return []
  return [...loadVisits(accountId).entries()]
    .map(([productSpaceId, lastEnteredAt]) => ({ productSpaceId, lastEnteredAt }))
    .sort((left, right) =>
      right.lastEnteredAt - left.lastEnteredAt
      || (left.productSpaceId < right.productSpaceId ? -1 : left.productSpaceId > right.productSpaceId ? 1 : 0))
}

/** Test-only: drop every per-account visit record (POO-430 U1: pins too). */
// ── P12-5 purpose cache ──────────────────────────────────────────────────────
// The D6 r3 negotiation carries each project's introduction (Enterprise
// purpose). HomePage caches what it fetched here so the session-creation
// path (App.handleCreateSession → projectContext) can attach the SAME
// authoritative projection without a second request. Best-effort memory
// only: a cold renderer simply omits the optional introduction — the title
// always rides the space summary.

const projectPurposesByAccount = new Map<string, Map<string, string>>()

/** Cache fetched purposes per account (called with the r3 directory payload). */
export function rememberProjectPurposes(accountId: string, entries: ReadonlyArray<{ id: string; purpose?: string }>): void {
  let map = projectPurposesByAccount.get(accountId)
  if (!map) {
    map = new Map()
    projectPurposesByAccount.set(accountId, map)
  }
  for (const entry of entries) {
    if (typeof entry.purpose === 'string' && entry.purpose.length > 0) {
      map.set(entry.id, entry.purpose)
    }
  }
}

/** The cached introduction for one project, or undefined when unknown. */
export function readProjectPurpose(accountId: string, productSpaceId: string): string | undefined {
  return projectPurposesByAccount.get(accountId)?.get(productSpaceId)
}

export function __resetProjectVisitsForTests(): void {
  projectPurposesByAccount.clear()
  projectVisitsByAccount.clear()
  projectPinsByAccount.clear()
}

// ── POO-245 HOME-UI-02…05 directory cache ────────────────────────────────────
// The LAST successfully-read directory per ACCOUNT+ORG SPACE, persisted in
// localStorage so a fresh mount (and the first mount after a client restart)
// paints the previous list immediately while the wire read refreshes it in
// the background. The key format is a verified harness contract — do not
// reformat it (`poo196.projects:directory-cache:<accountId>:<productSpaceId>`).
// Reads go to localStorage EVERY time (no in-memory layer): the harness and
// the tests clear the cache by deleting the key, and a module-level Map would
// resurrect deleted entries (the visit-order lesson).

const PROJECT_DIRECTORY_CACHE_PREFIX = 'poo196.projects:directory-cache:'

function directoryCacheStorageKey(accountId: string, productSpaceId: string): string {
  return `${PROJECT_DIRECTORY_CACHE_PREFIX}${accountId}:${productSpaceId}`
}

/** Wire-shape guard: one missing core field or corrupted optional field fails
 * the WHOLE cache read closed (a half-written or malformed projection must
 * never paint as authoritative or crash JSX rendering).
 * POO-269 D11: the enterprise id is OPTIONAL — a personal row omits it; when
 * present (an enterprise row) it must still be a NON-EMPTY string, so a
 * stale/empty value can never pass as an organization row. */
function isProjectDirectoryEntry(value: unknown): value is ProjectDirectoryEntry {
  if (!value || typeof value !== 'object') return false
  const entry = value as Record<string, unknown>
  return typeof entry.id === 'string' && entry.id.length > 0
    && typeof entry.name === 'string'
    && (entry.role === 'owner' || entry.role === 'manager' || entry.role === 'member')
    && (entry.organizationEnterpriseId === undefined
      || (typeof entry.organizationEnterpriseId === 'string' && entry.organizationEnterpriseId.length > 0))
    && typeof entry.organizationProductSpaceId === 'string' && entry.organizationProductSpaceId.length > 0
    && (entry.purpose === undefined || typeof entry.purpose === 'string')
    && (entry.instructions === undefined || typeof entry.instructions === 'string')
    && (entry.memberCount === undefined
      || (typeof entry.memberCount === 'number' && Number.isInteger(entry.memberCount) && entry.memberCount >= 0))
    && (entry.fileEditPolicy === undefined
      || entry.fileEditPolicy === 'everyone'
      || entry.fileEditPolicy === 'managers')
    && (entry.archivedAt === undefined || typeof entry.archivedAt === 'string')
    // POO-624: the members preview must be ABSENT (an old cache frame —
    // pre-r5 — always passes) or pass the wire-shape validation; a
    // half-shaped array fails the WHOLE cache read closed.
    && (entry.members === undefined || projectDirectoryMembersOf(entry.members) !== undefined)
}

/**
 * The cached directory for one account+space, or null when there is none —
 * a missing key, unparsable JSON, a non-array payload or any entry failing
 * the wire-shape guard all degrade to "no cache" (HOME-UI-04 keeps the
 * honest skeleton). Best-effort: storage failures read as no cache.
 */
export function readProjectDirectoryCache(accountId: string, productSpaceId: string): ProjectDirectoryEntry[] | null {
  if (!accountId || !productSpaceId) return null
  try {
    const raw = window.localStorage.getItem(directoryCacheStorageKey(accountId, productSpaceId))
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    const entries: ProjectDirectoryEntry[] = []
    for (const item of parsed) {
      if (!isProjectDirectoryEntry(item)) return null
      // POO-624 review: the guard VALIDATES the members preview, but the raw
      // frame must not pass through as-is — a hand-edited frame carrying a
      // duplicate accountId would paint the same face twice. Push the
      // DEDUPED read instead (first occurrence wins, per the same rule the
      // wire boundary applies); an old frame without the key stays untouched.
      if (item.members === undefined) {
        entries.push(item)
        continue
      }
      const members = projectDirectoryMembersOf(item.members)
      if (members === undefined) return null
      entries.push({ ...item, members })
    }
    return entries
  } catch {
    return null
  }
}

/**
 * Persists the authoritative directory after a SUCCESSFUL read (callers only
 * reach this on a verified wire response). Best-effort: quota/private-mode
 * write failures are swallowed — the page must never notice.
 */
export function rememberProjectDirectory(
  accountId: string,
  productSpaceId: string,
  entries: ReadonlyArray<ProjectDirectoryEntry>,
): void {
  if (!accountId || !productSpaceId) return
  try {
    window.localStorage.setItem(
      directoryCacheStorageKey(accountId, productSpaceId),
      JSON.stringify(entries),
    )
  } catch {
    // Persistence is best-effort: the in-memory page state already holds it.
  }
}

/** Test-only: drop the directory cache (all keys, or one account, or one account+space). */
export function __resetProjectDirectoryCacheForTests(accountId?: string, productSpaceId?: string): void {
  try {
    if (accountId && productSpaceId) {
      window.localStorage.removeItem(directoryCacheStorageKey(accountId, productSpaceId))
      return
    }
    const prefix = accountId
      ? `${PROJECT_DIRECTORY_CACHE_PREFIX}${accountId}:`
      : PROJECT_DIRECTORY_CACHE_PREFIX
    const doomed: string[] = []
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index)
      if (key !== null && key.startsWith(prefix)) doomed.push(key)
    }
    for (const key of doomed) window.localStorage.removeItem(key)
  } catch {
    // Best-effort, like every other touch of the store here.
  }
}

/**
 * The P3 home directory order: pinned projects first (POO-430 U1 — a pin is
 * a USER PREFERENCE that only reorders the cards), then visited projects by
 * recency (stable id breaks ties), then never-visited projects by the
 * CURRENT locale's name comparison, then by id. Within the pinned group —
 * and the unpinned one — the original rules apply unchanged. Pure — no
 * localStorage access, no i18next call — so the HomePage grid stays a
 * deterministic function of its inputs (the pin table is passed in by the
 * caller, read via readProjectPins).
 */
export function sortProjectDirectory<T extends { id: string; name: string }>(
  entries: readonly T[],
  visits: readonly ProjectVisitRecord[],
  locale?: string,
  pins?: readonly ProjectPinRecord[],
): T[] {
  const pinnedIds = new Set<string>()
  if (pins) {
    for (const pin of pins) pinnedIds.add(pin.productSpaceId)
  }
  const enteredAt = new Map<string, number>()
  for (const visit of visits) enteredAt.set(visit.productSpaceId, visit.lastEnteredAt)
  let collator: Intl.Collator | null = null
  try {
    collator = new Intl.Collator(locale)
  } catch {
    collator = null
  }
  const compareNames = (left: T, right: T): number => {
    const byName = collator
      ? collator.compare(left.name, right.name)
      : left.name.localeCompare(right.name)
    return byName || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  }
  return [...entries].sort((left, right) => {
    const leftPinned = pinnedIds.has(left.id)
    const rightPinned = pinnedIds.has(right.id)
    if (leftPinned !== rightPinned) return leftPinned ? -1 : 1
    const leftAt = enteredAt.get(left.id)
    const rightAt = enteredAt.get(right.id)
    if (leftAt !== undefined && rightAt !== undefined) {
      return rightAt - leftAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    }
    if (leftAt !== undefined) return -1
    if (rightAt !== undefined) return 1
    return compareNames(left, right)
  })
}

/**
 * POO-586 review fix (S6): the ONE case-insensitive name search over the
 * project directory — moved here from HomePage so the home hub, the
 * 全部项目 page and the archived-page filter pill all speak the same matcher
 * instead of three inline copies. App-scoped search stays app-only; this one
 * serves the project surfaces. Pure.
 */
export function projectDirectoryMatchesQuery(
  entry: Pick<ProjectDirectoryEntry, 'name'>,
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true
  return entry.name.toLocaleLowerCase().includes(normalizedQuery)
}

// ── POO-430 U1 pin order ─────────────────────────────────────────────────────
// Pins are a USER PREFERENCE that only reorders the home directory — per the
// module header they are never an authorization, membership or activity fact.
// Style mirrors the visit records above: per-account key, bounded record set,
// in-memory cache, best-effort persistence that fails closed.

export interface ProjectPinRecord {
  productSpaceId: string
  /** Epoch ms of the moment the user pinned the project on this device. */
  pinnedAt: number
}

const PROJECT_PIN_STORAGE_PREFIX = 'poo196.projects:pin-order:'
const PROJECT_PIN_MAX_ENTRIES = 200
const projectPinsByAccount = new Map<string, Map<string, number>>()

function pinStorageKey(accountId: string): string {
  return PROJECT_PIN_STORAGE_PREFIX + accountId
}

function loadPins(accountId: string): Map<string, number> {
  const cached = projectPinsByAccount.get(accountId)
  if (cached) return cached
  const records = new Map<string, number>()
  try {
    const raw = window.localStorage.getItem(pinStorageKey(accountId))
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (!key) continue
          if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
            records.set(key, value)
          }
        }
      }
    }
  } catch {
    // Fail closed to an empty pin set — never block the directory.
  }
  projectPinsByAccount.set(accountId, records)
  return records
}

function persistPins(accountId: string, records: Map<string, number>): void {
  try {
    // Bound the record set: evict the OLDEST pin first.
    while (records.size > PROJECT_PIN_MAX_ENTRIES) {
      let oldestKey: string | null = null
      let oldestAt = Infinity
      for (const [key, at] of records) {
        if (at < oldestAt) {
          oldestAt = at
          oldestKey = key
        }
      }
      if (oldestKey === null) break
      records.delete(oldestKey)
    }
    const payload: Record<string, number> = {}
    for (const [key, at] of records) payload[key] = at
    window.localStorage.setItem(pinStorageKey(accountId), JSON.stringify(payload))
  } catch {
    // Persistence is best-effort: the in-memory pins keep the session order.
  }
}

/**
 * Marks `productSpaceId` pinned for `accountId` (user preference only). A
 * re-pin refreshes the pin moment; the directory order is updated on the
 * next read (callers re-read via readProjectPins).
 */
export function pinProject(accountId: string, productSpaceId: string, now = Date.now()): void {
  if (!accountId || !productSpaceId) return
  const records = loadPins(accountId)
  records.set(productSpaceId, Math.max(now, 0))
  persistPins(accountId, records)
}

/** Drops the pin for `productSpaceId` (a no-op when it was never pinned). */
export function unpinProject(accountId: string, productSpaceId: string): void {
  if (!accountId || !productSpaceId) return
  const records = loadPins(accountId)
  if (!records.delete(productSpaceId)) return
  persistPins(accountId, records)
}

/**
 * The account's pin records, most recently pinned first. Equal timestamps
 * order by stable productSpaceId (code point ascending) — same discipline as
 * readProjectVisitOrder.
 */
export function readProjectPins(accountId: string): ProjectPinRecord[] {
  if (!accountId) return []
  return [...loadPins(accountId).entries()]
    .map(([productSpaceId, pinnedAt]) => ({ productSpaceId, pinnedAt }))
    .sort((left, right) =>
      right.pinnedAt - left.pinnedAt
      || (left.productSpaceId < right.productSpaceId ? -1 : left.productSpaceId > right.productSpaceId ? 1 : 0))
}

// ── POO-430 U1 visit count ───────────────────────────────────────────────────
// Counts committed project entries on this device per account — ONLY a
// trigger for the home onboarding/guide surface, never an authorization or
// activity fact (see the module header). A single best-effort number; a
// corrupted or unavailable store reads as 0.

const PROJECT_VISIT_COUNT_PREFIX = 'poo196.projects:visit-count:'
/**
 * POO-430 Fix-B (review): the count key only exists for entries recorded
 * SINCE the U1 counter shipped. A device that already carries visit-ORDER
 * records but no count key is a VETERAN device (it entered projects before
 * the counter existed) — its count seeds at the guide threshold (3) so the
 * first-run guide never shows to an existing user. A genuinely fresh device
 * has neither record and reads 0.
 */
const PROJECT_VISIT_COUNT_VETERAN_SEED = 3

function visitCountStorageKey(accountId: string): string {
  return PROJECT_VISIT_COUNT_PREFIX + accountId
}

function loadVisitCount(accountId: string): number {
  try {
    const raw = window.localStorage.getItem(visitCountStorageKey(accountId))
    if (!raw) return 0
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed)
    }
    return 0
  } catch {
    return 0
  }
}

/**
 * How many committed project entries happened on this device for `accountId`
 * (onboarding-trigger telemetry only — see the module header). A corrupted
 * value reads as 0. POO-430 Fix-B: a MISSING count key over a device that
 * already has visit-order records seeds at the guide threshold (the veteran
 * seeding above) — an existing user is never mistaken for a first-run one.
 */
export function readProjectVisitCount(accountId: string): number {
  if (!accountId) return 0
  try {
    const raw = window.localStorage.getItem(visitCountStorageKey(accountId))
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0) {
        return Math.floor(parsed)
      }
      return 0
    }
  } catch {
    // A corrupted store reads as 0 — the next entry restarts the count.
    return 0
  }
  // No count key: a veteran device (visit-order records predate the counter)
  // seeds at the guide threshold; a fresh device stays at 0.
  return loadVisits(accountId).size > 0 ? PROJECT_VISIT_COUNT_VETERAN_SEED : 0
}

function incrementVisitCount(accountId: string): void {
  try {
    window.localStorage.setItem(
      visitCountStorageKey(accountId),
      JSON.stringify(loadVisitCount(accountId) + 1),
    )
  } catch {
    // Persistence is best-effort: a lost count only delays the guide trigger.
  }
}
