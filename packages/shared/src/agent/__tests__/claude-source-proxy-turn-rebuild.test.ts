/**
 * POO-639 D1 (测试锚点⑦) — the Claude backend stays correct across a
 * source disconnect: source proxy servers are rebuilt PER TURN inside chat()
 * (claude-agent.ts createSourceProxyServers from the centralized pool), so
 * after a disconnect the source's tools are gone from the very next turn —
 * no registration protocol involved, unlike the Pi path that D1's three
 * cuts fix.
 *
 * Harness of canonical-skill-claude-hook.test.ts: mock ONLY the SDK `query`,
 * keep every other SDK export real, run the REAL ClaudeAgent.chat and
 * capture options.mcpServers keys per query.
 */
import { expect, it, mock } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent } from '@polo-ai/core/types'
import { createMockBackendConfig, createMockWorkspace, createMockSession } from './test-utils.ts'

const sdk = await import('@anthropic-ai/claude-agent-sdk')
const mcpServerKeysSeen: string[][] = []
mock.module('@anthropic-ai/claude-agent-sdk', () => ({ ...sdk, query: ({ options }: { options: { mcpServers?: Record<string, unknown> } }) => {
  mcpServerKeysSeen.push(Object.keys(options?.mcpServers ?? {}))
  return { async *[Symbol.asyncIterator]() { yield { type: 'result', subtype: 'success', result: 'unit result', usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0, duration_ms: 0, duration_api_ms: 0, num_turns: 1, session_id: 'sdk-unit' } }, close() {} }
} }))
const { ClaudeAgent } = await import('../claude-agent.ts')

async function drain(turn: AsyncGenerator<AgentEvent>) {
  const errors: unknown[] = []
  for await (const event of turn) if (event.type === 'error') errors.push(event)
  expect(errors).toEqual([])
}

it('Claude path rebuilds source proxies per turn: a disconnected source is absent from the next turn (POO-639 D1 ⑦)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'claude-source-rebuild-'))
  let connectedSlugs: string[] = ['linear']
  const poolStub = {
    getConnectedSlugs: () => connectedSlugs,
    getTools: (slug: string) => slug === 'linear'
      ? [{ name: 'list_issues', description: 'issues', inputSchema: { type: 'object', properties: {} } }]
      : [],
    callTool: async () => ({ content: '', isError: false }),
    disconnectAll: async () => {},
  }
  const agent = new ClaudeAgent({
    ...createMockBackendConfig({
      workspace: createMockWorkspace({ rootPath: root }),
      session: createMockSession({ id: 'claude-source-rebuild', workspaceRootPath: root, workingDirectory: root }),
    }),
    mcpPool: poolStub,
    sessionCallbackOwnerToken: 'claude-source-rebuild-owner',
  } as never)
  try {
    // Turn 1 — the "linear" source is connected: its proxy server rides the
    // query options.
    await drain(agent.chat('turn one'))
    expect(mcpServerKeysSeen.length).toBeGreaterThanOrEqual(1)
    expect(mcpServerKeysSeen.at(-1)).toContain('linear')

    // The source disconnects between turns (pool-side sync). Claude rebuilds
    // createSourceProxyServers every chat() — the next turn must NOT carry it.
    connectedSlugs = []
    await drain(agent.chat('turn two'))
    expect(mcpServerKeysSeen.at(-1)).not.toContain('linear')
  } finally { agent.destroy(); await rm(root, { recursive: true, force: true }) }
})
