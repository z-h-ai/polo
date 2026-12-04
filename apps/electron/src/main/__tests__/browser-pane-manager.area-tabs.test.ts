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
      win._emit('closed')
    }),
    setTitle: mock((_title: string) => {}),
    getTitle: mock(() => 'Test'),
    setBrowserView: mock((_view: any) => {}),
    addBrowserView: mock((_view: any) => {}),
    removeBrowserView: mock((_view: any) => {}),
    setTopBrowserView: mock((_view: any) => {}),
    getContentSize: mock(() => [contentWidth, contentHeight]),
    setContentSize: mock((width: number, height: number) => {
      contentWidth = Math.floor(width)
      contentHeight = Math.floor(height)
    }),
    setResizable: mock((_value: boolean) => {}),
    loadURL: mock(async (_url: string) => {}),
    _opts: opts,
  }
  return win
}

mock.module('electron', () => ({
  dialog: { showMessageBox: dialogShowMessageBox },
  app: {
    getPath: mock((name: string) => `/tmp/mock-${name}`),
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
  it('A:2206-2255 screenshot of a parked area tab never runs the showInactive rescue', async () => {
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

    await expect(manager.screenshot(id)).rejects.toThrow('empty image buffer')
    // The rescue would have revealed the window — it must not run for area
    // tabs (the parking window is already offscreen).
    expect(parking.showInactive).not.toHaveBeenCalled()
    expect(parking.focus).not.toHaveBeenCalled()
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
    // A send would need a toolbarView; the guard must skip silently.
    expect(() => manager.destroyInstance(id)).not.toThrow()
    expect(manager.getInstance(id)).toBeUndefined()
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
    manager = new BrowserPaneManager()
    host = createMockWindow()
  })

  it('bindAreaTab binds an agent tab and adopts the workspace; non-agent tabs are refused', () => {
    const agent = createAgentTab(manager)
    manager.bindAreaTab(agent, 'sess-key', { workspaceId: 'ws-b' })
    const instance = (manager as any).instances.get(agent)
    expect(instance.boundSessionId).toBe('sess-key')
    expect(instance.ownerType).toBe('session')
    expect(instance.ownerSessionId).toBe('sess-key')
    expect(instance.workspaceId).toBe('ws-b')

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

  it('activateAreaTab clears the automatic-presentation marker of same-area siblings only', () => {
    const first = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    const second = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    const otherArea = createAgentTab(manager, { workspaceId: 'ws-b', ownerSessionId: 'sess-a' })

    manager.activateAreaTab(first)
    expect((manager as any).instances.get(second).automaticPresentationEligible).toBe(false)
    expect((manager as any).instances.get(otherArea).automaticPresentationEligible).toBe(true)
    // The activated tab itself is untouched.
    expect((manager as any).instances.get(first).automaticPresentationEligible).toBe(true)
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

  it('parking window size = the tab’s most recent embed size; fallback = main window content size', () => {
    // Parking created at creation time uses the fallback (no embed bounds yet).
    const first = createAgentTab(manager)
    const initial = (manager as any).parkingWindow
    expect(initial._opts.width).toBe(1200)
    expect(initial._opts.height).toBe(900)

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

  it('last main window closing destroys the parking window and parked tabs become detached', () => {
    const id = createAgentTab(manager)
    manager.embedInstance(id, host)
    manager.parkTab(id)
    const parking = (manager as any).parkingWindow
    expect(parking).toBeTruthy()

    host.destroy()

    expect(parking.destroy).toHaveBeenCalledTimes(1)
    expect((manager as any).parkingWindow).toBeNull()
    const instance = (manager as any).instances.get(id)
    expect(instance.hostMode).toBe('parked')
    expect(manager.displayState(id)).toBe('parked')
    expect(instance.isVisible).toBe(false)
  })

  it('after all main windows closed, parking never creates a window again (always detached)', () => {
    const id = createAgentTab(manager)
    manager.embedInstance(id, host)
    manager.parkTab(id)
    host.destroy()
    const windowsBefore = createdWindows.length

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

  it('setTabSink(detached) destroys the parking window and creates none while detached', () => {
    const id = createAgentTab(manager)
    const parking = (manager as any).parkingWindow
    expect(parking).toBeTruthy()

    manager.setTabSink('detached')
    expect(parking.destroy).toHaveBeenCalledTimes(1)
    expect((manager as any).parkingWindow).toBeNull()

    const windowsBefore = createdWindows.length
    const second = createAgentTab(manager)
    manager.parkTab(second)
    expect(createdWindows.length).toBe(windowsBefore)
    expect(manager.displayState(second)).toBe('parked')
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
