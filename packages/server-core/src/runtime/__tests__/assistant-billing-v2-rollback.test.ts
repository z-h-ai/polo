import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AdminError, type AssistantBillingCapabilities } from '../../../../shared/src/admin'
import { BillingOutbox, type AssistantBillingJournalScope } from '../../../../shared/src/admin/billing-outbox'
import { AssistantBillingCoordinator, type AssistantBillingTransport } from '../assistant-billing'
import { createAssistantBillingCapabilityCache } from '../assistant-billing-capability'

// POO-409 review H1: a v2 route answered 404/405 while the 60s capability
// cache still claims the contract (Admin rolled back below v2). The stale
// answer must be invalidated and the SAME attempt must fall back to the
// legacy path — never quarantining a receipt over a missing route.
//
// The harness wires the capability cache exactly like the real transport
// (createAssistantBillingCapabilityCache + invalidateCapabilities), so the
// invalidation is the real cache operation: a re-probe inside the TTL window
// proves the cache was actually dropped.

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })))

const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: randomUUID(), productSpaceId: randomUUID(), adminOrigin: 'https://admin.example' }
const facts = { model: 'deepseek-chat', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.example/v1', credentialFingerprint: 'b'.repeat(64) }
const result = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, provenance: 'provider_final' as const, outputDisposition: 'usable' as const, actualModel: 'deepseek-chat', providerObservation: { version: 1 as const, state: 'observed' as const, providerRequestId: 'provider-request', responseStatus: 200 } }
const correlation = { request: { requestId: '', state: 'admitted' as const, providerCorrelation: { header: 'X-Polo-Request-Id' as const, nonce: 'a'.repeat(32) } }, idempotent: false }

interface RollbackHarness {
  events: string[]
  probes: AssistantBillingCapabilities[]
  outbox: BillingOutbox<AssistantBillingJournalScope>
  admitted: BillingOutbox<AssistantBillingJournalScope>
  coordinator: AssistantBillingCoordinator
  /** Flip the deployment to its rolled-back state: the prepare and settle
   * routes answer 404 (or 405) and the config probe stops advertising. */
  rollback(settleStatus?: 404 | 405): void
  /** What the config probe answers from now on (post-rollback discovery). */
  advertise(next: AssistantBillingCapabilities): void
}

function setup(): RollbackHarness {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-rollback-')); dirs.push(dir)
  const events: string[] = []
  const probes: AssistantBillingCapabilities[] = []
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const admitted = new BillingOutbox<AssistantBillingJournalScope>(join(dir, 'admitted'))
  let advertised: AssistantBillingCapabilities = { preparation: true, recovery: false, settlement: true }
  let rolledBack = false
  let settleStatus: 404 | 405 = 404
  // Fixed clock: without a real invalidation the TTL would keep serving the
  // first answer for the whole test.
  const cache = createAssistantBillingCapabilityCache(async () => {
    probes.push({ ...advertised })
    return { ...advertised }
  }, { now: () => 1_000 })
  const routeGone = () => new AdminError('route does not exist', 'NOT_FOUND', { status: settleStatus })
  const transport: AssistantBillingTransport = {
    async capabilities(s) { expect(s).toEqual(scope); events.push('capabilities'); return cache(s) },
    invalidateCapabilities: s => cache.invalidate(s),
    async prepare(s, runId, input) {
      expect(s).toEqual(scope)
      events.push('prepare')
      if (rolledBack) throw routeGone()
      return { ...correlation, request: { ...correlation.request, requestId: input.requestId }, runId }
    },
    async start(s, input) { expect(s).toEqual(scope); events.push('start'); expect(input.subjectKind).toBe('polo_assistant') },
    async admit(s, runId, input) {
      expect(s).toEqual(scope); events.push('admit')
      return { ...correlation, request: { ...correlation.request, requestId: input.requestId } }
    },
    async report(s, input) { events.push('report'); return { settlement: 'confirmed' } },
    async settle(s, runId, input) {
      expect(s).toEqual(scope); events.push('settle')
      if (rolledBack) throw routeGone()
      return { settlement: 'confirmed' }
    },
    async inspect() { return { settlement: 'pending' } },
    async finish(s, runId, input) { events.push(`finish:${input.status}`) },
  }
  return {
    events,
    probes,
    outbox,
    admitted,
    coordinator: new AssistantBillingCoordinator(outbox, () => transport, Date.now, Math.random, admitted),
    rollback(next = 404) { rolledBack = true; settleStatus = next },
    advertise(next) { advertised = next },
  }
}

test('stale settlement capability + settle 404: the legacy report retires the entry with no quarantine, and the next attempt re-probes', async () => {
  const f = setup()
  const lease = await f.coordinator.hooks(scope, () => true).beforeSend(facts)
  expect(f.probes).toEqual([{ preparation: true, recovery: false, settlement: true }])
  // Admin rolls back AFTER the admission went out over v2: the still-warm
  // cache claims settlement:true, so the post-end settle rides the v2 route.
  f.rollback()
  await lease.stage(result)
  await lease.settle()
  // Exactly one (rejected) settle attempt, then the legacy report plus the
  // legacy finish the legacy flow needs — and the receipt retires cleanly.
  expect(f.events).toEqual(['capabilities', 'prepare', 'settle', 'report', 'finish:completed'])
  expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  expect(f.outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  // The invalidation forced a fresh probe for the next attempt even though
  // the injected clock never left the TTL window. The post-rollback probe no
  // longer advertises, so the next attempt is legacy end to end: no v2 hop.
  f.advertise({ preparation: false, recovery: false, settlement: false })
  const second = await f.coordinator.hooks(scope, () => true).beforeSend(facts)
  expect(f.probes).toHaveLength(2)
  expect(f.events.slice(5)).toEqual(['capabilities', 'start', 'admit'])
  await second.stage(result)
  await second.settle()
  expect(f.events.filter(step => step === 'settle')).toHaveLength(1) // only the first attempt's 404
  expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
})

test('recovery sweep with a stale settlement capability: settle 404 retires the receipt through the legacy report (never markRejected)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-rollback-recover-')); dirs.push(dir)
  const f = setup()
  // The reviewer's exact incident shape: a receipt staged before the rollback,
  // recovered by the 30s tick while the cache still claims settlement:true.
  const requestId = randomUUID()
  const runId = randomUUID()
  f.outbox.stageAdmission(scope, runId, { ...facts, requestId, productSpaceId: scope.productSpaceId })
  f.outbox.stageReceipt(scope, { ...result, productSpaceId: scope.productSpaceId, runId, requestId })
  f.rollback(405) // 405 covers the second "route gone" status
  await f.coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(f.events).toEqual(['capabilities', 'settle', 'report', 'finish:completed'])
  expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  expect(f.outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  expect(f.admitted.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
})

test('combined prepare 404: legacy start+admit run exactly once each within the same attempt, in the legacy root journal', async () => {
  const f = setup()
  f.advertise({ preparation: true, recovery: false, settlement: false })
  f.rollback()
  const lease = await f.coordinator.hooks(scope, () => true).beforeSend(facts)
  // One rejected prepare, then exactly one legacy start and one legacy admit —
  // no second prepare, no duplicated admission.
  expect(f.events).toEqual(['capabilities', 'prepare', 'start', 'admit'])
  expect(lease.providerCorrelation).toEqual({ header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) })
  expect(lease.requestId).toBe(f.outbox.entries(scope.accountId, scope.adminOrigin)[0]!.admission.requestId)
  // The intent keeps the legacy timing contract's directory: root journal,
  // never the deferred admitted/ directory (the prepare route is gone).
  const root = f.outbox.entries(scope.accountId, scope.adminOrigin)
  expect(root).toHaveLength(1)
  expect(root[0]!.runId).toBe(lease.runId)
  expect(f.admitted.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  // The stale answer was invalidated: the next attempt re-probes within the
  // TTL, and the honest post-rollback answer drives the legacy two-step.
  f.advertise({ preparation: false, recovery: false, settlement: false })
  const second = await f.coordinator.hooks(scope, () => true).beforeSend(facts)
  expect(f.probes).toHaveLength(2)
  expect(f.events.slice(4)).toEqual(['capabilities', 'start', 'admit'])
  await lease.stage(result)
  await lease.settle()
  await second.stage(result)
  await second.settle()
  expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
})

test('a 404 carrying a validated assistantPreparation refusal is an application answer, not a missing route (re-review R2)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-rollback-annex-')); dirs.push(dir)
  const events: string[] = []
  const probes: AssistantBillingCapabilities[] = []
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const cache = createAssistantBillingCapabilityCache(async () => {
    probes.push({ preparation: true, recovery: false, settlement: false })
    return { preparation: true, recovery: false, settlement: false }
  }, { now: () => 1_000 })
  const transport: AssistantBillingTransport = {
    async capabilities() { events.push('capabilities'); return cache(scope) },
    invalidateCapabilities: () => cache.invalidate(scope),
    async prepare(_s, runId, input) {
      events.push('prepare')
      // The Admin prepare route's real deterministic refusal shape: 404
      // not_found "Billable ProductSpace not found" plus the validated annex
      // of THIS attempt. The route answered — the contract is alive.
      throw new AdminError('Billable ProductSpace not found', 'NOT_FOUND', {
        status: 404,
        details: { assistantPreparation: { runId, requestId: input.requestId, phase: 'start_rejected' } },
      })
    },
    start: async () => { events.push('start') },
    admit: async (_s, _runId, input) => ({ ...correlation, request: { ...correlation.request, requestId: input.requestId } }),
    report: async () => ({ settlement: 'confirmed' }),
    inspect: async () => ({ settlement: 'pending' }),
    finish: async () => { events.push('finish') },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport, Date.now, Math.random)
  await expect(coordinator.hooks(scope, () => true).beforeSend(facts)).rejects.toBeInstanceOf(AdminError)
  // Exactly zero legacy start/admit (and no compensation finish either — the
  // start was refused before committing) and zero cache invalidation: the
  // validated annex proves the route exists, so the H1 rollback fallback must
  // not fire.
  expect(events).toEqual(['capabilities', 'prepare'])
  expect(probes).toHaveLength(1)
  // The existing definitive-refusal rule discards the staged intent.
  expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  expect(outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
})

test('re-review N1: the legacy fallback stages the intent before its first network call (no untracked orphan)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-rollback-n1-')); dirs.push(dir)
  const events: string[] = []
  let rootRowsAtStart = -1
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const admitted = new BillingOutbox<AssistantBillingJournalScope>(join(dir, 'admitted'))
  const cache = createAssistantBillingCapabilityCache(async () => ({ preparation: true, recovery: true, settlement: false }), { now: () => 1_000 })
  const transport: AssistantBillingTransport = {
    async capabilities() { events.push('capabilities'); return cache(scope) },
    invalidateCapabilities: () => cache.invalidate(scope),
    async prepare() { events.push('prepare'); throw new AdminError('route does not exist', 'NOT_FOUND', { status: 404 }) },
    async start() { events.push('start'); rootRowsAtStart = readdirSync(dir).filter(name => name.endsWith('.json')).length },
    async admit(_s, _runId, input) { events.push('admit'); return { ...correlation, request: { ...correlation.request, requestId: input.requestId } } },
    report: async () => ({ settlement: 'confirmed' }),
    inspect: async () => ({ settlement: 'pending' }),
    finish: async () => { events.push('finish') },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport, Date.now, Math.random, admitted)
  const lease = await coordinator.hooks(scope, () => true).beforeSend(facts)
  // The deferred protocol was armed (recovery advertised), the prepare route
  // was gone, and the legacy start found the intent ALREADY durably staged in
  // the ROOT journal — exactly one, before any fallback network call. A start
  // result unknown from here on can never strand an untracked orphan run.
  expect(events).toEqual(['capabilities', 'prepare', 'start', 'admit'])
  expect(rootRowsAtStart).toBe(1)
  expect(lease.requestId).toBe(outbox.entries(scope.accountId, scope.adminOrigin)[0]!.admission.requestId)
  expect(admitted.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  // The receipt journals into the same root entry and retires cleanly.
  await lease.stage(result)
  await lease.settle()
  expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
})

test('a v2 prepare refusal that is NOT a missing route keeps the existing semantics (no fallback, no invalidation)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-rollback-deny-')); dirs.push(dir)
  const events: string[] = []
  const probes: AssistantBillingCapabilities[] = []
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const cache = createAssistantBillingCapabilityCache(async () => {
    probes.push({ preparation: true, recovery: false, settlement: false })
    return { preparation: true, recovery: false, settlement: false }
  }, { now: () => 1_000 })
  let failure: unknown = new AdminError('No credit', 'insufficient_credit', { status: 402 })
  const transport: AssistantBillingTransport = {
    async capabilities() { events.push('capabilities'); return cache(scope) },
    invalidateCapabilities: () => cache.invalidate(scope),
    async prepare(_s, _runId, input) {
      events.push('prepare')
      throw typeof failure === 'function' ? (failure as (runId: string) => unknown)(randomUUID()) : failure
    },
    start: async () => { events.push('start') },
    admit: async (_s, _runId, input) => ({ ...correlation, request: { ...correlation.request, requestId: input.requestId } }),
    report: async () => ({ settlement: 'confirmed' }),
    inspect: async () => ({ settlement: 'pending' }),
    finish: async () => { events.push('finish') },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport, Date.now, Math.random)
  // A deterministic refusal WITHOUT a validated receipt of this attempt keeps
  // the reviewed compensation semantics: probe the run with finish('failed'),
  // keep the staged intent for recovery — no legacy retry, no invalidation.
  await expect(coordinator.hooks(scope, () => true).beforeSend(facts)).rejects.toBeInstanceOf(AdminError)
  expect(events).toEqual(['capabilities', 'prepare', 'finish'])
  expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
  // A deterministic refusal is not a missing route: the cached answer stays.
  expect(probes).toHaveLength(1)
})
