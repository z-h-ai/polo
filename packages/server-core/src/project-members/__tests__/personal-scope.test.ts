import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { AdminError } from '@polo-ai/shared/admin'
import {
  PmCreateProjectInputR2Schema,
  PmListProjectsInputR2Schema,
  PmUpdateProjectInputR2Schema,
  PROJECT_CONTRACT_VERSION_R2,
  type ListPersonalProjectsResponse,
  type PersonalProjectMutationResponse,
  type PersonalProjectSummary,
} from '@polo-ai/shared/protocol'
import {
  PM_PRODUCT_SPACE_CONTEXT_REQUIRED,
  pmAddProjectMembers,
  pmCreateProject,
  pmListOrganizationColleagues,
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
import { PM_PERSONAL_PROJECTS_UNSUPPORTED_CODE, type ProjectMembersAdmin } from '../admin-client'
import {
  __projectContextResolverStateForTests,
  resetProjectContextResolverForTests,
  resolveProjectContext,
  setProjectContextResolverAdminForTests,
  setProjectContextResolverSpaceReaderForTests,
} from '../project-context-resolver'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'

/**
 * POO-269 D7 — the pm gate's PERSONAL branch (the part of U7a the re-pin ①
 * unblocked into this unit).
 *
 * The three lifecycle commands open to the committed personal space through
 * the R2 union inputs: the personal branch re-proves the same trusted checks
 * and addresses the backend via the adapter's personal methods; the enterprise
 * branch keeps `requireOrganizationScope` verbatim. Behavioral pins:
 * - personal input + personal committed space → adapter personal methods;
 * - personal input + enterprise committed space → `pm_scope_changed` (stale
 *   renderer, no backend call);
 * - enterprise input + personal committed space → the tree's existing
 *   `pm_unavailable_in_personal` (the organization gate is unchanged);
 * - the five member/colleague commands stay locally refused in the personal
 *   space (`pm_unavailable_in_personal`, no backend call);
 * - the D8 unsupported classification (POO-269 U7b) folds ONLY the two real
 *   "backend does not serve personal projects" shapes — an envelope-less 404
 *   and a 2xx body that is not r2 — into `pm_personal_projects_unsupported`,
 *   in the personal branch only; an enveloped 404 (`prj_not_found`), 401, 5xx,
 *   `prj_name_conflict`, `prj_validation_error`, timeout and network failures
 *   keep the ordinary mapping;
 * - a successful personal PATCH drops the resolver's personal cache segment.
 */

const ACCOUNT_ID = 'account-1'
const PERSONAL_SPACE_ID = 'space-personal'
const SPACE_ID = 'space-1'
const ORG_ID = 'ent-1'
const PROJECT_ID = 'proj-personal-1'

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
  payer: { kind: 'account' },
} as unknown as TrustedProductSpaceSummary

/** The scope the renderer asserts for an enterprise call (frozen r1 shape). */
const ORG_SCOPE = {
  accountId: ACCOUNT_ID,
  productSpaceId: SPACE_ID,
  organizationEnterpriseId: ORG_ID,
}

/** The personal R2 scope: only the account and the committed personal space. */
const PERSONAL_SCOPE = {
  accountId: ACCOUNT_ID,
  productSpaceId: PERSONAL_SPACE_ID,
}

const CREATE_COMMAND = {
  name: '我的求职准备',
  instructions: '优先整理简历与面试记录',
}

const UPDATE_COMMAND = {
  name: '我的求职准备（2026）',
}

/** POL-309 A1 DTO: no organization fields, `myRole` literal owner. */
const PERSONAL_PROJECT_ROW: PersonalProjectSummary = {
  id: PROJECT_ID,
  name: '我的求职准备',
  createdByAccountId: ACCOUNT_ID,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  myRole: 'owner',
  memberCount: 1,
}

const PERSONAL_LIST_RESPONSE: ListPersonalProjectsResponse = {
  contractVersion: PROJECT_CONTRACT_VERSION_R2,
  productSpaceId: PERSONAL_SPACE_ID,
  projects: [PERSONAL_PROJECT_ROW],
}

const PERSONAL_MUTATION_RESPONSE: PersonalProjectMutationResponse = {
  contractVersion: PROJECT_CONTRACT_VERSION_R2,
  project: PERSONAL_PROJECT_ROW,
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
    listPersonalProjects: boom,
    createPersonalProject: boom,
    getPersonalProject: boom,
    updatePersonalProject: boom,
  }
}

/** Commits a personal-space fence. */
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

/** Commits the committed ENTERPRISE (organization) fence. */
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
  resetProjectContextResolverForTests()
  setRuntimeActiveProductSpace(null)
  setSyncTrustedProductSpaceAccountId(null)
  setTrustedProductSpaceAccountProvider(async () => null)
})

describe('pm lifecycle — personal R2 branch (POO-269 D7)', () => {
  it('lists the personal projects through the adapter with the TRUSTED account and committed space', async () => {
    commitPersonalFence()
    const calls: Array<{ accountId: string; productSpaceId: string }> = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async (accountId: string, productSpaceId: string) => {
        calls.push({ accountId, productSpaceId })
        return PERSONAL_LIST_RESPONSE
      },
    })

    const response = await pmListProjects(PERSONAL_SCOPE)
    // The r2 response rides through verbatim — the list is never swallowed.
    expect(response).toEqual(PERSONAL_LIST_RESPONSE)
    expect(calls).toEqual([{ accountId: ACCOUNT_ID, productSpaceId: PERSONAL_SPACE_ID }])
  })

  it('creates a personal project with the command verbatim', async () => {
    commitPersonalFence()
    const calls: Array<{ accountId: string; productSpaceId: string; command: unknown }> = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      createPersonalProject: async (accountId: string, productSpaceId: string, command) => {
        calls.push({ accountId, productSpaceId, command: { ...command } })
        return PERSONAL_MUTATION_RESPONSE
      },
    })

    const response = await pmCreateProject({ ...PERSONAL_SCOPE, command: CREATE_COMMAND })
    expect(response).toEqual(PERSONAL_MUTATION_RESPONSE)
    expect(calls).toEqual([{ accountId: ACCOUNT_ID, productSpaceId: PERSONAL_SPACE_ID, command: CREATE_COMMAND }])
    expect(JSON.stringify(calls[0])).not.toContain('organizationEnterpriseId')
  })

  it('patches a personal project and drops the personal resolver cache segment', async () => {
    commitPersonalFence()
    const calls: Array<{ accountId: string; productSpaceId: string; projectId: string; command: unknown }> = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      updatePersonalProject: async (accountId: string, productSpaceId: string, projectId: string, command) => {
        calls.push({ accountId, productSpaceId, projectId, command: { ...command } })
        return PERSONAL_MUTATION_RESPONSE
      },
    })
    // Seed the resolver's personal cache segment through the REAL resolver
    // (its own adapter seam) so the invalidation is observable.
    setProjectContextResolverAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => PERSONAL_LIST_RESPONSE,
    })
    setProjectContextResolverSpaceReaderForTests((id, spaceId) =>
      id === ACCOUNT_ID && spaceId === PERSONAL_SPACE_ID ? { kind: 'personal' } : null)
    const resolution = await resolveProjectContext({
      accountId: ACCOUNT_ID,
      productSpaceId: PERSONAL_SPACE_ID,
      projectId: PROJECT_ID,
    })
    expect(resolution.status).toBe('member')
    expect(__projectContextResolverStateForTests().cachedKeys()).toHaveLength(1)

    const response = await pmUpdateProject({
      ...PERSONAL_SCOPE,
      projectId: PROJECT_ID,
      command: UPDATE_COMMAND,
    })
    expect(response).toEqual(PERSONAL_MUTATION_RESPONSE)
    expect(calls).toEqual([{
      accountId: ACCOUNT_ID,
      productSpaceId: PERSONAL_SPACE_ID,
      projectId: PROJECT_ID,
      command: UPDATE_COMMAND,
    }])
    // The next SEND must re-prove against the fresh r2 read, not a stale row.
    expect(__projectContextResolverStateForTests().cachedKeys()).toHaveLength(0)
  })

  it('creates a personal project and drops the personal resolver cache segment (the cached list predates the creation)', async () => {
    commitPersonalFence()
    const calls: Array<{ accountId: string; productSpaceId: string; command: unknown }> = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      createPersonalProject: async (accountId: string, productSpaceId: string, command) => {
        calls.push({ accountId, productSpaceId, command: { ...command } })
        return PERSONAL_MUTATION_RESPONSE
      },
    })
    // The resolver cache warms on a STALE personal list — one that predates
    // the creation and would answer `not_member` for the new project.
    let resolverListCalls = 0
    setProjectContextResolverAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => {
        resolverListCalls += 1
        return PERSONAL_LIST_RESPONSE
      },
    })
    setProjectContextResolverSpaceReaderForTests((id, spaceId) =>
      id === ACCOUNT_ID && spaceId === PERSONAL_SPACE_ID ? { kind: 'personal' } : null)
    const resolution = await resolveProjectContext({
      accountId: ACCOUNT_ID,
      productSpaceId: PERSONAL_SPACE_ID,
      projectId: PROJECT_ID,
    })
    expect(resolution.status).toBe('member')
    expect(__projectContextResolverStateForTests().cachedKeys()).toHaveLength(1)

    const response = await pmCreateProject({ ...PERSONAL_SCOPE, command: CREATE_COMMAND })
    expect(response).toEqual(PERSONAL_MUTATION_RESPONSE)
    expect(calls).toEqual([{ accountId: ACCOUNT_ID, productSpaceId: PERSONAL_SPACE_ID, command: CREATE_COMMAND }])
    // The stale segment is gone: the next SEND re-fetches the roster instead
    // of refusing the brand-new project from a cached pre-creation list.
    expect(__projectContextResolverStateForTests().cachedKeys()).toHaveLength(0)
    await resolveProjectContext({
      accountId: ACCOUNT_ID,
      productSpaceId: PERSONAL_SPACE_ID,
      projectId: PROJECT_ID,
    })
    expect(resolverListCalls).toBe(2)
  })
})

describe('pm lifecycle — scope-kind mismatches fail closed', () => {
  it('refuses a personal input against the committed ENTERPRISE space with pm_scope_changed (no backend call)', async () => {
    setProjectMembersAdminForTests(unusedAdmin())
    try {
      await pmListProjects({ accountId: ACCOUNT_ID, productSpaceId: SPACE_ID })
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_scope_changed')
    }
  })

  it('keeps pm_unavailable_in_personal for an ENTERPRISE input against the committed personal space (organization gate unchanged)', async () => {
    commitPersonalFence()
    setProjectMembersAdminForTests(unusedAdmin())
    try {
      await pmListProjects({ ...ORG_SCOPE, productSpaceId: PERSONAL_SPACE_ID })
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_unavailable_in_personal')
    }
  })

  it('requires a committed space at all for the personal branch too', async () => {
    setRuntimeActiveProductSpace(null)
    setProjectMembersAdminForTests(unusedAdmin())
    try {
      await pmListProjects(PERSONAL_SCOPE)
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe(PM_PRODUCT_SPACE_CONTEXT_REQUIRED)
    }
  })

  it('refuses a renderer account that is not the trusted account in the personal branch', async () => {
    commitPersonalFence()
    setProjectMembersAdminForTests(unusedAdmin())
    try {
      await pmListProjects({ accountId: 'account-2', productSpaceId: PERSONAL_SPACE_ID })
      expect.unreachable()
    } catch (error) {
      expect(errCodeOf(error)).toBe('pm_scope_changed')
    }
  })

  it('review fix: a fence revoked while the backend call is in flight keeps pm_scope_changed (post-await CAS, not a generic outage)', async () => {
    commitPersonalFence()
    // The adapter resolves `entered` when the service reaches the backend call
    // and parks on `adminGate` — the command is then inside its try block.
    let enteredResolve!: () => void
    const entered = new Promise<void>(resolve => { enteredResolve = resolve })
    let gateResolve!: () => void
    const adminGate = new Promise<void>(resolve => { gateResolve = resolve })
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listPersonalProjects: async () => {
        enteredResolve()
        await adminGate
        return PERSONAL_LIST_RESPONSE
      },
    })

    const pending = pmListProjects(PERSONAL_SCOPE)
    await entered // the backend call is now in flight

    // The committed fence disappears while the backend call is on the wire.
    setRuntimeActiveProductSpace(null)
    gateResolve()

    // The post-await CAS must surface as pm_scope_changed — NOT remapped onto
    // pm_service_unavailable by the failure mapping.
    await expect(pending).rejects.toMatchObject({ code: 'pm_scope_changed' })
  })
})

describe('pm member/colleague commands stay enterprise-only (local refusal, no backend call)', () => {
  it('rejects all five commands with pm_unavailable_in_personal under the personal fence', async () => {
    commitPersonalFence()
    const admin = unusedAdmin()
    setProjectMembersAdminForTests(admin)

    const attempts: Array<() => Promise<unknown>> = [
      () => pmListProjectMembers({ ...ORG_SCOPE, productSpaceId: PERSONAL_SPACE_ID, projectId: PROJECT_ID }),
      () => pmAddProjectMembers({
        ...ORG_SCOPE,
        productSpaceId: PERSONAL_SPACE_ID,
        projectId: PROJECT_ID,
        command: { accountIds: ['user-1'], role: 'member' },
      }),
      () => pmUpdateProjectMember({
        ...ORG_SCOPE,
        productSpaceId: PERSONAL_SPACE_ID,
        projectId: PROJECT_ID,
        targetAccountId: 'user-1',
        role: 'member',
      }),
      () => pmRemoveProjectMember({
        ...ORG_SCOPE,
        productSpaceId: PERSONAL_SPACE_ID,
        projectId: PROJECT_ID,
        targetAccountId: 'user-1',
      }),
      () => pmListOrganizationColleagues({ ...ORG_SCOPE, productSpaceId: PERSONAL_SPACE_ID }),
    ]
    for (const attempt of attempts) {
      await expect(attempt()).rejects.toMatchObject({ code: 'pm_unavailable_in_personal' })
    }
  })
})

describe('pm lifecycle — D8 unsupported classification over REAL AdminError shapes (U7b flips the stub-era refusal test)', () => {
  /** A fake admin whose ONE method fails with the given error — the live
   * adapter (now wired to A2) is what produces these shapes in production;
   * see admin-client-personal.test.ts for the live-path proofs. */
  function failingAdmin(method: keyof ProjectMembersAdmin, error: unknown): ProjectMembersAdmin {
    return {
      ...unusedAdmin(),
      [method]: async () => {
        throw error
      },
    } as unknown as ProjectMembersAdmin
  }

  /** The classification matrix (POO-269 D8): the two unsupported shapes vs.
   * every failure that must keep its ordinary mapping. Each row is a REAL
   * AdminError as the A2 client raises it, not a stand-in coded error. */
  const SHAPES: Array<{ name: string; error: AdminError; expectedCode: string }> = [
    {
      name: 'an envelope-less 404 (an admin without the r2 routes)',
      error: new AdminError('Not Found', 'NOT_FOUND', { status: 404 }),
      expectedCode: PM_PERSONAL_PROJECTS_UNSUPPORTED_CODE,
    },
    {
      name: 'a 2xx body that is not r2 (readSuccessResponse raises SERVER_ERROR with NO status)',
      error: new AdminError('Admin response is invalid', 'SERVER_ERROR'),
      expectedCode: PM_PERSONAL_PROJECTS_UNSUPPORTED_CODE,
    },
    {
      name: 'a 404 WITH a project error envelope (prj_not_found)',
      error: new AdminError('Project not found', 'prj_not_found', { status: 404 }),
      expectedCode: 'prj_not_found',
    },
    {
      name: 'a 401',
      error: new AdminError('Unauthorized', 'UNAUTHORIZED', { status: 401 }),
      expectedCode: 'unauthorized',
    },
    {
      name: 'a genuine 5xx (SERVER_ERROR WITH a status)',
      error: new AdminError('Backend exploded', 'SERVER_ERROR', { status: 503 }),
      expectedCode: 'pm_service_unavailable',
    },
    {
      name: 'a prj_name_conflict (409)',
      error: new AdminError('Name conflict', 'prj_name_conflict', { status: 409 }),
      expectedCode: 'prj_name_conflict',
    },
    {
      name: 'a prj_validation_error',
      error: new AdminError('Invalid input', 'prj_validation_error', { status: 400 }),
      expectedCode: 'prj_validation_error',
    },
    {
      name: 'a 404 WITH a myapps_* envelope (myapps_not_found passes through verbatim, U7b review)',
      error: new AdminError('My-app not found', 'myapps_not_found', { status: 404 }),
      expectedCode: 'myapps_not_found',
    },
    {
      name: 'a 404 with a client-enterprise not_found code (the OTHER 404 vocabulary — still the unsupported shape, U7b review)',
      error: new AdminError('Not found', 'not_found', { status: 404 }),
      expectedCode: PM_PERSONAL_PROJECTS_UNSUPPORTED_CODE,
    },
    {
      // POO-383 review F4: a transport loss is NOT a server outage —
      // 断网 says pm_network_unreachable (PFR-49, the pc side's split).
      name: 'a timeout',
      error: new AdminError('Admin request timed out', 'TIMEOUT'),
      expectedCode: 'pm_network_unreachable',
    },
    {
      name: 'a network failure',
      error: new AdminError('Failed to reach admin server', 'NETWORK_ERROR'),
      expectedCode: 'pm_network_unreachable',
    },
  ]

  for (const shape of SHAPES) {
    it(`${shape.name} → ${shape.expectedCode} (never folded into a generic outage or an empty list)`, async () => {
      commitPersonalFence()
      setProjectMembersAdminForTests(failingAdmin('listPersonalProjects', shape.error))
      await expect(pmListProjects(PERSONAL_SCOPE)).rejects.toMatchObject({ code: shape.expectedCode })

      setProjectMembersAdminForTests(failingAdmin('createPersonalProject', shape.error))
      await expect(pmCreateProject({ ...PERSONAL_SCOPE, command: CREATE_COMMAND }))
        .rejects.toMatchObject({ code: shape.expectedCode })

      setProjectMembersAdminForTests(failingAdmin('updatePersonalProject', shape.error))
      await expect(pmUpdateProject({ ...PERSONAL_SCOPE, projectId: PROJECT_ID, command: UPDATE_COMMAND }))
        .rejects.toMatchObject({ code: shape.expectedCode })
    })
  }

  it('classification happens ONLY in the personal branch: the enterprise branch keeps the ordinary mapping for the same shapes (U7b review: the status-less SERVER_ERROR too)', async () => {
    commitEnterpriseFence()
    const envelopeless404 = new AdminError('Not Found', 'NOT_FOUND', { status: 404 })
    setProjectMembersAdminForTests(failingAdmin('listProjects', envelopeless404))

    await expect(pmListProjects(ORG_SCOPE)).rejects.toMatchObject({ code: 'not_found' })

    // The 2xx-non-r2 shape (SERVER_ERROR with NO status) is a personal-side
    // unsupported shape ONLY: on the enterprise branch it is an ordinary
    // outage, mapped to pm_service_unavailable.
    const statuslessServerError = new AdminError('Admin response is invalid', 'SERVER_ERROR')
    setProjectMembersAdminForTests(failingAdmin('listProjects', statuslessServerError))

    await expect(pmListProjects(ORG_SCOPE)).rejects.toMatchObject({ code: 'pm_service_unavailable' })
  })
})

describe('R2 union input schemas (A1) — discrimination and frozen-shape guards', () => {
  it('parses the personal scope WITHOUT an organizationEnterpriseId own property', () => {
    const parsed = PmListProjectsInputR2Schema.safeParse(PERSONAL_SCOPE)
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect('organizationEnterpriseId' in parsed.data).toBe(false)
    }
  })

  it('parses the personal create/update unions with the command and projectId', () => {
    const created = PmCreateProjectInputR2Schema.safeParse({ ...PERSONAL_SCOPE, command: CREATE_COMMAND })
    expect(created.success).toBe(true)
    if (created.success) expect('organizationEnterpriseId' in created.data).toBe(false)

    const updated = PmUpdateProjectInputR2Schema.safeParse({
      ...PERSONAL_SCOPE,
      projectId: PROJECT_ID,
      command: UPDATE_COMMAND,
    })
    expect(updated.success).toBe(true)
    if (updated.success) expect('organizationEnterpriseId' in updated.data).toBe(false)
  })

  it('rejects a personal input carrying an organizationEnterpriseId key set to undefined', () => {
    const parsed = PmCreateProjectInputR2Schema.safeParse({
      ...PERSONAL_SCOPE,
      command: CREATE_COMMAND,
      organizationEnterpriseId: undefined,
    })
    expect(parsed.success).toBe(false)
  })

  it('still parses the frozen enterprise shapes into the enterprise branch', () => {
    const listed = PmListProjectsInputR2Schema.safeParse(ORG_SCOPE)
    expect(listed.success).toBe(true)
    if (listed.success) expect('organizationEnterpriseId' in listed.data).toBe(true)

    const updated = PmUpdateProjectInputR2Schema.safeParse({
      ...ORG_SCOPE,
      projectId: PROJECT_ID,
      command: UPDATE_COMMAND,
    })
    expect(updated.success).toBe(true)
  })
})
