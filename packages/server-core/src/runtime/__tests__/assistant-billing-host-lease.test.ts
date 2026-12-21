import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AdminError } from '@polo-ai/shared/admin'
import { BillingOutbox, type AssistantBillingJournalScope } from '../../../../shared/src/admin/billing-outbox'
import { AssistantBillingCoordinator, type AssistantBillingTransport } from '../assistant-billing'

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })))
const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: randomUUID(), productSpaceId: randomUUID(), adminOrigin: 'https://admin.example' }
const facts = { model: 'deepseek-chat', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.example/v1', credentialFingerprint: 'b'.repeat(64) }
const result = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, provenance: 'provider_final' as const, outputDisposition: 'usable' as const, actualModel: 'deepseek-chat', providerObservation: { version: 1 as const, state: 'observed' as const, providerRequestId: 'provider-request', responseStatus: 200 } }

interface HarnessOptions {
  reportAck?: () => { settlement?: 'pending' | 'confirmed' | 'no_charge'; resolution?: 'platform_absorbed' }
}
function setup(options: HarnessOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-lease-')); dirs.push(dir)
  const events: any[] = []
  const transport: AssistantBillingTransport = {
    async start(s, input) { expect(s).toEqual(scope); events.push(['start', input]) },
    async admit(s, runId, input) { events.push(['admit', runId, input]); return { request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false } },
    async report(s, input) {
      if (options.reportAck) return options.reportAck()
      events.push(['report', s, input]); return { settlement: 'confirmed' as const }
    },
    async inspect() { return { settlement: 'pending' as const } },
    async finish(s, runId, input) { events.push(['finish', s, runId, input]) },
  }
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  return { dir, events, transport, outbox, coordinator: new AssistantBillingCoordinator(outbox, () => transport) }
}

// POO-424 consumers of the pre-W6 single-shot completion (POO-409 merge
// re-check): one `complete` call bridges exactly ONE durable stage and ONE
// network settle — the single call must not fan out into extra wire hops.
// (The per-request once-guards live in the credential proxy's own wrappers;
// the raw lease deliberately keeps the pre-W6 single-shot shape.)
test('lease.complete stages and settles exactly once', async () => {
  const f = setup(), hook = f.coordinator.hooks(scope, () => true)
  const lease = await hook.beforeSend(facts)
  await lease.complete(result)
  expect(lease.settlement()).toBe('confirmed')
  expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  expect(f.events.filter(e => e[0] === 'report')).toHaveLength(1)
  expect(f.events.filter(e => e[0] === 'finish')).toHaveLength(1)
  expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
})

// POO-286 D6: the lease surfaces its original run/request identity and a
// settlement view so main-assistant host tools can report metering honestly.
test('lease carries original runId/requestId; settlement flips unknown → pending → confirmed', async () => {
  const f = setup(), hook = f.coordinator.hooks(scope, () => true)
  const lease = await hook.beforeSend(facts)
  const entry = f.outbox.entries(scope.accountId, scope.adminOrigin)[0]!
  expect(lease.runId).toBe(entry.runId)
  expect(lease.requestId).toBe(entry.admission.requestId)
  expect(lease.settlement()).toBe('unknown')
  const start = f.events.find(e => e[0] === 'start')!
  expect(start[1].runId).toBe(lease.runId)
  const admit = f.events.find(e => e[0] === 'admit')!
  expect(admit[2].requestId).toBe(lease.requestId)
  await lease.stage(result)
  // POO-409 W6 / POO-286 D6: the receipt is durably staged before the child's
  // response ends — visibility reads pending already, never unknown.
  expect(lease.settlement()).toBe('pending')
  await lease.settle()
  expect(lease.settlement()).toBe('confirmed')
  expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  expect(f.events.filter(e => e[0] === 'finish')).toHaveLength(1)
})

test('platform_absorbed no_charge acknowledgement settles the lease as no_charge', async () => {
  const f = setup({ reportAck: () => ({ settlement: 'no_charge', resolution: 'platform_absorbed' }) })
  const lease = await f.coordinator.hooks(scope, () => true).beforeSend(facts)
  expect(lease.settlement()).toBe('unknown')
  await lease.stage(result)
  await lease.settle()
  expect(lease.settlement()).toBe('no_charge')
  expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  // The audited resolution already finalized the run: no extra finish call.
  expect(f.events.filter(e => e[0] === 'finish')).toHaveLength(0)
})

test('a pending acknowledgement keeps the lease pending and the journal entry queued', async () => {
  const f = setup({ reportAck: () => ({ settlement: 'pending' }) })
  const lease = await f.coordinator.hooks(scope, () => true).beforeSend(facts)
  await lease.stage(result)
  await lease.settle()
  expect(lease.settlement()).toBe('pending')
  expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
})

// POO-286 D6: a disk failure must surface AND keep the settlement unknown —
// the retained in-memory receipt is retried by the recovery sweep.
test('stageReceipt disk failure surfaces, keeps settlement unknown, and recovery retires the retained receipt', async () => {
  const f = setup()
  const lease = await f.coordinator.hooks(scope, () => true).beforeSend(facts)
  const journalName = readdirSync(f.dir)[0]!
  const saved = readFileSync(join(f.dir, journalName))
  rmSync(join(f.dir, journalName))
  await expect(lease.stage(result)).rejects.toThrow()
  expect(lease.settlement()).toBe('unknown')
  // The proxy still calls settle() once per request; a failed stage means
  // there is no journaled receipt, so the settle must not report anything.
  await lease.settle()
  expect(f.events.filter(e => e[0] === 'report')).toHaveLength(0)
  writeFileSync(join(f.dir, journalName), saved)
  await f.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
})

// POO-286 D6: a never-admitted request produces no lease at all — the caller
// maps the admission error itself and the definitive denial leaves no residue.
test('a definitive admission denial exposes no lease and discards the journal entry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-lease-denied-')); dirs.push(dir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const coordinator = new AssistantBillingCoordinator(outbox, () => ({
    start: async () => { throw new AdminError('No credit', 'insufficient_credit', { status: 402 }) },
    admit: async () => { throw new Error('must not admit') },
    report: async () => { throw new Error('must not bill') },
    inspect: async () => { throw new Error('does not exist') },
    finish: async () => { throw new Error('no run exists') },
  }))
  const hook = coordinator.hooks(scope, () => true)
  await expect(hook.beforeSend(facts)).rejects.toThrow('No credit')
  expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
})
