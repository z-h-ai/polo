/**
 * POO-513 U6 — OwnerClaimCodeStore unit tests (§4 U6 断言):
 *   - 一次性: a successful redeem consumes the code (同码再用拒);
 *   - 过期: past-TTL codes redeem as false (and peek clears them);
 *   - 限速: a second create within 5s throws CLAIM_CODE_RATE_LIMITED
 *     (the CLAIM_CODE handler falls back to peek);
 *   - peek 语义: live code → {code,expiresAt}; none/expired/redeemed → null;
 *   - 空间隔离: scopes never share codes or rate-limit budgets.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  CLAIM_CODE_CREATE_INTERVAL_MS,
  CLAIM_CODE_TTL_MS,
  OwnerClaimCodeStore,
  type ClaimCodeScope,
} from '../connectors/owner-claim-codes'

const SCOPE: ClaimCodeScope = { accountId: 'acc-a', productSpaceId: 'space-1', connectorId: 'wechat' }

let store: OwnerClaimCodeStore
let now = 1_700_000_000_000

beforeEach(() => {
  store = new OwnerClaimCodeStore(() => now)
})

afterEach(() => {
  store.clear()
})

describe('OwnerClaimCodeStore', () => {
  test('issues a 6-digit code with a 10-minute TTL', () => {
    const issued = store.createFor(SCOPE)
    expect(issued.code).toMatch(/^\d{6}$/)
    expect(issued.expiresAt - now).toBe(CLAIM_CODE_TTL_MS)
  })

  test('一次性: redeem consumes the code (同码再用拒)', () => {
    const { code } = store.createFor(SCOPE)
    expect(store.redeem(SCOPE, 'wx_sender', code)).toBe(true)
    expect(store.redeem(SCOPE, 'wx_sender', code)).toBe(false)
    expect(store.peekFor(SCOPE)).toBeNull()
  })

  test('wrong digits redeem false and leave the live code intact', () => {
    const { code } = store.createFor(SCOPE)
    expect(store.redeem(SCOPE, 'wx_sender', '000000')).toBe(false)
    expect(store.redeem(SCOPE, 'wx_sender', code)).toBe(true)
  })

  test('P2-3+N4: 同一发送者错满 5 次 → 现码作废 + 计数清零 + 作废旗标（重取新码后仍有完整预算）', () => {
    const { code } = store.createFor(SCOPE)
    // Four wrong presents from ONE sender: the live code SURVIVES.
    for (let i = 0; i < 4; i += 1) {
      expect(store.redeem(SCOPE, 'wx_guesser', '111111')).toBe(false)
    }
    expect(store.peekFor(SCOPE)?.code).toBe(code)
    // The 5th wrong present VOIDS the code and flags the scope.
    expect(store.redeem(SCOPE, 'wx_guesser', '222222')).toBe(false)
    expect(store.redeem(SCOPE, 'wx_guesser', code)).toBe(false)
    expect(store.peekFor(SCOPE)).toBeNull()
    expect(store.consumeVoidedFlag(SCOPE)).toBe(true)
    expect(store.consumeVoidedFlag(SCOPE)).toBe(false)
    // N4: the counter RESET with the void — the re-signed code gives the
    // SAME sender a full fresh budget (four wrongs survive, the fifth voids).
    now += CLAIM_CODE_CREATE_INTERVAL_MS + 1
    const fresh = store.createFor(SCOPE)
    for (let i = 0; i < 4; i += 1) {
      expect(store.redeem(SCOPE, 'wx_guesser', '555555')).toBe(false)
    }
    expect(store.peekFor(SCOPE)?.code).toBe(fresh.code)
    expect(store.redeem(SCOPE, 'wx_guesser', fresh.code)).toBe(true)
  })

  test('P2-3: 错误计数按发送者隔离（别人的错码不烧我的码）', () => {
    const { code } = store.createFor(SCOPE)
    for (let i = 0; i < 5; i += 1) {
      store.redeem(SCOPE, 'wx_guesser', '333333')
    }
    // The guesser voided the code for everyone (one live code per scope),
    // but the OTHER sender never accumulated attempts — a fresh code
    // redeems from them cleanly.
    expect(store.consumeVoidedFlag(SCOPE)).toBe(true)
    now += CLAIM_CODE_CREATE_INTERVAL_MS + 1
    const fresh = store.createFor(SCOPE)
    expect(store.redeem(SCOPE, 'wx_honest', '444444')).toBe(false)
    expect(store.redeem(SCOPE, 'wx_honest', fresh.code)).toBe(true)
  })

  test('N4: 重签发即清计数（旧码攒的 4 次错误不连坐新码）', () => {
    // Four wrongs on code #1 (below the cap — no void, no reset).
    store.createFor(SCOPE)
    for (let i = 0; i < 4; i += 1) {
      store.redeem(SCOPE, 'wx_guesser', '000000')
    }
    // Re-sign: the fresh code starts EVERY sender at a clean budget.
    now += CLAIM_CODE_CREATE_INTERVAL_MS + 1
    const second = store.createFor(SCOPE)
    expect(store.redeem(SCOPE, 'wx_guesser', '111111')).toBe(false)
    expect(store.peekFor(SCOPE)?.code).toBe(second.code)
    expect(store.redeem(SCOPE, 'wx_guesser', second.code)).toBe(true)
  })

  test('过期: past-TTL codes redeem false; peek clears them', () => {
    const { code } = store.createFor(SCOPE)
    now += CLAIM_CODE_TTL_MS + 1
    expect(store.redeem(SCOPE, 'wx_sender', code)).toBe(false)
    expect(store.peekFor(SCOPE)).toBeNull()
    // Even re-issuing afterwards works (the expired entry was cleared).
    const fresh = store.createFor(SCOPE)
    expect(fresh.code).toMatch(/^\d{6}$/)
  })

  test('redeem with an empty sender is refused (a claim needs a sender)', () => {
    const { code } = store.createFor(SCOPE)
    expect(store.redeem(SCOPE, '', code)).toBe(false)
    expect(store.redeem(SCOPE, '   ', code)).toBe(false)
    expect(store.peekFor(SCOPE)).not.toBeNull()
  })

  test('限速: a second create within 5s throws CLAIM_CODE_RATE_LIMITED; after the window it succeeds', () => {
    store.createFor(SCOPE)
    expect(() => store.createFor(SCOPE)).toThrow('CLAIM_CODE_RATE_LIMITED')
    now += CLAIM_CODE_CREATE_INTERVAL_MS + 1
    const second = store.createFor(SCOPE)
    expect(second.code).toMatch(/^\d{6}$/)
  })

  test('peek 语义: live code returned; none → null; consumed → null', () => {
    expect(store.peekFor(SCOPE)).toBeNull()
    const { code, expiresAt } = store.createFor(SCOPE)
    expect(store.peekFor(SCOPE)).toEqual({ code, expiresAt })
    store.redeem(SCOPE, 'wx_sender', code)
    expect(store.peekFor(SCOPE)).toBeNull()
  })

  test('空间隔离: another account/space/connector shares nothing', () => {
    const a = store.createFor(SCOPE)
    expect(() => store.createFor({ ...SCOPE, accountId: 'acc-b' })).not.toThrow()
    expect(() => store.createFor({ ...SCOPE, productSpaceId: 'space-2' })).not.toThrow()
    expect(() => store.createFor({ ...SCOPE, connectorId: 'feishu' })).not.toThrow()
    // Redeeming A's code against ANOTHER scope fails; against A it works.
    expect(store.redeem({ ...SCOPE, accountId: 'acc-b' }, 'wx_s', a.code)).toBe(false)
    expect(store.redeem(SCOPE, 'wx_s', a.code)).toBe(true)
  })
})
