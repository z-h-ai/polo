import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  invalidatePersonalProjectContextCache,
  invalidateProjectContextCache,
  __projectContextResolverStateForTests,
  resetProjectContextResolverForTests,
  resolveProjectContext,
  setProjectContextResolverAdminForTests,
  setProjectContextResolverClockForTests,
  setProjectContextResolverSpaceReaderForTests,
  type ProjectMembersAdmin,
  type ProjectContextResolution,
} from './project-context-resolver'
import {
  PROJECT_CONTRACT_VERSION_R2,
  type ListPersonalProjectsResponse,
  type PersonalProjectSummary,
  type ProjectSummary,
} from '@polo-ai/shared/protocol'
import { CodedError } from '@polo-ai/shared/protocol'
import { getProjectMembersAdmin } from './admin-client'
import {
  resetProductSpaceExecutionRegistryForTests,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../handlers/rpc/trusted-product-space-account'

// POO-205 C7a (P3-1): the server-side project-context resolver. member /
// not_member / unavailable fail-closed tri-state, a per-(account, org)
// TTL cache shared across concurrent callers, admin reachability failures
// (network error, 5xx, timeout) collapsed into `unavailable`, cache
// invalidation after every successful pm write, and a per-account cache
// key so a switched account never reads another account's roster.
// POO-269 D4 (skeleton): the personal committed space re-proves through its
// OWN branch — `listPersonalProjects` on the adapter, cache segment
// `personal:{productSpaceId}` — instead of collapsing into `unavailable`.

const accountA = 'acc-resolver-a'
const accountB = 'acc-resolver-b'
const enterpriseSpaceId = 'space-ent-resolver'
const enterpriseId = 'ent-resolver-1'
const personalSpaceId = 'space-personal-resolver'

function project(id: string, overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id,
    organizationEnterpriseId: enterpriseId,
    organizationProductSpaceId: enterpriseSpaceId,
    name: `Project ${id}`,
    createdByAccountId: 'owner-1',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    myRole: 'member',
    memberCount: 2,
    ...overrides,
  } as ProjectSummary
}

/** POL-309 A1 DTO shape: no organization fields, `myRole` is always owner. */
function personalProject(id: string, overrides: Partial<PersonalProjectSummary> = {}): PersonalProjectSummary {
  return {
    id,
    name: `Personal ${id}`,
    createdByAccountId: accountA,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    myRole: 'owner',
    memberCount: 1,
    ...overrides,
  }
}

function personalListResponse(projects: PersonalProjectSummary[]): ListPersonalProjectsResponse {
  return {
    contractVersion: PROJECT_CONTRACT_VERSION_R2,
    productSpaceId: personalSpaceId,
    projects,
  }
}

function adminMock(
  projects: ProjectSummary[] | Error,
  calls?: { count: number },
): ProjectMembersAdmin {
  return {
    listProjects: async () => {
      if (calls) calls.count++
      if (projects instanceof Error) throw projects
      return {
        contractVersion: 'poo205-contract-r1' as never,
        organizationEnterpriseId: enterpriseId,
        projects,
      }
    },
  } as unknown as ProjectMembersAdmin
}

const isMember = (r: ProjectContextResolution): r is { status: 'member'; context: { name: string; purpose?: string; instructions?: string } } =>
  r.status === 'member'

describe('project-context-resolver (POO-205 C7a)', () => {
  let now: number

  const seedEnterpriseScope = (accountId = accountA) => {
    resetProductSpaceExecutionRegistryForTests()
    setRuntimeActiveProductSpaceAccount(accountId)
    setRuntimeActiveProductSpace(enterpriseSpaceId, 'enterprise')
    setSyncTrustedProductSpaceAccountId(accountId)
    setTrustedProductSpaceAccountProvider(async () => accountId)
    setProjectContextResolverSpaceReaderForTests(
      (id, spaceId) => id === accountId && spaceId === enterpriseSpaceId
        ? { kind: 'enterprise', enterpriseId }
        : null,
    )
  }

  const seedPersonalScope = (accountId = accountA) => {
    resetProductSpaceExecutionRegistryForTests()
    setRuntimeActiveProductSpaceAccount(accountId)
    setRuntimeActiveProductSpace(personalSpaceId, 'personal')
    setSyncTrustedProductSpaceAccountId(accountId)
    setTrustedProductSpaceAccountProvider(async () => accountId)
    setProjectContextResolverSpaceReaderForTests(
      (id, spaceId) => id === accountId && spaceId === personalSpaceId
        ? { kind: 'personal' }
        : null,
    )
  }

  beforeEach(() => {
    now = 1_000_000
    resetProjectContextResolverForTests()
    setProjectContextResolverClockForTests(() => now)
    seedEnterpriseScope()
  })

  afterEach(() => {
    resetProjectContextResolverForTests()
    setSyncTrustedProductSpaceAccountId(null)
    setRuntimeActiveProductSpace(null)
    resetProductSpaceExecutionRegistryForTests()
  })

  it('member → the admin-proven snapshot (name/purpose/instructions), not the renderer-supplied one', async () => {
    setProjectContextResolverAdminForTests(adminMock([
      project('proj-1', { name: 'Acme Reorg', purpose: 'Plan the reorg', instructions: 'Always answer in Chinese.' }),
    ]))
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: enterpriseSpaceId, projectId: 'proj-1' })
    expect(isMember(r)).toBe(true)
    if (isMember(r)) {
      expect(r.context).toEqual({
        name: 'Acme Reorg',
        purpose: 'Plan the reorg',
        instructions: 'Always answer in Chinese.',
      })
    }
  })

  it('not_member → admin answered but the project is not in the roster', async () => {
    setProjectContextResolverAdminForTests(adminMock([project('proj-1')]))
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: enterpriseSpaceId, projectId: 'proj-removed' })
    expect(r.status).toBe('not_member')
  })

  it('unavailable — the runtime fence is revoked (no committed scope)', async () => {
    setRuntimeActiveProductSpace(null)
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: enterpriseSpaceId, projectId: 'proj-1' })
    expect(r.status).toBe('unavailable')
  })

  it('unavailable — the caller is not the trusted account (switched account)', async () => {
    setProjectContextResolverAdminForTests(adminMock([project('proj-1')]))
    const r = await resolveProjectContext({ accountId: accountB, productSpaceId: enterpriseSpaceId, projectId: 'proj-1' })
    expect(r.status).toBe('unavailable')
    // And nothing was cached under the foreign account.
    expect(__projectContextResolverStateForTests().cachedKeys()).toEqual([])
  })

  it('unavailable — the committed space is neither enterprise nor personal', async () => {
    setProjectContextResolverSpaceReaderForTests(() => ({ kind: 'something-else' }))
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: enterpriseSpaceId, projectId: 'proj-1' })
    expect(r.status).toBe('unavailable')
  })

  // -------------------------------------------------------------------------
  // POO-269 D4 skeleton: the personal committed space re-proves through its
  // own branch (the old negative control "personal never consults the
  // resolver" is flipped — a personal project session must re-prove).
  // -------------------------------------------------------------------------

  it('personal committed space → member via listPersonalProjects (D4 flip)', async () => {
    seedPersonalScope()
    const calls = { count: 0 }
    setProjectContextResolverAdminForTests({
      listPersonalProjects: async (accountId: string, productSpaceId: string) => {
        calls.count++
        expect(accountId).toBe(accountA)
        expect(productSpaceId).toBe(personalSpaceId)
        return personalListResponse([
          personalProject('pproj-1', { name: 'My Own Project', purpose: 'mine', instructions: 'Do it well.' }),
        ])
      },
    } as unknown as ProjectMembersAdmin)
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: personalSpaceId, projectId: 'pproj-1' })
    expect(calls.count).toBe(1)
    expect(isMember(r)).toBe(true)
    if (isMember(r)) {
      expect(r.context).toEqual({
        name: 'My Own Project',
        purpose: 'mine',
        instructions: 'Do it well.',
      })
    }
    // The personal cache segment is `personal:{productSpaceId}`.
    expect(__projectContextResolverStateForTests().cachedKeys())
      .toEqual([`${accountA}\u0000personal:${personalSpaceId}`])
  })

  it('personal branch → not_member when the project is not in the personal list', async () => {
    seedPersonalScope()
    setProjectContextResolverAdminForTests({
      listPersonalProjects: async () => personalListResponse([personalProject('pproj-1')]),
    } as unknown as ProjectMembersAdmin)
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: personalSpaceId, projectId: 'pproj-gone' })
    expect(r.status).toBe('not_member')
  })

  it('personal branch → unavailable when the adapter refuses (the pre-A2 unsupported stub)', async () => {
    seedPersonalScope()
    setProjectContextResolverAdminForTests({
      listPersonalProjects: async () => {
        throw new CodedError('pm_personal_projects_unsupported', 'unsupported until A2')
      },
    } as unknown as ProjectMembersAdmin)
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: personalSpaceId, projectId: 'pproj-1' })
    expect(r.status).toBe('unavailable')
    // A refused probe leaves nothing cached.
    expect(__projectContextResolverStateForTests().cachedKeys()).toEqual([])
  })

  it('personal branch → the REAL live adapter stubs reject async with the coded refusal and the resolver degrades to unavailable', async () => {
    seedPersonalScope()
    // NO test admin injected: the resolver falls through to the live adapter
    // (getProjectMembersAdmin), whose personal methods are the pre-A2 stubs.
    setProjectContextResolverAdminForTests(null)
    const live = getProjectMembersAdmin()
    // The stub is ASYNC — a rejected promise (the shape a real admin request
    // failure takes), never a synchronous throw that could bypass a .then
    // chain.
    const rejection = await live.listPersonalProjects(accountA, personalSpaceId).then(
      () => 'RESOLVED' as const,
      (error: unknown) => error,
    )
    expect(rejection).not.toBe('RESOLVED')
    expect((rejection as { code?: string }).code).toBe('pm_personal_projects_unsupported')
    // The resolver collapses the coded refusal into `unavailable` (creation
    // refuses, send degrades to the persisted snapshot), with nothing cached.
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: personalSpaceId, projectId: 'pproj-1' })
    expect(r.status).toBe('unavailable')
    expect(__projectContextResolverStateForTests().cachedKeys()).toEqual([])
  })

  it('the personal cache segment invalidates independently of enterprise keys', async () => {
    seedPersonalScope()
    const calls = { count: 0 }
    setProjectContextResolverAdminForTests({
      listPersonalProjects: async () => {
        calls.count++
        return personalListResponse([personalProject('pproj-1', { instructions: 'v1' })])
      },
    } as unknown as ProjectMembersAdmin)
    const personalInput = { accountId: accountA, productSpaceId: personalSpaceId, projectId: 'pproj-1' }
    await resolveProjectContext(personalInput)
    expect(calls.count).toBe(1)
    // An enterprise invalidation must NOT drop the personal segment...
    invalidateProjectContextCache(enterpriseId)
    await resolveProjectContext(personalInput)
    expect(calls.count).toBe(1)
    // ...and the personal invalidation does.
    invalidatePersonalProjectContextCache(personalSpaceId)
    const r = await resolveProjectContext(personalInput)
    expect(calls.count).toBe(2)
    if (isMember(r)) expect(r.context.instructions).toBe('v1')
    // An unknown personal space id invalidates nothing of this one.
    invalidatePersonalProjectContextCache('space-personal-other')
    await resolveProjectContext(personalInput)
    expect(calls.count).toBe(2)
  })

  it('unavailable — admin unreachable (network error / 5xx mapped by the admin client)', async () => {
    setProjectContextResolverAdminForTests(adminMock(new Error('connect ECONNREFUSED')))
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: enterpriseSpaceId, projectId: 'proj-1' })
    expect(r.status).toBe('unavailable')
    expect(__projectContextResolverStateForTests().cachedKeys()).toEqual([])
  })

  it('unavailable — the single fetch exceeds the 3s deadline', async () => {
    setProjectContextResolverClockForTests(() => Date.now())
    setProjectContextResolverAdminForTests({
      listProjects: () => new Promise(() => { /* never settles */ }),
    } as unknown as ProjectMembersAdmin)
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: enterpriseSpaceId, projectId: 'proj-1' })
    expect(r.status).toBe('unavailable')
    expect(__projectContextResolverStateForTests().inflightCount()).toBe(0)
  })

  it('TTL: a burst inside the window hits the cache once; past the window it refetches', async () => {
    const calls = { count: 0 }
    setProjectContextResolverAdminForTests(adminMock([project('proj-1')], calls))
    const input = { accountId: accountA, productSpaceId: enterpriseSpaceId, projectId: 'proj-1' }
    await resolveProjectContext(input)
    await resolveProjectContext(input)
    await resolveProjectContext(input)
    expect(calls.count).toBe(1)
    now += 30_000 // exactly at TTL → stale
    const r = await resolveProjectContext(input)
    expect(calls.count).toBe(2)
    expect(isMember(r)).toBe(true)
  })

  it('concurrent callers for one key share a single in-flight fetch', async () => {
    const calls = { count: 0 }
    setProjectContextResolverAdminForTests({
      listProjects: async () => {
        calls.count++
        await new Promise(resolve => setTimeout(resolve, 20))
        return { contractVersion: 'poo205-contract-r1' as never, organizationEnterpriseId: enterpriseId, projects: [project('proj-1')] }
      },
    } as unknown as ProjectMembersAdmin)
    const input = { accountId: accountA, productSpaceId: enterpriseSpaceId, projectId: 'proj-1' }
    const [a, b] = await Promise.all([resolveProjectContext(input), resolveProjectContext(input)])
    expect(calls.count).toBe(1)
    expect(isMember(a)).toBe(true)
    expect(isMember(b)).toBe(true)
    expect(__projectContextResolverStateForTests().inflightCount()).toBe(0)
  })

  it('invalidateProjectContextCache drops the organization so the next resolve refetches', async () => {
    const calls = { count: 0 }
    setProjectContextResolverAdminForTests(adminMock([project('proj-1', { instructions: 'v1' })], calls))
    const input = { accountId: accountA, productSpaceId: enterpriseSpaceId, projectId: 'proj-1' }
    await resolveProjectContext(input)
    expect(calls.count).toBe(1)
    invalidateProjectContextCache(enterpriseId)
    const r = await resolveProjectContext(input)
    expect(calls.count).toBe(2)
    if (isMember(r)) expect(r.context.instructions).toBe('v1')
    // An unknown organization id invalidates nothing of this one.
    invalidateProjectContextCache('ent-other')
    await resolveProjectContext(input)
    expect(calls.count).toBe(2)
  })

  it('switching accounts never reads the other account’s cached roster', async () => {
    setProjectContextResolverAdminForTests(adminMock([project('proj-1')]))
    const inputA = { accountId: accountA, productSpaceId: enterpriseSpaceId, projectId: 'proj-1' }
    await resolveProjectContext(inputA)
    const keyOf = (accountId: string) => `${accountId}\u0000${enterpriseId}`
    expect(__projectContextResolverStateForTests().cachedKeys()).toEqual([keyOf(accountA)])
    // The trusted account flips to B — B's own scope resolves its own key.
    seedEnterpriseScope(accountB)
    setProjectContextResolverAdminForTests(adminMock([]))
    const r = await resolveProjectContext({ accountId: accountB, productSpaceId: enterpriseSpaceId, projectId: 'proj-1' })
    // B is NOT a member (admin says so for B's roster), even though A's cache holds proj-1.
    expect(r.status).toBe('not_member')
    expect(__projectContextResolverStateForTests().cachedKeys().sort()).toEqual(
      [keyOf(accountA), keyOf(accountB)].sort(),
    )
  })
})
