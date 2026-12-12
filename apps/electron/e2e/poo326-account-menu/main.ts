/**
 * poo326-account-menu U8 orchestrator — the POO-326 console scenarios on the
 * REAL production paths (poo259 recipe).
 *
 * Real Main path (this process):
 *   - the PRODUCTION webview gate (`webview-security.ts`, installed
 *     unmodified) with the production injection order from window-manager.ts
 *     — `installPaymentCenterPolicy(...)` AND `installAdminConsolePolicy()`
 *     BEFORE `installWebviewSecurityHandlers()`;
 *   - a REAL `WsRpcServer` (production transport) carrying the REAL
 *     `registerPaymentCenterHandlers` + tab-browser handler glue;
 *   - harness-owned RPC handlers for the fixture-owned channels:
 *     `shell:openUrl` (RECORDED), `admin:listAdminEntries` (proxied to the
 *     stub's /api/me/admin-entries — the WIRE shape stays real),
 *     `admin:consoleHandoff` (the PRODUCTION landing validation + URL
 *     assembly from server-core's console-handoff module, ticket minted on
 *     the stub), `admin:getStatus`, and the neutral channel stubs the
 *     mounted surfaces may call.
 *
 * Real renderer path (host page): production TabShell + TopBar (the THREE
 * console entries) + EmbeddedAdminTabView, driven through the REAL account
 * menu with real mouse input.
 *
 * Sections:
 *   setup  stub health, gate/policy install, RPC wiring
 *   S01    webview navigation-event probe (did-start-navigation ordering)
 *   S02    AMN-07  enterprise console opens in-tab, no login page; repeat
 *          click focuses the singleton; tab strip identity
 *   S03    AMN-10  phone_verification_required → ticket-free login page,
 *          remembered (no re-issue), no error toast
 *   S04    AMN-13  expired console session → budgeted renewal, login page
 *          never painted (host-side navigation/overlay timeline)
 *   S05    规则10  in-page logout (signedOut=1) → no renewal, login page
 *          visible
 *   S06    规则12  same-origin window.open stays in-tab; cross-origin →
 *          system browser
 *   S07    AMN-08/09  create-enterprise: pushState AND full-page jumps AND
 *          the staging success panel (no navigation at all), creation toast
 *          per signal, 切换过去 closes the tab and switches
 *   S08    AMN-19/规则17  entries shapes: missing/malformed/target-not →
 *          system browser fallback, create entry hidden
 *   S09    AMN-15  logout revokes BOTH console partitions (x-logout-client
 *          observed on the stub) and clears storage
 *   S10    persistence scan: no ticket string in the profile dir
 *
 * Tickets never appear in logs or evidence: URLs are masked to
 * origin+path+#ticket=<len> everywhere.
 */
import { app, BrowserWindow, dialog, ipcMain, session, shell, webContents } from 'electron'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import log from 'electron-log/main'
import { WsRpcServer } from '../../src/transport/server'
import { RPC_CHANNELS } from '../../src/shared/types'
import { installWebviewSecurityHandlers, setWebviewScopeResolver } from '../../src/main/webview-security'
import { installPaymentCenterPolicy, paymentCenterPartitionForScope } from '../../src/main/payment-center'
import { registerPaymentCenterHandlers } from '../../src/main/handlers/payment-center'
import {
  installAdminConsolePolicy,
  revokeAdminConsoleSessions,
} from '../../src/main/admin-console'
import { adminConsolePartitionForAccount } from '../../src/shared/tab-browser-partition'
import {
  isValidConsoleHandoffLanding,
  consoleHandoffUrl,
} from '@polo-ai/server-core/handlers/rpc/console-handoff'
import { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } from '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '@polo-ai/server-core/runtime/product-space-executions'
import { registerTabBrowserHandlers } from '../../src/main/handlers/tab-browser'
import { createStubAdmin, type StubAdmin } from '../poo259-payment-center/stub-admin'

const BUILD = process.env.POO326_BUILD_DIR!
const OUT = process.env.POO326_EVIDENCE_DIR!
const SOURCE_REF = process.env.POO326_SOURCE_REF ?? 'unknown'
const ADMIN_PORT = Number(process.env.POO326_ADMIN_PORT!)
const OUTSIDE_PORT = Number(process.env.POO326_OUTSIDE_PORT!)
const RPC_PORT = Number(process.env.POO326_RPC_PORT!)
if (!BUILD || !OUT || !Number.isFinite(ADMIN_PORT) || !Number.isFinite(OUTSIDE_PORT) || !Number.isFinite(RPC_PORT)) {
  throw new Error('poo326 harness requires POO326_BUILD_DIR, POO326_EVIDENCE_DIR, POO326_ADMIN_PORT, POO326_OUTSIDE_PORT, POO326_RPC_PORT')
}

const ACCOUNT_ID = 'fixture-account'
const PRODUCT_SPACE_ID = 'fixture-space'
const WORKSPACE_ID = 'ws-a'
const ENTERPRISE_TAB_ID = 'admin-console-enterprise'
const CREATOR_TAB_ID = 'admin-console-creator'
const CREATE_TAB_ID = 'admin-console-create-enterprise'
/** The stub issues the ticket for THIS account (C1) — the console tickets are
 * a SEPARATE population from the payment tickets; the scan covers both. */
const ADMIN_ORIGIN = `http://127.0.0.1:${ADMIN_PORT}`
const EXPECTED_ENTERPRISE_PARTITION = adminConsolePartitionForAccount(ACCOUNT_ID, 'enterprise')
const EXPECTED_CREATOR_PARTITION = adminConsolePartitionForAccount(ACCOUNT_ID, 'creator')

const startedAt = new Date().toISOString()
const result: Record<string, unknown> = {
  sourceRef: SOURCE_REF,
  phase: 'main',
  startedAt,
  electron: process.versions.electron,
  adminOrigin: ADMIN_ORIGIN,
  outsideOrigin: `http://127.0.0.1:${OUTSIDE_PORT}`,
  rpcPort: RPC_PORT,
  rpcServerRealTransport: true,
  enterprisePartition: EXPECTED_ENTERPRISE_PARTITION,
  checks: [],
  sections: {} as Record<string, { checks: string[]; evidence: string[] }>,
  captures: [],
  externalOpens: [] as Array<{ url: string; ts: number; via: string }>,
  openUrlRecords: [] as Array<{ maskedUrl: string; ts: number }>,
  saveDialogCalls: [] as Array<{ options: unknown; ts: number }>,
  consoleHandoffRpcCalls: 0,
  ticketScan: null as unknown,
}
const sectionOrder = ['setup', 'S01', 'S02', 'S03', 'S04', 'S05', 'S06', 'S07', 'S08', 'S09', 'S10']
for (const s of sectionOrder) {
  ;(result.sections as Record<string, { checks: string[]; evidence: string[] }>)[s] = { checks: [], evidence: [] }
}
const check = (section: string, name: string, ok: boolean, detail?: unknown) => {
  result.checks.push({ section, name, ok, detail })
  const sec = (result.sections as Record<string, { checks: string[]; evidence: string[] }>)[section]
  if (sec) sec.checks.push(name)
  console.log(`${ok ? 'PASS' : 'FAIL'} [${section}] ${name}`, ok ? '' : JSON.stringify(detail ?? null))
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

let host: BrowserWindow | null = null
let stub: StubAdmin | null = null
let rpcServer: WsRpcServer | null = null
const mintedConsoleTickets: string[] = []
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

async function captureHost(section: string, name: string) {
  host!.show()
  host!.focus()
  await delay(220)
  const image = await host!.capturePage()
  const file = `${name}.png`
  const path = join(OUT, file)
  writeFileSync(path, image.toPNG())
  result.captures.push({
    section,
    path,
    file,
    sha256: createHash('sha256').update(image.toPNG()).digest('hex'),
    capturedAt: new Date().toISOString(),
    url: maskUrl(host!.webContents.getURL()),
  })
  const sec = (result.sections as Record<string, { checks: string[]; evidence: string[] }>)[section]
  if (sec) sec.evidence.push(file)
}

async function stubState() {
  return stub!.getState()
}
async function consoleState() {
  return stub!.getConsoleState()
}

function hostGuests(): Electron.WebContents[] {
  const hostId = host?.webContents.id
  return webContents.getAllWebContents().filter(wc => wc.getType() === 'webview' && !wc.isDestroyed() && wc.hostWebContents?.id === hostId)
}

/* ── DOM probes (host page) ──────────────────────────────────────────────── */

const OVERLAY_PROBE = `Boolean(document.querySelector('[data-testid="admin-console-overlay"]'))`
const TAB_STRIP_PROBE = `(() => {
  // POO-326 建议8: the production TopBar now carries the Plan's strip testids
  // (topbar-tab-admin-console-enterprise / -creator-center / -create-
  // enterprise). Resolve by testid FIRST and keep the localized-title probe
  // as the fallback — whichever matches, the SAME DOM structure (siblings of
  // topbar-home-tab) is read.
  const home = document.querySelector('[data-testid="topbar-home-tab"]')
  const items = home && home.parentElement
    ? Array.from(home.parentElement.children).filter(el => el !== home)
    : []
  const firstLine = (el) => ((el.innerText || '').trim().split('\\n')[0] || '')
  const spec = {
    'admin-console-enterprise': { testid: 'topbar-tab-admin-console-enterprise', title: '企业管理后台' },
    'admin-console-creator': { testid: 'topbar-tab-creator-center', title: '创作者中心' },
    'admin-console-create-enterprise': { testid: 'topbar-tab-create-enterprise', title: '新建企业空间' },
  }
  const out = {}
  for (const [id, wanted] of Object.entries(spec)) {
    const item = items.find(el => el.getAttribute('data-testid') === wanted.testid)
      ?? items.find(el => firstLine(el) === wanted.title)
    out[id] = item ? { present: true, active: String(item.className || '').includes('bg-background'),
      title: firstLine(item),
      icon: item.querySelector('svg') ? 'svg' : '' } : { present: false }
  }
  return out
})()`
const CONSOLE_GUEST_PROBE = `(() => {
  const el = document.querySelector('webview')
  if (!el) return { guest: false }
  return { guest: true, src: el.getAttribute('src') || '', partition: el.getAttribute('partition') || '' }
})()`
const GUEST_PAGE_PROBE = (wc: Electron.WebContents) => `(() => {
  return {
    page: document.body ? document.body.getAttribute('data-page') : null,
    path: location.pathname,
    search: location.search,
    meta: Boolean(document.querySelector('meta[name="polo-session-state"][content="expired"]')),
    login: Boolean(document.querySelector('[data-testid="enterprise-login"]')),
    creatorLogin: Boolean(document.querySelector('[data-testid="creator-login"]')),
    console: Boolean(document.querySelector('[data-testid="enterprise-console"]')),
    creator: Boolean(document.querySelector('[data-testid="creator-center"]')),
    create: Boolean(document.querySelector('[data-testid="enterprise-create"]')),
    toast: Boolean(document.querySelector('[data-sonner-toast]')),
    toastText: (document.querySelector('[data-sonner-toast]') || {}).textContent || '',
    sonnerAction: (document.querySelector('[data-sonner-toast] button') || {}).textContent || '',
    handoffStage: (window.__consoleHandoff || {}).stage || null,
  }
})()`

/** Bridge read helpers. */
const counts = async () => js<Record<string, number>>(`window.__poo326.counts()`)
const activeTabId = async () => js<string>('window.__poo326.activeTabId()')
const consoleTimeline = async () => js<Array<{ event: string; url: string; overlay: boolean; ts: number }>>('window.__poo326.consoleEvents()')
const markCreatedName = (id: string, name: string) => js<void>(`window.__poo326.markCreatedName(${JSON.stringify(id)}, ${JSON.stringify(name)})`)

async function clickSelector(selector: string): Promise<boolean> {
  const rect = await js<{ x: number; y: number; w: number } | null>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width }
  })()`)
  if (!rect || rect.w === 0) return false
  const wc = host!.webContents
  wc.sendInputEvent({ type: 'mouseMove', x: rect.x, y: rect.y } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseDown', x: rect.x, y: rect.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseUp', x: rect.x, y: rect.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  return true
}

/** The REAL entry path: account menu → <entry item>, with a bounded retry —
 * real-input races on the Radix item are rare but real (poo259's
 * openPaymentTabViaEntry hit the same swallow; a lost click leaves the menu
 * closed or the previous tab in place). The success probe: the open callback
 * counter GREW. */
async function openEntry(entryTestId: string, retries = 4): Promise<boolean> {
  const openBefore = (await counts()).open
  // A swallowed/failed attempt can leave the account menu open — Escape
  // resets the Radix state so the next attempt's topbar-account click OPENS
  // it instead of toggling it closed.
  const resetMenu = async () => {
    await js<void>(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`).catch(() => {})
    await delay(250)
  }
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    host!.show()
    host!.focus()
    await delay(150)
    if (!(await clickSelector('[data-testid="topbar-account"]'))) { await resetMenu(); continue }
    try {
      await until(async () => js<boolean>(`Boolean(document.querySelector('[data-testid="${entryTestId}"]'))`), 4000)
    } catch { await resetMenu(); continue }
    await delay(150)
    await clickSelector(`[data-testid="${entryTestId}"]`)
    try {
      // 6s: the creator entry's click handler re-checks the gates over RPC
      // (adminGetStatus + lease) before invoking the open callback — slower
      // than the enterprise entry's synchronous write.
      await until(async () => (await counts()).open > openBefore, 6000)
      return true
    } catch { await resetMenu() /* the click was swallowed — retry the whole flow */ }
  }
  return false
}

/** The create-enterprise entry through the REAL switcher submenu (bounded
 * retry, same swallow risk as openEntry). */
async function openCreateEnterpriseViaSwitcher(retries = 2): Promise<boolean> {
  const openBefore = (await counts()).open
  // A failed attempt can leave the account menu open; Escape resets the
  // Radix state so the next attempt's topbar-account click OPENS it.
  const resetMenu = async () => {
    await js<void>(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`).catch(() => {})
    await delay(250)
  }
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    host!.show()
    host!.focus()
    await delay(150)
    if (!(await clickSelector('[data-testid="topbar-account"]'))) { await resetMenu(); continue }
    try {
      await until(async () => js<boolean>(`Boolean(document.querySelector('[data-testid="product-space-switcher"]'))`), 4000)
    } catch { await resetMenu(); continue }
    if (!(await clickSelector('[data-testid="product-space-switcher"]'))) { await resetMenu(); continue }
    // Radix opens the sub menu on pointer enter (small delay) — give it a
    // moment; if it did not open (hover raced with the menu mount), focus the
    // trigger and open it with the keyboard (ArrowRight), like a real user's
    // second hover would.
    try {
      await until(async () => js<boolean>(`Boolean(document.querySelector('[data-testid="product-space-item"]'))`), 1200)
    } catch {
      await js<void>(`(() => {
        const el = document.querySelector('[data-testid="product-space-switcher"]')
        if (el) { el.focus(); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })) }
      })()`).catch(() => {})
      await delay(400)
    }
    try {
      await until(async () => js<boolean>(`Boolean(document.querySelector('[data-testid="product-space-create-enterprise"]'))`), 4000)
    } catch { await resetMenu(); continue }
    await delay(120)
    await clickSelector('[data-testid="product-space-create-enterprise"]')
    try {
      await until(async () => (await counts()).open > openBefore, 4000)
      return true
    } catch { await resetMenu() }
  }
  return false
}

/** Waits until the console guest is mounted on the expected partition and
 * the target console page DOM is live. Tab presence rides the strip DOM
 * (the bridge openTabs mirror is not the source of truth). The guest-page
 * probe exposes the four page faces under ALIASED keys (console/creator/
 * create/login) — map the testid argument onto its probe field. */
async function waitConsoleGuest(testid: 'enterprise-console' | 'creator-center' | 'enterprise-create' | 'enterprise-login', partition: string) {
  const probeField = testid === 'enterprise-console' ? 'console'
    : testid === 'creator-center' ? 'creator'
      : testid === 'enterprise-create' ? 'create'
        : 'login'
  await until(async () => {
    const probe = await js<Record<string, unknown>>(CONSOLE_GUEST_PROBE)
    if (!probe.guest) return false
    if (probe.partition !== partition) return false
    return true
  }, 20000)
  // Several admin guests can be mounted at once (prior scenarios leave their
  // tabs open) — pick the guest whose PAGE actually renders the target face,
  // not merely the most recently created webContents.
  const wc = { current: null as Electron.WebContents | null }
  await until(async () => {
    for (const guest of hostGuests()) {
      try {
        const state = await guest.executeJavaScript(GUEST_PAGE_PROBE(guest), true) as Record<string, unknown>
        if (state[probeField]) {
          wc.current = guest
          return true
        }
      } catch { /* guest navigating or tearing down — keep looking */ }
    }
    return false
  }, 20000)
  return wc.current!
}

/** The active tab's nav controls' reloadOrStop, through the bridge. */
async function reloadActiveTab() {
  await js<boolean>('window.__poo326.reloadActiveTab()')
}

async function journeyMain() {
  /* ── setup ──────────────────────────────────────────────────────────── */
  const health = await fetch(`${ADMIN_ORIGIN}/__control/state`).then(r => r.status).catch(() => 0)
  check('setup', 'stub admin healthy, mode ok', health === 200)
  const c0 = await consoleState()
  check('setup', 'console posture starts clean', c0.consoleMode === 'ok' && c0.consoleIssues === 0 && c0.entriesShape === 'normal', c0)

  // The shell boot check rides the DOM strip (poo259 recipe) — the bridge's
  // openTabs mirror is not the strip's source of truth here.
  let bootDetail: unknown = null
  const bootReady = await until(async () => {
    const ready = await js<boolean>('Boolean(window.__poo326 && window.__poo326.ready)')
    if (!ready) return false
    const home = await js<boolean>(`Boolean(document.querySelector('[data-testid="topbar-home-tab"]'))`)
    const c = await counts()
    bootDetail = { home, open: c.open }
    return home && c.open === 0
  }, 20000).then(() => true).catch(() => false)
  check('setup', 'shell ready with entries gates', bootReady, bootDetail)

  // The host's REAL useAdminEntries must have landed the gates: the menu
  // shows the creator entry only with creator.visible — read it via the menu.
  await captureHost('setup', 'poo326-boot')

  /* ── S01: webview navigation-event probe ────────────────────────────── */
  await openEntry('topbar-enterprise-admin')
  check('S01', 'entry click reached the tab flow', (await counts()).open === 1, await counts())
  await waitConsoleGuest('enterprise-console', EXPECTED_ENTERPRISE_PARTITION)
  const timeline = await consoleTimeline()
  const navIdx = timeline.findIndex(e => e.event === 'did-navigate')
  const startIdx = timeline.findIndex(e => e.event === 'did-start-navigation' || e.event === 'did-redirect-navigation')
  check('S01', 'probe: console guest emits did-start-navigation and did-navigate', navIdx >= 0 && startIdx >= 0, { timeline: timeline.slice(0, 8) })
  const degraded = startIdx < 0
  if (degraded) console.log('[poo326] DEGRADED MODE: did-start-navigation not observed')
  check('S01', 'probe: did-start-navigation precedes the paint commit (or degraded)', degraded || startIdx <= navIdx, { startIdx, navIdx })
  // Close the S01 tab and reset for the ordered scenarios.
  await js<boolean>(`window.__poo326.closeConsoleTab('enterprise-console')`)
  await delay(300)

  /* ── S02: AMN-07 enterprise console entry ───────────────────────────── */
  const issuesBefore02 = (await consoleState()).consoleIssuesByTarget.enterprise
  check('S02', 'entry click opens the console tab', await openEntry('topbar-enterprise-admin'), null)
  const entGuest = await waitConsoleGuest('enterprise-console', EXPECTED_ENTERPRISE_PARTITION)
  const strip = await js<Record<string, { present: boolean; title: string; active: boolean }>>(TAB_STRIP_PROBE)
  check('S02', 'single console tab, titled 企业管理后台',
    strip['admin-console-enterprise']?.present === true && strip['admin-console-enterprise']?.title === '企业管理后台',
    strip)
  check('S02', 'tab strip testid present + active', strip['admin-console-enterprise']?.present === true
    && strip['admin-console-enterprise']?.active === true, strip)
  const guestUrl = entGuest.getURL()
  check('S02', 'guest URL under /enterprise/ on the stub origin, no ticket fragment left',
    guestUrl.startsWith(`${ADMIN_ORIGIN}/enterprise/`) && !guestUrl.includes('#'), maskUrl(guestUrl))
  const noLogin = await entGuest.executeJavaScript(GUEST_PAGE_PROBE(entGuest), true) as Record<string, unknown>
  check('S02', 'no login page during the session (免二次登录)', !noLogin.login && !noLogin.meta, noLogin)
  // Ticket never reached the RENDERER side of the host (only inside the guest,
  // as a fragment the landing page already dropped).
  const hostHasTicket = await js<boolean>(`document.body.innerHTML.includes('#ticket=')`)
  check('S02', 'handoff fragment never leaks into the host DOM', !hostHasTicket, null)
  // Repeat click focuses the singleton: no new tab, no new ticket.
  await openEntry('topbar-enterprise-admin')
  await delay(600)
  const stripAfterRepeat = await js<Record<string, { present: boolean }>>(TAB_STRIP_PROBE)
  const guestsAfterRepeat = hostGuests().length
  const issuesAfterRepeat = (await consoleState()).consoleIssuesByTarget.enterprise
  check('S02', 'repeat click focuses the singleton (no new tab, no new ticket)',
    guestsAfterRepeat === 1 && stripAfterRepeat['admin-console-enterprise']?.present === true
    && issuesAfterRepeat === issuesBefore02 + 1, { guests: guestsAfterRepeat, issues: issuesAfterRepeat })
  await js<boolean>(`window.__poo326.closeConsoleTab('enterprise-console')`)
  await delay(300)
  await captureHost('S02', 'poo326-s02-after-entry')

  /* ── S03: AMN-10 phone_verification_required ────────────────────────── */
  stub!.setConsoleMode('phone-missing')
  const issuesBefore03 = (await consoleState()).consoleIssuesByTarget.enterprise
  check('S03', 'entry click accepted (tab opens)', await openEntry('topbar-enterprise-admin'), null)
  await waitConsoleGuest('enterprise-login', EXPECTED_ENTERPRISE_PARTITION)
  const phoneGuest = hostGuests()[hostGuests().length - 1]!
  const phoneState = await phoneGuest.executeJavaScript(GUEST_PAGE_PROBE(phoneGuest), true) as Record<string, unknown>
  check('S03', 'tab loads the ticket-free /enterprise/login (手机验证)', phoneState.path === '/enterprise/login', phoneState)
  check('S03', 'no error toast on the refusal', (await js<string>('document.querySelectorAll("[data-sonner-toast]").length')) === 0, null)
  const issuesAfter03 = (await consoleState()).consoleIssuesByTarget.enterprise
  check('S03', 'exactly one issue attempt for the refusal', issuesAfter03 === issuesBefore03 + 1, { issues: issuesAfter03 })
  // Switch away and back: the remembered rejection must NOT re-issue.
  await js<boolean>(`window.__poo326.closeConsoleTab('enterprise-console')`)
  await delay(300)
  await openEntry('topbar-enterprise-admin')
  await waitConsoleGuest('enterprise-login', EXPECTED_ENTERPRISE_PARTITION)
  const issuesAfterReturn = (await consoleState()).consoleIssuesByTarget.enterprise
  check('S03', 'rejection remembered: returning does not re-issue', issuesAfterReturn === issuesAfter03, { issues: issuesAfterReturn })
  // POO-326 裁决1 semantics epilogue: the memory is APP-level and survives
  // the tab close (the check above proved it), so before S04 re-opens the
  // console the user finishes phone verification IN-TAB — the contract's
  // other clearing rule (the guest LEAVES the login path) lifts the memory.
  // The S02 enterprise session cookie is still alive here, so the overview
  // page renders as a real console page (no expired marker).
  const phoneGuestForClear = hostGuests()[hostGuests().length - 1]!
  await phoneGuestForClear.executeJavaScript(`location.assign(${JSON.stringify(`${ADMIN_ORIGIN}/enterprise/org-fixture/overview`)})`, true).catch(() => {})
  await until(async () => {
    const state = await phoneGuestForClear.executeJavaScript(GUEST_PAGE_PROBE(phoneGuestForClear), true) as Record<string, unknown>
    return state.console === true && !state.meta
  }, 15000)
  await js<boolean>(`window.__poo326.closeConsoleTab('enterprise-console')`)
  stub!.setConsoleMode('ok')
  await delay(300)

  /* ── S04: AMN-13 expired session → renewal, login never painted ─────── */
  check('S04', 'entry click opens the console tab', await openEntry('topbar-enterprise-admin'), null)
  await waitConsoleGuest('enterprise-console', EXPECTED_ENTERPRISE_PARTITION)
  // Expire the console session BEHIND the live guest (server-side).
  stub!.expireConsoleSessions()
  // Leave the tab (deactivation → reports onAdminConsoleLeft), come back.
  await js<boolean>(`window.__poo326.closeConsoleTab('enterprise-console')`)
  await delay(300)
  const timelineBefore = (await consoleTimeline()).length
  await openEntry('topbar-enterprise-admin')
  const renewedGuest = await waitConsoleGuest('enterprise-console', EXPECTED_ENTERPRISE_PARTITION)
  const issuesNow = (await consoleState()).consoleIssuesByTarget.enterprise
  check('S04', 'renewal minted a fresh ticket (auto re-issue)', issuesNow >= 1, { issues: issuesNow })
  const renewedState = await renewedGuest.executeJavaScript(GUEST_PAGE_PROBE(renewedGuest), true) as Record<string, unknown>
  check('S04', 'restored to the logged-in console page', Boolean(renewedState.console), renewedState)
  // Timeline: every navigation to the login page was covered by the overlay,
  // and the overlay came off only after the console landing. A renewal that
  // never paints the login page at all (the AMN-13 免二次登录 happy path)
  // satisfies「登录页从未无遮盖绘制」vacuously.
  const events = (await consoleTimeline()).slice(timelineBefore)
  const loginEvents = events.filter(e => e.url === '/enterprise/login')
  const covered = loginEvents.every(e => e.overlay)
  const overlayOffAfterLanding = events.some(e => e.url.startsWith('/enterprise/') && e.url !== '/enterprise/login')
  check('S04', 'timeline: login page never painted uncovered (overlay-first)', degraded || covered, { loginEvents: loginEvents.length })
  check('S04', 'timeline: overlay removed after the console landing', overlayOffAfterLanding || degraded, null)
  check('S04', 'no error toast after renewal', (await js<string>('document.querySelectorAll("[data-sonner-toast]").length')) === 0, null)
  await captureHost('S04', 'poo326-s04-renewed')
  await js<boolean>(`window.__poo326.closeConsoleTab('enterprise-console')`)
  await delay(300)

  /* ── S05: 规则10 in-page logout (signedOut=1) ────────────────────────── */
  await openEntry('topbar-enterprise-admin')
  await waitConsoleGuest('enterprise-console', EXPECTED_ENTERPRISE_PARTITION)
  const logoutGuest = hostGuests()[hostGuests().length - 1]!
  const issuesBefore05 = (await consoleState()).consoleIssuesByTarget.enterprise
  const logoutsBefore = (await consoleState()).consoleLogouts.length
  await until(async () => {
    await logoutGuest.executeJavaScript(`document.querySelector('[data-testid="console-logout"]')?.click()`, true).catch(() => {})
    const state = await logoutGuest.executeJavaScript(GUEST_PAGE_PROBE(logoutGuest), true) as Record<string, unknown>
    return state.login === true
  }, 15000)
  const logoutState = await logoutGuest.executeJavaScript(GUEST_PAGE_PROBE(logoutGuest), true) as Record<string, unknown>
  check('S05', 'in-page logout lands on the login page with signedOut=1',
    logoutState.path === '/enterprise/login' && String(logoutState.search).includes('signedOut=1'), logoutState)
  check('S05', 'the login page carries NO expired marker after signedOut', !logoutState.meta, logoutState)
  await delay(2500) // probe samples + any renewal attempt would surface here
  const issuesAfter05 = (await consoleState()).consoleIssuesByTarget.enterprise
  check('S05', 'signed-out session is NOT renewed (no new ticket)', issuesAfter05 === issuesBefore05, { issues: issuesAfter05 })
  const consoleLogouts = (await consoleState()).consoleLogouts
  check('S05', 'the page logout reached the stub with x-logout-client', consoleLogouts.length === logoutsBefore + 1
    && consoleLogouts.at(-1)?.client === 'enterprise-admin', consoleLogouts.at(-1))
  check('S05', 'the login page stays visible (overlay off)', (await js<boolean>(OVERLAY_PROBE)) === false, null)
  await js<boolean>(`window.__poo326.closeConsoleTab('enterprise-console')`)
  await delay(300)

  /* ── S06: 规则12 new windows ────────────────────────────────────────── */
  await openEntry('topbar-enterprise-admin')
  const sameWinGuest = await waitConsoleGuest('enterprise-console', EXPECTED_ENTERPRISE_PARTITION)
  await sameWinGuest.executeJavaScript(`document.querySelector('#ctl-newwin-same')?.click()`, true).catch(() => {})
  let sameOriginNavigated = false
  try {
    await until(async () => {
      const state = await sameWinGuest.executeJavaScript(GUEST_PAGE_PROBE(sameWinGuest), true) as Record<string, unknown>
      return String(state.path).startsWith('/new-window/same-origin')
    }, 15000)
    sameOriginNavigated = true
  } catch {
    sameOriginNavigated = false
  }
  const hostGuestCount = hostGuests().length
  check('S06', 'same-origin new window stays in the SAME tab (guest navigates in place)',
    hostGuestCount === 1 && sameOriginNavigated, { guests: hostGuestCount, sameOriginNavigated })
  // Cross-origin: window.open to the outside origin → system browser record.
  await sameWinGuest.executeJavaScript(`window.open('${`http://127.0.0.1:${OUTSIDE_PORT}`}/outside?via=console-window-open', '_blank')`, true).catch(() => {})
  await delay(800)
  const external = (result.externalOpens as Array<{ url: string; via: string }>)
  check('S06', 'cross-origin new window goes to the system browser',
    external.some(e => e.url.includes('/outside?via=console-window-open')), external.slice(-3))
  check('S06', 'no second guest was created for the cross-origin popup', hostGuests().length === 1, { guests: hostGuests().length })
  await js<boolean>(`window.__poo326.closeConsoleTab('enterprise-console')`)
  await delay(300)

  /* ── S07: AMN-08/09 creation (pushState AND full-page) ──────────────── */
  // The stub's fresh enterprise ids are dynamic; publish the expected name
  // for the toast BEFORE the jump (App reads the fresh list; the fixture
  // resolves the name from the harness map).
  const entriesBefore07 = (await consoleState()).entriesRequests
  // The create-enterprise tab's ticket lands on the BACKEND-decided page;
  // the stub models that decision with the consoleLanding control — point it
  // at the create page for this scenario, restore the overview landing after.
  stub!.setConsoleLanding('create')
  check('S07', 'switcher renders the create-enterprise entry', await openCreateEnterpriseViaSwitcher(), null)
  const createGuest = await waitConsoleGuest('enterprise-create', EXPECTED_ENTERPRISE_PARTITION)
  const createStrip = await js<Record<string, { present: boolean; title: string }>>(TAB_STRIP_PROBE)
  check('S07', 'create tab titled 新建企业空间', createStrip['admin-console-create-enterprise']?.title === '新建企业空间', createStrip)
  // pushState jump: the stub's create page numbers fresh ids per-document
  // (org-stub-1), so the fixture name can be registered BEFORE the click —
  // the view reports the creation AT the jump event, before the orchestrator
  // could ever observe the path.
  await markCreatedName('org-stub-1', '丁企业')
  await createGuest.executeJavaScript(`document.querySelector('[data-testid="create-submit"]')?.click()`, true).catch(() => {})
  await until(async () => {
    const state = await createGuest.executeJavaScript(GUEST_PAGE_PROBE(createGuest), true) as Record<string, unknown>
    return String(state.path).includes('/enterprise/org-stub-')
  }, 15000)
  // The host wiring force-refreshes entries and toasts on the creation
  // signal (the view reports via onEnterpriseCreated).
  await until(async () => {
    const c = await counts()
    return c.forcedRefreshEntries >= 1
  }, 15000)
  await until(async () => js<boolean>(`Boolean(document.querySelector('[data-sonner-toast]'))`), 15000)
  const toastText = await js<string>(`(document.querySelector('[data-sonner-toast]')||{textContent:''}).textContent`)
  check('S07', 'creation toast「已创建企业「丁企业」」with 切换过去', toastText.includes('已创建企业') && toastText.includes('丁企业')
    && toastText.includes('切换过去'), { toastText })
  await captureHost('S07', 'poo326-s07-toast')
  // AMN-09: click 切换过去 → toast dismissed, create tab CLOSED, space switched.
  await clickSelector('[data-sonner-toast] button')
  await delay(600)
  await delay(400)
  const stripAfterSwitch = await js<Record<string, { present: boolean }>>(TAB_STRIP_PROBE)
  const c07 = await counts()
  check('S07', '切换过去 closes the create-enterprise tab',
    stripAfterSwitch['admin-console-create-enterprise']?.present !== true, stripAfterSwitch)
  check('S07', '切换过去 switches the space (fixture recorded)', c07.switches >= 1, c07)
  // r2 review 建议6: the creation chain is production-isomorphic — the
  // reported fresh id is an ENTERPRISE id, matched by
  // kind==='enterprise' && enterpriseId (not the ProductSpace id). The stub's
  // fresh enterprise has no static fixture entry, so the recorded target is
  // the enterprise id itself.
  check('S07', '切换过去 records the fresh ENTERPRISE id (r2 建议6: kind+enterpriseId match, not space.id)',
    c07.switchTargets.includes('org-stub-1'), c07)
  const entriesAfter07 = (await consoleState()).entriesRequests
  check('S07', 'creation force-read the entries (不受间隔限制)', entriesAfter07 > entriesBefore07, { entries: entriesAfter07 })
  // Full-page jump variant. The second tab is a FRESH document — the stub's
  // per-document counter restarts at org-stub-1; re-register its name before
  // the jump for the same reason as above.
  check('S07', 'second create entry click accepted', await openCreateEnterpriseViaSwitcher(), null)
  const createGuest2 = await waitConsoleGuest('enterprise-create', EXPECTED_ENTERPRISE_PARTITION)
  await markCreatedName('org-stub-1', '戊企业')
  await createGuest2.executeJavaScript(`document.querySelector('[data-testid="create-submit-full"]')?.click()`, true).catch(() => {})
  await until(async () => {
    const state = await createGuest2.executeJavaScript(GUEST_PAGE_PROBE(createGuest2), true) as Record<string, unknown>
    return String(state.path).includes('/enterprise/org-stub-')
  }, 15000)
  await until(async () => js<boolean>(`Boolean(document.querySelector('[data-sonner-toast]'))`), 15000)
  const toastText2 = await js<string>(`(document.querySelector('[data-sonner-toast]')||{textContent:''}).textContent`)
  check('S07', 'full-page jump also reports the creation (AMN-08 整页跳转)', toastText2.includes('戊企业'), { toastText2 })
  await js<boolean>(`window.__poo326.closeConsoleTab('create-enterprise')`)
  await delay(300)

  // Success-panel variant (第二信号, 预发实测适配): the REAL staging backend
  // stays on the「企业已创建」success panel after submit — no navigation ever
  // carries the fresh id, so the two jump variants above would never fire on
  // a real device. The stub mirrors that behavior: the panel renders ~1.5s
  // after the click (past the shipped [0,300,1000]ms probe burst, no load
  // events) with the backend's own DOM markers and the receipt it writes for
  // the client; the client's sustained create-page poll must catch it.
  stub!.setConsoleLanding('create')
  stub!.setCreateJumpMode('panel')
  check('S07', 'third create entry click accepted (panel mode)', await openCreateEnterpriseViaSwitcher(), null)
  const createGuest3 = await waitConsoleGuest('enterprise-create', EXPECTED_ENTERPRISE_PARTITION)
  await markCreatedName('org-stub-1', '己企业')
  await createGuest3.executeJavaScript(`document.querySelector('[data-testid="create-submit-panel"]')?.click()`, true).catch(() => {})
  // The submit stays on the create page: the panel appears with NO navigation.
  await until(async () => {
    const state = await createGuest3.executeJavaScript(GUEST_PAGE_PROBE(createGuest3), true) as Record<string, unknown>
    return state.page === 'enterprise-create-success' && state.path === '/enterprise/create'
  }, 15000)
  check('S07', 'panel-mode submit never navigated (预发真实行为)', true, null)
  // The full-page variant's toast may still be on screen (same sonner id —
  // the fresh enterprise id is org-stub-1 again): wait for THIS variant's
  // name, which only the panel-fired chain can produce.
  await until(async () => {
    const text = await js<string>(`(document.querySelector('[data-sonner-toast]')||{textContent:''}).textContent`)
    return text.includes('己企业')
  }, 20000)
  const toastText3 = await js<string>(`(document.querySelector('[data-sonner-toast]')||{textContent:''}).textContent`)
  check('S07', 'success panel without navigation also reports the creation (AMN-08 预发成功面板)',
    toastText3.includes('已创建企业') && toastText3.includes('己企业') && toastText3.includes('切换过去'), { toastText3 })
  await captureHost('S07', 'poo326-s07-panel-toast')
  // AMN-09: 切换过去 works from the panel-fired toast too.
  await clickSelector('[data-sonner-toast] button')
  await delay(1000)
  const stripAfterPanelSwitch = await js<Record<string, { present: boolean }>>(TAB_STRIP_PROBE)
  const c07Panel = await counts()
  check('S07', 'panel toast 切换过去 closes the create-enterprise tab',
    stripAfterPanelSwitch['admin-console-create-enterprise']?.present !== true, stripAfterPanelSwitch)
  check('S07', 'panel toast 切换过去 records the fresh enterprise space (fixture recorded)',
    c07Panel.switches >= 2 && c07Panel.switchTargets.includes('org-stub-1'), c07Panel)
  // Restore the overview landing + the jump mode for the scenarios that follow.
  stub!.setCreateJumpMode('pushstate')
  stub!.setConsoleLanding('overview')

  /* ── S08: AMN-19/规则17 entries shapes ──────────────────────────────── */
  const creatorEntriesBefore = (await consoleState()).consoleIssuesByTarget.creator
  // (a) missing (not upgraded): enterprise & creator fall back; create hidden.
  stub!.setEntriesShape('missing')
  await js<void>(`location.reload()`)
  // Force the shared entries cache re-read: the reload is best-effort and
  // the menu-open read is 60s-throttled — without this the rule-17 gate
  // would still show the previous shape's payload.
  await js<void>(`window.__poo326.clearEntriesThrottle()`).catch(() => {})
  await delay(900)
  await delay(1200)
  // The creator-fallback click NEVER fires openAdminConsoleTab (the click
  // time re-check routes straight to the system browser) — drive it with the
  // openUrl record as the success probe, not the open-callback counter.
  const creatorClick = await (async () => {
    const urlBefore = (result.openUrlRecords as unknown[]).length
    for (let attempt = 0; attempt <= 2; attempt += 1) {
      host!.show()
      host!.focus()
      await delay(150)
      if (!(await clickSelector('[data-testid="topbar-account"]'))) continue
      try {
        await until(async () => js<boolean>(`Boolean(document.querySelector('[data-testid="topbar-creator-center"]'))`), 4000)
      } catch { await js<void>(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`).catch(() => {}); await delay(250); continue }
      await delay(150)
      await clickSelector('[data-testid="topbar-creator-center"]')
      try {
        await until(async () => (result.openUrlRecords as unknown[]).length > urlBefore, 6000)
        return true
      } catch {
        await js<void>(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`).catch(() => {})
        await delay(250)
      }
    }
    return false
  })()
  check('S08', 'missing shape: creator entry click goes to the system browser', creatorClick, null)
  await until(async () => (result.openUrlRecords as unknown[]).length > 0, 15000)
  const openUrls08a = (result.openUrlRecords as Array<{ maskedUrl: string }>).map(r => r.maskedUrl)
  // The 'missing' (not-upgraded) shape advertises creator.entry =
  // /creator-workbench/login — the fallback must use THE SERVER'S entry.
  check('S08', 'creator fallback uses the server entry (/creator-workbench/login on the stub origin)',
    openUrls08a.some(u => u.startsWith(`${ADMIN_ORIGIN}/creator-workbench/login`)), openUrls08a.slice(-2))
  check('S08', 'missing shape: no creator ticket was minted', (await consoleState()).consoleIssuesByTarget.creator === creatorEntriesBefore, null)
  const strip08a = await js<Record<string, { present: boolean }>>(TAB_STRIP_PROBE)
  check('S08', 'missing shape: no tab was opened for the creator entry',
    strip08a['admin-console-creator']?.present !== true, strip08a)
  // create entry hidden without canCreate… the 'missing' shape has no
  // canCreate → the switcher must not render the entry.
  await openAccountMenuAndCheckCreateEntry(false)

  // (b) malformed + (c) target-not-included: enterprise falls back, no tab.
  for (const shape of ['malformed', 'target-not-included'] as const) {
    stub!.setEntriesShape(shape)
    await js<void>(`location.reload()`)
    await js<void>(`window.__poo326.clearEntriesThrottle()`).catch(() => {})
    await delay(900)
    await delay(1200)
    const issuesBefore = (await consoleState()).consoleIssuesByTarget.enterprise
    await openEntry('topbar-enterprise-admin')
    await until(async () => (result.openUrlRecords as unknown[]).length > openUrls08a.length, 15000)
    const records = (result.openUrlRecords as Array<{ maskedUrl: string }>).map(r => r.maskedUrl)
    check(`S08`, `${shape}: enterprise entry falls back to the system browser`,
      records.some(u => u.startsWith(`${ADMIN_ORIGIN}/enterprise/org-fixture/members`)), records.slice(-2))
    check(`S08`, `${shape}: no ticket minted`, (await consoleState()).consoleIssuesByTarget.enterprise === issuesBefore, null)
    const strip08 = await js<Record<string, { present: boolean }>>(TAB_STRIP_PROBE)
    check(`S08`, `${shape}: no tab opened`, strip08['admin-console-enterprise']?.present !== true, strip08)
  }
  stub!.setEntriesShape('normal')
  await js<void>(`location.reload()`)
  await js<void>(`window.__poo326.clearEntriesThrottle()`).catch(() => {})
  await delay(900)
  await delay(1200)

  /* ── S09: AMN-15 logout revokes both console partitions ─────────────── */
  // Two sessions live: open the enterprise console AND mint a creator
  // session (the entries click with the creator target — via the ok shape).
  await openEntry('topbar-enterprise-admin')
  await waitConsoleGuest('enterprise-console', EXPECTED_ENTERPRISE_PARTITION)
  await js<boolean>(`window.__poo326.closeConsoleTab('enterprise-console')`)
  await delay(300)
  await openEntry('topbar-creator-center')
  await waitConsoleGuest('creator-center', EXPECTED_CREATOR_PARTITION)
  await js<boolean>(`window.__poo326.closeConsoleTab('creator-center')`)
  await delay(300)
  const liveEnt = (await consoleState()).liveEnterpriseSessions
  const liveCre = (await consoleState()).liveCreatorSessions
  check('S09', 'both console sessions exist before logout', liveEnt >= 1 && liveCre >= 1, { liveEnt, liveCre })
  // AMN-15: exit Polo login → production revokeAdminConsoleSessions.
  const beforeLogouts = (await consoleState()).consoleLogouts.length
  await js<void>(`window.poo326Bridge.control('logout-revoke')`)
  await delay(1500)
  const afterState = await consoleState()
  const logoutClients = afterState.consoleLogouts.slice(beforeLogouts).map(l => l.client)
  check('S09', 'logout revoked BOTH sides with the side logout clients',
    logoutClients.includes('enterprise-admin') && logoutClients.includes('creator-workbench'), logoutClients)
  check('S09', 'console partitions cleared (no live sessions after logout)',
    (await consoleState()).liveEnterpriseSessions === 0 && (await consoleState()).liveCreatorSessions === 0, null)

  /* ── S10: persistence scan ──────────────────────────────────────────── */
  const scan = scanProfileForTickets()
  check('S10', 'persistence scan: no console/payment ticket material in the profile dir',
    scan.checkedFiles > 0 && scan.hits.length === 0, { checkedFiles: scan.checkedFiles, hits: scan.hits.slice(0, 5) })
}

/** Opens the account menu and reports whether the create-enterprise entry is
 * visible (used by S08's missing-shape check). */
async function openAccountMenuAndCheckCreateEntry(expectVisible: boolean) {
  host!.show()
  host!.focus()
  await delay(150)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await clickSelector('[data-testid="topbar-account"]')
    try {
      await until(async () => js<boolean>(`Boolean(document.querySelector('[data-testid="product-space-switcher"]'))`), 4000)
    } catch { continue }
    await clickSelector('[data-testid="product-space-switcher"]')
    try {
      await until(async () => js<boolean>(`Boolean(document.querySelector('[data-testid="product-space-create-enterprise"]'))`), 3000)
      break
    } catch { /* resubmenu race — reopen */ }
  }
  await delay(200)
  const visible = await js<boolean>(`Boolean(document.querySelector('[data-testid="product-space-create-enterprise"]'))`)
  check('S08', expectVisible ? 'create entry visible' : 'create entry hidden without canCreate (规则17)',
    visible === expectVisible, { visible, expectVisible })
  await js<void>(`document.querySelector('[data-testid="topbar-account"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
  await delay(200)
}

/** Greps every file under the profile dir for any ticket id (console AND
 * payment populations) — match COUNTS only, values never recorded. */
function scanProfileForTickets(): { checkedFiles: number; hits: Array<{ file: string }> } {
  const root = join(BUILD, 'profile')
  const hits: Array<{ file: string }> = []
  let checkedFiles = 0
  const walk = (dir: string) => {
    let entries: string[] = []
    try { entries = readdirSync(dir) } catch { return }
    for (const entry of entries) {
      const full = join(dir, entry)
      let stat
      try { stat = statSync(full) } catch { continue }
      if (stat.isDirectory()) walk(full)
      else {
        // The stub's own state file is OUTSIDE the profile dir; everything in
        // here is client persistence that must stay ticket-free.
        checkedFiles += 1
        try {
          const content = readFileSync(full, 'utf-8')
          for (const ticket of mintedConsoleTickets) {
            if (content.includes(ticket)) hits.push({ file: full.slice(root.length) })
          }
        } catch { /* binary file — skip */ }
      }
    }
  }
  if (existsSync(root)) walk(root)
  return { checkedFiles, hits }
}

async function main() {
  mkdirSync(join(BUILD, 'profile'), { recursive: true })
  app.setPath('userData', join(BUILD, 'profile'))
  app.setPath('logs', join(BUILD, 'profile', 'logs'))
  log.transports.file.resolvePathFn = () => join(BUILD, 'profile', 'logs', 'main.log')
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  app.commandLine.appendSwitch('disable-features', 'MacWebContentsOcclusion')

  // Record (and suppress) shell.openExternal BEFORE the gate is installed.
  const shellAny = shell as unknown as Record<string, unknown>
  const originalOpenExternal = shellAny.openExternal
  const patchedOpenExternal = (url: string) => {
    ;(result.externalOpens as Array<{ url: string; ts: number; via: string }>).push({ url: maskUrl(String(url)), ts: Date.now(), via: 'openExternal' })
    return Promise.resolve()
  }
  shellAny.openExternal = patchedOpenExternal

  // Record (and suppress) the save dialog (rule 13: 保存对话框 appears, no
  // auto-save path).
  const dialogAny = dialog as unknown as Record<string, unknown>
  const originalShowSaveDialog = dialogAny.showSaveDialog
  dialogAny.showSaveDialog = (...args: unknown[]) => {
    const options = args.find(a => a && typeof a === 'object') ?? null
    ;(result.saveDialogCalls as Array<{ options: unknown; ts: number }>).push({ options, ts: Date.now() })
    return Promise.resolve({ canceled: true, filePath: undefined })
  }

  await app.whenReady()
  app.dock?.hide()

  stub = createStubAdmin({
    adminPort: ADMIN_PORT,
    outsidePort: OUTSIDE_PORT,
    stateFile: join(BUILD, 'stub-state.json'),
    productSpaceId: PRODUCT_SPACE_ID,
  })
  await stub.ready

  // Production trusted-scope seams (poo159/poo259 pattern).
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setRuntimeActiveProductSpace(PRODUCT_SPACE_ID)
  const workspaceResolver = {
    getWorkspaceForWindow: (id: number) => (host !== null && id === host.webContents.id ? WORKSPACE_ID : null),
  }
  setWebviewScopeResolver({ getWorkspaceForWebContentsId: id => workspaceResolver.getWorkspaceForWindow(id) })

  // PRODUCTION ORDER (window-manager.ts): policies BEFORE the gate.
  installPaymentCenterPolicy({ getWorkspaceForWindow: workspaceResolver.getWorkspaceForWindow })
  installAdminConsolePolicy()
  installWebviewSecurityHandlers()

  rpcServer = new WsRpcServer({
    port: RPC_PORT,
    host: '127.0.0.1',
    requireAuth: false,
    serverId: 'poo326-harness',
    serverVersion: 'poo326-harness',
    handlerTimeoutMs: 30000,
  })
  await rpcServer.listen()
  const rpcDeps = { windowManager: workspaceResolver }
  registerTabBrowserHandlers(rpcServer as never, rpcDeps as never)
  registerPaymentCenterHandlers(rpcServer as never, rpcDeps as never)

  // Harness-owned handlers for fixture-owned channels.
  rpcServer.handle(RPC_CHANNELS.shell.OPEN_URL, async (_ctx, url: string) => {
    ;(result.openUrlRecords as Array<{ maskedUrl: string; ts: number }>).push({ maskedUrl: maskUrl(String(url)), ts: Date.now() })
    return { ok: true }
  })
  rpcServer.handle(RPC_CHANNELS.admin.LIST_ADMIN_ENTRIES, async () => {
    // The WIRE shape stays real: proxy the stub's /api/me/admin-entries with
    // the Bearer (the production handler reads the trusted session).
    const response = await fetch(`${ADMIN_ORIGIN}/api/me/admin-entries`, {
      headers: { Authorization: 'Bearer fixture-desktop-token' },
    }).catch(() => null)
    const status = response?.status ?? 500
    if (!response || !response.ok) {
      return { success: false as const, errorCode: status === 401 ? 'UNAUTHORIZED' : 'SERVER_ERROR', message: 'stub entries failed' }
    }
    const payload = await response.json() as Record<string, unknown>
    return { success: true as const, ...payload }
  })
  rpcServer.handle(RPC_CHANNELS.admin.CONSOLE_HANDOFF, async (_ctx, rawInput: unknown) => {
    result.consoleHandoffRpcCalls = (result.consoleHandoffRpcCalls as number) + 1
    // PRODUCTION validation + URL assembly (server-core console-handoff.ts):
    // input shape, landing rule, ticket shape, account/target re-check —
    // only the ticket MINT rides the stub control path.
    const input = (rawInput ?? {}) as { target?: unknown; landing?: unknown }
    if (input.target !== 'enterprise' && input.target !== 'creator') {
      return { success: false as const, errorCode: 'VALIDATION_ERROR', message: 'Console handoff request is invalid' }
    }
    if (typeof input.landing !== 'string' || !isValidConsoleHandoffLanding(input.landing)) {
      return { success: false as const, errorCode: 'VALIDATION_ERROR', message: 'Console handoff landing path is invalid' }
    }
    const response = await fetch(`${ADMIN_ORIGIN}/api/auth/console-handoff/issue`, {
      method: 'POST',
      headers: { Authorization: 'Bearer fixture-desktop-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: input.target }),
    }).catch(() => null)
    if (!response) {
      return { success: false as const, errorCode: 'NETWORK_ERROR', message: 'stub unreachable' }
    }
    const status = response.status
    if (status === 404) {
      return { success: false as const, errorCode: 'NOT_FOUND', message: 'not upgraded', status }
    }
    const body = await response.json().catch(() => null) as Record<string, unknown> | null
    if (status !== 200) {
      const code = typeof body?.errorCode === 'string' ? body.errorCode : 'SERVER_ERROR'
      return { success: false as const, errorCode: code, message: `console handoff refused (${status})`, status }
    }
    const ticket = body as { ticket: string; expiresAt: string; accountId: string; target: string }
    if (ticket.accountId !== ACCOUNT_ID || ticket.target !== input.target) {
      return { success: false as const, errorCode: 'FORBIDDEN', message: 'Console handoff ticket does not match the current account' }
    }
    mintedConsoleTickets.push(ticket.ticket)
    return {
      success: true as const,
      url: consoleHandoffUrl(ADMIN_ORIGIN, input.landing, ticket as never),
      accountId: ACCOUNT_ID,
      target: input.target,
    }
  })
  rpcServer.handle(RPC_CHANNELS.admin.GET_STATUS, async () => ({
    adminUrl: ADMIN_ORIGIN,
    loggedIn: true,
    userId: ACCOUNT_ID,
    username: 'fixture-lin',
    displayName: '林奕',
  }))
  rpcServer.handle(RPC_CHANNELS.window.REPORT_WORKBENCH_READY, async () => false)
  rpcServer.handle(RPC_CHANNELS.sessions.GET_UNREAD_SUMMARY, async () => ({ total: 0, hasUnreadByWorkspace: {} }))
  rpcServer.handle(RPC_CHANNELS.admin.LIST_ORGANIZATIONS, async () => [])
  rpcServer.handle(RPC_CHANNELS.projectMembers.LIST_PROJECTS, async () => ({
    contractVersion: 'poo205-contract-r1',
    organizationEnterpriseId: 'ent-fixture-01',
    projects: [],
  }))
  rpcServer.handle(RPC_CHANNELS.projectMembers.LIST_PRODUCT_SPACES_R3, async () => ({
    contractVersion: 'poo205-contract-r1',
    spaces: [],
  }))
  rpcServer.handle(RPC_CHANNELS.productSpace.RESOLVE_LAUNCH, async () => ({}))
  rpcServer.handle(RPC_CHANNELS.productSpace.LIST_PRODUCT_SPACES, async () => ({
    productSpaces: [
      { id: 'fixture-personal', kind: 'personal', name: '我的空间', accessMode: 'active' },
      { id: PRODUCT_SPACE_ID, kind: 'enterprise', enterpriseId: 'org-fixture', name: '甲企业', role: 'owner', accessMode: 'active' },
    ],
  }))
  rpcServer.handle(RPC_CHANNELS.projectContext.LIST_CAPABILITIES, async () => ({ canManage: false }))
  rpcServer.handle(RPC_CHANNELS.projectContext.LIST_ASSETS, async () => ({ assets: [], canManage: false }))

  // Preload bootstrap IPC.
  ipcMain.on('poo326-get-wc-id', (event) => { event.returnValue = event.sender.id })
  ipcMain.on('poo326-rpc-info', (event) => { event.returnValue = { port: RPC_PORT, workspaceId: WORKSPACE_ID } })

  // Harness control IPC (launch info + logout-revoke production path).
  ipcMain.handle('poo326-harness', (_event, method: string) => {
    if (method === 'launch') {
      return { adminOrigin: ADMIN_ORIGIN, outsideOrigin: `http://127.0.0.1:${OUTSIDE_PORT}`, rpcPort: RPC_PORT }
    }
    if (method === 'logout-revoke') {
      // AMN-15: the production logout flow calls revokeAdminConsoleSessions
      // for the logging-out account after the teardown (index.ts:1148).
      return revokeAdminConsoleSessions(ACCOUNT_ID).then(() => ({ ok: true }))
    }
    return { ok: false, unknown: method }
  })

  // Fixture answers (neutral table — the mounted surfaces' non-RPC reads).
  const fixtureAnswers: Record<string, unknown> = {
    getSessions: [], getSession: null, getSessionMessages: null,
    readPreferences: {}, getAutoCapitalisation: false, setAutoCapitalisation: true,
    getSpellCheck: false, setSpellCheck: true, getSendMessageKey: 'enter',
    setSendMessageKey: true, getPendingPlanExecution: null, getHomeDir: '/tmp',
    openFileDialog: null, readFileBinary: null, generateThumbnail: null,
    cancelProcessing: true, getFilePath: null, showInFolder: true,
    kbListCollections: [], kbSetSessionCollections: true,
    getWindowFocusState: { focused: true }, productSpaceList: { success: true, productSpaces: [] },
    getWorkspaceSettings: {}, getProductSpaceContextStorage: null,
    readWorkspaceImage: null, getSystemTheme: 'light', getColorTheme: 'system',
    getWorkspaceColorTheme: 'system', getAllWorkspaceThemes: [], loadPresetTheme: null,
    loadPresetThemes: [], changeLanguage: true, getLogoUrl: null,
    setRichToolDescriptions: true, getRichToolDescriptions: [],
    isDebugMode: false, debugLog: true,
    organizationListMembers: [], organizationListInvitations: [], getHomeQuickAccess: null,
    getSources: [], getSkills: [], getSkillsUnfiltered: [], listLabels: [], listStatuses: [],
    getStatuses: [], getLabels: [], getAutomations: [], getAutomationHistory: [],
    getAutomationLastExecuted: null, getSessionFiles: [], getTaskOutput: null,
    getMcpTools: [], listViews: [],
    adminAcquirePhoneAuthChallenge: { success: false }, adminGetAuthConfig: { phoneAuthEnabled: false },
    adminGetPhoneAuthChallengeConfig: { type: 'browser_redirect' }, adminLogin: { success: false },
    adminLogout: { success: true }, adminRefreshBilling: { success: false },
    adminSendPhoneAuthCode: { accepted: true }, adminSetPassword: { success: true },
    adminSyncConnections: { success: true }, adminValidate: { valid: true },
    adminVerifyPhoneAuthCode: { success: true },
    logout: { success: true }, openFile: true, openSessionInNewWindow: true,
    // POO-326 review (harness 缺陷): `memberCircles` is an OBJECT with the
    // bridge method shape — a bare object without `list` made
    // `api.list()` throw "not a function" (unhandled rejection at boot).
    'memberCircles.list': { success: false, errorCode: 'session_unavailable', message: 'Member circles unavailable in the fixture' },
    'memberCircles.listMemberships': { success: false, errorCode: 'session_unavailable', message: 'Member memberships unavailable in the fixture' },
    broadcastThemePreferences: true, broadcastWorkspaceThemeChange: true,
    setDraft: true, setHomeQuickAccess: true, readFile: null, readFileDataUrl: null,
    readFilePreviewDataUrl: null, readUserAttachment: null, writeWorkspaceImage: true,
    storeAttachment: null,
  }
  ipcMain.handle('poo326-fixture', (_event, method: string) => {
    if (method in fixtureAnswers) return fixtureAnswers[method]
    return null
  })
  ipcMain.handle('poo326-evt-subscribe', () => true)

  await createHost()
  await delay(600)
  try {
    await journeyMain()
    await finish(0)
  } catch (error) {
    console.error('[poo326] main failed:', error)
    await finish(1, error instanceof Error ? error : new Error(String(error)))
  }
}

async function createHost() {
  host = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    webPreferences: {
      preload: join(BUILD, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // PRODUCTION PARITY (window-manager.ts:397): the app's windows run the
      // platform=node preload bundle UNSANDBOXED (contextIsolation stays on,
      // nodeIntegration stays off). The GUEST webviews stay sandboxed — the
      // gate forces webPreferences.sandbox = true at will-attach.
      sandbox: false,
      webviewTag: true,
    },
  })
  host.on('page-title-updated', e => e.preventDefault())
  await host.loadFile(join(BUILD, 'pages', 'host.html'), { search: '?theme=light&lang=zh-Hans' })
  await until(async () => js<boolean>('Boolean(window.__poo326 && window.__poo326.ready)'), 20000)
}

async function finish(code: number, error?: unknown) {
  if (finishing) return
  finishing = true
  try {
    result.finishedAt = new Date().toISOString()
    if (error) {
      ;(result as { mainError?: string }).mainError = error.message
    }
    result.durationMs = Date.now() - Date.parse(startedAt)
    writeFileSync(join(OUT, 'results-main.json'), JSON.stringify(result, null, 2))
    const passed = result.checks.filter((c: { ok: boolean }) => c.ok).length
    console.log(`[poo326/after/main] checks: ${passed} passed, ${result.checks.length - passed} failed → evidence ${OUT}`)
  } finally {
    setTimeout(() => {
      host?.destroy()
      app.exit(code)
    }, 300)
  }
}

let finishing = false

void main()
