import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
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
  let generateTitleSpy: { mockImplementation: (impl: (...args: unknown[]) => Promise<null>) => unknown }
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
    generateTitleSpy = spy as unknown as { mockImplementation: (impl: (...args: unknown[]) => Promise<null>) => unknown }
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

  function seedSession(sessionId: string, pending?: { userMessage: string; initialTitle?: string }) {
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
      ;(managed as unknown as { pendingTitleGeneration?: { userMessage: string; initialTitle: string } }).pendingTitleGeneration = {
        userMessage: pending.userMessage,
        initialTitle: pending.initialTitle ?? 'pending title session',
      }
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

  it('a second assistant message in the same turn does not re-trigger the title', async () => {
    // The frontier key is the per-message subTurnId, so a multi-message turn
    // crosses the leading edge again — the cleared registration must keep
    // the title at exactly once per turn.
    const managed = seedSession('title-second-message-1', { userMessage: 'multi message' })
    const processEvent = privateOf<(managed: unknown, event: unknown) => Promise<void>>('processEvent')

    await processEvent(managed, { type: 'text_delta', text: 'message one', turnId: 'm-1' })
    await processEvent(managed, { type: 'text_delta', text: 'message two', turnId: 'm-2' })

    expect(generateTitle).toHaveBeenCalledTimes(1)
    expect(generateTitle.mock.calls[0]?.[1]).toBe('multi message')
  })

  it('M13: the title trigger runs AFTER the turn\'s first segment is on the wire', async () => {
    const managed = seedSession('title-order-13', { userMessage: 'ordered' })
    const processEvent = privateOf<(managed: unknown, event: unknown) => Promise<void>>('processEvent')

    const order: string[] = []
    sm.setEventSink(((_channel: string, _target: unknown, event: Record<string, unknown>) => {
      if (event?.type === 'text_delta') order.push(`delta:${event.delta}`)
    }) as never)
    // Re-wire the existing mock to record its call position relative to the
    // queued delta.
    generateTitleSpy.mockImplementation(() => { order.push('title'); return Promise.resolve(null) })

    await processEvent(managed, { type: 'text_delta', text: 'hello', turnId: 't1' })

    // The first segment is flushed to the renderer (leading edge, inside
    // queueDelta) BEFORE generateTitle is triggered — not merely because the
    // trigger awaits internally.
    expect(order).toEqual(['delta:hello', 'title'])
  })

  it('M1: sendMessage registers the pending generation on the real send path and never fires the title at send time', async () => {
    // A session with NO name, going through the real sendMessage entry. A
    // Proxy observes the registration WRITE the moment it happens (inside
    // sendMessage's title block) — at that point no title may have fired.
    // A mutant that restores the send-time trigger (review M1) calls
    // generateTitle here and registers nothing — killed on both counts.
    const sessionId = 'title-sendpath-1'
    const filePath = getSessionFilePath(tmpRoot, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored = {
      id: sessionId,
      workspaceRootPath: tmpRoot,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as StoredSession
    writeSessionJsonl(filePath, stored)
    const managed = createManagedSession(
      { id: sessionId, createdAt: stored.createdAt },
      buildWorkspace(),
      { productSpaceId: TEST_SPACE_ID, accountId: TEST_ACCOUNT_ID },
    )
    ;(managed as unknown as { messagesLoaded: boolean }).messagesLoaded = true
    ;(managed as unknown as { messageQueue: unknown[] }).messageQueue = []
    ;(managed as unknown as { processingGeneration: number }).processingGeneration = 1
    // Captured SYNCHRONOUSLY in the Proxy's set trap, i.e. at the exact
    // instant sendMessage registers the pending generation: the whole send
    // continuation runs in microtasks, so post-hoc polling would already
    // see the (harness-expected) post-ack consumption.
    let registrationObserved = false
    let titleCallsAtRegistration = -1
    let nameAtRegistration: string | undefined
    let pendingAtRegistration: { userMessage: string; initialTitle: string } | undefined
    const observed = new Proxy(managed as unknown as object, {
      set(target, prop, value) {
        if (prop === 'pendingTitleGeneration' && value && typeof value === 'object') {
          registrationObserved = true
          titleCallsAtRegistration = generateTitle.mock.calls.length
          nameAtRegistration = (target as { name?: string }).name
          pendingAtRegistration = value as { userMessage: string; initialTitle: string }
        }
        return Reflect.set(target, prop, value)
      },
    })
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, observed)
    seededSessionIds.add(sessionId)

    const sending = sm
      .sendMessage(sessionId, 'hello world title', undefined, undefined, undefined, undefined, undefined, () => {})
      .catch(() => { /* expected post-ack agent-init failure in this minimal harness */ })

    try {
      // The registration write happens inside sendMessage's title block.
      for (let i = 0; i < 5000 && !registrationObserved; i += 1) await new Promise(r => setTimeout(r, 1))
      expect(registrationObserved).toBe(true)

      // THE PIN (reviewer P7), captured synchronously at the registration
      // write: no title fired yet, and the registration carries the send's
      // user message plus the truncated initial title sendMessage installed.
      expect(titleCallsAtRegistration).toBe(0)
      expect(pendingAtRegistration?.userMessage).toBe('hello world title')
      expect(pendingAtRegistration?.initialTitle).toBe(nameAtRegistration)
    } finally {
      await sending
    }
    // The deferred pipeline fired with the REGISTERED user message — here
    // through the processing-stop fallback of the harness's expected
    // post-ack failure (never at send time).
    expect(generateTitle).toHaveBeenCalledTimes(1)
    expect(generateTitle.mock.calls[0]?.[1]).toBe('hello world title')
  })

  describe('initialTitle guard (real generateTitle)', () => {
    function seedWithRealTitle(sessionId: string) {
      const managed = seedSession(sessionId, { userMessage: 'guard me', initialTitle: 'pending title session' })
      // Use the REAL generateTitle with a fake managed agent: the guard and
      // the application block are what is under test, not the agent lookup.
      ;(managed as unknown as { agent: unknown }).agent = {
        generateTitle: async () => 'AI Generated Title',
        destroy: () => {},
      }
      const seen: { title?: string } = {}
      sm.setEventSink(((_channel: string, _target: unknown, event: Record<string, unknown>) => {
        if (event?.type === 'title_generated') seen.title = event.title as string
      }) as never)
      return { managed, seen }
    }

    it('the generated title still applies when the name is untouched', async () => {
      jest.restoreAllMocks()
      const { managed, seen } = seedWithRealTitle('title-guard-apply-1')
      const consume = privateOf<(managed: unknown) => void>('consumePendingTitleGeneration')

      consume(managed)
      await new Promise(r => setTimeout(r, 60))

      expect((managed as unknown as { name: string }).name).toBe('AI Generated Title')
      expect(seen.title).toBe('AI Generated Title')
    })

    it('the generated title does NOT override a manual rename before it lands', async () => {
      jest.restoreAllMocks()
      const { managed, seen } = seedWithRealTitle('title-guard-rename-1')
      // The user renames (renameSession) while the AI title is being generated.
      ;(managed as unknown as { name: string }).name = 'renamed by user'
      const consume = privateOf<(managed: unknown) => void>('consumePendingTitleGeneration')

      consume(managed)
      await new Promise(r => setTimeout(r, 60))

      expect((managed as unknown as { name: string }).name).toBe('renamed by user')
      expect(seen.title).toBeUndefined()
    })
  })

  describe('handoff-ended first turns', () => {
    it('a first turn that ends in a structured-question handoff consumes the title exactly once', async () => {
      const managed = seedSession('title-handoff-question-1', { userMessage: 'ask me' })
      ;(managed as unknown as { isProcessing: boolean }).isProcessing = true
      ;(managed as unknown as { agent: unknown }).agent = { interruptForHandoff: () => {} }
      const onProcessingStopped = privateOf<(sessionId: string, reason: string) => Promise<void>>('onProcessingStopped')
      const handoff = privateOf<
        (managed: unknown, request: unknown, toolMsg: unknown) => Promise<void>
      >('handoffAfterQuestionCommitted')

      // The handoff exit bypasses onProcessingStopped — it must consume the
      // pending title itself...
      await handoff(
        managed,
        { requestId: 'q-1', sessionId: managed.id, createdAt: Date.now(), questions: [], invocationSource: 'internal' },
        undefined,
      )
      expect(generateTitle).toHaveBeenCalledTimes(1)
      expect((managed as unknown as { pendingTitleGeneration?: unknown }).pendingTitleGeneration).toBeUndefined()
      // ...and a later processing stop (error/cleanup paths) must not re-fire.
      await onProcessingStopped(managed.id, 'complete')
      expect(generateTitle).toHaveBeenCalledTimes(1)
    })

    it('the plan and authorization handoff exits consume the pending title too (structural)', () => {
      // Those two callbacks live inside the agent wiring (onPlanSubmitted /
      // onAuthRequest) and cannot be driven from this harness; pin their
      // consume call structurally, right after the processing stop.
      // POO-565 U4: the plan handoff body moved to plan-review.ts.
      const smSource = readFileSync(join(import.meta.dir, 'SessionManager.ts'), 'utf-8')
      const planReviewSource = readFileSync(join(import.meta.dir, 'plan-review.ts'), 'utf-8')
      const authAt = smSource.indexOf('interruptForHandoff(AbortReason.AuthRequest)')
      expect(authAt).toBeGreaterThan(0)
      const authAfter = smSource.slice(authAt, authAt + 700)
      expect(authAfter).toContain('this.setProcessing(managed, false)')
      expect(authAfter).toContain('this.consumePendingTitleGeneration(managed)')

      const planAt = planReviewSource.indexOf('interruptForHandoff(AbortReason.PlanSubmitted)')
      expect(planAt).toBeGreaterThan(0)
      const planAfter = planReviewSource.slice(planAt, planAt + 700)
      expect(planAfter).toContain('host.setProcessing(managed, false)')
      expect(planAfter).toContain('host.consumePendingTitleGeneration(managed)')
    })
  })
})
