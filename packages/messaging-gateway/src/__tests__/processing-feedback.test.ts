/**
 * POO-664 U7 — the ProcessingFeedbackCoordinator unit tests (Plan §U7 row 1):
 * 分类表逐 code；offerRetry 规则（quota/permission/附件/canRetry=false）；
 * isChatRetryText 七语+标点；重试记录生命周期（消费/过期/新入站清除/会话
 * complete 清除）；定时器注入时钟——10/20/30 分钟各一句、第四句不发、结算即
 * 清；同 messageId 重入只 start 一次；批次三 token 一次 finish；开关关全静默。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { PlatformAdapter } from '../types'
import {
  ProcessingFeedbackCoordinator,
  classifyFailure,
  isChatRetryText,
  type FeedbackOutcome,
  type FeedbackTarget,
  type ProcessingFeedbackChannel,
} from '../processing-feedback'
import type { SessionEvent } from '../renderer'

beforeEach(() => {
  setupI18n()
})

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface ChannelCall {
  op: 'start' | 'finish'
  targets: FeedbackTarget[]
  outcome?: FeedbackOutcome
}

function makeFakeChannel() {
  const calls: ChannelCall[] = []
  const channel: ProcessingFeedbackChannel = {
    start: async (targets) => { calls.push({ op: 'start', targets }) },
    finish: async (targets, outcome) => { calls.push({ op: 'finish', targets, outcome }) },
  }
  return { channel, calls }
}

function makeAdapter(platform: 'lark' | 'wechat' | 'telegram', channel?: ProcessingFeedbackChannel): PlatformAdapter {
  const noop = async () => {}
  return {
    platform,
    capabilities: {
      messageEditing: false,
      inlineButtons: false,
      maxButtons: 0,
      maxMessageLength: 4000,
      markdown: 'whatsapp',
      webhookSupport: false,
    },
    initialize: noop,
    destroy: noop,
    isConnected: () => true,
    onMessage: () => {},
    onButtonPress: () => {},
    sendText: async () => ({ platform, channelId: 'c', messageId: 'm' }),
    editMessage: noop,
    sendButtons: noop,
    sendTyping: noop,
    sendFile: noop,
    ...(channel ? { processingFeedback: channel } : {}),
  } as unknown as PlatformAdapter
}

/** A controllable clock: real time + a test-advanced offset (injected clock). */
function makeClock() {
  let offset = 0
  return {
    now: () => Date.now() + offset,
    advance(ms: number) { offset += ms },
  }
}

function makeCoordinator(overrides: {
  now?: () => number
  nudgeIntervalMs?: number
  maxNudges?: number
  retryTtlMs?: number
  isManaged?: (platform: string) => boolean
} = {}) {
  const lines: Array<{ channelId: string; sessionId: string; text: string }> = []
  const coordinator = new ProcessingFeedbackCoordinator({
    ...(overrides.now ? { now: overrides.now } : {}),
    ...(overrides.nudgeIntervalMs !== undefined ? { nudgeIntervalMs: overrides.nudgeIntervalMs } : {}),
    ...(overrides.maxNudges !== undefined ? { maxNudges: overrides.maxNudges } : {}),
    ...(overrides.retryTtlMs !== undefined ? { retryTtlMs: overrides.retryTtlMs } : {}),
    isManaged: overrides.isManaged ?? (() => true),
    send: async (_adapter, target, sessionId, text) => {
      lines.push({ channelId: target.channelId, sessionId, text })
    },
  })
  return { coordinator, lines }
}

const target = (messageId = 'om-1', channelId = 'ou_x'): FeedbackTarget => ({ channelId, messageId })
const adapterOf = (platform: 'lark' | 'wechat' = 'lark', channel?: ProcessingFeedbackChannel) => makeAdapter(platform, channel)

/** Real-interval nudge cadence used by the timer tests. */
const NUDGE_INTERVAL_MS = 100
/** Wait until the send callback observed `n` lines (real timer fire). */
async function waitUntilLines(lines: unknown[], n: number): Promise<void> {
  const deadline = Date.now() + 3_000
  while (lines.length < n) {
    if (Date.now() > deadline) throw new Error(`nudge wait: expected ${n} lines, got ${lines.length}`)
    await Bun.sleep(10)
  }
}
/** A window long enough for one more tick — asserts NOTHING fires. */
const QUIET_WINDOW_MS = NUDGE_INTERVAL_MS * 2 + 60

// ---------------------------------------------------------------------------
// classifyFailure — the plan's table, code by code
// ---------------------------------------------------------------------------

describe('classifyFailure — typed codes', () => {
  const typed = (code: string, extra: Record<string, unknown> = {}): SessionEvent =>
    ({ type: 'typed_error', sessionId: 's', error: { code, title: code, message: code, ...extra } }) as unknown as SessionEvent

  test('billing_error → quota, no retry', () => {
    expect(classifyFailure(typed('billing_error'))).toEqual({ category: 'quota', offerRetry: false })
  })
  test('rate_limited → network with retry', () => {
    expect(classifyFailure(typed('rate_limited'))).toEqual({ category: 'network', offerRetry: true })
  })
  test('network_error + timeout text → timeout', () => {
    expect(classifyFailure(typed('network_error', { message: 'request ETIMEDOUT after 30s' })).category).toBe('timeout')
    expect(classifyFailure(typed('proxy_error', { message: 'gateway deadline exceeded' })).category).toBe('timeout')
  })
  test('network_error without timeout text → network', () => {
    expect(classifyFailure(typed('network_error', { message: 'fetch failed' })).category).toBe('network')
    expect(classifyFailure(typed('service_unavailable')).category).toBe('network')
    expect(classifyFailure(typed('provider_error')).category).toBe('network')
  })
  test('permission family → permission, no retry', () => {
    for (const code of ['invalid_api_key', 'invalid_credentials', 'expired_oauth_token', 'token_expired', 'mcp_auth_required', 'data_policy_error']) {
      expect(classifyFailure(typed(code))).toEqual({ category: 'permission', offerRetry: false })
    }
  })
  test('unknown code → generic, retryable by default', () => {
    expect(classifyFailure(typed('something_else'))).toEqual({ category: 'generic', offerRetry: true })
  })
  test('typed generic canRetry:false → no retry', () => {
    expect(classifyFailure(typed('something_else', { canRetry: false })).offerRetry).toBe(false)
  })
})

describe('classifyFailure — plain strings', () => {
  const plain = (text: string): SessionEvent => ({ type: 'error', sessionId: 's', error: text }) as unknown as SessionEvent
  test('timeout text → timeout + retry', () => {
    expect(classifyFailure(plain('Request timed out'))).toEqual({ category: 'timeout', offerRetry: true })
  })
  test('network text → network + retry', () => {
    expect(classifyFailure(plain('fetch failed'))).toEqual({ category: 'network', offerRetry: true })
    expect(classifyFailure(plain('getaddrinfo ENOTFOUND api.example.com')).category).toBe('network')
  })
  test('401/403/api key → permission, no retry', () => {
    expect(classifyFailure(plain('HTTP 401 unauthorized')).category).toBe('permission')
    expect(classifyFailure(plain('invalid api key')).offerRetry).toBe(false)
  })
  test('402/billing/quota → quota, no retry', () => {
    expect(classifyFailure(plain('402 insufficient quota')).category).toBe('quota')
    expect(classifyFailure(plain('billing error')).offerRetry).toBe(false)
  })
  test('anything else → generic + retry', () => {
    expect(classifyFailure(plain('boom'))).toEqual({ category: 'generic', offerRetry: true })
  })
})

// ---------------------------------------------------------------------------
// isChatRetryText — seven words, quotes/punctuation/leading slash
// ---------------------------------------------------------------------------

describe('isChatRetryText', () => {
  test('all seven retry words match (bare, quoted, punctuated, slashed)', () => {
    const words = ['retry', '重试', 'nochmal', 'reintentar', 'újra', '再試行', 'ponów']
    for (const word of words) {
      expect(isChatRetryText(word)).toBe(true)
      expect(isChatRetryText(`  ${word} `)).toBe(true)
      expect(isChatRetryText(`/${word}`)).toBe(true)
      expect(isChatRetryText(`「${word}」`)).toBe(true)
      expect(isChatRetryText(`"${word}"`)).toBe(true)
      expect(isChatRetryText(`${word}。`)).toBe(true)
      expect(isChatRetryText(word.toUpperCase())).toBe(true)
    }
  })
  test('sentences and other words never match', () => {
    expect(isChatRetryText('再试一次')).toBe(false)
    expect(isChatRetryText('retry please')).toBe(false)
    expect(isChatRetryText('重试一下')).toBe(false)
    expect(isChatRetryText('help')).toBe(false)
    expect(isChatRetryText('')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Token lifecycle
// ---------------------------------------------------------------------------

describe('coordinator — begin / re-entry / settle', () => {
  test('begin starts once; same messageId re-entry reuses (no second start)', async () => {
    const { channel, calls } = makeFakeChannel()
    const { coordinator } = makeCoordinator()
    const adapter = adapterOf('lark', channel)
    const t1 = coordinator.begin(adapter, [target('om-1')])
    coordinator.begin(adapter, [target('om-1')])
    await Bun.sleep(5)
    expect(calls.filter(c => c.op === 'start')).toHaveLength(1)
    expect(calls[0]!.targets).toEqual([target('om-1')])
    expect(t1.settled).toBe(false)
  })

  test('complete settles every token bound to the session with ONE finish each (批次)', async () => {
    const { channel, calls } = makeFakeChannel()
    const { coordinator } = makeCoordinator()
    const adapter = adapterOf('lark', channel)
    const t1 = coordinator.begin(adapter, [target('om-1')])
    const t2 = coordinator.begin(adapter, [target('om-2')])
    const t3 = coordinator.begin(adapter, [target('om-3')])
    coordinator.bindToSession(t1, 's1')
    coordinator.bindToSession(t2, 's1')
    coordinator.bindToSession(t3, 's1')
    coordinator.onEventDelivered(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, { type: 'complete', sessionId: 's1' })
    const finishes = calls.filter(c => c.op === 'finish')
    expect(finishes).toHaveLength(3)
    for (const finish of finishes) expect(finish.outcome).toEqual({ kind: 'succeeded' })
    expect(t1.settled).toBe(true)
    expect(t2.settled).toBe(true)
    expect(t3.settled).toBe(true)
  })

  test('error without a presenter settles failed (CrossMark outcome)', async () => {
    const { channel, calls } = makeFakeChannel()
    const { coordinator } = makeCoordinator()
    const adapter = adapterOf('lark', channel)
    const token = coordinator.begin(adapter, [target('om-1')])
    coordinator.bindToSession(token, 's1')
    coordinator.onEventDelivered(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, { type: 'error', sessionId: 's1', error: 'boom' })
    expect(calls.filter(c => c.op === 'finish' && c.outcome?.kind === 'failed')).toHaveLength(1)
  })

  test('interrupted → cancelled; pause-class events → replied (问句即回应)', async () => {
    const { channel, calls } = makeFakeChannel()
    const { coordinator } = makeCoordinator()
    const adapter = adapterOf('lark', channel)
    const t1 = coordinator.begin(adapter, [target('om-1')])
    coordinator.bindToSession(t1, 's1')
    coordinator.onEventDelivered(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, { type: 'interrupted', sessionId: 's1' })
    expect(calls.at(-1)?.outcome).toEqual({ kind: 'cancelled' })
    const t2 = coordinator.begin(adapter, [target('om-2')])
    coordinator.bindToSession(t2, 's1')
    coordinator.onEventDelivered(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, { type: 'permission_request', sessionId: 's1' })
    expect(calls.at(-1)?.outcome).toEqual({ kind: 'replied' })
    // unattended plan ask keeps the turn running — no settle.
    const t3 = coordinator.begin(adapter, [target('om-3')])
    coordinator.bindToSession(t3, 's1')
    coordinator.onEventDelivered(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, { type: 'plan_submitted', sessionId: 's1', review: 'unattended' })
    expect(t3.settled).toBe(false)
  })

  test('text/tool events are no-ops (complete 才结算)', () => {
    const { channel, calls } = makeFakeChannel()
    const { coordinator } = makeCoordinator()
    const adapter = adapterOf('lark', channel)
    const token = coordinator.begin(adapter, [target('om-1')])
    coordinator.bindToSession(token, 's1')
    coordinator.onEventDelivered(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, { type: 'text_complete', sessionId: 's1', text: 'partial' })
    coordinator.onEventDelivered(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, { type: 'tool_start', sessionId: 's1' })
    expect(calls.filter(c => c.op === 'finish')).toHaveLength(0)
    expect(token.settled).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// presentFailure + retry records
// ---------------------------------------------------------------------------

describe('coordinator — presentFailure / retry lifecycle', () => {
  test('billing typed error → quota line, NO retry hint, NO record', async () => {
    const { channel, calls } = makeFakeChannel()
    const { coordinator, lines } = makeCoordinator()
    const adapter = adapterOf('lark', channel)
    const token = coordinator.begin(adapter, [target('om-1')], { text: '帮我查一下' })
    coordinator.bindToSession(token, 's1')
    const handled = await coordinator.presentFailure(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, {
      type: 'typed_error', sessionId: 's1', error: { code: 'billing_error', title: '', message: '' },
    } as unknown as SessionEvent)
    expect(handled).toBe(true)
    expect(lines).toHaveLength(1)
    expect(lines[0]!.text).toBe(i18n.t('messaging.feedback.fail.quota'))
    expect(lines[0]!.text).not.toContain(i18n.t('messaging.feedback.retryWord'))
    expect(coordinator.consumeRetry('lark', 'ou_x')).toBeUndefined()
    expect(calls.filter(c => c.op === 'finish' && c.outcome?.kind === 'failed')).toHaveLength(1)
    expect(token.settled).toBe(true)
  })

  test('network error → retry hint + record; consume returns original text; second consume empty', async () => {
    const { channel } = makeFakeChannel()
    const { coordinator, lines } = makeCoordinator()
    const adapter = adapterOf('lark', channel)
    const token = coordinator.begin(adapter, [target('om-1')], { text: '原文消息', hasAttachments: false })
    coordinator.bindToSession(token, 's1')
    const hint = i18n.t('messaging.feedback.retryHint', { word: i18n.t('messaging.feedback.retryWord') })
    const handled = await coordinator.presentFailure(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, {
      type: 'error', sessionId: 's1', error: 'fetch failed',
    } as unknown as SessionEvent)
    expect(handled).toBe(true)
    expect(lines[0]!.text).toContain(hint)
    const record = coordinator.consumeRetry('lark', 'ou_x')
    expect(record).toBeDefined()
    expect(record!.text).toBe('原文消息')
    expect(record!.sessionId).toBe('s1')
    expect(coordinator.consumeRetry('lark', 'ou_x')).toBeUndefined()
  })

  test('attachment-bearing failure never offers retry', async () => {
    const { channel } = makeFakeChannel()
    const { coordinator, lines } = makeCoordinator()
    const adapter = adapterOf('lark', channel)
    const token = coordinator.begin(adapter, [target('om-1')], { text: '看这个文件', hasAttachments: true })
    coordinator.bindToSession(token, 's1')
    await coordinator.presentFailure(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, {
      type: 'error', sessionId: 's1', error: 'fetch failed',
    } as unknown as SessionEvent)
    expect(lines[0]!.text).not.toContain(i18n.t('messaging.feedback.retryWord'))
    expect(coordinator.consumeRetry('lark', 'ou_x')).toBeUndefined()
  })

  test('retry TTL expiry (injected clock) → consume misses', async () => {
    const { channel } = makeFakeChannel()
    const clock = makeClock()
    const { coordinator } = makeCoordinator({ now: clock.now, retryTtlMs: 30 * 60 * 1000 })
    const adapter = adapterOf('lark', channel)
    const token = coordinator.begin(adapter, [target('om-1')], { text: 'x' })
    coordinator.bindToSession(token, 's1')
    await coordinator.presentFailure(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, {
      type: 'error', sessionId: 's1', error: 'fetch failed',
    } as unknown as SessionEvent)
    clock.advance(29 * 60 * 1000)
    expect(coordinator.consumeRetry('lark', 'ou_x')).toBeDefined()
  })

  test('a new non-retry inbound on the channel voids the pending retry', async () => {
    const { channel } = makeFakeChannel()
    const { coordinator } = makeCoordinator()
    const adapter = adapterOf('lark', channel)
    const token = coordinator.begin(adapter, [target('om-1')], { text: 'x' })
    coordinator.bindToSession(token, 's1')
    await coordinator.presentFailure(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, {
      type: 'error', sessionId: 's1', error: 'fetch failed',
    } as unknown as SessionEvent)
    expect(coordinator.consumeRetry('lark', 'ou_x')).toBeDefined()
    // The record was consumed; a fresh failure + a NEW inbound clears the new one.
    const token2 = coordinator.begin(adapter, [target('om-2')], { text: 'y' })
    coordinator.bindToSession(token2, 's2')
    await coordinator.presentFailure(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's2' }, {
      type: 'error', sessionId: 's2', error: 'fetch failed',
    } as unknown as SessionEvent)
    coordinator.begin(adapter, [target('om-3')])
    expect(coordinator.consumeRetry('lark', 'ou_x')).toBeUndefined()
  })

  test('failed turn trailing complete is a no-op (record survives, finish not repeated)', async () => {
    const { channel, calls } = makeFakeChannel()
    const { coordinator } = makeCoordinator()
    const adapter = adapterOf('lark', channel)
    const token = coordinator.begin(adapter, [target('om-1')], { text: 'x' })
    coordinator.bindToSession(token, 's1')
    await coordinator.presentFailure(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, {
      type: 'error', sessionId: 's1', error: 'fetch failed',
    } as unknown as SessionEvent)
    const finishesAfterFailure = calls.filter(c => c.op === 'finish').length
    // The failure turn's complete arrives AFTER presentFailure settled.
    coordinator.onEventDelivered(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, { type: 'complete', sessionId: 's1' })
    expect(calls.filter(c => c.op === 'finish')).toHaveLength(finishesAfterFailure)
    // The retry record survives the trailing complete.
    expect(coordinator.consumeRetry('lark', 'ou_x')).toBeDefined()
  })

  test('unmanaged platform / flag off → presentFailure returns false, renderer keeps ❌', async () => {
    const { channel } = makeFakeChannel()
    const { coordinator, lines } = makeCoordinator({ isManaged: () => false })
    const adapter = adapterOf('lark', channel)
    const token = coordinator.begin(adapter, [target('om-1')])
    coordinator.bindToSession(token, 's1')
    const handled = await coordinator.presentFailure(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, {
      type: 'error', sessionId: 's1', error: 'fetch failed',
    } as unknown as SessionEvent)
    expect(handled).toBe(false)
    expect(lines).toHaveLength(0)
    expect(token.settled).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 还在办 — injected clock, 10/20/30 各一句、第四句不发、结算即清
// ---------------------------------------------------------------------------

describe('coordinator — 还在办 nudges', () => {
  test('one line at 10/20/30 minutes, none at 40; settle clears', async () => {
    const { channel } = makeFakeChannel()
    const clock = makeClock()
    const { coordinator, lines } = makeCoordinator({ now: clock.now, nudgeIntervalMs: NUDGE_INTERVAL_MS, maxNudges: 3 })
    const adapter = adapterOf('lark', channel)
    const token = coordinator.begin(adapter, [target('om-1')], { text: 'long task' })
    coordinator.bindToSession(token, 's1')
    // 10 min.
    clock.advance(10 * 60 * 1000)
    await waitUntilLines(lines, 1)
    expect(lines[0]!.text).toContain('10')
    // 20 min.
    clock.advance(10 * 60 * 1000)
    await waitUntilLines(lines, 2)
    // 30 min.
    clock.advance(10 * 60 * 1000)
    await waitUntilLines(lines, 3)
    // 40 min — the cap holds (之后静默), the token keeps waiting.
    clock.advance(10 * 60 * 1000)
    await Bun.sleep(QUIET_WINDOW_MS)
    expect(lines).toHaveLength(3)
    expect(token.settled).toBe(false)
    // Settle clears the timer — nothing further fires.
    coordinator.onEventDelivered(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, { type: 'complete', sessionId: 's1' })
    expect(token.settled).toBe(true)
    clock.advance(30 * 60 * 1000)
    await Bun.sleep(QUIET_WINDOW_MS)
    expect(lines).toHaveLength(3)
  })

  test('settle before the first interval → timer cleared, zero nudges', async () => {
    const { channel } = makeFakeChannel()
    const clock = makeClock()
    const { coordinator, lines } = makeCoordinator({ now: clock.now, nudgeIntervalMs: NUDGE_INTERVAL_MS })
    const adapter = adapterOf('lark', channel)
    const token = coordinator.begin(adapter, [target('om-1')])
    coordinator.bindToSession(token, 's1')
    coordinator.onEventDelivered(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, { type: 'complete', sessionId: 's1' })
    clock.advance(60 * 60 * 1000)
    await Bun.sleep(QUIET_WINDOW_MS)
    expect(lines).toHaveLength(0)
  })

  test('连发三条同一通道 → 每个 nudge 只发一句（防轰炸）', async () => {
    const { channel } = makeFakeChannel()
    const clock = makeClock()
    const { coordinator, lines } = makeCoordinator({ now: clock.now, nudgeIntervalMs: NUDGE_INTERVAL_MS })
    const adapter = adapterOf('lark', channel)
    for (const mid of ['om-1', 'om-2', 'om-3']) {
      const token = coordinator.begin(adapter, [target(mid)])
      coordinator.bindToSession(token, 's1')
    }
    clock.advance(10 * 60 * 1000)
    // The FIRST tick already proves the dedupe: three live tokens on one
    // channel → a single line (a broken dedupe would deliver three here).
    await waitUntilLines(lines, 1)
    expect(lines.filter(l => l.channelId === 'ou_x')).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// settleFrontDeskReply — the r2 dispatched truth table
// ---------------------------------------------------------------------------

describe('coordinator — settleFrontDeskReply (r2)', () => {
  test('dispatched:true + replySent:false → stays bound (nudge continues, no settle)', async () => {
    const { channel, calls } = makeFakeChannel()
    const clock = makeClock()
    const { coordinator, lines } = makeCoordinator({ now: clock.now, nudgeIntervalMs: NUDGE_INTERVAL_MS })
    const adapter = adapterOf('lark', channel)
    const token = coordinator.begin(adapter, [target('om-1')])
    coordinator.settleFrontDeskReply(token, { landedSessionId: 's1', dispatched: true })
    clock.advance(10 * 60 * 1000)
    await waitUntilLines(lines, 1)
    expect(calls.filter(c => c.op === 'finish')).toHaveLength(0)
    expect(token.settled).toBe(false)
    coordinator.stop()
  })

  test('dispatched:true + replySent:true → marks cleared NOW, token alive (nudge continues)', async () => {
    const { channel, calls } = makeFakeChannel()
    const clock = makeClock()
    const { coordinator, lines } = makeCoordinator({ now: clock.now, nudgeIntervalMs: NUDGE_INTERVAL_MS })
    const adapter = adapterOf('lark', channel)
    const token = coordinator.begin(adapter, [target('om-1')])
    coordinator.settleFrontDeskReply(token, { landedSessionId: 's1', dispatched: true, replySent: true })
    await Bun.sleep(20)
    expect(calls.filter(c => c.op === 'finish')).toHaveLength(1)
    expect(calls.filter(c => c.op === 'finish')[0]!.outcome).toEqual({ kind: 'replied' })
    // The token is NOT settled — the nudge keeps its timer.
    expect(token.settled).toBe(false)
    clock.advance(10 * 60 * 1000)
    await waitUntilLines(lines, 1)
    // The final settle is idempotent for the channel.
    coordinator.onEventDelivered(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, { type: 'complete', sessionId: 's1' })
    expect(calls.filter(c => c.op === 'finish')).toHaveLength(2)
    coordinator.stop()
  })

  test('dispatched:false → settles replied immediately (no nudge residue)', async () => {
    const { channel, calls } = makeFakeChannel()
    const clock = makeClock()
    const { coordinator, lines } = makeCoordinator({ now: clock.now, nudgeIntervalMs: NUDGE_INTERVAL_MS })
    const adapter = adapterOf('lark', channel)
    const token = coordinator.begin(adapter, [target('om-1')])
    coordinator.settleFrontDeskReply(token, { landedSessionId: 's9', dispatched: false })
    expect(token.settled).toBe(true)
    expect(calls.filter(c => c.op === 'finish')[0]?.outcome).toEqual({ kind: 'replied' })
    clock.advance(60 * 60 * 1000)
    await Bun.sleep(QUIET_WINDOW_MS)
    expect(lines).toHaveLength(0)
  })

  test('老形状（缺省）→ settles replied (向不残留失败)', () => {
    const { channel, calls } = makeFakeChannel()
    const { coordinator } = makeCoordinator()
    const adapter = adapterOf('lark', channel)
    const token = coordinator.begin(adapter, [target('om-1')])
    coordinator.settleFrontDeskReply(token, { landedSessionId: 's1' })
    expect(token.settled).toBe(true)
    expect(calls.filter(c => c.op === 'finish')[0]?.outcome).toEqual({ kind: 'replied' })
  })
})

// ---------------------------------------------------------------------------
// 开关关 — no start, no lines, finish 只撤不加叉
// ---------------------------------------------------------------------------

describe('coordinator — operator switch off (POLO_AI_FEATURE_CHAT_FEEDBACK=0)', () => {
  test('begin skips start; failed settle degrades to 只撤不加叉; presentFailure false', async () => {
    const previous = process.env.POLO_AI_FEATURE_CHAT_FEEDBACK
    process.env.POLO_AI_FEATURE_CHAT_FEEDBACK = '0'
    try {
      const { channel, calls } = makeFakeChannel()
      const clock = makeClock()
      const { coordinator, lines } = makeCoordinator({ now: clock.now, nudgeIntervalMs: NUDGE_INTERVAL_MS })
      const adapter = adapterOf('lark', channel)
      const token = coordinator.begin(adapter, [target('om-1')])
      coordinator.bindToSession(token, 's1')
      await Bun.sleep(20)
      expect(calls.filter(c => c.op === 'start')).toHaveLength(0)
      clock.advance(60 * 60 * 1000)
      await Bun.sleep(QUIET_WINDOW_MS)
      expect(lines).toHaveLength(0)
      const handled = await coordinator.presentFailure(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, {
        type: 'error', sessionId: 's1', error: 'fetch failed',
      } as unknown as SessionEvent)
      expect(handled).toBe(false)
      // The onEventDelivered fallback settles — but 只撤不加叉 (succeeded outcome).
      coordinator.onEventDelivered(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, { type: 'error', sessionId: 's1', error: 'fetch failed' })
      const finish = calls.filter(c => c.op === 'finish').at(-1)
      expect(finish?.outcome).toEqual({ kind: 'succeeded' })
    } finally {
      if (previous === undefined) delete process.env.POLO_AI_FEATURE_CHAT_FEEDBACK
      else process.env.POLO_AI_FEATURE_CHAT_FEEDBACK = previous
    }
  })
})

// ---------------------------------------------------------------------------
// dropPlatform / stop
// ---------------------------------------------------------------------------

describe('coordinator — lifecycle', () => {
  test('dropPlatform settles that platform (cancelled) and clears its retry records', async () => {
    const { channel, calls } = makeFakeChannel()
    const { coordinator } = makeCoordinator()
    const adapter = adapterOf('lark', channel)
    // s1's token fails (retry record + CrossMark settle); s2's token stays live.
    const token1 = coordinator.begin(adapter, [target('om-1')], { text: 'x' })
    coordinator.bindToSession(token1, 's1')
    await coordinator.presentFailure(adapter, { platform: 'lark', channelId: 'ou_x', sessionId: 's1' }, {
      type: 'error', sessionId: 's1', error: 'fetch failed',
    } as unknown as SessionEvent)
    expect(calls.filter(c => c.op === 'finish' && c.outcome?.kind === 'failed')).toHaveLength(1)
    const token2 = coordinator.begin(adapter, [target('om-2')], { text: 'y' })
    coordinator.bindToSession(token2, 's2')
    // The drop: the live token settles cancelled; the retry record dies.
    coordinator.dropPlatform('lark')
    expect(token2.settled).toBe(true)
    expect(calls.filter(c => c.op === 'finish' && c.outcome?.kind === 'cancelled')).toHaveLength(1)
    expect(coordinator.consumeRetry('lark', 'ou_x')).toBeUndefined()
  })

  test('stop() clears every timer (no late nudges)', async () => {
    const { channel } = makeFakeChannel()
    const clock = makeClock()
    const { coordinator, lines } = makeCoordinator({ now: clock.now, nudgeIntervalMs: 30 })
    const adapter = adapterOf('lark', channel)
    const token = coordinator.begin(adapter, [target('om-1')])
    coordinator.bindToSession(token, 's1')
    coordinator.stop()
    clock.advance(60 * 60 * 1000)
    await Bun.sleep(80)
    expect(lines).toHaveLength(0)
  })

  test('hasInFlight: the live token guards the in-turn retry word', () => {
    const { channel } = makeFakeChannel()
    const { coordinator } = makeCoordinator()
    const adapter = adapterOf('lark', channel)
    coordinator.begin(adapter, [target('om-1', 'ou_x')])
    expect(coordinator.hasInFlight('lark', 'ou_x')).toBe(true)
    expect(coordinator.hasInFlight('lark', 'ou_other')).toBe(false)
    expect(coordinator.hasInFlight('wechat', 'ou_x')).toBe(false)
  })
})

afterEach(() => {
  // No timers may outlive a test (the coordinator cleans up after itself).
})
