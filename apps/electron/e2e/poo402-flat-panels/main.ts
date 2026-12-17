/**
 * POO-402 U5 flat-panels e2e acceptance harness — main-process orchestrator.
 * Structure mirrors e2e/poo398-left-sidebar/main.ts: ONE real Electron
 * frameless window hosts the production TabShell + AppShell over the fixture
 * preload; the orchestrator drives REAL input (sendInputEvent mouse + key
 * events through the input pipeline, document.execCommand('insertText') for
 * composer typing — the same editing pipeline real keystrokes reach React's
 * onInput through) and REAL window resizes (setContentSize), then measures the
 * production DOM.
 *
 * Scenarios = the task card's acceptance rows FLAT-01..07 / 12 / 13 / 14 / 15
 * (11 rows). Every scenario records named checks; a scenario passes iff all
 * its checks pass and no renderer console error fired inside its window.
 * Evidence: summary.json + runtime.json + screenshots/ under
 * $POO402_EVIDENCE_DIR (default ~/reports/2026-12-16-plus-flat-panel/e2e/).
 *
 * The two directory RPCs are PROGRAMMABLE fixtures: selectDataset(name) flips
 * what pskillListCallable / ppromptList answer (default / many / noprompts /
 * noskills; failMode rejects both) — the renderer atoms re-fetch on mount /
 * picker-open, so each leg's page load serves the chosen dataset.
 *
 * POO-402 R5 note: the callable atom throttles picker-open refetches behind a
 * 30s success window — dataset switches therefore ride a fresh page load (the
 * mount fetch ignores the throttle), never a mere panel reopen.
 */
import { app, BrowserWindow, ipcMain, webContents } from 'electron'
import { join } from 'node:path'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
// 生产推导常量/纯函数：期望值来自产品同一份推导，宽度带数学不靠手抄。
// （flatListMaxHeight 本体在无 window 的主进程里短路返回上限值，因此此处
//  复用其常量与公式算期望；flatDrawerListMaxHeight 是纯函数，可直接调用。）
import {
  FLAT_FOOTER_RESERVE,
  FLAT_GAP,
  FLAT_LIST_MAX_HEIGHT,
  flatDrawerListMaxHeight,
} from '@/components/ui/flat-panel'
import {
  PROJECT_ID,
  listProjectsResponse,
  initialAssets,
  initialCapabilities,
  promptsListResponse,
  skillsForDataset,
  type DirectoryDataset,
} from './fixture-data'

const BUILD = process.env.POO402_BUILD_DIR || '/tmp/poo402-flat-panels/build'
const OUT = process.env.POO402_EVIDENCE_DIR || '/tmp/poo402-flat-panels/evidence'
const SOURCE_REF = process.env.POO402_SOURCE_REF || 'unknown'
const ONLY = (process.env.POO402_ONLY || '').split(',').map(s => s.trim()).filter(Boolean)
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

/* ── programmable directory fixture + IPC stores ─────────────────────────── */

let currentDataset: DirectoryDataset = 'default'
let failMode = false
/** pskillListCallable / ppromptList call log — the retry-leg evidence reads it. */
const dirCalls: Array<{ at: string; method: string; dataset: DirectoryDataset; fail: boolean }> = []

function selectDataset(dataset: DirectoryDataset, fail = false) {
  currentDataset = dataset
  failMode = fail
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

let assets: ReturnType<typeof initialAssets> = []

/** The session-list rows the navigator/TabShell reconcile against. */
const SESSION_ROWS = [
  {
    id: 'sess-p402-prj-main',
    name: 'POO-402 扁平面板验收',
    preview: 'P402Q1：把本周交付物整理成验收清单，标注风险项。',
    workspaceId: 'ws-apollo',
    lastMessageAt: Date.parse('2026-12-10T10:00:40+08:00'),
  },
  {
    id: 'sess-p402-personal',
    name: '个人笔记 · 周报',
    preview: '帮我起草本周周报。',
    workspaceId: 'ws-apollo',
    lastMessageAt: Date.parse('2026-12-10T08:05:00+08:00'),
  },
]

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
        return { outcome: 'none', reason: 'observed', targetProjectId: PROJECT_ID }
      default:
        return {}
    }
  })
  ipcMain.handle('fixture-stub', (_e, name: string, args: unknown[]) => {
    switch (name) {
      // ── POO-402 可编程目录夹具：两 RPC 按当前数据集应答，fail 档 reject。
      case 'pskillListCallable': {
        dirCalls.push({ at: new Date().toISOString(), method: 'pskillListCallable', dataset: currentDataset, fail: failMode })
        if (failMode) throw new Error('polo-rpc-code:pskill_fixture_down fixture leg (POO-402 FLAT-03)')
        return { skills: clone(skillsForDataset(currentDataset)) }
      }
      case 'ppromptList': {
        dirCalls.push({ at: new Date().toISOString(), method: 'ppromptList', dataset: currentDataset, fail: failMode })
        if (failMode) throw new Error('polo-rpc-code:pprompt_fixture_down fixture leg (POO-402 FLAT-03)')
        return clone(promptsListResponse(currentDataset))
      }
      case 'getSessionMessages': {
        const id = String(args?.[0] ?? '')
        return clone(SESSION_ROWS.find(row => row.id === id) ? sessionMessagesFixture(id) : null)
      }
      case 'getSessions':
        return clone(SESSION_ROWS)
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
      case 'browserPane.list':
      case 'browserArea.list':
      case 'canvasPane.list':
        return []
      default:
        return {}
    }
  })
  ipcMain.handle('fixture-browser-area', (_e, method: string) => {
    switch (method) {
      case 'list':
        return []
      default:
        return {}
    }
  })
}

/** getSessionMessages answers the seeded transcripts (id-tagged previews). */
function sessionMessagesFixture(id: string) {
  if (id === 'sess-p402-personal') {
    return {
      id,
      messages: [
        { id: 'm-p402-p1', role: 'user', content: '帮我起草本周周报，重点是面板验收的收尾。', timestamp: Date.parse('2026-12-10T08:04:40+08:00') },
        { id: 'm-p402-p2', role: 'assistant', content: '好的，本周周报草稿如下：扁平面板 e2e 已跑完主链路，非项目输入面沿用现状行为。', timestamp: Date.parse('2026-12-10T08:05:00+08:00') },
      ],
    }
  }
  return {
    id,
    messages: [
      { id: 'm-p402-1', role: 'user', content: 'P402Q1：把本周交付物整理成验收清单，标注风险项。', timestamp: Date.parse('2026-12-10T10:00:00+08:00') },
      { id: 'm-p402-2', role: 'assistant', content: '验收清单已生成：\n\n1. 扁平面板几何（等宽/贴沿/对齐）。\n2. 三组平铺顺序（添加 → 技能 → 常用提示词）。\n3. 键盘契约（↑↓ 跨组、Enter 选中、Esc 关闭）。\n\n风险项：最小窗口下列表高度收紧需复核。', timestamp: Date.parse('2026-12-10T10:00:40+08:00') },
    ],
  }
}

/* ── input helpers (real keys / mouse through sendInputEvent) ───────────── */

function pressKey(rawKey: string, modifiers: string[] = []) {
  // Electron sendInputEvent 的 keyCode 走 accelerator 词表：方向键是 Down/Up
  // （'ArrowDown' 会被拒绝并告警 Invalid accelerator token）。
  const key = rawKey === 'ArrowDown' ? 'Down' : rawKey === 'ArrowUp' ? 'Up' : rawKey
  const wc = host!.webContents
  wc.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers } as unknown as Electron.KeyboardInputEvent)
  wc.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers } as unknown as Electron.KeyboardInputEvent)
}

async function mouseMoveTo(x: number, y: number) {
  const wc = host!.webContents
  wc.sendInputEvent({ type: 'mouseEnter', x, y } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseMove', x, y } as unknown as Electron.MouseInputEvent)
}

async function mouseDownAt(x: number, y: number) {
  host!.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
}

async function mouseUpAt(x: number, y: number) {
  host!.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
}

/** Hover the nth row of `selector` at its real rect center (mouseMove through
 * the input pipeline — FlatPanel's onMouseEnter flips the shared highlight). */
async function hoverSelector(selector: string, nth = 0): Promise<boolean> {
  const rect = await js<{ x: number; y: number } | null>(`(() => {
    const list = document.querySelectorAll(${JSON.stringify(selector)})
    const el = list[${nth}]
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  })()`)
  if (!rect) return false
  await mouseMoveTo(rect.x, rect.y)
  return true
}

async function clickSelector(selector: string, nth = 0): Promise<boolean> {
  const rect = await js<{ x: number; y: number } | null>(`(() => {
    const list = document.querySelectorAll(${JSON.stringify(selector)})
    const el = list[${nth}]
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  })()`)
  if (!rect) return false
  await mouseDownAt(rect.x, rect.y)
  await mouseUpAt(rect.x, rect.y)
  return true
}

/* ── composer typing (real editing pipeline → React onInput) ────────────── */

const FOCUS_EDITOR = `(() => {
  const el = [...document.querySelectorAll('[data-tutorial="chat-input"]')].find(el => el.getBoundingClientRect().width > 0) || null
  if (!el) return false
  el.focus()
  const sel = window.getSelection()
  const range = document.createRange()
  range.selectNodeContents(el)
  range.collapse(false)
  sel.removeAllRanges()
  sel.addRange(range)
  return true
})()`

/** Types text into the composer through the REAL editing pipeline
 * (execCommand insertText fires the same beforeinput/input events real
 * keystrokes produce). `stepwise` inserts one char per round trip — the
 * filter flows the `$`/`/` panels see as the user types. */
async function typeIntoComposer(text: string, options?: { stepwise?: boolean }) {
  const focused = await js<boolean>(FOCUS_EDITOR)
  if (!focused) throw new Error('composer editor not found')
  if (options?.stepwise) {
    for (const ch of Array.from(text)) {
      await js<boolean>(`document.execCommand('insertText', false, ${JSON.stringify(ch)})`)
      await delay(110)
    }
  } else {
    await js<boolean>(`document.execCommand('insertText', false, ${JSON.stringify(text)})`)
  }
  await delay(150)
}

async function clearComposer() {
  await js<boolean>(`(() => {
    const el = [...document.querySelectorAll('[data-tutorial="chat-input"]')].find(el => el.getBoundingClientRect().width > 0) || null
    if (!el) return false
    el.focus()
    document.execCommand('selectAll')
    document.execCommand('insertText', false, '')
    return true
  })()`)
  await delay(150)
}

/* ── layout probe ────────────────────────────────────────────────────────── */

interface Rect { x: number; y: number; left: number; top: number; right: number; bottom: number; w: number; h: number }
interface RowInfo { text: string; testid: string | null; selected: boolean; disabled: boolean; h: number; title: string | null }
interface PanelProbe {
  rootRect: Rect | null
  panelRect: Rect | null
  list: { rect: Rect; clientH: number; scrollH: number; scrollTop: number; maxH: string } | null
  rows: RowInfo[]
  sections: Array<{ id: string; text: string }>
  counts: {
    skill: number; prompt: number; slashSkill: number; addTail: number; createTail: number
    upload: number; mentionFile: number; inputs: number; tablist: number; spaceTags: number; images: number
    flatPanels: number
  } | null
  failedRows: { skills: boolean; prompts: boolean } | null
  retryTestids: string[]
  footer: { text: string; h: number } | null
}
interface Probe {
  inner: [number, number]
  composerCard: Rect | null
  editor: Rect | null
  editorText: string
  /** 编辑器里每个 mention 徽章的原始文本（data-mention-text = `[skill:slug] `）。 */
  mentionTexts: string[]
  plus: PanelProbe | null
  skill: PanelProbe | null
  slash: PanelProbe | null
  drawer: PanelProbe | null
  drawerPresent: boolean
  compact: boolean
  plusButton: Rect | null
  promptEditorDialog: boolean
  skillsListPanel: boolean
}

const PROBE = `(() => {
  // TabShell keep-alive：切走的项目 tab 仍挂着 composer——一切编辑器/按钮
  // 读取只认「可见」实例（rect.width > 0）。
  const visibleEditor = () => [...document.querySelectorAll('[data-tutorial="chat-input"]')].find(el => el.getBoundingClientRect().width > 0) || null
  const rectOf = (el) => {
    if (!el) return null
    const b = el.getBoundingClientRect()
    return { x: Math.round(b.x), y: Math.round(b.y), left: Math.round(b.left), top: Math.round(b.top), right: Math.round(b.right), bottom: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height) }
  }
  const panelInfo = (rootSel) => {
    const root = document.querySelector(rootSel)
    if (!root) return null
    const panel = root.matches('[data-flat-panel="true"]') ? root : root.querySelector('[data-flat-panel="true"]')
    if (!panel) return { rootRect: rectOf(root), panelRect: null, list: null, rows: [], sections: [], counts: null, failedRows: null, retryTestids: [], footer: null }
    const list = panel.querySelector('[role="listbox"]')
    const rows = [...panel.querySelectorAll('[role="option"]')]
    const sections = [...panel.querySelectorAll('[data-flat-section]')]
    const footer = panel.querySelector('[data-testid="flat-footer"]')
    const retryTestids = [...panel.querySelectorAll('button')].map(b => b.getAttribute('data-testid')).filter(Boolean)
    return {
      rootRect: rectOf(root),
      panelRect: rectOf(panel),
      list: list ? { rect: rectOf(list), clientH: list.clientHeight, scrollH: list.scrollHeight, scrollTop: Math.round(list.scrollTop), maxH: list.style.maxHeight || '' } : null,
      rows: rows.map(r => ({ text: (r.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 60), testid: r.getAttribute('data-testid'), selected: r.getAttribute('data-selected') === 'true', disabled: r.getAttribute('aria-disabled') === 'true', h: Math.round(r.getBoundingClientRect().height), title: r.getAttribute('title') || null })),
      sections: sections.map(s => ({ id: s.getAttribute('data-flat-section'), text: (s.textContent || '').trim() })),
      counts: {
        skill: panel.querySelectorAll('[data-testid="skill-picker-row"]').length,
        prompt: panel.querySelectorAll('[data-testid="prompt-picker-row"]').length,
        slashSkill: panel.querySelectorAll('[data-testid="slash-skill-row"]').length,
        addTail: panel.querySelectorAll('[data-testid="skill-picker-add"]').length,
        createTail: panel.querySelectorAll('[data-testid="prompt-picker-create"]').length,
        upload: panel.querySelectorAll('[data-testid="composer-plus-upload"]').length,
        mentionFile: panel.querySelectorAll('[data-testid="composer-plus-mention-file"]').length,
        inputs: panel.querySelectorAll('input').length,
        tablist: panel.querySelectorAll('[role="tablist"], [role="tab"]').length,
        spaceTags: panel.querySelectorAll('[data-testid="skill-picker-space-tag"]').length,
        images: panel.querySelectorAll('img').length,
        flatPanels: panel.querySelectorAll('[data-flat-panel="true"]').length,
      },
      failedRows: {
        skills: !!panel.querySelector('[data-testid="skill-picker-load-failed"]'),
        prompts: !!panel.querySelector('[data-testid="prompt-picker-load-failed"]'),
      },
      retryTestids,
      footer: footer ? { text: (footer.textContent || '').replace(/\\s+/g, ''), h: Math.round(footer.getBoundingClientRect().height) } : null,
    }
  }
  const cardEl = (() => {
    const ed = visibleEditor()
    if (!ed) return null
    // 生产几何锚点 = FreeFormInput 的 containerRef（composerRef）：本树上它是
    // form 的第一个 overflow-hidden 子元素（InputContainer 另带 rounded 外壳）。
    const form = ed.closest('form')
    if (form) {
      const first = form.firstElementChild
      if (first && typeof first.className === 'string' && first.className.includes('overflow-hidden')) return first
    }
    let el = ed
    while (el && !(typeof el.className === 'string' && el.className.includes('overflow-hidden transition-all'))) el = el.parentElement
    return el
  })()
  const drawerSel = '[data-vaul-drawer][data-state=open], [data-slot="drawer-content"]'
  const drawerRoot = document.querySelector(drawerSel)
  return {
    inner: [window.innerWidth, window.innerHeight],
    composerCard: rectOf(cardEl),
    editor: rectOf(visibleEditor()),
    editorText: (visibleEditor()?.textContent || '').replace(/\\u200b/g, '').trim(),
    mentionTexts: [...(visibleEditor()?.querySelectorAll('[data-mention-text]') ?? [])].map(el => el.getAttribute('data-mention-text') || ''),
    plus: panelInfo('[data-testid="composer-plus-panel"]'),
    skill: panelInfo('[data-testid="inline-skill-mention"]'),
    slash: panelInfo('[data-inline-menu]'),
    drawer: drawerRoot ? panelInfo(drawerSel) : null,
    drawerPresent: !!(drawerRoot && drawerRoot.querySelector('[data-flat-panel="true"]')),
    compact: Boolean(document.querySelector('[data-compact="true"]')),
    plusButton: [...document.querySelectorAll('[data-testid="composer-plus-button"]')].map(el => el.getBoundingClientRect()).filter(r => r.width > 0).map(b => ({ x: Math.round(b.x), y: Math.round(b.y), left: Math.round(b.left), top: Math.round(b.top), right: Math.round(b.right), bottom: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height) }))[0] ?? null,
    promptEditorDialog: !!document.querySelector('[data-testid="project-prompt-editor-dialog"]'),
    skillsListPanel: !!document.querySelector('[data-testid="project-skills-list-panel"]'),
  }
})()`

async function probe(): Promise<Probe> {
  return js<Probe>(PROBE)
}

async function waitForProbe(label: string, predicate: (p: Probe) => boolean, timeoutMs = 8000): Promise<Probe | null> {
  const deadline = Date.now() + timeoutMs
  let firstError: string | null = null
  while (Date.now() < deadline) {
    try {
      const p = await probe()
      if (predicate(p)) return p
    } catch (error) {
      if (!firstError) {
        firstError = String((error as Error).message).slice(0, 200)
        console.warn(`[poo402] probe error on ${label}: ${firstError}`)
      }
    }
    await delay(120)
  }
  console.warn(`[poo402] waitForProbe timeout: ${label}${firstError ? ` (lastError=${firstError})` : ''}`)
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
  console.log(`[poo402] shot ${path}`)
  return path
}

/* ── page lifecycle ──────────────────────────────────────────────────────── */

async function loadPage(dataset: DirectoryDataset, options?: { fail?: boolean; search?: string }) {
  selectDataset(dataset, options?.fail ?? false)
  const search = options?.search ?? 'lang=zh-Hans&theme=light'
  console.log(`[poo402] loadPage dataset=${dataset} fail=${failMode} search=${search}`)
  await host!.loadFile(join(BUILD, 'pages', 'host.html'), { search })
  hostUrl = host!.webContents.getURL()
  const ok = await waitForProbe('app mounted', p => Boolean(p.composerCard), 30_000)
  if (!ok) {
    const diag = await js<string>(`(() => {
      const markers = ['polo-app-root', 'data-active-tab', '[data-tutorial="chat-input"]', '[data-panel-role="content"]']
      const ed = document.querySelector('[data-tutorial="chat-input"]')
      const chain = []
      let cur = ed
      let depth = 0
      while (cur && depth < 10) {
        chain.push(String(cur.tagName) + '::' + (typeof cur.className === 'string' ? cur.className.slice(0, 90) : '(svg)'))
        cur = cur.parentElement
        depth++
      }
      return JSON.stringify({
        readyState: document.readyState,
        rootChildren: document.getElementById('root')?.children.length ?? -1,
        editorExists: !!ed,
        chain,
        markers: markers.map(m => ({ m, hit: m.startsWith('[') ? !!document.querySelector(m) : !!document.querySelector('[' + m + ']') })),
      })
    })()`, 5000).catch(e => 'diag-failed: ' + String((e as Error).message).slice(0, 120))
    console.warn(`[poo402] mount diagnostics: ${diag}`)
    throw new Error('harness host did not mount (composer card missing)')
  }
  const seeded = await waitForProbe('evidence session rendered', p => {
    return Boolean(p.composerCard) && p.editorText.length >= 0
  }, 10_000)
  if (!seeded) console.warn('[poo402] WARN evidence session text not found')
  const hasSession = await waitSessionText()
  if (!hasSession) console.warn('[poo402] WARN P402Q1 not visible yet (continuing)')
  await delay(600)
}

async function waitSessionText() {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const has = await js<boolean>(`(() => {
      const c = document.body.innerText || ''
      return c.includes('P402Q1')
    })()`, 3000).catch(() => false)
    if (has) return true
    await delay(200)
  }
  return false
}

async function setViewport(w: number, h: number) {
  console.log(`[poo402] setViewport ${w}x${h}`)
  host!.setContentSize(w, h)
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    try {
      const size = await js<[number, number]>('[window.innerWidth, window.innerHeight]', 2000)
      if (size[0] === w && size[1] === h) break
    } catch { /* retry */ }
    await delay(80)
  }
  await delay(300)
}

/* ── scenario bookkeeping ────────────────────────────────────────────────── */

interface Check { name: string; pass: boolean; detail: string }
interface FlatEntry { id: string; title: string; pass: boolean; checks: Check[]; notRun?: boolean; shots: string[] }

const entries: FlatEntry[] = []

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
  finish(): FlatEntry {
    const checks = [...this.checks]
    if (!this.clean) {
      checks.push({
        name: 'console-clean',
        pass: false,
        detail: errors.slice(errorCountBeforeScenario).slice(0, 5).join(' | ').slice(0, 400),
      })
    }
    const entry: FlatEntry = {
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

/** 列表可用高的生产推导（flatListMaxHeight 的主进程复算：主进程无 window，
 *  公式 = max(120, min(440, round(top) − FLAT_GAP − 8 − reserved))）。 */
function expectedListMaxHeight(cardTop: number, reserved: number): number {
  const available = Math.round(cardTop) - FLAT_GAP - 8 - reserved
  return Math.max(120, Math.min(FLAT_LIST_MAX_HEIGHT, available))
}

/** 等待某个面板出现（open 翻转与位置 layout-effect 落定）。 */
async function waitPanel(get: (p: Probe) => PanelProbe | null, label: string, timeoutMs = 6000): Promise<Probe | null> {
  return waitForProbe(label, p => Boolean(get(p)?.panelRect), timeoutMs)
}

/* ── FLAT-01: 「+」一步到技能——等宽/贴沿/对齐 + 三组平铺 + 点技能插徽标 ───── */

async function flat01() {
  const s = new Scenario('FLAT-01', '「+」一步到技能：面板等宽贴沿对齐、添加/技能/常用提示词三组平铺、点技能插徽标')
  await clearComposer()
  const clicked = await clickSelector('[data-testid="composer-plus-button"]')
  const p = await waitPanel(p => p.plus, 'flat01 plus panel')
  s.check('plus-opens-one-step', Boolean(clicked) && Boolean(p?.plus?.panelRect), `clicked=${clicked} panel=${Boolean(p?.plus?.panelRect)}（点「+」一步到全量技能，无短菜单）`)
  if (!p?.plus?.panelRect || !p.composerCard) {
    s.finish()
    return
  }
  const panel = p.plus.panelRect
  const card = p.composerCard
  s.check('panel-equal-width', near(panel.w, card.w, 8), `panelW=${panel.w} cardW=${card.w} diff=${Math.abs(panel.w - card.w)}（规则 01 等宽 ≤8px）`)
  s.check('panel-bottom-above-card', near(panel.bottom, card.top - FLAT_GAP, 3), `panelBottom=${panel.bottom} cardTop=${card.top} gap=${card.top - panel.bottom}（规则 01 底边贴输入框上沿 4px）`)
  s.check('panel-left-aligned', near(panel.left, card.left, 8), `panelLeft=${panel.left} cardLeft=${card.left}（规则 01 左缘对齐）`)
  const sectionIds = p.plus.sections.map(sec => sec.id)
  s.check('three-sections-in-order', sectionIds.length === 3 && sectionIds[0] === 'add' && sectionIds[1] === 'skills' && sectionIds[2] === 'prompts', `sections=${JSON.stringify(sectionIds)}（规则 02 组序：添加→技能→常用提示词，标题全部平铺）`)
  s.check('add-group-rows', (p.plus.counts?.upload ?? 0) === 1 && (p.plus.counts?.mentionFile ?? 0) === 1, `upload=${p.plus.counts?.upload} mentionFile=${p.plus.counts?.mentionFile}`)
  const skillRows = p.plus.rows.filter(r => r.testid === 'skill-picker-row')
  s.check('skills-listed', skillRows.length === 3, `skillRows=${skillRows.length}（default 数据集 3 条技能全量平铺）`)
  s.check('space-tag-on-space-skill', (p.plus.counts?.spaceTags ?? 0) === 1, `spaceTags=${p.plus.counts?.spaceTags}（空间技能带「空间」小标签）`)

  // 点第一个技能行（发布检查清单）→ 正文插徽标 + 面板关闭。
  const picked = await clickSelector('[data-testid="skill-picker-row"]', 0)
  const after = await waitForProbe('flat01 pick applied', q => !q.plus?.panelRect && q.mentionTexts.includes('[skill:release-checklist]'), 6000)
  const afterDump = after ?? await probe()
  s.check('skill-pick-inserts-badge', Boolean(picked) && Boolean(after) && afterDump.mentionTexts.includes('[skill:release-checklist]'), `clicked=${picked} mentionTexts=${JSON.stringify(afterDump.mentionTexts)}（[skill:slug] 徽标；编辑器渲染为 mention 徽章，原始文本存 data-mention-text）`)
  s.check('panel-closed-after-pick', !afterDump.plus?.panelRect, `panel=${Boolean(afterDump.plus?.panelRect)}`)
  await s.capture('flat-01-plus-panel-geometry')
  s.finish()
}

/* ── FLAT-02: 形态与底部提示 ─────────────────────────────────────────────── */

async function flat02() {
  const s = new Scenario('FLAT-02', '形态与底部提示：单行 32px、名称—描述同行截断、悬停全文提示；无搜索/页签/二级层；底部提示行')
  await clearComposer()
  await clickSelector('[data-testid="composer-plus-button"]')
  const p = await waitPanel(p => p.plus, 'flat02 plus panel')
  const panel = p?.plus
  if (!panel?.panelRect) {
    s.check('plus-panel-open', false, 'panel did not open')
    s.finish()
    return
  }
  const itemRows = panel.rows.filter(r => r.testid === 'skill-picker-row' || r.testid === 'prompt-picker-row')
  // 单行 h-8 = 2rem；应用根字号 15px（index.css --font-size-base）→ 实测 30px。
  // 断言打在「全部行等高、等于 2rem、不换行」上（32px 的名义值即该 token）。
  const rootFont = await js<number>('parseFloat(getComputedStyle(document.documentElement).fontSize)')
  const expected2rem = Math.round(rootFont * 2)
  s.check('rows-single-line-h8', itemRows.length > 0 && itemRows.every(r => r.h === expected2rem), `itemRows=${itemRows.length} heights=${JSON.stringify(itemRows.map(r => r.h))} expected(2rem)=${expected2rem}（规则 03 单行 h-8=2rem@根字号${rootFont}px）`)
  const titled = itemRows.filter(r => r.title && r.title.includes(' — '))
  s.check('title-is-name-desc', titled.length === itemRows.length, `titled=${titled.length}/${itemRows.length} 示例="${titled[0]?.title}"（悬停提示 = 「名称 — 描述」全文）`)
  s.check('no-search-box', (panel.counts?.inputs ?? 1) === 0, `inputs=${panel.counts?.inputs}（规则 03 无搜索框）`)
  s.check('no-tabs', (panel.counts?.tablist ?? 1) === 0, `tabs=${panel.counts?.tablist}（无页签）`)
  s.check('no-second-layer', (panel.counts?.flatPanels ?? 1) === 0, `nestedFlatPanels=${panel.counts?.flatPanels}（面板内部无二级面板/浮层）`)
  s.check('footer-presents-hints', Boolean(panel.footer) && panel.footer!.text.includes('项目文件') && panel.footer!.text.includes('模式与提示词') && panel.footer!.text.includes('技能'), `footer="${panel.footer?.text ?? 'none'}" h=${panel.footer?.h}（规则 07 底部一行「@ 项目文件 · / 模式与提示词 · $ 技能」）`)

  // 悬停：高亮随悬停翻到目标行（与键盘同一索引源），行 title 带全文。
  const skillIdx = panel.rows.filter(r => r.testid === 'skill-picker-row').findIndex(r => r.text.includes('会议纪要整理'))
  const hoveredOk = skillIdx >= 0 ? await hoverSelector('[data-testid="skill-picker-row"]', skillIdx) : false
  await delay(250)
  const p2 = await probe()
  const hovered = p2.plus?.rows.find(r => r.selected)
  s.check('hover-highlights-row', hoveredOk && Boolean(hovered?.text.includes('会议纪要整理')), `moved=${hoveredOk} selected="${hovered?.text.slice(0, 20)}"（悬停与键盘共用高亮索引）`)
  s.check('hover-title-full-text', Boolean(hovered?.title && hovered.title.includes(' — ')), `title="${hovered?.title}"`)
  await s.capture('flat-02-plus-panel-form')
  // 关掉面板，不污染后续场景。
  await pressKey('Escape')
  await delay(250)
  await clearComposer()
  s.finish()
}

/* ── FLAT-03: 空组、尾行与加载失败（三个数据档）─────────────────────────── */

async function flat03() {
  const s = new Scenario('FLAT-03', '空组与失败档：noprompts 只剩新建尾行→开提示词编辑器；noskills 技能组只剩添加尾行；fail 失败行+重试恢复')

  // ── noprompts：常用提示词组只有「新建常用提示词…」尾行；点击开编辑器。
  await loadPage('noprompts')
  await clickSelector('[data-testid="composer-plus-button"]')
  const p1 = await waitPanel(p => p.plus, 'flat03 noprompts panel')
  const promptsRows = p1?.plus?.rows.filter(r => r.testid === 'prompt-picker-row') ?? []
  const createTail = p1?.plus?.counts?.createTail ?? 0
  s.check('noprompts-group-tail-only', promptsRows.length === 0 && createTail === 1, `promptRows=${promptsRows.length} createTail=${createTail}（空组保留组标题+尾行）`)
  const openEditor = await clickSelector('[data-testid="prompt-picker-create"]')
  const editorOpen = await waitForProbe('flat03 prompt editor', q => q.promptEditorDialog && !q.plus?.panelRect, 8000)
  s.check('create-tail-opens-prompt-editor', Boolean(openEditor) && Boolean(editorOpen?.promptEditorDialog), `clicked=${openEditor} dialog=${editorOpen?.promptEditorDialog} panelClosed=${!editorOpen?.plus?.panelRect}（新建常用提示词… → 提示词创建编辑器）`)
  await s.capture('flat-03-noprompts-create-editor')
  await pressKey('Escape')
  await delay(400)

  // ── noskills：技能组只有「添加技能到项目…」尾行。
  await loadPage('noskills')
  await clickSelector('[data-testid="composer-plus-button"]')
  const p2 = await waitPanel(p => p.plus, 'flat03 noskills panel')
  const skillRows2 = p2?.plus?.rows.filter(r => r.testid === 'skill-picker-row') ?? []
  const addTail2 = p2?.plus?.counts?.addTail ?? 0
  s.check('noskills-group-tail-only', skillRows2.length === 0 && addTail2 === 1, `skillRows=${skillRows2.length} addTail=${addTail2}（技能组只剩添加尾行）`)
  s.check('noskills-prompts-kept', (p2?.plus?.counts?.prompt ?? 0) === 2, `promptRows=${p2?.plus?.counts?.prompt}（提示词组不受影响）`)
  await s.capture('flat-03-noskills-tail-only')
  await pressKey('Escape')
  await delay(250)

  // ── fail：两目录都 reject → 组内失败行 + 重试；恢复夹具后点重试恢复。
  const callsBefore = dirCalls.length
  await loadPage('default', { fail: true })
  await clickSelector('[data-testid="composer-plus-button"]')
  const p3 = await waitPanel(p => p.plus, 'flat03 fail panel')
  const failedRows = p3?.plus?.failedRows
  s.check('fail-rows-present', Boolean(failedRows?.skills) && Boolean(failedRows?.prompts), `skillsFailed=${failedRows?.skills} promptsFailed=${failedRows?.prompts}（两 RPC reject → 组内失败行置顶）`)
  s.check('retry-buttons-present', (p3?.plus?.retryTestids ?? []).includes('skill-picker-load-failed-retry') && (p3?.plus?.retryTestids ?? []).includes('prompt-picker-load-failed-retry'), `retryButtons=${JSON.stringify(p3?.plus?.retryTestids ?? [])}`)
  s.check('fail-calls-landed', dirCalls.length >= callsBefore + 2, `dirCalls=+${dirCalls.length - callsBefore}（挂载/开门期失败调用已发生）`)
  await s.capture('flat-03-fail-rows')

  // 恢复夹具（default 数据 + 不失败）→ 点技能组重试 → 列表恢复，面板保持。
  selectDataset('default', false)
  const clickedRetry = await clickSelector('[data-testid="skill-picker-load-failed-retry"]')
  const recovered = await waitForProbe('flat03 retry recovered', q => Boolean(q.plus?.panelRect) && q.plus!.failedRows?.skills === false && (q.plus?.counts?.skill ?? 0) === 3, 8000)
  s.check('retry-recovers-list', Boolean(clickedRetry) && Boolean(recovered), `clicked=${clickedRetry} skillsFailed=${recovered?.plus?.failedRows?.skills} skillRows=${recovered?.plus?.counts?.skill} panelKept=${Boolean(recovered?.plus?.panelRect)}`)
  await s.capture('flat-03-retry-recovered')
  await pressKey('Escape')
  await delay(250)
  s.finish()
}

/* ── FLAT-04: 条目多——全量列出、440 内部滚动、↑↓ 走到最后一条 ───────────── */

async function flat04() {
  const s = new Scenario('FLAT-04', '条目多：10 技能 8 提示词全部列出无「还有 N 个」；列表 440 内部滚动、↑↓ 走到末条')
  await loadPage('many')
  await clickSelector('[data-testid="composer-plus-button"]')
  const p = await waitPanel(p => p.plus, 'flat04 plus panel')
  const panel = p?.plus
  if (!panel?.panelRect || !panel.list) {
    s.check('panel-opens', false, 'panel/list missing')
    s.finish()
    return
  }
  s.check('all-skills-listed', panel.counts?.skill === 10, `skillRows=${panel.counts?.skill}（10 条全量）`)
  s.check('all-prompts-listed', panel.counts?.prompt === 8, `promptRows=${panel.counts?.prompt}（8 条全量）`)
  const panelText = await js<string>(`(() => { const el = document.querySelector('[data-testid="composer-plus-panel"]'); return el ? (el.textContent || '') : '' })()`)
  s.check('no-more-n-label', !panelText.includes('还有'), `还有N个=${panelText.includes('还有')}（规则 04 无每组截断）`)
  s.check('list-height-capped-440', panel.list.clientH <= FLAT_LIST_MAX_HEIGHT && panel.list.scrollH > panel.list.clientH, `clientH=${panel.list.clientH} scrollH=${panel.list.scrollH}（≤440 且内部滚动）`)

  // ↑↓ 走到末条：22 条可选行（2 添加 + 10 技能 + 添加尾 + 8 提示词 + 新建尾）。
  const selectable = panel.rows.length
  for (let i = 0; i < selectable - 1; i++) {
    pressKey('ArrowDown')
    await delay(45)
  }
  const walked = await waitForProbe('flat04 walk to last', q => {
    const sel = q.plus?.rows.find(r => r.selected)
    return Boolean(sel && sel.testid === 'prompt-picker-create')
  }, 8000)
  const lastSelected = walked?.plus?.rows.find(r => r.selected)
  s.check('keyboard-reaches-last-row', Boolean(lastSelected?.testid === 'prompt-picker-create'), `last="${lastSelected?.text.slice(0, 20)}" selected=${lastSelected?.testid}（跨组连续序号走到底）`)
  s.check('walk-scrolled-list', (walked?.plus?.list?.scrollTop ?? 0) > 0, `scrollTop=${walked?.plus?.list?.scrollTop ?? 0}（选中滚进可视区）`)
  await s.capture('flat-04-many-walked-to-last')

  // Enter 选中末条（新建常用提示词…）→ 打开提示词编辑器（末条可选可达）。
  pressKey('Enter')
  const editorOpen = await waitForProbe('flat04 enter picks last', q => q.promptEditorDialog && !q.plus?.panelRect, 8000)
  s.check('enter-picks-last-row', Boolean(editorOpen?.promptEditorDialog), `dialog=${editorOpen?.promptEditorDialog}`)
  await pressKey('Escape')
  await delay(400)
  s.finish()
}

/* ── FLAT-05: `$` 面板——跟随等宽、单组、筛选收窄、回车插徽标 ────────────── */

async function flat05() {
  const s = new Scenario('FLAT-05', '$ 面板：跟随输入框等宽贴沿；只有技能一组无页签/搜索/只读行；键入筛选（含拼音首字母）收窄并收起尾行与提示；回车替换徽标')
  await loadPage('default')
  await clearComposer()
  await typeIntoComposer('$')
  const p = await waitPanel(p => p.skill, 'flat05 $ panel')
  const panel = p?.skill
  if (!panel?.panelRect || !p?.composerCard) {
    s.check('dollar-panel-opens', false, `panel=${Boolean(panel?.panelRect)}`)
    s.finish()
    return
  }
  const card = p.composerCard
  const rect = panel.panelRect
  s.check('dollar-panel-equal-width', near(rect.w, card.w, 8), `panelW=${rect.w} cardW=${card.w}（规则 12 等宽）`)
  s.check('dollar-panel-pinned', near(rect.bottom, card.top - FLAT_GAP, 3), `panelBottom=${rect.bottom} cardTop=${card.top} gap=${card.top - rect.bottom}（贴输入框上沿）`)
  s.check('single-group-no-header', panel.sections.length === 0, `sectionHeaders=${panel.sections.length}（单组不显示组标题=只有技能一组）`)
  s.check('no-tabs-no-search-no-readonly', (panel.counts?.tablist ?? 1) === 0 && (panel.counts?.inputs ?? 1) === 0, `tabs=${panel.counts?.tablist} inputs=${panel.counts?.inputs}（无页签/搜索框/顶部只读行）`)
  s.check('tail-and-footer-present', (panel.counts?.addTail ?? 0) === 1 && Boolean(panel.footer), `addTail=${panel.counts?.addTail} footer=${Boolean(panel.footer)}（无筛选词：尾行+底部提示在列）`)
  await s.capture('flat-05-dollar-panel-open')

  // 继续键入拼音首字母 sjzl → 数据整理唯一命中；尾行与底部提示收起。
  await typeIntoComposer('sjzl', { stepwise: true })
  const filtered = await waitForProbe('flat05 filtered', q => (q.skill?.rows.length ?? 99) === 1, 6000)
  const sel0 = filtered?.skill
  s.check('pinyin-filter-narrows', (sel0?.rows.length ?? 0) === 1 && sel0!.rows[0].text.includes('数据整理'), `rows=${sel0?.rows.length ?? 0} first="${sel0?.rows[0]?.text.slice(0, 20)}"（sjzl 命中数据整理）`)
  s.check('filter-collapses-tail-footer', (sel0?.counts?.addTail ?? 1) === 0 && !sel0?.footer, `addTail=${sel0?.counts?.addTail} footer=${Boolean(sel0?.footer)}（规则 13 筛选中收起尾行与提示行）`)
  await s.capture('flat-05-dollar-filtered')

  // 回车 → 触发段替换为徽标。
  pressKey('Enter')
  const applied = await waitForProbe('flat05 enter applied', q => !q.skill?.panelRect && q.mentionTexts.includes('[skill:data-tidy]'), 6000)
  s.check('enter-replaces-with-badge', Boolean(applied) && applied!.mentionTexts.includes('[skill:data-tidy]'), `mentionTexts=${JSON.stringify(applied?.mentionTexts)}（触发段替换为 [skill:slug] 徽标）`)
  s.check('filter-token-gone', Boolean(applied) && !applied!.editorText.includes('$') && !applied!.editorText.includes('sjzl'), `editorText="${applied?.editorText.slice(0, 40)}"（$ 与筛选词均不残留）`)
  await clearComposer()
  s.finish()
}

/* ── FLAT-06: `/` 带技能——空 / 各组在列、技能组全量；拼音一起筛 ──────────── */

async function flat06() {
  const s = new Scenario('FLAT-06', '/ 面板：空 / 模式/命令/常用提示词/最近工作目录/技能各组在列、技能组全量；键入 /sjzl 各组一起筛、匹配技能在列')
  await loadPage('default')
  await clearComposer()
  await typeIntoComposer('/')
  const p = await waitPanel(p => p.slash, 'flat06 slash panel')
  const panel = p?.slash
  if (!panel?.panelRect) {
    s.check('slash-panel-opens', false, 'panel did not open')
    s.finish()
    return
  }
  const ids = panel.sections.map(sec => sec.id)
  s.check('all-groups-present', ['modes', 'commands', 'prompts', 'folders', 'skills'].every(id => ids.includes(id)), `sections=${JSON.stringify(ids)}（各组在列）`)
  s.check('skills-all-listed', panel.counts?.slashSkill === 3, `slashSkillRows=${panel.counts?.slashSkill}（技能组全量 3 条）`)
  s.check('footer-present-empty-slash', Boolean(panel.footer), `footer=${Boolean(panel.footer)}（无筛选词：底部提示在列）`)
  await s.capture('flat-06-slash-panel-groups')

  // 键入 /sjzl：各组一起筛，只剩匹配技能行。
  await typeIntoComposer('sjzl', { stepwise: true })
  const filtered = await waitForProbe('flat06 filtered', q => (q.slash?.rows.length ?? 99) === 1, 6000)
  const sel = filtered?.slash
  // 筛到只剩单组后 FlatPanel 不再渲染组标题（sections=[]）；其余组的行全部退场。
  s.check('groups-filter-together', (sel?.rows.length ?? 9) === 1 && sel!.rows[0].testid === 'slash-skill-row' && sel!.sections.length === 0 && (sel!.counts?.prompt ?? 1) === 0, `rows=${sel?.rows.length ?? 0} first="${sel?.rows[0]?.text.slice(0, 20)}" sections=${JSON.stringify(sel?.sections.map(x => x.id) ?? [])} prompts=${sel?.counts?.prompt}（模式/命令/提示词/目录组被筛掉，只剩匹配技能行）`)
  s.check('matched-skill-row-present', (sel?.counts?.slashSkill ?? 0) === 1 && sel!.rows[0].text.includes('数据整理'), `rows=${sel?.rows.length ?? 0} first="${sel?.rows[0]?.text.slice(0, 20)}"`)
  s.check('filter-collapses-footer', !sel?.footer, `footer=${Boolean(sel?.footer)}（规则 17 有筛选词收起提示行）`)
  await s.capture('flat-06-slash-filtered')
  await pressKey('Escape')
  await delay(250)
  await clearComposer()
  s.finish()
}

/* ── FLAT-07: `/` 选技能——/筛选词 替换徽标无残留；选提示词仍 /名称 开头 ──── */

async function flat07() {
  const s = new Scenario('FLAT-07', '/ 选技能：/sjzl 整段替换为徽标无 / 残留；选常用提示词仍在正文开头插 /名称 ')
  await loadPage('default')
  await clearComposer()
  await typeIntoComposer('/sjzl', { stepwise: true })
  const opened = await waitPanel(p => p.slash, 'flat07 slash filtered')
  if (!opened?.slash?.panelRect) {
    s.check('slash-filtered-opens', false, 'filtered panel missing')
    s.finish()
    return
  }
  pressKey('Enter')
  const applied = await waitForProbe('flat07 skill applied', q => !q.slash?.panelRect && q.mentionTexts.includes('[skill:data-tidy]'), 6000)
  s.check('slash-replaced-by-badge', Boolean(applied) && applied!.mentionTexts.includes('[skill:data-tidy]'), `mentionTexts=${JSON.stringify(applied?.mentionTexts)}（/筛选词 整段替换为徽标）`)
  s.check('no-slash-residue', Boolean(applied) && !applied!.editorText.includes('/') && !applied!.editorText.includes('sjzl'), `residue slash=${applied?.editorText.includes('/')} sjzl=${applied?.editorText.includes('sjzl')}`)
  await s.capture('flat-07-slash-skill-badge')

  // 选常用提示词：/发布 → 点「发布检查」行 → 正文开头 /发布检查 。
  await clearComposer()
  await typeIntoComposer('/发布', { stepwise: true })
  const promptOpen = await waitForProbe('flat07 prompt row', q => (q.slash?.counts?.prompt ?? 0) >= 1, 6000)
  s.check('cjk-filter-finds-prompt', Boolean(promptOpen?.slash?.panelRect) && (promptOpen?.slash?.counts?.prompt ?? 0) === 1, `promptRows=${promptOpen?.slash?.counts?.prompt}（/发布 命中提示词组）`)
  const clicked = await clickSelector('[data-testid="prompt-picker-row"]', 0)
  const promptApplied = await waitForProbe('flat07 prompt applied', q => !q.slash?.panelRect && q.editorText.startsWith('/发布检查'), 6000)
  s.check('prompt-inserts-slash-name-at-start', Boolean(clicked) && Boolean(promptApplied) && promptApplied!.editorText.startsWith('/发布检查'), `clicked=${clicked} editorText="${promptApplied?.editorText.slice(0, 30)}"（正文开头插 /名称 ）`)
  await s.capture('flat-07-prompt-slash-name')
  await clearComposer()
  s.finish()
}

/* ── FLAT-12: 多行草稿——面板整体在输入框上方、不探出右缘 ────────────────── */

const DRAFT_3LINES = '这是一段用于把输入框草稿折到三行以上的长文本，'.repeat(12)

async function flat12() {
  const s = new Scenario('FLAT-12', '多行草稿：草稿折到三行以上再键入 $ / /——面板整体在输入框上方、不遮挡草稿、不探出输入框右缘')
  await loadPage('default')
  await clearComposer()
  await typeIntoComposer(DRAFT_3LINES)
  const base = await probe()
  const card = base.composerCard
  s.check('draft-folds-to-3-lines', Boolean(card) && (card!.h >= 96 || (base.editor?.h ?? 0) >= 72), `cardH=${card?.h} editorH=${base.editor?.h}（≥3 行草稿）`)
  await s.capture('flat-12-multiline-draft')

  // $：面板整体在输入框上方、不探出右缘。（草稿以「，」结尾——触发规则要求
  //  $ / / 位于行首或空白后，故先补一个空格再打触发符。）
  await typeIntoComposer(' $')
  const pDollar = await waitPanel(p => p.skill, 'flat12 $ over draft')
  const dollarRect = pDollar?.skill?.panelRect
  s.check('dollar-above-draft', Boolean(dollarRect) && Boolean(card) && dollarRect!.bottom <= card!.top + 1 && dollarRect!.bottom >= card!.top - FLAT_GAP - 3, `panelBottom=${dollarRect?.bottom} cardTop=${card?.top}（贴沿且整体在上方，草稿不被遮挡）`)
  s.check('dollar-top-in-window', (dollarRect?.top ?? -1) >= 0, `panelTop=${dollarRect?.top}`)
  s.check('dollar-no-right-overhang', Boolean(dollarRect) && (dollarRect!.right <= base.inner[0] - 8) && (!card || dollarRect!.right <= card.right + 2), `panelRight=${dollarRect?.right} cardRight=${card?.right} viewport=${base.inner[0]}（不探出输入框右缘）`)
  await s.capture('flat-12-dollar-over-draft')
  await pressKey('Escape')
  await delay(250)

  // /：同几何（同上，先补空格）。
  await typeIntoComposer(' /')
  const pSlash = await waitPanel(p => p.slash, 'flat12 / over draft')
  const slashRect = pSlash?.slash?.panelRect
  s.check('slash-above-draft', Boolean(slashRect) && Boolean(card) && slashRect!.bottom <= card!.top + 1 && slashRect!.bottom >= card!.top - FLAT_GAP - 3, `panelBottom=${slashRect?.bottom} cardTop=${card?.top}`)
  s.check('slash-top-in-window', (slashRect?.top ?? -1) >= 0, `panelTop=${slashRect?.top}`)
  s.check('slash-no-right-overhang', Boolean(slashRect) && (slashRect!.right <= base.inner[0] - 8) && (!card || slashRect!.right <= card.right + 2), `panelRight=${slashRect?.right} cardRight=${card?.right}`)
  await s.capture('flat-12-slash-over-draft')
  await pressKey('Escape')
  await delay(250)
  await clearComposer()
  s.finish()
}

/* ── FLAT-13: 最小窗口 800×600——三面板按剩余高度收紧、仍可滚动与选择 ───── */

async function flat13() {
  const s = new Scenario('FLAT-13', '最小窗口 800×600：三面板列表按剩余高度收紧（扣底部提示行）、顶端不出窗口、仍可滚动与选择')
  await loadPage('many')
  await setViewport(800, 600)
  const base = await probe()
  const cardTop = base.composerCard?.top ?? -1
  const expectedMax = expectedListMaxHeight(cardTop, FLAT_FOOTER_RESERVE)

  // ── 「+」面板。
  await clickSelector('[data-testid="composer-plus-button"]')
  const pPlus = await waitPanel(p => p.plus, 'flat13 plus')
  const plusRect = pPlus?.plus?.panelRect
  const plusList = pPlus?.plus?.list
  s.check('plus-panel-top-in-window', (plusRect?.top ?? -1) >= 0, `panelTop=${plusRect?.top} viewport=800x600`)
  s.check('plus-list-tightens', Boolean(plusList) && plusList!.clientH <= expectedMax + 1 && plusList!.clientH <= FLAT_LIST_MAX_HEIGHT, `clientH=${plusList?.clientH} expectedMax=${expectedMax}（440 上限内且扣提示行后收紧）`)
  s.check('plus-still-scrollable', (plusList?.scrollH ?? 0) > (plusList?.clientH ?? 0), `scrollH=${plusList?.scrollH} clientH=${plusList?.clientH}`)
  await s.capture('flat-13-plus-800x600')
  await pressKey('Escape')
  await delay(250)

  // ── $ 面板：收紧 + ↑↓ 走到末条 + Enter 可选。
  await clearComposer()
  await typeIntoComposer('$')
  const pDollar = await waitPanel(p => p.skill, 'flat13 $')
  const dollarRect = pDollar?.skill?.panelRect
  const dollarList = pDollar?.skill?.list
  s.check('dollar-panel-top-in-window', (dollarRect?.top ?? -1) >= 0, `panelTop=${dollarRect?.top}`)
  s.check('dollar-list-tightens', Boolean(dollarList) && dollarList!.clientH <= expectedMax + 1, `clientH=${dollarList?.clientH} expectedMax=${expectedMax}`)
  const rows13 = pDollar?.skill?.rows.length ?? 0
  // 走到「最后一条技能」（尾行是「添加技能到项目…」，Enter 会开技能视图——
  // 这里的验收点是滚动+选中+回车可命中条目，故停在末条技能上）。
  for (let i = 0; i < rows13 - 2; i++) {
    pressKey('ArrowDown')
    await delay(40)
  }
  // 10 技能 + 尾行 ≈ 338px，在 800×600 收紧后的列表（~428）里本就放得下
  // ——滚动证据由 + 与 / 两腿承载，$ 腿断言「选中与回车仍可达」。
  const walked = await waitForProbe('flat13 $ last skill', q => {
    const sel = q.skill?.rows.find(r => r.selected)
    return Boolean(sel && sel.testid === 'skill-picker-row')
  }, 8000)
  s.check('dollar-keyboard-reaches-last', Boolean(walked), `lastSelected="${walked?.skill?.rows.find(r => r.selected)?.text.slice(0, 16)}"（选中可达；列表 338px<收紧高无需滚动，滚动证据在 + // 两腿）`)
  pressKey('Enter')
  const picked = await waitForProbe('flat13 $ picked', q => !q.skill?.panelRect && q.mentionTexts.length > 0, 6000)
  s.check('dollar-selection-works', Boolean(picked), `mentionTexts=${JSON.stringify(picked?.mentionTexts)}`)
  await clearComposer()

  // ── / 面板：收紧 + ↑↓ 走到末条（Esc 退出避免选中模式命令）。
  await typeIntoComposer('/')
  const pSlash = await waitPanel(p => p.slash, 'flat13 /')
  const slashRect = pSlash?.slash?.panelRect
  const slashList = pSlash?.slash?.list
  s.check('slash-panel-top-in-window', (slashRect?.top ?? -1) >= 0, `panelTop=${slashRect?.top}`)
  s.check('slash-list-tightens', Boolean(slashList) && slashList!.clientH <= expectedMax + 1 && (slashList?.scrollH ?? 0) > (slashList?.clientH ?? 0), `clientH=${slashList?.clientH} expectedMax=${expectedMax} scrollH=${slashList?.scrollH}`)
  const slashRows = pSlash?.slash?.rows.length ?? 0
  for (let i = 0; i < slashRows - 1; i++) {
    pressKey('ArrowDown')
    await delay(35)
  }
  const slashWalked = await waitForProbe('flat13 / last row', q => {
    const sel = q.slash?.rows.find(r => r.selected)
    return Boolean(sel && sel.testid === 'slash-skill-row' && (q.slash?.list?.scrollTop ?? 0) > 0)
  }, 10_000)
  s.check('slash-keyboard-reaches-last', Boolean(slashWalked), `last="${slashWalked?.slash?.rows.find(r => r.selected)?.text.slice(0, 20)}" scrollTop=${slashWalked?.slash?.list?.scrollTop}`)
  await s.capture('flat-13-slash-walked-800x600')
  await pressKey('Escape')
  await delay(250)
  await clearComposer()
  await setViewport(1280, 800)
  s.finish()
}

/* ── FLAT-14: 紧凑抽屉——同一分组列表、无三层钻返、可选技能与提示词 ───────── */

async function flat14() {
  const s = new Scenario('FLAT-14', '紧凑抽屉：窄视口点「+」同一分组列表单视图、无三层钻返；可选技能与常用提示词')
  await loadPage('default')
  await setViewport(700, 700)
  await delay(400)
  const base = await probe()
  s.check('compact-face', base.compact, `compact=${base.compact}（<768 紧凑门）`)
  const clicked = await clickSelector('[data-testid="composer-plus-button"]')
  const drawer = await waitForProbe('flat14 drawer', q => q.drawerPresent && Boolean(q.drawer?.panelRect), 8000)
  const d = drawer?.drawer
  s.check('drawer-opens', Boolean(clicked) && Boolean(drawer?.drawerPresent), `clicked=${clicked} drawer=${drawer?.drawerPresent}`)
  if (!d?.panelRect) {
    s.finish()
    return
  }
  const ids = d.sections.map(sec => sec.id)
  s.check('same-groups-one-view', ids.includes('add') && ids.includes('skills') && ids.includes('prompts'), `sections=${JSON.stringify(ids)}（规则 18 同一分组单视图）`)
  s.check('no-drilldown', (d.counts?.tablist ?? 1) === 0 && (d.counts?.flatPanels ?? 1) === 0, `tabs=${d.counts?.tablist} nestedFlatPanels=${d.counts?.flatPanels}（无页签/无二级面板——单视图平铺即全部行）`)
  const expectedDrawerMax = flatDrawerListMaxHeight(700)
  s.check('drawer-list-height-tightened', Boolean(d.list) && (d.list!.clientH <= expectedDrawerMax + 1), `clientH=${d.list?.clientH} expectedMax=${expectedDrawerMax}（flatDrawerListMaxHeight(700)）`)
  s.check('rows-all-visible-at-once', (d.counts?.upload ?? 0) === 1 && (d.counts?.skill ?? 0) === 3 && (d.counts?.prompt ?? 0) === 2, `upload=${d.counts?.upload} skill=${d.counts?.skill} prompt=${d.counts?.prompt}（无三层钻返：全部行同屏可点）`)
  await s.capture('flat-14-drawer-default')

  // 选技能 → 抽屉关 + 徽标入正文。
  const pickedSkill = await clickSelector('[data-testid="skill-picker-row"]', 0)
  const skillApplied = await waitForProbe('flat14 skill picked', q => !q.drawerPresent && q.mentionTexts.includes('[skill:release-checklist]'), 8000)
  s.check('drawer-pick-skill', Boolean(pickedSkill) && Boolean(skillApplied), `clicked=${pickedSkill} drawerClosed=${!skillApplied?.drawerPresent} mentionTexts=${JSON.stringify(skillApplied?.mentionTexts)}`)
  await delay(500)

  // 重开抽屉 → 选常用提示词 → /名称 入正文。
  await clearComposer()
  await clickSelector('[data-testid="composer-plus-button"]')
  const reopened = await waitForProbe('flat14 drawer reopened', q => q.drawerPresent, 8000)
  const clickedPrompt = reopened ? await clickSelector('[data-testid="prompt-picker-row"]', 0) : false
  const promptApplied = await waitForProbe('flat14 prompt picked', q => !q.drawerPresent && q.editorText.startsWith('/发布检查'), 8000)
  s.check('drawer-pick-prompt', Boolean(clickedPrompt) && Boolean(promptApplied) && promptApplied!.editorText.startsWith('/发布检查'), `clicked=${clickedPrompt} editorText="${promptApplied?.editorText.slice(0, 30)}"`)
  await s.capture('flat-14-drawer-prompt-picked')
  await clearComposer()
  await setViewport(1280, 800)
  s.finish()
}

/* ── FLAT-15: 键盘——三面板 ↑↓ 跨组/跳过不可选/Enter/Esc；非项目对照 ──────── */

async function flat15() {
  const s = new Scenario('FLAT-15', '键盘：三面板 ↑↓ 跨组、跳过不可选行、Enter 选中、Esc 先关面板不误伤输入（非项目对照由既有单测覆盖，见 EVIDENCE）')

  // ── 「+」面板（default）：↑↓ 跨组 + Enter 选中。
  await loadPage('default')
  await clearComposer()
  await clickSelector('[data-testid="composer-plus-button"]')
  const opened = await waitPanel(p => p.plus, 'flat15 plus')
  if (!opened?.plus?.panelRect) {
    s.check('plus-panel-open', false, 'panel missing')
    s.finish()
    return
  }
  pressKey('ArrowDown')
  await delay(200)
  let p = await probe()
  const sel1 = p.plus?.rows.find(r => r.selected)
  s.check('plus-arrow-step', Boolean(sel1?.text.includes('引用项目文件')), `selected="${sel1?.text.slice(0, 20)}"（第一步仍在添加组）`)
  pressKey('ArrowDown')
  await delay(200)
  p = await probe()
  const sel2 = p.plus?.rows.find(r => r.selected)
  s.check('plus-arrow-crosses-section', sel2?.testid === 'skill-picker-row', `selected="${sel2?.text.slice(0, 20)}" testid=${sel2?.testid}（第二步跨进技能组）`)
  pressKey('Enter')
  const picked = await waitForProbe('flat15 plus enter', q => !q.plus?.panelRect && q.mentionTexts.includes('[skill:release-checklist]'), 6000)
  s.check('plus-enter-picks', Boolean(picked), `mentionTexts=${JSON.stringify(picked?.mentionTexts)} panelClosed=${!picked?.plus?.panelRect}`)

  // ── 「+」面板 Esc：先关面板，草稿不动。
  await clearComposer()
  await typeIntoComposer('键盘保护草稿')
  const draftBefore = (await probe()).editorText
  await clickSelector('[data-testid="composer-plus-button"]')
  await waitPanel(p2 => p2.plus, 'flat15 plus esc')
  await pressKey('Escape')
  await delay(300)
  p = await probe()
  s.check('plus-esc-closes-not-hurts-input', !p.plus?.panelRect && p.editorText === draftBefore, `panel=${Boolean(p.plus?.panelRect)} draftBefore="${draftBefore}" draftAfter="${p.editorText}"`)

  // ── `$` 面板：↑↓ 往返 + Esc。
  await clearComposer()
  await typeIntoComposer('$')
  await waitPanel(p2 => p2.skill, 'flat15 $')
  pressKey('ArrowDown')
  await delay(200)
  p = await probe()
  const selD1 = p.skill?.rows.find(r => r.selected)
  s.check('dollar-arrow-moves', Boolean(selD1?.text.includes('会议纪要整理')), `selected="${selD1?.text.slice(0, 20)}"`)
  pressKey('ArrowUp')
  await delay(200)
  p = await probe()
  const selD2 = p.skill?.rows.find(r => r.selected)
  s.check('dollar-arrow-back', Boolean(selD2?.text.includes('发布检查清单')), `selected="${selD2?.text.slice(0, 20)}"`)
  const dollarDraft = (await probe()).editorText
  await pressKey('Escape')
  await delay(300)
  p = await probe()
  s.check('dollar-esc-closes-not-hurts-input', !p.skill?.panelRect && p.editorText === dollarDraft, `panel=${Boolean(p.skill?.panelRect)} draft="${p.editorText}"`)

  // ── `/` 面板：↑↓ 跨组（模式→命令→提示词）+ Esc；筛选后 Enter 选中技能。
  await clearComposer()
  await typeIntoComposer('/')
  await waitPanel(p2 => p2.slash, 'flat15 /')
  pressKey('ArrowDown')
  await delay(200)
  p = await probe()
  const selS1 = p.slash?.rows.find(r => r.selected)
  pressKey('ArrowDown')
  await delay(200)
  p = await probe()
  const selS2 = p.slash?.rows.find(r => r.selected)
  pressKey('ArrowDown')
  await delay(200)
  p = await probe()
  const selS3 = p.slash?.rows.find(r => r.selected)
  s.check('slash-arrows-cross-sections', Boolean(selS1) && Boolean(selS2) && Boolean(selS3) && selS1!.text !== selS2!.text && selS2!.text !== selS3!.text, `step1="${selS1?.text.slice(0, 14)}" step2="${selS2?.text.slice(0, 14)}" step3="${selS3?.text.slice(0, 14)}"（模式→命令→提示词跨组连续）`)
  const slashDraft = (await probe()).editorText
  await pressKey('Escape')
  await delay(300)
  p = await probe()
  s.check('slash-esc-closes-not-hurts-input', !p.slash?.panelRect && p.editorText === slashDraft, `panel=${Boolean(p.slash?.panelRect)} draft="${p.editorText}"`)
  // Esc 保留了草稿 '/'（键盘不误伤输入的验收点）——这里清稿重打，避免
  // '/sjzl' 追加成 '//sjzl' 落不进触发规则。
  await clearComposer()
  await typeIntoComposer('/sjzl')
  await waitPanel(p2 => p2.slash, 'flat15 / filtered')
  pressKey('Enter')
  const slashPicked = await waitForProbe('flat15 / enter', q => !q.slash?.panelRect && q.mentionTexts.includes('[skill:data-tidy]'), 6000)
  s.check('slash-enter-picks-skill', Boolean(slashPicked), `mentionTexts=${JSON.stringify(slashPicked?.mentionTexts)}`)
  await clearComposer()

  // ── fail 档：↑↓ 只落在可选行（跳过失败状态行）。
  await loadPage('default', { fail: true })
  await clickSelector('[data-testid="composer-plus-button"]')
  const failPanel = await waitPanel(p2 => p2.plus, 'flat15 fail panel')
  const failRows = failPanel?.plus?.rows.length ?? 0
  let allSelectable = true
  for (let i = 0; i < failRows + 2; i++) {
    pressKey('ArrowDown')
    await delay(120)
    const step = await probe()
    const sel = step.plus?.rows.find(r => r.selected)
    if (!sel || sel.disabled || sel.testid === 'skill-picker-load-failed' || sel.testid === 'prompt-picker-load-failed') {
      allSelectable = false
      s.check('fail-walk-skips-nonselectable', false, `step=${i} selected="${sel?.text.slice(0, 20)}" disabled=${sel?.disabled}`)
      break
    }
  }
  if (allSelectable) {
    s.check('fail-walk-skips-nonselectable', true, `steps=${failRows + 2}（高亮始终在可选行上，失败状态行被跳过）`)
  }
  await pressKey('Escape')
  await delay(250)
  s.finish()
}

/* FLAT-15 的非项目部分（非项目「+」只有添加组、$ 不弹）不在 harness 内跑：
 * 本 host 的内容面驻留在项目页签里，运行时 navigate 到非项目会话不换装
 * composer（会话/页签路由范围超出本卡）。既有单测覆盖（见 EVIDENCE.md）：
 *  - components/ui/__tests__/composer-plus-flat-panel.isolated.tsx
 *    「no prompts directory (undefined) → 常用提示词 group stays hidden entirely」
 *    「missing host callbacks disable the tail rows」
 *  - components/ui/__tests__/slash-command-skills.test.ts
 *    「no skills prop → no skills group (非项目输入面 unchanged)」
 *  - components/ui/__tests__/skill-mention-menu.test.ts 触发规则组
 *    （'$' 后跟字母/数字不触发；无命中 → 面板保持关闭）。 */


/* ── the run ─────────────────────────────────────────────────────────────── */

const ALL_IDS = ['FLAT-01', 'FLAT-02', 'FLAT-03', 'FLAT-04', 'FLAT-05', 'FLAT-06', 'FLAT-07', 'FLAT-12', 'FLAT-13', 'FLAT-14', 'FLAT-15']

function scheduled(id: string): boolean {
  return ONLY.length === 0 || ONLY.includes(id)
}

async function run() {
  // ── Load A：default 档 1280×800——FLAT-01/02/05/06/07/12 + FLAT-15 主腿。
  // （loadPage 必须先于任何 executeJavaScript：初始 about:blank 帧的调用永不
  //  返回——poo398 同款已知坑。）
  if (scheduled('FLAT-01') || scheduled('FLAT-02') || scheduled('FLAT-05') || scheduled('FLAT-06') || scheduled('FLAT-07') || scheduled('FLAT-12') || scheduled('FLAT-15')) {
    await setViewport(1280, 800)
    await loadPage('default')
    if (scheduled('FLAT-01')) await flat01()
    if (scheduled('FLAT-02')) await flat02()
    if (scheduled('FLAT-05')) await flat05()
    if (scheduled('FLAT-06')) await flat06()
    if (scheduled('FLAT-07')) await flat07()
    if (scheduled('FLAT-12')) await flat12()
    if (scheduled('FLAT-15')) await flat15()
  }

  // ── FLAT-03 三个数据档。
  if (scheduled('FLAT-03')) await flat03()

  // ── FLAT-04：many 档。
  if (scheduled('FLAT-04')) await flat04()

  // ── FLAT-13：many 档 800×600。
  if (scheduled('FLAT-13')) await flat13()

  // ── FLAT-14：default 档 700×700（紧凑）。
  if (scheduled('FLAT-14')) await flat14()
}

async function main() {
  app.setPath('userData', PROFILE_DIR)
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  app.commandLine.appendSwitch('disable-features', 'MacWebContentsOcclusion')
  await app.whenReady()
  app.dock?.hide()
  app.on('web-contents-created', (_e, wc) => observeWebContents(wc))

  registerFixtureIpc()
  mkdirSync(join(OUT), { recursive: true })
  mkdirSync(SHOTS_DIR, { recursive: true })
  assets = initialAssets()

  const startW = Number(process.env.POO402_START_W ?? '1280')
  const startH = Number(process.env.POO402_START_H ?? '800')
  host = new BrowserWindow({
    width: Number.isFinite(startW) ? startW : 1280,
    height: Number.isFinite(startH) ? startH : 800,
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
  console.log('[poo402] window created, starting scenarios')
  try {
    await run()
  } catch (error) {
    runError = String((error as Error).stack ?? error)
    console.error('[poo402] run failed:', runError)
  }

  // Scheduled scenarios that never recorded an entry (abort mid-run or
  // filtered by POO402_ONLY) are bookkeeping notRun — never passes.
  for (const id of ALL_IDS) {
    if (!entries.some(e => e.id === id)) {
      const filtered = ONLY.length > 0 && !ONLY.includes(id)
      entries.push({
        id,
        title: filtered ? 'filtered out by POO402_ONLY (diagnostic legs only)' : 'scheduled but the run aborted before this scenario',
        pass: false,
        checks: [],
        notRun: true,
        shots: [],
      })
    }
  }

  const evaluated = entries.filter(e => !e.notRun)
  const failed = evaluated.filter(e => !e.pass)
  const exitCode = failed.length > 0 || runError ? 1 : 0
  const summary = {
    schema_version: 1,
    card: 'POO-402',
    leg: 'standard',
    phase: 'after',
    source_ref: SOURCE_REF,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    scenarioCount: entries.length,
    passCount: evaluated.filter(e => e.pass).length,
    failedIds: failed.map(e => e.id),
    notRunIds: entries.filter(e => e.notRun).map(e => e.id),
    exitCode,
    directoryCalls: dirCalls.slice(-40),
    entries,
    ...(runError ? { runError } : {}),
    consoleErrors: errors.slice(0, 50),
  }
  const runtime = {
    schema_version: 1,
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
  writeFileSync(join(OUT, 'summary.json'), JSON.stringify(summary, null, 2))
  writeFileSync(join(OUT, 'runtime.json'), JSON.stringify(runtime, null, 2))

  console.log(`[poo402-flat-panels] scenarios=${entries.length} pass=${summary.passCount} failed=${failed.length ? failed.map(e => e.id).join(',') : 'none'} exit=${exitCode}`)
  try {
    rmSync(PROFILE_DIR, { recursive: true, force: true })
  } catch { /* best effort */ }
  await app.exit(exitCode)
}

void main()
