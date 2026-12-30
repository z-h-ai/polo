/**
 * POO-368 U2 (rule 02 C) — the popout RETURN visibility, shell-level wiring
 * (`useRightPaneReturnVisibility`, mounted by AppShell because the pane
 * itself is unmounted while its area rides the standalone window):
 *
 * - foreign surface (surface hidden / another conversation selected): the
 *   mirror's popout→null flip raises a toast with the owning project's name
 *   and a 「前往」 action whose click activates the project tab, selects the
 *   conversation and expands the pane (user-initiated only);
 * - owning surface: the flip raises NOTHING (the existing presentation runs);
 * - an AUTO carrier's return (popout manual:false — the narrow-window
 *   pop-out that rides the session switch) raises NOTHING (U2 复查 P1: the
 *   pre-fix code toasted it);
 * - a return under a project sub-view overlay (source C) takes the owning
 *   branch — ZERO toast, no 「前往」 (U2 复查 P2: an overlay is a view
 *   inside the owning surface, never foreign);
 * - a flip for an EMPTY area (session torn down with its carrier) raises
 *   nothing — there is nothing left to travel to;
 * - an area already unpopped at mount is baseline, not a return.
 *
 * Same isolated harness discipline as RightSidebarPane.interaction.isolated
 * (real atoms on a provider store; sonner captured). Run per-file:
 * `bun test ./apps/electron/src/renderer/components/app-shell/__tests__/RightSidebarPane.return-visibility.isolated.ts`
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

// t echoes interpolation values so the toast message assertion can pin the
// 「项目名」 payload (U1's copy interpolates {{project}}).
const stubT = (key: string, opts?: Record<string, unknown>) =>
  opts && typeof opts.project === 'string' ? `${key}:${opts.project}` : key

mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: any) => children ?? null,
}))

mock.module('motion/react', () => {
  const { createElement } = require('react')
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
  return {
    motion: motionProxy,
    useReducedMotion: () => true,
    AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
    // POO-450 review (F1 补桩): the pane chain's REAL easing importers
    // (ImageCardStack via the markdown face) link these named exports from
    // the same module — bun's motion build lacks them, so stub them here
    // (no assertion reads them).
    animate: () => ({ stop: () => {} }),
    easeIn: (t: number) => t,
    easeOut: (t: number) => t,
    easeInOut: (t: number) => t,
    mix: (a: number, b: number, t: number) => a + (b - a) * t,
    wrap: (min: number, max: number, v: number) => min + ((((v - min) % (max - min)) + max - min) % (max - min)),
    useMotionValue: (initial: number) => ({ get: () => initial, set: () => {}, on: () => () => {} }),
    useTransform: () => ({ get: () => 0, set: () => {}, on: () => () => {} }),
  }
})

const toastInfo = mock((_msg: string, _opts?: unknown) => {})
mock.module('sonner', () => ({
  toast: {
    success: () => {},
    error: () => {},
    warning: () => {},
    info: (msg: string, opts?: unknown) => { toastInfo(msg, opts) },
  },
  Toaster: () => null,
}))

mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => { throw new Error('useTheme must be used within a ThemeProvider') },
}))

// The @polo-ai/ui BARREL evaluates a Vite-only pdfjs worker import that bun
// cannot load — replace the barrel with the same link-time stubs the
// interaction harness uses (only the imports must resolve; no UI renders in
// this file beyond the pane shell's DOM).
mock.module('@polo-ai/ui', () => {
  const uiRoot = new URL('../../../../../../../packages/ui/src/components/ui/', import.meta.url).pathname
  const { BrowserControls } = require(`${uiRoot}BrowserControls.tsx`)
  const { SimpleDropdown, SimpleDropdownItem } = require(`${uiRoot}SimpleDropdown.tsx`)
  const { createElement } = require('react')
  const Tooltip = ({ children }: any) => children ?? null
  const TooltipTrigger = ({ children }: any) => children ?? null
  const TooltipContent = ({ children }: any) => createElement('div', null, children ?? null)
  const passthrough = (tag: string) => ({ children, content }: any) => createElement(tag, null, children ?? content ?? null)
  // POO-585 ride-along (发版门禁 isolated 泳道修复): the pane graph's real
  // chain names the viewer-chrome barrel exports (RightSidebarPane:
  // createViewerChromeRegistry/ViewerChromeProvider; BrowserAreaNavRow:
  // ViewerChromeOutlet; FilePreviewPane: ViewerChromePortal/useViewerChrome/
  // useViewerChromeCapabilities/useViewerChromeLayout; AiQuietMarker:
  // useViewerChromeLayout). This suite renders the REAL pane shell, whose
  // BrowserAreaChrome calls setWidth/setOutlet/getLayout on the registry, so
  // link the REAL pure-react module (bun loads it directly; a shallow stub
  // breaks those calls).
  const viewerChrome = require(new URL(
    '../../../../../../../packages/ui/src/components/overlay/viewer-chrome.tsx',
    import.meta.url,
  ).pathname) as Record<string, any>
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
    OfficePreview: passthrough('div'),
    OfficeTextVersion: passthrough('div'),
    classifyFile: () => ({ canPreview: true, type: 'text' }),
    // POO-450 (U9): the pane's FilePreviewPane imports the change-highlight
    // helpers from the same barrel — this suite never marks text.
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
    // U3's FileTabContent imports this from the same barrel — link-time stub
    // only (same pattern as the office passthroughs; no test here exercises
    // the unpreviewable path).
    isPreviewableFileName: () => true,
    legacyOfficeKind: () => null, // POO-449 (U10): the graph imports it (FileTabContent).
    usePlatform: () => ({ onOpenFileExternal: () => {}, onRevealInFinder: () => {} }),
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
  }
})
mock.module('@polo-ai/ui/chat/GenUiAppCard', () => ({
  GENUI_APP_PIN_EVENT: 'craft:pin-genui-app',
  dispatchGenUiAppPin: () => {},
  GENUI_APP_PUBLISH_EVENT: 'craft:publish-genui-app',
  dispatchGenUiAppPublish: () => {},
  GENUI_APP_CANVAS_FOCUS_EVENT: 'craft:focus-genui-canvas',
  GENUI_SESSION_ID_PATTERN: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
  buildGenUiAppSrc: (indexPath?: string) => indexPath ?? 'data:text/html,<p>x</p>',
  createMountNonce: () => 'test-nonce',
  getGenUiAppPartition: (sessionId: string | null) => `genui-app-${sessionId ?? 'unknown'}`,
  useGenUiGuestWebview: () => {},
}))

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    isChannelAvailable: () => false,
    browserPane: {
      list: async () => [],
      onStateChanged: (_cb: unknown) => () => {},
      takeWorkspacesRecoveryNotice: async () => null,
      onRemoved: (_cb: unknown) => () => {},
      onElementPickerEvent: (_cb: unknown) => () => {},
      onDownloadEvent: (_cb: unknown) => () => {},
      onFindResult: (_cb: unknown) => () => {},
    },
    browserArea: {
      list: async () => [],
      onStateChanged: (_cb: unknown) => () => {},
      onRemoved: (_cb: unknown) => () => {},
      onFlashTab: (_cb: unknown) => () => {},
      onControlChanged: (_cb: unknown) => () => {},
    },
    canvasPane: {
      onStateChanged: (_cb: unknown) => () => {},
    },
  },
})

const { render, cleanup, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { Provider, createStore } = await import('jotai')
const { areaKey, browserAreaMirrorsAtom, upsertAreaInfo } = await import('@/atoms/browser-area')
const { rightPaneProjectOverlaySuspendAtom, rightPaneSurfaceHiddenSuspendAtom } = await import('@/atoms/right-pane-suspension')
const { sessionMetaMapAtom } = await import('@/atoms/sessions')
const { openTabsAtom } = await import('@/atoms/tab-browser')
const { projectTabId } = await import('../../../../shared/tab-browser-types')
const { RightSidebarPane, useRightPaneReturnVisibility } = await import('../RightSidebarPane')

const WS = 'ws-a'
const SESSION = 'sess-1'
const PROJECT_ID = 'p1'
const PROJECT_TAB_ID = projectTabId(PROJECT_ID)
const KEY = areaKey(WS, SESSION)

function makeInfo(tabs: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    workspaceId: WS,
    remoteWorkspaceId: null,
    sessionId: SESSION,
    tabs,
    activeTabId: (tabs[0] as { id?: string } | undefined)?.id ?? null,
    collapsed: false,
    recentlyClosed: [],
    popout: null,
    ...overrides,
  }
}

function seedArea(store: ReturnType<typeof createStore>, overrides: Record<string, unknown> = {}) {
  const info = makeInfo([{ id: 't1', kind: 'web', role: 'user', title: 'Tab t1', url: 'https://example.com/t1' }], overrides)
  const mirrors = upsertAreaInfo(store.get(browserAreaMirrorsAtom), info as never)
  store.set(browserAreaMirrorsAtom, mirrors)
}

const PROJECT_TAB = {
  id: PROJECT_TAB_ID,
  appId: `app-${PROJECT_TAB_ID}`,
  type: 'project' as const,
  title: '项目A',
  project: {
    projectId: PROJECT_ID,
    name: '项目A',
    organizationProductSpaceId: 'sp-1',
    myRole: 'owner' as const,
  },
}

const navCalls: Record<string, unknown[][]> = { navigate: [], activate: [], expand: [] }
const capture = (name: string) => async (...args: unknown[]) => {
  ;(navCalls[name] ??= []).push(args)
  return undefined
}

function HookConsumer({ currentSessionId }: { currentSessionId: string | null }) {
  useRightPaneReturnVisibility({
    currentSessionId,
    activeWorkspaceId: WS,
    remoteWorkspaceId: null,
    navigateToSession: capture('navigate'),
    activateProjectTab: capture('activate'),
    expandArea: capture('expand'),
  })
  return null
}

function mount(store: ReturnType<typeof createStore>, currentSessionId: string | null = SESSION) {
  return render(createElement(Provider, { store }, createElement(HookConsumer, { currentSessionId })))
}

/** Flip the area's popout off in the mirror (Main's teardown broadcast). */
async function returnArea(store: ReturnType<typeof createStore>) {
  seedArea(store, { popout: null })
  await act(async () => {})
}

function lastToastAction(): (() => void) | null {
  const call = toastInfo.mock.calls[toastInfo.mock.calls.length - 1]
  const opts = call?.[1] as { action?: { onClick: () => void } } | undefined
  return opts?.action?.onClick ?? null
}

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  for (const record of Object.values(navCalls)) record.length = 0
  toastInfo.mockClear()
  window.localStorage.clear()
})

describe('POO-368 U2 — popout return visibility (rule 02 C)', () => {
  it('foreign (another conversation selected, owning tab open): toast with the project name; 「前往」 activates tab + session + pane', async () => {
    const store = createStore()
    store.set(openTabsAtom, [PROJECT_TAB])
    // The area conversation's project context — the toast name resolves
    // through it (session meta projectId → the open project tab's payload).
    store.set(sessionMetaMapAtom, new Map([[SESSION, { id: SESSION, workspaceId: WS, projectId: PROJECT_ID }]]) as never)
    seedArea(store, { popout: { windowId: 99, manual: true, bounds: null } })
    // The user is on ANOTHER conversation's surface — the returning area is
    // foreign even though the polo surface is visible.
    const view = mount(store, 'sess-other')
    await act(async () => {})
    expect(toastInfo).not.toHaveBeenCalled()

    await returnArea(store)

    expect(toastInfo).toHaveBeenCalledTimes(1)
    expect(toastInfo.mock.calls[0]?.[0]).toBe('browserArea.window.returnedToast:项目A')
    const action = lastToastAction()
    expect(action).toBeTruthy()
    action?.()
    expect(navCalls.activate).toEqual([[PROJECT_TAB_ID]])
    expect(navCalls.navigate).toEqual([[SESSION]])
    expect(navCalls.expand).toEqual([[SESSION]])
    view.unmount()
  })

  it('AUTO carrier return (manual:false, same foreign surface as above): ZERO toast — the narrow-window return rides the session switch silently', async () => {
    // P1 (U2 复查): the exact foreign input of the manual case above, but the
    // pop-out was the narrow-layout AUTO carrier. Its return fires on every
    // 会话切换 while narrow — toasting it would spam 「已收回」 for windows
    // the user never popped out. The pre-fix code toasted here.
    const store = createStore()
    store.set(openTabsAtom, [PROJECT_TAB])
    store.set(sessionMetaMapAtom, new Map([[SESSION, { id: SESSION, workspaceId: WS, projectId: PROJECT_ID }]]) as never)
    seedArea(store, { popout: { windowId: 99, manual: false, bounds: null } })
    const view = mount(store, 'sess-other')
    await act(async () => {})
    expect(toastInfo).not.toHaveBeenCalled()

    await returnArea(store)

    expect(toastInfo).not.toHaveBeenCalled()
    expect(navCalls.activate).toEqual([])
    expect(navCalls.navigate).toEqual([])
    expect(navCalls.expand).toEqual([])
    view.unmount()
  })

  it('project overlay under a session MISMATCH is foreign (FIX3 裁决): the return toasts and 「前往」 exits through the overlay', async () => {
    // FIX3 复查 (P2-11, 判据顺序裁决): the session dimension is judged
    // FIRST — the old order let the open overlay short-circuit the session
    // match and stayed silent for ANOTHER conversation's return. An overlay
    // is a view inside the owning project's surface, but it does not make
    // the area's conversation the one on screen; the toast's 「前往」 is
    // exactly the exit that leaves the overlay for it.
    const store = createStore()
    store.set(openTabsAtom, [PROJECT_TAB])
    store.set(sessionMetaMapAtom, new Map([[SESSION, { id: SESSION, workspaceId: WS, projectId: PROJECT_ID }]]) as never)
    seedArea(store, { popout: { windowId: 99, manual: true, bounds: null } })
    const view = mount(store, 'sess-other')
    await act(async () => {})
    store.set(rightPaneProjectOverlaySuspendAtom, true)
    await act(async () => {})

    await returnArea(store)

    expect(toastInfo).toHaveBeenCalledTimes(1)
    expect(toastInfo.mock.calls[0]?.[0]).toBe('browserArea.window.returnedToast:项目A')
    const action = lastToastAction()
    expect(action).toBeTruthy()
    action?.()
    expect(navCalls.activate).toEqual([[PROJECT_TAB_ID]])
    expect(navCalls.navigate).toEqual([[SESSION]])
    expect(navCalls.expand).toEqual([[SESSION]])
    view.unmount()
  })

  it('project overlay with the area conversation STILL selected is owning: the return raises nothing (P2 复查 kept)', async () => {
    // The surface-dimension guard only: the overlay is a view INSIDE the
    // owning project's surface, so a return under it with the session
    // matched stays silent (the pane stays folded by source C until the
    // overlay closes, then the Q6 resume restores it).
    const store = createStore()
    store.set(openTabsAtom, [PROJECT_TAB])
    store.set(sessionMetaMapAtom, new Map([[SESSION, { id: SESSION, workspaceId: WS, projectId: PROJECT_ID }]]) as never)
    seedArea(store, { popout: { windowId: 99, manual: true, bounds: null } })
    const view = mount(store, SESSION)
    await act(async () => {})
    store.set(rightPaneProjectOverlaySuspendAtom, true)
    await act(async () => {})

    await returnArea(store)

    expect(toastInfo).not.toHaveBeenCalled()
    expect(navCalls.activate).toEqual([])
    expect(navCalls.navigate).toEqual([])
    expect(navCalls.expand).toEqual([])
    view.unmount()
  })

  it('owning surface (polo visible, same conversation selected): the flip raises nothing', async () => {
    const store = createStore()
    seedArea(store, { popout: { windowId: 99, manual: true, bounds: null } })
    const view = mount(store)
    await act(async () => {})

    await returnArea(store)

    expect(toastInfo).not.toHaveBeenCalled()
    expect(navCalls.activate).toEqual([])
    view.unmount()
  })

  it('foreign via hidden surface (首页/空间应用): toast with the generic fallback when no project context resolves', async () => {
    const store = createStore()
    seedArea(store, { popout: { windowId: 99, manual: true, bounds: null } })
    const view = mount(store)
    await act(async () => {})
    store.set(rightPaneSurfaceHiddenSuspendAtom, true)
    await act(async () => {})

    await returnArea(store)

    expect(toastInfo).toHaveBeenCalledTimes(1)
    expect(toastInfo.mock.calls[0]?.[0]).toBe('browserArea.window.returnedToastFallback')
    view.unmount()
  })

  it('an area emptied by its own teardown (no tabs left) raises nothing', async () => {
    const store = createStore()
    seedArea(store, { popout: { windowId: 99, manual: true, bounds: null } })
    const view = mount(store)
    await act(async () => {})

    // Session destroyed → the carrier dies with the emptied area.
    const info = makeInfo([], { popout: null })
    const mirrors = upsertAreaInfo(store.get(browserAreaMirrorsAtom), info as never)
    store.set(browserAreaMirrorsAtom, mirrors)
    await act(async () => {})

    expect(toastInfo).not.toHaveBeenCalled()
    view.unmount()
  })

  it('an area already unpopped at mount is baseline — no retrospective toast', async () => {
    const store = createStore()
    seedArea(store, { popout: null })
    store.set(rightPaneSurfaceHiddenSuspendAtom, true)

    mount(store)
    await act(async () => {})

    expect(toastInfo).not.toHaveBeenCalled()
    cleanup()
  })

  it('RightSidebarPane stays exported and mountable alongside the hook (same module surface)', () => {
    const store = createStore()
    const view = render(createElement(Provider, { store }, createElement(RightSidebarPane, {
      layoutKey: `${WS}:${SESSION}`,
      getLayoutRect: () => null,
      currentSessionId: SESSION,
      activeWorkspaceId: WS,
      remoteWorkspaceId: null,
      visible: true,
    } as never)))
    expect(document.querySelector('[data-right-sidebar-pane]')).toBeTruthy()
    view.unmount()
  })
})
