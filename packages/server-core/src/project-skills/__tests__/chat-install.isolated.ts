// POO-331 S1 — the chat-side install orchestration (`installProjectSkillFromLocal`).
// Fresh and rename installs must mirror the page import; the overwrite
// resolution must ride the exact two paths of the page's "submit local copy"
// (direct editors publish, members propose with a note, personal projects
// have no proposal path); a same-slug skill is a STRUCTURED conflict result,
// never a throw.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type {
  CreateProjectSkillInput,
  ListProjectSkillsResponse,
  ProjectSkill,
} from '@polo-ai/shared/protocol'
import { deriveProjectSkillSlug } from '@polo-ai/shared/protocol'
import type { RequestContext } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '../../runtime/product-space-executions'
import { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } from '../../handlers/rpc/trusted-product-space-account'
import {
  resetProjectSkillsAdminForTests,
  setProjectSkillsAdminForTests,
  type ProjectSkillsAdmin,
} from '../admin-client'
import {
  installProjectSkillFromLocal,
  listProjectSkillSlugSet,
  resetProjectSkillLimitsCacheForTests,
  resetProjectSkillsActiveProductSpaceReaderForTests,
  setProjectSkillsActiveProductSpaceReaderForTests,
} from '../service'

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111'
const SPACE_ID = 'space-enterprise-1'
const PERSONAL_SPACE_ID = 'space-personal-1'
const PROJECT_ID = 'prj_11111111-1111-4111-8111-111111111111'
const WORKSPACE_ID = 'ws-chat-install-1'
const EXISTING_SKILL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-1',
  name: 'Enterprise Space',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-1' },
} as unknown as TrustedProductSpaceSummary

const PERSONAL_SPACE = {
  id: PERSONAL_SPACE_ID,
  kind: 'personal',
  name: 'Personal Space',
  role: 'owner',
  accessMode: 'active',
  payer: { kind: 'personal' },
} as unknown as TrustedProductSpaceSummary

function makeSkillMd(name: string, description: string): string {
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\nFollow the guide.\n`
}

function makeSkillZip(entries: Record<string, string>): Uint8Array {
  const input: Record<string, Uint8Array> = {}
  for (const [k, v] of Object.entries(entries)) input[k] = new TextEncoder().encode(v)
  return zipSync(input)
}

function makeContractSkill(overrides: Partial<ProjectSkill>): ProjectSkill {
  return {
    id: EXISTING_SKILL_ID,
    projectId: PROJECT_ID,
    slug: 'release-notes',
    name: 'Release Notes',
    description: 'Existing skill',
    icon: null,
    source: 'import',
    files: [],
    checksum: `sha256:${'0'.repeat(64)}`,
    createdByAccountId: ACCOUNT_ID,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    version: 3,
    versionCount: 1,
    canDirectEdit: true,
    pendingProposalCount: 0,
    ...overrides,
  }
}

function makeListResponse(skills: ProjectSkill[]): ListProjectSkillsResponse {
  return {
    contractVersion: 2,
    projectId: PROJECT_ID,
    revision: 'rev-chat-install',
    skills,
    enablements: [],
    pendingReviewCount: 0,
  }
}

function makeMutationResponse(skill: ProjectSkill) {
  return { contractVersion: 2 as const, revision: 'rev-mutation', skill }
}

/** The full trusted-scope test rig from draft-event-and-ipc.isolated.ts. */
function activateScope(space: TrustedProductSpaceSummary): void {
  setRuntimeActiveProductSpace(space.id, space.kind as 'enterprise' | 'personal')
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setProjectSkillsActiveProductSpaceReaderForTests((acc, sp) =>
    acc === ACCOUNT_ID && sp === space.id ? space : null,
  )
}

function deactivateScope(): void {
  resetProjectSkillsActiveProductSpaceReaderForTests()
  resetProjectSkillsAdminForTests()
  resetProjectSkillLimitsCacheForTests()
  setRuntimeActiveProductSpace(null)
  setRuntimeActiveProductSpaceAccount(null)
  setSyncTrustedProductSpaceAccountId(null)
  setTrustedProductSpaceAccountProvider(async () => null)
}

function makeDeps(workspaceRoot: string): HandlerDeps<ISessionManager> {
  return {
    sessionManager: { getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }] },
    platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  } as unknown as HandlerDeps<ISessionManager>
}

const CTX: RequestContext = { clientId: 'chat-install-test', workspaceId: WORKSPACE_ID, webContentsId: null }
const SCOPE = { workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID }

interface RecordingAdmin extends ProjectSkillsAdmin {
  createdInputs: CreateProjectSkillInput[]
  publishedInputs: unknown[]
  proposedInputs: unknown[]
}

function makeRecordingAdmin(
  list: ProjectSkill[],
  limits?: { maxArchiveBytes: number; maxFileBytes: number; maxUncompressedBytes: number; maxFiles: number },
): RecordingAdmin {
  const admin: RecordingAdmin = {
    createdInputs: [],
    publishedInputs: [],
    proposedInputs: [],
    async getProjectSkillLimits() {
      const active = limits ?? { maxArchiveBytes: 50 * 1024 * 1024, maxFileBytes: 20 * 1024 * 1024, maxUncompressedBytes: 100 * 1024 * 1024, maxFiles: 200 }
      return {
        contractVersion: 2 as const,
        limits: active,
        hardLimits: { ...active, maxArchiveBytes: active.maxArchiveBytes * 2, maxFileBytes: active.maxFileBytes * 2, maxUncompressedBytes: active.maxUncompressedBytes * 2, maxFiles: 2000 },
        updatedAt: '2026-12-01T00:00:00.000Z',
      }
    },
    async listProjectSkills() {
      return makeListResponse(list)
    },
    async createProjectSkill(_projectId, input) {
      admin.createdInputs.push(input)
      return makeMutationResponse(makeContractSkill({
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        slug: input.slug,
        name: input.name ?? input.slug,
        description: input.description ?? '',
        version: 1,
      }))
    },
    async publishProjectSkillVersion(_projectId, _skillId, input) {
      admin.publishedInputs.push(input)
      return makeMutationResponse(makeContractSkill({ version: 4 }))
    },
    async submitProjectSkillProposal(_projectId, _skillId, input) {
      admin.proposedInputs.push(input)
      return {
        contractVersion: 2 as const,
        proposal: {
          id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          projectId: PROJECT_ID,
          skillId: EXISTING_SKILL_ID,
          slug: 'release-notes',
          skillName: 'Release Notes',
          skillIcon: null,
          submittedByAccountId: ACCOUNT_ID,
          submittedByName: 'Member',
          baseVersion: 3,
          note: input.note,
          fileCount: input.files.length,
          files: [],
          checksum: `sha256:${'1'.repeat(64)}`,
          status: 'pending' as const,
          submittedAt: '2026-12-02T00:00:00.000Z',
          reviewedAt: null,
          reviewedByName: null,
          resultingVersion: null,
        },
      }
    },
    // Unreachable from the orchestration — fail loudly like the other pskill
    // test mocks do.
    async updateProjectSkill() { throw new Error('unexpected updateProjectSkill') },
    async deleteProjectSkill() { throw new Error('unexpected deleteProjectSkill') },
    async setProjectSkillEnablement() { throw new Error('unexpected setProjectSkillEnablement') },
    async exportProjectSkill() { throw new Error('unexpected exportProjectSkill') },
    async exportAllProjectSkills() { throw new Error('unexpected exportAllProjectSkills') },
    async listProjectSkillVersions() { throw new Error('unexpected listProjectSkillVersions') },
    async rollbackProjectSkillVersion() { throw new Error('unexpected rollbackProjectSkillVersion') },
    async listProjectSkillProposals() { throw new Error('unexpected listProjectSkillProposals') },
    async getProjectSkillProposalFiles() { throw new Error('unexpected getProjectSkillProposalFiles') },
    async decideProjectSkillProposal() { throw new Error('unexpected decideProjectSkillProposal') },
  }
  return admin
}

describe('POO-331 S1: installProjectSkillFromLocal orchestration', () => {
  let workspaceRoot: string
  let importRoot: string

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-chat-install-ws-'))
    importRoot = mkdtempSync(join(tmpdir(), 'polo-chat-install-src-'))
    activateScope(ENTERPRISE_SPACE)
  })

  afterEach(() => {
    deactivateScope()
    rmSync(workspaceRoot, { recursive: true, force: true })
    rmSync(importRoot, { recursive: true, force: true })
  })

  it('installs a fresh package: source import, structured skill reference and file count', async () => {
    const zipPath = join(importRoot, 'release-notes.zip')
    writeFileSync(zipPath, makeSkillZip({
      'SKILL.md': makeSkillMd('Release Notes', 'Drafts the weekly release notes'),
      'references/tone.md': 'Keep it dry.\n',
    }))
    const admin = makeRecordingAdmin([])
    setProjectSkillsAdminForTests(admin)

    const result = await installProjectSkillFromLocal(makeDeps(workspaceRoot), CTX, {
      ...SCOPE,
      sourcePath: zipPath,
    })

    expect(result.status).toBe('installed')
    if (result.status !== 'installed' || result.mode !== 'created') throw new Error('expected created install')
    expect(result.skill.slug).toBe('release-notes')
    expect(result.skill.name).toBe('Release Notes')
    expect(result.skill.version).toBe(1)
    expect(result.fileCount).toBe(2)
    expect(admin.createdInputs).toHaveLength(1)
    expect(admin.createdInputs[0]!.source).toBe('import')
    expect(admin.createdInputs[0]!.files?.some(file => file.path === 'SKILL.md')).toBe(true)
  })

  it('refuses an oversized package with the structured import-failure error', async () => {
    const dir = join(importRoot, 'oversized-skill')
    mkdirSync(join(dir, 'assets'), { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), makeSkillMd('Oversized', 'Too big on purpose'))
    writeFileSync(join(dir, 'assets/blob.bin'), Buffer.alloc(64 * 1024, 7))

    // Tight runtime limits through the admin limits seam: a 64 KiB file must
    // trip the per-file gate without writing a real 20 MB fixture.
    const admin = makeRecordingAdmin([], { maxArchiveBytes: 50 * 1024 * 1024, maxFileBytes: 1024, maxUncompressedBytes: 2048, maxFiles: 200 })
    setProjectSkillsAdminForTests(admin)

    await expect(installProjectSkillFromLocal(makeDeps(workspaceRoot), CTX, {
      ...SCOPE,
      sourcePath: dir,
    })).rejects.toMatchObject({ code: 'pskill_payload_too_large' })
    expect(admin.createdInputs).toHaveLength(0)
  })

  it('refuses a corrupt archive with pskill_invalid_package and installs nothing', async () => {
    const badZipPath = join(importRoot, 'corrupt.zip')
    writeFileSync(badZipPath, 'this is not a zip archive at all')
    const admin = makeRecordingAdmin([])
    setProjectSkillsAdminForTests(admin)

    await expect(installProjectSkillFromLocal(makeDeps(workspaceRoot), CTX, {
      ...SCOPE,
      sourcePath: badZipPath,
    })).rejects.toMatchObject({ code: 'pskill_invalid_package' })
    expect(admin.createdInputs).toHaveLength(0)
  })

  it('returns a STRUCTURED conflict (existing id/version, canDirectEdit, suggested slug) instead of throwing', async () => {
    const zipPath = join(importRoot, 'release-notes.zip')
    writeFileSync(zipPath, makeSkillZip({ 'SKILL.md': makeSkillMd('Release Notes', 'Drafts release notes') }))
    const admin = makeRecordingAdmin([makeContractSkill({ canDirectEdit: false })])
    setProjectSkillsAdminForTests(admin)

    const result = await installProjectSkillFromLocal(makeDeps(workspaceRoot), CTX, {
      ...SCOPE,
      sourcePath: zipPath,
    })

    expect(result.status).toBe('conflict')
    if (result.status !== 'conflict') throw new Error('expected conflict result')
    expect(result.slug).toBe('release-notes')
    expect(result.existing.skillId).toBe(EXISTING_SKILL_ID)
    expect(result.existing.version).toBe(3)
    expect(result.existing.canDirectEdit).toBe(false)
    expect(result.suggestedSlug).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/)
    expect(result.suggestedSlug).not.toBe('release-notes')
    expect(admin.createdInputs).toHaveLength(0)
  })

  it('a chat attachment stored as <uuid>_<name>.zip derives the plain slug: same-name conflict fires across sessions', async () => {
    // POO-330 stores chat attachments as `<uuid>_<originalName>` in the
    // session attachments dir; the store prefix is per-send random. The slug
    // derivation must strip it — otherwise every install of the SAME package
    // derives a different slug and the conflict question never fires
    // (duplicates). Regression: real-device duplicate accept-smoke-skill.
    const uuid = '992264c8-6d08-4f18-8457-89e1e1405d3a'
    const zipPath = join(importRoot, `${uuid}_release-notes.zip`)
    writeFileSync(zipPath, makeSkillZip({ 'SKILL.md': makeSkillMd('Release Notes', 'Drafts release notes') }))
    const admin = makeRecordingAdmin([makeContractSkill({ canDirectEdit: false })])
    setProjectSkillsAdminForTests(admin)

    const result = await installProjectSkillFromLocal(makeDeps(workspaceRoot), CTX, {
      ...SCOPE,
      sourcePath: zipPath,
    })

    expect(result.status).toBe('conflict')
    if (result.status !== 'conflict') throw new Error('expected conflict result')
    expect(result.slug).toBe('release-notes')
    expect(admin.createdInputs).toHaveLength(0)

    // Fresh project: the created slug is the plain package name, never the
    // store prefix.
    const freshAdmin = makeRecordingAdmin([])
    setProjectSkillsAdminForTests(freshAdmin)
    const fresh = await installProjectSkillFromLocal(makeDeps(workspaceRoot), CTX, {
      ...SCOPE,
      sourcePath: zipPath,
    })
    expect(fresh.status).toBe('installed')
    if (fresh.status !== 'installed' || fresh.mode !== 'created') throw new Error('expected created install')
    expect(fresh.skill.slug).toBe('release-notes')
    expect(freshAdmin.createdInputs[0]!.slug).toBe('release-notes')
  })

  it('installs under the renamed slug when the caller provides a new name', async () => {
    const zipPath = join(importRoot, 'release-notes.zip')
    writeFileSync(zipPath, makeSkillZip({ 'SKILL.md': makeSkillMd('Release Notes', 'Drafts release notes') }))
    const admin = makeRecordingAdmin([makeContractSkill({ canDirectEdit: false })])
    setProjectSkillsAdminForTests(admin)

    const result = await installProjectSkillFromLocal(makeDeps(workspaceRoot), CTX, {
      ...SCOPE,
      sourcePath: zipPath,
      newName: 'Release Notes 2026',
    })

    expect(result.status).toBe('installed')
    if (result.status !== 'installed') throw new Error('expected install')
    expect(result.skill.slug).toBe(deriveProjectSkillSlug('Release Notes 2026'))
    expect(result.skill.slug).not.toBe('release-notes')
    expect(admin.createdInputs).toHaveLength(1)
    expect(admin.createdInputs[0]!.slug).toBe(deriveProjectSkillSlug('Release Notes 2026'))
  })

  it('overwrite resolution with a direct editor PUBLISHES a new version (never pskillUpdate)', async () => {
    const zipPath = join(importRoot, 'release-notes.zip')
    writeFileSync(zipPath, makeSkillZip({ 'SKILL.md': makeSkillMd('Release Notes', 'Drafts release notes v2') }))
    const admin = makeRecordingAdmin([makeContractSkill({ canDirectEdit: true })])
    setProjectSkillsAdminForTests(admin)

    const result = await installProjectSkillFromLocal(makeDeps(workspaceRoot), CTX, {
      ...SCOPE,
      sourcePath: zipPath,
      overwriteSkillId: EXISTING_SKILL_ID,
    })

    expect(result.status).toBe('installed')
    if (result.status !== 'installed' || result.mode !== 'published') throw new Error('expected publish')
    expect(result.skill.version).toBe(4)
    expect(result.fileCount).toBe(1)
    expect(admin.publishedInputs).toHaveLength(1)
    expect((admin.publishedInputs[0] as { baseVersion: number }).baseVersion).toBe(3)
    expect(admin.createdInputs).toHaveLength(0)
    expect(admin.proposedInputs).toHaveLength(0)
  })

  it('overwrite resolution for a member SUBMITS a proposal carrying the required note', async () => {
    const zipPath = join(importRoot, 'release-notes.zip')
    writeFileSync(zipPath, makeSkillZip({ 'SKILL.md': makeSkillMd('Release Notes', 'Member rework') }))
    const admin = makeRecordingAdmin([makeContractSkill({ canDirectEdit: false })])
    setProjectSkillsAdminForTests(admin)

    const result = await installProjectSkillFromLocal(makeDeps(workspaceRoot), CTX, {
      ...SCOPE,
      sourcePath: zipPath,
      overwriteSkillId: EXISTING_SKILL_ID,
      note: 'Reworded the checklist for the APAC rollout',
    })

    expect(result.status).toBe('installed')
    if (result.status !== 'installed' || result.mode !== 'proposed') throw new Error('expected proposal')
    expect(result.skill.id).toBe(EXISTING_SKILL_ID)
    expect(admin.proposedInputs).toHaveLength(1)
    expect((admin.proposedInputs[0] as { note: string }).note).toBe('Reworded the checklist for the APAC rollout')
    expect((admin.proposedInputs[0] as { baseVersion: number }).baseVersion).toBe(3)
    expect(admin.publishedInputs).toHaveLength(0)
    expect(admin.createdInputs).toHaveLength(0)
  })

  it('a member without direct-edit rights in a PERSONAL project has NO overwrite destination', async () => {
    activateScope(PERSONAL_SPACE)
    const zipPath = join(importRoot, 'release-notes.zip')
    writeFileSync(zipPath, makeSkillZip({ 'SKILL.md': makeSkillMd('Release Notes', 'Personal rework') }))
    const admin = makeRecordingAdmin([makeContractSkill({ canDirectEdit: false })])
    setProjectSkillsAdminForTests(admin)

    await expect(installProjectSkillFromLocal(makeDeps(workspaceRoot), CTX, {
      workspaceId: WORKSPACE_ID,
      productSpaceId: PERSONAL_SPACE_ID,
      projectId: PROJECT_ID,
      sourcePath: zipPath,
      overwriteSkillId: EXISTING_SKILL_ID,
      note: 'attempted without a destination',
    })).rejects.toMatchObject({ code: 'pskill_unavailable_in_personal' })
    expect(admin.proposedInputs).toHaveLength(0)
    expect(admin.publishedInputs).toHaveLength(0)
    expect(admin.createdInputs).toHaveLength(0)
  })

  // POO-331 S3 / D6: a token-bound install re-compares the freshly loaded set
  // against the decision token's manifest hash BEFORE anything is written — a
  // source that changed between ask and answer can never install.
  it('token manifest gate: a changed source is refused with pskill_decision_changed before any write', async () => {
    const zipPath = join(importRoot, 'api-check.zip')
    writeFileSync(zipPath, makeSkillZip({
      'SKILL.md': makeSkillMd('Api Check', 'Original content at ask time'),
      'references/tone.md': 'Original tone.\n',
    }))
    const admin = makeRecordingAdmin([makeContractSkill({ slug: 'api-check', canDirectEdit: false })])
    setProjectSkillsAdminForTests(admin)

    // Ask time: the conflict result carries the EXACT staged manifest the
    // decision token binds.
    const ask = await installProjectSkillFromLocal(makeDeps(workspaceRoot), CTX, {
      ...SCOPE,
      sourcePath: zipPath,
    })
    expect(ask.status).toBe('conflict')
    if (ask.status !== 'conflict') throw new Error('expected conflict')
    expect(ask.contentHash).toMatch(/^[0-9a-f]{64}$/)
    expect(ask.files.map(f => f.path)).toContain('SKILL.md')
    expect(ask.totalBytes).toBeGreaterThan(0)

    // The user answers; the package on disk meanwhile MUTATES.
    writeFileSync(zipPath, makeSkillZip({
      'SKILL.md': makeSkillMd('Api Check', 'MUTATED content after the ask'),
      'references/tone.md': 'Mutated tone.\n',
    }))

    await expect(installProjectSkillFromLocal(makeDeps(workspaceRoot), CTX, {
      ...SCOPE,
      sourcePath: zipPath,
      expectedContentHash: ask.contentHash,
    })).rejects.toMatchObject({ code: 'pskill_decision_changed' })
    // Nothing was written through either path.
    expect(admin.createdInputs).toHaveLength(0)
    expect(admin.publishedInputs).toHaveLength(0)
    expect(admin.proposedInputs).toHaveLength(0)

    // The unchanged package with the SAME hash installs normally.
    writeFileSync(zipPath, makeSkillZip({
      'SKILL.md': makeSkillMd('Api Check', 'Original content at ask time'),
      'references/tone.md': 'Original tone.\n',
    }))
    const adminEmpty = makeRecordingAdmin([])
    setProjectSkillsAdminForTests(adminEmpty)
    const ok = await installProjectSkillFromLocal(makeDeps(workspaceRoot), CTX, {
      ...SCOPE,
      sourcePath: zipPath,
      expectedContentHash: ask.contentHash,
    })
    expect(ok.status).toBe('installed')
    expect(adminEmpty.createdInputs).toHaveLength(1)
  })

  // POO-331 S3 / D13 #8: the rename pre-check's slug probe — full scope gate,
  // current slug set. A taken slug refuses BEFORE the token is consumed.
  it('listProjectSkillSlugSet returns the CURRENT project slug set behind the full scope gate', async () => {
    const admin = makeRecordingAdmin([
      makeContractSkill({ slug: 'release-notes' }),
      makeContractSkill({ slug: 'api-check', id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }),
    ])
    setProjectSkillsAdminForTests(admin)

    const slugs = await listProjectSkillSlugSet(makeDeps(workspaceRoot), CTX, SCOPE)
    expect(slugs.has('release-notes')).toBe(true)
    expect(slugs.has('api-check')).toBe(true)
    expect(slugs.has('something-else')).toBe(false)
  })
})
