/**
 * POO-268: local skill import failures carry an actionable, structured reason.
 *
 * Before: every non-conflict import failure reached the renderer as a bare
 * "Import failed" — the user's 11.5 MB zip (5 MiB cap) and the package's
 * 17.7 MB font (2 MiB per-file cap) were indistinguishable from a corrupted
 * zip. The local boundary now tags each gate with `pskillImportError` (a
 * `[pskill-import {…}]` tail that survives the context bridge), and the
 * renderer decodes it into localized copy. This file pins the server side:
 * code + detail per gate, the bridge round-trip, and the UTF-8-without-flag
 * zip names installing under their real paths.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import {
  decodeProjectSkillImportFailureDetail,
  encodeProjectSkillImportFailureDetail,
  RPC_CHANNELS,
  type ProjectSkillMutationResponse,
  type SetProjectSkillEnablementResponse,
  type ListProjectSkillsResponse,
  type ListProjectSkillProposalsResponse,
  type ListProjectSkillVersionsResponse,
  type ProjectSkill,
  type ProjectSkillProposalFilesResponse,
  type DecideProjectSkillProposalResponse,
  type DeleteProjectSkillResponse,
} from '@polo-ai/shared/protocol'
import { AdminClient, AdminError, type AdminErrorCode } from '@polo-ai/shared/admin'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type { RequestContext, RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'
import {
  resetProjectSkillsAdminForTests,
  setProjectSkillsAdminForTests,
  type ProjectSkillsAdmin,
} from '../admin-client'
import {
  resetProjectSkillLimitsCacheForTests,
  resetProjectSkillsActiveProductSpaceReaderForTests,
  resetProjectSkillsSpaceSkillsLoaderForTests,
  setProjectSkillsActiveProductSpaceReaderForTests,
  setProjectSkillsSpaceSkillsLoaderForTests,
} from '../service'
import { registerProjectSkillsHandlers } from '../../handlers/rpc/project-skills'

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111'
const SPACE_ID = 'space-enterprise-1'
const PROJECT_ID = 'prj_11111111-1111-4111-8111-111111111111'
const WORKSPACE_ID = 'ws-pskill-1'
const NOW = '2026-12-02T00:00:00.000Z'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-1',
  name: 'Enterprise Space',
  role: 'manager',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-1' },
} as unknown as TrustedProductSpaceSummary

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

const SKILL_MD = '---\nname: "Big Skill"\ndescription: "Fixture"\n---\n\nFollow the guide.\n'

function makeSkillRecord(slug: string, name: string): ProjectSkill {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    projectId: PROJECT_ID,
    slug,
    name,
    description: 'Fixture',
    icon: null,
    source: 'import',
    files: [{ path: 'SKILL.md', sizeBytes: SKILL_MD.length, sha256: 'a'.repeat(64) }],
    checksum: `sha256:${'b'.repeat(64)}`,
    createdByAccountId: ACCOUNT_ID,
    createdAt: NOW,
    updatedAt: NOW,
    version: 1,
    versionCount: 1,
    canDirectEdit: true,
    pendingProposalCount: 0,
  }
}

/** STORE-only ZIP writer with explicit control over the UTF-8 flag (bit 11):
 * fflate always flags non-ASCII names, but the POO-268 user package stored
 * UTF-8 names WITHOUT the flag (77 entries, 0 flagged, 52 CJK names). */
const CRC32_TABLE = Array.from({ length: 256 }, (_, value) => {
  let crc = value
  for (let bit = 0; bit < 8; bit += 1) {
    crc = (crc & 1) === 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 8
  }
  return crc >>> 0
})

function buildRawZip(entries: Record<string, Uint8Array>, utf8Flag: boolean): Buffer {
  const crcOf = (data: Buffer) => {
    let crc = 0xffffffff
    for (const byte of data) crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
    return (crc ^ 0xffffffff) >>> 0
  }
  const flag = utf8Flag ? 0x800 : 0
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, value] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name, 'utf8')
    const data = Buffer.from(value)
    const crc = crcOf(data)
    const local = Buffer.alloc(30 + nameBytes.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flag, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0x5821, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    nameBytes.copy(local, 30)
    const central = Buffer.alloc(46 + nameBytes.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(flag, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x5821, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    nameBytes.copy(central, 46)
    locals.push(local, data)
    centrals.push(central)
    offset += local.length + data.length
  }
  const centralDir = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(centrals.length, 8)
  eocd.writeUInt16LE(centrals.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralDir, eocd])
}

/** What the context bridge does to a rejected Error: clone from message only. */
function bridgeClone(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  return new Error(message)
}

describe('POO-268: local skill import failures carry an actionable detail', () => {
  let workspaceRoot: string
  let importRoot: string
  let createdPayloads: Array<{ slug: string; files: Array<{ path: string }> }>
  let handler: RpcHandler
  const ctx: RequestContext = { clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: 42 }
  const scope = { workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID }

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-268-ws-'))
    importRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-268-import-'))
    createdPayloads = []

    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setProjectSkillsActiveProductSpaceReaderForTests((acc, sp) =>
      acc === ACCOUNT_ID && sp === SPACE_ID ? ENTERPRISE_SPACE : null,
    )
    setProjectSkillsSpaceSkillsLoaderForTests(async () => [])

    const admin = {
      async listProjectSkills(): Promise<ListProjectSkillsResponse> {
        return { contractVersion: 2, projectId: PROJECT_ID, revision: 'c'.repeat(64), skills: [], enablements: [], pendingReviewCount: 0 }
      },
      async createProjectSkill(_projectId: string, input: { slug: string; files?: Array<{ path: string }> }): Promise<ProjectSkillMutationResponse> {
        createdPayloads.push({ slug: input.slug, files: input.files ?? [] })
        return { contractVersion: 2, revision: 'd'.repeat(64), skill: makeSkillRecord(input.slug, input.slug) }
      },
      async updateProjectSkill() { throw new Error('unused') },
      async deleteProjectSkill(): Promise<DeleteProjectSkillResponse> { throw new Error('unused') },
      async setProjectSkillEnablement(): Promise<SetProjectSkillEnablementResponse> { throw new Error('unused') },
      async exportProjectSkill() { throw new Error('unused') },
      async exportAllProjectSkills() { throw new Error('unused') },
      async publishProjectSkillVersion() { throw new Error('unused') },
      async listProjectSkillVersions(): Promise<ListProjectSkillVersionsResponse> { throw new Error('unused') },
      async rollbackProjectSkillVersion() { throw new Error('unused') },
      async submitProjectSkillProposal() { throw new Error('unused') },
      async listProjectSkillProposals(): Promise<ListProjectSkillProposalsResponse> { throw new Error('unused') },
      async getProjectSkillProposalFiles(): Promise<ProjectSkillProposalFilesResponse> { throw new Error('unused') },
      async decideProjectSkillProposal(): Promise<DecideProjectSkillProposalResponse> { throw new Error('unused') },
    } as unknown as ProjectSkillsAdmin
    setProjectSkillsAdminForTests(admin)

    const { server, handlers } = createMockRpcServer()
    const deps = {
      sessionManager: { getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }] },
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    } as unknown as HandlerDeps<ISessionManager>
    registerProjectSkillsHandlers(server, deps)
    handler = handlers.get(RPC_CHANNELS.projectSkills.IMPORT_FROM_LOCAL)!
  })

  afterEach(() => {
    resetProjectSkillLimitsCacheForTests()
    resetProjectSkillsActiveProductSpaceReaderForTests()
    resetProjectSkillsAdminForTests()
    resetProjectSkillsSpaceSkillsLoaderForTests()
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    setTrustedProductSpaceAccountProvider(async () => null)
    rmSync(workspaceRoot, { recursive: true, force: true })
    rmSync(importRoot, { recursive: true, force: true })
  })

  it('a zip over the archive cap names the cap with the measured size', async () => {
    const zipPath = join(importRoot, 'huahuo-events.zip')
    const bytes = Buffer.alloc(50 * 1024 * 1024 + 1, 0x50)
    writeFileSync(zipPath, bytes)
    let caught: unknown
    try {
      await handler(ctx, { ...scope, sourcePath: zipPath })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    const error = caught as Error & { code?: string; detail?: unknown }
    expect(error.code).toBe('pskill_payload_too_large')
    const expectedDetail = {
      reason: 'archive_too_large' as const,
      actual: bytes.length,
      limit: 50 * 1024 * 1024,
      limits: {
        maxArchiveBytes: 50 * 1024 * 1024,
        maxFileBytes: 20 * 1024 * 1024,
        maxUncompressedBytes: 100 * 1024 * 1024,
        maxFiles: 200,
      },
    }
    expect(error.detail).toEqual(expectedDetail)
    expect(createdPayloads).toHaveLength(0)

    // Context-bridge clone: only `message` survives; the code rides in the
    // marker and the detail in the `[pskill-import …]` tail.
    const bridged = bridgeClone(error)
    expect(decodeProjectSkillImportFailureDetail(bridged.message)).toEqual(expectedDetail)
  })

  it('a file over the per-file cap names the file, its size and the cap', async () => {
    const zipPath = join(importRoot, 'big-skill.zip')
    writeFileSync(zipPath, zipSync({
      'big-skill/SKILL.md': new TextEncoder().encode(SKILL_MD),
      'big-skill/assets/NotoSansSC.ttf': new Uint8Array(20 * 1024 * 1024 + 1),
    }))
    let caught: unknown
    try {
      await handler(ctx, { ...scope, sourcePath: zipPath })
    } catch (error) {
      caught = error
    }
    const error = caught as Error & { code?: string; detail?: unknown }
    expect(error.code).toBe('pskill_payload_too_large')
    const expectedDetail = {
      reason: 'file_too_large' as const,
      path: 'big-skill/assets/NotoSansSC.ttf',
      actual: 20 * 1024 * 1024 + 1,
      limit: 20 * 1024 * 1024,
      limits: {
        maxArchiveBytes: 50 * 1024 * 1024,
        maxFileBytes: 20 * 1024 * 1024,
        maxUncompressedBytes: 100 * 1024 * 1024,
        maxFiles: 200,
      },
    }
    expect(error.detail).toEqual(expectedDetail)
    expect(decodeProjectSkillImportFailureDetail(bridgeClone(error).message)).toEqual(expectedDetail)
  })

  it('the same gate on a folder import carries the detail', async () => {
    const folder = join(importRoot, 'folder-skill')
    mkdirSync(join(folder, 'assets'), { recursive: true })
    writeFileSync(join(folder, 'SKILL.md'), SKILL_MD)
    writeFileSync(join(folder, 'assets', 'blob.bin'), Buffer.alloc(20 * 1024 * 1024 + 1))
    let caught: unknown
    try {
      await handler(ctx, { ...scope, sourcePath: folder })
    } catch (error) {
      caught = error
    }
    const error = caught as Error & { code?: string; detail?: unknown }
    expect(error.code).toBe('pskill_payload_too_large')
    expect(error.detail).toMatchObject({ reason: 'file_too_large', path: 'assets/blob.bin', limit: 20 * 1024 * 1024 })
  })

  it('a folder without SKILL.md names the missing file instead of "invalid package"', async () => {
    const folder = join(importRoot, 'no-skill-md')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'README.md'), '# not a skill')
    let caught: unknown
    try {
      await handler(ctx, { ...scope, sourcePath: folder })
    } catch (error) {
      caught = error
    }
    const error = caught as Error & { code?: string; detail?: unknown }
    expect(error.code).toBe('pskill_invalid_package')
    expect(error.detail).toMatchObject({ reason: 'missing_skill_md', path: 'SKILL.md' })
  })

  it('a non-zip file names the accepted sources', async () => {
    const filePath = join(importRoot, 'skill.tar')
    writeFileSync(filePath, 'not a zip')
    let caught: unknown
    try {
      await handler(ctx, { ...scope, sourcePath: filePath })
    } catch (error) {
      caught = error
    }
    const error = caught as Error & { code?: string; detail?: unknown }
    expect(error.code).toBe('pskill_invalid_package')
    expect(error.detail).toEqual({ reason: 'unsupported_source' })
  })

  it('UTF-8 entry names without the bit-11 flag install under their real paths', async () => {
    const zipPath = join(importRoot, 'huahuo-events.zip')
    const zip = buildRawZip({
      'huahuo-events/SKILL.md': new TextEncoder().encode(SKILL_MD),
      'huahuo-events/references/话术.md': new TextEncoder().encode('# 话术\n'),
      'huahuo-events/references/types/活动卡.md': new TextEncoder().encode('# 活动卡\n'),
    }, false)
    writeFileSync(zipPath, zip)
    const result = await handler(ctx, { ...scope, sourcePath: zipPath }) as ProjectSkillMutationResponse
    expect(result.skill.slug).toBe('huahuo-events')
    expect(createdPayloads).toHaveLength(1)
    expect(createdPayloads[0]!.files.map(file => file.path).sort()).toEqual([
      'SKILL.md',
      'references/types/活动卡.md',
      'references/话术.md',
    ])
  })

  it('the detail survives the bridge code marker the renderer strips first', async () => {
    // Electron's bridge prepends `polo-rpc-code:<code>:` to the message; the
    // renderer strips that head before looking for the `[pskill-import …]`
    // tail, so the tail must be position-independent (lastIndexOf, not endsWith
    // on the raw bridged message alone).
    const detail = {
      reason: 'archive_too_large' as const,
      actual: 56 * 1024 * 1024,
      limit: 50 * 1024 * 1024,
      limits: {
        maxArchiveBytes: 50 * 1024 * 1024,
        maxFileBytes: 20 * 1024 * 1024,
        maxUncompressedBytes: 100 * 1024 * 1024,
        maxFiles: 200,
      },
    }
    const encoded = encodeProjectSkillImportFailureDetail(detail)
    const bridged = `polo-rpc-code:pskill_payload_too_large:Import failed. ${encoded}`
    expect(decodeProjectSkillImportFailureDetail(bridged)).toEqual(detail)
  })

  it('honors runtime limits fetched from admin (raising or lowering caps dynamically)', async () => {
    let limitsCalls = 0
    const customLimits = {
      maxArchiveBytes: 1 * 1024 * 1024,
      maxFileBytes: 512 * 1024,
      maxUncompressedBytes: 2 * 1024 * 1024,
      maxFiles: 10,
    }
    setProjectSkillsAdminForTests({
      async getProjectSkillLimits() {
        limitsCalls += 1
        return {
          contractVersion: 2,
          limits: customLimits,
          hardLimits: {
            maxArchiveBytes: 100 * 1024 * 1024,
            maxFileBytes: 50 * 1024 * 1024,
            maxUncompressedBytes: 200 * 1024 * 1024,
            maxFiles: 2000,
          },
          updatedAt: NOW,
        }
      },
      async listProjectSkills(): Promise<ListProjectSkillsResponse> {
        return { contractVersion: 2, projectId: PROJECT_ID, revision: 'c'.repeat(64), skills: [], enablements: [], pendingReviewCount: 0 }
      },
      async createProjectSkill(_projectId: string, input: { slug: string; files?: Array<{ path: string }> }): Promise<ProjectSkillMutationResponse> {
        createdPayloads.push({ slug: input.slug, files: input.files ?? [] })
        return { contractVersion: 2, revision: 'd'.repeat(64), skill: makeSkillRecord(input.slug, input.slug) }
      },
    } as unknown as ProjectSkillsAdmin)

    const folder = join(importRoot, 'custom-cap-skill')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'SKILL.md'), SKILL_MD)
    writeFileSync(join(folder, 'data.bin'), Buffer.alloc(600 * 1024))

    let caught: unknown
    try {
      await handler(ctx, { ...scope, sourcePath: folder })
    } catch (error) {
      caught = error
    }
    const error = caught as Error & { code?: string; detail?: unknown }
    expect(limitsCalls).toBe(1)
    expect(error.code).toBe('pskill_payload_too_large')
    expect(error.detail).toEqual({
      reason: 'file_too_large',
      path: 'data.bin',
      actual: 600 * 1024,
      limit: 512 * 1024,
      limits: customLimits,
    })
  })

  it('falls back to legacy 5/2/10 MiB caps when an older admin returns 404 on /limits', async () => {
    setProjectSkillsAdminForTests({
      async getProjectSkillLimits() {
        throw Object.assign(new Error('Not Found'), { status: 404 })
      },
      async listProjectSkills(): Promise<ListProjectSkillsResponse> {
        return { contractVersion: 2, projectId: PROJECT_ID, revision: 'c'.repeat(64), skills: [], enablements: [], pendingReviewCount: 0 }
      },
      async createProjectSkill(_projectId: string, input: { slug: string; files?: Array<{ path: string }> }): Promise<ProjectSkillMutationResponse> {
        createdPayloads.push({ slug: input.slug, files: input.files ?? [] })
        return { contractVersion: 2, revision: 'd'.repeat(64), skill: makeSkillRecord(input.slug, input.slug) }
      },
    } as unknown as ProjectSkillsAdmin)

    const folder = join(importRoot, 'legacy-admin-skill')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'SKILL.md'), SKILL_MD)
    writeFileSync(join(folder, 'font.ttf'), Buffer.alloc(2 * 1024 * 1024 + 1))

    let caught: unknown
    try {
      await handler(ctx, { ...scope, sourcePath: folder })
    } catch (error) {
      caught = error
    }
    const error = caught as Error & { code?: string; detail?: unknown }
    expect(error.code).toBe('pskill_payload_too_large')
    expect(error.detail).toEqual({
      reason: 'file_too_large',
      path: 'font.ttf',
      actual: 2 * 1024 * 1024 + 1,
      limit: 2 * 1024 * 1024,
      limits: {
        maxArchiveBytes: 5 * 1024 * 1024,
        maxFileBytes: 2 * 1024 * 1024,
        maxUncompressedBytes: 10 * 1024 * 1024,
        maxFiles: 200,
      },
    })
  })

  it('invalidates cached limits when admin rejects a mutation with pskill_payload_too_large', async () => {
    let limitsCalls = 0
    let failOnce = true
    setProjectSkillsAdminForTests({
      async getProjectSkillLimits() {
        limitsCalls += 1
        return {
          contractVersion: 2,
          limits: {
            maxArchiveBytes: 50 * 1024 * 1024,
            maxFileBytes: 20 * 1024 * 1024,
            maxUncompressedBytes: 100 * 1024 * 1024,
            maxFiles: 200,
          },
          hardLimits: {
            maxArchiveBytes: 100 * 1024 * 1024,
            maxFileBytes: 50 * 1024 * 1024,
            maxUncompressedBytes: 200 * 1024 * 1024,
            maxFiles: 2000,
          },
          updatedAt: NOW,
        }
      },
      async listProjectSkills(): Promise<ListProjectSkillsResponse> {
        return { contractVersion: 2, projectId: PROJECT_ID, revision: 'c'.repeat(64), skills: [], enablements: [], pendingReviewCount: 0 }
      },
      async createProjectSkill(_projectId: string, input: { slug: string; files?: Array<{ path: string }> }): Promise<ProjectSkillMutationResponse> {
        if (failOnce) {
          failOnce = false
          throw new AdminError('payload too large', 'pskill_payload_too_large' as AdminErrorCode, { status: 413 })
        }
        createdPayloads.push({ slug: input.slug, files: input.files ?? [] })
        return { contractVersion: 2, revision: 'd'.repeat(64), skill: makeSkillRecord(input.slug, input.slug) }
      },
    } as unknown as ProjectSkillsAdmin)

    const folder = join(importRoot, 'invalidate-cache-skill')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'SKILL.md'), SKILL_MD)

    await expect(handler(ctx, { ...scope, sourcePath: folder })).rejects.toThrow()
    await handler(ctx, { ...scope, sourcePath: folder })
    expect(limitsCalls).toBe(2)
  })

  it('imports relaxed third-party skills (plain Markdown, Skill.md, .docx/.ttf/.py/.json, non-ASCII folder name)', async () => {
    const folder = join(importRoot, '活动策划助手')
    mkdirSync(join(folder, 'assets'), { recursive: true })
    mkdirSync(join(folder, 'scripts'), { recursive: true })
    writeFileSync(join(folder, 'Skill.md'), '# 活动策划助手\n\n无需 YAML frontmatter 也能导入。\n')
    writeFileSync(join(folder, 'assets', 'template.docx'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]))
    writeFileSync(join(folder, 'assets', 'font.ttf'), Buffer.alloc(18 * 1024 * 1024, 0x41))
    writeFileSync(join(folder, 'scripts', 'run.py'), 'print("ok")\n')
    writeFileSync(join(folder, 'config.json'), '{"version":1}\n')

    const result = await handler(ctx, { ...scope, sourcePath: folder }) as ProjectSkillMutationResponse
    expect(result.skill.slug).toMatch(/^skill-[0-9a-f]{8}$/)
    expect(createdPayloads).toHaveLength(1)
    expect(createdPayloads[0]!.files.map(file => file.path).sort()).toEqual([
      'SKILL.md',
      'assets/font.ttf',
      'assets/template.docx',
      'config.json',
      'scripts/run.py',
    ])
  })

  it('a GBK-encoded SKILL.md is rejected as unreadable, not as empty', async () => {
    const folder = join(importRoot, 'gbk-skill-md')
    mkdirSync(folder, { recursive: true })
    // GBK bytes for "话术" — deliberately not valid UTF-8.
    writeFileSync(join(folder, 'SKILL.md'), Buffer.from([0x23, 0x20, 0xbb, 0xb0, 0xca, 0xf5, 0x0a]))
    let caught: unknown
    try {
      await handler(ctx, { ...scope, sourcePath: folder })
    } catch (error) {
      caught = error
    }
    const error = caught as Error & { code?: string; detail?: unknown }
    expect(error.code).toBe('pskill_invalid_package')
    expect(error.detail).toEqual({ reason: 'unreadable_skill_md', path: 'SKILL.md' })
  })

  it('negative-caches /limits failures: a 502 falls back to new defaults without repeated calls', async () => {
    let limitsCalls = 0
    setProjectSkillsAdminForTests({
      async getProjectSkillLimits() {
        limitsCalls += 1
        throw Object.assign(new Error('Bad Gateway'), { status: 502 })
      },
      async listProjectSkills(): Promise<ListProjectSkillsResponse> {
        return { contractVersion: 2, projectId: PROJECT_ID, revision: 'c'.repeat(64), skills: [], enablements: [], pendingReviewCount: 0 }
      },
      async createProjectSkill(_projectId: string, input: { slug: string; files?: Array<{ path: string }> }): Promise<ProjectSkillMutationResponse> {
        createdPayloads.push({ slug: input.slug, files: input.files ?? [] })
        return { contractVersion: 2, revision: 'd'.repeat(64), skill: makeSkillRecord(input.slug, input.slug) }
      },
    } as unknown as ProjectSkillsAdmin)

    const folder = join(importRoot, 'limits-502-skill')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'SKILL.md'), SKILL_MD)

    // Both imports succeed under the built-in default policy while the failure
    // is negative-cached, and the admin is called exactly once.
    await handler(ctx, { ...scope, sourcePath: folder })
    await handler(ctx, { ...scope, sourcePath: folder })
    expect(limitsCalls).toBe(1)
    expect(createdPayloads).toHaveLength(2)
  })

  it('shares one in-flight /limits request across concurrent imports', async () => {
    let limitsCalls = 0
    setProjectSkillsAdminForTests({
      async getProjectSkillLimits() {
        limitsCalls += 1
        // Widen the race window so both callers are in flight simultaneously.
        await new Promise(resolve => setTimeout(resolve, 25))
        return {
          contractVersion: 2,
          limits: {
            maxArchiveBytes: 50 * 1024 * 1024,
            maxFileBytes: 20 * 1024 * 1024,
            maxUncompressedBytes: 100 * 1024 * 1024,
            maxFiles: 200,
          },
          hardLimits: {
            maxArchiveBytes: 100 * 1024 * 1024,
            maxFileBytes: 50 * 1024 * 1024,
            maxUncompressedBytes: 200 * 1024 * 1024,
            maxFiles: 2000,
          },
          updatedAt: NOW,
        }
      },
      async listProjectSkills(): Promise<ListProjectSkillsResponse> {
        return { contractVersion: 2, projectId: PROJECT_ID, revision: 'c'.repeat(64), skills: [], enablements: [], pendingReviewCount: 0 }
      },
      async createProjectSkill(_projectId: string, input: { slug: string; files?: Array<{ path: string }> }): Promise<ProjectSkillMutationResponse> {
        createdPayloads.push({ slug: input.slug, files: input.files ?? [] })
        return { contractVersion: 2, revision: 'd'.repeat(64), skill: makeSkillRecord(input.slug, input.slug) }
      },
    } as unknown as ProjectSkillsAdmin)

    const folderA = join(importRoot, 'concurrent-a')
    const folderB = join(importRoot, 'concurrent-b')
    for (const folder of [folderA, folderB]) {
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'SKILL.md'), SKILL_MD)
    }

    await Promise.all([
      handler(ctx, { ...scope, sourcePath: folderA }),
      handler(ctx, { ...scope, sourcePath: folderB }),
    ])
    expect(limitsCalls).toBe(1)
    expect(createdPayloads).toHaveLength(2)
  })

  it('the live limits adapter wires the 3s single-hop timeout through withAdmin', async () => {
    // The F3 mocks above replace the whole ProjectSkillsAdmin, so they stay
    // green even if `fetchLiveProjectSkillLimits` stopped passing the short
    // `PSKILL_LIMITS_TIMEOUT_MS` to `withAdmin`. This pins that wiring: the
    // live adapter (not the test override) must construct its AdminClient
    // with requestTimeoutMs = 3000 for `GET /limits`.
    const configModule = await import('@polo-ai/shared/config')
    mock.module('@polo-ai/shared/config', () => ({
      ...configModule,
      getAdminUrl: () => 'https://admin.invalid',
    }))
    const credentialsModule = await import('@polo-ai/shared/credentials')
    mock.module('@polo-ai/shared/credentials', () => ({
      ...credentialsModule,
      getCredentialManager: () => ({
        getAdminTokens: async () => ({
          userId: ACCOUNT_ID,
          accessToken: 'at',
          refreshToken: 'rt',
          expiresAt: Date.now() + 60_000,
          username: 'tester',
          displayName: 'Tester',
          role: 'member',
          groupIds: [],
        }),
        setAdminTokens: async () => {},
      }),
    }))

    const { getProjectSkillsAdmin } = await import('../admin-client')
    const prototype = AdminClient.prototype as unknown as {
      getProjectSkillLimits: (this: { requestTimeoutMs?: number }, token: string) => Promise<unknown>
    }
    const original = prototype.getProjectSkillLimits
    let capturedTimeoutMs: number | undefined
    prototype.getProjectSkillLimits = function (this: { requestTimeoutMs?: number }) {
      capturedTimeoutMs = this.requestTimeoutMs
      return Promise.resolve({
        contractVersion: 2,
        limits: { maxArchiveBytes: 1, maxFileBytes: 1, maxUncompressedBytes: 1, maxFiles: 1 },
        hardLimits: { maxArchiveBytes: 1, maxFileBytes: 1, maxUncompressedBytes: 1, maxFiles: 1 },
        updatedAt: NOW,
      })
    }
    try {
      await getProjectSkillsAdmin().getProjectSkillLimits!()
    } finally {
      prototype.getProjectSkillLimits = original
    }
    expect(capturedTimeoutMs).toBe(3000)
    expect(capturedTimeoutMs).toBeLessThan(20_000)
  })
})
