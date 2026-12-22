/**
 * POO-449 pane-view scenario helpers (poo368's DOM-probe style) plus the U0
 * additions that make this harness different from poo368: REAL keyboard and
 * mouse injection through ctx.host.webContents.sendInputEvent (the
 * poo402-flat-panels paradigm). poo368's domClick and poo392's in-page
 * pressKey are SYNTHETIC events — they never enter Chromium's input
 * pipeline, never fire Main's before-input-event, and cannot prove z-order
 * (Radix overlay eats a real click but not a dispatched one). Every U0
 * matrix step drives the app the way a user does.
 */
import type { ScenarioContext } from './types'

/** The fixture session ids the host page seeds (fixture-data.ts). */
export const SESSION_PROJECT = 'sess-apollo-main'
export const SESSION_PLAIN = 'sess-apollo-plain'

/** The workspace fixture paths main.ts lays the committed fixtures at. */
export const FIXTURE_PPTX = '预算汇报-12页.pptx'
export const FIXTURE_PDF_60P = '指南-60页.pdf'
export const FIXTURE_PDF_TOC = '指南-带目录.pdf'
export const FIXTURE_MD = '大纲笔记.md'
export const FIXTURE_TS = '示例代码.ts'
export const FIXTURE_LEGACY_DOC = '旧版报告.doc'
export const FIXTURE_LEGACY_XLS = '旧版表格.xls'
export const FIXTURE_LEGACY_PPT = '旧版演示.ppt'

export interface Rect { x: number; y: number; width: number; height: number; visibility: string; display: string; opacity: string; transitionProperty: string; transitionDuration: string }

/** Wait until the selector exists in the host page. */
export async function waitFor(ctx: ScenarioContext, selector: string, ms = 15000): Promise<void> {
  await ctx.until(async () => ctx.js<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), ms)
}

/** Wait until the selector disappears. 首跑修正: the probe must AWAIT inside
 * the negation — `!ctx.js(...)` negates the PROMISE object (always truthy),
 * which made every waitForGone run out its full timeout and throw regardless
 * of the DOM (首跑实测：元素已卸载、截图为证，15s 轮询仍全报「存在」). */
export async function waitForGone(ctx: ScenarioContext, selector: string, ms = 15000): Promise<void> {
  await ctx.until(async () => !(await ctx.js<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)), ms)
}

export const domText = (ctx: ScenarioContext, selector: string) =>
  ctx.js<string | null>(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`)

export const domExists = (ctx: ScenarioContext, selector: string) =>
  ctx.js<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)

export const domCount = (ctx: ScenarioContext, selector: string) =>
  ctx.js<number>(`document.querySelectorAll(${JSON.stringify(selector)}).length`)

export const domRect = (ctx: ScenarioContext, selector: string) =>
  ctx.js<Rect | null>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return null
    const r = el.getBoundingClientRect()
    const cs = window.getComputedStyle(el)
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height), visibility: cs.visibility, display: cs.display, opacity: cs.opacity, transitionProperty: cs.transitionProperty, transitionDuration: cs.transitionDuration }
  })()`)

export const domClick = (ctx: ScenarioContext, selector: string) =>
  ctx.js<boolean>(`window.__harness.click(${JSON.stringify(selector)})`)

export const toastText = (ctx: ScenarioContext) =>
  ctx.js<string>(`window.__harness.toastText()`)

export const toasts = (ctx: ScenarioContext) =>
  ctx.js<Array<{ text: string }>>(`window.__harness.toasts()`)

// ── REAL input injection (sendInputEvent — poo402 paradigm) ────────────────

/** Electron sendInputEvent 的 keyCode 走 accelerator 词表：方向键是 Down/Up
 * （'ArrowDown' 会被拒绝并告警 Invalid accelerator token）。 */
const acceleratorToken = (rawKey: string) =>
  rawKey === 'ArrowDown' ? 'Down'
  : rawKey === 'ArrowUp' ? 'Up'
  : rawKey === 'ArrowLeft' ? 'Left'
  : rawKey === 'ArrowRight' ? 'Right'
  : rawKey

import { webContents } from 'electron'

/** One real key press (keyDown + keyUp) with optional modifiers, injected
 * through the host window's REAL input pipeline. For a bare printable
 * character (no meta/ctrl/alt) a `char` event rides between keyDown and
 * keyUp: sendInputEvent's raw keyDown does NOT insert text (首跑实测 — the
 * key events reach the renderer and Enter even blurs the target, but the
 * input's value never changes), so a digit typed into an input needs the
 * char event — the same sendInputEvent pipeline the OS text path uses. */
export async function pressChord(
  ctx: ScenarioContext,
  chord: { key: string; meta?: boolean; shift?: boolean; ctrl?: boolean; alt?: boolean },
): Promise<void> {
  const modifiers: string[] = []
  if (chord.meta) modifiers.push('meta')
  if (chord.ctrl) modifiers.push('control')
  if (chord.shift) modifiers.push('shift')
  if (chord.alt) modifiers.push('alt')
  const wc = ctx.host.webContents
  const key = acceleratorToken(chord.key)
  wc.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers } as unknown as Electron.KeyboardInputEvent)
  const barePrintable = modifiers.length === 0 && key.length === 1 && /[ -~]/.test(key)
  if (barePrintable) {
    wc.sendInputEvent({ type: 'char', keyCode: key } as unknown as Electron.KeyboardInputEvent)
  }
  wc.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers } as unknown as Electron.KeyboardInputEvent)
}

/** Real mouse move to viewport coordinates (mouseEnter + mouseMove). */
export async function mouseMoveTo(ctx: ScenarioContext, x: number, y: number): Promise<void> {
  const wc = ctx.host.webContents
  wc.sendInputEvent({ type: 'mouseEnter', x, y } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseMove', x, y } as unknown as Electron.MouseInputEvent)
}

/** A real click (move → mouseDown → mouseUp) at viewport coordinates. */
export async function clickAt(ctx: ScenarioContext, x: number, y: number): Promise<void> {
  await mouseMoveTo(ctx, x, y)
  const wc = ctx.host.webContents
  wc.sendInputEvent({ type: 'mouseDown', x, y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseUp', x, y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
}

/** Real click on the nth match of `selector`: reads the element's REAL rect
 * in-page, then clicks its center through the input pipeline. Returns false
 * when the element does not exist (the caller decides whether that is a
 * failure). */
export async function clickSelectorReal(ctx: ScenarioContext, selector: string, nth = 0): Promise<boolean> {
  const point = await ctx.js<{ x: number; y: number } | null>(`(() => {
    const list = document.querySelectorAll(${JSON.stringify(selector)})
    const el = list[${nth}]
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  })()`)
  if (!point) return false
  await clickAt(ctx, point.x, point.y)
  return true
}

/** Real hover (no click) on the nth match of `selector` — reveals the
 * hover-only affordances (e.g. the session-row ⋯ reveal). */
export async function hoverSelectorReal(ctx: ScenarioContext, selector: string, nth = 0): Promise<boolean> {
  const point = await ctx.js<{ x: number; y: number } | null>(`(() => {
    const list = document.querySelectorAll(${JSON.stringify(selector)})
    const el = list[${nth}]
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  })()`)
  if (!point) return false
  await mouseMoveTo(ctx, point.x, point.y)
  return true
}

/** Center coordinates of the first VISIBLE match (multiple instances stay
 * mounted; hidden twins must not eat the click). NOTE: offsetParent is NULL
 * for position:fixed elements (Chromium) — the visibility filter must not
 * rely on it, or ViewportPortal floats (fixed, body children) are missed. */
export const visibleRectOf = (ctx: ScenarioContext, selector: string) =>
  ctx.js<{ x: number; y: number; width: number; height: number } | null>(`(() => {
    const nodes = Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
    const el = nodes.find(n => {
      const r = n.getBoundingClientRect()
      const cs = window.getComputedStyle(n)
      return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden'
    }) ?? null
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
  })()`)

/** Real click on the center of the first VISIBLE match of `selector`. */
export async function clickVisibleReal(ctx: ScenarioContext, selector: string): Promise<boolean> {
  const rect = await visibleRectOf(ctx, selector)
  if (!rect) return false
  await clickAt(ctx, Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2))
  return true
}

/** The AREA web tab's guest page webContents (a BPM BrowserView attached to
 * the host window, matched by a URL fragment). A real user's keystrokes land
 * HERE while the web tab is active — Main's before-input-event on this
 * webContents is the ⌘F/⌘W route (UEV-11), exactly like the carrier's own
 * route UEV-13 drives. Null when no matching guest exists. */
export function guestPageWebContents(ctx: ScenarioContext, urlIncludes: string): Electron.WebContents | null {
  const all = webContents.getAllWebContents()
  return all.find(wc => !wc.isDestroyed() && wc.getType() === 'browserView' && wc.getURL().includes(urlIncludes)) ?? null
}

/** One real key press on a NON-host webContents (the guest/cARRIER focused
 * surface), same chord semantics as pressChord. */
export async function pressChordOn(wc: Electron.WebContents, chord: { key: string; meta?: boolean; ctrl?: boolean; shift?: boolean; alt?: boolean }): Promise<void> {
  const modifiers: string[] = []
  if (chord.meta) modifiers.push('meta')
  if (chord.ctrl) modifiers.push('control')
  if (chord.shift) modifiers.push('shift')
  if (chord.alt) modifiers.push('alt')
  const key = acceleratorToken(chord.key)
  wc.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers } as unknown as Electron.KeyboardInputEvent)
  const barePrintable = modifiers.length === 0 && key.length === 1 && /[ -~]/.test(key)
  if (barePrintable) {
    wc.sendInputEvent({ type: 'char', keyCode: key } as unknown as Electron.KeyboardInputEvent)
  }
  wc.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers } as unknown as Electron.KeyboardInputEvent)
}

// ── U0 probes (page-evaluated through __harness) ───────────────────────────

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

/** The Plan §9 assertion probe: body-level layers outside the allowlist.
 * Empty list = 「body 层无可见浮层」. */
export const bodyLayers = (ctx: ScenarioContext): Promise<BodyLayerRecord[]> =>
  ctx.js<BodyLayerRecord[]>('window.__harness.bodyLayers()')

export interface ActiveElementInfo {
  tag: string
  testid: string | null
  type: string | null
  classes: string
  inDialog: boolean
}

export const activeElementInfo = (ctx: ScenarioContext): Promise<ActiveElementInfo | null> =>
  ctx.js<ActiveElementInfo | null>('window.__harness.activeElementInfo()')

/** Plan §9: settle after a surface switch before auditing body layers
 * (Radix exit animations are transient and must not read as residue). */
export const settleForAudit = async (ctx: ScenarioContext, ms = 600): Promise<void> => {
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

/** lang probes (U0 capability: same contract as poo368 host.tsx). */
export const setLang = (ctx: ScenarioContext, lang: string) =>
  ctx.js<boolean>(`window.__harness.setLang(${JSON.stringify(lang)})`)

export const currentLang = (ctx: ScenarioContext) =>
  ctx.js<string>(`window.__harness.lang()`)

// ── browser-area drives (the REAL area manager, Main side) ────────────────

export const areaList = (ctx: ScenarioContext) =>
  ctx.browserArea.list()

export const openWebTab = async (ctx: ScenarioContext, url: string, sessionId = SESSION_PROJECT) => {
  await ctx.browserArea.openUrl({ url, workspaceId: ctx.workspaceId, sessionId, activation: 'active' })
}

export const openFileTab = async (ctx: ScenarioContext, path: string, sessionId = SESSION_PROJECT) => {
  await ctx.browserArea.openFile({ workspaceId: ctx.workspaceId, sessionId, path, activation: 'active' })
}

export const popOut = (ctx: ScenarioContext, sessionId = SESSION_PROJECT) =>
  ctx.browserArea.popOut({ workspaceId: ctx.workspaceId, sessionId, manual: true })

/** An aria-label selector resolved through the page's i18n (production copy
 * is the assertion target — never a hardcoded string in the scenario). */
export const ariaSelector = (ctx: ScenarioContext, key: string) =>
  ctx.js<string>(`window.__harness.t(${JSON.stringify(key)})`).then(label => `[aria-label="${label}"]`)

/** Folded = unmounted or width≤1 && hidden (the motion.div parks at 1px). */
export const paneFolded = async (ctx: ScenarioContext): Promise<boolean> => {
  const pane = await paneProbe(ctx)
  return !pane.present || (pane.width <= 1 && pane.visibility === 'hidden')
}

/** Expanded = mounted, wide, visible, chrome rendered (settle-friendly). */
export const paneExpanded = async (ctx: ScenarioContext): Promise<boolean> => {
  const pane = await paneProbe(ctx)
  return pane.present && pane.width > 100 && pane.visibility === 'visible' && pane.tabStripPresent
}

/** Parked settle: bounded wait until NO live instance is embedded in the
 * host window (the suspension → unembed → park chain completes). */
export const waitNativeParked = async (ctx: ScenarioContext, ms = 15000): Promise<void> => {
  await ctx.until(async () => ctx.nativeFaces().every(f => !f.embedded), ms)
}

export interface PaneProbe {
  present: boolean
  width: number
  visibility: string
  instantFold: boolean
  entryPresent: boolean
  tabStripPresent: boolean
  contentWeb: boolean
  contentFile: boolean
  contentCanvas: boolean
  tabs: Array<{ id: string; title: string; active: boolean }>
}

export const paneProbe = (ctx: ScenarioContext): Promise<PaneProbe> =>
  ctx.js<PaneProbe>(`(() => {
    const pane = document.querySelector('[data-right-sidebar-pane="true"]')
    const r = pane ? pane.getBoundingClientRect() : null
    const strip = document.querySelector('[data-testid="browser-area-tab-strip"]')
    // Tabs are DIV[role=tab][data-tab-id] (roving tabindex), not buttons.
    const tabs = strip ? Array.from(strip.querySelectorAll('[role="tab"][data-tab-id]')).map(b => ({
      id: b.getAttribute('data-tab-id') ?? '',
      title: (b.textContent ?? '').trim(),
      active: b.getAttribute('aria-selected') === 'true' || b.getAttribute('data-active') === 'true',
    })) : []
    return {
      present: Boolean(pane),
      width: r ? Math.round(r.width) : 0,
      visibility: pane ? window.getComputedStyle(pane).visibility : 'absent',
      instantFold: pane ? pane.hasAttribute('data-right-sidebar-instant-fold') : false,
      entryPresent: Boolean(document.querySelector('[data-testid="browser-area-entry-toggle"]')),
      tabStripPresent: Boolean(strip),
      contentWeb: Boolean(document.querySelector('[data-testid="browser-area-content-web"]')),
      contentFile: Boolean(document.querySelector('[data-testid="browser-area-content-file"]')),
      contentCanvas: Boolean(document.querySelector('[data-testid="browser-area-content-canvas"]')),
      tabs,
    }
  })()`)

/** The Main-side popout windows of the area (carrier truth). */
export const popoutWindows = (ctx: ScenarioContext) =>
  ctx.browserArea.getPopoutWindows()

/** The popout carrier probe (poo368 discipline — the carrier page has no
 * window.__harness bridge, so this evaluates in the carrier webContents). */
export interface CarrierProbe {
  row1Buttons: Array<{ testid: string | null; label: string; aria: string | null }>
  title: string | null
  closed: boolean
}

export const carrierProbe = (ctx: ScenarioContext): Promise<CarrierProbe> => {
  const carrier = popoutWindows(ctx)[0]
  if (!carrier) return Promise.resolve({ row1Buttons: [], title: null, closed: true })
  const expr = `(() => {
    const strip = document.querySelector('[data-testid="browser-area-tab-strip"]')
    const read = (strip) => strip ? Array.from(strip.querySelectorAll('button'))
      .filter(b => !b.closest('[role="tab"]'))
      .map(b => ({
        testid: b.getAttribute('data-testid'),
        label: (b.textContent ?? '').trim(),
        aria: b.getAttribute('aria-label'),
      })) : []
    return {
      row1Buttons: read(strip),
      title: document.title,
      closed: false,
    }
  })()`
  return carrier.webContents.executeJavaScript(expr) as Promise<CarrierProbe>
}

export const carrierClosed = (ctx: ScenarioContext) =>
  Promise.resolve(popoutWindows(ctx).length === 0)

/** Evaluate JavaScript INSIDE the carrier page (UEV-13's driver — the
 * carrier has no __harness bridge; this is the poo368 carrierClick's
 * general form). Returns null when there is no carrier. */
export const carrierEval = async <T>(ctx: ScenarioContext, expr: string): Promise<T | null> => {
  const carrier = popoutWindows(ctx)[0]
  if (!carrier) return null
  return await carrier.webContents.executeJavaScript(expr) as T
}

/** Trusted DOM click on a selector INSIDE the carrier page (React onClick
 * handlers respond to el.click()). */
export const carrierClick = async (ctx: ScenarioContext, selector: string): Promise<boolean> =>
  (await carrierEval<boolean>(ctx, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return false
    el.click()
    return true
  })()`)) === true
