import { describe, expect, it } from 'bun:test'
import { clampChildPermissionGate } from '../SessionManager.ts'
import { shouldAllowToolInMode } from '@polo-ai/shared/agent/mode-manager'
import { SESSION_TOOL_DEFS, getToolDefsAsJsonSchema } from '@polo-ai/session-tools-core'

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
