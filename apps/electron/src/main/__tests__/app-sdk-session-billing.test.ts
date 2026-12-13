import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { AdminError } from '@polo-ai/shared/admin'
import {
  billingRequestAdmissionSchema,
  billingUsageSchema,
} from '@polo-ai/shared/admin/billing-runtime-contract'
import type { LlmConnection } from '@polo-ai/shared/config'
import type { SessionEventEnvelope, SessionToolCallRequest } from '../../../../../packages/sdk/src/protocol'
import {
  AppSdkSessionManager,
  createPiSandboxBackendFactory,
  type SessionOwnerContext,
  type SessionRuntimeBackend,
} from '../app-sdk-session'
import { AppSdkStorage } from '../app-sdk-storage'
import { wrapAdminAdapterWithSessionRefresh } from '../local-app-runtime/admin-session-refresh'
import { AppBillingOutbox } from '../local-app-runtime/app-billing-outbox'
import {
  LocalAppRuntimeCoordinator,
  type CoordinatorAdminAdapter,
} from '../local-app-runtime/runtime-coordinator'

const PI_SERVER_SOURCE = resolve(import.meta.dir, '../../../../../packages/pi-agent-server/src/session-server.ts')
const closers: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const close of closers.splice(0)) {
    await close().catch(() => {})
  }
})

interface BillingHarnessOptions {
  onUpstreamFetch: (req: Request, body: any, callIndex: number) => Response | Promise<Response>
  admitBehavior?: (callIndex: number, input: any) => Promise<void> | void
  recordUsageBehavior?: (callIndex: number, input: any) => Promise<{ settlement?: 'pending' | 'confirmed' | 'no_charge' }> | { settlement?: 'pending' | 'confirmed' | 'no_charge' }
  finishFails?: boolean
  onRefreshSession?: (accountId: string, adminOrigin: string) => Promise<{ accountId: string; adminOrigin: string } | null>
  openModels?: string[]
}

async function createBillingHarness(opts: BillingHarnessOptions) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'polo-sess-billing-')))
  const outboxDir = join(dir, 'outbox')
  const storageRootDir = join(dir, 'sdk-storage')
  const outbox = new AppBillingOutbox(outboxDir)

  let upstreamCallCount = 0
  const upstreamHeaders: Array<Record<string, string>> = []
  const upstreamBodies: any[] = []

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      upstreamCallCount++
      const headersObj: Record<string, string> = {}
      req.headers.forEach((v, k) => { headersObj[k.toLowerCase()] = v })
      upstreamHeaders.push(headersObj)
      const body = await req.json()
      upstreamBodies.push(body)
      return opts.onUpstreamFetch(req, body, upstreamCallCount)
    },
  })

  const admissions: any[] = []
  const usages: any[] = []
  const starts: any[] = []
  const finishes: any[] = []
  let admitCount = 0
  let usageCount = 0
  let getAppRequestCalls = 0

  const rawAdmin: CoordinatorAdminAdapter = {
    startAppRun: async input => {
      starts.push(input)
      return { run: { runId: input.runId, status: 'running' }, idempotent: false }
    },
    admitAppRequest: async (_runId, input) => {
      admitCount++
      // Strict authoritative contract validation on EVERY admission!
      const validated = billingRequestAdmissionSchema.parse(input)
      admissions.push(validated)
      if (opts.admitBehavior) {
        await opts.admitBehavior(admitCount, validated)
      }
      return {
        request: {
          requestId: validated.requestId,
          state: 'admitted',
          providerCorrelation: {
            header: 'X-Polo-Request-Id',
            nonce: admitCount.toString(16).padStart(32, 'a'),
          },
        },
        idempotent: false,
      }
    },
    recordAppUsage: async input => {
      usageCount++
      // Strict authoritative contract validation on EVERY usage receipt!
      const validated = billingUsageSchema.parse(input)
      usages.push(validated)
      if (opts.recordUsageBehavior) {
        return await opts.recordUsageBehavior(usageCount, validated)
      }
      return { settlement: 'confirmed' as const }
    },
    getAppRequest: async (_runId, requestId) => {
      getAppRequestCalls++
      return { request: { requestId, state: 'admitted' }, settlement: 'pending' as const }
    },
    finishAppRun: async (runId, input) => {
      finishes.push({ runId, input })
      if (opts.finishFails) {
        throw new AdminError('finish unavailable', 'NETWORK_ERROR', { status: 503 })
      }
      return { run: { runId, status: input.status }, idempotent: false, settlement: 'confirmed' as const }
    },
  }

  const admin = opts.onRefreshSession
    ? wrapAdminAdapterWithSessionRefresh(rawAdmin, opts.onRefreshSession)
    : rawAdmin

  const connectionSlug = 'polo-space-test'
  const models = opts.openModels ?? ['test-model']
  let connectionConfig: LlmConnection = {
    slug: connectionSlug,
    name: 'Test Managed Connection',
    providerType: 'pi_compat',
    authType: 'api_key_with_endpoint',
    managedBy: 'admin',
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    defaultModel: models[0],
    models,
    customEndpoint: { api: 'openai-completions', supportsImages: true },
    createdAt: Date.now(),
  }

  const coordinator = new LocalAppRuntimeCoordinator({
    billingOutbox: outbox,
    getAdminOrigin: () => 'https://admin.polo.test',
    isScopeCurrent: () => true,
    admin,
    createExecutor: () => { throw new Error('unused') },
    resolveWorkspaceRoot: () => dir,
    loadWorkspaceConfig: () => ({ defaults: { defaultLlmConnection: connectionSlug, model: models[0] } }),
    getDefaultLlmConnection: () => connectionSlug,
  })
  await coordinator.ensureGateway()

  const identity = {
    accountId: crypto.randomUUID(),
    productSpaceId: crypto.randomUUID(),
    artifactInstanceId: crypto.randomUUID(),
    versionId: crypto.randomUUID(),
    version: '1.0.0',
  }
  const capabilityGeneration = coordinator.issueBrowserCapability({
    identity,
    executionId: 'exec-billing-1',
    runtimeGeneration: 1,
    scopeGeneration: 1,
    workspaceId: 'ws-billing-1',
    runtimeKind: 'static',
  })
  const runtime = coordinator.registerActiveRuntime({
    identity,
    executionId: 'exec-billing-1',
    runtimeGeneration: 1,
    scopeGeneration: 1,
    workspaceId: 'ws-billing-1',
    runtimeKind: 'static',
    capabilityGeneration,
  })

  const backendFactory = createPiSandboxBackendFactory({
    coordinator,
    serverPath: PI_SERVER_SOURCE,
    nodeRuntimePath: process.execPath,
    resolveConnectionConfig: slug => (slug === connectionSlug ? connectionConfig : null),
    resolveApiKey: async () => 'sk-real-upstream-secret-token-value',
  })

  const manager = new AppSdkSessionManager({ backendFactory })
  const events: SessionEventEnvelope[] = []
  const toolCalls: SessionToolCallRequest[] = []
  const storage = new AppSdkStorage({ root: storageRootDir })

  const owner: SessionOwnerContext = {
    docKey: 'doc-billing:0',
    runtime,
    storage,
    storageRootDir,
    current: async () => true,
    emitEvent: env => events.push(env),
    emitToolCall: req => toolCalls.push(req),
  }

  closers.push(async () => {
    await manager.disposeAll()
    await coordinator.shutdown()
    server.stop(true)
    rmSync(dir, { recursive: true, force: true })
  })

  return {
    manager,
    owner,
    coordinator,
    outbox,
    identity,
    events,
    toolCalls,
    admissions,
    usages,
    starts,
    finishes,
    upstreamHeaders,
    upstreamBodies,
    getUpstreamCallCount: () => upstreamCallCount,
    getAppRequestCalls: () => getAppRequestCalls,
    setConnectionConfig: (next: LlmConnection) => { connectionConfig = next },
  }
}

function sseChunk(delta: unknown, finishReason: string | null, usage?: Record<string, unknown>) {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    model: 'test-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  })}\n\n`
}

describe('POO-242: End-to-end managed billing integration (createPiSandboxBackendFactory + InvocationCredentialProxy + AppBillingOutbox)', () => {
  test('validates host-<uuid> admission, forwards real SSE tokens/cache/provenance, deduplicates proxy tool call, and protects in-flight step from outbox reconciliation', async () => {
    let reconcileObservedWhileStreaming = false
    let triggerReconcile: (() => Promise<void>) | undefined

    const h = await createBillingHarness({
      onUpstreamFetch: async (_req, _body, step) => {
        if (step === 1) {
          // While step 1 is mid-stream, run reconcileBillingOutbox — it must NOT treat the live step as an orphan!
          if (triggerReconcile) await triggerReconcile()
          const body =
            sseChunk({
              role: 'assistant',
              tool_calls: [{ index: 0, id: 'call-page-1', type: 'function', function: { name: 'lookup_price', arguments: '{"sku":"A1"}' } }],
            }, null)
            + sseChunk({}, 'tool_calls')
            + sseChunk({}, null, {
              prompt_tokens: 150,
              completion_tokens: 35,
              prompt_tokens_details: { cached_tokens: 40 },
            })
            + 'data: [DONE]\n\n'
          return new Response(body, {
            status: 200,
            headers: {
              'content-type': 'text/event-stream',
              'x-oneapi-request-id': 'oneapi-req-step-1',
            },
          })
        }
        const body =
          sseChunk({ role: 'assistant', content: 'Price is $99.' }, null)
          + sseChunk({}, 'stop')
          + sseChunk({}, null, {
            prompt_tokens: 220,
            completion_tokens: 18,
            prompt_tokens_details: { cached_tokens: 60 },
          })
          + 'data: [DONE]\n\n'
        return new Response(body, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream',
            'x-oneapi-request-id': 'oneapi-req-step-2',
          },
        })
      },
    })

    triggerReconcile = async () => {
      await h.coordinator.reconcileBillingOutbox(h.identity.accountId, 'https://admin.polo.test')
      reconcileObservedWhileStreaming = true
    }

    const session = await h.manager.create(h.owner, {
      tools: [{ name: 'lookup_price', description: 'Lookup SKU price', parameters: { type: 'object', properties: { sku: { type: 'string' } } } }],
      limits: { maxSteps: 4 },
    })

    const turnPromise = h.manager.prompt(h.owner.docKey, session.sessionId, crypto.randomUUID(), { text: 'Price of A1?' }, h.owner.current)

    // Respond to the custom page tool call once dispatched.
    const deadline = Date.now() + 15_000
    while (h.toolCalls.length === 0 && Date.now() < deadline) await Bun.sleep(10)
    expect(h.toolCalls).toHaveLength(1)
    expect(h.manager.submitToolResult(h.owner.docKey, h.toolCalls[0]!.callId, { ok: true, content: '$99' }, session.sessionId)).toEqual({ accepted: true })

    const outcome = await turnPromise
    expect(outcome).toMatchObject({
      status: 'completed',
      text: 'Price is $99.',
      steps: 2,
      toolCalls: 1,
      settlement: 'confirmed',
    })

    // 1. Live step was protected from background reconcileBillingOutbox during streaming.
    expect(reconcileObservedWhileStreaming).toBe(true)
    expect(h.getAppRequestCalls()).toBe(0)

    // 2. Both admissions passed strict billingRequestAdmissionSchema with host-<uuidv4> hostRequestId.
    expect(h.admissions).toHaveLength(2)
    for (const adm of h.admissions) {
      expect(adm.hostRequestId).toMatch(/^host-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
      expect(adm.model).toBe('test-model')
    }
    // Upstream received real credential and correlation header (never capability token).
    expect(h.upstreamHeaders[0]?.['authorization']).toBe('Bearer sk-real-upstream-secret-token-value')
    expect(h.upstreamHeaders[0]?.['x-polo-request-id']).toMatch(/^[0-9a-f]{32}$/)

    // 3. Real SSE tokens, cacheReadTokens, providerRequestId, and provenance: 'provider_final' were forwarded accurately!
    expect(h.usages).toHaveLength(2)
    expect(h.usages[0]).toMatchObject({
      inputTokens: 110, // 150 prompt_tokens - 40 cached_tokens
      outputTokens: 35,
      cacheReadTokens: 40,
      cacheWriteTokens: 0,
      actualModel: 'test-model',
      provenance: 'provider_final',
      outputDisposition: 'usable',
      terminalReason: 'transport_complete',
      providerObservation: { version: 1, state: 'observed', responseStatus: 200, providerRequestId: 'oneapi-req-step-1' },
    })
    expect(h.usages[1]).toMatchObject({
      inputTokens: 160, // 220 - 60
      outputTokens: 18,
      cacheReadTokens: 60,
      cacheWriteTokens: 0,
      actualModel: 'test-model',
      provenance: 'provider_final',
      outputDisposition: 'usable',
      terminalReason: 'transport_complete',
      providerObservation: { version: 1, state: 'observed', responseStatus: 200, providerRequestId: 'oneapi-req-step-2' },
    })

    // 4. Proxy tool call counted once, 1 pair of events, 1 tool message.
    expect(h.events.filter(e => e.event.type === 'tool_call')).toHaveLength(1)
    expect(h.events.filter(e => e.event.type === 'tool_result')).toHaveLength(1)
    const msgs = h.manager.getMessages(h.owner.docKey, session.sessionId).messages
    expect(msgs.filter(m => m.role === 'tool')).toHaveLength(1)
  }, 45_000)

  test('intercepts maxSteps BEFORE sending step maxSteps+1 (zero extra upstream calls or billing admissions)', async () => {
    const h = await createBillingHarness({
      onUpstreamFetch: (_req, _body, step) => {
        // Keep issuing tool calls on every step so the model tries to exceed maxSteps=2.
        const body =
          sseChunk({
            role: 'assistant',
            tool_calls: [{ index: 0, id: `call-loop-${step}`, type: 'function', function: { name: 'noop_tool', arguments: '{}' } }],
          }, null)
          + sseChunk({}, 'tool_calls')
          + sseChunk({}, null, { prompt_tokens: 50, completion_tokens: 10 })
          + 'data: [DONE]\n\n'
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    })

    const session = await h.manager.create(h.owner, {
      tools: [{ name: 'noop_tool', description: 'No-op tool', parameters: { type: 'object' } }],
      limits: { maxSteps: 2 },
    })

    // Auto-reply to page tool calls.
    const originalEmitToolCall = h.owner.emitToolCall
    h.owner.emitToolCall = req => {
      originalEmitToolCall(req)
      queueMicrotask(() => {
        h.manager.submitToolResult(h.owner.docKey, req.callId, { ok: true, content: 'ok' }, session.sessionId)
      })
    }

    const res = await h.manager.prompt(h.owner.docKey, session.sessionId, crypto.randomUUID(), { text: 'loop forever' }, h.owner.current)
    expect(res).toMatchObject({
      status: 'failed',
      code: 'step_limit',
      steps: 2,
    })
    // Strict pre-send enforcement: upstream & admission only saw EXACTLY 2 steps, NEVER 3!
    expect(h.getUpstreamCallCount()).toBe(2)
    expect(h.admissions).toHaveLength(2)
    expect(h.usages).toHaveLength(2)
  }, 45_000)

  // POO-277: under maxSteps 0 (unlimited steps) billing admission denial must still
  // end the turn immediately with its error code and at most 1 model request —
  // the host neither retries nor re-dispatches.
  test('POO-277: maxSteps 0 (unlimited) keeps insufficient_credit and metering_unconfirmed admission denials immediate with <= 1 model request', async () => {
    // 1. insufficient_credit: first admission denied -> never reaches upstream.
    const hCredit = await createBillingHarness({
      admitBehavior: () => {
        throw new AdminError('No credit left', 'insufficient_credit', { status: 402 })
      },
      onUpstreamFetch: () => new Response('should never be reached', { status: 500 }),
    })
    const sCredit = await hCredit.manager.create(hCredit.owner, { limits: { maxSteps: 0 } })
    const resCredit = await hCredit.manager.prompt(hCredit.owner.docKey, sCredit.sessionId, crypto.randomUUID(), { text: 'no-credit-unlimited' }, hCredit.owner.current)
    expect(resCredit).toMatchObject({ status: 'failed', code: 'insufficient_credit', steps: 0 })
    expect(hCredit.getUpstreamCallCount()).toBe(0)
    expect(hCredit.admissions).toHaveLength(1)
    expect(hCredit.events.some(e => e.event.type === 'failed' && e.event.code === 'insufficient_credit')).toBe(true)
    expect(hCredit.outbox.entries(hCredit.identity.accountId, 'https://admin.polo.test')).toHaveLength(0)

    // 2. metering_unconfirmed: a non-credit, non-auth admission failure under unlimited steps.
    const hMetering = await createBillingHarness({
      admitBehavior: () => {
        throw new AdminError('Admin unavailable', 'NETWORK_ERROR', { status: 503 })
      },
      onUpstreamFetch: () => new Response('should never be reached', { status: 500 }),
    })
    const sMetering = await hMetering.manager.create(hMetering.owner, { limits: { maxSteps: 0 } })
    const resMetering = await hMetering.manager.prompt(hMetering.owner.docKey, sMetering.sessionId, crypto.randomUUID(), { text: 'metering-unlimited' }, hMetering.owner.current)
    expect(resMetering).toMatchObject({ status: 'failed', code: 'metering_unconfirmed', steps: 0 })
    expect(hMetering.getUpstreamCallCount()).toBe(0)
    // Admissions > 1 here is NOT a coordinator/admin retry: admitStep calls
    // admitAppRequest exactly once per beforeSend. The denied admission makes the
    // credential proxy answer 502 without `x-should-retry: false`
    // (invocation-credential-proxy.ts), and the worker-side OpenAI client retries
    // >= 500 responses with its default maxRetries = 2, so the step re-enters
    // beforeSend. Measured: exactly 3 admissions (1 + 2 retries). This is
    // pre-existing transport behavior, identical under a finite maxSteps, and
    // deliberately not changed by POO-277.
    expect(hMetering.admissions.length).toBeGreaterThanOrEqual(1)
    expect(hMetering.admissions.length).toBeLessThanOrEqual(3) // 1 admit + OpenAI client's 2 default retries on 502
    expect(hMetering.events.some(e => e.event.type === 'failed' && e.event.code === 'metering_unconfirmed')).toBe(true)
  }, 60_000)

  // POO-277: the remaining admission-denial codes behave the same under unlimited
  // steps — the turn ends immediately with its error code and the upstream model
  // endpoint is never reached (0 upstream calls).
  test('POO-277: maxSteps 0 (unlimited) keeps in_flight_limit and host_auth_failed admission denials immediate with 0 upstream calls', async () => {
    // 1. in_flight_limit: post-paid in-flight ceiling (409 + sentinel), denied at
    //    admission before any upstream request. The proxy answers 409 and the
    //    worker-side OpenAI client retries 409s (default maxRetries = 2), so
    //    admissions use the same 1..3 bound as the metering case above.
    const hInFlight = await createBillingHarness({
      admitBehavior: () => {
        throw new AdminError('Too many in-flight requests', 'in_flight_limit', { status: 409 })
      },
      onUpstreamFetch: () => new Response('should never be reached', { status: 500 }),
    })
    const sInFlight = await hInFlight.manager.create(hInFlight.owner, { limits: { maxSteps: 0 } })
    const resInFlight = await hInFlight.manager.prompt(hInFlight.owner.docKey, sInFlight.sessionId, crypto.randomUUID(), { text: 'in-flight-unlimited' }, hInFlight.owner.current)
    expect(resInFlight).toMatchObject({ status: 'failed', code: 'in_flight_limit', steps: 0 })
    expect(hInFlight.getUpstreamCallCount()).toBe(0)
    expect(hInFlight.admissions.length).toBeGreaterThanOrEqual(1)
    expect(hInFlight.admissions.length).toBeLessThanOrEqual(3) // 1 admit + OpenAI client's 2 default retries on 409
    expect(hInFlight.events.some(e => e.event.type === 'failed' && e.event.code === 'in_flight_limit')).toBe(true)
    expect(hInFlight.outbox.entries(hInFlight.identity.accountId, 'https://admin.polo.test')).toHaveLength(0)

    // 2. host_auth_failed: 401-class admin auth error at admission, also surfaced
    //    through a retryable 502 from the proxy (same 1..3 admissions bound).
    const hAuth = await createBillingHarness({
      admitBehavior: () => {
        throw new AdminError('Host token expired', 'TOKEN_EXPIRED', { status: 401 })
      },
      onUpstreamFetch: () => new Response('should never be reached', { status: 500 }),
    })
    const sAuth = await hAuth.manager.create(hAuth.owner, { limits: { maxSteps: 0 } })
    const resAuth = await hAuth.manager.prompt(hAuth.owner.docKey, sAuth.sessionId, crypto.randomUUID(), { text: 'auth-failed-unlimited' }, hAuth.owner.current)
    expect(resAuth).toMatchObject({ status: 'failed', code: 'host_auth_failed', steps: 0 })
    expect(hAuth.getUpstreamCallCount()).toBe(0)
    expect(hAuth.admissions.length).toBeGreaterThanOrEqual(1)
    expect(hAuth.admissions.length).toBeLessThanOrEqual(3) // 1 admit + OpenAI client's 2 default retries on 502
    expect(hAuth.events.some(e => e.event.type === 'failed' && e.event.code === 'host_auth_failed')).toBe(true)
    expect(hAuth.outbox.entries(hAuth.identity.accountId, 'https://admin.polo.test')).toHaveLength(0)
  }, 60_000)

  test('propagates settlement="unknown" when finishRun fails and marks outbox conflict on idempotency_conflict', async () => {
    const h = await createBillingHarness({
      finishFails: true,
      onUpstreamFetch: () => {
        const body =
          sseChunk({ role: 'assistant', content: 'Finished text' }, null)
          + sseChunk({}, 'stop')
          + sseChunk({}, null, { prompt_tokens: 40, completion_tokens: 12 })
          + 'data: [DONE]\n\n'
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    })

    const session = await h.manager.create(h.owner, {})
    const res = await h.manager.prompt(h.owner.docKey, session.sessionId, crypto.randomUUID(), { text: 'hello' }, h.owner.current)
    expect(res.status).toBe('completed')
    expect(res.text).toBe('Finished text')
    // Must reflect 'unknown' from finally finishRun failure (NOT the stale pre-finally 'confirmed').
    expect(res.settlement).toBe('unknown')

    // Also verify recordStepUsage marks conflict on idempotency_conflict.
    const hConflict = await createBillingHarness({
      recordUsageBehavior: () => {
        throw new AdminError('duplicate mismatch', 'idempotency_conflict', { status: 409 })
      },
      onUpstreamFetch: () => {
        const body =
          sseChunk({ role: 'assistant', content: 'Conflict reply' }, null)
          + sseChunk({}, 'stop')
          + sseChunk({}, null, { prompt_tokens: 30, completion_tokens: 5 })
          + 'data: [DONE]\n\n'
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    })
    const s2 = await hConflict.manager.create(hConflict.owner, {})
    const r2 = await hConflict.manager.prompt(hConflict.owner.docKey, s2.sessionId, crypto.randomUUID(), { text: 'conflict' }, hConflict.owner.current)
    expect(r2.settlement).toBe('unknown')
    // Conflicted entry is retired from active replayable outbox entries.
    expect(hConflict.outbox.entries(hConflict.identity.accountId, 'https://admin.polo.test')).toHaveLength(0)
  }, 45_000)

  test('supports POO-248 401 refresh-and-retry, rejects insufficient_credit with HTTP 402, and rejects in_flight_limit with HTTP 409', async () => {
    // 1. POO-248 401 refresh-and-retry on admitAppRequest
    let refreshCalls = 0
    const hRefresh = await createBillingHarness({
      onRefreshSession: async (accountId, adminOrigin) => {
        refreshCalls++
        return { accountId, adminOrigin }
      },
      admitBehavior: callIndex => {
        if (callIndex === 1) {
          throw new AdminError('Token expired', 'TOKEN_EXPIRED', { status: 401 })
        }
      },
      onUpstreamFetch: () => {
        const body =
          sseChunk({ role: 'assistant', content: 'Refreshed OK' }, null)
          + sseChunk({}, 'stop')
          + sseChunk({}, null, { prompt_tokens: 25, completion_tokens: 6 })
          + 'data: [DONE]\n\n'
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    })
    const sRefresh = await hRefresh.manager.create(hRefresh.owner, {})
    const resRefresh = await hRefresh.manager.prompt(hRefresh.owner.docKey, sRefresh.sessionId, crypto.randomUUID(), { text: 'retry-401' }, hRefresh.owner.current)
    expect(refreshCalls).toBe(1)
    expect(resRefresh).toMatchObject({ status: 'completed', text: 'Refreshed OK', settlement: 'confirmed' })

    // 2. insufficient_credit -> proxy returns 402 (never hits upstream) & turn fails with insufficient_credit
    const hCredit = await createBillingHarness({
      admitBehavior: () => {
        throw new AdminError('No credit left', 'insufficient_credit', { status: 402 })
      },
      onUpstreamFetch: () => new Response('should never be reached', { status: 500 }),
    })
    const sCredit = await hCredit.manager.create(hCredit.owner, {})
    const resCredit = await hCredit.manager.prompt(hCredit.owner.docKey, sCredit.sessionId, crypto.randomUUID(), { text: 'no-credit' }, hCredit.owner.current)
    expect(resCredit).toMatchObject({ status: 'failed', code: 'insufficient_credit', steps: 0 })
    expect(hCredit.getUpstreamCallCount()).toBe(0)
    expect(hCredit.events.some(e => e.event.type === 'failed' && e.event.code === 'insufficient_credit')).toBe(true)
    expect(hCredit.outbox.entries(hCredit.identity.accountId, 'https://admin.polo.test')).toHaveLength(0)

    // 3. in_flight_limit -> proxy returns 409 (never hits upstream) & turn fails with in_flight_limit
    const hFlight = await createBillingHarness({
      admitBehavior: () => {
        throw new AdminError('Too many in flight', 'in_flight_limit', { status: 409 })
      },
      onUpstreamFetch: () => new Response('should never be reached', { status: 500 }),
    })
    const sFlight = await hFlight.manager.create(hFlight.owner, {})
    const resFlight = await hFlight.manager.prompt(hFlight.owner.docKey, sFlight.sessionId, crypto.randomUUID(), { text: 'in-flight' }, hFlight.owner.current)
    expect(resFlight).toMatchObject({ status: 'failed', code: 'in_flight_limit', steps: 0 })
    expect(hFlight.getUpstreamCallCount()).toBe(0)
  }, 60_000)
})

describe('POO-247 BRC-04-SESSION: failed session events carry the settlement when it is pending/unknown', () => {
  function fakeBackendManager(events: SessionEventEnvelope[], runTurn: (callbacks: { onEvent: (event: unknown) => void }) => Promise<{ text: string; settlement?: string }>) {
    const dir = mkdtempSync(join(tmpdir(), 'polo-sess-brc04-'))
    const storage = new AppSdkStorage({ root: join(dir, 'sdk-storage') })
    const controller = new AbortController()
    const owner: SessionOwnerContext = {
      docKey: 'doc-brc04:0',
      runtime: {
        identityKey: 'k-brc04',
        identity: { accountId: crypto.randomUUID(), productSpaceId: crypto.randomUUID(), artifactInstanceId: crypto.randomUUID(), versionId: crypto.randomUUID(), version: '1.0.0' },
        executionId: 'exec-brc04',
        runtimeGeneration: 1,
        scopeGeneration: 1,
        workspaceId: 'ws-brc04',
        runtimeKind: 'static',
        controller,
      } as SessionOwnerContext['runtime'],
      storage,
      storageRootDir: join(dir, 'sdk-storage'),
      current: async () => true,
      emitEvent: env => events.push(env),
      emitToolCall: () => {},
    }
    const manager = new AppSdkSessionManager({
      backendFactory: async () => ({
        runTurn: async (_input: unknown, callbacks: { onEvent: (event: unknown) => void }) => runTurn(callbacks),
        async abort() {},
        async dispose() {},
      }) as unknown as SessionRuntimeBackend,
    })
    return { manager, owner, cleanup: async () => { await manager.disposeAll().catch(() => {}); rmSync(dir, { recursive: true, force: true }) } }
  }

  test('a failing turn after a pending step emits failed WITH the annex and returns settlement=pending', async () => {
    const events: SessionEventEnvelope[] = []
    const { manager, owner, cleanup } = fakeBackendManager(events, async callbacks => {
      callbacks.onEvent({ type: 'step', index: 0, settlement: 'pending' })
      throw new Error('controlled backend failure')
    })
    try {
      const session = await manager.create(owner, {})
      const res = await manager.prompt(owner.docKey, session.sessionId, crypto.randomUUID(), { text: 'boom' }, owner.current)
      expect(res.status).toBe('failed')
      // turnResult settlement stays truthful: pending, never masked.
      expect(res.settlement).toBe('pending')
      const failed = events.filter(e => e.event.type === 'failed')
      expect(failed.length).toBeGreaterThanOrEqual(1)
      const terminal = failed[failed.length - 1]!
      expect((terminal.event as { settlement?: string }).settlement).toBe('pending')
      expect((terminal.event as { code?: string }).code).not.toBe('metering_unconfirmed')
    } finally { await cleanup() }
  })

  test('a failing turn with no reported settlement emits failed WITHOUT a settlement field (no_charge)', async () => {
    const events: SessionEventEnvelope[] = []
    const { manager, owner, cleanup } = fakeBackendManager(events, async () => {
      throw new Error('controlled backend failure')
    })
    try {
      const session = await manager.create(owner, {})
      const res = await manager.prompt(owner.docKey, session.sessionId, crypto.randomUUID(), { text: 'boom' }, owner.current)
      expect(res).toMatchObject({ status: 'failed', settlement: 'no_charge' })
      const failed = events.filter(e => e.event.type === 'failed')
      expect(failed.length).toBeGreaterThanOrEqual(1)
      for (const envelope of failed) expect('settlement' in envelope.event).toBe(false)
    } finally { await cleanup() }
  })
})
