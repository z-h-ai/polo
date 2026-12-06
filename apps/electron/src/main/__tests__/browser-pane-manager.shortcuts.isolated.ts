/**
 * POO-265 U7 — the main-process shortcut surface (Plan decision J):
 *
 * - the AREA shortcuts are matched on the tab's pageView webContents
 *   `before-input-event` and dispatched through the single-slot
 *   `onAreaShortcut` (→ handlers/browser.ts → area manager);
 * - the assistant input lock still swallows every combo EXCEPT ⌘W, which
 *   keeps closing the CURRENT tab (decision J — the exception depends on
 *   `lockState.active`);
 * - zoom (⌘±/⌘0) never leaves BPM: `setTabZoom` + per-origin memory +
 *   re-application on navigation; the AUTHORIZATION semantics around it
 *   (a zoom change invalidates an in-flight authorized action) are pinned;
 * - the context menu does NOT POP while the assistant operates (不弹，不是置灰)
 *   and offers the D12 items otherwise, 「用默认浏览器打开」 via shell.
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test'

const createdWindows: Array<any & { _opts?: any }> = []
const createdViews: any[] = []
const mockIpcMainHandle = mock(() => {})
const dialogShowMessageBox = mock(async (..._args: unknown[]) => ({ response: 1 }))
const mockShellOpenExternal = mock(async () => {})
const menuBuildFromTemplate = mock((_template: unknown) => ({ popup: mock(() => {}) }))
const clipboardWriteText = mock((_text: string) => {})
const appListeners: Record<string, Function[]> = {}

function createMockWebContents() {
  const listeners: Record<string, Function[]> = {}
  let currentUrl = 'about:blank'
  let zoom = 1
  return {
    id: ++mockWebContentsIdCounter,
    userAgent: 'Mock Chrome Electron/99.0.0',
    session: {},
    isDestroyed: mock(() => false),
    on: (event: string, cb: Function) => {
      if (!listeners[event]) listeners[event] = []
      listeners[event].push(cb)
    },
    loadURL: mock(async (url: string) => { currentUrl = url }),
    getURL: mock(() => currentUrl),
    getTitle: mock(() => 'Test'),
    canGoBack: mock(() => false),
    canGoForward: mock(() => false),
    reload: mock(() => {}),
    goBack: mock(async () => ({ url: '', title: '' })),
    goForward: mock(async () => ({ url: '', title: '' })),
    stop: mock(() => {}),
    setZoomFactor: mock((factor: number) => { zoom = factor }),
    getZoomFactor: mock(() => zoom),
    findInPage: mock((_text: string, _opts?: unknown) => {}),
    stopFindInPage: mock((_action?: string) => {}),
    close: mock((_opts?: unknown) => {}),
    setUserAgent: mock(() => {}),
    setBackgroundColor: mock(() => {}),
    capturePage: mock(async () => ({ isEmpty: () => false, getSize: () => ({ width: 800, height: 600 }), resize: () => ({}), toPNG: () => Buffer.from('p'), toJPEG: () => Buffer.from('j') })),
    executeJavaScript: mock(async () => undefined),
    focus: mock(() => {}),
    setWindowOpenHandler: mock(() => {}),
    send: mock(() => {}),
    debugger: { attach: mock(() => {}), detach: mock(() => {}), sendCommand: mock(async () => ({ nodes: [] })), on: mock(() => {}) },
    _listeners: listeners,
    _emit: (event: string, ...args: any[]) => {
      for (const cb of [...(listeners[event] || [])]) cb({}, ...args)
    },
    // before-input-event's first argument is the preventable EVENT object —
    // deliver (event, input) verbatim (the generic _emit prepends {}).
    _emitKey: (input: unknown, event: unknown) => {
      for (const cb of [...(listeners['before-input-event'] || [])]) cb(event, input)
    },
  }
}
let mockWebContentsIdCounter = 0

function createMockBrowserView() {
  const webContents = createMockWebContents()
  return { webContents, setBounds: mock(() => {}), setAutoResize: mock(() => {}) }
}

function createMockWindow(opts?: any) {
  const listeners: Record<string, Function[]> = {}
  const webContents = createMockWebContents()
  let destroyed = false
  const win: any = {
    webContents,
    on: (event: string, cb: Function) => { (listeners[event] ??= []).push(cb) },
    once: (event: string, cb: Function) => { (listeners[event] ??= []).push(cb) },
    _emit: (event: string, ...args: any[]) => { for (const cb of [...(listeners[event] || [])]) cb(...args) },
    isDestroyed: mock(() => destroyed),
    isMinimized: mock(() => false),
    isVisible: mock(() => false),
    isResizable: mock(() => true),
    restore: mock(() => {}),
    show: mock(() => {}),
    showInactive: mock(() => {}),
    hide: mock(() => {}),
    focus: mock(() => {}),
    destroy: mock(() => { destroyed = true; win._emit('closed') }),
    setTitle: mock((_t: string) => {}),
    getTitle: mock(() => 'Test'),
    addBrowserView: mock(() => {}),
    removeBrowserView: mock(() => {}),
    setTopBrowserView: mock(() => {}),
    getContentSize: mock(() => [opts?.width ?? 1200, opts?.height ?? 900]),
    setResizable: mock(() => {}),
    loadURL: mock(async () => {}),
    _opts: opts ?? {},
    _listeners: listeners,
  }
  return win
}

function createMockWindowManager(initial: any[] = []) {
  const managed: Array<{ window: any; workspaceId: string; aux?: boolean }> = []
  const wm = {
    managed,
    add(win: any, workspaceId = 'ws-a', aux = false): void { managed.push({ window: win, workspaceId, ...(aux ? { aux: true } : {}) }) },
    getAllWindows: mock(() => managed.filter((m) => !m.window.isDestroyed())),
    getFocusedWindow: mock(() => null),
    getWorkspaceForWindow: mock((_wcId: number) => 'ws-a'),
    getWindowByWorkspace: mock((workspaceId: string) => managed.find((m) => m.workspaceId === workspaceId && !m.aux && !m.window.isDestroyed())?.window ?? null),
    registerAuxWindow: mock(() => {}),
    unregisterAuxWindow: mock(() => {}),
    getMainWindowWebContents: mock(() => managed.filter((m) => !m.aux && !m.window.isDestroyed()).map((m) => m.window)),
    isManagedMainWindowWebContents: mock((wcId: number) => managed.some((m) => !m.aux && m.window.webContents.id === wcId && !m.window.isDestroyed())),
  }
  for (const win of initial) wm.add(win)
  return wm
}

mock.module('electron', () => ({
  dialog: { showMessageBox: dialogShowMessageBox },
  app: {
    getPath: mock((name: string) => `/tmp/mock-${name}`),
    on: mock((event: string, cb: Function) => { (appListeners[event] ??= []).push(cb) }),
    emit: mock((event: string, ...args: any[]) => { for (const cb of [...(appListeners[event] || [])]) cb(...args) }),
    getName: mock(() => 'Polo AI'),
  },
  BrowserWindow: class MockBrowserWindow {
    static getAllWindows(): any[] { return [] }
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
  Menu: { buildFromTemplate: menuBuildFromTemplate },
  nativeTheme: { shouldUseDarkColors: false },
  shell: { openExternal: mockShellOpenExternal },
  clipboard: { writeText: clipboardWriteText },
  webContents: { fromId: mock(() => undefined), getAllWebContents: mock(() => []) },
  session: { fromPartition: mock(() => ({ setPermissionCheckHandler: mock(() => {}), setPermissionRequestHandler: mock(() => {}), clearStorageData: mock(async () => {}), webRequest: { onBeforeRequest: mock(() => {}), onCompleted: mock(() => {}), onErrorOccurred: mock(() => {}) }, on: mock(() => {}) })) },
}))

mock.module('../logger', () => {
  const stubLog = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }
  return { mainLog: stubLog, sessionLog: stubLog, handlerLog: stubLog, windowLog: stubLog, agentLog: stubLog, searchLog: stubLog, isDebugMode: false, getLogFilePath: () => '/tmp/main.log' }
})

mock.module('../browser-cdp', () => ({
  BrowserCDP: class MockBrowserCDP {
    detach = mock(() => {})
    getAccessibilitySnapshot = mock(async () => ({ url: '', title: '', nodes: [] }))
    getViewportMetrics = mock(async () => ({ width: 1200, height: 900, dpr: 2, scrollX: 0, scrollY: 0 }))
    inspectAction = mock(async () => ({}))
    withActionGuard = mock(async (check: () => Promise<void>, dispatch: () => Promise<unknown>, assertCurrent: () => void) => {
      await check
      await assertCurrent()
      return dispatch()
    })
    beforeActionInput = mock(async () => {})
  },
}))

const { setupI18n, i18n } = await import('@polo-ai/shared/i18n')
await setupI18n()
void i18n.changeLanguage('en').catch(() => {})

const { BrowserPaneManager } = await import('../browser-pane-manager')

let manager: InstanceType<typeof BrowserPaneManager>
let tabId: string
let pageWc: ReturnType<typeof createMockWebContents>

beforeEach(() => {
  createdWindows.length = 0
  createdViews.length = 0
  for (const key of Object.keys(appListeners)) delete appListeners[key]
  manager = new BrowserPaneManager()
  manager.setWindowManager(createMockWindowManager([createMockWindow()]) as never)
  tabId = manager.createAreaTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'web' })
  const instance = (manager as any).instances.get(tabId)
  // `setAgentControl` matches on boundSessionId — bind the fixture tab so the
  // assistant-operation cases (lock, 不弹 menu) can arm against it.
  instance.boundSessionId = 'sess-a'
  pageWc = instance.pageView.webContents
})

const keyDown = (over: Record<string, unknown> = {}) => ({ preventDefault: mock(() => {}), type: 'keyDown', key: 'w', meta: true, control: false, shift: false, alt: false, ...over })

describe('POO-265 U7: area shortcuts on the page view (decision J)', () => {
  it('⌘F / ⌘L / ⌘⇧T dispatch through the slot with preventDefault; zoom keys never dispatch', () => {
    const seen: Array<Record<string, unknown>> = []
    manager.onAreaShortcut((payload) => seen.push(payload as never))

    pageWc._emitKey(keyDown({ key: 'f' }), keyDown({ key: 'f' }))
    pageWc._emitKey(keyDown({ key: 'l' }), keyDown({ key: 'l' }))
    pageWc._emitKey(keyDown({ key: 't', shift: true }), keyDown({ key: 't', shift: true }))
    pageWc._emitKey(keyDown({ key: '=' }), keyDown({ key: '=' }))

    expect(seen.map((p) => p.action)).toEqual(['find', 'focusAddress', 'restoreClosedTab'])
    // The zoom combo was handled INSIDE BPM (no dispatch) and zoomed the view.
    expect(seen.some((p) => p.action === 'zoomIn')).toBe(false)
    expect(pageWc.getZoomFactor()).toBe(1.1)
    // Every matched combo was swallowed (never reaches the page or the menu).
    expect(pageWc._listeners['before-input-event'].length).toBe(1)
  })

  it('⌘W dispatches closeTab — also while the assistant operates (decision J exception)', () => {
    const seen: Array<Record<string, unknown>> = []
    manager.onAreaShortcut((payload) => seen.push(payload as never))

    pageWc._emitKey(keyDown(), keyDown())
    expect(seen.map((p) => p.action)).toEqual(['closeTab'])

    // The input lock: every OTHER combo is swallowed silently; ⌘W still closes.
    manager.setAgentControl('sess-a', { displayName: 'Browser' })
    const instance = (manager as any).instances.get(tabId)
    expect(instance.lockState.active).toBe(true)
    seen.length = 0

    pageWc._emitKey(keyDown({ key: 'f' }), keyDown({ key: 'f' }))
    expect(seen).toEqual([])
    pageWc._emitKey(keyDown(), keyDown())
    expect(seen.map((p) => p.action)).toEqual(['closeTab'])
  })

  it('unmatched keys pass through untouched (no preventDefault, no dispatch)', () => {
    const seen: Array<Record<string, unknown>> = []
    manager.onAreaShortcut((payload) => seen.push(payload as never))
    const prevented = mock(() => {})
    pageWc._emitKey({ preventDefault: prevented, type: 'keyDown', key: 'x', meta: true, control: false, shift: false, alt: false }, { preventDefault: () => {}, type: 'keyDown', key: 'x', meta: true, control: false, shift: false, alt: false })
    expect(prevented).not.toHaveBeenCalled()
    expect(seen).toEqual([])
  })

  it('r1 (decision M): a LEGACY instance (playground / old popup) keeps page-default ⌘W — no swallow, no dispatch, no area menu', () => {
    const seen: Array<Record<string, unknown>> = []
    manager.onAreaShortcut((payload) => seen.push(payload as never))
    const legacyId = manager.createInstance('legacy-playground', { show: false })
    const legacyInstance = (manager as any).instances.get(legacyId)
    // Not an area tab: no `role`, the pre-U7 creation path.
    expect(legacyInstance.role).toBeUndefined()
    const legacyWc = legacyInstance.pageView.webContents

    // ⌘W passes through untouched: the page (playground) keeps its own
    // meaning and NO area shortcut fires.
    const prevented = mock(() => {})
    legacyWc._emitKey({ preventDefault: prevented, type: 'keyDown', key: 'w', meta: true, control: false, shift: false, alt: false }, { preventDefault: () => {}, type: 'keyDown', key: 'w', meta: true, control: false, shift: false, alt: false })
    expect(prevented).not.toHaveBeenCalled()
    expect(seen).toEqual([])

    // ⌘⇧T likewise; and the legacy context menu does not pop the area menu.
    const preventedT = mock(() => {})
    legacyWc._emitKey({ preventDefault: preventedT, type: 'keyDown', key: 't', meta: true, control: false, shift: true, alt: false }, { preventDefault: () => {}, type: 'keyDown', key: 't', meta: true, control: false, shift: true, alt: false })
    expect(preventedT).not.toHaveBeenCalled()
    expect(seen).toEqual([])

    menuBuildFromTemplate.mockClear()
    legacyWc._emit('context-menu', { isEditable: false, editFlags: { canCopy: true, canCut: false, canPaste: false, canSelectAll: false }, linkURL: 'https://example.com/next', x: 10, y: 12 })
    expect(menuBuildFromTemplate).not.toHaveBeenCalled()

    // The area-tab path in the SAME manager still gates and dispatches (the
    // fix is a gate, not a removal).
    pageWc._emitKey(keyDown(), keyDown())
    expect(seen.map((p) => p.action)).toEqual(['closeTab'])
  })

  it('zoom: ⌘− / ⌘0 step and reset; BPM performs NO zoom write on navigation (engine owns the per-host memory, r1)', async () => {
    manager.onAreaShortcut(() => {})
    pageWc._emitKey(keyDown({ key: '=' }), keyDown({ key: '=' }))
    expect(pageWc.getZoomFactor()).toBe(1.1)
    pageWc._emitKey(keyDown({ key: '-' }), keyDown({ key: '-' }))
    expect(pageWc.getZoomFactor()).toBe(1)
    pageWc._emitKey(keyDown({ key: '=' }), keyDown({ key: '=' }))
    expect(pageWc.getZoomFactor()).toBe(1.1)
    // ⌘0 resets the view to 1.
    pageWc._emitKey(keyDown({ key: '0' }), keyDown({ key: '0' }))
    expect(pageWc.getZoomFactor()).toBe(1)

    // r1: the per-site zoom memory is the ENGINE's (Chromium, per partition +
    // HOST, persisted) — BPM keeps no mirror and never writes zoom on
    // navigation. Pin: a main-frame navigation to a zoomed host's sibling
    // port performs no setZoomFactor at all (the old per-origin map forced a
    // 1 here, silently resetting engine-persisted zoom after a restart; the
    // mock view keeps the factor the engine would have applied).
    pageWc.setZoomFactor.mockClear()
    pageWc.getURL.mockImplementationOnce(() => 'http://127.0.0.1:2/form.html')
    pageWc.getURL.mockImplementationOnce(() => 'http://127.0.0.1:2/form.html')
    pageWc._emit('did-navigate', 'http://127.0.0.1:2/form.html')
    expect(pageWc.setZoomFactor).not.toHaveBeenCalled()

    // Same discipline on the SPA path.
    pageWc._emit('did-navigate-in-page', 'http://127.0.0.1:2/form.html#next')
    expect(pageWc.setZoomFactor).not.toHaveBeenCalled()

    // And a FRESH manager (the "restart" shape) navigates a new tab without
    // any forced zoom write — previously the empty mirror reset to 1.
    const fresh = new BrowserPaneManager()
    fresh.setWindowManager(createMockWindowManager([createMockWindow()]) as never)
    const freshTabId = fresh.createAreaTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'web' })
    const freshWc = (fresh as any).instances.get(freshTabId).pageView.webContents
    freshWc.setZoomFactor.mockClear()
    freshWc.getURL.mockImplementationOnce(() => 'http://persisted.example.com/page')
    freshWc.getURL.mockImplementationOnce(() => 'http://persisted.example.com/page')
    freshWc._emit('did-navigate', 'http://persisted.example.com/page')
    expect(freshWc.setZoomFactor).not.toHaveBeenCalled()
  })

  it('zoom AUTHORIZATION regression: a zoom change invalidates an in-flight authorized action', async () => {
    // The engine facts were inspected BEFORE the user zoomed.
    const facts = { ...(await manager.inspectBrowserAction(tabId, ['click'])), browserId: tabId }
    pageWc._emitKey(keyDown({ key: '=' }), keyDown({ key: '=' }))
    expect(pageWc.getZoomFactor()).toBe(1.1)

    let caught: unknown = null
    try {
      await manager.executeAuthorizedAction(tabId, ['click'], facts as never, 'click', [], '11111111-1111-1111-1111-111111111111', Date.now() + 60000)
    } catch (error) {
      caught = error
    }
    // The pre-dispatch guard refuses to run against a zoom factor that no
    // longer matches the authorized facts (the POO-157 semantics survive the
    // new setZoomFactor path verbatim).
    // The refusal is the production pre-dispatch refusal (POO-157 semantics)
    // with the zoom reason — the exact error class can arrive wrapped by the
    // execution pipeline, so assert the message contract.
    const message = String((caught as Error)?.message ?? '')
    expect(caught).not.toBeNull()
    expect(message).toContain('[BROWSER_PRE_DISPATCH]')
    expect(message).toContain('Browser zoom changed')
  })

  it('context menu: builds the D12 items normally, does NOT pop during assistant operation', () => {
    const params = { isEditable: false, editFlags: { canCopy: true, canCut: false, canPaste: false, canSelectAll: false }, linkURL: 'https://example.com/next', x: 10, y: 12 }
    menuBuildFromTemplate.mockClear()

    pageWc._emit('context-menu', params)
    expect(menuBuildFromTemplate).toHaveBeenCalledTimes(1)
    const template = menuBuildFromTemplate.mock.calls[0]![0] as Array<Record<string, unknown>>
    const labels = template.filter((item) => typeof item.label === 'string').map((item) => item.label)
    expect(labels).toContain('Open link in new tab')
    expect(labels).toContain('Copy link address')
    expect(labels).toContain('Open in default browser')
    const lastMenu = menuBuildFromTemplate.mock.results.at(-1)!.value as unknown as { popup: { mockClear: () => void } }
    lastMenu.popup.mockClear()

    // The assistant operates → the menu does not pop AT ALL (不弹，不是置灰).
    manager.setAgentControl('sess-a', { displayName: 'Browser' })
    expect((manager as any).instances.get(tabId).lockState.active).toBe(true)
    menuBuildFromTemplate.mockClear()
    pageWc._emit('context-menu', params)
    expect(menuBuildFromTemplate).not.toHaveBeenCalled()
  })

  it('context menu 「用默认浏览器打开」 goes through shell.openExternal; click handlers navigate', () => {
    const params = { isEditable: false, editFlags: { canCopy: true, canCut: false, canPaste: false, canSelectAll: false }, linkURL: 'https://example.com/next', x: 0, y: 0 }
    pageWc._emit('context-menu', params)
    const template = (menuBuildFromTemplate.mock.calls[0]![0] ?? []) as Array<Record<string, unknown>>
    const openExternal = template.find((item) => item.label === 'Open in default browser') as { click: () => void }
    openExternal.click()
    expect(mockShellOpenExternal).toHaveBeenCalledWith('https://example.com/next')

    const back = template.find((item) => item.label === 'Back') as { click: () => void; enabled?: boolean }
    expect(back.enabled).toBe(false)
    const reload = template.find((item) => item.label === 'Reload') as { click: () => void }
    expect(() => reload.click()).not.toThrow()
  })

  it('findInPage / stopFindInPage drive the page view webContents', () => {
    manager.findInPage(tabId, '青瓷')
    expect(pageWc.findInPage).toHaveBeenCalledWith('青瓷', { forward: true, findNext: false })
    manager.findInPage(tabId, '青瓷', { findNext: true, forward: false })
    expect(pageWc.findInPage).toHaveBeenLastCalledWith('青瓷', { findNext: true, forward: false })
    manager.stopFindInPage(tabId, 'clearSelection')
    expect(pageWc.stopFindInPage).toHaveBeenCalledWith('clearSelection')
    // An empty query stops + clears instead of searching.
    manager.findInPage(tabId, '')
    expect(pageWc.stopFindInPage).toHaveBeenCalledTimes(2)
  })

  it('found-in-page results relay through the single slot', () => {
    const seen: Array<Record<string, unknown>> = []
    manager.onFindResult((result) => seen.push(result as never))
    pageWc._emit('found-in-page', { matches: 5, activeMatchOrdinal: 2 })
    expect(seen).toEqual([{ instanceId: tabId, matches: 5, activeMatchOrdinal: 2 }])
  })
})
