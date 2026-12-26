import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { createHash, randomUUID } from 'crypto'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { strToU8, zipSync } from 'fflate'
import type { StoredMessage, StoredSession } from '@polo-ai/shared/sessions'
import {
  getSessionFilePath,
  projectSessionStoreRoot,
  writeSessionJsonl,
} from '@polo-ai/shared/sessions'
import {
  CodedError,
  isErrorCode,
  PROJECT_CONTRACT_VERSION_R2,
  SESSION_PROJECT_ERROR_MESSAGES,
  type ListPersonalProjectsResponse,
  type PersonalProjectSummary,
} from '@polo-ai/shared/protocol'
import type { ProjectSkill, ProjectSkillEnablement } from '@polo-ai/shared/admin/project-skills-contract'
import type { CanonicalSkillLaunch } from '../runtime/canonical-skills'
import type { ProjectMembersAdmin } from '../project-members/project-context-resolver'
import type { ProjectSkillsAdmin } from '../project-skills/admin-client'

// ---------------------------------------------------------------------------
// U2 harness bootstrap (POO-269 U2 / D6) — MUST run before any server-core
// module import. The backend factory is replaced with an owned boundary so a
// construction attempt CAPTURES the per-session canonicalSkills callbacks
// without ever building a real agent (same recipe as
// assistant-scoped-connection.isolated.ts). The config dir is hermetic: no
// llm connections, no default, so construction resolves the default
// anthropic provider deterministically regardless of the machine's real
// config.
// ---------------------------------------------------------------------------
const skillsConfigRoot = mkdtempSync(join(tmpdir(), 'sm-personal-project-config-'))
const originalSkillsConfigDir = process.env.POLO_AI_CONFIG_DIR
process.env.POLO_AI_CONFIG_DIR = skillsConfigRoot
writeFileSync(
  join(skillsConfigRoot, 'config.json'),
  JSON.stringify({ workspaces: [], activeWorkspaceId: null, adminUrl: 'https://admin.owned.invalid' }),
)
copyFileSync('apps/electron/resources/config-defaults.json', join(skillsConfigRoot, 'config-defaults.json'))

const FACTORY_BOUNDARY = new Error('owned factory boundary (U2 skills harness)')
interface CanonicalSkillsCallbacks {
  allowLocalSkills: () => Promise<boolean>
  load: (turnId?: string) => Promise<unknown[]>
}
interface FactoryCapture {
  sessionId?: string
  workspaceRootPath?: string
  // POO-526 接线（变红验证 P3）：spawn 配置里的 sessionProjectId 留痕。
  sessionProjectId?: string | null
  canonicalSkills?: CanonicalSkillsCallbacks
}
const factoryCaptures: FactoryCapture[] = []
const backendModule = await import('@polo-ai/shared/agent/backend')
mock.module('@polo-ai/shared/agent/backend', () => ({
  ...backendModule,
  createBackendFromResolvedContext: (args: {
    coreConfig?: {
      session?: { id?: string; sessionProjectId?: string | null }
      workspace?: { rootPath?: string }
      canonicalSkills?: CanonicalSkillsCallbacks
    }
  }) => {
    factoryCaptures.push({
      sessionId: args?.coreConfig?.session?.id,
      workspaceRootPath: args?.coreConfig?.workspace?.rootPath,
      // POO-526 接线（变红验证 P3）：捕获 spawn 的 sessionConfig 是否带上
      // managed.projectId。
      sessionProjectId: args?.coreConfig?.session?.sessionProjectId ?? null,
      canonicalSkills: args?.coreConfig?.canonicalSkills,
    })
    throw FACTORY_BOUNDARY
  },
  createBackendFromConnection: () => {
    throw FACTORY_BOUNDARY
  },
}))

type SessionManagerModule = typeof import('./SessionManager.ts')
const sessionManagerModule: SessionManagerModule = await import('./SessionManager.ts')
// A destructured const carries only the VALUE side of the class; re-declare
// the TYPE side alongside it so `let sm: SessionManager` keeps its meaning.
const SessionManager = sessionManagerModule.SessionManager
type SessionManager = InstanceType<typeof SessionManager>
const { createManagedSession, setSessionPlatform } = sessionManagerModule
// The construction path asserts a platform is installed (buildBackendHostRuntimeContext).
setSessionPlatform({
  appRootPath: skillsConfigRoot,
  resourcesPath: skillsConfigRoot,
  isPackaged: false,
  logger: { info() {}, warn() {}, error() {}, debug() {} },
} as never)
const { assertSessionProjectBinding } = await import('./session-project-binding')
const {
  resetProjectContextResolverForTests,
  setProjectContextResolverAdminForTests,
  setProjectContextResolverSpaceReaderForTests,
} = await import('../project-members/project-context-resolver')
const {
  resetProductSpaceExecutionRegistryForTests,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} = await import('../runtime/product-space-executions')
const {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} = await import('../handlers/rpc/trusted-product-space-account')
const {
  resetProjectSkillsAdminForTests,
  setProjectSkillsAdminForTests,
} = await import('../project-skills/admin-client')
const {
  bindCanonicalSkillContextResolver,
  bindCanonicalSkillResolver,
} = await import('../runtime/canonical-skills')
const { installCanonicalSkill } = await import('@polo-ai/shared/creator-skills')

// POO-269 U1 (D1 + D4 skeleton): a PERSONAL committed space binds sessions to
// the account's own projects exactly like an enterprise space binds them to
// organization projects. The gate is symmetric (no project → coded
// PROJECT_CONTEXT_REQUIRED, in either kind of space), the member re-proof
// runs through the resolver's personal branch (fake adapter here — the live
// adapter refuses with pm_personal_projects_unsupported until A2), and a
// created/branched personal project session:
//   - lands in `{ws}/project-sessions/{projectId}/sessions/` (G4 store root),
//   - carries projectId + the ADMIN-proven projectContext in its header,
//   - inherits the binding on branch (BRANCH_PROJECT_MISMATCH on re-binding),
//   - keeps the send-time re-proof semantics (member → live snapshot push,
//     not_member → prj_not_found, unavailable → persisted snapshot).
// POO-269 U2 (D6): the skills section drives the captured canonicalSkills
// callbacks — a personal project session loads project + circle skills
// through the SAME enterprise loader and never local machine skills.

const accountA = 'acc-personal-project'
const personalSpaceId = 'space-personal-project'
const workspaceId = 'ws_personal_project'
const personalDir = '/home/someone/personal-notes'

function personalProject(
  id: string,
  overrides: Partial<PersonalProjectSummary> = {},
): PersonalProjectSummary {
  return {
    id,
    name: `My ${id}`,
    createdByAccountId: accountA,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    myRole: 'owner',
    memberCount: 1,
    ...overrides,
  }
}

function personalList(
  projects: PersonalProjectSummary[],
  forSpaceId = personalSpaceId,
): ListPersonalProjectsResponse {
  return {
    contractVersion: PROJECT_CONTRACT_VERSION_R2,
    productSpaceId: forSpaceId,
    projects,
  }
}

type ManagedRecord = ReturnType<typeof createManagedSession>
const sessionsOf = (sm: SessionManager) =>
  (sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions

describe('personal project sessions (POO-269 D1+D4 skeleton)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }

  const storeRootFor = (projectId?: string | null) =>
    projectId ? projectSessionStoreRoot(tmpRoot, projectId) : tmpRoot

  /** The personal resolver fixtures: committed personal fence + reader + a
   * fake adapter whose roster the cases override. */
  function commitPersonalFence(): void {
    setRuntimeActiveProductSpace(personalSpaceId, 'personal')
    setRuntimeActiveProductSpaceAccount(accountA)
    setSyncTrustedProductSpaceAccountId(accountA)
    setTrustedProductSpaceAccountProvider(async () => accountA)
    setProjectContextResolverSpaceReaderForTests(
      (id, spaceId) => id === accountA && spaceId === personalSpaceId ? { kind: 'personal' } : null,
    )
  }

  function seedPersonalAdmin(projects: PersonalProjectSummary[]): void {
    setProjectContextResolverAdminForTests({
      listPersonalProjects: async (accountId: string, productSpaceId: string) => {
        expect(accountId).toBe(accountA)
        expect(productSpaceId).toBe(personalSpaceId)
        return personalList(projects)
      },
    } as unknown as ProjectMembersAdmin)
  }

  function persistedHeader(input: { projectId?: string | null; id: string }): StoredSession | null {
    const path = getSessionFilePath(storeRootFor(input.projectId), input.id)
    if (!existsSync(path)) return null
    return JSON.parse(readFileSync(path, 'utf-8').split('\n')[0]!) as StoredSession
  }

  /** Directory-level zero-write probe: how many per-session directories the
   * store root currently holds (0 when the store has never been written). A
   * session NAME is never an id, so an `existsSync(name)` probe would be
   * vacuously false — count what IS there instead. */
  function sessionDirEntryCount(storeRoot: string): number {
    const sessionsDir = join(storeRoot, 'sessions')
    try {
      return readdirSync(sessionsDir).length
    } catch {
      return 0
    }
  }

  function writeSourceJsonl(input: {
    id: string
    projectId?: string
    messages: StoredMessage[]
    sdkSessionId?: string
    projectContext?: { name: string }
  }): void {
    const root = storeRootFor(input.projectId)
    const path = getSessionFilePath(root, input.id)
    mkdirSync(dirname(path), { recursive: true })
    writeSessionJsonl(path, {
      id: input.id,
      workspaceRootPath: root,
      name: input.id,
      sessionStatus: 'todo',
      labels: [],
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      productSpaceId: personalSpaceId,
      accountId: accountA,
      projectId: input.projectId,
      projectContext: input.projectContext,
      sdkSessionId: input.sdkSessionId,
      messages: input.messages,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as unknown as StoredSession)
  }

  function storedUserMessage(id: string, content: string): StoredMessage {
    return { id, type: 'user', content, timestamp: Date.now() } as StoredMessage
  }

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-personal-project-'))
    resetProductSpaceExecutionRegistryForTests()
    resetProjectContextResolverForTests()
    commitPersonalFence()
    seedPersonalAdmin([
      personalProject('pproj-mine', { name: 'My Real Project', purpose: 'real purpose', instructions: 'Real instructions.' }),
    ])
    workspace = { id: workspaceId, name: 'Personal Project Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
    resetProjectContextResolverForTests()
    resetProjectSkillsAdminForTests()
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    resetProductSpaceExecutionRegistryForTests()
    factoryCaptures.length = 0
    jest.restoreAllMocks()
  })

  afterAll(() => {
    rmSync(skillsConfigRoot, { recursive: true, force: true })
    if (originalSkillsConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR
    else process.env.POLO_AI_CONFIG_DIR = originalSkillsConfigDir
  })

  // -------------------------------------------------------------------------
  // The shared gate, personal side
  // -------------------------------------------------------------------------

  describe('the binding gate in the personal committed space', () => {
    it('no projectId → PROJECT_CONTEXT_REQUIRED with the D2 neutral text', () => {
      let caught: unknown = null
      try {
        assertSessionProjectBinding({ hasCommittedProductSpace: true, activeSpaceKind: 'personal', projectId: null })
      } catch (error) { caught = error }
      expect((caught as { code?: string }).code).toBe('PROJECT_CONTEXT_REQUIRED')
      expect(isErrorCode((caught as { code?: string }).code)).toBe(true)
      expect((caught as Error).message).toBe(SESSION_PROJECT_ERROR_MESSAGES.PROJECT_CONTEXT_REQUIRED)
      expect((caught as Error).message).not.toContain('企业空间')
    })
  })

  // -------------------------------------------------------------------------
  // CREATE
  // -------------------------------------------------------------------------

  describe('createSession in the personal committed space', () => {
    it('member → lands in the project store with the ADMIN-proven snapshot; forged fields are ignored', async () => {
      const session = await sm.createSession(workspaceId, {
        name: 'personal-proj',
        projectId: 'pproj-mine',
        // The renderer ships a plausible-looking snapshot — none of it may
        // survive: the server's own personal read is the authority.
        projectContext: { name: 'Forged', instructions: 'Forged.' } as never,
        // Personal state must NOT ride into a project-bound session.
        workingDirectory: personalDir,
        enabledSourceSlugs: ['caller-source'],
      } as never)
      const managed = sessionsOf(sm).get(session.id)!
      expect(managed.projectId).toBe('pproj-mine')
      expect(managed.projectContext).toEqual({
        name: 'My Real Project',
        purpose: 'real purpose',
        instructions: 'Real instructions.',
      })
      // G4: the physical store is the project root.
      expect((managed as unknown as { workspaceRootPath?: string }).workspaceRootPath)
        .toBe(storeRootFor('pproj-mine'))
      expect(existsSync(getSessionFilePath(storeRootFor('pproj-mine'), session.id))).toBe(true)
      expect(existsSync(getSessionFilePath(tmpRoot, session.id))).toBe(false)
      // Personal scope is stripped for any project-bound session.
      expect(managed.workingDirectory).toBeUndefined()
      expect(managed.enabledSourceSlugs).toBeUndefined()
    })

    it('the persisted header carries projectId + projectContext (POO-269 D3 first send)', async () => {
      const session = await sm.createSession(workspaceId, {
        name: 'header-check',
        projectId: 'pproj-mine',
      })
      await (sm as unknown as { flushSession(id: string): Promise<void> }).flushSession(session.id)
      const header = persistedHeader({ projectId: 'pproj-mine', id: session.id })
      expect(header?.projectId).toBe('pproj-mine')
      expect(header?.projectContext).toEqual({
        name: 'My Real Project',
        purpose: 'real purpose',
        instructions: 'Real instructions.',
      })
    })

    it('no projectId → coded PROJECT_CONTEXT_REQUIRED, no session file', async () => {
      const before = sessionsOf(sm).size
      let caught: unknown = null
      await sm.createSession(workspaceId, { name: 'needs-project' }).catch(error => { caught = error })
      expect((caught as { code?: string }).code).toBe('PROJECT_CONTEXT_REQUIRED')
      expect((caught as Error).message).toBe(SESSION_PROJECT_ERROR_MESSAGES.PROJECT_CONTEXT_REQUIRED)
      expect(sessionsOf(sm).size).toBe(before)
      // ZERO WRITES, checked at the directory level: the legacy store gains
      // no per-session directory (a name is never an id here).
      expect(sessionDirEntryCount(tmpRoot)).toBe(0)
    })

    it('not_member (project not in the account list) → coded prj_not_found, no session file', async () => {
      const before = sessionsOf(sm).size
      let caught: unknown = null
      await sm.createSession(workspaceId, {
        name: 'not-mine',
        projectId: 'pproj-someone-else',
        projectContext: { name: 'Not Mine' } as never,
      }).catch(error => { caught = error })
      expect((caught as { code?: string }).code).toBe('prj_not_found')
      expect((caught as Error).message).toContain('你已不在这个项目中')
      expect(sessionsOf(sm).size).toBe(before)
      // ZERO WRITES: the foreign project's store gains no per-session directory.
      expect(sessionDirEntryCount(storeRootFor('pproj-someone-else'))).toBe(0)
    })

    it('unavailable (the pre-A2 unsupported stub) → coded PROJECT_CONTEXT_UNAVAILABLE, creation fails closed', async () => {
      setProjectContextResolverAdminForTests({
        listPersonalProjects: async () => {
          throw new CodedError('pm_personal_projects_unsupported', 'unsupported until A2')
        },
      } as unknown as ProjectMembersAdmin)
      const before = sessionsOf(sm).size
      let caught: unknown = null
      await sm.createSession(workspaceId, {
        name: 'unsupported',
        projectId: 'pproj-mine',
      }).catch(error => { caught = error })
      expect((caught as { code?: string }).code).toBe('PROJECT_CONTEXT_UNAVAILABLE')
      expect(sessionsOf(sm).size).toBe(before)
    })
  })

  // -------------------------------------------------------------------------
  // IMPORT (D3's import row: the same gate + re-proof, all three columns)
  // -------------------------------------------------------------------------

  describe('importSession in the personal committed space', () => {
    /** A transfer bundle whose header still carries the SENDER's personal
     * scope — none of it may survive a project-bound import. */
    function makeBundle(id: string): unknown {
      return {
        version: 1,
        session: {
          header: {
            id,
            createdAt: Date.now(),
            name: `imported-${id}`,
            workingDirectory: personalDir,
            enabledSourceSlugs: ['bundle-source'],
          },
          messages: [],
        },
        files: [],
      }
    }

    it('move + owned project → lands in the project store with the binding in the header; the bundle header personal scope is stripped', async () => {
      const before = sessionsOf(sm).size
      const { sessionId } = await sm.importSession(workspaceId, makeBundle('imp-owned') as never, 'move', { projectId: 'pproj-mine' })
      // move keeps the bundle's own id.
      expect(sessionId).toBe('imp-owned')
      const managed = sessionsOf(sm).get(sessionId)!
      expect(sessionsOf(sm).size).toBe(before + 1)
      expect(managed.projectId).toBe('pproj-mine')
      // The admin re-proof replaces whatever the bundle header claimed.
      expect(managed.projectContext).toEqual({
        name: 'My Real Project',
        purpose: 'real purpose',
        instructions: 'Real instructions.',
      })
      // G4: the physical store is the project root.
      expect((managed as unknown as { workspaceRootPath?: string }).workspaceRootPath)
        .toBe(storeRootFor('pproj-mine'))
      expect(existsSync(getSessionFilePath(storeRootFor('pproj-mine'), sessionId))).toBe(true)
      expect(existsSync(getSessionFilePath(tmpRoot, sessionId))).toBe(false)
      // The bundle header's personal scope never survives the import.
      expect(managed.workingDirectory).toBeUndefined()
      expect(managed.enabledSourceSlugs).toBeUndefined()
      // The persisted header carries projectId + the proven snapshot.
      await (sm as unknown as { flushSession(id: string): Promise<void> }).flushSession(sessionId)
      const header = persistedHeader({ projectId: 'pproj-mine', id: sessionId })
      expect(header?.projectId).toBe('pproj-mine')
      expect(header?.projectContext).toEqual({
        name: 'My Real Project',
        purpose: 'real purpose',
        instructions: 'Real instructions.',
      })
    })

    it('move + project not in the account list → coded prj_not_found, ZERO writes', async () => {
      const before = sessionsOf(sm).size
      let caught: unknown = null
      await sm.importSession(workspaceId, makeBundle('imp-not-mine') as never, 'move', { projectId: 'pproj-someone-else' })
        .catch(error => { caught = error })
      expect((caught as { code?: string }).code).toBe('prj_not_found')
      expect(sessionsOf(sm).size).toBe(before)
      // The refusal precedes any reservation — nothing on disk anywhere.
      expect(existsSync(getSessionFilePath(storeRootFor('pproj-someone-else'), 'imp-not-mine'))).toBe(false)
      expect(existsSync(getSessionFilePath(tmpRoot, 'imp-not-mine'))).toBe(false)
    })

    it('move + no project → coded PROJECT_CONTEXT_REQUIRED, ZERO writes', async () => {
      const before = sessionsOf(sm).size
      let caught: unknown = null
      await sm.importSession(workspaceId, makeBundle('imp-needs-project') as never, 'move').catch(error => { caught = error })
      expect((caught as { code?: string }).code).toBe('PROJECT_CONTEXT_REQUIRED')
      expect((caught as Error).message).toBe(SESSION_PROJECT_ERROR_MESSAGES.PROJECT_CONTEXT_REQUIRED)
      expect(sessionsOf(sm).size).toBe(before)
      expect(existsSync(getSessionFilePath(tmpRoot, 'imp-needs-project'))).toBe(false)
    })
  })

  // -------------------------------------------------------------------------
  // SEND (the send-time re-proof, personal branch)
  // -------------------------------------------------------------------------

  describe('sendMessage on a personal project session', () => {
    let capturedContexts: Array<{ name: string; purpose?: string; instructions?: string } | undefined>
    let acked: string | null

    function captureAgent() {
      capturedContexts = []
      acked = null
      return {
        updateProjectContext: (ctx: { name: string } | undefined) => { capturedContexts.push(ctx) },
        redirect: () => false,
        isProcessing: () => false,
        // POO-365 seam: the sendMessage pre-chat surface — real agents
        // implement these on base-agent; this double only records context.
        setSessionTurnGeneration: (_generation: number) => {},
        setCurrentTurnInvocationSource: (_source: unknown) => {},
        setAllSources: (_sources: unknown) => {},
        getSummarizeCallback: () => null,
        setSourceServers: async () => ({ errors: [] }),
      }
    }

    function seedManaged(input: {
      id: string
      projectId?: string
      projectContext?: { name: string; purpose?: string; instructions?: string }
      messages?: unknown[]
      agent?: unknown
    }): ManagedRecord {
      const stored = {
        id: input.id,
        workspaceRootPath: storeRootFor(input.projectId),
        name: input.id,
        sessionStatus: 'todo',
        labels: [],
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        productSpaceId: personalSpaceId,
        accountId: accountA,
        projectId: input.projectId,
        projectContext: input.projectContext,
        sdkSessionId: undefined,
        messages: input.messages ?? [],
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, contextTokens: 0 },
      } as unknown as StoredSession
      const managed = createManagedSession(stored as never, workspace as never, {
        messagesLoaded: true,
        messages: (input.messages ?? []) as never,
      })
      if (input.agent) {
        ;(managed as unknown as { agent: unknown }).agent = input.agent
      }
      sessionsOf(sm).set(input.id, managed)
      return managed
    }

    function jsonlBodyLineCount(input: { projectId?: string | null; id: string }): number {
      const path = getSessionFilePath(storeRootFor(input.projectId), input.id)
      if (!existsSync(path)) return 0
      return readFileSync(path, 'utf-8').trim().split('\n').length - 1
    }

    it('member with a CHANGED snapshot → the live agent gets the new instructions (PSP-09 skeleton)', async () => {
      const agent = captureAgent()
      seedManaged({
        id: 'send-personal',
        projectId: 'pproj-mine',
        projectContext: { name: 'My Real Project', instructions: 'v1 instructions.' },
        agent,
      })
      seedPersonalAdmin([
        personalProject('pproj-mine', { name: 'My Real Project Renamed', instructions: 'v2 instructions.' }),
      ])
      await sm.sendMessage('send-personal', 'hello', undefined, undefined, undefined, undefined, undefined, (messageId) => {
        acked = messageId
      }).catch(() => { /* post-ack agent-init may fail in this minimal harness */ })
      expect(acked).not.toBeNull()
      expect(capturedContexts).toEqual([{ name: 'My Real Project Renamed', instructions: 'v2 instructions.' }])
      expect(sessionsOf(sm).get('send-personal')!.projectContext).toEqual({
        name: 'My Real Project Renamed',
        instructions: 'v2 instructions.',
      })
    })

    it('not_member → prj_not_found, NOTHING appended, NOTHING written', async () => {
      const agent = captureAgent()
      seedManaged({
        id: 'send-personal-kicked',
        projectId: 'pproj-mine',
        projectContext: { name: 'My Real Project', instructions: 'old.' },
        messages: [{ id: 'm0', type: 'user', content: 'earlier', timestamp: Date.now() }],
        agent,
      })
      seedPersonalAdmin([]) // the project vanished from the personal list
      const before = jsonlBodyLineCount({ projectId: 'pproj-mine', id: 'send-personal-kicked' })
      let ackedHere: string | null = null
      await expect(sm.sendMessage(
        'send-personal-kicked', 'hello', undefined, undefined, undefined, undefined, undefined, () => { ackedHere = 'SHOULD-NOT-ACK' },
      )).rejects.toThrow('你已不在这个项目中')
      let code: unknown = null
      await sm.sendMessage('send-personal-kicked', 'hello').catch(error => { code = (error as { code?: unknown }).code })
      expect(code).toBe('prj_not_found')
      expect(ackedHere).toBeNull()
      expect(jsonlBodyLineCount({ projectId: 'pproj-mine', id: 'send-personal-kicked' })).toBe(before)
      expect(capturedContexts).toEqual([])
    })

    it('unavailable → the persisted snapshot keeps the turn alive (fail-open SEND, same as enterprise)', async () => {
      const agent = captureAgent()
      seedManaged({
        id: 'send-personal-offline',
        projectId: 'pproj-mine',
        projectContext: { name: 'My Real Project', instructions: 'snapshot stands in.' },
        agent,
      })
      setProjectContextResolverAdminForTests({
        listPersonalProjects: async () => { throw new Error('connect ETIMEDOUT') },
      } as unknown as ProjectMembersAdmin)
      await sm.sendMessage('send-personal-offline', 'still works', undefined, undefined, undefined, undefined, undefined, (messageId) => {
        acked = messageId
      }).catch(() => { /* post-ack harness failure expected */ })
      expect(acked).not.toBeNull()
      // Snapshot semantics: no push, no rewrite.
      expect(capturedContexts).toEqual([])
      expect(sessionsOf(sm).get('send-personal-offline')!.projectContext).toEqual({
        name: 'My Real Project',
        instructions: 'snapshot stands in.',
      })
    })
  })

  // -------------------------------------------------------------------------
  // BRANCH inheritance
  // -------------------------------------------------------------------------

  describe('branch inheritance in the personal committed space', () => {
    beforeEach(() => {
      // A mock agent: the real backend preflight needs provider credentials
      // this harness must not depend on.
      ;(sm as unknown as { getOrCreateAgent: (m: ManagedRecord) => Promise<unknown> }).getOrCreateAgent = async (m) => {
        ;(m as unknown as { agent: unknown }).agent = {
          ensureBranchReady: async () => {},
          supportsBranching: true,
          // POO-365 seam: the sendMessage pre-chat surface these tests ride
          // through — real agents implement all of these on base-agent.
          setSessionTurnGeneration: (_generation: number) => {},
          setCurrentTurnInvocationSource: (_source: unknown) => {},
          setAllSources: (_sources: unknown) => {},
          getSummarizeCallback: () => null,
          setSourceServers: async () => ({ errors: [] }),
        }
        return (m as unknown as { agent: unknown }).agent
      }
      writeSourceJsonl({
        id: 'src-p',
        projectId: 'pproj-mine',
        projectContext: { name: 'My Real Project' },
        sdkSessionId: 'sdk-src-p',
        messages: [storedUserMessage('m1', 'root turn'), storedUserMessage('m2', 'second turn')],
      })
      // In-memory managed.messages hold RUNTIME-shaped messages (role); the
      // JSONL on disk holds STORED-shaped messages (type) — same split as the
      // enterprise branch harness.
      const runtimeMessages = [
        { id: 'm1', role: 'user', content: 'root turn', timestamp: Date.now() },
        { id: 'm2', role: 'user', content: 'second turn', timestamp: Date.now() },
      ] as unknown[]
      const stored = {
        id: 'src-p',
        workspaceRootPath: storeRootFor('pproj-mine'),
        name: 'src-p',
        sessionStatus: 'todo',
        labels: [],
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        productSpaceId: personalSpaceId,
        accountId: accountA,
        projectId: 'pproj-mine',
        projectContext: { name: 'My Real Project' },
        sdkSessionId: 'sdk-src-p',
        messages: runtimeMessages,
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
      } as unknown as StoredSession
      const managed = createManagedSession(stored as never, workspace as never, {
        messagesLoaded: true,
        messages: runtimeMessages as never,
      })
      sessionsOf(sm).set('src-p', managed)
    })

    it('no projectId inherits the source project, gets a FRESH server snapshot and lands in the same store', async () => {
      const session = await sm.createSession(workspaceId, {
        name: 'personal-branch',
        branchFromSessionId: 'src-p',
        branchFromMessageId: 'm2',
      })
      const managed = sessionsOf(sm).get(session.id)!
      expect(managed.projectId).toBe('pproj-mine')
      // The re-proof replaced the inherited snapshot with the admin's read.
      expect(managed.projectContext).toEqual({
        name: 'My Real Project',
        purpose: 'real purpose',
        instructions: 'Real instructions.',
      })
      expect((managed as unknown as { workspaceRootPath?: string }).workspaceRootPath).toBe(storeRootFor('pproj-mine'))
      expect(existsSync(getSessionFilePath(storeRootFor('pproj-mine'), session.id))).toBe(true)
      expect(existsSync(getSessionFilePath(tmpRoot, session.id))).toBe(false)
    })

    it('an explicitly different projectId is refused with the coded BRANCH_PROJECT_MISMATCH', async () => {
      let caught: unknown = null
      await sm.createSession(workspaceId, {
        name: 'cross-personal',
        branchFromSessionId: 'src-p',
        branchFromMessageId: 'm2',
        projectId: 'pproj-other',
      }).catch(error => { caught = error })
      expect((caught as { code?: string }).code).toBe('BRANCH_PROJECT_MISMATCH')
      expect(isErrorCode((caught as { code?: string }).code)).toBe(true)
      expect((caught as Error).message).toBe(SESSION_PROJECT_ERROR_MESSAGES.BRANCH_PROJECT_MISMATCH)
    })

    it('a PROJECTLESS source inherits no binding → the gate refuses with PROJECT_CONTEXT_REQUIRED, zero writes', async () => {
      // An unmigrated/legacy personal conversation: cold header + managed
      // record, no projectId anywhere (the SDK continuation id is unrelated
      // to projects and a migrated source keeps it).
      writeSourceJsonl({
        id: 'src-plain',
        sdkSessionId: 'sdk-src-plain',
        messages: [storedUserMessage('pm1', 'plain turn')],
      })
      const plainStored = {
        id: 'src-plain',
        workspaceRootPath: tmpRoot,
        name: 'src-plain',
        sessionStatus: 'todo',
        labels: [],
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        productSpaceId: personalSpaceId,
        accountId: accountA,
        sdkSessionId: 'sdk-src-plain',
        messages: [
          { id: 'pm1', role: 'user', content: 'plain turn', timestamp: Date.now() },
        ] as unknown[],
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
      } as unknown as StoredSession
      sessionsOf(sm).set('src-plain', createManagedSession(plainStored as never, workspace as never, {
        messagesLoaded: true,
        messages: plainStored.messages as never,
      }))
      const before = sessionsOf(sm).size
      // The legacy store already holds the seeded source (src-plain); a refused
      // branch must not add a session directory there. Checked at the directory
      // level — a session NAME is never an id here.
      const legacyDirsBefore = sessionDirEntryCount(tmpRoot)
      let caught: unknown = null
      await sm.createSession(workspaceId, {
        name: 'branch-from-plain',
        branchFromSessionId: 'src-plain',
        branchFromMessageId: 'pm1',
      }).catch(error => { caught = error })
      expect((caught as { code?: string }).code).toBe('PROJECT_CONTEXT_REQUIRED')
      expect(sessionsOf(sm).size).toBe(before)
      expect(sessionDirEntryCount(tmpRoot)).toBe(legacyDirsBefore)
    })
  })

  // -------------------------------------------------------------------------
  // SPAWN (划词以外最常见的继承面：agent spawn 继承父会话的项目绑定)
  // -------------------------------------------------------------------------

  describe('spawnSessionFromManagedAgent in the personal committed space', () => {
    function seedSpawnParent(input: { id: string; projectId?: string }): ManagedRecord {
      const stored = {
        id: input.id,
        workspaceRootPath: storeRootFor(input.projectId),
        name: input.id,
        sessionStatus: 'todo',
        labels: [],
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        productSpaceId: personalSpaceId,
        accountId: accountA,
        projectId: input.projectId,
        projectContext: input.projectId ? { name: 'My Real Project' } : undefined,
        messages: [],
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
      } as unknown as StoredSession
      const managed = createManagedSession(stored as never, workspace as never, { messagesLoaded: true })
      sessionsOf(sm).set(input.id, managed)
      return managed
    }

    beforeEach(() => {
      // Fire-and-forget child prompt: stubbed like the enterprise harness.
      ;(sm as unknown as { sendMessage: (...args: unknown[]) => Promise<unknown> }).sendMessage = async () => {}
    })

    it('a personal project parent spawns a child in the SAME project store with the binding inherited', async () => {
      const parent = seedSpawnParent({ id: 'spawn-parent', projectId: 'pproj-mine' })
      const spawn = (sm as unknown as {
        spawnSessionFromManagedAgent(m: ManagedRecord, request: { name?: string; prompt?: string }): Promise<{ sessionId: string }>
      }).spawnSessionFromManagedAgent
      const result = await spawn.call(sm, parent, { name: 'spawn-child', prompt: 'go' })
      const child = sessionsOf(sm).get(result.sessionId)!
      expect(child.projectId).toBe('pproj-mine')
      expect(child.projectContext?.name).toBe('My Real Project')
      expect(existsSync(getSessionFilePath(storeRootFor('pproj-mine'), result.sessionId))).toBe(true)
      expect(existsSync(getSessionFilePath(tmpRoot, result.sessionId))).toBe(false)
    })

    it('a PROJECTLESS personal parent is refused with PROJECT_CONTEXT_REQUIRED (POO-269 D1)', async () => {
      const parent = seedSpawnParent({ id: 'spawn-parent-plain' })
      const before = sessionsOf(sm).size
      const spawn = (sm as unknown as {
        spawnSessionFromManagedAgent(m: ManagedRecord, request: { name?: string; prompt?: string }): Promise<{ sessionId: string }>
      }).spawnSessionFromManagedAgent
      let caught: unknown = null
      await spawn.call(sm, parent, { name: 'spawn-child-plain', prompt: 'go' }).catch(error => { caught = error })
      expect((caught as { code?: string }).code).toBe('PROJECT_CONTEXT_REQUIRED')
      expect(sessionsOf(sm).size).toBe(before)
    })
  })

  // -------------------------------------------------------------------------
  // 划词 (edit popover) — a creation surface like any other under the gate
  // -------------------------------------------------------------------------

  describe('createEditPopoverSession in the personal committed space', () => {
    it('without a project → the gate refuses with PROJECT_CONTEXT_REQUIRED, nothing created', async () => {
      const before = sessionsOf(sm).size
      let caught: unknown = null
      await sm.createEditPopoverSession(workspaceId, {
        popoverOwner: 'owner-1',
        name: 'popover-plain',
        workingDirectory: personalDir,
      } as never).catch(error => { caught = error })
      expect((caught as { code?: string }).code).toBe('PROJECT_CONTEXT_REQUIRED')
      expect(sessionsOf(sm).size).toBe(before)
    })

    it('with the owned project → allowed, the admin-proven binding lands and the popover workingDirectory is stripped', async () => {
      const session = await sm.createEditPopoverSession(workspaceId, {
        popoverOwner: 'owner-1',
        name: 'popover-owned',
        projectId: 'pproj-mine',
        // The popover's personal working directory must not ride along.
        workingDirectory: personalDir,
      } as never)
      const managed = sessionsOf(sm).get(session.id)!
      expect(managed.projectId).toBe('pproj-mine')
      expect(managed.projectContext).toEqual({
        name: 'My Real Project',
        purpose: 'real purpose',
        instructions: 'Real instructions.',
      })
      expect(managed.workingDirectory).toBeUndefined()
      expect(existsSync(getSessionFilePath(storeRootFor('pproj-mine'), session.id))).toBe(true)
    })
  })

  // -------------------------------------------------------------------------
  // SKILL LOADING (POO-269 U2 / D6)
  // -------------------------------------------------------------------------

  describe('skill loading for project sessions (POO-269 U2 / D6)', () => {
    // The projection loader validates the id format — the skills fixtures
    // therefore use a pattern-valid project id (the U1 sections above use
    // free-form ids only for store placement).
    const skillsProjectId = 'prj_11111111-1111-4111-8111-111111111111'
    const enterpriseSkillsSpaceId = 'space-enterprise-skills'

    let skillsSpaceKind: 'personal' | 'enterprise'
    let skillsAccessMode: 'active' | 'read_only'
    let listProjectSkillsCalls: string[]

    function makeSkillZip(entries: Record<string, string>): Uint8Array {
      const input: Record<string, Uint8Array> = {}
      for (const [key, value] of Object.entries(entries)) {
        input[key] = strToU8(value)
      }
      return zipSync(input)
    }

    function skillMd(name: string, description: string, body: string): string {
      return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`
    }

    /** A pattern-valid ProjectSkill row (same recipe as
     * projection-and-merge.isolated.ts). */
    function makeProjectSkillRow(overrides: { id: string; slug: string; filesMap: Record<string, string> }): ProjectSkill {
      const files = Object.entries(overrides.filesMap).map(([path, content]) => ({
        path,
        sizeBytes: new TextEncoder().encode(content).byteLength,
        sha256: createHash('sha256').update(content).digest('hex'),
      }))
      const now = '2026-12-04T00:00:00.000Z'
      return {
        id: overrides.id,
        projectId: skillsProjectId,
        slug: overrides.slug,
        name: overrides.slug,
        description: `Description for ${overrides.slug}`,
        icon: null,
        source: 'import',
        files,
        checksum: `sha256:${createHash('sha256').update(JSON.stringify(files)).digest('hex')}`,
        createdByAccountId: accountA,
        createdAt: now,
        updatedAt: now,
        version: 1,
        versionCount: 1,
        canDirectEdit: true,
        pendingProposalCount: 0,
      }
    }

    /** Plants a REAL canonical installation (circle skill) in the workspace
     * root and binds the canonical resolvers for the given space kind. */
    async function plantCircleSkill(kind: 'personal' | 'enterprise', spaceId: string): Promise<void> {
      const bytes = makeSkillZip({ 'circle-helper/SKILL.md': skillMd('circle-helper', 'Circle skill for tests.', 'Circle skill body.') })
      const checksum = createHash('sha256').update(bytes).digest('hex')
      const source = {
        accountId: accountA,
        productSpaceId: spaceId,
        subjectKind: kind === 'personal' ? 'personal_artifact' as const : 'enterprise_instance' as const,
        subjectId: 'circle-subject-1',
        versionId: 'circle-version-1',
      }
      const result = await installCanonicalSkill(workspace.rootPath, {
        workspaceId: workspace.id,
        operationId: randomUUID(),
        source,
        version: '1.0.0',
        downloadUrl: 'https://circle.owned.invalid/download',
        expiresAt: '2030-01-01T00:00:00.000Z',
        checksum,
        sizeBytes: bytes.byteLength,
      }, { fetch: (async () => new Response(bytes)) as unknown as typeof fetch })
      expect(result.success).toBe(true)
      skillsSpaceKind = kind
      bindCanonicalSkillContextResolver(async scope => ({
        id: scope.productSpaceId,
        kind: skillsSpaceKind,
        accessMode: skillsAccessMode,
      } as never))
      bindCanonicalSkillResolver(async (_scope, selector) => ({
        context: { id: spaceId, kind },
        launch: {
          productSpaceId: spaceId,
          subject: {
            kind: 'artifact_instance',
            artifactType: 'skill',
            artifactInstanceId: 'subjectId' in selector ? selector.subjectId : 'circle-subject-1',
            versionId: source.versionId,
            version: '1.0.0',
          },
          delivery: { kind: 'bundle', checksum: `sha256:${checksum}` },
        },
        assertCurrent: async () => {},
        fetch: globalThis.fetch,
      }) as unknown as CanonicalSkillLaunch)
    }

    /** Installs the project-skills admin stub: one enabled project skill,
     * served with a downloadable archive, plus any enablement rows the case
     * wants the merge filter to see. */
    function seedSkillsAdmin(enablements: ProjectSkillEnablement[] = []): void {
      const projectMd = skillMd('project-playbook', 'Project skill for tests.', 'Project skill body.')
      const row = makeProjectSkillRow({ id: 'pskill-row-1', slug: 'project-playbook', filesMap: { 'SKILL.md': projectMd } })
      const listResponse = {
        contractVersion: 2,
        projectId: skillsProjectId,
        pendingReviewCount: 0,
        revision: createHash('sha256').update('rev-skills').digest('hex'),
        skills: [row],
        enablements,
      }
      setProjectSkillsAdminForTests({
        listProjectSkills: async (projectId: string) => {
          listProjectSkillsCalls.push(projectId)
          return listResponse
        },
        exportProjectSkill: async () => ({
          bytes: makeSkillZip({ 'SKILL.md': projectMd }),
          checksum: null,
          etag: null,
        }),
      } as unknown as ProjectSkillsAdmin)
    }

    /** Plants a LEGACY local skill in the workspace root — what a personal
     * space would load if allowLocalSkills leaked into a project session. */
    function plantLocalSkill(): void {
      const dir = join(tmpRoot, 'skills', 'local-helper')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), skillMd('local-helper', 'Local machine skill.', 'Local body.'))
    }

    /** Builds a managed session record and drives ONE agent construction so
     * the factory boundary captures its canonicalSkills callbacks. */
    async function constructAndCapture(input: {
      id: string
      productSpaceId: string
      projectId?: string
    }): Promise<FactoryCapture> {
      const stored = {
        id: input.id,
        workspaceRootPath: storeRootFor(input.projectId),
        name: input.id,
        sessionStatus: 'todo',
        labels: [],
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        productSpaceId: input.productSpaceId,
        accountId: accountA,
        projectId: input.projectId,
        sdkSessionId: undefined,
        messages: [],
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, contextTokens: 0 },
      } as unknown as StoredSession
      const managed = createManagedSession(stored as never, workspace as never, {
        messagesLoaded: true,
        messages: [] as never,
      })
      sessionsOf(sm).set(managed.id, managed)
      const persistSpy = jest.spyOn(sm as unknown as { persistSession: (m: unknown) => void }, 'persistSession').mockImplementation(() => {})
      try {
        await (sm as unknown as { getOrCreateAgent: (m: unknown) => Promise<unknown> }).getOrCreateAgent(managed)
        throw new Error('the factory boundary should have stopped construction')
      } catch (error) {
        expect(error).toBe(FACTORY_BOUNDARY)
      } finally {
        persistSpy.mockRestore()
      }
      const capture = factoryCaptures.find(candidate => candidate.sessionId === input.id)
      expect(capture).toBeDefined()
      expect(capture!.canonicalSkills).toBeDefined()
      return capture!
    }

    beforeEach(() => {
      skillsSpaceKind = 'personal'
      skillsAccessMode = 'active'
      listProjectSkillsCalls = []
    })

    it('personal project session (active) → project skills + circle skills, NO local machine skills', async () => {
      plantLocalSkill()
      await plantCircleSkill('personal', personalSpaceId)
      seedSkillsAdmin()
      const capture = await constructAndCapture({
        id: 'skills-personal-project',
        productSpaceId: personalSpaceId,
        projectId: skillsProjectId,
      })
      // The personal space itself stays local-skill-open, but a PROJECT
      // session must not leak the machine's local roots into the agent.
      await expect(capture.canonicalSkills!.allowLocalSkills()).resolves.toBe(false)
      const loaded = await capture.canonicalSkills!.load() as Array<{ slug: string; source?: string; canonicalInstallation?: { slug: string } }>
      // The enterprise project loader ran (the project roster was consulted).
      expect(listProjectSkillsCalls).toEqual([skillsProjectId])
      // …the PROJECT skill rode the merged result…
      const projectSkill = loaded.find(skill => skill.slug === 'project-playbook')
      expect(projectSkill?.source).toBe('project')
      // …the CIRCLE skill rode with it. The loader merges project + canonical
      // skills ONLY — the local-root guarantee itself is the
      // allowLocalSkills → false assertion above (the backend loads no local
      // roots at all when it is false), so the local-helper absence here is
      // just a belt-and-braces redundancy.
      expect(loaded.some(skill => skill.canonicalInstallation?.slug === 'circle-helper')).toBe(true)
      expect(loaded.some(skill => skill.slug === 'local-helper')).toBe(false)
    })

    it('a circle skill DISABLED for this project (skillRefKind: space) is filtered out of a personal project session', async () => {
      await plantCircleSkill('personal', personalSpaceId)
      seedSkillsAdmin([
        {
          accountId: accountA,
          projectId: skillsProjectId,
          skillRefKind: 'space',
          skillRefId: 'circle-helper',
          enabled: false,
          updatedAt: '2026-12-04T00:00:00.000Z',
        },
      ])
      const capture = await constructAndCapture({
        id: 'skills-personal-space-disabled',
        productSpaceId: personalSpaceId,
        projectId: skillsProjectId,
      })
      const loaded = await capture.canonicalSkills!.load() as Array<{ slug: string; canonicalInstallation?: { slug: string } }>
      // The project skill rides…
      expect(loaded.some(skill => skill.slug === 'project-playbook')).toBe(true)
      // …while the circle skill the account turned OFF for this project does
      // not — the per-project space enablement rows govern the personal
      // branch exactly like the enterprise one.
      expect(loaded.some(skill => skill.canonicalInstallation?.slug === 'circle-helper')).toBe(false)
    })

    it('non-active (read-only) ENTERPRISE project session → [] (the accepted D6 edge, pinned)', async () => {
      setRuntimeActiveProductSpace(enterpriseSkillsSpaceId, 'enterprise')
      setRuntimeActiveProductSpaceAccount(accountA)
      await plantCircleSkill('enterprise', enterpriseSkillsSpaceId)
      seedSkillsAdmin()
      skillsAccessMode = 'read_only'
      const capture = await constructAndCapture({
        id: 'skills-enterprise-readonly',
        productSpaceId: enterpriseSkillsSpaceId,
        projectId: skillsProjectId,
      })
      await expect(capture.canonicalSkills!.allowLocalSkills()).resolves.toBe(false)
      // D6 changed this corner: a non-active project space used to fall back
      // to the bare circle skills and now loads NOTHING. Read-only spaces
      // start no turns, so the edge is unreachable in practice — recorded as
      // accepted (Plan D6) and pinned here.
      await expect(capture.canonicalSkills!.load()).resolves.toEqual([])
      // A read-only space starts no skill work at all.
      expect(listProjectSkillsCalls).toEqual([])
    })

    it('Polo assistant session (no projectId) still loads circle skills — and only those', async () => {
      plantLocalSkill()
      await plantCircleSkill('personal', personalSpaceId)
      seedSkillsAdmin()
      const capture = await constructAndCapture({
        id: 'skills-personal-assistant',
        productSpaceId: personalSpaceId,
      })
      // Unchanged baseline: an unbound session in an active personal space
      // keeps local machine skills open.
      await expect(capture.canonicalSkills!.allowLocalSkills()).resolves.toBe(true)
      const loaded = await capture.canonicalSkills!.load() as Array<{ slug: string; canonicalInstallation?: { slug: string } }>
      expect(loaded.some(skill => skill.canonicalInstallation?.slug === 'circle-helper')).toBe(true)
      // The project loader is never consulted without a project binding…
      expect(listProjectSkillsCalls).toEqual([])
      // …and the plain canonical loader brings no local roots either.
      expect(loaded.some(skill => skill.slug === 'local-helper')).toBe(false)
    })

    it('enterprise project session (regression) — the same composition as before D6', async () => {
      setRuntimeActiveProductSpace(enterpriseSkillsSpaceId, 'enterprise')
      setRuntimeActiveProductSpaceAccount(accountA)
      await plantCircleSkill('enterprise', enterpriseSkillsSpaceId)
      seedSkillsAdmin()
      const capture = await constructAndCapture({
        id: 'skills-enterprise-project',
        productSpaceId: enterpriseSkillsSpaceId,
        projectId: skillsProjectId,
      })
      await expect(capture.canonicalSkills!.allowLocalSkills()).resolves.toBe(false)
      const loaded = await capture.canonicalSkills!.load() as Array<{ slug: string; source?: string; canonicalInstallation?: { slug: string } }>
      expect(listProjectSkillsCalls).toEqual([skillsProjectId])
      const projectSkill = loaded.find(skill => skill.slug === 'project-playbook')
      expect(projectSkill?.source).toBe('project')
      expect(loaded.some(skill => skill.canonicalInstallation?.slug === 'circle-helper')).toBe(true)
    })

    it('POO-526 接线（变红验证 P3）：spawn 的 sessionConfig 携带 managed 的 projectId', async () => {
      const bound = await constructAndCapture({
        id: 'poo526-spawn-pid',
        productSpaceId: personalSpaceId,
        projectId: skillsProjectId,
      })
      // SessionManager 构造 agent 时必须把 managed.projectId 放进
      // coreConfig.session.sessionProjectId——改实现为 undefined 本断言变红
      //（<project_context> 块会因此丢 Project id 行）。
      expect(bound.sessionProjectId).toBe(skillsProjectId)

      const unbound = await constructAndCapture({
        id: 'poo526-spawn-free',
        productSpaceId: personalSpaceId,
      })
      // 无绑定的会话不带 id（捕获层归一成 null，不出现幽灵值）。
      expect(unbound.sessionProjectId).toBeNull()
    })
  })
})
