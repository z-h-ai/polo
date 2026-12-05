/**
 * POO-265 U5 — GenUiCanvasBridge rewired onto the browser AREA (Spec D10):
 * - open event → `browserArea.openCanvasTab` with the app payload; the card
 *   reconciliation broadcast fires only AFTER the RPC succeeds (U5 r1 M2) —
 *   a refused open rolls the card back to the mirror truth;
 * - close event (matching app) → `browserArea.closeTab` on the canvas tab id
 *   (Main owns the AI-in-use confirmation); a stale app closes nothing;
 * - focus event → `browserArea.activateTab` on the canvas tab id; a COLLAPSED
 *   area is expanded first (U5 r1 M3 — activation never touches `collapsed`);
 *   the popped-out surface keeps `canvasPane.focus` for U6;
 * - query event → replays the AREA mirror's canvas app (derived atom);
 * - mirror changes (U5 r1 M2) → the canvas-state broadcast follows the
 *   mirror, including the flip back to `appId: null` when the tab closes.
 *
 * Real atoms + real GenUiAppCard event constants; the Electron bridge is a
 * capture stub. Run per-file:
 * `bun test ./apps/electron/src/renderer/components/tab-browser/__tests__/GenUiCanvasBridge.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

let rejectOpenCanvasTab = false
const areaCalls: Record<string, unknown[][]> = { openCanvasTab: [], activateTab: [], closeTab: [], setCollapsed: [] }
const canvasCalls: Record<string, unknown[][]> = { focus: [] }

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
      setCollapsed: async (...args: unknown[]) => { areaCalls.setCollapsed.push(args); return {} as never },
      onStateChanged: (_cb: unknown) => () => {},
      onRemoved: (_cb: unknown) => () => {},
      onFlashTab: (_cb: unknown) => () => {},
      onControlChanged: (_cb: unknown) => () => {},
    },
    canvasPane: {
      focus: async (...args: unknown[]) => { canvasCalls.focus.push(args) },
      onStateChanged: (_cb: unknown) => () => {},
    },
  },
})

const { render, cleanup, act } = await import('@testing-library/react')
const React = await import('react')
const { Provider, createStore } = await import('jotai')
const { browserAreaMirrorsAtom, upsertAreaInfo, removeArea } = await import('@/atoms/browser-area')
const { canvasPaneAppAtomFamily } = await import('@/atoms/canvas-pane')
const { GenUiCanvasBridge } = await import('../GenUiCanvasBridge')
const {
  GENUI_APP_CANVAS_OPEN_EVENT,
  GENUI_APP_CANVAS_CLOSE_EVENT,
  GENUI_APP_CANVAS_FOCUS_EVENT,
  GENUI_APP_CANVAS_QUERY_EVENT,
  GENUI_APP_CANVAS_STATE_EVENT,
} = await import('@polo-ai/ui/chat/GenUiAppCard')
const { browserAreaCanvasTabId } = await import('@polo-ai/shared/protocol')

const APP = { appId: 'app-1', title: 'Weather Card', indexPath: '/bundles/app-1/index.html', version: 3 }

function makeInfo(sessionId: string, tabs: unknown[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workspaceId: 'ws-a',
    remoteWorkspaceId: null,
    sessionId,
    tabs,
    activeTabId: tabs[0] ? (tabs[0] as { id: string }).id : null,
    collapsed: false,
    recentlyClosed: [],
    popout: null,
    ...overrides,
  }
}

const canvasTab = { id: browserAreaCanvasTabId('sess-1'), kind: 'canvas', role: 'user', title: APP.title, url: '', app: APP }

/** The bridge + derived atoms resolve against ONE provider store (POO-135 r3 discipline). */
let sharedStore: ReturnType<typeof createStore>
function seedArea(info: Record<string, unknown>) {
  sharedStore.set(browserAreaMirrorsAtom, upsertAreaInfo(sharedStore.get(browserAreaMirrorsAtom), info as never))
}

function dispatch(type: string, detail: unknown) {
  act(() => {
    window.dispatchEvent(new CustomEvent(type, { detail }))
  })
}

function listenStates(bucket: unknown[]) {
  const listener = (event: Event) => bucket.push((event as CustomEvent).detail)
  window.addEventListener(GENUI_APP_CANVAS_STATE_EVENT, listener)
  return () => window.removeEventListener(GENUI_APP_CANVAS_STATE_EVENT, listener)
}

afterEach(() => {
  cleanup()
  for (const record of [areaCalls, canvasCalls]) {
    for (const key of Object.keys(record)) record[key].length = 0
  }
  sharedStore.set(browserAreaMirrorsAtom, new Map())
  rejectOpenCanvasTab = false
})

beforeEach(() => {
  sharedStore = createStore()
})

function mountBridge() {
  return render(React.createElement(Provider, { store: sharedStore }, React.createElement(GenUiCanvasBridge)))
}

describe('GenUiCanvasBridge on the browser area (POO-265 U5)', () => {
  it('an open event calls browserArea.openCanvasTab with the app payload and announces AFTER the RPC succeeds', async () => {
    const view = mountBridge()
    const states: unknown[] = []
    const off = listenStates(states)
    dispatch(GENUI_APP_CANVAS_OPEN_EVENT, { sessionId: 'sess-1', ...APP })

    expect(areaCalls.openCanvasTab).toEqual([[{ sessionId: 'sess-1', app: APP }]])
    // U5 r1 M2: no OPTIMISTIC announce — the flip happens when Main answers.
    expect(states).toEqual([])
    await act(async () => {})
    expect(states).toEqual([{ sessionId: 'sess-1', appId: APP.appId }])
    off()
    view.unmount()
  })

  it('a REFUSED open announces the rollback (mirror truth) and does not strand the announce', async () => {
    const view = mountBridge()
    const states: unknown[] = []
    const off = listenStates(states)
    rejectOpenCanvasTab = true
    dispatch(GENUI_APP_CANVAS_OPEN_EVENT, { sessionId: 'sess-1', ...APP })
    await act(async () => {})
    // Nothing hosted for the session → the rollback is the null flip; cards
    // stay on the inline webview (asserted end-to-end in the card-level
    // GenUiCanvasBridge.card-reconcile interaction file).
    expect(states).toEqual([{ sessionId: 'sess-1', appId: null }])
    off()
    view.unmount()
  })

  it('a close event for the hosted app closes the CANVAS TAB; a stale app closes nothing', async () => {
    seedArea(makeInfo('sess-1', [
      { id: 't-web', kind: 'web', role: 'user', title: 'Tab', url: 'https://example.com' },
      { id: browserAreaCanvasTabId('sess-1'), kind: 'canvas', role: 'user', title: APP.title, url: '', app: APP },
    ]))
    const view = mountBridge()

    // Stale card: a different app cannot clobber the tab.
    dispatch(GENUI_APP_CANVAS_CLOSE_EVENT, { sessionId: 'sess-1', appId: 'other-app' })
    await act(async () => {})
    expect(areaCalls.closeTab).toEqual([])

    dispatch(GENUI_APP_CANVAS_CLOSE_EVENT, { sessionId: 'sess-1', appId: APP.appId })
    await act(async () => {})
    expect(areaCalls.closeTab).toEqual([[{ sessionId: 'sess-1', tabId: browserAreaCanvasTabId('sess-1') }]])
    view.unmount()
  })

  it('a focus event switches to the canvas tab; the popped-out surface keeps canvasPane.focus', async () => {
    seedArea(makeInfo('sess-1', [
      { id: browserAreaCanvasTabId('sess-1'), kind: 'canvas', role: 'user', title: APP.title, url: '', app: APP },
    ]))
    const view = mountBridge()
    dispatch(GENUI_APP_CANVAS_FOCUS_EVENT, { sessionId: 'sess-1', appId: APP.appId })
    await act(async () => {})
    expect(areaCalls.activateTab).toEqual([[{ sessionId: 'sess-1', tabId: browserAreaCanvasTabId('sess-1') }]])
    expect(areaCalls.setCollapsed).toEqual([])
    expect(canvasCalls.focus).toEqual([])
    view.unmount()

    // U6 field (always null until U6): the branch is exercised via the
    // derived popout atom — reseed the same provider store with a popout.
    areaCalls.activateTab.length = 0
    sharedStore.set(browserAreaMirrorsAtom, upsertAreaInfo(new Map(), makeInfo('sess-1', [
      { id: browserAreaCanvasTabId('sess-1'), kind: 'canvas', role: 'user', title: APP.title, url: '', app: APP },
    ], { popout: { windowId: 'w-1' } as never }) as never))
    const view2 = mountBridge()
    dispatch(GENUI_APP_CANVAS_FOCUS_EVENT, { sessionId: 'sess-1', appId: APP.appId })
    await act(async () => {})
    expect(areaCalls.activateTab).toEqual([])
    expect(canvasCalls.focus).toEqual([['sess-1']])
    view2.unmount()
  })

  it('U5 r1 M3: 「在画布中显示」 on a COLLAPSED area expands first, then activates', async () => {
    seedArea(makeInfo('sess-1', [canvasTab], { collapsed: true }))
    const view = mountBridge()
    dispatch(GENUI_APP_CANVAS_FOCUS_EVENT, { sessionId: 'sess-1', appId: APP.appId })
    await act(async () => {})
    expect(areaCalls.setCollapsed).toEqual([[{ sessionId: 'sess-1', collapsed: false }]])
    expect(areaCalls.activateTab).toEqual([[{ sessionId: 'sess-1', tabId: browserAreaCanvasTabId('sess-1') }]])
    view.unmount()
  })

  it('a focus event for a different app changes nothing', async () => {
    const view = mountBridge()
    dispatch(GENUI_APP_CANVAS_FOCUS_EVENT, { sessionId: 'sess-1', appId: 'unknown-app' })
    await act(async () => {})
    expect(areaCalls.activateTab).toEqual([])
    expect(areaCalls.setCollapsed).toEqual([])
    expect(canvasCalls.focus).toEqual([])
    view.unmount()
  })

  it('a query event replays the mirror-derived app to the cards', async () => {
    seedArea(makeInfo('sess-1', [canvasTab]))
    const view = mountBridge()
    const states: unknown[] = []
    const off = listenStates(states)
    dispatch(GENUI_APP_CANVAS_QUERY_EVENT, { sessionId: 'sess-1' })
    await act(async () => {})
    off()
    expect(states).toEqual([{ sessionId: 'sess-1', appId: APP.appId }])
    view.unmount()
  })

  it('U5 r1 M2: the canvas-state broadcast follows the MIRROR — a closed tab flips to appId null', async () => {
    const view = mountBridge()
    const states: unknown[] = []
    const off = listenStates(states)
    await act(async () => {
      sharedStore.set(browserAreaMirrorsAtom, upsertAreaInfo(sharedStore.get(browserAreaMirrorsAtom), makeInfo('sess-1', [canvasTab]) as never))
    })
    expect(states).toEqual([{ sessionId: 'sess-1', appId: APP.appId }])

    // The tab closes (✕ / ⌘W): Main broadcasts the area without it.
    await act(async () => {
      sharedStore.set(browserAreaMirrorsAtom, upsertAreaInfo(sharedStore.get(browserAreaMirrorsAtom), makeInfo('sess-1', []) as never))
    })
    expect(states).toEqual([
      { sessionId: 'sess-1', appId: APP.appId },
      { sessionId: 'sess-1', appId: null },
    ])
    off()
    view.unmount()
  })

  it('U5 r1 M2: an AREA REMOVAL broadcast also flips the session to appId null', async () => {
    seedArea(makeInfo('sess-1', [canvasTab]))
    const view = mountBridge()
    const states: unknown[] = []
    const off = listenStates(states)
    await act(async () => {
      sharedStore.set(browserAreaMirrorsAtom, removeArea(sharedStore.get(browserAreaMirrorsAtom), { workspaceId: 'ws-a', remoteWorkspaceId: null, sessionId: 'sess-1' } as never))
    })
    expect(states).toEqual([{ sessionId: 'sess-1', appId: null }])
    off()
    view.unmount()
  })

  it('the derived atom follows the mirror the bridge no longer writes', async () => {
    const view = mountBridge()
    expect(sharedStore.get(canvasPaneAppAtomFamily('sess-1'))).toBeNull()
    seedArea(makeInfo('sess-1', [canvasTab]))
    expect(sharedStore.get(canvasPaneAppAtomFamily('sess-1'))).toEqual(APP)
    view.unmount()
  })
})
