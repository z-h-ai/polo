/**
 * POO-222 K4 — native Electron E2E host for automatic error reporting.
 *
 * Bundles the PRODUCTION main-process wiring (initErrorReporting first, then
 * the diagnostic log whose records it forwards, the desktop identity, and the
 * toggle channel from the shipped system handlers) against a throwaway
 * POLO_AI_CONFIG_DIR, and drives the PRODUCTION renderer (login page →
 * AdminLoginStep) through the production preload — the same way
 * apps/electron/e2e/support-report/main.ts does. Every RPC below travels
 * renderer → preload → local WsRpcServer → production handler; the main
 * process never opens a client connection of its own (POO-227 fix 4): a
 * WsRpcClient created inside the Electron main process stalled its whole
 * event loop on this SDK/transport combination — no timer fired again, not
 * even the watchdog — so the host hung for good right after its first
 * `invoke`.
 *
 * Modes (argv[5]); argv[6] is the ingest URL ('' = not configured):
 * - `reporting`: the ingest URL is the runner's loopback receiver. Covers the
 *   startup status record, a `console.error` carrying labeled and unlabeled
 *   credentials (POO-227 P1), the abnormal previous exit (run marker
 *   pre-seeded by the runner), a main-process and a renderer uncaught
 *   exception, a credential check failure, a refused sign-in, a post-login
 *   sync failure on the signed-in account (POO-227 P2: that event must carry
 *   the account hash), a refused attempt for another account while that one
 *   is still signed in (POO-227, third round: the failure event must carry
 *   no account hash, the event after it the signed-in account's again), and
 *   the settings toggle through its production RPC channel — off stops the
 *   envelopes AND the mirror (one batch is queued while on, the toggle stays
 *   off past the mirror's 10 s flush interval, and neither the queued batch
 *   nor the off-window captures reach the recorder: CERR-03 with the
 *   POO-343 review P2-4 hold), on resumes them.
 * - `unconfigured`: no ingest URL. The app works as usual — the login page,
 *   a refused and an accepted sign-in — while the receiver sees nothing.
 * - `queue-stage`: the ingest URL is a closed port; one capture lands in the
 *   offline queue — asserted on disk before the toggle goes off, so the
 *   purge below has something to purge — then the toggle goes off (purge +
 *   gate) and the queue directory must be gone.
 * - `queue-after`: the same config directory, ingest URL back on the
 *    receiver, toggle re-enabled. The purged queue must never arrive — the
 *    host checks that nothing of it survived on disk, then stays alive past
 *    the offline transport's startup retry and post-send drain so a surviving
 *    envelope would have had every chance to arrive — and a fresh capture
 *    must.
 * - `early` (POO-420 PERF2A-04): with the renderer SDK now behind a lazy
 *    chunk, three captures happen on the LOGIN page — before the shell could
 *    be ready and before the chunk can have loaded. The ordering is
 *    constructive: one scripted evaluation arms three sequential timers (an
 *    uncaught exception, then an unhandled rejection, then a
 *    credential-carrying console.error), and the first capture triggers the
 *    chunk's load, whose request the debugger's Fetch hold parks — a hold
 *    that never fires fails the run (POO-420 review item 2). Each capture
 *    must reach the receiver scrubbed (asserted by the runner), the console
 *    line must print exactly once (the replay prints nothing), and no sign-in
 *    ever happens.
 * - `boundary` (POO-420 item B): once the shell is up (a signed-in
 *    workbench), a component OUTSIDE any nested boundary is crashed — a
 *    boolean `useState` updater that ALWAYS throws, dispatched on the React
 *    fiber reached from a stable `data-testid` (an always-throwing updater is
 *    required because React evaluates the updater eagerly and again during
 *    render). React logs the boundary-caught error through `console.error`
 *    BEFORE `RootErrorBoundary.componentDidCatch` runs, so the crash must
 *    arrive at the receiver as exactly ONE event carrying the root boundary's
 *    mechanism and component stack (the item-B `beforeSend` merge), and the
 *    root crash fallback must render.
 *
 * Every wait is bounded and names what it waited for; the watchdog at the
 * bottom is the last resort, and the runner holds its own. Everything
 * observable happens on the runner's loopback fixture
 * (scripts/electron-error-reporting-e2e.ts): it answers the admin auth
 * routes and records every Sentry Envelope POST. No cloud service is
 * contacted.
 */
import { app, BrowserWindow, ipcMain } from 'electron'
import log from 'electron-log/main'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Workspace } from '@polo-ai/core/types'
import { readDiagTail, writeDiagEvent } from '@polo-ai/shared/diagnostics'
import { registerCoreRpcHandlers } from '@polo-ai/server-core/handlers/rpc'
import { WsRpcServer } from '@polo-ai/server-core/transport'
import * as Sentry from '@sentry/electron/main'
// The packaged-build signal the mirror and the logger module resolve (round 2,
// item 10: the HandlerDeps stub now reports the real value instead of a stale
// `true`).
import { isDebugMode } from '../../src/main/logger'
import { registerSystemGuiHandlers } from '../../src/main/handlers/system'
import { registerShellBridge } from '../../src/main/shell-bridge'
import type { HandlerDeps } from '../../src/main/handlers/handler-deps'
import { initAdminClientIdentity, initDiagEvents, recordCredentialCheck, shutdownDiagEvents } from '../../src/main/diag-events'
import { initErrorReporting, isErrorReportingEnabled, startErrorReportingForwarding } from '../../src/main/error-reporting'
// The mirror sink's idle flush cadence (exported for the flush-ordering wait
// below, so the harness reads the real constant instead of a copy).
import { ERROR_EVENT_SINK_FLUSH_INTERVAL_MS } from '../../src/main/error-event-sink'

const preloadPath = process.argv[2]
const rendererHtmlPath = process.argv[3]
const fixtureBaseUrl = process.argv[4]
const mode = process.argv[5] ?? 'reporting'
// '' (unconfigured) or a loopback DSN the runner owns.
const ingestUrl = process.argv[6]?.trim() || undefined

const requestedConfigDirectory = process.env.POLO_AI_CONFIG_DIR
if (!preloadPath || !rendererHtmlPath || !fixtureBaseUrl || !requestedConfigDirectory) {
  throw new Error('Error reporting E2E runtime configuration is incomplete')
}
if (process.env.POLO_AI_SHARED_CREDENTIALS_DIR) {
  throw new Error('Error reporting E2E refuses to run with POLO_AI_SHARED_CREDENTIALS_DIR set')
}
const configDirectory = requestedConfigDirectory

/**
 * Fixture values the receiver must never see verbatim (OBS-RPT-03). All of
 * them are obvious fakes; the passwords are no one's. Each rides on a shape
 * a redaction rule can recognize — a label, a JWT, a code — because an
 * arbitrary word is not a credential to any rule.
 */
const MAIN_UNCAUGHT_SECRET = 'Hunter2MainSecret'
const RENDERER_UNCAUGHT_SECRET = 'Hunter2RendererSecret'
const TOGGLE_OFF_SECRET = 'Hunter2ToggleSecret'
const FAKE_VERIFICATION_CODE = '739104'
/**
 * POO-227 P1: one `console.error` line with a labeled token, a labeled
 * password, an unlabeled JWT shape and a mobile number. Its message, its
 * `extra.arguments` and the console breadcrumb's `data.arguments` all carry
 * it; none may leave the machine as written.
 */
const CONSOLE_MARKER = 'e2e console marker'
const CONSOLE_LINE = `${CONSOLE_MARKER} token=e2e-fake-token-0123456789abcdef password=hunter2-console eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJlMmUtZmFrZSJ9.c2lnbmF0dXJlLWZha2U call 13900000000`
/** Fragments of the shipped zh-Hans copy the login page shows (pinned by the renderer, POO-41). */
// POO-401: a refused sign-in is a poll 401 — the retry budget runs out and
// the error area shows the generic copy carrying the code.
const COPY = { invalidCredentials: 'invalid_credentials' }
/**
 * POO-227 (third round): a refused attempt for another account while this
 * one is still signed in. Written in the login handler's own record order
 * with a code of its own, so the receiver can tell it from the UI's refused
 * sign-in earlier in the run (nobody was signed in for that one).
 */
const REFUSED_SWITCH_ERROR_CODE = 'E2E_SWITCH_REFUSED'
/** The uncaught exception captured right after that refusal: the signed-in account's event again. */
const AFTER_SWITCH_MARKER = 'uncaught after the refused account switch'

// Chromium storage and the main-process log stay inside the throwaway
// directory, never in the user's profile. Before Sentry reads `userData`.
for (const directory of ['user-data', 'logs']) {
  mkdirSync(join(configDirectory, directory), { recursive: true })
}
app.setPath('userData', join(configDirectory, 'user-data'))
app.setPath('logs', join(configDirectory, 'logs'))
log.transports.file.resolvePathFn = () => join(configDirectory, 'logs', 'main.log')
/** The SDK's offline queue for this host: `<userData>/sentry/queue`. */
const queueDirectory = join(configDirectory, 'user-data', 'sentry', 'queue')
/**
 * How long `queue-after` stays alive after re-enabling. The offline
 * transport retries its queue 5 s after init (`START_DELAY`,
 * `@sentry/core/build/cjs/transports/offline.js`) and drains it again 100 ms
 * after every successful send; the host used to exit inside 2 s of
 * re-enabling, before either could run, so a queue that survived the purge
 * was never given the chance to arrive (POO-227). Past both, with slack.
 */
const QUEUE_DRAIN_HOLD_MS = 6_500

// Production startup order (apps/electron/src/main/index.ts): error reporting
// first, then the diagnostic log whose records the forwarding listens to, then
// the status record, then the desktop identity.
initErrorReporting({
  ingestUrl,
  environment: 'development',
  release: app.getVersion(),
  build: 'e2e-build',
})
const diagRun = initDiagEvents()
startErrorReportingForwarding()
initAdminClientIdentity()

// The production main/index.ts handler: forward to Sentry explicitly. It also
// keeps the SDK's own fatal-error dialog out of the run — that dialog is
// shown when the SDK's handler is the only one besides Electron's, and it
// blocks the main process until dismissed.
process.on('uncaughtException', (error) => {
  console.error('[e2e main uncaught]', error instanceof Error ? error.message : String(error))
  Sentry.captureException(error)
})

const workspace: Workspace = {
  id: 'error-reporting-e2e-workspace',
  name: 'Error Reporting E2E',
  slug: 'error-reporting-e2e',
  rootPath: join(configDirectory, 'workspace'),
  createdAt: Date.now(),
}

const rpcServer = new WsRpcServer({ host: '127.0.0.1', port: 0 })
const logger = {
  info: (...args: unknown[]) => console.log(...args),
  warn: (...args: unknown[]) => console.warn(...args),
  error: (...args: unknown[]) => console.error(...args),
  debug: () => {},
}

let window: BrowserWindow | null = null
let completed = false

/** Any property of the dependency is callable; the listed ones answer something useful. */
function safeMethodProxy(overrides: Record<string, unknown>): object {
  return new Proxy(overrides, {
    get(target, property) {
      if (typeof property === 'string' && property in target) {
        return target[property]
      }
      return () => undefined
    },
  })
}

function createHandlerDependencies(): HandlerDeps {
  const sessionManager = safeMethodProxy({
    waitForInit: async () => {},
    getWorkspaces: () => [workspace],
    getSessions: () => [],
    getUnreadSummary: () => ({ totalUnread: 0, byWorkspace: {} }),
    setupConfigWatcher: () => {},
    clearActiveViewingSession: () => {},
    getSessionPermissionModeState: async () => ({ mode: 'ask', modeVersion: 0 }),
  })
  const windowManager = safeMethodProxy({
    getWorkspaceForWindow: () => workspace.id,
    updateWindowWorkspace: () => true,
    registerWindow: () => {},
    getWindowByWebContentsId: () => window,
    getAllWindowsForWorkspace: () => (window ? [window] : []),
  })

  return {
    sessionManager,
    oauthFlowStore: safeMethodProxy({}),
    windowManager,
    browserPaneManager: safeMethodProxy({ listInstances: () => [], getInstances: () => [] }),
    platform: {
      appRootPath: process.cwd(),
      resourcesPath: process.cwd(),
      isPackaged: false,
      appVersion: app.getVersion(),
      // Round 2 (item 10): the real signal, not a stale `true` — with
      // POLO_AI_IS_PACKAGED=true (what the runner launches this host with)
      // this is false, exactly as a packaged build reports. Note: the
      // session manager's debug-mode payload
      // (SessionManager: `debugMode: _platform?.isDebugMode ? … : undefined`)
      // therefore becomes undefined in e2e runs, matching a packaged build;
      // no e2e assertion reads it.
      isDebugMode,
      logger,
      systemDarkMode: () => false,
      imageProcessor: { getMetadata: async () => null, process: async () => Buffer.from('') },
      showItemInFolder: () => {},
      openPath: async () => {},
    },
  } as unknown as HandlerDeps
}

function installBootstrapIpc(): void {
  // The production preload reads these synchronously on init. The WS port is
  // the host's own server: the renderer's RPC goes over it (same stubs as the
  // support-report E2E host).
  ipcMain.on('__get-web-contents-id', event => { event.returnValue = event.sender.id })
  ipcMain.on('__get-ws-port', event => { event.returnValue = rpcServer.port })
  ipcMain.on('__get-ws-token', event => { event.returnValue = '' })
  ipcMain.on('__get-workspace-id', event => { event.returnValue = workspace.id })
  ipcMain.on('__get-workspace-remote-config', event => { event.returnValue = null })
  ipcMain.handle('__dialog:showMessageBox', async () => ({ response: 0, checkboxChecked: false }))
  ipcMain.handle('__dialog:showOpenDialog', async () => ({ canceled: true, filePaths: [] }))
  ipcMain.handle('__browser:invoke', async () => null)
  // Same wiring as production (POO-300): the preload forwards the shell capabilities to the
  // main-process bridge; the shell itself is stubbed so no Finder / default app is ever opened.
  registerShellBridge({
    handle: ipcMain.handle.bind(ipcMain),
    shell: {
      showItemInFolder: () => undefined,
      openPath: async () => '',
    },
  })
}

/**
 * Poll `predicate` until it holds. Bounded, and the failure names what was
 * waited for — a hung E2E must say so, not sit there.
 */
async function waitFor(description: string, predicate: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`)
}

async function evaluate<T>(source: string): Promise<T> {
  if (!window) throw new Error('Error reporting E2E window is unavailable')
  return window.webContents.executeJavaScript(source, true) as Promise<T>
}

async function waitForSelector(selector: string): Promise<void> {
  await waitFor(`selector ${selector}`, () => evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`))
}

async function waitForGone(selector: string): Promise<void> {
  await waitFor(`${selector} to disappear`, () => evaluate<boolean>(`!document.querySelector(${JSON.stringify(selector)})`))
}

async function click(selector: string): Promise<void> {
  await evaluate(`
    (() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!(element instanceof HTMLElement)) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
      element.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true, pointerType: 'mouse' }));
      element.click();
    })()
  `)
}

/** The renderer, on its login page: main.tsx module scope (the renderer's
 * early error hooks included) has run by now. `options.beforeLoad` runs after
 * the window exists and before the page loads — where the early mode parks
 * the Sentry chunk requests; `options.onConsoleMessage` sees every console
 * line (the early mode counts its marker's prints). */
async function openRenderer(options: {
  beforeLoad?: () => Promise<void>
  onConsoleMessage?: (message: string) => void
} = {}): Promise<void> {
  window = new BrowserWindow({
    width: 1280,
    height: 800,
    useContentSize: true,
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, preload: preloadPath, sandbox: false },
  })
  let rendererErrors = 0
  // Electron 39 passes one details object (the positional form is deprecated).
  window.webContents.on('console-message', (details) => {
    options.onConsoleMessage?.(details.message)
    // Errors only, and not a flood: enough to see what the page complained about.
    if (details.level === 'error' && rendererErrors < 20) {
      rendererErrors += 1
      console.warn('[production-renderer]', details.message.slice(0, 300))
    }
  })
  await options.beforeLoad?.()
  await window.loadFile(rendererHtmlPath)
  await waitForLoginPage()
}

async function waitForLoginPage(): Promise<void> {
  // POO-420 A2: the renderer SDK no longer initializes at main.tsx module
  // scope — what has run by now is the module scope with the error-reporting
  // facade's early hooks installed.
  await waitForSelector('[data-testid="admin-login-step"]')
  // POO-401: the browser start button renders only after config discovery.
  await waitForSelector('[data-testid="admin-browser-login-start"]')
  await new Promise(resolve => setTimeout(resolve, 300))
}

/** POO-401: mint a flow and hold on the waiting block (the fixture's poll
 * decides from here — ready under accept, 401 under reject). */
async function startBrowserSignIn(): Promise<void> {
  await waitFor('the browser login button is clickable', () => evaluate<boolean>(
    `document.querySelector('[data-testid="admin-browser-login-start"]')?.hasAttribute('disabled') === false`,
  ))
  await click('[data-testid="admin-browser-login-start"]')
  await waitForSelector('[data-testid="admin-browser-login-waiting"]')
}

/** The refused sign-in: the poll 401 exhausts the retry budget and the page
 * states the reason (the generic copy carries the code). */
async function refuseSignIn(): Promise<void> {
  await startBrowserSignIn()
  await waitFor('the sign-in error on the login page', () => evaluate<boolean>(
    `document.querySelector('[data-testid="admin-login-step"] [role="alert"]')?.textContent?.includes(${JSON.stringify(COPY.invalidCredentials)}) === true`,
  ))
}

async function signInThroughProductionUi(): Promise<void> {
  await startBrowserSignIn()
  // The click only starts the flow; the wizard leaves once the poll answered
  // ready and the session was persisted.
  await waitForGone('[data-testid="onboarding-wizard"]')
  await waitForSelector('[data-testid="home-directory-title"]')
}

/** Fixture knobs (scripts/electron-error-reporting-e2e.ts). */
async function setControl(next: Record<string, string>): Promise<void> {
  const response = await fetch(`${fixtureBaseUrl}/__e2e/control`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(next),
  })
  if (!response.ok) throw new Error(`Fixture control refused: ${response.status}`)
}

/** What the runner's receiver recorded for one envelope POST (the fields the host reads). */
interface RecordedEnvelope {
  /** Item headers' types, so a failed run can show whether only events were sent. */
  itemTypes: string[]
  events: Array<Record<string, unknown>>
}

/** What the runner's receiver has recorded so far. */
async function readFixtureEnvelopes(): Promise<{ requestCount: number; envelopes: RecordedEnvelope[] }> {
  const response = await fetch(`${fixtureBaseUrl}/__e2e/envelopes`)
  if (!response.ok) throw new Error(`Envelope read refused: ${response.status}`)
  return await response.json() as { requestCount: number; envelopes: RecordedEnvelope[] }
}

/** How many `/api/client-errors` mirror POSTs the fixture has received (POO-343). */
async function readClientErrorsCount(): Promise<number> {
  const response = await fetch(`${fixtureBaseUrl}/__e2e/client-errors`)
  if (!response.ok) throw new Error(`Client-errors read refused: ${response.status}`)
  const body = await response.json() as { posts: unknown[] }
  return body.posts.length
}

/**
 * Wait until the mirror's post count has held still: a batch already in
 * flight when the toggle flips must have landed before the off-window's
 * before/after comparison means anything.
 */
async function waitForMirrorQuiet(quietMs = 2_000, timeoutMs = 15_000): Promise<number> {
  const deadline = Date.now() + timeoutMs
  let stableSince = Date.now()
  let last = await readClientErrorsCount()
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 200))
    const current = await readClientErrorsCount()
    if (current !== last) {
      last = current
      stableSince = Date.now()
      continue
    }
    if (Date.now() - stableSince >= quietMs) return last
  }
  throw new Error(`The mirror did not fall quiet within ${timeoutMs}ms (last post count ${last})`)
}

async function fixtureHasEvent(fragment: string): Promise<boolean> {
  const { envelopes } = await readFixtureEnvelopes()
  return envelopes.some(envelope => envelope.events.some(event => JSON.stringify(event).includes(fragment)))
}

async function waitForEventAtReceiver(description: string, fragment: string): Promise<void> {
  await waitFor(description, () => fixtureHasEvent(fragment), 15_000)
}

/**
 * Resolve with the receiver's request count once it has held still for
 * `quietMs`: the gate check below compares counts, so an envelope already in
 * flight from an earlier step must have landed first.
 */
async function waitForQuietReceiver(quietMs = 1_000, timeoutMs = 15_000): Promise<number> {
  const deadline = Date.now() + timeoutMs
  let stableSince = Date.now()
  let last = (await readFixtureEnvelopes()).requestCount
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 200))
    const current = (await readFixtureEnvelopes()).requestCount
    if (current !== last) {
      last = current
      stableSince = Date.now()
      continue
    }
    if (Date.now() - stableSince >= quietMs) return last
  }
  throw new Error(`The receiver did not fall quiet within ${timeoutMs}ms (last request count ${last})`)
}

/** The startup status record, as the diagnostic log on disk states it. */
async function waitForStatusRecord(configured: boolean): Promise<void> {
  const expected = `"configured":${configured}`
  await waitFor(`the error_reporting_status record (${expected}) in the diagnostic log`, () =>
    readDiagTail(200).some(line => line.includes('error_reporting_status') && line.includes(expected)),
  )
}

/**
 * OBS-RPT-02: the "发送错误报告" toggle through its production RPC channel
 * (renderer → preload → production system handler), read back both where it
 * is persisted and where it gates the transport.
 */
async function setReportingThroughProductionChannel(enabled: boolean): Promise<void> {
  const persisted = await evaluate<boolean>(`(async () => {
    await window.electronAPI.setErrorReportingEnabled(${enabled})
    return window.electronAPI.getErrorReportingEnabled()
  })()`)
  if (persisted !== enabled) throw new Error(`The toggle did not stick through the production channel: ${persisted} != ${enabled}`)
  if (isErrorReportingEnabled() !== enabled) throw new Error(`The transport gate did not follow the toggle: ${isErrorReportingEnabled()} != ${enabled}`)
}

async function throwRendererUncaught(secret: string): Promise<void> {
  // Outside any handler, so the renderer's global handlers capture it.
  await evaluate(`setTimeout(() => { throw new Error(${JSON.stringify(`renderer uncaught token=${secret} 验证码：${FAKE_VERIFICATION_CODE}`)}) })`)
}

/**
 * PERF2A-04 — the early-error scenario (POO-420 A2): the renderer Sentry SDK
 * no longer loads with the first screen; it loads once the shell is fully
 * ready — or immediately, when something reports while it is absent. Here the
 * renderer reports three captures while it is still on the LOGIN page (the
 * app cannot be ready, so the lazy chunk is guaranteed not to have loaded —
 * and the debugger's Fetch hold below keeps its requests parked regardless):
 * an uncaught exception, an unhandled rejection and a credential-carrying
 * `console.error`. The facade must queue all three, trigger the load, and
 * replay them — scrubbed, with the global-handler mechanisms, in capture
 * order (asserted by the runner); the console line must have printed ONCE
 * (the replay goes through the SDK-wrapped console.error without printing a
 * second time).
 */
const EARLY_UNCAUGHT_MARKER = 'e2e early uncaught'
const EARLY_REJECTION_MARKER = 'e2e early rejection'
const EARLY_CONSOLE_MARKER = 'e2e early console marker'
const EARLY_UNCAUGHT_SECRET = 'e2e-early-token-0fedcba987654321'
const EARLY_REJECTION_SECRET = 'e2e-early-password-hunter2-early'
const EARLY_CONSOLE_SECRET = 'e2e-early-console-token-fedcba9876543210'

/**
 * The Fetch hold's url pattern: the renderer's Sentry lazy chunk, derived from
 * the built renderer's Vite manifest (POO-420 review item 2). The former
 * `*sentry*` pattern would park ANY request whose path merely contains
 * "sentry"; the manifest names the exact chunk file
 * (`assets/sentry-lazy-<hash>.js`), so only its fetch is held.
 */
function sentryLazyChunkPattern(): string {
  const manifestPath = join(dirname(rendererHtmlPath), '.vite', 'manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, { file?: string }>
  const entry = Object.values(manifest).find(asset => typeof asset.file === 'string' && /sentry-lazy-[^/]*\.js$/.test(asset.file))
  if (!entry?.file) throw new Error(`The renderer manifest has no sentry-lazy chunk entry: ${manifestPath}`)
  return `*${entry.file}`
}

async function runEarly(): Promise<void> {
  const chunkPattern = sentryLazyChunkPattern()
  // Hold the renderer's Sentry lazy chunk request (Fetch.requestPaused), the
  // way the perf harness holds the pinyin chunk. The hold is not decorative:
  // the scenario's first capture is what TRIGGERS the SDK chunk's load, and
  // the bounded check below fails the run unless the interception really
  // parked that request (a no-op file-scheme interception is a failed run
  // now, not a quietly weaker test).
  const heldRequests = new Set<string>()
  let debuggerAttached = false
  const holdChunkRequests = async (): Promise<void> => {
    const webContents = window!.webContents
    webContents.debugger.attach('1.3')
    await webContents.debugger.sendCommand('Fetch.enable', {
      patterns: [{ urlPattern: chunkPattern, requestStage: 'Request' }],
    })
    debuggerAttached = true
    webContents.debugger.on('message', (_event, method, params) => {
      if (method !== 'Fetch.requestPaused') return
      const requestId = (params as { requestId?: string } | undefined)?.requestId
      if (requestId) {
        heldRequests.add(requestId)
        console.log(JSON.stringify({ event: 'error_reporting_e2e_early_chunk_held', requestId }))
      }
    })
  }
  let earlyConsolePrints = 0
  await openRenderer({
    beforeLoad: holdChunkRequests,
    onConsoleMessage: (message) => {
      if (message.includes(EARLY_CONSOLE_MARKER)) earlyConsolePrints += 1
    },
  })
  // The three pre-load captures, in this order — the runner asserts this
  // order on the receiver. The ordering is CONSTRUCTIVE (review item 2): one
  // scripted evaluation arms three sequential timers, so the uncaught error
  // fires before the rejection before the console.error, no matter how the
  // individual executeJavaScript calls would have been scheduled. Each
  // capture queues (the chunk is held above) and triggers the SDK load. The
  // third timer sets a marker AFTER its console.error — the host below waits
  // for that marker before releasing the chunk (review item 7), so all three
  // captures are provably queued before the SDK load can complete.
  await evaluate(`
    (() => {
      setTimeout(() => { throw new Error(${JSON.stringify(`${EARLY_UNCAUGHT_MARKER} token=${EARLY_UNCAUGHT_SECRET} 验证码：${FAKE_VERIFICATION_CODE}`)}) }, 0)
      setTimeout(() => { Promise.reject(new Error(${JSON.stringify(`${EARLY_REJECTION_MARKER} password=${EARLY_REJECTION_SECRET}`)})) }, 40)
      setTimeout(() => {
        console.error(${JSON.stringify(`${EARLY_CONSOLE_MARKER} token=${EARLY_CONSOLE_SECRET} password=${EARLY_REJECTION_SECRET}`)})
        window.__earlyE2eAllCapturesQueued = true
      }, 80)
    })()
    true
  `)

  // Review item 2: the hold itself is asserted — if the first capture did not
  // park the chunk request within this bounded wait, the scenario lost its
  // "captured before the SDK load" premise and the run must fail.
  await waitFor('the Sentry chunk request to be held by the debugger', () => heldRequests.size > 0, 10_000)

  // Review item 7: do not release on the hold alone — wait until the THIRD
  // timer has fired (its console.error queued) so releasing can never race
  // ahead of the last pre-load capture.
  await waitFor('the third early timer to fire (all three captures queued)', () =>
    evaluate<boolean>('window.__earlyE2eAllCapturesQueued === true'), 10_000)

  // Release the parked chunk requests so the load can complete and replay.
  if (debuggerAttached) {
    const webContents = window!.webContents
    for (const requestId of heldRequests) {
      await webContents.debugger.sendCommand('Fetch.continueRequest', { requestId }).catch(() => {})
    }
    await webContents.debugger.sendCommand('Fetch.disable').catch(() => {})
    webContents.debugger.removeAllListeners('message')
    webContents.debugger.detach()
    console.log(JSON.stringify({ event: 'error_reporting_e2e_early_released', held: heldRequests.size }))
  }

  await waitForEventAtReceiver('the early uncaught exception at the receiver', EARLY_UNCAUGHT_MARKER)
  await waitForEventAtReceiver('the early unhandled rejection at the receiver', EARLY_REJECTION_MARKER)
  await waitForEventAtReceiver('the early console.error at the receiver', EARLY_CONSOLE_MARKER)

  if (earlyConsolePrints !== 1) {
    throw new Error(`The early console line printed ${earlyConsolePrints} time(s); it must print exactly once (the replay prints nothing)`)
  }
  console.log(JSON.stringify({ event: 'error_reporting_e2e_early_host_verified', earlyConsolePrints, heldChunkRequests: heldRequests.size }))
}

/**
 * POO-420 item B — the boundary-crash scenario: crash a workbench component
 * that sits under no nested boundary, and expect the ROOT boundary's
 * fallback plus exactly one well-formed crash event at the receiver.
 */
const BOUNDARY_CRASH_MARKER = 'e2e root boundary crash'
/** The zh-Hans copy of `errors.crash.title` (CrashFallback), the root boundary's fallback. */
const CRASH_FALLBACK_TITLE = '出了点问题'

/** The `data-testid`s of crashable workbench components, nearest-first. */
const BOUNDARY_CRASH_TARGETS = ['home-directory-title', 'project-tab-name'] as const

async function runBoundary(): Promise<void> {
  await setControl({ login: 'accept', sync: 'ok' })
  await openRenderer()
  // The shell must be UP: a signed-in workbench (the root boundary wraps all
  // of it, and the crash target lives in the workbench, not the login page).
  await signInThroughProductionUi()
  // Give the shell-ready idle callback time to load the renderer SDK, so the
  // crash exercises the live capture path (the queued-replay path is covered
  // by the real-SDK unit tests and yields the same event either way).
  await new Promise(resolve => setTimeout(resolve, 3_000))

  // Dispatch an ALWAYS-throwing boolean useState updater on the fiber reached
  // from a stable testid. React evaluates the updater eagerly AND again
  // during render, so it must throw every time; the throw during render is
  // what the root boundary catches.
  const dispatched = await evaluate<boolean>(`
    (() => {
      const thrower = () => { throw new Error(${JSON.stringify(BOUNDARY_CRASH_MARKER)}) }
      for (const testId of ${JSON.stringify([...BOUNDARY_CRASH_TARGETS])}) {
        const element = document.querySelector('[data-testid="' + testId + '"]')
        if (!element) continue
        const fiberKey = Object.keys(element).find((key) => key.startsWith('__reactFiber$'))
        if (!fiberKey) continue
        let fiber = element[fiberKey]
        for (let hop = 0; hop < 12 && fiber; hop += 1) {
          if (typeof fiber.type === 'function') {
            let hook = fiber.memoizedState
            for (let index = 0; index < 30 && hook; index += 1) {
              if (hook.queue && typeof hook.queue.dispatch === 'function') {
                hook.queue.dispatch(thrower)
                return true
              }
              hook = hook.next
            }
          }
          fiber = fiber.return
        }
      }
      return false
    })()
  `)
  if (!dispatched) {
    throw new Error(`Could not dispatch the always-throwing updater from any of ${JSON.stringify(BOUNDARY_CRASH_TARGETS)}`)
  }
  console.log(JSON.stringify({ event: 'error_reporting_e2e_boundary_dispatched' }))

  // The root boundary's fallback must render (the crash was caught at the
  // root, not swallowed or caught by a nested boundary).
  await waitFor('the root crash fallback to render', () => evaluate<boolean>(
    `document.body.textContent.includes(${JSON.stringify(CRASH_FALLBACK_TITLE)})`,
  ))

  // Exactly one well-formed crash event at the receiver (mechanism and
  // component stack asserted by the runner on the recorded envelopes).
  await waitForEventAtReceiver('the root boundary crash event at the receiver', BOUNDARY_CRASH_MARKER)
  console.log(JSON.stringify({ event: 'error_reporting_e2e_boundary_host_verified', marker: BOUNDARY_CRASH_MARKER }))
}

async function runReporting(): Promise<void> {
  // The fixture's knobs are shared by every launch of one runner run; start
  // from "the server refuses the sign-in".
  await setControl({ login: 'reject', sync: 'ok' })
  await openRenderer()
  await waitForStatusRecord(true)

  // OBS-RPT-04: the marker the runner pre-seeded is reported as a plain event.
  await waitForEventAtReceiver('the abnormal-exit event at the receiver', 'Previous run exited abnormally')

  // POO-227 P1: the console line in message, `extra.arguments` and the
  // console breadcrumb, each of which must arrive redacted.
  await evaluate(`console.error(${JSON.stringify(CONSOLE_LINE)})`)
  await waitForEventAtReceiver('the console.error event at the receiver', CONSOLE_MARKER)

  // POO-343 review round 2 (N1/N2, item 10): electron-level coverage of the
  // logged_error mirror, through the REAL electron-log this host loaded (the
  // mirror is installed at import in packaged mode). A path-bearing Error
  // produces exactly one record with a pathless summary; the page-crafted
  // errorHandler IPC command — the shape electron-log's main handler feeds
  // processMessage — produces none.
  const mirrorProbe = new Error("EACCES: permission denied, open '/Users/alice/Projects/secret/notes.md'")
  ;(mirrorProbe as { code?: string }).code = 'EACCES'
  log.error('e2e logged_error probe', mirrorProbe)
  ;(log as unknown as { processMessage: (message: Record<string, unknown>) => void }).processMessage({
    cmd: 'errorHandler',
    error: { message: 'forged renderer error token=e2e-forged-token-0123456789', code: 'E2E_FORGED' },
    errorName: 'E2EForged',
  })
  const loggedErrors = readDiagTail(500)
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(record => record.event === 'logged_error')
  const probeRecords = loggedErrors.filter(record => (record.errorSummary as string).includes('e2e logged_error probe'))
  if (probeRecords.length !== 1) {
    throw new Error(`Expected exactly one logged_error record for the mirror probe, got ${probeRecords.length}: ${JSON.stringify(loggedErrors).slice(0, 400)}`)
  }
  const probeSummary = probeRecords[0]!.errorSummary as string
  if (!probeSummary.includes('errno=EACCES')) throw new Error(`The mirror probe summary is not pathless: ${probeSummary}`)
  if (probeSummary.includes('/Users/alice') || probeSummary.includes('notes.md') || probeSummary.includes('stack')) {
    throw new Error(`The mirror probe summary carries path or stack content: ${probeSummary}`)
  }
  const forgedRecords = loggedErrors.filter(record =>
    JSON.stringify(record).includes('E2E_FORGED') || (record.errorSummary as string).includes('forged renderer error'))
  if (forgedRecords.length !== 0) {
    throw new Error(`The forged errorHandler command minted logged_error record(s): ${JSON.stringify(forgedRecords)}`)
  }

  // OBS-RPT-03 (main side): the production uncaughtException handler forwards
  // its secrets through the scrubbing pipeline.
  setTimeout(() => { throw new Error(`main uncaught password=${MAIN_UNCAUGHT_SECRET} 验证码：${FAKE_VERIFICATION_CODE}`) }, 0)
  await waitForEventAtReceiver('the main-process uncaught exception at the receiver', 'main uncaught')

  // OBS-RPT-03 (renderer side): the production renderer bundle captures it.
  // POO-227: first one log line and one warning — the renderer's console
  // breadcrumbs must keep the warning and drop the log line (asserted on the
  // receiver, on the event this throw produces).
  await evaluate(`console.log('renderer log crumb probe'); console.warn('renderer warn crumb probe')`)
  await throwRendererUncaught(RENDERER_UNCAUGHT_SECRET)
  await waitForEventAtReceiver('the renderer uncaught exception at the receiver', 'renderer uncaught')

  // OBS-RPT-01: a credential check failure, written through the production
  // writer the startup health check uses (issue types only).
  recordCredentialCheck(false, ['unreadable'])
  await waitForEventAtReceiver('the credential check failure at the receiver', 'Credential check failed')

  // OBS-RPT-01: a real refused sign-in through the production UI, fixture
  // answering 401 — the failure carries its stage and error code.
  await refuseSignIn()
  await waitForEventAtReceiver('the refused sign-in event at the receiver', 'Login failed (server check)')

  // POO-227 P2: an accepted sign-in whose post-login sync fails. The sync
  // failure is written before `admin_login_finished`, so this event is the
  // one that used to go out without the account hash.
  await setControl({ login: 'accept', sync: 'fail' })
  await startBrowserSignIn()
  await waitForEventAtReceiver('the post-login sync failure at the receiver', 'Post-login sync failed')
  // POO-401: the refused sign-in's poll budget (six 401 rounds) mints five
  // extra "Login failed (server check)" mirror events, so the queue's
  // flush-at-10 boundary moved ahead of this capture — the sync-failure
  // event now rides the NEXT batch, whose idle timer must fire before the
  // toggle-off below, or CERR-03's queue drop would swallow it. One flush
  // interval past this point guarantees the batch carrying it has left.
  await new Promise(resolve => setTimeout(resolve, ERROR_EVENT_SINK_FLUSH_INTERVAL_MS + 3_000))

  // POO-227 (third round): the signed-in user tries another account and the
  // server refuses. The login handler's own record order, with this account
  // still in the store throughout — the shape that leaked its hash onto the
  // failure event in the bundled build. The event must carry no account
  // hash, and the event captured right after it must carry this account's
  // again (both asserted on the receiver by the runner).
  await waitForGone('[data-testid="onboarding-wizard"]')
  await waitFor('the successful admin_login_finished record in the diagnostic log', () =>
    readDiagTail(200).some(line => line.includes('"event":"admin_login_finished"') && line.includes('"ok":true')),
  )
  writeDiagEvent({ event: 'admin_login_started', method: 'password' })
  writeDiagEvent({ event: 'admin_login_server_result', method: 'password', ok: false, errorCode: REFUSED_SWITCH_ERROR_CODE, status: 401, durationMs: 5 })
  writeDiagEvent({ event: 'admin_login_finished', method: 'password', ok: false, errorCode: REFUSED_SWITCH_ERROR_CODE, status: 401 })
  await waitForEventAtReceiver('the refused account switch event at the receiver', REFUSED_SWITCH_ERROR_CODE)
  setTimeout(() => { throw new Error(AFTER_SWITCH_MARKER) }, 0)
  await waitForEventAtReceiver('the event captured after the refused account switch at the receiver', AFTER_SWITCH_MARKER)

  // OBS-RPT-02: off — nothing more leaves, from either process. First the
  // channel refuses anything that is not a boolean and leaves the toggle
  // as it was (POO-227).
  const refusedNonBoolean = await evaluate<boolean>(`(async () => {
    try { await window.electronAPI.setErrorReportingEnabled('not-a-boolean'); return false } catch { return true }
  })()`)
  if (!refusedNonBoolean || !isErrorReportingEnabled()) {
    throw new Error(`setErrorReportingEnabled accepted a non-boolean (refused: ${refusedNonBoolean}, enabled: ${isErrorReportingEnabled()})`)
  }
  const mirrorBeforeOff = await waitForMirrorQuiet()
  // POO-343 review (P2-4): give CERR-03 real coverage — one capture while
  // still ON queues a mirror batch (below the batch size, so its 10 s flush
  // timer is armed and nothing has left yet), then the toggle goes off and
  // STAYS off past the mirror's flush interval. A queued batch whose timer
  // fires while off must find the queue dropped; the off-window captures
  // must never be enqueued. The recorder's counts after the hold prove both.
  Sentry.captureException(new Error('mirror queued just before toggle off'))
  await waitForQuietReceiver()
  const envelopesBeforeOff = (await readFixtureEnvelopes()).requestCount
  const mirrorPostsBeforeOff = await readClientErrorsCount()
  await setReportingThroughProductionChannel(false)
  Sentry.captureException(new Error(`captured while toggle off password=${TOGGLE_OFF_SECRET}`))
  await evaluate(`console.error('renderer console while toggle off token=${TOGGLE_OFF_SECRET}')`)
  // The hold: longer than ERROR_EVENT_SINK_FLUSH_INTERVAL_MS (10 s), so a
  // queued batch's timer fires inside the off window.
  await new Promise(resolve => setTimeout(resolve, 11_500))
  const afterOff = (await readFixtureEnvelopes()).requestCount
  if (afterOff !== envelopesBeforeOff) {
    throw new Error(`Envelopes left while the toggle was off: ${envelopesBeforeOff} -> ${afterOff}`)
  }
  const mirrorAfterOff = await readClientErrorsCount()
  if (mirrorAfterOff !== mirrorPostsBeforeOff) {
    throw new Error(`Client-error batches left while the toggle was off: ${mirrorPostsBeforeOff} -> ${mirrorAfterOff}`)
  }
  // On again: reporting resumes.
  await setReportingThroughProductionChannel(true)
  Sentry.captureException(new Error('sent after toggle on'))
  await waitForEventAtReceiver('the event captured after re-enabling at the receiver', 'sent after toggle on')
}

async function runUnconfigured(): Promise<void> {
  await openRenderer()
  await waitForStatusRecord(false)

  // Without a client every capture is a no-op (OBS-RPT-05).
  Sentry.captureException(new Error(`unconfigured capture password=${MAIN_UNCAUGHT_SECRET}`))
  setTimeout(() => { throw new Error(`unconfigured uncaught password=${MAIN_UNCAUGHT_SECRET}`) }, 0)
  await new Promise(resolve => setTimeout(resolve, 300))

  // The app works as usual: a refused sign-in states its reason, an accepted
  // one reaches the workbench.
  await refuseSignIn()
  await setControl({ login: 'accept', sync: 'ok' })
  await signInThroughProductionUi()

  // The refused sign-in still left its local diagnostic trail.
  if (!readDiagTail(200).some(line => line.includes('admin_login_server_result'))) {
    throw new Error('The refused sign-in left no diagnostic record')
  }
  const { requestCount } = await readFixtureEnvelopes()
  if (requestCount !== 0) throw new Error(`The unconfigured run made ${requestCount} request(s)`)
}

async function runQueueStage(): Promise<void> {
  await openRenderer()
  // The ingest URL is a closed port: the envelope fails to send and is
  // persisted to the offline queue. Then the toggle goes off through the
  // production channel, which purges the queue and closes the gate.
  Sentry.captureException(new Error('queued while receiver down queue-stage-marker'))
  // Not vacuous: the envelope is really on disk — its body plus the index
  // — before anything is purged (POO-227: with the purge removed this mode
  // still passed, because nothing checked that a queue had formed at all).
  let stagedFiles: string[] = []
  await waitFor('the queued envelope on disk', () => {
    stagedFiles = existsSync(queueDirectory) ? readdirSync(queueDirectory).sort() : []
    return stagedFiles.length >= 2
  })
  // The SDK writes the body, then the index; give it time to finish both
  // before the purge can land between them, and well before its 5 s retry.
  await new Promise(resolve => setTimeout(resolve, 1_200))
  await setReportingThroughProductionChannel(false)
  // Right after the toggle: the directory is gone. (The SDK's own retry
  // timer, 5 s after the queueing, may recreate an empty index later — that
  // holds no envelope, and the process exits before it fires.)
  if (existsSync(queueDirectory)) {
    throw new Error(`The toggle-off did not purge the offline queue: ${JSON.stringify(readdirSync(queueDirectory))}`)
  }
  console.log(JSON.stringify({ event: 'error_reporting_e2e_queue_staged', files: stagedFiles }))
}

async function runQueueAfter(): Promise<void> {
  // On disk first, before this process's transport could have drained
  // anything (its startup retry runs 5 s after init): queue-stage's purge
  // must have outlived that process. A body file here is a queue the toggle
  // did not clear.
  const leftovers = existsSync(queueDirectory) ? readdirSync(queueDirectory) : []
  if (leftovers.length > 0) {
    throw new Error(`The offline queue survived the toggle-off: ${JSON.stringify(leftovers)}`)
  }
  await openRenderer()
  // The same config directory as queue-stage, ingest URL now the receiver,
  // toggle re-enabled. The purged queue must NOT resurrect; the fresh
  // capture must.
  await setReportingThroughProductionChannel(true)
  Sentry.captureException(new Error('queue-after fresh capture after reconfigure'))
  await waitForEventAtReceiver('the fresh capture at the receiver', 'queue-after fresh')
  // Hold the process open past the startup retry and the post-send drain
  // (see QUEUE_DRAIN_HOLD_MS): a surviving envelope is sent on either, and
  // the runner asserts on the receiver after the exit.
  const heldSince = Date.now()
  await new Promise(resolve => setTimeout(resolve, QUEUE_DRAIN_HOLD_MS))
  console.log(JSON.stringify({
    event: 'error_reporting_e2e_queue_after_held',
    heldMs: Date.now() - heldSince,
    requestCount: (await readFixtureEnvelopes()).requestCount,
  }))
}

async function run(): Promise<void> {
  registerCoreRpcHandlers(rpcServer, createHandlerDependencies())
  registerSystemGuiHandlers(rpcServer, createHandlerDependencies())
  await rpcServer.listen()
  installBootstrapIpc()

  switch (mode) {
    case 'reporting': await runReporting(); break
    case 'unconfigured': await runUnconfigured(); break
    case 'queue-stage': await runQueueStage(); break
    case 'queue-after': await runQueueAfter(); break
    case 'early': await runEarly(); break
    case 'boundary': await runBoundary(); break
    default: throw new Error(`Unknown mode: ${mode}`)
  }

  completed = true
  writeFileSync(join(configDirectory, 'e2e-run-complete'), `${JSON.stringify({ mode })}\n`)
  console.log(JSON.stringify({
    event: `error_reporting_e2e_pass_${mode}`,
    mode,
    ingestConfigured: ingestUrl !== undefined,
    prevRunExit: diagRun.prevRunExit,
  }))
  shutdownDiagEvents('e2e-complete')
  app.quit()
}

const timeout = setTimeout(() => {
  if (!completed) {
    console.error('Error reporting E2E timed out')
    writeFileSync(join(configDirectory, 'e2e-run-error'), 'timed out\n')
    setTimeout(() => app.exit(1), 200)
  }
}, 120_000)

/**
 * Facts for a failed run: what the transport queued offline, what the
 * receiver saw and what the diagnostic log says — what is needed to tell a
 * refused ingest endpoint from a missing capture.
 */
async function diagnose(): Promise<void> {
  const facts: Record<string, unknown> = { mode, ingestUrl }
  const probe = async (key: string, read: () => unknown | Promise<unknown>): Promise<void> => {
    try {
      facts[key] = await read()
    } catch (error) {
      facts[key] = `unavailable: ${String(error)}`
    }
  }
  await probe('queuedEnvelopes', () => (existsSync(queueDirectory) ? readdirSync(queueDirectory).length : 0))
  await probe('receiver', async () => {
    const { requestCount, envelopes } = await readFixtureEnvelopes()
    return {
      requestCount,
      itemTypes: envelopes.map(envelope => envelope.itemTypes),
      messages: envelopes.flatMap(envelope => envelope.events.map(event => event.message)),
    }
  })
  await probe('diagTail', () => readDiagTail(12))
  console.error('[e2e diagnose]', JSON.stringify(facts))
}

app.whenReady().then(run).catch(async (error) => {
  console.error(error)
  await diagnose()
  // Flush before the hard exit (a piped stderr may not drain otherwise).
  writeFileSync(join(configDirectory, 'e2e-run-error'), `${String(error)}\n`)
  setTimeout(() => app.exit(1), 200)
})

app.on('will-quit', () => {
  clearTimeout(timeout)
  rpcServer.close()
})
