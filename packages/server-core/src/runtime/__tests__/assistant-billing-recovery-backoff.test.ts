// POO-256 — channel fail-fast vs per-entry backoff for the assistant billing
// recovery sweep. Every test injects a deterministic `now`; no timers.
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AdminError } from '@polo-ai/shared/admin'
import { BillingOutbox, type AssistantBillingJournalScope } from '@polo-ai/shared/admin/billing-outbox'
import { disableDiagLog, enableDiagLog, readDiagTail } from '@polo-ai/shared/diagnostics'
import type { BillingRuntimeUsageInput } from '@polo-ai/shared/admin/billing-runtime-contract'
import { AssistantBillingCoordinator, type AssistantBillingTransport } from '../assistant-billing'
import type { ManagedBillingResult } from '@polo-ai/shared/credentials/managed-billing-observation'

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })))
const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: 'account-1', productSpaceId: randomUUID(), adminOrigin: 'https://admin.example' }
const facts = { model: 'deepseek-chat', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.example/v1', credentialFingerprint: 'a'.repeat(64) }
const liveResult: ManagedBillingResult = { inputTokens: 3, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, provenance: 'provider_final' as const, outputDisposition: 'usable' as const, actualModel: 'deepseek-chat', providerObservation: { version: 1 as const, state: 'observed' as const, providerRequestId: 'live-provider', responseStatus: 200 } }

function harness(
  report: (input: BillingRuntimeUsageInput) => Promise<Awaited<ReturnType<AssistantBillingTransport['report']>>>,
  inspect?: AssistantBillingTransport['inspect'],
) {
  const dir = mkdtempSync(join(tmpdir(), 'polo-billing-backoff-')); dirs.push(dir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const reports: BillingRuntimeUsageInput[] = []
  const inspects: Array<{ runId: string; requestId: string }> = []
  let now = 1_000_000
  const transport: AssistantBillingTransport = {
    start: async () => {},
    admit: async (_s, _r, input) => ({ request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false }),
    report: async (_s, input) => { reports.push(input); return report(input) },
    inspect: async (s, runId, requestId) => { inspects.push({ runId, requestId }); return inspect ? inspect(s, runId, requestId) : { settlement: 'pending' } },
    finish: async () => {},
  }
  let current: AssistantBillingTransport | null = transport
  const coordinator = new AssistantBillingCoordinator(outbox, () => current, () => now)
  return { dir, outbox, reports, inspects, coordinator, transportRef: () => current, setTransport(next: AssistantBillingTransport) { current = next }, advance(ms: number) { now += ms } }
}

function stage(outbox: BillingOutbox<AssistantBillingJournalScope>, runId = randomUUID()) {
  const requestId = randomUUID()
  outbox.stageAdmission(scope, runId, { productSpaceId: scope.productSpaceId, requestId, model: 'deepseek-chat', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.example/v1', credentialFingerprint: 'a'.repeat(64) })
  outbox.stageReceipt(scope, { productSpaceId: scope.productSpaceId, runId, requestId, inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, provenance: 'provider_final' as const, outputDisposition: 'usable' as const, actualModel: 'deepseek-chat', providerObservation: { version: 1 as const, state: 'observed' as const, providerRequestId: `provider-${requestId}`, responseStatus: 200 } })
  return { runId, requestId }
}

test('BREC-01: one 401 stops the sweep after a single request; the channel reopens only after its cooldown', async () => {
  const h = harness(async () => { throw new AdminError('Unauthorized', 'UNAUTHORIZED', { status: 401 }) })
  stage(h.outbox); stage(h.outbox); stage(h.outbox)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(1)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(1)
  h.advance(29_000)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(1)
  h.advance(1_000)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(2)
  h.advance(30_000)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(2)
  // The sweep only slowed the channel: every entry is still on disk and
  // none of them was quarantined as rejected/conflict.
  expect(h.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(3)
  expect(h.outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
})

test('BREC-02: a 500 only slows its own entry; the rest of the round still settles and a new entry is served', async () => {
  const failingRunId = randomUUID()
  const h = harness(async input => { if (input.runId === failingRunId) throw new AdminError('boom', 'SERVER_ERROR', { status: 500 }); return { settlement: 'confirmed' } })
  stage(h.outbox, failingRunId); stage(h.outbox); stage(h.outbox)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(3)
  expect(h.outbox.entries(scope.accountId, scope.adminOrigin).map(entry => entry.runId)).toEqual([failingRunId])
  const fresh = stage(h.outbox)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(4)
  expect(h.reports[3]!.runId).toBe(fresh.runId)
  expect(h.outbox.entries(scope.accountId, scope.adminOrigin).map(entry => entry.runId)).toEqual([failingRunId])
})

test('BREC-03: the entry retries after its cooldown, and a restart (fresh coordinator, same directory) drops the backoff', async () => {
  let failing = true
  const h = harness(async () => { if (failing) throw new AdminError('boom', 'SERVER_ERROR', { status: 500 }); return { settlement: 'confirmed' } })
  stage(h.outbox)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(1)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(1)
  h.advance(30_000)
  failing = false
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(2)
  expect(h.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  failing = true
  const again = stage(h.outbox)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(3)
  const restarted = new AssistantBillingCoordinator(new BillingOutbox<AssistantBillingJournalScope>(h.dir), h.transportRef, () => 1_000_000)
  await restarted.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(4)
  expect(h.reports[3]!.runId).toBe(again.runId)
})

test('BREC-04: a 400 rejection quarantines the journal entry instead of retrying forever', async () => {
  const h = harness(async () => { throw new AdminError('Bad request', 'VALIDATION_ERROR', { status: 400 }) })
  stage(h.outbox)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  expect(h.outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
  h.advance(3_600_000)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(1)
  expect(h.outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
})

test('BREC-05: forty backing-off entries never starve one fresh entry (due-filter precedes the ring slice)', async () => {
  let failing = true
  const h = harness(async () => { if (failing) throw new AdminError('boom', 'SERVER_ERROR', { status: 500 }); return { settlement: 'confirmed' } })
  for (let i = 0; i < 40; i++) stage(h.outbox)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(32)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(40)
  failing = false
  const fresh = stage(h.outbox)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(41)
  expect(h.reports[40]!.runId).toBe(fresh.runId)
  expect(h.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(40)
})

test('BREC-05b: an HTTP 200 pending settlement is not an entry failure', async () => {
  const h = harness(async () => ({ settlement: 'pending' as const }))
  stage(h.outbox)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(1)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(2)
  expect(h.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
})

test('BREC-06: a successful live settlement records channel success and reopens a cooling channel', async () => {
  const failingRunId = randomUUID()
  const h = harness(async input => { if (input.runId === failingRunId) throw new AdminError('Unauthorized', 'UNAUTHORIZED', { status: 401 }); return { settlement: 'confirmed' } })
  stage(h.outbox, failingRunId)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(1)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(1)
  const lease = await h.coordinator.hooks(scope, () => true).beforeSend(facts)
  await lease.complete(liveResult)
  expect(h.reports).toHaveLength(2)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(3)
})

test('BREC-06b: resetChannel drops the cooldown like a fresh session binding', async () => {
  let failing = true
  const h = harness(async () => { if (failing) throw new AdminError('Unauthorized', 'UNAUTHORIZED', { status: 401 }); return { settlement: 'confirmed' } })
  stage(h.outbox)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(1)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(1)
  failing = false
  h.coordinator.resetChannel()
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(2)
  expect(h.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
})

test('BREC-07: a pending 200 is a successful request — it resets the channel without settling or quarantining the entry', async () => {
  // Script: 401 → (cooldown) → pending 200 → 401 → the second 401 must cost
  // the FIRST escalation step again, because the pending 200 reset the counter.
  const script: Array<'unauthorized' | 'pending'> = ['unauthorized', 'pending', 'unauthorized', 'unauthorized']
  const h = harness(async () => (script.shift() ?? 'unauthorized') === 'pending'
    ? { settlement: 'pending' as const }
    : Promise.reject(new AdminError('Unauthorized', 'UNAUTHORIZED', { status: 401 })))
  stage(h.outbox)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(1)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(1)
  h.advance(30_000)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(2)
  // Pending is not a settlement: the entry stays on disk, not quarantined.
  expect(h.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
  expect(h.outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  // The pending 200 reset the channel state: the very next sweep sends again.
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(3)
  // ...and that fresh 401 only re-closes the channel for the FIRST step (30s),
  // not the escalated second step (60s) the stale counter would have produced.
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(3)
  h.advance(30_000)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.reports).toHaveLength(4)
})

test('BREC-08: a channel break advances the ring start past the failing entry, so a status-less entry-local error cannot starve the rest', async () => {
  const poisoned = randomUUID()
  const others = [randomUUID(), randomUUID(), randomUUID()]
  const attempted = new Set<string>()
  const h = harness(async input => {
    attempted.add(input.runId)
    // No `status`: a contract-violating 200 answer surfaces as AdminClient's
    // status-less SERVER_ERROR — channel by rule, but only this entry provokes it.
    if (input.runId === poisoned) throw new AdminError('malformed 200 payload', 'SERVER_ERROR')
    return { settlement: 'confirmed' }
  })
  stage(h.outbox, others[0]!)
  stage(h.outbox, poisoned)
  stage(h.outbox, others[1]!)
  stage(h.outbox, others[2]!)
  for (let round = 0; round < 5; round++) {
    if (round > 0) h.advance(30_000)
    await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  }
  for (const runId of others) expect(attempted.has(runId)).toBe(true)
  expect(h.outbox.entries(scope.accountId, scope.adminOrigin).map(entry => entry.runId)).toEqual([poisoned])
  expect(h.outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
})

test('BREC-09: quarantining an entry writes the billing_entry_quarantined diag event', async () => {
  const diagDir = mkdtempSync(join(tmpdir(), 'polo-billing-diag-')); dirs.push(diagDir)
  const h = harness(async () => { throw new AdminError('Bad request', 'VALIDATION_ERROR', { status: 400 }) })
  stage(h.outbox)
  enableDiagLog({ filePath: join(diagDir, 'diag.log') })
  try {
    await h.coordinator.recover(scope.accountId, scope.adminOrigin)
    expect(h.outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
    const events = readDiagTail()
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(record => record.event === 'billing_entry_quarantined')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'rejected', phase: 'receipt', errorCode: 'VALIDATION_ERROR', status: 400 })
  } finally { disableDiagLog() }
})

test('BREC-10: an admission-only inspect returning pending resets channel cooldown without settling or quarantining', async () => {
  // Discriminator for assistant-billing.ts inspect pending branch:
  // without clearing the channel failure counter on `pending`, the 3rd call's
  // 401 would be a 2nd consecutive failure (60s cooldown) so advancing 30s
  // would still leave the inspect count at 3. Clearing on `pending` keeps the
  // 3rd 401 at the first step (30s), so advancing 30s reaches inspect count 4.
  const script: Array<'unauthorized' | 'pending'> = ['unauthorized', 'pending', 'unauthorized']
  const h = harness(
    async () => { throw new Error('report must not be called for admission-only entries') },
    async () => (script.shift() ?? 'pending') === 'pending'
      ? { settlement: 'pending' as const }
      : Promise.reject(new AdminError('Unauthorized', 'UNAUTHORIZED', { status: 401 })),
  )
  const runId = randomUUID(), requestId = randomUUID()
  h.outbox.stageAdmission(scope, runId, {
    productSpaceId: scope.productSpaceId, requestId, model: 'deepseek-chat',
    hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.example/v1',
    credentialFingerprint: 'a'.repeat(64),
  })
  // T: 1st inspect fails with 401 -> channel closes for 30s.
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.inspects).toHaveLength(1)
  // T + 29s: channel still closed.
  h.advance(29_000)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.inspects).toHaveLength(1)
  // T + 30s: 2nd inspect returns pending -> clears channel & entry backoff, entry stays queued.
  h.advance(1_000)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.inspects).toHaveLength(2)
  expect(h.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
  expect(h.outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  // Immediately due (no entry backoff): 3rd inspect fails with 401 -> closes at step 1 (30s).
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.inspects).toHaveLength(3)
  // +29s: channel still closed.
  h.advance(29_000)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.inspects).toHaveLength(3)
  // +1s (30s since the 3rd call's 401): channel reopens -> 4th inspect runs.
  h.advance(1_000)
  await h.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(h.inspects).toHaveLength(4)
  expect(h.reports).toHaveLength(0)
})
