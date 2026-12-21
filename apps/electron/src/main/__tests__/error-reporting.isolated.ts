import { afterEach, describe, expect, it, mock } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * POO-222 K4 (OBS-RPT-01..05) unit tests for the error reporting wiring,
 * configured-branch: an ingest URL is present (a loopback-only DSN — nothing
 * can leave this machine; envelopes are observed through the client's
 * `beforeEnvelope` hook before any transport work).
 *
 * Runs isolated (mock.module + a process-wide Sentry client). The init runs
 * once at module scope — the same order as the app (diag log on, then init,
 * then forwarding) — because each bun test callback is its own async context
 * and would not see a client created inside another test. Everything touches
 * throwaway directories only, never the real ~/.polo-ai. The not-configured
 * branch (OBS-RPT-05) lives in error-reporting-unconfigured.isolated.ts.
 */

const configDirectory = mkdtempSync(join(tmpdir(), 'poo227-error-reporting-'))
process.env.POLO_AI_CONFIG_DIR = configDirectory
// The Sentry SDK requires an Electron runtime version at import (it parses
// `process.versions.electron`); tests run under plain bun.
;(process.versions as { electron?: string }).electron = '31.0.0'

/**
 * `crashReporter.start` calls, observed through the mock below: the
 * SentryMinidump integration starts the native crash reporter from its
 * `setup`, so a run where nothing lands here proves it was filtered out
 * (POO-227), not merely named.
 */
const crashReporterStartCalls: unknown[][] = []

mock.module('electron', () => ({
  // `app` is exercised for real (getPath for the offline queue purge, getName
  // for SDK context); the rest are stubs so other modules in the import graph
  // can link their imports and the SDK's integrations can patch emitters.
  app: {
    isPackaged: false,
    getPath: (name: string) => join(configDirectory, name),
    getAppPath: () => configDirectory,
    getName: () => 'polo-ai-test',
    setName: () => undefined,
    getLocale: () => 'zh-CN',
    getSystemVersion: () => '0.0.0',
    getGPUInfo: async () => ({ gpuDevice: [] }),
    getAppMetrics: () => [],
    // Stays "not ready": the SDK warns when initialized after ready, and the
    // transport's request executor awaits whenReady — envelopes are observed
    // through `beforeEnvelope` before any of that matters. `emit` exists
    // because the ElectronBreadcrumbs integration patches it.
    isReady: () => false,
    whenReady: () => new Promise(() => undefined),
    on: () => {},
    emit: () => {},
    once: () => {},
    removeListener: () => {},
    quit: () => {},
    exit: () => {},
    getVersion: () => '0.0.0-test',
  },
  BrowserWindow: class {},
  BrowserView: class {},
  autoUpdater: { on: () => {}, emit: () => {}, removeAllListeners: () => {} },
  Menu: { buildFromTemplate: () => ({}) },
  Notification: class {},
  Session: class {},
  WebContents: class {},
  clipboard: {},
  crashReporter: { start: (...args: unknown[]) => { crashReporterStartCalls.push(args) } },
  dialog: {},
  ipcMain: { handle: () => {}, on: () => {} },
  nativeImage: { createFromPath: () => ({}) },
  nativeTheme: {},
  net: {},
  powerMonitor: { on: () => {}, emit: () => {} },
  protocol: { handle: () => {}, registerSchemesAsPrivileged: () => {} },
  screen: { emit: () => {}, getPrimaryDisplay: () => ({ size: { width: 800, height: 600 }, scaleFactor: 1 }), on: () => {} },
  session: {},
  shell: {},
  webContents: { fromId: () => undefined, getAllWebContents: () => [] },
}))

const { initErrorReporting, startErrorReportingForwarding, applyErrorReportingToggle, isErrorReportingEnabled, scrubErrorEvent, hashAccountUserId, isAllowedErrorReportingIntegration, selectErrorReportingIntegrations, isErrorReportingIngestUrl } = await import('../error-reporting')
const Sentry = await import('@sentry/electron/main')
const { enableDiagLog, writeDiagEvent, readDiagTail, onDiagEvent } = await import('@polo-ai/shared/diagnostics')
const { ensureConfigDir, getErrorReportingEnabled, setErrorReportingEnabled } = await import('@polo-ai/shared/config/storage')

const DIAG_LOG_PATH = join(configDirectory, 'logs', 'diag.log')
/** The SDK's offline queue for this client: `<userData>/sentry/queue`, the path the mock answers for `userData`. */
const QUEUE_PATH = join(configDirectory, 'userData', 'sentry', 'queue')
/** Two UUID-shaped account ids for the sign-in switch scenarios; the tokens are obvious fixtures. */
const ACCOUNT_A = '550e8400-e29b-41d4-a716-446655440000'
const HASH_A = hashAccountUserId(ACCOUNT_A)
if (HASH_A === null) throw new Error('The fixture account id is not UUID-shaped')

// The config storage requires the config dir and its defaults file (the
// desktop app creates both at startup); tests mirror that minimal setup.
ensureConfigDir()
const { writeFileSync: writeConfigFile } = await import('node:fs')
writeConfigFile(join(configDirectory, 'config-defaults.json'), JSON.stringify({
  version: '1.0',
  description: 'test defaults',
  defaults: { errorReportingEnabled: true },
  workspaceDefaults: {},
}))
// The desktop app initializes config.json at startup; the toggle setter only
// updates an existing file (same semantics as the notifications toggle).
writeConfigFile(join(configDirectory, 'config.json'), JSON.stringify({
  workspaces: [],
  activeWorkspaceId: null,
  activeSessionId: null,
}))

/** Events the client emitted, pulled from `beforeEnvelope` (no network needed). */
const sentEvents: Array<Record<string, unknown>> = []
let unsubscribeEnvelope: (() => void) | null = null

function watchEnvelopes(): void {
  const client = Sentry.getClient()
  if (!client) return
  unsubscribeEnvelope?.()
  unsubscribeEnvelope = client.on('beforeEnvelope', (envelope) => {
    const items = envelope[1] ?? []
    for (const [, payload] of items) {
      // Event payloads arrive as parsed objects; string/bytes shapes are
      // parsed defensively (attachments would not be JSON).
      if (typeof payload === 'string' || payload instanceof Uint8Array) {
        try { sentEvents.push(JSON.parse(typeof payload === 'string' ? payload : new TextDecoder().decode(payload))) } catch { /* not an event item */ }
      } else if (payload && typeof payload === 'object') {
        sentEvents.push(payload as Record<string, unknown>)
      }
    }
  })
}

// Production startup order: the diagnostic log comes up first, then error
// reporting initializes and hooks the stream.
enableDiagLog({ filePath: DIAG_LOG_PATH })
const statusRecords: Array<Record<string, unknown>> = []
onDiagEvent((record) => {
  if (record.event === 'error_reporting_status') statusRecords.push({ ...record })
})
// The DSN's public key may not contain a hyphen, hence `e2ekey`. Port 1 is a
// closed port — nothing can be delivered; envelopes are observed before that.
const CONFIGURED_DSN = 'http://e2ekey@127.0.0.1:1/1'
initErrorReporting({ ingestUrl: CONFIGURED_DSN, release: '2.1.0-test', environment: 'test' })
startErrorReportingForwarding()
watchEnvelopes()

/** The one event carrying `fragment` in its message or exception. */
function eventWith(fragment: string): Record<string, unknown> {
  const found = sentEvents.find((event) => JSON.stringify(event).includes(fragment))
  if (!found) throw new Error(`no sent event contains ${fragment}; sent: ${JSON.stringify(sentEvents)}`)
  return found
}

/**
 * Capture pipelines settle across microtasks (event processing → beforeSend →
 * envelope) and the transport's first send creates the offline store.
 */
async function afterCapture(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 300))
}

function tagsOf(event: Record<string, unknown>): Record<string, string> {
  return (event.tags as Record<string, string> | undefined) ?? {}
}

/**
 * The account tag `beforeSend` puts on an event right now — the current
 * value, read through `beforeSend` itself with no capture pipeline between.
 */
function accountHashNow(): string | undefined {
  const beforeSend = Sentry.getClient()?.getOptions().beforeSend as (event: unknown) => unknown
  return tagsOf(beforeSend({ message: 'probe', tags: {} }) as Record<string, unknown>).account_hash
}

/** One event's console breadcrumbs, flattened. */
function consoleCrumbsOf(event: Record<string, unknown>): string {
  return JSON.stringify((event.breadcrumbs as unknown[] | undefined)?.filter(crumb => (crumb as { category?: string }).category === 'console') ?? [])
}

/**
 * Write one account into the throwaway credential store the way the login
 * handler does. The tokens are fixtures; only the UUID-shaped user id
 * matters to the account hash.
 */
async function storeAccount(userId: string, username: string): Promise<void> {
  const { getCredentialManager } = await import('@polo-ai/shared/credentials')
  await getCredentialManager().setAdminTokens({
    accessToken: 'e2e-fixture-access-token',
    refreshToken: 'e2e-fixture-refresh-token',
    expiresAt: Date.now() + 60_000,
    userId,
    username,
  })
}

async function clearStoredAccount(): Promise<void> {
  const { getCredentialManager } = await import('@polo-ai/shared/credentials')
  await getCredentialManager().deleteAdminTokens()
}

afterEach(() => {
  sentEvents.length = 0
  // Leave the persisted toggle on for the next test.
  setErrorReportingEnabled(true)
  applyErrorReportingToggle(true)
})

describe('error reporting with a configured ingest URL', () => {
  it('initializes the client with the build-time DSN and records the reporting status (OBS-RPT-05)', () => {
    const client = Sentry.getClient()
    expect(client).toBeDefined()
    expect(client?.getOptions().dsn).toBe(CONFIGURED_DSN)
    expect(statusRecords.some((record) => record.configured === true && record.enabled === true)).toBe(true)
    // POO-343: the polo-admin mirror is initialized (the ingest URL is
    // configured) but this config has no admin URL — the status record says
    // the sink is unconfigured, the diagnostics page's answer to "why does
    // the server see no client errors".
    expect(statusRecords.some((record) => record.sink === 'unconfigured')).toBe(true)
    // The status line is in the diagnostic log too.
    expect(readDiagTail(50).some((line) => line.includes('error_reporting_status') && line.includes('"configured":true'))).toBe(true)
    expect(readDiagTail(50).some((line) => line.includes('"sink":"unconfigured"'))).toBe(true)
  })

  it('mirrors captures into the sink without an admin URL and leaves no failure record or rejection (POO-343, CERR-06)', async () => {
    // The captures above all went through `beforeSend` → the sink's enqueue;
    // without an admin URL the sink is inert: nothing queued, nothing sent,
    // and no `error_event_sink_failed` record. This await is the proof there
    // was no unhandled rejection on the way (bun fails the test on one).
    await afterCapture()
    expect(readDiagTail(100).some((line) => line.includes('error_event_sink_failed'))).toBe(false)
  })

  it('scrubs credentials, codes, phone numbers and query strings out of captured errors (OBS-RPT-03)', () => {
    const event = scrubErrorEvent({
      type: undefined,
      message: 'request failed: POST https://admin.example.test/api/auth/login?token=abcdef123456 503',
      exception: { values: [{ type: 'Error', value: 'login failed password="Hunter2Secret" 验证码：482913 token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9P plz call 13812345678' }] },
      request: { url: 'https://admin.example.test/api/me?access_token=abcdef123456', query_string: 'access_token=abcdef123456', headers: { authorization: 'Bearer abc.def', cookie: 'sid=xyz' } },
      breadcrumbs: [
        { category: 'electron.net', data: { url: 'https://admin.example.test/api/auth/login?password=hunter2&ok=1', method: 'POST', status_code: 401 } },
        { category: 'console', message: 'login attempt password=hunter2 failed' },
      ],
      extra: { note: 'retry with key=shortsecretvalue' },
    })
    const flattened = JSON.stringify(event)
    for (const secret of ['hunter2', 'Hunter2Secret', '482913', '13812345678', 'eyJhbGciOiJIUzI1NiIs', 'abcdef123456', 'shortsecretvalue', 'eyJzdWIi']) {
      expect(flattened).not.toContain(secret)
    }
    // Structure survives and ordinary words stay readable.
    expect(event.request?.query_string).toBeUndefined()
    expect(event.request?.url).toBe('https://admin.example.test/api/me')
    expect((event.request?.headers as Record<string, string>).authorization).toBe('[REDACTED]')
    expect(JSON.stringify(event.breadcrumbs)).toContain('method":"POST"')
  })

  it('redacts console arguments, nested objects and Error instances in extra and breadcrumb data (POO-227 P1)', () => {
    // The shape a `console.error('… token=… password=…')` produces: the same
    // line as the event message, as `extra.arguments` and as the console
    // breadcrumb's `data.arguments`; a nested payload and an Error ride along.
    // All values are obvious fixtures, never real credentials.
    const fakeToken = 'e2e-fake-token-0123456789abcdef'
    const fakePassword = 'hunter2-e2e'
    const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJlMmUtZmFrZSJ9.c2lnbmF0dXJlLWZha2U'
    const fakePhone = '13900000000'
    const consoleLine = `request failed token=${fakeToken} password=${fakePassword} errorCode=invalid_credentials call ${fakePhone}`
    const causeMessage = `boom password=${fakePassword} ${fakeJwt}`
    const extra = {
      arguments: [consoleLine, { nested: { access_token: 'e2e-nested-token-value', note: `password=${fakePassword}` } }],
      cause: new Error(causeMessage),
    }
    const consoleData = { arguments: [consoleLine, fakeJwt], logger: 'console' }
    const event = scrubErrorEvent({
      type: undefined,
      message: consoleLine,
      breadcrumbs: [{ category: 'console', level: 'error', message: consoleLine, data: consoleData }],
      extra,
    })
    const flattened = JSON.stringify(event)
    for (const secret of [fakeToken, fakePassword, fakeJwt, fakePhone, 'e2e-nested-token-value']) {
      expect(flattened).not.toContain(secret)
    }
    // The structure survives and the error code stays readable.
    const argumentsAfter = event.extra?.arguments as unknown[]
    expect(argumentsAfter[0]).toBe('request failed token=[REDACTED] password=[REDACTED] errorCode=invalid_credentials call [REDACTED_PHONE]')
    expect(argumentsAfter[1]).toEqual({ nested: { access_token: '[REDACTED]', note: 'password=[REDACTED]' } })
    // An Error becomes plain data with its text redacted, stack included.
    const cause = event.extra?.cause as { name: string; message: string; stack?: string }
    expect(cause).not.toBeInstanceOf(Error)
    expect(cause.name).toBe('Error')
    expect(cause.message).toBe('boom password=[REDACTED] [REDACTED_TOKEN]')
    expect(cause.stack).toContain('boom password=[REDACTED]')
    expect(event.breadcrumbs?.[0]?.data).toEqual({
      arguments: ['request failed token=[REDACTED] password=[REDACTED] errorCode=invalid_credentials call [REDACTED_PHONE]', '[REDACTED_TOKEN]'],
      logger: 'console',
    })
    // The inputs are rebuilt, never edited in place.
    expect(event.extra).not.toBe(extra)
    expect(event.breadcrumbs?.[0]?.data).not.toBe(consoleData)
    expect(extra.arguments[0]).toBe(consoleLine)
    expect(extra.arguments[1]).toEqual({ nested: { access_token: 'e2e-nested-token-value', note: `password=${fakePassword}` } })
    expect(extra.cause).toBeInstanceOf(Error)
    expect(extra.cause.message).toBe(causeMessage)
    expect(consoleData.arguments).toEqual([consoleLine, fakeJwt])
  })

  it('refuses the session and minidump integrations and never starts the crash reporter (POO-227)', () => {
    // By name: the two the spec rules out go, the rest of the default set stays.
    expect(isAllowedErrorReportingIntegration('MainProcessSession')).toBe(false)
    expect(isAllowedErrorReportingIntegration('SentryMinidump')).toBe(false)
    for (const name of ['OnUncaughtException', 'ElectronNet', 'ElectronBreadcrumbs', 'PreloadInjection', 'ChildProcess', 'LinkedErrors', 'Console', 'FunctionToString']) {
      expect(isAllowedErrorReportingIntegration(name)).toBe(true)
    }
    // By effect: SentryMinidump calls `crashReporter.start` from its `setup`,
    // i.e. during the init at module scope — nothing may have landed here.
    expect(crashReporterStartCalls).toEqual([])
  })

  it('drops events entirely while the toggle is off, and reports again after re-enabling (OBS-RPT-02)', async () => {
    setErrorReportingEnabled(false)
    applyErrorReportingToggle(false)
    expect(isErrorReportingEnabled()).toBe(false)
    expect(getErrorReportingEnabled()).toBe(false)
    Sentry.captureException(new Error('suppressed while off password=hunter2'))
    await afterCapture()
    expect(sentEvents).toEqual([])
    // Persistence: the storage round trip, then the gate reopens.
    setErrorReportingEnabled(true)
    applyErrorReportingToggle(true)
    Sentry.captureException(new Error('reported again'))
    await afterCapture()
    expect(sentEvents.some((event) => JSON.stringify(event).includes('reported again'))).toBe(true)
  })

  it('forwards a refused server check as a tagged login failure (OBS-RPT-01)', async () => {
    writeDiagEvent({ event: 'admin_login_server_result', method: 'password', ok: false, errorCode: 'INVALID_CREDENTIALS', status: 401, durationMs: 120 })
    await afterCapture()
    const event = eventWith('Login failed (server check)')
    expect(tagsOf(event).error_code).toBe('INVALID_CREDENTIALS')
    expect(tagsOf(event).auth_stage).toBe('server')
    expect(tagsOf(event).method).toBe('password')
    // A successful stage writes nothing.
    const count = sentEvents.length
    writeDiagEvent({ event: 'admin_login_server_result', method: 'password', ok: true, durationMs: 90 })
    await afterCapture()
    expect(sentEvents.length).toBe(count)
  })

  it('forwards a failed local save with its stage', async () => {
    writeDiagEvent({ event: 'admin_login_local_save', ok: false, errorCode: 'CREDENTIAL_WRITE_FAILED' })
    await afterCapture()
    const event = eventWith('Login failed (local save)')
    expect(tagsOf(event).error_code).toBe('CREDENTIAL_WRITE_FAILED')
    expect(tagsOf(event).auth_stage).toBe('local_save')
  })

  it('forwards a failed post-login sync with code, status and request id', async () => {
    writeDiagEvent({ event: 'admin_post_login_sync_failed', errorCode: 'NETWORK_ERROR', status: 503, requestId: 'req_5f2c9d1e-8a4b-4c3d-9e7f-0a1b2c3d4e5f' })
    await afterCapture()
    const event = eventWith('Post-login sync failed')
    expect(tagsOf(event).error_code).toBe('NETWORK_ERROR')
    expect(tagsOf(event).auth_stage).toBe('post_login_sync')
    expect(tagsOf(event).status).toBe('503')
    expect(tagsOf(event).request_id).toBe('req_5f2c9d1e-8a4b-4c3d-9e7f-0a1b2c3d4e5f')
  })

  it('tags the post-login sync failure with the signed-in account hash (POO-227 P2)', async () => {
    // The login handler writes this record after the new tokens were saved
    // but before `admin_login_finished` (the record the hash refresh used to
    // hang on), so the store already holds the account: the fixture writes
    // real tokens into the throwaway store the same way.
    const fixtureUserId = '550e8400-e29b-41d4-a716-446655440000'
    const { getCredentialManager } = await import('@polo-ai/shared/credentials')
    const manager = getCredentialManager()
    await manager.setAdminTokens({
      accessToken: 'e2e-fixture-access-token',
      refreshToken: 'e2e-fixture-refresh-token',
      expiresAt: Date.now() + 60_000,
      userId: fixtureUserId,
      username: 'error-reporting-e2e',
    })
    try {
      writeDiagEvent({ event: 'admin_post_login_sync_failed', errorCode: 'NETWORK_ERROR', status: 503 })
      await afterCapture()
      const event = eventWith('Post-login sync failed')
      const expectedHash = hashAccountUserId(fixtureUserId)
      if (!expectedHash) throw new Error('The fixture user id is not UUID-shaped')
      expect(tagsOf(event).auth_stage).toBe('post_login_sync')
      expect(tagsOf(event).error_code).toBe('NETWORK_ERROR')
      expect(tagsOf(event).account_hash).toBe(expectedHash)
      expect(tagsOf(event).account_hash).toMatch(/^[0-9a-f]{32}$/)
    } finally {
      await manager.deleteAdminTokens()
      // The logout record re-reads the (now empty) store and clears the tag
      // for the tests that follow.
      writeDiagEvent({ event: 'admin_logout', ok: true })
      await afterCapture()
    }
  })

  it('forwards a failed credential check with its issue types', async () => {
    writeDiagEvent({ event: 'credential_check', healthy: false, issueTypes: ['unreadable'] })
    await afterCapture()
    const event = eventWith('Credential check failed')
    expect(tagsOf(event).issue_types).toBe('unreadable')
  })

  it('forwards the abnormal-exit signal as one plain event (OBS-RPT-04)', async () => {
    writeDiagEvent({ event: 'app_prev_run_abnormal_exit', lastStartAt: '2026-11-29T10:00:00.000Z' })
    await afterCapture()
    const event = eventWith('Previous run exited abnormally')
    // No dump rides along: the event carries the signal tag only.
    expect(tagsOf(event).signal).toBe('prev_run_exit')
    expect(JSON.stringify(event)).not.toContain('2026-11-29T10:00:00.000Z')
  })

  it('hashes only UUID-shaped user ids, never a phone number or username', () => {
    const uuid = '550e8400-e29b-41d4-a716-446655440000'
    const hash = hashAccountUserId(uuid)
    expect(hash).not.toBeNull()
    expect(hash).toMatch(/^[0-9a-f]{32}$/)
    expect(hash).not.toBe(uuid)
    expect(hashAccountUserId('18819490384')).toBeNull()
    expect(hashAccountUserId('support-report-e2e-user')).toBeNull()
    expect(hashAccountUserId('')).toBeNull()
  })

  it('clears the account hash when the session ends without a logout record, as on a dead refresh token (POO-227 P1)', async () => {
    // Account A signed in: the tag is A's.
    await storeAccount(ACCOUNT_A, 'account-a')
    try {
      writeDiagEvent({ event: 'admin_login_finished', method: 'password', ok: true })
      await afterCapture()
      Sentry.captureMessage('event while signed in')
      await afterCapture()
      expect(tagsOf(eventWith('event while signed in')).account_hash).toBe(HASH_A)
      // What ensureValidTokens / VALIDATE do on a dead refresh token: the
      // tokens are deleted and `endAdminSession` writes the one record that
      // says so. Before it existed no diagnostic event marked this, and the
      // tag stayed A's on every later event although nobody was signed in.
      await clearStoredAccount()
      writeDiagEvent({ event: 'admin_session_ended', reason: 'token_refresh_failed' })
      await afterCapture()
      Sentry.captureMessage('event after forced sign-out')
      await afterCapture()
      const tags = tagsOf(eventWith('event after forced sign-out'))
      expect(tags.account_hash).toBeUndefined()
      // The record carries its reason code only.
      expect(readDiagTail(20).some(line => line.includes('"event":"admin_session_ended"') && line.includes('"reason":"token_refresh_failed"'))).toBe(true)
    } finally {
      await clearStoredAccount()
      writeDiagEvent({ event: 'admin_logout', ok: true })
      await afterCapture()
    }
  })

  it('reports a refused sign-in for another account with no account hash, then restores the stored account\'s (POO-227 P1)', async () => {
    // Account A is still stored — the user is signed in and now tries B.
    await storeAccount(ACCOUNT_A, 'account-a')
    try {
      writeDiagEvent({ event: 'admin_login_finished', method: 'password', ok: true })
      await afterCapture()
      // Not vacuous: A is the current account, as an event of its own says.
      Sentry.captureMessage('event before the refused switch')
      await afterCapture()
      expect(tagsOf(eventWith('event before the refused switch')).account_hash).toBe(HASH_A)
      // The production sequence of a refused attempt (completeAdminLogin's
      // `switchingAccounts` flow): the attempt starts, the server refuses,
      // the attempt ends. A is still in the store throughout. Whether the
      // account re-read after the failure has completed by the time this
      // event reaches `beforeSend` is exactly what must not matter
      // (POO-227, third round: under bun it has not, in the bundled build
      // it had) — the failure is nobody's attempt, and never the account
      // the user is moving away from.
      writeDiagEvent({ event: 'admin_login_started', method: 'password' })
      writeDiagEvent({ event: 'admin_login_server_result', method: 'password', ok: false, errorCode: 'INVALID_CREDENTIALS', status: 401, durationMs: 5 })
      writeDiagEvent({ event: 'admin_login_finished', method: 'password', ok: false, errorCode: 'INVALID_CREDENTIALS', status: 401 })
      await afterCapture()
      const refused = tagsOf(eventWith('Login failed (server check)'))
      expect(refused).not.toHaveProperty('account_hash')
      expect(refused.error_code).toBe('INVALID_CREDENTIALS')
      // A is still signed in: the next event is theirs again.
      Sentry.captureMessage('event after refused switch')
      await afterCapture()
      expect(tagsOf(eventWith('event after refused switch')).account_hash).toBe(HASH_A)
      // The local-save failure behaves the same.
      writeDiagEvent({ event: 'admin_login_started', method: 'password' })
      writeDiagEvent({ event: 'admin_login_local_save', ok: false, errorCode: 'CREDENTIAL_WRITE_FAILED' })
      await afterCapture()
      expect(tagsOf(eventWith('Login failed (local save)'))).not.toHaveProperty('account_hash')
      Sentry.captureMessage('event after failed save')
      await afterCapture()
      expect(tagsOf(eventWith('event after failed save')).account_hash).toBe(HASH_A)
    } finally {
      await clearStoredAccount()
      writeDiagEvent({ event: 'admin_logout', ok: true })
      await afterCapture()
    }
  })

  it('keeps the account hash off a login failure while the stored account\'s hash is the current value (POO-227)', async () => {
    // The ordering the bundled build produces, forced rather than hoped
    // for: A's hash is the current value when the failure is captured — no
    // `admin_login_started` clears it in front — and the event still goes
    // out without it. The second round's fix held only while the account
    // re-read was slower than the capture pipeline.
    await storeAccount(ACCOUNT_A, 'account-a')
    try {
      writeDiagEvent({ event: 'admin_login_finished', method: 'password', ok: true })
      await afterCapture()
      Sentry.captureMessage('event with A as the current account')
      await afterCapture()
      expect(tagsOf(eventWith('event with A as the current account')).account_hash).toBe(HASH_A)
      // Through the forwarding and the capture pipeline.
      writeDiagEvent({ event: 'admin_login_server_result', method: 'password', ok: false, errorCode: 'INVALID_CREDENTIALS', status: 401, durationMs: 5 })
      await afterCapture()
      const server = tagsOf(eventWith('Login failed (server check)'))
      expect(server.auth_stage).toBe('server')
      expect(server).not.toHaveProperty('account_hash')
      writeDiagEvent({ event: 'admin_login_local_save', ok: false, errorCode: 'CREDENTIAL_WRITE_FAILED' })
      await afterCapture()
      const localSave = tagsOf(eventWith('Login failed (local save)'))
      expect(localSave.auth_stage).toBe('local_save')
      expect(localSave).not.toHaveProperty('account_hash')
      // Every other event still gets A's tag.
      Sentry.captureMessage('event after the failures')
      await afterCapture()
      expect(tagsOf(eventWith('event after the failures')).account_hash).toBe(HASH_A)
      // And with no pipeline at all: `beforeSend` itself on hand-built
      // events, while A is the current value. The marker is the stage tag
      // on the event — `server` and `local_save` opt out, every other stage
      // (the post-login sync failure included) and no stage at all get A.
      const beforeSend = Sentry.getClient()?.getOptions().beforeSend as (event: unknown) => unknown
      const tagsForStage = (authStage?: string): Record<string, string> => tagsOf(beforeSend({ message: 'probe', tags: authStage ? { auth_stage: authStage } : {} }) as Record<string, unknown>)
      expect(tagsForStage('server')).not.toHaveProperty('account_hash')
      expect(tagsForStage('local_save')).not.toHaveProperty('account_hash')
      expect(tagsForStage('post_login_sync').account_hash).toBe(HASH_A)
      expect(tagsForStage('signin').account_hash).toBe(HASH_A)
      expect(tagsForStage().account_hash).toBe(HASH_A)
    } finally {
      await clearStoredAccount()
      writeDiagEvent({ event: 'admin_logout', ok: true })
      await afterCapture()
    }
  })

  it('clears the account hash on logout', async () => {
    await storeAccount(ACCOUNT_A, 'account-a')
    try {
      writeDiagEvent({ event: 'admin_login_finished', method: 'password', ok: true })
      await afterCapture()
      Sentry.captureMessage('event before logout')
      await afterCapture()
      expect(tagsOf(eventWith('event before logout')).account_hash).toBe(HASH_A)
    } finally {
      await clearStoredAccount()
      writeDiagEvent({ event: 'admin_logout', ok: true })
      await afterCapture()
    }
    Sentry.captureMessage('event after logout')
    await afterCapture()
    expect(tagsOf(eventWith('event after logout')).account_hash).toBeUndefined()
  })

  it('re-reads the account when a sign-in attempt ends, refused or not (POO-227)', async () => {
    // `admin_login_started` clears the tag in front of the attempt; the
    // attempt's end puts it back to the store's real state. It used to do so
    // only on a successful end — a refused one relied on a failure record's
    // own re-read, and without one the tag stayed off while the user was in
    // fact still signed in.
    await storeAccount(ACCOUNT_A, 'account-a')
    try {
      writeDiagEvent({ event: 'admin_login_finished', method: 'password', ok: true })
      await afterCapture()
      expect(accountHashNow()).toBe(HASH_A)
      // A refused attempt with A still stored and no failure record in
      // between: the end alone restores A.
      writeDiagEvent({ event: 'admin_login_started', method: 'password' })
      expect(accountHashNow()).toBeUndefined()
      writeDiagEvent({ event: 'admin_login_finished', method: 'password', ok: false, errorCode: 'E2E_ABORTED' })
      await afterCapture()
      expect(accountHashNow()).toBe(HASH_A)
      // The store lost its tokens during the attempt: the end clears it.
      await clearStoredAccount()
      writeDiagEvent({ event: 'admin_login_finished', method: 'password', ok: false, errorCode: 'E2E_ABORTED' })
      await afterCapture()
      expect(accountHashNow()).toBeUndefined()
    } finally {
      await clearStoredAccount()
      writeDiagEvent({ event: 'admin_logout', ok: true })
      await afterCapture()
    }
  })

  it('purges a populated offline queue directory when toggled off, the same directory the transport uses (OBS-RPT-02, POO-227)', () => {
    // The directory the SDK's store fills: an index plus one envelope body.
    mkdirSync(QUEUE_PATH, { recursive: true })
    writeFileSync(join(QUEUE_PATH, 'queue-v2.json'), '[]')
    writeFileSync(join(QUEUE_PATH, 'e2e-queued-envelope-body'), 'envelope body')
    expect(readdirSync(QUEUE_PATH).sort()).toEqual(['e2e-queued-envelope-body', 'queue-v2.json'])
    // The transport was told the same path explicitly at init (the SDK's
    // rule, resolved before anything could rewrite `userData`), so the
    // purge clears what the transport fills.
    const transportOptions = Sentry.getClient()?.getOptions().transportOptions as { queuePath?: string } | undefined
    expect(transportOptions?.queuePath).toBe(QUEUE_PATH)
    applyErrorReportingToggle(false)
    expect(isErrorReportingEnabled()).toBe(false)
    expect(existsSync(QUEUE_PATH)).toBe(false)
  })

  it('keeps warn and error console breadcrumbs only (POO-227)', async () => {
    // Through the real console instrumentation the init installed: a log or
    // info line is chatter and is dropped, a warning or an error stays.
    console.log('k4 log crumb probe')
    console.info('k4 info crumb probe')
    console.warn('k4 warn crumb probe')
    console.error('k4 error crumb probe')
    Sentry.captureException(new Error('console breadcrumb levels probe'))
    await afterCapture()
    const crumbs = consoleCrumbsOf(eventWith('console breadcrumb levels probe'))
    expect(crumbs).not.toContain('k4 log crumb probe')
    expect(crumbs).not.toContain('k4 info crumb probe')
    expect(crumbs).toContain('k4 warn crumb probe')
    expect(crumbs).toContain('k4 error crumb probe')
    // By name: the default set's console integration is swapped, not kept
    // beside a second one, and the refused two are gone.
    const defaults = Sentry.getDefaultIntegrations({ attachScreenshot: false })
    const defaultConsole = defaults.find(integration => integration.name === 'Console')
    const selected = selectErrorReportingIntegrations(defaults)
    const consoles = selected.filter(integration => integration.name === 'Console')
    expect(consoles).toHaveLength(1)
    expect(consoles[0]).not.toBe(defaultConsole)
    expect(selected.some(integration => integration.name === 'MainProcessSession' || integration.name === 'SentryMinidump')).toBe(false)
    expect(selected).toHaveLength(defaults.length - 2)
  })

  it('accepts only an http(s) URL as the ingest endpoint', () => {
    expect(isErrorReportingIngestUrl('https://e2ekey@sentry.example.test/1')).toBe(true)
    expect(isErrorReportingIngestUrl('http://e2ekey@127.0.0.1:1/1')).toBe(true)
    expect(isErrorReportingIngestUrl('not a url')).toBe(false)
    expect(isErrorReportingIngestUrl('ftp://sentry.example.test/1')).toBe(false)
    expect(isErrorReportingIngestUrl('sentry.example.test/1')).toBe(false)
    expect(isErrorReportingIngestUrl('   ')).toBe(false)
    expect(isErrorReportingIngestUrl('')).toBe(false)
    expect(isErrorReportingIngestUrl(undefined)).toBe(false)
  })

  it('drops an event whose scrubbing throws instead of sending it unredacted (POO-227)', () => {
    // Fail closed: an event the scrubber cannot read is lost, not sent —
    // the SDK would otherwise re-capture the throw as an internal exception
    // and skip beforeSend altogether.
    const beforeSend = Sentry.getClient()?.getOptions().beforeSend as (event: unknown) => unknown
    const poisoned = Object.defineProperty({}, 'message', { get() { throw new Error('unreadable event') } })
    expect(() => beforeSend(poisoned)).not.toThrow()
    expect(beforeSend(poisoned)).toBeNull()
  })

  it('wired the POO-437 timing sink at init, and toggle-off clears the timing queue immediately', async () => {
    const { recordTurnTiming, getTimingQueueLengthForTests, clearTimingQueue, normalizeTurnTimingRecord } = await import('@polo-ai/shared/diagnostics')
    const valid = normalizeTurnTimingRecord({
      v: 1, appVersion: '0.83.0', platform: 'darwin-arm64', sessionKind: 'desktop', billing: 'none',
      newSession: false, modelFamily: 'unknown', stopReason: 'end_turn',
      sendToAgentReadyMs: null, agentReadyToChatStartingMs: null,
      chatStartingToFirstActivityMs: null, chatStartingToFirstTextMs: null,
      totalMs: 5, steps: 0, retries: 0, httpErrors: 0,
    })!
    // initErrorReporting ran at module scope: the timing sink rides the same
    // gates (live toggle, read-only admin URL loader, packaged build), so a
    // record is queued for upload AND written to the local diag log.
    recordTurnTiming(valid)
    expect(getTimingQueueLengthForTests()).toBe(1)
    expect(readDiagTail(20).some((line) => line.includes('"turn_timing"'))).toBe(true)
    // The toggle's off path clears the TIMING queue with the error queue:
    // nothing already queued may leave the machine on a quick off/on cycle.
    applyErrorReportingToggle(false)
    expect(getTimingQueueLengthForTests()).toBe(0)
    applyErrorReportingToggle(true)
    expect(getTimingQueueLengthForTests()).toBe(0)
    clearTimingQueue()
  })
})
