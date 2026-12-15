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
 */
export function recordProjectVisit(accountId: string, productSpaceId: string, now = Date.now()): void {
  if (!accountId || !productSpaceId) return
  const records = loadVisits(accountId)
  records.set(productSpaceId, Math.max(now, 0))
  persistVisits(accountId, records)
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

/** Test-only: drop every per-account visit record. */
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
      entries.push(item)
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
 * The P3 home directory order: visited projects first by recency (stable id
 * breaks ties), then never-visited projects by the CURRENT locale's name
 * comparison, then by id. Pure — no localStorage access, no i18next call —
 * so the HomePage grid stays a deterministic function of its inputs.
 */
export function sortProjectDirectory<T extends { id: string; name: string }>(
  entries: readonly T[],
  visits: readonly ProjectVisitRecord[],
  locale?: string,
): T[] {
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
