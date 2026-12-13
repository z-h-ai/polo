import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppBillingOutbox } from '../billing-outbox'
const dirs: string[] = []
function folder() { const d = mkdtempSync(join(tmpdir(), 'app-billing-rejected-')); dirs.push(d); return d }
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const space = crypto.randomUUID(), runId = crypto.randomUUID(), requestId = crypto.randomUUID()
const scope = { accountId: 'account-a', adminOrigin: 'https://admin.example.com', productSpaceId: space, artifactInstanceId: crypto.randomUUID(), artifactVersionId: crypto.randomUUID() }
const admission = { productSpaceId: space, requestId, model: 'meter-model', hostRequestId: `host-${crypto.randomUUID()}`, transportBaseUrl: 'https://api.example.com/v1/', credentialFingerprint: 'a'.repeat(64) }
const receipt = { productSpaceId: space, runId, requestId, inputTokens: 4, outputTokens: 2, outputDisposition: 'usable' as const, actualModel: 'meter-model', providerObservation: { version: 1 as const, state: 'observed' as const, providerRequestId: 'real-provider-1', responseStatus: 200 } }

describe('POO-256 rejected quarantine phase', () => {
  it('quarantines a deterministically rejected entry: hidden from entries(), kept on disk for audit', () => {
    const d = folder(), outbox = new AppBillingOutbox(d)
    const key = outbox.stageAdmission(scope, runId, admission)
    outbox.stageReceipt(scope, receipt)
    outbox.markRejected(key)
    expect(new AppBillingOutbox(d).entries('account-a', scope.adminOrigin)).toHaveLength(0)
    const rejected = new AppBillingOutbox(d).rejectedEntries('account-a', scope.adminOrigin)
    expect(rejected).toHaveLength(1)
    expect(rejected[0]).toMatchObject({ key, phase: 'rejected', runId })
    expect(readdirSync(d)).toHaveLength(1)
    expect(readFileSync(join(d, readdirSync(d)[0]!), 'utf8')).toContain('"phase":"rejected"')
  })

  it('a rejected entry can never be restaged or re-receipted', () => {
    const d = folder(), outbox = new AppBillingOutbox(d)
    const key = outbox.stageAdmission(scope, runId, admission)
    outbox.markRejected(key)
    expect(() => outbox.stageAdmission(scope, runId, admission)).toThrow('Original billing admission conflicts')
    expect(() => outbox.stageReceipt(scope, receipt)).toThrow('Original billing admission is unavailable')
    expect(new AppBillingOutbox(d).rejectedEntries('account-a', scope.adminOrigin)).toHaveLength(1)
    expect(new AppBillingOutbox(d).entries('account-a', scope.adminOrigin)).toHaveLength(0)
  })

  it('rejectedEntries filters by account and origin like entries()', () => {
    const d = folder(), outbox = new AppBillingOutbox(d)
    outbox.stageAdmission(scope, runId, admission)
    outbox.markRejected(outbox.stageAdmission(scope, runId, admission))
    expect(new AppBillingOutbox(d).rejectedEntries('account-b', scope.adminOrigin)).toHaveLength(0)
    expect(new AppBillingOutbox(d).rejectedEntries('account-a', 'https://other.example.com')).toHaveLength(0)
    expect(new AppBillingOutbox(d).entries('account-a', scope.adminOrigin)).toHaveLength(0)
  })

  it('markRejected on a missing key is a no-op', () => {
    const d = folder(), outbox = new AppBillingOutbox(d)
    expect(() => outbox.markRejected('0'.repeat(64))).not.toThrow()
    expect(readdirSync(d)).toHaveLength(0)
  })
})

describe('POO-247 BRC-02b durable recovery: pendingPoll survives restart and stageReceipt', () => {
  it('markPendingPoll persists pendingPoll+nextPollAt and a fresh outbox instance (restart) reads it back', () => {
    const d = folder(), outbox = new AppBillingOutbox(d)
    const key = outbox.stageAdmission(scope, runId, admission)
    outbox.stageReceipt(scope, receipt)
    outbox.markPendingPoll(key, 1_000_123)
    expect(readdirSync(d)).toHaveLength(1)
    const reopened = new AppBillingOutbox(d)
    const restored = reopened.entries('account-a', scope.adminOrigin)
    expect(restored).toHaveLength(1)
    expect(restored[0]!.recovery).toEqual({ pendingPoll: true, nextPollAt: 1_000_123 })
    expect(readFileSync(join(d, readdirSync(d)[0]!), 'utf8')).toContain('"pendingPoll":true')
  })

  it('stageReceipt keeps an already-marked recovery (re-staging never downgrades pending to a re-postable receipt)', () => {
    const d = folder(), outbox = new AppBillingOutbox(d)
    const key = outbox.stageAdmission(scope, runId, admission)
    outbox.stageReceipt(scope, receipt)
    outbox.markPendingPoll(key, 42)
    outbox.stageReceipt(scope, receipt)
    const restored = new AppBillingOutbox(d).entries('account-a', scope.adminOrigin)
    expect(restored[0]!.recovery).toEqual({ pendingPoll: true, nextPollAt: 42 })
  })

  it('applySettlement of a terminal settlement still deletes a pendingPoll entry (poll converges to deletion)', () => {
    const d = folder(), outbox = new AppBillingOutbox(d)
    const key = outbox.stageAdmission(scope, runId, admission)
    outbox.stageReceipt(scope, receipt)
    outbox.markPendingPoll(key, 42)
    outbox.applySettlement(key, 'confirmed')
    expect(new AppBillingOutbox(d).entries('account-a', scope.adminOrigin)).toHaveLength(0)
    expect(readdirSync(d)).toHaveLength(0)
  })

  it('markPendingPoll on a missing key is a no-op', () => {
    const d = folder(), outbox = new AppBillingOutbox(d)
    expect(() => outbox.markPendingPoll('0'.repeat(64), 1)).not.toThrow()
    expect(readdirSync(d)).toHaveLength(0)
  })
})

describe('POO-247 BRC-03b durable recovery: notFoundAttempts accumulate, malformed shapes are dropped, old v1 stays loadable', () => {
  it('recordNotFoundAttempt accumulates across restarts (fresh instance reads the persisted counter)', () => {
    const d = folder(), outbox = new AppBillingOutbox(d)
    const key = outbox.stageAdmission(scope, runId, admission)
    expect(outbox.recordNotFoundAttempt(key)).toBe(1)
    const reopened = new AppBillingOutbox(d)
    expect(reopened.recordNotFoundAttempt(key)).toBe(2)
    expect(reopened.recordNotFoundAttempt(key)).toBe(3)
    const restored = new AppBillingOutbox(d).entries('account-a', scope.adminOrigin)
    expect(restored[0]!.recovery).toEqual({ notFoundAttempts: 3 })
  })

  it('malformed recovery shapes are dropped instead of poisoning the entry', () => {
    const d = folder(), outbox = new AppBillingOutbox(d)
    const key = outbox.stageAdmission(scope, runId, admission)
    const file = join(d, `${key}.json`)
    const raw = readFileSync(file, 'utf8')
    const poisoned = JSON.parse(raw) as Record<string, unknown>
    poisoned.recovery = { pendingPoll: 'yes', nextPollAt: 'soon', notFoundAttempts: -5, extra: 'nope' }
    writeFileSync(file, JSON.stringify(poisoned), 'utf8')
    const restored = new AppBillingOutbox(d).entries('account-a', scope.adminOrigin)
    expect(restored).toHaveLength(1)
    expect(restored[0]!.recovery).toBeUndefined()
    // A non-object recovery is dropped the same way.
    poisoned.recovery = 42
    writeFileSync(file, JSON.stringify(poisoned), 'utf8')
    expect(new AppBillingOutbox(d).entries('account-a', scope.adminOrigin)[0]!.recovery).toBeUndefined()
  })

  it('a legacy v1 entry without recovery loads unchanged and keeps loading after a recovery write', () => {
    const d = folder(), outbox = new AppBillingOutbox(d)
    const key = outbox.stageAdmission(scope, runId, admission)
    const raw = JSON.parse(readFileSync(join(d, `${key}.json`), 'utf8')) as Record<string, unknown>
    expect('recovery' in raw).toBe(false)
    const reopened = new AppBillingOutbox(d)
    expect(reopened.entries('account-a', scope.adminOrigin)[0]!.recovery).toBeUndefined()
    reopened.markPendingPoll(key, 7)
    expect(new AppBillingOutbox(d).entries('account-a', scope.adminOrigin)[0]!.recovery).toEqual({ pendingPoll: true, nextPollAt: 7 })
  })
})
