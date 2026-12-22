/**
 * POO-450 universal-editor scenario helpers. The poo368 DOM-probe style plus
 * the poo449 REAL keyboard/mouse injection discipline (everything a user does
 * goes through ctx.host.webContents.sendInputEvent — synthetic DOM events
 * cannot enter Chromium's input pipeline and cannot prove layering).
 *
 * U14 additions over poo449's helpers:
 * - typeRealText / typeIntoSelector: real `char` input events (the editing
 *   faces are driven the way a user types);
 * - selectWordsReal / dragSelectReal: double-click and drag selection;
 * - carrier twins (carrierJs / carrierClickSelectorReal / carrierPressChord):
 *   UEE-35 drives the popout carrier page DIRECTLY (the carrier has no
 *   __harness bridge — DOM probes go through executeJavaScript);
 * - editorSnapshot / fileEditorNodes / fileEditorTestIds: the production
 *   registry + idle-DOM probes (window.__harness);
 * - injectFileEditResult / applyAndInject wrappers over the synthetic
 *   session-event channel;
 * - clickMenuItemByLabel: real click on a visible menu item by its localized
 *   text (production copy is the assertion target, never a hardcoded string).
 */
import type { ScenarioContext, InjectInput } from './types'

export type { InjectInput }

/** The fixture session ids the host page seeds (fixture-data.ts). */
export const SESSION_PROJECT = 'sess-apollo-main'
export const SESSION_PLAIN = 'sess-apollo-plain'
export const SESSION_PLAN_MODE = 'sess-apollo-plan'

/** The workspace fixture paths main.ts lays the committed fixtures at. */
export const FIXTURE_MD = '会议纪要.md'
export const FIXTURE_RULE_MD = '评审清单.md'
export const FIXTURE_TXT = '纯文本笔记.txt'
export const FIXTURE_TABLE_MD = '表格附录.md'
export const FIXTURE_PPTX = '预算汇报-12页.pptx'
export const FIXTURE_PDF_60P = '指南-60页.pdf'
export const FIXTURE_GATE_PDF = 'too-large-101mb.pdf'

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

/** The carrier-webContents twin of pressChord (UEE-35). */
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

/** 首跑修正 (UEE-04/21): the mini-input card's textarea does NOT autofocus in
 * this environment (activeElement stays BODY) — and a char event fired while
 * the DOCUMENT selection is live lands IN the contenteditable, replaces the
 * selection (the card's anchor) and closes the card before a line lands.
 * Do what a user does: a real click into the textarea, then verify focus. */
export async function focusMiniInputTextarea(ctx: ScenarioContext): Promise<void> {
  await clickVisibleSelectorReal(ctx, '[data-file-editor-mini-input] textarea')
  await ctx.until(async () => ctx.js<boolean>(`document.activeElement === document.querySelector('[data-file-editor-mini-input] textarea')`), 5000)
}

/** 首跑修正 (UEE-04/21): a synthetic keyDown Enter carries no Chromium default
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

/** The carrier twin of clickSelectorReal (UEE-35). */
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

/** 首跑修正 (UEE-35): the carrier twin of focusMiniInputTextarea — same
 * dead-autofocus problem inside the standalone carrier window. */
export async function carrierFocusMiniInputTextarea(ctx: ScenarioContext): Promise<void> {
  await carrierClickSelectorReal(ctx, '[data-file-editor-mini-input] textarea')
  await ctx.until(async () => (await carrierJs<boolean>(ctx, `document.activeElement === document.querySelector('[data-file-editor-mini-input] textarea')`)), 5000)
}

/** The carrier twin of typeRealText (UEE-35). */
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

/** Every element carrying a `data-file-editor-*` attribute (UEE-33). */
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

/** Open a PROJECT reference tab (the pc fixture world — UEE-28). */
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
  await ctx.until(async () => ctx.js<boolean>(`Array.from(document.querySelectorAll('[data-testid="browser-area-tab-strip"] [role="tab"]'))
    .some(t => (t.textContent ?? '').includes(${JSON.stringify(fileName)}))`), ms)
}

/** Send-bridge probes: the host page's shell onSendMessage log (records the
 * trailing 8th parameter verbatim). */
export const sendLog = (ctx: ScenarioContext): Promise<Array<{ sessionId: string; message: string; fileEditSend: unknown; at: string }>> =>
  ctx.js<Array<{ sessionId: string; message: string; fileEditSend: unknown; at: string }>>('window.__harness.sendMessageLog.map(e => ({ ...e }))')
