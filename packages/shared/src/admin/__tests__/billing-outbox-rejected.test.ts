import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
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
