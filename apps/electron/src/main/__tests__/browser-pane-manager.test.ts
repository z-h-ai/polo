/**
 * Tests for BrowserPaneManager.
 *
 * Mocks Electron BrowserWindow and session modules to validate lifecycle,
 * session binding, and navigation behavior.
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { BrowserNavigationBlockedError } from '../browser-navigation-scheme'
import { BrowserActionNotDispatched, isPageChangeRefusal } from '@polo-ai/shared/agent/browser-action-authorization'
import { BROWSER_NAVIGATE_BLOCKED_TAG } from '../../shared/browser-navigation'

// POO-265 U3b: the overlay capsule texts are i18n-resolved in Main — real
// resources so the label assertions check actual strings (en).
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
setupI18n()
i18n.changeLanguage('en')

/** POO-265 U3b: the overlay STATE pushes an instance received. */
function overlayStates(instance: any): any[] {
  const wc = instance?.nativeOverlayView?.webContents
  if (!wc) return []
  return (wc.send as any).mock.calls
    .filter((call: any[]) => call[0] === 'browser-overlay:state')
    .map((call: any[]) => call[1])
}

const createdWindows: any[] = []
const createdViews: any[] = []
// product-closure U11: will-download callbacks captured from the mocked
// session, so tests can drive the DownloadItem lifecycle.
const willDownloadHandlers: Array<(...args: any[]) => void> = []
let mockWebContentsIdCounter = 0
let toolbarLoadFailuresRemaining = 0
// product-closure U12: shared counter for partition storage clears — the
// destroy-all-with-clear semantics assert on exactly one clear call.
const clearStorageDataCalls = { count: 0, byPartition: {} as Record<string, number> }
const mockShellOpenExternal = mock(async () => {})
const mockIpcMainHandle = mock(() => {})
const mainLogEntries: unknown[][] = []
const captureMainLog = (...args: unknown[]) => {
  mainLogEntries.push(args)
}

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return
    await Bun.sleep(20)
  }
  expect(condition()).toBe(true)
}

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
      const isToolbarUrl = typeof url === 'string' && url.includes('browser-toolbar.html')
      if (isToolbarUrl && toolbarLoadFailuresRemaining > 0) {
        toolbarLoadFailuresRemaining--
        throw new Error('mock toolbar load failure')
      }
    }),
    loadFile: mock(async (_path: string, _opts?: unknown) => {
      currentUrl = `file://${_path}`
      const isToolbarFile = typeof _path === 'string' && _path.includes('browser-toolbar.html')
      if (isToolbarFile && toolbarLoadFailuresRemaining > 0) {
        toolbarLoadFailuresRemaining--
        throw new Error('mock toolbar load failure')
      }
    }),
    getTitle: mock(() => 'Test Page'),
    getURL: mock(() => currentUrl),
    getZoomFactor: mock(() => 1),
    canGoBack: mock(() => false),
    canGoForward: mock(() => false),
    goBack: mock(() => {}),
    goForward: mock(() => {}),
    reload: mock(() => {}),
    stop: mock(() => {}),
    setUserAgent: mock(() => {}),
    setBackgroundColor: mock(() => {}),
    capturePage: mock(async () => {
      const img = {
        isEmpty: () => false,
        getSize: () => ({ width: 2400, height: 1800 }),
        resize: (_opts: any) => img,
        toPNG: () => Buffer.from('fake-png'),
        toJPEG: (_quality: number) => Buffer.from('fake-jpeg'),
      }
      return img
    }),
    executeJavaScript: mock(async (expr: string) => eval(expr)),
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
      for (const cb of listeners[event] || []) {
        if (event === 'did-create-window' || event === 'did-finish-load') {
          cb(...args)
        } else {
          cb({}, ...args)
        }
      }
    },
  }
}

function createMockBrowserView() {
  const webContents = createMockWebContents()
  return {
    webContents,
    setBounds: mock(() => {}),
    setAutoResize: mock(() => {}),
  }
}

function createMockWindow(opts?: { width?: number; height?: number; minWidth?: number; minHeight?: number }) {
  const listeners: Record<string, Function[]> = {}
  const webContents = createMockWebContents()
  let contentWidth = opts?.width ?? 1200
  let contentHeight = opts?.height ?? 900
  const minWidth = opts?.minWidth ?? 0
  const minHeight = opts?.minHeight ?? 0

  const win = {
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
      for (const cb of listeners[event] || []) cb(...args)
    },
    isDestroyed: mock(() => false),
    isMinimized: mock(() => false),
    restore: mock(() => {}),
    show: mock(() => {}),
    showInactive: mock(() => {}),
    setWindowButtonVisibility: mock((_visible: boolean) => {}),
    hide: mock(() => {
      win._emit('hide')
    }),
    focus: mock(() => {}),
    destroy: mock(() => {
      win._emit('closed')
    }),
    setBrowserView: mock((_view: any) => {}),
    addBrowserView: mock((_view: any) => {}),
    setTopBrowserView: mock((_view: any) => {}),
    getContentSize: mock(() => [contentWidth, contentHeight]),
    setContentSize: mock((width: number, height: number) => {
      contentWidth = Math.max(minWidth, Math.floor(width))
      contentHeight = Math.max(minHeight, Math.floor(height))
    }),
    loadURL: mock(async (_url: string) => {}),
  }
  createdWindows.push(win)
  return win
}

mock.module('electron', () => ({
  dialog: { showMessageBox: mock(async () => ({ response: 0 })) },
  app: {
    getPath: mock((name: string) => name === 'downloads' ? '/tmp/mock-downloads' : `/tmp/mock-${name}`),
  },
  BrowserWindow: class MockBrowserWindow {
    webContents: any
    constructor(opts?: any) {
      const win = createMockWindow(opts)
      this.webContents = win.webContents
      Object.assign(this, win)
    }
  },
  BrowserView: class MockBrowserView {
    webContents: any
    constructor(_opts?: any) {
      const view = createMockBrowserView()
      createdViews.push(view)
      this.webContents = view.webContents
      Object.assign(this, view)
    }
  },
  ipcMain: {
    handle: mockIpcMainHandle,
    on: mock(() => {}),
    removeListener: mock(() => {}),
  },
  Menu: {
    buildFromTemplate: mock(() => ({
      popup: mock(() => {}),
    })),
  },
  nativeTheme: {
    shouldUseDarkColors: false,
  },
  shell: {
    openExternal: mockShellOpenExternal,
  },
  webContents: {
    fromId: mock(() => undefined),
  },
  session: {
    fromPartition: mock((partition: string) => ({
      setPermissionCheckHandler: mock(() => {}),
      setPermissionRequestHandler: mock(() => {}),
      clearStorageData: mock(async () => {
        clearStorageDataCalls.count++
        clearStorageDataCalls.byPartition[partition] = (clearStorageDataCalls.byPartition[partition] ?? 0) + 1
      }),
      webRequest: {
        onBeforeRequest: mock((_cb: any) => {}),
        onCompleted: mock((_cb: any) => {}),
        onErrorOccurred: mock((_cb: any) => {}),
      },
      on: (event: string, cb: any) => {
        if (event === 'will-download') willDownloadHandlers.push(cb)
      },
    })),
  },
}))

mock.module('../logger', () => {
  const stubLog = {
    info: captureMainLog,
    error: captureMainLog,
    warn: captureMainLog,
    debug: captureMainLog,
  }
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
    getAccessibilitySnapshot = mock(async () => ({
      url: 'https://example.com',
      title: 'Example',
      nodes: [],
    }))
    clickElement = mock(async () => ({
      ref: '@e1',
      box: { x: 0, y: 0, width: 10, height: 10 },
      clickPoint: { x: 5, y: 5 },
    }))
    fillElement = mock(async () => ({
      ref: '@e1',
      box: { x: 0, y: 0, width: 10, height: 10 },
      clickPoint: { x: 5, y: 5 },
    }))
    selectOption = mock(async () => ({
      ref: '@e1',
      box: { x: 0, y: 0, width: 10, height: 10 },
      clickPoint: { x: 5, y: 5 },
    }))
    renderTemporaryOverlay = mock(async () => {})
    clearTemporaryOverlay = mock(async () => {})
    getViewportMetrics = mock(async () => ({ width: 1200, height: 900, dpr: 2, scrollX: 0, scrollY: 0 }))
    getElementGeometry = mock(async () => ({
      ref: '@e1',
      box: { x: 0, y: 0, width: 10, height: 10 },
      clickPoint: { x: 5, y: 5 },
    }))
    getElementGeometryBySelector = mock(async () => ({
      ref: 'selector:div.card',
      box: { x: 5, y: 5, width: 20, height: 20 },
      clickPoint: { x: 15, y: 15 },
    }))
    evaluateExpression = mock(async (_expression: string) => null)
  },
}))

const { BrowserPaneManager } = await import('../browser-pane-manager')

describe('BrowserPaneManager', () => {
  let manager: InstanceType<typeof BrowserPaneManager>

  beforeEach(() => {
    createdWindows.length = 0
    toolbarLoadFailuresRemaining = 0
    mainLogEntries.length = 0
    mockShellOpenExternal.mockClear()
    mockIpcMainHandle.mockClear()
    manager = new BrowserPaneManager()
  })

  it('creates and lists instances', () => {
    const id = manager.createInstance('test-1')
    const list = manager.listInstances()
    expect(id).toBe('test-1')
    expect(list).toHaveLength(1)
    expect(list[0].id).toBe('test-1')
    expect(list[0].agentControlActive).toBe(false)
  })

  it('is idempotent when explicit ID already exists', () => {
    const first = manager.createInstance('same-id')
    const second = manager.createInstance('same-id')
    expect(first).toBe('same-id')
    expect(second).toBe('same-id')
    expect(manager.listInstances()).toHaveLength(1)
  })

  it('allows http(s) popups with shared browser partition', () => {
    manager.createInstance('popup-allow')
    const instance = (manager as any).instances.get('popup-allow')
    const openHandler = instance.pageView.webContents.setWindowOpenHandler.mock.calls[0][0]

    const result = openHandler({
      url: 'https://accounts.google.com/o/oauth2/v2/auth',
      disposition: 'new-popup',
      frameName: 'oauth-popup',
    })

    expect(result.action).toBe('allow')
    expect(result.overrideBrowserWindowOptions?.webPreferences?.partition).toBe('persist:browser-pane')
    expect(result.overrideBrowserWindowOptions?.webPreferences?.nodeIntegration).toBe(false)
    expect(result.overrideBrowserWindowOptions?.webPreferences?.contextIsolation).toBe(true)
  })

  it('denies app deep-link popups and forwards to deep-link handler', async () => {
    manager.createInstance('popup-deeplink')
    const instance = (manager as any).instances.get('popup-deeplink')
    const openHandler = instance.pageView.webContents.setWindowOpenHandler.mock.calls[0][0]

    const result = openHandler({
      url: 'poloai://settings',
      disposition: 'new-popup',
      frameName: '',
    })

    expect(result).toEqual({ action: 'deny' })
    await Bun.sleep(0)
    expect(mockShellOpenExternal).toHaveBeenCalledWith('poloai://settings')
  })

  it('redacts join tokens from window.open, popup, and will-navigate logs', async () => {
    const joinToken = 'browser-pane-join-token-abcdefghijklmnopqrstuvwxyz'
    const joinUrl = `poloai://join/${joinToken}`
    manager.createInstance('popup-secret')
    const instance = (manager as any).instances.get('popup-secret')
    const pageWebContents = instance.pageView.webContents
    const openHandler = pageWebContents.setWindowOpenHandler.mock.calls[0][0]

    expect(openHandler({
      url: joinUrl,
      disposition: 'new-popup',
      frameName: 'join-popup',
    })).toEqual({ action: 'deny' })

    const popupWindow = createMockWindow({ width: 520, height: 720 })
    pageWebContents._emit('did-create-window', popupWindow, { url: joinUrl })

    const preventDefault = mock(() => {})
    const willNavigate = pageWebContents._listeners['will-navigate'][0]
    willNavigate({ preventDefault }, joinUrl)
    await Bun.sleep(0)

    expect(preventDefault).toHaveBeenCalledTimes(1)
    const serializedLogs = JSON.stringify(mainLogEntries)
    expect(serializedLogs).not.toContain(joinToken)
    expect(serializedLogs).not.toContain(joinUrl)
    expect(serializedLogs).toContain('"routeType":"join"')
    expect(serializedLogs).toMatch(/"fingerprint":"[a-f0-9]{12}"/)
  })

  it('destroys child popups when parent instance is destroyed', () => {
    manager.createInstance('popup-parent')
    const instance = (manager as any).instances.get('popup-parent')

    const popupWindow = createMockWindow({ width: 520, height: 720 })
    instance.pageView.webContents._emit('did-create-window', popupWindow, { url: 'https://accounts.google.com/signin' })

    expect((manager as any).popupWindowsByParentInstanceId.get('popup-parent')?.size).toBe(1)

    manager.destroyInstance('popup-parent')

    expect(popupWindow.destroy).toHaveBeenCalledTimes(1)
    expect((manager as any).popupWindowsByParentInstanceId.has('popup-parent')).toBe(false)
  })

  it('destroys instances', () => {
    manager.createInstance('d1')
    manager.destroyInstance('d1')
    expect(manager.listInstances()).toHaveLength(0)
  })

  // product-closure U11: the renderer toast is driven by exactly one UI
  // event per finished download — completed / failed; a user-cancelled
  // download stays silent. The automation wait consumers read getDownloads.
  describe('download UI events (U11)', () => {
    function driveDownload(state: 'completed' | 'cancelled' | 'interrupted'): any[] {
      const events: any[] = []
      manager.onDownloadEvent((event) => events.push(event))
      manager.createInstance('dl-inst')
      expect(createdViews.length).toBeGreaterThan(0)

      const doneCallbacks: Array<(...args: any[]) => void> = []
      const item = {
        getFilename: () => 'report.pdf',
        getURL: () => 'https://example.com/report.pdf',
        getMimeType: () => 'application/pdf',
        getReceivedBytes: () => 100,
        getTotalBytes: () => 200,
        getSavePath: () => '/tmp/mock-downloads/report.pdf',
        setSavePath: mock(() => {}),
        on: mock((_e: string, _cb: any) => {}),
        once: (event: string, cb: (...args: any[]) => void) => {
          if (event === 'done') doneCallbacks.push(cb)
        },
        removeListener: mock(() => {}),
      }
      for (const handler of [...willDownloadHandlers]) {
        // The manager matches by pageView webContents id; the toolbar/window
        // webContents have different ids and are ignored by the manager, so
        // probing every recent view is safe (only the pageView lands).
        for (const candidate of createdViews.slice(-4)) {
          handler({}, item, candidate.webContents)
        }
      }
      for (const done of doneCallbacks) done({}, state)
      return events
    }

    it('completed → one completed event with savePath and ownership', () => {
      const events = driveDownload('completed')
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        instanceId: 'dl-inst',
        filename: 'report.pdf',
        savePath: '/tmp/mock-downloads/report.pdf',
        state: 'completed',
        ownerType: 'manual',
      })
    })

    it('interrupted → one failed event', () => {
      const events = driveDownload('interrupted')
      expect(events).toHaveLength(1)
      expect(events[0].state).toBe('failed')
    })

    it('cancelled → silent (no event)', () => {
      const events = driveDownload('cancelled')
      expect(events).toHaveLength(0)
    })
  })

  // product-closure U12: logout teardown — destroying every instance AND
  // clearing the shared partition's storage data are two distinct effects;
  // both are required, and plain destroyAll must stay storage-preserving.
  describe('destroyAllAndClearStorage (U12 logout teardown)', () => {
    it('destroys every instance and clears the browser partition AND the file-tab partition storage once each (U8: logout clears both)', async () => {
      manager.createInstance('u12-a')
      manager.createInstance('u12-b')
      clearStorageDataCalls.count = 0
      clearStorageDataCalls.byPartition = {}

      await manager.destroyAllAndClearStorage()

      expect(manager.listInstances()).toHaveLength(0)
      // POO-265 U8 (Plan decision F 会话级安装): the browser-file-tab
      // partition is cleared together with persist:browser-pane — two
      // partitions, exactly one clear each.
      expect(clearStorageDataCalls.count).toBe(2)
      expect(clearStorageDataCalls.byPartition['persist:browser-pane']).toBe(1)
      expect(clearStorageDataCalls.byPartition['browser-file-tab']).toBe(1)
    })

    it('plain destroyAll does NOT clear partition storage', async () => {
      manager.createInstance('u12-keep')
      clearStorageDataCalls.count = 0

      manager.destroyAll()

      expect(manager.listInstances()).toHaveLength(0)
      expect(clearStorageDataCalls.count).toBe(0)
    })

    it('still destroys instances when the storage clear rejects, and rethrows', async () => {
      manager.createInstance('u12-fail')
      clearStorageDataCalls.count = 0
      // Simulate a partition-level failure after the instances are destroyed.
      const originalFromPartition = (await import('electron')).session.fromPartition as unknown as { mockImplementation: (fn: () => unknown) => void }
      originalFromPartition.mockImplementation(() => ({
        setPermissionCheckHandler: () => {},
        setPermissionRequestHandler: () => {},
        clearStorageData: async () => {
          clearStorageDataCalls.count++
          throw new Error('partition busy')
        },
        webRequest: {
          onBeforeRequest: () => {},
          onCompleted: () => {},
          onErrorOccurred: () => {},
        },
        on: () => {},
      }))

      try {
        await expect(manager.destroyAllAndClearStorage()).rejects.toThrow('partition busy')
        expect(manager.listInstances()).toHaveLength(0)
        expect(clearStorageDataCalls.count).toBe(1)
      } finally {
        // Restore the shared factory mock for the remaining tests.
        originalFromPartition.mockImplementation(() => ({
          setPermissionCheckHandler: mock(() => {}),
          setPermissionRequestHandler: mock(() => {}),
          clearStorageData: mock(async () => {
            clearStorageDataCalls.count++
          }),
          webRequest: {
            onBeforeRequest: mock((_cb: any) => {}),
            onCompleted: mock((_cb: any) => {}),
            onErrorOccurred: mock((_cb: any) => {}),
          },
          on: mock((_event: string, _cb: any) => {}),
        }))
      }
    })
  })

  it('destroys instance via toolbar destroy IPC handler', async () => {
    manager.createInstance('d-ipc-destroy')
    manager.registerToolbarIpc()

    const destroyRegistration = (
      mockIpcMainHandle.mock.calls as unknown as Array<[
        string,
        (_event: unknown, instanceId: string) => Promise<void>,
      ]>
    ).find(([channel]) => channel === 'browser-toolbar:destroy')

    expect(destroyRegistration).toBeTruthy()
    if (!destroyRegistration) throw new Error('Expected browser-toolbar:destroy IPC registration')

    const [, destroyHandler] = destroyRegistration
    await destroyHandler({}, 'd-ipc-destroy')

    expect(manager.listInstances()).toHaveLength(0)
  })

  it('emits removed callback exactly once when destroy triggers closed', () => {
    const removed: string[] = []
    manager.onRemoved((id) => removed.push(id))

    manager.createInstance('d-removed-once')
    manager.destroyInstance('d-removed-once')

    expect(removed).toEqual(['d-removed-once'])
    expect(manager.listInstances()).toHaveLength(0)
  })

  it('ignores late state events after instance was removed', () => {
    const states: string[] = []
    manager.onStateChange((info) => states.push(info.id))

    manager.createInstance('d-late-state')
    const instance = (manager as any).instances.get('d-late-state')
    states.length = 0

    manager.destroyInstance('d-late-state')
    const countAfterDestroy = states.length

    instance.window._emit('hide')
    instance.window._emit('show')

    expect(states.length).toBe(countAfterDestroy)
  })

  it('binds and unbinds sessions', () => {
    manager.createInstance('b1')
    manager.bindSession('b1', 'session-abc')
    expect(manager.listInstances()[0].boundSessionId).toBe('session-abc')
    expect(manager.listInstances()[0].ownerType).toBe('session')

    manager.unbindSession('b1')
    expect(manager.listInstances()[0].boundSessionId).toBeNull()
    expect(manager.listInstances()[0].ownerType).toBe('manual')
  })

  it('createForSession returns canonical bound instance', () => {
    const id1 = manager.createForSession('sess-1')
    const id2 = manager.createForSession('sess-1')
    const info = manager.listInstances()[0]

    expect(id1).toBe(id2)
    expect(info.ownerType).toBe('session')
    expect(info.ownerSessionId).toBe('sess-1')
    expect(manager.listInstances()).toHaveLength(1)
  })

  it('getOrCreateForSession reuses existing instance', () => {
    const id1 = manager.getOrCreateForSession('sess-1')
    const id2 = manager.getOrCreateForSession('sess-1')
    expect(id1).toBe(id2)
    expect(manager.listInstances()).toHaveLength(1)
  })

  it('local AI getOrCreateForSession never adopts a manual page or its ownership', () => {
    manager.createInstance('manual-private', { workspaceId: 'ws-a' })
    const manual = manager.getInstance('manual-private')!
    manual.currentUrl = 'https://example.com/private-draft'
    const id = manager.getOrCreateForSession('ai-session', { workspaceId: 'ws-a' })
    expect(id).not.toBe('manual-private')
    expect(manager.getInstance('manual-private')).toBe(manual)
    expect(manual.ownerType).toBe('manual')
    expect(manual.boundSessionId).toBeNull()
    expect(manual.currentUrl).toBe('https://example.com/private-draft')
  })
  it('cancelling explicit close during AI control preserves the same browser', async () => {
    const id = manager.createForSession('ai-close')
    manager.setAgentControl('ai-close', { displayName: 'Browser' })
    const original = manager.getInstance(id)
    expect(await manager.requestDestroy(id)).toBe(false)
    expect(manager.getInstance(id)).toBe(original)
  })
  it('createForSession reuses an unbound manual window before creating new', () => {
    manager.createInstance('manual-1')

    const id = manager.createForSession('sess-reuse', { allowReuseManual: true })

    expect(id).toBe('manual-1')
    const info = manager.listInstances()[0]
    expect(info.ownerType).toBe('session')
    expect(info.ownerSessionId).toBe('sess-reuse')
    expect(info.boundSessionId).toBe('sess-reuse')
    expect(manager.listInstances()).toHaveLength(1)
  })

  describe('workspaceId stamping', () => {
    it('createForSession with workspaceId stamps the field on a new instance', () => {
      const id = manager.createForSession('sess-ws', { workspaceId: 'ws-alpha' })
      const info = manager.listInstances().find((i) => i.id === id)
      expect(info?.workspaceId).toBe('ws-alpha')
    })

    it('createForSession without workspaceId defaults to null', () => {
      const id = manager.createForSession('sess-plain')
      const info = manager.listInstances().find((i) => i.id === id)
      expect(info?.workspaceId).toBeNull()
    })

    it('manual createInstance with no options leaves workspaceId null (unbound window)', () => {
      manager.createInstance('manual-ws')
      const info = manager.listInstances().find((i) => i.id === 'manual-ws')
      expect(info?.workspaceId).toBeNull()
    })

    it('manual createInstance accepts workspaceId option (TopBar manual open)', () => {
      // The browser-pane CREATE handler passes ctx.workspaceId so TopBar-
      // opened windows stay scoped to the workspace the user clicked from,
      // rather than being broadcast to every workspace.
      manager.createInstance('manual-scoped', { workspaceId: 'ws-toolbar' })
      const info = manager.listInstances().find((i) => i.id === 'manual-scoped')
      expect(info?.workspaceId).toBe('ws-toolbar')
    })

    it('reusing an unbound manual window adopts the new binder workspace', () => {
      manager.createInstance('manual-reuse')
      expect(manager.listInstances().find((i) => i.id === 'manual-reuse')?.workspaceId).toBeNull()

      const id = manager.createForSession('sess-reuse-ws', { workspaceId: 'ws-beta', allowReuseManual: true })
      expect(id).toBe('manual-reuse')

      const info = manager.listInstances().find((i) => i.id === 'manual-reuse')
      expect(info?.workspaceId).toBe('ws-beta')
      expect(info?.ownerSessionId).toBe('sess-reuse-ws')
    })

    it('bindSession with workspaceId overwrites the instance workspaceId', () => {
      manager.createInstance('bind-ws')
      manager.bindSession('bind-ws', 'sess-bound', { workspaceId: 'ws-gamma' })
      const info = manager.listInstances().find((i) => i.id === 'bind-ws')
      expect(info?.workspaceId).toBe('ws-gamma')
      expect(info?.boundSessionId).toBe('sess-bound')
    })

    it('setAgentControl backfills workspaceId when previously null', () => {
      // Legacy path: instance was created without a workspace, then the overlay
      // path supplies it. Backfill should stamp it.
      manager.createInstance('legacy-overlay')
      manager.bindSession('legacy-overlay', 'sess-legacy')
      manager.setAgentControl('sess-legacy', { displayName: 'browser_navigate' }, { workspaceId: 'ws-delta' })

      const info = manager.listInstances().find((i) => i.id === 'legacy-overlay')
      expect(info?.workspaceId).toBe('ws-delta')
    })

    it('toInfo emits workspaceId on the DTO', () => {
      manager.createForSession('sess-dto', { workspaceId: 'ws-epsilon' })
      const dto = manager.listInstances().find((i) => i.ownerSessionId === 'sess-dto')
      expect(dto).toBeDefined()
      expect(dto).toHaveProperty('workspaceId', 'ws-epsilon')
    })

    describe('cross-workspace reuse', () => {
      it('does NOT reuse an unbound session window from another workspace', () => {
        // Session in workspace A opens a window, then its turn ends — the
        // unbind path sets ownerType='manual' and clears boundSessionId, but
        // workspaceId stays = A. A session in workspace B asking for a window
        // must NOT pick it up; that would "move" the window across workspaces.
        const wsA = manager.createForSession('sess-a', { workspaceId: 'ws-a' })
        manager.unbindAllForSession('sess-a')

        // Sanity: instance is now unbound + manual but retains workspaceId=A.
        const after = manager.listInstances().find((i) => i.id === wsA)
        expect(after?.boundSessionId).toBeNull()
        expect(after?.ownerType).toBe('manual')
        expect(after?.workspaceId).toBe('ws-a')

        const wsB = manager.createForSession('sess-b', { workspaceId: 'ws-b' })
        expect(wsB).not.toBe(wsA)
        expect(manager.listInstances()).toHaveLength(2)

        // Workspace-A's window still belongs to A.
        const stillA = manager.listInstances().find((i) => i.id === wsA)
        expect(stillA?.workspaceId).toBe('ws-a')
      })

      it('DOES reuse an unbound window within the same workspace (next-turn case)', () => {
        // The legitimate same-workspace reuse, on the LEGACY chain (decision
        // M): a session ends a turn and leaves its legacy manual window
        // behind; the same workspace's next session may grab it. Since the
        // U2 gate removal, `createForSession` itself no longer produces
        // legacy windows — assistant AREA tabs are per-session and are never
        // adopted across sessions (see the agent-tab suite's「another session
        // is never adopted」) — so the premise is built through the manual
        // chain that still exists.
        const original = manager.createInstance('legacy-a', { workspaceId: 'ws-a' })
        manager.bindSession(original, 'sess-a1', { workspaceId: 'ws-a' })
        manager.unbindAllForSession('sess-a1')

        const reused = manager.createForSession('sess-a2', { workspaceId: 'ws-a', allowReuseManual: true })
        expect(reused).toBe(original)
        expect(manager.listInstances()).toHaveLength(1)
      })

      it('lets any workspace adopt a truly unbound (workspaceId=null) manual window', () => {
        manager.createInstance('manual-anyworkspace')
        expect(manager.listInstances().find((i) => i.id === 'manual-anyworkspace')?.workspaceId).toBeNull()

        const adopted = manager.createForSession('sess-c', { workspaceId: 'ws-c', allowReuseManual: true })
        expect(adopted).toBe('manual-anyworkspace')
        expect(manager.listInstances().find((i) => i.id === 'manual-anyworkspace')?.workspaceId).toBe('ws-c')
      })

      it('does NOT reuse a workspaceId=null unbound window when allowReuseManual=false', () => {
        // Remote-bridge dispatcher path: every lifecycle call passes
        // allowReuseManual=false so a stale window from before workspace
        // stamping (workspaceId=null) cannot get hijacked by a remote agent
        // for an unrelated workspace.
        manager.createInstance('legacy-unstamped')
        expect(manager.listInstances().find((i) => i.id === 'legacy-unstamped')?.workspaceId).toBeNull()

        const fresh = manager.createForSession('sess-d', {
          workspaceId: 'ws-d',
          allowReuseManual: false,
        })
        expect(fresh).not.toBe('legacy-unstamped')
        // Legacy window is left untouched.
        expect(manager.listInstances().find((i) => i.id === 'legacy-unstamped')?.workspaceId).toBeNull()
        // A new instance was created for the remote session.
        expect(manager.listInstances().find((i) => i.id === fresh)?.ownerSessionId).toBe('sess-d')
      })
    })
  })

  it('waits for initial page setup before dispatching the first requested URL', async () => {
    let ready!: () => void
    const initial = new Promise<void>(resolve => { ready = resolve })
    ;(manager as any).loadEmptyStatePage = () => initial
    const id = manager.createInstance('startup-race')
    const page = manager.getInstance(id)!.pageView.webContents as any
    const target = 'https://example.com/requested'
    const navigation = manager.navigate(id, target)
    await Promise.resolve()
    expect(page.loadURL.mock.calls.some((args: any[]) => args[0] === target)).toBe(false)
    ready()
    await navigation
    expect(page.loadURL.mock.calls.at(-1)[0]).toBe(target)
  })

  it('navigate normalizes hostnames to https', async () => {
    manager.createInstance('nav-1')
    await manager.navigate('nav-1', 'example.com')
    const instance = (manager as any).instances.get('nav-1')
    expect(instance.pageView.webContents.loadURL).toHaveBeenCalledWith('https://example.com')
  })

  it('navigate treats plain text as search query', async () => {
    manager.createInstance('nav-2')
    await manager.navigate('nav-2', 'polo ai browser tools')
    const instance = (manager as any).instances.get('nav-2')
    expect(instance.pageView.webContents.loadURL).toHaveBeenCalledWith(
      'https://duckduckgo.com/?q=polo%20ai%20browser%20tools'
    )
  })

  it('clears navigation timeout timer on success', async () => {
    manager.createInstance('nav-timeout')

    const originalClearTimeout = globalThis.clearTimeout
    const clearTimeoutSpy = mock((handle: Parameters<typeof clearTimeout>[0]) => originalClearTimeout(handle))
    ;(globalThis as any).clearTimeout = clearTimeoutSpy

    try {
      await manager.navigate('nav-timeout', 'https://example.com')
      expect(clearTimeoutSpy.mock.calls.length).toBeGreaterThan(0)
    } finally {
      ;(globalThis as any).clearTimeout = originalClearTimeout
    }
  })

  // POO-267: the API entry refuses non-web schemes before any loadURL — the
  // engine would load file:// URLs happily and will-navigate never fires for
  // API-initiated loads.
  it('rejects file:// navigation with BrowserNavigationBlockedError before loadURL', async () => {
    manager.createInstance('nav-blocked')
    const instance = (manager as any).instances.get('nav-blocked')
    const page = instance.pageView.webContents as any
    const urlBefore = instance.currentUrl
    const titleBefore = instance.title
    const callsBefore = page.loadURL.mock.calls.length

    let caught: unknown
    try {
      await manager.navigate('nav-blocked', 'file:///etc/hosts')
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(BrowserNavigationBlockedError)
    expect((caught as BrowserNavigationBlockedError).protocol).toBe('file:')
    expect((caught as Error).message.startsWith(BROWSER_NAVIGATE_BLOCKED_TAG)).toBe(true)

    // Nothing was loaded and no state changed.
    expect(page.loadURL.mock.calls.length).toBe(callsBefore)
    expect(instance.currentUrl).toBe(urlBefore)
    expect(instance.title).toBe(titleBefore)

    // The warn log carries the instance id and the protocol only — never the
    // raw address.
    const serializedLogs = JSON.stringify(mainLogEntries)
    expect(serializedLogs).toContain('blocked navigation id=nav-blocked protocol=file:')
    expect(serializedLogs).not.toContain('/etc/hosts')
  })

  it('still routes http(s), about:, and deep links through loadURL', async () => {
    manager.createInstance('nav-pass')
    const page = (manager as any).instances.get('nav-pass').pageView.webContents as any

    await manager.navigate('nav-pass', 'https://example.com/x')
    await manager.navigate('nav-pass', 'http://example.com/y')
    await manager.navigate('nav-pass', 'about:blank')
    // Deep-link input reaches loadURL verbatim: API-initiated loads do not
    // fire the pageWc will-navigate listener, so this pass-through is the
    // same behavior as before POO-267.
    await manager.navigate('nav-pass', 'poloai://settings')

    const urls = page.loadURL.mock.calls.map((args: any[]) => args[0])
    expect(urls).toContain('https://example.com/x')
    expect(urls).toContain('http://example.com/y')
    expect(urls).toContain('about:blank')
    expect(urls).toContain('poloai://settings')
  })

  it('authorized navigate to file:// rejects as BrowserActionNotDispatched carrying the block reason', async () => {
    manager.createInstance('auth-nav-1')
    const instance = (manager as any).instances.get('auth-nav-1')
    const page = instance.pageView.webContents as any

    // Minimal CDP stub: inspectAction echoes the authorized facts (digest
    // match), the guard just dispatches. Only these three members are touched
    // on the navigate path.
    const coreFacts = {
      documentId: 'doc:1',
      url: 'https://example.com/',
      frameUrl: 'https://example.com/',
      connected: true,
      tag: 'body',
      role: '',
      name: '',
      href: '',
      inputType: '',
      formText: '',
      fields: {},
      hasInlineMutation: false,
      zoomFactor: 1,
    }
    ;(instance as any).cdp = {
      inspectAction: mock(async () => coreFacts),
      withActionGuard: mock((_check: unknown, dispatch: () => Promise<unknown>) => dispatch()),
      beforeActionInput: mock(async () => {}),
    }
    const facts = { ...coreFacts, browserId: 'auth-nav-1' }
    const callsBefore = page.loadURL.mock.calls.length

    let caught: unknown
    try {
      await manager.executeAuthorizedAction(
        'auth-nav-1',
        ['navigate', 'file:///etc/hosts'],
        facts,
        'navigate',
        ['file:///etc/hosts'],
        'a'.repeat(36), // matches the /^[a-f0-9-]{36}$/ handle check
        Date.now() + 60_000,
      )
    } catch (error) {
      caught = error
    }

    // executeAuthorizedAction maps the block to BrowserActionNotDispatched
    // (with the [BROWSER_PRE_DISPATCH] prefix) so perform's catch preserves
    // the real reason instead of replacing it with "outcome is unverified".
    expect(caught).toBeInstanceOf(BrowserActionNotDispatched)
    expect((caught as Error).message).toContain('[BROWSER_PRE_DISPATCH]')
    expect((caught as Error).message).toContain(BROWSER_NAVIGATE_BLOCKED_TAG)
    expect((caught as Error).message).toContain('"file:"')
    expect(page.loadURL.mock.calls.length).toBe(callsBefore)
  })

  // POO-400 U3 (EXT-11): drag joined the authorized native dispatch mapping —
  // before this card the mapping lacked drag/upload and any authorized call
  // died with "Browser command binding changed".
  it('authorized drag dispatches through the native drag method', async () => {
    manager.createInstance('auth-drag-1')
    const instance = (manager as any).instances.get('auth-drag-1')

    const coreFacts = {
      documentId: 'doc:1',
      url: 'https://example.com/',
      frameUrl: 'https://example.com/',
      connected: true,
      tag: 'div',
      role: '',
      name: '',
      href: '',
      inputType: '',
      formText: '',
      fields: {},
      hasInlineMutation: false,
      zoomFactor: 1,
    }
    ;(instance as any).cdp = {
      inspectAction: mock(async () => coreFacts),
      withActionGuard: mock((_check: unknown, dispatch: () => Promise<unknown>) => dispatch()),
      // review G1: the drag branch now re-checks like every other mapped
      // method; the real CDP no-ops when no guard store is active, mirror that.
      beforeActionInput: mock(async () => {}),
      drag: mock(async () => {}),
    }
    const facts = { ...coreFacts, browserId: 'auth-drag-1' }

    await manager.executeAuthorizedAction(
      'auth-drag-1',
      ['drag', '100', '200', '300', '400'],
      facts,
      'drag',
      [100, 200, 300, 400],
      'b'.repeat(36),
      Date.now() + 60_000,
    )

    expect((instance.cdp.drag as any).mock.calls.length).toBe(1)
    expect((instance.cdp.drag as any).mock.calls[0]).toEqual([100, 200, 300, 400])
    expect(instance.lastAction).toMatchObject({ tool: 'browser_drag', status: 'succeeded' })
  })

  // POO-400 U3 (EXT-11): the authorized upload runs uploadFile's exact shared
  // validation (workspace whitelist + sensitive-file refusal) before touching
  // the page.
  it('authorized upload validates paths through the shared whitelist before dispatch', async () => {
    // validateFilePath compares the file's REAL path against the RAW allowed
    // dirs (home ∪ tmpdir) — on macOS tmpdir() is /var/... while its real
    // path is /private/var/..., so an os.tmpdir() fixture would be (correctly,
    // per the existing shared semantics) denied. Use a homedir fixture, which
    // is the path class production uploads actually whitelist.
    const dir = mkdtempSync(join(homedir(), 'poo400-upload-'))
    try {
    const file = join(dir, 'report.txt')
    writeFileSync(file, 'x')
    const realFile = realpathSync(file)

    manager.createInstance('auth-upload-1')
    const instance = (manager as any).instances.get('auth-upload-1')
    const coreFacts = {
      documentId: 'doc:1',
      url: 'https://example.com/',
      frameUrl: 'https://example.com/',
      connected: true,
      tag: 'input',
      role: '',
      name: '',
      href: '',
      inputType: 'file',
      formText: '',
      fields: {},
      hasInlineMutation: false,
      zoomFactor: 1,
    }
    ;(instance as any).cdp = {
      inspectAction: mock(async () => coreFacts),
      withActionGuard: mock((_check: unknown, dispatch: () => Promise<unknown>) => dispatch()),
      // review G1: upload re-checks after path validation; no-op without a
      // guard store, like the real CDP.
      beforeActionInput: mock(async () => {}),
      setFileInputFiles: mock(async () => ({
        ref: '@e3',
        box: { x: 0, y: 0, width: 10, height: 10 },
        clickPoint: { x: 5, y: 5 },
      })),
    }
    const facts = { ...coreFacts, browserId: 'auth-upload-1' }

    await manager.executeAuthorizedAction(
      'auth-upload-1',
      ['upload', '@e3', realFile],
      facts,
      'upload',
      ['@e3', [realFile]],
      'c'.repeat(36),
      Date.now() + 60_000,
    )

    expect((instance.cdp.setFileInputFiles as any).mock.calls.length).toBe(1)
    // validateFilePath resolves symlinks — the page receives the real path.
    expect((instance.cdp.setFileInputFiles as any).mock.calls[0]).toEqual(['@e3', [realFile]])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // POO-400 U3 (risk R5): a path outside the allowed directories must be a
  // not-dispatched verdict. A plain Error here would fall into perform's
  // "dispatched; outcome unverified" fence and be audited as outcome_unverified
  // even though nothing reached the page.
  it('authorized upload outside allowed directories is refused as not dispatched', async () => {
    manager.createInstance('auth-upload-2')
    const instance = (manager as any).instances.get('auth-upload-2')
    const coreFacts = {
      documentId: 'doc:1',
      url: 'https://example.com/',
      frameUrl: 'https://example.com/',
      connected: true,
      tag: 'input',
      role: '',
      name: '',
      href: '',
      inputType: 'file',
      formText: '',
      fields: {},
      hasInlineMutation: false,
      zoomFactor: 1,
    }
    ;(instance as any).cdp = {
      inspectAction: mock(async () => coreFacts),
      withActionGuard: mock((_check: unknown, dispatch: () => Promise<unknown>) => dispatch()),
      setFileInputFiles: mock(async () => ({})),
    }
    const facts = { ...coreFacts, browserId: 'auth-upload-2' }
    const outside = '/opt/poo-400-outside/probe.txt'

    let caught: unknown
    try {
      await manager.executeAuthorizedAction(
        'auth-upload-2',
        ['upload', '@e3', outside],
        facts,
        'upload',
        ['@e3', [outside]],
        'd'.repeat(36),
        Date.now() + 60_000,
      )
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(BrowserActionNotDispatched)
    expect((caught as Error).message).toContain('[BROWSER_PRE_DISPATCH]')
    expect((caught as Error).message).toContain('outside allowed directories')
    // perform's outcome_unverified fence only triggers on errors whose text
    // says "dispatched; outcome" — this verdict must never carry it.
    expect(String(caught)).not.toContain('dispatched; outcome')
    expect(String(caught)).not.toContain('outcome_unverified')
    expect((instance.cdp.setFileInputFiles as any).mock.calls.length).toBe(0)
  })

  // POO-400 review G1: drag and upload used to dispatch page input WITHOUT
  // calling cdp.beforeActionInput(), so withActionGuard's digest / zoom /
  // revocation checks never ran for these two verbs (all ten other mapped
  // methods run them). The stub wires the guard the way the real
  // AsyncLocalStorage store does: the first beforeActionInput inside the
  // dispatch runs the rejecting check once, and NO input method may be
  // reached afterwards.
  const guardRejectionFacts = {
    documentId: 'doc:1',
    url: 'https://example.com/',
    frameUrl: 'https://example.com/',
    connected: true,
    tag: 'input',
    role: '',
    name: '',
    href: '',
    inputType: 'file',
    formText: '',
    fields: {},
    hasInlineMutation: false,
    zoomFactor: 1,
  }
  function stubRejectingGuard(instance: any, order: string[]) {
    let guardChecked = false
    const cdp: any = {
      inspectAction: mock(async () => guardRejectionFacts),
      withActionGuard: mock(async (_check: unknown, dispatch: () => Promise<unknown>) => {
        order.push('guard')
        // Mirrors BrowserCdp.beforeActionInput: run check+assertCurrent once.
        cdp.beforeActionInput = mock(async () => {
          if (guardChecked) return
          guardChecked = true
          order.push('recheck')
          throw new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Browser target changed; nothing was executed')
        })
        return dispatch()
      }),
    }
    ;(instance as any).cdp = cdp
    return cdp
  }

  it('authorized drag re-runs the guard before input and dispatches nothing when it rejects', async () => {
    manager.createInstance('auth-drag-2')
    const instance = (manager as any).instances.get('auth-drag-2')
    const order: string[] = []
    const cdp = stubRejectingGuard(instance, order)
    cdp.drag = mock(async () => {})
    const facts = { ...guardRejectionFacts, browserId: 'auth-drag-2' }

    let caught: unknown
    try {
      await manager.executeAuthorizedAction(
        'auth-drag-2',
        ['drag', '1', '2', '3', '4'],
        facts,
        'drag',
        [1, 2, 3, 4],
        'e'.repeat(36),
        Date.now() + 60_000,
      )
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(BrowserActionNotDispatched)
    expect((caught as Error).message).toContain('[BROWSER_PRE_DISPATCH]')
    // The re-check rejected BEFORE any page input: no drag, no side effect.
    expect(order).toEqual(['guard', 'recheck'])
    expect((cdp.drag as any).mock.calls.length).toBe(0)
  })

  it('authorized upload re-runs the guard after path validation and dispatches nothing when it rejects', async () => {
    // resolveUploadPaths runs BEFORE the re-check, so the fixture needs a
    // whitelisted (homedir) file to reach the guard rejection (see the
    // macOS /var vs /private/var note on the upload validation test above).
    const dir = mkdtempSync(join(homedir(), 'poo400-upload-'))
    try {
      const file = join(dir, 'report.txt')
      writeFileSync(file, 'x')
      const realFile = realpathSync(file)

      manager.createInstance('auth-upload-3')
      const instance = (manager as any).instances.get('auth-upload-3')
      const order: string[] = []
      const cdp = stubRejectingGuard(instance, order)
      cdp.setFileInputFiles = mock(async () => ({}))
      const facts = { ...guardRejectionFacts, browserId: 'auth-upload-3' }

      let caught: unknown
      try {
        await manager.executeAuthorizedAction(
          'auth-upload-3',
          ['upload', '@e3', realFile],
          facts,
          'upload',
          ['@e3', [realFile]],
          'f'.repeat(36),
          Date.now() + 60_000,
        )
      } catch (error) {
        caught = error
      }

      expect(caught).toBeInstanceOf(BrowserActionNotDispatched)
      expect((caught as Error).message).toContain('[BROWSER_PRE_DISPATCH]')
      expect(order).toEqual(['guard', 'recheck'])
      expect((cdp.setFileInputFiles as any).mock.calls.length).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // POO-400 U3 (risk R4): the remote capability channel forwards authorized
  // dispatches without inspecting the method — without this gate an authorized
  // upload would bypass the channel's uploadFile refusal.
  it('remote capability channel refuses an authorized upload before dispatch', async () => {
    const instanceId = manager.createForSession('remote:ws-cap:s-cap', { show: false, allowReuseManual: false, workspaceId: 'ws-cap' })

    let caught: unknown
    try {
      await (manager as any).dispatchCapability({
        v: 1,
        method: 'executeAuthorizedAction',
        workspaceId: 'ws-cap',
        sessionId: 's-cap',
        args: [
          instanceId,
          ['upload', '@e3', '/tmp/whatever.txt'],
          { browserId: instanceId, connected: true, url: 'https://example.com/', zoomFactor: 1, tag: 'input', role: '', name: '', href: '', inputType: 'file', formText: '', fields: {}, hasInlineMutation: false, documentId: '', frameUrl: '' },
          'upload',
          ['@e3', ['/tmp/whatever.txt']],
          'e'.repeat(36),
          Date.now() + 60_000,
        ],
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(BrowserActionNotDispatched)
    expect((caught as Error).message).toContain('[BROWSER_PRE_DISPATCH]')
    expect((caught as Error).message).toContain('remote agent')
    expect((caught as Error).message).toContain('nothing was executed')
  })

  it('focus brings the instance window to front', async () => {
    manager.createInstance('f1')
    manager.focus('f1')

    await Bun.sleep(0)
    const instance = (manager as any).instances.get('f1')

    expect(instance.window.show).toHaveBeenCalled()
    expect(instance.window.focus).toHaveBeenCalled()
  })

  it('dedupes repeated focus calls before ready-to-show', async () => {
    manager.createInstance('f2')

    manager.focus('f2')
    manager.focus('f2')
    manager.focus('f2')

    await Bun.sleep(0)
    const instance = (manager as any).instances.get('f2')

    expect(instance.window.show.mock.calls.length).toBe(1)
    expect(instance.window.focus.mock.calls.length).toBe(1)
  })

  it('cancels deferred pre-ready focus when hide happens first', () => {
    manager.createInstance('f-hide-race')

    manager.focus('f-hide-race')
    manager.hide('f-hide-race')

    const instance = (manager as any).instances.get('f-hide-race')
    const showCallsBeforeReady = instance.window.show.mock.calls.length
    const focusCallsBeforeReady = instance.window.focus.mock.calls.length

    instance.window._emit('ready-to-show')

    expect(instance.window.show.mock.calls.length).toBe(showCallsBeforeReady)
    expect(instance.window.focus.mock.calls.length).toBe(focusCallsBeforeReady)
  })

  it('user close hides window and keeps instance alive', () => {
    manager.createInstance('h1')
    const instance = (manager as any).instances.get('h1')

    const closeEvent = { preventDefault: mock(() => {}) }
    instance.window._emit('close', closeEvent)

    expect(closeEvent.preventDefault).toHaveBeenCalled()
    expect(instance.window.hide).toHaveBeenCalled()
    expect(manager.listInstances()).toHaveLength(1)
    expect(manager.listInstances()[0].isVisible).toBe(false)
  })

  it('does not intercept close when destroy is explicit', () => {
    manager.createInstance('h-explicit-destroy')
    const instance = (manager as any).instances.get('h-explicit-destroy')

    ;(manager as any).destroyingIds.add('h-explicit-destroy')

    const closeEvent = { preventDefault: mock(() => {}) }
    instance.window._emit('close', closeEvent)

    expect(closeEvent.preventDefault).not.toHaveBeenCalled()
    expect(instance.window.hide).not.toHaveBeenCalled()
  })

  it('still destroys instance when cleanup throws', () => {
    manager.createInstance('destroy-cleanup-throw')
    const instance = (manager as any).instances.get('destroy-cleanup-throw')

    ;(manager as any).updateNativeOverlayState = () => {
      throw new Error('mock overlay cleanup failure')
    }

    expect(() => manager.destroyInstance('destroy-cleanup-throw')).not.toThrow()
    expect(instance.window.destroy).toHaveBeenCalledTimes(1)
    expect(manager.listInstances()).toHaveLength(0)
  })

  it('emits removed callback when window closes', () => {
    const removed: string[] = []
    manager.onRemoved((id) => removed.push(id))
    manager.createInstance('r1')

    const instance = (manager as any).instances.get('r1')
    instance.window._emit('closed')

    expect(removed).toEqual(['r1'])
    expect(manager.listInstances()).toHaveLength(0)
  })

  it('retries toolbar load and recovers', async () => {
    toolbarLoadFailuresRemaining = 2
    manager.createInstance('retry-toolbar')

    const instance = (manager as any).instances.get('retry-toolbar')
    const toolbarWc = instance.toolbarView.webContents
    await waitFor(() => {
      const fileAttempts = toolbarWc.loadFile.mock.calls.length
      const toolbarUrlAttempts = toolbarWc.loadURL.mock.calls
        .filter((args: [string]) => args[0]?.includes('browser-toolbar.html')).length
      return fileAttempts + toolbarUrlAttempts >= 3
    }, 2500)
    const fileAttempts = toolbarWc.loadFile.mock.calls.length
    const toolbarUrlAttempts = toolbarWc.loadURL.mock.calls
      .filter((args: [string]) => args[0]?.includes('browser-toolbar.html')).length
    const totalAttempts = fileAttempts + toolbarUrlAttempts

    expect(totalAttempts).toBe(3)
    expect(toolbarWc.loadURL).not.toHaveBeenCalledWith(expect.stringContaining('data:text/html'))
  })

  it('loads toolbar fallback page after retry exhaustion', async () => {
    toolbarLoadFailuresRemaining = 20
    manager.createInstance('fallback-toolbar')

    await Bun.sleep(3200)

    const instance = (manager as any).instances.get('fallback-toolbar')
    const toolbarWc = instance.toolbarView.webContents
    const fileAttempts = toolbarWc.loadFile.mock.calls.length
    const toolbarUrlAttempts = toolbarWc.loadURL.mock.calls
      .filter((args: [string]) => args[0]?.includes('browser-toolbar.html')).length
    const totalAttempts = fileAttempts + toolbarUrlAttempts

    expect(totalAttempts).toBe(5)
    expect(toolbarWc.loadURL).toHaveBeenCalledWith(expect.stringContaining('data:text/html'))
  })

  it('captures and filters console entries', () => {
    manager.createInstance('console-1')
    const instance = (manager as any).instances.get('console-1')

    instance.pageView.webContents._emit('console-message', 2, 'warn message')
    instance.pageView.webContents._emit('console-message', 3, 'error message')

    const allEntries = manager.getConsoleLogs('console-1', { level: 'all', limit: 10 })
    expect(allEntries).toHaveLength(2)

    const warnEntries = manager.getConsoleLogs('console-1', { level: 'warn', limit: 10 })
    expect(warnEntries).toHaveLength(1)
    expect(warnEntries[0].message).toBe('warn message')
  })

  it('applies observer theme signal and skips regular console logging for it', () => {
    manager.createInstance('theme-signal')
    const instance = (manager as any).instances.get('theme-signal')
    instance.themeObserverToken = 'tok-1'

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-1:#123456')

    expect(manager.listInstances().find(i => i.id === 'theme-signal')?.themeColor).toBe('#123456')
    expect(manager.getConsoleLogs('theme-signal', { level: 'all', limit: 10 })).toHaveLength(0)
  })

  it('dedupes repeated observer theme signals', () => {
    manager.createInstance('theme-dedupe')
    const instance = (manager as any).instances.get('theme-dedupe')
    instance.themeObserverToken = 'tok-2'

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-2:#445566')
    const sendCallsAfterFirst = instance.window.webContents.send.mock.calls.length

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-2:#445566')
    const sendCallsAfterSecond = instance.window.webContents.send.mock.calls.length

    expect(sendCallsAfterSecond).toBe(sendCallsAfterFirst)
  })

  it('ignores observer theme signals from stale token', () => {
    manager.createInstance('theme-stale-token')
    const instance = (manager as any).instances.get('theme-stale-token')
    instance.themeObserverToken = 'tok-current'
    instance.themeColor = '#aaaaaa'

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-old:#bbccdd')

    expect(manager.listInstances().find(i => i.id === 'theme-stale-token')?.themeColor).toBe('#aaaaaa')
  })

  it('clears theme on explicit null sentinel signal', () => {
    manager.createInstance('theme-null')
    const instance = (manager as any).instances.get('theme-null')
    instance.themeObserverToken = 'tok-null'

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-null:#223344')
    expect(manager.listInstances().find(i => i.id === 'theme-null')?.themeColor).toBe('#223344')

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-null:__NULL__')
    expect(manager.listInstances().find(i => i.id === 'theme-null')?.themeColor).toBeNull()
  })

  it('replays toolbar state with theme color when window is shown', () => {
    manager.createInstance('theme-show-replay')
    const instance = (manager as any).instances.get('theme-show-replay')

    instance.currentUrl = 'https://example.com'
    instance.title = 'Example'
    instance.canGoBack = true
    instance.canGoForward = false
    instance.themeColor = '#123456'

    const sendsBeforeShow = instance.toolbarView.webContents.send.mock.calls.length
    instance.window._emit('show')

    const sendCallsAfterShow = instance.toolbarView.webContents.send.mock.calls.slice(sendsBeforeShow)
    expect(sendCallsAfterShow).toContainEqual([
      'browser-toolbar:state-update',
      {
        url: 'https://example.com',
        title: 'Example',
        isLoading: false,
        canGoBack: true,
        canGoForward: false,
        themeColor: '#123456',
      },
    ])
  })

  it('replays full toolbar state when toolbar renderer finishes loading', () => {
    toolbarLoadFailuresRemaining = 20
    manager.createInstance('toolbar-finish-load-replay')
    const instance = (manager as any).instances.get('toolbar-finish-load-replay')

    instance.currentUrl = 'https://polo.ai'
    instance.title = 'Polo AI'
    instance.isLoading = true
    instance.canGoBack = true
    instance.canGoForward = true
    instance.themeColor = '#654321'

    instance.toolbarView.webContents.getURL = mock(() => 'http://localhost:5173/browser-toolbar.html?instanceId=toolbar-finish-load-replay')

    const sendsBeforeFinishLoad = instance.toolbarView.webContents.send.mock.calls.length
    instance.toolbarView.webContents._emit('did-finish-load')

    const sendCallsAfterFinishLoad = instance.toolbarView.webContents.send.mock.calls.slice(sendsBeforeFinishLoad)
    expect(sendCallsAfterFinishLoad).toContainEqual([
      'browser-toolbar:state-update',
      {
        url: 'https://polo.ai',
        title: 'Polo AI',
        isLoading: true,
        canGoBack: true,
        canGoForward: true,
        themeColor: '#654321',
      },
    ])
  })

  it('does not mark toolbar ready for about:blank did-finish-load', () => {
    toolbarLoadFailuresRemaining = 20
    manager.createInstance('toolbar-ignore-about-blank')
    const instance = (manager as any).instances.get('toolbar-ignore-about-blank')

    instance.toolbarView.webContents.getURL = mock(() => 'about:blank')
    instance.toolbarView.webContents._emit('did-finish-load')

    expect(instance.toolbarReady).toBe(false)
  })

  it('marks toolbar ready for fallback data page did-finish-load', () => {
    toolbarLoadFailuresRemaining = 20
    manager.createInstance('toolbar-fallback-ready')
    const instance = (manager as any).instances.get('toolbar-fallback-ready')

    instance.toolbarView.webContents.getURL = mock(() => 'data:text/html;charset=UTF-8,%3Chtml%3E%3C%2Fhtml%3E')
    instance.toolbarView.webContents._emit('did-finish-load')

    expect(instance.toolbarReady).toBe(true)
  })

  it('keeps focus deferred until a valid toolbar document loads', () => {
    toolbarLoadFailuresRemaining = 20
    manager.createInstance('toolbar-focus-guard')
    const instance = (manager as any).instances.get('toolbar-focus-guard')

    manager.focus('toolbar-focus-guard')
    expect(instance.pendingShowOnReady).toBe(true)
    expect(instance.window.show).toHaveBeenCalledTimes(0)

    instance.toolbarView.webContents.getURL = mock(() => 'about:blank')
    instance.toolbarView.webContents._emit('did-finish-load')
    expect(instance.window.show).toHaveBeenCalledTimes(0)

    instance.toolbarView.webContents.getURL = mock(() => 'file:///mock/renderer/browser-toolbar.html')
    instance.toolbarView.webContents._emit('did-finish-load')

    expect(instance.toolbarReady).toBe(true)
    expect(instance.window.show).toHaveBeenCalledTimes(1)
    expect(instance.window.focus).toHaveBeenCalledTimes(1)
  })

  it('runs early theme extraction shortly after navigation', async () => {
    manager.createInstance('theme-early')
    const instance = (manager as any).instances.get('theme-early')
    await Bun.sleep(0)
    instance.pageView.webContents.executeJavaScript = mock(async () => '#0f1e2d')
    instance.pageView.webContents.getURL = mock(() => 'https://example.com')

    instance.pageView.webContents._emit('did-navigate', 'https://example.com')

    await Bun.sleep(140)

    expect(manager.listInstances().find(i => i.id === 'theme-early')?.themeColor).toBe('#0f1e2d')
  })

  it('clears pending in-page theme timer on full navigation', async () => {
    manager.createInstance('theme-timer-clear')
    const instance = (manager as any).instances.get('theme-timer-clear')

    instance.pageView.webContents._emit('did-navigate-in-page', 'https://example.com/route-a')
    await Bun.sleep(0)
    expect(instance.inPageThemeTimer).not.toBeNull()

    instance.pageView.webContents._emit('did-navigate', 'https://example.com/full-nav')
    expect(instance.inPageThemeTimer).toBeNull()
  })

  it('throws when screenshot capture returns empty NativeImage', async () => {
    manager.createInstance('screenshot-empty-image')
    const instance = (manager as any).instances.get('screenshot-empty-image')
    instance.pageView.webContents.capturePage = mock(async () => ({
      isEmpty: () => true,
      getSize: () => ({ width: 0, height: 0 }),
      resize: function() { return this },
      toPNG: () => Buffer.from('ignored'),
      toJPEG: () => Buffer.from('ignored'),
    }))

    await expect(manager.screenshot('screenshot-empty-image')).rejects.toThrow('Failed to capture screenshot: empty image buffer')
  })

  it('throws when screenshot capture returns empty PNG buffer', async () => {
    manager.createInstance('screenshot-empty-png')
    const instance = (manager as any).instances.get('screenshot-empty-png')
    instance.pageView.webContents.capturePage = mock(async () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 2400, height: 1800 }),
      resize: function() { return this },
      toPNG: () => Buffer.alloc(0),
      toJPEG: () => Buffer.alloc(0),
    }))

    await expect(manager.screenshot('screenshot-empty-png')).rejects.toThrow('Failed to capture screenshot: empty image buffer')
  })

  it('recovers screenshot via non-disruptive inactive reveal and restores hidden state', async () => {
    manager.createInstance('screenshot-rescue-success')
    const instance = (manager as any).instances.get('screenshot-rescue-success')

    let captureCalls = 0
    instance.pageView.webContents.capturePage = mock(async () => {
      captureCalls += 1
      if (captureCalls <= 3) {
        return {
          isEmpty: () => true,
          getSize: () => ({ width: 0, height: 0 }),
          resize: function() { return this },
          toPNG: () => Buffer.alloc(0),
          toJPEG: () => Buffer.alloc(0),
        }
      }

      const img = {
        isEmpty: () => false,
        getSize: () => ({ width: 2400, height: 1800 }),
        resize: () => img,
        toPNG: () => Buffer.from('rescued-png'),
        toJPEG: (_q: number) => Buffer.from('rescued-jpeg'),
      }
      return img
    })

    const result = await manager.screenshot('screenshot-rescue-success', { includeMetadata: true })

    expect(result.imageBuffer.toString()).toBe('rescued-png')
    expect(instance.window.showInactive).toHaveBeenCalledTimes(1)
    expect(instance.window.focus).not.toHaveBeenCalled()
    expect(instance.window.hide).toHaveBeenCalled()
    expect(result.metadata?.warnings?.some((w: string) => w.includes('temporary inactive reveal'))).toBe(true)
  })

  it('throws when region screenshot capture returns empty NativeImage', async () => {
    manager.createInstance('region-empty-image')
    const instance = (manager as any).instances.get('region-empty-image')
    instance.pageView.webContents.capturePage = mock(async () => ({
      isEmpty: () => true,
      getSize: () => ({ width: 0, height: 0 }),
      resize: function() { return this },
      toPNG: () => Buffer.from('ignored'),
      toJPEG: () => Buffer.from('ignored'),
    }))

    await expect(manager.screenshotRegion('region-empty-image', { x: 10, y: 20, width: 120, height: 80 })).rejects.toThrow(
      'Failed to capture region screenshot: empty image buffer'
    )
  })

  it('throws when region screenshot capture returns empty PNG buffer', async () => {
    manager.createInstance('region-empty-png')
    const instance = (manager as any).instances.get('region-empty-png')
    instance.pageView.webContents.capturePage = mock(async () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 2400, height: 1800 }),
      resize: function() { return this },
      toPNG: () => Buffer.alloc(0),
      toJPEG: () => Buffer.alloc(0),
    }))

    await expect(manager.screenshotRegion('region-empty-png', { x: 10, y: 20, width: 120, height: 80 })).rejects.toThrow(
      'Failed to capture region screenshot: empty image buffer'
    )
  })

  it('captures screenshot region from ref target', async () => {
    manager.createInstance('region-ref')
    const result = await manager.screenshotRegion('region-ref', { ref: '@e1' })

    expect(result.imageBuffer).toBeInstanceOf(Buffer)
    expect(result.metadata?.targetMode).toBe('ref')
  })

  it('captures screenshot region from selector target', async () => {
    manager.createInstance('region-selector')
    const result = await manager.screenshotRegion('region-selector', { selector: 'div.card', padding: 4 })

    expect(result.imageBuffer).toBeInstanceOf(Buffer)
    expect(result.metadata?.targetMode).toBe('selector')
  })

  it('throws for ambiguous screenshot region target modes', async () => {
    manager.createInstance('region-ambiguous')

    await expect(
      manager.screenshotRegion('region-ambiguous', { ref: '@e1', selector: 'div.card' })
    ).rejects.toThrow('Region screenshot target is ambiguous')
  })

  it('throws when selector target cannot be resolved', async () => {
    manager.createInstance('region-selector-missing')
    const instance = (manager as any).instances.get('region-selector-missing')
    instance.cdp.getElementGeometryBySelector = mock(async () => {
      throw new Error('No element found for selector "div.missing"')
    })

    await expect(
      manager.screenshotRegion('region-selector-missing', { selector: 'div.missing' })
    ).rejects.toThrow('No element found for selector "div.missing"')
  })

  it('throws when resolved region is outside viewport', async () => {
    manager.createInstance('region-oob')

    await expect(
      manager.screenshotRegion('region-oob', { x: 5000, y: 5000, width: 100, height: 100 })
    ).rejects.toThrow('Resolved screenshot region is outside the current viewport')
  })

  it('resizes browser window viewport and returns effective applied size', () => {
    manager.createInstance('resize-1')
    const resized = manager.windowResize('resize-1', 1280, 720)

    const instance = (manager as any).instances.get('resize-1')
    expect(instance.window.setContentSize).toHaveBeenCalledWith(1280, 768)
    expect(resized).toEqual({ width: 1280, height: 720 })
  })

  it('returns effective viewport size when min window constraints apply', () => {
    manager.createInstance('resize-min')
    const resized = manager.windowResize('resize-min', 200, 200)

    // BrowserWindow minHeight is 500, toolbar is 48, so effective viewport height is 452.
    expect(resized).toEqual({ width: 700, height: 452 })
  })

  describe('agent control overlay', () => {
    it('setAgentControl activates native overlay on bound instance', async () => {
      manager.createInstance('ac-1')
      manager.bindSession('ac-1', 'sess-1')

      manager.setAgentControl('sess-1', { displayName: 'Navigate Page', intent: 'Loading example.com' })
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-1')
      // POO-265 U3b: the desktop control-state mirror gained `mode` ('none' =
      // the assistant is operating — the only value `setAgentControl` sets).
      expect(instance.agentControl).toEqual({
        active: true,
        sessionId: 'sess-1',
        displayName: 'Navigate Page',
        intent: 'Loading example.com',
        mode: 'none',
      })
      // POO-265 U3b: the capsule state rides the STATE channel push (the
      // executeJavaScript DOM push of the pre-capsule chip is gone).
      const last = overlayStates(instance).at(-1)
      expect(last).toMatchObject({ visible: true, controlMode: 'operating', chipLabel: 'Navigate Page — Loading example.com' })
      expect(instance.nativeOverlayView.webContents.focus).not.toHaveBeenCalled()
      expect(manager.listInstances().find(i => i.id === 'ac-1')?.agentControlActive).toBe(true)
    })

    it('keeps native overlay visible for active session control', async () => {
      manager.createInstance('ac-idle')
      manager.bindSession('ac-idle', 'sess-idle')

      manager.setAgentControl('sess-idle', {
        displayName: 'Browser',
        intent: 'Session controls this window',
      })
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-idle')
      expect(instance.nativeOverlayView.setBounds).toHaveBeenCalledWith({ x: 0, y: 48, width: 1200, height: 852 })
      expect(instance.nativeOverlayView.webContents.focus).not.toHaveBeenCalled()
      expect(manager.listInstances().find(i => i.id === 'ac-idle')?.agentControlActive).toBe(true)
    })

    it('emits state change when agent control is set and cleared', () => {
      const stateEvents: any[] = []
      manager.onStateChange((info) => stateEvents.push(info))

      manager.createInstance('ac-state')
      manager.bindSession('ac-state', 'sess-state')

      manager.setAgentControl('sess-state', { displayName: 'Browser Snapshot' })
      manager.clearAgentControl('sess-state')

      const acStateEvents = stateEvents.filter((event) => event.id === 'ac-state')
      expect(acStateEvents.some((event) => event.agentControlActive === true)).toBe(true)
      expect(acStateEvents.some((event) => event.agentControlActive === false)).toBe(true)
    })

    it('reapplies native overlay after did-stop-loading while control is active', async () => {
      manager.createInstance('ac-reapply')
      manager.bindSession('ac-reapply', 'sess-reapply')

      manager.setAgentControl('sess-reapply', { displayName: 'Navigate Page', intent: 'Loading example.com' })
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-reapply')
      // POO-265 U3b: reapplication pushes the capsule state (STATE channel).
      const pushCountAfterSet = overlayStates(instance).length

      instance.pageView.webContents._emit('did-stop-loading')
      await Promise.resolve()

      expect(overlayStates(instance).length).toBeGreaterThan(pushCountAfterSet)
    })

    it('reapplies native overlay after hide/show while control is active', async () => {
      manager.createInstance('ac-show-reapply')
      manager.bindSession('ac-show-reapply', 'sess-show-reapply')

      manager.setAgentControl('sess-show-reapply', { displayName: 'Click Button', intent: 'Clicking submit' })
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-show-reapply')
      // POO-265 U3b: reapplication pushes the capsule state (STATE channel).
      const pushCountAfterSet = overlayStates(instance).length

      instance.window._emit('hide')
      instance.window._emit('show')
      await Promise.resolve()

      expect(overlayStates(instance).length).toBeGreaterThan(pushCountAfterSet)
    })

    it('setAgentControl uses fallback label when no intent', async () => {
      manager.createInstance('ac-2')
      manager.bindSession('ac-2', 'sess-2')

      manager.setAgentControl('sess-2', { displayName: 'Browser Snapshot' })
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-2')
      // POO-265 U3b: the label rides the capsule state payload (Main-resolved).
      const last = overlayStates(instance).at(-1)
      expect(last?.chipLabel).toBe('Browser Snapshot')
    })

    it('setAgentControl uses default label when no metadata', async () => {
      manager.createInstance('ac-3')
      manager.bindSession('ac-3', 'sess-3')

      manager.setAgentControl('sess-3', {})
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-3')
      // POO-265 U3b: the English chip fallback moved into the locale files —
      // the default label is the i18n'd capsule text. U3b r1 (minor 7): the
      // copy says "Assistant", like every other key in this view.
      const last = overlayStates(instance).at(-1)
      expect(last?.chipLabel).toBe(i18n.t('browserArea.overlay.agentWorking'))
      expect(last?.chipLabel).toBe('Assistant is working…')
    })

    it('clearAgentControl dismisses native overlay', () => {
      manager.createInstance('ac-4')
      manager.bindSession('ac-4', 'sess-4')

      manager.setAgentControl('sess-4', { displayName: 'Click Button', intent: 'Clicking submit' })
      manager.clearAgentControl('sess-4')

      const instance = (manager as any).instances.get('ac-4')
      expect(instance.agentControl).toBeNull()
      expect(instance.nativeOverlayView.setBounds).toHaveBeenCalledWith({ x: 0, y: 0, width: 0, height: 0 })
    })

    it('clearAgentControl is a no-op when not active', () => {
      manager.createInstance('ac-5')
      manager.bindSession('ac-5', 'sess-5')

      manager.clearAgentControl('sess-5')

      const instance = (manager as any).instances.get('ac-5')
      expect(instance.nativeOverlayView.webContents.executeJavaScript).not.toHaveBeenCalled()
    })

    it('clearVisualsForSession resets agent control state', async () => {
      manager.createInstance('ac-6')
      manager.bindSession('ac-6', 'sess-6')

      manager.setAgentControl('sess-6', { displayName: 'Fill Input', intent: 'Typing email' })
      await manager.clearVisualsForSession('sess-6')

      const instance = (manager as any).instances.get('ac-6')
      expect(instance.agentControl).toBeNull()
      expect(instance.nativeOverlayView.setBounds).toHaveBeenCalledWith({ x: 0, y: 0, width: 0, height: 0 })
    })

    it('setAgentControl ignores unbound sessions', () => {
      manager.createInstance('ac-7')

      manager.setAgentControl('nonexistent-session', { displayName: 'Test' })

      const instance = (manager as any).instances.get('ac-7')
      expect(instance.agentControl).toBeNull()
      expect(instance.nativeOverlayView.webContents.executeJavaScript).not.toHaveBeenCalled()
    })

    it('navigate does not trigger overlay by itself', async () => {
      manager.createInstance('ac-8')
      manager.bindSession('ac-8', 'sess-8')

      await manager.navigate('ac-8', 'https://example.com')

      const instance = (manager as any).instances.get('ac-8')
      expect(instance.agentControl).toBeNull()
      expect(instance.nativeOverlayView.webContents.executeJavaScript).not.toHaveBeenCalled()
    })
  })

  describe('failed interaction tracking', () => {
    it('clickElement records failed lastAction on error', async () => {
      manager.createInstance('fail-click')
      const instance = (manager as any).instances.get('fail-click')
      instance.cdp.clickElement = mock(async () => { throw new Error('click failed') })

      await expect(manager.clickElement('fail-click', '@e1')).rejects.toThrow('click failed')

      expect(instance.lastAction).toMatchObject({
        tool: 'browser_click',
        ref: '@e1',
        status: 'failed',
      })
    })

    it('fillElement records failed lastAction on error', async () => {
      manager.createInstance('fail-fill')
      const instance = (manager as any).instances.get('fail-fill')
      instance.cdp.fillElement = mock(async () => { throw new Error('fill failed') })

      await expect(manager.fillElement('fail-fill', '@e2', 'hello')).rejects.toThrow('fill failed')

      expect(instance.lastAction).toMatchObject({
        tool: 'browser_fill',
        ref: '@e2',
        status: 'failed',
      })
    })

    it('selectOption records failed lastAction on error', async () => {
      manager.createInstance('fail-select')
      const instance = (manager as any).instances.get('fail-select')
      instance.cdp.selectOption = mock(async () => { throw new Error('select failed') })

      await expect(manager.selectOption('fail-select', '@e3', 'opt-1')).rejects.toThrow('select failed')

      expect(instance.lastAction).toMatchObject({
        tool: 'browser_select',
        ref: '@e3',
        status: 'failed',
      })
    })
  })
})

// R12: the deadline covers the asynchronous guest predicate itself. Electron
// can abandon an executeJavaScript result when its guest is destroyed; a timer
// outside `await predicate()` cannot end that operation or its tool response.
describe('browser wait terminal lifecycle', () => {
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  function deferred<T>() {
    let resolve!: (value: T) => void, reject!: (reason: Error) => void
    return { promise: new Promise<T>((a, b) => { resolve = a; reject = b }), resolve: (v: T) => resolve(v), reject: (e: Error) => reject(e) }
  }
  async function outcome(promise: Promise<unknown>, budget = 350) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise.then(value => ({ status: 'resolved', value }), error => ({ status: 'rejected', message: String(error?.message ?? error) })),
        new Promise<{ status: string }>(resolve => { timer = realSetTimeout(() => resolve({ status: 'still-pending' }), budget) }),
      ])
    } finally { if (timer) realClearTimeout(timer) }
  }
  function setup(id: string) {
    const manager = new BrowserPaneManager()
    manager.createInstance(id)
    const instance = manager.getInstance(id)! as any
    const evaluation = deferred<boolean>()
    let calls = 0
    instance.pageView.webContents.executeJavaScript = mock(async (script: string) => {
      if (script.startsWith('document.body') || script.startsWith('Boolean(document.querySelector')) { calls++; return evaluation.promise }
      return undefined
    })
    return { manager, instance, evaluation, calls: () => calls }
  }
  for (const kind of ['text', 'selector'] as const) {
    it(`ends ${kind} at its deadline even when guest evaluation never settles`, async () => {
      const f = setup(`deadline-${kind}`)
      try {
        const started = Date.now()
        const result = await outcome(f.manager.waitFor(f.instance.id, { kind, value: 'never', timeoutMs: 100 }))
        expect(result.status).toBe('rejected')
        expect((result as any).message).toContain('Wait timed out after 100ms')
        expect(Date.now() - started).toBeLessThan(300)
        expect(f.calls()).toBe(1)
        expect((f.manager as any).pendingWaits?.size ?? 0).toBe(0)
      } finally { f.manager.destroyAll() }
    })
  }
  it('closing one exact instance promptly ends only its pending tool wait', async () => {
    const a = setup('close-wait'), b = a.manager.createInstance('other-wait')
    const other = a.manager.getInstance(b)! as any
    const ready = deferred<boolean>()
    other.pageView.webContents.executeJavaScript = mock(async () => ready.promise)
    try {
      const waiting = outcome(a.manager.waitFor(a.instance.id, { kind: 'text', value: 'never', timeoutMs: 60000 }))
      const otherWaiting = a.manager.waitFor(b, { kind: 'text', value: 'ready', timeoutMs: 1000 })
      a.manager.destroyInstance(a.instance.id)
      const result = await waiting
      expect(result.status).toBe('rejected')
      expect((result as any).message).toContain('closed')
      expect(a.manager.getInstance(b)).toBe(other)
      ready.resolve(true)
      expect(await otherWaiting).toMatchObject({ ok: true })
      expect((a.manager as any).pendingWaits?.size ?? 0).toBe(0)
    } finally { a.manager.destroyAll() }
  })
  it('hiding and cancelling the native close prompt preserve the same pending wait', async () => {
    const f = setup('hide-keep-wait')
    try {
      f.manager.bindSession(f.instance.id, 'test-session')
      f.manager.setAgentControl('test-session', {})
      const wait = f.manager.waitFor(f.instance.id, { kind: 'text', value: 'ready', timeoutMs: 1000 })
      f.manager.hide(f.instance.id)
      expect(await f.manager.requestDestroy(f.instance.id)).toBe(false)
      expect((await outcome(wait, 40)).status).toBe('still-pending')
      expect(f.manager.getInstance(f.instance.id)).toBe(f.instance)
      f.evaluation.resolve(true)
      expect(await wait).toMatchObject({ ok: true })
      expect((f.manager as any).pendingWaits?.size ?? 0).toBe(0)
    } finally { f.manager.destroyAll() }
  })
  it('guest destruction and renderer exit reject a pending wait without waiting for its predicate', async () => {
    for (const event of ['destroyed', 'render-process-gone']) {
      const f = setup(`guest-${event}`)
      try {
        const waiting = outcome(f.manager.waitFor(f.instance.id, { kind: 'text', value: 'never', timeoutMs: 60000 }))
        ;(f.instance.pageView.webContents as any)._emit(event, { reason: 'crashed' })
        expect((await waiting).status).toBe('rejected')
        expect((f.manager as any).pendingWaits?.size ?? 0).toBe(0)
      } finally { f.manager.destroyAll() }
    }
  })
  it('late guest rejection after close is consumed and never polls again', async () => {
    const f = setup('late-reject-wait'), unhandled: unknown[] = []
    const onUnhandled = (error: unknown) => unhandled.push(error)
    process.on('unhandledRejection', onUnhandled)
    try {
      const waiting = outcome(f.manager.waitFor(f.instance.id, { kind: 'text', value: 'never', timeoutMs: 60000 }))
      f.manager.destroyInstance(f.instance.id)
      expect((await waiting).status).toBe('rejected')
      const before = f.calls()
      f.evaluation.reject(new Error('late guest rejection'))
      await new Promise(resolve => realSetTimeout(resolve, 40))
      expect(f.calls()).toBe(before)
      expect(unhandled).toEqual([])
      expect((f.manager as any).pendingWaits?.size ?? 0).toBe(0)
    } finally { process.off('unhandledRejection', onUnhandled); f.manager.destroyAll() }
  })
  it('a late successful evaluation cannot revive a timed-out wait or leave a timer', async () => {
    const f = setup('late-success-wait'), timers = new Set<ReturnType<typeof setTimeout>>()
    globalThis.setTimeout = ((handler: (...args: any[]) => void, delay?: number, ...args: any[]) => {
      const timer = realSetTimeout(() => { timers.delete(timer); handler(...args) }, delay)
      timers.add(timer); return timer
    }) as typeof setTimeout
    globalThis.clearTimeout = ((timer: ReturnType<typeof setTimeout>) => { timers.delete(timer); realClearTimeout(timer) }) as typeof clearTimeout
    try {
      const waiting = f.manager.waitFor(f.instance.id, { kind: 'text', value: 'never', timeoutMs: 100 })
      const result = await outcome(waiting)
      expect(result.status).toBe('rejected')
      f.evaluation.resolve(true)
      await new Promise(resolve => realSetTimeout(resolve, 40))
      expect((await outcome(waiting)).status).toBe('rejected')
      expect(f.calls()).toBe(1)
      expect(timers.size).toBe(0)
      expect((f.manager as any).pendingWaits?.size ?? 0).toBe(0)
    } finally { globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout; f.manager.destroyAll() }
  })
  it('closing during a polling pause also clears its long poll timer', async () => {
    const f = setup('poll-pause-wait'), timers = new Set<ReturnType<typeof setTimeout>>()
    f.instance.pageView.webContents.executeJavaScript = mock(async () => false)
    globalThis.setTimeout = ((handler: (...args: any[]) => void, delay?: number, ...args: any[]) => {
      const timer = realSetTimeout(() => { timers.delete(timer); handler(...args) }, delay)
      timers.add(timer); return timer
    }) as typeof setTimeout
    globalThis.clearTimeout = ((timer: ReturnType<typeof setTimeout>) => { timers.delete(timer); realClearTimeout(timer) }) as typeof clearTimeout
    try {
      const wait = outcome(f.manager.waitFor(f.instance.id, { kind: 'text', value: 'never', timeoutMs: 1000, pollMs: 500 }))
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      f.manager.destroyInstance(f.instance.id)
      expect((await wait).status).toBe('rejected')
      expect(timers.size).toBe(0)
      expect((f.manager as any).pendingWaits?.size ?? 0).toBe(0)
    } finally {
      for (const timer of timers) realClearTimeout(timer)
      globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout; f.manager.destroyAll()
    }
  })
  it('normal predicate success and immediate predicate failure retain their original outcomes', async () => {
    const f = setup('ordinary-wait')
    try {
      f.evaluation.resolve(true)
      expect(await f.manager.waitFor(f.instance.id, { kind: 'text', value: 'ready', timeoutMs: 100 })).toMatchObject({ ok: true, kind: 'text' })
      f.instance.pageView.webContents.executeJavaScript = mock(async () => { throw new Error('guest execution denied') })
      await expect(f.manager.waitFor(f.instance.id, { kind: 'text', value: 'ready', timeoutMs: 100 })).rejects.toThrow('guest execution denied')
      expect((f.manager as any).pendingWaits?.size ?? 0).toBe(0)
    } finally { f.manager.destroyAll() }
  })
})

// POO-378 U5: evaluate goes through CDP so page errors carry their original
// text, and the authorized-action digest ignores volatile display facts.
describe('POO-378 U5: evaluate error surface and digest display', () => {
  it('evaluate surfaces the page error with the BROWSER_PAGE_ERROR marker', async () => {
    const manager = new BrowserPaneManager()
    manager.createInstance('eval-err')
    const instance = manager.getInstance('eval-err')! as any
    try {
      instance.cdp.evaluateExpression = mock(async (expression: string) => {
        expect(expression).toBe('boom()')
        throw new Error('[BROWSER_PAGE_ERROR] ReferenceError: boom is not defined')
      })

      await expect(manager.evaluate('eval-err', 'boom()')).rejects.toThrow('[BROWSER_PAGE_ERROR] ReferenceError: boom is not defined')

      // Rule 14: the page's original error text rides the CDP path — the
      // legacy executeJavaScript path is not consulted anymore.
      expect(instance.pageView.webContents.executeJavaScript).not.toHaveBeenCalled()
    } finally { manager.destroyAll() }
  })

  it('the authorized-action check ignores display facts', async () => {
    const manager = new BrowserPaneManager()
    manager.createInstance('auth-display')
    const instance = manager.getInstance('auth-display')! as any
    try {
      const coreFacts = {
        documentId: 'doc:1',
        url: 'https://example.com/',
        frameUrl: 'https://example.com/',
        connected: true,
        tag: 'body',
        role: '',
        name: '',
        href: '',
        inputType: '',
        formText: '',
        fields: {},
        hasInlineMutation: false,
        zoomFactor: 1,
        targetId: '42',
      }
      let current: Record<string, unknown> = {
        ...coreFacts,
        display: { pageTitle: 'Title While Waiting', targetLabel: 'Renamed Control' },
      }
      ;(instance as any).cdp = {
        inspectAction: mock(async () => current),
        // Run the real guard ordering: the pre-dispatch check, then dispatch.
        withActionGuard: mock(async (check: () => Promise<void>, dispatch: () => Promise<unknown>, assertCurrent: () => void) => {
          await check()
          assertCurrent()
          return dispatch()
        }),
        beforeActionInput: mock(async () => {}),
      }
      const facts = {
        ...coreFacts,
        browserId: 'auth-display',
        display: { pageTitle: 'Initial Title', targetLabel: 'Original Label' },
      }

      // The page title and control label changed while the card waited — the
      // digest strips display facts, so the action still dispatches.
      await manager.executeAuthorizedAction(
        'auth-display',
        ['navigate', 'https://other.example/'],
        facts,
        'navigate',
        ['https://other.example/'],
        'a'.repeat(36),
        Date.now() + 60_000,
      )
      expect(instance.pageView.webContents.loadURL).toHaveBeenCalledWith('https://other.example/')

      // A change to a CORE fact still invalidates the check.
      current = {
        ...coreFacts,
        documentId: 'doc:2',
        display: { pageTitle: 'Initial Title', targetLabel: 'Original Label' },
      }
      await expect(manager.executeAuthorizedAction(
        'auth-display',
        ['navigate', 'https://other.example/'],
        facts,
        'navigate',
        ['https://other.example/'],
        'b'.repeat(36),
        Date.now() + 60_000,
      )).rejects.toThrow('Browser target changed')
    } finally { manager.destroyAll() }
  })

  it('native refusal messages are classified as page change or other', () => {
    // Contract with shared's isPageChangeRefusal: the verdict strings this
    // manager emits at the pre-dispatch checks split into page/zoom changes
    // (settle as page_or_policy_changed, rule 17)…
    for (const message of [
      '[BROWSER_PRE_DISPATCH] Browser zoom changed; nothing was executed',
      '[BROWSER_PRE_DISPATCH] Browser target expired; nothing was executed',
      '[BROWSER_PRE_DISPATCH] Browser target changed; nothing was executed',
      '[BROWSER_PRE_DISPATCH] Browser click landing target changed; nothing was executed',
    ]) {
      expect(isPageChangeRefusal(message)).toBe(true)
    }
    // …and permission/lease/binding verdicts, which must NOT produce a
    // "page changed" notice.
    for (const message of [
      '[BROWSER_PRE_DISPATCH] Original native permission expired',
      '[BROWSER_PRE_DISPATCH] Missing native permission',
      '[BROWSER_PRE_DISPATCH] Native permission cancelled',
      '[BROWSER_PRE_DISPATCH] Native permission cancelled; nothing was executed',
      '[BROWSER_PRE_DISPATCH] Native permission capacity reached',
      '[BROWSER_PRE_DISPATCH] Browser command binding changed; nothing was executed',
      '[BROWSER_PRE_DISPATCH] Unsupported authorized command; nothing was executed',
    ]) {
      expect(isPageChangeRefusal(message)).toBe(false)
    }
  })
})

describe('POO-477 (承接 POO-292 遗留一): evaluate pre-dispatch review', async () => {
  // Lazy import: the electron mock above must be installed before this module
  // loads (same pattern as the BrowserPaneManager import below).
  const { assertEvaluateTargetUnchanged } = await import('../browser-pane-manager')
  const coreFacts = (url = 'https://shop.example.com/', documentId = 'frame-1:load-1') => ({
    documentId,
    url,
    frameUrl: url,
    connected: true,
    tag: 'body',
    role: '',
    name: '',
    href: '',
    inputType: '',
    formText: '',
    fields: {},
    hasInlineMutation: false,
    zoomFactor: 1,
    targetId: '42',
  })
  /** Installs a cdp double. The real guard only runs the shared digest check
   *  when the dispatched method calls beforeActionInput — evaluate never does
   *  (its review is the top-frame identity instead), so this double runs the
   *  dispatch directly, exactly like the production evaluate path. */
  function installCdp(instance: any, top: { url: string; documentId: string } | null) {
    ;(instance as any).cdp = {
      topFrameIdentity: mock(async () => {
        if (top === null) throw new Error('Page.getFrameTree failed')
        return top
      }),
      evaluateExpression: mock(async (expression: string) => ({ ran: expression })),
      withActionGuard: mock(async (_check: () => Promise<void>, dispatch: () => Promise<unknown>) => dispatch()),
      beforeActionInput: mock(async () => {}),
    }
  }

  it('assertEvaluateTargetUnchanged passes on identical identity and refuses on any change', () => {
    const facts = coreFacts()
    expect(() => assertEvaluateTargetUnchanged(facts, { url: facts.url, documentId: facts.documentId })).not.toThrow()
    // A navigation before the dispatch → refused with the SAME verdict text
    // the element verbs use (isPageChangeRefusal → page_or_policy_changed).
    expect(() => assertEvaluateTargetUnchanged(facts, { url: 'https://other.example/', documentId: facts.documentId })).toThrow('Browser target changed; nothing was executed')
    // A document swap (same URL, new loader) is a change too.
    expect(() => assertEvaluateTargetUnchanged(facts, { url: facts.url, documentId: 'frame-1:load-2' })).toThrow(BrowserActionNotDispatched)
    // A failed top-frame read refuses closed.
    expect(() => assertEvaluateTargetUnchanged(facts, null)).toThrow('Browser target changed; nothing was executed')
    expect(() => assertEvaluateTargetUnchanged(facts, undefined)).toThrow('Browser target changed; nothing was executed')
  })

  it('the authorized evaluate re-checks the top-level frame, then dispatches once', async () => {
    const manager = new BrowserPaneManager()
    manager.createInstance('eval-review')
    const instance = manager.getInstance('eval-review')! as any
    try {
      const facts = { ...coreFacts(), browserId: 'eval-review' }
      installCdp(instance, { url: facts.url, documentId: facts.documentId })
      const result = await manager.executeAuthorizedAction(
        'eval-review',
        ['evaluate', 'document.title'],
        facts,
        'evaluate',
        ['document.title'],
        'b'.repeat(36),
        Date.now() + 60_000,
      )
      expect(result).toEqual({ ran: 'document.title' })
      expect(instance.cdp.evaluateExpression).toHaveBeenCalledTimes(1)
    } finally { manager.destroyAll() }
  })

  it('a page change between authorization and dispatch refuses the script before any input', async () => {
    const manager = new BrowserPaneManager()
    manager.createInstance('eval-changed')
    const instance = manager.getInstance('eval-changed')! as any
    try {
      const facts = { ...coreFacts(), browserId: 'eval-changed' }
      installCdp(instance, { url: 'https://shop.example.com/checkout', documentId: 'frame-1:load-2' })
      await expect(manager.executeAuthorizedAction(
        'eval-changed',
        ['evaluate', 'window.writes++'],
        facts,
        'evaluate',
        ['window.writes++'],
        'c'.repeat(36),
        Date.now() + 60_000,
      )).rejects.toThrow('[BROWSER_PRE_DISPATCH] Browser target changed; nothing was executed')
      // Nothing reached the page.
      expect(instance.cdp.evaluateExpression).not.toHaveBeenCalled()
      // A dead top-frame read refuses closed as well.
      installCdp(instance, null)
      await expect(manager.executeAuthorizedAction(
        'eval-changed',
        ['evaluate', 'window.writes++'],
        facts,
        'evaluate',
        ['window.writes++'],
        'd'.repeat(36),
        Date.now() + 60_000,
      )).rejects.toThrow('Browser target changed')
      expect(instance.cdp.evaluateExpression).not.toHaveBeenCalled()
    } finally { manager.destroyAll() }
  })
})

describe('POO-404 rule 13 (承接于 POO-477) + review P2-3: browser upload narrows the temp allowance to Polo staging prefixes', async () => {
  const { browserUploadAllowedDirs, outsideBrowserUploadTmpStaging } = await import('../browser-pane-manager')
  const { validateFilePath } = await import('@polo-ai/server-core/handlers')

  it('the allowed dirs still carry the canonical tmpdir spelling (shared-validator input, unchanged)', async () => {
    const canonicalTmp = realpathSync.native(tmpdir())
    const dirs = browserUploadAllowedDirs(null)
    expect(dirs).toContain(canonicalTmp)
  })

  it('a REAL staged file under a Polo staging prefix passes; a non-Polo tmpdir path refuses', async () => {
    // Review P2-3: the browser upload consumes Polo's OWN temp staging shapes
    // only (chat transfer / zip batch / transcode / genui staging). An
    // arbitrary app's file under the OS temp directory is no longer uploadable.
    const canonicalTmp = realpathSync.native(tmpdir())
    const staged = mkdtempSync(join(tmpdir(), 'polo-transcode-'))
    const foreign = mkdtempSync(join(tmpdir(), 'foreign-app-'))
    try {
      const stagedFile = join(staged, 'out.jpg')
      writeFileSync(stagedFile, 'jpeg-bytes')
      // The prefix guard answers by REAL path (macOS /var → /private/var).
      expect(outsideBrowserUploadTmpStaging(realpathSync.native(stagedFile))).toBe(false)
      // The shared validator accepts it through the canonical tmpdir spelling…
      await expect(validateFilePath(stagedFile, browserUploadAllowedDirs(null))).resolves.toContain('out.jpg')
      // …and a non-Polo temp path refuses.
      const foreignFile = join(foreign, 'other-app.dat')
      writeFileSync(foreignFile, 'x')
      expect(outsideBrowserUploadTmpStaging(realpathSync.native(foreignFile))).toBe(true)
      // Every listed staging prefix passes the guard (dir-shaped and the
      // clipboard FILE shape alike); tmpdir-root and other Polo-ish-but-
      // unlisted names do not.
      for (const prefix of ['polo-ai-transfer-x', join('polo-pc-upload-staging', 'batch'), 'polo-myapps-x']) {
        expect(outsideBrowserUploadTmpStaging(join(canonicalTmp, prefix, 'file.bin'))).toBe(false)
      }
      expect(outsideBrowserUploadTmpStaging(join(canonicalTmp, 'polo-aipboard-1730000000000.png'))).toBe(false)
      expect(outsideBrowserUploadTmpStaging(join(canonicalTmp, 'random-download.bin'))).toBe(true)
      expect(outsideBrowserUploadTmpStaging(join(canonicalTmp, 'polo-unknown-1', 'f'))).toBe(true)
      // The two subprocess PRIVATE HOMEs stay OUTSIDE the allowance on
      // purpose: the host-LLM home is config/credential-bearing, and the
      // app-SDK session dir (polo-app-pi-sess-, third-round review P2-6) has
      // HOME/TMPDIR/sessionPath all pointing into it — it holds another
      // session's conversation records, never an upload source.
      expect(outsideBrowserUploadTmpStaging(join(canonicalTmp, 'polo-host-llm-x', '.config', 'cfg.json'))).toBe(true)
      expect(outsideBrowserUploadTmpStaging(join(canonicalTmp, 'polo-app-pi-sess-x', 'session.json'))).toBe(true)
      // Paths OUTSIDE the temp directory are not this guard's concern (home/
      // workspace handling stays with the shared validator).
      expect(outsideBrowserUploadTmpStaging(join(homedir(), 'docs', 'report.txt'))).toBe(false)
      // The sensitive-file list still wins INSIDE a staging prefix.
      const sensitive = join(staged, 'secrets.txt')
      writeFileSync(sensitive, 'nope')
      await expect(validateFilePath(sensitive, browserUploadAllowedDirs(null))).rejects.toThrow('sensitive')
    } finally {
      rmSync(staged, { recursive: true, force: true })
      rmSync(foreign, { recursive: true, force: true })
    }
  })

  it('resolveUploadPaths refuses a temp file outside the Polo staging prefixes before dispatch', async () => {
    // End-to-end through the upload validation seam: the foreign temp file is
    // refused with the shared wording (mapped to [BROWSER_PRE_DISPATCH] by the
    // authorized-upload branch), the staged file passes validation.
    const { BrowserPaneManager } = await import('../browser-pane-manager')
    const manager = new BrowserPaneManager()
    const staged = mkdtempSync(join(tmpdir(), 'polo-transcode-'))
    const foreign = mkdtempSync(join(tmpdir(), 'foreign-app-'))
    try {
      manager.createInstance('p2-3-upload')
      const instance = (manager as any).instances.get('p2-3-upload')
      const coreFacts = {
        connected: true, frameUrl: 'https://example.com/', url: 'https://example.com/', tag: 'input',
        role: '', name: '', href: '', inputType: 'file', formText: '', fields: {},
        hasInlineMutation: false, zoomFactor: 1, documentId: 'doc:1',
      }
      const setFiles = mock(async () => ({}))
      ;(instance as any).cdp = {
        inspectAction: mock(async () => coreFacts),
        withActionGuard: mock((_check: unknown, dispatch: () => Promise<unknown>) => dispatch()),
        beforeActionInput: mock(async () => {}),
        setFileInputFiles: setFiles,
      }
      writeFileSync(join(staged, 'attachment.pdf'), 'pdf')
      const stagedFile = realpathSync.native(join(staged, 'attachment.pdf'))
      writeFileSync(join(foreign, 'nope.txt'), 'x')
      const foreignFile = realpathSync.native(join(foreign, 'nope.txt'))
      await expect(manager.executeAuthorizedAction(
        'p2-3-upload',
        ['upload', '@e3', foreignFile],
        { ...coreFacts, browserId: 'p2-3-upload' } as any,
        'upload',
        ['@e3', [foreignFile]],
        'a'.repeat(36),
        Date.now() + 60_000,
      )).rejects.toThrow('outside allowed directories')
      expect((setFiles as any).mock.calls.length).toBe(0)
      await manager.executeAuthorizedAction(
        'p2-3-upload',
        ['upload', '@e3', stagedFile],
        { ...coreFacts, browserId: 'p2-3-upload' } as any,
        'upload',
        ['@e3', [stagedFile]],
        'b'.repeat(36),
        Date.now() + 60_000,
      )
      expect((setFiles as any).mock.calls.length).toBe(1)
    } finally {
      rmSync(staged, { recursive: true, force: true })
      rmSync(foreign, { recursive: true, force: true })
      manager.destroyAll?.()
    }
  })
})

describe('POO-478: readText passthrough', () => {
  it('readText forwards to the instance CDP probe and returns its result', async () => {
    const manager = new BrowserPaneManager()
    manager.createInstance('read-passthrough')
    const instance = manager.getInstance('read-passthrough')! as any
    try {
      const calls: Array<string | undefined> = []
      instance.cdp.readText = mock(async (ref?: string) => {
        calls.push(ref)
        return { text: ref ? 'element text' : 'whole page text', truncated: false, totalLength: 15 }
      })
      await expect(manager.readText('read-passthrough')).resolves.toEqual({ text: 'whole page text', truncated: false, totalLength: 15 })
      await expect(manager.readText('read-passthrough', '@e3')).resolves.toEqual({ text: 'element text', truncated: false, totalLength: 15 })
      expect(calls).toEqual([undefined, '@e3'])
      // The read never dispatches native input — only the CDP probe runs.
      expect(instance.pageView.webContents.executeJavaScript).not.toHaveBeenCalled()
    } finally {
      manager.destroyAll()
    }
  })

  it('readText on an unknown/destroyed instance fails like the other methods', async () => {
    const manager = new BrowserPaneManager()
    try {
      await expect(manager.readText('missing-instance')).rejects.toThrow()
    } finally {
      manager.destroyAll()
    }
  })
})
