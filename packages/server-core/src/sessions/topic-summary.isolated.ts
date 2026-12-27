/**
 * POO-514 V5 — the throttled topic summary (front desk 「接着聊」 copy).
 *
 * Pinned behaviors:
 * - THROTTLE: a recompute fires only when ≥6 NEW countable messages arrived
 *   since the last successful summary, OR the last summary is ≥30 min old;
 * - FAILURE KEEPS THE OLD VALUE (throw / null / empty — and the throttle
 *   baseline does not advance, so the next eligible turn end retries);
 * - ONLY project-bound sessions are maintained (只维护带项目会话);
 * - the summary agent is a HELPER call — pinned to thinking off;
 * - title generation and the summary run independently (互不阻塞): both fire
 *   at the turn boundary and neither consumes the other's agent/output.
 *
 * Isolated file (separate process): module-mocks the backend factory (same
 * recipe as helper-agent-thinking-pin.isolated.ts — the ACTUAL module is
 * imported first and spread into the factory). Everything else (throttle,
 * message filtering, write-on-success) runs for real.
 */
import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const configRoot = mkdtempSync(join(tmpdir(), 'poo514-topic-summary-config-'))
copyFileSync(join(import.meta.dir, '../../../../apps/electron/resources/config-defaults.json'), join(configRoot, 'config-defaults.json'))
writeFileSync(join(configRoot, 'config.json'), JSON.stringify({ workspaces: [] }))
process.env.POLO_AI_CONFIG_DIR = configRoot

interface CapturedHelperCall {
  session: Record<string, unknown>
  runMiniCompletion: (prompt: string) => Promise<string | null>
}

const captured: CapturedHelperCall[] = []
/** Queue of runMiniCompletion answers (or throwables) — one per created agent. */
let miniAnswers: Array<string | null | Error> = []

const fakeAgent = (session: Record<string, unknown>) => ({
  postInit: async () => ({}),
  generateTitle: async () => 'AI Generated Title',
  runMiniCompletion: async () => {
    const answer = miniAnswers.length > 1 ? miniAnswers.shift()! : miniAnswers[0]
    if (answer instanceof Error) throw answer
    return answer
  },
  destroy: () => {},
})

const actualBackend = await import('@polo-ai/shared/agent/backend')
mock.module('@polo-ai/shared/agent/backend', () => ({
  ...actualBackend,
  createBackendFromConnection: (slug: string, config: Record<string, unknown>) => {
    const session = (config as { session?: Record<string, unknown> }).session ?? {}
    const agent = fakeAgent(session)
    captured.push({ session, runMiniCompletion: agent.runMiniCompletion })
    return agent
  },
  createBackendFromResolvedContext: (args: Record<string, unknown>) => {
    const session = ((args as { coreConfig?: { session?: Record<string, unknown> } }).coreConfig?.session) ?? {}
    const agent = fakeAgent(session)
    captured.push({ session, runMiniCompletion: agent.runMiniCompletion })
    return agent
  },
}))

const { SessionManager, createManagedSession, setSessionPlatform } = await import('./SessionManager')

const workspaceRoot = mkdtempSync(join(tmpdir(), 'poo514-topic-summary-ws-'))
const workspace = { id: 'ws_topic', name: 'T', rootPath: workspaceRoot, createdAt: Date.now() } as any

setSessionPlatform({
  appRootPath: workspaceRoot,
  resourcesPath: workspaceRoot,
  isPackaged: false,
  logger: { info() {}, warn() {}, error() {}, debug() {} },
} as any)

let sm: InstanceType<typeof SessionManager>

beforeEach(() => {
  sm = new SessionManager({ workspace } as any)
  ;(SessionManager.prototype as any).resolveManagedAssistantBackendContext = async () => ({
    connection: {
      slug: 'conn-x', name: 'X', providerType: 'openai', authType: 'api_key',
      models: ['deepseek-flash'], defaultModel: 'deepseek-flash', createdAt: 1,
    },
    resolvedModel: 'deepseek-flash',
  })
  jest.spyOn(sm as any, 'assistantBillingFor').mockImplementation(() => undefined)
  jest.spyOn(sm as any, 'sendEvent').mockImplementation(() => {})
})

afterEach(async () => {
  captured.length = 0
  miniAnswers = []
  jest.restoreAllMocks()
  await sm.flushAllSessions().catch(() => {})
  rmSync(join(workspaceRoot, 'projects'), { recursive: true, force: true })
  rmSync(join(workspaceRoot, 'sessions'), { recursive: true, force: true })
})

const USER = (id: string, content: string) => ({ id, role: 'user', content, timestamp: 1, isIntermediate: false })
const ASSISTANT = (id: string, content: string) => ({ id, role: 'assistant', content, timestamp: 2, isIntermediate: false })
const TOOL = (id: string) => ({ id, role: 'assistant', content: 'tool noise', timestamp: 3, isIntermediate: true })

function seed(fields: Record<string, unknown>, messages: unknown[]) {
  const managed = createManagedSession(
    { id: 's-topic', name: 'seeded', ...fields },
    workspace,
  )
  ;(managed as unknown as { messagesLoaded: boolean }).messagesLoaded = true
  ;(managed as unknown as { messages: unknown[] }).messages = messages
  ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set('s-topic', managed)
  return managed
}

const schedule = (managed: unknown) =>
  (sm as unknown as { scheduleTopicSummaryRefresh(m: unknown): void }).scheduleTopicSummaryRefresh(managed)

const sixTurnPair = () => [
  USER('u1', '帮我看一下部署清单'), ASSISTANT('a1', '好的，第一件事是确认环境变量'),
  USER('u2', '再看数据库迁移'), ASSISTANT('a2', '迁移脚本在 migrations/03'),
  USER('u3', '最后确认回滚方案'), ASSISTANT('a3', '回滚用 snapshot-b'),
]

describe('topic summary throttle (POO-514 V5)', () => {
  test('below both thresholds: no model call', async () => {
    miniAnswers = ['不应该被调用']
    const managed = seed({ projectId: 'proj-a', llmConnection: 'conn-x' }, [
      USER('u1', '第一句'), ASSISTANT('a1', '第一答'),
    ])
    schedule(managed)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(captured).toHaveLength(0)
    expect(managed.topicSummary).toBeUndefined()
  })

  test('≥6 NEW countable messages trigger the recompute (tool noise not counted)', async () => {
    miniAnswers = ['这份对话在推进部署清单与数据库迁移。']
    const managed = seed({ projectId: 'proj-a', llmConnection: 'conn-x' }, sixTurnPair())
    managed.topicSummaryAt = Date.now() - 1000 // fresh summary — only the message-delta gate can fire
    managed.topicSummaryBaselineCount = 0
    schedule(managed)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(captured).toHaveLength(1)
    expect(managed.topicSummary).toBe('这份对话在推进部署清单与数据库迁移。')
    expect(managed.topicSummaryAt).toBeGreaterThan(0)
    // The baseline advanced to the current countable count (6).
    expect(managed.topicSummaryBaselineCount).toBe(6)
  })

  test('tool-intermediate messages do NOT advance the delta', async () => {
    miniAnswers = ['永远不会被调用']
    const managed = seed({ projectId: 'proj-a', llmConnection: 'conn-x' }, [
      ...sixTurnPair(),
      TOOL('t1'), TOOL('t2'), TOOL('t3'), TOOL('t4'), TOOL('t5'), TOOL('t6'),
    ])
    managed.topicSummaryAt = Date.now() - 1000
    managed.topicSummaryBaselineCount = 6
    schedule(managed)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(captured).toHaveLength(0)
    expect(managed.topicSummary).toBeUndefined()
  })

  test('≥30 minutes since the last summary triggers even with few new messages', async () => {
    miniAnswers = ['三十分钟后的新摘要']
    const managed = seed({ projectId: 'proj-a', llmConnection: 'conn-x' }, [
      USER('u1', '冒泡'), ASSISTANT('a1', '答'),
    ])
    managed.topicSummaryAt = Date.now() - (31 * 60 * 1000)
    managed.topicSummaryBaselineCount = 50
    schedule(managed)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(captured).toHaveLength(1)
    expect(managed.topicSummary).toBe('三十分钟后的新摘要')
  })

  test('failure keeps the old value AND the baseline (next eligible turn retries)', async () => {
    miniAnswers = [new Error('model down')]
    const managed = seed({ projectId: 'proj-a', llmConnection: 'conn-x' }, sixTurnPair())
    const staleAt = Date.now() - (31 * 60 * 1000)
    managed.topicSummary = '旧的话题摘要'
    managed.topicSummaryAt = staleAt
    managed.topicSummaryBaselineCount = 0
    schedule(managed)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(managed.topicSummary).toBe('旧的话题摘要')
    expect(managed.topicSummaryAt).toBe(staleAt)
    expect(managed.topicSummaryBaselineCount).toBe(0)
  })

  test('a null/empty answer also keeps the old value', async () => {
    miniAnswers = [null]
    const managed = seed({ projectId: 'proj-a', llmConnection: 'conn-x' }, sixTurnPair())
    managed.topicSummary = '旧的话题摘要'
    managed.topicSummaryBaselineCount = 0
    schedule(managed)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(managed.topicSummary).toBe('旧的话题摘要')
  })

  test('projectless sessions are never maintained (只维护带项目会话)', async () => {
    miniAnswers = ['不会被调用']
    const managed = seed({ llmConnection: 'conn-x' }, sixTurnPair())
    schedule(managed)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(captured).toHaveLength(0)
    expect(managed.topicSummary).toBeUndefined()
  })

  test('the summary agent is a helper call pinned to thinking off', async () => {
    miniAnswers = ['摘要']
    const managed = seed({ projectId: 'proj-a', llmConnection: 'conn-x' }, sixTurnPair())
    managed.topicSummaryBaselineCount = 0
    schedule(managed)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(captured.length).toBeGreaterThan(0)
    for (const hit of captured) {
      expect(String(hit.session.id)).toContain('topic-summary')
      // THE PIN: dropping `thinkingLevel: HELPER_THINKING_LEVEL` at the call
      // site lets the agent inherit the 'max' default — this must go red.
      expect(hit.session.thinkingLevel).toBe('off')
    }
  })
})

describe('topic summary × title generation independence (POO-514 V5)', () => {
  test('a turn end with a pending title consumes BOTH — neither blocks the other', async () => {
    miniAnswers = ['互不阻塞下的摘要']
    const managed = seed({ projectId: 'proj-a', llmConnection: 'conn-x' }, sixTurnPair())
    managed.topicSummaryBaselineCount = 0
    managed.pendingTitleGeneration = { userMessage: '帮我看一下部署清单', initialTitle: '帮我看一下部署清单' }

    // The turn boundary consumes both hooks exactly like onProcessingStopped.
    ;(sm as unknown as { consumePendingTitleGeneration(m: unknown): void }).consumePendingTitleGeneration(managed)
    schedule(managed)
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(managed.topicSummary).toBe('互不阻塞下的摘要')
    expect(managed.pendingTitleGeneration).toBeUndefined()
    // Both the title path and the summary path produced their artifacts —
    // the second call's answer (title) never starved the summary.
    expect(captured.length).toBeGreaterThanOrEqual(1)
  })
})
