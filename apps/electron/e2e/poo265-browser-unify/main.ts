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
import { app, BrowserWindow, ipcMain } from 'electron'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join, extname } from 'node:path'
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

mkdirSync(OUT, { recursive: true })
const result: Record<string, unknown> & {
  scenarios: Array<Record<string, unknown>>
  captures: Array<Record<string, unknown>>
  evidenceFiles: string[]
  consoleErrors: Array<Record<string, unknown>>
  cleanupErrors: unknown[]
  uncaughtExceptions: string[]
} = {
  sourceRef: SOURCE_REF,
  startedAt: new Date().toISOString(),
  scenarios: [],
  captures: [],
  evidenceFiles: [],
  consoleErrors: [],
  cleanupErrors: [],
  uncaughtExceptions: [],
}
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
    const path = decodeURIComponent((req.url ?? '/').split('?')[0]!)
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
    const candidates: Array<[string, string]> = []
    if (path.startsWith('/local-html/')) candidates.push([join(workspaceRoot, 'fixtures', path.slice(1)), path.slice(1)])
    if (path === '/local-html' || path === '/local-html/') candidates.push([join(workspaceRoot, 'fixtures', 'local-html', 'index.html'), 'local-html/index.html'])
    candidates.push([join(BUILD, 'fixtures', path.slice(1)), path.slice(1)])
    if (path === '/') candidates.push([join(BUILD, 'fixtures', 'links.html'), 'links.html'])
    for (const [file, label] of candidates) {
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
  }
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${ok ? '' : ` — ${JSON.stringify(detail ?? '')}`}`)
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
    result.scenarios.push(entry)
    currentScenario = entry
    console.log(`▶ ${scenario.id} — ${scenario.title}`)
    try {
      await scenario.run(ctx)
      if (!entry.failedChecks) {
        entry.ok = true
        console.log(`✓ ${scenario.id}`)
      } else {
        entry.ok = false
        entry.error = `${entry.failedChecks} check(s) failed`
        console.error(`✗ ${scenario.id} — ${entry.error}`)
      }
    } catch (error) {
      entry.ok = false
      entry.error = String((error as { stack?: string })?.stack ?? error)
      console.error(`✗ ${scenario.id} — ${entry.error}`)
    }
    entry.endedAt = new Date().toISOString()
    if (!entry.ok) failed++
    currentScenario = null
  }
  return failed
}

// ── Main ───────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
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
      if (level >= 3) result.consoleErrors.push({ webContentsId: contents.id, message })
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

  ipcMain.handle('fixture-browser', async (_event, method: string, ...args: unknown[]) => {
    if (method === 'create') {
      // openBrowserLink calls create({show:false, bindToSessionId}); the fixture
      // session is always sess-a in workspace ws-a.
      const options = (args[0] ?? {}) as { show?: boolean; bindToSessionId?: string }
      const sessionId = options.bindToSessionId && options.bindToSessionId !== SESSION ? null : SESSION
      if (!sessionId) throw new Error(`fixture only provides session ${SESSION}`)
      return bpm!.createForSession(sessionId, { show: options.show ?? false, allowReuseManual: false, workspaceId: WORKSPACE_ID })
    }
    if (method === 'list') return bpm!.listInstances()
    if (method === 'embed') return bpm!.embedInstance(args[0] as string, host!, args[1] as never)
    if (method === 'destroy') return bpm!.requestDestroy(args[0] as string)
    if (method === 'unembed') return bpm!.unembedInstance(args[0] as string)
    if (method === 'focus') return bpm!.focus(args[0] as string, host!)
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
  const failed = await runScenarios(ctx)
  result.fixtureHits = fixtureServer.counts()
  result.fixtureHitsTotal = fixtureServer.hits()
  return failed
}

process.on('uncaughtException', error => {
  result.uncaughtExceptions.push(String(error.stack ?? error))
  void finish(1, error)
})
let finishing = false
const timer = setTimeout(() => finish(1, new Error('global timeout')), 180000)
async function finish(code: number, error?: unknown): Promise<void> {
  if (finishing) return
  finishing = true
  clearTimeout(timer)
  if (error) result.error = String((error as Error)?.stack ?? error)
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
  writeFileSync(join(OUT, 'runtime.json'), JSON.stringify(result, null, 2))
  const scenarioEntries = result.scenarios
  const passed = scenarioEntries.filter(s => s.ok).length
  console.log(`SCENARIOS ${passed}/${scenarioEntries.length} passed (implemented failures: ${scenarioEntries.filter(s => !s.ok && s.status === 'implemented').length})`)
  console.log(`EVIDENCE ${OUT}`)
  app.exit(code)
}

main()
  .then(failed => finish(failed > 0 ? 1 : 0))
  .catch(e => finish(1, e))
