/**
 * Shared scenario helpers (poo261's DOM-probe style, typed against the
 * harness bridge). Every helper evaluates JS in the HOST page via ctx.js.
 */
import { i18n } from '@polo-ai/shared/i18n'
import type { ScenarioContext } from './types'

/** The fixture session ids the host page seeds (fixture-data.ts). */
export const SESSION_PROJECT = 'sess-apollo-main'
export const SESSION_PLAIN = 'sess-apollo-plain'

export interface Rect { x: number; y: number; width: number; height: number; visibility: string; display: string; opacity: string; transitionProperty: string; transitionDuration: string }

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

export const domHover = (ctx: ScenarioContext, selector: string) =>
  ctx.js<boolean>(`window.__harness.hover(${JSON.stringify(selector)})`)

export const domDrag = (ctx: ScenarioContext, selector: string) =>
  ctx.js<boolean>(`window.__harness.dragOn(${JSON.stringify(selector)})`)

export const domAria = (ctx: ScenarioContext, selector: string) =>
  ctx.js<{ label: string | null; describedBy: string | null; described: string | null; ariaExpanded: string | null; ariaPressed: string | null; title: string | null; disabled: boolean; classes: string } | null>(
    `window.__harness.ariaOf(${JSON.stringify(selector)})`,
  )

/** The Radix tooltip content (aria-describedby target) — the production
 * convention keeps aria-label stable and switches the TOOLTIP (FIX4 P2-6).
 * Radix opens on real pointer movement over the trigger, so a pointermove
 * sequence is dispatched (programmatic focus is not focus-visible and is
 * deliberately ignored by Radix). */
export const domTooltip = async (ctx: ScenarioContext, selector: string): Promise<string | null> => {
  const moved = await ctx.js<boolean>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return false
    const r = el.getBoundingClientRect()
    const x = r.x + r.width / 2, y = r.y + r.height / 2
    const base = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, pointerId: 1, isPrimary: true, pointerType: 'mouse' }
    el.dispatchEvent(new PointerEvent('pointerover', base))
    el.dispatchEvent(new PointerEvent('pointerenter', base))
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y }))
    el.dispatchEvent(new PointerEvent('pointermove', base))
    el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y }))
    return true
  })()`)
  if (!moved) return null
  await new Promise(r => setTimeout(r, 350))
  return ctx.js<string | null>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    const describedBy = el?.getAttribute('aria-describedby')
    if (describedBy) {
      const t = describedBy.split(' ').map(id => document.getElementById(id)).find(Boolean)
      if (t) return t.textContent
    }
    return document.querySelector('[role="tooltip"]')?.textContent ?? null
  })()`)
}

export const toastText = (ctx: ScenarioContext) =>
  ctx.js<string>(`window.__harness.toastText()`)

export const toasts = (ctx: ScenarioContext) =>
  ctx.js<Array<{ text: string }>>(`window.__harness.toasts()`)

export const clickToastAction = (ctx: ScenarioContext) =>
  ctx.js<boolean>(`window.__harness.clickToastAction()`)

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

export const openProjectTabVia = (ctx: ScenarioContext, project: { projectId: string; name: string }) =>
  ctx.js<boolean>(`window.__harness.openProjectTab(${JSON.stringify(project)})`)

export const openSkillsView = (ctx: ScenarioContext) =>
  ctx.js<boolean>(`window.__harness.openSkillsView()`)

export const openGlobalSettings = (ctx: ScenarioContext) =>
  ctx.js<boolean>(`window.__harness.openGlobalSettings()`)

export const hostText = (ctx: ScenarioContext) =>
  ctx.js<string>(`window.__harness.text()`)

// ── browser-area drives (the REAL area manager, Main side) ────────────────

export const areaList = (ctx: ScenarioContext) =>
  ctx.browserArea.list()

export const openWebTab = async (ctx: ScenarioContext, url: string, sessionId = SESSION_PROJECT) => {
  await ctx.browserArea.openUrl({ url, workspaceId: ctx.workspaceId, sessionId, activation: 'active' })
}

export const openNewWebTab = (ctx: ScenarioContext, sessionId = SESSION_PROJECT) =>
  ctx.browserArea.openNewTab({ workspaceId: ctx.workspaceId, sessionId })

export const openFileTab = async (ctx: ScenarioContext, path: string, sessionId = SESSION_PROJECT) => {
  await ctx.browserArea.openFile({ workspaceId: ctx.workspaceId, sessionId, path, activation: 'active' })
}

export const openAppTab = async (ctx: ScenarioContext, sessionId = SESSION_PROJECT) => {
  await ctx.browserArea.openCanvasTab({ workspaceId: ctx.workspaceId, sessionId, app: ctx.canvasApp() })
}

export const popOut = (ctx: ScenarioContext, sessionId = SESSION_PROJECT) =>
  ctx.browserArea.popOut({ workspaceId: ctx.workspaceId, sessionId, manual: true })

export const setAreaCollapsed = (ctx: ScenarioContext, collapsed: boolean, sessionId = SESSION_PROJECT) =>
  ctx.browserArea.setCollapsed({ workspaceId: ctx.workspaceId, sessionId, collapsed })

/** An aria-label selector resolved through the page's i18n (production copy
 * is the assertion target — never a hardcoded string in the scenario). */
export const ariaSelector = (ctx: ScenarioContext, key: string) =>
  ctx.js<string>(`window.__harness.t(${JSON.stringify(key)})`).then(label => `[aria-label="${label}"]`)

/**
 * The right-pane truth straight from the DOM (the pane + its mirror state):
 * pane root geometry/fold marker + the active tab strip facts.
 */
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

/** The popout carrier page probe: its own tab strip Row1 buttons + NavRow. */
export interface CarrierProbe {
  row1Buttons: Array<{ testid: string | null; label: string; aria: string | null }>
  row2Buttons: Array<{ testid: string | null; label: string; aria: string | null }>
  hasPopOutButton: boolean
  hasCollapseButton: boolean
  hasReturnButton: boolean
  pickButton: { present: boolean; hasText: boolean; box: { width: number; height: number } | null; classes: string }
  title: string | null
  closed: boolean
}

/**
 * The popout copy strings resolved MAIN-side (the carrier page loads the
 * production browser-area entry with the FIXTURE preload — it has no
 * window.__harness bridge, so the probe must not reference it).
 */
export const carrierProbe = (ctx: ScenarioContext): Promise<CarrierProbe> => {
  const carrier = popoutWindows(ctx)[0]
  if (!carrier) return Promise.resolve({ row1Buttons: [], row2Buttons: [], hasPopOutButton: false, hasCollapseButton: false, hasReturnButton: false, pickButton: { present: false, hasText: false, box: null, classes: '' }, title: null, closed: true })
  // Main-side i18n (initialized by the harness main) — the carrier page has
  // no window.__harness bridge, so the copies are injected as literals.
  const popOutCopy = JSON.stringify(String(i18n.t('browserArea.tabStrip.popOut')))
  const collapseCopy = JSON.stringify(String(i18n.t('browserArea.tabStrip.collapse')))
  const expr = `(() => {
    const POP_OUT_COPY = ${popOutCopy}
    const COLLAPSE_COPY = ${collapseCopy}
    const strip = document.querySelector('[data-testid="browser-area-tab-strip"]')
    // Row1's trailing row-end buttons = every button in the strip that is
    // NOT inside a tab ([role=tab]) and NOT the tab's own close × — the
    // strip hosts them beside the tablist row (wrapped in a sibling div).
    const read = (strip) => strip ? Array.from(strip.querySelectorAll('button'))
      .filter(b => !b.closest('[role="tab"]'))
      .map(b => ({
        testid: b.getAttribute('data-testid'),
        label: (b.textContent ?? '').trim(),
        aria: b.getAttribute('aria-label'),
      })) : []
    const pick = document.querySelector('[data-testid="browser-area-pick-element"]')
    const navRow = document.querySelector('[data-testid="browser-area-nav-row"]')
    const navRowButtons = navRow ? Array.from(navRow.querySelectorAll('button')).map(b => ({
      testid: b.getAttribute('data-testid'),
      label: (b.textContent ?? '').trim(),
      aria: b.getAttribute('aria-label'),
    })) : []
    return {
      row1Buttons: read(strip),
      row2Buttons: navRowButtons,
      hasPopOutButton: read(strip).some(b => b.aria === POP_OUT_COPY)
        || navRowButtons.some(b => b.aria === POP_OUT_COPY),
      hasCollapseButton: navRowButtons.some(b => b.aria === COLLAPSE_COPY),
      hasReturnButton: Boolean(document.querySelector('[data-testid="browser-area-return-to-sidebar"]')),
      pickButton: {
        present: Boolean(pick),
        hasText: pick ? (pick.textContent ?? '').trim().length > 0 : false,
        box: pick ? (p => ({ width: Math.round(p.width), height: Math.round(p.height) }))(pick.getBoundingClientRect()) : null,
        classes: pick ? pick.className : '',
      },
      title: document.title,
      closed: false,
    }
  })()`
  return carrier.webContents.executeJavaScript(expr) as Promise<CarrierProbe>
}

export const carrierClosed = (ctx: ScenarioContext) =>
  Promise.resolve(popoutWindows(ctx).length === 0)

/** Click a button INSIDE the carrier page (trusted DOM click). */
export const carrierClick = async (ctx: ScenarioContext, selector: string): Promise<boolean> => {
  const carrier = popoutWindows(ctx)[0]
  if (!carrier) return false
  return carrier.webContents.executeJavaScript(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return false
    el.click()
    return true
  })()`) as Promise<boolean>
}

/** The carrier guest (the tab's webContents) probe: URL + selection counter. */
export const carrierGuestUrl = (ctx: ScenarioContext): Promise<string | null> => {
  const carrier = popoutWindows(ctx)[0]
  if (!carrier) return Promise.resolve(null)
  return carrier.webContents.executeJavaScript(`document.querySelector('webview')?.getAttribute('src') ?? null`) as Promise<string | null>
}
