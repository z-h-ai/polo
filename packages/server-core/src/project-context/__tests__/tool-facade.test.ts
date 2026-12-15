import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  createProjectContextToolFacade,
  resetProjectContextUnindexedCountCacheForTests,
} from '../tool-facade'
import {
  setProjectContextActiveProductSpaceReaderForTests,
  resetProjectContextActiveProductSpaceReaderForTests,
  setProjectContextAdminForTests,
  resetProjectContextAdminForTests,
} from '../service'
import {
  setProjectContextFetchBodyForTests,
  setProjectContextLocalRootForTests,
  setProjectContextRegistryDirForTests,
} from '../local-files'
import { resetProjectContextLineTextCacheForTests, setProjectContextLineTextConverterForTests } from '../line-text'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'
import { AdminError } from '@polo-ai/shared/admin'
import type {
  PcEntryMutationResponse,
  PcReadPageResponse,
  PcScopedSearchResponse,
} from '@polo-ai/shared/admin/project-context-contract'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type { ProjectContextAdmin } from '../admin-client'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'

/**
 * POO-196 facade factory tests (POO-261 C6 shapes: scoped search with
 * layer-bearing hits, paged text reads, entry reads, and the original-file
 * fetch including the automatic fallback for unreadable text).
 *
 * The service seams (setProjectContextActiveProductSpaceReaderForTests /
 * setProjectContextAdminForTests) plus the runtime fence setters stand in for
 * the committed enterprise ProductSpace state, so the full
 * requireProjectContextScope gate runs for real inside every facade call.
 * The original-file tests pin the local root + registry dir to throwaway
 * temp directories via the local-files seams.
 */

const ACCOUNT_ID = 'account-1'
const SPACE_ID = 'space-1'
const PERSONAL_SPACE_ID = 'space-personal'
const PROJECT_ID = 'project-1'
const WORKSPACE_ID = 'ws-1'
const SESSION_ID = 'session-1'

// Test summary fixture: the opaque-id brands are nominal, so the plain object
// is cast — the service only reads id/kind/role/accessMode/name off it.
const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-1',
  name: '测试企业空间',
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

interface SessionRecordLike {
  id: string
  productSpaceId?: string
  projectId?: string
  workspaceId?: string
  projectContext?: { name?: string }
}

function makeDeps(sessions: SessionRecordLike[]): HandlerDeps<ISessionManager> {
  return {
    sessionManager: {
      getSessions: () => sessions,
      // getBoundWorkspace resolves the caller workspace through this list.
      getWorkspaces: () => [{ id: WORKSPACE_ID }],
    },
    platform: {
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    },
  } as unknown as HandlerDeps<ISessionManager>
}

const PROJECT_SESSION: SessionRecordLike = {
  id: SESSION_ID,
  productSpaceId: SPACE_ID,
  projectId: PROJECT_ID,
  workspaceId: WORKSPACE_ID,
  projectContext: { name: '示例项目' },
}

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

/** Deterministic in-memory byte transport for the local fetch flow. */
function stubLocalBytes(bytes = 'LOCAL BYTES'): void {
  const encoder = new TextEncoder()
  setProjectContextFetchBodyForTests(async () => {
    const payload = encoder.encode(bytes)
    let sent = false
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          controller.enqueue(payload)
          sent = true
        } else {
          controller.close()
        }
      },
    })
  })
}

beforeEach(() => {
  commitProjectFence()
})

afterEach(async () => {
  resetProjectContextActiveProductSpaceReaderForTests()
  resetProjectContextAdminForTests()
  setProjectContextLocalRootForTests(null)
  setProjectContextRegistryDirForTests(null)
  setProjectContextFetchBodyForTests(null)
  setRuntimeActiveProductSpace(null)
  setSyncTrustedProductSpaceAccountId(null)
  setTrustedProductSpaceAccountProvider(async () => null)
})

describe('createProjectContextToolFacade — fail-closed construction', () => {
  it('returns null when the session is not a project session (no productSpaceId)', () => {
    const facade = createProjectContextToolFacade({
      deps: makeDeps([{ id: SESSION_ID }]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).toBeNull()
  })

  it('returns null when the session carries no projectId binding (POO-205)', () => {
    // POO-205: the project — inside the organization space — owns the asset
    // scope; a space-bound session without the immutable projectId can never
    // address one, so the facade must not exist at all.
    const facade = createProjectContextToolFacade({
      deps: makeDeps([{ id: SESSION_ID, productSpaceId: SPACE_ID, workspaceId: WORKSPACE_ID }]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).toBeNull()
  })

  it('returns null when the session is bound to a DIFFERENT space than the committed one', () => {
    const facade = createProjectContextToolFacade({
      deps: makeDeps([{ id: SESSION_ID, productSpaceId: 'space-other', projectId: PROJECT_ID, workspaceId: WORKSPACE_ID }]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).toBeNull()
  })

  it('returns null when the session does not exist', () => {
    const facade = createProjectContextToolFacade({
      deps: makeDeps([{ id: SESSION_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID, workspaceId: WORKSPACE_ID }]),
      sessionId: 'session-unknown',
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).toBeNull()
  })

  it('returns null when no committed fence exists', () => {
    setRuntimeActiveProductSpace(null)
    const facade = createProjectContextToolFacade({
      deps: makeDeps([{ id: SESSION_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID, workspaceId: WORKSPACE_ID }]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).toBeNull()
  })

  it('rejects calls for a workspace that does not match the session record (per-call gate)', async () => {
    // Construction-time pre-check only covers the project binding; the
    // workspace binding is enforced per call inside requireProjectContextScope
    // (getBoundWorkspace) — the facade exists but every call fails closed.
    const facade = createProjectContextToolFacade({
      deps: makeDeps([{ id: SESSION_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID, workspaceId: WORKSPACE_ID }]),
      sessionId: SESSION_ID,
      workspaceId: 'ws-other',
    })
    expect(facade).not.toBeNull()

    const read = await facade!.read({ assetId: 'asset-1' })
    expect(read.ok).toBe(false)
    if (!read.ok) {
      // workspace_context_mismatch collapses to the generic unavailable code.
      expect(read.error).toBe('pc_service_unavailable')
    }
    const search = await facade!.search({ query: 'anything', scope: 'files' })
    expect(search).toEqual({ degraded: true, hits: [] })
  })
})

describe('createProjectContextToolFacade — authorized project session', () => {
  it('builds a facade for a session bound to the committed space', () => {
    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).not.toBeNull()
  })

  it('search maps the SCOPED admin response through with layer-bearing hits and rides scope', async () => {
    const adminSearchResponse: PcScopedSearchResponse = {
      degraded: false,
      scope: 'facts',
      hits: [
        { kind: 'entry', layer: 'fact', entryId: 'entry-1', version: 4, title: '部署结论', body: '采用 B 计划', score: 0.91 },
        { kind: 'asset', layer: 'material', assetId: 'asset-7', version: 2, name: '会议记录.docx', snippet: '议题一', score: 0.4 },
      ],
    }
    const searches: Array<{ productSpaceId: string; projectId: string; query: { q: string; scope?: string; limit?: number } }> = []
    setProjectContextAdminForTests({
      search: async (productSpaceId: string, projectId: string, query: { q: string; scope?: string; limit?: number }) => {
        searches.push({ productSpaceId, projectId, query })
        return adminSearchResponse
      },
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).not.toBeNull()

    const result = await facade!.search({ query: '定稿', scope: 'facts', limit: 5 })
    expect(result.degraded).toBe(false)
    expect(result.hits).toHaveLength(2)
    // Entry hits: the id/title/body map onto the facade hit (layer=fact).
    expect(result.hits[0]).toEqual({
      kind: 'entry', id: 'entry-1', version: 4, name: '部署结论', layer: 'fact', text: '采用 B 计划', score: 0.91,
    })
    // Asset hits: snippet rides as text, layer through untouched.
    expect(result.hits[1]).toEqual({
      kind: 'asset', id: 'asset-7', version: 2, name: '会议记录.docx', layer: 'material', text: '议题一', score: 0.4,
    })
    // The admin call addressed the session's OWN committed space + project,
    // and the tool's REQUIRED scope reached the wire.
    expect(searches).toHaveLength(1)
    expect(searches[0]?.productSpaceId).toBe(SPACE_ID)
    expect(searches[0]?.projectId).toBe(PROJECT_ID)
    expect(searches[0]?.query.q).toBe('定稿')
    expect(searches[0]?.query.scope).toBe('facts')
    expect(searches[0]?.query.limit).toBe(5)
  })

  it('read maps the PAGED admin response through (name/layer/nextOffset) and always pages (offset defaults 0)', async () => {
    const adminReadResponse: PcReadPageResponse = {
      kind: 'text',
      version: 3,
      name: '产品定稿.md',
      layer: 'fact',
      content: 'SHARED BODY',
      nextOffset: 2048,
    }
    const reads: Array<{ productSpaceId: string; projectId: string; assetId: string; version?: number; offset?: number }> = []
    setProjectContextAdminForTests({
      getRead: async (productSpaceId: string, projectId: string, assetId: string, version?: number, offset?: number) => {
        reads.push({ productSpaceId, projectId, assetId, version, offset })
        return adminReadResponse
      },
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).not.toBeNull()

    const result = await facade!.read({ assetId: 'asset-1', version: 3 })
    expect(result.ok).toBe(true)
    if (result.ok && result.kind === 'text') {
      expect(result.content).toBe('SHARED BODY')
      expect(result.version).toBe(3)
      expect(result.name).toBe('产品定稿.md')
      expect(result.layer).toBe('fact')
      expect(result.nextOffset).toBe(2048)
    }
    expect(reads).toEqual([
      { productSpaceId: SPACE_ID, projectId: PROJECT_ID, assetId: 'asset-1', version: 3, offset: 0 },
    ])
  })

  it('read without an explicit offset STILL pages (offset=0) so nextOffset/name/layer ride', async () => {
    const reads: Array<{ offset?: number }> = []
    setProjectContextAdminForTests({
      getRead: async (_s: string, _p: string, _a: string, _v: number | undefined, offset?: number) => {
        reads.push({ offset })
        return { kind: 'text', version: 1, name: 'n', layer: 'material', content: 'x', nextOffset: null }
      },
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    await facade!.read({ assetId: 'asset-1' })
    expect(reads[0]?.offset).toBe(0)
  })

  it('read with entryId answers the entry DTO (title/body/source/version) via getEntry', async () => {
    // Test fixture: the opaque-id brands are nominal, so the plain object is
    // cast — the facade only reads title/body/source/version off the entry.
    const entryResponse = {
      entry: {
        id: 'entry-1',
        title: '部署 SOP',
        bodyPreview: '部署',
        body: '1. 构建 2. 发布',
        source: { kind: 'session', title: '发布会准备' },
        sourceNotice: null,
        status: 'active',
        revision: 2,
        version: 3,
        createdById: 'u',
        createdByName: 'Alice',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastEditedById: null,
        lastEditedByName: null,
        lastEditedAt: null,
        archivedAt: null,
        archivedById: null,
        archivedByName: null,
        trashedAt: null,
        trashExpiresAt: null,
        deletedById: null,
        deletedByName: null,
      },
    } as unknown as PcEntryMutationResponse
    setProjectContextAdminForTests({
      getEntry: async (productSpaceId: string, projectId: string, entryId: string) => {
        expect(productSpaceId).toBe(SPACE_ID)
        expect(projectId).toBe(PROJECT_ID)
        expect(entryId).toBe('entry-1')
        return entryResponse
      },
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.read({ entryId: 'entry-1' })
    expect(result.ok).toBe(true)
    if (result.ok && result.kind === 'entry') {
      expect(result.title).toBe('部署 SOP')
      expect(result.body).toBe('1. 构建 2. 发布')
      expect(result.version).toBe(3)
      expect(result.source).toEqual({ kind: 'session', title: '发布会准备' })
    }
  })

  it('read with original:true fetches the file into the temp project folder and returns the path', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'pc-local-root-'))
    const tempRegistry = await mkdtemp(path.join(tmpdir(), 'pc-local-registry-'))
    setProjectContextLocalRootForTests(tempRoot)
    setProjectContextRegistryDirForTests(tempRegistry)
    stubLocalBytes()
    let downloadCalls = 0
    setProjectContextAdminForTests({
      getAsset: async (_s: string, _p: string, assetId: string) => ({
        asset: {
          id: assetId,
          name: '报表.xlsx',
          current: { version: 4, checksumSha256: null, confirmedAt: null },
        },
      }),
      getDownload: async () => {
        downloadCalls += 1
        return { url: 'unused', expiresAt: '', name: '报表.xlsx', mime: '', sizeBytes: 1, disposition: 'attachment' }
      },
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.read({ assetId: 'asset-x', original: true })
    expect(result.ok).toBe(true)
    // The root resolves symlinks (macOS /tmp → /private/tmp) before any
    // containment judgment — the assertion compares the REAL root.
    const realRoot = await realpath(tempRoot)
    if (result.ok && result.kind === 'original') {
      expect(result.version).toBe(4)
      expect(result.name).toBe('报表.xlsx')
      expect(result.layer).toBe('material')
      expect(result.reused).toBe(false)
      // Path components are ALL trusted-side: root/space/project name.
      expect(result.path.startsWith(realRoot)).toBe(true)
      expect(result.path.includes('测试企业空间')).toBe(true)
      expect(result.path.includes('示例项目')).toBe(true)
      expect(downloadCalls).toBe(1)
    }

    // Second call: the registered copy IS the current version → reused,
    // no second download.
    const again = await facade!.read({ assetId: 'asset-x', original: true })
    expect(again.ok).toBe(true)
    if (again.ok && again.kind === 'original') {
      expect(again.reused).toBe(true)
      expect(again.path).toBe(result.ok && result.kind === 'original' ? result.path : '')
    }
    expect(downloadCalls).toBe(1)
  })

  it('read falls back to the ORIGINAL file when the parsed text is unreadable (pc_content_not_indexed)', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'pc-local-root-'))
    const tempRegistry = await mkdtemp(path.join(tmpdir(), 'pc-local-registry-'))
    setProjectContextLocalRootForTests(tempRoot)
    setProjectContextRegistryDirForTests(tempRegistry)
    stubLocalBytes()
    setProjectContextAdminForTests({
      getRead: async () => {
        throw new AdminError('content not indexed', 'pc_content_not_indexed', { status: 409 })
      },
      getAsset: async (_s: string, _p: string, assetId: string) => ({
        asset: {
          id: assetId,
          name: '扫描.pdf',
          current: { version: 1, checksumSha256: null, confirmedAt: '2026-01-01T00:00:00.000Z' },
        },
      }),
      getDownload: async () => ({ url: 'unused', expiresAt: '', name: '扫描.pdf', mime: '', sizeBytes: 1, disposition: 'attachment' }),
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.read({ assetId: 'asset-fallback' })
    expect(result.ok).toBe(true)
    if (result.ok && result.kind === 'original') {
      expect(result.textUnavailable).toBe(true)
      expect(result.layer).toBe('fact')
      expect(result.path.startsWith(await realpath(tempRoot))).toBe(true)
    }
  })

  it('read maps an admin 404 onto ok:false error="pc_not_found"', async () => {
    setProjectContextAdminForTests({
      getRead: async () => {
        throw new AdminError('Project file not found', 'pc_not_found', { status: 404 })
      },
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).not.toBeNull()

    const result = await facade!.read({ assetId: 'missing' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toBe('pc_not_found')
    }
  })

  it('degrades search to empty hits when the fence is revoked mid-session (scope CAS)', async () => {
    setProjectContextAdminForTests({
      search: async () => {
        throw new AdminError('unreachable', 'SERVER_ERROR', { status: 500 })
      },
    } as unknown as ProjectContextAdmin)
    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).not.toBeNull()

    // The session leaves the committed fence after the facade was built —
    // every call re-gates, so the revocation is honored immediately.
    setRuntimeActiveProductSpace(null)

    const search = await facade!.search({ query: 'anything', scope: 'files' })
    expect(search).toEqual({ degraded: true, hits: [] })

    const read = await facade!.read({ assetId: 'asset-1' })
    expect(read.ok).toBe(false)
    if (!read.ok) {
      expect(read.error).toBe('pc_service_unavailable')
    }
  })
})

describe('createProjectContextToolFacade — committed personal space (POO-269 D7)', () => {
  /** Re-commits the runtime fence + trusted mirror for the PERSONAL space. */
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

  it('builds a facade for a session bound to the committed PERSONAL space (former fail-closed face)', () => {
    commitPersonalFence()
    const facade = createProjectContextToolFacade({
      deps: makeDeps([{ id: SESSION_ID, productSpaceId: PERSONAL_SPACE_ID, projectId: PROJECT_ID, workspaceId: WORKSPACE_ID }]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).not.toBeNull()
  })

  it('search re-gates per call and reaches the admin adapter from the personal space', async () => {
    commitPersonalFence()
    // POO-261 C6: the scoped search response (facts/files dirs, layer marks)
    // rides the compat schema; a personal-space sight is the same shape.
    const adminSearchResponse = {
      degraded: false,
      scope: 'files' as const,
      hits: [
        {
          kind: 'asset' as const,
          layer: 'material' as const,
          assetId: 'asset-p-1',
          version: 1,
          name: '个人资料.md',
          snippet: '放进项目的资料',
          score: 0.8,
        },
      ],
    }
    const searches: Array<{ productSpaceId: string; projectId: string; query: { q: string; scope?: string; limit?: number } }> = []
    setProjectContextAdminForTests({
      search: async (productSpaceId: string, projectId: string, query: { q: string; scope?: string; limit?: number }) => {
        searches.push({ productSpaceId, projectId, query: { q: query.q, scope: query.scope } })
        return adminSearchResponse
      },
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([{ id: SESSION_ID, productSpaceId: PERSONAL_SPACE_ID, projectId: PROJECT_ID, workspaceId: WORKSPACE_ID }]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).not.toBeNull()

    const result = await facade!.search({ query: '资料', scope: 'files' })
    expect(result.degraded).toBe(false)
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0]?.id).toBe('asset-p-1')
    expect(result.hits[0]?.layer).toBe('material')
    // The admin call addressed the session's OWN committed personal space.
    expect(searches).toEqual([
      { productSpaceId: PERSONAL_SPACE_ID, projectId: PROJECT_ID, query: { q: '资料', scope: 'files' } },
    ])
  })

  it('stays fail-closed once the personal fence leaves (per-call gate)', async () => {
    commitPersonalFence()
    const facade = createProjectContextToolFacade({
      deps: makeDeps([{ id: SESSION_ID, productSpaceId: PERSONAL_SPACE_ID, projectId: PROJECT_ID, workspaceId: WORKSPACE_ID }]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).not.toBeNull()

    setRuntimeActiveProductSpace(null)
    const search = await facade!.search({ query: 'anything', scope: 'files' })
    expect(search).toEqual({ degraded: true, hits: [] })
    const read = await facade!.read({ assetId: 'asset-p-1' })
    expect(read.ok).toBe(false)
    if (!read.ok) {
      expect(read.error).toBe('pc_service_unavailable')
    }
  })
})

describe('createProjectContextToolFacade — local-copy-first read (POO-385)', () => {
  /**
   * Seeds a registry + a real on-disk copy for `asset-1`, exactly the state
   * a prior fetch/upload leaves behind. The read must answer from THIS file
   * — every admin read spy in this describe records calls and must stay
   * empty on the local-hit paths.
   */
  let seededDirs: Array<{ root: string; registry: string }>

  async function seedLocalCopy(
    fileName: string,
    body: string,
    registeredVersion = 3,
    record?: { name?: string; layer?: 'fact' | 'material' },
  ): Promise<string> {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'pc-local-root-'))
    const tempRegistry = await mkdtemp(path.join(tmpdir(), 'pc-local-registry-'))
    setProjectContextLocalRootForTests(tempRoot)
    setProjectContextRegistryDirForTests(tempRegistry)
    seededDirs.push({ root: tempRoot, registry: tempRegistry })
    const projectDir = path.join(await realpath(tempRoot), '测试企业空间', '示例项目')
    await mkdir(projectDir, { recursive: true })
    const filePath = path.join(projectDir, fileName)
    await writeFile(filePath, body, 'utf8')
    await writeFile(path.join(tempRegistry, `${SPACE_ID}.json`), JSON.stringify({
      spaceFolder: '测试企业空间',
      projects: { [PROJECT_ID]: { folder: '示例项目', files: { 'asset-1': { path: filePath, version: registeredVersion, fetchedAt: '', ...record } } } },
    }), 'utf8')
    return filePath
  }

  beforeEach(() => {
    seededDirs = []
    commitProjectFence()
  })

  afterEach(async () => {
    resetProjectContextLineTextCacheForTests()
    for (const seeded of seededDirs.splice(0)) {
      await rm(seeded.root, { recursive: true, force: true }).catch(() => {})
      await rm(seeded.registry, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('a registered copy answers WITHOUT any admin read (PFR-59), paged at 16_000 chars', async () => {
    // One single-line body: 16k A + 16k B + 9k C — page boundaries land
    // exactly on the character budget (no newline offsets to track).
    const filePath = await seedLocalCopy('产品定稿.md', `${'A'.repeat(16_000)}${'B'.repeat(16_000)}${'C'.repeat(9_000)}`)
    const reads: Array<{ assetId: string; version?: number; offset?: number }> = []
    // POO-385 review F5: the version-less read now spends ONE lightweight
    // getAsset probe proving the registered version is the remote current
    // — content reads (getRead) must still be ZERO on the local-hit path.
    let assetProbes = 0
    setProjectContextAdminForTests({
      getAsset: async (_s: string, _p: string, assetId: string) => {
        assetProbes += 1
        return { asset: { id: assetId, name: '产品定稿.md', currentVersion: 3 } }
      },
      getRead: async (_s: string, _p: string, assetId: string, version?: number, offset?: number) => {
        reads.push({ assetId, version, offset })
        return { kind: 'text', version: 3, name: '产品定稿.md', layer: 'fact', content: 'ADMIN BODY', nextOffset: null }
      },
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const first = await facade!.read({ assetId: 'asset-1' })
    expect(first.ok).toBe(true)
    if (first.ok && first.kind === 'text') {
      // Page 1: exactly the 16_000-char budget, offset semantics identical
      // to the admin pages (code units), name/layer from the registry.
      expect(first.content).toBe('A'.repeat(16_000))
      expect(first.nextOffset).toBe(16_000)
      expect(first.version).toBe(3)
      expect(first.name).toBe('产品定稿.md')
      expect(first.layer).toBe('material')
    }
    expect(reads).toEqual([])
    expect(assetProbes).toBe(1)

    // Continuing pages ride the SAME local view — no admin anywhere.
    const second = await facade!.read({ assetId: 'asset-1', offset: 16_000 })
    if (second.ok && second.kind === 'text') {
      expect(second.content).toBe('B'.repeat(16_000))
      expect(second.nextOffset).toBe(32_000)
    }
    const third = await facade!.read({ assetId: 'asset-1', offset: 32_000 })
    if (third.ok && third.kind === 'text') {
      expect(third.content).toBe('C'.repeat(9_000))
      expect(third.nextOffset).toBeNull()
    }
    expect(reads).toEqual([])

    // And the file really did come from the seeded path.
    if (first.ok && first.kind === 'text') {
      expect(await readFile(filePath, 'utf8')).toContain(first.content)
    }
  })

  it('a requested version DIFFERENT from the registered copy still answers through the admin read', async () => {
    await seedLocalCopy('产品定稿.md', 'LOCAL v3 BODY', 3)
    const reads: Array<{ version?: number }> = []
    setProjectContextAdminForTests({
      getRead: async (_s: string, _p: string, _a: string, version?: number, _o?: number) => {
        reads.push({ version })
        return { kind: 'text', version: 2, name: '产品定稿.md', layer: 'fact', content: 'ADMIN v2 BODY', nextOffset: null }
      },
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.read({ assetId: 'asset-1', version: 2 })
    expect(result.ok).toBe(true)
    if (result.ok && result.kind === 'text') {
      expect(result.content).toBe('ADMIN v2 BODY')
      expect(result.version).toBe(2)
    }
    expect(reads).toEqual([{ version: 2 }])
  })

  it('a local copy whose line text came back TRUNCATED falls to the admin read (review F4)', async () => {
    // A binary-format copy the converter seam answers with truncated:true —
    // POO-376 caps line text at 2_000_000 chars, and a silently clipped page
    // chain is never an honest answer: the read must use the admin read
    // (index text / original fallback) instead.
    await seedLocalCopy('长报告.docx', '%DOCX-not-really', 3)
    setProjectContextLineTextConverterForTests(async () => {
      return { text: 'CLIPPED VIEW', truncated: true }
    })
    const reads: Array<{ version?: number }> = []
    setProjectContextAdminForTests({
      getRead: async (_s: string, _p: string, _a: string, version?: number, _o?: number) => {
        reads.push({ version })
        return { kind: 'text', version: 3, name: '长报告.docx', layer: 'material', content: 'ADMIN FULL BODY', nextOffset: null }
      },
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.read({ assetId: 'asset-1', version: 3 })
    expect(result.ok).toBe(true)
    if (result.ok && result.kind === 'text') {
      expect(result.content).toBe('ADMIN FULL BODY')
    }
    expect(reads).toEqual([{ version: 3 }])
  })

  it('an OMITTED version with a STALE registered copy answers the remote LATEST through the admin read (review F5)', async () => {
    // The registry holds v1; the remote current is v2. The omitted-version
    // read means "latest", so the local copy must NOT answer — one getAsset
    // probe detects the mismatch and the authoritative admin read returns v2.
    await seedLocalCopy('产品定稿.md', 'LOCAL v1 BODY', 1)
    const assetProbes: string[] = []
    const reads: Array<{ version?: number }> = []
    setProjectContextAdminForTests({
      getAsset: async (_s: string, _p: string, assetId: string) => {
        assetProbes.push(assetId)
        return { asset: { id: assetId, name: '产品定稿.md', currentVersion: 2 } }
      },
      getRead: async (_s: string, _p: string, _a: string, version?: number, _o?: number) => {
        reads.push({ version })
        return { kind: 'text', version: 2, name: '产品定稿.md', layer: 'fact', content: 'ADMIN v2 BODY', nextOffset: null }
      },
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.read({ assetId: 'asset-1' })
    expect(result.ok).toBe(true)
    if (result.ok && result.kind === 'text') {
      expect(result.version).toBe(2)
      expect(result.content).toBe('ADMIN v2 BODY')
    }
    expect(assetProbes).toEqual(['asset-1'])
    expect(reads).toEqual([{ version: undefined }])
  })

  it('a registry record with name and layer=fact answers BOTH from the registry (review F7)', async () => {
    // The on-disk spelling deliberately differs from the ASSET name: the
    // read must answer the registry's name/layer, never a basename guess.
    await seedLocalCopy('定稿 (a1b2c3d4).md', 'FACT BODY', 3, { name: '产品定稿.md', layer: 'fact' })
    setProjectContextAdminForTests({
      getAsset: async (_s: string, _p: string, assetId: string) => ({
        asset: { id: assetId, name: '产品定稿.md', currentVersion: 3 },
      }),
      getRead: async () => {
        throw new Error('the local fact copy must answer, no content read')
      },
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.read({ assetId: 'asset-1' })
    expect(result.ok).toBe(true)
    if (result.ok && result.kind === 'text') {
      expect(result.name).toBe('产品定稿.md')
      expect(result.layer).toBe('fact')
      expect(result.content).toBe('FACT BODY')
    }
  })

  it('NO registered copy → the admin read path is untouched (existing behavior)', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'pc-local-root-'))
    const tempRegistry = await mkdtemp(path.join(tmpdir(), 'pc-local-registry-'))
    setProjectContextLocalRootForTests(tempRoot)
    setProjectContextRegistryDirForTests(tempRegistry)
    seededDirs.push({ root: tempRoot, registry: tempRegistry })
    const reads: Array<{ assetId: string }> = []
    setProjectContextAdminForTests({
      getRead: async (_s: string, _p: string, assetId: string) => {
        reads.push({ assetId })
        return { kind: 'text', version: 1, name: 'n.md', layer: 'material', content: 'ADMIN BODY', nextOffset: null }
      },
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.read({ assetId: 'asset-1' })
    expect(result.ok).toBe(true)
    if (result.ok && result.kind === 'text') {
      expect(result.content).toBe('ADMIN BODY')
    }
    expect(reads).toEqual([{ assetId: 'asset-1' }])
  })

  it('an unreadable local copy falls to the admin read, then pc_content_not_indexed fetches the ORIGINAL', async () => {
    // A binary-format copy whose conversion FAILS (the worker pipeline is
    // replaced by the line-text test seam; a throwing converter answers the
    // facade's null — honestly unreadable) — the read must fall through the
    // admin read and take the automatic original fetch.
    await seedLocalCopy('扫描.pdf', '%PDF-not-really', 3)
    setProjectContextLineTextConverterForTests(async () => {
      throw new Error('conversion failed')
    })
    let readCalls = 0
    setProjectContextAdminForTests({
      getRead: async () => {
        readCalls += 1
        throw new AdminError('content not indexed', 'pc_content_not_indexed', { status: 409 })
      },
      getAsset: async (_s: string, _p: string, assetId: string) => ({
        asset: {
          id: assetId,
          name: '扫描.pdf',
          currentVersion: 3,
          current: { version: 3, checksumSha256: null, confirmedAt: null },
        },
      }),
      getDownload: async () => {
        throw new Error('the registered copy must be REUSED, never re-downloaded')
      },
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.read({ assetId: 'asset-1' })
    // The fall-through DID consult the admin read first…
    expect(readCalls).toBe(1)
    expect(result.ok).toBe(true)
    if (result.ok && result.kind === 'original') {
      // …then the not-indexed fallback answered the REGISTERED copy.
      expect(result.textUnavailable).toBe(true)
      expect(result.reused).toBe(true)
      expect(result.version).toBe(3)
      expect(result.path.startsWith(await realpath(seededDirs[0]!.root))).toBe(true)
    }
  })
})

describe('createProjectContextToolFacade — suggest gate (POO-215 U1)', () => {
  it('answers ok for an authorized project session — no admin call, no write', async () => {
    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).not.toBeNull()
    const result = await facade!.suggest()
    expect(result).toEqual({ ok: true })
  })

  it('answers not-okay when the session lost its project binding mid-turn', async () => {
    const sessions: SessionRecordLike[] = [{ ...PROJECT_SESSION }]
    const deps = makeDeps(sessions)
    const facade = createProjectContextToolFacade({ deps, sessionId: SESSION_ID, workspaceId: WORKSPACE_ID })
    expect(facade).not.toBeNull()

    // Mid-turn rebinding: the immutable projectId leaves the session record.
    sessions[0] = { id: SESSION_ID, productSpaceId: SPACE_ID, workspaceId: WORKSPACE_ID }
    const result = await facade!.suggest()
    expect(result).toEqual({ ok: false, error: 'not_authorized' })
  })

  it('answers not-okay once the fence no longer matches the session space', async () => {
    const deps = makeDeps([{ ...PROJECT_SESSION }])
    const facade = createProjectContextToolFacade({ deps, sessionId: SESSION_ID, workspaceId: WORKSPACE_ID })
    expect(facade).not.toBeNull()

    // The committed active space moves away from the session's bound space.
    setRuntimeActiveProductSpace('space-elsewhere', 'enterprise')
    const result = await facade!.suggest()
    expect(result).toEqual({ ok: false, error: 'not_authorized' })
  })
})

describe('createProjectContextToolFacade — search unindexedCount (POO-384 U6b)', () => {
  function adminAssetRow(id: string, processing: string): Record<string, unknown> {
    return {
      id,
      name: `File ${id}`,
      tags: [],
      uploaderUserId: 'user-a',
      uploaderDisplayName: 'Alice',
      source: { kind: 'file', note: null },
      status: 'active',
      currentVersion: 1,
      revision: 1,
      pinned: false,
      pinnedAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 1,
        sizeBytes: 10,
        mime: 'application/octet-stream',
        checksumSha256: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        createdById: 'user-a',
        processing,
        confirmedAt: null,
        confirmedByUserId: null,
      },
    }
  }

  beforeEach(() => {
    resetProjectContextUnindexedCountCacheForTests()
  })

  it('answers unindexedCount from the best-effort count (60s TTL per project — the second search re-lists nothing)', async () => {
    let listCalls = 0
    setProjectContextAdminForTests({
      search: async () => ({ degraded: false, scope: 'files', hits: [] }),
      listAssets: async () => {
        listCalls += 1
        return {
          assets: [adminAssetRow('a-1', 'indexed'), adminAssetRow('a-2', 'processing'), adminAssetRow('a-3', 'unsupported')],
          canManage: false,
        }
      },
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).not.toBeNull()

    const first = await facade!.search({ query: 'anything', scope: 'files' })
    expect(first.degraded).toBe(false)
    expect(first.hits).toHaveLength(0)
    expect(first.unindexedCount).toBe(2) // processing + unsupported; indexed not counted

    // The second search rides the 60s TTL cache — no additional list wire.
    const second = await facade!.search({ query: 'other', scope: 'facts' })
    expect(second.unindexedCount).toBe(2)
    expect(listCalls).toBe(1)
  })

  it('reports the 500+ sentinel when 500 scanned rows are all unindexed and the listing still overflows', async () => {
    setProjectContextAdminForTests({
      search: async () => ({ degraded: false, scope: 'files', hits: [] }),
      listAssets: async (_space: string, _project: string, query: { cursor?: string }) => ({
        assets: Array.from({ length: 100 }, (_, i) => adminAssetRow(`${query.cursor ?? 'p0'}-${i}`, 'processing')),
        canManage: false,
        nextCursor: 'next-page',
      }),
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).not.toBeNull()

    const result = await facade!.search({ query: 'anything', scope: 'files' })
    expect(result.unindexedCount).toBe(501) // the handler renders this as 「500+」
  })

  it('omits unindexedCount when the count fails — the search itself is never degraded', async () => {
    setProjectContextAdminForTests({
      search: async () => ({
        degraded: false,
        scope: 'files',
        hits: [{ kind: 'asset' as const, layer: 'fact' as const, assetId: 'asset-1', version: 2, name: '定稿.md', snippet: 'x', score: 1 }],
      }),
      listAssets: async () => {
        throw new Error('list down')
      },
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).not.toBeNull()

    const result = await facade!.search({ query: 'anything', scope: 'files' })
    expect(result.degraded).toBe(false)
    expect(result.hits).toHaveLength(1)
    expect('unindexedCount' in result).toBe(false)

    // F6: the failure is NEGATIVELY cached for 30s — the second search omits
    // the field without paying another scan attempt.
    const second = await facade!.search({ query: 'other', scope: 'files' })
    expect('unindexedCount' in second).toBe(false)
  })

  it('a slow unindexed count is abandoned past the 3s budget — the field is omitted and the search answers normally (F6)', async () => {
    setProjectContextAdminForTests({
      search: async () => ({
        degraded: false,
        scope: 'files',
        hits: [{ kind: 'asset' as const, layer: 'fact' as const, assetId: 'asset-1', version: 2, name: '定稿.md', snippet: 'x', score: 1 }],
      }),
      // A list wire that never answers: exactly the hung-listing shape the
      // budget race exists for.
      listAssets: () => new Promise(() => {}),
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).not.toBeNull()

    const startedAt = Date.now()
    const result = await facade!.search({ query: 'anything', scope: 'files' })
    const elapsed = Date.now() - startedAt
    // The search answered normally (never degraded), the field is omitted,
    // and the whole call cost the ~3s budget — not an indefinite hang.
    expect(result.degraded).toBe(false)
    expect(result.hits).toHaveLength(1)
    expect('unindexedCount' in result).toBe(false)
    expect(elapsed).toBeGreaterThanOrEqual(2_800)
    expect(elapsed).toBeLessThan(5_000)

    // The timeout's 30s negative cache: the next search omits the field
    // immediately — it does not pay the budget a second time.
    const secondStartedAt = Date.now()
    const second = await facade!.search({ query: 'other', scope: 'files' })
    expect('unindexedCount' in second).toBe(false)
    expect(second.degraded).toBe(false)
    expect(Date.now() - secondStartedAt).toBeLessThan(2_000)
  })
})
