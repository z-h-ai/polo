/**
 * POO-359 fix 6 — the SessionManager ⇄ `copySessionContentDirsForBranch`
 * wiring, tested through a REAL SessionManager against a temp workspace
 * (same harness recipe as session-project-guard.test.ts).
 *
 * Covered:
 *  a. plain session branch: the five content dirs (incl. a Chinese-named
 *     file) are copied into the branch dir, the source stays untouched, and
 *     every message-embedded path is remapped to the branch dir where the
 *     file now REALLY exists;
 *  b. project session branch: the same through the project store root
 *     (source and branch both live under project-sessions/<projectId>/);
 *  c. copy trouble never blocks (Q4-A): an armed copy failure still lets
 *     createSession resolve — the branch session file exists, no content
 *     files were copied, the failure only warned;
 *  d. branch preflight failure rolls the branch back: the whole branch dir —
 *     copied content included — is deleted (readdir of the store is back to
 *     the pre-create snapshot).
 *
 * Run per-file:
 * `bun test ./packages/server-core/src/sessions/__tests__/session-branch-files-copy.test.ts`
 */

// Hermetic config root FIRST: CONFIG_DIR is captured at module load, and the
// machine's real ~/.polo-ai (admin-managed default connection) must not leak
// into this fixture — see ./hermetic-config-root.ts.
import './hermetic-config-root.ts'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import type { StoredMessage, StoredSession } from '@polo-ai/shared/sessions'
import {
  SESSION_PATH_TOKEN,
  getSessionFilePath,
  projectSessionStoreRoot,
  readSessionJsonl,
  writeSessionJsonl,
} from '@polo-ai/shared/sessions'
import { isErrorCode } from '@polo-ai/shared/protocol'
import {
  resetProjectContextResolverForTests,
  setProjectContextResolverAdminForTests,
  setProjectContextResolverSpaceReaderForTests,
} from '../../project-members/project-context-resolver'
import {
  resetProductSpaceExecutionRegistryForTests,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'

// ---------------------------------------------------------------------------
// Fix 6c seam: the branch-files module is wrapped BEFORE SessionManager is
// imported, so the manager's `copySessionContentDirsForBranch` binding
// resolves to this delegating wrapper. The REAL function values are captured
// before mock.module — bun patches already-imported modules in place, so a
// namespace spread at factory time would call the wrapper recursively. By
// default the wrapper forwards to the real implementation (cases a/b/d
// exercise the real copy); case c arms a throw.
// ---------------------------------------------------------------------------
import * as branchFilesModule from '../branch-session-files.ts'

const realCopySessionContentDirsForBranch = branchFilesModule.copySessionContentDirsForBranch

const copyCalls: number[] = []
let copyFailure: Error | null = null
mock.module('../branch-session-files.ts', () => ({
  ...branchFilesModule,
  copySessionContentDirsForBranch: async (...args: Parameters<typeof realCopySessionContentDirsForBranch>) => {
    copyCalls.push(args[0].length + args[1].length) // marker: the wrapper was hit
    if (copyFailure) throw copyFailure
    return realCopySessionContentDirsForBranch(...args)
  },
}))

type SessionManagerModule = typeof import('../SessionManager.ts')
const sessionManagerModule: SessionManagerModule = await import('../SessionManager.ts')
const SessionManager = sessionManagerModule.SessionManager
type SessionManager = InstanceType<typeof SessionManager>
const { createManagedSession } = sessionManagerModule

const accountA = 'account-a'
const enterpriseSpaceId = 'space-ent'
const workspaceId = 'ws_branch_copy'
const markdownRel = 'data/md_1219_策划.md'

type ManagedRecord = ReturnType<typeof createManagedSession>

const sessionsOf = (sm: SessionManager) =>
  (sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions

describe('branch content copy wiring (POO-359 fix 6)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }

  const storeRootFor = (projectId?: string | null) =>
    projectId ? projectSessionStoreRoot(tmpRoot, projectId) : tmpRoot

  const sourceDirFor = (input: { projectId?: string; id: string }) =>
    join(storeRootFor(input.projectId), 'sessions', input.id)

  const branchDirFor = (input: { projectId?: string | null; id: string }) =>
    join(storeRootFor(input.projectId), 'sessions', input.id)

  /** Plants the five content dirs with real files (incl. a Chinese-named
   * file and a nested one) under a session dir. */
  function seedContentFiles(sessionDir: string): void {
    writeDataFile(sessionDir, markdownRel, '# 策划')
    writeDataFile(sessionDir, 'data/genui-apps/app1/index.html', '<html>app</html>')
    writeDataFile(sessionDir, 'attachments/图片 一.png', 'png-bytes')
    writeDataFile(sessionDir, 'plans/plan.md', 'plan')
    writeDataFile(sessionDir, 'long_responses/long.txt', 'x'.repeat(100))
    writeDataFile(sessionDir, 'downloads/doc.pdf', 'pdf')
  }

  function writeDataFile(dir: string, rel: string, content: string): void {
    const target = join(dir, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }

  function writeSourceJsonl(input: {
    id: string
    projectId?: string
    projectContext?: { name: string }
    sdkSessionId?: string
  }): void {
    const sourceDir = sourceDirFor(input)
    mkdirSync(dirname(getSessionFilePath(storeRootFor(input.projectId), input.id)), { recursive: true })
    const embeddedPath = join(sourceDir, markdownRel)
    writeSessionJsonl(getSessionFilePath(storeRootFor(input.projectId), input.id), {
      id: input.id,
      workspaceRootPath: storeRootFor(input.projectId),
      name: input.id,
      sessionStatus: 'todo',
      labels: [],
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      accountId: accountA,
      productSpaceId: input.projectId ? enterpriseSpaceId : undefined,
      projectId: input.projectId,
      projectContext: input.projectContext,
      sdkSessionId: input.sdkSessionId,
      messages: [
        { id: 'm1', type: 'user', content: `document at ${embeddedPath}`, timestamp: Date.now() },
        { id: 'm2', type: 'user', content: 'second turn', timestamp: Date.now() },
      ] as unknown as StoredMessage[],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as unknown as StoredSession)
  }

  /** In-memory managed record for the source (RUNTIME-shaped messages). */
  function seedManaged(input: { id: string; projectId?: string; sdkSessionId?: string }): ManagedRecord {
    const sourceDir = sourceDirFor(input)
    const runtimeMessages = [
      { id: 'm1', role: 'user', content: `document at ${join(sourceDir, markdownRel)}`, timestamp: Date.now() },
      { id: 'm2', role: 'user', content: 'second turn', timestamp: Date.now() },
    ] as unknown[]
    const stored = {
      id: input.id,
      workspaceRootPath: storeRootFor(input.projectId),
      name: input.id,
      sessionStatus: 'todo',
      labels: [],
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      accountId: accountA,
      productSpaceId: input.projectId ? enterpriseSpaceId : undefined,
      projectId: input.projectId,
      sdkSessionId: input.sdkSessionId,
      messages: runtimeMessages,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as unknown as StoredSession
    const managed = createManagedSession(stored as never, workspace as never, {
      messagesLoaded: true,
      messages: runtimeMessages as never,
    })
    sessionsOf(sm).set(input.id, managed)
    return managed
  }

  /** The preflight seam: a mock agent so the real backend (provider
   * credentials) is never needed — same recipe as session-project-guard. */
  function stubAgentPreflight(mode: 'ok' | 'boom' | (string & {})): void {
    ;(sm as unknown as { getOrCreateAgent: (m: ManagedRecord) => Promise<unknown> }).getOrCreateAgent = mode === 'ok'
      ? async (m) => {
          ;(m as unknown as { agent: unknown }).agent = { ensureBranchReady: async () => {}, supportsBranching: true }
          return (m as unknown as { agent: unknown }).agent
        }
      : async () => { throw new Error('preflight boom') }
  }

  function seedEnterpriseFence(): void {
    setRuntimeActiveProductSpace(enterpriseSpaceId, 'enterprise')
    setRuntimeActiveProductSpaceAccount(accountA)
    setSyncTrustedProductSpaceAccountId(accountA)
    setTrustedProductSpaceAccountProvider(async () => accountA)
    setProjectContextResolverSpaceReaderForTests(
      (id, spaceId) => id === accountA && spaceId === enterpriseSpaceId
        ? { kind: 'enterprise', enterpriseId: 'ent-branch-copy' }
        : null,
    )
    setProjectContextResolverAdminForTests({
      listProjects: async (organizationEnterpriseId: string) => ({
        contractVersion: 'poo205-contract-r1' as never,
        organizationEnterpriseId,
        projects: [
          {
            id: 'proj-a',
            organizationEnterpriseId: 'ent-branch-copy',
            organizationProductSpaceId: enterpriseSpaceId,
            name: 'Project A',
            purpose: 'ops',
            createdByAccountId: 'owner-1',
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
            myRole: 'member',
            memberCount: 2,
          },
        ],
      }),
    } as never)
  }

  /** Shared assertions: every seeded content file exists in the branch dir
   * with identical bytes, the source is byte-identical to before, and the
   * message-embedded path now names the BRANCH copy (the raw jsonl carries
   * no source-dir spelling; the expanded message names a real file). */
  function expectBranchCopyComplete(input: {
    projectId?: string | null
    sourceId: string
    branchId: string
  }): void {
    const sourceDir = sourceDirFor({ projectId: input.projectId ?? undefined, id: input.sourceId })
    const branchDir = branchDirFor({ projectId: input.projectId, id: input.branchId })
    for (const rel of [markdownRel, 'data/genui-apps/app1/index.html', 'attachments/图片 一.png', 'plans/plan.md', 'long_responses/long.txt', 'downloads/doc.pdf']) {
      const sourceBytes = readFileSync(join(sourceDir, rel))
      expect(readFileSync(join(branchDir, rel))).toEqual(sourceBytes)
    }
    // The source kept its own copy — branching never moves content.
    expect(readFileSync(join(sourceDir, markdownRel), 'utf-8')).toBe('# 策划')

    // Message rewrite: the persisted MESSAGE lines must not carry the SOURCE
    // dir spelling (the header's branchFromSessionPath legitimately names the
    // source session), and the loaded (expanded) message names the branch copy.
    const raw = readFileSync(getSessionFilePath(storeRootFor(input.projectId), input.branchId), 'utf-8')
    const m1Line = raw.split('\n').find(line => line.includes('"id":"m1"'))!
    expect(m1Line).not.toContain(sourceDir)
    expect(m1Line).toContain(SESSION_PATH_TOKEN)
    const stored = readSessionJsonl(getSessionFilePath(storeRootFor(input.projectId), input.branchId))!
    const m1 = stored.messages.find(message => message.id === 'm1') as { content: string } | undefined
    expect(m1?.content).toContain(join(branchDir, markdownRel))
    expect(existsSync(join(branchDir, markdownRel))).toBe(true)
  }

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-branch-copy-'))
    resetProductSpaceExecutionRegistryForTests()
    resetProjectContextResolverForTests()
    copyFailure = null
    workspace = { id: workspaceId, name: 'Branch Copy Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    stubAgentPreflight('ok')
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
    resetProjectContextResolverForTests()
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    resetProductSpaceExecutionRegistryForTests()
  })

  it('a. plain session: content dirs are copied, source untouched, embedded paths remapped (fix 6a)', async () => {
    writeSourceJsonl({ id: 'src-a', sdkSessionId: 'sdk-src-a' })
    seedManaged({ id: 'src-a', sdkSessionId: 'sdk-src-a' })
    seedContentFiles(sourceDirFor({ id: 'src-a' }))
    const callsBefore = copyCalls.length

    const session = await sm.createSession(workspaceId, {
      name: 'plain-branch',
      branchFromSessionId: 'src-a',
      branchFromMessageId: 'm2',
    })

    expect(sessionsOf(sm).get(session.id)).toBeDefined()
    expect(existsSync(getSessionFilePath(tmpRoot, session.id))).toBe(true)
    // The real copy implementation ran exactly once through the wiring.
    expect(copyCalls.length).toBe(callsBefore + 1)
    expectBranchCopyComplete({ sourceId: 'src-a', branchId: session.id })
  })

  it('b. project session: the same through the project store root (fix 6b)', async () => {
    seedEnterpriseFence()
    writeSourceJsonl({ id: 'src-p', projectId: 'proj-a', projectContext: { name: 'Project A' }, sdkSessionId: 'sdk-src-p' })
    seedManaged({ id: 'src-p', projectId: 'proj-a', sdkSessionId: 'sdk-src-p' })
    seedContentFiles(sourceDirFor({ projectId: 'proj-a', id: 'src-p' }))

    const session = await sm.createSession(workspaceId, {
      name: 'project-branch',
      branchFromSessionId: 'src-p',
      branchFromMessageId: 'm2',
    })

    // The branch inherits the source project and lands in ITS store.
    expect(sessionsOf(sm).get(session.id)!.projectId).toBe('proj-a')
    expect(existsSync(getSessionFilePath(storeRootFor('proj-a'), session.id))).toBe(true)
    expect(existsSync(getSessionFilePath(tmpRoot, session.id))).toBe(false)
    expectBranchCopyComplete({ projectId: 'proj-a', sourceId: 'src-p', branchId: session.id })
  })

  it('c. copy trouble never blocks: an armed copy failure still creates the branch (fix 6c, Q4-A)', async () => {
    writeSourceJsonl({ id: 'src-c', sdkSessionId: 'sdk-src-c' })
    seedManaged({ id: 'src-c', sdkSessionId: 'sdk-src-c' })
    seedContentFiles(sourceDirFor({ id: 'src-c' }))
    copyFailure = new Error('copy exploded')

    const session = await sm.createSession(workspaceId, {
      name: 'best-effort-branch',
      branchFromSessionId: 'src-c',
      branchFromMessageId: 'm2',
    })

    // createSession RESOLVED: the branch exists with its session file…
    expect(existsSync(getSessionFilePath(tmpRoot, session.id))).toBe(true)
    expect(sessionsOf(sm).get(session.id)).toBeDefined()
    // …and the wrapped copy really was the entry that threw (no content made it).
    expect(existsSync(join(tmpRoot, 'sessions', session.id, markdownRel))).toBe(false)
  })

  it('d. preflight failure rolls the branch back — the copied content is deleted with it (fix 6d)', async () => {
    writeSourceJsonl({ id: 'src-d', sdkSessionId: 'sdk-src-d' })
    seedManaged({ id: 'src-d', sdkSessionId: 'sdk-src-d' })
    seedContentFiles(sourceDirFor({ id: 'src-d' }))
    stubAgentPreflight('boom')
    const sessionsDir = join(tmpRoot, 'sessions')
    const entriesBefore = readdirSync(sessionsDir).sort()

    let caught: unknown = null
    await sm.createSession(workspaceId, {
      name: 'rollback-branch',
      branchFromSessionId: 'src-d',
      branchFromMessageId: 'm2',
    }).catch(error => { caught = error })

    expect(isErrorCode((caught as { code?: string }).code ?? undefined) || caught instanceof Error).toBe(true)
    expect((caught as Error).message).toContain('Could not create branch')
    // ZERO leftovers: the store holds exactly what it held before — the
    // branch dir (whose content dirs the copy had already populated) is gone.
    expect(readdirSync(sessionsDir).sort()).toEqual(entriesBefore)
    expect(existsSync(join(sourceDirFor({ id: 'src-d' }), markdownRel))).toBe(true)
  })

  it('e. project-session preflight failure leaves NO orphan in the project store (rollback targets the project root)', async () => {
    // POO-359 fix-batch regression: the rollback used to delete via the
    // workspace root, which cannot see `project-sessions/<id>/sessions/` — a
    // failed project branch left its dir (content copies included) behind.
    seedEnterpriseFence()
    writeSourceJsonl({ id: 'src-e', projectId: 'proj-a', projectContext: { name: 'Project A' }, sdkSessionId: 'sdk-src-e' })
    seedManaged({ id: 'src-e', projectId: 'proj-a', sdkSessionId: 'sdk-src-e' })
    seedContentFiles(sourceDirFor({ projectId: 'proj-a', id: 'src-e' }))
    stubAgentPreflight('boom-project')
    const projectSessionsDir = join(projectSessionStoreRoot(tmpRoot, 'proj-a'), 'sessions')
    const entriesBefore = readdirSync(projectSessionsDir).sort()

    let caught: unknown = null
    await sm.createSession(workspaceId, {
      name: 'project-rollback-branch',
      branchFromSessionId: 'src-e',
      branchFromMessageId: 'm2',
    }).catch(error => { caught = error })

    expect((caught as Error).message).toContain('Could not create branch')
    // The PROJECT store is back to exactly its pre-create contents.
    expect(readdirSync(projectSessionsDir).sort()).toEqual(entriesBefore)
  })
})
