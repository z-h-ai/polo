import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

const { SessionManager, createManagedSession } = await import('./SessionManager.ts')
const { getSessionFilePath, writeSessionJsonl } = await import('@polo-ai/shared/sessions')
type StoredSession = import('@polo-ai/shared/sessions').StoredSession
// Same runtime space context as cancel-processing-delta-order.test.ts (the
// session-event boundary is fenced on the committed ProductSpace, POO-42).
const { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('../runtime/product-space-executions')
const { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } = await import('../handlers/rpc/trusted-product-space-account')

const TEST_ACCOUNT_ID = 'account-title'
const TEST_SPACE_ID = 'space-title'

// POO-439: the AI title must NOT be generated at send time (it raced the
// first token for the model and the billing admission slot). sendMessage now
// only REGISTERS the pending generation (managed.pendingTitleGeneration);
// the first streamed text of the turn consumes it, and a turn that never
// streams text consumes it at processing stop. Exactly once per turn.
describe('deferred title generation timing (POO-439)', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof import('./SessionManager').SessionManager>
  let generateTitle: { mock: { calls: unknown[][] } }
  const seededSessionIds = new Set<string>()

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-pending-title-'))
    sm = new SessionManager()
    setSyncTrustedProductSpaceAccountId(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpaceAccount(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpace(TEST_SPACE_ID)
    setTrustedProductSpaceAccountProvider(async () => TEST_ACCOUNT_ID)
    sm.setEventSink(((_channel: string, _target: unknown, _event: Record<string, unknown>) => {}) as never)
    // The timing contract is about WHEN generateTitle fires; its body (agent
    // polling, temporary headless agents) is out of scope here.
    const spy = jest.spyOn(
      sm as unknown as { generateTitle: (managed: unknown, userMessage: string) => Promise<null> },
      'generateTitle',
    ).mockImplementation(() => Promise.resolve(null))
    generateTitle = spy as unknown as { mock: { calls: unknown[][] } }
  })

  afterEach(async () => {
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
    const queue = (sm as unknown as { sessionStorage: { persistenceQueue: { cancel: (id: string) => void } } }).sessionStorage.persistenceQueue
    for (const id of seededSessionIds) {
      try { queue.cancel(id) } catch { /* ignore */ }
    }
    seededSessionIds.clear()
    jest.restoreAllMocks()
    // Drains past DELTA_BATCH_INTERVAL_MS so a queued-delta timer cannot leak
    // into the next test (same policy as cancel-processing-delta-order).
    await new Promise(r => setTimeout(r, 80))
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  afterAll(() => {
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
  })

  function buildWorkspace() {
    return {
      id: 'ws_title',
      name: 'Title Workspace',
      rootPath: tmpRoot,
      createdAt: Date.now(),
    } as never
  }

  function seedSession(sessionId: string, pending?: { userMessage: string }) {
    const filePath = getSessionFilePath(tmpRoot, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored = {
      id: sessionId,
      workspaceRootPath: tmpRoot,
      name: 'pending title session',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as StoredSession
    writeSessionJsonl(filePath, stored)

    const managed = createManagedSession(
      { id: sessionId, name: stored.name, createdAt: stored.createdAt },
      buildWorkspace(),
      { productSpaceId: TEST_SPACE_ID, accountId: TEST_ACCOUNT_ID },
    )
    ;(managed as unknown as { messagesLoaded: boolean }).messagesLoaded = true
    ;(managed as unknown as { messageQueue: unknown[] }).messageQueue = []
    ;(managed as unknown as { processingGeneration: number }).processingGeneration = 1
    if (pending) {
      ;(managed as unknown as { pendingTitleGeneration?: { userMessage: string } }).pendingTitleGeneration = pending
    }
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    seededSessionIds.add(sessionId)
    return managed
  }

  function privateOf<T extends (...args: never[]) => unknown>(name: string): T {
    // Bind to the instance: extracting a class method loses its receiver.
    return ((sm as unknown as Record<string, unknown>)[name] as T).bind(sm) as T
  }

  it('the turn\'s first streamed text consumes the pending generation exactly once', async () => {
    const managed = seedSession('title-text-1', { userMessage: 'first message' })
    const processEvent = privateOf<(managed: unknown, event: unknown) => Promise<void>>('processEvent')

    await processEvent(managed, { type: 'text_delta', text: 'hello', turnId: 't1' })

    expect(generateTitle).toHaveBeenCalledTimes(1)
    expect(generateTitle.mock.calls[0]?.[1]).toBe('first message')
    // The pending flag is cleared: a second delta of the same turn must not
    // re-trigger (exactly once per turn).
    expect((managed as unknown as { pendingTitleGeneration?: unknown }).pendingTitleGeneration).toBeUndefined()
    await processEvent(managed, { type: 'text_delta', text: ' more', turnId: 't1' })
    expect(generateTitle).toHaveBeenCalledTimes(1)
  })

  it('a turn that never streams text consumes the pending generation at processing stop', async () => {
    const managed = seedSession('title-notext-1', { userMessage: 'silent turn' })
    const onProcessingStopped = privateOf<(sessionId: string, reason: string) => Promise<void>>('onProcessingStopped')

    await onProcessingStopped(managed.id, 'complete')

    expect(generateTitle).toHaveBeenCalledTimes(1)
    expect(generateTitle.mock.calls[0]?.[1]).toBe('silent turn')
    expect((managed as unknown as { pendingTitleGeneration?: unknown }).pendingTitleGeneration).toBeUndefined()
  })

  it('text trigger and end-of-turn fallback together still generate exactly once', async () => {
    const managed = seedSession('title-both-1', { userMessage: 'both timings' })
    const processEvent = privateOf<(managed: unknown, event: unknown) => Promise<void>>('processEvent')
    const onProcessingStopped = privateOf<(sessionId: string, reason: string) => Promise<void>>('onProcessingStopped')

    await processEvent(managed, { type: 'text_delta', text: 'visible text', turnId: 't1' })
    await onProcessingStopped(managed.id, 'complete')

    expect(generateTitle).toHaveBeenCalledTimes(1)
  })

  it('a session without a pending registration never generates on text or stop', async () => {
    const managed = seedSession('title-none-1')
    const processEvent = privateOf<(managed: unknown, event: unknown) => Promise<void>>('processEvent')
    const onProcessingStopped = privateOf<(sessionId: string, reason: string) => Promise<void>>('onProcessingStopped')

    await processEvent(managed, { type: 'text_delta', text: 'no pending', turnId: 't1' })
    await onProcessingStopped(managed.id, 'complete')

    expect(generateTitle).not.toHaveBeenCalled()
  })
})
