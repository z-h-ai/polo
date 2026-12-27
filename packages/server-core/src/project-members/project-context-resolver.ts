import { getProductSpaceContextStorage } from '@polo-ai/shared/config'
import type { ListProjectsResponse, ProjectSummary } from '@polo-ai/shared/protocol'
import type { TrustedAggregateScopeToken } from '../handlers/rpc/trusted-product-space-account'
import {
  captureTrustedScopeToken,
  getAccountTransitionEpoch,
  getTrustedAccountGeneration,
  isAccountTransitionInProgress,
  resolveTrustedProductSpaceAccountId,
} from '../handlers/rpc/trusted-product-space-account'
import {
  getRuntimeActiveProductSpaceScope,
  getRuntimeFenceGeneration,
} from '../runtime/product-space-executions'
import { getProjectMembersAdmin, type ProjectMembersAdmin } from './admin-client'

export type { ProjectMembersAdmin }

/**
 * POO-205 C7a — the server-side project-context resolver (P3-1).
 *
 * The renderer-supplied `projectContext` snapshot is presentation state, never
 * authority: before a project session is CREATED or before a user message is
 * APPENDED to a project session, the session layer re-proves the caller's
 * membership against polo-admin (`listProjects` for an enterprise space —
 * the same read the projects panel uses; `listPersonalProjects` for a personal
 * space, POO-269 D4) and takes name/purpose/instructions from THAT response.
 *
 * Three outcomes, all fail-closed:
 * - `member`      — the caller's membership and the authoritative snapshot;
 * - `not_member`  — admin answered but the project is not in the caller's
 *                   list (removed, or never a member) → callers refuse with
 *                   `prj_not_found`;
 * - `unavailable` — admin unreachable / 5xx / timeout / no trusted scope:
 *                   callers refuse CREATE (`PROJECT_CONTEXT_UNAVAILABLE`)
 *                   and SEND on the session's persisted snapshot with a
 *                   warning. For a personal space, an admin that predates the
 *                   r2 personal routes (envelope-less 404 / non-r2 2xx body —
 *                   the shapes the pm service classifies as
 *                   `pm_personal_projects_unsupported`) fails the fetch the
 *                   same way and degrades here too.
 *
 * Results are cached per (accountId, organizationEnterpriseId) for the
 * enterprise branch and per (accountId, `personal:{productSpaceId}`) for the
 * personal branch (POO-269 D4) for CACHE_TTL_MS so a burst of sends doesn't
 * hammer admin, concurrent callers for one key share one in-flight fetch, and
 * every successful pm write (project PATCH, member add/update/remove — see
 * service.ts) invalidates the scope's cache so the next send sees fresh
 * instructions. Identity is never invented here: every call re-derives the
 * trusted account/space scope through the same helpers the pm commands use.
 */

/** Context the resolver vouches for (same shape as the session's persisted
 * `projectContext` field; the role/count bookkeeping stays admin-side). */
export interface ResolvedProjectContext {
  name: string
  purpose?: string
  instructions?: string
}

export type ProjectContextResolution =
  | { status: 'member'; context: ResolvedProjectContext }
  | { status: 'not_member' }
  | { status: 'unavailable' }

export interface ResolveProjectContextInput {
  /** The caller's trusted admin account id. */
  accountId: string
  /** The committed product space the caller is operating in. */
  productSpaceId: string
  /** The project-bound session's project id. */
  projectId: string
}

const CACHE_TTL_MS = 30_000
const LIST_TIMEOUT_MS = 3_000

/** The personal segment of a cache key (POO-269 D4): a personal space has no
 * organization id, so the committed personal space id plays its role.
 * PREFIX CONVENTION, not structural isolation: the enterprise segment is
 * currently the bare org id, and `personal:` is what keeps the two segments
 * from colliding. U7a prefixes the enterprise segment too — never match a
 * key's scope by substring without one of the two prefixes. */
const PERSONAL_CACHE_KEY_PREFIX = 'personal:'

/** The only project fields the resolver vouches for — structurally identical
 * on the r1 enterprise summary and the r2 personal summary. */
type ResolvedProjectRow = Pick<ProjectSummary, 'id' | 'name' | 'purpose' | 'instructions'>

interface CacheEntry {
  fetchedAt: number
  projects: ResolvedProjectRow[]
}

const cache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<ResolvedProjectRow[]>>()

/** Test seams: admin adapter + clock, so tests never touch the network. */
let adminAdapter: ProjectMembersAdmin | null = null
let clock: () => number = () => Date.now()

export function setProjectContextResolverAdminForTests(admin: ProjectMembersAdmin | null): void {
  adminAdapter = admin
}

export function setProjectContextResolverClockForTests(now: () => number): void {
  clock = now ?? (() => Date.now())
}

export function resetProjectContextResolverForTests(): void {
  adminAdapter = null
  clock = () => Date.now()
  enterpriseSpaceReader = defaultEnterpriseSpaceReader
  cache.clear()
  inflight.clear()
}

/**
 * Called by the pm write commands in service.ts after a successful project
 * PATCH / membership change: the next send must observe the new instructions
 * (or the removal) instead of a ≤30s-stale cache. Enterprise overload: drops
 * the organization's keys.
 */
export function invalidateProjectContextCache(organizationEnterpriseId?: string): void {
  if (!organizationEnterpriseId) {
    cache.clear()
    return
  }
  dropCacheKeysMatching(key => key.endsWith(`\u0000${organizationEnterpriseId}`))
}

/**
 * POO-269 D4: the personal write commands (pm:createProject and
 * pm:updateProject, service.ts) invalidate by the personal cache segment so
 * the next send re-proves against the fresh r2 read instead of a
 * ≤30s-stale snapshot.
 */
export function invalidatePersonalProjectContextCache(productSpaceId: string): void {
  dropCacheKeysMatching(key => key.endsWith(`\u0000${PERSONAL_CACHE_KEY_PREFIX}${productSpaceId}`))
}

function dropCacheKeysMatching(matches: (key: string) => boolean): void {
  for (const key of cache.keys()) {
    if (matches(key)) cache.delete(key)
  }
}

const cacheKey = (accountId: string, scopeSegment: string): string =>
  `${accountId}\u0000${scopeSegment}`

/**
 * The await-spanning freshness check for the captured token — the same CAS
 * the pm commands apply (service.ts `isAccountScopeTokenCurrent`), inlined
 * here rather than imported so service.ts can depend on this module's
 * invalidation hook without a cycle.
 */
function isScopeTokenCurrent(token: TrustedAggregateScopeToken): boolean {
  if (isAccountTransitionInProgress()) return false
  if (getAccountTransitionEpoch() !== token.transitionEpoch) return false
  if (getTrustedAccountGeneration() !== token.accountGeneration) return false
  if (getRuntimeFenceGeneration() !== token.fenceGeneration) return false
  const runtimeScope = getRuntimeActiveProductSpaceScope()
  return Boolean(
    runtimeScope
    && runtimeScope.accountId === token.accountId
    && runtimeScope.productSpaceId === token.productSpaceId,
  )
}

/**
 * The committed space reader — same source as service.ts's
 * `defaultActiveProductSpaceReader` (the account's verified product-space
 * list). A test seam so resolver tests never touch the preferences file.
 */
type EnterpriseSpaceReader = (accountId: string, productSpaceId: string) => { kind: string; enterpriseId?: string } | null

const defaultEnterpriseSpaceReader: EnterpriseSpaceReader = (accountId, productSpaceId) => {
  const verified = getProductSpaceContextStorage(accountId)?.verifiedContext
  return verified?.list.productSpaces.find(space => space.id === productSpaceId) ?? null
}

let enterpriseSpaceReader: EnterpriseSpaceReader = defaultEnterpriseSpaceReader

/** Test seam: pin the committed-space reader for one file. */
export function setProjectContextResolverSpaceReaderForTests(reader: EnterpriseSpaceReader | null): void {
  enterpriseSpaceReader = reader ?? defaultEnterpriseSpaceReader
}

/**
 * The committed space for the caller, re-derived from the same trusted
 * sources as the pm commands — never from renderer state, as a DISCRIMINATED
 * UNION (POO-269 D4): `enterprise` carries the organization id its projects
 * are read from, `personal` carries the account/space addressing for the r2
 * personal list. `null` means the caller is not proving a committed space
 * right now (signed out, or the runtime fence moved) → `unavailable`.
 */
type ResolvedCommittedScope =
  | { branch: 'enterprise'; organizationEnterpriseId: string; token: TrustedAggregateScopeToken }
  | { branch: 'personal'; accountId: string; productSpaceId: string; token: TrustedAggregateScopeToken }

function resolveCommittedScope(input: ResolveProjectContextInput): ResolvedCommittedScope | null {
  const runtimeScope = getRuntimeActiveProductSpaceScope()
  if (!runtimeScope) return null
  if (runtimeScope.accountId !== input.accountId || runtimeScope.productSpaceId !== input.productSpaceId) {
    return null
  }
  const token = captureTrustedScopeToken()
  if (!token) return null
  if (!isScopeTokenCurrent(token)) return null
  const space = enterpriseSpaceReader(input.accountId, input.productSpaceId)
  if (!space) return null
  if (space.kind === 'enterprise' && space.enterpriseId) {
    return { branch: 'enterprise', organizationEnterpriseId: space.enterpriseId, token }
  }
  // POO-269 D4: the personal committed space re-proves through its own
  // branch — the signed-in account is the space's single owner.
  if (space.kind === 'personal') {
    return { branch: 'personal', accountId: input.accountId, productSpaceId: input.productSpaceId, token }
  }
  return null
}

async function fetchProjectsWithTimeout(
  admin: ProjectMembersAdmin,
  scope: ResolvedCommittedScope,
): Promise<ResolvedProjectRow[]> {
  const request = scope.branch === 'enterprise'
    ? admin.listProjects(scope.organizationEnterpriseId).then(response => response.projects)
    : admin.listPersonalProjects(scope.accountId, scope.productSpaceId).then(response => response.projects)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const projects = await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('project context lookup timed out')), LIST_TIMEOUT_MS)
      }),
    ])
    // POO-537 追修（E2E Bug1）: the scope's ARCHIVED partition rides the SAME
    // read — the r4 default list EXCLUDES archived rows (spec D9), so the
    // pre-write membership re-proof refused every write to an archived
    // project with `prj_not_found` once the backend served the archive slice.
    // The automations scheduler already merges the same two partitions
    // (scheduler.ts listAccountProjectIds); the session path now does too
    // (archivedAt 不改变可写性). The merged rows share the ONE cache entry and
    // its TTL below, so a burst of sends never fires two lists per write.
    const archived = await fetchArchivedPartitionWithTimeout(admin, scope)
    return [...projects, ...archived]
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** The scope's archived partition, BEST-EFFORT with the same deadline: it is
 * consulted only after the default read answered, and any rejection (a
 * backend without the archive slice — 404 / frozen shape, a transient
 * failure, the timeout) contributes nothing instead of failing the
 * resolution. Fail-closed stays byte-identical for non-members (both lists
 * miss → `not_member`), and legacy backends keep today's behavior (nothing
 * can be archived there). An adapter that predates the archive slice (a
 * structural subset — test seams, older embedders) is detected and
 * contributes nothing as well. */
async function fetchArchivedPartitionWithTimeout(
  admin: ProjectMembersAdmin,
  scope: ResolvedCommittedScope,
): Promise<ResolvedProjectRow[]> {
  // Construction is guarded too: an adapter whose archived method throws
  // synchronously (the tests' `boom` stubs) must contribute nothing, not
  // fail the resolution — the promise's own `.catch` below would never
  // attach past a construction-time throw.
  let request: Promise<ResolvedProjectRow[]> | null = null
  try {
    request = scope.branch === 'enterprise'
      ? typeof admin.listArchivedProjects === 'function'
        ? admin.listArchivedProjects(scope.organizationEnterpriseId).then(response => response.projects)
        : null
      : typeof admin.listArchivedPersonalProjects === 'function'
        ? admin.listArchivedPersonalProjects(scope.accountId, scope.productSpaceId).then(response => response.projects)
        : null
  } catch {
    return []
  }
  if (!request) return []
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      request.catch(() => [] as ResolvedProjectRow[]),
      new Promise<ResolvedProjectRow[]>(resolve => {
        timer = setTimeout(() => resolve([]), LIST_TIMEOUT_MS)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function fetchProjectsForScope(
  admin: ProjectMembersAdmin,
  key: string,
  scope: ResolvedCommittedScope,
): Promise<ResolvedProjectRow[]> {
  const existing = inflight.get(key)
  if (existing) return existing
  const pending = fetchProjectsWithTimeout(admin, scope)
    .then(projects => {
      cache.set(key, { fetchedAt: clock(), projects })
      return projects
    })
    .finally(() => {
      if (inflight.get(key) === pending) inflight.delete(key)
    })
  inflight.set(key, pending)
  return pending
}

/**
 * Resolve the authoritative project context for (accountId, productSpaceId,
 * projectId). Never throws: every failure collapses into `unavailable`.
 */
export async function resolveProjectContext(input: ResolveProjectContextInput): Promise<ProjectContextResolution> {
  try {
    const scope = resolveCommittedScope(input)
    if (!scope) return { status: 'unavailable' }
    const admin = adminAdapter ?? getProjectMembersAdmin()
    const key = scope.branch === 'enterprise'
      ? cacheKey(input.accountId, scope.organizationEnterpriseId)
      : cacheKey(input.accountId, `${PERSONAL_CACHE_KEY_PREFIX}${scope.productSpaceId}`)
    const cached = cache.get(key)
    let projects: ResolvedProjectRow[]
    if (cached && clock() - cached.fetchedAt < CACHE_TTL_MS) {
      projects = cached.projects
    } else {
      try {
        projects = await fetchProjectsForScope(admin, key, scope)
      } catch {
        return { status: 'unavailable' }
      }
    }
    // The scope may have moved while admin answered (account switch, space
    // change, fence generation bump): treat the fetch as if it never happened.
    if (!isScopeTokenCurrent(scope.token)) return { status: 'unavailable' }
    const project = projects.find(candidate => candidate.id === input.projectId)
    if (!project) return { status: 'not_member' }
    const context: ResolvedProjectContext = {
      name: project.name,
      ...(project.purpose === undefined ? {} : { purpose: project.purpose }),
      ...(project.instructions === undefined ? {} : { instructions: project.instructions }),
    }
    return { status: 'member', context }
  } catch {
    return { status: 'unavailable' }
  }
}

/**
 * POO-514 V6: the SCOPE-level r3 list for the messaging front desk's project
 * cards — every project of the committed scope the caller can see (member
 * visibility), re-derived from the same trusted sources as
 * {@link resolveProjectContext} and cached under the same discipline. Never
 * throws: every failure collapses to null (= unavailable).
 */
export async function listVisibleProjectsForScope(input: {
  accountId: string
  productSpaceId: string
}): Promise<ResolvedProjectRow[] | null> {
  try {
    const scope = resolveCommittedScope({ accountId: input.accountId, productSpaceId: input.productSpaceId, projectId: '' })
    if (!scope) return null
    const admin = adminAdapter ?? getProjectMembersAdmin()
    const key = scope.branch === 'enterprise'
      ? cacheKey(input.accountId, scope.organizationEnterpriseId)
      : cacheKey(input.accountId, `${PERSONAL_CACHE_KEY_PREFIX}${scope.productSpaceId}`)
    const cached = cache.get(key)
    let projects: ResolvedProjectRow[]
    if (cached && clock() - cached.fetchedAt < CACHE_TTL_MS) {
      projects = cached.projects
    } else {
      try {
        projects = await fetchProjectsForScope(admin, key, scope)
      } catch {
        return null
      }
    }
    if (!isScopeTokenCurrent(scope.token)) return null
    return projects
  } catch {
    return null
  }
}

/** Test helper: the cached ListProjectsResponse bookkeeping, exposed so tests
 * can assert TTL expiry/in-flight dedupe without touching internals. */
export function __projectContextResolverStateForTests(): {
  cachedKeys: () => string[]
  inflightCount: () => number
} {
  return {
    cachedKeys: () => [...cache.keys()],
    inflightCount: () => inflight.size,
  }
}
