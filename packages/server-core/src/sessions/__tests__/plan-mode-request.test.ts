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
        // handoff with the U8 abort reason.
        agent: { interruptForHandoff: (reason: unknown) => interrupts.push(reason) } as never,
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
    const sent: Array<{ sessionId: string; message: string }> = []
    ;(sm2 as unknown as { sendMessage: (...args: unknown[]) => Promise<unknown> }).sendMessage = async (sid, message) => {
      sent.push({ sessionId: sid as string, message: message as string })
      return {}
    }
    await sm2.resolvePlanModeRequest(sessionId, 'req-9', 'execute')
    expect(sent).toHaveLength(1)
    expect(sent[0]!.message).toBeTruthy()
    const settled = (sm2 as unknown as { sessions: Map<string, { pendingPlanModeRequest?: unknown }> }).sessions.get(sessionId)
    expect(settled?.pendingPlanModeRequest).toBeUndefined()
  })
})
