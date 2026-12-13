/**
 * POO-265 U5 / POO-341 — GenUiCanvasBridge on the browser AREA, one app TAB
 * per app:
 * - open event → `browserArea.openCanvasTab` with the app payload; the card
 *   reconciliation broadcast fires only AFTER the RPC succeeds (U5 r1 M2) —
 *   a refused open rolls the card back to the mirror truth (`open` follows
 *   whether THIS app still has a tab);
 * - focus event → locates THIS app's tab by (sessionId, appId) — the active
 *   tab may be another app's tab or a web tab — and switches to it; a
 *   COLLAPSED area is expanded first (U5 r1 M3 — activation never touches
 *   `collapsed`); the popped-out surface keeps `canvasPane.focus`, now
 *   addressed per app; an app WITHOUT a tab changes nothing;
 * - query event → one replay PER app that has a tab (`open: true`);
 * - mirror changes (U5 r1 M2) → the canvas-state broadcast follows the
 *   mirror as a SET diff: one `open: true` per added app, one `open: false`
 *   per removed app (tab closed / area removed), other apps untouched.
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
  GENUI_APP_CANVAS_FOCUS_EVENT,
  GENUI_APP_CANVAS_QUERY_EVENT,
  GENUI_APP_CANVAS_STATE_EVENT,
} = await import('@polo-ai/ui/chat/GenUiAppCard')
const { browserAreaCanvasTabId } = await import('@polo-ai/shared/protocol')

const APP = { appId: 'app-1', title: 'Weather Card', indexPath: '/bundles/app-1/index.html', version: 3 }
const APP_B = { appId: 'app-2', title: 'Notes Card', indexPath: '/bundles/app-2/index.html', version: 1 }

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

const canvasTab = { id: browserAreaCanvasTabId('sess-1', APP.appId), kind: 'canvas', role: 'user', title: APP.title, url: '', app: APP }
const canvasTabB = { id: browserAreaCanvasTabId('sess-1', APP_B.appId), kind: 'canvas', role: 'user', title: APP_B.title, url: '', app: APP_B }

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

describe('GenUiCanvasBridge on the browser area (POO-265 U5 / POO-341 per-app tabs)', () => {
  it('an open event calls browserArea.openCanvasTab with the app payload and announces AFTER the RPC succeeds', async () => {
    const view = mountBridge()
    const states: unknown[] = []
    const off = listenStates(states)
    dispatch(GENUI_APP_CANVAS_OPEN_EVENT, { sessionId: 'sess-1', ...APP })

    expect(areaCalls.openCanvasTab).toEqual([[{ sessionId: 'sess-1', app: APP }]])
    // U5 r1 M2: no OPTIMISTIC announce — the flip happens when Main answers.
    expect(states).toEqual([])
    await act(async () => {})
    expect(states).toEqual([{ sessionId: 'sess-1', appId: APP.appId, open: true }])
    off()
    view.unmount()
  })

  it('a REFUSED open announces the rollback for THAT app (mirror truth) and does not strand the announce', async () => {
    const view = mountBridge()
    const states: unknown[] = []
    const off = listenStates(states)
    rejectOpenCanvasTab = true
    dispatch(GENUI_APP_CANVAS_OPEN_EVENT, { sessionId: 'sess-1', ...APP })
    await act(async () => {})
    // Nothing hosted for the app → the rollback is open: false; cards stay
    // on the inline webview (asserted end-to-end in the card-level
    // GenUiCanvasBridge.card-reconcile interaction file).
    expect(states).toEqual([{ sessionId: 'sess-1', appId: APP.appId, open: false }])

    // An app that ALREADY had a tab keeps its cards on the placeholder (the
    // mirror is still truth even when a re-open with a bad bundle fails).
    seedArea(makeInfo('sess-1', [canvasTab]))
    states.length = 0
    dispatch(GENUI_APP_CANVAS_OPEN_EVENT, { sessionId: 'sess-1', ...APP, version: 99, indexPath: '/bundles/other/index.html' })
    await act(async () => {})
    expect(states).toEqual([{ sessionId: 'sess-1', appId: APP.appId, open: true }])
    off()
    view.unmount()
  })

  // U9: the close-event test was removed with the `craft:close-genui-canvas`
  // listener itself (U5 review Minor 4 follow-up — after the U7 merge no
  // product code dispatches that event; app tabs close via the tab strip
  // ✕ / ⌘W / session teardown through Main's `browserArea.closeTab`).

  it('a focus event locates THAT app\'s tab (even while another app is active) and switches to it', async () => {
    seedArea(makeInfo('sess-1', [
      canvasTab,
      canvasTabB,
      { id: 't-web', kind: 'web', role: 'user', title: 'Docs', url: 'https://example.com/docs' },
    ], { activeTabId: browserAreaCanvasTabId('sess-1', APP.appId) }))
    const view = mountBridge()
    // app-2's tab exists but is NOT active — the focus must still find it by
    // (sessionId, appId).
    dispatch(GENUI_APP_CANVAS_FOCUS_EVENT, { sessionId: 'sess-1', appId: APP_B.appId })
    await act(async () => {})
    expect(areaCalls.activateTab).toEqual([[{ sessionId: 'sess-1', tabId: browserAreaCanvasTabId('sess-1', APP_B.appId) }]])
    expect(areaCalls.setCollapsed).toEqual([])
    expect(canvasCalls.focus).toEqual([])
    view.unmount()
  })

  it('a focus event for an app WITHOUT a tab changes nothing', async () => {
    seedArea(makeInfo('sess-1', [canvasTab]))
    const view = mountBridge()
    dispatch(GENUI_APP_CANVAS_FOCUS_EVENT, { sessionId: 'sess-1', appId: 'unknown-app' })
    await act(async () => {})
    expect(areaCalls.activateTab).toEqual([])
    expect(areaCalls.setCollapsed).toEqual([])
    expect(canvasCalls.focus).toEqual([])
    view.unmount()
  })

  it('the popped-out surface keeps canvasPane.focus, addressed per app', async () => {
    seedArea(makeInfo('sess-1', [canvasTab], { popout: { windowId: 'w-1' } as never }))
    const view = mountBridge()
    dispatch(GENUI_APP_CANVAS_FOCUS_EVENT, { sessionId: 'sess-1', appId: APP.appId })
    await act(async () => {})
    expect(areaCalls.activateTab).toEqual([])
    expect(canvasCalls.focus).toEqual([['sess-1', APP.appId]])
    view.unmount()
  })

  it('U5 r1 M3: 「在右侧显示」 on a COLLAPSED area expands first, then activates', async () => {
    seedArea(makeInfo('sess-1', [canvasTab], { collapsed: true }))
    const view = mountBridge()
    dispatch(GENUI_APP_CANVAS_FOCUS_EVENT, { sessionId: 'sess-1', appId: APP.appId })
    await act(async () => {})
    expect(areaCalls.setCollapsed).toEqual([[{ sessionId: 'sess-1', collapsed: false }]])
    expect(areaCalls.activateTab).toEqual([[{ sessionId: 'sess-1', tabId: browserAreaCanvasTabId('sess-1', APP.appId) }]])
    view.unmount()
  })

  it('a query event replays ONE open state PER app that has a tab', async () => {
    seedArea(makeInfo('sess-1', [canvasTab, canvasTabB, { id: 't-web', kind: 'web', role: 'user', title: 'Docs', url: 'https://example.com/docs' }]))
    const view = mountBridge()
    const states: unknown[] = []
    const off = listenStates(states)
    dispatch(GENUI_APP_CANVAS_QUERY_EVENT, { sessionId: 'sess-1' })
    await act(async () => {})
    off()
    expect(states).toEqual([
      { sessionId: 'sess-1', appId: APP.appId, open: true },
      { sessionId: 'sess-1', appId: APP_B.appId, open: true },
    ])

    // No app tabs → no replay at all (cards keep the inline webview default).
    seedArea(makeInfo('sess-1', [{ id: 't-web', kind: 'web', role: 'user', title: 'Docs', url: 'https://example.com/docs' }]))
    const states2: unknown[] = []
    const off2 = listenStates(states2)
    dispatch(GENUI_APP_CANVAS_QUERY_EVENT, { sessionId: 'sess-1' })
    await act(async () => {})
    off2()
    expect(states2).toEqual([])
    view.unmount()
  })

  it('POO-341: the canvas-state broadcast follows the MIRROR as a per-app set diff', async () => {
    const view = mountBridge()
    const states: unknown[] = []
    const off = listenStates(states)
    await act(async () => {
      sharedStore.set(browserAreaMirrorsAtom, upsertAreaInfo(sharedStore.get(browserAreaMirrorsAtom), makeInfo('sess-1', [canvasTab]) as never))
    })
    expect(states).toEqual([{ sessionId: 'sess-1', appId: APP.appId, open: true }])

    // A SECOND app opens its own tab → only the new app announces open:true.
    await act(async () => {
      sharedStore.set(browserAreaMirrorsAtom, upsertAreaInfo(sharedStore.get(browserAreaMirrorsAtom), makeInfo('sess-1', [canvasTab, canvasTabB]) as never))
    })
    expect(states).toEqual([
      { sessionId: 'sess-1', appId: APP.appId, open: true },
      { sessionId: 'sess-1', appId: APP_B.appId, open: true },
    ])

    // app-1's tab closes (✕ / ⌘W): exactly its cards flip back — app-2 is
    // never touched.
    await act(async () => {
      sharedStore.set(browserAreaMirrorsAtom, upsertAreaInfo(sharedStore.get(browserAreaMirrorsAtom), makeInfo('sess-1', [canvasTabB]) as never))
    })
    expect(states).toEqual([
      { sessionId: 'sess-1', appId: APP.appId, open: true },
      { sessionId: 'sess-1', appId: APP_B.appId, open: true },
      { sessionId: 'sess-1', appId: APP.appId, open: false },
    ])

    // The last app tab closes → its open:false.
    await act(async () => {
      sharedStore.set(browserAreaMirrorsAtom, upsertAreaInfo(sharedStore.get(browserAreaMirrorsAtom), makeInfo('sess-1', [{ id: 't-web', kind: 'web', role: 'user', title: 'Docs', url: 'https://example.com/docs' }]) as never))
    })
    expect(states).toEqual([
      { sessionId: 'sess-1', appId: APP.appId, open: true },
      { sessionId: 'sess-1', appId: APP_B.appId, open: true },
      { sessionId: 'sess-1', appId: APP.appId, open: false },
      { sessionId: 'sess-1', appId: APP_B.appId, open: false },
    ])
    off()
    view.unmount()
  })

  it('U5 r1 M2: an AREA REMOVAL broadcast flips every remaining app to open:false', async () => {
    seedArea(makeInfo('sess-1', [canvasTab, canvasTabB]))
    const view = mountBridge()
    const states: unknown[] = []
    const off = listenStates(states)
    await act(async () => {
      sharedStore.set(browserAreaMirrorsAtom, removeArea(sharedStore.get(browserAreaMirrorsAtom), { workspaceId: 'ws-a', remoteWorkspaceId: null, sessionId: 'sess-1' } as never))
    })
    expect(states).toEqual([
      { sessionId: 'sess-1', appId: APP.appId, open: false },
      { sessionId: 'sess-1', appId: APP_B.appId, open: false },
    ])
    off()
    view.unmount()
  })

  it('the derived atom follows the ACTIVE tab the bridge no longer writes', async () => {
    const view = mountBridge()
    expect(sharedStore.get(canvasPaneAppAtomFamily('sess-1'))).toBeNull()
    seedArea(makeInfo('sess-1', [canvasTab]))
    expect(sharedStore.get(canvasPaneAppAtomFamily('sess-1'))).toEqual(APP)
    // The app tab exists but a web tab is active → no derived app.
    seedArea(makeInfo('sess-1', [
      { id: 't-web', kind: 'web', role: 'user', title: 'Docs', url: 'https://example.com/docs' },
      canvasTab,
    ], { activeTabId: 't-web' }))
    expect(sharedStore.get(canvasPaneAppAtomFamily('sess-1'))).toBeNull()
    view.unmount()
  })
})
