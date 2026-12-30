/**
 * POO-585 universal-editor scenario helpers. The poo368 DOM-probe style plus
 * the poo449 REAL keyboard/mouse injection discipline (everything a user does
 * goes through ctx.host.webContents.sendInputEvent — synthetic DOM events
 * cannot enter Chromium's input pipeline and cannot prove layering).
 *
 * U14 additions over poo449's helpers:
 * - typeRealText / typeIntoSelector: real `char` input events (the editing
 *   faces are driven the way a user types);
 * - selectWordsReal / dragSelectReal: double-click and drag selection;
 * - carrier twins (carrierJs / carrierClickSelectorReal / carrierPressChord):
 *   SBH-HOLD-35 drives the popout carrier page DIRECTLY (the carrier has no
 *   __harness bridge — DOM probes go through executeJavaScript);
 * - editorSnapshot / fileEditorNodes / fileEditorTestIds: the production
 *   registry + idle-DOM probes (window.__harness);
 * - injectFileEditResult / applyAndInject wrappers over the synthetic
 *   session-event channel;
 * - clickMenuItemByLabel: real click on a visible menu item by its localized
 *   text (production copy is the assertion target, never a hardcoded string).
 */
import { PRODUCT_SPACE_ID, PROJECT_ID } from '../fixture-data'
import type { ScenarioContext, InjectInput } from './types'

export type { InjectInput }

/** The fixture session ids the host page seeds (fixture-data.ts). */
export const SESSION_PROJECT = 'sess-apollo-main'
export const SESSION_PLAIN = 'sess-apollo-plain'
export const SESSION_PLAN_MODE = 'sess-apollo-plan'

/** The workspace fixture paths main.ts lays the committed fixtures at. */
export const FIXTURE_PDF_TOC = '产品指南-带目录.pdf'
export const FIXTURE_PDF_60P = '产品指南-60页.pdf'
export const FIXTURE_PPTX = '季度汇报-12页.pptx'
export const FIXTURE_DOCX = '规格说明.docx'
export const FIXTURE_PNG = 'sample-photo.png'
export const FIXTURE_MD_HTML = '发布笔记.md'
export const FIXTURE_MD = '大纲笔记.md'
export const FIXTURE_CODE = '示例代码.ts'
export const FIXTURE_JSON = '配置样例.json'
export const FIXTURE_WEB = 'local-html/index.html'
/** SBH-07 页签铺满/均分用长文件名副本（same bytes, truncating tab mode）。 */
export const FIXTURE_PDF_TOC_LONG = '产品指南-二〇二六年十二月版-带书签目录.pdf'
export const FIXTURE_PDF_60P_LONG = '产品使用手册-完整版-六〇页合订本.pdf'
export const FIXTURE_PPTX_LONG = '季度经营汇报-第十二周-预算与营收分析演示.pptx'
export const FIXTURE_MD_HTML_COPY = '发布笔记-往返副本.md'
export const FIXTURE_HTML = '内嵌页面.html'

export interface Rect {
  x: number; y: number; width: number; height: number
  visibility: string; display: string; opacity: string
  transitionProperty: string; transitionDuration: string
  overflowY?: string
  scrollHeight?: number | null
  clientHeight?: number | null
}

/** Wait until the selector exists in the host page. */
export async function waitFor(ctx: ScenarioContext, selector: string, ms = 15000): Promise<void> {
  await ctx.until(async () => ctx.js<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), ms)
}

/** Wait until the selector disappears. */
export async function waitForGone(ctx: ScenarioContext, selector: string, ms = 15000): Promise<void> {
  await ctx.until(async () => !ctx.js<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), ms)
}

export const domText = (ctx: ScenarioContext, selector: string) =>
  ctx.js<string | null>(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`)

export const domExists = (ctx: ScenarioContext, selector: string) =>
  ctx.js<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)

export const domCount = (ctx: ScenarioContext, selector: string) =>
  ctx.js<number>(`document.querySelectorAll(${JSON.stringify(selector)}).length`)

export const domRect = (ctx: ScenarioContext, selector: string): Promise<Rect | null> =>
  ctx.js<Rect | null>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return null
    const r = el.getBoundingClientRect()
    const cs = window.getComputedStyle(el)
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height), visibility: cs.visibility, display: cs.display, opacity: cs.opacity, transitionProperty: cs.transitionProperty, transitionDuration: cs.transitionDuration, overflowY: cs.overflowY, scrollHeight: el instanceof HTMLElement ? el.scrollHeight : null, clientHeight: el instanceof HTMLElement ? el.clientHeight : null }
  })()`)

export const domClick = (ctx: ScenarioContext, selector: string) =>
  ctx.js<boolean>(`window.__harness.click(${JSON.stringify(selector)})`)

export const toastText = (ctx: ScenarioContext) =>
  ctx.js<string>(`window.__harness.toastText()`)

export const toasts = (ctx: ScenarioContext) =>
  ctx.js<Array<{ text: string }>>(`window.__harness.toasts()`)

// ── REAL input injection (sendInputEvent — poo402/poo449 paradigm) ─────────

/** Electron sendInputEvent 的 keyCode 走 accelerator 词表：方向键是 Down/Up
 * （'ArrowDown' 会被拒绝并告警 Invalid accelerator token）。 */
const acceleratorToken = (rawKey: string) =>
  rawKey === 'ArrowDown' ? 'Down' : rawKey === 'ArrowUp' ? 'Up' : rawKey === 'ArrowLeft' ? 'Left' : rawKey === 'ArrowRight' ? 'Right' : rawKey

/** One real key press (keyDown + keyUp) with optional modifiers, injected
 * through the host window's REAL input pipeline. */
export async function pressChord(
  ctx: ScenarioContext,
  chord: { key: string; meta?: boolean; shift?: boolean; ctrl?: boolean; alt?: boolean },
): Promise<void> {
  await pressChordOn(ctx.host.webContents, chord)
}

/** The carrier-webContents twin of pressChord (SBH-HOLD-35). */
export async function carrierPressChord(
  ctx: ScenarioContext,
  chord: { key: string; meta?: boolean; shift?: boolean; ctrl?: boolean; alt?: boolean },
): Promise<void> {
  const carrier = ctx.carriers()[0]
  if (!carrier) throw new Error('carrierPressChord: no popout carrier window')
  await pressChordOn(carrier.webContents, chord)
}

async function pressChordOn(
  wc: Electron.WebContents,
  chord: { key: string; meta?: boolean; shift?: boolean; ctrl?: boolean; alt?: boolean },
): Promise<void> {
  const modifiers: string[] = []
  if (chord.meta) modifiers.push('meta')
  if (chord.ctrl) modifiers.push('control')
  if (chord.shift) modifiers.push('shift')
  if (chord.alt) modifiers.push('alt')
  const key = acceleratorToken(chord.key)
  wc.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers } as unknown as Electron.KeyboardInputEvent)
  wc.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers } as unknown as Electron.KeyboardInputEvent)
  await new Promise(r => setTimeout(r, 30))
}

/** 首跑修正 (SBH-HOLD-04/21): the mini-input card's textarea does NOT autofocus in
 * this environment (activeElement stays BODY) — and a char event fired while
 * the DOCUMENT selection is live lands IN the contenteditable, replaces the
 * selection (the card's anchor) and closes the card before a line lands.
 * Do what a user does: a real click into the textarea, then verify focus. */
export async function focusMiniInputTextarea(ctx: ScenarioContext): Promise<void> {
  await clickVisibleSelectorReal(ctx, '[data-file-editor-mini-input] textarea')
  await ctx.until(async () => ctx.js<boolean>(`document.activeElement === document.querySelector('[data-file-editor-mini-input] textarea')`), 5000)
}

/** 首跑修正 (SBH-HOLD-04/21): a synthetic keyDown Enter carries no Chromium default
 * text-insertion into a textarea (实测 value 不变；char '\n' 也不插)， so the
 * Shift+Enter newline rides webContents.insertText — while the REAL shifted
 * Enter keyDown keeps the React handler from sending (sendsOnEnter =
 * !shiftKey). */
export async function typeShiftEnter(ctx: ScenarioContext): Promise<void> {
  const wc = ctx.host.webContents
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter', modifiers: ['shift'] } as unknown as Electron.KeyboardInputEvent)
  wc.insertText('\n')
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter', modifiers: ['shift'] } as unknown as Electron.KeyboardInputEvent)
  await new Promise(r => setTimeout(r, 12))
}

/** Real mouse move to viewport coordinates (mouseEnter + mouseMove). */
export async function mouseMoveTo(ctx: ScenarioContext, x: number, y: number): Promise<void> {
  await mouseMoveToOn(ctx.host.webContents, x, y)
}

async function mouseMoveToOn(wc: Electron.WebContents, x: number, y: number): Promise<void> {
  wc.sendInputEvent({ type: 'mouseEnter', x, y } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseMove', x, y } as unknown as Electron.MouseInputEvent)
  await new Promise(r => setTimeout(r, 20))
}

/** A real click (move → mouseDown → mouseUp) at viewport coordinates.
 * `clickCount` > 1 produces the native double/triple click (word/line select). */
export async function clickAt(ctx: ScenarioContext, x: number, y: number, clickCount = 1): Promise<void> {
  await clickAtOn(ctx.host.webContents, x, y, clickCount)
}

async function clickAtOn(wc: Electron.WebContents, x: number, y: number, clickCount = 1): Promise<void> {
  await mouseMoveToOn(wc, x, y)
  wc.sendInputEvent({ type: 'mouseDown', x, y, button: 0, clickCount } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseUp', x, y, button: 0, clickCount } as unknown as Electron.MouseInputEvent)
  await new Promise(r => setTimeout(r, 40))
}

/** Real click on the nth match of `selector`: reads the element's REAL rect
 * in-page, then clicks its center through the input pipeline. Returns false
 * when the element does not exist (the caller decides whether that is a
 * failure). */
export async function clickSelectorReal(ctx: ScenarioContext, selector: string, nth = 0): Promise<boolean> {
  return clickSelectorRealOn(ctx, ctx.host.webContents, selector, nth)
}

/** The carrier twin of clickSelectorReal (SBH-HOLD-35). */
export async function carrierClickSelectorReal(ctx: ScenarioContext, selector: string, nth = 0): Promise<boolean> {
  const carrier = ctx.carriers()[0]
  if (!carrier) return false
  return clickSelectorRealOn(ctx, carrier.webContents, selector, nth)
}

async function clickSelectorRealOn(
  ctx: ScenarioContext,
  wc: Electron.WebContents,
  selector: string,
  nth = 0,
): Promise<boolean> {
  const evalIn = wc === ctx.host.webContents
    ? (expr: string) => ctx.js<{ x: number; y: number } | null>(expr)
    : (expr: string) => wc.executeJavaScript(expr) as Promise<{ x: number; y: number } | null>
  const point = await evalIn(`(() => {
    const list = document.querySelectorAll(${JSON.stringify(selector)})
    const el = list[${nth}]
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  })()`)
  if (!point) return false
  await clickAtOn(wc, point.x, point.y)
  return true
}

/** 首跑修正: real click on the center of the first VISIBLE match of
 * `selector` (the poo449 visibleRect discipline — multiple editor faces can
 * stay mounted across tab switches; a hidden twin must not eat the click). */
export async function clickVisibleSelectorReal(ctx: ScenarioContext, selector: string, nth = 0): Promise<boolean> {
  const point = await ctx.js<{ x: number; y: number } | null>(`(() => {
    const nodes = Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
    let seen = -1
    for (const el of nodes) {
      const r = el.getBoundingClientRect()
      const cs = window.getComputedStyle(el)
      if (!(r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden')) continue
      seen += 1
      if (seen < ${nth}) continue
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
    }
    return null
  })()`)
  if (!point) return false
  await clickAt(ctx, point.x, point.y)
  return true
}

/** Real double click (word selection) on the nth match of `selector`. */
export async function doubleClickSelectorReal(ctx: ScenarioContext, selector: string, nth = 0): Promise<boolean> {
  const point = await ctx.js<{ x: number; y: number } | null>(`(() => {
    const list = document.querySelectorAll(${JSON.stringify(selector)})
    const el = list[${nth}]
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  })()`)
  if (!point) return false
  await clickAt(ctx, point.x, point.y, 2)
  return true
}

/** A REAL drag (mouseDown → moves → mouseUp) between two points — the text
 * selection gesture (dragSelect). */
export async function dragSelectReal(
  ctx: ScenarioContext,
  from: { x: number; y: number },
  to: { x: number; y: number },
): Promise<void> {
  const wc = ctx.host.webContents
  await mouseMoveToOn(wc, from.x, from.y)
  wc.sendInputEvent({ type: 'mouseDown', x: from.x, y: from.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  const steps = 6
  for (let i = 1; i <= steps; i++) {
    const x = Math.round(from.x + ((to.x - from.x) * i) / steps)
    const y = Math.round(from.y + ((to.y - from.y) * i) / steps)
    wc.sendInputEvent({ type: 'mouseMove', x, y } as unknown as Electron.MouseInputEvent)
    await new Promise(r => setTimeout(r, 20))
  }
  wc.sendInputEvent({ type: 'mouseUp', x: to.x, y: to.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  await new Promise(r => setTimeout(r, 40))
}

/** Real typing: one `char` input event per character through the REAL input
 * pipeline (the focused element receives them — textarea/contentEditable). */
export async function typeRealText(ctx: ScenarioContext, text: string): Promise<void> {
  await typeRealTextOn(ctx.host.webContents, text)
}

/** 首跑修正 (SBH-HOLD-35): the carrier twin of focusMiniInputTextarea — same
 * dead-autofocus problem inside the standalone carrier window. */
export async function carrierFocusMiniInputTextarea(ctx: ScenarioContext): Promise<void> {
  await carrierClickSelectorReal(ctx, '[data-file-editor-mini-input] textarea')
  await ctx.until(async () => (await carrierJs<boolean>(ctx, `document.activeElement === document.querySelector('[data-file-editor-mini-input] textarea')`)), 5000)
}

/** The carrier twin of typeRealText (SBH-HOLD-35). */
export async function carrierTypeRealText(ctx: ScenarioContext, text: string): Promise<void> {
  const carrier = ctx.carriers()[0]
  if (!carrier) throw new Error('carrierTypeRealText: no popout carrier window')
  await typeRealTextOn(carrier.webContents, text)
}

async function typeRealTextOn(wc: Electron.WebContents, text: string): Promise<void> {
  for (const ch of text) {
    if (ch === '\n') {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter', modifiers: [] } as unknown as Electron.KeyboardInputEvent)
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter', modifiers: [] } as unknown as Electron.KeyboardInputEvent)
    } else {
      wc.sendInputEvent({ type: 'char', keyCode: ch } as unknown as Electron.KeyboardInputEvent)
    }
    await new Promise(r => setTimeout(r, 12))
  }
}

/** Real keyboard selection from the focused caret: Shift+Arrow presses
 * (down × lines, right × cols). */
export async function selectViaKeyboard(
  ctx: ScenarioContext,
  selection: { down?: number; up?: number; right?: number },
): Promise<void> {
  const wc = ctx.host.webContents
  const send = (key: string) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode: acceleratorToken(key), modifiers: ['shift'] } as unknown as Electron.KeyboardInputEvent)
    wc.sendInputEvent({ type: 'keyUp', keyCode: acceleratorToken(key), modifiers: ['shift'] } as unknown as Electron.KeyboardInputEvent)
  }
  for (let i = 0; i < (selection.down ?? 0); i++) { send('ArrowDown'); await new Promise(r => setTimeout(r, 25)) }
  for (let i = 0; i < (selection.up ?? 0); i++) { send('ArrowUp'); await new Promise(r => setTimeout(r, 25)) }
  for (let i = 0; i < (selection.right ?? 0); i++) { send('ArrowRight'); await new Promise(r => setTimeout(r, 25)) }
  await new Promise(r => setTimeout(r, 60))
}

// ── U14 probes (page-evaluated through __harness) ──────────────────────────

export interface BodyLayerRecord {
  tag: string
  id: string | null
  className: string
  testid: string | null
  role: string | null
  ariaLabel: string | null
  dataState: string | null
  zIndex: string
  position: string
  pointerEvents: string
  rect: { x: number; y: number; width: number; height: number }
  text: string
  visible: boolean
  state?: string
}

/** The Plan §9 assertion probe: body-level layers outside the allowlist. */
export const bodyLayers = (ctx: ScenarioContext): Promise<BodyLayerRecord[]> =>
  ctx.js<BodyLayerRecord[]>('window.__harness.bodyLayers()')

export interface EditorSnapshotProbe {
  realPath: string
  hosted: boolean
  loaded: boolean
  loadError: string | null
  savePhase: string
  failure: Record<string, unknown> | null
  savedFlashVisible: boolean
  hasUnwrittenChanges: boolean
  retryAttempt: number
  changeSets: Array<{ id: string; toolUseId: string; records: Array<{ id: string; before: string; after: string }>; undoneIds: string[] }>
  quietBadgeCount: number
  queuedEvents: Array<{ type: string; status: string | null; path: string | null }>
  pendingInstruction: { point: string } | null
  conflict: Record<string, unknown> | null
}

/** The PRODUCTION registry snapshot, read through the same module instance
 * the file tab surface uses (window.__harness.editorSnapshot). */
export const editorSnapshot = (ctx: ScenarioContext, path: string): Promise<EditorSnapshotProbe | null> =>
  ctx.js<EditorSnapshotProbe | null>(`window.__harness.editorSnapshot(${JSON.stringify(path)})`)

/** Every element carrying a `data-file-editor-*` attribute (SBH-HOLD-33). */
export const fileEditorNodes = (ctx: ScenarioContext): Promise<Array<Record<string, unknown>>> =>
  ctx.js<Array<Record<string, unknown>>>('window.__harness.fileEditorNodes()')

/** Every `[data-testid^="file-editor"]` value currently rendered. */
export const fileEditorTestIds = (ctx: ScenarioContext): Promise<string[]> =>
  ctx.js<string[]>('window.__harness.fileEditorTestIds()')

/** The save chip's data-save-state (null = no chip rendered = clean). */
export const saveState = (ctx: ScenarioContext): Promise<string | null> =>
  ctx.js<string | null>(`document.querySelector('[data-testid="file-editor-save-status"]')?.getAttribute('data-save-state') ?? null`)

/** Settle for a UI state to stabilize (Radix exit animations, autosave). */
export const settle = async (ctx: ScenarioContext, ms = 600): Promise<void> => {
  await new Promise(r => setTimeout(r, ms))
}

// ── shell navigation (through the production context/lib functions) ───────

export const gotoSession = (ctx: ScenarioContext, sessionId: string) =>
  ctx.js<boolean>(`window.__harness.gotoSession(${JSON.stringify(sessionId)})`)

export const activateHome = (ctx: ScenarioContext) =>
  ctx.js<boolean>(`window.__harness.activateHome()`)

export const activateTab = (ctx: ScenarioContext, tabId: string) =>
  ctx.js<boolean>(`window.__harness.activateTab(${JSON.stringify(tabId)})`)

export const openTabs = (ctx: ScenarioContext) =>
  ctx.js<Array<{ id: string; type: string; title: string; project: { projectId: string; name: string } | null }>>(`window.__harness.openTabs()`)

export const activeTabType = (ctx: ScenarioContext) =>
  ctx.js<string>(`window.__harness.activeTabType()`)

export const activeTabId = (ctx: ScenarioContext) =>
  ctx.js<string | null>(`window.__harness.activeTabId()`)

/** lang probes (poo368/poo449 capability). */
export const setLang = (ctx: ScenarioContext, lang: string) =>
  ctx.js<boolean>(`window.__harness.setLang(${JSON.stringify(lang)})`)

export const currentLang = (ctx: ScenarioContext) =>
  ctx.js<string>(`window.__harness.lang()`)

export const translate = (ctx: ScenarioContext, key: string, opts?: Record<string, unknown>) =>
  ctx.js<string>(`window.__harness.t(${JSON.stringify(key)}, ${JSON.stringify(opts ?? {})})`)

// ── browser-area drives (the REAL area manager, Main side) ────────────────

export const areaList = (ctx: ScenarioContext) =>
  ctx.browserArea.list()

/** Open a LOCAL file tab (path resolves through the preview scope). */
export const openFileTab = async (ctx: ScenarioContext, path: string, sessionId = SESSION_PROJECT) => {
  await ctx.browserArea.openFile({ workspaceId: ctx.workspaceId, sessionId, path, activation: 'active' })
}

/** Open a PROJECT reference tab (the pc fixture world — SBH-HOLD-28). */
export const openProjectFileTab = async (
  ctx: ScenarioContext,
  ref: { type: 'project-file'; id: string; productSpaceId?: string; projectId?: string },
  sessionId: string,
  title?: string,
) => {
  await ctx.browserArea.openFile({
    workspaceId: ctx.workspaceId,
    sessionId,
    ref,
    ...(title ? { title } : {}),
    activation: 'active',
  })
}

export const popOut = (ctx: ScenarioContext, sessionId = SESSION_PROJECT) =>
  ctx.browserArea.popOut({ workspaceId: ctx.workspaceId, sessionId, manual: true })

/** The live popout carrier windows (poo450 ctx surface). */
export const popoutWindows = (ctx: ScenarioContext): Electron.BrowserWindow[] =>
  ctx.carriers()

export const returnToSidebar = (ctx: ScenarioContext, sessionId = SESSION_PROJECT) =>
  ctx.browserArea.returnToSidebar({ workspaceId: ctx.workspaceId, sessionId })

/** The carrier page DOM probe (no __harness bridge there — executeJavaScript). */
export async function carrierJs<T = unknown>(ctx: ScenarioContext, expr: string): Promise<T> {
  const carrier = ctx.carriers()[0]
  if (!carrier) throw new Error('carrierJs: no popout carrier window')
  return carrier.webContents.executeJavaScript(expr) as Promise<T>
}

export const carrierCount = (ctx: ScenarioContext, selector: string) =>
  carrierJs<number>(ctx, `document.querySelectorAll(${JSON.stringify(selector)}).length`)

export const carrierText = (ctx: ScenarioContext, selector: string) =>
  carrierJs<string | null>(ctx, `document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`)

export const carrierRect = (ctx: ScenarioContext, selector: string): Promise<Rect | null> =>
  carrierJs<Rect | null>(ctx, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return null
    const r = el.getBoundingClientRect()
    const cs = window.getComputedStyle(el)
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height), visibility: cs.visibility, display: cs.display, opacity: cs.opacity, transitionProperty: cs.transitionProperty, transitionDuration: cs.transitionDuration }
  })()`)

// ── synthetic session-event injection wrappers ─────────────────────────────

/** Raw injection: deliver a wrapped `file_edit_result` verbatim. */
export const injectResult = (ctx: ScenarioContext, input: InjectInput) =>
  ctx.injectFileEditResult(input)

/**
 * Apply + inject: the edits go through the PRODUCTION engine first (reason
 * 'ai-edit'), the REAL change records ride the synthetic event — the UI
 * receives exactly what a real assistant turn produces.
 */
export const applyAndInject = (ctx: ScenarioContext, path: string, edits: InjectInput['edits'], extra: Omit<InjectInput, 'path' | 'edits' | 'eventType'> = {}) =>
  ctx.injectFileEditResult({ path, edits, ...extra })

// ── menus (real clicks on the localized production copy) ───────────────────

/** An aria-label selector resolved through the page's i18n (production copy
 * is the assertion target — never a hardcoded string in the scenario). */
export const ariaSelector = (ctx: ScenarioContext, key: string) =>
  ctx.js<string>(`window.__harness.t(${JSON.stringify(key)})`).then(label => `[aria-label="${label}"]`)

/**
 * Real click on the first VISIBLE menu item whose text equals the localized
 * label (production t(key)). Returns false when no such item is rendered.
 */
export async function clickMenuItemByLabel(ctx: ScenarioContext, key: string): Promise<boolean> {
  const label = await translate(ctx, key)
  const point = await ctx.js<{ x: number; y: number } | null>(`(() => {
    const wanted = ${JSON.stringify(label)}
    const nodes = Array.from(document.querySelectorAll('[role="menuitem"], [data-radix-collection-item], [role="option"]'))
    const el = nodes.find(n => {
      const r = n.getBoundingClientRect()
      return r.width > 0 && r.height > 0 && (n.textContent ?? '').trim() === wanted
    })
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  })()`)
  if (!point) return false
  await clickAt(ctx, point.x, point.y)
  return true
}

/** Wait until the file tab content for the given path is mounted. 首跑修正:
 * the area tab strip is a SIBLING of the nav-row element, not a descendant —
 * the old `[data-testid="browser-area-nav-row"] [role="tab"]` selector matched
 * nothing while the strip itself carried the tab (首跑截图为证). */
export async function waitForFileTab(ctx: ScenarioContext, fileName: string, ms = 15000): Promise<void> {
  // icon-only pills carry no text — match the text OR the always-present
  // two-line hover title attribute (SBH-16 首跑实录: a 4-tab strip at 430px
  // goes icon-only and the text match starved).
  await ctx.until(async () => ctx.js<boolean>(`Array.from(document.querySelectorAll('[data-testid="browser-area-tab-strip"] [role="tab"]'))
    .some(t => (t.textContent ?? '').includes(${JSON.stringify(fileName)}) || (t.getAttribute('title') ?? '').includes(${JSON.stringify(fileName)}))`), ms)
}

/** Send-bridge probes: the host page's shell onSendMessage log (records the
 * trailing 8th parameter verbatim). */
export const sendLog = (ctx: ScenarioContext): Promise<Array<{ sessionId: string; message: string; fileEditSend: unknown; at: string }>> =>
  ctx.js<Array<{ sessionId: string; message: string; fileEditSend: unknown; at: string }>>('window.__harness.sendMessageLog.map(e => ({ ...e }))')

// ── POO-585 (U12 harness): the two-row chrome probes ───────────────────────

/** The project-file refs the pc fixture world serves (fixture-data.ts ids). */
export const PROJECT_ASSET_IDS = {
  notes: 'as-585-notes',
  toc: 'as-585-toc',
  deck: 'as-585-deck',
  photo: 'as-585-photo',
  docx: 'as-585-docx',
  zip: 'as-585-zip',
  codeTs: 'as-585-code-ts',
  configJson: 'as-585-config-json',
} as const

/** The pc fixture asset names (fixture-data.ts) — the tab title must carry
 * the FILE NAME (Main's ref open falls back to ref.id as the title and the
 * bind flow keeps the caller's title verbatim). */
export const PROJECT_ASSET_NAMES: Record<string, string> = {
  [PROJECT_ASSET_IDS.notes]: '发布笔记.md',
  [PROJECT_ASSET_IDS.toc]: '产品指南-带目录.pdf',
  [PROJECT_ASSET_IDS.deck]: '季度汇报-12页.pptx',
  [PROJECT_ASSET_IDS.photo]: 'sample-photo.png',
  [PROJECT_ASSET_IDS.docx]: '规格说明.docx',
  [PROJECT_ASSET_IDS.zip]: '打包产物.zip',
  [PROJECT_ASSET_IDS.codeTs]: '示例代码.ts',
  [PROJECT_ASSET_IDS.configJson]: '配置样例.json',
}

/** Open a PROJECT asset tab by the pc fixture's asset id. The ref carries
 * productSpaceId/projectId — use-project-file-source's runFetch refuses to
 * fetch without them (noProject face) — and the FILE NAME as the title (the
 * bind flow keeps the open title verbatim). */
export const openProjectAsset = async (
  ctx: ScenarioContext,
  assetId: string,
  sessionId = SESSION_PROJECT,
  title?: string,
) => {
  await ctx.browserArea.openFile({
    workspaceId: ctx.workspaceId,
    sessionId,
    ref: { type: 'project-file', id: assetId, productSpaceId: PRODUCT_SPACE_ID, projectId: PROJECT_ID },
    title: title ?? PROJECT_ASSET_NAMES[assetId] ?? assetId,
    activation: 'active',
  })
}

/** Open a FACT-ENTRY tab (the 「查看这条事实」 face). The title is required —
 * Main's ref open falls back to the ref id as the tab title and the entry
 * face keeps the open title verbatim. */
export const openEntryTab = async (ctx: ScenarioContext, entryId: string, title: string, sessionId = SESSION_PROJECT) => {
  await ctx.browserArea.openFile({
    workspaceId: ctx.workspaceId,
    sessionId,
    ref: { type: 'fact-entry', id: entryId },
    title,
    activation: 'active',
  })
}

/** Open an UNBOUND reference tab (a polo-ref the pc store does not know). */
export const openUnboundTab = async (ctx: ScenarioContext, sessionId = SESSION_PROJECT) => {
  await ctx.browserArea.openFile({
    workspaceId: ctx.workspaceId,
    sessionId,
    ref: { type: 'project-file', id: 'as-585-does-not-exist' },
    activation: 'active',
  })
}

export interface TwoRowProbe {
  tabStrip: boolean
  navRow: boolean
  navRowHost: string | null
  /** The second-row outlet (may be legitimately empty for label-only tabs). */
  row2Controls: boolean
  /** The row-2 source label text (file tabs; '' entry/unbound). */
  sourceLabel: string | null
  /** The hover title of the ACTIVE file tab (name + location). */
  activeTabTitle: string | null
  /** Testids that must NOT exist anywhere in the window (disappeared set). */
  disappeared: Record<string, number>
  /** Top-area dedup counts (SBH-21): each ≤1 across tab strip + nav row. */
  topArea: Record<string, number>
}

/** The two-row chrome probe: rows present, source label face, disappeared
 * testids and the top-area dedup counts. The dedup counts look for aria
 * labels resolved through the page i18n at probe time (production copy is the
 * target). */
export const twoRowProbe = (ctx: ScenarioContext): Promise<TwoRowProbe> =>
  ctx.js<TwoRowProbe>(`(() => {
    const strip = document.querySelector('[data-testid="browser-area-tab-strip"]')
    const navRow = document.querySelector('[data-testid="browser-area-nav-row"]')
    const label = document.querySelector('[data-testid="browser-area-address-readonly"]')
    const activeTab = document.querySelector('[data-testid="browser-area-tab-strip"] [role="tab"][aria-selected="true"]')
    const countByTestId = (id) => document.querySelectorAll('[data-testid="' + id + '"]').length
    const countByLabel = (key) => {
      const wanted = window.__harness.t(key)
      return Array.from(document.querySelectorAll('[aria-label]')).filter(el => el.getAttribute('aria-label') === wanted).length
    }
    return {
      tabStrip: Boolean(strip),
      navRow: Boolean(navRow),
      navRowHost: navRow ? navRow.getAttribute('data-host') : null,
      row2Controls: Boolean(document.querySelector('[data-testid="browser-area-row2-controls"]')),
      sourceLabel: label ? (label.textContent ?? '') : null,
      activeTabTitle: activeTab ? (activeTab.getAttribute('title') ?? '') : null,
      disappeared: {
        'browser-area-file-copy': countByTestId('browser-area-file-copy'),
        'office-preview-fit-width': countByTestId('office-preview-fit-width'),
        'format-strip': countByTestId('format-strip'),
        'format-bold': countByTestId('format-bold'),
        'pdf-fit-width': countByTestId('pdf-fit-width'),
      },
      topArea: {
        close: countByLabel('browserArea.tabStrip.closeTab'),
        openDefaultApp: countByLabel('browserArea.file.openWithDefaultApp'),
        copyPath: countByLabel('browserArea.file.copyPath'),
      },
    }
  })()`)

/** The top-area fit-width count needs the viewer-zoom FIT-WIDTH **button**
 * absence: the merged control's `viewer-zoom-fit-width` MENU entry is legal,
 * the standalone `office-preview-fit-width` button is the disappearance. */
export const fitWidthButtonCount = (ctx: ScenarioContext): Promise<number> =>
  ctx.js<number>(`(() => {
    // Any visible standalone fit-width BUTTON outside the zoom menu:
    // the merged control's entry carries viewer-zoom-fit-width INSIDE
    // [role="menu"]; the disappeared button had its own testid.
    return document.querySelectorAll('[data-testid="office-preview-fit-width"], [data-testid="pdf-fit-width"]').length
  })()`)

/** Inject N raw assistant change records through the registry seam (the
 * poo450 discipline: the event rides `stub:onSessionEvent`, the production
 * bridge ingests it into fileEditorRegistry). Records anchor to text lines of
 * the file. */
export const injectChangeRecords = (
  ctx: ScenarioContext,
  path: string,
  records: Array<{ id: string; line: number; before: string; after: string }>,
) =>
  ctx.injectFileEditResult({
    path,
    status: 'applied',
    changes: records.map(r => ({
      id: r.id,
      anchor: { kind: 'text', line: r.line, col: 1 },
      before: r.before,
      after: r.after,
      op: 'replace-text',
      locate: { line: r.line },
    })),
  })

/** Drive the pane to a target width with REAL sash keys (poo449 UEV-15 /
 * poo450 UEE-23 discipline — window setSize folds the pane outright).
 *
 * 首跑修正 (SBH-22 diag): the sash keyboard step is 0.025 of the shell width
 * (RightSidebarPane KEYBOARD_RATIO_STEP) — ≈36px per press at 1440, and the
 * width animates on a spring, so a tight ±6 tolerance can never be met and
 * mid-animation reads drove the loop past the target to the 0.25 ratio floor
 * (359px). This version waits for the spring to SETTLE between presses and
 * stops within `tolerance` (default 18px — comfortably under the 36px step). */
export async function setPaneWidth(ctx: ScenarioContext, target: number, maxSteps = 60, tolerance = 18): Promise<number> {
  const focusSash = () => ctx.js<boolean>(`(() => {
    const sash = document.querySelector('[role="separator"][aria-orientation="vertical"]')
    if (!sash) return false
    sash.focus()
    return document.activeElement === sash
  })()`)
  const settledWidth = async (): Promise<number> => {
    // Poll until the animated width holds still for ~250ms.
    let last = await paneWidth(ctx)
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 80))
      const now = await paneWidth(ctx)
      if (Math.abs(now - last) <= 1) return now
      last = now
    }
    return last
  }
  await focusSash()
  let width = await settledWidth()
  for (let i = 0; i < maxSteps && Math.abs(width - target) > tolerance; i++) {
    const key = width > target ? 'ArrowLeft' : 'ArrowRight'
    await focusSash()
    await pressChord(ctx, { key })
    width = await settledWidth()
  }
  return width
}

/** The vertical sash centers (sorted by x): [0] = session-list sash,
 * [last] = the right-pane sash (the shell shows two when the polo surface
 * hosts both columns; the pane sash is always the rightmost). */
const verticalSashes = (ctx: ScenarioContext): Promise<Array<{ x: number; y: number }>> =>
  ctx.js<Array<{ x: number; y: number }>>(`(() => {
    const nodes = Array.from(document.querySelectorAll('[role="separator"][aria-orientation="vertical"]'))
    return nodes.map(el => {
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    }).sort((a, b) => a.x - b.x)
  })()`)

/** One REAL mouse drag (down → moves → up) through the host input pipeline.
 * The move phase starts after a real settle: the drag listeners attach in a
 * React effect that commits AFTER the mousedown's state update — moves sent
 * in the same tick as the mousedown are missed (SBH-14 首跑实录: the list
 * handle narrowed without ever arming the collapse preview). */
async function realDrag(ctx: ScenarioContext, from: { x: number; y: number }, toX: number): Promise<void> {
  const wc = ctx.host.webContents
  wc.sendInputEvent({ type: 'mouseDown', x: from.x, y: from.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  await new Promise(r => setTimeout(r, 180))
  const steps = 10
  for (let i = 1; i <= steps; i++) {
    const x = Math.round(from.x + ((toX - from.x) * i) / steps)
    wc.sendInputEvent({ type: 'mouseMove', x, y: from.y } as unknown as Electron.MouseInputEvent)
    await new Promise(r => setTimeout(r, 24))
  }
  wc.sendInputEvent({ type: 'mouseUp', x: toX, y: from.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
}

/** The session-list drag handle's x (≈ the list column's width): the d8
 * shots' workbench geometry has this near zero — the list column collapsed.
 * NOTE: the pane's left edge is NOT a collapse signal (the flex chat absorbs
 * the freed width — SBH-14 首跑实录: list at 2px, pane.left unchanged at
 * 1031). */
export const sessionListHandleX = (ctx: ScenarioContext): Promise<number> =>
  ctx.js<number>(`(() => {
    const handles = Array.from(document.querySelectorAll('.cursor-col-resize')).map(el => {
      const r = el.getBoundingClientRect()
      return Math.round(r.left + r.width / 2)
    }).sort((a, b) => a - b)
    return handles.length > 1 ? handles[0] : -1
  })()`)

/** Narrow the session-list column to (near) zero the way a user does: REAL
 * drag of the list handle past the 140px collapse-preview threshold, then
 * mouse-up (POO-398 rule 07). Collapsing the list is REQUIRED for the 240 d8
 * width — with the list visible the pane's yield chain FOLDS the pane at the
 * 960px window (SBH-14 首跑实录：width 1). Idempotent. */
export async function collapseSessionListByDrag(ctx: ScenarioContext): Promise<void> {
  const before = await sessionListHandleX(ctx)
  if (before >= 0 && before < 60) return
  // SBH-14 首跑修正: the session-list drag handle is NOT a [role=separator]
  // (the only separator in this shell is the right-pane sash) — it is the
  // absolutely-positioned `cursor-col-resize` handle div (AppShell
  // sessionListHandleRef). The pane sash also matches that class, so pick
  // the handle whose x is clearly LEFT of the pane sash (the session-list
  // handle sits at the list's right edge).
  const handles = await ctx.js<Array<{ x: number; y: number }>>(`(() => {
    return Array.from(document.querySelectorAll('.cursor-col-resize')).map(el => {
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    }).sort((a, b) => a.x - b.x)
  })()`)
  if (handles.length === 0) throw new Error('collapseSessionListByDrag: no col-resize handles')
  const leftmost = handles[0]!
  // Drag the list handle left past the 140px collapse-preview threshold while
  // the button is down, then release (POO-398 rule 07).
  await realDrag(ctx, leftmost, 100)
  await new Promise(r => setTimeout(r, 300))
  const handles2 = await ctx.js<Array<{ x: number; y: number }>>(`(() => {
    return Array.from(document.querySelectorAll('.cursor-col-resize')).map(el => {
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    }).sort((a, b) => a.x - b.x)
  })()`)
  if (handles2.length > 0) await realDrag(ctx, handles2[0]!, 100)
  await new Promise(r => setTimeout(r, 600))
  await ctx.until(async () => (await sessionListHandleX(ctx)) < 60, 8000).catch(() => {})
  const after = await sessionListHandleX(ctx)
  await ctx.evidence('collapse-session-list-diag', {
    before, after,
    handlesBefore: handles,
    handlesAfter: handles2,
  })
}

/** Drag the right-pane sash so the pane lands on `target` px (REAL drag —
 * the keyboard step is 0.025 of the shell and cannot land 240/300). The pane
 * window may need to be smaller than the shell's 0.25 ratio floor allows:
 * size the window FIRST (settle 0.25 × shell ≤ target), then drag. */
export async function dragPaneToWidth(ctx: ScenarioContext, target: number): Promise<number> {
  let lastX: number | null = null
  for (let attempt = 0; attempt < 4; attempt++) {
    const sashes = await verticalSashes(ctx)
    if (sashes.length === 0) throw new Error('dragPaneToWidth: no vertical sash found')
    const sash = sashes[sashes.length - 1]!
    const innerWidth = await ctx.js<number>('window.innerWidth')
    const goalX = Math.round(innerWidth - target)
    await realDrag(ctx, sash, Math.max(40, goalX))
    lastX = Math.max(40, goalX)
    await new Promise(r => setTimeout(r, 500))
    const now = await paneWidth(ctx)
    if (Math.abs(now - target) <= 5) return now
    // Corrective re-drag: pane grows when the sash moves LEFT.
    const sashes2 = await verticalSashes(ctx)
    const sash2 = sashes2[sashes2.length - 1]!
    const dx = now - target
    await realDrag(ctx, sash2, sash2.x + dx)
    lastX = sash2.x + dx
    await new Promise(r => setTimeout(r, 500))
    const now2 = await paneWidth(ctx)
    if (Math.abs(now2 - target) <= 5) return now2
  }
  return await paneWidth(ctx)
}

export const paneWidth = (ctx: ScenarioContext): Promise<number> =>
  ctx.js<number>(`(() => { const p = document.querySelector('[data-right-sidebar-pane="true"]'); return p ? Math.round(p.getBoundingClientRect().width) : 0 })()`)

/** Restore the standard pane width after a narrow-width scenario (the ratio
 * persists in the profile's localStorage — poo449 UEV-15 discipline). */
export async function restorePaneWidth(ctx: ScenarioContext): Promise<void> {
  await setPaneWidth(ctx, 430, 40, 24)
}

/** Synthetic Escape (the Radix dismissal sweep — the reset path's shape). */
export const pressEscape = (ctx: ScenarioContext) =>
  ctx.js<boolean>(`window.__harness.pressEscape()`)
