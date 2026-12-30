import { AdminError } from '@polo-ai/shared/admin'
import {
  decideDefaultProjectEntry,
  getDefaultProjectEntry,
  setDefaultProjectEntry,
} from '@polo-ai/shared/config'
import { getProductSpaceContextStorage } from '@polo-ai/shared/config'
import type {
  DefaultProjectEntryDecision,
  DefaultProjectEntryMarker,
  DefaultProjectEntryListState,
  DefaultProjectEntrySpaceKind,
} from '@polo-ai/shared/config'
import { writeDiagEvent } from '@polo-ai/shared/diagnostics'
import { createProductSpaceContextKey, type TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type {
  ListOrganizationColleaguesResponse,
  ListOrganizationColleaguesResponseR4,
  ListPersonalProjectsResponse,
  ListProjectMembersResponse,
  ListProjectMembersResponseR4,
  ListProjectsResponseNegotiated,
  PmAddProjectMembersInput,
  PmCreateProjectInputR2,
  PmArchiveProjectInputR2,
  PmEnsureDefaultProjectInput,
  PmEnsureDefaultProjectResult,
  PmListArchivedProjectsInputR2,
  PmListOrganizationColleaguesInput,
  PmListProductSpacesR3Input,
  PmListProjectMembersInput,
  PmListProjectsInputR2,
  PmOrganizationScopeInput,
  PmPersonalProjectScopeInput,
  PmPersonalScopeInput,
  PmProductSpacesListR3Response,
  PmRemoveProjectMemberInput,
  PmRestoreProjectInputR2,
  PmUpdateProjectInputR2,
  PmUpdateProjectMemberInput,
  ListPersonalProjectsResponseR4Negotiated,
  ListProjectsResponseR4Negotiated,
  ListProjectsResponseR5Negotiated,
  PersonalProjectMutationResponse,
  PersonalProjectMutationResponseR4Negotiated,
  PersonalProjectSummary,
  ProjectMutationResponse,
  ProjectMutationResponseNegotiated,
  ProjectMutationResponseR4Negotiated,
  ProjectSummary,
  RemoveProjectMemberResponse,
  UpdateProjectMemberResponse,
} from '@polo-ai/shared/protocol'
import { PM_LOCAL_ERROR_CODES, PROJECT_CONTRACT_VERSION_R5 } from '@polo-ai/shared/protocol'
import type { TrustedAggregateScopeToken } from '../handlers/rpc/trusted-product-space-account'
import {
  captureTrustedScopeToken,
  getAccountTransitionEpoch,
  getTrustedAccountGeneration,
  isAccountTransitionInProgress,
  resolveTrustedProductSpaceAccountId,
} from '../handlers/rpc/trusted-product-space-account'
import {
  getRuntimeActiveProductSpace,
  getRuntimeActiveProductSpaceScope,
  getRuntimeFenceGeneration,
  isRuntimeFenceBoundToAccount,
} from '../runtime/product-space-executions'
import {
  PM_PERSONAL_PROJECTS_UNSUPPORTED_CODE,
  ProjectMembersAdminUnavailableError,
  clientEnterpriseErrorCodeOf,
  getProjectMembersAdmin,
  projectErrorCodeOf,
  type ProjectMembersAdmin,
} from './admin-client'
import { invalidatePersonalProjectContextCache, invalidateProjectContextCache } from './project-context-resolver'

/**
 * POO-205 project-members service (supersedes the POO-196 追加轮 surface).
 *
 * Project lifecycle and membership are COMMITTED-ORGANIZATION-scoped: they
 * address the organization space the runtime fence has committed, re-prove it
 * on EVERY entry, and let polo-admin decide owner/manager authority — the
 * local role cache never grants or denies a management operation. The scope's
 * `organizationEnterpriseId` is a consistency assertion the trusted side
 * re-proves against the committed enterprise space (a stale renderer holding
 * a foreign/renamed organization id is rejected, never forwarded). Project
 * membership ⊆ organization membership is enforced admin-side
 * (`prj_member_not_in_organization`); the local gate adds no role logic.
 *
 * The retained R3 product-space list read stays ACCOUNT-scoped and
 * deliberately does NOT depend on an enterprise fence: the caller may still
 * be sitting in their personal space.
 *
 * Every entry re-validates its scope token after EVERY await (cross-await
 * fence) and maps admin outcomes onto the frozen contract's stable codes
 * (`prj_*` verbatim, legacy uppercase aliases folded back, everything local
 * expressed in the pm_* vocabulary).
 *
 * POO-269 D7: the three project lifecycle commands (list/create/update) open
 * to the committed PERSONAL space through the R2 union inputs — the enterprise
 * branch keeps `requireOrganizationScope` verbatim, the personal branch re-proves
 * through `requirePersonalScope` (same trusted checks; "must be the enterprise
 * space" swapped for "must be the personal space") and addresses the backend
 * via the adapter's personal methods. An input claiming one scope kind against
 * the other kind's committed space is a stale renderer: `pm_scope_changed`. The
 * five member/colleague commands stay organization-scoped and keep their local
 * `pm_unavailable_in_personal` refusal in the personal space (no backend call).
 */

/** Stable business-RPC error for an uncommitted runtime fence (pc/kb 同款). */
export const PM_PRODUCT_SPACE_CONTEXT_REQUIRED = 'PRODUCT_SPACE_CONTEXT_REQUIRED'

export function pmError(code: string, message?: string): Error {
  return Object.assign(new Error(message ?? code), { code })
}

export interface ProjectMembersAccountScope {
  accountId: string
  token: TrustedAggregateScopeToken
}

export interface ProjectMembersOrganizationScope {
  accountId: string
  productSpaceId: string
  /** Re-proved against the committed enterprise space on every entry. */
  organizationEnterpriseId: string
  /** Whether the committed space is writable right now — read off the
   * activeProductSpaceReader result (accessMode === 'active'); the
   * default-project entry aborts `read-only` without a marker when false. */
  spaceWritable: boolean
  token: TrustedAggregateScopeToken
}

export interface ProjectMembersPersonalScope {
  accountId: string
  productSpaceId: string
  token: TrustedAggregateScopeToken
}

type ActiveProductSpaceReader = (
  accountId: string,
  productSpaceId: string,
) => TrustedProductSpaceSummary | null

const defaultActiveProductSpaceReader: ActiveProductSpaceReader = (accountId, productSpaceId) => {
  const verified = getProductSpaceContextStorage(accountId)?.verifiedContext
  if (!verified || verified.activeProductSpaceId !== productSpaceId) return null
  return verified.list.productSpaces.find(space => space.id === productSpaceId) ?? null
}

let activeProductSpaceReader: ActiveProductSpaceReader = defaultActiveProductSpaceReader

/** Test seam: pin the active-space reader for one file. */
export function setProjectMembersActiveProductSpaceReaderForTests(reader: ActiveProductSpaceReader | null): void {
  activeProductSpaceReader = reader ?? defaultActiveProductSpaceReader
}

export function resetProjectMembersActiveProductSpaceReaderForTests(): void {
  activeProductSpaceReader = defaultActiveProductSpaceReader
}

/** Admin adapter seam for tests. */
let adminAdapter: ProjectMembersAdmin | null = null

export function setProjectMembersAdminForTests(admin: ProjectMembersAdmin | null): void {
  adminAdapter = admin
}

export function resetProjectMembersAdminForTests(): void {
  adminAdapter = null
}

function theAdmin(): ProjectMembersAdmin {
  return adminAdapter ?? getProjectMembersAdmin()
}

/**
 * The legacy spellings the admin client's alias table produces. Mapping them
 * back keeps ONE renderer-facing vocabulary instead of two spellings per
 * failure (session-level 401/403 never carry the contract's prj_* spelling).
 */
const LEGACY_CODE_TO_CONTRACT: Partial<Record<AdminError['errorCode'], string>> = {
  UNAUTHORIZED: 'unauthorized',
  TOKEN_EXPIRED: 'unauthorized',
  TOKEN_REVOKED: 'token_revoked',
  ACCOUNT_DISABLED: 'account_disabled',
  FORBIDDEN: 'forbidden',
  MEMBERSHIP_REMOVED: 'forbidden',
  MEMBERSHIP_SUSPENDED: 'forbidden',
  NOT_FOUND: 'not_found',
  VALIDATION_ERROR: 'validation_error',
}

/** Maps any admin-side failure onto the stable prj_* / client-enterprise /
 * pm_* codes. */
function mapAdminFailure(error: unknown): Error {
  if (error instanceof ProjectMembersAdminUnavailableError) {
    return pmError(error.code === 'pm_signed_out' ? 'pm_signin_required' : 'pm_service_unavailable')
  }
  // Errors that already carry one of THIS client's own pm_* local codes pass
  // through VERBATIM (POO-269 D8 review fix): the post-await scope CAS
  // (`pm_scope_changed`) is a local code, and remapping it would lose the
  // renderer's classification (a CAS race would surface as a generic outage).
  // The D8 unsupported code is NOT one of these: `mapPersonalAdminFailure`
  // (below) throws `pm_personal_projects_unsupported` DIRECTLY for the two
  // unsupported shapes and never forwards them here — by the time an error
  // reaches this mapper it is an ordinary admin-side failure. AdminError
  // mapping below is untouched: the admin wire never carries pm_* codes.
  const localCode = (error as { code?: unknown } | null)?.code
  if (typeof localCode === 'string' && (PM_LOCAL_ERROR_CODES as readonly string[]).includes(localCode)) {
    return pmError(localCode, error instanceof Error ? error.message : undefined)
  }
  const prjCode = projectErrorCodeOf(error)
  if (prjCode) return pmError(prjCode)
  const contractCode = clientEnterpriseErrorCodeOf(error)
  if (contractCode) return pmError(contractCode)
  if (error instanceof AdminError) {
    const mapped = LEGACY_CODE_TO_CONTRACT[error.errorCode]
    if (mapped) return pmError(mapped)
  }
  // POO-383 U5 (PFR-49): a genuine transport loss is NOT a server outage —
  // 断网 says 「连不上服务器」 (`pm_network_unreachable`), a server-side 5xx
  // (AdminError SERVER_ERROR or a status) keeps the `pm_service_unavailable`
  // fallback below. Same split as the pc mapper.
  if (error instanceof AdminError && (error.errorCode === 'NETWORK_ERROR' || error.errorCode === 'TIMEOUT')) {
    return pmError('pm_network_unreachable')
  }
  return pmError('pm_service_unavailable', error instanceof Error ? error.message : undefined)
}

/**
 * POO-269 (D8): the two REAL backend shapes that mean "the connected
 * polo-admin does not serve personal projects at all", judged per call and
 * ONLY in the personal branches (the enterprise branch never consults this):
 * - the personal route answered 404 WITHOUT a project error envelope — an
 *   admin that predates the r2 routes;
 * - the route answered 2xx but the body failed the strict r2 schema — A2's
 *   client raises AdminError('Admin response is invalid', 'SERVER_ERROR')
 *   with NO status, while a genuine 5xx always carries one (and
 *   TIMEOUT/NETWORK_ERROR carry their own codes), so the two families cannot
 *   collide.
 * An enveloped 404 (`prj_not_found`), 401, 5xx, `prj_name_conflict`(409),
 * `prj_validation_error` and network/timeout failures are real failures and
 * keep the ordinary mapping — never folded into the unsupported code. The
 * judgment is never cached: the main process re-reads every failure.
 */
function isPersonalProjectsUnsupportedBackendShape(error: unknown): boolean {
  if (!(error instanceof AdminError)) return false
  if (error.status === 404) return projectErrorCodeOf(error) === null
  return error.errorCode === 'SERVER_ERROR' && error.status === undefined
}

/** The personal branches' failure mapper (POO-269 D8): classify the two
 * unsupported shapes first, then apply the ordinary mapping. */
function mapPersonalAdminFailure(error: unknown): Error {
  if (isPersonalProjectsUnsupportedBackendShape(error)) {
    throw pmError(
      PM_PERSONAL_PROJECTS_UNSUPPORTED_CODE,
      'The connected service does not support personal projects yet',
    )
  }
  return mapAdminFailure(error)
}

/**
 * The account/fence CAS for an await-spanning account-scoped command: the
 * transition epoch, account-binding generation, fence generation and the
 * committed scope must all still be current, or the response is discarded.
 */
function isAccountScopeTokenCurrent(token: TrustedAggregateScopeToken): boolean {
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

function assertAccountScopeCurrent(scope: ProjectMembersAccountScope): void {
  if (!isAccountScopeTokenCurrent(scope.token)) {
    throw pmError('pm_scope_changed', 'The trusted account changed during the operation')
  }
}

/**
 * Account gate for the R3 list read. NO committed enterprise space is
 * required — the personal-space fence is enough (the collection covers the
 * whole signed-in account, never just the committed space).
 */
async function requireAccountScope(input: { accountId: string }): Promise<ProjectMembersAccountScope> {
  const token = captureTrustedScopeToken()
  if (!token) throw pmError('pm_signin_required', 'No trusted caller scope is available')
  const trustedAccountId = await resolveTrustedProductSpaceAccountId()
  // Post-await CAS: the account/fence state may have moved while the trusted
  // account was being resolved.
  if (!isAccountScopeTokenCurrent(token)) {
    throw pmError('pm_scope_changed', 'The trusted account changed during the operation')
  }
  if (!trustedAccountId) {
    throw pmError('pm_signin_required', 'No trusted Admin session is available')
  }
  if (input.accountId !== trustedAccountId) {
    // The renderer asked for a different account than the session proves —
    // a stale dialog must never act under someone else's identity.
    throw pmError('pm_scope_changed', 'The renderer account is not the trusted account')
  }
  if (!isRuntimeFenceBoundToAccount(trustedAccountId)) {
    throw pmError('pm_signin_required', 'The committed space is not bound to this account')
  }
  return { accountId: trustedAccountId, token }
}

/**
 * Committed-organization gate for every project command. The requested
 * productSpaceId must BE the committed space (a renderer cannot probe a
 * foreign space id), the committed space must be an enterprise space, and the
 * requested organizationEnterpriseId must be THAT space's enterprise — a
 * mismatch means the renderer's organization state is stale, and the command
 * is discarded instead of forwarded. Authority itself is decided by
 * polo-admin, never by the local role cache.
 */
async function requireOrganizationScope(input: {
  accountId: string
  productSpaceId: string
  organizationEnterpriseId: string
}): Promise<ProjectMembersOrganizationScope> {
  const token = captureTrustedScopeToken()
  if (!token) throw pmError(PM_PRODUCT_SPACE_CONTEXT_REQUIRED, 'No trusted caller scope is available')
  const trustedAccountId = await resolveTrustedProductSpaceAccountId()
  if (!isAccountScopeTokenCurrent(token)) {
    throw pmError('pm_scope_changed', 'The trusted scope changed during the operation')
  }
  if (!trustedAccountId) {
    throw pmError('pm_signin_required', 'No trusted Admin session is available')
  }
  if (input.accountId !== trustedAccountId) {
    throw pmError('pm_scope_changed', 'The renderer account is not the trusted account')
  }
  const activeProductSpaceId = getRuntimeActiveProductSpace()
  if (!activeProductSpaceId || !isRuntimeFenceBoundToAccount(trustedAccountId)) {
    throw pmError(PM_PRODUCT_SPACE_CONTEXT_REQUIRED, 'No committed ProductSpace is active for this account')
  }
  if (input.productSpaceId !== activeProductSpaceId) {
    throw pmError('forbidden', 'The requested space is not the committed one')
  }
  const space = activeProductSpaceReader(trustedAccountId, activeProductSpaceId)
  if (!space || space.id !== activeProductSpaceId) {
    throw pmError(PM_PRODUCT_SPACE_CONTEXT_REQUIRED, 'The active ProductSpace is not resolvable for this account')
  }
  if (space.kind !== 'enterprise') {
    throw pmError('pm_unavailable_in_personal', 'Projects are only available in an organization (enterprise) space')
  }
  if (input.organizationEnterpriseId !== space.enterpriseId) {
    throw pmError('pm_scope_changed', 'The renderer organization is not the committed organization')
  }
  return {
    accountId: trustedAccountId,
    productSpaceId: space.id,
    organizationEnterpriseId: space.enterpriseId,
    spaceWritable: space.accessMode === 'active',
    token,
  }
}

function assertOrganizationScopeCurrent(scope: ProjectMembersOrganizationScope): void {
  if (!isAccountScopeTokenCurrent(scope.token)) {
    throw pmError('pm_scope_changed', 'The trusted scope changed during the operation')
  }
}

/**
 * Committed-personal gate for the R2 lifecycle commands (POO-269 D7). The
 * trusted checks are the SAME ones `requireOrganizationScope` runs, line for
 * line — only the final space-kind requirement differs: the committed space
 * must be the PERSONAL space. The signed-in account is its single owner, so
 * there is no organization id to re-prove; the requested productSpaceId must
 * still BE the committed space. An enterprise committed space under a
 * personal-shaped input is a stale renderer → `pm_scope_changed`.
 */
async function requirePersonalScope(input: PmPersonalScopeInput | PmPersonalProjectScopeInput): Promise<ProjectMembersPersonalScope> {
  const token = captureTrustedScopeToken()
  if (!token) throw pmError(PM_PRODUCT_SPACE_CONTEXT_REQUIRED, 'No trusted caller scope is available')
  const trustedAccountId = await resolveTrustedProductSpaceAccountId()
  if (!isAccountScopeTokenCurrent(token)) {
    throw pmError('pm_scope_changed', 'The trusted scope changed during the operation')
  }
  if (!trustedAccountId) {
    throw pmError('pm_signin_required', 'No trusted Admin session is available')
  }
  if (input.accountId !== trustedAccountId) {
    throw pmError('pm_scope_changed', 'The renderer account is not the trusted account')
  }
  const activeProductSpaceId = getRuntimeActiveProductSpace()
  if (!activeProductSpaceId || !isRuntimeFenceBoundToAccount(trustedAccountId)) {
    throw pmError(PM_PRODUCT_SPACE_CONTEXT_REQUIRED, 'No committed ProductSpace is active for this account')
  }
  if (input.productSpaceId !== activeProductSpaceId) {
    throw pmError('forbidden', 'The requested space is not the committed one')
  }
  const space = activeProductSpaceReader(trustedAccountId, activeProductSpaceId)
  if (!space || space.id !== activeProductSpaceId) {
    throw pmError(PM_PRODUCT_SPACE_CONTEXT_REQUIRED, 'The active ProductSpace is not resolvable for this account')
  }
  if (space.kind !== 'personal') {
    throw pmError('pm_scope_changed', 'The input claims a personal scope but the committed space is not personal')
  }
  return {
    accountId: trustedAccountId,
    productSpaceId: space.id,
    token,
  }
}

function assertPersonalScopeCurrent(scope: ProjectMembersPersonalScope): void {
  if (!isAccountScopeTokenCurrent(scope.token)) {
    throw pmError('pm_scope_changed', 'The trusted scope changed during the operation')
  }
}

/* ------------------------------------------------------------------ */
/* Project lifecycle commands (POO-205)                                */
/* ------------------------------------------------------------------ */

/** pm:listProjects — the committed organization's projects for this caller, or
 * (personal R2 branch, POO-269 D7) the account's own projects in the committed
 * personal space. The union is discriminated by the presence of
 * `organizationEnterpriseId`; personal responses carry the r2 contract version.
 * POL-379: the enterprise branch negotiated r3 — an old backend ignores the
 * parameter and answers r1, so the summary's `fileEditPolicy` key is optional
 * in the caller's hands (`?? null` = unknown / old backend).
 * POO-537 (POL-397 archive slice): the negotiation upgrades to r4 — an
 * r4-aware backend stamps `archivedAt` on EVERY row (null = unarchived) and
 * EXCLUDES archived projects from the default list (spec D9); an old backend
 * answers the frozen r1/r3 wire and the r4-negotiated union falls back to it
 * (the renderer reads 「无键即未归档」). The default list stays the archive
 * EXCLUSION surface; the archived rows live behind pm:listArchivedProjects.
 * POO-624 (POL-422 members-summary slice): the negotiation upgrades to r5 —
 * r5 = r4 + the per-project `members` preview; an r5-aware backend answers
 * the members summary on every enterprise row. The r5 literal means NOTHING
 * to an OLDER backend — including an r4-aware one — which answers the
 * FROZEN r1 wire for it (缺 fileEditPolicy/archivedAt/members); the service
 * then re-reads with 'r4' so an r4-aware backend still serves its rows and
 * a backend older than r4 answers r1 again (the shape callers saw before
 * this slice). The client never depends on the backend's release order
 * (跨仓双向兼容条款) — only on the contractVersion literal the answer
 * announces. */
export async function pmListProjects(
  input: PmListProjectsInputR2,
): Promise<ListProjectsResponseR5Negotiated | ListPersonalProjectsResponseR4Negotiated> {
  if ('organizationEnterpriseId' in input) {
    const scope = await requireOrganizationScope(input)
    try {
      let result = await theAdmin().listProjects(scope.organizationEnterpriseId, 'r5')
      // POO-624 (跨仓双向兼容): the r5 literal is unknown to any pre-r5
      // backend — including an r4-aware one — and an unknown literal gets
      // the FROZEN r1 shape (never the backend's newest known shape). A
      // contractVersion that is not the r5 literal therefore means "this
      // backend did not understand r5": re-read with 'r4' and return the
      // second answer (an r4-aware backend → r4 rows with
      // fileEditPolicy/archivedAt; an even older one → r1 again,
      // byte-identical to the pre-r5 status quo). The renderer keeps its
      // memberCount 文字门 for those frozen rows.
      if (result.contractVersion !== PROJECT_CONTRACT_VERSION_R5) {
        // Re-prove the trusted scope BEFORE the second read: an account
        // switch that landed during the FIRST read must not fire a
        // redundant 'r4' probe against the wrong session. The post-await
        // CAS below still guards the FINAL answer.
        assertOrganizationScopeCurrent(scope)
        result = await theAdmin().listProjects(scope.organizationEnterpriseId, 'r4')
      }
      assertOrganizationScopeCurrent(scope)
      return result
    } catch (error) {
      throw mapAdminFailure(error)
    }
  }
  const scope = await requirePersonalScope(input)
  try {
    const result = await theAdmin().listPersonalProjects(scope.accountId, scope.productSpaceId)
    assertPersonalScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapPersonalAdminFailure(error)
  }
}

/* ------------------------------------------------------------------ */
/* POO-537 (POL-397 archive slice): archive / restore / archived list  */
/* ------------------------------------------------------------------ */

/** pm:archiveProject — the 项目管理员 (or the personal project's owner, C10)
 * stamps `archivedAt`. NO confirmation lives here (spec: 不弹确认); the wire
 * is idempotent (a replay answers the ORIGINAL stamp — D10/A-14) and the
 * backend remains the role authority: a member's direct call is refused
 * 403 `prj_forbidden`, mapped onto the frozen vocabulary like every other
 * admin failure. Both branches invalidate the project-context resolver so the
 * next session send re-proves against the fresh row. */
export async function pmArchiveProject(
  input: PmArchiveProjectInputR2,
): Promise<ProjectMutationResponseR4Negotiated | PersonalProjectMutationResponseR4Negotiated> {
  if ('organizationEnterpriseId' in input) {
    const scope = await requireOrganizationScope(input)
    try {
      const result = await theAdmin().archiveProject(scope.organizationEnterpriseId, input.projectId)
      assertOrganizationScopeCurrent(scope)
      invalidateProjectContextCache(scope.organizationEnterpriseId)
      return result
    } catch (error) {
      throw mapAdminFailure(error)
    }
  }
  const scope = await requirePersonalScope(input)
  try {
    const result = await theAdmin().archivePersonalProject(scope.accountId, scope.productSpaceId, input.projectId)
    assertPersonalScopeCurrent(scope)
    invalidatePersonalProjectContextCache(scope.productSpaceId)
    return result
  } catch (error) {
    throw mapPersonalAdminFailure(error)
  }
}

/** pm:restoreProject — POL-397 「恢复」: clears the archived stamp. Same
 * gates and idempotency as the archive write; a restored project returns to
 * the default lists un-pinned (the device pin was cleared at archive time —
 * spec S4). */
export async function pmRestoreProject(
  input: PmRestoreProjectInputR2,
): Promise<ProjectMutationResponseR4Negotiated | PersonalProjectMutationResponseR4Negotiated> {
  if ('organizationEnterpriseId' in input) {
    const scope = await requireOrganizationScope(input)
    try {
      const result = await theAdmin().restoreProject(scope.organizationEnterpriseId, input.projectId)
      assertOrganizationScopeCurrent(scope)
      invalidateProjectContextCache(scope.organizationEnterpriseId)
      return result
    } catch (error) {
      throw mapAdminFailure(error)
    }
  }
  const scope = await requirePersonalScope(input)
  try {
    const result = await theAdmin().restorePersonalProject(scope.accountId, scope.productSpaceId, input.projectId)
    assertPersonalScopeCurrent(scope)
    invalidatePersonalProjectContextCache(scope.productSpaceId)
    return result
  } catch (error) {
    throw mapPersonalAdminFailure(error)
  }
}

/** pm:listArchivedProjects — the committed scope's ARCHIVED projects, newest
 * archive first (the backend's order; spec D2). The answer's `contractVersion`
 * literal is the renderer's C-02 capability verdict: r4 = the backend serves
 * the archive slice; an old backend answers the frozen r1/r2 shape (or 404s)
 * and the caller keeps every archive entry hidden while everything else works
 * untouched. */
export async function pmListArchivedProjects(
  input: PmListArchivedProjectsInputR2,
): Promise<ListProjectsResponseR4Negotiated | ListPersonalProjectsResponseR4Negotiated> {
  if ('organizationEnterpriseId' in input) {
    const scope = await requireOrganizationScope(input)
    try {
      const result = await theAdmin().listArchivedProjects(scope.organizationEnterpriseId)
      assertOrganizationScopeCurrent(scope)
      return result
    } catch (error) {
      throw mapAdminFailure(error)
    }
  }
  const scope = await requirePersonalScope(input)
  try {
    const result = await theAdmin().listArchivedPersonalProjects(scope.accountId, scope.productSpaceId)
    assertPersonalScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapPersonalAdminFailure(error)
  }
}

/** pm:createProject — lightweight create; billing stays on the organization
 * (enterprise branch) or on the account (personal R2 branch, POO-269 D7).
 * POL-379: the enterprise branch negotiates r3 like the list read. */
export async function pmCreateProject(
  input: PmCreateProjectInputR2,
): Promise<ProjectMutationResponseNegotiated | PersonalProjectMutationResponse> {
  if ('organizationEnterpriseId' in input) {
    const scope = await requireOrganizationScope(input)
    try {
      const result = await theAdmin().createProject(scope.organizationEnterpriseId, input.command, 'r3')
      assertOrganizationScopeCurrent(scope)
      return result
    } catch (error) {
      throw mapAdminFailure(error)
    }
  }
  const scope = await requirePersonalScope(input)
  try {
    const result = await theAdmin().createPersonalProject(scope.accountId, scope.productSpaceId, input.command)
    assertPersonalScopeCurrent(scope)
    // Same POO-205 C7a discipline on the personal branch (POO-269 D4): the
    // created project must be visible to the next SEND's membership re-proof
    // — drop the personal resolver segment so the cached list (which predates
    // the creation) cannot answer `not_member` for up to 30s.
    invalidatePersonalProjectContextCache(scope.productSpaceId)
    return result
  } catch (error) {
    throw mapPersonalAdminFailure(error)
  }
}

/** pm:updateProject — PATCH semantics (absent fields stay unchanged), on the
 * committed organization's project or (POO-269 D7) the account's personal
 * project. POL-379: the enterprise branch negotiates r3 and may carry the
 * optional `fileEditPolicy` (absent = unchanged). */
export async function pmUpdateProject(
  input: PmUpdateProjectInputR2,
): Promise<ProjectMutationResponseNegotiated | PersonalProjectMutationResponse> {
  if ('organizationEnterpriseId' in input) {
    const scope = await requireOrganizationScope(input)
    try {
      const result = await theAdmin().updateProject(scope.organizationEnterpriseId, input.projectId, input.command, 'r3')
      assertOrganizationScopeCurrent(scope)
      // POO-205 C7a: a successful name/purpose/instructions PATCH must be
      // visible to the next SEND's membership re-proof — drop this
      // organization's resolver cache so sessions don't inject a ≤30s-stale
      // snapshot.
      invalidateProjectContextCache(scope.organizationEnterpriseId)
      return result
    } catch (error) {
      throw mapAdminFailure(error)
    }
  }
  const scope = await requirePersonalScope(input)
  try {
    const result = await theAdmin().updatePersonalProject(scope.accountId, scope.productSpaceId, input.projectId, input.command)
    assertPersonalScopeCurrent(scope)
    // Same POO-205 C7a discipline on the personal branch (POO-269 D4): drop
    // the personal resolver segment so the next SEND re-proves fresh.
    invalidatePersonalProjectContextCache(scope.productSpaceId)
    return result
  } catch (error) {
    throw mapPersonalAdminFailure(error)
  }
}

/* ------------------------------------------------------------------ */
/* Default-project entry (POO-240 P2 — enterprise branch)              */
/* ------------------------------------------------------------------ */

/** The stable code an admin failure maps onto (for the `aborted` result). */
function adminFailureCodeOf(error: unknown): string | undefined {
  const mapped = mapAdminFailure(error)
  const code = (mapped as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/** The raw admin HTTP status of a failure, when one survived (diag only). */
function adminFailureStatusOf(error: unknown): number | undefined {
  const status = error instanceof AdminError ? error.status : undefined
  return typeof status === 'number' ? status : undefined
}

/**
 * P4: the list's earliest-`createdAt` project is the recorded target. The
 * order is by PARSED timestamp (stamps may carry different UTC offsets),
 * falling back to a stable id order when the stamps parse equal or either
 * fails to parse. Structural over the r1 AND r2 summary shapes — both carry
 * these two fields verbatim — so one implementation serves both branches.
 */
function earliestCreatedAtProject<T extends { id: string; createdAt: string }>(projects: readonly T[]): T | null {
  let earliest: T | null = null
  for (const project of projects) {
    if (!earliest || earlierProjectCreatedAt(project, earliest)) earliest = project
  }
  return earliest
}

function earlierProjectCreatedAt<T extends { id: string; createdAt: string }>(candidate: T, incumbent: T): boolean {
  const candidateMs = Date.parse(candidate.createdAt)
  const incumbentMs = Date.parse(incumbent.createdAt)
  if (Number.isFinite(candidateMs) && Number.isFinite(incumbentMs) && candidateMs !== incumbentMs) {
    return candidateMs < incumbentMs
  }
  return candidate.id.localeCompare(incumbent.id) < 0
}

/**
 * Best-effort marker settle shared by BOTH settle branches (P4): a failed
 * marker write never changes an already-established result — the project was
 * created or observed, so the caller still receives `created` /
 * `none(observed)` with its target id. Returns the REAL local failure code
 * (Node fs EISDIR/EACCES/EPERM…) for that run's diag record —
 * `marker_write_failed` only when the error carries no code at all.
 */
function settleDefaultProjectEntryMarker(
  contextKey: string,
  marker: DefaultProjectEntryMarker,
): string | undefined {
  try {
    setDefaultProjectEntry(contextKey, marker)
    return undefined
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    return typeof code === 'string' && code.length > 0 ? code : 'marker_write_failed'
  }
}

/** The decision table answered a combination the enterprise inputs above make
 * unreachable — an invariant violation, never folded into an entry result. */
function defaultProjectEntryInvariantError(decision: DefaultProjectEntryDecision): Error {
  return new Error(
    `Default project entry decision table and inputs disagree: ${JSON.stringify(decision)}`,
  )
}

/**
 * P2's concurrency merge: one in-flight promise per claimed contextKey. The
 * first caller is the leader and receives the real outcome; followers await
 * the SAME promise — a leader `created` maps to `none/observed` with the same
 * target id, every other outcome passes through unchanged. Followers are a
 * renderer concern from here: the renderer, not this table, decides never to
 * auto-open a follower.
 */
const ensureInFlight = new Map<string, Promise<PmEnsureDefaultProjectResult>>()

function mapEnsureFollowerResult(leader: PmEnsureDefaultProjectResult): PmEnsureDefaultProjectResult {
  if (leader.outcome === 'created') {
    // Same discipline as settledMarkerResult below: a source settled by a
    // create must not read as "you already had projects" — keep origin
    // 'created', only the outcome flattens to none/observed.
    return { outcome: 'none', reason: 'observed', targetProjectId: leader.targetProjectId, origin: 'created' }
  }
  return leader
}

/**
 * The `none/marked` short-circuit result, shared by BOTH branches (R4): the
 * run never reads the list, and the origin it reports is the MARKER's own —
 * a marker settled by a create must not read as "you already had projects".
 */
function settledMarkerResult(marker: DefaultProjectEntryMarker): PmEnsureDefaultProjectResult {
  return {
    outcome: 'none',
    reason: 'marked',
    targetProjectId: marker.defaultProjectId ?? null,
    origin: marker.origin,
  }
}

/** The per-branch diag writer factory: same fields, branch-named spaceKind. */
function makeEnsureDiagWriter(
  spaceKind: DefaultProjectEntrySpaceKind,
  startedAt: number,
): (result: PmEnsureDefaultProjectResult, errorCode?: string, status?: number) => void {
  return (result, errorCode, status) => {
    writeDiagEvent({
      event: 'default_project_ensure',
      spaceKind,
      outcome: result.outcome,
      ...(result.outcome === 'aborted' || result.outcome === 'none'
        ? { reason: result.reason }
        : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(typeof status === 'number' ? { status } : {}),
      durationMs: Date.now() - startedAt,
    })
  }
}

/**
 * pm:ensureDefaultProject — POO-240 P2. One MAIN-process command: read the
 * device-local marker → read the list → decide (P1) → create or observe →
 * settle the marker → write the diag event.
 *
 * The scope union is discriminated by `organizationEnterpriseId`: the
 * ENTERPRISE branch keeps requireOrganizationScope + the r1 methods (U1),
 * the PERSONAL branch (U4a) re-proves through requirePersonalScope and
 * addresses the backend via the A2 personal methods. Both branches share the
 * in-flight merge (one promise per contextKey) and the marker/diag steps.
 */
export async function pmEnsureDefaultProject(input: PmEnsureDefaultProjectInput): Promise<PmEnsureDefaultProjectResult> {
  // The scope ids are consistency assertions, not identities — the gate
  // re-proves them against the trusted session below; the contextKey only
  // keys the in-flight merge and the device-local marker.
  const contextKey = createProductSpaceContextKey(
    input.scope.accountId as never,
    input.scope.productSpaceId as never,
  )
  const inFlight = ensureInFlight.get(contextKey)
  if (inFlight) return mapEnsureFollowerResult(await inFlight)

  const leader = 'organizationEnterpriseId' in input.scope
    ? runEnterpriseEnsure(input.scope, input.name, contextKey)
    : runPersonalEnsure(input.scope, input.name, contextKey)
  ensureInFlight.set(contextKey, leader)
  try {
    return await leader
  } finally {
    if (ensureInFlight.get(contextKey) === leader) ensureInFlight.delete(contextKey)
  }
}

/**
 * The enterprise branch. Scope-gate failures keep the pm commands' existing
 * behavior — they THROW their stable coded errors (a `pm_scope_changed` race
 * is a discarded response, not an entry-flow outcome): each `try` covers ONLY
 * the background admin call, and the post-await scope CAS runs OUTSIDE it, so
 * a mid-call race propagates as-is — never an `aborted` result, never a diag
 * record. Admin list/create failures become `aborted` results: never a
 * marker (P7), always one diag record — same for `aborted/read-only` (a
 * restricted space retries on the next entry instead of settling an
 * `observe` marker it could never earn back). A marker write that fails after
 * the project was already created or observed changes nothing: the caller
 * still gets the established result with its target id, and the diag record
 * carries the real local error code. The enterprise branch has no dedicated
 * same-name conflict code (P3): a concurrent first entry on another device
 * surfaces as `create-failed` with no marker, and the next entry judges
 * `observe` from the now non-empty list.
 */
async function runEnterpriseEnsure(
  scope: PmOrganizationScopeInput,
  name: string,
  contextKey: string,
): Promise<PmEnsureDefaultProjectResult> {
  const startedAt = Date.now()
  const provenScope = await requireOrganizationScope(scope)
  const writeEnsureDiag = makeEnsureDiagWriter('enterprise', startedAt)

  // P5: a settled marker short-circuits BEFORE the list read — the probe is
  // the home's own directory load, never this command.
  const marker = getDefaultProjectEntry(contextKey)
  if (marker) {
    const result = settledMarkerResult(marker)
    writeEnsureDiag(result)
    return result
  }

  let projects: ProjectSummary[]
  try {
    const list = await theAdmin().listProjects(provenScope.organizationEnterpriseId)
    projects = list.projects
  } catch (error) {
    const errorCode = adminFailureCodeOf(error)
    const result: PmEnsureDefaultProjectResult = {
      outcome: 'aborted',
      reason: 'list-failed',
      ...(errorCode ? { errorCode } : {}),
    }
    writeEnsureDiag(result, errorCode, adminFailureStatusOf(error))
    return result
  }
  // Outside the try: a mid-read scope race throws and discards the response.
  assertOrganizationScopeCurrent(provenScope)

  const decision = decideDefaultProjectEntry({
    spaceKind: 'enterprise',
    marker: null,
    listState: 'loaded',
    projectCount: projects.length,
    spaceWritable: provenScope.spaceWritable,
  })

  switch (decision.action) {
    case 'create': {
      let created: ProjectMutationResponseNegotiated
      try {
        created = await theAdmin().createProject(provenScope.organizationEnterpriseId, { name })
      } catch (error) {
        const errorCode = adminFailureCodeOf(error)
        const result: PmEnsureDefaultProjectResult = {
          outcome: 'aborted',
          reason: 'create-failed',
          ...(errorCode ? { errorCode } : {}),
        }
        writeEnsureDiag(result, errorCode, adminFailureStatusOf(error))
        return result
      }
      // Outside the try: a mid-create scope race throws and discards the
      // response (the next entry judges `observe` from the created project).
      assertOrganizationScopeCurrent(provenScope)
      const markerErrorCode = settleDefaultProjectEntryMarker(contextKey, {
        version: 1,
        settledAt: Date.now(),
        origin: 'created',
        defaultProjectId: created.project.id,
      })
      const result: PmEnsureDefaultProjectResult = {
        outcome: 'created',
        project: created.project,
        targetProjectId: created.project.id,
      }
      writeEnsureDiag(result, markerErrorCode)
      return result
    }
    case 'observe': {
      const earliest = earliestCreatedAtProject(projects)
      const markerErrorCode = settleDefaultProjectEntryMarker(contextKey, {
        version: 1,
        settledAt: Date.now(),
        origin: 'observed',
        defaultProjectId: earliest?.id ?? null,
      })
      const result: PmEnsureDefaultProjectResult = {
        outcome: 'none',
        reason: 'observed',
        targetProjectId: earliest?.id ?? null,
        origin: 'observed',
      }
      writeEnsureDiag(result, markerErrorCode)
      return result
    }
    case 'abort': {
      // Under the enterprise inputs above only `read-only` is reachable:
      // `list-failed`/`unsupported` never reach the table (the list state is
      // already 'loaded') and `skip` needs a marker (none was found). The
      // read-only abort settles no marker, so the next entry re-judges.
      if (decision.reason !== 'read-only') break
      const result: PmEnsureDefaultProjectResult = {
        outcome: 'aborted',
        reason: decision.reason,
      }
      writeEnsureDiag(result)
      return result
    }
  }
  // Never-guard: what the types cannot exclude, the runtime refuses — the
  // decision table and the inputs above disagree.
  throw defaultProjectEntryInvariantError(decision)
}

/**
 * The personal branch (POO-240 U4a). Same order and same discipline as the
 * enterprise branch: scope-gate failures THROW their stable coded errors (a
 * `pm_scope_changed` race is a discarded response, never an `aborted` result,
 * never a diag record — each `try` covers ONLY the background admin call and
 * the post-await scope CAS runs OUTSIDE it). Differences that the backend
 * contract dictates:
 * - the D8 classification (mapPersonalAdminFailure's discriminant) folds the
 *   two "backend does not serve personal projects" failure shapes into
 *   `listState: 'unsupported'` → the table's `abort/unsupported` (P7: the
 *   only personal-side abort without a real list answer); every other list
 *   failure is `list-failed` with the REAL mapped local code (and the raw
 *   status on the diag record);
 * - the personal route has a dedicated same-name conflict code (P3): a
 *   `prj_name_conflict` (409) create re-reads the list ONCE — one or more
 *   projects answer `none/observed` (earliest `createdAt`, marker written
 *   `origin: 'observed'`, never auto-opened), an empty re-read (or any other
 *   create failure) answers `create-failed` with no marker.
 * The personal space's single owner is always writable, so `read-only` is
 * unreachable here; a marker write that fails after create/observe changes
 * nothing (same as enterprise).
 */
async function runPersonalEnsure(
  scope: PmPersonalScopeInput,
  name: string,
  contextKey: string,
): Promise<PmEnsureDefaultProjectResult> {
  const startedAt = Date.now()
  const provenScope = await requirePersonalScope(scope)
  const writeEnsureDiag = makeEnsureDiagWriter('personal', startedAt)

  // P5: a settled marker short-circuits BEFORE the list read (shared with the
  // enterprise branch; R4: the result names the marker's own origin).
  const marker = getDefaultProjectEntry(contextKey)
  if (marker) {
    const result = settledMarkerResult(marker)
    writeEnsureDiag(result)
    return result
  }

  let projects: PersonalProjectSummary[] = []
  let listState: DefaultProjectEntryListState = 'loaded'
  let listErrorCode: string | undefined
  let listStatus: number | undefined
  try {
    const list = await theAdmin().listPersonalProjects(provenScope.accountId, provenScope.productSpaceId)
    projects = list.projects
  } catch (error) {
    if (isPersonalProjectsUnsupportedBackendShape(error)) {
      // The same discriminant mapPersonalAdminFailure applies: the connected
      // polo-admin does not serve personal projects at all.
      listState = 'unsupported'
    } else {
      listState = 'failed'
      const mapped = mapAdminFailure(error)
      const mappedCode = (mapped as { code?: unknown }).code
      listErrorCode = typeof mappedCode === 'string' ? mappedCode : undefined
      listStatus = adminFailureStatusOf(error)
    }
  }
  // Outside the try: a mid-read scope race throws and discards the response.
  assertPersonalScopeCurrent(provenScope)

  const decision = decideDefaultProjectEntry({
    spaceKind: 'personal',
    marker: null,
    listState,
    projectCount: projects.length,
    spaceWritable: true,
  })

  switch (decision.action) {
    case 'abort': {
      // Under the personal inputs above only `unsupported` (the D8 shapes) and
      // `list-failed` are reachable; neither settles a marker.
      const result: PmEnsureDefaultProjectResult = {
        outcome: 'aborted',
        reason: decision.reason,
        ...(decision.reason === 'list-failed' && listErrorCode ? { errorCode: listErrorCode } : {}),
      }
      writeEnsureDiag(
        result,
        decision.reason === 'list-failed' ? listErrorCode : undefined,
        decision.reason === 'list-failed' ? listStatus : undefined,
      )
      return result
    }
    case 'create': {
      let created: PersonalProjectMutationResponse
      try {
        created = await theAdmin().createPersonalProject(provenScope.accountId, provenScope.productSpaceId, { name })
      } catch (error) {
        if (projectErrorCodeOf(error) === 'prj_name_conflict') {
          // P3 (the 409 re-read exists ONLY on this branch): the same-name
          // unique constraint fired — re-read the list ONCE and settle on what
          // is actually there.
          let reread: PersonalProjectSummary[] | null = null
          try {
            reread = (await theAdmin().listPersonalProjects(provenScope.accountId, provenScope.productSpaceId)).projects
          } catch {
            reread = null
          }
          // Outside the try: a mid-reread scope race throws and discards.
          assertPersonalScopeCurrent(provenScope)
          // Same POO-205 C7a discipline (POO-269 D4): the 409→observed path just
          // re-read a project that may have been created moments ago — drop the
          // personal resolver segment so the cached list (which predates that
          // creation) cannot answer `not_member` for up to 30s in the migration
          // precondition and session-creation re-checks that read this cache.
          invalidatePersonalProjectContextCache(provenScope.productSpaceId)
          if (reread && reread.length > 0) {
            const earliest = earliestCreatedAtProject(reread)
            const markerErrorCode = settleDefaultProjectEntryMarker(contextKey, {
              version: 1,
              settledAt: Date.now(),
              origin: 'observed',
              defaultProjectId: earliest?.id ?? null,
            })
            const result: PmEnsureDefaultProjectResult = {
              outcome: 'none',
              reason: 'observed',
              targetProjectId: earliest?.id ?? null,
              origin: 'observed',
            }
            writeEnsureDiag(result, markerErrorCode)
            return result
          }
          const result: PmEnsureDefaultProjectResult = {
            outcome: 'aborted',
            reason: 'create-failed',
            errorCode: 'prj_name_conflict',
          }
          writeEnsureDiag(result, 'prj_name_conflict', adminFailureStatusOf(error))
          return result
        }
        const errorCode = adminFailureCodeOf(error)
        const result: PmEnsureDefaultProjectResult = {
          outcome: 'aborted',
          reason: 'create-failed',
          ...(errorCode ? { errorCode } : {}),
        }
        writeEnsureDiag(result, errorCode, adminFailureStatusOf(error))
        return result
      }
      // Outside the try: a mid-create scope race throws and discards the
      // response (the next entry judges `observe` from the created project).
      assertPersonalScopeCurrent(provenScope)
      // Same POO-205 C7a discipline on the personal branch (POO-269 D4): the
      // created project must be visible to the migration precondition and the
      // session-creation re-checks that follow ensure — drop the personal
      // resolver segment so the cached list (which predates the creation)
      // cannot answer `not_member` for up to 30s.
      invalidatePersonalProjectContextCache(provenScope.productSpaceId)
      const markerErrorCode = settleDefaultProjectEntryMarker(contextKey, {
        version: 1,
        settledAt: Date.now(),
        origin: 'created',
        defaultProjectId: created.project.id,
      })
      const result: PmEnsureDefaultProjectResult = {
        outcome: 'created',
        project: created.project,
        targetProjectId: created.project.id,
      }
      writeEnsureDiag(result, markerErrorCode)
      return result
    }
    case 'observe': {
      const earliest = earliestCreatedAtProject(projects)
      const markerErrorCode = settleDefaultProjectEntryMarker(contextKey, {
        version: 1,
        settledAt: Date.now(),
        origin: 'observed',
        defaultProjectId: earliest?.id ?? null,
      })
      const result: PmEnsureDefaultProjectResult = {
        outcome: 'none',
        reason: 'observed',
        targetProjectId: earliest?.id ?? null,
        origin: 'observed',
      }
      writeEnsureDiag(result, markerErrorCode)
      return result
    }
    case 'skip': {
      // Unreachable: the marker was already consulted above.
      break
    }
  }
  // Never-guard: what the types cannot exclude, the runtime refuses — the
  // decision table and the inputs above disagree.
  throw defaultProjectEntryInvariantError(decision)
}

/* ------------------------------------------------------------------ */
/* Project member commands (POO-205; roster-picked, no invitations)    */
/* ------------------------------------------------------------------ */

/** pm:listProjectMembers — POO-487: the AdminClient negotiates the r4
 * identity projection on the wire (`?clientEnterpriseContract=`); the answer
 * is either the R4 envelope (displayName = the organization space's name,
 * real avatarUrl) or the frozen r1 shape (an old admin that ignored the
 * parameter) — the parse branch lives in the AdminClient and an unknown
 * version fails closed there, so the renderer display chain consumes either
 * variant unchanged. */
export async function pmListProjectMembers(input: PmListProjectMembersInput): Promise<ListProjectMembersResponse | ListProjectMembersResponseR4> {
  const scope = await requireOrganizationScope(input)
  try {
    const result = await theAdmin().listProjectMembers(scope.organizationEnterpriseId, input.projectId)
    assertOrganizationScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/** pm:addProjectMembers — bulk pick; membership ⊆ organization is admin-enforced. */
export async function pmAddProjectMembers(input: PmAddProjectMembersInput): Promise<ListProjectMembersResponse> {
  const scope = await requireOrganizationScope(input)
  try {
    const result = await theAdmin().addProjectMembers(scope.organizationEnterpriseId, input.projectId, input.command)
    assertOrganizationScopeCurrent(scope)
    // POO-205 C7a: membership changed — the next SEND must re-proof against
    // fresh data, not a cached roster.
    invalidateProjectContextCache(scope.organizationEnterpriseId)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/** pm:updateProjectMember — role change (`prj_last_owner` is admin-side). */
export async function pmUpdateProjectMember(input: PmUpdateProjectMemberInput): Promise<UpdateProjectMemberResponse> {
  const scope = await requireOrganizationScope(input)
  try {
    const result = await theAdmin().updateProjectMember(
      scope.organizationEnterpriseId,
      input.projectId,
      input.targetAccountId,
      { role: input.role },
    )
    assertOrganizationScopeCurrent(scope)
    invalidateProjectContextCache(scope.organizationEnterpriseId)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/** pm:removeProjectMember — leaves the project; organization membership
 * untouched. The admin answer IS the fresh roster (A1/C10): the renderer
 * replaces its state from this response instead of re-reading the list. */
export async function pmRemoveProjectMember(input: PmRemoveProjectMemberInput): Promise<RemoveProjectMemberResponse> {
  const scope = await requireOrganizationScope(input)
  try {
    const result = await theAdmin().removeProjectMember(scope.organizationEnterpriseId, input.projectId, input.targetAccountId)
    assertOrganizationScopeCurrent(scope)
    // POO-205 C7a: the removed member's next SEND must observe not_member
    // immediately — their desktop caches the roster for ≤30s otherwise.
    invalidateProjectContextCache(scope.organizationEnterpriseId)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/** pm:listOrganizationColleagues — the ONLY roster a project picks members
 * from; organization membership itself is admin-console-managed. Same r4
 * negotiation union as pmListProjectMembers above. */
export async function pmListOrganizationColleagues(
  input: PmListOrganizationColleaguesInput,
): Promise<ListOrganizationColleaguesResponse | ListOrganizationColleaguesResponseR4> {
  const scope = await requireOrganizationScope(input)
  try {
    const result = await theAdmin().listOrganizationColleagues(scope.organizationEnterpriseId)
    assertOrganizationScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/* ------------------------------------------------------------------ */
/* R3 command (POO-196 redesign, adjudication D3–D6 — retained)        */
/* ------------------------------------------------------------------ */

/**
 * pm:listProductSpacesR3 — D6 negotiated list read. ACCOUNT-scoped: the
 * space collection covers the whole signed-in account, never just the
 * committed space. No committed enterprise space is required — the
 * personal-space fence is enough. The v1+R3 composition is validated inside
 * the AdminClient, so a deployment that ignored the negotiation surfaces
 * here as `contract_version_unsupported`.
 */
export async function pmListProductSpacesR3(
  input: PmListProductSpacesR3Input,
): Promise<PmProductSpacesListR3Response> {
  const scope = await requireAccountScope(input)
  try {
    const result = await theAdmin().listProductSpacesR3()
    assertAccountScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}
