/**
 * POO-516 R2 B5 — the escalated judge tier rides the CONNECTION DEFAULT
 * model with a REAL thinking level on BOTH backends:
 *
 *  - Claude: `runMiniCompletion(prompt, {thinkingLevel})` pins `model` to the
 *    agent's runtime model (this._model — what the factory resolved from the
 *    connection) and resolves the thinking budget against THAT model (the
 *    pre-fix behavior resolved against the MINI identity — a non-Claude mini
 *    meant the escalated call ran with thinking fully off, and the model fell
 *    to the SDK/CLI default).
 *  - Pi: the wire `mini_completion` request carries `model` +
 *    `thinkingLevel` so the subprocess's queryLlm runs the ephemeral session
 *    on the default model with the level override (pre-fix: mini model,
 *    thinking pinned off).
 *  - The QUICK tier (no opts) stays byte-identical on both backends.
 */
import { describe, expect, mock, test } from 'bun:test'
import { PiAgent } from '../pi-agent.ts'
import type { BackendConfig } from '../backend/types.ts'

const seen: Array<{ options: any }> = []
// Resolved by RELATIVE path: this package does not declare the SDK (only the
// shared agent module uses it), so the bare specifier doesn't resolve from
// the test's context.
const SDK_SPEC = '../../../../../node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs'
const actual = await import(SDK_SPEC)
mock.module(SDK_SPEC, () => ({
  ...actual,
  query: (args: { options: any }) => {
    seen.push(args)
    return (async function* () {
      yield { type: 'assistant', message: { content: [{ type: 'text', text: '{"gesture":"none","confidence":0.9}' }] } }
    })()
  },
}))

const { ClaudeAgent } = await import('../claude-agent.ts')

function claudeThis(miniModel: string): any {
  return {
    config: { miniModel, providerType: 'anthropic' },
    _model: 'claude-sonnet-4-6',
    sessionStorage: { owner: 'desktop' },
    modeSessionId: 's',
    // Faithful: getDefaultOptions() never carries `model` (the CLI default
    // would otherwise decide the escalated tier's model).
    getInvocationDefaultOptions() { return { env: {} } },
  }
}

describe('mini_completion escalated tier (R2 B5)', () => {
  test('Claude backend: both mini identities ride the connection default model with real thinking', async () => {
    for (const [label, mini] of [
      ['mini=haiku', 'claude-haiku-4-5'],
      ['mini=non-Claude', 'deepseek-flash'],
    ] as const) {
      seen.length = 0
      await ClaudeAgent.prototype.runMiniCompletion.call(claudeThis(mini), 'judge', { thinkingLevel: 'high' })
      const o = seen[0]!.options
      expect(o.model).toBe('claude-sonnet-4-6')
      // Resolved against the ACTUAL model (claude-sonnet-4-6 → adaptive), never the mini identity.
      expect(o.thinking).toEqual({ type: 'adaptive' })
      expect(o.effort).toBe('high')
    }
  })

  test('Claude backend: the QUICK tier stays byte-identical (mini model, thinking off)', async () => {
    seen.length = 0
    await ClaudeAgent.prototype.runMiniCompletion.call(claudeThis('claude-haiku-4-5'), 'judge')
    expect(seen[0]!.options.model).toBe('claude-haiku-4-5')
    expect(seen[0]!.options.thinking).toEqual({ type: 'disabled' })
  })

  test('Pi backend: the escalated wire request carries model + thinkingLevel; the default request stays bare', async () => {
    const config: BackendConfig = {
      provider: 'pi',
      workspace: { id: 'ws-test', name: 'Test Workspace', rootPath: '/tmp/polo-ai-test' } as never,
      session: { id: 'session-test', workspaceRootPath: '/tmp/polo-ai-test', createdAt: Date.now(), lastUsedAt: Date.now() } as never,
      isHeadless: true,
      model: 'pi/claude-sonnet-4-6',
    }
    const agent = new PiAgent(config)
    ;(agent as unknown as { _model: string })._model = 'pi/claude-sonnet-4-6'
    const sent: Array<Record<string, unknown>> = []
    // Capture the wire message AND settle the pending completion immediately
    // (no subprocess in this test — the race would otherwise wait out the
    // LLM query timeout).
    ;(agent as unknown as { send: (cmd: Record<string, unknown>) => void }).send = (cmd) => {
      sent.push(cmd)
      const pending = (agent as unknown as {
        pendingMiniCompletions: Map<string, { resolve: (text: string | null) => void }>
      }).pendingMiniCompletions.get(cmd.id as string)
      pending?.resolve('ok')
    }
    ;(agent as unknown as { ensureSubprocess: () => Promise<void> }).ensureSubprocess = async () => {}

    await agent.runMiniCompletion('judge', { thinkingLevel: 'high' })
    const escalatedMsg = sent.find(cmd => cmd.type === 'mini_completion') as Record<string, unknown> | undefined
    expect(escalatedMsg).toBeTruthy()
    expect(escalatedMsg!.model).toBe('pi/claude-sonnet-4-6')
    expect(escalatedMsg!.thinkingLevel).toBe('high')

    sent.length = 0
    await agent.runMiniCompletion('title this session')
    const quickMsg = sent.find(cmd => cmd.type === 'mini_completion') as Record<string, unknown> | undefined
    expect(quickMsg).toBeTruthy()
    expect(quickMsg!.model).toBeUndefined()
    expect(quickMsg!.thinkingLevel).toBeUndefined()

    agent.destroy()
  })
})
