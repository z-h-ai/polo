/**
 * POO-265 U5 r1 (review M2) / POO-341 — the chat-side GenUiAppCard reconciles
 * with the AREA mirror through GenUiCanvasBridge's canvas-state broadcasts:
 *
 * - open (RPC success) collapses the card to the placeholder strip;
 * - the app TAB closing (tab strip ✕ / ⌘W / area removal — Main broadcasts
 *   the area without the tab) flips the card BACK to the inline webview via
 *   the per-app `open: false` broadcast; before the fix the card stayed a
 *   dead placeholder whose only button did nothing;
 * - a REFUSED open (identity gate, HANDLER_ERROR) never strands the card on
 *   the placeholder — no optimistic announce, the rollback announces the
 *   mirror truth (open: false for that app).
 *
 * Real bridge + real card + real atoms; only the Electron bridge API is a
 * stub. Run per-file:
 * `bun test ./apps/electron/src/renderer/components/tab-browser/__tests__/GenUiCanvasBridge.card-reconcile.interaction.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

let rejectOpenCanvasTab = false
const areaCalls: Record<string, unknown[][]> = { openCanvasTab: [], activateTab: [], closeTab: [] }

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    isChannelAvailable: () => true,
    browserArea: {
      list: async () => [],
      openCanvasTab: async (...args: unknown[]) => {
        areaCalls.openCanvasTab.push(args)
        if (rejectOpenCanvasTab) throw Object.assign(new Error('Canvas bundle identity mismatch'), { code: 'HANDLER_ERROR' })
        return {} as never
      },
      activateTab: async (...args: unknown[]) => { areaCalls.activateTab.push(args); return {} as never },
      closeTab: async (...args: unknown[]) => { areaCalls.closeTab.push(args); return {} as never },
      setCollapsed: async () => ({} as never),
      onStateChanged: () => () => {},
      onRemoved: () => () => {},
      onFlashTab: () => () => {},
      onControlChanged: () => () => {},
    },
    canvasPane: { focus: async () => {}, onStateChanged: () => () => {} },
  },
})

const { render, cleanup, act } = await import('@testing-library/react')
const React = await import('react')
const { Provider, createStore } = await import('jotai')
const { browserAreaMirrorsAtom, upsertAreaInfo, removeArea } = await import('@/atoms/browser-area')
const { GenUiCanvasBridge } = await import('../GenUiCanvasBridge')
const {
  GENUI_APP_CANVAS_OPEN_EVENT,
  GENUI_APP_CANVAS_STATE_EVENT,
  GenUiAppCard,
} = await import('@polo-ai/ui/chat/GenUiAppCard')
const { browserAreaCanvasTabId } = await import('@polo-ai/shared/protocol')

const APP = { appId: 'app-1', title: 'Weather Card', indexPath: '/bundles/app-1/index.html', version: 3 }

function makeInfo(tabs: unknown[]): Record<string, unknown> {
  return {
    workspaceId: 'ws-a',
    remoteWorkspaceId: null,
    sessionId: 'sess-1',
    tabs,
    activeTabId: tabs[0] ? (tabs[0] as { id: string }).id : null,
    collapsed: false,
    recentlyClosed: [],
    popout: null,
  }
}

const canvasTab = { id: browserAreaCanvasTabId('sess-1', APP.appId), kind: 'canvas', role: 'user', title: APP.title, url: '', app: APP }

let sharedStore: ReturnType<typeof createStore>

afterEach(() => {
  cleanup()
  for (const key of Object.keys(areaCalls)) areaCalls[key].length = 0
  sharedStore.set(browserAreaMirrorsAtom, new Map())
  rejectOpenCanvasTab = false
})

beforeEach(() => {
  sharedStore = createStore()
})

function mount() {
  const view = render(React.createElement(
    Provider,
    { store: sharedStore },
    React.createElement(GenUiCanvasBridge),
    React.createElement(GenUiAppCard, { appId: APP.appId, title: APP.title, html: '<p>hi</p>', indexPath: APP.indexPath, version: 3, sessionId: 'sess-1' }),
  ))
  return {
    view,
    placeholder: () => view.container.querySelector('[data-genui-canvas-placeholder]'),
    webview: () => view.container.querySelector('webview'),
  }
}

function dispatchOpen() {
  act(() => {
    window.dispatchEvent(new CustomEvent(GENUI_APP_CANVAS_OPEN_EVENT, { detail: { sessionId: 'sess-1', ...APP } }))
  })
}

async function seedMirror(tabs: unknown[]) {
  await act(async () => {
    sharedStore.set(browserAreaMirrorsAtom, upsertAreaInfo(sharedStore.get(browserAreaMirrorsAtom), makeInfo(tabs) as never))
  })
}

describe('GenUiAppCard reconciles with the area mirror (U5 r1 M2)', () => {
  it('closing the canvas TAB (mirror drops it) flips the card back to the inline webview', async () => {
    const { view, placeholder, webview } = mount()
    const states: unknown[] = []
    const listener = (event: Event) => states.push((event as CustomEvent).detail)
    window.addEventListener(GENUI_APP_CANVAS_STATE_EVENT, listener)

    expect(placeholder()).toBeNull()

    // 「在画布中打开」 succeeds: RPC → announce → placeholder strip.
    dispatchOpen()
    await act(async () => {})
    expect(placeholder()).toBeTruthy()
    expect(webview()).toBeNull()

    // Main broadcasts the area WITH the canvas tab (open reconciliation) —
    // the strip stays.
    await seedMirror([canvasTab])
    expect(placeholder()).toBeTruthy()

    // User closes the app tab from the tab strip (or ⌘W): the area
    // broadcast no longer carries it → the per-app open:false flips the
    // card back.
    await seedMirror([])
    expect(states).toContainEqual({ sessionId: 'sess-1', appId: APP.appId, open: false })
    expect(placeholder()).toBeNull()
    expect(webview()).toBeTruthy()
    window.removeEventListener(GENUI_APP_CANVAS_STATE_EVENT, listener)
    view.unmount()
  })

  it('an AREA REMOVAL (last tab closed) also flips the card back', async () => {
    const { view, placeholder, webview } = mount()
    dispatchOpen()
    await act(async () => {})
    await seedMirror([canvasTab])
    expect(placeholder()).toBeTruthy()

    await act(async () => {
      sharedStore.set(browserAreaMirrorsAtom, removeArea(sharedStore.get(browserAreaMirrorsAtom), { workspaceId: 'ws-a', remoteWorkspaceId: null, sessionId: 'sess-1' } as never))
    })
    expect(placeholder()).toBeNull()
    expect(webview()).toBeTruthy()
    view.unmount()
  })

  it('a REFUSED open never strands the card on the placeholder (no optimistic announce)', async () => {
    const { view, placeholder, webview } = mount()
    const states: unknown[] = []
    const listener = (event: Event) => states.push((event as CustomEvent).detail)
    window.addEventListener(GENUI_APP_CANVAS_STATE_EVENT, listener)
    rejectOpenCanvasTab = true

    dispatchOpen()
    expect(areaCalls.openCanvasTab).toHaveLength(1)
    await act(async () => {})

    // The rollback announces the mirror truth (nothing hosted → open:false)
    // and the card keeps its inline webview — the only entry to the app
    // survives.
    expect(states).toEqual([{ sessionId: 'sess-1', appId: APP.appId, open: false }])
    expect(placeholder()).toBeNull()
    expect(webview()).toBeTruthy()
    window.removeEventListener(GENUI_APP_CANVAS_STATE_EVENT, listener)
    view.unmount()
  })
})
