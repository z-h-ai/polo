import { describe, expect, test } from 'bun:test'
import { INSUFFICIENT_CREDIT_ERROR_CODES, IN_FLIGHT_LIMIT_ERROR_CODES, isInsufficientCreditCode, isInFlightLimitCode } from '../insufficient-credit-codes'

describe('isInsufficientCreditCode', () => {
  test('classifies every admin/gateway blocked-balance dialect', () => {
    for (const code of INSUFFICIENT_CREDIT_ERROR_CODES) expect(isInsufficientCreditCode(code)).toBe(true)
    expect(isInsufficientCreditCode('quota_exhausted')).toBe(true)
    expect(isInsufficientCreditCode('budget_exhausted')).toBe(true)
  })

  test('does not absorb unrelated billing failures', () => {
    for (const code of [undefined, null, '', 'kb_service_unavailable', 'rate_limited', 'server_error']) {
      expect(isInsufficientCreditCode(code as never)).toBe(false)
    }
  })

  test('POO-239: the in-flight ceiling is a separate definitive class, never an insufficient-credit dialect', () => {
    for (const code of IN_FLIGHT_LIMIT_ERROR_CODES) {
      expect(isInFlightLimitCode(code)).toBe(true)
      expect(isInsufficientCreditCode(code)).toBe(false)
    }
    for (const code of [undefined, null, '', 'insufficient_credit', 'POLO_IN_FLIGHT_LIMIT']) {
      expect(isInFlightLimitCode(code as never)).toBe(false)
    }
  })
})
