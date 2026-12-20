import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { BillingOutbox, type AssistantBillingJournalScope } from '../../../../shared/src/admin/billing-outbox'
import { BILLING_RECOVERY_PENDING_POLL_INTERVAL_MS } from '../../../../shared/src/admin/billing-recovery'
import { AssistantBillingCoordinator, type AssistantBillingSettlementAck, type AssistantBillingTransport } from '../assistant-billing'
import type { AssistantBillingCapabilities } from '../../../../shared/src/admin'

// POO-409 W7 (POO-194 route A): the single-round-trip assistant settlement.
// A deployment advertising `assistantSettlementVersion` answers one settle
// (usage + terminal decision) instead of the report+finish pair, while a
// deployment that predates the contract keeps the exact legacy two-step. The
// negotiation is interface discovery, never an authorization grant.

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })))

const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: randomUUID(), productSpaceId: randomUUID(), adminOrigin: 'https://admin.example' }
const facts = { model: 'deepseek-chat', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.example/v1', credentialFingerprint: 'b'.repeat(64) }
const result = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, provenance: 'provider_final' as const, outputDisposition: 'usable' as const, actualModel: 'deepseek-chat', providerObservation: { version: 1 as const, state: 'observed' as const, providerRequestId: 'provider-request', responseStatus: 200 } }

type SettlementAnswer = AssistantBillingSettlementAck | 'throw'

interface SettleHarness {
  events: unknown[][]
  outbox: BillingOutbox<AssistantBillingJournalScope>
  transport: AssistantBillingTransport
  setCapabilities(next: AssistantBillingCapabilities | 'throw'): void
  setSettleAnswer(answer: SettlementAnswer): void
  coordinator(): AssistantBillingCoordinator
}

function setup(capabilities: AssistantBillingCapabilities = { preparation: false, recovery: false, settlement: true }): SettleHarness {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-settle-')); dirs.push(dir)
  const events: unknown[][] = []
  let settleAnswer: SettlementAnswer = { settlement: 'confirmed' }
  let current: AssistantBillingCapabilities | 'throw' = capabilities
  const transport: AssistantBillingTransport = {
    async capabilities(s) {
      expect(s).toEqual(scope)
      events.push(['capabilities'])
      if (current === 'throw') throw new Error('capability probe unreachable')
      return current
    },
    async start(s, input) { expect(s).toEqual(scope); events.push(['start', input]) },
    async admit(s, runId, input) { expect(s).toEqual(scope); events.push(['admit', runId, input]); return { request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false } },
    async report(s, input) { events.push(['report', s, input]); return { settlement: 'confirmed' } },
    async settle(s, runId, input) {
      expect(s).toEqual(scope)
      expect(runId).toBe(input.usage.runId)
      events.push(['settle', runId, input])
      if (settleAnswer === 'throw') throw new Error('settle unreachable')
      return settleAnswer
    },
    async inspect() { events.push(['inspect']); return { settlement: 'confirmed' } },
    async finish(s, runId, input) { events.push(['finish', s, runId, input]) },
  }
  return {
    events,
    outbox: new BillingOutbox<AssistantBillingJournalScope>(dir),
    transport,
    setCapabilities(next) { current = next },
    setSettleAnswer(answer) { settleAnswer = answer },
    coordinator: () => new AssistantBillingCoordinator(new BillingOutbox<AssistantBillingJournalScope>(dir), () => transport),
  }
}

describe('single round trip assistant settlement', () => {
  test('an advertised settlement contract answers one settle instead of report+finish', async () => {
    const f = setup()
    const lease = await f.coordinator().hooks(scope, () => true).beforeSend(facts)
    await lease.stage(result)
    await lease.settle()
    expect(f.events.map(e => e[0])).toEqual(['capabilities', 'start', 'admit', 'settle'])
    const settle = f.events.find(e => e[0] === 'settle')!
    expect(settle[2]).toMatchObject({ usage: { runId: lease.runId, requestId: lease.requestId, productSpaceId: scope.productSpaceId, inputTokens: 10 }, status: 'completed' })
    // The terminal acknowledgement retires the journaled receipt and the host
    // tool reads a settled visibility, never a pending one.
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    expect(lease.settlement()).toBe('confirmed')
  })

  test('an interrupted observation settles with the unknown terminal decision', async () => {
    const f = setup()
    const lease = await f.coordinator().hooks(scope, () => true).beforeSend(facts)
    await lease.stage({ ...result, outputDisposition: 'unknown', provenance: undefined })
    await lease.settle()
    const settle = f.events.find(e => e[0] === 'settle')!
    expect((settle[2] as { status?: string }).status).toBe('unknown')
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  })

  test('a deployment without the settlement contract keeps the legacy two-step', async () => {
    const f = setup({ preparation: false, recovery: false, settlement: false })
    const lease = await f.coordinator().hooks(scope, () => true).beforeSend(facts)
    await lease.stage(result)
    await lease.settle()
    expect(f.events.map(e => e[0])).toEqual(['capabilities', 'start', 'admit', 'report', 'finish'])
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  })

  test('a pending answer is banked as the durable poll and never re-posted', async () => {
    const f = setup()
    f.setSettleAnswer({ settlement: 'pending' })
    const lease = await f.coordinator().hooks(scope, () => true).beforeSend(facts)
    await lease.stage(result)
    const before = Date.now()
    await lease.settle()
    // One successful request, but not a settlement: the entry stays queued on
    // its own ≥60s GET clock and the receipt is never re-posted. POO-409
    // re-review R1: the answer carries no server-side `run` closure, so the
    // client still owns the finish — this registry-less lease has a
    // single-request run (over once its own settle answered), so exactly one
    // legacy finish goes out alongside the banked poll.
    const entries = f.outbox.entries(scope.accountId, scope.adminOrigin)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.recovery?.pendingPoll).toBe(true)
    expect(entries[0]!.recovery?.nextPollAt).toBeGreaterThanOrEqual(before + BILLING_RECOVERY_PENDING_POLL_INTERVAL_MS)
    expect(entries[0]!.recovery?.nextPollAt).toBeLessThanOrEqual(Date.now() + BILLING_RECOVERY_PENDING_POLL_INTERVAL_MS)
    expect(f.events.filter(e => e[0] === 'finish')).toEqual([['finish', scope, lease.runId, { status: 'completed' }]])
    expect(lease.settlement()).toBe('pending')
  })

  test('a pending answer that carries the server-side run closure pays no finish', async () => {
    const f = setup()
    f.setSettleAnswer({ settlement: 'pending', run: { runId: 'pending-run', status: 'running' } })
    const lease = await f.coordinator().hooks(scope, () => true).beforeSend(facts)
    await lease.stage(result)
    await lease.settle()
    const entries = f.outbox.entries(scope.accountId, scope.adminOrigin)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.recovery?.pendingPoll).toBe(true)
    // The server closed (or owns the closure of) the run in this round trip —
    // no client-side finish may fight it.
    expect(f.events.filter(e => e[0] === 'finish')).toHaveLength(0)
    expect(lease.settlement()).toBe('pending')
  })

  test('an audited platform absorption retires the entry without a finish', async () => {
    const f = setup()
    f.setSettleAnswer({ settlement: 'no_charge', resolution: 'platform_absorbed' })
    const lease = await f.coordinator().hooks(scope, () => true).beforeSend(facts)
    await lease.stage(result)
    await lease.settle()
    expect(f.events.filter(e => e[0] === 'finish')).toHaveLength(0)
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    expect(lease.settlement()).toBe('no_charge')
  })

  test('a failed settle keeps the journaled receipt for recovery', async () => {
    const f = setup()
    f.setSettleAnswer('throw')
    const lease = await f.coordinator().hooks(scope, () => true).beforeSend(facts)
    await lease.stage(result)
    await lease.settle()
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)[0]!.phase).toBe('receipt')
  })
})

describe('recovery settlement negotiation', () => {
  function receiptJournal(): BillingOutbox<AssistantBillingJournalScope> {
    const box = new BillingOutbox<AssistantBillingJournalScope>(mkdtempSync(join(tmpdir(), 'polo-assistant-recover-')))
    dirs.push(join(tmpdir(), 'polo-assistant-recover-'))
    const runId = randomUUID(), requestId = randomUUID()
    box.stageAdmission(scope, runId, { ...facts, requestId, productSpaceId: scope.productSpaceId })
    box.stageReceipt(scope, { productSpaceId: scope.productSpaceId, runId, requestId, inputTokens: 1, outputTokens: 1, outputDisposition: 'usable', provenance: 'provider_final' })
    return box
  }

  test('a restarted sweep re-reads the capability and settles once', async () => {
    const f = setup()
    const box = receiptJournal()
    await new AssistantBillingCoordinator(box, () => f.transport).recover(scope.accountId, scope.adminOrigin)
    expect(f.events.filter(e => e[0] === 'settle')).toHaveLength(1)
    expect(f.events.filter(e => e[0] === 'report')).toHaveLength(0)
    expect(f.events.filter(e => e[0] === 'finish')).toHaveLength(0)
    expect(box.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  })

  test('an unreachable capability probe keeps the legacy two-step', async () => {
    const f = setup()
    const box = receiptJournal()
    f.setCapabilities('throw')
    await new AssistantBillingCoordinator(box, () => f.transport).recover(scope.accountId, scope.adminOrigin)
    expect(f.events.filter(e => e[0] === 'settle')).toHaveLength(0)
    expect(f.events.filter(e => e[0] === 'report')).toHaveLength(1)
    expect(f.events.filter(e => e[0] === 'finish')).toHaveLength(1)
    expect(box.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  })
})
