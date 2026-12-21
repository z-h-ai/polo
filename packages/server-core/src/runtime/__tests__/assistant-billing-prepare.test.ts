import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AdminError, type AssistantBillingCapabilities } from '../../../../shared/src/admin'
import { BillingOutbox, type AssistantBillingJournalScope } from '../../../../shared/src/admin/billing-outbox'
import { AssistantBillingCoordinator, type AssistantBillingTransport } from '../assistant-billing'
import { createAssistantBillingCapabilityCache } from '../assistant-billing-capability'

// POO-409 W1 (POO-194 route A): the combined assistant preparation. A
// deployment that advertises the preparation contract answers ONE prepare
// round trip instead of start+admit, while a deployment that predates it keeps
// the exact legacy two-step. Capability discovery is interface discovery —
// bounded per billing identity, never an authorization or balance verdict.

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })))

const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: randomUUID(), productSpaceId: randomUUID(), adminOrigin: 'https://admin.example' }
const facts = { model: 'deepseek-chat', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.example/v1', credentialFingerprint: 'b'.repeat(64) }
const result = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, provenance: 'provider_final' as const, outputDisposition: 'usable' as const, actualModel: 'deepseek-chat', providerObservation: { version: 1 as const, state: 'observed' as const, providerRequestId: 'provider-request', responseStatus: 200 } }

interface PrepareHarness {
  events: unknown[][]
  /** POO-409 W8: the journal state observed inside the prepare call, kept out
   * of `events` so the protocol assertions above stay byte-exact. */
  journalAtPrepare: unknown[]
  outbox: BillingOutbox<AssistantBillingJournalScope>
  admitted: BillingOutbox<AssistantBillingJournalScope> | undefined
  transport: AssistantBillingTransport
  coordinator: AssistantBillingCoordinator
  setCapabilities(next: AssistantBillingCapabilities | 'throw' | Error): void
  /** Either a fixed error, or a factory receiving the attempt's own identity. */
  setPrepareFailure(error: unknown | ((runId: string, requestId: string) => unknown)): void
}

function setup(admitted?: BillingOutbox<AssistantBillingJournalScope>): PrepareHarness {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-prepare-')); dirs.push(dir)
  const events: unknown[][] = []
  const journalAtPrepare: unknown[] = []
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  let capabilities: AssistantBillingCapabilities | 'throw' | Error = { preparation: true, recovery: false, settlement: false }
  let prepareFailure: unknown = undefined
  const transport: AssistantBillingTransport = {
    async capabilities(s) {
      expect(s).toEqual(scope)
      events.push(['capabilities'])
      if (capabilities === 'throw') throw new Error('capability probe unreachable')
      if (capabilities instanceof Error) throw capabilities
      return capabilities
    },
    async prepare(s, runId, input) {
      expect(s).toEqual(scope)
      // POO-409 W8: what is already on disk when the combined prepare answers.
      journalAtPrepare.push([outbox.entries(scope.accountId, scope.adminOrigin).length, admitted?.entries(scope.accountId, scope.adminOrigin).length ?? 0])
      events.push(['prepare', runId, input])
      if (prepareFailure !== undefined) {
        throw typeof prepareFailure === 'function' ? prepareFailure(runId, input.requestId) : prepareFailure
      }
      return { request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false, runId }
    },
    async start(s, input) { expect(s).toEqual(scope); events.push(['start', input]) },
    async admit(s, runId, input) { expect(s).toEqual(scope); events.push(['admit', runId, input]); return { request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false } },
    async report(s, input) { events.push(['report', s, input]); return { settlement: 'confirmed' } },
    async settle(s, runId, input) { events.push(['settle', s, runId, input]); return { settlement: 'confirmed' } },
    async inspect() { return { settlement: 'pending' } },
    async finish(s, runId, input) { events.push(['finish', s, runId, input]) },
  }
  return {
    events,
    journalAtPrepare,
    outbox,
    admitted,
    transport,
    coordinator: new AssistantBillingCoordinator(outbox, () => transport, Date.now, Math.random, admitted),
    setCapabilities(next) { capabilities = next },
    setPrepareFailure(error) { prepareFailure = error },
  }
}

describe('combined assistant preparation', () => {
  test('one prepare round trip replaces start+admit and returns the same identity', async () => {
    const f = setup()
    const hook = f.coordinator.hooks(scope, () => true)
    const lease = await hook.beforeSend(facts)
    expect(f.events.map(e => e[0])).toEqual(['capabilities', 'prepare'])
    const prepare = f.events.find(e => e[0] === 'prepare')!
    expect(prepare[2]).toMatchObject({ productSpaceId: scope.productSpaceId, model: facts.model, requestId: lease.requestId })
    expect(lease.runId).toBe(prepare[1] as string)
    expect(lease.providerCorrelation).toEqual({ header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) })
    // POO-409 W1: a deployment that advertises preparation but not recovery
    // keeps the legacy pre-stage journal timing — the admission intent is
    // already on disk when the prepare call goes out.
    const journal = f.outbox.entries(scope.accountId, scope.adminOrigin)
    expect(journal).toHaveLength(1)
    expect(journal[0]!.runId).toBe(lease.runId)
    expect(journal[0]!.admission.requestId).toBe(lease.requestId)
    await lease.stage(result); await lease.settle()
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    const report = f.events.find(e => e[0] === 'report')!
    expect(report[2]).toMatchObject({ runId: lease.runId, requestId: lease.requestId, productSpaceId: scope.productSpaceId })
  })

  test('a validated start_rejected receipt retires only this unsent attempt', async () => {
    const f = setup()
    f.setPrepareFailure((runId: string, requestId: string) => new AdminError('No credit', 'insufficient_credit', {
      status: 402,
      details: { assistantPreparation: { runId, requestId, phase: 'start_rejected' } },
    }))
    let observed: unknown
    try { await f.coordinator.hooks(scope, () => true).beforeSend(facts) } catch (error) { observed = error }
    expect(observed).toBeInstanceOf(AdminError)
    expect(f.events.map(e => e[0])).toEqual(['capabilities', 'prepare'])
    // The receipt names THIS attempt, and no provider request was sent —
    // retire the intent without a finish probe on a run that never existed.
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    expect(f.events.filter(e => e[0] === 'finish')).toHaveLength(0)
  })

  test('a refusal receipt naming another attempt is dropped, not trusted', async () => {
    const f = setup()
    f.setPrepareFailure(new AdminError('No credit', 'insufficient_credit', {
      status: 402,
      details: { assistantPreparation: { runId: randomUUID(), requestId: randomUUID(), phase: 'start_rejected' } },
    }))
    await expect(f.coordinator.hooks(scope, () => true).beforeSend(facts)).rejects.toBeInstanceOf(AdminError)
    // A combined prepare may have committed the start before answering, so an
    // unvalidated refusal cannot retire the intent: probe the run instead.
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
    expect(f.events.filter(e => e[0] === 'finish')).toHaveLength(1)
  })

  // POO-409 review M3: a failed probe is not an answer about the deployment's
  // contract — the admission falls back to the all-false capability set and
  // the legacy two-step instead of failing (the former behaviour pinned here
  // made every admission fail while /api/auth/config was unhealthy).
  test('a failed capability probe stages the legacy intent and admits over the legacy two-step', async () => {
    const f = setup()
    f.setCapabilities('throw')
    const lease = await f.coordinator.hooks(scope, () => true).beforeSend(facts)
    expect(f.events.map(e => e[0])).toEqual(['capabilities', 'start', 'admit'])
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
    await lease.stage(result); await lease.settle()
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  })

  test('a probe answered 429 falls back to the legacy two-step and settles by legacy report', async () => {
    const f = setup()
    f.setCapabilities(new AdminError('rate limited', 'rate_limited', { status: 429 }))
    const lease = await f.coordinator.hooks(scope, () => true).beforeSend(facts)
    expect(f.events.map(e => e[0])).toEqual(['capabilities', 'start', 'admit'])
    await lease.stage(result); await lease.settle()
    // The all-false capability set negotiated no combined settle: exactly one
    // legacy report, no v2 settle attempt.
    expect(f.events.filter(e => e[0] === 'report')).toHaveLength(1)
    expect(f.events.filter(e => e[0] === 'settle')).toHaveLength(0)
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  })

  test('a transport without the preparation contract keeps the legacy two-step', async () => {
    const f = setup()
    f.setCapabilities({ preparation: false, recovery: false, settlement: false })
    const lease = await f.coordinator.hooks(scope, () => true).beforeSend(facts)
    expect(f.events.map(e => e[0])).toEqual(['capabilities', 'start', 'admit'])
    expect(lease.runId).toBe(f.outbox.entries(scope.accountId, scope.adminOrigin)[0]!.runId)
    await lease.stage(result); await lease.settle()
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  })
})

describe('assistant billing capability cache', () => {
  function capabilitiesProbeLog(log: string[][]) {
    return async (scope: AssistantBillingJournalScope): Promise<AssistantBillingCapabilities> => {
      log.push([scope.adminOrigin, scope.accountId, scope.productSpaceId])
      return { preparation: true, recovery: false, settlement: false }
    }
  }
  const otherScope: AssistantBillingJournalScope = { ...scope, accountId: randomUUID() }

  test('one identity probes once per bounded window and again only after it expires', async () => {
    const log: string[][] = []
    let clock = 1_000
    const read = createAssistantBillingCapabilityCache(capabilitiesProbeLog(log), { now: () => clock })
    await read(scope); await read(scope); await read(scope)
    expect(log).toHaveLength(1)
    clock += 60_000
    await read(scope)
    expect(log).toHaveLength(2)
    expect(log[1]).toEqual(log[0])
  })

  test('a different billing identity never reuses another identity answer', async () => {
    const log: string[][] = []
    const read = createAssistantBillingCapabilityCache(capabilitiesProbeLog(log), { now: () => 1_000 })
    await read(scope); await read(otherScope)
    expect(log).toHaveLength(2)
    expect(log[1]![1]).not.toBe(log[0]![1])
  })

  // POO-409 W9: the key spans all three identity dimensions, so one deployment
  // or one product space can never serve another identity's answer.
  test('the cache key spans origin, account and product space', async () => {
    const log: string[][] = []
    const read = createAssistantBillingCapabilityCache(capabilitiesProbeLog(log), { now: () => 1_000 })
    const otherSpace = { ...scope, productSpaceId: randomUUID() }
    const otherOrigin = { ...scope, adminOrigin: 'https://other.example' }
    await read(scope); await read(otherSpace); await read(otherOrigin)
    expect(log).toHaveLength(3)
    expect(new Set(log.map(row => row.join('|')))).toHaveLength(3)
    expect(log[0]![2]).not.toBe(log[1]![2])
    expect(log[0]![0]).not.toBe(log[2]![0])
    // Re-reading each of them inside the same window probes no further.
    await read(scope); await read(otherSpace); await read(otherOrigin)
    expect(log).toHaveLength(3)
  })

  test('a failed probe is not cached and concurrent probes share one flight', async () => {
    let calls = 0
    const read = createAssistantBillingCapabilityCache(async () => {
      calls += 1
      if (calls <= 2) throw new Error('probe failed')
      return { preparation: true, recovery: false, settlement: false }
    }, { now: () => 1_000 })
    await expect(read(scope)).rejects.toThrow('probe failed')
    await expect(read(scope)).rejects.toThrow('probe failed')
    expect(calls).toBe(2)
    expect(await read(scope)).toEqual({ preparation: true, recovery: false, settlement: false })
    expect(calls).toBe(3)
    // Two waiters arriving together share the in-flight probe.
    const shared = createAssistantBillingCapabilityCache(capabilitiesProbeLog([]), { now: () => 1_000 })
    await Promise.all([shared(scope), shared(scope)])
    expect(await shared(scope)).toEqual({ preparation: true, recovery: false, settlement: false })
  })
})

// POO-409 W8 (POO-194 route A): the deferred admission journal. Only a
// deployment that also owns the offline recovery of an unknown prepare outcome
// may wait for the combined prepare to answer before anything is journaled, and
// that protocol writes its own `admitted/` directory — legacy entries in the
// root are never migrated or guessed at, and a disk failure never returns a
// send ticket.
describe('deferred admission journal', () => {
  function admittedOutbox(): BillingOutbox<AssistantBillingJournalScope> {
    const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-admitted-'))
    dirs.push(dir)
    return new BillingOutbox<AssistantBillingJournalScope>(join(dir, 'admitted'))
  }
  const bothCapabilities: AssistantBillingCapabilities = { preparation: true, recovery: true, settlement: false }

  test('a confirmed admission is journaled into admitted/ before the send ticket returns', async () => {
    const f = setup(admittedOutbox())
    f.setCapabilities(bothCapabilities)
    const hook = f.coordinator.hooks(scope, () => true)
    const leasePromise = hook.beforeSend(facts)
    const lease = await leasePromise
    // Nothing was on disk while the network was out: the intent only exists
    // once the admission is confirmed, and only in the deferred directory.
    expect(f.journalAtPrepare).toEqual([[0, 0]])
    const journal = f.admitted!.entries(scope.accountId, scope.adminOrigin)
    expect(journal).toHaveLength(1)
    expect(journal[0]!.runId).toBe(lease.runId)
    expect(journal[0]!.admission.requestId).toBe(lease.requestId)
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    await lease.stage(result); await lease.settle()
    expect(f.admitted!.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  })

  test('a journal write failure after a confirmed admission returns no send ticket', async () => {
    const admitted = admittedOutbox()
    const broken = {
      stageAdmission: () => { throw new Error('admission journal disk failure') },
      entries: () => [],
    } as unknown as BillingOutbox<AssistantBillingJournalScope>
    const f = setup(broken)
    f.setCapabilities(bothCapabilities)
    await expect(f.coordinator.hooks(scope, () => true).beforeSend(facts)).rejects.toThrow('admission journal disk failure')
    // The provider request was never sent against an admission this process
    // could not record: the run is retired authoritatively and nothing lingers.
    expect(f.events.filter(e => e[0] === 'finish')).toHaveLength(1)
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    expect(admitted.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  })

  test('a deployment advertising only preparation keeps the legacy timing and root directory', async () => {
    const admitted = admittedOutbox()
    const f = setup(admitted)
    const lease = await f.coordinator.hooks(scope, () => true).beforeSend(facts)
    // The intent is already on disk when the prepare goes out, and it lives in
    // the root journal exactly as the legacy protocol always did.
    expect(f.journalAtPrepare).toEqual([[1, 0]])
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)[0]!.runId).toBe(lease.runId)
    expect(admitted.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  })

  test('a restarted sweep retires entries the deferred protocol journaled', async () => {
    const admitted = admittedOutbox()
    const f = setup(admitted)
    f.setCapabilities({ preparation: true, recovery: true, settlement: true })
    const lease = await f.coordinator.hooks(scope, () => true).beforeSend(facts)
    await lease.stage(result)
    // A restart loses the live lease but not the journal: the sweep reads the
    // deferred directory under the same ring and settles the receipt once.
    const restarted = new AssistantBillingCoordinator(f.outbox, () => f.transport, Date.now, Math.random, admitted)
    await restarted.recover(scope.accountId, scope.adminOrigin)
    expect(f.events.filter(e => e[0] === 'settle')).toHaveLength(1)
    expect(f.events.filter(e => e[0] === 'report')).toHaveLength(0)
    expect(f.events.filter(e => e[0] === 'finish')).toHaveLength(0)
    expect(admitted.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  })
})
