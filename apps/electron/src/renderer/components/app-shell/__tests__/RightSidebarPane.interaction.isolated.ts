/**
 * POO-265 U4b — the right sidebar pane renders the conversation's BROWSER
 * AREA (U4a chrome + content over the U2 mirror). Isolated happy-dom
 * interaction coverage of the NEW structure:
 * - area tabs → the two-row header (tab strip + nav row) and the embed
 *   content slot bound to the ACTIVE tab;
 * - no tabs → nothing renders and the pane folds to zero width;
 * - width memory per「本地工作区 id + 会话 id」key + the drag sash;
 * - the CANVAS TAB (POO-265 U5): slot content, tab switch, ⋯ pin menu, close;
 * - collapsed area → zero width, no chrome;
 * - strip / picking actions reach `browserArea.*` / `browserPane.*` with the
 *   area's session as the pick target.
 *
 * Real atoms on a REAL jotai provider store (the pane resolves the provider
 * store — POO-135 r3); @polo-ai/ui loads real component implementations by
 * file path (the barrel's pdfjs worker import is bun-incompatible); motion is
 * a passthrough that exposes the animated width. Run per-file:
 * `bun test ./apps/electron/src/renderer/components/app-shell/__tests__/RightSidebarPane.interaction.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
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

HTMLElement.prototype.scrollIntoView ??= () => {}

// ResizeObserver stubs keep the embed/occlusion effects inert but exercised.
if (typeof (globalThis as any).ResizeObserver === 'undefined') {
  ;(globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

const stubT = (key: string, opts?: Record<string, unknown>) => {
  if (opts && typeof opts.title === 'string') return `Close ${opts.title}`
  if (opts && typeof opts.protocol === 'string') return `${key} ${opts.protocol}`
  return key
}

mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: any) => children ?? null,
}))

// motion.div → plain div (animation props dropped), reduced motion always on;
// the animated width is exposed via data-motion-width and the transition
// channel via data-motion-transition (JSON) — happy-dom never runs the real
// animation, so the instant-fold's `{duration: 0}` frames are pinned through
// this attribute (POO-368 U2 复查: rule 04 covers fold AND resume frames).
const motionTags = new Map<string, any>()
const motionProxy: any = new Proxy({}, {
  get: (_target, tag: string) => {
    if (!motionTags.has(tag)) motionTags.set(tag, (props: Record<string, unknown>) => {
      const { initial: _i, animate: _a, transition: _t, exit: _e, whileHover: _h, whileTap: _p, ...rest } = props
      return (createElement as any)(tag, {
        ...rest,
        'data-motion-width': (_a as { width?: string } | undefined)?.width,
        'data-motion-transition': _t === undefined ? undefined : JSON.stringify(_t),
      })
    })
    return motionTags.get(tag)
  },
})
mock.module('motion/react', () => ({
  motion: motionProxy,
  useReducedMotion: () => true,
  AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
  // POO-450 review (F1 补桩): the pane chain's REAL easing importers
  // (ImageCardStack via the markdown face) link these named exports from the
  // same module — bun's motion build lacks them, so stub them here (no
  // assertion reads them).
  animate: () => ({ stop: () => {} }),
  easeIn: (t: number) => t,
  easeOut: (t: number) => t,
  easeInOut: (t: number) => t,
  mix: (a: number, b: number, t: number) => a + (b - a) * t,
  wrap: (min: number, max: number, v: number) => min + ((((v - min) % (max - min)) + max - min) % (max - min)),
  useMotionValue: (initial: number) => ({ get: () => initial, set: () => {}, on: () => () => {} }),
  useTransform: () => ({ get: () => 0, set: () => {}, on: () => () => {} }),
}))

const toastError = mock((_msg: string, _opts?: unknown) => {})
mock.module('sonner', () => ({
  toast: { success: () => {}, error: toastError, warning: () => {}, info: () => {} },
}))

// The @polo-ai/ui BARREL evaluates a Vite-only pdfjs worker import that bun
// cannot load — replace the barrel while keeping the REAL component
// implementations (same pattern as the U4a component tests).
// U8b: FileTabContent reads the theme through useOptionalTheme; the real
// ThemeContext module evaluates a Vite-only import.meta.glob — an absent
// provider (undefined → light) is the degraded contract (same as the strip test).
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => { throw new Error('useTheme must be used within a ThemeProvider') },
}))
mock.module('@polo-ai/ui', () => {
  const uiRoot = new URL('../../../../../../../packages/ui/src/components/ui/', import.meta.url).pathname
  const { BrowserControls } = require(`${uiRoot}BrowserControls.tsx`)
  const { SimpleDropdown, SimpleDropdownItem } = require(`${uiRoot}SimpleDropdown.tsx`)
  // POO-585 U10: the pane consumes the viewer chrome infra — the REAL
  // registry/portal module by file path (pure react/react-dom); the factory
  // wrapper RECORDS every registry the pane mints (per-area scoping assert).
  const viewerChrome = require(`${new URL('../../../../../../../packages/ui/src/components/overlay/', import.meta.url).pathname}viewer-chrome.tsx`)
  const { createElement } = require('react')
  const Tooltip = ({ children }: any) => children ?? null
  const TooltipTrigger = ({ children }: any) => children ?? null
  const TooltipContent = ({ children }: any) => createElement('div', null, children ?? null)
  // U8b: the pane's content slot now links FileTabContent (built-in viewer)
  // and the nav row's file actions — the same link-time stubs the tab-strip
  // test uses, so the named imports resolve without loading the real barrel.
  const passthrough = (tag: string) => ({ children, content, filePath }: any) => createElement(tag, null, children ?? content ?? filePath ?? null)
  const usePlatform = () => ({ onOpenFileExternal: () => {}, onRevealInFinder: () => {} })
  // POO-449 U2: the electron radix WRAPPERS (dropdown-menu/dialog/popover/
  // context-menu) name-import this from the same barrel — link-time stub, the
  // registration itself is covered by body-layer-families.isolated.tsx.
  const useRegisterBodyLayer = () => {}
  const classifyFile = () => ({ canPreview: true, type: 'text' })
  // U3's FileTabContent imports this from the same barrel — link-time stub
  // only (same pattern as the office passthroughs; no test here exercises
  // the unpreviewable path).
  const isPreviewableFileName = () => true
  const legacyOfficeKind = () => null // POO-449 (U10): the graph imports it (FileTabContent).
  return {
    BrowserControls, SimpleDropdown, SimpleDropdownItem, Tooltip, TooltipTrigger, TooltipContent, useRegisterBodyLayer,
    CodeBlock: passthrough('pre'),
    FullscreenOverlayBaseHeader: passthrough('div'),
    CodePreviewOverlay: passthrough('div'),
    ImagePreviewOverlay: passthrough('div'),
    JSONPreviewOverlay: passthrough('div'),
    PDFPreviewOverlay: passthrough('div'),
    // POO-449 (U5): the real FilePreviewPane now imports the paged PDF
    // viewer and the viewer-state provider from '@polo-ai/ui'.
    PdfPagedViewer: passthrough('div'),
    // POO-450 review (F1 补桩): the FilePreviewPane lazy faces import the busy
    // Spinner from the same barrel — link-time stub only.
    Spinner: passthrough('div'),
    ViewerStateKeyProvider: passthrough('div'),
    Markdown: passthrough('div'),
    // POO-450 (U9): change-highlight helper stubs (the U5 viewer stubs above
    // already cover PdfPagedViewer / ViewerStateKeyProvider).
    applyChangeHighlights: () => {},
    clearChangeHighlights: () => {},
    ensureFileEditorHighlightStyles: () => {},
    findTextRange: () => null,
    revealTextRange: () => {},
    // POO-450 review R6: FilePreviewPane's lazy-face boundary reports through
    // lib/error-reporting, which imports these two chunk helpers from the
    // same barrel — link-time stubs only (no report fires in this suite).
    loadChunkWithFreshUrl: (loader: () => Promise<unknown>) => loader(),
    pickChunkExport: (module: Record<string, unknown>, name: string) => module[name],
    // POO-321 复查 (P2-6): FileTabContent → OfficeDocumentView imports these
    // two office components from the same barrel — without the named exports
    // the whole suite died at link time (`Export named 'OfficeTextVersion'
    // not found`) since ecc274eb8. Passthroughs: no test here opens an office
    // tab (classifyFile → text), only the import must resolve.
    OfficePreview: passthrough('div'),
    OfficeTextVersion: passthrough('div'),
    classifyFile,
    isPreviewableFileName,
    legacyOfficeKind,
    usePlatform,
    // POO-585 U10: the real viewer chrome, with the pane's registry factory
    // wrapped so tests can observe the per-area instances.
    ...viewerChrome,
    createViewerChromeRegistry: () => {
      const registry = viewerChrome.createViewerChromeRegistry()
      createdViewerChromeRegistries.push(registry)
      return registry
    },
  }
})

/** POO-585 U10: every registry the pane/carrier minted, in mint order. */
const createdViewerChromeRegistries: any[] = []

// The pane imports dispatchGenUiAppPin / dispatchGenUiAppPublish from the
// GenUiAppCard module path — capture the dispatched save events here (the ⋯
// menu's contract). The REAL CanvasPaneCard is deliberately NOT mocked (see
// below), so the module's other exports it needs are stubbed at link level.
const pinEvents: unknown[] = []
const publishEvents: unknown[] = []
mock.module('@polo-ai/ui/chat/GenUiAppCard', () => ({
  GENUI_APP_PIN_EVENT: 'craft:pin-genui-app',
  dispatchGenUiAppPin: (detail: unknown) => { pinEvents.push(detail) },
  GENUI_APP_PUBLISH_EVENT: 'craft:publish-genui-app',
  dispatchGenUiAppPublish: (detail: unknown) => { publishEvents.push(detail) },
  // CanvasPane's imports (the guest webview hook and naming helpers — the
  // guest webview itself is out of scope here).
  GENUI_APP_CANVAS_FOCUS_EVENT: 'craft:focus-genui-canvas',
  GENUI_SESSION_ID_PATTERN: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
  buildGenUiAppSrc: (indexPath?: string) => indexPath ?? 'data:text/html,<p>x</p>',
  createMountNonce: () => 'test-nonce',
  getGenUiAppPartition: (sessionId: string | null) => `genui-app-${sessionId ?? 'unknown'}`,
  useGenUiGuestWebview: () => {},
}))

// --- electronAPI capture -------------------------------------------------------

const paneCalls: Record<string, unknown[][]> = {
  embed: [], unembed: [], setEmbedBounds: [], setElementPicking: [], navigate: [],
  canvasEmbed: [], canvasUnembed: [], canvasHide: [], canvasDestroy: [], canvasReload: [], canvasFocus: [],
  findInPage: [], stopFindInPage: [],
}
const areaCalls: Record<string, unknown[][]> = {}

/** POO-449 U3: the ⌘F nudge subscribers (browserArea.onFindRequested). */
const findNudgeSubscribers: Array<(payload: { workspaceId: string | null; sessionId: string }) => void> = []

function capture(record: Record<string, unknown[][]>, name: string) {
  return async (...args: unknown[]) => {
    ;(record[name] ??= []).push(args)
    if (name === 'navigate') return { url: args[1], title: '' }
    return undefined
  }
}

let seededList: unknown[] = []
/** POO-341 「刷新」: Main rejects when the app has no live carrier. */
let canvasReloadRejects = false

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    isChannelAvailable: () => false, // no server RPC in this harness → control support grayed
    browserPane: {
      list: async () => seededList,
      embed: capture(paneCalls, 'embed'),
      unembed: capture(paneCalls, 'unembed'),
      setEmbedBounds: capture(paneCalls, 'setEmbedBounds'),
      setElementPicking: capture(paneCalls, 'setElementPicking'),
      navigate: capture(paneCalls, 'navigate'),
      goBack: capture(paneCalls, 'goBack'),
      goForward: capture(paneCalls, 'goForward'),
      reload: capture(paneCalls, 'reload'),
      stop: capture(paneCalls, 'stop'),
      findInPage: capture(paneCalls, 'findInPage'),
      stopFindInPage: capture(paneCalls, 'stopFindInPage'),
      onStateChanged: (_cb: unknown) => () => {},
      takeWorkspacesRecoveryNotice: async () => null,
      onRemoved: (_cb: unknown) => () => {},
      onElementPickerEvent: (_cb: unknown) => () => {},
      onDownloadEvent: (_cb: unknown) => () => {},
      onOpenRequested: (_cb: unknown) => () => {},
    },
    canvasPane: {
      embed: capture(paneCalls, 'canvasEmbed'),
      unembed: capture(paneCalls, 'canvasUnembed'),
      hide: capture(paneCalls, 'canvasHide'),
      destroy: capture(paneCalls, 'canvasDestroy'),
      focus: capture(paneCalls, 'canvasFocus'),
      reload: async (...args: unknown[]) => {
        paneCalls.canvasReload.push(args)
        if (canvasReloadRejects) throw new Error('Open the canvas before reloading it')
      },
      setEmbedOcclusion: async () => {},
      release: async () => {},
      onStateChanged: (_cb: unknown) => () => {},
    },
    browserArea: {
      list: async () => [],
      openUrl: capture(areaCalls, 'openUrl'),
      openNewTab: capture(areaCalls, 'openNewTab'),
      activateTab: capture(areaCalls, 'activateTab'),
      closeTab: capture(areaCalls, 'closeTab'),
      restoreClosedTab: capture(areaCalls, 'restoreClosedTab'),
      moveTab: capture(areaCalls, 'moveTab'),
      setCollapsed: capture(areaCalls, 'setCollapsed'),
      popOut: capture(areaCalls, 'popOut'),
      returnToSidebar: capture(areaCalls, 'returnToSidebar'),
      focusPopout: capture(areaCalls, 'focusPopout'),
      setActiveSession: capture(areaCalls, 'setActiveSession'),
      setAreaFocus: capture(areaCalls, 'setAreaFocus'),
      setControlSupported: capture(areaCalls, 'setControlSupported'),
      onStateChanged: (_cb: unknown) => () => {},
      onRemoved: (_cb: unknown) => () => {},
      onFlashTab: (_cb: unknown) => () => {},
      onControlChanged: (_cb: unknown) => () => {},
      // POO-449 U3: the ⌘F nudge channel — captured so tests can fire it.
      onFindRequested: (cb: (payload: { workspaceId: string | null; sessionId: string }) => void) => {
        findNudgeSubscribers.push(cb)
        return () => {
          const index = findNudgeSubscribers.indexOf(cb)
          if (index !== -1) findNudgeSubscribers.splice(index, 1)
        }
      },
      onFocusAddressRequested: (_cb: unknown) => () => {},
    },
  },
})

/** Fire the Main-side ⌘F nudge for the area's conversation (U7 decision J). */
function fireFindNudge(sessionId: string = SESSION) {
  for (const subscriber of [...findNudgeSubscribers]) subscriber({ workspaceId: WS, sessionId })
}

const { render, cleanup, fireEvent, act, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
const { Provider, createStore, useStore } = await import('jotai')
const {
  areaKey,
  browserAreaMirrorsAtom,
  makeAgentControl,
  upsertAreaInfo,
} = await import('@/atoms/browser-area')
const { canvasPaneWidthAtomFamily, CANVAS_PANE_DEFAULT_RATIO } = await import('@/atoms/canvas-pane')
const { viewerFindRequestAtomFamily } = await import('@/atoms/viewer-find')
const { browserInstancesMapAtom } = await import('@/atoms/browser-pane')
const { activeElementPickingAtom } = await import('@/atoms/sidebar-browser')
const { RightSidebarPane } = await import('../RightSidebarPane')
const { PANEL_EDGE_INSET } = await import('../panel-constants')
// POO-585 U10: the (mock-resolved) viewer chrome pieces the portal test renders.
const { ViewerChromeProvider, ViewerChromePortal } = await import('@polo-ai/ui')

const WS = 'ws-a'
const SESSION = 'sess-1'
const KEY = areaKey(WS, SESSION)
const WIDTH_KEY = `${WS}:${SESSION}`
const CANVAS_APP = { appId: 'app-1', title: 'Weather Card', indexPath: '/bundles/app-1/index.html', version: 3 }
const CANVAS_APP_B = { appId: 'app-2', title: 'Notes Card', indexPath: '/bundles/app-2/index.html', version: 1 }
// POO-341: one tab PER app — three-segment canvas tab ids.
const CANVAS_TAB_ID = `canvas:${SESSION}:${CANVAS_APP.appId}`
const CANVAS_TAB_ID_B = `canvas:${SESSION}:${CANVAS_APP_B.appId}`

type TabSeed = { id: string; kind?: 'web' | 'file-html' | 'canvas'; role?: 'agent' | 'user'; title?: string; url?: string; app?: { appId: string; title: string; indexPath: string; version?: number } }

function makeTab(seed: TabSeed) {
  return {
    kind: 'web' as const,
    role: 'user' as const,
    title: `Tab ${seed.id}`,
    url: `https://example.com/${seed.id}`,
    ...seed,
  } as never
}

function makeInfo(tabs: TabSeed[], overrides: Record<string, unknown> = {}, sessionId: string = SESSION) {
  return {
    workspaceId: WS,
    remoteWorkspaceId: null,
    sessionId,
    tabs: tabs.map(makeTab),
    activeTabId: tabs[0]?.id ?? null,
    collapsed: false,
    recentlyClosed: [],
    popout: null,
    ...overrides,
  }
}

function seedArea(store: ReturnType<typeof createStore>, tabs: TabSeed[], overrides: Record<string, unknown> = {}, sessionId: string = SESSION) {
  const info = makeInfo(tabs, overrides, sessionId)
  const mirrors = upsertAreaInfo(store.get(browserAreaMirrorsAtom), info as never)
  store.set(browserAreaMirrorsAtom, mirrors)
}

function seedInstance(store: ReturnType<typeof createStore>, id: string, overrides: Record<string, unknown> = {}) {
  const map = new Map(store.get(browserInstancesMapAtom))
  map.set(id, {
    id,
    url: `https://example.com/${id}`,
    title: `Tab ${id}`,
    hostMode: 'embedded',
    isVisible: true,
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    workspaceId: WS,
    ...overrides,
  } as never)
  store.set(browserInstancesMapAtom, map)
}

interface PaneOverrides {
  layoutKey?: string
  getLayoutRect?: () => DOMRect | null
  currentSessionId?: string | null
  activeWorkspaceId?: string | null
  remoteWorkspaceId?: string | null
  filePreview?: React.ReactNode
  filePreviewVisible?: boolean
  visible?: boolean
}

function mountPane(store: ReturnType<typeof createStore>, overrides: PaneOverrides = {}) {
  const props = {
    layoutKey: WIDTH_KEY,
    getLayoutRect: () => null,
    currentSessionId: SESSION,
    activeWorkspaceId: WS,
    remoteWorkspaceId: null,
    visible: true,
    ...overrides,
  }
  return render(createElement(Provider, { store }, createElement(RightSidebarPane, props as never)))
}

function paneWidthPercent(): number {
  const pane = document.querySelector('[data-right-sidebar-pane]') as HTMLElement
  return Number.parseFloat(pane.getAttribute('data-motion-width') ?? '')
}

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  for (const record of [paneCalls, areaCalls]) {
    for (const key of Object.keys(record)) record[key].length = 0
  }
  toastError.mockClear()
  seededList = []
  pinEvents.length = 0
  publishEvents.length = 0
  canvasReloadRejects = false
  createdViewerChromeRegistries.length = 0
  window.localStorage.clear()
})

describe('RightSidebarPane renders the browser area (POO-265 U4b)', () => {
  it('area tabs render the two-row header and the embed slot bound to the ACTIVE tab', async () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }, { id: 't2' }])
    seedInstance(store, 't1')

    const view = mountPane(store)

    expect(view.getByTestId('browser-area-chrome')).toBeTruthy()
    expect(view.getByTestId('browser-area-tab-strip')).toBeTruthy()
    expect(view.getAllByRole('tab')).toHaveLength(2)
    expect(view.getByTestId('browser-area-nav-row')).toBeTruthy()
    const slot = view.getByTestId('browser-area-content-web')
    expect(slot.getAttribute('data-embed-tab-id')).toBe('t1')

    // The active web tab is embedded at the slot's bounds (happy-dom rects
    // are zero-sized — the embed call itself is the contract here).
    await act(async () => {})
    expect(paneCalls.embed.map((args) => args[0])).toContain('t1')
  })

  it('no tabs → no chrome, no content, zero width', () => {
    const store = createStore()
    const view = mountPane(store)

    expect(view.queryByTestId('browser-area-chrome')).toBeNull()
    expect(view.queryByTestId('browser-area-content-web')).toBeNull()
    expect(view.queryByTestId('native-canvas-surface')).toBeNull()
    const pane = document.querySelector('[data-right-sidebar-pane]') as HTMLElement
    expect(pane.getAttribute('data-motion-width')).toBe('0%')
  })

  it('a file-preview slot keeps precedence over the area (legacy slot until U8)', () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }])
    const view = mountPane(store, {
      filePreview: createElement('div', { 'data-testid': 'file-preview-slot' }, 'preview'),
      filePreviewVisible: true,
    })

    expect(view.getByTestId('file-preview-slot')).toBeTruthy()
    expect(view.queryByTestId('browser-area-chrome')).toBeNull()
  })

  it('U5: an active app tab renders the area chrome AND the canvas slot carrier', () => {
    const store = createStore()
    seedArea(store, [
      { id: 't-web', title: 'Docs', url: 'https://example.com/docs' },
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
    ], { activeTabId: CANVAS_TAB_ID })

    const view = mountPane(store)
    expect(view.getByTestId('browser-area-chrome')).toBeTruthy()
    expect(view.getByRole('tab', { name: 'Weather Card' })).toBeTruthy()
    // The canvas slot renders the carrier; no 「画布 | 浏览器」switch strip and
    // no pop-out entry exist anywhere (Spec D10).
    expect(view.getByTestId('native-canvas-surface')).toBeTruthy()
    expect(view.queryByTestId('right-pane-tabs')).toBeNull()
    // Address bar shows the app title + version read-only.
    expect(view.getByTestId('browser-area-address-readonly').textContent).toContain('Weather Card')
    expect(view.getByTestId('browser-area-canvas-version').textContent).toBe('v3')
    // ⋯ menu exists on the app tab (the POO-341 four items live in it).
    expect(view.getByTestId('browser-area-canvas-menu')).toBeTruthy()
  })

  // ---------------------------------------------------------------------------
  // POO-585 U10 — the tabbed-host contract: the pane mints ONE viewer chrome
  // registry per AREA, the file tab's row 2 carries the controls outlet, and
  // a viewer-side portal (same registry) teleports INTO that outlet.
  // ---------------------------------------------------------------------------

  it('POO-585: a file tab renders the row-2 controls outlet; a web tab does not', () => {
    const store = createStore()
    seedArea(store, [
      { id: 'f1', kind: 'file-html', title: 'report.html', url: 'polo-file://local/tmp/report.html' },
    ])
    const view = mountPane(store)
    expect(createdViewerChromeRegistries).toHaveLength(1)
    const outlet = view.getByTestId('browser-area-row2-controls')
    // the outlet lives INSIDE row 2 (the nav row), before the ⋯
    expect(view.getByTestId('browser-area-nav-row').contains(outlet)).toBe(true)
    view.unmount()

    const webStore = createStore()
    seedArea(webStore, [{ id: 'w1', title: 'Docs', url: 'https://example.com/docs' }])
    const webView = mountPane(webStore)
    expect(webView.getByTestId('browser-area-nav-row')).toBeTruthy()
    expect(webView.queryByTestId('browser-area-row2-controls')).toBeNull()
  })

  it('POO-585: a viewer-side ViewerChromePortal with the pane\'s registry teleports INTO the row-2 outlet', () => {
    const store = createStore()
    seedArea(store, [
      { id: 'f1', kind: 'file-html', title: 'report.html', url: 'polo-file://local/tmp/report.html' },
    ])
    const view = mountPane(store)
    const registry = createdViewerChromeRegistries[0]
    expect(registry).toBeTruthy()
    // The outlet registered itself on THIS registry (setOutlet ran).
    // A standalone viewer tree sharing the registry portals into it — the
    // same mechanism FileTabContent's viewers use under the Provider.
    const probe = render(createElement(ViewerChromeProvider, {
      registry,
      children: createElement(ViewerChromePortal, null, createElement('div', { 'data-testid': 'poo585-portal-probe' }, 'controls')),
    }))
    const outlet = view.getByTestId('browser-area-row2-controls')
    expect(outlet.querySelector('[data-testid="poo585-portal-probe"]')).toBeTruthy()
    probe.unmount()
    view.unmount()
  })

  it('POO-585: a conversation switch mints a NEW registry for the next area (stale caps cannot leak across)', async () => {
    const store = createStore()
    seedArea(store, [
      { id: 'f1', kind: 'file-html', title: 'report.html', url: 'polo-file://local/tmp/report.html' },
    ])
    const view = mountPane(store)
    const firstRegistry = createdViewerChromeRegistries[0]
    seedArea(store, [
      { id: 'g1', kind: 'file-html', title: 'other.md', url: '/tmp/sess/other.md' },
    ], {}, 'sess-2')
    view.rerender(createElement(Provider, { store }, createElement(RightSidebarPane, {
      layoutKey: 'ws-a:sess-2', getLayoutRect: () => null,
      currentSessionId: 'sess-2', activeWorkspaceId: WS, remoteWorkspaceId: null, visible: true,
    } as never)))
    await act(async () => {})
    expect(createdViewerChromeRegistries.length).toBeGreaterThanOrEqual(2)
    expect(createdViewerChromeRegistries[createdViewerChromeRegistries.length - 1]).not.toBe(firstRegistry)
  })

  it('POO-341: switching between two app tabs REMOUNTS the carrier host per tab and only unembeds (never destroys)', async () => {
    const store = createStore()
    seedArea(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
      { id: CANVAS_TAB_ID_B, kind: 'canvas', title: 'Notes Card', url: '', app: CANVAS_APP_B },
      { id: 't-web', title: 'Docs', url: 'https://example.com/docs' },
    ], { activeTabId: CANVAS_TAB_ID })
    const view = mountPane(store)
    expect(view.getByTestId('native-canvas-surface')).toBeTruthy()

    // Tag app-1's host element; a keyed remount must hand back a NEW node.
    const surfaceA = document.querySelector('[data-testid="native-canvas-surface"]') as HTMLElement
    ;(surfaceA as HTMLElement & { __poo341?: string }).__poo341 = 'app-1'
    expect(paneCalls.canvasUnembed).toEqual([])
    expect(paneCalls.canvasDestroy).toEqual([])

    // A → B: app-1's keyed host unmounts (its cleanup unembeds the mounted
    // carrier — Main keeps the guest alive), app-2's own host mounts.
    seedArea(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
      { id: CANVAS_TAB_ID_B, kind: 'canvas', title: 'Notes Card', url: '', app: CANVAS_APP_B },
      { id: 't-web', title: 'Docs', url: 'https://example.com/docs' },
    ], { activeTabId: CANVAS_TAB_ID_B })
    await act(async () => {})
    expect(view.getByTestId('native-canvas-surface')).toBeTruthy()
    const surfaceB = document.querySelector('[data-testid="native-canvas-surface"]') as HTMLElement
    expect((surfaceB as HTMLElement & { __poo341?: string }).__poo341).toBeUndefined()
    // r1 Minor-12: the cleanup unembeds with the component's OWN appId — the
    // session-wide spelling would yield a sibling app's freshly mounted carrier.
    expect(paneCalls.canvasUnembed).toEqual([[SESSION, CANVAS_APP.appId]])
    expect(paneCalls.canvasDestroy).toEqual([])

    // B → web tab → back to B: only unembeds, still no destroy — the guest
    // state survives the web tab in between.
    seedArea(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
      { id: CANVAS_TAB_ID_B, kind: 'canvas', title: 'Notes Card', url: '', app: CANVAS_APP_B },
      { id: 't-web', title: 'Docs', url: 'https://example.com/docs' },
    ], { activeTabId: 't-web' })
    await act(async () => {})
    expect(view.queryByTestId('browser-area-content-canvas')).toBeNull()
    expect(view.queryByTestId('native-canvas-surface')).toBeNull()

    seedArea(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
      { id: CANVAS_TAB_ID_B, kind: 'canvas', title: 'Notes Card', url: '', app: CANVAS_APP_B },
      { id: 't-web', title: 'Docs', url: 'https://example.com/docs' },
    ], { activeTabId: CANVAS_TAB_ID_B })
    await act(async () => {})
    expect(view.getByTestId('native-canvas-surface')).toBeTruthy()
    expect(paneCalls.canvasUnembed).toEqual([[SESSION, CANVAS_APP.appId], [SESSION, CANVAS_APP_B.appId]])
    expect(paneCalls.canvasDestroy).toEqual([])
  })

  it('POO-341: the A→B→web→B embed sequence re-embeds B (never A) when the web tab hands back', async () => {
    // happy-dom rects are zero-sized, which the carrier's bounds report
    // legitimately skips (< 1px guard) — give the surface a REAL rect so the
    // canvasPane.embed calls actually fire and the sequence is observable.
    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.getAttribute?.('data-testid') === 'native-canvas-surface') {
        return { x: 10, y: 20, width: 640, height: 480, top: 20, left: 10, right: 650, bottom: 500 } as DOMRect
      }
      return originalGetBoundingClientRect.call(this)
    }
    try {
      const store = createStore()
      seedArea(store, [
        { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
        { id: CANVAS_TAB_ID_B, kind: 'canvas', title: 'Notes Card', url: '', app: CANVAS_APP_B },
        { id: 't-web', title: 'Docs', url: 'https://example.com/docs' },
      ], { activeTabId: CANVAS_TAB_ID })
      const view = mountPane(store)
      await act(async () => {})
      // A active: embed carries the app identity (second arg), not just the session.
      expect(paneCalls.canvasEmbed.map((args) => (args[1] as { appId: string }).appId)).toEqual([CANVAS_APP.appId])

      // A → B: B's carrier embeds; A only unembeds.
      seedArea(store, [
        { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
        { id: CANVAS_TAB_ID_B, kind: 'canvas', title: 'Notes Card', url: '', app: CANVAS_APP_B },
        { id: 't-web', title: 'Docs', url: 'https://example.com/docs' },
      ], { activeTabId: CANVAS_TAB_ID_B })
      await act(async () => {})
      expect(paneCalls.canvasEmbed.map((args) => (args[1] as { appId: string }).appId)).toEqual([CANVAS_APP.appId, CANVAS_APP_B.appId])

      // B → web tab: unembed, no embed.
      seedArea(store, [
        { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
        { id: CANVAS_TAB_ID_B, kind: 'canvas', title: 'Notes Card', url: '', app: CANVAS_APP_B },
        { id: 't-web', title: 'Docs', url: 'https://example.com/docs' },
      ], { activeTabId: 't-web' })
      await act(async () => {})
      expect(paneCalls.canvasEmbed).toHaveLength(2)
      expect(paneCalls.canvasUnembed).toEqual([[SESSION, CANVAS_APP.appId], [SESSION, CANVAS_APP_B.appId]])

      // web → B: the re-embed is B — NOT a stale A carrier.
      seedArea(store, [
        { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
        { id: CANVAS_TAB_ID_B, kind: 'canvas', title: 'Notes Card', url: '', app: CANVAS_APP_B },
        { id: 't-web', title: 'Docs', url: 'https://example.com/docs' },
      ], { activeTabId: CANVAS_TAB_ID_B })
      await act(async () => {})
      expect(paneCalls.canvasEmbed.map((args) => (args[1] as { appId: string }).appId)).toEqual([
        CANVAS_APP.appId, CANVAS_APP_B.appId, CANVAS_APP_B.appId,
      ])
      expect(view.getByTestId('native-canvas-surface')).toBeTruthy()
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect
    }
  })

  it('U5: closing the canvas tab asks Main (the AI-in-use confirm lives there) via closeTab on the derived id', async () => {
    const store = createStore()
    seedArea(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
      { id: 't-web', title: 'Docs', url: 'https://example.com/docs' },
    ], { activeTabId: CANVAS_TAB_ID })
    const view = mountPane(store)

    fireEvent.click(view.getByRole('button', { name: 'Close Weather Card' }))
    await act(async () => {})
    expect(areaCalls.closeTab).toEqual([[{ sessionId: SESSION, tabId: CANVAS_TAB_ID }]])
  })

  /** Open the app tab ⋯ menu (SimpleDropdown keyboard contract) and click an item by test id. */
  async function openCanvasMenuAndClick(view: ReturnType<typeof render>, itemId: string) {
    const trigger = view.getByTestId('browser-area-canvas-menu')
    await act(async () => { fireEvent.keyDown(trigger, { key: 'Enter' }) })
    await waitFor(() => expect(document.querySelector(`[data-testid="${itemId}"]`)).toBeTruthy())
    await act(async () => { fireEvent.click(document.querySelector(`[data-testid="${itemId}"]`)!) })
    await act(async () => {})
  }

  it('POO-341: the ⋯ menu 「保存到本机」 dispatches the shared save-to-device event', async () => {
    const store = createStore()
    seedArea(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
    ])
    const view = mountPane(store)

    await openCanvasMenuAndClick(view, 'browser-area-canvas-menu-save-device')
    expect(pinEvents).toEqual([{
      requestId: expect.any(String),
      sessionId: SESSION,
      appId: CANVAS_APP.appId,
      title: CANVAS_APP.title,
      indexPath: CANVAS_APP.indexPath,
      version: CANVAS_APP.version,
    }])
  })

  it('POO-341: the ⋯ menu 「保存到空间」 dispatches the shared publish event', async () => {
    const store = createStore()
    seedArea(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
    ])
    const view = mountPane(store)

    await openCanvasMenuAndClick(view, 'browser-area-canvas-menu-save-space')
    // POO-539 (Q10-B): both save dispatches carry indexPath/version so the
    // unified save-to-space chain can rebuild the local identity.
    expect(publishEvents).toEqual([{
      requestId: expect.any(String),
      sessionId: SESSION,
      appId: CANVAS_APP.appId,
      title: CANVAS_APP.title,
      indexPath: CANVAS_APP.indexPath,
      version: CANVAS_APP.version,
    }])
    expect(pinEvents).toEqual([])
  })

  it('POO-341: the ⋯ menu 「刷新」 reloads the carrier per app; a rejection falls back to a re-embed remount', async () => {
    const store = createStore()
    seedArea(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
    ])
    const view = mountPane(store)
    expect(paneCalls.canvasUnembed).toEqual([])

    // Success path: reload rides (sessionId, app) — no remount, no unembed.
    await openCanvasMenuAndClick(view, 'browser-area-canvas-menu-refresh')
    expect(paneCalls.canvasReload).toEqual([[SESSION, CANVAS_APP]])
    expect(paneCalls.canvasUnembed).toEqual([])

    // Carrier missing (Main rejects) → the fallback remounts the keyed host:
    // the old surface's cleanup unembeds, the fresh one re-embeds from
    // bounds. Never a raw error.
    canvasReloadRejects = true
    const surfaceBefore = document.querySelector('[data-testid="native-canvas-surface"]') as HTMLElement
    ;(surfaceBefore as HTMLElement & { __poo341?: string }).__poo341 = 'before'
    await openCanvasMenuAndClick(view, 'browser-area-canvas-menu-refresh')
    const surfaceAfter = document.querySelector('[data-testid="native-canvas-surface"]') as HTMLElement
    expect(surfaceAfter).toBeTruthy()
    expect((surfaceAfter as HTMLElement & { __poo341?: string }).__poo341).toBeUndefined()
    // r1 Minor-12: the cleanup unembeds with the component's OWN appId — the
    // session-wide spelling would yield a sibling app's freshly mounted carrier.
    expect(paneCalls.canvasUnembed).toEqual([[SESSION, CANVAS_APP.appId]])
  })

  it('POO-341: the ⋯ menu 「回到对话中显示」 closes THIS tab through the ✕ close path', async () => {
    const store = createStore()
    seedArea(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
      { id: 't-web', title: 'Docs', url: 'https://example.com/docs' },
    ], { activeTabId: CANVAS_TAB_ID })
    const view = mountPane(store)

    await openCanvasMenuAndClick(view, 'browser-area-canvas-menu-back-to-chat')
    expect(areaCalls.closeTab).toEqual([[{ sessionId: SESSION, tabId: CANVAS_TAB_ID }]])
  })

  it('U5: an ACTIVE canvas tab + collapsed area folds the pane to 0% with no slot (the carrier unmounts, Main keeps it)', async () => {
    const store = createStore()
    seedArea(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
    ])
    const view = mountPane(store)
    expect(view.getByTestId('native-canvas-surface')).toBeTruthy()

    // Collapse (Spec D4: tabs stay alive) — the canvas carrier unmounts
    // (NativeCanvasSurface's cleanup runs canvasPane.unembed) and Main keeps
    // the guest alive for the next activation; nothing renders meanwhile.
    seedArea(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
    ], { collapsed: true })
    await act(async () => {})
    const pane = document.querySelector('[data-right-sidebar-pane]') as HTMLElement
    expect(pane.getAttribute('data-motion-width')).toBe('0%')
    expect(view.queryByTestId('browser-area-chrome')).toBeNull()
    expect(view.queryByTestId('browser-area-content-canvas')).toBeNull()
    expect(view.queryByTestId('native-canvas-surface')).toBeNull()
    expect(paneCalls.canvasDestroy).toEqual([])
  })

  it('U5 (M6 shape): a file preview + a COLLAPSED area shows only the file slot — no chrome, no embed', () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }], { collapsed: true })
    const view = mountPane(store, {
      filePreview: createElement('div', { 'data-testid': 'file-preview-slot' }, 'preview'),
      filePreviewVisible: true,
    })
    expect(view.getByTestId('file-preview-slot')).toBeTruthy()
    expect(view.queryByTestId('browser-area-chrome')).toBeNull()
    expect(view.queryByTestId('browser-area-content-web')).toBeNull()
  })

  it('collapsed area folds the pane to zero width and renders no chrome', () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }], { collapsed: true })
    const view = mountPane(store)

    const pane = document.querySelector('[data-right-sidebar-pane]') as HTMLElement
    expect(pane.getAttribute('data-motion-width')).toBe('0%')
    expect(view.queryByTestId('browser-area-chrome')).toBeNull()
    expect(view.queryByTestId('browser-area-content-web')).toBeNull()
  })

  it('popped-out area (popout ≠ null, U6 carrier) folds the pane like a collapse', () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }], { popout: {} as never })
    const view = mountPane(store)

    const pane = document.querySelector('[data-right-sidebar-pane]') as HTMLElement
    expect(pane.getAttribute('data-motion-width')).toBe('0%')
    expect(view.queryByTestId('browser-area-chrome')).toBeNull()
  })
})

describe('RightSidebarPane width memory and sash (Spec D1)', () => {
  it('remembers the width per「本地工作区 id + 会话 id」key and falls back to the default', () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }])

    const first = mountPane(store)
    const pane = document.querySelector('[data-right-sidebar-pane]') as HTMLElement
    expect(pane.getAttribute('data-motion-width')).toBe(`${CANVAS_PANE_DEFAULT_RATIO * 100}%`)
    first.rerender(createElement(Provider, { store }, createElement(RightSidebarPane, {
      layoutKey: WIDTH_KEY, getLayoutRect: () => null,
      currentSessionId: SESSION, activeWorkspaceId: WS, remoteWorkspaceId: null, visible: true,
    } as never)))

    // Drag-free width change through the atom (what the sash writes).
    store.set(canvasPaneWidthAtomFamily(WIDTH_KEY), 0.6)
    first.rerender(createElement(Provider, { store }, createElement(RightSidebarPane, {
      layoutKey: WIDTH_KEY, getLayoutRect: () => null,
      currentSessionId: SESSION, activeWorkspaceId: WS, remoteWorkspaceId: null, visible: true,
    } as never)))
    expect((document.querySelector('[data-right-sidebar-pane]') as HTMLElement).getAttribute('data-motion-width')).toBe('60%')
    first.unmount()

    // Another conversation's key starts at the default, not the remembered one
    // (that conversation's area has a tab of its own, so the pane is visible).
    seedArea(store, [{ id: 't2', title: 'Other', url: 'https://example.com/2' }], {}, 'sess-2')
    const second = mountPane(store, { layoutKey: 'ws-a:sess-2', currentSessionId: 'sess-2' })
    expect(paneWidthPercent()).toBe(45)
    second.unmount()

    // Returning to the first conversation restores its remembered ratio.
    mountPane(store)
    expect(paneWidthPercent()).toBe(60)
  })

  it('POO-341: a fresh conversation key starts from the localStorage ratio (restart restore)', () => {
    // Seed the persisted width BEFORE the first family access for this key —
    // exactly what a restarted app sees.
    window.localStorage.setItem(`craft-right-pane-layout:ws-a:sess-w`, JSON.stringify(0.55))
    const store = createStore()
    seedArea(store, [{ id: 't-w', title: 'Other', url: 'https://example.com/w' }], {}, 'sess-w')

    mountPane(store, { layoutKey: 'ws-a:sess-w', currentSessionId: 'sess-w' })
    expect(paneWidthPercent()).toBeCloseTo(55, 5)
  })

  it('POO-341: width changes persist to localStorage under the per-conversation key (debounced)', async () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }])
    const view = mountPane(store)

    // What the sash / keyboard paths write through (the width atom).
    store.set(canvasPaneWidthAtomFamily(WIDTH_KEY), 0.58)
    await act(async () => {})
    // Debounce window (300ms) + slack.
    await new Promise((resolve) => setTimeout(resolve, 420))
    expect(window.localStorage.getItem('craft-right-pane-layout:ws-a:sess-1')).toBe('0.58')
    view.unmount()
  })

  it('POO-341 r2: an unmount inside the debounce window FLUSHES the pending width (it is not dropped)', async () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }])
    const view = mountPane(store)
    store.set(canvasPaneWidthAtomFamily(WIDTH_KEY), 0.62)
    await act(async () => {})
    // Unmount BEFORE the 300ms debounce lands — the cleanup must flush the
    // pending write, not cancel it away.
    view.unmount()
    expect(window.localStorage.getItem('craft-right-pane-layout:ws-a:sess-1')).toBe('0.62')
  })

  it('POO-341 r2: a conversation switch inside the debounce window flushes under the OLD key', async () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }])
    seedArea(store, [{ id: 't9', title: 'Other', url: 'https://example.com/9' }], {}, 'sess-2')
    const view = mountPane(store)
    store.set(canvasPaneWidthAtomFamily(WIDTH_KEY), 0.66)
    await act(async () => {})
    // Switch conversations before the debounce lands: the pending write must
    // land under the key it was scheduled for (sess-1), not the new one.
    view.rerender(createElement(Provider, { store }, createElement(RightSidebarPane, {
      layoutKey: 'ws-a:sess-2', getLayoutRect: () => null,
      currentSessionId: 'sess-2', activeWorkspaceId: WS, remoteWorkspaceId: null, visible: true,
    } as never)))
    expect(window.localStorage.getItem('craft-right-pane-layout:ws-a:sess-1')).toBe('0.66')
    view.unmount()
  })

  it('POO-341 r2: consecutive ratio changes land exactly ONE write (a drag cannot flush per mousemove)', async () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }])
    const view = mountPane(store)
    // Three ratio changes inside one debounce window — the drag shape. The
    // pre-fix (r2 Nit-3) cleanup flushed on EVERY ratio change, so the FIRST
    // change was already synchronously on disk here.
    store.set(canvasPaneWidthAtomFamily(WIDTH_KEY), 0.5)
    await act(async () => {})
    expect(window.localStorage.getItem('craft-right-pane-layout:ws-a:sess-1')).toBeNull()
    store.set(canvasPaneWidthAtomFamily(WIDTH_KEY), 0.55)
    store.set(canvasPaneWidthAtomFamily(WIDTH_KEY), 0.6)
    await act(async () => {})
    // Still nothing: the changes only (re)schedule the one debounced write.
    expect(window.localStorage.getItem('craft-right-pane-layout:ws-a:sess-1')).toBeNull()
    // Debounce window (300ms) + slack: the single debounced write, carrying
    // the LAST ratio.
    await new Promise((resolve) => setTimeout(resolve, 420))
    expect(window.localStorage.getItem('craft-right-pane-layout:ws-a:sess-1')).toBe('0.6')
    view.unmount()
  })

  it('dragging the sash converts pointer x into a clamped ratio of the shell row', async () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }])
    const rect = { right: 1200, width: 1100, top: 0, left: 0, bottom: 800 } as DOMRect
    const view = mountPane(store, { getLayoutRect: () => rect })

    const sash = view.getByRole('separator')
    fireEvent.mouseDown(sash, { button: 0 })

    const expected = (clientX: number) => {
      const ratio = (rect.right - PANEL_EDGE_INSET - clientX) / (rect.width - PANEL_EDGE_INSET)
      return Math.min(0.7, Math.max(0.25, ratio)) * 100
    }

    await act(async () => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 650 }))
    })
    expect(paneWidthPercent()).toBeCloseTo(expected(650), 5)

    await act(async () => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 100 }))
    })
    // Clamped to the 0.7 max (Spec D1).
    expect(paneWidthPercent()).toBeCloseTo(70, 5)

    await act(async () => {
      window.dispatchEvent(new MouseEvent('mouseup'))
    })
  })
})

describe('RightSidebarPane area actions and picking (POO-265 U4b)', () => {
  it('strip actions reach browserArea: activate / close / ＋ / collapse', async () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }, { id: 't2' }])
    const view = mountPane(store)

    fireEvent.click(view.getByRole('tab', { name: 'Tab t2' }))
    fireEvent.click(view.getByRole('button', { name: 'Close Tab t2' }))
    fireEvent.click(view.getByRole('button', { name: 'browserArea.tabStrip.newTab' }))
    fireEvent.click(view.getByRole('button', { name: 'browserArea.tabStrip.collapse' }))

    await act(async () => {})
    expect(areaCalls.activateTab).toEqual([[{ sessionId: SESSION, tabId: 't2' }]])
    expect(areaCalls.closeTab).toEqual([[{ sessionId: SESSION, tabId: 't2' }]])
    expect(areaCalls.openNewTab).toEqual([[{ sessionId: SESSION }]])
    expect(areaCalls.setCollapsed).toEqual([[{ sessionId: SESSION, collapsed: true }]])
  })

  it('U6: the strip\'s 「弹出」 requests a MANUAL popOut (user intent — the carrier may focus)', async () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }])
    const view = mountPane(store)

    fireEvent.click(view.getByRole('button', { name: 'browserArea.tabStrip.popOut' }))
    await act(async () => {})
    expect(areaCalls.popOut).toEqual([[{ sessionId: SESSION, manual: true }]])
  })

  it('reflects the armed picker on the active web tab (aria-pressed); the click itself is wired by the U4a fix round', async () => {
    // U4a r1 coordination: the pick button's onClick lands with the U4a fix
    // merge — this file asserts only the PANE side of the contract (the armed
    // atom is reflected on the active web tab; leaving the tab disarms).
    const store = createStore()
    seedArea(store, [{ id: 't1' }])
    store.set(activeElementPickingAtom, { instanceId: 't1', targetSessionId: SESSION, originSessionId: SESSION })

    const view = mountPane(store)
    const pick = view.getByTestId('browser-area-pick-element') as HTMLButtonElement
    expect(pick.getAttribute('aria-pressed')).toBe('true')
  })

  it('leaving the armed tab (active-tab switch) disarms the picker', async () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }, { id: 't2' }], { activeTabId: 't1' })
    store.set(activeElementPickingAtom, { instanceId: 't1', targetSessionId: SESSION, originSessionId: SESSION })

    mountPane(store)
    seedArea(store, [{ id: 't1' }, { id: 't2' }], { activeTabId: 't2' })

    await act(async () => {})
    expect(store.get(activeElementPickingAtom)).toBeNull()
    expect(paneCalls.setElementPicking).toContainEqual(['t1', false])
  })

  it('topology guard: the pane resolves the PROVIDER store, not getDefaultStore', () => {
    let probe: unknown
    function StoreProbe() {
      probe = useStore()
      return null
    }
    const store = createStore()
    render(createElement(Provider, { store }, createElement(StoreProbe)))
    const { getDefaultStore } = require('jotai')
    expect(probe).toBeTruthy()
    expect(probe).toBe(store)
    expect(probe).not.toBe(getDefaultStore())
  })
})

// ---------------------------------------------------------------------------
// POO-368 U2 — the suspension channel: multi-source park/restore for the
// three native hosts, the instant fold (rule 04), the ghost-embed guard
// (Q5), and the disarm-on-suspend rule. Sources are driven through the SAME
// provider store the pane reads (real atoms; the drawer writer keeps its own
// raw atom — covered in atoms/__tests__/right-pane-suspension.test.ts).
// ---------------------------------------------------------------------------
const {
  rightPaneNativeSuspendAtom,
  rightPaneProjectOverlaySuspendAtom,
  rightPaneSurfaceHiddenSuspendAtom,
} = await import('@/atoms/right-pane-suspension')

describe('POO-368 U2 — suspension channel', () => {
  it('surface hidden (B): the web slot parks (explicit unembed), the pane folds to zero instantly, and no zero-size bounds report is ever sent', async () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }])
    seedInstance(store, 't1')

    const view = mountPane(store)
    await act(async () => {})
    expect(paneCalls.embed.map((args) => args[0])).toContain('t1')
    // Animation-edge 0×0 reports stay swallowed by the slot's <1px guard —
    // happy-dom rects are zero, so the report channel must be silent.
    expect(paneCalls.setEmbedBounds).toEqual([])

    store.set(rightPaneSurfaceHiddenSuspendAtom, true)
    await act(async () => {})

    // Content slot AND chrome are gone (no empty chrome), pane folded.
    expect(view.queryByTestId('browser-area-content-web')).toBeNull()
    expect(view.queryByTestId('browser-area-chrome')).toBeNull()
    const pane = document.querySelector('[data-right-sidebar-pane]') as HTMLElement
    expect(pane.getAttribute('data-motion-width')).toBe('0%')
    // The fold is the INSTANT channel (no 270ms spring) — asserted via the
    // pane's instant-fold marker AND the exposed 0ms transition.
    expect(pane.getAttribute('data-right-sidebar-instant-fold')).toBe('true')
    expect(pane.getAttribute('data-motion-transition')).toBe(JSON.stringify({ duration: 0 }))
    // The suspension path is the EXPLICIT park channel, not a bounds report.
    expect(paneCalls.unembed).toContainEqual(['t1'])
    expect(paneCalls.setEmbedBounds).toEqual([])
    view.unmount()
  })

  it('surface visible again: the same-frame resume re-expands WITHOUT an animation and re-embeds the web tab', async () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }])
    seedInstance(store, 't1')

    const view = mountPane(store)
    await act(async () => {})
    store.set(rightPaneSurfaceHiddenSuspendAtom, true)
    await act(async () => {})
    store.set(rightPaneSurfaceHiddenSuspendAtom, false)
    await act(async () => {})

    // Resume frame: full width again AND still flagged instant (no spring) —
    // the resume render rides the SAME 0ms channel as the fold.
    const pane = document.querySelector('[data-right-sidebar-pane]') as HTMLElement
    expect(pane.getAttribute('data-motion-width')).toBe('45%')
    expect(pane.getAttribute('data-right-sidebar-instant-fold')).toBe('true')
    expect(pane.getAttribute('data-motion-transition')).toBe(JSON.stringify({ duration: 0 }))
    // The content slot remounted and re-issued the embed.
    expect(view.getByTestId('browser-area-content-web')).toBeTruthy()
    const embedCount = paneCalls.embed.filter((args) => args[0] === 't1').length
    expect(embedCount).toBeGreaterThanOrEqual(2)

    // A LATER render of the SAME instance (the ref flips after commit, so the
    // marker lingers until the next re-render) leaves the instant channel:
    // the animation restores to the reduced-motion tween (the harness pins
    // useReducedMotion → true; the spring path is the same non-0ms channel).
    store.set(rightPaneNativeSuspendAtom, true)
    await act(async () => {})
    store.set(rightPaneNativeSuspendAtom, false)
    await act(async () => {})
    const paneAfter = document.querySelector('[data-right-sidebar-pane]') as HTMLElement
    expect(paneAfter.getAttribute('data-right-sidebar-instant-fold')).toBeNull()
    expect(paneAfter.getAttribute('data-motion-transition')).toBe(
      JSON.stringify({ type: 'tween', duration: 0.12 }),
    )
    view.unmount()
  })

  it('project overlay (C) folds the pane the same instant way', async () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }])
    seedInstance(store, 't1')

    const view = mountPane(store)
    await act(async () => {})
    expect(view.getByTestId('browser-area-content-web')).toBeTruthy()

    store.set(rightPaneProjectOverlaySuspendAtom, true)
    await act(async () => {})
    expect(view.queryByTestId('browser-area-content-web')).toBeNull()
    const pane = document.querySelector('[data-right-sidebar-pane]') as HTMLElement
    expect(pane.getAttribute('data-motion-width')).toBe('0%')
    expect(pane.getAttribute('data-right-sidebar-instant-fold')).toBe('true')
    view.unmount()
  })

  it('members drawer (A) withdraws the content but does NOT fold the pane (现状)', async () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }])
    seedInstance(store, 't1')

    const view = mountPane(store)
    await act(async () => {})
    expect(view.getByTestId('browser-area-content-web')).toBeTruthy()

    store.set(rightPaneNativeSuspendAtom, true)
    await act(async () => {})

    // Native content parked through the explicit channel…
    expect(view.queryByTestId('browser-area-content-web')).toBeNull()
    expect(paneCalls.unembed).toContainEqual(['t1'])
    // …but the pane keeps its width and its chrome (drawer = modal overlay
    // over an unchanged layout), and no fold marker appears.
    expect(view.getByTestId('browser-area-chrome')).toBeTruthy()
    const pane = document.querySelector('[data-right-sidebar-pane]') as HTMLElement
    expect(pane.getAttribute('data-motion-width')).toBe('45%')
    expect(pane.getAttribute('data-right-sidebar-instant-fold')).toBeNull()
    view.unmount()
  })

  it('canvas host (U5 carrier): suspension unembeds the carrier, resume re-embeds it (no destroy)', async () => {
    const store = createStore()
    seedArea(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
    ], { activeTabId: CANVAS_TAB_ID })

    const view = mountPane(store)
    await act(async () => {})
    expect(view.getByTestId('native-canvas-surface')).toBeTruthy()
    expect(paneCalls.canvasUnembed).toEqual([])

    store.set(rightPaneSurfaceHiddenSuspendAtom, true)
    await act(async () => {})
    expect(view.queryByTestId('native-canvas-surface')).toBeNull()
    expect(paneCalls.canvasUnembed).toContainEqual([SESSION, CANVAS_APP.appId])
    expect(paneCalls.canvasDestroy).toEqual([])

    store.set(rightPaneSurfaceHiddenSuspendAtom, false)
    await act(async () => {})
    expect(view.getByTestId('native-canvas-surface')).toBeTruthy()
    // The carrier lifecycle is park/restore, never destroy. (The embed
    // itself stays silent in this harness: happy-dom rects are 0×0 and the
    // surface's <1px guard skips the report — the REAL re-embed at restored
    // bounds is Main-side contract, exercised in the canvas pane tests.)
    expect(paneCalls.canvasDestroy).toEqual([])
    view.unmount()
  })

  it('file host (FileDocSlot): suspension parks the rendered document, resume re-embeds it', async () => {
    const store = createStore()
    seedArea(store, [
      { id: 'f1', kind: 'file-html', title: 'Report', url: 'polo-file://local/report.html' },
    ])

    const view = mountPane(store)
    await act(async () => {})
    expect(view.getByTestId('browser-area-content-file')).toBeTruthy()
    expect(paneCalls.embed.map((args) => args[0])).toContain('f1')

    store.set(rightPaneSurfaceHiddenSuspendAtom, true)
    await act(async () => {})
    expect(view.queryByTestId('browser-area-content-file')).toBeNull()
    expect(paneCalls.unembed).toContainEqual(['f1'])

    store.set(rightPaneSurfaceHiddenSuspendAtom, false)
    await act(async () => {})
    expect(view.getByTestId('browser-area-content-file')).toBeTruthy()
    expect(paneCalls.embed.filter((args) => args[0] === 'f1').length).toBeGreaterThanOrEqual(2)
    view.unmount()
  })

  it('Q5 ghost-embed guard: mounting while the surface is hidden (popout-return remount) issues NO embed at all — not even a 0×0 one', async () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }])
    seedInstance(store, 't1')
    // Fold BEFORE the mount — the exact shape of a pane remount that happens
    // while the user is away from the polo/project surface.
    store.set(rightPaneSurfaceHiddenSuspendAtom, true)

    const view = mountPane(store)
    await act(async () => {})

    expect(view.queryByTestId('browser-area-content-web')).toBeNull()
    // Zero embeds: the renderer-side guard keeps the 0×0→1×1 clamp ghost
    // impossible (Main never receives any embed request to clamp).
    expect(paneCalls.embed).toEqual([])
    view.unmount()
  })

  it('suspending disarms an armed element picker (no armed residue on return)', async () => {
    const store = createStore()
    seedArea(store, [{ id: 't1' }])
    seedInstance(store, 't1')
    store.set(activeElementPickingAtom, { instanceId: 't1', targetSessionId: SESSION, originSessionId: SESSION })

    const view = mountPane(store)
    await act(async () => {})
    expect(store.get(activeElementPickingAtom)).not.toBeNull()

    store.set(rightPaneSurfaceHiddenSuspendAtom, true)
    await act(async () => {})
    expect(store.get(activeElementPickingAtom)).toBeNull()
    expect(paneCalls.setElementPicking).toContainEqual(['t1', false])
    view.unmount()
  })
})

// ---------------------------------------------------------------------------
// POO-449 U3 (BUG-053): ⌘F is gated by the ACTIVE TAB KIND. Web tabs keep the
// find bar (现状); a pptx file tab bumps the viewer-find nonce for the PPT
// search panel (U6b subscribes it); pdf/code/canvas tabs have NO receiver —
// the nudge must not summon a bar that can never match, and must never call
// findInPage against a non-web tab.
// ---------------------------------------------------------------------------
describe('POO-449 U3 — ⌘F gating by active tab kind', () => {
  beforeEach(() => {
    paneCalls.findInPage = []
    paneCalls.stopFindInPage = []
  })

  async function mountWithActive(tabs: TabSeed[], activeTabId: string) {
    const store = createStore()
    seedArea(store, tabs, { activeTabId })
    for (const tab of tabs) {
      if (tab.kind === undefined || tab.kind === 'web') seedInstance(store, tab.id)
    }
    const view = mountPane(store)
    await act(async () => {})
    return view
  }

  it('web tab: the nudge opens the find bar (现状 preserved) and the query searches the tab', async () => {
    const view = await mountWithActive([{ id: 't1', title: 'Docs', url: 'https://example.com/docs' }], 't1')
    expect(view.queryByTestId('browser-area-find-bar')).toBeNull()

    await act(async () => { fireFindNudge() })
    expect(view.getByTestId('browser-area-find-bar')).toBeTruthy()

    await act(async () => {
      fireEvent.change(view.getByTestId('browser-area-find-input'), { target: { value: 'polo' } })
    })
    expect(paneCalls.findInPage.map((args) => args[0])).toContain('t1')
    view.unmount()
  })

  it('pdf file tab: the nudge is a no-op — no bar, no findInPage', async () => {
    const view = await mountWithActive(
      [{ id: 't-pdf', kind: 'file-html', title: 'guide.pdf', url: 'polo-file://local/tmp/guide.pdf' }],
      't-pdf',
    )
    expect(view.queryByTestId('browser-area-find-bar')).toBeNull()

    fireFindNudge()
    expect(view.queryByTestId('browser-area-find-bar')).toBeNull()
    expect(paneCalls.findInPage).toEqual([])
    view.unmount()
  })

  it('pptx file tab: the nudge bumps the viewer-find nonce — no bar, no findInPage', async () => {
    const store = createStore()
    seedArea(store, [{ id: 't-deck', kind: 'file-html', title: 'deck.pptx', url: 'polo-file://local/tmp/deck.pptx' }], { activeTabId: 't-deck' })
    const view = mountPane(store)
    await act(async () => {})
    expect(view.queryByTestId('browser-area-find-bar')).toBeNull()
    expect(store.get(viewerFindRequestAtomFamily('t-deck'))).toBe(0)

    fireFindNudge()
    await act(async () => {})
    expect(store.get(viewerFindRequestAtomFamily('t-deck'))).toBe(1)
    expect(view.queryByTestId('browser-area-find-bar')).toBeNull()
    expect(paneCalls.findInPage).toEqual([])
    view.unmount()
  })

  it('canvas tab: the nudge is a no-op', async () => {
    const view = await mountWithActive(
      [{ id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP }],
      CANVAS_TAB_ID,
    )
    expect(view.queryByTestId('browser-area-find-bar')).toBeNull()

    fireFindNudge()
    expect(view.queryByTestId('browser-area-find-bar')).toBeNull()
    expect(paneCalls.findInPage).toEqual([])
    view.unmount()
  })
})
