import './hermetic-config-root.ts'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SessionManager, createManagedSession, PLAN_MODE_REQUEST_WAIT_MS } from '../SessionManager.ts'
import { setInvocationLlmConnections, clearInvocationLlmConnections } from '@polo-ai/shared/config'
import { AbortReason } from '@polo-ai/shared/agent'
import { setupI18n } from '@polo-ai/shared/i18n'

// POO-565 U8 (Q22): the plan-mode confirmation state machine host. The four
// branches are driven DIRECTLY through the host callback (no model in the
// loop), plus the restart re-broadcast of a persisted record.

const piConn = {
  slug: 'pi-conn',
  name: 'Pi fixture',
  providerType: 'pi' as const,
  authType: 'api_key' as const,
  createdAt: 1,
}

describe('plan-mode request state machine (POO-565 U8)', () => {
  let tmpRoot: string
  let sm: SessionManager
  const events: Array<Record<string, unknown>> = []

  function seedManaged(sessionId: string, overrides: Record<string, unknown> = {}) {
    const workspace = { id: 'ws_req', name: 'Req WS', rootPath: tmpRoot, createdAt: Date.now() }
    const managed = createManagedSession(
      {
        id: sessionId,
        permissionMode: 'ask',
        activeTurnSource: 'desktop',
        ...overrides,
      },
      workspace as never,
      {
        messagesLoaded: true,
        // Runtime defaults (agent: null / isProcessing: false) are applied to
        // the SOURCE fields — these go through the overrides layer to stick.
        isProcessing: true,
        // The agent surface proves the timeout branch interrupted for the
        // handoff with the U8 abort reason; `redirect: () => false` keeps the
        // mid-stream send on the queue path (a steer the stub cannot accept).
        agent: {
          interruptForHandoff: (reason: unknown) => interrupts.push(reason),
          redirect: (_text: string) => false,
        } as never,
      },
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    mkdirSync(join(tmpRoot, 'sessions', sessionId), { recursive: true })
    return managed
  }

  const interrupts: unknown[] = []

  beforeEach(() => {
    setupI18n()
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-plan-request-'))
    sm = new SessionManager({ workspace: { id: 'ws_req', name: 'Req WS', rootPath: tmpRoot, createdAt: Date.now() } as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    ;(sm as unknown as { sendEvent: (event: unknown, workspaceId?: string) => void }).sendEvent = (event) => {
      events.push(event as Record<string, unknown>)
    }
    interrupts.length = 0
    events.length = 0
    setInvocationLlmConnections([piConn], 'pi-conn')
  })

  afterEach(() => {
    clearInvocationLlmConnections()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('enter: the capsule click flips the overlay through the U7 gate and releases the callback WITHOUT interrupting the turn', async () => {
    const managed = seedManaged('req-enter')
    const handle = (sm as unknown as { handlePlanModeRequested: (m: unknown, r: unknown) => Promise<{ outcome: string }> })
      .handlePlanModeRequested.bind(sm)

    const pending = handle(managed, { requestId: 'req-1', reason: 'the task touches many files' })
    // The record is persisted and the capsule event went out while waiting.
    expect(managed.pendingPlanModeRequest?.requestId).toBe('req-1')
    expect(events.some(e => e.type === 'plan_mode_request')).toBe(true)

    await sm.resolvePlanModeRequest('req-enter', 'req-1', 'enter')
    const outcome = await pending
    expect(outcome).toEqual({ outcome: 'entered' })
    // The overlay is ON, the record cleared, the turn NOT interrupted.
    expect(managed.planMode).toBe(true)
    expect(managed.pendingPlanModeRequest).toBeUndefined()
    expect(interrupts).toHaveLength(0)
    expect(events.some(e => e.type === 'plan_mode_request_resolved' && e.action === 'enter')).toBe(true)
    expect(events.some(e => e.type === 'complete')).toBe(false)
  })

  it('execute: state unchanged, a system-side record message lands, and the model reads declined', async () => {
    const managed = seedManaged('req-execute')
    const handle = (sm as unknown as { handlePlanModeRequested: (m: unknown, r: unknown) => Promise<{ outcome: string }> })
      .handlePlanModeRequested.bind(sm)

    const pending = handle(managed, { requestId: 'req-2', reason: 'ask first' })
    await sm.resolvePlanModeRequest('req-execute', 'req-2', 'execute')
    const outcome = await pending
    expect(outcome).toEqual({ outcome: 'declined' })
    // State UNCHANGED — the fixture never had the overlay.
    expect(managed.planMode).toBeFalsy()
    expect(managed.pendingPlanModeRequest).toBeUndefined()
    const info = managed.messages.find(m => m.role === 'info') as { content?: string } | undefined
    expect(info?.content).toBeTruthy()
    expect(events.some(e => e.type === 'plan_mode_request_resolved' && e.action === 'execute')).toBe(true)
    expect(interrupts).toHaveLength(0)
  })

  // POO-567 review P1-3: the realtime execute trail carries the
  // machine-readable statusType and goes out as a live info event (the old
  // id-prefix rule left live sessions without the remnant line until reload).
  it('execute trail: the info record carries statusType plan_mode_declined and a realtime info event (P1-3)', async () => {
    const managed = seedManaged('req-execute-trail')
    const handle = (sm as unknown as { handlePlanModeRequested: (m: unknown, r: unknown) => Promise<{ outcome: string }> })
      .handlePlanModeRequested.bind(sm)

    const pending = handle(managed, { requestId: 'req-trail-1', reason: 'trail check' })
    await sm.resolvePlanModeRequest('req-execute-trail', 'req-trail-1', 'execute')
    await pending

    const info = managed.messages.find(m => m.role === 'info') as { statusType?: string; id?: string } | undefined
    expect(info?.statusType).toBe('plan_mode_declined')
    const infoEvent = events.find(e => e.type === 'info') as { statusType?: string; message?: string } | undefined
    expect(infoEvent?.statusType).toBe('plan_mode_declined')
    expect(infoEvent?.message).toBeTruthy()
  })

  it('feedback: a new user message releases the callback and collapses the capsule (the message takes the normal path)', async () => {
    const managed = seedManaged('req-feedback')
    const handle = (sm as unknown as { handlePlanModeRequested: (m: unknown, r: unknown) => Promise<{ outcome: string }> })
      .handlePlanModeRequested.bind(sm)

    const pending = handle(managed, { requestId: 'req-3', reason: 'unsure about scope' })
    // The sendMessage entry calls this hook BEFORE the turn machinery —
    // driven directly here (no model in the loop).
    ;(sm as unknown as { releasePlanModeRequestForFeedback: (m: unknown) => void })
      .releasePlanModeRequestForFeedback.call(sm, managed)
    const outcome = await pending
    expect(outcome).toEqual({ outcome: 'feedback' })
    expect(managed.pendingPlanModeRequest).toBeUndefined()
    expect(events.some(e => e.type === 'plan_mode_request_resolved' && e.action === 'feedback')).toBe(true)
  })

  it('timeout: the turn is interrupted for the handoff, complete fires, and the record STAYS for restart recovery', async () => {
    const managed = seedManaged('req-timeout')
    // Drive the timeout branch without real seconds.
    ;(sm as unknown as { planModeRequestWaitMs: number }).planModeRequestWaitMs = 40
    const handle = (sm as unknown as { handlePlanModeRequested: (m: unknown, r: unknown) => Promise<{ outcome: string }> })
      .handlePlanModeRequested.bind(sm)

    const outcome = await handle(managed, { requestId: 'req-4', reason: 'nobody home' })
    expect(outcome).toEqual({ outcome: 'timeout' })
    // Branch ④: the turn handed off…
    expect(interrupts).toEqual([AbortReason.PlanModeRequested])
    expect(managed.isProcessing).toBe(false)
    expect(events.some(e => e.type === 'complete')).toBe(true)
    // …the record STAYS persisted (the capsule revives after a restart)…
    expect(managed.pendingPlanModeRequest?.requestId).toBe('req-4')
    // …and the timeout resolution was broadcast.
    expect(events.some(e => e.type === 'plan_mode_request_resolved' && e.action === 'timeout')).toBe(true)
    // The named constant stays at the planned window.
    expect(PLAN_MODE_REQUEST_WAIT_MS).toBe(60_000)
  })

  it('a non-desktop-eligible entry (automation/internal) declines WITHOUT any record', async () => {
    const managed = seedManaged('req-automation', { activeTurnSource: 'automation' })
    const handle = (sm as unknown as { handlePlanModeRequested: (m: unknown, r: unknown) => Promise<{ outcome: string }> })
      .handlePlanModeRequested.bind(sm)

    const outcome = await handle(managed, { requestId: 'req-5', reason: 'should never surface' })
    expect(outcome).toEqual({ outcome: 'declined' })
    expect(managed.pendingPlanModeRequest).toBeUndefined()
    expect(events.some(e => e.type === 'plan_mode_request')).toBe(false)
  })

  it('restart recovery: a persisted record re-broadcasts plan_mode_request on load, and a click starts the continuation turn', async () => {
    // Seed a session jsonl whose header carries the pending record.
    const sessionId = 'req-restart'
    const sessionDir = join(tmpRoot, 'sessions', sessionId)
    mkdirSync(sessionDir, { recursive: true })
    const header = {
      id: sessionId,
      workspaceRootPath: tmpRoot,
      createdAt: 1,
      lastUsedAt: 2,
      messageCount: 0,
      permissionMode: 'ask',
      pendingPlanModeRequest: { requestId: 'req-9', reason: 'pre-restart ask', createdAt: 5 },
    }
    writeFileSync(join(sessionDir, 'session.jsonl'), `${JSON.stringify(header)}\n`, 'utf-8')

    // A FRESH manager hydrates the workspace — the load path re-broadcasts.
    const sm2 = new SessionManager({ workspace: { id: 'ws_req', name: 'Req WS', rootPath: tmpRoot, createdAt: Date.now() } as never })
    const loadEvents: Array<Record<string, unknown>> = []
    ;(sm2 as unknown as { sendEvent: (event: unknown, workspaceId?: string) => void }).sendEvent = (event) => {
      loadEvents.push(event as Record<string, unknown>)
    }
    ;(sm2 as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    await sm2.initialize()

    const broadcast = loadEvents.find(e => e.type === 'plan_mode_request') as { request?: { requestId?: string; reason?: string } } | undefined
    expect(broadcast?.request?.requestId).toBe('req-9')
    expect(broadcast?.request?.reason).toBe('pre-restart ask')

    // The capsule click (execute branch, window closed) starts the NEW turn
    // through the continuation message; the record settles on disk.
    const sm2Managed = (sm2 as unknown as { sessions: Map<string, { pendingPlanModeRequest?: { requestId?: string } }> }).sessions.get(sessionId)
    expect(sm2Managed?.pendingPlanModeRequest?.requestId).toBe('req-9')
    const sent: Array<{ sessionId: string; message: string; options?: { planModeDeclined?: boolean } }> = []
    ;(sm2 as unknown as { sendMessage: (...args: unknown[]) => Promise<unknown> }).sendMessage = async (...args: unknown[]) => {
      sent.push({
        sessionId: args[0] as string,
        message: args[1] as string,
        options: args[4] as { planModeDeclined?: boolean } | undefined,
      })
      return {}
    }
    await sm2.resolvePlanModeRequest(sessionId, 'req-9', 'execute')
    expect(sent).toHaveLength(1)
    expect(sent[0]!.message).toBeTruthy()
    // POO-567 review P1-3: the restart continuation rides the declined-trail
    // marker so the transcript renders the trail line, not a chat bubble.
    expect(sent[0]!.options?.planModeDeclined).toBe(true)
    const settled = (sm2 as unknown as { sessions: Map<string, { pendingPlanModeRequest?: unknown }> }).sessions.get(sessionId)
    expect(settled?.pendingPlanModeRequest).toBeUndefined()
  })

  // POO-567 review P1-3: the host-consumed option stamps the persisted user
  // message with the trail statusType on the REAL send path.
  it('planModeDeclined send option stamps statusType plan_mode_declined on the user message (P1-3)', async () => {
    const managed = seedManaged('req-trail-stamp')
    // Running turn → the send takes the steer/queue branch, still creating
    // and persisting the real user message.
    await sm.sendMessage('req-trail-stamp', 'carry on without the plan', undefined, undefined, { invocationSource: 'desktop', planModeDeclined: true })
    const userMessage = managed.messages.find(m => m.role === 'user' && m.content === 'carry on without the plan') as { statusType?: string } | undefined
    expect(userMessage).toBeTruthy()
    expect(userMessage?.statusType).toBe('plan_mode_declined')
  })

  it('a plain desktop send does NOT stamp the declined trail statusType (P1-3)', async () => {
    const managed = seedManaged('req-trail-plain')
    await sm.sendMessage('req-trail-plain', 'ordinary user message', undefined, undefined, { invocationSource: 'desktop' })
    const userMessage = managed.messages.find(m => m.role === 'user' && m.content === 'ordinary user message') as { statusType?: string } | undefined
    expect(userMessage).toBeTruthy()
    expect(userMessage?.statusType).toBeUndefined()
  })

  // -------------------------------------------------------------------------
  // POO-565 review P1-5: the feedback branch driven through the REAL
  // sendMessage (the previous test called the private release hook directly).
  // -------------------------------------------------------------------------

  it('feedback via sendMessage: the queued user message releases the callback and collapses the capsule (P1-5①)', async () => {
    const managed = seedManaged('req-send-feedback')
    // A running turn → the send takes the steer/queue branch (no model).
    const handle = (sm as unknown as { handlePlanModeRequested: (m: unknown, r: unknown) => Promise<{ outcome: string }> })
      .handlePlanModeRequested.bind(sm)

    const pending = handle(managed, { requestId: 'req-fb-1', reason: 'unsure about scope' })
    expect(managed.pendingPlanModeRequest?.requestId).toBe('req-fb-1')

    await sm.sendMessage('req-send-feedback', 'actually skip the refactor part')
    const outcome = await pending
    // The real send released the waiting callback as feedback…
    expect(outcome).toEqual({ outcome: 'feedback' })
    // …the capsule collapsed…
    expect(managed.pendingPlanModeRequest).toBeUndefined()
    expect(events.some(e => e.type === 'plan_mode_request_resolved' && e.action === 'feedback')).toBe(true)
    // …and the message took the NORMAL path: queued for FIFO replay (the
    // fixture session is mid-turn), never dropped.
    expect(managed.messageQueue.some(q => q.message === 'actually skip the refactor part')).toBe(true)
    const queued = events.find(e => e.type === 'user_message' && (e as { status?: string }).status === 'queued')
    expect(queued).toBeTruthy()
    // NO turn interruption anywhere in this path.
    expect(interrupts).toHaveLength(0)
  })

  it('internal continuation does NOT release the waiting confirmation (P1-5②)', async () => {
    const managed = seedManaged('req-internal', {
      goal: { id: 'goal-1', status: 'active', runGeneration: 1 },
    })
    // A short window: the internal send must complete while the callback is
    // still waiting, then the window closes on its own (the send must NOT be
    // what released it).
    ;(sm as unknown as { planModeRequestWaitMs: number }).planModeRequestWaitMs = 150
    const handle = (sm as unknown as { handlePlanModeRequested: (m: unknown, r: unknown) => Promise<{ outcome: string }> })
      .handlePlanModeRequested.bind(sm)

    const pending = handle(managed, { requestId: 'req-int-1', reason: 'waiting' })
    expect(managed.pendingPlanModeRequest?.requestId).toBe('req-int-1')

    // The Goal host's sendInternalContinuation rides the trusted send path but
    // is NOT user feedback: the capsule must survive it and the callback must
    // keep waiting (a mid-turn goal supplement converges silently on this
    // fixture — processing stays true).
    await sm.sendMessage('req-internal', '[goal] automatic continuation', undefined, undefined, undefined, undefined, undefined, undefined, undefined, { source: 'automatic', goalId: 'goal-1', runGeneration: 1 })

    expect(managed.pendingPlanModeRequest?.requestId).toBe('req-int-1')
    expect(events.some(e => e.type === 'plan_mode_request_resolved')).toBe(false)

    // The window closes on its own — proving the callback was never released
    // by the internal send (a release would have settled it as 'feedback').
    expect(await pending).toEqual({ outcome: 'timeout' })
    expect(managed.pendingPlanModeRequest?.requestId).toBe('req-int-1')
  })

  it('a message after the timeout clears the stale record as feedback — no re-broadcast, no phantom turn (P1-3)', async () => {
    // The post-timeout persisted state is exactly this: a record WITHOUT a
    // live waiter (the timeout branch keeps the record and fires its waiter).
    const managed = seedManaged('req-stale-record', { activeTurnSource: 'desktop' })
    managed.pendingPlanModeRequest = { requestId: 'req-stale-1', reason: 'timed out earlier', createdAt: 1 }
    // A turn is running (as after the handoff) — the user's message must take
    // the steer/queue path, never start a phantom continuation turn.
    ;(managed as unknown as { isProcessing: boolean }).isProcessing = true
    events.length = 0

    await sm.sendMessage('req-stale-record', 'just do X then')

    // Q22 ③/④: the new message IS the feedback — the record clears…
    expect(managed.pendingPlanModeRequest).toBeUndefined()
    expect(events.some(e => e.type === 'plan_mode_request_resolved' && e.action === 'feedback')).toBe(true)
    // …NO plan_mode_request re-broadcast (the capsule is gone for good)…
    expect(events.some(e => e.type === 'plan_mode_request')).toBe(false)
    // …no phantom turn (no complete/interruption from this send; the message
    // rides the normal queue).
    expect(events.some(e => e.type === 'complete')).toBe(false)
    expect(managed.messageQueue.some(q => q.message === 'just do X then')).toBe(true)
    expect(interrupts).toHaveLength(0)
  })

  it('a review-capable MESSAGING turn declines WITHOUT a record — no capsule renderer outside the desktop (P2-2)', async () => {
    // The pre-narrowing wiring reused computePlanReviewEligibility: a
    // Telegram/Lark turn (planReviewCapable=true) ENTERED the wait window and
    // could only end in the timeout interrupt (no capsule renders there).
    const managed = seedManaged('req-messaging', { activeTurnSource: 'messaging', activeTurnPlanReviewCapable: true })
    const handle = (sm as unknown as { handlePlanModeRequested: (m: unknown, r: unknown) => Promise<{ outcome: string }> })
      .handlePlanModeRequested.bind(sm)

    const outcome = await handle(managed, { requestId: 'req-tg-1', reason: 'would hang 60s' })
    expect(outcome).toEqual({ outcome: 'declined' })
    expect(managed.pendingPlanModeRequest).toBeUndefined()
    expect(events.some(e => e.type === 'plan_mode_request')).toBe(false)
    expect(interrupts).toHaveLength(0)
  })

  it('waiters are session-scoped: the same requestId in two sessions resolves independently (P2-3)', async () => {
    const first = seedManaged('req-dup-a')
    const second = seedManaged('req-dup-b')
    const handle = (sm as unknown as { handlePlanModeRequested: (m: unknown, r: unknown) => Promise<{ outcome: string }> })
      .handlePlanModeRequested.bind(sm)

    const pendingA = handle(first, { requestId: 'dup-req', reason: 'session A' })
    const pendingB = handle(second, { requestId: 'dup-req', reason: 'session B' })

    // Resolving A (same requestId!) must NOT release B's callback.
    await sm.resolvePlanModeRequest('req-dup-a', 'dup-req', 'enter')
    expect(await pendingA).toEqual({ outcome: 'entered' })
    expect(first.pendingPlanModeRequest).toBeUndefined()
    expect(second.pendingPlanModeRequest?.requestId).toBe('dup-req')

    // B is still waiting and settles on its own click.
    await sm.resolvePlanModeRequest('req-dup-b', 'dup-req', 'execute')
    expect(await pendingB).toEqual({ outcome: 'declined' })
    expect(second.pendingPlanModeRequest).toBeUndefined()
  })
})
