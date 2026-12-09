import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { pcError, pcFetchProjectFile } from '../service'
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
import { AdminError } from '@polo-ai/shared/admin'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type { ProjectContextAdmin } from '../admin-client'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'
import type { RequestContext } from '@polo-ai/server-core/transport'

/**
 * POO-261 C6 — the fetch-to-local service gate (the body behind BOTH the
 * `pc:fetchProjectFile` RPC and the Agent read tool's `original:true`):
 *
 * - the full trusted-scope gate runs per call (committed fence, requested
 *   space equality, workspace binding);
 * - the `sessionId` binding is validated: the session must EXIST, be bound
 *   to the REQUESTED project, and carry the projectContext snapshot whose
 *   `name` names the local folder (D10 — the renderer never supplies a path
 *   component);
 * - admin failures keep their mapped pc_* codes; local registry/disk
 *   failures get the dedicated `pc_local_file_failed`.
 */

const ACCOUNT_ID = 'account-1'
const SPACE_ID = 'space-1'
const PROJECT_ID = 'project-1'
const OTHER_PROJECT_ID = 'project-other'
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

const CTX: RequestContext = { clientId: 'fetch-project-file-test', workspaceId: WORKSPACE_ID, webContentsId: null }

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
      logger: { info() {}, warn() {}, error() {} , debug() {} },
    },
  } as unknown as HandlerDeps<ISessionManager>
}

function errorCodeOf(error: unknown): string {
  return (error as { code?: string } | null)?.code ?? ''
}

function expectCode(error: unknown, code: string): void {
  expect(errorCodeOf(error)).toBe(code)
}

/** Asserts the promise rejects with the given stable pc_* code (bun's
 * `rejects` chains only throw-style matchers, so this is a hand bridge). */
async function rejectsWithCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise
    expect.unreachable(`expected rejection with ${code}`)
  } catch (error) {
    expectCode(error, code)
  }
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

/** Admin stub for a healthy fetch of one asset. */
function stubHealthyAdmin(): void {
  setProjectContextAdminForTests({
    getAsset: async (_s: string, _p: string, assetId: string) => ({
      asset: { id: assetId, name: '报表.xlsx', current: { version: 3, checksumSha256: null, confirmedAt: '2026-01-01T00:00:00.000Z' } },
    }),
    getDownload: async () => ({ url: 'grant', expiresAt: '', name: '报表.xlsx', mime: '', sizeBytes: 1, disposition: 'attachment' }),
  } as unknown as ProjectContextAdmin)
  const encoder = new TextEncoder()
  const payload = encoder.encode('bytes')
  let sent = false
  setProjectContextFetchBodyForTests(async () => new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        controller.enqueue(payload.slice())
        sent = true
      } else {
        controller.close()
      }
    },
  }))
}

let tempRoot = ''
let tempRegistry = ''

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), 'pc-fetch-root-'))
  tempRegistry = await mkdtemp(path.join(tmpdir(), 'pc-fetch-registry-'))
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

const INPUT = {
  workspaceId: WORKSPACE_ID,
  productSpaceId: SPACE_ID,
  projectId: PROJECT_ID,
  sessionId: SESSION_ID,
  assetId: 'asset-1',
}

describe('pcFetchProjectFile — the trusted-scope gate', () => {
  it('refuses when no committed fence exists (fail closed like every pc channel)', async () => {
    setRuntimeActiveProductSpace(null)
    await expect(pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, INPUT)).rejects.toThrow()
    try {
      await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, INPUT)
    } catch (error) {
      expectCode(error, 'PRODUCT_SPACE_CONTEXT_REQUIRED')
    }
  })

  it('refuses when the requested space is NOT the committed one', async () => {
    await rejectsWithCode(pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, { ...INPUT, productSpaceId: 'space-other' }), 'pc_forbidden')
  })

  it('refuses when the caller workspace is not the bound one', async () => {
    await rejectsWithCode(pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, { ...INPUT, workspaceId: 'ws-other' }), 'workspace_context_mismatch')
  })
})

describe('pcFetchProjectFile — the sessionId binding (D10)', () => {
  it('refuses when the session does not exist', async () => {
    stubHealthyAdmin()
    await rejectsWithCode(pcFetchProjectFile(makeDeps([]), CTX, INPUT), 'pc_forbidden')
  })

  it('refuses when the session is bound to a DIFFERENT project than requested', async () => {
    stubHealthyAdmin()
    await rejectsWithCode(pcFetchProjectFile(makeDeps([{ ...GOOD_SESSION, projectId: OTHER_PROJECT_ID }]), CTX, INPUT), 'pc_forbidden')
  })

  it('a session of another project cannot pull THIS project files (session↔project re-check)', async () => {
    stubHealthyAdmin()
    // The mismatched pair (session=other project, request=project-1) is the
    // cross-project probe; the session binding rejects it BEFORE any admin
    // call could answer it.
    await rejectsWithCode(pcFetchProjectFile(makeDeps([{ ...GOOD_SESSION, projectId: OTHER_PROJECT_ID }]), CTX, INPUT), 'pc_forbidden')
    await rejectsWithCode(pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, { ...INPUT, projectId: OTHER_PROJECT_ID }), 'pc_forbidden')
  })

  it('refuses when the session carries no projectContext name (no path component)', async () => {
    stubHealthyAdmin()
    await rejectsWithCode(pcFetchProjectFile(makeDeps([{ ...GOOD_SESSION, projectContext: undefined }]), CTX, INPUT), 'pc_local_file_failed')
    await rejectsWithCode(pcFetchProjectFile(makeDeps([{ ...GOOD_SESSION, projectContext: { name: '   ' } }]), CTX, INPUT), 'pc_local_file_failed')
  })
})

describe('pcFetchProjectFile — the happy path and failure mapping', () => {
  it('fetches WITHOUT a sessionId (pre-session files pane) and falls back to the project-id folder name (拍板点 2)', async () => {
    stubHealthyAdmin()
    const { sessionId: _dropped, ...input } = INPUT
    const result = await pcFetchProjectFile(makeDeps([]), CTX, input)
    // POO-304 (D5): the result is a union — this healthy stub never trips
    // the size gate, so narrow once and keep the assertions unchanged.
    if ('needsConfirm' in result) throw new Error('unexpected needsConfirm')
    expect(result.reused).toBe(false)
    expect(result.path.startsWith(await realpath(tempRoot))).toBe(true)
    expect(result.path.includes('测试企业空间')).toBe(true)
    expect(result.path.includes(`project-${PROJECT_ID.slice(-8)}`)).toBe(true)
    expect(result.path.includes('示例项目')).toBe(false)
  })

  it('fetches into the trusted-side folder and reports version/name/layer', async () => {
    stubHealthyAdmin()
    const result = await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, INPUT)
    // POO-304 (D5): the union narrows to the saved shape (no oversized grant).
    if ('needsConfirm' in result) throw new Error('unexpected needsConfirm')
    expect(result.reused).toBe(false)
    expect(result.version).toBe(3)
    expect(result.name).toBe('报表.xlsx')
    // confirmedAt non-null on the current version → fact layer.
    expect(result.layer).toBe('fact')
    expect(result.path.startsWith(await realpath(tempRoot))).toBe(true)
    expect(result.path.includes('测试企业空间')).toBe(true)
    expect(result.path.includes('示例项目')).toBe(true)
  })

  it('admin failures keep their mapped pc_* codes (a 404 stays pc_not_found)', async () => {
    setProjectContextAdminForTests({
      getAsset: async () => {
        throw new AdminError('no such asset', 'pc_not_found', { status: 404 })
      },
    } as unknown as ProjectContextAdmin)
    try {
      await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, INPUT)
      expect.unreachable()
    } catch (error) {
      expectCode(error, 'pc_not_found')
    }
  })

  it('a LOCAL disk failure surfaces the dedicated pc_local_file_failed', async () => {
    stubHealthyAdmin()
    // Poison the registry so the containment check fails on the trusted side.
    const { writeFile } = await import('node:fs/promises')
    await writeFile(path.join(tempRegistry, `${SPACE_ID}.json`), JSON.stringify({
      spaceFolder: '测试企业空间',
      projects: { [PROJECT_ID]: { folder: '示例项目', files: { 'asset-1': { path: path.join(tempRoot, '..', 'escape.bin'), version: 3, fetchedAt: '' } } } },
    }), 'utf8')
    try {
      await pcFetchProjectFile(makeDeps([GOOD_SESSION]), CTX, INPUT)
      expect.unreachable()
    } catch (error) {
      expectCode(error, 'pc_local_file_failed')
    }
    // And nothing escaped the root.
    const { stat } = await import('node:fs/promises')
    await expect(stat(path.resolve(tempRoot, '..', 'escape.bin'))).rejects.toThrow()
  })
})

describe('pcError helper (shape guard)', () => {
  it('attaches the code to a regular Error', () => {
    const error = pcError('pc_local_file_failed', 'boom')
    expect(errorCodeOf(error)).toBe('pc_local_file_failed')
    expect(error.message).toBe('boom')
  })
})
