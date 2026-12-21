import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
 * wipe applyOverrides). `after` mirrors what PiAgent.spawnSubprocess does on
 * every spawn (set_auto_compaction) and what queryLlm does for ephemeral
 * sessions (setModel).
 */
async function createRealSession(after: 'none' | 'compaction' | 'setModel') {
  const root = mkdtempSync(join(tmpdir(), 'pi-retry-real-'))
  const cwd = join(root, 'workspace')
  const agentDir = join(root, 'agent')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  const settingsManager = createPoloRetrySettingsManager(cwd, agentDir)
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
    // a setter that saves (Polo sends set_auto_compaction on every spawn).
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
      'sessionOptions.settingsManager = createPoloRetrySettingsManager(cwd, sessionOptions.agentDir)',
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
})
