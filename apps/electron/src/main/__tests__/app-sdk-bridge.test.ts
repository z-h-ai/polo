import { afterEach, expect, test } from 'bun:test'
import { AdminError } from '@polo-ai/shared/admin'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AppSdkBridge, sdkLocalOrigin, type AppSdkPublishPort } from '../app-sdk-bridge'
import { AppSdkPublishError } from '../app-sdk-publish'
import { AppSdkSessionManager } from '../app-sdk-session'
import { AppSdkStorageError } from '../app-sdk-storage'
import { LocalAppRuntimeCoordinator } from '../local-app-runtime/runtime-coordinator'
import { AppBillingOutbox } from '../local-app-runtime/app-billing-outbox'
import type { HostLlmPublicResult } from '@polo-ai/shared/agent/host-llm-executor'
import type { ActiveRuntime } from '../local-app-runtime/runtime-coordinator'
import type { PoloErrorCode } from '../../../../../packages/sdk/src/protocol'
const closers: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of closers.splice(0)) await close() })
async function setup(capabilities: { storage?: boolean; publish?: boolean | AppSdkPublishPort; preloadPath?: string; bundleRoot?: string; sessionManager?: AppSdkSessionManager } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'polo-sdk-test-'))
  let deny = false
  let scope = true, now = Date.now(), hold = false, finishFails = false, pending = false, partial = false, queryFails = false, finishConfirmed = false
  let entered!: () => void, releaseStart!: () => void
  let startBarrier: Promise<void> | undefined
  const calls: { kind: string; signal?: AbortSignal; abortedAtCall?: boolean; accountId?: string; runId?: string; status?: string }[] = []
  const executedInputs: Record<string, unknown>[] = []
  let providers = 0
  let imageProviders = 0
  let holdImage = false
  let failImagePrompt: string | undefined
  const ONE_PIXEL_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const coordinator = new LocalAppRuntimeCoordinator({ now: () => now, isScopeCurrent: async () => scope, billingOutbox: new AppBillingOutbox(dir), getAdminOrigin: () => 'https://sdk.example',
    admin: {
      startAppRun: async (input, options) => { calls.push({ kind: 'start', runId: input.runId, ...options }); if (deny) throw new AdminError('insufficient', 'insufficient_credit'); entered?.(); if (startBarrier) await startBarrier; return {} },
      admitAppRequest: async (_id, input) => { calls.push({ kind: 'admit' }); return { request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false } },
      recordAppUsage: async (_input, options) => { calls.push({ kind: 'receipt', ...options }); return { settlement: pending ? 'pending' : 'confirmed' } },
      finishAppRun: async (runId, input, options) => { calls.push({ kind: 'finish', runId, status: input.status, abortedAtCall: options?.signal?.aborted, ...options }); if (finishFails) throw new Error('offline'); return { settlement: finishConfirmed ? 'confirmed' : pending ? 'pending' : 'confirmed' } },
    }, resolveWorkspaceRoot: () => dir, loadWorkspaceConfig: () => ({ defaults: { defaultLlmConnection: 'managed' } }), getDefaultLlmConnection: () => 'managed',
    createExecutor: ({ beforeSend }) => ({ execute: async input => {
      executedInputs.push({ prompt: input.prompt, ...(input.model ? { model: input.model } : {}), ...(input.images ? { images: input.images } : {}) })
      await beforeSend?.({ model: 'model', hostRequestId: 'host-' + crypto.randomUUID(), credentialFingerprint: 'a'.repeat(64), transportBaseUrl: 'https://provider.example/v1' })
      providers++
      if (hold) await new Promise<void>(resolve => { if (input.signal?.aborted) resolve(); else input.signal?.addEventListener('abort', () => resolve(), { once: true }) })
      if (queryFails) return { status: 'failed', requestId: 'host-id', model: 'model', error: { code: 'host_failed', reason: 'provider exploded', message: 'provider exploded' } } as unknown as HostLlmPublicResult
      return input.signal?.aborted ? { status: 'cancelled', requestId: 'host-id', model: 'model', error: { code: 'cancelled', reason: 'caller_aborted', message: 'cancelled' } } as HostLlmPublicResult : {
        status: partial ? 'partial' : 'completed', requestId: 'host-id', model: 'model', provider: 'openai', text: 'ORIGINAL_PRIVATE_RESULT', usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 5, reportedModel: 'model', terminalReason: 'stop', provenance: 'provider_final' }, providerObservation: { version: 1, state: 'observed', responseStatus: 200, providerRequestId: 'id' },
      } as HostLlmPublicResult
    }, dispose: async () => {} }),
    createImageExecutor: ({ beforeSend }) => ({ execute: async input => {
      await beforeSend?.({ model: input.model ?? 'doubao-seedream-5-5-261028', hostRequestId: 'host-' + crypto.randomUUID(), credentialFingerprint: 'a'.repeat(64), transportBaseUrl: 'https://provider.example/v1', requestBounds: { kind: 'image', imageCount: input.n ?? 1, bodySha256: 'c'.repeat(64) } })
      imageProviders++
      if (holdImage) await new Promise<void>(resolve => { if (input.signal?.aborted) resolve(); else input.signal?.addEventListener('abort', () => resolve(), { once: true }) })
      if (input.signal?.aborted) return { status: 'cancelled', model: input.model ?? 'doubao-seedream-5-5-261028', requestId: 'host-img', errorCode: 'request_cancelled' }
      if (failImagePrompt && input.prompt === failImagePrompt) return { status: 'failed', model: input.model ?? 'doubao-seedream-5-5-261028', requestId: 'host-img', errorCode: 'image_failed', upstreamMessage: "The parameter 'size' specified in the request are not valid: image area must be at least 921600 pixels" }
      return { status: 'completed', model: input.model ?? 'doubao-seedream-5-5-261028', requestId: 'host-img', images: [{ b64Json: ONE_PIXEL_PNG_B64, mimeType: 'image/png' }], providerObservation: { version: 1, state: 'observed', responseStatus: 200, providerRequestId: 'img-provider-id' } }
    }, dispose: async () => {} }),
  })
  await coordinator.ensureGateway()
  const identity = { accountId: crypto.randomUUID(), productSpaceId: crypto.randomUUID(), artifactInstanceId: crypto.randomUUID(), versionId: crypto.randomUUID(), version: '1.0.0' }
  const input = { identity, executionId: 'execution', runtimeGeneration: 1, scopeGeneration: 1, workspaceId: 'workspace', runtimeKind: 'static' as const }
  const generation = coordinator.issueBrowserCapability(input)
  const runtime = coordinator.registerActiveRuntime({ ...input, capabilityGeneration: generation })
  const host = Object.assign(new EventEmitter(), { id: 1 })
  const makeGuest = (id = 2) => {
    const events: unknown[] = []
    const frame = { url: 'http://127.0.0.1:43123/', detached: false, send: (_channel: string, data: unknown) => events.push(data) }
    const guest = Object.assign(new EventEmitter(), { id, mainFrame: frame, hostWebContents: host, getType: () => 'webview', isDestroyed: () => false, isLoadingMainFrame: () => false })
    return { guest, frame, events }
  }
  // Fakes for the two host capabilities; every call is recorded so tests can prove what reached them.
  const storageRoots: string[] = [], shown: string[] = [], publishCalls: { method: string; args: unknown[] }[] = []
  const account = { id: 'airdrop-user', name: 'Maker' }
  const publishPort: AppSdkPublishPort = {
    status: async accountId => { publishCalls.push({ method: 'status', args: [accountId] }); return { bound: false, provider: 'airdrop' } },
    bind: async accountId => { publishCalls.push({ method: 'bind', args: [accountId] }); return { bound: true, provider: 'airdrop', account } },
    bindWithToken: async (...args) => { publishCalls.push({ method: 'bindWithToken', args }); return { bound: true, provider: 'airdrop', account } },
    deploy: async (...args) => { publishCalls.push({ method: 'deploy', args }); return { provider: 'airdrop', projectId: 'p1', slug: 'abc123', url: 'https://airdrop.z-h-ai.com/p/abc123', version: 1, isPublic: true } },
    setVisibility: async (...args) => { publishCalls.push({ method: 'setVisibility', args }); return { provider: 'airdrop', projectId: 'p1', isPublic: false } },
    forget: async accountId => { publishCalls.push({ method: 'forget', args: [accountId] }); return { bound: false } },
  }
  const bridge = new AppSdkBridge({ coordinator, preloadPath: capabilities.preloadPath ?? '/packaged/app-sdk-preload.cjs', workspaceForHost: id => id === 1 ? 'workspace' : null, scopeCurrent: () => scope,
    ...(capabilities.storage === false ? {} : {
      storageRoot: identity => { storageRoots.push(identity.artifactInstanceId); return join(dir, 'sandboxes', identity.accountId, identity.productSpaceId, identity.artifactInstanceId) },
      showItemInFolder: path => shown.push(path),
    }),
    ...(capabilities.bundleRoot ? { bundleRoot: () => capabilities.bundleRoot! } : {}),
    ...(capabilities.sessionManager ? { sessionManager: capabilities.sessionManager } : {}),
    ...(capabilities.publish === false ? {} : { publish: typeof capabilities.publish === 'object' ? capabilities.publish : publishPort }),
  })
  bridge.registerLaunch(1, runtime, 'http://127.0.0.1:43123/')
  const prefs: any = { preload: '/untrusted.cjs', nodeIntegration: true }
  bridge.prepareGuest(1, 'http://127.0.0.1:43123/', prefs)
  const ticket = prefs.additionalArguments[0].split('=')[1]
  const { guest, frame, events } = makeGuest()
  bridge.attachGuest(host as any, guest as any)
  const invoke = (request: unknown, sender: any = guest, senderFrame: any = frame, nonce: unknown = ticket) => bridge.invoke({ sender, senderFrame }, request, nonce)
  closers.push(async () => { bridge.dispose(); await coordinator.shutdown(); rmSync(dir, { recursive: true, force: true }) })
  return { bridge, coordinator, runtime, prefs, ticket, guest, frame, events, makeGuest, invoke, calls, executedInputs, providers: () => providers, imageProviders: () => imageProviders,
    storageRoots, shown, publishCalls, dir, publishPort,
    deny: () => { deny = true }, setScope: (v: boolean) => { scope = v }, expire: () => { now += 86_400_001 }, hold: () => { hold = true }, holdImage: () => { holdImage = true }, failImagePrompt: (p: string) => { failImagePrompt = p }, pending: () => { pending = true }, partial: () => { partial = true }, failFinish: () => { finishFails = true }, failQuery: () => { queryFails = true }, finishConfirmed: () => { finishConfirmed = true },
    barrier: () => { startBarrier = new Promise<void>(r => { releaseStart = r }); return new Promise<void>(r => { entered = r }) }, releaseStart: () => { startBarrier = undefined; releaseStart() },
  }
}
const start = (callId = crypto.randomUUID()) => ({ action: 'start', callId, input: { prompt: 'quote', responseFormat: 'text' } })
const wait = async (check: () => boolean) => { for (let i = 0; i < 200; i++) { if (check()) return; await Bun.sleep(1) } throw new Error('condition timed out') }
test('only exact loopback origins qualify and Main strips injected preload/preferences', async () => {
  for (const url of ['https://example.com', 'http://localhost:123/', 'http://127.0.0.1/', 'http://x@127.0.0.1:123/', 'file:///a']) expect(sdkLocalOrigin(url)).toBeNull()
  const f = await setup(); expect(f.prefs).toMatchObject({ preload: '/packaged/app-sdk-preload.cjs', nodeIntegration: false, nodeIntegrationInSubFrames: false, sandbox: true, contextIsolation: true, webSecurity: true })
  const other: any = { preload: '/bad' }; f.bridge.prepareGuest(99, f.frame.url, other); expect(other.preload).toBeUndefined()
})
test('plain page, wrong ticket, iframe, sibling and foreign origins cannot start providers', async () => {
  const f = await setup()
  const sibling = f.makeGuest(3); f.bridge.attachGuest(f.guest.hostWebContents as any, sibling.guest as any)
  expect(await f.invoke(start(), f.guest, f.frame, 'wrong')).toMatchObject({ ok: false })
  expect(await f.invoke(start(), f.guest, { ...f.frame })).toMatchObject({ ok: false })
  expect(await f.invoke({ action: 'info' })).toMatchObject({ ok: true })
  expect(await f.invoke(start(), sibling.guest, sibling.frame)).toMatchObject({ ok: false })
  f.frame.url = 'http://127.0.0.1:43124/'
  expect(await f.invoke(start())).toMatchObject({ ok: false }); expect(f.providers()).toBe(0)
})
test('one Main-owned query has one admission/receipt/finish and independent original-identity cleanup', async () => {
  const f = await setup(); const request = start(); const reply = await f.invoke(request) as any
  expect(reply).toMatchObject({ ok: true, data: { text: 'ORIGINAL_PRIVATE_RESULT', settlement: 'confirmed' } })
  expect(f.calls.map(c => c.kind)).toEqual(['start','admit','receipt','finish']); expect(f.providers()).toBe(1)
  expect(f.calls.find(c => c.kind === 'finish')?.abortedAtCall).toBe(false)
  expect(await f.invoke(request)).toMatchObject({ ok: false, error: { code: 'idempotency_conflict' } })
  expect(f.events.map((e: any) => e.phase)).toEqual(['starting','running','settling','completed'])
})
test('partial query and pending settlement remain independent; finish uses existing completed enum', async () => {
  const f = await setup(); f.partial(); f.pending()
  expect(await f.invoke(start())).toMatchObject({ ok: true, data: { status: 'partial', settlement: 'pending' } })
  expect(f.calls.find(c => c.kind === 'finish')?.status).toBe('completed')
})
test('cancel before start authorization returns admits no provider and finishes original run', async () => {
  const f = await setup(), request = start(), entered = f.barrier(); const result = f.invoke(request)
  await entered; expect(await f.invoke({ action: 'cancel', callId: request.callId })).toMatchObject({ ok: true })
  f.releaseStart(); expect(await result).toMatchObject({ ok: false, error: { code: 'request_cancelled' } }); expect(f.providers()).toBe(0)
  expect(f.calls.find(c => c.kind === 'finish')).toMatchObject({ status: 'cancelled', accountId: f.runtime.identity.accountId })
})
test('active cancellation, reload and account/scope loss never deliver old text to a new document', async () => {
  for (const action of ['cancel','reload','scope','close'] as const) {
    const f = await setup(); f.hold(); const request = start(); const result = f.invoke(request)
    await wait(() => f.providers() === 1)
    if (action === 'cancel') await f.invoke({ action: 'cancel', callId: request.callId })
    if (action === 'reload') { f.guest.emit('did-start-navigation', {}, f.frame.url, false, true); f.guest.emit('dom-ready') }
    if (action === 'scope') { f.setScope(false); f.runtime.controller.abort() }
    if (action === 'close') f.guest.emit('destroyed')
    const reply = await result as any; expect(reply.ok).toBe(false); expect(JSON.stringify(reply)).not.toContain('ORIGINAL_PRIVATE_RESULT')
    expect(f.calls.filter(c => c.kind === 'finish')).toHaveLength(1)
    expect(f.calls.find(c => c.kind === 'finish')?.abortedAtCall).toBe(false)
  }
})
test('capability TTL/revocation, stopped runtime and replacement generation reject before provider', async () => {
  for (const action of ['ttl','revoke','replace','scope'] as const) {
    const f = await setup(); await f.invoke({ action: 'info' })
    if (action === 'ttl') f.expire()
    if (action === 'revoke') f.coordinator.capabilities.revoke(f.runtime.capabilityGeneration!)
    if (action === 'replace') f.coordinator.registerActiveRuntime({ ...f.runtime, runtimeGeneration: 2 })
    if (action === 'scope') f.setScope(false)
    expect(await f.invoke(start())).toMatchObject({ ok: false }); expect(f.providers()).toBe(0)
  }
})
test('same-document hash navigation does not cancel; pending finish is unknown and never retries the model', async () => {
  const f = await setup(); await f.invoke({ action: 'info' }); f.guest.emit('did-start-navigation', {}, f.frame.url+'#a', true, true); f.failFinish()
  expect(await f.invoke(start())).toMatchObject({ ok: true, data: { settlement: 'unknown' } }); expect(f.providers()).toBe(1)
})

test('credit rejection and post-authorization scope loss both have zero provider starts', async () => {
  const denied = await setup(); denied.deny()
  expect(await denied.invoke(start())).toMatchObject({ ok: false, error: { code: 'insufficient_credit' } }); expect(denied.providers()).toBe(0)
  const f = await setup(), entered = f.barrier(), result = f.invoke(start()); await entered
  f.setScope(false); f.releaseStart(); expect(await result).toMatchObject({ ok: false }); expect(f.providers()).toBe(0)
})

// ---- storage and publish (POO-229, protocol 1 additive feature flags) ----
const storage = (method: string, input?: unknown) => input === undefined ? { action: `storage.${method}` } : { action: `storage.${method}`, input }
const publish = (method: string, input?: unknown) => input === undefined ? { action: `publish.${method}` } : { action: `publish.${method}`, input }
const TOKEN = 'airdrop_' + 'a'.repeat(32)
const FILES = [{ path: 'index.html', content: '<h1>x</h1>' }]
test('info reports storage, publish, model_selection, POO-250, POO-242 and POO-435 thinking_level features after the original three features, with or without handlers configured', async () => {
  const f = await setup()
  const info = await f.invoke({ action: 'info' })
  expect(info).toEqual({
    ok: true,
    data: {
      protocolVersion: 1,
      features: [
        'single_query', 'cancel', 'status', 'storage', 'publish', 'model_selection',
        'image_generation', 'vision_input', 'storage_binary', 'publish_binary',
        'session', 'app_skills',
        // POO-435 (review R1): the host advertises session-create thinkingLevel support.
        'thinking_level',
      ],
    },
  })
  // POO-435 (review R7): positive assertion — the feature bit must actually be advertised,
  // so removing it from HOST_FEATURES turns this red even if the exact list drifts.
  expect((info as { data: { features: string[] } }).data.features).toContain('thinking_level')
  const bare = await setup({ storage: false, publish: false })
  expect(await bare.invoke({ action: 'info' })).toMatchObject({
    ok: true,
    data: {
      protocolVersion: 1,
      features: expect.arrayContaining([
        'storage', 'publish', 'model_selection', 'image_generation', 'vision_input',
        'storage_binary', 'publish_binary', 'session', 'app_skills', 'thinking_level',
      ]),
    },
  })
  // Validation still comes first; an unconfigured capability is "unavailable".
  expect(await bare.invoke(storage('read', '../x'))).toMatchObject({ ok: false, error: { code: 'storage_path_invalid' } })
  expect(await bare.invoke(publish('bindWithToken', 'short'))).toMatchObject({ ok: false, error: { code: 'publish_invalid_input' } })
  expect(await bare.invoke(storage('read', 'x'))).toMatchObject({ ok: false, error: { code: 'storage_unavailable' } })
  expect(await bare.invoke(storage('write', { path: 'a.txt', content: 'x' }))).toMatchObject({ ok: false, error: { code: 'storage_unavailable' } })
  expect(await bare.invoke(publish('bind'))).toMatchObject({ ok: false, error: { code: 'publish_unavailable' } })
  expect(await bare.invoke(publish('deploy', { name: 'Game', files: FILES }))).toMatchObject({ ok: false, error: { code: 'publish_unavailable' } })
})

test('a per-call model request passes validation and reaches the coordinator query; a malformed one never starts a provider', async () => {
  const f = await setup()
  expect(await f.invoke({ action: 'start', callId: crypto.randomUUID(), input: { prompt: 'quote', model: 'deepseek-chat' } })).toMatchObject({ ok: true })
  expect(f.providers()).toBe(1)
  for (const model of ['DeepSeek-Chat', '-deepseek', 'deepseek chat', 'a'.repeat(129), 42]) {
    expect(await f.invoke({ action: 'start', callId: crypto.randomUUID(), input: { prompt: 'quote', model } })).toEqual({ ok: false, error: { code: 'invalid_request' } })
  }
  expect(f.providers()).toBe(1)
  expect(f.calls.filter(c => c.kind === 'admit')).toHaveLength(1)
})

test('storage and publish pass the security gate: unbound, wrong-ticket, iframe, sibling, plain and foreign-origin senders are rejected', async () => {
  const f = await setup()
  const write = storage('write', { path: 'notes.txt', content: '你好' })
  const requests = [write, storage('info'), publish('status'), publish('deploy', { name: 'Game', files: FILES })]
  // Before the one-use ticket is claimed, a wrong ticket cannot reach a handler.
  for (const request of requests) expect(await f.invoke(request, f.guest, f.frame, 'wrong')).toMatchObject({ ok: false, error: { code: 'capability_invalid' } })
  expect(existsSync(join(f.dir, 'sandboxes'))).toBe(false); expect(f.publishCalls).toHaveLength(0)
  // The valid ticket claims the document once.
  expect(await f.invoke({ action: 'info' })).toMatchObject({ ok: true })
  const sibling = f.makeGuest(3); f.bridge.attachGuest(f.guest.hostWebContents as any, sibling.guest as any)
  const plain = f.makeGuest(4)
  for (const request of requests) {
    expect(await f.invoke(request, f.guest, { ...f.frame })).toMatchObject({ ok: false, error: { code: 'capability_invalid' } })
    expect(await f.bridge.invoke({ sender: f.guest as any, senderFrame: undefined as any }, request, f.ticket)).toMatchObject({ ok: false, error: { code: 'capability_invalid' } })
    expect(await f.invoke(request, sibling.guest, sibling.frame, 'wrong')).toMatchObject({ ok: false, error: { code: 'capability_invalid' } })
    expect(await f.invoke(request, plain.guest, plain.frame, f.ticket)).toMatchObject({ ok: false, error: { code: 'capability_invalid' } })
  }
  // A sibling that was never attached cannot claim even with a ticket it overheard.
  f.bridge.prepareGuest(1, 'http://127.0.0.1:43123/', { additionalArguments: [] })
  const frameUrl = f.frame.url
  f.frame.url = 'https://evil.example/'
  expect(await f.invoke(write)).toMatchObject({ ok: false, error: { code: 'capability_invalid' } })
  f.frame.url = 'http://127.0.0.1:43124/'
  expect(await f.invoke(write)).toMatchObject({ ok: false, error: { code: 'capability_invalid' } })
  f.frame.detached = true
  expect(await f.invoke(write)).toMatchObject({ ok: false, error: { code: 'capability_invalid' } })
  f.frame.detached = false; f.frame.url = frameUrl
  expect(existsSync(join(f.dir, 'sandboxes'))).toBe(false); expect(f.publishCalls).toHaveLength(0)
  // The genuine document still works afterwards.
  expect(await f.invoke(write)).toMatchObject({ ok: true })
})

test('scope loss, capability TTL/revocation, a replaced generation and reload reject storage and publish before any handler', async () => {
  for (const action of ['ttl', 'revoke', 'replace', 'scope', 'close'] as const) {
    const f = await setup(); await f.invoke({ action: 'info' })
    if (action === 'ttl') f.expire()
    if (action === 'revoke') f.coordinator.capabilities.revoke(f.runtime.capabilityGeneration!)
    if (action === 'replace') f.coordinator.registerActiveRuntime({ ...f.runtime, runtimeGeneration: 2 })
    if (action === 'scope') f.setScope(false)
    if (action === 'close') f.guest.emit('destroyed')
    expect(await f.invoke(storage('write', { path: 'a.txt', content: 'x' }))).toMatchObject({ ok: false, error: { code: 'capability_invalid' } })
    expect(await f.invoke(publish('bind'))).toMatchObject({ ok: false, error: { code: 'capability_invalid' } })
    expect(existsSync(join(f.dir, 'sandboxes'))).toBe(false); expect(f.publishCalls).toHaveLength(0)
  }
  const f = await setup(); await f.invoke({ action: 'info' })
  f.guest.emit('did-start-navigation', {}, f.frame.url, false, true)
  expect(await f.invoke(storage('info'))).toMatchObject({ ok: false, error: { code: 'capability_invalid' } })
  expect(await f.invoke(publish('forget'))).toMatchObject({ ok: false, error: { code: 'capability_invalid' } })
  f.guest.emit('dom-ready')
  expect(await f.invoke(storage('info'))).toMatchObject({ ok: true })
})

test('storage and publish take no call ID and never consume the AI call registry or its one-in-flight slot', async () => {
  const f = await setup(); await f.invoke({ action: 'info' })
  // Well past the 256 call-ID cap of the AI registry.
  for (let index = 0; index < 300; index++) expect(await f.invoke(storage('write', { path: `many/${index}.txt`, content: 'x' }))).toMatchObject({ ok: true })
  for (let index = 0; index < 10; index++) expect(await f.invoke(publish('status'))).toMatchObject({ ok: true })
  expect(await f.invoke(start())).toMatchObject({ ok: true })
  // A call ID is not part of these actions: it is refused, and does not mark the ID used or cancelled.
  const id = crypto.randomUUID()
  expect(await f.invoke({ action: 'storage.info', callId: id })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  expect(await f.invoke({ action: 'storage.read', callId: id, input: 'many/0.txt' })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  expect(await f.invoke({ action: 'publish.forget', callId: id })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  expect(await f.invoke({ action: 'publish.bind', input: id })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  expect(await f.invoke({ action: 'storage.read' })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  expect(await f.invoke({ action: 'storage.read', input: 'many/0.txt', extra: 1 })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  expect(await f.invoke(start(id))).toMatchObject({ ok: true })
  // While an AI query is in flight, storage is still served and does not disturb the query.
  const g = await setup(); await g.invoke({ action: 'info' })
  expect(await g.invoke(storage('write', { path: 'note.txt', content: 'x' }))).toMatchObject({ ok: true })
  g.hold()
  const request = start(), query = g.invoke(request)
  await wait(() => g.providers() === 1)
  expect(await g.invoke(storage('read', 'note.txt'))).toMatchObject({ ok: true, data: { text: 'x' } })
  expect(await g.invoke({ action: 'cancel', callId: request.callId })).toMatchObject({ ok: true })
  expect(await query).toMatchObject({ ok: false, error: { code: 'request_cancelled' } })
})

test('Main validates storage and publish inputs and answers with the specific capability codes', async () => {
  const f = await setup(); await f.invoke({ action: 'info' })
  const cases: Array<[unknown, PoloErrorCode]> = [
    [storage('read', '../secret'), 'storage_path_invalid'], [storage('read', '/etc/hosts'), 'storage_path_invalid'], [storage('read', 'a\\b'), 'storage_path_invalid'],
    [storage('read', '.env'), 'storage_path_invalid'], [storage('read', 'a//b'), 'storage_path_invalid'], [storage('read', ''), 'storage_path_invalid'], [storage('read', 42), 'storage_path_invalid'],
    [storage('list', '..'), 'storage_path_invalid'], [storage('list', null), 'storage_path_invalid'], [storage('remove', 'a/./b'), 'storage_path_invalid'], [storage('reveal', 'a/../../b'), 'storage_path_invalid'],
    [storage('write', { path: '.hidden', content: 'x' }), 'storage_path_invalid'], [storage('write', { path: 'a\0b', content: 'x' }), 'storage_path_invalid'],
    [storage('write', { path: 'ok.txt', content: 'lone \ud800' }), 'invalid_request'], [storage('write', { path: 'ok.txt', content: 42 }), 'invalid_request'],
    [storage('write', { path: 'ok.txt', content: 'x', encoding: 'base64' }), 'invalid_request'], [storage('write', 'ok.txt'), 'invalid_request'],
    [publish('bindWithToken', 'airdrop_short'), 'publish_invalid_input'], [publish('bindWithToken', 42), 'publish_invalid_input'], [publish('bindWithToken', `${TOKEN}\n`), 'publish_invalid_input'],
    [publish('deploy', { name: '', files: FILES }), 'publish_invalid_input'], [publish('deploy', { name: 'x', files: [] }), 'publish_invalid_input'],
    [publish('deploy', { name: 'x', files: [{ path: 'index.html', content: 'bad \udc00' }] }), 'publish_invalid_input'], [publish('deploy', { name: 'x', files: FILES, token: 'steal' }), 'publish_invalid_input'],
    [publish('setVisibility', { projectId: 'p1', isPublic: 'yes' }), 'publish_invalid_input'], [publish('setVisibility', 'p1'), 'publish_invalid_input'],
    [{ action: 'storage.truncate', input: 'a' }, 'invalid_request'], [{ action: 'publish.delete' }, 'invalid_request'], [{ action: 'constructor' }, 'invalid_request'],
    [{ action: '__proto__', input: 'x' }, 'invalid_request'], [{ action: 'storage.write' }, 'invalid_request'], [{ action: 'publish.bind', input: 'x' }, 'invalid_request'],
    [{ action: 'toString' }, 'invalid_request'], [{ action: 'hasOwnProperty', input: 'x' }, 'invalid_request'],
  ]
  for (const [request, code] of cases) expect(await f.invoke(request)).toEqual({ ok: false, error: { code } })
  expect(existsSync(join(f.dir, 'sandboxes', f.runtime.identity.accountId, f.runtime.identity.productSpaceId, f.runtime.identity.artifactInstanceId, 'ok.txt'))).toBe(false)
  expect(f.publishCalls).toHaveLength(0)
})

test('storage round-trips through the bridge under the launch identity, is isolated per App identity, and reveal shows a verified path', async () => {
  const f = await setup(); await f.invoke({ action: 'info' })
  const text = '进度 {"level":3} 😀'
  expect(await f.invoke(storage('write', { path: 'saves/slot.json', content: text }))).toEqual({ ok: true, data: { path: 'saves/slot.json', bytes: Buffer.byteLength(text), modifiedAt: expect.any(Number) } })
  expect(await f.invoke(storage('read', 'saves/slot.json'))).toEqual({ ok: true, data: { text, bytes: Buffer.byteLength(text), modifiedAt: expect.any(Number) } })
  expect(await f.invoke(storage('list', ''))).toEqual({ ok: true, data: { entries: [{ path: 'saves', kind: 'dir', bytes: 0, modifiedAt: expect.any(Number) }] } })
  expect(await f.invoke(storage('info'))).toEqual({ ok: true, data: { usedBytes: Buffer.byteLength(text), fileCount: 1, limits: { maxWriteBytes: 32 * 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024 * 1024 } } })
  const { accountId, productSpaceId, artifactInstanceId } = f.runtime.identity
  const sandbox = join(f.dir, 'sandboxes', accountId, productSpaceId, artifactInstanceId)
  expect(readFileSync(join(sandbox, 'saves', 'slot.json'), 'utf8')).toBe(text)
  expect(await f.invoke(storage('reveal', 'saves/slot.json'))).toEqual({ ok: true, data: { path: 'saves/slot.json' } })
  expect(f.shown).toEqual([realpathSync(join(sandbox, 'saves', 'slot.json'))])
  expect(await f.invoke(storage('remove', 'saves'))).toEqual({ ok: true, data: { path: 'saves' } })
  expect(await f.invoke(storage('read', 'saves/slot.json'))).toEqual({ ok: false, error: { code: 'storage_not_found' } })
  expect(await f.invoke(storage('reveal', 'saves/slot.json'))).toEqual({ ok: false, error: { code: 'storage_not_found' } })
  expect(f.shown).toHaveLength(1)
  expect(f.storageRoots.every(app => app === artifactInstanceId)).toBe(true)
  // A different App instance in the same space gets its own sandbox and cannot see the first one.
  const identity = { ...f.runtime.identity, artifactInstanceId: crypto.randomUUID(), versionId: crypto.randomUUID() }
  const input = { identity, executionId: 'execution-2', runtimeGeneration: 1, scopeGeneration: 1, workspaceId: 'workspace', runtimeKind: 'static' as const }
  const second = f.coordinator.registerActiveRuntime({ ...input, capabilityGeneration: f.coordinator.issueBrowserCapability(input) })
  f.bridge.registerLaunch(1, second, 'http://127.0.0.1:43124/')
  const prefs: any = {}
  f.bridge.prepareGuest(1, 'http://127.0.0.1:43124/', prefs)
  const other = f.makeGuest(3); other.frame.url = 'http://127.0.0.1:43124/'
  f.bridge.attachGuest(f.guest.hostWebContents as any, other.guest as any)
  const invokeOther = (request: unknown) => f.invoke(request, other.guest, other.frame, prefs.additionalArguments[0]!.split('=')[1])
  expect(await invokeOther(storage('list', ''))).toEqual({ ok: true, data: { entries: [] } })
  expect(await invokeOther(storage('write', { path: 'own.txt', content: 'x' }))).toMatchObject({ ok: true })
  expect(existsSync(join(f.dir, 'sandboxes', accountId, productSpaceId, identity.artifactInstanceId, 'own.txt'))).toBe(true)
  expect(await invokeOther(storage('read', 'saves/slot.json'))).toEqual({ ok: false, error: { code: 'storage_not_found' } })
  expect(await f.invoke(storage('list', ''))).toEqual({ ok: true, data: { entries: [] } })
  expect(readdirSync(join(f.dir, 'sandboxes', accountId, productSpaceId)).sort()).toEqual([artifactInstanceId, identity.artifactInstanceId].sort())
})

test('publish reaches the adapter with the launch account only; typed failures keep their code and nothing else leaks', async () => {
  const f = await setup(); await f.invoke({ action: 'info' })
  const accountId = f.runtime.identity.accountId
  expect(await f.invoke(publish('status'))).toEqual({ ok: true, data: { bound: false, provider: 'airdrop' } })
  expect(await f.invoke(publish('bind'))).toMatchObject({ ok: true, data: { bound: true, account: { id: 'airdrop-user' } } })
  expect(await f.invoke(publish('bindWithToken', TOKEN))).toMatchObject({ ok: true })
  expect(await f.invoke(publish('deploy', { name: 'Game', files: FILES, projectId: 'p1' }))).toMatchObject({ ok: true, data: { projectId: 'p1', version: 1 } })
  expect(await f.invoke(publish('setVisibility', { projectId: 'p1', isPublic: true }))).toEqual({ ok: true, data: { provider: 'airdrop', projectId: 'p1', isPublic: false } })
  expect(await f.invoke(publish('forget'))).toEqual({ ok: true, data: { bound: false } })
  expect(f.publishCalls).toEqual([
    { method: 'status', args: [accountId] }, { method: 'bind', args: [accountId] }, { method: 'bindWithToken', args: [accountId, TOKEN] },
    { method: 'deploy', args: [accountId, { name: 'Game', files: FILES, projectId: 'p1' }] }, { method: 'setVisibility', args: [accountId, 'p1', true] }, { method: 'forget', args: [accountId] },
  ])
  // The deploy input that reaches the adapter is exactly the validated shape, nothing of the caller beyond it.
  expect(f.publishCalls[3]!.args[1]).toEqual({ name: 'Game', files: FILES, projectId: 'p1' })
  let outcome: unknown = new AppSdkPublishError('publish_unbound', 'no token for this account')
  const failing = await setup({ publish: { ...f.publishPort, deploy: async () => { throw outcome }, status: async () => { throw new AppSdkPublishError('publish_unavailable', 'store') } } })
  await failing.invoke({ action: 'info' })
  expect(await failing.invoke(publish('status'))).toEqual({ ok: false, error: { code: 'publish_unavailable' } })
  expect(await failing.invoke(publish('deploy', { name: 'Game', files: FILES }))).toEqual({ ok: false, error: { code: 'publish_unbound' } })
  outcome = new AppSdkPublishError('publish_failed', 'POST /api/projects/upload/start: HTTP 503 UNAVAILABLE')
  expect(await failing.invoke(publish('deploy', { name: 'Game', files: FILES }))).toEqual({ ok: false, error: { code: 'publish_failed' } })
  outcome = new AppSdkPublishError('host_auth_failed', 'session')
  expect(await failing.invoke(publish('deploy', { name: 'Game', files: FILES }))).toEqual({ ok: false, error: { code: 'host_auth_failed' } })
  // An unexpected failure carries no detail at all.
  outcome = new Error('fetch failed for /Users/someone/Library/Application Support with token airdrop_secret')
  expect(await failing.invoke(publish('deploy', { name: 'Game', files: FILES }))).toEqual({ ok: false, error: { code: 'host_failed' } })
})

test('a capability reply is withheld when the document loses authorization while the call is in flight', async () => {
  let release!: () => void, entered!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const inFlight = new Promise<void>(resolve => { entered = resolve })
  const slow: AppSdkPublishPort = { ...fakePort(), deploy: async () => { entered(); await gate; return { provider: 'airdrop', projectId: 'p1', slug: 'abc123', url: 'https://airdrop.z-h-ai.com/p/abc123', version: 1, isPublic: true } } }
  const f = await setup({ publish: slow }); await f.invoke({ action: 'info' })
  const pending = f.invoke(publish('deploy', { name: 'Game', files: FILES }))
  await inFlight
  f.setScope(false)
  release()
  expect(await pending).toEqual({ ok: false, error: { code: 'capability_invalid' } })
})

/** A second, independent fake so one test's port is not shared with another's. */
function fakePort(): AppSdkPublishPort {
  const account = { id: 'airdrop-user', name: 'Maker' }
  return {
    status: async () => ({ bound: false, provider: 'airdrop' }), bind: async () => ({ bound: true, provider: 'airdrop', account }),
    bindWithToken: async () => ({ bound: true, provider: 'airdrop', account }), deploy: async () => ({ provider: 'airdrop', projectId: 'p1', slug: 'abc123', url: 'https://airdrop.z-h-ai.com/p/abc123', version: 1, isPublic: true }),
    setVisibility: async () => ({ provider: 'airdrop', projectId: 'p1', isPublic: false }), forget: async () => ({ bound: false }),
  }
}

// ---- POO-250: image generation, vision input, storage_binary, publish storagePath ----
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

test('POO-250: image.generate writes PNG straight to sandbox, returns path/metadata only, and settles billing', async () => {
  const f = await setup()
  await f.invoke({ action: 'info' })
  const reply = await f.invoke({
    action: 'image.generate',
    callId: crypto.randomUUID(),
    input: { prompt: 'isometric bookshop', size: '1024x1024', outputDir: 'assets/' },
  }) as any
  expect(reply.ok).toBe(true)
  expect(reply.data).toMatchObject({
    mimeType: 'image/png',
    bytes: Buffer.from(PNG_B64, 'base64').byteLength,
    width: 1,
    height: 1,
    settlement: 'confirmed',
  })
  expect(reply.data.path.startsWith('assets/img-')).toBe(true)
  // Binary bytes are NOT returned over IPC.
  expect('b64Json' in reply.data).toBe(false)
  expect('base64' in reply.data).toBe(false)
  expect(f.calls.map(c => c.kind)).toEqual(['start', 'admit', 'receipt', 'finish'])
  // File actually exists in sandbox and can be read via storage.readBytes.
  const read = await f.invoke(storage('readBytes', reply.data.path)) as any
  expect(read).toMatchObject({ ok: true, data: { base64: PNG_B64, mimeType: 'image/png', bytes: reply.data.bytes } })
})

test('POO-250: image.generate and start share single-flight doc.calls and support cancel', async () => {
  const f = await setup()
  await f.invoke({ action: 'info' })
  f.holdImage()
  const imgCallId = crypto.randomUUID()
  const inflight = f.invoke({ action: 'image.generate', callId: imgCallId, input: { prompt: 'slow art' } })
  await wait(() => f.imageProviders() === 1)
  // While image.generate is in flight, both start and a second image.generate are rejected with request_in_progress.
  expect(await f.invoke(start())).toEqual({ ok: false, error: { code: 'request_in_progress' } })
  expect(await f.invoke({ action: 'image.generate', callId: crypto.randomUUID(), input: { prompt: 'second' } })).toEqual({ ok: false, error: { code: 'request_in_progress' } })
  // Cancelling via callId aborts the in-flight image call cleanly.
  expect(await f.invoke({ action: 'cancel', callId: imgCallId })).toEqual({ ok: true, data: { accepted: true } })
  expect(await inflight).toEqual({ ok: false, error: { code: 'request_cancelled' } })
})

test('POO-250: image.batch isolates per-item failures and returns partial results', async () => {
  const f = await setup()
  await f.invoke({ action: 'info' })
  f.failImagePrompt('bad-item')
  const reply = await f.invoke({
    action: 'image.batch',
    callId: crypto.randomUUID(),
    input: { items: [{ prompt: 'good-1' }, { prompt: 'bad-item' }, { prompt: 'good-2' }] },
  }) as any
  expect(reply.ok).toBe(true)
  expect(reply.data.results).toHaveLength(3)
  expect(reply.data.results[0]).toMatchObject({ index: 0, ok: true })
  expect(reply.data.results[1]).toEqual({ index: 1, ok: false, code: 'image_failed' })
  expect(reply.data.results[2]).toMatchObject({ index: 2, ok: true })
  expect(reply.data.settlement).toBe('confirmed')
})

test('POO-250: storage.writeBytes/readBytes, publish storagePath, and vision images passthrough', async () => {
  const receivedStorageBytes: Uint8Array[] = []
  const port: AppSdkPublishPort = {
    ...fakePort(),
    deploy: async (_accountId, input, options) => {
      for (const file of input.files) {
        if ('storagePath' in file && options?.readStorageFile) {
          receivedStorageBytes.push(await options.readStorageFile(file.storagePath))
        }
      }
      return { provider: 'airdrop', projectId: 'p1', slug: 's1', url: 'https://airdrop.z-h-ai.com/p/s1', version: 1, isPublic: true }
    },
  }
  const f = await setup({ publish: port })
  await f.invoke({ action: 'info' })
  expect(await f.invoke(storage('writeBytes', { path: 'assets/logo.png', base64: PNG_B64, mimeType: 'image/png' }))).toMatchObject({ ok: true, data: { path: 'assets/logo.png' } })
  expect(await f.invoke(publish('deploy', { name: 'Site', files: [{ path: 'logo.png', storagePath: 'assets/logo.png' }] }))).toMatchObject({ ok: true })
  expect(receivedStorageBytes).toHaveLength(1)
  expect(Buffer.from(receivedStorageBytes[0]!).toString('base64')).toBe(PNG_B64)

  // Vision input passes through start -> /ai/query -> executor.
  const dataUrl = `data:image/png;base64,${PNG_B64}`
  expect(await f.invoke({ action: 'start', callId: crypto.randomUUID(), input: { prompt: 'describe', images: [dataUrl] } })).toMatchObject({ ok: true })
  expect(f.executedInputs.at(-1)).toMatchObject({ prompt: 'describe', images: [dataUrl] })
})

test('POO-250: bridge storage.writeBytes rejects non-image magic bytes and mismatched declared MIME', async () => {
  const f = await setup()
  await f.invoke({ action: 'info' })
  const plainTextB64 = Buffer.from('not-an-image-executable-payload', 'utf8').toString('base64')
  const jpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64')
  // Non-image payload rejected even when claiming image/png or omitting mimeType.
  expect(await f.invoke(storage('writeBytes', { path: 'assets/evil.png', base64: plainTextB64, mimeType: 'image/png' }))).toEqual({ ok: false, error: { code: 'invalid_request' } })
  expect(await f.invoke(storage('writeBytes', { path: 'assets/evil2.png', base64: plainTextB64 }))).toEqual({ ok: false, error: { code: 'invalid_request' } })
  // PNG bytes with forged image/jpeg MIME rejected.
  expect(await f.invoke(storage('writeBytes', { path: 'assets/forged.jpg', base64: PNG_B64, mimeType: 'image/jpeg' }))).toEqual({ ok: false, error: { code: 'invalid_request' } })
  // JPEG bytes with image/jpg (normalized to image/jpeg) accepted.
  expect(await f.invoke(storage('writeBytes', { path: 'assets/photo.jpg', base64: jpegB64, mimeType: 'image/jpg' }))).toMatchObject({ ok: true, data: { path: 'assets/photo.jpg' } })
})

test('POO-250: document navigation and destruction abort in-flight image generation', async () => {
  // 1. Main-frame navigation aborts in-flight image.generate.
  const f1 = await setup()
  await f1.invoke({ action: 'info' })
  f1.holdImage()
  const navCall = f1.invoke({ action: 'image.generate', callId: crypto.randomUUID(), input: { prompt: 'nav-abort' } })
  await wait(() => f1.imageProviders() === 1)
  f1.guest.emit('did-start-navigation', {}, f1.frame.url, false, true)
  expect(await navCall).toEqual({ ok: false, error: { code: 'request_cancelled' } })

  // 2. Guest destruction aborts in-flight image.generate.
  const f2 = await setup()
  await f2.invoke({ action: 'info' })
  f2.holdImage()
  const destroyCall = f2.invoke({ action: 'image.generate', callId: crypto.randomUUID(), input: { prompt: 'destroy-abort' } })
  await wait(() => f2.imageProviders() === 1)
  f2.guest.emit('destroyed')
  expect(await destroyCall).toEqual({ ok: false, error: { code: 'request_cancelled' } })
})

test('POO-242: skills.list, session.* actions, and document navigation/destruction dispose sessions', async () => {
  const bundleDir = mkdtempSync(join(tmpdir(), 'polo-bridge-skills-'))
  closers.push(async () => { rmSync(bundleDir, { recursive: true, force: true }) })
  for (const [slug, desc] of [
    ['image-to-editable-ui', 'Convert reference images to editable UI'],
    ['imagegen-frontend-web', 'Generate frontend visual assets'],
    ['polo-airdrop-deploy', 'Deploy static apps to Polo AirDrop'],
    ['product-maker', 'End-to-end product maker'],
  ] as const) {
    const dir = join(bundleDir, 'skills', slug)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${slug}\ndescription: ${desc}\n---\n# ${slug}\nInstructions.\n`, 'utf8')
  }

  let disposedCount = 0
  const sessionManager = new AppSdkSessionManager({
    backendFactory: async () => ({
      async runTurn(input, callbacks) {
        callbacks.onEvent({ type: 'step', settlement: 'confirmed' })
        callbacks.onEvent({ type: 'text', text: `echo:${input.text}`, delta: true })
        return { text: `echo:${input.text}`, settlement: 'confirmed' }
      },
      async abort() {},
      async dispose() { disposedCount++ },
    }),
  })
  const f = await setup({
    bundleRoot: bundleDir,
    sessionManager,
  })
  await f.invoke({ action: 'info' })

  // 1. skills.list returns the 4 bundled skills
  const skillsRes = await f.invoke({ action: 'skills.list' }) as any
  expect(skillsRes.ok).toBe(true)
  expect(skillsRes.data.skills.map((s: any) => s.slug)).toEqual([
    'image-to-editable-ui',
    'imagegen-frontend-web',
    'polo-airdrop-deploy',
    'product-maker',
  ])

  // 2. session.create + session.prompt + session.getMessages
  const created = await f.invoke({ action: 'session.create', input: { projectDir: 'projects/bridge-demo' } }) as any
  expect(created.ok).toBe(true)
  expect(created.data.bundledSkills).toHaveLength(4)
  const sessionId = created.data.sessionId
  const turnId = crypto.randomUUID()
  const prompted = await f.invoke({ action: 'session.prompt', sessionId, turnId, input: { text: 'hello' } }) as any
  expect(prompted).toEqual({
    ok: true,
    data: { status: 'completed', text: 'echo:hello', steps: 1, toolCalls: 0, settlement: 'confirmed' },
  })
  expect(f.events.some((e: any) => e?.sessionId === sessionId && e?.event?.type === 'done')).toBe(true)

  const msgs = await f.invoke({ action: 'session.getMessages', sessionId }) as any
  expect(msgs.ok).toBe(true)
  expect(msgs.data.messages.map((m: any) => m.role)).toEqual(['user', 'assistant'])

  // 3. Main-frame navigation disposes the document's live session automatically.
  f.guest.emit('did-start-navigation', {}, f.frame.url, false, true)
  await wait(() => disposedCount === 1)
  f.guest.emit('dom-ready')
  // Old sessionId is gone in the new document generation.
  expect(await f.invoke({ action: 'session.getMessages', sessionId })).toEqual({ ok: false, error: { code: 'session_not_found' } })

  // 4. Guest destruction disposes newly created session too.
  const created2 = await f.invoke({ action: 'session.create', input: {} }) as any
  expect(created2.ok).toBe(true)
  f.guest.emit('destroyed')
  await wait(() => disposedCount === 2)
})

test('POO-242: navigation/destruction mid-session.create automatically disposes backend without leaking', async () => {
  let enteredFactory!: () => void
  const enteredPromise = new Promise<void>(r => { enteredFactory = r })
  let releaseFactory!: () => void
  const releasePromise = new Promise<void>(r => { releaseFactory = r })
  let createdBackends = 0
  let disposedBackends = 0

  const sessionManager = new AppSdkSessionManager({
    backendFactory: async () => {
      enteredFactory()
      await releasePromise
      createdBackends++
      return {
        async runTurn() { return { text: 'ok', settlement: 'confirmed' } },
        async abort() {},
        async dispose() { disposedBackends++ },
      }
    },
  })

  const f = await setup({ sessionManager })
  await f.invoke({ action: 'info' })

  const createPending = f.invoke({ action: 'session.create', input: {} })
  await enteredPromise

  // Navigate away while backendFactory is still starting the worker.
  f.guest.emit('did-start-navigation', {}, f.frame.url, false, true)
  releaseFactory()

  const reply = await createPending
  expect(reply).toEqual({ ok: false, error: { code: 'capability_invalid' } })
  expect(createdBackends).toBe(1)
  expect(disposedBackends).toBe(1)
})

test('POO-252: session host image tool keeps the stable error code and surfaces the upstream message to the agent', async () => {
  let toolResultContent: string | undefined
  const sessionManager = new AppSdkSessionManager({
    backendFactory: async () => ({
      async runTurn(_input, callbacks) {
        const res = await callbacks.onToolExecuteRequest({
          requestId: 'img-upstream-1',
          toolName: 'polo_image_generate',
          args: { prompt: 'size-fail', size: '512x512' },
        })
        toolResultContent = res.content
        return { text: 'tool round done', settlement: 'confirmed' }
      },
      async abort() {},
      async dispose() {},
    }),
  })

  const f = await setup({ sessionManager })
  await f.invoke({ action: 'info' })
  f.failImagePrompt('size-fail')

  const created = await f.invoke({ action: 'session.create', input: { projectDir: 'projects/img-upstream' } }) as any
  expect(created.ok).toBe(true)
  const sessionId = created.data.sessionId

  const prompted = await f.invoke({ action: 'session.prompt', sessionId, turnId: crypto.randomUUID(), input: { text: 'draw it' } }) as any
  expect(prompted.ok).toBe(true)

  // The metered dispatcher throws `image_failed: <upstreamMessage>`; the tool
  // result JSON keeps the stable code and hands the upstream detail to the agent.
  const parsed = JSON.parse(toolResultContent!) as { error: string; message: string }
  expect(parsed.error).toBe('image_failed')
  expect(parsed.message).toBe("image_failed: The parameter 'size' specified in the request are not valid: image area must be at least 921600 pixels")
})

test('BRC-04-BRIDGE-QUERY: a failed query keeps its product error code and annexes unknown when cleanup cannot finish', async () => {
  const f = await setup(); f.failQuery(); f.failFinish()
  const reply = await f.invoke(start()) as any
  // POO-247: metering uncertainty never replaces the product code.
  expect(reply).toMatchObject({ ok: false, error: { code: 'host_failed', settlement: 'unknown' } })
  expect(reply.error.code).not.toBe('metering_unconfirmed')
  // The failed outcome still released nothing private.
  expect(JSON.stringify(reply)).not.toContain('ORIGINAL_PRIVATE_RESULT')
})

test('BRC-05-BRIDGE: a pending receipt annexes `pending` onto the failed product code and stays released-safe', async () => {
  const f = await setup(); f.failQuery(); f.pending()
  const reply = await f.invoke(start()) as any
  expect(reply).toMatchObject({ ok: false, error: { code: 'host_failed', settlement: 'pending' } })
  expect(reply.error.code).not.toBe('metering_unconfirmed')
})

test('BRC-02-CLEANUP: a 200-pending receipt is never re-posted by the cleanup lane and is durably parked on the GET poll', async () => {
  const f = await setup(); f.pending()
  const reply = await f.invoke(start()) as any
  expect(reply).toMatchObject({ ok: true, data: { settlement: 'pending' } })
  // Exactly ONE usage POST total: sendReceipt's. The cleanup lane must skip
  // the delivered pending receipt (pre-POO-247 it re-posted it once).
  expect(f.calls.filter(c => c.kind === 'receipt')).toHaveLength(1)
  const entries = new AppBillingOutbox(f.dir).entries(f.runtime.identity.accountId, 'https://sdk.example')
  expect(entries).toHaveLength(1)
  expect(entries[0]!.recovery).toMatchObject({ pendingPoll: true })
  expect(entries[0]!.recovery!.nextPollAt).toBeGreaterThan(0)
})

test('BRC-04-BRIDGE-IMAGE: a failed image keeps its code and annexes unknown when cleanup cannot finish', async () => {
  const f = await setup(); f.failImagePrompt('boom'); f.failFinish()
  const reply = await f.invoke({ action: 'image.generate', callId: crypto.randomUUID(), input: { prompt: 'boom' } }) as any
  expect(reply).toMatchObject({ ok: false, error: { code: 'image_failed', settlement: 'unknown' } })
  expect(reply.error.code).not.toBe('metering_unconfirmed')
})

test('BRC-04-BRIDGE-IMAGE: a failed image keeps the coordinator settlement annex when cleanup finishes normally', async () => {
  // The receipt POST answers 200 `pending` (the failure answer rides a
  // `pending` annex) while the cleanup finish settles `confirmed` — the
  // coordinator annex must still reach the wire failure side.
  const f = await setup(); f.failImagePrompt('boom'); f.pending(); f.finishConfirmed()
  const reply = await f.invoke({ action: 'image.generate', callId: crypto.randomUUID(), input: { prompt: 'boom' } }) as any
  expect(reply).toMatchObject({ ok: false, error: { code: 'image_failed', settlement: 'pending' } })
  expect(reply.error.code).not.toBe('metering_unconfirmed')
})
