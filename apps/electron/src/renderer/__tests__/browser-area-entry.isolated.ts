/**
 * POO-265 U6 — the standalone-window carrier entry (`browser-area.tsx`)
 * minimal isolated coverage:
 * - the carrier mounts the SAME production chrome as the right pane with
 *   `host: 'popout'` (data-host markers on the strip / nav row / content);
 * - the 「放回主窗口」 button (POO-368 rule 02: the popout strip's Row 1
 *   end) requests `browserArea.returnToSidebar` (no setCollapsed);
 * - the strip's tab actions reach `browserArea.*` from the carrier; the
 *   strip renders no 「弹出」/「收起」 in the window;
 * - the query payload parses `sessionId` / `workspaceId` and an absent
 *   sessionId renders the invalid card, an unknown area the empty card.
 *
 * Real atoms on a real jotai store; electronAPI is a capturing stub, exactly
 * like the RightSidebarPane interaction file. Importing the entry module is
 * safe here: its bootstrap only runs when a `#root` container exists.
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

const stubT = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: any) => children ?? null,
  initReactI18next: { type: '3rd-party', init: () => {} },
}))
// The entry's bootstrap initializes the REAL i18n stack; a stub keeps the
// module import light and the DOM assertions deterministic. `t` on the raw
// instance is what carrierPlatformActions reads (F9 failure toasts).
mock.module('@polo-ai/shared/i18n', () => ({
  i18n: { changeLanguage: async () => {}, t: stubT },
  setupI18n: async () => {},
}))
// U8b merge follow-up (r1 review M5 wording): FileTabContent reads the theme
// through useOptionalTheme; the real ThemeContext module evaluates a Vite-only
// import.meta.glob that bun cannot load — an absent provider (undefined ->
// light) is the degraded contract (same stub as the strip / pane tests).
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => { throw new Error('useTheme must be used within a ThemeProvider') },
}))
// F9: the failure-toast spy — carrierPlatformActions reads toast.error off
// this module (the real instance would need a DOM toaster mount).
const toastErrorSpy = mock((_msg: string, _opts?: unknown) => {})
mock.module('sonner', () => ({
  toast: { success: () => {}, error: toastErrorSpy, warning: () => {}, info: () => {} },
  Toaster: () => null,
}))

// The @polo-ai/ui BARREL evaluates a Vite-only pdfjs worker import that bun
// cannot load — replace the barrel while keeping the REAL component
// implementations (same pattern as the U4a/U4b component tests).
mock.module('@polo-ai/ui', () => {
  const uiRoot = new URL('../../../../../packages/ui/src/components/ui/', import.meta.url).pathname
  const { BrowserControls } = require(`${uiRoot}BrowserControls.tsx`)
  const { SimpleDropdown, SimpleDropdownItem } = require(`${uiRoot}SimpleDropdown.tsx`)
  // POO-585 U10: the carrier mints a viewer chrome registry and wraps the
  // content slot in the Provider — the REAL infra module by file path.
  const viewerChrome = require(`${new URL('../../../../../packages/ui/src/components/overlay/', import.meta.url).pathname}viewer-chrome.tsx`)
  const { createElement } = require('react')
  const Tooltip = ({ children }: any) => children ?? null
  const TooltipTrigger = ({ children }: any) => children ?? null
  const TooltipContent = ({ children }: any) => createElement('div', null, children ?? null)
  // U6: the carrier bootstrap mounts its own TooltipProvider (stub).
  const TooltipProvider = ({ children }: any) => children ?? null
  // r1 (review M5): the merged tree's carrier page graph (BrowserAreaNavRow,
  // FileTabContent, FilePreviewPane, BrowserTabStrip) imports more barrel
  // members — without them the whole file failed to load (0 pass). The same
  // link-time stubs the pane test uses.
  // U6U7-r1 seam gap 2 (U9): the carrier mounts its own PlatformProvider and
  // the file tab's OS menus read usePlatform — keep the REAL context module
  // (plain react, no Vite-only imports).
  const platformCtx = require('../../../../../packages/ui/src/context/PlatformContext.tsx')
  const passthrough = (tag: string) => ({ children, content, filePath }: any) => createElement(tag, null, children ?? content ?? filePath ?? null)
  const Spinner = ({ className }: any) => createElement('span', { className })
  return {
    BrowserControls, SimpleDropdown, SimpleDropdownItem, ...viewerChrome, Tooltip, TooltipTrigger, TooltipContent,
    TooltipProvider,
    CodeBlock: passthrough('pre'),
    FullscreenOverlayBaseHeader: passthrough('div'),
    CodePreviewOverlay: passthrough('div'),
    ImagePreviewOverlay: passthrough('div'),
    JSONPreviewOverlay: passthrough('div'),
    PDFPreviewOverlay: passthrough('div'),
    Markdown: passthrough('div'),
    Spinner,
    // POO-321 复查 (P2-6): FileTabContent → OfficeDocumentView imports these
    // two office components from the same barrel — without the named exports
    // the whole file died at link time (`Export named 'OfficeTextVersion'
    // not found`). Passthroughs: no test here opens an office tab
    // (classifyFile → text), only the import must resolve.
    OfficePreview: passthrough('div'),
    OfficeTextVersion: passthrough('div'),
    classifyFile: () => ({ canPreview: true, type: 'text' }),
    // POO-368 rule 10: FileTabContent's project-file interception imports the
    // POO-304 type table from the same barrel — link-time stub only (no test
    // here exercises the unpreviewable path), the same shape as the office
    // passthroughs above.
    isPreviewableFileName: () => true,
    legacyOfficeKind: () => null, // POO-449 (U10): the graph imports it (FileTabContent).
    usePlatform: platformCtx.usePlatform,
    PlatformProvider: platformCtx.PlatformProvider,
    // POO-450 review R6: FilePreviewPane's lazy-face boundary reports through
    // lib/error-reporting, which imports these two chunk helpers from the same
    // barrel — link-time stubs only (no report fires in this suite).
    loadChunkWithFreshUrl: (loader: () => Promise<unknown>) => loader(),
    pickChunkExport: (module: Record<string, unknown>, name: string) => module[name],
    // Same chain links the change-highlight helpers off the same barrel —
    // link-time stubs only (no assertion reads them in this suite).
    applyChangeHighlights: () => {},
    clearChangeHighlights: () => {},
    ensureFileEditorHighlightStyles: () => {},
    findTextRange: () => null,
    revealTextRange: () => {},
    // POO-449 (U5): the real FilePreviewPane imports these from '@polo-ai/ui'.
    PdfPagedViewer: passthrough('div'),
    ViewerStateKeyProvider: ({ children }: any) => children ?? null,
  }
})

const calls: Record<string, unknown[][]> = {}
function capture(name: string) {
  return async (...args: unknown[]) => {
    ;(calls[name] ??= []).push(args)
    return undefined
  }
}

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    isChannelAvailable: () => false,
    browserPane: {
      list: async () => [],
      embed: capture('embed'),
      unembed: capture('unembed'),
      setEmbedBounds: capture('setEmbedBounds'),
      setElementPicking: capture('setElementPicking'),
      // r2 Medium-1: the carrier reports occlusion through BOTH channels —
      // capture the browser-side reports too.
      setEmbedOcclusion: capture('setEmbedOcclusion'),
      onStateChanged: () => () => {},
      onRemoved: () => () => {},
      onElementPickerEvent: () => () => {},
      onDownloadEvent: () => () => {},
      onOpenRequested: () => () => {},
    },
    // POO-341: the carrier's canvas slot mounts the REAL NativeCanvasSurface,
    // whose bounds reporting drives canvasPane.embed — capture it here like
    // the RightSidebarPane interaction file does.
    canvasPane: {
      embed: capture('canvasEmbed'),
      unembed: capture('canvasUnembed'),
      hide: capture('canvasHide'),
      destroy: capture('canvasDestroy'),
      reload: capture('canvasReload'),
      setEmbedOcclusion: capture('canvasSetEmbedOcclusion'),
      release: async () => {},
      onStateChanged: () => () => {},
    },
    browserArea: {
      list: async () => [],
      openUrl: capture('openUrl'),
      openNewTab: capture('openNewTab'),
      activateTab: capture('activateTab'),
      closeTab: capture('closeTab'),
      moveTab: capture('moveTab'),
      setCollapsed: capture('setCollapsed'),
      popOut: capture('popOut'),
      returnToSidebar: capture('returnToSidebar'),
      focusPopout: capture('focusPopout'),
      setActiveSession: capture('setActiveSession'),
      setAreaFocus: capture('setAreaFocus'),
      setControlSupported: capture('setControlSupported'),
      onStateChanged: () => () => {},
      onRemoved: () => () => {},
      onFlashTab: () => () => {},
      onControlChanged: () => () => {},
    },
  },
})

const { render, cleanup, fireEvent, act, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
const { Provider, createStore } = await import('jotai')
const { browserAreaMirrorsAtom, upsertAreaInfo, removeArea } = await import('@/atoms/browser-area')
const { AreaWindow, CarrierRoot, CarrierErrorBoundary, carrierPlatformActions, parseCarrierPayload } = await import('../browser-area')

const WS = 'ws-a'
const SESSION = 'sess-carrier'

afterEach(() => {
  cleanup()
  for (const key of Object.keys(calls)) delete calls[key]
})

function seedCarrierArea(store: ReturnType<typeof createStore>) {
  const info = {
    workspaceId: WS,
    remoteWorkspaceId: null,
    sessionId: SESSION,
    tabs: [
      { id: 't1', kind: 'web' as const, role: 'user' as const, title: 'Tab t1', url: 'https://example.com/1' },
      { id: 't2', kind: 'web' as const, role: 'user' as const, title: 'Tab t2', url: 'https://example.com/2' },
    ],
    activeTabId: 't1',
    collapsed: false,
    recentlyClosed: [],
    popout: { windowId: 4242, manual: true, bounds: null },
  }
  store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), info as never))
}

function mountAreaWindow(store: ReturnType<typeof createStore>) {
  return render(
    createElement(Provider, { store }, createElement(AreaWindow, {
      payload: { sessionId: SESSION, workspaceId: WS },
    })),
  )
}

describe('POO-265 U6: the carrier entry (browser-area.tsx)', () => {
  it('mounts the production chrome with host="popout" (strip / nav row / content markers)', () => {
    const store = createStore()
    seedCarrierArea(store)
    const view = mountAreaWindow(store)

    expect(view.getByTestId('browser-area-chrome').getAttribute('data-host')).toBe('popout')
    expect(view.getByTestId('browser-area-tab-strip').getAttribute('data-host')).toBe('popout')
    expect(view.getByTestId('browser-area-nav-row').getAttribute('data-host')).toBe('popout')
    // The content slot renders the ACTIVE web tab's embed target (its own DOM
    // carries data-native-surface, not the host marker).
    expect(view.getByTestId('browser-area-content-web').getAttribute('data-embed-tab-id')).toBe('t1')
  })

  it('the 「放回主窗口」 button (strip Row 1 end) requests browserArea.returnToSidebar without setCollapsed', async () => {
    const store = createStore()
    seedCarrierArea(store)
    const view = mountAreaWindow(store)

    fireEvent.click(view.getByTestId('browser-area-return-to-sidebar'))
    await act(async () => {})
    expect(calls.returnToSidebar).toEqual([[{ sessionId: SESSION }]])
    // POO-368 rule 02: return = returnToSidebar ONLY — the same semantics as
    // the window close, never a forced collapse on top.
    expect(calls.setCollapsed).toBeUndefined()
  })

  it('popout Row 1 renders ＋ + 「放回主窗口」 only: no 「弹出」/「收起」 buttons (POO-368 rule 02)', async () => {
    const store = createStore()
    seedCarrierArea(store)
    const view = mountAreaWindow(store)

    // the moved return button lives at the strip's Row 1 end
    expect(view.getByTestId('browser-area-return-to-sidebar').getAttribute('aria-label')).toBe('browserArea.window.return')
    expect(view.queryByRole('button', { name: 'browserArea.tabStrip.popOut' })).toBeNull()
    expect(view.queryByRole('button', { name: 'browserArea.tabStrip.collapse' })).toBeNull()

    fireEvent.click(view.getByRole('tab', { name: 'Tab t2' }))
    fireEvent.click(view.getByRole('button', { name: 'browserArea.tabStrip.newTab' }))
    fireEvent.click(view.getByTestId('browser-area-return-to-sidebar'))
    await act(async () => {})
    expect(calls.activateTab).toEqual([[{ sessionId: SESSION, tabId: 't2' }]])
    expect(calls.openNewTab).toEqual([[{ sessionId: SESSION }]])
    expect(calls.returnToSidebar).toEqual([[{ sessionId: SESSION }]])
    expect(calls.popOut).toBeUndefined()
    expect(calls.setCollapsed).toBeUndefined()
  })

  it('POO-585 U10: the ＋ keeps its aria source key `browserArea.tabStrip.newTab` and the Plus glyph (the 新建网页标签页 VALUES are U11/locale business)', () => {
    const store = createStore()
    seedCarrierArea(store)
    const view = mountAreaWindow(store)
    const newTab = view.getByRole('button', { name: 'browserArea.tabStrip.newTab' })
    expect(newTab.getAttribute('aria-label')).toBe('browserArea.tabStrip.newTab')
    expect(newTab.getAttribute('tooltip')).toBeNull()
    // the glyph is the real lucide Plus (the entry test does not stub lucide)
    expect(newTab.querySelector('svg')?.getAttribute('class')).toContain('lucide-plus')
  })

  it('an area the mirror does not know yet renders the empty card (pre-broadcast boot)', () => {
    const store = createStore()
    const view = render(
      createElement(Provider, { store }, createElement(AreaWindow, { payload: { sessionId: SESSION, workspaceId: WS } })),
    )
    expect(view.getByTestId('browser-area-window-empty')).toBeTruthy()
    expect(view.queryByTestId('browser-area-chrome')).toBeNull()
  })
})

describe('POO-341: the carrier renders the active app tab native carrier', () => {
  const CANVAS_APP = { appId: 'app-1', title: 'Weather Card', indexPath: '/bundles/app-1/index.html', version: 3 }
  const CANVAS_APP_B = { appId: 'app-2', title: 'Notes Card', indexPath: '/bundles/app-2/index.html', version: 1 }
  // POO-341: one tab PER app — three-segment canvas tab ids (Main ↔ renderer contract).
  const CANVAS_TAB_ID = `canvas:${SESSION}:${CANVAS_APP.appId}`
  const CANVAS_TAB_ID_B = `canvas:${SESSION}:${CANVAS_APP_B.appId}`
  const WEB_TAB = { id: 't-web', kind: 'web' as const, role: 'user' as const, title: 'Docs', url: 'https://example.com/docs' }

  function seedCarrierTabs(
    store: ReturnType<typeof createStore>,
    tabs: unknown[],
    activeTabId: string,
  ): void {
    const info = {
      workspaceId: WS,
      remoteWorkspaceId: null,
      sessionId: SESSION,
      tabs,
      activeTabId,
      collapsed: false,
      recentlyClosed: [],
      popout: { windowId: 4242, manual: true, bounds: null },
    }
    store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), info as never))
  }

  it('the active app tab renders the canvas slot WITH the carrier surface; a web tab does not', async () => {
    const store = createStore()
    seedCarrierTabs(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', role: 'user', title: 'Weather Card', url: '', app: CANVAS_APP },
      WEB_TAB,
    ], CANVAS_TAB_ID)
    const view = mountAreaWindow(store)
    // The canvas slot carries the bounds-reporting surface (the empty slot
    // would leave the native view nowhere to mount — the defect this fixes).
    expect(view.getByTestId('browser-area-content-canvas').getAttribute('data-native-surface')).toBe('true')
    expect(view.getByTestId('native-canvas-surface')).toBeTruthy()

    // Switch to the web tab: the canvas slot goes away entirely (and with it
    // the carrier surface — Main parks the view until an app tab activates).
    // The carrier entry's async mount effects make the jotai update land
    // outside act, so the DOM catch-up is waited for, not assumed.
    seedCarrierTabs(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', role: 'user', title: 'Weather Card', url: '', app: CANVAS_APP },
      WEB_TAB,
    ], 't-web')
    await waitFor(() => expect(view.queryByTestId('browser-area-content-canvas')).toBeNull())
    expect(view.queryByTestId('native-canvas-surface')).toBeNull()
    expect(view.getByTestId('browser-area-content-web')).toBeTruthy()
  })

  it('A→B→A: the carrier host remounts PER APP TAB and each cleanup unembed names its OWN appId', async () => {
    const store = createStore()
    seedCarrierTabs(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', role: 'user', title: 'Weather Card', url: '', app: CANVAS_APP },
      { id: CANVAS_TAB_ID_B, kind: 'canvas', role: 'user', title: 'Notes Card', url: '', app: CANVAS_APP_B },
    ], CANVAS_TAB_ID)
    const view = mountAreaWindow(store)
    expect(view.getByTestId('native-canvas-surface')).toBeTruthy()
    // The capture record only materializes keys on first call — pre-seed the
    // two asserted ones so the never-destroyed assertion reads an array.
    calls.canvasUnembed = []
    calls.canvasDestroy = []
    // Tag app-1's host node; a keyed remount must hand back a NEW node.
    const surfaceA = document.querySelector('[data-testid="native-canvas-surface"]') as HTMLElement
    ;(surfaceA as HTMLElement & { __poo341?: string }).__poo341 = 'app-1'

    // A → B: app-1's host unmounts — its cleanup unembeds with ITS appId (the
    // session-wide spelling would pull a sibling app's freshly mounted view).
    seedCarrierTabs(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', role: 'user', title: 'Weather Card', url: '', app: CANVAS_APP },
      { id: CANVAS_TAB_ID_B, kind: 'canvas', role: 'user', title: 'Notes Card', url: '', app: CANVAS_APP_B },
    ], CANVAS_TAB_ID_B)
    await waitFor(() => expect(calls.canvasUnembed).toEqual([[SESSION, CANVAS_APP.appId]]))
    const surfaceB = document.querySelector('[data-testid="native-canvas-surface"]') as HTMLElement
    expect((surfaceB as HTMLElement & { __poo341?: string }).__poo341).toBeUndefined()

    // B → A: app-2's cleanup names app-2 — still no destroy (the guest state
    // survives in Main for the next activation).
    seedCarrierTabs(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', role: 'user', title: 'Weather Card', url: '', app: CANVAS_APP },
      { id: CANVAS_TAB_ID_B, kind: 'canvas', role: 'user', title: 'Notes Card', url: '', app: CANVAS_APP_B },
    ], CANVAS_TAB_ID)
    await waitFor(() => expect(calls.canvasUnembed).toEqual([[SESSION, CANVAS_APP.appId], [SESSION, CANVAS_APP_B.appId]]))
    expect(calls.canvasDestroy).toEqual([])
  })

  it('the carrier surface reports bounds through canvasPane.embed carrying the app identity', async () => {
    // happy-dom rects are zero-sized and the surface's <1px guard skips the
    // report — give the surface a REAL rect so the embed fires (same
    // discipline as the RightSidebarPane interaction file).
    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.getAttribute?.('data-testid') === 'native-canvas-surface') {
        return { x: 5, y: 60, width: 800, height: 600, top: 60, left: 5, right: 805, bottom: 660 } as DOMRect
      }
      return originalGetBoundingClientRect.call(this)
    }
    try {
      const store = createStore()
      seedCarrierTabs(store, [
        { id: CANVAS_TAB_ID, kind: 'canvas', role: 'user', title: 'Weather Card', url: '', app: CANVAS_APP },
        WEB_TAB,
      ], CANVAS_TAB_ID)
      mountAreaWindow(store)
      await act(async () => {})
      // embed(sessionId, app, bounds): the app identity rides along so Main's
      // mountToHost moves THAT app's persistent view into this window.
      expect(calls.canvasEmbed).toHaveLength(1)
      expect(calls.canvasEmbed![0]![0]).toBe(SESSION)
      expect((calls.canvasEmbed![0]![1] as { appId: string }).appId).toBe(CANVAS_APP.appId)
      expect(calls.canvasEmbed![0]![2]).toMatchObject({ width: 800, height: 600 })
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect
    }
  })

  it('r2 Nit-3 (renamed r2 Nit-B): an UNMOUNT unembeds the mounted carrier WITH its appId — NOT the 「收回」 path', async () => {
    const store = createStore()
    seedCarrierTabs(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', role: 'user', title: 'Weather Card', url: '', app: CANVAS_APP },
      WEB_TAB,
    ], CANVAS_TAB_ID)
    const view = mountAreaWindow(store)
    expect(view.getByTestId('native-canvas-surface')).toBeTruthy()
    calls.canvasUnembed = []
    calls.canvasDestroy = []
    // What this pins: the React cleanup that fires when the mounted carrier
    // host unmounts (e.g. the area leaves the mirror, or the root unmounts
    // for any renderer-side reason) unembeds with ITS appId so Main re-points
    // the view alive, and the renderer never destroys the carrier (Main owns
    // the guest).
    // What this does NOT cover: the actual 「放回主窗口」/window-close path —
    // production tears the renderer process down directly (Main's
    // `carrierWentAway` / teardown), so NO React cleanup runs there; Main
    // re-embeds and resets the occlusion state itself (parkTab). There is no
    // renderer-side assertion for that path by construction.
    view.unmount()
    await act(async () => {})
    expect(calls.canvasUnembed).toEqual([[SESSION, CANVAS_APP.appId]])
    expect(calls.canvasDestroy).toEqual([])
  })

  it('r2 Nit-3: the area leaving the mirror renders the empty card and unembeds the carrier with its appId', async () => {
    const store = createStore()
    seedCarrierTabs(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', role: 'user', title: 'Weather Card', url: '', app: CANVAS_APP },
      WEB_TAB,
    ], CANVAS_TAB_ID)
    const view = mountAreaWindow(store)
    expect(view.getByTestId('native-canvas-surface')).toBeTruthy()
    calls.canvasUnembed = []
    // The area vanishes from the mirror (the session died while this window
    // was still up): the carrier falls back to the empty card, the canvas
    // slot unmounts, and the cleanup names the appId.
    store.set(browserAreaMirrorsAtom, removeArea(store.get(browserAreaMirrorsAtom), { workspaceId: WS, remoteWorkspaceId: null, sessionId: SESSION }))
    await waitFor(() => expect(view.queryByTestId('native-canvas-surface')).toBeNull())
    expect(view.getByTestId('browser-area-window-empty')).toBeTruthy()
    expect(calls.canvasUnembed).toEqual([[SESSION, CANVAS_APP.appId]])
  })

  it('r2 Medium-1: opening the ⋯ menu reports occlusion; closing or unmounting releases the views', async () => {
    // The hook test's determinism recipe: the scan runs through SYNCHRONOUS
    // rAF, and re-scan steps go through the resize listener (MutationObserver
    // delivery across awaits is unreliable under happy-dom). happy-dom has no
    // stylesheet, so the covering layer needs an INLINE background to paint.
    const originalRaf = window.requestAnimationFrame
    const originalCaf = window.cancelAnimationFrame
    const originalElementFromPoint = document.elementFromPoint
    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect
    window.requestAnimationFrame = (cb: FrameRequestCallback) => { cb(0); return 0 }
    window.cancelAnimationFrame = () => {}
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.getAttribute?.('data-native-surface') === 'true') {
        return { x: 0, y: 60, width: 1000, height: 600, top: 60, left: 0, right: 1000, bottom: 660 } as DOMRect
      }
      return originalGetBoundingClientRect.call(this)
    }
    try {
      // PRODUCTION ORDER (r2 review Medium-A): the carrier's first frame is
      // the EMPTY card — the area mirror arrives later via the async
      // `list()` — so mount against an EMPTY store first. The hook's mount
      // effect runs while `paneVisible` is false (nothing armed); only the
      // mirror's arrival flips `Boolean(mirror)` and re-runs the effect AFTER
      // the commit that rendered the ref'd root. A pre-seeded store would
      // never exercise that transition — the false-green the review called
      // out.
      document.elementFromPoint = () => null
      const store = createStore()
      const view = mountAreaWindow(store)
      calls.setEmbedOcclusion = []
      calls.canvasSetEmbedOcclusion = []
      // Empty card: no chrome, no menu, and the hook must stay inert (no
      // reports at all — `report(false)` is deduped on the initial state).
      expect(view.getByTestId('browser-area-window-empty')).toBeTruthy()
      await act(async () => {})
      expect(calls.setEmbedOcclusion ?? []).toEqual([])
      expect(calls.canvasSetEmbedOcclusion ?? []).toEqual([])

      // The mirror arrives (canvas tab active) — the root element renders in
      // THIS commit and the hook arms in its effect right after (the forced
      // active-surface scan may legitimately report NOT-covered once — the
      // hand-off report to the newly active view). What must never happen
      // here is a COVERED report: nothing overlays the surface yet.
      seedCarrierTabs(store, [
        { id: CANVAS_TAB_ID, kind: 'canvas', role: 'user', title: 'Weather Card', url: '', app: CANVAS_APP },
        WEB_TAB,
      ], CANVAS_TAB_ID)
      await waitFor(() => expect(view.getByTestId('browser-area-canvas-menu')).toBeTruthy())
      const surface = view.getByTestId('browser-area-content-canvas')
      document.elementFromPoint = () => surface
      await act(async () => { window.dispatchEvent(new Event('resize')) })
      expect((calls.setEmbedOcclusion ?? []).some(([covered]) => covered === true)).toBe(false)
      expect((calls.canvasSetEmbedOcclusion ?? []).some(([covered]) => covered === true)).toBe(false)

      // Open the ⋯ menu (SimpleDropdown portals it to BODY — over the native
      // view): the scan now reports COVERED on both channels.
      fireEvent.keyDown(view.getByTestId('browser-area-canvas-menu'), { key: 'Enter' })
      await waitFor(() => expect(document.querySelector('[data-testid="browser-area-canvas-menu-back-to-chat"]')).toBeTruthy())
      // The portal menu div: item span → SimpleDropdownItem button → menu.
      const menuDiv = (document.querySelector('[data-testid="browser-area-canvas-menu-back-to-chat"]') as HTMLElement).parentElement!.parentElement!
      menuDiv.style.backgroundColor = 'rgb(250, 250, 251)' // inline paint (no stylesheet under happy-dom)
      document.elementFromPoint = () => menuDiv
      await act(async () => { window.dispatchEvent(new Event('resize')) })
      expect(calls.setEmbedOcclusion).toContainEqual([true])
      expect(calls.canvasSetEmbedOcclusion).toContainEqual([true])

      // Close the menu (Esc) → the portal is gone, the views come back.
      await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }) })
      document.elementFromPoint = () => surface
      await act(async () => { window.dispatchEvent(new Event('resize')) })
      expect(calls.setEmbedOcclusion).toContainEqual([false])
      expect(calls.canvasSetEmbedOcclusion).toContainEqual([false])

      // Covered again, then UNMOUNT: the cleanup releases the views (the
      // unmount branch of the release contract).
      fireEvent.keyDown(view.getByTestId('browser-area-canvas-menu'), { key: 'Enter' })
      await waitFor(() => expect(document.querySelector('[data-testid="browser-area-canvas-menu-back-to-chat"]')).toBeTruthy())
      const menuDiv2 = (document.querySelector('[data-testid="browser-area-canvas-menu-back-to-chat"]') as HTMLElement).parentElement!.parentElement!
      menuDiv2.style.backgroundColor = 'rgb(250, 250, 251)'
      document.elementFromPoint = () => menuDiv2
      calls.setEmbedOcclusion = []
      calls.canvasSetEmbedOcclusion = []
      await act(async () => { window.dispatchEvent(new Event('resize')) })
      expect(calls.setEmbedOcclusion).toContainEqual([true])
      calls.setEmbedOcclusion = []
      calls.canvasSetEmbedOcclusion = []
      view.unmount()
      await act(async () => {})
      expect(calls.setEmbedOcclusion).toEqual([[false]])
      expect(calls.canvasSetEmbedOcclusion).toEqual([[false]])
    } finally {
      window.requestAnimationFrame = originalRaf
      window.cancelAnimationFrame = originalCaf
      document.elementFromPoint = originalElementFromPoint
      HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect
    }
  })
})

describe('POO-265 U6: the carrier query payload', () => {
  it('parses sessionId + workspaceId; a missing workspaceId stays null', () => {
    expect(parseCarrierPayload('?sessionId=sess-1&workspaceId=ws-a')).toEqual({ sessionId: 'sess-1', workspaceId: 'ws-a' })
    expect(parseCarrierPayload('?sessionId=sess-1&workspaceId=')).toEqual({ sessionId: 'sess-1', workspaceId: null })
    expect(parseCarrierPayload('?sessionId=sess-1')).toEqual({ sessionId: 'sess-1', workspaceId: null })
  })

  it('a carrier window without a sessionId renders the invalid card, not the chrome', () => {
    const store = createStore()
    const view = render(createElement(Provider, { store }, createElement(CarrierRoot)))
    void store
    expect(view.getByTestId('browser-area-window-invalid')).toBeTruthy()
    expect(view.queryByTestId('browser-area-chrome')).toBeNull()
  })
})

describe('U6U7-r1 seam gap 2 (U9): the carrier wires the file tab OS actions through usePlatform', () => {
    it('carrierPlatformActions maps onOpenFileExternal -> electronAPI.openFile and onRevealInFinder -> showInFolder', async () => {
    const { default: React } = await import('react')
    const platformCtx = await import('../../../../../packages/ui/src/context/PlatformContext.tsx')
    const opened: string[] = []
    const revealed: string[] = []
    ;(window.electronAPI as any).openFile = async (path: string) => { opened.push(path) }
    ;(window.electronAPI as any).showInFolder = async (path: string) => { revealed.push(path) }

    const actions = carrierPlatformActions()
    actions.onOpenFileExternal?.('/tmp/doc.html')
    actions.onRevealInFinder?.('/tmp/doc.html')
    expect(opened).toEqual(['/tmp/doc.html'])
    expect(revealed).toEqual(['/tmp/doc.html'])

    // The provider actually DELIVERS the actions through context (the gap was
    // the missing provider — usePlatform() resolved to the empty default).
    let seen: any = null
    const Probe = () => {
      seen = platformCtx.usePlatform()
      return null
    }
    const { PlatformProvider } = platformCtx
    // `children` is a required prop of PlatformProviderProps — pass it in the
    // props object (createElement's children-argument overload does not type
    // for a required `children` prop).
    render(createElement(PlatformProvider, { actions, children: createElement(Probe) }))
    expect(seen?.onOpenFileExternal).toBe(actions.onOpenFileExternal)
    expect(seen?.onRevealInFinder).toBe(actions.onRevealInFinder)
    expect(typeof seen?.fileManagerName).toBe('string')
  })

  it('F9: openFile / showInFolder rejections surface the main-window failure toasts, not silence', async () => {
    const consoleErr = mock((_msg: string, _err?: unknown) => {})
    const originalConsoleError = console.error
    console.error = consoleErr as unknown as typeof console.error
    const electron = window.electronAPI as any
    electron.openFile = async () => { throw new Error('EACCES: denied') }
    electron.showInFolder = async () => { throw new Error('no file manager') }
    try {
      const actions = carrierPlatformActions()
      actions.onOpenFileExternal?.('/tmp/doc.html')
      await act(async () => {})
      expect(toastErrorSpy).toHaveBeenCalledTimes(1)
      expect(toastErrorSpy.mock.calls[0]![0]).toBe('toast.failedToOpenFile')
      // POO-304 (D1): error.message (English main-process prose) never
      // reaches the UI — the description is the localized generic copy.
      expect((toastErrorSpy.mock.calls[0]![1] as { description: string }).description).toBe('chat.unknownError')

      actions.onRevealInFinder?.('/tmp/doc.html')
      await act(async () => {})
      expect(toastErrorSpy).toHaveBeenCalledTimes(2)
      expect(toastErrorSpy.mock.calls[1]![0]).toBe('toast.failedToReveal')

      // A non-Error rejection falls back to the generic copy.
      toastErrorSpy.mockClear()
      electron.openFile = async () => { throw 'string-rejection' }
      actions.onOpenFileExternal?.('/tmp/doc.html')
      await act(async () => {})
      expect(toastErrorSpy).toHaveBeenCalledTimes(1)
      expect((toastErrorSpy.mock.calls[0]![1] as { description: string }).description).toBe('chat.unknownError')
      expect(consoleErr).toHaveBeenCalled()
    } finally {
      console.error = originalConsoleError
    }
  })
})

describe('F3 (final review): the carrier root error boundary', () => {
  it('a child render throw renders the readable fallback card, not a blank window', () => {
    // React logs the caught error through console.error — silence it for the
    // assertion (the boundary's own log + React's internal one).
    const consoleErr = mock((_msg: string, _err?: unknown) => {})
    const originalConsoleError = console.error
    console.error = consoleErr as unknown as typeof console.error
    try {
      function Boom(): null {
        throw new Error('carrier render crash')
      }
      const view = render(createElement(CarrierErrorBoundary, { children: createElement(Boom) }))
      expect(view.getByTestId('browser-area-window-crashed')).toBeTruthy()
      // The stub t returns the key — both copy lines are present and readable.
      expect(view.getByText('browserArea.carrierCrashed.title')).toBeTruthy()
      expect(view.getByText('browserArea.carrierCrashed.description')).toBeTruthy()
      expect(view.queryByTestId('browser-area-chrome')).toBeNull()
      expect(consoleErr).toHaveBeenCalled()
    } finally {
      console.error = originalConsoleError
    }
    cleanup()
  })
})
