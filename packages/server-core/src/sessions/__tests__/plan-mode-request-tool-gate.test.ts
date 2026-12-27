import './hermetic-config-root.ts'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  SessionManager,
  createManagedSession,
  computePlanModeRequestEligibility,
  computeAllowPlanModeRequestEligibility,
  planModeSupportedForSession,
} from '../SessionManager.ts'
import { setInvocationLlmConnections, clearInvocationLlmConnections } from '@polo-ai/shared/config'

// POO-566 D4: the request_plan_mode tool's registration gate. The SessionManager
// folds the per-turn verdict (U7 backend support × U8 desktop-only matrix) into
// agent.allowPlanModeRequest; the adapters only hide/show the tool. The gate
// trio: a desktop Pi session arms it; a Claude-backend session never does
// (not registered, not registered-then-refusing); every unattended entry
// (automation / messaging / internal) stays closed.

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

describe('request_plan_mode registration gate (POO-566 D4)', () => {
  let tmpRoot: string
  let sm: SessionManager

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-plan-request-gate-'))
    sm = new SessionManager({ workspace: { id: 'ws_gate', name: 'Gate WS', rootPath: tmpRoot, createdAt: Date.now() } as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    setInvocationLlmConnections([selfAnthro, piConn], 'pi-conn')
  })

  afterEach(() => {
    clearInvocationLlmConnections()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  /** A managed session with a stub agent, then the private per-turn flag application. */
  function applyTurn(sessionId: string, invocationSource: 'desktop' | 'automation' | 'messaging' | 'internal', llmConnection: string, overrides: Record<string, unknown> = {}, turnOptions?: { planReviewCapable?: boolean }): { agent: Record<string, unknown> } {
    const workspace = { id: 'ws_gate', name: 'Gate WS', rootPath: tmpRoot, createdAt: Date.now() }
    const agent: Record<string, unknown> = {
      setCurrentTurnInvocationSource: () => {},
    }
    const managed = createManagedSession(
      {
        id: sessionId,
        permissionMode: 'ask',
        llmConnection,
        ...overrides,
      },
      workspace as never,
      {
        messagesLoaded: true,
        agent: agent as never,
      },
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    mkdirSync(join(tmpRoot, 'sessions', sessionId), { recursive: true })
    ;(sm as unknown as { applyTurnInvocationSource: (m: unknown, s: string, o?: { planReviewCapable?: boolean }) => void })
      .applyTurnInvocationSource.call(sm, managed, invocationSource, turnOptions)
    return { agent }
  }

  it('a desktop attended turn on a Pi backend arms the tool (the visible case)', () => {
    const { agent } = applyTurn('gate-desktop-pi', 'desktop', 'pi-conn')
    expect(agent.allowPlanModeRequest).toBe(true)
    // The seam the verdict is built from stays consistent.
    expect(planModeSupportedForSession({ llmConnection: 'pi-conn', workspace: { rootPath: tmpRoot } })).toBe(true)
  })

  it('a desktop turn on a Claude backend never arms the tool (U7: not registered, not refusing)', () => {
    const { agent } = applyTurn('gate-desktop-claude', 'desktop', 'self-anthro')
    expect(agent.allowPlanModeRequest).toBe(false)
    expect(planModeSupportedForSession({ llmConnection: 'self-anthro', workspace: { rootPath: tmpRoot } })).toBe(false)
  })

  it('unattended entries never arm the tool (automation / messaging / internal)', () => {
    const automation = applyTurn('gate-automation', 'automation', 'pi-conn')
    expect(automation.agent.allowPlanModeRequest).toBe(false)

    // POO-566 review P2: the review capability rides the turnOptions argument
    // (applyTurnInvocationSource's third parameter) — the old overrides key
    // activeTurnPlanReviewCapable was a dead setting createManagedSession
    // never read.
    const messaging = applyTurn('gate-messaging', 'messaging', 'pi-conn', {}, { planReviewCapable: true })
    expect(messaging.agent.allowPlanModeRequest).toBe(false)

    const internal = applyTurn('gate-internal', 'internal', 'pi-conn')
    expect(internal.agent.allowPlanModeRequest).toBe(false)
  })

  it('hidden and mini desktop sessions never arm the tool (no capsule surface)', () => {
    const hidden = applyTurn('gate-hidden', 'desktop', 'pi-conn', { hidden: true })
    expect(hidden.agent.allowPlanModeRequest).toBe(false)

    const mini = applyTurn('gate-mini', 'desktop', 'pi-conn', { systemPromptPreset: 'mini' })
    expect(mini.agent.allowPlanModeRequest).toBe(false)
  })

  it('the pure matrices stay aligned: U8 desktop-only shape and the U7 × U8 fold', () => {
    expect(computePlanModeRequestEligibility('desktop', false, false)).toBe(true)
    expect(computePlanModeRequestEligibility('desktop', true, false)).toBe(false)
    expect(computePlanModeRequestEligibility('desktop', false, true)).toBe(false)
    expect(computePlanModeRequestEligibility('messaging', false, false)).toBe(false)
    expect(computePlanModeRequestEligibility('automation', false, false)).toBe(false)
    expect(computePlanModeRequestEligibility('internal', false, false)).toBe(false)

    // The fold: backend support is a hard gate even on a desktop matrix hit.
    expect(computeAllowPlanModeRequestEligibility({ invocationSource: 'desktop', hidden: false, isMini: false, planBackendSupported: true })).toBe(true)
    expect(computeAllowPlanModeRequestEligibility({ invocationSource: 'desktop', hidden: false, isMini: false, planBackendSupported: false })).toBe(false)
    expect(computeAllowPlanModeRequestEligibility({ invocationSource: 'automation', hidden: false, isMini: false, planBackendSupported: true })).toBe(false)
  })
})
