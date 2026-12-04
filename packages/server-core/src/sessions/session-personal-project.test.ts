import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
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
import { createManagedSession, SessionManager } from './SessionManager.ts'
import { assertSessionProjectBinding } from './session-project-binding'
import {
  resetProjectContextResolverForTests,
  setProjectContextResolverAdminForTests,
  setProjectContextResolverSpaceReaderForTests,
  type ProjectMembersAdmin,
} from '../project-members/project-context-resolver'
import {
  resetProductSpaceExecutionRegistryForTests,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../handlers/rpc/trusted-product-space-account'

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
// Skill loading for personal project sessions is U2 (D6) and is NOT covered
// here.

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
    setRuntimeActiveProductSpace(null)
    setSyncTrustedProductSpaceAccountId(null)
    resetProductSpaceExecutionRegistryForTests()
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
      let caught: unknown = null
      await sm.createSession(workspaceId, { name: 'needs-project' }).catch(error => { caught = error })
      expect((caught as { code?: string }).code).toBe('PROJECT_CONTEXT_REQUIRED')
      expect((caught as Error).message).toBe(SESSION_PROJECT_ERROR_MESSAGES.PROJECT_CONTEXT_REQUIRED)
      expect(sessionsOf(sm).has('needs-project')).toBe(false)
      expect(existsSync(getSessionFilePath(tmpRoot, 'needs-project'))).toBe(false)
    })

    it('not_member (project not in the account list) → coded prj_not_found, no session file', async () => {
      let caught: unknown = null
      await sm.createSession(workspaceId, {
        name: 'not-mine',
        projectId: 'pproj-someone-else',
        projectContext: { name: 'Not Mine' } as never,
      }).catch(error => { caught = error })
      expect((caught as { code?: string }).code).toBe('prj_not_found')
      expect((caught as Error).message).toContain('你已不在这个项目中')
      expect(sessionsOf(sm).has('not-mine')).toBe(false)
      expect(existsSync(getSessionFilePath(storeRootFor('pproj-someone-else'), 'not-mine'))).toBe(false)
    })

    it('unavailable (the pre-A2 unsupported stub) → coded PROJECT_CONTEXT_UNAVAILABLE, creation fails closed', async () => {
      setProjectContextResolverAdminForTests({
        listPersonalProjects: async () => {
          throw new CodedError('pm_personal_projects_unsupported', 'unsupported until A2')
        },
      } as unknown as ProjectMembersAdmin)
      let caught: unknown = null
      await sm.createSession(workspaceId, {
        name: 'unsupported',
        projectId: 'pproj-mine',
      }).catch(error => { caught = error })
      expect((caught as { code?: string }).code).toBe('PROJECT_CONTEXT_UNAVAILABLE')
      expect(sessionsOf(sm).has('unsupported')).toBe(false)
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
        ;(m as unknown as { agent: unknown }).agent = { ensureBranchReady: async () => {}, supportsBranching: true }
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
  })
})
