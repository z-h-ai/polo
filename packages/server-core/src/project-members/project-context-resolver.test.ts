import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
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
  PROJECT_CONTRACT_VERSION_R4,
  type ListPersonalProjectsResponse,
  type PersonalProjectSummary,
  type ProjectSummary,
} from '@polo-ai/shared/protocol'
import { AdminError } from '@polo-ai/shared/admin'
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
import * as sharedConfigActual from '@polo-ai/shared/config'

// POO-205 C7a (P3-1): the server-side project-context resolver. member /
// not_member / unavailable fail-closed tri-state, a per-(account, org)
// TTL cache shared across concurrent callers, admin reachability failures
// (network error, 5xx, timeout) collapsed into `unavailable`, cache
// invalidation after every successful pm write, and a per-account cache
// key so a switched account never reads another account's roster.
// POO-269 D4 (skeleton): the personal committed space re-proves through its
// OWN branch — `listPersonalProjects` on the adapter, cache segment
// `personal:{productSpaceId}` — instead of collapsing into `unavailable`.

// POO-269 U7b: the live adapter now performs REAL requests, so the one test
// that falls through to it (no test admin injected) pins the network edge on
// a mocked config/credentials/fetch — the same pattern as the pc
// admin-client tests. Every other test keeps its injected adapter and never
// touches the network.
const ORIGINAL_FETCH = globalThis.fetch

mock.module('@polo-ai/shared/config', () => ({
  ...sharedConfigActual,
  getAdminUrl: () => 'https://admin.test',
}))

mock.module('@polo-ai/shared/credentials', () => ({
  getCredentialManager: () => ({
    getAdminTokens: async () => ({
      accessToken: 'resolver-access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3_600_000,
      // Literal, not `accountA`: the mock factory must not depend on later
      // module-level consts.
      userId: 'acc-resolver-a',
      username: 'someone',
    }),
  }),
}))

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
  calls?: { count: number; archivedCount?: number },
  archived?: ProjectSummary[] | Error,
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
    // POO-537 追修 (E2E Bug1): the resolver merges the archived partition into
    // the same cached read; the default-only mocks above keep working through
    // the adapter's structural-subset detection (no archived method → no
    // archived partition), while tests below pass `archived` to model an
    // r4 backend that serves the slice.
    listArchivedProjects: async () => {
      if (calls) calls.archivedCount = (calls.archivedCount ?? 0) + 1
      if (archived instanceof Error) throw archived
      return {
        contractVersion: 'poo205-contract-r4' as never,
        organizationEnterpriseId: enterpriseId,
        projects: archived ?? [],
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
    globalThis.fetch = ORIGINAL_FETCH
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

  it('personal branch → unavailable when the backend predates the r2 routes (envelope-less 404 AdminError, the D8 unsupported shape; U7b flipped this from the stub refusal)', async () => {
    seedPersonalScope()
    setProjectContextResolverAdminForTests({
      listPersonalProjects: async () => {
        throw new AdminError('Not Found', 'NOT_FOUND', { status: 404 })
      },
    } as unknown as ProjectMembersAdmin)
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: personalSpaceId, projectId: 'pproj-1' })
    expect(r.status).toBe('unavailable')
    // A refused probe leaves nothing cached.
    expect(__projectContextResolverStateForTests().cachedKeys()).toEqual([])
  })

  it('personal branch → the resolver rides the REAL live adapter (the r2 list read is really attempted — 2 fetches observed) and an envelope-less 404 degrades to unavailable (U7b)', async () => {
    seedPersonalScope()
    // NO test admin injected: the resolver falls through to the live adapter
    // (getProjectMembersAdmin), which now performs a real request (U7b) —
    // pinned on a mocked fetch answering the OLD-admin shape, an envelope-less
    // 404.
    setProjectContextResolverAdminForTests(null)
    let fetchCalls = 0
    globalThis.fetch = (async (_input: string | URL | Request, _init?: RequestInit) => {
      fetchCalls += 1
      return new Response(JSON.stringify({ message: 'Not Found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch
    const live = getProjectMembersAdmin()
    // The real adapter rejects ASYNC with the REAL AdminError shape the pm
    // service classifies as unsupported — never a success, never an empty
    // list.
    const rejection = await live.listPersonalProjects(accountA, personalSpaceId).then(
      () => 'RESOLVED' as const,
      (error: unknown) => error,
    )
    expect(rejection).not.toBe('RESOLVED')
    expect(rejection).toBeInstanceOf(AdminError)
    expect((rejection as AdminError).errorCode).toBe('NOT_FOUND')
    expect((rejection as AdminError).status).toBe(404)
    expect(fetchCalls).toBe(1)
    // The resolver collapses the unsupported-shaped failure into `unavailable`
    // (creation refuses, send degrades to the persisted snapshot), with
    // nothing cached — the degraded send re-proves on the next turn.
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: personalSpaceId, projectId: 'pproj-1' })
    expect(r.status).toBe('unavailable')
    expect(__projectContextResolverStateForTests().cachedKeys()).toEqual([])
    expect(fetchCalls).toBe(2)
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

  // -------------------------------------------------------------------------
  // POO-537 追修 (E2E Bug1): the r4 default list EXCLUDES archived rows, so
  // the pre-write membership re-proof refused every write to an ARCHIVED
  // project with `prj_not_found`（「你已不在这个项目中…」）. The read is now
  // 「默认列表 ∪ 已归档列表」(the automations scheduler's merge, brought to the
  // session path): archived rows prove membership and carry the authoritative
  // snapshot exactly like default rows — archivedAt 不改变可写性.
  // -------------------------------------------------------------------------

  it('archived project → member: the archived partition proves membership (E2E Bug1 ①)', async () => {
    const calls = { count: 0, archivedCount: 0 }
    const archivedRow = { ...project('proj-arch', { name: '归档后的项目', purpose: 'still writable', instructions: 'keep going' }), archivedAt: '2026-12-24T00:00:00.000Z' }
    setProjectContextResolverAdminForTests(adminMock([project('proj-1')], calls, [archivedRow as ProjectSummary]))
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: enterpriseSpaceId, projectId: 'proj-arch' })
    // Both partitions were consulted (the default list alone misses the row).
    expect(calls.count).toBe(1)
    expect(calls.archivedCount).toBe(1)
    expect(isMember(r)).toBe(true)
    if (isMember(r)) {
      expect(r.context).toEqual({
        name: '归档后的项目',
        purpose: 'still writable',
        instructions: 'keep going',
      })
    }
  })

  it('personal archived project → member via listArchivedPersonalProjects (E2E Bug1 ①, personal branch)', async () => {
    seedPersonalScope()
    const archivedRow = { ...personalProject('pproj-arch', { name: 'My Archived Own' }), archivedAt: '2026-12-24T00:00:00.000Z' }
    setProjectContextResolverAdminForTests({
      listPersonalProjects: async () => personalListResponse([personalProject('pproj-1')]),
      listArchivedPersonalProjects: async (accountId: string, productSpaceId: string) => {
        expect(accountId).toBe(accountA)
        expect(productSpaceId).toBe(personalSpaceId)
        return {
          contractVersion: PROJECT_CONTRACT_VERSION_R4,
          productSpaceId: personalSpaceId,
          projects: [archivedRow],
        } as never
      },
    } as unknown as ProjectMembersAdmin)
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: personalSpaceId, projectId: 'pproj-arch' })
    expect(isMember(r)).toBe(true)
    if (isMember(r)) expect(r.context.name).toBe('My Archived Own')
  })

  it('unarchived project → resolution unchanged; the merged read never turns a default hit into not_member (E2E Bug1 ②)', async () => {
    const calls = { count: 0, archivedCount: 0 }
    setProjectContextResolverAdminForTests(adminMock([project('proj-1', { instructions: 'v1' })], calls, []))
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: enterpriseSpaceId, projectId: 'proj-1' })
    expect(isMember(r)).toBe(true)
    if (isMember(r)) expect(r.context.instructions).toBe('v1')
  })

  it('non-member → still refused with not_member when BOTH partitions miss (E2E Bug1 ③; 404/403 semantics unchanged)', async () => {
    const calls = { count: 0, archivedCount: 0 }
    setProjectContextResolverAdminForTests(adminMock([project('proj-1')], calls, [project('proj-arch') as ProjectSummary]))
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: enterpriseSpaceId, projectId: 'proj-removed' })
    expect(r.status).toBe('not_member')
    expect(calls.count).toBe(1)
    expect(calls.archivedCount).toBe(1)
    // The merge rides ONE cache entry: the successful read is cached under
    // the old discipline (the refusal verdict is the row MISS, not a fetch
    // failure) — the pm-write invalidation is what refreshes it.
    expect(__projectContextResolverStateForTests().cachedKeys())
      .toEqual([`${accountA}\u0000${enterpriseId}`])
  })

  it('the archived partition is best-effort: its failure contributes nothing (legacy backend without the slice still resolves not_member, never unavailable)', async () => {
    const calls = { count: 0, archivedCount: 0 }
    setProjectContextResolverAdminForTests(adminMock([project('proj-1')], calls, new AdminError('Not Found', 'NOT_FOUND', { status: 404 })))
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: enterpriseSpaceId, projectId: 'proj-1' })
    expect(calls.archivedCount).toBe(1)
    expect(isMember(r)).toBe(true)
    // And the merged rows still cached → the next send fires NO list at all.
    await resolveProjectContext({ accountId: accountA, productSpaceId: enterpriseSpaceId, projectId: 'proj-1' })
    expect(calls.count).toBe(1)
    expect(calls.archivedCount).toBe(1)
  })

  it('archived partition failure over a default miss reads not_member (fail-closed preserved, not degraded to unavailable)', async () => {
    setProjectContextResolverAdminForTests(adminMock([], undefined, new Error('connect ECONNREFUSED')))
    const r = await resolveProjectContext({ accountId: accountA, productSpaceId: enterpriseSpaceId, projectId: 'proj-arch' })
    expect(r.status).toBe('not_member')
    // The DEFAULT read succeeded and is cached (merged with the empty
    // archived contribution); only a failed DEFAULT read leaves no cache.
    expect(__projectContextResolverStateForTests().cachedKeys())
      .toEqual([`${accountA}\u0000${enterpriseId}`])
  })

  it('the merged read rides the ONE cache entry: a burst inside the TTL fires each list once; pm-write invalidation refetches both partitions', async () => {
    const calls = { count: 0, archivedCount: 0 }
    const archivedRow = { ...project('proj-arch'), archivedAt: '2026-12-24T00:00:00.000Z' }
    setProjectContextResolverAdminForTests(adminMock([project('proj-1')], calls, [archivedRow as ProjectSummary]))
    const archivedInput = { accountId: accountA, productSpaceId: enterpriseSpaceId, projectId: 'proj-arch' }
    const first = await resolveProjectContext(archivedInput)
    expect(isMember(first)).toBe(true)
    expect(calls.count).toBe(1)
    expect(calls.archivedCount).toBe(1)
    // A burst of sends within the TTL: zero additional list calls.
    await resolveProjectContext(archivedInput)
    await resolveProjectContext(archivedInput)
    expect(calls.count).toBe(1)
    expect(calls.archivedCount).toBe(1)
    // The archive write's invalidation (service.ts pmArchiveProject hook)
    // drops the scope so the next send re-proves against fresh partitions.
    invalidateProjectContextCache(enterpriseId)
    await resolveProjectContext(archivedInput)
    expect(calls.count).toBe(2)
    expect(calls.archivedCount).toBe(2)
  })
})
