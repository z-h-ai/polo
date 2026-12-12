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
// the animated width is exposed via data-motion-width (happy-dom never runs
// the real animation).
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
  const { createElement } = require('react')
  const Tooltip = ({ children }: any) => children ?? null
  const TooltipTrigger = ({ children }: any) => children ?? null
  const TooltipContent = ({ children }: any) => createElement('div', null, children ?? null)
  // U8b: the pane's content slot now links FileTabContent (built-in viewer)
  // and the nav row's file actions — the same link-time stubs the tab-strip
  // test uses, so the named imports resolve without loading the real barrel.
  const passthrough = (tag: string) => ({ children, content, filePath }: any) => createElement(tag, null, children ?? content ?? filePath ?? null)
  const usePlatform = () => ({ onOpenFileExternal: () => {}, onRevealInFinder: () => {} })
  const classifyFile = () => ({ canPreview: true, type: 'text' })
  return {
    BrowserControls, SimpleDropdown, SimpleDropdownItem, Tooltip, TooltipTrigger, TooltipContent,
    CodeBlock: passthrough('pre'),
    FullscreenOverlayBaseHeader: passthrough('div'),
    CodePreviewOverlay: passthrough('div'),
    ImagePreviewOverlay: passthrough('div'),
    JSONPreviewOverlay: passthrough('div'),
    PDFPreviewOverlay: passthrough('div'),
    Markdown: passthrough('div'),
    // POO-321 复查 (P2-6): FileTabContent → OfficeDocumentView imports these
    // two office components from the same barrel — without the named exports
    // the whole suite died at link time (`Export named 'OfficeTextVersion'
    // not found`) since ecc274eb8. Passthroughs: no test here opens an office
    // tab (classifyFile → text), only the import must resolve.
    OfficePreview: passthrough('div'),
    OfficeTextVersion: passthrough('div'),
    classifyFile,
    usePlatform,
  }
})

// The pane imports dispatchGenUiAppPin from the GenUiAppCard module path —
// capture the dispatched pin event here (the ⋯ menu's contract).
const pinEvents: unknown[] = []
mock.module('@polo-ai/ui/chat/GenUiAppCard', () => ({
  GENUI_APP_PIN_EVENT: 'craft:pin-genui-app',
  dispatchGenUiAppPin: (detail: unknown) => { pinEvents.push(detail) },
}))

// Relative to THIS test file (bun resolves mock.module specifiers from here).
mock.module('../CanvasPane', () => ({
  CanvasPaneCard: () => (createElement as any)('div', { 'data-testid': 'canvas-pane-card' }, 'canvas'),
}))

// --- electronAPI capture -------------------------------------------------------

const paneCalls: Record<string, unknown[][]> = {
  embed: [], unembed: [], setEmbedBounds: [], setElementPicking: [], navigate: [],
}
const areaCalls: Record<string, unknown[][]> = {}

function capture(record: Record<string, unknown[][]>, name: string) {
  return async (...args: unknown[]) => {
    ;(record[name] ??= []).push(args)
    if (name === 'navigate') return { url: args[1], title: '' }
    return undefined
  }
}

let seededList: unknown[] = []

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
      onStateChanged: (_cb: unknown) => () => {},
      onRemoved: (_cb: unknown) => () => {},
      onElementPickerEvent: (_cb: unknown) => () => {},
      onDownloadEvent: (_cb: unknown) => () => {},
      onOpenRequested: (_cb: unknown) => () => {},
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
    },
  },
})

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
const { browserInstancesMapAtom } = await import('@/atoms/browser-pane')
const { activeElementPickingAtom } = await import('@/atoms/sidebar-browser')
const { RightSidebarPane } = await import('../RightSidebarPane')
const { PANEL_EDGE_INSET } = await import('../panel-constants')

const WS = 'ws-a'
const SESSION = 'sess-1'
const KEY = areaKey(WS, SESSION)
const WIDTH_KEY = `${WS}:${SESSION}`
const CANVAS_APP = { appId: 'app-1', title: 'Weather Card', indexPath: '/bundles/app-1/index.html', version: 3 }
const CANVAS_TAB_ID = `canvas:${SESSION}`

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
    expect(view.queryByTestId('canvas-pane-card')).toBeNull()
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

  it('U5: an active canvas tab renders the area chrome AND the canvas slot carrier', () => {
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
    expect(view.getByTestId('canvas-pane-card')).toBeTruthy()
    expect(view.queryByTestId('right-pane-tabs')).toBeNull()
    expect(view.queryByTestId('canvas-pane-card-popout')).toBeNull()
    // Address bar shows the app title + version read-only.
    expect(view.getByTestId('browser-area-address-readonly').textContent).toContain('Weather Card')
    expect(view.getByTestId('browser-area-canvas-version').textContent).toBe('v3')
    // ⋯ menu exists on the canvas tab (the pin entry lives in it).
    expect(view.getByTestId('browser-area-canvas-menu')).toBeTruthy()
  })

  it('U5: switching from the canvas tab to a web tab swaps the slot; back again restores it', async () => {
    const store = createStore()
    seedArea(store, [
      { id: 't-web', title: 'Docs', url: 'https://example.com/docs' },
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
    ], { activeTabId: CANVAS_TAB_ID })
    const view = mountPane(store)
    expect(view.getByTestId('canvas-pane-card')).toBeTruthy()

    seedArea(store, [
      { id: 't-web', title: 'Docs', url: 'https://example.com/docs' },
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
    ], { activeTabId: 't-web' })
    await act(async () => {})
    expect(view.getByTestId('browser-area-content-web')).toBeTruthy()
    expect(view.queryByTestId('browser-area-content-canvas')).toBeNull()
    expect(view.queryByTestId('canvas-pane-card')).toBeNull()

    seedArea(store, [
      { id: 't-web', title: 'Docs', url: 'https://example.com/docs' },
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
    ], { activeTabId: CANVAS_TAB_ID })
    await act(async () => {})
    expect(view.getByTestId('browser-area-content-canvas')).toBeTruthy()
    expect(view.getByTestId('canvas-pane-card')).toBeTruthy()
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

  it('U5: the canvas ⋯ menu 「保存到本机」 (genui.app.pin, ex 固定到标签页) dispatches the shared pin event', async () => {
    const store = createStore()
    seedArea(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
    ])
    const view = mountPane(store)

    // The trigger carries the generic ⋯ name; SimpleDropdown opens on Enter /
    // Space / ArrowDown over a closed trigger (U4a r1 keyboard contract) —
    // then the item fires the SAME `craft:pin-genui-app` event the inline
    // card dispatches (GenUiAppPinBridge runs audit + install + open).
    const trigger = view.getByTestId('browser-area-canvas-menu')
    await act(async () => { fireEvent.keyDown(trigger, { key: 'Enter' }) })
    const item = await waitFor(() => view.getByText('genui.app.pin'))
    fireEvent.click(item)
    await act(async () => {})
    expect(pinEvents).toEqual([{
      requestId: expect.any(String),
      sessionId: SESSION,
      appId: CANVAS_APP.appId,
      title: CANVAS_APP.title,
      indexPath: CANVAS_APP.indexPath,
      version: CANVAS_APP.version,
    }])
  })

  it('U5: an ACTIVE canvas tab + collapsed area folds the pane to 0% with no slot (the carrier unmounts, Main keeps it)', async () => {
    const store = createStore()
    seedArea(store, [
      { id: CANVAS_TAB_ID, kind: 'canvas', title: 'Weather Card', url: '', app: CANVAS_APP },
    ])
    const view = mountPane(store)
    expect(view.getByTestId('canvas-pane-card')).toBeTruthy()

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
    expect(view.queryByTestId('canvas-pane-card')).toBeNull()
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
