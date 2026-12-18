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
  outbox: BillingOutbox<AssistantBillingJournalScope>
  coordinator: AssistantBillingCoordinator
  setCapabilities(next: AssistantBillingCapabilities | 'throw'): void
  /** Either a fixed error, or a factory receiving the attempt's own identity. */
  setPrepareFailure(error: unknown | ((runId: string, requestId: string) => unknown)): void
}

function setup(): PrepareHarness {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-prepare-')); dirs.push(dir)
  const events: unknown[][] = []
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  let capabilities: AssistantBillingCapabilities | 'throw' = { preparation: true, recovery: false, settlement: false }
  let prepareFailure: unknown = undefined
  const transport: AssistantBillingTransport = {
    async capabilities(s) {
      expect(s).toEqual(scope)
      if (capabilities === 'throw') throw new Error('capability probe unreachable')
      events.push(['capabilities'])
      return capabilities
    },
    async prepare(s, runId, input) {
      expect(s).toEqual(scope)
      events.push(['prepare', runId, input])
      if (prepareFailure !== undefined) {
        throw typeof prepareFailure === 'function' ? prepareFailure(runId, input.requestId) : prepareFailure
      }
      return { request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false, runId }
    },
    async start(s, input) { expect(s).toEqual(scope); events.push(['start', input]) },
    async admit(s, runId, input) { expect(s).toEqual(scope); events.push(['admit', runId, input]); return { request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false } },
    async report(s, input) { events.push(['report', s, input]); return { settlement: 'confirmed' } },
    async inspect() { return { settlement: 'pending' } },
    async finish(s, runId, input) { events.push(['finish', s, runId, input]) },
  }
  return {
    events,
    outbox,
    coordinator: new AssistantBillingCoordinator(outbox, () => transport),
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

  test('an unreachable capability probe stages nothing', async () => {
    const f = setup()
    f.setCapabilities('throw')
    await expect(f.coordinator.hooks(scope, () => true).beforeSend(facts)).rejects.toThrow('capability probe unreachable')
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    expect(f.events).toHaveLength(0)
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
