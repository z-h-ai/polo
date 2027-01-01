/**
 * POO-260 批 3 真机修复（P1-①）— memory_search 的注册面跟随通道事实：
 *
 * 真机缺陷（MEM-12 红）：首轮构造时开关缓存尚未落地（登录竞态，读取
 * fail-closed）→ register_tools 不带 memory_search（REPLACE 语义移除）；
 * `syncSessionToolRegistration` 的漂移检测**没有** allowMemoryTools 快照，
 * 缓存落地（updated:true）后工具集永不重注册——而每轮 chat() 的引导段按
 * 当轮事实重建转为提及 memory_search＝「引导段宣称可用而调度拒绝/子进程
 * No matching loadable tool」，2 会话 3 轮＋新会话复现。
 *
 * 修复＝漂移检测纳入该旗标（快照＋漂移臂）。回归钉：
 * 1. buildSessionToolDefs 按注册表活读（缓存落地无需重建 agent 即出现）；
 * 2. 事实翻转 → syncSessionToolRegistration 重注册（真 send 桩记录
 *    register_tools 载荷，两个方向都重发）；
 * 3. 构造期竞态全场景：false 首注册 → true 翻转 → 重注册带上。
 *
 * Harness family: project-automations-visibility.test.ts（真 PiAgent＋
 * createMockBackendConfig＋registry 活读）。
 */
import { describe, expect, it, beforeEach } from 'bun:test'
import {
  registerSessionScopedToolCallbacks,
  unregisterSessionScopedToolCallbacks,
} from '../session-scoped-tool-callback-registry.ts'
import { createMockBackendConfig, createMockWorkspace } from './test-utils.ts'

const { PiAgent } = await import('../pi-agent.ts')

const SESSION_ID = 'mem12-tool-gate-pi'
const OWNER = 'mem12-tool-gate-owner'

interface SentMessage {
  type: string
  tools?: Array<{ name: string }>
  scope?: string
}

function makeAgent(): { buildSessionToolDefs: () => Array<{ name: string }>; send: (msg: SentMessage) => void; syncSessionToolRegistration: () => void } {
  const config = createMockBackendConfig({
    provider: 'pi' as any,
    model: '',
    isHeadless: true,
    workspace: createMockWorkspace({ rootPath: '/tmp/pi-mem12-gate' }),
    session: {
      id: SESSION_ID,
      workspaceRootPath: '/tmp/pi-mem12-gate',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    } as any,
  })
  const agent = new PiAgent(config)
  return agent as unknown as { buildSessionToolDefs: () => Array<{ name: string }>; send: (msg: SentMessage) => void; syncSessionToolRegistration: () => void }
}

beforeEach(() => {
  unregisterSessionScopedToolCallbacks(SESSION_ID)
})

describe('POO-260 批 3 真机修复 P1-① — memory_search 注册面跟随通道事实', () => {
  it('buildSessionToolDefs 活读注册表：通道事实 false → 不出现；true → 出现（无需重建 agent）', () => {
    const agent = makeAgent()
    // 事实 false（缓存未落地/关闭）→ memory_search 不在工具集。
    registerSessionScopedToolCallbacks(SESSION_ID, { memoryChannelActive: () => false }, OWNER)
    expect(agent.buildSessionToolDefs().some(d => d.name === 'mcp__session__memory_search')).toBe(false)
    // 事实翻转 true（缓存落地）→ 同一 agent 的下一次构建带上 memory_search。
    registerSessionScopedToolCallbacks(SESSION_ID, { memoryChannelActive: () => true }, OWNER)
    expect(agent.buildSessionToolDefs().some(d => d.name === 'mcp__session__memory_search')).toBe(true)
  })

  it('事实翻转 → syncSessionToolRegistration 重注册 register_tools（两个方向，真 send 桩）', () => {
    const agent = makeAgent()
    const sent: SentMessage[] = []
    agent.send = (msg) => { sent.push(msg) }
    // 初始注册面：false（真机竞态形状——缓存未落地时构造）。
    registerSessionScopedToolCallbacks(SESSION_ID, { memoryChannelActive: () => false }, OWNER)
    agent.syncSessionToolRegistration()
    // 快照已记 false：同事实再 sync 不重发（漂移语义不回归）。
    const sentAfterFirst = sent.length
    agent.syncSessionToolRegistration()
    expect(sent.length).toBe(sentAfterFirst)
    // 事实翻转 true → 重注册且带上 memory_search（修前：无快照 → 永不重发）。
    registerSessionScopedToolCallbacks(SESSION_ID, { memoryChannelActive: () => true }, OWNER)
    agent.syncSessionToolRegistration()
    const reRegistered = sent.filter(msg => msg.type === 'register_tools' && msg.scope === 'session')
    expect(reRegistered.length).toBe(1)
    expect(reRegistered[0]!.tools!.some(tool => tool.name === 'mcp__session__memory_search')).toBe(true)
    // 反向翻转 false → 同样重注册且不带（关闭态工具消失）。
    registerSessionScopedToolCallbacks(SESSION_ID, { memoryChannelActive: () => false }, OWNER)
    agent.syncSessionToolRegistration()
    const reRegisteredOff = sent.filter(msg => msg.type === 'register_tools' && msg.scope === 'session')
    expect(reRegisteredOff.length).toBe(2)
    expect(reRegisteredOff[1]!.tools!.some(tool => tool.name === 'mcp__session__memory_search')).toBe(false)
  })

  it('构造期竞态全场景：构造期事实 false（快照 false）→ 缓存落地翻转 true → sync 重注册带上（真机 MEM-12 时序）', () => {
    const agent = makeAgent()
    // 构造期：registry 未盖章（缓存未落地）→ 构造器内的首次注册快照 false、
    // 发送走真 send（无子进程，静默丢弃）——真机竞态形状。
    const sent: SentMessage[] = []
    agent.send = (msg) => { sent.push(msg) }
    // 缓存落地（refresh updated:true）→ 下一轮 chat 的 sync 检测漂移并重注册。
    registerSessionScopedToolCallbacks(SESSION_ID, { memoryChannelActive: () => true }, OWNER)
    agent.syncSessionToolRegistration()
    const latest = sent.filter(msg => msg.type === 'register_tools' && msg.scope === 'session').at(-1)!
    expect(latest.tools!.some(tool => tool.name === 'mcp__session__memory_search')).toBe(true)
  })
})
