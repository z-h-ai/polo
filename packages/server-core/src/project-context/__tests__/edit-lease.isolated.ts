import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { AdminError } from '@polo-ai/shared/admin'
import { PcEditLeaseResultSchema, type PcEditLeaseResult } from '@polo-ai/shared/protocol'
import { PcEditLeaseDtoSchema } from '@polo-ai/shared/admin/project-context-contract'
import {
  setProjectContextActiveProductSpaceReaderForTests,
  resetProjectContextActiveProductSpaceReaderForTests,
  setProjectContextAdminForTests,
  resetProjectContextAdminForTests,
  pcGetAsset,
  pcEditLease,
  PC_PRODUCT_SPACE_CONTEXT_REQUIRED,
} from '../service'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
  setRuntimeOfflineReadOnly,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'
import { ProjectContextAdminUnavailableError } from '../admin-client'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type { ProjectContextAdmin } from '../admin-client'
import type { AdminErrorDetails } from '@polo-ai/shared/admin'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'
import type { RequestContext } from '@polo-ai/server-core/transport'

/**
 * POO-450 U3 (POL-403): the `pc:editLease` service boundary — the SIX-WAY
 * downgrade mapping of Plan interface E over a fake AdminClient (200 / 409
 * with the holder annex / 403 / 404 without a pc code / 503
 * pc_feature_disabled / transport loss), the release branches, the
 * `includeEditLease` passthrough of `pcGetAsset`, and the scope gate.
 *
 * Expected outcomes are RETURNED (never thrown with details — the Electron
 * context bridge strips custom error properties); every structured answer
 * below is also parsed through the wire schema `PcEditLeaseResultSchema` so
 * the service and the protocol stay in lock-step.
 */

const ACCOUNT_ID = 'account-1'
const SPACE_ID = 'space-1'
const PROJECT_ID = 'project-1'
const WORKSPACE_ID = 'ws-1'
const ASSET_ID = 'asset-1'

const CTX: RequestContext = { clientId: 'edit-lease-test', workspaceId: WORKSPACE_ID, webContentsId: null }

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-1',
  name: 'Test Project',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-1' },
} as unknown as TrustedProductSpaceSummary

const LEASE_DTO = {
  holderUserId: 'user-2',
  holderDisplayName: '苏晴',
  holderDeviceName: 'MacBook Pro · macOS',
  acquiredAt: '2026-12-21T08:00:00.000Z',
  expiresAt: '2026-12-21T08:05:00.000Z',
}

interface Call {
  args: unknown[]
}

/** Recording fake whose per-method answers are throwable or resolvable. */
function fakeAdmin(answers: {
  acquireEditLease?: () => Promise<unknown>
  renewEditLease?: () => Promise<unknown>
  releaseEditLease?: () => Promise<unknown>
  getAsset?: (...args: unknown[]) => Promise<unknown>
}): ProjectContextAdmin & { calls: Map<string, Call[]> } {
  const calls = new Map<string, Call[]>()
  const record = (method: string, answer?: (...args: unknown[]) => Promise<unknown>) =>
    (...args: unknown[]) => {
      calls.set(method, [...(calls.get(method) ?? []), { args }])
      return answer ? answer(...args) : Promise.resolve({})
    }
  const admin = {
    calls,
    capabilities: record('capabilities'),
    indexRetry: record('indexRetry'),
    summary: record('summary'),
    listAssets: record('listAssets'),
    getAsset: record('getAsset', answers.getAsset),
    createAsset: record('createAsset'),
    createUpload: record('createUpload'),
    completeUpload: record('completeUpload'),
    updateAsset: record('updateAsset'),
    setConfirmed: record('setConfirmed'),
    setPinned: record('setPinned'),
    trashAsset: record('trashAsset'),
    restoreAsset: record('restoreAsset'),
    getDownload: record('getDownload'),
    getRead: record('getRead'),
    getPreview: record('getPreview'),
    search: record('search'),
    rebuild: record('rebuild'),
    listAssetVersions: record('listAssetVersions'),
    listFacts: record('listFacts'),
    getDigest: record('getDigest'),
    createEntry: record('createEntry'),
    getEntry: record('getEntry'),
    updateEntry: record('updateEntry'),
    deleteEntry: record('deleteEntry'),
    listEntryVersions: record('listEntryVersions'),
    getEntryVersion: record('getEntryVersion'),
    restoreEntryVersion: record('restoreEntryVersion'),
    archiveEntry: record('archiveEntry'),
    unarchiveEntry: record('unarchiveEntry'),
    restoreEntry: record('restoreEntry'),
    relatedEntries: record('relatedEntries'),
    acquireEditLease: record('acquireEditLease', answers.acquireEditLease),
    renewEditLease: record('renewEditLease', answers.renewEditLease),
    releaseEditLease: record('releaseEditLease', answers.releaseEditLease),
  }
  return admin as unknown as ProjectContextAdmin & { calls: Map<string, Call[]> }
}

function makeDeps(): HandlerDeps<ISessionManager> {
  return {
    sessionManager: {
      getSessions: () => [],
      getWorkspaces: () => [{ id: WORKSPACE_ID }],
    },
    platform: {
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    },
  } as unknown as HandlerDeps<ISessionManager>
}

const DEPS = makeDeps()
const SCOPE = { workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID }

/** Commits the runtime fence + trusted mirror for SPACE_ID / ACCOUNT_ID. */
function commitProjectFence(): void {
  setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setProjectContextActiveProductSpaceReaderForTests((accountId, productSpaceId) => {
    if (accountId !== ACCOUNT_ID || productSpaceId !== SPACE_ID) return null
    return ENTERPRISE_SPACE
  })
}

function heldByOther(details?: AdminErrorDetails): AdminError {
  return new AdminError('Someone else is editing this file', 'pc_edit_lease_held', {
    status: 409,
    ...(details ? { details } : {}),
  })
}

beforeEach(() => {
  commitProjectFence()
})

afterEach(() => {
  resetProjectContextActiveProductSpaceReaderForTests()
  resetProjectContextAdminForTests()
  setRuntimeActiveProductSpace(null)
  setRuntimeOfflineReadOnly(false)
  setSyncTrustedProductSpaceAccountId(null)
  setTrustedProductSpaceAccountProvider(async () => null)
})

async function leaseResult(run: () => Promise<unknown>): Promise<PcEditLeaseResult> {
  const raw = await run()
  const parsed = PcEditLeaseResultSchema.parse(raw)
  return parsed as PcEditLeaseResult
}

describe('pc:editLease — the six-way downgrade mapping (POO-450 U3 / UEE-34)', () => {
  it('200 acquire answers held with the contract lease and passes the scope verbatim', async () => {
    const admin = fakeAdmin({ acquireEditLease: async () => ({ lease: LEASE_DTO }) })
    setProjectContextAdminForTests(admin)
    const result = await leaseResult(() =>
      pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'acquire' }))
    expect(result).toEqual({ status: 'held', lease: LEASE_DTO })
    expect(admin.calls.get('acquireEditLease')).toEqual([{ args: [SPACE_ID, PROJECT_ID, ASSET_ID] }])
    expect(admin.calls.get('renewEditLease')).toBeUndefined()
    expect(admin.calls.get('releaseEditLease')).toBeUndefined()
  })

  it('200 renew answers held and rides the renew endpoint', async () => {
    const admin = fakeAdmin({ renewEditLease: async () => ({ lease: LEASE_DTO }) })
    setProjectContextAdminForTests(admin)
    const result = await leaseResult(() =>
      pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'renew' }))
    expect(result).toEqual({ status: 'held', lease: LEASE_DTO })
    expect(admin.calls.get('renewEditLease')).toEqual([{ args: [SPACE_ID, PROJECT_ID, ASSET_ID] }])
    expect(admin.calls.get('acquireEditLease')).toBeUndefined()
  })

  it('409 with the holder annex answers held-by-other WITH the valid holder', async () => {
    const admin = fakeAdmin({ acquireEditLease: async () => { throw heldByOther({ editLease: LEASE_DTO }) } })
    setProjectContextAdminForTests(admin)
    const result = await leaseResult(() =>
      pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'acquire' }))
    expect(result).toEqual({ status: 'held-by-other', lease: LEASE_DTO })
  })

  it('409 WITHOUT a parseable holder annex answers held-by-other with lease null', async () => {
    const admin = fakeAdmin({ renewEditLease: async () => { throw heldByOther() } })
    setProjectContextAdminForTests(admin)
    const result = await leaseResult(() =>
      pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'renew' }))
    expect(result).toEqual({ status: 'held-by-other', lease: null })
  })

  it('403 answers forbidden', async () => {
    const admin = fakeAdmin({ acquireEditLease: async () => {
      throw new AdminError('Only managers may edit here', 'pc_forbidden', { status: 403 })
    } })
    setProjectContextAdminForTests(admin)
    const result = await leaseResult(() =>
      pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'acquire' }))
    expect(result).toEqual({ status: 'forbidden' })
  })

  it('404 WITHOUT a pc_* body code answers unavailable / not-deployed (an admin predating POL-403)', async () => {
    const admin = fakeAdmin({ acquireEditLease: async () => {
      throw new AdminError('Admin request failed', 'NOT_FOUND', { status: 404, codeFromStatus: true })
    } })
    setProjectContextAdminForTests(admin)
    const result = await leaseResult(() =>
      pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'acquire' }))
    expect(result).toEqual({ status: 'unavailable', reason: 'not-deployed' })
  })

  it('503 pc_feature_disabled answers unavailable / feature-disabled', async () => {
    const admin = fakeAdmin({ renewEditLease: async () => {
      throw new AdminError('Project file storage is not configured', 'pc_feature_disabled', { status: 503 })
    } })
    setProjectContextAdminForTests(admin)
    const result = await leaseResult(() =>
      pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'renew' }))
    expect(result).toEqual({ status: 'unavailable', reason: 'feature-disabled' })
  })

  it('a transport loss answers unavailable / network (the renderer keeps its last state)', async () => {
    const admin = fakeAdmin({ acquireEditLease: async () => {
      throw new AdminError('Failed to reach admin server', 'NETWORK_ERROR')
    } })
    setProjectContextAdminForTests(admin)
    const result = await leaseResult(() =>
      pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'acquire' }))
    expect(result).toEqual({ status: 'unavailable', reason: 'network' })
  })

  it('a TIMEOUT answers unavailable / network', async () => {
    const admin = fakeAdmin({ renewEditLease: async () => {
      throw new AdminError('Admin request timed out', 'TIMEOUT')
    } })
    setProjectContextAdminForTests(admin)
    const result = await leaseResult(() =>
      pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'renew' }))
    expect(result).toEqual({ status: 'unavailable', reason: 'network' })
  })

  it('no admin URL configured answers unavailable / not-deployed; signed-out answers network', async () => {
    const unreachable = fakeAdmin({ acquireEditLease: async () => {
      throw new ProjectContextAdminUnavailableError('pc_admin_unreachable', 'No admin server is configured')
    } })
    setProjectContextAdminForTests(unreachable)
    const result = await leaseResult(() =>
      pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'acquire' }))
    expect(result).toEqual({ status: 'unavailable', reason: 'not-deployed' })

    const signedOut = fakeAdmin({ acquireEditLease: async () => {
      throw new ProjectContextAdminUnavailableError('pc_signed_out', 'No signed-in admin session is available')
    } })
    setProjectContextAdminForTests(signedOut)
    const result2 = await leaseResult(() =>
      pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'acquire' }))
    expect(result2).toEqual({ status: 'unavailable', reason: 'network' })
  })

  it('a 404 WITH a pc_* code is a definite refusal (not a downgrade) and answers forbidden', async () => {
    const admin = fakeAdmin({ acquireEditLease: async () => {
      throw new AdminError('Not found', 'pc_not_found', { status: 404 })
    } })
    setProjectContextAdminForTests(admin)
    const result = await leaseResult(() =>
      pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'acquire' }))
    expect(result).toEqual({ status: 'forbidden' })
  })

  it('a 401 that survived refresh still throws the shared pc_signin_required (not a lease status)', async () => {
    const admin = fakeAdmin({ acquireEditLease: async () => {
      throw new AdminError('Unauthorized', 'UNAUTHORIZED', { status: 401 })
    } })
    setProjectContextAdminForTests(admin)
    let code: unknown
    await pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'acquire' })
      .catch((error) => { code = (error as { code?: unknown }).code })
    expect(code).toBe('pc_signin_required')
  })
})

describe('pc:editLease — release branches', () => {
  it('200 released:true / released:false answer { released } verbatim', async () => {
    const released = fakeAdmin({ releaseEditLease: async () => ({ released: true }) })
    setProjectContextAdminForTests(released)
    const result = await leaseResult(() =>
      pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'release' }))
    expect(result).toEqual({ released: true })
    expect(released.calls.get('releaseEditLease')).toEqual([{ args: [SPACE_ID, PROJECT_ID, ASSET_ID] }])

    const nothingHeld = fakeAdmin({ releaseEditLease: async () => ({ released: false }) })
    setProjectContextAdminForTests(nothingHeld)
    const result2 = await leaseResult(() =>
      pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'release' }))
    expect(result2).toEqual({ released: false })
  })

  it('release 409 (someone else validly holds) answers { released: false }', async () => {
    const admin = fakeAdmin({ releaseEditLease: async () => { throw heldByOther({ editLease: LEASE_DTO }) } })
    setProjectContextAdminForTests(admin)
    const result = await leaseResult(() =>
      pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'release' }))
    expect(result).toEqual({ released: false })
  })

  it('release downgrades share the same mapping (403 / not-deployed / feature-disabled / network)', async () => {
    const cases: Array<{
      thrower: () => Promise<never>
      expected: PcEditLeaseResult
    }> = [
      {
        thrower: async () => { throw new AdminError('Only managers may edit here', 'pc_forbidden', { status: 403 }) },
        expected: { status: 'forbidden' },
      },
      {
        thrower: async () => { throw new AdminError('Admin request failed', 'NOT_FOUND', { status: 404, codeFromStatus: true }) },
        expected: { status: 'unavailable', reason: 'not-deployed' },
      },
      {
        thrower: async () => { throw new AdminError('Not configured', 'pc_feature_disabled', { status: 503 }) },
        expected: { status: 'unavailable', reason: 'feature-disabled' },
      },
      {
        thrower: async () => { throw new AdminError('Failed to reach admin server', 'NETWORK_ERROR') },
        expected: { status: 'unavailable', reason: 'network' },
      },
    ]
    for (const item of cases) {
      const admin = fakeAdmin({ releaseEditLease: item.thrower })
      setProjectContextAdminForTests(admin)
      const result = await leaseResult(() =>
        pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'release' }))
      expect(result).toEqual(item.expected)
    }
  })
})

describe('pcGetAsset — the includeEditLease passthrough (POO-450 U3)', () => {
  it('with the flag the option rides the admin call; the response passes through verbatim', async () => {
    const asset = { id: ASSET_ID, name: '方案.md', editLease: LEASE_DTO }
    const admin = fakeAdmin({ getAsset: async () => ({ asset }) })
    setProjectContextAdminForTests(admin)
    const result = await pcGetAsset(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, includeEditLease: true })
    expect(result).toEqual({ asset })
    expect(admin.calls.get('getAsset')).toEqual([
      { args: [SPACE_ID, PROJECT_ID, ASSET_ID, { includeEditLease: true }] },
    ])
  })

  it('without the flag NO lease option rides the request (the frozen old shape is asked for, PEL-08)', async () => {
    const asset = { id: ASSET_ID, name: '方案.md' }
    const admin = fakeAdmin({ getAsset: async () => ({ asset }) })
    setProjectContextAdminForTests(admin)
    const result = await pcGetAsset(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID })
    expect(result).toEqual({ asset })
    expect(admin.calls.get('getAsset')).toEqual([
      { args: [SPACE_ID, PROJECT_ID, ASSET_ID, { includeEditLease: undefined }] },
    ])
  })
})

describe('pc:editLease — scope gate + wire schema lock-step', () => {
  it('a foreign productSpaceId is refused with pc_forbidden before any admin call', async () => {
    const admin = fakeAdmin({})
    setProjectContextAdminForTests(admin)
    let code: unknown
    await pcEditLease(DEPS, CTX, { ...SCOPE, productSpaceId: 'space-other', assetId: ASSET_ID, op: 'acquire' })
      .catch((error) => { code = (error as { code?: unknown }).code })
    expect(code).toBe('pc_forbidden')
    expect(admin.calls.size).toBe(0)
  })

  it('an unresolvable active space fails closed before any admin call', async () => {
    const admin = fakeAdmin({})
    setProjectContextAdminForTests(admin)
    setProjectContextActiveProductSpaceReaderForTests(() => null)
    let code: unknown
    await pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'acquire' })
      .catch((error) => { code = (error as { code?: unknown }).code })
    expect(code).toBe(PC_PRODUCT_SPACE_CONTEXT_REQUIRED)
    expect(admin.calls.size).toBe(0)
  })

  it('every structured answer parses through the wire schema; the lease DTO stays the generated contract shape', async () => {
    // The protocol result union and the GENERATED contract DTO must stay in
    // lock-step: the same fixture parses through both and deep-equals.
    const contractLease = PcEditLeaseDtoSchema.parse(LEASE_DTO)
    const admin = fakeAdmin({ acquireEditLease: async () => { throw heldByOther({ editLease: LEASE_DTO }) } })
    setProjectContextAdminForTests(admin)
    const result = await leaseResult(() =>
      pcEditLease(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, op: 'acquire' }))
    expect(result).toEqual({ status: 'held-by-other', lease: contractLease })
  })
})
