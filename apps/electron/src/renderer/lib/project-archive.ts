/**
 * POO-537 — project archive, renderer-side helpers (spec D3/D9/D10).
 *
 * Pure split/format/permission helpers PLUS the wire seam the home surfaces
 * use. The wire seam is the LAST piece of this card: it stays fail-closed
 * (capability = unsupported) until the regenerated POL-397 contract lands and
 * the pm archive channels are wired through the transport — spec C-02 keeps
 * every archive entry hidden meanwhile, so the stub cannot leak a half-built
 * feature into the UI.
 *
 * Nothing here is an authorization: the caller still re-proves role from the
 * directory row, and the server re-proves it again on every write (the
 * renderer seam merely keeps a member's menu honest).
 */

import type { ProjectDirectoryEntry } from './project-directory'

/** The archive write surface needs exactly the committed-scope identity. */
export interface ProjectArchiveScopeInput {
  accountId: string
  productSpaceId: string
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

// ── The wire seam (fail-closed until the POL-397 contract lands) ────────────

/**
 * Whether the connected backend serves the archive slice. The probe is the
 * C-02 switch: a backend without the slice (404 / unknown-method on the
 * archived-list read) keeps every archive entry hidden and everything else
 * working.
 *
 * PHASE STUB (POO-537 Phase 1): the regenerated POL-397 contract had not
 * landed in this tree when this shipped, so the seam answers "unsupported"
 * unconditionally — the honest fail-closed default. Phase 2 replaces this
 * body with the real archived-list probe (and `requestProjectArchive` /
 * `requestProjectUnarchive` with the pm archive channels).
 */
export async function probeProjectArchiveCapability(): Promise<boolean> {
  return false
}

export class ProjectArchiveUnwiredError extends Error {
  constructor() {
    super('project archive wire seam is not connected yet (POL-397 contract pending)')
    this.name = 'ProjectArchiveUnwiredError'
  }
}

/** `pm:archiveProject` write. Phase stub — rejects before any local change. */
export async function requestProjectArchive(
  _scope: ProjectArchiveScopeInput,
  _projectId: string,
): Promise<void> {
  throw new ProjectArchiveUnwiredError()
}

/** `pm:unarchiveProject` (POL-397 「恢复」) write. Phase stub — rejects. */
export async function requestProjectUnarchive(
  _scope: ProjectArchiveScopeInput,
  _projectId: string,
): Promise<void> {
  throw new ProjectArchiveUnwiredError()
}
