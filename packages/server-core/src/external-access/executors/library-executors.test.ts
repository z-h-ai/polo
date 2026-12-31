import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { AdminError } from '@polo-ai/shared/admin'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RequestContext, RpcServer } from '@polo-ai/server-core/transport'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type { CapabilityExecutorContext } from '../types'
import { buildLibraryCapabilityExecutors } from './library'
import {
  resetProjectContextActiveProductSpaceReaderForTests,
  resetProjectContextAdminForTests,
  setProjectContextActiveProductSpaceReaderForTests,
  setProjectContextAdminForTests,
} from '../../project-context/service'
import type { ProjectContextAdmin } from '../../project-context/admin-client'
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

/**
 * POO-671 C4 — 域B 资料库执行器定向单测（AC-C4-7 的单元层自证）。
 *
 * pc 服务交互走 setProjectContextAdminForTests 内存夹具（对照
 * project-context/__tests__/chat-transfer-upload-one-mime.test.ts 的样式，
 * 含假 PUT fetch）；上传夹具落真实临时文件，sizeBytes/sha256 由执行器经
 * streamFileSizeAndSha256 现算后断言。
 */

const ACCOUNT_ID = 'account-lib'
const SPACE_ID = 'space-lib'
const PERSONAL_SPACE_ID = 'space-lib-personal'
const PROJECT_ID = 'proj-lib'
const WORKSPACE_ID = 'ws-lib'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-lib',
  name: 'Lib Project',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-lib' },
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
    sessionManager: { getWorkspaces: () => [{ id: WORKSPACE_ID }] },
    platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  } as unknown as HandlerDeps<ISessionManager>
}

function fakeServer(): RpcServer {
  return {
    handle: () => {},
    push: () => {},
    invokeClient: async () => null,
    hasClientCapability: () => false,
    findClientsWithCapability: () => [],
  } as unknown as RpcServer
}

function execCtx(overrides: Partial<CapabilityExecutorContext['scope']> = {}): CapabilityExecutorContext {
  return {
    scope: { accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, workspaceId: WORKSPACE_ID, ...overrides },
    projectId: null,
    source: 'cli-direct',
  }
}

/** admin 收到的调用记录（用例按需读取）。 */
let calls: {
  search: Array<Record<string, unknown>>
  getRead: Array<Record<string, unknown>>
  listAssets: Array<Record<string, unknown>>
  createAsset: Array<{ space: string; project: string; input: Record<string, unknown> }>
  createUpload: Array<{ space: string; project: string; assetId: string; input: Record<string, unknown> }>
  completeUpload: number
}

const ASSET_ROW = {
  id: 'as-1',
  name: '同名文件.md',
  tags: [],
  uploaderUserId: 'u1',
  uploaderDisplayName: '用户',
  source: { kind: 'file', note: null },
  status: 'active',
  currentVersion: 2,
  revision: 7,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
  trashedAt: null,
  trashExpiresAt: null,
  deletedById: null,
  current: { version: 2, sizeBytes: 5, mime: 'text/markdown', processing: 'indexed' },
}

const ASSET_LIST_RESPONSE = {
  assets: [ASSET_ROW],
  canManage: false,
}

const READ_PAGE_RESPONSE = {
  kind: 'text',
  version: 2,
  name: '同名文件.md',
  layer: 'material',
  content: 'hello',
  nextOffset: null,
}

const SCOPED_SEARCH_RESPONSE = {
  degraded: false,
  scope: 'files',
  hits: [
    { kind: 'asset', layer: 'material', assetId: 'as-1', version: 2, name: '同名文件.md', snippet: 'hello', score: 3 },
  ],
}

const CAPS_BASE = {
  featureEnabled: true,
  role: 'member',
  canManage: false,
  canShare: true,
  library: { status: 'ready' },
  limits: { maxUploadBytes: 5 * 1024 * 1024, downloadUrlTtlSeconds: 60 },
}

function grant(sizeBytes: number, assetId: string) {
  return {
    assetId,
    uploadId: 'up-lib',
    version: 1,
    uploadUrl: 'https://put.invalid/upload',
    method: 'PUT',
    requiredHeaders: { 'content-length': String(sizeBytes) },
    expiresAt: new Date().toISOString(),
    asset: {},
  }
}

function makeFakeAdmin(): ProjectContextAdmin {
  return {
    capabilities: async () => ({ ...CAPS_BASE }),
    search: async (_space: string, _project: string, query: Record<string, unknown>) => {
      calls.search.push(query)
      return SCOPED_SEARCH_RESPONSE
    },
    getRead: async (_space: string, _project: string, _assetId: string, _version?: number, _offset?: number) => {
      calls.getRead.push({})
      return READ_PAGE_RESPONSE
    },
    listAssets: async (_space: string, _project: string, query: Record<string, unknown>) => {
      calls.listAssets.push(query)
      return ASSET_LIST_RESPONSE
    },
    getAsset: async () => ({ asset: ASSET_ROW }),
    createAsset: async (space: string, project: string, input: Record<string, unknown>) => {
      calls.createAsset.push({ space, project, input })
      const name = String((input as { name: string }).name)
      return grant(Number((input as { sizeBytes: number }).sizeBytes), `as-${name}`)
    },
    createUpload: async (space: string, project: string, assetId: string, input: Record<string, unknown>) => {
      calls.createUpload.push({ space, project, assetId, input })
      return grant(Number((input as { sizeBytes: number }).sizeBytes), 'as-replace')
    },
    completeUpload: async (_space: string, _project: string, assetId: string) => {
      calls.completeUpload += 1
      return { published: true, asset: { id: assetId, name: assetId.replace(/^as-/, ''), currentVersion: 3 } }
    },
  } as unknown as ProjectContextAdmin
}

let realFetch: typeof globalThis.fetch | null = null

function installFakePut(): void {
  realFetch = globalThis.fetch
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: unknown }) => {
    if (init?.body && typeof (init.body as ReadableStream).getReader === 'function') {
      const reader = (init.body as ReadableStream<Uint8Array>).getReader()
      for (;;) {
        const { done } = await reader.read()
        if (done) break
      }
    }
    void input
    return { ok: true, status: 200, body: { cancel: async () => {} } }
  }) as unknown as typeof globalThis.fetch
}

function restorePut(): void {
  if (realFetch) globalThis.fetch = realFetch
  realFetch = null
}

const deps = makeDeps()
const executors = buildLibraryCapabilityExecutors(deps, fakeServer())
const call = (id: string, args: unknown, ctx: CapabilityExecutorContext = execCtx()) =>
  executors.get(id)!(args, ctx) as Promise<{ ok: boolean; error?: string; message?: string; data?: unknown }>

function commitEnterpriseFence(): void {
  setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setProjectContextActiveProductSpaceReaderForTests((id, productSpaceId) =>
    id === ACCOUNT_ID && productSpaceId === SPACE_ID ? ENTERPRISE_SPACE : null)
}

function commitPersonalFence(): void {
  setRuntimeActiveProductSpace(PERSONAL_SPACE_ID, 'personal')
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setProjectContextActiveProductSpaceReaderForTests((id, productSpaceId) =>
    id === ACCOUNT_ID && productSpaceId === PERSONAL_SPACE_ID ? PERSONAL_SPACE : null)
}

beforeEach(() => {
  calls = { search: [], getRead: [], listAssets: [], createAsset: [], createUpload: [], completeUpload: 0 }
  commitEnterpriseFence()
  setProjectContextAdminForTests(makeFakeAdmin())
  installFakePut()
})

afterEach(() => {
  restorePut()
  setProjectContextAdminForTests(null)
  resetProjectContextActiveProductSpaceReaderForTests()
  setRuntimeActiveProductSpace(null)
  setRuntimeActiveProductSpaceAccount(null)
  setSyncTrustedProductSpaceAccountId(null)
  setTrustedProductSpaceAccountProvider(async () => null)
})

describe('library executors — 读路径（AC-C4-7 search/read/list）', () => {
  it('library.search 传 q/scope/limit；scope 存在时 tag 分支不发送（r2.1 修正 2）', async () => {
    const scoped = await call('library.search', { projectId: PROJECT_ID, q: '方案', scope: 'files', tag: 'ignored', limit: 10 })
    expect(scoped.ok).toBe(true)
    expect(calls.search[0]).toEqual({ q: '方案', scope: 'files', limit: 10 })

    await call('library.search', { projectId: PROJECT_ID, q: '方案', tag: '合同' })
    expect(calls.search[1]).toEqual({ q: '方案', tag: '合同', limit: 20 })

    const result = await call('library.search', { projectId: PROJECT_ID, q: '方案' })
    expect(result.ok).toBe(true)
    expect(calls.search[2]).toEqual({ q: '方案', limit: 20 })
  })

  it('library.read 恒分页（offset 缺省 0），版本透传', async () => {
    const result = await call('library.read', { projectId: PROJECT_ID, assetId: 'as-1' })
    expect(result.ok).toBe(true)
    expect(result.data).toEqual(READ_PAGE_RESPONSE)
    expect(result.message).toContain('同名文件.md')

    await call('library.read', { projectId: PROJECT_ID, assetId: 'as-1', version: 1, offset: 16 })
    expect(calls.getRead).toHaveLength(2)
  })

  it('library.list 走 active 视图分页并透传 q/tag/limit/cursor', async () => {
    const result = await call('library.list', { projectId: PROJECT_ID, tag: '合同', limit: 5, cursor: 'cur-1' })
    expect(result.ok).toBe(true)
    expect(calls.listAssets[0]).toEqual({ view: 'active', tag: '合同', limit: 5, cursor: 'cur-1' })
    expect(result.data).toEqual({ assets: [ASSET_ROW], nextCursor: null })
  })

  it('服务层 pc_* 码原样回（pc_not_found），不吞细节', async () => {
    setProjectContextAdminForTests({
      getRead: async () => {
        throw new AdminError('Asset not found', 'pc_not_found', { status: 404 })
      },
    } as unknown as ProjectContextAdmin)
    const result = await call('library.read', { projectId: PROJECT_ID, assetId: 'as-missing' })
    expect(result.ok).toBe(false)
    expect(result.error).toBe('pc_not_found')
  })
})

describe('library upload — 冲突三策略（AC-C4-7 补丁 27）', () => {
  let fixtureRoot: string

  beforeEach(() => {
    // validateFilePath 的包容域是 home ∪ temp ∪ 允许目录；夹具随 home 前缀
    // （对照 chat-transfer-upload-one-mime.test.ts）。
    fixtureRoot = mkdtempSync(join(homedir(), '.polo-poo671-lib-'))
  })

  afterEach(() => {
    rmSync(fixtureRoot, { recursive: true, force: true })
  })

  it('默认 onConflict=error：同名预检命中即 EXT_ACCESS_CONFLICT + data.conflicts，未发起上传', async () => {
    writeFileSync(join(fixtureRoot, '同名文件.md'), 'hello')
    const result = await call('library.upload', { projectId: PROJECT_ID, filePath: join(fixtureRoot, '同名文件.md') })
    expect(result.ok).toBe(false)
    expect(result.error).toBe('EXT_ACCESS_CONFLICT')
    expect(result.data).toEqual({ conflicts: [{ name: '同名文件.md', assetId: 'as-1' }] })
    expect(calls.createAsset).toHaveLength(0)
    expect(calls.createUpload).toHaveLength(0)
    expect(calls.completeUpload).toBe(0)
    expect(result.message).toContain('未发起上传')
  })

  it('显式 replace：mode replace 带 assetId+expectedRevision（预检冻结），上传完成', async () => {
    writeFileSync(join(fixtureRoot, '同名文件.md'), 'hello')
    const result = await call('library.upload', {
      projectId: PROJECT_ID,
      filePath: join(fixtureRoot, '同名文件.md'),
      onConflict: 'replace',
    })
    expect(result.ok).toBe(true)
    expect(calls.createUpload).toHaveLength(1)
    expect(calls.createUpload[0]).toMatchObject({ assetId: 'as-1', input: { expectedRevision: 7 } })
    expect((result.data as { mode: string }).mode).toBe('replace')
    expect(calls.createAsset).toHaveLength(0)
  })

  it('keep_both：同名也走 create 同名新建', async () => {
    writeFileSync(join(fixtureRoot, '同名文件.md'), 'hello')
    const result = await call('library.upload', {
      projectId: PROJECT_ID,
      filePath: join(fixtureRoot, '同名文件.md'),
      onConflict: 'keep_both',
    })
    expect(result.ok).toBe(true)
    expect(calls.createAsset).toHaveLength(1)
    expect(calls.createUpload).toHaveLength(0)
    expect((result.data as { mode: string }).mode).toBe('create')
  })

  it('无同名资产时默认 error 直接上传（mode create）', async () => {
    writeFileSync(join(fixtureRoot, '新的文件.md'), 'hello')
    const result = await call('library.upload', { projectId: PROJECT_ID, filePath: join(fixtureRoot, '新的文件.md') })
    expect(result.ok).toBe(true)
    expect(calls.createAsset).toHaveLength(1)
    expect((result.data as { mode: string }).mode).toBe('create')
  })

  it('assetSourceKind 固定 file、sizeBytes/sha256 现算、name 缺省取 basename、tags/mime 透传', async () => {
    const bytes = 'hello'
    const filePath = join(fixtureRoot, '计划.md')
    writeFileSync(filePath, bytes)
    const result = await call('library.upload', {
      projectId: PROJECT_ID,
      filePath,
      mime: 'text/markdown',
      tags: ['方案', '2026'],
    })
    expect(result.ok).toBe(true)
    expect(calls.createAsset).toHaveLength(1)
    const { input } = calls.createAsset[0]!
    expect(input.name).toBe('计划.md')
    expect(input.sizeBytes).toBe(bytes.length)
    expect(input.checksumSha256).toBe(createHash('sha256').update(bytes).digest('hex'))
    expect(input.mime).toBe('text/markdown')
    expect(input.tags).toEqual(['方案', '2026'])
    // r2.1 修正 2：来源固定 'file'（缺省落 'session' 会标成「来自对话」）。
    expect((input.source as { kind: string }).kind).toBe('file')
  })

  it('相对路径被 schema 拒（validation_error 带 filePath 路径）', async () => {
    const result = await call('library.upload', { projectId: PROJECT_ID, filePath: 'relative/file.md' })
    expect(result.ok).toBe(false)
    expect(result.error).toBe('validation_error')
    expect(result.message).toContain('filePath')
    expect(calls.listAssets).toHaveLength(0)
  })

  it('敏感清单文件拒绝上传（pc_forbidden），不进预检', async () => {
    writeFileSync(join(fixtureRoot, '.env'), 'SECRET=1')
    const result = await call('library.upload', { projectId: PROJECT_ID, filePath: join(fixtureRoot, '.env') })
    expect(result.ok).toBe(false)
    expect(result.error).toBe('pc_forbidden')
    expect(calls.listAssets).toHaveLength(0)
    expect(calls.createAsset).toHaveLength(0)
  })

  it('同名预检超时（10s 护栏）按 pc_service_unavailable 拒绝，不带病上传', async () => {
    setProjectContextAdminForTests({
      listAssets: async () => new Promise(() => {
        /* 大库挂死：永不返回，触发 10s 护栏 */
      }),
    } as unknown as ProjectContextAdmin)
    writeFileSync(join(fixtureRoot, 'slow.md'), 'hello')
    const result = await call('library.upload', { projectId: PROJECT_ID, filePath: join(fixtureRoot, 'slow.md') })
    expect(result.ok).toBe(false)
    expect(result.error).toBe('pc_service_unavailable')
    expect(result.message).toContain('超时')
    expect(calls.createAsset).toHaveLength(0)
    expect(calls.createUpload).toHaveLength(0)
  }, 15_000)

  it('预检阶段的 pc_signin_required 原样回，不发起上传', async () => {
    setProjectContextAdminForTests({
      listAssets: async () => {
        throw new AdminError('Sign in required', 'pc_signin_required', { status: 401 })
      },
    } as unknown as ProjectContextAdmin)
    writeFileSync(join(fixtureRoot, 'x.md'), 'hello')
    const result = await call('library.upload', { projectId: PROJECT_ID, filePath: join(fixtureRoot, 'x.md') })
    expect(result.ok).toBe(false)
    expect(result.error).toBe('pc_signin_required')
    expect(calls.createAsset).toHaveLength(0)
  })
})

describe('library executors — 个人空间与空间边界', () => {
  it('个人已提交空间同样开门（pc 门 PSP-07）：list 正常返回', async () => {
    commitPersonalFence()
    const result = await call('library.list', { projectId: PROJECT_ID }, execCtx({ productSpaceId: PERSONAL_SPACE_ID }))
    expect(result.ok).toBe(true)
    expect(calls.listAssets[0]).toMatchObject({ view: 'active', limit: 50 })
  })

  it('workspace 边界：合成的 RequestContext 语义由 pc 服务门复核（非法 projectId 拒绝）', async () => {
    const result = await call('library.list', { projectId: '   ' })
    expect(result.ok).toBe(false)
    // pc 服务层的传输一致性词表（assertRequestedProject）原样回。
    expect(result.error).toBe('VALIDATION_ERROR')
  })
})
