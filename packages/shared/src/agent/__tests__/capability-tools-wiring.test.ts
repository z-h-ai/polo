/**
 * C7 真机验收 D1（P1）修复的接线存在性测试。
 *
 * 缺陷：SessionManager 在 coreConfig 注入了 getCapabilityTools
 * （SessionManager.ts，getConnectorTools 同一块）但消费链断在 shared——
 * CoreBackendConfig 无该字段 → BaseAgent 不消费 → Pi/Claude 两后端的
 * context 构造都不转发 → handler 读 ctx.getCapabilityTools 恒 null →
 * fail-closed「本回合没有开启 Polo 能力工具」（可见臂武装正常、执行臂
 * 全谱失败：桌面回合与配对 headless、Pi/Claude 双后端）。
 *
 * 本文件按 getConnectorTools 的完整接线逐点对齐断言：
 * - Pi：config.getCapabilityTools → BaseAgent 消费 → getSessionToolContext
 *   透传 → executeSessionTool('project_list') 走通到 facade（桌面回合
 *   端到端断言，防再断）；
 * - Claude：config.getCapabilityTools → 构造器 registerSessionScopedToolCallbacks
 *   转发 → createClaudeSessionToolContext（registry 现读）→ handler 走通；
 * - 换代际：mergeSessionScopedToolCallbacks（Pi 每回合 merge 的记录形态）
 *   携带 getCapabilityTools → registry 现读解析到新一代工厂；
 * - fail-closed 双向保持：无工厂（host 未注入）与未武装回合仍拒。
 *
 * 判别力（测试门禁技能）：正向断言用 marker 数据钉「走到了 facade」而
 * 不是「没抛错」；反向变异=还原任一接缝即红（handler 读不到工厂立即
 * fail-closed）。
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAgent } from '../pi-agent.ts'
import { ClaudeAgent } from '../claude-agent.ts'
import type { BackendConfig } from '../backend/types.ts'
import { createMockBackendConfig, createMockSession, createMockWorkspace } from './test-utils.ts'
import { createClaudeSessionToolContext } from '../session-scoped-tools.ts'
import {
  getSessionScopedToolCallbacks,
  mergeSessionScopedToolCallbacks,
  registerSessionScopedToolCallbacks,
  unregisterAllSessionScopedToolCallbacks,
} from '../session-scoped-tool-callback-registry.ts'
import { handleProjectList } from '@polo-ai/session-tools-core'
import type { CapabilityToolsFacade } from '@polo-ai/session-tools-core'

const FAIL_CLOSED_PREFIX = '这个回合没有开启 Polo 能力工具'

/** 计数 spy facade：invoke 落 calls，返回带 marker 的 ok 结果。 */
function spyFacade(marker: string): { facade: CapabilityToolsFacade; calls: Array<{ capabilityId: string; args: unknown }> } {
  const calls: Array<{ capabilityId: string; args: unknown }> = []
  const facade: CapabilityToolsFacade = {
    invoke: async input => {
      calls.push(input)
      return { ok: true as const, message: `ok-${marker}`, data: { marker } }
    },
  }
  return { facade, calls }
}

function piConfig(overrides: Partial<BackendConfig>): BackendConfig {
  return {
    provider: 'pi',
    workspace: createMockWorkspace({ rootPath: mkdtempSync(join(tmpdir(), 'cap-wiring-ws-')) }),
    session: createMockSession({ id: `cap-wiring-pi-${Math.random().toString(36).slice(2, 8)}` }),
    ...overrides,
  } as BackendConfig
}

const cleanupSessionIds = new Set<string>()
const cleanupRoots = new Set<string>()
const cleanupAgents: Array<{ destroy: () => void }> = []

afterEach(() => {
  for (const agent of cleanupAgents) {
    try { agent.destroy() } catch { /* destroy best-effort */ }
  }
  cleanupAgents.length = 0
  for (const id of cleanupSessionIds) unregisterAllSessionScopedToolCallbacks(id)
  cleanupSessionIds.clear()
  for (const root of cleanupRoots) rmSync(root, { recursive: true, force: true })
  cleanupRoots.clear()
})

describe('C7-D1 接线存在性：Pi 后端 getCapabilityTools 透传', () => {
  it('桌面回合 executeSessionTool(project_list) 走通到 facade（端到端防再断）', async () => {
    const marker = `pi-facade-${Math.random().toString(36).slice(2, 8)}`
    const { facade, calls } = spyFacade(marker)
    const config = piConfig({ getCapabilityTools: () => facade })
    const agent = new PiAgent(config)
    cleanupAgents.push(agent)
    cleanupSessionIds.add(config.session!.id)
    cleanupRoots.add(config.workspace.rootPath)
    // SessionManager 的 applyTurnInvocationSource 对武装回合置真的同一开关。
    agent.allowPoloCapabilities = true

    const result = await (agent as unknown as {
      executeSessionTool: (name: string, args: Record<string, unknown>) => Promise<{ content: string; isError: boolean }>
    }).executeSessionTool('project_list', {})

    expect(result.isError).toBe(false)
    expect(result.content).toContain(`ok-${marker}`)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ capabilityId: 'project.list' })
  })

  it('host 未注入工厂 → handler fail-closed（失败文案不消失）', async () => {
    const config = piConfig({})
    const agent = new PiAgent(config)
    cleanupAgents.push(agent)
    cleanupSessionIds.add(config.session!.id)
    cleanupRoots.add(config.workspace.rootPath)
    agent.allowPoloCapabilities = true

    const result = await (agent as unknown as {
      executeSessionTool: (name: string, args: Record<string, unknown>) => Promise<{ content: string; isError: boolean }>
    }).executeSessionTool('project_list', {})

    expect(result.isError).toBe(true)
    expect(result.content).toContain(FAIL_CLOSED_PREFIX)
  })

  it('未武装回合 → server-side 守卫先拒（可见性臂零变化）', async () => {
    const { facade, calls } = spyFacade('never-armed')
    const config = piConfig({ getCapabilityTools: () => facade })
    const agent = new PiAgent(config)
    cleanupAgents.push(agent)
    cleanupSessionIds.add(config.session!.id)
    cleanupRoots.add(config.workspace.rootPath)
    // 保持默认 false（fail closed）。

    const result = await (agent as unknown as {
      executeSessionTool: (name: string, args: Record<string, unknown>) => Promise<{ content: string; isError: boolean }>
    }).executeSessionTool('project_list', {})

    expect(result.isError).toBe(true)
    expect(result.content).toContain(FAIL_CLOSED_PREFIX)
    expect(calls).toHaveLength(0)
  })
})

describe('C7-D1 接线存在性：Claude 后端 getCapabilityTools 透传', () => {
  it('构造器注册携带工厂 → createClaudeSessionToolContext 现读 → handler 走通到 facade', async () => {
    const marker = `claude-facade-${Math.random().toString(36).slice(2, 8)}`
    const root = mkdtempSync(join(tmpdir(), 'cap-wiring-claude-'))
    cleanupRoots.add(root)
    const sessionId = `cap-wiring-claude-${Math.random().toString(36).slice(2, 8)}`
    cleanupSessionIds.add(sessionId)
    const { facade, calls } = spyFacade(marker)

    const agent = new ClaudeAgent({
      ...createMockBackendConfig({
        workspace: createMockWorkspace({ rootPath: root }),
        session: createMockSession({ id: sessionId, workspaceRootPath: root }),
      }),
      getCapabilityTools: () => facade,
      sessionCallbackOwnerToken: `owner-${sessionId}`,
    })
    cleanupAgents.push(agent)

    // 构造器注册的记录必须携带工厂（getConnectorTools 同款）。
    const record = getSessionScopedToolCallbacks(sessionId)
    expect(record?.getCapabilityTools).toBeTypeOf('function')
    expect(record?.getCapabilityTools?.()).toBe(facade)

    // Claude 后端主链的 ctx 工厂（session-scoped-tools buildSessionScopedTools
    // 同款）现读 registry → handler 读 ctx.getCapabilityTools。
    const ctx = createClaudeSessionToolContext(sessionId, root)
    const result = await handleProjectList(ctx, {})

    expect(result.isError).toBe(false)
    expect(result.content.map(c => c.text).join('\n')).toContain(`ok-${marker}`)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ capabilityId: 'project.list' })
  })

  it('host 未注入工厂 → 记录缺字段 → handler fail-closed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cap-wiring-claude-'))
    cleanupRoots.add(root)
    const sessionId = `cap-wiring-claude-${Math.random().toString(36).slice(2, 8)}`
    cleanupSessionIds.add(sessionId)

    const agent = new ClaudeAgent({
      ...createMockBackendConfig({
        workspace: createMockWorkspace({ rootPath: root }),
        session: createMockSession({ id: sessionId, workspaceRootPath: root }),
      }),
      sessionCallbackOwnerToken: `owner-${sessionId}`,
    })
    cleanupAgents.push(agent)

    const record = getSessionScopedToolCallbacks(sessionId)
    // 转发箭头恒在位；缺工厂时调用返回 null（fail-closed 的来源）。
    expect(record?.getCapabilityTools?.()).toBeNull()

    const ctx = createClaudeSessionToolContext(sessionId, root)
    const result = await handleProjectList(ctx, {})
    expect(result.isError).toBe(true)
    expect(result.content.map(c => c.text).join('\n')).toContain(FAIL_CLOSED_PREFIX)
  })

  it('换代际：merge 携带新工厂 → registry 现读解析到新一代工厂', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cap-wiring-claude-'))
    cleanupRoots.add(root)
    const sessionId = `cap-wiring-merge-${Math.random().toString(36).slice(2, 8)}`
    cleanupSessionIds.add(sessionId)
    const first = spyFacade('gen-1')
    const second = spyFacade('gen-2')
    const ownerToken = `owner-${sessionId}`

    registerSessionScopedToolCallbacks(sessionId, {
      getCapabilityTools: () => first.facade,
    }, ownerToken)
    // Pi 每回合 merge（applyTurn 换代际的记录更新路径）同款调用形态。
    mergeSessionScopedToolCallbacks(sessionId, {
      getCapabilityTools: () => second.facade,
    }, ownerToken)

    const ctx = createClaudeSessionToolContext(sessionId, root)
    const result = await handleProjectList(ctx, {})
    expect(result.isError).toBe(false)
    expect(result.content.map(c => c.text).join('\n')).toContain('ok-gen-2')
    expect(second.calls).toHaveLength(1)
    expect(first.calls).toHaveLength(0)
  })
})
