/**
 * POO-265 U4a — browser area renderer new components, isolated happy-dom
 * interaction coverage:
 * - BrowserAreaTabStrip: render/activate, ＋ / × (with neighbor focus) /
 *   popout / collapse, the MEASURED width behavior (r2 R4/R5/R6: three fold
 *   levels labeled → truncated → icon-only; overflow capacity = the measured
 *   row width, no reserve; the overflow window always contains the ACTIVE
 *   tab), keyboard paths (arrows activate, Enter / Space on tab and ×, badge
 *   menu opens from the keyboard), optimistic drag reorder (broadcasts cannot
 *   snap back mid-drag, a moved drag suppresses the ensuing REAL click only —
 *   r2 R7 — a rejected moveTab rolls back, r2 R5 window drags map back to
 *   full-list indices), the 「助手」 badge contract (engaged only; operating
 *   vs taken_over menus; r2 R2: icon-only tabs carry the compact dot), r2 R1
 *   (icon tabs render NO × — a body click activates, never closes), r2 R3
 *   (broadcast removals hand focus to the neighbor) and the operating spin +
 *   flash marks.
 * - computeStripLayout / computeDropIndex / reorderIds /
 *   mapRenderedDropIndexToFull direct cases.
 * - BrowserAreaChrome: graying scoped to the assistant tab (M3).
 * - BrowserAreaContent: the operating ring only on the assistant tab (M3).
 * - BrowserAreaEntry: the three Spec D5 states; the accessible name stays the
 *   action while the operating state rides as aria-describedby text (m7, r2 R8).
 * - BrowserAreaNavRow: graying REALLY blocks the nav keys, the pick button is
 *   wired (default arm/cancel path + caller callback), scheme completion and
 *   the POO-267 rejection, and the m2 final-url backfill.
 * - BrowserFindBar / FileTabContent minimal contracts.
 *
 * Real browser-area atoms run on a real jotai provider store; only
 * react-i18next / sonner / electronAPI are stubbed. Run per-file:
 * `bun test ./apps/electron/src/renderer/components/browser/__tests__/BrowserAreaTabStrip.interaction.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { useState } from 'react'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

if (typeof (globalThis as any).ResizeObserver === 'undefined') {
  ;(globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

// Immediate frames so useRovingTabIndex's focus moves are observable.
;(globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
  cb(0)
  return 0
}
;(globalThis as any).cancelAnimationFrame = () => {}

const stubT = (key: string, opts?: Record<string, unknown>) => {
  if (opts && typeof opts.title === 'string') return `Close ${opts.title}`
  if (opts && typeof opts.protocol === 'string') return `${key} ${opts.protocol}`
  if (opts && 'count' in (opts ?? {})) return `${(opts as any).active}/${(opts as any).count}`
  return key
}

mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  // BrowserControls (@polo-ai/ui) may import Trans
  Trans: ({ children }: any) => children ?? null,
}))

// U8b: FileTabContent reads the theme through useOptionalTheme; the real
// ThemeContext module evaluates a Vite-only import.meta.glob — an absent
// provider (undefined → light) is exactly the degraded contract under test.
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => { throw new Error('useTheme must be used within a ThemeProvider') },
}))

// The @polo-ai/ui BARREL evaluates a Vite-only pdfjs worker import that bun
// cannot load — replace the barrel while keeping the REAL component
// implementations (same behavior, loaded by file path, not the barrel).
mock.module('@polo-ai/ui', () => {
  const uiRoot = new URL('../../../../../../../packages/ui/src/components/ui/', import.meta.url).pathname
  const { BrowserControls } = require(`${uiRoot}BrowserControls.tsx`)
  const { SimpleDropdown, SimpleDropdownItem } = require(`${uiRoot}SimpleDropdown.tsx`)
  // POO-585 U10: the nav row (rendered through this file's NavRow/Chrome
  // cases) consumes the viewer chrome infra — the REAL registry/portal module
  // by file path (pure react/react-dom).
  const viewerChrome = require(`${new URL('../../../../../../../packages/ui/src/components/overlay/', import.meta.url).pathname}viewer-chrome.tsx`)
  const { createElement } = require('react')
  // U1 review P1-1: the pick button's armed/idle copy is asserted through the
  // REAL radix tooltip (role="tooltip") — load the trio by path like
  // BrowserControls above (the barrel itself still evaluates a Vite-only
  // pdfjs import bun cannot load). The bare HeaderIconButtons mounted
  // elsewhere in this file keep working because each Root auto-wraps its own
  // Provider — and that auto-wrapped Provider sits INSIDE the Root, i.e.
  // always NEAREST to the tooltip: an explicit <TooltipProvider> around a
  // test's tree never overrides the auto-wrap's delayDuration={0}.
  const uiComponentsRoot = uiRoot.replace(/ui\/$/, '')
  const realTooltip = require(`${uiComponentsRoot}tooltip.tsx`)
  const TooltipProvider = realTooltip.TooltipProvider
  const TooltipTrigger = realTooltip.TooltipTrigger
  const TooltipContent = realTooltip.TooltipContent
  const Tooltip = ({ children }: any) => createElement(
    TooltipProvider,
    { delayDuration: 0 },
    createElement(realTooltip.Tooltip, null, children ?? null),
  )
  // U8b: the file tab's built-in viewer consumes the preview components and
  // classifyFile — passthrough stubs make the rendered surface observable.
  // The menu / fallback OS actions ride the platform actions (usePlatform).
  const CodeBlock = ({ code }: any) => createElement('pre', null, code ?? '')
  const FullscreenOverlayBaseHeader = ({ filePath }: any) => createElement('div', null, filePath ?? '')
  const CodePreviewOverlay = ({ content }: any) => createElement('div', null, content ?? '')
  const ImagePreviewOverlay = () => createElement('div', null, 'IMAGE PREVIEW')
  const JSONPreviewOverlay = () => createElement('div', null, 'JSON PREVIEW')
  const PDFPreviewOverlay = () => createElement('div', null, 'PDF PREVIEW')
  // POO-449 (U5): the real FilePreviewPane imports these from '@polo-ai/ui'.
  const PdfPagedViewer = () => createElement('div', null, 'PDF PAGED')
  // POO-450 review (F1 补桩): the FilePreviewPane lazy faces import the busy
  // Spinner from the same barrel — link-time stub only (no assertion reads it).
  const Spinner = ({ className }: any) => createElement('div', { className }, '')
  const ViewerStateKeyProvider = ({ children }: any) => children ?? null
  const Markdown = ({ children }: any) => createElement('div', null, children ?? null)
  // POO-450 (U9): the real FilePreviewPane imports the shared
  // change-highlight helpers from '@polo-ai/ui' (this suite never marks text).
  const applyChangeHighlights = () => {}
  const clearChangeHighlights = () => {}
  const ensureFileEditorHighlightStyles = () => {}
  const findTextRange = () => null
  const revealTextRange = () => {}
  // POO-450 review R6: FilePreviewPane's lazy-face boundary reports through
  // lib/error-reporting, which imports these two chunk helpers from the same
  // barrel — link-time stubs only (no report fires in this suite).
  const loadChunkWithFreshUrl = (loader: () => Promise<unknown>) => loader()
  const pickChunkExport = (module: Record<string, unknown>, name: string) => module[name]
  const classifyFile = (path: string) =>
    path.endsWith('.zip')
      ? { canPreview: false, type: null }
      : path.endsWith('.png')
        ? { canPreview: true, type: 'image' }
        : { canPreview: true, type: 'text' }
  const usePlatform = () => ({
    onOpenFileExternal: (path: string) => { platformActionCalls.push({ action: 'openFileExternal', path }) },
    onRevealInFinder: (path: string) => { platformActionCalls.push({ action: 'revealInFinder', path }) },
  })
  // POO-321 复查 (P2-6): FileTabContent → OfficeDocumentView imports these
  // two office components from the same barrel — without the named exports
  // the whole suite died at link time (`Export named 'OfficeTextVersion'
  // not found`) since ecc274eb8. Passthroughs: the office dispatch itself is
  // covered by the REALDOC/OFFICE harness; here only the import must resolve.
  const OfficePreview = ({ children }: any) => createElement('div', null, children ?? null)
  const OfficeTextVersion = ({ children }: any) => createElement('div', null, children ?? null)
  // POO-368 rule 10: FileTabContent's project-file interception imports the
  // POO-304 type table from the same barrel — link-time stub only (the local
  // .zip tab here still rides the classifier's own answer; no project file
  // tab is mounted in this suite).
  const isPreviewableFileName = () => true
  // POO-449 (U10): FileTabContent's graph name-imports this from the barrel.
  const legacyOfficeKind = () => null
  return { BrowserControls, SimpleDropdown, SimpleDropdownItem, ...viewerChrome, Tooltip, TooltipTrigger, TooltipContent, TooltipProvider, CodeBlock, FullscreenOverlayBaseHeader, CodePreviewOverlay, ImagePreviewOverlay, JSONPreviewOverlay, PDFPreviewOverlay, PdfPagedViewer, Spinner, ViewerStateKeyProvider, Markdown, OfficePreview, OfficeTextVersion, classifyFile, isPreviewableFileName, legacyOfficeKind, usePlatform, applyChangeHighlights, clearChangeHighlights, ensureFileEditorHighlightStyles, findTextRange, revealTextRange, loadChunkWithFreshUrl, pickChunkExport }
})

const toastCalls: Record<string, string | undefined> = {}
mock.module('sonner', () => ({
  toast: {
    error: (message: string) => { toastCalls.error = message },
    success: (message: string) => { toastCalls.success = message },
    info: (message: string) => { toastCalls.info = message },
    warning: (message: string) => { toastCalls.warning = message },
  },
}))

import type { BrowserAreaInfo, BrowserAreaTabInfo } from '../../../../shared/types'

function makeTab(id: string, overrides?: Partial<BrowserAreaInfo['tabs'][number]>): BrowserAreaInfo['tabs'][number] {
  return { id, kind: 'web', role: 'user', title: `Tab ${id}`, url: `https://example.com/${id}`, ...overrides }
}

function makeArea(tabs: BrowserAreaInfo['tabs'], overrides?: Partial<BrowserAreaInfo>): BrowserAreaInfo {
  return {
    workspaceId: 'ws-a',
    remoteWorkspaceId: null,
    sessionId: 'sess-1',
    tabs,
    activeTabId: tabs[0]?.id ?? null,
    collapsed: false,
    recentlyClosed: [],
    popout: null,
    ...overrides,
  }
}

// --- electronAPI stub (browserPane + the U8b file bridges; browserArea absent is fine here) ------

const paneCalls: Array<{ name: string; args: unknown[] }> = []
// U8b: the file menu / fallback OS actions ride the platform actions (usePlatform).
const platformActionCalls: Array<{ action: string; path: string }> = []

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    browserPane: {
      navigate: async (...args: unknown[]) => {
        paneCalls.push({ name: 'navigate', args })
        if ((globalThis as any).__navigateReject) throw new Error((globalThis as any).__navigateReject)
        return { url: (globalThis as any).__navigateResult ?? String(args[1]), title: '' }
      },
      goBack: async (...args: unknown[]) => { paneCalls.push({ name: 'goBack', args }) },
      goForward: async (...args: unknown[]) => { paneCalls.push({ name: 'goForward', args }) },
      reload: async (...args: unknown[]) => { paneCalls.push({ name: 'reload', args }) },
      stop: async (...args: unknown[]) => { paneCalls.push({ name: 'stop', args }) },
      setElementPicking: async (...args: unknown[]) => { paneCalls.push({ name: 'setElementPicking', args }) },
      unembed: async (...args: unknown[]) => { paneCalls.push({ name: 'unembed', args }) },
      setEmbedBounds: async (...args: unknown[]) => { paneCalls.push({ name: 'setEmbedBounds', args }) },
      embed: async (...args: unknown[]) => { paneCalls.push({ name: 'embed', args }) },
    },
    // U8b: the file tab menu / built-in viewer bridges (top-level electronAPI).
    openFile: async (...args: unknown[]) => { paneCalls.push({ name: 'openFile', args }) },
    showInFolder: async (...args: unknown[]) => { paneCalls.push({ name: 'showInFolder', args }) },
    readFile: async (path: string) => {
      paneCalls.push({ name: 'readFile', args: [path] })
      return (globalThis as any).__readFileResult ?? 'SRC CONTENT'
    },
  },
})

const { render, cleanup, screen, fireEvent, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { Provider, createStore, useAtomValue, getDefaultStore } = await import('jotai')
const { browserAreaMirrorsAtom, areaKey, displayTabs, makeAgentControl, upsertAreaInfo } = await import('@/atoms/browser-area')
const { activeElementPickingAtom } = await import('@/atoms/sidebar-browser')
const { BrowserAreaTabStrip, computeStripLayout, computeDropIndex, reorderIds, mapRenderedDropIndexToFull, TAB_ICON_MIN, TAB_STRIP_GAP, TAB_TRUNCATED_MIN } = await import('../BrowserAreaTabStrip')
const { TooltipProvider } = await import('@polo-ai/ui')
const { BROWSER_AREA_ROW_BASE_CLASSNAME, BROWSER_AREA_TRAILING_ICON_CLASSNAME } = await import('../browser-area-row-geometry')
const { BrowserAreaEntry, deriveEntryState } = await import('../BrowserAreaEntry')
const { BrowserAreaNavRow } = await import('../BrowserAreaNavRow')
const { BrowserAreaChrome } = await import('../BrowserAreaChrome')
const { BrowserAreaContent } = await import('../BrowserAreaContent')
const { BrowserFindBar } = await import('../BrowserFindBar')
const { FileTabContent } = await import('../FileTabContent')

const AREA_KEY = areaKey('ws-a', 'sess-1')

beforeEach(() => {
  paneCalls.length = 0
  platformActionCalls.length = 0
  ;(globalThis as any).__navigateReject = undefined
  ;(globalThis as any).__navigateResult = undefined
  getDefaultStore().set(activeElementPickingAtom, null)
})

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

// --- harness -------------------------------------------------------------------

type StripOverrides = Partial<Parameters<typeof BrowserAreaTabStrip>[0]>

const rectOf = (width: number, left = 0) => ({ x: left, y: 0, left, top: 0, right: left + width, bottom: 36, width, height: 36, toJSON: () => ({}) }) as DOMRect

/** Mock the row + every rendered tab's measured width, then flush a re-render. */
function injectMeasurements(store: ReturnType<typeof createStore>, rowWidth: number, tabWidths: Record<string, number>) {
  const row = document.querySelector('[data-testid="browser-area-tab-row"]') as HTMLElement
  row.getBoundingClientRect = () => rectOf(rowWidth)
  for (const [id, width] of Object.entries(tabWidths)) {
    const el = document.querySelector(`[data-testid="browser-area-tab-${id}"]`) as HTMLElement | null
    if (el) el.getBoundingClientRect = () => rectOf(width)
  }
  // Re-render so the measure pass runs against the injected geometry (the
  // mirror info itself is untouched).
  act(() => {
    store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), store.get(browserAreaMirrorsAtom).get(AREA_KEY)!.info))
  })
}

/** Production-like host: the visible tab order comes from displayTabs(mirror); activating a tab moves the mirror's activeTabId (the RPC + broadcast cycle). */
function mountStrip(store: ReturnType<typeof createStore>, overrides: StripOverrides = {}, tabs?: BrowserAreaInfo['tabs']) {
  const seed = tabs ?? [makeTab('t1'), makeTab('t2'), makeTab('t3')]
  if (!store.get(browserAreaMirrorsAtom).has(AREA_KEY)) {
    store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), makeArea(seed)))
  }
  const activate = (tabId: string) => {
    overrides.onActivateTab?.(tabId)
    const info = store.get(browserAreaMirrorsAtom).get(AREA_KEY)?.info
    if (info) store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), { ...info, activeTabId: tabId }))
  }

  function Host() {
    const mirror = useAtomValue(browserAreaMirrorsAtom).get(AREA_KEY) ?? null
    return createElement(BrowserAreaTabStrip, {
      ...overrides,
      tabs: displayTabs(mirror),
      activeTabId: mirror?.info.activeTabId ?? null,
      sessionId: 'sess-1',
      areaKey: AREA_KEY,
      agentControl: overrides.agentControl ?? { ...makeAgentControl(), supported: true },
      // activation ALWAYS moves the mirror (production: RPC + broadcast); the
      // override recorder runs inside `activate`
      onActivateTab: activate,
      onCloseTab: overrides.onCloseTab ?? (() => {}),
      onOpenNewTab: overrides.onOpenNewTab ?? (() => {}),
      onPopOut: overrides.onPopOut ?? (() => {}),
      onCollapse: overrides.onCollapse ?? (() => {}),
      onMoveTab: overrides.onMoveTab ?? (() => {}),
      onTakeOver: overrides.onTakeOver ?? (() => {}),
      onHandBack: overrides.onHandBack ?? (() => {}),
      onStopAgent: overrides.onStopAgent ?? (() => {}),
    })
  }
  render(createElement(Provider, { store }, createElement(Host)))
  return store
}

/** The strip's DIRECT <button> children, aria-labels in DOM order — the
 * row-end actions (＋ / 弹出 / 收起 / 放回主窗口). U1 review P2-4: a whole-list
 * assertion catches an extra, missing OR reordered row-end button that
 * per-button queries would let slip. */
function stripDirectButtonLabels(): string[] {
  const strip = screen.getByTestId('browser-area-tab-strip')
  return Array.from(strip.children)
    .filter((el) => el.tagName === 'BUTTON')
    .map((el) => el.getAttribute('aria-label') ?? '')
}

describe('BrowserAreaTabStrip (POO-265 U4a)', () => {
  it('renders tablist/tab roles with aria-selected and fires activate / ＋ / × / popout / collapse', () => {
    const calls: string[] = []
    mountStrip(createStore(), {
      onActivateTab: (id) => calls.push(`activate:${id}`),
      onCloseTab: (id) => calls.push(`close:${id}`),
      onOpenNewTab: () => calls.push('new'),
      onPopOut: () => calls.push('popout'),
      onCollapse: () => calls.push('collapse'),
    })

    const tablist = screen.getByRole('tablist', { name: 'browserArea.tabStrip.label' })
    expect(tablist.getAttribute('aria-orientation')).toBe('horizontal')

    const tabs = screen.getAllByRole('tab')
    expect(tabs).toHaveLength(3)
    expect(tabs[0].getAttribute('aria-selected')).toBe('true')
    expect(tabs[1].getAttribute('aria-selected')).toBe('false')

    fireEvent.click(screen.getByRole('tab', { name: 'Tab t2' }))
    expect(calls).toContain('activate:t2')

    fireEvent.click(screen.getByRole('button', { name: 'browserArea.tabStrip.newTab' }))
    expect(calls).toContain('new')

    // the × readable name carries the tab title
    fireEvent.click(screen.getByRole('button', { name: 'Close Tab t3' }))
    expect(calls).toContain('close:t3')

    // m3: the popout button owns its own key (the old browserPane.sidebar.detach
    // key was removed in U9 — the button never used it after the rewrite)
    fireEvent.click(screen.getByRole('button', { name: 'browserArea.tabStrip.popOut' }))
    expect(calls).toContain('popout')

    fireEvent.click(screen.getByRole('button', { name: 'browserArea.tabStrip.collapse' }))
    expect(calls).toContain('collapse')
  })

  it('arrows move focus AND activate the tab (browser convention, Plan 「方向键切换」)', () => {
    const calls: string[] = []
    mountStrip(createStore(), { onActivateTab: (id) => calls.push(id) })
    const tabs = screen.getAllByRole('tab')
    expect(tabs[0].tabIndex).toBe(0)
    expect(tabs[1].tabIndex).toBe(-1)

    tabs[0].focus()
    fireEvent.keyDown(tabs[0], { key: 'ArrowRight' })

    const tabsAfter = screen.getAllByRole('tab')
    expect(document.activeElement?.getAttribute('data-tab-id')).toBe('t2')
    expect(tabsAfter[1].tabIndex).toBe(0)
    // focus move = activation (r1 M1-①)
    expect(tabsAfter[1].getAttribute('aria-selected')).toBe('true')
    expect(tabsAfter[0].getAttribute('aria-selected')).toBe('false')
    expect(calls).toEqual(['t2'])

    // Enter / Space on the focused tab activates too
    calls.length = 0
    fireEvent.keyDown(tabsAfter[1], { key: 'Enter' })
    expect(calls).toEqual(['t2'])
    fireEvent.keyDown(tabsAfter[1], { key: ' ' })
    expect(calls).toEqual(['t2', 't2'])

    // Home / End jump and activate
    calls.length = 0
    fireEvent.keyDown(tabsAfter[1], { key: 'End' })
    expect(document.activeElement?.getAttribute('data-tab-id')).toBe('t3')
    expect(calls).toEqual(['t3'])
  })

  it('× is its own keyboard target: Enter / Space close via the native click and focus moves to the neighbor', () => {
    const calls: string[] = []
    mountStrip(createStore(), {
      onActivateTab: (id) => calls.push(`activate:${id}`),
      onCloseTab: (id) => calls.push(`close:${id}`),
    })

    const closeT1 = screen.getByRole('button', { name: 'Close Tab t1' })
    closeT1.focus()
    // the keydown must NOT be intercepted (no preventDefault → the native
    // click that Enter produces on a button really fires, r1 M1-②)
    expect(fireEvent.keyDown(closeT1, { key: 'Enter' })).toBe(true)
    fireEvent.click(closeT1) // the native click Enter produces
    expect(calls).toEqual(['close:t1']) // NOT activate:t1
    // focus landed on the neighbor (t2 — the tab after the closed one)
    expect(document.activeElement?.getAttribute('data-tab-id')).toBe('t2')

    // Space closes too
    const closeT2 = screen.getByRole('button', { name: 'Close Tab t2' })
    closeT2.focus()
    expect(fireEvent.keyDown(closeT2, { key: ' ' })).toBe(true)
    fireEvent.click(closeT2)
    expect(calls).toEqual(['close:t1', 'close:t2'])
  })

  it('at a 240px pane (tab row ≈144px) with 5 tabs: all five render icon-only, none clipped, no 「∨」', () => {
    const calls: string[] = []
    const store = mountStrip(createStore(), { onActivateTab: (id) => calls.push(id) }, [makeTab('t1'), makeTab('t2'), makeTab('t3')])
    act(() => {
      store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), makeArea([
        makeTab('t1'), makeTab('t2'), makeTab('t3'), makeTab('t4'), makeTab('t5'),
      ], { activeTabId: 't1' })))
    })
    // Injected measurements (U4a r1 M5): row 144px (a 240px pane net of the
    // row-end actions), labeled tabs ~110px wide each.
    injectMeasurements(store, 144, { t1: 110, t2: 110, t3: 110, t4: 110, t5: 110 })

    // 5 icon-only tabs: 5×18 + 4×4 = 106 ≤ 144 — everything fits, nothing in 「∨」
    const tabs = screen.getAllByRole('tab')
    expect(tabs).toHaveLength(5)
    for (const tab of tabs) expect(tab.textContent).not.toContain('Tab t')
    expect(screen.queryByRole('button', { name: 'browserArea.tabStrip.overflow' })).toBeNull()

    // titles hide; the tooltip keeps the name; activating still works — over
    // the REAL pointer path at the tab's center coordinates (r2 R10; happy-dom
    // cannot hit-test mocked rects with elementFromPoint — probed, returns
    // null — so the coordinates ride on the pointer/click chain). r2 R1: the
    // icon tab renders NO ×, so nothing at those coordinates can close.
    expect(screen.queryByRole('button', { name: 'Close Tab t4' })).toBeNull()
    const t4 = screen.getByTestId('browser-area-tab-t4')
    expect(t4.getAttribute('title')).toBe('Tab t4')
    const rect = t4.getBoundingClientRect()
    const at = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, button: 0, detail: 1 }
    fireEvent.pointerDown(t4, at)
    fireEvent.pointerUp(t4, at)
    fireEvent.click(t4, at)
    expect(calls).toEqual(['t4'])
  })

  it('when even the icon row does not fit, the rest moves into 「∨」 and stays activatable', () => {
    const calls: string[] = []
    const store = createStore()
    mountStrip(store, { onActivateTab: (id) => calls.push(id) }, [makeTab('t1')])
    const twelve = Array.from({ length: 12 }, (_, i) => makeTab(`t${i + 1}`))
    act(() => {
      store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), makeArea(twelve, { activeTabId: 't1' })))
    })
    injectMeasurements(store, 144, Object.fromEntries(twelve.map((t) => [t.id, 110])))

    // r2 R4: the injected 144px is what the row MEASURES with the 「∨」 already
    // mounted (the button renders outside the measured row and the flex row
    // shrinks when it mounts) — no extra reserve: floor((144 + 4) / 22) = 6
    // visible, 6 in 「∨」 (6 icon tabs really render in 144px: 6×18 + 5×4 = 128)
    expect(screen.getAllByRole('tab')).toHaveLength(6)
    const overflow = screen.getByRole('button', { name: 'browserArea.tabStrip.overflow' })
    expect(overflow.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(overflow)
    expect(overflow.getAttribute('aria-expanded')).toBe('true')

    expect(screen.getAllByText('Tab t7').length).toBeGreaterThan(0)
    fireEvent.click(screen.getAllByText('Tab t7')[0])
    expect(calls).toEqual(['t7'])
    // the menu item closed the menu
    expect(overflow.getAttribute('aria-expanded')).toBe('false')
  })

  it('r2 R1: icon-only tabs have NO × — clicking the tab body activates, never closes', () => {
    const calls: string[] = []
    const store = mountStrip(createStore(), {
      onActivateTab: (id) => calls.push(`activate:${id}`),
      onCloseTab: (id) => calls.push(`close:${id}`),
    }, [makeTab('t1'), makeTab('t2')])
    // two icon tabs (2×18 + 4 = 40) fit a 40px row; labeled (2×110 + 4) does not
    injectMeasurements(store, 40, { t1: 110, t2: 110 })

    expect(screen.getAllByRole('tab')).toHaveLength(2)
    for (const tab of screen.getAllByRole('tab')) expect(tab.textContent).not.toContain('Tab ')
    // r2 R1: no close button exists in icon mode — the old floating × was 16px
    // over an 18px tab and turned every click into a close
    expect(screen.queryByRole('button', { name: 'Close Tab t1' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Close Tab t2' })).toBeNull()

    // a real-pointer click at the tab's center coordinates activates the tab
    // and never reaches a close affordance
    const t2 = screen.getByTestId('browser-area-tab-t2')
    const rect = t2.getBoundingClientRect()
    const at = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, button: 0, detail: 1 }
    fireEvent.pointerDown(t2, at)
    fireEvent.pointerUp(t2, at)
    fireEvent.click(t2, at)
    expect(calls).toEqual(['activate:t2'])
    expect(calls.some((c) => c.startsWith('close:'))).toBe(false)
  })

  it('r2 R3: a broadcast removal (the × path never ran) hands focus to the neighbor tab', () => {
    const store = mountStrip(createStore(), {}, [makeTab('t1'), makeTab('t2'), makeTab('t3')])
    screen.getAllByRole('tab')[1].focus()
    expect(document.activeElement?.getAttribute('data-tab-id')).toBe('t2')

    // the mirror broadcast removes t2 — no ×, no closeTabWithFocus
    act(() => {
      store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), makeArea([makeTab('t1'), makeTab('t3')])))
    })
    // the tab that took t2's slot (the right neighbor) holds focus, not BODY
    expect(document.activeElement?.getAttribute('data-tab-id')).toBe('t3')
    expect(document.activeElement).not.toBe(document.body)
  })

  it('r2 R3: removing the LAST tab lands focus on the left neighbor', () => {
    const store = mountStrip(createStore(), {}, [makeTab('t1'), makeTab('t2'), makeTab('t3')])
    screen.getAllByRole('tab')[2].focus()

    act(() => {
      store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), makeArea([makeTab('t1'), makeTab('t2')])))
    })
    expect(document.activeElement?.getAttribute('data-tab-id')).toBe('t2')
  })

  it('r2 R5: an active tab that would overflow stays rendered — the window slides, drags map back to full indices', async () => {
    const moveCalls: Array<[string, number]> = []
    const twelve = Array.from({ length: 12 }, (_, i) => makeTab(`t${i + 1}`))
    const store = mountStrip(createStore(), { onMoveTab: (id, idx) => { moveCalls.push([id, idx]) } }, twelve)
    injectMeasurements(store, 144, Object.fromEntries(twelve.map((t) => [t.id, 110])))

    // capacity 6; the active tab t12 sits in 「∨」
    expect(screen.queryByRole('tab', { name: 'Tab t12' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'browserArea.tabStrip.overflow' }))
    fireEvent.click(screen.getAllByText('Tab t12')[0])

    // the rendered window slid to [t7..t12] with t12 active; ∨ holds t1..t6
    expect(screen.getAllByRole('tab')).toHaveLength(6)
    expect(screen.getByRole('tab', { name: 'Tab t12' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByTestId('browser-area-tab-t7')).toBeTruthy()
    expect(screen.queryByTestId('browser-area-tab-t1')).toBeNull()

    // drag t8 right past t10's midpoint: moveTab flies with the FULL-list index
    const byId = (id: string) => screen.getByTestId(`browser-area-tab-${id}`)
    const rects = (id: string, index: number) => {
      byId(id).getBoundingClientRect = () => ({ x: index * 24, y: 0, left: index * 24, top: 0, right: index * 24 + 24, bottom: 28, width: 24, height: 28, toJSON: () => ({}) } as DOMRect)
    }
    ;(['t7', 't8', 't9', 't10', 't11', 't12'] as const).forEach((id, i) => rects(id, i))

    fireEvent.pointerDown(byId('t8'), { button: 0, clientX: 36 })
    // rendered without t8: [t7 t9 t10 t11 t12] — 85 is past t10's midpoint → 3
    fireEvent.pointerMove(document, { clientX: 85 })
    fireEvent.pointerUp(document)
    // anchor t11 (full slot 10) minus the dragged-before adjustment → 9
    expect(moveCalls).toEqual([['t8', 9]])
  })

  it('r2 R6: the middle fold keeps truncated titles (480px/3-tab shape) instead of dropping them all', () => {
    const store = mountStrip(createStore(), {}, [makeTab('t1'), makeTab('t2'), makeTab('t3')])
    injectMeasurements(store, 384, { t1: 162, t2: 162, t3: 162 })

    // labeled 3×162 + 8 = 494 misses 384px, but the equal budget (384−8)/3 = 125
    // ≥ TAB_TRUNCATED_MIN keeps readable titles on every tab — no 「∨」
    const tabs = screen.getAllByRole('tab')
    expect(tabs).toHaveLength(3)
    for (const tab of tabs) expect(tab.textContent).toContain('Tab ')
    expect((tabs[0] as HTMLElement).style.width).toBe('125px')
    // the clipped title still gets its tooltip (any non-labeled mode)
    expect(tabs[0].getAttribute('title')).toBe('Tab t1')
    expect(screen.queryByRole('button', { name: 'browserArea.tabStrip.overflow' })).toBeNull()
  })

  it('a wide container renders titles and no overflow dropdown', () => {
    const store = createStore()
    mountStrip(store, {}, [makeTab('t1'), makeTab('t2'), makeTab('t3')])
    act(() => {
      store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), makeArea([makeTab('t1'), makeTab('t2'), makeTab('t3'), makeTab('t4'), makeTab('t5')])))
    })
    injectMeasurements(store, 800, { t1: 110, t2: 110, t3: 110, t4: 110, t5: 110 })
    expect(screen.getByText('Tab t4')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'browserArea.tabStrip.overflow' })).toBeNull()
  })

  it('optimistic drag: a broadcast mid-drag does not snap the row back; drop sends moveTab and the confirming broadcast settles the mirror', () => {
    const moveCalls: Array<[string, number]> = []
    const activateCalls: string[] = []
    const store = mountStrip(createStore(), {
      onMoveTab: (id, idx) => { moveCalls.push([id, idx]) },
      onActivateTab: (id) => activateCalls.push(id),
    })

    const byId = (id: string) => screen.getByTestId(`browser-area-tab-${id}`)
    const rects = (id: string, index: number) => {
      byId(id).getBoundingClientRect = () => ({ x: index * 100, y: 0, left: index * 100, top: 0, right: index * 100 + 100, bottom: 28, width: 100, height: 28, toJSON: () => ({}) } as DOMRect)
    }
    rects('t1', 0); rects('t2', 1); rects('t3', 2)

    // drag t1 rightwards: x=210 is past t2's middle (150) but before t3's
    // middle (250) → optimistic order [t2, t1, t3]
    fireEvent.pointerDown(byId('t1'), { button: 0, clientX: 50 })
    fireEvent.pointerMove(document, { clientX: 210 })

    // the optimistic order landed in the atoms + DOM
    let mirror = store.get(browserAreaMirrorsAtom).get(AREA_KEY)!
    expect(mirror.draggingTabId).toBe('t1')
    expect(displayTabs(mirror).map((t) => t.id)).toEqual(['t2', 't1', 't3'])
    const domIds = () => screen.getAllByRole('tab').map((el) => el.getAttribute('data-tab-id'))
    expect(domIds()).toEqual(['t2', 't1', 't3'])

    // A broadcast arrives MID-DRAG (e.g. another open): the mirror changes but
    // the visible order must NOT snap back.
    act(() => {
      store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), makeArea([
        makeTab('t4'), makeTab('t1'), makeTab('t2'), makeTab('t3'),
      ], { activeTabId: 't4' })))
    })
    mirror = store.get(browserAreaMirrorsAtom).get(AREA_KEY)!
    expect(mirror.info.tabs.map((t) => t.id)).toEqual(['t4', 't1', 't2', 't3'])
    expect(displayTabs(mirror).map((t) => t.id)).toEqual(['t2', 't1', 't3', 't4'])
    expect(domIds()).toEqual(['t2', 't1', 't3', 't4'])

    // drop: moveTab flies with the local-order index, order stays put
    fireEvent.pointerUp(document)
    expect(moveCalls).toEqual([['t1', 1]])
    expect(store.get(browserAreaMirrorsAtom).get(AREA_KEY)!.draggingTabId).toBeNull()
    expect(store.get(browserAreaMirrorsAtom).get(AREA_KEY)!.localTabOrder).toEqual(['t2', 't1', 't3'])
    expect(domIds()).toEqual(['t2', 't1', 't3', 't4'])

    // a REAL click (pointer detail ≥ 1) right after the moved drag must NOT
    // activate (r1 M6)
    fireEvent.click(byId('t1'), { detail: 1 })
    expect(activateCalls).toEqual([])

    // r2 R7: the drag residue must not swallow a PROGRAMMATIC click (detail 0)
    fireEvent.click(byId('t1'))
    expect(activateCalls).toEqual(['t1'])

    // Main's confirming broadcast arrives → mirror rules again
    act(() => {
      store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), makeArea([
        makeTab('t4'), makeTab('t2'), makeTab('t1'), makeTab('t3'),
      ], { activeTabId: 't4' })))
    })
    expect(store.get(browserAreaMirrorsAtom).get(AREA_KEY)!.localTabOrder).toBeNull()
    expect(domIds()).toEqual(['t4', 't2', 't1', 't3'])
  })

  it('a moved drag swallows the ensuing click in BOTH directions; a plain click still activates', () => {
    const calls: string[] = []
    const store = mountStrip(createStore(), { onActivateTab: (id) => calls.push(id), onMoveTab: () => {} })
    const byId = (id: string) => screen.getByTestId(`browser-area-tab-${id}`)
    const rects = (id: string, index: number) => {
      byId(id).getBoundingClientRect = () => ({ x: index * 100, y: 0, left: index * 100, top: 0, right: index * 100 + 100, bottom: 28, width: 100, height: 28, toJSON: () => ({}) } as DOMRect)
    }
    rects('t1', 0); rects('t2', 1); rects('t3', 2)

    // LEFTWARD (the r1 M6 repro): drag t3 left past t2's middle, release, click
    fireEvent.pointerDown(byId('t3'), { button: 0, clientX: 250 })
    fireEvent.pointerMove(document, { clientX: 90 })
    expect(displayTabs(store.get(browserAreaMirrorsAtom).get(AREA_KEY)).map((t) => t.id)).toEqual(['t1', 't3', 't2'])
    fireEvent.pointerUp(document)
    fireEvent.click(byId('t3'), { detail: 1 })
    expect(calls).toEqual([])

    // RIGHTWARD control: drag t1 right, release, click — still swallowed
    fireEvent.pointerDown(byId('t3'), { button: 0, clientX: 250 })
    fireEvent.pointerMove(document, { clientX: 410 })
    fireEvent.pointerUp(document)
    fireEvent.click(byId('t3'), { detail: 1 })
    expect(calls).toEqual([])

    // the next interaction (pointerdown resets the guard) clicks normally
    fireEvent.pointerDown(byId('t2'), { button: 0, clientX: 150 })
    fireEvent.pointerUp(document)
    fireEvent.click(byId('t2'))
    expect(calls).toEqual(['t2'])

    // plain click without any drag activates immediately
    fireEvent.click(byId('t3'))
    expect(calls).toEqual(['t2', 't3'])
  })

  it('a rejected moveTab (null result) rolls the optimistic order back (r1 m1)', async () => {
    const store = mountStrip(createStore(), { onMoveTab: () => Promise.resolve(null) })
    const byId = (id: string) => screen.getByTestId(`browser-area-tab-${id}`)
    const rects = (id: string, index: number) => {
      byId(id).getBoundingClientRect = () => ({ x: index * 100, y: 0, left: index * 100, top: 0, right: index * 100 + 100, bottom: 28, width: 100, height: 28, toJSON: () => ({}) } as DOMRect)
    }
    rects('t1', 0); rects('t2', 1); rects('t3', 2)

    fireEvent.pointerDown(byId('t1'), { button: 0, clientX: 50 })
    fireEvent.pointerMove(document, { clientX: 210 })
    expect(displayTabs(store.get(browserAreaMirrorsAtom).get(AREA_KEY)).map((t) => t.id)).toEqual(['t2', 't1', 't3'])
    fireEvent.pointerUp(document)
    await Promise.resolve()
    await Promise.resolve()

    const mirror = store.get(browserAreaMirrorsAtom).get(AREA_KEY)!
    expect(mirror.draggingTabId).toBeNull()
    expect(mirror.localTabOrder).toBeNull()
    expect(displayTabs(mirror).map((t) => t.id)).toEqual(['t1', 't2', 't3'])
  })

  it('a cancelled drag (pointercancel) reverts the local order instead of committing', () => {
    const moveCalls: Array<[string, number]> = []
    const store = mountStrip(createStore(), { onMoveTab: (id, idx) => { moveCalls.push([id, idx]) } })
    const byId = (id: string) => screen.getByTestId(`browser-area-tab-${id}`)
    byId('t1').getBoundingClientRect = () => ({ left: 0, width: 100 } as DOMRect)
    byId('t2').getBoundingClientRect = () => ({ left: 100, width: 100 } as DOMRect)
    byId('t3').getBoundingClientRect = () => ({ left: 200, width: 100 } as DOMRect)

    // past t3's middle → [t2, t3, t1], then cancel reverts
    fireEvent.pointerDown(byId('t1'), { button: 0, clientX: 50 })
    fireEvent.pointerMove(document, { clientX: 250 })
    expect(displayTabs(store.get(browserAreaMirrorsAtom).get(AREA_KEY)).map((t) => t.id)).toEqual(['t2', 't3', 't1'])
    document.dispatchEvent(new Event('pointercancel'))

    expect(moveCalls).toEqual([])
    const mirror = store.get(browserAreaMirrorsAtom).get(AREA_KEY)!
    expect(mirror.draggingTabId).toBeNull()
    expect(mirror.localTabOrder).toBeNull()
    expect(displayTabs(mirror).map((t) => t.id)).toEqual(['t1', 't2', 't3'])
  })

  describe('computeStripLayout / computeDropIndex / reorderIds (pure)', () => {
    const widths = (n: number, w = 110) => Array.from({ length: n }, (_, i) => ({ id: `t${i + 1}`, width: w }))

    it('everything fits → labeled, all visible, no overflow', () => {
      expect(computeStripLayout(widths(3), 800)).toEqual({ mode: 'labeled', visibleIds: ['t1', 't2', 't3'], overflowIds: [] })
      expect(computeStripLayout([], 240)).toEqual({ mode: 'labeled', visibleIds: [], overflowIds: [] })
      // A MEASURED zero-width row takes the narrowest (fixed-point) layout —
      // real-bug #1: "0 → everything fits" unmounted the 「∨」 and re-overflowed
      // into React #185. "Unmeasured" is the component's `null`, not a width.
      expect(computeStripLayout(widths(3), 0)).toEqual({ mode: 'icons', visibleIds: ['t1'], overflowIds: ['t2', 't3'] })
    })

    it('240px pane arithmetic: 5 tabs fit icon-only (5×18 + 16 ≤ 144), no overflow', () => {
      const layout = computeStripLayout(widths(5), 144)
      expect(layout.mode).toBe('icons')
      expect(layout.visibleIds).toEqual(['t1', 't2', 't3', 't4', 't5'])
      expect(layout.overflowIds).toEqual([])
    })

    it('labeled titles fit at a wide container even when icons would too', () => {
      const layout = computeStripLayout(widths(3, 160), 800)
      expect(layout.mode).toBe('labeled')
    })

    it('r2 R6 middle fold: budgets ≥ TAB_TRUNCATED_MIN keep (truncated) titles before icons', () => {
      // 480px pane ≈ 384px row, long (120px-capped) titles: labeled 3×162 + 8
      // = 494 misses, but the equal budget (384−8)/3 = 125 keeps readable titles
      const truncated = computeStripLayout(widths(3, 162), 384)
      expect(truncated.mode).toBe('truncated')
      expect(truncated.truncatedWidth).toBe(125)
      expect(truncated.visibleIds).toEqual(['t1', 't2', 't3'])
      expect(truncated.overflowIds).toEqual([])
      // 648px pane ≈ 552px row / 4 tabs: budget (552−12)/4 = 135
      const wide = computeStripLayout(widths(4, 162), 552)
      expect(wide.mode).toBe('truncated')
      expect(wide.truncatedWidth).toBe(135)
      // labeled still wins whenever full titles fit
      expect(computeStripLayout(widths(3, 110), 384).mode).toBe('labeled')
      // below the threshold → icons (the 240px pane shape)
      expect(computeStripLayout(widths(5, 162), 144).mode).toBe('icons')
      expect(TAB_TRUNCATED_MIN).toBe(90) // 12 px-1.5 + 14 icon + 2×4 gaps + 16 × + 40 title
    })

    it('r2 R4 overflow capacity: the measured width already nets the mounted 「∨」 — no reserve', () => {
      const layout = computeStripLayout(widths(12), 144)
      expect(layout.mode).toBe('icons')
      // floor((144 + 4) / 22) = 6 — and 6 icon tabs really render in 144px
      expect(layout.visibleIds).toEqual(['t1', 't2', 't3', 't4', 't5', 't6'])
      expect(layout.overflowIds).toEqual(['t7', 't8', 't9', 't10', 't11', 't12'])

      // a sliver of a row still renders one tab
      const tiny = computeStripLayout(widths(4), 10)
      expect(tiny.visibleIds).toEqual(['t1'])
      expect(tiny.overflowIds).toHaveLength(3)
    })

    it('r2 R5 mapRenderedDropIndexToFull: identity over the plain prefix, exact over the slid window', () => {
      const order = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9', 't10', 't11', 't12']
      // prefix: rendered == order → the rendered count IS the full index
      expect(mapRenderedDropIndexToFull(order, order, 't1', 0)).toBe(0)
      expect(mapRenderedDropIndexToFull(order, order, 't1', 3)).toBe(3)
      expect(mapRenderedDropIndexToFull(order, order, 't1', 11)).toBe(11)
      // window [t7..t12] (active t12): dropping t8 past t10 (rendered count 3
      // over [t7 t9 t10 t11 t12]) lands before t11 (full slot 10), dragged
      // adjusted → 9; the window end maps past t12 → 11
      const window = ['t7', 't8', 't9', 't10', 't11', 't12']
      expect(mapRenderedDropIndexToFull(order, window, 't8', 3)).toBe(9)
      expect(mapRenderedDropIndexToFull(order, window, 't8', 5)).toBe(11)
    })

    it('computeDropIndex counts midpoints left of the pointer, skipping the dragged tab', () => {
      const rects = [
        { id: 'a', left: 0, width: 100 },
        { id: 'b', left: 100, width: 100 },
        { id: 'c', left: 200, width: 100 },
      ]
      expect(computeDropIndex(rects, -10, 'a')).toBe(0)
      expect(computeDropIndex(rects, 150, 'a')).toBe(1)
      expect(computeDropIndex(rects, 150, 'b')).toBe(1) // own midpoint ignored
      expect(computeDropIndex(rects, 999, 'a')).toBe(2)
    })

    it('reorderIds moves one id and clamps', () => {
      expect(reorderIds(['a', 'b', 'c'], 'a', 1)).toEqual(['b', 'a', 'c'])
      expect(reorderIds(['a', 'b', 'c'], 'c', 0)).toEqual(['c', 'a', 'b'])
      expect(reorderIds(['a', 'b'], 'a', 99)).toEqual(['b', 'a'])
      expect(reorderIds(['a'], 'x', 0)).toEqual(['a'])
    })
  })

  describe('assistant badge menu (U4a r1 M1 / M4)', () => {
    const stripWithControl = (agentControl: Partial<ReturnType<typeof makeAgentControl>>, overrides: StripOverrides = {}) => {
      const store = createStore()
      render(createElement(Provider, { store }, createElement(BrowserAreaTabStrip, {
        tabs: [makeTab('t1', { role: 'agent', title: 'Assistant tab' }), makeTab('t2')],
        activeTabId: 't1',
        sessionId: 'sess-1',
        areaKey: AREA_KEY,
        agentControl: { ...makeAgentControl(), supported: true, ...agentControl },
        flashingTabIds: [],
        host: 'sidebar',
        onActivateTab: () => {},
        onCloseTab: () => {},
        onOpenNewTab: () => {},
        onPopOut: () => {},
        onCollapse: () => {},
        onMoveTab: () => {},
        onTakeOver: overrides.onTakeOver ?? (() => {}),
        onHandBack: overrides.onHandBack ?? (() => {}),
        onStopAgent: overrides.onStopAgent ?? (() => {}),
      })))
      return store
    }

    // r2 R2 harness: same props, but the row measures 40px so the two tabs
    // fold to icon-only (2×18 + 4 = 40 fits; labeled 224 does not). The bump
    // re-render flushes the measure pass against the injected geometry.
    const renderIconStrip = (agentControl: Partial<ReturnType<typeof makeAgentControl>>, overrides: StripOverrides = {}) => {
      const store = createStore()
      let bump: () => void = () => {}
      function Host() {
        const [, setTick] = useState(0)
        bump = () => setTick((n) => n + 1)
        return createElement(BrowserAreaTabStrip, {
          tabs: [makeTab('t1', { role: 'agent', title: 'Assistant tab' }), makeTab('t2')],
          activeTabId: 't1',
          sessionId: 'sess-1',
          areaKey: AREA_KEY,
          agentControl: { ...makeAgentControl(), supported: true, ...agentControl },
          flashingTabIds: [],
          host: 'sidebar',
          onActivateTab: () => {},
          onCloseTab: () => {},
          onOpenNewTab: () => {},
          onPopOut: () => {},
          onCollapse: () => {},
          onMoveTab: () => {},
          onTakeOver: () => {},
          onHandBack: () => {},
          onStopAgent: () => {},
          ...overrides,
        })
      }
      render(createElement(Provider, { store }, createElement(Host)))
      const row = document.querySelector('[data-testid="browser-area-tab-row"]') as HTMLElement
      row.getBoundingClientRect = () => rectOf(40)
      for (const el of Array.from(document.querySelectorAll('[role="tab"]'))) (el as HTMLElement).getBoundingClientRect = () => rectOf(110)
      act(() => { bump() })
      return store
    }

    it('operating: keyboard Enter opens the menu with focus in the first item; Esc closes and refocuses the trigger', () => {
      const calls: string[] = []
      stripWithControl({ active: true, mode: 'none' }, {
        onTakeOver: (sid) => calls.push(`takeOver:${sid}`),
        onStopAgent: (sid) => calls.push(`stop:${sid}`),
      })

      const badge = screen.getByTestId('browser-area-agent-badge-sess-1')
      expect(badge.getAttribute('aria-haspopup')).toBe('menu')
      expect(badge.getAttribute('aria-expanded')).toBe('false')
      expect(badge.textContent).toContain('browserArea.tabStrip.agentBadge')

      // keyboard opens (SimpleDropdown trigger handler) — NO click fallback
      badge.focus()
      fireEvent.keyDown(badge, { key: 'Enter' })
      expect(badge.getAttribute('aria-expanded')).toBe('true')
      expect(screen.getAllByText('browserArea.menu.takeOver').length).toBeGreaterThan(0)
      expect(screen.getAllByText('browserArea.menu.stop').length).toBeGreaterThan(0)
      // focus moved INTO the first menu item
      expect(document.activeElement?.getAttribute('data-simple-dropdown-item')).toBe('true')
      expect(document.activeElement?.textContent).toContain('browserArea.menu.takeOver')

      // Esc closes and hands focus back to the trigger
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
      expect(badge.getAttribute('aria-expanded')).toBe('false')
      expect(screen.queryAllByText('browserArea.menu.takeOver')).toHaveLength(0)
      expect(document.activeElement).toBe(badge)

      // and the mouse-free selection path: reopen, ArrowDown to 「停止」, Enter
      fireEvent.keyDown(badge, { key: 'ArrowDown' })
      expect(badge.getAttribute('aria-expanded')).toBe('true')
      const stopItem = screen.getAllByText('browserArea.menu.stop')[0].closest('button')!
      fireEvent.keyDown(stopItem, { key: 'ArrowDown' })
      fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
      expect(calls).toEqual(['stop:sess-1'])
    })

    it('operating menu offers 接管 + 停止 and fires takeOver', () => {
      const calls: string[] = []
      stripWithControl({ active: true, mode: 'none' }, { onTakeOver: (sid) => calls.push(sid) })
      const badge = screen.getByTestId('browser-area-agent-badge-sess-1')
      fireEvent.click(badge)
      expect(screen.getAllByText('browserArea.menu.takeOver').length).toBeGreaterThan(0)
      fireEvent.click(screen.getAllByText('browserArea.menu.takeOver')[0])
      expect(calls).toEqual(['sess-1'])
    })

    it('taken_over: the badge stays, the menu shows only 「交还」, and it fires handBack', () => {
      const calls: string[] = []
      stripWithControl({ active: true, mode: 'taken_over' }, { onHandBack: (sid) => calls.push(sid) })
      const badge = screen.getByTestId('browser-area-agent-badge-sess-1')
      expect(badge.getAttribute('aria-expanded')).toBe('false')
      fireEvent.click(badge)
      expect(screen.getAllByText('browserArea.menu.handBack').length).toBeGreaterThan(0)
      expect(screen.queryAllByText('browserArea.menu.takeOver')).toHaveLength(0)
      expect(screen.queryAllByText('browserArea.menu.stop')).toHaveLength(0)
      fireEvent.click(screen.getAllByText('browserArea.menu.handBack')[0])
      expect(calls).toEqual(['sess-1'])
    })

    it('stopped and idle show NO badge (Spec D8 「停止……徽标消失」, r1 M4)', () => {
      stripWithControl({ active: true, mode: 'stopped' })
      expect(screen.queryByTestId('browser-area-agent-badge-sess-1')).toBeNull()

      cleanup()
      stripWithControl({ active: false, mode: 'stopped' })
      expect(screen.queryByTestId('browser-area-agent-badge-sess-1')).toBeNull()

      cleanup()
      stripWithControl({ active: false, mode: 'none' })
      expect(screen.queryByTestId('browser-area-agent-badge-sess-1')).toBeNull()
    })

    it('grays the badge when control is unsupported (decision L): visible while operating, never opens', () => {
      stripWithControl({ active: true, mode: 'none', supported: false })
      const badge = screen.getByTestId('browser-area-agent-badge-sess-1')
      expect((badge as HTMLButtonElement).disabled).toBe(true)
      fireEvent.click(badge)
      fireEvent.keyDown(badge, { key: 'Enter' })
      expect(badge.getAttribute('aria-expanded')).toBe('false')
      expect(screen.queryAllByText('browserArea.menu.takeOver')).toHaveLength(0)
    })

    it('the operating assistant tab spins its icon and flash marks light the tab', () => {
      stripWithControl({ active: true, mode: 'none' })
      const agentTab = screen.getByTestId('browser-area-tab-t1')
      expect(agentTab.querySelector('svg')?.getAttribute('class') ?? '').toContain('animate-spin')
      expect(agentTab.querySelector('svg')?.getAttribute('class') ?? '').toContain('motion-reduce:animate-none')

      // flash marks need the props path — remount with flashingTabIds
      cleanup()
      const store = createStore()
      render(createElement(Provider, { store }, createElement(BrowserAreaTabStrip, {
        tabs: [makeTab('t1', { role: 'agent' }), makeTab('t2')],
        activeTabId: 't1',
        sessionId: 'sess-1',
        areaKey: AREA_KEY,
        agentControl: { ...makeAgentControl(), supported: true, active: true },
        flashingTabIds: ['t2'],
        onActivateTab: () => {},
        onCloseTab: () => {},
        onOpenNewTab: () => {},
        onPopOut: () => {},
        onCollapse: () => {},
        onMoveTab: () => {},
        onTakeOver: () => {},
        onHandBack: () => {},
        onStopAgent: () => {},
      })))
      expect(screen.getByTestId('browser-area-tab-t2').getAttribute('data-flashing')).toBe('true')
    })

    it('a STOPPED round stops the spin even while the overlay flag is lit (r1 M4)', () => {
      stripWithControl({ active: true, mode: 'stopped' })
      const agentTab = screen.getByTestId('browser-area-tab-t1')
      expect(agentTab.querySelector('svg')?.getAttribute('class') ?? '').not.toContain('animate-spin')
    })

    it('a taken_over round does NOT spin the assistant icon (operating visuals only)', () => {
      stripWithControl({ active: true, mode: 'taken_over' })
      const agentTab = screen.getByTestId('browser-area-tab-t1')
      expect(agentTab.querySelector('svg')?.getAttribute('class') ?? '').not.toContain('animate-spin')
    })

    // --- icon-only tabs (r2 R1/R2): compact 「助手」 dot --------------------

    it('icon-only + operating: the compact dot renders, opens the SAME menu, and never covers the spin (r2 R2)', () => {
      const calls: string[] = []
      renderIconStrip({ active: true, mode: 'none' }, {
        onTakeOver: (sid) => calls.push(`takeOver:${sid}`),
        onStopAgent: (sid) => calls.push(`stop:${sid}`),
        onActivateTab: (id) => calls.push(`activate:${id}`),
      })

      // icon mode actually engaged: no titles in the row
      expect(screen.getAllByRole('tab')).toHaveLength(2)
      for (const tab of screen.getAllByRole('tab')) expect(tab.textContent).not.toContain('Assistant tab')

      const dot = screen.getByTestId('browser-area-agent-badge-sess-1')
      expect(dot.getAttribute('data-variant')).toBe('dot')
      // an accessible NAME (the dot has no text) + menu semantics
      expect(dot.getAttribute('aria-label')).toBe('browserArea.tabStrip.agentBadgeMenu')
      expect(dot.getAttribute('aria-haspopup')).toBe('menu')
      expect(dot.getAttribute('aria-expanded')).toBe('false')
      // pinned to the corner, 6px (size-1.5): the 14px icon is centered
      // (y 7–21 of the 28px tab), the dot sits at y 0–6 — the spin stays visible
      expect(dot.className).toContain('absolute')
      expect(dot.className).toContain('size-1.5')
      const agentTab = screen.getByTestId('browser-area-tab-t1')
      expect(agentTab.querySelector('svg')?.getAttribute('class') ?? '').toContain('animate-spin')

      // the dot opens the same operating menu (接管 + 停止)
      fireEvent.click(dot)
      expect(dot.getAttribute('aria-expanded')).toBe('true')
      expect(screen.getAllByText('browserArea.menu.takeOver').length).toBeGreaterThan(0)
      expect(screen.getAllByText('browserArea.menu.stop').length).toBeGreaterThan(0)
      fireEvent.click(screen.getAllByText('browserArea.menu.takeOver')[0])
      expect(calls).toEqual(['takeOver:sess-1'])

      // the tab BODY still activates — the dot is only 6px in the corner
      cleanup()
      const activateCalls: string[] = []
      renderIconStrip({ active: true, mode: 'none' }, { onActivateTab: (id) => activateCalls.push(id) })
      fireEvent.click(screen.getByTestId('browser-area-tab-t1'), { detail: 1 })
      expect(activateCalls).toEqual(['t1'])
    })

    it('icon-only: taken_over dot opens 「交还」; stopped shows NO dot (r2 R2)', () => {
      const calls: string[] = []
      renderIconStrip({ active: true, mode: 'taken_over' }, { onHandBack: (sid) => calls.push(`handBack:${sid}`) })
      const dot = screen.getByTestId('browser-area-agent-badge-sess-1')
      expect(dot.getAttribute('data-variant')).toBe('dot')
      fireEvent.click(dot)
      expect(screen.getAllByText('browserArea.menu.handBack').length).toBeGreaterThan(0)
      expect(screen.queryAllByText('browserArea.menu.takeOver')).toHaveLength(0)
      expect(screen.queryAllByText('browserArea.menu.stop')).toHaveLength(0)
      fireEvent.click(screen.getAllByText('browserArea.menu.handBack')[0])
      expect(calls).toEqual(['handBack:sess-1'])

      // stopped (and idle) — no dot, same as the labeled pill
      cleanup()
      renderIconStrip({ active: true, mode: 'stopped' })
      expect(screen.queryByTestId('browser-area-agent-badge-sess-1')).toBeNull()
      cleanup()
      renderIconStrip({ active: false, mode: 'none' })
      expect(screen.queryByTestId('browser-area-agent-badge-sess-1')).toBeNull()

      // labeled mode keeps the pill (not the dot)
      cleanup()
      stripWithControl({ active: true, mode: 'none' })
      expect(screen.getByTestId('browser-area-agent-badge-sess-1').getAttribute('data-variant')).toBe('pill')
    })

    it('icon-only: no × and the unsupported dot never opens (decision L holds for the dot)', () => {
      renderIconStrip({ active: true, mode: 'none', supported: false })
      expect(screen.queryByRole('button', { name: 'Close Assistant tab' })).toBeNull()
      const dot = screen.getByTestId('browser-area-agent-badge-sess-1')
      expect((dot as HTMLButtonElement).disabled).toBe(true)
      fireEvent.click(dot)
      fireEvent.keyDown(dot, { key: 'Enter' })
      expect(dot.getAttribute('aria-expanded')).toBe('false')
      expect(screen.queryAllByText('browserArea.menu.takeOver')).toHaveLength(0)
    })
  })
})

describe('BrowserAreaChrome (POO-265 U4a, r1 M3)', () => {
  const chromeProps = (overrides: Record<string, unknown> = {}) => ({
    host: 'sidebar' as const,
    sessionId: 'sess-1',
    areaKey: AREA_KEY,
    tabs: [makeTab('t1', { role: 'agent' }), makeTab('t2')],
    activeTabId: 't2',
    onActivateTab: () => {},
    onCloseTab: () => {},
    onOpenNewTab: () => {},
    onPopOut: () => {},
    onCollapse: () => {},
    onMoveTab: () => {},
    onTakeOver: () => {},
    onHandBack: () => {},
    onStopAgent: () => {},
    ...overrides,
  })

  it('graying applies only while operating AND the active tab is the assistant tab', () => {
    const operating = { ...makeAgentControl(), supported: true, active: true, mode: 'none' as const }

    // active tab = USER tab → nav row live even though the assistant operates
    const { container } = render(createElement(Provider, { store: createStore() }, createElement(BrowserAreaChrome, chromeProps({ agentControl: operating }) as any)))
    expect(screen.getByTestId('browser-area-nav-row').getAttribute('aria-disabled')).toBeNull()
    expect(container.querySelector('[data-agent-locked]')).toBeNull()
    cleanup()

    // active tab = ASSISTANT tab → grayed
    render(createElement(Provider, { store: createStore() }, createElement(BrowserAreaChrome, chromeProps({ agentControl: operating, activeTabId: 't1' }) as any)))
    expect(screen.getByTestId('browser-area-nav-row').getAttribute('aria-disabled')).toBe('true')
    cleanup()

    // stopped round → never grayed, even on the assistant tab
    const stopped = { ...operating, mode: 'stopped' as const }
    render(createElement(Provider, { store: createStore() }, createElement(BrowserAreaChrome, chromeProps({ agentControl: stopped, activeTabId: 't1' }) as any)))
    expect(screen.getByTestId('browser-area-nav-row').getAttribute('aria-disabled')).toBeNull()
  })

  it('passes the strip callbacks through and renders the nav row for the active tab', () => {
    const calls: string[] = []
    render(createElement(Provider, { store: createStore() }, createElement(BrowserAreaChrome, chromeProps({
      activeTab: makeTab('t2'),
      onActivateTab: (id: string) => calls.push(id),
      onOpenNewTab: () => calls.push('new'),
    }) as any)))
    fireEvent.click(screen.getByRole('tab', { name: 'Tab t1' }))
    expect(calls).toEqual(['t1'])
    expect(document.querySelector('[data-testid="browser-area-nav-row"] input')).toBeTruthy()
  })
})

describe('BrowserAreaContent (POO-265 U4a, r1 M3)', () => {
  it('empty tab renders the empty slot', () => {
    render(createElement(BrowserAreaContent, { tab: null, sessionId: 'sess-1' } as any))
    expect(screen.getByTestId('browser-area-content-empty').textContent).toContain('browserArea.content.empty')
  })

  it('the operating ring lands ONLY on the assistant tab (object form wins)', () => {
    const operating = { ...makeAgentControl(), supported: true, active: true, mode: 'none' as const }

    // assistant tab + operating → ring + aria-disabled
    const first = render(createElement(BrowserAreaContent, { tab: makeTab('a1', { role: 'agent' }), sessionId: 's', agentControl: operating } as any))
    const agentSlot = screen.getByTestId('browser-area-content-web')
    expect(agentSlot.className).toContain('ring-1')
    expect(agentSlot.getAttribute('aria-disabled')).toBe('true')
    first.unmount()

    // USER tab + operating → plain slot (r1 M3: no ring on user pages)
    const second = render(createElement(BrowserAreaContent, { tab: makeTab('u1'), sessionId: 's', agentControl: operating } as any))
    const userSlot = screen.getByTestId('browser-area-content-web')
    expect(userSlot.className).not.toContain('ring-1')
    expect(userSlot.getAttribute('aria-disabled')).toBeNull()
    second.unmount()

    // assistant tab + taken_over → no operating ring
    const taken = { ...operating, mode: 'taken_over' as const }
    const third = render(createElement(BrowserAreaContent, { tab: makeTab('a1', { role: 'agent' }), sessionId: 's', agentControl: taken } as any))
    expect(screen.getByTestId('browser-area-content-web').className).not.toContain('ring-1')
    third.unmount()

    // legacy boolean spelling (= operating on this tab) still works
    render(createElement(BrowserAreaContent, { tab: makeTab('a1', { role: 'agent' }), sessionId: 's', agentControlActive: true } as any))
    expect(screen.getByTestId('browser-area-content-web').className).toContain('ring-1')
    cleanup()
    render(createElement(BrowserAreaContent, { tab: makeTab('u1'), sessionId: 's', agentControlActive: true } as any))
    expect(screen.getByTestId('browser-area-content-web').className).not.toContain('ring-1')
  })

  it('canvas branch renders the canvas slot and forwards the ref', () => {
    let slot: HTMLDivElement | null = null
    render(createElement(BrowserAreaContent, {
      tab: makeTab('c1', { kind: 'canvas', title: 'Notes app' }),
      sessionId: 's',
      canvasContent: createElement('div', null, 'CANVAS'),
      ref: (el: HTMLDivElement | null) => { slot = el },
    } as any))
    expect(screen.getByTestId('browser-area-content-canvas').textContent).toContain('CANVAS')
    expect(slot).toBeTruthy()
  })

  it('file-html branch renders FileTabContent (which never grays)', () => {
    render(createElement(BrowserAreaContent, { tab: makeTab('f1', { kind: 'file-html', url: 'polo-file://local/x' }), sessionId: 's', agentControlActive: true } as any))
    expect(screen.getByTestId('browser-area-content-file')).toBeTruthy()
    expect(screen.getByTestId('browser-area-content-file').getAttribute('aria-disabled')).toBeNull()
    expect(screen.getByTestId('browser-area-content-file').className).not.toContain('pointer-events-none')
  })
})

describe('POO-323: the tab strip row shares one geometry with the nav row (browser-area-row-geometry)', () => {
  it('the row container carries BROWSER_AREA_ROW_BASE_CLASSNAME and the ＋ / 弹出 / 收起 buttons carry BROWSER_AREA_TRAILING_ICON_CLASSNAME', () => {
    mountStrip(createStore())

    const strip = screen.getByTestId('browser-area-tab-strip')
    expect(strip.className).toContain(BROWSER_AREA_ROW_BASE_CLASSNAME)

    // The three row-end icons, compared against the IMPORTED constants — if
    // either side (strip or nav row) changes its geometry alone, one of the
    // two row suites goes red.
    for (const label of ['browserArea.tabStrip.newTab', 'browserArea.tabStrip.popOut', 'browserArea.tabStrip.collapse']) {
      expect(screen.getByLabelText(label).className).toContain(BROWSER_AREA_TRAILING_ICON_CLASSNAME)
    }
  })
})

describe('POO-368 rule 02: host-conditional row-end actions', () => {
  it('popout: Row 1 renders ＋ + 「放回主窗口」 only — no 「弹出」/「收起」, the return testid moved here from the nav row', () => {
    const calls: string[] = []
    mountStrip(createStore(), {
      host: 'popout',
      onReturnToSidebar: () => calls.push('return'),
    })

    // U1 review P2-2: the popout tablist does not announce the SIDEBAR — the
    // noun-only popout label instead.
    expect(screen.getByRole('tablist', { name: 'browserArea.tabStrip.labelPopout' })).toBeTruthy()

    const returnBtn = screen.getByTestId('browser-area-return-to-sidebar')
    expect(returnBtn.getAttribute('aria-label')).toBe('browserArea.window.return')
    expect(returnBtn.className).toContain(BROWSER_AREA_TRAILING_ICON_CLASSNAME)
    expect(screen.queryByRole('button', { name: 'browserArea.tabStrip.popOut' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'browserArea.tabStrip.collapse' })).toBeNull()
    // U1 review P2-4: the strip's direct buttons are EXACTLY [＋, 放回主窗口].
    expect(stripDirectButtonLabels()).toEqual(['browserArea.tabStrip.newTab', 'browserArea.window.return'])

    fireEvent.click(returnBtn)
    expect(calls).toEqual(['return'])
  })

  it('popout without onReturnToSidebar renders no return button either', () => {
    mountStrip(createStore(), { host: 'popout' })
    expect(screen.queryByTestId('browser-area-return-to-sidebar')).toBeNull()
    expect(screen.queryByRole('button', { name: 'browserArea.tabStrip.popOut' })).toBeNull()
  })

  it('sidebar: the ＋ / 弹出 / 收起 trio stays and no return button renders', () => {
    mountStrip(createStore(), { onReturnToSidebar: () => {} })
    for (const label of ['browserArea.tabStrip.newTab', 'browserArea.tabStrip.popOut', 'browserArea.tabStrip.collapse']) {
      expect(screen.getByRole('button', { name: label })).toBeTruthy()
    }
    expect(screen.queryByTestId('browser-area-return-to-sidebar')).toBeNull()
    // U1 review P2-4: the strip's direct buttons are EXACTLY [＋, 弹出, 收起]
    // (P2-3's render-only-if-wired guard keeps this order — a host that
    // omits a handler would shrink the list, not break it).
    expect(stripDirectButtonLabels()).toEqual(['browserArea.tabStrip.newTab', 'browserArea.tabStrip.popOut', 'browserArea.tabStrip.collapse'])
  })
})

describe('BrowserAreaEntry (POO-265 U4a, Spec D5)', () => {
  const entryProps = (overrides: Record<string, unknown> = {}) => ({
    hasArea: true,
    collapsed: false,
    popout: null,
    agentControlActive: false,
    narrow: false,
    onToggle: () => {},
    onReturn: () => {},
    onFocusPopout: () => {},
    ...overrides,
  })

  it('derives the three states', () => {
    expect(deriveEntryState({ hasArea: false })).toBe('hidden')
    expect(deriveEntryState({ hasArea: true, popout: null })).toBe('toggle')
    expect(deriveEntryState({ hasArea: true, popout: true })).toBe('popout')
  })

  it('hidden renders nothing', () => {
    const { container } = render(createElement(BrowserAreaEntry, entryProps({ hasArea: false }) as any))
    expect(container.firstChild).toBeNull()
  })

  it('toggle: the PanelRight entry button reflects expand/collapse via aria-pressed and fires onToggle', () => {
    const calls: string[] = []
    render(createElement(BrowserAreaEntry, entryProps({ onToggle: () => calls.push('toggle') }) as any))
    const entryButton = screen.getByTestId('browser-area-entry-toggle')
    expect(entryButton.getAttribute('aria-pressed')).toBe('true')
    expect(entryButton.getAttribute('aria-label')).toBe('browserArea.entry.collapse')
    // POO-368 rule 03 (U1 review P2-4): the entry icon is PanelRight — the
    // retired globe must not resurface.
    expect(entryButton.querySelector('.lucide-panel-right')).toBeTruthy()
    expect(entryButton.querySelector('.lucide-globe')).toBeNull()
    fireEvent.click(entryButton)
    expect(calls).toEqual(['toggle'])
  })

  it('POO-323: the toggle entry button renders as a panel-header-btn (the header 「文件 / 事实」 geometry) and carries data-host', () => {
    render(createElement(BrowserAreaEntry, entryProps() as any))
    const entryButton = screen.getByTestId('browser-area-entry-toggle')
    // PanelHeaderCenterButton identity: one geometry with the header's other
    // icon buttons, so opening the right sidebar can never make them drift.
    expect(entryButton.getAttribute('type')).toBe('button')
    expect(entryButton.className).toContain('panel-header-btn')
    expect(entryButton.className).toContain('rounded-md')
    expect(entryButton.className).toContain('p-1.5')
    // The host passthrough the component forwards (BrowserAreaEntryHost,
    // default 'sidebar').
    expect(entryButton.getAttribute('data-host')).toBe('sidebar')
  })

  it('collapsed + assistant operating: active look + visually-hidden state, and the accessible NAME stays the action (r1 m7)', () => {
    const render1 = render(createElement(BrowserAreaEntry, entryProps({ collapsed: true, agentControlActive: true }) as any))
    const entryButton = screen.getByTestId('browser-area-entry-toggle')
    expect(entryButton.getAttribute('aria-pressed')).toBe('false')
    // the action name is NOT replaced by the state text (r1 m7)
    expect(entryButton.getAttribute('aria-label')).toBe('browserArea.entry.open')
    expect(entryButton.getAttribute('title')).toBe('browserArea.entry.open')
    // the operating state rides as visually-hidden description
    expect(entryButton.textContent).toContain('browserArea.entry.agentActive')
    expect(entryButton.className).toContain('text-primary')
    // r2 R8: the state line is exposed to AT via aria-describedby
    const describedBy = entryButton.getAttribute('aria-describedby')
    expect(describedBy).toBeTruthy()
    expect(document.getElementById(describedBy!)?.textContent).toContain('browserArea.entry.agentActive')
    render1.unmount()

    // operation ended → the plain collapsed entry button again
    render(createElement(BrowserAreaEntry, entryProps({ collapsed: true, agentControlActive: false }) as any))
    const entryButtonAfter = screen.getByTestId('browser-area-entry-toggle')
    expect(entryButtonAfter.getAttribute('aria-label')).toBe('browserArea.entry.open')
    expect(entryButtonAfter.textContent).not.toContain('browserArea.entry.agentActive')
    expect(entryButtonAfter.getAttribute('aria-describedby')).toBeNull()
    expect(entryButtonAfter.className).not.toContain('text-primary')
  })

  it('popout chip: wide = 「收回」 fires onReturn; narrow = 「显示」 fires onFocusPopout', () => {
    const calls: string[] = []
    render(createElement(BrowserAreaEntry, entryProps({ popout: true, onReturn: () => calls.push('return'), onFocusPopout: () => calls.push('focus') }) as any))
    const chip = screen.getByTestId('browser-area-entry-popout')
    expect(chip.getAttribute('aria-label')).toBe('browserArea.entry.popoutReturn')
    fireEvent.click(chip)
    expect(calls).toEqual(['return'])

    cleanup()
    render(createElement(BrowserAreaEntry, entryProps({ popout: true, narrow: true, onReturn: () => calls.push('return'), onFocusPopout: () => calls.push('focus') }) as any))
    const chipNarrow = screen.getByTestId('browser-area-entry-popout')
    expect(chipNarrow.getAttribute('aria-label')).toBe('browserArea.entry.popoutShow')
    fireEvent.click(chipNarrow)
    expect(calls).toEqual(['return', 'focus'])
  })
})

describe('BrowserAreaNavRow (POO-265 U4a)', () => {
  const navProps = (overrides: Record<string, unknown> = {}) => ({
    tab: makeTab('t1'),
    loading: false,
    canGoBack: true,
    canGoForward: true,
    agentControlActive: false,
    ...overrides,
  })

  it('grays the row while operating on THIS tab: the nav keys are really dead (r1 M2 rewrite)', async () => {
    const pick = () => paneCalls.push({ name: 'pick-cb', args: [] })
    render(createElement(BrowserAreaNavRow, navProps({ agentControlActive: true, onPickElement: pick }) as any))

    const row = screen.getByTestId('browser-area-nav-row')
    expect(row.getAttribute('aria-disabled')).toBe('true')
    expect(row.getAttribute('data-agent-locked')).toBe('true')

    // the pick button is a real disabled button and its click never fires
    const pickButton = screen.getByTestId('browser-area-pick-element') as HTMLButtonElement
    expect(pickButton.disabled).toBe(true)
    fireEvent.click(pickButton)

    // REALLY click the nav keys while grayed (r1 M2: the old case asserted nothing)
    fireEvent.click(screen.getByRole('button', { name: 'common.reload' }))
    await Promise.resolve()
    const input = document.querySelector('[data-testid="browser-area-nav-row"] input') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'example.com/grayed' } })
    fireEvent.submit(input.closest('form')!)
    await Promise.resolve()

    expect(paneCalls.filter((c) => String(c.name).startsWith('reload') || String(c.name).startsWith('navigate') || String(c.name).startsWith('pick'))).toEqual([])
    expect(toastCalls.error).toBeUndefined()
  })

  it('POO-368 rule 01: the pick entry is a PURE icon in the row-end geometry — no text label, idle tooltip/aria stays 「选择网页元素」', () => {
    render(createElement(BrowserAreaNavRow, navProps() as any))
    const pick = screen.getByTestId('browser-area-pick-element')
    // HeaderIconButton geometry: the same h-7 w-6 box + rounded-sm as the
    // strip's row-end icons (one right edge), armed tint swapped in below.
    expect(pick.className).toContain(BROWSER_AREA_TRAILING_ICON_CLASSNAME)
    expect(pick.className).toContain('rounded-sm')
    expect(pick.className).not.toContain('rounded-md')
    // the label lives in the tooltip/aria only — the button shows the icon
    expect(pick.getAttribute('aria-label')).toBe('browserPane.sidebar.pickElement')
    expect(pick.getAttribute('title')).toBeNull()
    expect(pick.textContent).not.toContain('browserPane.sidebar.pickElement')
    expect(pick.getAttribute('aria-pressed')).toBe('false')
    expect(pick.className).not.toContain('bg-primary/10')
  })

  it('「选择网页元素」 is wired: the default path arms the picker with the target session and clicking again disarms (r1 M2)', async () => {
    const store = createStore()
    // U1 review P1-1: the armed copy lives in the TOOLTIP — open it under an
    // immediate TooltipProvider (the PanelSlot.close-button harness shape).
    render(
      createElement(TooltipProvider, {
        delayDuration: 0,
        children: createElement(Provider, { store }, createElement(BrowserAreaNavRow, navProps({ sessionId: 'sess-1' }) as any)),
      }),
    )
    const pickButton = screen.getByTestId('browser-area-pick-element') as HTMLButtonElement
    expect(pickButton.disabled).toBe(false)

    // radix opens on the timer tick after the pointer enters (delayDuration 0)
    const openTooltip = async () => {
      fireEvent.pointerMove(pickButton)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }

    // P2-6 (FIX4): read the tooltip through THIS trigger's aria-describedby
    // id — a global [role="tooltip"] query matches ANY tooltip node left in
    // the document, not necessarily this button's.
    const pickTooltipText = () => {
      const describedBy = pickButton.getAttribute('aria-describedby')
      expect(describedBy).toBeTruthy()
      return document.getElementById(describedBy!)?.textContent ?? null
    }

    fireEvent.click(pickButton)
    await Promise.resolve()
    expect(paneCalls).toEqual([{ name: 'setElementPicking', args: ['t1', true, { targetSessionId: 'sess-1' }] }])
    const armed = store.get(activeElementPickingAtom)
    expect(armed?.instanceId).toBe('t1')
    expect(armed?.targetSessionId).toBe('sess-1')
    expect(pickButton.getAttribute('aria-pressed')).toBe('true')
    // POO-368 rule 01: armed keeps the primary tint …
    expect(pickButton.className).toContain('bg-primary/10')
    expect(pickButton.className).toContain('text-primary')
    // … U1 review P1-1: the ACCESSIBLE NAME does NOT follow the armed state —
    // it stays the idle prompt (the armed state rides aria-pressed); the hover
    // tooltip carries the picking-active copy instead.
    expect(pickButton.getAttribute('aria-label')).toBe('browserPane.sidebar.pickElement')
    await openTooltip()
    expect(pickTooltipText()).toBe('browserPane.sidebar.pickingActive')
    // leave the trigger so the hover latch resets for the next opening
    fireEvent.pointerLeave(pickButton)

    // second click cancels
    fireEvent.click(pickButton)
    await Promise.resolve()
    expect(paneCalls).toEqual([
      { name: 'setElementPicking', args: ['t1', true, { targetSessionId: 'sess-1' }] },
      { name: 'setElementPicking', args: ['t1', false, undefined] },
    ])
    expect(store.get(activeElementPickingAtom)).toBeNull()
    // disarmed → the plain look returns and the tooltip swaps to the idle copy
    expect(pickButton.getAttribute('aria-label')).toBe('browserPane.sidebar.pickElement')
    expect(pickButton.className).not.toContain('bg-primary/10')
    await openTooltip()
    expect(pickTooltipText()).toBe('browserPane.sidebar.pickElement')
  })

  it('「选择网页元素」 defers to onPickElement when the caller provides it', () => {
    const calls: string[] = []
    render(createElement(BrowserAreaNavRow, navProps({ onPickElement: (tab: BrowserAreaTabInfo) => calls.push(tab.id) }) as any))
    fireEvent.click(screen.getByTestId('browser-area-pick-element'))
    expect(calls).toEqual(['t1'])
    expect(paneCalls).toEqual([])
  })

  it('submits scheme-completed navigations: bare input gets https://, scheme input goes verbatim', async () => {
    render(createElement(BrowserAreaNavRow, navProps() as any))
    const input = document.querySelector('[data-testid="browser-area-nav-row"] input') as HTMLInputElement

    input.focus()
    fireEvent.change(input, { target: { value: 'example.com/page' } })
    fireEvent.submit(input.closest('form')!)
    await Promise.resolve()
    expect(paneCalls.some((c) => c.name === 'navigate' && c.args[0] === 't1' && c.args[1] === 'https://example.com/page')).toBe(true)

    fireEvent.change(input, { target: { value: 'http://insecure.example' } })
    fireEvent.submit(input.closest('form')!)
    await Promise.resolve()
    expect(paneCalls.some((c) => c.name === 'navigate' && c.args[1] === 'http://insecure.example')).toBe(true)
  })

  it('a successful navigation backfills the RPC FINAL url into the draft (r1 m2)', async () => {
    ;(globalThis as any).__navigateResult = 'https://resolved.example/final'
    render(createElement(BrowserAreaNavRow, navProps({ tab: makeTab('t1', { url: 'https://current.example/page' }) }) as any))
    const input = document.querySelector('[data-testid="browser-area-nav-row"] input') as HTMLInputElement

    fireEvent.change(input, { target: { value: 'localhost:3000' } })
    fireEvent.submit(input.closest('form')!)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(input.value).toBe('https://resolved.example/final')
  })

  it('a protocol-allowlist rejection shows the hint and restores the current address (POO-267)', async () => {
    render(createElement(BrowserAreaNavRow, navProps({ tab: makeTab('t1', { url: 'https://current.example/page' }) }) as any))
    const input = document.querySelector('[data-testid="browser-area-nav-row"] input') as HTMLInputElement
    expect(input.value).toBe('https://current.example/page')

    ;(globalThis as any).__navigateReject = '[BROWSER_NAVIGATE_BLOCKED] "file:" addresses are not allowed here'
    input.focus()
    fireEvent.change(input, { target: { value: 'file:///etc/hosts' } })
    fireEvent.submit(input.closest('form')!)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // visible hint on the address bar (BrowserControls navigationHint → role=alert)
    const alert = document.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('browserPane.navigate.schemeBlocked')
    expect(alert?.textContent).toContain('file:')

    // the draft was restored to the CURRENT address
    expect(input.value).toBe('https://current.example/page')
    ;(globalThis as any).__navigateReject = undefined
  })

  it('file tabs get the folder-NAME source label (§2.2) + the single 「⋯」 menu (U8b); the standalone copy button is gone; canvas keeps its read-only title', async () => {
    render(createElement(BrowserAreaNavRow, navProps({ tab: makeTab('f1', { kind: 'file-html', url: 'polo-file://local/tmp/my%20dir/report.html', title: 'report.html' }) }) as any))
    // the source label shows the folder NAME of the DECODED path (not the
    // `polo-file://` URL shape, not the file name); the hover title keeps the
    // full decoded path.
    const address = screen.getByTestId('browser-area-address-readonly')
    expect(address.textContent).toBe('my dir')
    expect(address.getAttribute('title')).toBe('/tmp/my dir/report.html')
    expect(screen.queryByTestId('browser-area-pick-element')).toBeNull()
    expect(screen.queryByTestId('browser-area-file-menu-placeholder')).toBeNull()
    // POO-585: one of the plan's three planned testid disappearances —
    expect(document.querySelectorAll('[data-testid="browser-area-file-copy"]').length).toBe(0)
    // exactly ONE 「⋯」 (U4a review m12) — the real menu trigger
    expect(document.querySelectorAll('[data-testid="browser-area-file-menu"]').length).toBe(1)

    // the menu items come from the pure module; a rendered document gets view
    // source, and open-default-app goes through electronAPI.openFile with the
    // decoded path.
    fireEvent.keyDown(screen.getByTestId('browser-area-file-menu'), { key: 'Enter' })
    fireEvent.click(screen.getByText('browserArea.file.openWithDefaultApp'))
    expect(platformActionCalls.some((c) => c.action === 'openFileExternal' && c.path === '/tmp/my dir/report.html')).toBe(true)

    cleanup()
    // a viewer tab (absolute path mirror address) has no view source — its
    // content IS the source — but keeps the OS actions.
    render(createElement(BrowserAreaNavRow, navProps({ tab: makeTab('f2', { kind: 'file-html', url: '/tmp/notes.txt', title: 'notes.txt' }) }) as any))
    fireEvent.keyDown(screen.getByTestId('browser-area-file-menu'), { key: 'Enter' })
    expect(screen.queryByText('browserPane.sidebar.viewSource')).toBeNull()
    expect(screen.getByText('browserArea.file.openWithDefaultApp')).toBeTruthy()
    fireEvent.click(screen.getByText('browserArea.file.openWithDefaultApp'))
    expect(platformActionCalls.some((c) => c.action === 'openFileExternal' && c.path === '/tmp/notes.txt')).toBe(true)

    cleanup()
    // U5: the version slot shows 「vN」 only from the mirrored app (Spec D1
    // 「应用名 · vN」 read-only) — a canvas tab WITHOUT a mirrored app shows
    // the title alone, and the ⋯ pin menu only exists when the caller wires
    // onPinCanvas (the pin flow entry).
    render(createElement(BrowserAreaNavRow, navProps({ tab: makeTab('c1', { kind: 'canvas', title: 'Notes app' }) }) as any))
    expect(screen.getByTestId('browser-area-address-readonly').textContent).toContain('Notes app')
    expect(screen.queryByTestId('browser-area-canvas-version')).toBeNull()
    expect(screen.queryByTestId('browser-area-canvas-menu')).toBeNull()

    cleanup()
    const canvasApp = { appId: 'notes', title: 'Notes app', indexPath: '/bundles/notes/index.html', version: 3 }
    let pinned: unknown
    render(createElement(BrowserAreaNavRow, navProps({
      tab: makeTab('c1', { kind: 'canvas', title: 'Notes app', app: canvasApp }),
      onPinCanvas: (tab: unknown) => { pinned = tab },
    }) as any))
    expect(screen.getByTestId('browser-area-address-readonly').textContent).toContain('Notes app')
    expect(screen.getByTestId('browser-area-canvas-version').textContent).toBe('v3')
    // Enter over the closed trigger opens the ⋯ menu (SimpleDropdown keyboard
    // contract, U4a r1); the item fires the caller's onPinCanvas — by TEST ID
    // (the item labels are owned by the rename card, never asserted here).
    fireEvent.keyDown(screen.getByTestId('browser-area-canvas-menu'), { key: 'Enter' })
    fireEvent.click(screen.getByTestId('browser-area-canvas-menu-save-device'))
    expect(pinned).toBeTruthy()
  })

  it('loading swaps reload for stop and the nav callbacks default to browserPane', async () => {
    render(createElement(BrowserAreaNavRow, navProps({ loading: true }) as any))
    const stop = screen.getByRole('button', { name: 'browser.stopLoading' })
    fireEvent.click(stop)
    await Promise.resolve()
    expect(paneCalls.some((c) => c.name === 'stop' && c.args[0] === 't1')).toBe(true)

    cleanup()
    render(createElement(BrowserAreaNavRow, navProps() as any))
    fireEvent.click(screen.getByRole('button', { name: 'common.reload' }))
    await Promise.resolve()
    expect(paneCalls.some((c) => c.name === 'reload' && c.args[0] === 't1')).toBe(true)
  })
})

describe('BrowserFindBar (POO-265 U4a)', () => {
  it('closed renders nothing; open renders the focused input', () => {
    const first = render(createElement(BrowserFindBar, { open: false, onClose: () => {} } as any))
    expect(screen.queryByTestId('browser-area-find-bar')).toBeNull()
    first.unmount()
    render(createElement(BrowserFindBar, { open: true, query: '', onQueryChange: () => {}, onClose: () => {} } as any))
    expect(screen.getByTestId('browser-area-find-input')).toBeTruthy()
    expect(document.activeElement?.getAttribute('data-testid')).toBe('browser-area-find-input')
  })

  it('typing reports onQueryChange; Enter / Shift+Enter walk matches; Esc closes', () => {
    const calls: string[] = []
    render(createElement(BrowserFindBar, {
      open: true,
      query: 'lo',
      onQueryChange: (q: string) => calls.push(`change:${q}`),
      matchCount: 3,
      activeMatch: 2,
      onNext: () => calls.push('next'),
      onPrevious: () => calls.push('prev'),
      onClose: () => calls.push('close'),
    } as any))

    const input = screen.getByTestId('browser-area-find-input') as HTMLInputElement
    expect(input.value).toBe('lo')
    expect(screen.getByTestId('browser-area-find-count').textContent).toBe('2/3')

    fireEvent.change(input, { target: { value: 'lobe' } })
    expect(calls).toEqual(['change:lobe'])

    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(calls).toEqual(['change:lobe', 'next', 'prev', 'close'])

    fireEvent.click(screen.getByRole('button', { name: 'browserArea.find.close' }))
    expect(calls[calls.length - 1]).toBe('close')
  })

  it('without a query the match counter and the prev/next buttons stay off', () => {
    render(createElement(BrowserFindBar, { open: true, query: '', onQueryChange: () => {}, matchCount: 0, onClose: () => {} } as any))
    expect(screen.queryByTestId('browser-area-find-count')).toBeNull()
    expect((screen.getByRole('button', { name: 'browserArea.find.next' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'browserArea.find.previous' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('FileTabContent (POO-265 U8b)', () => {
  it('a rendered document gets the native embed slot; the shell never grays (r1 M3); no second 「⋯」', () => {
    const callsBefore = paneCalls.length
    render(createElement(FileTabContent, { tab: makeTab('f1', { kind: 'file-html', url: 'polo-file://local/tmp/report.html' }) } as any))
    const shell = screen.getByTestId('browser-area-content-file')
    expect(shell.getAttribute('data-file-tab-id')).toBe('f1')
    expect(shell.getAttribute('aria-disabled')).toBeNull()
    expect(shell.className).not.toContain('pointer-events-none')
    const slot = screen.getByTestId('browser-area-file-doc-slot')
    expect(slot.getAttribute('data-embed-tab-id')).toBe('f1')
    expect(slot.getAttribute('data-native-surface')).toBe('true')
    // the single 「⋯」 lives in the nav row (U4a review m12) — nothing here
    expect(screen.queryByTestId('browser-area-file-menu-anchor')).toBeNull()
    expect(screen.queryByTestId('browser-area-file-menu')).toBeNull()
    // U8 r2 (review B-M1): the embed is UNCONDITIONAL at mount — during the
    // pane's 0%→N% spring the slot measures zero and a measured-only embed
    // never attached (blank tab until the next tab switch). A zero-size embed
    // still attaches the native view; only MEASURABLE bounds reports follow.
    const mine = paneCalls.slice(callsBefore)
    expect(mine.filter((c) => c.name === 'embed')).toEqual([
      { name: 'embed', args: ['f1', { x: 0, y: 0, width: 0, height: 0 }] },
    ])
    expect(mine.filter((c) => c.name === 'setEmbedBounds')).toEqual([])
  })

  it('reports embed bounds with the web-slot contract once measurable; view source withdraws the native view', async () => {
    const { fileTabSourceModeAtomFamily } = await import('@/atoms/file-tab')
    const store = getDefaultStore()
    // Drive the slot's real ResizeObserver path: collect callbacks, fire them
    // once the test patches the slot geometry (the passive global stub never
    // fires on its own).
    const savedRO = (globalThis as any).ResizeObserver
    const resizeCallbacks: Array<ResizeObserverCallback> = []
    ;(globalThis as any).ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) { resizeCallbacks.push(cb) }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    try {
      render(createElement(FileTabContent, { tab: makeTab('f1', { kind: 'file-html', url: 'polo-file://local/tmp/report.html' }) } as any))
      const slot = screen.getByTestId('browser-area-file-doc-slot') as HTMLDivElement
      slot.getBoundingClientRect = (() => ({ x: 10, y: 20, width: 300, height: 150, toJSON: () => ({}) })) as any
      await act(async () => { for (const cb of resizeCallbacks) cb([], {} as ResizeObserver) })
      const bounds = paneCalls.find((c) => c.name === 'setEmbedBounds')?.args?.[1]
      expect(bounds).toMatchObject({ x: 10, y: 20, width: 300, height: 150 })

      // the menu's view-source item flips the shared atom (atoms/file-tab) —
      // the slot unembeds and the overlay reads the file through readFile
      act(() => { store.set(fileTabSourceModeAtomFamily('f1'), true) })
      expect(paneCalls.some((c) => c.name === 'unembed' && c.args[0] === 'f1')).toBe(true)
      await act(async () => {})
      expect(screen.getByTestId('browser-area-file-source-overlay').textContent).toContain('SRC CONTENT')
      expect(paneCalls.some((c) => c.name === 'readFile' && c.args[0] === '/tmp/report.html')).toBe(true)
      // toggle-off (the same menu item) — overlay gone, embed contract resumes
      act(() => { store.set(fileTabSourceModeAtomFamily('f1'), false) })
      await act(async () => { for (const cb of resizeCallbacks) cb([], {} as ResizeObserver) })
      expect(screen.queryByTestId('browser-area-file-source-overlay')).toBeNull()
      expect(paneCalls.some((c) => c.name === 'embed' && c.args[0] === 'f1')).toBe(true)
    } finally {
      ;(globalThis as any).ResizeObserver = savedRO
    }
  })

  it('a viewer tab renders the built-in viewer; an unpreviewable file gets the open/reveal fallback', async () => {
    // text viewer tab: the content flows through the existing preview pane
    render(createElement(FileTabContent, { tab: makeTab('f2', { kind: 'file-html', url: '/tmp/notes.txt' }), sessionId: 'sess-1' } as any))
    await act(async () => {})
    expect(screen.queryByTestId('browser-area-file-doc-slot')).toBeNull()
    expect(screen.getByTestId('browser-area-file-viewer').textContent).toContain('SRC CONTENT')
    expect(paneCalls.some((c) => c.name === 'readFile' && c.args[0] === '/tmp/notes.txt')).toBe(true)

    cleanup()
    // an unknown binary: Main still opened a viewer tab — the fallback shows
    // the OS actions instead of a dead surface
    render(createElement(FileTabContent, { tab: makeTab('f3', { kind: 'file-html', url: '/tmp/blob.zip' }) } as any))
    await act(async () => {})
    expect(screen.getByTestId('browser-area-file-no-preview')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'browserArea.file.openWithDefaultApp' }))
    expect(platformActionCalls.some((c) => c.action === 'openFileExternal' && c.path === '/tmp/blob.zip')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'browserArea.file.revealInFolder' }))
    expect(platformActionCalls.some((c) => c.action === 'revealInFinder' && c.path === '/tmp/blob.zip')).toBe(true)

    cleanup()
    // an image viewer tab: the overlay branch renders immediately (no text read)
    render(createElement(FileTabContent, { tab: makeTab('f4', { kind: 'file-html', url: '/tmp/pic.png' }) } as any))
    await act(async () => {})
    expect(screen.getByTestId('browser-area-file-viewer').textContent).toContain('IMAGE PREVIEW')
  })
})

// ---------------------------------------------------------------------------
// POO-585 U10 — the tab strip's second-wave contracts: the ＋/「弹出」 row-end
// icons, the file pill's two-line hover title (filename + location; the
// project cache path never leaks), the renderer context menu (复制路径 · 用
// 默认应用打开 → 关闭 {{title}}), and the flexing titles (no max-width cap).
// ---------------------------------------------------------------------------

describe('POO-585 U10: tab strip — popout icon, hover titles, context menu, flexing titles', () => {
  it('the sidebar 「弹出」 icon is the picture-in-picture glyph (tooltip/aria keys unchanged)', () => {
    mountStrip(createStore(), {}, [makeTab('t1')])
    const popout = screen.getByRole('button', { name: 'browserArea.tabStrip.popOut' })
    expect(popout.querySelector('svg')?.getAttribute('class')).toContain('lucide-picture-in-picture-2')
    // the ＋ keeps its aria VALUE SOURCE key (U11 owns the locale values)
    expect(screen.getByRole('button', { name: 'browserArea.tabStrip.newTab' }).getAttribute('aria-label')).toBe('browserArea.tabStrip.newTab')
  })

  it('file tabs ALWAYS carry the two-line hover title: filename + parent dir (local) — labeled mode included', () => {
    const store = mountStrip(createStore(), {}, [
      makeTab('f1', { kind: 'file-html', title: 'notes.txt', url: '/tmp/sess/notes.txt' }),
    ])
    injectMeasurements(store, 400, { f1: 120 })
    const pill = screen.getByTestId('browser-area-tab-f1')
    expect(pill.getAttribute('title')).toBe('notes.txt\n/tmp/sess')
    // the title span has NO max-width cap anymore (§1-⑥: titles flex)
    const titleSpan = pill.querySelector('span.truncate') as HTMLElement | null
    expect(titleSpan).toBeTruthy()
    expect(titleSpan!.className).not.toContain('max-w-[120px]')
  })

  it('a project file tab\'s hover title is 项目资料库 · vN — NEVER the bound cache path', () => {
    mountStrip(createStore(), {}, [
      makeTab('p1', {
        kind: 'file-html',
        title: '需求说明.md',
        url: '/Users/me/Polo/cache/space/需求说明.md',
        file: { state: 'project', assetId: 'as-1', version: 3, refVersion: 1 },
      }),
    ])
    const pill = screen.getByTestId('browser-area-tab-p1')
    // the key-stub t() resolves the projectAddress key verbatim (the zh VALUE
    // 「项目资料库 · vN」 is the locale's business, not this test's)
    expect(pill.getAttribute('title')).toBe('需求说明.md\nbrowserArea.file.projectAddress')
    expect(pill.getAttribute('title')).not.toContain('/Users/me/Polo')
  })

  it('an entry / unbound-reference tab\'s hover title is the NAME only; web tabs keep the truncation-only behavior', () => {
    mountStrip(createStore(), {}, [
      makeTab('e1', { kind: 'file-html', title: '排期约定', url: 'polo-ref://entry/en-1', file: { state: 'entry', entryId: 'en-1', version: 2 } }),
      // POO-585 复查 (SBH-16/24): an unbound PROJECT reference carries
      // state='project' in the mirror — the marker still wins: name only, no
      // NoVersion 「项目资料库」 line.
      makeTab('u1', { kind: 'file-html', title: '需求说明.md', url: 'polo-ref://project/as-1', file: { state: 'project', assetId: 'as-1', version: null, refVersion: null } }),
      makeTab('w1', { kind: 'web', title: 'Docs', url: 'https://example.com/docs' }),
    ])
    expect(screen.getByTestId('browser-area-tab-e1').getAttribute('title')).toBe('排期约定')
    expect(screen.getByTestId('browser-area-tab-u1').getAttribute('title')).toBe('需求说明.md')
    // web tab: no title in labeled mode (truncation-only, unchanged)
    expect(screen.getByTestId('browser-area-tab-w1').getAttribute('title')).toBeNull()
  })

  it('the file pill\'s context menu: 复制路径 · 用默认应用打开 → divider → 关闭 {{title}}; close rides onCloseTab', async () => {
    const closeCalls: string[] = []
    mountStrip(createStore(), { onCloseTab: (id) => closeCalls.push(id) }, [
      makeTab('f1', { kind: 'file-html', title: 'notes.txt', url: '/tmp/sess/notes.txt' }),
      makeTab('w1'),
    ])
    const written: string[] = []
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { written.push(text) } } })

    fireEvent.contextMenu(screen.getByTestId('browser-area-tab-f1'))
    expect(screen.getByTestId('browser-area-tab-menu-copy-path').textContent).toBe('browserArea.file.copyPath')
    expect(screen.getByTestId('browser-area-tab-menu-open-default-app')).toBeTruthy()
    expect(screen.getByTestId('browser-area-tab-menu-close').textContent).toBe('Close notes.txt')
    // ONE divider between the OS pair and the close (role="separator")
    expect(document.querySelectorAll('[role="separator"]').length).toBe(1)

    act(() => { fireEvent.click(screen.getByTestId('browser-area-tab-menu-copy-path')) })
    expect(written).toEqual(['/tmp/sess/notes.txt'])
    // the toast rides the clipboard promise — one microtask later
    await Promise.resolve()
    expect(toastCalls.success).toBe('browserArea.file.copied')

    // open-external rides the platform actions with the decoded path
    fireEvent.contextMenu(screen.getByTestId('browser-area-tab-f1'))
    act(() => { fireEvent.click(screen.getByTestId('browser-area-tab-menu-open-default-app')) })
    expect(platformActionCalls.some((c) => c.action === 'openFileExternal' && c.path === '/tmp/sess/notes.txt')).toBe(true)

    // close = the same onCloseTab the ✕ rides (Main's confirm chain)
    fireEvent.contextMenu(screen.getByTestId('browser-area-tab-f1'))
    act(() => { fireEvent.click(screen.getByTestId('browser-area-tab-menu-close')) })
    expect(closeCalls).toEqual(['f1'])

    // a WEB tab has NO context menu at all
    fireEvent.contextMenu(screen.getByTestId('browser-area-tab-w1'))
    expect(screen.queryByTestId('browser-area-tab-menu-close')).toBeNull()
    expect(screen.queryByTestId('browser-area-tab-menu-copy-path')).toBeNull()
  })

  it('the context menu withholds BOTH path items from an UNBOUND reference — 关闭 only, no divider (review P1-1: no polo-ref:// marker copies)', () => {
    mountStrip(createStore(), {}, [
      makeTab('u1', { kind: 'file-html', title: '需求说明.md', url: 'polo-ref://project/as-1', file: { state: 'project', assetId: 'as-1', version: null, refVersion: null } }),
    ])
    fireEvent.contextMenu(screen.getByTestId('browser-area-tab-u1'))
    expect(screen.queryByTestId('browser-area-tab-menu-copy-path')).toBeNull()
    expect(screen.queryByTestId('browser-area-tab-menu-open-default-app')).toBeNull()
    expect(screen.getByTestId('browser-area-tab-menu-close')).toBeTruthy()
    expect(document.querySelectorAll('[role="separator"]').length).toBe(0)
  })

  it('the context menu withholds BOTH path items from a FACT ENTRY — 关闭 only, no divider (review P1-1)', () => {
    mountStrip(createStore(), {}, [
      makeTab('e1', { kind: 'file-html', title: '排期约定', url: 'polo-ref://entry/en-1', file: { state: 'entry', entryId: 'en-1', version: 2 } }),
    ])
    fireEvent.contextMenu(screen.getByTestId('browser-area-tab-e1'))
    expect(screen.queryByTestId('browser-area-tab-menu-copy-path')).toBeNull()
    expect(screen.queryByTestId('browser-area-tab-menu-open-default-app')).toBeNull()
    expect(screen.getByTestId('browser-area-tab-menu-close')).toBeTruthy()
    expect(document.querySelectorAll('[role="separator"]').length).toBe(0)
  })

  it('a MISSING tab keeps 复制路径 (the clicked path exists, plan §1.7) but loses 用默认应用打开 (review P3-d)', () => {
    mountStrip(createStore(), {}, [
      makeTab('m1', { kind: 'file-html', title: 'gone.md', url: '/tmp/sess/gone.md', file: { state: 'missing', requestedPath: '/tmp/sess/gone.md', candidates: [], sessionDir: '/tmp/sess' } }),
    ])
    fireEvent.contextMenu(screen.getByTestId('browser-area-tab-m1'))
    expect(screen.getByTestId('browser-area-tab-menu-copy-path')).toBeTruthy()
    expect(screen.queryByTestId('browser-area-tab-menu-open-default-app')).toBeNull()
    expect(screen.getByTestId('browser-area-tab-menu-close')).toBeTruthy()
    expect(document.querySelectorAll('[role="separator"]').length).toBe(1)
  })
})
