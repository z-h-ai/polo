import './hermetic-config-root.ts'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { clampChildPermissionGate, createManagedSession, SessionManager, SPAWN_PLAN_MODE_UNSUPPORTED_MESSAGE } from '../SessionManager.ts'
import { shouldAllowToolInMode } from '@polo-ai/shared/agent/mode-manager'
import { SESSION_TOOL_DEFS, getToolDefsAsJsonSchema } from '@polo-ai/session-tools-core'
import { setInvocationLlmConnections, clearInvocationLlmConnections } from '@polo-ai/shared/config'

// POO-565 U6 (D19): the spawn_session child clamp. A plan-ON parent forces
// the child read-only (planMode true unconditionally) and rejects an
// explicitly looser permission mode; a plan-off parent spawns exactly like
// before. The read-only consequence is proven at the SAME enforcement point
// the child's agent runs (shouldAllowToolInMode with the clamped gate).

const WRITE_PROBE = { toolName: 'Write', input: { file_path: '/tmp/outside.txt' } } as const

function verdictAllowsWrite(gate: { permissionMode: 'ask' | 'allow-all'; planMode: boolean }): boolean {
  return shouldAllowToolInMode(WRITE_PROBE.toolName, WRITE_PROBE.input, gate).allowed
}

describe('spawn-plan clamp (POO-565 U6 / D19)', () => {
  it('plan-ON ask parent, unspecified mode → child inherits {ask, plan ON} and its write is REJECTED', () => {
    const clamp = clampChildPermissionGate({ parentPlanMode: true, parentPermissionMode: 'ask' })
    expect(clamp).toEqual({ verdict: 'ok', permissionMode: 'ask', planMode: true })
    // The child runs with this gate — writing a file outside the plan
    // exceptions is denied at the same gate the child's agent consults.
    expect(verdictAllowsWrite({ permissionMode: 'ask', planMode: true })).toBe(false)
  })

  it('plan-ON ask parent requesting allow-all → the WHOLE dispatch is rejected (SPAWN_PERMISSION_LOOSENING_REJECTED)', () => {
    const clamp = clampChildPermissionGate({ requested: 'allow-all', parentPlanMode: true, parentPermissionMode: 'ask' })
    expect(clamp).toEqual({ verdict: 'rejected-loosening' })
  })

  it('plan-ON allow-all parent requesting allow-all → child keeps allow-all but STAYS read-only', () => {
    const clamp = clampChildPermissionGate({ requested: 'allow-all', parentPlanMode: true, parentPermissionMode: 'allow-all' })
    expect(clamp).toEqual({ verdict: 'ok', permissionMode: 'allow-all', planMode: true })
    // Equal mode, still no writes — the overlay, not the base mode, gates.
    expect(verdictAllowsWrite({ permissionMode: 'allow-all', planMode: true })).toBe(false)
  })

  it('plan-ON allow-all parent requesting ask → the tighter mode is adopted, overlay stays on', () => {
    const clamp = clampChildPermissionGate({ requested: 'ask', parentPlanMode: true, parentPermissionMode: 'allow-all' })
    expect(clamp).toEqual({ verdict: 'ok', permissionMode: 'ask', planMode: true })
  })

  it('plan-OFF parent → today\'s behavior verbatim (explicit request wins, else parent mode, no overlay)', () => {
    expect(clampChildPermissionGate({ requested: 'allow-all', parentPlanMode: false, parentPermissionMode: 'ask' }))
      .toEqual({ verdict: 'ok', permissionMode: 'allow-all', planMode: false })
    expect(clampChildPermissionGate({ parentPlanMode: false, parentPermissionMode: 'allow-all' }))
      .toEqual({ verdict: 'ok', permissionMode: 'allow-all', planMode: false })
    // And the loosening rejection does NOT fire for a plan-off parent.
    expect(verdictAllowsWrite({ permissionMode: 'allow-all', planMode: false })).toBe(true)
  })

  it('grandchildren re-clamp layer by layer (the child\'s own gate is the next parent)', () => {
    // Parent {ask, plan ON} spawned the child {ask, plan ON}; the child now
    // spawns a grandchild — the same clamp applies against the CHILD's gate.
    const grandchild = clampChildPermissionGate({ requested: 'allow-all', parentPlanMode: true, parentPermissionMode: 'ask' })
    expect(grandchild).toEqual({ verdict: 'rejected-loosening' })
    const grandchildInherit = clampChildPermissionGate({ parentPlanMode: true, parentPermissionMode: 'ask' })
    expect(grandchildInherit).toEqual({ verdict: 'ok', permissionMode: 'ask', planMode: true })
  })

  it('spawn_session tool metadata: plan mode no longer blocks the tool, and the mode enum is narrowed', () => {
    const def = SESSION_TOOL_DEFS.find(d => d.name === 'spawn_session')
    expect(def?.safeMode).toBe('allow')
    // The MODEL-FACING schema (zod → JSON Schema) no longer offers 'safe'.
    const wire = getToolDefsAsJsonSchema({}).find(d => d.name === 'spawn_session')
    const permissionMode = (wire?.inputSchema as { properties?: { permissionMode?: { type?: string; enum?: string[] } } })
      ?.properties?.permissionMode
    expect(permissionMode?.enum).toEqual(['ask', 'allow-all'])
  })
})

// ---------------------------------------------------------------------------
// POO-565 review P1-2: the dispatch-level clamp bypass. A plan-ON parent with
// a model-specified (or inherited) Claude connection previously spawned the
// child with 'prefer' — the overlay silently DEMOTED — leaving a writable
// {allow-all, plan OFF} child exactly where the D19 threat model lives (the
// model chose the connection itself). The dispatch now REQUIRES the overlay.
// ---------------------------------------------------------------------------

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

describe('spawn dispatch keeps the plan clamp (POO-565 review P1-2)', () => {
  let tmpRoot: string
  let sm: SessionManager
  const events: Array<Record<string, unknown>> = []

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-spawn-clamp-'))
    sm = new SessionManager({ workspace: { id: 'ws_clamp', name: 'Clamp WS', rootPath: tmpRoot, createdAt: Date.now() } as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    ;(sm as unknown as { sendEvent: (event: unknown, workspaceId?: string) => void }).sendEvent = (event) => {
      events.push(event as Record<string, unknown>)
    }
    // The dispatch resolves the caller's trusted scope first; the fixture has
    // no committed account fence, so stub the scope the way a real bound
    // parent would present it.
    ;(sm as unknown as { managedTrustedScope: () => unknown }).managedTrustedScope = () => ({
      accountId: 'acc-1',
      productSpaceId: 'space-1',
      workspaceId: 'ws_clamp',
    })
    ;(sm as unknown as { sendMessage: () => Promise<void> }).sendMessage = async () => {}
    setInvocationLlmConnections([selfAnthro, piConn], 'pi-conn')
  })

  afterEach(() => {
    clearInvocationLlmConnections()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function seedParent(overrides: Record<string, unknown> = {}) {
    const workspace = { id: 'ws_clamp', slug: 'clamp', name: 'Clamp WS', rootPath: tmpRoot, createdAt: Date.now() }
    return createManagedSession(
      {
        id: 'parent-clamp',
        permissionMode: 'allow-all',
        planMode: true,
        llmConnection: 'self-anthro',
        workspace,
        ...overrides,
      },
      workspace as never,
      { messagesLoaded: true },
    )
  }

  it('a plan-ON parent pointing at a Claude connection REJECTS the dispatch with a descriptive error', async () => {
    const parent = seedParent()
    let thrown: unknown
    try {
      await (sm as unknown as { spawnSessionFromManagedAgent: (m: unknown, r: unknown) => Promise<unknown> })
        .spawnSessionFromManagedAgent.call(sm, parent, { name: 'child', prompt: 'do work' })
    } catch (error) {
      thrown = error
    }
    // The raw PLAN_MODE_BACKEND_UNSUPPORTED code is mapped to the descriptive
    // protocol text — the model must learn WHY the dispatch was refused.
    expect((thrown as Error | undefined)?.message).toBe(SPAWN_PLAN_MODE_UNSUPPORTED_MESSAGE)
    expect(SPAWN_PLAN_MODE_UNSUPPORTED_MESSAGE).toContain('read-only')
    // Nothing was spawned.
    expect([...(sm as unknown as { sessions: Map<string, unknown> }).sessions.keys()]).not.toContain('parent-clamp')
    expect(events.some(e => e.type === 'session_created')).toBe(false)
  })

  it('a plan-ON parent on a Pi connection still spawns the read-only child', async () => {
    const parent = seedParent({ llmConnection: 'pi-conn' })
    const result = await (sm as unknown as { spawnSessionFromManagedAgent: (m: unknown, r: unknown) => Promise<{ sessionId: string; status: string }> })
      .spawnSessionFromManagedAgent.call(sm, parent, { name: 'child', prompt: 'do work' })
    expect(result.status).toBe('started')
    const spawned = (sm as unknown as { sessions: Map<string, { planMode?: boolean; permissionMode?: string }> }).sessions.get(result.sessionId)
    expect(spawned?.planMode).toBe(true)
    expect(spawned?.permissionMode).toBe('allow-all')
  })

  it('a plan-OFF parent is unaffected: the Claude connection spawns without the require gate', async () => {
    const parent = seedParent({ planMode: false })
    const result = await (sm as unknown as { spawnSessionFromManagedAgent: (m: unknown, r: unknown) => Promise<{ sessionId: string; status: string }> })
      .spawnSessionFromManagedAgent.call(sm, parent, { name: 'child', prompt: 'do work' })
    expect(result.status).toBe('started')
    const spawned = (sm as unknown as { sessions: Map<string, { planMode?: boolean }> }).sessions.get(result.sessionId)
    expect(spawned?.planMode).toBe(false)
  })
})
