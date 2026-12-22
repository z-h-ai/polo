import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

const { SessionManager, createManagedSession } = await import('./SessionManager.ts')
const { getSessionFilePath, writeSessionJsonl } = await import('@polo-ai/shared/sessions')
// The marker content is localized at push time (chat.appQuitInterrupted) —
// init the bundled translations exactly like personal-history-migration-session.
const { setupI18n } = await import('@polo-ai/shared/i18n')
setupI18n([])
type StoredSession = import('@polo-ai/shared/sessions').StoredSession
// The merged platform fences the session-event boundary on the committed
// ProductSpace (POO-42) — establish the same runtime space context the
// desktop runtime always has, exactly like cancel-processing-idle-signal.
const { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('../runtime/product-space-executions')
const { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } = await import('../handlers/rpc/trusted-product-space-account')

const TEST_ACCOUNT_ID = 'account-a'
const TEST_SPACE_ID = 'space-personal'
const WORKSPACE_ID = 'ws_test'

// POO-469 — restart backfill for app-quit-interrupted sessions.
// Contract under test (SessionManager.markSessionsInterruptedByAppQuit):
// - each recorded session gets EXACTLY ONE `response_interrupted` info marker
//   with interruptReason 'app-quit' and a non-empty localized summary;
// - the marker is persisted (survives a reload from disk);
// - the record's quit-time `at` becomes the marker timestamp and the returned
//   seam metadata (m5④ — the bell shows WHEN the app quit, not the restart);
// - missing sessions / stale workspace ids are skipped, not fatal;
// - the call is idempotent TAIL-ONLY (M1): a second run never stacks a second
//   marker while the first one is still the LAST message, but an older marker
//   mid-history with fresh turns after it does NOT suppress a new marker;
// - a session whose restore re-armed queued messages / an ARMED answer→resume
//   is skipped (m2): its work will still run after the restart — a TERMINAL
//   (completed) resume is dead state and does NOT suppress (review nit-3);
// - the return value carries the POO-467 bell seam metadata
//   (messageId / at / summary) per marked session;
// - an unreadable history is skipped without throwing.
describe('markSessionsInterruptedByAppQuit (POO-469)', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof import('./SessionManager').SessionManager>
  const seededSessionIds = new Set<string>()

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-appquit-mark-'))
    sm = new SessionManager()
    sm.setEventSink(((() => {})) as never)
    setSyncTrustedProductSpaceAccountId(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpaceAccount(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpace(TEST_SPACE_ID)
    setTrustedProductSpaceAccountProvider(async () => TEST_ACCOUNT_ID)
  })

  afterEach(async () => {
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
    const queue = (sm as unknown as { sessionStorage: { persistenceQueue: { cancel: (id: string) => void } } }).sessionStorage.persistenceQueue
    for (const id of seededSessionIds) {
      try { queue.cancel(id) } catch { /* ignore */ }
    }
    seededSessionIds.clear()
    await new Promise(r => setTimeout(r, 650))
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  afterAll(() => {
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
  })

  function buildWorkspace() {
    return {
      id: WORKSPACE_ID,
      name: 'Test Workspace',
      rootPath: tmpRoot,
      createdAt: Date.now(),
    } as never
  }

  function seedSession(sessionId: string, messages: Array<Record<string, unknown>> = []) {
    const filePath = getSessionFilePath(tmpRoot, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored = {
      id: sessionId,
      workspaceRootPath: tmpRoot,
      name: 'app-quit session',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: messages as unknown as StoredSession['messages'],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as StoredSession
    writeSessionJsonl(filePath, stored)

    const managed = createManagedSession(
      { id: sessionId, name: stored.name, createdAt: stored.createdAt },
      buildWorkspace(),
      { productSpaceId: TEST_SPACE_ID, accountId: TEST_ACCOUNT_ID },
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    seededSessionIds.add(sessionId)
    return managed
  }

  function rawMessages(sessionId: string) {
    return (sm as unknown as { sessions: Map<string, unknown> }).sessions.get(sessionId) as unknown as {
      messages: Array<{ role: string; statusType?: string; interruptReason?: string; content: string; id: string; timestamp: number }>
    }
  }

  // StoredMessage rows are keyed `type` (mapped to `role` by storedToMessage).
  const USER_MSG = { id: 'u-1', type: 'user', content: 'do the thing', timestamp: 1700000000000 }

  it('marks each recorded session with exactly one app-quit interrupted marker', async () => {
    seedSession('quit-mk-1', [USER_MSG])
    seedSession('quit-mk-2', [USER_MSG])

    const quitAt = 1700000010000
    const marked = await sm.markSessionsInterruptedByAppQuit([
      { sessionId: 'quit-mk-1', workspaceId: WORKSPACE_ID, at: quitAt },
      { sessionId: 'quit-mk-2', workspaceId: WORKSPACE_ID, at: quitAt + 5 },
    ])

    expect(marked).toHaveLength(2)
    for (const [index, sessionId] of ['quit-mk-1', 'quit-mk-2'].entries()) {
      const messages = rawMessages(sessionId).messages
      expect(messages).toHaveLength(2)
      const marker = messages[1]!
      expect(marker.role).toBe('info')
      expect(marker.statusType).toBe('response_interrupted')
      expect(marker.interruptReason).toBe('app-quit')
      expect(typeof marker.content).toBe('string')
      expect(marker.content.length).toBeGreaterThan(0)
      expect(messages[0]!.content).toBe('do the thing')
    }
    // The seam metadata travels with the marker.
    expect(marked[0]!.sessionId).toBe('quit-mk-1')
    expect(marked[0]!.messageId).toBe(rawMessages('quit-mk-1').messages[1]!.id)
    expect(marked[0]!.summary).toBe(rawMessages('quit-mk-1').messages[1]!.content)
  })

  it('m5④: the record quit-time `at` becomes the marker timestamp and the seam `at` (not the restart clock)', async () => {
    seedSession('quit-mk-at', [USER_MSG])
    const quitAt = 1700000050000

    const marked = await sm.markSessionsInterruptedByAppQuit([
      { sessionId: 'quit-mk-at', workspaceId: WORKSPACE_ID, at: quitAt },
    ])

    expect(marked).toHaveLength(1)
    expect(marked[0]!.at).toBe(quitAt)
    expect(rawMessages('quit-mk-at').messages[1]!.timestamp).toBe(quitAt)
  })

  it('persists the marker to disk (survives a reload from the jsonl)', async () => {
    seedSession('quit-mk-persist', [USER_MSG])

    const marked = await sm.markSessionsInterruptedByAppQuit([
      { sessionId: 'quit-mk-persist', workspaceId: WORKSPACE_ID },
    ])
    expect(marked).toHaveLength(1)

    const filePath = getSessionFilePath(tmpRoot, 'quit-mk-persist')
    expect(existsSync(filePath)).toBe(true)
    const rawOnDisk = readFileSync(filePath, 'utf-8')
    expect(rawOnDisk).toContain('response_interrupted')
    expect(rawOnDisk).toContain('app-quit')
    expect(rawOnDisk).toContain(marked[0]!.messageId)
  })

  it('skips missing sessions and stale workspace ids without failing the batch', async () => {
    seedSession('quit-mk-live', [USER_MSG])

    const marked = await sm.markSessionsInterruptedByAppQuit([
      { sessionId: 'quit-mk-gone', workspaceId: WORKSPACE_ID },
      { sessionId: 'quit-mk-live', workspaceId: 'ws_stale' },
      { sessionId: 'quit-mk-live', workspaceId: WORKSPACE_ID },
    ])

    expect(marked).toHaveLength(1)
    expect(marked[0]!.sessionId).toBe('quit-mk-live')
    expect(rawMessages('quit-mk-live').messages).toHaveLength(2)
  })

  it('M1: is idempotent while the app-quit marker is still the LAST message', async () => {
    seedSession('quit-mk-idem', [USER_MSG])

    const first = await sm.markSessionsInterruptedByAppQuit([
      { sessionId: 'quit-mk-idem', workspaceId: WORKSPACE_ID },
    ])
    const second = await sm.markSessionsInterruptedByAppQuit([
      { sessionId: 'quit-mk-idem', workspaceId: WORKSPACE_ID },
    ])

    expect(first).toHaveLength(1)
    expect(second).toHaveLength(0)
    expect(rawMessages('quit-mk-idem').messages).toHaveLength(2)
  })

  it('M1: an older marker mid-history with fresh turns after it gets a SECOND marker on the next quit', async () => {
    seedSession('quit-mk-mid', [USER_MSG])

    // First quit → backfill appends the marker.
    const first = await sm.markSessionsInterruptedByAppQuit([
      { sessionId: 'quit-mk-mid', workspaceId: WORKSPACE_ID },
    ])
    expect(first).toHaveLength(1)
    const firstMarkerId = first[0]!.messageId

    // The user kept chatting: a new user turn + its assistant answer landed
    // AFTER the first marker.
    const messages = rawMessages('quit-mk-mid').messages
    messages.push({ id: 'u-2', role: 'user', content: 'next round', timestamp: 1700000100000 })
    messages.push({ id: 'a-2', role: 'assistant', content: 'done with the next round', timestamp: 1700000100001 })

    // Second quit while the new turn was running → a NEW marker must be
    // appended after the newer turns; the old one must not swallow it.
    const second = await sm.markSessionsInterruptedByAppQuit([
      { sessionId: 'quit-mk-mid', workspaceId: WORKSPACE_ID },
    ])

    expect(second).toHaveLength(1)
    expect(second[0]!.messageId).not.toBe(firstMarkerId)
    const after = rawMessages('quit-mk-mid').messages
    expect(after).toHaveLength(5)
    expect(after[1]!.id).toBe(firstMarkerId)
    expect(after[2]!.role).toBe('user')
    expect(after[4]!.statusType).toBe('response_interrupted')
    expect(after[4]!.interruptReason).toBe('app-quit')
    expect(second[0]!.messageId).toBe(after[4]!.id)
  })

  it('m2: skips a session whose restore recovered queued messages (they will still run)', async () => {
    // A user message persisted with isQueued=true is recovered into the
    // messageQueue during the lazy load inside the backfill call itself.
    seedSession('quit-mk-queued', [
      USER_MSG,
      { id: 'u-queued', type: 'user', content: 'queued while running', timestamp: 1700000001000, isQueued: true },
    ])

    const marked = await sm.markSessionsInterruptedByAppQuit([
      { sessionId: 'quit-mk-queued', workspaceId: WORKSPACE_ID },
    ])

    expect(marked).toHaveLength(0)
    const managed = rawMessages('quit-mk-queued') as unknown as { messages: unknown[]; messageQueue: unknown[] }
    // No marker was appended and the recovered queue is intact (it replays
    // after this test's assertions — that is exactly why we skip).
    expect(managed.messages).toHaveLength(2)
    expect(managed.messageQueue).toHaveLength(1)
  })

  it('m2: skips a session with an ARMED (not-yet-completed) answer→resume (its work will still run)', async () => {
    // The m2 guard reads the resume re-armed by the restore. Here the lazy
    // load's OUTPUT is preset in memory (`messagesLoaded` stamped + the
    // loaded history + the ARMED resume) so the backfill's lazy load
    // short-circuits — seeding an ARMED resume on disk would make the restore
    // schedule a real resume execution, which this guard test must not do.
    const managed = seedSession('quit-mk-resume', [USER_MSG])
    ;(managed as unknown as { messagesLoaded: boolean }).messagesLoaded = true
    ;(managed as unknown as { messages: unknown[] }).messages = [
      { id: 'u-1', role: 'user', content: 'do the thing', timestamp: 1700000000000 },
    ]
    ;(managed as unknown as { pendingAgentResume?: unknown }).pendingAgentResume = {
      messageId: 'u-1',
      attempts: 1,
      completed: false,
    }

    const marked = await sm.markSessionsInterruptedByAppQuit([
      { sessionId: 'quit-mk-resume', workspaceId: WORKSPACE_ID },
    ])

    expect(marked).toHaveLength(0)
    const reloaded = rawMessages('quit-mk-resume') as unknown as { messages: unknown[]; pendingAgentResume?: unknown }
    // No marker was appended; the ARMED resume is untouched (its turn will
    // still run after the restart — that is exactly why we skip).
    expect(reloaded.messages).toHaveLength(1)
    expect(reloaded.pendingAgentResume).toBeDefined()
  })

  it('review nit-3: a TERMINAL (completed) answer→resume does NOT skip — the marker is appended', async () => {
    // A persisted TERMINAL resume is dead state: the restore only clears it
    // durably without re-executing the answer turn, so nothing will run after
    // the restart — the 「上次没跑完」 marker must still land.
    const filePath = getSessionFilePath(tmpRoot, 'quit-mk-resume-terminal')
    mkdirSync(dirname(filePath), { recursive: true })
    writeSessionJsonl(filePath, {
      id: 'quit-mk-resume-terminal',
      workspaceRootPath: tmpRoot,
      name: 'app-quit session',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [USER_MSG] as unknown as StoredSession['messages'],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
      pendingAgentResume: { messageId: 'u-1', attempts: 1, completed: true },
    } as StoredSession)
    const managed = createManagedSession(
      { id: 'quit-mk-resume-terminal', name: 'app-quit session', createdAt: Date.now() },
      buildWorkspace(),
      { productSpaceId: TEST_SPACE_ID, accountId: TEST_ACCOUNT_ID },
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set('quit-mk-resume-terminal', managed)
    seededSessionIds.add('quit-mk-resume-terminal')

    const marked = await sm.markSessionsInterruptedByAppQuit([
      { sessionId: 'quit-mk-resume-terminal', workspaceId: WORKSPACE_ID },
    ])

    expect(marked).toHaveLength(1)
    const reloaded = rawMessages('quit-mk-resume-terminal')
    expect(reloaded.messages).toHaveLength(2)
    expect(reloaded.messages[1]!.statusType).toBe('response_interrupted')
    expect(reloaded.messages[1]!.interruptReason).toBe('app-quit')
  })

  it('skips a session whose history is unreadable instead of throwing', async () => {
    seedSession('quit-mk-broken', [USER_MSG])
    // Simulate the X2 unreadable-history state: the jsonl exists but refused
    // to load, so appending + persisting would overwrite real history.
    const managed = rawMessages('quit-mk-broken')
    ;(managed as unknown as { messagesLoadFailed: boolean }).messagesLoadFailed = true
    ;(managed as unknown as { messagesLoaded: boolean }).messagesLoaded = true

    const marked = await sm.markSessionsInterruptedByAppQuit([
      { sessionId: 'quit-mk-broken', workspaceId: WORKSPACE_ID },
    ])

    expect(marked).toHaveLength(0)
    // Nothing was appended to the in-memory history (the disk row stays
    // untouched — persistSession would have refused anyway).
    expect(managed.messages).toHaveLength(0)
  })
})
