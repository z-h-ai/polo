/**
 * OwnerGate unit tests (POO-513 U4, §4 U4 assertions):
 *   - owner → pass; @im.* suffix comparison on either side;
 *   - unclaimed + bare 6 digits / `/claim <6 digits>` → claim verdict;
 *   - claimed channel: the same code text from a NON-owner is stranger
 *     (二次无效 — a second claim is indistinguishable from a wrong code);
 *   - stranger cooldown: one fixed reply per sender per hour; the suffixed
 *     and bare forms of one id share the budget.
 * The gate itself never redeems, never routes — the gateway owns actions.
 */
import { describe, expect, it } from 'bun:test'
import {
  OwnerGate,
  StrangerReplyCooldown,
  parseClaimCodeText,
  senderIdMatches,
  stripImSuffix,
  type OwnerGateDeps,
} from '../owner-gate'
import type { IncomingMessage, PlatformType } from '../types'

function msg(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    platform: 'wechat',
    channelId: 'peer@im.wechat',
    messageId: 'm1',
    senderId: 'wx-stranger',
    text: 'hello',
    timestamp: Date.now(),
    raw: {},
    ...overrides,
  }
}

describe('claim-code text parsing', () => {
  it('accepts the bare 6-digit and /claim forms; nothing else', () => {
    expect(parseClaimCodeText('123456')).toBe('123456')
    expect(parseClaimCodeText('  123456  ')).toBe('123456')
    expect(parseClaimCodeText('/claim 654321')).toBe('654321')
    expect(parseClaimCodeText('/claim   111222')).toBe('111222')
    expect(parseClaimCodeText('12345')).toBeNull()
    expect(parseClaimCodeText('1234567')).toBeNull()
    expect(parseClaimCodeText('/claim 12a456')).toBeNull()
    expect(parseClaimCodeText('/claim')).toBeNull()
    expect(parseClaimCodeText('hello 123456')).toBeNull()
    expect(parseClaimCodeText('')).toBeNull()
  })
})

describe('owner-id comparison (@im.* suffix tolerance)', () => {
  it('matches verbatim and with the @im.* suffix stripped on either side', () => {
    expect(senderIdMatches('wx_a', 'wx_a')).toBe(true)
    expect(senderIdMatches('wx_a@im.wechat', 'wx_a')).toBe(true)
    expect(senderIdMatches('wx_a', 'wx_a@im.wechat')).toBe(true)
    expect(senderIdMatches('wx_a@im.wechat', 'wx_a@im.wechat')).toBe(true)
    expect(senderIdMatches('wx_a@im.wechat', 'wx_b')).toBe(false)
    expect(senderIdMatches('wx_a', 'wx_b')).toBe(false)
    expect(senderIdMatches('wx_a', 'wx_a@im.other')).toBe(true)
    expect(stripImSuffix('wx_a@im.wechat')).toBe('wx_a')
    expect(stripImSuffix('wx_a')).toBe('wx_a')
    expect(stripImSuffix('a@im.wechat@im.bot')).toBe('a@im.wechat@im.bot'.replace(/@im\.[^.]+$/, ''))
  })
})

describe('OwnerGate verdicts', () => {
  function makeDeps(owners: string[], redeemed: boolean): OwnerGateDeps & { redeemCalls: Array<string> } {
    const redeemCalls: Array<string> = []
    return {
      getOwnerIds: async () => owners,
      redeemClaimCode: async (_ws: string, _p: PlatformType, _senderId: string, code: string) => {
        redeemCalls.push(code)
        return redeemed
      },
      redeemCalls,
    }
  }

  it('owner → pass (verbatim and suffix-tolerant)', async () => {
    const gate = new OwnerGate()
    const deps = makeDeps(['ou_owner'], true)
    expect((await gate.verdict('ws', 'wechat', msg({ senderId: 'ou_owner' }), deps)).action).toBe('pass')
    expect((await gate.verdict('ws', 'wechat', msg({ senderId: 'ou_owner@im.wechat' }), deps)).action).toBe('pass')
    const suffixed = makeDeps(['ou_owner@im.wechat'], true)
    expect((await gate.verdict('ws', 'wechat', msg({ senderId: 'ou_owner' }), suffixed)).action).toBe('pass')
    expect(deps.redeemCalls).toHaveLength(0)
  })

  it('unclaimed + claim text → claim verdict with the parsed code (no redeem here)', async () => {
    const gate = new OwnerGate()
    const deps = makeDeps([], true)
    expect(await gate.verdict('ws', 'wechat', msg({ text: '246810' }), deps)).toEqual({ action: 'claim', code: '246810' })
    expect(await gate.verdict('ws', 'wechat', msg({ text: '/claim 135790' }), deps)).toEqual({ action: 'claim', code: '135790' })
    // The gate never redeems on its own — the gateway acts on the verdict.
    expect(deps.redeemCalls).toHaveLength(0)
  })

  it('claimed channel: a non-owner sending a code again is stranger (二次无效)', async () => {
    const gate = new OwnerGate()
    const deps = makeDeps(['ou_owner'], true)
    expect((await gate.verdict('ws', 'wechat', msg({ senderId: 'wx_other', text: '246810' }), deps)).action).toBe('stranger')
    // Even the OWNER sending a claim text is just pass — they're the owner.
    expect((await gate.verdict('ws', 'wechat', msg({ senderId: 'ou_owner', text: '246810' }), deps)).action).toBe('pass')
  })

  it('non-claim text on an unclaimed channel → stranger', async () => {
    const gate = new OwnerGate()
    const deps = makeDeps([], true)
    expect((await gate.verdict('ws', 'wechat', msg({ text: '/pair 123456' }), deps)).action).toBe('stranger')
    expect((await gate.verdict('ws', 'wechat', msg({ text: 'hi' }), deps)).action).toBe('stranger')
  })
})

describe('StrangerReplyCooldown (1h, per sender)', () => {
  it('first reply allowed, within the hour silent, after the hour allowed again', () => {
    const cooldown = new StrangerReplyCooldown()
    const t0 = 1_700_000_000_000
    expect(cooldown.shouldReply('wechat', 'wx_s', t0)).toBe(true)
    expect(cooldown.shouldReply('wechat', 'wx_s', t0 + 1000)).toBe(false)
    expect(cooldown.shouldReply('wechat', 'wx_s', t0 + 59 * 60 * 1000)).toBe(false)
    expect(cooldown.shouldReply('wechat', 'wx_s', t0 + 60 * 60 * 1000)).toBe(true)
  })

  it('is per sender and per platform; @im suffix forms share one budget', () => {
    const cooldown = new StrangerReplyCooldown()
    const t0 = 1_700_000_000_000
    expect(cooldown.shouldReply('wechat', 'wx_s', t0)).toBe(true)
    // A different sender replies independently.
    expect(cooldown.shouldReply('wechat', 'wx_t', t0)).toBe(true)
    // The suffixed form of the SAME id is the same budget (comparing rule parity).
    expect(cooldown.shouldReply('wechat', 'wx_s@im.wechat', t0 + 1000)).toBe(false)
    // Another platform has its own budget.
    expect(cooldown.shouldReply('lark', 'wx_s', t0 + 1000)).toBe(true)
  })
})
