import './hermetic-config-root.ts'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SessionManager, createManagedSession, applyClaudeLegacySafeAdjudication } from '../SessionManager.ts'
import { setInvocationLlmConnections, clearInvocationLlmConnections } from '@polo-ai/shared/config'

// POO-565 U7 (Q20/Q21): the Claude-backend plan-mode gate. This release
// limits the new plan chain to the Pi backend; a user-owned Anthropic key
// connection ("self-anthro") gets explicit refusal (never half support).

const selfAnthro = {
  slug: 'self-anthro',
  name: 'Anthropic (API Key)',
  providerType: 'anthropic' as const,
  authType: 'api_key' as const,
  createdAt: 1,
}
const piConn = {
  slug: 'pi-conn',
  name: 'Pi managed',
  providerType: 'pi' as const,
  authType: 'api_key' as const,
  createdAt: 2,
}

describe('plan-mode backend gate (POO-565 U7)', () => {
  let tmpRoot: string
  let sm: SessionManager
  const events: Array<Record<string, unknown>> = []

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-plan-backend-gate-'))
    sm = new SessionManager({ workspace: { id: 'ws_gate', name: 'Gate WS', rootPath: tmpRoot, createdAt: Date.now() } as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    ;(sm as unknown as { sendEvent: (event: unknown, workspaceId?: string) => void }).sendEvent = (event) => {
      events.push(event as Record<string, unknown>)
    }
    // The invocation seam (host-billing-transport.test.ts recipe) installs the
    // connection fixtures without touching the machine's real config.
    setInvocationLlmConnections([selfAnthro, piConn], 'pi-conn')
  })

  afterEach(() => {
    clearInvocationLlmConnections()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it("createSession default policy 'prefer' demotes the plan overlay on a Claude-backend session (no failure)", async () => {
    const created = await sm.createSession('ws_gate', {
      planMode: true,
      llmConnection: 'self-anthro',
    })
    expect((created as unknown as { planMode?: boolean }).planMode).toBe(false)
  })

  it("createSession policy 'require' throws PLAN_MODE_BACKEND_UNSUPPORTED on a Claude-backend session", async () => {
    let thrown: unknown
    try {
      await sm.createSession('ws_gate', { planMode: true, planModePolicy: 'require', llmConnection: 'self-anthro' })
    } catch (error) {
      thrown = error
    }
    expect((thrown as Error | undefined)?.message).toBe('PLAN_MODE_BACKEND_UNSUPPORTED')
  })

  it('a Pi-backend session keeps the plan overlay under both policies', async () => {
    const preferred = await sm.createSession('ws_gate', { planMode: true, llmConnection: 'pi-conn' })
    expect((preferred as unknown as { planMode?: boolean }).planMode).toBe(true)

    const required = await sm.createSession('ws_gate', { planMode: true, planModePolicy: 'require', llmConnection: 'pi-conn' })
    expect((required as unknown as { planMode?: boolean }).planMode).toBe(true)
  })

  it('setSessionPlanMode(true) on a Claude-backend session refuses: {ok:false}, state unchanged, plan_mode_unsupported event', async () => {
    const created = await sm.createSession('ws_gate', { permissionMode: 'ask', llmConnection: 'self-anthro' })
    const sessionId = created.id
    const managed = (sm as unknown as { sessions: Map<string, { planMode?: boolean }> }).sessions.get(sessionId)!

    const result = sm.setSessionPlanMode(sessionId, true)
    expect(result).toEqual({ ok: false, reason: 'backend_unsupported' })
    expect(managed.planMode).toBe(false)
    expect(events.some(e => e.type === 'plan_mode_unsupported' && e.reason === 'backend_unsupported')).toBe(true)
    expect(events.some(e => e.type === 'plan_mode_changed')).toBe(false)

    // Turning OFF is always allowed — a demoted session must settle.
    expect(sm.setSessionPlanMode(sessionId, false)).toEqual({ ok: true })
  })

  it('setSessionPlanMode(true) on a Pi-backend session succeeds', async () => {
    const created = await sm.createSession('ws_gate', { permissionMode: 'ask', llmConnection: 'pi-conn' })
    const result = sm.setSessionPlanMode(created.id, true)
    expect(result).toEqual({ ok: true })
    const managed = (sm as unknown as { sessions: Map<string, { planMode?: boolean }> }).sessions.get(created.id)!
    expect(managed.planMode).toBe(true)
    expect(events.some(e => e.type === 'plan_mode_changed' && e.planMode === true)).toBe(true)
  })

  it('setSessionConnection onto a Claude backend closes a live overlay and explains why', async () => {
    const created = await sm.createSession('ws_gate', { planMode: true, llmConnection: 'pi-conn' })
    expect((created as unknown as { planMode?: boolean }).planMode).toBe(true)

    await sm.setSessionConnection(created.id, 'self-anthro')

    const managed = (sm as unknown as { sessions: Map<string, { planMode?: boolean }> }).sessions.get(created.id)!
    expect(managed.planMode).toBe(false)
    expect(events.some(e => e.type === 'plan_mode_unsupported' && e.reason === 'backend_unsupported')).toBe(true)
  })

  it('adjudication A: ANY plan-ON state demotes on Claude ({ask,ON} legacy safe AND {allow-all,ON}), survives on Pi', () => {
    const mkManaged = (llmConnection: string, permissionMode: 'ask' | 'allow-all') => {
      const workspace = { id: 'ws_gate', name: 'Gate WS', rootPath: tmpRoot, createdAt: Date.now() }
      return createManagedSession(
        { id: `adj-${llmConnection}-${permissionMode}-${Math.random().toString(36).slice(2, 6)}`, permissionMode, planMode: true, llmConnection },
        workspace as never,
        { messagesLoaded: true },
      )
    }

    // Stored legacy 'safe' ({ask, ON} can only come from that spelling) on a
    // Claude backend → plan OFF (no half support).
    const claude = mkManaged('self-anthro', 'ask')
    applyClaudeLegacySafeAdjudication(claude)
    expect(claude.permissionMode).toBe('ask')
    expect(claude.planMode).toBe(false)

    // Review P2-4 (Plan §6「Claude 会话开关恒 false」): the {allow-all, ON}
    // spelling demotes the SAME way — a Claude session can never legitimately
    // hold the overlay (the U7 gate refuses it everywhere), so a header that
    // carries it is exactly the state adjudication A exists to catch. The
    // BASE mode is preserved (not the old setSessionConnection demotion to a
    // narrower mode).
    const allowOn = mkManaged('self-anthro', 'allow-all')
    applyClaudeLegacySafeAdjudication(allowOn)
    expect(allowOn.permissionMode).toBe('allow-all')
    expect(allowOn.planMode).toBe(false)

    // Same stored states on a Pi backend keep the overlay.
    const pi = mkManaged('pi-conn', 'ask')
    applyClaudeLegacySafeAdjudication(pi)
    expect(pi.planMode).toBe(true)
    const piAllowOn = mkManaged('pi-conn', 'allow-all')
    applyClaudeLegacySafeAdjudication(piAllowOn)
    expect(piAllowOn.planMode).toBe(true)
  })

  it('planModeSupportedForSession mirrors the gate (POO-566 seam)', async () => {
    const { planModeSupportedForSession } = await import('../SessionManager.ts')
    const claude = await sm.createSession('ws_gate', { llmConnection: 'self-anthro' })
    const pi = await sm.createSession('ws_gate', { llmConnection: 'pi-conn' })
    expect(planModeSupportedForSession({ llmConnection: 'self-anthro', workspace: { rootPath: tmpRoot } })).toBe(false)
    expect(planModeSupportedForSession({ llmConnection: 'pi-conn', workspace: { rootPath: tmpRoot } })).toBe(true)
    void claude
    void pi
  })
})
