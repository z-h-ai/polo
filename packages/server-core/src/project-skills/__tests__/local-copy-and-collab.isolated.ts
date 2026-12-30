import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import type {
  CreateProjectSkillInput,
  ListProjectSkillsResponse,
  ProjectSkill,
  ProjectSkillEnablement,
  ProjectSkillMutationResponse,
  ProjectSkillProposal,
} from '@polo-ai/shared/admin/project-skills-contract'
import type { LoadedSkill } from '@polo-ai/shared/skills'
import { projectSessionStoreRoot } from '@polo-ai/shared/sessions'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type { RequestContext } from '@polo-ai/server-core/transport'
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
  resetProjectSkillsActiveProductSpaceReaderForTests,
  resetProjectSkillsSpaceSkillsLoaderForTests,
  setProjectSkillsActiveProductSpaceReaderForTests,
  setProjectSkillsSpaceSkillsLoaderForTests,
} from '../service'
import {
  pskillCopySpaceSkillToProject,
  pskillDecideProposal,
  pskillDiscardLocalChanges,
  pskillGetLocalState,
  pskillGetProposalFiles,
  pskillList,
  pskillListProposals,
  pskillListVersions,
  pskillRollbackVersion,
  pskillSubmitLocalCopy,
} from '../service'
import {
  resetProjectSkillsAdminForTests,
  setProjectSkillsAdminForTests,
  type ProjectSkillsAdmin,
} from '../admin-client'
import {
  evaluateProjectSkillLocalStates,
  invalidateProjectSkillProposalsReconciliationCache,
  loadProjectedProjectSkills,
  projectSkillsProjectionRoot,
  setProjectionStateWriterForTests,
  syncProjectSkillsProjection,
} from '../projection'
import { AdminError } from '@polo-ai/shared/admin'

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111' // signed-in member
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222'
const SPACE_ID = 'space-enterprise-1'
const PROJECT_ID = 'prj_11111111-1111-4111-8111-111111111111'
const WORKSPACE_ID = 'ws-pskill-local-1'
const SKILL_ID_DIRECT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' // created by A (direct editor)
const SKILL_ID_MEMBER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' // created by B (member)
const PROPOSAL_ID_1 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const PROPOSAL_ID_2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const NOW = '2026-12-03T00:00:00.000Z'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-1',
  name: 'Enterprise Space',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-1' },
} as unknown as TrustedProductSpaceSummary

function sha256Hex(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex')
}

function makeSkillZip(entries: Record<string, string | Uint8Array>): Uint8Array {
  const input: Record<string, Uint8Array> = {}
  for (const [k, v] of Object.entries(entries)) {
    input[k] = typeof v === 'string' ? new TextEncoder().encode(v) : v
  }
  return zipSync(input)
}

function makeSkillMd(name: string, description: string, body: string): string {
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`
}

function manifestOf(filesMap: Record<string, string>) {
  return Object.entries(filesMap).map(([path, content]) => ({
    path,
    sizeBytes: new TextEncoder().encode(content).byteLength,
    sha256: sha256Hex(content),
  }))
}

function checksumOf(filesMap: Record<string, string>): string {
  return `sha256:${sha256Hex(JSON.stringify(manifestOf(filesMap)))}`
}

/**
 * In-memory polo-admin double. Faithful enough for the collaboration flows:
 * version rows bump monotonically, proposals carry pending/adopted/rejected
 * status, and archives always match the manifest of the owning version.
 */
function createMockAdmin() {
  const state = {
    skills: [] as ProjectSkill[],
    proposals: [] as ProjectSkillProposal[],
    archives: new Map<string, Uint8Array>(),
    createdPayloads: [] as CreateProjectSkillInput[],
    publishPayloads: [] as Array<{ skillId: string; baseVersion: number; note?: string }>,
    proposalPayloads: [] as Array<{ skillId: string; baseVersion: number; note: string }>,
  }

  const makeSkill = (overrides: {
    id: string
    slug: string
    filesMap: Record<string, string>
    createdByAccountId: string
    canDirectEdit: boolean
  }): ProjectSkill => {
    const files = manifestOf(overrides.filesMap)
    return {
      id: overrides.id,
      projectId: PROJECT_ID,
      slug: overrides.slug,
      name: overrides.slug,
      description: `Description for ${overrides.slug}`,
      icon: null,
      source: 'import',
      files,
      checksum: checksumOf(overrides.filesMap),
      createdByAccountId: overrides.createdByAccountId,
      createdAt: NOW,
      updatedAt: NOW,
      version: 1,
      versionCount: 1,
      canDirectEdit: overrides.canDirectEdit,
      pendingProposalCount: 0,
    }
  }

  const putArchive = (skillId: string, slug: string, filesMap: Record<string, string>): void => {
    const entries: Record<string, Uint8Array> = {}
    for (const [p, content] of Object.entries(filesMap)) {
      entries[`${slug}/${p}`] = new TextEncoder().encode(content)
    }
    state.archives.set(skillId, zipSync(entries))
  }

  const replaceVersion = (skillId: string, filesMap: Record<string, string>): ProjectSkill => {
    const existing = state.skills.find(s => s.id === skillId)!
    const next: ProjectSkill = {
      ...existing,
      files: manifestOf(filesMap),
      checksum: checksumOf(filesMap),
      version: existing.version + 1,
      versionCount: Math.min(existing.versionCount + 1, 10),
      updatedAt: NOW,
    }
    state.skills = state.skills.map(s => s.id === skillId ? next : s)
    putArchive(skillId, existing.slug, filesMap)
    return next
  }

  const admin: ProjectSkillsAdmin = {
    async listProjectSkills(): Promise<ListProjectSkillsResponse> {
      return {
        contractVersion: 2,
        projectId: PROJECT_ID,
        pendingReviewCount: state.proposals.filter(p => p.status === 'pending').length,
        revision: sha256Hex(JSON.stringify(state.skills.map(s => `${s.id}:${s.version}:${s.checksum}`))),
        skills: state.skills,
        enablements: [] as ProjectSkillEnablement[],
      }
    },
    async createProjectSkill(_projectId, input): Promise<ProjectSkillMutationResponse> {
      state.createdPayloads.push(input)
      const filesMap: Record<string, string> = {}
      for (const file of input.files ?? []) {
        filesMap[file.path] = file.encoding === 'base64'
          ? Buffer.from(file.content, 'base64').toString('utf-8')
          : file.content
      }
      const skill: ProjectSkill = {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        projectId: PROJECT_ID,
        slug: input.slug,
        name: input.name ?? input.slug,
        description: input.description ?? `Imported ${input.slug}`,
        icon: input.icon ?? null,
        source: 'import',
        files: manifestOf(filesMap),
        checksum: checksumOf(filesMap),
        createdByAccountId: ACCOUNT_A,
        createdAt: NOW,
        updatedAt: NOW,
        version: 1,
        versionCount: 1,
        canDirectEdit: true,
        pendingProposalCount: 0,
      }
      state.skills = [...state.skills.filter(s => s.slug !== skill.slug), skill]
      putArchive(skill.id, input.slug, filesMap)
      return { contractVersion: 2, revision: sha256Hex('created'), skill }
    },
    async updateProjectSkill(_projectId, skillId): Promise<ProjectSkillMutationResponse> {
      const existing = state.skills.find(s => s.id === skillId)!
      return { contractVersion: 2, revision: sha256Hex('updated'), skill: existing }
    },
    async deleteProjectSkill(_projectId, skillId) {
      state.skills = state.skills.filter(s => s.id !== skillId)
      return { contractVersion: 2, projectId: PROJECT_ID, skillId, deleted: true, revision: sha256Hex('deleted') }
    },
    async setProjectSkillEnablement(_projectId, input) {
      return {
        contractVersion: 2,
        revision: sha256Hex('enable'),
        enablement: {
          accountId: ACCOUNT_A,
          projectId: PROJECT_ID,
          skillRefKind: input.skillRefKind,
          skillRefId: input.skillRefId,
          enabled: input.enabled,
          updatedAt: NOW,
        },
      }
    },
    async exportProjectSkill(_projectId, skillId) {
      const bytes = state.archives.get(skillId)
      if (!bytes) throw new Error(`Missing archive for ${skillId}`)
      return { bytes, checksum: null, etag: null }
    },
    async exportAllProjectSkills() {
      return { bytes: new Uint8Array(), revision: null, etag: null }
    },
    async publishProjectSkillVersion(_projectId, skillId, input) {
      state.publishPayloads.push({ skillId, baseVersion: input.baseVersion, note: input.note })
      const skill = state.skills.find(s => s.id === skillId)
      if (!skill) throw new Error('unknown skill')
      if (input.baseVersion !== skill.version) {
        const error = Object.assign(new Error('revision conflict'), { errorCode: 'pskill_revision_conflict' })
        throw error
      }
      const filesMap: Record<string, string> = {}
      for (const file of input.files) {
        filesMap[file.path] = file.encoding === 'base64'
          ? Buffer.from(file.content, 'base64').toString('utf-8')
          : file.content
      }
      const next = replaceVersion(skillId, filesMap)
      return { contractVersion: 2, revision: sha256Hex('published'), skill: next }
    },
    async listProjectSkillVersions(_projectId, skillId) {
      const skill = state.skills.find(s => s.id === skillId)!
      return {
        contractVersion: 2,
        projectId: PROJECT_ID,
        skillId,
        currentVersion: skill.version,
        versions: [{
          version: skill.version,
          kind: skill.version === 1 ? 'create' : 'publish',
          changeNote: null,
          checksum: skill.checksum,
          createdByAccountId: skill.createdByAccountId,
          createdByName: 'Member A',
          submittedByAccountId: null,
          submittedByName: null,
          rollbackFromVersion: null,
          createdAt: NOW,
        }],
      }
    },
    async rollbackProjectSkillVersion(_projectId, skillId, version) {
      const skill = state.skills.find(s => s.id === skillId)!
      if (version === skill.version) {
        throw Object.assign(new Error('cannot roll back current'), { errorCode: 'pskill_validation_error' })
      }
      // Restore the archive of the requested version (mock keeps only the
      // latest archive, so roll back regenerates v1's known content).
      putArchive(skillId, skill.slug, { 'SKILL.md': makeSkillMd(skill.slug, `Description for ${skill.slug}`, `v1 body of ${skill.slug}`) })
      const restoredFiles = { 'SKILL.md': makeSkillMd(skill.slug, `Description for ${skill.slug}`, `v1 body of ${skill.slug}`) }
      const next = replaceVersion(skillId, restoredFiles)
      return { contractVersion: 2, revision: sha256Hex('rollback'), skill: next }
    },
    async submitProjectSkillProposal(_projectId, skillId, input) {
      state.proposalPayloads.push({ skillId, baseVersion: input.baseVersion, note: input.note })
      const skill = state.skills.find(s => s.id === skillId)!
      const proposal: ProjectSkillProposal = {
        id: state.proposals.length === 0 ? PROPOSAL_ID_1 : PROPOSAL_ID_2,
        projectId: PROJECT_ID,
        skillId,
        slug: skill.slug,
        skillName: skill.name,
        skillIcon: skill.icon,
        submittedByAccountId: ACCOUNT_A,
        submittedByName: 'Member A',
        baseVersion: input.baseVersion,
        note: input.note,
        fileCount: input.files.length,
        files: [],
        checksum: `sha256:${sha256Hex(input.note)}`,
        status: 'pending',
        submittedAt: NOW,
        reviewedAt: null,
        reviewedByName: null,
        resultingVersion: null,
      }
      state.proposals.push(proposal)
      return { contractVersion: 2, proposal }
    },
    async listProjectSkillProposals(_projectId) {
      return { contractVersion: 2, projectId: PROJECT_ID, reviewable: [], mine: state.proposals }
    },
    async getProjectSkillProposalFiles(_projectId, proposalId) {
      const filesMap: Record<string, string> = { 'SKILL.md': 'proposal content' }
      return {
        contractVersion: 2,
        proposalId,
        files: Object.entries(filesMap).map(([path, content]) => ({
          path,
          contentBase64: Buffer.from(content, 'utf-8').toString('base64'),
        })),
      }
    },
    async decideProjectSkillProposal(_projectId, proposalId, input) {
      const proposal = state.proposals.find(p => p.id === proposalId)!
      let decided: ProjectSkillProposal
      if (input.decision === 'adopt') {
        const filesMap: Record<string, string> = { 'SKILL.md': 'proposal content' }
        const next = replaceVersion(proposal.skillId, filesMap)
        decided = {
          ...proposal,
          status: 'adopted',
          reviewedAt: NOW,
          reviewedByName: 'Reviewer',
          resultingVersion: next.version,
        }
        state.skills = state.skills.map(s => s.id === proposal.skillId ? next : s)
      } else {
        decided = {
          ...proposal,
          status: 'rejected',
          reviewedAt: NOW,
          reviewedByName: 'Reviewer',
        }
      }
      state.proposals = state.proposals.map(p => p.id === proposalId ? decided : p)
      return { contractVersion: 2, revision: sha256Hex('decided'), proposal: decided, skill: state.skills.find(s => s.id === proposal.skillId)! }
    },
  }

  return { state, admin, makeSkill, putArchive, replaceVersion }
}

type Harness = ReturnType<typeof createMockAdmin>

function seedSkill(harness: Harness, overrides: {
  id: string
  slug: string
  createdByAccountId: string
  canDirectEdit: boolean
  body?: string
}): ProjectSkill {
  const body = overrides.body ?? `v1 body of ${overrides.slug}`
  const skill = harness.makeSkill({
    id: overrides.id,
    slug: overrides.slug,
    createdByAccountId: overrides.createdByAccountId,
    canDirectEdit: overrides.canDirectEdit,
    filesMap: { 'SKILL.md': makeSkillMd(overrides.slug, `Description for ${overrides.slug}`, body) },
  })
  harness.state.skills.push(skill)
  harness.putArchive(overrides.id, overrides.slug, {
    'SKILL.md': makeSkillMd(overrides.slug, `Description for ${overrides.slug}`, body),
  })
  return skill
}

describe('POO-253 v2: local working copies, collaboration submit/reconcile, and space-skill copy', () => {
  let workspaceRoot: string
  let harness: Harness

  const skillsRoot = () => projectSkillsProjectionRoot(workspaceRoot, PROJECT_ID)
  const skillDir = (slug: string) => join(skillsRoot(), slug)

  const readStateFile = (): {
    revision: string | null
    skills: Record<string, {
      id: string
      version: number
      checksum: string
      cleanHash: string | null
      forceResync?: boolean
      local?: {
        baseVersion?: number
        serverAhead?: boolean
        pending?: { proposalId: string; note: string; submittedAt: string; submittedHash: string; submittedByAccountId?: string }
      }
    }>
  } => {
    const raw = readFileSync(join(projectSessionStoreRoot(workspaceRoot, PROJECT_ID), '.project-skills-projection.json'), 'utf-8')
    return JSON.parse(raw)
  }

  /** Tests that mutate proposal status behind the service's back must bust the reconciliation cache. */
  const bustProposalCache = () => invalidateProjectSkillProposalsReconciliationCache(PROJECT_ID)

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-collab-'))
    harness = createMockAdmin()
    setProjectSkillsAdminForTests(harness.admin)
    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_A)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_A)
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_A)
    setProjectSkillsActiveProductSpaceReaderForTests((acc, sp) =>
      acc === ACCOUNT_A && sp === SPACE_ID ? ENTERPRISE_SPACE : null,
    )
  })

  afterEach(() => {
    bustProposalCache()
    resetProjectSkillsActiveProductSpaceReaderForTests()
    resetProjectSkillsAdminForTests()
    resetProjectSkillsSpaceSkillsLoaderForTests()
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    setTrustedProductSpaceAccountProvider(async () => null)
    rmSync(workspaceRoot, { recursive: true, force: true })
  })

  const deps = (): HandlerDeps<ISessionManager> => ({
    sessionManager: {
      getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }],
    },
    platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  } as unknown as HandlerDeps<ISessionManager>)

  const ctx = (): RequestContext => ({ clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null })

  const scopeOf = () => ({ workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID })

  const localStateOf = async (skillId: string) => {
    const result = await pskillGetLocalState(deps(), ctx(), scopeOf())
    const entry = result.skills.find(s => s.skillId === skillId)
    expect(entry).toBeDefined()
    return entry!
  }

  it('dirty detection: untouched copy is clean, edited copy is dirty, server advance protects it from sync', async () => {
    const skill = seedSkill(harness, { id: SKILL_ID_DIRECT, slug: 'team-skill', createdByAccountId: ACCOUNT_A, canDirectEdit: true })

    // Initial sync materializes the working copy.
    await pskillGetLocalState(deps(), ctx(), scopeOf())
    const projectedMd = readFileSync(join(skillDir('team-skill'), 'SKILL.md'), 'utf-8')
    expect(projectedMd).toContain('v1 body of team-skill')
    expect(readStateFile().skills['team-skill']).toMatchObject({ id: skill.id, version: 1 })

    // Untouched: clean, based on v1.
    let state = await localStateOf(SKILL_ID_DIRECT)
    expect(state.dirty).toBe(false)
    expect(state.baseVersion).toBe(1)
    expect(state.pending).toBeNull()
    expect(state.serverHasNewerVersion).toBe(false)
    expect(state.localError).toBeNull()
    expect(state.path).toBe(skillDir('team-skill'))

    // Member edits the working copy: dirty, server unchanged.
    writeFileSync(join(skillDir('team-skill'), 'SKILL.md'), makeSkillMd('team-skill', 'Edited locally', 'LOCAL EDIT'), 'utf-8')
    state = await localStateOf(SKILL_ID_DIRECT)
    expect(state.dirty).toBe(true)
    expect(state.serverHasNewerVersion).toBe(false)

    // Server publishes v2: the dirty copy is NOT overwritten and is marked
    // serverAhead; the local edit survives on disk.
    harness.replaceVersion(SKILL_ID_DIRECT, {
      'SKILL.md': makeSkillMd('team-skill', 'Description for team-skill', 'v2 TEAM body'),
    })
    state = await localStateOf(SKILL_ID_DIRECT)
    expect(state.dirty).toBe(true)
    expect(state.baseVersion).toBe(1)
    expect(state.serverHasNewerVersion).toBe(true)
    expect(readFileSync(join(skillDir('team-skill'), 'SKILL.md'), 'utf-8')).toContain('LOCAL EDIT')
    expect(readStateFile().skills['team-skill']).toMatchObject({ version: 1 })

    // Submitting the stale copy is refused before any admin call.
    await expect(
      pskillSubmitLocalCopy(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_DIRECT }),
    ).rejects.toMatchObject({ code: 'pskill_revision_conflict' })
    expect(harness.state.publishPayloads).toHaveLength(0)

    // Discard clears the protection and re-syncs the server version over the
    // local directory; the copy becomes clean on the new base version.
    const afterDiscard = await pskillDiscardLocalChanges(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_DIRECT })
    expect(afterDiscard.dirty).toBe(false)
    expect(afterDiscard.baseVersion).toBe(2)
    expect(afterDiscard.serverHasNewerVersion).toBe(false)
    expect(readFileSync(join(skillDir('team-skill'), 'SKILL.md'), 'utf-8')).toContain('v2 TEAM body')

    const stateRecord = readStateFile().skills['team-skill']
    expect(stateRecord.version).toBe(2)
    expect(stateRecord.cleanHash).toBeTruthy()
    expect(stateRecord.local).toBeUndefined()

    // A fresh edit now submits cleanly as a direct-editor publish.
    writeFileSync(join(skillDir('team-skill'), 'SKILL.md'), makeSkillMd('team-skill', 'Edited locally again', 'PUBLISH ME'), 'utf-8')
    const submit = await pskillSubmitLocalCopy(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_DIRECT })
    expect(submit.mode).toBe('published')
    if (submit.mode === 'published') {
      expect(submit.response.skill.version).toBe(3)
    }
    expect(harness.state.publishPayloads).toEqual([
      { skillId: SKILL_ID_DIRECT, baseVersion: 2, note: undefined },
    ])
    const afterPublish = await localStateOf(SKILL_ID_DIRECT)
    expect(afterPublish.dirty).toBe(false)
    expect(afterPublish.baseVersion).toBe(3)
    expect(readStateFile().skills['team-skill']).toMatchObject({ version: 3 })
  })

  it('member proposals: note required, pending protection with submittedHash baseline, rejected and adopted reconciliation', async () => {
    seedSkill(harness, { id: SKILL_ID_MEMBER, slug: 'member-skill', createdByAccountId: ACCOUNT_B, canDirectEdit: false })
    await pskillGetLocalState(deps(), ctx(), scopeOf())

    // Member edits the copy and submits without a note → refused.
    writeFileSync(join(skillDir('member-skill'), 'SKILL.md'), makeSkillMd('member-skill', 'Member edit', 'MEMBER EDIT'), 'utf-8')
    await expect(
      pskillSubmitLocalCopy(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_MEMBER }),
    ).rejects.toMatchObject({ code: 'pskill_note_required' })
    expect(harness.state.proposals).toHaveLength(0)

    // With a note: proposal path; the copy is protected with a pending record
    // whose submittedHash becomes the dirty baseline.
    const submit = await pskillSubmitLocalCopy(deps(), ctx(), {
      ...scopeOf(),
      skillId: SKILL_ID_MEMBER,
      note: 'Tightened the checklist',
    })
    expect(submit.mode).toBe('proposed')
    if (submit.mode === 'proposed') {
      expect(submit.proposal.status).toBe('pending')
    }
    expect(harness.state.proposalPayloads).toEqual([
      { skillId: SKILL_ID_MEMBER, baseVersion: 1, note: 'Tightened the checklist' },
    ])

    let state = await localStateOf(SKILL_ID_MEMBER)
    expect(state.pending?.proposalId).toBe(PROPOSAL_ID_1)
    expect(state.dirty).toBe(false)
    expect(state.serverHasNewerVersion).toBe(false)

    // Further local edits are dirty against the SUBMITTED content.
    writeFileSync(join(skillDir('member-skill'), 'SKILL.md'), makeSkillMd('member-skill', 'Member edit 2', 'EDITED AGAIN'), 'utf-8')
    state = await localStateOf(SKILL_ID_MEMBER)
    expect(state.dirty).toBe(true)

    // Reviewer rejects: the pending record is dropped at the next sync; dirty
    // detection returns to comparing against the synced (clean) hash, and the
    // member may resubmit.
    harness.state.proposals = harness.state.proposals.map(p =>
      p.id === PROPOSAL_ID_1 ? { ...p, status: 'rejected', reviewedAt: NOW, reviewedByName: 'Reviewer' } : p,
    )
    bustProposalCache()
    state = await localStateOf(SKILL_ID_MEMBER)
    expect(state.pending).toBeNull()
    expect(state.dirty).toBe(true)
    expect(state.baseVersion).toBe(1)
    expect((await pskillListProposals(deps(), ctx(), scopeOf())).mine[0]?.status).toBe('rejected')

    const resubmit = await pskillSubmitLocalCopy(deps(), ctx(), {
      ...scopeOf(),
      skillId: SKILL_ID_MEMBER,
      note: 'Second attempt',
    })
    expect(resubmit.mode).toBe('proposed')

    // Reviewer adopts: the next sync reconciles the pending record — the copy
    // reflects the adopted version, `local` is gone, and the local directory
    // (== submitted content) is preserved rather than re-downloaded.
    harness.state.proposals = harness.state.proposals.map(p =>
      p.id === PROPOSAL_ID_2 ? { ...p, status: 'adopted', reviewedAt: NOW, resultingVersion: 2 } : p,
    )
    // Fixture: the adopted server content must equal what proposal 2 carried
    // (the directory content at resubmit time), not proposal 1's.
    harness.replaceVersion(SKILL_ID_MEMBER, {
      'SKILL.md': makeSkillMd('member-skill', 'Member edit 2', 'EDITED AGAIN'),
    })
    bustProposalCache()
    state = await localStateOf(SKILL_ID_MEMBER)
    expect(state.pending).toBeNull()
    expect(state.dirty).toBe(false)
    expect(state.baseVersion).toBe(2)
    expect(readStateFile().skills['member-skill']).toMatchObject({ version: 2 })
  })

  it('adopted proposal keeps the local working copy and re-bases it on the resulting version', async () => {
    seedSkill(harness, { id: SKILL_ID_MEMBER, slug: 'adopt-flow', createdByAccountId: ACCOUNT_B, canDirectEdit: false })
    await pskillGetLocalState(deps(), ctx(), scopeOf())

    writeFileSync(join(skillDir('adopt-flow'), 'SKILL.md'), makeSkillMd('adopt-flow', 'Adopted edit', 'ADOPTED BODY'), 'utf-8')
    await pskillSubmitLocalCopy(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_MEMBER, note: 'Please adopt' })

    // Reviewer adopts; the server version content equals the submitted content.
    harness.state.proposals = harness.state.proposals.map(p =>
      p.id === PROPOSAL_ID_1 ? { ...p, status: 'adopted', reviewedAt: NOW, resultingVersion: 2 } : p,
    )
    harness.replaceVersion(SKILL_ID_MEMBER, {
      'SKILL.md': makeSkillMd('adopt-flow', 'Adopted edit', 'ADOPTED BODY'),
    })
    bustProposalCache()

    // Count downloads to prove the adoption reconciles WITHOUT re-downloading
    // the archive over the local copy.
    const exportCalls: string[] = []
    const originalExport = harness.admin.exportProjectSkill
    harness.admin.exportProjectSkill = async (projectId, skillId, options) => {
      exportCalls.push(skillId)
      return originalExport(projectId, skillId, options)
    }
    try {
      const state = await localStateOf(SKILL_ID_MEMBER)
      expect(state.pending).toBeNull()
      expect(state.dirty).toBe(false)
      expect(state.baseVersion).toBe(2)
      // The local directory content was NOT clobbered by a re-download.
      expect(readFileSync(join(skillDir('adopt-flow'), 'SKILL.md'), 'utf-8')).toContain('ADOPTED BODY')
      expect(readStateFile().skills['adopt-flow']).toMatchObject({ version: 2 })
      expect(exportCalls).toEqual([])
    } finally {
      harness.admin.exportProjectSkill = originalExport
    }
  })

  it('passthrough: list versions and roll back (projection re-syncs the restored content)', async () => {
    seedSkill(harness, { id: SKILL_ID_DIRECT, slug: 'rollback-skill', createdByAccountId: ACCOUNT_A, canDirectEdit: true })
    await pskillGetLocalState(deps(), ctx(), scopeOf())

    const versions = await pskillListVersions(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_DIRECT })
    expect(versions.currentVersion).toBe(1)
    expect(versions.versions[0]?.kind).toBe('create')

    // Publish v2 from the untouched copy, then roll back to v1.
    writeFileSync(join(skillDir('rollback-skill'), 'SKILL.md'), makeSkillMd('rollback-skill', 'Edited', 'v2 EDIT'), 'utf-8')
    await pskillSubmitLocalCopy(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_DIRECT, note: 'v2' })
    expect(harness.state.skills.find(s => s.id === SKILL_ID_DIRECT)?.version).toBe(2)

    const rolledBack = await pskillRollbackVersion(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_DIRECT, version: 1 })
    expect(rolledBack.skill.version).toBe(3)
    expect(rolledBack.skill.checksum).toBe(harness.state.skills.find(s => s.id === SKILL_ID_DIRECT)!.checksum)

    // The projection re-synced the restored (v1) content and the copy is clean.
    const state = await localStateOf(SKILL_ID_DIRECT)
    expect(state.dirty).toBe(false)
    expect(state.baseVersion).toBe(3)
    expect(readFileSync(join(skillDir('rollback-skill'), 'SKILL.md'), 'utf-8')).toContain(`v1 body of rollback-skill`)
  })

  it('copySpaceSkillToProject imports a canonical space skill into the project via the create pipeline', async () => {
    seedSkill(harness, { id: SKILL_ID_DIRECT, slug: 'existing-project-skill', createdByAccountId: ACCOUNT_A, canDirectEdit: true })

    const spaceRoot = join(workspaceRoot, 'mock-space-root')
    const spaceSkillDir = join(spaceRoot, 'canonical-abc')
    mkdirSync(spaceSkillDir, { recursive: true })
    writeFileSync(join(spaceSkillDir, 'SKILL.md'), makeSkillMd('Space Reviewer', 'Review guide from the space', 'space body'), 'utf-8')
    const spaceSkill: LoadedSkill = {
      slug: 'canonical-abc',
      metadata: { name: 'Space Reviewer', description: 'Review guide from the space' },
      content: 'space body',
      path: spaceSkillDir,
      source: 'workspace',
      canonicalInstallation: {
        artifactId: 'art-1',
        slug: 'space-reviewer',
        version: '1.0.0',
        archiveChecksum: 'a'.repeat(64),
        contentDigest: 'b'.repeat(64),
        installedAt: NOW,
        canonicalSource: {
          accountId: ACCOUNT_A,
          productSpaceId: SPACE_ID,
          subjectKind: 'enterprise_instance',
          subjectId: 'subj-1',
          versionId: 'v-1',
        },
      },
    }
    setProjectSkillsSpaceSkillsLoaderForTests(async () => [spaceSkill])

    const response = await pskillCopySpaceSkillToProject(deps(), ctx(), {
      ...scopeOf(),
      spaceSkillSlug: 'space-reviewer',
    })
    expect(response.skill.slug).toBe('space-reviewer')
    expect(response.skill.name).toBe('Space Reviewer')
    expect(harness.state.createdPayloads).toHaveLength(1)
    expect(harness.state.createdPayloads[0]).toMatchObject({ slug: 'space-reviewer', source: 'import' })
    // The imported copy is projected into the project skills directory.
    await pskillGetLocalState(deps(), ctx(), scopeOf())
    expect(existsSync(join(skillDir('space-reviewer'), 'SKILL.md'))).toBe(true)

    // targetSlug override wins over the space slug.
    const renamed = await pskillCopySpaceSkillToProject(deps(), ctx(), {
      ...scopeOf(),
      spaceSkillSlug: 'space-reviewer',
      targetSlug: 'review-checklist',
    })
    expect(renamed.skill.slug).toBe('review-checklist')

    // Unknown space slug fails with a coded not-found before any admin call.
    await expect(
      pskillCopySpaceSkillToProject(deps(), ctx(), { ...scopeOf(), spaceSkillSlug: 'missing-space-skill' }),
    ).rejects.toMatchObject({ code: 'pskill_not_found' })
  })

  it('loadProjectedProjectSkills prefers the local SKILL.md frontmatter over server metadata', async () => {
    seedSkill(harness, {
      id: SKILL_ID_DIRECT,
      slug: 'rename-me',
      createdByAccountId: ACCOUNT_A,
      canDirectEdit: true,
      body: 'original body',
    })
    await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: {
        contractVersion: 2,
        projectId: PROJECT_ID,
        pendingReviewCount: 0,
        revision: sha256Hex('rev-local-first'),
        skills: harness.state.skills,
        enablements: [],
      },
      admin: harness.admin,
    })

    // The member renames the skill locally (frontmatter edit only).
    writeFileSync(
      join(skillDir('rename-me'), 'SKILL.md'),
      makeSkillMd('Locally Renamed', 'Locally rewritten description', 'original body'),
      'utf-8',
    )

    const loaded = loadProjectedProjectSkills({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_A,
      skills: harness.state.skills,
      enablements: [],
    })
    expect(loaded).toHaveLength(1)
    expect(loaded[0]!.metadata.name).toBe('Locally Renamed')
    expect(loaded[0]!.metadata.description).toBe('Locally rewritten description')
  })

  it('a failed discard keeps the baseline, reports a localError, and refuses to submit — without publish or proposal calls', async () => {
    seedSkill(harness, { id: SKILL_ID_DIRECT, slug: 'discard-fail', createdByAccountId: ACCOUNT_A, canDirectEdit: true })
    await pskillGetLocalState(deps(), ctx(), scopeOf())

    // Local edit + server advance → protected copy.
    writeFileSync(join(skillDir('discard-fail'), 'SKILL.md'), makeSkillMd('discard-fail', 'Edited', 'KEEP ME'), 'utf-8')
    harness.replaceVersion(SKILL_ID_DIRECT, {
      'SKILL.md': makeSkillMd('discard-fail', 'Description for discard-fail', 'v2 TEAM body'),
    })
    await pskillGetLocalState(deps(), ctx(), scopeOf())
    expect(readStateFile().skills['discard-fail'].local).toBeDefined()

    // Discard: the re-download fails → the operation fails as a coded service
    // error instead of silently returning a "clean" state.
    const originalExport = harness.admin.exportProjectSkill
    harness.admin.exportProjectSkill = async () => {
      throw new Error('server down')
    }
    let midDiscardState: { localError: string | null; localErrorCode?: string | null; dirty: boolean; baseVersion: number } | undefined
    try {
      await expect(
        pskillDiscardLocalChanges(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_DIRECT }),
      ).rejects.toMatchObject({ code: 'pskill_service_unavailable' })

      // The record kept its known baseline (never zeroed) and still asks for a
      // re-download; the local edits are still on disk.
      const record = readStateFile().skills['discard-fail']
      expect(record.version).toBe(1)
      expect(record.cleanHash).toBeTruthy()
      expect(record.forceResync).toBe(true)
      expect(readFileSync(join(skillDir('discard-fail'), 'SKILL.md'), 'utf-8')).toContain('KEEP ME')

      // The evaluation (no sync in between) surfaces the unfinished discard…
      const [state] = await evaluateProjectSkillLocalStates({
        workspaceRootPath: workspaceRoot,
        projectId: PROJECT_ID,
        skills: harness.state.skills,
      })
      midDiscardState = state
    } finally {
      harness.admin.exportProjectSkill = originalExport
    }
    expect(midDiscardState?.localError).toContain('discard')
    expect(midDiscardState?.localErrorCode).toBe('resync_failed')
    expect(midDiscardState?.dirty).toBe(true)
    expect(midDiscardState?.baseVersion).toBe(1)

    // …and submission is refused with no publish/proposal call.
    await expect(
      pskillSubmitLocalCopy(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_DIRECT, note: 'sneak' }),
    ).rejects.toMatchObject({ code: 'pskill_local_state_unknown' })
    expect(harness.state.publishPayloads).toHaveLength(0)
    expect(harness.state.proposalPayloads).toHaveLength(0)

    // A later successful sync completes the discard.
    const recovered = await pskillDiscardLocalChanges(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_DIRECT })
    expect(recovered.dirty).toBe(false)
    expect(recovered.baseVersion).toBe(2)
    expect(readFileSync(join(skillDir('discard-fail'), 'SKILL.md'), 'utf-8')).toContain('v2 TEAM body')
  })

  it('a discard whose swap SUCCEEDED is not misreported as a service outage when only the incremental state write fails', async () => {
    seedSkill(harness, { id: SKILL_ID_DIRECT, slug: 'discard-swap-ok', createdByAccountId: ACCOUNT_A, canDirectEdit: true })
    await pskillGetLocalState(deps(), ctx(), scopeOf())

    // Local edit + server advance → protected copy the member then discards.
    writeFileSync(join(skillDir('discard-swap-ok'), 'SKILL.md'), makeSkillMd('discard-swap-ok', 'Edited', 'LOCAL EDITS'), 'utf-8')
    harness.replaceVersion(SKILL_ID_DIRECT, {
      'SKILL.md': makeSkillMd('discard-swap-ok', 'Description for discard-swap-ok', 'v2 TEAM body'),
    })
    await pskillGetLocalState(deps(), ctx(), scopeOf())
    expect(readStateFile().skills['discard-swap-ok'].local).toBeDefined()

    // Fail ONLY the incremental state write right after the swap. Write order
    // during the discard: 1 = clear local state, 2 = post-swap incremental
    // persist, 3 = the sync's final write (allowed, keeps revision: null).
    const statePath = join(projectSessionStoreRoot(workspaceRoot, PROJECT_ID), '.project-skills-projection.json')
    let writeCalls = 0
    let discarded: Awaited<ReturnType<typeof pskillDiscardLocalChanges>> | null = null
    try {
      setProjectionStateWriterForTests(async (_ws, _pid, nextState) => {
        writeCalls += 1
        if (writeCalls === 2) {
          throw new Error('EIO: simulated incremental persist failure')
        }
        writeFileSync(statePath, JSON.stringify(nextState, null, 2), 'utf-8')
      })
      discarded = await pskillDiscardLocalChanges(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_DIRECT })
    } finally {
      setProjectionStateWriterForTests(null)
    }

    // The directory was swapped to the server content, so the discard
    // SUCCEEDS: no pskill_service_unavailable, v2 body on disk, clean state.
    expect(writeCalls).toBe(3)
    expect(discarded?.dirty).toBe(false)
    expect(discarded?.localError).toBeNull()
    expect(discarded?.baseVersion).toBe(2)
    expect(readFileSync(join(skillDir('discard-swap-ok'), 'SKILL.md'), 'utf-8')).toContain('v2 TEAM body')
    expect(readStateFile().skills['discard-swap-ok'].local).toBeUndefined()
  })

  it('a failed discard keeps the forceResync record even when SKILL.md is missing, so one later sync finishes the re-download', async () => {
    seedSkill(harness, { id: SKILL_ID_DIRECT, slug: 'discard-no-md', createdByAccountId: ACCOUNT_A, canDirectEdit: true })
    await pskillGetLocalState(deps(), ctx(), scopeOf())

    // Advance the server, then lose SKILL.md on disk (e.g. a crashed cleanup):
    // the mid-discard shape is "forceResync record + incomplete directory".
    harness.replaceVersion(SKILL_ID_DIRECT, {
      'SKILL.md': makeSkillMd('discard-no-md', 'Description for discard-no-md', 'v2 TEAM body'),
    })
    rmSync(join(skillDir('discard-no-md'), 'SKILL.md'))

    const originalExport = harness.admin.exportProjectSkill
    harness.admin.exportProjectSkill = async () => {
      throw new Error('server down')
    }
    try {
      // The re-download truly failed → the coded service error still fires.
      await expect(
        pskillDiscardLocalChanges(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_DIRECT }),
      ).rejects.toMatchObject({ code: 'pskill_service_unavailable' })

      // The record SURVIVES the missing SKILL.md (dropping it used to send the
      // next sync down the "no record" branch, so the discard never completed).
      const record = readStateFile().skills['discard-no-md']
      expect(record).toBeDefined()
      expect(record.version).toBe(1)
      expect(record.forceResync).toBe(true)
    } finally {
      harness.admin.exportProjectSkill = originalExport
    }

    // One successful sync finishes the discard: server content restored, the
    // record moves to the new version and forceResync is cleared.
    await pskillGetLocalState(deps(), ctx(), scopeOf())
    expect(readFileSync(join(skillDir('discard-no-md'), 'SKILL.md'), 'utf-8')).toContain('v2 TEAM body')
    const healed = readStateFile().skills['discard-no-md']
    expect(healed.version).toBe(2)
    expect(healed.forceResync).toBeUndefined()
    const { skills: states } = await pskillGetLocalState(deps(), ctx(), scopeOf())
    const state = states.find(s => s.skillId === SKILL_ID_DIRECT)!
    expect(state.dirty).toBe(false)
    expect(state.localErrorCode).toBeNull()
  })

  it('a legacy record without a known version cannot submit: the copy is refused as an unknown state', async () => {
    seedSkill(harness, { id: SKILL_ID_DIRECT, slug: 'legacy-copy', createdByAccountId: ACCOUNT_A, canDirectEdit: true })
    await pskillGetLocalState(deps(), ctx(), scopeOf())

    // Rewrite the record into its pre-v2 shape (no version / cleanHash), as
    // written by the v1 client, then edit the copy locally.
    const statePath = join(projectSessionStoreRoot(workspaceRoot, PROJECT_ID), '.project-skills-projection.json')
    const state = readStateFile()
    const { version: _v, cleanHash: _h, ...legacyRecord } = state.skills['legacy-copy']
    writeFileSync(statePath, JSON.stringify({ ...state, skills: { ...state.skills, 'legacy-copy': legacyRecord } }), 'utf-8')
    writeFileSync(join(skillDir('legacy-copy'), 'SKILL.md'), makeSkillMd('legacy-copy', 'Edited', 'STALE BODY'), 'utf-8')

    await expect(
      pskillSubmitLocalCopy(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_DIRECT }),
    ).rejects.toMatchObject({ code: 'pskill_local_state_unknown' })
    expect(harness.state.publishPayloads).toHaveLength(0)
    expect(harness.state.proposalPayloads).toHaveLength(0)

    // The evaluation (without a healing sync) reports the unknown baseline.
    const [state2] = await evaluateProjectSkillLocalStates({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skills: harness.state.skills,
    })
    expect(state2?.localError)
      .toBe('Local copy base version unknown; discard local changes to restore the team version')
    expect(state2?.localErrorCode).toBe('base_version_unknown')
  })

  // CNB runner（linux 容器）以 root 跑（-u root）：chmod 制造的不可写/不可读在 root 下失效，本用例的失败语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-76e-1kb47pr8l）。
  it.skipIf(process.getuid?.() === 0)('every localError carries its stable localErrorCode (render-review R1-4): skill_md_missing / symlink / read_failed / over_limit', async () => {
    seedSkill(harness, { id: SKILL_ID_MEMBER, slug: 'coded-errors', createdByAccountId: ACCOUNT_B, canDirectEdit: false })
    await pskillGetLocalState(deps(), ctx(), scopeOf())
    const dir = skillDir('coded-errors')
    const evalNow = async () => (await evaluateProjectSkillLocalStates({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skills: harness.state.skills,
    })).find((s) => s.skillId === SKILL_ID_MEMBER)

    // A clean copy reports no error at all.
    const clean = await evalNow()
    expect(clean?.localError).toBeNull()
    expect(clean?.localErrorCode).toBeNull()

    // SKILL.md removed → skill_md_missing.
    rmSync(join(dir, 'SKILL.md'))
    let state = await evalNow()
    expect(state?.localErrorCode).toBe('skill_md_missing')
    expect(state?.localError).toBe('SKILL.md is missing')

    // A symbolic link anywhere in the copy → symlink.
    writeFileSync(join(dir, 'SKILL.md'), makeSkillMd('coded-errors', 'Description for coded-errors', 'body'), 'utf-8')
    symlinkSync(join(dir, 'SKILL.md'), join(dir, 'alias'))
    try {
      state = await evalNow()
      expect(state?.localErrorCode).toBe('symlink')
      expect(state?.localError).toContain('Symbolic links')
    } finally {
      unlinkSync(join(dir, 'alias'))
    }

    // An unreadable nested directory → read_failed (restored afterwards so the
    // afterEach rmSync can still clean the tmp tree).
    mkdirSync(join(dir, 'locked'))
    chmodSync(join(dir, 'locked'), 0o000)
    try {
      state = await evalNow()
      expect(state?.localErrorCode).toBe('read_failed')
      expect(state?.localError).toContain('Unable to read skill directory')
    } finally {
      chmodSync(join(dir, 'locked'), 0o755)
    }

    // Beyond the hard package file limit → over_limit.
    for (let i = 0; i <= 2000; i += 1) {
      writeFileSync(join(dir, `pad-${String(i).padStart(4, '0')}.txt`), 'x', 'utf-8')
    }
    state = await evalNow()
    expect(state?.localErrorCode).toBe('over_limit')
    expect(state?.localError).toContain('maximum of 2000 files')
  })

  it('a server advance during a pending proposal keeps the copy protected and marks serverAhead', async () => {
    seedSkill(harness, { id: SKILL_ID_MEMBER, slug: 'pending-ahead', createdByAccountId: ACCOUNT_B, canDirectEdit: false })
    await pskillGetLocalState(deps(), ctx(), scopeOf())

    writeFileSync(join(skillDir('pending-ahead'), 'SKILL.md'), makeSkillMd('pending-ahead', 'Member edit', 'MEMBER EDIT'), 'utf-8')
    await pskillSubmitLocalCopy(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_MEMBER, note: 'Waiting' })

    // The team moves on while the proposal is pending.
    harness.replaceVersion(SKILL_ID_MEMBER, {
      'SKILL.md': makeSkillMd('pending-ahead', 'Description for pending-ahead', 'v2 TEAM body'),
    })
    const state = await localStateOf(SKILL_ID_MEMBER)
    expect(state.pending?.proposalId).toBe(PROPOSAL_ID_1)
    expect(state.serverHasNewerVersion).toBe(true)
    expect(state.dirty).toBe(false)
    expect(readFileSync(join(skillDir('pending-ahead'), 'SKILL.md'), 'utf-8')).toContain('MEMBER EDIT')
    expect(readStateFile().skills['pending-ahead'].local?.serverAhead).toBe(true)
  })

  it('a pending proposal submitted by another account is dropped and the copy becomes syncable again', async () => {
    seedSkill(harness, { id: SKILL_ID_MEMBER, slug: 'switch-account', createdByAccountId: ACCOUNT_B, canDirectEdit: false })
    await pskillGetLocalState(deps(), ctx(), scopeOf())

    // The (unedited) copy is submitted under ACCOUNT_A; the record then says
    // the pending proposal belonged to ACCOUNT_B — e.g. after an account
    // switch on this machine.
    await pskillSubmitLocalCopy(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_MEMBER, note: 'Carry over' })
    const statePath = join(projectSessionStoreRoot(workspaceRoot, PROJECT_ID), '.project-skills-projection.json')
    const state = readStateFile()
    state.skills['switch-account'].local!.pending!.submittedByAccountId = ACCOUNT_B
    writeFileSync(statePath, JSON.stringify(state), 'utf-8')

    let local = await localStateOf(SKILL_ID_MEMBER)
    expect(local.pending).toBeNull()
    expect(local.dirty).toBe(false)

    // The copy is owned by the synchronizer again: a server advance flows in.
    harness.replaceVersion(SKILL_ID_MEMBER, {
      'SKILL.md': makeSkillMd('switch-account', 'Description for switch-account', 'v2 TEAM body'),
    })
    local = await localStateOf(SKILL_ID_MEMBER)
    expect(local.dirty).toBe(false)
    expect(local.baseVersion).toBe(2)
    expect(readFileSync(join(skillDir('switch-account'), 'SKILL.md'), 'utf-8')).toContain('v2 TEAM body')
  })

  it('a failed proposals read leaves the pending record untouched (reconciliation is best-effort)', async () => {
    seedSkill(harness, { id: SKILL_ID_MEMBER, slug: 'reconcile-fail', createdByAccountId: ACCOUNT_B, canDirectEdit: false })
    await pskillGetLocalState(deps(), ctx(), scopeOf())
    writeFileSync(join(skillDir('reconcile-fail'), 'SKILL.md'), makeSkillMd('reconcile-fail', 'Member edit', 'MEMBER EDIT'), 'utf-8')
    await pskillSubmitLocalCopy(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_MEMBER, note: 'Waiting' })

    // The reviewer adopts while the proposals endpoint is down.
    harness.state.proposals = harness.state.proposals.map(p =>
      p.id === PROPOSAL_ID_1 ? { ...p, status: 'adopted', reviewedAt: NOW, resultingVersion: 2 } : p,
    )
    harness.replaceVersion(SKILL_ID_MEMBER, {
      'SKILL.md': makeSkillMd('reconcile-fail', 'Member edit', 'MEMBER EDIT'),
    })
    const originalList = harness.admin.listProjectSkillProposals
    harness.admin.listProjectSkillProposals = async () => {
      throw new Error('proposals endpoint down')
    }
    bustProposalCache()
    let state = await localStateOf(SKILL_ID_MEMBER)
    expect(state.pending?.proposalId).toBe(PROPOSAL_ID_1)

    // Once the endpoint recovers, the next sync reconciles the adoption.
    harness.admin.listProjectSkillProposals = originalList
    bustProposalCache()
    state = await localStateOf(SKILL_ID_MEMBER)
    expect(state.pending).toBeNull()
    expect(state.dirty).toBe(false)
    expect(state.baseVersion).toBe(2)
  })

  it('decideProposal adopts through the service and reconciles the pending record without re-downloading', async () => {
    seedSkill(harness, { id: SKILL_ID_MEMBER, slug: 'decide-flow', createdByAccountId: ACCOUNT_B, canDirectEdit: false })
    await pskillGetLocalState(deps(), ctx(), scopeOf())
    writeFileSync(join(skillDir('decide-flow'), 'SKILL.md'), makeSkillMd('decide-flow', 'Member edit', 'MEMBER EDIT'), 'utf-8')
    await pskillSubmitLocalCopy(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_MEMBER, note: 'Adopt me' })

    // Same-machine reviewer: adopt through the service.
    const response = await pskillDecideProposal(deps(), ctx(), {
      ...scopeOf(),
      proposalId: PROPOSAL_ID_1,
      decision: 'adopt',
    })
    expect(response.proposal.status).toBe('adopted')
    expect(response.skill.version).toBe(2)

    const exportCalls: string[] = []
    const originalExport = harness.admin.exportProjectSkill
    harness.admin.exportProjectSkill = async (projectId, skillId, options) => {
      exportCalls.push(skillId)
      return originalExport(projectId, skillId, options)
    }
    try {
      const state = await localStateOf(SKILL_ID_MEMBER)
      expect(state.pending).toBeNull()
      expect(state.dirty).toBe(false)
      expect(state.baseVersion).toBe(2)
      expect(readFileSync(join(skillDir('decide-flow'), 'SKILL.md'), 'utf-8')).toContain('MEMBER EDIT')
      expect(exportCalls).toEqual([])
    } finally {
      harness.admin.exportProjectSkill = originalExport
    }
  })

  it('getProposalFiles passes the admin response through untouched, including empty base64 payloads', async () => {
    seedSkill(harness, { id: SKILL_ID_MEMBER, slug: 'files-passthrough', createdByAccountId: ACCOUNT_B, canDirectEdit: false })
    const passthrough = {
      contractVersion: 2 as const,
      proposalId: PROPOSAL_ID_1,
      files: [{ path: 'SKILL.md', contentBase64: '' }],
    }
    const original = harness.admin.getProjectSkillProposalFiles
    harness.admin.getProjectSkillProposalFiles = async () => passthrough
    try {
      const result = await pskillGetProposalFiles(deps(), ctx(), { ...scopeOf(), proposalId: PROPOSAL_ID_1 })
      expect(result).toEqual(passthrough)
    } finally {
      harness.admin.getProjectSkillProposalFiles = original
    }
  })

  it('a real AdminError keeps its pskill code and its readable message through the service', async () => {
    seedSkill(harness, { id: SKILL_ID_DIRECT, slug: 'admin-error', createdByAccountId: ACCOUNT_A, canDirectEdit: true })
    await pskillGetLocalState(deps(), ctx(), scopeOf())
    writeFileSync(join(skillDir('admin-error'), 'SKILL.md'), makeSkillMd('admin-error', 'Edited', 'v2 EDIT'), 'utf-8')

    const originalPublish = harness.admin.publishProjectSkillVersion
    harness.admin.publishProjectSkillVersion = async () => {
      throw new AdminError(
        'The project skill has a newer version; discard local changes and start from the latest version',
        'pskill_revision_conflict',
        { status: 409 },
      )
    }
    try {
      await expect(
        pskillSubmitLocalCopy(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_DIRECT }),
      ).rejects.toMatchObject({
        code: 'pskill_revision_conflict',
        message: 'The project skill has a newer version; discard local changes and start from the latest version',
      })
    } finally {
      harness.admin.publishProjectSkillVersion = originalPublish
    }
    expect(harness.state.publishPayloads).toHaveLength(0)
  })

  it('a failed local record write does not mask a successful server publish', async () => {
    seedSkill(harness, { id: SKILL_ID_DIRECT, slug: 'record-fail', createdByAccountId: ACCOUNT_A, canDirectEdit: true })
    await pskillGetLocalState(deps(), ctx(), scopeOf())

    // Make state persistence fail deterministically after evaluation has
    // already read a healthy record.
    const warnings: unknown[][] = []
    const depsWithWarnings = () => ({
      sessionManager: {
        getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }],
      },
      platform: { logger: { info() {}, warn(...args: unknown[]) { warnings.push(args) }, error() {}, debug() {} } },
    } as unknown as HandlerDeps<ISessionManager>)

    let submit: Awaited<ReturnType<typeof pskillSubmitLocalCopy>> | null = null
    try {
      setProjectionStateWriterForTests(async () => {
        throw new Error('EACCES: simulated state write failure')
      })
      writeFileSync(join(skillDir('record-fail'), 'SKILL.md'), makeSkillMd('record-fail', 'Edited', 'PUBLISH ME'), 'utf-8')
      submit = await pskillSubmitLocalCopy(depsWithWarnings(), ctx(), { ...scopeOf(), skillId: SKILL_ID_DIRECT })
    } finally {
      setProjectionStateWriterForTests(null)
    }

    // The server accepted the publish and the caller sees success.
    expect(submit?.mode).toBe('published')
    expect(harness.state.publishPayloads).toEqual([
      { skillId: SKILL_ID_DIRECT, baseVersion: 1, note: undefined },
    ])
    expect(harness.state.skills.find(s => s.id === SKILL_ID_DIRECT)?.version).toBe(2)
    // The record failure was logged, not raised.
    expect(warnings.length).toBeGreaterThan(0)

    // The local record could not follow the publish; a discard re-download
    // converges the copy onto the new server version.
    const discarded = await pskillDiscardLocalChanges(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_DIRECT })
    expect(discarded.dirty).toBe(false)
    expect(discarded.baseVersion).toBe(2)
    expect(readFileSync(join(skillDir('record-fail'), 'SKILL.md'), 'utf-8')).toContain('PUBLISH ME')
  })

  it('A: post-swap incremental state write failure preserves the new record and does not flag server content as local edit', async () => {
    seedSkill(harness, { id: SKILL_ID_DIRECT, slug: 'swap-persist-fail', createdByAccountId: ACCOUNT_A, canDirectEdit: true, body: 'v1 body' })
    await pskillGetLocalState(deps(), ctx(), scopeOf())

    // Server advances to v2.
    harness.replaceVersion(SKILL_ID_DIRECT, {
      'SKILL.md': makeSkillMd('swap-persist-fail', 'Description for swap-persist-fail', 'v2 body'),
    })

    // Fail ONLY the first write (persistIncrementalProgress right after swap);
    // allow the final write at the end of sync to succeed.
    let writeCalls = 0
    const statePath = join(projectSessionStoreRoot(workspaceRoot, PROJECT_ID), '.project-skills-projection.json')
    try {
      setProjectionStateWriterForTests(async (_ws, _pid, nextState) => {
        writeCalls += 1
        if (writeCalls === 1) {
          throw new Error('EIO: simulated incremental persist failure')
        }
        writeFileSync(statePath, JSON.stringify(nextState, null, 2), 'utf-8')
      })
      const list = await harness.admin.listProjectSkills(PROJECT_ID)
      if ('notModified' in list) throw new Error('unexpected 304')
      const syncResult = await syncProjectSkillsProjection({
        workspaceRootPath: workspaceRoot,
        projectId: PROJECT_ID,
        listResponse: list,
        accountId: ACCOUNT_A,
        admin: harness.admin,
      })
      // The swap succeeded, so the skill is NOT reported as failed — only the
      // incremental state write is pending (a discard must not misread this
      // as a failed download); the revision stays unclaimed for the next sync.
      expect(syncResult.failed.some(f => f.skillId === SKILL_ID_DIRECT)).toBe(false)
      expect(syncResult.revision).toBeNull()
    } finally {
      setProjectionStateWriterForTests(null)
    }

    // State file has the NEW v2 record, disk has v2 body.
    const persisted = readStateFile()
    expect(persisted.skills['swap-persist-fail'].version).toBe(2)
    expect(persisted.skills['swap-persist-fail'].local).toBeUndefined()
    expect(readFileSync(join(skillDir('swap-persist-fail'), 'SKILL.md'), 'utf-8')).toContain('v2 body')

    // Next sync does NOT mark the copy as locally modified.
    const { skills: states } = await pskillGetLocalState(deps(), ctx(), scopeOf())
    const st = states.find(s => s.skillId === SKILL_ID_DIRECT)!
    expect(st.dirty).toBe(false)
    expect(st.baseVersion).toBe(2)
    expect(st.serverHasNewerVersion).toBe(false)
    expect(st.localError).toBeNull()
  })

  it('B: unrecorded local copy with local edits is protected on sync (not overwritten) and unrecorded clean copy adopts record', async () => {
    seedSkill(harness, { id: SKILL_ID_DIRECT, slug: 'unrec-edited', createdByAccountId: ACCOUNT_A, canDirectEdit: true, body: 'server v1' })
    seedSkill(harness, { id: SKILL_ID_MEMBER, slug: 'unrec-clean', createdByAccountId: ACCOUNT_B, canDirectEdit: false, body: 'clean v1' })
    await pskillGetLocalState(deps(), ctx(), scopeOf())

    // Edit one copy locally, leave the other identical to server, then delete the state file.
    writeFileSync(join(skillDir('unrec-edited'), 'SKILL.md'), makeSkillMd('unrec-edited', 'Edited', 'MY PRECIOUS EDITS'), 'utf-8')
    const statePath = join(projectSessionStoreRoot(workspaceRoot, PROJECT_ID), '.project-skills-projection.json')
    rmSync(statePath, { force: true })

    // Sync + evaluate via pskillGetLocalState:
    // - edited copy is NOT overwritten and reports localError
    // - clean copy adopts a fresh record and is clean
    const { skills: states } = await pskillGetLocalState(deps(), ctx(), scopeOf())
    expect(readFileSync(join(skillDir('unrec-edited'), 'SKILL.md'), 'utf-8')).toContain('MY PRECIOUS EDITS')
    const editedState = states.find(s => s.skillId === SKILL_ID_DIRECT)!
    expect(editedState.localError).toBeTruthy()
    expect(editedState.dirty).toBe(true)

    const cleanState = states.find(s => s.skillId === SKILL_ID_MEMBER)!
    expect(cleanState.localError).toBeNull()
    expect(cleanState.dirty).toBe(false)
    expect(cleanState.baseVersion).toBe(1)

    // User can recover the unrecorded edited copy via discard.
    const discarded = await pskillDiscardLocalChanges(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_DIRECT })
    expect(discarded.localError).toBeNull()
    expect(discarded.dirty).toBe(false)
    expect(readFileSync(join(skillDir('unrec-edited'), 'SKILL.md'), 'utf-8')).toContain('server v1')
  })

  it('C: discard succeeds for current skill even when another skill fails to export during the same sync', async () => {
    seedSkill(harness, { id: SKILL_ID_DIRECT, slug: 'discard-ok', createdByAccountId: ACCOUNT_A, canDirectEdit: true, body: 'v1 ok' })
    seedSkill(harness, { id: SKILL_ID_MEMBER, slug: 'other-broken', createdByAccountId: ACCOUNT_B, canDirectEdit: false, body: 'v1 other' })
    await pskillGetLocalState(deps(), ctx(), scopeOf())

    writeFileSync(join(skillDir('discard-ok'), 'SKILL.md'), makeSkillMd('discard-ok', 'Edited', 'LOCAL EDIT'), 'utf-8')
    harness.replaceVersion(SKILL_ID_MEMBER, {
      'SKILL.md': makeSkillMd('other-broken', 'Description for other-broken', 'v2 other'),
    })

    // Make ONLY the other skill's export fail.
    const origExport = harness.admin.exportProjectSkill.bind(harness.admin)
    harness.admin.exportProjectSkill = async (pid, sid) => {
      if (sid === SKILL_ID_MEMBER) {
        throw new Error('simulated failure on other skill')
      }
      return origExport(pid, sid)
    }

    const discarded = await pskillDiscardLocalChanges(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_DIRECT })
    expect(discarded.dirty).toBe(false)
    expect(discarded.localError).toBeNull()
    expect(readFileSync(join(skillDir('discard-ok'), 'SKILL.md'), 'utf-8')).toContain('v1 ok')
  })

  it('D1 & D3: missing targetDir re-downloads when server advances, and stale temp dirs are cleaned up at sync start', async () => {
    seedSkill(harness, { id: SKILL_ID_DIRECT, slug: 'deleted-dir', createdByAccountId: ACCOUNT_A, canDirectEdit: true, body: 'v1 body' })
    await pskillGetLocalState(deps(), ctx(), scopeOf())

    // Remove the entire skill directory on disk and advance the server.
    rmSync(skillDir('deleted-dir'), { recursive: true, force: true })
    harness.replaceVersion(SKILL_ID_DIRECT, {
      'SKILL.md': makeSkillMd('deleted-dir', 'Description for deleted-dir', 'v2 restored'),
    })

    // Plant leftover crash temp directories in storeRoot.
    const storeRoot = projectSessionStoreRoot(workspaceRoot, PROJECT_ID)
    const staleStage = join(storeRoot, '.project-skills-stage-stale-test')
    const staleOld = join(storeRoot, '.project-skills-old-stale-test')
    mkdirSync(staleStage, { recursive: true })
    mkdirSync(staleOld, { recursive: true })

    const { skills: states } = await pskillGetLocalState(deps(), ctx(), scopeOf())
    const st = states.find(s => s.skillId === SKILL_ID_DIRECT)!
    expect(st.dirty).toBe(false)
    expect(st.baseVersion).toBe(2)
    expect(st.serverHasNewerVersion).toBe(false)
    expect(readFileSync(join(skillDir('deleted-dir'), 'SKILL.md'), 'utf-8')).toContain('v2 restored')

    // Leftover temp dirs were cleaned up.
    expect(existsSync(staleStage)).toBe(false)
    expect(existsSync(staleOld)).toBe(false)
  })

  it('E: reconciliation cache is invalidated before sync in pskillList and pskillGetLocalState', async () => {
    seedSkill(harness, { id: SKILL_ID_MEMBER, slug: 'cache-test', createdByAccountId: ACCOUNT_B, canDirectEdit: false, body: 'v1' })
    await pskillGetLocalState(deps(), ctx(), scopeOf())

    writeFileSync(join(skillDir('cache-test'), 'SKILL.md'), makeSkillMd('cache-test', 'Edited', 'v2 proposal'), 'utf-8')
    await pskillSubmitLocalCopy(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID_MEMBER, note: 'please review' })

    // Track listProjectSkillProposals calls to verify cache invalidation.
    let listProposalsCalls = 0
    const origListProposals = harness.admin.listProjectSkillProposals.bind(harness.admin)
    harness.admin.listProjectSkillProposals = async (pid) => {
      listProposalsCalls += 1
      return origListProposals(pid)
    }

    // First sync populates the reconciliation cache with status='pending'.
    await pskillList(deps(), ctx(), scopeOf())
    expect(listProposalsCalls).toBe(1)

    // Another pskillGetLocalState invalidates the cache and re-fetches proposals.
    await pskillGetLocalState(deps(), ctx(), scopeOf())
    expect(listProposalsCalls).toBe(2)
  })
})
