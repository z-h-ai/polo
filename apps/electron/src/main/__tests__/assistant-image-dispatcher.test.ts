import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AdminError } from '@polo-ai/shared/admin'
import { BillingOutbox, type AssistantBillingJournalScope } from '@polo-ai/shared/admin/billing-outbox'
import { clearInvocationCredentials, setInvocationCredential } from '@polo-ai/shared/credentials'
import { clearInvocationLlmConnections, setInvocationLlmConnections, type LlmConnection } from '@polo-ai/shared/config'
import { AssistantBillingCoordinator, type AssistantBillingTransport } from '../../../../../packages/server-core/src/runtime/assistant-billing'
import { AppSdkImageError, DEFAULT_IMAGE_MODEL, type ImageHttpFetch } from '../app-sdk-image'
import { createAssistantImageDispatcher } from '../host-tools/assistant-image-dispatcher'

const ONE_PIXEL_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const CONNECTION_SLUG = 'polo-space-dispatcher-test'
const REAL_KEY = 'sk-real-dispatcher-secret'

const dirs: string[] = []
const servers: Array<{ stop: (force: boolean) => void }> = []

afterEach(() => {
  clearInvocationLlmConnections()
  clearInvocationCredentials()
  for (const server of servers.splice(0)) server.stop(true)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface HarnessOptions {
  /** Upstream gateway response for the image request. */
  upstream?: (req: Request, body: Record<string, unknown>, call: number) => Response | Promise<Response>
  transport?: Partial<AssistantBillingTransport>
}

/**
 * Real `InvocationCredentialProxy` (started by the executor) + real
 * `AssistantBillingCoordinator` with a fake admin transport + a fake upstream
 * gateway. The recording fetch only observes which URL the executor calls;
 * the dispatcher must send everything through the loopback proxy.
 */
async function createHarness(options: HarnessOptions = {}) {
  const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: randomUUID(), productSpaceId: randomUUID(), adminOrigin: 'https://admin.example' }
  const dir = mkdtempSync(join(tmpdir(), 'polo-dispatcher-')); dirs.push(dir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const events: any[] = []
  let upstreamCalls = 0
  const upstreamHeaders: Array<Record<string, string>> = []
  const upstreamBodies: Array<Record<string, unknown>> = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      upstreamCalls++
      const headers: Record<string, string> = {}
      req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
      upstreamHeaders.push(headers)
      upstreamBodies.push(await req.json())
      if (options.upstream) return await options.upstream(req, upstreamBodies[upstreamCalls - 1]!, upstreamCalls)
      const count = typeof upstreamBodies[upstreamCalls - 1]?.n === 'number' ? upstreamBodies[upstreamCalls - 1]!.n as number : 1
      return new Response(JSON.stringify({ data: Array.from({ length: count }, () => ({ b64_json: ONE_PIXEL_PNG_B64 })) }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-oneapi-request-id': `oneapi-img-${upstreamCalls}` },
      })
    },
  })
  servers.push(server)
  const connection: LlmConnection = {
    slug: CONNECTION_SLUG,
    name: 'Dispatcher Test Connection',
    providerType: 'pi_compat',
    authType: 'api_key_with_endpoint',
    managedBy: 'admin',
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    defaultModel: DEFAULT_IMAGE_MODEL,
    models: [DEFAULT_IMAGE_MODEL],
    customEndpoint: { api: 'openai-completions', supportsImages: true },
    createdAt: Date.now(),
  }
  setInvocationLlmConnections([connection])
  setInvocationCredential({ type: 'llm_api_key', connectionSlug: CONNECTION_SLUG }, { value: REAL_KEY })

  const transport: AssistantBillingTransport = {
    async start(_s, input) { events.push(['start', input]) },
    async admit(_s, runId, input) { events.push(['admit', runId, input]); return { request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: randomUUID().replaceAll('-', '') } }, idempotent: false } },
    async report(_s, input) { events.push(['report', input]); return { settlement: 'confirmed' as const } },
    async inspect() { return { settlement: 'pending' as const } },
    async finish(_s, runId, input) { events.push(['finish', runId, input]); return { runId, status: input.status, settlement: 'no_charge' as const } },
    ...options.transport,
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
  const proxyFetchCalls: string[] = []
  const recordingFetch: ImageHttpFetch = async (url, init) => {
    proxyFetchCalls.push(url)
    return await fetch(url, init)
  }
  const dispatch = createAssistantImageDispatcher({
    connectionSlug: CONNECTION_SLUG,
    billing: coordinator.hooks(scope, () => true),
    fetch: recordingFetch,
  })
  return {
    scope,
    dispatch,
    coordinator,
    outbox,
    events,
    upstreamHeaders,
    upstreamBodies,
    getUpstreamCalls: () => upstreamCalls,
    getProxyFetchCalls: () => proxyFetchCalls,
  }
}

describe('POO-286: main-assistant image dispatcher (billing + credential path)', () => {
  test('success: one run with start/admit/report/finish once each, image bounds, usable receipt, and confirmed settlement', async () => {
    const h = await createHarness()
    const result = await h.dispatch({ prompt: 'a cat', model: DEFAULT_IMAGE_MODEL, size: '1024x1024', n: 2 }, new AbortController().signal)
    expect(result.requestId).toMatch(/^host-[0-9a-f-]{36}$/)
    expect(result.images).toHaveLength(2)
    expect(result.settlement).toBe('confirmed')
    expect(h.events.map(e => e[0])).toEqual(['start', 'admit', 'report', 'finish'])
    const admit = h.events.find(e => e[0] === 'admit')!
    expect(admit[2].requestBounds).toMatchObject({ kind: 'image', imageCount: 2 })
    expect(typeof admit[2].requestBounds.bodySha256).toBe('string')
    expect(admit[2].model).toBe(DEFAULT_IMAGE_MODEL)
    const report = h.events.find(e => e[0] === 'report')!
    expect(report[1]).toMatchObject({ requestKind: 'image', outputDisposition: 'usable', actualModel: DEFAULT_IMAGE_MODEL })
    expect(h.events.find(e => e[0] === 'finish')![2]).toEqual({ status: 'completed' })
    // The receipt retired the journal entry: nothing is left for recovery.
    expect(h.outbox.entries(h.scope.accountId, h.scope.adminOrigin)).toHaveLength(0)
    // The executor hops through the loopback proxy; the real key + correlation
    // nonce only ever exist inside the proxy on the way to the gateway.
    expect(h.getProxyFetchCalls()).toHaveLength(1)
    expect(h.getProxyFetchCalls()[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1\/images\/generations$/)
    expect(h.getUpstreamCalls()).toBe(1)
    expect(h.upstreamHeaders[0]?.authorization).toBe(`Bearer ${REAL_KEY}`)
    expect(h.upstreamHeaders[0]?.['x-polo-request-id']).toMatch(/^[0-9a-f]{32}$/)
    expect(h.upstreamBodies[0]).toMatchObject({ model: DEFAULT_IMAGE_MODEL, prompt: 'a cat', n: 2, size: '1024x1024', response_format: 'b64_json' })
  })

  test('model outside the connection allowlist: zero network and zero billing calls', async () => {
    const h = await createHarness()
    await expect(h.dispatch({ prompt: 'a cat', model: 'forbidden-model' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'model_not_allowed' })
    expect(h.getProxyFetchCalls()).toHaveLength(0)
    expect(h.getUpstreamCalls()).toBe(0)
    expect(h.events).toHaveLength(0)
    expect(h.outbox.entries(h.scope.accountId, h.scope.adminOrigin)).toHaveLength(0)
  })

  test('rejected admissions map to their codes and leave no journal residue', async () => {
    const cases = [
      { error: () => new AdminError('No credit', 'insufficient_credit', { status: 402 }), code: 'insufficient_credit' },
      { error: () => new AdminError('Too many in-flight requests', 'in_flight_limit', { status: 409 }), code: 'in_flight_limit' },
      { error: () => new AdminError('Host token expired', 'TOKEN_EXPIRED', { status: 401 }), code: 'host_auth_failed' },
      { error: () => new AdminError('Admin unavailable', 'NETWORK_ERROR', { status: 503 }), code: 'metering_unconfirmed' },
    ]
    for (const testCase of cases) {
      const h = await createHarness({
        transport: { admit: async () => { throw testCase.error() } },
      })
      await expect(h.dispatch({ prompt: 'a cat', model: DEFAULT_IMAGE_MODEL }, new AbortController().signal))
        .rejects.toMatchObject({ code: testCase.code })
      // The provider gateway was never reached; only the local proxy answered.
      expect(h.getUpstreamCalls()).toBe(0)
      expect(h.getProxyFetchCalls()).toHaveLength(1)
      // The coordinator finished the never-sent run and the validated
      // no-charge acknowledgement retired the journal entry.
      expect(h.events.filter(e => e[0] === 'finish')).toHaveLength(1)
      expect(h.events.find(e => e[0] === 'finish')![2]).toMatchObject({ status: 'failed' })
      expect(h.outbox.entries(h.scope.accountId, h.scope.adminOrigin)).toHaveLength(0)
    }
  })

  test('metering_unconfirmed with a temporary admin outage says retry-later, NEVER a missing model route (R3)', async () => {
    for (const error of [
      new AdminError('Admin unavailable', 'NETWORK_ERROR', { status: 503 }),
      new AdminError('Admin timeout', 'SERVER_ERROR', { status: 500 }),
    ]) {
      const h = await createHarness({
        transport: { admit: async () => { throw error } },
      })
      try {
        await h.dispatch({ prompt: 'a cat', model: DEFAULT_IMAGE_MODEL }, new AbortController().signal)
        throw new Error('dispatch should have failed')
      } catch (caught) {
        expect(caught).toBeInstanceOf(AppSdkImageError)
        expect((caught as AppSdkImageError).code).toBe('metering_unconfirmed')
        expect((caught as AppSdkImageError).message).toContain(
          '(metering could not be confirmed because the admin server did not answer [',
        )
        expect((caught as AppSdkImageError).message).toContain(']; nothing was generated or charged — retry later with the same model)')
        // The false claim that must never appear for a temporary outage.
        expect((caught as AppSdkImageError).message).not.toContain('no image-generation metering route')
        expect((caught as AppSdkImageError).message).not.toContain('was refused by this space')
      }
    }
  })

  test('metering_unconfirmed with a deterministic admin refusal names the model (R3)', async () => {
    const h = await createHarness({
      transport: { admit: async () => { throw new AdminError('Not metered', 'VALIDATION_ERROR', { status: 400 }) } },
    })
    try {
      await h.dispatch({ prompt: 'a cat', model: DEFAULT_IMAGE_MODEL }, new AbortController().signal)
      throw new Error('dispatch should have failed')
    } catch (caught) {
      expect(caught).toBeInstanceOf(AppSdkImageError)
      expect((caught as AppSdkImageError).code).toBe('metering_unconfirmed')
      expect((caught as AppSdkImageError).message).toContain(
        `(model "${DEFAULT_IMAGE_MODEL}" was refused by this space's image metering [VALIDATION_ERROR]; use an image model such as the ones listed for polo_image_generate)`,
      )
    }
  })

  test('metering_unconfirmed from a non-admin failure stays neutral (R3)', async () => {
    const h = await createHarness({
      transport: { admit: async () => { throw new Error('gateway unreachable') } },
    })
    try {
      await h.dispatch({ prompt: 'a cat', model: DEFAULT_IMAGE_MODEL }, new AbortController().signal)
      throw new Error('dispatch should have failed')
    } catch (caught) {
      expect(caught).toBeInstanceOf(AppSdkImageError)
      expect((caught as AppSdkImageError).code).toBe('metering_unconfirmed')
      expect((caught as AppSdkImageError).message).toContain(
        '(metering could not be confirmed before any request was sent; nothing was generated or charged)',
      )
      expect((caught as AppSdkImageError).message).not.toContain('no image-generation metering route')
      expect((caught as AppSdkImageError).message).not.toContain('was refused by this space')
      expect((caught as AppSdkImageError).message).not.toContain('did not answer')
    }
  })

  test('report failure: images still return with settlement pending, and recovery retires the receipt', async () => {
    let reportWorks = false
    const h = await createHarness({
      transport: {
        report: async () => {
          if (!reportWorks) throw new Error('Original session unavailable')
          return { settlement: 'confirmed' as const }
        },
      },
    })
    const result = await h.dispatch({ prompt: 'a cat', model: DEFAULT_IMAGE_MODEL }, new AbortController().signal)
    expect(result.images).toHaveLength(1)
    expect(result.settlement).toBe('pending')
    const entries = h.outbox.entries(h.scope.accountId, h.scope.adminOrigin)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.phase).toBe('receipt')
    expect(entries[0]!.receipt?.outputDisposition).toBe('usable')
    // Recovery sweep stages/sets the retained receipt once the channel works.
    reportWorks = true
    await h.coordinator.recover(h.scope.accountId, h.scope.adminOrigin)
    expect(h.outbox.entries(h.scope.accountId, h.scope.adminOrigin)).toHaveLength(0)
  })

  test('gateway failures map to their codes: 402, 409 sentinel, 401, 504, and empty data', async () => {
    const cases: Array<{ name: string; respond: () => Response; code: string }> = [
      { name: '402 insufficient credit', respond: () => new Response('POLO_INSUFFICIENT_CREDIT: empty balance', { status: 402 }), code: 'insufficient_credit' },
      { name: '409 in-flight sentinel', respond: () => new Response('POLO_IN_FLIGHT_LIMIT: slow down', { status: 409 }), code: 'in_flight_limit' },
      { name: '401 gateway auth', respond: () => new Response('unauthorized', { status: 401 }), code: 'host_auth_failed' },
      { name: '504 gateway timeout', respond: () => new Response('gateway timeout', { status: 504 }), code: 'image_timeout' },
      { name: 'empty data', respond: () => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } }), code: 'no_output' },
    ]
    for (const testCase of cases) {
      const h = await createHarness({ upstream: () => testCase.respond() })
      await expect(h.dispatch({ prompt: 'a cat', model: DEFAULT_IMAGE_MODEL }, new AbortController().signal))
        .rejects.toMatchObject({ code: testCase.code })
      expect(h.getUpstreamCalls()).toBe(1)
      // No retry: exactly one provider request per dispatch, always.
      expect(h.getProxyFetchCalls()).toHaveLength(1)
    }
  })

  test('an oversized response maps to image_failed and is never retried', async () => {
    // Split from the loop above: cancelling a >40 MiB proxied stream leaves
    // background socket teardown that perturbs the next loopback fetch in the
    // same process, so this case gets its own harness and a settle delay.
    const h = await createHarness({
      upstream: () => new Response(new Uint8Array(40 * 1024 * 1024 + 1).fill(120), { status: 200, headers: { 'content-type': 'application/json' } }),
    })
    await expect(h.dispatch({ prompt: 'a cat', model: DEFAULT_IMAGE_MODEL }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'image_failed' })
    expect(h.getUpstreamCalls()).toBe(1)
    expect(h.getProxyFetchCalls()).toHaveLength(1)
    await Bun.sleep(50)
  })

  test('abort maps to request_cancelled before any network request or billing call', async () => {
    // NOTE: an abort in the middle of the proxied provider request cannot be
    // exercised here — under Bun's node:http polyfill a downstream disconnect
    // never unblocks the proxy handler (ServerResponse 'close' and
    // http.request signal do not fire), so proxy.close() would hang forever.
    // That is a pre-existing runtime gap in the shared proxy, out of scope for
    // POO-286 U3; on real Electron node:http the executor's abort path is the
    // pre-existing POO-250 behavior.
    const h = await createHarness()
    const controller = new AbortController()
    controller.abort()
    await expect(h.dispatch({ prompt: 'a cat', model: DEFAULT_IMAGE_MODEL }, controller.signal))
      .rejects.toMatchObject({ code: 'request_cancelled' })
    expect(h.getProxyFetchCalls()).toHaveLength(0)
    expect(h.getUpstreamCalls()).toBe(0)
    expect(h.events).toHaveLength(0)
    expect(h.outbox.entries(h.scope.accountId, h.scope.adminOrigin)).toHaveLength(0)
  })

  test('an admission error surfaces as AppSdkImageError so batch fault isolation keeps working', async () => {
    const h = await createHarness({
      transport: { admit: async () => { throw new AdminError('No credit', 'insufficient_credit', { status: 402 }) } },
    })
    try {
      await h.dispatch({ prompt: 'a cat', model: DEFAULT_IMAGE_MODEL }, new AbortController().signal)
      throw new Error('dispatch should have failed')
    } catch (error) {
      expect(error).toBeInstanceOf(AppSdkImageError)
      expect((error as AppSdkImageError).code).toBe('insufficient_credit')
    }
  })
})
