import { expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { BillingOutbox, type AssistantBillingJournalScope } from '@polo-ai/shared/admin/billing-outbox'
import { AssistantBillingCoordinator, type AssistantBillingTransport } from '../assistant-billing'

function deferred() {
  let resolve!: () => void
  return { promise: new Promise<void>(r => { resolve = r }), resolve: () => resolve() }
}
for (const phase of ['admission-cleanup', 'receipt-settlement'] as const) {
  test(`recovery does not race an in-flight ${phase} for the same immutable run`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'polo-billing-self-race-'))
    const entered = deferred(), release = deferred()
    let inspections = 0, reports = 0, finishes = 0
    try {
      const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: randomUUID(), productSpaceId: randomUUID(), adminOrigin: 'https://fixture.invalid' }
      const transport: AssistantBillingTransport = {
        start: async () => {},
        admit: async (_scope, _runId, admission) => {
          if (phase === 'admission-cleanup') throw new Error('Controlled admission failure')
          return { request: { requestId: admission.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false }
        },
        report: async () => { reports++; entered.resolve(); await release.promise; return { settlement: 'confirmed' } },
        inspect: async () => { inspections++; return { settlement: 'no_charge' } },
        finish: async (_scope, runId, input) => {
          finishes++
          if (phase === 'admission-cleanup') { entered.resolve(); await release.promise }
          return { runId, status: input.status, settlement: phase === 'admission-cleanup' ? 'no_charge' : 'confirmed' }
        },
      }
      const outbox = new BillingOutbox<AssistantBillingJournalScope>(directory)
      const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
      const ticket = coordinator.hooks(scope, () => true).beforeSend({ model: 'fixture-model', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.fixture.invalid/v1', credentialFingerprint: 'a'.repeat(64) })
      const operation = phase === 'admission-cleanup' ? ticket.catch(() => {}) : ticket.then(async lease => {
        // POO-409 W6: stage durably first; the settle (the network report) is
        // the step recovery must not race.
        await lease.stage({ inputTokens: 1, outputTokens: 1, outputDisposition: 'usable', provenance: 'provider_final' })
        await lease.settle()
      })
      await entered.promise
      const recovery = coordinator.recover(scope.accountId, scope.adminOrigin)
      // Let recovery reach its first transport await without timing guesses.
      await Promise.resolve(); await Promise.resolve()
      release.resolve()
      await Promise.all([operation, recovery])
      expect(inspections).toBe(0)
      expect(reports).toBe(phase === 'receipt-settlement' ? 1 : 0)
      expect(finishes).toBe(1)
      expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    } finally { release.resolve(); rmSync(directory, { recursive: true, force: true }) }
  })
}

const journalFiles = (directory: string) => readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name))
const factsOf = () => ({ model: 'fixture-model', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.fixture.invalid/v1', credentialFingerprint: 'a'.repeat(64) })
const admittedRequest = (requestId: string, runId?: string) => ({ request: { requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false, ...(runId ? { runId } : {}) })

// POO-409 W9 (risk R8): the settle runs after the child's response has already
// ended, so a channel that drops there cannot lose the receipt — it was fsynced
// before the end — and a restart must settle those exact facts once.
test('a settle that fails after the response ended keeps the exact receipt and a restart settles it once', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'polo-billing-settle-fail-'))
  const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: randomUUID(), productSpaceId: randomUUID(), adminOrigin: 'https://fixture.invalid' }
  let settles = 0, reports = 0, inspections = 0, finishes = 0
  try {
    const transport: AssistantBillingTransport = {
      capabilities: async () => ({ preparation: false, recovery: false, settlement: true }),
      start: async () => {},
      admit: async (_scope, _runId, admission) => admittedRequest(admission.requestId),
      report: async () => { reports += 1; throw new Error('the advertised contract settles instead') },
      settle: async () => { settles += 1; if (settles === 1) throw new Error('channel dropped after the response ended'); return { settlement: 'confirmed' } },
      inspect: async () => { inspections += 1; return { settlement: 'confirmed' } },
      finish: async () => { finishes += 1 },
    }
    const outbox = new BillingOutbox<AssistantBillingJournalScope>(directory)
    const lease = await new AssistantBillingCoordinator(outbox, () => transport).hooks(scope, () => true).beforeSend(factsOf())
    // The receipt is durable before the response ends; the settle that follows
    // the end fails, and the lease still resolves — nothing throws at a child
    // that already holds its output.
    await lease.stage({ inputTokens: 7, outputTokens: 3, outputDisposition: 'usable', provenance: 'provider_final' })
    await lease.settle()
    expect(settles).toBe(1)
    const entries = outbox.entries(scope.accountId, scope.adminOrigin)
    expect(entries).toHaveLength(1)
    // Not a lost receipt: the exact final facts stay on the journal untouched.
    expect(entries[0]!.receipt).toMatchObject({ runId: lease.runId, requestId: lease.requestId, inputTokens: 7, outputTokens: 3, provenance: 'provider_final' })
    // A restart reads the same journal and settles those facts exactly once —
    // no re-inspection of a receipt it can settle directly, no legacy finish.
    await new AssistantBillingCoordinator(outbox, () => transport).recover(scope.accountId, scope.adminOrigin)
    expect(settles).toBe(2)
    expect(reports).toBe(0)
    expect(inspections).toBe(0)
    expect(finishes).toBe(0)
    expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

// POO-409 W9 (risk: the deferred admission timing changes crash recovery): a
// restart sweeps the legacy root journal and the deferred `admitted/` journal
// under one ring and retires each entry in its own directory — neither entry is
// migrated across, and neither directory can starve the other.
test('a restart settles a legacy root entry and a deferred admitted entry in place, migrating neither', async () => {
  const root = mkdtempSync(join(tmpdir(), 'polo-billing-two-journals-'))
  const admittedDir = join(root, 'admitted')
  const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: randomUUID(), productSpaceId: randomUUID(), adminOrigin: 'https://fixture.invalid' }
  const facts = factsOf()
  let settles = 0, reports = 0
  const settledRunIds: string[] = []
  try {
    const outbox = new BillingOutbox<AssistantBillingJournalScope>(root)
    const admitted = new BillingOutbox<AssistantBillingJournalScope>(admittedDir)
    // A client that predates the deferred protocol left its receipt in the root.
    const legacyRunId = randomUUID(), legacyRequestId = randomUUID()
    outbox.stageAdmission(scope, legacyRunId, { ...facts, requestId: legacyRequestId, productSpaceId: scope.productSpaceId })
    outbox.stageReceipt(scope, { productSpaceId: scope.productSpaceId, runId: legacyRunId, requestId: legacyRequestId, inputTokens: 4, outputTokens: 1, outputDisposition: 'usable', provenance: 'provider_final' })
    const transport: AssistantBillingTransport = {
      capabilities: async () => ({ preparation: true, recovery: true, settlement: true }),
      prepare: async (_scope, runId, input) => admittedRequest(input.requestId, runId),
      start: async () => {},
      admit: async () => { throw new Error('the advertised contract prepares instead') },
      report: async () => { reports += 1; throw new Error('the advertised contract settles instead') },
      settle: async (_scope, runId) => { settles += 1; settledRunIds.push(runId); return { settlement: 'confirmed' } },
      inspect: async () => { throw new Error('no admission-phase entry may remain') },
      finish: async () => { throw new Error('a settled contract never pays the legacy finish') },
    }
    const coordinator = new AssistantBillingCoordinator(outbox, () => transport, Date.now, Math.random, admitted)
    const lease = await coordinator.hooks(scope, () => true).beforeSend(facts)
    await lease.stage({ inputTokens: 7, outputTokens: 3, outputDisposition: 'usable', provenance: 'provider_final' })
    // Two journals, one entry each: the deferred receipt never moved into the
    // root and the legacy one never moved into `admitted/`.
    expect(journalFiles(root)).toHaveLength(1)
    expect(journalFiles(admittedDir)).toHaveLength(1)
    // A restart (a fresh coordinator with empty live state) settles both once.
    await new AssistantBillingCoordinator(outbox, () => transport, Date.now, Math.random, admitted).recover(scope.accountId, scope.adminOrigin)
    expect(settles).toBe(2)
    expect(reports).toBe(0)
    expect(settledRunIds.slice().sort()).toEqual([legacyRunId, lease.runId].sort())
    expect(journalFiles(root)).toHaveLength(0)
    expect(journalFiles(admittedDir)).toHaveLength(0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
