import { describe, expect, test } from 'bun:test'
import { AdminError } from '../types'
import {
  BILLING_RECOVERY_BATCH,
  BILLING_RECOVERY_CHANNEL_STEPS_MS,
  BILLING_RECOVERY_ENTRY_JITTER_RATIO,
  BILLING_RECOVERY_ENTRY_STEPS_MS,
  BILLING_RECOVERY_MAX_NOT_FOUND_ATTEMPTS,
  BILLING_RECOVERY_PENDING_POLL_INTERVAL_MS,
  BillingChannelBackoff,
  BillingEntryBackoff,
  billingChannelKey,
  buildBillingQuarantineDiagEvent,
  classifyBillingRecoveryError,
  decideBillingNotFoundProbe,
  decideBillingRecoveryError,
  decideBillingRecoverySuccess,
  isAdminAuthErrorCode,
  isPendingPollDue,
  selectBillingRecoveryOperation,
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
    // Statusful errors must actually exercise the injected callback: a 403
    // alone classifies as `entry`, and only a returning callback flips it.
    expect(classifyBillingRecoveryError({ status: 403 }, () => true)).toBe('channel')
    expect(classifyBillingRecoveryError({ status: 403 }, () => false)).toBe('entry')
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

  test('remaining statusful errors → entry (500 / 403 / 408)', () => {
    expect(classifyBillingRecoveryError(new AdminError('boom', 'SERVER_ERROR', { status: 500 }))).toBe('entry')
    expect(classifyBillingRecoveryError(new AdminError('no', 'FORBIDDEN', { status: 403 }))).toBe('entry')
    expect(classifyBillingRecoveryError(new AdminError('late', 'TIMEOUT', { status: 408 }))).toBe('entry')
  })
})

describe('POO-247 BRC-01a classifyBillingRecoveryError (404 / non-conflict 409 / full matrix)', () => {
  test('404 → not_found; every non-conflict 409 → rejected; idempotency_conflict stays conflict', () => {
    expect(classifyBillingRecoveryError(new AdminError('gone', 'NOT_FOUND', { status: 404 }))).toBe('not_found')
    expect(classifyBillingRecoveryError({ status: 404 })).toBe('not_found')
    // Known union codes and duck-typed wire codes alike: only `idempotency_conflict` stays conflict.
    for (const code of ['in_flight_limit', 'run_finalized', 'state_conflict', 'unknown_conflict']) {
      expect(classifyBillingRecoveryError({ errorCode: code, status: 409 })).toBe('rejected')
    }
    expect(classifyBillingRecoveryError({ status: 409 })).toBe('rejected')
    expect(classifyBillingRecoveryError(new AdminError('duplicate', 'idempotency_conflict', { status: 409 }))).toBe('conflict')
    expect(classifyBillingRecoveryError({ errorCode: 'idempotency_conflict' })).toBe('conflict')
  })

  test('the full matrix: channel / rejected / conflict / not_found / entry stay disjoint', () => {
    const channel: Array<[string | undefined, number | undefined]> = [
      ['UNAUTHORIZED', 401], ['rate_limited', 429], ['BAD_GATEWAY', 502], ['SERVICE_UNAVAILABLE', 503], ['GATEWAY_TIMEOUT', 504], ['NETWORK_ERROR', undefined], ['TIMEOUT', undefined],
    ]
    for (const [code, status] of channel) {
      expect(classifyBillingRecoveryError({ errorCode: code, status })).toBe('channel')
    }
    expect(classifyBillingRecoveryError(new AdminError('offline', 'NETWORK_ERROR'))).toBe('channel')
    expect(classifyBillingRecoveryError(new Error('socket hang up'))).toBe('channel')
    expect(classifyBillingRecoveryError(undefined)).toBe('channel')
    for (const status of [400, 422, 409]) expect(classifyBillingRecoveryError({ status })).toBe('rejected')
    expect(classifyBillingRecoveryError({ errorCode: 'idempotency_conflict', status: 400 })).toBe('conflict')
    expect(classifyBillingRecoveryError({ status: 500 })).toBe('entry')
    expect(classifyBillingRecoveryError({ status: 403 })).toBe('entry')
    expect(classifyBillingRecoveryError({ status: 408 })).toBe('entry')
    expect(classifyBillingRecoveryError({ status: 404 })).toBe('not_found')
  })
})

describe('POO-247 BRC-01b BillingEntryBackoff jitter (±20%, injectable random)', () => {
  test('BILLING_RECOVERY_ENTRY_JITTER_RATIO is 0.2 and the zero-jitter random keeps exact steps', () => {
    expect(BILLING_RECOVERY_ENTRY_JITTER_RATIO).toBe(0.2)
    const backoff = new BillingEntryBackoff(() => 0.5)
    let now = 0
    for (const step of [...BILLING_RECOVERY_ENTRY_STEPS_MS, 3_600_000]) {
      backoff.recordEntryFailure('j', now)
      expect(backoff.isDue('j', now + step - 1)).toBe(false)
      expect(backoff.isDue('j', now + step)).toBe(true)
      now += step
    }
  })

  test('random=0 shortens a step by at most 20%', () => {
    const backoff = new BillingEntryBackoff(() => 0)
    backoff.recordEntryFailure('lo', 0)
    const step = BILLING_RECOVERY_ENTRY_STEPS_MS[0]!
    expect(backoff.isDue('lo', Math.round(step * 0.8) - 1)).toBe(false)
    expect(backoff.isDue('lo', Math.round(step * 0.8))).toBe(true)
  })

  test('random=1 lengthens a step by at most 20% and the cap stays 1h', () => {
    const backoff = new BillingEntryBackoff(() => 1)
    const now = 0
    for (let i = 0; i < BILLING_RECOVERY_ENTRY_STEPS_MS.length; i++) backoff.recordEntryFailure('hi', now)
    const lastStep = BILLING_RECOVERY_ENTRY_STEPS_MS[BILLING_RECOVERY_ENTRY_STEPS_MS.length - 1]!
    expect(Math.round(lastStep * 1.2)).toBeGreaterThan(3_600_000)
    expect(backoff.isDue('hi', now + 3_600_000 - 1)).toBe(false)
    expect(backoff.isDue('hi', now + 3_600_000)).toBe(true)
  })
})

describe('POO-247 BRC-02a shared decision functions (select / success)', () => {
  test('selectBillingRecoveryOperation: receipt → report; admission → inspect; pendingPoll NEVER reports', () => {
    expect(selectBillingRecoveryOperation({ hasReceipt: true }, 1_000)).toEqual({ action: 'run', operation: 'report' })
    expect(selectBillingRecoveryOperation({ hasReceipt: false }, 1_000)).toEqual({ action: 'run', operation: 'inspect' })
    expect(selectBillingRecoveryOperation({ hasReceipt: true, recovery: { pendingPoll: true, nextPollAt: 61_000 } }, 60_999))
      .toEqual({ action: 'wait', retryAt: 61_000 })
    expect(selectBillingRecoveryOperation({ hasReceipt: true, recovery: { pendingPoll: true, nextPollAt: 61_000 } }, 61_000))
      .toEqual({ action: 'run', operation: 'inspect' })
    // A pending receipt whose poll came due is inspected even though a receipt exists.
    expect(selectBillingRecoveryOperation({ hasReceipt: true, recovery: { pendingPoll: true, nextPollAt: 1_000 } }, 5_000))
      .toEqual({ action: 'run', operation: 'inspect' })
  })

  test('isPendingPollDue: entries without the marker are always due', () => {
    expect(isPendingPollDue(undefined, 0)).toBe(true)
    expect(isPendingPollDue({}, 0)).toBe(true)
    expect(isPendingPollDue({ pendingPoll: true, nextPollAt: 5_000 }, 4_999)).toBe(false)
    expect(isPendingPollDue({ pendingPoll: true, nextPollAt: 5_000 }, 5_000)).toBe(true)
    expect(isPendingPollDue({ pendingPoll: true }, 0)).toBe(true)
  })

  test('isPendingPollDue + selectBillingRecoveryOperation: a nextPollAt more than one interval ahead (clock rollback) is due, never stalled', () => {
    // The wall clock jumped backwards: `now` sits far before the persisted
    // `nextPollAt`. Within one interval the entry still waits; beyond it the
    // poll runs so a rolled-back clock can never park the GET forever.
    expect(isPendingPollDue({ pendingPoll: true, nextPollAt: 200_000 }, 199_999)).toBe(false)
    expect(isPendingPollDue({ pendingPoll: true, nextPollAt: 200_000 }, 139_999)).toBe(true)
    expect(selectBillingRecoveryOperation({ hasReceipt: true, recovery: { pendingPoll: true, nextPollAt: 200_000 } }, 139_999))
      .toEqual({ action: 'run', operation: 'inspect' })
    expect(selectBillingRecoveryOperation({ hasReceipt: true, recovery: { pendingPoll: true, nextPollAt: 200_000 } }, 199_999))
      .toEqual({ action: 'wait', retryAt: 200_000 })
  })

  test('decideBillingRecoverySuccess: settle / pending_poll (+60s) / keep_queued', () => {
    expect(decideBillingRecoverySuccess(undefined, 1_000)).toEqual({ action: 'keep_queued' })
    expect(decideBillingRecoverySuccess({}, 1_000)).toEqual({ action: 'keep_queued' })
    expect(decideBillingRecoverySuccess({ settlement: 'pending' }, 1_000))
      .toEqual({ action: 'pending_poll', nextPollAt: 1_000 + BILLING_RECOVERY_PENDING_POLL_INTERVAL_MS })
    expect(BILLING_RECOVERY_PENDING_POLL_INTERVAL_MS).toBe(60_000)
    expect(decideBillingRecoverySuccess({ settlement: 'confirmed' }, 1_000)).toEqual({ action: 'settle', settlement: 'confirmed' })
    expect(decideBillingRecoverySuccess({ settlement: 'no_charge' }, 1_000)).toEqual({ action: 'settle', settlement: 'no_charge' })
  })
})

describe('POO-247 BRC-03a shared decision functions (error / probe, bounded 404 convergence)', () => {
  test('decideBillingRecoveryError routes every class; receipt-phase 404 quarantines on the first attempt', () => {
    expect(decideBillingRecoveryError({ errorClass: 'conflict', hasReceipt: true, notFoundAttempts: 0, probeAvailable: true })).toEqual({ action: 'quarantine_conflict' })
    expect(decideBillingRecoveryError({ errorClass: 'rejected', hasReceipt: false, notFoundAttempts: 0, probeAvailable: true })).toEqual({ action: 'quarantine_rejected' })
    expect(decideBillingRecoveryError({ errorClass: 'channel', hasReceipt: true, notFoundAttempts: 0, probeAvailable: true })).toEqual({ action: 'channel_backoff' })
    expect(decideBillingRecoveryError({ errorClass: 'entry', hasReceipt: true, notFoundAttempts: 0, probeAvailable: true })).toEqual({ action: 'entry_backoff' })
    expect(decideBillingRecoveryError({ errorClass: 'not_found', hasReceipt: true, notFoundAttempts: 0, probeAvailable: true }))
      .toEqual({ action: 'quarantine_not_found', reason: 'not_found', attempts: 1 })
  })

  test('admission-phase 404: with a probe → probe; without → persisted counting to the bounded quarantine', () => {
    expect(decideBillingRecoveryError({ errorClass: 'not_found', hasReceipt: false, notFoundAttempts: 0, probeAvailable: true })).toEqual({ action: 'not_found_probe' })
    expect(decideBillingRecoveryError({ errorClass: 'not_found', hasReceipt: false, notFoundAttempts: 0, probeAvailable: false })).toEqual({ action: 'not_found_count', attempts: 1 })
    expect(decideBillingRecoveryError({ errorClass: 'not_found', hasReceipt: false, notFoundAttempts: 1, probeAvailable: false })).toEqual({ action: 'not_found_count', attempts: 2 })
    expect(decideBillingRecoveryError({ errorClass: 'not_found', hasReceipt: false, notFoundAttempts: 2, probeAvailable: false }))
      .toEqual({ action: 'quarantine_not_found_exhausted', attempts: 3 })
    expect(BILLING_RECOVERY_MAX_NOT_FOUND_ATTEMPTS).toBe(3)
  })

  test('decideBillingNotFoundProbe: validated no_charge discards; finish-404 quarantines once; transient counts', () => {
    expect(decideBillingNotFoundProbe('discarded_no_charge', 0)).toEqual({ action: 'discard' })
    expect(decideBillingNotFoundProbe('finish_not_found', 0)).toEqual({ action: 'quarantine_not_found', reason: 'not_found', attempts: 1 })
    expect(decideBillingNotFoundProbe('finish_transient', 0)).toEqual({ action: 'not_found_count', attempts: 1 })
    expect(decideBillingNotFoundProbe('finish_transient', 1)).toEqual({ action: 'not_found_count', attempts: 2 })
    expect(decideBillingNotFoundProbe('finish_transient', 2)).toEqual({ action: 'quarantine_not_found_exhausted', attempts: 3 })
  })
})

describe('POO-247 BRC-06a buildBillingQuarantineDiagEvent (no sensitive identifiers)', () => {
  test('carries source/reason/attempts/entryRef and never runId/requestId/path/receipt', () => {
    const key = 'a'.repeat(64)
    const event = buildBillingQuarantineDiagEvent({
      source: 'app', kind: 'rejected', phase: 'receipt', reason: 'not_found', attempts: 1,
      entryKey: key, error: new AdminError('gone', 'NOT_FOUND', { status: 404 }),
    })
    expect(event).toEqual({
      event: 'billing_entry_quarantined',
      kind: 'rejected',
      phase: 'receipt',
      source: 'app',
      reason: 'not_found',
      attempts: 1,
      entryRef: key.slice(0, 12),
      errorCode: 'NOT_FOUND',
      status: 404,
    })
    // The privacy rule bans the sensitive FIELDS (keys), not the word
    // `receipt` as the phase value.
    const keys = Object.keys(event)
    for (const banned of ['runId', 'requestId', 'path', 'receipt']) expect(keys.includes(banned)).toBe(false)
  })

  test('omits attempts when not applicable and tolerates error-less quarantines', () => {
    const event = buildBillingQuarantineDiagEvent({
      source: 'assistant', kind: 'conflict', phase: 'admission', reason: 'conflict',
      entryKey: 'b'.repeat(64), error: undefined,
    })
    expect(event.attempts).toBeUndefined()
    expect(event.errorCode).toBeUndefined()
    expect(event.status).toBeUndefined()
    expect(event.entryRef).toBe('b'.repeat(12))
    expect(event.source).toBe('assistant')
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
    // POO-247: steps are jittered ±20%; the zero-jitter random keeps the
    // deterministic escalation boundaries observable.
    const backoff = new BillingEntryBackoff(() => 0.5)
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
