/**
 * POO-240 U2 — session-layer mutex around the personal-history migration
 * (P8 steps 1/2/8/9): the busy definition, the two send gates
 * (SESSION_MIGRATING), the queue identity rule, the memory swap-in drain,
 * the conflict/release-failure declaration semantics and the P11 one-shot
 * lossy-resume notice. The pure file operations are covered in
 * personal-history-migration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { appendFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  pickSessionFields,
  projectSessionStoreRoot,
  readSessionHeader,
  type StoredSession,
} from '@polo-ai/shared/sessions'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { disableDiagLog, enableDiagLog, readDiagTail } from '@polo-ai/shared/diagnostics'
import { SessionManager, createManagedSession } from './SessionManager.ts'
import { POO240_CWD_KEEP_MARKER } from './personal-history-migration.ts'
import {
  resetProductSpaceExecutionRegistryForTests,
  revokeRuntimeProductSpaceFence,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../runtime/product-space-executions.ts'
import {
  resetProjectContextResolverForTests,
  setProjectContextResolverAdminForTests,
  setProjectContextResolverSpaceReaderForTests,
} from '../project-members/project-context-resolver'
import type { ProjectMembersAdmin } from '../project-members/admin-client'
import { PROJECT_CONTRACT_VERSION_R2, type ListPersonalProjectsResponse, type PersonalProjectSummary } from '@polo-ai/shared/protocol'

/** An adapter whose every method fails loudly unless stubbed for the harness. */
function unusedResolverAdmin(): ProjectMembersAdmin {
  const boom = () => {
    throw new Error('not used in this harness')
  }
  return {
    listProjects: boom,
    listArchivedProjects: boom,
    archiveProject: boom,
    restoreProject: boom,
    listArchivedPersonalProjects: boom,
    archivePersonalProject: boom,
    restorePersonalProject: boom,
    createProject: boom,
    updateProject: boom,
    listProjectMembers: boom,
    addProjectMembers: boom,
    updateProjectMember: boom,
    removeProjectMember: boom,
    listOrganizationColleagues: boom,
    listProductSpacesR3: boom,
    listPersonalProjects: boom,
    createPersonalProject: boom,
    getPersonalProject: boom,
    updatePersonalProject: boom,
  }
}

/** A minimal r2 row the resolver's personal branch vouches as a member project. */
function resolverProjectRow(id: string): PersonalProjectSummary {
  return {
    id,
    name: '默认项目',
    createdByAccountId: ACCOUNT_ID,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    myRole: 'owner',
    memberCount: 1,
  }
}
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../handlers/rpc/trusted-product-space-account.ts'
import { resetAssistantStartReservationsForTests } from '../runtime/assistant-executions.ts'
import { type Workspace } from '@polo-ai/shared/config'

// The SessionManager-internal managed-record type (not exported; mirrors the
// other session test files).
type ManagedSession = ReturnType<typeof createManagedSession>

const ACCOUNT_ID = 'acct_owner'
const SPACE_ID = 'ps_personal'
const PROJECT_ID = 'prj_default'

setupI18n([])

describe('personal-history migration session layer (POO-240 P8 mutex)', () => {
  let tmpRoot: string
  let sm: SessionManager
  /** Every manager created in the test (incl. restarts) — all drained in afterEach. */
  let managers: SessionManager[]

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'poo240-session-'))
    mkdirSync(join(tmpRoot, 'sessions'), { recursive: true })
    sm = new SessionManager({ workspace: testWorkspace(tmpRoot) })
    managers = [sm]
    resetProductSpaceExecutionRegistryForTests()
    resetAssistantStartReservationsForTests()
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    // U4a: the migration entry now requires the fence to be THIS account's
    // committed PERSONAL space, and re-proves the target through the
    // resolver's personal branch before the first session moves. Reset the
    // resolver FIRST (the reset also clears its test seams), then pin them.
    resetProjectContextResolverForTests()
    setRuntimeActiveProductSpace(SPACE_ID, 'personal')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setProjectContextResolverSpaceReaderForTests((accountId, productSpaceId) =>
      accountId === ACCOUNT_ID && productSpaceId === SPACE_ID ? { kind: 'personal' } : null)
    setProjectContextResolverAdminForTests({
      ...unusedResolverAdmin(),
      listPersonalProjects: async (): Promise<ListPersonalProjectsResponse> => ({
        contractVersion: PROJECT_CONTRACT_VERSION_R2,
        productSpaceId: SPACE_ID,
        // Both candidate targets of this harness (the composite-run-key test
        // drives a second round against `prj_other`) vouch as member projects.
        projects: [resolverProjectRow(PROJECT_ID), resolverProjectRow('prj_other')],
      }),
    })
  })

  afterEach(async () => {
    for (const manager of managers) manager.setPersonalHistoryMigrationTestHooksForTests(null)
    // Drain pending debounce writes BEFORE removing the workspace — a timer
    // firing after rmSync would ENOENT and land on whichever test runs next.
    for (const manager of managers) await manager.flushAllSessions().catch(() => {})
    revokeRuntimeProductSpaceFence()
    resetProjectContextResolverForTests()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  // -------------------------------------------------------------------------
  // fixtures
  // -------------------------------------------------------------------------

  function testWorkspace(rootPath: string): Workspace {
    return { id: 'ws_test', name: 'Test Workspace', slug: 'ws-test', rootPath, createdAt: Date.now() }
  }

  function oldSessionDir(id: string): string {
    return join(tmpRoot, 'sessions', id)
  }

  function oldRecordPath(id: string): string {
    return join(oldSessionDir(id), 'session.jsonl')
  }

  function targetSessionDir(id: string): string {
    return join(projectSessionStoreRoot(tmpRoot, PROJECT_ID), 'sessions', id)
  }

  function targetRecordPath(id: string): string {
    return join(targetSessionDir(id), 'session.jsonl')
  }

  /** Seed the on-disk personal session (rewrite class by default). */
  function seedDiskSession(id: string, opts: {
    sdkCwd?: string
    sdkSessionId?: string
    messages?: Array<Record<string, unknown>>
    /** Extra first-line fields (e.g. pendingAgentResume, goal). */
    headerExtras?: Record<string, unknown>
  } = {}): void {
    const dir = oldSessionDir(id)
    mkdirSync(dir, { recursive: true })
    const header: Record<string, unknown> = {
      id,
      workspaceRootPath: tmpRoot,
      createdAt: 1700000000000,
      lastUsedAt: 1700000000000,
      messageCount: 2,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
      sdkCwd: opts.sdkCwd ?? dir,
      accountId: ACCOUNT_ID,
      productSpaceId: SPACE_ID,
      ...opts.headerExtras,
    }
    if (opts.sdkSessionId !== undefined) header.sdkSessionId = opts.sdkSessionId
    // StoredMessage lines use `type` (the on-disk field); `role` is the runtime shape.
    const messages = opts.messages ?? [
      { id: 'm1', type: 'user', role: 'user', content: 'hello', timestamp: 1 },
      { id: 'm2', type: 'assistant', role: 'assistant', content: 'hi there', timestamp: 2 },
    ]
    const firstLine = JSON.stringify(header).replaceAll(dir, '{{SESSION_PATH}}')
    const tail = messages.map(m => JSON.stringify(m).replaceAll(dir, '{{SESSION_PATH}}')).join('\n') + '\n'
    writeFileSync(oldRecordPath(id), `${firstLine}\n${tail}`, 'utf-8')
  }

  /** Register the in-memory record for an id (metadata only, like startup). */
  function buildManaged(id: string, overrides: Partial<Record<string, unknown>> = {}): ManagedSession {
    const managed = createManagedSession(
      { id, name: `sess ${id}`, accountId: ACCOUNT_ID, productSpaceId: SPACE_ID },
      testWorkspace(tmpRoot) as never,
      { messagesLoaded: true },
    )
    for (const [key, value] of Object.entries(overrides)) {
      ;(managed as unknown as Record<string, unknown>)[key] = value
    }
    ;(sm as unknown as { sessions: Map<string, ManagedSession> }).sessions.set(id, managed)
    return managed
  }

  function sessionsMap(manager: SessionManager = sm): Map<string, ManagedSession> {
    return (manager as unknown as { sessions: Map<string, ManagedSession> }).sessions
  }

  /** "Restart": a NEW manager instance reading the SAME disk (the review's crash-test requirement). */
  function restart(): SessionManager {
    const next = new SessionManager({ workspace: testWorkspace(tmpRoot) })
    managers.push(next)
    ;(next as unknown as { loadSessionsFromDisk(): void }).loadSessionsFromDisk()
    return next
  }

  function registry(): Set<string> {
    return (sm as unknown as { personalHistoryMigrationRegistry: Set<string> }).personalHistoryMigrationRegistry
  }

  function migrate(): Promise<{ ok: boolean; migrated: number; skipped: number; busy: number; conflicts: number; reason?: string }> {
    return sm.migratePersonalHistory({ accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID })
  }

  async function loadMessagesForTest(managed: ManagedSession): Promise<void> {
    await (sm as unknown as { loadMessagesFromDisk(m: ManagedSession): Promise<void> }).loadMessagesFromDisk(managed)
  }

  async function processEventForTest(managed: ManagedSession, event: unknown): Promise<void> {
    await (sm as unknown as { processEvent(m: ManagedSession, e: unknown): Promise<void> }).processEvent(managed, event)
  }

  /** An old-record snapshot the way enqueuePersist would build it. */
  function snapshotOf(managed: ManagedSession): StoredSession {
    return {
      ...pickSessionFields(managed as unknown as Record<string, unknown>),
      workspaceRootPath: tmpRoot, // the OLD root: this is the snapshot that must not resurrect
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as unknown as StoredSession
  }

  function persistenceQueue(): {
    enqueue(s: StoredSession): void
    flush(id: string): Promise<void>
    hasPending(id: string): boolean
  } {
    return (sm as unknown as { sessionStorage: { persistenceQueue: ReturnType<typeof persistenceQueue> } }).sessionStorage.persistenceQueue
  }

  // -------------------------------------------------------------------------
  // busy definition (step 1)
  // -------------------------------------------------------------------------

  it('a session with a turn in flight is recorded busy and left untouched', async () => {
    seedDiskSession('busy-processing')
    const managed = buildManaged('busy-processing', { isProcessing: true })

    const summary = await migrate()

    expect(summary.busy).toBe(1)
    expect(summary.migrated).toBe(0)
    expect(managed.isProcessing).toBe(true)
    expect(managed.sessionMigrating).toBeFalsy()
    expect(existsSync(oldRecordPath('busy-processing'))).toBe(true)
    expect(readJournalState(tmpRoot, 'busy-processing')).toBeNull()
  })

  it('a session with background shells is recorded busy', async () => {
    seedDiskSession('busy-shell')
    buildManaged('busy-shell', {
      backgroundShellCommands: new Map([['shell-1', 'sleep 100']]),
    })

    const summary = await migrate()

    expect(summary.busy).toBe(1)
    expect(summary.migrated).toBe(0)
    expect(existsSync(oldRecordPath('busy-shell'))).toBe(true)
  })

  it('a session with an armed answer→resume is recorded busy', async () => {
    seedDiskSession('busy-resume')
    buildManaged('busy-resume', {
      pendingAgentResume: { messageId: 'm1', attempts: 1 },
    })

    const summary = await migrate()

    expect(summary.busy).toBe(1)
    expect(summary.migrated).toBe(0)
  })

  it('a session with queued messages is recorded busy and nothing moves', async () => {
    seedDiskSession('busy-queue')
    const managed = buildManaged('busy-queue')
    managed.messageQueue.push({ message: 'queued during busy', messageId: 'q1' })

    const summary = await migrate()

    expect(summary.busy).toBe(1)
    expect(managed.messageQueue.length).toBe(1)
    expect(existsSync(oldRecordPath('busy-queue'))).toBe(true)
  })

  // -------------------------------------------------------------------------
  // U4a — the P9 server-side preconditions AT the migration entry
  // -------------------------------------------------------------------------

  it('a call whose runtime fence is not the committed PERSONAL space answers ok:false and touches nothing (U4a P9)', async () => {
    seedDiskSession('fence-gate', { sdkSessionId: 'sdk-1' })
    buildManaged('fence-gate')
    // The committed space is ENTERPRISE: the fence kind comes from Main's
    // verified list, never a caller argument.
    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')

    const summary = await migrate()

    expect(summary).toMatchObject({ ok: false, migrated: 0, skipped: 0, busy: 0, conflicts: 0, reason: 'fence-not-personal-space' })
    expect(existsSync(oldRecordPath('fence-gate'))).toBe(true)
    expect(readJournalState(tmpRoot, 'fence-gate')).toBeNull()
  })

  // U4a review gap (b): the fence precondition refuses EVERY non-matching
  // fence shape, not only the enterprise kind — fail-closed in all of them.

  it('a call with NO runtime fence answers ok:false fence-not-personal-space and touches nothing (U4a P9)', async () => {
    seedDiskSession('fence-none', { sdkSessionId: 'sdk-1' })
    buildManaged('fence-none')
    // No committed space at all: the fence is revoked entirely (the revoke is
    // async — the switch lock must land before the migration reads the fence).
    await revokeRuntimeProductSpaceFence()

    const summary = await migrate()

    expect(summary).toMatchObject({ ok: false, migrated: 0, skipped: 0, busy: 0, conflicts: 0, reason: 'fence-not-personal-space' })
    expect(existsSync(oldRecordPath('fence-none'))).toBe(true)
    expect(readJournalState(tmpRoot, 'fence-none')).toBeNull()
  })

  it('a call whose fence ACCOUNT does not match answers ok:false fence-not-personal-space and touches nothing (U4a P9)', async () => {
    seedDiskSession('fence-account', { sdkSessionId: 'sdk-1' })
    buildManaged('fence-account')
    // Same personal space, but committed under a DIFFERENT account.
    setRuntimeActiveProductSpaceAccount('acct_someone_else')

    const summary = await migrate()

    expect(summary).toMatchObject({ ok: false, migrated: 0, skipped: 0, busy: 0, conflicts: 0, reason: 'fence-not-personal-space' })
    expect(existsSync(oldRecordPath('fence-account'))).toBe(true)
    expect(readJournalState(tmpRoot, 'fence-account')).toBeNull()
  })

  it('a call whose fence SPACE does not match answers ok:false fence-not-personal-space and touches nothing (U4a P9)', async () => {
    seedDiskSession('fence-space', { sdkSessionId: 'sdk-1' })
    buildManaged('fence-space')
    // Same account, but a DIFFERENT committed personal space.
    setRuntimeActiveProductSpace('ps_other_space', 'personal')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)

    const summary = await migrate()

    expect(summary).toMatchObject({ ok: false, migrated: 0, skipped: 0, busy: 0, conflicts: 0, reason: 'fence-not-personal-space' })
    expect(existsSync(oldRecordPath('fence-space'))).toBe(true)
    expect(readJournalState(tmpRoot, 'fence-space')).toBeNull()
  })

  it('a target that no longer re-proves as a member project skips the round (U4a P9: not_member)', async () => {
    seedDiskSession('not-member', { sdkSessionId: 'sdk-1' })
    buildManaged('not-member')
    setProjectContextResolverAdminForTests({
      ...unusedResolverAdmin(),
      listPersonalProjects: async (): Promise<ListPersonalProjectsResponse> => ({
        contractVersion: PROJECT_CONTRACT_VERSION_R2,
        productSpaceId: SPACE_ID,
        projects: [], // the default project is not in the personal list anymore
      }),
    })

    const summary = await migrate()

    expect(summary).toMatchObject({ ok: false, migrated: 0, reason: 'project-context-not-member' })
    expect(existsSync(oldRecordPath('not-member'))).toBe(true)
    expect(readJournalState(tmpRoot, 'not-member')).toBeNull()
  })

  it('an unavailable target re-proof keeps the round retryable (U4a P9: unavailable)', async () => {
    seedDiskSession('resolver-down', { sdkSessionId: 'sdk-1' })
    buildManaged('resolver-down')
    setProjectContextResolverAdminForTests({
      ...unusedResolverAdmin(),
      listPersonalProjects: async () => {
        throw new Error('admin unreachable')
      },
    })

    const summary = await migrate()

    expect(summary).toMatchObject({ ok: false, migrated: 0, reason: 'project-context-unavailable' })
    expect(existsSync(oldRecordPath('resolver-down'))).toBe(true)
    expect(readJournalState(tmpRoot, 'resolver-down')).toBeNull()
  })

  it('a concurrent round with a DIFFERENT project target (composite run keys) records a declared session busy instead of double-migrating', async () => {
    seedDiskSession('ck-busy', { sdkSessionId: 'sdk-1' })
    buildManaged('ck-busy')
    const otherProject = 'prj_other'

    // Round A holds its window between steps 2 and 3 (declaration open,
    // journal not yet written).
    const window = pause()
    sm.setPersonalHistoryMigrationTestHooksForTests({
      afterStep: async (_sessionId, step) => {
        if (step === 2) {
          window.markPaused()
          await window.pauseUntilReleased
        }
      },
    })
    const roundA = migrate()
    await window.paused

    // Round B: same root, different project → a different composite run key,
    // so it runs CONCURRENTLY instead of joining A. The candidate it shares
    // with A must come back busy, not be migrated a second time.
    const roundB = await sm.migratePersonalHistory({ accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: otherProject })
    expect(roundB).toMatchObject({ ok: true, busy: 1, migrated: 0 })
    expect(existsSync(join(projectSessionStoreRoot(tmpRoot, otherProject), 'sessions', 'ck-busy', 'session.jsonl'))).toBe(false)

    window.release()
    const summaryA = await roundA
    expect(summaryA).toMatchObject({ ok: true, migrated: 1, busy: 0 })
    expect(readJournalState(tmpRoot, 'ck-busy')).toBe('done')
  })

  // -------------------------------------------------------------------------
  // send gates — the window
  // -------------------------------------------------------------------------

  it('a send inside the migration window is refused with SESSION_MIGRATING and nothing lands in the old root', async () => {
    seedDiskSession('gate1', { sdkSessionId: 'sdk-1' })
    const managed = buildManaged('gate1')
    const oldRootMessagesBefore = oldRootMessageCount(tmpRoot, 'gate1')

    const window = pause()
    sm.setPersonalHistoryMigrationTestHooksForTests({
      afterStep: async (_sessionId, step) => {
        if (step === 2) {
          window.markPaused()
          await window.pauseUntilReleased
        }
      },
    })

    const migration = migrate()
    await window.paused
    expect(managed.sessionMigrating).toBe(true)

    await expect(sm.sendMessage('gate1', 'during the window')).rejects.toMatchObject({ code: 'SESSION_MIGRATING' })
    // The refusal must not wedge the turn-start reservation (the existing
    // finally returns it).
    expect(managed.turnStartReserved ?? false).toBe(false)
    // Nothing was persisted into the OLD root during the window.
    expect(oldRootMessageCount(tmpRoot, 'gate1')).toBe(oldRootMessagesBefore)

    window.release()
    const summary = await migration
    expect(summary).toMatchObject({ ok: true, migrated: 1, busy: 0 })
    expect(registry().has('gate1')).toBe(false)
    // The LIVE (rebuilt) record is clean; the SWAPPED-OUT record deliberately
    // keeps its marker (U2 review minor 9: a late send holding the old object
    // must be refused loudly, not silently converged).
    expect(sessionsMap().get('gate1')?.sessionMigrating).toBeFalsy()
    expect(managed.sessionMigrating).toBe(true)
  })

  it('a send whose record was swapped out under it is refused loudly (the registry gate), not silently dropped', async () => {
    seedDiskSession('gate2', { sdkSessionId: 'sdk-1' })
    const oldManaged = buildManaged('gate2')

    // Park a lock holder so the send queues behind it while holding the OLD
    // record reference (sendMessage fetched it at entry, synchronously).
    const holdLock = pause()
    void (sm as unknown as {
      withQuestionStateLock(id: string, critical: () => Promise<void>): Promise<void>
    }).withQuestionStateLock('gate2', async () => {
      holdLock.markPaused()
      await holdLock.pauseUntilReleased
    })
    await holdLock.paused

    const send = sm.sendMessage('gate2', 'queued behind the swap')
    send.catch(() => {})
    // Let the send reach the lock queue.
    await new Promise(resolve => setTimeout(resolve, 20))

    // The migration's step-8 swap-in happens now (simulated deterministically):
    // registry entry + replaced map record.
    const swapped = createManagedSession(
      { id: 'gate2', accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      testWorkspace(tmpRoot) as never,
      { messagesLoaded: true },
    )
    sessionsMap().set('gate2', swapped)
    registry().add('gate2')

    holdLock.release()
    await expect(send).rejects.toMatchObject({ code: 'SESSION_MIGRATING' })
    // Not silently converged, not stuck: reservation returned.
    expect(oldManaged.turnStartReserved ?? false).toBe(false)
    registry().delete('gate2')
  })

  it('after the migration completes a send works and lands in the project store; turnStartReserved is free', async () => {
    seedDiskSession('after-migration', { sdkSessionId: 'sdk-1' })
    const managed = buildManaged('after-migration')

    const summary = await migrate()
    expect(summary).toMatchObject({ ok: true, migrated: 1 })

    const rebuilt = sessionsMap().get('after-migration')
    expect(rebuilt).toBeDefined()
    expect(rebuilt).not.toBe(managed)
    expect(rebuilt?.projectId).toBe(PROJECT_ID)
    expect(rebuilt?.sessionMigrating).toBeFalsy()

    // U4a review gap (a): the migrated first line's projectContext is the
    // RESOLVER's snapshot (the beforeEach-pinned `resolverProjectRow`), not a
    // renderer claim — the seeded old header carries none. (Parsed from the
    // raw first line: SessionHeader's listing shape does not re-declare the
    // persisted projectContext field.)
    const firstLine = readFileSync(targetRecordPath('after-migration'), 'utf-8').split('\n')[0]!
    const migratedHeader = JSON.parse(firstLine) as { projectContext?: { name: string; purpose?: string; instructions?: string } }
    expect(migratedHeader.projectContext).toEqual({ name: '默认项目' })

    // A send proceeds: it registers against the fence, persists the user
    // message into the PROJECT store, then fails at agent init in this bare
    // harness — the post-ack rejection is expected.
    await sm.sendMessage('after-migration', 'after migration').catch(error => error)
    const persisted = readFileSync(targetRecordPath('after-migration'), 'utf-8')
    expect(persisted).toContain('after migration')
    expect(rebuilt!.turnStartReserved ?? false).toBe(false)
  })

  it('a queued message is not replayed into the old root during the window; the new record re-enqueues it on cold load', async () => {
    seedDiskSession('queued', {
      sdkSessionId: 'sdk-1',
      messages: [
        { id: 'm1', role: 'user', content: 'first', timestamp: 1 },
        { id: 'q1', type: 'user', role: 'user', content: 'queued while busy', timestamp: 2, isQueued: true },
      ],
    })
    buildManaged('queued')

    const summary = await migrate()
    expect(summary).toMatchObject({ ok: true, migrated: 1 })

    // The migrated project-store record still carries the queued message and
    // the cold load re-enqueues it (queue recovery), nothing lost.
    const persisted = readFileSync(targetRecordPath('queued'), 'utf-8')
    expect(persisted).toContain('queued while busy')
    const rebuilt = sessionsMap().get('queued')!
    await loadMessagesForTest(rebuilt)
    expect(rebuilt.messageQueue.map((entry: { messageId?: string }) => entry.messageId)).toContain('q1')
    // The old root did not resurrect.
    expect(existsSync(oldRecordPath('queued'))).toBe(false)
  })

  // -------------------------------------------------------------------------
  // resume path mutex
  // -------------------------------------------------------------------------

  it('the resume path (journal planned, target already copied) also declares: a windowed send gets SESSION_MIGRATING', async () => {
    seedDiskSession('resume-window', { sdkSessionId: 'sdk-1' })
    buildManaged('resume-window')

    // First round: crash AFTER step 5 — the copy landed but the journal is
    // still `planned`.
    sm.setPersonalHistoryMigrationTestHooksForTests({
      afterStep: (_sessionId, step) => {
        if (step === 5) throw new Error('CRASH')
      },
    })
    const firstSummary = await migrate()
    expect(firstSummary.migrated).toBe(0)
    expect(readJournalState(tmpRoot, 'resume-window')).toBe('planned')
    expect(existsSync(targetRecordPath('resume-window'))).toBe(true)
    expect(registry().has('resume-window')).toBe(false) // the crash released the declaration

    // Second round: the resume must declare the window again.
    const window = pause()
    sm.setPersonalHistoryMigrationTestHooksForTests({
      afterStep: async (_sessionId, step) => {
        if (step === 2) {
          window.markPaused()
          await window.pauseUntilReleased
        }
      },
    })
    const secondRound = migrate()
    await window.paused
    await expect(sm.sendMessage('resume-window', 'during resume')).rejects.toMatchObject({ code: 'SESSION_MIGRATING' })
    window.release()
    const secondSummary = await secondRound
    expect(secondSummary).toMatchObject({ ok: true, migrated: 1 })
  })

  // -------------------------------------------------------------------------
  // queue identity around the swap-in (step 8)
  // -------------------------------------------------------------------------

  it('a snapshot enqueued before the swap-in is cancelled: the old root never resurrects', async () => {
    seedDiskSession('drain-cancel', { sdkSessionId: 'sdk-1' })
    const managed = buildManaged('drain-cancel')

    const window = pause()
    sm.setPersonalHistoryMigrationTestHooksForTests({
      afterStep: async (_sessionId, step) => {
        if (step === 2) {
          // The old record snapshot enters the queue mid-window (pre-swap).
          persistenceQueue().enqueue(snapshotOf(managed))
          window.markPaused()
          await window.pauseUntilReleased
        }
      },
    })

    const migration = migrate()
    await window.paused
    window.release()
    const summary = await migration
    expect(summary).toMatchObject({ ok: true, migrated: 1 })
    // The stale snapshot was dropped by the step-8 cancel — nothing to flush.
    expect(persistenceQueue().hasPending('drain-cancel')).toBe(false)
    expect(existsSync(oldRecordPath('drain-cancel'))).toBe(false)
    expect(existsSync(targetRecordPath('drain-cancel'))).toBe(true)
  })

  it('a snapshot write already in flight at the swap-in is drained BEFORE step 9 deletes the old record', async () => {
    seedDiskSession('drain-inflight', { sdkSessionId: 'sdk-1' })
    const managed = buildManaged('drain-inflight')

    const window = pause()
    let inflightWrite: Promise<void> | null = null
    sm.setPersonalHistoryMigrationTestHooksForTests({
      afterStep: async (_sessionId, step) => {
        if (step === 2) {
          // Enqueue AND start the write now: it is IN FLIGHT when the swap
          // happens and re-materializes the old root record when it lands.
          persistenceQueue().enqueue(snapshotOf(managed))
          inflightWrite = persistenceQueue().flush('drain-inflight')
          window.release()
        }
      },
    })

    const summary = await migrate()
    expect(summary).toMatchObject({ ok: true, migrated: 1 })
    await inflightWrite
    // The write landed during the window, but step 8 drained it and step 9
    // deleted the old record afterwards — no hidden pre-migration copy.
    expect(existsSync(oldRecordPath('drain-inflight'))).toBe(false)
    expect(existsSync(targetRecordPath('drain-inflight'))).toBe(true)
  })

  // -------------------------------------------------------------------------
  // release failure and conflict declaration semantics
  // -------------------------------------------------------------------------

  it('a failed agent release skips the entry but keeps the declaration; the next scan succeeds', async () => {
    seedDiskSession('release-fail', { sdkSessionId: 'sdk-1' })
    const managed = buildManaged('release-fail')
    let disposeShouldThrow = true
    ;(managed as unknown as { agent: unknown }).agent = {
      supportsBranching: true,
      // POO-417: the send path applies the POO-365 turn-source binding
      // (setCurrentTurnInvocationSource) BEFORE the SESSION_MIGRATING gate —
      // a stub without it rejects with TypeError instead of the code under test.
      setCurrentTurnInvocationSource: () => {},
      dispose: () => {
        if (disposeShouldThrow) throw new Error('dispose boom')
      },
    }

    const firstSummary = await migrate()
    expect(firstSummary.migrated).toBe(0)
    // The declaration stays: the window is still exclusive.
    expect(registry().has('release-fail')).toBe(true)
    expect(managed.sessionMigrating).toBe(true)
    await expect(sm.sendMessage('release-fail', 'while stuck')).rejects.toMatchObject({ code: 'SESSION_MIGRATING' })

    // The copy itself already landed (steps 3-7 ran); the old record still
    // exists because step 9 never ran.
    expect(existsSync(oldRecordPath('release-fail'))).toBe(true)
    expect(existsSync(targetRecordPath('release-fail'))).toBe(true)

    // Next scan: the release succeeds and the migration converges.
    disposeShouldThrow = false
    const secondSummary = await migrate()
    expect(secondSummary).toMatchObject({ ok: true, migrated: 1 })
    expect(registry().has('release-fail')).toBe(false)
    expect(existsSync(oldRecordPath('release-fail'))).toBe(false)
  })

  it('the conflict branch also clears the declaration: a conflicted session can send immediately after step 9', async () => {
    seedDiskSession('conflict-clear', { sdkSessionId: 'sdk-1' })
    // Pre-seed the SAME entry on both sides: the legacy copy is kept in place.
    mkdirSync(join(targetSessionDir('conflict-clear'), 'plans'), { recursive: true })
    writeFileSync(join(targetSessionDir('conflict-clear'), 'plans', 'plan.md'), '# target copy', 'utf-8')
    mkdirSync(join(oldSessionDir('conflict-clear'), 'plans'), { recursive: true })
    writeFileSync(join(oldSessionDir('conflict-clear'), 'plans', 'plan.md'), '# old copy', 'utf-8')
    buildManaged('conflict-clear')

    const summary = await migrate()
    expect(summary.conflicts).toBe(1)
    // The declaration cleared on the conflict branch too.
    expect(registry().has('conflict-clear')).toBe(false)
    const rebuilt = sessionsMap().get('conflict-clear')!
    expect(rebuilt.sessionMigrating).toBeFalsy()
    // And a send works right away (it only fails later at agent init).
    await sm.sendMessage('conflict-clear', 'after conflict finalize').catch(error => error)
    expect(readFileSync(targetRecordPath('conflict-clear'), 'utf-8')).toContain('after conflict finalize')
    expect(rebuilt.turnStartReserved ?? false).toBe(false)
  })

  it('the DIVERGED skip (both copies kept for a human) releases the declaration: warn, diag, and the session can send again', async () => {
    seedDiskSession('diverged-live', { sdkSessionId: 'sdk-1' })
    buildManaged('diverged-live')

    // Round 1 dies after step 7: the copy is verified (`copied`), both records
    // exist on disk, the window released on the crash.
    sm.setPersonalHistoryMigrationTestHooksForTests({
      afterStep: (_sessionId, step) => { if (step === 7) throw new Error('CRASH') },
    })
    const first = await migrate()
    expect(first.migrated).toBe(0)
    expect(readJournalState(tmpRoot, 'diverged-live')).toBe('copied')

    // Both sides grow DIFFERENT messages — a genuine fork no rule can resolve.
    appendFileSync(targetRecordPath('diverged-live'),
      JSON.stringify({ id: 'm3', type: 'user', role: 'user', content: 'only in the target', timestamp: 3 }) + '\n', 'utf-8')
    appendFileSync(oldRecordPath('diverged-live'),
      JSON.stringify({ id: 'm4', type: 'user', role: 'user', content: 'only in the old root', timestamp: 4 }) + '\n', 'utf-8')

    // Round 2: the rescan must SKIP (diverged-kept-for-human) — both copies
    // kept, journal untouched — and the declaration must be released.
    // U2 review R3b: the skip must also leave its diag event naming the reason.
    enableDiagLog({ filePath: join(tmpRoot, 'logs', 'diag.log') })
    let second: Awaited<ReturnType<typeof migrate>>
    try {
      second = await migrate()
      expect(second).toMatchObject({ ok: true, migrated: 0, busy: 0, skipped: 1 })
      const divergedEvents = readDiagTail()
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(event => event.event === 'personal_history_migration' && event.reason === 'diverged-kept-for-human')
      expect(divergedEvents).toHaveLength(1)
      expect(divergedEvents[0]).toMatchObject({
        event: 'personal_history_migration',
        migrated: 0,
        skipped: 1,
        busy: 0,
        conflicts: 0,
        reason: 'diverged-kept-for-human',
      })
    } finally {
      disableDiagLog()
    }
    expect(readFileSync(targetRecordPath('diverged-live'), 'utf-8')).toContain('only in the target')
    expect(readFileSync(oldRecordPath('diverged-live'), 'utf-8')).toContain('only in the old root')
    expect(readJournalState(tmpRoot, 'diverged-live')).toBe('copied')

    // The window is closed: the send gate does not refuse, the session can
    // keep working (the send itself fails later at agent init in this harness).
    expect(registry().has('diverged-live')).toBe(false)
    const live = sessionsMap().get('diverged-live')!
    expect(live.sessionMigrating).toBeFalsy()
    await sm.sendMessage('diverged-live', 'sent after divergence').catch(error => error)
    expect(live.turnStartReserved ?? false).toBe(false)
    expect(readFileSync(oldRecordPath('diverged-live'), 'utf-8')).toContain('sent after divergence')
  })

  // -------------------------------------------------------------------------
  // P11 — the one-shot lossy-resume notice
  // -------------------------------------------------------------------------

  it('a resumeNoticePending session gains exactly ONE localized notice on the recovery prompt, then the flag clears', async () => {
    seedDiskSession('notice-once', { sdkSessionId: 'sdk-1' })
    const managed = buildManaged('notice-once', {
      historyMigration: { class: 'rewrite', resumeNoticePending: true },
    })

    await processEventForTest(managed, { type: 'info', message: 'Session expired, restoring context...' })

    const noticeContent = i18n.t('project.historyMigration.lossyResumeNotice')
    expect(typeof noticeContent).toBe('string')
    expect(noticeContent.length).toBeGreaterThan(0)
    expect(managed.messages.filter((m: { content?: string }) => m.content === noticeContent).length).toBe(1)
    // One-shot: the flag cleared, the class stamp kept, and the cleared header persisted.
    expect(managed.historyMigration).toEqual({ class: 'rewrite' })
    const persistedHeader = readSessionHeader(oldRecordPath('notice-once'))
    expect(persistedHeader?.historyMigration).toEqual({ class: 'rewrite' })

    // A second recovery prompt appends nothing.
    await processEventForTest(managed, { type: 'info', message: 'Session expired, restoring context...' })
    expect(managed.messages.filter((m: { content?: string }) => m.content === noticeContent).length).toBe(1)
  })

  it('sessions without the pending flag never gain a notice', async () => {
    seedDiskSession('notice-absent')
    const plain = buildManaged('notice-absent')
    const keepManaged = buildManaged('notice-keep', {
      historyMigration: { class: 'keep' },
    })

    const beforePlain = plain.messages.length
    await processEventForTest(plain, { type: 'info', message: 'Session expired, restoring context...' })
    expect(plain.messages.length).toBe(beforePlain)
    expect(plain.historyMigration).toBeUndefined()

    const beforeKeep = keepManaged.messages.length
    await processEventForTest(keepManaged, { type: 'info', message: 'Session expired, restoring context...' })
    expect(keepManaged.messages.length).toBe(beforeKeep)
    expect(keepManaged.historyMigration).toEqual({ class: 'keep' })
  })

  it('a different info message never triggers the notice', async () => {
    seedDiskSession('notice-other-info')
    const managed = buildManaged('notice-other-info', {
      historyMigration: { class: 'rewrite', resumeNoticePending: true },
    })
    const before = managed.messages.length
    // A transient info that is neither the recovery prompt nor a compaction stamp.
    await processEventForTest(managed, { type: 'info', message: 'Some unrelated info message.' })
    expect(managed.messages.length).toBe(before)
    expect(managed.historyMigration).toEqual({ class: 'rewrite', resumeNoticePending: true })
  })

  // -------------------------------------------------------------------------
  // K class through the session layer: a restart-like flush keeps the old root
  // -------------------------------------------------------------------------

  it('a migrated K-class session still persists sdkCwd pointing at the old root after a restart-like flush', async () => {
    seedDiskSession('k-persist', { sdkSessionId: 'sdk-1' }) // sdkCwd = old dir → token form on disk
    const summary = await migrate()
    expect(summary).toMatchObject({ ok: true, migrated: 1 })
    expect(existsSync(join(oldSessionDir('k-persist'), POO240_CWD_KEEP_MARKER))).toBe(true)

    // "Restart": hydrate a cold record from the project store exactly like
    // startup does, then persist it through the queue and read the header.
    const storage = (sm as unknown as { sessionStorage: { list(root: string): Array<Record<string, unknown>> } }).sessionStorage
    const meta = storage.list(projectSessionStoreRoot(tmpRoot, PROJECT_ID)).find(entry => entry.id === 'k-persist')
    expect(meta).toBeDefined()
    const rebuilt = (sm as unknown as {
      hydrateSessionFromDiskMetadata(meta: unknown, workspace: unknown): ManagedSession
    }).hydrateSessionFromDiskMetadata(meta, testWorkspace(tmpRoot))
    expect(rebuilt.sdkCwd).toBe(oldSessionDir('k-persist'))

    const queue = persistenceQueue()
    queue.enqueue({
      ...pickSessionFields(rebuilt as unknown as Record<string, unknown>),
      id: 'k-persist',
      workspaceRootPath: projectSessionStoreRoot(tmpRoot, PROJECT_ID),
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [{ id: 'm1', role: 'user', content: 'persisted later', timestamp: 9 }],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as unknown as StoredSession)
    await queue.flush('k-persist')
    const header = readSessionHeader(targetRecordPath('k-persist'))
    expect(header?.sdkCwd).toBe(oldSessionDir('k-persist')) // still the old root, not the project store
  })
})

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function readJournalState(root: string, sessionId: string): string | null {
  const path = join(root, '.migrations', 'personal-history-migration', `${sessionId}.json`)
  if (!existsSync(path)) return null
  return (JSON.parse(readFileSync(path, 'utf-8')) as { state?: string }).state ?? null
}

function oldRootMessageCount(root: string, sessionId: string): number {
  const path = join(root, 'sessions', sessionId, 'session.jsonl')
  if (!existsSync(path)) return 0
  const lines = readFileSync(path, 'utf-8').split('\n').filter(Boolean)
  return lines.length - 1 // header + message lines
}

interface DeferredWindow {
  /** Resolves when the hook reached its pause point. */
  paused: Promise<void>
  pauseUntilReleased: Promise<void>
  markPaused: () => void
  release: () => void
}

/** A hand-off pair for pausing the migration inside a hook. */
function pause(): DeferredWindow {
  let markPaused!: () => void
  let release!: () => void
  const paused = new Promise<void>(resolve => { markPaused = resolve })
  const pauseUntilReleased = new Promise<void>(resolve => { release = resolve })
  return { paused, pauseUntilReleased, markPaused, release }
}

// ---------------------------------------------------------------------------
// U2 review repros — ported from the reviewer's scratch files. Every crash
// case crosses a RESTART boundary (a new SessionManager on the same disk).
// ---------------------------------------------------------------------------

describe('personal-history migration U2 review repros (crash → restart → use → rescan)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let managers: SessionManager[]

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'poo240-repro-'))
    mkdirSync(join(tmpRoot, 'sessions'), { recursive: true })
    sm = new SessionManager({ workspace: testWorkspace(tmpRoot) })
    managers = [sm]
    resetProductSpaceExecutionRegistryForTests()
    resetAssistantStartReservationsForTests()
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    // U4a: same entry preconditions — reset the resolver FIRST (it clears its
    // seams), then pin the personal fence + the resolver's personal branch.
    resetProjectContextResolverForTests()
    setRuntimeActiveProductSpace(SPACE_ID, 'personal')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setProjectContextResolverSpaceReaderForTests((accountId, productSpaceId) =>
      accountId === ACCOUNT_ID && productSpaceId === SPACE_ID ? { kind: 'personal' } : null)
    setProjectContextResolverAdminForTests({
      ...unusedResolverAdmin(),
      listPersonalProjects: async (): Promise<ListPersonalProjectsResponse> => ({
        contractVersion: PROJECT_CONTRACT_VERSION_R2,
        productSpaceId: SPACE_ID,
        // Both candidate targets of this harness (the composite-run-key test
        // drives a second round against `prj_other`) vouch as member projects.
        projects: [resolverProjectRow(PROJECT_ID), resolverProjectRow('prj_other')],
      }),
    })
  })

  afterEach(async () => {
    for (const manager of managers) manager.setPersonalHistoryMigrationTestHooksForTests(null)
    for (const manager of managers) await manager.flushAllSessions().catch(() => {})
    revokeRuntimeProductSpaceFence()
    resetProjectContextResolverForTests()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function testWorkspace(rootPath: string): Workspace {
    return { id: 'ws_test', name: 'Test Workspace', slug: 'ws-test', rootPath, createdAt: Date.now() }
  }

  function oldRecordPath(id: string): string {
    return join(tmpRoot, 'sessions', id, 'session.jsonl')
  }

  function targetRecordPath(id: string): string {
    return join(projectSessionStoreRoot(tmpRoot, PROJECT_ID), 'sessions', id, 'session.jsonl')
  }

  function sessionsMap(manager: SessionManager = sm): Map<string, ManagedSession> {
    return (manager as unknown as { sessions: Map<string, ManagedSession> }).sessions
  }

  function restart(): SessionManager {
    const next = new SessionManager({ workspace: testWorkspace(tmpRoot) })
    managers.push(next)
    ;(next as unknown as { loadSessionsFromDisk(): void }).loadSessionsFromDisk()
    return next
  }

  function seedDiskSession(id: string): void {
    const dir = join(tmpRoot, 'sessions', id)
    mkdirSync(dir, { recursive: true })
    const header: Record<string, unknown> = {
      id, workspaceRootPath: tmpRoot, createdAt: 1700000000000, lastUsedAt: 1700000000000, messageCount: 2,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
      sdkCwd: dir, sdkSessionId: 'sdk-1', accountId: ACCOUNT_ID, productSpaceId: SPACE_ID,
    }
    const tail = [
      { id: 'm1', type: 'user', role: 'user', content: 'hello', timestamp: 1 },
      { id: 'm2', type: 'assistant', role: 'assistant', content: 'hi there', timestamp: 2 },
    ].map(m => JSON.stringify(m).replaceAll(dir, '{{SESSION_PATH}}')).join('\n') + '\n'
    writeFileSync(oldRecordPath(id), `${JSON.stringify(header).replaceAll(dir, '{{SESSION_PATH}}')}\n${tail}`, 'utf-8')
  }

  function buildManaged(id: string, overrides: Partial<Record<string, unknown>> = {}): ManagedSession {
    const managed = createManagedSession(
      { id, name: `sess ${id}`, accountId: ACCOUNT_ID, productSpaceId: SPACE_ID },
      testWorkspace(tmpRoot) as never,
      { messagesLoaded: true },
    )
    for (const [key, value] of Object.entries(overrides)) {
      ;(managed as unknown as Record<string, unknown>)[key] = value
    }
    sessionsMap().set(id, managed)
    return managed
  }

  const migrate = (manager: SessionManager = sm) =>
    manager.migratePersonalHistory({ accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID })

  it('e2e (reviewer repro-session): crash after step 7 → restart → the user chats → the rescan KEEPS the new messages', async () => {
    const id = 'e2e'
    seedDiskSession(id)
    ;(sm as unknown as { loadSessionsFromDisk(): void }).loadSessionsFromDisk() // first startup: the legacy record is live
    expect(sessionsMap().get(id)?.projectId).toBeUndefined()

    // Round 1 dies between step 6 and step 9.
    sm.setPersonalHistoryMigrationTestHooksForTests({
      afterStep: (_sessionId, step) => { if (step === 7) throw new Error('CRASH') },
    })
    const first = await migrate()
    sm.setPersonalHistoryMigrationTestHooksForTests(null)
    expect(first.migrated).toBe(0)
    expect(readJournalState(tmpRoot, id)).toBe('copied')
    expect(existsSync(oldRecordPath(id))).toBe(true)

    // "Restart": the project store wins the dedup; the session is live.
    const next = restart()
    const live = sessionsMap(next).get(id)
    expect(live?.projectId).toBe(PROJECT_ID)
    expect(live?.sessionMigrating).toBeFalsy()

    // The user continues the conversation before the next rescan.
    await next.sendMessage(id, 'SENT AFTER THE RESTART').catch(() => {})
    await next.flushAllSessions().catch(() => {})
    expect(readFileSync(targetRecordPath(id), 'utf-8')).toContain('SENT AFTER THE RESTART')

    // Next entry to the space → rescan. The new messages MUST survive.
    const second = await migrate(next)
    expect(second).toMatchObject({ ok: true, migrated: 1 })
    const after = readFileSync(targetRecordPath(id), 'utf-8')
    expect(after).toContain('SENT AFTER THE RESTART')
    expect(existsSync(oldRecordPath(id))).toBe(false)
    expect(readJournalState(tmpRoot, id)).toBe('done')
  }, 30000)

  it('residue (reviewer repro-residue): a live project-store record is NOT torn down by a rescan (M1)', async () => {
    const id = 'residue-live'
    const dir = join(tmpRoot, 'sessions', id)
    mkdirSync(join(dir, 'plans'), { recursive: true })
    const header: Record<string, unknown> = {
      id, workspaceRootPath: tmpRoot, createdAt: 1700000000000, lastUsedAt: 1700000000000, messageCount: 2,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
      sdkCwd: dir, sdkSessionId: 'sdk-1', accountId: ACCOUNT_ID, productSpaceId: SPACE_ID,
    }
    const tail = [
      { id: 'm1', type: 'user', role: 'user', content: 'hello', timestamp: 1 },
      { id: 'm2', type: 'assistant', role: 'assistant', content: 'hi there', timestamp: 2 },
    ].map(m => JSON.stringify(m).replaceAll(dir, '{{SESSION_PATH}}')).join('\n') + '\n'
    writeFileSync(oldRecordPath(id), `${JSON.stringify(header).replaceAll(dir, '{{SESSION_PATH}}')}\n${tail}`, 'utf-8')
    writeFileSync(join(dir, 'plans', 'plan.md'), '# old copy', 'utf-8')
    mkdirSync(join(projectSessionStoreRoot(tmpRoot, PROJECT_ID), 'sessions', id, 'plans'), { recursive: true })
    writeFileSync(join(projectSessionStoreRoot(tmpRoot, PROJECT_ID), 'sessions', id, 'plans', 'plan.md'), '# target copy', 'utf-8')

    ;(sm as unknown as { loadSessionsFromDisk(): void }).loadSessionsFromDisk()
    const first = await migrate()
    expect(first.conflicts).toBe(1) // residue: legacy record gone, journal 'copied', dir kept

    // The Goal is durable on the header, status running.
    const toRec = targetRecordPath(id)
    const text = readFileSync(toRec, 'utf-8')
    const nl = text.indexOf('\n')
    const hdr = JSON.parse(text.slice(0, nl)) as Record<string, unknown>
    hdr.goal = {
      id: 'goal-1', sessionId: id, anchorMessageId: 'm1', objective: 'ship it', supplementMessageIds: [],
      status: 'active', version: 2, runGeneration: 1, elapsedMs: 1000, runningSince: Date.now(), criteria: [], todos: [],
    }
    writeFileSync(toRec, JSON.stringify(hdr) + text.slice(nl), 'utf-8')

    // "Restart" — the session is live from the project store, fully usable.
    const next = restart() // the real restart pauses the goal (legit cold-start recovery)
    await new Promise(resolve => setTimeout(resolve, 30)) // let the async cold-start recovery settle
    const live = sessionsMap(next).get(id)!
    const activeGoal = { ...(live.goal as unknown as Record<string, unknown>), status: 'active', pauseReason: undefined, pauseDetail: undefined, runningSince: Date.now() }
    live.goal = activeGoal as never
    const t2 = readFileSync(toRec, 'utf-8')
    const nl2 = t2.indexOf('\n')
    const h2 = JSON.parse(t2.slice(0, nl2)) as Record<string, unknown>
    h2.goal = activeGoal
    writeFileSync(toRec, JSON.stringify(h2) + t2.slice(nl2), 'utf-8')
    expect(live.projectId).toBe(PROJECT_ID)
    expect(live.isProcessing).toBe(false)

    // The user resumed a Goal on it and the agent is warm (the session is open).
    let disposed = 0
    live.agent = { supportsBranching: true, dispose: () => { disposed++ } } as never
    live.goal = {
      id: 'goal-1', sessionId: id, anchorMessageId: 'm1', objective: 'ship it', supplementMessageIds: [],
      status: 'active', version: 2, runGeneration: 1, elapsedMs: 1000, runningSince: Date.now(), criteria: [], todos: [],
    } as never

    const second = await migrate(next) // next entry to the personal space
    // The residue round converges the remaining entries (the plan.md conflict
    // persists → conflicts 1); what matters here is that the LIVE record was
    // not touched.
    expect(second).toMatchObject({ ok: true, migrated: 0, conflicts: 1 })
    const after = sessionsMap(next).get(id)!
    expect(after).toBe(live) // plan: the rebuild is redundant → SKIP, same object
    expect(disposed).toBe(0) // plan: release only the OLD record's agent
    expect(after.goal?.status).toBe('active') // a rescan must not behave like an app restart
  }, 30000)

  it('terminal (reviewer terminal-resume): a completed pendingAgentResume is not busy — the session migrates and the marker clears (M3)', async () => {
    const id = 'term'
    seedDiskSession(id)
    // Rewrite the header with the TERMINAL marker.
    const raw = readFileSync(oldRecordPath(id), 'utf-8')
    const nl = raw.indexOf('\n')
    const hdr = JSON.parse(raw.slice(0, nl)) as Record<string, unknown>
    hdr.pendingAgentResume = { messageId: 'm2', attempts: 1, invocationSource: 'desktop', completed: true }
    writeFileSync(oldRecordPath(id), JSON.stringify(hdr) + raw.slice(nl), 'utf-8')

    ;(sm as unknown as { loadSessionsFromDisk(): void }).loadSessionsFromDisk()
    const rec = sessionsMap().get(id)!
    expect(rec.messagesLoaded).toBe(false)
    expect(rec.pendingAgentResume).toMatchObject({ completed: true })

    const first = await migrate()
    expect(first).toMatchObject({ ok: true, migrated: 1, busy: 0 }) // a terminal marker must not block its project forever
    // M3: cleared in passing…
    expect(sessionsMap().get('term')!.pendingAgentResume).toBeUndefined()
    // …and the second round is a no-op.
    const second = await migrate()
    expect(second).toMatchObject({ ok: true, migrated: 0, busy: 0 })
  }, 30000)

  it('crash AFTER step 8 → restart → rescan: the live record is not rebuilt again, the old root converges', async () => {
    const id = 'crash8'
    seedDiskSession(id)
    buildManaged(id)
    let disposedFirstRound = 0
    const old = sessionsMap().get(id)!
    old.agent = { supportsBranching: true, dispose: () => { disposedFirstRound++ } } as never

    sm.setPersonalHistoryMigrationTestHooksForTests({
      afterStep: (_sessionId, step) => { if (step === 8) throw new Error('CRASH') },
    })
    const first = await migrate()
    sm.setPersonalHistoryMigrationTestHooksForTests(null)
    expect(first.migrated).toBe(0)
    expect(existsSync(oldRecordPath(id))).toBe(true) // step 9 never ran
    expect(readJournalState(tmpRoot, id)).toBe('copied')
    expect(existsSync(targetRecordPath(id))).toBe(true)

    // Restart: a NEW manager on the SAME disk — the project store wins the dedup.
    const next = restart()
    const live = sessionsMap(next).get(id)!
    expect(live.projectId).toBe(PROJECT_ID)
    let disposedSecondRound = 0
    live.agent = { supportsBranching: true, dispose: () => { disposedSecondRound++ } } as never

    const second = await migrate(next)
    expect(second).toMatchObject({ ok: true, migrated: 1 })
    expect(disposedSecondRound).toBe(0) // M1: the live target record was NOT released/rebuilt
    expect(sessionsMap(next).get(id)).toBe(live) // the same object
    expect(existsSync(oldRecordPath(id))).toBe(false) // the old root converged
    expect(readJournalState(tmpRoot, id)).toBe('done')
    expect(disposedFirstRound).toBe(1) // round 1 legitimately released the OLD record's agent
  }, 30000)

  it('crash AFTER step 9 (registry already cleared) → restart: the next scan is a NO-OP', async () => {
    const id = 'crash9'
    seedDiskSession(id)
    buildManaged(id)
    sm.setPersonalHistoryMigrationTestHooksForTests({
      afterStep: (_sessionId, step) => { if (step === 9) throw new Error('CRASH') },
    })
    const first = await migrate()
    sm.setPersonalHistoryMigrationTestHooksForTests(null)
    expect(first.migrated).toBe(0)
    expect(existsSync(oldRecordPath(id))).toBe(false) // step 9 DID complete on disk
    expect(readJournalState(tmpRoot, id)).toBe('done')

    // Restart: the session hydrates from the project store, fully usable.
    const next = restart()
    expect(sessionsMap(next).get(id)?.projectId).toBe(PROJECT_ID)

    // The second round has NO candidates: nothing moved, nothing counted.
    const second = await migrate(next)
    expect(second).toMatchObject({ ok: true, migrated: 0, skipped: 0, busy: 0, conflicts: 0 })
    expect(existsSync(oldRecordPath(id))).toBe(false)
    expect(readJournalState(tmpRoot, id)).toBe('done')
  }, 30000)

  it('the second run does NOTHING (no candidates after a completed migration)', async () => {
    const id = 'second-run'
    seedDiskSession(id)
    buildManaged(id)
    const first = await migrate()
    expect(first).toMatchObject({ ok: true, migrated: 1 })
    const targetBefore = readFileSync(targetRecordPath(id), 'utf-8')

    const second = await migrate()
    expect(second).toMatchObject({ ok: true, migrated: 0, skipped: 0, busy: 0, conflicts: 0 })
    expect(readFileSync(targetRecordPath(id), 'utf-8')).toBe(targetBefore) // byte-identical
  }, 30000)

  it('a delete inside the window removes the target copy; nothing resurrects (review minor 8)', async () => {
    const id = 'del-window'
    seedDiskSession(id)
    const managed = buildManaged(id)
    const window = pause()
    sm.setPersonalHistoryMigrationTestHooksForTests({
      afterStep: async (_sessionId, step) => {
        if (step === 7) {
          // The user deletes the session mid-window (the declaration already
          // won the lock; the delete's cleanup runs on the OLD record).
          sessionsMap().delete(id)
          ;(sm as unknown as { deleteSessionStores(m: unknown): void }).deleteSessionStores(managed)
          window.markPaused()
          await window.pauseUntilReleased
        }
      },
    })

    const summary = await migrate()
    window.release()
    expect(summary.migrated).toBe(0)
    expect(existsSync(oldRecordPath(id))).toBe(false) // the delete removed the legacy store
    expect(existsSync(targetRecordPath(id))).toBe(false) // and the TARGET copy — no ghost
    expect(readJournalState(tmpRoot, id)).toBeNull() // the step-8 cleanup removed the journal

    const second = await migrate()
    expect(second).toMatchObject({ ok: true, migrated: 0 }) // no resurrection on the next scan
  }, 30000)

  it('a mid-window DELETE (map entry only) stops the swap-in from resurrecting; target + journal are cleaned (review minor 8)', async () => {
    const id = 'del-map'
    seedDiskSession(id)
    buildManaged(id)
    sm.setPersonalHistoryMigrationTestHooksForTests({
      afterStep: async (_sessionId, step) => {
        if (step === 7) sessionsMap().delete(id) // the declaration lost the record mid-window
      },
    })

    const summary = await migrate()
    expect(summary.migrated).toBe(0)
    expect(existsSync(targetRecordPath(id))).toBe(false) // the ghost copy was cleaned up
    expect(readJournalState(tmpRoot, id)).toBeNull() // and the journal with it
    expect(existsSync(oldRecordPath(id))).toBe(true) // the legacy root was untouched by THIS simulation

    // The next scan re-migrates the session from scratch (still eligible).
    sm.setPersonalHistoryMigrationTestHooksForTests(null)
    const second = await migrate()
    expect(second).toMatchObject({ ok: true, migrated: 1 })
  }, 30000)

  it('a send holding the SWAPPED-OUT record is refused loudly even after the registry cleared (review minor 9)', async () => {
    const id = 'gate2-marker'
    seedDiskSession(id)
    const oldManaged = buildManaged(id)

    // Park a lock holder so the send queues while holding the OLD reference.
    const holdLock = pause()
    void (sm as unknown as {
      withQuestionStateLock(id: string, critical: () => Promise<void>): Promise<void>
    }).withQuestionStateLock(id, async () => {
      holdLock.markPaused()
      await holdLock.pauseUntilReleased
    })
    await holdLock.paused

    const send = sm.sendMessage(id, 'queued behind the swap')
    send.catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 20))

    // The migration completed long since: the registry is EMPTY, the map holds
    // a rebuilt record, and the swapped-out object keeps its marker (what
    // step 9 now deliberately leaves behind).
    const swapped = createManagedSession(
      { id, accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      testWorkspace(tmpRoot) as never,
      { messagesLoaded: true },
    )
    sessionsMap().set(id, swapped)
    oldManaged.sessionMigrating = true

    holdLock.release()
    await expect(send).rejects.toMatchObject({ code: 'SESSION_MIGRATING' }) // LOUD, not a silent convergence
    expect(oldManaged.turnStartReserved ?? false).toBe(false)
  }, 30000)

  it('a question CANCEL commit inside the window is refused with SESSION_MIGRATING (review minor 1)', async () => {
    const id = 'gate-cancel'
    seedDiskSession(id)
    const managed = buildManaged(id)
    managed.sessionMigrating = true

    await expect(sm.respondToQuestion(id, { action: 'cancel', requestId: 'q-1' } as never))
      .rejects.toMatchObject({ code: 'SESSION_MIGRATING' })
    // Nothing was written: the pending state is intact and no message landed.
    expect(managed.messages.length).toBe(0)
  }, 30000)

  it('a question ANSWER commit inside the window is refused with SESSION_MIGRATING (review minor 1)', async () => {
    const id = 'gate-answer'
    seedDiskSession(id)
    const managed = buildManaged(id)
    managed.sessionMigrating = true

    await expect(sm.respondToQuestion(id, {
      action: 'answer',
      response: { requestId: 'q-1', answers: [] },
    } as never)).rejects.toMatchObject({ code: 'SESSION_MIGRATING' })
    expect(managed.messages.length).toBe(0)
    expect(managed.pendingAgentResume).toBeUndefined() // no resume was armed either
  }, 30000)

  it('a Goal notice append inside the window is refused with SESSION_MIGRATING (review minor 1)', async () => {
    const id = 'gate-goal'
    seedDiskSession(id)
    const managed = buildManaged(id)
    managed.sessionMigrating = true

    const appendGoalNotice = (sm as unknown as {
      appendGoalNotice(id: string, content: string): Promise<string>
    }).appendGoalNotice.bind(sm)
    await expect(appendGoalNotice(id, 'goal notice')).rejects.toMatchObject({ code: 'SESSION_MIGRATING' })
    expect(managed.messages.length).toBe(0)
  }, 30000)

  // POO-240 U4a (U2 review R1): the three same-id in-place record writes get
  // the same migration-window gate as the send/answer/Goal-notice commits.

  it('an in-place message content edit inside the window is refused with SESSION_MIGRATING (review R1)', () => {
    const id = 'gate-content-edit'
    seedDiskSession(id)
    const managed = buildManaged(id)
    managed.sessionMigrating = true

    try {
      sm.updateMessageContent(id, 'm1', 'edited inside the window')
      expect.unreachable()
    } catch (error) {
      expect((error as { code?: string }).code).toBe('SESSION_MIGRATING')
    }
    // Nothing was written in memory; the disk copy still says hello.
    const line = readFileSync(oldRecordPath(id), 'utf-8').split('\n').find(l => l.includes('"m1"'))
    expect(line).toContain('hello')
  }, 30000)

  it('a message annotation add inside the window is refused with SESSION_MIGRATING (review R1)', () => {
    const id = 'gate-annotation-add'
    seedDiskSession(id)
    const managed = buildManaged(id)
    managed.sessionMigrating = true

    const annotation = {
      id: 'anno-1',
      schemaVersion: 1,
      target: {
        selectors: [{ type: 'textQuote', exact: 'hello' }],
        source: { sessionId: id, messageId: 'm1' },
      },
    } as unknown as Parameters<SessionManager['addMessageAnnotation']>[2]
    expect(() => sm.addMessageAnnotation(id, 'm1', annotation)).toThrow()
    try {
      sm.addMessageAnnotation(id, 'm1', annotation)
      expect.unreachable()
    } catch (error) {
      expect((error as { code?: string }).code).toBe('SESSION_MIGRATING')
    }
    expect(managed.messages.every((m: { annotations?: unknown[] }) => !m.annotations?.length)).toBe(true)
  }, 30000)

  it('a message annotation remove inside the window is refused with SESSION_MIGRATING (review R1)', () => {
    const id = 'gate-annotation-remove'
    seedDiskSession(id)
    const managed = buildManaged(id, {
      messages: [
        { id: 'm1', type: 'user', role: 'user', content: 'hello', timestamp: 1, annotations: [{ id: 'anno-1' }] },
        { id: 'm2', type: 'assistant', role: 'assistant', content: 'hi there', timestamp: 2 },
      ],
    })
    managed.sessionMigrating = true

    expect(() => sm.removeMessageAnnotation(id, 'm1', 'anno-1')).toThrow()
    try {
      sm.removeMessageAnnotation(id, 'm1', 'anno-1')
      expect.unreachable()
    } catch (error) {
      expect((error as { code?: string }).code).toBe('SESSION_MIGRATING')
    }
    const first = managed.messages[0] as { annotations?: Array<{ id: string }> }
    expect(first.annotations).toEqual([{ id: 'anno-1' }])
  }, 30000)

  it('a message annotation patch inside the window is refused with SESSION_MIGRATING (review R1)', () => {
    const id = 'gate-annotation-patch'
    seedDiskSession(id)
    const managed = buildManaged(id, {
      messages: [
        { id: 'm1', type: 'user', role: 'user', content: 'hello', timestamp: 1, annotations: [{ id: 'anno-1' }] },
        { id: 'm2', type: 'assistant', role: 'assistant', content: 'hi there', timestamp: 2 },
      ],
    })
    managed.sessionMigrating = true

    const patch = { status: 'resolved' } as unknown as Parameters<SessionManager['updateMessageAnnotation']>[3]
    try {
      sm.updateMessageAnnotation(id, 'm1', 'anno-1', patch)
      expect.unreachable()
    } catch (error) {
      expect((error as { code?: string }).code).toBe('SESSION_MIGRATING')
    }
    // Nothing was written: content and annotations are unchanged.
    const first = managed.messages[0] as { content: string; annotations?: Array<{ id: string; status?: string }> }
    expect(first.content).toBe('hello')
    expect(first.annotations).toEqual([{ id: 'anno-1' }])
  }, 30000)

  it('the lossy-resume notice rides the emit/assertCurrent path (review minor 10)', async () => {
    const id = 'notice-emit'
    seedDiskSession(id)
    const managed = buildManaged(id, {
      historyMigration: { class: 'rewrite', resumeNoticePending: true },
    })

    await processEventForTest(sm, managed, { type: 'info', message: 'Session expired, restoring context...' })
    const noticeContent = i18n.t('project.historyMigration.lossyResumeNotice')
    expect(managed.messages.filter((m: { content?: string }) => m.content === noticeContent).length).toBe(1)
    expect(managed.historyMigration).toEqual({ class: 'rewrite' })
  }, 30000)
})

// Helper used by the reviewer-port describe above (re-exported through the
// closure for readability): processes one agent event through the private
// processEvent, exactly like the existing notice tests.
async function processEventForTest(manager: SessionManager, managed: ManagedSession, event: unknown): Promise<void> {
  await (manager as unknown as { processEvent(m: ManagedSession, e: unknown): Promise<void> }).processEvent(managed, event)
}

// ---------------------------------------------------------------------------
// U2 review M2 — the rescan must not be quadratic. Ported from the reviewer's
// perf.test.ts量法, but WITH in-memory records (the full step-8 path): the
// quadratic build cost 70.9s for 500 sessions; skipping step 8 cost 2.8s.
// The bound below separates the two with margin on both sides.
// ---------------------------------------------------------------------------

describe('personal-history migration rescan cost (POO-240 U2 review M2)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let managers: SessionManager[]

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'poo240-perf-'))
    mkdirSync(join(tmpRoot, 'sessions'), { recursive: true })
    sm = new SessionManager({ workspace: testWorkspace(tmpRoot) })
    managers = [sm]
    resetProductSpaceExecutionRegistryForTests()
    resetAssistantStartReservationsForTests()
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    // U4a: the entry preconditions apply here too (personal fence + resolver);
    // reset the resolver FIRST — the reset also clears its test seams.
    resetProjectContextResolverForTests()
    setRuntimeActiveProductSpace(SPACE_ID, 'personal')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setProjectContextResolverSpaceReaderForTests((accountId, productSpaceId) =>
      accountId === ACCOUNT_ID && productSpaceId === SPACE_ID ? { kind: 'personal' } : null)
    setProjectContextResolverAdminForTests({
      ...unusedResolverAdmin(),
      listPersonalProjects: async (): Promise<ListPersonalProjectsResponse> => ({
        contractVersion: PROJECT_CONTRACT_VERSION_R2,
        productSpaceId: SPACE_ID,
        projects: [{
          id: PROJECT_ID,
          name: '默认项目',
          createdByAccountId: ACCOUNT_ID,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
          myRole: 'owner',
          memberCount: 1,
        }],
      }),
    })
  })

  afterEach(async () => {
    for (const manager of managers) manager.setPersonalHistoryMigrationTestHooksForTests(null)
    for (const manager of managers) await manager.flushAllSessions().catch(() => {})
    revokeRuntimeProductSpaceFence()
    resetProjectContextResolverForTests()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function testWorkspace(rootPath: string): Workspace {
    return { id: 'ws_test', name: 'Test Workspace', slug: 'ws-test', rootPath, createdAt: Date.now() }
  }

  function seedLegacySessions(n: number): void {
    for (let i = 0; i < n; i++) {
      const id = `perf-${i}`
      const dir = join(tmpRoot, 'sessions', id)
      mkdirSync(dir, { recursive: true })
      const header = {
        id, workspaceRootPath: tmpRoot, createdAt: 1700000000000 + i, lastUsedAt: 1700000000000 + i, messageCount: 2,
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
        sdkCwd: '/Users/someone/elsewhere', sdkSessionId: `sdk-${i}`,
        accountId: ACCOUNT_ID, productSpaceId: SPACE_ID,
      }
      const tail = [
        JSON.stringify({ id: 'm1', type: 'user', role: 'user', content: 'hello', timestamp: 1 }),
        JSON.stringify({ id: 'm2', type: 'assistant', role: 'assistant', content: 'hi there', timestamp: 2 }),
      ].join('\n') + '\n'
      writeFileSync(join(dir, 'session.jsonl'), `${JSON.stringify(header)}\n${tail}`, 'utf-8')
    }
  }

  for (const n of [200, 500]) {
    it(`N=${n} sessions WITH step 8 stay in the linear ballpark (U2 review M2)`, async () => {
      seedLegacySessions(n)
      ;(sm as unknown as { loadSessionsFromDisk(): void }).loadSessionsFromDisk() // every record in memory → step 8 runs

      const startedAt = performance.now()
      const summary = await sm.migratePersonalHistory({ accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID })
      const elapsedMs = performance.now() - startedAt
      const perSessionMs = elapsedMs / n
      // eslint-disable-next-line no-console
      console.log(`PERF N=${n} migrated=${summary.migrated} ms=${elapsedMs.toFixed(0)} ms/session=${perSessionMs.toFixed(1)}`)
      expect(summary.migrated).toBe(n)
      // Linear ≈ 6-10 ms/session (the reviewer measured 5.6 ms/session for the
      // step-8-skipped 500); the quadratic build was ≈ 142 ms/session.
      expect(perSessionMs).toBeLessThan(60)
    }, 240000)
  }
})
