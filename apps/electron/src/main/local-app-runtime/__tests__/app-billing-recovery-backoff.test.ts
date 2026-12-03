// POO-256 — channel fail-fast / per-entry backoff / rejected quarantine for
// the local App runtime outbox reconciliation. Deterministic injected clock.
import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AdminError } from '@polo-ai/shared/admin'
import { AppBillingOutbox, type AppBillingJournalScope } from '../app-billing-outbox'
import { LocalAppRuntimeCoordinator, type CoordinatorAdminAdapter } from '../runtime-coordinator'

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })))
function folder() { const d = mkdtempSync(join(tmpdir(), 'app-billing-backoff-')); dirs.push(d); return d }
const scope: AppBillingJournalScope = { accountId: 'account-a', adminOrigin: 'https://admin.example.com', productSpaceId: crypto.randomUUID(), artifactInstanceId: crypto.randomUUID(), artifactVersionId: crypto.randomUUID() }

function stageReceipt(outbox: AppBillingOutbox, runId = crypto.randomUUID()) {
  const requestId = crypto.randomUUID()
  outbox.stageAdmission(scope, runId, { productSpaceId: scope.productSpaceId, requestId, model: 'model', hostRequestId: `host-${crypto.randomUUID()}`, transportBaseUrl: 'https://api.example.com/v1/', credentialFingerprint: 'a'.repeat(64) })
  outbox.stageReceipt(scope, { productSpaceId: scope.productSpaceId, runId, requestId, inputTokens: 1, outputTokens: 2, outputDisposition: 'usable' as const, providerObservation: { version: 1 as const, state: 'missing' as const } })
  return { runId, requestId }
}

function coordinatorWith(outbox: AppBillingOutbox, directory: string, admin: CoordinatorAdminAdapter, now: () => number) {
  return new LocalAppRuntimeCoordinator({
    billingOutbox: new AppBillingOutbox(directory), admin, now,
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
