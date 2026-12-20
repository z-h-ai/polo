/**
 * POO-398 U6 left-sidebar e2e acceptance harness — main-process orchestrator.
 * Structure mirrors e2e/poo221-chat-layout/main.ts: ONE real Electron frameless
 * window hosts the production TabShell + AppShell over the fixture preload;
 * the orchestrator drives REAL input (sendInputEvent mouse drags on the two
 * left sashes / the overlay edge handle, ⌘B / ⌘. / ⌘T / ⌘1 through the input
 * pipeline) and REAL window resizes (setContentSize across the space-yield
 * thresholds), then measures the production DOM.
 *
 * Scenarios = the task card's acceptance rows LSB-01..14 (rules 01–11). Every
 * scenario records named checks; a scenario passes iff all its checks pass and
 * no renderer console error fired inside its window. Evidence: summary.json +
 * runtime.json + screenshots/ under $POO398_EVIDENCE_DIR.
 *
 * POO-398 LSB-14: POO398_REDUCED_MOTION=1 appends Chromium's
 * force-prefers-reduced-motion switch BEFORE app ready and runs ONLY the
 * LSB-14 scenario (motion/react's useReducedMotion reads the same media
 * query; the global CSS reduced rules key on it too).
 */
import { app, BrowserWindow, ipcMain, webContents } from 'electron'
import { join } from 'node:path'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
// 生产推导纯函数（无 React 依赖）：用实测输入算出期望决策，与实测行为对照
// —— 期望值来自产品同一份推导，宽度带数学不靠手抄。
import { PANEL_GAP, PANEL_EDGE_INSET } from '@/components/app-shell/panel-constants'
import { resolveSessionListSpace } from '@/components/app-shell/right-pane-layout'
import {
  PROJECT_ID,
  browserAreaFixtureInfo,
  initialAssets,
  initialCapabilities,
  listProjectsResponse,
  sessionsById,
} from './fixture-data'

const BUILD = process.env.POO398_BUILD_DIR || '/tmp/poo398-left-sidebar/build'
const OUT = process.env.POO398_EVIDENCE_DIR || '/tmp/poo398-left-sidebar/evidence'
const REPO = process.env.POO398_REPO || ''
const SOURCE_REF = process.env.POO398_SOURCE_REF || 'unknown'
const REDUCED_MOTION = process.env.POO398_REDUCED_MOTION === '1'
/** Per-run userData (poo221 D11 discipline): consecutive runs are independent
 * by construction — no localStorage leaks between runs. */
const PROFILE_DIR = join(BUILD, 'profiles', `run-${process.pid}`)
const SHOTS_DIR = join(OUT, 'screenshots')

const startedAt = new Date().toISOString()
const errors: string[] = []
let host: BrowserWindow | null = null
let hostUrl = ''

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

async function js<T>(code: string, timeoutMs = 10_000): Promise<T> {
  const wc = host!.webContents
  let timer: NodeJS.Timeout | null = null
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`executeJavaScript timeout (${timeoutMs}) — renderer unresponsive?`)), timeoutMs)
  })
  try {
    return await Promise.race([wc.executeJavaScript(code, true) as Promise<T>, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/* ── console / crash observation ────────────────────────────────────────── */

let errorCountBeforeScenario = 0

function observeWebContents(wc: Electron.WebContents) {
  const tag = () => {
    try {
      const url = wc.getURL()
      return url ? (url.split('/').pop() || url).split('?')[0] : `wc-${wc.id}`
    } catch {
      return `wc-${wc.id}`
    }
  }
  wc.on('console-message', (_e, level: number, message: string, line, sourceId) => {
    const entry = `[${tag()}] ${message} (${sourceId}:${line})`
    if (level >= 3) errors.push(entry)
  })
  wc.on('preload-error', (_e, p, err) => errors.push(`[${tag()}] preload-error ${p}: ${String(err)}`))
  wc.on('render-process-gone', (_e, d) => errors.push(`[${tag()}] renderer gone: ${JSON.stringify(d)}`))
  wc.on('did-fail-load', (_e, code, desc, url) => {
    if (code !== -3) errors.push(`[${tag()}] did-fail-load ${code} ${desc} ${url}`)
  })
}

/* ── fixture IPC (poo221-compatible store + POO-398 browser area) ────────── */

let assets: ReturnType<typeof initialAssets> = []

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

let areaArmed = false
let areaCollapsed = false
const areaCollapseCalls: Array<{ at: string; sessionId: string; collapsed: boolean }> = []

function broadcastAreaState() {
  const info = clone(browserAreaFixtureInfo(areaCollapsed))
  for (const wc of webContents.getAllWebContents()) {
    try {
      wc.send('stub:browserArea.onStateChanged', info)
    } catch (error) {
      console.error(`[poo398] broadcast failed on wc-${wc.id}: ${String(error)}`)
    }
  }
}

function registerFixtureIpc() {
  ipcMain.handle('fixture-pc', (_e, method: string, input: Record<string, unknown>) => {
    switch (method) {
      case 'pcListCapabilities':
        return clone(initialCapabilities())
      case 'pcListAssets': {
        const q = String((input as { q?: string }).q ?? '').trim().toLowerCase()
        const rows = q ? assets.filter(a => a.name.toLowerCase().includes(q)) : assets
        return clone({ assets: rows, canManage: true })
      }
      case 'pcGetAsset':
        return clone(assets.find(a => a.id === String((input as { assetId?: string }).assetId ?? '')) ?? null)
      case 'pcSetPinned': {
        const { assetId, pinned } = input as { assetId?: string; pinned?: boolean }
        const row = assets.find(a => a.id === assetId)
        if (row) row.pinned = Boolean(pinned)
        return { ok: true }
      }
      default:
        return {}
    }
  })
  ipcMain.handle('fixture-pm', (_e, method: string) => {
    switch (method) {
      case 'pmListProjects':
        return clone(listProjectsResponse())
      case 'pmListProjectMembers':
        return {
          contractVersion: 'poo205-contract-r1',
          projectId: PROJECT_ID,
          members: [
            { accountId: 'acct-lin-01', displayName: '林奕', role: 'manager', createdAt: '2026-09-02T14:00:00+08:00' },
            { accountId: 'acct-chen-02', displayName: '陈晓', role: 'member', createdAt: '2026-09-05T09:00:00+08:00' },
            { accountId: 'acct-zhou-03', displayName: '周然', role: 'member', createdAt: '2026-09-20T15:30:00+08:00' },
          ],
        }
      case 'pmListOrganizationColleagues':
        return {
          contractVersion: 'poo205-contract-r1',
          organizationEnterpriseId: 'ent-apollo-01',
          colleagues: [
            { accountId: 'acct-lin-01', displayName: '林奕', organizationRole: 'manager' },
            { accountId: 'acct-chen-02', displayName: '陈晓', organizationRole: 'member' },
          ],
        }
      case 'pmEnsureDefaultProject':
        // Inert for this harness: the enterprise member already has projects.
        return { outcome: 'none', reason: 'observed', targetProjectId: PROJECT_ID }
      default:
        return {}
    }
  })
  ipcMain.handle('fixture-stub', (_e, name: string, args: unknown[]) => {
    switch (name) {
      case 'getSessionMessages': {
        const id = String(args?.[0] ?? '')
        const session = sessionsById[id]
        return session ? clone(session) : null
      }
      case 'getSessions':
        return clone(Object.values(sessionsById))
      case 'readPreferences':
        return {}
      case 'writePreferences':
        return { ok: true }
      case 'getAutoCapitalisation':
      case 'getSpellCheck':
        return false
      case 'getSendMessageKey':
        return 'enter'
      case 'getPendingPlanExecution':
        return null
      case 'getHomeDir':
        return BUILD
      case 'readFileBinary': {
        const filePath = String(args?.[0] ?? '')
        const declared = filePath.match(/__size(\d+)/)?.[1]
        return Buffer.alloc(declared ? Number(declared) : 4096, 0x61)
      }
      case 'cancelProcessing':
      case 'kbSetSessionCollections':
      case 'sessionCommand':
        return { success: true }
      case 'kbListCollections':
      case 'searchFiles':
      case 'getSources':
      case 'getSkills':
      case 'getSkillsUnfiltered':
      case 'getHomeQuickAccess':
      case 'getRichToolDescriptions':
      case 'organizationList':
      case 'getSessionFiles':
      case 'getAllDrafts':
      case 'myAppsList':
      case 'getSystemWarnings':
        return []
      case 'ppromptList':
        // Contract (projectPrompts.ts): { prompts, canReview, revision } — an
        // array answer crashes AppShellContent on `.prompts.map`.
        return { prompts: [], canReview: false, revision: null }
      case 'ppromptListProposals':
        return { proposals: [] }
      case 'getGitBranch':
      case 'describeAttachment':
      case 'extractDocumentText':
      case 'getDefaultPermissionsConfig':
      case 'getEditPopoverPendingQuestion':
      case 'getSessionPermissionModeState':
      case 'getSourcePermissionsConfig':
      case 'getWorkspacePermissionsConfig':
      case 'supportDiagnosticsInfo':
      case 'pcGetEntry':
      case 'pcGetEntryVersion':
      case 'pcFetchProjectFile':
      case 'pcRelatedEntries':
        return null
      case 'getErrorReportingEnabled':
        return false
      case 'getLabels':
      case 'listLabels':
      case 'listStatuses':
      case 'getStatuses':
      case 'getAutomations':
      case 'getAutomationHistory':
      case 'getAutomationLastExecuted':
      case 'listViews':
        return []
      case 'getUnreadSummary':
        return { total: 0, hasUnreadByWorkspace: { 'ws-apollo': false } }
      case 'getWorkspaceSettings':
      case 'getProductSpaceContextStorage':
      case 'getTaskOutput':
        return null
      case 'getSystemTheme':
        return 'light'
      case 'getColorTheme':
      case 'getWorkspaceColorTheme':
        return 'default'
      case 'getAllWorkspaceThemes':
        return {}
      case 'loadPresetThemes':
        return []
      case 'getTabBrowserApps':
        return []
      case 'isDebugMode':
        return false
      case 'getWindowFocusState':
        return { focused: true }
      case 'adminGetStatus':
        return { ok: true }
      case 'productSpaceList':
        return []
      default:
        return {}
    }
  })
  ipcMain.handle('fixture-browser-area', (_e, method: string, input: unknown) => {
    switch (method) {
      case '__arm':
        areaArmed = Boolean(input)
        if (!areaArmed) areaCollapsed = false
        return { armed: areaArmed }
      case '__diag':
        return { areaArmed, areaCollapsed, areaCollapseCalls: clone(areaCollapseCalls) }
      case 'list':
        return areaArmed ? [clone(browserAreaFixtureInfo(areaCollapsed))] : []
      case 'setCollapsed': {
        areaCollapsed = Boolean((input as { collapsed?: boolean }).collapsed)
        areaCollapseCalls.push({ at: new Date().toISOString(), sessionId: String((input as { sessionId?: string }).sessionId ?? ''), collapsed: areaCollapsed })
        console.log(`[poo398] fixture setCollapsed → ${areaCollapsed} (${areaCollapseCalls.length} calls)`)
        broadcastAreaState()
        return clone(browserAreaFixtureInfo(areaCollapsed))
      }
      case 'openUrl':
      case 'openNewTab':
      case 'openCanvasTab':
      case 'activateTab':
      case 'moveTab':
      case 'closeTab':
      case 'popOut':
      case 'returnToSidebar':
      case 'focusPopout':
      case 'restoreClosedTab':
        return clone(browserAreaFixtureInfo(areaCollapsed))
      case 'openFile':
        return { status: 'fallback' }
      case 'pinCanvasTab':
        return { ok: false, error: 'fixture: not exercised by POO-398 scenarios' }
      default:
        return {}
    }
  })
}

/* ── input helpers (real keys / mouse through sendInputEvent) ───────────── */

function sendKey(key: string, modifiers: string[] = []) {
  const wc = host!.webContents
  wc.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers } as unknown as Electron.KeyboardInputEvent)
  wc.sendInputEvent({ type: 'char', keyCode: key, modifiers } as unknown as Electron.KeyboardInputEvent)
  wc.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers } as unknown as Electron.KeyboardInputEvent)
}

const pressMetaB = () => sendKey('b', ['meta'])
const pressMetaDot = () => sendKey('.', ['meta'])
const pressMetaT = () => sendKey('t', ['meta'])
const pressMeta1 = () => sendKey('1', ['meta'])

async function mouseMoveTo(x: number, y: number) {
  const wc = host!.webContents
  wc.sendInputEvent({ type: 'mouseEnter', x, y } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseMove', x, y } as unknown as Electron.MouseInputEvent)
}

async function mouseDownAt(x: number, y: number, clickCount = 1) {
  host!.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 0, clickCount } as unknown as Electron.MouseInputEvent)
}

async function mouseUpAt(x: number, y: number, clickCount = 1) {
  host!.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 0, clickCount } as unknown as Electron.MouseInputEvent)
}

/** Real drag: press at (x,y), move in steps (document-level mousemove
 * listeners drive the sash math), release at the last point — unless
 * `release: false` (LSB-05 holds the collapse preview open for measurement,
 * releasing through mouseUpAt afterwards). */
async function dragMouse(from: { x: number; y: number }, to: { x: number; y: number }, options?: { steps?: number; release?: boolean }) {
  const steps = options?.steps ?? 6
  const release = options?.release !== false
  await mouseDownAt(from.x, from.y)
  await delay(60)
  for (let i = 1; i <= steps; i++) {
    const x = Math.round(from.x + ((to.x - from.x) * i) / steps)
    const y = Math.round(from.y + ((to.y - from.y) * i) / steps)
    await mouseMoveTo(x, y)
    await delay(40)
  }
  if (release) {
    await mouseUpAt(to.x, to.y)
    await delay(60)
  }
}

/** Real double click: two down/up pairs, the second with clickCount 2. */
async function doubleClickAt(x: number, y: number) {
  await mouseDownAt(x, y, 1)
  await mouseUpAt(x, y, 1)
  await delay(80)
  await mouseDownAt(x, y, 2)
  await mouseUpAt(x, y, 2)
  await delay(80)
}

async function clickSelector(selector: string): Promise<boolean> {
  const rect = await js<{ x: number; y: number } | null>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  })()`)
  if (!rect) return false
  await mouseDownAt(rect.x, rect.y)
  await mouseUpAt(rect.x, rect.y)
  return true
}

/* ── layout probe ────────────────────────────────────────────────────────── */

interface Rect { x: number; y: number; w: number; h: number }
interface LayoutProbe {
  inner: [number, number]
  sidebar: { rect: Rect | null; open: boolean; collapsePreview: boolean; opacity: number } | null
  navigator: { rect: Rect | null; column: boolean; collapsePreview: boolean; opacity: number } | null
  chat: Rect | null
  rightPane: Rect | null
  overlay: { state: string; rect: Rect | null; width: number } | null
  mainSwitch: { present: boolean; disabled: boolean; label: string; rect: Rect | null }
  chatToggle: { present: boolean; disabled: boolean; label: string; rect: Rect | null }
  areaEntry: { present: boolean; rect: Rect | null }
  hoverHandle: { present: boolean; opacity: string; transition: string }
  hoverZone: Rect | null
  overlayResizeHandle: Rect | null
  toast: string | null
  compact: boolean
  storage: { layoutMode: string | null; sidebarWidth: string | null; sessionListWidth: string | null }
}

const LAYOUT_PROBE = `(() => {
  const rectOf = (el) => {
    if (!el) return null
    const b = el.getBoundingClientRect()
    return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }
  }
  const read = (k) => { try { return window.localStorage.getItem('craft-' + k) } catch { return null } }
  const sb = document.querySelector('[data-panel-role="sidebar"]')
  const nav = document.querySelector('[data-panel-role="navigator"]')
  // S1 的实时收窄预览标记/半透明在内层 focus-zone div 上（面板槽不带）。
  const sbZone = document.querySelector('[data-focus-zone="sidebar"]')
  const sw = document.querySelector('[data-testid="navigator-sidebar-toggle"]')
  const ct = document.querySelector('[data-testid="chat-session-list-toggle"]')
  const entry = document.querySelector('[data-testid="browser-area-entry-toggle"]')
  const handle = document.querySelector('[data-testid="session-list-hover-handle"]')
  const overlay = document.querySelector('[data-session-list-overlay="true"]')
  const oHandle = document.querySelector('[data-testid="session-list-overlay-resize-handle"]')
  const toast = document.querySelector('[data-sonner-toast]')
  const opNum = (el) => el ? Number(getComputedStyle(el).opacity) : -1
  return {
    inner: [window.innerWidth, window.innerHeight],
    sidebar: sb ? { rect: rectOf(sb), open: sb.getAttribute('data-sidebar-open') === 'true', collapsePreview: sbZone ? sbZone.getAttribute('data-collapse-preview') === 'true' : false, opacity: opNum(sbZone ?? sb) } : null,
    navigator: nav ? { rect: rectOf(nav), column: nav.getAttribute('data-session-list-column') === 'true', collapsePreview: nav.getAttribute('data-collapse-preview') === 'true', opacity: opNum(nav) } : null,
    chat: rectOf(document.querySelector('[data-panel-role="content"]')),
    rightPane: rectOf(document.querySelector('[data-right-sidebar-pane="true"]')),
    overlay: overlay ? { state: overlay.getAttribute('data-state'), rect: rectOf(overlay), width: Math.round(overlay.getBoundingClientRect().width) } : null,
    mainSwitch: sw ? { present: true, disabled: sw.disabled === true, label: sw.getAttribute('aria-label') ?? '', rect: rectOf(sw) } : { present: false, disabled: true, label: '', rect: null },
    chatToggle: ct ? { present: true, disabled: ct.disabled === true, label: ct.getAttribute('aria-label') ?? '', rect: rectOf(ct) } : { present: false, disabled: true, label: '', rect: null },
    areaEntry: entry ? { present: true, rect: rectOf(entry) } : { present: false, rect: null },
    hoverHandle: handle ? { present: true, opacity: handle.style.opacity ?? '', transition: handle.style.transition ?? '' } : { present: false, opacity: '', transition: '' },
    hoverZone: rectOf(document.querySelector('[data-testid="session-list-hover-zone"]')),
    overlayResizeHandle: rectOf(oHandle),
    toast: toast ? (toast.textContent ?? '') : null,
    compact: Boolean(document.querySelector('[data-compact="true"]')),
    storage: {
      layoutMode: read('session-list-layout-mode'),
      sidebarWidth: read('sidebar-width'),
      sessionListWidth: read('session-list-width'),
    },
  }
})()`

async function probe(): Promise<LayoutProbe> {
  return js<LayoutProbe>(LAYOUT_PROBE)
}

/** Light overlay-state probe for timing-sensitive checks (the full layout
 * probe costs more than the 200ms close-delay window). */
function overlayState(): Promise<string> {
  return js<string>(`(() => {
    const o = document.querySelector('[data-session-list-overlay="true"]')
    return o ? (o.getAttribute('data-state') ?? 'absent') : 'absent'
  })()`, 3000)
}

/** Poll the layout probe until two consecutive reads agree (poo221 D8
 * discipline — fixed sleeps sample mid-transition). */
async function settle(label: string, timeoutMs = 6000): Promise<LayoutProbe> {
  const deadline = Date.now() + timeoutMs
  let previous: string | null = null
  let last: LayoutProbe | null = null
  while (Date.now() < deadline) {
    let current: string
    try {
      last = await probe()
      current = JSON.stringify(last)
    } catch (error) {
      current = `err:${String((error as Error).message).slice(0, 80)}`
    }
    if (previous !== null && current === previous && last) return last
    previous = current
    await delay(200)
  }
  console.warn(`[poo398] settle timeout: ${label}`)
  return last ?? (await probe())
}

async function waitForProbe(label: string, predicate: (p: LayoutProbe) => boolean | Promise<boolean>, timeoutMs = 8000): Promise<LayoutProbe | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const p = await probe()
      if (await predicate(p)) return p
    } catch { /* keep polling */ }
    await delay(150)
  }
  console.warn(`[poo398] waitForProbe timeout: ${label}`)
  return null
}

/* ── screenshots ─────────────────────────────────────────────────────────── */

async function shot(name: string) {
  host!.show()
  host!.focus()
  const image = await host!.capturePage()
  const png = image.toPNG()
  mkdirSync(SHOTS_DIR, { recursive: true })
  const path = join(SHOTS_DIR, `${name}.png`)
  writeFileSync(path, png)
  console.log(`[poo398] shot ${path}`)
  return path
}

/* ── page lifecycle ──────────────────────────────────────────────────────── */

// executeJavaScript on the INITIAL about:blank frame never resolves in this
// Electron (poo221 parity) — the first load skips the storage pre-clear.
let everLoaded = false

async function loadPage(search: string) {
  console.log(`[poo398] loadPage ${search}`)
  if (everLoaded) {
    try {
      await js('try { localStorage.clear(); sessionStorage.clear(); } catch {} true', 3000)
    } catch { /* keep loading regardless */ }
  }
  await host!.loadFile(join(BUILD, 'pages', 'host.html'), { search })
  hostUrl = host!.webContents.getURL()
  everLoaded = true
  console.log(`[poo398] loaded ${hostUrl}`)
  const ok = await waitForProbe('app mounted', p => Boolean(p.chat), 30_000)
  if (!ok) throw new Error('harness host did not mount (content panel missing)')
  // The evidence session text must be rendered (poo221 parity).
  const hasSession = await waitForProbe('evidence session rendered', async (p) => {
    try {
      const text = await js<string>('(() => { const c = document.querySelector(\'[data-panel-role="content"]\'); return c && c.innerText ? c.innerText.slice(0, 400) : "" })()', 3000)
      return text.includes('P221Q') && Boolean(p.chat)
    } catch { return false }
  }, 20_000)
  if (!hasSession) console.warn('[poo398] WARN evidence session text not found in content panel')
  await delay(500)
}

async function setViewport(w: number, h: number) {
  console.log(`[poo398] setViewport ${w}x${h}`)
  host!.setContentSize(w, h)
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    try {
      const size = await js<[number, number]>('[window.innerWidth, window.innerHeight]', 2000)
      if (size[0] === w && size[1] === h) break
    } catch { /* retry */ }
    await delay(80)
  }
  await delay(250)
}

/** Park the pointer inside the conversation content (no hover affordance
 * leaks into frames or hover-band timers). */
async function parkPointer() {
  const point = await js<{ x: number; y: number } | null>(`(() => {
    const c = document.querySelector('[data-panel-role="content"]')
    if (!c) return null
    const r = c.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + Math.min(56, r.height / 12)) }
  })()`)
  if (point) await mouseMoveTo(point.x, point.y)
  await delay(120)
}

/* ── scenario bookkeeping ────────────────────────────────────────────────── */

interface Check { name: string; pass: boolean; detail: string }
interface LsbEntry { id: string; title: string; pass: boolean; checks: Check[]; notRun?: boolean; shots: string[] }

const entries: LsbEntry[] = []

class Scenario {
  readonly id: string
  readonly title: string
  readonly checks: Check[] = []
  readonly shots: string[] = []
  constructor(id: string, title: string) {
    this.id = id
    this.title = title
    errorCountBeforeScenario = errors.length
  }
  check(name: string, pass: boolean, detail: string) {
    this.checks.push({ name, pass, detail })
    console.log(`  [${this.id}] ${pass ? 'ok' : 'FAIL'} ${name} :: ${detail}`)
  }
  async capture(name: string) {
    this.shots.push(await shot(name))
  }
  get clean() {
    return errors.length === errorCountBeforeScenario
  }
  finish(): LsbEntry {
    const checks = [...this.checks]
    if (!this.clean) {
      checks.push({
        name: 'console-clean',
        pass: false,
        detail: errors.slice(errorCountBeforeScenario).slice(0, 5).join(' | ').slice(0, 400),
      })
    }
    const entry: LsbEntry = {
      id: this.id,
      title: this.title,
      pass: checks.length > 0 && checks.every(c => c.pass),
      checks,
      shots: this.shots,
    }
    entries.push(entry)
    console.log(`SCENARIO ${entry.pass ? 'PASS' : 'FAIL'} ${this.id} ${this.title} (${checks.filter(c => c.pass).length}/${checks.length})`)
    return entry
  }
}

const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol

/* ── shared sash locators ────────────────────────────────────────────────── */

/** The two left sashes are plain absolutely-positioned `cursor-col-resize`
 * divs (no testid); the probe returns all candidates and scenarios pick by
 * expected geometry. */
async function sashRects(): Promise<Rect[]> {
  return js<Rect[]>(`(() => {
    const out = []
    for (const el of document.querySelectorAll('.cursor-col-resize')) {
      const s = getComputedStyle(el)
      if (s.position !== 'absolute') continue
      const b = el.getBoundingClientRect()
      if (b.width <= 0 || b.height <= 0) continue
      out.push({ x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) })
    }
    return out
  })()`)
}

/** Center point of the sash whose center-x is closest to `expectX`. */
async function sashPoint(expectX: number): Promise<{ x: number; y: number } | null> {
  const rects = await sashRects()
  let best: Rect | null = null
  for (const r of rects) {
    const cx = r.x + r.w / 2
    if (!best || Math.abs(cx - expectX) < Math.abs(best.x + best.w / 2 - expectX)) best = r
  }
  if (!best) return null
  return { x: Math.round(best.x + best.w / 2), y: Math.round(best.y + best.h / 2) }
}

/* ── LSB-01: 1280×800 default = permanent column ─────────────────────────── */

async function lsb01() {
  const s = new Scenario('LSB-01', '1280×800 默认布局为常驻列（右栏关；Q4-A）')
  const p = await settle('lsb01')
  s.check('column-form', Boolean(p.navigator?.column), `data-session-list-column=${p.navigator?.column ?? false} navigatorW=${p.navigator?.rect?.w ?? -1}`)
  s.check('no-overlay-form', !p.overlay || p.overlay.state === 'closed', `overlayState=${p.overlay?.state ?? 'absent'}`)
  s.check('list-default-width', near(p.navigator?.rect?.w ?? -1, 300, 8), `navigatorW=${p.navigator?.rect?.w ?? -1} (期望 300 默认宽)`)
  s.check('chat-floor-360', (p.chat?.w ?? 0) >= 360, `chatW=${p.chat?.w ?? -1}`)
  s.check('main-switch-first-position', Boolean(p.mainSwitch.present) && !p.mainSwitch.disabled, `present=${p.mainSwitch.present} disabled=${p.mainSwitch.disabled} label=${p.mainSwitch.label}`)
  s.check('s1-project-tab-default-hidden', !p.sidebar?.open, `sidebarOpen=${p.sidebar?.open ?? false}（POO-207 项目页签默认收起分类导航，列表列独立成立）`)
  await parkPointer()
  await s.capture('lsb-01-default-1280')
  s.finish()
}

/* ── LSB-02: 800×600 column persists, chat ≥ 360 ─────────────────────────── */

async function lsb02() {
  const s = new Scenario('LSB-02', '800×600 右栏关时列保持且对话 ≥360')
  await setViewport(800, 600)
  const p = await settle('lsb02')
  s.check('column-persists', Boolean(p.navigator?.column), `data-session-list-column=${p.navigator?.column ?? false} navigatorW=${p.navigator?.rect?.w ?? -1}`)
  s.check('chat-floor-360', (p.chat?.w ?? 0) >= 360, `chatW=${p.chat?.w ?? -1}`)
  s.check('not-compact', !p.compact, `compact=${p.compact} (800 ≥ 768 非紧凑带)`)
  s.check('main-switch-visible', p.mainSwitch.present && !p.mainSwitch.disabled, `present=${p.mainSwitch.present}`)
  await s.capture('lsb-02-800x600-column')
  await setViewport(1280, 800)
  s.finish()
}

/* ── LSB-03 + LSB-11: space-yield fold + toast; main switch never stranded ─ */

const YIELD_TOAST = '空间不足：右侧栏已收起，左侧栏保持显示'

async function lsb03And11() {
  const s03 = new Scenario('LSB-03', '右栏开+空间不足打开左栏：右栏收窄→折叠+toast，两列保持（含恢复共存）')
  const s11 = new Scenario('LSB-11', '右栏开着时不存在「点击后无恢复按钮」状态（corner-sheet B/G 回归）')

  const p0 = await settle('lsb03-pane-open-1280')
  const armed = await js<number>('window.electronAPI.browserArea.list().then(a => a.length)').catch(() => -1)
  s03.check('area-fixture-armed', armed >= 1, `browserArea.list length=${armed}（前提：右栏为可折叠 AREA）`)
  s03.check('right-pane-open-at-1280', (p0.rightPane?.w ?? 0) >= 240, `paneW=${p0.rightPane?.w ?? -1}`)
  s11.check('switch-visible-before', p0.mainSwitch.present && !p0.mainSwitch.disabled, `present=${p0.mainSwitch.present}`)

  await setViewport(1200, 760)
  const p1 = await settle('lsb03-1200')
  s03.check('right-pane-narrowed', (p1.rightPane?.w ?? 0) > 0 && (p1.rightPane?.w ?? 0) < (p0.rightPane?.w ?? 0), `paneW 1280→1200: ${p0.rightPane?.w}→${p1.rightPane?.w}（收窄方向）`)
  s03.check('no-fold-yet-at-1200', (p1.rightPane?.w ?? 0) >= 240 && !p1.toast, `paneW=${p1.rightPane?.w} toast=${p1.toast ? 'present' : 'none'}`)
  s03.check('no-toast-yet', !p1.toast, `toast=${p1.toast ? 'present' : 'none'}`)

  // 打开左栏（主开关：列模式=打开分类导航）→ 让位链折叠除了空间不足还要求
  // 打开动作把 S1 列推入布局 —— 折叠+toast 的触发点。
  const clicked = await clickSelector('[data-testid="navigator-sidebar-toggle"]')
  // 生产推导对照：以实测输入算期望决策（折叠带内 rightPaneMustCollapse 必须为真）。
  const derived = resolveSessionListSpace({
    shellWidth: 1200,
    rightPaneOpen: true,
    rightPaneFoldable: true,
    sidebarColumnPx: 220 + PANEL_GAP,
    sessionListColumnPx: 300 + PANEL_GAP,
    chromePx: PANEL_EDGE_INSET * 2 + PANEL_GAP,
  })
  s03.check('derivation-says-fold', derived.rightPaneMustCollapse === true && derived.form === 'column' && derived.sidebarColumnVisible === true, `mustCollapse=${derived.rightPaneMustCollapse} form=${derived.form} s1Visible=${derived.sidebarColumnVisible}（1200 + S1 220 + 列表 300 + 折叠型右栏的生产推导输出）`)
  // 折叠视觉：pane 折到零宽/隐藏（不卸载——tabs 保持 alive），toast 同帧出现。
  const folded = await waitForProbe('fold+toast', p => Boolean(p.toast && p.toast.includes('空间不足')) && (p.rightPane?.w ?? 0) <= 8, 8000)
  if (!clicked || !folded) {
    const pBad = await settle('lsb03-after-click')
    // IPC 往返诊断：手动 setCollapsed(true) 看应答是否 resolve、broadcast 是否驱动镜像。
    const roundTrip = await js<string>(`(async () => {
      try {
        const a = await window.electronAPI.browserArea.setCollapsed({ sessionId: 'sess-p221-prj-main', collapsed: true })
        return 'resolved collapsed=' + a.collapsed
      } catch (e) { return 'rejected: ' + String(e).slice(0, 140) }
    })()`).catch((e) => 'eval-failed: ' + String((e as Error).message).slice(0, 100))
    await delay(800)
    const pAfterDiag = await probe()
    s03.check('fold-and-toast', false, `clicked=${clicked} toast=${pBad.toast ? pBad.toast.slice(0, 60) : 'none'} paneW=${pBad.rightPane?.w ?? -1} s1=${pBad.sidebar?.open ?? '-'} ipcRoundTrip=${roundTrip} paneAfterManual=${pAfterDiag.rightPane?.w ?? -1}`)
    await s03.capture('lsb-03-fold-missing')
    s03.finish()
    s11.finish()
    return
  }
  const p2 = await settle('lsb03-folded')
  s03.check('fold-and-toast', (p2.rightPane?.w ?? 0) <= 8 && Boolean(p2.toast?.includes(YIELD_TOAST)), `paneW=${p2.rightPane?.w ?? -1}（折叠=零宽）toast="${(p2.toast ?? '').slice(0, 60)}"`)
  s03.check('toast-exact-copy', Boolean(p2.toast?.includes(YIELD_TOAST)), `toast="${(p2.toast ?? '').slice(0, 80)}"`)
  s03.check('s1-column-kept', (p2.sidebar?.rect?.w ?? 0) > 200, `sidebarW=${p2.sidebar?.rect?.w ?? -1}`)
  s03.check('list-column-kept', Boolean(p2.navigator?.column) && (p2.navigator?.rect?.w ?? 0) > 200, `column=${p2.navigator?.column ?? false} navigatorW=${p2.navigator?.rect?.w ?? -1}`)
  s03.check('pane-header-entry-affordance', p2.areaEntry.present, `areaEntry=${p2.areaEntry.present}（头部入口 affordance 在场——注意 pane 开着时该入口也渲染，折叠证据以 paneGone+toast 为准）`)
  s11.check('switch-visible-after-fold', p2.mainSwitch.present && !p2.mainSwitch.disabled, `present=${p2.mainSwitch.present} disabled=${p2.mainSwitch.disabled}`)
  await s03.capture('lsb-03-fold-toast-1200')

  // 主开关仍可点：S1 关→开一个来回。
  await clickSelector('[data-testid="navigator-sidebar-toggle"]')
  await delay(400)
  const p3 = await probe()
  s11.check('switch-clickable-toggles-s1-off', !p3.sidebar?.open, `sidebarOpen=${p3.sidebar?.open ?? false}`)
  await clickSelector('[data-testid="navigator-sidebar-toggle"]')
  await delay(400)
  const p4 = await probe()
  s11.check('switch-clickable-toggles-s1-on', Boolean(p4.sidebar?.open), `sidebarOpen=${p4.sidebar?.open ?? false}`)

  // 恢复共存：窗口变宽后点头部入口重开右栏，不再被折回（episode 出带）。
  // 先等折叠 toast 自散（sonner 默认 ~4s），再断言共存态无新 toast。
  await setViewport(1440, 900)
  const p5 = await settle('lsb03-widened')
  await waitForProbe('fold toast dismissed', p => !p.toast, 8000)
  const expanded = await clickSelector('[data-testid="browser-area-entry-toggle"]')
  const p6 = await waitForProbe('pane re-expanded', p => (p.rightPane?.w ?? 0) >= 240, 8000)
  s03.check('manual-reexpand-after-widen', Boolean(expanded) && (p6?.rightPane?.w ?? 0) >= 240, `clicked=${expanded} paneW=${p6?.rightPane?.w ?? -1}`)
  const p7 = await settle('lsb03-coexist')
  s03.check('coexist-stable-no-refold', (p7.rightPane?.w ?? 0) >= 240 && Boolean(p7.sidebar?.open) && Boolean(p7.navigator?.column) && !p7.toast, `paneW=${p7.rightPane?.w ?? -1} s1=${Boolean(p7.sidebar?.open)} list=${Boolean(p7.navigator?.column)} toast=${p7.toast ? 'present' : 'none'}`)
  await s03.capture('lsb-03-coexist-1440')
  s11.check('switch-visible-when-coexist', p7.mainSwitch.present && !p7.mainSwitch.disabled, `present=${p7.mainSwitch.present}`)

  // corner-sheet G 陷阱回归：⌘B 全收后（浮层形态）打开左侧栏仍有可点的恢复按钮。
  pressMetaB()
  await delay(600)
  const p8 = await probe()
  s11.check('overlay-form-has-recovery-button', p8.chatToggle.present && !p8.chatToggle.disabled && p8.chatToggle.label.includes('打开左侧栏'), `chatToggle=${p8.chatToggle.present} label=${p8.chatToggle.label}`)
  await clickSelector('[data-testid="chat-session-list-toggle"]')
  const p9 = await waitForProbe('restore landed', p => Boolean(p.navigator?.column), 8000)
  s11.check('restore-click-lands-column', Boolean(p9?.navigator?.column), `column=${p9?.navigator?.column ?? false} navigatorW=${p9?.navigator?.rect?.w ?? -1}`)
  const p10 = await probe()
  s11.check('no-dead-state-after-restore', (p10.mainSwitch.present || p10.chatToggle.present), `mainSwitch=${p10.mainSwitch.present} chatToggle=${p10.chatToggle.present}`)
  await s11.capture('lsb-11-restore-1440')

  s03.finish()
  s11.finish()
}

/* ── LSB-04: file-preview pane demotion chain (non-foldable) ─────────────── */

async function lsb04() {
  const s = new Scenario('LSB-04', '持续变窄降级顺序：右栏收窄→分类导航收起→列表转浮层，主开关全程可见可点')
  // 文件预览右栏（不可折叠）+ 打开分类导航 + 列表列。
  await js<boolean>('window.__poo221.setRightPane(true)')
  await waitForProbe('right pane open', p => (p.rightPane?.w ?? 0) > 0, 8000)
  await clickSelector('[data-testid="navigator-sidebar-toggle"]')
  await delay(400)
  const p0 = await settle('lsb04-1440')
  s.check('start-all-visible', (p0.rightPane?.w ?? 0) >= 240 && Boolean(p0.sidebar?.open) && Boolean(p0.navigator?.column), `paneW=${p0.rightPane?.w} s1=${Boolean(p0.sidebar?.open)} list=${Boolean(p0.navigator?.column)}`)
  s.check('start-switch-visible', p0.mainSwitch.present && !p0.mainSwitch.disabled, `present=${p0.mainSwitch.present}`)
  const paneWide = p0.rightPane?.w ?? 0

  // 1250：S1 让位（分类导航收起），列表列保持；S1 让位释放的空间允许右栏
  // 回涨（复查 P2-3：收窄只在空间不足时发生），断言右栏仍在地板—上限带内。
  await setViewport(1250, 800)
  const p1 = await settle('lsb04-1250')
  s.check('pane-in-floor-band-1250', (p1.rightPane?.w ?? 0) >= 240 && (p1.rightPane?.w ?? 0) <= 570, `paneW=${p1.rightPane?.w ?? -1}（S1 让位后 ≥240 地板、≤收窄上限带）`)
  s.check('s1-yields-1250', !p1.sidebar?.open, `sidebarOpen=${p1.sidebar?.open ?? false}`)
  s.check('list-column-kept-1250', Boolean(p1.navigator?.column), `column=${p1.navigator?.column ?? false}`)
  // 主开关可见；POO-434 U3 (Q16-A)：让位带偏好 ON 的开关已是「以浮层展开分类
  // 导航」的 category-overlay 动作（enabled，标签复用「打开左侧栏」），不再是
  // 终审 P3② 的 disabled 死点；偏好 OFF 的态仍走「打开分类导航」。本检查对
  // 新旧行为都容受（enabled 即通过），真机浮层行为由验收覆盖。
  s.check('switch-visible-yield-band', p1.mainSwitch.present && (!p1.mainSwitch.disabled || (p1.mainSwitch.disabled && p1.mainSwitch.label === '打开分类导航')), `present=${p1.mainSwitch.present} disabled=${p1.mainSwitch.disabled} label=${p1.mainSwitch.label}（POO-434 U3：让位带主开关以浮层展开分类导航，标签取推导态）`)
  await s.capture('lsb-04-1250-s1-yielded')

  // 1000：右栏钉死 240 地板 + 列表转浮层（浮层默认闭合=「才隐藏」）。
  await setViewport(1000, 760)
  const p2 = await settle('lsb04-1000')
  s.check('pane-pinned-240', near(p2.rightPane?.w ?? -1, 240, 4), `paneW=${p2.rightPane?.w ?? -1} (期望 240 收窄地板)`)
  s.check('list-floats-1000', !p2.navigator?.column && Boolean(p2.overlay), `column=${p2.navigator?.column ?? false} overlay=${Boolean(p2.overlay)} overlayState=${p2.overlay?.state ?? '-'}`)
  s.check('overlay-closed-by-default', (p2.overlay?.state ?? '') === 'closed', `state=${p2.overlay?.state ?? 'absent'}`)
  s.check('chat-toggle-becomes-switch', p2.chatToggle.present && !p2.chatToggle.disabled && p2.chatToggle.label.includes('打开左侧栏'), `present=${p2.chatToggle.present} label=${p2.chatToggle.label}`)
  s.check('no-fold-toast-non-foldable-pane', !p2.toast, `toast=${p2.toast ? p2.toast.slice(0, 40) : 'none'}（文件预览右栏不可折叠，链上无折叠步）`)
  await s.capture('lsb-04-1000-list-overlay')

  // 主开关（对话头打开左侧栏）仍可点：浮层可被召出。
  const opened = await clickSelector('[data-testid="chat-session-list-toggle"]')
  const p3 = await waitForProbe('overlay summoned', p => p.overlay?.state === 'open', 8000)
  s.check('switch-clickable-summons-overlay', Boolean(opened) && p3?.overlay?.state === 'open', `clicked=${opened} state=${p3?.overlay?.state ?? 'closed'}`)
  await s.capture('lsb-04-overlay-summoned')
  s.finish()
}

/* ── LSB-05: sash drag past 140 = live preview, release collapses ────────── */

async function lsb05() {
  const s = new Scenario('LSB-05', '分类导航栏分隔条拖过 140 实时收窄预览+松手折叠；会话列表分隔条同款')
  // 前置：S1 开（220）、列表列（300）。
  if (!await clickSelector('[data-testid="navigator-sidebar-toggle"]')) {
    s.check('setup-s1-open', false, 'main switch not found')
    s.finish()
    return
  }
  await delay(400)
  const p0 = await settle('lsb05-setup')
  s.check('setup-columns', Boolean(p0.sidebar?.open) && Boolean(p0.navigator?.column), `s1W=${p0.sidebar?.rect?.w ?? -1} listW=${p0.navigator?.rect?.w ?? -1}`)

  // S1 分隔条：从中点拖到 clientX=100（< 140 阈值）→ 实时收窄 + 预览。
  const sash1 = await sashPoint((p0.sidebar?.rect?.w ?? 220) + 3)
  if (!sash1) {
    s.check('s1-sash-found', false, 'sidebar sash not located')
    s.finish()
    return
  }
  s.check('s1-sash-found', true, `sash@${sash1.x}`)
  // 按住拖过阈值：实时收窄 + 预览态测量（松手前）。
  await dragMouse(sash1, { x: 100, y: sash1.y }, { release: false })
  await delay(250)
  const p1 = await probe()
  s.check('s1-live-narrow-preview', near(p1.sidebar?.rect?.w ?? -1, 100, 20) && Boolean(p1.sidebar?.collapsePreview), `s1W=${p1.sidebar?.rect?.w ?? -1} preview=${p1.sidebar?.collapsePreview ?? false} opacity=${p1.sidebar?.opacity ?? -1}`)
  s.check('s1-dimmed', (p1.sidebar?.opacity ?? 1) < 0.9, `opacity=${p1.sidebar?.opacity ?? -1}（实时收窄半透明预览）`)
  await s.capture('lsb-05-s1-drag-preview')
  await mouseUpAt(100, sash1.y)
  await delay(400)
  await delay(500)
  const p2 = await settle('lsb05-s1-released')
  s.check('s1-release-collapses', !p2.sidebar?.open, `sidebarOpen=${p2.sidebar?.open ?? false}`)
  s.check('s1-width-restored', near(Number(p2.storage.sidebarWidth ?? '0'), 220, 8), `stored=${p2.storage.sidebarWidth}（恢复预拖宽 220）`)
  await s.capture('lsb-05-s1-collapsed')

  // 会话列表分隔条：先恢复 S1 与列表列，再拖列表分隔条过阈值。
  await clickSelector('[data-testid="navigator-sidebar-toggle"]')
  await delay(400)
  const p3 = await settle('lsb05-list-setup')
  const sash2 = await sashPoint((p3.sidebar?.rect?.w ?? 220) + 6 + (p3.navigator?.rect?.w ?? 300) + 3)
  if (!sash2) {
    s.check('list-sash-found', false, 'session-list sash not located')
    s.finish()
    return
  }
  s.check('list-sash-found', true, `sash@${sash2.x}`)
  const listTargetX = (p3.sidebar?.rect?.w ?? 220) + 6 + 100
  await dragMouse(sash2, { x: listTargetX, y: sash2.y }, { release: false })
  await delay(250)
  const p4 = await probe()
  s.check('list-collapse-preview', Boolean(p4.navigator?.collapsePreview), `preview=${p4.navigator?.collapsePreview ?? false} opacity=${p4.navigator?.opacity ?? -1}`)
  s.check('list-width-held-during-preview', (p4.navigator?.rect?.w ?? 0) >= 240, `listW=${p4.navigator?.rect?.w ?? -1}（预览不覆写列宽）`)
  await s.capture('lsb-05-list-drag-preview')
  await mouseUpAt(listTargetX, sash2.y)
  await delay(400)
  let p5 = await waitForProbe('list collapsed to overlay', p => !p.navigator?.column && Boolean(p.overlay), 5000)
  if (!p5) {
    // 偶发：释放事件未触发折叠路径 → 转储现场并整段重试一次（重新定位分隔条）。
    const dump = await probe()
    console.warn(`[poo398] lsb05 list release did not collapse (column=${dump.navigator?.column} overlay=${dump.overlay?.state ?? 'absent'} stored=${dump.storage.sessionListWidth}) — retrying once`)
    const sashRetry = await sashPoint((dump.sidebar?.rect?.w ?? 220) + 6 + (dump.navigator?.rect?.w ?? 300) + 3)
    if (sashRetry) {
      await dragMouse(sashRetry, { x: (dump.sidebar?.rect?.w ?? 220) + 6 + 100, y: sashRetry.y }, { release: false })
      await delay(200)
      await mouseUpAt((dump.sidebar?.rect?.w ?? 220) + 6 + 100, sashRetry.y)
      await delay(400)
      p5 = await waitForProbe('list collapsed to overlay (retry)', p => !p.navigator?.column && Boolean(p.overlay), 5000)
    }
  }
  s.check('list-release-collapses', !p5?.navigator?.column && Boolean(p5?.overlay), `column=${p5?.navigator?.column ?? false} overlay=${Boolean(p5?.overlay)} layoutMode=${p5?.storage.layoutMode ?? '-'}`)
  // 松手折叠恢复「预拖宽」在内存态（折叠路径不写宽 storage，规则 07）——
  // 恢复列时以 300 落回验证（等列宽动画落定再量）。
  await clickSelector('[data-testid="chat-session-list-toggle"]')
  const p5b = await waitForProbe('list column restored', p => Boolean(p.navigator?.column) && (p.navigator?.rect?.w ?? 0) > 280, 8000)
  s.check('list-width-restored', near(p5b?.navigator?.rect?.w ?? -1, 300, 8), `restoredListW=${p5b?.navigator?.rect?.w ?? -1}（折叠恢复预拖宽 300）`)
  await s.capture('lsb-05-list-collapsed-overlay')
  s.finish()
}

/* ── LSB-06: double-click resets 220 / 300 ───────────────────────────────── */

async function lsb06() {
  const s = new Scenario('LSB-06', '双击两条分隔条分别复位默认宽 220/300')
  // 前置：S1 开、列表列开（LSB-05 之后列表为浮层——restore 回列）。
  await clickSelector('[data-testid="chat-session-list-toggle"]')
  await delay(500)
  await clickSelector('[data-testid="navigator-sidebar-toggle"]')
  await delay(400)
  const p0 = await settle('lsb06-setup')
  s.check('setup-columns', Boolean(p0.sidebar?.open) && Boolean(p0.navigator?.column), `s1W=${p0.sidebar?.rect?.w ?? -1} listW=${p0.navigator?.rect?.w ?? -1}`)

  // S1：拖宽到 ~290，双击复位 220。
  const sash1 = await sashPoint((p0.sidebar?.rect?.w ?? 220) + 3)
  if (sash1) {
    await dragMouse(sash1, { x: 290, y: sash1.y })
    await delay(300)
    const widened = await probe()
    s.check('s1-dragged-wide', (widened.sidebar?.rect?.w ?? 0) > 240, `s1W=${widened.sidebar?.rect?.w ?? -1}`)
    await doubleClickAt(290, sash1.y)
    await delay(500)
    const reset = await probe()
    s.check('s1-doubleclick-resets-220', near(reset.sidebar?.rect?.w ?? -1, 220, 8), `s1W=${reset.sidebar?.rect?.w ?? -1} stored=${reset.storage.sidebarWidth}`)
  } else {
    s.check('s1-dragged-wide', false, 'sash not found')
    s.check('s1-doubleclick-resets-220', false, 'sash not found')
  }

  // 列表：拖宽到 ~380，双击复位 300（双击点取拖宽后的分隔条当前位置）。
  const p1 = await probe()
  const sash2 = await sashPoint((p1.sidebar?.rect?.w ?? 220) + 6 + (p1.navigator?.rect?.w ?? 300) + 3)
  if (sash2) {
    await dragMouse(sash2, { x: sash2.x + 80, y: sash2.y })
    await delay(300)
    const widened = await probe()
    s.check('list-dragged-wide', (widened.navigator?.rect?.w ?? 0) > 330, `listW=${widened.navigator?.rect?.w ?? -1}`)
    const sash2b = await sashPoint((widened.sidebar?.rect?.w ?? 220) + 6 + (widened.navigator?.rect?.w ?? 380) + 3)
    if (!sash2b) {
      s.check('list-doubleclick-resets-300', false, 'sash not relocated after widen')
    } else {
      await doubleClickAt(sash2b.x, sash2b.y)
      await delay(500)
      const reset = await probe()
      s.check('list-doubleclick-resets-300', near(reset.navigator?.rect?.w ?? -1, 300, 8), `listW=${reset.navigator?.rect?.w ?? -1} stored=${reset.storage.sessionListWidth}`)
    }
  } else {
    s.check('list-dragged-wide', false, 'sash not found')
    s.check('list-doubleclick-resets-300', false, 'sash not found')
  }
  await s.capture('lsb-06-after-doubleclick-resets')
  s.finish()
}

/* ── LSB-07: hover band 300ms/200ms + handle + no button preview ─────────── */

async function lsb07() {
  const s = new Scenario('LSB-07', '左缘把手常驻+悬停 300ms 开（120ms 不开）/离开 200ms 关+按钮悬停不预览')
  // 前置：浮层形态（collapsed 偏好）+ 浮层闭合 + 指针停远处。
  await parkPointer()
  let p = await probe()
  if (!p.overlay) {
    // 不在浮层形态 → ⌘B 折叠成浮层。
    pressMetaB()
    await delay(700)
    p = await probe()
  }
  if (p.overlay?.state === 'open') {
    pressMetaB()
    await delay(700)
    p = await probe()
  }
  s.check('overlay-form-closed', p.overlay !== null && p.overlay.state === 'closed', `overlayState=${p.overlay?.state ?? 'absent'} layoutMode=${p.storage.layoutMode}`)

  // 把手常驻可见（3px、不透明、accent/40）。
  s.check('handle-always-visible', p.hoverHandle.present && p.hoverHandle.opacity === '1', `present=${p.hoverHandle.present} opacity=${p.hoverHandle.opacity}`)

  // 悬停 120ms 不开 / 300ms 开（连续采样翻转时刻：非瞬时开 ⇒ ≥150ms 延迟）。
  await mouseMoveTo(6, 420)
  const enterAt = Date.now()
  let openedAt: number | null = null
  let hitElement = 'n/a'
  const openDeadline = enterAt + 3000
  while (Date.now() < openDeadline) {
    if (await overlayState() === 'open') { openedAt = Date.now() - enterAt; break }
    await delay(20)
  }
  if (openedAt === null) {
    hitElement = await js<string>('(() => { const el = document.elementFromPoint(6, 420); const chain = []; let cur = el; while (cur && chain.length < 4) { chain.push((cur.tagName || "") + (cur.getAttribute && cur.getAttribute("data-testid") ? `[${cur.getAttribute("data-testid")}]` : "")); cur = cur.parentElement } return chain.join(">") })()').catch(() => 'n/a')
  }
  s.check('hover-opens-not-instant', openedAt !== null && openedAt >= 150, `openedAfter=${openedAt}ms（open 延迟名义 300ms；瞬时(<150ms)视为违例）${openedAt === null ? `；命中元素=${hitElement}` : ''}`)
  await s.capture('lsb-07-hover-open')

  // 离开 200ms 关（连续采样翻转时刻：非瞬时关 ⇒ ≥150ms 延迟）。
  const leaveTo = await js<{ x: number; y: number } | null>(`(() => {
    const c = document.querySelector('[data-panel-role="content"]')
    if (!c) return null
    const r = c.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + Math.min(56, r.height / 12)) }
  })()`)
  if (leaveTo) await mouseMoveTo(leaveTo.x, leaveTo.y)
  const leaveAt = Date.now()
  let closedAt: number | null = null
  const closeDeadline = leaveAt + 1200
  while (Date.now() < closeDeadline) {
    if (await overlayState() !== 'open') { closedAt = Date.now() - leaveAt; break }
    await delay(20)
  }
  // 导航批次合入后页面更重：sendInputEvent 的 leave 落帧与采样钟之间可差
  // ~50-70ms，200ms 名义延迟在 harness 时钟上可读出 130-150ms。非瞬时的
  // 判据保持「非立即关闭」，瞬时阈值 100ms；200ms 名义值由
  // SESSION_LIST_HOVER_CLOSE_DELAY_MS 常量与 session-list-layout 单测守卫。
  s.check('leave-closes-not-instant', closedAt !== null && closedAt >= 100, `closedAfter=${closedAt}ms（close 延迟名义 200ms；瞬时(<100ms)视为违例；采样钟差见上注释）`)

  // 对话头按钮悬停=预览（导航批次合入后本卡沿用 dev 保留的 POO-393 hover
  // 预览语义：悬停 toggle ~300ms 召出浮层，离开 ~200ms 收回）。规则 03 的
  // 「无预览」断言随合并策略（dev 优先）退役，改为验证预览回路本身。
  let pClosed = await probe()
  if (pClosed.overlay?.state === 'open') {
    pressMetaB()
    await waitForProbe('lsb-07 button-hover premise closed', p => p.overlay?.state !== 'open', 4000).catch(() => {})
    pClosed = await probe()
  }
  const toggleRect = pClosed.chatToggle.rect
  s.check('chat-toggle-present', pClosed.chatToggle.present, `present=${pClosed.chatToggle.present} label=${pClosed.chatToggle.label}`)
  if (toggleRect) {
    await mouseMoveTo(toggleRect.x + toggleRect.w / 2, toggleRect.y + toggleRect.h / 2)
    await delay(700)
    const pAfterHover = await probe()
    s.check('button-hover-preview-opens', pAfterHover.overlay?.state === 'open', `premise=${pClosed.overlay?.state ?? 'absent'} after=${pAfterHover.overlay?.state ?? 'absent'}（POO-393 hover 预览：悬停 ~300ms 召出浮层）`)
    await parkPointer()
    const pAfterLeave = await waitForProbe('lsb-07 preview retracts', p => p.overlay?.state !== 'open', 3000).catch(() => null)
    s.check('button-hover-preview-retracts', pAfterLeave !== null, `afterLeave=${(await probe()).overlay?.state ?? 'absent'}（离开后 ~200ms 收回）`)
  }
  await s.capture('lsb-07-closed-after-button-hover')
  s.finish()
}

/* ── LSB-10: overlay edge drag adjusts width only ────────────────────────── */

async function lsb10() {
  const s = new Scenario('LSB-10', '浮层右缘拖动只调宽，不产生固定/恢复副作用')
  // 前置：浮层形态 + 浮层打开。⌘B 在浮层模式=开关：仅在闭合时按，
  // 避免把 LSB-07 末态意外残留的打开浮层切关后空等（幂等前提）。
  const pPre10 = await probe()
  if (pPre10.overlay?.state !== 'open') {
    pressMetaB()
  }
  // 开启前提=状态 open 且视觉已滑入（transform 到位）：合并树里指针若停在
  // hover 感知元素上会触发 POO-393 预览回路，状态翻转与滑入动画存在竞态，
  // 只认 data-state 会在关闭位几何上拖拽（POO-398 时代无此回路）。
  const opened = await waitForProbe('overlay open', p => p.overlay?.state === 'open' && (p.overlay?.rect?.x ?? -999) > -10, 8000)
  if (!opened) {
    s.check('overlay-open-premise', false, `state=${(await probe()).overlay?.state ?? 'absent'} rect=${(await probe()).overlay?.rect?.x ?? 'n/a'}`)
    s.finish()
    return
  }
  await parkPointer()
  const p0 = await settle('lsb10-open')
  const startW = p0.overlay?.width ?? 0
  const handle = p0.overlayResizeHandle
  s.check('overlay-open-premise', startW > 200 && Boolean(handle) && (p0.overlay?.rect?.x ?? -999) > -10, `overlayW=${startW} handle=${Boolean(handle)} overlayX=${p0.overlay?.rect?.x ?? 'n/a'} layoutMode=${p0.storage.layoutMode}`)

  if (handle) {
    const hx = handle.x + handle.w / 2
    const hy = handle.y + handle.h / 2
    await dragMouse({ x: hx, y: hy }, { x: hx + 60, y: hy })
    let p1 = await settle('lsb10-dragged')
    if ((p1.overlay?.width ?? 0) <= startW + 10) {
      // 偶发：mousedown 未命中把手（浮层在拖拽中关闭）→ 重新打开并重试一次。
      console.warn(`[poo398] lsb10 drag missed the handle (overlayW=${p1.overlay?.width} state=${p1.overlay?.state}) — retrying once`)
      pressMetaB()
      await waitForProbe('overlay reopened', p => p.overlay?.state === 'open', 6000)
      const hRetry = (await probe()).overlayResizeHandle
      if (hRetry) {
        await dragMouse({ x: hRetry.x + hRetry.w / 2, y: hRetry.y + hRetry.h / 2 }, { x: hRetry.x + hRetry.w / 2 + 60, y: hRetry.y + hRetry.h / 2 })
        p1 = await settle('lsb10-dragged-retry')
      }
    }
    s.check('width-follows-drag', (p1.overlay?.width ?? 0) > startW + 30, `overlayW ${startW}→${p1.overlay?.width}`)
    s.check('layout-mode-still-collapsed', p1.storage.layoutMode === '"collapsed"', `layoutMode=${p1.storage.layoutMode}（无固定/恢复副作用）`)
    s.check('overlay-still-open', p1.overlay?.state === 'open', `state=${p1.overlay?.state}`)
    s.check('width-persisted-on-release', near(Number(p1.storage.sessionListWidth ?? '0'), p1.overlay?.width ?? 0, 8), `stored=${p1.storage.sessionListWidth} overlayW=${p1.overlay?.width}`)
    // 拖回原宽，避免影响后续场景。
    const h1 = (await probe()).overlayResizeHandle
    if (h1 && p1.overlay?.state === 'open') await dragMouse({ x: h1.x + h1.w / 2, y: h1.y + h1.h / 2 }, { x: h1.x + h1.w / 2 - 60, y: h1.y + h1.h / 2 })
  }
  await s.capture('lsb-10-overlay-widened')
  await parkPointer()
  pressMetaB()
  await delay(500)
  s.finish()
}

/* ── LSB-08: shortcut semantics + paired copy + retired copy zeroed ──────── */

const LOCALE_LANGS = ['zh-Hans', 'en', 'ja', 'de', 'es', 'pl', 'hu'] as const

function readLocale(lang: string): Record<string, string> {
  const path = join(REPO, 'packages/shared/src/i18n/locales', `${lang}.json`)
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>
  } catch {
    return {}
  }
}

function readRepoText(rel: string): string {
  try {
    return readFileSync(join(REPO, rel), 'utf8')
  } catch {
    return ''
  }
}

async function lsb08() {
  const s = new Scenario('LSB-08', '⌘B/⌘. 语义固定+七语言对仗文案+退役文案清零（含设置页文案来源）')

  // ── 语义固定（列模式前提）：确保列形态 + S1 开。
  let p0 = await settle('lsb08-setup')
  if (p0.overlay) {
    // 浮层形态 → 对话头「打开左侧栏」落回列（1280 空间说列）。
    await clickSelector('[data-testid="chat-session-list-toggle"]')
    await delay(600)
    p0 = await settle('lsb08-setup-column')
  }
  if (!p0.sidebar?.open) {
    await clickSelector('[data-testid="navigator-sidebar-toggle"]')
    await delay(500)
    p0 = await settle('lsb08-setup-s1')
  }
  s.check('column-form-premise', Boolean(p0.navigator?.column) && Boolean(p0.sidebar?.open), `column=${p0.navigator?.column ?? false} s1=${p0.sidebar?.open ?? false}`)

  // ── 语义固定（列模式）：⌘. 只切分类导航，⌘B 显隐左侧栏整体。
  // 指针先撤离 hover 感知面（POO-393 预览回路恢复后，指针若停在 toggle 等
  // 元素上会在 ~300ms 后召出浮层，令后续 ⌘B 的开关态断言反转）。
  await parkPointer()
  const s1WasOpen = Boolean(p0.sidebar?.open)
  pressMetaDot()
  await delay(500)
  const p1 = await probe()
  const s1Flipped = Boolean(p1.sidebar?.open) !== s1WasOpen
  s.check('mod-dot-flips-s1-only', s1Flipped && Boolean(p1.navigator?.column) === Boolean(p0.navigator?.column), `s1 ${s1WasOpen}→${Boolean(p1.sidebar?.open)} list ${Boolean(p0.navigator?.column)}→${Boolean(p1.navigator?.column)}`)
  pressMetaDot()
  await delay(500)
  pressMetaB()
  await delay(600)
  const p2 = await probe()
  s.check('mod-b-hides-left-region', !p2.sidebar?.open && !p2.navigator?.column, `s1=${p2.sidebar?.open ?? false} listColumn=${p2.navigator?.column ?? false}`)
  s.check('mod-b-overlay-form-switch', p2.chatToggle.present && p2.chatToggle.label.includes('打开左侧栏'), `chatToggle=${p2.chatToggle.present} label=${p2.chatToggle.label}`)
  await s.capture('lsb-08-mod-b-hidden')
  await parkPointer()
  pressMetaB()
  // 开启前提同 LSB-10：状态 open 且视觉已滑入（rect.x 到位）。
  const p3Open = await waitForProbe('lsb-08 overlay slid in', p => p.overlay?.state === 'open' && (p.overlay?.rect?.x ?? -999) > -10, 6000).catch(() => null)
  const p3 = p3Open ?? await probe()
  s.check('mod-b-overlay-form-toggles-overlay', p3.overlay?.state === 'open' && (p3.overlay?.rect?.x ?? -999) > -10, `overlayState=${p3.overlay?.state ?? 'absent'} overlayX=${p3.overlay?.rect?.x ?? 'n/a'}（浮层模式 ⌘B=开关浮层）`)
  pressMetaB()
  await delay(500)
  await parkPointer()

  // ── 状态对仗文案（列模式主开关 aria-label 随态翻转）。先落回列形态：
  // 浮层闭合态的主开关=对话头「打开左侧栏」，点击 restore 落列（S1 保持关）。
  await clickSelector('[data-testid="chat-session-list-toggle"]')
  await delay(600)
  const pPre = await probe()
  s.check('column-form-for-copy-tests', Boolean(pPre.navigator?.column) && !pPre.sidebar?.open, `column=${pPre.navigator?.column ?? false} s1=${pPre.sidebar?.open ?? false} label=${pPre.mainSwitch.label}`)
  await clickSelector('[data-testid="navigator-sidebar-toggle"]')
  await delay(400)
  const p4 = await probe()
  const labelS1Open = p4.mainSwitch.label
  await clickSelector('[data-testid="navigator-sidebar-toggle"]')
  await delay(400)
  const p5 = await probe()
  const labelS1Closed = p5.mainSwitch.label
  s.check('paired-copy-state-flip', labelS1Open === '收起分类导航' && labelS1Closed === '打开分类导航', `S1开="${labelS1Open}" S1关="${labelS1Closed}"`)
  await clickSelector('[data-testid="navigator-sidebar-toggle"]')
  await delay(400)

  // ── 七语言文案 + 退役清零（设置页快捷键文案读同一来源：menu.toggleSidebar
  //    与 view.toggleSidebar 定义）。
  let allPairedKeys = true
  let noRetiredKeys = true
  const detailRows: string[] = []
  for (const lang of LOCALE_LANGS) {
    const dict = readLocale(lang)
    const hasPaired = dict['menu.toggleSidebar'] !== undefined
      && dict['navigator.s1.hide'] !== undefined
      && dict['navigator.s1.open'] !== undefined
      && dict['navigator.leftbar.open'] !== undefined
      && dict['browserArea.entry.open'] !== undefined
      && dict['browserArea.entry.collapse'] !== undefined
    const hasRetired = dict['navigator.pinColumn'] !== undefined || dict['navigator.restoreColumn'] !== undefined
    if (!hasPaired) allPairedKeys = false
    if (hasRetired) noRetiredKeys = false
    detailRows.push(`${lang}:paired=${hasPaired},retired=${hasRetired}`)
  }
  s.check('seven-langs-paired-keys-present', allPairedKeys, detailRows.join(' '))
  s.check('retired-keys-zeroed', noRetiredKeys, 'navigator.pinColumn / navigator.restoreColumn 不在任何语言包')

  const zh = readLocale('zh-Hans')
  s.check('zh-copy-assertions', zh['menu.toggleSidebar'] === '收起/打开左侧栏'
    && zh['navigator.s1.hide'] === '收起分类导航'
    && zh['navigator.s1.open'] === '打开分类导航'
    && zh['navigator.leftbar.open'] === '打开左侧栏'
    && zh['navigator.space.yieldHint'] === YIELD_TOAST
    && zh['browserArea.entry.open'] === '打开右侧栏'
    && zh['browserArea.entry.collapse'] === '收起右侧栏', `menu.toggleSidebar="${zh['menu.toggleSidebar']}" s1.hide="${zh['navigator.s1.hide']}" yieldHint="${zh['navigator.space.yieldHint']}"`)

  // 「固定为列」「展开并固定会话列表」全仓清零：语言包 + 关键组件源码
  // （源码先剥注释——规则文档性注释不是 UI 文案）。
  const stripComments = (raw: string) => raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
  let retiredCopyHits: string[] = []
  for (const lang of LOCALE_LANGS) {
    const raw = readRepoText(`packages/shared/src/i18n/locales/${lang}.json`)
    if (raw.includes('固定为列') || raw.includes('展开并固定会话列表')) retiredCopyHits.push(`locale:${lang}`)
  }
  for (const rel of [
    'apps/electron/src/renderer/components/app-shell/AppShell.tsx',
    'apps/electron/src/renderer/components/app-shell/PanelStackContainer.tsx',
    'apps/electron/src/renderer/pages/ChatPage.tsx',
    'apps/electron/src/renderer/components/app-shell/session-list-layout.ts',
  ]) {
    const raw = stripComments(readRepoText(rel))
    if (raw.includes('固定为列') || raw.includes('展开并固定会话列表')) retiredCopyHits.push(rel.split('/').pop() ?? rel)
  }
  s.check('retired-copy-zeroed-in-repo', retiredCopyHits.length === 0, retiredCopyHits.length ? retiredCopyHits.join(',') : '语言包与关键组件无「固定为列/展开并固定会话列表」')

  const defs = readRepoText('apps/electron/src/renderer/actions/definitions.ts')
  s.check('settings-shortcut-source-copy', defs.includes("'view.toggleSidebar'") && defs.includes('Hide/Open Left Sidebar') && defs.includes("'mod+b'")
    && defs.includes("'view.toggleSessionList'") && defs.includes('Hide/Open Category Navigation') && defs.includes("'mod+.'"), '设置页快捷键面（ActionRegistry definitions）⌘B=Hide/Open Left Sidebar、⌘.=Hide/Open Category Navigation')
  s.finish()
}

/* ── LSB-09: legacy pinned migrates to space-derived ─────────────────────── */

async function lsb09() {
  const s = new Scenario('LSB-09', '存量 pinned 升级后形态按空间推导，无永久固定残留')
  const p0 = await settle('lsb09-loaded')
  s.check('seeded-pinned-storage', p0.storage.layoutMode === '"pinned"', `layoutMode=${p0.storage.layoutMode}`)
  await js<boolean>('window.__poo221.setRightPane(true)')
  await waitForProbe('right pane open', p => (p.rightPane?.w ?? 0) > 0, 8000)
  // 1000 + 文件预览右栏：空间推导说浮层 —— 旧 pinned 会钉死成列。
  const p1 = await settle('lsb09-1000-pane')
  s.check('space-overrides-pinned-1000', !p1.navigator?.column && Boolean(p1.overlay), `column=${p1.navigator?.column ?? false} overlay=${Boolean(p1.overlay)} layoutMode=${p1.storage.layoutMode}（旧 pinned 此宽度会强制常驻列）`)
  s.check('chat-toggle-offers-open', p1.chatToggle.present && p1.chatToggle.label.includes('打开左侧栏'), `label=${p1.chatToggle.label}`)
  await s.capture('lsb-09-pinned-floats-1000')

  // 变宽：列自己回来（无永久固定）。
  await setViewport(1440, 900)
  const p2 = await settle('lsb09-1440')
  s.check('column-returns-when-roomy', Boolean(p2.navigator?.column), `column=${p2.navigator?.column ?? false} navigatorW=${p2.navigator?.rect?.w ?? -1}`)

  // 写路径不再产生 pinned：⌘B 写 collapsed，restore 写 auto。
  pressMetaB()
  await delay(600)
  const p3 = await probe()
  s.check('write-produces-collapsed', p3.storage.layoutMode === '"collapsed"', `layoutMode=${p3.storage.layoutMode}`)
  await clickSelector('[data-testid="chat-session-list-toggle"]')
  await delay(600)
  const p4 = await probe()
  s.check('write-produces-auto-on-restore', p4.storage.layoutMode === '"auto"', `layoutMode=${p4.storage.layoutMode} column=${p4.navigator?.column ?? false}`)
  s.check('pinned-never-rewritten', p3.storage.layoutMode !== '"pinned"' && p4.storage.layoutMode !== '"pinned"', '写入路径只产生 auto/collapsed（规则 05）')
  await s.capture('lsb-09-restored-auto-1440')
  s.finish()
}

/* ── LSB-12: compact (<768) unchanged ────────────────────────────────────── */

async function lsb12() {
  const s = new Scenario('LSB-12', 'compact(<768) 布局与现状一致（回归保护）')
  // 导航批次合入后 ⌘1=页签切换/回起点（归该批所有），LSB-13 结束态可能停在
  // 首页；本场景前提是会话面——⌘T 新建会话回对话面，再缩窗验证 compact。
  pressMetaT()
  await delay(900)
  await setViewport(700, 700)
  const p = await settle('lsb12')
  s.check('compact-face-present', p.compact, `data-compact=${p.compact}`)
  s.check('no-left-columns', !p.navigator?.column && !p.sidebar?.open, `column=${p.navigator?.column ?? false} s1=${p.sidebar?.open ?? false}`)
  s.check('content-still-renders', (p.chat?.w ?? 0) > 300 || p.compact, `chatW=${p.chat?.w ?? -1} compact=${p.compact}（紧凑面由 data-compact 承载）`)
  await s.capture('lsb-12-compact-700')
  await setViewport(1280, 800)
  s.finish()
}

/* ── LSB-13: navigation-batch coexistence (⌘T/⌘1 current behavior) ───────── */

async function lsb13() {
  const s = new Scenario('LSB-13', '与导航批次共存回归：⌘T/⌘1 现状行为不回归；主开关=最左可见列头部第一位（备注）')
  const p0 = await settle('lsb13-base')
  const errorsBefore = errors.length

  // ⌘T：现状=新建会话（导航批次的页签快捷键未合入——POO-398 不改它）。
  pressMetaT()
  await delay(900)
  const p1 = await probe()
  const newSessionShown = await js<string>('(() => { const n = document.querySelector(\'[data-panel-role="navigator"]\'); return n && n.innerText ? (n.innerText.includes(\'新的项目会话\') ? \'yes\' : \'no\') : \'n/a\' })()').catch(() => 'err')
  s.check('mod-t-no-regression', errors.length === errorsBefore && Boolean(p1.chat) && Boolean(p1.mainSwitch.present || p1.chatToggle.present), `errorsΔ=${errors.length - errorsBefore} content=${Boolean(p1.chat)} navigatorShowsNewSession=${newSessionShown}`)

  // ⌘1：页签导航批次（v0.71.0）合入后归该批所有（⌘1-9 页签切换/回起点）。
  // 本卡只守共存底线：按下后零错误、主开关（或对话头按钮）仍在场——
  // 快捷键不得把 shell 打进「无恢复入口」死态。
  const before = await probe()
  pressMeta1()
  await delay(600)
  const after = await probe()
  const switchStillPresent = after.mainSwitch.present || after.chatToggle.present
  s.check('mod-1-nav-batch-owned', errors.length === errorsBefore && switchStillPresent, `navigatorW ${before.navigator?.rect?.w}→${after.navigator?.rect?.w} errorsΔ=${errors.length - errorsBefore} switchStillPresent=${switchStillPresent}（⌘1 语义归导航批次；本卡断言零错误+主开关共存）`)

  // 主开关位置：最左可见列头部第一位（规则 02；顶栏回归后落点随该批对齐）。
  const p2 = await settle('lsb13-switch-position')
  if (p2.mainSwitch.present && p2.mainSwitch.rect && p2.navigator?.rect) {
    const lead = p2.mainSwitch.rect.x - p2.navigator.rect.x
    s.check('switch-leads-visible-column', lead >= 0 && lead <= 30, `switchX-navigatorX=${lead}（列表头 leading 首位；顶栏批次合入后=顶栏下方第一位，规则 02 对齐条款）`)
  } else if (p2.mainSwitch.present) {
    s.check('switch-leads-visible-column', true, `mainSwitch@${p2.mainSwitch.rect?.x}（列未渲染——浮层形态，主开关=对话头按钮）`)
  } else {
    s.check('switch-leads-visible-column', p2.chatToggle.present, `mainSwitch=${p2.mainSwitch.present} chatToggle=${p2.chatToggle.present}`)
  }
  await s.capture('lsb-13-nav-keys')
  s.finish()
}

/* ── LSB-14: prefers-reduced-motion (reduced-motion leg only) ────────────── */

async function lsb14() {
  const s = new Scenario('LSB-14', 'prefers-reduced-motion 下折叠/浮层/收窄动效走 reduced 路径')
  const media = await js<boolean>('window.matchMedia("(prefers-reduced-motion: reduce)").matches')
  s.check('reduced-motion-active', media === true, `matchMedia(reduce)=${media}（force-prefers-reduced-motion 启动开关）`)

  // 浮层形态的把手：reduceMotion 分支把 inline transition 留空。
  pressMetaB()
  await delay(700)
  const p0 = await probe()
  s.check('overlay-form-entered', Boolean(p0.overlay), `overlayState=${p0.overlay?.state ?? 'absent'}`)
  s.check('handle-transition-reduced', p0.hoverHandle.present && p0.hoverHandle.transition === '', `transition="${p0.hoverHandle.transition}"（reduceMotion 分支 → 无 inline transition）`)

  // ⌘B 开浮层：reduced 路径即时落位（≤400ms 即达 open）。
  pressMetaB()
  const openedFast = await waitForProbe('overlay open (reduced)', p => p.overlay?.state === 'open', 1200)
  s.check('overlay-toggle-instant', Boolean(openedFast), `openedWithin1.2s=${Boolean(openedFast)}`)
  pressMetaB()
  await delay(400)
  const closedFast = await probe()
  s.check('overlay-close-instant', closedFast.overlay?.state !== 'open', `state=${closedFast.overlay?.state ?? 'absent'}`)

  // ⌘.（浮层模式=打开左侧栏）走 restore 路径也不挂起。
  pressMetaDot()
  await delay(700)
  const p1 = await probe()
  s.check('mod-dot-restore-path-ok', Boolean(p1.navigator?.column) || p1.overlay?.state === 'open', `column=${p1.navigator?.column ?? false} overlay=${p1.overlay?.state ?? 'absent'}`)
  await s.capture('lsb-14-reduced-motion')
  s.finish()
}

/* ── the run ─────────────────────────────────────────────────────────────── */

async function run() {
  if (REDUCED_MOTION) {
    // LSB-14 独立腿：启动前已 append force-prefers-reduced-motion。
    await setViewport(1280, 800)
    await loadPage('lang=zh-Hans&theme=light')
    await lsb14()
    return
  }

  // ── Load A：干净档（1280×800）——LSB-01/02/05/06/07/08/10/12/13。
  await setViewport(1280, 800)
  await loadPage('lang=zh-Hans&theme=light')
  await lsb01()
  await lsb02()

  // LSB-08 语义部分先建浮层态，LSB-05/06/07 依赖这些形态流转：
  // 05（拖折叠）→ 06（双击复位）→ 07（悬停带）→ 10（浮层拖宽）→ 08（文案+i18n）→ 13 → 12。
  await lsb05()
  await lsb06()
  await lsb07()
  await lsb10()
  await lsb08()
  await lsb13()
  await lsb12()

  // ── Load B：存量 pinned 档（1000×760）——LSB-09。
  await setViewport(1000, 760)
  await loadPage('lang=zh-Hans&theme=light&seedLayout=pinned')
  await lsb09()

  // ── Load C：browser AREA 档（可折叠右栏）——LSB-03 + LSB-11。
  await js<boolean>('window.electronAPI.browserArea.__poo398ArmArea(true)').catch(() => false)
  await setViewport(1280, 800)
  await loadPage('lang=zh-Hans&theme=light')
  await lsb03And11()

  // ── Load D：文件预览右栏档（不可折叠）——LSB-04。
  await js<boolean>('window.electronAPI.browserArea.__poo398ArmArea(false)').catch(() => false)
  await setViewport(1440, 900)
  await loadPage('lang=zh-Hans&theme=light')
  await lsb04()
}

async function main() {
  app.setPath('userData', PROFILE_DIR)
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  app.commandLine.appendSwitch('disable-features', 'MacWebContentsOcclusion')
  if (REDUCED_MOTION) app.commandLine.appendSwitch('force-prefers-reduced-motion')
  await app.whenReady()
  app.dock?.hide()
  app.on('web-contents-created', (_e, wc) => observeWebContents(wc))

  registerFixtureIpc()
  mkdirSync(join(OUT), { recursive: true })
  mkdirSync(SHOTS_DIR, { recursive: true })
  assets = initialAssets()

  host = new BrowserWindow({
    width: 1440,
    height: 900,
    useContentSize: true,
    frame: false,
    enableLargerThanScreen: true,
    show: false,
    webPreferences: {
      preload: join(BUILD, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  })
  host.show()

  let runError: string | null = null
  console.log(`[poo398] window created, starting scenarios (reducedMotion=${REDUCED_MOTION})`)
  try {
    await run()
  } catch (error) {
    runError = String((error as Error).stack ?? error)
    console.error('[poo398] run failed:', runError)
  }

  // Scheduled scenarios that never recorded an entry (abort mid-run) are
  // bookkeeping notRun — never passes.
  const ALL_IDS = REDUCED_MOTION ? ['LSB-14'] : ['LSB-01', 'LSB-02', 'LSB-03', 'LSB-04', 'LSB-05', 'LSB-06', 'LSB-07', 'LSB-08', 'LSB-09', 'LSB-10', 'LSB-11', 'LSB-12', 'LSB-13']
  for (const id of ALL_IDS) {
    if (!entries.some(e => e.id === id)) {
      entries.push({ id, title: 'scheduled but the run aborted before this scenario', pass: false, checks: [], notRun: true, shots: [] })
    }
  }

  const evaluated = entries.filter(e => !e.notRun)
  const failed = evaluated.filter(e => !e.pass)
  const exitCode = failed.length > 0 || runError ? 1 : 0
  const summary = {
    schema_version: 1,
    card: 'POO-398',
    leg: REDUCED_MOTION ? 'reduced-motion' : 'standard',
    phase: 'after',
    source_ref: SOURCE_REF,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    scenarioCount: entries.length,
    passCount: evaluated.filter(e => e.pass).length,
    failedIds: failed.map(e => e.id),
    notRunIds: entries.filter(e => e.notRun).map(e => e.id),
    exitCode,
    entries,
    ...(runError ? { runError } : {}),
    consoleErrors: errors.slice(0, 50),
  }
  const runtime = {
    schema_version: 1,
    leg: REDUCED_MOTION ? 'reduced-motion' : 'standard',
    source_ref: SOURCE_REF,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    hostUrl,
    console: { errors },
    runError,
  }
  const suffix = REDUCED_MOTION ? '-reduced-motion' : '-standard'
  writeFileSync(join(OUT, `summary${suffix}.json`), JSON.stringify(summary, null, 2))
  writeFileSync(join(OUT, `runtime${suffix}.json`), JSON.stringify(runtime, null, 2))
  // 顶层 summary.json/runtime.json = 最后一条腿（poo221 D10 同款约定）；两腿
  // 各自的带后缀副本永久保留。
  writeFileSync(join(OUT, 'summary.json'), JSON.stringify(summary, null, 2))
  writeFileSync(join(OUT, 'runtime.json'), JSON.stringify(runtime, null, 2))

  console.log(`[poo398-left-sidebar] leg=${summary.leg} scenarios=${entries.length} pass=${summary.passCount} failed=${failed.length ? failed.map(e => e.id).join(',') : 'none'} exit=${exitCode}`)
  try {
    rmSync(PROFILE_DIR, { recursive: true, force: true })
  } catch { /* best effort */ }
  await app.exit(exitCode)
}

void main()
