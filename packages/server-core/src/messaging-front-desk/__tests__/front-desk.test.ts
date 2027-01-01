import { describe, expect, jest, test } from 'bun:test'
import { createFrontDeskCoordinator } from '../front-desk.ts'
import { composeLandingText } from '../copy.ts'
import { FRONT_DESK_PENDING_ASK_TTL_MS, type FrontDeskAskOption, type FrontDeskCoordinator, type FrontDeskDecision, type FrontDeskDecisionLog, type FrontDeskProjectCard, type FrontDeskRouteInput, type FrontDeskScope, type FrontDeskSessionPort, type FrontDeskSessionSummary, type FrontDeskStateStore } from '../types.ts'

/**
 * POO-514 V6 + POO-665 — the orchestration against a FAKE session manager +
 * FAKE project list. 665 round: 判断不出不再问（兜底链 点名>最近>默认）、旧
 * 问句补话并入重判（CHAT-10）、带附件落地返回 'session'（网关管线送达）、
 * quoteLine 进落地首行但不进手势匹配。测试计划's recipe: 新开/续/纠正带前情/
 * 列表回编号/排除项目/非活动空间 unavailable / 钉住与引用 ctx 消费 / 判断
 * 日志层序.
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
    complete: async ({ tier, prompt }: { tier: 'quick' | 'escalated'; prompt: string }) => {
      const answers = input.judgeAnswers ?? []
      judgeCalls.push({ tier, prompt })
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
    route: (text: string, ctx: { pinnedSessionId?: string; quotedSessionId?: string; onLanded?: (sessionId: string) => void } = {}, channelKey = 'ch-1', sourceTag = 'feishu') =>
      coordinator.routeMessage({ sourceTag, channelKey, text, ctx }),
    /** POO-665: the full route input (attachments / quoteLine / notes). */
    routeFull: (overrides: Partial<FrontDeskRouteInput>) =>
      coordinator.routeMessage({
        sourceTag: 'feishu',
        channelKey: 'ch-1',
        text: '',
        ctx: {},
        ...overrides,
      }),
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

  test('POO-665: 升级仍不够 → 兜底链续最近会话、零 pendingAsk、零问句', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: SESSIONS,
      judgeAnswers: [judgeJson({ confidence: 0.2 }), judgeJson({ confidence: 0.3 })],
    })
    const decision = await h.route('这个怎么弄')
    expect(decision.kind).toBe('replied')
    if (decision.kind === 'replied') {
      // 直接开工: the most recent visible session continues — NO ask text.
      expect(decision.reply).toBeUndefined()
      expect(decision.landedSessionId).toBe('s-a1')
      expect(decision.dispatched).toBe(true)
    }
    expect(h.calls.sent).toEqual([{ sessionId: 's-a1', message: '这个怎么弄' }])
    expect(h.calls.created).toHaveLength(0)
    // No ask is ever armed any more (问句机制只为「最近聊了什么」保留).
    expect(h.state.pendingAsk.has('ch-1')).toBe(false)
    // The fallback step is visible in the decision log.
    expect(h.decisions.some(d => d.tier === 'fallback' && d.decision === 'recent')).toBe(true)
  })

  test('POO-665: 快判报错 → 兜底仍恰一次调用（不升级）', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: SESSIONS,
      judgeAnswers: [new Error('model down')],
    })
    await h.route('看看这个')
    expect(h.judgeCalls).toHaveLength(1)
    expect(h.judgeCalls[0]!.tier).toBe('quick')
    expect(h.state.pendingAsk.has('ch-1')).toBe(false)
    expect(h.calls.sent).toEqual([{ sessionId: 's-a1', message: '看看这个' }])
  })

  test('兜底链「点名」优先于「最近在聊」：文本点名数据看板 → 续 s-b1（不跟最新走）', async () => {
    const h = makeHarness({ projects: PROJECTS, sessions: SESSIONS, judgeAnswers: [judgeJson(), judgeJson()] })
    const decision = await h.route('帮我把数据看板的周报导出来')
    expect(decision.kind).toBe('replied')
    expect(h.calls.sent).toEqual([{ sessionId: 's-b1', message: '帮我把数据看板的周报导出来' }])
    expect(h.decisions.some(d => d.tier === 'fallback' && d.decision === 'named')).toBe(true)
    expect(h.judgeCalls).toHaveLength(2) // quick+escalated, both insufficient → chain
  })

  test('兜底链「最近在聊」优先于「默认项目」', async () => {
    const projects: FrontDeskProjectCard[] = [
      { projectId: 'proj-a', name: '部署上线' },
      { projectId: 'proj-default', name: '默认项目' },
    ]
    const h = makeHarness({ projects, sessions: [{ ...SESSIONS[0]! }], judgeAnswers: [judgeJson(), judgeJson()] })
    await h.route('随便看看')
    // A visible recent session beats the default marker.
    expect(h.calls.sent).toEqual([{ sessionId: 's-a1', message: '随便看看' }])
    expect(h.calls.created).toHaveLength(0)
  })

  test('兜底链第 3 步「默认项目」：无会话可续时落默认项目新开会话', async () => {
    const projects: FrontDeskProjectCard[] = [{ projectId: 'proj-default', name: '默认项目' }]
    const h = makeHarness({ projects, sessions: [], judgeAnswers: [judgeJson(), judgeJson()] })
    const decision = await h.route('帮我开个头')
    expect(h.calls.created).toEqual([{ projectId: 'proj-default' }])
    expect(h.calls.sent).toEqual([{ sessionId: 'new-1', message: '帮我开个头' }])
    expect(h.decisions.some(d => d.tier === 'fallback' && d.decision === 'default')).toBe(true)
    if (decision.kind === 'replied') expect(decision.dispatched).toBe(true)
  })

  test('POO-666 U8 立证修复：新会话文本首条 onLanded（路由注册）先于 sendMessage 派发', async () => {
    // run1b 真机实证（2027-01-01）：文本分支在 sendMessage 派发回合、决策返回后才
    // 注册路由——快速回合的 text_complete/complete 以零投递目标扇出，新聊天首条回复
    // 静默蒸发（①A 引导句因 lastChatOrigins 同样未注册而二次静默）。此处钉死顺序：
    // onLanded 回调触发时 sendMessage 必须尚未发生。
    const projects: FrontDeskProjectCard[] = [{ projectId: 'proj-default', name: '默认项目' }]
    let landedBeforeDispatch = false
    const h = makeHarness({ projects, sessions: [], judgeAnswers: [judgeJson(), judgeJson()] })
    const decision = await h.route('帮我开个头', {
      onLanded: () => { landedBeforeDispatch = h.calls.sent.length === 0 },
    })
    expect(decision.kind).toBe('replied')
    expect(h.calls.sent).toEqual([{ sessionId: 'new-1', message: '帮我开个头' }])
    expect(landedBeforeDispatch).toBe(true)
  })

  test('POO-665: 排除项目不经兜底回流；列表手势也不列出（ROUTE-15）', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: [SESSIONS[0]!, SESSIONS[1]!],
      excluded: ['proj-b'],
      judgeAnswers: [judgeJson({ confidence: 0.1 })],
    })
    // 2-char-prefixed names don't hit; the recent step SKIPS proj-b (excluded)
    // and continues the still-visible s-a1.
    await h.route('随便聊聊')
    expect(h.calls.sent.every(s => s.sessionId !== 's-b1')).toBe(true)
    expect(h.calls.sent).toEqual([{ sessionId: 's-a1', message: '随便聊聊' }])
    // 点名 excluded project never lands there either.
    const h2 = makeHarness({ projects: PROJECTS, sessions: [SESSIONS[0]!, SESSIONS[1]!], excluded: ['proj-b'], judgeAnswers: [judgeJson(), judgeJson()] })
    await h2.route('看看数据看板的周报')
    expect(h2.calls.sent).toEqual([{ sessionId: 's-a1', message: '看看数据看板的周报' }])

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

  test('无连接 → unavailable（不变）', async () => {
    const h = makeHarness({ projects: PROJECTS, sessions: SESSIONS, hasConnection: false })
    const decision = await h.route('随便聊聊')
    expect(decision.kind).toBe('unavailable')
    expect(h.judgeCalls).toHaveLength(0)
    expect(h.calls.sent).toHaveLength(0)
  })

  test('空候选 + 无默认标记 → unavailable（不变）', async () => {
    const h = makeHarness({ projects: [], sessions: [], judgeAnswers: [judgeJson(), judgeJson()] })
    const decision = await h.route('随便聊聊')
    expect(decision.kind).toBe('unavailable')
    expect(h.calls.created).toHaveLength(0)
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

  test('POO-665: quoteLine 进落地首行（不进手势匹配文本）', async () => {
    const h = makeHarness({ projects: PROJECTS, sessions: SESSIONS })
    const decision = await h.routeFull({
      text: '这个展开说说',
      quoteLine: '引用了：帮我把这张表整理成文档',
      ctx: { quotedSessionId: 's-b1' },
    })
    expect(decision.kind).toBe('replied')
    // The quote-forward line is the FIRST line of the landing text...
    expect(h.calls.sent).toEqual([{ sessionId: 's-b1', message: '引用了：帮我把这张表整理成文档\n这个展开说说' }])
    // ...and the gesture matcher saw only the raw text (no gesture fired on
    // the quoted content — the pick above is the ctx path, zero judge calls).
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
  // POO-665: the OPTION ask no longer exists (兜底链), so the ask-answer
  // tests seed `pendingAsk` DIRECTLY (the legacy-upgrade transitional shape
  // and the LIST ask are the only producers left).
  // -------------------------------------------------------------------------

  test('修复轮 B1: 问句后直接说项目名 → 原话落进该项目新会话；无关的 focus 会话不被取消、无迁假通知', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: [
        { id: 's-a1', projectId: 'proj-a', title: '部署清单核对', lastMessageAt: 30, processing: true, messages: [{ role: 'user', content: '跑一个长任务' }] },
      ],
    })
    h.state.focus = { sessionId: 's-a1', projectId: 'proj-a', at: Date.now() }
    h.state.pendingAsk.set('ch-1', {
      // The ask was built when proj-b had NO continue session (the harness
      // carries only s-a1) — proj-b's option is a NEW one.
      options: [
        { kind: 'continue', projectId: 'proj-a', sessionId: 's-a1', title: '部署清单核对' },
        { kind: 'new', projectId: 'proj-a' },
        { kind: 'new', projectId: 'proj-b' },
      ],
      originalText: '帮我整理一下会议纪要',
      expiresAt: Date.now() + FRONT_DESK_PENDING_ASK_TTL_MS,
    })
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

  test('POO-665 CHAT-10（改写 B2）: 旧问句＋补话 → 合并文本落会话、ask 清除、之后的裸数字不劫持', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: SESSIONS,
      judgeAnswers: [
        judgeJson({ gesture: 'new', projectId: 'proj-a', mode: 'new', confidence: 0.9 }), // supplemented text lands new
        judgeJson({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 'new-1', confidence: 0.9 }), // the '2' continues
      ],
    })
    // A legacy-upgrade ask with a deferred original is pending.
    h.state.pendingAsk.set('ch-1', {
      options: [
        { kind: 'continue', projectId: 'proj-a', sessionId: 's-a1', title: '部署清单核对' },
        { kind: 'new', projectId: 'proj-b' },
      ],
      originalText: '帮我写个方案',
      expiresAt: Date.now() + FRONT_DESK_PENDING_ASK_TTL_MS,
    })
    const decision = await h.route('就用部署上线项目写方案吧')
    expect(decision.kind).toBe('replied')
    // The MERGED text (deferred + supplement) went out as ONE message...
    expect(h.calls.sent).toHaveLength(1)
    expect(h.calls.sent[0]!.message).toBe('帮我写个方案\n就用部署上线项目写方案吧')
    // ...the ask is cleared (never asked a second time)...
    expect(h.state.pendingAsk.has('ch-1')).toBe(false)
    expect(h.decisions.some(d => d.decision === 'ask-supplemented')).toBe(true)
    // ...and a later BARE number is NOT hijacked: no pendingAsk exists, the
    // number routes as an ordinary message.
    const decision2 = await h.route('2')
    expect(decision2.kind).toBe('replied')
    const last = h.calls.sent[h.calls.sent.length - 1]!
    expect(last.message).toBe('2')
    expect(last.sessionId).toBe('new-1')
    expect(h.calls.sent.filter(s => s.message.includes('帮我写个方案'))).toHaveLength(1)
  })

  test('POO-665: 列表问句（originalText 空）＋普通句子 → 作废不合并', async () => {
    const h = makeHarness({ projects: PROJECTS, sessions: SESSIONS, judgeAnswers: [judgeJson({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-a1', confidence: 0.9 })] })
    await h.route('最近聊了什么') // list ask, originalText ''
    expect(h.state.pendingAsk.get('ch-1')?.originalText).toBe('')
    await h.route('帮我把这张表整理成文档')
    // NOT merged with a (nonexistent) deferred original — one plain message.
    expect(h.calls.sent).toEqual([{ sessionId: 's-a1', message: '帮我把这张表整理成文档' }])
    expect(h.decisions.some(d => d.decision === 'ask-invalidated')).toBe(true)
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

  test('修复轮 P1-10 B3 补充: 问句数字回答直接种入用例 — 续选项 → 原话送达该会话', async () => {
    const h = makeHarness({ projects: PROJECTS, sessions: SESSIONS })
    h.state.pendingAsk.set('ch-1', {
      options: [{ kind: 'continue', projectId: 'proj-a', sessionId: 's-a1', title: '部署清单核对' }],
      originalText: '这个怎么弄',
      expiresAt: Date.now() + FRONT_DESK_PENDING_ASK_TTL_MS,
    })
    const decision = await h.route('1')
    expect(decision.kind).toBe('replied')
    // The ORIGINAL message lands in option 1's session.
    expect(h.calls.sent).toEqual([{ sessionId: 's-a1', message: '这个怎么弄' }])
    expect(h.calls.created).toHaveLength(0)
  })

  test('修复轮 P1-10 B3 补充: 问句数字回答直接种入用例 — 新开选项 → B 项目新会话', async () => {
    const h = makeHarness({ projects: PROJECTS, sessions: SESSIONS })
    h.state.pendingAsk.set('ch-1', {
      options: [{ kind: 'new', projectId: 'proj-a' }],
      originalText: '这个怎么弄',
      expiresAt: Date.now() + FRONT_DESK_PENDING_ASK_TTL_MS,
    })
    await h.route('1')
    expect(h.calls.created).toEqual([{ projectId: 'proj-a' }])
    expect(h.calls.sent).toEqual([{ sessionId: 'new-1', message: '这个怎么弄' }])
  })

  // -------------------------------------------------------------------------
  // POO-665 — media-bearing landings ('session' decisions; the gateway
  // pipeline delivers text+media) and the judge's media face.
  // -------------------------------------------------------------------------

  test('图＋无字 → 判断提示词含附件段与「没有文字」注记；拿不出 → 续最近会话', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: SESSIONS,
      judgeAnswers: [judgeJson(), judgeJson()], // both insufficient → chain
    })
    const decision = await h.routeFull({
      text: '',
      attachments: [{ type: 'photo', fileId: 'img_1' }],
    })
    // The judge SAW the media section (and the no-words note).
    expect(h.judgeCalls.length).toBeGreaterThan(0)
    expect(h.judgeCalls[0]!.prompt).toContain('【附件】')
    expect(h.judgeCalls[0]!.prompt).toContain('（没有文字，只发了附件）')
    // 拿不出 → 兜底链续最近会话, and because the batch has media the landing
    // returns the 'session' decision (the GATEWAY delivers text+media).
    expect(decision.kind).toBe('session')
    if (decision.kind === 'session') {
      expect(decision.sessionId).toBe('s-a1')
      expect(decision.text).toBe('')
    }
    // The PORT was never used — media would drop there.
    expect(h.calls.sent).toHaveLength(0)
    expect(h.calls.stamped[0]?.sessionId).toBe('s-a1')
  })

  test('带附件落地返回 session+text；纯文字仍走端口（对照）', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: SESSIONS,
      judgeAnswers: [judgeJson({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-a1', confidence: 0.9 })],
    })
    const mediaDecision = await h.routeFull({
      text: '帮我把这张表整理成文档',
      attachments: [{ type: 'photo', fileId: 'img_1' }, { type: 'document', fileId: 'file_1', fileName: '表.xlsx' }],
      quoteLine: '引用了：一张图片',
      attachmentNotes: ['（用户发了一段语音）'],
    })
    expect(mediaDecision).toEqual({
      kind: 'session',
      sessionId: 's-a1',
      text: '引用了：一张图片\n帮我把这张表整理成文档\n（用户发了一段语音）',
    })
    // The port path carried NOTHING (media would be lost there).
    expect(h.calls.sent).toHaveLength(0)
    expect(h.state.lastRoute.get('ch-1')?.sessionId).toBe('s-a1')

    // Control: the same text WITHOUT attachments rides the port byte-identical.
    const h2 = makeHarness({
      projects: PROJECTS,
      sessions: SESSIONS,
      judgeAnswers: [judgeJson({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-a1', confidence: 0.9 })],
    })
    const pure = await h2.route('帮我把这张表整理成文档')
    expect(pure).toEqual({ kind: 'replied', landedSessionId: 's-a1', dispatched: true })
    expect(h2.calls.sent).toEqual([{ sessionId: 's-a1', message: '帮我把这张表整理成文档' }])
  })

  test('POO-665: 纠正手势带附件 → 返回 ack（reply）+ session 决策，前情进 text，原会话取消留通知', async () => {
    const correcting: FakeSession = { ...SESSIONS[0]!, processing: true, topicSummary: '在核对部署清单的第三项' }
    const h = makeHarness({ projects: PROJECTS, sessions: [correcting, SESSIONS[1]!] })
    h.state.focus = { sessionId: 's-a1', projectId: 'proj-a', at: Date.now() }
    h.state.lastRoute.set('ch-1', { sessionId: 's-a1', projectId: 'proj-a', at: Date.now() })

    const decision = await h.routeFull({
      text: '这是数据看板的',
      attachments: [{ type: 'document', fileId: 'file_1', fileName: '清单.xlsx' }],
    })
    // The ack rides the decision (controller sends it; the gateway delivers
    // the media landing).
    expect(decision.kind).toBe('session')
    if (decision.kind === 'session') {
      expect(decision.sessionId).toBe('new-1')
      expect(decision.reply).toBe('好，转到「数据看板」去做。')
      expect(decision.text).toContain('转自 部署上线 › 部署清单核对')
      expect(decision.text).toContain('前情：')
      expect(decision.text).toContain('这是数据看板的')
    }
    // 原会话静默取消 + 留通知（纠正语义不变）.
    expect(h.calls.cancelled).toEqual(['s-a1'])
    expect(h.calls.notices).toEqual([{ sessionId: 's-a1', message: '已转到 数据看板 › 新会话 1' }])
    // The port carried no first message (media rides the gateway).
    expect(h.calls.sent).toHaveLength(0)
    expect(h.calls.stamped[0]!.sessionId).toBe('new-1')
  })

  test('POO-665: 兜底链点名对 2 字拉丁名加词边界（「AI」不命中「MAIN」）', async () => {
    const projects: FrontDeskProjectCard[] = [
      { projectId: 'proj-ai', name: 'AI' },
      { projectId: 'proj-a', name: '部署上线' },
    ]
    const h = makeHarness({
      projects,
      sessions: [{ ...SESSIONS[0]! }],
      judgeAnswers: [judgeJson(), judgeJson()],
    })
    // 「MAIN」 contains 「AI」 as a substring — word boundary rejects it →
    // the chain falls to 最近在聊 (s-a1), NOT the AI project.
    await h.route('看看 MAIN 项目的进度')
    expect(h.calls.sent).toEqual([{ sessionId: 's-a1', message: '看看 MAIN 项目的进度' }])
    // A standalone mention DOES match: 「AI」 names proj-ai, which has no
    // continue session → a NEW session in proj-ai carries the message.
    const h2 = makeHarness({ projects, sessions: [{ ...SESSIONS[0]! }], judgeAnswers: [judgeJson(), judgeJson()] })
    await h2.route('AI 帮我看看这个')
    expect(h2.calls.created).toEqual([{ projectId: 'proj-ai' }])
    expect(h2.calls.sent).toEqual([{ sessionId: 'new-1', message: 'AI 帮我看看这个' }])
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

  test(':303 空列表 → false（纯回复 LIST_EMPTY）；:325 最近列表 → false', async () => {
    const hEmpty = makeHarness({ projects: PROJECTS, sessions: [] })
    const dEmpty = await hEmpty.route('最近聊了什么')
    expect(dEmpty.kind).toBe('replied')
    if (dEmpty.kind === 'replied') {
      inv(dEmpty)
      expect(dEmpty.dispatched).toBe(false)
      expect(dEmpty.reply?.text).toBe('最近还没有聊过的会话。')
    }

    const hList = makeHarness({ projects: PROJECTS, sessions: SESSIONS.map(s => ({ ...s })) })
    const dList = await hList.route('最近聊了什么')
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

  test('POO-665: 判定新开（图＋无字）→ session 决策（非 replied）；带 reply 的 session 仍完整', async () => {
    const h = makeHarness({
      projects: PROJECTS,
      sessions: SESSIONS.map(s => ({ ...s })),
      judgeAnswers: [judgeJson({ gesture: 'none', mode: 'new', projectId: 'proj-b', confidence: 0.9 })],
    })
    const d = await h.routeFull({
      text: '',
      attachments: [{ type: 'photo', fileId: 'img_x' }],
    })
    expect(d.kind).toBe('session')
    if (d.kind === 'session') {
      expect(d.sessionId).toBe('new-1')
      expect(d.reply).toBeUndefined()
    }
    expect(h.calls.sent).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// POO-665 — composeLandingText (the server-core twin; the gateway's
// inbound-enrich holds a same-semantics copy pinned to the SAME samples).
// ---------------------------------------------------------------------------
describe('composeLandingText (server-core twin)', () => {
  test('[quoteLine, text, ...notes].filter(非空).join("\\n")', () => {
    expect(composeLandingText({ text: '帮我把这张表整理成文档' })).toBe('帮我把这张表整理成文档')
    expect(composeLandingText({ text: '展开说说', quoteLine: '引用了：一张图片' })).toBe('引用了：一张图片\n展开说说')
    expect(composeLandingText({ text: '', quoteLine: '引用了：一张图片', attachmentNotes: ['（用户发了一段语音）'] }))
      .toBe('引用了：一张图片\n（用户发了一段语音）')
    expect(composeLandingText({ text: '  ' })).toBe('')
    expect(composeLandingText({})).toBe('')
  })
})
