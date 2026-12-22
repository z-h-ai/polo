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
// - missing sessions / stale workspace ids are skipped, not fatal;
// - the call is idempotent (a second run never stacks a second marker);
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

  const USER_MSG = { id: 'u-1', role: 'user', content: 'do the thing', timestamp: 1700000000000 }

  it('marks each recorded session with exactly one app-quit interrupted marker', async () => {
    seedSession('quit-mk-1', [USER_MSG])
    seedSession('quit-mk-2', [USER_MSG])

    const marked = await sm.markSessionsInterruptedByAppQuit([
      { sessionId: 'quit-mk-1', workspaceId: WORKSPACE_ID },
      { sessionId: 'quit-mk-2', workspaceId: WORKSPACE_ID },
    ])

    expect(marked).toHaveLength(2)
    for (const sessionId of ['quit-mk-1', 'quit-mk-2']) {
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
    expect(marked[0]!.at).toBe(rawMessages('quit-mk-1').messages[1]!.timestamp)
    expect(marked[0]!.summary).toBe(rawMessages('quit-mk-1').messages[1]!.content)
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

  it('is idempotent: a repeated backfill never stacks a second marker', async () => {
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
