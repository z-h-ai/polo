import { describe, expect, test } from 'bun:test'
import { AdminError } from '../types'
import {
  BILLING_RECOVERY_BATCH,
  BILLING_RECOVERY_CHANNEL_STEPS_MS,
  BILLING_RECOVERY_ENTRY_STEPS_MS,
  BillingChannelBackoff,
  BillingEntryBackoff,
  billingChannelKey,
  classifyBillingRecoveryError,
  isAdminAuthErrorCode,
} from '../billing-recovery'

describe('POO-256 classifyBillingRecoveryError', () => {
  test('400/422 → rejected (deterministic 4xx never retries as channel noise)', () => {
    expect(classifyBillingRecoveryError(new AdminError('bad body', 'VALIDATION_ERROR', { status: 400 }))).toBe('rejected')
    expect(classifyBillingRecoveryError(new AdminError('unprocessable', 'VALIDATION_ERROR', { status: 422 }))).toBe('rejected')
    expect(classifyBillingRecoveryError({ status: 400 })).toBe('rejected')
  })

  test('409 idempotency_conflict → conflict', () => {
    expect(classifyBillingRecoveryError(new AdminError('duplicate', 'idempotency_conflict', { status: 409 }))).toBe('conflict')
    expect(classifyBillingRecoveryError({ errorCode: 'idempotency_conflict' })).toBe('conflict')
  })

  test('401 and auth codes without status → channel', () => {
    expect(classifyBillingRecoveryError(new AdminError('expired', 'UNAUTHORIZED', { status: 401 }))).toBe('channel')
    expect(classifyBillingRecoveryError({ errorCode: 'TOKEN_REVOKED' })).toBe('channel')
    expect(classifyBillingRecoveryError({ errorCode: 'TOKEN_EXPIRED', status: undefined })).toBe('channel')
    for (const code of ['TOKEN_REVOKED', 'TOKEN_EXPIRED', 'UNAUTHORIZED', 'INVALID_TOKEN']) {
      expect(isAdminAuthErrorCode(code, undefined)).toBe(true)
      expect(isAdminAuthErrorCode(code, 401)).toBe(true)
    }
    expect(isAdminAuthErrorCode('TOKEN_REVOKED', 403)).toBe(false)
    expect(isAdminAuthErrorCode('TOKEN_REVOKED', 500)).toBe(false)
    expect(isAdminAuthErrorCode(undefined, undefined)).toBe(false)
  })

  test('the injected isAdminAuthError callback forces channel classification', () => {
    const error = new Error('opaque auth failure')
    expect(classifyBillingRecoveryError(error)).toBe('channel')
    const marked = Object.assign(new Error('opaque'), { marker: true })
    expect(classifyBillingRecoveryError(marked, (candidate) => candidate === marked)).toBe('channel')
    expect(classifyBillingRecoveryError(new Error('plain'), () => false)).toBe('channel')
  })

  test('transport-level failures without status → channel (NETWORK_ERROR / TIMEOUT / unknown)', () => {
    expect(classifyBillingRecoveryError(new AdminError('offline', 'NETWORK_ERROR'))).toBe('channel')
    expect(classifyBillingRecoveryError(new AdminError('slow', 'TIMEOUT'))).toBe('channel')
    expect(classifyBillingRecoveryError(new Error('socket hang up'))).toBe('channel')
    expect(classifyBillingRecoveryError(undefined)).toBe('channel')
  })

  test('status-less session-lifecycle errors → channel (installationSession guard)', () => {
    // server-core admin.ts installationSession throws plain Errors without
    // status/errorCode on logout / account switch / origin change — channel by design.
    expect(classifyBillingRecoveryError(new Error('Original installation account is not the current trusted session'))).toBe('channel')
    expect(classifyBillingRecoveryError(new AdminError('x', 'NETWORK_ERROR'))).toBe('channel')
  })

  test('429/502/503/504 → channel', () => {
    for (const status of [429, 502, 503, 504]) {
      expect(classifyBillingRecoveryError(new AdminError('gateway', 'SERVER_ERROR', { status }))).toBe('channel')
    }
  })

  test('remaining statusful errors → entry (500 / 403 / 404 / 408 / non-conflict 409)', () => {
    expect(classifyBillingRecoveryError(new AdminError('boom', 'SERVER_ERROR', { status: 500 }))).toBe('entry')
    expect(classifyBillingRecoveryError(new AdminError('no', 'FORBIDDEN', { status: 403 }))).toBe('entry')
    expect(classifyBillingRecoveryError(new AdminError('gone', 'NOT_FOUND', { status: 404 }))).toBe('entry')
    expect(classifyBillingRecoveryError(new AdminError('late', 'TIMEOUT', { status: 408 }))).toBe('entry')
    expect(classifyBillingRecoveryError(new AdminError('limit', 'in_flight_limit', { status: 409 }))).toBe('entry')
  })
})

describe('POO-256 BillingChannelBackoff (account × origin cooldown)', () => {
  test('escalates 30s → 60s → 2m → 5m → 15m and caps at 15m', () => {
    const backoff = new BillingChannelBackoff()
    expect(backoff.isChannelOpen('ch', 0)).toBe(true)
    const steps = BILLING_RECOVERY_CHANNEL_STEPS_MS
    expect(steps).toEqual([30_000, 60_000, 120_000, 300_000, 900_000])
    let now = 0
    const expected = [30_000, 60_000, 120_000, 300_000, 900_000, 900_000, 900_000]
    for (const step of expected) {
      backoff.recordChannelFailure('ch', now)
      expect(backoff.isChannelOpen('ch', now + step - 1)).toBe(false)
      expect(backoff.isChannelOpen('ch', now + step)).toBe(true)
      now += step
    }
  })

  test('a larger details.retryAfter (seconds) wins over the escalation step', () => {
    const backoff = new BillingChannelBackoff()
    backoff.recordChannelFailure('ch', 0, new AdminError('limited', 'rate_limited', { status: 429, details: { retryAfter: 600 } }))
    expect(backoff.isChannelOpen('ch', 599_999)).toBe(false)
    expect(backoff.isChannelOpen('ch', 600_000)).toBe(true)
    // Smaller retryAfter never shortens the escalation step.
    backoff.recordChannelFailure('ch', 600_000, new AdminError('limited', 'rate_limited', { status: 429, details: { retryAfter: 5 } }))
    expect(backoff.isChannelOpen('ch', 600_000 + 29_999)).toBe(false)
    expect(backoff.isChannelOpen('ch', 600_000 + 60_000)).toBe(true)
  })

  test('per-channel isolation, success resets, clearAll clears everything', () => {
    const backoff = new BillingChannelBackoff()
    backoff.recordChannelFailure('a', 0)
    expect(backoff.isChannelOpen('b', 0)).toBe(true)
    backoff.recordSuccess('a')
    expect(backoff.isChannelOpen('a', 0)).toBe(true)
    backoff.recordChannelFailure('a', 0)
    backoff.recordChannelFailure('b', 0)
    backoff.clearAll()
    expect(backoff.isChannelOpen('a', 0)).toBe(true)
    expect(backoff.isChannelOpen('b', 0)).toBe(true)
  })

  test('channel keys separate account × origin pairs', () => {
    expect(billingChannelKey('a', 'https://x.example')).not.toBe(billingChannelKey('a', 'https://y.example'))
    expect(billingChannelKey('a', 'https://x.example')).not.toBe(billingChannelKey('b', 'https://x.example'))
    expect(billingChannelKey('a', 'https://x.example')).toBe(billingChannelKey('a', 'https://x.example'))
  })
})

describe('POO-256 BillingEntryBackoff (per entry.key)', () => {
  test('escalates 30s → 1m → 2m → 5m → 15m → 30m → 1h and caps at 1h', () => {
    const backoff = new BillingEntryBackoff()
    expect(BILLING_RECOVERY_ENTRY_STEPS_MS).toEqual([30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000, 3_600_000])
    expect(backoff.isDue('e', 0)).toBe(true)
    let now = 0
    for (const step of [...BILLING_RECOVERY_ENTRY_STEPS_MS, 3_600_000, 3_600_000]) {
      backoff.recordEntryFailure('e', now)
      expect(backoff.isDue('e', now + step - 1)).toBe(false)
      expect(backoff.isDue('e', now + step)).toBe(true)
      now += step
    }
  })

  test('per-entry isolation, clear and clearAll', () => {
    const backoff = new BillingEntryBackoff()
    backoff.recordEntryFailure('a', 0)
    expect(backoff.isDue('b', 0)).toBe(true)
    backoff.recordEntryFailure('b', 0)
    backoff.clear('a')
    expect(backoff.isDue('a', 0)).toBe(true)
    expect(backoff.isDue('b', 0)).toBe(false)
    backoff.clearAll()
    expect(backoff.isDue('b', 0)).toBe(true)
  })

  test('batch size stays 32', () => {
    expect(BILLING_RECOVERY_BATCH).toBe(32)
  })
})
