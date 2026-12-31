// Hermetic config root FIRST: CONFIG_DIR is captured at module load, and the
// machine's real ~/.polo-ai (admin-managed default connection) must not leak
// into this fixture — see ./__tests__/hermetic-config-root.ts.
import './__tests__/hermetic-config-root.ts'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

/**
 * POO-534（二轮）— the pre-delivery check at the SessionManager level:
 *  - 裁决 A: the Goal yield narrows to `verifying` (an `active` Goal without
 *    a pending candidate covers NOTHING — the new parking takes over);
 *  - the SKIPPED answer shape (ok:true + overall:'passed' + the `skipped`
 *    marker — the worker reads it as a release; FR-18 回复里不提);
 *  - the synthetic parent entry (POO-536 contract): toolInput carries
 *    `kind: 'pre_deliver_check'` AND the title;
 *  - F2 不可用回退: without the delegate base the plan verify still answers
 *    via queryLlm — AND writes the same synthetic 「核对」 entry (both plan
 *    verify executor paths render the badge);
 *  - workerPlanVerifyTimeoutMs: the shipped default and the env override.
 */

const { SessionManager, createManagedSession } = await import('./SessionManager.ts')
const { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('../runtime/product-space-executions')
const { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } = await import('../handlers/rpc/trusted-product-space-account')
const { DELEGATE_RUNTIME_DEFAULTS } = await import('@polo-ai/shared/agent/delegate/runtime-params')
const { getAdminDelegatePolicy, setAdminDelegatePolicy } = await import('@polo-ai/shared/config')
type ResolvedDelegatePolicy = import('@polo-ai/shared/admin').ResolvedDelegatePolicy

const TEST_ACCOUNT_ID = 'account-pre-deliver-session'
const TEST_SPACE_ID = 'space-pre-deliver-session'
const WORKSPACE_ID = 'ws_pre_deliver_session'

describe('pre-delivery check at the SessionManager level (POO-534 二轮)', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof import('./SessionManager').SessionManager>
  let events: Array<Record<string, unknown>>
  const seededSessionIds = new Set<string>()

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-pre-deliver-'))
    sm = new SessionManager()
    events = []
    setSyncTrustedProductSpaceAccountId(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpaceAccount(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpace(TEST_SPACE_ID)
    setTrustedProductSpaceAccountProvider(async () => TEST_ACCOUNT_ID)
    sm.setEventSink(((_channel: string, _target: unknown, event: Record<string, unknown>) => {
      events.push(event)
    }) as never)
    ;(sm as unknown as { _goalController?: unknown })._goalController = {
      bindTurn: () => ({ bound: false, reason: 'no running goal' }),
      observeTurnEvent: async () => { },
      noteProducedAssistantMessage: () => false,
      admitSupplementFromQueue: () => false,
      settlePendingVerification: async () => ({}),
      onTurnComplete: async () => { },
      onTurnAborted: async () => { },
    }
  })

  afterEach(async () => {
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
    const queue = (sm as unknown as { sessionStorage: { persistenceQueue: { cancel: (id: string) => void } } }).sessionStorage.persistenceQueue
    for (const id of seededSessionIds) {
      try { queue.cancel(id) } catch { /* ignore */ }
    }
    seededSessionIds.clear()
    await (sm as unknown as { sessionStorage: { persistenceQueue: { flushAll: () => Promise<void> } } }).sessionStorage.persistenceQueue.flushAll().catch(() => { })
    await new Promise(resolve => setTimeout(resolve, 20))
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function buildWorkspace() {
    return { id: WORKSPACE_ID, name: 'Pre-deliver Workspace', rootPath: tmpRoot, createdAt: Date.now() } as never
  }

  interface PreDeliverResponse { requestId: string; ok: boolean; verdict?: unknown; error?: string }
  interface SubactivityEvent { type: string; toolName?: string; toolUseId?: string; toolInput?: Record<string, unknown>; result?: string; isError?: boolean }

  function makeFakeAgent(yields: Array<Record<string, unknown>>, capture: {
    preDeliverResponses: PreDeliverResponse[]
    planResponses: PreDeliverResponse[]
    subactivities: SubactivityEvent[]
  }): Record<string, unknown> {
    const agent = {
      allowRequestUserInput: false,
      allowRenderUi: false,
      allowGenerateApp: false,
      allowGoalUpdate: false,
      allowLocalFolderAsking: false,
      allowProjectContext: false,
      allowFileEditAt: false,
      supportsBranching: true,
      setCurrentTurnInvocationSource(_source: unknown) {},
      getModel: () => 'fake-model',
      // POO-610（C3）：回合 prep 的目录接线读公开访问器（SessionManager 与
      // 派发处同源；permissionManager 是 protected 不直接用）——夹具补齐。
      getPermissionMode: () => 'allow-all' as const,
      getSessionId: () => null,
      isProcessing: () => false,
      setAllSources: () => {},
      setSourceServers: async () => {},
      getSummarizeCallback: () => undefined,
      setSessionTurnGeneration: () => {},
      interruptForHandoff: () => {},
      forceAbort: () => {},
      respondToPermission: () => {},
      emitDelegateSubactivity: (event: SubactivityEvent) => { capture.subactivities.push(event) },
      respondPreDeliverVerify: (response: PreDeliverResponse) => { capture.preDeliverResponses.push(response) },
      respondPlanVerify: (response: PreDeliverResponse) => { capture.planResponses.push(response) },
      queryLlm: async () => ({ text: JSON.stringify({ overall: 'passed', items: [{ id: 't1', passed: true }], summary: 'ok' }) }),
      chat: async function* () {
        for (const event of yields) yield event
      },
    }
    ;(agent as Record<string, unknown>).disposeForRestart = async () => {}
    return agent
  }

  const WORKER_AUTO = { continuations: 0, thinkingRetries: 0, emptyRetries: 0, toolBlocks: 0, limitDowngrades: 0, overflowResends: 0, compactions: 0, segments: 0, planNudges: 0 }

  function buildSession(sessionId: string): { agent: unknown; goal?: unknown; plan?: unknown; [key: string]: unknown } {
    const managed = createManagedSession(
      { id: sessionId, name: 'pre-deliver session test' },
      buildWorkspace(),
      { messagesLoaded: true, productSpaceId: TEST_SPACE_ID, accountId: TEST_ACCOUNT_ID } as never,
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    seededSessionIds.add(sessionId)
    return managed as unknown as { agent: unknown; goal?: unknown; plan?: unknown; [key: string]: unknown }
  }

  /** A minimal fake coordinator (the delegateCheckRuntimes seeding for the synthetic-entry test). */
  function seedCheckRuntime(sessionId: string): { logEntries: Array<Record<string, unknown>>; dispatches: Array<Record<string, unknown>> } {
    const logEntries: Array<Record<string, unknown>> = []
    const dispatches: Array<Record<string, unknown>> = []
    const coordinator = {
      policy: () => undefined,
      dispatch: async (input: unknown, ctx: Record<string, unknown>) => {
        dispatches.push({ input, ctx })
        return {
          ok: true,
          result: {
            status: 'completed',
            progress: { done: 1, total: 1 },
            conclusion: JSON.stringify({ overall: 'passed', issues: [], summary: 'ok' }),
            evidence: [],
            uncertain: [],
          },
        }
      },
      cancel: () => { },
      appendLogEntry: (entry: Record<string, unknown>) => { logEntries.push(entry) },
    }
    ;(sm as unknown as { delegateCheckRuntimes: Map<string, unknown> }).delegateCheckRuntimes.set(sessionId, {
      coordinator,
      params: { ...DELEGATE_RUNTIME_DEFAULTS },
      policy: undefined,
    })
    return { logEntries, dispatches }
  }

  async function runPreDeliverTurn(sessionId: string, requestId = 'pd-1'): Promise<void> {
    await sm.sendMessage(sessionId, 'do the work', undefined, undefined, { invocationSource: 'desktop' })
    void requestId
  }

  it('裁决 A（收窄）: an ACTIVE Goal does NOT yield — the request falls through (answers the unavailable skip, not goal_active)', async () => {
    const capture = { preDeliverResponses: [] as PreDeliverResponse[], planResponses: [] as PreDeliverResponse[], subactivities: [] as SubactivityEvent[] }
    const managed = buildSession('pd-goal-active')
    ;(managed as unknown as { goal: unknown }).goal = { id: 'g1', status: 'active' }
    managed.agent = makeFakeAgent([
      { type: 'pre_deliver_verify_request', requestId: 'pd-active-1', writtenPaths: ['/ws/a.md'], waitMs: 300_000 },
      { type: 'text_complete', text: 'done', isIntermediate: false, turnId: 't1' },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ] as Array<Record<string, unknown>>, capture) as unknown as Record<string, unknown>

    await sm.sendMessage('pd-goal-active', 'do the work', undefined, undefined, { invocationSource: 'desktop' })

    expect(capture.preDeliverResponses).toHaveLength(1)
    const response = capture.preDeliverResponses[0]!
    expect(response.ok).toBe(true)
    const verdict = response.verdict as { overall: string; skipped?: string }
    expect(verdict.overall).toBe('passed')
    // 裁决 A: NOT the goal marker — an active Goal without a pending
    // candidate covers nothing; the unavailable base answers instead.
    expect(verdict.skipped).toBe('unavailable')
    expect(verdict.skipped).not.toBe('goal_active')
  })

  it('裁决 A（收窄）: a VERIFYING Goal covers the turn — the goal_active skip answers without a check', async () => {
    const capture = { preDeliverResponses: [] as PreDeliverResponse[], planResponses: [] as PreDeliverResponse[], subactivities: [] as SubactivityEvent[] }
    const managed = buildSession('pd-goal-verifying')
    ;(managed as unknown as { goal: unknown }).goal = { id: 'g1', status: 'verifying' }
    managed.agent = makeFakeAgent([
      { type: 'pre_deliver_verify_request', requestId: 'pd-verifying-1', writtenPaths: ['/ws/a.md'], waitMs: 300_000 },
      { type: 'text_complete', text: 'done', isIntermediate: false, turnId: 't1' },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ] as Array<Record<string, unknown>>, capture) as unknown as Record<string, unknown>

    await sm.sendMessage('pd-goal-verifying', 'do the work', undefined, undefined, { invocationSource: 'desktop' })

    expect(capture.preDeliverResponses).toHaveLength(1)
    const response = capture.preDeliverResponses[0]!
    expect(response.ok).toBe(true)
    const verdict = response.verdict as { overall: string; issues: unknown[]; summary: string; skipped?: string }
    // 跳过应答形状（FR-18）：ok:true + passed + 空问题 + skipped 标记。
    expect(verdict.overall).toBe('passed')
    expect(verdict.issues).toEqual([])
    expect(verdict.skipped).toBe('goal_active')
    expect(verdict.summary).toContain('Goal')
  })

  it('跳过应答形状（unavailable）：ok:true + passed + skipped 标记，回复里不提', async () => {
    const capture = { preDeliverResponses: [] as PreDeliverResponse[], planResponses: [] as PreDeliverResponse[], subactivities: [] as SubactivityEvent[] }
    buildSession('pd-unavailable')
    const agent = makeFakeAgent([
      { type: 'pre_deliver_verify_request', requestId: 'pd-unavail-1', writtenPaths: ['/ws/a.md'], waitMs: 300_000 },
      { type: 'text_complete', text: 'done', isIntermediate: false, turnId: 't1' },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ] as Array<Record<string, unknown>>, capture)
    ;(sm as unknown as { sessions: Map<string, { agent: unknown }> }).sessions.get('pd-unavailable')!.agent = agent as unknown as Record<string, unknown>

    await sm.sendMessage('pd-unavailable', 'do the work', undefined, undefined, { invocationSource: 'desktop' })

    expect(capture.preDeliverResponses).toHaveLength(1)
    const response = capture.preDeliverResponses[0]!
    expect(response.requestId).toBe('pd-unavail-1')
    expect(response.ok).toBe(true)
    const verdict = response.verdict as { overall: string; issues: unknown[]; skipped?: string }
    expect(verdict.overall).toBe('passed')
    expect(verdict.issues).toEqual([])
    expect(verdict.skipped).toBe('unavailable')
    // No synthetic check entry (the base is unavailable).
    expect(capture.subactivities).toHaveLength(0)
  })

  it('合成父条目（POO-536 契约）：kind=pre_deliver_check 且带 title；子活动挂在它下面；话确记录落 passed', async () => {
    const capture = { preDeliverResponses: [] as PreDeliverResponse[], planResponses: [] as PreDeliverResponse[], subactivities: [] as SubactivityEvent[] }
    const managed = buildSession('pd-synthetic')
    const { logEntries, dispatches } = seedCheckRuntime('pd-synthetic')
    managed.agent = makeFakeAgent([
      { type: 'pre_deliver_verify_request', requestId: 'pd-synth-1', writtenPaths: [], waitMs: 300_000, replyExcerpt: 'the reply' },
      { type: 'text_complete', text: 'done', isIntermediate: false, turnId: 't1' },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ] as Array<Record<string, unknown>>, capture) as unknown as Record<string, unknown>

    await sm.sendMessage('pd-synthetic', 'do the work', undefined, undefined, { invocationSource: 'desktop' })

    // The brain ran through the seeded coordinator (把关档 dispatch).
    expect(dispatches).toHaveLength(1)
    const dispatched = dispatches[0]!
    expect((dispatched.input as { tier?: string }).tier).toBe('gatekeeper')
    expect((dispatched.ctx as { logKind?: string }).logKind).toBe('pre_deliver_check')
    // The synthetic parent entry (POO-536): tool_start with kind + title,
    // then the tool_result on the SAME toolUseId.
    const starts = capture.subactivities.filter(e => e.type === 'tool_start')
    expect(starts).toHaveLength(1)
    expect(starts[0]!.toolName).toBe('delegate')
    expect(starts[0]!.toolInput).toMatchObject({ title: '交付前核对', kind: 'pre_deliver_check' })
    const results = capture.subactivities.filter(e => e.type === 'tool_result')
    expect(results).toHaveLength(1)
    expect(results[0]!.toolUseId).toBe(starts[0]!.toolUseId)
    expect(results[0]!.isError).toBe(false)
    // The worker got the REAL passed verdict (from the brain's conclusion).
    expect(capture.preDeliverResponses).toHaveLength(1)
    const response = capture.preDeliverResponses[0]!
    expect(response.ok).toBe(true)
    expect((response.verdict as { overall: string }).overall).toBe('passed')
    // The verdict record lands ONLY after a successful mapping (建议 8).
    expect(logEntries).toHaveLength(1)
    expect(logEntries[0]).toMatchObject({ kind: 'pre_deliver_check', preDeliverCheck: 'passed' })
    // F2' 字段对位（soft-raven line20 实锤）：把捕获的 tool_start 按真实
    // 链路回放进记录器（emitDelegateSubactivity → 事件队列 → processEvent），
    // 断言落盘条目带 toolInput（DTO 权威字段）——记录器读得到 kind，投影才
    // 渲染「核对」行。
    const proc = (sm as unknown as { processEvent: (m: unknown, e: unknown) => Promise<void> }).processEvent
    await proc.call(sm, managed, starts[0] as never)
    const msgs = (managed as unknown as { messages: Array<Record<string, unknown>> }).messages
    const synthRecord = msgs.find(m => m.toolUseId === starts[0]!.toolUseId)
    expect(synthRecord).toBeDefined()
    expect(synthRecord!.toolInput).toMatchObject({ title: '交付前核对', kind: 'pre_deliver_check' })
  })

  it('F2 不可用回退 queryLlm（计划路径）：换脑底座不可用时照常应答，且「核对」合成条目两条路径都出现', async () => {
    const capture = { preDeliverResponses: [] as PreDeliverResponse[], planResponses: [] as PreDeliverResponse[], subactivities: [] as SubactivityEvent[] }
    const managed = buildSession('pd-plan-fallback')
    ;(managed as unknown as { plan: unknown }).plan = {
      id: 'plan-1', status: 'active', objective: 'obj', revision: 1,
      items: [{ id: 't1', content: 'step', status: 'completed', credited: true }],
      noProgressRounds: 0, verificationFailures: 0, trace: [], writtenPaths: [], facts: [],
      createdAt: 1, updatedAt: 1, turnId: 'turn-0',
    }
    managed.agent = makeFakeAgent([
      { type: 'plan_verify_request', requestId: 'rv-1', replyExcerpt: 'reply' },
      { type: 'text_complete', text: 'done', isIntermediate: false, turnId: 't1' },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ] as Array<Record<string, unknown>>, capture) as unknown as Record<string, unknown>

    await sm.sendMessage('pd-plan-fallback', 'finish', undefined, undefined, { invocationSource: 'desktop' })

    // The POO-481 queryLlm answered ok:true with the scripted verdict.
    expect(capture.planResponses).toHaveLength(1)
    expect(capture.planResponses[0]!.ok).toBe(true)
    expect((capture.planResponses[0]!.verdict as { overall: string }).overall).toBe('passed')
    // F2：queryLlm 兜底路径同样落合成条目（start 带 kind='pre_deliver_check'
    // + title；result 落 passed 且非 error）——步骤列表投影两条执行路径都
    // 渲染「核对」徽标。
    const starts = capture.subactivities.filter(e => e.type === 'tool_start')
    expect(starts).toHaveLength(1)
    expect(starts[0]!.toolName).toBe('delegate')
    expect(starts[0]!.toolInput).toMatchObject({ title: '计划核验', kind: 'pre_deliver_check' })
    const results = capture.subactivities.filter(e => e.type === 'tool_result')
    expect(results).toHaveLength(1)
    expect(results[0]!.toolUseId).toBe(starts[0]!.toolUseId)
    expect(results[0]!.isError).toBe(false)
    expect(String(results[0]!.result)).toContain('"overall":"passed"')
    // F2' 字段对位：queryLlm 兜底路径的合成条目同样按真实链路回放进记录器，
    // 落盘条目带 toolInput（soft-raven line20 实锤的对位——没有它投影渲染
    // 不出「核对」行）。
    const proc = (sm as unknown as { processEvent: (m: unknown, e: unknown) => Promise<void> }).processEvent
    await proc.call(sm, managed, starts[0] as never)
    const fallbackMsgs = (managed as unknown as { messages: Array<Record<string, unknown>> }).messages
    const fallbackRecord = fallbackMsgs.find(m => m.toolUseId === starts[0]!.toolUseId)
    expect(fallbackRecord).toBeDefined()
    expect(fallbackRecord!.toolInput).toMatchObject({ title: '计划核验', kind: 'pre_deliver_check' })
    expect(capture.preDeliverResponses).toHaveLength(0)
  })

  it('workerPlanVerifyTimeoutMs：默认 300_000；POLO_TURN_RUNTIME_PARAMS 覆盖随之取值', () => {
    const smAny = sm as unknown as { workerPlanVerifyTimeoutMs: () => number }
    delete process.env.POLO_TURN_RUNTIME_PARAMS
    expect(smAny.workerPlanVerifyTimeoutMs()).toBe(300_000)
    process.env.POLO_TURN_RUNTIME_PARAMS = JSON.stringify({ planVerifyTimeoutMs: 60_000 })
    try {
      expect(smAny.workerPlanVerifyTimeoutMs()).toBe(60_000)
    } finally {
      delete process.env.POLO_TURN_RUNTIME_PARAMS
    }
    // Invalid JSON / non-positive values fall back to the default.
    process.env.POLO_TURN_RUNTIME_PARAMS = 'not-json'
    expect(smAny.workerPlanVerifyTimeoutMs()).toBe(300_000)
    process.env.POLO_TURN_RUNTIME_PARAMS = JSON.stringify({ planVerifyTimeoutMs: -1 })
    expect(smAny.workerPlanVerifyTimeoutMs()).toBe(300_000)
    delete process.env.POLO_TURN_RUNTIME_PARAMS
  })

  it('正向钉（POO-563 复查 P1）：策略同值（无重写）时 checkBrainAvailableFor 放行——核对脑子正常运行并交回真实 verdict，不是 unavailable 跳过', async () => {
    // 复现形状（SM:5571 恒 false 的生产机制）：协调器创建时存下的是当时
    // getAdminDelegatePolicy() 返回的那份对象，之后每次现读都从 config.json
    // 重解析返回**新对象**——两侧同值、身份永不相等。既有用例只钉了
    // unavailable / goal_active 两种跳过（夹具里两侧都是 undefined，=== 碰巧
    // 成立），恒 false 因此漏网。本用例走**真实**装甲链：策略已配 →
    // ensureDelegateCoordinator 真建协调器（存下创建时身份）→ 交付前核对
    // 放行 → 派把关档脑子 → 真实 verdict 回 worker。
    const TEST_POLICY = {
      version: 1,
      tiers: {
        gatekeeper: { defaultModel: 'gk-pre-deliver', models: ['gk-pre-deliver'] },
        runner: { defaultModel: 'run-pre-deliver', models: ['run-pre-deliver'] },
      },
    } as ResolvedDelegatePolicy
    // updateStoredConfig 对缺 workspaces 数组的配置一律 no-op——hermetic 根
    // 里没有 config.json，先补最小种子（同 delegate-stamp-rebuild.test.ts）。
    const configDir = process.env.POLO_AI_CONFIG_DIR
    expect(configDir).toBeTruthy()
    writeFileSync(join(configDir!, 'config.json'), JSON.stringify({ version: 1, workspaces: [] }), 'utf-8')
    setAdminDelegatePolicy(TEST_POLICY)
    try {
      // 同值确认：现读返回的是**新对象**（每次重解析），与写入值同值不同身份。
      const read1 = getAdminDelegatePolicy()
      const read2 = getAdminDelegatePolicy()
      expect(read1).not.toBeUndefined()
      expect(read1).not.toBe(read2)
      expect(JSON.stringify(read1)).toBe(JSON.stringify(TEST_POLICY))

      const capture = { preDeliverResponses: [] as PreDeliverResponse[], planResponses: [] as PreDeliverResponse[], subactivities: [] as SubactivityEvent[] }
      const managed = buildSession('pd-policy-match')
      const agent = makeFakeAgent([
        { type: 'pre_deliver_verify_request', requestId: 'pd-match-1', writtenPaths: [], waitMs: 300_000, replyExcerpt: 'the reply' },
        { type: 'text_complete', text: 'done', isIntermediate: false, turnId: 't1' },
        { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
        { type: 'complete' },
      ] as Array<Record<string, unknown>>, capture) as unknown as Record<string, unknown>
      // 脑子通道：真协调器的 runBrain 经 sendDelegateRun 起脑子（生产接缝）。
      // 脑子直接交回 verdict JSON（extractVerdictObject 的直读形状）。
      let runBrainCalls = 0
      ;(agent as Record<string, unknown>).sendDelegateRun = () => {
        runBrainCalls++
        return Promise.resolve({
          status: 'completed',
          text: JSON.stringify({ overall: 'passed', issues: [], summary: 'ok' }),
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          model: 'gk-pre-deliver',
        })
      }
      managed.agent = agent as unknown as Record<string, unknown>

      await sm.sendMessage('pd-policy-match', 'do the work', undefined, undefined, { invocationSource: 'desktop' })

      // 核对脑子**正常运行**：把关档 dispatch 真的起了一次脑子。
      expect(runBrainCalls).toBe(1)
      // worker 拿到的是脑子的**真实** verdict——不是 skipped:'unavailable' 应答。
      expect(capture.preDeliverResponses).toHaveLength(1)
      const response = capture.preDeliverResponses[0]!
      expect(response.requestId).toBe('pd-match-1')
      expect(response.ok).toBe(true)
      const verdict = response.verdict as { overall: string; issues: unknown[]; summary: string; skipped?: string }
      expect(verdict.overall).toBe('passed')
      expect(verdict.issues).toEqual([])
      expect(verdict.skipped).toBeUndefined()
      // 合成父条目（换脑路径的 POO-536 契约）照常落。
      const starts = capture.subactivities.filter(e => e.type === 'tool_start')
      expect(starts).toHaveLength(1)
      expect(starts[0]!.toolName).toBe('delegate')
      expect(starts[0]!.toolInput).toMatchObject({ title: '交付前核对', kind: 'pre_deliver_check' })
      const results = capture.subactivities.filter(e => e.type === 'tool_result')
      expect(results).toHaveLength(1)
      expect(results[0]!.toolUseId).toBe(starts[0]!.toolUseId)
      expect(results[0]!.isError).toBe(false)
    } finally {
      // 清干净：本文件后续（无）与其它用例的「fresh machine」形状不受污染。
      setAdminDelegatePolicy(undefined)
    }
  })
})
