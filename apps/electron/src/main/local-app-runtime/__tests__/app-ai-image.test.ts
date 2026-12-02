import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalAppRuntimeCoordinator } from '../runtime-coordinator'
import { AppBillingOutbox } from '../app-billing-outbox'
import type { HostLlmPublicResult } from '@polo-ai/shared/agent/host-llm-executor'

const ONE_PIXEL_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

test('POO-250: /ai/image gateway route runs admission with image requestBounds and records image usage receipt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-app-ai-image-'))
  const identity = {
    accountId: 'account-img',
    productSpaceId: crypto.randomUUID(),
    artifactInstanceId: crypto.randomUUID(),
    versionId: crypto.randomUUID(),
    version: '1.0.0',
  }
  const admissions: Record<string, unknown>[] = []
  const receipts: Record<string, unknown>[] = []
  const coordinator = new LocalAppRuntimeCoordinator({
    billingOutbox: new AppBillingOutbox(dir),
    getAdminOrigin: () => 'https://admin.example',
    admin: {
      startAppRun: async () => ({}),
      admitAppRequest: async (_runId, input) => {
        admissions.push(input as unknown as Record<string, unknown>)
        return {
          request: {
            requestId: input.requestId,
            state: 'admitted',
            providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) },
          },
          idempotent: false,
        }
      },
      recordAppUsage: async input => {
        receipts.push(input as unknown as Record<string, unknown>)
        return { runId: input.runId, requestId: input.requestId, recorded: true, settlement: 'confirmed' }
      },
      finishAppRun: async runId => ({ runId, status: 'completed', settlement: 'confirmed' }),
    },
    createExecutor: () => ({
      execute: async () => ({ status: 'failed', requestId: 'host-unused', model: 'm', error: { code: 'provider_failed', reason: 'provider_request_failed', message: 'unused' } } as HostLlmPublicResult),
      dispose: async () => {},
    }),
    createImageExecutor: ({ beforeSend }) => ({
      execute: async input => {
        if (input.model === 'disallowed-img-model') {
          return { status: 'failed', model: input.model, requestId: `host-${crypto.randomUUID()}`, errorCode: 'model_not_allowed' }
        }
        await beforeSend?.({
          model: input.model ?? 'doubao-seedream-5-5-261028',
          hostRequestId: `host-${crypto.randomUUID()}`,
          transportBaseUrl: 'https://relay.example/v1',
          credentialFingerprint: 'b'.repeat(64),
          requestBounds: { kind: 'image', imageCount: input.n ?? 1, bodySha256: 'c'.repeat(64) },
        })
        return {
          status: 'completed',
          model: input.model ?? 'doubao-seedream-5-5-261028',
          requestId: `host-${crypto.randomUUID()}`,
          images: [{ b64Json: ONE_PIXEL_PNG_B64, mimeType: 'image/png' }],
          providerObservation: { version: 1, state: 'observed', responseStatus: 200, providerRequestId: 'newapi-img-99' },
        }
      },
      dispose: async () => {},
    }),
    resolveWorkspaceRoot: () => dir,
    loadWorkspaceConfig: () => ({ defaults: { defaultLlmConnection: 'managed' } }),
    getDefaultLlmConnection: () => null,
  })
  try {
    const url = await coordinator.ensureGateway()
    const signed = coordinator.signCapability({ identity, workspaceId: 'ws', executionId: 'exec', runtimeKind: 'js', runtimeGeneration: 1, scopeGeneration: 1 })
    coordinator.registerActiveRuntime({ identity, workspaceId: 'ws', executionId: 'exec', runtimeKind: 'js', runtimeGeneration: 1, scopeGeneration: 1, capabilityGeneration: signed.capabilityGeneration })
    const post = async (route: string, body: unknown) => {
      const r = await fetch(url + route, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + signed.token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      return { status: r.status, body: await r.json() as any }
    }
    const runId = crypto.randomUUID()
    expect((await post('/run/start', { runId })).status).toBe(200)

    // Pre-dispatch model refusal has zero admissions and zero receipts.
    const refused = await post('/ai/image', {
      runId,
      requestId: crypto.randomUUID(),
      prompt: 'test',
      model: 'disallowed-img-model',
    })
    expect(refused.status).toBe(400)
    expect(refused.body.error).toEqual({ code: 'model_not_allowed' })
    expect(admissions).toHaveLength(0)
    expect(receipts).toHaveLength(0)

    // Valid image request admits with image bounds and records image receipt.
    const requestId = crypto.randomUUID()
    const ok = await post('/ai/image', {
      runId,
      requestId,
      prompt: 'isometric cabin',
      model: 'doubao-seedream-5-5-261028',
      size: '1024x1024',
      n: 2,
    })
    expect(ok.status).toBe(200)
    expect(ok.body.data).toMatchObject({
      requestId,
      status: 'completed',
      settlement: 'confirmed',
      images: [{ b64Json: ONE_PIXEL_PNG_B64, mimeType: 'image/png' }],
    })
    expect(admissions).toHaveLength(1)
    expect(admissions[0]).toMatchObject({
      model: 'doubao-seedream-5-5-261028',
      requestBounds: { kind: 'image', imageCount: 2, bodySha256: 'c'.repeat(64) },
    })
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({
      runId,
      requestId,
      inputTokens: 0,
      outputTokens: 0,
      requestKind: 'image',
      outputDisposition: 'usable',
      provenance: 'provider_final',
      providerObservation: { version: 1, state: 'observed', responseStatus: 200, providerRequestId: 'newapi-img-99' },
    })

    expect((await post('/run/finish', { runId, status: 'completed' })).status).toBe(200)
  } finally {
    await coordinator.shutdown()
    rmSync(dir, { recursive: true, force: true })
  }
})
