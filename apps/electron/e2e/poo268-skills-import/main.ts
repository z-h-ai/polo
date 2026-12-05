/**
 * poo268-skills-import orchestrator: drives the PRODUCTION TabShell+AppShell
 * harness into the enterprise project-tab skills view (POO-253) in a real
 * Electron window and captures the four POO-268 surfaces:
 *
 *   skills-empty                 — zero-skills empty state (「在对话中创建」button)
 *   skills-import-failed         — the toast after a failed local import
 *   skills-back-clicked          — the frame right after clicking「返回对话」
 *                                 (empty-state top bar) + hit-test probes
 *   skills-detail                — one-skill list → auto-selected detail page
 *   skills-detail-back-clicked   — after clicking the detail「返回对话」
 *
 * Each scene runs in light AND dark (`?theme=`), in PHASE=before (baseline tree)
 * and PHASE=after (task tree) with the same code: the only inputs are
 * production testids, real mouse input (`webContents.sendInputEvent`) and the
 * fixture IPC answers. The import failure is the exact server message shape
 * (`polo-rpc-code:<code>:<text> [pskill-import {…}]`) so the baseline renderer
 * shows its generic copy and the task renderer decodes the detail.
 */
import { app, BrowserWindow, ipcMain } from 'electron'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { initialCapabilities, listProjectsResponse, sessionsById } from './fixture-data'

const BUILD = process.env.POO268_BUILD_DIR || '/tmp/poo268-skills-import/build'
const OUT = process.env.POO268_EVIDENCE_DIR || '/tmp/poo268-skills-import/evidence'
const PHASE = (process.env.POO268_PHASE || 'before') as 'before' | 'after'
const SOURCE_REF = process.env.POO268_SOURCE_REF || 'unknown'
const THEMES = (process.env.POO268_THEMES || 'light,dark').split(',').filter(Boolean) as Array<'light' | 'dark'>
const INTERACTIVE = process.env.POO268_INTERACTIVE === '1'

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
const PROJECT_ID = 'prj-apollo-platform'
const ACCOUNT_ID = 'acct-lin-01'
const NOW = '2026-12-02T10:00:00+08:00'

/** Zero-skill project (empty state) or one imported skill (detail page). */
let skillsMode: 'empty' | 'one' = 'empty'
/** The fixture's answer to the oversized local import: the server-shaped coded error
 * using the POO-268 default configurable limits (50 MiB archive / 20 MiB file / 100 MiB total / 200 files). */
const IMPORT_ERROR_MESSAGE = [
  'polo-rpc-code:pskill_payload_too_large:Skill package exceeds the archive limit.',
  '[pskill-import {"reason":"archive_too_large","actual":57671680,"limit":52428800,"limits":{"maxArchiveBytes":52428800,"maxFileBytes":20971520,"maxUncompressedBytes":104857600,"maxFiles":200}}]',
].join(' ')
let importCalls = 0
// POO268_VIEWPORT=WxH (default 1280x800): <1280 switches the desktop shell to
// the small-desktop / floating-overlay session-list mode (PROJ-UI-09).
const VIEWPORT = (() => {
  const m = /^(\d+)x(\d+)$/.exec(process.env.POO268_VIEWPORT ?? '')
  return m ? [Number(m[1]), Number(m[2])] : [1280, 800]
})()

let openFileDialogAnswers: string[][] = [[]]

const ONE_SKILL_MD = `---
name: huahuo-events
description: 直播话术与活动卡生成指南，含活动类型速查。
---

# 话术活动卡

按活动类型（秒杀 / 满减 / 赠品）从 \`references/活动卡.md\` 取模板，
再用 \`references/话术.md\` 的口吻规则生成口播稿。
`

const ONE_SKILL = {
  id: 'skl-huahuo-01',
  projectId: PROJECT_ID,
  slug: 'huahuo-events',
  name: '话术活动卡',
  description: '直播话术与活动卡生成指南，含活动类型速查。',
  icon: null,
  source: 'import',
  files: [{ path: 'SKILL.md', sizeBytes: ONE_SKILL_MD.length, sha256: 'a'.repeat(64) }],
  checksum: `sha256:${'b'.repeat(64)}`,
  createdByAccountId: ACCOUNT_ID,
  createdAt: NOW,
  updatedAt: NOW,
  version: 1,
  versionCount: 1,
  canDirectEdit: true,
  pendingProposalCount: 0,
}

function registerFixtureIpc() {
  ipcMain.handle('fixture-pm', (_e, method: string, input: Record<string, unknown>) => {
    switch (method) {
      case 'pmListProjects':
        return clone(listProjectsResponse())
      case 'pmListProjectMembers':
        return {
          contractVersion: 'poo205-contract-r1',
          projectId: String(input.projectId ?? ''),
          members: [{ accountId: ACCOUNT_ID, displayName: '林奕', role: 'manager', createdAt: NOW }],
        }
      default:
        return {}
    }
  })
  ipcMain.handle('fixture-pskill', (_e, method: string, input: Record<string, unknown>) => {
    switch (method) {
      case 'pskillList': {
        const skills = skillsMode === 'one' ? [clone(ONE_SKILL)] : []
        return {
          contractVersion: 2,
          projectId: String(input.projectId ?? PROJECT_ID),
          revision: 'c'.repeat(64),
          skills,
          enablements: [],
          pendingReviewCount: 0,
        }
      }
      case 'pskillGetLocalState':
        return {
          contractVersion: 2,
          projectId: String(input.projectId ?? PROJECT_ID),
          revision: 'c'.repeat(64),
          skills: skillsMode === 'one'
            ? [{ slug: ONE_SKILL.slug, skillId: ONE_SKILL.id, path: '/fixture/skills/huahuo-events', baseVersion: 1, dirty: false, pending: null, serverHasNewerVersion: false, localError: null, localErrorCode: null }]
            : [],
        }
      case 'pskillListPersonalSkills':
        return { skills: [] }
      case 'pskillGetSource':
        // Production shape: `content` is always the SKILL.md text. The detail
        // page feeds it straight to stripSkillFrontmatter.
        return {
          contractVersion: 2,
          projectId: String(input.projectId ?? PROJECT_ID),
          slug: String(input.slug ?? ONE_SKILL.slug),
          content: ONE_SKILL_MD,
        }
      case 'pskillGetFiles':
        return { contractVersion: 2, files: skillsMode === 'one' ? ONE_SKILL.files : [] }
      case 'pskillListVersions':
        return { contractVersion: 2, versions: skillsMode === 'one' ? [{ version: 1, createdAt: NOW, createdByAccountId: ACCOUNT_ID, checksum: ONE_SKILL.checksum }] : [] }
      case 'pskillListProposals':
        return { contractVersion: 2, proposals: [], pendingReviewCount: 0 }
      case 'pskillImportFromLocal':
        importCalls += 1
        throw new Error(IMPORT_ERROR_MESSAGE)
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
      case 'openFileDialog': {
        // The user's package: 77 entries, 52 CJK names, 11.5 MB zip — served
        // as the picked path; the import itself fails in `fixture-pskill`.
        const answer = openFileDialogAnswers[0] ?? []
        return [...answer]
      }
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
          userId: ACCOUNT_ID,
          username: 'fixture-lin',
          displayName: '林奕',
        }
      case 'productSpaceList':
        return []
      default:
        return {}
    }
  })
  ipcMain.handle('fixture-pc', (_e, method: string) => {
    switch (method) {
      case 'pcListCapabilities':
        return clone(initialCapabilities())
      default:
        return {}
    }
  })
}

/* ── DOM probes ─────────────────────────────────────────────────────────── */

const testId = (el: Element | null) => (el?.closest('[data-testid]') as Element | null)?.getAttribute('data-testid') ?? null

/** Where the「返回对话」button sits and what the browser would hand a click
 * at its centre to — the hit-test evidence for "点击没反应". */
const BACK_PROBE = (backTestId: string) => `(() => {
  const back = document.querySelector('[data-testid="${backTestId}"]')
  const r = back ? back.getBoundingClientRect() : null
  const cx = r ? Math.round(r.x + r.width / 2) : -1
  const cy = r ? Math.round(r.y + r.height / 2) : -1
  const hit = r && cx >= 0 && cy >= 0 ? document.elementFromPoint(cx, cy) : null
  const describe = (el) => {
    if (!el) return null
    const chain = []
    let node = el
    for (let i = 0; i < 6 && node; i += 1) {
      chain.push(node.tagName.toLowerCase() + (node.id ? '#' + node.id : '') + (node.getAttribute('data-testid') ? '[' + node.getAttribute('data-testid') + ']' : ''))
      node = node.parentElement
    }
    return chain.join(' < ')
  }
  const overlay = document.querySelector('[data-testid="panel-content-overlay"]')
  const content = document.querySelector('[data-panel-role="content"]')
  const toast = document.querySelector('[data-sonner-toast]')
  // POO-268 #3: the macOS traffic lights are NATIVE buttons at window
  // {x:18, y:17} spanning ~x 18..78 / y 17..29 (window-manager.ts
  // MAC_TRAFFIC_LIGHT_POSITION; PanelHeader STOPLIGHT_PADDING = 84). The DOM
  // hit test cannot see them — a 「返回对话」 rect intersecting that box is the
  // defect: a real mouse gets no hover / no click there (keyboard still works).
  const rectOf = (sel) => { const el = document.querySelector(sel); if (!el) return null; const b = el.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) } }
  const nav = rectOf('[data-panel-role="navigator"]')
  const side = rectOf('[data-panel-role="sidebar"]')
  const topbar = document.querySelector('[data-testid="project-skills-empty-topbar"]') || document.querySelector('[data-testid="project-skill-detail-back"]')?.parentElement?.parentElement
  // POO-268 #3 (manual-click regression): Chromium maps every element whose
  // computed -webkit-app-region is 'drag' to a NATIVE draggable region (union
  // of the drag rects minus every 'no-drag' rect) and Electron overlays a
  // native view there. Neither the DOM hit test nor sendInputEvent sees that
  // view: a real mouse click inside it never reaches the page (keyboard still
  // does). The skills overlay covers the first panel's PanelHeader — a
  // titlebar-drag-region in the frameless project tab — so the overlay's own
  // top-bar controls are dead to the mouse unless they opt out
  // (titlebar-no-drag). Mirrors Blink CollectDraggableRegions + Electron's
  // SkRegion union/difference; a point test reduces to "in some drag rect and
  // in no no-drag rect". No backticks here: this comment lives in a template.
  const regionOf = (el) => (getComputedStyle(el).getPropertyValue('-webkit-app-region') || getComputedStyle(el).getPropertyValue('app-region') || '').trim()
  const drags = []
  const nodrags = []
  for (const el of Array.from(document.querySelectorAll('*'))) {
    const mode = regionOf(el)
    if (mode === 'drag') drags.push(el)
    else if (mode === 'no-drag') nodrags.push(el)
  }
  const boxOf = (el) => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height } }
  const roundBox = (b) => ({ x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h) })
  const insideBox = (p, b) => p.x >= b.x && p.x < b.x + b.w && p.y >= b.y && p.y < b.y + b.h
  const nativeDragAt = (p) => drags.some((el) => insideBox(p, boxOf(el))) && !nodrags.some((el) => insideBox(p, boxOf(el)))
  const centre = r ? { x: cx, y: cy } : null
  const controlsCovered = (() => {
    const root = document.querySelector('[data-testid="panel-content-overlay"]')
    if (!root) return null
    const seen = []
    for (const el of Array.from(root.querySelectorAll('button, input, a, [role="button"], [role="textbox"]'))) {
      const b = el.getBoundingClientRect()
      if (b.width < 2 || b.height < 2) continue
      if (nativeDragAt({ x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) })) {
        seen.push(el.getAttribute('data-testid') || (el.textContent || '').trim().slice(0, 20) || el.tagName.toLowerCase())
      }
    }
    return seen
  })()
  return {
    backPresent: Boolean(back),
    backRect: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null,
    backHitIsBack: Boolean(hit && back && (hit === back || back.contains(hit))),
    backHitChain: describe(hit),
    backOverlapsStoplight: r ? (r.left < 78 && r.right > 18 && r.top < 29 && r.bottom > 17) : null,
    backNativeDragCovered: centre ? nativeDragAt(centre) : null,
    backNativeDragSources: centre ? drags.filter((el) => insideBox(centre, boxOf(el))).map(describe) : [],
    skillsControlsNativeDragCovered: controlsCovered,
    nativeDragRegions: drags.map((el) => ({ source: describe(el), ...roundBox(boxOf(el)) })),
    navigatorColumnWidth: nav ? nav.w : null,
    sidebarColumnWidth: side ? side.w : null,
    skillsTopbarPaddingLeft: topbar ? getComputedStyle(topbar).paddingLeft : null,
    overlayPresent: Boolean(overlay),
    overlayInert: overlay ? overlay.hasAttribute('inert') : null,
    contentInert: content ? content.hasAttribute('inert') : null,
    contentCoveredInert: Boolean(content && content.closest('[inert]')),
    skillsListPresent: Boolean(document.querySelector('[data-testid="project-skills-list-panel"]')),
    emptyStatePresent: Boolean(document.querySelector('[data-testid="project-skills-empty-state"]')),
    detailPresent: Boolean(document.querySelector('[data-testid="project-skill-detail-page"]')),
    navigatorClosePresent: Boolean(document.querySelector('[data-testid="project-skills-navigator-close-view-button"]')),
    toastText: toast ? (toast.textContent || '').slice(0, 200) : null,
    createBtnBg: (() => { const b = document.querySelector('[data-testid="project-skills-empty-create-chat"]'); return b ? getComputedStyle(b).backgroundColor : null })(),
    createBtnColor: (() => { const b = document.querySelector('[data-testid="project-skills-empty-create-chat"]'); return b ? getComputedStyle(b).color : null })(),
    windowSize: [window.innerWidth, window.innerHeight],
  }
})()`

/* The navigator「技能」row's click point — only when the row is really on
 * screen AND hit-testable. The collapsed floating navigator keeps its rows
 * mounted inside a 0-width / opacity-0 / overflow-clip wrapper: their rects
 * still look valid, but elementFromPoint lands on the chat lane underneath. */
const SKILLS_ROW_POINT = `(() => {
  // The row is a SidebarButton whose textContent is the title plus an
  // (opacity-0) count badge when enabled skills exist: 「技能」/「技能3」.
  const target = Array.from(document.querySelectorAll('button')).find((b) => /^技能\\d*$/.test((b.textContent || '').trim()))
  if (!target) return null
  const r = target.getBoundingClientRect()
  if (r.width < 2 || r.height < 2) return null
  const x = Math.round(r.x + r.width / 2)
  const y = Math.round(r.y + r.height / 2)
  if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return null
  const hit = document.elementFromPoint(x, y)
  if (!hit || !(hit === target || target.contains(hit))) return null
  return { x, y }
})()`

const SIDEBAR_SKILLS_CLICK = SKILLS_ROW_POINT

/** True once no Web Animation in the toaster subtree is still running. */
const TOAST_SETTLED = `(() => {
  const toaster = document.querySelector('[data-sonner-toaster]')
  if (!toaster) return false
  return toaster.getAnimations({ subtree: true }).every((animation) => animation.playState === 'finished')
})()`

/* ── input helpers ──────────────────────────────────────────────────────── */

async function clickAt(x: number, y: number) {
  const wc = host!.webContents
  wc.sendInputEvent({ type: 'mouseEnter', x, y } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseMove', x, y } as unknown as Electron.MouseInputEvent)
  await delay(60)
  wc.sendInputEvent({ type: 'mouseDown', x, y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseUp', x, y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
}

async function clickSelector(selector: string): Promise<boolean> {
  const rect = await js<{ x: number; y: number } | null>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return null
    el.scrollIntoView({ block: 'center' })
    const r = el.getBoundingClientRect()
    // The collapsed floating navigator keeps its buttons mounted inside a
    // 0-width wrapper: a zero-area rect is NOT a clickable target.
    if (r.width < 2 || r.height < 2) return null
    const cx = Math.round(r.x + r.width / 2)
    const cy = Math.round(r.y + r.height / 2)
    const hit = document.elementFromPoint(cx, cy)
    if (!hit || !(el === hit || el.contains(hit) || hit.contains(el))) return null
    return { x: cx, y: cy }
  })()`)
  if (!rect) return false
  await clickAt(rect.x, rect.y)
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
  console.warn(`[poo268] waitForDom timeout: ${label} (last=${last})`)
  return false
}

const domHas = (expr: string) => `Boolean(${expr})`

/* ── page lifecycle ─────────────────────────────────────────────────────── */

let everLoaded = false

async function loadPage(search: string) {
  console.log(`[poo268] loadPage ${search}`)
  if (everLoaded) {
    try {
      await js('try { localStorage.clear(); sessionStorage.clear(); } catch {} true', 3000)
    } catch { /* keep loading regardless */ }
  }
  await host!.loadFile(join(BUILD, 'pages', 'host.html'), { search })
  hostUrl = host!.webContents.getURL()
  everLoaded = true
  console.log(`[poo268] loaded ${hostUrl}`)
  await ensureAppReady()
}

async function ensureAppReady() {
  // The enterprise project tab is frameless (no app-topbar): the shell is up
  // once the navigator header, the chat input and the evidence session show.
  const ok = await waitForDom('app mounted', domHas(`document.querySelector('[data-testid="project-tab-sidebar-header"]') && document.querySelector('[data-testid="chat-input"]') && (document.body.innerText || '').includes('P221Q')`), 40_000)
  if (!ok) {
    // Mount forensics: what IS in the document when the shell never appeared.
    const forensic = await js<Record<string, unknown>>(`({
      readyState: document.readyState,
      rootChildren: document.getElementById('root') ? document.getElementById('root').children.length : -1,
      rootHtmlLength: (document.getElementById('root') || document.body).innerHTML.length,
      rootHtmlHead: (document.getElementById('root') || document.body).innerHTML.slice(0, 600),
      testids: Array.from(document.querySelectorAll('[data-testid]')).slice(0, 30).map((e) => e.getAttribute('data-testid')),
      bodyText: (document.body.innerText || '').slice(0, 400),
    })`).catch((error) => ({ probeFailed: String(error) }))
    console.error('[poo268] mount forensics:', JSON.stringify(forensic, null, 2))
    errors.push(`mount forensics: ${JSON.stringify(forensic)}`)
    throw new Error('harness host did not mount (topbar/content missing)')
  }
  const msg = await waitForDom('evidence session rendered', domHas(`(document.body.innerText || '').includes('P221Q5')`), 20_000)
  if (!msg) console.warn('[poo268] WARN evidence session text not found in content panel')
  await delay(600)
}

async function setViewport(w: number, h: number) {
  console.log(`[poo268] setViewport ${w}x${h}`)
  host!.setContentSize(w, h)
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    try {
      const size = await js<[number, number]>('[window.innerWidth, window.innerHeight]', 2000)
      if (size[0] === w && size[1] === h) break
    } catch (error) {
      console.warn(`[poo268] setViewport probe failed: ${String((error as Error).message).slice(0, 120)}`)
    }
    await delay(80)
  }
  await delay(300)
  console.log('[poo268] setViewport done')
}

/* ── capture ────────────────────────────────────────────────────────────── */

/** One visible-text check (diff-summary ui-evidence contract): EXACTLY ONE
 * laid-out element must match the selector and its innerText must contain
 * `expected`. "Laid-out" alone is not enough: a collapsed column keeps its
 * children laid out at full width inside a 0-width clip, so the element's own
 * centre must also hit-test back to it. Returns the {selector, expected,
 * observed} triple the capture receipt records — `observed` is read from the
 * live page, never filled in. */
const TEXT_CHECK = (selector: string, expected: string) => `(() => {
  const nodes = Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
  const visible = nodes.filter((el) => {
    const r = el.getBoundingClientRect()
    const s = getComputedStyle(el)
    if (!(r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0')) return false
    const cx = r.x + r.width / 2
    const cy = r.y + r.height / 2
    if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) return false
    const hit = document.elementFromPoint(cx, cy)
    return Boolean(hit && (hit === el || el.contains(hit)))
  })
  const observed = visible.length === 1 ? (visible[0].innerText || '').replace(/\\s+/g, ' ').trim() : null
  return {
    selector: ${JSON.stringify(selector)},
    expected: ${JSON.stringify(expected)},
    observed,
    pass: observed !== null && observed.includes(${JSON.stringify(expected)}),
    matchCount: visible.length,
  }
})()`

interface TextCheck { selector: string; expected: string; observed: string | null; pass: boolean; matchCount: number }
interface SceneMeta {
  object: string
  state: string
  data: string
  identity: Record<string, { selector: string; text: string }>
  stateChecks: Array<{ selector: string; text: string }>
}

const SCENE_ROLE = '企业管理员（fixture 账号 lin · myRole=manager）'
const TENANT = { selector: '[data-testid="project-tab-name"]', text: 'Apollo 数字化平台' }
const RIGHT_PANE = { selector: '[data-testid="poo221-right-pane-fixture"]', text: '布局评审 · 右栏' }
const BACK_LANG = { selector: '[data-testid="project-skills-empty-back"]', text: '返回对话' }
const CREATE_BTN = { selector: '[data-testid="project-skills-empty-create-chat"]', text: '在对话中创建' }
const EMPTY_TITLE = { selector: '[data-testid="project-skills-empty-title"]', text: '暂无项目技能' }
const EMPTY_IDENTITY = { tenant: TENANT, view: EMPTY_TITLE, lang: BACK_LANG }

/** Scene identity + state per captured surface (states not listed get no
 * receipt — their evidence stays the probe JSON). Identity values must be
 * locatable in visible page content at capture time: the 1280 scenes name the
 * tenant from the sidebar; the 1024 stoplight scene has no sidebar, so its
 * named fixture is the right pane. The toast copy is the ONE phase-aware
 * expectation — it is the behaviour under test, not a driver. */
const SCENES: Record<string, () => SceneMeta> = {
  'skills-empty': () => ({
    object: '企业项目 tab · 技能页（空态）',
    state: '技能列表为空，尚未导入',
    data: 'poo268 fixture：Apollo 数字化平台 · 0 个项目技能',
    identity: EMPTY_IDENTITY,
    stateChecks: [CREATE_BTN],
  }),
  'skills-import-failed': () => ({
    object: '企业项目 tab · 技能页（空态）',
    state: '导入超限 Skill 包后的失败提示',
    data: 'poo268 fixture：0 个项目技能 + 导入 oversized-skill.zip（55.0 MB，超默认 50.0 MB 压缩包上限）',
    identity: EMPTY_IDENTITY,
    stateChecks: [
      { selector: '[data-sonner-toast]', text: PHASE === 'before' ? '导入失败' : '压缩包' },
      CREATE_BTN,
    ],
  }),
  'skills-stoplight': () => ({
    object: '企业项目 tab · 技能页（空态 · 窗口最左表面）',
    state: '1024 宽窄窗口 + 右栏打开，导航列自动隐藏',
    data: 'poo268 fixture：Apollo 数字化平台 · 0 个项目技能 · 右栏布局夹具',
    identity: { fixture: RIGHT_PANE, view: EMPTY_TITLE, lang: BACK_LANG },
    stateChecks: [CREATE_BTN],
  }),
  'skills-detail': () => ({
    object: '企业项目 tab · 技能详情页',
    state: '列表 1 个技能，自动选中详情',
    data: 'poo268 fixture：1 个项目技能「话术活动卡」',
    identity: {
      tenant: TENANT,
      view: { selector: '[data-testid="project-skill-detail-title"]', text: '话术活动卡' },
      lang: { selector: '[data-testid="project-skill-detail-back"]', text: '返回对话' },
    },
    stateChecks: [{ selector: '[data-testid="project-skill-detail-history"]', text: '历史版本' }],
  }),
}

async function runTextChecks(scene: SceneMeta) {
  const identity = {} as Record<string, TextCheck>
  for (const [key, item] of Object.entries(scene.identity)) {
    identity[key] = await js<TextCheck>(TEXT_CHECK(item.selector, item.text))
  }
  const states: TextCheck[] = []
  for (const item of scene.stateChecks) {
    states.push(await js<TextCheck>(TEXT_CHECK(item.selector, item.text)))
  }
  const pass = Object.values(identity).every((c) => c.pass) && states.every((c) => c.pass)
  return { identity, states, pass }
}

type TextChecks = Awaited<ReturnType<typeof runTextChecks>>

const stripCheck = ({ selector, expected, observed }: TextCheck) => ({ selector, expected, observed })

/** One acceptance expectation on the BACK_PROBE measures: `want` is the
 * accepted value, the recorded `pass` is what the run actually saw. */
type Expectation = [name: string, want: string, test: (measures: Record<string, unknown>) => boolean]

const WHITE_ON_ACCENT: Expectation = ['「在对话中创建」label is white on the accent fill (--accent-foreground resolves to white in light and dark)', 'oklch(1 0 0)', (m) => m.createBtnColor === 'oklch(1 0 0)']
/** Top bars in the regular 1280 layout keep their base padding — the traffic-light compensation must not leak there. */
const REGULAR_PADDING: Expectation = ['regular layout: skills top bar keeps its base padding', '11.25px', (m) => m.skillsTopbarPaddingLeft === '11.25px']
const OVERLAY_CLOSED: Expectation = ['「返回对话」closed the skills view', 'false', (m) => m.overlayPresent === false]
/** POO-268 #3 (manual-click regression, found on the desktop after the traffic-light fix):
 * the overlay covers the first panel's PanelHeader, a `titlebar-drag-region`
 * in the frameless project tab. Chromium turns drag regions into NATIVE views
 * (union of drag rects minus every `no-drag` rect) that swallow real mouse
 * clicks; sendInputEvent bypasses them, so the injected click below proves
 * only the handler. The skills top bars are explicit drag regions and every
 * interactive control inside them opts out with `titlebar-no-drag`. */
const BACK_NOT_NATIVE_DRAG: Expectation = ['「返回对话」centre is outside every native draggable region (titlebar-drag minus titlebar-no-drag)', 'false', (m) => m.backNativeDragCovered === false]
const CONTROLS_NOT_NATIVE_DRAG: Expectation = ['no interactive control in the skills view sits inside a native draggable region', '[]', (m) => Array.isArray(m.skillsControlsNativeDragCovered) && m.skillsControlsNativeDragCovered.length === 0]

/** Per-scene expectations. The toast row is the ONE phase-aware text: the
 * baseline shows the bare「导入失败」, the fix names the limit. */
const EXPECT: Record<string, Expectation[]> = {
  'skills-empty': [WHITE_ON_ACCENT, REGULAR_PADDING, BACK_NOT_NATIVE_DRAG, CONTROLS_NOT_NATIVE_DRAG],
  'skills-import-failed': [
    ['import toast names the archive limit with the actual and the limit size', '压缩包 55.0 MB … 50.0 MB …', (m) => typeof m.toastText === 'string' && m.toastText.includes('压缩包') && m.toastText.includes('55.0 MB') && m.toastText.includes('50.0 MB')],
    WHITE_ON_ACCENT,
    REGULAR_PADDING,
  ],
  'skills-detail': [REGULAR_PADDING, BACK_NOT_NATIVE_DRAG, CONTROLS_NOT_NATIVE_DRAG],
  // STOPLIGHT_LEFT_INSET = 84 (renderer/context/StoplightContext): the native
  // macOS traffic lights span x 18..78, so 84 clears them like a panel header.
  'skills-stoplight': [
    ['leftmost surface:「返回对话」does not intersect the native traffic lights (x 18..78, y 17..29)', 'false', (m) => m.backOverlapsStoplight === false],
    ['leftmost surface: skills top bar clears the traffic lights', '84px', (m) => m.skillsTopbarPaddingLeft === '84px'],
    BACK_NOT_NATIVE_DRAG,
    CONTROLS_NOT_NATIVE_DRAG,
    WHITE_ON_ACCENT,
  ],
  'skills-back-clicked': [OVERLAY_CLOSED],
  'skills-detail-back-clicked': [OVERLAY_CLOSED],
  'skills-stoplight-back-clicked': [OVERLAY_CLOSED],
}

interface CaptureRecord {
  id: string
  theme: string
  state: string
  path: string | null
  ok: boolean
  reason?: string
  /** diff-summary capture receipt (<state>.capture.json); null when the scene
   * has no SCENES entry or its visible-text checks failed. */
  receipt?: string | null
  textChecks?: TextChecks | null
  measures?: Record<string, unknown>
  /** EXPECT rows evaluated on `measures` (see capture). */
  assertions?: Array<{ name: string; want: string; pass: boolean }>
}

const captures: CaptureRecord[] = []

async function capture(theme: string, state: string, measures: Record<string, unknown> | null): Promise<CaptureRecord> {
  host!.show()
  host!.focus()
  await delay(280)
  const dir = join(OUT, PHASE, theme)
  mkdirSync(dir, { recursive: true })
  const scene = SCENES[state]?.()
  // Identity / state text checks run BEFORE the pixels and again after, so a
  // navigation or scene change cannot quietly replace what was captured.
  const checksBefore = scene ? await runTextChecks(scene) : null
  const errorCountBefore = errors.length
  let shot: { png: Buffer; width: number; height: number } | null = null
  try {
    const image = await host!.capturePage()
    shot = { png: image.toPNG(), width: image.getSize().width, height: image.getSize().height }
  } catch (error) {
    console.warn(`[poo268] capturePage failed: ${String((error as Error).message).slice(0, 160)}`)
  }
  const capturedAt = new Date().toISOString()
  const checksAfter = scene ? await runTextChecks(scene) : null
  const captureErrors = errors.slice(errorCountBefore)
  // The checks must pass AND be identical on both sides of the screenshot.
  const textOk = scene ? (checksBefore?.pass === true && JSON.stringify(checksBefore) === JSON.stringify(checksAfter)) : null
  const textReason = scene && !textOk
    ? `text checks failed: ${JSON.stringify({ before: checksBefore, after: checksAfter }).slice(0, 600)}`
    : ''
  // Acceptance expectations on the probe measures. Both phases evaluate and
  // record them; only PHASE=after lets a miss fail the capture, so an after
  // run's exit code is the acceptance verdict while a before run only
  // documents the defect.
  const assertions = measures ? (EXPECT[state] ?? []).map(([name, want, test]) => ({ name, want, pass: test(measures) })) : []
  const failed = assertions.filter((assertion) => !assertion.pass)
  const acceptanceOk = PHASE !== 'after' || failed.length === 0
  const ok = shot !== null && captureErrors.length === 0 && textOk !== false && acceptanceOk
  const record: CaptureRecord = {
    id: `${theme}/${state}`,
    theme,
    state,
    path: null,
    ok,
    ...(ok ? {} : { reason: [captureErrors.slice(0, 5).join('; '), textReason, PHASE === 'after' && failed.length ? `assertions failed: ${failed.map((assertion) => assertion.name).join('; ')}` : ''].filter(Boolean).join(' | ') || 'capturePage returned nothing' }),
    ...(scene ? { textChecks: checksBefore } : {}),
    ...(measures ? { measures } : {}),
    ...(assertions.length ? { assertions } : {}),
  }
  if (shot) {
    const { png, width: imageWidth, height: imageHeight } = shot
    const pngPath = join(dir, `${state}.png`)
    writeFileSync(pngPath, png)
    record.path = pngPath
    const sha256 = createHash('sha256').update(png).digest('hex')
    if (scene && textOk) {
      const [width, height] = host!.getContentSize()
      const receiptPath = join(dir, `${state}.capture.json`)
      writeFileSync(receiptPath, JSON.stringify({
        schema_version: 1,
        captured_at: capturedAt,
        url: host!.webContents.getURL(),
        capture_method: 'Electron webContents.capturePage of the real harness window; visible-text probes read by executeJavaScript right before and after the pixels',
        scene: {
          source_ref: SOURCE_REF,
          object: scene.object,
          state: scene.state,
          role: SCENE_ROLE,
          data: scene.data,
          viewport: [width, height],
          identity: Object.fromEntries(Object.entries(scene.identity).map(([key, item]) => [key, item.text])),
        },
        image: {
          sha256,
          width: imageWidth,
          height: imageHeight,
          device_scale_factor: imageWidth / width,
          full_page: false,
        },
        identity_checks: Object.fromEntries(Object.entries(checksBefore!.identity).map(([key, check]) => [key, stripCheck(check)])),
        state_checks: checksBefore!.states.map(stripCheck),
        measures: measures ?? null,
        ...(assertions.length ? { assertions } : {}),
      }, null, 2))
      record.receipt = receiptPath
    } else {
      record.receipt = null
    }
    // `record` carries id/theme/state/ok/path (and reason when it failed).
    writeFileSync(join(dir, `${state}.json`), JSON.stringify({
      schema_version: 1,
      captured_at: capturedAt,
      phase: PHASE,
      source_ref: SOURCE_REF,
      url: host!.webContents.getURL(),
      image: { width: imageWidth, height: imageHeight, sha256 },
      ...record,
    }, null, 2))
  }
  captures.push(record)
  console.log(`CAPTURE ${record.ok ? 'ok' : 'FAIL'} ${record.id}${record.ok ? '' : ` :: ${record.reason ?? ''}`}`)
  return record
}

/* ── scenes ─────────────────────────────────────────────────────────────── */

/** The navigator「技能」row, only when it is on screen AND hit-testable (the
 * collapsed overlay keeps its buttons mounted off-canvas). */
const VISIBLE_SKILLS_ROW = `(${SKILLS_ROW_POINT}) !== null`

/** The project sidebar open as a real column. `data-sidebar-open` is only set
 * while the slot animates to its full width, so both the hover-preview floating
 * copy and the collapsed slot (0-width clip around still-laid-out children)
 * read false here. */
const SIDEBAR_COLUMN_OPEN = `(() => {
  const side = document.querySelector('[data-panel-role="sidebar"][data-sidebar-open="true"]')
  return Boolean(side) && side.getBoundingClientRect().width >= 200
})()`

/** Poll without the timeout warning: the pinned loop in openSkillsView EXPECTS
 * its first attempt to miss (overlay mode takes two clicks — restore the
 * permanent column, then open the sidebar), so a miss is not an anomaly. */
async function settle(probe: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await js<boolean>(probe).catch(() => false)) return true
    await delay(120)
  }
  return false
}

/** Column widths of the two left slots — logged so a run's layout is readable
 * from the log alone (sidebar 220 / navigator 300 = the pinned 1280 layout). */
const LAYOUT_PROBE = `(() => {
  const width = (sel) => { const el = document.querySelector(sel); return el ? Math.round(el.getBoundingClientRect().width) : null }
  return { sidebar: width('[data-panel-role="sidebar"]'), navigator: width('[data-panel-role="navigator"]'), sidebarOpen: (${SIDEBAR_COLUMN_OPEN}) }
})()`

/** Opens the skills view the way a user does: the navigator「技能」row. In the
 * frameless project tab the navigator is a floating overlay that starts
 * collapsed, so the session-list toggle brings it up first (same as the user
 * clicking the top-left list icon). */
async function openSkillsView(options: { pinSidebar?: boolean } = {}): Promise<boolean> {
  if (await js<boolean>(domHas(`document.querySelector('[data-testid="project-skills-empty-state"]') || document.querySelector('[data-testid="project-skills-list-panel"]')`))) return true
  // Two things hide the「技能」row (it lives in the LEFT sidebar, `nav:projectSkills`):
  //   1. the session list starts as a floating overlay (collapsed layout mode,
  //      0-width wrapper) — the CHAT header toggle restores the permanent column;
  //   2. POO-207 collapses the sidebar by default on an enterprise project tab —
  //      once the column is pinned, the navigator header toggle re-opens the sidebar.
  // Each toggle is only clicked when it is a real hit target (clickSelector rejects
  // zero-area / covered rects), then the row is re-probed.
  //
  // POO-268: the 1280 scenes pass `pinSidebar`, so BOTH left columns must end
  // up pinned before the row is clicked. Without it the row can also become
  // clickable inside the chat toggle's HOVER preview (mouseEnter precedes the
  // click); that floating copy closes by itself afterwards and left the same
  // scene in two different layouts across runs. The navigator-header toggle goes
  // first there: it has no hover preview, and either restores the permanent
  // column (overlay mode) or opens the sidebar (pinned mode) — both move
  // towards the target; once the sidebar is open nothing is toggled any more.
  const pinned = options.pinSidebar === true
  const ready = pinned ? `(${SIDEBAR_COLUMN_OPEN}) && (${SKILLS_ROW_POINT}) !== null` : VISIBLE_SKILLS_ROW
  for (let round = 0; round < 4 && !(await js<boolean>(ready)); round++) {
    if (pinned) {
      if (await js<boolean>(SIDEBAR_COLUMN_OPEN)) {
        await settle(ready, 800)
        continue
      }
      const toggled = await clickSelector('[data-testid="navigator-sidebar-toggle"]')
        || await clickSelector('[data-testid="chat-session-list-toggle"]')
      if (!toggled) {
        console.warn('[poo268] no clickable navigator toggle')
        break
      }
      await settle(ready, 2500)
      continue
    }
    const toggled = await clickSelector('[data-testid="chat-session-list-toggle"]')
      || await clickSelector('[data-testid="navigator-sidebar-toggle"]')
    if (!toggled) {
      console.warn('[poo268] no clickable navigator toggle')
      break
    }
    await waitForDom('skills nav row', VISIBLE_SKILLS_ROW, 2500)
  }
  const layout = await js<{ sidebar: number | null; navigator: number | null; sidebarOpen: boolean }>(LAYOUT_PROBE)
  console.log(`[poo268] layout before the skills row click: ${JSON.stringify(layout)}${pinned && !layout.sidebarOpen ? ' — NOT the pinned layout' : ''}`)
  const skillsNav = await waitForDom('skills nav row', VISIBLE_SKILLS_ROW, 10_000)
  if (!skillsNav) {
    console.warn('[poo268] skills nav row not found — is the project tab enterprise?')
    return false
  }
  const point = await js<{ x: number; y: number } | null>(SIDEBAR_SKILLS_CLICK)
  if (!point) return false
  await clickAt(point.x, point.y)
  return true
}

async function sceneEmpty(theme: 'light' | 'dark') {
  skillsMode = 'empty'
  await loadPage(`?lang=zh-Hans&theme=${theme}`)
  await setViewport(VIEWPORT[0], VIEWPORT[1])
  const opened = await openSkillsView({ pinSidebar: true })
  if (!opened) {
    await capture(theme, 'skills-empty', { setupFailed: 'skills nav row not found' })
    return
  }
  await waitForDom('empty state', domHas(`document.querySelector('[data-testid="project-skills-empty-state"]')`), 10_000)
  await delay(500)
  const before = await js<Record<string, unknown>>(BACK_PROBE('project-skills-empty-back'))
  await capture(theme, 'skills-empty', before)

  // Import → the fixture rejects with the server-shaped coded error.
  openFileDialogAnswers = [['/fixture/huahuo-events.zip']]
  const importCallsBefore = importCalls
  const clickedImport = await clickSelector('[data-testid="project-skills-empty-import"]')
  await waitForDom('import toast', domHas(`document.querySelector('[data-sonner-toast]')`), 8_000)
  await delay(350)
  // The toast's entrance animation must have finished before the pixels are
  // taken, or a mid-slide frame becomes the "before"/"after" copy.
  await waitForDom('toast animation settled', TOAST_SETTLED, 3000)
  const toastProbe = await js<Record<string, unknown>>(BACK_PROBE('project-skills-empty-back'))
  await capture(theme, 'skills-import-failed', {
    ...toastProbe,
    importClicked: clickedImport,
    importCalls: importCalls - importCallsBefore,
  })

  // 返回对话 while the toast is still up (the user's exact sequence).
  const backPoint = await js<{ x: number; y: number } | null>(`(() => {
    const el = document.querySelector('[data-testid="project-skills-empty-back"]')
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  })()`)
  const clickedBack = backPoint ? true : false
  if (backPoint) await clickAt(backPoint.x, backPoint.y)
  await delay(900)
  const after = await js<Record<string, unknown>>(BACK_PROBE('project-skills-empty-back'))
  await capture(theme, 'skills-back-clicked', { ...after, backClicked: clickedBack })

  // Diagnostic fallback (not a scene): a DOM click on the same button after
  // re-opening tells hit-testing apart from a broken handler.
  if (after.overlayPresent) {
    await openSkillsView()
    await waitForDom('empty state again', domHas(`document.querySelector('[data-testid="project-skills-empty-state"]')`), 10_000)
    await delay(300)
    const domClicked = await js<boolean>(`(() => { const b = document.querySelector('[data-testid="project-skills-empty-back"]'); if (!b) return false; b.click(); return true })()`)
    await delay(900)
    const afterDom = await js<Record<string, unknown>>(BACK_PROBE('project-skills-empty-back'))
    writeFileSync(join(OUT, PHASE, theme, 'skills-back-diagnostic.json'), JSON.stringify({
      schema_version: 1, phase: PHASE, source_ref: SOURCE_REF, theme,
      mouseClickLeftOverlay: after.overlayPresent, domClicked, afterDomClick: afterDom,
    }, null, 2))
    console.log(`[poo268] diagnostic: mouse left overlay=${after.overlayPresent} domClick→overlay=${afterDom.overlayPresent}`)
  }
}

async function sceneDetail(theme: 'light' | 'dark') {
  skillsMode = 'one'
  await loadPage(`?lang=zh-Hans&theme=${theme}`)
  await setViewport(VIEWPORT[0], VIEWPORT[1])
  const opened = await openSkillsView({ pinSidebar: true })
  if (!opened) {
    await capture(theme, 'skills-detail', { setupFailed: 'skills nav row not found' })
    return
  }
  await waitForDom('detail page', domHas(`document.querySelector('[data-testid="project-skill-detail-page"]')`), 10_000)
  await delay(500)
  const before = await js<Record<string, unknown>>(BACK_PROBE('project-skill-detail-back'))
  await capture(theme, 'skills-detail', before)
  const backPoint = await js<{ x: number; y: number } | null>(`(() => {
    const el = document.querySelector('[data-testid="project-skill-detail-back"]')
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  })()`)
  if (backPoint) await clickAt(backPoint.x, backPoint.y)
  await delay(900)
  const after = await js<Record<string, unknown>>(BACK_PROBE('project-skill-detail-back'))
  await capture(theme, 'skills-detail-back-clicked', { ...after, backClicked: Boolean(backPoint) })
}

/** POO-268 #3: the overlay as the window's LEFTMOST surface. At 1024 wide the
 * navigator floats; opening the right pane (ratio 0.45) trips
 * shouldAutoHideNavigation (1024×0.55 − list < 360) and drops BOTH navigation
 * columns while the skills view is open — the overlay then starts at the
 * window edge and its「返回对话」lands under the native macOS traffic lights
 * (x 18..78, y 17..29). The native buttons are invisible to the DOM hit test,
 * so the evidence is geometric (backOverlapsStoplight) plus the top bar's
 * padding-left; the injected mouse click still lands (it bypasses the OS), so
 * overlayPresent after the click only proves the handler, never the defect. */
async function sceneStoplight(theme: 'light' | 'dark') {
  skillsMode = 'empty'
  await loadPage(`?lang=zh-Hans&theme=${theme}`)
  await setViewport(1024, 768)
  const opened = await openSkillsView()
  if (!opened) {
    await capture(theme, 'skills-stoplight', { setupFailed: 'skills nav row not found' })
    return
  }
  await waitForDom('empty state', domHas(`document.querySelector('[data-testid="project-skills-empty-state"]')`), 10_000)
  await js<boolean>(`window.__poo268.setRightPane(true)`)
  await delay(1000)
  const before = await js<Record<string, unknown>>(BACK_PROBE('project-skills-empty-back'))
  await capture(theme, 'skills-stoplight', before)
  const backPoint = await js<{ x: number; y: number } | null>(`(() => {
    const el = document.querySelector('[data-testid="project-skills-empty-back"]')
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  })()`)
  if (backPoint) await clickAt(backPoint.x, backPoint.y)
  await delay(900)
  const after = await js<Record<string, unknown>>(BACK_PROBE('project-skills-empty-back'))
  await capture(theme, 'skills-stoplight-back-clicked', { ...after, backClicked: Boolean(backPoint) })
  await js<boolean>(`window.__poo268.setRightPane(false)`)
  await setViewport(VIEWPORT[0], VIEWPORT[1])
}

async function run() {
  if (process.env.POO268_DIAG) {
    skillsMode = 'one'
    // Mirror sceneDetail's preconditions: the SECOND load clears storage.
    await loadPage('?lang=zh-Hans&theme=light')
    await loadPage('?lang=zh-Hans&theme=light')
    await setViewport(VIEWPORT[0], VIEWPORT[1])
    const dump = async (label: string) => {
      const info = await js<unknown>(`(() => {
        const describe = (b) => {
          const r = b.getBoundingClientRect()
          const cs = getComputedStyle(b)
          const cx = Math.round(r.x + r.width / 2), cy = Math.round(r.y + r.height / 2)
          const hit = document.elementFromPoint(cx, cy)
          return { text: (b.textContent || '').trim().slice(0, 30), testid: b.getAttribute('data-testid'), rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)], visibility: cs.visibility, opacity: cs.opacity, pointerEvents: cs.pointerEvents, hit: hit ? (hit.tagName.toLowerCase() + '[' + (hit.getAttribute('data-testid') || '') + ']') : null, hitIsSelf: Boolean(hit && (hit === b || b.contains(hit))) }
        }
        const chainAt = (x, y) => {
          const out = []
          let el = document.elementFromPoint(x, y)
          for (let i = 0; i < 10 && el; i += 1) {
            const cs = getComputedStyle(el)
            out.push(el.tagName.toLowerCase() + (el.getAttribute('data-testid') ? '[' + el.getAttribute('data-testid') + ']' : '') + (el.getAttribute('data-mobile-menu-root') ? '[mmr]' : '') + ' z=' + cs.zIndex + ' pos=' + cs.position + ' tf=' + cs.transform + ' bg=' + cs.backgroundColor)
            el = el.parentElement
          }
          return out
        }
        const skills = Array.from(document.querySelectorAll('button')).find((b) => /^技能\\d*$/.test((b.textContent || '').trim()))
        const sr = skills ? skills.getBoundingClientRect() : null
        const skillsChain = skills ? (() => {
          const out = []
          let el = skills
          for (let i = 0; i < 14 && el && el !== document.body; i += 1) {
            const cs = getComputedStyle(el)
            const r = el.getBoundingClientRect()
            out.push(el.tagName.toLowerCase() + (el.getAttribute('data-testid') ? '[' + el.getAttribute('data-testid') + ']' : '') + ' rect=' + [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)].join(',') + ' z=' + cs.zIndex + ' pos=' + cs.position + ' tf=' + cs.transform + ' op=' + cs.opacity + ' vis=' + cs.visibility + ' pe=' + cs.pointerEvents + ' ov=' + cs.overflow + ' clip=' + (cs.clipPath !== 'none' ? cs.clipPath : '-'))
            el = el.parentElement
          }
          return out
        })() : null
        return {
          dpr: window.devicePixelRatio,
          inner: [window.innerWidth, window.innerHeight],
          testids: Array.from(document.querySelectorAll('[data-testid]')).map((e) => e.getAttribute('data-testid')),
          skillsChain,
          hitAtSkills: sr ? chainAt(Math.round(sr.x + sr.width / 2), Math.round(sr.y + sr.height / 2)) : null,
          hitAtTopLeft: chainAt(102, 27),
          hitAtSkillsHeader: chainAt(100, 14),
        }
      })()`)
      console.log(`[poo268-diag] ${label}:`, JSON.stringify(info, null, 1))
    }
    await dump('initial')
    if (process.env.POO268_DIAG === 'hover') {
      // The user's path in floating-overlay mode: HOVER the chat-header list
      // toggle → the overlay slides in (navigatorOverlayOpen=true, layout still
      // collapsed) → click「技能」inside the overlay → 返回对话.
      const OVERLAY_STATE = `(() => {
        const q = (t) => document.querySelector('[data-testid="' + t + '"]')
        const skills = Array.from(document.querySelectorAll('button')).find((b) => /^技能\\d*$/.test((b.textContent || '').trim()))
        const r = skills ? skills.getBoundingClientRect() : null
        const hit = r ? document.elementFromPoint(Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)) : null
        return {
          skillsRow: Boolean(skills), skillsRect: r ? [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] : null,
          skillsHit: Boolean(hit && skills && (hit === skills || skills.contains(hit))),
          chatToggle: q('chat-session-list-toggle')?.getAttribute('aria-pressed') ?? null,
          navToggle: q('navigator-sidebar-toggle')?.getAttribute('aria-pressed') ?? null,
          overlay: Boolean(q('panel-content-overlay')), empty: Boolean(q('project-skills-empty-state')), list: Boolean(q('project-skills-list-panel')), detail: Boolean(q('project-skill-detail-page')),
          back: Boolean(q('project-skills-empty-back')) || Boolean(q('project-skill-detail-back')),
          contentInert: Boolean(document.querySelector('[data-testid="main-content-panel"]')?.closest('[inert]')),
        }
      })()`
      const hoverTarget = await js<{ x: number; y: number } | null>(`(() => {
        const el = document.querySelector('[data-testid="chat-session-list-toggle"]')
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })()`)
      console.log('[poo268-diag] hover target:', JSON.stringify(hoverTarget), 'before:', JSON.stringify(await js<unknown>(OVERLAY_STATE)))
      if (hoverTarget) {
        const wc = host!.webContents
        wc.sendInputEvent({ type: 'mouseEnter', x: hoverTarget.x, y: hoverTarget.y } as unknown as Electron.MouseInputEvent)
        wc.sendInputEvent({ type: 'mouseMove', x: hoverTarget.x, y: hoverTarget.y } as unknown as Electron.MouseInputEvent)
        for (let i = 0; i < 6; i += 1) {
          await delay(150)
          console.log(`[poo268-diag] hover t+${(i + 1) * 150}ms:`, JSON.stringify(await js<unknown>(OVERLAY_STATE)))
        }
        const point = await js<{ x: number; y: number } | null>(SKILLS_ROW_POINT)
        console.log('[poo268-diag] skills point (hover):', JSON.stringify(point))
        if (point) {
          // Move along the navigator (hover keeps the overlay alive), then click.
          wc.sendInputEvent({ type: 'mouseMove', x: hoverTarget.x, y: hoverTarget.y + 40 } as unknown as Electron.MouseInputEvent)
          await delay(120)
          wc.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y } as unknown as Electron.MouseInputEvent)
          await delay(120)
          wc.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
          wc.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
          for (let i = 0; i < 5; i += 1) {
            await delay(200)
            console.log(`[poo268-diag] after-skills t+${(i + 1) * 200}ms:`, JSON.stringify(await js<unknown>(OVERLAY_STATE)))
          }
          await capture('light', 'diag-hover-skills-open', null)
          const backPoint = await js<{ x: number; y: number } | null>(`(() => {
            const el = document.querySelector('[data-testid="project-skills-empty-back"]') || document.querySelector('[data-testid="project-skill-detail-back"]')
            if (!el) return null
            const r = el.getBoundingClientRect()
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
          })()`)
          console.log('[poo268-diag] back point:', JSON.stringify(backPoint))
          if (backPoint) {
            await clickAt(backPoint.x, backPoint.y)
            for (let i = 0; i < 5; i += 1) {
              await delay(200)
              console.log(`[poo268-diag] after-back t+${(i + 1) * 200}ms:`, JSON.stringify(await js<unknown>(OVERLAY_STATE)))
            }
            await capture('light', 'diag-hover-back-clicked', null)
          }
        }
      }
      return
    }
    const opened = await openSkillsView()
    console.log('[poo268-diag] openSkillsView =>', opened)
    await delay(800)
    await dump('after-open')
    console.log('[poo268-diag] overlay:', JSON.stringify(await js<unknown>(`({ overlay: Boolean(document.querySelector('[data-testid="panel-content-overlay"]')), empty: Boolean(document.querySelector('[data-testid="project-skills-empty-state"]')), list: Boolean(document.querySelector('[data-testid="project-skills-list-panel"]')), detail: Boolean(document.querySelector('[data-testid="project-skill-detail-page"]')) })`)))
    await capture('light', 'diag-after-open', null)
    return
  }
  for (const theme of THEMES) {
    await sceneEmpty(theme)
    await sceneDetail(theme)
    await sceneStoplight(theme)
  }
}

/* ── main ───────────────────────────────────────────────────────────────── */

async function main() {
  app.setPath('userData', join(BUILD, 'profile'))
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  app.commandLine.appendSwitch('disable-features', 'MacWebContentsOcclusion')
  await app.whenReady()
  if (!INTERACTIVE) {
    app.dock?.hide()
  }
  app.on('web-contents-created', (_e, wc) => observeWebContents(wc))

  registerFixtureIpc()
  mkdirSync(join(OUT, PHASE), { recursive: true })

  const isMac = process.platform === 'darwin'
  host = new BrowserWindow({
    width: INTERACTIVE ? 1024 : 1280,
    height: INTERACTIVE ? 768 : 800,
    useContentSize: true,
    ...(INTERACTIVE && isMac
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 18, y: 17 } }
      : { frame: false }),
    enableLargerThanScreen: !INTERACTIVE,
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

  if (INTERACTIVE) {
    // Interactive manual-click verification mode (macOS native traffic lights visible):
    // open the narrow 1024x768 + right-pane skills empty state where 「返回对话」
    // sits immediately right of the native traffic lights, and keep the window open
    // until the user closes it. A corner badge names the phase so the baseline and
    // the fixed build can be opened side by side.
    skillsMode = (process.env.POO268_INTERACTIVE_MODE === 'one' ? 'one' : 'empty')
    const theme = process.env.POO268_INTERACTIVE_THEME === 'dark' ? 'dark' : 'light'
    await loadPage(`?lang=zh-Hans&theme=${theme}`)
    const opened = await openSkillsView()
    if (opened) {
      await waitForDom('skills surface', domHas(`document.querySelector('[data-testid="project-skills-empty-state"],[data-testid="project-skill-detail-page"]')`), 10_000)
      await js<boolean>(`window.__poo268.setRightPane(true)`)
      await delay(600)
    }
    const phaseLabel = PHASE === 'after' ? '修复后' : '修复前'
    await js<boolean>(`(() => {
      const badge = document.createElement('div')
      badge.id = 'poo268-interactive-badge'
      badge.textContent = ${JSON.stringify(`POO-268 · ${phaseLabel} · ${SOURCE_REF.slice(0, 9)} · 请点左上角「返回对话」`)}
      badge.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;pointer-events:none;font:12px/1.4 -apple-system,system-ui,sans-serif;padding:6px 10px;border-radius:999px;background:rgba(0,0,0,.72);color:#fff;box-shadow:0 2px 8px rgba(0,0,0,.3)'
      document.body.appendChild(badge)
      return true
    })()`)
    host.setTitle(`POO-268 ${phaseLabel} · 手点验证「返回对话」`)
    host.focus()
    console.log(`[poo268-skills-import] interactive window ready (${phaseLabel}) — click 「返回对话」 directly on macOS desktop; close window to exit.`)
    await new Promise<void>((resolve) => {
      host!.once('closed', () => resolve())
    })
    app.exit(0)
    return
  }

  let runError: string | null = null
  console.log('[poo268] window created, starting scenes')
  try {
    await run()
  } catch (error) {
    runError = String((error as Error).stack ?? error)
    console.error('[poo268] run failed:', runError)
  }

  const assertionRows = captures.flatMap((capture) => (capture.assertions ?? []).map((assertion) => ({ id: capture.id, ...assertion })))
  const assertionMisses = assertionRows.filter((row) => !row.pass)
  const summary = {
    schema_version: 1,
    phase: PHASE,
    source_ref: SOURCE_REF,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    importCalls,
    captureCount: captures.length,
    okCount: captures.filter(c => c.ok).length,
    failed: captures.filter(c => !c.ok).map(c => ({ id: c.id, reason: c.reason })),
    assertions: { total: assertionRows.length, passed: assertionRows.length - assertionMisses.length, failed: assertionMisses.length },
    captures,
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
  console.log(`[poo268-skills-import] phase=${PHASE} captures=${captures.length} ok=${summary.okCount} exit=${exitCode}`)
  // A miss is the documented defect on the baseline (PHASE=before) and an
  // acceptance failure on the fix (PHASE=after, already reflected in exit).
  console.log(`[poo268-skills-import] assertions=${assertionRows.length} passed=${summary.assertions.passed} failed=${assertionMisses.length}`)
  for (const row of assertionMisses) console.log(`  ASSERT-FAIL ${row.id} :: ${row.name} (want ${row.want})`)
  host!.destroy()
  app.exit(exitCode)
}

process.on('uncaughtException', (error) => {
  errors.push(`[main] uncaughtException: ${String(error.stack ?? error)}`)
  console.error('[poo268] uncaughtException:', error)
})

void main()
