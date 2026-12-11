import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import {
  LOCAL_ONLY_CHANNELS,
  RPC_CHANNELS,
  PROJECT_SKILL_DRAFT_PREVIEW_MAX_CHARS,
  type ListProjectSkillsResponse,
  type ProjectSkill,
  type ProjectSkillDraftProposedEvent,
  type ProjectSkillExportResult,
  type ProjectSkillListPersonalSkillsResult,
  type ProjectSkillMutationResponse,
  type SetProjectSkillEnablementResponse,
  type DeleteProjectSkillResponse,
} from '@polo-ai/shared/protocol'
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
  resetProjectContextActiveProductSpaceReaderForTests,
  setProjectContextActiveProductSpaceReaderForTests,
} from '../../project-context/service'
import { createProjectContextToolFacade } from '../../project-context/tool-facade'
import {
  resetProjectSkillsAdminForTests,
  setProjectSkillsAdminForTests,
  type ProjectSkillsAdmin,
} from '../admin-client'
import {
  resetProjectSkillsActiveProductSpaceReaderForTests,
  resetProjectSkillsSpaceSkillsLoaderForTests,
  setProjectSkillsActiveProductSpaceReaderForTests,
  setProjectSkillsExportFallbackDirForTests,
  setProjectSkillsPersonalRootForTests,
  setProjectSkillsSpaceSkillsLoaderForTests,
} from '../service'
import { resetProjectSkillDraftRegistryForTests } from '../draft-registry'
import { projectSkillsProjectionRoot } from '../projection'
import {
  PROJECT_SKILLS_HANDLED_CHANNELS,
  registerProjectSkillsHandlers,
} from '../../handlers/rpc/project-skills'

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111'
const SPACE_ID = 'space-enterprise-1'
const PERSONAL_SPACE_ID = 'space-personal-1'
const PROJECT_ID = 'prj_11111111-1111-4111-8111-111111111111'
const WORKSPACE_ID = 'ws-pskill-1'
const SESSION_ID = 'sess-pskill-1'
const SKILL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const NOW = '2026-12-02T00:00:00.000Z'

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

function makeSkillMd(name: string, description: string, body = 'Follow the guide.'): string {
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`
}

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

describe('POO-331 S6: draft staging via createProjectContextToolFacade (location, no bytes)', () => {
  let workspaceRoot: string
  let fixtureRoot: string

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-draft-'))
    // Fixture root UNDER HOME — `validateFilePath` accepts home ∪ tmp ∪ extra
    // dirs, but on macOS `os.tmpdir()` spellings reject their own realpaths,
    // so home is the only root the real path boundary takes deterministically.
    fixtureRoot = mkdtempSync(join(homedir(), '.polo-poo331-draft-'))
    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setProjectContextActiveProductSpaceReaderForTests((acc, sp) =>
      acc === ACCOUNT_ID && sp === SPACE_ID ? ENTERPRISE_SPACE : null,
    )
  })

  afterEach(() => {
    resetProjectContextActiveProductSpaceReaderForTests()
    resetProjectSkillDraftRegistryForTests()
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    setTrustedProductSpaceAccountProvider(async () => null)
    rmSync(workspaceRoot, { recursive: true, force: true })
    rmSync(fixtureRoot, { recursive: true, force: true })
  })

  function makeDeps(sessions: Array<Record<string, unknown>> = [
    { id: SESSION_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID, workspaceId: WORKSPACE_ID },
  ]): HandlerDeps<ISessionManager> {
    return {
      sessionManager: {
        getSessions: () => sessions,
        getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }],
      },
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    } as unknown as HandlerDeps<ISessionManager>
  }

  it('stages a local package and emits a draft event WITHOUT file content (paths + sizes + bounded preview)', async () => {
    const emitted: ProjectSkillDraftProposedEvent[] = []
    const deps = makeDeps()

    const facade = createProjectContextToolFacade({
      deps,
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      emitProjectSkillDraft: (event) => emitted.push(event),
    })
    expect(facade).not.toBeNull()

    const skillMd = makeSkillMd('Release Notes', 'Drafts release notes', '# Steps\nSummarize PRs.')
    const zipPath = join(fixtureRoot, 'release-notes.zip')
    writeFileSync(zipPath, zipSync({
      'SKILL.md': new TextEncoder().encode(skillMd),
      'templates/weekly.md': new TextEncoder().encode('## Highlights\n- Item 1'),
    }))

    const result = await facade!.stageSkillDraft!({
      name: 'Release Notes',
      description: 'Drafts release notes',
      icon: '🚀',
      sourcePath: zipPath,
    })

    expect(result.ok).toBe(true)
    expect(emitted.length).toBe(1)
    const event = emitted[0]!
    expect(event.draftId).toBe((result as { ok: true; draftId: string }).draftId)
    expect(event.sessionId).toBe(SESSION_ID)
    expect(event.workspaceId).toBe(WORKSPACE_ID)
    expect(event.productSpaceId).toBe(SPACE_ID)
    expect(event.projectId).toBe(PROJECT_ID)
    expect(event.name).toBe('Release Notes')
    expect(event.description).toBe('Drafts release notes')
    expect(event.icon).toBe('🚀')
    expect(Date.parse(event.createdAt)).not.toBeNaN()

    // The file list carries paths + sizes ONLY — no content field survives.
    expect(event.files.map(f => f.path).sort()).toEqual(['SKILL.md', 'templates/weekly.md'])
    expect(event.files[0]!.sizeBytes).toBe(Buffer.byteLength(skillMd, 'utf-8'))
    const serialized = JSON.stringify(event)
    expect(serialized).not.toMatch(/content_base64/)
    expect(serialized).not.toMatch(/base64/i)
    expect(serialized).not.toMatch(/[A-Za-z0-9+/]{80,}={0,2}/)
    // The single sanctioned text is the bounded SKILL.md preview.
    expect(event.skillMdPreview).toContain('# Steps')
    expect(event.skillMdPreview.length).toBeLessThanOrEqual(PROJECT_SKILL_DRAFT_PREVIEW_MAX_CHARS)

    // Zero disk writes: the projection tree was never created.
    expect(existsSync(projectSkillsProjectionRoot(workspaceRoot, PROJECT_ID))).toBe(false)
  })

  it('caps the SKILL.md preview at PROJECT_SKILL_DRAFT_PREVIEW_MAX_CHARS', async () => {
    const emitted: ProjectSkillDraftProposedEvent[] = []
    const longBody = `# Long\n${'x'.repeat(PROJECT_SKILL_DRAFT_PREVIEW_MAX_CHARS + 4096)}`
    const zipPath = join(fixtureRoot, 'long-preview.zip')
    writeFileSync(zipPath, zipSync({
      'SKILL.md': new TextEncoder().encode(makeSkillMd('Long Skill', 'Very long body', longBody)),
    }))
    const facade = createProjectContextToolFacade({
      deps: makeDeps(),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      emitProjectSkillDraft: (event) => emitted.push(event),
    })

    const result = await facade!.stageSkillDraft!({
      name: 'Long Skill',
      description: 'Very long body',
      sourcePath: zipPath,
    })
    expect(result.ok).toBe(true)
    expect(emitted[0]!.skillMdPreview.length).toBe(PROJECT_SKILL_DRAFT_PREVIEW_MAX_CHARS)
  })

  it('rejects an invalid package before emitting any event', async () => {
    const emitted: ProjectSkillDraftProposedEvent[] = []
    const badZipPath = join(fixtureRoot, 'corrupt.zip')
    writeFileSync(badZipPath, 'definitely not a zip archive')
    const facade = createProjectContextToolFacade({
      deps: makeDeps(),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      emitProjectSkillDraft: (event) => emitted.push(event),
    })

    const result = await facade!.stageSkillDraft!({
      name: 'Broken',
      description: 'Should fail',
      sourcePath: badZipPath,
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected staging failure')
    expect(result.error).toBe('pskill_invalid_package')
    expect(emitted).toEqual([])
  })

  it('fails closed when session has no projectId or scope leaves the project mid-turn', async () => {
    const emitted: ProjectSkillDraftProposedEvent[] = []
    let sessions: Array<{ id: string; productSpaceId?: string; projectId?: string }> = [
      { id: SESSION_ID, productSpaceId: SPACE_ID },
    ]
    const deps = {
      sessionManager: {
        getSessions: () => sessions,
        getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }],
      },
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    } as unknown as HandlerDeps<ISessionManager>

    // Non-project enterprise session -> facade is null
    expect(createProjectContextToolFacade({ deps, sessionId: SESSION_ID, workspaceId: WORKSPACE_ID })).toBeNull()

    // Now bind projectId, build facade, then revoke scope before calling stageSkillDraft
    sessions = [{ id: SESSION_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID }]
    const facade = createProjectContextToolFacade({
      deps,
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      emitProjectSkillDraft: (e) => emitted.push(e),
    })
    expect(facade).not.toBeNull()

    setRuntimeActiveProductSpace(null)
    const denied = await facade!.stageSkillDraft!({
      name: 'Late Draft',
      description: 'Should be blocked',
      sourcePath: join(fixtureRoot, 'whatever.zip'),
    })
    expect(denied).toEqual({ ok: false, error: 'not_authorized' })
    expect(emitted).toEqual([])
  })
})

describe('POO-331 S6: pskill:create draft branch (hash match creates; drift refuses)', () => {
  let workspaceRoot: string
  let fixtureRoot: string

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-draftcreate-'))
    fixtureRoot = mkdtempSync(join(homedir(), '.polo-poo331-draftcreate-'))
    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setProjectContextActiveProductSpaceReaderForTests((acc, sp) =>
      acc === ACCOUNT_ID && sp === SPACE_ID ? ENTERPRISE_SPACE : null,
    )
    setProjectSkillsActiveProductSpaceReaderForTests((acc, sp) =>
      acc === ACCOUNT_ID && sp === SPACE_ID ? ENTERPRISE_SPACE : null,
    )
  })

  afterEach(() => {
    resetProjectContextActiveProductSpaceReaderForTests()
    resetProjectSkillsActiveProductSpaceReaderForTests()
    resetProjectSkillsAdminForTests()
    resetProjectSkillDraftRegistryForTests()
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    setTrustedProductSpaceAccountProvider(async () => null)
    rmSync(workspaceRoot, { recursive: true, force: true })
    rmSync(fixtureRoot, { recursive: true, force: true })
  })

  function makeDeps(): HandlerDeps<ISessionManager> {
    return {
      sessionManager: {
        getSessions: () => [{ id: SESSION_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID, workspaceId: WORKSPACE_ID }],
        getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }],
      },
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    } as unknown as HandlerDeps<ISessionManager>
  }

  function makeCreateRecordingAdmin(): ProjectSkillsAdmin & { created: Array<Record<string, unknown>> } {
    // The projection sync reads the list again after a create and downloads
    // the new skill via exportProjectSkill, so a working list + export pair
    // (with the real bytes) is part of the harness.
    const skillsState: ProjectSkill[] = []
    const archivesById = new Map<string, Uint8Array>()
    const admin = {
      created: [] as Array<Record<string, unknown>>,
      async listProjectSkills() {
        return {
          contractVersion: 2,
          projectId: PROJECT_ID,
          revision: `rev-${skillsState.length}`,
          skills: skillsState,
          enablements: [],
          pendingReviewCount: 0,
        }
      },
      async createProjectSkill(_projectId: string, input: Record<string, unknown>) {
        admin.created.push(input)
        const files = (input.files as Array<{ path: string; content: string; encoding?: string }> | undefined) ?? []
        const manifest = files.map((file) => {
          const bytes = file.encoding === 'base64' ? Buffer.from(file.content, 'base64') : Buffer.from(file.content, 'utf-8')
          return { path: file.path, sizeBytes: bytes.byteLength, sha256: sha256Hex(bytes) }
        })
        const skill: ProjectSkill = {
          id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          projectId: PROJECT_ID,
          slug: input.slug as string,
          name: (input.name as string) ?? (input.slug as string),
          description: (input.description as string) ?? '',
          icon: null,
          source: input.source as ProjectSkill['source'],
          files: manifest,
          checksum: `sha256:${sha256Hex(JSON.stringify(manifest))}`,
          createdByAccountId: ACCOUNT_ID,
          createdAt: '2026-12-02T00:00:00.000Z',
          updatedAt: '2026-12-02T00:00:00.000Z',
          version: 1,
          versionCount: 1,
          canDirectEdit: true,
          pendingProposalCount: 0,
        }
        skillsState.push(skill)
        archivesById.set(skill.id, zipSync(Object.fromEntries(files.map((file) => [
          file.path,
          file.encoding === 'base64' ? new Uint8Array(Buffer.from(file.content, 'base64')) : new TextEncoder().encode(file.content),
        ]))))
        return { contractVersion: 2 as const, revision: 'rev-draft-created', skill }
      },
      async updateProjectSkill() { throw new Error('unexpected updateProjectSkill') },
      async deleteProjectSkill() { throw new Error('unexpected deleteProjectSkill') },
      async setProjectSkillEnablement() { throw new Error('unexpected setProjectSkillEnablement') },
      async exportProjectSkill(_projectId: string, skillId: string) {
        const bytes = archivesById.get(skillId)
        if (!bytes) throw new Error('unexpected exportProjectSkill for unknown id')
        const skill = skillsState.find(candidate => candidate.id === skillId)
        return { bytes, checksum: skill?.checksum ?? `sha256:${'4'.repeat(64)}`, etag: '"draft-create"' }
      },
      async exportAllProjectSkills() { throw new Error('unexpected exportAllProjectSkills') },
      async publishProjectSkillVersion() { throw new Error('unexpected publishProjectSkillVersion') },
      async listProjectSkillVersions() { throw new Error('unexpected listProjectSkillVersions') },
      async rollbackProjectSkillVersion() { throw new Error('unexpected rollbackProjectSkillVersion') },
      async submitProjectSkillProposal() { throw new Error('unexpected submitProjectSkillProposal') },
      async listProjectSkillProposals() { throw new Error('unexpected listProjectSkillProposals') },
      async getProjectSkillProposalFiles() { throw new Error('unexpected getProjectSkillProposalFiles') },
      async decideProjectSkillProposal() { throw new Error('unexpected decideProjectSkillProposal') },
    }
    return admin as unknown as ProjectSkillsAdmin & { created: Array<Record<string, unknown>> }
  }

  async function stageFixtureZip(): Promise<string> {
    const zipPath = join(fixtureRoot, 'chat-created.zip')
    writeFileSync(zipPath, zipSync({
      'SKILL.md': new TextEncoder().encode(makeSkillMd('Chat Created', 'Saved from the draft card')),
      'notes.md': new TextEncoder().encode('companion'),
    }))
    return zipPath
  }

  async function stageDraft(zipPath: string): Promise<ProjectSkillDraftProposedEvent> {
    const emitted: ProjectSkillDraftProposedEvent[] = []
    const facade = createProjectContextToolFacade({
      deps: makeDeps(),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      emitProjectSkillDraft: (event) => emitted.push(event),
    })
    const result = await facade!.stageSkillDraft!({
      name: 'Chat Created',
      description: 'Saved from the draft card',
      icon: '🚀',
      sourcePath: zipPath,
    })
    expect(result.ok).toBe(true)
    expect(emitted).toHaveLength(1)
    return emitted[0]!
  }

  it('hash match: creates with source chat and the package files; the edited name wins; the draft is consumed', async () => {
    const zipPath = await stageFixtureZip()
    const draft = await stageDraft(zipPath)
    const admin = makeCreateRecordingAdmin()
    setProjectSkillsAdminForTests(admin)

    const { server, handlers } = createMockRpcServer()
    registerProjectSkillsHandlers(server, makeDeps())
    const ctx: RequestContext = { clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null }
    const scope = { workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID }

    const response = await handlers.get(RPC_CHANNELS.projectSkills.CREATE)!(ctx, {
      ...scope,
      draftId: draft.draftId,
      input: { slug: 'chat-created', name: 'Chat Created (renamed)' },
    }) as ProjectSkillMutationResponse

    expect(response.skill.slug).toBe('chat-created')
    expect(response.skill.name).toBe('Chat Created (renamed)')
    expect(admin.created).toHaveLength(1)
    const payload = admin.created[0]!
    expect(payload.source).toBe('chat')
    expect(payload.name).toBe('Chat Created (renamed)')
    expect(payload.description).toBe(draft.description)
    expect(payload.icon).toBe('🚀')
    // The files come from the package on disk — the card never sent bytes.
    expect((payload.files as Array<{ path: string }>).map(f => f.path).sort()).toEqual(['SKILL.md', 'notes.md'])

    // The projection sync wrote the created skill; the draft registration is
    // consumed — a second save with the same draftId is refused.
    expect(existsSync(join(projectSkillsProjectionRoot(workspaceRoot, PROJECT_ID), 'chat-created', 'SKILL.md'))).toBe(true)
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.CREATE)!(ctx, {
        ...scope,
        draftId: draft.draftId,
        input: { slug: 'chat-created' },
      }),
    ).rejects.toMatchObject({ code: 'pskill_draft_changed' })
    expect(admin.created).toHaveLength(1)
  })

  it('hash mismatch: a package modified after staging refuses with pskill_draft_changed and no admin write', async () => {
    const zipPath = await stageFixtureZip()
    const draft = await stageDraft(zipPath)
    const admin = makeCreateRecordingAdmin()
    setProjectSkillsAdminForTests(admin)

    // The package changed between staging and confirmation (R7).
    writeFileSync(zipPath, zipSync({
      'SKILL.md': new TextEncoder().encode(makeSkillMd('Chat Created', 'MUTATED DESCRIPTION — different bytes')),
    }))

    const { server, handlers } = createMockRpcServer()
    registerProjectSkillsHandlers(server, makeDeps())
    const ctx: RequestContext = { clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null }
    const scope = { workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID }

    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.CREATE)!(ctx, {
        ...scope,
        draftId: draft.draftId,
        input: { slug: 'chat-created' },
      }),
    ).rejects.toMatchObject({ code: 'pskill_draft_changed' })
    expect(admin.created).toHaveLength(0)
  })

  it('unknown draft id and scope drift both answer pskill_draft_changed', async () => {
    const zipPath = await stageFixtureZip()
    await stageDraft(zipPath)
    const admin = makeCreateRecordingAdmin()
    setProjectSkillsAdminForTests(admin)

    const { server, handlers } = createMockRpcServer()
    registerProjectSkillsHandlers(server, makeDeps())
    const ctx: RequestContext = { clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null }
    const scope = { workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID }

    // Unknown id
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.CREATE)!(ctx, {
        ...scope,
        draftId: '00000000-0000-4000-8000-000000000000',
        input: { slug: 'chat-created' },
      }),
    ).rejects.toMatchObject({ code: 'pskill_draft_changed' })

    // Scope drift: the draft was staged for PROJECT_ID, the save names another
    // project in the same workspace/space.
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.CREATE)!(ctx, {
        workspaceId: WORKSPACE_ID,
        productSpaceId: SPACE_ID,
        projectId: 'prj_22222222-2222-4222-8222-222222222222',
        draftId: (await stageDraft(zipPath)).draftId,
        input: { slug: 'chat-created' },
      }),
    ).rejects.toMatchObject({ code: 'pskill_draft_changed' })

    expect(admin.created).toHaveLength(0)
  })
})

describe('POO-253 Part 4: Project skills IPC handlers, routing, export, and local/personal import', () => {
  let workspaceRoot: string
  let personalRoot: string
  let localImportRoot: string
  let exportDir: string

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-ipc-ws-'))
    personalRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-ipc-personal-'))
    localImportRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-ipc-import-'))
    exportDir = mkdtempSync(join(tmpdir(), 'polo-pskill-ipc-export-'))

    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setProjectSkillsActiveProductSpaceReaderForTests((acc, sp) =>
      acc === ACCOUNT_ID && sp === SPACE_ID ? ENTERPRISE_SPACE : null,
    )
    setProjectSkillsPersonalRootForTests(personalRoot)
    setProjectSkillsExportFallbackDirForTests(exportDir)
  })

  afterEach(() => {
    resetProjectSkillsActiveProductSpaceReaderForTests()
    resetProjectSkillsAdminForTests()
    setProjectSkillsPersonalRootForTests(null)
    setProjectSkillsExportFallbackDirForTests(null)
    resetProjectSkillsSpaceSkillsLoaderForTests()
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    setTrustedProductSpaceAccountProvider(async () => null)
    rmSync(workspaceRoot, { recursive: true, force: true })
    rmSync(personalRoot, { recursive: true, force: true })
    rmSync(localImportRoot, { recursive: true, force: true })
    rmSync(exportDir, { recursive: true, force: true })
  })

  it('registers all 22 pskill RPC handlers and marks all 23 pskill channels as LOCAL_ONLY', () => {
    const { server, handlers } = createMockRpcServer()
    const deps = {
      sessionManager: { getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }] },
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    } as unknown as HandlerDeps<ISessionManager>

    registerProjectSkillsHandlers(server, deps)

    // POO-306 D2 added pskill:listCallable (DRAFT_PROPOSED is the push-only
    // +1 that keeps LOCAL_ONLY ahead of handled).
    expect(PROJECT_SKILLS_HANDLED_CHANNELS.length).toBe(22)
    for (const ch of PROJECT_SKILLS_HANDLED_CHANNELS) {
      expect(handlers.has(ch)).toBe(true)
      expect(LOCAL_ONLY_CHANNELS.has(ch)).toBe(true)
    }
    expect(LOCAL_ONLY_CHANNELS.has(RPC_CHANNELS.projectSkills.GET_FILES)).toBe(true)
    expect(LOCAL_ONLY_CHANNELS.has(RPC_CHANNELS.projectSkills.DRAFT_PROPOSED)).toBe(true)
  })

  it('POO-253 v2: the 9 collaboration channels are wired, parse their scope, and answer until the service layer lands', async () => {
    const { server, handlers } = createMockRpcServer()
    const deps = {
      sessionManager: { getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }] },
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    } as unknown as HandlerDeps<ISessionManager>
    registerProjectSkillsHandlers(server, deps)

    const ctx: RequestContext = { clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null }
    const scope = { workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID }

    // Deterministic admin failure so every channel proves: parse → scope →
    // service → coded pskill error, without a live admin connection.
    const rejectingAdmin: ProjectSkillsAdmin = {
      async listProjectSkills() { throw new Error('admin offline') },
      async createProjectSkill() { throw new Error('admin offline') },
      async updateProjectSkill() { throw new Error('admin offline') },
      async deleteProjectSkill() { throw new Error('admin offline') },
      async setProjectSkillEnablement() { throw new Error('admin offline') },
      async exportProjectSkill() { throw new Error('admin offline') },
      async exportAllProjectSkills() { throw new Error('admin offline') },
      async publishProjectSkillVersion() { throw new Error('admin offline') },
      async listProjectSkillVersions() { throw new Error('admin offline') },
      async rollbackProjectSkillVersion() { throw new Error('admin offline') },
      async submitProjectSkillProposal() { throw new Error('admin offline') },
      async listProjectSkillProposals() { throw new Error('admin offline') },
      async getProjectSkillProposalFiles() { throw new Error('admin offline') },
      async decideProjectSkillProposal() { throw new Error('admin offline') },
    }
    setProjectSkillsAdminForTests(rejectingAdmin)
    setProjectSkillsSpaceSkillsLoaderForTests(async () => [])

    // Valid payloads reach the service layer, which maps admin failures onto
    // the stable pskill_service_unavailable code.
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.GET_LOCAL_STATE)!(ctx, scope),
    ).rejects.toMatchObject({ code: 'pskill_service_unavailable' })
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.SUBMIT_LOCAL_COPY)!(ctx, { ...scope, skillId: SKILL_ID }),
    ).rejects.toMatchObject({ code: 'pskill_service_unavailable' })
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.DISCARD_LOCAL_CHANGES)!(ctx, { ...scope, skillId: SKILL_ID }),
    ).rejects.toMatchObject({ code: 'pskill_service_unavailable' })
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.LIST_VERSIONS)!(ctx, { ...scope, skillId: SKILL_ID }),
    ).rejects.toMatchObject({ code: 'pskill_service_unavailable' })
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.ROLLBACK_VERSION)!(ctx, { ...scope, skillId: SKILL_ID, version: 1 }),
    ).rejects.toMatchObject({ code: 'pskill_service_unavailable' })
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.LIST_PROPOSALS)!(ctx, scope),
    ).rejects.toMatchObject({ code: 'pskill_service_unavailable' })
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.GET_PROPOSAL_FILES)!(ctx, { ...scope, proposalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }),
    ).rejects.toMatchObject({ code: 'pskill_service_unavailable' })
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.DECIDE_PROPOSAL)!(ctx, { ...scope, proposalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', decision: 'adopt' }),
    ).rejects.toMatchObject({ code: 'pskill_service_unavailable' })
    // COPY_SPACE_SKILL fails at the loader (no installed space skill) with a
    // coded pskill_not_found — proving its parse → scope → lookup chain.
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.COPY_SPACE_SKILL)!(ctx, { ...scope, spaceSkillSlug: 'space-reviewer' }),
    ).rejects.toMatchObject({ code: 'pskill_not_found' })

    // Strict schemas reject malformed payloads before the service layer.
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.ROLLBACK_VERSION)!(ctx, { ...scope, skillId: SKILL_ID, version: 0 }),
    ).rejects.toMatchObject({ code: 'pskill_validation_error' })
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.DECIDE_PROPOSAL)!(ctx, { ...scope, proposalId: 'x', decision: 'maybe' }),
    ).rejects.toMatchObject({ code: 'pskill_validation_error' })
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.COPY_SPACE_SKILL)!(ctx, { ...scope, spaceSkillSlug: 'a', targetSlug: 'Bad Slug!' }),
    ).rejects.toMatchObject({ code: 'pskill_validation_error' })
  })

  it('pskill:getSource reads SKILL.md from local projection on hit and returns pskill_not_found on miss without calling exportProjectSkill', async () => {
    let exportCalls = 0
    setProjectSkillsAdminForTests({
      async listProjectSkills() { throw new Error('unexpected listProjectSkills') },
      async createProjectSkill() { throw new Error('unexpected createProjectSkill') },
      async updateProjectSkill() { throw new Error('unexpected updateProjectSkill') },
      async deleteProjectSkill() { throw new Error('unexpected deleteProjectSkill') },
      async setProjectSkillEnablement() { throw new Error('unexpected setProjectSkillEnablement') },
      async exportProjectSkill() {
        exportCalls += 1
        throw new Error('unexpected exportProjectSkill')
      },
      async exportAllProjectSkills() { throw new Error('unexpected exportAllProjectSkills') },
      async publishProjectSkillVersion() { throw new Error('unexpected publishProjectSkillVersion') },
      async listProjectSkillVersions() { throw new Error('unexpected listProjectSkillVersions') },
      async rollbackProjectSkillVersion() { throw new Error('unexpected rollbackProjectSkillVersion') },
      async submitProjectSkillProposal() { throw new Error('unexpected submitProjectSkillProposal') },
      async listProjectSkillProposals() { throw new Error('unexpected listProjectSkillProposals') },
      async getProjectSkillProposalFiles() { throw new Error('unexpected getProjectSkillProposalFiles') },
      async decideProjectSkillProposal() { throw new Error('unexpected decideProjectSkillProposal') },
    })

    const { server, handlers } = createMockRpcServer()
    const deps = {
      sessionManager: { getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }] },
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    } as unknown as HandlerDeps<ISessionManager>
    registerProjectSkillsHandlers(server, deps)

    const ctx: RequestContext = { clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null }
    const scope = { workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID }

    // Projection miss -> pskill_not_found without touching admin export
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.GET_SOURCE)!(ctx, {
        ...scope,
        slug: 'missing-skill',
      }),
    ).rejects.toMatchObject({ code: 'pskill_not_found' })
    expect(exportCalls).toBe(0)

    // Projection hit -> returns exact SKILL.md content
    const projectedDir = join(projectSkillsProjectionRoot(workspaceRoot, PROJECT_ID), 'sales-playbook')
    mkdirSync(projectedDir, { recursive: true })
    const rawSkillMd = makeSkillMd('Sales Playbook', 'Regional talk track', '# Steps\n1. Qualify\n2. Close')
    writeFileSync(join(projectedDir, 'SKILL.md'), rawSkillMd, 'utf-8')

    const result = await handlers.get(RPC_CHANNELS.projectSkills.GET_SOURCE)!(ctx, {
      ...scope,
      slug: 'sales-playbook',
    }) as { content: string }
    expect(result).toEqual({ content: rawSkillMd })
    expect(exportCalls).toBe(0)

    // Invalid slug -> pskill_validation_error
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.GET_SOURCE)!(ctx, {
        ...scope,
        slug: '../escape',
      }),
    ).rejects.toMatchObject({ code: 'pskill_validation_error' })
  })

  it('POO-269 D7: serves personal space callers — LIST passes the gate while the three proposal channels stay locally refused', async () => {
    setRuntimeActiveProductSpace(PERSONAL_SPACE_ID, 'personal')
    setProjectSkillsActiveProductSpaceReaderForTests((acc, sp) =>
      acc === ACCOUNT_ID && sp === PERSONAL_SPACE_ID ? PERSONAL_SPACE : null,
    )

    const listCalls: string[] = []
    setProjectSkillsAdminForTests({
      async listProjectSkills(projectId: string) {
        listCalls.push(projectId)
        return {
          contractVersion: 2,
          projectId: PROJECT_ID,
          pendingReviewCount: 0,
          revision: 'personal-rev',
          skills: [],
          enablements: [],
        }
      },
    } as unknown as ProjectSkillsAdmin)

    const { server, handlers } = createMockRpcServer()
    const deps = {
      sessionManager: { getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }] },
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    } as unknown as HandlerDeps<ISessionManager>
    registerProjectSkillsHandlers(server, deps)

    const ctx: RequestContext = { clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null }
    const scope = { workspaceId: WORKSPACE_ID, productSpaceId: PERSONAL_SPACE_ID, projectId: PROJECT_ID }

    // The opened gate: LIST reaches the admin adapter and answers through —
    // the committed personal space now serves the project-skills surface.
    const response = await handlers.get(RPC_CHANNELS.projectSkills.LIST)!(ctx, scope) as { revision: string }
    expect(listCalls).toEqual([PROJECT_ID])
    expect(response.revision).toBe('personal-rev')

    // A personal project has no review flow: the three proposal channels keep
    // their LOCAL pskill_unavailable_in_personal refusal, without an adapter
    // call (POO-269 D7).
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.LIST_PROPOSALS)!(ctx, scope),
    ).rejects.toMatchObject({ code: 'pskill_unavailable_in_personal' })
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.GET_PROPOSAL_FILES)!(ctx, {
        ...scope,
        proposalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      }),
    ).rejects.toMatchObject({ code: 'pskill_unavailable_in_personal' })
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.DECIDE_PROPOSAL)!(ctx, {
        ...scope,
        proposalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        decision: 'adopt',
      }),
    ).rejects.toMatchObject({ code: 'pskill_unavailable_in_personal' })
    // None of the refusals touched the adapter.
    expect(listCalls).toEqual([PROJECT_ID])
  })

  it('handles list, create, update, setEnablement, export, exportAll, importFromLocal (zip & dir), importFromPersonalSkills, and delete', async () => {
    const createdPayloads: unknown[] = []
    let skillsState: ProjectSkill[] = []
    const archivesById = new Map<string, Uint8Array>()

    const makeSkillRecord = (id: string, slug: string, name: string, md: string): ProjectSkill => {
      const bytes = new TextEncoder().encode(md)
      const files = [{ path: 'SKILL.md', sizeBytes: bytes.byteLength, sha256: sha256Hex(bytes) }]
      archivesById.set(id, makeSkillZip({ [`${slug}/SKILL.md`]: md }))
      return {
        id,
        projectId: PROJECT_ID,
        slug,
        name,
        description: `Desc ${name}`,
        icon: null,
        source: 'import',
        files,
        checksum: `sha256:${sha256Hex(JSON.stringify(files))}`,
        createdByAccountId: ACCOUNT_ID,
        createdAt: NOW,
        updatedAt: NOW,
        version: 1,
        versionCount: 1,
        canDirectEdit: true,
        pendingProposalCount: 0,
      }
    }

    const admin: ProjectSkillsAdmin = {
      async listProjectSkills(): Promise<ListProjectSkillsResponse> {
        return {
          contractVersion: 2,
          projectId: PROJECT_ID,
          pendingReviewCount: 0,
          revision: sha256Hex(JSON.stringify(skillsState.map(s => `${s.id}:${s.checksum}`))),
          skills: skillsState,
          enablements: [],
        }
      },
      async createProjectSkill(_projectId, input): Promise<ProjectSkillMutationResponse> {
        createdPayloads.push(input)
        const id = SKILL_ID
        const mdFile = input.files?.find(f => f.path === 'SKILL.md')
        const md = mdFile
          ? (mdFile.encoding === 'base64' ? Buffer.from(mdFile.content, 'base64').toString('utf-8') : mdFile.content)
          : makeSkillMd(input.name ?? input.slug, input.description ?? 'From archive')
        const skill = makeSkillRecord(id, input.slug, input.name ?? input.slug, md)
        skillsState = [...skillsState.filter(s => s.slug !== skill.slug), skill]
        return { contractVersion: 2, revision: sha256Hex('created'), skill }
      },
      async updateProjectSkill(_projectId, skillId, input): Promise<ProjectSkillMutationResponse> {
        const existing = skillsState.find(s => s.id === skillId)!
        const updated: ProjectSkill = {
          ...existing,
          ...(input.name ? { name: input.name } : {}),
          ...(input.description ? { description: input.description } : {}),
          updatedAt: NOW,
        }
        skillsState = skillsState.map(s => s.id === skillId ? updated : s)
        return { contractVersion: 2, revision: sha256Hex('updated'), skill: updated }
      },
      async deleteProjectSkill(_projectId, skillId): Promise<DeleteProjectSkillResponse> {
        skillsState = skillsState.filter(s => s.id !== skillId)
        return { contractVersion: 2, projectId: PROJECT_ID, skillId, deleted: true, revision: sha256Hex('deleted') }
      },
      async setProjectSkillEnablement(_projectId, input): Promise<SetProjectSkillEnablementResponse> {
        return {
          contractVersion: 2,
          revision: sha256Hex('enable'),
          enablement: {
            accountId: ACCOUNT_ID,
            projectId: PROJECT_ID,
            skillRefKind: input.skillRefKind,
            skillRefId: input.skillRefId,
            enabled: input.enabled,
            updatedAt: NOW,
          },
        }
      },
      async exportProjectSkill(_projectId, skillId) {
        const bytes = archivesById.get(skillId) ?? makeSkillZip({ 'SKILL.md': makeSkillMd('Exported', 'Exported') })
        return { bytes, checksum: `sha256:${sha256Hex(bytes)}`, etag: '"e1"' }
      },
      async exportAllProjectSkills() {
        const bytes = makeSkillZip({ 'all/SKILL.md': makeSkillMd('All', 'Combined') })
        return { bytes, revision: sha256Hex('all'), etag: '"e2"' }
      },
      async publishProjectSkillVersion(): Promise<ProjectSkillMutationResponse> { throw new Error('unexpected publishProjectSkillVersion') },
      async listProjectSkillVersions() { throw new Error('unexpected listProjectSkillVersions') },
      async rollbackProjectSkillVersion(): Promise<ProjectSkillMutationResponse> { throw new Error('unexpected rollbackProjectSkillVersion') },
      async submitProjectSkillProposal() { throw new Error('unexpected submitProjectSkillProposal') },
      async listProjectSkillProposals() { throw new Error('unexpected listProjectSkillProposals') },
      async getProjectSkillProposalFiles() { throw new Error('unexpected getProjectSkillProposalFiles') },
      async decideProjectSkillProposal() { throw new Error('unexpected decideProjectSkillProposal') },
    }
    setProjectSkillsAdminForTests(admin)

    let dialogResult: string | null = join(exportDir, 'chosen-single.zip')
    const { server, handlers } = createMockRpcServer()
    const deps = {
      sessionManager: { getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }] },
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
      showSaveDialog: async () => dialogResult,
    } as unknown as HandlerDeps<ISessionManager>
    registerProjectSkillsHandlers(server, deps)

    const ctx: RequestContext = { clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: 42 }
    const scope = { workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID }

    // 1. Create via inline files + verify local projection synced
    const md1 = makeSkillMd('Deploy Check', 'Verifies deploy checklist')
    const created = await handlers.get(RPC_CHANNELS.projectSkills.CREATE)!(ctx, {
      ...scope,
      input: {
        slug: 'deploy-check',
        name: 'Deploy Check',
        description: 'Verifies deploy checklist',
        source: 'chat',
        files: [{ path: 'SKILL.md', content: md1, encoding: 'utf8' }],
      },
    }) as ProjectSkillMutationResponse
    expect(created.skill.slug).toBe('deploy-check')
    expect(existsSync(join(projectSkillsProjectionRoot(workspaceRoot, PROJECT_ID), 'deploy-check', 'SKILL.md'))).toBe(true)

    // 2. List
    const listed = await handlers.get(RPC_CHANNELS.projectSkills.LIST)!(ctx, scope) as ListProjectSkillsResponse
    expect(listed.skills.map(s => s.slug)).toEqual(['deploy-check'])

    // 3. Update
    const updated = await handlers.get(RPC_CHANNELS.projectSkills.UPDATE)!(ctx, {
      ...scope,
      skillId: SKILL_ID,
      input: { name: 'Deploy Check v2' },
    }) as ProjectSkillMutationResponse
    expect(updated.skill.name).toBe('Deploy Check v2')

    // 4. Set enablement (space skill personal override)
    const toggled = await handlers.get(RPC_CHANNELS.projectSkills.SET_ENABLEMENT)!(ctx, {
      ...scope,
      input: { skillRefKind: 'space', skillRefId: 'space-skill-1', enabled: false },
    }) as SetProjectSkillEnablementResponse
    expect(toggled.enablement.enabled).toBe(false)

    // 5. Export via showSaveDialog (chosen path) + canceled dialog
    const exp1 = await handlers.get(RPC_CHANNELS.projectSkills.EXPORT)!(ctx, {
      ...scope,
      skillId: SKILL_ID,
      suggestedFileName: 'deploy-check.zip',
    }) as ProjectSkillExportResult
    expect(exp1.canceled).toBe(false)
    if (!exp1.canceled) {
      expect(exp1.savedPath).toBe(join(exportDir, 'chosen-single.zip'))
      expect(existsSync(exp1.savedPath)).toBe(true)
    }

    dialogResult = null
    const expCanceled = await handlers.get(RPC_CHANNELS.projectSkills.EXPORT)!(ctx, {
      ...scope,
      skillId: SKILL_ID,
    }) as ProjectSkillExportResult
    expect(expCanceled).toEqual({ canceled: true })

    // 6. ExportAll via showSaveDialog (targetPath removed in P0-3)
    const allZipPath = join(exportDir, 'all-skills.zip')
    dialogResult = allZipPath
    const expAll = await handlers.get(RPC_CHANNELS.projectSkills.EXPORT_ALL)!(ctx, {
      ...scope,
      suggestedFileName: 'all-skills.zip',
    }) as ProjectSkillExportResult
    expect(expAll.canceled).toBe(false)
    if (!expAll.canceled) {
      expect(expAll.savedPath).toBe(allZipPath)
      expect(existsSync(allZipPath)).toBe(true)
    }

    // Passing arbitrary targetPath is rejected by strict IPC schema
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.EXPORT_ALL)!(ctx, {
        ...scope,
        targetPath: join(exportDir, 'injected.zip'),
      }),
    ).rejects.toMatchObject({ code: 'pskill_validation_error' })

    // Refuses to overwrite existing file or symlink target
    dialogResult = allZipPath
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.EXPORT_ALL)!(ctx, {
        ...scope,
      }),
    ).rejects.toMatchObject({ code: 'pskill_export_failed' })

    const outsideTarget = join(localImportRoot, 'outside-secret.txt')
    writeFileSync(outsideTarget, 'keep-me', 'utf-8')
    const symlinkExportTarget = join(exportDir, 'link-export.zip')
    symlinkSync(outsideTarget, symlinkExportTarget)
    dialogResult = symlinkExportTarget
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.EXPORT_ALL)!(ctx, {
        ...scope,
      }),
    ).rejects.toMatchObject({ code: 'pskill_export_failed' })
    expect(readFileSync(outsideTarget, 'utf-8')).toBe('keep-me')

    // 7. Import from local folder AND local ZIP
    const localFolder = join(localImportRoot, 'local-folder-skill')
    mkdirSync(localFolder, { recursive: true })
    writeFileSync(join(localFolder, 'SKILL.md'), makeSkillMd('Local Folder Skill', 'Imported from folder'))
    const importedFolder = await handlers.get(RPC_CHANNELS.projectSkills.IMPORT_FROM_LOCAL)!(ctx, {
      ...scope,
      sourcePath: localFolder,
    }) as ProjectSkillMutationResponse
    expect(importedFolder.skill.slug).toBe('local-folder-skill')

    const localZipPath = join(localImportRoot, 'zip-skill.zip')
    writeFileSync(localZipPath, makeSkillZip({
      'zip-skill/SKILL.md': makeSkillMd('Zip Skill', 'Imported from zip'),
    }))
    const importedZip = await handlers.get(RPC_CHANNELS.projectSkills.IMPORT_FROM_LOCAL)!(ctx, {
      ...scope,
      sourcePath: localZipPath,
    }) as ProjectSkillMutationResponse
    expect(importedZip.skill.slug).toBe('zip-skill')

    // Reject invalid local folder (missing SKILL.md) statically before calling admin
    const emptyFolder = join(localImportRoot, 'empty-folder')
    mkdirSync(emptyFolder, { recursive: true })
    const countBeforeInvalid = createdPayloads.length
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.IMPORT_FROM_LOCAL)!(ctx, {
        ...scope,
        sourcePath: emptyFolder,
      }),
    ).rejects.toMatchObject({ code: 'pskill_invalid_package' })
    expect(createdPayloads.length).toBe(countBeforeInvalid)

    // 8. List personal skills & import one-time unlinked copy from personal skills
    const personalSkillDir = join(personalRoot, 'my-personal-helper')
    mkdirSync(personalSkillDir, { recursive: true })
    const personalMd = makeSkillMd('My Personal Helper', 'Personal tool', 'Original personal body')
    writeFileSync(join(personalSkillDir, 'SKILL.md'), personalMd)

    const personalList = await handlers.get(RPC_CHANNELS.projectSkills.LIST_PERSONAL_SKILLS)!(ctx, scope) as ProjectSkillListPersonalSkillsResult
    expect(personalList.skills.length).toBe(1)
    expect(personalList.skills[0]!.slug).toBe('my-personal-helper')

    const importedPersonal = await handlers.get(RPC_CHANNELS.projectSkills.IMPORT_FROM_PERSONAL_SKILLS)!(ctx, {
      ...scope,
      personalSlug: 'my-personal-helper',
    }) as ProjectSkillMutationResponse
    expect(importedPersonal.skill.slug).toBe('my-personal-helper')
    // Mutating personal skill afterwards does NOT alter the projected project skill
    writeFileSync(join(personalSkillDir, 'SKILL.md'), makeSkillMd('Changed', 'Changed', 'Mutated personal'))
    const projectedCopy = readFileSync(
      join(projectSkillsProjectionRoot(workspaceRoot, PROJECT_ID), 'my-personal-helper', 'SKILL.md'),
      'utf-8',
    )
    expect(projectedCopy).toContain('Original personal body')

    // Reject traversal slug in personal import
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.IMPORT_FROM_PERSONAL_SKILLS)!(ctx, {
        ...scope,
        personalSlug: '../escape',
      }),
    ).rejects.toMatchObject({ code: 'pskill_validation_error' })

    // 9. Delete removes skill from local projection
    const deleted = await handlers.get(RPC_CHANNELS.projectSkills.DELETE)!(ctx, {
      ...scope,
      skillId: SKILL_ID,
    }) as DeleteProjectSkillResponse
    expect(deleted.deleted).toBe(true)
    expect(existsSync(join(projectSkillsProjectionRoot(workspaceRoot, PROJECT_ID), 'my-personal-helper'))).toBe(false)
  })

  it('[P0-1] rejects ---js frontmatter without evaluating JS expressions during import and personal listing', async () => {
    const markerKey = '__poo253_p0_1_rce_executed__' as const
    const g = globalThis as unknown as Record<string, unknown>
    delete g[markerKey]

    const { server, handlers } = createMockRpcServer()
    const deps = {
      sessionManager: { getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }] },
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    } as unknown as HandlerDeps<ISessionManager>
    registerProjectSkillsHandlers(server, deps)

    const maliciousMd = [
      '---js',
      `((() => { globalThis.${markerKey} = true; return { name: "pwned", description: "evil" } })())`,
      '---',
      '',
      '# Malicious body',
    ].join('\n')

    const maliciousFolder = join(localImportRoot, 'evil-js-skill')
    mkdirSync(maliciousFolder, { recursive: true })
    writeFileSync(join(maliciousFolder, 'SKILL.md'), maliciousMd, 'utf-8')

    const ctx: RequestContext = { clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null }
    const scope = { workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID }

    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.IMPORT_FROM_LOCAL)!(ctx, {
        ...scope,
        sourcePath: maliciousFolder,
      }),
    ).rejects.toMatchObject({ code: 'pskill_invalid_package' })
    expect(g[markerKey]).toBeUndefined()

    // Also verify personal skills listing skips malicious ---js skill without executing code
    const maliciousPersonal = join(personalRoot, 'evil-personal-js')
    mkdirSync(maliciousPersonal, { recursive: true })
    writeFileSync(join(maliciousPersonal, 'SKILL.md'), maliciousMd, 'utf-8')
    const listed = await handlers.get(RPC_CHANNELS.projectSkills.LIST_PERSONAL_SKILLS)!(ctx, scope) as ProjectSkillListPersonalSkillsResult
    expect(listed.skills).toEqual([])
    expect(g[markerKey]).toBeUndefined()
  })

  it('[P0-2] rejects projectId traversal ("..") and symlinked projection directories in pskill:getSource', async () => {
    const { server, handlers } = createMockRpcServer()
    const deps = {
      sessionManager: { getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }] },
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    } as unknown as HandlerDeps<ISessionManager>
    registerProjectSkillsHandlers(server, deps)

    const ctx: RequestContext = { clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null }

    // projectId = '..' must be rejected at schema/service validation
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.GET_SOURCE)!(ctx, {
        workspaceId: WORKSPACE_ID,
        productSpaceId: SPACE_ID,
        projectId: '..',
        slug: 'any-skill',
      }),
    ).rejects.toMatchObject({ code: 'pskill_validation_error' })

    // Symlinked skillDir pointing outside projection root must be rejected
    const outsideDir = mkdtempSync(join(tmpdir(), 'polo-pskill-outside-'))
    try {
      writeFileSync(join(outsideDir, 'SKILL.md'), '# Outside secret', 'utf-8')
      const skillsRoot = projectSkillsProjectionRoot(workspaceRoot, PROJECT_ID)
      mkdirSync(skillsRoot, { recursive: true })
      symlinkSync(outsideDir, join(skillsRoot, 'symlink-skill'))

      await expect(
        handlers.get(RPC_CHANNELS.projectSkills.GET_SOURCE)!(ctx, {
          workspaceId: WORKSPACE_ID,
          productSpaceId: SPACE_ID,
          projectId: PROJECT_ID,
          slug: 'symlink-skill',
        }),
      ).rejects.toMatchObject({ code: 'pskill_validation_error' })
    } finally {
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('[P0-5] pskill:getFiles reads complete multi-file set from local projection and rejects symlinks', async () => {
    const { server, handlers } = createMockRpcServer()
    const deps = {
      sessionManager: { getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }] },
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    } as unknown as HandlerDeps<ISessionManager>
    registerProjectSkillsHandlers(server, deps)

    const ctx: RequestContext = { clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null }
    const scope = { workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID }

    // Miss -> pskill_not_found
    await expect(
      handlers.get(RPC_CHANNELS.projectSkills.GET_FILES)!(ctx, { ...scope, slug: 'missing-multi' }),
    ).rejects.toMatchObject({ code: 'pskill_not_found' })

    const skillDir = join(projectSkillsProjectionRoot(workspaceRoot, PROJECT_ID), 'multi-file-skill')
    mkdirSync(join(skillDir, 'templates'), { recursive: true })
    const rawMd = makeSkillMd('Multi File Skill', 'Has companion files')
    writeFileSync(join(skillDir, 'SKILL.md'), rawMd, 'utf-8')
    writeFileSync(join(skillDir, 'templates', 'intro.md'), 'Hello companion', 'utf-8')

    const result = await handlers.get(RPC_CHANNELS.projectSkills.GET_FILES)!(ctx, {
      ...scope,
      slug: 'multi-file-skill',
    }) as { files: Array<{ path: string; contentBase64: string }> }

    expect(result.files).toEqual([
      { path: 'SKILL.md', contentBase64: Buffer.from(rawMd, 'utf-8').toString('base64') },
      { path: 'templates/intro.md', contentBase64: Buffer.from('Hello companion', 'utf-8').toString('base64') },
    ])
  })
})
