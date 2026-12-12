import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import type {
  ListProjectSkillsResponse,
  ProjectSkill,
  ProjectSkillEnablement,
  ProjectSkillMutationResponse,
  PublishProjectSkillVersionInput,
} from '@polo-ai/shared/admin/project-skills-contract'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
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
  PSKILL_PRODUCT_SPACE_CONTEXT_REQUIRED,
  resetProjectSkillsActiveProductSpaceReaderForTests,
  resetProjectSkillsSpaceSkillsLoaderForTests,
  setProjectSkillsActiveProductSpaceReaderForTests,
  setProjectSkillsExportFallbackDirForTests,
  setProjectSkillsPersonalRootForTests,
  setProjectSkillsSpaceSkillsLoaderForTests,
  pskillDecideProposal,
  pskillGetLocalState,
  pskillGetProposalFiles,
  pskillListProposals,
  pskillSubmitLocalCopy,
} from '../service'
import {
  resetProjectSkillsAdminForTests,
  setProjectSkillsAdminForTests,
  type ProjectSkillsAdmin,
} from '../admin-client'
import { projectSkillsProjectionRoot } from '../projection'
import { PROJECT_SKILLS_HANDLED_CHANNELS, registerProjectSkillsHandlers } from '../../handlers/rpc/project-skills'

/**
 * POO-269 D7 — the project-skills gate's PERSONAL branch, plus the FIRST B1
 * arrival proof (Plan Proof, U3 row): in a committed personal space, with a
 * personal project skill row that carries `canDirectEdit: true` (the A2
 * backend guarantee), `pskill:submitLocalCopy` reaches the adapter's PUBLISH
 * method and answers `mode: 'published'` — the direct-editor immediate-publish
 * path a personal project depends on, since it has no review flow.
 *
 * Also pinned here: the three proposal channels keep their LOCAL
 * `pskill_unavailable_in_personal` refusal without touching the adapter, the
 * enterprise branch still publishes through the same path, and a missing
 * committed space fails closed.
 */

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111'
const SPACE_ID = 'space-enterprise-1'
const PERSONAL_SPACE_ID = 'space-personal-1'
const PROJECT_ID = 'prj_11111111-1111-4111-8111-111111111111'
const WORKSPACE_ID = 'ws-pskill-personal-1'
const SKILL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const NOW = '2026-12-04T00:00:00.000Z'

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
  name: '我的空间',
  accessMode: 'active',
  payer: { kind: 'account' },
} as unknown as TrustedProductSpaceSummary

function sha256Hex(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex')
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
 * Minimal in-memory polo-admin double for the personal flows: one
 * direct-editable skill row (the A2 personal-project guarantee), a faithful
 * publish that bumps the version, and loud failures for every proposal
 * method so a stray call cannot hide.
 */
function createMockAdmin(options: { directEdit?: boolean } = {}) {
  const canDirectEdit = options.directEdit ?? true
  // Mutable: a publish replaces the served archive with the published content
  // (the real backend always serves the CURRENT version's archive).
  let currentFilesMap: Record<string, string> = { 'SKILL.md': makeSkillMd('my-skill', 'My personal skill', 'v1 body of my-skill') }
  let version = 1
  const state = {
    publishPayloads: [] as Array<{ skillId: string; baseVersion: number; note?: string }>,
    /** Counted ONLY for the decision/submit half of the proposal surface —
     * the three channels the personal space must never reach. */
    proposalDecisionsTouched: 0,
    /** Sync's background proposal reconciliation reads; tracked separately. */
    proposalListReads: 0,
    /** Entries into listProjectSkills — proof a channel's gate opened. */
    listReads: 0,
  }
  const skill: ProjectSkill = {
    id: SKILL_ID,
    projectId: PROJECT_ID,
    slug: 'my-skill',
    name: 'my-skill',
    description: 'My personal skill',
    icon: null,
    source: 'import',
    files: manifestOf(currentFilesMap),
    checksum: checksumOf(currentFilesMap),
    createdByAccountId: ACCOUNT_ID,
    createdAt: NOW,
    updatedAt: NOW,
    version: 1,
    versionCount: 1,
    // THE A2 personal-project guarantee: personal rows are always directly
    // editable — the immediate-publish path is the only edit path there.
    // The `{ directEdit: false }` variant stands for a broken backend row.
    canDirectEdit,
    pendingProposalCount: 0,
  }

  const admin: ProjectSkillsAdmin = {
    async listProjectSkills(): Promise<ListProjectSkillsResponse> {
      state.listReads += 1
      return {
        contractVersion: 2,
        projectId: PROJECT_ID,
        pendingReviewCount: 0,
        revision: sha256Hex(`v${version}`),
        skills: [{
          ...skill,
          version,
          versionCount: version,
          files: manifestOf(currentFilesMap),
          checksum: checksumOf(currentFilesMap),
        }],
        enablements: [] as ProjectSkillEnablement[],
      }
    },
    async publishProjectSkillVersion(_projectId: string, skillId: string, input: PublishProjectSkillVersionInput): Promise<ProjectSkillMutationResponse> {
      state.publishPayloads.push({ skillId, baseVersion: input.baseVersion, note: input.note })
      if (input.baseVersion !== version) {
        throw Object.assign(new Error('revision conflict'), { errorCode: 'pskill_revision_conflict' })
      }
      const publishedFiles: Record<string, string> = {}
      for (const file of input.files) {
        publishedFiles[file.path] = file.encoding === 'base64'
          ? Buffer.from(file.content, 'base64').toString('utf-8')
          : file.content
      }
      currentFilesMap = publishedFiles
      version += 1
      return {
        contractVersion: 2,
        revision: sha256Hex(`v${version}`),
        skill: {
          ...skill,
          version,
          versionCount: version,
          files: manifestOf(publishedFiles),
          checksum: checksumOf(publishedFiles),
        },
      }
    },
    async submitProjectSkillProposal() {
      state.proposalDecisionsTouched += 1
      throw new Error('unexpected submitProjectSkillProposal')
    },
    async listProjectSkillProposals() {
      // Benign responder: the projection sync's reconciliation reads this.
      state.proposalListReads += 1
      return { contractVersion: 2 as const, projectId: PROJECT_ID, reviewable: [], mine: [] }
    },
    async getProjectSkillProposalFiles() {
      state.proposalDecisionsTouched += 1
      throw new Error('unexpected getProjectSkillProposalFiles')
    },
    async decideProjectSkillProposal() {
      state.proposalDecisionsTouched += 1
      throw new Error('unexpected decideProjectSkillProposal')
    },
    async exportProjectSkill() {
      return { bytes: zipSync({ 'my-skill/SKILL.md': new TextEncoder().encode(currentFilesMap['SKILL.md']!) }), checksum: null, etag: null }
    },
    async exportAllProjectSkills() {
      return { bytes: new Uint8Array(), revision: null, etag: null }
    },
    // Surfaces these flows never exercise — loud stubs, mirroring the
    // draft-event harness's "unexpected" style.
    async createProjectSkill() { throw new Error('unexpected createProjectSkill') },
    async updateProjectSkill() { throw new Error('unexpected updateProjectSkill') },
    async deleteProjectSkill() { throw new Error('unexpected deleteProjectSkill') },
    async setProjectSkillEnablement() { throw new Error('unexpected setProjectSkillEnablement') },
    async listProjectSkillVersions() { throw new Error('unexpected listProjectSkillVersions') },
    async rollbackProjectSkillVersion() { throw new Error('unexpected rollbackProjectSkillVersion') },
  }
  return { state, admin }
}

type Harness = ReturnType<typeof createMockAdmin>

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

describe('POO-269 D7: project-skills personal branch and the B1 arrival proof', () => {
  let workspaceRoot: string
  let exportDir: string
  let personalRoot: string
  let importSourceDir: string
  let harness: Harness

  const skillDir = () => join(projectSkillsProjectionRoot(workspaceRoot, PROJECT_ID), 'my-skill')
  const scopeOf = () => ({ workspaceId: WORKSPACE_ID, productSpaceId: PERSONAL_SPACE_ID, projectId: PROJECT_ID })
  const deps = (): HandlerDeps<ISessionManager> => ({
    sessionManager: {
      getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }],
    },
    platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  } as unknown as HandlerDeps<ISessionManager>)
  const ctx = (): RequestContext => ({ clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null })

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-personal-'))
    exportDir = mkdtempSync(join(tmpdir(), 'polo-pskill-personal-export-'))
    personalRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-personal-root-'))
    importSourceDir = mkdtempSync(join(tmpdir(), 'polo-pskill-personal-import-'))
    harness = createMockAdmin()
    setProjectSkillsAdminForTests(harness.admin)
    setRuntimeActiveProductSpace(PERSONAL_SPACE_ID, 'personal')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setProjectSkillsActiveProductSpaceReaderForTests((acc, sp) =>
      acc === ACCOUNT_ID && sp === PERSONAL_SPACE_ID ? PERSONAL_SPACE : null,
    )
    setProjectSkillsSpaceSkillsLoaderForTests(async () => [])
    setProjectSkillsExportFallbackDirForTests(exportDir)
    // The table test touches the personal-skills channels: pin an EMPTY root so
    // the real ~/.agents/skills is never scanned.
    setProjectSkillsPersonalRootForTests(personalRoot)
  })

  afterEach(() => {
    resetProjectSkillsActiveProductSpaceReaderForTests()
    resetProjectSkillsAdminForTests()
    resetProjectSkillsSpaceSkillsLoaderForTests()
    setProjectSkillsExportFallbackDirForTests(null)
    setProjectSkillsPersonalRootForTests(null)
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    setTrustedProductSpaceAccountProvider(async () => null)
    rmSync(workspaceRoot, { recursive: true, force: true })
    rmSync(exportDir, { recursive: true, force: true })
    rmSync(personalRoot, { recursive: true, force: true })
    rmSync(importSourceDir, { recursive: true, force: true })
  })

  it('B1 arrival proof: submitLocalCopy from the personal space reaches the adapter PUBLISH method and answers mode=published', async () => {
    // Initial sync materializes the working copy from the personal project row.
    const initialState = await pskillGetLocalState(deps(), ctx(), scopeOf())
    expect(initialState.skills).toHaveLength(1)
    expect(readFileSync(join(skillDir(), 'SKILL.md'), 'utf-8')).toContain('v1 body of my-skill')

    // The owner edits the local working copy.
    writeFileSync(join(skillDir(), 'SKILL.md'), makeSkillMd('my-skill', 'Edited locally', 'PERSONAL EDIT'), 'utf-8')

    const submit = await pskillSubmitLocalCopy(deps(), ctx(), {
      ...scopeOf(),
      skillId: SKILL_ID,
      note: 'Immediate publish in a personal project',
    })
    // THE ARRIVAL: the adapter's publish method was reached with the local
    // copy as a version publish — not a proposal — and the result is a
    // published mutation.
    expect(harness.state.publishPayloads).toEqual([{
      skillId: SKILL_ID,
      baseVersion: 1,
      note: 'Immediate publish in a personal project',
    }])
    // The publish path never routed through the proposal surface — neither
    // its decision/submit half nor the reconciliation read.
    expect(harness.state.proposalDecisionsTouched).toBe(0)
    expect(harness.state.proposalListReads).toBe(0)
    expect(submit.mode).toBe('published')
    if (submit.mode === 'published') {
      expect(submit.response.skill.version).toBe(2)
    }

    // The copy re-bases on the published version and is clean again.
    const after = await pskillGetLocalState(deps(), ctx(), scopeOf())
    const entry = after.skills.find(candidate => candidate.skillId === SKILL_ID)
    expect(entry?.dirty).toBe(false)
    expect(entry?.baseVersion).toBe(2)
    expect(readFileSync(join(skillDir(), 'SKILL.md'), 'utf-8')).toContain('PERSONAL EDIT')
  })

  it('review fix: a canDirectEdit=false row in the personal space is refused LOCALLY in the proposal path — no backend submit, no local.pending', async () => {
    // A backend defect row (A2 guarantee broken): without the guard this
    // would fall into the proposal branch and leave a pending record.
    harness = createMockAdmin({ directEdit: false })
    setProjectSkillsAdminForTests(harness.admin)

    await pskillGetLocalState(deps(), ctx(), scopeOf())
    writeFileSync(join(skillDir(), 'SKILL.md'), makeSkillMd('my-skill', 'Edited locally', 'STRANDED EDIT'), 'utf-8')

    await expect(pskillSubmitLocalCopy(deps(), ctx(), {
      ...scopeOf(),
      skillId: SKILL_ID,
      note: 'Would become a proposal without the guard',
    })).rejects.toMatchObject({ code: 'pskill_unavailable_in_personal' })

    // Fail-closed: the adapter's submit half was never entered, and the local
    // working copy carries no pending-proposal record.
    expect(harness.state.proposalDecisionsTouched).toBe(0)
    const state = await pskillGetLocalState(deps(), ctx(), scopeOf())
    const entry = state.skills.find(candidate => candidate.skillId === SKILL_ID)
    expect(entry?.pending).toBeNull()
  })

  it('keeps the three proposal channels locally refused in the personal space — without touching the adapter', async () => {
    const { server, handlers } = createMockRpcServer()
    registerProjectSkillsHandlers(server, deps())

    const ctxValue = ctx()
    const scope = scopeOf()
    const proposalId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

    await expect(handlers.get(RPC_CHANNELS.projectSkills.LIST_PROPOSALS)!(ctxValue, scope))
      .rejects.toMatchObject({ code: 'pskill_unavailable_in_personal' })
    await expect(handlers.get(RPC_CHANNELS.projectSkills.GET_PROPOSAL_FILES)!(ctxValue, { ...scope, proposalId }))
      .rejects.toMatchObject({ code: 'pskill_unavailable_in_personal' })
    await expect(handlers.get(RPC_CHANNELS.projectSkills.DECIDE_PROPOSAL)!(ctxValue, { ...scope, proposalId, decision: 'adopt' }))
      .rejects.toMatchObject({ code: 'pskill_unavailable_in_personal' })

    // The same refusal at the service layer, per function.
    await expect(pskillListProposals(deps(), ctxValue, scope))
      .rejects.toMatchObject({ code: 'pskill_unavailable_in_personal' })
    await expect(pskillGetProposalFiles(deps(), ctxValue, { ...scope, proposalId }))
      .rejects.toMatchObject({ code: 'pskill_unavailable_in_personal' })
    await expect(pskillDecideProposal(deps(), ctxValue, { ...scope, proposalId, decision: 'adopt' }))
      .rejects.toMatchObject({ code: 'pskill_unavailable_in_personal' })

    // None of the refusals reached the adapter's decision/submit half.
    expect(harness.state.proposalDecisionsTouched).toBe(0)
    // No sync ran, so not even the background proposal reconciliation fired.
    expect(harness.state.proposalListReads).toBe(0)
  })

  it('review coverage: all 22 request channels run the OPEN gate in the personal space — 19 pass, only the 3 proposal channels refuse', async () => {
    // Materialize the projection once so the source/files channels see content.
    await pskillGetLocalState(deps(), ctx(), scopeOf())
    writeFileSync(join(importSourceDir, 'SKILL.md'), makeSkillMd('imported', 'Imported skill', 'IMPORT BODY'), 'utf-8')

    const skillMd = makeSkillMd('imported-skill', 'Imported skill', 'BODY')
    const proposalId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    // One minimal VALID payload per request channel; the channel list itself
    // comes from RPC_CHANNELS (channels.ts), never hand-copied. (22 request
    // channels = 23 manifest entries minus the push-only DRAFT_PROPOSED.)
    const payloads: Record<string, Record<string, unknown>> = {
      [RPC_CHANNELS.projectSkills.LIST]: {},
      // POO-306 D2 composer directory — input IS the scope, no extra fields.
      [RPC_CHANNELS.projectSkills.LIST_CALLABLE]: {},
      [RPC_CHANNELS.projectSkills.GET_SOURCE]: { slug: 'my-skill' },
      [RPC_CHANNELS.projectSkills.GET_FILES]: { slug: 'my-skill' },
      [RPC_CHANNELS.projectSkills.CREATE]: {
        input: {
          slug: 'imported-skill',
          source: 'import',
          files: [{ path: 'SKILL.md', content: skillMd }],
        },
      },
      [RPC_CHANNELS.projectSkills.UPDATE]: { skillId: SKILL_ID, input: { name: 'Renamed' } },
      [RPC_CHANNELS.projectSkills.DELETE]: { skillId: SKILL_ID },
      [RPC_CHANNELS.projectSkills.SET_ENABLEMENT]: { input: { skillRefKind: 'project', skillRefId: SKILL_ID, enabled: false } },
      [RPC_CHANNELS.projectSkills.EXPORT]: { skillId: SKILL_ID },
      [RPC_CHANNELS.projectSkills.EXPORT_ALL]: {},
      [RPC_CHANNELS.projectSkills.IMPORT_FROM_LOCAL]: { sourcePath: importSourceDir },
      [RPC_CHANNELS.projectSkills.LIST_PERSONAL_SKILLS]: {},
      [RPC_CHANNELS.projectSkills.IMPORT_FROM_PERSONAL_SKILLS]: { personalSlug: 'nope' },
      [RPC_CHANNELS.projectSkills.GET_LOCAL_STATE]: {},
      [RPC_CHANNELS.projectSkills.SUBMIT_LOCAL_COPY]: { skillId: SKILL_ID },
      [RPC_CHANNELS.projectSkills.DISCARD_LOCAL_CHANGES]: { skillId: SKILL_ID },
      [RPC_CHANNELS.projectSkills.LIST_VERSIONS]: { skillId: SKILL_ID },
      [RPC_CHANNELS.projectSkills.ROLLBACK_VERSION]: { skillId: SKILL_ID, version: 1 },
      [RPC_CHANNELS.projectSkills.LIST_PROPOSALS]: {},
      [RPC_CHANNELS.projectSkills.GET_PROPOSAL_FILES]: { proposalId },
      [RPC_CHANNELS.projectSkills.DECIDE_PROPOSAL]: { proposalId, decision: 'adopt' },
      [RPC_CHANNELS.projectSkills.COPY_SPACE_SKILL]: { spaceSkillSlug: 'space-reviewer', targetSlug: 'copied-skill' },
    }

    const requestChannels = Object.values(RPC_CHANNELS.projectSkills)
      .filter(channel => channel !== RPC_CHANNELS.projectSkills.DRAFT_PROPOSED)
    // POO-306 D2 added pskill:listCallable (22 request channels).
    expect(requestChannels).toHaveLength(22)
    for (const channel of requestChannels) {
      expect(`missing payload for ${channel}: ${payloads[channel] === undefined}`).toBe(`missing payload for ${channel}: false`)
    }

    const { server, handlers } = createMockRpcServer()
    registerProjectSkillsHandlers(server, deps())
    const ctxValue = ctx()

    const outcomes = new Map<string, string | null>()
    for (const channel of requestChannels) {
      try {
        await handlers.get(channel)!(ctxValue, { ...scopeOf(), ...payloads[channel]! })
        outcomes.set(channel, null)
      } catch (error) {
        outcomes.set(channel, (error as { code?: string }).code ?? 'unknown')
      }
    }

    const refusal = 'pskill_unavailable_in_personal'
    // Typed as string[] so `includes` accepts any channel from the manifest.
    const proposalChannels: string[] = [
      RPC_CHANNELS.projectSkills.LIST_PROPOSALS,
      RPC_CHANNELS.projectSkills.GET_PROPOSAL_FILES,
      RPC_CHANNELS.projectSkills.DECIDE_PROPOSAL,
    ]
    const passing = requestChannels.filter(channel => !proposalChannels.includes(channel))
    // The 19 non-proposal channels: the personal refusal never appears, and no
    // payload broke at parse time (a validation_error would mask a broken row).
    for (const channel of passing) {
      expect(outcomes.get(channel)!).not.toBe(refusal)
      expect(outcomes.get(channel)!).not.toBe('pskill_validation_error')
      expect(outcomes.get(channel)!).not.toBe('PRODUCT_SPACE_CONTEXT_REQUIRED')
    }
    // The three proposal channels: the SAME local refusal, nothing else.
    for (const channel of proposalChannels) {
      expect(outcomes.get(channel)!).toBe(refusal)
    }
    // The opened gate demonstrably lets channels THROUGH to the adapter.
    expect(harness.state.listReads).toBeGreaterThan(0)
    // ...while the proposal surface of the adapter stays untouched.
    expect(harness.state.proposalDecisionsTouched).toBe(0)
    expect(harness.state.proposalListReads).toBe(0)
  })

  it('registers the same 22 channels in the personal space — the manifest is space-neutral', () => {
    const { server, handlers } = createMockRpcServer()
    registerProjectSkillsHandlers(server, deps())
    for (const channel of PROJECT_SKILLS_HANDLED_CHANNELS) {
      expect(handlers.has(channel)).toBe(true)
    }
  })
})

describe('POO-269 D7: the enterprise branch publishes through the same path (unchanged)', () => {
  let workspaceRoot: string
  let harness: Harness

  const skillDir = () => join(projectSkillsProjectionRoot(workspaceRoot, PROJECT_ID), 'my-skill')
  const scopeOf = () => ({ workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID })
  const deps = (): HandlerDeps<ISessionManager> => ({
    sessionManager: {
      getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }],
    },
    platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  } as unknown as HandlerDeps<ISessionManager>)
  const ctx = (): RequestContext => ({ clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null })

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-personal-ent-'))
    harness = createMockAdmin()
    setProjectSkillsAdminForTests(harness.admin)
    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setProjectSkillsActiveProductSpaceReaderForTests((acc, sp) =>
      acc === ACCOUNT_ID && sp === SPACE_ID ? ENTERPRISE_SPACE : null,
    )
    setProjectSkillsSpaceSkillsLoaderForTests(async () => [])
  })

  afterEach(() => {
    resetProjectSkillsActiveProductSpaceReaderForTests()
    resetProjectSkillsAdminForTests()
    resetProjectSkillsSpaceSkillsLoaderForTests()
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    setTrustedProductSpaceAccountProvider(async () => null)
    rmSync(workspaceRoot, { recursive: true, force: true })
  })

  it('a direct-editable skill still publishes via submitLocalCopy in the enterprise space', async () => {
    await pskillGetLocalState(deps(), ctx(), scopeOf())
    writeFileSync(join(skillDir(), 'SKILL.md'), makeSkillMd('my-skill', 'Edited locally', 'ENTERPRISE EDIT'), 'utf-8')

    const submit = await pskillSubmitLocalCopy(deps(), ctx(), { ...scopeOf(), skillId: SKILL_ID })
    expect(harness.state.publishPayloads).toEqual([{ skillId: SKILL_ID, baseVersion: 1, note: undefined }])
    expect(submit.mode).toBe('published')
  })
})

describe('POO-269 D7: no committed space fails closed in the personal shape', () => {
  afterEach(() => {
    resetProjectSkillsActiveProductSpaceReaderForTests()
    resetProjectSkillsAdminForTests()
    setRuntimeActiveProductSpace(null)
    setSyncTrustedProductSpaceAccountId(null)
    setTrustedProductSpaceAccountProvider(async () => null)
  })

  it('rejects with PRODUCT_SPACE_CONTEXT_REQUIRED when the fence is gone', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-personal-nofence-'))
    try {
      setProjectSkillsAdminForTests(createMockAdmin().admin)
      setRuntimeActiveProductSpace(null)
      setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
      setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
      const deps = {
        sessionManager: {
          getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }],
        },
        platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
      } as unknown as HandlerDeps<ISessionManager>
      const ctx: RequestContext = { clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null }

      await expect(pskillGetLocalState(deps, ctx, {
        workspaceId: WORKSPACE_ID,
        productSpaceId: PERSONAL_SPACE_ID,
        projectId: PROJECT_ID,
      })).rejects.toMatchObject({ code: PSKILL_PRODUCT_SPACE_CONTEXT_REQUIRED })
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true })
    }
  })
})
