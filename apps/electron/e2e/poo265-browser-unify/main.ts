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
import { app, BrowserWindow, ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join, extname, resolve, sep } from 'node:path'
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { BrowserPaneManager } from '../../src/main/browser-pane-manager'
import { setSyncTrustedProductSpaceAccountId } from '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '@polo-ai/server-core/runtime/product-space-executions'
import { scenarios } from './scenarios'
import type { ScenarioContext, FixtureServer } from './scenarios/types'

// esbuild compiles this module to CJS for Electron main, where import.meta is
// unavailable — __dirname is the build dir at runtime.
const BUILD = process.env.POO265_BUILD_DIR!
const OUT = process.env.POO265_EVIDENCE_DIR!
const SOURCE_REF = process.env.POO265_SOURCE_REF ?? 'unknown'
const SESSION = 'sess-a'
const WORKSPACE_ID = 'ws-a'

// H0 r1 (M5): production handleDeepLinkUrl falls back to shell.openExternal
// whenever deep-link handling throws — and every fixture page click on an
// empty-state example card produces a poloai:// URL. On a machine with a real
// Polo install that would open real product links with the real account. The
// harness replaces openExternal with a recorder at startup; any recorded
// attempt fails the run (see main()).
const blockedExternalOpens: string[] = []
;(shell as unknown as { openExternal: (url: string) => Promise<unknown> }).openExternal = async (url: string) => {
  blockedExternalOpens.push(url)
  console.warn(`[poo265-browser-unify] blocked shell.openExternal (run will fail): ${url}`)
}

mkdirSync(OUT, { recursive: true })
const result: Record<string, unknown> & {
  scenarios: Array<Record<string, unknown>>
  captures: Array<Record<string, unknown>>
  evidenceFiles: string[]
  consoleErrors: Array<{ webContentsId: number; scenario: string | null; message: string }>
  cleanupErrors: unknown[]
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
  cleanupErrors: [],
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
let server: ReturnType<typeof createServer> | null = null
let workspace: string | null = null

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
function check(name: string, ok: boolean, detail?: unknown) {
  const entry = { name, ok, detail: detail === undefined ? null : detail }
  if (currentScenario) {
    ;(currentScenario.checks as Array<Record<string, unknown>>).push(entry)
    if (!ok) currentScenario.failedChecks = ((currentScenario.failedChecks as number) ?? 0) + 1
  } else {
    // m4: a check() arriving after its scenario ended (late async continuation,
    // or a timed-out scenario still running) is bookkept, not silently logged —
    // it fails the whole run (scenarios must check() before run() returns).
    result.orphanChecks.push({ ...entry, at: new Date().toISOString() })
    console.error(`  [ORPHAN CHECK] ${name} — check() called with no running scenario`)
  }
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${ok ? '' : ` — ${JSON.stringify(detail ?? '')}`}`)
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

// m4: scenario-level isolation — Main-side instances destroyed and the host
// page's atoms reset to their defaults before every scenario.
async function resetBetweenScenarios(): Promise<void> {
  try {
    bpm?.destroyAll()
    await until(() => (bpm?.listInstances().length ?? 0) === 0, 10000)
    if (host && !host.isDestroyed()) await host.webContents.executeJavaScript('window.__harness.reset()')
  } catch (error) {
    result.cleanupErrors.push(`scenario reset: ${String((error as Error)?.stack ?? error)}`)
  }
}

async function runScenarios(ctx: ScenarioContext): Promise<number> {
  const selected = selectScenarios()
  console.log(`[poo265-browser-unify] scenarios: ${selected.map(s => s.id).join(', ') || '(none)'}`)
  let failed = 0
  for (const scenario of selected) {
    const entry: Record<string, unknown> = {
      id: scenario.id,
      title: scenario.title,
      unit: scenario.unit,
      status: scenario.status,
      startedAt: new Date().toISOString(),
      failedChecks: 0,
      checks: [],
    }
    console.log(`▶ ${scenario.id} — ${scenario.title}`)
    // Reset BEFORE the entry becomes currentScenario, so console errors fired
    // by the teardown/destroyAll of the previous scenario are not attributed
    // to this one.
    await resetBetweenScenarios()
    result.scenarios.push(entry)
    currentScenario = entry
    try {
      await runScenarioGuarded(scenario, ctx)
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
    if (!entry.ok) failed++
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

  // Fixture account/space (isolated): no production backend is contacted.
  setSyncTrustedProductSpaceAccountId('fixture-account')
  setRuntimeActiveProductSpaceAccount('fixture-account')
  setRuntimeActiveProductSpace('fixture-space')

  // Isolated temp workspace with the local-html fixture copy; removed on teardown.
  workspace = mkdtempSync(join(tmpdir(), 'poo265-workspace-'))
  mkdirSync(join(workspace, 'fixtures'), { recursive: true })
  cpSync(join(__dirname, 'fixtures', 'local-html'), join(workspace, 'fixtures', 'local-html'), { recursive: true })

  const fixtureServer = await startFixtureServer()
  result.fixtureServer = { url: `http://127.0.0.1:${fixtureServer.port}`, workspace }

  app.on('web-contents-created', (_event, contents) => {
    contents.on('console-message', (_e, level, message) => {
      // m3: attribute each console error to the scenario running when it fired.
      if (level >= 3) result.consoleErrors.push({ webContentsId: contents.id, scenario: currentScenario ? (currentScenario.id as string) : null, message })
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

  // Mirror manager events into the host renderer the way production wires it.
  bpm.onStateChange(info => { if (host && !host.isDestroyed()) host.webContents.send('state', info) })
  bpm.onRemoved(id => { if (host && !host.isDestroyed()) host.webContents.send('removed', id) })
  bpm.onInteracted(id => { if (host && !host.isDestroyed()) host.webContents.send('interacted', id) })
  bpm.onElementPickerEvent(event => { if (host && !host.isDestroyed()) host.webContents.send('picker', event) })
  bpm.onDownloadEvent(event => { if (host && !host.isDestroyed()) host.webContents.send('download', event) })
  // The production OPEN_REQUESTED path: Main hands the presenting workbench
  // window to the renderer; useSidebarBrowserSync owns the presentation.
  bpm.onOpenRequested((info, target, reason) => target.webContents.send('open', info, reason))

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

  host.show()
  await host.loadFile(join(BUILD, 'pages', 'host', 'host.html'))
  await until(async () => js('Boolean(window.__harness?.ready)'))
  // The host page renders conversation links against the fixture base URL.
  await js(`window.__poo265FixtureBase = ${JSON.stringify(`http://127.0.0.1:${fixtureServer.port}`)}; true`)
  result.viewport = await js<[number, number]>('[window.innerWidth, window.innerHeight]')
  result.dpr = await js('devicePixelRatio')
  result.hostWebContentsId = host.webContents.id

  const ctx: ScenarioContext = {
    host,
    manager: bpm,
    fixtureServer,
    workspace: workspace!,
    session: SESSION,
    workspaceId: WORKSPACE_ID,
    evidence,
    capture,
    check,
  }
  let failed = await runScenarios(ctx)
  // M5: any deep link that reached the recorded openExternal stub means the
  // fixture touched the OS — always a failure.
  if (blockedExternalOpens.length > 0) {
    console.error(`✗ ${blockedExternalOpens.length} blocked shell.openExternal attempt(s): ${blockedExternalOpens.join(', ')}`)
    failed++
  }
  // m4: orphan check() calls fail the whole run.
  if (result.orphanChecks.length > 0) {
    console.error(`✗ ${result.orphanChecks.length} orphan check(s) after their scenario had ended`)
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
let finishing = false
const timer = setTimeout(() => finish(1, new Error('global timeout')), 180000)
async function finish(code: number, error?: unknown): Promise<void> {
  if (finishing) return
  finishing = true
  clearTimeout(timer)
  if (error) result.error = String((error as Error)?.stack ?? error)
  result.blockedExternalOpens = [...blockedExternalOpens]
  try {
    for (const release of [
      () => bpm?.destroyAll(),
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
    const failures = scenarioEntries.length - passed
    const implementedFailures = scenarioEntries.filter(s => !s.ok && s.status === 'implemented').length
    const definedFailures = scenarioEntries.filter(s => !s.ok && s.status === 'defined').length
    // m4: the summary line must reconcile with the exit code — explicitly
    // running a 'defined' placeholder fails the run and shows up here.
    console.log(`SCENARIOS ${passed}/${scenarioEntries.length} passed (failures: ${failures}, implemented failures: ${implementedFailures}, defined failures: ${definedFailures}, orphan checks: ${result.orphanChecks.length}, blocked external opens: ${result.blockedExternalOpens.length})`)
    console.log(`EVIDENCE ${OUT}`)
    app.exit(code)
  }
}

main()
  .then(failed => finish(failed > 0 ? 1 : 0))
  .catch(e => finish(1, e))
