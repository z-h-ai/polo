/**
 * POO-639 D1 — pool registration with the Pi subprocess is UNCONDITIONAL and
 * REPLACE-semantics end to end:
 *
 * 1. registerPoolToolsWithSubprocess sends register_tools scope:'pool' even
 *    for an EMPTY pool set — the subprocess's replace-semantics registry
 *    needs the empty set to actually clear source tools (pre-fix the
 *    proxyDefs.length>0 gate swallowed it, so the last tool could never be
 *    removed: the POO-639 "ghost").
 * 2. User-source-disable regression (the pinned side-fix): SessionManager
 *    answers a disable with agent.setSourceServers({}, {}, []) — through the
 *    REAL PiAgent.setSourceServers chain (pool sync → getProxyToolDefs →
 *    register) that must land as an empty pool registration. Pre-fix no
 *    message went out and the disabled source's tools stayed callable.
 *
 * Stub + sent-capture style of pi-managed-tool-policy.test.ts.
 */
import { expect, test } from 'bun:test'
import { PiAgent } from '../pi-agent'

type PoolDef = { name: string; description: string; inputSchema: Record<string, unknown> }

function agent() {
  let poolDefs: PoolDef[] = []
  const value = new PiAgent({
    provider: 'pi',
    workspace: { id: 'pool-reg', name: 'PoolReg', rootPath: '/tmp/pool-reg' },
    isHeadless: true,
    mcpPool: {
      getProxyToolDefs: () => poolDefs,
      isProxyTool: () => true,
      async callTool() { return { content: 'BAD', isError: false } },
      async sync() {},
    },
  } as never) as never as {
    registerPoolToolsWithSubprocess(): void
    setSourceServers(mcpServers: unknown, apiServers: unknown, intendedSlugs?: string[]): Promise<void>
    send: (message: unknown) => void
  }
  const sent: Array<{ type: string; scope?: string; tools: PoolDef[] }> = []
  value.send = (message: unknown) => sent.push(message as { type: string; scope?: string; tools: PoolDef[] })
  return {
    value,
    sent,
    setPoolDefs: (defs: PoolDef[]) => { poolDefs = defs },
  }
}

test('an EMPTY pool set is still registered with the subprocess (POO-639 D1)', () => {
  const { value, sent } = agent()
  value.registerPoolToolsWithSubprocess()
  expect(sent).toEqual([{ type: 'register_tools', tools: [], scope: 'pool' }])
})

test('a non-empty pool set still registers its complete set (scope pool)', () => {
  const { value, sent, setPoolDefs } = agent()
  setPoolDefs([
    { name: 'mcp__linear__list_issues', description: 'issues', inputSchema: {} },
    { name: 'mcp__gmail__search', description: 'search', inputSchema: {} },
  ])
  value.registerPoolToolsWithSubprocess()
  expect(sent).toHaveLength(1)
  expect(sent[0]!.scope).toBe('pool')
  expect(sent[0]!.tools.map(t => t.name)).toEqual(['mcp__linear__list_issues', 'mcp__gmail__search'])
})

test('disabling the last user source re-registers an EMPTY pool set (ghost-tool fix, POO-639 D1)', async () => {
  const { value, sent, setPoolDefs } = agent()

  // Turn 1 — the user's "linear" source is active: pool exposes its tool.
  setPoolDefs([{ name: 'mcp__linear__list_issues', description: 'issues', inputSchema: {} }])
  await value.setSourceServers({ linear: { type: 'stdio', command: 'fixture' } } as never, {}, ['linear'])
  expect(sent).toHaveLength(1)
  expect(sent[0]!.type).toBe('register_tools')
  expect(sent[0]!.scope).toBe('pool')
  expect(sent[0]!.tools.map(t => t.name)).toEqual(['mcp__linear__list_issues'])

  // Turn 2 — the user disables the only source (setSessionSources →
  // setSourceServers({}, {}, [])): the REAL chain must land an empty pool
  // registration. Pre-fix nothing was sent here and the subprocess kept the
  // ghost tool.
  setPoolDefs([])
  sent.length = 0
  await value.setSourceServers({}, {}, [])
  expect(sent).toEqual([{ type: 'register_tools', tools: [], scope: 'pool' }])
})
