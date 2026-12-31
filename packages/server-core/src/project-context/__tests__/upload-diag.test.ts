import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { disableDiagLog, enableDiagLog, readDiagTail } from '@polo-ai/shared/diagnostics'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type {
  PcCompleteUploadResponse,
  PcUploadGrantResponse,
} from '@polo-ai/shared/admin/project-context-contract'
import type { RequestContext } from '../../transport'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ProjectContextAdmin } from '../admin-client'
import {
  pcUploadFile,
  resetProjectContextActiveProductSpaceReaderForTests,
  resetProjectContextAdminForTests,
  setProjectContextActiveProductSpaceReaderForTests,
  setProjectContextAdminForTests,
} from '../service'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'
import {
  setProjectContextLocalRootForTests,
  setProjectContextRegistryDirForTests,
} from '../local-files'

/**
 * POO-255: local-read and direct-PUT failures of `pcUploadFile` land in the
 * diag log as `project_file_upload_failed` with stage + code only — never
 * the file path or the file name. The admin-side failures (grant / complete)
 * already ride `admin_request_failed` and must not be recorded twice here.
 */

const ACCOUNT_ID = 'account-1'
const SPACE_ID = 'space-1'
const PROJECT_ID = 'project-1'
const WORKSPACE_ID = 'ws-1'

// Test summary fixture: the opaque-id brands are nominal, so the plain object
// is cast — the service only reads id/kind/role/accessMode off it.
const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-1',
  name: 'Test Project',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-1' },
} as unknown as TrustedProductSpaceSummary

const CHECKSUM_SHA256 = 'a'.repeat(64)

const tempDirs: string[] = []

const REAL_FETCH = globalThis.fetch

function makeDeps(): HandlerDeps {
  return {
    sessionManager: {
      getWorkspaces: () => [{ id: WORKSPACE_ID }],
    },
    platform: {
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    },
  } as unknown as HandlerDeps
}

function makeCtx(): RequestContext {
  return { clientId: 'client-1', workspaceId: WORKSPACE_ID } as unknown as RequestContext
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

/** A grant whose announced size matches the bytes the PUT will stream. */
function makeGrant(sizeBytes: number): PcUploadGrantResponse {
  return {
    assetId: 'asset-1',
    uploadId: 'upload-1',
    version: 1,
    uploadUrl: 'https://cos.example/upload',
    method: 'PUT',
    requiredHeaders: { 'content-length': String(sizeBytes) },
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    asset: {},
  } as unknown as PcUploadGrantResponse
}

function pinAdmin(grant: PcUploadGrantResponse): void {
  setProjectContextAdminForTests({
    createAsset: async () => grant,
    completeUpload: async () => ({}) as PcCompleteUploadResponse,
  } as unknown as ProjectContextAdmin)
}

function enableDiagLogFile(): string {
  const diagDir = mkdtempSync(join(tmpdir(), 'pc-upload-diag-log-'))
  tempDirs.push(diagDir)
  const diagPath = join(diagDir, 'diag.log')
  enableDiagLog({ filePath: diagPath })
  return diagPath
}

beforeEach(() => {
  commitProjectFence()
})

afterEach(async () => {
  resetProjectContextActiveProductSpaceReaderForTests()
  resetProjectContextAdminForTests()
  setRuntimeActiveProductSpace(null)
  setSyncTrustedProductSpaceAccountId(null)
  setTrustedProductSpaceAccountProvider(async () => null)
  globalThis.fetch = REAL_FETCH
  disableDiagLog()
  setProjectContextLocalRootForTests(null)
  setProjectContextRegistryDirForTests(null)
  await Promise.all(
    tempDirs.splice(0).map(path => rm(path, { recursive: true, force: true })),
  )
})

describe('pcUploadFile diag events (POO-255)', () => {
  it('records a put_object/put_rejected event when the object store refuses the PUT', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pc-upload-diag-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'meeting-notes.md')
    const payload = '周会纪要：结论已定\n'
    await writeFile(filePath, payload, 'utf8')
    pinAdmin(makeGrant(Buffer.byteLength(payload)))
    const diagPath = enableDiagLogFile()

    globalThis.fetch = (async () => new Response('forbidden', { status: 403 })) as unknown as typeof fetch

    await expect(pcUploadFile(makeDeps(), makeCtx(), {
      workspaceId: WORKSPACE_ID,
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      mode: 'create',
      filePath,
      name: 'meeting-notes.md',
      tags: [],
      source: { kind: 'file' },
      sizeBytes: Buffer.byteLength(payload),
      checksumSha256: CHECKSUM_SHA256,
    })).rejects.toThrow('could not be uploaded')

    const tail = readDiagTail().map(line => JSON.parse(line) as Record<string, unknown>)
    expect(tail).toHaveLength(1)
    expect(tail[0]).toMatchObject({
      event: 'project_file_upload_failed',
      stage: 'put_object',
      errorCode: 'put_rejected',
    })

    // Never the local path, never the file name.
    const raw = readFileSync(diagPath, 'utf8')
    expect(raw).not.toContain(filePath)
    expect(raw).not.toContain(dir)
    expect(raw).not.toContain('meeting-notes.md')
  })

  it('records a read_file/enoent event when the local file is gone before the PUT', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pc-upload-diag-'))
    tempDirs.push(dir)
    // A directory with spaces and non-ASCII characters: the ENOENT message
    // rides the path past any exact-name replacement, so it must be omitted.
    const nestedDir = join(dir, '会议 纪要 目录')
    await mkdir(nestedDir, { recursive: true })
    const filePath = join(nestedDir, 'vanished-report.pdf')
    pinAdmin(makeGrant(12))
    const diagPath = enableDiagLogFile()

    await expect(pcUploadFile(makeDeps(), makeCtx(), {
      workspaceId: WORKSPACE_ID,
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      mode: 'create',
      filePath,
      name: 'vanished-report.pdf',
      tags: [],
      source: { kind: 'file' },
      sizeBytes: 12,
      checksumSha256: CHECKSUM_SHA256,
    })).rejects.toThrow('could not be uploaded')

    const tail = readDiagTail().map(line => JSON.parse(line) as Record<string, unknown>)
    expect(tail).toHaveLength(1)
    expect(tail[0]).toMatchObject({
      event: 'project_file_upload_failed',
      stage: 'read_file',
      errorCode: 'enoent',
    })
    // 实测（CNB run cnb-2bo-1kb41jlt4；评审 r3.1 §3）：Linux 上 ENOENT 的
    // syscall 名是 statx（glibc/N-GNU 在 stat 系列走 statx 系统调用），darwin
    // 是 stat——错误摘要的语义（errno+syscall 原样、路径已省略）不变，syscall
    // 名按平台分支断言。
    const expectedSyscall = process.platform === 'darwin' ? 'stat' : 'statx'
    expect(tail[0]!.errorSummary).toBe(`[omitted errno=ENOENT syscall=${expectedSyscall}]`)

    // The ENOENT message carries the absolute path — omitted before the write.
    const raw = readFileSync(diagPath, 'utf8')
    expect(raw).not.toContain(filePath)
    expect(raw).not.toContain(nestedDir)
    expect(raw).not.toContain(dir)
    expect(raw).not.toContain('vanished-report.pdf')
    expect(raw).not.toContain('会议')
  })

  it('writes no upload diag event when the grant (admin side) fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pc-upload-diag-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'already-gone.md')
    const { AdminError } = await import('@polo-ai/shared/admin')
    setProjectContextAdminForTests({
      createAsset: async () => {
        throw new AdminError('project refused', 'pc_forbidden', { status: 403 })
      },
    } as unknown as ProjectContextAdmin)
    const diagPath = enableDiagLogFile()

    await expect(pcUploadFile(makeDeps(), makeCtx(), {
      workspaceId: WORKSPACE_ID,
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      mode: 'create',
      filePath,
      name: 'already-gone.md',
      tags: [],
      source: { kind: 'file' },
      sizeBytes: 5,
      checksumSha256: CHECKSUM_SHA256,
    })).rejects.toThrow('pc_forbidden')

    expect(readDiagTail()).toEqual([])
    expect(existsSync(diagPath)).toBe(false)
  })
})

/**
 * POO-383 review F3: the thrown `pc_*` code splits by PHASE on the classified
 * upload failure — a local read problem is the file's (`pc_file_unreadable`),
 * a transport loss is the network's (`pc_network_unreachable`), and a
 * server-side PUT rejection stays validation-grade. Four shapes, one code
 * assertion each.
 */
describe('pcUploadFile failure code by phase (POO-383 review F3)', () => {
  /** Runs one create-mode upload and returns the thrown error's `pc_*` code. */
  async function failingUploadCode(filePath: string, sizeBytes: number): Promise<string> {
    try {
      await pcUploadFile(makeDeps(), makeCtx(), {
        workspaceId: WORKSPACE_ID,
        productSpaceId: SPACE_ID,
        projectId: PROJECT_ID,
        mode: 'create',
        filePath,
        name: 'report.md',
        tags: [],
        source: { kind: 'file' },
        sizeBytes,
        checksumSha256: CHECKSUM_SHA256,
      })
    } catch (error) {
      return (error as { code?: string }).code ?? ''
    }
    throw new Error('expected pcUploadFile to reject')
  }

  it('a read_file failure (missing local file) → pc_file_unreadable', async () => {
    pinAdmin(makeGrant(12))
    const missing = join(tmpdir(), `pc-upload-missing-${Date.now()}.md`)
    await expect(failingUploadCode(missing, 12)).resolves.toBe('pc_file_unreadable')
  })

  it('a put_object network_error (fetch TypeError) → pc_network_unreachable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pc-upload-net-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'report.md')
    const payload = 'network gone\n'
    await writeFile(filePath, payload, 'utf8')
    pinAdmin(makeGrant(Buffer.byteLength(payload)))
    globalThis.fetch = (async () => { throw new TypeError('fetch failed') }) as unknown as typeof fetch
    await expect(failingUploadCode(filePath, Buffer.byteLength(payload))).resolves.toBe('pc_network_unreachable')
  })

  it('a put_object timeout (aborted request) → pc_network_unreachable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pc-upload-timeout-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'report.md')
    const payload = 'aborted\n'
    await writeFile(filePath, payload, 'utf8')
    pinAdmin(makeGrant(Buffer.byteLength(payload)))
    globalThis.fetch = (async () => {
      throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    }) as unknown as typeof fetch
    await expect(failingUploadCode(filePath, Buffer.byteLength(payload))).resolves.toBe('pc_network_unreachable')
  })

  it('a put_object put_rejected (server refuses the PUT) → pc_validation_error', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pc-upload-rejected-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'report.md')
    const payload = 'rejected\n'
    await writeFile(filePath, payload, 'utf8')
    pinAdmin(makeGrant(Buffer.byteLength(payload)))
    globalThis.fetch = (async () => new Response('forbidden', { status: 403 })) as unknown as typeof fetch
    await expect(failingUploadCode(filePath, Buffer.byteLength(payload))).resolves.toBe('pc_validation_error')
  })
})

describe('pcUploadFile → local copy registration (POO-385 review F9-1)', () => {
  /** Deps whose session manager carries a trusted project name. */
  function makeDepsWithProjectName(): HandlerDeps {
    return {
      sessionManager: {
        getSessions: () => [
          { id: 'sess-1', productSpaceId: SPACE_ID, projectId: PROJECT_ID, projectContext: { name: '示例项目' } },
        ],
        getWorkspaces: () => [{ id: WORKSPACE_ID }],
      },
      platform: {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
      },
    } as unknown as HandlerDeps
  }

  it('a successful upload registers the copy: registry record + bytes on disk', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'pc-up-reg-root-'))
    const tempRegistry = await mkdtemp(join(tmpdir(), 'pc-up-reg-registry-'))
    tempDirs.push(tempRoot, tempRegistry)
    setProjectContextLocalRootForTests(tempRoot)
    setProjectContextRegistryDirForTests(tempRegistry)

    const dir = await mkdtemp(join(tmpdir(), 'pc-up-reg-src-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'meeting-notes.md')
    const payload = '周会纪要：登记用例正文\n'
    await writeFile(filePath, payload, 'utf8')
    const digest = createHash('sha256').update(payload, 'utf8').digest('hex')
    const grant = makeGrant(Buffer.byteLength(payload))
    setProjectContextAdminForTests({
      createAsset: async () => grant,
      completeUpload: async () => ({
        asset: { id: 'asset-up-9', name: 'meeting-notes.md', currentVersion: 1, current: { confirmedAt: '2026-12-15T00:00:00.000Z' } },
      }) as unknown as PcCompleteUploadResponse,
    } as unknown as ProjectContextAdmin)
    globalThis.fetch = (async () => new Response('ok', { status: 200 })) as unknown as typeof fetch

    const result = await pcUploadFile(makeDepsWithProjectName(), makeCtx(), {
      workspaceId: WORKSPACE_ID,
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      mode: 'create',
      filePath,
      name: 'meeting-notes.md',
      tags: [],
      source: { kind: 'file' },
      sizeBytes: Buffer.byteLength(payload),
      checksumSha256: digest,
    })
    expect(result).toBeDefined()

    // The registry holds the published asset under the project folder…
    const registryRaw = readFileSync(join(tempRegistry, `${SPACE_ID}.json`), 'utf8')
    const registry = JSON.parse(registryRaw) as {
      projects: Record<string, { files: Record<string, { path: string; version: number; name?: string; layer?: string }> }>
    }
    const record = registry.projects[PROJECT_ID]?.files['asset-up-9']
    expect(record).toBeDefined()
    expect(record!.version).toBe(1)
    // POO-385 review F7: the record carries the ASSET name and the layer
    // derived from the published version's confirmation state (fact here).
    expect(record!.name).toBe('meeting-notes.md')
    expect(record!.layer).toBe('fact')
    // …and the bytes really are on disk at the registered path (same content,
    // inside the pinned local root).
    const realRoot = await realpath(tempRoot)
    expect(record!.path.startsWith(realRoot)).toBe(true)
    expect(readFileSync(record!.path!, 'utf8')).toBe(payload)
  })

  it('a registration SKIP (no trusted project name) never fails the upload', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'pc-up-skip-root-'))
    const tempRegistry = await mkdtemp(join(tmpdir(), 'pc-up-skip-registry-'))
    tempDirs.push(tempRoot, tempRegistry)
    setProjectContextLocalRootForTests(tempRoot)
    setProjectContextRegistryDirForTests(tempRegistry)

    const dir = await mkdtemp(join(tmpdir(), 'pc-up-skip-src-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'notes.md')
    const payload = '正文\n'
    await writeFile(filePath, payload, 'utf8')
    const digest = createHash('sha256').update(payload, 'utf8').digest('hex')
    const grant = makeGrant(Buffer.byteLength(payload))
    setProjectContextAdminForTests({
      createAsset: async () => grant,
      completeUpload: async () => ({
        asset: { id: 'asset-up-10', name: 'notes.md', currentVersion: 1, current: { confirmedAt: null } },
      }) as unknown as PcCompleteUploadResponse,
    } as unknown as ProjectContextAdmin)
    globalThis.fetch = (async () => new Response('ok', { status: 200 })) as unknown as typeof fetch

    // No session carries a project name and the folder was never assigned →
    // the registration skips (防呆) — but the upload itself MUST succeed.
    const depsNoSessions = {
      sessionManager: { getWorkspaces: () => [{ id: WORKSPACE_ID }] },
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    } as unknown as HandlerDeps
    const result = await pcUploadFile(depsNoSessions, makeCtx(), {
      workspaceId: WORKSPACE_ID,
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      mode: 'create',
      filePath,
      name: 'notes.md',
      tags: [],
      source: { kind: 'file' },
      sizeBytes: Buffer.byteLength(payload),
      checksumSha256: digest,
    })
    expect(result).toBeDefined()
    // Nothing was registered and no registry file was ever written.
    expect(existsSync(join(tempRegistry, `${SPACE_ID}.json`))).toBe(false)
  })
})
