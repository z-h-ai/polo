import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SettingsManager } from '@mariozechner/pi-coding-agent'
import { createPoloRetrySettingsManager, isInFlightLimitRejection } from '../retry-policy.ts'
import { readFileSync as readSource } from 'node:fs'

const SESSION_SERVER_SOURCE = readSource(join(import.meta.dir, '..', 'session-server.ts'), 'utf-8')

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
  afterEach(() => { rmSync(tmpRoot, { recursive: true, force: true }) })

  it('documents the stacking that exists WITHOUT the contract settings (the multiplication)', () => {
    // What createAgentSession does today when Polo passes no settingsManager:
    // the implicit SettingsManager.create(cwd, agentDir) loads SDK defaults —
    // dialogue layer auto-continues up to 3 times (2s→4s→8s), and the
    // provider-level maxRetries stays unset, so pi-ai omits maxRetries from
    // the request options and the provider SDK retries with ITS default (2).
    // One user-visible failure therefore generates up to (1+3)×(1+2)=12
    // model HTTP requests — and every one of them opens a NEW billing
    // admission (assistant-billing runIds are per HTTP request).
    const { cwd, agentDir } = makeDirs()
    const implicit = SettingsManager.create(cwd, agentDir)
    const retry = implicit.getRetrySettings()
    expect(retry.enabled).toBe(true)
    expect(retry.maxRetries).toBe(3)
    expect(retry.baseDelayMs).toBe(2000)
    expect(implicit.getProviderRetrySettings().maxRetries).toBeUndefined()
  })

  it('the contract settings converge the layers: dialogue 2 × 0.5s, provider 0', () => {
    const { cwd, agentDir } = makeDirs()
    const manager = createPoloRetrySettingsManager(cwd, agentDir)
    expect(manager.getRetrySettings()).toEqual({ enabled: true, maxRetries: 2, baseDelayMs: 500 })
    expect(manager.getProviderRetrySettings()).toMatchObject({ maxRetries: 0 })
    // A failure now costs at most (1+2)×1 = 3 model requests / admissions.
  })

  it('the overrides are memory-only — nothing lands in the settings files', () => {
    const { cwd, agentDir } = makeDirs()
    createPoloRetrySettingsManager(cwd, agentDir)

    // A freshly created manager over the SAME paths still sees the SDK
    // defaults: applyOverrides merged into memory only.
    const fresh = SettingsManager.create(cwd, agentDir)
    expect(fresh.getRetrySettings()).toEqual({ enabled: true, maxRetries: 3, baseDelayMs: 2000 })
    expect(fresh.getProviderRetrySettings().maxRetries).toBeUndefined()

    // And no settings file carries a retry block (global or project scope).
    const globalSettingsPath = join(agentDir, 'settings.json')
    const projectSettingsPath = join(cwd, '.pi', 'settings.json')
    if (existsSync(globalSettingsPath)) {
      expect(readFileSync(globalSettingsPath, 'utf-8')).not.toContain('retry')
    }
    if (existsSync(projectSettingsPath)) {
      expect(readFileSync(projectSettingsPath, 'utf-8')).not.toContain('retry')
    }
  })

  it('the in-flight-limit sentinel is a definitive rejection (no dialogue-layer retry)', () => {
    // The proxy answers 409 with the POLO_IN_FLIGHT_LIMIT sentinel and an
    // i18n copy that ("Too many requests…") happens to match the dialogue
    // layer's retryable-error regex — Polo must cancel that retry, because
    // every retry re-occupies an in-flight admission slot.
    expect(isInFlightLimitRejection('409 POLO_IN_FLIGHT_LIMIT: Too many requests in progress. Please try again shortly.')).toBe(true)
    expect(isInFlightLimitRejection('429 Too Many Requests')).toBe(false)
    expect(isInFlightLimitRejection('Provider finish_reason: network_error')).toBe(false)
    expect(isInFlightLimitRejection(undefined)).toBe(false)
  })

  it('session-server wiring: both session creations and the sentinel guard are wired', () => {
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
    expect(SESSION_SERVER_SOURCE).toContain("event.type === 'auto_retry_start' && isInFlightLimitRejection(event.errorMessage)")
    expect(SESSION_SERVER_SOURCE).toContain('abortRetry()')
  })
})
