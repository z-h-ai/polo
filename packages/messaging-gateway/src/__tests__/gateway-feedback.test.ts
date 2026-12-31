/**
 * Gateway ↔ processing-feedback (POO-664 U2/U7) — the seven trigger points
 * against a fake front desk + a recording feedback channel:
 *
 *   - owner message arms the marks ONCE; strangers / claim codes / /help
 *     never touch the channel (结构性保证);
 *   - the reply send STRICTLY precedes the mark removal (FEED-01 order);
 *   - front-desk decisions settle per the r2 dispatched truth table;
 *   - failures speak plain language (quota line without the retry hint;
 *     network failure with it) and arm the retry record;
 *   - 回「重试」re-sends the ORIGINAL text into the SAME session, re-registers
 *     the delivery route, and its own complete settles the new token;
 *   - error → complete (trailing) keeps the record (三步序命中);
 *   - sendToSession failure speaks the human line (raw English only when
 *     unmanaged).
 */
import { afterEach, beforeEach, describe, expect, it, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { MessagingGateway } from '../gateway'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type {
  ConnectorChannelDeps,
  FrontDeskRouteContext,
  FrontDeskRouteDecision,
  IncomingMessage,
  PlatformAdapter,
} from '../types'
import type { FeedbackOutcome, FeedbackTarget, ProcessingFeedbackChannel } from '../processing-feedback'

beforeEach(() => {
  setupI18n()
})

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gw-feedback-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const WS = 'ws-feedback'
const OWNER = 'ENCRYPTED::owner'
const CHANNEL = 'ENCRYPTED::owner'

/** The ordered trace every surface appends to (order assertions ride this). */
type TraceEntry =
  | { kind: 'start'; messageIds: string[] }
  | { kind: 'finish'; messageIds: string[]; outcome: FeedbackOutcome }
  | { kind: 'send'; text: string }
  | { kind: 'sessionMessage'; text: string }

function makeFeedbackChannel(trace: TraceEntry[]): ProcessingFeedbackChannel {
  const ids = (targets: FeedbackTarget[]) => targets.map(t => t.messageId)
  return {
    start: async (targets) => { trace.push({ kind: 'start', messageIds: ids(targets) }) },
    finish: async (targets, outcome) => { trace.push({ kind: 'finish', messageIds: ids(targets), outcome }) },
  }
}

function makeFakeAdapter(trace: TraceEntry[]): PlatformAdapter & { handlers: Array<(m: IncomingMessage) => Promise<void>> } {
  const handlers: Array<(m: IncomingMessage) => Promise<void>> = []
  const noop = async () => {}
  let connected = false
  return {
    platform: 'wecom',
    capabilities: {
      messageEditing: false,
      inlineButtons: false,
      maxButtons: 0,
      maxMessageLength: 4000,
      markdown: 'whatsapp',
      webhookSupport: false,
    },
    initialize: async () => { connected = true },
    destroy: async () => { connected = false },
    isConnected: () => connected,
    onMessage: (handler: (m: IncomingMessage) => Promise<void>) => { handlers.push(handler) },
    onButtonPress: () => {},
    sendText: mock(async (_channelId: string, text: string) => {
      trace.push({ kind: 'send', text })
      return { platform: 'wecom' as const, channelId: CHANNEL, messageId: `srv-${trace.length}` }
    }),
    editMessage: noop,
    sendButtons: noop,
    sendTyping: noop,
    sendFile: noop,
    processingFeedback: makeFeedbackChannel(trace),
    handlers,
  } as unknown as PlatformAdapter & { handlers: Array<(m: IncomingMessage) => Promise<void>> }
}

interface FrontDeskCall {
  text: string
  ctx: FrontDeskRouteContext
}

function makeDeps(input: {
  managed?: boolean
  frontDesk?: (msg: IncomingMessage, ctx: FrontDeskRouteContext) => Promise<FrontDeskRouteDecision>
  resolveTarget?: string | null
}): ConnectorChannelDeps {
  return {
    isManaged: (_ws, platform) => (input.managed ?? true) && platform === 'wecom',
    getOwnerIds: mock(async () => [OWNER]),
    redeemClaimCode: mock(async () => false),
    resolveUnboundTarget: mock(async () => input.resolveTarget ?? null),
    onOwnerMessageAccepted: mock(() => {}),
    ...(input.frontDesk
      ? {
          routeWithFrontDesk: mock(async (_ws, _platform, msg, ctx) => {
            const decision = await input.frontDesk!(msg, ctx)
            return decision
          }),
        }
      : {}),
  }
}

function makeMsg(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    platform: 'wecom',
    channelId: CHANNEL,
    messageId: 'in-1',
    senderId: OWNER,
    text: 'hello',
    timestamp: Date.now(),
    raw: {},
    ...overrides,
  }
}

async function makeGateway(
  deps: ConnectorChannelDeps,
  opts: { sendMessageThrows?: Error } = {},
) {
  const trace: TraceEntry[] = []
  const sendMessage = mock(async (...args: unknown[]) => {
    trace.push({ kind: 'sessionMessage', text: String(args[1] ?? '') })
    if (opts.sendMessageThrows) throw opts.sendMessageThrows
  })
  const gateway = new MessagingGateway({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sessionManager: { sendMessage, getSession: mock(async (id: string) => ({ id, name: 'S' })) } as any,
    workspaceId: WS,
    storageDir: dir,
    connectorChannel: deps,
  })
  const adapter = makeFakeAdapter(trace)
  await adapter.initialize({})
  gateway.registerAdapter(adapter)
  await gateway.start()
  const dispatch = (event: Record<string, unknown>): void => {
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, event as never)
  }
  const wait = async (): Promise<void> => { await new Promise(resolve => setTimeout(resolve, 30)) }
  // POO-665: the merge layer's test-side drain (route-completed semantics —
  // the feedback trace ordering below depends on the route having run).
  // `rawHandle` admits WITHOUT draining — the merged-batch tests push a
  // burst of messages first and drain once.
  const rawHandle = adapter.handlers[0]!
  return {
    gateway,
    trace,
    sendMessage,
    adapter,
    rawHandle,
    handle: async (m: IncomingMessage) => {
      await rawHandle(m)
      await gateway.drainInboundMerge()
    },
    dispatch,
    wait,
    frontDeskCalls: [] as FrontDeskCall[],
  }
}

/** A landing front desk: registers the route at pick time (production order). */
const landingDesk = (
  calls: FrontDeskCall[],
  decision: FrontDeskRouteDecision | ((ctx: FrontDeskRouteContext) => FrontDeskRouteDecision),
): (msg: IncomingMessage, ctx: FrontDeskRouteContext) => Promise<FrontDeskRouteDecision> =>
  async (msg, ctx) => {
    calls.push({ text: msg.text, ctx })
    const resolved = typeof decision === 'function' ? decision(ctx) : decision
    if (resolved.kind === 'replied' && resolved.landedSessionId && resolved.dispatched !== false) {
      ctx.onLanded?.(resolved.landedSessionId)
    }
    return resolved
  }

const finishCalls = (trace: TraceEntry[]) => trace.filter(e => e.kind === 'finish') as Array<Extract<TraceEntry, { kind: 'finish' }>>
const startCalls = (trace: TraceEntry[]) => trace.filter(e => e.kind === 'start') as Array<Extract<TraceEntry, { kind: 'start' }>>
const sends = (trace: TraceEntry[]) => trace.filter(e => e.kind === 'send') as Array<Extract<TraceEntry, { kind: 'send' }>>

// ---------------------------------------------------------------------------

describe('gateway feedback — trigger 1 (inbound accept)', () => {
  test('owner message arms the marks once', async () => {
    const fdCalls: FrontDeskCall[] = []
    const harness = await makeGateway(makeDeps({
      frontDesk: landingDesk(fdCalls, async () => ({ kind: 'unavailable' })),
    }))
    await harness.handle(makeMsg({ messageId: 'om-a', text: '第一条' }))
    await harness.wait()
    expect(startCalls(harness.trace)).toHaveLength(1)
    expect(startCalls(harness.trace)[0]!.messageIds).toEqual(['om-a'])
  })

  test('stranger / claim code / /help never start (结构性零表情)', async () => {
    let claims = 0
    const deps = makeDeps({ frontDesk: async () => ({ kind: 'unavailable' }) })
    // An UNCLAIMED channel: any sender's code-shaped text hits the claim
    // branch (before routeOwnerMessage — structurally before any begin).
    deps.getOwnerIds = mock(async () => [])
    deps.redeemClaimCode = mock(async () => { claims += 1; return true })
    const harness = await makeGateway(deps)
    // Stranger path (claimed channel, owners exist): plain text = stranger.
    await harness.handle(makeMsg({ messageId: 'om-s1', senderId: 'stranger', text: '你好' }))
    await harness.wait()
    expect(startCalls(harness.trace)).toHaveLength(0)
    // Claim path (unclaimed channel): a 6-digit code redeems, zero starts.
    await harness.handle(makeMsg({ messageId: 'om-s2', senderId: 'stranger', text: '123456' }))
    await harness.wait()
    expect(claims).toBe(1)
    expect(startCalls(harness.trace)).toHaveLength(0)
    // Slash path: /help is consumed by the command layer, zero starts.
    await harness.handle(makeMsg({ messageId: 'om-s3', text: '/help' }))
    await harness.wait()
    expect(startCalls(harness.trace)).toHaveLength(0)
  })
})

describe('gateway feedback — trigger 4 (front desk, r2 truth table)', () => {
  test('replied + replySent (问句即回应) settles replied; unavailable settles replied too', async () => {
    const harness = await makeGateway(makeDeps({
      frontDesk: async () => ({ kind: 'replied', reply: { text: '放到哪儿？' }, dispatched: false }),
    }))
    await harness.handle(makeMsg({ messageId: 'om-q', text: '写周报' }))
    await harness.wait()
    const finishes = finishCalls(harness.trace)
    expect(finishes).toHaveLength(1)
    expect(finishes[0]!.outcome).toEqual({ kind: 'replied' })
    // The ask line was sent by the controller (the fake skips the actual
    // platform send for replies — the decision is what matters here).
  })

  test('dispatched:true keeps the token: complete settles AFTER the reply send (FEED-01 order)', async () => {
    const fdCalls: FrontDeskCall[] = []
    const harness = await makeGateway(makeDeps({
      frontDesk: landingDesk(fdCalls, async () => ({ kind: 'replied', landedSessionId: 's1', dispatched: true })),
    }))
    await harness.handle(makeMsg({ messageId: 'om-1', text: '查一下运费' }))
    await harness.wait()
    // Bound, armed, nothing settled yet.
    expect(finishCalls(harness.trace)).toHaveLength(0)
    // The turn replies, then completes — the marks must clear AFTER the send.
    harness.dispatch({ type: 'text_complete', sessionId: 's1', text: '运费九折。', isIntermediate: false })
    harness.dispatch({ type: 'complete', sessionId: 's1' })
    await harness.wait()
    const finishes = finishCalls(harness.trace)
    expect(finishes).toHaveLength(1)
    expect(finishes[0]!.outcome).toEqual({ kind: 'succeeded' })
    const sendIdx = harness.trace.findIndex(e => e.kind === 'send')
    const finishIdx = harness.trace.findIndex(e => e.kind === 'finish')
    expect(sendIdx).toBeGreaterThanOrEqual(0)
    expect(finishIdx).toBeGreaterThan(sendIdx)
    expect(harness.gateway.deliveryRoutesFor('s1')).toHaveLength(0)
  })

  test('dispatched:true + replySent:true clears the marks NOW; the token still settles at complete', async () => {
    const fdCalls: FrontDeskCall[] = []
    const harness = await makeGateway(makeDeps({
      frontDesk: landingDesk(fdCalls, async () => ({ kind: 'replied', landedSessionId: 's1', dispatched: true, replySent: true })),
    }))
    await harness.handle(makeMsg({ messageId: 'om-1', text: '查一下运费' }))
    await harness.wait()
    // Immediate mark clear (问句即回应 — FEED-10)…
    expect(finishCalls(harness.trace)).toHaveLength(1)
    expect(finishCalls(harness.trace)[0]!.outcome).toEqual({ kind: 'replied' })
    // …but the token survived: the eventual complete settles it once more.
    harness.dispatch({ type: 'complete', sessionId: 's1' })
    await harness.wait()
    expect(finishCalls(harness.trace)).toHaveLength(2)
  })

  test('dispatched:false (新开一个 with empty text) settles immediately — no stranded marks', async () => {
    const harness = await makeGateway(makeDeps({
      frontDesk: async (_msg, ctx) => {
        // Production landNewSession DOES call onLanded even when nothing is
        // dispatched (the landing is real; only the dispatch is empty).
        ctx.onLanded?.('s-new')
        return { kind: 'replied', landedSessionId: 's-new', dispatched: false }
      },
    }))
    await harness.handle(makeMsg({ messageId: 'om-1', text: '新开一个' }))
    await harness.wait()
    expect(finishCalls(harness.trace)).toHaveLength(1)
    expect(finishCalls(harness.trace)[0]!.outcome).toEqual({ kind: 'replied' })
    harness.dispatch({ type: 'complete', sessionId: 's-new' })
    await harness.wait()
    expect(finishCalls(harness.trace)).toHaveLength(1)
  })

  test('老形状 (pre-dispatched front desk) settles — no regression strand', async () => {
    const harness = await makeGateway(makeDeps({
      frontDesk: async () => ({ kind: 'replied', landedSessionId: 's1' }),
    }))
    await harness.handle(makeMsg({ messageId: 'om-1', text: 'hello' }))
    await harness.wait()
    expect(finishCalls(harness.trace)).toHaveLength(1)
    expect(finishCalls(harness.trace)[0]!.outcome).toEqual({ kind: 'replied' })
  })

  test('targetUnavailable replies and settles replied', async () => {
    const harness = await makeGateway(makeDeps({
      frontDesk: async () => ({ kind: 'unavailable' }),
    }))
    await harness.handle(makeMsg({ messageId: 'om-1', text: 'hello' }))
    await harness.wait()
    expect(sends(harness.trace).some(s => s.text.length > 0)).toBe(true)
    expect(finishCalls(harness.trace)[0]!.outcome).toEqual({ kind: 'replied' })
  })
})

describe('gateway feedback — failures + retry', () => {
  async function failedTurn(opts: { withTrailingComplete?: boolean } = {}) {
    const fdCalls: FrontDeskCall[] = []
    const harness = await makeGateway(makeDeps({
      frontDesk: landingDesk(fdCalls, async () => ({ kind: 'replied', landedSessionId: 's1', dispatched: true })),
    }))
    await harness.handle(makeMsg({ messageId: 'om-1', text: '原文消息', senderId: OWNER }))
    await harness.wait()
    harness.dispatch({ type: 'error', sessionId: 's1', error: 'fetch failed' })
    await harness.wait()
    if (opts.withTrailingComplete) {
      harness.dispatch({ type: 'complete', sessionId: 's1' })
      await harness.wait()
    }
    return harness
  }

  test('network failure: plain line WITH the retry hint; finish failed (CrossMark) before the trailing complete', async () => {
    const harness = await failedTurn({ withTrailingComplete: true })
    const humanLine = sends(harness.trace).find(s => s.text.includes(i18n.t('messaging.feedback.fail.network')))
    expect(humanLine).toBeDefined()
    expect(humanLine!.text).toContain(i18n.t('messaging.feedback.retryHint', { word: i18n.t('messaging.feedback.retryWord') }))
    const failed = finishCalls(harness.trace).filter(f => f.outcome.kind === 'failed')
    expect(failed).toHaveLength(1)
    // The trailing complete did NOT flip the outcome (CrossMark 仍在).
    expect(finishCalls(harness.trace).filter(f => f.outcome.kind === 'succeeded')).toHaveLength(0)
  })

  test('billing typed_error: quota line WITHOUT any retry hint or word', async () => {
    const fdCalls: FrontDeskCall[] = []
    const harness = await makeGateway(makeDeps({
      frontDesk: landingDesk(fdCalls, async () => ({ kind: 'replied', landedSessionId: 's1', dispatched: true })),
    }))
    await harness.handle(makeMsg({ messageId: 'om-1', text: '写周报' }))
    await harness.wait()
    harness.dispatch({ type: 'typed_error', sessionId: 's1', error: { code: 'billing_error', title: '', message: '' } })
    await harness.wait()
    const humanLine = sends(harness.trace).find(s => s.text.includes(i18n.t('messaging.feedback.fail.quota')))
    expect(humanLine).toBeDefined()
    expect(humanLine!.text).not.toContain(i18n.t('messaging.feedback.retryWord'))
    expect(humanLine!.text).not.toContain(i18n.t('messaging.feedback.retryHint').replace('{{word}}', ''))
  })

  test('回「重试」re-sends the original text into the same session + re-registers the route; its own complete settles', async () => {
    const harness = await failedTurn()
    await harness.handle(makeMsg({ messageId: 'om-r', text: '重试' }))
    await harness.wait()
    // The retry turn ran: the ORIGINAL text went into the SAME session.
    const sessionTexts = harness.trace
      .filter(e => e.kind === 'sessionMessage')
      .map(e => (e as Extract<TraceEntry, { kind: 'sessionMessage' }>).text)
    expect(sessionTexts).toContain('原文消息')
    // The delivery route was re-registered BEFORE the turn (reply has a home).
    expect(harness.gateway.deliveryRoutesFor('s1')).toHaveLength(1)
    // The retry turn's own feedback: a fresh start on the ORIGINAL message ids.
    const starts = startCalls(harness.trace)
    expect(starts.length).toBeGreaterThanOrEqual(2)
    expect(starts.at(-1)!.messageIds).toEqual(['om-1'])
    // Its complete settles (a retry turn that succeeds clears the marks).
    harness.dispatch({ type: 'complete', sessionId: 's1' })
    await harness.wait()
    expect(finishCalls(harness.trace).at(-1)!.outcome).toEqual({ kind: 'succeeded' })
  })

  test('error → complete →「重试」三步序命中（尾随 complete 不清记录）', async () => {
    const harness = await failedTurn({ withTrailingComplete: true })
    await harness.handle(makeMsg({ messageId: 'om-r', text: '重试' }))
    await harness.wait()
    const sessionTexts = harness.trace
      .filter(e => e.kind === 'sessionMessage')
      .map(e => (e as Extract<TraceEntry, { kind: 'sessionMessage' }>).text)
    expect(sessionTexts).toContain('原文消息')
  })

  test('回合进行中的「重试」is NOT swallowed — it routes as an ordinary message', async () => {
    const fdCalls: FrontDeskCall[] = []
    const harness = await makeGateway(makeDeps({
      frontDesk: landingDesk(fdCalls, async () => ({ kind: 'replied', landedSessionId: 's1', dispatched: true })),
    }))
    await harness.handle(makeMsg({ messageId: 'om-1', text: '查一下运费' }))
    await harness.wait()
    await harness.handle(makeMsg({ messageId: 'om-2', text: '重试' }))
    await harness.wait()
    // The in-flight token means no record exists — the word reached the front
    // desk as an ordinary message (and no synthetic resend happened).
    expect(fdCalls.at(-1)?.text).toBe('重试')
    const sessionTexts = harness.trace
      .filter(e => e.kind === 'sessionMessage')
      .map(e => (e as Extract<TraceEntry, { kind: 'sessionMessage' }>).text)
    expect(sessionTexts).not.toContain('原文消息')
  })

  test('无记录的「重试」falls through to the front desk like any message', async () => {
    const fdCalls: FrontDeskCall[] = []
    const harness = await makeGateway(makeDeps({
      frontDesk: landingDesk(fdCalls, async () => ({ kind: 'unavailable' })),
    }))
    await harness.handle(makeMsg({ messageId: 'om-1', text: '重试' }))
    await harness.wait()
    expect(fdCalls.at(-1)?.text).toBe('重试')
    expect(finishCalls(harness.trace)[0]!.outcome).toEqual({ kind: 'replied' })
  })

  test('sendToSession failure speaks the human line (generic family + retry hint); raw English only when unmanaged', async () => {
    const harness = await makeGateway(makeDeps({ resolveTarget: 's-legacy' }), {
      sendMessageThrows: new Error('session store unavailable'),
    })
    await harness.handle(makeMsg({ messageId: 'om-1', text: '帮我看看' }))
    await harness.wait()
    const humanLine = sends(harness.trace).find(s => s.text.includes(i18n.t('messaging.feedback.fail.generic')))
    expect(humanLine).toBeDefined()
    expect(humanLine!.text).toContain(i18n.t('messaging.feedback.retryHint', { word: i18n.t('messaging.feedback.retryWord') }))
    // Token settled — no nudge, no lingering marks.
    expect(finishCalls(harness.trace).filter(f => f.outcome.kind === 'failed')).toHaveLength(1)
  })

  test('非托管平台 keeps the legacy `❌ 原文` (renderer pin preserved)', async () => {
    const harness = await makeGateway(makeDeps({ managed: false }))
    // Bind the channel legacy-style and route a message into the session.
    harness.gateway.getBindingStore().bind(WS, 's-tg', 'wecom', CHANNEL)
    await harness.handle(makeMsg({ messageId: 'om-1', text: 'hello' }))
    await harness.wait()
    expect(harness.trace.some(e => e.kind === 'sessionMessage')).toBe(true)
    // A failure event fans out through the binding — the presenter declines
    // (unmanaged) and the renderer sends the raw ❌ line.
    harness.dispatch({ type: 'error', sessionId: 's-tg', error: 'fetch failed' })
    await harness.wait()
    expect(sends(harness.trace).some(s => s.text.startsWith('❌') && s.text.includes('fetch failed'))).toBe(true)
    expect(startCalls(harness.trace)).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// POO-665 — the merge layer's feedback contract (P1-3): every original
// message of a batch carries its own mark, ALL of them settle at the batch
// turn's first terminal event; slash messages never begin (零表情), even
// though the merge layer now sees them as exempt single batches.
// ---------------------------------------------------------------------------

describe('gateway feedback — merged batches (POO-665 P1-3)', () => {
  test('批次三条 → 三个 token 随首个 complete 一起结算', async () => {
    const fdCalls: FrontDeskCall[] = []
    const harness = await makeGateway(makeDeps({
      frontDesk: landingDesk(fdCalls, async () => ({ kind: 'replied', landedSessionId: 's1', dispatched: true })),
    }))
    // Same sender, quick succession → ONE merged batch (1s silence window).
    // The burst rides rawHandle (no drain between messages), then ONE drain.
    await harness.rawHandle(makeMsg({ messageId: 'om-b1', text: '第一条' }))
    await harness.rawHandle(makeMsg({ messageId: 'om-b2', text: '第二条' }))
    await harness.rawHandle(makeMsg({ messageId: 'om-b3', text: '第三条' }))
    await harness.gateway.drainInboundMerge()
    await harness.wait()
    // One batch reached the front desk (text joined); THREE marks armed
    // (原始消息到达即贴表情, one per raw message).
    expect(fdCalls).toHaveLength(1)
    expect(fdCalls[0]!.text).toBe('第一条\n第二条\n第三条')
    const starts = startCalls(harness.trace)
    expect(starts).toHaveLength(3)
    // The landing bound ALL three tokens (dispatched:true → onLanded) —
    // the batch turn's complete settles every one of them at once.
    harness.dispatch({ type: 'complete', sessionId: 's1' })
    await harness.wait()
    const finishes = finishCalls(harness.trace)
    expect(finishes).toHaveLength(3)
    expect(finishes.flatMap(f => f.messageIds).sort()).toEqual(['om-b1', 'om-b2', 'om-b3'])
    for (const finish of finishes) {
      expect(finish.outcome).toEqual({ kind: 'succeeded' })
    }
  })

  test('斜杠消息零 begin（直通派发也不贴表情）', async () => {
    const harness = await makeGateway(makeDeps({ resolveTarget: 's-cmd' }))
    await harness.handle(makeMsg({ messageId: 'om-cmd', text: '/help' }))
    await harness.wait()
    expect(startCalls(harness.trace)).toHaveLength(0)
    expect(finishCalls(harness.trace)).toHaveLength(0)
  })
})
