import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createProjectContextToolFacade } from '../tool-facade'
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
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'
import { setProjectContextLineTextConverterForTests } from '../line-text'
import { AdminError } from '@polo-ai/shared/admin'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import { ProjectContextAdminUnavailableError, type ProjectContextAdmin } from '../admin-client'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'

/**
 * POO-376 — the line tools on the REAL facade (grepLines / readLines):
 *
 * - PFL-04 end-to-end: the asset publishes v2 at the same record path → the
 *   next grep answers the NEW text and the conversion step ran again (the
 *   (path, version) cache invalidated). Between calls at ONE version the
 *   conversion does NOT run again (cache hit) and the download does NOT run
 *   again (registry reuse);
 * - the full per-call trusted-scope gate runs for real (service seams + the
 *   runtime fence stand in for the committed enterprise ProductSpace);
 * - readLines answers the exact 1-based range with the file's resolved
 *   CURRENT version, layer and total line count;
 * - a file whose text cannot be made readable is SKIPPED and counted, never
 *   fabricated;
 * - a grep WITHOUT assetId pulls the project's asset list (pcListAssets) and
 *   respects the per-call file cap.
 *
 * The converter rides the line-text test seam (no worker chunk under bun
 * test); every binary-format file in these tests goes through it.
 *
 * Run per-file:
 * `bun test ./packages/server-core/src/project-context/__tests__/tool-facade-line-tools.test.ts`
 */

const ACCOUNT_ID = 'account-1'
const SPACE_ID = 'space-1'
const PROJECT_ID = 'project-1'
const WORKSPACE_ID = 'ws-1'
const SESSION_ID = 'session-1'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-1',
  name: '测试企业空间',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-1' },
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

/** Deterministic in-memory byte transport: serves the CURRENT fixture bytes. */
function stubLocalBytes(bytesOf: () => string): void {
  const setProjectContextFetchBody = setProjectContextFetchBodyForTests
  setProjectContextFetchBody(async () => {
    const payload = new TextEncoder().encode(bytesOf())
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
  setProjectContextLineTextConverterForTests(null)
  setRuntimeActiveProductSpace(null)
  setSyncTrustedProductSpaceAccountId(null)
  setTrustedProductSpaceAccountProvider(async () => null)
  setProjectContextActiveProductSpaceReaderForTests(null)
})

async function pinLocalDirs(): Promise<void> {
  setProjectContextLocalRootForTests(await mkdtemp(path.join(tmpdir(), 'pc-line-root-')))
  setProjectContextRegistryDirForTests(await mkdtemp(path.join(tmpdir(), 'pc-line-registry-')))
}

describe('POO-376 facade grepLines / readLines', () => {
  it('PFL-04: a version change re-converts; the same version does not (cache + registry reuse)', async () => {
    await pinLocalDirs()
    // The CURRENT fixture state, mutated by the test to simulate a publish.
    const fixture = { version: 1, bytes: 'V1' }
    stubLocalBytes(() => fixture.bytes)
    let conversions = 0
    setProjectContextLineTextConverterForTests(async () => {
      conversions += 1
      return fixture.version === 1 ? { text: '版本一的正文\n第二行' } : { text: '版本二的全新正文' }
    })
    let downloads = 0
    setProjectContextAdminForTests({
      getAsset: async (_s: string, _p: string, assetId: string) => ({
        asset: {
          id: assetId,
          name: '外科药学教材.docx',
          current: { version: fixture.version, checksumSha256: null, confirmedAt: null },
        },
      }),
      getDownload: async () => {
        downloads += 1
        return { url: 'unused', expiresAt: '', name: '外科药学教材.docx', mime: '', sizeBytes: 2, disposition: 'attachment' }
      },
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).not.toBeNull()

    // v1: convert once, find the hit with version + line numbers.
    const v1 = await facade!.grepLines!({ query: '版本一', assetId: 'asset-book', contextLines: 0 })
    expect(v1.ok).toBe(true)
    if (v1.ok) {
      expect(v1.totalMatches).toBe(1)
      expect(v1.hits[0]).toMatchObject({ line: 1, file: { assetId: 'asset-book', version: 1, name: '外科药学教材.docx', layer: 'material' } })
      // The single-file grep answers its honest denominator (review P1-1).
      expect(v1.filesTotal).toBe(1)
      expect(v1.hasMore).toBe(false)
    }
    expect(conversions).toBe(1)
    expect(downloads).toBe(1)

    // Same version again: cache hit — no second conversion, no second download
    // (review 顺手: the module header's「下载不再重跑」claim, now REALLY asserted).
    const again = await facade!.grepLines!({ query: '第二行', assetId: 'asset-book', contextLines: 0 })
    expect(again.ok).toBe(true)
    expect(conversions).toBe(1)
    expect(downloads).toBe(1)

    // v2 publishes at the SAME record path: the next call answers the NEW
    // text (PFL-04 — the (path, version) cache invalidated structurally).
    fixture.version = 2
    fixture.bytes = 'V2'
    const v2 = await facade!.grepLines!({ query: '版本二', assetId: 'asset-book', contextLines: 0 })
    expect(v2.ok).toBe(true)
    if (v2.ok) {
      expect(v2.hits[0]).toMatchObject({ line: 1, file: { version: 2 } })
      expect(v2.totalMatches).toBe(1)
    }
    expect(conversions).toBe(2)
    expect(downloads).toBe(2)
    // The old text is gone from the answer surface.
    const staleQuery = await facade!.grepLines!({ query: '版本一', assetId: 'asset-book', contextLines: 0 })
    expect(staleQuery.ok).toBe(true)
    if (staleQuery.ok) expect(staleQuery.totalMatches).toBe(0)
  })

  it('readLines answers the exact range with the resolved current version (PFL-02 server side)', async () => {
    await pinLocalDirs()
    const fixture = { version: 4 }
    stubLocalBytes(() => 'BYTES')
    setProjectContextLineTextConverterForTests(async () => ({
      text: Array.from({ length: 500 }, (_, index) => `第${index + 1}行`).join('\n'),
    }))
    setProjectContextAdminForTests({
      getAsset: async (_s: string, _p: string, assetId: string) => ({
        asset: {
          id: assetId,
          name: '教材.docx',
          current: { version: fixture.version, checksumSha256: null, confirmedAt: '2026-01-01T00:00:00.000Z' },
        },
      }),
      getDownload: async () => ({ url: 'unused', expiresAt: '', name: '教材.docx', mime: '', sizeBytes: 5, disposition: 'attachment' }),
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.readLines!({ assetId: 'asset-book', start: 250, limit: 10 })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.file).toEqual({ assetId: 'asset-book', version: 4, name: '教材.docx', layer: 'fact' })
      expect(result.startLine).toBe(250)
      expect(result.lines[0]).toBe('第250行')
      expect(result.lines[9]).toBe('第259行')
      expect(result.lines).toHaveLength(10)
      expect(result.totalLines).toBe(500)
      expect(result.truncated).toBe(true)
    }
    // A start beyond EOF answers empty with the true total (the handler turns
    // that into the honest re-anchor message).
    const beyond = await facade!.readLines!({ assetId: 'asset-book', start: 9999 })
    expect(beyond.ok).toBe(true)
    if (beyond.ok) {
      expect(beyond.lines).toHaveLength(0)
      expect(beyond.totalLines).toBe(500)
      expect(beyond.truncated).toBe(false)
    }
  })

  it('an unreadable file is skipped and counted, never fabricated', async () => {
    await pinLocalDirs()
    stubLocalBytes(() => 'BYTES')
    setProjectContextLineTextConverterForTests(async () => ({ text: '' }))
    setProjectContextAdminForTests({
      getAsset: async (_s: string, _p: string, assetId: string) => ({
        asset: {
          id: assetId,
          name: '扫描.pdf',
          current: { version: 1, checksumSha256: null, confirmedAt: null },
        },
      }),
      getDownload: async () => ({ url: 'unused', expiresAt: '', name: '扫描.pdf', mime: '', sizeBytes: 5, disposition: 'attachment' }),
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const grep = await facade!.grepLines!({ query: 'x', assetId: 'asset-scan' })
    expect(grep.ok).toBe(true)
    if (grep.ok) {
      expect(grep.hits).toHaveLength(0)
      expect(grep.filesSearched).toBe(0)
      expect(grep.filesSkipped).toBe(1)
    }
    const read = await facade!.readLines!({ assetId: 'asset-scan' })
    expect(read.ok).toBe(false)
    if (!read.ok) expect(read.error).toBe('pc_content_not_indexed')
  })

  it('grep without assetId pulls the project asset list and keeps the per-call file cap', async () => {
    await pinLocalDirs()
    stubLocalBytes(() => 'BYTES')
    const conversionsByPath = new Map<string, number>()
    setProjectContextLineTextConverterForTests(async (filePath) => {
      conversionsByPath.set(filePath, (conversionsByPath.get(filePath) ?? 0) + 1)
      return { text: `命中词 在 ${path.basename(filePath)}` }
    })
    let listedLimit: number | undefined
    setProjectContextAdminForTests({
      listAssets: async (_s: string, _p: string, input: { limit?: number }) => {
        listedLimit = input.limit
        return {
          assets: Array.from({ length: 30 }, (_, index) => ({
            id: `asset-${index}`,
            name: `书${index}.docx`,
            revision: 1,
          })),
          nextCursor: undefined,
        }
      },
      getAsset: async (_s: string, _p: string, assetId: string) => ({
        asset: { id: assetId, name: `书.docx`, current: { version: 1, checksumSha256: null, confirmedAt: null } },
      }),
      getDownload: async () => ({ url: 'unused', expiresAt: '', name: '书.docx', mime: '', sizeBytes: 5, disposition: 'attachment' }),
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.grepLines!({ query: '命中词' })
    expect(result.ok).toBe(true)
    if (result.ok) {
      // Exactly the file cap's worth of files was fetched and searched.
      expect(listedLimit).toBe(100)
      expect(result.filesSearched).toBe(20)
      expect(result.hits).toHaveLength(20)
      expect(conversionsByPath.size).toBe(20)
      // Review P1-1: the honest denominator rides even when the stub page
      // carries more than the bound — 30 listed, 20 examined.
      expect(result.filesTotal).toBe(30)
      expect(result.filesTotalCapped).toBe(false)
      expect(result.hasMore).toBe(true)
    }
  })

  it('a no-assetId grep pages the WHOLE list: 57 files → first 20 searched, filesTotal 57, hasMore (测试缺口 4, review P1-1 + P2 r2)', async () => {
    await pinLocalDirs()
    stubLocalBytes(() => 'BYTES')
    let conversions = 0
    setProjectContextLineTextConverterForTests(async () => {
      conversions += 1
      return { text: '命中词 正文' }
    })
    const pageLimits: Array<number | undefined> = []
    setProjectContextAdminForTests({
      listAssets: async (_s: string, _p: string, input: { limit?: number; cursor?: string }) => {
        pageLimits.push(input.limit)
        // A REAL paged list: 57 files, `limit`-sized pages, cursor chaining.
        const all = Array.from({ length: 57 }, (_, index) => ({
          id: `asset-${index}`,
          name: `书${index}.docx`,
          revision: 1,
        }))
        const start = input.cursor !== undefined ? Number(input.cursor) : 0
        const end = Math.min(all.length, start + (input.limit ?? 100))
        return {
          assets: all.slice(start, end),
          nextCursor: end < all.length ? String(end) : undefined,
        }
      },
      getAsset: async (_s: string, _p: string, assetId: string) => ({
        asset: { id: assetId, name: '书.docx', current: { version: 1, checksumSha256: null, confirmedAt: null } },
      }),
      getDownload: async () => ({ url: 'unused', expiresAt: '', name: '书.docx', mime: '', sizeBytes: 5, disposition: 'attachment' }),
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.grepLines!({ query: '命中词' })
    expect(result.ok).toBe(true)
    if (result.ok) {
      // Only the first 20 files of the list were fetched and searched.
      expect(result.filesSearched).toBe(20)
      expect(conversions).toBe(20)
      // But the WHOLE list was counted via the paged pull.
      expect(result.filesTotal).toBe(57)
      expect(result.filesTotalCapped).toBe(false)
      expect(result.hasMore).toBe(true)
      // The count rides full PC_LIST_LIMIT_MAX pages (review P2 r2): 57 files
      // fit ONE page of 100.
      expect(pageLimits).toEqual([100])
    }
  })

  it('a repeated/empty cursor stops the COUNT without looping (review P2 r2 防环)', async () => {
    await pinLocalDirs()
    stubLocalBytes(() => 'BYTES')
    setProjectContextLineTextConverterForTests(async () => ({ text: '命中词 正文' }))
    let listCalls = 0
    setProjectContextAdminForTests({
      // A BROKEN server: page 1 hands back a cursor, then every later page
      // repeats the SAME cursor — without the guard this loop never ends.
      listAssets: async (_s: string, _p: string, input: { cursor?: string }) => {
        listCalls += 1
        const offset = listCalls === 1 ? 0 : 5
        return {
          assets: Array.from({ length: 5 }, (_, index) => ({
            id: `asset-${offset + index}`,
            name: `书${offset + index}.docx`,
            revision: 1,
          })),
          nextCursor: 'stuck-cursor',
        }
      },
      getAsset: async (_s: string, _p: string, assetId: string) => ({
        asset: { id: assetId, name: '书.docx', current: { version: 1, checksumSha256: null, confirmedAt: null } },
      }),
      getDownload: async () => ({ url: 'unused', expiresAt: '', name: '书.docx', mime: '', sizeBytes: 5, disposition: 'attachment' }),
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.grepLines!({ query: '命中词' })
    // Terminates (bun test would time out on a hang) after exactly 2 pages:
    // page 2's nextCursor repeats page 2's own request cursor → stop.
    expect(result.ok).toBe(true)
    expect(listCalls).toBe(2)
    if (result.ok) {
      expect(result.filesTotal).toBe(10)
      expect(result.filesSearched).toBe(10)
      // Review P3 (r3): a repeated cursor means broken pagination — the
      // count is a floor, never presented as exact.
      expect(result.filesTotalCapped).toBe(true)
      expect(result.hasMore).toBe(true)
    }
  })

  it('a FIRST-page count failure fails the whole grep with the honest code — the SAME code read_lines answers (r3 P1)', async () => {
    await pinLocalDirs()
    stubLocalBytes(() => 'BYTES')
    setProjectContextLineTextConverterForTests(async () => ({ text: '命中正文' }))
    let listCalls = 0
    let getAssetCalls = 0
    setProjectContextAdminForTests({
      // The admin is already down when the grep starts (the common outage
      // shape: the list is the grep's FIRST admin call).
      listAssets: async () => {
        listCalls += 1
        throw new ProjectContextAdminUnavailableError('pc_signed_out', 'admin session gone')
      },
      getAsset: async (_s: string, _p: string, assetId: string) => {
        getAssetCalls += 1
        // The admin session is gone for EVERY call (readLines included) —
        // that is what makes the two tools comparable.
        throw new ProjectContextAdminUnavailableError('pc_signed_out', 'admin session gone')
      },
      getDownload: async () => ({ url: 'unused', expiresAt: '', name: '书.docx', mime: '', sizeBytes: 5, disposition: 'attachment' }),
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    // NOT an empty「0+ 个文件」grep: the whole call fails with the honest code.
    const grep = await facade!.grepLines!({ query: '命中' })
    expect(grep.ok).toBe(false)
    if (!grep.ok) expect(grep.error).toBe('pc_signin_required')
    expect(listCalls).toBe(1)
    // And read_lines, under the same outage, answers the SAME honest code —
    // the two tools keep agreeing (one record attempt, no retries).
    const read = await facade!.readLines!({ assetId: 'asset-a' })
    expect(read.ok).toBe(false)
    if (!read.ok) expect(read.error).toBe('pc_signin_required')
    expect(getAssetCalls).toBe(1)
  })

  it('a mid-count admin failure degrades: the call proceeds on the counted floor (review P2 r2)', async () => {
    await pinLocalDirs()
    stubLocalBytes(() => 'BYTES')
    setProjectContextLineTextConverterForTests(async () => ({ text: '命中词 正文' }))
    let listCalls = 0
    setProjectContextAdminForTests({
      listAssets: async () => {
        listCalls += 1
        if (listCalls === 1) {
          // Page 1 succeeds with a cursor…
          return {
            assets: Array.from({ length: 5 }, (_, index) => ({
              id: `asset-${index}`,
              name: `书${index}.docx`,
              revision: 1,
            })),
            nextCursor: 'page-2',
          }
        }
        // …then the admin dies mid-count.
        throw new ProjectContextAdminUnavailableError('pc_admin_unreachable', 'admin died mid-count')
      },
      getAsset: async (_s: string, _p: string, assetId: string) => ({
        asset: { id: assetId, name: '书.docx', current: { version: 1, checksumSha256: null, confirmedAt: null } },
      }),
      getDownload: async () => ({ url: 'unused', expiresAt: '', name: '书.docx', mime: '', sizeBytes: 5, disposition: 'attachment' }),
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    // The COUNT failing does NOT fail the grep (the candidate sweep itself
    // only fails when a CANDIDATE fetch fails — r2 方案一).
    const result = await facade!.grepLines!({ query: '命中词' })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(listCalls).toBe(2)
      // The counted floor rides with the honest cap mark.
      expect(result.filesTotal).toBe(5)
      expect(result.filesTotalCapped).toBe(true)
      expect(result.filesSearched).toBe(5)
      // A floored count always implies unexamined files.
      expect(result.hasMore).toBe(true)
    }
  })

  it('the whole-list count stops at the page cap and answers「N+」(review P2 r2)', async () => {
    await pinLocalDirs()
    stubLocalBytes(() => 'BYTES')
    setProjectContextLineTextConverterForTests(async () => ({ text: '命中词 正文' }))
    let listCalls = 0
    setProjectContextAdminForTests({
      listAssets: async (_s: string, _p: string, input: { limit?: number; cursor?: string }) => {
        listCalls += 1
        // 2050 files, PC_LIST_LIMIT_MAX-sized pages: 20 pages = 2000 counted,
        // the 21st page would exist but must never be requested.
        const all = Array.from({ length: 2050 }, (_, index) => ({
          id: `asset-${index}`,
          name: `书${index}.docx`,
          revision: 1,
        }))
        const start = input.cursor !== undefined ? Number(input.cursor) : 0
        const end = Math.min(all.length, start + (input.limit ?? 100))
        return {
          assets: all.slice(start, end),
          nextCursor: end < all.length ? String(end) : undefined,
        }
      },
      getAsset: async (_s: string, _p: string, assetId: string) => ({
        asset: { id: assetId, name: '书.docx', current: { version: 1, checksumSha256: null, confirmedAt: null } },
      }),
      getDownload: async () => ({ url: 'unused', expiresAt: '', name: '书.docx', mime: '', sizeBytes: 5, disposition: 'attachment' }),
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.grepLines!({ query: '命中词' })
    expect(result.ok).toBe(true)
    expect(listCalls).toBe(20)
    if (result.ok) {
      // Exactly the cap's worth was counted; the floor is marked.
      expect(result.filesTotal).toBe(2000)
      expect(result.filesTotalCapped).toBe(true)
      // The first-20 candidates still ride, and the floor implies hasMore.
      expect(result.filesSearched).toBe(20)
      expect(result.hasMore).toBe(true)
    }
  })

  it('an oversized file is NEVER auto-downloaded: grep counts it too-large; read_lines answers the explicit error (review 附加)', async () => {
    await pinLocalDirs()
    stubLocalBytes(() => 'BYTES')
    setProjectContextLineTextConverterForTests(async () => {
      throw new Error('an auto-confirmed oversized download must never convert')
    })
    let bodyFetches = 0
    setProjectContextFetchBodyForTests(async () => {
      bodyFetches += 1
      const payload = new TextEncoder().encode('BYTES')
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(payload)
          controller.close()
        },
      })
    })
    setProjectContextAdminForTests({
      getAsset: async (_s: string, _p: string, assetId: string) => ({
        asset: {
          id: assetId,
          name: '巨大教材.docx',
          current: { version: 1, checksumSha256: null, confirmedAt: null },
        },
      }),
      getDownload: async () => ({ url: 'unused', expiresAt: '', name: '巨大教材.docx', mime: '', sizeBytes: 60_000_000, disposition: 'attachment' }),
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    // grep: the >50 MB needs-confirm answer counts as an honest skip.
    const grep = await facade!.grepLines!({ query: 'x', assetId: 'asset-book' })
    expect(grep.ok).toBe(true)
    if (grep.ok) {
      expect(grep.filesSearched).toBe(0)
      expect(grep.filesSkipped).toBe(1)
      expect(grep.filesTooLarge).toBe(1)
      expect(grep.filesTotal).toBe(1)
      expect(grep.hasMore).toBe(false)
    }
    // The gate answered BEFORE any body bytes moved.
    expect(bodyFetches).toBe(0)
    // read_lines: the explicit too-large error the handler turns into guidance.
    const read = await facade!.readLines!({ assetId: 'asset-book' })
    expect(read.ok).toBe(false)
    if (!read.ok) expect(read.error).toBe('pc_file_too_large')
  })

  it('a file deleted since the listing (pc_not_found) is the ONLY isolated per-file failure (r2 方案一)', async () => {
    await pinLocalDirs()
    stubLocalBytes(() => 'BYTES')
    setProjectContextLineTextConverterForTests(async (filePath) => ({ text: `命中 在 ${path.basename(filePath)}` }))
    setProjectContextAdminForTests({
      listAssets: async () => ({
        assets: [
          { id: 'asset-a', name: '甲.docx', revision: 1 },
          { id: 'asset-gone', name: '乙.docx', revision: 1 },
          { id: 'asset-c', name: '丙.docx', revision: 1 },
        ],
        nextCursor: undefined,
      }),
      getAsset: async (_s: string, _p: string, assetId: string) => {
        if (assetId === 'asset-gone') {
          // The admin's honest wire answer for a deleted asset (the one sane
          // single-file outcome between listing and fetch).
          throw new AdminError('asset gone', 'pc_not_found')
        }
        return {
          asset: { id: assetId, name: `${assetId}.docx`, current: { version: 1, checksumSha256: null, confirmedAt: null } },
        }
      },
      getDownload: async () => ({ url: 'unused', expiresAt: '', name: '书.docx', mime: '', sizeBytes: 5, disposition: 'attachment' }),
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.grepLines!({ query: '命中' })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.filesSearched).toBe(2)
      expect(result.filesSkipped).toBe(1)
      expect(result.filesTotal).toBe(3)
      expect(result.filesTotalCapped).toBe(false)
      expect(result.hasMore).toBe(false)
      expect(result.hits).toHaveLength(2)
    }
  })

  it('an ordinary Error on one file fails the WHOLE grep — no doomed per-candidate retries (r2 方案一)', async () => {
    await pinLocalDirs()
    stubLocalBytes(() => 'BYTES')
    setProjectContextLineTextConverterForTests(async () => ({ text: '命中正文' }))
    let getAssetCalls = 0
    setProjectContextAdminForTests({
      listAssets: async () => ({
        assets: [
          { id: 'asset-a', name: '甲.docx', revision: 1 },
          { id: 'asset-broken', name: '乙.docx', revision: 1 },
          { id: 'asset-c', name: '丙.docx', revision: 1 },
        ],
        nextCursor: undefined,
      }),
      getAsset: async (_s: string, _p: string, assetId: string) => {
        getAssetCalls += 1
        if (assetId === 'asset-broken') throw new Error('admin hiccup on one record')
        return {
          asset: { id: assetId, name: `${assetId}.docx`, current: { version: 1, checksumSha256: null, confirmedAt: null } },
        }
      },
      getDownload: async () => ({ url: 'unused', expiresAt: '', name: '书.docx', mime: '', sizeBytes: 5, disposition: 'attachment' }),
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.grepLines!({ query: '命中' })
    // The honest whole-call failure: the service boundary maps the ordinary
    // Error to pc_local_file_failed and stableReadErrorCode relays it.
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('pc_local_file_failed')
    // TWO record reads, never a third: the sweep stopped at the failure
    // instead of firing a doomed request at every remaining candidate.
    expect(getAssetCalls).toBe(2)
  })

  it('an admin-wide outage fails the whole grep with the honest code — the SAME answer read_lines gives (r2 方案一)', async () => {
    await pinLocalDirs()
    stubLocalBytes(() => 'BYTES')
    setProjectContextLineTextConverterForTests(async () => ({ text: '命中正文' }))
    let getAssetCalls = 0
    setProjectContextAdminForTests({
      listAssets: async () => ({
        assets: [
          { id: 'asset-a', name: '甲.docx', revision: 1 },
          { id: 'asset-b', name: '乙.docx', revision: 1 },
          { id: 'asset-c', name: '丙.docx', revision: 1 },
        ],
        nextCursor: undefined,
      }),
      getAsset: async () => {
        getAssetCalls += 1
        // The admin is down for EVERY file — the transport-level class the
        // service boundary collapses to pc_service_unavailable.
        throw new ProjectContextAdminUnavailableError('pc_admin_unreachable', 'admin down')
      },
      getDownload: async () => ({ url: 'unused', expiresAt: '', name: '书.docx', mime: '', sizeBytes: 5, disposition: 'attachment' }),
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const grep = await facade!.grepLines!({ query: '命中' })
    expect(grep.ok).toBe(false)
    if (!grep.ok) expect(grep.error).toBe('pc_service_unavailable')
    // ONE doomed request, not one per candidate (the old bug burned all 20).
    expect(getAssetCalls).toBe(1)
    // The two tools no longer disagree: the SAME outage answers read_lines
    // with the SAME honest code.
    const read = await facade!.readLines!({ assetId: 'asset-a' })
    expect(read.ok).toBe(false)
    if (!read.ok) expect(read.error).toBe('pc_service_unavailable')
  })

  it('a scope-class failure mid-sweep fails the WHOLE grep (never swallowed per-file, review P2-3)', async () => {
    await pinLocalDirs()
    stubLocalBytes(() => 'BYTES')
    setProjectContextLineTextConverterForTests(async () => ({ text: '命中正文' }))
    // The committed fence dies after the first file: the next scope gate
    // (file #2's fetch) answers the PRODUCT_SPACE_CONTEXT_REQUIRED class.
    let fenceDead = false
    setProjectContextActiveProductSpaceReaderForTests((accountId, productSpaceId) => {
      if (accountId !== ACCOUNT_ID || productSpaceId !== SPACE_ID) return null
      if (fenceDead) return null
      return ENTERPRISE_SPACE
    })
    setProjectContextAdminForTests({
      listAssets: async () => ({
        assets: [
          { id: 'asset-a', name: '甲.docx', revision: 1 },
          { id: 'asset-b', name: '乙.docx', revision: 1 },
        ],
        nextCursor: undefined,
      }),
      getAsset: async (_s: string, _p: string, assetId: string) => {
        // The fence dies while file #1 is processed: file #2's fetch must
        // re-run the scope gate (each pcFetchProjectFile re-authorizes) and
        // hit the dead fence.
        if (assetId === 'asset-a') fenceDead = true
        return {
          asset: { id: assetId, name: `${assetId}.docx`, current: { version: 1, checksumSha256: null, confirmedAt: null } },
        }
      },
      getDownload: async () => ({ url: 'unused', expiresAt: '', name: '书.docx', mime: '', sizeBytes: 5, disposition: 'attachment' }),
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.grepLines!({ query: '命中' })
    // Authorization/scope classes fail the whole call — NOT a partial result
    // quietly counting authorized files as "skipped".
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('pc_service_unavailable')
  })

  it('a lost project binding fails closed: the factory answers null (no line tools at all)', async () => {
    await pinLocalDirs()
    stubLocalBytes(() => 'BYTES')
    const unbound: SessionRecordLike = { id: SESSION_ID, workspaceId: WORKSPACE_ID }
    const facade = createProjectContextToolFacade({
      deps: makeDeps([unbound]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    // The synchronous pre-check is the first gate: a session without its
    // project bindings never gets a facade, so neither line tool can ever be
    // called in that turn (the handlers' null-facade path answers the
    // explicit unavailable message).
    expect(facade).toBeNull()
  })

  it('the temp local root never appears in any line-tool answer (PFL-03 surface)', async () => {
    await pinLocalDirs()
    const tempRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'pc-line-surface-')))
    setProjectContextLocalRootForTests(tempRoot)
    setProjectContextRegistryDirForTests(await mkdtemp(path.join(tmpdir(), 'pc-line-surface-registry-')))
    stubLocalBytes(() => 'BYTES')
    setProjectContextLineTextConverterForTests(async () => ({ text: '可检索的正文' }))
    setProjectContextAdminForTests({
      getAsset: async (_s: string, _p: string, assetId: string) => ({
        asset: { id: assetId, name: '教材.docx', current: { version: 1, checksumSha256: null, confirmedAt: null } },
      }),
      getDownload: async () => ({ url: 'unused', expiresAt: '', name: '教材.docx', mime: '', sizeBytes: 5, disposition: 'attachment' }),
    } as unknown as ProjectContextAdmin)

    const facade = createProjectContextToolFacade({
      deps: makeDeps([PROJECT_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const grep = await facade!.grepLines!({ query: '可检索', assetId: 'asset-book' })
    const read = await facade!.readLines!({ assetId: 'asset-book' })
    const surfaces = [JSON.stringify(grep), JSON.stringify(read)]
    for (const surface of surfaces) {
      expect(surface.includes(tempRoot)).toBe(false)
      expect(surface).not.toContain('/tmp/')
    }
  })
})
