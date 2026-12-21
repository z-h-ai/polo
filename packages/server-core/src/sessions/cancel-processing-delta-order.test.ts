import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

const { SessionManager, createManagedSession } = await import('./SessionManager.ts')
const { getSessionFilePath, writeSessionJsonl } = await import('@polo-ai/shared/sessions')
type StoredSession = import('@polo-ai/shared/sessions').StoredSession
// The merged platform fences the session-event boundary on the committed
// ProductSpace (POO-42): events are delivered only while the session's
// space is the active one. Establish the same runtime space context the
// desktop runtime always has, and bind seeded sessions to it.
const { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('../runtime/product-space-executions')
const { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } = await import('../handlers/rpc/trusted-product-space-account')

const TEST_ACCOUNT_ID = 'account-order'
const TEST_SPACE_ID = 'space-order'

// POO-421: a user Stop must flush the session's pending text_delta batch
// BEFORE the `interrupted` terminal event. The batch otherwise rides its
// 50 ms timer (DELTA_BATCH_INTERVAL_MS) and lands AFTER the turn is
// finalized — the renderer then sees a text_delta for an already-settled
// turn and spawns a stray fragment card. Same harness shape as
// cancel-processing-idle-signal.test.ts: real SessionManager, real event
// sink, session seeded on disk; the pending batch is queued through the
// real queueDelta entry the text_delta event case uses (timer armed).
describe('cancelProcessing flushes pending deltas before the interrupted event (POO-421)', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof import('./SessionManager').SessionManager>
  let events: Array<Record<string, unknown>>
  const seededSessionIds = new Set<string>()

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-cancel-delta-order-'))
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
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
    // Cancel every pending debounced persistence write and give any
    // already-in-flight write time to finish BEFORE deleting the tmpRoot
    // (same policy as cancel-processing-idle-signal.test.ts).
    const queue = (sm as unknown as { sessionStorage: { persistenceQueue: { cancel: (id: string) => void } } }).sessionStorage.persistenceQueue
    for (const id of seededSessionIds) {
      try { queue.cancel(id) } catch { /* ignore */ }
    }
    seededSessionIds.clear()
    // Also drains past DELTA_BATCH_INTERVAL_MS, so a would-be late timer
    // flush lands INSIDE a test instead of leaking into the next one.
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
      id: 'ws_order',
      name: 'Order Workspace',
      rootPath: tmpRoot,
      createdAt: Date.now(),
    } as never
  }

  function seedProcessingSession(sessionId: string, isProcessing = true) {
    const filePath = getSessionFilePath(tmpRoot, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored = {
      id: sessionId,
      workspaceRootPath: tmpRoot,
      name: 'cancel order session',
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
    ;(managed as unknown as { isProcessing: boolean }).isProcessing = isProcessing
    // Minimal live-turn shape (same stub as goal-lifecycle-races.test.ts):
    // cancelProcessing only calls forceAbort on the agent.
    ;(managed as unknown as { agent: unknown }).agent = {
      forceAbort: () => {},
      redirect: () => false,
      getModel: () => 'fake-model',
      isProcessing: () => false,
      interruptForHandoff: () => {},
    }
    ;(managed as unknown as { processingGeneration: number }).processingGeneration = 1
    // The session is HYDRATED (as after loadSessionsFromDisk): the cold-persist
    // hydrate path would otherwise replace in-memory messages from disk.
    ;(managed as unknown as { messagesLoaded: boolean }).messagesLoaded = true
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    seededSessionIds.add(sessionId)
    return managed
  }

  it('a user stop sends the pending text_delta batch BEFORE the interrupted event', async () => {
    const sessionId = 'cancel-order-1'
    const managed = seedProcessingSession(sessionId)

    // Queue the pending batch through the REAL entry the text_delta event
    // case uses — it arms the 50 ms flush timer exactly like a live turn.
    ;(sm as unknown as {
      queueDelta: (sessionId: string, workspaceId: string, delta: string, turnId?: string) => void
    }).queueDelta(sessionId, 'ws_order', 'late fragment', 'turn-1')

    try {
      await sm.cancelProcessing(sessionId, false)

      // Wait past the batch interval: with the fix, flushDelta already fired
      // synchronously inside cancelProcessing (clearing the timer); without it
      // the timer flushes the delta AFTER interrupted and this test goes red.
      await new Promise(r => setTimeout(r, 80))

      const types = events.map(e => e.type)
      const deltaAt = types.indexOf('text_delta')
      const interruptedAt = types.indexOf('interrupted')
      expect(deltaAt).toBeGreaterThanOrEqual(0)
      expect(interruptedAt).toBeGreaterThan(deltaAt)
      // Exactly ONE flush: the cleared timer must not re-send the batch.
      expect(types.filter(t => t === 'text_delta')).toHaveLength(1)
      expect(events[deltaAt]).toMatchObject({ sessionId, delta: 'late fragment', turnId: 'turn-1' })
      // User stop: the interrupted carries the marker message
      expect(events[interruptedAt]).toHaveProperty('message')
    } finally {
      // Defuse cancelProcessing's 5s force-cleanup safety timer: the turn
      // never drains in this test (no event loop), and a timeout cleanup at
      // t+5s would write into the already-removed tmpRoot. In a `finally` so
      // a FAILING assertion above cannot leave the timer armed across the
      // tmp dir deletion.
      ;(managed as unknown as { isProcessing: boolean }).isProcessing = false
    }
  })

  it('a silent stop (redirect) while processing sends the pending text_delta batch BEFORE the bare interrupted event', async () => {
    const sessionId = 'cancel-order-silent'
    const managed = seedProcessingSession(sessionId)

    ;(sm as unknown as {
      queueDelta: (sessionId: string, workspaceId: string, delta: string, turnId?: string) => void
    }).queueDelta(sessionId, 'ws_order', 'late fragment', 'turn-1')

    try {
      await sm.cancelProcessing(sessionId, true)

      await new Promise(r => setTimeout(r, 80))

      const types = events.map(e => e.type)
      const deltaAt = types.indexOf('text_delta')
      const interruptedAt = types.indexOf('interrupted')
      expect(deltaAt).toBeGreaterThanOrEqual(0)
      expect(interruptedAt).toBeGreaterThan(deltaAt)
      // Exactly ONE flush: the cleared timer must not re-send the batch.
      expect(types.filter(t => t === 'text_delta')).toHaveLength(1)
      expect(events[deltaAt]).toMatchObject({ sessionId, delta: 'late fragment', turnId: 'turn-1' })
      // Silent stop (redirect): bare interrupted, no marker message
      expect(events[interruptedAt]).not.toHaveProperty('message')
    } finally {
      // Same defusal as above, in a `finally` (see the user-stop case).
      ;(managed as unknown as { isProcessing: boolean }).isProcessing = false
    }
  })

  it('a stop on a session the server already considers idle (POO-362) still flushes the pending batch BEFORE the bare interrupted event', async () => {
    const sessionId = 'cancel-order-idle'
    // The POO-362 idle early return: isProcessing is already false, the stop
    // is not silent, and no question is pending — the handler still answers
    // with flushDelta + a bare `interrupted`.
    seedProcessingSession(sessionId, false)

    ;(sm as unknown as {
      queueDelta: (sessionId: string, workspaceId: string, delta: string, turnId?: string) => void
    }).queueDelta(sessionId, 'ws_order', 'late fragment', 'turn-1')

    await sm.cancelProcessing(sessionId, false)

    await new Promise(r => setTimeout(r, 80))

    const types = events.map(e => e.type)
    const deltaAt = types.indexOf('text_delta')
    const interruptedAt = types.indexOf('interrupted')
    expect(deltaAt).toBeGreaterThanOrEqual(0)
    expect(interruptedAt).toBeGreaterThan(deltaAt)
    // Exactly ONE flush: the cleared timer must not re-send the batch.
    expect(types.filter(t => t === 'text_delta')).toHaveLength(1)
    expect(events[deltaAt]).toMatchObject({ sessionId, delta: 'late fragment', turnId: 'turn-1' })
    // Idle early return: bare interrupted, no marker message
    expect(events[interruptedAt]).not.toHaveProperty('message')
  })

  // POO-439 leading edge: only each assistant message's FIRST text segment
  // goes out synchronously (first paint must not wait one batch window; the
  // frontier key is the pi adapter's per-message subTurnId, so a second
  // message within the same user turn paints immediately too). Later
  // segments of the same message keep the trailing-edge batching, and cancel
  // ordering is unchanged.
  function queue(sessionId: string, delta: string, turnId?: string): void {
    ;(sm as unknown as {
      queueDelta: (sessionId: string, workspaceId: string, delta: string, turnId?: string) => void
    }).queueDelta(sessionId, 'ws_order', delta, turnId)
  }

  it('POO-439: the FIRST segment of an assistant MESSAGE reaches the renderer synchronously (leading edge)', () => {
    const sessionId = 'cancel-order-lead'
    seedProcessingSession(sessionId)

    queue(sessionId, 'first paint', 'turn-1')

    // No timer wait: the leading segment is already on the wire.
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'text_delta', sessionId, delta: 'first paint', turnId: 'turn-1' })
  })

  it('POO-439: later segments of the SAME assistant message still batch (only the per-message head is immediate)', async () => {
    const sessionId = 'cancel-order-trailing'
    seedProcessingSession(sessionId)

    queue(sessionId, 'head', 'turn-1')
    queue(sessionId, ' tail-1', 'turn-1')
    queue(sessionId, ' tail-2', 'turn-1')

    // The head is immediate; the tails are NOT (still one event total).
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ delta: 'head' })

    // The tails land merged on the batch timer.
    await new Promise(r => setTimeout(r, 80))
    expect(events).toHaveLength(2)
    expect(events[1]).toMatchObject({ delta: ' tail-1 tail-2', turnId: 'turn-1' })
  })

  it('POO-439: a SECOND assistant message in the same user turn still gets an immediate head (fresh subTurnId per message)', () => {
    const sessionId = 'cancel-order-second-message'
    seedProcessingSession(sessionId)

    // Message 1 of the turn: immediate head, then a pending tail.
    queue(sessionId, 'm1-head', 'm-1')
    queue(sessionId, ' m1-tail', 'm-1')
    // Message 2 of the SAME user turn arrives (the pi adapter assigns a new
    // subTurnId per assistant message, reset on message_end) while message
    // 1's tail batch is still pending.
    queue(sessionId, 'm2-head', 'm-2')

    // The per-message frontier: m2's head is flushed synchronously, AFTER
    // message 1's pending tail (event order preserved).
    expect(events).toHaveLength(3)
    expect(events[0]).toMatchObject({ delta: 'm1-head', turnId: 'm-1' })
    expect(events[1]).toMatchObject({ delta: ' m1-tail', turnId: 'm-1' })
    expect(events[2]).toMatchObject({ delta: 'm2-head', turnId: 'm-2' })
  })

  it('POO-439: a delta WITHOUT a turnId keeps the pure trailing-edge behavior (no frontier)', async () => {
    const sessionId = 'cancel-order-no-turnid'
    seedProcessingSession(sessionId)

    queue(sessionId, 'head', 'turn-1')
    // A turnId-less delta must NOT be treated as a frontier: it rides the
    // batch timer like any tail.
    queue(sessionId, ' no-turnId')

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ delta: 'head' })

    await new Promise(r => setTimeout(r, 80))
    expect(events).toHaveLength(2)
    expect(events[1]).toMatchObject({ delta: ' no-turnId', turnId: undefined })
  })

  it('POO-439: deleting the session clears the leading-edge frontier (a same-id session starts fresh)', async () => {
    const sessionId = 'cancel-order-frontier'
    const managed = seedProcessingSession(sessionId)
    const deltaCount = () => events.filter(e => e.type === 'text_delta').length

    queue(sessionId, 'old head', 'turn-1')
    queue(sessionId, ' old tail', 'turn-1')
    const deltasBeforeDelete = deltaCount()

    try {
      ;(managed as unknown as { isProcessing: boolean }).isProcessing = false
      await sm.deleteSession(sessionId)
      seededSessionIds.delete(sessionId)

      // A session recreated with the same id must start with a FRESH
      // frontier — the stale 'turn-1' entry must not suppress the immediate
      // head of its first message.
      seedProcessingSession(sessionId)
      seededSessionIds.add(sessionId)
      queue(sessionId, 'fresh head', 'turn-1')

      expect(deltaCount()).toBe(deltasBeforeDelete + 1)
      const deltas = events.filter(e => e.type === 'text_delta')
      expect(deltas[deltas.length - 1]).toMatchObject({ delta: 'fresh head', turnId: 'turn-1' })
    } finally {
      ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.delete(sessionId)
    }
  })

  it('POO-439: a user stop with a leading-edge head still lands the pending batch BEFORE interrupted', async () => {
    const sessionId = 'cancel-order-lead-stop'
    const managed = seedProcessingSession(sessionId)

    queue(sessionId, 'head', 'turn-1')
    queue(sessionId, ' late tail', 'turn-1')

    try {
      await sm.cancelProcessing(sessionId, false)
      await new Promise(r => setTimeout(r, 80))

      const types = events.map(e => e.type)
      // Order preserved: immediate head, then the cancel-time flush of the
      // pending tail, then the terminal event.
      expect(types).toEqual(['text_delta', 'text_delta', 'interrupted'])
      expect(events[0]).toMatchObject({ delta: 'head' })
      expect(events[1]).toMatchObject({ delta: ' late tail' })
    } finally {
      ;(managed as unknown as { isProcessing: boolean }).isProcessing = false
    }
  })

  it('POO-439: the next message\'s first segment flushes immediately, AFTER the previous message\'s pending tail', async () => {
    const sessionId = 'cancel-order-turn-boundary'
    seedProcessingSession(sessionId)

    queue(sessionId, 't1-head', 'turn-1')
    queue(sessionId, ' t1-tail', 'turn-1')
    // Message 2 opens while message 1's tail batch is still pending.
    queue(sessionId, 't2-head', 'turn-2')

    const types = events.map(e => e.type)
    expect(types).toEqual(['text_delta', 'text_delta', 'text_delta'])
    expect(events[0]).toMatchObject({ delta: 't1-head', turnId: 'turn-1' })
    expect(events[1]).toMatchObject({ delta: ' t1-tail', turnId: 'turn-1' })
    expect(events[2]).toMatchObject({ delta: 't2-head', turnId: 'turn-2' })
  })
})
