import { describe, expect, it, mock, beforeEach } from 'bun:test'

/**
 * POO-534 阻塞 3 — the `call_llm` Pi tool-description supplement branches on
 * the SAME `delegateConfigured` gate as the system prompt's 换脑指引段:
 * without a configured tier the supplement must NOT point at a `delegate`
 * tool that does not exist — the pre-card spawn_session wording returns
 * verbatim. The map entry is a GETTER so every tool-build read sees the
 * current policy (admin sync lands before the per-turn tool build).
 */

const actualStorage = await import('../../config/storage.ts')
let delegatePolicy: unknown = undefined
mock.module('../../config/storage.ts', () => ({
  ...actualStorage,
  getAdminDelegatePolicy: () => delegatePolicy,
}))

const { ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS } = await import('../pi-agent.ts')

const BOTH_TIERS_POLICY = {
  version: 1,
  tiers: {
    gatekeeper: { defaultModel: 'gate-1', models: ['gate-1'] },
    runner: { defaultModel: 'run-1', models: ['run-1'] },
  },
}

beforeEach(() => {
  delegatePolicy = undefined
})

describe('POO-534 — call_llm supplement delegate gate (阻塞 3)', () => {
  it('未配置：不提 delegate，写回 spawn_session 旧语义', () => {
    const text = ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS.call_llm!
    expect(text).not.toContain('`delegate`')
    expect(text).toContain('delegate to a subagent (spawn_session) instead')
  })

  it('任一档配置：指向 delegate，另开对话只在用户明确要求时用（NP-19）', () => {
    delegatePolicy = BOTH_TIERS_POLICY
    const text = ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS.call_llm!
    expect(text).toContain('use the `delegate` tool instead')
    expect(text).toContain('ONLY when the user explicitly asks for one')
    expect(text).not.toContain('delegate to a subagent (spawn_session) instead')
  })

  it('getter 每次读取都取当前策略（先未配置后配置，同进程内翻转会生效）', () => {
    expect(ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS.call_llm).not.toContain('`delegate`')
    delegatePolicy = BOTH_TIERS_POLICY
    expect(ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS.call_llm).toContain('use the `delegate` tool instead')
    delegatePolicy = undefined
    expect(ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS.call_llm).not.toContain('`delegate`')
  })
})
