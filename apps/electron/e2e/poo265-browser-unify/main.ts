/**
 * POO-265 unified-browser harness main process (skeleton, H0).
 *
 * Production code under test: BrowserPaneManager (today's lifecycle) driven
 * through the real OPEN_REQUESTED presentation path. Only the account /
 * transport / storage boundaries are isolated fixtures: a fixture session
 * (`sess-a` in fixture workspace `ws-a`), a local http fixture server and a
 * temp workspace dir. Nothing fixture-owned is installed into the product.
 *
 * Flow: build dir assets → 1440×900 host window (pages/host) → local fixture
 * http server → scenario registry (scenarios/) → evidence (runtime.json +
 * screenshots + fixture request counts) → teardown (manager, windows,
 * server, temp workspace). Exit code = failed implemented scenarios > 0 ? 1 : 0.
 * Teardown runs on every path (try/finally) and only ever kills processes
 * this harness started.
 */
import { app, BrowserView, BrowserWindow, dialog, ipcMain, Menu, session, shell, type IpcMainInvokeEvent } from 'electron'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join, extname, resolve, sep } from 'node:path'
import { mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync, cpSync, mkdtempSync, rmSync, statSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { setupI18n } from '@polo-ai/shared/i18n'
import { BrowserPaneManager, BROWSER_PANE_SESSION_PARTITION } from '../../src/main/browser-pane-manager'
import { BrowserAreaManager } from '../../src/main/browser-area-manager'
import { registerPoloFileScheme } from '../../src/main/browser-file-protocol'
import { registerBrowserFileTabClickIpc } from '../../src/main/handlers/browser-area'
import { CanvasPopupManager } from '../../src/main/canvas-popup-manager'
import { setGenUiGuestSrcValidator, setWebviewScopeResolver } from '../../src/main/webview-security'
import { setSyncTrustedProductSpaceAccountId } from '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '@polo-ai/server-core/runtime/product-space-executions'
import { scenarios } from './scenarios'
import type { Scenario, ScenarioContext, FixtureServer } from './scenarios/types'

// esbuild compiles this module to CJS for Electron main, where import.meta is
// unavailable — __dirname is the build dir at runtime.
const BUILD = process.env.POO265_BUILD_DIR!
const OUT = process.env.POO265_EVIDENCE_DIR!
const SOURCE_REF = process.env.POO265_SOURCE_REF ?? 'unknown'
const SESSION = 'sess-a'
const WORKSPACE_ID = 'ws-a'

// R1: production-surface URL prefixes — file URLs under <BUILD>/pages/ (host
// page bundle) or <BUILD>/renderer/ (toolbar / empty-state / canvas-popout).
// Both the literal and the realpath spelling are accepted (/tmp is a symlink
// on macOS, so a file: URL may use either). Trailing sep keeps sibling dirs
// (pages-x) from half-matching.
const BUILD_REAL = (() => { try { return realpathSync(BUILD) } catch { return BUILD } })()
const PRODUCTION_URL_PREFIXES: string[] = [join(BUILD, 'pages'), join(BUILD, 'renderer'), join(BUILD_REAL, 'pages'), join(BUILD_REAL, 'renderer')]
  .map(dir => pathToFileURL(dir + sep).href)

// H0 r1 (M5): production handleDeepLinkUrl falls back to shell.openExternal
// whenever deep-link handling throws — and every fixture page click on an
// empty-state example card produces a poloai:// URL. On a machine with a real
// Polo install that would open real product links with the real account. The
// harness replaces openExternal with a recorder at startup; any recorded
// attempt fails the run (see main()).
const blockedExternalOpens: string[] = []
// U6U7 r1 (BROWSER-10): opens a scenario EXPECTED (the 「用默认浏览器打开」
// real assertion consumes them); only UNCONSUMED entries fail the run.
let consumedExternalOpens = 0
// U6U7 r1 (BROWSER-10 ⌘F): the three relay-chain legs, counted in Main —
// (1) findInPage calls reaching BPM through the fixture bridge, (2) the
// ENGINE's found-in-page events on any webContents, (3) the Main
// onFindResult relays leaving for the renderers. The review's old claim
// (a CDP debugger suppressing found-in-page) was disproved by probe — the
// counters locate where a break REALLY happens.
const findCounters = { findInPageCalls: 0, foundInPageEvents: 0, findResultRelays: 0 }
app.on('web-contents-created', (_event, wc) => {
  try {
    wc.on('found-in-page', () => { findCounters.foundInPageEvents++ })
  } catch { /* a dying contents never counts */ }
})
// POO-265 U7 (BROWSER-10): the area context menu is a NATIVE popup —
// unanswerable in a harness run. Record every built template (the D12 item
// list IS the assertion target) and neutralize the popup, mirroring the
// dialog stub discipline: the production path runs up to the popup, the
// popup itself never blocks the run.
const contextMenuTemplates: Array<Record<string, unknown>> = []
const realBuildFromTemplate = Menu.buildFromTemplate.bind(Menu)
;(Menu as unknown as { buildFromTemplate: (template: unknown) => Electron.Menu }).buildFromTemplate = (template: unknown) => {
  // The APPLICATION menu passes here too (its items nest `submenu` objects) —
  // record only the flat context-menu arrays the area menu builds.
  if (Array.isArray(template)) {
    contextMenuTemplates.push(JSON.parse(JSON.stringify(template)) as Record<string, unknown>)
  }
  // Real Menu (the app's OWN application menu goes through here too — the
  // stub must not invalidate it); only the POPUP is neutralized so a
  // right-click never blocks the run on a native menu.
  const menu = realBuildFromTemplate(template as never)
  ;(menu as unknown as { popup: (options?: unknown) => void }).popup = () => {}
  return menu
}
;(shell as unknown as { openExternal: (url: string) => Promise<unknown> }).openExternal = async (url: string) => {
  blockedExternalOpens.push(url)
  console.warn(`[poo265-browser-unify] blocked shell.openExternal (run will fail): ${url}`)
}

// Other observation (r2): production requestDestroy pops a NATIVE confirm
// dialog (dialog.showMessageBox) when the assistant controls the tab —
// unanswerable in a harness run, so a scenario touching that path (BROWSER-07)
// would hang until its 60s timeout. The harness replaces showMessageBox with
// a stub: every invocation is recorded into evidence (result.dialogs) and
// answered with the scenario-configurable response. The default (0) is the
// production cancelId — cancel — so an unconfigured or forgotten dialog can
// never perform a destructive action.
let dialogResponse = 0
;(dialog as unknown as { showMessageBox: (...args: unknown[]) => unknown }).showMessageBox = async (...args: unknown[]) => {
  // R3: production calls showMessageBox(parent, options) or showMessageBox(options)
  // — the options object is the LAST argument, and the first object arg is the
  // parent BrowserWindow. Scan backwards so the recorded title/message/detail/
  // buttons are complete (BROWSER-13 scans native confirm dialog copy).
  const options = ([...args].reverse().find(a => typeof a === 'object' && a !== null && !(a instanceof BrowserWindow)) ?? {}) as Record<string, unknown>
  const entry = {
    scenario: currentScenario ? (currentScenario.id as string) : null,
    title: options.title ?? null,
    message: options.message ?? null,
    detail: options.detail ?? null,
    buttons: options.buttons ?? null,
    response: dialogResponse,
    at: new Date().toISOString(),
  }
  result.dialogs.push(entry)
  console.warn(`[poo265-browser-unify] stubbed dialog.showMessageBox → response=${dialogResponse} (scenario: ${entry.scenario ?? 'none'}): ${String(options.message ?? '')}`)
  return { response: dialogResponse, checkboxChecked: false }
}

// POO-265 U8: register the polo-file:// scheme before app ready (the
// per-session handler installs lazily when the first file tab is created).
registerPoloFileScheme()

mkdirSync(OUT, { recursive: true })
const result: Record<string, unknown> & {
  scenarios: Array<Record<string, unknown>>
  captures: Array<Record<string, unknown>>
  evidenceFiles: string[]
  /** Errors from pages NOT served by the fixture server (host window, production pages, unclassifiable) — these fail the run. */
  consoleErrors: Array<{ webContentsId: number; scenario: string | null; message: string; url: string | null }>
  /** Errors from guest pages served by the fixture server (the system under test) — evidence only; scenarios assert on them via ctx.guestConsoleErrors(). */
  guestConsoleErrors: Array<{ webContentsId: number; scenario: string | null; message: string; url: string | null; line: number }>
  /** dialog.showMessageBox calls routed to the stub (production requestDestroy pops this when the assistant controls a tab). */
  dialogs: Array<Record<string, unknown>>
  cleanupErrors: unknown[]
  resetErrors: unknown[]
  uncaughtExceptions: string[]
  unhandledRejections: string[]
  orphanChecks: Array<Record<string, unknown>>
  blockedExternalOpens: string[]
} = {
  sourceRef: SOURCE_REF,
  startedAt: new Date().toISOString(),
  scenarios: [],
  captures: [],
  evidenceFiles: [],
  consoleErrors: [],
  guestConsoleErrors: [],
  dialogs: [],
  cleanupErrors: [],
  resetErrors: [],
  uncaughtExceptions: [],
  unhandledRejections: [],
  orphanChecks: [],
  blockedExternalOpens: [],
}
// Build fingerprint (informational, m6): recorded so evidence states exactly
// which build produced it. It no longer gates evidence retention.
try { result.buildFingerprint = readFileSync(join(BUILD, 'build-fingerprint.txt'), 'utf8').trim() } catch {}
const delay = (ms = 150) => new Promise<void>(r => setTimeout(r, ms))
async function until(probe: () => unknown | Promise<unknown>, ms = 15000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (await probe()) return } catch {}
    await delay(80)
  }
  throw new Error(`Timeout after ${ms}ms waiting for: ${probe.toString().slice(0, 120)}`)
}
const js = <T = unknown>(expr: string): Promise<T> => host!.webContents.executeJavaScript(expr) as Promise<T>
const sanitize = (name: string) => name.replace(/[^A-Za-z0-9._-]+/g, '-')

let host: BrowserWindow | null = null
let bpm: BrowserPaneManager | null = null
/** POO-265 U8: the area truth (file tabs) — exposed to scenarios via ctx. */
/** POO-265 U8: the area truth (file tabs) — exposed to scenarios via ctx. */
let browserArea: BrowserAreaManager | null = null
let cpm: CanvasPopupManager | null = null
let server: ReturnType<typeof createServer> | null = null
let workspace: string | null = null

/** U5 fixture canvas app (Spec D10): the bundle laid out under the fixture
 * workspace's genui-apps dir — the same shape the production embed gate
 * expects (`<data>/genui-apps/<appId>/index.html`). */
const CANVAS_APP_ID = 'poo265-canvas'
const canvasApp = () => ({
  appId: CANVAS_APP_ID,
  title: 'POO265 画布夹具',
  indexPath: join(workspace!, 'genui-apps', CANVAS_APP_ID, 'index.html'),
  version: 1,
})
/** U5: browserArea.pinCanvasTab calls (the pin AUDIT leg) recorded for the scenario to assert. */
const canvasPinCalls: Array<Record<string, unknown>> = []

// ── Fixture http server ────────────────────────────────────────────────────
// Serves the fixture page bundle from <build>/fixtures and the local-html
// tree from the isolated workspace copy. `/remote/leak.png` stands for an
// out-of-whitelist remote image referenced by the local fixture page: every
// hit is counted, so later units can assert the filter kept it at zero.
const fixtureCounts = new Map<string, number>()
const fixtureTotal = { hits: 0 }
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
}
const LEAK_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')

async function startFixtureServer(port = 0): Promise<FixtureServer> {
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    // m2: a malformed percent-encoding must 400, not abort the run with a
    // URIError from inside the request handler.
    let path: string
    try { path = decodeURIComponent((req.url ?? '/').split('?')[0]!) } catch {
      res.writeHead(400); res.end('bad request'); return
    }
    fixtureTotal.hits++
    fixtureCounts.set(path, (fixtureCounts.get(path) ?? 0) + 1)
    const send = (body: Buffer | string, type: string) => {
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' })
      res.end(body)
    }
    const notFound = () => { res.writeHead(404); res.end('fixture not found') }
    if (path === '/remote/leak.png') { send(LEAK_PNG, 'image/png'); return }
    // Serve the local-html tree from the workspace copy (the isolated
    // workspace is what a later file-tab scenario will read through polo-file:).
    const workspaceRoot = workspace!
    // m2: a resolved candidate must stay inside one of the fixture roots —
    // path traversal (..%2f etc.) falls through to 404.
    const serveRoots = [workspaceRoot, join(BUILD, 'fixtures')]
    const insideRoots = (file: string) => {
      const abs = resolve(file)
      return serveRoots.some(root => abs === root || abs.startsWith(root + sep))
    }
    const candidates: Array<[string, string]> = []
    if (path.startsWith('/local-html/')) candidates.push([join(workspaceRoot, 'fixtures', path.slice(1)), path.slice(1)])
    if (path === '/local-html' || path === '/local-html/') candidates.push([join(workspaceRoot, 'fixtures', 'local-html', 'index.html'), 'local-html/index.html'])
    candidates.push([join(BUILD, 'fixtures', path.slice(1)), path.slice(1)])
    if (path === '/') candidates.push([join(BUILD, 'fixtures', 'links.html'), 'links.html'])
    for (const [file, label] of candidates) {
      if (!insideRoots(file)) continue
      if (!existsSync(file) || !statSync(file).isFile()) continue
      try { send(readFileSync(file), MIME[extname(file)] ?? 'application/octet-stream') } catch { notFound() }
      void label
      return
    }
    notFound()
  }
  server = createServer(handler)
  await new Promise<void>(r => server!.listen(port, '127.0.0.1', () => r()))
  const address = server!.address()
  const actualPort = typeof address === 'object' && address ? address.port : port
  return {
    port: actualPort,
    url: (path: string) => `http://127.0.0.1:${actualPort}${path}`,
    hits: (path?: string) => (path === undefined ? fixtureTotal.hits : fixtureCounts.get(path) ?? 0),
    counts: () => Object.fromEntries(fixtureCounts),
    // N4: hit counters must not leak between scenarios (BROWSER-02 asserts a
    // zero hit count on out-of-whitelist resources) — the harness clears them
    // together with the host-page reset before every scenario.
    reset: () => {
      fixtureCounts.clear()
      fixtureTotal.hits = 0
    },
  }
}

// ── Evidence ───────────────────────────────────────────────────────────────
function evidence(name: string, data?: unknown): string {
  const path = join(OUT, `${sanitize(name)}.json`)
  writeFileSync(path, JSON.stringify({ name, sourceRef: SOURCE_REF, capturedAt: new Date().toISOString(), data: data ?? null }, null, 2))
  result.evidenceFiles.push(path)
  return path
}

async function capture(name: string, target: 'host' | Electron.WebContents): Promise<string> {
  const wc = target === 'host' ? host!.webContents : target
  const image = await wc.capturePage()
  const png = image.toPNG()
  const path = join(OUT, `${sanitize(name)}.png`)
  writeFileSync(path, png)
  const receipt = {
    schema_version: 1,
    name,
    capturedAt: new Date().toISOString(),
    sourceRef: SOURCE_REF,
    // The host capture excludes native BrowserViews; the browser page is
    // captured separately from its own webContents. Screenshots are never
    // composited to simulate a window capture.
    method: target === 'host' ? 'BrowserWindow.capturePage (native views excluded)' : 'webContents.capturePage (page captured separately)',
    webContentsId: wc.id,
    url: wc.isDestroyed() ? null : wc.getURL(),
    size: image.getSize(),
    devicePixelRatio: target === 'host' ? await js('devicePixelRatio') : null,
    sha256: createHash('sha256').update(png).digest('hex'),
    bytes: png.length,
  }
  const receiptPath = path.replace(/\.png$/, '.capture.json')
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2))
  result.captures.push({ path, capture: receiptPath, webContentsId: wc.id, kind: receipt.method })
  return path
}

// ── Scenario runner ────────────────────────────────────────────────────────
function selectScenarios() {
  const requested = (process.env.POO265_SCENARIOS ?? '').split(',').map(s => s.trim()).filter(Boolean)
  if (requested.length === 0) return scenarios.filter(s => s.status === 'implemented')
  const unknown = requested.filter(id => !scenarios.some(s => s.id === id))
  if (unknown.length > 0) throw new Error(`Unknown POO265_SCENARIOS ids: ${unknown.join(', ')}. Registered: ${scenarios.map(s => s.id).join(', ')}`)
  return scenarios.filter(s => requested.includes(s.id))
}

let currentScenario: Record<string, unknown> | null = null
let runTokenCounter = 0
// N4: every scenario run gets a unique token; its ctx.check only accepts the
// token it was created with. A timed-out scenario that keeps running must not
// have its late check() calls attributed to the NEXT scenario (the old
// currentScenario pointer did exactly that) — they become orphan checks and
// fail the run (scenarios must check() before run() returns).
function makeCheck(token: number) {
  return (name: string, ok: boolean, detail?: unknown) => {
    const entry = { name, ok, detail: detail === undefined ? null : detail }
    const current = currentScenario
    if (current && (current.runToken as number) === token) {
      ;(current.checks as Array<Record<string, unknown>>).push(entry)
      if (!ok) current.failedChecks = ((current.failedChecks as number) ?? 0) + 1
    } else {
      const owner = result.scenarios.find(s => (s.runToken as number) === token)
      const ownedBy = owner ? (owner.id as string) : `token ${token}`
      result.orphanChecks.push({ ...entry, ownedBy, at: new Date().toISOString() })
      console.error(`  [ORPHAN CHECK] ${name} — check() from ${ownedBy} arrived after that scenario's run ended`)
    }
    console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${ok ? '' : ` — ${JSON.stringify(detail ?? '')}`}`)
  }
}

// m4: a scenario stuck longer than this fails on its own instead of hanging
// the whole run until the global timeout.
const SCENARIO_TIMEOUT_MS = 60000
async function runScenarioGuarded(scenario: { run: (ctx: ScenarioContext) => Promise<void> }, ctx: ScenarioContext): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`scenario timeout after ${SCENARIO_TIMEOUT_MS}ms`)), SCENARIO_TIMEOUT_MS)
  })
  try {
    await Promise.race([scenario.run(ctx), timeout])
  } finally {
    clearTimeout(timer)
  }
}

// m4/N4: scenario-level isolation — Main-side instances destroyed, fixture
// hit counters cleared, dialog stub answer back to the safe default, and the
// host page's atoms/toasts/input reset to their defaults before every
// scenario. Returns false on failure; a failed reset fails the run (the
// upcoming scenario would run on dirty state).
async function resetBetweenScenarios(fixtureServer: FixtureServer, scenarioId: string): Promise<boolean> {
  try {
    bpm?.destroyAll()
    await until(() => (bpm?.listInstances().length ?? 0) === 0, 10000)
    cpm?.destroyAll() // U5: the canvas carrier dies with the scenario too.
    canvasPinCalls.length = 0
    fixtureServer.reset()
    dialogResponse = 0
    contextMenuTemplates.length = 0
    findCounters.findInPageCalls = 0
    findCounters.foundInPageEvents = 0
    findCounters.findResultRelays = 0
    if (host && !host.isDestroyed()) await host.webContents.executeJavaScript('window.__harness.reset()')
    return true
  } catch (error) {
    const message = String((error as Error)?.stack ?? error)
    result.cleanupErrors.push(`scenario reset (before ${scenarioId}): ${message}`)
    result.resetErrors.push(message)
    return false
  }
}

async function runScenarios(ctx: ScenarioContext, fixtureServer: FixtureServer, selected: Scenario[]): Promise<number> {
  console.log(`[poo265-browser-unify] scenarios: ${selected.map(s => s.id as string).join(', ') || '(none)'}`)
  let failed = 0
  for (const scenario of selected) {
    const token = ++runTokenCounter
    const entry: Record<string, unknown> = {
      id: scenario.id,
      title: scenario.title,
      unit: scenario.unit,
      status: scenario.status,
      runToken: token,
      startedAt: new Date().toISOString(),
      failedChecks: 0,
      checks: [],
    }
    console.log(`▶ ${scenario.id} — ${scenario.title}`)
    // Reset BEFORE the entry becomes currentScenario, so console errors fired
    // by the teardown/destroyAll of the previous scenario are not attributed
    // to this one.
    const resetOk = await resetBetweenScenarios(fixtureServer, scenario.id)
    result.scenarios.push(entry)
    currentScenario = entry
    if (!resetOk) {
      // N4: a failed reset means the scenario would run on dirty state —
      // record it on the entry so the run exits non-zero.
      entry.ok = false
      entry.error = 'reset between scenarios failed (see resetErrors in runtime.json)'
      console.error(`✗ ${scenario.id} — ${entry.error}`)
    }
    // N4: the scenario's checks are bound to this run's token; late calls
    // from a previously timed-out scenario can never land here.
    const scenarioCtx: ScenarioContext = { ...ctx, check: makeCheck(token) }
    try {
      await runScenarioGuarded(scenario, scenarioCtx)
    } catch (error) {
      entry.ok = false
      entry.error = String((error as { stack?: string })?.stack ?? error)
      console.error(`✗ ${scenario.id} — ${entry.error}`)
    }
    // m3: renderer console errors are attributed to the scenario they fired
    // in and take part in the judgment.
    const scenarioConsoleErrors = result.consoleErrors.filter(e => e.scenario === scenario.id)
    entry.consoleErrorCount = scenarioConsoleErrors.length
    if (scenarioConsoleErrors.length > 0) {
      entry.ok = false
      entry.error = `${entry.error ? `${entry.error}; ` : ''}${scenarioConsoleErrors.length} renderer console error(s) during the scenario`
      for (const e of scenarioConsoleErrors.slice(0, 10)) console.error(`  [console] ${e.message}`)
    }
    if (entry.ok === undefined && !entry.failedChecks) {
      entry.ok = true
      console.log(`✓ ${scenario.id}`)
    } else if (entry.ok === undefined) {
      entry.ok = false
      entry.error = `${entry.failedChecks} check(s) failed`
      console.error(`✗ ${scenario.id} — ${entry.error}`)
    }
    entry.endedAt = new Date().toISOString()
    // U8b: a 'smoke' scenario's failure is RECORDED (runtime.json + summary)
    // but never fails the run — the real-CDN smoke must not block acceptance
    // on an offline runner (U8 dispatch). Implemented/defined failures do.
    if (!entry.ok && scenario.status !== 'smoke') failed++
    if (!entry.ok && scenario.status === 'smoke') console.warn(`⚠ ${scenario.id} failed but is a smoke — recorded, not blocking`)
    currentScenario = null
  }
  return failed
}

// ── Main ───────────────────────────────────────────────────────────────────
async function main(): Promise<number> {
  mkdirSync(join(BUILD, 'profile'), { recursive: true })
  app.setPath('userData', join(BUILD, 'profile'))
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  app.commandLine.appendSwitch('disable-features', 'MacWebContentsOcclusion')
  await app.whenReady()
  app.dock?.hide()

  // POO-265 U7: MAIN-process i18n — production initializes it in bootstrap;
  // without it every Main-side i18n.t (context menu labels, ⌘W confirm
  // dialogs, overlay chips) returns undefined (measured: the D12 template
  // labels came out empty).
  await setupI18n()

  // Fixture account/space (isolated): no production backend is contacted.
  setSyncTrustedProductSpaceAccountId('fixture-account')
  setRuntimeActiveProductSpaceAccount('fixture-account')
  setRuntimeActiveProductSpace('fixture-space')

  // Isolated temp workspace with the local-html fixture copy; removed on teardown.
  workspace = mkdtempSync(join(tmpdir(), 'poo265-workspace-'))
  mkdirSync(join(workspace, 'fixtures'), { recursive: true })
  cpSync(join(__dirname, 'fixtures', 'local-html'), join(workspace, 'fixtures', 'local-html'), { recursive: true })
  // U5: the canvas bundle laid out where the production canvas embed gate
  // derives it (`<data>/genui-apps/<appId>/index.html`) — build.mjs copies
  // fixtures/canvas-bundle → <build>/fixture-bundle/index.html.
  mkdirSync(join(workspace, 'genui-apps', CANVAS_APP_ID), { recursive: true })
  copyFileSync(join(__dirname, 'fixture-bundle', 'index.html'), join(workspace, 'genui-apps', CANVAS_APP_ID, 'index.html'))

  const fixtureServer = await startFixtureServer()
  result.fixtureServer = { url: `http://127.0.0.1:${fixtureServer.port}`, workspace }

  app.on('web-contents-created', (_event, contents) => {
    // U5 diagnostics: a native view's failed load is invisible to the
    // console pipelines (the view has no page yet) — surface it, plus the
    // lifecycle events around it.
    contents.on('did-fail-load', (_e, code, desc, url) => {
      console.warn(`[poo265-browser-unify] did-fail-load wc=${contents.id} code=${code} desc=${desc} url=${String(url).slice(0, 160)}`)
    })
    contents.on('render-process-gone', (_e, details) => {
      console.warn(`[poo265-browser-unify] render-process-gone wc=${contents.id} ${JSON.stringify(details)}`)
    })
    contents.on('destroyed', () => {
      console.warn(`[poo265-browser-unify] wc destroyed id=${contents.id} url=${(() => { try { return contents.getURL().slice(0, 120) } catch { return '?' } })()}`)
    })
    contents.on('did-start-navigation', (_e, url) => {
      if (String(url).includes('canvas-popout')) console.warn(`[poo265-browser-unify] carrier did-start-navigation wc=${contents.id} url=${String(url).slice(0, 140)}`)
    })
    contents.on('console-message', (details) => {
      // N7: the event-object form (the positional level/message parameters are
      // deprecated and will silently become undefined on Electron upgrades).
      if (typeof details.level !== 'string' || typeof details.message !== 'string') {
        // Fail closed: the event shape is part of the Electron contract; if it
        // ever changes, a missing error must not silently pass.
        result.consoleErrors.push({ webContentsId: contents.id, scenario: currentScenario ? (currentScenario.id as string) : null, message: `console-message event without usable level/message (Electron API change?): ${JSON.stringify((details as { message?: unknown }).message)}`, url: null })
        return
      }
      if (details.level !== 'error') return
      // R1 (replaces the r2 fixture-origin classification, which missed
      // polo-file: file tabs): classify by PRODUCTION SURFACE, default
      // GUEST. A console error fails the run only when it comes from a
      // production surface:
      //   - the host window's own webContents (pages/host.html),
      //   - any page loaded from <BUILD>/pages/ or <BUILD>/renderer/
      //     (host bundle / toolbar / empty-state / canvas-popout),
      //   - overlay pages on data: URLs.
      // EVERYTHING else — http fixture pages, future polo-file:// file tabs,
      // any page the product itself loads — is the system under test (guest):
      // its errors are recorded into guestConsoleErrors as EVIDENCE and never
      // fail a scenario (BROWSER-02 asserts CSP blocks on them). A
      // webContents that is already destroyed (teardown race) cannot be
      // classified and still fails — fail closed.
      let pageUrl: string | null = null
      try {
        if (!contents.isDestroyed()) pageUrl = contents.getURL()
      } catch { pageUrl = null }
      const isProduction = pageUrl === null
        || pageUrl.startsWith('data:')
        || PRODUCTION_URL_PREFIXES.some(prefix => pageUrl.startsWith(prefix))
        || (host !== null && !host.isDestroyed() && contents.id === host.webContents.id)
      const scenarioId = currentScenario ? (currentScenario.id as string) : null
      if (!isProduction) {
        result.guestConsoleErrors.push({ webContentsId: contents.id, scenario: scenarioId, message: details.message, url: pageUrl, line: details.lineNumber })
        console.warn(`  [guest console] ${details.message}`)
      } else {
        result.consoleErrors.push({ webContentsId: contents.id, scenario: scenarioId, message: details.message, url: pageUrl })
      }
    })
  })

  host = new BrowserWindow({
    width: 1440,
    height: 900,
    useContentSize: true,
    frame: false,
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
    },
  })
  const auxiliary = new Map<number, string>()
  const wm = {
    getFocusedWindow: () => host,
    getWorkspaceForWindow: (id: number) => auxiliary.get(id) ?? (host && !host.isDestroyed() && id === host.webContents.id ? WORKSPACE_ID : null),
    getWindowByWorkspace: () => host,
    getAllWindows: () => (host && !host.isDestroyed() ? [{ window: host, workspaceId: WORKSPACE_ID }] : []),
    trackWindow() {},
    untrackWindow() {},
    registerAuxRenderer: (id: number, _hostWindow: BrowserWindow, ws: string) => auxiliary.set(id, ws),
    unregisterAuxRenderer: (id: number) => auxiliary.delete(id),
    registerAuxWindow: (window: BrowserWindow, ws: string) => auxiliary.set(window.webContents.id, ws),
    unregisterAuxWindow: (id: number) => auxiliary.delete(id),
    // M5: production handleDeepLinkUrl reads the RPC event sink from the
    // window manager. There is no rpc transport in the fixture, so null —
    // the point is that the stub must not throw (which would push deep links
    // into shell.openExternal; that is a recorded, failing path now).
    getRpcEventSink: () => null,
  } as never

  bpm = new BrowserPaneManager()
  bpm.setWindowManager(wm)
  bpm.setSessionNameResolver(() => 'POO265 夹具会话')
  bpm.registerToolbarIpc()

  // U4b: the AREA truth (U2). Workspace list injected — the fixture workspace
  // is not in the stored app config, so the R→L reverse mapping must resolve
  // against this static list instead of the config store.
  // U8 (U8a): the same instance is the area truth for file tabs. U6: it also
  // owns the independent-window carrier — the carrier's renderer runs on the
  // FIXTURE preload (the production bootstrap preload would dial the local WS
  // server, which the harness does not run).
  browserArea = new BrowserAreaManager({
    browserPaneManager: bpm,
    windowManager: wm as never,
    popoutPreloadPath: join(__dirname, 'preload.cjs'),
    listWorkspaces: () => [{ id: WORKSPACE_ID, remoteServer: null }],
  })
  browserArea.attach()
  // U6 production wiring (index.ts): focus() on a carried tab raises the
  // carrier; a live carrier counts as a parking-window host (o-5).
  bpm.setAreaFocusRedirect((id) => browserArea?.focusPopoutForTab(id) ?? false)
  bpm.setAreaPopoutHostsProvider(() => browserArea?.getPopoutWindows() ?? [])
  // The scope decision (Spec D9): fixture session dir + workspace root.
  // The fixture session has no SessionManager — the harness derives the
  // session path itself (sessions/<id> under the temp workspace).
  const fixtureSessionPath = join(workspace!, 'sessions', SESSION)
  mkdirSync(fixtureSessionPath, { recursive: true })
  browserArea.setOpenFileScopeResolver(() => [fixtureSessionPath, workspace!])

  // U5: the canvas carrier (Spec D10) — the REAL CanvasPopupManager with the
  // same window-manager double shape the area manager already gets. The
  // carrier's hardcoded preload name (`bootstrap-preload.cjs`, production
  // layout) is served by the FIXTURE preload in this harness — the same
  // canned electronAPI face the host window gets (registerGenUiCard et al),
  // so the carrier page needs no product preload.
  copyFileSync(join(__dirname, 'preload.cjs'), join(__dirname, 'bootstrap-preload.cjs'))
  cpm = new CanvasPopupManager()
  cpm.setWindowManager(wm)
  // U5 r1 (review Minor2): the production wiring (main/index.ts) points the
  // area manager's canvas seam at the live CanvasPopupManager — without it a
  // canvas `closeTab` skips the carrier destroy and E2E cannot observe the
  // carrier dying with the tab.
  browserArea.setCanvasPopupManager(cpm)
  // U5: the webview attach gate resolves the window→Workspace mapping through
  // this resolver (production wires it in window-manager) — without it the
  // decision is 'closed' and the canvas guest never attaches.
  setWebviewScopeResolver({
    getWorkspaceForWebContentsId: (id: number) => auxiliary.get(id)
      ?? (host && !host.isDestroyed() && id === host.webContents.id ? WORKSPACE_ID : null),
  })
  cpm.onStateChanged(state => { if (host && !host.isDestroyed()) host.webContents.send('canvas-state', state) })
  // U5: the genui guest src gate fails closed without a validator — register
  // the fixture one (only the laid-out fixture bundle inside this run's
  // workspace, only for the fixture session).
  setGenUiGuestSrcValidator((sessionId, src) => {
    try {
      if (sessionId !== SESSION) return false
      const url = new URL(src)
      if (url.protocol !== 'file:') return false
      const allowed = join(workspace!, 'genui-apps') + sep
      const candidate = decodeURIComponent(url.pathname)
      return candidate.startsWith(allowed)
    } catch { return false }
  })

  // Mirror manager events into the host renderer the way production wires it
  // (handlers/browser.ts): the browserPane stream feeds the renderer's
  // instance mirror AND is forwarded into the area manager, whose broadcasts
  // ride the area channels. U6: every live AREA popout carrier is a second
  // renderer of the same area — it mirrors the same streams.
  const sendToCarriers = (channel: string, ...args: unknown[]) => {
    for (const carrier of browserArea?.getPopoutWindows() ?? []) {
      if (!carrier.isDestroyed()) carrier.webContents.send(channel, ...args)
    }
  }
  bpm.onStateChange(info => {
    browserArea?.onInstanceStateChanged(info)
    if (host && !host.isDestroyed()) host.webContents.send('state', info)
    sendToCarriers('state', info)
  })
  bpm.onRemoved(id => {
    browserArea?.onInstanceRemoved(id)
    if (host && !host.isDestroyed()) host.webContents.send('removed', id)
    sendToCarriers('removed', id)
  })
  browserArea.setActiveSession({ workspaceId: WORKSPACE_ID, sessionId: SESSION })
  registerBrowserFileTabClickIpc({ browserAreaManager: browserArea })
  bpm.onInteracted(id => { if (host && !host.isDestroyed()) host.webContents.send('interacted', id) })
  bpm.onElementPickerEvent(event => { if (host && !host.isDestroyed()) host.webContents.send('picker', event) })
  bpm.onDownloadEvent(event => { if (host && !host.isDestroyed()) host.webContents.send('download', event) })
  // POO-265 U7: find results + area shortcut nudges mirror to the host AND
  // every live carrier renderer (the carrier hosts its own find bar).
  bpm.onFindResult?.(result => {
    findCounters.findResultRelays++
    if (host && !host.isDestroyed()) host.webContents.send('browser-pane-find-result', result)
    sendToCarriers('browser-pane-find-result', result)
  })
  // U7 (decision J): BPM matched an AREA shortcut on its own webContents —
  // dispatch into the area manager exactly like handlers/browser.ts does.
  bpm.onAreaShortcut?.(payload => { browserArea?.handleInstanceShortcut(payload) })
  bpm.onOpenLinkInNewTab?.(payload => {
    browserArea?.openUrl({ url: payload.url, workspaceId: payload.workspaceId, sessionId: payload.sessionId ?? '', activation: 'active' })
  })
  browserArea.onFindRequested(payload => {
    if (host && !host.isDestroyed()) host.webContents.send('browser-area-find-requested', payload)
    sendToCarriers('browser-area-find-requested', payload)
  })
  browserArea.onFocusAddressRequested(payload => {
    if (host && !host.isDestroyed()) host.webContents.send('browser-area-focus-address', payload)
    sendToCarriers('browser-area-focus-address', payload)
  })
  // The production OPEN_REQUESTED path: the handler presents the instance
  // through the area manager FIRST (U2), then pushes to the renderer.
  bpm.onOpenRequested((info, target, reason) => {
    browserArea?.presentInstance(info.id, target, reason, { openRequested: true })
    target.webContents.send('open', info, reason)
  })

  // Area broadcasts — { to: 'all' } in production; the fixture has one host
  // renderer, so the payload goes to the host webContents directly. U6: the
  // carrier renderer of the area mirrors them too.
  browserArea.onAreaChanged(area => {
    if (host && !host.isDestroyed()) host.webContents.send('browser-area-state', area)
    sendToCarriers('browser-area-state', area)
  })
  browserArea.onAreaRemoved(payload => {
    if (host && !host.isDestroyed()) host.webContents.send('browser-area-removed', payload)
    sendToCarriers('browser-area-removed', payload)
  })
  browserArea.onFlashTab(payload => {
    if (host && !host.isDestroyed()) host.webContents.send('browser-area-flash', payload)
    sendToCarriers('browser-area-flash', payload)
  })
  // POO-265 U8b: the sandbox-viewer fallback broadcast (Spec D9) — rides the
  // production channel name the preload bridge subscribes.
  browserArea.onFileFallback(payload => { if (host && !host.isDestroyed()) host.webContents.send('browser-area-file-fallback', payload) })

  // U4b: the renderer's browserArea surface. Caller workspace is derived from
  // the IPC sender exactly like the production handler resolves it
  // (`ctx.workspaceId ?? windowManager.getWorkspaceForWindow(ctx.webContentsId)`).
  ipcMain.handle('fixture-browser-area', (event: IpcMainInvokeEvent, method: string, input: unknown) => {
    const sender = event.sender
    // U6: the carrier renderer is an AUX window of the workspace — resolve it
    // through the same auxiliary map the wm stub uses (production resolves
    // the caller workspace via windowManager.getWorkspaceForWindow, which
    // covers aux windows).
    const workspaceId = sender
      ? (auxiliary.get(sender.id)
        ?? (host && !host.isDestroyed() && sender.id === host.webContents.id ? WORKSPACE_ID : null))
      : null
    const manager = browserArea!
    const payload = (input ?? {}) as Record<string, unknown>
    switch (method) {
      case 'list': return manager.list()
      case 'openUrl': return manager.openUrl({ url: String(payload.url), workspaceId, sessionId: String(payload.sessionId), activation: payload.activation as never })
      // POO-265 U8b: file tabs (Spec D9) — the production RPC face, scope
      // resolver = fixture session dir + workspace root (wired below).
      case 'openFile': return manager.openFile({ workspaceId, sessionId: String(payload.sessionId), path: String(payload.path), activation: payload.activation as never })
      case 'openNewTab': return manager.openNewTab({ workspaceId, sessionId: String(payload.sessionId) })
      case 'activateTab': return manager.activateTab({ workspaceId, sessionId: String(payload.sessionId), tabId: String(payload.tabId) })
      case 'closeTab': {
        const hostWindow = BrowserWindow.getAllWindows().find(win => !win.isDestroyed() && win.webContents?.id === sender.id) ?? null
        // U5: 「AI 正在使用的画布标签页」 uses the session's processing flag —
        // the fixture session never processes, so canvas closes stay silent.
        return manager.closeTab({ workspaceId, sessionId: String(payload.sessionId), tabId: String(payload.tabId), hostWindow, canvasAiActive: false })
      }
      // U5: canvas tab open (Spec D10) — the bundle identity is checked
      // against the laid-out fixture bundle (the production trusted-context
      // gate, condensed to the fixture's one session/workspace).
      case 'openCanvasTab': {
        const app = (payload.app ?? {}) as Record<string, unknown>
        const expected = join(workspace!, 'genui-apps', String(app.appId), 'index.html')
        if (app.appId !== CANVAS_APP_ID || app.indexPath !== expected) {
          throw new Error('browserArea.openCanvasTab: bundle identity mismatch')
        }
        return manager.openCanvasTab({ workspaceId, sessionId: String(payload.sessionId), app: app as never })
      }
      // U5: the pin AUDIT leg is recorded (no disk audit in the fixture); the
      // scenario asserts the call shape — the flow is reached, not installed.
      case 'pinCanvasTab': {
        const app = (payload.app ?? {}) as Record<string, unknown>
        const call = { sessionId: String(payload.sessionId), app, pinnedAppId: `gen-ui-app-${String(app.appId)}`, at: new Date().toISOString(), scenario: currentScenario ? (currentScenario.id as string) : null }
        canvasPinCalls.push(call)
        console.warn(`[poo265-browser-unify] fixture pinCanvasTab audit recorded: ${String(app.appId)}`)
        return { ok: true }
      }
      case 'restoreClosedTab': return manager.restoreClosedTab({ workspaceId, sessionId: String(payload.sessionId) })
      case 'moveTab': return manager.moveTab({ workspaceId, sessionId: String(payload.sessionId), tabId: String(payload.tabId), toIndex: Number(payload.toIndex) })
      case 'setCollapsed': return manager.setCollapsed({ workspaceId, sessionId: String(payload.sessionId), collapsed: Boolean(payload.collapsed) })
      // U6: the independent-window carrier.
      case 'popOut': return manager.popOut({ workspaceId, sessionId: String(payload.sessionId), manual: Boolean(payload.manual) })
      case 'returnToSidebar': return manager.returnToSidebar({ workspaceId, sessionId: String(payload.sessionId) })
      case 'focusPopout': return manager.focusPopout({ workspaceId, sessionId: String(payload.sessionId) })
      case 'setActiveSession': manager.setActiveSession({ workspaceId, sessionId: String(payload.sessionId) }); return undefined
      case 'setAreaFocus': manager.setAreaFocus({ workspaceId, sessionId: String(payload.sessionId), focused: Boolean(payload.focused) }); return undefined
      case 'setControlSupported': manager.setControlSupported({ workspaceId, sessionId: String(payload.sessionId), supported: Boolean(payload.supported) }); return undefined
      default: throw new Error(`fixture-browser-area: unknown method ${method}`)
    }
  })

  // U5: the renderer's canvasPane surface — the same methods as the
  // production canvasPane bridge, resolved against the sender window exactly
  // like the browserPane fixture bridge does.
  ipcMain.handle('fixture-canvas-pane', (event: IpcMainInvokeEvent, method: string, ...args: unknown[]) => {
    const manager = cpm!
    const senderWindow = BrowserWindow.fromWebContents(event.sender)
    const resolveHostWindow = (): BrowserWindow | null =>
      senderWindow && !senderWindow.isDestroyed() ? senderWindow : null
    const senderWorkspaceId = (): string | null => {
      if (!senderWindow || senderWindow.isDestroyed()) return null
      return auxiliary.get(senderWindow.webContents.id)
        ?? (host && !host.isDestroyed() && senderWindow.webContents.id === host.webContents.id ? WORKSPACE_ID : null)
    }
    switch (method) {
      case 'embed': return manager.embed(String(args[0]), args[1] as never, resolveHostWindow()!, senderWorkspaceId(), args[2] as never)
      case 'unembed': return manager.unembed(String(args[0]))
      case 'setEmbedOcclusion': {
        const hostWindow = resolveHostWindow()
        if (!hostWindow) return
        return manager.setEmbedOcclusion(hostWindow, args[0] as boolean)
      }
      case 'hide': return manager.hide(String(args[0]))
      case 'destroy': return manager.destroy(String(args[0]))
      case 'release': { if (event.sender.id) manager.releaseForHost(event.sender.id); return undefined }
      case 'detachToPopup': return manager.detachToPopup(String(args[0]), args[1] as never, senderWorkspaceId())
      case 'attachFromPopup': return manager.attachFromPopup(String(args[0]))
      case 'focus': return manager.focus(String(args[0]))
      default: throw new Error(`fixture-canvas-pane: unknown method ${method}`)
    }
  })

  // U5 test entries: guest-page evaluation (BROWSER-09's write-then-read
  // guest-state check) and the pin audit recording accessor.
  ipcMain.handle('fixture-canvas-guest-eval', (_event, expr: string) => {
    const { webContents } = require('electron') as { webContents: { getAllWebContents(): Electron.WebContents[] } }
    const all = webContents.getAllWebContents()
    const guest = all.find(wc => {
      try { if (wc.isDestroyed()) return false } catch { return false }
      return wc.getURL().includes(`${CANVAS_APP_ID}/index.html`)
    })
    if (!guest) {
      // Diagnostics: dump every webContents URL + the carrier page's own
      // view of its <webview> child, so a blocked attach is visible.
      const urls = all.map(wc => { try { return wc.isDestroyed() ? 'destroyed' : wc.getURL() } catch { return '?' } })
      const carrier = all.find(wc => { try { return !wc.isDestroyed() && wc.getURL().includes('canvas-popout.html') } catch { return false } })
      const carrierDiag = carrier ? carrier.executeJavaScript(
        `(() => { const wv = document.querySelector('webview'); return { hasWebview: Boolean(wv), src: wv?.getAttribute('src') ?? null, partition: wv?.getAttribute('partition') ?? null } })()`,
      ).catch((e: unknown) => ({ error: String(e) })) : Promise.resolve({ carrier: false })
      return carrierDiag.then((diag: unknown) => {
        console.warn(`[poo265-browser-unify] guest not found; webContents=${JSON.stringify(urls)} carrier=${JSON.stringify(diag)}`)
        throw new Error('fixture-canvas-guest-eval: guest webContents not found')
      })
    }
    return guest.executeJavaScript(expr)
  })

  // U4b test entry: drive the assistant tab exactly the way production's
  // tool_start path does — `createForSession` creates the session's agent
  // AREA tab (U2's unconditional step 4), and the area manager adopts it via
  // the forwarded instance-state event. No AI node, no capability channel.
  ipcMain.handle('fixture-agent-tab', (_event, sessionId: string) => {
    const workspaceId = WORKSPACE_ID
    return bpm!.createForSession(sessionId, { show: false, allowReuseManual: false, workspaceId })
  })

  ipcMain.handle('fixture-browser', async (event: IpcMainInvokeEvent, method: string, ...args: unknown[]) => {
    // M3: the host window and the requester's workspace are derived from the
    // IPC sender exactly like the production handler resolves them from
    // ctx.webContentsId / ctx.workspaceId (apps/electron/src/main/handlers/
    // browser.ts resolveHostWindow) — never hardcoded to the host window.
    const senderWindow = BrowserWindow.fromWebContents(event.sender)
    const resolveHostWindow = (): BrowserWindow | null =>
      senderWindow && !senderWindow.isDestroyed() ? senderWindow : null
    const senderWorkspaceId = (): string | null => {
      if (!senderWindow || senderWindow.isDestroyed()) return null
      return auxiliary.get(senderWindow.webContents.id)
        ?? (host && !host.isDestroyed() && senderWindow.webContents.id === host.webContents.id ? WORKSPACE_ID : null)
    }
    if (method === 'create') {
      // M3: branch-for-branch mirror of the production CREATE handler:
      // string input → manual instance; object with bindToSessionId →
      // session instance (show:false, allowReuseManual:false); otherwise a
      // manual instance with input.id. Binding ignores show; a show request
      // shares FOCUS routing with the caller's window as the host.
      const input = args[0] as string | { id?: string; show?: boolean; bindToSessionId?: string } | undefined
      const workspaceId = senderWorkspaceId()
      const id = typeof input === 'string'
        ? bpm!.createInstance(input, { workspaceId })
        : input?.bindToSessionId
          ? bpm!.createForSession(input.bindToSessionId, { show: false, allowReuseManual: false, workspaceId })
          : bpm!.createInstance(input?.id, { show: false, workspaceId })
      if (typeof input !== 'string' && input?.show) bpm!.focus(id, resolveHostWindow() ?? undefined)
      return id
    }
    if (method === 'list') return bpm!.listInstances()
    if (method === 'findInPage') {
      // U6U7 r1: count the call leg (the renderer find bar drives THIS path).
      findCounters.findInPageCalls++
      // TEMP DIAGNOSTIC (⌘F 0-relay): target state + a DIRECT listener at
      // call time (rules out the creation-hook attach). Logs the find
      // requestId (falsy ⇒ Electron refused to queue the find) and the
      // view visibility.
      try {
        const inst = (bpm as unknown as { getInstance: (id: string) => { pageView?: { webContents?: { isDestroyed: () => boolean; getURL: () => string; id: number; getOwnerBrowserWindow: () => { id: number } | null; executeJavaScript: (s: string) => Promise<unknown>; findInPage: (t: string, o?: unknown) => unknown } } | undefined; lastEmbedBounds?: unknown } | undefined }).getInstance(args[0] as string)
        const dwc = inst?.pageView?.webContents
        const owner = dwc ? dwc.getOwnerBrowserWindow() : null
        console.warn(`[poo265] findInPage diag: id=${args[0]} text=${JSON.stringify(args[1])} destroyed=${dwc ? dwc.isDestroyed() : 'no-wc'} url=${dwc && !dwc.isDestroyed() ? dwc.getURL() : '-'} wcId=${dwc?.id ?? '-'} ownerWin=${owner ? owner.id : 'none'} bounds=${JSON.stringify(inst?.lastEmbedBounds ?? null)}`)
        if (dwc && !dwc.isDestroyed()) {
          dwc.once('found-in-page', (...a: unknown[]) => {
            const r = a[1] as { matches?: number }
            console.warn(`[poo265] found-in-page DIRECT: matches=${r?.matches}`)
          })
          const rid = dwc.findInPage(String(args[1]), { forward: true, findNext: false })
          console.warn(`[poo265] findInPage direct requestId=${String(rid)}`)
          void dwc.executeJavaScript('JSON.stringify([window.innerWidth, window.innerHeight, document.visibilityState])').then((v: unknown) => console.warn(`[poo265] diag frame: ${String(v)}`)).catch((e: unknown) => console.warn(`[poo265] diag frame ERR: ${String(e)}`))
        }
      } catch (diagError) { console.warn(`[poo265] findInPage diag error: ${String(diagError)}`) }
      try {
        const bpmResult = bpm!.findInPage(args[0] as string, args[1] as string, args[2] as { forward?: boolean; findNext?: boolean } | undefined)
        console.warn(`[poo265] bpm.findInPage returned ${String(bpmResult)}`)
      } catch (bpmError) {
        console.warn(`[poo265] bpm.findInPage THREW: ${String(bpmError)}`)
      }
      return undefined as unknown as void
    }
    if (method === 'stopFindInPage') return bpm!.stopFindInPage(args[0] as string, args[1] as never)
    if (method === 'embed') {
      // Production EMBED throws when the sender has no window.
      const hostWindow = resolveHostWindow()
      if (!hostWindow) throw new Error('[browser-pane] embed failed: host window not found for sender')
      return bpm!.embedInstance(args[0] as string, hostWindow, args[1] as never)
    }
    if (method === 'destroy') return bpm!.requestDestroy(args[0] as string)
    if (method === 'focus') return bpm!.focus(args[0] as string, resolveHostWindow() ?? undefined)
    if (method === 'unembed') {
      const hostWindow = resolveHostWindow()
      if (!hostWindow) return
      return bpm!.unembedInstance(args[0] as string)
    }
    if (method === 'setEmbedBounds') {
      const hostWindow = resolveHostWindow()
      if (!hostWindow) return
      return bpm!.setEmbedBounds(args[0] as string, args[1] as never)
    }
    if (method === 'setEmbedOcclusion') {
      // M4/POO-198: window DOM covers (or clears from) this window's sidebar.
      const hostWindow = resolveHostWindow()
      if (!hostWindow) return
      return bpm!.setEmbedOcclusion(hostWindow, args[0] as boolean)
    }
    if (method === 'emptyStateLaunch') {
      // Mirror of the production LAUNCH handler: the instance is found by the
      // SENDER's webContents id, not passed in.
      return bpm!.handleEmptyStateLaunchFromRenderer(event.sender.id, args[0] as never)
    }
    return (bpm as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>)[method]?.(...args)
  })
  ipcMain.handle('fixture-stub', (_event, name: string) => {
    if (name === 'getSystemTheme') return 'light'
    if (name === 'getColorTheme') return 'default'
    return null
  })

  // U6U7 r1 (⌘F 0-relay diagnosis): run the SAME find on two FRESH views in
  // THIS process — one on the default session, one on BPM's partition
  // session — to split "the session/state BPM set up" from "something
  // process-global". TEMPORARY diagnostics; removed once the cause is fixed.
  const runFindProbe = async (): Promise<Record<string, unknown>> => {
    const out: Record<string, unknown> = {}
    const base = `http://127.0.0.1:${fixtureServer.port}/find.html`
    const mk = async (label: string, opts: { partition?: string; alsoSession?: boolean; bg?: boolean; ua?: boolean; windowOpenHandler?: boolean; heavyJs?: boolean }) => {
      const prefs: Electron.WebPreferences = { contextIsolation: true, nodeIntegration: false, sandbox: true }
      if (opts.partition) {
        prefs.partition = opts.partition
        if (opts.alsoSession) prefs.session = session.fromPartition(opts.partition)
      }
      const v = new BrowserView({ webPreferences: prefs })
      host!.addBrowserView(v)
      v.setBounds({ x: 20, y: 20, width: 500, height: 400 })
      if (opts.bg) v.webContents.setBackgroundColor?.('#fafafb')
      if (opts.ua) v.webContents.setUserAgent(v.webContents.userAgent.replace(/\sElectron\/[^\s]+/g, ''))
      if (opts.windowOpenHandler) v.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      let events = 0
      v.webContents.on('found-in-page', () => { events++; findCounters.foundInPageEvents++ })
      try {
        await v.webContents.loadURL(base)
        await new Promise(r => setTimeout(r, 600))
        if (opts.heavyJs) {
          await v.webContents.executeJavaScript(`(() => {
            const el = document.querySelector('body');
            const color = el ? getComputedStyle(el).backgroundColor : null;
            let rafId = 0;
            const onRaf = () => { rafId = requestAnimationFrame(onRaf) };
            rafId = requestAnimationFrame(onRaf);
            const mo = new MutationObserver(() => {});
            mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
            window.__probeCleanup = () => { cancelAnimationFrame(rafId); mo.disconnect(); };
            return color;
          })()`)
        }
        v.webContents.findInPage('青瓷')
        await new Promise(r => setTimeout(r, 1500))
        out[label] = { events, url: v.webContents.getURL(), destroyed: v.webContents.isDestroyed() }
      } catch (error) {
        out[label] = { error: String(error) }
      }
      host!.removeBrowserView(v)
      try { (v.webContents as unknown as { __probeCleanup?: () => void; close: () => void }).__probeCleanup?.(); v.webContents.close() } catch { /* teardown races fine */ }
    }
    await mk('defaultSession', {})
    await mk('bpmPartition', { partition: BROWSER_PANE_SESSION_PARTITION })
    await mk('V1-partitionAndSession', { partition: BROWSER_PANE_SESSION_PARTITION, alsoSession: true })
    await mk('V2-bg-ua-woh', { partition: BROWSER_PANE_SESSION_PARTITION, alsoSession: true, bg: true, ua: true, windowOpenHandler: true })
    await mk('V3-heavyJs', { partition: BROWSER_PANE_SESSION_PARTITION, alsoSession: true, bg: true, ua: true, windowOpenHandler: true, heavyJs: true })

    // V4: the BPM page-view LIFE — created DETACHED, loaded while detached,
    // THEN attached to a visible window with bounds (the embed). If this one
    // goes dead, the suppression is attach-after-load, an engine fact.
    {
      const v = new BrowserView({ webPreferences: { partition: BROWSER_PANE_SESSION_PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true } })
      let events = 0
      v.webContents.on('found-in-page', () => { events++; findCounters.foundInPageEvents++ })
      let attachErr: string | null = null
      try {
        await v.webContents.loadURL(base)
        await new Promise(r => setTimeout(r, 600))
        host!.addBrowserView(v)
        v.setBounds({ x: 20, y: 20, width: 500, height: 400 })
        await new Promise(r => setTimeout(r, 600))
        v.webContents.findInPage('青瓷')
        await new Promise(r => setTimeout(r, 1500))
      } catch (error) { attachErr = String(error) }
      out['V4-loadDetachedThenAttach'] = { events, attachErr }
      host!.removeBrowserView(v)
      try { v.webContents.close() } catch { /* races fine */ }
    }
    return out
  }

  host.show()
  await host.loadFile(join(BUILD, 'pages', 'host', 'host.html'))
  await until(async () => js('Boolean(window.__harness?.ready)'))
  // The host page renders conversation links against the fixture base URL.
  await js(`window.__poo265FixtureBase = ${JSON.stringify(`http://127.0.0.1:${fixtureServer.port}`)}; true`)
  // U5: the fixture workspace root — the canvas app's bundle path derives
  // from it (the openCanvas dispatch must match main's laid-out bundle).
  await js(`window.__poo265Workspace = ${JSON.stringify(workspace!)}; true`)
  result.viewport = await js<[number, number]>('[window.innerWidth, window.innerHeight]')
  result.dpr = await js('devicePixelRatio')
  result.hostWebContentsId = host.webContents.id

  const ctx: ScenarioContext = {
    host,
    manager: bpm,
    browserArea: browserArea!,
    fixtureServer,
    workspace: workspace!,
    session: SESSION,
    workspaceId: WORKSPACE_ID,
    evidence,
    capture,
    // N4: the real check is bound per scenario run (run token) in
    // runScenarios; this base instance must never be called.
    check: () => { throw new Error('ctx.check must be called from within a scenario run(ctx)') },
    // N2/R7: guest console errors are evidence for scenario assertions
    // (BROWSER-02 asserts CSP-blocked images this way) — only the CURRENT
    // scenario's entries (no cross-scenario bleed), returned as a copy so
    // later mutations cannot rewrite recorded evidence. The full list of all
    // scenarios stays in runtime.json.
    guestConsoleErrors: () => {
      const currentId = currentScenario ? (currentScenario.id as string) : null
      return result.guestConsoleErrors.filter(e => e.scenario === currentId).map(e => ({ ...e }))
    },
    // BROWSER-07: configure the stubbed answer for dialog.showMessageBox
    // (default 0 = the production cancelId — cancel). Reset back to 0 before
    // every scenario.
    setDialogResponse: (response: number) => { dialogResponse = response },
    // U7 (BROWSER-10): the recorded area context-menu templates since the
    // scenario started (the native popup is neutralized in the harness).
    contextMenus: () => contextMenuTemplates.map(t => JSON.parse(JSON.stringify(t))),
    // U6U7 r1 (BROWSER-10 ⌘F): the counted relay-chain legs.
    findCounters: () => ({ ...findCounters }),
    // U6U7 r1 (BROWSER-10): the recorded shell.openExternal calls. Consuming
    // marks them EXPECTED (the 「用默认浏览器打开」 real assertion); only
    // unconsumed entries fail the run at the end.
    consumeExternalOpens: () => {
      consumedExternalOpens = blockedExternalOpens.length
      return [...blockedExternalOpens]
    },
    // U6U7 r1 (⌘F 0-relay diagnosis): the in-process dual-view probe.
    findProbe: () => runFindProbe(),
    // U5: the canvas world (types.ts documents these extensions).
    canvasPinCalls: () => canvasPinCalls.map(c => ({ ...c })),
    canvasGuestEval: (expr: string) => host!.webContents.executeJavaScript(
      `window.electronAPI.canvasGuestEval(${JSON.stringify(expr)})`,
    ) as Promise<unknown>,
    // integ fix: non-throwing twin of the fixture-canvas-guest-eval lookup —
    // the same guest-URL predicate, without a reject per poll.
    canvasCarrierReady: () => {
      const { webContents } = require('electron') as { webContents: { getAllWebContents(): Electron.WebContents[] } }
      return webContents.getAllWebContents().some(wc => {
        try { return !wc.isDestroyed() && wc.getURL().includes(`${CANVAS_APP_ID}/index.html`) } catch { return false }
      })
    },
    canvasApp: () => canvasApp(),
  }
  // H0 r4 N3: the global timeout comes from the ACTUAL selection (unknown
  // POO265_SCENARIOS ids throw here and fail the run through the default
  // timer — same judgment as before, just computed in one place).
  const selected = selectScenarios()
  const selectedTimeoutMs = selected.length * 60000 + 120000
  rearmGlobalTimeout(selectedTimeoutMs)
  console.log(`[poo265-browser-unify] global timeout: ${Math.round(selectedTimeoutMs / 1000)}s (${selected.length} scenario(s) × 60s + 120s)`)
  let failed = await runScenarios(ctx, fixtureServer, selected)
  // M5: any deep link that reached the recorded openExternal stub means the
  // fixture touched the OS — always a failure. U6U7 r1: opens a scenario
  // EXPECTED and consumed (BROWSER-10's 「用默认浏览器打开」) don't count.
  const unconsumedExternalOpens = blockedExternalOpens.slice(consumedExternalOpens)
  if (unconsumedExternalOpens.length > 0) {
    console.error(`✗ ${unconsumedExternalOpens.length} unconsumed shell.openExternal attempt(s): ${unconsumedExternalOpens.join(', ')}`)
    failed++
  }
  // m4: orphan check() calls fail the whole run.
  if (result.orphanChecks.length > 0) {
    console.error(`✗ ${result.orphanChecks.length} orphan check(s) after their scenario had ended`)
    failed++
  }
  // R2: production-surface console errors that fired OUTSIDE any scenario
  // (scenario === null — e.g. a load-time error of the host/production pages)
  // have no scenario entry to fail — they fail the whole run here.
  const outsideScenarioErrors = result.consoleErrors.filter(e => e.scenario === null)
  if (outsideScenarioErrors.length > 0) {
    console.error(`✗ ${outsideScenarioErrors.length} production-surface console error(s) outside any scenario`)
    for (const e of outsideScenarioErrors.slice(0, 10)) console.error(`  [console] ${e.message}`)
    failed++
  }
  result.fixtureHits = fixtureServer.counts()
  result.fixtureHitsTotal = fixtureServer.hits()
  return failed
}

process.on('uncaughtException', error => {
  result.uncaughtExceptions.push(String(error.stack ?? error))
  void finish(1, error)
})
// m3: unhandled rejections used to vanish silently (or crash late); they end
// the run like uncaught exceptions.
process.on('unhandledRejection', reason => {
  result.unhandledRejections.push(String((reason as Error)?.stack ?? reason))
  void finish(1, reason)
})
// N5: Electron 39 quits with exit code 0 when its last window closes (also on
// macOS). A host window closed mid-run used to report "pass" with no
// runtime.json; turn it into a failed finish. Harmless during normal
// teardown: finish() has already set `finishing` before it destroys windows,
// so this cannot re-enter.
app.on('window-all-closed', () => {
  void finish(1, new Error('all windows closed before the run finished'))
})
let finishing = false
// N4: the global timeout scales with the scenario count. H0 r4 N3: it is
// computed HERE from the ACTUAL selected scenario count (60s × scenarios +
// 120s margin for build teardown / app startup / final teardown) — the old
// run.mjs regex-count of `status:'implemented'` source lines is gone. The
// provisional default below only covers app startup; main() re-arms the
// timer once the real selection is known (and prints the value).
const DEFAULT_GLOBAL_TIMEOUT_MS = 180000
let globalTimeoutMs = DEFAULT_GLOBAL_TIMEOUT_MS
let timer = setTimeout(() => finish(1, new Error(`global timeout after ${globalTimeoutMs}ms`)), globalTimeoutMs)
function rearmGlobalTimeout(ms: number): void {
  globalTimeoutMs = ms
  clearTimeout(timer)
  timer = setTimeout(() => finish(1, new Error(`global timeout after ${globalTimeoutMs}ms`)), globalTimeoutMs)
}
async function finish(code: number, error?: unknown): Promise<void> {
  if (finishing) return
  finishing = true
  clearTimeout(timer)
  if (error) result.error = String((error as Error)?.stack ?? error)
  result.blockedExternalOpens = [...blockedExternalOpens]
  try {
    for (const release of [
      () => bpm?.destroyAll(),
      () => { try { cpm?.destroyAll() } catch (e) { result.cleanupErrors.push(String(e)) } },
      () => { if (host && !host.isDestroyed()) host.destroy() },
      () => new Promise<void>(r => (server ? server.close(() => r()) : r())),
      () => { if (workspace) rmSync(workspace, { recursive: true, force: true }) },
    ]) {
      try { await release() } catch (e) { result.cleanupErrors.push(String(e)) }
    }
    for (const window of BrowserWindow.getAllWindows()) {
      try { if (!window.isDestroyed()) window.destroy() } catch (e) { result.cleanupErrors.push(String(e)) }
    }
    result.endedAt = new Date().toISOString()
    result.remainingWindows = BrowserWindow.getAllWindows().length
    // m3: writing runtime.json must never skip app.exit — a zombie Electron
    // process is worse than a missing evidence file.
    writeFileSync(join(OUT, 'runtime.json'), JSON.stringify(result, null, 2))
  } finally {
    const scenarioEntries = result.scenarios
    const passed = scenarioEntries.filter(s => s.ok === true).length
    const scenarioFailures = scenarioEntries.length - passed
    // Other observation (r2): the summary must reconcile with the exit code —
    // a global failure (unknown scenario id, orphan checks, blocked external
    // opens, reset errors) with zero scenario failures used to print
    // "failures: 0" while exiting 1.
    const failures = code !== 0 && scenarioFailures === 0 ? 1 : scenarioFailures
    const implementedFailures = scenarioEntries.filter(s => !s.ok && s.status === 'implemented').length
    const definedFailures = scenarioEntries.filter(s => !s.ok && s.status === 'defined').length
    const smokeFailures = scenarioEntries.filter(s => !s.ok && s.status === 'smoke').length
    // m4: the summary line must reconcile with the exit code — explicitly
    // running a 'defined' placeholder fails the run and shows up here; a
    // 'smoke' failure shows as non-blocking (U8b).
    console.log(`SCENARIOS ${passed}/${scenarioEntries.length} passed (failures: ${failures}, implemented failures: ${implementedFailures}, defined failures: ${definedFailures}, smoke failures (non-blocking): ${smokeFailures}, orphan checks: ${result.orphanChecks.length}, blocked external opens: ${result.blockedExternalOpens.length}, stubbed dialogs: ${result.dialogs.length}${code !== 0 && scenarioFailures === 0 ? '; global failure — see error above' : ''})`)
    console.log(`EVIDENCE ${OUT}`)
    app.exit(code)
  }
}

// N6/R7: run.mjs forwards SIGALRM (perl alarm), SIGTERM (CI), SIGINT (Ctrl-C)
// and SIGHUP (terminal hangup) from the outer caller. H0 r4 N1: SIGTERM /
// SIGINT / SIGHUP never reach JS `process.on` handlers in the Electron main
// process — Chromium converts them into a graceful quit, and only SIGALRM
// surfaces as a JS signal. The JS-side hook for every OTHER early-exit path
// is `before-quit`: a quit requested before the run finished (outer signal,
// OS session end) is intercepted, recorded as a failed finish, and torn down
// cleanly (~1s). `app.exit()` — the normal teardown path — does NOT emit
// before-quit, so a completed run is unaffected. (Registered after
// finish/timer so a signal arriving mid-module-init cannot hit the TDZ.)
process.on('SIGALRM', () => { void finish(1, new Error('terminated by SIGALRM')) })
app.on('before-quit', (event) => {
  event.preventDefault()
  void finish(1, new Error('quit requested before the run finished'))
})

main()
  .then(failed => finish(failed > 0 ? 1 : 0))
  .catch(e => finish(1, e))
