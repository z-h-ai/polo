import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalAppRuntimeCoordinator } from '../runtime-coordinator'
import { AppBillingOutbox } from '../app-billing-outbox'
import type { HostLlmPublicResult } from '@polo-ai/shared/agent/host-llm-executor'

/** POO-241: the App's per-call `model` request flows into `executor.execute`
 * verbatim; omitting it leaves the space-default path untouched. */
test('a requested model reaches executor.execute; omitting it leaves the space default path untouched', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'polo-app-model-selection-'))
  const identity = { accountId: 'account-a', productSpaceId: crypto.randomUUID(), artifactInstanceId: crypto.randomUUID(), versionId: crypto.randomUUID(), version: '1.0.0' }
  const executed: Record<string, unknown>[] = []
  let executorDefaultModel: unknown
  const coordinator = new LocalAppRuntimeCoordinator({
    billingOutbox: new AppBillingOutbox(directory), getAdminOrigin: () => 'https://admin.example',
    admin: {
      startAppRun: async () => ({}),
      admitAppRequest: async (_runId, input) => ({ request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false }),
      recordAppUsage: async input => ({ runId: input.runId, requestId: input.requestId, recorded: true, settlement: 'confirmed' }),
      finishAppRun: async runId => ({ runId, status: 'completed', settlement: 'confirmed' }),
    },
    createExecutor: options => {
      executorDefaultModel = options.model
      return { execute: async input => {
        const { signal: _signal, ...wire } = input
        executed.push(wire)
        await options.beforeSend?.({ model: String(input.model ?? 'deepseek-chat'), hostRequestId: `host-${crypto.randomUUID()}`, transportBaseUrl: 'https://relay.example/v1', credentialFingerprint: 'a'.repeat(64) })
        return { status: 'completed', text: 'ok', model: 'pi:deepseek-chat', requestId: `host-${crypto.randomUUID()}`, provider: 'openai', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2, reportedModel: 'deepseek-chat', terminalReason: 'stop', provenance: 'provider_final' } }
      }, dispose: async () => {} }
    },
    resolveWorkspaceRoot: () => directory, loadWorkspaceConfig: () => ({ defaults: { defaultLlmConnection: 'managed', model: 'deepseek-chat' } }), getDefaultLlmConnection: () => null,
  })
  try {
    const url = await coordinator.ensureGateway()
    const signed = coordinator.signCapability({ identity, workspaceId: 'ws', executionId: 'exec', runtimeKind: 'js', runtimeGeneration: 1, scopeGeneration: 1 })
    coordinator.registerActiveRuntime({ identity, workspaceId: 'ws', executionId: 'exec', runtimeKind: 'js', runtimeGeneration: 1, scopeGeneration: 1, capabilityGeneration: signed.capabilityGeneration })
    const post = async (route: string, body: unknown) => { const r = await fetch(url + route, { method: 'POST', headers: { authorization: 'Bearer ' + signed.token, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any } }
    const runId = crypto.randomUUID()
    expect((await post('/run/start', { runId })).status).toBe(200)
    // The requested model is passed through to the executor input verbatim.
    let requestId = crypto.randomUUID()
    expect((await post('/ai/query', { runId, requestId, prompt: 'quote', model: 'deepseek-chat', timeoutMs: 1000 })).status).toBe(200)
    expect(executed).toHaveLength(1)
    expect(executed[0]).toMatchObject({ model: 'deepseek-chat' })
    // Omitted = absent key: the executor keeps resolving the space default from its options.
    requestId = crypto.randomUUID()
    expect((await post('/ai/query', { runId, requestId, prompt: 'quote', timeoutMs: 1000 })).status).toBe(200)
    expect(executed).toHaveLength(2)
    expect('model' in executed[1]!).toBe(false)
    expect(executorDefaultModel).toBe('deepseek-chat')
  } finally { await coordinator.shutdown(); rmSync(directory, { recursive: true, force: true }) }
})

/** POO-241: a model outside the connection list is answered with
 * `model_not_allowed` (HTTP 400) BEFORE any admission dispatch — no
 * stageAdmission / admitAppRequest, no billing reservation — and a follow-up
 * query with an allowed model is admitted cleanly. */
test('a refused model is a definitive pre-dispatch 400 with zero admissions; a retry with an allowed model admits', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'polo-app-model-refused-'))
  const identity = { accountId: 'account-a', productSpaceId: crypto.randomUUID(), artifactInstanceId: crypto.randomUUID(), versionId: crypto.randomUUID(), version: '1.0.0' }
  const admitInputs: Array<Record<string, unknown>> = []
  const coordinator = new LocalAppRuntimeCoordinator({
    billingOutbox: new AppBillingOutbox(directory), getAdminOrigin: () => 'https://admin.example',
    admin: {
      startAppRun: async () => ({}),
      admitAppRequest: async (_runId, input) => { admitInputs.push(input); return { request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false } },
      recordAppUsage: async input => ({ runId: input.runId, requestId: input.requestId, recorded: true, settlement: 'confirmed' }),
      finishAppRun: async runId => ({ runId, status: 'completed', settlement: 'confirmed' }),
    },
    createExecutor: ({ beforeSend }) => ({ execute: async input => {
      // Mirrors the real executor (host-llm-executor.ts): selectExactModel refuses
      // BEFORE the credential proxy's beforeSend, so the admission path (which only
      // that hook can reach, staging the journal and calling admitAppRequest) is
      // never entered for a model outside the connection list.
      if (input.model === 'not-in-list') {
        return { status: 'failed', requestId: `host-${crypto.randomUUID()}`, model: String(input.model), error: { code: 'model_not_allowed', reason: 'model_not_in_connection', message: 'Requested model is not part of the connection model list' } } as HostLlmPublicResult
      }
      await beforeSend?.({ model: String(input.model), hostRequestId: `host-${crypto.randomUUID()}`, transportBaseUrl: 'https://relay.example/v1', credentialFingerprint: 'a'.repeat(64) })
      return { status: 'completed', text: 'ok', model: 'pi:deepseek-chat', requestId: `host-${crypto.randomUUID()}`, provider: 'openai', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2, reportedModel: 'deepseek-chat', terminalReason: 'stop', provenance: 'provider_final' } }
    }, dispose: async () => {} }),
    resolveWorkspaceRoot: () => directory, loadWorkspaceConfig: () => ({ defaults: { defaultLlmConnection: 'managed', model: 'deepseek-chat' } }), getDefaultLlmConnection: () => null,
  })
  try {
    const url = await coordinator.ensureGateway()
    const signed = coordinator.signCapability({ identity, workspaceId: 'ws', executionId: 'exec', runtimeKind: 'js', runtimeGeneration: 1, scopeGeneration: 1 })
    coordinator.registerActiveRuntime({ identity, workspaceId: 'ws', executionId: 'exec', runtimeKind: 'js', runtimeGeneration: 1, scopeGeneration: 1, capabilityGeneration: signed.capabilityGeneration })
    const post = async (route: string, body: unknown) => { const r = await fetch(url + route, { method: 'POST', headers: { authorization: 'Bearer ' + signed.token, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any } }
    const runId = crypto.randomUUID(), requestId = crypto.randomUUID()
    expect((await post('/run/start', { runId })).status).toBe(200)
    const refused = await post('/ai/query', { runId, requestId, prompt: 'quote', model: 'not-in-list', timeoutMs: 1000 })
    expect(refused.status).toBe(400)
    expect(refused.body.error).toEqual({ code: 'model_not_allowed' })
    // No admission dispatch and no staged journal entry: the reservation has no provider receipt.
    expect(admitInputs).toHaveLength(0)
    // A follow-up query with an allowed model is admitted cleanly.
    const retry = await post('/ai/query', { runId, requestId: crypto.randomUUID(), prompt: 'quote', model: 'deepseek-chat', timeoutMs: 1000 })
    expect(retry.status).toBe(200)
    expect(retry.body.data).toMatchObject({ status: 'completed', settlement: 'confirmed' })
    expect(admitInputs).toHaveLength(1)
    expect(admitInputs[0]).toMatchObject({ model: 'deepseek-chat', requestId: retry.body.data.requestId })
  } finally { await coordinator.shutdown(); rmSync(directory, { recursive: true, force: true }) }
})

/** POO-241 review: `model_not_allowed` from the executor is only the App's
 * stable code when the App itself requested a model. Without a requested model
 * the executor refused the space default (`default_model_missing` /
 * `model_not_in_connection`) — that stays the pre-existing host
 * misconfiguration answer (503 `host_configuration_unavailable`), so calls
 * without `model` are unchanged. Still a pre-dispatch refusal: zero admissions. */
test('without a requested model, an executor model refusal keeps the pre-existing host_configuration_unavailable answer', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'polo-app-default-model-refused-'))
  const identity = { accountId: 'account-a', productSpaceId: crypto.randomUUID(), artifactInstanceId: crypto.randomUUID(), versionId: crypto.randomUUID(), version: '1.0.0' }
  const admitInputs: Array<Record<string, unknown>> = []
  let refusalReason: 'default_model_missing' | 'model_not_in_connection' = 'default_model_missing'
  const coordinator = new LocalAppRuntimeCoordinator({
    billingOutbox: new AppBillingOutbox(directory), getAdminOrigin: () => 'https://admin.example',
    admin: {
      startAppRun: async () => ({}),
      admitAppRequest: async (_runId, input) => { admitInputs.push(input); return { request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false } },
      recordAppUsage: async input => ({ runId: input.runId, requestId: input.requestId, recorded: true, settlement: 'confirmed' }),
      finishAppRun: async runId => ({ runId, status: 'completed', settlement: 'confirmed' }),
    },
    createExecutor: ({ beforeSend }) => ({ execute: async input => {
      // Mirrors host-llm-executor.ts: the executor resolves `input.model ?? options.model`
      // (the space default), and selectExactModel refuses that resolved model BEFORE beforeSend.
      if (input.model === undefined) {
        return { status: 'failed', requestId: `host-${crypto.randomUUID()}`, model: '', error: { code: 'model_not_allowed', reason: refusalReason, message: 'Requested model is not allowed' } } as HostLlmPublicResult
      }
      await beforeSend?.({ model: String(input.model), hostRequestId: `host-${crypto.randomUUID()}`, transportBaseUrl: 'https://relay.example/v1', credentialFingerprint: 'a'.repeat(64) })
      return { status: 'completed', text: 'ok', model: 'pi:deepseek-chat', requestId: `host-${crypto.randomUUID()}`, provider: 'openai', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2, reportedModel: 'deepseek-chat', terminalReason: 'stop', provenance: 'provider_final' } }
    }, dispose: async () => {} }),
    resolveWorkspaceRoot: () => directory, loadWorkspaceConfig: () => ({ defaults: { defaultLlmConnection: 'managed', model: 'deepseek-chat' } }), getDefaultLlmConnection: () => null,
  })
  try {
    const url = await coordinator.ensureGateway()
    const signed = coordinator.signCapability({ identity, workspaceId: 'ws', executionId: 'exec', runtimeKind: 'js', runtimeGeneration: 1, scopeGeneration: 1 })
    coordinator.registerActiveRuntime({ identity, workspaceId: 'ws', executionId: 'exec', runtimeKind: 'js', runtimeGeneration: 1, scopeGeneration: 1, capabilityGeneration: signed.capabilityGeneration })
    const post = async (route: string, body: unknown) => { const r = await fetch(url + route, { method: 'POST', headers: { authorization: 'Bearer ' + signed.token, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any } }
    const runId = crypto.randomUUID()
    expect((await post('/run/start', { runId })).status).toBe(200)
    for (const reason of ['default_model_missing', 'model_not_in_connection'] as const) {
      refusalReason = reason
      const refused = await post('/ai/query', { runId, requestId: crypto.randomUUID(), prompt: 'quote', timeoutMs: 1000 })
      expect(refused.status).toBe(503)
      expect(refused.body.error).toEqual({ code: 'host_configuration_unavailable' })
    }
    // Pre-dispatch refusal either way: no admission dispatch at all.
    expect(admitInputs).toHaveLength(0)
  } finally { await coordinator.shutdown(); rmSync(directory, { recursive: true, force: true }) }
})
