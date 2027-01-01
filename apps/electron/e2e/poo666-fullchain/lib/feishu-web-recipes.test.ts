/**
 * POO-666 验收条件 2 — feishu-web-recipes：
 * - 每个 page function 可被 new Function 解析；
 * - 对 fixtures/dom-samples/*.html（happy-dom 注册）正确产出快照、点击目标矩形、引用预览；
 * - 选择器缺失时返回 {ok:false, failedAt}；
 * - 记录器时间线解析出「出现→消失」与「从未出现」两种判定。
 * 真机/活页校准一律未做（U8）；本文件钉的是 page function 与样本的共变契约。
 */
import { describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import {
  PAGE_FN_NAMES,
  SELECTOR_VERSION,
  analyzeReactionTimeline,
  botReplyAfter,
  firstLineHasSourceLine,
  inputPlan,
  pageFn,
  parseChatSnapshot,
  parseRecording,
  quoteIsPrefixOf,
  snapshotFindMessage,
  type RecordingFrame,
} from './feishu-web-recipes.ts'
import { T1_NEEDLE, T1_TEXT, T1_EXPECTED_CONTAINS } from './naming.ts'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

const samplesDir = join(fileURLToPath(import.meta.url), '..', '..', 'fixtures', 'dom-samples')
const loadSample = (name: string): void => {
  document.documentElement.innerHTML = readFileSync(join(samplesDir, name), 'utf8')
}

/** 间接 eval：在全局作用域执行 page function 源码串（与 CDP Runtime.evaluate 同语义）。 */
function evalPageFn<T = Record<string, unknown>>(name: string, args?: unknown): T {
  return (0, eval)(pageFn(name, args)) as T
}

describe('page function 可解析性', () => {
  it('每个 page function 的源码串都能被 new Function 编译（含注入参数）', () => {
    for (const name of PAGE_FN_NAMES) {
      expect(() => new Function(pageFn(name, { needle: 'x', botName: 'y', needles: ['x'] }))).not.toThrow()
    }
    expect(PAGE_FN_NAMES.length).toBeGreaterThanOrEqual(12)
  })

  it('源码内嵌选择器版本号（失败结构可溯源）', () => {
    const src = pageFn('chatSnapshot')
    expect(src).toContain(SELECTOR_VERSION)
    // 2027-01-01：U8 活页校准升版（feed 卡 div.feedCard/.feedCardMain＋判定函数
    // 锚定式改造——活页实证发送者标注反转，判定不再信任 sender 标注）。
    expect(SELECTOR_VERSION).toBe('2027-01-01')
  })

  it('未知 page function 名在生成期抛错', () => {
    expect(() => pageFn('no_such_fn')).toThrow('未知 page function')
  })
})

describe('chatSnapshot / 消息判定（chat-window.html）', () => {
  const chat = (): void => loadSample('chat-window.html')

  it('快照：sender/hasImage/quoteText/reactions 归一正确', () => {
    chat()
    const raw = evalPageFn('chatSnapshot')
    const snap = parseChatSnapshot(raw)
    expect(snap).not.toBeNull()
    expect(snap!.messages).toHaveLength(5)
    expect(snap!.messages[0]).toMatchObject({ sender: 'me', hasImage: false })
    expect(snap!.messages[0]!.text).toContain(T1_TEXT)
    expect(snap!.messages[1]).toMatchObject({ sender: 'bot', hasImage: false })
    expect(snap!.messages[1]!.reactions).toEqual(['👍 1'])
    expect(snap!.messages[2]).toMatchObject({ sender: 'me', hasImage: true })
    expect(snap!.messages[2]!.text).toContain('POO666-T2')
    expect(snap!.messages[4]!.quoteText).toContain('悟知的Polo AI')
    expect(snap!.header).toContain('POO666-261231-1430')
  })

  it('needle 锚定：定位 T1 消息与其后含期望值的 bot 回复', () => {
    chat()
    const snap = parseChatSnapshot(evalPageFn('chatSnapshot'))!
    const me = snapshotFindMessage(snap, T1_NEEDLE)
    expect(me?.sender).toBe('me')
    const judged = botReplyAfter(snap, T1_NEEDLE, T1_EXPECTED_CONTAINS)
    expect(judged.found).toBe(true)
    expect(judged.reply!.text).toContain('20')
  })

  it('来源行：回复首行含 ` › `（合成体）与不含（普通句）分流', () => {
    const withSource = '悟知的Polo AI › 会话来源行\n1\n2\n20'
    const without = '直接回复没有来源行'
    expect(firstLineHasSourceLine(withSource)).toBe(true)
    expect(firstLineHasSourceLine(without)).toBe(false)
  })
})

describe('feed 卡与 composer（feed-list.html / chat-window.html）', () => {
  it('findFeedCard：按带标记名命中 feed 卡并给出矩形', () => {
    loadSample('feed-list.html')
    const found = evalPageFn('findFeedCard', { botName: '悟知的Polo AI POO666-261231-1430' })
    expect(found.ok).toBe(true)
    expect((found as Record<string, unknown>).found).toBe(true)
    // happy-dom 无布局引擎（rect 恒 0），只钉字段形状；w/h>0 的真实断言在活页校准（U8）补。
    const rect = (found as { rect: { x: number; y: number; w: number; h: number; covered: boolean } }).rect
    expect(typeof rect.x).toBe('number')
    expect(typeof rect.y).toBe('number')
    expect(typeof rect.w).toBe('number')
    expect(typeof rect.h).toBe('number')
    expect(typeof rect.covered).toBe('boolean')
  })

  it('clickFeedCard：对命中项派发冒泡鼠标序列（document 级监听收得到 click，target 是 feed 卡）', () => {
    loadSample('feed-list.html')
    let clicked: EventTarget | null = null
    const listener = (e: Event): void => { clicked = e.target }
    document.addEventListener('click', listener)
    try {
      const result = evalPageFn('clickFeedCard', { botName: '悟知的Polo AI POO666-261231-1430' })
      expect(result.ok).toBe(true)
      expect(clicked).not.toBeNull()
      expect((clicked as unknown as HTMLElement).classList.contains('feed-item')).toBe(true)
    } finally {
      document.removeEventListener('click', listener)
    }
  })

  it('findFeedCard：名字不在列表 → 结构化失败（feed_card_not_found + sample）', () => {
    loadSample('feed-list.html')
    const result = evalPageFn('findFeedCard', { botName: '不存在 POO666-000000-0000' })
    expect(result.ok).toBe(false)
    expect((result as { failedAt: string }).failedAt).toBe('feed_card_not_found')
    expect((result as { selectorVersion: string }).selectorVersion).toBe(SELECTOR_VERSION)
    expect(String((result as { sample: string }).sample)).toContain('feed-item')
  })

  it('composerRect/composerText：contenteditable 中心点与现值', () => {
    loadSample('chat-window.html')
    const rect = evalPageFn('composerRect')
    expect(rect.ok).toBe(true)
    // happy-dom 无布局引擎：只钉字段形状（活页校准 U8 补 w/h>0 断言）。
    expect(typeof (rect as { rect: { w: number } }).rect.w).toBe('number')
    const composer = document.querySelector('[contenteditable="true"]')!
    composer.textContent = '输入到一半的 POO666-T4'
    const text = evalPageFn('composerText')
    expect((text as { text: string }).text).toBe('输入到一半的 POO666-T4')
  })

  it('composerQuoteText：compose 区引用预览（ACC-04 发送前校验素材）', () => {
    loadSample('chat-window.html')
    const preview = document.querySelector('.quote-preview')!
    preview.textContent = '悟知的Polo AI › 会话来源行\n1\n2\n3…'
    preview.removeAttribute('style')
    const result = evalPageFn('composerQuoteText')
    expect(result.ok).toBe(true)
    expect((result as { quoteText: string }).quoteText).toContain('会话来源行')
  })

  it('openReplyFor：对含 needle 的消息点「回复」动作；缺失 needle → message_not_found', () => {
    loadSample('chat-window.html')
    let clicked: EventTarget | null = null
    const listener = (e: Event): void => { clicked = e.target }
    document.addEventListener('click', listener)
    try {
      const ok = evalPageFn('openReplyFor', { needle: T1_NEEDLE })
      expect(ok.ok).toBe(true)
      expect((clicked as unknown as HTMLElement | null)?.classList.contains('action-reply')).toBe(true)
      const bad = evalPageFn('openReplyFor', { needle: 'POO666-NOPE' })
      expect(bad.ok).toBe(false)
      expect((bad as { failedAt: string }).failedAt).toBe('message_not_found')
    } finally {
      document.removeEventListener('click', listener)
    }
  })

  it('选择器缺失 → 结构化失败：无 composer 的页面 composerRect 返回 {ok:false, failedAt, sample}', () => {
    loadSample('feed-list.html')
    const result = evalPageFn('composerRect')
    expect(result.ok).toBe(false)
    expect((result as { failedAt: string }).failedAt).toBe('composer_not_found')
    expect(String((result as { sample: string }).sample).length).toBeGreaterThan(0)
    expect(String((result as { sample: string }).sample).length).toBeLessThanOrEqual(20000)
  })

  it('fileInputInfo：无 input[type=file] 时 count=0（U8 注入探针形状）', () => {
    loadSample('feed-list.html')
    const info = evalPageFn('fileInputInfo')
    expect(info).toMatchObject({ ok: true, count: 0 })
  })
})

describe('登录态识别（auth-login-page.html / feed-list.html）', () => {
  it('二维码登录页 → login_required（NEED_USER:auth_window_login 的判据素材）', () => {
    loadSample('auth-login-page.html')
    const state = evalPageFn('detectLoginState')
    expect(state).toMatchObject({ ok: true, state: 'login_required' })
    expect(typeof (state as { host: string }).host).toBe('string')
  })

  it('已登录页（头像）→ logged_in', () => {
    loadSample('feed-list.html')
    expect(evalPageFn('detectLoginState')).toMatchObject({ ok: true, state: 'logged_in' })
  })

  it('removeBetaTooltip：只移除含内测文案的 tooltip（chat-window.html）', () => {
    loadSample('chat-window.html')
    expect(document.querySelectorAll('[role="tooltip"]').length).toBe(1)
    const removed = evalPageFn('removeBetaTooltip')
    expect(removed).toMatchObject({ ok: true, removed: 1 })
    expect(document.querySelectorAll('[role="tooltip"]').length).toBe(0)
    // 再跑一遍：0 个可移除，幂等。
    expect(evalPageFn('removeBetaTooltip')).toMatchObject({ ok: true, removed: 0 })
  })
})

describe('记录器时间线（ACC-05 判定）', () => {
  it('合成帧：出现→回复→消失（含 ≥窗口后帧）判定通过', () => {
    const frames: RecordingFrame[] = [
      { t: 0, msgs: [{ idx: 0, sender: 'me', needle: T1_NEEDLE, reactions: [], textLen: T1_TEXT.length }] },
      { t: 500, msgs: [{ idx: 0, sender: 'me', needle: T1_NEEDLE, reactions: ['⏳'], textLen: T1_TEXT.length }] },
      { t: 1000, msgs: [
        { idx: 0, sender: 'me', needle: T1_NEEDLE, reactions: ['⏳'], textLen: T1_TEXT.length },
        { idx: 1, sender: 'bot', needle: null, reactions: [], textLen: 60 },
      ] },
      { t: 1100, msgs: [
        { idx: 0, sender: 'me', needle: T1_NEEDLE, reactions: [], textLen: T1_TEXT.length },
        { idx: 1, sender: 'bot', needle: null, reactions: [], textLen: 60 },
      ] },
      { t: 4500, msgs: [
        { idx: 0, sender: 'me', needle: T1_NEEDLE, reactions: [], textLen: T1_TEXT.length },
        { idx: 1, sender: 'bot', needle: null, reactions: [], textLen: 60 },
      ] },
    ]
    const v = analyzeReactionTimeline(frames, T1_NEEDLE, { afterReplyMs: 3000 })
    expect(v.appeared).toBe(true)
    expect(v.goneAfterReply).toBe(true)
    expect(v.reactionWindowMissed).toBe(false)
  })

  it('合成帧：从未出现 → reaction_window_missed（失败，不静默）', () => {
    const frames: RecordingFrame[] = [
      { t: 0, msgs: [{ idx: 0, sender: 'me', needle: T1_NEEDLE, reactions: [], textLen: T1_TEXT.length }] },
      { t: 1000, msgs: [
        { idx: 0, sender: 'me', needle: T1_NEEDLE, reactions: [], textLen: T1_TEXT.length },
        { idx: 1, sender: 'bot', needle: null, reactions: [], textLen: 60 },
      ] },
    ]
    const v = analyzeReactionTimeline(frames, T1_NEEDLE)
    expect(v.appeared).toBe(false)
    expect(v.reactionWindowMissed).toBe(true)
  })

  it('U8 校准：同 needle 重发（首条回复投递失败后重试）→ 锚点取最近一条命中消息', () => {
    // 旧 T1（表情早已撤掉，恒 0）在前；重发的 T1 带完整「出现→回复→消失」周期。
    // 锚点若取首条会盯住旧消息（reaction_window_missed 假红）；取最近一条才对。
    const oldMsg = { idx: 0, sender: 'me' as const, needle: T1_NEEDLE, reactions: [] as string[], textLen: T1_TEXT.length }
    const frames: RecordingFrame[] = [
      { t: 0, msgs: [oldMsg] },
      { t: 1000, msgs: [oldMsg, { idx: 1, sender: 'me' as const, needle: T1_NEEDLE, reactions: [], textLen: T1_TEXT.length }] },
      { t: 1500, msgs: [oldMsg, { idx: 1, sender: 'me' as const, needle: T1_NEEDLE, reactions: ['⏳'], textLen: T1_TEXT.length }] },
      { t: 2000, msgs: [
        oldMsg,
        { idx: 1, sender: 'me' as const, needle: T1_NEEDLE, reactions: ['⏳'], textLen: T1_TEXT.length },
        { idx: 2, sender: 'bot' as const, needle: null, reactions: [], textLen: 60 },
      ] },
      { t: 2500, msgs: [
        oldMsg,
        { idx: 1, sender: 'me' as const, needle: T1_NEEDLE, reactions: [], textLen: T1_TEXT.length },
        { idx: 2, sender: 'bot' as const, needle: null, reactions: [], textLen: 60 },
      ] },
      { t: 6000, msgs: [
        oldMsg,
        { idx: 1, sender: 'me' as const, needle: T1_NEEDLE, reactions: [], textLen: T1_TEXT.length },
        { idx: 2, sender: 'bot' as const, needle: null, reactions: [], textLen: 60 },
      ] },
    ]
    const v = analyzeReactionTimeline(frames, T1_NEEDLE, { afterReplyMs: 3000 })
    expect(v.appeared).toBe(true)
    expect(v.goneAfterReply).toBe(true)
    expect(v.reactionWindowMissed).toBe(false)
  })

  it('合成帧：出现但回复后未消失 → goneAfterReply=false', () => {
    const frames: RecordingFrame[] = [
      { t: 0, msgs: [{ idx: 0, sender: 'me', needle: T1_NEEDLE, reactions: [], textLen: T1_TEXT.length }] },
      { t: 500, msgs: [{ idx: 0, sender: 'me', needle: T1_NEEDLE, reactions: ['⏳'], textLen: T1_TEXT.length }] },
      { t: 1000, msgs: [
        { idx: 0, sender: 'me', needle: T1_NEEDLE, reactions: ['⏳'], textLen: T1_TEXT.length },
        { idx: 1, sender: 'bot', needle: null, reactions: [], textLen: 60 },
      ] },
      { t: 4500, msgs: [
        { idx: 0, sender: 'me', needle: T1_NEEDLE, reactions: ['⏳'], textLen: T1_TEXT.length },
        { idx: 1, sender: 'bot', needle: null, reactions: [], textLen: 60 },
      ] },
    ]
    const v = analyzeReactionTimeline(frames, T1_NEEDLE, { afterReplyMs: 3000 })
    expect(v.appeared).toBe(true)
    expect(v.goneAfterReply).toBe(false)
  })

  it('页内记录器：DOM 变化驱动帧推进（happy-dom MutationObserver + 300ms 间隔）', async () => {
    loadSample('chat-window.html')
    // 起始态：摘掉样本里 m-001 之外的表情；T1 消息无表情。
    document.querySelector('.reaction-bar')!.innerHTML = ''
    const installed = evalPageFn('installRecorder', { needles: [T1_NEEDLE] })
    expect(installed).toMatchObject({ ok: true, installed: true })
    const tick = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
    // 出现：往 T1 消息贴处理中表情。
    const me = Array.from(document.querySelectorAll('[class*="message-item"]')).find((el) => el.textContent!.includes(T1_NEEDLE))!
    me.insertAdjacentHTML('beforeend', '<div class="reaction-bar"><span class="reaction-chip">⏳</span></div>')
    await tick(450)
    // 回复：追加 bot 消息帧 + 摘表情。
    document.querySelector('.message-list')!.insertAdjacentHTML('beforeend',
      '<div class="message-item"><div class="message-body"><div class="message-text">1\n2\n…\n20</div></div></div>')
    await tick(450)
    me.querySelector('.reaction-bar')!.remove()
    await tick(450)
    const collected = evalPageFn('collectRecording')
    expect(collected.ok).toBe(true)
    const frames = parseRecording(collected)
    expect(frames).not.toBeNull()
    expect(frames!.length).toBeGreaterThanOrEqual(3)
    const v = analyzeReactionTimeline(frames!, T1_NEEDLE, { afterReplyMs: 200 })
    expect(v.appeared).toBe(true)
    expect(v.goneAfterReply).toBe(true)
  }, 20000)
})

describe('纯解析器的坏形状防御与引用前缀', () => {
  it('parseChatSnapshot：坏形状返回 null', () => {
    expect(parseChatSnapshot(null)).toBeNull()
    expect(parseChatSnapshot({ ok: false })).toBeNull()
    expect(parseChatSnapshot({ ok: true, messages: [{ sender: '其他' }] })).toBeNull()
  })

  it('parseRecording：坏形状返回 null', () => {
    expect(parseRecording(null)).toBeNull()
    // U8 校准后：recording 非数组 → null（帧缺 t 被按帧序合成，不再整体拒绝）
    expect(parseRecording({ ok: true, recording: 'nope' })).toBeNull()
    expect(parseRecording({ ok: true, recording: [null] })).toBeNull()
    // 帧缺 t：按帧序合成 3000ms 步进（合成轴上 ≥3s 判据仍成立）
    const lenient = parseRecording({ ok: true, recording: [{ msgs: [] }] })
    expect(lenient && lenient[0].t).toBe(0)
  })

  it('quoteIsPrefixOf：引用预览是回复前缀（可带省略号）', () => {
    const reply = '悟知的Polo AI › 会话来源行\n1\n2\n3\n…\n20'
    expect(quoteIsPrefixOf('悟知的Polo AI › 会话来源行', reply)).toBe(true)
    expect(quoteIsPrefixOf('悟知的Polo AI › 会话来源行\n1\n2\n3…', reply)).toBe(true)
    expect(quoteIsPrefixOf('完全不相干的内容', reply)).toBe(false)
    expect(quoteIsPrefixOf('', reply)).toBe(false)
  })

  it('inputPlan：固定输入步骤（tooltip 移除→矩形→cua→逐字校验→Enter）', () => {
    const plan = inputPlan(T1_TEXT)
    expect(plan.map((s) => s.kind)).toEqual(['fn', 'fn', 'cua', 'cua', 'fn', 'key'])
    const verify = plan.find((s) => s.fn === 'composerText')
    expect(verify?.expect).toBe(T1_TEXT)
    expect(plan.find((s) => s.key)?.key).toBe('Enter')
  })
})
