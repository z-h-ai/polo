import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { AdminError } from '@polo-ai/shared/admin'
import {
  setProjectContextActiveProductSpaceReaderForTests,
  resetProjectContextActiveProductSpaceReaderForTests,
  setProjectContextAdminForTests,
  resetProjectContextAdminForTests,
  pcListAssetVersions,
  pcListFacts,
  pcGetDigest,
  pcCreateEntry,
  pcGetEntry,
  pcUpdateEntry,
  pcDeleteEntry,
  pcListEntryVersions,
  pcGetEntryVersion,
  pcRestoreEntryVersion,
  pcArchiveEntry,
  pcUnarchiveEntry,
  pcRestoreEntry,
  pcRelatedEntries,
  pcListAssets,
  pcReadAsset,
  pcSearchAssets,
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
import type { AdminErrorCode } from '@polo-ai/shared/admin'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type { ProjectContextAdmin } from '../admin-client'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'
import type { RequestContext } from '@polo-ai/server-core/transport'

/**
 * POO-261 C2: the fourteen new transport entry points (fact sources, entry
 * family, facts page, digest) at the service boundary — where the scope gate,
 * the writable gate and the admin-parameter passthrough actually live.
 *
 * The same seams as tool-facade.test.ts stand in for the committed enterprise
 * ProductSpace, and a RECORDING fake AdminClient asserts both the exact
 * admin-call arguments (scope ids + contract-parsed payloads, nothing added,
 * nothing dropped) and the pc_* error mapping (AdminError.errorCode rides
 * through verbatim — pc_revision_conflict / pc_trash_expired /
 * pc_library_not_ready need no local mapping table).
 */

const ACCOUNT_ID = 'account-1'
const SPACE_ID = 'space-1'
const PROJECT_ID = 'project-1'
const WORKSPACE_ID = 'ws-1'
const ASSET_ID = 'asset-1'
const ENTRY_ID = 'entry-1'

const CTX: RequestContext = { clientId: 'rpc-entries-test', workspaceId: WORKSPACE_ID, webContentsId: null }

// Test summary fixture: the service only reads id/kind/role/accessMode off it.
const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-1',
  name: 'Test Project',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-1' },
} as unknown as TrustedProductSpaceSummary

interface Call {
  args: unknown[]
}

/** Recording fake: every method records its arguments and answers `ok`. */
function recordingAdmin(ok: unknown = {}): ProjectContextAdmin & { calls: Map<string, Call[]> } {
  const calls = new Map<string, Call[]>()
  const record = (method: string) => (...args: unknown[]) => {
    calls.set(method, [...(calls.get(method) ?? []), { args }])
    return Promise.resolve(typeof ok === 'function' ? (ok as (method: string) => unknown)(method) : ok)
  }
  const admin = {
    calls,
    capabilities: record('capabilities'),
    indexRetry: record('indexRetry'),
    summary: record('summary'),
    listAssets: record('listAssets'),
    getAsset: record('getAsset'),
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

const SCOPE = { workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID }

describe('POO-261 C2 reads — scope gate + parameter passthrough', () => {
  it('pcListAssetVersions passes scope + assetId verbatim', async () => {
    const admin = recordingAdmin({ currentVersion: 3, versions: [] })
    setProjectContextAdminForTests(admin)
    await pcListAssetVersions(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID })
    expect(admin.calls.get('listAssetVersions')).toEqual([
      { args: [SPACE_ID, PROJECT_ID, ASSET_ID] },
    ])
  })

  it('pcListFacts passes every filter through and drops nothing', async () => {
    const admin = recordingAdmin({ items: [] })
    setProjectContextAdminForTests(admin)
    await pcListFacts(DEPS, CTX, {
      ...SCOPE,
      view: 'archived',
      kind: 'entries',
      q: '定稿',
      limit: 50,
      cursor: 'cursor-1',
    })
    expect(admin.calls.get('listFacts')).toEqual([
      { args: [SPACE_ID, PROJECT_ID, { view: 'archived', kind: 'entries', q: '定稿', limit: 50, cursor: 'cursor-1' }] },
    ])
  })

  it('pcGetDigest addresses only the scope', async () => {
    const admin = recordingAdmin({ ready: true, overview: 'x' })
    setProjectContextAdminForTests(admin)
    await pcGetDigest(DEPS, CTX, SCOPE)
    expect(admin.calls.get('getDigest')).toEqual([{ args: [SPACE_ID, PROJECT_ID] }])
  })

  it('pcGetEntry / pcListEntryVersions / pcGetEntryVersion pass the entry address verbatim', async () => {
    const admin = recordingAdmin({ entry: {} })
    setProjectContextAdminForTests(admin)
    await pcGetEntry(DEPS, CTX, { ...SCOPE, entryId: ENTRY_ID })
    await pcListEntryVersions(DEPS, CTX, { ...SCOPE, entryId: ENTRY_ID })
    await pcGetEntryVersion(DEPS, CTX, { ...SCOPE, entryId: ENTRY_ID, version: 4 })
    expect(admin.calls.get('getEntry')).toEqual([{ args: [SPACE_ID, PROJECT_ID, ENTRY_ID] }])
    expect(admin.calls.get('listEntryVersions')).toEqual([{ args: [SPACE_ID, PROJECT_ID, ENTRY_ID] }])
    expect(admin.calls.get('getEntryVersion')).toEqual([{ args: [SPACE_ID, PROJECT_ID, ENTRY_ID, 4] }])
  })

  it('pcRelatedEntries passes the contract-parsed request verbatim', async () => {
    const admin = recordingAdmin({ related: [] })
    setProjectContextAdminForTests(admin)
    await pcRelatedEntries(DEPS, CTX, {
      ...SCOPE,
      input: { title: '结论', body: '正文', excludeEntryId: ENTRY_ID },
    })
    expect(admin.calls.get('relatedEntries')).toEqual([
      { args: [SPACE_ID, PROJECT_ID, { title: '结论', body: '正文', excludeEntryId: ENTRY_ID }] },
    ])
  })

  it('C2 passthrough fields ride the legacy channels (factSource / offset / scope)', async () => {
    const admin = recordingAdmin({ ok: true })
    setProjectContextAdminForTests(admin)
    await pcListAssets(DEPS, CTX, { ...SCOPE, factSource: 'true', limit: 50 })
    await pcReadAsset(DEPS, CTX, { ...SCOPE, assetId: ASSET_ID, offset: 1024 })
    await pcSearchAssets(DEPS, CTX, { ...SCOPE, q: '结论', scope: 'facts' })
    expect(admin.calls.get('listAssets')).toEqual([
      { args: [SPACE_ID, PROJECT_ID, { view: undefined, tag: undefined, pinned: undefined, processing: undefined, factSource: 'true', q: undefined, limit: 50, cursor: undefined }] },
    ])
    expect(admin.calls.get('getRead')).toEqual([{ args: [SPACE_ID, PROJECT_ID, ASSET_ID, undefined, 1024] }])
    expect(admin.calls.get('search')).toEqual([
      { args: [SPACE_ID, PROJECT_ID, { q: '结论', tag: undefined, scope: 'facts', limit: undefined }] },
    ])
  })

  it('a foreign productSpaceId is refused with pc_forbidden before any admin call', async () => {
    const admin = recordingAdmin({})
    setProjectContextAdminForTests(admin)
    for (const run of [
      () => pcListAssetVersions(DEPS, CTX, { ...SCOPE, productSpaceId: 'space-other', assetId: ASSET_ID }),
      () => pcGetEntry(DEPS, CTX, { ...SCOPE, productSpaceId: 'space-other', entryId: ENTRY_ID }),
      () => pcGetDigest(DEPS, CTX, { ...SCOPE, productSpaceId: 'space-other' }),
    ]) {
      let code: unknown
      await run().catch((error) => { code = (error as { code?: unknown }).code })
      expect(code).toBe('pc_forbidden')
    }
    expect(admin.calls.size).toBe(0)
  })

  it('an unresolvable active space fails closed before any admin call', async () => {
    const admin = recordingAdmin({})
    setProjectContextAdminForTests(admin)
    setProjectContextActiveProductSpaceReaderForTests(() => null)
    let code: unknown
    await pcListFacts(DEPS, CTX, SCOPE).catch((error) => { code = (error as { code?: unknown }).code })
    expect(code).toBe(PC_PRODUCT_SPACE_CONTEXT_REQUIRED)
    expect(admin.calls.size).toBe(0)
  })
})

describe('POO-261 C2 writes — writable gate + parsed contract payload', () => {
  it('pcCreateEntry passes the contract-parsed payload verbatim', async () => {
    const admin = recordingAdmin({ entry: {} })
    setProjectContextAdminForTests(admin)
    await pcCreateEntry(DEPS, CTX, {
      ...SCOPE,
      input: { title: '结论', body: '正文', source: { kind: 'session', title: '周会' } },
    })
    expect(admin.calls.get('createEntry')).toEqual([
      { args: [SPACE_ID, PROJECT_ID, { title: '结论', body: '正文', source: { kind: 'session', title: '周会' } }] },
    ])
  })

  it('pcUpdateEntry / pcDeleteEntry / pcRestoreEntryVersion pass the parsed CAS payload', async () => {
    const admin = recordingAdmin({ entry: {} })
    setProjectContextAdminForTests(admin)
    await pcUpdateEntry(DEPS, CTX, {
      ...SCOPE,
      entryId: ENTRY_ID,
      input: { expectedRevision: 2, title: '新标题', body: '新正文', source: null },
    })
    await pcDeleteEntry(DEPS, CTX, {
      ...SCOPE,
      entryId: ENTRY_ID,
      input: { expectedRevision: 3 },
    })
    await pcRestoreEntryVersion(DEPS, CTX, {
      ...SCOPE,
      entryId: ENTRY_ID,
      input: { expectedRevision: 4, version: 2 },
    })
    expect(admin.calls.get('updateEntry')).toEqual([
      { args: [SPACE_ID, PROJECT_ID, ENTRY_ID, { expectedRevision: 2, title: '新标题', body: '新正文', source: null }] },
    ])
    expect(admin.calls.get('deleteEntry')).toEqual([
      { args: [SPACE_ID, PROJECT_ID, ENTRY_ID, { expectedRevision: 3 }] },
    ])
    expect(admin.calls.get('restoreEntryVersion')).toEqual([
      { args: [SPACE_ID, PROJECT_ID, ENTRY_ID, { expectedRevision: 4, version: 2 }] },
    ])
  })

  it('pcArchiveEntry / pcUnarchiveEntry / pcRestoreEntry pass the CAS-only payload', async () => {
    const admin = recordingAdmin({ entry: {} })
    setProjectContextAdminForTests(admin)
    await pcArchiveEntry(DEPS, CTX, { ...SCOPE, entryId: ENTRY_ID, input: { expectedRevision: 5 } })
    await pcUnarchiveEntry(DEPS, CTX, { ...SCOPE, entryId: ENTRY_ID, input: { expectedRevision: 6 } })
    await pcRestoreEntry(DEPS, CTX, { ...SCOPE, entryId: ENTRY_ID, input: { expectedRevision: 7 } })
    expect(admin.calls.get('archiveEntry')).toEqual([
      { args: [SPACE_ID, PROJECT_ID, ENTRY_ID, { expectedRevision: 5 }] },
    ])
    expect(admin.calls.get('unarchiveEntry')).toEqual([
      { args: [SPACE_ID, PROJECT_ID, ENTRY_ID, { expectedRevision: 6 }] },
    ])
    expect(admin.calls.get('restoreEntry')).toEqual([
      { args: [SPACE_ID, PROJECT_ID, ENTRY_ID, { expectedRevision: 7 }] },
    ])
  })

  it('every write refuses the offline read-only view before any admin call', async () => {
    const admin = recordingAdmin({})
    setProjectContextAdminForTests(admin)
    setRuntimeOfflineReadOnly(true)
    for (const run of [
      () => pcCreateEntry(DEPS, CTX, { ...SCOPE, input: { title: 't', body: 'b', source: null } }),
      () => pcUpdateEntry(DEPS, CTX, { ...SCOPE, entryId: ENTRY_ID, input: { expectedRevision: 1, title: 't', body: 'b', source: null } }),
      () => pcDeleteEntry(DEPS, CTX, { ...SCOPE, entryId: ENTRY_ID, input: { expectedRevision: 1 } }),
      () => pcRestoreEntryVersion(DEPS, CTX, { ...SCOPE, entryId: ENTRY_ID, input: { expectedRevision: 1, version: 1 } }),
      () => pcArchiveEntry(DEPS, CTX, { ...SCOPE, entryId: ENTRY_ID, input: { expectedRevision: 1 } }),
      () => pcUnarchiveEntry(DEPS, CTX, { ...SCOPE, entryId: ENTRY_ID, input: { expectedRevision: 1 } }),
      () => pcRestoreEntry(DEPS, CTX, { ...SCOPE, entryId: ENTRY_ID, input: { expectedRevision: 1 } }),
    ]) {
      let code: unknown
      await run().catch((error) => { code = (error as { code?: unknown }).code })
      expect(code).toBe('OFFLINE_READ_ONLY')
    }
    expect(admin.calls.size).toBe(0)
  })

  it('a malformed write payload is a VALIDATION_ERROR before any admin call', async () => {
    const admin = recordingAdmin({})
    setProjectContextAdminForTests(admin)
    let code: unknown
    await pcCreateEntry(DEPS, CTX, { ...SCOPE, input: { title: '', body: '' } })
      .catch((error) => { code = (error as { code?: unknown }).code })
    expect(code).toBe('VALIDATION_ERROR')
    expect(admin.calls.size).toBe(0)
  })

  it('reads do NOT pass the writable gate: offline read-only still lists facts', async () => {
    const admin = recordingAdmin({ items: [] })
    setProjectContextAdminForTests(admin)
    setRuntimeOfflineReadOnly(true)
    const result = await pcListFacts(DEPS, CTX, SCOPE)
    expect(result).toEqual({ items: [] })
    expect(admin.calls.get('listFacts')).toHaveLength(1)
  })
})

describe('POO-261 C2 error mapping — pc_* codes ride through verbatim', () => {
  it('pc_revision_conflict / pc_trash_expired / pc_library_not_ready surface as the same codes', async () => {
    const codes: AdminErrorCode[] = ['pc_revision_conflict', 'pc_trash_expired', 'pc_library_not_ready']
    for (const errorCode of codes) {
      const admin = recordingAdmin({})
      admin.updateEntry = () => Promise.reject(new AdminError('conflict', errorCode))
      admin.restoreEntry = () => Promise.reject(new AdminError('expired', errorCode))
      admin.relatedEntries = () => Promise.reject(new AdminError('not ready', errorCode))
      setProjectContextAdminForTests(admin)
      let code: unknown
      await pcUpdateEntry(DEPS, CTX, { ...SCOPE, entryId: ENTRY_ID, input: { expectedRevision: 1, title: 't', body: 'b', source: null } })
        .catch((error) => { code = (error as { code?: unknown }).code })
      expect(code).toBe(errorCode)
      code = undefined
      await pcRestoreEntry(DEPS, CTX, { ...SCOPE, entryId: ENTRY_ID, input: { expectedRevision: 1 } })
        .catch((error) => { code = (error as { code?: unknown }).code })
      expect(code).toBe(errorCode)
      code = undefined
      await pcRelatedEntries(DEPS, CTX, { ...SCOPE, input: { title: 't', body: 'b' } })
        .catch((error) => { code = (error as { code?: unknown }).code })
      expect(code).toBe(errorCode)
    }
  })

  it('a non-pc admin failure still folds onto pc_service_unavailable', async () => {
    const admin = recordingAdmin({})
    admin.getDigest = () => Promise.reject(new AdminError('boom', 'SERVER_ERROR'))
    setProjectContextAdminForTests(admin)
    let code: unknown
    await pcGetDigest(DEPS, CTX, SCOPE).catch((error) => { code = (error as { code?: unknown }).code })
    expect(code).toBe('pc_service_unavailable')
  })

  it('a transport loss (NETWORK_ERROR / TIMEOUT) folds onto pc_network_unreachable, NOT the outage copy (PFR-49, POO-383 review F4)', async () => {
    for (const errorCode of ['NETWORK_ERROR', 'TIMEOUT'] as AdminErrorCode[]) {
      const admin = recordingAdmin({})
      admin.getDigest = () => Promise.reject(new AdminError('connection lost', errorCode))
      setProjectContextAdminForTests(admin)
      let code: unknown
      await pcGetDigest(DEPS, CTX, SCOPE).catch((error) => { code = (error as { code?: unknown }).code })
      expect(code).toBe('pc_network_unreachable')
    }
  })
})
