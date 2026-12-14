import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

const { SessionManager, createManagedSession } = await import('./SessionManager.ts')
const { getSessionFilePath, writeSessionJsonl } = await import('@polo-ai/shared/sessions')
type StoredSession = import('@polo-ai/shared/sessions').StoredSession
const { buildQuestionFixtures } = await import('./request-user-input-fixtures.ts')
// The merged platform fences the session-event boundary on the committed
// ProductSpace (POO-42): events are delivered only while the session's
// space is the active one. Establish the same runtime space context the
// desktop runtime always has, and bind seeded sessions to it.
const { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('../runtime/product-space-executions')
const { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } = await import('../handlers/rpc/trusted-product-space-account')

const TEST_ACCOUNT_ID = 'account-a'
const TEST_SPACE_ID = 'space-personal'

// POO-362: cancelProcessing is the renderer's Stop button / double-Esc entry.
// On a session the server already considers idle it used to return WITHOUT
// any event, so a renderer stuck on「工作中」(e.g. after a skip settlement
// record) stayed stuck until the stale-session watchdog. Contract under test:
// - idle + no pending question + NOT silent → exactly one bare `interrupted`
//   (no message, no queuedMessages), nothing else mutated or flagged
// - silent stop stays silent
// - idle with a pending question → only question_resolved (no interrupted)
// - the skip path (respondToQuestion cancel) broadcasts the accepted
//   user_message carrying questionResolution + question_resolved, and never
//   a `complete`/`interrupted` — the renderer's root-cause fix keys on that
//   marker, so removing it must turn the last test red.
describe('cancelProcessing idle signal (POO-362)', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof import('./SessionManager').SessionManager>
  let events: Array<Record<string, unknown>>
  const seededSessionIds = new Set<string>()

  const { makeQuestionRequest } = buildQuestionFixtures()

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-cancel-idle-'))
    sm = new SessionManager()
    events = []
    setSyncTrustedProductSpaceAccountId(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpaceAccount(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpace(TEST_SPACE_ID)
    setTrustedProductSpaceAccountProvider(async () => TEST_ACCOUNT_ID)
    sm.setEventSink(((_channel: string, _target: unknown, event: Record<string, unknown>) => {
      events.push(event)
    }) as never)
  })

  afterEach(async () => {
    // NOTE: the runtime ProductSpace fence is intentionally NOT reset here
    // (same policy as request-user-input-faults.test.ts) — it is reset in
    // afterAll once every in-flight debounce write has drained.
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
    // Cancel every pending debounced persistence write and give any
    // already-in-flight write time to finish BEFORE deleting the tmpRoot —
    // otherwise the write fires after rmSync and surfaces as an unhandled
    // ENOENT rejection attributed to the NEXT test.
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
      id: 'ws_test',
      name: 'Test Workspace',
      rootPath: tmpRoot,
      createdAt: Date.now(),
    } as never
  }

  function seedSession(
    sessionId: string,
    opts: {
      pendingQuestion?: ReturnType<typeof makeQuestionRequest>
      isProcessing?: boolean
      messages?: Array<Record<string, unknown>>
    } = {},
  ) {
    const filePath = getSessionFilePath(tmpRoot, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored = {
      id: sessionId,
      workspaceRootPath: tmpRoot,
      name: 'idle-cancel session',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: (opts.messages ?? []) as unknown as StoredSession['messages'],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
      ...(opts.pendingQuestion ? { pendingQuestion: opts.pendingQuestion } : {}),
    } as StoredSession
    writeSessionJsonl(filePath, stored)

    const managed = createManagedSession(
      { id: sessionId, name: stored.name, createdAt: stored.createdAt },
      buildWorkspace(),
      { productSpaceId: TEST_SPACE_ID, accountId: TEST_ACCOUNT_ID },
    )
    ;(managed as unknown as { isProcessing: boolean }).isProcessing = opts.isProcessing ?? false
    if (opts.pendingQuestion) {
      ;(managed as unknown as { pendingQuestion: unknown }).pendingQuestion = opts.pendingQuestion
    }
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    seededSessionIds.add(sessionId)
    return managed
  }

  function getManagedRaw(sessionId: string) {
    return (sm as unknown as { sessions: Map<string, unknown> }).sessions.get(sessionId) as unknown as {
      messages: Array<Record<string, unknown>>
      wasInterrupted?: boolean
      stopRequested?: boolean
      pendingQuestion?: { requestId: string }
    }
  }

  it('a non-silent stop on an idle session answers with exactly one bare interrupted and mutates nothing', async () => {
    seedSession('idle-sig-1', { isProcessing: false, messages: [{ id: 'u-1', role: 'user', content: 'hi', timestamp: Date.now() }] })
    // Review P3: messages are lazy-loaded — force the load so the
    // length assertion below actually observes the seeded row (1 → 1),
    // not two empty arrays.
    await (sm as unknown as { ensureMessagesLoaded: (m: unknown) => Promise<void> })
      .ensureMessagesLoaded(getManagedRaw('idle-sig-1'))
    const before = getManagedRaw('idle-sig-1')
    expect(before.messages).toHaveLength(1)

    await sm.cancelProcessing('idle-sig-1', false)

    // The exact event shape matters: no `message` (which would drop an
    // 「回复已中断」marker in the renderer) and no `queuedMessages` (which
    // would trigger restore_input).
    expect(events).toEqual([{ type: 'interrupted', sessionId: 'idle-sig-1' }])
    // An idle stop must not touch messages or arm the interruption/stop
    // flags — those belong to the real processing-cancel path only.
    expect(getManagedRaw('idle-sig-1').messages).toHaveLength(before.messages.length)
    expect(getManagedRaw('idle-sig-1').wasInterrupted).not.toBe(true)
    expect(getManagedRaw('idle-sig-1').stopRequested).not.toBe(true)
  })

  it('a silent stop on an idle session stays silent', async () => {
    seedSession('idle-sig-2', { isProcessing: false })

    await sm.cancelProcessing('idle-sig-2', true)

    expect(events).toEqual([])
  })

  it('a stop on an idle session with a pending question resolves the question only (no interrupted)', async () => {
    const request = makeQuestionRequest('idle-sig-3')
    seedSession('idle-sig-3', { isProcessing: false, pendingQuestion: request })

    await sm.cancelProcessing('idle-sig-3', false)

    const resolved = events.filter(e => e.type === 'question_resolved')
    expect(resolved).toHaveLength(1)
    expect(resolved[0]).toMatchObject({ sessionId: 'idle-sig-3', requestId: request.requestId, action: 'cancel' })
    expect(events.filter(e => e.type === 'interrupted')).toEqual([])
  })

  it('skip via respondToQuestion broadcasts the questionResolution record and no terminal session event (cross-layer contract)', async () => {
    const request = makeQuestionRequest('idle-sig-4')
    seedSession('idle-sig-4', { isProcessing: false, pendingQuestion: request })

    const result = await sm.respondToQuestion('idle-sig-4', { action: 'cancel', requestId: request.requestId })
    expect(result).toEqual({ status: 'cancelled' })

    // The renderer's POO-362 fix keeps isProcessing on this record — the
    // marker below IS the contract; deleting it must fail this test.
    const userMessages = events.filter(e => e.type === 'user_message')
    expect(userMessages).toHaveLength(1)
    expect((userMessages[0] as { status?: string }).status).toBe('accepted')
    expect((userMessages[0] as { message?: { questionResolution?: unknown } }).message?.questionResolution)
      .toEqual({ action: 'cancel', requestId: request.requestId })
    // No turn follows a skip: neither a completion nor an interrupted may
    // ride along — the bare interrupted only answers an explicit user stop.
    expect(events.filter(e => e.type === 'complete' || e.type === 'interrupted')).toEqual([])
  })
})
