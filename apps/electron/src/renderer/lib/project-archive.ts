/**
 * POO-537 — project archive, renderer-side helpers (spec D3/D9/D10).
 *
 * Pure split/format/permission helpers PLUS the wire seam the home surfaces
 * use. The seam rides the pm archive channels (POL-397 slice, wired by this
 * card): `pm:archiveProject` / `pm:restoreProject` write and
 * `pm:listArchivedProjects` answers the archived rows AND the C-02 capability
 * verdict — the answer's `contractVersion` literal is 「r4」 exactly when the
 * connected backend serves the archive slice; a legacy backend answers the
 * frozen r1/r2 shape (or 404s) and every archive entry stays hidden while
 * everything else works untouched.
 *
 * Nothing here is an authorization: the caller still re-proves role from the
 * directory row, and the server re-proves it again on every write (the
 * renderer seam merely keeps a member's menu honest — A-07: the direct member
 * call is refused 403 prj_forbidden server-side).
 */

import type { ProjectDirectoryEntry } from './project-directory'
import { readRpcErrorCode } from '../../shared/rpc-error-bridge'

/** The archive surface needs exactly the committed-scope identity. The
 * `organizationEnterpriseId` rides along for ENTERPRISE scopes only (the
 * strict personal wire must not even see the key — POO-269's R2 discipline). */
export interface ProjectArchiveScopeInput {
  accountId: string
  productSpaceId: string
  organizationEnterpriseId?: string
}

/**
 * The 「项目管理员」 gate (spec D3): manager — and, per C10, the PERSONAL
 * project's owner (a personal row has no manager row; its owner IS the
 * admin). A plain member never sees archive actions.
 */
export function projectArchiveRoleCanManage(
  role: ProjectDirectoryEntry['role'],
): boolean {
  return role === 'owner' || role === 'manager'
}

/**
 * Splits the directory into the active (unarchived) and archived partitions.
 * A row without `archivedAt` is unarchived — including every row a backend
 * without the archive slice serves (spec D9). The archived partition sorts
 * newest-archive first (spec D2/D3: 按归档时间从新到旧), ties by stable id.
 * Pure.
 */
export function splitProjectDirectoryByArchive(
  entries: readonly ProjectDirectoryEntry[],
): { active: ProjectDirectoryEntry[]; archived: ProjectDirectoryEntry[] } {
  const active: ProjectDirectoryEntry[] = []
  const archived: ProjectDirectoryEntry[] = []
  for (const entry of entries) {
    if (entry.archivedAt !== undefined) archived.push(entry)
    else active.push(entry)
  }
  archived.sort((left, right) => {
    const leftAt = Date.parse(left.archivedAt ?? '')
    const rightAt = Date.parse(right.archivedAt ?? '')
    if (Number.isFinite(leftAt) && Number.isFinite(rightAt) && leftAt !== rightAt) {
      return rightAt - leftAt
    }
    // Unparseable/absent stamps sink below dated rows; stable id breaks ties.
    const leftFinite = Number.isFinite(leftAt)
    const rightFinite = Number.isFinite(rightAt)
    if (leftFinite !== rightFinite) return leftFinite ? -1 : 1
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  })
  return { active, archived }
}

/**
 * Literal `M 月 D 日` parts of an archive stamp (spec D2: 日期按字面解析) —
 * the calendar date is read straight out of the `YYYY-MM-DD` prefix, never
 * through `new Date('YYYY-MM-DD')` (whose UTC parse shifts the day in
 * west-of-UTC timezones). Null when the stamp carries no usable prefix.
 */
export function parseArchivedMonthDay(
  archivedAt: string | undefined,
): { month: number; day: number } | null {
  if (!archivedAt) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(archivedAt)
  if (!match) return null
  // Groups: 1 = year, 2 = month, 3 = day.
  const month = Number(match[2])
  const day = Number(match[3])
  if (!Number.isInteger(month) || month < 1 || month > 12) return null
  if (!Number.isInteger(day) || day < 1 || day > 31) return null
  return { month, day }
}

/** One normalized archived row (the pm:listArchivedProjects projection). */
export interface ArchivedProjectRow {
  id: string
  name: string
  role: ProjectDirectoryEntry['role']
  purpose?: string
  memberCount?: number
  organizationEnterpriseId?: string
  organizationProductSpaceId: string
  archivedAt: string
}

/**
 * Normalizes one row of the pm:listArchivedProjects answer (either the
 * organization r4 union or the personal one) into the directory-row shape.
 * Rows the backend reports as unarchived (`archivedAt` null/absent) are
 * dropped — an archived list row without a stamp carries no archived-page
 * fact, and inventing one would be a lie (P4 discipline). Tolerant to the
 * frozen shapes an old backend may answer through the union (those bodies
 * fail the C-02 version check upstream and never reach a render).
 */
export function normalizeArchivedRow(
  row: Record<string, unknown>,
  fallbackSpaceId: string,
): ArchivedProjectRow | null {
  if (typeof row.id !== 'string' || row.id.length === 0) return null
  if (typeof row.name !== 'string') return null
  if (typeof row.archivedAt !== 'string' || row.archivedAt.length === 0) return null
  // The wire field is `myRole` (ProjectSummary family); anything off the
  // frozen enum degrades to the unprivileged default (member sees no
  // archive actions — fail-closed).
  const role = row.myRole === 'owner' || row.myRole === 'manager' || row.myRole === 'member'
    ? row.myRole as ProjectDirectoryEntry['role']
    : 'member'
  const purpose = typeof row.purpose === 'string' && row.purpose.length > 0 ? row.purpose : undefined
  const memberCount = typeof row.memberCount === 'number' && Number.isFinite(row.memberCount)
    ? row.memberCount
    : undefined
  const organizationEnterpriseId = typeof row.organizationEnterpriseId === 'string' && row.organizationEnterpriseId.length > 0
    ? row.organizationEnterpriseId
    : undefined
  const organizationProductSpaceId = typeof row.organizationProductSpaceId === 'string' && row.organizationProductSpaceId.length > 0
    ? row.organizationProductSpaceId
    : fallbackSpaceId
  return {
    id: row.id,
    name: row.name,
    role,
    ...(purpose !== undefined ? { purpose } : {}),
    ...(memberCount !== undefined ? { memberCount } : {}),
    ...(organizationEnterpriseId !== undefined ? { organizationEnterpriseId } : {}),
    organizationProductSpaceId,
    archivedAt: row.archivedAt,
  }
}

/** A bridge function that may be absent on stale preloads/tests. */
type OptionalBridge = ((input: unknown) => Promise<unknown>) | undefined

function archiveBridge(name: 'pmArchiveProject' | 'pmRestoreProject' | 'pmListArchivedProjects'): OptionalBridge {
  const api = window.electronAPI as unknown as Record<string, OptionalBridge>
  return typeof api[name] === 'function' ? api[name] : undefined
}

/** POO-586: synchronous bridge-presence check for the archived-list channel.
 * An absent bridge (stale preload, an isolated test mount without the seam)
 * makes the C-02 verdict PROVABLY not-served WITHOUT any async probe, so the
 * surfaces can trust the empty archived partition from the very first render —
 * the all-archived empty-face flash guard must never delay a mount that has no
 * seam to wait for. Never throws (window/electronAPI may both be absent). */
export function projectArchiveBridgePresent(): boolean {
  if (typeof window === 'undefined') return false
  const api = window.electronAPI as unknown as Record<string, OptionalBridge> | undefined
  return typeof api?.pmListArchivedProjects === 'function'
}

/** The per-scope C-02 verdict cache (`accountId:productSpaceId` → served?).
 * A DEFINITIVE answer is cached for the session: r4 = served; a frozen r1/r2
 * body = the backend does not serve the slice (never re-asked — 失败按不可用
 * 处理 applies to the definitive「不支持」verdict). A TRANSPORT failure is NOT
 * cached — it reads as not-served for THIS call and the next Home mount
 * retries, so a probe that raced the fence commit (or a network blip) cannot
 * pin the entries hidden for a whole session. */
const archiveCapabilityByScope = new Map<string, boolean>()

export function __resetProjectArchiveCapabilityForTests(): void {
  archiveCapabilityByScope.clear()
}

/**
 * Whether the connected backend serves the archive slice, for THIS account +
 * space. Probes ONCE per scope (the archived-list read) and caches the
 * verdict: `contractVersion === 'poo205-contract-r4'` = served; a frozen
 * r1/r2 body, a missing bridge (stale preload) or any failure = not served
 * (C-02: every archive entry hidden, everything else untouched).
 */
export async function probeProjectArchiveCapability(
  scope: ProjectArchiveScopeInput,
): Promise<boolean> {
  const key = `${scope.accountId}:${scope.productSpaceId}`
  const cached = archiveCapabilityByScope.get(key)
  if (cached !== undefined) return cached
  const bridge = archiveBridge('pmListArchivedProjects')
  if (!bridge) {
    archiveCapabilityByScope.set(key, false)
    return false
  }
  try {
    // The probe carries the FULL scope: an ENTERPRISE scope must include the
    // organization id or the pm R2 union parses it as the PERSONAL branch and
    // the fence refuses it (pm_scope_changed) — a false「不支持」verdict.
    const input = scope.organizationEnterpriseId !== undefined
      ? { accountId: scope.accountId, productSpaceId: scope.productSpaceId, organizationEnterpriseId: scope.organizationEnterpriseId }
      : { accountId: scope.accountId, productSpaceId: scope.productSpaceId }
    const response = await bridge(input) as
      | { contractVersion?: unknown; projects?: unknown }
      | null
    const served = typeof response?.contractVersion === 'string'
      && response.contractVersion === 'poo205-contract-r4'
      && Array.isArray(response.projects)
    // Cache the DEFINITIVE verdict (r4 vs frozen shape) only.
    archiveCapabilityByScope.set(key, served)
    return served
  } catch {
    // A transport failure reads as not-served for THIS call and is NOT
    // cached: the next mount retries (a probe that raced the fence commit
    // cannot pin the entries hidden for a whole session).
    return false
  }
}

/** The archived read's three-way outcome (POO-537 追修, E2E Bug2/3 — the
 * reconciliation freshness gate needs to know WHY a read produced no rows):
 * - `ok`         — the backend serves the slice and the read landed; `rows`
 *                  is the honest archived partition (newest archive first).
 * - `not-served` — the DEFINITIVE C-02 verdict: the backend has no archive
 *                  slice (frozen r1/r2 shape, absent bridge). The archived
 *                  partition is provably EMPTY — reconciliation may treat
 *                  「不在已归档清单」 as a fact.
 * - `failed`     — a transport failure over a (potentially) SERVING backend:
 *                  the partition is UNKNOWN. Reconciliation must NOT close an
 *                  unlisted live tab on an unknown partition (A-08: 不关活页签)
 *                  — the next reload retries. */
export type ArchivedProjectsRead =
  | { kind: 'ok'; rows: ArchivedProjectRow[] }
  | { kind: 'not-served' }
  | { kind: 'failed' }

/**
 * The archived rows for one scope: normalized directory entries (newest
 * archive first — the backend's order, and normalizeArchivedRow preserves
 * them). See {@link ArchivedProjectsRead} for the three outcomes; UI callers
 * render `ok` rows and keep the archived entries hidden on both other kinds
 * (the next reload retries a `failed` read, and a later-served slice lights
 * the entries up on the next mount).
 */
export async function fetchArchivedProjects(
  scope: ProjectArchiveScopeInput,
): Promise<ArchivedProjectsRead> {
  const key = `${scope.accountId}:${scope.productSpaceId}`
  const bridge = archiveBridge('pmListArchivedProjects')
  if (!bridge) {
    archiveCapabilityByScope.set(key, false)
    return { kind: 'not-served' }
  }
  if (!(await probeProjectArchiveCapability(scope))) {
    // `false` is definitive ONLY when the probe SET the verdict (a frozen
    // r1/r2 body); an unset cache means the probe itself transported-failed —
    // the partition is unknown, never provably empty (A-08 fail-safe).
    return archiveCapabilityByScope.get(key) === false ? { kind: 'not-served' } : { kind: 'failed' }
  }
  try {
    // Same full-scope discipline as the probe: an ENTERPRISE scope must ride
    // the organization id or the pm R2 union parses it as the PERSONAL branch
    // and the fence refuses it.
    const input = scope.organizationEnterpriseId !== undefined
      ? { accountId: scope.accountId, productSpaceId: scope.productSpaceId, organizationEnterpriseId: scope.organizationEnterpriseId }
      : { accountId: scope.accountId, productSpaceId: scope.productSpaceId }
    const response = await bridge(input) as
      | { projects?: unknown }
      | null
    const rows = Array.isArray(response?.projects) ? response!.projects as Array<Record<string, unknown>> : []
    const normalized: ArchivedProjectRow[] = []
    for (const row of rows) {
      const entry = normalizeArchivedRow(row, scope.productSpaceId)
      if (entry) normalized.push(entry)
    }
    return { kind: 'ok', rows: normalized }
  } catch {
    return { kind: 'failed' }
  }
}

/** `pm:archiveProject` write. Throws on failure — the CALLER keeps the card
 * in place and surfaces one error toast (D10: zero optimistic changes). */
export async function requestProjectArchive(
  scope: ProjectArchiveScopeInput,
  projectId: string,
): Promise<void> {
  const bridge = archiveBridge('pmArchiveProject')
  if (!bridge) throw new Error('project archive bridge unavailable')
  const input = scope.organizationEnterpriseId !== undefined
    ? { accountId: scope.accountId, productSpaceId: scope.productSpaceId, organizationEnterpriseId: scope.organizationEnterpriseId, projectId }
    : { accountId: scope.accountId, productSpaceId: scope.productSpaceId, projectId }
  await bridge(input)
}

/** `pm:restoreProject` (POL-397 「恢复」) write. Same failure contract. */
export async function requestProjectUnarchive(
  scope: ProjectArchiveScopeInput,
  projectId: string,
): Promise<void> {
  const bridge = archiveBridge('pmRestoreProject')
  if (!bridge) throw new Error('project restore bridge unavailable')
  const input = scope.organizationEnterpriseId !== undefined
    ? { accountId: scope.accountId, productSpaceId: scope.productSpaceId, organizationEnterpriseId: scope.organizationEnterpriseId, projectId }
    : { accountId: scope.accountId, productSpaceId: scope.productSpaceId, projectId }
  await bridge(input)
}

/**
 * POO-586 review fix (P0-1): the ONE failure copy every 取消归档 entry speaks.
 * The restore write rides an invokeCoded channel, so the permission verdict
 * survives the context bridge — a member whose stale UI still offered a
 * restore (role changed on another device) reads the honest
 * 「恢复需联系管理员」 copy instead of a generic failure; everything else keeps
 * the generic toast (HOME5-A-07/A-13). Shared by HomePage's handler and the
 * TopBar badge executor so the two surfaces cannot drift. Pure — the
 * translator is a parameter (React `t` or the bare `i18n.t` both fit).
 */
export function unarchiveFailureCopy(
  error: unknown,
  translate: (key: string) => string,
): string {
  const code = readRpcErrorCode(error)
  return code === 'prj_forbidden' || code === 'forbidden'
    ? translate('home.projects.archivedRestoreAdminHint')
    : translate('home.projects.unarchiveFailed')
}
