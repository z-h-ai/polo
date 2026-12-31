import { AdminClient, AdminError } from '@polo-ai/shared/admin'
import { getAdminUrl } from '@polo-ai/shared/config'
import { getCredentialManager, type CredentialManager } from '@polo-ai/shared/credentials'
import {
  CLIENT_ENTERPRISE_ERROR_CODES,
  type ClientEnterpriseErrorCode,
} from '@polo-ai/shared/admin/client-enterprise-contract'
import type {
  AddProjectMembersInput,
  CreateProjectInput,
  ListOrganizationColleaguesResponse,
  ListOrganizationColleaguesResponseR4,
  ListPersonalProjectsResponse,
  ListPersonalProjectsResponseR4Negotiated,
  ListProjectMembersResponse,
  ListProjectMembersResponseR4,
  ListProjectsResponse,
  ListProjectsResponseNegotiated,
  ListProjectsResponseR4Negotiated,
  ListProjectsResponseR5Negotiated,
  PmProductSpacesListR3Response,
  PersonalProjectMutationResponse,
  PersonalProjectMutationResponseR4Negotiated,
  ProjectMutationResponse,
  ProjectMutationResponseNegotiated,
  ProjectMutationResponseR4Negotiated,
  RemoveProjectMemberResponse,
  UpdateProjectInput,
  UpdateProjectInputR3,
  UpdateProjectMemberInput,
  UpdateProjectMemberResponse,
} from '@polo-ai/shared/protocol'
import { PROJECT_ERROR_CODES, type ProjectErrorCode } from '@polo-ai/shared/protocol'

/**
 * The project-members admin adapter (POO-205; supersedes the POO-196 追加轮
 * surface).
 *
 * Same shape as the project-context adapter: the desktop never holds
 * enterprise administration credentials — it rides the signed-in member's
 * admin session through the narrow client Bearer surface. Failure shape:
 * admin-unreachable / signed-out resolve per-call and the service turns them
 * into stable pm_* codes; nothing here invents fallbacks.
 *
 * POO-205: the control plane is the organization-scoped project/entity
 * (`poo205-contract-r1`). Project lifecycle and membership address the NEW
 * Project entity keyed by (organizationEnterpriseId, projectId) — project
 * members ⊆ organization members is enforced admin-side
 * (`prj_member_not_in_organization`). Enterprise creation, receipts and every
 * invitation flow are RETIRED. The POO-196 R3 negotiated product-space list
 * read remains (still the space switcher's source).
 *
 * POO-269: the interface ALSO declares the four personal methods (the
 * signed-in account's own projects, `poo205-contract-r2`) so the pm service
 * and the session-layer resolver have a single backend seam from day one.
 * The live adapter forwards every one of them to the A2 client methods;
 * "backend does not serve personal projects" is a D8 classification the pm
 * service makes from the real failure shapes — the adapter never invents it.
 */

const PM_REQUEST_TIMEOUT_MS = 15_000

/**
 * POO-269 (D8): the code the pm service raises for the personal commands when
 * the connected backend does not serve personal projects at all — an
 * envelope-less 404 or a 2xx body that is not r2 (the pm service classifies
 * the REAL AdminError shapes in service.ts; this adapter never invents the
 * code). The renderer reads it as "personal projects temporarily
 * unavailable"; the project-context resolver collapses the same shapes into
 * its `unavailable` degrade path.
 */
export const PM_PERSONAL_PROJECTS_UNSUPPORTED_CODE = 'pm_personal_projects_unsupported'

export interface ProjectMembersAdmin {
  /** GET /api/client/organizations/{orgId}/projects — the caller's projects.
   * POL-379: `contract: 'r3'` negotiates the r3 shapes (fileEditPolicy on
   * every summary); POO-537: `'r4'` rides the archive slice (archivedAt on
   * every row); POO-624: `'r5'` rides the members-summary slice (the
   * per-project members preview). A backend answers any literal it does not
   * know with the FROZEN r1 shape — for `'r5'` that includes r4-aware
   * backends (答冻结 r1，缺 fileEditPolicy/archivedAt/members；the pm
   * service re-reads with 'r4') — and the negotiated union covers
   * r5/r4/r3/r1 alike. */
  listProjects(organizationEnterpriseId: string, contract?: 'r1' | 'r3' | 'r4' | 'r5'): Promise<ListProjectsResponseNegotiated | ListProjectsResponseR4Negotiated | ListProjectsResponseR5Negotiated>
  /** POST /api/client/organizations/{orgId}/projects — lightweight create. */
  createProject(organizationEnterpriseId: string, input: CreateProjectInput, contract?: 'r1' | 'r3'): Promise<ProjectMutationResponseNegotiated>
  /** PATCH /api/client/organizations/{orgId}/projects/{projectId} —
   * name/purpose/instructions/fileEditPolicy (POL-379; the policy key is
   * optional, absent = unchanged). */
  updateProject(organizationEnterpriseId: string, projectId: string, input: UpdateProjectInputR3, contract?: 'r1' | 'r3'): Promise<ProjectMutationResponseNegotiated>
  /** GET .../projects/{projectId}/members — POO-487: the request negotiates
   * the r4 identity projection (`?clientEnterpriseContract=`); an old backend
   * answers the frozen r1 shape and the AdminClient's parse falls back to it,
   * so the answer is either variant (displayName under r4 = the organization
   * space's name; avatarUrl carries a real value only under r4). */
  listProjectMembers(organizationEnterpriseId: string, projectId: string): Promise<ListProjectMembersResponse | ListProjectMembersResponseR4>
  /** POST .../projects/{projectId}/members — bulk pick from the organization roster. */
  addProjectMembers(organizationEnterpriseId: string, projectId: string, input: AddProjectMembersInput): Promise<ListProjectMembersResponse>
  /** PATCH .../projects/{projectId}/members/{accountId} — role change. */
  updateProjectMember(organizationEnterpriseId: string, projectId: string, accountId: string, input: UpdateProjectMemberInput): Promise<UpdateProjectMemberResponse>
  /** DELETE .../projects/{projectId}/members/{accountId} — leaves the
   * project only; the wire answers the fresh roster (A1/C10). */
  removeProjectMember(organizationEnterpriseId: string, projectId: string, accountId: string): Promise<RemoveProjectMemberResponse>
  /** GET /api/client/organizations/{orgId}/colleagues — the ONLY roster a
   * project may pick members from. Same r4 negotiation and legacy fallback
   * union as `listProjectMembers` above. */
  listOrganizationColleagues(organizationEnterpriseId: string): Promise<ListOrganizationColleaguesResponse | ListOrganizationColleaguesResponseR4>
  /** R3 (D6): negotiated R3 product-space list for the signed-in account. */
  listProductSpacesR3(): Promise<PmProductSpacesListR3Response>

  /* ------------------------------------------------------------------
   * POO-537 (POL-397 archive slice): archive/restore writes and the
   * archived-list read. The enterprise branch negotiates r4 like POL-379
   * negotiated r3; the archived read doubles as the renderer's C-02
   * capability probe (the answer's contractVersion literal is the verdict).
   * The personal branch mirrors the personal family above.
   * ------------------------------------------------------------------ */

  /** GET .../projects?archived=true — the caller's ARCHIVED projects (r4
   * 协商; an old backend's frozen answer falls through the union and the
   * CALLER reads the contractVersion as 「归档切片不存在」). */
  listArchivedProjects(organizationEnterpriseId: string): Promise<ListProjectsResponseR4Negotiated>
  /** POST .../projects/{projectId}/archive — stamp archivedAt (idempotent). */
  archiveProject(organizationEnterpriseId: string, projectId: string): Promise<ProjectMutationResponseR4Negotiated>
  /** POST .../projects/{projectId}/restore — clear the stamp (idempotent). */
  restoreProject(organizationEnterpriseId: string, projectId: string): Promise<ProjectMutationResponseR4Negotiated>
  /** Personal archived read (r4 协商; same capability-verdict contract). */
  listArchivedPersonalProjects(accountId: string, productSpaceId: string): Promise<ListPersonalProjectsResponseR4Negotiated>
  /** Personal archive write (the account IS the owner; C10). */
  archivePersonalProject(accountId: string, productSpaceId: string, projectId: string): Promise<PersonalProjectMutationResponseR4Negotiated>
  /** Personal restore write. */
  restorePersonalProject(accountId: string, productSpaceId: string, projectId: string): Promise<PersonalProjectMutationResponseR4Negotiated>

  /* ------------------------------------------------------------------
   * POO-269 (POL-309 A2): the signed-in account's OWN projects —
   * the personal space has no organization; the account IS the owner.
   * Signatures mirror the organization methods with (accountId,
   * productSpaceId) taking the org id's addressing role. The backend
   * identifies the account from the signed-in session, so the live
   * adapter ignores `accountId`; the service layer keeps the parameter
   * for its per-call ownership re-proof.
   * ------------------------------------------------------------------ */

  /** The account's personal projects in its committed personal space
   * (poo205-contract-r2 list read; the session-layer resolver's personal
   * branch re-proves ownership through it). */
  listPersonalProjects(accountId: string, productSpaceId: string): Promise<ListPersonalProjectsResponse>
  /** Lightweight create in the account's personal space. */
  createPersonalProject(accountId: string, productSpaceId: string, input: CreateProjectInput): Promise<PersonalProjectMutationResponse>
  /** Read one of the account's personal projects (use owned by upstream). */
  getPersonalProject(accountId: string, productSpaceId: string, projectId: string): Promise<PersonalProjectMutationResponse>
  /** PATCH semantics on the account's personal project (name/purpose/instructions). */
  updatePersonalProject(accountId: string, productSpaceId: string, projectId: string, input: UpdateProjectInput): Promise<PersonalProjectMutationResponse>
}

export class ProjectMembersAdminUnavailableError extends Error {
  readonly code: 'pm_admin_unreachable' | 'pm_signed_out'
  constructor(code: 'pm_admin_unreachable' | 'pm_signed_out', message: string) {
    super(message)
    this.name = 'ProjectMembersAdminUnavailableError'
    this.code = code
  }
}

/** The admin error's stable client-enterprise wire code, when one rode the
 * response (still reachable through the retained R3 list read). Codes the
 * admin client's alias table normalized to a legacy uppercase spelling are
 * NOT returned here — the service maps those. */
export function clientEnterpriseErrorCodeOf(error: unknown): ClientEnterpriseErrorCode | null {
  if (error instanceof AdminError) {
    const code = (error as unknown as { errorCode?: unknown }).errorCode
    if (typeof code === 'string' && (CLIENT_ENTERPRISE_ERROR_CODES as readonly string[]).includes(code)) {
      return code as ClientEnterpriseErrorCode
    }
  }
  return null
}

/** The admin error's stable poo205-contract-r1 wire code (`prj_*` /
 * `myapps_*`), when one rode the response. These pass through verbatim so the
 * renderer's recovery copy can branch on the frozen contract vocabulary. */
export function projectErrorCodeOf(error: unknown): ProjectErrorCode | null {
  if (error instanceof AdminError) {
    const code = (error as unknown as { errorCode?: unknown }).errorCode
    if (typeof code === 'string' && (PROJECT_ERROR_CODES as readonly string[]).includes(code)) {
      return code as ProjectErrorCode
    }
  }
  return null
}

async function withAdmin<T>(run: (client: AdminClient, accessToken: string) => Promise<T>): Promise<T> {
  const adminUrl = getAdminUrl()
  if (!adminUrl) {
    throw new ProjectMembersAdminUnavailableError('pm_admin_unreachable', 'No admin server is configured')
  }
  let session: Awaited<ReturnType<CredentialManager['getAdminTokens']>> = null
  try {
    session = await getCredentialManager().getAdminTokens()
  } catch {
    session = null
  }
  if (!session) {
    throw new ProjectMembersAdminUnavailableError('pm_signed_out', 'No signed-in admin session is available')
  }
  // The pm surface MUST ride the same 401 → refresh → retry contract as every
  // other admin client: admin access tokens live 15 minutes, and a client
  // without a tokenStore turned every routine lapse (the member panel's
  // "操作失败，请重试") into a raw 401. The stored account id anchors the
  // refresh — a token that drifted to another account (workspace switch
  // mid-call) is never reused or persisted. POO-382: the shared refresh is
  // single-flighted inside AdminClient, and the optional getAccessToken lets
  // a late 401 retry directly with the token another channel just refreshed.
  const accountId = session.userId
  const client = new AdminClient(adminUrl, {
    requestTimeoutMs: PM_REQUEST_TIMEOUT_MS,
    // POO-382: opt-in wire retry (read-optimized budget; first non-GET attempt keeps full T)
    // within the 24s budget (RPC 30s − 6s headroom).
    retryBudgetMs: 24_000,
    tokenStore: {
      async getRefreshToken() {
        const current = await getCredentialManager().getAdminTokens()
        if (!current || current.userId !== accountId) return null
        return current.refreshToken
      },
      async getAccessToken() {
        const current = await getCredentialManager().getAdminTokens()
        if (!current || current.userId !== accountId) return null
        return current.accessToken
      },
      async onTokensRefreshed(refreshed) {
        const current = await getCredentialManager().getAdminTokens()
        if (!current || current.userId !== accountId) {
          throw new Error('Admin session changed during project-members token refresh')
        }
        await getCredentialManager().setAdminTokens({
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken,
          expiresAt: Date.now() + refreshed.expiresIn * 1000,
          userId: current.userId,
          username: current.username,
          displayName: current.displayName,
          role: current.role,
          groupIds: current.groupIds,
        })
      },
    },
  })
  return run(client, session.accessToken)
}

/** The live adapter used by the RPC handlers. */
export function getProjectMembersAdmin(): ProjectMembersAdmin {
  return {
    listProjects: (organizationEnterpriseId, contract) =>
      withAdmin((client, token) => client.listProjects(token, organizationEnterpriseId, contract)),
    createProject: (organizationEnterpriseId, input, contract) =>
      withAdmin((client, token) => client.createProject(token, organizationEnterpriseId, input, contract)),
    updateProject: (organizationEnterpriseId, projectId, input, contract) =>
      withAdmin((client, token) => client.updateProject(token, organizationEnterpriseId, projectId, input, contract)),
    listProjectMembers: (organizationEnterpriseId, projectId) =>
      withAdmin((client, token) => client.listProjectMembers(token, organizationEnterpriseId, projectId)),
    addProjectMembers: (organizationEnterpriseId, projectId, input) =>
      withAdmin((client, token) => client.addProjectMembers(token, organizationEnterpriseId, projectId, input)),
    updateProjectMember: (organizationEnterpriseId, projectId, accountId, input) =>
      withAdmin((client, token) => client.updateProjectMember(token, organizationEnterpriseId, projectId, accountId, input)),
    removeProjectMember: (organizationEnterpriseId, projectId, accountId) =>
      withAdmin((client, token) => client.removeProjectMember(token, organizationEnterpriseId, projectId, accountId)),
    listOrganizationColleagues: organizationEnterpriseId =>
      withAdmin((client, token) => client.listOrganizationColleagues(token, organizationEnterpriseId)),
    listProductSpacesR3: () =>
      withAdmin((client, token) => client.listProductSpacesR3(token)),
    // POO-537 (POL-397 archive slice): the six archive methods ride the same
    // withAdmin session/refresh contract; `accountId` stays service-layer-only
    // on the personal branch (the backend derives it from the session).
    listArchivedProjects: (organizationEnterpriseId) =>
      withAdmin((client, token) => client.listArchivedProjects(token, organizationEnterpriseId)),
    archiveProject: (organizationEnterpriseId, projectId) =>
      withAdmin((client, token) => client.archiveProject(token, organizationEnterpriseId, projectId)),
    restoreProject: (organizationEnterpriseId, projectId) =>
      withAdmin((client, token) => client.restoreProject(token, organizationEnterpriseId, projectId)),
    listArchivedPersonalProjects: (accountId, productSpaceId) =>
      withAdmin((client, token) => client.listArchivedPersonalProjects(token, productSpaceId)),
    archivePersonalProject: (accountId, productSpaceId, projectId) =>
      withAdmin((client, token) => client.archivePersonalProject(token, productSpaceId, projectId)),
    restorePersonalProject: (accountId, productSpaceId, projectId) =>
      withAdmin((client, token) => client.restorePersonalProject(token, productSpaceId, projectId)),
    // POO-269 (D4): the backend identifies the account from the signed-in
    // session, so `accountId` is ignored on the wire; the service layer keeps
    // it for the per-call ownership re-proof. Same timeout and the same
    // withAdmin unconfigured/signed-out refusals as the organization methods.
    listPersonalProjects: (accountId, productSpaceId) =>
      withAdmin((client, token) => client.listPersonalProjects(token, productSpaceId)),
    createPersonalProject: (accountId, productSpaceId, input) =>
      withAdmin((client, token) => client.createPersonalProject(token, productSpaceId, input)),
    getPersonalProject: (accountId, productSpaceId, projectId) =>
      withAdmin((client, token) => client.getPersonalProject(token, productSpaceId, projectId)),
    updatePersonalProject: (accountId, productSpaceId, projectId, input) =>
      withAdmin((client, token) => client.updatePersonalProject(token, productSpaceId, projectId, input)),
  }
}
