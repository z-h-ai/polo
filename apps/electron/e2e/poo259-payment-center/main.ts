/**
 * poo259-payment-center U1 harness orchestrator.
 *
 * Real Electron + the PRODUCTION webview gate (apps/electron/src/main/webview-security.ts,
 * installed unmodified) + a local stub admin on loopback mirroring the polo-admin
 * payment contract. The host page opens ONE regular webapp tab (normal scoped
 * `persist:tab-app-…` partition derived by the same shared function the gate
 * enforces) and runs the minimal scenario plus the six U1 spikes:
 *
 *   minimal  open tab → stub handoff → land on /pay/<psid>/credits/consumption
 *            with the cookie accepted → page-title-updated / page-favicon-updated
 *            reach the host → host probe returns the expected state
 *   spike 1  cookie sent again on next same-origin navigation and after reload()
 *   spike 2  host-side probe timing (did-stop-loading +0/300/1000ms,
 *            did-navigate, did-navigate-in-page) and executeJavaScript failures
 *   spike 3  popups WITHOUT allowpopups (window.open, target=_blank, file:)
 *            against the production setWindowOpenHandler
 *   spike 4  changing the src attribute of an attached <webview>
 *   spike 5  session.clearStorageData() while the guest is alive
 *   spike 6  harness host CSP vs production renderer CSP (loopback img-src)
 *
 * The harness never logs the ticket fragment: URLs are masked to
 * origin+path+#ticket=<len> everywhere (evidence JSON included). The
 * shell.openExternal patch below RECORDS the external-open path and suppresses
 * the actual system-browser open so runs stay hermetic — the gate decision
 * itself is untouched.
 *
 * Modeled on e2e/poo159-unified-browser/main.ts (main wiring) and
 * e2e/poo221-chat-layout (build/preload/host chain).
 */
import { app, BrowserWindow, ipcMain, session, shell, webContents } from 'electron'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import log from 'electron-log/main'
import { installWebviewSecurityHandlers, setWebviewScopeResolver } from '../../src/main/webview-security'
import { setSyncTrustedProductSpaceAccountId } from '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '@polo-ai/server-core/runtime/product-space-executions'
import { tabAppPartitionForScope } from '../../src/shared/tab-browser-partition'
import { createStubAdmin, type StubAdmin } from './stub-admin'

const BUILD = process.env.POO259_BUILD_DIR!
const OUT = process.env.POO259_EVIDENCE_DIR!
const SOURCE_REF = process.env.POO259_SOURCE_REF ?? 'unknown'
const REPO_ROOT = process.env.POO259_REPO_ROOT ?? ''
const ADMIN_PORT = Number(process.env.POO259_ADMIN_PORT!)
const OUTSIDE_PORT = Number(process.env.POO259_OUTSIDE_PORT!)
if (!BUILD || !OUT || !Number.isFinite(ADMIN_PORT) || !Number.isFinite(OUTSIDE_PORT)) {
  throw new Error('poo259 harness requires POO259_BUILD_DIR, POO259_EVIDENCE_DIR, POO259_ADMIN_PORT, POO259_OUTSIDE_PORT')
}

const PSID = 'ps-fixture-1'
const CONSUMPTION_PATH = `/pay/${PSID}/credits/consumption`
const ACCOUNT_ID = 'fixture-account'
const PRODUCT_SPACE_ID = 'fixture-space'
const WORKSPACE_ID = 'ws-a'
/** The exact partition the gate derives — the renderer tab must use this. */
const PARTITION = tabAppPartitionForScope({ accountId: ACCOUNT_ID, productSpaceId: PRODUCT_SPACE_ID, workspaceId: WORKSPACE_ID })

const startedAt = new Date().toISOString()
const result: Record<string, unknown> = {
  sourceRef: SOURCE_REF,
  startedAt,
  electron: process.versions.electron,
  partition: PARTITION,
  adminOrigin: `http://127.0.0.1:${ADMIN_PORT}`,
  outsideOrigin: `http://127.0.0.1:${OUTSIDE_PORT}`,
  checks: [],
  captures: [],
  probes: {},
  spikes: {},
  externalOpens: [],
  popupWindowsCreated: 0,
  consoleErrors: [],
  openExternalPatchOk: null,
  gateLogLines: [],
  productionCsp: null,
  harnessCsp: null,
}
const check = (name: string, ok: boolean, detail?: unknown) => {
  result.checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`, ok ? '' : JSON.stringify(detail ?? null))
}
const delay = (ms = 200) => new Promise<void>(r => setTimeout(r, ms))
async function until(probe: () => unknown | Promise<unknown>, ms = 15000) {
  const end = Date.now() + ms
  let last: unknown
  while (Date.now() < end) {
    try { last = await probe(); if (last) return } catch (error) { last = error }
    await delay(80)
  }
  throw new Error(`Timeout after ${ms}ms: ${String(last).slice(0, 200)}`)
}

/** origin+path+#ticket=<len> — the ticket value never reaches a log. */
function maskUrl(url: string | undefined | null): string {
  if (!url) return ''
  const idx = url.indexOf('#')
  if (idx < 0) return url
  return `${url.slice(0, idx)}#ticket=<len=${url.length - idx - 1}>`
}
function ticketFingerprint(ticket: string): string {
  return `sha256:${createHash('sha256').update(ticket).digest('hex').slice(0, 10)}(len=${ticket.length})`
}

let host: BrowserWindow | null = null
let stub: StubAdmin | null = null
const js = async <T = any>(expr: string, timeoutMs = 15000): Promise<T> => {
  const wc = host!.webContents
  let timer: NodeJS.Timeout | null = null
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`executeJavaScript timeout (${timeoutMs})`)), timeoutMs)
  })
  try {
    return await Promise.race([wc.executeJavaScript(expr, true) as Promise<T>, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function captureHost(name: string) {
  host!.show()
  host!.focus()
  await delay(150)
  const image = await host!.capturePage()
  const path = join(OUT, `${name}.png`)
  writeFileSync(path, image.toPNG())
  result.captures.push({
    path,
    sha256: createHash('sha256').update(image.toPNG()).digest('hex'),
    capturedAt: new Date().toISOString(),
    url: maskUrl(host!.webContents.getURL()),
  })
}
async function captureGuest(name: string, guest: Electron.WebContents) {
  const image = await guest.capturePage()
  const path = join(OUT, `${name}.png`)
  writeFileSync(path, image.toPNG())
  result.captures.push({ path, boundary: 'guest captured separately from host', url: maskUrl(guest.getURL()) })
}

async function stubState() {
  return stub!.getState()
}

async function main() {
  mkdirSync(join(BUILD, 'profile'), { recursive: true })
  app.setPath('userData', join(BUILD, 'profile'))
  app.setPath('logs', join(BUILD, 'profile', 'logs'))
  // electron-log resolves its file path at first write; pin it to the run's
  // profile so gate log lines are hermetic (the default path is shared by
  // every dev Electron app on this machine).
  log.transports.file.resolvePathFn = () => join(BUILD, 'profile', 'logs', 'main.log')
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  app.commandLine.appendSwitch('disable-features', 'MacWebContentsOcclusion')

  // Record (and suppress) shell.openExternal BEFORE the production gate is
  // installed, so the spike observes the real deny+external-open path without
  // opening the user's system browser. Verified below; a failed patch only
  // weakens observation, never the gate.
  const shellAny = shell as unknown as Record<string, unknown>
  const patchedOpenExternal = (url: string) => {
    result.externalOpens.push({ url: maskUrl(String(url)), ts: Date.now() })
    return Promise.resolve()
  }
  const originalOpenExternal = shellAny.openExternal
  shellAny.openExternal = patchedOpenExternal
  result.openExternalPatchOk = shellAny.openExternal === patchedOpenExternal
  if (!result.openExternalPatchOk) shellAny.openExternal = originalOpenExternal

  await app.whenReady()
  app.dock?.hide()

  // Popup observation: only true popups count — a popup webContents always
  // carries hostWebContents (the host window's own webContents does not).
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() === 'window' && contents.hostWebContents !== null) {
      result.popupWindowsCreated += 1
      const popupEvents = (result.popupWindowEvents as Array<Record<string, unknown>> | undefined) ?? []
      popupEvents.push({
        id: contents.id,
        hostWebContentsId: contents.hostWebContents.id,
        createdAt: new Date().toISOString(),
      })
      result.popupWindowEvents = popupEvents
    }
    contents.on('console-message', (_e, level, message) => {
      if (level >= 3) result.consoleErrors.push({ webContentsId: contents.id, message: String(message).slice(0, 300) })
    })
  })

  // Stub admin FIRST: if another harness stole the ports, fail loudly here.
  stub = createStubAdmin({ adminPort: ADMIN_PORT, outsidePort: OUTSIDE_PORT })
  await stub.ready
  const health = await fetch(`http://127.0.0.1:${ADMIN_PORT}/__control/state`).then(r => r.status).catch(() => 0)
  if (health !== 200) throw new Error(`stub admin not healthy on ${ADMIN_PORT} (status ${health}) — port clash?`)

  // Production gate seams (poo159 pattern): trusted account + fence + window
  // workspace mapping, then the UNMODIFIED installWebviewSecurityHandlers.
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setRuntimeActiveProductSpace(PRODUCT_SPACE_ID)
  setWebviewScopeResolver({ getWorkspaceForWebContentsId: id => (host !== null && id === host.webContents.id ? WORKSPACE_ID : null) })
  installWebviewSecurityHandlers()

  // One ticket minted up front; its value lives only in this closure.
  const ticket = stub.issueTicket(PSID)
  const handoffUrl = ticket.handoffUrl
  result.ticket = { sha256Prefix: ticketFingerprint(ticket.ticketId), maskedUrl: maskUrl(handoffUrl) }

  ipcMain.handle('poo259-harness', (_event, method: string) => {
    if (method === 'launch') {
      return {
        adminOrigin: stub!.adminOrigin,
        outsideOrigin: stub!.outsideOrigin,
        partition: PARTITION,
        handoffUrl,
        handoffUrlMasked: maskUrl(handoffUrl),
        directUrl: `${stub!.adminOrigin}${CONSUMPTION_PATH}`,
        consumptionPath: CONSUMPTION_PATH,
      }
    }
    return null
  })

  host = new BrowserWindow({
    width: 1280,
    height: 900,
    useContentSize: true,
    show: false,
    webPreferences: {
      preload: join(BUILD, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
    },
  })
  host.on('page-title-updated', e => e.preventDefault())
  await host.loadFile(join(BUILD, 'pages', 'host.html'))
  await until(() => js('Boolean(window.__harness && window.__harness.ready)'))

  result.harnessCsp = await js('window.__harness.hostCsp()')
  const productionHtml = REPO_ROOT ? join(REPO_ROOT, 'apps/electron/src/renderer/index.html') : ''
  if (productionHtml && existsSync(productionHtml)) {
    const html = readFileSync(productionHtml, 'utf-8')
    const m = /Content-Security-Policy"\s+content="([^"]+)"/.exec(html)
    result.productionCsp = m ? m[1] : null
  }

  await journey(handoffUrl)
  await finish(0)
}

async function journey(handoffUrl: string) {
  const adminOrigin = stub!.adminOrigin

  /* ── minimal scenario ─────────────────────────────────────────────── */
  await js(`window.__harness.openTab(${JSON.stringify(handoffUrl)})`)
  await until(() => js('window.__harness.attached()'), 20000)
  const guestId = await js<number>('window.__harness.guestId()')
  const guest = webContents.fromId(guestId)!

  const partitionUsed = await js('window.__harness.partitionUsed()')
  check('S01 webview attached with the Main-derived scoped tab-app partition',
    partitionUsed === PARTITION, { partitionUsed, expected: PARTITION })
  check('S01 gate let the guest attach (webContents alive and correlated)',
    !guest.isDestroyed() && guest.getType() === 'webview', { guestId, type: guest.getType() })

  await until(() => guest.getURL().includes(CONSUMPTION_PATH), 30000)
  const landedUrl = guest.getURL()
  check('S01 guest landed on /pay/<psid>/credits/consumption', landedUrl.includes(CONSUMPTION_PATH), { landedUrl: maskUrl(landedUrl) })
  check('S01 handoff fragment erased (no ticket in URL)', !landedUrl.includes('#'), { landedUrl: maskUrl(landedUrl) })

  const state1 = await stubState()
  const redeem = state1.requests.find(r => r.path === '/api/auth/payment-handoff/redeem' && r.status === 200)
  check('S01 redeem POST claimed with a same-origin Origin header',
    Boolean(redeem) && redeem!.origin === `${adminOrigin}`,
    redeem ? { origin: redeem!.origin, note: redeem!.note } : state1.requests.slice(-5))
  const consumptionGet = [...state1.requests].reverse().find(r => r.path.startsWith(CONSUMPTION_PATH))
  check('S01 consumption GET carried the organization_session cookie (accepted)',
    Boolean(consumptionGet) && consumptionGet!.cookieNames.includes('organization_session') && consumptionGet!.cookieValid === true,
    consumptionGet ? { cookieNames: consumptionGet!.cookieNames, cookieValid: consumptionGet!.cookieValid } : null)

  await until(async () => {
    const events = await js<Array<{ type: string; title?: string }>>('window.__harness.events()')
    return events.some(e => e.type === 'page-title-updated' && e.title === '积分与用量')
  }, 10000)
  await until(async () => {
    const events = await js<Array<{ type: string; favicons?: string[] }>>('window.__harness.events()')
    return events.some(e => e.type === 'page-favicon-updated' && (e.favicons ?? []).some(f => f.includes('/icon.svg')))
  }, 10000)
  check('S03 page-title-updated「积分与用量」reached the host', true, null)
  check('S03 page-favicon-updated (/icon.svg) reached the host', true, null)

  const settledProbe = await js<{ ok: boolean; result?: Record<string, unknown> }>("window.__harness.probeNow('settled')")
  check('S01 settled host probe returns the ok state (pay-home, no expiry marker)',
    settledProbe.ok && settledProbe.result?.hasPayHome === true && settledProbe.result?.state === null && settledProbe.result?.hasEntry === false,
    settledProbe)
  check('S01 no popup window webContents created so far', result.popupWindowsCreated === 0, { count: result.popupWindowsCreated })

  await captureHost('01-consumption-page')
  await captureGuest('01-consumption-page-guest', guest)

  /* ── spike 1: cookie persistence across navigation + reload ───────── */
  await js(`window.__harness.navigateGuest(${JSON.stringify(`${adminOrigin}${CONSUMPTION_PATH}?again=1`)})`)
  await until(() => guest.getURL().includes('?again=1'), 10000)
  await delay(200)
  const again = [...(await stubState()).requests].reverse().find(r => r.path.includes('?again=1'))
  check('spike1 cookie sent on the next same-origin navigation',
    Boolean(again) && again!.cookieValid === true, again ? { cookieNames: again!.cookieNames } : null)

  await js('window.__harness.resetProbes()')
  await js('window.__harness.armProbes()')
  await js('window.__harness.reloadGuest()')
  await until(async () => {
    const r = await js<{ ok: boolean; result?: Record<string, unknown> }>("window.__harness.probeNow('spike1-reload-settle')")
    return r.ok && r.result?.hasPayHome === true
  }, 15000)
  const afterReload = [...(await stubState()).requests].reverse().find(r => r.path.startsWith(CONSUMPTION_PATH))
  check('spike1 cookie sent again after reload()', Boolean(afterReload) && afterReload!.cookieValid === true,
    afterReload ? { path: afterReload!.path, cookieValid: afterReload!.cookieValid } : null)

  /* ── spike 2 (round ok): probe timing on a full reload of the ok page ── */
  await delay(2600) // let the armed +1000ms probe timers fire
  const probesOk = await js<Array<Record<string, unknown>>>('window.__harness.probes()')
  ;(result.probes as Record<string, unknown>).reloadOkPage = probesOk
  check('spike2 probes recorded across one reload round (0/300/1000ms + navigate events)',
    probesOk.length >= 5, { count: probesOk.length, labels: probesOk.map(p => p.label) })
  const throwing = probesOk.filter(p => p.ok === false)
  ;(result.probes as Record<string, unknown>).reloadOkPageThrows = throwing

  /* ── spike 3: popups WITHOUT allowpopups vs the production handler ──
     Observed production behavior (run 2): a <webview> without allowpopups
     blocks popups at the EMBEDDER level — window.open() returns null, NO
     popup webContents is provisioned (only true popups carry hostWebContents),
     and the guest's production setWindowOpenHandler is NEVER consulted (the
     deny+openExternal path does not fire, no external open is recorded, the
     outside server receives no window-open/target-blank hit). The checks
     below assert exactly that. */
  const hitsBefore = async () => (await stubState()).outsideHits.map(h => h.via)
  const beforeOpens = result.externalOpens.length as number
  const beforePopups = result.popupWindowsCreated as number
  const beforeVias = await hitsBefore()
  // __payOpenExternal returns true when window.open() yielded null (denied).
  const openRet = await js<unknown>("window.__harness.guestJs('window.__payOpenExternal()')")
  await delay(600)
  const viasAfterWindowOpen = await hitsBefore()
  check('spike3 window.open(http) without allowpopups — popup dead-ended at the embedder (window.open → null): no popup webContents, NO external open, no outside hit',
    openRet === true && result.popupWindowsCreated === beforePopups && (result.externalOpens.length as number) === beforeOpens
      && !viasAfterWindowOpen.includes('window-open'),
    { openRet: String(openRet), externalOpens: result.externalOpens.slice(beforeOpens), popupWindowsCreated: result.popupWindowsCreated, vias: viasAfterWindowOpen })

  await js("window.__harness.guestJs('window.__payClickBlank()')")
  await delay(600)
  const viasAfterBlank = await hitsBefore()
  check('spike3 target=_blank without allowpopups — same embedder block: no popup webContents, NO external open, no outside hit',
    result.popupWindowsCreated === beforePopups && (result.externalOpens.length as number) === beforeOpens
      && !viasAfterBlank.includes('target-blank'),
    { externalOpens: result.externalOpens.slice(beforeOpens), popupWindowsCreated: result.popupWindowsCreated, vias: viasAfterBlank })

  const urlAfterFileOpen = guest.getURL()
  await js("window.__harness.guestJs('window.__payOpenExternalFile()')")
  await delay(500)
  await js("window.__harness.guestJs('window.__payClickFile()')")
  await delay(700)
  const urlAfterFileLink = guest.getURL()
  const fileBlockSeen = (result.consoleErrors as Array<{ message: string }>).some(c => c.message.includes('Not allowed to load local resource'))
  check('spike3 file: — window.open and plain file: anchor both blocked in-guest (URL unchanged, no external open, Chromium "Not allowed to load local resource")',
    urlAfterFileLink === urlAfterFileOpen && (result.externalOpens.length as number) === beforeOpens && fileBlockSeen,
    { urlAfterFileOpen: maskUrl(urlAfterFileOpen), urlAfterFileLink: maskUrl(urlAfterFileLink), popupWindowsCreated: result.popupWindowsCreated, fileBlockSeen })

  const beforeCross = result.externalOpens.length as number
  await js("window.__harness.guestJs('window.__payClickCrossOrigin()')")
  await until(async () => (await stubState()).outsideHits.some(h => h.via === 'plain-cross-origin-link'), 10000)
  check('spike3 plain cross-origin http anchor — in-guest navigation allowed today (tab-app branch), outside server recorded the hit',
    (result.externalOpens.length as number) - beforeCross === 0,
    { outsideHits: (await stubState()).outsideHits.filter(h => h.via === 'plain-cross-origin-link') })
  await captureHost('02-cross-origin-outside')

  /* ── spike 4: changing the src attribute of an attached webview ───── */
  const urlBeforeSrc = guest.getURL()
  await js(`window.__harness.setSrc(${JSON.stringify(`${adminOrigin}${CONSUMPTION_PATH}?via=src-change`)})`)
  await until(() => guest.getURL().includes('?via=src-change'), 10000)
  check('spike4 changing src of an attached <webview> NAVIGATES the guest (implementation will key-remount regardless)',
    !guest.isDestroyed() && guest.getURL() !== urlBeforeSrc,
    { before: maskUrl(urlBeforeSrc), after: maskUrl(guest.getURL()) })

  /* ── spike 5a: server-side expiry → SSR login card (probe timing data) ── */
  stub!.expireAllSessions()
  await js('window.__harness.resetProbes()')
  await js('window.__harness.armProbes()')
  await js('window.__harness.reloadGuest()')
  await until(async () => {
    const r = await js<{ ok: boolean; result?: Record<string, unknown> }>("window.__harness.probeNow('spike5a-expired-poll')")
    return r.ok && r.result?.hasEntry === true
  }, 15000)
  await delay(2600)
  const probesExpired = await js<Array<Record<string, unknown>>>('window.__harness.probes()')
  ;(result.probes as Record<string, unknown>).reloadExpiredPage = probesExpired
  const expiredWithMarker = probesExpired.filter(p => p.ok && (p.result as Record<string, unknown>)?.state === 'expired')
  check('spike2/5a SSR expiry marker (meta polo-session-state=expired) visible to host probes after reload',
    expiredWithMarker.length > 0, { probes: probesExpired.map(p => ({ label: p.label, ok: p.ok, result: p.result, error: p.error })) })
  await captureHost('03-expired-login-card')
  await captureGuest('03-expired-login-card-guest', guest)

  /* ── spike 5b: clearStorageData() while the guest is alive ────────── */
  const guestIdBeforeClear = await js<number>('window.__harness.guestId()')
  const requestsBeforeClear = (await stubState()).requests.length
  await session.fromPartition(PARTITION).clearStorageData()
  await js('window.__harness.resetProbes()')
  await js('window.__harness.armProbes()')
  await js('window.__harness.reloadGuest()')
  await until(async () => {
    const r = await js<{ ok: boolean; result?: Record<string, unknown> }>("window.__harness.probeNow('spike5b-clear-poll')")
    return r.ok && r.result?.hasEntry === true
  }, 15000)
  const afterClear = [...(await stubState()).requests.slice(requestsBeforeClear)].reverse().find(r => r.path.startsWith(CONSUMPTION_PATH))
  const guestIdAfterClear = await js<number>('window.__harness.guestId()')
  const guestAlive = !webContents.fromId(guestIdAfterClear)!.isDestroyed()
  check('spike5 clearStorageData() while the guest is alive: cookie GONE on the next request (no organization_session sent)',
    Boolean(afterClear) && afterClear!.cookieNames.length === 0 && afterClear!.cookieValid === false,
    afterClear ? { path: afterClear!.path, cookieNames: afterClear!.cookieNames, cookieValid: afterClear!.cookieValid } : null)
  check('spike5 guest SURVIVES clearStorageData (same webContents id, still attached)',
    guestIdAfterClear === guestIdBeforeClear && guestAlive && await js('window.__harness.attached()'),
    { guestIdBeforeClear, guestIdAfterClear })
  const probeAfterClear = await js<{ result?: Record<string, unknown> }>("window.__harness.probeNow('spike5b-final')")
  check('spike5 after clear the guest shows the SSR login card (state=expired + payment-session-entry)',
    probeAfterClear.result?.state === 'expired' && probeAfterClear.result?.hasEntry === true, probeAfterClear)

  /* ── spike 6: harness host CSP allows loopback http images ────────── */
  const cspProbe = await js<{ ok: boolean; detail: string }>(`window.__harness.imgLoopbackOk(${JSON.stringify(`${adminOrigin}/icon.svg?csp-probe=1`)})`)
  check('spike6 harness host CSP allows loopback http img (production renderer CSP does not — see evidence.productionCsp)',
    cspProbe.ok, { cspProbe, harnessCsp: result.harnessCsp, productionCsp: result.productionCsp })
  await captureHost('04-final-host')
}

let finishing = false
async function finish(code: number, error?: unknown) {
  if (finishing) return
  finishing = true
  try {
    result.finishedAt = new Date().toISOString()
    if (error) (result as { fatal?: string }).fatal = String((error as Error)?.stack ?? error)
    // Gate log lines (electron-log file transport) — already masked upstream by
    // describeUrlForLog; kept as spike 3 evidence.
    const logPath = join(BUILD, 'profile', 'logs', 'main.log')
    if (existsSync(logPath)) {
      const raw = readFileSync(logPath, 'utf-8')
      result.gateLogLines = raw.split('\n').filter(l => l.includes('webview-security')).slice(-100)
    }
    const events = await js('window.__harness.events()').catch(() => null)
    if (events) (result as { hostEvents?: unknown }).hostEvents = events
    if (stub) (result as { stubFinalState?: unknown }).stubFinalState = stub.getState()
    writeFileSync(join(OUT, 'results.json'), JSON.stringify(result, null, 2))
    const failed = (result.checks as Array<{ name: string; ok: boolean }>).filter(c => !c.ok)
    for (const f of failed) console.error('FAIL', f.name)
    console.log(`[poo259] checks: ${(result.checks as unknown[]).length - failed.length} passed, ${failed.length} failed → evidence ${OUT}`)
  } catch (writeError) {
    console.error('[poo259] finish() failed:', writeError)
    code = code === 0 ? 1 : code
  }
  stub?.close().catch(() => {})
  app.exit(code)
}

process.on('uncaughtException', error => {
  console.error('[poo259] uncaughtException:', error)
  void finish(1, error)
})
const timer = setTimeout(() => finish(1, 'global timeout'), 240000)
timer.unref?.()

main().catch(error => { console.error('[poo259] main failed:', error); return finish(1, error) })
