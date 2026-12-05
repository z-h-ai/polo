/**
 * POO-265 U1a — area tab lifecycle and the parked state.
 *
 * This file covers decision A's「U1a 完成项」table (plan.md):
 *  - every `instance.window` grep line on dev@25ad3cfdf (55 lines) has at
 *    least one test that walks an AREA TAB through that code path without
 *    throwing and with the behavior the table's「区域标签页的处理」column
 *    requires. Test names carry the baseline line numbers (A:NNNN);
 *  - every `instance.toolbarView` / `inst.toolbarView` /
 *    `instance.nativeOverlayView` grep line on dev@25ad3cfdf (31 lines) has a
 *    "null does not throw" test (T:NNNN / O:NNNN);
 *  - the parked → embedded(attached) → embedded(yielding) → parked state
 *    machine, and the parking-window sink per P1 RESULTS「落到 U1a」.
 *
 * Line references in test names are dev@25ad3cfdf baseline line numbers of
 * apps/electron/src/main/browser-pane-manager.ts.
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test'

const createdWindows: Array<any & { _opts?: any }> = []
const createdViews: any[] = []
const mockIpcMainHandle = mock(() => {})
const dialogShowMessageBox = mock(async (..._args: unknown[]) => ({ response: 1 }))
const mockShellOpenExternal = mock(async () => {})
// Review r2 N-2: the manager subscribes to app window-lifecycle events — the
// mock needs a minimal emitter so tests can simulate `browser-window-created`.
const appListeners: Record<string, Function[]> = {}

function createMockWebContents() {
  const listeners: Record<string, Function[]> = {}
  let currentUrl = 'about:blank'
  return {
    id: ++mockWebContentsIdCounter,
    userAgent: 'Mock Chrome Electron/99.0.0',
    session: {},
    isDestroyed: mock(() => false),
    on: (event: string, cb: Function) => {
      if (!listeners[event]) listeners[event] = []
      listeners[event].push(cb)
    },
    loadURL: mock(async (url: string) => {
      currentUrl = url
    }),
    loadFile: mock(async (_path: string, _opts?: unknown) => {}),
    getTitle: mock(() => 'Test Page'),
    getURL: mock(() => currentUrl),
    canGoBack: mock(() => false),
    canGoForward: mock(() => false),
    goBack: mock(() => {}),
    goForward: mock(() => {}),
    reload: mock(() => {}),
    stop: mock(() => {}),
    close: mock((_opts?: unknown) => {}),
    setUserAgent: mock(() => {}),
    setBackgroundColor: mock(() => {}),
    capturePage: mock(async () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 800, height: 600 }),
      resize: () => ({}),
      toPNG: () => Buffer.from('fake-png'),
      toJPEG: () => Buffer.from('fake-jpeg'),
    })),
    executeJavaScript: mock(async (expr: string) => {
      if (typeof expr === 'string' && expr.length > 400) return undefined
      return eval(expr)
    }),
    focus: mock(() => {}),
    setWindowOpenHandler: mock((_handler: any) => {}),
    send: mock((_channel: string, _payload?: unknown) => {}),
    debugger: {
      attach: mock(() => {}),
      detach: mock(() => {}),
      sendCommand: mock(async () => ({ nodes: [] })),
      on: mock(() => {}),
    },
    _listeners: listeners,
    _emit: (event: string, ...args: any[]) => {
      for (const cb of [...(listeners[event] || [])]) cb({}, ...args)
    },
  }
}
let mockWebContentsIdCounter = 0

function createMockBrowserView() {
  const webContents = createMockWebContents()
  return {
    webContents,
    setBounds: mock(() => {}),
    setAutoResize: mock((_opts: any) => {}),
  }
}

function createMockWindow(opts?: any) {
  const listeners: Record<string, Function[]> = {}
  const webContents = createMockWebContents()
  let contentWidth = opts?.width ?? 1200
  let contentHeight = opts?.height ?? 900
  let destroyed = false
  // Review r1 M-4: record the mount relation so destroy() can model real
  // Electron 39.x — views still attached at destroy time die with the window
  // (their webContents read as undefined afterwards); detached views survive.
  const attachedViews = new Set<any>()
  const win: any = {
    webContents,
    on: (event: string, cb: Function) => {
      if (!listeners[event]) listeners[event] = []
      listeners[event].push(cb)
    },
    once: (event: string, cb: Function) => {
      const wrapped = (...args: any[]) => {
        listeners[event] = (listeners[event] || []).filter(fn => fn !== wrapped)
        cb(...args)
      }
      if (!listeners[event]) listeners[event] = []
      listeners[event].push(wrapped)
    },
    _emit: (event: string, ...args: any[]) => {
      for (const cb of [...(listeners[event] || [])]) cb(...args)
    },
    isDestroyed: mock(() => destroyed),
    isMinimized: mock(() => false),
    isVisible: mock(() => false),
    isResizable: mock(() => true),
    restore: mock(() => {}),
    show: mock(() => {}),
    showInactive: mock(() => {}),
    setWindowButtonVisibility: mock((_visible: boolean) => {}),
    hide: mock(() => {
      win._emit('hide')
    }),
    focus: mock(() => {}),
    destroy: mock(() => {
      destroyed = true
      // Review r2 N-3: real timing per the review probe — `closed` fires while
      // still-attached views read as ALIVE; they die with the window on the
      // NEXT tick (webContents → undefined). Detached views survive.
      win._emit('closed')
      const dying = [...attachedViews]
      attachedViews.clear()
      setTimeout(() => {
        for (const view of dying) {
          const wc = view.webContents
          if (wc) {
            // Review r3 m-e: the page webContents emits `destroyed` BEFORE the
            // teardown finishes — per the N-3 comment this is the actual
            // reclaim path (the `closed`-time net rarely fires).
            // Review r4 o-4 (mock timing fidelity): real Electron has
            // isDestroyed() === true INSIDE the destroyed-event callback, so
            // the flag flips before the event fires.
            wc.isDestroyed = () => true
            wc._emit('destroyed')
          }
          view.webContents = undefined
        }
      }, 0)
    }),
    setTitle: mock((_title: string) => {}),
    getTitle: mock(() => 'Test'),
    setBrowserView: mock((_view: any) => {}),
    addBrowserView: mock((view: any) => {
      attachedViews.add(view)
    }),
    removeBrowserView: mock((view: any) => {
      attachedViews.delete(view)
    }),
    setTopBrowserView: mock((_view: any) => {}),
    getContentSize: mock(() => [contentWidth, contentHeight]),
    setContentSize: mock((width: number, height: number) => {
      contentWidth = Math.floor(width)
      contentHeight = Math.floor(height)
    }),
    setResizable: mock((_value: boolean) => {}),
    loadURL: mock(async (_url: string) => {}),
    _opts: opts,
    _listeners: listeners,
    _attachedViews: attachedViews,
  }
  return win
}

/**
 * Review r1 M-3/M-4: minimal WindowManager double — `getAllWindows()` mirrors
 * the real implementation (drops destroyed windows); `aux` distinguishes aux
 * canvas popups from main windows.
 */
function createMockWindowManager(initial: any[] = []) {
  const managed: Array<{ window: any; workspaceId: string; aux?: boolean }> = []
  const wm = {
    managed,
    add(win: any, workspaceId = 'ws-a', aux = false): void {
      managed.push({ window: win, workspaceId, ...(aux ? { aux: true } : {}) })
    },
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
    on: mock((event: string, cb: Function) => {
      if (!appListeners[event]) appListeners[event] = []
      appListeners[event].push(cb)
    }),
    emit: mock((event: string, ...args: any[]) => {
      for (const cb of [...(appListeners[event] || [])]) cb(...args)
    }),
  },
  BrowserWindow: class MockBrowserWindow {
    constructor(opts?: any) {
      const win = createMockWindow(opts)
      Object.assign(this, win)
      createdWindows.push(this)
    }
  },
  BrowserView: class MockBrowserView {
    constructor(_opts?: any) {
      const view = createMockBrowserView()
      createdViews.push(view)
      Object.assign(this, view)
    }
  },
  ipcMain: { handle: mockIpcMainHandle, on: mock(() => {}), removeListener: mock(() => {}) },
  Menu: { buildFromTemplate: mock(() => ({ popup: mock(() => {}) })) },
  nativeTheme: { shouldUseDarkColors: false },
  shell: { openExternal: mockShellOpenExternal },
  webContents: { fromId: mock(() => undefined) },
  session: {
    fromPartition: mock(() => ({
      setPermissionCheckHandler: mock(() => {}),
      setPermissionRequestHandler: mock(() => {}),
      webRequest: {
        onBeforeRequest: mock(() => {}),
        onCompleted: mock(() => {}),
        onErrorOccurred: mock(() => {}),
      },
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

const { BrowserPaneManager, PARKING_WINDOW_OFFSCREEN } = await import('../browser-pane-manager')
const { app } = await import('electron')

/** Flush the macrotask where windows kill their still-attached views — the
 *  views emit `destroyed` and read as dead by then (r2 N-3, r3 m-e). */
async function afterWindowTeardown(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function createAgentTab(manager: InstanceType<typeof BrowserPaneManager>, opts?: { workspaceId?: string | null; ownerSessionId?: string | null; kind?: 'web' | 'file-html'; role?: 'agent' | 'user' }): string {
  return manager.createAreaTab({
    role: opts?.role ?? 'agent',
    workspaceId: opts?.workspaceId ?? 'ws-a',
    ownerSessionId: opts?.ownerSessionId ?? 'sess-a',
    kind: opts?.kind ?? 'web',
  })
}

function lastWindow(): any {
  return createdWindows[createdWindows.length - 1]
}

describe('POO-265 U1a: area tab creation and metadata', () => {
  let manager: InstanceType<typeof BrowserPaneManager>

  beforeEach(() => {
    createdWindows.length = 0
    createdViews.length = 0
    // r3 m-e: fresh app listeners per test — manager instances otherwise
    // accumulate browser-window-created handlers across cases.
    for (const key of Object.keys(appListeners)) delete appListeners[key]
    manager = new BrowserPaneManager()
  })

  it('createAreaTab starts parked with no dedicated window and carries role/kind on the instance and the info', () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    expect(instance).toBeTruthy()
    expect(instance.window).toBeNull()
    expect(instance.toolbarView).toBeNull()
    expect(instance.nativeOverlayView).toBeNull()
    expect(instance.hostMode).toBe('parked')
    expect(instance.role).toBe('agent')
    expect(instance.kind).toBe('web')
    expect(instance.areaKey).toBe('ws-a:sess-a')

    const info = manager.listInstances().find((i) => i.id === id)!
    expect(info).toBeTruthy()
    expect((info as any).role).toBe('agent')
    expect((info as any).kind).toBe('web')
    expect((info as any).areaKey).toBe('ws-a:sess-a')
    // The shared DTO still types hostMode as 'popup' | 'embedded'; the runtime
    // value is the real state ('parked') — see the toInfo boundary cast.
    expect((info as { hostMode?: string }).hostMode).toBe('parked')
    expect(info.isVisible).toBe(false)
  })

  it('legacy instances keep a dedicated window and never carry role/kind (decision M)', () => {
    const id = manager.createInstance('legacy-1')
    const instance = (manager as any).instances.get(id)
    expect(instance.window).toBeTruthy()
    expect(instance.toolbarView).toBeTruthy()
    expect(instance.nativeOverlayView).toBeTruthy()
    expect(instance.hostMode).toBe('popup')
    expect(instance.role).toBeUndefined()
    expect(instance.kind).toBeUndefined()
    const info = manager.listInstances().find((i) => i.id === id)!
    expect((info as any).role).toBeUndefined()
    expect((info as any).kind).toBeUndefined()
  })

  it('user tabs bind through no session path and get ownerType=manual (decision B shape)', () => {
    const id = createAgentTab(manager, { role: 'user' })
    const instance = (manager as any).instances.get(id)
    expect(instance.role).toBe('user')
    expect(instance.ownerType).toBe('manual')
    expect(instance.boundSessionId).toBeNull()
  })
})

describe('POO-265 U1a: decision A table — instance.window rows (A:<baseline line>)', () => {
  let manager: InstanceType<typeof BrowserPaneManager>
  let host: any

  beforeEach(() => {
    createdWindows.length = 0
    createdViews.length = 0
    // r3 m-e: fresh app listeners per test — manager instances otherwise
    // accumulate browser-window-created handlers across cases.
    for (const key of Object.keys(appListeners)) delete appListeners[key]
    manager = new BrowserPaneManager()
    host = createMockWindow()
  })

  // A:856 — destroyInstance alive probe
  // A:893-895 — window destroy skipped, straight to finalizeDestroyedInstance
  it('A:856/A:893-895 destroyInstance skips the window destroy for area tabs and finalizes', () => {
    const id = createAgentTab(manager)
    manager.destroyInstance(id)
    expect(manager.getInstance(id)).toBeUndefined()
    expect(manager.listInstances()).toHaveLength(0)
    // No window was ever created for the tab except the parking sink window,
    // and destroying the tab did not blow up on a null window.
  })

  it('A:856/A:893-895 destroyAreaTab destroys no window while another tab still parks', () => {
    const first = createAgentTab(manager)
    const second = createAgentTab(manager)
    const parking = (manager as any).parkingWindow
    expect(parking).toBeTruthy()

    manager.destroyAreaTab(first)
    expect(manager.getInstance(first)).toBeUndefined()
    // The remaining parked tab keeps the parking window alive; no host window
    // was touched.
    expect((manager as any).parkingWindow).toBe(parking)
    expect(parking.destroy).not.toHaveBeenCalled()
    expect(host.destroy).not.toHaveBeenCalled()

    // Exit rule: the LAST parked tab going away retires the parking window.
    manager.destroyAreaTab(second)
    expect(parking.destroy).toHaveBeenCalledTimes(1)
    expect((manager as any).parkingWindow).toBeNull()
  })

  // A:923 — requireAliveInstance
  it('A:923 requireAliveInstance accepts a parked area tab; navigate works off-window', async () => {
    const id = createAgentTab(manager)
    const page = (manager as any).instances.get(id).pageView.webContents
    await manager.navigate(id, 'https://example.com')
    expect(page.loadURL).toHaveBeenCalledWith('https://example.com')
  })

  // A:1022 — listInstances alive probe
  it('A:1022 listInstances lists a parked area tab without a window', () => {
    const id = createAgentTab(manager)
    expect(manager.listInstances().some((i) => i.id === id)).toBe(true)
  })

  // A:1066-1067 — getBrowserWindows filters windowless instances
  it('A:1066-1067 getBrowserWindows filters out area tabs and returns legacy windows only', () => {
    const legacy = manager.createInstance('legacy-win')
    const area = createAgentTab(manager)
    const windows = manager.getBrowserWindows()
    expect(windows).toHaveLength(1)
    expect(windows[0]).toBe((manager as any).instances.get(legacy).window)
    expect(windows).not.toContain((manager as any).instances.get(area).window)
  })

  // A:1122 — reload
  it('A:1122 reload works on an area tab (no window check crash)', () => {
    const id = createAgentTab(manager)
    const page = (manager as any).instances.get(id).pageView.webContents
    manager.reload(id)
    expect(page.reload).toHaveBeenCalled()
  })

  // A:1128 — stop
  it('A:1128 stop works on an area tab (no window check crash)', () => {
    const id = createAgentTab(manager)
    const page = (manager as any).instances.get(id).pageView.webContents
    manager.stop(id)
    expect(page.stop).toHaveBeenCalled()
  })

  // A:1136 — focus entry
  it('A:1136 focus of an area tab goes through the sidebar open-request path, never the popup window', () => {
    const requests: any[] = []
    manager.onOpenRequested((info, target, reason) => requests.push({ info, target, reason }))
    const id = createAgentTab(manager)
    const parking = (manager as any).parkingWindow
    manager.focus(id, host)
    expect(requests.at(-1)?.info.id).toBe(id)
    expect(requests.at(-1)?.target).toBe(host)
    // The offscreen parking window is never shown/focused by focus().
    expect(parking.show).not.toHaveBeenCalled()
    expect(parking.focus).not.toHaveBeenCalled()
  })

  // A:1183-1210 (entries 1139, 1147, 1340, 3905) — focusPopup returns on null window
  it('A:1187 focusPopup returns silently for area tabs (win null), never showing anything', () => {
    const id = createAgentTab(manager)
    const parking = (manager as any).parkingWindow
    expect(() => (manager as any).focusPopup(id)).not.toThrow()
    expect(parking.show).not.toHaveBeenCalled()
    expect(parking.focus).not.toHaveBeenCalled()
  })

  // A:1212-1244 — hide returns before the legacy window path (1233)
  it('A:1222 hide of an area tab is a no-op that leaves embed state, picking and isVisible untouched', async () => {
    const pickerEvents: any[] = []
    manager.onElementPickerEvent((e) => pickerEvents.push(e))
    const id = createAgentTab(manager)
    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    const instance = (manager as any).instances.get(id)
    expect(instance.isVisible).toBe(true)

    expect(() => manager.hide(id)).not.toThrow()
    // Embed state untouched (still attached), visibility untouched, no picker
    // cancellation (hide must not touch picking for area tabs).
    expect(instance.hostMode).toBe('embedded')
    expect(instance.embeddedViewsAttached).toBe(true)
    expect(instance.isVisible).toBe(true)
    expect(host.removeBrowserView).not.toHaveBeenCalled()
    expect(pickerEvents).toHaveLength(0)
  })

  // A:1250-1251 — confirm dialog parent = displayHostOf, title = common.close
  it('A:1250-1251 requestDestroy dialog uses common.close as title and no parent while parked', async () => {
    const { i18n } = await import('@polo-ai/shared/i18n')
    const id = createAgentTab(manager)
    manager.bindAreaTab(id, 'sess-a')
    manager.setAgentControl('sess-a', { displayName: 'Browser' })
    dialogShowMessageBox.mockClear()

    const proceed = await manager.requestDestroy(id)
    expect(proceed).toBe(true)
    expect(dialogShowMessageBox).toHaveBeenCalledTimes(1)
    const [arg] = dialogShowMessageBox.mock.calls[0] as [any]
    // Parked area tab: no display host → parentless dialog, title common.close.
    expect(arg.webContents).toBeUndefined()
    expect(arg.title).toBe(i18n.t('common.close'))
    expect(manager.getInstance(id)).toBeUndefined()
  })

  it('A:1250-1251 requestDestroy dialog parents to the embed host of an attached area tab', async () => {
    const { i18n } = await import('@polo-ai/shared/i18n')
    const id = createAgentTab(manager)
    manager.bindAreaTab(id, 'sess-a')
    manager.setAgentControl('sess-a', {})
    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    dialogShowMessageBox.mockClear()

    await manager.requestDestroy(id)
    expect(dialogShowMessageBox).toHaveBeenCalledTimes(1)
    const [parent, options] = dialogShowMessageBox.mock.calls[0] as [any, any]
    expect(parent).toBe(host)
    expect(options.title).toBe(i18n.t('common.close'))
  })

  // A:1278-1284 — embed early return only while attached
  it('A:1278-1284 embed on the same attached host only updates bounds (no re-attach)', () => {
    const id = createAgentTab(manager)
    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    host.addBrowserView.mockClear()
    manager.embedInstance(id, host, { x: 5, y: 5, width: 320, height: 420 })
    expect(host.addBrowserView).not.toHaveBeenCalled()
    const view = (manager as any).instances.get(id).pageView
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 5, y: 5, width: 320, height: 420 })
  })

  it('A:1278-1284 embed on the same host while detached (occluded) falls through and re-attaches', () => {
    const id = createAgentTab(manager)
    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    manager.setEmbedOcclusion(host, true)
    const instance = (manager as any).instances.get(id)
    expect(instance.embeddedViewsAttached).toBe(false)
    host.addBrowserView.mockClear()

    manager.embedInstance(id, host, { x: 1, y: 1, width: 310, height: 410 })
    // The early return did NOT fire — the explicit embed went through the
    // attach path (and immediately yielded again because the host is occluded).
    expect(host.addBrowserView).toHaveBeenCalledWith(instance.pageView)
    expect(instance.embedOccluded).toBe(true)
    expect(instance.embeddedViewsAttached).toBe(false)
  })

  // A:1293 — entering embed from parked detaches the sink first
  it('A:1293 embed from parked state leaves the parking sink first', () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    const parking = (manager as any).parkingWindow
    expect(parking).toBeTruthy()
    parking.removeBrowserView.mockClear()

    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    expect(parking.removeBrowserView).toHaveBeenCalledWith(instance.pageView)
    expect(instance.hostMode).toBe('embedded')
    expect(instance.embeddedViewsAttached).toBe(true)
  })

  // A:1310-1311 — legacy "hide own window when embedding" skipped for area tabs
  it('A:1310-1311 embedding an area tab never touches its (nonexistent) own window', () => {
    const id = createAgentTab(manager)
    manager.embedInstance(id, host)
    expect(() => manager.embedInstance(id, host)).not.toThrow()
  })

  // A:1332-1368 — detachToPopup throws for area tabs
  it('A:1354 detachToPopup throws for an area tab without touching its null views', () => {
    const id = createAgentTab(manager)
    expect(() => manager.detachToPopup(id)).toThrow(/not available for area tabs/)
  })

  it('A:1354 detachToPopup still works for legacy instances (decision M)', () => {
    const id = manager.createInstance('legacy-popup')
    const instance = (manager as any).instances.get(id)
    instance.toolbarReady = true
    expect(() => manager.detachToPopup(id)).not.toThrow()
    expect(instance.hostMode).toBe('popup')
  })

  // A:1370-1392 — zero-size report parks; no implicit re-embed for area tabs
  it('A:1372 a zero-sized bounds report parks an embedded area tab', () => {
    const id = createAgentTab(manager)
    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    const instance = (manager as any).instances.get(id)
    host.removeBrowserView.mockClear()

    manager.setEmbedBounds(id, { x: 0, y: 0, width: 0, height: 0 })
    expect(instance.hostMode).toBe('parked')
    expect(instance.embeddedHostWindow).toBeNull()
    expect(instance.embeddedViewsAttached).toBe(false)
    expect(instance.embedOccluded).toBe(false)
    expect(host.removeBrowserView).toHaveBeenCalledWith(instance.pageView)
    expect(manager.displayState(id)).toBe('parked')
  })

  it('A:1372 setEmbedBounds on a parked area tab is ignored entirely (no implicit re-mount)', () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    const view = instance.pageView
    view.setBounds.mockClear()
    host.addBrowserView.mockClear()

    manager.setEmbedBounds(id, { x: 8, y: 8, width: 320, height: 480 })
    expect(instance.hostMode).toBe('parked')
    expect(host.addBrowserView).not.toHaveBeenCalled()
    expect(view.setBounds).not.toHaveBeenCalled()
    expect(instance.lastEmbedBounds).toBeNull()
  })

  it('A:1372 setEmbedBounds on an attached area tab only repositions (no implicit re-embed machinery)', () => {
    const id = createAgentTab(manager)
    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    const instance = (manager as any).instances.get(id)
    host.addBrowserView.mockClear()

    manager.setEmbedBounds(id, { x: 10, y: 10, width: 300, height: 400 })
    expect(instance.hostMode).toBe('embedded')
    expect(instance.embeddedViewsAttached).toBe(true)
    // Already attached → no redundant addBrowserView.
    expect(host.addBrowserView).not.toHaveBeenCalled()
  })

  it('A:1372 (legacy) unembed of a legacy instance still re-attaches on the next bounds report (decision M)', () => {
    const id = manager.createInstance('legacy-unembed')
    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    const instance = (manager as any).instances.get(id)
    manager.unembedInstance(id)
    expect(instance.hostMode).toBe('embedded')
    expect(instance.embeddedViewsAttached).toBe(false)

    host.addBrowserView.mockClear()
    manager.setEmbedBounds(id, { x: 10, y: 10, width: 300, height: 200 })
    expect(host.addBrowserView).toHaveBeenCalledWith(instance.pageView)
    expect(instance.embeddedViewsAttached).toBe(true)
  })

  // A:1484 / A:1488 — applyOwnershipTitle / setTitle skip for area tabs
  it('A:1484/A:1488 applyOwnershipTitle skips area tabs (renderer takes the broadcast)', () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    expect(() => (manager as any).applyOwnershipTitle(instance)).not.toThrow()
  })

  // A:2206-2255 — hidden screenshot rescue (showInactive) skipped for area tabs
  it('A:2206-2255 screenshot of a parked area tab never runs the showInactive rescue on the offscreen sink', async () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    instance.pageView.webContents.capturePage = mock(async () => ({
      isEmpty: () => true,
      getSize: () => ({ width: 0, height: 0 }),
      resize: function() { return this },
      toPNG: () => Buffer.alloc(0),
      toJPEG: () => Buffer.alloc(0),
    }))
    // Speed up the retry loop; the assertions below do not depend on it.
    ;(manager as any).waitForScreenshotReadiness = async () => {}
    ;(manager as any).sleep = async () => {}

    const parking = (manager as any).parkingWindow
    parking.showInactive.mockClear()
    parking.focus.mockClear()
    parking.hide.mockClear()

    await expect(manager.screenshot(id)).rejects.toThrow('empty image buffer')
    // r1 m-8: the reveal rescue for an area tab can only target the shared
    // parking window — assert against that target, not instance.window.
    expect(instance.window).toBeNull()
    if (PARKING_WINDOW_OFFSCREEN) {
      // The offscreen macOS sink is already revealed; nothing to rescue.
      expect(parking.showInactive).not.toHaveBeenCalled()
      expect(parking.focus).not.toHaveBeenCalled()
      expect(parking.hide).not.toHaveBeenCalled()
    }
    expect(instance.isVisible).toBe(false)
  })

  // A:2402 — waitFor assertWaiting
  it('A:2402 waitFor on an area tab resolves without a window-alive check crash', async () => {
    const id = createAgentTab(manager)
    const page = (manager as any).instances.get(id).pageView.webContents
    page.executeJavaScript = mock(async () => true)
    const result = await manager.waitFor(id, { kind: 'text', value: 'ready', timeoutMs: 500 })
    expect(result.ok).toBe(true)
  })

  // A:2531-2547 — windowResize: area tabs resize via view bounds (P1: never Emulation)
  it('A:2536/A:2541 windowResize of a parked area tab sets parking view bounds and returns the clamped size', () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    const view = instance.pageView
    view.setBounds.mockClear()

    const applied = manager.windowResize(id, 1280, 720)
    expect(applied).toEqual({ width: 1280, height: 720 })
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 1280, height: 720 })
    // No window was resized (area tabs have none; parking window untouched).
    const parking = (manager as any).parkingWindow
    expect(parking.setContentSize).not.toHaveBeenCalled()
  })

  // Review r1 M-2: windowResize must not touch an ATTACHED area tab's view
  // (the sidebar owns its bounds) nor build a parking window for it — the
  // requested size is recorded and applied on the next park instead.
  it('r1 M-2: windowResize on an attached area tab records the request, touches no view, builds no parking window', () => {
    const id = createAgentTab(manager)
    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    const instance = (manager as any).instances.get(id)
    const view = instance.pageView
    view.setBounds.mockClear()
    const windowsBefore = createdWindows.length
    // Embedding retired the parking window — resize must not rebuild it.
    expect((manager as any).parkingWindow).toBeNull()

    const applied = manager.windowResize(id, 1280, 720)
    expect(applied).toEqual({ width: 1280, height: 720 })
    expect(view.setBounds).not.toHaveBeenCalled()
    expect(createdWindows.length).toBe(windowsBefore)
    expect(instance.requestedViewportSize).toEqual({ width: 1280, height: 720 })

    // Re-parking restores the REQUESTED size, not the old embed bounds.
    manager.parkTab(id)
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 1280, height: 720 })
    expect(instance.hostMode).toBe('parked')
  })

  // A:2555 — detectSecurityChallenge
  it('A:2555 detectSecurityChallenge works on an area tab without a window', async () => {
    const id = createAgentTab(manager)
    const result = await manager.detectSecurityChallenge(id)
    expect(result).toMatchObject({ detected: false, provider: 'none' })
  })

  // A:2678 — getBoundForSession
  it('A:2678 getBoundForSession finds a bound agent area tab', () => {
    const id = createAgentTab(manager)
    manager.bindAreaTab(id, 'sess-bound')
    expect(manager.getBoundForSession('sess-bound')).toBe(id)
  })

  // A:2783 — getBoundInstanceId
  it('A:2783 getBoundInstanceId finds a bound agent area tab', () => {
    const id = createAgentTab(manager)
    manager.bindAreaTab(id, 'sess-bound-2')
    expect(manager.getBoundInstanceId('sess-bound-2')).toBe(id)
  })

  // A:2914 / A:2919 / A:2940 / A:2932-2935 / A:2944 — toolbar/overlay layout null guards
  it('A:2914/A:2919/A:2932-2935/A:2940/A:2944 layoutAllViews and updateNativeOverlayState skip null views', () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    expect(() => (manager as any).layoutAllViews(instance)).not.toThrow()
    expect(() => (manager as any).updateNativeOverlayState(instance)).not.toThrow()
    expect(instance.toolbarView).toBeNull()
    expect(instance.nativeOverlayView).toBeNull()
  })

  it('A:2932-2935 agent control on an area tab keeps lockState without touching the null overlay', async () => {
    const id = createAgentTab(manager)
    manager.bindAreaTab(id, 'sess-ac')
    manager.setAgentControl('sess-ac', { displayName: 'Browser', intent: 'Work' })
    const instance = (manager as any).instances.get(id)
    expect(instance.lockState.active).toBe(true)
    expect(instance.agentControl?.active).toBe(true)
    expect(manager.listInstances().find((i) => i.id === id)?.agentControlActive).toBe(true)

    manager.clearAgentControl('sess-ac')
    expect(instance.lockState.active).toBe(false)
  })

  // A:2993-3009 — applyAgentControlLock keeps lockState.active, skips window calls
  it('A:2997-2998/A:3005 lock toggles lockState and still swallows page input without a window', () => {
    const id = createAgentTab(manager)
    manager.bindAreaTab(id, 'sess-lock')
    const instance = (manager as any).instances.get(id)
    const pageWc = instance.pageView.webContents

    manager.setAgentControl('sess-lock', {})
    expect(instance.lockState.active).toBe(true)
    // The full input swallow still works (decision J depends on lockState).
    const preventDefault = mock(() => {})
    pageWc._listeners['before-input-event'][0]({ preventDefault }, {})
    expect(preventDefault).toHaveBeenCalled()

    manager.clearAgentControlForInstance(id, 'sess-lock')
    expect(instance.lockState.active).toBe(false)
    // Release path ran with a null window without throwing.
  })

  // A:3050 — broadcastToolbarLanguage
  it('A:3050 broadcastToolbarLanguage skips area tabs without throwing', () => {
    createAgentTab(manager)
    manager.createInstance('legacy-lang')
    expect(() => manager.broadcastToolbarLanguage('en')).not.toThrow()
  })

  // A:3093 — scrollPageAlive (bounds application on embedded area tab)
  it('A:3093 embed bounds application (scrollPageAlive) works for a parked→embedded area tab', () => {
    const id = createAgentTab(manager)
    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    const view = (manager as any).instances.get(id).pageView
    view.setBounds.mockClear()
    manager.setEmbedBounds(id, { x: 12, y: 0, width: 300, height: 400 })
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 12, y: 0, width: 300, height: 400 })
  })

  // A:3223 / A:3234-3235 — layoutPageView / layoutAllViews top view
  it('A:3223/A:3234-3235 forceCloseToolbarMenu path survives null toolbar/window on area tabs', () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    instance.toolbarMenuOverlayActive = true
    expect(() => (manager as any).forceCloseToolbarMenu(instance, 'test')).not.toThrow()
    expect(instance.toolbarMenuOverlayActive).toBe(false)
  })

  // A:3249 — toolbar menu IPC send guard
  it('A:3249 forceCloseToolbarMenu skips the toolbar IPC send when views are null', () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    instance.toolbarMenuOverlayActive = true
    // r1 m-8: actually invoke the covered path (destroyInstance never reaches
    // the toolbar send). A send would need a toolbarView; the guard must skip
    // silently while still resetting the menu state.
    expect(() => (manager as any).forceCloseToolbarMenu(instance, 'test')).not.toThrow()
    expect(instance.toolbarMenuOverlayActive).toBe(false)
  })

  // A:3428 — pushToolbarState guard
  it('A:3428 page loading events on an area tab do not crash the toolbar state push', () => {
    const id = createAgentTab(manager)
    const pageWc = (manager as any).instances.get(id).pageView.webContents
    expect(() => {
      pageWc._emit('did-start-loading')
      pageWc._emit('did-stop-loading')
    }).not.toThrow()
    expect((manager as any).instances.get(id).isLoading).toBe(false)
  })

  // A:3579 — requireOwnedInstance
  it('A:3579 capability path accepts a bound area tab (isInstanceAlive without window)', async () => {
    const id = createAgentTab(manager)
    manager.bindAreaTab(id, 'remote:ws-a:sess-a')
    const snapshot = await (manager as any).dispatchCapability(
      { v: 1, workspaceId: 'ws-a', sessionId: 'sess-a', method: 'getInstance', args: [id] },
      host,
    )
    expect(snapshot).toMatchObject({ ownerSessionId: 'sess-a' })
  })

  // A:3593 — listInstancesForOwner
  it('A:3593 capability listInstances includes bound area tabs without a window', async () => {
    const id = createAgentTab(manager)
    manager.bindAreaTab(id, 'remote:ws-a:sess-a')
    const list = await (manager as any).dispatchCapability(
      { v: 1, workspaceId: 'ws-a', sessionId: 'sess-a', method: 'listInstances', args: [] },
      host,
    )
    expect(list.some((item: any) => item.id === id)).toBe(true)
  })

  // A:3889 / A:3901 — markToolbarReady alive checks (isInstanceAlive)
  it('A:3889/A:3901 markToolbarReady runs for an area tab without a window crash', () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    expect(() => (manager as any).markToolbarReady(instance, 'test')).not.toThrow()
    expect(instance.toolbarReady).toBe(true)
  })

  // A:4017 — applyThemeColor toolbar send guard
  it('A:4017 theme color events on an area tab update state without a toolbar send crash', () => {
    const id = createAgentTab(manager)
    const pageWc = (manager as any).instances.get(id).pageView.webContents
    expect(() => pageWc._emit('did-change-theme-color', '#123456')).not.toThrow()
    expect(manager.listInstances().find((i) => i.id === id)?.themeColor).toBe('#123456')
  })

  // A:4472 / A:4488 / A:4777 / A:4781-4793 / A:4798 — window listeners never registered
  it('A:4472/A:4488/A:4777/A:4781-4793/A:4798 area tabs get no window listeners (only the sink window exists)', () => {
    const before = createdWindows.length
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    expect(instance.window).toBeNull()
    // Exactly one window appeared — the shared parking window, which is not
    // the tab's own window and carries no per-instance listeners.
    expect(createdWindows.length).toBe(before + 1)
    const parking = lastWindow()
    expect((manager as any).parkingWindow).toBe(parking)
    // r1 m-8: assert the negative — none of the per-instance window listeners
    // (setupWindowListeners registers close/resize/show/hide on real instance
    // windows) landed on the shared parking window.
    expect(parking._listeners['close']).toBeUndefined()
    expect(parking._listeners['resize']).toBeUndefined()
    expect(parking._listeners['show']).toBeUndefined()
    expect(parking._listeners['hide']).toBeUndefined()
  })

  // A:4760 — child window parent uses displayHostOf (none while parked)
  it('A:4760 popups opened by an area tab page get no parent while parked, the host while embedded', () => {
    const id = createAgentTab(manager)
    const pageWc = (manager as any).instances.get(id).pageView.webContents
    const openHandler = pageWc.setWindowOpenHandler.mock.calls[0][0]

    const parked = openHandler({ url: 'https://accounts.google.com/auth', disposition: 'new-popup' })
    expect(parked.action).toBe('allow')
    expect(parked.overrideBrowserWindowOptions.parent).toBeUndefined()

    manager.embedInstance(id, host)
    const embedded = openHandler({ url: 'https://accounts.google.com/auth2', disposition: 'new-popup' })
    expect(embedded.action).toBe('allow')
    expect(embedded.overrideBrowserWindowOptions.parent).toBe(host)
  })

  // Review r1 m-6: the displayHostOf parenting is an AREA TAB rule only — a
  // legacy instance keeps parenting its popups to its DEDICATED window even
  // while the page view is embedded in a main window (decision M).
  it('r1 m-6: a legacy instance’s popups keep parenting to its own window even while embedded', () => {
    const legacyId = manager.createInstance('legacy-parent')
    const instance = (manager as any).instances.get(legacyId)
    const pageWc = instance.pageView.webContents
    const openHandler = pageWc.setWindowOpenHandler.mock.calls[0][0]

    manager.embedInstance(legacyId, host, { x: 0, y: 0, width: 300, height: 400 })
    expect(instance.hostMode).toBe('embedded')

    const opened = openHandler({ url: 'https://example.com/popup', disposition: 'new-popup' })
    expect(opened.action).toBe('allow')
    expect(opened.overrideBrowserWindowOptions.parent).toBe(instance.window)
    expect(opened.overrideBrowserWindowOptions.parent).not.toBe(host)
  })

  // A:4815 — isVisible = attached state, maintained at the transition points
  it('A:4815 isVisible follows the attached state through park → embed → yield → restore → park', () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    const infos: any[] = []
    manager.onStateChange((info) => infos.push(info))

    expect(instance.isVisible).toBe(false)
    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    expect(instance.isVisible).toBe(true)
    manager.setEmbedOcclusion(host, true)
    expect(instance.isVisible).toBe(false)
    manager.setEmbedOcclusion(host, false)
    expect(instance.isVisible).toBe(true)
    manager.unembedInstance(id)
    expect(instance.isVisible).toBe(false)
    // Every transition was broadcast.
    expect(infos.some((info) => info.id === id && info.isVisible === true)).toBe(true)
    expect(infos.some((info) => info.id === id && info.isVisible === false)).toBe(true)
  })
})

describe('POO-265 U1a: toolbarView / nativeOverlayView — null never throws (T:/O:<baseline line>)', () => {
  let manager: InstanceType<typeof BrowserPaneManager>
  let host: any

  beforeEach(() => {
    createdWindows.length = 0
    createdViews.length = 0
    // r3 m-e: fresh app listeners per test — manager instances otherwise
    // accumulate browser-window-created handlers across cases.
    for (const key of Object.keys(appListeners)) delete appListeners[key]
    manager = new BrowserPaneManager()
    host = createMockWindow()
  })

  it('T:1357-1359/O:1357 detachToPopup never reaches its null view re-attach for area tabs', () => {
    const id = createAgentTab(manager)
    expect(() => manager.detachToPopup(id)).toThrow(/not available for area tabs/)
  })

  it('O:1911 suspendOverlayForCapture tolerates a null overlay view', () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    instance.nativeOverlayReady = true
    instance.agentControl = { active: true, sessionId: 'sess-a' }
    expect((manager as any).suspendOverlayForCapture(instance)).toBe(true)
  })

  it('O:2901 loadNativeOverlayPage returns without throwing for a null overlay view', async () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    await expect((manager as any).loadNativeOverlayPage(instance)).resolves.toBeUndefined()
    expect(instance.nativeOverlayReady).toBe(false)
  })

  it('T:2922-2923 layoutToolbarView skips null toolbar views', () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    expect(() => (manager as any).layoutToolbarView(instance)).not.toThrow()
  })

  it('O:2933/O:2942-2943/O:2950/O:2968 updateNativeOverlayState zeroes/skips safely with null views', () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    instance.toolbarMenuOverlayActive = true
    expect(() => (manager as any).updateNativeOverlayState(instance)).not.toThrow()
    instance.toolbarMenuOverlayActive = false
    expect(() => (manager as any).updateNativeOverlayState(instance)).not.toThrow()
  })

  it('T:3050-3051 broadcastToolbarLanguage tolerates null toolbar views', () => {
    createAgentTab(manager)
    expect(() => manager.broadcastToolbarLanguage('zh-Hans')).not.toThrow()
  })

  it('T:3078/O:3078 finalizeDestroyedInstance skips the null toolbar/overlay close', () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    const closePage = mock(() => {})
    instance.pageView.webContents.close = closePage
    manager.destroyAreaTab(id)
    expect(closePage).toHaveBeenCalledWith({ waitForBeforeUnload: false })
    expect(manager.getInstance(id)).toBeUndefined()
  })

  it('T:3358/T:3360/T:3416 loadToolbarPage/loadToolbarFallback return early on null toolbar views', async () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    await expect((manager as any).loadToolbarPage(instance)).resolves.toBeUndefined()
    await expect((manager as any).loadToolbarFallback(instance, 'reason')).resolves.toBeUndefined()
    expect(instance.toolbarView).toBeNull()
  })

  it('T:3428/T:3444 pushToolbarState skips null toolbar views', () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    expect(() => (manager as any).pushToolbarState(instance)).not.toThrow()
  })

  it('T:3504 toolbar return IPC refuses an area tab (no owning toolbar webContents)', async () => {
    const id = createAgentTab(manager)
    manager.registerToolbarIpc()
    const handler = (mockIpcMainHandle.mock.calls as unknown as [string, Function][])
      .find(([channel]) => channel === 'browser-toolbar:return-to-sidebar')?.[1] as any
    expect(handler).toBeTypeOf('function')
    await expect(handler({ sender: { id: 99999 } }, id)).rejects.toThrow('Browser toolbar does not own this instance')
  })

  it('T:4017-4018 applyThemeColor skips the toolbar send for null views (covered via event)', () => {
    const id = createAgentTab(manager)
    const pageWc = (manager as any).instances.get(id).pageView.webContents
    expect(() => pageWc._emit('did-change-theme-color', null)).not.toThrow()
  })

  it('T:4469/O:4470 area tab creation registers page listeners but no toolbar/overlay listeners', () => {
    const id = createAgentTab(manager)
    const pageWc = (manager as any).instances.get(id).pageView.webContents
    // Page-side listeners exist (before-input-event, navigation, console...).
    expect((pageWc._listeners['before-input-event'] || []).length).toBeGreaterThan(0)
    expect((pageWc._listeners['did-navigate'] || []).length).toBeGreaterThan(0)
    // Toolbar/overlay webContents never existed at all.
    const toolbarViews = createdViews.filter((view) => view.webContents !== pageWc)
    expect(toolbarViews).toHaveLength(0)
  })
})

describe('POO-265 U1a: area tab entry points', () => {
  let manager: InstanceType<typeof BrowserPaneManager>
  let host: any

  beforeEach(() => {
    createdWindows.length = 0
    createdViews.length = 0
    // r3 m-e: fresh app listeners per test — manager instances otherwise
    // accumulate browser-window-created handlers across cases.
    for (const key of Object.keys(appListeners)) delete appListeners[key]
    manager = new BrowserPaneManager()
    host = createMockWindow()
  })

  it('bindAreaTab binds an agent tab and adopts the workspace; non-agent tabs are refused', () => {
    // Created without an owning session (area key 'ws-a:') so the bind must
    // recompute both halves of the area key (r1 m-1). Not using createAgentTab
    // here: its default would stamp ownerSessionId at create time.
    const agent = manager.createAreaTab({ role: 'agent', workspaceId: 'ws-a', ownerSessionId: null, kind: 'web' })
    expect((manager as any).instances.get(agent).areaKey).toBe('ws-a:')
    manager.bindAreaTab(agent, 'sess-key', { workspaceId: 'ws-b' })
    const instance = (manager as any).instances.get(agent)
    expect(instance.boundSessionId).toBe('sess-key')
    expect(instance.ownerType).toBe('session')
    expect(instance.ownerSessionId).toBe('sess-key')
    expect(instance.workspaceId).toBe('ws-b')
    // r1 m-1: the area key is recomputed from BOTH halves at bind time — a
    // create-time `ownerSessionId: null` tab must not keep the stale `ws-a:`.
    expect(instance.areaKey).toBe('ws-b:sess-key')

    const user = createAgentTab(manager, { role: 'user' })
    expect(() => manager.bindAreaTab(user, 'sess-key')).toThrow(/requires an agent area tab/)
    expect(() => manager.bindAreaTab('missing-id', 'sess-key')).toThrow(/not found/)
  })

  it('destroyAreaTab refuses legacy ids; parkTab refuses legacy ids', () => {
    const legacy = manager.createInstance('legacy-refuse')
    expect(() => manager.destroyAreaTab(legacy)).toThrow(/requires an area tab/)
    expect(() => manager.parkTab(legacy)).toThrow(/not an area tab/)
    expect(manager.getInstance(legacy)).toBeTruthy()
  })

  it('destroyAreaTab on an unknown id is a no-op', () => {
    expect(() => manager.destroyAreaTab('nope')).not.toThrow()
  })

  it('r1 m-2: setTabSink refuses values outside detached | parking-window', () => {
    expect(() => (manager as any).setTabSink('bogus')).toThrow(/unknown sink/)
    expect((manager as any).tabSink).toBe('parking-window')
    expect(() => (manager as any).setTabSink('detached')).not.toThrow()
    expect((manager as any).tabSink).toBe('detached')
  })

  it('r1 m-4: occlusion takes the assistant overlay off the host and puts it back; parkTab removes it', () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    // U3b allocates the overlay lazily; model an allocated overlay today.
    const overlay = createMockBrowserView()
    instance.nativeOverlayView = overlay
    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    host.addBrowserView.mockClear()
    host.removeBrowserView.mockClear()

    manager.setEmbedOcclusion(host, true)
    // The yield takes the page view AND the overlay off the host.
    expect(host.removeBrowserView).toHaveBeenCalledWith(overlay)

    manager.setEmbedOcclusion(host, false)
    // The lift restores the page view AND the overlay.
    expect(host.addBrowserView).toHaveBeenCalledWith(overlay)

    manager.parkTab(id)
    // Leaving the host for the sink removes the overlay too.
    expect(host.removeBrowserView).toHaveBeenCalledWith(overlay)
    expect(instance.embeddedHostWindow).toBeNull()
  })

  // Review r3 m-a (N-5 left half): a zombie legacy instance with an ARMED
  // picker must survive hide() — the teardown guard has to check the
  // webContents EXISTS, not only that it is not destroyed.
  it('r3 m-a: hide of a zombie legacy instance with element picking armed does not throw', async () => {
    manager.setWindowManager(createMockWindowManager([host]) as any)
    const legacyId = manager.createInstance('legacy-picker-zombie')
    manager.embedInstance(legacyId, host, { x: 0, y: 0, width: 300, height: 400 })
    const instance = (manager as any).instances.get(legacyId)
    instance.elementPicking = true

    host.destroy()
    await afterWindowTeardown()
    expect(instance.pageView.webContents).toBeUndefined()

    // hide() runs cancelElementPicking — with the inverted null-check this
    // threw a TypeError on the executeJavaScript call.
    expect(() => manager.hide(legacyId)).not.toThrow()
    expect(instance.elementPicking).toBe(false)
  })

  // Review r3 m-d: noteMainWindow throwing mid-embed must not leave the
  // embed-transition marker set — every later reattach would skip the tab.
  it('r3 m-d: an exception in noteMainWindow still clears the embed transition marker', () => {
    manager.setWindowManager(createMockWindowManager([host]) as any)
    const id = createAgentTab(manager)
    const original = (manager as any).reattachParkedTabsToSink.bind(manager)
    ;(manager as any).reattachParkedTabsToSink = () => { throw new Error('boom') }
    ;(manager as any).mainWindowsAllClosed = true

    expect(() => manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })).toThrow('boom')
    // finally cleared the marker despite the throw…
    expect((manager as any).embedTransitionInstanceId).toBeNull()
    ;(manager as any).reattachParkedTabsToSink = original

    // …so the next reattach no longer skips the tab.
    ;(manager as any).reattachParkedTabsToSink()
    const instance = (manager as any).instances.get(id)
    const parking = (manager as any).parkingWindow
    expect(parking).toBeTruthy()
    expect(parking.addBrowserView).toHaveBeenCalledWith(instance.pageView)
  })

  // Review r3 m-e: per the corrected N-3 timing the page webContents'
  // `destroyed` event is the actual reclaim path — an area tab whose page
  // dies must be finalized by the backstop even with no window-close flow.
  it('r3 m-e: the page webContents destroyed event reclaims an area tab via the backstop', () => {
    const id = createAgentTab(manager)
    const pageWc = (manager as any).instances.get(id).pageView.webContents
    const removed: string[] = []
    manager.onRemoved((removedId) => removed.push(removedId))

    pageWc._emit('destroyed')

    expect(manager.getInstance(id)).toBeUndefined()
    expect(removed).toEqual([id])
    expect(() => manager.listInstances()).not.toThrow()
    expect(manager.listInstances()).toHaveLength(0)
  })

  // Review r3 test gap (N-5): the webContents-id lookup iterates every
  // instance including zombies — it must skip dead views instead of throwing.
  it('r3 N-5: getInstanceByWebContentsId tolerates a zombie instance in the map', async () => {
    manager.setWindowManager(createMockWindowManager([host]) as any)
    const legacyId = manager.createInstance('legacy-lookup-zombie')
    manager.embedInstance(legacyId, host, { x: 0, y: 0, width: 300, height: 400 })
    const pageWcId = (manager as any).instances.get(legacyId).pageView.webContents.id

    host.destroy()
    await afterWindowTeardown()

    // Live id still resolves through the loop; the dead view is skipped.
    const id = createAgentTab(manager)
    expect((manager as any).getInstanceByWebContentsId((manager as any).instances.get(id).pageView.webContents.id)).toBeTruthy()
    expect((manager as any).getInstanceByWebContentsId(pageWcId)).toBeUndefined()
    expect((manager as any).getInstanceByWebContentsId(999_999)).toBeUndefined()
  })

  it('activateAreaTab moves the same-area active marker only; automaticPresentationEligible is untouched (r1 M-1)', () => {
    const first = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    const second = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    const otherArea = createAgentTab(manager, { workspaceId: 'ws-b', ownerSessionId: 'sess-a' })
    const legacy = manager.createInstance('legacy-activation')
    const infos: any[] = []
    manager.onStateChange((info) => infos.push(info))

    manager.activateAreaTab(first)
    expect((manager as any).instances.get(first).activeInArea).toBe(true)
    expect((manager as any).instances.get(second).activeInArea).toBe(false)
    expect((manager as any).instances.get(otherArea).activeInArea).toBe(false)

    // Activating ANOTHER tab of the same area moves the marker — the most
    // common flow (open a page, then have the assistant operate) must not
    // burn the pending automatic presentation (Plan-author ruling on M-1).
    manager.activateAreaTab(second)
    expect((manager as any).instances.get(second).activeInArea).toBe(true)
    expect((manager as any).instances.get(first).activeInArea).toBe(false)
    // automaticPresentationEligible stays true everywhere — activating a tab
    // is not an automatic presentation.
    expect((manager as any).instances.get(first).automaticPresentationEligible).toBe(true)
    expect((manager as any).instances.get(second).automaticPresentationEligible).toBe(true)
    expect((manager as any).instances.get(otherArea).automaticPresentationEligible).toBe(true)
    // Legacy instances are not part of any area.
    expect((manager as any).instances.get(legacy).activeInArea).toBeUndefined()
    // The transitions were broadcast (the marker rides the state info).
    expect(infos.some((info) => info.id === second && (info as any).activeInArea === true)).toBe(true)
    expect(infos.some((info) => info.id === first && (info as any).activeInArea === false)).toBe(true)
  })

  // Review r2 N-4: re-activating the already-active tab is a no-op — no
  // broadcast, no sibling churn.
  it('r2 N-4: activateAreaTab does not broadcast when nothing changes', () => {
    const first = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    const second = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    manager.activateAreaTab(first)
    const infos: any[] = []
    manager.onStateChange((info) => infos.push(info))

    manager.activateAreaTab(first)
    manager.activateAreaTab(first)
    expect(infos).toHaveLength(0)

    // One real flip broadcasts exactly for the tabs whose marker changed:
    // the newly activated one, plus the previously active sibling losing it.
    manager.activateAreaTab(second)
    expect(infos.map((info) => info.id)).toEqual([second, first])
  })

  it('displayState maps parked / attached / occluded', () => {
    const id = createAgentTab(manager)
    expect(manager.displayState(id)).toBe('parked')
    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    expect(manager.displayState(id)).toBe('attached')
    manager.setEmbedOcclusion(host, true)
    expect(manager.displayState(id)).toBe('occluded')
    manager.setEmbedOcclusion(host, false)
    expect(manager.displayState(id)).toBe('attached')
    manager.unembedInstance(id)
    expect(manager.displayState(id)).toBe('parked')
    expect(() => manager.displayState('missing')).toThrow(/not found/)
  })

  it('state machine: parked → embedded(attached) → embedded(yielding) → parked', () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)

    expect(instance.hostMode).toBe('parked')
    expect(instance.embeddedHostWindow).toBeNull()
    expect(instance.embeddedViewsAttached).toBe(false)
    expect(instance.embedOccluded).toBe(false)

    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    expect(instance.hostMode).toBe('embedded')
    expect(instance.embeddedHostWindow).toBe(host)
    expect(instance.embeddedViewsAttached).toBe(true)
    expect(instance.embedOccluded).toBe(false)

    manager.setEmbedOcclusion(host, true)
    expect(instance.hostMode).toBe('embedded')
    expect(instance.embeddedHostWindow).toBe(host)
    expect(instance.embeddedViewsAttached).toBe(false)
    expect(instance.embedOccluded).toBe(true)

    manager.unembedInstance(id)
    expect(instance.hostMode).toBe('parked')
    expect(instance.embeddedHostWindow).toBeNull()
    expect(instance.embeddedViewsAttached).toBe(false)
    expect(instance.embedOccluded).toBe(false)
  })

  it('parkTab is idempotent for parked tabs and re-parks after an embed', () => {
    const id = createAgentTab(manager)
    expect(() => manager.parkTab(id)).not.toThrow()
    manager.embedInstance(id, host)
    manager.parkTab(id)
    const instance = (manager as any).instances.get(id)
    expect(instance.hostMode).toBe('parked')
    expect(instance.embeddedHostWindow).toBeNull()
  })

  it('host main window close reclaims attached area tabs but not parked ones', () => {
    const attached = createAgentTab(manager)
    manager.embedInstance(attached, host)
    const parkedTab = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-parked' })

    host.destroy()

    expect(manager.getInstance(attached)).toBeUndefined()
    expect(manager.getInstance(parkedTab)).toBeTruthy()
    expect((manager as any).instances.get(parkedTab).hostMode).toBe('parked')
  })
})

describe('POO-265 U1a: parking-window sink (P1 RESULTS「落到 U1a」)', () => {
  let manager: InstanceType<typeof BrowserPaneManager>
  let host: any

  beforeEach(() => {
    createdWindows.length = 0
    createdViews.length = 0
    // r3 m-e: fresh app listeners per test — manager instances otherwise
    // accumulate browser-window-created handlers across cases.
    for (const key of Object.keys(appListeners)) delete appListeners[key]
    manager = new BrowserPaneManager()
    host = createMockWindow()
  })

  it('parking window is created show:false, revealed only via showInactive (macOS: offscreen x/y), never show()/focus()', () => {
    const id = createAgentTab(manager)
    const parking = (manager as any).parkingWindow
    expect(parking).toBeTruthy()
    expect(parking._opts.show).toBe(false)
    if (PARKING_WINDOW_OFFSCREEN) {
      expect(parking._opts.x).toBe(-20000)
      expect(parking._opts.y).toBe(-20000)
      expect(parking.showInactive).toHaveBeenCalledTimes(1)
    } else {
      // Windows / Linux: the parking window stays hidden entirely.
      expect(parking.showInactive).not.toHaveBeenCalled()
    }
    expect(parking.show).not.toHaveBeenCalled()
    expect(parking.focus).not.toHaveBeenCalled()
    expect(manager.getInstance(id)).toBeTruthy()
  })

  it('parking window size = the tab’s most recent embed size; fallback = the window manager’s main window content size', () => {
    // r1 m-8: make the fallback source distinguishable from the hardcoded
    // constant (1200x900) — the managed main window reports 1366x768.
    const wmHost = createMockWindow({ width: 1366, height: 768 })
    manager.setWindowManager(createMockWindowManager([wmHost]) as any)
    const first = createAgentTab(manager)
    const initial = (manager as any).parkingWindow
    expect(initial._opts.width).toBe(1366)
    expect(initial._opts.height).toBe(768)

    // Re-park after an embed recreates the window at the tab's embed size.
    manager.embedInstance(first, host, { x: 0, y: 0, width: 420, height: 700 })
    expect(initial.destroy).toHaveBeenCalledTimes(1)
    manager.parkTab(first)
    const parking = (manager as any).parkingWindow
    expect(parking._opts.width).toBe(420)
    expect(parking._opts.height).toBe(700)
    expect(manager.getInstance(first)).toBeTruthy()
  })

  it('parked tab views sit on the parking window and keep their embed viewport', () => {
    const id = createAgentTab(manager)
    manager.embedInstance(id, host, { x: 0, y: 0, width: 420, height: 700 })
    const view = (manager as any).instances.get(id).pageView
    view.setBounds.mockClear()

    manager.parkTab(id)
    const parking = (manager as any).parkingWindow
    expect(parking.addBrowserView).toHaveBeenCalledWith(view)
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 420, height: 700 })
    expect(view.setAutoResize).toHaveBeenLastCalledWith({ width: false, height: false })
  })

  it('focus landing on the parking window is handed back to the owning main window', () => {
    const id = createAgentTab(manager)
    manager.embedInstance(id, host)
    manager.parkTab(id)
    const parking = (manager as any).parkingWindow
    host.focus.mockClear()

    parking._emit('focus')
    expect(host.focus).toHaveBeenCalledTimes(1)
    // The parking window itself never took focus programmatically.
    expect(parking.focus).not.toHaveBeenCalled()
  })

  it('r1 m-3: parking focus falls back to the most recently noted main window when no parked tab remembers a host', () => {
    // A legacy instance notes the host without any parked area tab remembering it.
    const legacy = manager.createInstance('legacy-focus-fallback')
    manager.embedInstance(legacy, host, { x: 0, y: 0, width: 300, height: 400 })
    // A parked area tab that was never embedded remembers no host.
    createAgentTab(manager)
    const parking = (manager as any).parkingWindow
    host.focus.mockClear()

    parking._emit('focus')
    // Without the fallback the focus would stay on the offscreen window.
    expect(host.focus).toHaveBeenCalledTimes(1)
    expect(parking.focus).not.toHaveBeenCalled()
  })

  it('r1 m-5: on a hidden (non-offscreen) sink the parking window gets exactly one showInactive + hide capture rescue', async () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    let calls = 0
    instance.pageView.webContents.capturePage = mock(async () => {
      calls += 1
      if (calls <= 3) {
        return {
          isEmpty: () => true,
          getSize: () => ({ width: 0, height: 0 }),
          resize: function() { return this },
          toPNG: () => Buffer.alloc(0),
          toJPEG: () => Buffer.alloc(0),
        }
      }
      return {
        isEmpty: () => false,
        getSize: () => ({ width: 800, height: 600 }),
        resize: function() { return this },
        toPNG: () => Buffer.from('fake-png'),
        toJPEG: () => Buffer.from('fake-jpeg'),
      }
    })
    ;(manager as any).waitForScreenshotReadiness = async () => {}
    ;(manager as any).sleep = async () => {}
    // Simulate the Windows / Linux sink (parking window hidden) on this host.
    ;(manager as any).shouldRevealParkingWindowForCapture = () => true

    const parking = (manager as any).parkingWindow
    parking.showInactive.mockClear()
    parking.hide.mockClear()
    parking.focus.mockClear()

    const result = await manager.screenshot(id)
    // Exactly one inactive reveal of the parking window, hidden again after.
    expect(parking.showInactive).toHaveBeenCalledTimes(1)
    expect(parking.hide).toHaveBeenCalledTimes(1)
    expect(parking.focus).not.toHaveBeenCalled()
    expect(result.imageBuffer).toBeTruthy()
    // The sink-level rescue never flips the tab's attached-state visibility.
    expect(instance.isVisible).toBe(false)
  })

  it('parking window retires when no parked tab remains (unpark via embed)', () => {
    const id = createAgentTab(manager)
    const parking = (manager as any).parkingWindow
    expect(parking).toBeTruthy()

    manager.embedInstance(id, host)
    expect(parking.destroy).toHaveBeenCalledTimes(1)
    expect((manager as any).parkingWindow).toBeNull()
  })

  it('a destroyed parking window is recreated on the next park (repeated cycles)', () => {
    const id = createAgentTab(manager)
    const firstParking = (manager as any).parkingWindow
    manager.embedInstance(id, host)
    expect(firstParking.destroy).toHaveBeenCalledTimes(1)

    manager.parkTab(id)
    const secondParking = (manager as any).parkingWindow
    expect(secondParking).toBeTruthy()
    expect(secondParking).not.toBe(firstParking)
    expect(secondParking._opts.show).toBe(false)
  })

  it('r1 M-3/B-1: the last main window — even one that never hosted a tab — closing destroys the parking window; parked tabs survive it', async () => {
    manager.setWindowManager(createMockWindowManager([host]) as any)
    const id = createAgentTab(manager)
    const parking = (manager as any).parkingWindow
    expect(parking).toBeTruthy()
    expect((manager as any).mainWindowsAllClosed).toBe(false)

    // `host` never hosted a tab — the old manager-local seen-set was blind to
    // it and the parking window lingered (Windows / Linux would not quit).
    host.destroy()

    expect(parking.destroy).toHaveBeenCalledTimes(1)
    expect((manager as any).parkingWindow).toBeNull()
    expect((manager as any).mainWindowsAllClosed).toBe(true)
    // B-1: the parked tab itself is untouched — its page did NOT die with the
    // parking window (the view was detached before the destroy) and still
    // navigates past the tick where attached views would have died (r2 N-3).
    await afterWindowTeardown()
    const instance = (manager as any).instances.get(id)
    expect(instance.hostMode).toBe('parked')
    expect(manager.displayState(id)).toBe('parked')
    expect(instance.isVisible).toBe(false)
    const page = instance.pageView.webContents
    expect(page.isDestroyed()).toBe(false)
    await manager.navigate(id, 'https://example.com/after-parking-teardown')
    expect(page.loadURL).toHaveBeenCalledWith('https://example.com/after-parking-teardown')
  })

  it('r1 M-3: a hosting window closes first while another main window stays — parking kept, marker still false', () => {
    const w2 = createMockWindow()
    manager.setWindowManager(createMockWindowManager([host, w2]) as any)
    const attached = createAgentTab(manager)
    manager.embedInstance(attached, host)
    const parkedTab = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-parked' })
    const parking = (manager as any).parkingWindow
    expect(parking).toBeTruthy()

    host.destroy()

    // The attached tab went down with its host; the parked tab survives.
    expect(manager.getInstance(attached)).toBeUndefined()
    expect((manager as any).instances.get(parkedTab).hostMode).toBe('parked')
    // w2 never hosted a tab but keeps the app alive — parking stays, and the
    // marker must NOT flip to true (the seen-set bug flipped it here).
    expect(parking.destroy).not.toHaveBeenCalled()
    expect((manager as any).parkingWindow).toBe(parking)
    expect((manager as any).mainWindowsAllClosed).toBe(false)
  })

  // Review r2 N-2: a window created AND registered after the last hook sweep
  // still reports its close — the app-level browser-window-created hook.
  it('r2 N-2: a main window created after the hook sweep closes last and still retires the parking window', () => {
    manager.setWindowManager(createMockWindowManager([host]) as any)
    const id = createAgentTab(manager)
    const parking = (manager as any).parkingWindow
    expect(parking).toBeTruthy()

    // W2 appears later, registered with the window manager only — no sweep
    // runs after that (no new parking/embed activity).
    const w2 = createMockWindow()
    ;(manager as any).windowManager.add(w2)
    app.emit('browser-window-created', {}, w2)

    host.destroy()
    expect(parking.destroy).not.toHaveBeenCalled()
    expect((manager as any).mainWindowsAllClosed).toBe(false)

    w2.destroy()
    expect(parking.destroy).toHaveBeenCalledTimes(1)
    expect((manager as any).parkingWindow).toBeNull()
    expect((manager as any).mainWindowsAllClosed).toBe(true)
    expect((manager as any).instances.get(id).hostMode).toBe('parked')
  })

  // Review r2 test gap: aux canvas popups are not main windows — they must
  // not keep the parking window alive once every main window is gone.
  it('r2: aux windows do not count as main windows for the parking exit rule', () => {
    const wm = createMockWindowManager([host])
    const wAux = createMockWindow()
    wm.add(wAux, 'ws-a', true)
    manager.setWindowManager(wm as any)
    const id = createAgentTab(manager)
    const parking = (manager as any).parkingWindow
    expect(parking).toBeTruthy()

    host.destroy()
    expect(wAux.isDestroyed()).toBe(false)
    expect(parking.destroy).toHaveBeenCalledTimes(1)
    expect((manager as any).parkingWindow).toBeNull()
    expect((manager as any).mainWindowsAllClosed).toBe(true)
    expect((manager as any).instances.get(id).hostMode).toBe('parked')
  })

  it('r1 M-3: a new main window resets the marker and re-attaches currently parked tabs to the parking window', async () => {
    manager.setWindowManager(createMockWindowManager([host]) as any)
    const id = createAgentTab(manager)
    manager.embedInstance(id, host, { x: 0, y: 0, width: 420, height: 700 })
    manager.parkTab(id)
    const parking = (manager as any).parkingWindow
    const page = (manager as any).instances.get(id).pageView.webContents

    host.destroy()
    expect(parking.destroy).toHaveBeenCalledTimes(1)
    expect((manager as any).parkingWindow).toBeNull()
    expect((manager as any).mainWindowsAllClosed).toBe(true)
    // B-1: the page survived the parking window teardown — past the tick
    // where attached views die (r2 N-3).
    await afterWindowTeardown()
    expect(page.isDestroyed()).toBe(false)

    // A new main window appears and requests presentation of the tab.
    const next = createMockWindow({ width: 1440, height: 900 })
    ;(manager as any).windowManager.add(next)
    manager.onOpenRequested(() => {})
    manager.focus(id, next)

    expect((manager as any).mainWindowsAllClosed).toBe(false)
    const reattached = (manager as any).parkingWindow
    expect(reattached).toBeTruthy()
    expect(reattached.addBrowserView).toHaveBeenCalledWith((manager as any).instances.get(id).pageView)
    expect(manager.displayState(id)).toBe('parked')
  })

  // Review r2 N-6: the first embed after "all main windows closed" must not
  // build a parking window for the tab it is about to embed, only to destroy
  // it again when the tab leaves the parked state mid-embed.
  it('r2 N-6: the first embed after all main windows closed builds no transient parking window', async () => {
    manager.setWindowManager(createMockWindowManager([host]) as any)
    const id = createAgentTab(manager)
    manager.embedInstance(id, host, { x: 0, y: 0, width: 420, height: 700 })
    manager.parkTab(id)
    const parking = (manager as any).parkingWindow

    // All main windows closed — parking retired, the tab detached but alive.
    host.destroy()
    expect(parking.destroy).toHaveBeenCalledTimes(1)
    await afterWindowTeardown()
    expect((manager as any).parkingWindow).toBeNull()
    const windowsBefore = createdWindows.length

    // A fresh main window re-embeds the parked tab.
    const w2 = createMockWindow()
    ;(manager as any).windowManager.add(w2)
    manager.embedInstance(id, w2, { x: 0, y: 0, width: 420, height: 700 })
    expect(createdWindows.length).toBe(windowsBefore)
    expect((manager as any).parkingWindow).toBeNull()
    expect((manager as any).instances.get(id).hostMode).toBe('embedded')
  })

  // Review r2 N-7: on the hidden sink the shared parking window is revealed
  // once for concurrent rescues and hidden only after the last one finishes.
  it('r2 N-7: concurrent hidden-sink rescues share one reveal — hidden only after the last finishes', async () => {
    const id = createAgentTab(manager)
    const instance = (manager as any).instances.get(id)
    let calls = 0
    instance.pageView.webContents.capturePage = mock(async () => {
      calls += 1
      if (calls <= 6) {
        return {
          isEmpty: () => true,
          getSize: () => ({ width: 0, height: 0 }),
          resize: function() { return this },
          toPNG: () => Buffer.alloc(0),
          toJPEG: () => Buffer.alloc(0),
        }
      }
      return {
        isEmpty: () => false,
        getSize: () => ({ width: 800, height: 600 }),
        resize: function() { return this },
        toPNG: () => Buffer.from('fake-png'),
        toJPEG: () => Buffer.from('fake-jpeg'),
      }
    })
    // r3 m-b: counting stubs — both rescues must WALK the waits, not skip them.
    ;(manager as any).waitForScreenshotReadiness = mock(async () => {})
    ;(manager as any).sleep = mock(async () => {})
    // Simulate the Windows / Linux sink (parking window hidden) on this host.
    ;(manager as any).shouldRevealParkingWindowForCapture = () => true

    const parking = (manager as any).parkingWindow
    parking.showInactive.mockClear()
    parking.hide.mockClear()

    const opts = { mode: 'raw', errorPrefix: 'screenshot' }
    const [first, second] = await Promise.all([
      (manager as any).capturePageWithRecovery(instance, opts),
      (manager as any).capturePageWithRecovery(instance, opts),
    ])
    // One shared reveal, one hide — the first finisher must not hide the
    // window under the second capture.
    expect(parking.showInactive).toHaveBeenCalledTimes(1)
    expect(parking.hide).toHaveBeenCalledTimes(1)
    expect(first.imageBuffer).toBeTruthy()
    expect(second.imageBuffer).toBeTruthy()
    expect(instance.isVisible).toBe(false)
    // The counter is balanced — the next rescue may reveal again.
    expect((manager as any).parkingRescueReveals).toBe(0)
    // r3 m-b: the piggybacking rescue still walked the PAINT DELAY (capturing
    // in the same tick as showInactive() hits "display surface not available")
    // — `sleep` fires once per rescue, so with the piggyback skip it would be
    // 1 instead of 2. (Readiness is also called by the hidden-attempt loop, so
    // its count is not a signal here.)
    expect((manager as any).sleep).toHaveBeenCalledTimes(2)
  })

  // Review r3 M-A symptom ①: after a reopen, `createAreaTab` can reach
  // ensureParkingWindow BEFORE any noteMainWindow — the flag flip there must
  // go through the funnel so the older parked tabs still re-home.
  it('r3 M-A: createAreaTab arriving first after a reopen still re-homes parked tabs', async () => {
    const wm = createMockWindowManager([host])
    manager.setWindowManager(wm as any)
    const a = createAgentTab(manager)
    const b = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-b' })
    manager.embedInstance(a, host, { x: 0, y: 0, width: 420, height: 700 })
    manager.parkTab(a)
    const parking = (manager as any).parkingWindow

    // All main windows closed — parking retired, tabs detached but alive.
    host.destroy()
    expect(parking.destroy).toHaveBeenCalledTimes(1)
    await afterWindowTeardown()
    expect((manager as any).mainWindowsAllClosed).toBe(true)
    expect((manager as any).parkingWindow).toBeNull()

    // The app reopens a main window; a background session creates a tab
    // BEFORE anything notes the window.
    const w2 = createMockWindow()
    wm.add(w2)
    createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-c' })

    manager.embedInstance(a, w2, { x: 0, y: 0, width: 420, height: 700 })
    const reborn = (manager as any).parkingWindow
    expect(reborn).toBeTruthy()
    // b was re-homed onto the rebuilt parking window (the r2 regression left
    // it parked-but-not-attached here).
    expect(reborn._attachedViews.has((manager as any).instances.get(b).pageView)).toBe(true)
    expect(manager.displayState(b)).toBe('parked')
    expect((manager as any).instances.get(a).hostMode).toBe('embedded')
  })

  // Review r3 M-A symptom ①, windowResize variant: the worst r2 shape was a
  // rebuilt parking window with ZERO views on it.
  it('r3 M-A: windowResize arriving first after a reopen rebuilds the sink WITH the parked tabs', () => {
    const wm = createMockWindowManager([host])
    manager.setWindowManager(wm as any)
    const a = createAgentTab(manager)
    const b = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-b' })
    manager.embedInstance(a, host, { x: 0, y: 0, width: 420, height: 700 })
    manager.parkTab(a)

    host.destroy()
    expect((manager as any).mainWindowsAllClosed).toBe(true)
    expect((manager as any).parkingWindow).toBeNull()

    const w2 = createMockWindow()
    wm.add(w2)
    const bView = (manager as any).instances.get(b).pageView
    bView.setBounds.mockClear()

    manager.windowResize(b, 1280, 720)
    const reborn = (manager as any).parkingWindow
    expect(reborn).toBeTruthy()
    expect(reborn._attachedViews.has((manager as any).instances.get(a).pageView)).toBe(true)
    expect(reborn._attachedViews.has(bView)).toBe(true)
    expect(bView.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 1280, height: 720 })
    expect(manager.displayState(b)).toBe('parked')
  })

  // Review r3 M-A symptom ②: a headless-shaped runtime (window manager
  // injected, no main window EVER) must keep its parking window — an empty
  // managed set only means "all closed" once one has been seen.
  it('r3 M-A: an injected window manager with no main windows still gets a parking window', () => {
    manager.setWindowManager(createMockWindowManager([]) as any)
    const id = createAgentTab(manager)
    const parking = (manager as any).parkingWindow
    expect(parking).toBeTruthy()
    expect((manager as any).mainWindowsAllClosed).toBe(false)
    expect(parking.addBrowserView).toHaveBeenCalledWith((manager as any).instances.get(id).pageView)
    expect(manager.displayState(id)).toBe('parked')
  })

  // Review r4 o-1: a UI runtime whose only main window was created and closed
  // again BEFORE the first area tab must count as "all main windows closed" —
  // the deferred browser-window-created membership check (r4 o-3) is what
  // makes `seenManagedMainWindow` true here, so the first tab parks detached
  // and macOS's activate handler sees no window left and rebuilds the main
  // window on Dock click.
  it('r4 o-1: first area tab created after the only main window was created and closed parks detached', async () => {
    manager.setWindowManager(createMockWindowManager([]) as any)
    const host = createMockWindow()
    ;(manager as any).windowManager.add(host)
    app.emit('browser-window-created', {}, host)
    // r4 o-3: the seen membership check is deferred to the next macrotask.
    await new Promise((resolve) => setImmediate(resolve))
    expect((manager as any).seenManagedMainWindow).toBe(true)

    host.destroy()
    expect((manager as any).mainWindowsAllClosed).toBe(true)

    const windowsBefore = createdWindows.length
    const id = createAgentTab(manager)
    expect((manager as any).parkingWindow).toBeNull()
    expect(createdWindows.length).toBe(windowsBefore)
    expect(manager.displayState(id)).toBe('parked')
    expect(manager.getInstance(id)).toBeTruthy()
  })

  // Review r4 o-1: only an explicitly headless runtime (POLO_AI_HEADLESS +
  // a window manager that never has windows) keeps its parking window when
  // no main window was ever seen.
  it('r4 o-1: headless (POLO_AI_HEADLESS + empty window manager) still gets a parking window', () => {
    const previous = process.env.POLO_AI_HEADLESS
    let headlessManager: InstanceType<typeof BrowserPaneManager>
    try {
      process.env.POLO_AI_HEADLESS = '1'
      headlessManager = new BrowserPaneManager()
    } finally {
      if (previous === undefined) delete process.env.POLO_AI_HEADLESS
      else process.env.POLO_AI_HEADLESS = previous
    }
    expect((headlessManager as any).headlessRuntime).toBe(true)
    headlessManager.setWindowManager(createMockWindowManager([]) as any)
    const id = createAgentTab(headlessManager)
    const parking = (headlessManager as any).parkingWindow
    expect(parking).toBeTruthy()
    expect((headlessManager as any).mainWindowsAllClosed).toBe(false)
    expect(parking.addBrowserView).toHaveBeenCalledWith((headlessManager as any).instances.get(id).pageView)
    expect(headlessManager.displayState(id)).toBe('parked')
  })

  // Review r4 o-2: the reattach loop that runs when the all-closed flag flips
  // back to false must isolate failures per tab — one throwing re-attach must
  // not leave the remaining parked tabs detached forever.
  it('r4 o-2: a failing re-attach does not stop the remaining parked tabs from re-homing', async () => {
    const wm = createMockWindowManager([host])
    manager.setWindowManager(wm as any)
    const a = createAgentTab(manager)
    const b = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-b' })
    manager.embedInstance(a, host, { x: 0, y: 0, width: 420, height: 700 })
    manager.embedInstance(b, host, { x: 0, y: 0, width: 420, height: 700 })
    manager.parkTab(a)
    manager.parkTab(b)

    host.destroy()
    expect((manager as any).mainWindowsAllClosed).toBe(true)
    await afterWindowTeardown()

    const original = (manager as any).attachInstanceToSink.bind(manager)
    ;(manager as any).attachInstanceToSink = (instance: any) => {
      if (instance.id === a) throw new Error('reattach boom')
      return original(instance)
    }

    const w2 = createMockWindow()
    wm.add(w2)
    // Arriving first after the reopen, createAreaTab refreshes the flag
    // through the funnel — the reattach loop runs inside it and must not
    // propagate a's failure.
    expect(() => createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-c' })).not.toThrow()

    const reborn = (manager as any).parkingWindow
    expect(reborn).toBeTruthy()
    expect(reborn._attachedViews.has((manager as any).instances.get(b).pageView)).toBe(true)
    expect(reborn._attachedViews.has((manager as any).instances.get(a).pageView)).toBe(false)
    expect(manager.displayState(b)).toBe('parked')
  })

  // Review r3 m-c: the parking-window rescue only applies to PARKED tabs —
  // an attached tab's view does not live on the parking window, so a failed
  // capture must not reveal it (other tabs may be parked there).
  it('r3 m-c: an attached tab with failing captures does not reveal or hide the parking window', async () => {
    manager.setWindowManager(createMockWindowManager([host]) as any)
    const attached = createAgentTab(manager)
    manager.embedInstance(attached, host, { x: 0, y: 0, width: 300, height: 400 })
    const parkedTab = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-parked' })
    const parking = (manager as any).parkingWindow
    expect(parking).toBeTruthy()
    ;(manager as any).shouldRevealParkingWindowForCapture = () => true
    ;(manager as any).waitForScreenshotReadiness = async () => {}
    ;(manager as any).sleep = async () => {}
    const attachedInstance = (manager as any).instances.get(attached)
    attachedInstance.pageView.webContents.capturePage = mock(async () => ({
      isEmpty: () => true,
      getSize: () => ({ width: 0, height: 0 }),
      resize: function() { return this },
      toPNG: () => Buffer.alloc(0),
      toJPEG: () => Buffer.alloc(0),
    }))
    parking.showInactive.mockClear()
    parking.hide.mockClear()

    await expect(manager.screenshot(attached)).rejects.toThrow('empty image buffer')
    expect(parking.showInactive).not.toHaveBeenCalled()
    expect(parking.hide).not.toHaveBeenCalled()
    expect(manager.displayState(attached)).toBe('attached')
    expect(attachedInstance.isVisible).toBe(true)
    expect(manager.getInstance(parkedTab)).toBeTruthy()
  })

  it('after all main windows closed, parking never creates a window again (always detached)', () => {
    manager.setWindowManager(createMockWindowManager([host]) as any)
    const id = createAgentTab(manager)
    manager.embedInstance(id, host)
    manager.parkTab(id)
    host.destroy()
    const windowsBefore = createdWindows.length
    expect((manager as any).parkingWindow).toBeNull()

    // Parking again must not create a window.
    manager.parkTab(id)
    expect(createdWindows.length).toBe(windowsBefore)
    expect((manager as any).parkingWindow).toBeNull()
    expect(manager.displayState(id)).toBe('parked')

    // The resize path also stays windowless (view bounds on a detached view).
    const view = (manager as any).instances.get(id).pageView
    view.setBounds.mockClear()
    const applied = manager.windowResize(id, 800, 600)
    expect(applied).toEqual({ width: 800, height: 600 })
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 800, height: 600 })
    expect(createdWindows.length).toBe(windowsBefore)
  })

  it('r1 B-1: setTabSink(detached) destroys the parking window; parked tabs stay alive and navigable', async () => {
    const id = createAgentTab(manager)
    const parking = (manager as any).parkingWindow
    expect(parking).toBeTruthy()
    const page = (manager as any).instances.get(id).pageView.webContents

    manager.setTabSink('detached')
    expect(parking.destroy).toHaveBeenCalledTimes(1)
    expect((manager as any).parkingWindow).toBeNull()
    // B-1: the view was removed from the window before it died — still alive
    // past the tick where attached views die (r2 N-3).
    await afterWindowTeardown()
    expect(page.isDestroyed()).toBe(false)
    expect(manager.displayState(id)).toBe('parked')

    const windowsBefore = createdWindows.length
    const second = createAgentTab(manager)
    manager.parkTab(second)
    expect(createdWindows.length).toBe(windowsBefore)
    expect(manager.displayState(second)).toBe('parked')

    // The tab is still a working browser: navigation goes through.
    await manager.navigate(id, 'https://example.com/after-sink-switch')
    expect(page.loadURL).toHaveBeenCalledWith('https://example.com/after-sink-switch')
    expect(manager.getInstance(id)).toBeTruthy()
  })

  it('setTabSink(parking-window) re-homes currently parked detached tabs onto a new parking window', () => {
    manager.setTabSink('detached')
    const id = createAgentTab(manager)
    manager.parkTab(id)
    expect((manager as any).parkingWindow).toBeNull()

    manager.setTabSink('parking-window')
    const parking = (manager as any).parkingWindow
    expect(parking).toBeTruthy()
    expect(parking.addBrowserView).toHaveBeenCalledWith((manager as any).instances.get(id).pageView)
  })

  // Review r1 B-2 regression (decision M legacy chain): a legacy instance
  // embedded in a main window dies with the window (page dies with it). The
  // stale entry must be reclaimed by the lookups — listInstances must never
  // throw on the dead webContents, and destroy paths must not either.
  // Review r2 N-1: the recycle must take the instance's DEDICATED window down
  // with it, and `removed` must fire exactly once.
  it('r1 B-2 + r2 N-1 regression: zombie legacy instance recycles without throwing, its own window is destroyed, removed fires once', async () => {
    manager.setWindowManager(createMockWindowManager([host]) as any)
    const legacyId = manager.createInstance('legacy-embed-r10')
    manager.embedInstance(legacyId, host, { x: 0, y: 0, width: 300, height: 400 })
    const instance = (manager as any).instances.get(legacyId)
    const ownWindow = instance.window
    expect(instance.hostMode).toBe('embedded')
    const removed: string[] = []
    manager.onRemoved((id) => removed.push(id))

    // The page dies with the window (M-4 mock models the real timing: views
    // still attached read alive at `closed`, die on the next tick — r2 N-3).
    host.destroy()
    await afterWindowTeardown()
    expect(instance.pageView.webContents).toBeUndefined()

    expect(() => manager.listInstances()).not.toThrow()
    // The dead legacy instance is reclaimed by the lookup, not listed…
    expect(manager.listInstances()).toHaveLength(0)
    // …its dedicated window went down with the recycle (r2 N-1)…
    expect(ownWindow.isDestroyed()).toBe(true)
    // …and the removal was announced exactly once.
    expect(removed).toEqual([legacyId])
    expect(() => manager.destroyAll()).not.toThrow()
  })

  it('detached sink default behavior: no window is ever created for parked tabs', () => {
    manager.setTabSink('detached')
    const id = createAgentTab(manager)
    expect(createdWindows).toHaveLength(0)
    expect(manager.displayState(id)).toBe('parked')
    expect((manager as any).tabSink).toBe('detached')
    // P1 conclusion comment hold: a detached parked tab cannot be screenshotted
    // and does not receive injected input — it exists only as a fallback and
    // test double.
  })
})

describe('POO-265 U6: the carrier as a parking-window host (o-5) and the focus redirect (decision G)', () => {
  let manager: InstanceType<typeof BrowserPaneManager>
  let host: any

  beforeEach(() => {
    createdWindows.length = 0
    createdViews.length = 0
    for (const key of Object.keys(appListeners)) delete appListeners[key]
    manager = new BrowserPaneManager()
    host = createMockWindow()
  })

  it('o-5: a live AREA popout carrier counts as a host — the last MAIN window closing keeps the parking window and its parked tabs usable', () => {
    const wm = createMockWindowManager([host])
    manager.setWindowManager(wm as any)
    const id = createAgentTab(manager)
    // Baseline: the parked tab sits on a parking window.
    const parking = (manager as any).parkingWindow
    expect(parking).toBeTruthy()

    // U6 wiring (index.ts): the area manager exposes its live carriers. A
    // carrier is alive right now.
    const carrier = createMockWindow()
    manager.setAreaPopoutHostsProvider(() => [carrier])
    // Hook the carrier's close (index.ts wiring runs this through the
    // ensureParkingWindow funnel; exercise the hook directly here).
    ;(manager as any).hookPopoutHostWindows()

    // The last MAIN window closes — WITHOUT the carrier the flag would flip,
    // the parking window would retire and every parked tab would go detached
    // (no screenshots, no injected input).
    host.destroy()
    expect((manager as any).mainWindowsAllClosed).toBe(false)
    expect((manager as any).parkingWindow).toBeTruthy()
    // The parked tab is still USABLE: its view sits on the parking window.
    const view = (manager as any).instances.get(id).pageView
    expect(parking._attachedViews.has(view)).toBe(true)
    expect(manager.displayState(id)).toBe('parked')

    // When the carrier dies too, the all-closed rules finally run.
    carrier.destroy()
    expect((manager as any).mainWindowsAllClosed).toBe(true)
    expect((manager as any).parkingWindow).toBeNull()
  })

  it('o-5: a provider that returns NO live carriers does not hold the parking window open', () => {
    const wm = createMockWindowManager([host])
    manager.setWindowManager(wm as any)
    createAgentTab(manager)
    expect((manager as any).parkingWindow).toBeTruthy()
    manager.setAreaPopoutHostsProvider(() => [])
    ;(manager as any).hookPopoutHostWindows()

    host.destroy()
    expect((manager as any).mainWindowsAllClosed).toBe(true)
    expect((manager as any).parkingWindow).toBeNull()
  })

  it('decision G: focus() on a tab whose area is carried goes through the injected redirect — no main window is shown or focused', () => {
    manager.setWindowManager(createMockWindowManager([host]) as any)
    const id = createAgentTab(manager)
    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    host.show.mockClear()
    host.focus.mockClear()

    // The seam consumes the request (index.ts wires it to the area manager's
    // focusPopoutForTab, which raises the CARRIER).
    manager.setAreaFocusRedirect((tabId) => tabId === id)
    manager.focus(id)
    expect(host.show).not.toHaveBeenCalled()
    expect(host.focus).not.toHaveBeenCalled()

    // A DECLINING redirect falls through to the normal path — for an area tab
    // that is a no-op without a workbench callback (no popup window to show,
    // no OPEN_REQUESTED handler in this unit); the main window must stay
    // untouched either way.
    manager.setAreaFocusRedirect(() => false)
    expect(() => manager.focus(id, host)).not.toThrow()
    expect(host.show).not.toHaveBeenCalled()
    expect(host.focus).not.toHaveBeenCalled()
  })
})
