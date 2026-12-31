/**
 * POO-665 U1 — the inbound merge layer against a MANUAL clock scheduler
 * (bun test does not pump real timers; 假时钟纪律). Pins:
 * silence reset / flush-on-time; two near-simultaneous messages merge with
 * '\n'-joined text; single messages are batches too; the message/char caps
 * flush immediately; image-then-text rides the 10s pair window and flips
 * back to 1s once text arrives; image-only dispatches alone at the deadline;
 * different senders never merge; slash/number/retry/gesture bypass (and
 * flush the pending batch first); the host predicate ORs in; a dispatch
 * failure never escapes push; composeBatchMessage takes the LAST quote.
 */
import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_MERGE_CONFIG,
  InboundMergeLayer,
  composeBatchMessage,
  isMergeExemptBuiltIn,
  MERGE_IMAGE_PAIR_WAIT_MS,
  MERGE_MAX_CHARS,
  MERGE_MAX_MESSAGES,
  MERGE_SILENCE_MS,
  type MergeScheduler,
} from '../inbound-merge'
import type { IncomingMessage } from '../types'

/** Manual clock: tests fire scheduled callbacks explicitly. */
function makeManualScheduler(): MergeScheduler & { fire(): number; advance(ms: number): number } {
  let now = 1_000_000
  let scheduled: Array<{ at: number; fn: () => void }> = []
  const scheduler: MergeScheduler = {
    set(fn, ms) {
      const entry = { at: now + ms, fn }
      scheduled.push(entry)
      return entry
    },
    clear(handle) {
      scheduled = scheduled.filter((entry) => entry !== handle)
    },
    now: () => now,
  }
  return {
    ...scheduler,
    fire() {
      if (scheduled.length === 0) return now
      scheduled.sort((a, b) => a.at - b.at)
      const next = scheduled.shift()!
      now = next.at
      next.fn()
      return now
    },
    advance(ms: number) {
      const target = now + ms
      while (scheduled.some((entry) => entry.at <= target)) {
        this.fire()
      }
      now = target
      return now
    },
  }
}

function makeMsg(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    platform: 'lark',
    channelId: 'ou_owner',
    messageId: `om_${Math.random().toString(36).slice(2, 8)}`,
    senderId: 'ou_owner',
    text: '',
    timestamp: Date.now(),
    raw: {},
    ...overrides,
  }
}

interface Harness {
  layer: InboundMergeLayer
  clock: ReturnType<typeof makeManualScheduler>
  dispatched: IncomingMessage[]
  push(msg: IncomingMessage): Promise<void>
  drain(): Promise<void>
  /** push + drain: deterministic for the immediate-dispatch paths. */
  pushAndDrain(msg: IncomingMessage): Promise<void>
}

function makeLayer(input: {
  config?: Partial<typeof DEFAULT_MERGE_CONFIG>
  isMergeExempt?: (text: string) => boolean
  failDispatch?: boolean
} = {}): Harness {
  const clock = makeManualScheduler()
  const dispatched: IncomingMessage[] = []
  const layer = new InboundMergeLayer({
    scheduler: clock,
    ...(input.config ? { config: input.config } : {}),
    ...(input.isMergeExempt ? { isMergeExempt: input.isMergeExempt } : {}),
    log: { info: () => {}, warn: () => {}, error: () => {}, child: () => {
      throw new Error('unused')
    } },
    dispatch: async (msg) => {
      if (input.failDispatch) throw new Error('dispatch boom')
      dispatched.push(msg)
    },
  })
  return {
    layer,
    clock,
    dispatched,
    push: (msg) => layer.push(msg),
    drain: () => layer.drain(),
    pushAndDrain: async (msg) => {
      await layer.push(msg)
      await layer.drain()
    },
  }
}

describe('inbound merge layer (POO-665 U1)', () => {
  test('single message waits the silence window, then dispatches as a ONE-message batch', async () => {
    const h = makeLayer()
    await h.push(makeMsg({ messageId: 'om_1', text: '帮我看一下' }))
    expect(h.dispatched).toHaveLength(0)
    expect(h.layer.pendingKeys()).toHaveLength(1)
    h.clock.advance(MERGE_SILENCE_MS + 1)
    await h.drain()
    expect(h.dispatched).toHaveLength(1)
    expect(h.dispatched[0]!.text).toBe('帮我看一下')
    expect(h.dispatched[0]!.merged).toEqual({ batchId: 'om_1', messageIds: ['om_1'] })
  })

  test('two messages within the window merge: text joins with \\n, messageIds in arrival order, timer RESETS per arrival', async () => {
    const h = makeLayer()
    await h.push(makeMsg({ messageId: 'om_1', text: '帮我把这段话翻译成英文' }))
    h.clock.advance(600)
    await h.push(makeMsg({ messageId: 'om_2', text: '顺便看看今天的天气' }))
    // The reset means the FIRST window's deadline (t=1000) passed with no dispatch.
    h.clock.advance(600) // t=1200 relative — 600ms after the second arrival
    expect(h.dispatched).toHaveLength(0)
    h.clock.advance(400) // full silence past the second arrival
    await h.drain()
    expect(h.dispatched).toHaveLength(1)
    expect(h.dispatched[0]!.text).toBe('帮我把这段话翻译成英文\n顺便看看今天的天气')
    expect(h.dispatched[0]!.merged).toEqual({ batchId: 'om_2', messageIds: ['om_1', 'om_2'] })
    // Batch head fields come from the LAST message.
    expect(h.dispatched[0]!.messageId).toBe('om_2')
  })

  test('message cap: the 5th message flushes immediately, the 6th starts a fresh batch', async () => {
    const h = makeLayer({ config: { maxMessages: MERGE_MAX_MESSAGES } })
    for (let i = 1; i <= 4; i += 1) {
      await h.push(makeMsg({ messageId: `om_${i}`, text: `第${i}条` }))
    }
    expect(h.dispatched).toHaveLength(0)
    await h.push(makeMsg({ messageId: 'om_5', text: '第五条' }))
    await h.drain()
    expect(h.dispatched).toHaveLength(1)
    expect(h.dispatched[0]!.merged?.messageIds).toHaveLength(5)
    expect(h.layer.pendingKeys()).toHaveLength(0)

    await h.push(makeMsg({ messageId: 'om_6', text: '第六条' }))
    expect(h.dispatched).toHaveLength(1)
    h.clock.advance(MERGE_SILENCE_MS + 1)
    await h.drain()
    expect(h.dispatched).toHaveLength(2)
    expect(h.dispatched[1]!.merged?.messageIds).toEqual(['om_6'])
  })

  test('char cap: accumulated text ≥ 4000 chars flushes immediately', async () => {
    const h = makeLayer()
    await h.push(makeMsg({ messageId: 'om_1', text: 'a'.repeat(2500) }))
    expect(h.dispatched).toHaveLength(0)
    await h.push(makeMsg({ messageId: 'om_2', text: 'b'.repeat(1500) }))
    await h.drain()
    expect(h.dispatched).toHaveLength(1)
    expect(h.dispatched[0]!.merged?.messageIds).toEqual(['om_1', 'om_2'])
  })

  test('image first, no text → 10s pair window; text within it merges and the wait flips back to silence', async () => {
    const h = makeLayer()
    await h.push(makeMsg({ messageId: 'om_1', text: '', attachments: [{ type: 'photo', fileId: 'img_1' }] }))
    h.clock.advance(MERGE_SILENCE_MS + 1)
    expect(h.dispatched).toHaveLength(0) // pair window, NOT the 1s window
    h.clock.advance(MERGE_IMAGE_PAIR_WAIT_MS - MERGE_SILENCE_MS - 2) // just under 10s total
    await h.push(makeMsg({ messageId: 'om_2', text: '帮我把这张表整理成文档' }))
    // Text arrived → silence timing from the TEXT arrival.
    h.clock.advance(MERGE_SILENCE_MS + 1)
    await h.drain()
    expect(h.dispatched).toHaveLength(1)
    expect(h.dispatched[0]!.text).toBe('帮我把这张表整理成文档')
    expect(h.dispatched[0]!.attachments?.map((a) => a.fileId)).toEqual(['img_1'])
    expect(h.dispatched[0]!.merged?.messageIds).toEqual(['om_1', 'om_2'])
  })

  test('image only, no caption → dispatches alone when the pair window closes', async () => {
    const h = makeLayer()
    await h.push(makeMsg({ messageId: 'om_1', text: '', attachments: [{ type: 'photo', fileId: 'img_1' }] }))
    h.clock.advance(MERGE_IMAGE_PAIR_WAIT_MS + 1)
    await h.drain()
    expect(h.dispatched).toHaveLength(1)
    expect(h.dispatched[0]!.merged?.messageIds).toEqual(['om_1'])
    expect(h.dispatched[0]!.text).toBe('')
  })

  test('an unsupported attachment (voice) does NOT arm the pair window — silence timing applies', async () => {
    const h = makeLayer()
    await h.push(makeMsg({ messageId: 'om_1', text: '', attachments: [{ type: 'voice', fileId: 'v_1', error: 'unsupported' }] }))
    h.clock.advance(MERGE_SILENCE_MS + 1)
    await h.drain()
    expect(h.dispatched).toHaveLength(1)
    expect(h.dispatched[0]!.attachments?.[0]!.type).toBe('voice')
  })

  test('different senders never merge (红线); different channels neither', async () => {
    const h = makeLayer()
    await h.push(makeMsg({ messageId: 'om_1', senderId: 'ou_a', text: 'A 的话' }))
    await h.push(makeMsg({ messageId: 'om_2', senderId: 'ou_b', text: 'B 的话' }))
    h.clock.advance(MERGE_SILENCE_MS + 1)
    await h.drain()
    expect(h.dispatched).toHaveLength(2)
    expect(h.dispatched.map((m) => m.text).sort()).toEqual(['A 的话', 'B 的话'])
  })

  test('slash command bypasses the window AND flushes the pending batch first', async () => {
    const h = makeLayer()
    await h.push(makeMsg({ messageId: 'om_1', text: '先记一句' }))
    expect(h.layer.pendingKeys()).toHaveLength(1)
    await h.pushAndDrain(makeMsg({ messageId: 'om_2', text: '/new' }))
    expect(h.dispatched).toHaveLength(2)
    expect(h.dispatched[0]!.text).toBe('先记一句')
    expect(h.dispatched[0]!.merged?.messageIds).toEqual(['om_1'])
    expect(h.dispatched[1]!.text).toBe('/new')
    expect(h.dispatched[1]!.merged?.messageIds).toEqual(['om_2'])
    expect(h.layer.pendingKeys()).toHaveLength(0)
  })

  test('bare number, retry word, and a HOST gesture all bypass; the host predicate ORs with the built-ins', async () => {
    const h = makeLayer({ isMergeExempt: (text) => text.includes('继续刚才那个') })
    await h.push(makeMsg({ messageId: 'om_1', text: '正在说的' }))
    await h.pushAndDrain(makeMsg({ messageId: 'om_2', text: '3' }))
    await h.pushAndDrain(makeMsg({ messageId: 'om_3', text: '"重试"' }))
    await h.pushAndDrain(makeMsg({ messageId: 'om_4', text: 'retry' }))
    await h.pushAndDrain(makeMsg({ messageId: 'om_5', text: '继续刚才那个吧' }))
    await h.drain()
    // om_1 still waits its silence window; the four exempt ones dispatched at once.
    h.clock.advance(MERGE_SILENCE_MS + 1)
    await h.drain()
    const texts = h.dispatched.map((m) => m.text)
    expect(texts).toContain('正在说的')
    expect(texts).toContain('3')
    expect(texts).toContain('"重试"')
    expect(texts).toContain('retry')
    expect(texts).toContain('继续刚才那个吧')
    expect(h.layer.pendingKeys()).toHaveLength(0)
  })

  test('isMergeExemptBuiltIn: slash / bare number with trailing punct / seven-language retry words; ordinary text is not exempt', () => {
    expect(isMergeExemptBuiltIn('/new')).toBe(true)
    expect(isMergeExemptBuiltIn('  /pair 123456')).toBe(true)
    expect(isMergeExemptBuiltIn('3')).toBe(true)
    expect(isMergeExemptBuiltIn('3。')).toBe(true)
    expect(isMergeExemptBuiltIn('重试')).toBe(true)
    expect(isMergeExemptBuiltIn('"重试。"')).toBe(true)
    expect(isMergeExemptBuiltIn('Retry')).toBe(true)
    expect(isMergeExemptBuiltIn('nochmal')).toBe(true)
    // 「再试一次」 is a sentence, not the retry word (664's exact-match rule).
    expect(isMergeExemptBuiltIn('再试一次')).toBe(false)
    expect(isMergeExemptBuiltIn('12')).toBe(false)
    expect(isMergeExemptBuiltIn('帮我看一下')).toBe(false)
  })

  test('a dispatch failure never escapes push (merge_dispatch_failed path)', async () => {
    const h = makeLayer({ failDispatch: true })
    await h.push(makeMsg({ messageId: 'om_1', text: '正常入窗' }))
    h.clock.advance(MERGE_SILENCE_MS + 1)
    await h.drain() // resolves — the failed dispatch was absorbed
    await h.pushAndDrain(makeMsg({ messageId: 'om_2', text: '/new' }))
    expect(h.dispatched).toHaveLength(0)
  })

  test('composeBatchMessage: quote fields ride the LAST message that carried one', () => {
    const first = makeMsg({ messageId: 'om_1', text: '第一句', senderName: 'Alice' })
    const second = makeMsg({ messageId: 'om_2', text: '第二句', replyToMessageId: 'srv_q', quotedText: '被引的话' })
    const third = makeMsg({ messageId: 'om_3', text: '', attachments: [{ type: 'photo', fileId: 'img_x' }] })
    const merged = composeBatchMessage([first, second, third])
    expect(merged.text).toBe('第一句\n第二句')
    expect(merged.replyToMessageId).toBe('srv_q')
    expect(merged.quotedText).toBe('被引的话')
    expect(merged.messageId).toBe('om_3')
    expect(merged.attachments?.map((a) => a.fileId)).toEqual(['img_x'])
    expect(merged.merged).toEqual({ batchId: 'om_3', messageIds: ['om_1', 'om_2', 'om_3'] })
  })
})
