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
 * exists post-change. `list-overlay` records `skipped:true` ONLY when the tree
 * has NO entry point at all (neither chat-session-list-toggle nor the
 * PROJ-UI-09 session-list-hover-zone); an entry point that EXISTS but fails to
 * reach its premise is a `setupFailed` capture (caught by no-setup-failures),
 * never a skip.
 *
 * POO-269 U8-G: the readiness probe accepts the frameless project tab shell
 * root as well as the TopBar (POO-249 unit 3 c344f51c7). `three-tabs`/
 * `three-tabs-hover` return Home through the production 返回首页 ×
 * (project-return-home-button, PanelSlot.tsx:79-106). `list-overlay` opens
 * the floating overlay through the PROJ-UI-09 left-edge hover trigger (the
 * PROJ-UI-10 toggle click now restores the permanent column). `focus-mode`
 * retirement is MEASURED from the DOM (both markers absent → retired; either
 * present → the driver runs). Scoring (review B): only EVALUATED captures
 * feed okCount/allPass/exit — retired/skipped/notRun are reported separately
 * and never inflate a green run. No acceptance threshold was changed.
 *
 * POO-240 U5 (first-entry evidence): a first-entry scenario group drives the
 * 企业首进 default-project flow over the fixture pm channels. The scenario
 * switches BOTH pm answers (pmListProjects + pmEnsureDefaultProject) per
 * dispatched state and records every ensure call (scope shape + name + the
 * answer) into the evidence JSON. First-entry loads carry `?entry=<scenario>`
 * so the host page starts on the Home tab (the entry flow runs from home);
 * legacy loads keep the auto-opened evidence tab. A MutationObserver installed
 * at dom-ready records whether `home-project-empty` (「还没有项目」) EVER
 * appeared during the entry. The `first-entry-restart` pair runs as TWO
 * Electron spawns over ONE shared profile (POO221_RESTART=1 in run.mjs): leg
 * "first" = 首进 (created, marker file persisted in the profile), leg
 * "reentry" = 退出 → 再进 (same profile: the TabShell tab snapshot restores
 * from localStorage, the fixture marker answers none/marked).
 */
import { app, BrowserWindow, ipcMain } from 'electron'
import { join } from 'node:path'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import {
  ACCOUNT_ID,
  DEFAULT_PROJECT_ID,
  ENTERPRISE_ID,
  PRODUCT_SPACE_ID,
  PROJECT_ID,
  defaultProjectSummary,
  initialAssets,
  initialCapabilities,
  listProjectsResponse,
  sessionsById,
} from './fixture-data'

const BUILD = process.env.POO221_BUILD_DIR || '/tmp/poo221-chat-layout/build'
const OUT = process.env.POO221_EVIDENCE_DIR || '/tmp/poo221-chat-layout/evidence'
const PHASE = (process.env.POO221_PHASE || 'before') as 'before' | 'after'
const SOURCE_REF = process.env.POO221_SOURCE_REF || 'unknown'
/** POO-240 U5: per-run userData (D11) — overridable so the restart flow can
 * hand ONE shared profile to two consecutive spawns. */
const PROFILE_DIR = process.env.POO221_PROFILE_DIR || join(BUILD, 'profiles', `${PHASE}-${process.pid}`)
const KEEP_PROFILE = process.env.POO221_KEEP_PROFILE === '1'
/** '' = plain run (full matrix, acceptance on); 'first' = restart leg 1
 * (capture-only, restart state only); 'reentry' = restart leg 2 (capture +
 * the restart-scoped acceptance entries only). */
const RESTART_STEP = (process.env.POO221_RESTART_STEP || '') as '' | 'first' | 'reentry'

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
  // POO-240 U5 (B.4): 「首页无『还没有项目』闪现」 is MEASURED, not eyeballed —
  // a MutationObserver records whether home-project-empty EVER appears during
  // the entry. Idempotent per document; every navigation creates a fresh
  // document/record. The probe also samples synchronously at install time, so
  // a face painted before dom-ready is still counted. Not relied on for any
  // legacy state.
  // POO-240 U5 review (item 3): the install RESULT lives in the page record —
  // a successful install stamps `record.observerInstalledAt`, and the
  // acceptance reads that timestamp (missing ⇒ notRun). The old code wrote a
  // separate window.__poo221FlashObserved flag nobody ever read.
  wc.on('dom-ready', () => {
    void wc.executeJavaScript(FLASH_OBSERVER_INSTALL, true).catch(() => {})
  })
}

/** Attaches the flash MutationObserver to the pre-seeded record (host.tsx
 * seeds `window.__poo221Flash` at module evaluation, before React's first
 * commit — this only adds the DOM observer and samples a synchronous check,
 * so even a face painted before the observer attaches is counted). A
 * successful install stamps the record itself — that stamp is the evidence
 * the acceptance consumes. */
const FLASH_OBSERVER_INSTALL = `(() => {
  const record = window.__poo221Flash
  if (!record) return { installed: false, reason: 'no pre-seeded record' }
  if (record.observerInstalledAt) return { installed: false, alreadyInstalled: true, appeared: record.appeared }
  record.observerInstalledAt = Date.now()
  const present = () => Boolean(document.querySelector('[data-testid="home-project-empty"]'))
  const check = () => {
    if (!present()) return
    if (!record.appeared) { record.appeared = true; record.firstAt = Date.now() }
    record.count += 1
  }
  check()
  const observer = new MutationObserver(check)
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true })
  return { installed: true, installedAt: record.observerInstalledAt }
})()`

/* ── POO-240 U5 first-entry scenario machinery ──────────────────────────── */

/** The fixture pm answers are switched per dispatched STATE (the run loop sets
 * `entryScenario` BEFORE the page load that triggers the entry hook). `legacy`
 * is the pre-POO-240 world the legacy capture matrix was authored against:
 * three-directory pmListProjects, ensure answers `none/observed` (inert — the
 * product never opens anything, whenever the answer lands). */
type EntryScenario = 'legacy' | 'first-entry-new' | 'first-entry-existing'
  | 'first-entry-create-failed' | 'first-entry-restart-first' | 'first-entry-restart-reentry'

const ENTRY_SCENARIO_BY_STATE: Record<string, EntryScenario> = {
  'first-entry-new-member': 'first-entry-new',
  'first-entry-existing-member': 'first-entry-existing',
  'first-entry-create-failed': 'first-entry-create-failed',
  'first-entry-restart': 'first-entry-restart-first',
  'first-entry-restart-reentry': 'first-entry-restart-reentry',
}

let entryScenario: EntryScenario = 'legacy'

/** POO-240 U5 review (item 7.6): the first-entry ensure answers are DELAYED by
 * this much to simulate the production command's wire round trips (marker +
 * list + create; see the fixture-pm comment below). Not a contract — a timing
 * simulation, recorded in every first-entry evidence JSON alongside the
 * 「未预置会话」 fact. */
const FIRST_ENTRY_ENSURE_DELAY_MS = 600

/** Per-load fixture call records (reset at every loadPage): the ensure input
 * (scope shape + name) and the answer, per dispatch A.2, plus the directory
 * read count. Read into the first-entry capture JSONs. */
let ensureCallsThisLoad: Array<{ at: string; input: { scope: unknown; name: unknown }; answer: Record<string, unknown> }> = []
let listCallsThisLoad = 0
/** Fixture-side premise problems (e.g. the restart reentry leg ran without the
 * marker the first leg should have persisted) — never silently ignored. */
const fixturePremiseGaps: string[] = []
/** Set when a fixture ensure answered `created` — subsequent pmListProjects
 * answers include the created project (the service would have written it). */
let createdDefaultProject: Record<string, unknown> | null = null

/** The fixture marker file lives INSIDE the profile dir (the product persists
 * its device-local default-project marker in userData too) — that is what
 * makes the restart flow's second leg a real re-entry. */
const MARKER_FILE = join(PROFILE_DIR, 'fixture-default-project-marker.json')

function writeFixtureMarker(project: Record<string, unknown>): void {
  try {
    mkdirSync(PROFILE_DIR, { recursive: true })
    writeFileSync(MARKER_FILE, JSON.stringify({
      marker: 'created',
      targetProjectId: DEFAULT_PROJECT_ID,
      project,
      writtenAt: new Date().toISOString(),
    }, null, 2))
  } catch (error) {
    fixturePremiseGaps.push(`fixture marker write failed (${MARKER_FILE}): ${String((error as Error).message)}`)
  }
}

function readFixtureMarker(): { targetProjectId: string; project: Record<string, unknown> } | null {
  try {
    const parsed = JSON.parse(readFileSync(MARKER_FILE, 'utf8')) as { targetProjectId: string; project: Record<string, unknown> }
    if (parsed && typeof parsed.targetProjectId === 'string' && parsed.project) return parsed
    return null
  } catch {
    return null
  }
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
  ipcMain.handle('fixture-pm', async (_e, method: string, input: Record<string, unknown>) => {
    switch (method) {
      case 'pmListProjects': {
        listCallsThisLoad++
        // POO-240 U5: legacy keeps the full three-project directory; the
        // first-entry scenarios answer the directory their premise names.
        if (entryScenario === 'legacy') return clone(listProjectsResponse())
        const projects: Array<Record<string, unknown>> = []
        if (entryScenario === 'first-entry-existing') {
          const onlyMain = listProjectsResponse({ onlyMain: true }) as { projects: Array<Record<string, unknown>> }
          projects.push(...onlyMain.projects)
        }
        if (entryScenario === 'first-entry-restart-reentry') {
          const marker = readFixtureMarker()
          if (marker) projects.push(marker.project)
        }
        if (createdDefaultProject) projects.push(createdDefaultProject)
        return {
          contractVersion: 'poo205-contract-r1',
          organizationEnterpriseId: ENTERPRISE_ID,
          projects,
        }
      }
      case 'pmEnsureDefaultProject': {
        // POO-240 U5 (A.1/A.2): scenario-switched answers; every call's input
        // (scope shape + name) and the answer are recorded for the evidence
        // JSON. Rejections would have to carry the polo-rpc-code: marker
        // (preload reCarryCoded) — every dispatched scenario resolves
        // normally instead: `create-failed` is an aborted RESULT per the P7
        // contract, not a thrown coded error.
        //
        // The answer is delayed 600ms in the first-entry scenarios: the real
        // command serializes marker + list + create wire round trips (P5's
        // timeout math assumes them), and the renderer's FIRST-ENTRY landing
        // must run AFTER NavigationContext's initial route restoration
        // (isSessionsReady's default `navigate(allSessions)` — measured at
        // ~100ms in this fixture). An instant fixture answer landed the
        // default project tab BEFORE that restoration and got re-homed by it
        // — a fixture-timing artifact, never a product face. Legacy answers
        // stay instant: the legacy matrix predates the entry flow and its
        // observed/none answer is inert whenever it lands.
        const rawInput = input as { scope?: unknown; name?: unknown }
        let answer: Record<string, unknown>
        if (entryScenario !== 'legacy') await delay(FIRST_ENTRY_ENSURE_DELAY_MS)
        switch (entryScenario) {
          case 'first-entry-new':
          case 'first-entry-restart-first': {
            const project = defaultProjectSummary(String(rawInput.name ?? ''), new Date().toISOString())
            createdDefaultProject = project
            if (entryScenario === 'first-entry-restart-first') writeFixtureMarker(project)
            answer = { outcome: 'created', project, targetProjectId: DEFAULT_PROJECT_ID }
            break
          }
          case 'first-entry-existing':
            answer = { outcome: 'none', reason: 'observed', targetProjectId: PROJECT_ID }
            break
          case 'first-entry-create-failed':
            answer = { outcome: 'aborted', reason: 'create-failed', errorCode: 'prj_service_unavailable' }
            break
          case 'first-entry-restart-reentry': {
            const marker = readFixtureMarker()
            if (!marker) {
              fixturePremiseGaps.push(`restart-reentry answered without a fixture marker (${MARKER_FILE}) — the 'first' leg did not persist state into this profile`)
            }
            answer = { outcome: 'none', reason: 'marked', targetProjectId: marker?.targetProjectId ?? null }
            break
          }
          case 'legacy':
          default:
            // Inert for the legacy capture matrix: the product settles with
            // `none/observed` and never opens anything.
            answer = { outcome: 'none', reason: 'observed', targetProjectId: PROJECT_ID }
            break
        }
        ensureCallsThisLoad.push({
          at: new Date().toISOString(),
          input: { scope: rawInput.scope, name: rawInput.name },
          answer: clone(answer),
        })
        return clone(answer)
      }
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

/** POO-240 U5 (D8, replaces the fixed settle delays): before a screenshot the
 * MEASURE probe is polled until two consecutive runs (≈250 ms apart) agree,
 * capped at ~6 s — fixed delays sampled mid-transition. Timeouts are warnings,
 * not failures: the capture proceeds and sceneStable still guards the texts. */
async function waitMeasuresStable(label: string, timeoutMs = 6000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  let previous: string | null = null
  while (Date.now() < deadline) {
    let current: string
    try {
      current = JSON.stringify(await js<Record<string, unknown>>(MEASURE_PROBE))
    } catch (error) {
      current = `err:${String((error as Error).message).slice(0, 80)}`
    }
    if (previous !== null && current === previous) return true
    previous = current
    await delay(250)
  }
  console.warn(`[poo221] measures did not settle within ${timeoutMs}ms: ${label}`)
  return false
}

/** POO-269 U8-G (review minor 1): first-screen captures were non-
 * deterministic — the pointer rested wherever the previous state left it
 * (hover buttons leaked into frames) and capture fired only 400ms after load.
 * Park the pointer on the top strip of the message viewport (falling back to
 * the content panel), horizontally centered, ≈56px (or 1/12 of the height)
 * below the element's top — inside the scroll content area, measured to avoid
 * the tab strip and header/button rows on the recorded scenes. Settling is
 * the measured-stability poll (D8), not a fixed sleep. */
async function parkPointerNeutralAndSettle() {
  const point = await js<{ x: number; y: number } | null>(`(() => {
    const c = document.querySelector('[data-panel-role="content"]')
    const vp = document.querySelector('[data-poo221-message-viewport]')
    const base = vp ?? c
    if (!base) return null
    const r = base.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + Math.min(56, r.height / 12)) }
  })()`)
  if (point) await mouseMoveTo(point.x, point.y)
  await waitMeasuresStable('park-pointer-neutral')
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
  // POO-240 U5: per-load fixture call logs — the first-entry capture JSONs
  // record what THIS entry triggered.
  ensureCallsThisLoad = []
  listCallsThisLoad = 0
  createdDefaultProject = null
  // Clean localStorage between loads: TabShell/AppShell persist tab strips and
  // sidebar prefs; each viewport must start from the production defaults. The
  // FIRST load skips this (no frame to run JS in yet; the profile is fresh) —
  // which is exactly what the restart-reentry leg needs: the previous leg's
  // TabShell tab snapshot must restore (POO-240 U5 restart flow).
  if (everLoaded) {
    try {
      await js('try { localStorage.clear(); sessionStorage.clear(); } catch {} true', 3000)
    } catch { /* keep loading regardless */ }
  }
  await host!.loadFile(join(BUILD, 'pages', 'host.html'), { search })
  hostUrl = host!.webContents.getURL()
  everLoaded = true
  console.log(`[poo221] loaded ${hostUrl}`)
  await ensureAppReady(search.includes('entry='))
}

async function ensureAppReady(entryMode = false) {
  // POO-269 U8-G: since POO-249 unit 3 (c344f51c7) the ACTIVE PROJECT tab is
  // frameless — TabShell renders NO TopBar there (TabShell.tsx:78,279) and
  // stamps `data-project-frameless="true"` on the shell root instead
  // (TabShell.tsx:272, rendered only after the hydration gate). Accept EITHER
  // readiness marker (app-topbar, TopBar.tsx:294 — OR the frameless shell
  // root) together with the content panel, so the probe is neutral across the
  // pre- and post-frameless trees; `runAcceptance()` never consults this
  // probe.
  const ok = await waitForDom('app mounted', domHas(`(document.querySelector('[data-testid="app-topbar"]') || document.querySelector('[data-project-frameless="true"]')) && document.querySelector('[data-panel-role="content"]')`), 25_000)
  if (!ok) throw new Error('harness host did not mount (topbar/frameless shell or content missing)')
  // POO-240 U5: first-entry loads start on the Home tab (no auto-opened
  // evidence session) — wait for the home surface and skip the legacy
  // trailing settle (the 首屏 shot must stay first-screen). Legacy loads keep
  // the evidence-session wait unchanged.
  // POO-240 U5 review (item 5): the old probe waited for
  // `home-project-create` — that button only renders when the AppShell
  // context supplies `onOpenCreateProject` (HomePage.tsx:1425), which the
  // harness fixture never does, so it NEVER appears in this fixture space:
  // every home-resident entry scenario waited out the full 15s (four WARNs
  // per run), and the landing scenarios' 首屏 only fired after the frameless
  // shell had already landed — the transition was never in frame. Wait for
  // the home projects SECTION instead (it mounts with the loading skeleton)
  // or the already-landed frameless shell.
  if (entryMode) {
    const home = await waitForDom('home surface rendered', domHas(`document.querySelector('[data-testid="home-projects"]') || document.querySelector('[data-project-frameless="true"]')`), 15_000)
    if (!home) console.warn('[poo221] WARN home surface not detected in entry mode')
    return
  }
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
   * ships (recorded with a reason citing the removing commit; retirement is
   * measured from the DOM first). */
  retired?: boolean
  /** POO-269 U8-G (review B): false for retired/skipped bookkeeping records —
   * they are not screenshots and must not inflate okCount, allPass or the exit
   * code. Only evaluated:true records are scored. */
  evaluated?: boolean
  /** POO-240 U5 (D13): a scheduled matrix entry that never produced a capture
   * record (the run aborted before it) — bookkeeping, not evaluated. */
  notRun?: boolean
  /** POO-240 U5: captured mid-transition on purpose (first-entry 首屏) — the
   * texts drift pair is skipped and ok scores png + probe/runtime errors. */
  transient?: boolean
  /** POO-240 U5: the first-entry probe record (FirstEntryFixtureRecord). */
  firstEntry?: unknown
  /** POO-240 U5 review (item 2): did the home-return capture actually drive
   * and land the production 返回首页 × path. */
  homeReturn?: { clicked: boolean; home: boolean }
  ok: boolean
  reason?: string
  measures?: Record<string, unknown>
  textsBefore?: Record<string, unknown>
  textsAfter?: Record<string, unknown>
  sceneStable?: boolean
}

const captures: CaptureRecord[] = []

/** `settle: false` skips the measured-stability poll (deliberate transient
 * shots); `transient: true` marks a capture taken DURING the entry transition
 * (the first-entry 首屏): the before/after texts pair is skipped because the
 * drift is the point — sceneStable is not assertable by construction, so `ok`
 * is scored on the png + absence of probe/runtime errors only.
 * `probeAfterShot` (POO-240 U5 review, item 1) is read IMMEDIATELY after the
 * frame grab, so the JSON evidence and the PNG are the same rendered frame —
 * the old first-entry flow read its probe BEFORE the settle wait, so the
 * recorded JSON could lag the screenshot across the very transition it
 * documents. */
async function capture(viewportId: string, state: string, extra?: Record<string, unknown>, options?: { settle?: boolean; transient?: boolean; probeAfterShot?: () => Promise<Record<string, unknown>> }): Promise<CaptureRecord> {
  const settle = options?.settle !== false
  const transient = options?.transient === true
  host!.show()
  host!.focus()
  if (settle) await waitMeasuresStable(state)
  const dir = join(OUT, PHASE, viewportId)
  mkdirSync(dir, { recursive: true })
  const errorCountBefore = errors.length
  let textsBefore: Record<string, unknown> | null = null
  let measures: Record<string, unknown> | null = null
  let png: Buffer | null = null
  let imageSize: { width: number; height: number } | null = null
  let textsAfter: Record<string, unknown> | null = null
  const failures: string[] = []
  let probeExtra: Record<string, unknown> | null = null
  try {
    // Measure first: it annotates the identified elements (data-poo221-*),
    // which the text probe's firstUserMessage read depends on.
    measures = await js<Record<string, unknown>>(MEASURE_PROBE)
    if (!transient) textsBefore = await js<Record<string, unknown>>(TEXT_PROBE)
    const image = await host!.capturePage()
    png = image.toPNG()
    imageSize = image.getSize()
    // Same-frame guarantee (review item 1): read the caller's probe right
    // after the frame grab, before anything else can move the scene.
    if (options?.probeAfterShot) probeExtra = await options.probeAfterShot()
    await delay(150)
    if (!transient) textsAfter = await js<Record<string, unknown>>(TEXT_PROBE)
  } catch (error) {
    failures.push(`probe/capture failed: ${String((error as Error).message).slice(0, 200)}`)
  }
  const sceneStable = transient ? true : textsBefore !== null && textsAfter !== null
    && JSON.stringify(textsBefore) === JSON.stringify(textsAfter)
  const captureErrors = errors.slice(errorCountBefore)
  const ok = failures.length === 0 && sceneStable && captureErrors.length === 0
  const record: CaptureRecord = {
    id: `${viewportId}/${state}`,
    viewport: viewportId,
    state,
    path: null,
    evaluated: true,
    ok,
    ...(transient ? { transient: true } : {}),
    ...(failures.length ? { reason: failures.join('; ') } : {}),
    ...(captureErrors.length ? { runtimeErrors: captureErrors.slice(0, 10) } : {}),
    ...(!transient && !sceneStable ? { reason: [`${state === 'three-tabs-hover' ? 'hover' : 'scene'} drift`, failures.join('; ')].filter(Boolean).join('; ') } : {}),
    measures: measures ?? undefined,
    textsBefore: textsBefore ?? undefined,
    textsAfter: textsAfter ?? undefined,
    ...(transient ? {} : { sceneStable }),
    ...(extra ?? {}),
    ...(probeExtra ?? {}),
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
  // POO-240 U5 (D8): the sidebar slide animation was a fixed 800ms sleep —
  // poll the measured probes until they settle instead.
  await waitMeasuresStable('list-hidden')
  await capture(viewportId, 'list-hidden')
  // restore: the same production shortcut, symmetric
  await pressMetaB()
  await waitMeasuresStable('list-hidden-restore')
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
  const toggle = await js<boolean>(domHas(`document.querySelector('[data-testid="chat-session-list-toggle"]')`))
  const hoverZone = await js<boolean>(domHas(`document.querySelector('[data-testid="session-list-hover-zone"]')`))
  if (!toggle && !hoverZone) {
    // POO-269 U8-G (review C): skipped is reserved for trees with NO entry
    // point at all (e.g. the permanent session-list column at wide viewports
    // renders neither the toggle nor the PROJ-UI-09 hover zone) — recorded,
    // not failed, never asserted vacuously.
    await recordStateUnavailable(viewportId, 'list-overlay', 'skipped: no session-list overlay entry point on this tree — neither chat-session-list-toggle nor the PROJ-UI-09 session-list-hover-zone exists (permanent session-list column)')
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
  let openedVia: string = 'none'
  if (hoverZone) {
    await mouseMoveTo(5, 400)
    openedVia = (await waitForDom('session list overlay open (hover zone)', overlayOpenProbe, 5000)) ? 'hover-zone' : 'none'
  } else {
    await clickSelector('[data-testid="chat-session-list-toggle"]')
    openedVia = (await waitForDom('session list overlay open (toggle click)', overlayOpenProbe, 5000)) ? 'toggle-click' : 'none'
  }
  if (openedVia === 'none') {
    // POO-269 U8-G (review C): an entry point EXISTS but did not open the
    // overlay — that is a FAILED setup (the production entry is broken on
    // this tree; no-setup-failures must catch it), NOT a skip. skipped is
    // reserved for trees with no entry point at all.
    await capture(viewportId, 'list-overlay', { setupFailed: 'overlay did not open' })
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

/** POO-269 U8-G (review B): record a state that CANNOT run on the current
 * tree, without interacting: `skipped` (no premise object / entry point) or
 * `retired` (the functionality was removed from the product — retirement is
 * MEASURED from the DOM first, see the focus-mode state runner). The record
 * is NOT a screenshot: `evaluated:false` + `ok:false` keep it out of okCount,
 * allPass and the exit code — bookkeeping never inflates a green run. */
async function recordStateUnavailable(viewportId: string, state: string, reason: string, kind: 'skipped' | 'retired' = 'skipped') {
  const record: CaptureRecord = {
    id: `${viewportId}/${state}`,
    viewport: viewportId,
    state,
    path: null,
    skipped: true,
    ...(kind === 'retired' ? { retired: true } : {}),
    evaluated: false,
    ok: false,
    reason,
  }
  const dir = join(OUT, PHASE, viewportId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${state}.json`), JSON.stringify({ schema_version: 1, captured_at: new Date().toISOString(), phase: PHASE, source_ref: SOURCE_REF, url: hostUrl, ...record }, null, 2))
  captures.push(record)
  console.log(`CAPTURE ${kind.toUpperCase()}  ${viewportId}/${state} not-evaluated (${reason})`)
}

async function stateThreeTabsDefault(viewportId: string) {
  await js<boolean>('window.__poo221.openTabs()')
  // FX3 (P2-10): the fixture space is ENTERPRISE — the Polo tab is not a
  // surface, so the visible strip after openTabs() is the three project tabs
  // (the old `>= 4` assumed a Polo tab in the strip and never hit, on the
  // baseline tree too).
  // POO-269 U8-G (review A): openTabs() leaves the LAST project tab active,
  // and since POO-249 unit 3 (c344f51c7) an active project tab is frameless —
  // no app-topbar strip exists there. The production way back to Home is the
  // content panel header's 「返回首页」 ×: project-return-home-button
  // (PanelSlot.tsx:79-106 — single panel + active project tab → handleClose
  // calls activateHome(); activateHome touches only activeTabId, so the strip
  // KEEPS its three project tabs). Home keeps the TopBar, so the SAME
  // assertion object (app-topbar nav > div >= 3) is measurable. (⌘1/⌘T would
  // be shadowed here anyway: the ActionRegistry's capture-phase hotkey
  // handler answers mod+1 as nav.focusSidebar and mod+t as
  // app.newChatInPanel before TabShell's bubble-phase handler runs — existing
  // product behavior, recorded here so nobody re-introduces the shortcut
  // path believing it drives Home.)
  // POO-240 U5 (D12): the premise is confirmed BEFORE the way-home click —
  // the openTabs() tab must have mounted the frameless shell root first. A
  // missing shell OR a missing 返回首页 × on a mounted shell is a FAILED
  // setup (no-setup-failures catches it) — `skipped` is reserved for trees
  // with no entry point at all, never for a reachable premise that broke.
  const frameless = await js<boolean>(domHas(`document.querySelector('[data-project-frameless="true"]')`))
  if (!frameless) {
    await capture(viewportId, 'three-tabs', { setupFailed: 'premise tab did not mount: [data-project-frameless="true"] absent after openTabs()' })
    return
  }
  const clicked = await clickSelector('[data-testid="project-return-home-button"]')
  const opened = clicked
    ? await waitForDom('≥3 tabs in strip on home', domHas(`document.querySelectorAll('[data-testid="app-topbar"] nav > div').length >= 3`), 6000)
    : false
  await delay(600)
  if (!clicked) {
    await capture(viewportId, 'three-tabs', { setupFailed: 'project-return-home-button (PanelSlot.tsx:79-106 返回首页 ×) not present although the frameless shell is mounted — no production click path back to Home (POO-249 unit 3 c344f51c7)' })
    return
  }
  if (!opened) {
    // The production click landed but the measured state did not materialize
    // — a FAILED setup, not a skip (review A/C: reachable premise that does
    // not materialize must be caught by no-setup-failures).
    await capture(viewportId, 'three-tabs', { setupFailed: 'project-return-home-button clicked but the tab strip (app-topbar nav > div >= 3) did not surface on Home' })
    return
  }
  await capture(viewportId, 'three-tabs')
}

async function stateThreeTabsHover(viewportId: string) {
  // POO-269 U8-G (review A): same Home premise as three-tabs — the strip is
  // measured on the Home tab (frameless project tabs render no TopBar since
  // POO-249 unit 3 c344f51c7). openTabs() is idempotent (open-or-focus); the
  // 返回首页 × re-homes without touching the strip.
  await js<boolean>('window.__poo221.openTabs()')
  // POO-240 U5 (D12): same premise discipline as three-tabs — confirm the
  // frameless shell root first; any broken premise is a setupFailed capture,
  // not a skip.
  const frameless = await js<boolean>(domHas(`document.querySelector('[data-project-frameless="true"]')`))
  if (!frameless) {
    await capture(viewportId, 'three-tabs-hover', { setupFailed: 'premise tab did not mount: [data-project-frameless="true"] absent after openTabs()' })
    return
  }
  const clicked = await clickSelector('[data-testid="project-return-home-button"]')
  const stripReady = clicked
    ? await waitForDom('tab strip present on home', domHas(`document.querySelectorAll('[data-testid="app-topbar"] nav > div').length >= 1`), 6000)
    : false
  if (!clicked) {
    await capture(viewportId, 'three-tabs-hover', { setupFailed: 'project-return-home-button (PanelSlot.tsx:79-106 返回首页 ×) not present although the frameless shell is mounted — no production click path back to Home (POO-249 unit 3 c344f51c7)' })
    return
  }
  if (!stripReady) {
    await capture(viewportId, 'three-tabs-hover', { setupFailed: 'project-return-home-button clicked but the topbar tab strip did not surface on Home' })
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
// ("remove user focus mode client-wide, keep standalone focused window"). The
// retirement is MEASURED (review B): the state runner probes the DOM first
// and only records `retired` when BOTH production markers are absent
// (chat-focus-toggle AND data-workbench-focus); on any tree that still ships
// either marker the real driver below RUNS. Do NOT delete the driver and do
// NOT re-point its assertion at a passing constant — the state must stay
// visibly retired in the evidence, never silently green.
const FOCUS_MODE_RETIRED_REASON = 'retired: POO-249 unit 2 d85bf443a 移除专注模式 (focus mode removed client-wide in commit d85bf443a7f037a9198c7cfd446a44df9d22b6bd; measured: neither chat-focus-toggle nor data-workbench-focus is present in the DOM)'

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

/* ── POO-240 U5 first-entry states ──────────────────────────────────────── */

/** First-entry DOM probe (POO-240 U5 B.3): frameless/topbar faces, tab strip
 * listing, home project-area markers, dialog/alert nodes, and the flash
 * recorder (home-project-empty appearances, B.4). */
const FIRST_ENTRY_PROBE = `(() => {
  const frameless = Boolean(document.querySelector('[data-project-frameless="true"]'))
  const topbar = document.querySelector('[data-testid="app-topbar"]')
  const strip = topbar ? [...topbar.querySelectorAll('nav > div')].map((el) => ({
    title: ((el.innerText || '').trim().split('\\n')[0] || '').slice(0, 30),
    active: String(el.className).includes('bg-background'),
  })) : []
  const q = (s) => document.querySelector(s)
  const markers = {
    homeProjects: Boolean(q('[data-testid="home-projects"]')),
    homeProjectLoading: Boolean(q('[data-testid="home-project-loading"]')),
    homeProjectEmpty: Boolean(q('[data-testid="home-project-empty"]')),
    homeProjectCreate: Boolean(q('[data-testid="home-project-create"]')),
    homeProjectError: Boolean(q('[data-testid="home-project-error"]')),
    homeProjectCards: document.querySelectorAll('[data-testid="home-project-card"]').length,
    firstCardTitle: ((q('[data-testid="home-project-card"]')?.innerText || '').trim().split('\\n')[0] || '').slice(0, 40) || null,
  }
  // POO-240 U5 review (item 7.3) + follow-up (review-2 item 4): markers of
  // the empty-conversation face on the landed default project.
  // projectComposerHelp (FreeFormInput.tsx:2366, projectComposer mode only)
  // is the DISTINGUISHING marker — project-entry-empty
  // (ProjectConversationEmptyState.tsx:447, MainContentPanel.tsx:542) is the
  // product's named face but NOT distinguishing: it is also true on the Home
  // surface (the home-return / existing-member / create-failed probes all
  // read true), so it is recorded for context only. The composer IS present
  // on this face — via FreeFormInput's own data-tutorial=chat-input
  // (FreeFormInput.tsx:2080), which the probe's composer field reads; only
  // the ChatInputZone data-testid=chat-input wrapper (ChatInputZone.tsx:168)
  // is absent because the face mounts FreeFormInput directly.
  const conversationFace = {
    projectEntryEmpty: Boolean(q('[data-testid="project-entry-empty"]')),
    projectComposerHelp: Boolean(q('[data-testid="project-composer-help"]')),
  }
  // POO-240 U5 review (item 4): the product's own modal signal is
  // [role="dialog"] (AppShell.tsx:1318,1592 gate on exactly that selector;
  // e.g. the project composer help panel, FreeFormInput.tsx:2091, renders
  // role="dialog" with no native dialog element), and the host's sonner
  // Toaster paints [data-sonner-toast] — both were invisible to the old
  // dialog[open] / [role=alertdialog] / [role=alert] list.
  // Review-2 follow-up (item 5): record WHICH selector matched, not just the
  // count — a red no-dialog assertion must say what it hit.
  const dialogSelectors = ['dialog[open]', '[role="dialog"]', '[role="alertdialog"]', '[role="alert"]', '[data-sonner-toast]']
  const dialogHits = dialogSelectors.filter((s) => document.querySelector(s))
  const dialogs = dialogSelectors.reduce((n, s) => n + document.querySelectorAll(s).length, 0)
  const content = q('[data-panel-role="content"]')
  const contentTitle = ((content?.querySelector('header, [role="banner"], h1, h2, h3')?.innerText || '').trim().split('\\n')[0] || '').slice(0, 60) || null
  const composer = Boolean(q('[data-tutorial="chat-input"]'))
  let entryAtom = null
  try {
    const b = window.__poo221
    const store = b && b.store
    const atom = b && b.defaultProjectEntryStateAtom
    if (store && atom) entryAtom = store.get(atom)
  } catch { entryAtom = { error: 'probe read failed' } }
  return { frameless, hasTopbar: Boolean(topbar), strip, markers, conversationFace, dialogHits, dialogs, contentTitle, composer, entryAtom, flash: window.__poo221Flash ?? null }
})()`

interface FirstEntryProbe {
  frameless: boolean
  hasTopbar: boolean
  strip: Array<{ title: string; active: boolean }>
  markers: { homeProjects: boolean; homeProjectLoading: boolean; homeProjectEmpty: boolean; homeProjectCreate: boolean; homeProjectError: boolean; homeProjectCards: number; firstCardTitle: string | null }
  conversationFace: { projectEntryEmpty: boolean; projectComposerHelp: boolean }
  dialogs: number
  /** Review-2 follow-up (item 5): which no-dialog selectors matched (empty
   * array = clean page; a red dialogs assertion reads this first). */
  dialogHits: string[]
  contentTitle: string | null
  composer: boolean
  /** The Plan-named 「判定中」 atom (defaultProjectEntryStateAtom), read from
   * the page's harness store — the entry decision's ground truth. */
  entryAtom: Record<string, Record<string, unknown>> | null
  flash: { appeared: boolean; firstAt: number | null; count: number; installedAt: number; observerInstalledAt?: number; readyStateAtInstall: string; activeTabTimeline?: Array<{ at: number; tab: string | null; tabId: string; url: string }>; tabIdWrites?: Array<{ at: number; tabId: string; via: string }> } | null
}

/** zh-Hans display name of the default project (packages/shared/src/i18n/
 * locales/zh-Hans.json "defaultProject.name") — the runs pin lang=zh-Hans. */
const DEFAULT_PROJECT_NAME_ZH = '默认项目'

type FirstEntryFixtureRecord = {
  ensureCalls: Array<{ at: string; input: { scope: unknown; name: unknown }; answer: Record<string, unknown> }>
  listCalls: number
  premiseGaps: string[]
  /** POO-240 U5 review (item 7.6): the two fixture facts a reader needs to
   * interpret the entry timeline — the simulated ensure-answer delay (0 for
   * the legacy matrix) and whether sessions were pre-seeded for the load
   * (first-entry loads seed NONE: a first-entry enterprise member has no
   * conversations; see host.tsx FIRST_ENTRY_MODE). */
  timing: { ensureAnswerDelayMs: number; sessionsSeeded: boolean }
  probe: FirstEntryProbe
}

function firstEntryFixtureRecord(probe: FirstEntryProbe): FirstEntryFixtureRecord {
  return {
    ensureCalls: ensureCallsThisLoad,
    listCalls: listCallsThisLoad,
    premiseGaps: [...fixturePremiseGaps],
    timing: {
      ensureAnswerDelayMs: entryScenario === 'legacy' ? 0 : FIRST_ENTRY_ENSURE_DELAY_MS,
      sessionsSeeded: entryScenario === 'legacy',
    },
    probe,
  }
}

/** The premise each scenario waits for after the page load: the `created`
 * scenarios land the frameless default-project tab; every home-resident
 * scenario waits out the pending skeleton until the empty face or cards
 * render. */
function firstEntrySettledProbe(scenario: EntryScenario): string {
  if (scenario === 'first-entry-new' || scenario === 'first-entry-restart-first') {
    return domHas(`document.querySelector('[data-project-frameless="true"]')`)
  }
  return domHas(`!document.querySelector('[data-testid="home-project-loading"]') && (Boolean(document.querySelector('[data-testid="home-project-empty"]')) || document.querySelectorAll('[data-testid="home-project-card"]').length > 0)`)
}

/** Shared runner for the first-entry states. The page is already loaded with
 * ?entry=<scenario> (the run loop drove loadPage with the right search), the
 * hook has fired during loadPage's readiness wait. Captures: 首屏 (transient —
 * with the readiness probe fixed (review item 5) this IS the pre-landing
 * transition frame: the home surface with the 判定中/loading skeleton, before
 * the 600ms-delayed ensure answer lands), settled page with full probes, and —
 * for the landing scenarios — the production 返回首页 × detour evidencing the
 * tab strip and the home project area. Every firstEntry probe is read INSIDE
 * capture() right after the frame grab (review item 1) — JSON and PNG are the
 * same frame. */
async function stateFirstEntry(viewportId: string, state: string, scenario: EntryScenario): Promise<void> {
  const landsProject = scenario === 'first-entry-new' || scenario === 'first-entry-restart-first'
  const readFirstEntryProbe = async (): Promise<Record<string, unknown>> =>
    ({ firstEntry: firstEntryFixtureRecord(await js<FirstEntryProbe>(FIRST_ENTRY_PROBE)) })
  // 1. 首屏: the transient face right after the home surface mounts (B.3) —
  //    for every entry scenario this is now the pre-decision frame.
  await capture(viewportId, state, { firstScreen: true }, { settle: false, transient: true })
  // 2. wait for the entry decision to settle, then the settled capture with
  //    the full first-entry probe record (fixture calls + flash).
  const settled = await waitForDom(`${state} settled`, firstEntrySettledProbe(scenario), 15_000)
  if (!settled) console.warn(`[poo221] WARN ${state}: entry decision did not settle (probe timeout)`)
  await capture(viewportId, `${state}-settled`, undefined, { probeAfterShot: readFirstEntryProbe })
  // 3. landing scenarios only: back through the production 返回首页 × to
  //    evidence the tab strip (项目页签) and the home project area with the
  //    default project card. (The restart-first leg skips the detour: the
  //    leg must leave the landing snapshot + localStorage untouched for the
  //    reentry leg.)
  if (landsProject && scenario !== 'first-entry-restart-first') {
    const clicked = await clickSelector('[data-testid="project-return-home-button"]')
    if (!clicked) {
      // POO-240 U5 review (item 7.4) + follow-up (review-2 item 1): the return
      // path was not driven because the in-panel 返回首页 × is not on screen —
      // the entry did not LAND a project tab in this phase (the baseline tree
      // HAS the button: the before-phase three-tabs state clicks it). That is
      // the file-header `skipped` classification (no entry point on this
      // tree/phase), recorded via recordStateUnavailable like the other
      // no-premise states: no PNG, not evaluated, and the log line reads
      // CAPTURE SKIPPED. The previous version pushed a capture()-built
      // notRun record WITH a PNG+path — inconsistent with D13's notRun
      // definition and logged as FAIL. Note: on the after tree a skipped
      // record here still reddens acceptance (home-return-clean needs the
      // capture), which is the intended verdict for a missing detour.
      await recordStateUnavailable(viewportId, `${state}-home-return`, 'skipped: 返回首页 × (project-return-home-button) not on screen — the entry did not land a project tab in this phase, so no in-panel return button exists to click (the button itself is on this tree: before-phase three-tabs drives it)', 'skipped')
    } else {
      const home = await waitForDom('back on home', domHas(`document.querySelector('[data-testid="app-topbar"]') && document.querySelector('[data-testid="home-projects"]')`), 6000)
      if (!home) console.warn(`[poo221] WARN ${state}: 返回首页 × did not re-home (clicked=${clicked})`)
      await capture(viewportId, `${state}-home-return`, {
        homeReturn: { clicked, home },
      }, { probeAfterShot: readFirstEntryProbe })
    }
  }
  // 4. restart-first only: let Chromium flush the localStorage tab snapshot
  //    (the reentry leg's strip restore reads it across the process restart).
  if (scenario === 'first-entry-restart-first') await delay(2500)
}

/* ── acceptance assertions (PHASE=after) ────────────────────────────────── */

/** POO-269 U8-G (review B): `retired` = the asserted functionality was
 * measured absent from the product DOM (POO-249); `notRun` = the run aborted
 * or the premise data is missing. Neither is a pass — `allPass` is computed
 * over EVALUATED entries only (allPass excludes retired/notRun), and the
 * summary reports the counts separately. */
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

  // POO-240 U5: the restart legs (first/reentry) carry ONLY their own state's
  // captures — the legacy entries below would all fail on missing premise
  // data. The reentry leg is judged by the restart-scoped entries at the
  // bottom; the first leg now gets its own new-member-derived set (review
  // item 7.2); plain runs (RESTART_STEP='') judge legacy + first-entry
  // entries.
  const restartOnly = RESTART_STEP === 'reentry'
  const plainRun = RESTART_STEP === ''
  const restartFirst = RESTART_STEP === 'first'
  if (plainRun) {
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
      ? { id: 'large-viewport-no-regression/1440x900', pass: false, notRun: true, detail: `not-run: before/after measures unavailable (before=${beforeHeight} after=${after}) — the before phase must run into the same evidence directory` }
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
      // POO-240 U5 (D9): retired entries are NOT passes — `pass: true,
      // retired: true` would read as pass to any consumer that checks `pass`
      // directly. allPass already excludes retired entries, so the verdict is
      // unchanged; the flag now says what the record is.
      entries.push({ id: `focus-mode-strips-chrome/${vp}`, pass: false, retired: true, detail: FOCUS_MODE_RETIRED_REASON })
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
  }
  // POO-240 U5 (B.5): first-entry acceptance — ONLY added entries; every
  // legacy entry above is untouched. The three live first-entry scenarios run
  // at 1440×900 and 1080×895 in plain runs; the restart reentry entries are
  // judged in the dedicated reentry leg only, and the restart FIRST leg gets
  // the new-member set against its own `first-entry-restart` captures (review
  // item 7.2 — it previously had NO acceptance at all).
  const scopedEnsure = (calls: FirstEntryFixtureRecord['ensureCalls']): { pass: boolean; detail: string } => {
    const input = calls[0]?.input as { scope?: Record<string, unknown>; name?: unknown } | undefined
    const scope = input?.scope ?? null
    const name = input?.name
    const pass = calls.length === 1
      && Boolean(scope)
      && (scope as Record<string, unknown>).accountId === ACCOUNT_ID
      && (scope as Record<string, unknown>).productSpaceId === PRODUCT_SPACE_ID
      && (scope as Record<string, unknown>).organizationEnterpriseId === ENTERPRISE_ID
      && typeof name === 'string' && (name as string).trim().length > 0
    return { pass, detail: `ensureCalls=${calls.length} scope=${JSON.stringify(scope)} name=${JSON.stringify(name ?? null)}` }
  }
  /** POO-240 U5 review (items 2/3/7.2/7.3): the 首进·新成员 judgement set —
   * shared by plain runs (`first-entry-new-member` captures) and the restart
   * first leg (`first-entry-restart` captures, which previously had no
   * acceptance). Asserts ensure-once/enterprise-scope, the landed default
   * project (frameless + no topbar + composer + empty-conversation face
   * markers), and no 「还没有项目」 flash — the flash assertion reads the
   * OBSERVER INSTALL TIMESTAMP the flash record carries since review item 3:
   * a record without it means the observer never installed (missing
   * evidence), which is notRun, never a vacuous pass. `homeReturnEntry` adds
   * the explicit home-return acceptance (review item 2) when the leg drove
   * the return path (plain runs only — the restart-first leg must not touch
   * the snapshot). */
  const pushNewMemberEntries = (vp: string, captureState: string, entries: AcceptanceEntry[], homeReturnState?: string) => {
    const fe = (id: string) => (byId.get(id)?.firstEntry ?? null) as FirstEntryFixtureRecord | null
    {
      const rec = fe(`${vp}/${captureState}`)
      const ensure = scopedEnsure(rec?.ensureCalls ?? [])
      entries.push({ id: `first-entry-new-member-ensure-once-enterprise-scope/${vp}`, pass: ensure.pass, detail: ensure.detail })
    }
    {
      const cap = byId.get(`${vp}/${captureState}`)
      const m = cap?.measures as Record<string, unknown> | undefined
      const tb = topbar(m)
      const topbarAbsent = !tb || tb.height === 0 || tb.display === 'none' || (tb as { hidden?: boolean }).hidden === true
      const probe = fe(`${vp}/${captureState}`)?.probe
      const pass = probe?.frameless === true && topbarAbsent && probe.composer === true
        && Boolean(probe.contentTitle && probe.contentTitle.includes(DEFAULT_PROJECT_NAME_ZH))
      entries.push({ id: `first-entry-new-member-lands-default-project-empty-state/${vp}`, pass, detail: `frameless=${Boolean(probe?.frameless)} topbarAbsent=${topbarAbsent} composer=${Boolean(probe?.composer)} contentTitle=${JSON.stringify(probe?.contentTitle ?? null)}` })
    }
    {
      // POO-240 U5 review (item 7.3) + follow-up (review-2 item 4): the
      // empty conversation face is asserted on the DISTINGUISHING marker
      // only — project-composer-help renders in projectComposer mode, i.e. a
      // project page without conversations. project-entry-empty is context:
      // it is also true on Home and must not carry the assertion.
      const probe = fe(`${vp}/${captureState}`)?.probe
      const face = probe?.conversationFace
      const pass = face?.projectComposerHelp === true
      entries.push({ id: `first-entry-new-member-conversation-empty-face-markers/${vp}`, pass, detail: `projectComposerHelp=${Boolean(face?.projectComposerHelp)} (distinguishing, FreeFormInput.tsx:2366) projectEntryEmpty=${Boolean(face?.projectEntryEmpty)} (context only — also true on Home)` })
    }
    {
      const probe = fe(`${vp}/${captureState}`)?.probe
      const flash = probe?.flash ?? null
      if (typeof flash?.observerInstalledAt !== 'number') {
        // Review item 3: the observer never stamped the record — the
        // 「没有闪现」 claim is unmeasured, so this entry is notRun (not a
        // pass, not silently dropped).
        entries.push({ id: `first-entry-new-member-no-empty-flash/${vp}`, pass: false, notRun: true, detail: `not-run: flash observer never installed (observerInstalledAt missing; record=${JSON.stringify(flash ? { appeared: flash.appeared, count: flash.count } : null)})` })
      } else {
        entries.push({ id: `first-entry-new-member-no-empty-flash/${vp}`, pass: flash.appeared === false, detail: `flashAppeared=${String(flash.appeared)} observerInstalledAt=${flash.observerInstalledAt} flashCount=${flash.count}` })
      }
    }
    if (homeReturnState) {
      const cap = byId.get(`${vp}/${homeReturnState}`)
      const probe = fe(`${vp}/${homeReturnState}`)?.probe
      const homeReturn = cap?.homeReturn
      const flash = probe?.flash ?? null
      if (!cap || !probe) {
        // Review item 2: a missing record or capture is RED — no evidence, no
        // pass (and not bookkeeping-notRun either: this evidence MUST exist in
        // a plain after-run).
        entries.push({ id: `first-entry-new-member-home-return-clean/${vp}`, pass: false, detail: `missing home-return evidence: capture=${Boolean(cap)} firstEntry=${Boolean(probe)}` })
      } else if (typeof flash?.observerInstalledAt !== 'number') {
        // Review-2 follow-up (item 3): the whole-process 不闪 conjunct is
        // unmeasured without the observer — the entry must not pass on a
        // vacuous appeared===false. Bookkeeping notRun, never ok.
        entries.push({ id: `first-entry-new-member-home-return-clean/${vp}`, pass: false, notRun: true, detail: `not-run: flash observer never installed (observerInstalledAt missing) — the 不闪 conjunct of this entry is unmeasured` })
      } else {
        const stripHasDefault = (probe.strip ?? []).some(t => t.title.includes(DEFAULT_PROJECT_NAME_ZH))
        const pass = Boolean(cap.ok) && homeReturn?.clicked === true && homeReturn?.home === true
          && flash.appeared === false
          && probe.markers.homeProjectEmpty === false
          && (probe.markers.homeProjectCards ?? 0) >= 1
          && stripHasDefault
        entries.push({ id: `first-entry-new-member-home-return-clean/${vp}`, pass, detail: `homeReturnOk=${Boolean(cap.ok)} clicked=${String(homeReturn?.clicked ?? false)} reHomed=${String(homeReturn?.home ?? false)} flashAppeared=${String(flash.appeared)} observerInstalledAt=${flash.observerInstalledAt} homeEmpty=${Boolean(probe.markers.homeProjectEmpty)} cards=${probe.markers.homeProjectCards ?? -1} firstCard=${JSON.stringify(probe.markers.firstCardTitle ?? null)} strip=${JSON.stringify(probe.strip ?? null)}` })
      }
    }
  }
  if (plainRun) {
    const fe = (id: string) => (byId.get(id)?.firstEntry ?? null) as FirstEntryFixtureRecord | null
    for (const vp of ['1080x895', '1440x900']) {
      pushNewMemberEntries(vp, 'first-entry-new-member-settled', entries, 'first-entry-new-member-home-return')
      {
        const cap = byId.get(`${vp}/first-entry-new-member-home-return`)
        const probe = fe(`${vp}/first-entry-new-member-home-return`)?.probe
        const stripHasDefault = (probe?.strip ?? []).some(t => t.title.includes(DEFAULT_PROJECT_NAME_ZH))
        entries.push({ id: `first-entry-new-member-strip-retains-default-tab/${vp}`, pass: Boolean(cap?.ok) && probe?.hasTopbar === true && stripHasDefault, detail: `homeReturnOk=${Boolean(cap?.ok)} hasTopbar=${Boolean(probe?.hasTopbar)} strip=${JSON.stringify(probe?.strip ?? null)}` })
      }
      {
        const rec = fe(`${vp}/first-entry-existing-member-settled`)
        const ensure = scopedEnsure(rec?.ensureCalls ?? [])
        entries.push({ id: `first-entry-existing-member-ensure-once-enterprise-scope/${vp}`, pass: ensure.pass, detail: ensure.detail })
      }
      {
        const probe = fe(`${vp}/first-entry-existing-member-settled`)?.probe
        const pass = probe?.hasTopbar === true && probe?.frameless === false
          && probe?.markers.homeProjectEmpty === false && (probe?.markers.homeProjectCards ?? 0) >= 1
        entries.push({ id: `first-entry-existing-member-settled-on-home/${vp}`, pass, detail: `hasTopbar=${Boolean(probe?.hasTopbar)} frameless=${Boolean(probe?.frameless)} empty=${Boolean(probe?.markers.homeProjectEmpty)} cards=${probe?.markers.homeProjectCards ?? -1}` })
      }
      {
        // 「界面与『前』相位一致（量测相同）」: the settled home chrome must
        // measure identically to the before-phase same state.
        const after = byId.get(`${vp}/first-entry-existing-member-settled`)?.measures as Record<string, unknown> | undefined
        const before = readBeforeMeasure(vp, 'first-entry-existing-member-settled') as Record<string, unknown> | null
        const rect = (m: Record<string, unknown> | null | undefined, key: string) =>
          (m?.[key] ?? null) as { top?: number; width?: number; height?: number } | null
        const keys = ['topbar', 'chatColumn', 'navigator', 'sidebar']
        if (!after || !before) {
          entries.push({ id: `first-entry-existing-member-home-matches-before/${vp}`, pass: false, notRun: true, detail: `not-run: before/after measures unavailable (before=${Boolean(before)} after=${Boolean(after)}) — the before phase must run into the same evidence directory` })
        } else {
          const diffs = keys
            .map(key => ({ key, a: rect(after, key), b: rect(before, key) }))
            .filter(({ a, b }) => !a !== !b || (a && b && (Math.round(a.width ?? -1) !== Math.round(b.width ?? -1) || Math.round(a.height ?? -1) !== Math.round(b.height ?? -1) || Math.round(a.top ?? -1) !== Math.round(b.top ?? -1))))
            .map(({ key, a, b }) => `${key}: after=${JSON.stringify(a)} before=${JSON.stringify(b)}`)
          entries.push({ id: `first-entry-existing-member-home-matches-before/${vp}`, pass: diffs.length === 0, detail: diffs.length === 0 ? `topbar/chatColumn/navigator/sidebar identical to before` : diffs.join('; ') })
        }
      }
      {
        const rec = fe(`${vp}/first-entry-create-failed-settled`)
        const ensure = scopedEnsure(rec?.ensureCalls ?? [])
        entries.push({ id: `first-entry-create-failed-ensure-once-enterprise-scope/${vp}`, pass: ensure.pass, detail: ensure.detail })
      }
      {
        const probe = fe(`${vp}/first-entry-create-failed-settled`)?.probe
        const entry = (probe?.entryAtom ?? null) as Record<string, Record<string, unknown>> | null
        const entrySummary = entry ? Object.values(entry).map(v => `${String(v.status)}/${String(v.outcome)}`).join(',') : 'unreadable'
        const pass = probe?.hasTopbar === true && probe?.frameless === false && (probe?.dialogs ?? 1) === 0
          && probe?.markers.homeProjectError === false
          && (probe?.markers.homeProjectEmpty === true || (probe?.markers.homeProjectCards ?? 0) > 0)
        entries.push({ id: `first-entry-create-failed-home-no-dialog-normal-area/${vp}`, pass, detail: `hasTopbar=${Boolean(probe?.hasTopbar)} frameless=${Boolean(probe?.frameless)} dialogs=${probe?.dialogs ?? -1} dialogHits=${JSON.stringify(probe?.dialogHits ?? null)} errorFace=${Boolean(probe?.markers.homeProjectError)} empty=${Boolean(probe?.markers.homeProjectEmpty)} cards=${probe?.markers.homeProjectCards ?? -1} loading=${Boolean(probe?.markers.homeProjectLoading)} entryAtom=${entrySummary}` })
      }
    }
  }
  if (restartOnly) {
    const fe = (id: string) => (byId.get(id)?.firstEntry ?? null) as FirstEntryFixtureRecord | null
    {
      const rec = fe('1080x895/first-entry-restart-reentry-settled')
      const calls = rec?.ensureCalls ?? []
      const answer = calls[0]?.answer as { outcome?: string; reason?: string; targetProjectId?: string | null } | undefined
      const pass = calls.length === 1 && answer?.outcome === 'none' && answer?.reason === 'marked'
        && answer?.targetProjectId === DEFAULT_PROJECT_ID && (rec?.premiseGaps.length ?? 1) === 0
      entries.push({ id: 'first-entry-restart-reentry-ensure-marked-once/1080x895', pass, detail: `ensureCalls=${calls.length} answer=${JSON.stringify(answer ?? null)} premiseGaps=${JSON.stringify(rec?.premiseGaps ?? null)}` })
    }
    {
      const probe = fe('1080x895/first-entry-restart-reentry-settled')?.probe
      const flash = probe?.flash ?? null
      if (typeof flash?.observerInstalledAt !== 'number') {
        // Review-2 follow-up (item 3): the 无空态闪现 conjunct is unmeasured
        // without the observer — never a vacuous pass on appeared===false.
        entries.push({ id: 'first-entry-restart-reentry-home-card-and-strip/1080x895', pass: false, notRun: true, detail: `not-run: flash observer never installed (observerInstalledAt missing) — the 无空态闪现 conjunct of this entry is unmeasured` })
      } else {
        const stripHasDefault = (probe?.strip ?? []).some(t => t.title.includes(DEFAULT_PROJECT_NAME_ZH))
        const pass = probe?.hasTopbar === true && probe?.frameless === false
          && (probe?.markers.homeProjectCards ?? 0) >= 1
          && Boolean(probe?.markers.firstCardTitle && probe.markers.firstCardTitle.includes(DEFAULT_PROJECT_NAME_ZH))
          && stripHasDefault && flash.appeared === false
        entries.push({ id: 'first-entry-restart-reentry-home-card-and-strip/1080x895', pass, detail: `hasTopbar=${Boolean(probe?.hasTopbar)} frameless=${Boolean(probe?.frameless)} cards=${probe?.markers.homeProjectCards ?? -1} firstCard=${JSON.stringify(probe?.markers.firstCardTitle ?? null)} strip=${JSON.stringify(probe?.strip ?? null)} flashAppeared=${String(flash.appeared)} observerInstalledAt=${flash.observerInstalledAt}` })
      }
    }
  }
  // POO-240 U5 review (item 7.2): the restart FIRST leg used to run with no
  // acceptance at all — its landing was captured but never judged. It lands
  // the default project exactly like a new member, so it gets the same
  // new-member entry set (no home-return entry: the leg must leave the
  // snapshot + localStorage untouched for the reentry leg).
  if (restartFirst) {
    pushNewMemberEntries('1080x895', 'first-entry-restart-settled', entries)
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
  // POO-269 U8-G (review B): allPass is computed over EVALUATED entries only
  // — retired (measured-absent functionality) and notRun (aborted run /
  // missing premise data) entries are reported separately and never inflate
  // the verdict.
  return { entries, allPass: entries.filter(e => !e.retired && !e.notRun).every(e => e.pass) }
}

/* ── matrix ─────────────────────────────────────────────────────────────── */

interface MatrixEntry { viewportId: string; w: number; h: number; state: string; theme?: 'dark' }

function buildMatrix(): MatrixEntry[] {
  const viewports = [
    { id: '1080x895', w: 1080, h: 895 },
    { id: '1024x768', w: 1024, h: 768 },
    { id: '1440x900', w: 1440, h: 900 },
  ]
  // POO-240 U5: the restart legs run ONLY their own state — the leg's FIRST
  // page load must be the restart state itself, because leg "reentry"'s tab
  // snapshot restore rides the skip-clean first load (every SUBSEQUENT
  // loadPage clears localStorage). A legacy state ahead of it would wipe the
  // snapshot before the reentry load (measured: empty strip).
  if (RESTART_STEP === 'first' || RESTART_STEP === 'reentry') {
    const state = RESTART_STEP === 'first' ? 'first-entry-restart' : 'first-entry-restart-reentry'
    const entries: MatrixEntry[] = [{ viewportId: '1080x895', w: 1080, h: 895, state }]
    const stFilter = (process.env.POO221_STATES ?? '').split(',').map(s => s.trim()).filter(Boolean)
    return entries.filter(e => stFilter.length === 0 || stFilter.includes(e.state))
  }
  const states = ['default', 'list-hidden', 'right-pane-open', 'files-view', 'list-overlay', 'focus-mode', 'three-tabs', 'three-tabs-hover']
  const entries: MatrixEntry[] = []
  for (const vp of viewports) {
    for (const state of states) {
      entries.push({ viewportId: vp.id, w: vp.w, h: vp.h, state })
    }
  }
  entries.push({ viewportId: '700x800', w: 700, h: 800, state: 'compact-700' })
  entries.push({ viewportId: '1080x895', w: 1080, h: 895, state: 'dark-1080', theme: 'dark' })
  // POO-240 U5: the first-entry scenarios run at 1440×900 + 1080×895. The
  // restart pair is owned by the dedicated restart spawns (POO221_RESTART_STEP
  // = first | reentry, set by run.mjs's POO221_RESTART=1 flow) — plain runs
  // never schedule them, so each state's evidence is written exactly once.
  for (const vp of ['1080x895', '1440x900']) {
    const dims = viewports.find(v => v.id === vp)!
    for (const state of ['first-entry-new-member', 'first-entry-existing-member', 'first-entry-create-failed']) {
      entries.push({ viewportId: vp, w: dims.w, h: dims.h, state })
    }
  }
  // Debug filters (POO221_VIEWPORTS=1024x768 / POO221_STATES=focus-mode)
  const vpFilter = (process.env.POO221_VIEWPORTS ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const stFilter = (process.env.POO221_STATES ?? '').split(',').map(s => s.trim()).filter(Boolean)
  return entries.filter(e =>
    (vpFilter.length === 0 || vpFilter.includes(e.viewportId))
    && (stFilter.length === 0 || stFilter.includes(e.state)))
}

/** POO-240 U5 (D13): every scheduled matrix entry is recorded here up front —
 * entries that never produce a capture record (run aborted before them) are
 * reconciled as notRun bookkeeping after the walk. */
const scheduledStateKeys = new Set<string>()

async function run() {
  const matrix = buildMatrix()
  for (const entry of matrix) scheduledStateKeys.add(`${entry.viewportId}/${entry.state}`)
  // Group by viewport preserving order; each viewport loads ONCE and walks its
  // states in the fixed order (three-tabs last: it mutates the tab strip).
  const stateOrder = ['default', 'list-hidden', 'right-pane-open', 'files-view', 'list-overlay', 'focus-mode', 'three-tabs', 'three-tabs-hover', 'compact-700', 'dark-1080', 'first-entry-new-member', 'first-entry-existing-member', 'first-entry-create-failed', 'first-entry-restart', 'first-entry-restart-reentry']
  const byViewport = new Map<string, MatrixEntry[]>()
  for (const entry of matrix) {
    const list = byViewport.get(entry.viewportId) ?? []
    list.push(entry)
    byViewport.set(entry.viewportId, list)
  }
  const stateRunner: Record<string, (viewportId: string, entry: MatrixEntry) => Promise<void>> = {
    default: async (viewportId) => { await parkPointerNeutralAndSettle(); await capture(viewportId, 'default') },
    'list-hidden': (viewportId) => stateListHidden(viewportId),
    'right-pane-open': (viewportId) => stateRightPaneOpen(viewportId),
    'files-view': (viewportId) => stateFilesView(viewportId),
    'list-overlay': (viewportId) => stateListOverlay(viewportId),
    // POO-269 U8-G (review B): retirement is MEASURED from the DOM — retire
    // only when BOTH markers are gone (see FOCUS_MODE_RETIRED_REASON above);
    // otherwise the real driver runs. Never a constant pass.
    'focus-mode': async (viewportId) => {
      const markers = await js<{ toggle: boolean; shellMarker: boolean }>(`(() => ({ toggle: Boolean(document.querySelector('[data-testid="chat-focus-toggle"]')), shellMarker: Boolean(document.querySelector('[data-workbench-focus]')) }))()`)
      if (!markers.toggle && !markers.shellMarker) {
        await recordStateUnavailable(viewportId, 'focus-mode', FOCUS_MODE_RETIRED_REASON, 'retired')
        return
      }
      await stateFocusMode(viewportId)
    },
    'three-tabs': (viewportId) => stateThreeTabsDefault(viewportId),
    'three-tabs-hover': (viewportId) => stateThreeTabsHover(viewportId),
    'compact-700': async (viewportId) => { await parkPointerNeutralAndSettle(); await capture(viewportId, 'compact-700') },
    'dark-1080': async (viewportId) => { await parkPointerNeutralAndSettle(); await capture(viewportId, 'dark-1080') },
    // POO-240 U5: first-entry states (shared runner, scenario-switched fixture).
    'first-entry-new-member': (viewportId) => stateFirstEntry(viewportId, 'first-entry-new-member', 'first-entry-new'),
    'first-entry-existing-member': (viewportId) => stateFirstEntry(viewportId, 'first-entry-existing-member', 'first-entry-existing'),
    'first-entry-create-failed': (viewportId) => stateFirstEntry(viewportId, 'first-entry-create-failed', 'first-entry-create-failed'),
    'first-entry-restart': (viewportId) => stateFirstEntry(viewportId, 'first-entry-restart', 'first-entry-restart-first'),
    'first-entry-restart-reentry': (viewportId) => stateFirstEntry(viewportId, 'first-entry-restart-reentry', 'first-entry-restart-reentry'),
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
    // POO-240 U5: the fixture pm scenario switches BEFORE the page load — the
    // entry hook fires during loadPage's readiness wait, so it must already
    // see the right scenario. First-entry loads append ?entry=<scenario> (the
    // host page starts on Home for those loads).
    let currentSearch = ''
    for (const entry of ordered) {
      entryScenario = ENTRY_SCENARIO_BY_STATE[entry.state] ?? 'legacy'
      const wantedSearch = `lang=zh-Hans&theme=${entry.theme === 'dark' ? 'dark' : 'light'}${entryScenario === 'legacy' ? '' : `&entry=${entryScenario}`}`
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
  // POO-269 U8-G (review D): per-RUN userData — a shared profile carried
  // localStorage across runs (a previous run's restored-column preference
  // leaked into the next run's first-screen captures). Each run now gets its
  // own directory keyed by phase+pid, so consecutive full runs are
  // independent BY CONSTRUCTION (no manual profile hygiene to forget).
  // POO-240 U5: POO221_PROFILE_DIR overrides this for the restart flow (two
  // spawns share ONE profile — that shared profile IS the restart premise);
  // the directory is deleted at exit (D11) unless POO221_KEEP_PROFILE=1.
  app.setPath('userData', PROFILE_DIR)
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

  // POO-240 U5 (D13): scheduled-but-never-captured entries are bookkeeping
  // notRun — never evaluated, never ok, reported by count.
  for (const key of scheduledStateKeys) {
    if (!captures.some(c => c.id === key)) {
      const slash = key.indexOf('/')
      captures.push({
        id: key,
        viewport: key.slice(0, slash),
        state: key.slice(slash + 1),
        path: null,
        evaluated: false,
        notRun: true,
        ok: false,
        reason: 'not-run: scheduled but the run aborted before this state produced any capture record',
      })
    }
  }
  // POO-240 U5 review (item 7.2): every after-phase leg runs acceptance over
  // its own scope — plain runs the full set, reentry the restart-scoped
  // entries, and the first leg the new-member-derived set (it used to run
  // capture-only).
  const acceptance = PHASE === 'after' ? runAcceptance(runError) : null
  // POO-269 U8-G (review B): headline counts are SPLIT — evaluated captures
  // (real screenshots) vs retired/skipped bookkeeping records vs acceptance
  // notRun entries. `ok`/`failed`/`allPass` are computed over EVALUATED items
  // only; retired/skipped never inflate them and never affect the exit code.
  const evaluatedCaptures = captures.filter(c => c.evaluated === true)
  const retiredCount = captures.filter(c => c.retired === true).length
  const skippedCount = captures.filter(c => c.skipped === true && c.retired !== true).length
  const captureNotRunCount = captures.filter(c => c.notRun === true).length
  const acceptanceNotRunCount = acceptance ? acceptance.entries.filter(e => e.notRun === true).length : 0
  const acceptanceRetiredCount = acceptance ? acceptance.entries.filter(e => e.retired === true).length : 0
  const acceptanceEvaluatedCount = acceptance ? acceptance.entries.filter(e => !e.retired && !e.notRun).length : 0
  const summary = {
    schema_version: 1,
    phase: PHASE,
    source_ref: SOURCE_REF,
    restart_step: RESTART_STEP || null,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    captureCount: captures.length,
    evaluatedCount: evaluatedCaptures.length,
    okCount: evaluatedCaptures.filter(c => c.ok).length,
    retiredCount,
    skippedCount,
    captureNotRunCount,
    acceptanceEvaluatedCount,
    acceptanceRetiredCount,
    acceptanceNotRunCount,
    failed: evaluatedCaptures.filter(c => !c.ok).map(c => ({ id: c.id, reason: c.reason })),
    captures,
    ...(acceptance ? { acceptance: { entries: acceptance.entries, allPass: acceptance.allPass, evaluatedCount: acceptanceEvaluatedCount, retiredCount: acceptanceRetiredCount, notRunCount: acceptanceNotRunCount } } : {}),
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
  // POO-240 U5 (D10): the two phases share the evidence directory — the
  // top-level files alone were overwritten by whichever phase ran last. Every
  // run also writes its phase-scoped copies, so before/after stay intact.
  // The restart legs additionally carry their step in the filename so leg
  // 'first' keeps its run-level record next to the reentry leg's.
  const summaryName = RESTART_STEP ? `summary-${RESTART_STEP}.json` : 'summary.json'
  const runtimeName = RESTART_STEP ? `runtime-${RESTART_STEP}.json` : 'runtime.json'
  writeFileSync(join(OUT, PHASE, summaryName), JSON.stringify(summary, null, 2))
  writeFileSync(join(OUT, PHASE, runtimeName), JSON.stringify(runtime, null, 2))

  let exitCode = 0
  // POO-269 U8-G (review B): only EVALUATED capture failures affect the exit
  // code — retired/skipped records are bookkeeping and never redden a run.
  if (evaluatedCaptures.some(c => !c.ok)) exitCode = 1
  if (runError) exitCode = 1
  if (acceptance && !acceptance.allPass) exitCode = 1
  console.log(`[poo221-chat-layout] phase=${PHASE} evaluated=${summary.evaluatedCount} ok=${summary.okCount} failed=${summary.failed.length} retired=${retiredCount} skipped=${skippedCount} notRun=${acceptanceNotRunCount + captureNotRunCount} acceptance=${acceptance ? (acceptance.allPass ? 'pass' : 'FAIL') : 'n/a'}(evaluated=${acceptanceEvaluatedCount} retired=${acceptanceRetiredCount} notRun=${acceptanceNotRunCount}) exit=${exitCode}`)
  // POO-240 U5: flush DOM Storage to disk BEFORE the window goes away —
  // app.exit() skips Chromium's clean shutdown and drops the pending
  // localStorage commit, which is what the restart flow's tab snapshot
  // (leg "first" → leg "reentry") rides. Measured: without the flush the
  // reentry leg restored an empty strip (the snapshot never reached the
  // leveldb); flushing AFTER destroy() fails with "Object has been
  // destroyed" — the session dies with the window.
  try {
    await host!.webContents.session.flushStorageData()
  } catch (error) {
    console.warn(`[poo221] storage flush failed: ${String((error as Error).message)}`)
  }
  host!.destroy()
  // POO-240 U5 (D11): the per-run profile went uncleaned (≈1.7 MB per run).
  // Kept alive only when the restart flow needs it to survive between the two
  // spawns (run.mjs deletes it after the second leg).
  if (!KEEP_PROFILE) {
    try {
      rmSync(PROFILE_DIR, { recursive: true, force: true })
    } catch (error) {
      console.warn(`[poo221] profile cleanup failed (${PROFILE_DIR}): ${String((error as Error).message)}`)
    }
  }
  app.exit(exitCode)
}

process.on('uncaughtException', (error) => {
  errors.push(`[main] uncaughtException: ${String(error.stack ?? error)}`)
  console.error('[poo221] uncaughtException:', error)
})

void main()
