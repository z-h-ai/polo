/**
 * POO-265 — the file-preview → browser-area handoff (presentation-triggered
 * edge rule).
 *
 * AppShellContent runs `useFilePreviewAreaHandoff` over the area mirror facts
 * it already derives. While a preview is visible the pane shows the preview
 * (preview > area); the area reclaims the pane when the mirror changes while
 * the area is presented (closed → open, collapsed → expanded, tab added,
 * active tab switched) — one hide per edge. This file locks:
 * - the hook unit rules (baseline on the first visible frame; any signature
 *   change while the area is presented hides ONCE; collapse is not an edge;
 *   re-baselining after the preview was hidden — a fallback-opened preview is
 *   not instantly hidden; area closing never hides);
 * - the composed behavior on the REAL RightSidebarPane: preview visible with
 *   no area → the preview wins; the conversation link opens the area (the
 *   mirror gains tabs) → the edge hides the preview, the area chrome renders
 *   and the tab is embedded.
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/hooks/__tests__/use-file-preview-area-handoff.isolated.ts`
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
  return key
}

mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: any) => children ?? null,
}))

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
  // POO-450 review (R4 同类补桩): the graph's REAL easing importers
  // (ImageCardStack via the markdown face chain) link these named exports
  // from the same module — bun's motion build lacks them, so stub them here
  // (no assertion reads them). Pre-existing red at HEAD, not branch-caused.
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

// U8b r2: the pane's content slot links FileTabContent (built-in viewer), the
// nav row's file actions, and the preview overlays — the real @polo-ai/ui
// barrel evaluates a Vite-only pdfjs worker import bun cannot load, so the
// barrel is replaced while keeping the REAL component implementations by file
// path (same mock set as RightSidebarPane.interaction.isolated.ts). The
// ThemeContext module evaluates a Vite-only import.meta.glob — an absent
// provider (undefined → light) is the degraded contract.
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => { throw new Error('useTheme must be used within a ThemeProvider') },
}))
mock.module('@polo-ai/ui', () => {
  const uiRoot = new URL('../../../../../../packages/ui/src/components/ui/', import.meta.url).pathname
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
  // useViewerChromeLayout). This suite's composed case drives the REAL pane
  // — BrowserAreaChrome's row layout calls setWidth/setOutlet/getLayout on
  // the registry — so link the REAL pure-react module (bun loads it
  // directly; a shallow stub breaks those calls).
  const viewerChrome = require(new URL(
    '../../../../../../packages/ui/src/components/overlay/viewer-chrome.tsx',
    import.meta.url,
  ).pathname) as Record<string, any>
  const passthrough = (tag: string) => ({ children, content, filePath }: any) => createElement(tag, null, children ?? content ?? filePath ?? null)
  const usePlatform = () => ({ onOpenFileExternal: () => {}, onRevealInFinder: () => {} })
  const classifyFile = () => ({ canPreview: true, type: 'text' })
  return {
    BrowserControls, SimpleDropdown, SimpleDropdownItem, Tooltip, TooltipTrigger, TooltipContent,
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
    CodeBlock: passthrough('pre'),
    // POO-449 (U5) + POO-450 (U9): the real pane graph imports the paged PDF
    // viewer, the viewer-state provider and the change-highlight helpers from
    // '@polo-ai/ui' — inert stubs close the imports.
    PdfPagedViewer: passthrough('div'),
    ViewerStateKeyProvider: passthrough('div'),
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
    applyChangeHighlights: () => {},
    clearChangeHighlights: () => {},
    ensureFileEditorHighlightStyles: () => {},
    findTextRange: () => null,
    revealTextRange: () => {},
    // POO-450 review R6: FilePreviewPane's lazy-face boundary reports through
    // lib/error-reporting, which imports these two chunk helpers from the same
    // barrel — link-time stubs only (no report fires in this suite).
    loadChunkWithFreshUrl: (loader: () => Promise<unknown>) => loader(),
    pickChunkExport: (module: Record<string, unknown>, name: string) => module[name],
    FullscreenOverlayBaseHeader: passthrough('div'),
    CodePreviewOverlay: passthrough('div'),
    ImagePreviewOverlay: passthrough('div'),
    JSONPreviewOverlay: passthrough('div'),
    PDFPreviewOverlay: passthrough('div'),
    Markdown: passthrough('div'),
    classifyFile,
    usePlatform,
    // The pane graph also names these barrel exports; none are exercised by
    // this suite's assertions, so null stubs keep the imports closed
    // (POO-333 组B). POO-368 rule 10 added isPreviewableFileName to the
    // graph (FileTabContent's not-previewable dispatch reads it at import).
    Spinner: () => null,
    FileTypeIcon: () => null,
    getFileTypeLabel: () => 'File',
    isPreviewableFileName: (fileName: string) => /\.(html?|md|txt|json|pdf|png|jpe?g|gif|webp|svg|docx|xlsx|pptx)$/i.test(fileName ?? ''),
    // POO-449 (U10): FileTabContent's legacy dispatch reads this at import.
    legacyOfficeKind: (filePath: string) => {
      const ext = filePath.slice(filePath.lastIndexOf('.') + 1).toLowerCase()
      return ext === 'doc' || ext === 'xls' || ext === 'ppt' ? ext : null
    },
    OfficePreview: () => null,
    OfficeTextVersion: () => null,
    MultiDiffPreviewOverlay: () => null,
    TerminalPreviewOverlay: () => null,
    GenericOverlay: () => null,
    DataTableOverlay: () => null,
    DocumentFormattedMarkdownOverlay: () => null,
    ActivityCardsOverlay: () => null,
    // POO-585 (v0.124.0): the pane graph's viewer-chrome chain (FilePreviewPane /
    // RightSidebarPane) names these barrel exports; this suite's stub predates
    // them. Hooks resolve to the「outside a tabbed host」null path (the
    // pre-POO-585 rendering); the host-side registry (unused here — no tabbed
    // host mounts) is a no-op object matching the real one's initial state.
    // Snapshot getters return STABLE references — useSyncExternalStore compares
    // with Object.is (the real registry caches these fields too).
    useViewerChrome: () => null,
    useViewerChromeLayout: () => null,
    useViewerChromeCapabilities: () => {},
    useViewerChromeMenuActions: () => {},
    useViewerChromeZoom: () => {},
    ViewerChromePortal: () => null,
    ViewerChromeOutlet: () => null,
    ViewerChromeProvider: ({ children }: { children?: unknown }) => children ?? null,
    createViewerChromeRegistry: () => {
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
mock.module('@polo-ai/ui/chat/GenUiAppCard', () => ({
  GENUI_APP_PIN_EVENT: 'craft:pin-genui-app',
  dispatchGenUiAppPin: () => {},
  // RightSidebarPane's ⋯ menu 「保存到空间」 dispatch — the pane imports it
  // from this module path, so the stub must name it for the load to close.
  dispatchGenUiAppPublish: () => {},
}))
// ChatDisplay imports this sibling subpath (POO-333 组B).
mock.module('@polo-ai/ui/chat/genuiToolInputDeltas', () => ({
  clearGenUiToolInputDeltasForSession: () => {},
}))

// Relative to THIS test file (bun resolves mock.module specifiers from here).
mock.module('../../components/app-shell/CanvasPane', () => ({
  CanvasPaneCard: () => (createElement as any)('div', { 'data-testid': 'canvas-pane-card' }, 'canvas'),
}))

// --- electronAPI capture -------------------------------------------------------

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
      popOut: capture(areaCalls, 'popOut'),
      returnToSidebar: capture(areaCalls, 'returnToSidebar'),
      focusPopout: capture(areaCalls, 'focusPopout'),
      setActiveSession: capture(areaCalls, 'setActiveSession'),
      setAreaFocus: capture(areaCalls, 'setAreaFocus'),
      setControlSupported: capture(areaCalls, 'setControlSupported'),
      onStateChanged: () => () => {}, onRemoved: () => () => {}, onFlashTab: () => () => {}, onControlChanged: () => () => {},
    },
  },
})

const { render, cleanup, act } = await import('@testing-library/react')
const React = await import('react')
const { createElement, useState } = React
const { renderHook } = await import('@testing-library/react')
const { Provider, createStore, useAtomValue } = await import('jotai')
const { browserAreaMirrorsAtom, upsertAreaInfo, resolveSessionArea } = await import('@/atoms/browser-area')
const { useFilePreviewAreaHandoff } = await import('../use-file-preview-area-handoff')
const { RightSidebarPane } = await import('@/components/app-shell/RightSidebarPane')

const WS = 'ws-a'
const SESSION = 'sess-1'

interface HookProps {
  previewVisible: boolean
  areaPresented: boolean
  tabCount: number
  activeTabId: string | null
  collapsed: boolean
}

const signatureOf = (p: Pick<HookProps, 'tabCount' | 'activeTabId' | 'collapsed'>) => ({
  tabCount: p.tabCount,
  activeTabId: p.activeTabId,
  collapsed: p.collapsed,
})

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  for (const record of [paneCalls, areaCalls]) for (const key of Object.keys(record)) record[key].length = 0
})

describe('useFilePreviewAreaHandoff unit rules (presentation-triggered edge)', () => {
  it('keeps the preview while the area is presented and the mirror is unchanged', () => {
    // Baseline flow: the preview opened over an ALREADY-presented area — no
    // mirror change since, so the preview keeps the pane.
    const onHide = mock(() => {})
    renderHook(() => useFilePreviewAreaHandoff({
      filePreviewVisible: true,
      areaPresented: true,
      areaSignature: { tabCount: 1, activeTabId: 't1', collapsed: false },
      onHideFilePreview: onHide,
    }))
    expect(onHide).not.toHaveBeenCalled()
  })

  it('hides ONCE when the area opens after the preview became visible', () => {
    const onHide = mock(() => {})
    const hook = renderHook(({ areaPresented, tabCount }: { areaPresented: boolean; tabCount: number }) =>
      useFilePreviewAreaHandoff({
        filePreviewVisible: true,
        areaPresented,
        areaSignature: signatureOf({ tabCount, activeTabId: tabCount > 0 ? 't1' : null, collapsed: false }),
        onHideFilePreview: onHide,
      }), { initialProps: { areaPresented: false, tabCount: 0 } })
    expect(onHide).not.toHaveBeenCalled()
    // The conversation link opens the area: the mirror gains a tab (an edge).
    hook.rerender({ areaPresented: true, tabCount: 1 })
    expect(onHide).toHaveBeenCalledTimes(1)
    // The edge is consumed — a re-render on the same mirror does not re-hide.
    hook.rerender({ areaPresented: true, tabCount: 1 })
    expect(onHide).toHaveBeenCalledTimes(1)
  })

  it('hides when a tab is added while the area is presented', () => {
    const onHide = mock(() => {})
    const hook = renderHook(({ tabCount }: { tabCount: number }) =>
      useFilePreviewAreaHandoff({
        filePreviewVisible: true,
        areaPresented: true,
        areaSignature: signatureOf({ tabCount, activeTabId: 't1', collapsed: false }),
        onHideFilePreview: onHide,
      }), { initialProps: { tabCount: 1 } })
    hook.rerender({ tabCount: 2 })
    expect(onHide).toHaveBeenCalledTimes(1)
  })

  it('hides when the active tab switches', () => {
    const onHide = mock(() => {})
    const hook = renderHook(({ activeTabId }: { activeTabId: string }) =>
      useFilePreviewAreaHandoff({
        filePreviewVisible: true,
        areaPresented: true,
        areaSignature: signatureOf({ tabCount: 2, activeTabId, collapsed: false }),
        onHideFilePreview: onHide,
      }), { initialProps: { activeTabId: 't1' } })
    hook.rerender({ activeTabId: 't2' })
    expect(onHide).toHaveBeenCalledTimes(1)
  })

  it('collapse is not an edge; re-expanding is (one hide)', () => {
    const onHide = mock(() => {})
    const hook = renderHook(({ collapsed }: { collapsed: boolean }) =>
      useFilePreviewAreaHandoff({
        filePreviewVisible: true,
        areaPresented: !collapsed,
        areaSignature: signatureOf({ tabCount: 1, activeTabId: 't1', collapsed }),
        onHideFilePreview: onHide,
      }), { initialProps: { collapsed: false } })
    // Expand → collapse: the area does not want the pane — silent.
    hook.rerender({ collapsed: true })
    expect(onHide).not.toHaveBeenCalled()
    // Collapse → expand: a presentation edge — hide once.
    hook.rerender({ collapsed: false })
    expect(onHide).toHaveBeenCalledTimes(1)
  })

  it('re-baselines after the preview was hidden — a reopened preview is not instantly hidden', () => {
    const onHide = mock(() => {})
    const hook = renderHook(({ previewVisible, tabCount }: { previewVisible: boolean; tabCount: number }) =>
      useFilePreviewAreaHandoff({
        filePreviewVisible: previewVisible,
        areaPresented: true,
        areaSignature: signatureOf({ tabCount, activeTabId: 't1', collapsed: false }),
        onHideFilePreview: onHide,
      }), { initialProps: { previewVisible: true, tabCount: 1 } })
    // The fallback path hides the preview (e.g. the area opened)…
    hook.rerender({ previewVisible: false, tabCount: 1 })
    // …and something re-opens a preview at the SAME mirror state: the fresh
    // baseline must keep it visible, not immediately hide it again.
    hook.rerender({ previewVisible: true, tabCount: 1 })
    expect(onHide).not.toHaveBeenCalled()
    // Only a LATER mirror change yields the pane.
    hook.rerender({ previewVisible: true, tabCount: 2 })
    expect(onHide).toHaveBeenCalledTimes(1)
  })

  it('never hides while the area is closed (a closing area does not take the pane)', () => {
    const onHide = mock(() => {})
    const hook = renderHook(({ tabCount }: { tabCount: number }) =>
      useFilePreviewAreaHandoff({
        filePreviewVisible: true,
        areaPresented: tabCount > 0,
        areaSignature: signatureOf({ tabCount, activeTabId: tabCount > 0 ? 't1' : null, collapsed: false }),
        onHideFilePreview: onHide,
      }), { initialProps: { tabCount: 1 } })
    // The area closes (tabs emptied) — signature changed, but not presented.
    hook.rerender({ tabCount: 0 })
    expect(onHide).not.toHaveBeenCalled()
  })
})

describe('file preview + area on the REAL pane (composed)', () => {
  it('preview visible + no area → the preview wins; opening the area hides it once and the area embeds', async () => {
    const store = createStore()

    // The AppShell-shaped host: it derives the area facts from the mirror
    // (the exact wiring AppShell uses) and owns the preview visibility.
    let hidePreview: () => void = () => {}
    function Shell() {
      const [previewVisible, setPreviewVisible] = useState(true)
      hidePreview = () => setPreviewVisible(false)
      const mirrors = useAtomValue(browserAreaMirrorsAtom)
      const sessionArea = resolveSessionArea(mirrors, SESSION, WS, null)
      const areaPresented = Boolean(sessionArea && sessionArea.info.tabs.length > 0 && !sessionArea.info.collapsed && !sessionArea.info.popout)
      useFilePreviewAreaHandoff({
        filePreviewVisible: previewVisible,
        areaPresented,
        areaSignature: {
          tabCount: sessionArea?.info.tabs.length ?? 0,
          activeTabId: sessionArea?.info.activeTabId ?? null,
          collapsed: sessionArea?.info.collapsed ?? false,
        },
        onHideFilePreview: hidePreview,
      })
      // The pane mounts whenever the preview OR the area occupies the slot;
      // while the preview wins, the area stays behind it.
      return createElement(RightSidebarPane, {
        layoutKey: `${WS}:${SESSION}`,
        canvasSessionId: SESSION,
        canvasApp: null,
        getLayoutRect: () => null,
        currentSessionId: SESSION,
        activeWorkspaceId: WS,
        remoteWorkspaceId: null,
        visible: true,
        filePreview: createElement('div', { 'data-testid': 'file-preview-slot' }, 'preview'),
        filePreviewVisible: previewVisible,
      } as never)
    }

    // Phase 1 — the preview is open, the area is closed (empty mirror) → the
    // preview slot wins, visible, no area chrome behind it.
    const view = render(createElement(Provider, { store }, createElement(Shell)))
    const slotBefore = view.getByTestId('file-preview-slot')
    expect((slotBefore.parentElement as HTMLElement).hasAttribute('hidden')).toBe(false)
    expect(view.queryByTestId('browser-area-chrome')).toBeNull()
    expect(paneCalls.embed).toEqual([])

    // Phase 2 — a conversation link opens the area (the mirror gains a tab):
    // the presentation edge fires, the preview yields and the area renders +
    // embeds.
    await act(async () => {
      store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), {
        workspaceId: WS,
        remoteWorkspaceId: null,
        sessionId: SESSION,
        tabs: [{ kind: 'web' as const, role: 'user' as const, id: 't1', title: 'Tab t1', url: 'https://example.com/t1' }],
        activeTabId: 't1',
        collapsed: false,
        recentlyClosed: [],
        popout: null,
      } as never))
    })
    // The preview slot is HIDDEN (production keeps the retained previewState
    // mounted behind `hidden`), and the area chrome + embed slot render.
    const slotAfter = view.getByTestId('file-preview-slot')
    expect((slotAfter.parentElement as HTMLElement).hasAttribute('hidden')).toBe(true)
    expect(view.getByTestId('browser-area-chrome')).toBeTruthy()
    expect(view.getByTestId('browser-area-content-web')).toBeTruthy()

    // The active tab is embedded at the slot's bounds (the embed call is the
    // contract here — happy-dom rects are zero-sized).
    expect(paneCalls.embed.map((args) => args[0])).toContain('t1')
  })
})
