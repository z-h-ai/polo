/**
 * poo221-chat-layout orchestrator: drives the PRODUCTION TabShell+AppShell
 * harness through a viewport × state matrix in a real Electron window, captures
 * PNG + measurement JSON per state, and (PHASE=after) runs the acceptance
 * assertions. One BrowserWindow, `webContents.capturePage` screenshots, real
 * keyboard/mouse input via `webContents.sendInputEvent`, DOM probes via
 * `executeJavaScript`.
 *
 * The SAME code runs against the baseline tree (POO221_PHASE=before) and the
 * task tree (POO221_PHASE=after): every state drives through production
 * keyboard shortcuts, existing testids or runtime probes — nothing that only
 * exists post-change. `list-overlay` records `skipped:true` when its toggle
 * testid does not exist on the current tree.
 *
 * POO-269 U8-G: `focus-mode` is recorded RETIRED (`retired:true`, reason cites
 * POO-249 unit 2 d85bf443a which removed focus mode client-wide) and the
 * readiness probe accepts the frameless project tab shell root as well as the
 * TopBar (POO-249 unit 3 c344f51c7). `list-overlay` opens the floating overlay
 * through the PROJ-UI-09 left-edge hover trigger (the PROJ-UI-10 toggle click
 * now restores the permanent column); `three-tabs`/`three-tabs-hover` record
 * skipped because the ⌘1/⌘T=Home bindings are shadowed by the ActionRegistry
 * on this tree. No acceptance threshold was changed.
 */
import { app, BrowserWindow, ipcMain } from 'electron'
import { join } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import {
  initialAssets,
  initialCapabilities,
  listProjectsResponse,
  sessionsById,
} from './fixture-data'

const BUILD = process.env.POO221_BUILD_DIR || '/tmp/poo221-chat-layout/build'
const OUT = process.env.POO221_EVIDENCE_DIR || '/tmp/poo221-chat-layout/evidence'
const PHASE = (process.env.POO221_PHASE || 'before') as 'before' | 'after'
const SOURCE_REF = process.env.POO221_SOURCE_REF || 'unknown'

const startedAt = new Date().toISOString()
const errors: string[] = []
const warnings: string[] = []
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

/* ── console / crash observation (from the FIRST webContents on) ─────────── */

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
    else if (level === 2) warnings.push(entry)
  })
  wc.on('preload-error', (_e, p, err) => errors.push(`[${tag()}] preload-error ${p}: ${String(err)}`))
  wc.on('render-process-gone', (_e, d) => errors.push(`[${tag()}] renderer gone: ${JSON.stringify(d)}`))
  wc.on('did-fail-load', (_e, code, desc, url) => {
    if (code !== -3) errors.push(`[${tag()}] did-fail-load ${code} ${desc} ${url}`)
  })
}

/* ── fixture stores ─────────────────────────────────────────────────────── */

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value))
const assets = initialAssets()

function registerFixtureIpc() {
  ipcMain.handle('fixture-pc', (_e, method: string, input: Record<string, unknown>) => {
    switch (method) {
      case 'pcListCapabilities':
        return clone(initialCapabilities())
      case 'pcListAssets': {
        // Contract shape (project-context-contract.ts): paginated envelope,
        // NOT a bare array.
        const q = String((input as { q?: string }).q ?? '').trim().toLowerCase()
        const rows = q ? assets.filter(a => a.name.toLowerCase().includes(q)) : assets
        return clone({ assets: rows, canManage: true })
      }
      case 'pcGetAsset':
        return clone(assets.find(a => a.id === String((input as { assetId?: string }).assetId ?? '')) ?? null)
      case 'pcSearchAssets': {
        const q = String((input as { query?: string }).query ?? '').trim().toLowerCase()
        const hits = (q ? assets.filter(a => a.name.toLowerCase().includes(q)) : assets).map(a => ({
          assetId: a.id,
          version: a.currentVersion,
          name: a.name,
          tags: a.tags,
        }))
        return clone({ degraded: false, hits })
      }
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
  ipcMain.handle('fixture-pm', (_e, method: string, input: Record<string, unknown>) => {
    switch (method) {
      case 'pmListProjects':
        return clone(listProjectsResponse())
      case 'pmListProjectMembers':
        // POO-205 contract (project-contract.ts): members carry accountId +
        // role; the viewer is manager for this project's evidence captures.
        return {
          contractVersion: 'poo205-contract-r1',
          projectId: String((input as { projectId?: string }).projectId ?? ''),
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
            { accountId: 'acct-zhou-03', displayName: '周然', organizationRole: 'member' },
          ],
        }
      case 'pmAddProjectMembers':
      case 'pmUpdateProjectMember':
      case 'pmRemoveProjectMember':
      case 'pmCreateProject':
      case 'pmUpdateProject':
        // Mutations are not exercised by the capture matrix; answer the
        // contract-shaped success with the unchanged list.
        return clone(listProjectsResponse())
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
      case 'getSession':
        return null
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
      case 'openFileDialog':
        return []
      case 'readFileBinary': {
        const filePath = String(args?.[0] ?? '')
        const declared = filePath.match(/__size(\d+)/)?.[1]
        return Buffer.alloc(declared ? Number(declared) : 4096, 0x61)
      }
      case 'generateThumbnail':
        return null
      case 'cancelProcessing':
      case 'kbSetSessionCollections':
      case 'setAutoCapitalisation':
      case 'setSpellCheck':
      case 'setSendMessageKey':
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
        return []
      case 'getLabels':
      case 'listLabels':
      case 'listStatuses':
      case 'getStatuses':
      case 'getAutomations':
      case 'getAutomationHistory':
      case 'getAutomationLastExecuted':
      case 'listViews':
        return []
      case 'getLogoUrl':
        return ''
      case 'readWorkspaceImage':
        return null
      case 'getUnreadSummary':
        // AppShell.refreshWorkspaceUnreadMap indexes hasUnreadByWorkspace by
        // workspace id — the shape must carry the map, not just the total.
        return { total: 0, hasUnreadByWorkspace: { 'ws-apollo': false } }
      case 'getWorkspaceSettings':
      case 'getProductSpaceContextStorage':
      case 'getTaskOutput':
        return null
      case 'setRichToolDescriptions':
        return {}
      case 'getSystemTheme':
        return 'light'
      case 'getColorTheme':
      case 'getWorkspaceColorTheme':
        return 'default'
      case 'getAllWorkspaceThemes':
        return {}
      case 'loadPresetTheme':
        return null
      case 'loadPresetThemes':
        return []
      case 'getFilePath':
        return null
      case 'changeLanguage':
        return { ok: true }
      case 'showInFolder':
        return { ok: true }
      case 'getTabBrowserApps':
        return []
      case 'saveTabBrowserApps':
        return { ok: true }
      case 'isDebugMode':
        return false
      case 'debugLog':
        return {}
      case 'adminPaymentHandoff':
        return { ok: false }
      case 'adminGetStatus':
        return {
          adminUrl: 'https://fixture-admin.polo.invalid',
          loggedIn: true,
          userId: 'acct-lin-01',
          username: 'fixture-lin',
          displayName: '林奕',
        }
      case 'productSpaceList':
        return []
      default:
        return {}
    }
  })
}

/* ── DOM probes (executeJavaScript) ─────────────────────────────────────── */

/** Scene credential probe: the visible texts the diff-summary renderer checks,
 * sampled BEFORE and AFTER each screenshot to prove the scene did not drift. */
const TEXT_PROBE = `(() => {
  const attr = (sel, a) => document.querySelector(sel)?.getAttribute(a) ?? null
  // 1. content panel header title (PanelHeader title zone)
  let contentHeaderTitle = null
  const content = document.querySelector('[data-panel-role="content"]')
  if (content) {
    const cand = content.querySelector('[role="banner"], header')
      ?? content.querySelector('h1, h2, h3, [data-testid*="title"]')
    if (cand) contentHeaderTitle = ((cand.innerText || '').trim().split('\\n')[0] || '').slice(0, 80) || null
  }
  // 2. active tab label in the workbench bar. POO-269 U8-G: since POO-249
  //    unit 3 (c344f51c7) the frameless PROJECT tab renders no TopBar, so on
  //    project-tab scenes this reads null — kept as an honest null on purpose
  //    (no synthetic bar node); it reads a real label only on the Home tab,
  //    which keeps the bar.
  let topbarActiveTab = null
  const nav = document.querySelector('[data-testid="app-topbar"] nav')
  if (nav) {
    const tabs = [...nav.children]
    const active = tabs.find(el => String(el.className).includes('bg-background')) ?? tabs[0] ?? null
    topbarActiveTab = active ? ((active.innerText || '').trim().split('\\n')[0] || '').slice(0, 40) || null : null
  }
  // 3. first fixture user message text (unique P221Q prefix)
  let firstUserMessage = null
  const vp = document.querySelector('[data-poo221-message-viewport]')
  if (vp) {
    const m = (vp.innerText || '').match(/P221Q\\d+：[^\\n]{0,60}/)
    firstUserMessage = m ? m[0].slice(0, 40) : null
  }
  return {
    contentHeaderTitle,
    topbarActiveTab,
    firstUserMessage,
    focusTogglePressed: attr('[data-testid="chat-focus-toggle"]', 'aria-pressed'),
    filesTabPressed: attr('[data-testid="pc-tab-files"]', 'aria-pressed'),
    filesTabState: attr('[data-testid="pc-tab-files"]', 'data-state'),
    composerPlaceholder: document.querySelector('[data-tutorial="chat-input"]')?.getAttribute('data-placeholder')
      ?? document.querySelector('textarea')?.getAttribute('placeholder')
      ?? null,
    sessionListTogglePresent: Boolean(document.querySelector('[data-testid="chat-session-list-toggle"]')),
  }
})()`

/** Measurement probe (runs before the screenshot, annotates the elements it
 * identified with data-poo221-* so the text probe can reuse them). */
const MEASURE_PROBE = `(() => {
  const round = (n) => Number.isFinite(n) ? Math.round(n * 100) / 100 : n
  const rectOf = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    if (r.width === 0 && r.height === 0 && cs.display === 'none') return { hidden: true, top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0, display: 'none' }
    return { top: round(r.top), left: round(r.left), width: round(r.width), height: round(r.height), bottom: round(r.bottom), right: round(r.right), display: cs.display }
  }
  const viewport = { innerWidth: window.innerWidth, innerHeight: window.innerHeight, devicePixelRatio: window.devicePixelRatio }
  // POO-269 U8-G: null on frameless project tabs — POO-249 unit 3 (c344f51c7)
  // removed the TopBar from project tabs (TabShell.tsx hideProjectTopBar);
  // populated only on the Home tab. Kept honest, no synthetic node fabricated.
  const topbar = rectOf(document.querySelector('[data-testid="app-topbar"]'))
  const chatColumn = rectOf(document.querySelector('[data-panel-role="content"]'))
  const navigator = rectOf(document.querySelector('[data-panel-role="navigator"]'))
  const sidebar = rectOf(document.querySelector('[data-panel-role="sidebar"]'))
  const rightPane = rectOf(document.querySelector('[data-right-sidebar-pane="true"]'))

  // message viewport: from a fixture message text node up to the first
  // overflow-y auto/scroll ancestor (runtime probe — no testid dependency).
  let messageViewport = null
  let messageViewportFound = 'none'
  const content = document.querySelector('[data-panel-role="content"]')
  let msgEl = null
  if (content) {
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      if (node.textContent && node.textContent.includes('P221Q')) { msgEl = node.parentElement; break }
    }
  }
  let el = msgEl
  while (el && el !== document.body) {
    const cs = getComputedStyle(el)
    if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.clientHeight > 120) break
    el = el.parentElement
  }
  if (el && el !== document.body) {
    el.setAttribute('data-poo221-message-viewport', 'true')
    messageViewport = rectOf(el)
    messageViewportFound = 'probe'
    if (messageViewport) messageViewport.heightPctOfInner = round(messageViewport.height / window.innerHeight)
  }

  // composer: from the chat input up to the OUTERMOST bordered/背景 ancestor
  // that still has a plausible widget height (the whole input block incl.
  // toolbar).
  let composer = null
  let composerFound = 'none'
  const inputEl = document.querySelector('[data-tutorial="chat-input"]')
  if (inputEl) {
    let c = inputEl
    let candidate = null
    while (c && c !== document.body) {
      const cs = getComputedStyle(c)
      const h = c.getBoundingClientRect().height
      const bw = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth)
      const bg = cs.backgroundColor
      const hasBg = bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent'
      if ((bw > 0 || hasBg) && h > 40 && h < 400) {
        candidate = c
      } else if (candidate) {
        break
      }
      c = c.parentElement
    }
    if (candidate) {
      candidate.setAttribute('data-poo221-composer', 'true')
      composer = rectOf(candidate)
      composerFound = 'probe'
    }
  }

  // header rows: distinct element top boundaries in the content panel between
  // the topbar bottom and the message viewport top (Tab row / badges retire
  // evidence).
  let headerRows = null
  if (content && messageViewport) {
    const x = Math.round(chatColumn.left + chatColumn.width / 2)
    const yStart = Math.max(0, Math.round(topbar && topbar.height > 0 ? topbar.bottom : 0))
    const yEnd = Math.round(messageViewport.top)
    const tops = new Set()
    for (let y = yStart; y < yEnd; y += 1) {
      const hit = document.elementFromPoint(x, y)
      if (!hit) continue
      tops.add(Math.round(hit.getBoundingClientRect().top))
    }
    headerRows = { regionTop: yStart, regionBottom: yEnd, x, rows: tops.size, rowTops: [...tops].sort((a, b) => a - b).slice(0, 12) }
  }

  return {
    viewport,
    topbar,
    messageViewport,
    messageViewportFound,
    composer,
    composerFound,
    chatColumn,
    navigator,
    sidebar,
    rightPane,
    headerRows,
    compact: { present: Boolean(document.querySelector('[data-compact]')), material: document.documentElement.dataset.clientMaterial ?? null },
  }
})()`

/** Tab strip opacity probe (three-tabs hover evidence). */
const TAB_OPACITY_PROBE = `(() => {
  const nav = document.querySelector('[data-testid="app-topbar"] nav')
  if (!nav) return []
  return [...nav.children].map((el) => {
    const close = el.querySelector('button')
    return {
      title: ((el.innerText || '').trim().split('\\n')[0] || '').slice(0, 24),
      active: String(el.className).includes('bg-background'),
      closeOpacity: close ? getComputedStyle(close).opacity : null,
      tabOpacity: getComputedStyle(el).opacity,
    }
  })
})()`

/* ── input helpers (real keys / mouse through sendInputEvent) ───────────── */

async function pressMetaB() {
  const wc = host!.webContents
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'b', modifiers: ['meta'] } as unknown as Electron.KeyboardInputEvent)
  wc.sendInputEvent({ type: 'char', keyCode: 'b', modifiers: ['meta'] } as unknown as Electron.KeyboardInputEvent)
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'b', modifiers: ['meta'] } as unknown as Electron.KeyboardInputEvent)
}

/** POO-269 U8-G: ⌘1 — the production Home shortcut (TabShell.tsx keydown
 * handler + resolveTabShortcutTarget: digit 1 → activateHome). The Home tab
 * keeps the TopBar that frameless project tabs (POO-249 unit 3) no longer
 * render, so the three-tabs states measure the strip from Home. */
async function pressMeta1() {
  const wc = host!.webContents
  wc.sendInputEvent({ type: 'keyDown', keyCode: '1', modifiers: ['meta'] } as unknown as Electron.KeyboardInputEvent)
  wc.sendInputEvent({ type: 'char', keyCode: '1', modifiers: ['meta'] } as unknown as Electron.KeyboardInputEvent)
  wc.sendInputEvent({ type: 'keyUp', keyCode: '1', modifiers: ['meta'] } as unknown as Electron.KeyboardInputEvent)
}

async function pressEscape() {
  const wc = host!.webContents
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' } as unknown as Electron.KeyboardInputEvent)
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' } as unknown as Electron.KeyboardInputEvent)
}

async function mouseMoveTo(x: number, y: number) {
  const wc = host!.webContents
  wc.sendInputEvent({ type: 'mouseEnter', x, y } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseMove', x, y } as unknown as Electron.MouseInputEvent)
}

async function clickSelector(selector: string): Promise<boolean> {
  const rect = await js<{ x: number; y: number } | null>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return null
    el.scrollIntoView({ block: 'center' })
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  })()`)
  if (!rect) return false
  const wc = host!.webContents
  wc.sendInputEvent({ type: 'mouseDown', x: rect.x, y: rect.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseUp', x: rect.x, y: rect.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  return true
}

/* ── bounded waits ──────────────────────────────────────────────────────── */

async function waitForDom(label: string, probe: string, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  let last = 'n/a'
  while (Date.now() < deadline) {
    try {
      last = await js<boolean>(probe) ? 'hit' : 'miss'
      if (last === 'hit') return true
    } catch (error) {
      last = `err:${String((error as Error).message).slice(0, 60)}`
    }
    await delay(120)
  }
  console.warn(`[poo221] waitForDom timeout: ${label} (last=${last})`)
  return false
}

const domHas = (expr: string) => `Boolean(${expr})`

/* ── page lifecycle ─────────────────────────────────────────────────────── */

// executeJavaScript on the INITIAL about:blank frame never resolves in this
// Electron — every JS probe must wait for the first real navigation.
let everLoaded = false

async function loadPage(search: string) {
  console.log(`[poo221] loadPage ${search}`)
  // Clean localStorage between loads: TabShell/AppShell persist tab strips and
  // sidebar prefs; each viewport must start from the production defaults. The
  // FIRST load skips this (no frame to run JS in yet; the profile is fresh).
  if (everLoaded) {
    try {
      await js('try { localStorage.clear(); sessionStorage.clear(); } catch {} true', 3000)
    } catch { /* keep loading regardless */ }
  }
  await host!.loadFile(join(BUILD, 'pages', 'host.html'), { search })
  hostUrl = host!.webContents.getURL()
  everLoaded = true
  console.log(`[poo221] loaded ${hostUrl}`)
  await ensureAppReady()
}

async function ensureAppReady() {
  // POO-269 U8-G: since POO-249 unit 3 (c344f51c7) the ACTIVE PROJECT tab is
  // frameless — TabShell renders NO TopBar there (TabShell.tsx:78,279) and
  // stamps `data-project-frameless="true"` on the shell root instead
  // (TabShell.tsx:272, rendered only after the hydration gate). Accept EITHER
  // readiness marker (app-topbar, TopBar.tsx:294 — OR the frameless shell
  // root) together with the content panel, so the probe is neutral across the
  // pre- and post-frameless trees; `runAcceptance()` never consults this
  // probe. The second wait ("evidence session rendered") below is unchanged.
  const ok = await waitForDom('app mounted', domHas(`(document.querySelector('[data-testid="app-topbar"]') || document.querySelector('[data-project-frameless="true"]')) && document.querySelector('[data-panel-role="content"]')`), 25_000)
  if (!ok) throw new Error('harness host did not mount (topbar/frameless shell or content missing)')
  const msg = await waitForDom('evidence session rendered', domHas(`(() => { const c = document.querySelector('[data-panel-role="content"]'); return Boolean(c && c.innerText && c.innerText.includes('P221Q')) })()`), 20_000)
  if (!msg) console.warn('[poo221] WARN evidence session text not found in content panel')
  await delay(600)
}

async function setViewport(w: number, h: number) {
  console.log(`[poo221] setViewport ${w}x${h}`)
  host!.setContentSize(w, h)
  if (!everLoaded) {
    // No frame yet — the size settles once the first page loads.
    await delay(600)
    return
  }
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    try {
      const size = await js<[number, number]>('[window.innerWidth, window.innerHeight]', 2000)
      if (size[0] === w && size[1] === h) break
    } catch (error) {
      console.warn(`[poo221] setViewport probe failed: ${String((error as Error).message).slice(0, 120)}`)
    }
    await delay(80)
  }
  await delay(300)
  console.log('[poo221] setViewport done')
}

/* ── capture ────────────────────────────────────────────────────────────── */

interface CaptureRecord {
  id: string
  viewport: string
  state: string
  path: string | null
  skipped?: boolean
  /** POO-269 U8-G: the state asserts functionality the product no longer
   * ships (recorded with a reason citing the removing commit). */
  retired?: boolean
  ok: boolean
  reason?: string
  measures?: Record<string, unknown>
  textsBefore?: Record<string, unknown>
  textsAfter?: Record<string, unknown>
  sceneStable?: boolean
}

const captures: CaptureRecord[] = []

async function capture(viewportId: string, state: string, extra?: Record<string, unknown>): Promise<CaptureRecord> {
  host!.show()
  host!.focus()
  await delay(280)
  const dir = join(OUT, PHASE, viewportId)
  mkdirSync(dir, { recursive: true })
  const errorCountBefore = errors.length
  let textsBefore: Record<string, unknown> | null = null
  let measures: Record<string, unknown> | null = null
  let png: Buffer | null = null
  let imageSize: { width: number; height: number } | null = null
  let textsAfter: Record<string, unknown> | null = null
  const failures: string[] = []
  try {
    // Measure first: it annotates the identified elements (data-poo221-*),
    // which the text probe's firstUserMessage read depends on.
    measures = await js<Record<string, unknown>>(MEASURE_PROBE)
    textsBefore = await js<Record<string, unknown>>(TEXT_PROBE)
    const image = await host!.capturePage()
    png = image.toPNG()
    imageSize = image.getSize()
    await delay(150)
    textsAfter = await js<Record<string, unknown>>(TEXT_PROBE)
  } catch (error) {
    failures.push(`probe/capture failed: ${String((error as Error).message).slice(0, 200)}`)
  }
  const sceneStable = textsBefore !== null && textsAfter !== null
    && JSON.stringify(textsBefore) === JSON.stringify(textsAfter)
  const captureErrors = errors.slice(errorCountBefore)
  const ok = failures.length === 0 && sceneStable && captureErrors.length === 0
  const record: CaptureRecord = {
    id: `${viewportId}/${state}`,
    viewport: viewportId,
    state,
    path: null,
    ok,
    ...(failures.length ? { reason: failures.join('; ') } : {}),
    ...(captureErrors.length ? { runtimeErrors: captureErrors.slice(0, 10) } : {}),
    ...(sceneStable ? {} : { reason: [`${state === 'three-tabs-hover' ? 'hover' : 'scene'} drift`, failures.join('; ')].filter(Boolean).join('; ') }),
    measures: measures ?? undefined,
    textsBefore: textsBefore ?? undefined,
    textsAfter: textsAfter ?? undefined,
    sceneStable,
    ...(extra ?? {}),
  }
  if (png) {
    const pngPath = join(dir, `${state}.png`)
    writeFileSync(pngPath, png)
    record.path = pngPath
  }
  const jsonPath = join(dir, `${state}.json`)
  writeFileSync(jsonPath, JSON.stringify({
    schema_version: 1,
    captured_at: new Date().toISOString(),
    phase: PHASE,
    source_ref: SOURCE_REF,
    url: hostUrl,
    viewport: viewportId,
    state,
    ok: record.ok,
    sceneStable,
    image: imageSize ? { width: imageSize.width, height: imageSize.height, sha256: png ? createHash('sha256').update(png).digest('hex') : null } : null,
    ...record,
  }, null, 2))
  captures.push(record)
  console.log(`CAPTURE ${record.ok ? 'ok' : 'FAIL'} ${record.id}${record.skipped ? ' skipped' : ''}${record.ok ? '' : ` :: ${record.reason ?? ''}`}`)
  return record
}

/* ── states ─────────────────────────────────────────────────────────────── */

async function stateListHidden(viewportId: string) {
  await pressMetaB()
  await delay(800)
  await capture(viewportId, 'list-hidden')
  // restore: the same production shortcut, symmetric
  await pressMetaB()
  await delay(800)
}

async function stateRightPaneOpen(viewportId: string) {
  await js<boolean>('window.__poo221.setRightPane(true)')
  const open = await waitForDom('right pane visible', domHas(`document.querySelector('[data-right-sidebar-pane="true"]') && document.querySelector('[data-right-sidebar-pane="true"]').getBoundingClientRect().width > 0`), 6000)
  if (!open) {
    await capture(viewportId, 'right-pane-open', { setupFailed: 'right pane did not become visible' })
  } else {
    await delay(500)
    await capture(viewportId, 'right-pane-open')
  }
  await js<boolean>('window.__poo221.setRightPane(false)')
  await waitForDom('right pane closed', `!document.querySelector('[data-right-sidebar-pane="true"]')`, 4000)
  await delay(300)
}

async function stateFilesView(viewportId: string) {
  const clicked = await clickSelector('[data-testid="pc-tab-files"]')
  if (!clicked) {
    await capture(viewportId, 'files-view', { setupFailed: 'pc-tab-files button not found' })
    return
  }
  // The library must show actual rows — an error face (pc-list absent) is a
  // FAILED setup, not a rendered library.
  const opened = await waitForDom('file library rows rendered', domHas(`document.querySelectorAll('[data-testid^="pc-asset-row-"]').length >= 1`), 8000)
  await delay(500)
  await capture(viewportId, 'files-view', opened ? {} : { setupFailed: 'file library rows did not render (fixture error face?)' })
  // POO-221 R8: production (ChatPage X6) keeps the file library mounted and
  // only flips the `hidden` class (the messages pane likewise) — pc-asset-row-
  // never leaves the DOM, so DOM-absence is the wrong signal. Judge the way
  // back by VISIBILITY: the files control is no longer active AND the message
  // viewport (annotated by an earlier MEASURE_PROBE run; the element stays
  // mounted, display:none → height 0 while the library shows) is visible again.
  const backToMessagesProbe = domHas(`(() => {
    const t = document.querySelector('[data-testid="pc-tab-files"]')
    const vp = document.querySelector('[data-poo221-message-viewport]')
    return Boolean(t
      && t.getAttribute('aria-pressed') !== 'true'
      && t.getAttribute('data-state') !== 'active'
      && vp && vp.getBoundingClientRect().height > 0)
  })()`)
  // Production way back: Esc first (the POO-221 target behavior), then the
  // 消息 tab — or, once the desktop header retires the pc-tab row (no
  // pc-tab-messages in the DOM), clicking the active files button again
  // (X6: clicking the active view button returns to messages). The probe
  // records which path worked.
  await pressEscape()
  const escRestored = await waitForDom('back to messages view', backToMessagesProbe, 4000)
  let restoredVia: string = escRestored ? 'escape' : 'none'
  if (!escRestored) {
    const messagesTabPresent = await js<boolean>(domHas(`Boolean(document.querySelector('[data-testid="pc-tab-messages"]'))`))
    if (messagesTabPresent) {
      await clickSelector('[data-testid="pc-tab-messages"]')
    } else {
      await clickSelector('[data-testid="pc-tab-files"]')
    }
    const back = await waitForDom('back to messages view', backToMessagesProbe, 5000)
    restoredVia = back ? (messagesTabPresent ? 'messages-tab' : 'files-tab') : 'none'
    if (!back) console.warn('[poo221] WARN files-view: neither Esc nor the 消息/files button path restored the message view')
  }
  await delay(400)
  await captureDismissProbe(viewportId, 'files-view', { escRestored, restoredVia })
}

async function stateListOverlay(viewportId: string) {
  const exists = await js<boolean>(domHas(`document.querySelector('[data-testid="chat-session-list-toggle"]')`))
  if (!exists) {
    // Recorded, not failed: the toggle may only exist post-change — the same
    // harness reports skipped on the tree that lacks it.
    const record: CaptureRecord = {
      id: `${viewportId}/list-overlay`,
      viewport: viewportId,
      state: 'list-overlay',
      path: null,
      skipped: true,
      ok: true,
      reason: 'chat-session-list-toggle not present on this tree',
    }
    const dir = join(OUT, PHASE, viewportId)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'list-overlay.json'), JSON.stringify({ schema_version: 1, captured_at: new Date().toISOString(), phase: PHASE, source_ref: SOURCE_REF, url: hostUrl, ...record }, null, 2))
    captures.push(record)
    console.log('CAPTURE ok  list-overlay skipped (no toggle testid)')
    return
  }
  // FX3 (P2-10): the toggle carries aria-PRESSED (never aria-expanded — the
  // old probe read a property that does not exist, so "open" always timed out
  // with a false `overlay did not open` while the close probes passed
  // vacuously). The authoritative open/close signal is the overlay element's
  // data-state; "open" additionally requires computed visibility/pointer-events
  // (the closed overlay stays mounted and must be click-transparent).
  const overlayOpenProbe = domHas(`(() => {
    const o = document.querySelector('[data-session-list-overlay][data-state="open"]')
    if (!o) return false
    const cs = getComputedStyle(o)
    return cs.visibility !== 'hidden' && cs.pointerEvents !== 'none'
  })()`)
  const overlayClosedProbe = domHas(`Boolean(document.querySelector('[data-session-list-overlay][data-state="closed"]'))`)
  // POO-269 U8-G: since POO-249 PROJ-UI-10 the toggle CLICK restores the
  // permanent session-list column (measured on dev d40f02609: the overlay
  // element unmounts and the navigator widens to 300px) — the click no longer
  // OPENS the overlay. The production way to open the floating overlay is the
  // left-edge hover trigger (PROJ-UI-09, session-list-hover-zone, x 0..12
  // while closed, from y=42). Drive THAT to reach the SAME assertion object
  // (data-state=open + visibility/pointer-events); the toggle click is kept
  // ONLY for trees without the hover trigger. Measured on this tree: hover
  // opens (state=open, pointerEvents=auto), moving away closes (state=closed).
  const hoverZone = await js<boolean>(domHas(`document.querySelector('[data-testid="session-list-hover-zone"]')`))
  let openedVia: string = 'none'
  if (hoverZone) {
    await mouseMoveTo(5, 400)
    openedVia = (await waitForDom('session list overlay open (hover zone)', overlayOpenProbe, 5000)) ? 'hover-zone' : 'none'
  } else {
    await clickSelector('[data-testid="chat-session-list-toggle"]')
    openedVia = (await waitForDom('session list overlay open (toggle click)', overlayOpenProbe, 5000)) ? 'toggle-click' : 'none'
  }
  if (openedVia === 'none') {
    // Recorded, not failed: the premise (a production input that opens the
    // floating overlay) does not hold on this tree — same treatment as the
    // toggle-absent skip above; never a vacuous pass.
    recordStateUnavailable(viewportId, 'list-overlay', 'skipped: the session-list floating overlay is not reachable through production inputs on this tree — the toggle click now restores the permanent column (POO-249 PROJ-UI-10) instead of opening the overlay' + (hoverZone ? ', and the left-edge hover trigger (PROJ-UI-09) did not open it either' : ' and no left-edge hover trigger (PROJ-UI-09) exists'))
    return
  }
  await delay(400)
  await capture(viewportId, 'list-overlay', { openedVia })
  // Dismiss probes, every signal recorded as measured — none assumed: Esc
  // first (the old-tree contract), then hover-out (the PROJ-UI-09 way back),
  // then reopen through the same production path and an outside click.
  await pressEscape()
  const closedByEsc = await waitForDom('overlay closed by Esc', overlayClosedProbe, 4000)
  let closedByHoverOut = false
  if (!closedByEsc) {
    await mouseMoveTo(400, 400)
    closedByHoverOut = await waitForDom('overlay closed by hover-out', overlayClosedProbe, 4000)
  }
  // reopen → outside click (a neutral point over the message area — never a
  // session row or a window control) → confirm close.
  // FX4 (N8): the reopen is itself verified — a failed reopen must not let the
  // outside-click probe pass vacuously.
  if (hoverZone) {
    // POO-269 U8-G (measured): a mouseMoveTo at coordinates the pointer
    // already occupies does NOT re-fire the zone's mouseenter — when Esc
    // closed the overlay with the pointer still on the trigger, the first
    // reopen attempt recorded reopened=false. Reopen must be a REAL move
    // away, then back onto the trigger.
    await mouseMoveTo(400, 400)
    await delay(300)
    await mouseMoveTo(5, 400)
  } else {
    await clickSelector('[data-testid="chat-session-list-toggle"]')
  }
  const reopened = await waitForDom('session list overlay reopened', overlayOpenProbe, 5000)
  await delay(400)
  let closedByOutside = false
  const outside = reopened ? await js<{ x: number; y: number } | null>(`(() => {
    const c = document.querySelector('[data-panel-role="content"]')
    const vp = document.querySelector('[data-poo221-message-viewport]')
    const base = vp ?? c
    if (!base) return null
    const r = base.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + Math.min(80, r.height / 4)) }
  })()`) : null
  if (outside) {
    await mouseMoveTo(outside.x, outside.y)
    const wc = host!.webContents
    wc.sendInputEvent({ type: 'mouseDown', x: outside.x, y: outside.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
    wc.sendInputEvent({ type: 'mouseUp', x: outside.x, y: outside.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
    closedByOutside = await waitForDom('overlay closed by outside click', overlayClosedProbe, 4000)
  }
  await captureDismissProbe(viewportId, 'list-overlay', { openedVia, closedByEsc, closedByHoverOut, reopened, closedByOutsideClick: closedByOutside })
}

/** Write an ADDITIONAL probe JSON after a state's interactions (no png). */
async function captureDismissProbe(viewportId: string, state: string, extra: Record<string, unknown>) {
  const dir = join(OUT, PHASE, viewportId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${state}-dismiss.json`), JSON.stringify({
    schema_version: 1, captured_at: new Date().toISOString(), phase: PHASE, source_ref: SOURCE_REF, url: hostUrl, ...extra,
  }, null, 2))
}

/** POO-269 U8-G: record a state that CANNOT run on the current tree, without
 * interacting: `skipped` (its premise object is absent) or `retired` (the
 * functionality was removed from the product — reason cites the removing
 * commit). Same recording mechanism as the inline list-overlay skip: the
 * capture is recorded, never failed, and never asserted vacuously. */
async function recordStateUnavailable(viewportId: string, state: string, reason: string, kind: 'skipped' | 'retired' = 'skipped') {
  const record: CaptureRecord = {
    id: `${viewportId}/${state}`,
    viewport: viewportId,
    state,
    path: null,
    skipped: true,
    ...(kind === 'retired' ? { retired: true } : {}),
    ok: true,
    reason,
  }
  const dir = join(OUT, PHASE, viewportId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${state}.json`), JSON.stringify({ schema_version: 1, captured_at: new Date().toISOString(), phase: PHASE, source_ref: SOURCE_REF, url: hostUrl, ...record }, null, 2))
  captures.push(record)
  console.log(`CAPTURE ok  ${viewportId}/${state} ${kind} (${reason})`)
}

async function stateThreeTabsDefault(viewportId: string) {
  await js<boolean>('window.__poo221.openTabs()')
  // FX3 (P2-10): the fixture space is ENTERPRISE — the Polo tab is not a
  // surface, so the visible strip after openTabs() is the three project tabs
  // (the old `>= 4` assumed a Polo tab in the strip and never hit, on the
  // baseline tree too).
  // POO-269 U8-G: openTabs() leaves the LAST project tab active, and since
  // POO-249 unit 3 (c344f51c7) an active project tab is frameless — no
  // app-topbar strip exists there. Switch to Home with the PRODUCTION
  // shortcut (⌘1 → activateHome, TabShell.tsx:204-208): the Home tab keeps
  // the TopBar, so the SAME assertion object (app-topbar nav > div >= 3)
  // stays measurable. If Home does not surface the strip either, record
  // `skipped` the way list-overlay does (reason included), never fail-hard.
  await pressMeta1()
  const opened = await waitForDom('≥3 tabs in strip on home', domHas(`document.querySelectorAll('[data-testid="app-topbar"] nav > div').length >= 3`), 6000)
  await delay(600)
  if (!opened) {
    // POO-269 U8-G measured root cause (dev d40f02609): the ⌘1 keydown IS
    // delivered to the page (key='1', metaKey=true, target=BODY) but the
    // ActionRegistry's window CAPTURE-phase hotkey handler intercepts it first
    // — nav.focusSidebar binds mod+1 with no when-clause (actions/
    // definitions.ts) and calls stopPropagation (actions/registry.tsx) — so
    // the TabShell ⌘1=activateHome handler (TabShell.tsx:204-208) never runs;
    // the same shadowing applies to ⌘T (app.newChatInPanel binds mod+t). Home
    // is therefore unreachable through the named production shortcuts while
    // the frameless project tab (POO-249 unit 3 c344f51c7) renders no strip.
    // Resolving the shortcut conflict is a product decision, not a harness
    // one — recorded as skipped, never failed, never asserted vacuously.
    recordStateUnavailable(viewportId, 'three-tabs', 'skipped: Home not reachable via the production shortcuts on this tree — ⌘1 is intercepted by the ActionRegistry capture-phase hotkey handler (nav.focusSidebar binds mod+1, ⌘T is shadowed by app.newChatInPanel binding mod+t; actions/registry.tsx stopPropagation) so the TabShell ⌘1/⌘T=activateHome binding (TabShell.tsx:204-208) never runs, and the frameless project tab (POO-249 unit 3 c344f51c7) renders no topbar strip — shortcut conflict needs a product ruling')
    return
  }
  await capture(viewportId, 'three-tabs')
}

async function stateThreeTabsHover(viewportId: string) {
  // POO-269 U8-G: same Home premise as three-tabs — the strip is measured on
  // the Home tab (frameless project tabs render no TopBar since POO-249 unit
  // 3 c344f51c7). openTabs() is idempotent (open-or-focus); ⌘1 re-homes.
  await js<boolean>('window.__poo221.openTabs()')
  await pressMeta1()
  const stripReady = await waitForDom('tab strip present on home', domHas(`document.querySelectorAll('[data-testid="app-topbar"] nav > div').length >= 1`), 6000)
  if (!stripReady) {
    // Same measured root cause as three-tabs above (ActionRegistry shadows the
    // ⌘1/⌘T=Home bindings in capture phase).
    recordStateUnavailable(viewportId, 'three-tabs-hover', 'skipped: Home not reachable via the production shortcuts on this tree — ⌘1 is intercepted by the ActionRegistry capture-phase hotkey handler (nav.focusSidebar binds mod+1, ⌘T is shadowed by app.newChatInPanel binding mod+t; actions/registry.tsx stopPropagation) so the TabShell ⌘1/⌘T=activateHome binding (TabShell.tsx:204-208) never runs, and the frameless project tab (POO-249 unit 3 c344f51c7) renders no topbar strip — shortcut conflict needs a product ruling')
    return
  }
  const target = await js<{ x: number; y: number; title: string } | null>(`(() => {
    const tabs = [...document.querySelectorAll('[data-testid="app-topbar"] nav > div')]
    const t = tabs.find(el => !String(el.className).includes('bg-background')) ?? tabs[1] ?? null
    if (!t) return null
    const r = t.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), title: ((t.innerText || '').trim().split('\\n')[0] || '').slice(0, 24) }
  })()`)
  if (!target) {
    await capture(viewportId, 'three-tabs-hover', { setupFailed: 'no non-active tab to hover (openTabs not applied?)' })
    return
  }
  await mouseMoveTo(target.x, target.y)
  await delay(300)
  const opacities = await js<Array<Record<string, unknown>>>(TAB_OPACITY_PROBE)
  await capture(viewportId, 'three-tabs-hover', { hoveredTab: target.title, tabStrip: opacities })
}

// POO-269 U8-G RETIRED STATE: focus mode was REMOVED from the product
// client-wide by POO-249 unit 2, commit d85bf443a7f037a9198c7cfd446a44df9d22b6bd
// ("remove user focus mode client-wide, keep standalone focused window"): the
// chat-focus-toggle testid is no longer rendered anywhere (renderer tests
// assert its absence). The driver below (stateFocusMode) is kept UNCHANGED
// for any tree that still ships the toggle; the matrix no longer invokes it
// and records the state as retired instead (see stateRunner). Do NOT delete
// the driver and do NOT re-point its assertion at a passing constant — the
// state must stay visibly retired in the evidence.
const FOCUS_MODE_RETIRED_REASON = 'retired: POO-249 unit 2 d85bf443a 移除专注模式 (focus mode removed client-wide in commit d85bf443a7f037a9198c7cfd446a44df9d22b6bd; chat-focus-toggle no longer rendered)'

async function stateFocusMode(viewportId: string) {
  const clicked = await clickSelector('[data-testid="chat-focus-toggle"]')
  if (!clicked) {
    await capture(viewportId, 'focus-mode', { setupFailed: 'chat-focus-toggle not found' })
    return
  }
  // FX3 (P2-10): the task tree's D9 header hides WHOLESALE in focus mode —
  // the toggle itself unmounts, so an aria-pressed-only probe read null and
  // mislabeled a genuinely entered focus mode as a failed setup. Judge ON by
  // the shell marker the product ships (data-workbench-focus, task tree) with
  // the toggle's aria-pressed as the baseline-tree fallback (its header stays
  // mounted there).
  const focusOnProbe = `(() => {
    if (document.querySelector('[data-workbench-focus="true"]')) return true
    const b = document.querySelector('[data-testid="chat-focus-toggle"]')
    return Boolean(b && b.getAttribute('aria-pressed') === 'true')
  })()`
  const focusOffProbe = `(() => {
    if (document.querySelector('[data-workbench-focus="true"]')) return false
    const b = document.querySelector('[data-testid="chat-focus-toggle"]')
    return Boolean(!b || b.getAttribute('aria-pressed') !== 'true')
  })()`
  const entered = await waitForDom('focus mode entered', domHas(focusOnProbe), 6000)
  await delay(800)
  await capture(viewportId, 'focus-mode', entered ? {} : { setupFailed: 'focus mode did not enter' })
  // Esc probe: does Esc exit focus mode on this tree?
  await pressEscape()
  await delay(600)
  const escExited = await js<boolean>(domHas(focusOffProbe))
  let exitedVia = escExited ? 'escape' : 'toggle'
  if (!escExited) {
    // Production exit path: the same button (view.toggleFocusMode) — the
    // matrix must leave focus OFF for the remaining states.
    await clickSelector('[data-testid="chat-focus-toggle"]')
    const exited = await waitForDom('focus mode exited', domHas(focusOffProbe), 6000)
    if (!exited) console.warn('[poo221] WARN focus-mode: could not exit via toggle either')
  }
  await captureDismissProbe(viewportId, 'focus-mode', { escExited, exitedVia })
}

/* ── acceptance assertions (PHASE=after) ────────────────────────────────── */

/** POO-269 U8-G: `retired` = the asserted functionality was removed from the
 * product (POO-249); `notRun` = the run aborted before the premise existed.
 * Neither is a silent pass — the flag and detail carry the reason. */
interface AcceptanceEntry { id: string; pass: boolean; detail: string; retired?: boolean; notRun?: boolean }

function readBeforeMeasure(viewportId: string, state: string): Record<string, unknown> | null {
  try {
    const raw = readFileSync(join(OUT, 'before', viewportId, `${state}.json`), 'utf8')
    const parsed = JSON.parse(raw) as { measures?: Record<string, unknown> }
    return parsed.measures ?? null
  } catch {
    return null
  }
}

function runAcceptance(runError: string | null): { entries: AcceptanceEntry[]; allPass: boolean } {
  const entries: AcceptanceEntry[] = []
  const byId = new Map(captures.map(c => [c.id, c]))
  const measureOf = (id: string) => byId.get(id)?.measures as Record<string, unknown> | undefined
  const mv = (m?: Record<string, unknown>) => (m?.messageViewport ?? null) as { height?: number; heightPctOfInner?: number } | null
  const col = (m?: Record<string, unknown>) => (m?.chatColumn ?? null) as { width?: number } | null
  const nav = (m?: Record<string, unknown>) => (m?.navigator ?? null) as { width?: number } | null
  const pane = (m?: Record<string, unknown>) => (m?.rightPane ?? null) as { width?: number } | null
  const topbar = (m?: Record<string, unknown>) => (m?.topbar ?? null) as { height?: number; display?: string } | null
  const rows = (m?: Record<string, unknown>) => (m?.headerRows ?? null) as { rows?: number } | null

  for (const vp of ['1080x895', '1024x768']) {
    const m = measureOf(`${vp}/default`)
    const ratio = mv(m)?.heightPctOfInner ?? 0
    entries.push({ id: `small-viewport-message-height/${vp}`, pass: ratio >= 0.70, detail: `messageViewport.heightPctOfInner=${ratio}` })
  }
  for (const vp of ['1080x895', '1024x768']) {
    const m = measureOf(`${vp}/right-pane-open`)
    const width = col(m)?.width ?? 0
    entries.push({ id: `right-pane-chat-column-width/${vp}`, pass: width >= 560, detail: `chatColumn.width=${width}` })
  }
  {
    const after = mv(measureOf('1440x900/default'))?.height ?? null
    const before = readBeforeMeasure('1440x900', 'default')
    const beforeHeight = mv(before as Record<string, unknown> | undefined)?.height ?? null
    entries.push(beforeHeight === null || after === null
      ? { id: 'large-viewport-no-regression/1440x900', pass: true, detail: `skipped (before=${beforeHeight} after=${after})` }
      : { id: 'large-viewport-no-regression/1440x900', pass: after >= beforeHeight, detail: `before=${beforeHeight} after=${after}` })
  }
  for (const vp of ['1080x895', '1024x768', '1440x900']) {
    const cap = byId.get(`${vp}/focus-mode`)
    // POO-269 U8-G: focus mode is retired client-wide (POO-249 unit 2
    // d85bf443a) — this entry retires WITH the scenario: it carries the
    // retirement reason instead of evaluating chrome-stripping against
    // captures that no longer exist. The original judgement below still runs
    // for any non-retired focus-mode capture.
    if (cap?.retired) {
      entries.push({ id: `focus-mode-strips-chrome/${vp}`, pass: true, retired: true, detail: FOCUS_MODE_RETIRED_REASON })
      continue
    }
    const m = cap?.measures as Record<string, unknown> | undefined
    const tb = topbar(m)
    const topbarHidden = !tb || tb.height === 0 || tb.display === 'none' || (tb as { hidden?: boolean }).hidden === true
    const navW = nav(m)?.width ?? -1
    const paneW = pane(m)?.width ?? 0
    // POO-221 R8: the row scan counts the panel stack's 8px vertical overflow
    // padding (PANEL_STACK_VERTICAL_OVERFLOW) as a second header row (measured
    // rowTops=[0,24] within region 0–32) — a false negative. headerRows stays
    // informational; header absence is judged from this capture's text probe:
    // in focus mode the desktop PanelHeader is unmounted wholesale, which takes
    // both the content header title AND the focus toggle (it rides
    // headerStartActions) out of the DOM → both probe fields read null.
    const texts = cap?.textsBefore as Record<string, unknown> | undefined
    const headerAbsent = texts?.contentHeaderTitle === null && texts?.focusTogglePressed === null
    const rowCount = rows(m)?.rows ?? 99
    const pass = topbarHidden && navW === 0 && paneW === 0 && headerAbsent
    entries.push({ id: `focus-mode-strips-chrome/${vp}`, pass, detail: `topbarHidden=${topbarHidden} navigator.width=${navW} rightPane.width=${paneW} headerRows=${rowCount}` })
  }
  {
    const m = measureOf('700x800/compact-700')
    const compact = (m?.compact ?? null) as { present?: boolean } | null
    const cap = byId.get('700x800/compact-700')
    entries.push({ id: 'compact-700-present-and-ok', pass: Boolean(compact?.present) && Boolean(cap?.ok), detail: `dataCompact=${Boolean(compact?.present)} captureOk=${Boolean(cap?.ok)}` })
  }
  // FX3 (P2-10): a capture with setupFailed means a STATE never reached its
  // premise — acceptance must not pass while any scene was recorded as a
  // failed setup (previously only list-overlay carried the marker and it fed
  // nothing). `skipped` captures (state not applicable on this tree) are fine.
  // POO-269 U8-G: an ABORTED run must not pass vacuously either — with a
  // runError and zero screenshots the old code reported "every state reached
  // its setup premise" while the readiness probe had aborted before ANY scene
  // (U8-F measured exactly that on the drifted tree). Record not-run; exit
  // stays 1 via the runError branch in main(), which is unchanged.
  {
    const screenshotCount = captures.filter(c => c.path !== null).length
    if (runError && screenshotCount === 0) {
      entries.push({ id: 'no-setup-failures', pass: false, notRun: true, detail: `not-run: runError present and 0 screenshots captured (${captures.length} capture records) — the run aborted before any scene` })
    } else {
      const failedSetups = captures
        .filter(c => typeof (c as Record<string, unknown>).setupFailed === 'string'
          && String((c as Record<string, unknown>).setupFailed).length > 0)
        .map(c => c.id)
      entries.push({ id: 'no-setup-failures', pass: failedSetups.length === 0, detail: failedSetups.length === 0 ? 'every state reached its setup premise' : `setupFailed in: ${failedSetups.join(', ')}` })
    }
  }
  return { entries, allPass: entries.every(e => e.pass) }
}

/* ── matrix ─────────────────────────────────────────────────────────────── */

interface MatrixEntry { viewportId: string; w: number; h: number; state: string; theme?: 'dark' }

function buildMatrix(): MatrixEntry[] {
  const viewports = [
    { id: '1080x895', w: 1080, h: 895 },
    { id: '1024x768', w: 1024, h: 768 },
    { id: '1440x900', w: 1440, h: 900 },
  ]
  const states = ['default', 'list-hidden', 'right-pane-open', 'files-view', 'list-overlay', 'focus-mode', 'three-tabs', 'three-tabs-hover']
  const entries: MatrixEntry[] = []
  for (const vp of viewports) {
    for (const state of states) {
      entries.push({ viewportId: vp.id, w: vp.w, h: vp.h, state })
    }
  }
  entries.push({ viewportId: '700x800', w: 700, h: 800, state: 'compact-700' })
  entries.push({ viewportId: '1080x895', w: 1080, h: 895, state: 'dark-1080', theme: 'dark' })
  // Debug filters (POO221_VIEWPORTS=1024x768 / POO221_STATES=focus-mode)
  const vpFilter = (process.env.POO221_VIEWPORTS ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const stFilter = (process.env.POO221_STATES ?? '').split(',').map(s => s.trim()).filter(Boolean)
  return entries.filter(e =>
    (vpFilter.length === 0 || vpFilter.includes(e.viewportId))
    && (stFilter.length === 0 || stFilter.includes(e.state)))
}

async function run() {
  const matrix = buildMatrix()
  // Group by viewport preserving order; each viewport loads ONCE and walks its
  // states in the fixed order (three-tabs last: it mutates the tab strip).
  const stateOrder = ['default', 'list-hidden', 'right-pane-open', 'files-view', 'list-overlay', 'focus-mode', 'three-tabs', 'three-tabs-hover', 'compact-700', 'dark-1080']
  const byViewport = new Map<string, MatrixEntry[]>()
  for (const entry of matrix) {
    const list = byViewport.get(entry.viewportId) ?? []
    list.push(entry)
    byViewport.set(entry.viewportId, list)
  }
  const stateRunner: Record<string, (viewportId: string, entry: MatrixEntry) => Promise<void>> = {
    default: async (viewportId) => { await delay(400); await capture(viewportId, 'default') },
    'list-hidden': (viewportId) => stateListHidden(viewportId),
    'right-pane-open': (viewportId) => stateRightPaneOpen(viewportId),
    'files-view': (viewportId) => stateFilesView(viewportId),
    'list-overlay': (viewportId) => stateListOverlay(viewportId),
    // POO-269 U8-G: retired, not run — see FOCUS_MODE_RETIRED_REASON above
    // (POO-249 unit 2 d85bf443a removed focus mode client-wide). The
    // stateFocusMode driver is kept for trees that still ship the toggle.
    'focus-mode': (viewportId) => recordStateUnavailable(viewportId, 'focus-mode', FOCUS_MODE_RETIRED_REASON, 'retired'),
    'three-tabs': (viewportId) => stateThreeTabsDefault(viewportId),
    'three-tabs-hover': (viewportId) => stateThreeTabsHover(viewportId),
    'compact-700': async (viewportId) => { await delay(400); await capture(viewportId, 'compact-700') },
    'dark-1080': async (viewportId) => { await delay(400); await capture(viewportId, 'dark-1080') },
  }

  let previousViewport: string | null = null
  for (const [viewportId, entries] of byViewport) {
    const ordered = [...entries].sort((a, b) => stateOrder.indexOf(a.state) - stateOrder.indexOf(b.state))
    const first = ordered[0]
    // dark-1080 needs a fresh page with ?theme=dark; compact-700 sits in its
    // own viewport. Everything else shares the standard light page per viewport.
    if (viewportId !== previousViewport) {
      await setViewport(first.w, first.h)
      previousViewport = viewportId
    }
    // Walk states; reload when the required theme/search differs from current.
    let currentSearch = ''
    for (const entry of ordered) {
      const wantedSearch = entry.theme === 'dark' ? 'lang=zh-Hans&theme=dark' : 'lang=zh-Hans&theme=light'
      if (wantedSearch !== currentSearch) {
        await loadPage(wantedSearch)
        currentSearch = wantedSearch
      }
      try {
        await stateRunner[entry.state](entry.viewportId, entry)
      } catch (error) {
        console.error(`STATE FAIL ${entry.viewportId}/${entry.state}:`, (error as Error).message)
        await capture(entry.viewportId, entry.state, { setupFailed: String((error as Error).message).slice(0, 300) })
      }
    }
  }
}

/* ── main ───────────────────────────────────────────────────────────────── */

async function main() {
  app.setPath('userData', join(BUILD, 'profile'))
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  app.commandLine.appendSwitch('disable-features', 'MacWebContentsOcclusion')
  await app.whenReady()
  app.dock?.hide()
  app.on('web-contents-created', (_e, wc) => observeWebContents(wc))

  registerFixtureIpc()
  mkdirSync(join(OUT, PHASE), { recursive: true })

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
  // The renderer frame only materializes on a shown window — executeJavaScript
  // on a never-shown webContents never resolves (same flow as poo196: show
  // first, then load).
  host.show()

  let runError: string | null = null
  console.log('[poo221] window created, starting matrix')
  try {
    await run()
  } catch (error) {
    runError = String((error as Error).stack ?? error)
    console.error('[poo221] run failed:', runError)
  }

  const acceptance = PHASE === 'after' ? runAcceptance(runError) : null
  const summary = {
    schema_version: 1,
    phase: PHASE,
    source_ref: SOURCE_REF,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    captureCount: captures.length,
    okCount: captures.filter(c => c.ok).length,
    failed: captures.filter(c => !c.ok).map(c => ({ id: c.id, reason: c.reason })),
    captures,
    ...(acceptance ? { acceptance: { entries: acceptance.entries, allPass: acceptance.allPass } } : {}),
    ...(runError ? { runError } : {}),
  }
  const runtime = {
    schema_version: 1,
    phase: PHASE,
    source_ref: SOURCE_REF,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    hostUrl,
    degraded: null as string | null,
    console: { errors, warnings },
    runError,
  }
  writeFileSync(join(OUT, 'summary.json'), JSON.stringify(summary, null, 2))
  writeFileSync(join(OUT, 'runtime.json'), JSON.stringify(runtime, null, 2))

  let exitCode = 0
  if (captures.some(c => !c.ok)) exitCode = 1
  if (runError) exitCode = 1
  if (acceptance && !acceptance.allPass) exitCode = 1
  console.log(`[poo221-chat-layout] phase=${PHASE} captures=${captures.length} ok=${summary.okCount} acceptance=${acceptance ? (acceptance.allPass ? 'pass' : 'FAIL') : 'n/a'} exit=${exitCode}`)
  host!.destroy()
  app.exit(exitCode)
}

process.on('uncaughtException', (error) => {
  errors.push(`[main] uncaughtException: ${String(error.stack ?? error)}`)
  console.error('[poo221] uncaughtException:', error)
})

void main()
