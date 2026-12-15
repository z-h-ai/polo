/**
 * POO-286 U4 — server-core orchestration for the main-assistant host tools.
 *
 * Covered layers:
 * 1. `createAssistantHostToolCallbacks` (dependency-injected orchestration):
 *    image / publish / saveSessionFile flows, error-code mapping, per-item
 *    fault isolation, working-directory boundary (no fallback!), and the
 *    first-publish confirmation gate.
 * 2. `SessionManager` wiring (`attachAssistantHostTools` + `respondToPermission`
 *    publish_confirm branch + destroy-time cancel) with the armed trusted
 *    runtime scope, including HOST-PUB-03 denial cases where deploy must
 *    NEVER be called.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setupI18n } from '@polo-ai/shared/i18n'
import { HostActionConfirmationGate } from '@polo-ai/shared/agent'
import { getSessionScopedToolCallbacks, unregisterSessionScopedToolCallbacks } from '@polo-ai/shared/agent/session-scoped-tool-callback-registry'
import {
  buildPublishConfirmationText,
  collectPublishFiles,
  createAssistantHostToolCallbacks,
  isReservedSessionStorePath,
  PublishConfirmationUnavailableError,
  type AssistantHostToolCallbackDeps,
  type AssistantHostToolScope,
} from '../assistant-host-tools'
import { openSessionWorkdir } from '@polo-ai/shared/agent/session-workdir'
import { getAssistantHostToolExecutor, setAssistantHostToolExecutor } from '../../runtime/host-tools'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '../../runtime/product-space-executions'
import { setSyncTrustedProductSpaceAccountId } from '../../handlers/rpc/trusted-product-space-account'
import { SessionManager } from '../SessionManager'

setupI18n()

// ============================================================
// Fixtures
// ============================================================

const SCOPE: AssistantHostToolScope = { accountId: 'acc-1', productSpaceId: 'space-1', workspaceId: 'ws-1' }
/** Billing hooks identity marker — never actually contacted by these tests. */
const BILLING_HOOKS = { beforeSend: async () => { throw new Error('billing must not be contacted in unit tests') } }

/** A temp working directory with one publishable file (realpath'd: macOS /tmp is a symlink). */
function makeWorkdir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'polo-u4-host-tools-')))
  writeFileSync(join(dir, 'index.html'), '<html></html>', 'utf-8')
  return dir
}

/**
 * A temp SESSION STORE directory (POO-379): what a real session folder holds —
 * conversation record, tool metadata, the runtime-internal attachments/
 * downloads/long_responses/tmp/meta subtrees, the host bookkeeping files and
 * the hidden agent-runtime directories (`.pi-sessions/` transcript,
 * `.pi-agent/` settings) — so the fallback-root tests exercise real internal
 * entries.
 */
function makeSessionStore(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'polo-u4-session-store-')))
  writeFileSync(join(dir, 'session.jsonl'), '{"record":1}\n', 'utf-8')
  writeFileSync(join(dir, 'tool-metadata.json'), '{}', 'utf-8')
  writeFileSync(join(dir, 'api-error.json'), '{"error":"none"}', 'utf-8')
  writeFileSync(join(dir, 'notes.md'), 'host notes', 'utf-8')
  writeFileSync(join(dir, 'audit.jsonl'), '{"audit":1}\n', 'utf-8')
  writeFileSync(join(dir, 'browser-action-audit.jsonl'), '{"action":1}\n', 'utf-8')
  mkdirSync(join(dir, 'attachments'), { recursive: true })
  writeFileSync(join(dir, 'attachments', 'user-file.txt'), 'user upload', 'utf-8')
  mkdirSync(join(dir, 'downloads'), { recursive: true })
  mkdirSync(join(dir, 'long_responses'), { recursive: true })
  mkdirSync(join(dir, 'tmp'), { recursive: true })
  writeFileSync(join(dir, 'tmp', 'resized-abc.jpg'), 'resized', 'utf-8')
  mkdirSync(join(dir, 'meta'), { recursive: true })
  writeFileSync(join(dir, 'meta', 'turn-anchor.json'), '{}', 'utf-8')
  mkdirSync(join(dir, '.pi-sessions'), { recursive: true })
  writeFileSync(join(dir, '.pi-sessions', 'transcript.jsonl'), '{"turn":1}\n', 'utf-8')
  mkdirSync(join(dir, '.pi-agent'), { recursive: true })
  writeFileSync(join(dir, '.pi-agent', 'settings.json'), '{"settings":1}', 'utf-8')
  return dir
}

/** Trivial holder so injected deps read the CURRENT workdir; cleaned in afterEach. */
const workdirHolder: { dir: string | null } = { dir: null }

/** Holder for the fallback-root session store directory; cleaned in afterEach. */
const storeHolder: { dir: string | null } = { dir: null }

function ensureWorkdir(): string {
  if (!workdirHolder.dir) workdirHolder.dir = makeWorkdir()
  return workdirHolder.dir
}

function ensureStore(): string {
  if (!storeHolder.dir) storeHolder.dir = makeSessionStore()
  return storeHolder.dir
}

/** Base deps with all session sources injected; tests override per case. */
function makeDeps(overrides: Partial<AssistantHostToolCallbackDeps> = {}): AssistantHostToolCallbackDeps {
  return {
    scope: () => SCOPE,
    billingFor: () => BILLING_HOOKS,
    resolveSpaceConnection: async () => ({ slug: 'polo-space-space-1', managedBy: 'admin' }),
    workingDirectory: () => ensureWorkdir(),
    signal: () => undefined,
    confirmPublish: async () => { throw new Error('confirmPublish must not be called for updates or tests that did not wire it') },
    ...overrides,
  }
}

interface FakeExecutorState {
  imageInputs: Array<Record<string, unknown>>
  bindCalls: string[]
  statusCalls: string[]
  deployCalls: Array<{ accountId: string; input: Record<string, unknown>; files: Array<{ path: string }> }>
  /** Decoded bytes the deploy actually read through the session boundary (POO-379 root proof). */
  deployReadChunks: string[]
  bound: boolean
  imageResults: Array<Record<string, unknown>> | null
  deployResult: Record<string, unknown> | null
  bindResult: Record<string, unknown> | null
}

/** Install a fake desktop executor into the process-level port. */
function installFakeExecutor(overrides: Partial<FakeExecutorState> = {}): FakeExecutorState {
  const state: FakeExecutorState = {
    imageInputs: [],
    bindCalls: [],
    statusCalls: [],
    deployCalls: [],
    deployReadChunks: [],
    bound: true,
    imageResults: null,
    deployResult: null,
    bindResult: null,
    ...overrides,
  }
  const executor = {
    image: async (input: { items: Array<{ outputDir: string }>; workdir: { root: string } }) => {
      state.imageInputs.push(input as unknown as Record<string, unknown>)
      if (state.imageResults) return state.imageResults as never
      return input.items.map((item, index) => {
        // Mirror the desktop executor: the generated file materializes under
        // the WORKDIR root it was handed (POO-379: proves the fallback root
        // receives the bytes).
        const absolutePath = join(input.workdir.root, item.outputDir, `img-${index}.png`)
        try {
          mkdirSync(join(input.workdir.root, item.outputDir), { recursive: true })
          writeFileSync(absolutePath, 'png-bytes')
        } catch {
          // A read-only workdir stays a valid fake; only the root-proof tests rely on the file.
        }
        return {
          ok: true,
          requestId: `req-${index}`,
          settlement: 'confirmed',
          files: [{ path: `${item.outputDir}/img-${index}.png`, absolutePath: '/abs/img.png', mimeType: 'image/png', bytes: 11, width: 8, height: 8 }],
        }
      })
    },
    airdrop: {
      status: async (accountId: string) => {
        state.statusCalls.push(accountId)
        return { bound: state.bound, account: state.bound ? { id: accountId, name: 'Airdrop Tester' } : undefined }
      },
      bind: async (accountId: string) => {
        state.bindCalls.push(accountId)
        state.bound = true
        if (state.bindResult) return state.bindResult as never
        return { ok: true as const, account: { id: accountId, name: 'Airdrop Tester' } }
      },
      deployFiles: async (accountId: string, input: Record<string, unknown>, files: Array<{ path: string; read: () => Promise<Uint8Array> }>) => {
        state.deployCalls.push({ accountId, input, files: files.map(file => ({ path: file.path })) })
        for (const file of files) state.deployReadChunks.push(Buffer.from(await file.read()).toString('utf-8'))
        if (state.deployResult) return state.deployResult as never
        return {
          ok: true as const,
          provider: 'airdrop' as const,
          projectId: 'proj-1',
          slug: 'proj-1',
          url: 'https://airdrop.example.test/proj-1',
          version: 3,
          isPublic: true,
          verified: true,
          verifyStatus: 200,
        }
      },
    },
  }
  setAssistantHostToolExecutor(executor as never)
  return state
}

/** Parse the JSON payload of a tool text (the image fence is appended AFTER it). */
function parseToolText(content: string): Record<string, unknown> {
  return JSON.parse(content.split('\n```image-preview')[0]!) as Record<string, unknown>
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Poll until `condition` holds (present() lands on the next microtask tick, not instantly). */
async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition() && Date.now() < deadline) {
    await sleep(5)
  }
  expect(condition()).toBe(true)
}

/**
 * SessionManager-style confirmation wiring, replicated from
 * `attachAssistantHostTools` for the dependency-injected harness (the only
 * difference: an injectable timeout override for the timeout case).
 */
function managerStyleConfirmation(options: {
  scopeRef: { current: AssistantHostToolScope | null }
  signalRef?: { current: AbortSignal | undefined }
  timeoutMs?: number
}) {
  let presented: { requestId: string; description: string; detail: string } | null = null
  const gate = new HostActionConfirmationGate({
    assertCurrent: () => {
      if (!options.scopeRef.current) throw new Error('Publish confirmation scope changed: account or ProductSpace switched')
    },
    signal: () => options.signalRef?.current,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  })
  const confirmPublish = async (request: { requestId: string; description: string; detail: string }) => gate.request(request, presentedRequest => {
    presented = presentedRequest
  })
  return {
    confirmPublish,
    presentedRequest: () => presented,
    respond: (allowed: boolean) => (presented ? gate.resolve(presented.requestId, allowed) : false),
  }
}

// Reset the process-wide state after each test.
afterEach(() => {
  setAssistantHostToolExecutor(null)
  setRuntimeActiveProductSpace(null)
  setRuntimeActiveProductSpaceAccount(null)
  setSyncTrustedProductSpaceAccountId(null)
  if (workdirHolder.dir) {
    rmSync(workdirHolder.dir, { recursive: true, force: true })
    workdirHolder.dir = null
  }
  if (storeHolder.dir) {
    rmSync(storeHolder.dir, { recursive: true, force: true })
    storeHolder.dir = null
  }
})

// ============================================================
// Executor port
// ============================================================

describe('executor port', () => {
  test('installing the executor exposes it through the process-level getter', () => {
    expect(getAssistantHostToolExecutor()).toBe(null)
    installFakeExecutor()
    expect(getAssistantHostToolExecutor()).not.toBe(null)
  })

  test('removing the executor unsets it', () => {
    installFakeExecutor()
    setAssistantHostToolExecutor(null)
    expect(getAssistantHostToolExecutor()).toBe(null)
  })
})

// ============================================================
// Image tools
// ============================================================

describe('polo_image_generate', () => {
  test('happy path: workdir-relative path, absolutePath, fence, billing and signal passed through', async () => {
    workdirHolder.dir = makeWorkdir()
    const state = installFakeExecutor()
    const abort = new AbortController()
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ signal: () => abort.signal }))
    const result = await callbacks.executeHostTool('polo_image_generate', { prompt: 'a cat', size: '64x64', n: 1 })
    expect(result.isError).toBe(false)
    const parsed = parseToolText(result.content)
    expect(parsed.path).toBe('assets/img-0.png')
    expect(parsed.absolutePath).toBe('/abs/img.png')
    expect(parsed.requestId).toBe('req-0')
    expect(parsed.settlement).toBe('confirmed')
    expect(result.content).toContain('```image-preview')
    // The fence `src` must be ABSOLUTE (review P1-1): the renderer reads it
    // through validateFilePath which rejects relative paths. The JSON result
    // keeps its workdir-relative `path` (skill contract).
    expect(result.content).toContain('"src": "/abs/img.png"')
    expect(parsed.path).toBe('assets/img-0.png')
    const input = state.imageInputs[0] as unknown as { items: Array<{ outputDir: string; prompt: string }>; connectionSlug: string; billing: unknown; signal: AbortSignal; workdir: { root: string } }
    expect(input.items[0]!.outputDir).toBe('assets')
    expect(input.items[0]!.prompt).toBe('a cat')
    expect(input.connectionSlug).toBe('polo-space-space-1')
    expect(input.billing).toBe(BILLING_HOOKS)
    expect(input.signal).toBe(abort.signal)
    expect(input.workdir.root).toBe(workdirHolder.dir)
  })

  test('missing working directory fails with working_directory_unavailable and never calls the executor', async () => {
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ workingDirectory: () => undefined }))
    const result = await callbacks.executeHostTool('polo_image_generate', { prompt: 'x' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('working_directory_unavailable')
    expect(state.imageInputs.length).toBe(0)
  })

  test('null trusted scope fails with host_auth_failed before anything else', async () => {
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ scope: () => null }))
    const result = await callbacks.executeHostTool('polo_image_generate', { prompt: 'x' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('host_auth_failed')
    expect(state.imageInputs.length).toBe(0)
  })

  test('non-space or non-admin connection fails with host_configuration_unavailable', async () => {
    const state = installFakeExecutor()
    const wrongSpace = createAssistantHostToolCallbacks(makeDeps({ resolveSpaceConnection: async () => ({ slug: 'polo-space-other', managedBy: 'admin' }) }))
    expect(parseToolText((await wrongSpace.executeHostTool('polo_image_generate', { prompt: 'x' })).content).error).toBe('host_configuration_unavailable')
    const notAdmin = createAssistantHostToolCallbacks(makeDeps({ resolveSpaceConnection: async () => ({ slug: 'polo-space-space-1' }) }))
    expect(parseToolText((await notAdmin.executeHostTool('polo_image_generate', { prompt: 'x' })).content).error).toBe('host_configuration_unavailable')
    const missing = createAssistantHostToolCallbacks(makeDeps({ resolveSpaceConnection: async () => null }))
    expect(parseToolText((await missing.executeHostTool('polo_image_generate', { prompt: 'x' })).content).error).toBe('host_configuration_unavailable')
    expect(state.imageInputs.length).toBe(0)
  })

  test('absent billing hooks fail closed — no unmetered image calls', async () => {
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ billingFor: () => undefined }))
    const result = await callbacks.executeHostTool('polo_image_generate', { prompt: 'x' })
    expect(parseToolText(result.content).error).toBe('host_configuration_unavailable')
    expect(state.imageInputs.length).toBe(0)
  })

  test('missing executor fails with host_configuration_unavailable', async () => {
    setAssistantHostToolExecutor(null)
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const result = await callbacks.executeHostTool('polo_image_generate', { prompt: 'x' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('host_configuration_unavailable')
  })

  test('schema violation returns image_invalid_input', async () => {
    installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const result = await callbacks.executeHostTool('polo_image_generate', { prompt: 'x', n: 9 })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('image_invalid_input')
  })

  test('reference image outside the workdir fails the whole single call', async () => {
    workdirHolder.dir = makeWorkdir()
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const result = await callbacks.executeHostTool('polo_image_generate', { prompt: 'x', referenceImagePaths: ['../escape.png'] })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('path_outside_working_directory')
    expect(state.imageInputs.length).toBe(0)
  })

  test('path grammar violation (9 segments) returns image_invalid_input', async () => {
    workdirHolder.dir = makeWorkdir()
    installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const result = await callbacks.executeHostTool('polo_image_generate', { prompt: 'x', outputDir: 'a/b/c/d/e/f/g/h/i' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('image_invalid_input')
  })

  test('an outputDir that exists as a plain file fails with image_invalid_input BEFORE any dispatch', async () => {
    const workdir = makeWorkdir()
    workdirHolder.dir = workdir
    writeFileSync(join(workdir, 'blocker'), 'a regular file, not a directory', 'utf-8')
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const result = await callbacks.executeHostTool('polo_image_generate', { prompt: 'x', outputDir: 'blocker' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('image_invalid_input')
    // Review R3: the rejection names the concrete cause, not just the code.
    expect(parseToolText(result.content).message).toBe('Image request rejected: image_invalid_input (outputDir "blocker" exists but is not a directory)')
    expect(state.imageInputs.length).toBe(0)
  })

  test('metering_unconfirmed without admission info stays neutral — never claims a missing model route (R3)', async () => {
    workdirHolder.dir = makeWorkdir()
    installFakeExecutor({ imageResults: [{ ok: false, code: 'metering_unconfirmed' }] })
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const result = await callbacks.executeHostTool('polo_image_generate', { prompt: 'a cat', model: 'glm-5.3' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('metering_unconfirmed')
    expect(parseToolText(result.content).message).toBe(
      'Image generation failed: metering_unconfirmed (metering could not be confirmed before any request was sent; nothing was generated or charged)',
    )
    // The unreachable-admin / refused-model claims are the dispatcher's job —
    // this layer has no admission error and must not guess one.
    expect(parseToolText(result.content).message).not.toContain('no image-generation metering route')
    expect(parseToolText(result.content).message).not.toContain('did not answer')
  })

  test('a row message that already carries the dispatcher hint is surfaced verbatim, not replaced by the bare code (R3)', async () => {
    workdirHolder.dir = makeWorkdir()
    const dispatcherMessage = 'Image request rejected: metering_unconfirmed (503; (metering could not be confirmed because the admin server did not answer [SERVER_ERROR]; nothing was generated or charged — retry later with the same model))'
    installFakeExecutor({
      imageResults: [{ ok: false, code: 'metering_unconfirmed', message: dispatcherMessage }],
    })
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const result = await callbacks.executeHostTool('polo_image_generate', { prompt: 'a cat', model: 'glm-5.3' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('metering_unconfirmed')
    // The dispatcher saw the admission error and named the real cause (here:
    // admin unreachable) — the model must see exactly that, with no second
    // neutral hint appended and no "use another model" claim.
    expect(parseToolText(result.content).message).toBe(dispatcherMessage)
  })

  test('non-metering executor failures keep the plain message and never name a model (R3)', async () => {
    workdirHolder.dir = makeWorkdir()
    installFakeExecutor({ imageResults: [{ ok: false, code: 'image_failed' }] })
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const result = await callbacks.executeHostTool('polo_image_generate', { prompt: 'a cat', model: 'glm-5.3' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('image_failed')
    expect(parseToolText(result.content).message).toBe('Image generation failed: image_failed')
  })

  test('a throwing billing hook fails with host_configuration_unavailable (D10), not image_failed', async () => {
    workdirHolder.dir = makeWorkdir()
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps({
      billingFor: () => {
        throw new Error('billing store offline')
      },
    }))
    const result = await callbacks.executeHostTool('polo_image_generate', { prompt: 'x' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('host_configuration_unavailable')
    expect(result.content).toContain('billing store offline')
    expect(state.imageInputs.length).toBe(0)
  })
})

describe('polo_image_batch', () => {
  test('per-item isolation: an out-of-bounds item fails alone, others still run', async () => {
    const workdir = makeWorkdir()
    workdirHolder.dir = workdir
    writeFileSync(join(workdir, 'ref.png'), 'png', 'utf-8')
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const result = await callbacks.executeHostTool('polo_image_batch', {
      items: [
        { prompt: 'bad', referenceImagePaths: ['../escape.png'] },
        { prompt: 'good', referenceImagePaths: ['ref.png'], outputDir: 'out' },
        { prompt: 'grammar', outputDir: 'a/b/c/d/e/f/g/h/i' },
      ],
      model: 'test-model',
    })
    expect(result.isError).toBe(false)
    const parsed = parseToolText(result.content) as unknown as { results: Array<Record<string, unknown>> }
    expect(parsed.results[0]).toEqual({
      index: 0,
      ok: false,
      code: 'path_outside_working_directory',
      // Review R3: failed rows carry a readable reason (SessionWorkdirError
      // detail rides through verbatim).
      message: 'Image request rejected: [path_outside_working_directory] relative path escapes the working directory: ../escape.png',
    })
    expect(parsed.results[1]!.ok).toBe(true)
    expect(parsed.results[1]!.path).toBe('out/img-0.png')
    expect(parsed.results[2]).toEqual({
      index: 2,
      ok: false,
      code: 'image_invalid_input',
      message: 'Image request rejected: image_invalid_input (outputDir "a/b/c/d/e/f/g/h/i" is not a valid output path)',
    })
    // Only the valid item reached the executor, with the batch model merged in.
    const input = state.imageInputs[0] as unknown as { items: Array<{ prompt: string; model?: string; referenceImagePaths?: string[]; outputDir: string }> }
    expect(input.items.length).toBe(1)
    expect(input.items[0]!.model).toBe('test-model')
    expect(input.items[0]!.referenceImagePaths).toEqual(['ref.png'])
    expect(input.items[0]!.outputDir).toBe('out')
  })

  test('all items invalid: executor never called, results carry per-item codes', async () => {
    workdirHolder.dir = makeWorkdir()
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const result = await callbacks.executeHostTool('polo_image_batch', {
      items: [{ prompt: 'a', referenceImagePaths: ['../one.png'] }, { prompt: 'b', referenceImagePaths: ['../two.png'] }],
    })
    expect(result.isError).toBe(false)
    const parsed = parseToolText(result.content) as unknown as { results: Array<Record<string, unknown>> }
    expect(parsed.results.length).toBe(2)
    expect(parsed.results.every(row => row.ok === false)).toBe(true)
    expect(parsed.results.every(row => typeof row.message === 'string' && row.message.startsWith('Image request rejected: '))).toBe(true)
    expect(state.imageInputs.length).toBe(0)
  })

  test('executor failure messages ride through verbatim; bare codes get the shared fallback (R3)', async () => {
    workdirHolder.dir = makeWorkdir()
    const state = installFakeExecutor({
      imageResults: [
        // The real-device case: a dimensions string outside the supported
        // range passes the schema grammar and is rejected by the executor's
        // wire validation — its message must reach the row.
        { ok: false, code: 'image_invalid_input', message: 'Image request rejected: image_invalid_input (size "123x456" is not supported)' },
        { ok: false, code: 'image_failed' },
      ],
    })
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const result = await callbacks.executeHostTool('polo_image_batch', {
      items: [{ prompt: 'small' }, { prompt: 'broken' }],
    })
    expect(result.isError).toBe(false)
    const parsed = parseToolText(result.content) as unknown as { results: Array<Record<string, unknown>> }
    expect(parsed.results[0]).toEqual({
      index: 0,
      ok: false,
      code: 'image_invalid_input',
      message: 'Image request rejected: image_invalid_input (size "123x456" is not supported)',
    })
    expect(parsed.results[1]).toEqual({
      index: 1,
      ok: false,
      code: 'image_failed',
      message: 'Image request rejected: image_failed',
    })
    expect(state.imageInputs.length).toBe(1)
  })
})

// ============================================================
// Publish tool — flows
// ============================================================

describe('polo_publish_airdrop', () => {
  test('unbound account binds automatically once, then deploys; no token in the result', async () => {
    workdirHolder.dir = makeWorkdir()
    const state = installFakeExecutor({ bound: false })
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ confirmPublish: async () => true }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: '.' })
    expect(result.isError).toBe(false)
    expect(state.statusCalls).toEqual(['acc-1'])
    expect(state.bindCalls).toEqual(['acc-1'])
    expect(state.deployCalls.length).toBe(1)
    const parsed = parseToolText(result.content)
    expect(parsed.provider).toBe('airdrop')
    expect(parsed.projectId).toBe('proj-1')
    expect(parsed.url).toBe('https://airdrop.example.test/proj-1')
    expect(parsed.version).toBe(3)
    expect(parsed.isPublic).toBe(true)
    expect(parsed.verified).toBe(true)
    expect(result.content.toLowerCase()).not.toContain('token')
  })

  test('bind failure surfaces the executor code and never deploys', async () => {
    workdirHolder.dir = makeWorkdir()
    const state = installFakeExecutor({ bound: false, bindResult: { ok: false, code: 'publish_bind_failed' } })
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('publish_bind_failed')
    expect(state.deployCalls.length).toBe(0)
  })

  test('executor failure detail is appended to the tool text; absent detail keeps the bare code text (POO-379)', async () => {
    workdirHolder.dir = makeWorkdir()
    // Binding failure WITH an executor detail (an AppSdkPublishError message
    // — code plus reason, never a token).
    installFakeExecutor({ bound: false, bindResult: { ok: false, code: 'publish_bind_failed', detail: 'publish_bind_failed: ticket: FORBIDDEN' } })
    const bindCallbacks = createAssistantHostToolCallbacks(makeDeps())
    const bindResult = await bindCallbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    expect(bindResult.isError).toBe(true)
    expect(parseToolText(bindResult.content).error).toBe('publish_bind_failed')
    expect(parseToolText(bindResult.content).message).toBe('AirDrop binding failed: publish_bind_failed (publish_bind_failed: ticket: FORBIDDEN)')
    // Deploy failure WITH a detail.
    installFakeExecutor({ deployResult: { ok: false, code: 'publish_failed', detail: 'POST /api/auth/polo/token: HTTP 400 invalid_ticket' } })
    const deployCallbacks = createAssistantHostToolCallbacks(makeDeps({ confirmPublish: async () => true }))
    const deployResult = await deployCallbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    expect(parseToolText(deployResult.content).error).toBe('publish_failed')
    expect(parseToolText(deployResult.content).message).toBe('AirDrop deploy failed: publish_failed (POST /api/auth/polo/token: HTTP 400 invalid_ticket)')
  })

  test('update with projectId never asks for confirmation', async () => {
    workdirHolder.dir = makeWorkdir()
    let confirmCalls = 0
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps({
      confirmPublish: async () => {
        confirmCalls++
        return true
      },
    }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectId: 'proj-9' })
    expect(result.isError).toBe(false)
    expect(confirmCalls).toBe(0)
    expect(state.deployCalls[0]!.input).toEqual({ name: 'demo', projectId: 'proj-9', verifyUrl: true })
  })

  test('new project: confirmation card text carries account, directory, files and public visibility', async () => {
    const workdir = makeWorkdir()
    workdirHolder.dir = workdir
    installFakeExecutor()
    const presented: Array<{ requestId: string; description: string; detail: string }> = []
    const callbacks = createAssistantHostToolCallbacks(makeDeps({
      confirmPublish: async request => {
        presented.push(request)
        return true
      },
    }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'My Site', projectDir: '.' })
    expect(result.isError).toBe(false)
    expect(presented.length).toBe(1)
    expect(presented[0]!.requestId.startsWith('publish-confirm-')).toBe(true)
    expect(presented[0]!.description).toContain('My Site')
    expect(presented[0]!.detail).toContain('Airdrop Tester')
    expect(presented[0]!.detail).toContain('Public — anyone on the internet can access it')
    // No absolute path and no token ever enter the card.
    expect(presented[0]!.detail).not.toContain(workdir)
    expect(presented[0]!.detail.toLowerCase()).not.toContain('token')
  })

  test('confirmation card puts visibility FIRST and lists the top-level entries of the scan root', async () => {
    const workdir = makeWorkdir()
    workdirHolder.dir = workdir
    mkdirSync(join(workdir, 'assets'), { recursive: true })
    writeFileSync(join(workdir, 'assets', 'keep.txt'), 'x', 'utf-8')
    installFakeExecutor()
    const presented: Array<{ requestId: string; description: string; detail: string }> = []
    const callbacks = createAssistantHostToolCallbacks(makeDeps({
      confirmPublish: async request => {
        presented.push(request)
        return true
      },
    }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: '.' })
    expect(result.isError).toBe(false)
    const lines = presented[0]!.detail.split('\n')
    // Review P2-5: the visibility line must survive the collapsed detail box.
    expect(lines[0]).toContain('Visibility')
    expect(lines[0]).toContain('Public — anyone on the internet can access it')
    // Top-level entries listed by NAME (directories marked), never as paths.
    expect(presented[0]!.detail).toContain('Top-level entries: assets/, index.html')
    expect(presented[0]!.detail).not.toContain(workdir)
  })

  test('top-level listing caps at 20 entries with a more-entries line', async () => {
    const workdir = makeWorkdir()
    workdirHolder.dir = workdir
    for (let index = 0; index < 25; index++) writeFileSync(join(workdir, `page-${index}.html`), '<html></html>', 'utf-8')
    installFakeExecutor()
    const presented: Array<{ requestId: string; description: string; detail: string }> = []
    const callbacks = createAssistantHostToolCallbacks(makeDeps({
      confirmPublish: async request => {
        presented.push(request)
        return true
      },
    }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    expect(result.isError).toBe(false)
    const detail = presented[0]!.detail
    // 26 top-level entries (index.html + 25 pages); listing caps at 20 in
    // lexical order (page-10…page-19 sort before page-2).
    expect(detail).toContain('page-3.html')
    expect(detail).not.toContain('page-4.html')
    expect(detail).toContain('+6 more')
  })

  test('publishing the ROOT is refused when credential-looking files are present', async () => {
    const workdir = makeWorkdir()
    workdirHolder.dir = workdir
    writeFileSync(join(workdir, 'id_rsa'), 'key material', 'utf-8')
    writeFileSync(join(workdir, 'service-account.json'), '{}', 'utf-8')
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('publish_invalid_input')
    expect(result.content).toContain('id_rsa')
    expect(result.content).toContain('service-account.json')
    expect(result.content).toContain('projectDir')
    // Refusal happens before binding, confirmation or deploy.
    expect(state.statusCalls.length).toBe(0)
    expect(state.deployCalls.length).toBe(0)
  })

  test('an explicit projectDir publishes even when the workdir root holds credential-looking files', async () => {
    const workdir = makeWorkdir()
    workdirHolder.dir = workdir
    writeFileSync(join(workdir, 'id_rsa'), 'key material', 'utf-8')
    mkdirSync(join(workdir, 'dist'), { recursive: true })
    writeFileSync(join(workdir, 'dist', 'index.html'), '<html></html>', 'utf-8')
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ confirmPublish: async () => true }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'dist' })
    expect(result.isError).toBe(false)
    expect(state.deployCalls[0]!.files.map(file => file.path)).toEqual(['index.html'])
  })

  test('root-publish credential guard follows the RESOLVED scan root: x/.. ./. and a/.. are refused too (review R2)', async () => {
    for (const projectDir of ['x/..', './.', 'a/..']) {
      const workdir = makeWorkdir()
      workdirHolder.dir = workdir
      // `x` and `a` must exist for the resolved scan root to land on the root.
      mkdirSync(join(workdir, 'x'), { recursive: true })
      mkdirSync(join(workdir, 'a'), { recursive: true })
      writeFileSync(join(workdir, 'id_rsa'), 'key material', 'utf-8')
      const state = installFakeExecutor()
      const callbacks = createAssistantHostToolCallbacks(makeDeps())
      const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir })
      expect(result.isError).toBe(true)
      expect(parseToolText(result.content).error).toBe('publish_invalid_input')
      expect(result.content).toContain('id_rsa')
      // Refusal happens before binding, confirmation or deploy.
      expect(state.statusCalls.length).toBe(0)
      expect(state.deployCalls.length).toBe(0)
      rmSync(workdir, { recursive: true, force: true })
      workdirHolder.dir = null
    }
  })

  test('a REAL non-root subdirectory is unaffected by the resolved-root credential guard (review R2)', async () => {
    const workdir = makeWorkdir()
    workdirHolder.dir = workdir
    writeFileSync(join(workdir, 'id_rsa'), 'key material', 'utf-8')
    mkdirSync(join(workdir, 'site', 'sub'), { recursive: true })
    writeFileSync(join(workdir, 'site', 'index.html'), '<html></html>', 'utf-8')
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ confirmPublish: async () => true }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'site' })
    expect(result.isError).toBe(false)
    expect(state.deployCalls.length).toBe(1)
    expect(state.deployCalls[0]!.files.map(file => file.path)).toEqual(['index.html'])
  })

  test('deep deploy paths: deployFiles receives scan-root-relative paths past 8 segments, read() returns the bytes', async () => {
    const workdir = makeWorkdir()
    workdirHolder.dir = workdir
    mkdirSync(join(workdir, 'dist', '_next', 'static', 'chunks', 'app'), { recursive: true })
    writeFileSync(join(workdir, 'dist', '_next', 'static', 'chunks', 'app', 'page.js'), 'console.log(1)', 'utf-8')
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ confirmPublish: async () => true }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'dist' })
    expect(result.isError).toBe(false)
    const deploy = state.deployCalls[0]!
    // Deploy paths are relative to the SCAN ROOT (review P0-1): `dist` must
    // NOT leak into the deployed site or the root has no index.html.
    expect(deploy.files.some(file => file.path === '_next/static/chunks/app/page.js')).toBe(true)
    expect(deploy.files.every(file => !file.path.startsWith('dist/'))).toBe(true)
    expect(deploy.files.some(file => file.path === 'index.html')).toBe(false)
  })

  test('publishing the workdir root keeps deploy paths identical to the workdir-relative paths', async () => {
    workdirHolder.dir = makeWorkdir()
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ confirmPublish: async () => true }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    expect(result.isError).toBe(false)
    // No scan-root prefix is stripped when the scan root IS the workdir root.
    expect(state.deployCalls[0]!.files.map(file => file.path)).toEqual(['index.html'])
  })

  test('same-size content rewrite during confirmation is caught by the content digest', async () => {
    const workdir = makeWorkdir()
    workdirHolder.dir = workdir
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps({
      confirmPublish: async () => {
        // '<html></html>' is 13 bytes; the rewrite keeps the exact same size
        // (review P2-3: a size-only digest cannot catch this).
        writeFileSync(join(workdir, 'index.html'), 'x'.repeat(13), 'utf-8')
        return true
      },
    }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('publish_failed')
    expect(state.deployCalls.length).toBe(0)
  })

  test('files changed during confirmation: publish_failed, deploy NOT called', async () => {
    const workdir = makeWorkdir()
    workdirHolder.dir = workdir
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps({
      confirmPublish: async () => {
        // Mutate the project WHILE the user is "reading the card".
        writeFileSync(join(workdir, 'index.html'), '<html>tampered</html>', 'utf-8')
        return true
      },
    }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('publish_failed')
    expect(state.deployCalls.length).toBe(0)
  })

  test('empty project directory: publish_invalid_input', async () => {
    const workdir = makeWorkdir()
    workdirHolder.dir = workdir
    mkdirSync(join(workdir, 'empty'))
    installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'empty' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('publish_invalid_input')
  })

  test('projectDir outside the workdir: publish_invalid_input', async () => {
    workdirHolder.dir = makeWorkdir()
    installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: '../outside' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('publish_invalid_input')
  })

  test('missing working directory: working_directory_unavailable', async () => {
    installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ workingDirectory: () => null }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('working_directory_unavailable')
  })

  test('top-level design/verify/node_modules skipped unless in includeDirs; symlinks counted not followed', async () => {
    const workdir = makeWorkdir()
    workdirHolder.dir = workdir
    mkdirSync(join(workdir, 'design'), { recursive: true })
    writeFileSync(join(workdir, 'design', 'mock.png'), 'png', 'utf-8')
    mkdirSync(join(workdir, 'node_modules', 'leftpad'), { recursive: true })
    writeFileSync(join(workdir, 'node_modules', 'leftpad', 'index.js'), 'module.exports=1', 'utf-8')
    symlinkSync('/etc/hosts', join(workdir, 'leak-link'))
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ confirmPublish: async () => true }))
    await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    let paths = state.deployCalls[0]!.files.map(file => file.path)
    expect(paths.some(path => path.startsWith('design/'))).toBe(false)
    expect(paths.some(path => path.startsWith('node_modules/'))).toBe(false)
    expect(paths.some(path => path.startsWith('leak-link'))).toBe(false)
    expect(paths.includes('index.html')).toBe(true)

    await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', includeDirs: ['design'] })
    paths = state.deployCalls[1]!.files.map(file => file.path)
    expect(paths.includes('design/mock.png')).toBe(true)
  })

  test('over the 500-file limit: publish_invalid_input', async () => {
    const workdir = makeWorkdir()
    workdirHolder.dir = workdir
    for (let index = 0; index < 501; index++) writeFileSync(join(workdir, `f${index}.txt`), 'x', 'utf-8')
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('publish_invalid_input')
    expect(state.deployCalls.length).toBe(0)
  })

  test('deploy failure surfaces the executor code', async () => {
    workdirHolder.dir = makeWorkdir()
    installFakeExecutor({ deployResult: { ok: false, code: 'publish_failed' } })
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ confirmPublish: async () => true }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('publish_failed')
  })

  test('no interactive confirmation surface: publish_confirmation_unavailable, deploy NOT called', async () => {
    workdirHolder.dir = makeWorkdir()
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps({
      confirmPublish: async () => {
        throw new PublishConfirmationUnavailableError('Publish confirmation requires an interactive desktop turn')
      },
    }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('publish_confirmation_unavailable')
    expect(state.deployCalls.length).toBe(0)
  })
})

// ============================================================
// HOST-PUB-03 — the four denial cases where deploy must NEVER run
// ============================================================

describe('HOST-PUB-03 confirmation denials (deploy never called)', () => {
  test('1) user denies the card: publish_declined, deploy NOT called', async () => {
    workdirHolder.dir = makeWorkdir()
    const state = installFakeExecutor()
    const scopeRef: { current: AssistantHostToolScope | null } = { current: SCOPE }
    const confirmation = managerStyleConfirmation({ scopeRef })
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ confirmPublish: confirmation.confirmPublish }))
    const pending = callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    await waitFor(() => confirmation.presentedRequest() !== null)
    confirmation.respond(false) // the user clicked Deny
    const result = await pending
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('publish_declined')
    expect(state.deployCalls.length).toBe(0) // deploy must never be called
  })

  test('2) confirmation timeout (gate override): counts as denial, deploy NOT called', async () => {
    workdirHolder.dir = makeWorkdir()
    const state = installFakeExecutor()
    const scopeRef: { current: AssistantHostToolScope | null } = { current: SCOPE }
    // Same wiring as SessionManager; only the gate's timeoutMs is shortened
    // for the test (HostActionConfirmationGate exposes it exactly for this).
    const confirmation = managerStyleConfirmation({ scopeRef, timeoutMs: 20 })
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ confirmPublish: confirmation.confirmPublish }))
    const pending = callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    await waitFor(() => confirmation.presentedRequest() !== null)
    const result = await pending // resolves via the timeout, no response delivered
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('publish_declined')
    expect(state.deployCalls.length).toBe(0) // deploy must never be called
  })

  test('3) turn abort during the wait: counts as denial, deploy NOT called', async () => {
    workdirHolder.dir = makeWorkdir()
    const state = installFakeExecutor()
    const scopeRef: { current: AssistantHostToolScope | null } = { current: SCOPE }
    const abort = new AbortController()
    const confirmation = managerStyleConfirmation({ scopeRef, signalRef: { current: abort.signal } })
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ confirmPublish: confirmation.confirmPublish }))
    const pending = callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    await waitFor(() => confirmation.presentedRequest() !== null)
    abort.abort() // the turn was stopped mid-confirmation
    const result = await pending
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('publish_declined')
    expect(state.deployCalls.length).toBe(0) // deploy must never be called
  })

  test('4) account scope changed before the approval lands: counts as denial, deploy NOT called', async () => {
    workdirHolder.dir = makeWorkdir()
    const state = installFakeExecutor()
    const scopeRef: { current: AssistantHostToolScope | null } = { current: SCOPE }
    const confirmation = managerStyleConfirmation({ scopeRef })
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ confirmPublish: confirmation.confirmPublish }))
    const pending = callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    await waitFor(() => confirmation.presentedRequest() !== null)
    scopeRef.current = null // the account switched / scope went stale during the wait
    confirmation.respond(true) // the approval arrives too late — the gate re-checks and denies
    const result = await pending
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('publish_declined')
    expect(state.deployCalls.length).toBe(0) // deploy must never be called
  })
})

// ============================================================
// POO-379 — session store fallback (no working directory)
// ============================================================

describe('会话存储目录回退 / session store fallback', () => {
  /** Deps with an EMPTY working directory and a real session store as fallback root. */
  function makeStoreDeps(overrides: Partial<AssistantHostToolCallbackDeps> = {}): AssistantHostToolCallbackDeps {
    return makeDeps({
      workingDirectory: () => null,
      sessionStoreDirectory: () => ensureStore(),
      ...overrides,
    })
  }

  test('reserved judgment derives from POO-373 runtime-internal rule: hidden entries, host files, sidecars, case-insensitive', () => {
    const root = ensureWorkdir()
    for (const reserved of [
      // Host-owned subtrees (first segment only).
      'attachments', 'attachments/u.txt', 'attachments/sub/deep.html', 'downloads', 'downloads/d.png',
      'long_responses', 'long_responses/r.md', 'tmp', 'tmp/resized-x.jpg', 'meta', 'meta/anchors.json',
      // Record + host files, WITH atomic-write sidecars/temps.
      'session.jsonl', 'session.jsonl.123.tmp', 'tool-metadata.json', 'tool-metadata.json.bak',
      'api-error.json', 'api-error.json.1.tmp', 'notes.md', 'audit.jsonl', 'browser-action-audit.jsonl',
      // Hidden (dot-prefixed) agent-runtime entries.
      '.pi-sessions', '.pi-sessions/transcript.jsonl', '.pi-agent', '.pi-agent/settings.json', '.hidden',
    ]) {
      expect(isReservedSessionStorePath(root, reserved)).toBe(true)
    }
    // The comparison is CASE-INSENSITIVE (the POO-373 authority folds case):
    // a differently-cased spelling of an internal name is still internal.
    for (const caseVariant of ['Attachments', 'ATTACHMENTS/x.png', 'Meta/x.json', 'TMP/t.jpg', 'Notes.md', 'Audit.JSONL', 'Session.JSONL', '.PI-Agent/settings.json']) {
      expect(isReservedSessionStorePath(root, caseVariant)).toBe(true)
    }
    for (const publishable of [
      // The store root itself is never a reserved entry.
      '', '.', './',
      // Agent-owned positions.
      'site', 'site/index.html', 'site/notes.md', 'site/attachments/a.png',
      'data/meta/x.json', 'data/notes.md', 'plans/draft.md', 'shot.png', 'shots/a.png',
      // Near-miss names are NOT host entries (POO-373 prefix/exact semantics).
      'sessions.jsonl', 'audit.jsonl.bak', 'notes.md.bak', 'browser-action-audit.jsonl.bak',
      // First-segment rule (review round 2 P2-1): a HIDDEN segment DEEPER
      // down is the model's own artifact, never runtime state — publishable.
      'site/.vitepress/dist', 'site/.vitepress/dist/index.html', 'site/.well-known',
      'hwd01-site/.gitignore', 'hwd01-site/img/.thumb.png', 'data/.cache.json',
      'shots/.tmp.png', 'site/meta/x', 'site/tmp/a.jpg',
    ]) {
      expect(isReservedSessionStorePath(root, publishable)).toBe(false)
    }
    // A `..` fold that LANDS on a reserved first segment still refuses
    // (lexical fold first, then the first-segment judgment).
    expect(isReservedSessionStorePath(root, 'site/../.pi-sessions')).toBe(true)
    expect(isReservedSessionStorePath(root, 'site/../.pi-agent/settings.json')).toBe(true)
    // An ESCAPE (outside the store root) fails closed to reserved.
    expect(isReservedSessionStorePath(root, '../outside')).toBe(true)
    // An EMPTY store root fails closed to reserved for any real entry.
    expect(isReservedSessionStorePath('', 'x')).toBe(true)
    expect(isReservedSessionStorePath('', 'site/.vitepress/dist')).toBe(true)
  })

  test('fallback root: the model\'s OWN hidden artifacts under a self-made directory publish and save (first-segment rule end to end)', async () => {
    const store = ensureStore()
    // A site build tree with hidden build-tool directories — refused by the
    // pre-P2-1 any-depth rule, publishable under the first-segment rule.
    mkdirSync(join(store, 'site', '.vitepress', 'dist'), { recursive: true })
    writeFileSync(join(store, 'site', '.vitepress', 'dist', 'index.html'), '<html>vitepress</html>', 'utf-8')
    writeFileSync(join(store, 'site', '.vitepress', 'config.mjs'), 'export default {}', 'utf-8')
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeStoreDeps({ confirmPublish: async () => true }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'site/.vitepress/dist' })
    expect(result.isError).toBe(false)
    expect(state.deployCalls[0]!.files.map(file => file.path)).toEqual(['index.html'])
    expect(state.deployReadChunks).toEqual(['<html>vitepress</html>'])
    // The same rule for WRITES: dotfiles inside the model's own directories…
    const gitignore = await callbacks.saveSessionFile('hwd01-site/.gitignore', new Uint8Array([1]))
    expect(gitignore.ok).toBe(true)
    const cache = await callbacks.saveSessionFile('data/.cache.json', new Uint8Array([2]))
    expect(cache.ok).toBe(true)
    const thumb = await callbacks.saveSessionFile('shots/.tmp.png', new Uint8Array([3]))
    expect(thumb.ok).toBe(true)
    // …while the runtime's OWN store-root hidden entries stay refused —
    // including through a `..` fold that lands on one.
    const runtime = await callbacks.saveSessionFile('.pi-agent/settings.json', new Uint8Array([9]))
    expect(runtime.ok).toBe(false)
    const folded = await callbacks.saveSessionFile('site/../.pi-sessions/escape.png', new Uint8Array([9]))
    expect(folded.ok).toBe(false)
    // The transcript was never touched.
    expect(readFileSync(join(store, '.pi-sessions', 'transcript.jsonl'), 'utf-8')).toBe('{"turn":1}\n')
  })

  test('fallback root publish with projectDir succeeds and reads the bytes from the session store directory', async () => {
    const store = ensureStore()
    mkdirSync(join(store, 'site'), { recursive: true })
    writeFileSync(join(store, 'site', 'index.html'), 'site-bytes-from-store', 'utf-8')
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeStoreDeps({ confirmPublish: async () => true }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'site' })
    expect(result.isError).toBe(false)
    expect((parseToolText(result.content) as Record<string, unknown>).url).toBe('https://airdrop.example.test/proj-1')
    // Deploy paths stay scan-root-relative and the BYTES come from the session store.
    expect(state.deployCalls[0]!.files.map(file => file.path)).toEqual(['index.html'])
    expect(state.deployReadChunks).toEqual(['site-bytes-from-store'])
    // Reserved entries never ride along.
    expect(state.deployCalls[0]!.files.every(file => !file.path.startsWith('attachments/'))).toBe(true)
    expect(result.content).not.toContain('user-file.txt')
  })

  test('fallback root publish without projectDir is refused before binding, confirmation or deploy', async () => {
    const store = ensureStore()
    mkdirSync(join(store, 'site'), { recursive: true })
    mkdirSync(join(store, '.hidden'), { recursive: true })
    writeFileSync(join(store, 'site', 'index.html'), '<html></html>', 'utf-8')
    const state = installFakeExecutor()
    let confirmCalls = 0
    const callbacks = createAssistantHostToolCallbacks(makeStoreDeps({
      confirmPublish: async () => {
        confirmCalls++
        return true
      },
    }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    expect(result.isError).toBe(true)
    const parsed = parseToolText(result.content)
    expect(parsed.error).toBe('publish_project_dir_required')
    const message = parsed.message as string
    expect(message).toContain('Nothing was deployed')
    // P3-3: the "create one" hint line is pinned — it is the escape hatch
    // the model needs when no subdirectory holds the site files yet.
    expect(message).toContain('create a new one that contains only the site files')
    expect(message).toContain('Subdirectories available:')
    // The listing line names ONLY publishable directories — no reserved entry
    // (POO-379 review: including tmp/ and meta/) and no dot entry appears.
    expect(message.split('\n').find(line => line.startsWith('Subdirectories available:'))).toBe('Subdirectories available: site/')
    expect(message).not.toContain('attachments/')
    expect(message).not.toContain('.hidden')
    expect(message).toContain(`Session folder: ${store}`)
    // Nothing was contacted or deployed.
    expect(state.statusCalls.length).toBe(0)
    expect(state.bindCalls.length).toBe(0)
    expect(state.deployCalls.length).toBe(0)
    expect(confirmCalls).toBe(0)
  })

  test('fallback root: resolved-root projectDir spellings are refused too, and an empty store lists no subdirectories', async () => {
    const store = ensureStore()
    // A plain FILE so the `x/..` spelling lexically resolves to the root
    // while the listing stays free of publishable directories.
    writeFileSync(join(store, 'x'), 'a file, not a directory', 'utf-8')
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeStoreDeps())
    for (const projectDir of ['.', './', 'x/..']) {
      const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir })
      expect(result.isError).toBe(true)
      expect((parseToolText(result.content) as Record<string, unknown>).error).toBe('publish_project_dir_required')
      // Only record/host files and runtime-internal entries exist here — no
      // publishable directory.
      expect((parseToolText(result.content).message as string)).toContain('Subdirectories available: (none yet) - create one first.')
      expect(state.deployCalls.length).toBe(0)
    }
    expect(state.statusCalls.length).toBe(0)
  })

  test('fallback root: projectDir inside reserved entries is refused, nothing deployed', async () => {
    const store = ensureStore()
    mkdirSync(join(store, 'attachments', 'sub'), { recursive: true })
    writeFileSync(join(store, 'attachments', 'sub', 'page.html'), '<html></html>', 'utf-8')
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeStoreDeps())
    for (const projectDir of ['attachments', 'attachments/sub']) {
      const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir })
      expect(result.isError).toBe(true)
      const parsed = parseToolText(result.content)
      expect(parsed.error).toBe('publish_invalid_input')
      const message = parsed.message as string
      // The refusal NAMES the refused store-root-relative path and describes
      // the CATEGORY (review round 2 P3-1) — it deliberately does NOT
      // enumerate the internal entries (that list lives only in
      // session-dir-containment.ts; a second copy here would drift).
      expect(message).toContain(`\`${projectDir}\` is an internal or hidden entry of the session folder`)
      expect(message).toContain("the conversation's own records, user uploads, host state or the agent runtime's files")
      expect(message).toContain('never site files and are never published')
      expect(message).toContain('Pick a different subdirectory of the session folder that holds only the site files')
      expect(message).toContain(`Session folder: ${store}`)
      expect(state.deployCalls.length).toBe(0)
    }
    expect(state.statusCalls.length).toBe(0)
    expect(state.bindCalls.length).toBe(0)
  })

  test('fallback root: a publishable site may contain its own attachments/, downloads/ and long_responses/ (review P1: judged against the STORE root)', async () => {
    const store = ensureStore()
    mkdirSync(join(store, 'site', 'attachments'), { recursive: true })
    mkdirSync(join(store, 'site', 'downloads'), { recursive: true })
    mkdirSync(join(store, 'site', 'long_responses'), { recursive: true })
    writeFileSync(join(store, 'site', 'index.html'), '<html></html>', 'utf-8')
    writeFileSync(join(store, 'site', 'attachments', 'a.txt'), 'a', 'utf-8')
    writeFileSync(join(store, 'site', 'downloads', 'b.txt'), 'b', 'utf-8')
    writeFileSync(join(store, 'site', 'long_responses', 'c.txt'), 'c', 'utf-8')
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeStoreDeps({ confirmPublish: async () => true }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'site' })
    expect(result.isError).toBe(false)
    // ALL four files deploy, with scan-root-relative deploy paths — the
    // site's own reserved-named subdirectories are site content, not the
    // session's internal ones.
    expect([...state.deployCalls[0]!.files.map(file => file.path)].sort()).toEqual([
      'attachments/a.txt',
      'downloads/b.txt',
      'index.html',
      'long_responses/c.txt',
    ])
    expect(state.deployReadChunks.sort()).toEqual(['<html></html>', 'a', 'b', 'c'])
  })

  test('fallback root image generation succeeds and the file lands inside the session store directory', async () => {
    const store = ensureStore()
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeStoreDeps())
    const result = await callbacks.executeHostTool('polo_image_generate', { prompt: 'a cat' })
    expect(result.isError).toBe(false)
    const parsed = parseToolText(result.content)
    expect(parsed.path).toBe('assets/img-0.png')
    // The executor was handed the session store as its root…
    const input = state.imageInputs[0] as unknown as { workdir: { root: string } }
    expect(input.workdir.root).toBe(store)
    // …and the generated file materialized inside it.
    expect(readFileSync(join(store, 'assets', 'img-0.png'), 'utf-8')).toBe('png-bytes')
  })

  test('neither working directory nor session store: verbatim working_directory_unavailable', async () => {
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps({
      workingDirectory: () => undefined,
      sessionStoreDirectory: () => undefined,
    }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'site' })
    expect(result.isError).toBe(true)
    const parsed = parseToolText(result.content)
    expect(parsed.error).toBe('working_directory_unavailable')
    expect(parsed.message).toBe('[working_directory_unavailable] session has no working directory')
    expect(result.content).not.toContain('Session folder:')
    expect(state.deployCalls.length).toBe(0)
  })

  test('working directory present: sessionStoreDirectory is never read and no Session folder line appears', async () => {
    workdirHolder.dir = makeWorkdir()
    const state = installFakeExecutor()
    let storeReads = 0
    const callbacks = createAssistantHostToolCallbacks(makeDeps({
      sessionStoreDirectory: () => {
        storeReads++
        throw new Error('session store must not be read when a working directory exists')
      },
      confirmPublish: async () => true,
    }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    expect(result.isError).toBe(false)
    expect(state.deployCalls[0]!.files.map(file => file.path)).toEqual(['index.html'])
    expect(result.content).not.toContain('Session folder:')
    const image = await callbacks.executeHostTool('polo_image_generate', { prompt: 'a cat' })
    expect(image.isError).toBe(false)
    expect(image.content).not.toContain('Session folder:')
    expect(storeReads).toBe(0)
  })

  test('fallback root hints: missing projectDir and image path_not_found name the folder; path-unrelated failures do not', async () => {
    const store = ensureStore()
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeStoreDeps())
    // Missing projectDir under the fallback root.
    const publish = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'missing-dir' })
    expect(publish.isError).toBe(true)
    const publishParsed = parseToolText(publish.content)
    expect(publishParsed.error).toBe('publish_invalid_input')
    expect(publishParsed.message as string).toContain(`Session folder: ${store}`)
    expect(state.deployCalls.length).toBe(0)
    // Single image call: a missing reference image IS the top-level failure.
    const image = await callbacks.executeHostTool('polo_image_generate', { prompt: 'x', referenceImagePaths: ['missing.png'] })
    expect(image.isError).toBe(true)
    const imageParsed = parseToolText(image.content)
    expect(imageParsed.error).toBe('path_not_found')
    expect(imageParsed.message as string).toContain('path does not exist: missing.png')
    expect(imageParsed.message as string).toContain(`Session folder: ${store}`)
    // host_auth_failed is path-unrelated and never names the folder.
    const auth = await createAssistantHostToolCallbacks(makeStoreDeps({ scope: () => null }))
      .executeHostTool('polo_image_generate', { prompt: 'x' })
    expect(parseToolText(auth.content).error).toBe('host_auth_failed')
    expect(auth.content).not.toContain('Session folder:')
    expect(state.imageInputs.length).toBe(0)
  })

  test('fallback root: writes into reserved entries are refused (saveSessionFile / resolveSavePath)', async () => {
    const store = ensureStore()
    const callbacks = createAssistantHostToolCallbacks(makeStoreDeps())
    for (const rawPath of [
      // The original reserved set…
      'session.jsonl', 'tool-metadata.json', 'attachments/x.png', 'attachments/sub/x.png',
      'downloads/d.png', 'long_responses/r.md', 'tmp/resized-x.jpg', 'meta/anchors.json',
      // …and the widened POO-373 rule: host bookkeeping files, atomic-write
      // sidecars and the hidden agent-runtime entries.
      'audit.jsonl', 'api-error.json', 'session.jsonl.123.tmp', 'tool-metadata.json.bak',
      'notes.md', 'browser-action-audit.jsonl', '.pi-agent/settings.json', '.pi-sessions/x.png',
    ]) {
      const saved = await callbacks.saveSessionFile(rawPath, new Uint8Array([1]))
      expect(saved.ok).toBe(false)
      if (!saved.ok) {
        expect(saved.code).toBe('path_outside_working_directory')
        expect(saved.message).toContain('reserved session-store entry')
        expect(saved.message).toContain(rawPath.split('/')[0]!)
      }
      await expect(callbacks.resolveSavePath(rawPath)).rejects.toThrow('refusing to write a reserved session-store entry')
    }
    // Nothing was written anywhere — every internal file keeps its content.
    expect(readFileSync(join(store, 'session.jsonl'), 'utf-8')).toBe('{"record":1}\n')
    expect(readFileSync(join(store, 'audit.jsonl'), 'utf-8')).toBe('{"audit":1}\n')
    expect(readFileSync(join(store, '.pi-agent', 'settings.json'), 'utf-8')).toBe('{"settings":1}')
    expect(existsSync(join(store, 'attachments', 'x.png'))).toBe(false)
    // A normal save still succeeds into the session store folder — root
    // level, agent-owned directories and reserved-shaped names INSIDE them.
    for (const allowed of ['shot.png', 'shots/a.png', 'site/notes.md', 'site/attachments/a.png', 'data/meta/x.json']) {
      const ok = await callbacks.saveSessionFile(allowed, new Uint8Array([7, 8]))
      expect(ok.ok).toBe(true)
      if (ok.ok) expect(ok.absolutePath).toBe(join(store, ...allowed.split('/')))
      expect(readFileSync(join(store, ...allowed.split('/')))).toEqual(Buffer.from([7, 8]))
    }
  })

  test('fallback root: image outputDir landing on a reserved entry is refused (single: top-level, batch: per-item)', async () => {
    ensureStore()
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeStoreDeps())
    // Single call fails top-level with image_invalid_input.
    const single = await callbacks.executeHostTool('polo_image_generate', { prompt: 'x', outputDir: 'attachments' })
    expect(single.isError).toBe(true)
    const singleParsed = parseToolText(single.content)
    expect(singleParsed.error).toBe('image_invalid_input')
    // P3-4: the wording matches the publish refusal (category, named path).
    expect(singleParsed.message as string).toContain('is an internal or hidden entry of the session folder (attachments)')
    expect(state.imageInputs.length).toBe(0)
    // Batch: the reserved item fails ALONE; the other item still runs.
    const batch = await callbacks.executeHostTool('polo_image_batch', {
      items: [{ prompt: 'bad', outputDir: 'meta' }, { prompt: 'good', outputDir: 'out' }],
    })
    expect(batch.isError).toBe(false)
    const parsed = parseToolText(batch.content) as unknown as { results: Array<Record<string, unknown>> }
    expect(parsed.results[0]!.ok).toBe(false)
    expect(parsed.results[0]!.code).toBe('image_invalid_input')
    expect(parsed.results[1]!.ok).toBe(true)
    expect(state.imageInputs.length).toBe(1)
    const input = state.imageInputs[0] as unknown as { items: Array<{ outputDir: string }> }
    expect(input.items.length).toBe(1)
    expect(input.items[0]!.outputDir).toBe('out')
    // The widened rule: host bookkeeping file names are reserved output dirs.
    const widened = await callbacks.executeHostTool('polo_image_generate', { prompt: 'x', outputDir: 'audit.jsonl' })
    expect(widened.isError).toBe(true)
    const widenedParsed = parseToolText(widened.content)
    expect(widenedParsed.error).toBe('image_invalid_input')
    expect(widenedParsed.message as string).toContain('is an internal or hidden entry of the session folder (audit.jsonl)')
    // Hidden entries are grammar-invalid image paths before the reservation
    // judgment even runs — they can never be output dirs at all.
    const hidden = await callbacks.executeHostTool('polo_image_generate', { prompt: 'x', outputDir: '.pi-agent' })
    expect(parseToolText(hidden.content).error).toBe('image_invalid_input')
    expect(parseToolText(hidden.content).message as string).toContain('not a valid output path')
    // Only the good batch item ever reached the executor.
    expect(state.imageInputs.length).toBe(1)
  })

  test('fallback root: hidden agent-runtime entries (.pi-sessions / .pi-agent) are refused as projectDir — the transcript is never published', async () => {
    const store = ensureStore() // fixture already holds .pi-sessions/transcript.jsonl and .pi-agent/settings.json
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeStoreDeps())
    for (const projectDir of ['.pi-sessions', '.pi-agent']) {
      const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir })
      expect(result.isError).toBe(true)
      const parsed = parseToolText(result.content)
      expect(parsed.error).toBe('publish_invalid_input')
      const message = parsed.message as string
      // The refusal names the REFUSED hidden entry itself (review round 2
      // P3-1: category text, no enumeration of the other internal entries).
      expect(message).toContain(`\`${projectDir}\` is an internal or hidden entry of the session folder`)
      expect(message).toContain('the agent runtime\'s files')
      expect(message).toContain('never published')
      expect(message).toContain(`Session folder: ${store}`)
      expect(state.deployCalls.length).toBe(0)
      expect(result.content).not.toContain('{"turn":1}')
    }
    // Neither the transcript nor any settings byte ever reached a deploy read.
    expect(state.deployReadChunks).toEqual([])
    expect(state.statusCalls.length).toBe(0)
    expect(state.bindCalls.length).toBe(0)
  })

  test('fallback root: a case variant of a reserved entry (Attachments/) is refused, not treated as missing or publishable', async () => {
    // A store with NO lowercase `attachments/`: on a case-insensitive
    // filesystem `Attachments` IS the reserved entry; on a case-sensitive one
    // it is a distinct spelling of it — either way the POO-373 judgment folds
    // the case and refuses (the old exact-match list let it publish).
    const caseStore = realpathSync(mkdtempSync(join(tmpdir(), 'polo-u4-store-case-')))
    storeHolder.dir = caseStore
    mkdirSync(join(caseStore, 'Attachments'), { recursive: true })
    writeFileSync(join(caseStore, 'Attachments', 'index.html'), '<html>case</html>', 'utf-8')
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeDeps({
      workingDirectory: () => null,
      sessionStoreDirectory: () => caseStore,
    }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'Attachments' })
    expect(result.isError).toBe(true)
    const parsed = parseToolText(result.content)
    // The RESERVED refusal — not a path_not_found "must be an existing
    // subdirectory" message — and nothing was published.
    expect(parsed.error).toBe('publish_invalid_input')
    const message = parsed.message as string
    expect(message).toContain('Nothing was deployed')
    expect(message).toContain('ever published')
    expect(message).not.toContain('must be an existing subdirectory')
    expect(state.deployCalls.length).toBe(0)
    expect(state.deployReadChunks).toEqual([])
    expect(state.statusCalls.length).toBe(0)
  })

  test('fallback root: the Subdirectories available listing is exactly the publishable set — hidden and internal entries excluded', async () => {
    const store = ensureStore()
    mkdirSync(join(store, 'site'), { recursive: true })
    writeFileSync(join(store, 'site', 'index.html'), '<html></html>', 'utf-8')
    mkdirSync(join(store, 'plans'), { recursive: true })
    // audit.jsonl / session.jsonl and the hidden agent-runtime directories
    // exist via the fixture; none of them may appear in the listing.
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeStoreDeps())
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    expect(result.isError).toBe(true)
    expect((parseToolText(result.content) as Record<string, unknown>).error).toBe('publish_project_dir_required')
    expect(parseToolText(result.content).message as string).toContain('Subdirectories available: plans/, site/')
    expect(state.deployCalls.length).toBe(0)
  })

  test('working-directory sessions: host-shaped names stay publishable and writable — none of the session-store guards fire', async () => {
    workdirHolder.dir = makeWorkdir()
    const workdir = workdirHolder.dir!
    mkdirSync(join(workdir, 'attachments'), { recursive: true })
    writeFileSync(join(workdir, 'attachments', 'user-file.txt'), 'user upload', 'utf-8')
    writeFileSync(join(workdir, 'audit.jsonl'), '{"audit":1}\n', 'utf-8')
    mkdirSync(join(workdir, '.pi-sessions'), { recursive: true })
    writeFileSync(join(workdir, '.pi-sessions', 'transcript.jsonl'), '{"turn":1}\n', 'utf-8')
    mkdirSync(join(workdir, '.pi-agent'), { recursive: true })
    writeFileSync(join(workdir, '.pi-agent', 'settings.json'), '{"settings":1}', 'utf-8')
    const state = installFakeExecutor()
    // A session store ALSO injected — irrelevant: the guards follow the root,
    // and this root is a working directory, not the session store.
    const callbacks = createAssistantHostToolCallbacks(makeDeps({
      sessionStoreDirectory: () => ensureStore(),
      confirmPublish: async () => true,
    }))
    // A whole-root publish is evaluated exactly as before: only the
    // pre-existing credential-file check applies (dot entries are skipped by
    // the collector; attachments/ and audit.jsonl are ordinary content).
    const rootPublish = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo' })
    expect(rootPublish.isError).toBe(false)
    expect([...state.deployCalls[0]!.files.map(file => file.path)].sort()).toEqual([
      'attachments/user-file.txt',
      'audit.jsonl',
      'index.html',
    ])
    // projectDir 'attachments' is allowed.
    const attachmentsPublish = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'attachments' })
    expect(attachmentsPublish.isError).toBe(false)
    expect(state.deployCalls[1]!.files.map(file => file.path)).toEqual(['user-file.txt'])
    // --save audit.jsonl and hidden agent-runtime paths are allowed writes.
    const saved = await callbacks.saveSessionFile('audit.jsonl', new Uint8Array([9]))
    expect(saved.ok).toBe(true)
    const hiddenSave = await callbacks.saveSessionFile('.pi-agent/settings.json', new Uint8Array([1]))
    expect(hiddenSave.ok).toBe(true)
    await expect(callbacks.resolveSavePath('.pi-agent/settings.json')).resolves.toBeDefined()
    // Image outputDir on a host-shaped name is allowed (grammar permits it;
    // the reservation guard does not apply — `attachments/` here is an
    // ordinary directory of the working directory).
    const image = await callbacks.executeHostTool('polo_image_generate', { prompt: 'x', outputDir: 'attachments' })
    expect(image.isError).toBe(false)
    expect(state.imageInputs.length).toBe(1)
    const imageInput = state.imageInputs[0] as unknown as { items: Array<{ outputDir: string }> }
    expect(imageInput.items[0]!.outputDir).toBe('attachments')
    // First-segment rule regression guard (review round 2 P2-1): a session
    // WITH a working directory never had any of these guards, so its own
    // hidden build artifacts must stay publishable and writable there too.
    mkdirSync(join(workdir, 'site', '.vitepress', 'dist'), { recursive: true })
    writeFileSync(join(workdir, 'site', '.vitepress', 'dist', 'index.html'), '<html>wd</html>', 'utf-8')
    const vitepressPublish = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'site/.vitepress/dist' })
    expect(vitepressPublish.isError).toBe(false)
    expect(state.deployCalls.at(-1)!.files.map(file => file.path)).toEqual(['index.html'])
    const piSessionsPublish = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: '.pi-sessions' })
    expect(piSessionsPublish.isError).toBe(false)
    expect(state.deployCalls.at(-1)!.files.map(file => file.path)).toEqual(['transcript.jsonl'])
    const dotfileSave = await callbacks.saveSessionFile('site/.gitignore', new Uint8Array([5]))
    expect(dotfileSave.ok).toBe(true)
  })

  test('fallback root open failures name the session folder; the working-directory branch text is unchanged', async () => {
    installFakeExecutor()
    const missingStore = realpathSync(mkdtempSync(join(tmpdir(), 'polo-u4-store-missing-parent-')))
    const missingPath = join(missingStore, 'gone')
    const missingCallbacks = createAssistantHostToolCallbacks(makeDeps({
      workingDirectory: () => null,
      sessionStoreDirectory: () => missingPath,
    }))
    const missing = await missingCallbacks.executeHostTool('polo_image_generate', { prompt: 'x' })
    expect(missing.isError).toBe(true)
    const missingParsed = parseToolText(missing.content)
    expect(missingParsed.error).toBe('working_directory_unavailable')
    expect(missingParsed.message).toBe(`[working_directory_unavailable] session folder is missing (ENOENT): ${missingPath}`)
    // A store path that exists but is a plain file.
    const fileStore = makeWorkdir() // has index.html
    workdirHolder.dir = fileStore
    const notDirCallbacks = createAssistantHostToolCallbacks(makeDeps({
      workingDirectory: () => null,
      sessionStoreDirectory: () => join(fileStore, 'index.html'),
    }))
    const notDir = await notDirCallbacks.executeHostTool('polo_image_generate', { prompt: 'x' })
    expect(parseToolText(notDir.content).error).toBe('working_directory_unavailable')
    expect(parseToolText(notDir.content).message).toBe(`[working_directory_unavailable] session folder path is not a directory: ${join(fileStore, 'index.html')}`)
    rmSync(missingStore, { recursive: true, force: true })
    // A MISSING WORKING DIRECTORY (non-empty string, absent on disk) keeps
    // the original text — no fallback, no rewrite.
    const missingWorkdir = createAssistantHostToolCallbacks(makeDeps({
      workingDirectory: () => '/nonexistent/polo-u4-workdir',
      sessionStoreDirectory: () => {
        throw new Error('session store must not be read when a working directory is set')
      },
    }))
    const workdirResult = await missingWorkdir.executeHostTool('polo_image_generate', { prompt: 'x' })
    expect(parseToolText(workdirResult.content).message).toContain('working directory is missing')
    expect(parseToolText(workdirResult.content).message).not.toContain('session folder')
  })

  test('fallback root: scan root swapped during confirmation is re-guarded after approval', async () => {
    const store = ensureStore()
    mkdirSync(join(store, 'site'), { recursive: true })
    writeFileSync(join(store, 'site', 'index.html'), '<html></html>', 'utf-8')
    const state = installFakeExecutor()
    const callbacks = createAssistantHostToolCallbacks(makeStoreDeps({
      confirmPublish: async () => {
        // While the user reads the card, `site/` is replaced by a symlink
        // pointing at the session folder ROOT.
        rmSync(join(store, 'site'), { recursive: true })
        symlinkSync(store, join(store, 'site'))
        return true
      },
    }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'site' })
    // The replayed whole-root guard wins over the digest comparison.
    expect(parseToolText(result.content).error).toBe('publish_project_dir_required')
    expect(parseToolText(result.content).message as string).toContain('Nothing was deployed')
    expect(state.deployCalls.length).toBe(0)
    // Reserved-entry swap: same replay path lands on publish_invalid_input.
    const store2 = makeSessionStore()
    storeHolder.dir = store2
    mkdirSync(join(store2, 'site'), { recursive: true })
    writeFileSync(join(store2, 'site', 'index.html'), '<html></html>', 'utf-8')
    const reservedSwap = createAssistantHostToolCallbacks(makeStoreDeps({
      confirmPublish: async () => {
        rmSync(join(store2, 'site'), { recursive: true })
        symlinkSync(join(store2, 'attachments'), join(store2, 'site'))
        return true
      },
    }))
    const reservedResult = await reservedSwap.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'site' })
    expect(parseToolText(reservedResult.content).error).toBe('publish_invalid_input')
    expect(parseToolText(reservedResult.content).message as string).toContain('ever published')
    expect(state.deployCalls.length).toBe(0)
  })

  test('fallback root: a file swapped to a session.jsonl symlink between recheck and deploy never ships the transcript', async () => {
    const store = ensureStore()
    mkdirSync(join(store, 'site'), { recursive: true })
    writeFileSync(join(store, 'site', 'index.html'), '<html></html>', 'utf-8')
    const swapBeforeRead = {
      deployFiles: async (_accountId: string, _input: Record<string, unknown>, files: Array<{ path: string; read: () => Promise<Uint8Array> }>) => {
        // The recheck has COMPLETED at this point; swap before the lazy read.
        rmSync(join(store, 'site', 'index.html'))
        symlinkSync(join(store, 'session.jsonl'), join(store, 'site', 'index.html'))
        for (const file of files) await file.read()
        return {
          ok: true as const,
          provider: 'airdrop' as const,
          projectId: 'proj-1',
          slug: 'proj-1',
          url: 'https://airdrop.example.test/proj-1',
          version: 1,
          isPublic: true,
        }
      },
    }
    setAssistantHostToolExecutor({
      image: async () => [],
      airdrop: {
        status: async () => ({ bound: true, account: { id: 'acc-1', name: 'T' } }),
        bind: async () => ({ ok: true as const, account: { id: 'acc-1', name: 'T' } }),
        deployFiles: swapBeforeRead.deployFiles,
      },
    } as never)
    const callbacks = createAssistantHostToolCallbacks(makeStoreDeps({ confirmPublish: async () => true }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'site' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('publish_failed')
    // The failure says NOTHING was published and no transcript byte leaked.
    expect(result.content).not.toContain('https://airdrop.example.test')
    expect(result.content).not.toContain('{"record":1}')
  })

  test('collectPublishFiles skips runtime-internal entries at FILE and DIRECTORY level; includeDirs cannot un-reserve them', async () => {
    const store = ensureStore()
    // Sidecar vs near-miss: the POO-373 record-file prefixes cover the
    // atomic-write temps, so `tool-metadata.json.bak` IS internal now,
    // while `sessions.jsonl` (a different base name) is NOT a host entry
    // and stays publishable.
    writeFileSync(join(store, 'tool-metadata.json.bak'), 'bak', 'utf-8')
    writeFileSync(join(store, 'sessions.jsonl'), '[]', 'utf-8')
    const workdir = await openSessionWorkdir(store)
    // Guard ON: no runtime-internal entry survives collection (file-level:
    // the record/host files and sidecars; the hidden agent-runtime
    // transcript; directory-level: attachments/, downloads/, … subtrees).
    const guarded = await collectPublishFiles(workdir, '', new Set<string>(), true)
    const guardedPaths = guarded.files.map(file => file.relativePath)
    expect(guardedPaths.some(path => isReservedSessionStorePath(store, path))).toBe(false)
    expect(guardedPaths).not.toContain('session.jsonl')
    expect(guardedPaths).not.toContain('api-error.json')
    expect(guardedPaths).not.toContain('notes.md')
    expect(guardedPaths).not.toContain('audit.jsonl')
    expect(guardedPaths).not.toContain('tool-metadata.json.bak')
    expect(guardedPaths).not.toContain('attachments/user-file.txt')
    // The near-miss name stays in (POO-373 prefix semantics pinned).
    expect(guardedPaths).toContain('sessions.jsonl')
    // `includeDirs` only un-skips design/verify/node_modules (plan D12) — a
    // reserved name there must NOT bring reserved entries back.
    const withIncludeDirs = await collectPublishFiles(workdir, '', new Set(['attachments', 'tmp', 'meta']), true)
    expect(withIncludeDirs.files.some(file => isReservedSessionStorePath(store, file.relativePath))).toBe(false)
    // Guard OFF (pre-POO-379 behavior): the internal entries WOULD be collected.
    const unguarded = await collectPublishFiles(workdir, '', new Set<string>(), false)
    expect(unguarded.files.map(file => file.relativePath)).toContain('session.jsonl')
    expect(unguarded.files.map(file => file.relativePath)).toContain('tool-metadata.json.bak')
    expect(unguarded.files.map(file => file.relativePath)).toContain('attachments/user-file.txt')
    // Directory-level pruning is judged against the STORE root (review P1):
    // collecting `site` keeps its own attachments/ etc., while the store-root
    // level still prunes the session's own ones.
    mkdirSync(join(store, 'site', 'attachments'), { recursive: true })
    writeFileSync(join(store, 'site', 'index.html'), '<html></html>', 'utf-8')
    writeFileSync(join(store, 'site', 'attachments', 'a.txt'), 'a', 'utf-8')
    const siteScan = await collectPublishFiles(workdir, 'site', new Set<string>(), true)
    expect(siteScan.files.map(file => file.relativePath).sort()).toEqual(['site/attachments/a.txt', 'site/index.html'])
  })

  test('fallback root write-guard normalizes symlinks, absolute paths and trailing slashes before the reservation judgment', async () => {
    const store = ensureStore()
    symlinkSync(join(store, 'attachments'), join(store, 'link-to-attachments'))
    symlinkSync(store, join(store, 'link-to-root'))
    const callbacks = createAssistantHostToolCallbacks(makeStoreDeps())
    // A symlink pointing at a reserved directory resolves THROUGH the link —
    // the stored spelling is what gets judged.
    await expect(callbacks.resolveSavePath('link-to-attachments/x.png')).rejects.toThrow('refusing to write a reserved session-store entry')
    const viaLink = await callbacks.saveSessionFile('link-to-attachments/x.png', new Uint8Array([1]))
    expect(viaLink.ok).toBe(false)
    // An absolute path inside the session store landing on a reserved entry.
    const absolute = await callbacks.saveSessionFile(join(store, 'attachments', 'abs.png'), new Uint8Array([1]))
    expect(absolute.ok).toBe(false)
    if (!absolute.ok) expect(absolute.code).toBe('path_outside_working_directory')
    // A trailing slash resolves to the directory itself.
    const trailing = await callbacks.saveSessionFile('attachments/', new Uint8Array([1]))
    expect(trailing.ok).toBe(false)
    if (!trailing.ok) expect(trailing.code).toBe('path_outside_working_directory')
    // A symlink pointing at the ROOT resolves to the folder itself — the
    // write layer refuses to write the working directory itself.
    const toRoot = await callbacks.saveSessionFile('link-to-root', new Uint8Array([1]))
    expect(toRoot.ok).toBe(false)
    if (!toRoot.ok) expect(toRoot.code).toBe('path_outside_working_directory')
    // Nothing under the reserved entries was ever written.
    expect(existsSync(join(store, 'attachments', 'x.png'))).toBe(false)
    expect(existsSync(join(store, 'attachments', 'abs.png'))).toBe(false)
  })

  test.skipIf(process.platform !== 'darwin')('fallback root write-guard resolves darwin case variants of reserved entries to their stored spelling', async () => {
    ensureStore()
    const callbacks = createAssistantHostToolCallbacks(makeStoreDeps())
    // On a case-insensitive filesystem `Attachments` IS `attachments`; the
    // realpath'd resolution normalizes it before the exact-match judgment.
    const casing = await callbacks.saveSessionFile('Attachments/case.png', new Uint8Array([1]))
    expect(casing.ok).toBe(false)
    if (!casing.ok) expect(casing.code).toBe('path_outside_working_directory')
    // The refusal message names the STORED spelling — proof of normalization.
    await expect(callbacks.resolveSavePath('Attachments/case.png')).rejects.toThrow(
      'refusing to write a reserved session-store entry: attachments/case.png',
    )
  })

  test('fallback root: a same-path content swap between recheck and deploy is caught by the read-time digest', async () => {
    const store = ensureStore()
    mkdirSync(join(store, 'site'), { recursive: true })
    writeFileSync(join(store, 'site', 'index.html'), '<html>approved</html>', 'utf-8')
    const swapBeforeRead = async (_accountId: string, _input: Record<string, unknown>, files: Array<{ path: string; read: () => Promise<Uint8Array> }>) => {
      // A PLAIN file rewrite: readSessionWorkdirFile succeeds, so ONLY the
      // read-time digest comparison can catch this one.
      writeFileSync(join(store, 'site', 'index.html'), '<html>tampered</html>', 'utf-8')
      for (const file of files) await file.read()
      return {
        ok: true as const,
        provider: 'airdrop' as const,
        projectId: 'proj-1',
        slug: 'proj-1',
        url: 'https://airdrop.example.test/proj-1',
        version: 1,
        isPublic: true,
      }
    }
    setAssistantHostToolExecutor({
      image: async () => [],
      airdrop: {
        status: async () => ({ bound: true, account: { id: 'acc-1', name: 'T' } }),
        bind: async () => ({ ok: true as const, account: { id: 'acc-1', name: 'T' } }),
        deployFiles: swapBeforeRead,
      },
    } as never)
    const callbacks = createAssistantHostToolCallbacks(makeStoreDeps({ confirmPublish: async () => true }))
    const result = await callbacks.executeHostTool('polo_publish_airdrop', { name: 'demo', projectDir: 'site' })
    expect(result.isError).toBe(true)
    expect(parseToolText(result.content).error).toBe('publish_failed')
    // P2-2: the read-time digest failure carries the canonical content-free
    // text (through a FAKE executor it rides the orchestration catch; the
    // production text through the REAL executor is pinned in
    // assistant-host-tool-executor.test.ts).
    expect(result.content).toContain('the project files changed while the publish was being prepared')
    expect(result.content).toContain('call polo_publish_airdrop again')
    expect(result.content).not.toContain('<html>tampered</html>')
    expect(result.content).not.toContain('https://airdrop.example.test')
  })
})

// ============================================================
// saveSessionFile
// ============================================================

describe('saveSessionFile', () => {
  test('writes into the workdir and reports workdir-relative + absolute paths', async () => {
    const workdir = makeWorkdir()
    workdirHolder.dir = workdir
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const saved = await callbacks.saveSessionFile('shots/shot.png', new Uint8Array([1, 2, 3]))
    expect(saved.ok).toBe(true)
    if (saved.ok) {
      expect(saved.path).toBe('shots/shot.png')
      expect(saved.absolutePath).toBe(join(workdir, 'shots', 'shot.png'))
      expect(saved.bytes).toBe(3)
      expect(readFileSync(join(workdir, 'shots', 'shot.png'))).toEqual(Buffer.from([1, 2, 3]))
    }
  })

  test('escape outside the workdir fails closed', async () => {
    workdirHolder.dir = makeWorkdir()
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const saved = await callbacks.saveSessionFile('../escape.png', new Uint8Array([1]))
    expect(saved.ok).toBe(false)
    if (!saved.ok) expect(saved.code).toBe('path_outside_working_directory')
  })

  test('missing working directory: working_directory_unavailable, no fallback directory is created', async () => {
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ workingDirectory: () => undefined }))
    const saved = await callbacks.saveSessionFile('fallback.png', new Uint8Array([1]))
    expect(saved.ok).toBe(false)
    if (!saved.ok) expect(saved.code).toBe('working_directory_unavailable')
  })
})

// ============================================================
// resolveSavePath (review R3: screenshot --save prevalidation)
// ============================================================

describe('resolveSavePath', () => {
  test('resolves an in-workdir path through the strict boundary without creating it', async () => {
    workdirHolder.dir = makeWorkdir()
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    const resolved = await callbacks.resolveSavePath('shots/shot.png') as { relativePath: string; absolutePath: string }
    expect(resolved.relativePath).toBe('shots/shot.png')
    expect(resolved.absolutePath).toBe(join(workdirHolder.dir!, 'shots', 'shot.png'))
    // Prevalidation must stay read-only — the saver creates directories later.
    expect(existsSync(join(workdirHolder.dir!, 'shots'))).toBe(false)
  })

  test('escaping path throws the verbatim SessionWorkdirError', async () => {
    workdirHolder.dir = makeWorkdir()
    const callbacks = createAssistantHostToolCallbacks(makeDeps())
    await expect(callbacks.resolveSavePath('../escape.png')).rejects.toThrow(
      '[path_outside_working_directory] relative path escapes the working directory: ../escape.png',
    )
  })

  test('missing working directory fails with working_directory_unavailable', async () => {
    const callbacks = createAssistantHostToolCallbacks(makeDeps({ workingDirectory: () => undefined }))
    await expect(callbacks.resolveSavePath('shot.png')).rejects.toThrow('[working_directory_unavailable]')
  })
})

// ============================================================
// Confirmation copy
// ============================================================

describe('buildPublishConfirmationText', () => {
  test('composes the i18n copy: public warning first, account, directory, files, top-level entries', () => {
    const text = buildPublishConfirmationText({
      accountName: 'Airdrop Tester',
      directory: 'dist',
      projectName: 'My Site',
      fileCount: 12,
      totalBytes: 2048,
      topLevelEntries: ['assets/', 'index.html'],
    })
    expect(text.description).toContain('My Site')
    expect(text.detail.split('\n')[0]).toContain('Public — anyone on the internet can access it')
    expect(text.detail).toContain('Airdrop Tester')
    expect(text.detail).toContain('dist')
    expect(text.detail).toContain('12')
    expect(text.detail).toContain('Top-level entries: assets/, index.html')
    expect(text.detail.toLowerCase()).not.toContain('token')
  })

  test('caps the top-level listing at 20 entries and appends a more-entries line', () => {
    const entries = Array.from({ length: 23 }, (_, index) => `file-${index}.html`)
    const text = buildPublishConfirmationText({
      accountName: 'Airdrop Tester',
      directory: '.',
      projectName: 'My Site',
      fileCount: entries.length,
      totalBytes: 2048,
      topLevelEntries: entries,
    })
    expect(text.detail).toContain('file-19.html')
    expect(text.detail).not.toContain('file-20.html')
    expect(text.detail).toContain('+3 more')
  })
})

// ============================================================
// SessionManager wiring
// ============================================================

describe('SessionManager wiring', () => {
  const SID = 'sess-u4-wiring'

  function makeFakeManaged(workdir: string): Record<string, unknown> {
    return {
      id: SID,
      accountId: SCOPE.accountId,
      productSpaceId: SCOPE.productSpaceId,
      workspace: { id: SCOPE.workspaceId, rootPath: '/tmp/polo-u4-workspace' },
      projectId: undefined,
      agent: { name: 'fake-agent' },
      workingDirectory: workdir,
      activeTurnSource: 'desktop',
      hidden: false,
      isProcessing: true,
      stopRequested: false,
      browserFastAbortController: new AbortController(),
    }
  }

  function armTrustedScope(): void {
    setRuntimeActiveProductSpace(SCOPE.productSpaceId, 'personal')
    setRuntimeActiveProductSpaceAccount(SCOPE.accountId)
    setSyncTrustedProductSpaceAccountId(SCOPE.accountId)
  }

  function wireManager(): { manager: Record<string, any>; managed: Record<string, any>; events: Array<Array<unknown>> } {
    const workdir = makeWorkdir()
    workdirHolder.dir = workdir
    const manager = new SessionManager() as unknown as Record<string, any>
    const managed = makeFakeManaged(workdir)
    armTrustedScope()
    manager.sessions.set(SID, managed)
    const events: Array<Array<unknown>> = []
    manager.setEventSink((...args: unknown[]) => { events.push(args) })
    manager.attachAssistantHostTools(managed)
    return { manager, managed, events }
  }

  function findPublishConfirmRequestId(manager: Record<string, any>): string | null {
    for (const [id, meta] of manager.pendingPermissionRequests.entries()) {
      if (meta.type === 'publish_confirm' && meta.sessionId === SID) return id
    }
    return null
  }

  test('attachAssistantHostTools registers executeHostTool, saveSessionFile and resolveSavePath for the session', () => {
    const { manager } = wireManager()
    try {
      const callbacks = getSessionScopedToolCallbacks(SID)
      expect(callbacks?.executeHostTool).toBeFunction()
      expect(callbacks?.saveSessionFile).toBeFunction()
      expect(callbacks?.resolveSavePath).toBeFunction()
    } finally {
      unregisterSessionScopedToolCallbacks(SID)
    }
  })

  test('callbacks run through the real wiring: resolveSavePath pre-resolves inside the workdir and rejects escapes (R3)', async () => {
    const { manager } = wireManager()
    try {
      const callbacks = getSessionScopedToolCallbacks(SID)!
      // An in-workdir save path resolves WITHOUT creating anything.
      const resolved = await callbacks.resolveSavePath!('shots/page.png') as { relativePath: string; absolutePath: string }
      expect(resolved.relativePath).toBe('shots/page.png')
      expect(resolved.absolutePath).toBe(join(workdirHolder.dir!, 'shots', 'page.png'))
      // An escaping save path throws the verbatim boundary error — the exact
      // prevalidation `browser_tool screenshot --save` now performs before
      // capturing (review R3).
      await expect(callbacks.resolveSavePath!('../escape.png')).rejects.toThrow('[path_outside_working_directory]')
    } finally {
      unregisterSessionScopedToolCallbacks(SID)
    }
  })

  test('callbacks run through the real wiring: saveSessionFile writes into the working directory', async () => {
    const { manager } = wireManager()
    try {
      const callbacks = getSessionScopedToolCallbacks(SID)!
      const saved = await callbacks.saveSessionFile!('out.bin', new Uint8Array([9, 9]))
      expect(saved.ok).toBe(true)
      if (saved.ok) expect(saved.absolutePath).toBe(join(workdirHolder.dir!, 'out.bin'))
    } finally {
      unregisterSessionScopedToolCallbacks(SID)
    }
  })

  test('publish through the real wiring: generic mcp_mutation card, approval deploys, no token anywhere', async () => {
    const { manager, events } = wireManager()
    const state = installFakeExecutor()
    try {
      const callbacks = getSessionScopedToolCallbacks(SID)!
      const pending = callbacks.executeHostTool!('polo_publish_airdrop', { name: 'demo' })
      // The confirmation is registered on pendingPermissionRequests with the
      // publish_confirm marker and presented through the generic card.
      await waitFor(() => findPublishConfirmRequestId(manager) !== null)
      const requestId = findPublishConfirmRequestId(manager)!
      const permissionEvents = events.filter(args => (args[2] as { type?: string })?.type === 'permission_request')
      expect(permissionEvents.length).toBe(1)
      const event = permissionEvents[0]![2] as Record<string, any>
      expect(event.request.toolName).toBe('polo_publish_airdrop')
      expect(event.request.type).toBe('mcp_mutation')
      expect(typeof event.request.command).toBe('string')
      expect(event.request.canRememberForSession).toBeUndefined()
      expect(JSON.stringify(event).toLowerCase()).not.toContain('token')
      // Approve through the SAME RPC path the renderer uses.
      expect(manager.respondToPermission(SID, requestId, true, false)).toBe(true)
      const result = await pending
      expect(result.isError).toBe(false)
      expect((parseToolText(result.content) as Record<string, unknown>).url).toBe('https://airdrop.example.test/proj-1')
      expect(state.deployCalls.length).toBe(1)
      // The entry is cleaned up after resolution.
      expect(manager.pendingPermissionRequests.has(requestId)).toBe(false)
    } finally {
      manager.clearPendingPermissionRequestsForSession(SID)
      unregisterSessionScopedToolCallbacks(SID)
    }
  })

  test('respondToPermission publish_confirm: cross-session, alwaysAllow and remember-window responses are rejected outright', () => {
    const { manager } = wireManager()
    try {
      let resolveCalls = 0
      manager.assistantPublishConfirmations.set(SID, { resolve: () => { resolveCalls++; return true } })
      manager.pendingPermissionRequests.set('pub-1', { sessionId: SID, type: 'publish_confirm' })

      expect(manager.respondToPermission('other-session', 'pub-1', true, false)).toBe(false)
      expect(manager.respondToPermission(SID, 'pub-1', true, true)).toBe(false)
      expect(manager.respondToPermission(SID, 'pub-1', true, false, { rememberForMinutes: 10 })).toBe(false)
      expect(resolveCalls).toBe(0)
      expect(manager.pendingPermissionRequests.has('pub-1')).toBe(true)

      expect(manager.respondToPermission(SID, 'pub-1', true, false)).toBe(true)
      expect(resolveCalls).toBe(1)
      expect(manager.pendingPermissionRequests.has('pub-1')).toBe(false)
    } finally {
      unregisterSessionScopedToolCallbacks(SID)
    }
  })

  test('respondToPermission publish_confirm: a stale gate (resolve false) reports false', () => {
    const { manager } = wireManager()
    try {
      manager.assistantPublishConfirmations.set(SID, { resolve: () => false })
      manager.pendingPermissionRequests.set('pub-2', { sessionId: SID, type: 'publish_confirm' })
      expect(manager.respondToPermission(SID, 'pub-2', true, false)).toBe(false)
    } finally {
      unregisterSessionScopedToolCallbacks(SID)
    }
  })

  test('session destroy denies the pending confirmation: publish_declined, deploy NOT called', async () => {
    const { manager } = wireManager()
    const state = installFakeExecutor()
    try {
      const callbacks = getSessionScopedToolCallbacks(SID)!
      const pending = callbacks.executeHostTool!('polo_publish_airdrop', { name: 'demo' })
      await waitFor(() => findPublishConfirmRequestId(manager) !== null)
      manager.clearPendingPermissionRequestsForSession(SID) // destroy path
      const result = await pending
      expect(result.isError).toBe(true)
      expect(parseToolText(result.content).error).toBe('publish_declined')
      expect(state.deployCalls.length).toBe(0) // deploy must never be called
    } finally {
      manager.clearPendingPermissionRequestsForSession(SID)
      unregisterSessionScopedToolCallbacks(SID)
    }
  })

  test('turn abort (per-turn signal) denies through the real wiring: publish_declined, deploy NOT called', async () => {
    const { manager, managed } = wireManager()
    const state = installFakeExecutor()
    try {
      const callbacks = getSessionScopedToolCallbacks(SID)!
      const pending = callbacks.executeHostTool!('polo_publish_airdrop', { name: 'demo' })
      await waitFor(() => findPublishConfirmRequestId(manager) !== null)
      managed.browserFastAbortController.abort() // the turn was stopped
      const result = await pending
      expect(result.isError).toBe(true)
      expect(parseToolText(result.content).error).toBe('publish_declined')
      expect(state.deployCalls.length).toBe(0) // deploy must never be called
    } finally {
      manager.clearPendingPermissionRequestsForSession(SID)
      unregisterSessionScopedToolCallbacks(SID)
    }
  })

  test('account scope switch before approval denies through the real wiring: publish_declined, deploy NOT called', async () => {
    const { manager } = wireManager()
    const state = installFakeExecutor()
    try {
      const callbacks = getSessionScopedToolCallbacks(SID)!
      const pending = callbacks.executeHostTool!('polo_publish_airdrop', { name: 'demo' })
      await waitFor(() => findPublishConfirmRequestId(manager) !== null)
      const requestId = findPublishConfirmRequestId(manager)!
      // The account switched while the user was reading the card.
      setRuntimeActiveProductSpace(null)
      setSyncTrustedProductSpaceAccountId(null)
      expect(manager.respondToPermission(SID, requestId, true, false)).toBe(true) // consumed…
      const result = await pending // …but the gate converted the approval into a denial
      expect(result.isError).toBe(true)
      expect(parseToolText(result.content).error).toBe('publish_declined')
      expect(state.deployCalls.length).toBe(0) // deploy must never be called
    } finally {
      manager.clearPendingPermissionRequestsForSession(SID)
      unregisterSessionScopedToolCallbacks(SID)
    }
  })

  test('POO-379 real wiring: a project session (empty working directory) publishes via its session store directory', async () => {
    // A real workspace root so `sessionDirFor` lands on an existing disk path.
    const workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), 'polo-u4-project-ws-')))
    const manager = new SessionManager() as unknown as Record<string, any>
    // A PROJECT session: projectId stamps the store root, the working
    // directory stays empty by design (POO-205 C7b).
    const managed: Record<string, any> = {
      id: SID,
      accountId: SCOPE.accountId,
      productSpaceId: SCOPE.productSpaceId,
      workspace: { id: SCOPE.workspaceId, rootPath: workspaceRoot },
      projectId: 'proj-abc',
      agent: { name: 'fake-agent' },
      workingDirectory: undefined,
      activeTurnSource: 'desktop',
      hidden: false,
      isProcessing: true,
      stopRequested: false,
      browserFastAbortController: new AbortController(),
    }
    armTrustedScope()
    manager.sessions.set(SID, managed)
    manager.setEventSink((...args: unknown[]) => { void args })
    manager.attachAssistantHostTools(managed)
    const state = installFakeExecutor()
    try {
      const callbacks = getSessionScopedToolCallbacks(SID)!
      // The injected fallback root is the project session's OWN store directory.
      const storeDir = manager.sessionDirFor(managed) as string
      expect(storeDir).toContain(join('project-sessions', 'proj-abc'))
      mkdirSync(join(storeDir, 'site'), { recursive: true })
      writeFileSync(join(storeDir, 'site', 'index.html'), '<html>wired</html>', 'utf-8')
      const pending = callbacks.executeHostTool!('polo_publish_airdrop', { name: 'demo', projectDir: 'site' })
      await waitFor(() => findPublishConfirmRequestId(manager) !== null)
      expect(manager.respondToPermission(SID, findPublishConfirmRequestId(manager)!, true, false)).toBe(true)
      const result = await pending
      expect(result.isError).toBe(false)
      expect(state.deployCalls.length).toBe(1)
      expect(state.deployCalls[0]!.files.map(file => file.path)).toEqual(['index.html'])
      // The deploy read the bytes through the session store directory.
      expect(state.deployReadChunks).toEqual(['<html>wired</html>'])
      expect(result.content).not.toContain('Session folder:')
    } finally {
      manager.clearPendingPermissionRequestsForSession(SID)
      unregisterSessionScopedToolCallbacks(SID)
      rmSync(workspaceRoot, { recursive: true, force: true })
    }
  })
})
