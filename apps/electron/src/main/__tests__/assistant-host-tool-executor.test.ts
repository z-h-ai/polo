import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { BillingOutbox, type AssistantBillingJournalScope } from '@polo-ai/shared/admin/billing-outbox'
import { ASSISTANT_IMAGE_DEFAULT_MODEL } from '@polo-ai/session-tools-core'
import { assistantHostToolsAvailable } from '@polo-ai/shared/agent/assistant-host-tools'
import { setupI18n } from '@polo-ai/shared/i18n'
import { openSessionWorkdir, type SessionWorkdir } from '@polo-ai/shared/agent/session-workdir'
import { clearInvocationCredentials, setInvocationCredential } from '@polo-ai/shared/credentials'
import type { ManagedBillingHooks } from '@polo-ai/shared/credentials/managed-billing-observation'
import { clearInvocationLlmConnections, setInvocationLlmConnections, type LlmConnection } from '@polo-ai/shared/config'
import { AssistantBillingCoordinator, type AssistantBillingTransport } from '../../../../../packages/server-core/src/runtime/assistant-billing'
import { getAssistantHostToolExecutor, setAssistantHostToolExecutor } from '@polo-ai/server-core/runtime/host-tools'
import { AppSdkImageError, DEFAULT_IMAGE_MODEL } from '../app-sdk-image'
import { AppSdkPublishError } from '../app-sdk-publish'
import { AppSdkStorageError } from '../app-sdk-storage'
// No Electron mock needed: the executor only reaches app-sdk-service (and the
// Electron surface behind it) lazily, on the first AirDrop call without the
// `publish` seam — which every test here provides or does not exercise.
import { createAssistantHostToolExecutor } from '../host-tools/assistant-host-tool-executor'
import { installAssistantHostToolExecutor } from '../host-tools/install'
// POO-379 review round 2 (P2-3): the digest re-verification tests drive the
// REAL server-core orchestration against the REAL desktop executor — only
// the network/token layer (AppSdkPublish) is faked.
import { createAssistantHostToolCallbacks, type AssistantHostToolCallbackDeps } from '../../../../../packages/server-core/src/sessions/assistant-host-tools'

const ONE_PIXEL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

const dirs: string[] = []
const servers: Array<{ stop: (force: boolean) => void }> = []

afterEach(() => {
  clearInvocationLlmConnections()
  clearInvocationCredentials()
  for (const server of servers.splice(0)) server.stop(true)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function newWorkdir(): Promise<SessionWorkdir> {
  const dir = mkdtempSync(join(tmpdir(), 'polo-executor-')); dirs.push(dir)
  return await openSessionWorkdir(dir)
}

/** Billing hooks that fail the test when used: the fake dispatcher never bills. */
const unusedBilling = {
  beforeSend: async () => { throw new Error('billing must not be reached by the fake dispatcher') },
} as unknown as ManagedBillingHooks

interface FakeDispatchCall { input: Record<string, unknown>; signal: AbortSignal }

/**
 * An executor whose dispatch is a fake: it answers with `count` one-pixel PNGs
 * per call and records what it was asked for, so the storage/workdir path runs
 * for real while the network and billing path stays out of the test.
 */
async function fakeDispatchExecutor(seed: { settlement?: 'confirmed' | 'pending' | 'unknown' | 'no_charge'; count?: number; dispatch?: (call: FakeDispatchCall) => void } = {}) {
  const calls: FakeDispatchCall[] = []
  let sequence = 0
  const executor = createAssistantHostToolExecutor({
    createDispatcher: () => async (input, signal) => {
      const call = { input: input as unknown as Record<string, unknown>, signal }
      calls.push(call)
      seed.dispatch?.(call)
      return {
        requestId: `req-${++sequence}`,
        images: Array.from({ length: seed.count ?? (typeof input.n === 'number' ? input.n : 1) }, () => ({ b64Json: ONE_PIXEL_PNG.toString('base64') })),
        settlement: seed.settlement ?? 'confirmed',
      }
    },
  })
  return { executor, calls }
}

describe('POO-286 U5: assistant host tool executor — image', () => {
  test('a successful item has the U1 shape: workdir-relative paths, absolutePath, real files, settlement passthrough', async () => {
    const workdir = await newWorkdir()
    const { executor, calls } = await fakeDispatchExecutor({ settlement: 'confirmed' })
    const results = await executor.image({
      connectionSlug: 'polo-space-x',
      billing: unusedBilling,
      signal: new AbortController().signal,
      workdir,
      items: [{ prompt: 'a cat', model: DEFAULT_IMAGE_MODEL, size: '1024x1024', n: 2, outputDir: 'assets' }],
    })
    expect(results).toHaveLength(1)
    const item = results[0]!
    expect(item.ok).toBe(true)
    if (!item.ok) return
    expect(item.requestId).toBe('req-1')
    expect(item.settlement).toBe('confirmed')
    expect(item.files).toHaveLength(2)
    // The dispatcher saw the validated item; the one-pixel PNG gives real dimensions.
    expect(calls).toHaveLength(1)
    expect(calls[0]!.input).toMatchObject({ prompt: 'a cat', model: DEFAULT_IMAGE_MODEL, n: 2, outputDir: 'assets' })
    for (const [index, file] of item.files.entries()) {
      expect(file.path).toBe(`assets/img-req-1-${index + 1}.png`)
      expect(file.absolutePath).toBe(join(workdir.root, file.path))
      expect(file.mimeType).toBe('image/png')
      expect(file.bytes).toBe(ONE_PIXEL_PNG.byteLength)
      expect(file.width).toBe(1)
      expect(file.height).toBe(1)
      // The bytes are on disk inside the working directory, not base64 in the result.
      expect(existsSync(file.absolutePath)).toBe(true)
      expect(readFileSync(file.absolutePath)).toEqual(ONE_PIXEL_PNG)
      expect(JSON.stringify(item)).not.toContain(ONE_PIXEL_PNG.toString('base64'))
    }
  })

  test('settlement other than confirmed is passed through unchanged (pending / unknown come from the lease via the dispatcher)', async () => {
    const workdir = await newWorkdir()
    for (const settlement of ['pending', 'unknown', 'no_charge'] as const) {
      const { executor } = await fakeDispatchExecutor({ settlement })
      const results = await executor.image({
        connectionSlug: 'polo-space-x', billing: unusedBilling, signal: new AbortController().signal, workdir,
        items: [{ prompt: 'a cat', outputDir: 'assets' }],
      })
      expect(results[0]).toMatchObject({ ok: true, settlement })
    }
  })

  test('per-item fault isolation: a malformed item, a missing reference and an oversized reference fail alone', async () => {
    const workdir = await newWorkdir()
    // 4 MiB + 1 byte: over the reference-image data-URL budget the service enforces.
    writeFileSync(join(workdir.root, 'big.png'), Buffer.alloc(4 * 1024 * 1024 + 1))
    const { executor } = await fakeDispatchExecutor()
    const results = await executor.image({
      connectionSlug: 'polo-space-x',
      billing: unusedBilling,
      signal: new AbortController().signal,
      workdir,
      items: [
        { prompt: 'good one', outputDir: 'assets' },
        { prompt: '   ', outputDir: 'assets' },
        { prompt: 'needs its reference', referenceImagePaths: ['missing.png'], outputDir: 'assets' },
        { prompt: 'huge reference', referenceImagePaths: ['big.png'], outputDir: 'assets' },
      ],
    })
    expect(results).toHaveLength(4)
    expect(results[0]).toMatchObject({ ok: true, settlement: 'confirmed' })
    // An empty prompt is rejected before anything runs — with a readable reason.
    expect(results[1]).toEqual({
      ok: false,
      code: 'image_invalid_input',
      message: 'Image request rejected: image_invalid_input (prompt is empty, not valid text, or too long)',
    })
    // A missing reference is SessionWorkdirError('path_not_found') mapped to the storage code.
    expect(results[2]).toEqual({ ok: false, code: 'storage_not_found', message: 'Image request rejected: storage_not_found' })
    // An oversized reference is SessionWorkdirError('path_too_large') mapped to the storage code.
    expect(results[3]).toEqual({ ok: false, code: 'storage_too_large', message: 'Image request rejected: storage_too_large' })
  })

  test('size outside the supported range fails alone with a specific message and never dispatches (R3, real-device case)', async () => {
    const workdir = await newWorkdir()
    const { executor, calls } = await fakeDispatchExecutor()
    const results = await executor.image({
      connectionSlug: 'polo-space-x',
      billing: unusedBilling,
      signal: new AbortController().signal,
      workdir,
      items: [
        { prompt: 'small size', size: '123x456', outputDir: 'assets' },
        { prompt: 'good one', outputDir: 'assets' },
      ],
    })
    expect(results).toHaveLength(2)
    expect(results[0]).toEqual({
      ok: false,
      code: 'image_invalid_input',
      message: 'Image request rejected: image_invalid_input (size "123x456" is not supported)',
    })
    expect(results[1]).toMatchObject({ ok: true })
    // Only the valid item was dispatched.
    expect(calls).toHaveLength(1)
    expect(calls[0]!.input).toMatchObject({ prompt: 'good one' })
  })

  test('an outputDir that turned into a symlink escape after prevalidation maps to storage_path_invalid and writes nothing outside', async () => {
    const workdir = await newWorkdir()
    const outside = mkdtempSync(join(tmpdir(), 'polo-executor-escape-')); dirs.push(outside)
    // `linked` passes the SDK path grammar, so only the write-time containment
    // check can catch it — exactly the race the error mapping exists for.
    symlinkSync(outside, join(workdir.root, 'linked'))
    const { executor } = await fakeDispatchExecutor()
    const results = await executor.image({
      connectionSlug: 'polo-space-x',
      billing: unusedBilling,
      signal: new AbortController().signal,
      workdir,
      items: [{ prompt: 'a cat', outputDir: 'linked' }],
    })
    // The one-item path keeps the storage error's own diagnosis (which path escaped).
    expect(results).toEqual([{ ok: false, code: 'storage_path_invalid', message: 'Image request rejected: storage_path_invalid (path_outside_working_directory: linked/img-req-1.png)' }])
    expect(existsSync(join(outside, 'img-req-1.png'))).toBe(false)
  })

  test('a pre-aborted signal yields request_cancelled for every item without dispatching or billing', async () => {
    const workdir = await newWorkdir()
    const { executor, calls } = await fakeDispatchExecutor()
    const controller = new AbortController()
    controller.abort()
    const results = await executor.image({
      connectionSlug: 'polo-space-x',
      billing: unusedBilling,
      signal: controller.signal,
      workdir,
      items: [{ prompt: 'a cat', outputDir: 'assets' }, { prompt: 'another cat', outputDir: 'assets' }],
    })
    expect(results).toEqual([
      { ok: false, code: 'request_cancelled', message: 'Image request rejected: request_cancelled (aborted before dispatch)' },
      { ok: false, code: 'request_cancelled', message: 'Image request rejected: request_cancelled (aborted before dispatch)' },
    ])
    expect(calls).toHaveLength(0)
  })

  test('a single pending item keeps the dispatcher-diagnosed reason (R3, real device: chat model id → metering_unconfirmed)', async () => {
    const workdir = await newWorkdir()
    // What the real dispatcher throws: AppSdkImageError.message is `${code}: ${detail}`.
    const hint = '(model "deepseek-flash" was refused by this space\'s image metering [VALIDATION_ERROR]; use an image model such as the ones listed for polo_image_generate)'
    let dispatched = 0
    const executor = createAssistantHostToolExecutor({
      createDispatcher: () => async () => { dispatched += 1; throw new AppSdkImageError('metering_unconfirmed', `403; ${hint}`) },
    })
    const results = await executor.image({
      connectionSlug: 'polo-space-x',
      billing: unusedBilling,
      signal: new AbortController().signal,
      workdir,
      items: [{ prompt: 'a cat', model: 'deepseek-flash', outputDir: 'design' }],
    })
    expect(dispatched).toBe(1)
    // `batch()` would reduce this to the bare code; the one-item path surfaces the real cause,
    // with the `${code}: ` prefix of the service error stripped (the row already names the code).
    expect(results).toEqual([{ ok: false, code: 'metering_unconfirmed', message: `Image request rejected: metering_unconfirmed (403; ${hint})` }])
    expect(existsSync(join(workdir.root, 'design'))).toBe(false)
  })

  test('a successful single item is unchanged by the one-item path (files, settlement, shape)', async () => {
    const workdir = await newWorkdir()
    const { executor, calls } = await fakeDispatchExecutor({ settlement: 'confirmed' })
    const results = await executor.image({
      connectionSlug: 'polo-space-x',
      billing: unusedBilling,
      signal: new AbortController().signal,
      workdir,
      items: [{ prompt: 'a cat', outputDir: 'assets' }],
    })
    expect(calls).toHaveLength(1)
    expect(results).toHaveLength(1)
    expect(results[0]?.ok).toBe(true)
  })
})

describe('POO-286 U5: assistant host tool executor — airdrop forwards to the shared publish adapter', () => {
  test('status forwards the account and strips the provider field', async () => {
    const seen: string[] = []
    const executor = createAssistantHostToolExecutor({
      publish: {
        status: async accountId => {
          seen.push(accountId)
          return { bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } }
        },
        bind: async () => { throw new Error('not used') },
        deployFiles: async () => { throw new Error('not used') },
      },
    })
    expect(await executor.airdrop.status('acc-1')).toEqual({ bound: true, account: { id: 'u1', name: 'Maker' } })
    const unbound = createAssistantHostToolExecutor({
      publish: {
        status: async () => ({ bound: false, provider: 'airdrop' }),
        bind: async () => { throw new Error('not used') },
        deployFiles: async () => { throw new Error('not used') },
      },
    })
    expect(await unbound.airdrop.status('acc-2')).toEqual({ bound: false })
    expect(seen).toEqual(['acc-1'])
  })

  test('bind forwards and keeps the existing failure codes; success reports the account', async () => {
    const executor = createAssistantHostToolExecutor({
      publish: {
        status: async () => ({ bound: false, provider: 'airdrop' }),
        bind: async accountId => {
          if (accountId === 'no-session') throw new AppSdkPublishError('host_auth_failed', 'the Polo session for this account is no longer current')
          if (accountId === 'ticket-fail') throw new AppSdkPublishError('publish_bind_failed', 'ticket: FORBIDDEN')
          if (accountId === 'crash') throw new Error('unexpected internal error')
          return { bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } }
        },
        deployFiles: async () => { throw new Error('not used') },
      },
    })
    expect(await executor.airdrop.bind('u1')).toEqual({ ok: true, account: { id: 'u1', name: 'Maker' } })
    // POO-379: an AppSdkPublishError carries its reason as `detail` (the
    // `${code}: ${detail}` message — never a token).
    expect(await executor.airdrop.bind('no-session')).toEqual({ ok: false, code: 'host_auth_failed', detail: 'host_auth_failed: the Polo session for this account is no longer current' })
    expect(await executor.airdrop.bind('ticket-fail')).toEqual({ ok: false, code: 'publish_bind_failed', detail: 'publish_bind_failed: ticket: FORBIDDEN' })
    // A non-AppSdkPublishError must not leak its message into a code or a detail.
    expect(await executor.airdrop.bind('crash')).toEqual({ ok: false, code: 'publish_bind_failed' })
  })

  test('deployFiles forwards the lazy readers and maps the result shape; failures keep their publish codes', async () => {
    const seen: Array<{ accountId: string; input: Record<string, unknown>; paths: string[]; bytes: Uint8Array }> = []
    const png = ONE_PIXEL_PNG
    const success = createAssistantHostToolExecutor({
      publish: {
        status: async () => ({ bound: false, provider: 'airdrop' }),
        bind: async () => { throw new Error('not used') },
        deployFiles: async (accountId, input, files) => {
          const bytes = await files.find(file => file.path === 'logo.png')!.read()
          seen.push({ accountId, input: input as unknown as Record<string, unknown>, paths: files.map(file => file.path), bytes })
          return {
            provider: 'airdrop', projectId: 'p1', slug: 'slug-p1', url: 'https://airdrop.example/p/slug-p1',
            version: 3, isPublic: true, verified: true, verifyStatus: 200,
          }
        },
      },
    })
    const result = await success.airdrop.deployFiles(
      'acc-1',
      { name: 'My game', projectId: 'p1', verifyUrl: true },
      [
        { path: 'index.html', read: async () => new TextEncoder().encode('<h1>hi</h1>') },
        { path: 'logo.png', read: async () => png },
      ],
    )
    expect(result).toEqual({
      ok: true, provider: 'airdrop', projectId: 'p1', slug: 'slug-p1', url: 'https://airdrop.example/p/slug-p1',
      version: 3, isPublic: true, verified: true, verifyStatus: 200,
    })
    expect(seen).toEqual([{ accountId: 'acc-1', input: { name: 'My game', projectId: 'p1', verifyUrl: true }, paths: ['index.html', 'logo.png'], bytes: png }])
    expect(seen[0]!.bytes instanceof Uint8Array).toBe(true)

    const failure = createAssistantHostToolExecutor({
      publish: {
        status: async () => ({ bound: false, provider: 'airdrop' }),
        bind: async () => { throw new Error('not used') },
        deployFiles: async (accountId) => {
          if (accountId === 'unbound') throw new AppSdkPublishError('publish_unbound', 'no token for this account')
          throw new Error('unexpected internal error')
        },
      },
    })
    const files = [{ path: 'index.html', read: async () => new Uint8Array(0) }] as const
    expect(await failure.airdrop.deployFiles('unbound', { name: 'x' }, files)).toEqual({ ok: false, code: 'publish_unbound', detail: 'publish_unbound: no token for this account' })
    expect(await failure.airdrop.deployFiles('crash', { name: 'x' }, files)).toEqual({ ok: false, code: 'publish_failed' })
  })
})

// ============================================================
// POO-379 review round 2 (P2-2 / P2-3): the deploy-time digest gate and the
// model-facing read-failure detail, proven through the REAL executor and the
// REAL server-core orchestration — only AppSdkPublish (network/token) faked.
// Without the P2-2 mapping the changed-content failures here would surface
// as the bare `AirDrop deploy failed: publish_failed` with no explanation.
// ============================================================

describe('POO-379 review round 2: deploy-time digest through the real executor', () => {
  setupI18n()

  afterEach(() => { setAssistantHostToolExecutor(null) })

  /**
   * A session STORE directory (POO-379 fallback root) holding runtime
   * internals plus a publishable `site/` — what a project session's own
   * folder looks like.
   */
  function makeSessionStore(): string {
    const store = realpathSync(mkdtempSync(join(tmpdir(), 'polo-executor-store-'))); dirs.push(store)
    writeFileSync(join(store, 'session.jsonl'), '{"record":1}\n', 'utf-8')
    writeFileSync(join(store, 'notes.md'), 'host notes', 'utf-8')
    mkdirSync(join(store, 'attachments'), { recursive: true })
    writeFileSync(join(store, 'attachments', 'user-file.txt'), 'user upload', 'utf-8')
    mkdirSync(join(store, '.pi-sessions'), { recursive: true })
    writeFileSync(join(store, '.pi-sessions', 'transcript.jsonl'), '{"turn":1}\n', 'utf-8')
    mkdirSync(join(store, 'site'), { recursive: true })
    writeFileSync(join(store, 'site', 'index.html'), '<html>approved</html>', 'utf-8')
    return store
  }

  function storeCallbacks(store: string, overrides: Partial<AssistantHostToolCallbackDeps> = {}) {
    const deps: AssistantHostToolCallbackDeps = {
      scope: () => ({ accountId: 'acc-1', productSpaceId: 'space-1', workspaceId: 'ws-1' }),
      billingFor: () => undefined,
      resolveSpaceConnection: async () => ({ slug: 'polo-space-space-1', managedBy: 'admin' }),
      workingDirectory: () => null,
      sessionStoreDirectory: () => store,
      signal: () => undefined,
      confirmPublish: async () => { throw new Error('confirmPublish must not be called for updates or tests that did not wire it') },
      ...overrides,
    }
    return createAssistantHostToolCallbacks(deps)
  }

  /** Install the REAL executor with the given (faked) publish port. */
  function installRealExecutor(publish: {
    status: (accountId: string) => Promise<{ bound: boolean; provider: 'airdrop'; account?: { id: string; name: string } }>
    bind: (accountId: string) => Promise<never>
    deployFiles: (accountId: string, input: { name: string; projectId?: string; verifyUrl?: boolean }, files: ReadonlyArray<{ path: string; read: () => Promise<Uint8Array> }>) => Promise<{ provider: 'airdrop'; projectId: string; slug: string; url: string; version: number; isPublic: boolean; verified?: boolean; verifyStatus?: number }>
  }): void {
    setAssistantHostToolExecutor(createAssistantHostToolExecutor({ publish: publish as never }))
  }

  test('update path (projectId): unchanged content deploys fully, no confirmation asked, bytes from the session store', async () => {
    const store = makeSessionStore()
    let confirmCalls = 0
    let uploads = 0
    const seenBytes: string[] = []
    installRealExecutor({
      status: async () => ({ bound: true, provider: 'airdrop', account: { id: 'acc-1', name: 'Maker' } }),
      bind: async () => { throw new Error('not used') },
      deployFiles: async (_accountId, _input, files) => {
        for (const file of files) seenBytes.push(Buffer.from(await file.read()).toString('utf-8'))
        uploads += 1
        return { provider: 'airdrop', projectId: 'p1', slug: 'slug-p1', url: 'https://airdrop.example/p/slug-p1', version: 3, isPublic: true }
      },
    })
    const callbacks = storeCallbacks(store, { confirmPublish: async () => { confirmCalls += 1; return true } })
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'site', projectId: 'proj-9' })
    // (a) content unchanged → deploys fully.
    expect(result.isError).toBe(false)
    const parsed = JSON.parse(result.content.split('\n```image-preview')[0]!) as Record<string, unknown>
    expect(parsed.url).toBe('https://airdrop.example/p/slug-p1')
    expect(parsed.projectId).toBe('p1')
    expect(parsed.version).toBe(3)
    // Updates carrying projectId NEVER re-confirm (HOST-PUB-04)…
    expect(confirmCalls).toBe(0)
    // …but the lazy reads still re-verify the sha256 digests proven at
    // collection, and the upload received exactly the store bytes.
    expect(uploads).toBe(1)
    expect(seenBytes).toEqual(['<html>approved</html>'])
  })

  test('update path (projectId): a same-size rewrite between collection and read is caught by the digest — no upload, production detail', async () => {
    const store = makeSessionStore()
    let confirmCalls = 0
    let uploads = 0
    installRealExecutor({
      status: async () => ({ bound: true, provider: 'airdrop', account: { id: 'acc-1', name: 'Maker' } }),
      bind: async () => { throw new Error('not used') },
      deployFiles: async (_accountId, _input, files) => {
        // The rewrite happens AFTER the (update path has no) recheck and
        // BEFORE the lazy reads — only the read-time digest can catch it.
        // '<html>tampered</html>' keeps the exact 18-byte size, so a
        // size-only gate would pass it.
        writeFileSync(join(store, 'site', 'index.html'), '<html>tampered</html>', 'utf-8')
        for (const file of files) await file.read()
        uploads += 1
        return { provider: 'airdrop', projectId: 'p1', slug: 'slug-p1', url: 'https://airdrop.example/p/slug-p1', version: 4, isPublic: true }
      },
    })
    const callbacks = storeCallbacks(store, { confirmPublish: async () => { confirmCalls += 1; return true } })
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'site', projectId: 'proj-9' })
    // (b) rewritten between collection and read → NOT deployed.
    expect(result.isError).toBe(true)
    expect(confirmCalls).toBe(0)
    expect(uploads).toBe(0)
    // The model sees the P2-2 production text through the executor's own
    // catch — this is the exact string production produces.
    const parsed = JSON.parse(result.content) as { error: string; message: string }
    expect(parsed.error).toBe('publish_failed')
    expect(parsed.message).toBe('AirDrop deploy failed: publish_failed (the project files changed while the publish was being prepared; nothing was published - call polo_publish_airdrop again)')
    // Content-free: no path and no file content leak into the model text.
    expect(result.content).not.toContain('index.html')
    expect(result.content).not.toContain('<html>tampered</html>')
  })

  test('first publish: a file rewritten after approval and the recheck is caught at read time with the same production detail', async () => {
    const store = makeSessionStore()
    let uploads = 0
    installRealExecutor({
      status: async () => ({ bound: true, provider: 'airdrop', account: { id: 'acc-1', name: 'Maker' } }),
      bind: async () => { throw new Error('not used') },
      deployFiles: async (_accountId, _input, files) => {
        // Runs AFTER the confirmation and its re-collect digest comparison
        // both passed — the swap between recheck and upload is exactly the
        // window the lazy read closes.
        writeFileSync(join(store, 'site', 'index.html'), '<html>tampered</html>', 'utf-8')
        for (const file of files) await file.read()
        uploads += 1
        return { provider: 'airdrop', projectId: 'p1', slug: 'slug-p1', url: 'https://airdrop.example/p/slug-p1', version: 1, isPublic: true }
      },
    })
    const callbacks = storeCallbacks(store, { confirmPublish: async () => true })
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'site' })
    expect(result.isError).toBe(true)
    expect(uploads).toBe(0)
    const parsed = JSON.parse(result.content) as { error: string; message: string }
    expect(parsed.error).toBe('publish_failed')
    expect(parsed.message).toBe('AirDrop deploy failed: publish_failed (the project files changed while the publish was being prepared; nothing was published - call polo_publish_airdrop again)')
    expect(result.content).not.toContain('<html>tampered</html>')
  })

  test('first publish: unchanged content deploys fully through the real executor', async () => {
    const store = makeSessionStore()
    let uploads = 0
    installRealExecutor({
      status: async () => ({ bound: true, provider: 'airdrop', account: { id: 'acc-1', name: 'Maker' } }),
      bind: async () => { throw new Error('not used') },
      deployFiles: async (_accountId, _input, files) => {
        for (const file of files) await file.read()
        uploads += 1
        return { provider: 'airdrop', projectId: 'p1', slug: 'slug-p1', url: 'https://airdrop.example/p/slug-p1', version: 1, isPublic: true }
      },
    })
    const callbacks = storeCallbacks(store, { confirmPublish: async () => true })
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'site' })
    expect(result.isError).toBe(false)
    expect(uploads).toBe(1)
    const parsed = JSON.parse(result.content.split('\n```image-preview')[0]!) as Record<string, unknown>
    expect(parsed.url).toBe('https://airdrop.example/p/slug-p1')
  })
})

describe('POO-286 U5: assistant host tool executor — end to end through the real dispatcher', () => {
  test('one admitted billing run, files land in the workdir, settlement confirmed, no journal residue', async () => {
    const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: randomUUID(), productSpaceId: randomUUID(), adminOrigin: 'https://admin.example' }
    const outboxDir = mkdtempSync(join(tmpdir(), 'polo-executor-billing-')); dirs.push(outboxDir)
    const outbox = new BillingOutbox<AssistantBillingJournalScope>(outboxDir)
    const events: any[] = []
    let upstreamCalls = 0
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        upstreamCalls++
        const body = await req.json() as Record<string, unknown>
        return new Response(JSON.stringify({ data: Array.from({ length: typeof body.n === 'number' ? body.n : 1 }, () => ({ b64_json: ONE_PIXEL_PNG.toString('base64') })) }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-oneapi-request-id': `oneapi-img-${upstreamCalls}` },
        })
      },
    })
    servers.push(server)
    const connection: LlmConnection = {
      slug: 'polo-space-executor-test',
      name: 'Executor Test Connection',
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
    setInvocationCredential({ type: 'llm_api_key', connectionSlug: connection.slug }, { value: 'sk-real-executor-secret' })
    const transport: AssistantBillingTransport = {
      async start(_s, input) { events.push(['start', input]) },
      async admit(_s, runId, input) { events.push(['admit', runId, input]); return { request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: randomUUID().replaceAll('-', '') } }, idempotent: false } },
      async report(_s, input) { events.push(['report', input]); return { settlement: 'confirmed' as const } },
      async inspect() { return { settlement: 'pending' as const } },
      async finish(_s, runId, input) { events.push(['finish', runId, input]); return { runId, status: input.status, settlement: 'no_charge' as const } },
    }
    const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
    const workdir = await newWorkdir()
    // The DEFAULT dispatcher factory runs: the executor must reach the gateway
    // through the managed proxy, not through its own fetch.
    const executor = createAssistantHostToolExecutor()
    const results = await executor.image({
      connectionSlug: connection.slug,
      billing: coordinator.hooks(scope, () => true),
      signal: new AbortController().signal,
      workdir,
      items: [{ prompt: 'a cat', model: DEFAULT_IMAGE_MODEL, outputDir: 'generated' }],
    })
    expect(results).toHaveLength(1)
    const item = results[0]!
    expect(item.ok).toBe(true)
    if (!item.ok) return
    expect(item.settlement).toBe('confirmed')
    expect(item.files).toHaveLength(1)
    expect(item.files[0]!.path).toMatch(/^generated\/img-host-[0-9a-f-]{36}\.png$/)
    expect(item.files[0]!.absolutePath).toBe(join(workdir.root, item.files[0]!.path))
    expect(readFileSync(item.files[0]!.absolutePath)).toEqual(ONE_PIXEL_PNG)
    expect(events.map(e => e[0])).toEqual(['start', 'admit', 'report', 'finish'])
    expect(upstreamCalls).toBe(1)
    expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  })
})

describe('POO-286 U5: shared defaults', () => {
  // Plan U1 assigns this guard to U5: the tool schema's advertised default must
  // never drift from the model the executor and dispatcher actually send.
  test('ASSISTANT_IMAGE_DEFAULT_MODEL equals the image service default', () => {
    expect(ASSISTANT_IMAGE_DEFAULT_MODEL).toBe(DEFAULT_IMAGE_MODEL)
  })
})

describe('POO-286 U5: installAssistantHostToolExecutor', () => {
  test('installing twice keeps the same executor instance and turns tool visibility on', () => {
    installAssistantHostToolExecutor()
    const first = getAssistantHostToolExecutor()
    expect(first).not.toBeNull()
    expect(assistantHostToolsAvailable()).toBe(true)
    installAssistantHostToolExecutor()
    expect(getAssistantHostToolExecutor()).toBe(first)
    expect(assistantHostToolsAvailable()).toBe(true)
  })

  test('setAssistantHostToolExecutor(null) hides the tools, and reinstalling restores the same instance', () => {
    installAssistantHostToolExecutor()
    const first = getAssistantHostToolExecutor()
    setAssistantHostToolExecutor(null)
    expect(getAssistantHostToolExecutor()).toBeNull()
    expect(assistantHostToolsAvailable()).toBe(false)
    // No second executor is constructed on reinstall.
    installAssistantHostToolExecutor()
    expect(getAssistantHostToolExecutor()).toBe(first)
    expect(assistantHostToolsAvailable()).toBe(true)
  })
})
