import { afterEach, expect, test } from 'bun:test'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AdminClient } from '@polo-ai/shared/admin'
import { BillingOutbox, type AssistantBillingJournalScope } from '../../../../shared/src/admin/billing-outbox'
import { AssistantBillingCoordinator, AssistantBillingSessionRunRegistry, type AssistantBillingFinishStatus } from '../assistant-billing'
import { createAssistantBillingTransport } from '../assistant-billing-transport'

// POO-409 re-review R1: a settle answered `pending` WITHOUT a server-side
// `run` closure leaves the run open — "the client still owns the finish".
// Exactly ONE legacy finish (PATCH /api/billing/runs/{runId}) must go out once
// the run is over, while the durably-pending receipt keeps its ≥60s GET poll
// and is never re-posted. Real HTTP over the real AdminClient, fed by the
// recorded v2 Admin config (preparation + settlement advertised, recovery
// dormant — a real deployment never advertises recovery).

const RECORDED_ADMIN_CONFIG = { phoneAuthEnabled: false, assistantPreparationVersion: 1, assistantSettlementVersion: 1, selfRegistrationEnabled: true, browserLoginEnabled: true }

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })))

const facts = { model: 'pending-finish-model', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.example/v1', credentialFingerprint: 'b'.repeat(64) }
const result = { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, provenance: 'provider_final' as const, outputDisposition: 'usable' as const, actualModel: 'pending-finish-model', providerObservation: { version: 1 as const, state: 'observed' as const, providerRequestId: 'provider-request', responseStatus: 200 } }

interface PendingFinishHarness {
  scope: AssistantBillingJournalScope
  coordinator: AssistantBillingCoordinator
  finishRun(runId: string, status: AssistantBillingFinishStatus): Promise<unknown>
  bumpClock(ms: number): void
  setFinishMode(mode: 'ok' | 'fail'): void
  hops(): { settles: number; usages: number; legacyStarts: number; finishes: Array<{ runId: string; status?: string; ok: boolean }> }
  journal(): ReturnType<BillingOutbox<AssistantBillingJournalScope>['entries']>
}

function withHarness(run: (f: PendingFinishHarness) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'polo-pending-finish-')); dirs.push(dir)
  let nowMs = Date.now()
  let finishMode: 'ok' | 'fail' = 'ok'
  let settlePosts = 0, usagePosts = 0, legacyStarts = 0
  const finishes: Array<{ runId: string; status?: string; ok: boolean }> = []
  const unexpected: string[] = []
  const server = createServer(async (req, res) => {
    let text = ''; for await (const b of req) text += b
    const input = text ? JSON.parse(text) : {}
    const path = req.url || '/'
    const json = (status: number, body: unknown) => { if (!res.destroyed) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) } }
    if (req.method === 'GET' && path === '/api/auth/config') return json(200, { ...RECORDED_ADMIN_CONFIG })
    if (req.method === 'POST' && path === '/api/billing/assistant-requests') {
      return json(201, { request: { requestId: input.admission.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false, runId: input.runId })
    }
    if (req.method === 'POST' && /^\/api\/billing\/assistant-requests\/[^/]+\/settlement$/.test(path)) {
      settlePosts += 1
      // R1's exact shape: a `pending` 200 WITHOUT a `run` key — the server did
      // not finish the run, so the client still owns the finish.
      return json(200, { receipt: null, recorded: false, idempotent: false, settlement: 'pending', request: { requestId: input.usage.requestId } })
    }
    if (req.method === 'GET' && /^\/api\/billing\/runs\/[^/]+\/requests\/[^/]+$/.test(path)) {
      const requestId = path.split('/')[6]!
      return json(200, { request: { requestId, state: 'confirmed' }, settlement: 'confirmed' })
    }
    if (req.method === 'PATCH' && /^\/api\/billing\/runs\/[^/]+$/.test(path)) {
      const runId = path.split('/')[4]!
      if (finishMode === 'fail') { finishes.push({ runId, status: input.status, ok: false }); return json(500, { error: 'SERVER_ERROR', message: 'fixture finish outage' }) }
      finishes.push({ runId, status: input.status, ok: true })
      return json(200, { run: { runId, status: input.status }, idempotent: false, settlement: 'confirmed' })
    }
    if (req.method === 'POST' && path === '/api/billing/runs') { legacyStarts += 1; return json(201, { run: { runId: input.runId, status: 'running' }, idempotent: false }) }
    if (req.method === 'POST' && path === '/api/billing/usage') { usagePosts += 1; return json(200, { receipt: { requestId: input.requestId }, recorded: true, idempotent: false, settlement: 'confirmed' }) }
    unexpected.push(`${req.method} ${path}`)
    json(500, { error: 'fixture_unexpected' })
  })
  return new Promise<void>(resolveListen => {
    server.listen(0, '127.0.0.1', () => resolveListen())
  }).then(async () => {
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: randomUUID(), productSpaceId: randomUUID(), adminOrigin: origin }
    const client = new AdminClient(origin)
    const transport = createAssistantBillingTransport(async original => {
      if (original.accountId !== scope.accountId || original.adminOrigin !== origin) throw new Error('wrong original scope')
      return { client, accessToken: 'pending-finish-token' }
    })
    const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
    const coordinator = new AssistantBillingCoordinator(outbox, () => transport, () => nowMs, Math.random)
    const f: PendingFinishHarness = {
      scope,
      coordinator,
      // Mirrors exactly what the hooks closure registers per run (the real
      // finisher over the same transport; self-finalization recording happens
      // inside the hooks closure's own finisher when the run came from
      // beforeSend).
      finishRun: (runId, status) => transport.finish(scope, runId, { status }),
      bumpClock: ms => { nowMs += ms },
      setFinishMode: mode => { finishMode = mode },
      hops: () => ({ settles: settlePosts, usages: usagePosts, legacyStarts, finishes: [...finishes] }),
      journal: () => outbox.entries(scope.accountId, origin),
    }
    try {
      await run(f)
      expect(unexpected).toEqual([])
    } finally {
      server.closeAllConnections?.()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
}

test('pending without a run closure on a normally completed single-request turn finishes exactly once via the registry', async () => {
  await withHarness(async f => {
    const runs = new AssistantBillingSessionRunRegistry()
    const lease = await f.coordinator.hooks(f.scope, () => true, runs).beforeSend(facts)
    await lease.stage(result)
    await lease.settle()
    // The pending answer was banked as the durable poll; the owed finish is
    // NOT dispatched at settle time (a multi-request run could still admit).
    expect(f.hops()).toMatchObject({ settles: 1, usages: 0, legacyStarts: 0 })
    expect(f.hops().finishes).toEqual([])
    const entries = f.journal()
    expect(entries).toHaveLength(1)
    expect(entries[0]!.recovery?.pendingPoll).toBe(true)
    // The 30 s recover tick dispatches the owed finish through the registry.
    await runs.retryPendingFinishes()
    expect(f.hops().finishes).toEqual([{ runId: lease.runId, status: 'completed', ok: true }])
    // +61 s: the poll returns confirmed → the entry retires and the PATCH
    // count stays exactly one (the finish was already issued above).
    f.bumpClock(61_000)
    await f.coordinator.recover(f.scope.accountId, f.scope.adminOrigin)
    expect(f.journal()).toHaveLength(0)
    expect(f.hops().finishes).toHaveLength(1)
    expect(f.hops().settles).toBe(1)
  })
}, 20000)

test('a two-request run: request 1 pending while the turn continues stays un-PATCHed until the turn ends', async () => {
  await withHarness(async f => {
    const runs = new AssistantBillingSessionRunRegistry()
    const lease = await f.coordinator.hooks(f.scope, () => true, runs).beforeSend(facts)
    await lease.stage(result)
    await lease.settle() // request 1 answers pending without a run closure
    expect(f.hops().finishes).toEqual([])
    // The same run admits its next request (a multi-request run in the middle
    // of a tool loop): the admission re-enters through `track()`, which
    // revokes the finish the pending settle owed.
    runs.track(lease.runId, status => f.finishRun(lease.runId, status))
    await runs.retryPendingFinishes() // the tick finds nothing owed
    expect(f.hops().finishes).toEqual([])
    // The turn ends: the run's final settle also answers pending without a
    // closure, the owed finish is re-marked — and the tick dispatches exactly
    // one.
    runs.requestFinishWhenOver(lease.runId, 'completed')
    await runs.retryPendingFinishes()
    expect(f.hops().finishes).toEqual([{ runId: lease.runId, status: 'completed', ok: true }])
    expect(f.hops().settles).toBe(1)
  })
}, 20000)

test('an acknowledged stop leaves no extra finish, and a transiently failed stop keeps its cancelled precedence', async () => {
  await withHarness(async f => {
    // Phase A: the stop finish is acknowledged → the run is retired → the
    // pending answer owes nothing.
    {
      const runs = new AssistantBillingSessionRunRegistry()
      const lease = await f.coordinator.hooks(f.scope, () => true, runs).beforeSend(facts)
      await lease.stage(result)
      expect(await runs.finishRun(lease.runId, 'cancelled')).toBe(true)
      expect(f.hops().finishes).toEqual([{ runId: lease.runId, status: 'cancelled', ok: true }])
      await lease.settle() // pending without a run closure — the run is retired
      await runs.retryPendingFinishes()
      expect(f.hops().finishes).toHaveLength(1) // zero extra PATCH
    }
    // Phase B: the stop finish fails transiently → the pending settle's owed
    // `completed` must NOT downgrade the remembered `cancelled`.
    {
      const beforePhaseB = f.hops().finishes.length
      const runs = new AssistantBillingSessionRunRegistry()
      const lease = await f.coordinator.hooks(f.scope, () => true, runs).beforeSend(facts)
      await lease.stage(result)
      f.setFinishMode('fail')
      expect(await runs.finishRun(lease.runId, 'cancelled')).toBe(false)
      f.setFinishMode('ok')
      await lease.settle() // pending without a run closure
      await runs.retryPendingFinishes()
      expect(f.hops().finishes.slice(beforePhaseB)).toEqual([
        { runId: lease.runId, status: 'cancelled', ok: false },
        { runId: lease.runId, status: 'cancelled', ok: true },
      ])
      expect(f.hops().finishes.slice(beforePhaseB).filter(finish => finish.ok)).toHaveLength(1)
    }
  })
}, 20000)

test('a transient finish failure is retried by the next tick without re-posting the receipt', async () => {
  await withHarness(async f => {
    const runs = new AssistantBillingSessionRunRegistry()
    const lease = await f.coordinator.hooks(f.scope, () => true, runs).beforeSend(facts)
    await lease.stage(result)
    await lease.settle()
    f.setFinishMode('fail')
    await runs.retryPendingFinishes()
    expect(f.hops().finishes).toEqual([{ runId: lease.runId, status: 'completed', ok: false }])
    // The durably pending receipt is never re-posted: still one settle POST,
    // zero usage POSTs, and the entry keeps its pending-poll clock.
    expect(f.hops()).toMatchObject({ settles: 1, usages: 0 })
    expect(f.journal()[0]!.recovery?.pendingPoll).toBe(true)
    f.setFinishMode('ok')
    await runs.retryPendingFinishes()
    expect(f.hops().finishes).toEqual([
      { runId: lease.runId, status: 'completed', ok: false },
      { runId: lease.runId, status: 'completed', ok: true },
    ])
    expect(f.hops().settles).toBe(1)
  })
}, 20000)

test('a registry-less managed lease finishes its single-request run directly at the pending settle', async () => {
  await withHarness(async f => {
    const lease = await f.coordinator.hooks(f.scope, () => true).beforeSend(facts)
    await lease.stage(result)
    await lease.settle()
    // A lease's run is single-request by construction, so the run is over the
    // moment its own settle answers — the finish goes out directly.
    expect(f.hops().finishes).toEqual([{ runId: lease.runId, status: 'completed', ok: true }])
    expect(f.hops()).toMatchObject({ settles: 1, usages: 0, legacyStarts: 0 })
    expect(f.journal()[0]!.recovery?.pendingPoll).toBe(true)
    expect(lease.settlement()).toBe('pending')
  })
}, 20000)
