import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AdminError } from '../../../../shared/src/admin'
import { BillingOutbox, type AssistantBillingJournalScope } from '../../../../shared/src/admin/billing-outbox'
import { AssistantBillingCoordinator, type AssistantBillingTransport } from '../assistant-billing'
import { readAssistantBillingProtocol, resetAssistantBillingProtocolForTests } from '../assistant-billing-protocol'

// POO-437 review (high): the admission protocol a turn rode must come from
// the billing module itself, not be inferred from diagnostic records (the
// old `settledAt` heuristic rode the same lease under BOTH protocols, so
// `legacy` was unreachable). The coordinator records each attempt's
// negotiated protocol per journal scope at the exact decision points; these
// tests pin the recording — the turn tracker only reads it.
//
// Behavior neutrality: the recording is two synchronous in-memory writes per
// admission attempt — no new network call, no negotiation or cache change
// (every other assistant-billing test in this directory passing unchanged is
// the neutrality proof).

const dirs: string[] = []
afterEach(() => {
  resetAssistantBillingProtocolForTests()
  dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true }))
})

const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: randomUUID(), productSpaceId: randomUUID(), adminOrigin: 'https://admin.example' }
const otherScope: AssistantBillingJournalScope = { ...scope, accountId: randomUUID() }
const facts = { model: 'deepseek-chat', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.example/v1', credentialFingerprint: 'b'.repeat(64) }
const correlation = { request: { requestId: '', state: 'admitted' as const, providerCorrelation: { header: 'X-Polo-Request-Id' as const, nonce: 'a'.repeat(32) } }, idempotent: false as const }

interface Harness {
  coordinator: AssistantBillingCoordinator
  /** Flip whether the v2 prepare route answers or 404s. */
  setRouteGone(gone: boolean): void
}

function setup(advertised: { preparation: boolean; recovery?: boolean; settlement?: boolean }): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'polo-billing-protocol-')); dirs.push(dir)
  let routeGone = false
  const transport: AssistantBillingTransport = {
    async capabilities() { return { preparation: advertised.preparation, recovery: advertised.recovery ?? false, settlement: advertised.settlement ?? false } },
    async prepare(_s, runId, input) {
      if (routeGone) throw new AdminError('route does not exist', 'NOT_FOUND', { status: 404 })
      return { ...correlation, request: { ...correlation.request, requestId: input.requestId }, runId }
    },
    async start() {},
    async admit(_s, _runId, input) { return { ...correlation, request: { ...correlation.request, requestId: input.requestId } } },
    async report() { return { settlement: 'confirmed' as const } },
    async inspect() { return { settlement: 'pending' as const } },
    async finish() {},
  }
  return {
    coordinator: new AssistantBillingCoordinator(
      new BillingOutbox<AssistantBillingJournalScope>(dir),
      () => transport,
      Date.now, Math.random,
      new BillingOutbox<AssistantBillingJournalScope>(join(dir, 'admitted')),
    ),
    setRouteGone(gone: boolean) { routeGone = gone },
  }
}

test('a negotiated v2 prepare records `v2` for the scope', async () => {
  const f = setup({ preparation: true })
  expect(readAssistantBillingProtocol(scope)).toBeNull()
  await f.coordinator.hooks(scope, () => true).beforeSend(facts)
  expect(readAssistantBillingProtocol(scope)).toBe('v2')
})

test('a legacy two-step negotiation (no advertised preparation) records `legacy`', async () => {
  const f = setup({ preparation: false })
  await f.coordinator.hooks(scope, () => true).beforeSend(facts)
  expect(readAssistantBillingProtocol(scope)).toBe('legacy')
})

test('a v2 prepare route answering 404 re-records `legacy` — the protocol the attempt really used', async () => {
  const f = setup({ preparation: true })
  f.setRouteGone(true)
  await f.coordinator.hooks(scope, () => true).beforeSend(facts)
  expect(readAssistantBillingProtocol(scope)).toBe('legacy')
})

test('a failed capability probe rides the legacy two-step and records `legacy`', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-billing-protocol-probe-')); dirs.push(dir)
  const transport: AssistantBillingTransport = {
    // The probe throwing is NOT an answer about the contract: the attempt
    // still runs (over the legacy two-step) and must record what it used.
    async capabilities() { throw new Error('config endpoint down') },
    async start() {},
    async admit(_s, _runId, input) { return { ...correlation, request: { ...correlation.request, requestId: input.requestId } } },
    async report() { return { settlement: 'confirmed' as const } },
    async inspect() { return { settlement: 'pending' as const } },
    async finish() {},
  }
  const coordinator = new AssistantBillingCoordinator(new BillingOutbox<AssistantBillingJournalScope>(dir), () => transport, Date.now, Math.random)
  await coordinator.hooks(scope, () => true).beforeSend(facts)
  expect(readAssistantBillingProtocol(scope)).toBe('legacy')
})

test('the record is per scope: a negotiation for one scope never answers for another', async () => {
  const f = setup({ preparation: true })
  await f.coordinator.hooks(scope, () => true).beforeSend(facts)
  expect(readAssistantBillingProtocol(scope)).toBe('v2')
  expect(readAssistantBillingProtocol(otherScope)).toBeNull()
})

test('a later attempt overwrites the scope\u2019s recorded protocol', async () => {
  const f = setup({ preparation: true })
  await f.coordinator.hooks(scope, () => true).beforeSend(facts)
  expect(readAssistantBillingProtocol(scope)).toBe('v2')
  const legacy = setup({ preparation: false })
  await legacy.coordinator.hooks(scope, () => true).beforeSend(facts)
  expect(readAssistantBillingProtocol(scope)).toBe('legacy')
})
