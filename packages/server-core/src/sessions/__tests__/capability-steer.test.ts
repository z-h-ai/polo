/**
 * POO-668 C1 — steer 规则（补丁 15/AC-C1-17）与队列回灌（AC-C1-16）。
 *
 * - AC-C1-17：headless 消息发往 allowPoloCapabilities===true 的在途回合被
 *   排队（不 steer）；发往无能力回合照常 steer；forceQueue（任务事件）
 *   语义不变。
 * - AC-C1-16：配对 CLI 消息回合中入队、出队启动的回合仍 headless+配对
 *   （activeTurnSource/activeTurnPairedCaller 在出队重放的 claim 处重绑，
 *   工具不中途消失）；未配对出队 headless 无工具（allowPoloCapabilities
 *   false）。
 *
 * 断言点：agent stub 的 redirect 调用记录（steer 与否）+ agent stub 捕获
 * 的 claim 时刻 managed.activeTurn 三值（getOrCreateAgent 在 claim 之后跑）。
 */

import { describe, expect, it, beforeEach, afterEach } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount, setRuntimeOfflineReadOnly } from '../../runtime/product-space-executions'
import { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } from '../../handlers/rpc/trusted-product-space-account'

const TEST_ACCOUNT_ID = 'account-a'
const TEST_SPACE_ID = 'space-personal'

const { SessionManager, createManagedSession } = await import('../SessionManager.ts')
const { getSessionFilePath, writeSessionJsonl } = await import('@polo-ai/shared/sessions')
const { computeCapabilityToolsEligibility } = await import('../capability-eligibility.ts')
type StoredSession = import('@polo-ai/shared/sessions').StoredSession
const { setupI18n } = await import('@polo-ai/shared/i18n')

interface SteerStubAgent {
  redirect: (text: string) => boolean
  allowPoloCapabilities: boolean
  allowRequestUserInput: boolean
  allowPlanModeRequest: boolean
  allowLocalFolderAsking: boolean
  allowRenderUi: boolean
  allowGenerateApp: boolean
  allowGoalUpdate: boolean
  allowProjectContext: boolean
  setCurrentTurnInvocationSource: (source: string) => void
  setSessionTurnGeneration: (generation: number) => void
  respondToPermission: (...args: unknown[]) => void
}

interface Captured {
  redirects: string[]
  claims: Array<{ activeTurnSource: unknown; activeTurnPairedCaller: unknown; activeTurnPairId: unknown; hidden: unknown; isMini: unknown }>
}

describe('steer 规则与队列回灌（POO-668 C1）', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof import('@polo-ai/server-core/sessions').SessionManager>
  let captured: Captured

  beforeEach(async () => {
    setupI18n()
    tmpRoot = mkdtempSync(join(tmpdir(), 'steer-extaccess-'))
    sm = new SessionManager()
    captured = { redirects: [], claims: [] }
    setSyncTrustedProductSpaceAccountId(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpaceAccount(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpace(TEST_SPACE_ID)
    setTrustedProductSpaceAccountProvider(async () => TEST_ACCOUNT_ID)
    setRuntimeOfflineReadOnly(false)
    sm.setEventSink(((() => {}) as never))
  })

  afterEach(() => {
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
    const queue = (sm as unknown as { sessionStorage: { persistenceQueue: { cancel: (id: string) => void } } }).sessionStorage.persistenceQueue
    try { queue.cancel('steer-extaccess') } catch { /* ignore */ }
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function seedProcessingSession(sessionId: string, allowPoloCapabilities: boolean) {
    const filePath = getSessionFilePath(tmpRoot, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored = {
      id: sessionId,
      workspaceRootPath: tmpRoot,
      name: 'steer session',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [] as unknown as StoredSession['messages'],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as StoredSession
    writeSessionJsonl(filePath, stored)
    const agent = {
      // 可 steer 的 stub（redirect 接受即 steering 成立）。
      redirect: (text: string) => {
        captured.redirects.push(text)
        return true
      },
      allowPoloCapabilities,
      allowRequestUserInput: true,
      allowPlanModeRequest: false,
      allowLocalFolderAsking: false,
      allowRenderUi: true,
      allowGenerateApp: false,
      allowGoalUpdate: false,
      allowProjectContext: false,
      setCurrentTurnInvocationSource: () => {},
      setSessionTurnGeneration: () => {},
      respondToPermission: () => {},
    } as unknown as SteerStubAgent
    const managed = createManagedSession(
      {
        id: sessionId,
        name: 'steer session',
        createdAt: Date.now(),
        productSpaceId: TEST_SPACE_ID,
        accountId: TEST_ACCOUNT_ID,
      },
      { id: 'ws_steer', name: 'WS', rootPath: tmpRoot, createdAt: Date.now() } as never,
      {
        // 运行时层覆写（createManagedSession 的运行时默认最后落，必须放在
        // overrides 层才能 stick——plan-mode-request 同款）。
        isProcessing: true,
        activeTurnSource: 'desktop',
        agent: agent as never,
      },
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    return { managed, agent }
  }

  function seedIdleSession(sessionId: string, agentStub: Record<string, unknown> | null) {
    const filePath = getSessionFilePath(tmpRoot, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored = {
      id: sessionId,
      workspaceRootPath: tmpRoot,
      name: 'replay session',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [] as unknown as StoredSession['messages'],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as StoredSession
    writeSessionJsonl(filePath, stored)
    const managed = createManagedSession(
      { id: sessionId, name: stored.name, createdAt: stored.createdAt },
      { id: 'ws_steer', name: 'WS', rootPath: tmpRoot, createdAt: Date.now() } as never,
      { productSpaceId: TEST_SPACE_ID, accountId: TEST_ACCOUNT_ID },
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    // getOrCreateAgent 在 claim（applyTurnInvocationSource）之后跑——在这里
    // 捕获 claim 时刻的三值再抛错（回合不继续，断言点确定）。
    ;(sm as unknown as { getOrCreateAgent: unknown }).getOrCreateAgent = async (managedArg: { activeTurnSource?: unknown; activeTurnPairedCaller?: unknown; activeTurnPairId?: unknown; hidden?: unknown; systemPromptPreset?: unknown; productSpaceId?: unknown }) => {
      // getOrCreateAgent 在 claim（applyTurnInvocationSource）之后、新 agent
      // 位点之前跑——此处捕获的 activeTurn 两值正是新 agent 位点与 facade
      // 逐次复核共用的输入；agent.allowPoloCapabilities 由同一表达式在
      // 新 agent 位点落（真值表另测）。
      captured.claims.push({
        activeTurnSource: managedArg.activeTurnSource,
        activeTurnPairedCaller: managedArg.activeTurnPairedCaller,
        activeTurnPairId: managedArg.activeTurnPairId,
        hidden: managedArg.hidden,
        isMini: managedArg.systemPromptPreset === 'mini',
      })
      throw new Error('stop the turn here — claim binding is what we assert')
    }
    void agentStub
    return managed
  }

  it('AC-C1-17：headless 发往带能力工具的在途回合 → 排队（不 redirect）', async () => {
    const { managed } = seedProcessingSession('steer-cap', true)
    await sm.sendMessage('steer-cap', 'headless text', undefined, undefined, { invocationSource: 'headless' })
    expect(captured.redirects).toHaveLength(0)
    expect(managed.messageQueue).toHaveLength(1)
    expect(managed.messageQueue[0]!.options).toMatchObject({ invocationSource: 'headless' })
  })

  it('AC-C1-17：headless 发往无能力工具回合 → 今日行为（steer）不变', async () => {
    const { managed } = seedProcessingSession('steer-nocap', false)
    await sm.sendMessage('steer-nocap', 'headless text', undefined, undefined, { invocationSource: 'headless' })
    expect(captured.redirects).toHaveLength(1)
    expect(managed.messageQueue).toHaveLength(0)
  })

  it('AC-C1-17：desktop 消息发往带能力回合 → 照常 steer（收窄只对 headless）', async () => {
    const { managed } = seedProcessingSession('steer-desktop', true)
    await sm.sendMessage('steer-desktop', 'desktop text', undefined, undefined, { invocationSource: 'desktop' })
    expect(captured.redirects).toHaveLength(1)
    expect(managed.messageQueue).toHaveLength(0)
  })

  it('AC-C1-16：配对 CLI 消息回合中入队 → 出队重放的回合仍 headless+配对（工具不消失）；配对身份同代际绑定（二轮 P1-2a）', async () => {
    seedIdleSession('replay-paired', null)
    // 先排一条队（roundabout：用一个在途回合的 seed 太重——直接借
    // steerOrQueueMidStreamSend 的入队路径：processing 会话 + redirect=false
    // 的 stub；这里用独立受控做法——把 options 断言在 claim 捕获上，分两步）。
    // 第一步：直接发起（空闲会话）——claim 捕获 activeTurn 三值。
    await sm.sendMessage('replay-paired', 'paired turn', undefined, undefined, { invocationSource: 'headless', pairedCaller: true, pairedPairId: 'pair-1' }).catch(() => {})
    expect(captured.claims[0]).toMatchObject({
      activeTurnSource: 'headless',
      activeTurnPairedCaller: true,
      // 二轮 P1-2a：配对身份与 pairing fact 同代际绑定——facade 逐次复核
      // （总开关/撤销）的事实来源。
      activeTurnPairId: 'pair-1',
    })
    // 空间绑定 + 捕获的两值 → 真值表给出 true（新 agent 位点即落 true）。
    expect(computeCapabilityToolsEligibility({
      invocationSource: captured.claims[0]!.activeTurnSource as 'headless',
      hidden: captured.claims[0]!.hidden as boolean | undefined,
      isMini: captured.claims[0]!.isMini as boolean | undefined,
      sessionProductSpaceId: TEST_SPACE_ID,
      activeProductSpaceId: TEST_SPACE_ID,
      pairedCaller: captured.claims[0]!.activeTurnPairedCaller === true,
    })).toBe(true)
  })

  it('AC-C1-16：未配对出队 headless 无工具（pairedCaller false → allowPoloCapabilities false）；配对身份不残留', async () => {
    seedIdleSession('replay-unpaired', null)
    await sm.sendMessage('replay-unpaired', 'legacy turn', undefined, undefined, { invocationSource: 'headless', pairedCaller: false, pairedPairId: 'pair-1' as string | undefined }).catch(() => {})
    expect(captured.claims[0]).toMatchObject({
      activeTurnSource: 'headless',
      activeTurnPairedCaller: false,
      // 非 pairedCaller 回合不绑配对身份（同代际清理——desktop/legacy 回合
      // 永不继承 pair id）。
      activeTurnPairId: undefined,
    })
    expect(computeCapabilityToolsEligibility({
      invocationSource: captured.claims[0]!.activeTurnSource as 'headless',
      hidden: captured.claims[0]!.hidden as boolean | undefined,
      isMini: captured.claims[0]!.isMini as boolean | undefined,
      sessionProductSpaceId: TEST_SPACE_ID,
      activeProductSpaceId: TEST_SPACE_ID,
      pairedCaller: captured.claims[0]!.activeTurnPairedCaller === true,
    })).toBe(false)
  })

  it('AC-C1-16：队列回灌按值保存 options——中流入队的那条在出队重放时保持 headless+配对', async () => {
    // 入队半程：processing 会话 + 不可 steer 的 stub → headless 配对消息入队。
    const seed = seedProcessingSession('replay-queue', false)
    const unsteerableAgent = {
      ...(seed.agent as unknown as Record<string, unknown>),
      redirect: () => false,
      allowPoloCapabilities: false,
    }
    ;(seed.managed as unknown as { agent: unknown }).agent = unsteerableAgent
    await sm.sendMessage('replay-queue', 'queued paired msg', undefined, undefined, { invocationSource: 'headless', pairedCaller: true })
    expect(seed.managed.messageQueue).toHaveLength(1)
    const queuedOptions = seed.managed.messageQueue[0]!.options
    expect(queuedOptions).toMatchObject({ invocationSource: 'headless', pairedCaller: true })
    // 出队半程：换成空闲会话 claim 捕获，重放这条队列项的 options。
    const replayManaged = seedIdleSession('replay-queue-idle', null)
    void replayManaged
    await sm.sendMessage('replay-queue-idle', 'queued paired msg', undefined, undefined, queuedOptions).catch(() => {})
    expect(captured.claims[0]).toMatchObject({
      activeTurnSource: 'headless',
      activeTurnPairedCaller: true,
    })
  })
})
