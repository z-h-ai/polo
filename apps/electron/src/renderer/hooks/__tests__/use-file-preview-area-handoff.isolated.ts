/**
 * POO-265 U4b r1 M3 — the file-preview → browser-area handoff.
 *
 * AppShellContent runs `useFilePreviewAreaHandoff`: while the conversation's
 * browser area is open, the legacy file-preview slot must not keep occupying
 * the right pane (Spec D3「打开即显示该标签页」; baseline equivalent of the
 * retired `onBrowserPresented: onHideFilePreview`). This file locks:
 * - the hook unit rules (fires only when area-open AND preview-visible; keeps
 *   firing on the already-open flow, where no transition exists);
 * - the composed behavior on the REAL RightSidebarPane (reviewer probe P5's
 *   inverse): preview visible + area tabs → the preview is hidden, the area
 *   chrome renders and the tab is embedded.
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
}))

mock.module('sonner', () => ({
  toast: { success: () => {}, error: () => {}, warning: () => {}, info: () => {} },
}))

mock.module('@polo-ai/ui', () => {
  const uiRoot = new URL('../../../../../../packages/ui/src/components/ui/', import.meta.url).pathname
  const { BrowserControls } = require(`${uiRoot}BrowserControls.tsx`)
  const { SimpleDropdown, SimpleDropdownItem } = require(`${uiRoot}SimpleDropdown.tsx`)
  const { createElement } = require('react')
  const Tooltip = ({ children }: any) => children ?? null
  const TooltipTrigger = ({ children }: any) => children ?? null
  const TooltipContent = ({ children }: any) => createElement('div', null, children ?? null)
  return { BrowserControls, SimpleDropdown, SimpleDropdownItem, Tooltip, TooltipTrigger, TooltipContent }
})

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
      setActiveSession: capture(areaCalls, 'setActiveSession'),
      setAreaFocus: capture(areaCalls, 'setAreaFocus'),
      onStateChanged: () => () => {}, onRemoved: () => () => {}, onFlashTab: () => () => {}, onControlChanged: () => () => {},
    },
  },
})

const { render, cleanup, act } = await import('@testing-library/react')
const React = await import('react')
const { createElement, useState } = React
const { renderHook } = await import('@testing-library/react')
const { Provider, createStore } = await import('jotai')
const { browserAreaMirrorsAtom, upsertAreaInfo } = await import('@/atoms/browser-area')
const { useFilePreviewAreaHandoff } = await import('../use-file-preview-area-handoff')
const { RightSidebarPane } = await import('@/components/app-shell/RightSidebarPane')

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

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  for (const record of [paneCalls, areaCalls]) for (const key of Object.keys(record)) record[key].length = 0
})

describe('useFilePreviewAreaHandoff unit rules (U4b r1 M3)', () => {
  it('hides the preview when the area is open and a preview is visible', () => {
    const onHide = mock(() => {})
    renderHook(() => useFilePreviewAreaHandoff({ sessionAreaOpen: true, filePreviewVisible: true, onHideFilePreview: onHide }))
    expect(onHide).toHaveBeenCalledTimes(1)
  })

  it('stays silent while the area is closed or no preview is visible', () => {
    const onHide = mock(() => {})
    const hook = renderHook(({ areaOpen, previewVisible }: { areaOpen: boolean; previewVisible: boolean }) =>
      useFilePreviewAreaHandoff({ sessionAreaOpen: areaOpen, filePreviewVisible: previewVisible, onHideFilePreview: onHide }),
      { initialProps: { areaOpen: false, previewVisible: true } })
    expect(onHide).not.toHaveBeenCalled()
    hook.rerender({ areaOpen: true, previewVisible: false })
    expect(onHide).not.toHaveBeenCalled()
  })

  it('covers the already-open flow: a preview appearing while the area is open is hidden on the same render', () => {
    // The regression shape: preview opens while the area is ALREADY open —
    // clicking a conversation link then presents nothing (no open
    // transition), so a transition-only effect would miss it.
    const onHide = mock(() => {})
    const hook = renderHook(({ previewVisible }: { previewVisible: boolean }) =>
      useFilePreviewAreaHandoff({ sessionAreaOpen: true, filePreviewVisible: previewVisible, onHideFilePreview: onHide }),
      { initialProps: { previewVisible: false } })
    expect(onHide).not.toHaveBeenCalled()
    hook.rerender({ previewVisible: true })
    expect(onHide).toHaveBeenCalledTimes(1)
  })
})

describe('file preview + area on the REAL pane (P5 inverse, composed)', () => {
  it('preview visible + area tabs → the handoff hides the preview, the area renders and embeds', async () => {
    const store = createStore()
    seedArea(store)

    // The AppShell-shaped host: it runs the production handoff hook and owns
    // the preview visibility (App's hidePreview = setPreviewVisible(false);
    // the retained previewState keeps the node mounted, hidden) and the area
    // open flag (the mirror-derived sessionAreaOpen).
    let hidePreview: () => void = () => {}
    function Shell({ areaOpen }: { areaOpen: boolean }) {
      const [previewVisible, setPreviewVisible] = useState(true)
      hidePreview = () => setPreviewVisible(false)
      useFilePreviewAreaHandoff({
        sessionAreaOpen: areaOpen,
        filePreviewVisible: previewVisible,
        onHideFilePreview: hidePreview,
      })
      // The pane mounts whenever the preview OR the area occupies the slot;
      // while the preview wins, the area stays behind it (P5's world).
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
    // Phase 1 — P5's world: the preview is open, the area is closed → the
    // preview slot wins, visible, no area chrome behind it.
    const view = render(createElement(Provider, { store }, createElement(Shell, { areaOpen: false })))
    const slotBefore = view.getByTestId('file-preview-slot')
    expect((slotBefore.parentElement as HTMLElement).hasAttribute('hidden')).toBe(false)
    expect(view.queryByTestId('browser-area-chrome')).toBeNull()
    expect(paneCalls.embed).toEqual([])

    // Phase 2 — a conversation link opens the area (areaOpen flips true): the
    // handoff fires, the preview yields and the area renders + embeds.
    await act(async () => {
      view.rerender(createElement(Provider, { store }, createElement(Shell, { areaOpen: true })))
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
