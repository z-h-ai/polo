import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RequestContext } from '@polo-ai/server-core/transport'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import {
  pcError,
  resetProjectContextActiveProductSpaceReaderForTests,
  resetProjectContextAdminForTests,
  setProjectContextActiveProductSpaceReaderForTests,
  setProjectContextAdminForTests,
} from '../service'
import { AdminError } from '@polo-ai/shared/admin'
import { archiveSessionAttachment } from '../inbound-archive'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'
import { SessionManager, createManagedSession } from '../../sessions/SessionManager.ts'
import { WorkspaceSessionStorage } from '@polo-ai/shared/sessions'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'

/**
 * POO-552 (U4) — archiveSessionAttachment tests.
 *
 * Plan §5 U4 acceptance:
 *   - 无项目/未授权 → skipped with ZERO admin calls
 *   - 超资料库 maxUploadBytes → skipped too_large carrying maxBytes
 *   - success → note 来自{平台}聊天：<会话标题>, source.kind='session',
 *     mode create (createAsset, never createUpload)
 *   - same-name → `<stem> (2)<ext>`; all 50 rename candidates occupied →
 *     timestamp suffix
 *   - never throws: admin faults land `failed`, payload_too_large lands
 *     skipped too_large, a vanished source lands failed
 *   - the SessionManager wiring decides no_project from the binding and
 *     fails closed on unknown sessions
 */

const ACCOUNT_ID = 'account-archive'
const SPACE_ID = 'space-archive'
const PROJECT_ID = 'project-archive'
const WORKSPACE_ID = 'ws-archive'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-archive',
  name: 'Archive Project',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-archive' },
} as unknown as TrustedProductSpaceSummary

interface AdminCallCounts {
  capabilities: number
  listAssets: number
  createAsset: number
  createUpload: number
}

let counts: AdminCallCounts
let assetNames: string[]
let createdAssetInputs: Array<Record<string, unknown>>
let failCreateAssetWith: Error | null
let failCapabilitiesWith: Error | null

function makeFakeAdmin(): unknown {
  const grant = (input: { sizeBytes: number; assetId: string }) => ({
    assetId: input.assetId,
    uploadId: 'up-archive',
    version: 1,
    uploadUrl: 'https://put.invalid/upload',
    method: 'PUT',
    requiredHeaders: { 'content-length': String(input.sizeBytes) },
    expiresAt: new Date().toISOString(),
    asset: {},
  })
  return {
    capabilities: async () => {
      counts.capabilities += 1
      if (failCapabilitiesWith) throw failCapabilitiesWith
      return {
        featureEnabled: true,
        role: 'member',
        canManage: false,
        canShare: true,
        library: { status: 'ready' },
        limits: { maxUploadBytes: 5 * 1024 * 1024, downloadUrlTtlSeconds: 60 },
      }
    },
    listAssets: async () => {
      counts.listAssets += 1
      return {
        assets: assetNames.map((name, index) => ({ id: `as-${index}`, name, revision: 1 })),
        nextCursor: null,
      }
    },
    createAsset: (_space: string, _project: string, input: Record<string, unknown>) => {
      counts.createAsset += 1
      createdAssetInputs.push(input)
      if (failCreateAssetWith) throw failCreateAssetWith
      const name = String(input.name)
      return grant({ sizeBytes: Number(input.sizeBytes ?? 1), assetId: `as-${name}` })
    },
    createUpload: () => {
      counts.createUpload += 1
      throw new Error('create mode must never reach createUpload')
    },
    completeUpload: (_space: string, _project: string, assetId: string) =>
      Promise.resolve({ published: true, asset: { id: assetId, name: assetId.replace(/^as-/, ''), currentVersion: 3 } }),
  }
}

function makeDeps(): HandlerDeps<ISessionManager> {
  return {
    sessionManager: {
      getWorkspaces: () => [{ id: WORKSPACE_ID }],
    },
    platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  } as unknown as HandlerDeps<ISessionManager>
}

const ctx = (): RequestContext => ({ clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null })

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

let realFetch: typeof globalThis.fetch | null = null
function installFakePut(): void {
  realFetch = globalThis.fetch
  globalThis.fetch = (async (_input: unknown, init?: { method?: string; body?: unknown }) => {
    if (init?.body && typeof (init.body as ReadableStream).getReader === 'function') {
      const reader = (init.body as ReadableStream<Uint8Array>).getReader()
      for (;;) {
        const { done } = await reader.read()
        if (done) break
      }
    }
    return { ok: true, status: 200, body: { cancel: async () => {} } }
  }) as unknown as typeof globalThis.fetch
}

beforeEach(() => {
  counts = { capabilities: 0, listAssets: 0, createAsset: 0, createUpload: 0 }
  assetNames = []
  createdAssetInputs = []
  failCreateAssetWith = null
  failCapabilitiesWith = null
  setProjectContextAdminForTests(makeFakeAdmin() as never)
  installFakePut()
})

afterEach(() => {
  if (realFetch) globalThis.fetch = realFetch
  realFetch = null
  setProjectContextAdminForTests(null)
  resetProjectContextActiveProductSpaceReaderForTests()
  setRuntimeActiveProductSpace(null)
  setRuntimeActiveProductSpaceAccount(null)
  setSyncTrustedProductSpaceAccountId(null)
  setTrustedProductSpaceAccountProvider(async () => null)
})

function archive(fixtureRoot: string, overrides: Partial<{ name: string; platform: string; title: string; bytes: string }> = {}) {
  const name = overrides.name ?? 'report.pdf'
  const filePath = join(fixtureRoot, name)
  writeFileSync(filePath, overrides.bytes ?? 'archive-bytes')
  return archiveSessionAttachment(makeDeps(), {
    workspaceId: WORKSPACE_ID,
    productSpaceId: SPACE_ID,
    projectId: PROJECT_ID,
    sessionTitle: overrides.title ?? '周会讨论',
    storedPath: filePath,
    name,
    platform: overrides.platform ?? 'lark',
  })
}

describe('archiveSessionAttachment — gates (U4)', () => {
  let fixtureRoot: string
  beforeEach(() => {
    fixtureRoot = mkdtempSync(join(tmpdir(), 'poo552-archive-'))
    tempRoots.push(fixtureRoot)
  })

  it('skips not_authorized with ZERO admin calls when the fence is not committed', async () => {
    // No fence commit in this test (fresh state) — the live authorization
    // gate must fail closed BEFORE any admin round-trip.
    const result = await archive(fixtureRoot)
    expect(result).toEqual({ status: 'skipped', reason: 'not_authorized' })
    expect(counts).toEqual({ capabilities: 0, listAssets: 0, createAsset: 0, createUpload: 0 })
  })
})

const tempRoots: string[] = []

describe('archiveSessionAttachment — library cap + success (U4)', () => {
  let fixtureRoot: string
  beforeEach(() => {
    fixtureRoot = mkdtempSync(join(tmpdir(), 'poo552-archive-ok-'))
    tempRoots.push(fixtureRoot)
    commitProjectFence()
  })

  it('skips too_large carrying maxBytes when the file exceeds the library cap', async () => {
    const result = await archive(fixtureRoot, { bytes: 'x'.repeat(5 * 1024 * 1024 + 1) })
    expect(result).toEqual({ status: 'skipped', reason: 'too_large', maxBytes: 5 * 1024 * 1024 })
    expect(counts.createAsset).toBe(0)
    expect(counts.listAssets).toBe(0)
  })

  it('archives with source.kind=session, the 来自飞书聊天 note and the archived name', async () => {
    const result = await archive(fixtureRoot, { name: '报价单.pdf', title: '周会讨论' })
    expect(result.status).toBe('archived')
    if (result.status !== 'archived') return
    expect(result.assetId).toBe('as-报价单.pdf')
    expect(result.version).toBe(3)
    expect(result.name).toBe('报价单.pdf')
    expect(counts.createAsset).toBe(1)
    expect(counts.createUpload).toBe(0)
    expect(createdAssetInputs[0]).toMatchObject({
      name: '报价单.pdf',
      sizeBytes: 'archive-bytes'.length,
      checksumSha256: (await import('node:crypto')).createHash('sha256').update('archive-bytes').digest('hex'),
      source: { kind: 'session', note: '来自飞书聊天：周会讨论' },
    })
  })

  it('renames onto `<stem> (2)<ext>` when the name is taken', async () => {
    assetNames = ['report.pdf']
    const result = await archive(fixtureRoot, { name: 'report.pdf' })
    expect(result.status).toBe('archived')
    if (result.status !== 'archived') return
    expect(result.name).toBe('report (2).pdf')
    expect(createdAssetInputs[0]?.name).toBe('report (2).pdf')
  })

  it('falls back to the timestamp suffix after all 50 rename candidates are occupied', async () => {
    assetNames = ['report.pdf']
    for (let n = 2; n <= 51; n += 1) assetNames.push(`report (${n}).pdf`)
    const result = await archive(fixtureRoot, { name: 'report.pdf' })
    expect(result.status).toBe('archived')
    if (result.status !== 'archived') return
    expect(result.name).toMatch(/^report-\d{14}\.pdf$/)
    expect(createdAssetInputs[0]?.name).toBe(result.name)
  })
})

describe('archiveSessionAttachment — never throws (U4)', () => {
  let fixtureRoot: string
  beforeEach(() => {
    fixtureRoot = mkdtempSync(join(tmpdir(), 'poo552-archive-fail-'))
    tempRoots.push(fixtureRoot)
    commitProjectFence()
  })

  it('maps a vanished source onto failed without admin calls', async () => {
    const missing = join(fixtureRoot, 'ghost.pdf')
    const result = await archiveSessionAttachment(makeDeps(), {
      workspaceId: WORKSPACE_ID,
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      sessionTitle: 't',
      storedPath: missing,
      name: 'ghost.pdf',
      platform: 'lark',
    })
    expect(result).toEqual({ status: 'failed', reason: 'source_unreadable' })
    expect(counts.createAsset).toBe(0)
  })

  it('lands failed (not a throw) when the upload fails mid-flight', async () => {
    failCreateAssetWith = pcError('pc_network_unreachable', 'the admin is down')
    const result = await archive(fixtureRoot)
    expect(result).toEqual({ status: 'failed', reason: 'service_unavailable' })
  })

  it('maps the upload-side payload_too_large onto skipped too_large', async () => {
    failCreateAssetWith = new AdminError('too large', 'pc_upload_too_large')
    const result = await archive(fixtureRoot)
    expect(result).toEqual({ status: 'skipped', reason: 'too_large', maxBytes: 5 * 1024 * 1024 })
  })

  it('degrades to the original name when the same-name pull fails, and still archives', async () => {
    setProjectContextAdminForTests({
      ...(makeFakeAdmin() as Record<string, unknown>),
      listAssets: async () => {
        counts.listAssets += 1
        throw new Error('list failed')
      },
    } as never)
    const result = await archive(fixtureRoot, { name: 'plan.md' })
    expect(result.status).toBe('archived')
    if (result.status !== 'archived') return
    expect(result.name).toBe('plan.md')
  })
})

describe('SessionManager.archiveSessionAttachment wiring (U4)', () => {
  function makeManagerFixture(project?: { productSpaceId?: string; projectId?: string; name?: string }) {
    const temp = mkdtempSync(join(tmpdir(), 'poo552-archive-sm-'))
    tempRoots.push(temp)
    const workspaceRoot = join(temp, 'configuration-snapshot')
    mkdirSync(workspaceRoot, { recursive: true })
    const workspace = { id: WORKSPACE_ID, name: 'Archive WS', rootPath: workspaceRoot, createdAt: Date.now() } as never
    const sm = new SessionManager({ workspace })
    const sessionId = 'session-archive-sm'
    const managed = createManagedSession(
      {
        id: sessionId,
        name: project?.name ?? '归档会话',
        createdAt: Date.now(),
        ...(project?.productSpaceId ? { productSpaceId: project.productSpaceId } : {}),
        ...(project?.projectId ? { projectId: project.projectId } : {}),
      },
      workspace,
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    const storage = sm.sessionStorage as WorkspaceSessionStorage
    storage.ensureSession(sm.getSessionStoreRoot(sessionId)!, sessionId)
    ;(sm as unknown as { projectContextFacadeDeps: unknown }).projectContextFacadeDeps = makeDeps()
    return sm
  }

  it('skips no_project with ZERO admin calls for a session without a project binding', async () => {
    commitProjectFence()
    const sm = makeManagerFixture()
    const source = join(tmpdir(), `poo552-archive-src-${Date.now()}.txt`)
    writeFileSync(source, 'bytes')
    tempRoots.push(source)

    const result = await sm.archiveSessionAttachment!({
      sessionId: 'session-archive-sm',
      storedPath: source,
      name: 'notes.txt',
      platform: 'lark',
    })
    expect(result).toEqual({ status: 'skipped', reason: 'no_project' })
    expect(counts).toEqual({ capabilities: 0, listAssets: 0, createAsset: 0, createUpload: 0 })
  })

  it('archives a project session end-to-end through the same pipeline', async () => {
    commitProjectFence()
    const sm = makeManagerFixture({ productSpaceId: SPACE_ID, projectId: PROJECT_ID, name: '周会讨论' })
    const source = join(homedir(), `.polo-poo552-archive-${Date.now()}.txt`)
    writeFileSync(source, 'project archive bytes')
    tempRoots.push(source)

    const result = await sm.archiveSessionAttachment!({
      sessionId: 'session-archive-sm',
      storedPath: source,
      name: '会议记录.md',
      platform: 'lark',
    })
    expect(result.status).toBe('archived')
    if (result.status !== 'archived') return
    expect(result.name).toBe('会议记录.md')
    expect(createdAssetInputs[0]).toMatchObject({
      source: { kind: 'session', note: '来自飞书聊天：周会讨论' },
    })
  })

  it('fails closed on an unknown session without throwing', async () => {
    commitProjectFence()
    const sm = makeManagerFixture()
    const result = await sm.archiveSessionAttachment!({
      sessionId: 'no-such-session',
      storedPath: '/nonexistent/path.txt',
      name: 'x.txt',
      platform: 'lark',
    })
    expect(result).toEqual({ status: 'failed', reason: 'session_not_found' })
  })
})
