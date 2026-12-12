/**
 * POO-265 U5 r1 (review M1) — session teardown retires CANVAS TABS and
 * canvas-ONLY areas.
 *
 * Canvas tabs have no BPM instance, so BPM's `destroyForSession` chain could
 * not retire them: a web+canvas area kept its canvas tab (zombie — the
 * emptied-area `deleteArea` never ran), and a canvas-ONLY area never even
 * received the `onSessionDestroyed` callback (no bound instances, nothing in
 * BPM's area index), leaking the carrier BrowserView until app exit.
 *
 * The fix: `BrowserAreaManager.destroyForSession(workspaceId, sessionId)` —
 * an idempotent, BPM-independent entry SessionManager calls directly on
 * session delete (wired in `main/index.ts`) — plus explicit canvas-tab
 * removal inside the shared teardown body. Both entries share the body:
 * the BPM callback fires when the session had bound area tabs, the direct
 * entry covers the canvas-only area, and either order ends with the area
 * gone.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/main/__tests__/browser-area-manager.session-teardown.test.ts`
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test'

const dialogShowMessageBox = mock(async () => ({ response: 0 }))
let mockWebContentsIdCounter = 0

function createMockWebContents() {
  const listeners: Record<string, Function[]> = {}
  let currentUrl = 'about:blank'
  return {
    id: ++mockWebContentsIdCounter,
    userAgent: 'Mock Chrome Electron/99.0.0',
    session: {},
    isDestroyed: mock(() => false),
    on: (event: string, cb: Function) => { if (!listeners[event]) listeners[event] = []; listeners[event].push(cb) },
    loadURL: mock(async (url: string) => { currentUrl = url }),
    loadFile: mock(async (_path: string, _opts?: unknown) => {}),
    getTitle: mock(() => 'Test Page'),
    getURL: mock(() => currentUrl),
    canGoBack: mock(() => false),
    canGoForward: mock(() => false),
    goBack: mock(() => {}), goForward: mock(() => {}), reload: mock(() => {}), stop: mock(() => {}),
    close: mock((_opts?: unknown) => {}),
    setUserAgent: mock(() => {}), setBackgroundColor: mock(() => {}),
    focus: mock(() => {}),
    setWindowOpenHandler: mock((_handler: any) => {}),
    send: mock((_channel: string, _payload?: unknown) => {}),
    _listeners: listeners,
    _emit: (event: string, ...args: any[]) => { for (const cb of [...(listeners[event] || [])]) cb({}, ...args) },
  }
}

function createMockBrowserView() {
  const webContents = createMockWebContents()
  return { webContents, setBounds: mock(() => {}), setAutoResize: mock((_opts: any) => {}) }
}

function createMockWindow(_opts?: any) {
  const listeners: Record<string, Function[]> = {}
  const webContents = createMockWebContents()
  let destroyed = false
  const win: any = {
    webContents,
    on: (event: string, cb: Function) => { if (!listeners[event]) listeners[event] = []; listeners[event].push(cb) },
    once: (event: string, cb: Function) => {
      const wrapped = (...args: any[]) => { listeners[event] = (listeners[event] || []).filter(fn => fn !== wrapped); cb(...args) }
      if (!listeners[event]) listeners[event] = []; listeners[event].push(wrapped)
    },
    off: (event: string, cb: Function) => { listeners[event] = (listeners[event] || []).filter(fn => fn !== cb) },
    _emit: (event: string, ...args: any[]) => { for (const cb of [...(listeners[event] || [])]) cb(...args) },
    isDestroyed: mock(() => destroyed),
    isMinimized: mock(() => false), isVisible: mock(() => false), isResizable: mock(() => true),
    restore: mock(() => {}), show: mock(() => {}), showInactive: mock(() => {}),
    setWindowButtonVisibility: mock((_visible: boolean) => {}),
    hide: mock(() => { win._emit('hide') }),
    focus: mock(() => {}),
    destroy: mock(() => { destroyed = true; win._emit('closed') }),
    setTitle: mock((_title: string) => {}), getTitle: mock(() => 'Test'),
    setBrowserView: mock((_view: any) => {}),
    addBrowserView: mock((_view: any) => {}),
    removeBrowserView: mock((_view: any) => {}),
    setTopBrowserView: mock((_view: any) => {}),
    getContentSize: mock(() => [1200, 900]), setContentSize: mock(() => {}),
    loadURL: mock(async (_url: string) => {}),
    _listeners: listeners,
  }
  return win
}

function createMockWindowManager(initial: any[] = []) {
  const managed: Array<{ window: any; workspaceId: string }> = []
  const wm = {
    managed,
    add(win: any, workspaceId = 'ws-a'): void { managed.push({ window: win, workspaceId }) },
    getAllWindows: mock(() => managed.filter((m) => !m.window.isDestroyed())),
    getFocusedWindow: mock(() => null),
    getWorkspaceForWindow: mock((_wcId: number) => 'ws-a'),
    getWindowByWorkspace: mock((_workspaceId: string) => undefined),
  }
  for (const win of initial) wm.add(win)
  return wm
}

mock.module('electron', () => ({
  dialog: { showMessageBox: dialogShowMessageBox },
  app: {
    getPath: mock((name: string) => `/tmp/mock-${name}`),
    on: mock((_event: string, _cb: Function) => {}),
    emit: mock((_event: string, ..._args: any[]) => {}),
  },
  BrowserWindow: class MockBrowserWindow {
    static getAllWindows(): any[] { return [] }
    constructor(opts?: any) { Object.assign(this, createMockWindow(opts)) }
  },
  BrowserView: class MockBrowserView { constructor(_opts?: any) { Object.assign(this, createMockBrowserView()) } },
  ipcMain: { handle: mock(() => {}), on: mock(() => {}), removeListener: mock(() => {}) },
  Menu: { buildFromTemplate: mock(() => ({ popup: mock(() => {}) })) },
  nativeTheme: { shouldUseDarkColors: false },
  shell: { openExternal: mock(async () => {}) },
  webContents: { fromId: mock(() => undefined) },
  session: {
    fromPartition: mock(() => ({
      setPermissionCheckHandler: mock(() => {}),
      setPermissionRequestHandler: mock(() => {}),
      clearStorageData: mock(async () => {}),
      webRequest: { onBeforeRequest: mock(() => {}), onCompleted: mock(() => {}), onErrorOccurred: mock(() => {}) },
      on: mock(() => {}),
    })),
  },
}))

mock.module('../logger', () => {
  const stubLog = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }
  return {
    mainLog: stubLog,
    sessionLog: stubLog,
    handlerLog: stubLog,
    windowLog: stubLog,
    agentLog: stubLog,
    searchLog: stubLog,
    isDebugMode: false,
    getLogFilePath: () => '/tmp/main.log',
  }
})

mock.module('../browser-cdp', () => ({
  BrowserCDP: class MockBrowserCDP {
    detach = mock(() => {})
    getAccessibilitySnapshot = mock(async () => ({ url: '', title: '', nodes: [] }))
    getViewportMetrics = mock(async () => ({ width: 1200, height: 900, dpr: 2, scrollX: 0, scrollY: 0 }))
    inspectAction = mock(async () => ({}))
    withActionGuard = mock((_check: unknown, dispatch: () => Promise<unknown>) => dispatch())
    beforeActionInput = mock(async () => {})
  },
}))

const { BrowserPaneManager } = await import('../browser-pane-manager')
const { BrowserAreaManager } = await import('../browser-area-manager')

const WORKSPACES = [{ id: 'ws-a' }, { id: 'ws-b' }]
const APP = { appId: 'app-1', title: 'Weather Card', indexPath: '/bundles/app-1/index.html', version: 3 }
const canvasTabId = (sessionId: string) => `canvas:${sessionId}`

function createHarness(options: { windowManager?: any } = {}) {
  const bpm = new BrowserPaneManager()
  bpm.setWindowManager(createMockWindowManager() as any)
  const carrierDestroy = mock((_sessionId: string, _notify?: boolean) => {})
  const manager = new BrowserAreaManager({
    browserPaneManager: bpm,
    listWorkspaces: () => WORKSPACES,
    // The production canvas seam (main/index.ts setCanvasPopupManager): the
    // teardown must reach the carrier through it.
    canvasPopupManager: { destroy: carrierDestroy },
    // POO-341 r1 (review Medium-9): the quit flag lives on the window
    // manager; tests that exercise the quit gate hand a minimal double in.
    ...(options.windowManager ? { windowManager: options.windowManager } : {}),
  })
  const areaChanged: any[] = []
  const areaRemoved: any[] = []
  manager.onAreaChanged((area) => areaChanged.push(area))
  manager.onAreaRemoved((payload) => areaRemoved.push(payload))
  manager.attach()
  // Production wiring: BPM's single-slot state/removed callbacks are owned by
  // handlers/browser.ts, which forwards them into the manager.
  bpm.onStateChange((info) => manager.onInstanceStateChanged(info))
  bpm.onRemoved((id) => manager.onInstanceRemoved(id))
  return { bpm, manager, areaChanged, areaRemoved, carrierDestroy }
}

beforeEach(() => {
  dialogShowMessageBox.mockClear()
})

describe('U5 r1 M1: session teardown retires canvas tabs and canvas-only areas', () => {
  it('CONTROL: a web-only area still dies through the full BPM chain', () => {
    const h = createHarness()
    h.manager.openUrl({ url: 'https://example.com/a', workspaceId: 'ws-b', sessionId: 'sess-web' })
    expect(h.manager.list()).toHaveLength(1)

    h.bpm.destroyForSession('sess-web')
    expect(h.manager.list()).toHaveLength(0)
    expect(h.areaRemoved).toHaveLength(1)
  })

  it('a canvas-ONLY area: the BPM chain cannot see it, the direct SessionManager entry retires it', () => {
    const h = createHarness()
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-c', app: APP })
    expect(h.manager.list()).toHaveLength(1)

    // The BPM chain alone never fires for a canvas-only session (no bound
    // instances, nothing in BPM's area index) — the pre-fix leak.
    h.bpm.destroyForSession('sess-c')
    expect(h.manager.list()).toHaveLength(1)
    expect(h.areaRemoved).toHaveLength(0)
    expect(h.carrierDestroy).not.toHaveBeenCalled()

    // SessionManager's direct entry (deleteSession → setBrowserAreaTeardown
    // wiring) does the teardown: canvas tab removed, carrier destroyed,
    // emptied area deleted with its REMOVED broadcast.
    h.manager.destroyForSession('ws-b', 'sess-c')
    expect(h.manager.list()).toHaveLength(0)
    expect(h.areaRemoved).toHaveLength(1)
    expect(h.areaRemoved[0]).toMatchObject({ workspaceId: 'ws-b', sessionId: 'sess-c' })
    expect(h.carrierDestroy.mock.calls.some((c) => c[0] === 'sess-c')).toBe(true)
  })

  it('the direct entry is idempotent (a second call is a no-op)', () => {
    const h = createHarness()
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-c2', app: APP })
    h.manager.destroyForSession('ws-b', 'sess-c2')
    expect(h.manager.list()).toHaveLength(0)
    expect(h.areaRemoved).toHaveLength(1)

    const removedAfterFirst = h.areaRemoved.length
    h.manager.destroyForSession('ws-b', 'sess-c2')
    expect(h.areaRemoved).toHaveLength(removedAfterFirst)
  })

  it('a web + canvas area: the production order (BPM chain, then the direct entry) retires everything', () => {
    const h = createHarness()
    h.manager.openUrl({ url: 'https://example.com/a', workspaceId: 'ws-b', sessionId: 'sess-mix' })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-mix', app: APP })
    expect(h.manager.list()).toHaveLength(1)
    const area = h.manager.list()[0]
    expect(area.tabs).toHaveLength(2)

    // Production order (SessionManager.deleteSession): the BPM chain first —
    // with the explicit canvas-tab removal its callback now retires the whole
    // area (pre-fix it left the canvas tab as a zombie).
    h.bpm.destroyForSession('sess-mix')
    expect(h.manager.list()).toHaveLength(0)
    expect(h.areaRemoved).toHaveLength(1)

    // The direct entry runs after it and is a no-op — still no double
    // REMOVED broadcast.
    h.manager.destroyForSession('ws-b', 'sess-mix')
    expect(h.manager.list()).toHaveLength(0)
    expect(h.areaRemoved).toHaveLength(1)
    // The carrier destroy ran at least once through the canvas seam.
    expect(h.carrierDestroy.mock.calls.length).toBeGreaterThan(0)
  })

  it('a web + canvas area: the direct entry ALONE also retires the canvas tab when the BPM chain missed it', () => {
    const h = createHarness()
    h.manager.openUrl({ url: 'https://example.com/a', workspaceId: 'ws-b', sessionId: 'sess-mix2' })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-mix2', app: APP })

    // Defense in depth: even with ONLY the direct entry (no BPM chain — the
    // pre-fix zombie shape), the canvas tab is removed, the web tabs are
    // destroyed through BPM, and the emptied area is deleted.
    h.manager.destroyForSession('ws-b', 'sess-mix2')
    expect(h.manager.list()).toHaveLength(0)
    expect(h.areaRemoved).toHaveLength(1)
    expect(h.carrierDestroy.mock.calls.some((c) => c[0] === 'sess-mix2')).toBe(true)
    expect(canvasTabId('sess-mix2')).toBe('canvas:sess-mix2')
  })

  it('POO-341 r1 Medium-9: destroyForSession KEEPS the persisted record during an app quit and forgets it otherwise', () => {
    const createFakePersister = () => {
      const forgotten: string[] = []
      return {
        forgotten,
        persister: {
          save: () => {},
          forget: (workspaceId: string | null, sessionId: string) => { forgotten.push(`${workspaceId ?? '-'}::${sessionId}`) },
          load: () => null,
          flushAll: () => {},
        },
      }
    }

    // Not quitting (the SessionManager deleteSession path): the session is
    // gone — its stale canvas-tab record goes with it.
    const live = createHarness()
    const liveFake = createFakePersister()
    live.manager.setCanvasTabsPersister(liveFake.persister as never)
    live.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-del', app: APP })
    live.manager.destroyForSession('ws-b', 'sess-del')
    expect(live.manager.list()).toHaveLength(0)
    expect(liveFake.forgotten).toContain('ws-b::sess-del')

    // Quitting (the quit-time teardown may tear sessions down as a side
    // effect): the area dies but the record SURVIVES for the restart restore
    // (APPTAB-05).
    const quitting = createHarness({ windowManager: { isAppQuitting: () => true } })
    const quittingFake = createFakePersister()
    quitting.manager.setCanvasTabsPersister(quittingFake.persister as never)
    quitting.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-quit', app: APP })
    quitting.manager.destroyForSession('ws-b', 'sess-quit')
    expect(quitting.manager.list()).toHaveLength(0)
    expect(quittingFake.forgotten).toHaveLength(0)
  })
})
