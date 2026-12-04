import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AdminError } from '@polo-ai/shared/admin'
import { LocalAppRuntimeCoordinator } from '../runtime-coordinator'
import { AppBillingOutbox } from '../app-billing-outbox'
import { AppApiRunState } from '../app-api-run-state'
import { wrapAdminAdapterWithSessionRefresh } from '../admin-session-refresh'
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

test('POO-250: /ai/image handles 401 session refresh recovery, insufficient_credit, sandbox path refusal, and image reservedBytes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-app-ai-image-auth-'))
  const outbox = new AppBillingOutbox(dir)
  const identity = {
    accountId: 'account-img-auth',
    productSpaceId: crypto.randomUUID(),
    artifactInstanceId: crypto.randomUUID(),
    versionId: crypto.randomUUID(),
    version: '1.0.0',
  }
  let tokenVersion = 1
  let refreshCount = 0
  let admitMode: '401-once' | 'insufficient_credit' = '401-once'
  const receipts: Record<string, unknown>[] = []
  const rawAdmin = {
    startAppRun: async () => ({}),
    admitAppRequest: async (_runId: string, input: { requestId: string }) => {
      if (admitMode === 'insufficient_credit') {
        throw new AdminError('No credit', 'insufficient_credit', { status: 409 })
      }
      if (tokenVersion === 1) {
        throw new AdminError('Token expired', 'TOKEN_EXPIRED', { status: 401 })
      }
      return {
        request: {
          requestId: input.requestId,
          state: 'admitted' as const,
          providerCorrelation: { header: 'X-Polo-Request-Id' as const, nonce: 'd'.repeat(32) },
        },
        idempotent: false,
      }
    },
    recordAppUsage: async (input: { runId: string; requestId: string }) => {
      receipts.push(input as unknown as Record<string, unknown>)
      return { runId: input.runId, requestId: input.requestId, recorded: true, settlement: 'confirmed' as const }
    },
    finishAppRun: async (runId: string) => ({ runId, status: 'completed', settlement: 'confirmed' as const }),
  }
  const admin = wrapAdminAdapterWithSessionRefresh(rawAdmin, async () => {
    refreshCount++
    tokenVersion = 2
    return { accountId: identity.accountId, adminOrigin: 'https://admin.example' }
  })
  const coordinator = new LocalAppRuntimeCoordinator({
    billingOutbox: outbox,
    getAdminOrigin: () => 'https://admin.example',
    admin,
    createExecutor: () => ({
      execute: async () => ({ status: 'failed', requestId: 'host-unused', model: 'm', error: { code: 'provider_failed', reason: 'provider_request_failed', message: 'unused' } } as HostLlmPublicResult),
      dispose: async () => {},
    }),
    createImageExecutor: ({ beforeSend }) => ({
      execute: async input => {
        try {
          await beforeSend?.({
            model: input.model ?? 'doubao-seedream-5-5-261028',
            hostRequestId: `host-${crypto.randomUUID()}`,
            transportBaseUrl: 'https://relay.example/v1',
            credentialFingerprint: 'e'.repeat(64),
            requestBounds: { kind: 'image', imageCount: input.n ?? 1, bodySha256: 'f'.repeat(64) },
          })
        } catch {
          return { status: 'failed', model: input.model ?? 'doubao-seedream-5-5-261028', requestId: `host-${crypto.randomUUID()}`, errorCode: 'image_failed' }
        }
        return {
          status: 'completed',
          model: input.model ?? 'doubao-seedream-5-5-261028',
          requestId: `host-${crypto.randomUUID()}`,
          images: [{ b64Json: ONE_PIXEL_PNG_B64, mimeType: 'image/png' }],
          providerObservation: { version: 1, state: 'observed', responseStatus: 200, providerRequestId: 'newapi-img-refresh' },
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

    // Unresolved sandbox path in /ai/image referenceImages rejected with 400 invalid_request.
    const badRef = await post('/ai/image', {
      runId,
      requestId: crypto.randomUUID(),
      prompt: 'remix',
      referenceImages: ['assets/ref.png'],
    })
    expect(badRef.status).toBe(400)
    expect(badRef.body.error).toEqual({ code: 'invalid_request' })

    // 401 on admission triggers single refresh and succeeds cleanly.
    const recovered = await post('/ai/image', {
      runId,
      requestId: crypto.randomUUID(),
      prompt: 'after refresh',
    })
    expect(recovered.status).toBe(200)
    expect(recovered.body.data.settlement).toBe('confirmed')
    expect(refreshCount).toBe(1)
    expect(receipts).toHaveLength(1)

    // insufficient_credit on admission returns HTTP 409 and discards staged admission.
    admitMode = 'insufficient_credit'
    const noCredit = await post('/ai/image', {
      runId,
      requestId: crypto.randomUUID(),
      prompt: 'no credit',
    })
    expect(noCredit.status).toBe(409)
    expect(noCredit.body.error).toEqual({ code: 'insufficient_credit' })
    expect(receipts).toHaveLength(1)

    expect((await post('/run/finish', { runId, status: 'completed' })).status).toBe(200)
  } finally {
    await coordinator.shutdown()
    rmSync(dir, { recursive: true, force: true })
  }

  // AppApiRunState.noteHostTerminal accounts for total b64Json bytes in reservedBytes for image_success.
  const state = new AppApiRunState()
  const runId = crypto.randomUUID()
  const reqId = crypto.randomUUID()
  state.createRun(1, runId, 'fp')
  state.setRunStatus(1, runId, 'running')
  expect(state.admitQuery(1, runId, reqId, 'qfp')).toEqual({ kind: 'admitted' })
  const record = state.noteHostTerminal(1, runId, reqId, {
    kind: 'image_success',
    images: [{ b64Json: ONE_PIXEL_PNG_B64 }, { b64Json: ONE_PIXEL_PNG_B64 }],
    requestKind: 'image',
  })
  expect(record?.reservedBytes).toBe(Buffer.byteLength(ONE_PIXEL_PNG_B64, 'utf8') * 2)
})

test('POO-252: dispatchBrowserImage surfaces the bounded upstreamMessage next to the stable error code', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-app-ai-image-upstream-'))
  const identity = {
    accountId: 'account-img-upstream',
    productSpaceId: crypto.randomUUID(),
    artifactInstanceId: crypto.randomUUID(),
    versionId: crypto.randomUUID(),
    version: '1.0.0',
  }
  const upstreamMessage = "The parameter 'size' specified in the request are not valid: image area must be at least 921600 pixels"
  const coordinator = new LocalAppRuntimeCoordinator({
    getAdminOrigin: () => 'https://admin.example',
    admin: {
      startAppRun: async () => ({}),
      recordAppUsage: async () => ({ settlement: 'confirmed' as const }),
      finishAppRun: async runId => ({ runId, status: 'completed', settlement: 'confirmed' }),
    },
    createExecutor: () => ({
      execute: async () => ({ status: 'failed', requestId: 'host-unused', model: 'm', error: { code: 'provider_failed', reason: 'provider_request_failed', message: 'unused' } } as HostLlmPublicResult),
      dispose: async () => {},
    }),
    createImageExecutor: () => ({
      execute: async () => ({
        status: 'failed' as const,
        model: 'doubao-seedream-5-5-261028',
        requestId: `host-${crypto.randomUUID()}`,
        errorCode: 'image_failed' as const,
        upstreamMessage,
      }),
      dispose: async () => {},
    }),
    resolveWorkspaceRoot: () => dir,
    loadWorkspaceConfig: () => ({ defaults: { defaultLlmConnection: 'managed' } }),
    getDefaultLlmConnection: () => null,
  })
  try {
    await coordinator.ensureGateway()
    const signed = coordinator.signCapability({ identity, workspaceId: 'ws', executionId: 'exec', runtimeKind: 'js', runtimeGeneration: 1, scopeGeneration: 1 })
    const runtime = coordinator.registerActiveRuntime({ identity, workspaceId: 'ws', executionId: 'exec', runtimeKind: 'js', runtimeGeneration: 1, scopeGeneration: 1, capabilityGeneration: signed.capabilityGeneration })
    const signal = new AbortController().signal
    const current = async () => true
    const runId = crypto.randomUUID()

    // Mirror the bridge metered dispatcher flow: /run/start first, then the image dispatch.
    const started = await coordinator.dispatchBrowser(runtime, '/run/start', { runId }, signal, current)
    expect(started.errorCode).toBeUndefined()

    const result = await coordinator.dispatchBrowserImage(runtime, {
      runId,
      requestId: crypto.randomUUID(),
      prompt: 'isometric cabin',
      model: 'doubao-seedream-5-5-261028',
      size: '512x512',
    }, signal, current)
    // The stable errorCode is unchanged; the upstream detail rides on data.
    expect(result.errorCode).toBe('image_failed')
    expect(result.data).toEqual({
      requestId: (result.data as { requestId: string }).requestId,
      status: 'failed',
      error: { code: 'image_failed' },
      upstreamMessage,
    })
  } finally {
    await coordinator.shutdown()
    rmSync(dir, { recursive: true, force: true })
  }
})
