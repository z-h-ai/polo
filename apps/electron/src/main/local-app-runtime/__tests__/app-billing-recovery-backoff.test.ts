// POO-256 — channel fail-fast / per-entry backoff / rejected quarantine for
// the local App runtime outbox reconciliation. Deterministic injected clock.
import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AdminError } from '@polo-ai/shared/admin'
import { disableDiagLog, enableDiagLog, readDiagTail } from '@polo-ai/shared/diagnostics'
import { AppBillingOutbox, type AppBillingJournalScope } from '../app-billing-outbox'
import { LocalAppRuntimeCoordinator, type CoordinatorAdminAdapter } from '../runtime-coordinator'

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })))
function folder() { const d = mkdtempSync(join(tmpdir(), 'app-billing-backoff-')); dirs.push(d); return d }
const scope: AppBillingJournalScope = { accountId: 'account-a', adminOrigin: 'https://admin.example.com', productSpaceId: crypto.randomUUID(), artifactInstanceId: crypto.randomUUID(), artifactVersionId: crypto.randomUUID() }

function stageReceipt(outbox: AppBillingOutbox, runId: string = crypto.randomUUID(), requestId: string = crypto.randomUUID(), entryScope: AppBillingJournalScope = scope) {
  outbox.stageAdmission(entryScope, runId, { productSpaceId: entryScope.productSpaceId, requestId, model: 'model', hostRequestId: `host-${crypto.randomUUID()}`, transportBaseUrl: 'https://api.example.com/v1/', credentialFingerprint: 'a'.repeat(64) })
  outbox.stageReceipt(entryScope, { productSpaceId: entryScope.productSpaceId, runId, requestId, inputTokens: 1, outputTokens: 2, outputDisposition: 'usable' as const, providerObservation: { version: 1 as const, state: 'missing' as const } })
  return { runId, requestId }
}

function coordinatorWith(outbox: AppBillingOutbox, directory: string, admin: CoordinatorAdminAdapter, now: () => number) {
  return new LocalAppRuntimeCoordinator({
    billingOutbox: new AppBillingOutbox(directory), admin, now,
    // POO-247: the per-entry backoff jitters ±20%; the zero-jitter random
    // keeps these deterministic clock boundaries exact.
    random: () => 0.5,
    createExecutor: () => { throw new Error('Recovery must never rerun AI') },
    resolveWorkspaceRoot: () => null, loadWorkspaceConfig: () => null, getDefaultLlmConnection: () => null,
  })
}

it('APP-BREC-01: a 401 stops the sweep after one post; the channel reopens only after its cooldown', async () => {
  const directory = folder(), outbox = new AppBillingOutbox(directory)
  stageReceipt(outbox); stageReceipt(outbox)
  const posts: string[] = []
  let now = 1_000_000
  const coordinator = coordinatorWith(outbox, directory, {
    startAppRun: async () => { throw new Error('never') },
    recordAppUsage: async input => { posts.push(input.runId); throw new AdminError('Unauthorized', 'UNAUTHORIZED', { status: 401 }) },
    finishAppRun: async () => { throw new Error('never') },
  }, () => now)
  try {
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(posts).toHaveLength(1)
    now += 29_000
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(posts).toHaveLength(1)
    now += 1_000
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(posts).toHaveLength(2)
    now += 30_000
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(posts).toHaveLength(2)
  } finally { await coordinator.shutdown() }
})

it('APP-BREC-02: a 500 only slows its own entry; the round still settles the rest and retries after cooldown', async () => {
  const directory = folder(), outbox = new AppBillingOutbox(directory)
  const failingRunId = crypto.randomUUID()
  stageReceipt(outbox, failingRunId); stageReceipt(outbox)
  const posts: string[] = []
  let now = 1_000_000, failFailing = true
  const coordinator = coordinatorWith(outbox, directory, {
    startAppRun: async () => { throw new Error('never') },
    recordAppUsage: async input => {
      posts.push(input.runId)
      if (input.runId === failingRunId && failFailing) throw new AdminError('boom', 'SERVER_ERROR', { status: 500 })
      return { settlement: 'confirmed' }
    },
    finishAppRun: async () => { throw new Error('never') },
  }, () => now)
  try {
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(1)
    expect(posts).toHaveLength(2)
    expect(outbox.entries(scope.accountId, scope.adminOrigin).map(entry => entry.runId)).toEqual([failingRunId])
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(posts).toHaveLength(2)
    failFailing = false
    now += 30_000
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(1)
    expect(posts).toHaveLength(3)
    expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  } finally { await coordinator.shutdown() }
})

it('APP-BREC-04: a 400 quarantines the journal entry instead of retrying forever', async () => {
  const directory = folder(), outbox = new AppBillingOutbox(directory)
  stageReceipt(outbox)
  const posts: string[] = []
  let now = 1_000_000
  const coordinator = coordinatorWith(outbox, directory, {
    startAppRun: async () => { throw new Error('never') },
    recordAppUsage: async input => { posts.push(input.runId); throw new AdminError('Bad request', 'VALIDATION_ERROR', { status: 400 }) },
    finishAppRun: async () => { throw new Error('never') },
  }, () => now)
  try {
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(posts).toHaveLength(1)
    const reopened = new AppBillingOutbox(directory)
    expect(reopened.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    expect(reopened.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
    now += 3_600_000
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(posts).toHaveLength(1)
  } finally { await coordinator.shutdown() }
})

it('APP-BREC-05: forty backing-off entries never starve one fresh entry (due-filter precedes the ring slice)', async () => {
  // The clock never advances: the fresh entry is the ONLY due one, proving
  // the due-filter — not the ring slice — serves it.
  const directory = folder(), outbox = new AppBillingOutbox(directory)
  for (let i = 0; i < 40; i++) stageReceipt(outbox)
  const posts: string[] = []
  let now = 1_000_000, failing = true
  const coordinator = coordinatorWith(outbox, directory, {
    startAppRun: async () => { throw new Error('never') },
    recordAppUsage: async input => {
      posts.push(input.runId)
      if (failing) throw new AdminError('boom', 'SERVER_ERROR', { status: 500 })
      return { settlement: 'confirmed' }
    },
    finishAppRun: async () => { throw new Error('never') },
  }, () => now)
  try {
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(posts).toHaveLength(32)
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(posts).toHaveLength(40)
    failing = false
    const fresh = stageReceipt(outbox)
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(1)
    expect(posts).toHaveLength(41)
    expect(posts[40]).toBe(fresh.runId)
    expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(40)
  } finally { await coordinator.shutdown() }
})

it('APP-BREC-06: resetBillingChannel reopens a 401-closed channel immediately (fresh admin session)', async () => {
  const directory = folder(), outbox = new AppBillingOutbox(directory)
  stageReceipt(outbox)
  const posts: string[] = []
  let now = 1_000_000
  const coordinator = coordinatorWith(outbox, directory, {
    startAppRun: async () => { throw new Error('never') },
    recordAppUsage: async input => { posts.push(input.runId); throw new AdminError('Unauthorized', 'UNAUTHORIZED', { status: 401 }) },
    finishAppRun: async () => { throw new Error('never') },
  }, () => now)
  try {
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(posts).toHaveLength(1)
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(posts).toHaveLength(1)
    // No cooldown elapses — only the re-login reset reopens the channel.
    coordinator.resetBillingChannel()
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(posts).toHaveLength(2)
  } finally { await coordinator.shutdown() }
})

it('APP-BREC-07: the local budget timeout is not a channel failure — the next sweep runs without a cooldown', async () => {
  // The 10s reconciliation budget is real (non-injectable setTimeout), so this
  // test legitimately takes ~10s — allow for it.
  const directory = folder(), outbox = new AppBillingOutbox(directory)
  stageReceipt(outbox)
  const posts: string[] = []
  let now = 1_000_000, hang = true
  const coordinator = coordinatorWith(outbox, directory, {
    startAppRun: async () => { throw new Error('never') },
    recordAppUsage: async input => {
      posts.push(input.runId)
      if (hang) return new Promise<never>(() => {})
      return { settlement: 'confirmed' }
    },
    finishAppRun: async () => { throw new Error('never') },
  }, () => now)
  try {
    // The sweep spends its whole budget on the hanging request and returns 0.
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(posts).toHaveLength(1)
    hang = false
    now += 1_000
    // The budget abort recorded neither channel cooldown nor entry backoff:
    // a slightly later sweep immediately retries the entry.
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(1)
    expect(posts).toHaveLength(2)
    expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  } finally { await coordinator.shutdown() }
}, 30_000)

it('APP-BREC-08: a pending 200 is a successful request — it parks the entry on the durable ≥60s GET poll and resets the channel', async () => {
  // Script: POST 401 → (cooldown) → POST 401 → ... → POST pending 200 parks
  // the entry and resets the channel counter → ≥60s later the GET 401 must
  // cost the FIRST escalation step again, because the pending 200 reset it.
  const postScript: Array<'unauthorized' | 'pending'> = ['unauthorized', 'pending']
  const directory = folder(), outbox = new AppBillingOutbox(directory)
  stageReceipt(outbox)
  const posts: string[] = []
  const gets: string[] = []
  let now = 1_000_000
  const coordinator = coordinatorWith(outbox, directory, {
    startAppRun: async () => { throw new Error('never') },
    getAppRequest: async input => {
      gets.push(input)
      return Promise.reject(new AdminError('Unauthorized', 'UNAUTHORIZED', { status: 401 }))
    },
    recordAppUsage: async input => {
      posts.push(input.runId)
      return (postScript.shift() ?? 'pending') === 'pending'
        ? { settlement: 'pending' as const }
        : Promise.reject(new AdminError('Unauthorized', 'UNAUTHORIZED', { status: 401 }))
    },
    finishAppRun: async () => { throw new Error('never') },
  }, () => now)
  try {
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(posts).toHaveLength(1)
    now += 30_000
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(posts).toHaveLength(2)
    // Pending is not a settlement: the entry stays on disk, not quarantined,
    // and it is durably parked on the GET poll.
    expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
    expect(outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    expect(outbox.entries(scope.accountId, scope.adminOrigin)[0]!.recovery?.pendingPoll).toBe(true)
    // BRC-02: the pending 200 parks the entry — the immediate sweep sends
    // NOTHING (no re-post, no early poll) even though the channel is open.
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(posts).toHaveLength(2)
    expect(gets).toHaveLength(0)
    // ≥60s after the pending answer: the poll runs as a GET, never a POST.
    now += 60_000
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(gets).toHaveLength(1)
    expect(posts).toHaveLength(2)
    // ...and that fresh GET 401 only re-closes the channel for the FIRST step
    // (30s), not the escalated second step (60s) the stale counter would have
    // produced.
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(gets).toHaveLength(1)
    now += 30_000
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    expect(gets).toHaveLength(2)
    expect(posts).toHaveLength(2)
  } finally { await coordinator.shutdown() }
})

// 3 rounds discriminate the ring-start advance: the new rule drains all 3 healthy entries
// within 3 rounds regardless of poisoned position 0–3, whereas the old (start + 32) % n rule
// starves at positions 0 and 2 and needs a 4th open round (5th sweep) at position 1.
it('APP-BREC-09: a channel break advances the ring start past the failing entry, so a status-less entry-local error cannot starve the rest', async () => {
  const directory = folder(), outbox = new AppBillingOutbox(directory)
  const ringScope: AppBillingJournalScope = {
    accountId: scope.accountId,
    adminOrigin: scope.adminOrigin,
    productSpaceId: '00000000-0000-4000-8000-0000000000a1',
    artifactInstanceId: '00000000-0000-4000-8000-0000000000a2',
    artifactVersionId: '00000000-0000-4000-8000-0000000000a3',
  }
  const poisoned = '00000000-0000-4000-8000-000000000001'
  const others = [
    '00000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000003',
    '00000000-0000-4000-8000-000000000004',
  ]
  for (const runId of [others[0]!, poisoned, others[1]!, others[2]!]) stageReceipt(outbox, runId, runId, ringScope)
  const attempted = new Set<string>()
  let now = 1_000_000
  const coordinator = coordinatorWith(outbox, directory, {
    startAppRun: async () => { throw new Error('never') },
    recordAppUsage: async input => {
      attempted.add(input.runId)
      // No `status`: a contract-violating 200 answer surfaces as AdminClient's
      // status-less SERVER_ERROR — channel by rule, but only this entry provokes it.
      if (input.runId === poisoned) throw new AdminError('malformed 200 payload', 'SERVER_ERROR')
      return { settlement: 'confirmed' as const }
    },
    finishAppRun: async () => { throw new Error('never') },
  }, () => now)
  try {
    for (let round = 0; round < 3; round++) {
      if (round > 0) now += 30_000
      await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)
    }
    for (const runId of others) expect(attempted.has(runId)).toBe(true)
    expect(outbox.entries(scope.accountId, scope.adminOrigin).map(entry => entry.runId)).toEqual([poisoned])
    expect(outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  } finally { await coordinator.shutdown() }
})

it('APP-BREC-10: quarantining an entry writes the billing_entry_quarantined diag event', async () => {
  const directory = folder(), outbox = new AppBillingOutbox(directory)
  stageReceipt(outbox)
  const diagDir = folder()
  let now = 1_000_000
  const coordinator = coordinatorWith(outbox, directory, {
    startAppRun: async () => { throw new Error('never') },
    recordAppUsage: async () => { throw new AdminError('duplicate', 'idempotency_conflict', { status: 409 }) },
    finishAppRun: async () => { throw new Error('never') },
  }, () => now)
  enableDiagLog({ filePath: join(diagDir, 'diag.log') })
  try {
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    // Conflict entries never replay and are excluded from entries().
    expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    const events = readDiagTail()
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(record => record.event === 'billing_entry_quarantined')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'conflict', phase: 'receipt', errorCode: 'idempotency_conflict', status: 409 })
  } finally {
    disableDiagLog()
    await coordinator.shutdown()
  }
})

it('APP-BREC-11: the quarantined diag event carries no runId / requestId / path identifiers', async () => {
  const directory = folder(), outbox = new AppBillingOutbox(directory)
  stageReceipt(outbox)
  const diagDir = folder()
  let now = 1_000_000
  const coordinator = coordinatorWith(outbox, directory, {
    startAppRun: async () => { throw new Error('never') },
    recordAppUsage: async () => { throw new AdminError('Bad request', 'VALIDATION_ERROR', { status: 400 }) },
    finishAppRun: async () => { throw new Error('never') },
  }, () => now)
  enableDiagLog({ filePath: join(diagDir, 'diag.log') })
  try {
    expect(await coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)).toBe(0)
    const events = readDiagTail()
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(record => record.event === 'billing_entry_quarantined')
    expect(events).toHaveLength(1)
    for (const key of ['runId', 'requestId', 'path', 'receipt']) {
      expect(events[0][key]).toBeUndefined()
    }
  } finally {
    disableDiagLog()
    await coordinator.shutdown()
  }
})
