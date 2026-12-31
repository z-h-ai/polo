/**
 * request_user_input per-turn capability switching — Pi path (review fix #1)
 *
 * Covers both halves of the desktop → messaging → desktop contract:
 *
 * 1. Main process (PiAgent): every turn re-registers the COMPLETE session
 *    tool set with scope 'session' — the payload includes
 *    mcp__session__request_user_input for desktop turns and omits it for
 *    non-desktop turns.
 * 2. Subprocess (ProxyToolRegistry): session-scope registration REPLACES the
 *    session tool set (a tool omitted after a desktop registration is
 *    actually removed — the old merge-by-name semantics kept it visible),
 *    and pool-scope (MCP/API source) tools REPLACE their scope too
 *    (POO-639 D1: omission is removal, an empty pool set clears it).
 */

import { describe, expect, it } from 'bun:test'
import { createMockBackendConfig, createMockWorkspace } from './test-utils.ts'
import { ProxyToolRegistry, type ProxyToolDef } from '../../../../pi-agent-server/src/proxy-tool-registry.ts'

const { PiAgent } = await import('../pi-agent.ts')
type PiAgentType = import('../pi-agent.ts').PiAgent

const RUI = 'mcp__session__request_user_input'
const OTHER_TOOL = 'mcp__session__config_validate'

function defs(allowRui: boolean): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
  const base = [{ name: OTHER_TOOL, description: 'validate', inputSchema: {} }]
  return allowRui
    ? [...base, { name: RUI, description: 'ask', inputSchema: {} }]
    : base
}

describe('request_user_input Pi capability switching (desktop → messaging → desktop)', () => {
  it('main process re-registers the full session tool set with the current capability bit each turn', async () => {
    const config = createMockBackendConfig({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      provider: 'pi' as any,
      model: '',
      isHeadless: true,
      workspace: createMockWorkspace({ rootPath: '/tmp/pi-switch-test' }),
    })
    const agent = new PiAgent(config) as PiAgentType
    const sent: Array<{ type: string; scope?: string; tools: Array<{ name: string }> }> = []
    ;(agent as unknown as { send: (cmd: unknown) => void }).send = (cmd: unknown) => {
      sent.push(cmd as { type: string; scope?: string; tools: Array<{ name: string }> })
    }

    const register = (allow: boolean) => {
      ;(agent as unknown as { allowRequestUserInput: boolean }).allowRequestUserInput = allow
      ;(agent as unknown as { sendSessionToolRegistration: () => void }).sendSessionToolRegistration()
    }

    // Desktop turn — tool visible
    register(true)
    // Messaging turn — tool must be omitted from the registration payload
    register(false)
    // Desktop again — tool must come back
    register(true)

    const registrations = sent.filter(m => m.type === 'register_tools' && m.scope === 'session')
    expect(registrations).toHaveLength(3)

    expect(registrations[0]!.tools.some(t => t.name === RUI)).toBe(true)
    expect(registrations[1]!.tools.some(t => t.name === RUI)).toBe(false)
    expect(registrations[2]!.tools.some(t => t.name === RUI)).toBe(true)

    // Session registrations never use the legacy merge scope
    expect(registrations.every(m => m.scope === 'session')).toBe(true)
  })

  it('subprocess replaces the session tool set and preserves pool tools across the switch', () => {
    const registry = new ProxyToolRegistry()
    const poolTool: ProxyToolDef = { name: 'mcp__linear__list_issues', description: 'issues', inputSchema: {} }

    // Desktop turn
    registry.register('session', defs(true))
    registry.register('pool', [poolTool])
    expect(registry.has(RUI)).toBe(true)
    expect(registry.has(OTHER_TOOL)).toBe(true)
    expect(registry.has(poolTool.name)).toBe(true)
    expect(registry.toolsChanged).toBe(true)
    registry.markConsumed()

    // Messaging turn — request_user_input must be REMOVED (old merge
    // semantics kept it registered; replace semantics fail closed)
    registry.register('session', defs(false))
    expect(registry.has(RUI)).toBe(false)
    expect(registry.has(OTHER_TOOL)).toBe(true)
    // Pool tool survives the session-scope replacement
    expect(registry.has(poolTool.name)).toBe(true)
    expect(registry.toolsChanged).toBe(true)
    registry.markConsumed()

    // Desktop again — tool returns
    registry.register('session', defs(true))
    expect(registry.has(RUI)).toBe(true)
    expect(registry.has(poolTool.name)).toBe(true)
  })

  it('pool-scope registration REPLACES the set: omission is removal, empty set clears (POO-639 D1)', () => {
    const registry = new ProxyToolRegistry()
    const poolA: ProxyToolDef = { name: 'mcp__linear__list_issues', description: 'a', inputSchema: {} }
    const poolB: ProxyToolDef = { name: 'mcp__gmail__search', description: 'b', inputSchema: {} }

    registry.register('pool', [poolA, poolB])
    expect(registry.has(poolA.name)).toBe(true)
    expect(registry.has(poolB.name)).toBe(true)
    registry.markConsumed()

    // [A,B] → [B]: A must be REMOVED (the old merge-by-name semantics kept
    // it — the POO-639 ghost), B survives, and the shrink flags toolsChanged
    // so the next turn's recreated Pi session sees the smaller set.
    registry.register('pool', [poolB])
    expect(registry.has(poolA.name)).toBe(false)
    expect(registry.has(poolB.name)).toBe(true)
    expect(registry.toolsChanged).toBe(true)
    registry.markConsumed()

    // [] → the pool scope clears entirely (empty set = all sources gone).
    registry.register('pool', [])
    expect(registry.has(poolA.name)).toBe(false)
    expect(registry.has(poolB.name)).toBe(false)
    expect(registry.tools).toHaveLength(0)
    expect(registry.toolsChanged).toBe(true)
    registry.markConsumed()

    // Session-scope replacement is unaffected by pool shrinkage: swapping the
    // session set only swaps the session domain.
    registry.register('session', defs(true))
    expect(registry.has(RUI)).toBe(true)
    expect(registry.has(OTHER_TOOL)).toBe(true)
    expect(registry.tools).toHaveLength(2)
    registry.markConsumed()
    registry.register('session', defs(false))
    expect(registry.has(RUI)).toBe(false)
    expect(registry.has(OTHER_TOOL)).toBe(true)
    expect(registry.toolsChanged).toBe(true)
    registry.markConsumed()

    // Re-sending the identical set is a no-op: toolsChanged must NOT turn red.
    registry.register('session', defs(false))
    expect(registry.toolsChanged).toBe(false)
    registry.register('pool', [])
    expect(registry.toolsChanged).toBe(false)
    registry.register('pool', [poolA])
    expect(registry.toolsChanged).toBe(true)
    registry.markConsumed()
    registry.register('pool', [poolA])
    expect(registry.toolsChanged).toBe(false)
    // A description/schema UPDATE on the same name still counts as a change.
    registry.register('pool', [{ ...poolA, description: 'a2' }])
    expect(registry.toolsChanged).toBe(true)
    const updated = registry.tools.find(t => t.name === poolA.name)
    expect(updated?.description).toBe('a2')
  })
})
