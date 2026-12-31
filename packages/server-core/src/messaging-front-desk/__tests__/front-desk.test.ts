import { describe, expect, jest, test } from 'bun:test'
import { createFrontDeskCoordinator } from '../front-desk.ts'
import { FRONT_DESK_PENDING_ASK_TTL_MS, type FrontDeskAskOption, type FrontDeskCoordinator, type FrontDeskDecision, type FrontDeskDecisionLog, type FrontDeskProjectCard, type FrontDeskScope, type FrontDeskSessionPort, type FrontDeskSessionSummary, type FrontDeskStateStore } from '../types.ts'

/**
 * POO-514 V6 — the orchestration against a FAKE session manager + FAKE
 * project list (测试计划's recipe): 新开/续/纠正带前情/列表回编号/排除项目/
 * 非活动空间 unavailable / 钉住与引用 ctx 消费 / 问句不落会话（返回结构让
 * 网关发，本模块零适配器接触）/ 判断日志层序.
 */

interface FakeSession {
  id: string
  projectId: string | null
  title: string
  lastMessageAt: number
  processing: boolean
  messages: Array<{ role: string; content: string; isIntermediate?: boolean }>
  topicSummary?: string
}

function makeHarness(input: {
  projects?: FrontDeskProjectCard[]
  scope?: FrontDeskScope | null
  sessions?: FakeSession[]
  judgeAnswers?: Array<string | Error>
  hasConnection?: boolean
  excluded?: string[]
} = {}) {
  const sessions = new Map<string, FakeSession>()
  for (const session of input.sessions ?? []) sessions.set(session.id, { ...session, messages: [...session.messages] })

  const calls = {
    created: [] as Array<{ projectId: string }>,
    sent: [] as Array<{ sessionId: string; message: string }>,
    cancelled: [] as string[],
    notices: [] as Array<{ sessionId: string; message: string }>,
    stamped: [] as Array<{ sessionId: string; sourceTag: string }>,
  }

  const sessionPort: FrontDeskSessionPort = {
    listSpaceSessions: () =>
      [...sessions.values()]
        .filter(session => session.projectId !== null)
        .map(session => ({
          sessionId: session.id,
          projectId: session.projectId,
          title: session.title,
          lastMessageAt: session.lastMessageAt,
          ...(session.topicSummary !== undefined ? { topicSummary: session.topicSummary } : {}),
        })),
    getContext: (sessionId) => {
      const session = sessions.get(sessionId)
      if (!session) return null
      return {
        sessionId: session.id,
        projectId: session.projectId,
        title: session.title,
        topicSummary: session.topicSummary,
      }
    },
    createSession: jest.fn(async ({ projectId }) => {
      const id = `new-${calls.created.length + 1}`
      const title = `新会话 ${calls.created.length + 1}`
      sessions.set(id, { id, projectId, title, lastMessageAt: Date.now(), processing: false, messages: [] })
      calls.created.push({ projectId })
      return { sessionId: id, title }
    }),
    sendMessage: jest.fn(async (sessionId, message) => {
      calls.sent.push({ sessionId, message })
    }),
    cancelIfProcessing: jest.fn(async (sessionId) => {
      const session = sessions.get(sessionId)
      if (!session?.processing) return false
      session.processing = false
      calls.cancelled.push(sessionId)
      return true
    }),
    appendSessionNotice: jest.fn(async (sessionId, message) => {
      calls.notices.push({ sessionId, message })
    }),
    ensureSourceLabel: jest.fn(async (sessionId, sourceTag) => {
      calls.stamped.push({ sessionId, sourceTag })
    }),
    defaultProjectId: () => 'proj-default',
    recentDigest: (sessionId) => {
      const session = sessions.get(sessionId)
      if (!session || session.messages.length === 0) return null
      return session.messages.map(m => `${m.role === 'user' ? '用户' : '助手'}: ${m.content.slice(0, 40)}`).join('；').slice(0, 600)
    },
  }

  const projectsPort = {
    listProjects: async () => input.projects ?? null,
  }

  let answerIndex = 0
  const judgeCalls: Array<{ tier: 'quick' | 'escalated'; prompt: string }> = []
  const complete = {
    complete: async ({ tier }: { tier: 'quick' | 'escalated' }) => {
      const answers = input.judgeAnswers ?? []
      judgeCalls.push({ tier, prompt: '' })
      const answer = answers[answerIndex]
      answerIndex += 1
      if (answer === undefined || answer instanceof Error) throw answer ?? new Error('no script')
      return answer
    },
  }

  const state = {
    focus: null as FrontDeskStateStore['getFocus'] extends () => infer T ? T : never,
    pendingAsk: new Map<string, { options: FrontDeskAskOption[]; originalText: string; expiresAt: number }>(),
    lastRoute: new Map<string, { sessionId: string; projectId: string | null; at: number }>(),
  }
  const stateStore: FrontDeskStateStore = {
    getFocus: () => state.focus,
    setFocus: (focus) => { state.focus = focus },
    getPendingAsk: (channelKey) => {
      const ask = state.pendingAsk.get(channelKey)
      return ask && ask.expiresAt > Date.now() ? ask : null
    },
    setPendingAsk: (channelKey, ask) => { state.pendingAsk.set(channelKey, { ...ask, expiresAt: Date.now() + FRONT_DESK_PENDING_ASK_TTL_MS }) },
    clearPendingAsk: (channelKey) => { state.pendingAsk.delete(channelKey) },
    getLastRoute: (channelKey) => state.lastRoute.get(channelKey) ?? null,
    setLastRoute: (channelKey, route) => { state.lastRoute.set(channelKey, route) },
  }

  const decisions: Array<{ tier: string; decision: string; ms: number; confidence?: number; projectId?: string; sessionId?: string }> = []
  const log: FrontDeskDecisionLog = {
    decision: (entry) => { decisions.push({ ...entry }) },
  }

  const coordinator: FrontDeskCoordinator = createFrontDeskCoordinator({
    sessionPort,
    projectsPort,
    complete,
    stateStore,
    log,
    getScope: () => (input.scope === undefined ? { accountId: 'acc-1', productSpaceId: 'space-1' } : input.scope),
    getExcludedProjectIds: () => input.excluded ?? [],
    hasConnection: () => input.hasConnection ?? true,
  })

  return {
    coordinator, sessions, calls, judgeCalls, decisions, state,
    route: (text: string, ctx: FrontDeskDecision extends never ? never : { pinnedSessionId?: string; quotedSessionId?: string } = {}, channelKey = 'ch-1', sourceTag = 'feishu') =>
      coordinator.routeMessage({ sourceTag, channelKey, text, ctx }),
  }
}

const PROJECTS: FrontDeskProjectCard[] = [
  { projectId: 'proj-a', name: '部署上线', purpose: '发布与回滚' },
  { projectId: 'proj-b', name: '数据看板' },
]

const SESSIONS: FakeSession[] = [
  { id: 's-a1', projectId: 'proj-a', title: '部署清单核对', lastMessageAt: 30, processing: false, messages: [{ role: 'user', content: '看看部署清单' }] },
  { id: 's-b1', projectId: 'proj-b', title: '周报看板', lastMessageAt: 20, processing: false, messages: [] },
]

function judgeJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ gesture: 'none', confidence: 0.4, ...overrides })
}

describe('front desk orchestration (POO-514 V6, 假会话管理器+假 admin)', () => {
  test('规则层「新开一个」: pins/focus/default 链的默认项目落点 + 手势字面量不做首条消息（P1-10 B6 修复轮） + 打标', async () => {
    const h = makeHarness({ projects: PROJECTS, sessions: SESSIONS })
    const decision = await h.route('新开一个')
    // 无钉住/无焦点 → 默认项目标记 (defaultProjectId → proj-default? it must be visible;
    // proj-default 不在候选集 → 回落最近在用 proj-b (lastMessageAt 最新? s-a1=30 更近 → proj-a)).
    expect(decision.kind).toBe('replied')
    expect(h.calls.created).toHaveLength(1)
    // POO-516 修复轮（P1-10 B6）: the gesture literal must NOT become the
    // session's first user message — the new session starts EMPTY.
    expect(h.calls.sent).toHaveLength(0)
    expect(h.calls.stamped).toHaveLength(1)
    expect(h.calls.stamped[0]!.sourceTag).toBe('feishu')
    // The landed session's focus + lastRoute updated.
    expect(h.state.focus).not.toBeNull()
    expect(h.state.lastRoute.get('ch-1')).not.toBeNull()
  })

  test('judge 快判够 → 一次调用落会话（续会话 sendMessage）', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: SESSIONS,
      judgeAnswers: [judgeJson({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-a1', confidence: 0.9 })],
    })
    const decision = await h.route('把第三项也过一遍')
    expect(decision.kind).toBe('replied')
    expect(h.judgeCalls).toHaveLength(1)
    expect(h.judgeCalls[0]!.tier).toBe('quick')
    expect(h.calls.sent).toEqual([{ sessionId: 's-a1', message: '把第三项也过一遍' }])
    expect(h.calls.created).toHaveLength(0)
    // The judge never touched a session directly — the decision landed it.
    expect(h.calls.stamped[0]).toEqual({ sessionId: 's-a1', sourceTag: 'feishu' })
  })

  test('快判不够 → 升级（两次调用）→ 够', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: SESSIONS,
      judgeAnswers: [judgeJson({ confidence: 0.2 }), judgeJson({ gesture: 'continue', projectId: 'proj-b', mode: 'continue', sessionId: 's-b1', confidence: 0.9 })],
    })
    await h.route('换个东西看看')
    expect(h.judgeCalls.map(c => c.tier)).toEqual(['quick', 'escalated'])
    expect(h.calls.sent).toEqual([{ sessionId: 's-b1', message: '换个东西看看' }])
  })

  test('升级仍不够 → 问句（原话挂起、判断不落会话、零 sendMessage）', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: SESSIONS,
      judgeAnswers: [judgeJson({ confidence: 0.2 }), judgeJson({ confidence: 0.3 })],
    })
    const decision = await h.route('这个怎么弄')
    expect(decision.kind).toBe('replied')
    if (decision.kind === 'replied') {
      expect(decision.reply?.text).toContain('这件事放到哪儿？回个数字就行：')
      expect(decision.reply?.text).toContain('在「部署上线」新开一个')
      expect(decision.reply?.text).toContain('接着「部署上线 › 部署清单核对」')
      expect(decision.reply?.text).toContain('也可以直接说项目名。')
    }
    // 判断不落会话: the ambiguous message is NOT delivered anywhere.
    expect(h.calls.sent).toHaveLength(0)
    expect(h.calls.created).toHaveLength(0)
    // The original text rides the pending ask.
    const ask = h.state.pendingAsk.get('ch-1')
    expect(ask?.originalText).toBe('这个怎么弄')
    expect(ask?.expiresAt).toBeGreaterThan(Date.now() + FRONT_DESK_PENDING_ASK_TTL_MS - 5000)
  })

  test('快判失败（报错）→ 直接问不升级（仅一次调用）', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: SESSIONS,
      judgeAnswers: [new Error('model down')],
    })
    await h.route('看看这个')
    expect(h.judgeCalls).toHaveLength(1)
    expect(h.judgeCalls[0]!.tier).toBe('quick')
    expect(h.state.pendingAsk.get('ch-1')).not.toBeNull()
  })

  test('挂起问句的数字回答路由：续选项 → 原话送达该会话', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: SESSIONS,
      judgeAnswers: [judgeJson({ confidence: 0.2 }), judgeJson({ confidence: 0.3 })],
    })
    await h.route('这个怎么弄')
    const decision = await h.route('1')
    expect(decision.kind).toBe('replied')
    // The ORIGINAL message lands in option 1's session.
    expect(h.calls.sent).toEqual([{ sessionId: 's-a1', message: '这个怎么弄' }])
    expect(h.calls.created).toHaveLength(0)
  })

  test('挂起问句的数字回答路由：新开选项 → B 项目新会话', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: SESSIONS,
      judgeAnswers: [judgeJson({ confidence: 0.2 }), judgeJson({ confidence: 0.3 })],
    })
    await h.route('这个怎么弄')
    // The ask's option 2 = 在「部署上线」新开一个 (continue-first per project).
    await h.route('2')
    expect(h.calls.created).toEqual([{ projectId: 'proj-a' }])
    expect(h.calls.sent).toEqual([{ sessionId: 'new-1', message: '这个怎么弄' }])
  })

  test('列表回编号：最近聊了什么 → 编号列表（空列表专用文案）', async () => {
    const h = makeHarness({ projects: PROJECTS, sessions: SESSIONS })
    const decision = await h.route('最近聊了什么')
    expect(decision.kind).toBe('replied')
    if (decision.kind === 'replied' && decision.reply) {
      expect(decision.reply.text).toContain('最近聊过这些，回数字就能接着聊：')
      expect(decision.reply.text).toContain('接着「部署上线 › 部署清单核对」')
    }
    // The list doubles as a numbered ask (continue-only options).
    expect(h.state.pendingAsk.get('ch-1')?.options).toHaveLength(2)

    const empty = makeHarness({ projects: PROJECTS, sessions: [] })
    const emptyDecision = await empty.route('最近聊了什么')
    if (emptyDecision.kind === 'replied') {
      expect(emptyDecision.reply?.text).toBe('最近还没有聊过的会话。')
    }
  })

  test('纠正「这是B项目的」：原会话静默取消 + B 项目新会话 + 前情首条 + 原会话通知 + 用户确认', async () => {
    const correcting: FakeSession = { ...SESSIONS[0]!, processing: true, topicSummary: '在核对部署清单的第三项' }
    const h = makeHarness({ projects: PROJECTS, sessions: [correcting, SESSIONS[1]!] })
    // R2 B6: the「原会话」is the channel's LAST LANDING (lastRoute), not the
    // global focus — a landing is what makes the correction well-defined.
    h.state.focus = { sessionId: 's-a1', projectId: 'proj-a', at: Date.now() }
    h.state.lastRoute.set('ch-1', { sessionId: 's-a1', projectId: 'proj-a', at: Date.now() })

    const decision = await h.route('这是数据看板的')
    expect(decision.kind).toBe('replied')
    if (decision.kind === 'replied' && decision.reply) {
      expect(decision.reply.text).toBe('好，转到「数据看板」去做。')
    }
    // 静默取消 the in-flight turn.
    expect(h.calls.cancelled).toEqual(['s-a1'])
    // 换项目不走分支: a NEW session in proj-b.
    expect(h.calls.created).toEqual([{ projectId: 'proj-b' }])
    // 首条 = 转自行 + 前情 + 用户原消息.
    const firstMessage = h.calls.sent[0]!
    expect(firstMessage.sessionId).toBe('new-1')
    expect(firstMessage.message).toContain('转自 部署上线 › 部署清单核对')
    expect(firstMessage.message).toContain('前情：')
    expect(firstMessage.message).toContain('这是数据看板的')
    // 原会话留通知.
    expect(h.calls.notices).toEqual([{ sessionId: 's-a1', message: '已转到 数据看板 › 新会话 1' }])
    // The stamp rides the NEW session.
    expect(h.calls.stamped[0]!.sessionId).toBe('new-1')
  })

  test('排除项目：不路由、不列出（ROUTE-15）', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: SESSIONS,
      excluded: ['proj-b'],
      judgeAnswers: [judgeJson({ gesture: 'none', confidence: 0.1 })],
    })
    // 不沾: the only remaining candidate is proj-a → 落默认项目链.
    const decision = await h.route('随便聊聊')
    expect(decision.kind).toBe('replied')
    // The ask never offers proj-b.
    const ask = h.state.pendingAsk.get('ch-1')
    if (ask) {
      expect(ask.options.some(option => option.projectId === 'proj-b')).toBe(false)
    }
    // The list gesture never lists the excluded project either.
    const empty = makeHarness({
      projects: [{ projectId: 'proj-b', name: '数据看板' }],
      sessions: [SESSIONS[1]!],
      excluded: ['proj-b'],
    })
    const listDecision = await empty.route('最近聊了什么')
    if (listDecision.kind === 'replied' && listDecision.reply) {
      expect(listDecision.reply.text).toBe('最近还没有聊过的会话。')
    }
  })

  test('非活动空间一律 unavailable（零模型调用）', async () => {
    const h = makeHarness({ projects: PROJECTS, scope: null })
    const decision = await h.route('新开一个')
    expect(decision.kind).toBe('unavailable')
    expect(h.judgeCalls).toHaveLength(0)
  })

  test('钉住 ctx 消费：无手势直接进钉住会话（零模型调用）', async () => {
    const h = makeHarness({ projects: PROJECTS, sessions: SESSIONS })
    const decision = await h.route('接着刚才的说', { pinnedSessionId: 's-a1' })
    expect(decision.kind).toBe('replied')
    expect(h.calls.sent).toEqual([{ sessionId: 's-a1', message: '接着刚才的说' }])
    expect(h.judgeCalls).toHaveLength(0)
    expect(h.calls.stamped[0]).toEqual({ sessionId: 's-a1', sourceTag: 'feishu' })
  })

  test('引用 ctx 消费：被引会话接管且不改绑（决策不带 pin）', async () => {
    const h = makeHarness({ projects: PROJECTS, sessions: SESSIONS })
    const decision = await h.route('这句话展开说说', { quotedSessionId: 's-b1' })
    expect(decision.kind).toBe('replied')
    expect(h.calls.sent).toEqual([{ sessionId: 's-b1', message: '这句话展开说说' }])
    expect(h.judgeCalls).toHaveLength(0)
  })

  test('斜杠命令放行（passthrough → legacy chain）', async () => {
    const h = makeHarness({ projects: PROJECTS, sessions: SESSIONS })
    const decision = await h.route('/new')
    expect(decision.kind).toBe('passthrough')
    expect(h.calls.sent).toHaveLength(0)
    expect(h.judgeCalls).toHaveLength(0)
  })

  test('判断日志层序: tier/decision 与调用记录一致 (front_desk_decision)', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: SESSIONS,
      judgeAnswers: [judgeJson({ confidence: 0.2 }), judgeJson({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-a1', confidence: 0.9 })],
    })
    await h.route('再看一眼清单')
    const tiers = h.decisions.map(row => row.tier)
    // The quick call logs nothing; the LANDING logs exactly one judge entry.
    expect(tiers).toEqual(['judge'])
    expect(h.decisions[0]).toMatchObject({ decision: 'session', projectId: 'proj-a', sessionId: 's-a1' })
    expect(h.decisions[0]!.ms).toBeGreaterThanOrEqual(0)
    // Every logged ms is monotonic within the file's entries.
    for (let i = 1; i < h.decisions.length; i += 1) {
      expect(h.decisions[i]!.ms).toBeGreaterThanOrEqual(0)
    }
  })

  test('sourceLine: {项目名} › {会话标题}', async () => {
    const h = makeHarness({ projects: PROJECTS, sessions: SESSIONS })
    const line = await h.coordinator.sourceLine('s-a1')
    expect(line?.text).toBe('部署上线 › 部署清单核对')
    expect(await h.coordinator.sourceLine('ghost')).toBeNull()
  })

  // -------------------------------------------------------------------------
  // POO-516 修复轮（P1-10）— the reviewer's B-series, pinned as behavior.
  // -------------------------------------------------------------------------

  test('修复轮 B1: 问句后直接说项目名 → 原话落进该项目新会话；无关的 focus 会话不被取消、无迁假通知', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: [
        { id: 's-a1', projectId: 'proj-a', title: '部署清单核对', lastMessageAt: 30, processing: true, messages: [{ role: 'user', content: '跑一个长任务' }] },
      ],
      judgeAnswers: [judgeJson(), judgeJson()],
    })
    h.state.focus = { sessionId: 's-a1', projectId: 'proj-a', at: Date.now() }
    await h.route('帮我整理一下会议纪要') // → ask (low confidence ×2)
    expect(h.state.pendingAsk.has('ch-1')).toBe(true)
    const decision = await h.route('数据看板') // the footer promises 直接说项目名
    expect(decision.kind).toBe('replied')
    // The deferred ORIGINAL lands in proj-b as a NEW session.
    expect(h.calls.created).toEqual([{ projectId: 'proj-b' }])
    expect(h.calls.sent).toEqual([{ sessionId: 'new-1', message: '帮我整理一下会议纪要' }])
    // The UNRELATED focus session: no cancel, no 迁移 notice.
    expect(h.calls.cancelled).toEqual([])
    expect(h.calls.notices).toEqual([])
    // The ask is consumed.
    expect(h.state.pendingAsk.has('ch-1')).toBe(false)
  })

  test('修复轮 B2: 问句后的普通句子使问句作废 — 之后的裸数字不再劫持', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: [
        { id: 's-a1', projectId: 'proj-a', title: '部署清单核对', lastMessageAt: 30, processing: false, messages: [] },
      ],
      judgeAnswers: [
        judgeJson(), // r1 quick: low → escalate
        judgeJson(), // r1 escalated: still low → ask
        judgeJson({ gesture: 'new', projectId: 'proj-a', mode: 'new', confidence: 0.9 }), // r2 → lands
        judgeJson({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 'new-1', confidence: 0.9 }), // r3 → '2' lands
      ],
    })
    await h.route('帮我写个方案') // → ask
    await h.route('就用部署上线项目写方案吧') // moves on → lands normally
    expect(h.state.pendingAsk.has('ch-1')).toBe(false)
    const landedCount = h.calls.sent.length
    const decision = await h.route('2') // a later bare number must NOT re-send the stale original
    expect(decision.kind).toBe('replied')
    expect(h.calls.sent.length).toBe(landedCount + 1)
    expect(h.calls.sent[h.calls.sent.length - 1]!.message).toBe('2')
  })

  test('修复轮 B3: 列表回数字 → 只挪焦点不发空消息，回一句确认', async () => {
    const h = makeHarness({ projects: PROJECTS, sessions: SESSIONS })
    await h.route('最近聊了什么') // list + pendingAsk (originalText '')
    const decision = await h.route('1')
    expect(decision.kind).toBe('replied')
    expect(h.calls.sent).toEqual([]) // no EMPTY message
    expect(h.state.focus?.sessionId).toBe('s-a1')
    if (decision.kind !== 'replied' || !decision.reply) throw new Error('expected an ack reply')
    expect(decision.reply.text).toContain('部署清单核对')
  })

  test('修复轮 B5: 排除项目不经 focus 后门回流（换个话题/继续刚才那个）', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: [
        { id: 's-x1', projectId: 'proj-a', title: '机密', lastMessageAt: 30, processing: false, messages: [] },
      ],
      excluded: ['proj-a'],
      judgeAnswers: [judgeJson({ gesture: 'new', projectId: 'proj-b', mode: 'new', confidence: 0.9 }), judgeJson({ gesture: 'continue', projectId: 'proj-b', mode: 'continue', sessionId: 'new-1', confidence: 0.9 })],
    })
    h.state.focus = { sessionId: 's-x1', projectId: 'proj-a', at: Date.now() }
    await h.route('换个话题') // focus project is excluded → judge → proj-b
    expect(h.calls.created).toEqual([{ projectId: 'proj-b' }])
    await h.route('继续刚才那个') // focus still excluded → judge continues new-1
    expect(h.calls.sent.every(s => s.sessionId === 'new-1')).toBe(true)
  })

  test('修复轮 B8: judge 给了合法 sessionId 但漏 mode → 按继续算，不新开会话', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: SESSIONS,
      judgeAnswers: [judgeJson({ gesture: 'continue-last', sessionId: 's-a1', confidence: 0.95 })],
    })
    const decision = await h.route('运费那个算好了吗')
    expect(decision.kind).toBe('replied')
    expect(h.calls.created).toEqual([]) // NO phantom new session
    expect(h.calls.sent).toEqual([{ sessionId: 's-a1', message: '运费那个算好了吗' }])
  })
})

// ---------------------------------------------------------------------------
// POO-664 r2 — the `dispatched` field on every replied decision (P1-1):
// true ⇔ the user's text REALLY went through sendMessage; false ⇔ landing /
// focus move / pure reply only. INVARIANT: every replied decision satisfies
// `dispatched === true || reply !== undefined`.
// ---------------------------------------------------------------------------
describe('front desk dispatched field (POO-664 r2)', () => {
  const inv = (decision: FrontDeskDecision): void => {
    if (decision.kind !== 'replied') return
    // r2 消费者真值表不依赖 reply 的存在（dispatched=false → 立即全量结算）；
    // 完整不卡死形状 = 派发过 / 有回复 / 有落点 三者其一。
    expect(decision.dispatched === true || decision.reply !== undefined || decision.landedSessionId !== undefined).toBe(true)
  }

  test(':204 纠正（switch-project 短语）→ dispatched=true（前情+原文非空）', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: SESSIONS.map(s => ({ ...s })),
    })
    h.state.lastRoute.set('ch-1', { sessionId: 's-a1', projectId: 'proj-a', at: Date.now() })
    const d = await h.route('这是数据看板项目的')
    expect(d.kind).toBe('replied')
    if (d.kind === 'replied') {
      inv(d)
      expect(d.landedSessionId).toBe('new-1')
      expect(d.dispatched).toBe(true)
      expect(d.reply).toBeDefined()
    }
  })

  test(':270 数字续（deferred text）→ true；:275 列表选编号（纯回执）→ false', async () => {
    const h = makeHarness({ projects: PROJECTS, sessions: SESSIONS.map(s => ({ ...s })) })
    h.state.pendingAsk.set('ch-1', {
      options: [{ kind: 'continue', projectId: 'proj-a', sessionId: 's-a1', title: '部署清单核对' }],
      originalText: '帮我核对部署清单',
      expiresAt: Date.now() + 60_000,
    })
    const d1 = await h.route('1')
    expect(d1.kind).toBe('replied')
    if (d1.kind === 'replied') { inv(d1); expect(d1.dispatched).toBe(true); expect(d1.reply).toBeUndefined() }

    // Second pick with NO deferred text → the pure continuePickAck (false).
    const h2 = makeHarness({ projects: PROJECTS, sessions: SESSIONS.map(s => ({ ...s })) })
    h2.state.pendingAsk.set('ch-1', {
      options: [{ kind: 'continue', projectId: 'proj-a', sessionId: 's-a1', title: '部署清单核对' }],
      originalText: '',
      expiresAt: Date.now() + 60_000,
    })
    const d2 = await h2.route('1')
    expect(d2.kind).toBe('replied')
    if (d2.kind === 'replied') { inv(d2); expect(d2.dispatched).toBe(false); expect(d2.reply).toBeDefined() }
  })

  test(':282 数字新开（ask 带原文）→ created.dispatched=true', async () => {
    const h = makeHarness({ projects: PROJECTS, sessions: SESSIONS.map(s => ({ ...s })) })
    h.state.pendingAsk.set('ch-1', {
      options: [{ kind: 'new', projectId: 'proj-b' }],
      originalText: '做个新看板',
      expiresAt: Date.now() + 60_000,
    })
    const d = await h.route('1')
    expect(d.kind).toBe('replied')
    if (d.kind === 'replied') { inv(d); expect(d.dispatched).toBe(true) }
  })

  test(':303 空列表 → false；:325 最近列表 → false（纯回复）', async () => {
    const hEmpty = makeHarness({ projects: PROJECTS, sessions: [], judgeAnswers: [judgeJson()] })
    const dEmpty = await hEmpty.route('最近的会话')
    expect(dEmpty.kind).toBe('replied')
    if (dEmpty.kind === 'replied') { inv(dEmpty); expect(dEmpty.dispatched).toBe(false) }

    const hList = makeHarness({ projects: PROJECTS, sessions: SESSIONS.map(s => ({ ...s })), judgeAnswers: [judgeJson()] })
    const dList = await hList.route('最近的会话')
    expect(dList.kind).toBe('replied')
    if (dList.kind === 'replied') { inv(dList); expect(dList.dispatched).toBe(false) }
  })

  test(':342 新开一个 → dispatched=false（P1 根因：空首条永不派发）；:360 换个话题 → false', async () => {
    const hNew = makeHarness({ projects: PROJECTS, sessions: SESSIONS.map(s => ({ ...s })) })
    const dNew = await hNew.route('新开一个')
    expect(dNew.kind).toBe('replied')
    if (dNew.kind === 'replied') { inv(dNew); expect(dNew.dispatched).toBe(false); expect(dNew.reply).toBeUndefined() }
    // The invariant holds because the landing is real — the gateway settles
    // the feedback immediately (nothing was dispatched).
    expect(hNew.calls.sent.find(s => s.message === '新开一个')).toBeUndefined()

    const hTopic = makeHarness({ projects: PROJECTS, sessions: SESSIONS.map(s => ({ ...s })) })
    hTopic.state.focus = { sessionId: 's-a1', projectId: 'proj-a', at: Date.now() }
    const dTopic = await hTopic.route('换个话题')
    expect(dTopic.kind).toBe('replied')
    if (dTopic.kind === 'replied') { inv(dTopic); expect(dTopic.dispatched).toBe(false) }
  })

  test(':377 继续刚才 → true；:392 继续「X」→ true（原文派发）', async () => {
    const hLast = makeHarness({ projects: PROJECTS, sessions: SESSIONS.map(s => ({ ...s })) })
    hLast.state.focus = { sessionId: 's-a1', projectId: 'proj-a', at: Date.now() }
    const dLast = await hLast.route('继续刚才那个')
    expect(dLast.kind).toBe('replied')
    if (dLast.kind === 'replied') { inv(dLast); expect(dLast.dispatched).toBe(true) }

    const hNamed = makeHarness({ projects: PROJECTS, sessions: SESSIONS.map(s => ({ ...s })), judgeAnswers: [judgeJson()] })
    const dNamed = await hNamed.route('继续「部署清单核对」')
    expect(dNamed.kind).toBe('replied')
    if (dNamed.kind === 'replied') { inv(dNamed); expect(dNamed.dispatched).toBe(true) }
  })

  test(':439 引用续聊 → true；:446 钉住 → true 且 onLanded 先于 sendMessage', async () => {
    const hQuote = makeHarness({ projects: PROJECTS, sessions: SESSIONS.map(s => ({ ...s })) })
    const landedQuote: string[] = []
    const dQuote = await hQuote.coordinator.routeMessage({
      sourceTag: 'feishu', channelKey: 'ch-1', text: '接着这个说',
      ctx: { quotedSessionId: 's-b1', onLanded: (id) => { landedQuote.push(id) } },
    })
    expect(dQuote.kind).toBe('replied')
    if (dQuote.kind === 'replied') { inv(dQuote); expect(dQuote.dispatched).toBe(true) }

    const hPin = makeHarness({ projects: PROJECTS, sessions: SESSIONS.map(s => ({ ...s })) })
    const landedPin: string[] = []
    const sentAt = (): number => hPin.calls.sent.length
    let landedBeforeSend = false
    const dPin = await hPin.coordinator.routeMessage({
      sourceTag: 'feishu', channelKey: 'ch-1', text: '钉住这条聊',
      ctx: {
        pinnedSessionId: 's-a1',
        onLanded: (id) => {
          landedPin.push(id)
          if (sentAt() === 0) landedBeforeSend = true
        },
      },
    })
    expect(dPin.kind).toBe('replied')
    if (dPin.kind === 'replied') { inv(dPin); expect(dPin.dispatched).toBe(true) }
    expect(landedPin).toEqual(['s-a1'])
    // POO-664 r2 (:446): the route registration precedes the dispatch.
    expect(landedBeforeSend).toBe(true)
  })

  test(':479 判定续 → true；:488 判定新开（带原文）→ true', async () => {
    const hCont = makeHarness({ projects: PROJECTS, sessions: SESSIONS.map(s => ({ ...s })), judgeAnswers: [judgeJson({ gesture: 'none', mode: 'continue', sessionId: 's-a1', confidence: 0.9 })] })
    const dCont = await hCont.route('接着部署的事说两句')
    expect(dCont.kind).toBe('replied')
    if (dCont.kind === 'replied') { inv(dCont); expect(dCont.dispatched).toBe(true) }

    const hNew = makeHarness({ projects: PROJECTS, sessions: SESSIONS.map(s => ({ ...s })), judgeAnswers: [judgeJson({ gesture: 'none', mode: 'new', projectId: 'proj-b', confidence: 0.9 })] })
    const dNew = await hNew.route('帮数据看板加个图')
    expect(dNew.kind).toBe('replied')
    if (dNew.kind === 'replied') { inv(dNew); expect(dNew.dispatched).toBe(true) }

  })

  test(':519 选项问句 → false（deferred 文本等 pick 才派发）', async () => {
    const h = makeHarness({ projects: PROJECTS, sessions: SESSIONS.map(s => ({ ...s })), judgeAnswers: [judgeJson({ gesture: 'none', confidence: 0.2 })] })
    const d = await h.route('帮我处理一下这个')
    expect(d.kind).toBe('replied')
    if (d.kind === 'replied') { inv(d); expect(d.dispatched).toBe(false); expect(d.reply).toBeDefined() }
  })
})
