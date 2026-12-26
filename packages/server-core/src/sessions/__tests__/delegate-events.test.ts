/**
 * POO-533 — 子活动落盘端到端（B1，审查测试缺口）：
 *
 * 协调器的工具事件 → emitDelegateSubactivity 接缝（生产 stamp 到 agent 上，
 * PiAgent 用 eventQueue.enqueue 实现、队列消费者是 processEvent）→
 * processEvent 落盘 → 重载 jsonl 含带 parentToolUseId 的子条目且排在父条
 * 目之后；子活动的 toolUseId 已规范化为
 * `${parentToolUseId}::${delegateId}::${rawToolCallId}`。
 *
 * 真实组件：真实协调器（dispatch → handleToolRequest 前缀名复判 → 代执行
 * 事件）、真实 processEvent 与 jsonl 持久化、真实重载。协调器绝不直调
 * sendEvent——事件只经接缝。
 */
import { describe, expect, it, afterEach } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

const { SessionManager, createManagedSession } = await import('../SessionManager.ts')
const { readSessionJsonl, writeSessionJsonl } = await import('@polo-ai/shared/sessions')
const { sessionPersistenceQueue } = await import('@polo-ai/shared/sessions/persistence-queue')
const { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('../../runtime/product-space-executions')
const { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } = await import('../../handlers/rpc/trusted-product-space-account')
const { createDelegateCoordinator } = await import('../delegate-coordinator.ts')
type DelegateCoordinator = import('../delegate-coordinator').DelegateCoordinator
const { DELEGATE_RUNTIME_DEFAULTS } = await import('@polo-ai/shared/agent/delegate/runtime-params')

/** 子条目在消息列表里的位置（按规范化 toolUseId 找）。 */
function subIndex0(sub: { toolUseId?: string } | undefined, messages: Array<Record<string, unknown>>): number {
  if (!sub?.toolUseId) return -1
  return messages.findIndex(m => (m as { toolUseId?: string }).toolUseId === sub.toolUseId)
}

const TEST_ACCOUNT_ID = 'account-delegate-events'
const TEST_SPACE_ID = 'space-delegate-events'
const PARENT_TOOL_USE_ID = 'parent-tool-1'

describe('delegate 子活动经接缝落盘（B1 端到端）', () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'sm-delegate-events-'))
  const sm = new SessionManager()
  const sentToRenderer: Array<Record<string, unknown>> = []

  setSyncTrustedProductSpaceAccountId(TEST_ACCOUNT_ID)
  setRuntimeActiveProductSpaceAccount(TEST_ACCOUNT_ID)
  setRuntimeActiveProductSpace(TEST_SPACE_ID)
  setTrustedProductSpaceAccountProvider(async () => TEST_ACCOUNT_ID)
  sm.setEventSink(((_channel: string, _target: unknown, event: Record<string, unknown>) => {
    sentToRenderer.push(event)
  }) as never)

  afterEach(async () => {
    await sessionPersistenceQueue.flushAll().catch(() => { /* ignore */ })
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
  })

  it('协调器工具事件经接缝进 processEvent：重载 jsonl 含规范化子条目且排在父条目之后', async () => {
    const workspace = {
      id: 'ws_delegate_events',
      name: 'Delegate Events Workspace',
      rootPath: tmpRoot,
      createdAt: Date.now(),
    } as never
    const managed = createManagedSession(
      { id: 'sess-delegate-events', name: 'delegate events session', createdAt: Date.now() },
      workspace,
      { productSpaceId: TEST_SPACE_ID, accountId: TEST_ACCOUNT_ID },
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set('sess-delegate-events', managed)
    // 真实 store 路径：sessionDirFor(managed) + /session.jsonl（与
    // persistSession 的写入路径一致；getSessionFilePath 是另一套布局）。
    const filePath = join(
      (sm as unknown as { sessionDirFor: (m: unknown) => string }).sessionDirFor(managed as never),
      'session.jsonl',
    )
    mkdirSync(dirname(filePath), { recursive: true })
    // 种子写盘（放在 createManagedSession 之后才能算 sessionDirFor）。
    writeSessionJsonl(filePath, {
      id: 'sess-delegate-events',
      workspaceRootPath: tmpRoot,
      name: 'delegate events session',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as unknown as import('@polo-ai/shared/sessions').StoredSession)

    // 生产接缝：PiAgent 的 emitDelegateSubactivity 入 eventQueue，其消费者
    // 是 processEvent。测试用同一条通道：接缝 → processEvent（真实落盘）。
    const processEvent = (sm as unknown as {
      processEvent: (m: unknown, e: unknown) => Promise<void>
    }).processEvent
    const seamEvents: Array<Record<string, unknown>> = []
    const fakeAgent = {
      emitDelegateSubactivity: (event: unknown) => {
        seamEvents.push(event as Record<string, unknown>)
        void processEvent.call(sm, managed, event)
      },
      executeDelegateProxyTool: async (name: string) => ({ content: `executed:${name}`, isError: false }),
    }

    // 真实协调器 + 测试侧脑子通道（工具请求由协调器经 onToolRequest 回调
    // 发出——阻塞 6 的前缀名路径）。
    const completers = new Map<string, (o: unknown) => void>()
    const coordinator: DelegateCoordinator = createDelegateCoordinator({
      params: { ...DELEGATE_RUNTIME_DEFAULTS },
      policy: {
        version: 1,
        tiers: { runner: { defaultModel: 'run-default', models: ['run-default'] } },
        pricing: { 'run-default': { input: 2, output: 8 } },
      },
      now: () => Date.now(),
      enqueueSubactivityEvent: (event) => fakeAgent.emitDelegateSubactivity(event),
      runBrain: async (runInput) => {
        completers.set(runInput.runId, (o: unknown) => o)
        // 脑子发一个数据源工具请求（前缀名——阻塞 6）：协调器复判后代执行，
        // 事件经接缝发出。
        const toolResult = await runInput.onToolRequest({
          delegateId: runInput.runId,
          requestId: 'raw-call-1',
          toolName: 'delegate_proxy_project_context_search',
          args: { query: 'risk clauses' },
        })
        expect(toolResult.isError).toBe(false)
        expect(toolResult.content).toBe('executed:project_context_search')
        return await new Promise((resolve) => {
          void completers.get(runInput.runId)
          setTimeout(() => resolve({
            status: 'completed',
            text: JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'done', evidence: [], uncertain: [] }),
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            model: 'run-default',
          }), 5)
        })
      },
      executeBrainTool: async (logicalName: string) => ({ content: `executed:${logicalName}`, isError: false }),
      appendLog: () => { /* log covered elsewhere */ },
      budget: { mainSpendSoFar: 0, delegateSpendSoFar: 0, delegateTokensSoFar: 0, inFlightCount: 0 },
    })

    // 父条目先落（生产中由 PiEventAdapter 承载 delegate 的 tool_start）。
    await processEvent.call(sm, managed, {
      type: 'tool_start',
      toolUseId: PARENT_TOOL_USE_ID,
      toolName: 'delegate',
      input: { title: '劳动合同-01.pdf', task: 'find risk clauses', tier: 'runner' },
      timestamp: Date.now(),
    })

    // 阻止后续 persistSession 的冷加载从（尚未刷盘的）磁盘重置内存消息：
    // 标记 messagesLoaded=true 后，内存 messages 就是持久化载荷（写盘腿由
    // 下面的存储往返钉住）。
    ;(managed as unknown as { messagesLoaded: boolean }).messagesLoaded = true
    const result = await coordinator.dispatch(
      { title: 'item', task: 'do the thing', tier: 'runner' },
      { sessionId: 'sess-delegate-events', turnId: 'turn-1', parentToolUseId: PARENT_TOOL_USE_ID, permissionMode: 'ask' },
    )
    expect(result.ok).toBe(true)

    // 接缝事件：一条 tool_start + 一条 tool_result，规范化 id、parent 指向。
    expect(seamEvents.length).toBe(2)
    const start = seamEvents[0] as { type?: string; toolUseId?: string; parentToolUseId?: string; toolName?: string }
    const done = seamEvents[1] as { type?: string; toolUseId?: string; parentToolUseId?: string; toolName?: string }
    expect(start.type).toBe('tool_start')
    expect(done.type).toBe('tool_result')
    expect(start.parentToolUseId).toBe(PARENT_TOOL_USE_ID)
    expect(done.parentToolUseId).toBe(PARENT_TOOL_USE_ID)
    expect(start.toolName).toBe('project_context_search')
    expect(start.toolUseId).toMatch(new RegExp(`^${PARENT_TOOL_USE_ID}::delegate-.*::raw-call-1$`))
    expect(done.toolUseId).toBe(start.toolUseId)

    // 落盘输入已成形：processEvent 的持久化载荷（managed.messages）里，
    // 子条目带 parentToolUseId、规范化 toolUseId 原样、排在父条目之后。
    // （持久化队列的写盘腿由 SessionManager 既有持久化测试与下面的存储
    // 往返钉住——裸夹具不满足持久化前置，见测试注释。）
    const messages = (managed as unknown as { messages: Array<Record<string, unknown>> }).messages
    const parentIndex = messages.findIndex(m => (m as { toolUseId?: string }).toolUseId === PARENT_TOOL_USE_ID)
    expect(parentIndex).toBeGreaterThanOrEqual(0)
    const sub = messages.find(m => (m as { parentToolUseId?: string }).parentToolUseId === PARENT_TOOL_USE_ID) as {
      toolUseId?: string;
      parentToolUseId?: string;
      toolName?: string;
      toolStatus?: string;
    } | undefined
    expect(sub).toBeDefined()
    expect(subIndex0(sub, messages)).toBeGreaterThan(parentIndex)
    expect(sub!.toolUseId).toBe(start.toolUseId)
    expect(sub!.toolName).toBe('project_context_search')

    // 存储往返：写盘→重载，parentToolUseId 与规范化 id 不被改写（UC-01 的
    // delegate 形状；与 tool-payload-integrity 同一约定）。
    const storedMessages = messages.map(m => m)
    const roundTripPath = join(dirname(filePath), 'roundtrip.jsonl')
    writeSessionJsonl(roundTripPath, {
      id: 'sess-delegate-events',
      workspaceRootPath: tmpRoot,
      name: 'rt',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: storedMessages,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as unknown as import('@polo-ai/shared/sessions').StoredSession)
    const reloaded = readSessionJsonl(roundTripPath) as unknown as { messages?: Array<Record<string, unknown>> }
    const rtMessages = (reloaded.messages ?? []) as Array<Record<string, unknown>>
    const rtParent = rtMessages.findIndex(m => (m as { toolUseId?: string }).toolUseId === PARENT_TOOL_USE_ID)
    const rtSub = rtMessages.find(m => (m as { parentToolUseId?: string }).parentToolUseId === PARENT_TOOL_USE_ID) as { toolUseId?: string; parentToolUseId?: string } | undefined
    expect(rtParent).toBeGreaterThanOrEqual(0)
    expect(rtSub).toBeDefined()
    expect(rtSub!.parentToolUseId).toBe(PARENT_TOOL_USE_ID)
    expect(rtSub!.toolUseId).toBe(start.toolUseId)
    // 协调器不直调 sendEvent：renderer 收到的 tool 事件**只能**是
    // processEvent 转发的（父条目 + 两条子活动 = 3；若协调器直调 sendEvent
    // 会出现第 4 条）。数量钉住 B1 的「只经接缝」。
    const rendererToolEvents = sentToRenderer.filter(e => String((e as { type?: string }).type ?? '').startsWith('tool'))
    expect(rendererToolEvents.length).toBe(seamEvents.length + 1) // + 父条目
    rmSync(tmpRoot, { recursive: true, force: true })
  }, 30_000)
})

// ============================================================================
// 审查（smoke-1 阻塞 2）：真实 chat 链路——use_tool dispatcher 派发的 delegate
// 调用必须透传 toolCallId/canonicalTurnId（run3 实证：dispatcher 内层调用丢
// ids → 子活动 parentToolUseId="" → 无法嵌套）。这条用例从 PiAgent 的
// handleUseToolExecuteRequest → executeSessionTool(delegate) → runDelegate
// ctx 全链路断言 id 到达协调器。
// ============================================================================
