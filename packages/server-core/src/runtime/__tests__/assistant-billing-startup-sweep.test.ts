// POO-424 BILL-STOP-04 — the once-per-process startup sweep: when the billing
// transport is first wired (app start / session rebuild), journaled runs a
// previous process left behind are finished 'unknown' exactly once; re-wiring
// the transport later in the same process must NOT sweep again (live sessions
// own their runs by then). Runs against the real module singleton and the real
// journal directory, so it lives in its own file and imports everything
// DYNAMICALLY after POLO_AI_CONFIG_DIR is set — the singleton's CONFIG_DIR is
// resolved at first import, and a static import would freeze it to the home
// directory (sweeping a journal this test never staged).
import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
// Type-only imports are erased at runtime: they must never load the modules
// that resolve CONFIG_DIR (the value imports below stay dynamic, after the
// env override).
import type { AssistantBillingJournalScope } from '@polo-ai/shared/admin/billing-outbox'
import type { AssistantBillingTransport } from '../assistant-billing'

const root = mkdtempSync(join(tmpdir(), 'polo-assistant-startup-sweep-'))
const originalConfig = process.env.POLO_AI_CONFIG_DIR
process.env.POLO_AI_CONFIG_DIR = root

const { CONFIG_DIR } = await import('@polo-ai/shared/config')
const { disableDiagLog } = await import('@polo-ai/shared/diagnostics')
const { BillingOutbox } = await import('@polo-ai/shared/admin/billing-outbox')
const { setAssistantBillingTransport } = await import('../assistant-billing')

disableDiagLog()
// Fail fast instead of pointing the singleton at the developer's real journal.
expect(CONFIG_DIR).toBe(root)

const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: 'account-owned', productSpaceId: randomUUID(), adminOrigin: 'https://admin.owned.invalid' }
const admissionOf = (requestId: string) => ({ productSpaceId: scope.productSpaceId, requestId, model: 'owned-model', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.owned.invalid/v1', credentialFingerprint: 'c'.repeat(64) })
const outbox = new BillingOutbox<AssistantBillingJournalScope>(join(CONFIG_DIR, 'assistant-billing'))
const orphanOne = randomUUID(), orphanTwo = randomUUID()
outbox.stageAdmission(scope, orphanOne, admissionOf(randomUUID()))
outbox.stageAdmission(scope, orphanTwo, admissionOf(randomUUID()))
// Review F5: orphanTwo's receipt is one the server already answered `pending`
// (recovery.pendingPoll) — an acknowledged sweep candidate. A receipt whose
// report never landed would have to stay for its own report; finishing it
// first is exactly what F5 removed.
outbox.stageReceipt(scope, { productSpaceId: scope.productSpaceId, runId: orphanTwo, requestId: outbox.entries(scope.accountId, scope.adminOrigin).find(entry => entry.runId === orphanTwo)!.admission.requestId, inputTokens: 2, outputTokens: 1, outputDisposition: 'unknown', terminalReason: 'transport_interrupted' })
outbox.markPendingPoll(outbox.entries(scope.accountId, scope.adminOrigin).find(entry => entry.runId === orphanTwo)!.key, Date.now() + 60_000)

const finishCalls: Array<{ runId: string; status: string }> = []
const makeTransport = (): AssistantBillingTransport => ({
  start: async () => {}, admit: async () => { throw new Error('never') },
  report: async () => { throw new Error('sweep test: no reports') },
  inspect: async () => { throw new Error('sweep test: no inspects') },
  finish: async (_scope, runId, input) => { finishCalls.push({ runId, status: input.status }) },
})
const sessionProvider = async () => ({ accountId: scope.accountId, adminOrigin: scope.adminOrigin })
/** Bounded wait for the fire-and-forget startup flow (recover → sweep). */
const waitFor = async (condition: () => boolean, timeoutMs = 2_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  expect(condition()).toBe(true)
}

test('the first transport wiring sweeps journaled orphans unknown, exactly once per process', async () => {
  setAssistantBillingTransport(makeTransport(), sessionProvider)
  await waitFor(() => finishCalls.length >= 2)
  expect(finishCalls.map(call => call.status)).toEqual(['unknown', 'unknown'])
  expect(finishCalls.map(call => call.runId).sort()).toEqual([orphanOne, orphanTwo].sort())
  const afterFirstSweep = finishCalls.length
  // A re-registered transport (re-login / handler re-init) must not sweep
  // again: live sessions own their runs by then.
  setAssistantBillingTransport(makeTransport(), sessionProvider)
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(finishCalls.length).toBe(afterFirstSweep)
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  if (originalConfig === undefined) delete process.env.POLO_AI_CONFIG_DIR
  else process.env.POLO_AI_CONFIG_DIR = originalConfig
})
