import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AdminError } from '@polo-ai/shared/admin'
import { getDefaultProjectEntry, setDefaultProjectEntry } from '@polo-ai/shared/config'
import { disableDiagLog, enableDiagLog, getDiagLogPath, isDiagLogEnabled, readDiagTail } from '@polo-ai/shared/diagnostics'
import {
  CLIENT_ENTERPRISE_CONTRACT_VERSION_R4,
  PROJECT_CONTRACT_VERSION,
  PROJECT_CONTRACT_VERSION_R2,
  PROJECT_CONTRACT_VERSION_R4,
  PROJECT_CONTRACT_VERSION_R5,
  type ListOrganizationColleaguesResponse,
  type ListOrganizationColleaguesResponseR4,
  type ListPersonalProjectsResponse,
  type ListProjectMembersResponse,
  type ListProjectMembersResponseR4,
  type ListProjectsResponse,
  type ListProjectsResponseR4,
  type ListProjectsResponseR5,
  type PmEnsureDefaultProjectResult,
  type PersonalProjectMutationResponse,
  type PersonalProjectSummary,
  type ProjectMutationResponse,
  type ProjectSummary,
  type UpdateProjectMemberResponse,
} from '@polo-ai/shared/protocol'
import {
  PM_PRODUCT_SPACE_CONTEXT_REQUIRED,
  pmAddProjectMembers,
  pmCreateProject,
  pmEnsureDefaultProject,
  pmListOrganizationColleagues,
  pmListProductSpacesR3,
  pmListProjectMembers,
  pmListProjects,
  pmRemoveProjectMember,
  pmUpdateProject,
  pmUpdateProjectMember,
  resetProjectMembersActiveProductSpaceReaderForTests,
  resetProjectMembersAdminForTests,
  setProjectMembersActiveProductSpaceReaderForTests,
  setProjectMembersAdminForTests,
} from '../service'
import {
  __projectContextResolverStateForTests,
  resetProjectContextResolverForTests,
  resolveProjectContext,
  setProjectContextResolverAdminForTests,
  setProjectContextResolverSpaceReaderForTests,
} from '../project-context-resolver'
import { ProjectMembersAdminUnavailableError, type ProjectMembersAdmin } from '../admin-client'
import {
  beginAccountTransition,
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
  settleAccountTransition,
} from '../../handlers/rpc/trusted-product-space-account'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import { createProductSpaceContextKey, type EnterpriseId, type ProductSpaceId, type TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'

/**
 * POO-205 project-members service tests.
 *
 * The service seams (setProjectMembersAdminForTests /
 * setProjectMembersActiveProductSpaceReaderForTests) plus the runtime fence
 * and trusted-account setters stand in for the real session state, so the
 * requireOrganizationScope gate (committed enterprise space + matching
 * organization id) and the cross-await CAS run for real inside every call.
 * Authority is never decided locally — the admin adapter seam returns or
 * throws the frozen contract's stable codes.
 */

const ACCOUNT_ID = 'account-1'
const ACCOUNT_ID_OTHER = 'account-2'
const PERSONAL_SPACE_ID = 'space-personal'
const SPACE_ID = 'space-1'
const ORG_ID = 'ent-1'
const PROJECT_ID = 'proj-1'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: ORG_ID,
  name: '华东区组织',
  role: 'owner',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: ORG_ID },
} as unknown as TrustedProductSpaceSummary

const PERSONAL_SPACE = {
  id: PERSONAL_SPACE_ID,
  kind: 'personal',
  name: '我的空间',
  accessMode: 'active',
  payer: { kind: 'account', accountId: ACCOUNT_ID },
} as unknown as TrustedProductSpaceSummary

/** The committed-organization scope the renderer asserts (re-proved on every entry). */
const ORG_SCOPE = {
  accountId: ACCOUNT_ID,
  productSpaceId: SPACE_ID,
  organizationEnterpriseId: ORG_ID,
}

const CREATE_COMMAND = {
  name: '华东区销售项目',
  purpose: '集中管理区域销售资料',
  instructions: '优先整理本季度数据',
}

const UPDATE_COMMAND = {
  name: '华东区销售项目（2026）',
}

const ADD_COMMAND = {
  accountIds: ['user-1', 'user-2'],
  role: 'member' as const,
}

const PROJECT_SUMMARY: ProjectSummary = {
  id: PROJECT_ID,
  organizationEnterpriseId: ORG_ID,
  organizationProductSpaceId: SPACE_ID,
  name: '华东区销售项目',
  createdByAccountId: ACCOUNT_ID,
  createdAt: '2026-11-08T00:00:00.000Z',
  updatedAt: '2026-11-08T00:00:00.000Z',
  myRole: 'owner',
  memberCount: 1,
}

const MUTATION_RESPONSE: ProjectMutationResponse = {
  contractVersion: PROJECT_CONTRACT_VERSION,
  project: PROJECT_SUMMARY,
}

const MEMBERS_RESPONSE: ListProjectMembersResponse = {
  contractVersion: PROJECT_CONTRACT_VERSION,
  projectId: PROJECT_ID,
  members: [{
    accountId: ACCOUNT_ID,
    displayName: '李明',
    role: 'owner',
    createdAt: '2026-11-08T00:00:00.000Z',
    avatarUrl: null,
  }],
}

const COLLEAGUES_RESPONSE: ListOrganizationColleaguesResponse = {
  contractVersion: PROJECT_CONTRACT_VERSION,
  organizationEnterpriseId: ORG_ID,
  colleagues: [
    { accountId: 'user-1', displayName: '王芳', organizationRole: 'member', avatarUrl: null },
    { accountId: 'user-2', displayName: null, organizationRole: 'manager', avatarUrl: null },
  ],
}

const PROJECTS_LIST_RESPONSE: ListProjectsResponse = {
  contractVersion: PROJECT_CONTRACT_VERSION,
  organizationEnterpriseId: ORG_ID,
  projects: [PROJECT_SUMMARY],
}

function errCodeOf(error: unknown): string {
  return ((error ?? {}) as Record<string, unknown>).code as string
}

/** An adapter whose every method fails loudly unless stubbed for the case. */
function unusedAdmin(): ProjectMembersAdmin {
  const boom = () => {
    throw new Error('not used in this test')
  }
  return {
    listProjects: boom,
    listArchivedProjects: boom,
    archiveProject: boom,
    restoreProject: boom,
    listArchivedPersonalProjects: boom,
    archivePersonalProject: boom,
    restorePersonalProject: boom,
    createProject: boom,
    updateProject: boom,
    listProjectMembers: boom,
    addProjectMembers: boom,
    updateProjectMember: boom,
    removeProjectMember: boom,
    listOrganizationColleagues: boom,
    listProductSpacesR3: boom,
    // POO-269 personal seam (unsupported stub until A2 in the live adapter).
    listPersonalProjects: boom,
    createPersonalProject: boom,
    getPersonalProject: boom,
    updatePersonalProject: boom,
  }
}

/** Commits a personal-space fence (the R3 list is deliberately reachable here). */
function commitPersonalFence(accountId = ACCOUNT_ID): void {
  setRuntimeActiveProductSpace(PERSONAL_SPACE_ID, 'personal')
  setRuntimeActiveProductSpaceAccount(accountId)
  setSyncTrustedProductSpaceAccountId(accountId)
  setTrustedProductSpaceAccountProvider(async () => accountId)
  setProjectMembersActiveProductSpaceReaderForTests((id, productSpaceId) => {
    if (id !== accountId) return null
    return productSpaceId === PERSONAL_SPACE_ID ? PERSONAL_SPACE : null
  })
}

/** Commits the committed ENTERPRISE (organization) fence (project precondition). */
function commitEnterpriseFence(accountId = ACCOUNT_ID): void {
  setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
  setRuntimeActiveProductSpaceAccount(accountId)
  setSyncTrustedProductSpaceAccountId(accountId)
  setTrustedProductSpaceAccountProvider(async () => accountId)
  setProjectMembersActiveProductSpaceReaderForTests((id, productSpaceId) => {
    if (id !== accountId || productSpaceId !== SPACE_ID) return null
    return ENTERPRISE_SPACE
  })
}

beforeEach(() => {
  commitEnterpriseFence()
})

afterEach(() => {
  resetProjectMembersActiveProductSpaceReaderForTests()
  resetProjectMembersAdminForTests()
  setRuntimeActiveProductSpace(null)
  setSyncTrustedProductSpaceAccountId(null)
  setTrustedProductSpaceAccountProvider(async () => null)
})

describe('pmListProjects — committed-organization gate', () => {
  it('serves the list inside the committed organization, forwarding the re-proved org id', async () => {
    const calls: string[] = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async (organizationEnterpriseId: string) => {
        calls.push(organizationEnterpriseId)
        return PROJECTS_LIST_RESPONSE
      },
    })

    const response = await pmListProjects(ORG_SCOPE)
    expect(response.projects).toHaveLength(1)
    expect(response.projects[0]?.id).toBe(PROJECT_ID)
    // The org id is the TRUSTED one read off the committed space, never the
    // renderer's assertion. POO-624: the frozen r1 fixture answers the r5
    // probe too, so the trusted re-read fires and the org id rides BOTH
    // calls ('r5' then the 'r4' fallback).
    expect(calls).toEqual([ORG_ID, ORG_ID])
  })

  it('rejects a space that is not the committed one (renderer cannot probe a foreign id)', async () => {
    setProjectMembersAdminForTests(unusedAdmin())
    try {
      await pmListProjects({ ...ORG_SCOPE, productSpaceId: 'space-foreign' })
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('forbidden')
    }
  })

  it('refuses the personal space with pm_unavailable_in_personal', async () => {
    commitPersonalFence()
    setProjectMembersAdminForTests(unusedAdmin())
    try {
      await pmListProjects({ ...ORG_SCOPE, productSpaceId: PERSONAL_SPACE_ID })
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_unavailable_in_personal')
    }
  })

  it('requires a committed space at all (PRODUCT_SPACE_CONTEXT_REQUIRED)', async () => {
    setRuntimeActiveProductSpace(null)
    setProjectMembersAdminForTests(unusedAdmin())
    try {
      await pmListProjects(ORG_SCOPE)
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe(PM_PRODUCT_SPACE_CONTEXT_REQUIRED)
    }
  })

  it('rejects an organizationEnterpriseId that is not the committed space\'s enterprise', async () => {
    setProjectMembersAdminForTests(unusedAdmin())
    try {
      await pmListProjects({ ...ORG_SCOPE, organizationEnterpriseId: 'ent-stale' })
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_scope_changed')
    }
  })

  it('rejects a renderer account that is not the trusted account', async () => {
    setProjectMembersAdminForTests(unusedAdmin())
    try {
      await pmListProjects({ ...ORG_SCOPE, accountId: ACCOUNT_ID_OTHER })
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_scope_changed')
    }
  })

  it('fails closed with pm_signin_required when the trusted session resolver disagrees', async () => {
    // The sync mirror still names the account (so the scope token captures),
    // but the live session resolver returns nobody — no Admin session to act
    // through.
    setTrustedProductSpaceAccountProvider(async () => null)
    setProjectMembersAdminForTests(unusedAdmin())
    try {
      await pmListProjects(ORG_SCOPE)
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_signin_required')
    }
  })

  it('discards the response when an account transition lands mid-flight (race)', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async (): Promise<ListProjectsResponse> => {
        await gate
        return { contractVersion: PROJECT_CONTRACT_VERSION, organizationEnterpriseId: ORG_ID, projects: [] }
      },
    })

    const pending = pmListProjects(ORG_SCOPE)
    const epoch = beginAccountTransition()
    release()
    try {
      await pending
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_scope_changed')
    } finally {
      settleAccountTransition(epoch, 'commit')
    }
  })
})

describe('pmListProjects — POO-624 r5 negotiation (the trusted re-read)', () => {
  /** The r5 body an r5-aware backend answers: members on every row, the
   * r3/r4 keys inherited. */
  const R5_PROJECTS_LIST: ListProjectsResponseR5 = {
    contractVersion: PROJECT_CONTRACT_VERSION_R5,
    organizationEnterpriseId: ORG_ID,
    projects: [{
      ...PROJECT_SUMMARY,
      fileEditPolicy: 'everyone',
      archivedAt: null,
      members: [{ accountId: ACCOUNT_ID, displayName: '李明', avatarUrl: null }],
    }],
  }
  /** The r4 body an r4-aware backend answers to the 'r4' fallback literal:
   * fileEditPolicy + archivedAt, NO members key. */
  const R4_PROJECTS_LIST: ListProjectsResponseR4 = {
    contractVersion: PROJECT_CONTRACT_VERSION_R4,
    organizationEnterpriseId: ORG_ID,
    projects: [{
      ...PROJECT_SUMMARY,
      fileEditPolicy: 'everyone',
      archivedAt: null,
    }],
  }

  it('an r5-aware backend answers the r5 literal — exactly ONE call with \'r5\', no re-read', async () => {
    const calls: Array<[string, string | undefined]> = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async (organizationEnterpriseId: string, contract) => {
        calls.push([organizationEnterpriseId, contract])
        return R5_PROJECTS_LIST
      },
    })

    const response = await pmListProjects(ORG_SCOPE) as ListProjectsResponseR5
    expect(response.contractVersion).toBe(PROJECT_CONTRACT_VERSION_R5)
    expect(response.projects[0]?.members).toHaveLength(1)
    expect(calls).toEqual([[ORG_ID, 'r5']])
  })

  it('an r4-aware backend answers the unknown r5 literal with the FROZEN r1 — exactly two calls (\'r5\'→\'r4\') and the SECOND answer wins', async () => {
    const calls: string[] = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async (_organizationEnterpriseId: string, contract) => {
        calls.push(contract ?? '')
        // 'r5' is unknown here (frozen r1 wire); the 'r4' fallback IS
        // understood and upgrades the rows.
        return calls.length === 1 ? PROJECTS_LIST_RESPONSE : R4_PROJECTS_LIST
      },
    })

    const response = await pmListProjects(ORG_SCOPE) as ListProjectsResponseR4
    expect(calls).toEqual(['r5', 'r4'])
    // The caller receives the SECOND read — the r4 rows the fallback
    // negotiated (fileEditPolicy/archivedAt served, no members preview).
    expect(response.contractVersion).toBe(PROJECT_CONTRACT_VERSION_R4)
    expect(response.projects[0]?.archivedAt).toBeNull()
    expect('members' in (response.projects[0] ?? {})).toBe(false)
  })

  it('a pre-r4 backend answers BOTH literals with the frozen r1 — two calls, the second r1 answer keeps the status quo', async () => {
    const calls: string[] = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async (_organizationEnterpriseId: string, contract) => {
        calls.push(contract ?? '')
        return PROJECTS_LIST_RESPONSE
      },
    })

    const response = await pmListProjects(ORG_SCOPE) as ListProjectsResponse
    expect(calls).toEqual(['r5', 'r4'])
    expect(response.contractVersion).toBe(PROJECT_CONTRACT_VERSION)
    // The frozen r1 rows carry neither r3 nor r4 nor r5 keys — exactly the
    // shape callers saw before this slice.
    expect('fileEditPolicy' in (response.projects[0] ?? {})).toBe(false)
    expect('archivedAt' in (response.projects[0] ?? {})).toBe(false)
    expect('members' in (response.projects[0] ?? {})).toBe(false)
  })

  it('a scope change landing before the re-read fires the pre-re-read CAS — exactly ONE call, no second read', async () => {
    // 复验探针 B: the first read gates mid-flight, an account transition
    // lands, and the answer is frozen r1 (the re-read branch is taken). The
    // CAS guard BEFORE the second read must stop the extra read — the call
    // sequence stays ['r5'] and the stable pm_scope_changed face wins.
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const calls: string[] = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async (_organizationEnterpriseId: string, contract) => {
        calls.push(contract ?? '')
        await gate
        return PROJECTS_LIST_RESPONSE
      },
    })

    const pending = pmListProjects(ORG_SCOPE)
    // Land the transition while the FIRST read is in flight (not during
    // scope resolution — a transition landing earlier never reaches the
    // read, which is a different face with zero calls).
    for (let i = 0; i < 200 && calls.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(calls).toEqual(['r5'])
    const epoch = beginAccountTransition()
    release()
    try {
      await pending
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_scope_changed')
    } finally {
      settleAccountTransition(epoch, 'commit')
    }
    expect(calls).toEqual(['r5'])
  })

  it('a failing re-read fails the WHOLE call through the existing admin-failure face — no partial first answer leaks', async () => {
    // 复验探针 A: the 'r5' probe answers frozen r1 (re-read fires), then the
    // 'r4' second read throws an ordinary admin-side failure. The caller
    // must see the mapped failure, never the first read's frozen body.
    const calls: string[] = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async (_organizationEnterpriseId: string, contract) => {
        calls.push(contract ?? '')
        if (calls.length === 1) return PROJECTS_LIST_RESPONSE
        throw new AdminError('backend exploded on the fallback read', 'SERVER_ERROR')
      },
    })

    try {
      await pmListProjects(ORG_SCOPE)
      expect.unreachable()
    } catch (error) {
      // SERVER_ERROR maps onto the stable pm_service_unavailable face.
      expect(errCodeOf(error)).toBe('pm_service_unavailable')
    }
    expect(calls).toEqual(['r5', 'r4'])
  })
})

describe('pmCreateProject / pmUpdateProject — lightweight lifecycle', () => {
  it('creates with the command verbatim and no payer/payment fields', async () => {
    const calls: Array<{ orgId: string; command: unknown }> = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      createProject: async (organizationEnterpriseId: string, command) => {
        calls.push({ orgId: organizationEnterpriseId, command: { ...command } })
        return MUTATION_RESPONSE
      },
    })

    const response = await pmCreateProject({ ...ORG_SCOPE, command: CREATE_COMMAND })
    expect(response).toEqual(MUTATION_RESPONSE)
    expect(calls).toEqual([{ orgId: ORG_ID, command: CREATE_COMMAND }])
    // The wire never carries payer/payment responsibility (retired surface).
    expect(JSON.stringify(calls[0])).not.toContain('paymentResponsibility')
  })

  it('updates with PATCH semantics — only the present fields ride the command', async () => {
    const calls: Array<{ orgId: string; projectId: string; command: unknown }> = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      updateProject: async (organizationEnterpriseId: string, projectId: string, command) => {
        calls.push({ orgId: organizationEnterpriseId, projectId, command: { ...command } })
        return MUTATION_RESPONSE
      },
    })

    const response = await pmUpdateProject({ ...ORG_SCOPE, projectId: PROJECT_ID, command: UPDATE_COMMAND })
    expect(response).toEqual(MUTATION_RESPONSE)
    expect(calls).toEqual([{ orgId: ORG_ID, projectId: PROJECT_ID, command: UPDATE_COMMAND }])
  })
})

describe('project member commands — roster-picked, admin-authoritative', () => {
  it('lists members inside the committed organization', async () => {
    const calls: Array<{ orgId: string; projectId: string }> = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjectMembers: async (organizationEnterpriseId: string, projectId: string) => {
        calls.push({ orgId: organizationEnterpriseId, projectId })
        return MEMBERS_RESPONSE
      },
    })

    const response = await pmListProjectMembers({ ...ORG_SCOPE, projectId: PROJECT_ID })
    expect(response.members).toHaveLength(1)
    expect(calls).toEqual([{ orgId: ORG_ID, projectId: PROJECT_ID }])
  })

  // POO-487: the AdminClient negotiates the poo205 r4 identity projection on
  // these two reads (the parse branch lives there); the service must pass the
  // negotiated envelope through VERBATIM — no re-validation here that could
  // strip the r4 variant (space display names + real avatarUrl) off the wire.
  it('passes the negotiated r4 roster envelopes through untouched', async () => {
    const R4_MEMBERS_RESPONSE: ListProjectMembersResponseR4 = {
      contractVersion: CLIENT_ENTERPRISE_CONTRACT_VERSION_R4,
      projectId: PROJECT_ID,
      members: [{
        accountId: ACCOUNT_ID,
        displayName: '李明（华东区组织）',
        role: 'owner',
        createdAt: '2026-11-08T00:00:00.000Z',
        avatarUrl: `/api/avatars/${ACCOUNT_ID}?v=beef02`,
      }],
    }
    const R4_COLLEAGUES_RESPONSE: ListOrganizationColleaguesResponseR4 = {
      contractVersion: CLIENT_ENTERPRISE_CONTRACT_VERSION_R4,
      organizationEnterpriseId: ORG_ID,
      colleagues: [{
        accountId: 'user-1',
        displayName: '王芳（华东区组织）',
        organizationRole: 'member',
        avatarUrl: '/api/avatars/user-1?v=cafe01',
      }],
    }
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjectMembers: async () => R4_MEMBERS_RESPONSE,
      listOrganizationColleagues: async () => R4_COLLEAGUES_RESPONSE,
    })

    const members = await pmListProjectMembers({ ...ORG_SCOPE, projectId: PROJECT_ID })
    expect(members).toEqual(R4_MEMBERS_RESPONSE)
    expect(members.members[0]).toMatchObject({
      displayName: '李明（华东区组织）',
      avatarUrl: `/api/avatars/${ACCOUNT_ID}?v=beef02`,
    })
    const colleagues = await pmListOrganizationColleagues({ ...ORG_SCOPE })
    expect(colleagues).toEqual(R4_COLLEAGUES_RESPONSE)
    expect(colleagues.colleagues[0]).toMatchObject({ displayName: '王芳（华东区组织）' })
  })

  it('adds roster members in bulk and surfaces prj_member_not_in_organization verbatim', async () => {
    const calls: Array<{ orgId: string; projectId: string; command: unknown }> = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      addProjectMembers: async (organizationEnterpriseId: string, projectId: string, command) => {
        calls.push({ orgId: organizationEnterpriseId, projectId, command: { ...command } })
        return MEMBERS_RESPONSE
      },
    })

    const response = await pmAddProjectMembers({ ...ORG_SCOPE, projectId: PROJECT_ID, command: ADD_COMMAND })
    expect(response).toEqual(MEMBERS_RESPONSE)
    expect(calls).toEqual([{ orgId: ORG_ID, projectId: PROJECT_ID, command: ADD_COMMAND }])

    // Membership ⊆ organization is enforced admin-side; the frozen code must
    // survive the mapping untouched.
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      addProjectMembers: async () => {
        throw new AdminError('not a colleague', 'prj_member_not_in_organization')
      },
    })
    try {
      await pmAddProjectMembers({ ...ORG_SCOPE, projectId: PROJECT_ID, command: ADD_COMMAND })
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('prj_member_not_in_organization')
    }
  })

  it('changes a member role and surfaces prj_last_owner verbatim', async () => {
    const calls: Array<{ orgId: string; projectId: string; accountId: string; role: string }> = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      updateProjectMember: async (
        organizationEnterpriseId: string,
        projectId: string,
        accountId: string,
        input,
      ): Promise<UpdateProjectMemberResponse> => {
        calls.push({ orgId: organizationEnterpriseId, projectId, accountId, role: input.role })
        return {
          contractVersion: PROJECT_CONTRACT_VERSION,
          member: { ...MEMBERS_RESPONSE.members[0]!, role: 'manager' },
        }
      },
    })

    const response = await pmUpdateProjectMember({
      ...ORG_SCOPE,
      projectId: PROJECT_ID,
      targetAccountId: 'user-1',
      role: 'manager',
    })
    expect(response.member.role).toBe('manager')
    expect(calls).toEqual([{ orgId: ORG_ID, projectId: PROJECT_ID, accountId: 'user-1', role: 'manager' }])

    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      updateProjectMember: async () => {
        throw new AdminError('last owner', 'prj_last_owner')
      },
    })
    try {
      await pmUpdateProjectMember({
        ...ORG_SCOPE,
        projectId: PROJECT_ID,
        targetAccountId: ACCOUNT_ID,
        role: 'member',
      })
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('prj_last_owner')
    }
  })

  it('removes a member from the project only and answers the FRESH roster (A1/C10)', async () => {
    const calls: Array<{ orgId: string; projectId: string; accountId: string }> = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      removeProjectMember: async (organizationEnterpriseId: string, projectId: string, accountId: string) => {
        calls.push({ orgId: organizationEnterpriseId, projectId, accountId })
        // The admin DELETE answers the same shape as the list read.
        return {
          contractVersion: 'poo205-contract-r1',
          projectId,
          members: [
            { accountId, displayName: '剩余成员', role: 'owner' as const, createdAt: '2026-11-08T00:00:00.000Z', avatarUrl: null },
          ],
        }
      },
    })

    const response = await pmRemoveProjectMember({
      ...ORG_SCOPE,
      projectId: PROJECT_ID,
      targetAccountId: 'user-1',
    })
    // The service passes the fresh roster through VERBATIM — the renderer
    // replaces its state from the mutation's own answer (no second read).
    expect(response).toEqual({
      contractVersion: 'poo205-contract-r1',
      projectId: PROJECT_ID,
      members: [
        { accountId: 'user-1', displayName: '剩余成员', role: 'owner', createdAt: '2026-11-08T00:00:00.000Z', avatarUrl: null },
      ],
    })
    expect(calls).toEqual([{ orgId: ORG_ID, projectId: PROJECT_ID, accountId: 'user-1' }])

    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      removeProjectMember: async () => {
        throw new AdminError('gone', 'prj_not_found')
      },
    })
    try {
      await pmRemoveProjectMember({ ...ORG_SCOPE, projectId: PROJECT_ID, targetAccountId: 'user-x' })
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('prj_not_found')
    }
  })

  it('lists organization colleagues (the only roster) and folds legacy aliases back', async () => {
    const calls: string[] = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listOrganizationColleagues: async (organizationEnterpriseId: string) => {
        calls.push(organizationEnterpriseId)
        return COLLEAGUES_RESPONSE
      },
    })

    const response = await pmListOrganizationColleagues(ORG_SCOPE)
    expect(response.colleagues).toHaveLength(2)
    expect(calls).toEqual([ORG_ID])

    // The admin alias table normalizes session-level 403 to the uppercase
    // legacy spelling; the service folds it back onto ONE vocabulary.
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listOrganizationColleagues: async () => {
        throw new AdminError('no', 'FORBIDDEN')
      },
    })
    try {
      await pmListOrganizationColleagues(ORG_SCOPE)
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('forbidden')
    }
  })

  it('maps admin unavailability to stable pm_* codes (signed out vs unreachable)', async () => {
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => {
        throw new ProjectMembersAdminUnavailableError('pm_signed_out', 'no session')
      },
    })
    try {
      await pmListProjects(ORG_SCOPE)
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_signin_required')
    }

    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => {
        throw new ProjectMembersAdminUnavailableError('pm_admin_unreachable', 'down')
      },
    })
    try {
      await pmListProjects(ORG_SCOPE)
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_service_unavailable')
    }
  })
})

describe('pmListProductSpacesR3 — retained account-scoped read (D6)', () => {
  it('is ACCOUNT-scoped: reachable from the personal fence (no enterprise gate)', async () => {
    commitPersonalFence()
    let calls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProductSpacesR3: async () => {
        calls += 1
        return {
          contractVersion: 'poo196-contract-r3',
          spaces: {
            contractVersion: '2025-11-27',
            personalProductSpaceId: PERSONAL_SPACE_ID,
            productSpaces: [PERSONAL_SPACE],
          },
          enterpriseSummaries: [],
        } as unknown as Awaited<ReturnType<ProjectMembersAdmin['listProductSpacesR3']>>
      },
    })

    const response = await pmListProductSpacesR3({ accountId: ACCOUNT_ID })
    expect(calls).toBe(1)
    expect(response.enterpriseSummaries).toHaveLength(0)
  })

  it('rejects a renderer account that is not the trusted account', async () => {
    setProjectMembersAdminForTests(unusedAdmin())
    try {
      await pmListProductSpacesR3({ accountId: ACCOUNT_ID_OTHER })
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_scope_changed')
    }
  })
})

describe('pmEnsureDefaultProject — POO-240 enterprise branch (P2/P3/P4/P7)', () => {
  const CONTEXT_KEY = createProductSpaceContextKey(ACCOUNT_ID as never, SPACE_ID as never)
  const ENSURE_INPUT = { scope: ORG_SCOPE, name: '默认项目' }
  const EMPTY_PROJECTS_LIST: ListProjectsResponse = {
    contractVersion: PROJECT_CONTRACT_VERSION,
    organizationEnterpriseId: ORG_ID,
    projects: [],
  }

  // A real enterprise summary shape: `restrictionCode` is one of
  // ProductSpaceRestrictionCodeSchema's enum values ('billing_restricted',
  // 'governance_suspended', 'enterprise_closing'). The literal is typed
  // against the summary union (so the enum and accessMode are enforced);
  // only the opaque ids need the standard test assertion.
  const ENTERPRISE_SPACE_READ_ONLY: TrustedProductSpaceSummary = {
    id: SPACE_ID as ProductSpaceId,
    kind: 'enterprise',
    enterpriseId: ORG_ID as EnterpriseId,
    name: '华东区组织',
    role: 'owner',
    accessMode: 'read_only',
    restrictionCode: 'billing_restricted',
    payer: { kind: 'enterprise', enterpriseId: ORG_ID as EnterpriseId },
  }

  // The marker lives in preferences.json; the config module resolves the file
  // lazily, so redirecting POLO_AI_CONFIG_DIR per test isolates the store.
  const ensureDirs: string[] = []
  let ensureOriginalConfigDir: string | undefined

  beforeEach(() => {
    ensureOriginalConfigDir = process.env.POLO_AI_CONFIG_DIR
    ensureDirs.push(mkdtempSync(join(tmpdir(), 'polo-pm-ensure-')))
    process.env.POLO_AI_CONFIG_DIR = ensureDirs[ensureDirs.length - 1]!
  })

  afterEach(() => {
    if (isDiagLogEnabled()) {
      // The enabled writer must point inside one of this describe's temp dirs,
      // never at the real ~/.polo-ai.
      expect(ensureDirs.some(dir => getDiagLogPath().startsWith(dir))).toBe(true)
      disableDiagLog()
    }
    if (ensureOriginalConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR
    else process.env.POLO_AI_CONFIG_DIR = ensureOriginalConfigDir
    for (const dir of ensureDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('creates via the r1 methods (trusted org id, name-only command) and settles the created marker', async () => {
    const listCalls: string[] = []
    const createCalls: Array<{ orgId: string; command: Record<string, unknown> }> = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async (organizationEnterpriseId: string) => {
        listCalls.push(organizationEnterpriseId)
        return EMPTY_PROJECTS_LIST
      },
      createProject: async (organizationEnterpriseId: string, command) => {
        createCalls.push({ orgId: organizationEnterpriseId, command: { ...command } })
        return MUTATION_RESPONSE
      },
    })

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(result).toEqual({
      outcome: 'created',
      project: PROJECT_SUMMARY,
      targetProjectId: PROJECT_ID,
    })
    expect(listCalls).toEqual([ORG_ID])
    expect(createCalls).toEqual([{ orgId: ORG_ID, command: { name: '默认项目' } }])
    // P2: purpose/instructions are never carried.
    expect(JSON.stringify(createCalls[0])).not.toContain('purpose')
    expect(JSON.stringify(createCalls[0])).not.toContain('instructions')
    // P4: `created` records the project this device created.
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toEqual({
      version: 1,
      origin: 'created',
      defaultProjectId: PROJECT_ID,
      settledAt: expect.any(Number),
    })
  })

  it('short-circuits on a settled marker — the list is never read (P5)', async () => {
    setDefaultProjectEntry(CONTEXT_KEY, {
      version: 1,
      settledAt: 5,
      origin: 'observed',
      defaultProjectId: 'proj-earlier',
    })
    let listCalls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => {
        listCalls += 1
        return EMPTY_PROJECTS_LIST
      },
    })

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    // R4: the `marked` result names the marker's OWN origin ('observed' here).
    expect(result).toEqual({ outcome: 'none', reason: 'marked', targetProjectId: 'proj-earlier', origin: 'observed' })
    expect(listCalls).toBe(0)
    // A `none/marked` run leaves the marker untouched.
    expect(getDefaultProjectEntry(CONTEXT_KEY)?.settledAt).toBe(5)
  })

  it('observes a non-empty list and records the earliest createdAt project (P4)', async () => {
    const earliest = { ...PROJECT_SUMMARY, id: 'proj-old', createdAt: '2026-01-01T00:00:00.000Z' }
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => ({
        contractVersion: PROJECT_CONTRACT_VERSION,
        organizationEnterpriseId: ORG_ID,
        projects: [PROJECT_SUMMARY, earliest],
      }),
    })

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(result).toEqual({ outcome: 'none', reason: 'observed', targetProjectId: 'proj-old', origin: 'observed' })
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toEqual({
      version: 1,
      origin: 'observed',
      defaultProjectId: 'proj-old',
      settledAt: expect.any(Number),
    })
  })

  it('picks the earliest createdAt by PARSED instant, not string order (offset stamps)', async () => {
    // '2026-12-04T10:00:00+08:00' IS 02:00Z — earlier than the 03:00Z stamp
    // that lexicographic order would rank first.
    const offsetEarlier = { ...PROJECT_SUMMARY, id: 'proj-a-offset', createdAt: '2026-12-04T10:00:00+08:00' }
    const zuluLater = { ...PROJECT_SUMMARY, id: 'proj-z-zulu', createdAt: '2026-12-04T03:00:00Z' }
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => ({
        contractVersion: PROJECT_CONTRACT_VERSION,
        organizationEnterpriseId: ORG_ID,
        projects: [zuluLater, offsetEarlier],
      }),
    })

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(result).toEqual({ outcome: 'none', reason: 'observed', targetProjectId: 'proj-a-offset', origin: 'observed' })
    expect(getDefaultProjectEntry(CONTEXT_KEY)?.defaultProjectId).toBe('proj-a-offset')
  })

  it('aborts list-failed without writing a marker (P7)', async () => {
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => {
        throw new AdminError('admin down', 'prj_service_unavailable', { status: 503 })
      },
    })

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(result).toEqual({
      outcome: 'aborted',
      reason: 'list-failed',
      errorCode: 'prj_service_unavailable',
    })
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()
  })

  it('maps an enterprise 409 same-name conflict onto create-failed — no marker, no re-read (P3)', async () => {
    let listCalls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => {
        listCalls += 1
        return EMPTY_PROJECTS_LIST
      },
      createProject: async () => {
        throw new AdminError('duplicate name', 'prj_validation_error', { status: 409 })
      },
    })

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(result).toEqual({
      outcome: 'aborted',
      reason: 'create-failed',
      errorCode: 'prj_validation_error',
    })
    // The 409 re-read exists only for the personal branch (U4); the enterprise
    // branch answers create-failed after exactly one list read.
    expect(listCalls).toBe(1)
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()
  })

  it('keeps a mid-list scope race a THROWN pm_scope_changed — never aborted/list-failed', async () => {
    const diagDir = mkdtempSync(join(tmpdir(), 'polo-pm-ensure-race-list-'))
    ensureDirs.push(diagDir)
    enableDiagLog({ filePath: join(diagDir, 'logs', 'diag.log') })
    let releaseList!: () => void
    const listGate = new Promise<void>(resolve => { releaseList = resolve })
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => {
        await listGate
        return EMPTY_PROJECTS_LIST
      },
    })

    const pending = pmEnsureDefaultProject(ENSURE_INPUT)
    // Let the leader clear the scope gate and park INSIDE the list read
    // before the race lands (one macrotask drains the gate's microtasks).
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    const epoch = beginAccountTransition()
    releaseList()
    try {
      await pending
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_scope_changed')
    } finally {
      settleAccountTransition(epoch, 'commit')
    }
    // The race is a discarded response: no marker, no diag record at all.
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()
    expect(readDiagTail().filter(line => line.includes('default_project_ensure'))).toHaveLength(0)
    disableDiagLog()
  })

  it('keeps a mid-create scope race a THROWN pm_scope_changed — never create-failed', async () => {
    let releaseCreate!: () => void
    const createGate = new Promise<void>(resolve => { releaseCreate = resolve })
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => EMPTY_PROJECTS_LIST,
      createProject: async () => {
        await createGate
        return MUTATION_RESPONSE
      },
    })

    const pending = pmEnsureDefaultProject(ENSURE_INPUT)
    // Let the leader pass the gate and the list read, and park INSIDE the
    // create before the race lands (one macrotask drains the microtasks).
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    const epoch = beginAccountTransition()
    releaseCreate()
    try {
      await pending
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_scope_changed')
    } finally {
      settleAccountTransition(epoch, 'commit')
    }
    // The project may exist admin-side, but this response was discarded: the
    // marker was never settled for it.
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()
  })

  it('a failed marker write after create keeps the created result and records the real fs code', async () => {
    // Make the marker write fail for real: preferences.json is a DIRECTORY,
    // so the settle's writeFileSync throws EISDIR.
    mkdirSync(join(process.env.POLO_AI_CONFIG_DIR!, 'preferences.json'))
    const diagDir = mkdtempSync(join(tmpdir(), 'polo-pm-ensure-mkfail-create-'))
    ensureDirs.push(diagDir)
    enableDiagLog({ filePath: join(diagDir, 'logs', 'diag.log') })
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => EMPTY_PROJECTS_LIST,
      createProject: async () => MUTATION_RESPONSE,
    })

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    // The project WAS created — the failed marker write does not demote it.
    expect(result).toEqual({
      outcome: 'created',
      project: PROJECT_SUMMARY,
      targetProjectId: PROJECT_ID,
    })
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()
    const lines = readDiagTail().filter(line => line.includes('default_project_ensure'))
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!) as Record<string, unknown>).toMatchObject({
      event: 'default_project_ensure',
      spaceKind: 'enterprise',
      outcome: 'created',
      errorCode: 'EISDIR',
    })
    disableDiagLog()
  })

  it('a failed marker write after observe keeps the observed result and records the real fs code', async () => {
    mkdirSync(join(process.env.POLO_AI_CONFIG_DIR!, 'preferences.json'))
    const diagDir = mkdtempSync(join(tmpdir(), 'polo-pm-ensure-mkfail-observe-'))
    ensureDirs.push(diagDir)
    enableDiagLog({ filePath: join(diagDir, 'logs', 'diag.log') })
    const earliest = { ...PROJECT_SUMMARY, id: 'proj-old', createdAt: '2026-01-01T00:00:00.000Z' }
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => ({
        contractVersion: PROJECT_CONTRACT_VERSION,
        organizationEnterpriseId: ORG_ID,
        projects: [PROJECT_SUMMARY, earliest],
      }),
    })

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    // The list WAS observed — the failed marker write does not demote it.
    expect(result).toEqual({ outcome: 'none', reason: 'observed', targetProjectId: 'proj-old', origin: 'observed' })
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()
    const lines = readDiagTail().filter(line => line.includes('default_project_ensure'))
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!) as Record<string, unknown>).toMatchObject({
      event: 'default_project_ensure',
      spaceKind: 'enterprise',
      outcome: 'none',
      reason: 'observed',
      errorCode: 'EISDIR',
    })
    disableDiagLog()
  })

  it('aborts read-only for a restricted enterprise space — no create, no marker, retried next entry (correction to P1)', async () => {
    setProjectMembersActiveProductSpaceReaderForTests((id, productSpaceId) => {
      if (id !== ACCOUNT_ID || productSpaceId !== SPACE_ID) return null
      return ENTERPRISE_SPACE_READ_ONLY
    })
    let listCalls = 0
    let createCalls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => {
        listCalls += 1
        return EMPTY_PROJECTS_LIST
      },
      createProject: async () => {
        createCalls += 1
        return MUTATION_RESPONSE
      },
    })

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(result).toEqual({ outcome: 'aborted', reason: 'read-only' })
    // The list is still read (P2's order); only the create is refused.
    expect(listCalls).toBe(1)
    expect(createCalls).toBe(0)
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()

    // The same space becomes writable again: the next entry judges per the
    // original table and the member still gets their default project.
    setProjectMembersActiveProductSpaceReaderForTests((id, productSpaceId) => {
      if (id !== ACCOUNT_ID || productSpaceId !== SPACE_ID) return null
      return ENTERPRISE_SPACE
    })
    const retry = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(retry).toEqual({
      outcome: 'created',
      project: PROJECT_SUMMARY,
      targetProjectId: PROJECT_ID,
    })
    expect(createCalls).toBe(1)
    expect(getDefaultProjectEntry(CONTEXT_KEY)?.origin).toBe('created')
  })

  it('merges concurrent calls per contextKey — leader created, follower none/observed with the same target (P2)', async () => {
    let releaseList!: () => void
    const listGate = new Promise<void>(resolve => { releaseList = resolve })
    let createCalls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => {
        await listGate
        return EMPTY_PROJECTS_LIST
      },
      createProject: async () => {
        createCalls += 1
        return MUTATION_RESPONSE
      },
    })

    const leader = pmEnsureDefaultProject(ENSURE_INPUT)
    // The second call arrives while the leader is still inside the list read.
    const follower = pmEnsureDefaultProject(ENSURE_INPUT)
    releaseList()
    const [leaderResult, followerResult] = await Promise.all([leader, follower])

    expect(leaderResult).toEqual({
      outcome: 'created',
      project: PROJECT_SUMMARY,
      targetProjectId: PROJECT_ID,
    })
    expect(followerResult).toEqual({ outcome: 'none', reason: 'observed', targetProjectId: PROJECT_ID, origin: 'created' })
    // Exactly one create reached the admin; the marker records it once.
    expect(createCalls).toBe(1)
    expect(getDefaultProjectEntry(CONTEXT_KEY)?.defaultProjectId).toBe(PROJECT_ID)
  })

  it('does not merge a call whose claimed scope maps to a different contextKey', async () => {
    let releaseList!: () => void
    const listGate = new Promise<void>(resolve => { releaseList = resolve })
    let createCalls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => {
        await listGate
        return EMPTY_PROJECTS_LIST
      },
      createProject: async () => {
        createCalls += 1
        return MUTATION_RESPONSE
      },
    })

    const leader = pmEnsureDefaultProject(ENSURE_INPUT)
    // A second call claiming a different account derives a different
    // contextKey, so it must NOT await the leader's promise: it runs (and is
    // gate-rejected) on its own instead of inheriting the leader's outcome.
    const outsider = pmEnsureDefaultProject({
      scope: { ...ORG_SCOPE, accountId: ACCOUNT_ID_OTHER },
      name: '默认项目',
    })
    releaseList()
    const leaderResult = await leader
    try {
      await outsider
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_scope_changed')
    }
    expect(leaderResult).toEqual({
      outcome: 'created',
      project: PROJECT_SUMMARY,
      targetProjectId: PROJECT_ID,
    })
    expect(createCalls).toBe(1)
  })

  it('a follower inherits a non-created leader outcome VERBATIM (aborted is not remapped)', async () => {
    let releaseList!: () => void
    const listGate = new Promise<void>(resolve => { releaseList = resolve })
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => {
        await listGate
        throw new AdminError('admin down', 'prj_service_unavailable', { status: 503 })
      },
    })

    const leader = pmEnsureDefaultProject(ENSURE_INPUT)
    const follower = pmEnsureDefaultProject(ENSURE_INPUT)
    releaseList()
    const expected: PmEnsureDefaultProjectResult = {
      outcome: 'aborted',
      reason: 'list-failed',
      errorCode: 'prj_service_unavailable',
    }
    expect(await leader).toEqual(expected)
    expect(await follower).toEqual(expected)
  })

  it('a denied leader clears its in-flight claim — the follower rethrows and the next call leads fresh', async () => {
    let listCalls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => {
        listCalls += 1
        return EMPTY_PROJECTS_LIST
      },
      createProject: async () => MUTATION_RESPONSE,
    })

    const leader = pmEnsureDefaultProject(ENSURE_INPUT)
    const follower = pmEnsureDefaultProject(ENSURE_INPUT)
    const epoch = beginAccountTransition()
    try {
      // Both the leader and its joined follower see the SAME rejection — the
      // thrown coded error passes through the merge unchanged. allSettled
      // attaches both handlers in one tick (the twin rejections land
      // together, so sequential awaits leave one briefly unhandled).
      const [leaderSettled, followerSettled] = await Promise.allSettled([leader, follower])
      for (const settled of [leaderSettled, followerSettled]) {
        expect(settled.status).toBe('rejected')
        expect((settled as PromiseRejectedResult).reason).toMatchObject({ code: 'pm_scope_changed' })
      }
    } finally {
      settleAccountTransition(epoch, 'commit')
    }

    // The denied leader's finally cleared the claim: this call runs its OWN
    // flow (the only real list read) instead of inheriting the dead promise.
    const next = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(next).toEqual({
      outcome: 'created',
      project: PROJECT_SUMMARY,
      targetProjectId: PROJECT_ID,
    })
    expect(listCalls).toBe(1)
  })

  it('writes one default_project_ensure diag record per settled run (P7)', async () => {
    const diagDir = mkdtempSync(join(tmpdir(), 'polo-pm-ensure-diag-'))
    ensureDirs.push(diagDir)
    const diagPath = join(diagDir, 'logs', 'diag.log')
    const { unlinkSync } = await import('node:fs')
    enableDiagLog({ filePath: diagPath })

    // Aborted (create-failed): the diag event carries outcome + reason + codes.
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => EMPTY_PROJECTS_LIST,
      createProject: async () => {
        throw new AdminError('duplicate name', 'prj_validation_error', { status: 409 })
      },
    })
    await pmEnsureDefaultProject(ENSURE_INPUT)

    const abortedLines = readDiagTail().filter(line => line.includes('default_project_ensure'))
    expect(abortedLines).toHaveLength(1)
    const aborted = JSON.parse(abortedLines[0]!) as Record<string, unknown>
    expect(aborted).toMatchObject({
      event: 'default_project_ensure',
      spaceKind: 'enterprise',
      outcome: 'aborted',
      reason: 'create-failed',
      errorCode: 'prj_validation_error',
      status: 409,
    })
    expect(typeof aborted.durationMs).toBe('number')
    expect(JSON.stringify(aborted)).not.toContain('默认项目')
    disableDiagLog()

    // Created: outcome `created`, no reason field. A fresh file so the tail
    // holds exactly this run's record.
    unlinkSync(diagPath)
    enableDiagLog({ filePath: diagPath })
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => EMPTY_PROJECTS_LIST,
      createProject: async () => MUTATION_RESPONSE,
    })
    await pmEnsureDefaultProject(ENSURE_INPUT)
    const createdLines = readDiagTail().filter(line => line.includes('default_project_ensure'))
    expect(createdLines).toHaveLength(1)
    const created = JSON.parse(createdLines[0]!) as Record<string, unknown>
    expect(created).toMatchObject({ event: 'default_project_ensure', spaceKind: 'enterprise', outcome: 'created' })
    expect(created.reason).toBeUndefined()
    disableDiagLog()
  })
})

describe('pmEnsureDefaultProject — POO-240 personal branch (U4a: P2/P3/P4/P7)', () => {
  const CONTEXT_KEY = createProductSpaceContextKey(ACCOUNT_ID as never, PERSONAL_SPACE_ID as never)
  const ENSURE_INPUT = { scope: { accountId: ACCOUNT_ID, productSpaceId: PERSONAL_SPACE_ID }, name: '默认项目' }

  /** POL-309 A2 personal DTO: no organization fields, literal owner/1. */
  const PERSONAL_ROW = (id: string, createdAt: string): PersonalProjectSummary => ({
    id,
    name: '默认项目',
    createdByAccountId: ACCOUNT_ID,
    createdAt,
    updatedAt: createdAt,
    myRole: 'owner',
    memberCount: 1,
  })

  const PERSONAL_CREATED: PersonalProjectMutationResponse = {
    contractVersion: PROJECT_CONTRACT_VERSION_R2,
    project: PERSONAL_ROW(PROJECT_ID, '2026-12-04T00:00:00.000Z'),
  }

  const EMPTY_PERSONAL_LIST: ListPersonalProjectsResponse = {
    contractVersion: PROJECT_CONTRACT_VERSION_R2,
    productSpaceId: PERSONAL_SPACE_ID,
    projects: [],
  }

  // Same marker-store isolation as the enterprise ensure describe above.
  const ensureDirs: string[] = []
  let ensureOriginalConfigDir: string | undefined

  beforeEach(() => {
    commitPersonalFence()
    ensureOriginalConfigDir = process.env.POLO_AI_CONFIG_DIR
    ensureDirs.push(mkdtempSync(join(tmpdir(), 'polo-pm-ensure-personal-')))
    process.env.POLO_AI_CONFIG_DIR = ensureDirs[ensureDirs.length - 1]!
  })

  afterEach(() => {
    if (isDiagLogEnabled()) {
      expect(ensureDirs.some(dir => getDiagLogPath().startsWith(dir))).toBe(true)
      disableDiagLog()
    }
    if (ensureOriginalConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR
    else process.env.POLO_AI_CONFIG_DIR = ensureOriginalConfigDir
    for (const dir of ensureDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    resetProjectContextResolverForTests()
  })

  it('creates via the r2 personal methods and settles a created marker', async () => {
    const listCalls: Array<{ accountId: string; productSpaceId: string }> = []
    const createCalls: Array<{ accountId: string; productSpaceId: string; command: Record<string, unknown> }> = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async (accountId, productSpaceId) => {
        listCalls.push({ accountId, productSpaceId })
        return EMPTY_PERSONAL_LIST
      },
      createPersonalProject: async (accountId, productSpaceId, command) => {
        createCalls.push({ accountId, productSpaceId, command: { ...command } })
        return PERSONAL_CREATED
      },
    })
    // Seed the resolver's personal cache segment through the REAL resolver
    // (its own adapter seam) so the ensure's invalidation is observable —
    // same spying style as personal-scope.test.ts (POO-269 D4).
    setProjectContextResolverAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => EMPTY_PERSONAL_LIST,
    })
    setProjectContextResolverSpaceReaderForTests((id, spaceId) =>
      id === ACCOUNT_ID && spaceId === PERSONAL_SPACE_ID ? { kind: 'personal' } : null)
    await resolveProjectContext({ accountId: ACCOUNT_ID, productSpaceId: PERSONAL_SPACE_ID, projectId: PROJECT_ID })
    expect(__projectContextResolverStateForTests().cachedKeys()).toHaveLength(1)

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(result).toEqual({
      outcome: 'created',
      project: PERSONAL_CREATED.project,
      targetProjectId: PROJECT_ID,
    })
    expect(listCalls).toEqual([{ accountId: ACCOUNT_ID, productSpaceId: PERSONAL_SPACE_ID }])
    expect(createCalls).toEqual([{ accountId: ACCOUNT_ID, productSpaceId: PERSONAL_SPACE_ID, command: { name: '默认项目' } }])
    // P2: purpose/instructions are never carried.
    expect(JSON.stringify(createCalls[0])).not.toContain('purpose')
    expect(JSON.stringify(createCalls[0])).not.toContain('instructions')
    // P4: the created marker records the project this device created.
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toEqual({
      version: 1,
      origin: 'created',
      defaultProjectId: PROJECT_ID,
      settledAt: expect.any(Number),
    })
    // The created project must be visible to the migration precondition and
    // session-creation re-checks that read this cache: the personal segment
    // (which predates the creation) was dropped.
    expect(__projectContextResolverStateForTests().cachedKeys()).toHaveLength(0)
  })

  it('observes a non-empty list and records the earliest createdAt personal project (P4)', async () => {
    const earliest = PERSONAL_ROW('proj-personal-old', '2026-01-01T00:00:00.000Z')
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => ({
        contractVersion: PROJECT_CONTRACT_VERSION_R2,
        productSpaceId: PERSONAL_SPACE_ID,
        projects: [PERSONAL_ROW(PROJECT_ID, '2026-11-08T00:00:00.000Z'), earliest],
      }),
    })

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(result).toEqual({ outcome: 'none', reason: 'observed', targetProjectId: 'proj-personal-old', origin: 'observed' })
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toEqual({
      version: 1,
      origin: 'observed',
      defaultProjectId: 'proj-personal-old',
      settledAt: expect.any(Number),
    })
  })

  it('short-circuits on a settled marker — the list is never read, and origin is the MARKER\'s own (R4)', async () => {
    // A marker settled by a CREATE must read back origin 'created', not
    // "you already had projects".
    setDefaultProjectEntry(CONTEXT_KEY, {
      version: 1,
      settledAt: 5,
      origin: 'created',
      defaultProjectId: 'proj-created-earlier',
    })
    let listCalls = 0
    let createCalls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => {
        listCalls += 1
        return EMPTY_PERSONAL_LIST
      },
      createPersonalProject: async () => {
        createCalls += 1
        return PERSONAL_CREATED
      },
    })

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(result).toEqual({ outcome: 'none', reason: 'marked', targetProjectId: 'proj-created-earlier', origin: 'created' })
    expect(listCalls).toBe(0)
    expect(createCalls).toBe(0)
    // A `none/marked` run leaves the marker untouched.
    expect(getDefaultProjectEntry(CONTEXT_KEY)?.settledAt).toBe(5)
  })

  it('folds the two D8 unsupported shapes into aborted/unsupported — no create, no marker (P7)', async () => {
    const shapes = [
      { name: 'envelope-less 404', error: new AdminError('Not Found', 'NOT_FOUND', { status: 404 }) },
      { name: '2xx body that is not r2 (SERVER_ERROR, no status)', error: new AdminError('Admin response is invalid', 'SERVER_ERROR') },
    ] as const
    for (const shape of shapes) {
      let createCalls = 0
      setProjectMembersAdminForTests({
        ...unusedAdmin(),
        listPersonalProjects: async () => {
          throw shape.error
        },
        createPersonalProject: async () => {
          createCalls += 1
          return PERSONAL_CREATED
        },
      })

      const result = await pmEnsureDefaultProject(ENSURE_INPUT)
      expect(result).toEqual({ outcome: 'aborted', reason: 'unsupported' })
      expect(createCalls).toBe(0)
      expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()
    }
  })

  it('a real list failure answers list-failed with the mapped local code and no marker (P7)', async () => {
    const diagDir = mkdtempSync(join(tmpdir(), 'polo-pm-ensure-personal-listfail-'))
    ensureDirs.push(diagDir)
    enableDiagLog({ filePath: join(diagDir, 'logs', 'diag.log') })
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => {
        throw new AdminError('admin down', 'prj_service_unavailable', { status: 503 })
      },
    })

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(result).toEqual({
      outcome: 'aborted',
      reason: 'list-failed',
      errorCode: 'prj_service_unavailable',
    })
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()

    // U4a review gap (c): the settled diag record carries the failure STATUS.
    const lines = readDiagTail().filter(line => line.includes('default_project_ensure'))
    expect(lines).toHaveLength(1)
    const diag = JSON.parse(lines[0]!) as Record<string, unknown>
    expect(diag).toMatchObject({
      event: 'default_project_ensure',
      spaceKind: 'personal',
      outcome: 'aborted',
      reason: 'list-failed',
      errorCode: 'prj_service_unavailable',
      status: 503,
    })
    expect(typeof diag.durationMs).toBe('number')
    disableDiagLog()
  })

  it('a prj_name_conflict create re-reads the list ONCE — one project answers none/observed and the marker is written (P3)', async () => {
    let listCalls = 0
    let createCalls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => {
        listCalls += 1
        return listCalls === 1 ? EMPTY_PERSONAL_LIST : {
          contractVersion: PROJECT_CONTRACT_VERSION_R2,
          productSpaceId: PERSONAL_SPACE_ID,
          projects: [PERSONAL_ROW('proj-conflict-1', '2026-06-01T00:00:00.000Z')],
        }
      },
      createPersonalProject: async () => {
        createCalls += 1
        throw new AdminError('duplicate name', 'prj_name_conflict', { status: 409 })
      },
    })
    // Seed the resolver's personal cache segment through the REAL resolver
    // (its own adapter seam) so the ensure's invalidation is observable —
    // same spying style as personal-scope.test.ts (POO-269 D4).
    setProjectContextResolverAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => EMPTY_PERSONAL_LIST,
    })
    setProjectContextResolverSpaceReaderForTests((id, spaceId) =>
      id === ACCOUNT_ID && spaceId === PERSONAL_SPACE_ID ? { kind: 'personal' } : null)
    await resolveProjectContext({ accountId: ACCOUNT_ID, productSpaceId: PERSONAL_SPACE_ID, projectId: PROJECT_ID })
    expect(__projectContextResolverStateForTests().cachedKeys()).toHaveLength(1)

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(result).toEqual({ outcome: 'none', reason: 'observed', targetProjectId: 'proj-conflict-1', origin: 'observed' })
    expect(listCalls).toBe(2)
    expect(createCalls).toBe(1)
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toEqual({
      version: 1,
      origin: 'observed',
      defaultProjectId: 'proj-conflict-1',
      settledAt: expect.any(Number),
    })
    // The 409→observed settlement must also drop the personal segment: the
    // re-read may have observed a project created moments ago, and the cached
    // list predating it cannot answer `not_member` for up to 30s.
    expect(__projectContextResolverStateForTests().cachedKeys()).toHaveLength(0)
  })

  it('a prj_name_conflict with MULTIPLE projects on re-read answers the earliest createdAt (P3)', async () => {
    let listCalls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => {
        listCalls += 1
        return listCalls === 1 ? EMPTY_PERSONAL_LIST : {
          contractVersion: PROJECT_CONTRACT_VERSION_R2,
          productSpaceId: PERSONAL_SPACE_ID,
          projects: [
            PERSONAL_ROW('proj-conflict-b', '2026-06-02T00:00:00.000Z'),
            PERSONAL_ROW('proj-conflict-a', '2026-06-01T00:00:00.000Z'),
          ],
        }
      },
      createPersonalProject: async () => {
        throw new AdminError('duplicate name', 'prj_name_conflict', { status: 409 })
      },
    })

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(result).toEqual({ outcome: 'none', reason: 'observed', targetProjectId: 'proj-conflict-a', origin: 'observed' })
    expect(listCalls).toBe(2)
  })

  it('a prj_name_conflict with an EMPTY re-read answers create-failed — no marker (P3)', async () => {
    let listCalls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => {
        listCalls += 1
        return EMPTY_PERSONAL_LIST
      },
      createPersonalProject: async () => {
        throw new AdminError('duplicate name', 'prj_name_conflict', { status: 409 })
      },
    })

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(result).toEqual({ outcome: 'aborted', reason: 'create-failed', errorCode: 'prj_name_conflict' })
    expect(listCalls).toBe(2)
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()
  })

  // U4a review gap (c): the 409 re-read ITSELF failing settles the same
  // create-failed outcome as an empty re-read — the round never fabricates an
  // `observed` result from a read that never answered.
  it('a prj_name_conflict whose re-read THROWS answers create-failed — no marker (P3)', async () => {
    let listCalls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => {
        listCalls += 1
        if (listCalls === 1) return EMPTY_PERSONAL_LIST
        throw new AdminError('admin down', 'prj_service_unavailable', { status: 503 })
      },
      createPersonalProject: async () => {
        throw new AdminError('duplicate name', 'prj_name_conflict', { status: 409 })
      },
    })

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(result).toEqual({ outcome: 'aborted', reason: 'create-failed', errorCode: 'prj_name_conflict' })
    expect(listCalls).toBe(2)
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()
  })

  it('a non-conflict create failure answers create-failed after exactly one list read — no re-read (P3 enterprise discipline flipped)', async () => {
    let listCalls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => {
        listCalls += 1
        return EMPTY_PERSONAL_LIST
      },
      createPersonalProject: async () => {
        throw new AdminError('invalid input', 'prj_validation_error', { status: 400 })
      },
    })

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(result).toEqual({ outcome: 'aborted', reason: 'create-failed', errorCode: 'prj_validation_error' })
    expect(listCalls).toBe(1)
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()
  })

  it('keeps a mid-list scope race a THROWN pm_scope_changed on the personal branch too (same CAS discipline)', async () => {
    let releaseList!: () => void
    const listGate = new Promise<void>(resolve => { releaseList = resolve })
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => {
        await listGate
        return EMPTY_PERSONAL_LIST
      },
    })

    const pending = pmEnsureDefaultProject(ENSURE_INPUT)
    // Let the leader clear the scope gate and park INSIDE the list read.
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    const epoch = beginAccountTransition()
    releaseList()
    try {
      await pending
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_scope_changed')
    } finally {
      settleAccountTransition(epoch, 'commit')
    }
    // The race is a discarded response: no marker.
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()
  })

  // U4a review gap (c): the POST-COMMAND scope re-verifies are live on the
  // personal branch too — after the create and after the 409 re-read, a space
  // that switched away mid-flight discards the response with pm_scope_changed.

  it('keeps a POST-CREATE scope race a THROWN pm_scope_changed — never a created marker', async () => {
    let releaseCreate!: () => void
    const createGate = new Promise<void>(resolve => { releaseCreate = resolve })
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => EMPTY_PERSONAL_LIST,
      createPersonalProject: async () => {
        await createGate
        return PERSONAL_CREATED
      },
    })

    const pending = pmEnsureDefaultProject(ENSURE_INPUT)
    // Let the leader pass the gate and the list read, and park INSIDE the
    // create before the race lands (one macrotask drains the microtasks).
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    const epoch = beginAccountTransition()
    releaseCreate()
    try {
      await pending
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_scope_changed')
    } finally {
      settleAccountTransition(epoch, 'commit')
    }
    // The project may exist admin-side, but this response was discarded: the
    // marker was never settled for it.
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()
  })

  it('keeps a POST-409-RE-READ scope race a THROWN pm_scope_changed — never an observed marker', async () => {
    let releaseReread!: () => void
    const rereadGate = new Promise<void>(resolve => { releaseReread = resolve })
    let listCalls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => {
        listCalls += 1
        if (listCalls === 1) return EMPTY_PERSONAL_LIST
        await rereadGate
        return EMPTY_PERSONAL_LIST
      },
      createPersonalProject: async () => {
        throw new AdminError('duplicate name', 'prj_name_conflict', { status: 409 })
      },
    })

    const pending = pmEnsureDefaultProject(ENSURE_INPUT)
    // Park INSIDE the 409 re-read before the race lands.
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    const epoch = beginAccountTransition()
    releaseReread()
    try {
      await pending
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_scope_changed')
    } finally {
      settleAccountTransition(epoch, 'commit')
    }
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()
  })

  it('rejects a personal scope claimed against the committed ENTERPRISE space with pm_scope_changed (no backend call)', async () => {
    commitEnterpriseFence()
    let listCalls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => {
        listCalls += 1
        return EMPTY_PERSONAL_LIST
      },
    })

    // The mismatch the D7 gate refuses with pm_scope_changed: a personal
    // SHAPED input whose productSpaceId IS the committed (enterprise) space.
    try {
      await pmEnsureDefaultProject({
        scope: { accountId: ACCOUNT_ID, productSpaceId: SPACE_ID },
        name: '默认项目',
      })
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_scope_changed')
    }
    expect(listCalls).toBe(0)
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()
  })

  it('a failed marker write after create keeps the created result and records the real fs code (personal diag)', async () => {
    mkdirSync(join(process.env.POLO_AI_CONFIG_DIR!, 'preferences.json'))
    const diagDir = mkdtempSync(join(tmpdir(), 'polo-pm-ensure-personal-mkfail-'))
    ensureDirs.push(diagDir)
    enableDiagLog({ filePath: join(diagDir, 'logs', 'diag.log') })
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => EMPTY_PERSONAL_LIST,
      createPersonalProject: async () => PERSONAL_CREATED,
    })

    const result = await pmEnsureDefaultProject(ENSURE_INPUT)
    expect(result).toEqual({
      outcome: 'created',
      project: PERSONAL_CREATED.project,
      targetProjectId: PROJECT_ID,
    })
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()
    const lines = readDiagTail().filter(line => line.includes('default_project_ensure'))
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!) as Record<string, unknown>).toMatchObject({
      event: 'default_project_ensure',
      spaceKind: 'personal',
      outcome: 'created',
      errorCode: 'EISDIR',
    })
    disableDiagLog()
  })

  it('merges concurrent calls per contextKey — leader created, follower none/observed with the same target (P2)', async () => {
    let releaseList!: () => void
    const listGate = new Promise<void>(resolve => { releaseList = resolve })
    let createCalls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => {
        await listGate
        return EMPTY_PERSONAL_LIST
      },
      createPersonalProject: async () => {
        createCalls += 1
        return PERSONAL_CREATED
      },
    })

    const leader = pmEnsureDefaultProject(ENSURE_INPUT)
    const follower = pmEnsureDefaultProject(ENSURE_INPUT)
    releaseList()
    const [leaderResult, followerResult] = await Promise.all([leader, follower])

    expect(leaderResult).toEqual({
      outcome: 'created',
      project: PERSONAL_CREATED.project,
      targetProjectId: PROJECT_ID,
    })
    expect(followerResult).toEqual({ outcome: 'none', reason: 'observed', targetProjectId: PROJECT_ID, origin: 'created' })
    expect(createCalls).toBe(1)
    expect(getDefaultProjectEntry(CONTEXT_KEY)?.defaultProjectId).toBe(PROJECT_ID)
  })
})
