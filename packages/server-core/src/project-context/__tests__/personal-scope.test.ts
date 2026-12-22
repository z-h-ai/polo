import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { AdminError } from '@polo-ai/shared/admin'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RequestContext, RpcServer } from '@polo-ai/server-core/transport'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import {
  PC_PRODUCT_SPACE_CONTEXT_REQUIRED,
  __requireProjectContextScopeForTests,
  pcCapabilities,
  resetProjectContextActiveProductSpaceReaderForTests,
  resetProjectContextAdminForTests,
  setProjectContextActiveProductSpaceReaderForTests,
  setProjectContextAdminForTests,
} from '../service'
import type { ProjectContextAdmin } from '../admin-client'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'
import { PROJECT_CONTEXT_HANDLED_CHANNELS, registerProjectContextHandlers } from '../../handlers/rpc/project-context'

/**
 * POO-269 D7 — the project-context gate's PERSONAL branch.
 *
 * The committed personal space now serves the same asset surface as the
 * enterprise space (PSP-07): the gate opens, `canManage` is constantly true
 * (a personal space summary has no `role`; the signed-in account is its single
 * owner), and every admin call still re-proves the committed space per call.
 * The enterprise branch is pinned unchanged, and no committed space at all
 * still fails closed.
 */

const ACCOUNT_ID = 'account-1'
const SPACE_ID = 'space-1'
const PERSONAL_SPACE_ID = 'space-personal'
const PROJECT_ID = 'project-1'
const WORKSPACE_ID = 'ws-1'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-1',
  name: 'Test Project',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-1' },
} as unknown as TrustedProductSpaceSummary

const PERSONAL_SPACE = {
  id: PERSONAL_SPACE_ID,
  kind: 'personal',
  name: '我的空间',
  accessMode: 'active',
  payer: { kind: 'account' },
} as unknown as TrustedProductSpaceSummary

function makeDeps(): HandlerDeps<ISessionManager> {
  return {
    sessionManager: {
      // getBoundWorkspace resolves the caller workspace through this list.
      getWorkspaces: () => [{ id: WORKSPACE_ID }],
    },
    platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  } as unknown as HandlerDeps<ISessionManager>
}

const ctx = (): RequestContext => ({ clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null })

function commitEnterpriseFence(): void {
  setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setProjectContextActiveProductSpaceReaderForTests((accountId, productSpaceId) => {
    if (accountId !== ACCOUNT_ID || productSpaceId !== SPACE_ID) return null
    return ENTERPRISE_SPACE
  })
}

function commitPersonalFence(): void {
  setRuntimeActiveProductSpace(PERSONAL_SPACE_ID, 'personal')
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setProjectContextActiveProductSpaceReaderForTests((accountId, productSpaceId) => {
    if (accountId !== ACCOUNT_ID || productSpaceId !== PERSONAL_SPACE_ID) return null
    return PERSONAL_SPACE
  })
}

beforeEach(() => {
  commitEnterpriseFence()
})

afterEach(() => {
  resetProjectContextActiveProductSpaceReaderForTests()
  resetProjectContextAdminForTests()
  setRuntimeActiveProductSpace(null)
  setSyncTrustedProductSpaceAccountId(null)
  setTrustedProductSpaceAccountProvider(async () => null)
})

describe('pc gate — committed personal space (POO-269 D7)', () => {
  it('serves pcCapabilities from the personal space and addresses the admin adapter with the personal space id', async () => {
    commitPersonalFence()
    const calls: Array<{ productSpaceId: string; projectId: string }> = []
    setProjectContextAdminForTests({
      capabilities: async (productSpaceId: string, projectId: string) => {
        calls.push({ productSpaceId, projectId })
        return { library: { status: 'ready' }, canShare: true, canManage: true }
      },
    } as unknown as ProjectContextAdmin)

    const response = await pcCapabilities(makeDeps(), ctx(), {
      workspaceId: WORKSPACE_ID,
      productSpaceId: PERSONAL_SPACE_ID,
      projectId: PROJECT_ID,
    })
    expect(calls).toEqual([{ productSpaceId: PERSONAL_SPACE_ID, projectId: PROJECT_ID }])
    expect(response).toEqual({ library: { status: 'ready' }, canShare: true, canManage: true })
  })

  it('produces canManage=true for the personal space (a personal summary has no role)', async () => {
    commitPersonalFence()
    const scope = await __requireProjectContextScopeForTests(ctx(), WORKSPACE_ID, makeDeps())
    // `id` is a branded opaque id — flatten through String() for the assert.
    expect(String(scope.space.id)).toBe(PERSONAL_SPACE_ID)
    expect(scope.space.kind).toBe('personal')
    expect(scope.canManage).toBe(true)
  })

  it('still refuses a productSpaceId other than the committed personal one', async () => {
    commitPersonalFence()
    setProjectContextAdminForTests({
      capabilities: async () => {
        throw new Error('not used in this test')
      },
    } as unknown as ProjectContextAdmin)
    try {
      await pcCapabilities(makeDeps(), ctx(), {
        workspaceId: WORKSPACE_ID,
        productSpaceId: 'space-foreign',
        projectId: PROJECT_ID,
      })
      expect.unreachable()
    } catch (error) {
      expect((error as { code?: string }).code).toBe('pc_forbidden')
    }
  })
})

describe('pc gate — enterprise branch unchanged', () => {
  it('keeps enterprise role-derived canManage and serves capabilities as before', async () => {
    const calls: Array<{ productSpaceId: string; projectId: string }> = []
    setProjectContextAdminForTests({
      capabilities: async (productSpaceId: string, projectId: string) => {
        calls.push({ productSpaceId, projectId })
        return { library: { status: 'ready' }, canShare: true, canManage: false }
      },
    } as unknown as ProjectContextAdmin)

    const scope = await __requireProjectContextScopeForTests(ctx(), WORKSPACE_ID, makeDeps())
    expect(String(scope.space.id)).toBe(SPACE_ID)
    expect(scope.space.kind).toBe('enterprise')
    // role: 'member' — unchanged owner/manager rule.
    expect(scope.canManage).toBe(false)

    const response = await pcCapabilities(makeDeps(), ctx(), {
      workspaceId: WORKSPACE_ID,
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
    })
    expect(calls).toEqual([{ productSpaceId: SPACE_ID, projectId: PROJECT_ID }])
    expect(response).toEqual({ library: { status: 'ready' }, canShare: true, canManage: false })
  })
})

describe('pc gate — manifest sweep over the personal space (POO-269 D7 review coverage)', () => {
  type RpcHandler = (ctx: RequestContext, input: unknown) => Promise<unknown>

  function createMockRpcServer() {
    const handlers = new Map<string, RpcHandler>()
    const server: RpcServer = {
      handle(channel: string, handler: unknown) {
        handlers.set(channel, handler as RpcHandler)
      },
      push() {},
      async invokeClient() {},
      hasClientCapability() { return false },
      findClientsWithCapability() { return [] },
    }
    return { server, handlers }
  }

  /** Admin stub: every method records its entry and fails with a CONTENT code,
   * so any channel observed past the gate can never be confused with a gate
   * refusal (and a missing admin row fails loudly instead of silently). */
  function recordingMissAdmin(entered: string[]): ProjectContextAdmin {
    const miss = (method: string) => async () => {
      entered.push(method)
      throw new AdminError(`table stub: ${method}`, 'pc_not_found', { status: 404 })
    }
    return {
      capabilities: miss('capabilities'),
      indexRetry: miss('indexRetry'),
      summary: miss('summary'),
      listAssets: miss('listAssets'),
      getAsset: miss('getAsset'),
      createAsset: miss('createAsset'),
      createUpload: miss('createUpload'),
      completeUpload: miss('completeUpload'),
      updateAsset: miss('updateAsset'),
      setConfirmed: miss('setConfirmed'),
      setPinned: miss('setPinned'),
      trashAsset: miss('trashAsset'),
      restoreAsset: miss('restoreAsset'),
      getDownload: miss('getDownload'),
      getRead: miss('getRead'),
      getPreview: miss('getPreview'),
      search: miss('search'),
      rebuild: miss('rebuild'),
    } as unknown as ProjectContextAdmin
  }

  it('all 18 scoped manifest channels pass the gate from the personal space; STAGE_CLEANUP is scope-less by design', async () => {
    commitPersonalFence()
    const entered: string[] = []
    setProjectContextAdminForTests(recordingMissAdmin(entered))
    const { server, handlers } = createMockRpcServer()
    registerProjectContextHandlers(server, makeDeps())
    const ctxValue = ctx()

    const hex32 = 'a'.repeat(32)
    const payloads: Record<string, Record<string, unknown>> = {
      [RPC_CHANNELS.projectContext.LIST_CAPABILITIES]: {},
      [RPC_CHANNELS.projectContext.GET_SUMMARY]: {},
      [RPC_CHANNELS.projectContext.LIST_ASSETS]: {},
      [RPC_CHANNELS.projectContext.GET_ASSET]: { assetId: 'asset-1' },
      [RPC_CHANNELS.projectContext.UPLOAD_FILE]: {
        mode: 'create',
        filePath: '/tmp/personal-upload.txt',
        name: 'personal-upload.txt',
        sizeBytes: 3,
        checksumSha256: hex32 + hex32,
      },
      // POO-385 upload engine: the prepare pass streams a LOCAL file (the
      // sample below is a missing path → the honest pc_file_unreadable
      // answer); cancel is token-only.
      [RPC_CHANNELS.projectContext.PREPARE_UPLOAD]: { filePath: '/tmp/personal-upload.txt' },
      [RPC_CHANNELS.projectContext.CANCEL_UPLOAD]: { uploadToken: 'tok-personal-1' },
      [RPC_CHANNELS.projectContext.UPDATE_ASSET]: { assetId: 'asset-1', input: { expectedRevision: 1, name: 'renamed.txt' } },
      [RPC_CHANNELS.projectContext.SET_CONFIRMED]: { assetId: 'asset-1', input: { expectedVersion: 1, confirmed: true } },
      [RPC_CHANNELS.projectContext.SET_PINNED]: { assetId: 'asset-1', input: { pinned: true } },
      [RPC_CHANNELS.projectContext.TRASH_ASSET]: { assetId: 'asset-1', expectedRevision: 1 },
      [RPC_CHANNELS.projectContext.RESTORE_ASSET]: { assetId: 'asset-1', input: { expectedRevision: 1 } },
      [RPC_CHANNELS.projectContext.DOWNLOAD_ASSET]: { assetId: 'asset-1', targetPath: '/tmp/personal-download.bin' },
      [RPC_CHANNELS.projectContext.READ_ASSET]: { assetId: 'asset-1' },
      [RPC_CHANNELS.projectContext.GET_PREVIEW_URL]: { assetId: 'asset-1' },
      [RPC_CHANNELS.projectContext.SEARCH_ASSETS]: { q: '资料' },
      [RPC_CHANNELS.projectContext.REBUILD]: {},
      [RPC_CHANNELS.projectContext.INDEX_RETRY]: { assetId: 'asset-1' },
      [RPC_CHANNELS.projectContext.STAGE_ZIP_BATCH]: { zipPath: '/tmp/missing.zip', maxEntryBytes: 1024 },
      [RPC_CHANNELS.projectContext.SCAN_FOLDER]: { folderPath: '/tmp/missing-folder', maxEntryBytes: 1024 },
      // POO-210 transport staging: DELIBERATELY scope-free (batchId only ever
      // names a directory inside the staging root). Not a gate row — the table
      // asserts only that this channel never surfaces a gate refusal.
      [RPC_CHANNELS.projectContext.STAGE_CLEANUP]: { batchId: hex32 },
      // POO-261 C2/C6: the entries family, facts page, digest, related,
      // versions, scoped search/read params, and fetch-to-local channels.
      [RPC_CHANNELS.projectContext.LIST_ASSET_VERSIONS]: { assetId: 'asset-1' },
      [RPC_CHANNELS.projectContext.LIST_FACTS]: { view: 'active', kind: 'all', limit: 50 },
      [RPC_CHANNELS.projectContext.CREATE_ENTRY]: { input: { title: 't', body: 'b', source: null } },
      [RPC_CHANNELS.projectContext.GET_ENTRY]: { entryId: hex32 },
      [RPC_CHANNELS.projectContext.UPDATE_ENTRY]: { entryId: hex32, input: { expectedRevision: 1, title: 't', body: 'b', source: null } },
      [RPC_CHANNELS.projectContext.DELETE_ENTRY]: { entryId: hex32, input: { expectedRevision: 1 } },
      [RPC_CHANNELS.projectContext.LIST_ENTRY_VERSIONS]: { entryId: hex32 },
      [RPC_CHANNELS.projectContext.GET_ENTRY_VERSION]: { entryId: hex32, version: 1 },
      [RPC_CHANNELS.projectContext.RESTORE_ENTRY_VERSION]: { entryId: hex32, input: { expectedRevision: 1, version: 1 } },
      [RPC_CHANNELS.projectContext.ARCHIVE_ENTRY]: { entryId: hex32, input: { expectedRevision: 1 } },
      [RPC_CHANNELS.projectContext.UNARCHIVE_ENTRY]: { entryId: hex32, input: { expectedRevision: 1 } },
      [RPC_CHANNELS.projectContext.RESTORE_ENTRY]: { entryId: hex32, input: { expectedRevision: 1 } },
      [RPC_CHANNELS.projectContext.RELATED_ENTRIES]: { input: { title: 't', body: 'b' } },
      [RPC_CHANNELS.projectContext.GET_DIGEST]: {},
      [RPC_CHANNELS.projectContext.FETCH_PROJECT_FILE]: { sessionId: 'sess-x', assetId: 'asset-1' },
      // POO-332 chatTransfer 控制通道：sessionId + 不透明 id（ChatTransferControlInputSchema）。
      [RPC_CHANNELS.chatTransfer.CANCEL]: { sessionId: 'sess-x', transferId: 'trf-1' },
      [RPC_CHANNELS.chatTransfer.RETRY]: { sessionId: 'sess-x', transferId: 'trf-1' },
      // POO-450 U3：编辑租约命令（acquire / renew / release 共用一条通道）。
      [RPC_CHANNELS.projectContext.EDIT_LEASE]: { assetId: 'asset-1', op: 'acquire' },
    }

    // POO-332（2026-12-11）把 chatTransfer 的 cancel / retry 两个控制通道挂进本模块
    // （外加应用提问链路的 upload_confirm / file_conflict 两个提问通道），钉数随之
    // 34 → 36；POO-385（2026-12-15）把上传引擎的 prepare / cancel 两个通道挂进本
    // 模块，钉数随之 36 → 38；POO-450 U3（2026-12-21）把编辑租约 pc:editLease 挂进
    // 本模块，钉数随之 38 → 39。钉数的作用就是逼着改动 consciously 更新（本次连载
    // 荷样例一并补齐）。
    expect(PROJECT_CONTEXT_HANDLED_CHANNELS).toHaveLength(39)
    for (const channel of PROJECT_CONTEXT_HANDLED_CHANNELS) {
      expect(`missing payload for ${channel}: ${payloads[channel] === undefined}`).toBe(`missing payload for ${channel}: false`)
    }

    const outcomes = new Map<string, string | null>()
    for (const channel of PROJECT_CONTEXT_HANDLED_CHANNELS) {
      // STAGE_CLEANUP's strict schema carries ONLY the batchId — no scope keys.
      // POO-332 的 chatTransfer 控制通道同理：载荷只有 sessionId + transferId（strict），
      // 作用域护栏在处理器里按 session 解析，不收 scope 键。
      // POO-385 的上传引擎两通道同理：载荷只有 filePath / uploadToken（strict），
      // 纯本地文件通道，不收 scope 键。
      const scopedInput = channel === RPC_CHANNELS.projectContext.STAGE_CLEANUP
        || channel === RPC_CHANNELS.projectContext.PREPARE_UPLOAD
        || channel === RPC_CHANNELS.projectContext.CANCEL_UPLOAD
        || channel === RPC_CHANNELS.chatTransfer.CANCEL
        || channel === RPC_CHANNELS.chatTransfer.RETRY
        ? { ...payloads[channel]! }
        : {
            workspaceId: WORKSPACE_ID,
            productSpaceId: PERSONAL_SPACE_ID,
            projectId: PROJECT_ID,
            ...payloads[channel]!,
          }
      try {
        await handlers.get(channel)!(ctxValue, scopedInput)
        outcomes.set(channel, null)
      } catch (error) {
        outcomes.set(channel, (error as { code?: string }).code ?? 'unknown')
      }
    }

    for (const channel of PROJECT_CONTEXT_HANDLED_CHANNELS) {
      // No channel — not even the scope-less one — may surface a gate refusal
      // or a parse failure (a parse failure would mask a broken table row).
      expect(`${channel} -> ${outcomes.get(channel) ?? 'ok'}`).not.toContain('pc_unavailable_in_personal')
      expect(`${channel} -> ${outcomes.get(channel) ?? 'ok'}`).not.toContain('VALIDATION_ERROR')
      expect(`${channel} -> ${outcomes.get(channel) ?? 'ok'}`).not.toContain('PRODUCT_SPACE_CONTEXT_REQUIRED')
    }
    // The gate demonstrably let the direct admin-backed channels THROUGH.
    expect(entered).toContain('capabilities')
    expect(entered).toContain('summary')
    expect(entered).toContain('search')
  })
})

describe('pc gate — no committed space fails closed', () => {
  it('rejects with PRODUCT_SPACE_CONTEXT_REQUIRED when no fence is committed', async () => {
    setRuntimeActiveProductSpace(null)
    setProjectContextAdminForTests({
      capabilities: async () => {
        throw new Error('not used in this test')
      },
    } as unknown as ProjectContextAdmin)
    try {
      await pcCapabilities(makeDeps(), ctx(), {
        workspaceId: WORKSPACE_ID,
        productSpaceId: PERSONAL_SPACE_ID,
        projectId: PROJECT_ID,
      })
      expect.unreachable()
    } catch (error) {
      expect((error as { code?: string }).code).toBe(PC_PRODUCT_SPACE_CONTEXT_REQUIRED)
    }
  })
})
