/**
 * POO-240 U2 — session-layer mutex around the personal-history migration
 * (P8 steps 1/2/8/9): the busy definition, the two send gates
 * (SESSION_MIGRATING), the queue identity rule, the memory swap-in drain,
 * the conflict/release-failure declaration semantics and the P11 one-shot
 * lossy-resume notice. The pure file operations are covered in
 * personal-history-migration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  pickSessionFields,
  projectSessionStoreRoot,
  readSessionHeader,
  type StoredSession,
} from '@polo-ai/shared/sessions'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { SessionManager, createManagedSession } from './SessionManager.ts'
import { POO240_CWD_KEEP_MARKER } from './personal-history-migration.ts'
import {
  resetProductSpaceExecutionRegistryForTests,
  revokeRuntimeProductSpaceFence,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../runtime/product-space-executions.ts'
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

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'poo240-session-'))
    mkdirSync(join(tmpRoot, 'sessions'), { recursive: true })
    sm = new SessionManager({ workspace: testWorkspace(tmpRoot) })
    resetProductSpaceExecutionRegistryForTests()
    resetAssistantStartReservationsForTests()
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    setRuntimeActiveProductSpace(SPACE_ID)
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  })

  afterEach(async () => {
    sm.setPersonalHistoryMigrationTestHooksForTests(null)
    // Drain pending debounce writes BEFORE removing the workspace — a timer
    // firing after rmSync would ENOENT and land on whichever test runs next.
    await sm.flushAllSessions().catch(() => {})
    revokeRuntimeProductSpaceFence()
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

  function sessionsMap(): Map<string, ManagedSession> {
    return (sm as unknown as { sessions: Map<string, ManagedSession> }).sessions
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
    expect(managed.sessionMigrating).toBe(false)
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
