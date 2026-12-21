// Shared config storage pins its directory (POLO_AI_CONFIG_DIR) at module load
// and setAdminThinkingPolicy persists through config.json — redirect to a
// throwaway dir BEFORE the dynamic imports below (same pattern as
// create-managed-session.test.ts; never touches the real user configuration).
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const configRoot = mkdtempSync(join(tmpdir(), 'polo-app-thinking-resolution-config-'))
copyFileSync(
  join(import.meta.dir, '..', '..', '..', '..', 'resources', 'config-defaults.json'),
  join(configRoot, 'config-defaults.json'),
)
writeFileSync(join(configRoot, 'config.json'), JSON.stringify({ workspaces: [] }))
process.env.POLO_AI_CONFIG_DIR = configRoot

import { expect, test } from 'bun:test'
const { LocalAppRuntimeCoordinator } = await import('../runtime-coordinator')
const { AppBillingOutbox } = await import('../app-billing-outbox')
const { setAdminThinkingPolicy } = await import('@polo-ai/shared/config')

/** POO-435 (review F2/F3, ported from the re-review probe T1): polo.ai.query
 * resolves the effective thinking level against the model the request
 * ACTUALLY runs on — a per-call `model` must see its own per-model policy
 * entry, not the space/workspace default's. Asserted at the
 * `createExecutor.execute` boundary, the layer the worker/protocol/executor
 * tests do not reach (mutants M06 omit-level / M07 force-off must go red). */
test('a per-call model resolves its own per-model policy entry; without one the default model applies', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'polo-app-thinking-resolution-ws-'))
  const identity = { accountId: 'account-a', productSpaceId: crypto.randomUUID(), artifactInstanceId: crypto.randomUUID(), versionId: crypto.randomUUID(), version: '1.0.0' }
  const executed: Record<string, unknown>[] = []
  const coordinator = new LocalAppRuntimeCoordinator({
    billingOutbox: new AppBillingOutbox(directory), getAdminOrigin: () => 'https://admin.example',
    admin: {
      startAppRun: async () => ({}),
      admitAppRequest: async (_runId, input) => ({ request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false }),
      recordAppUsage: async input => ({ runId: input.runId, requestId: input.requestId, recorded: true, settlement: 'confirmed' }),
      finishAppRun: async runId => ({ runId, status: 'completed', settlement: 'confirmed' }),
    },
    createExecutor: ({ beforeSend }) => ({ execute: async input => {
      const { signal: _signal, ...wire } = input
      executed.push(wire)
      await beforeSend?.({ model: String(input.model ?? 'deepseek-chat'), hostRequestId: `host-${crypto.randomUUID()}`, transportBaseUrl: 'https://relay.example/v1', credentialFingerprint: 'a'.repeat(64) })
      return { status: 'completed', text: 'ok', model: `pi:${String(input.model ?? 'deepseek-chat')}`, requestId: `host-${crypto.randomUUID()}`, provider: 'openai', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2, reportedModel: 'deepseek-chat', terminalReason: 'stop', provenance: 'provider_final' } }
    }, dispose: async () => {} }),
    resolveWorkspaceRoot: () => directory, loadWorkspaceConfig: () => ({ defaults: { defaultLlmConnection: 'managed', model: 'deepseek-chat' } }), getDefaultLlmConnection: () => null,
  })
  try {
    // Per-model policy entries: the space default (deepseek-chat) is 'low',
    // the glm entry is 'off'. The policy defaultLevel is deliberately
    // different from both so each assertion discriminates its own branch.
    setAdminThinkingPolicy({ version: 1, defaultLevel: 'max', models: { 'deepseek-chat': 'low', 'glm-5.3-flash': 'off' } })
    const url = await coordinator.ensureGateway()
    const signed = coordinator.signCapability({ identity, workspaceId: 'ws', executionId: 'exec', runtimeKind: 'js', runtimeGeneration: 1, scopeGeneration: 1 })
    coordinator.registerActiveRuntime({ identity, workspaceId: 'ws', executionId: 'exec', runtimeKind: 'js', runtimeGeneration: 1, scopeGeneration: 1, capabilityGeneration: signed.capabilityGeneration })
    const post = async (route: string, body: unknown) => { const r = await fetch(url + route, { method: 'POST', headers: { authorization: 'Bearer ' + signed.token, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any } }
    const runId = crypto.randomUUID()
    expect((await post('/run/start', { runId })).status).toBe(200)
    // No per-call model: the request runs on the space default deepseek-chat → its per-model entry 'low'.
    expect((await post('/ai/query', { runId, requestId: crypto.randomUUID(), prompt: 'quote', timeoutMs: 1000 })).status).toBe(200)
    // Per-call model glm-5.3-flash → ITS per-model entry 'off' (the F2 defect resolved 'low' via the default model).
    expect((await post('/ai/query', { runId, requestId: crypto.randomUUID(), prompt: 'quote', model: 'glm-5.3-flash', timeoutMs: 1000 })).status).toBe(200)
    expect(executed).toHaveLength(2)
    expect('model' in executed[0]!).toBe(false)
    expect(executed[1]).toMatchObject({ model: 'glm-5.3-flash' })
    expect(executed.map(entry => entry.thinkingLevel)).toEqual(['low', 'off'])
  } finally {
    setAdminThinkingPolicy(undefined)
    await coordinator.shutdown()
    rmSync(directory, { recursive: true, force: true })
  }
})
