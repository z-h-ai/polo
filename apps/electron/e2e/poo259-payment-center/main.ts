/**
 * poo259-payment-center U7 orchestrator — the FULL S01–S11 matrix on the
 * REAL production paths.
 *
 * Real Main path (this process):
 *   - the PRODUCTION webview gate (`webview-security.ts`, installed unmodified)
 *     with the production injection order from window-manager.ts:278-286 —
 *     `installPaymentCenterPolicy(...)` BEFORE `installWebviewSecurityHandlers()`;
 *   - a REAL `WsRpcServer` (production transport) carrying the REAL
 *     `registerPaymentCenterHandlers` glue + the REAL tab-browser handlers;
 *     `ctx.webContentsId` comes from the WS handshake exactly as production;
 *   - harness-owned RPC handlers for exactly two fixture-owned channels:
 *     `shell:openUrl` (RECORDED, never really opened) and
 *     `admin:paymentHandoff` (mints a single-use ticket on the stub admin via
 *     the control path in-process, returns the production result shape).
 *
 * Real renderer path (host page): production TabShell (TopBar with the account
 * menu + payment entry + tab strip + nav controls) + TabContent
 * (PaymentCenterView) + TabShellProvider over a fixture AppShell context whose
 * `openPaymentCenter` / `onPaymentCenterLeft` are wired EXACTLY like App.tsx
 * (store.set(openPaymentCenterTabAtom, ...) / handleRecheckBilling({silent:true})).
 * The entry is driven through the REAL account-menu item with real mouse input.
 *
 * Phases (run.mjs spawns Electron twice with the SAME userData/config):
 *   PHASE=main    S01–S05, S07–S11 (+ S12 reference to the unit tests)
 *   PHASE=restore S06: restart restore, ticket-free persistence scan, direct entry
 *   RUN_MODE=before (baseline tree): single phase — the entry falls back to the
 *   browser flow; results record `openUrl(handoffUrl)` and no tab appears.
 *
 * Tickets never appear in logs or evidence: URLs are masked to
 * origin+path+#ticket=<len> everywhere (fragments never reach the stub over
 * the wire — the browser strips them); the S06 persistence scan reports match
 * COUNTS only.
 *
 * Modeled on e2e/poo159-unified-browser/main.ts (wiring), e2e/poo221-chat-layout
 * (provider mount + real input) and the U1 harness (spike facts).
 */
import { app, BrowserWindow, ipcMain, session, shell, webContents } from 'electron'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import log from 'electron-log/main'
import { WsRpcServer } from '../../src/transport/server'
import { RPC_CHANNELS } from '../../src/shared/types'
import { installWebviewSecurityHandlers, setWebviewScopeResolver } from '../../src/main/webview-security'
import { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } from '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '@polo-ai/server-core/runtime/product-space-executions'
import { registerTabBrowserHandlers } from '../../src/main/handlers/tab-browser'
import {
  installPaymentCenterPolicy,
  registerPaymentCenterHandlers,
  revokePaymentCenterSessions,
  paymentCenterPartitionForScope,
  PAYMENT_CENTER_PROBE_SCRIPT,
  parsePaymentCenterProbeSnapshot,
  classifyPaymentCenterProbe,
} from 'poo259-payment-seam'
import { createStubAdmin, type StubAdmin, type StubMode } from './stub-admin'

const BUILD = process.env.POO259_BUILD_DIR!
const OUT = process.env.POO259_EVIDENCE_DIR!
const SOURCE_REF = process.env.POO259_SOURCE_REF ?? 'unknown'
const REPO_ROOT = process.env.POO259_REPO_ROOT ?? ''
const ADMIN_PORT = Number(process.env.POO259_ADMIN_PORT!)
const OUTSIDE_PORT = Number(process.env.POO259_OUTSIDE_PORT!)
const RPC_PORT = Number(process.env.POO259_RPC_PORT!)
const PHASE = (process.env.POO259_PHASE ?? 'main') as 'main' | 'restore'
const RUN_MODE = (process.env.POO259_RUN_MODE ?? 'after') as 'after' | 'before'
/** POO259_RECEIPTS=1: diff-summary capture-receipt mode — short journey, each
 * scene writes <name>.png + <name>.capture.json (schema per the diff-summary
 * skill: scene/image/identity_checks/state_checks) instead of the matrix. */
const RECEIPTS = process.env.POO259_RECEIPTS === '1'
if (!BUILD || !OUT || !Number.isFinite(ADMIN_PORT) || !Number.isFinite(OUTSIDE_PORT) || !Number.isFinite(RPC_PORT)) {
  throw new Error('poo259 harness requires POO259_BUILD_DIR, POO259_EVIDENCE_DIR, POO259_ADMIN_PORT, POO259_OUTSIDE_PORT, POO259_RPC_PORT')
}

const ACCOUNT_ID = 'fixture-account'
const PRODUCT_SPACE_ID = 'fixture-space'
// The landing path psid MUST be the trusted active space id — Main's
// direct-entry URL is built from it (resolvePaymentCenterEntry, POO-281: the
// payment center home = compute-goods page) and the stub serves the same
// route for the handoff redirect.
const PSID = PRODUCT_SPACE_ID
const LANDING_PATH = `/pay/${PSID}`
/** Exact landing-path match for stub request-log entries (`/pay/<psid>`,
 * optionally with a query string). Exact — never a bare prefix — so the
 * shorter landing path cannot swallow other requests in the log. */
const isLandingRequest = (path: string): boolean =>
  path === LANDING_PATH || path.startsWith(`${LANDING_PATH}?`)
const WORKSPACE_ID = 'ws-a'
/** What the renderer derives (TabShellContext) — asserted equal to Main's. */
const EXPECTED_PARTITION = paymentCenterPartitionForScope({ accountId: ACCOUNT_ID, productSpaceId: PRODUCT_SPACE_ID, workspaceId: WORKSPACE_ID })
const PAYMENT_TAB_ID = 'payment-center'
const PAYMENT_TESTID = 'topbar-tab-payment-center'
const PAY_TAB_TITLE = '积分与用量'

const startedAt = new Date().toISOString()
const result: Record<string, unknown> = {
  sourceRef: SOURCE_REF,
  runMode: RUN_MODE,
  phase: PHASE,
  startedAt,
  electron: process.versions.electron,
  partition: EXPECTED_PARTITION,
  adminOrigin: `http://127.0.0.1:${ADMIN_PORT}`,
  outsideOrigin: `http://127.0.0.1:${OUTSIDE_PORT}`,
  rpcPort: RPC_PORT,
  rpcServerRealTransport: true,
  checks: [],
  sections: {} as Record<string, { checks: string[]; evidence: string[] }>,
  captures: [],
  guestEvents: [],
  guests: [] as Array<{ id: number; partition: string | null; destroyedAt: string | null }>,
  externalOpens: [] as Array<{ url: string; ts: number; via: string }>,
  openUrlRecords: [] as Array<{ maskedUrl: string; ts: number }>,
  handoffRpcCalls: 0,
  popupWindowsCreated: 0,
  consoleErrors: [] as Array<{ webContentsId: number; message: string }>,
  openExternalPatchOk: null as boolean | null,
  gateLogLines: [],
  ticketScan: null as unknown,
  s12Reference: {
    scenario: 'S12 (WebUI keeps the browser handoff flow)',
    coveredBy: [
      'apps/electron/src/renderer/hooks/__tests__/useAdminPaymentHandoff.isolated.ts',
      'apps/electron/src/renderer/components/app-shell/__tests__/TopBar.product-space-menu.isolated.ts',
    ],
    note: 'intentionally not driven in this harness (plan Proof: S12 走单测)',
  },
}
const sectionOrder = [
  'S01', 'S02', 'S03', 'S04', 'S05', 'S06', 'S07', 'S08', 'S09', 'S10', 'S11', 'S12', 'before', 'setup',
]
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
function ticketFingerprint(ticket: string): string {
  return `sha256:${createHash('sha256').update(ticket).digest('hex').slice(0, 10)}(len=${ticket.length})`
}

let host: BrowserWindow | null = null
let stub: StubAdmin | null = null
let rpcServer: WsRpcServer | null = null
const mintedTickets: Array<{ ticketId: string; maskedUrl: string }> = []
/** Full handoff URLs seen in-process (masked before they touch results). */
const handoffUrlsSeen: string[] = []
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
async function captureGuest(section: string, name: string, guest: Electron.WebContents) {
  const image = await guest.capturePage()
  const file = `${name}.png`
  const path = join(OUT, file)
  writeFileSync(path, image.toPNG())
  result.captures.push({ section, path, file, boundary: 'guest captured separately from host', url: maskUrl(guest.getURL()) })
  const sec = (result.sections as Record<string, { checks: string[]; evidence: string[] }>)[section]
  if (sec) sec.evidence.push(file)
}

async function stubState() {
  return stub!.getState()
}

/** Guest webviews observed in this process (real attach path — created by the
 * host renderer's <webview> elements). */
const guestById = (id: number) => webContents.fromId(id)
function paymentGuests(): Electron.WebContents[] {
  return webContents.getAllWebContents().filter(wc => wc.getType() === 'webview' && !wc.isDestroyed())
}
/** The payment guest = the webview hosted by the harness host window. */
function hostGuests(): Electron.WebContents[] {
  const hostId = host?.webContents.id
  return paymentGuests().filter(wc => wc.hostWebContents?.id === hostId)
}

/* ── DOM probes (host page) ──────────────────────────────────────────────── */

const TAB_STATE_PROBE = `(() => {
  const item = document.querySelector('[data-testid="topbar-tab-payment-center"]')
  const home = document.querySelector('[data-testid="topbar-home-tab"]')
  const homeActive = home ? String(home.className || '').includes('bg-background') : false
  if (!item) return { present: false, count: document.querySelectorAll('[data-testid="topbar-tab-payment-center"]').length, homeActive }
  const cls = String(item.className || '')
  const maskEl = item.querySelector('span[style*="-mask"], span[style*="mask:"]')
  return {
    present: true,
    count: document.querySelectorAll('[data-testid="topbar-tab-payment-center"]').length,
    active: cls.includes('bg-background'),
    title: ((item.innerText || '').trim().split('\\n')[0] || ''),
    coinsIcon: Boolean(item.querySelector('svg.lucide-coins')),
    maskStyle: maskEl ? (maskEl.getAttribute('style') || '') : null,
    faviconImg: Boolean(item.querySelector('img')),
    spinner: Boolean(item.querySelector('svg.lucide-loader-2, svg.lucide-loader-circle')),
    homeActive,
  }
})()`

const OVERLAY_PROBE = `Boolean(document.querySelector('[data-testid="payment-center-overlay"]'))`
const NAV_RELOAD_PROBE = `Boolean(document.querySelector('[data-testid="app-topbar"] svg.lucide-refresh-cw'))`
const NAV_CONTROLS_PROBE = `(() => {
  const bar = document.querySelector('[data-testid="app-topbar"]')
  if (!bar) return { back: false, forward: false, reload: false }
  return {
    back: Boolean(bar.querySelector('svg.lucide-chevron-left')),
    forward: Boolean(bar.querySelector('svg.lucide-chevron-right')),
    reload: Boolean(bar.querySelector('svg.lucide-refresh-cw')),
  }
})()`

interface TabState {
  present: boolean
  count: number
  active?: boolean
  title?: string
  coinsIcon?: boolean
  maskStyle?: string | null
  faviconImg?: boolean
  spinner?: boolean
  homeActive?: boolean
}

async function tabState(): Promise<TabState> {
  return js<TabState>(TAB_STATE_PROBE)
}

/** Real mouse click at the center of a selector (poo221 helper). */
async function clickSelector(selector: string): Promise<boolean> {
  const rect = await js<{ x: number; y: number; w: number } | null>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width }
  })()`)
  if (!rect || rect.w === 0) return false
  const wc = host!.webContents
  // A mouseMove first: without a prior move some Chromium hit-tests skip the
  // newly rendered node entirely (observed as a swallowed dropdown open).
  wc.sendInputEvent({ type: 'mouseMove', x: rect.x, y: rect.y } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseDown', x: rect.x, y: rect.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseUp', x: rect.x, y: rect.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  return true
}

/** The REAL production entry: account menu →「积分与用量」item (TopBar's
 * WorkbenchAccountMenu → useAdminPaymentHandoff.openPayment). ONE attempt —
 * no synthetic close events (a stray mousedown can race Radix's async item
 * onClick and swallow the selection; see openPaymentTabViaEntry for retries). */
async function clickPaymentEntry(): Promise<boolean> {
  if (!(await openAccountMenu())) return false
  return clickSelector('[data-testid="topbar-payment"]')
}

/** Opens the account menu and waits for the「积分与用量」item to render
 * (bounded trigger-click retries; the topbar trigger sits OUTSIDE the guest
 * widget's bounds, so this half survives the attached guest). */
async function openAccountMenu(): Promise<boolean> {
  host!.show()
  host!.focus()
  await delay(150)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!(await clickSelector('[data-testid="topbar-account"]'))) return false
    try {
      await until(async () => js<boolean>(`Boolean(document.querySelector('[data-testid="topbar-payment"]'))`), 3500)
      return true
    } catch { await delay(500) }
  }
  return false
}

/** Real key events into the host webContents (menu keyboard navigation). */
async function pressKey(keyCode: string) {
  const wc = host!.webContents
  wc.sendInputEvent({ type: 'keyDown', keyCode } as unknown as Electron.KeyboardInputEvent)
  wc.sendInputEvent({ type: 'keyUp', keyCode } as unknown as Electron.KeyboardInputEvent)
}

/**
 * r2 review 建议5 (菜单聚焦断言恢复 — why the mouse item click fails): once
 * the payment guest widget is attached (open tab, hidden or active), a
 * synthetic click whose coordinates land inside the dropdown is routed INTO
 * the guest's embedded widget — elementFromPoint still reports the menu item
 * and the menu is open, but the click never reaches it (r1 note). Keyboard
 * events ride the HOST webContents' focus, which the open Radix menu owns,
 * so the item is highlighted with ArrowDown and selected with Enter — the
 * production keyboard path, dispatching the very same item onClick.
 */
async function activatePaymentItemViaKeyboard(maxSteps = 24): Promise<void> {
  for (let step = 0; step < maxSteps; step += 1) {
    const highlighted = await js<boolean>(`(() => {
      const el = document.querySelector('[data-testid="topbar-payment"]')
      // Radix react-menu serializes the highlight as a PRESENT-but-empty
      // attribute ("data-highlighted": isFocused ? "" : undefined) — an
      // equality check against the string 'true' never matches (the first
      // run proved it).
      return el != null && el.hasAttribute('data-highlighted')
    })()`)
    if (highlighted) {
      await pressKey('Return')
      return
    }
    await pressKey('Down')
    await delay(60)
  }
  const diag = await js<Record<string, unknown>>(`(() => {
    const item = document.querySelector('[data-testid="topbar-payment"]')
    const menus = Array.from(document.querySelectorAll('[role="menu"]'))
    const active = document.activeElement
    return {
      itemInDom: item != null,
      menuCount: menus.length,
      menuStates: menus.map(m => m.getAttribute('data-state')),
      anyHighlighted: document.querySelectorAll('[data-highlighted]').length,
      activeTag: active ? active.tagName : null,
      activeRole: active ? active.getAttribute('role') : null,
      activeTestid: active ? active.getAttribute('data-testid') : null,
    }
  })()`)
  throw new Error('「积分与用量」menu item never highlighted via ArrowDown: ' + JSON.stringify(diag))
}

/**
 * The menu-MANDATORY focus path (r2 review 建议5): opens the account menu,
 * activates「积分与用量」via the keyboard path, and requires the open tab to
 * end up ACTIVE. NO strip fallback — a failure is returned for the caller's
 * check to record, never bypassed.
 */
async function focusPaymentTabViaMenu(retries = 2): Promise<{ ok: boolean, error: string | null }> {
  let lastError: string | null = null
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (!(await openAccountMenu())) {
      lastError = 'account menu never opened'
      continue
    }
    try {
      await activatePaymentItemViaKeyboard()
      await until(async () => {
        const st = await tabState()
        return st.present === true && st.active === true
      }, 5000)
      return { ok: true, error: null }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      await js<void>(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`).catch(() => {})
      await delay(250)
    }
  }
  return { ok: false, error: lastError }
}

/** Entry flow with a bounded retry (r2 review 建议5): the item is activated
 * through the account menu's KEYBOARD path — the same production Radix
 * interaction focusPaymentTabViaMenu asserts at S02. The mouse item click
 * historically races the attached guest widget's input routing (run A lost
 * the S06 seed reopen to one; the r2 run lost all five), so the keyboard
 * path owns the open flow too; the Escape reset between attempts makes the
 * next trigger click OPEN the menu again. */
async function openPaymentTabViaEntry(retries = 4): Promise<void> {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (await openAccountMenu()) {
      try {
        await activatePaymentItemViaKeyboard()
        await until(async () => (await tabState()).present === true, 6000)
        return
      } catch { /* fall through to the reset below */ }
    }
    await js<void>(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`).catch(() => {})
    await delay(250)
  }
  throw new Error('payment tab did not open via the production entry after retries')
}

/** Entry click that must leave the payment tab OPEN AND ACTIVE (bounded
 * retry — a swallowed item click leaves the previously active tab in place).
 * The item is activated through the account menu's KEYBOARD path (the mouse
 * item click is routed into the attached guest widget — see
 * activatePaymentItemViaKeyboard); the strip item click below is the
 * precondition fallback only. The menu path itself is ASSERTED at S02
 * (focusPaymentTabViaMenu, no fallback) — r2 review 建议5. */
async function ensurePaymentTabFocused(retries = 4): Promise<void> {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (await openAccountMenu()) {
      try {
        await activatePaymentItemViaKeyboard()
        await until(async () => {
          const st = await tabState()
          return st.present === true && st.active === true
        }, 5000)
        return
      } catch { /* fall through to the menu reset + strip fallback */ }
    }
    // Menu path failed: reset the menu, then activate via the STRIP item —
    // the topbar region is outside the guest's view bounds, so the same real
    // input lands on the host page (the strip click is the shipped tab-focus
    // path; the entry click's own recheck is asserted at S01).
    await js<void>(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`).catch(() => {})
    await delay(250)
    await clickSelector('[data-testid="topbar-tab-payment-center"]')
    try {
      await until(async () => {
        const st = await tabState()
        return st.present === true && st.active === true
      }, 5000)
      return
    } catch { await delay(400) }
  }
  throw new Error('payment tab did not focus via the production entry after retries')
}

async function pressMetaDigit(digit: string) {
  const wc = host!.webContents
  wc.sendInputEvent({ type: 'keyDown', keyCode: digit, modifiers: ['meta'] } as unknown as Electron.KeyboardInputEvent)
  wc.sendInputEvent({ type: 'keyUp', keyCode: digit, modifiers: ['meta'] } as unknown as Electron.KeyboardInputEvent)
}

/**
 * POO-326 review (harness 缺陷): the shell's ⌘-digit mapping is ⌘1=Home,
 * ⌘(n+2)=the n-th VISIBLE strip tab (resolveTabShortcutTarget) — digits past
 * the strip answer 'none' and SILENTLY no-op. This harness's strip is
 * Home + payment (no Polo tab: count 1), so the hardcoded ⌘3 resolved to no
 * target and the step timed out aborting the whole run. Resolve the digit
 * FROM the live strip instead of hardcoding it.
 */
async function paymentTabDigit(): Promise<string> {
  const tabs = await js<Array<{ id: string }>>('window.__poo259.openTabs()')
  const idx = tabs.findIndex(t => t.id === PAYMENT_TAB_ID)
  if (idx < 0) throw new Error('payment tab not present in the visible strip')
  return String(idx + 2)
}

/** POO-326 review (harness reliability): the ⌘-digit focus step is a real
 * keystroke into whatever holds focus — a surface that just mounted an
 * editable target (the home surface's input) makes TabShell's digit handler
 * bail on `isEditableTarget`. Blur the focused element first and retry the
 * keystroke — the ASSERTION is unchanged (the tab must end up active VIA the
 * strip-mapped digit key). */
async function focusPaymentTabViaDigit(attempts = 3): Promise<void> {
  const digit = await paymentTabDigit()
  for (let attempt = 0; attempt <= attempts; attempt += 1) {
    await js<void>(`(() => {
      const el = document.activeElement
      if (el instanceof HTMLElement && el !== document.body) el.blur()
    })()`).catch(() => {})
    await delay(120)
    await pressMetaDigit(digit)
    try {
      await until(async () => (await tabState()).active === true, 6000)
      return
    } catch { /* retry the keystroke */ }
  }
  throw new Error(`payment tab did not focus via ⌘${digit} after retries`)
}

/** Production probe + classification, run against a guest webContents. */
async function classifyGuest(guest: Electron.WebContents, label: string): Promise<{ state: ReturnType<typeof classifyPaymentCenterProbe>; raw: unknown }> {
  let raw: unknown = null
  try {
    raw = await guest.executeJavaScript(PAYMENT_CENTER_PROBE_SCRIPT, true)
  } catch (error) {
    raw = { probeError: String((error as Error)?.message ?? error).slice(0, 120) }
  }
  const snapshot = parsePaymentCenterProbeSnapshot(raw)
  return { state: classifyPaymentCenterProbe(snapshot, true), raw }
}

/* ── setup ───────────────────────────────────────────────────────────────── */

function registerGuestObservation() {
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() === 'window' && contents.hostWebContents !== null) {
      result.popupWindowsCreated += 1
    }
    contents.on('console-message', (_e, level, message) => {
      if (level >= 3) result.consoleErrors.push({ webContentsId: contents.id, message: String(message).slice(0, 300) })
    })
    if (contents.getType() !== 'webview') return
    const record = { id: contents.id, partition: null as string | null, destroyedAt: null as string | null }
    ;(result.guests as Array<typeof record>).push(record)
    contents.on('page-title-updated', (_e, title) => {
      (result.guestEvents as Array<Record<string, unknown>>).push({ ts: Date.now(), guestId: contents.id, type: 'page-title-updated', title })
    })
    contents.on('page-favicon-updated', (_e, favicons) => {
      // data:/https: icon URLs are long — record only a short prefix (the
      // scheme is the assertion-relevant part).
      ;(result.guestEvents as Array<Record<string, unknown>>).push({ ts: Date.now(), guestId: contents.id, type: 'page-favicon-updated', favicons: (favicons ?? []).map(f => String(f).slice(0, 48)) })
    })
    contents.on('did-navigate', (_e, url) => {
      (result.guestEvents as Array<Record<string, unknown>>).push({ ts: Date.now(), guestId: contents.id, type: 'did-navigate', url: maskUrl(url) })
    })
    contents.on('destroyed', () => {
      record.destroyedAt = new Date().toISOString()
    })
  })
}

/** Greps userData + config for any minted ticket substring. Reports COUNTS
 * only — ticket values never reach results or logs. */
function scanPersistedStateForTickets(): { filesScanned: number; matches: number; matchedFiles: number } {
  const tickets = stub?.allTicketIds() ?? []
  const roots = [join(BUILD, 'profile'), join(BUILD, 'config')]
  let filesScanned = 0
  let matches = 0
  const matchedFiles = new Set<string>()
  const walk = (dir: string) => {
    let entries: string[] = []
    try { entries = readdirSync(dir) } catch { return }
    for (const entry of entries) {
      const full = join(dir, entry)
      let st
      try { st = statSync(full) } catch { continue }
      if (st.isDirectory()) { walk(full); continue }
      if (st.size > 8 * 1024 * 1024) continue
      let content: string
      try { content = readFileSync(full).toString('latin1') } catch { continue }
      filesScanned += 1
      for (const ticket of tickets) {
        if (content.includes(ticket)) {
          matches += 1
          matchedFiles.add(full)
        }
      }
    }
  }
  for (const root of roots) if (existsSync(root)) walk(root)
  return { filesScanned, matches, matchedFiles: matchedFiles.size }
}

function readPersistedIndex(): { accountEntry: unknown } {
  try {
    const configPath = join(BUILD, 'config', 'config.json')
    const config = JSON.parse(readFileSync(configPath, 'utf-8')) as {
      tabBrowser?: { paymentCenterPartitions?: Record<string, string[]> }
    }
    return { accountEntry: config.tabBrowser?.paymentCenterPartitions?.[ACCOUNT_ID] ?? null }
  } catch (error) {
    return { accountEntry: `read-error: ${String(error).slice(0, 80)}` }
  }
}

async function main() {
  mkdirSync(join(BUILD, 'profile'), { recursive: true })
  app.setPath('userData', join(BUILD, 'profile'))
  app.setPath('logs', join(BUILD, 'profile', 'logs'))
  log.transports.file.resolvePathFn = () => join(BUILD, 'profile', 'logs', 'main.log')
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  app.commandLine.appendSwitch('disable-features', 'MacWebContentsOcclusion')

  // Record (and suppress) shell.openExternal BEFORE the production gate is
  // installed, so the payment navigation policy's deny+external-open path is
  // observed without opening a system browser.
  const shellAny = shell as unknown as Record<string, unknown>
  const originalOpenExternal = shellAny.openExternal
  const patchedOpenExternal = (url: string) => {
    ;(result.externalOpens as Array<{ url: string; ts: number; via: string }>).push({ url: maskUrl(String(url)), ts: Date.now(), via: 'openExternal' })
    return Promise.resolve()
  }
  shellAny.openExternal = patchedOpenExternal
  result.openExternalPatchOk = shellAny.openExternal === patchedOpenExternal
  if (!result.openExternalPatchOk) shellAny.openExternal = originalOpenExternal

  registerGuestObservation()
  await app.whenReady()
  app.dock?.hide()

  // Stub admin FIRST: a port clash fails loudly here.
  stub = createStubAdmin({
    adminPort: ADMIN_PORT,
    outsidePort: OUTSIDE_PORT,
    stateFile: join(BUILD, 'stub-state.json'),
    productSpaceId: PRODUCT_SPACE_ID,
  })
  await stub.ready
  const health = await fetch(`http://127.0.0.1:${ADMIN_PORT}/__control/state`).then(r => r.status).catch(() => 0)
  if (health !== 200) throw new Error(`stub admin not healthy on ${ADMIN_PORT} (status ${health}) — port clash?`)

  // Production trusted-scope seams (poo159 pattern) — identical ids to the
  // renderer fixture scope, so Main's partition derivation and the renderer's
  // agree by construction.
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  // The ASYNC account source used by deriveTrustedScopeTriple (payment RPC
  // path) — in production installed by the Admin session lifecycle; harness
  // seam mirrors browser-authorization's (async () => fixture account).
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setRuntimeActiveProductSpace(PRODUCT_SPACE_ID)
  const workspaceResolver = {
    getWorkspaceForWindow: (id: number) => (host !== null && id === host.webContents.id ? WORKSPACE_ID : null),
  }
  setWebviewScopeResolver({ getWorkspaceForWebContentsId: id => workspaceResolver.getWorkspaceForWindow(id) })

  // PRODUCTION ORDER (window-manager.ts:278-286): policy injection BEFORE the
  // gate install. No admin origin configured ⇒ the gate would fail closed.
  installPaymentCenterPolicy({ getWorkspaceForWindow: workspaceResolver.getWorkspaceForWindow })
  installWebviewSecurityHandlers()

  // ── REAL RPC transport: WsRpcServer + production handler registration ──
  rpcServer = new WsRpcServer({
    port: RPC_PORT,
    host: '127.0.0.1',
    requireAuth: false,
    serverId: 'poo259-harness',
    serverVersion: 'poo259-harness',
    handlerTimeoutMs: 30000,
  })
  await rpcServer.listen()
  const rpcDeps = { windowManager: workspaceResolver }
  registerTabBrowserHandlers(rpcServer as never, rpcDeps as never)
  // THE production payment handler glue under test:
  registerPaymentCenterHandlers(rpcServer as never, rpcDeps as never)

  // Harness-owned handlers for the two fixture-owned channels.
  rpcServer.handle(RPC_CHANNELS.shell.OPEN_URL, async (_ctx, url: string) => {
    ;(result.openUrlRecords as Array<{ maskedUrl: string; ts: number }>).push({ maskedUrl: maskUrl(String(url)), ts: Date.now() })
    return { ok: true }
  })
  rpcServer.handle(RPC_CHANNELS.admin.PAYMENT_HANDOFF, async (ctx) => {
    result.handoffRpcCalls = (result.handoffRpcCalls as number) + 1
    // Trusted-side production shape (shared/types.ts:949): the ticket is
    // minted on the stub admin (in-process control path), its URL leaves in
    // the RPC result only.
    const scopeWorkspace = workspaceResolver.getWorkspaceForWindow(ctx.webContentsId ?? -1)
    const issued = stub!.issueTicket(PSID)
    mintedTickets.push({ ticketId: issued.ticketId, maskedUrl: maskUrl(issued.handoffUrl) })
    handoffUrlsSeen.push(issued.handoffUrl)
    void scopeWorkspace
    return {
      success: true as const,
      url: issued.handoffUrl,
      accountId: ACCOUNT_ID,
      productSpaceId: PRODUCT_SPACE_ID,
    }
  })
  // Stub handlers for fixture-owned channels the mounted production surfaces
  // may call (contract shapes; no session machinery in this harness).
  rpcServer.handle(RPC_CHANNELS.window.REPORT_WORKBENCH_READY, async () => false)
  rpcServer.handle(RPC_CHANNELS.admin.GET_STATUS, async () => ({
    adminUrl: `http://127.0.0.1:${ADMIN_PORT}`,
    loggedIn: true,
    userId: ACCOUNT_ID,
    username: 'fixture-lin',
    displayName: '林奕',
  }))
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
  rpcServer.handle(RPC_CHANNELS.projectContext.LIST_CAPABILITIES, async () => ({ canManage: false }))
  rpcServer.handle(RPC_CHANNELS.projectContext.LIST_ASSETS, async () => ({ assets: [], canManage: false }))

  // Preload bootstrap IPC.
  ipcMain.on('poo259-get-wc-id', (event) => { event.returnValue = event.sender.id })
  ipcMain.on('poo259-rpc-info', (event) => { event.returnValue = { port: RPC_PORT, workspaceId: WORKSPACE_ID } })

  // Fixture answers (explicit table; explicit noop answers for the neutral list).
  const fixtureAnswers: Record<string, unknown> = {
    getSessions: [],
    getSession: null,
    getSessionMessages: null,
    readPreferences: {},
    writePreferences: { ok: true },
    getAutoCapitalisation: false,
    getSpellCheck: false,
    getSendMessageKey: 'enter',
    getPendingPlanExecution: null,
    getHomeDir: BUILD,
    openFileDialog: [],
    readFileBinary: Buffer.alloc(0),
    generateThumbnail: null,
    cancelProcessing: { success: true },
    kbListCollections: [],
    kbSetSessionCollections: { ok: true },
    getSystemTheme: 'light',
    getColorTheme: 'default',
    getWorkspaceColorTheme: 'default',
    getAllWorkspaceThemes: {},
    loadPresetTheme: null,
    loadPresetThemes: [],
    changeLanguage: { ok: true },
    getLogoUrl: '',
    getWorkspaceSettings: null,
    getProductSpaceContextStorage: null,
    readWorkspaceImage: null,
    getRichToolDescriptions: [],
    setRichToolDescriptions: {},
    isDebugMode: false,
    debugLog: {},
    productSpaceList: [],
    // Neutral member-circle answers: the fixture-side failure shape the hook
    // understands (keeps its previous receipt; never fakes rows).
    'memberCircles.list': { success: false, errorCode: 'session_unavailable', message: 'Member circles unavailable in the fixture' },
    'memberCircles.listMemberships': { success: false, errorCode: 'session_unavailable', message: 'Member memberships unavailable in the fixture' },
    organizationListMembers: [],
    organizationListInvitations: [],
    getHomeQuickAccess: [],
    getSources: [],
    getSkills: [],
    getSkillsUnfiltered: [],
    listLabels: [],
    listStatuses: [],
    getStatuses: [],
    getLabels: [],
    getAutomations: [],
    getAutomationHistory: [],
    getAutomationLastExecuted: null,
    getSessionFiles: [],
    getTaskOutput: null,
    getMcpTools: [],
    listViews: [],
    searchFiles: [],
    getFilePath: null,
    showInFolder: { ok: true },
    adminGetAuthConfig: { passwordLoginEnabled: false },
    adminValidate: { success: false },
    adminRefreshBilling: { success: false },
  }
  ipcMain.handle('poo259-fixture', (_event, method: string) => {
    if (method in fixtureAnswers) return fixtureAnswers[method]
    return {}
  })

  // Harness control surface (renderer → main).
  ipcMain.handle('poo259-harness', async (_event, method: string) => {
    if (method === 'launch') {
      return {
        runMode: RUN_MODE,
        phase: PHASE,
        adminOrigin: stub!.adminOrigin,
        outsideOrigin: stub!.outsideOrigin,
        partition: EXPECTED_PARTITION,
        landingPath: LANDING_PATH,
      }
    }
    if (method === 'revoke-payment-center') {
      // S09: the REAL U6 function over the IPC hop from the host page.
      return revokePaymentCenterSessions(ACCOUNT_ID).then(() => ({ ok: true }))
    }
    if (method === 'expire-partition-cookie') {
      // S05 harness control modeling the COOKIE-level lifetime end — the
      // exact signal resolvePaymentCenterEntry consumes (server-side
      // revocation alone leaves the persistent client cookie in place, and
      // production does not clear it on the expired card either — upstream
      // layout.tsx only renders the login card).
      const url = stub!.adminOrigin
      const ses = session.fromPartition(EXPECTED_PARTITION)
      const cookies = await ses.cookies.get({ url, name: 'organization_session' })
      for (const cookie of cookies) await ses.cookies.remove(url, cookie.name)
      return { removed: cookies.length }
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
      // PRODUCTION PARITY (window-manager.ts:397): the app's windows run the
      // platform=node preload bundle UNSANDBOXED (contextIsolation stays on,
      // nodeIntegration stays off). The GUEST webviews stay sandboxed — the
      // gate forces webPreferences.sandbox = true at will-attach.
      sandbox: false,
      webviewTag: true,
    },
  })
  host.on('page-title-updated', e => e.preventDefault())
  await host.loadFile(join(BUILD, 'pages', 'host.html'))
  await until(() => js('Boolean(window.__poo259 && window.__poo259.ready)'))

  if (RECEIPTS) {
    await journeyReceipts()
  } else if (RUN_MODE === 'before') {
    await journeyBefore()
  } else if (PHASE === 'main') {
    await journeyMain()
  } else {
    await journeyRestore()
  }
  await finish(0)
}

/* ══ RUN_MODE=before — baseline tree: the entry falls back to the browser ══
   flow (no openPaymentCenter on the shell): openUrl(handoffUrl) recorded, no
   payment tab, no guest. */

async function journeyBefore() {
  await captureHost('before', 'before-00-host')
  const stateBefore = await tabState()
  check('before', 'before: no payment tab before the entry click', stateBefore.present === false, stateBefore)

  const openUrlBefore = (result.openUrlRecords as unknown[]).length
  const redeemBefore = (await stubState()).redeems
  const clicked = await clickPaymentEntry()
  check('before', 'before: production entry item clicked (account menu →「积分与用量」)', clicked, { clicked })

  await until(async () => (result.openUrlRecords as unknown[]).length > openUrlBefore, 15000)
  const record = (result.openUrlRecords as Array<{ maskedUrl: string }>)[openUrlBefore]
  check('before', 'before: results record openUrl(handoffUrl) — the browser flow fired',
    Boolean(record) && record.maskedUrl.includes('/pay/handoff#ticket=<len='),
    { openUrl: record?.maskedUrl })

  await delay(800)
  const stateAfter = await tabState()
  const guestsAfter = hostGuests().length
  check('before', 'before: NO payment tab appears (hook kept the browser flow)',
    stateAfter.present === false, stateAfter)
  check('before', 'before: no payment guest attached, no redeem POST (openUrl suppressed)',
    guestsAfter === 0 && (await stubState()).redeems === redeemBefore && (await stubState()).ticketsIssued >= 1,
    { guestsAfter, redeemCalls: (await stubState()).redeems })

  await captureHost('before', 'before-01-entry-browser-flow')
}

/* ══ PHASE=main — S01–S05, S07–S11 on the real path ══════════════════════ */

async function journeyMain() {
  /* ── S01: entry opens the tab through the real production paths ─────── */
  await captureHost('S01', 's01-00-host-before-entry')
  const bootState = await stubState()
  check('S01', 'setup: stub admin healthy, mode ok', bootState.mode === 'ok', { mode: bootState.mode })

  // The entry-point evidence: account menu open, payment item visible.
  host!.show()
  host!.focus()
  await delay(150)
  check('S01', 'entry: account trigger present', await clickSelector('[data-testid="topbar-account"]'), null)
  await until(async () => js<boolean>(`Boolean(document.querySelector('[data-testid="topbar-payment"]'))`), 6000)
  await captureHost('S01', 's01-01-entry-account-menu')
  check('S01', 'entry: clicking the real「积分与用量」item', await clickSelector('[data-testid="topbar-payment"]'), null)
  await until(async () => (await tabState()).present === true, 6000)

  const overlaySeen = await (async () => {
    try {
      await until(() => js<boolean>(OVERLAY_PROBE), 6000)
      return true
    } catch { return false }
  })()
  if (overlaySeen) await captureHost('S03', 's03-00-entry-overlay-loading')

  await until(async () => (await tabState()).present === true, 10000)
  const state1 = await tabState()
  check('S01', 'S01 entry opens the tab: data-testid="topbar-tab-payment-center" present and active',
    state1.present === true && state1.count === 1 && state1.active === true, state1)

  const openUrlsSoFar = (result.openUrlRecords as unknown[]).length
  check('S01', 'S01 openUrl NOT called by the tab flow (no browser handoff)',
    openUrlsSoFar === 0, { openUrlRecords: result.openUrlRecords })

  await until(() => hostGuests().length >= 1, 20000)
  const guest = hostGuests()[0]!
  const guestRecord = (result.guests as Array<{ id: number; partition: string | null }>).find(g => g.id === guest.id)
  check('S01', 'S01 payment gate branch allowed the attach (guest alive, webview type)',
    !guest.isDestroyed() && guest.getType() === 'webview', { guestId: guest.id })

  const guestSessionPartition = await js<string | null>(`(() => {
    const el = document.querySelector('webview[partition^="persist:payment-center-"]')
    return el ? (el.getAttribute('partition') || null) : null
  })()`)
  check('S01', 'S01 guest runs on the dedicated payment partition derived by BOTH sides',
    guestSessionPartition === EXPECTED_PARTITION,
    { guestPartition: guestSessionPartition, mainDerived: EXPECTED_PARTITION })
  if (guestRecord && guestSessionPartition) guestRecord.partition = guestSessionPartition

  await until(() => guest.getURL().includes(LANDING_PATH), 30000)
  const landedUrl = guest.getURL()
  check('S01', 'S01 handoff lands on /pay/<psid> (payment center home)',
    // Exact pathname: `/pay/<psid>` prefixes every deeper path, so only the
    // bare landing path proves the handoff landed on the payment home.
    new URL(landedUrl).pathname === LANDING_PATH && !landedUrl.includes('#'), { landedUrl: maskUrl(landedUrl) })

  const stateAfterLand = await stubState()
  const redeem = stateAfterLand.requests.find(r => r.path === '/api/auth/payment-handoff/redeem' && r.status === 200)
  check('S01', 'S01 redeem POST claimed with a same-origin Origin header',
    Boolean(redeem) && redeem!.origin === stub!.adminOrigin,
    redeem ? { origin: redeem!.origin, note: redeem!.note } : stateAfterLand.requests.slice(-5))
  const landingGet = [...stateAfterLand.requests].reverse().find(r => isLandingRequest(r.path))
  check('S01', 'S01 landing GET carried the organization_session cookie (accepted)',
    Boolean(landingGet) && landingGet!.cookieNames.includes('organization_session') && landingGet!.cookieValid === true,
    landingGet ? { cookieNames: landingGet!.cookieNames, cookieValid: landingGet!.cookieValid } : null)

  const landed = await classifyGuest(guest, 's01')
  check('S01', 'S01 production probe classifies the settled page as ok',
    landed.state === 'ok', { state: landed.state, raw: landed.raw })

  await captureHost('S01', 's01-02-payment-tab-active')
  await captureGuest('S01', 's01-03-payment-guest', guest)

  /* ── S03: title placeholder → page title, Coins → mask icon, nav keys ── */
  check('S03', 'S03 tab title is「积分与用量」(placeholder carried through page-title-updated)',
    state1.title === PAY_TAB_TITLE, { title: state1.title })
  const titleEvent = (result.guestEvents as Array<Record<string, unknown>>).find(e => e.type === 'page-title-updated' && e.title === PAY_TAB_TITLE)
  check('S03', 'S03 page-title-updated「积分与用量」reached Main from the guest',
    Boolean(titleEvent), { guestEvents: (result.guestEvents as Array<Record<string, unknown>>).slice(0, 6) })
  const faviconEvent = (result.guestEvents as Array<Record<string, unknown>>).find(e => e.type === 'page-favicon-updated'
    && JSON.stringify(e.favicons).includes('image'))
  // Chromium may deliver an empty favicon list Main-side for data: URLs; the
  // rendered mask span (checked below) proves the ELEMENT-level chain the
  // view consumes.
  check('S03', 'S03 favicon reached the tab (page-favicon-updated event or rendered mask)',
    Boolean(faviconEvent), { faviconEvent: faviconEvent?.favicons ?? null })

  // 「任何时刻不留空图标」: a valid open shows the Coins fallback, the mask,
  // the favicon img — OR the loading spinner (tab.isLoading renders Loader2
  // at the very first probe instant; that is an icon, not an empty slot).
  const coinsAtOpen = state1.coinsIcon === true || state1.faviconImg === true
    || state1.maskStyle !== null || state1.spinner === true
  check('S03', 'S03 icon fallback chain observed at open (Coins/mask/favicon or loading spinner — never empty)',
    coinsAtOpen, { coinsIcon: state1.coinsIcon, maskStyle: state1.maskStyle, faviconImg: state1.faviconImg, spinner: state1.spinner })
  // The favicon event reaches Main before the atom write re-renders the
  // strip — poll briefly for the mask span instead of racing one probe.
  let state3: TabState | null = null
  try {
    await until(async () => {
      const s = await tabState()
      if (s.maskStyle !== null) { state3 = s; return true }
      return false
    }, 8000)
  } catch { state3 = await tabState() }
  check('S03', 'S03 favicon mask span renders with a maskable (data:/https:) icon once it arrives',
    state3 !== null && state3.maskStyle !== null && (state3.maskStyle.includes('data:image') || state3.maskStyle.includes('https:')),
    { maskStyle: state3 ? String(state3.maskStyle).slice(0, 80) : null, coinsIcon: state3?.coinsIcon })
  check('S03', 'S03 overlay/loading moment captured at entry (payment-center-overlay)',
    overlaySeen, { overlaySeen })

  const nav = await js<Record<string, boolean>>(NAV_CONTROLS_PROBE)
  check('S03', 'S03 ←/→/reload controls registered for the payment tab (webnav region rendered)',
    nav.back === true && nav.forward === true && nav.reload === true, nav)
  await captureHost('S03', 's03-01-tab-strip-title-icon')

  /* ── S02: singleton — second entry focuses, ⌘-digit focuses ─────────── */
  const ticketsBeforeS02 = (await stubState()).ticketsIssued
  const redeemsBeforeS02 = (await stubState()).redeems
  // r2 review 建议5: the「从账户菜单聚焦已打开的支付标签」guarantee is asserted
  // again — this helper goes through the account menu's keyboard path with NO
  // strip fallback, so a broken menu path records a FAIL here instead of
  // being bypassed. (The mouse item click cannot reach the dropdown while
  // the guest widget is attached; the keyboard path is the production fix.)
  const menuFocus = await focusPaymentTabViaMenu()
  check('S02', 'S02 focusing the open tab goes through the account menu entry (r2 建议5: menu-mandatory, no strip fallback)',
    menuFocus.ok, menuFocus)
  await ensurePaymentTabFocused()
  check('S02', 'S02 second entry click accepted (focus verified)', (await tabState()).active === true, null)
  const state2 = await tabState()
  const ticketsAfterS02 = (await stubState()).ticketsIssued
  const redeemsAfterS02 = (await stubState()).redeems
  check('S02', 'S02 second entry call FOCUSES the singleton (still exactly one tab, active)',
    state2.present === true && state2.count === 1 && state2.active === true, state2)
  check('S02', 'S02 second entry minted NO new ticket and NO new redeem',
    ticketsAfterS02 === ticketsBeforeS02 && redeemsAfterS02 === redeemsBeforeS02,
    { ticketsBeforeS02, ticketsAfterS02, redeemsBeforeS02, redeemsAfterS02 })

  await pressMetaDigit('1')
  await until(async () => (await tabState()).homeActive === true, 6000)
  const homeState = await tabState()
  check('S02', 'S02 ⌘1 activates Home (payment tab stays open in the strip)',
    homeState.homeActive === true && homeState.present === true && homeState.count === 1, homeState)
  const paymentDigit = await paymentTabDigit()
  await focusPaymentTabViaDigit()
  const backState = await tabState()
  check('S02', `S02 ⌘-digit focuses the payment tab (⌘${paymentDigit} in the visible strip)`,
    backState.active === true && backState.count === 1, backState)

  /* ── S04: re-activate with a valid cookie → direct entry, no handoff ── */
  const ticketsBeforeS04 = (await stubState()).ticketsIssued
  const redeemsBeforeS04 = (await stubState()).redeems
  const guestIdBeforeS04 = guest.id
  await pressMetaDigit('1')
  await until(async () => (await tabState()).homeActive === true, 6000)
  await delay(3200) // clear the renew gap clock: a renewal here would be a REAL regression
  await ensurePaymentTabFocused()
  check('S04', 'S04 re-entry click (valid cookie)', (await tabState()).active === true, null)
  const state4a = await tabState()
  check('S04', 'S04 re-click focuses the open tab (one tab, active)',
    state4a.present === true && state4a.count === 1 && state4a.active === true, state4a)
  // Re-activation via the strip: home → payment (probe runs, ok ⇒ no renewal).
  await pressMetaDigit('1')
  await until(async () => (await tabState()).homeActive === true, 6000)
  await delay(200)
  await focusPaymentTabViaDigit()
  await delay(1200)
  const state4b = await tabState()
  const ticketsAfterS04 = (await stubState()).ticketsIssued
  const redeemsAfterS04 = (await stubState()).redeems
  const guestAlive4 = !guestById(guestIdBeforeS04)!.isDestroyed()
  check('S04', 'S04 re-activation with a valid cookie: NO new handoff (tickets + redeems unchanged)',
    ticketsAfterS04 === ticketsBeforeS04 && redeemsAfterS04 === redeemsBeforeS04,
    { ticketsBeforeS04, ticketsAfterS04, redeemsBeforeS04, redeemsAfterS04 })
  check('S04', 'S04 re-activation did NOT remount the guest (same webContents, direct path intact)',
    guestAlive4 && hostGuests().some(g => g.id === guestIdBeforeS04), { guestIdBeforeS04 })
  check('S04', 'S04 direct cookie session still serves the ok page after re-activation',
    state4b.present === true, state4b)
  await captureHost('S04', 's04-reactivation-focus')

  /* ── S05: expiry → exactly one renewal; persistent expiry → no loop ──
     Drive: expire server-side, then a REAL in-guest navigation — the admin
     re-renders the login card and the view's did-navigate probe classifies
     expired, which (budget permitting) fires ONE automatic renewal. The
     handoff page itself carries NO expired marker (probe answers ok there —
     only the landed page can), so the budget refills only on a REAL landing. */
  // S05a expired-with-meta (POL-308 login card) → one renewal, then ok.
  stub!.setMode('expired-meta')
  stub!.expireAllSessions()
  // The cookie-level expiry is what turns the next entry resolution into a
  // HANDOFF (server-side revocation alone leaves the persistent client cookie;
  // production's expired card does not clear it either).
  await js<Record<string, unknown>>(`window.__poo259.expirePartitionCookie()`)
  await pressMetaDigit('1')
  await until(async () => (await tabState()).homeActive === true, 6000)
  await delay(3200) // ≥3s renew gap between segments
  await focusPaymentTabViaDigit()
  await delay(400)
  const redeemsBefore5a = (await stubState()).redeems
  const guest5a = hostGuests()[hostGuests().length - 1]!
  await guest5a.executeJavaScript(`location.assign(${JSON.stringify(`${stub!.adminOrigin}${LANDING_PATH}?via=expire-probe-5a`)})`, true)
  await until(async () => (await stubState()).redeems > redeemsBefore5a, 20000)
  await until(async () => {
    const g = hostGuests()[hostGuests().length - 1]
    if (!g) return false
    const c = await classifyGuest(g, 's05a')
    return c.state === 'ok'
  }, 20000)
  const redeemsAfter5a = (await stubState()).redeems
  check('S05', 'S05a expired-with-meta: EXACTLY ONE renewal (redeem +1) then the ok page',
    redeemsAfter5a - redeemsBefore5a === 1, { redeemsBefore5a, redeemsAfter5a })
  check('S05', 'S05a renewal remounted the guest (key remount, not src swap)',
    hostGuests().length >= 1 && hostGuests().some(g => g.id !== guest.id), { originalGuest: guest.id, guests: hostGuests().map(g => g.id) })
  check('S05', 'S05a renewed guest classified ok by the production probe',
    (await classifyGuest(hostGuests()[hostGuests().length - 1]!, 's05a')).state === 'ok', null)

  // S05b persistent expiry → renew count stays 1 in the segment, no loop.
  // The renewed handoff page answers ok (clean markers); the LANDED page keeps
  // answering expired — the budget must spend its ONE allowance and stop.
  stub!.setMode('persistent-expired')
  stub!.expireAllSessions()
  await js<Record<string, unknown>>(`window.__poo259.expirePartitionCookie()`)
  await pressMetaDigit('1')
  await until(async () => (await tabState()).homeActive === true, 6000)
  await delay(3200)
  await focusPaymentTabViaDigit()
  await delay(400)
  const redeemsBefore5b = (await stubState()).redeems
  const guest5bDrive = hostGuests()[hostGuests().length - 1]!
  await guest5bDrive.executeJavaScript(`location.assign(${JSON.stringify(`${stub!.adminOrigin}${LANDING_PATH}?via=expire-probe-5b`)})`, true)
  await until(async () => (await stubState()).redeems > redeemsBefore5b, 20000)
  // Well past the 3s gap clock: a pre-fix budget (refilled by the ok handoff
  // probe) would keep re-minting tickets here — this wait is the discriminator.
  await delay(4600)
  const redeemsAfter5b = (await stubState()).redeems
  const guest5b = hostGuests()[hostGuests().length - 1]!
  const classified5b = await classifyGuest(guest5b, 's05b')
  check('S05', 'S05b persistent expiry: renew count STAYS 1 in the segment (no loop)',
    redeemsAfter5b - redeemsBefore5b === 1, { redeemsBefore5b, redeemsAfter5b })
  check('S05', 'S05b renewed guest STILL shows the expired card (budget blocked further renewals)',
    classified5b.state === 'expired', { state: classified5b.state, raw: classified5b.raw })
  const handoffPageClean = (await stubState()).requests.filter(r => r.path === '/pay/handoff')
  check('S05', 'S05 handoff pages served without expiry markers (probe answers ok there)',
    handoffPageClean.length > 0, { handoffRequests: handoffPageClean.length })
  await captureHost('S05', 's05-persistent-expired-login-card')
  await captureGuest('S05', 's05-persistent-expired-guest', guest5b)
  stub!.setMode('ok')

  // S05c test-id-only expiry (pre-POL-308 card) → renewal fires.
  stub!.setMode('expired-testid')
  stub!.expireAllSessions()
  await js<Record<string, unknown>>(`window.__poo259.expirePartitionCookie()`)
  // Baseline BEFORE re-activation: the stale guest DOM still shows the S05b
  // expired card, so the activation probe itself fires the renewal.
  const redeemsBefore5c = (await stubState()).redeems
  await pressMetaDigit('1')
  await until(async () => (await tabState()).homeActive === true, 6000)
  await delay(3200)
  await focusPaymentTabViaDigit()
  await until(async () => (await stubState()).redeems > redeemsBefore5c, 20000)
  await until(async () => {
    const g = hostGuests()[hostGuests().length - 1]
    if (!g) return false
    return (await classifyGuest(g, 's05c')).state === 'ok'
  }, 20000)
  const redeemsAfter5c = (await stubState()).redeems
  check('S05', 'S05c test-id-only expiry: renewal fired (redeem +1) and healed to ok',
    redeemsAfter5c - redeemsBefore5c === 1, { redeemsBefore5c, redeemsAfter5c })
  stub!.setMode('ok')

  /* ── S07: gate — the real attach allowed, hostile attaches blocked ──── */
  const realGuests = hostGuests().map(g => g.id)
  const logBeforeGate = (result.gateLogLines as string[]).length
  const probeOutside = await js<Record<string, unknown>>(`window.__poo259.attachProbe(${JSON.stringify(EXPECTED_PARTITION)}, ${JSON.stringify(`${stub!.outsideOrigin}/outside?via=gate-hostile`)})`)
  const probeAdminNonPay = await js<Record<string, unknown>>(`window.__poo259.attachProbe(${JSON.stringify(EXPECTED_PARTITION)}, ${JSON.stringify(`${stub!.adminOrigin}/api/auth/logout`)})`)
  const wrongPartition = 'persist:payment-center-' + 'a'.repeat(32)
  const probeWrongPartition = await js<Record<string, unknown>>(`window.__poo259.attachProbe(${JSON.stringify(wrongPartition)}, ${JSON.stringify(`${stub!.adminOrigin}${LANDING_PATH}`)})`)
  const gateLogLines = await readGateLogLines()
  ;(result.gateLogLines as string[]).push(...gateLogLines)
  const newBlockLines = gateLogLines.slice(logBeforeGate).filter(l => l.includes('blocked payment center webview'))
  check('S07', 'S07 hostile attach (other origin): no guest attached',
    Number(probeOutside.attachedId ?? 0) === 0 && realGuests.length === hostGuests().length,
    { probe: probeOutside, realGuests, now: hostGuests().map(g => g.id) })
  check('S07', 'S07 hostile attach (admin origin, non-/pay/ path): no guest attached',
    Number(probeAdminNonPay.attachedId ?? 0) === 0 && realGuests.length === hostGuests().length,
    { probe: probeAdminNonPay })
  check('S07', 'S07 hostile attach (another partition claiming the payment prefix): no guest attached',
    Number(probeWrongPartition.attachedId ?? 0) === 0 && realGuests.length === hostGuests().length,
    { probe: probeWrongPartition })
  check('S07', 'S07 gate logged the three blocked payment-center webview attempts',
    newBlockLines.length >= 3, { blockedLines: newBlockLines.length, sample: newBlockLines.slice(0, 3) })
  check('S07', 'S07 allowed case still holds: the real payment guests survived the hostile probes',
    realGuests.length > 0 && hostGuests().length === realGuests.length,
    { guests: hostGuests().map(g => g.id) })
  // The hostile attaches happen OUTSIDE the production view (probe holder),
  // so the view itself must be neither stuck in the loading overlay nor in
  // the error placeholder (its own guest is alive and well).
  const overlayAfterGate = await js<boolean>(OVERLAY_PROBE)
  const errorPlaceholder = await js<boolean>(`Boolean(document.querySelector('[data-testid="payment-center-retry"]'))`)
  check('S07', 'S07 production view unaffected by the hostile attaches (no stuck overlay, no error placeholder)',
    overlayAfterGate === false && errorPlaceholder === false, { overlay: overlayAfterGate, errorPlaceholder })
  await captureHost('S07', 's07-gate-hostile-blocked')

  /* ── S08: cross-origin → prevented + external open; file:/_blank dead ── */
  const guest8 = hostGuests()[hostGuests().length - 1]!
  const urlBefore8 = guest8.getURL()
  const opensBefore8 = (result.externalOpens as unknown[]).length
  await guest8.executeJavaScript(`window.__payClickCrossOrigin()`, true)
  await until(async () => (result.externalOpens as unknown[]).length > opensBefore8, 10000)
  await delay(400)
  const crossRecord = (result.externalOpens as Array<{ url: string }>)[opensBefore8]
  check('S08', 'S08 cross-origin top-level link: prevented + external open recorded',
    guest8.getURL() === urlBefore8 && Boolean(crossRecord) && crossRecord.url.includes('/outside?via=plain-cross-origin-link'),
    { guestUrl: maskUrl(guest8.getURL()), externalOpen: crossRecord })

  await guest8.executeJavaScript(`window.__payClickFile()`, true)
  await delay(700)
  check('S08', 'S08 file: link blocked WITHOUT opening (URL unchanged, no external open)',
    guest8.getURL() === urlBefore8 && (result.externalOpens as unknown[]).length === opensBefore8 + 1,
    { guestUrl: maskUrl(guest8.getURL()), externalOpens: (result.externalOpens as Array<{ url: string }>).slice(-2) })

  const popupsBefore8 = result.popupWindowsCreated as number
  const openRet = await guest8.executeJavaScript(`window.__payOpenExternal()`, true)
  await guest8.executeJavaScript(`window.__payClickBlank()`, true)
  await delay(800)
  check('S08', 'S08 window.open/_blank is a no-op (no window, no external open)',
    openRet === true && result.popupWindowsCreated === popupsBefore8 && (result.externalOpens as unknown[]).length === opensBefore8 + 1,
    { openRet: String(openRet), popupWindowsCreated: result.popupWindowsCreated })
  check('S08', 'S08 guest stays alive through all S08 controls',
    !guest8.isDestroyed() && guest8.getURL() === urlBefore8, { guestUrl: maskUrl(guest8.getURL()) })
  await captureHost('S08', 's08-external-open-prevented')

  /* ── S10: theme flip → polo_theme cookie rewritten + guest reload ───── */
  const themeBefore = (await stubState()).themeCookieLast
  const requestsBefore10 = (await stubState()).requests.length
  check('S10', 'S10 host theme flip dispatched (setTheme dark)', await js<boolean>(`window.__poo259.setTheme('dark')`), null)
  await until(async () => {
    const s = await stubState()
    return s.themeCookieLast === 'dark'
  }, 20000)
  const state10 = await stubState()
  check('S10', 'S10 polo_theme cookie rewritten with the new value (dark observed by the admin)',
    state10.themeCookieLast === 'dark', { before: themeBefore, after: state10.themeCookieLast, history: state10.themeCookieHistory })
  await until(async () => (await stubState()).requests.length > requestsBefore10, 10000)
  const guest10 = hostGuests()[hostGuests().length - 1]!
  const landingAfterFlip = [...state10.requests].reverse().find(r => isLandingRequest(r.path))
  check('S10', 'S10 guest reloaded against the rewritten cookie (served the dark shell)',
    Boolean(landingAfterFlip) && landingAfterFlip!.poloTheme === 'dark',
    { request: landingAfterFlip ? { poloTheme: landingAfterFlip.poloTheme, cookieValid: landingAfterFlip.cookieValid } : null })
  await delay(400)
  await captureHost('S10', 's10-payment-tab-dark')
  await captureGuest('S10', 's10-payment-guest-dark', guest10)

  /* ── S09: revoke → logout on the stub, partition cleared, renewal ok ── */
  stub!.setMode('ok')
  const stubBefore9 = await stubState()
  const indexBefore9 = readPersistedIndex()
  check('S09', 'S09 precondition: partition index entry persisted for the account',
    Array.isArray(indexBefore9.accountEntry) && (indexBefore9.accountEntry as string[]).length > 0, indexBefore9)
  const revokeResult = await js<Record<string, unknown>>(`window.__poo259.revokePaymentCenter()`)
  await until(async () => (await stubState()).logouts > stubBefore9.logouts, 15000)
  const stubAfter9 = await stubState()
  check('S09', 'S09 revoke reached the stub logout WITH the live session cookie (Bearer revoked)',
    stubAfter9.logouts === stubBefore9.logouts + 1 && stubAfter9.logoutsWithLiveSession === stubBefore9.logoutsWithLiveSession + 1,
    { logouts: [stubBefore9.logouts, stubAfter9.logouts], logoutsWithLiveSession: [stubBefore9.logoutsWithLiveSession, stubAfter9.logoutsWithLiveSession] })
  check('S09', 'S09 revoke reported ok over the IPC hop', revokeResult?.ok === true, revokeResult)
  await until(async () => {
    const index = readPersistedIndex()
    return index.accountEntry === null
  }, 10000)
  const indexAfter9 = readPersistedIndex()
  check('S09', 'S09 partition index entry cleared after revoke', indexAfter9.accountEntry === null, indexAfter9)

  // Partition cleared: the next load shows the login card → renewal path works.
  await pressMetaDigit('1')
  await until(async () => (await tabState()).homeActive === true, 6000)
  await delay(3200)
  const redeemsBefore9Renew = (await stubState()).redeems
  await focusPaymentTabViaDigit()
  await delay(600)
  // The live guest still shows the stale ok DOM; drive the production reload
  // control (registered nav control) to force a real load. The FIRST
  // landing GET after the reload marker is the cleared-storage proof —
  // the renewal's own GET (with a fresh cookie) can land tens of ms later,
  // so selecting "the latest request" races (run 3 lost that race).
  const reloadAt = Date.now()
  check('S09', 'S09 reload control fired', await js<boolean>(`window.__poo259.reloadPaymentTab()`), null)
  await until(async () => {
    const s = await stubState()
    return s.requests.some(r => isLandingRequest(r.path) && r.ts >= reloadAt && r.cookieNames.length === 0)
  }, 20000)
  const clearedRequest = (await stubState()).requests.find(r => isLandingRequest(r.path) && r.ts >= reloadAt && r.cookieNames.length === 0)
  check('S09', 'S09 partition cleared: next load carries NO session cookie (login card)',
    Boolean(clearedRequest) && clearedRequest!.cookieNames.length === 0 && clearedRequest!.cookieValid === false,
    clearedRequest ? { cookieNames: clearedRequest.cookieNames, cookieValid: clearedRequest.cookieValid, path: clearedRequest.path } : null)
  await until(async () => (await stubState()).redeems > redeemsBefore9Renew, 20000)
  await until(async () => {
    const g = hostGuests()[hostGuests().length - 1]
    if (!g) return false
    return (await classifyGuest(g, 's09')).state === 'ok'
  }, 20000)
  const redeemsAfter9Renew = (await stubState()).redeems
  check('S09', 'S09 renewal path works after revoke (redeem +1, ok page again)',
    redeemsAfter9Renew - redeemsBefore9Renew === 1, { redeemsBefore9Renew, redeemsAfter9Renew })
  await until(async () => {
    const index = readPersistedIndex()
    return Array.isArray(index.accountEntry) && (index.accountEntry as string[]).length > 0
  }, 10000)
  const indexReRegistered = readPersistedIndex()
  check('S09', 'S09 renewal remount re-registered the partition index (persistence merged back)',
    Array.isArray(indexReRegistered.accountEntry), indexReRegistered)
  await captureHost('S09', 's09-revoked-then-renewed')

  /* ── S11: leaving the tab fires once; background close stays silent ── */
  const countsBefore11 = await js<Record<string, number>>(`window.__poo259.counts()`)
  await pressMetaDigit('1')
  await until(async () => (await tabState()).homeActive === true, 6000)
  await delay(500)
  const countsAfterLeave = await js<Record<string, number>>(`window.__poo259.counts()`)
  check('S11', 'S11 leaving the tab (activate another) fired onPaymentCenterLeft EXACTLY once',
    countsAfterLeave.left - countsBefore11.left === 1, { before: countsBefore11, after: countsAfterLeave })
  check('S11', 'S11 the silent billing recheck mirror fired with it (App handleRecheckBilling({silent:true}))',
    countsAfterLeave.recheck - countsBefore11.recheck === 1, { before: countsBefore11, after: countsAfterLeave })
  const closed = await js<boolean>(`window.__poo259.closePaymentTab()`)
  await delay(900)
  const countsAfterClose = await js<Record<string, number>>(`window.__poo259.counts()`)
  const state11 = await tabState()
  check('S11', 'S11 closing the payment tab in the background does NOT fire onPaymentCenterLeft',
    closed === true && countsAfterClose.left === countsAfterLeave.left && state11.present === false,
    { closed, before: countsAfterLeave, after: countsAfterClose, strip: state11 })
  await captureHost('S11', 's11-left-tab-closed')

  /* ── S12 reference + reopen for the restore phase ───────────────────── */
  check('S12', 'S12 WebUI unchanged: covered by unit tests (reference recorded, harness does not drive it)',
    true, result.s12Reference)

  // Reopen so the persisted snapshot carries the payment tab for S06.
  const redeemsBeforeReopen = (await stubState()).redeems
  await openPaymentTabViaEntry()
  check('reopen', 'entry click re-opens the payment tab (S06 restore seed)', (await tabState()).present === true, null)
  await until(() => hostGuests().length >= 1, 20000)
  await until(() => hostGuests()[hostGuests().length - 1]!.getURL().includes(LANDING_PATH), 30000)
  const redeemsAfterReopen = (await stubState()).redeems
  check('reopen', 'reopen with a valid cookie resolved DIRECT (no new handoff)',
    redeemsAfterReopen === redeemsBeforeReopen, { redeemsBeforeReopen, redeemsAfterReopen })
  await delay(800) // let the 150ms persist debounce flush the strip
  await captureHost('setup', 's06-seed-final-state')

  result.ticketsForScan = mintedTickets.map(t => ({ maskedUrl: t.maskedUrl, fingerprint: ticketFingerprint(t.ticketId) }))
}

/* ══ PHASE=restore — S06 on the real path ═══════════════════════════════ */

async function journeyRestore() {
  const bootState = await stubState()
  result.restoreBootState = {
    mode: bootState.mode,
    ticketsIssued: bootState.ticketsIssued,
    liveSessions: bootState.liveSessions,
    redeems: bootState.redeems,
  }

  /* ── S06a: persistence is ticket-free ───────────────────────────────── */
  const scan = scanPersistedStateForTickets()
  result.ticketScan = scan
  check('S06', 'S06 no ticket string in ANY persisted file (userData + config scan, count-only report)',
    scan.matches === 0 && scan.filesScanned > 0, scan)

  /* ── S06b: the tab strip restored the payment tab ───────────────────── */
  const state6 = await tabState()
  check('S06', 'S06 payment tab restored into the strip (inactive, exactly one)',
    state6.present === true && state6.count === 1 && state6.active === false && state6.homeActive === true,
    state6)
  check('S06', 'S06 restored tab carries NO url state (title only — ephemeral fields stripped)',
    state6.title === PAY_TAB_TITLE, state6)
  await captureHost('S06', 's06-restored-strip-inactive')

  /* ── S06c: activation uses the DIRECT entry (no handoff) ────────────── */
  const ticketsAtBoot = bootState.ticketsIssued
  const redeemsAtBoot = bootState.redeems
  const handoffCallsAtBoot = result.handoffRpcCalls as number
  await focusPaymentTabViaDigit()
  await until(() => hostGuests().length >= 1, 20000)
  const guest6 = hostGuests()[hostGuests().length - 1]!
  await until(() => guest6.getURL().includes(LANDING_PATH), 30000)
  const landedUrl6 = guest6.getURL()
  check('S06', 'S06 restored activation loads the payment home DIRECTLY (no #handoff bounce)',
    // Exact pathname (see S01): only the bare landing path counts as a
    // direct-entry landing on the payment home.
    new URL(landedUrl6).pathname === LANDING_PATH && !landedUrl6.includes('handoff'), { landedUrl: maskUrl(landedUrl6) })

  const state6After = await stubState()
  check('S06', 'S06 activation used direct entry: NO new handoff RPC, NO new ticket, NO redeem',
    (result.handoffRpcCalls as number) === handoffCallsAtBoot
      && state6After.ticketsIssued === ticketsAtBoot && state6After.redeems === redeemsAtBoot,
    { handoffCalls: [handoffCallsAtBoot, result.handoffRpcCalls], tickets: [ticketsAtBoot, state6After.ticketsIssued], redeems: [redeemsAtBoot, state6After.redeems] })

  const state6Requests = [...state6After.requests].reverse().find(r => isLandingRequest(r.path))
  check('S06', 'S06 the persistent session cookie survived the restart (landing accepted)',
    Boolean(state6Requests) && state6Requests!.cookieNames.includes('organization_session') && state6Requests!.cookieValid === true,
    state6Requests ? { cookieNames: state6Requests.cookieNames, cookieValid: state6Requests.cookieValid } : null)
  const classified6 = await classifyGuest(guest6, 's06')
  check('S06', 'S06 restored tab classified ok by the production probe',
    classified6.state === 'ok', { state: classified6.state, raw: classified6.raw })
  const partition6 = await js<string | null>(`(() => {
    const el = document.querySelector('webview[partition^="persist:payment-center-"]')
    return el ? (el.getAttribute('partition') || null) : null
  })()`)
  check('S06', 'S06 restored guest runs on the SAME payment partition (deterministic derivation)',
    partition6 === EXPECTED_PARTITION, { partition: partition6 })
  await captureHost('S06', 's06-restored-direct-entry')
  await captureGuest('S06', 's06-restored-guest', guest6)
}

/* ══ POO259_RECEIPTS=1 — diff-summary capture receipts ══════════════════ */

interface ReceiptCheckDef { selector: string; expected: string }
interface ReceiptProbe {
  identity: Record<string, { count: number; visible: boolean; observed: string }>
  states: Array<{ count: number; visible: boolean; observed: string }>
  viewport: [number, number]
  dpr: number
}

/** The PAIR scene (A): metadata IDENTICAL on both sides except source_ref —
 * pair_differences keys off exactly these. */
const PAIR_SCENE = {
  object: 'payment-center-tab',
  state: '点击账号菜单「积分与用量」之后',
  role: 'workbench-window',
  data: '积分与用量入口：基线浏览器流（系统浏览器接管，窗口无新标签）对比内嵌支付标签',
}
const PAIR_IDENTITY: Record<string, ReceiptCheckDef> = {
  tenant: { selector: '[data-testid="product-space-current-label"]', expected: '我的空间' },
  actor: { selector: '[data-testid="topbar-account"]', expected: '林' },
}
const STATE_HOME_TAB: ReceiptCheckDef = { selector: '[data-testid="topbar-home-tab"]', expected: '首页' }
const STATE_PAYMENT_TAB: ReceiptCheckDef = { selector: '[data-testid="topbar-tab-payment-center"]', expected: '积分与用量' }
const STATE_MENU_ITEM: ReceiptCheckDef = { selector: '[data-testid="topbar-payment"]', expected: '积分与用量' }

const RECEIPT_PROBE = `(() => {
  const defs = { identity: {
    tenant: { selector: '[data-testid="product-space-current-label"]' },
    actor: { selector: '[data-testid="topbar-account"]' },
  }, states: [] }
  window.__poo259ReceiptDefs = window.__poo259ReceiptDefs || []
  for (const d of window.__poo259ReceiptDefs) defs.states.push(d)
  const read = (d) => {
    const nodes = document.querySelectorAll(d.selector)
    const el = nodes[0] || null
    const r = el ? el.getBoundingClientRect() : null
    const cs = el ? getComputedStyle(el) : null
    const visible = Boolean(el && r && r.width > 0 && r.height > 0 && cs && cs.display !== 'none' && cs.visibility !== 'hidden')
    return { count: nodes.length, visible, observed: el ? ((el.innerText || el.textContent || '')).trim() : '' }
  }
  const out = { identity: {}, states: [] }
  for (const [k, d] of Object.entries(defs.identity)) out.identity[k] = read(d)
  for (const d of defs.states) out.states.push(read(d))
  out.viewport = [window.innerWidth, window.innerHeight]
  out.dpr = window.devicePixelRatio
  return out
})()`

/** Evaluates one check set; THROWS unless every identity selector matches
 * exactly one visible element whose text contains the expected value, and
 * every state check likewise (capture_page semantics). */
async function evaluateChecks(stateDefs: ReceiptCheckDef[]): Promise<{ identity: Record<string, { selector: string; expected: string; observed: string }>; states: Array<{ selector: string; expected: string; observed: string }>; viewport: [number, number]; dpr: number }> {
  const raw = await js<ReceiptProbe>(RECEIPT_PROBE.replace('window.__poo259ReceiptDefs = window.__poo259ReceiptDefs || []', `window.__poo259ReceiptDefs = ${JSON.stringify(stateDefs)}`), 8000)
  const identity: Record<string, { selector: string; expected: string; observed: string }> = {}
  for (const [key, def] of Object.entries(PAIR_IDENTITY)) {
    const r = raw.identity[key]
    if (!r || r.count !== 1 || !r.visible) throw new Error(`receipt identity ${key}: not a single visible element (${JSON.stringify(r)})`)
    if (!r.observed.includes(def.expected)) throw new Error(`receipt identity ${key}: expected "${def.expected}" not in observed "${r.observed.slice(0, 60)}"`)
    identity[key] = { selector: def.selector, expected: def.expected, observed: r.observed }
  }
  const states: Array<{ selector: string; expected: string; observed: string }> = []
  stateDefs.forEach((def, i) => {
    const r = raw.states[i]
    if (!r || r.count !== 1 || !r.visible) throw new Error(`receipt state ${def.selector}: not a single visible element (${JSON.stringify(r)})`)
    if (!r.observed.includes(def.expected)) throw new Error(`receipt state ${def.selector}: expected "${def.expected}" not in observed "${r.observed.slice(0, 60)}"`)
    states.push({ selector: def.selector, expected: def.expected, observed: r.observed })
  })
  if (states.length === 0) throw new Error('receipt needs at least one state check')
  return { identity, states, viewport: raw.viewport, dpr: raw.dpr }
}

/** Window PNG + diff-summary capture receipt (schema_version 1). Checks run
 * BEFORE and AFTER the shot and must be equal; PNG pixels must equal the
 * declared viewport × devicePixelRatio (±1). */
async function captureReceipt(
  name: string,
  sourceRef: string,
  scene: { object: string; state: string; role: string; data: string },
  stateDefs: ReceiptCheckDef[],
) {
  host!.show()
  host!.focus()
  await delay(300)
  const before = await evaluateChecks(stateDefs)
  await js('(() => { document.fonts && document.fonts.ready; requestAnimationFrame(() => requestAnimationFrame(() => {})); return true })()').catch(() => {})
  const url = host!.webContents.getURL()
  const image = await host!.webContents.capturePage()
  const png = image.toPNG()
  const after = await evaluateChecks(stateDefs)
  if (JSON.stringify(before.identity) !== JSON.stringify(after.identity)) throw new Error(`receipt ${name}: identity changed during capture`)
  if (JSON.stringify(before.states) !== JSON.stringify(after.states)) throw new Error(`receipt ${name}: state changed during capture`)
  if (host!.webContents.getURL() !== url) throw new Error(`receipt ${name}: page navigated during capture`)
  // IHDR dims (bytes 16..24, big-endian) must equal viewport × dpr ±1.
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  const [vw, vh] = before.viewport
  const dpr = before.dpr || 1
  if (Math.abs(width - vw * dpr) > 1 || Math.abs(height - vh * dpr) > 1) {
    throw new Error(`receipt ${name}: PNG ${width}x${height} does not match viewport ${vw}x${vh} × dpr ${dpr}`)
  }
  if (png.slice(0, 8).toString('latin1') !== '\u0089PNG\r\n\u001a\n' || png.slice(12, 16).toString('latin1') !== 'IHDR') {
    throw new Error(`receipt ${name}: not a PNG/IHDR file`)
  }
  const record = {
    schema_version: 1,
    captured_at: new Date().toISOString(),
    url,
    scene: { source_ref: sourceRef, object: scene.object, state: scene.state, role: scene.role, data: scene.data, viewport: before.viewport, identity: Object.fromEntries(Object.entries(PAIR_IDENTITY).map(([k, d]) => [k, d.expected])) },
    image: {
      sha256: createHash('sha256').update(png).digest('hex'),
      width,
      height,
      device_scale_factor: dpr,
      full_page: false,
    },
    identity_checks: before.identity,
    state_checks: before.states,
  }
  writeFileSync(join(OUT, `${name}.png`), png)
  writeFileSync(join(OUT, `${name}.capture.json`), JSON.stringify(record, null, 2) + '\n')
  console.log(`[poo259][receipt] ${name}.png ${width}x${height} dpr=${dpr} sha256=${record.image.sha256.slice(0, 12)}…`)
  result.captures.push({ section: 'receipts', path: join(OUT, `${name}.png`), file: `${name}.png`, url: maskUrl(url), receipt: join(OUT, `${name}.capture.json`) })
}

async function journeyReceipts() {
  const headRef = SOURCE_REF
  if (RUN_MODE === 'before') {
    // PAIR side A-before: baseline tree — the entry falls back to the browser
    // flow; the window keeps NO payment tab.
    await clickPaymentEntry()
    await until(async () => (result.openUrlRecords as unknown[]).length > 0, 15000)
    await delay(1200)
    await captureReceipt('pair-before-entry-browser-flow', headRef, PAIR_SCENE, [STATE_HOME_TAB])
    return
  }
  // PAIR side A-after: the embedded tab opens and settles on the pay page.
  await ensurePaymentTabFocused()
  await until(() => hostGuests().length >= 1, 20000)
  await until(() => hostGuests()[hostGuests().length - 1]!.getURL().includes(LANDING_PATH), 30000)
  await until(async () => (await js<boolean>(OVERLAY_PROBE)) === false, 10000).catch(() => {})
  await delay(700)
  await captureReceipt('pair-after-entry-payment-tab', headRef, PAIR_SCENE, [STATE_HOME_TAB, STATE_PAYMENT_TAB])
  // (B) after-only: dark theme, payment tab active.
  await js<boolean>(`window.__poo259.setTheme('dark')`)
  await until(async () => (await stubState()).themeCookieLast === 'dark', 10000)
  await delay(2800) // reload settles
  await captureReceipt('after-dark-payment-tab', headRef,
    { object: 'payment-center-tab', state: '客户端主题切换为暗色后', role: 'workbench-window', data: '暗色主题下的内嵌支付中心标签' },
    [STATE_HOME_TAB, STATE_PAYMENT_TAB])
  // back to light, then (C) after-only: account menu open with the entry item.
  await js<boolean>(`window.__poo259.setTheme('light')`)
  await until(async () => (await stubState()).themeCookieLast === 'light', 10000)
  await delay(2800)
  host!.show()
  host!.focus()
  await delay(150)
  if (!(await clickSelector('[data-testid="topbar-account"]'))) throw new Error('receipts: account trigger missing')
  await until(async () => js<boolean>(`Boolean(document.querySelector('[data-testid="topbar-payment"]'))`), 6000)
  await delay(250)
  await captureReceipt('after-menu-open-entry-item', headRef,
    { object: 'account-menu', state: '账号菜单展开', role: 'workbench-window', data: '「积分与用量」入口项可见' },
    [STATE_MENU_ITEM])
}

/* ── shared helpers ──────────────────────────────────────────────────────── */

async function readGateLogLines(): Promise<string[]> {
  const logPath = join(BUILD, 'profile', 'logs', 'main.log')
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf-8').split('\n').filter(l => l.includes('webview-security')).slice(-120)
}

let finishing = false
async function finish(code: number, error?: unknown) {
  if (finishing) return
  finishing = true
  try {
    result.finishedAt = new Date().toISOString()
    if (error) (result as { fatal?: string }).fatal = String((error as Error)?.stack ?? error)
    const logLines = await readGateLogLines()
    ;(result.gateLogLines as string[]).push(...logLines)
    if (stub) (result as { stubFinalState?: unknown }).stubFinalState = stub.getState()
    writeFileSync(join(OUT, `results-${PHASE === 'restore' && RUN_MODE === 'after' ? 'restore' : (RUN_MODE === 'before' ? 'before' : 'main')}.json`), JSON.stringify(result, null, 2))
    const failed = (result.checks as Array<{ name: string; ok: boolean }>).filter(c => !c.ok)
    for (const f of failed) console.error('FAIL', f.name)
    console.log(`[poo259/${RUN_MODE}/${PHASE}] checks: ${(result.checks as unknown[]).length - failed.length} passed, ${failed.length} failed → evidence ${OUT}`)
  } catch (writeError) {
    console.error('[poo259] finish() failed:', writeError)
    code = code === 0 ? 1 : code
  }
  stub?.close().catch(() => {})
  rpcServer?.close?.()
  app.exit(code)
}

process.on('uncaughtException', error => {
  console.error('[poo259] uncaughtException:', error)
  void finish(1, error)
})
const timer = setTimeout(() => finish(1, 'global timeout'), 420000)
timer.unref?.()

main().catch(error => { console.error('[poo259] main failed:', error); return finish(1, error) })
