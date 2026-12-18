// POO-424 — SessionManager wiring: a user stop finishes the session's live
// billing runs 'cancelled', abnormal turn ends ('error'/'timeout') finish them
// 'unknown', normal completion finishes nothing, and quit (cleanup) finishes
// them 'unknown' with a bounded join. No admin transport is involved: the
// registry finishers are controlled fakes, asserting exactly what the session
// lifecycle passes down.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'billing-stop-finish-'))
const originalConfig = process.env.POLO_AI_CONFIG_DIR
process.env.POLO_AI_CONFIG_DIR = root
const workspaceRoot = join(root, 'workspace')
const { mkdirSync } = await import('node:fs')
mkdirSync(workspaceRoot)
const workspace = { id: 'ws_owned', slug: 'ws-owned', name: 'Owned', rootPath: workspaceRoot, createdAt: 1 }
const enterprise = 'polo-space-enterprise'
const connections = [
  { slug: enterprise, managedBy: 'admin', defaultModel: 'enterprise-model', models: ['enterprise-model'] },
].map(c => ({ ...c, name: c.slug, providerType: 'pi_compat', authType: 'api_key_with_endpoint', createdAt: 1, baseUrl: 'https://owned.invalid/v1', customEndpoint: { api: 'openai-completions' } }))
writeFileSync(join(root, 'config.json'), JSON.stringify({ workspaces: [workspace], activeWorkspaceId: workspace.id, llmConnections: connections, defaultLlmConnection: enterprise, adminUrl: 'https://admin.owned.invalid' }))
copyFileSync('apps/electron/resources/config-defaults.json', join(root, 'config-defaults.json'))

const { SessionManager, createManagedSession, setSessionPlatform } = await import('./SessionManager')
const { AssistantBillingSessionRunRegistry } = await import('../runtime/assistant-billing')
setSessionPlatform({ appRootPath: root, resourcesPath: root, isPackaged: false, logger: { info() {}, warn() {}, error() {}, debug() {} } } as any)

let sm: any, managed: any, finishCalls: Array<{ runId: string; status: string }>
beforeEach(() => {
  sm = new SessionManager({ workspace })
  managed = createManagedSession({ id: 'billing-session', name: 'Billing', llmConnection: enterprise, messages: [] }, workspace, { messagesLoaded: true })
  Object.assign(managed, { accountId: 'account-owned', productSpaceId: enterprise, isProcessing: true })
  sm.sessions.set(managed.id, managed)
  jest.spyOn(sm, 'persistSession').mockImplementation(() => {})
  jest.spyOn(sm, 'sendEvent').mockImplementation(() => {})
  finishCalls = []
  managed.billingRuns = new AssistantBillingSessionRunRegistry()
})
afterEach(() => {
  managed.isProcessing = false // defuse cancelProcessing's 5s force-cleanup timer
  jest.restoreAllMocks()
})
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  if (originalConfig === undefined) delete process.env.POLO_AI_CONFIG_DIR
  else process.env.POLO_AI_CONFIG_DIR = originalConfig
})

/** Track one live run exactly the way hooks().beforeSend does after start. */
const trackRun = (runId: string) => managed.billingRuns.track(runId, async (status: string) => { finishCalls.push({ runId, status }) })

test('BILL-STOP-01 user stop finishes the session run cancelled', async () => {
  trackRun('run-stop-1')
  await sm.cancelProcessing('billing-session', false)
  expect(finishCalls).toEqual([{ runId: 'run-stop-1', status: 'cancelled' }])
})

test('user stop on an idle session still cancels an in-flight suggest run', async () => {
  trackRun('run-suggest-1')
  managed.isProcessing = false
  await sm.cancelProcessing('billing-session', false)
  expect(finishCalls).toEqual([{ runId: 'run-suggest-1', status: 'cancelled' }])
})

test('abnormal turn ends finish unknown (error and timeout), completion finishes nothing', async () => {
  trackRun('run-error-1')
  await sm.onProcessingStopped('billing-session', 'error')
  expect(finishCalls).toEqual([{ runId: 'run-error-1', status: 'unknown' }])

  finishCalls = []
  trackRun('run-timeout-1')
  await sm.onProcessingStopped('billing-session', 'timeout')
  expect(finishCalls).toEqual([{ runId: 'run-timeout-1', status: 'unknown' }])

  finishCalls = []
  trackRun('run-complete-1')
  await sm.onProcessingStopped('billing-session', 'complete')
  expect(finishCalls).toEqual([]) // BILL-STOP-05: normal completion untouched
})

test('interrupted turn end (stop drain) re-finishes as cancelled but is a no-op after the stop', async () => {
  trackRun('run-interrupted-1')
  await sm.cancelProcessing('billing-session', true)
  expect(finishCalls).toEqual([{ runId: 'run-interrupted-1', status: 'cancelled' }])
  await sm.onProcessingStopped('billing-session', 'interrupted')
  expect(finishCalls).toEqual([{ runId: 'run-interrupted-1', status: 'cancelled' }]) // idempotent
})

test('graceful quit (cleanup) finishes live runs unknown', async () => {
  trackRun('run-quit-1')
  trackRun('run-quit-2')
  await sm.cleanup()
  expect(finishCalls.map(call => call.status)).toEqual(['unknown', 'unknown'])
  expect(finishCalls.map(call => call.runId).sort()).toEqual(['run-quit-1', 'run-quit-2'])
})

test('sessions without billing registries stop and clean up harmlessly', async () => {
  managed.billingRuns = undefined
  await sm.cancelProcessing('billing-session', false)
  await sm.cleanup()
  expect(finishCalls).toEqual([])
})

test('review F2: deleting a session mid-turn finishes its tracked run cancelled exactly once', async () => {
  // The deletion abort point force-aborts the live turn; onProcessingStopped
  // early-returns for a deleted session and the quit path only iterates live
  // sessions — the abort point is the last chance to terminal-finish the runs.
  managed.agent = { forceAbort: () => {} }
  trackRun('run-delete-1')
  await sm.deleteSession('billing-session')
  expect(sm.sessions.has('billing-session')).toBe(false)
  expect(finishCalls).toEqual([{ runId: 'run-delete-1', status: 'cancelled' }])
  // The (early-returning) stop drain afterwards must not double-finish.
  await sm.onProcessingStopped('billing-session', 'interrupted')
  expect(finishCalls).toEqual([{ runId: 'run-delete-1', status: 'cancelled' }])
})

test('round-2 M6: cleanup releases the module-level recover-tick subscription (POO-375 convention)', async () => {
  const billing = await import('../runtime/assistant-billing')
  const { disableDiagLog, enableDiagLog } = await import('@polo-ai/shared/diagnostics')
  let canaryCalls = 0
  billing.setAssistantBillingRecoverTickSubscriber(() => { canaryCalls++ })
  // Wire the module singleton so a tick reaches the subscriber (positive
  // control): the diag log stays inside the temp root.
  billing.setAssistantBillingTransport({
    start: async () => {},
    admit: async () => { throw new Error('never') },
    report: async () => ({ settlement: 'confirmed' }),
    inspect: async () => ({ settlement: 'confirmed' }),
    finish: async () => {},
  }, async () => ({ accountId: 'account-owned', adminOrigin: 'https://admin.owned.invalid' }))
  enableDiagLog({ filePath: join(root, 'diag-m6.log') })
  try {
    // The second awaited tick also drains the fire-and-forget startup tick
    // that setAssistantBillingTransport scheduled.
    await billing.assistantBillingRecoverTick()
    await billing.assistantBillingRecoverTick()
    const before = canaryCalls
    expect(before).toBeGreaterThan(0)
    await sm.cleanup()
    await billing.assistantBillingRecoverTick()
    expect(canaryCalls).toBe(before) // released — the tick no longer reaches a dead manager
  } finally { disableDiagLog() }
})
