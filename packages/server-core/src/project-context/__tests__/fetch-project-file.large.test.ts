import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { pcFetchProjectFile } from '../service'
import { createProjectContextToolFacade } from '../tool-facade'
import {
  ProjectContextAdminUnavailableError,
  type ProjectContextAdmin,
} from '../admin-client'
import { AdminError } from '@polo-ai/shared/admin'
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
  PC_FETCH_CONFIRM_BYTES,
} from '../local-files'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'
import type { RequestContext } from '@polo-ai/server-core/transport'

/**
 * POO-304 (D5) — the >50 MB confirmation gate and the offline registry
 * fallback of `pcFetchProjectFile`:
 *
 * - an OVERSIZED download grant (sizeBytes > 50_000_000, decimal MB) without
 *   `largeFileConfirmed` answers `needsConfirm` — NO byte moves, the project
 *   folder is not even created, the registry file is not written, and the
 *   per-space serial chain is free while the renderer asks the user;
 * - `largeFileConfirmed: true` (the row-menu 「下载到本机」 shape AND the
 *   Agent tool's `original:true` shape — both pass it) downloads normally;
 * - the OFFLINE fallback (admin unreachable + `offlineFallback: true`) answers
 *   from the local registry copy with `unverified: true`, keeps the mapped
 *   `pc_service_unavailable` code when there is no usable copy, and keeps the
 *   strict error when the caller did not ask for the fallback.
 *
 * Run per-file:
 * `bun test ./packages/server-core/src/project-context/__tests__/fetch-project-file.large.test.ts`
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

const CTX: RequestContext = { clientId: 'fetch-project-file-large-test', workspaceId: WORKSPACE_ID, webContentsId: null }

interface SessionRecordLike {
  id: string
  productSpaceId?: string
  projectId?: string
  workspaceId?: string
  projectContext?: { name?: string }
}

const GOOD_SESSION: SessionRecordLike = {
  id: SESSION_ID,
  productSpaceId: SPACE_ID,
  projectId: PROJECT_ID,
  workspaceId: WORKSPACE_ID,
  projectContext: { name: '示例项目' },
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

/** Deterministic in-memory byte transport that RECORDS every body fetch. */
function stubRecordingBytes(): { bodyCalls: () => number } {
  let calls = 0
  const encoder = new TextEncoder()
  setProjectContextFetchBodyForTests(async () => {
    calls += 1
    const payload = encoder.encode('LOCAL BYTES')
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
  return { bodyCalls: () => calls }
}

const OVERSIZED = PC_FETCH_CONFIRM_BYTES + 1

/** Admin stub whose download grant reports `sizeBytes` (default oversized). */
function stubOversizedAdmin(sizeBytes = OVERSIZED): void {
  setProjectContextAdminForTests({
    getAsset: async (_s: string, _p: string, assetId: string) => ({
      asset: { id: assetId, name: '报表.xlsx', current: { version: 3, checksumSha256: null, confirmedAt: null } },
    }),
    getDownload: async () => ({ url: 'grant', expiresAt: '', name: '报表.xlsx', mime: '', sizeBytes, disposition: 'attachment' }),
  } as unknown as ProjectContextAdmin)
}

/** Admin stub that answers NOTHING — the admin service is down. */
function stubUnreachableAdmin(): void {
  setProjectContextAdminForTests({
    getAsset: async () => { throw new ProjectContextAdminUnavailableError('pc_admin_unreachable', 'admin down') },
    getDownload: async () => { throw new ProjectContextAdminUnavailableError('pc_admin_unreachable', 'admin down') },
  } as unknown as ProjectContextAdmin)
}

/** Admin stub that fails with the REAL transport shapes (`AdminError`) —
 * the P1 review set: a genuine outage is these, not the synthetic class. */
function stubAdminErrorAdmin(throwError: () => unknown): void {
  setProjectContextAdminForTests({
    getAsset: async () => { throw throwError() },
    getDownload: async () => { throw throwError() },
  } as unknown as ProjectContextAdmin)
}

const INPUT = {
  workspaceId: WORKSPACE_ID,
  productSpaceId: SPACE_ID,
  projectId: PROJECT_ID,
  sessionId: SESSION_ID,
  assetId: 'asset-1',
}

let tempRoot = ''
let tempRegistry = ''

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), 'pc-fetch-large-root-'))
  tempRegistry = await mkdtemp(path.join(tmpdir(), 'pc-fetch-large-registry-'))
  setProjectContextLocalRootForTests(tempRoot)
  setProjectContextRegistryDirForTests(tempRegistry)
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
  await rm(tempRoot, { recursive: true, force: true })
  await rm(tempRegistry, { recursive: true, force: true })
})

describe('pcFetchProjectFile — the >50 MB confirmation gate (POO-304 D5)', () => {
  it('answers needsConfirm on an oversized grant WITHOUT confirmation and writes NOTHING', async () => {
    stubOversizedAdmin()
    const bytes = stubRecordingBytes()
    // P3 review: pin the local root to a path that does NOT exist yet — the
    // gate must answer without creating ANY of it (the resolve used to
    // mkdir the root on every call, ahead of the gate).
    const freshRoot = path.join(tempRoot, 'fresh-root')
    setProjectContextLocalRootForTests(freshRoot)

    const result = await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, INPUT)

    expect(result).toEqual({ needsConfirm: true, sizeBytes: OVERSIZED, version: 3, name: '报表.xlsx' })
    // No body fetch — the gate sits between the grant and the first byte.
    expect(bytes.bodyCalls()).toBe(0)
    // The root directory was NOT created (nor anything beneath it — the
    // publish step's recursive mkdir is the only creator).
    const rootExists = await stat(freshRoot).then(() => true).catch(() => false)
    expect(rootExists).toBe(false)
    // The registry holds NO record (the in-memory assignment was discarded
    // with the early return; nothing was written atomically).
    expect(await readdir(tempRegistry)).toEqual([])
  })

  it('does not confirm a file at the exact threshold (50_000_000 bytes, decimal MB)', async () => {
    stubOversizedAdmin(PC_FETCH_CONFIRM_BYTES)
    const bytes = stubRecordingBytes()

    const result = await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, INPUT)

    expect('needsConfirm' in result).toBe(false)
    if (!('needsConfirm' in result)) {
      expect(result.reused).toBe(false)
      expect(result.path.startsWith(await realpath(tempRoot))).toBe(true)
    }
    expect(bytes.bodyCalls()).toBe(1)
  })

  it('downloads after confirmation (largeFileConfirmed: true — the row-menu shape)', async () => {
    stubOversizedAdmin()
    const bytes = stubRecordingBytes()

    const result = await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, { ...INPUT, largeFileConfirmed: true })

    expect('needsConfirm' in result).toBe(false)
    if (!('needsConfirm' in result)) {
      expect(result.reused).toBe(false)
      expect(result.version).toBe(3)
      expect(result.name).toBe('报表.xlsx')
      const fileStat = await stat(result.path)
      expect(fileStat.isFile()).toBe(true)
    }
    expect(bytes.bodyCalls()).toBe(1)
  })

  it('a SECOND fetch of the registered copy reuses it with no confirmation round-trip', async () => {
    stubOversizedAdmin()
    stubRecordingBytes()
    await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, { ...INPUT, largeFileConfirmed: true })

    const again = await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, INPUT)
    expect('needsConfirm' in again).toBe(false)
    if (!('needsConfirm' in again)) expect(again.reused).toBe(true)
  })

  it('收口 (rule 15 盲区门): the reused answer carries the copy\'s on-disk byte size', async () => {
    stubOversizedAdmin()
    stubRecordingBytes()
    await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, { ...INPUT, largeFileConfirmed: true })

    const again = await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, INPUT)
    expect('needsConfirm' in again).toBe(false)
    if (!('needsConfirm' in again)) {
      expect(again.reused).toBe(true)
      const fileStat = await stat(again.path)
      expect(again.sizeBytes).toBe(fileStat.size)
      expect(again.sizeBytes).toBeGreaterThan(0)
    }
  })
})

describe('pcFetchProjectFile — the offline registry fallback (POO-304 D5)', () => {
  it('answers the REGISTERED copy with unverified:true when the admin is down and offlineFallback is set', async () => {
    // First a healthy fetch registers the copy (any size — reuse skips the
    // gate entirely).
    stubOversizedAdmin()
    stubRecordingBytes()
    const saved = await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, { ...INPUT, largeFileConfirmed: true })
    expect('needsConfirm' in saved).toBe(false)

    stubUnreachableAdmin()
    const offline = await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, { ...INPUT, offlineFallback: true })

    expect('path' in offline).toBe(true)
    if (!('needsConfirm' in offline)) {
      expect(offline.path).toBe('path' in saved ? saved.path : '')
      // The REGISTERED version — the only truth available offline.
      expect(offline.version).toBe(3)
      // The name comes from the registered PATH (the registry keeps no
      // display name), and the wire marks the copy unverified.
      expect(offline.name).toBe(path.basename(offline.path))
      expect(offline.reused).toBe(true)
      expect(offline.unverified).toBe(true)
    }
  })

  it('keeps pc_service_unavailable when the fallback finds no usable copy', async () => {
    stubUnreachableAdmin()
    try {
      await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, { ...INPUT, offlineFallback: true })
      expect.unreachable('expected pc_service_unavailable')
    } catch (error) {
      expect((error as { code?: string }).code).toBe('pc_service_unavailable')
    }
  })

  it('keeps the strict error when the caller did NOT ask for the fallback', async () => {
    stubOversizedAdmin()
    stubRecordingBytes()
    await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, { ...INPUT, largeFileConfirmed: true })
    stubUnreachableAdmin()

    try {
      await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, INPUT)
      expect.unreachable('expected pc_service_unavailable')
    } catch (error) {
      expect((error as { code?: string }).code).toBe('pc_service_unavailable')
    }
  })
})

describe('pcFetchProjectFile — the offline fallback with the REAL AdminError shapes (POO-304 P1 review)', () => {
  /**
   * The synthetic `ProjectContextAdminUnavailableError` only ever covered
   * "no admin configured / no session". Production outages surface as
   * `AdminError` transport failures — every one of them must reach the
   * registry fallback (a copy present → `unverified` answer; none →
   * `pc_service_unavailable`), while a definitive 401 is NOT unreachable.
   */
  const CASES: Array<{
    name: string
    throwError: () => unknown
    unreachable: boolean
    /** POO-383 U5 (PFR-49): the no-usable-copy face — transport loss is
     * pc_network_unreachable (「连不上服务器」), a 5xx / volume code keeps
     * pc_service_unavailable, a definitive 401 stays the strict error. */
    expectCode: string
  }> = [
    { name: 'NETWORK_ERROR (transport unreachable)', throwError: () => new AdminError('Failed to reach admin server', 'NETWORK_ERROR'), unreachable: true, expectCode: 'pc_network_unreachable' },
    { name: 'TIMEOUT (request timed out)', throwError: () => new AdminError('Admin request timed out', 'TIMEOUT'), unreachable: true, expectCode: 'pc_network_unreachable' },
    { name: 'SERVER_ERROR with status 503', throwError: () => new AdminError('Admin request failed', 'SERVER_ERROR', { status: 503 }), unreachable: true, expectCode: 'pc_service_unavailable' },
    { name: 'UNAUTHORIZED with status 401 (definitive answer — NOT unreachable)', throwError: () => new AdminError('Admin session is no longer valid', 'UNAUTHORIZED', { status: 401 }), unreachable: false, expectCode: 'pc_local_file_failed' },
    { name: 'the pc_service_unavailable volume code', throwError: () => new AdminError('Admin request failed', 'pc_service_unavailable'), unreachable: true, expectCode: 'pc_service_unavailable' },
  ]

  for (const testCase of CASES) {
    it(`${testCase.name}: ${testCase.unreachable ? 'a registered copy answers unverified, no bytes move' : 'the fallback does NOT run (strict error)'}`, async () => {
      // First a healthy fetch registers the copy.
      stubOversizedAdmin()
      stubRecordingBytes()
      const saved = await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, { ...INPUT, largeFileConfirmed: true })
      expect('needsConfirm' in saved).toBe(false)

      stubAdminErrorAdmin(testCase.throwError)
      const bytes = stubRecordingBytes()
      const input = { ...INPUT, offlineFallback: true }

      if (!testCase.unreachable) {
        // The network answered — no fallback, the strict error stands
        // (401 is a definitive verdict, not an outage).
        try {
          await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, input)
          expect.unreachable('expected the strict error')
        } catch (error) {
          expect((error as { code?: string }).code).toBe('pc_local_file_failed')
        }
        expect(bytes.bodyCalls()).toBe(0)
        return
      }

      const offline = await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, input)
      expect('path' in offline).toBe(true)
      if (!('needsConfirm' in offline)) {
        expect(offline.path).toBe('path' in saved ? saved.path : '')
        expect(offline.version).toBe(3)
        expect(offline.name).toBe(path.basename(offline.path))
        expect(offline.reused).toBe(true)
        expect(offline.unverified).toBe(true)
      }
      // Read-only: the local copy answered, the network never carried bytes.
      expect(bytes.bodyCalls()).toBe(0)
    })

    it(`${testCase.name}: without a usable copy → ${testCase.expectCode} (never the local-save failure)`, async () => {
      stubAdminErrorAdmin(testCase.throwError)
      try {
        await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, { ...INPUT, offlineFallback: true })
        expect.unreachable(`expected ${testCase.expectCode}`)
      } catch (error) {
        expect((error as { code?: string }).code).toBe(testCase.expectCode)
      }
    })
  }
})

describe('pcFetchProjectFile — the Agent tool path never stalls on the gate (POO-304 D5)', () => {
  it('read({original:true}) passes largeFileConfirmed and downloads an oversized file', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'pc-local-tool-root-'))
    const tempRegistry = await mkdtemp(path.join(tmpdir(), 'pc-local-tool-registry-'))
    setProjectContextLocalRootForTests(tempRoot)
    setProjectContextRegistryDirForTests(tempRegistry)
    const bytes = stubRecordingBytes()
    stubOversizedAdmin()

    const facade = createProjectContextToolFacade({
      deps: makeDeps([GOOD_SESSION]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    const result = await facade!.read({ assetId: 'asset-tool', original: true })
    expect(result.ok).toBe(true)
    if (result.ok && result.kind === 'original') {
      expect(result.version).toBe(3)
      expect(result.path.startsWith(await realpath(tempRoot))).toBe(true)
    }
    // The tool path CONFIRMED the size: the body was fetched, no
    // needsConfirm ever surfaced to the tool layer.
    expect(bytes.bodyCalls()).toBe(1)
  })
})
