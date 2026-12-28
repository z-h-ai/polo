import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AuthStorage,
  createAgentSession,
  ModelRegistry,
  SessionManager,
  SettingsManager,
} from '@mariozechner/pi-coding-agent'
import { createAssistantMessageEventStream } from '@mariozechner/pi-ai'
import { createPoloRetrySettingsManager, POLO_CONVERSATION_RETRY_SETTINGS, POLO_PROVIDER_MAX_RETRIES } from '../retry-policy.ts'
import { readFileSync as readSource } from 'node:fs'

const SESSION_SERVER_SOURCE = readSource(join(import.meta.dir, '..', 'session-server.ts'), 'utf-8')

const PROBE_MODEL = {
  id: 'probe-model',
  name: 'Probe',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200000,
  maxTokens: 8192,
}

/**
 * Real-SDK fixture in the PRODUCTION shape: NO resourceLoader, so
 * createAgentSession builds its own DefaultResourceLoader and reload()s the
 * settings manager BEFORE the session exists (the exact step that used to
 * wipe applyOverrides). `after` drives the two setter paths: queryLlm's
 * setModel (still production, ephemeral sessions) and the compaction setter
 * (set_auto_compaction left the production spawn sequence in POO-479 unit 2
 * — kept here as a defensive check of the setter-driven save path).
 */
async function createRealSession(after: 'none' | 'compaction' | 'setModel') {
  const root = mkdtempSync(join(tmpdir(), 'pi-retry-real-'))
  const cwd = join(root, 'workspace')
  const agentDir = join(root, 'agent')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  const settingsManager = createPoloRetrySettingsManager(cwd, agentDir, () => model)
  const authStorage = AuthStorage.inMemory()
  const modelRegistry = ModelRegistry.create(authStorage, join(agentDir, 'models.json'))
  modelRegistry.registerProvider('probe', {
    baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', apiKey: 'probe-key',
    models: [PROBE_MODEL],
  })
  const model = modelRegistry.find('probe', 'probe-model')!
  const { session } = await createAgentSession({
    cwd, agentDir, authStorage, modelRegistry, tools: [], noTools: 'all',
    sessionManager: SessionManager.inMemory(cwd), settingsManager, model,
  } as never)
  if (after === 'compaction') session.setAutoCompactionEnabled(true)
  if (after === 'setModel') await session.setModel(model)
  return {
    session,
    settingsManager,
    async cleanup() {
      session.dispose()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

describe('POO-439 model-call retry convergence', () => {
  let tmpRoot: string
  const makeDirs = () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'pi-retry-policy-'))
    const cwd = join(tmpRoot, 'workspace')
    const agentDir = join(tmpRoot, 'agent')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(agentDir, { recursive: true })
    return { cwd, agentDir }
  }
  afterEach(() => { if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true }) })

  it('documents the stacking that exists WITHOUT the pinned policy (the multiplication)', () => {
    // What createAgentSession does today when Polo passes no settingsManager:
    // the implicit SettingsManager.create(cwd, agentDir) loads SDK defaults —
    // the conversation layer auto-continues up to 3 times (2s→4s→8s), and
    // the provider-level maxRetries stays unset, so pi-ai omits maxRetries
    // from the request options and the provider SDK retries with ITS default
    // (2). One transient failure therefore generated up to
    // (1+3)×(1+2)=12 model HTTP requests — and every one of them opened a
    // NEW billing admission (assistant-billing runIds are per HTTP request).
    const { cwd, agentDir } = makeDirs()
    const implicit = SettingsManager.create(cwd, agentDir)
    const retry = implicit.getRetrySettings()
    expect(retry.enabled).toBe(true)
    expect(retry.maxRetries).toBe(3)
    expect(retry.baseDelayMs).toBe(2000)
    expect(implicit.getProviderRetrySettings().maxRetries).toBeUndefined()
  })

  it('the pinned policy: conversation layer OFF, model-call layer at most 2 SDK retries', () => {
    const { cwd, agentDir } = makeDirs()
    const manager = createPoloRetrySettingsManager(cwd, agentDir)
    expect(manager.getRetrySettings()).toEqual(POLO_CONVERSATION_RETRY_SETTINGS)
    expect(manager.getRetrySettings()).toEqual({ enabled: false, maxRetries: 2, baseDelayMs: 500 })
    expect(manager.getProviderRetrySettings().maxRetries).toBe(POLO_PROVIDER_MAX_RETRIES)
    // Non-pinned provider fields stay the user's (default 60s cap here).
    expect(manager.getProviderRetrySettings().maxRetryDelayMs).toBe(60000)
  })

  it('the pins survive reload() and setter-driven save() (the applyOverrides failure mode)', () => {
    const { cwd, agentDir } = makeDirs()
    const manager = createPoloRetrySettingsManager(cwd, agentDir)
    // Both paths that recomputed the old merged view out from under the
    // policy: an explicit reload (createAgentSession does one internally) and
    // a setter that saves (set_auto_compaction used to ride every spawn;
    // POO-479 unit 2 removed it, but any setter-driven save must stay safe).
    return (async () => {
      await manager.reload()
      expect(manager.getRetrySettings()).toEqual({ enabled: false, maxRetries: 2, baseDelayMs: 500 })
      expect(manager.getProviderRetrySettings().maxRetries).toBe(2)
      manager.setCompactionEnabled(true)
      manager.save()
      expect(manager.getRetrySettings()).toEqual({ enabled: false, maxRetries: 2, baseDelayMs: 500 })
      expect(manager.getProviderRetrySettings().maxRetries).toBe(2)
    })()
  })

  it('P-A: the contract holds on a REAL createAgentSession after reload + set_auto_compaction', async () => {
    const f = await createRealSession('compaction')
    try {
      expect(f.session.settingsManager.getRetrySettings()).toEqual({ enabled: false, maxRetries: 2, baseDelayMs: 500 })
      expect(f.session.settingsManager.getProviderRetrySettings().maxRetries).toBe(2)
    } finally { await f.cleanup() }
  })

  it('P-A (ephemeral shape): the contract also holds after setModel (queryLlm sequence)', async () => {
    const f = await createRealSession('setModel')
    try {
      expect(f.session.settingsManager.getRetrySettings()).toEqual({ enabled: false, maxRetries: 2, baseDelayMs: 500 })
      expect(f.session.settingsManager.getProviderRetrySettings().maxRetries).toBe(2)
    } finally { await f.cleanup() }
  })

  it('a retryable 503 produces NO conversation-layer retry (exactly one model call, no auto_retry_start)', async () => {
    // With the conversation layer pinned OFF, a stream-level 503 error ends
    // the turn after ONE model call. A regression that flips `enabled` back
    // on emits auto_retry_start and re-runs the agent loop — this test goes
    // red on both counts. (The MODEL-CALL layer retries are only exercised
    // through the loopback HTTP tests — a streamFn stub bypasses them.)
    const f = await createRealSession('compaction')
    try {
      const calls: number[] = []
      const t0 = Date.now()
      f.session.agent.streamFn = () => {
        calls.push(Date.now() - t0)
        const stream = createAssistantMessageEventStream()
        queueMicrotask(() => {
          const message = {
            role: 'assistant' as const, api: 'openai-completions' as const,
            provider: 'probe', model: 'probe-model',
            content: [], stopReason: 'error' as const, errorMessage: '503 upstream overloaded',
          }
          stream.push({ type: 'error', reason: 'error', error: message })
          stream.end(message as never)
        })
        return stream
      }
      const starts: unknown[] = []
      f.session.subscribe((ev: { type: string }) => { if (ev.type === 'auto_retry_start') starts.push(ev) })
      await f.session.prompt('hi')
      expect(calls).toHaveLength(1)
      expect(starts).toHaveLength(0)
    } finally { await f.cleanup() }
  })

  it('the policy is memory-only — flush()ed settings files carry no retry block', async () => {
    // save()'s write is ASYNC (a write queue): the file must be read after
    // flush(), or a mutant that writes the retry block through
    // globalSettings+save() survives (review M12b).
    const { cwd, agentDir } = makeDirs()
    const manager = createPoloRetrySettingsManager(cwd, agentDir)
    // Exercise a real setter-driven write so a file exists at all.
    manager.setCompactionEnabled(true)
    await manager.flush()

    const globalSettingsPath = join(agentDir, 'settings.json')
    const projectSettingsPath = join(cwd, '.pi', 'settings.json')
    expect(existsSync(globalSettingsPath)).toBe(true)
    expect(readFileSync(globalSettingsPath, 'utf-8')).not.toContain('retry')
    if (existsSync(projectSettingsPath)) {
      expect(readFileSync(projectSettingsPath, 'utf-8')).not.toContain('retry')
    }

    // A freshly created manager over the SAME paths still sees the SDK
    // defaults for both layers.
    const fresh = SettingsManager.create(cwd, agentDir)
    expect(fresh.getRetrySettings()).toEqual({ enabled: true, maxRetries: 3, baseDelayMs: 2000 })
    expect(fresh.getProviderRetrySettings().maxRetries).toBeUndefined()
  })

  it('session-server wiring: both session creations get the pinned manager, and the 409 guards stay gone', () => {
    // session-server.ts runs main() at module load and cannot be imported
    // (same constraint as active-session-tools.test.ts) — the wiring is
    // asserted structurally, the helper behaviorally above.
    const mainWiring = SESSION_SERVER_SOURCE.includes(
      'sessionOptions.settingsManager = createPoloRetrySettingsManager(cwd, sessionOptions.agentDir, activeCompactionModel)',
    )
    const ephemeralWiring = SESSION_SERVER_SOURCE.includes(
      'ephemeralOptions.settingsManager = createPoloRetrySettingsManager(resolvedCwd(), ephemeralOptions.agentDir)',
    )
    expect(mainWiring).toBe(true)
    expect(ephemeralWiring).toBe(true)
    // The conversation layer is pinned OFF, so there is nothing to abort:
    // the removed 409 guards (and their helper) must stay removed.
    expect(SESSION_SERVER_SOURCE).not.toContain('abortRetry')
    expect(SESSION_SERVER_SOURCE).not.toContain('isInFlightLimitRejection')
    expect(SESSION_SERVER_SOURCE).not.toContain('auto_retry_start')
  })

  it('POO-479: engine auto-compaction is pinned OFF, with the real threshold values kept live', () => {
    // A pre-seeded global settings file proves the REAL reserve/keep values
    // flow through the pin: only `enabled` is overridden.
    const { cwd, agentDir } = makeDirs()
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
      compaction: { enabled: true, reserveTokens: 12345, keepRecentTokens: 6789 },
    }), 'utf-8')
    const manager = createPoloRetrySettingsManager(cwd, agentDir)
    expect(manager.getCompactionSettings()).toEqual({
      enabled: false, // pinned — engine never self-compacts or auto-continues
      reserveTokens: 12345, // REAL value (manual /compact needs it)
      keepRecentTokens: 6789, // REAL value
    })
    // `session.autoCompactionEnabled` reads getCompactionEnabled separately.
    expect(manager.getCompactionEnabled()).toBe(false)
  })

  it('POO-479: the compaction pins survive reload() and a setter-driven save() that flips the file ON', () => {
    const { cwd, agentDir } = makeDirs()
    const manager = createPoloRetrySettingsManager(cwd, agentDir)
    // The exact step the old main-process flow did on EVERY spawn
    // (set_auto_compaction true → setCompactionEnabled marks + saves) — and
    // the reload createAgentSession runs internally. The pin must win on
    // every read, and the pin itself must never write anything.
    manager.setCompactionEnabled(true)
    manager.save()
    return (async () => {
      await manager.reload()
      expect(manager.getCompactionSettings().enabled).toBe(false)
      expect(manager.getCompactionEnabled()).toBe(false)
      expect(manager.getCompactionSettings().reserveTokens).toBe(16384)
      expect(manager.getCompactionSettings().keepRecentTokens).toBe(20000)
      // The user's file carries what the SETTER wrote (true) — the pin is
      // memory-only and never forces false to disk.
      const globalSettingsPath = join(agentDir, 'settings.json')
      expect(existsSync(globalSettingsPath)).toBe(true)
      const file = JSON.parse(readFileSync(globalSettingsPath, 'utf-8')) as { compaction?: { enabled?: boolean } }
      expect(file.compaction?.enabled).toBe(true)
    })()
  })

  it('POO-479: a REAL createAgentSession reports autoCompactionEnabled false even after the adversarial setAutoCompactionEnabled(true)', async () => {
    // createRealSession('compaction') mirrors the old production spawn
    // sequence INCLUDING session.setAutoCompactionEnabled(true) — the worker
    // must stay pinned regardless. POO-569 B0: the helper's manager now
    // carries the production-shaped model closure, so the reserve is the
    // policy's DERIVED summary reserve for PROBE_MODEL (window 200000,
    // maxTokens 8192 → outReserve 8192 → summaryReserve min(16384, 8192,
    // 32768) = 8192), not the SDK default.
    const f = await createRealSession('compaction')
    try {
      expect(f.session.autoCompactionEnabled).toBe(false)
      expect(f.session.settingsManager.getCompactionSettings()).toEqual({
        enabled: false,
        reserveTokens: 8_192,
        keepRecentTokens: 20_000,
      })
    } finally { await f.cleanup() }
  })

  it('POO-479: manual compact() untouched; the set_auto_compaction handler no longer touches the SDK', () => {
    // handleCompact must still call session.compact() — only the
    // set_auto_compaction handler stops talking to the SDK: it reports the
    // pinned enabled:false without creating a session or writing settings.
    expect(SESSION_SERVER_SOURCE).toContain('session.compact(')
    // The handler answers with the pinned state and never awaits ensureSession().
    expect(SESSION_SERVER_SOURCE).toContain('Engine autonomy is pinned OFF')
    const handler = SESSION_SERVER_SOURCE.slice(
      SESSION_SERVER_SOURCE.indexOf('async function handleSetAutoCompaction'),
      SESSION_SERVER_SOURCE.indexOf('async function handleUpdateRuntimeConfig'),
    )
    expect(handler).not.toContain('ensureSession()')
    expect(handler).toContain('enabled: false')
  })
})
