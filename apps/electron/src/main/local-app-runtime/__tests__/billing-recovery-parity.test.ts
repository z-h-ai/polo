// POO-247 BRC-06-PARITY — the assistant recovery sweep and the App outbox
// reconciliation MUST make identical decisions for the identical server
// answer. Every scenario drives BOTH coordinators with the same answer
// sequence on the shared billing surface (POST usage / GET request / PATCH
// finish), then compares the journal phases, files, replay counts and diag
// events strictly (the only allowed differences are the diag `source` and
// the `entryRef`, which hash path-specific scopes).
import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AdminError } from '@polo-ai/shared/admin'
import { disableDiagLog, enableDiagLog, readDiagTail } from '@polo-ai/shared/diagnostics'
import { BillingOutbox, type AssistantBillingJournalScope } from '@polo-ai/shared/admin/billing-outbox'
import { AssistantBillingCoordinator, type AssistantBillingFinishStatus, type AssistantBillingTransport } from '../../../../../../packages/server-core/src/runtime/assistant-billing'
import { AppBillingOutbox, type AppBillingJournalScope } from '../app-billing-outbox'
import { LocalAppRuntimeCoordinator, type CoordinatorAdminAdapter } from '../runtime-coordinator'

const dirs: string[] = []
afterEach(() => {
  disableDiagLog()
  dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true }))
})
function folder(prefix: string) { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d }

const runId = randomUUID(), requestId = randomUUID()
const assistantScope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: 'parity-account', adminOrigin: 'https://admin.example.com', productSpaceId: randomUUID() }
const appScope: AppBillingJournalScope = { accountId: 'parity-account', adminOrigin: 'https://admin.example.com', productSpaceId: randomUUID(), artifactInstanceId: randomUUID(), artifactVersionId: randomUUID() }
const admissionFacts = { model: 'parity-model', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.example/v1', credentialFingerprint: 'a'.repeat(64) }
const receiptFacts = { inputTokens: 5, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, provenance: 'provider_final' as const, outputDisposition: 'usable' as const, actualModel: 'parity-model', providerObservation: { version: 1 as const, state: 'observed' as const, providerRequestId: `provider-${randomUUID()}`, responseStatus: 200 } }

type SettlementAnswer = { settlement?: 'pending' | 'confirmed' | 'no_charge' }
type Answer = SettlementAnswer | { error: unknown }

interface Recorder {
  posts: string[]
  gets: string[]
  finishes: Array<{ runId: string; input: { status: AssistantBillingFinishStatus } }>
}

interface PathOutcome {
  files: number
  activeEntries: Array<{ phase: string; recoveryNotFoundAttempts?: number; recoveryPendingPoll?: boolean }>
  rejectedEntries: Array<{ phase: string; recoveryNotFoundAttempts?: number }>
  posts: number
  gets: number
  finishes: number
  diag: Array<Record<string, unknown>>
  rawDiag: Array<Record<string, unknown>>
}

interface Scenario {
  name: string
  /** POST usage answers, in order; the last one repeats. */
  usage?: Answer[]
  /** GET request answers, in order; the last one repeats. */
  get?: Answer[]
  /** thrown by the assistant's finish probe / finishAfterSettlement */
  finish?: unknown[]
  /** Receipt staged (POST path) vs admission-only (GET path). */
  withReceipt: boolean
  /** Clock steps (ms) between rounds; one round per step plus the first. */
  advances: number[]
}

/** One repeating answer sequence: the last answer repeats once exhausted. */
function answerSequence(sequence: Answer[], fallback: SettlementAnswer): () => Promise<SettlementAnswer> {
  let index = 0
  return async () => {
    const item = sequence.length > 0 ? sequence[Math.min(index, sequence.length - 1)]! : fallback
    index += 1
    if (item && typeof item === 'object' && 'error' in (item as Record<string, unknown>)) throw (item as { error: unknown }).error
    return item as SettlementAnswer
  }
}

function readQuarantineDiag(): Array<Record<string, unknown>> {
  return readDiagTail()
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(record => record.event === 'billing_entry_quarantined')
    .map(record => {
      // source and entryRef are path-specific by design; ts is wall-clock.
      const { source: _source, entryRef: _entryRef, ts: _ts, ...rest } = record
      return rest
    })
}

/** The raw on-disk records: used to assert the entryRef field exists with the
 * bounded 12-hex shape before it is stripped for cross-path comparison. */
function readRawQuarantineDiag(): Array<Record<string, unknown>> {
  return readDiagTail()
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(record => record.event === 'billing_entry_quarantined')
}

function outcomeWithDiag(dir: string, recorder: Recorder): PathOutcome {
  const outcome = finishOutcome(dir, recorder)
  outcome.rawDiag = readRawQuarantineDiag()
  outcome.diag = readQuarantineDiag()
  return outcome
}

function finishOutcome(dir: string, recorder: Recorder): PathOutcome {
  const reopened = new AppBillingOutbox(dir)
  const activeEntries = reopened.entries('parity-account', 'https://admin.example.com').map(entry => ({
    phase: entry.phase,
    ...(entry.recovery?.notFoundAttempts !== undefined ? { recoveryNotFoundAttempts: entry.recovery.notFoundAttempts } : {}),
    ...(entry.recovery?.pendingPoll !== undefined ? { recoveryPendingPoll: entry.recovery.pendingPoll } : {}),
  }))
  const rejectedEntries = reopened.rejectedEntries('parity-account', 'https://admin.example.com').map(entry => ({
    phase: entry.phase,
    ...(entry.recovery?.notFoundAttempts !== undefined ? { recoveryNotFoundAttempts: entry.recovery.notFoundAttempts } : {}),
  }))
  return {
    files: readdirSync(dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).length,
    activeEntries,
    rejectedEntries,
    posts: recorder.posts.length,
    gets: recorder.gets.length,
    finishes: recorder.finishes.length,
    diag: readQuarantineDiag(),
  rawDiag: [],
  }
}

async function runAssistant(scenario: Scenario, diagPath?: string): Promise<PathOutcome> {
  const dir = folder('parity-asst-')
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  outbox.stageAdmission(assistantScope, runId, { productSpaceId: assistantScope.productSpaceId, requestId, ...admissionFacts })
  if (scenario.withReceipt) {
    outbox.stageReceipt(assistantScope, { productSpaceId: assistantScope.productSpaceId, runId, requestId, ...receiptFacts })
  }
  const recorder: Recorder = { posts: [], gets: [], finishes: [] }
  const usage = answerSequence(scenario.usage ?? [], { settlement: 'confirmed' })
  const get = answerSequence(scenario.get ?? [], { settlement: 'confirmed' })
  let finishIndex = 0
  const transport: AssistantBillingTransport = {
    start: async () => {},
    admit: async () => { throw new Error('parity: never admit') },
    report: async (_s, input) => { recorder.posts.push(input.runId); return usage() },
    inspect: async (_s, _runId, inspectRequestId) => { recorder.gets.push(inspectRequestId); return get() },
    finish: async (_s, finishRunId, input) => {
      recorder.finishes.push({ runId: finishRunId, input })
      const error = scenario.finish?.[Math.min(finishIndex, (scenario.finish.length ?? 1) - 1)]
      finishIndex += 1
      if (error !== undefined) throw error
      return { runId: finishRunId, status: input.status, settlement: input.status === 'completed' ? 'confirmed' : 'no_charge' }
    },
  }
  let now = 1_000_000
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport, () => now, () => 0.5)
  if (diagPath) enableDiagLog({ filePath: diagPath })
  try {
    await coordinator.recover(assistantScope.accountId, assistantScope.adminOrigin)
    for (const step of scenario.advances) {
      now += step
      await coordinator.recover(assistantScope.accountId, assistantScope.adminOrigin)
    }
    const outcome = outcomeWithDiag(dir, recorder)
    return outcome
  } finally { if (diagPath) disableDiagLog() }
}

async function runApp(scenario: Scenario, diagPath?: string): Promise<PathOutcome> {
  const dir = folder('parity-app-')
  const outbox = new AppBillingOutbox(dir)
  outbox.stageAdmission(appScope, runId, { productSpaceId: appScope.productSpaceId, requestId, ...admissionFacts })
  if (scenario.withReceipt) {
    outbox.stageReceipt(appScope, { productSpaceId: appScope.productSpaceId, runId, requestId, inputTokens: receiptFacts.inputTokens, outputTokens: receiptFacts.outputTokens, outputDisposition: receiptFacts.outputDisposition, providerObservation: { version: 1 as const, state: 'missing' as const } })
  }
  const recorder: Recorder = { posts: [], gets: [], finishes: [] }
  const usage = answerSequence(scenario.usage ?? [], { settlement: 'confirmed' })
  const get = answerSequence(scenario.get ?? [], { settlement: 'confirmed' })
  const admin: CoordinatorAdminAdapter = {
    startAppRun: async () => { throw new Error('parity: never start') },
    getAppRequest: async (_getRunId, getRequestId) => {
      recorder.gets.push(getRequestId)
      const answer = await get()
      return { request: { requestId: getRequestId, state: 'admitted' }, settlement: answer.settlement ?? 'confirmed' }
    },
    recordAppUsage: async input => { recorder.posts.push(input.runId); return usage() },
    finishAppRun: async () => { throw new Error('parity: recovery never finishes') },
  }
  let now = 1_000_000
  const coordinator = new LocalAppRuntimeCoordinator({
    billingOutbox: new AppBillingOutbox(dir), admin, now: () => now, random: () => 0.5,
    createExecutor: () => { throw new Error('parity: never rerun AI') },
    resolveWorkspaceRoot: () => null, loadWorkspaceConfig: () => null, getDefaultLlmConnection: () => null,
  })
  if (diagPath) enableDiagLog({ filePath: diagPath })
  try {
    await coordinator.reconcileBillingOutbox(appScope.accountId, appScope.adminOrigin)
    for (const step of scenario.advances) {
      now += step
      await coordinator.reconcileBillingOutbox(appScope.accountId, appScope.adminOrigin)
    }
    const outcome = outcomeWithDiag(dir, recorder)
    return outcome
  } finally {
    if (diagPath) disableDiagLog()
    await coordinator.shutdown()
  }
}

const scenarios: Scenario[] = [
  { name: 'confirmed', usage: [{ settlement: 'confirmed' }], withReceipt: true, advances: [] },
  { name: 'no_charge', usage: [{ settlement: 'no_charge' }], withReceipt: true, advances: [] },
  {
    name: 'pending → confirmed (park, ≥60s GET)',
    usage: [{ settlement: 'pending' }],
    get: [{ settlement: 'confirmed' }],
    withReceipt: true,
    advances: [60_000],
  },
  { name: '400 → rejected quarantine', usage: [{ error: new AdminError('bad', 'VALIDATION_ERROR', { status: 400 }) }], withReceipt: true, advances: [] },
  { name: '404 receipt → immediate not_found quarantine', usage: [{ error: new AdminError('gone', 'NOT_FOUND', { status: 404 }) }], withReceipt: true, advances: [] },
  {
    name: '404 admission → bounded persisted convergence',
    // The admission GET 404s; the assistant's finish probe fails transiently
    // (500) exactly like the App path's probe-less counter, so both paths
    // converge through the SAME persisted attempt clock.
    get: [{ error: new AdminError('gone', 'NOT_FOUND', { status: 404 }) }],
    finish: [new AdminError('overloaded', 'SERVER_ERROR', { status: 500 })],
    withReceipt: false,
    advances: [30_000, 60_000],
  },
  { name: '409 idempotency_conflict → conflict quarantine', usage: [{ error: new AdminError('duplicate', 'idempotency_conflict', { status: 409 }) }], withReceipt: true, advances: [] },
  {
    name: 'pending + run_finalized 409 on finish → poll continues and settles',
    usage: [{ settlement: 'pending' }],
    get: [{ settlement: 'confirmed' }],
    finish: [new AdminError('finalized', 'run_finalized', { status: 409 })],
    withReceipt: true,
    advances: [60_000],
  },
  { name: '500 → entry backoff then settles', usage: [{ error: new AdminError('boom', 'SERVER_ERROR', { status: 500 }) }, { settlement: 'confirmed' }], withReceipt: true, advances: [30_000] },
  { name: '503 → channel backoff then settles', usage: [{ error: new AdminError('gateway', 'SERVER_ERROR', { status: 503 }) }, { settlement: 'confirmed' }], withReceipt: true, advances: [30_000] },
  { name: 'network → channel backoff then settles', usage: [{ error: new Error('socket hang up') }, { settlement: 'confirmed' }], withReceipt: true, advances: [30_000] },
]

it('BRC-06-PARITY: both recovery paths decide identically for identical answer sequences', async () => {
  for (const scenario of scenarios) {
    const assistant = await runAssistant(scenario)
    const app = await runApp(scenario)
    const label = `scenario[${scenario.name}]`
    expect(app.files, `${label}: files`).toBe(assistant.files)
    expect(app.activeEntries, `${label}: active entries`).toEqual(assistant.activeEntries)
    expect(app.rejectedEntries, `${label}: rejected entries`).toEqual(assistant.rejectedEntries)
    expect(app.posts, `${label}: POST usage replays`).toBe(assistant.posts)
    expect(app.gets, `${label}: GET request replays`).toBe(assistant.gets)
  }
}, 60_000)

it('BRC-06-PARITY: quarantine diagnostics carry the same fields on both paths (modulo source/entryRef)', async () => {
  const diagScenarios = scenarios.filter(s => s.name.includes('quarantine') || s.name.includes('404'))
  expect(diagScenarios.length).toBeGreaterThanOrEqual(4)
  for (const scenario of diagScenarios) {
    const assistant = await runAssistant(scenario, join(folder('parity-asst-diag-'), 'diag.log'))
    const app = await runApp(scenario, join(folder('parity-app-diag-'), 'diag.log'))
    const label = `diag scenario[${scenario.name}]`
    expect(app.diag.length, `${label}: event count`).toBe(assistant.diag.length)
    expect(app.diag, `${label}: event fields`).toEqual(assistant.diag)
    for (const raw of [...assistant.rawDiag, ...app.rawDiag]) {
      expect(typeof raw.entryRef, `${label}: entryRef`).toBe('string')
      expect((raw.entryRef as string)).toMatch(/^[0-9a-f]{12}$/)
      expect(raw.source === 'assistant' || raw.source === 'app', `${label}: source`).toBe(true)
      for (const banned of ['runId', 'requestId', 'path', 'receipt']) {
        expect(banned in raw, `${label}: no ${banned}`).toBe(false)
      }
    }
  }
}, 60_000)

it('BRC-06-PARITY: a pending receipt never re-posts on either path and a GET settles it', async () => {
  const scenario = scenarios.find(s => s.name.startsWith('pending → confirmed'))!
  const assistant = await runAssistant(scenario)
  const app = await runApp(scenario)
  // Exactly ONE POST forever — the pending answer parks the entry on GET.
  expect(assistant.posts).toBe(1)
  expect(app.posts).toBe(1)
  expect(assistant.gets).toBe(1)
  expect(app.gets).toBe(1)
  expect(app.files).toBe(0)
  expect(assistant.files).toBe(0)
}, 60_000)
