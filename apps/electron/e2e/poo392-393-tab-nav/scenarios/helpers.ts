/**
 * Shared scenario helpers (poo368's DOM-probe style, typed against this
 * harness's bridge). Every helper evaluates JS in the HOST page via ctx.js.
 */
import type { ScenarioContext, StripTabProbe } from './types'

/** The fixture session ids the host page seeds (fixture-data.ts). */
export const SESSION_PROJECT = 'sess-apollo-main'
export const SESSION_PROCESSING = 'sess-apollo-processing'
export const PROJECT_ID = 'prj-apollo-main'
export const PROJECT_NAME = 'Apollo 主项目'
export const PROJECT_TAB_ID = `project-${PROJECT_ID}`
export const SETTINGS_TAB_ID = 'settings'
export const HOME_TAB_ID = 'home'

export interface Rect { x: number; y: number; width: number; height: number; visibility: string; display: string; opacity: string; transitionProperty: string; transitionDuration: string }

/** Wait until the selector exists in the host page. */
export async function waitFor(ctx: ScenarioContext, selector: string, ms = 15000): Promise<void> {
  try {
    await ctx.until(async () => ctx.js<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), ms)
  } catch (error) {
    throw new Error(`waitFor(${selector}) timeout: ${String(error).split('\n')[0]}`)
  }
}

/** Wait until the selector disappears. */
export async function waitForGone(ctx: ScenarioContext, selector: string, ms = 15000): Promise<void> {
  try {
    await ctx.until(async () => !ctx.js<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), ms)
  } catch (error) {
    throw new Error(`waitForGone(${selector}) timeout: ${String(error).split('\n')[0]}`)
  }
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

export const domClickVisible = (ctx: ScenarioContext, selector: string) =>
  ctx.js<boolean>(`window.__harness.clickVisible(${JSON.stringify(selector)})`)

export const domClickByText = (ctx: ScenarioContext, containerSelector: string, text: string) =>
  ctx.js<boolean>(`window.__harness.clickByText(${JSON.stringify(containerSelector)}, ${JSON.stringify(text)})`)

export const inputValue = (ctx: ScenarioContext, selector: string) =>
  ctx.js<string | null>(`window.__harness.inputValue(${JSON.stringify(selector)})`)

export const setInputValue = (ctx: ScenarioContext, selector: string, value: string) =>
  ctx.js<boolean>(`window.__harness.setInputValue(${JSON.stringify(selector)}, ${JSON.stringify(value)})`)

export const domAria = (ctx: ScenarioContext, selector: string) =>
  ctx.js<{ label: string | null; ariaExpanded: string | null; ariaPressed: string | null; ariaChecked: string | null; ariaCurrent: string | null; title: string | null; disabled: boolean } | null>(
    `window.__harness.ariaOf(${JSON.stringify(selector)})`,
  )

export const toasts = (ctx: ScenarioContext) =>
  ctx.js<Array<{ text: string }>>(`window.__harness.toasts()`)

// ── shell navigation (through the production context/lib functions) ───────

export const gotoSession = (ctx: ScenarioContext, sessionId: string) =>
  ctx.js<boolean>(`window.__harness.gotoSession(${JSON.stringify(sessionId)})`)

export const activateHome = (ctx: ScenarioContext) =>
  ctx.js<boolean>(`window.__harness.activateHome()`)

export const activateTab = (ctx: ScenarioContext, tabId: string) =>
  ctx.js<boolean>(`window.__harness.activateTab(${JSON.stringify(tabId)})`)

export const reactivateTab = (ctx: ScenarioContext, tabId: string) =>
  ctx.js<boolean>(`window.__harness.reactivateTab(${JSON.stringify(tabId)})`)

export const closeTab = (ctx: ScenarioContext, tabId: string) =>
  ctx.js<boolean>(`window.__harness.closeTab(${JSON.stringify(tabId)})`)

export const openTabs = (ctx: ScenarioContext) =>
  ctx.js<Array<{ id: string; type: string; title: string; project: { projectId: string; name: string } | null }>>(`window.__harness.openTabs()`)

/** The RAW persisted tab model (openTabsAtom — includes the committed-space
 * invisible Polo tab; the settings tab's presence is judged here). */
export const openTabRawIdsBridge = (ctx: ScenarioContext) =>
  ctx.js<Array<string>>(`window.__harness.openTabIdsRaw().map(t => t.id)`)

export const activeTabId = (ctx: ScenarioContext) =>
  ctx.js<string>(`window.__harness.activeTabId()`)

export const activeTabType = (ctx: ScenarioContext) =>
  ctx.js<string>(`window.__harness.activeTabType()`)

export const openProjectTabVia = (ctx: ScenarioContext, project: { projectId: string; name: string }) =>
  ctx.js<boolean>(`window.__harness.openProjectTab(${JSON.stringify(project)})`)

export const openSkillsView = (ctx: ScenarioContext) =>
  ctx.js<boolean>(`window.__harness.openSkillsView()`)

export const openPromptsView = (ctx: ScenarioContext) =>
  ctx.js<boolean>(`window.__harness.openPromptsView()`)

export const openGlobalSettingsVia = (ctx: ScenarioContext, subpage?: string | null, intent?: 'open' | 'toggle') =>
  ctx.js<boolean>(`window.__harness.openGlobalSettings(${JSON.stringify(subpage ?? null)}, ${JSON.stringify(intent ?? 'open')})`)

/** Dispatch a keyboard chord on the host window (the registry's capture
 * listener and TabShell's bubble listener both receive it). Blur first so no
 * editable target swallows the shell's non-⌘W shortcuts. The `code` field is
 * set from the key: the registry's matchesHotkey matches SPECIAL keys (`,` `[`
 * `]` `.` Escape …) by their PHYSICAL code, so a code-less synthetic event
 * never fires those bindings. */
export const pressChord = async (ctx: ScenarioContext, spec: { key: string; meta?: boolean; ctrl?: boolean; shift?: boolean; alt?: boolean }) => {
  await ctx.js<boolean>(`window.__harness.blurActive()`)
  return ctx.js<boolean>(`window.__harness.pressKey(${JSON.stringify(spec)})`)
}

export const pressEscape = (ctx: ScenarioContext) =>
  ctx.js<boolean>(`window.__harness.pressEscape()`)

/** Dismiss any open Radix menu/popover: Escape + a real-shape pointer-down
 * OUTSIDE every layer (the Radix dismissable path), then report whether any
 * [role="menu"] content survived. */
export const dismissMenus = (ctx: ScenarioContext) =>
  ctx.js<boolean>(`window.__harness.dismissMenus()`)

export const menuOpenCount = (ctx: ScenarioContext) =>
  ctx.js<number>(`document.querySelectorAll('[role="menu"]').length`)

/** In-page watch: the selector must stay ABSENT for the whole window. Runs
 * as ONE executeJavaScript with an internal poll loop — immune to the
 * main-side per-poll rejection swallowing that made long-horizon
 * waitForGone calls time out against a healthy page. Answers sawGhost. */
export const watchGone = async (ctx: ScenarioContext, selector: string, ms = 10000): Promise<boolean> => {
  const result = await ctx.js<{ sawGhost: boolean }>(`window.__harness.ghostWatch(${JSON.stringify(selector)}, ${ms})`)
  return result.sawGhost === false
}

// ── probe composites ───────────────────────────────────────────────────────

/** The TopBar strip tabs (div[data-testid] with data-tab-id/type/active). */
export const stripTabs = (ctx: ScenarioContext) =>
  ctx.js<Array<StripTabProbe>>(`(() => {
    const bar = document.querySelector('[data-testid="app-topbar"]')
    if (!bar) return []
    return Array.from(bar.querySelectorAll('div[data-tab-id]')).map(div => ({
      id: div.getAttribute('data-tab-id') ?? '',
      type: div.getAttribute('data-tab-type') ?? '',
      active: div.getAttribute('data-active') === 'true',
      title: (div.textContent ?? '').trim(),
      closeable: Boolean(div.querySelector('button')),
    }))
  })()`)

/** The TopBar truth: bar presence/geometry + the resident controls. */
export const topbarProbe = (ctx: ScenarioContext) =>
  ctx.js<{ present: boolean; width: number; height: number; homeTab: boolean; notifications: boolean; account: boolean }>(`(() => {
    const bar = document.querySelector('[data-testid="app-topbar"]')
    const r = bar ? bar.getBoundingClientRect() : null
    return {
      present: Boolean(bar),
      width: r ? Math.round(r.width) : 0,
      height: r ? Math.round(r.height) : 0,
      homeTab: Boolean(document.querySelector('[data-testid="topbar-home-tab"]')),
      notifications: Boolean(document.querySelector('[data-testid="topbar-notifications"]')),
      account: Boolean(document.querySelector('[data-testid="topbar-account"]')),
    }
  })()`)

/** A Radix dropdown menu content (portal) — any open menu with items. */
export const menuOpen = (ctx: ScenarioContext) =>
  ctx.js<boolean>(`Boolean(document.querySelector('[role="menu"]'))`)

export const menuItems = (ctx: ScenarioContext) =>
  ctx.js<Array<{ testid: string | null; text: string }>>(`(() => {
    const menus = Array.from(document.querySelectorAll('[role="menu"]'))
    return menus.flatMap(m => Array.from(m.querySelectorAll('[data-testid], [role="menuitem"]')).map(el => ({
      testid: el.getAttribute('data-testid'),
      text: (el.textContent ?? '').trim(),
    })))
  })()`)

/** The settings tab model + surface facts in one probe. */
export const settingsProbe = (ctx: ScenarioContext) =>
  ctx.js<{ tabOpen: boolean; active: boolean; surface: boolean; subpage: string; lastNonSettings: string }>(`(() => {
    const div = document.querySelector('[data-tab-id="settings"]')
    return {
      tabOpen: Boolean(div),
      active: div ? div.getAttribute('data-active') === 'true' : false,
      surface: Boolean(document.querySelector('[data-testid="settings-tab-surface"]')),
      subpage: window.__harness.settingsSubpage(),
      lastNonSettings: window.__harness.lastNonSettingsTabId(),
    }
  })()`)

/** Click a settings navigator row by its subpage id. */
export const clickSettingsRow = (ctx: ScenarioContext, subpage: string) =>
  ctx.js<boolean>(`window.__harness.click('[data-testid="settings-item-${subpage}"]')`)

/** The right-pane suspension truth: production atoms + the DOM pane face. */
export const rightPaneProbe = (ctx: ScenarioContext) =>
  ctx.js<{
    suspended: boolean
    folded: boolean
    surfaceHiddenSource: boolean
    overlaySource: boolean
    panePresent: boolean
    paneWidth: number
    paneVisibility: string
  }>(`(() => {
    const pane = document.querySelector('[data-right-sidebar-pane="true"]')
    const r = pane ? pane.getBoundingClientRect() : null
    return {
      suspended: window.__harness.rightPaneSuspended(),
      folded: window.__harness.rightPaneSurfaceFolded(),
      surfaceHiddenSource: window.__harness.rightPaneSurfaceHiddenSource(),
      overlaySource: window.__harness.rightPaneOverlaySource(),
      panePresent: Boolean(pane),
      paneWidth: r ? Math.round(r.width) : 0,
      paneVisibility: pane ? window.getComputedStyle(pane).visibility : 'absent',
    }
  })()`)

/** The ClientPage route stack face. */
export const clientPageProbe = (ctx: ScenarioContext) =>
  ctx.js<{ route: { kind: string; circleId?: string } | null; canGoBack: boolean }>(`(() => {
    const route = window.__harness.clientPageRoute()
    return {
      route: route ? { kind: route.kind, ...(route.kind === 'circle-detail' ? { circleId: route.circleId } : {}) } : null,
      canGoBack: window.__harness.clientPageCanGoBack(),
    }
  })()`)

/** Open-or-focus the fixture project tab and wait until it is active. */
export async function ensureProjectTab(ctx: ScenarioContext): Promise<string> {
  const tabs = await openTabs(ctx)
  const existing = tabs.find(t => t.type === 'project' && t.id === PROJECT_TAB_ID)
  if (existing) {
    if ((await activeTabId(ctx)) !== PROJECT_TAB_ID) await activateTab(ctx, PROJECT_TAB_ID)
  } else {
    await openProjectTabVia(ctx, { projectId: PROJECT_ID, name: PROJECT_NAME })
  }
  await ctx.until(async () => (await activeTabId(ctx)) === PROJECT_TAB_ID)
  await waitFor(ctx, '[data-testid="project-tab-sidebar-header"]')
  return PROJECT_TAB_ID
}

/** Open the settings tab through the account menu's 设置 entry (NAV-01's
 * production path). Returns false when the menu path was not clickable. */
export async function openSettingsViaAccountMenu(ctx: ScenarioContext): Promise<boolean> {
  await domClick(ctx, '[data-testid="topbar-account"]')
  await ctx.until(async () => menuOpen(ctx))
  const clicked = await domClick(ctx, '[data-testid="topbar-account-settings"]')
  await ctx.until(async () => (await settingsProbe(ctx)).active)
  await pressEscape(ctx)
  await ctx.until(async () => !menuOpen(ctx))
  return clicked
}
