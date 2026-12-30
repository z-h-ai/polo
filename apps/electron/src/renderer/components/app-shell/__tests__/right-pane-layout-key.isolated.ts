/**
 * POO-265 U4b r1 M2 — the right pane's width-memory key has ONE derivation.
 *
 * Spec D1:「本地工作区 id + 会话 id」. Before the r1 fix the pane's sash wrote
 * `canvasPaneWidthAtomFamily('<workspaceId>:<sessionId>')` (via the layoutKey
 * prop) while AppShell's `rightPaneRatio` read the BARE session key — the
 * navigation auto-hide computed on the default 45% while the pane remembered
 * the dragged 70%. This file locks both directions of the contract:
 * - `rightPaneLayoutKey` is the shared derivation (and falls back to the same
 *   SIDEBAR_ONLY_WIDTH_KEY literal the pane exports);
 * - writing through the AppShell read key shows up on the REAL pane (and vice
 *   versa) — the write key and the read key are the same atom.
 * Adapted from the reviewer's pane probe P7. Run per-file:
 * `bun test ./apps/electron/src/renderer/components/app-shell/__tests__/right-pane-layout-key.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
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

if (typeof (globalThis as any).ResizeObserver === 'undefined') {
  ;(globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

const stubT = (key: string, opts?: Record<string, unknown>) => {
  if (opts && typeof opts.title === 'string') return `Close ${opts.title}`
  return key
}

// RightSidebarPane also imports '@polo-ai/ui/chat/GenUiAppCard' (a subpath the
// barrel mock above does not cover). The real module's chain loads the ui
// barrel from node_modules, whose Markdown/PDF blocks use Vite-style ?url
// asset imports bun cannot load — which is exactly the "usePlatform not found
// in @polo-ai/ui" load failure. This suite never exercises the canvas-tab pin
// / save dispatches, so a minimal stub keeps the load closed (POO-333 组B).
mock.module('@polo-ai/ui/chat/GenUiAppCard', () => ({
  dispatchGenUiAppPin: () => {},
  dispatchGenUiAppPinResult: () => {},
  dispatchGenUiAppPinState: () => {},
  dispatchGenUiAppPublish: () => {},
}))
// ChatDisplay imports this sibling subpath; same rationale — its real module
// lives in the ui package whose barrel chain cannot load under bun.
mock.module('@polo-ai/ui/chat/genuiToolInputDeltas', () => ({
  clearGenUiToolInputDeltasForSession: () => {},
}))

// The pane graph (FilePreviewPane/OfficeDocumentView) reads the theme context,
// whose real module uses Vite's import.meta.glob for bundled themes —
// unavailable under bun test. Same neutral stub as App.space-select (POO-333 组B).
const themeContextStub = {
  mode: 'light', colorTheme: 'default', font: 'system',
  setMode: () => {}, setColorTheme: () => {}, setFont: () => {},
  activeWorkspaceId: null, workspaceColorTheme: null, setWorkspaceColorTheme: () => {},
  resolvedMode: 'light', systemPreference: 'light', effectiveColorTheme: 'default',
  previewColorTheme: null, setPreviewColorTheme: () => {}, effectiveColorThemeSource: 'app',
  themeLoadError: null, presetTheme: null, resolvedTheme: {}, isDark: false,
  isScenic: false, shikiTheme: 'github-light', shikiConfig: {}, loaded: true,
}
mock.module('@/context/ThemeContext', () => ({
  ThemeProvider: ({ children }: { children?: unknown }) => children ?? null,
  useTheme: () => themeContextStub,
  useOptionalTheme: () => themeContextStub,
}))

mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: any) => children ?? null,
}))

// motion passthrough exposing the animated width (happy-dom never runs the
// real animation) — same trick as RightSidebarPane.interaction.isolated.ts.
const motionTags = new Map<string, any>()
const motionProxy: any = new Proxy({}, {
  get: (_target, tag: string) => {
    if (!motionTags.has(tag)) motionTags.set(tag, (props: Record<string, unknown>) => {
      const { initial: _i, animate: _a, transition: _t, exit: _e, whileHover: _h, whileTap: _p, ...rest } = props
      return (createElement as any)(tag, { ...rest, 'data-motion-width': (_a as { width?: string } | undefined)?.width })
    })
    return motionTags.get(tag)
  },
})
mock.module('motion/react', () => ({
  motion: motionProxy,
  useReducedMotion: () => true,
  AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
  // POO-450 review (R4 同类补桩, same as 3642ed181): the pane graph's REAL
  // easing importers link these named exports from the same module — bun's
  // motion build lacks them, so stub them here (no assertion reads them).
  animate: () => ({ stop: () => {} }),
  easeIn: (t: number) => t,
  easeOut: (t: number) => t,
  easeInOut: (t: number) => t,
  mix: (a: number, b: number, t: number) => a + (b - a) * t,
  wrap: (min: number, max: number, v: number) => min + ((((v - min) % (max - min)) + max - min) % (max - min)),
  useMotionValue: (initial: number) => ({ get: () => initial, set: () => {}, on: () => () => {} }),
  useTransform: () => ({ get: () => 0, set: () => {}, on: () => () => {} }),
}))

mock.module('sonner', () => ({
  toast: { success: () => {}, error: () => {}, warning: () => {}, info: () => {} },
}))

mock.module('@polo-ai/ui', () => {
  const uiRoot = new URL('../../../../../../../packages/ui/src/components/ui/', import.meta.url).pathname
  const { BrowserControls } = require(`${uiRoot}BrowserControls.tsx`)
  const { SimpleDropdown, SimpleDropdownItem } = require(`${uiRoot}SimpleDropdown.tsx`)
  const { createElement } = require('react')
  const Tooltip = ({ children }: any) => children ?? null
  const TooltipTrigger = ({ children }: any) => children ?? null
  const TooltipContent = ({ children }: any) => createElement('div', null, children ?? null)
  // POO-585 ride-along (发版门禁 isolated 泳道修复): the pane graph's real
  // chain names the viewer-chrome barrel exports (RightSidebarPane:
  // createViewerChromeRegistry/ViewerChromeProvider; BrowserAreaNavRow:
  // ViewerChromeOutlet; FilePreviewPane: ViewerChromePortal/useViewerChrome/
  // useViewerChromeCapabilities/useViewerChromeLayout; AiQuietMarker:
  // useViewerChromeLayout). This suite drives the registry for real —
  // BrowserAreaChrome's row layout calls setWidth/setOutlet/getLayout — so
  // link the REAL pure-react module (bun loads it directly; a shallow stub
  // breaks those calls).
  const viewerChrome = require(new URL(
    '../../../../../../../packages/ui/src/components/overlay/viewer-chrome.tsx',
    import.meta.url,
  ).pathname) as Record<string, any>
  // The pane graph also names other barrel exports; this suite exercises only
  // pane layout, so overlays/cards/office renderers stay null stubs while
  // usePlatform yields no-op actions (POO-333 组B).
  const usePlatform = () => new Proxy({}, {
    get: (_target, prop) => {
      if (prop === 'isWebUI' || prop === 'isDebugMode') return false
      return () => {}
    },
  }) as any
  const NullComponent = () => null
  return {
    BrowserControls,
    SimpleDropdown,
    SimpleDropdownItem,
    Tooltip,
    TooltipTrigger,
    TooltipContent,
    // POO-585 ride-along: the real viewer-chrome exports (see note above).
    createViewerChromeRegistry: viewerChrome.createViewerChromeRegistry,
    ViewerChromeProvider: viewerChrome.ViewerChromeProvider,
    ViewerChromeOutlet: viewerChrome.ViewerChromeOutlet,
    ViewerChromePortal: viewerChrome.ViewerChromePortal,
    useViewerChrome: viewerChrome.useViewerChrome,
    useViewerChromeLayout: viewerChrome.useViewerChromeLayout,
    useViewerChromeCapabilities: viewerChrome.useViewerChromeCapabilities,
    useViewerChromeMenuActions: viewerChrome.useViewerChromeMenuActions,
    useViewerChromeZoom: viewerChrome.useViewerChromeZoom,
    usePlatform,
    Spinner: NullComponent,
    // POO-585 barrel split: useViewerChromeLayout joined the barrel — null
    // default keeps the optional consumers on their no-host path (these
    // suites never assert viewer chrome layout).
    // The rest of the POO-585 viewer-chrome barrel: null = non-hosted default
    // path (viewer keeps its own header), passthrough keeps portal children
    // visible, void hooks keep registration calls inert.
    ViewerChromeProvider: ({ children }: { children?: any }) => createElement("div", null, children),
    ViewerChromePortal: ({ children }: { children?: any }) => createElement("div", null, children),
    ViewerChromeOutlet: () => null,
    useViewerChrome: () => null,
    useViewerChromeCapabilities: () => {},
    useViewerChromeMenuActions: () => {},
    useViewerChromeZoom: () => {},
    // Inert registry: setters/no-ops, getters return the resting defaults so
    // hosted viewers see the non-hosted-equivalent chrome.
    createViewerChromeRegistry: () => ({
      setOutlet: () => {},
      setWidth: () => {},
      setCaps: () => {},
      setLayout: () => {},
      requestZoom: () => {},
      publishMenuActions: () => {},
      subscribe: () => () => {},
      getCaps: (caps => () => caps)({ marker: false, toggleCount: 0, toggleLabeled: false, pageNav: false, zoom: false, editChips: false, editToggle: false }),
      getLayout: (layout => () => layout)({ showSource: true, showToggles: true, showPageTotal: true, zoomForm: "full", markerForm: "full", editToggleForm: "full", showSaveStatus: true, syncChipCompact: false }),
      getZoomRequest: () => null,
      getMenuActions: (actions => () => actions)([]),
    }),
    useViewerChromeLayout: () => null,
    FileTypeIcon: NullComponent,
    getFileTypeLabel: () => 'File',
    CodeBlock: NullComponent,
    Markdown: NullComponent,
    // POO-450 (U9): change-highlight helper stubs (PdfPagedViewer /
    // ViewerStateKeyProvider are stubbed in the overlay block above).
    applyChangeHighlights: () => {},
    clearChangeHighlights: () => {},
    ensureFileEditorHighlightStyles: () => {},
    findTextRange: () => null,
    revealTextRange: () => {},
    FullscreenOverlayBaseHeader: NullComponent,
    CodePreviewOverlay: NullComponent,
    ImagePreviewOverlay: NullComponent,
    JSONPreviewOverlay: NullComponent,
    PDFPreviewOverlay: NullComponent,
    // POO-449 (U5): the real FilePreviewPane imports these from '@polo-ai/ui'.
    PdfPagedViewer: NullComponent,
    ViewerStateKeyProvider: ({ children }: { children?: unknown }) => children ?? null,
    MultiDiffPreviewOverlay: NullComponent,
    TerminalPreviewOverlay: NullComponent,
    GenericOverlay: NullComponent,
    DataTableOverlay: NullComponent,
    DocumentFormattedMarkdownOverlay: NullComponent,
    ActivityCardsOverlay: NullComponent,
    OfficePreview: NullComponent,
    OfficeTextVersion: NullComponent,
    classifyFile: () => ({ previewable: false }),
    // POO-368 rule 10: FileTabContent names this barrel export too; this
    // suite never renders the file face, so the same no-preview stub stance.
    isPreviewableFileName: () => false,
    legacyOfficeKind: () => null, // POO-449 (U10): the graph imports it (FileTabContent).
    detectLanguage: () => 'text',
    detectLanguageFromPath: () => 'text',
    parseReadResult: () => null,
    parseBashResult: () => null,
    parseGrepResult: () => null,
    parseGlobResult: () => null,
    extractOverlayData: () => null,
    extractOverlayCards: () => [],
    // POO-450 review R6: FilePreviewPane's lazy-face boundary reports through
    // lib/error-reporting, which imports these two chunk helpers from the same
    // barrel — link-time stubs only (no report fires in this suite).
    loadChunkWithFreshUrl: (loader: () => Promise<unknown>) => loader(),
    pickChunkExport: (module: Record<string, unknown>, name: string) => module[name],
    // POO-585 (v0.124.0): the pane graph's viewer-chrome chain (FilePreviewPane /
    // RightSidebarPane / BrowserAreaNavRow) names these barrel exports; this
    // suite's POO-450-era stub predates them. Hooks resolve to the「outside a
    // tabbed host」null path (the pre-POO-585 rendering); the host-side registry
    // is a no-op object matching the real one's initial state (zero caps, full
    // layout) so BrowserAreaChrome's layout ladder never reads undefined.
    useViewerChrome: () => null,
    useViewerChromeLayout: () => null,
    useViewerChromeCapabilities: () => {},
    useViewerChromeMenuActions: () => {},
    useViewerChromeZoom: () => {},
    ViewerChromePortal: NullComponent,
    ViewerChromeOutlet: NullComponent,
    ViewerChromeProvider: ({ children }: { children?: unknown }) => children ?? null,
    createViewerChromeRegistry: () => {
      // Snapshot getters must return STABLE references (useSyncExternalStore
      // compares with Object.is — a fresh literal per call loops forever; the
      // real registry caches these fields the same way).
      const zeroCaps = { marker: false, toggleCount: 0, toggleLabeled: false, pageNav: false, zoom: false, editChips: false, editToggle: false }
      const fullLayout = { showSource: true, showToggles: true, showPageTotal: true, zoomForm: 'full', markerForm: 'full', editToggleForm: 'full', showSaveStatus: true, syncChipCompact: false }
      const noMenuActions: unknown[] = []
      return {
        setOutlet: () => {},
        setWidth: () => {},
        setCaps: () => {},
        setLayout: () => {},
        requestZoom: () => {},
        publishMenuActions: () => {},
        subscribe: () => () => {},
        getCaps: () => zeroCaps,
        getLayout: () => fullLayout,
        getZoomRequest: () => null,
        getMenuActions: () => noMenuActions,
      }
    },
  }
})

mock.module('../CanvasPane', () => ({
  CanvasPaneCard: () => (createElement as any)('div', { 'data-testid': 'canvas-pane-card' }, 'canvas'),
}))

// --- electronAPI capture (area tabs make the pane visible; embeds are inert) --

const paneCalls: Record<string, unknown[][]> = { embed: [], unembed: [], setEmbedBounds: [] }
const areaCalls: Record<string, unknown[][]> = {}
function capture(record: Record<string, unknown[]>, name: string) {
  return async (...args: unknown[]) => { (record[name] ??= []).push(args); return undefined }
}
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    isChannelAvailable: () => false,
    browserPane: {
      list: async () => [],
      embed: capture(paneCalls, 'embed'),
      unembed: capture(paneCalls, 'unembed'),
      setEmbedBounds: capture(paneCalls, 'setEmbedBounds'),
      setElementPicking: async () => {},
      navigate: async () => ({ url: '', title: '' }),
      goBack: async () => {}, goForward: async () => {}, reload: async () => {}, stop: async () => {},
      onStateChanged: () => () => {}, onRemoved: () => () => {},
      onElementPickerEvent: () => () => {}, onDownloadEvent: () => () => {}, onOpenRequested: () => () => {},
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
      setActiveSession: capture(areaCalls, 'setActiveSession'),
      setAreaFocus: capture(areaCalls, 'setAreaFocus'),
      onStateChanged: () => () => {}, onRemoved: () => () => {}, onFlashTab: () => () => {}, onControlChanged: () => () => {},
    },
  },
})

const { render, cleanup, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { Provider, createStore } = await import('jotai')
const { areaKey, browserAreaMirrorsAtom, upsertAreaInfo } = await import('@/atoms/browser-area')
const {
  canvasPaneWidthAtomFamily,
  CANVAS_PANE_DEFAULT_RATIO,
  RIGHT_PANE_SIDEBAR_ONLY_WIDTH_KEY,
  rightPaneLayoutKey,
} = await import('@/atoms/canvas-pane')
const { RightSidebarPane, SIDEBAR_ONLY_WIDTH_KEY } = await import('../RightSidebarPane')

const WS = 'ws-a'
const SESSION = 'sess-1'

function seedArea(store: ReturnType<typeof createStore>) {
  const info = {
    workspaceId: WS,
    remoteWorkspaceId: null,
    sessionId: SESSION,
    tabs: [{ kind: 'web' as const, role: 'user' as const, id: 't1', title: 'Tab t1', url: 'https://example.com/t1' }],
    activeTabId: 't1',
    collapsed: false,
    recentlyClosed: [],
    popout: null,
  }
  store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), info as never))
}

/** Mount the REAL pane the way AppShell does: the layoutKey prop comes from
 * `rightPaneLayoutKey` — the shared derivation under test. */
function mountPane(store: ReturnType<typeof createStore>, overrides: Record<string, unknown> = {}) {
  const props = {
    layoutKey: rightPaneLayoutKey(WS, SESSION),
    canvasSessionId: SESSION,
    canvasApp: null,
    getLayoutRect: () => null,
    currentSessionId: SESSION,
    activeWorkspaceId: WS,
    remoteWorkspaceId: null,
    visible: true,
    ...overrides,
  }
  return render(createElement(Provider, { store }, createElement(RightSidebarPane, props as never)))
}

const paneWidthPercent = () =>
  Number.parseFloat((document.querySelector('[data-right-sidebar-pane]') as HTMLElement | null)?.getAttribute('data-motion-width') ?? '')

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  for (const record of [paneCalls, areaCalls]) for (const key of Object.keys(record)) record[key].length = 0
})

describe('rightPaneLayoutKey — the one width-memory key derivation (U4b r1 M2)', () => {
  it('derives「本地工作区 id + 会话 id」and falls back to the sidebar-only literal', () => {
    expect(rightPaneLayoutKey('ws-a', 'sess-1')).toBe('ws-a:sess-1')
    expect(rightPaneLayoutKey(null, 'sess-1')).toBe(':sess-1')
    expect(rightPaneLayoutKey('ws-a', null)).toBe(RIGHT_PANE_SIDEBAR_ONLY_WIDTH_KEY)
    expect(rightPaneLayoutKey('ws-a', undefined)).toBe(RIGHT_PANE_SIDEBAR_ONLY_WIDTH_KEY)
    // The fallback literal is the SAME string the pane exports — the no-session
    // write path (the pane's `layoutKey || SIDEBAR_ONLY_WIDTH_KEY`) and the
    // AppShell read path land on one atom.
    expect(RIGHT_PANE_SIDEBAR_ONLY_WIDTH_KEY).toBe(SIDEBAR_ONLY_WIDTH_KEY)
    expect(RIGHT_PANE_SIDEBAR_ONLY_WIDTH_KEY).toBe('sidebar-browser-only')
  })

  it('the pane renders the ratio written into the APPSHELL READ key (P7 inverse)', () => {
    const store = createStore()
    seedArea(store)
    const view = mountPane(store)
    expect(view.getByTestId('browser-area-chrome')).toBeTruthy()
    // Fresh key → the Spec D1 default.
    expect(store.get(canvasPaneWidthAtomFamily(rightPaneLayoutKey(WS, SESSION)))).toBe(CANVAS_PANE_DEFAULT_RATIO)

    // What the sash writes through the pane's layoutKey atom is exactly the
    // atom AppShell's rightPaneRatio reads: writing 0.7 into the read key
    // moves the pane to 70%.
    store.set(canvasPaneWidthAtomFamily(rightPaneLayoutKey(WS, SESSION)), 0.7)
    view.rerender(createElement(Provider, { store }, createElement(RightSidebarPane, {
      layoutKey: rightPaneLayoutKey(WS, SESSION),
      canvasSessionId: SESSION,
      canvasApp: null,
      getLayoutRect: () => null,
      currentSessionId: SESSION,
      activeWorkspaceId: WS,
      remoteWorkspaceId: null,
      visible: true,
    } as never)))
    expect(paneWidthPercent()).toBe(70)

    // A different conversation's key is a DIFFERENT atom (per-conversation
    // memory) that still starts at the default.
    expect(store.get(canvasPaneWidthAtomFamily(rightPaneLayoutKey(WS, 'sess-2')))).toBe(CANVAS_PANE_DEFAULT_RATIO)
  })

  it('the area mirror stays keyed by the areaKey pair, independent of the width key', () => {
    // Guard against a regression that "fixes" the split by overloading the
    // session key everywhere: the AREA mirror keeps its own collision-proof
    // (length-prefixed workspace, session) keying.
    expect(areaKey(WS, SESSION)).toBe(`4\u001f${WS}\u001f${SESSION}`)
    expect(areaKey(null, SESSION)).toBe(`-1\u001f\u001f${SESSION}`)
  })
})
