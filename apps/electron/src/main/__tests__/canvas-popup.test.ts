/**
 * POO-135 验收修复 (SB-CANVAS-OUT) — CanvasPopupManager state-machine tests;
 * POO-265 U5: mocks completed (the baseline file could not even LOAD: the
 * electron mock exported neither `BrowserView` nor `dialog`, and the fake
 * window manager exposed `registerAuxWindow` — the real manager calls
 * `registerAuxRenderer(view.webContentsId, host, workspaceId)`) and the
 * assertions aligned with production:
 * - the POPUP window is an empty BrowserWindow (880×720) that RECEIVES the
 *   carrier BrowserView; canvas-popout.html is loaded by the VIEW's
 *   webContents, not by the window (`win.loadFile` is never called);
 * - `ready-to-show` is not part of the flow — `detachToPopup` shows the
 *   window itself;
 * - `mountToHost` (the generalized embed entry, decision I) — carrier
 *   creation/reuse, app replacement, unmount/remount guest preservation,
 *   and the U6 host extension point staying fail-closed.
 *
 * Deep recovery / occlusion / account-transition cases live in
 * canvas-popup-manager.isolated.ts.
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test'

delete process.env.VITE_DEV_SERVER_URL

let sequence = 100
const createdWindows: any[] = []
const createdViews: any[] = []
const genUiRegistrations = new Map<number, string>()

function createMockWebContents() {
  return {
    id: ++sequence,
    isDestroyed: mock(() => false),
    setWindowOpenHandler: mock((_handler: any) => {}),
    loadURL: mock(async (_url: string) => {}),
    loadFile: mock(async (_path: string, _opts?: unknown) => {}),
    on: mock((_event: string, _cb: Function) => {}),
    off: mock((_event: string, _cb: Function) => {}),
    close: mock((_opts?: unknown) => {}),
  }
}

function createMockView() {
  return {
    webContents: createMockWebContents(),
    setBounds: mock((_bounds: any) => {}),
  }
}

function createMockWindow(opts?: any) {
  const win: any = {
    webContents: createMockWebContents(),
    isDestroyed: mock(() => false),
    isMinimized: mock(() => false),
    getContentSize: mock(() => [880, 720]),
    addBrowserView: mock((_view: any) => { (win.views ??= []).push(_view) }),
    removeBrowserView: mock((view: any) => { win.views = (win.views ?? []).filter((v: any) => v !== view) }),
    views: [],
    show: mock(() => {}),
    hide: mock(() => {}),
    focus: mock(() => {}),
    on: mock((_event: string, _cb: Function) => {}),
    off: mock((_event: string, _cb: Function) => {}),
    once: mock((_event: string, _cb: Function) => {}),
    close: mock(() => {}),
    destroy: mock(() => {}),
    _ctorOpts: opts,
  }
  return win
}

mock.module('electron', () => ({
  app: { getPath: mock((name: string) => `/tmp/mock-${name}`), getName: mock(() => 'Polo AI') },
  BrowserWindow: class MockBrowserWindow {
    constructor(opts?: any) {
      Object.assign(this, createMockWindow(opts))
      createdWindows.push(this)
    }
  },
  BrowserView: class MockBrowserView {
    constructor(_opts?: any) {
      Object.assign(this, createMockView())
      createdViews.push(this)
    }
  },
  nativeTheme: { shouldUseDarkColors: false },
  dialog: { showMessageBox: mock(async (_options: any) => ({ response: 1 })) },
  ipcMain: { handle: mock(() => {}), on: mock(() => {}) },
}))

mock.module('../webview-security', () => ({
  registerGenUiCarrier: (id: number, session: string) => { genUiRegistrations.set(id, session) },
  unregisterGenUiCarrier: (id: number) => { genUiRegistrations.delete(id) },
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

const { CanvasPopupManager } = await import('../canvas-popup-manager')
// The REAL scope modules (same as canvas-popup-manager.isolated.ts): the
// carrier scope gate must see the signed-out baseline it checks for.
const { setSyncTrustedProductSpaceAccountId } = await import('@polo-ai/server-core/handlers/rpc/trusted-product-space-account')
const { setRuntimeActiveProductSpace } = await import('@polo-ai/server-core/runtime/product-space-executions')

const APP = { appId: 'app-1', title: 'Weather Card', indexPath: '/bundles/app-1/index.html', version: 3 }
const BOUNDS = { x: 10, y: 50, width: 450, height: 700 }

function createFakeWindowManager() {
  const scopes = new Map<number, unknown>()
  return {
    scopes,
    registerAuxRenderer: mock((wcId: number, _host: unknown, wsId: unknown) => { scopes.set(wcId, wsId) }),
    unregisterAuxRenderer: mock((wcId: number) => { scopes.delete(wcId) }),
  }
}

let manager: InstanceType<typeof CanvasPopupManager>
let windowManager: ReturnType<typeof createFakeWindowManager>
let states: Array<{ sessionId: string; poppedOut: boolean; isVisible: boolean }>
let host: any

beforeEach(() => {
  setSyncTrustedProductSpaceAccountId(null)
  setRuntimeActiveProductSpace(null)
  createdWindows.length = 0
  createdViews.length = 0
  genUiRegistrations.clear()
  manager = new CanvasPopupManager()
  windowManager = createFakeWindowManager()
  manager.setWindowManager(windowManager as any)
  states = []
  manager.onStateChanged((s) => states.push(s))
  host = createMockWindow()
})

describe('CanvasPopupManager', () => {
  it('mountToHost creates the carrier BrowserView loading canvas-popout.html with the app query', async () => {
    await manager.mountToHost('sess-1', APP, host, 'ws-main', BOUNDS)
    // One carrier view, registered as a GenUi carrier and scoped into the
    // workspace map — keyed by the VIEW's webContents id (not the window's).
    expect(createdViews).toHaveLength(1)
    const view = createdViews[0]!
    expect(genUiRegistrations.get(view.webContents.id)).toBe('sess-1')
    expect(windowManager.scopes.get(view.webContents.id)).toBe('ws-main')
    expect(view.webContents.setWindowOpenHandler).toHaveBeenCalled()
    // The carrier page loads into the VIEW, never into the host window.
    expect(view.webContents.loadFile).toHaveBeenCalledTimes(1)
    const [path, loadOpts] = view.webContents.loadFile.mock.calls[0] as [string, { search: string }]
    expect(path).toContain('canvas-popout.html')
    const query = new URLSearchParams(loadOpts.search)
    expect(query.get('sessionId')).toBe('sess-1')
    expect(JSON.parse(query.get('app')!)).toEqual(APP)
    // Mounted into the host at the reported bounds.
    expect(host.views).toContain(view)
    expect((view.setBounds.mock.calls.at(-1) as unknown[])[0]).toEqual(BOUNDS)
    expect(manager.isPoppedOut('sess-1')).toBe(false)
    manager.destroyAll()
  })

  it('re-mounting with the SAME app reuses the carrier — the guest never remounts', async () => {
    await manager.mountToHost('sess-1', APP, host, 'ws-main', BOUNDS)
    const first = createdViews[0]!
    manager.unembed('sess-1')
    expect(host.views).not.toContain(first)
    await manager.mountToHost('sess-1', APP, host, 'ws-main', BOUNDS)
    expect(createdViews).toHaveLength(1)
    expect(host.views).toContain(first)
    manager.destroyAll()
  })

  it('mounting a DIFFERENT app destroys the old carrier and loads the new bundle', async () => {
    await manager.mountToHost('sess-1', APP, host, 'ws-main', BOUNDS)
    const first = createdViews[0]!
    const newer = { ...APP, appId: 'app-2', indexPath: '/bundles/app-2/index.html', version: 4 }
    await manager.mountToHost('sess-1', newer, host, 'ws-main', BOUNDS)
    expect(createdViews).toHaveLength(2)
    expect(first.webContents.close).toHaveBeenCalled()
    expect(genUiRegistrations.has(first.webContents.id)).toBe(false)
    const [path] = (createdViews[1]!.webContents.loadFile.mock.calls[0]) as [string]
    expect(path).toContain('canvas-popout.html')
    manager.destroyAll()
  })

  it('mountToHost is refused for a FOREIGN window (the U6 host extension point stays fail-closed)', async () => {
    await manager.mountToHost('sess-1', APP, host, 'ws-main', BOUNDS)
    const foreign = createMockWindow()
    await expect(manager.mountToHost('sess-1', APP, foreign, 'ws-main', BOUNDS)).rejects.toThrow('Canvas belongs to another window or workspace')
    // Foreign workspace is refused too.
    await expect(manager.mountToHost('sess-1', APP, host, 'ws-other', BOUNDS)).rejects.toThrow('Canvas belongs to another window or workspace')
    expect(createdViews).toHaveLength(1)
    manager.destroyAll()
  })

  it('detachToPopup creates an 880×720 popup and MOVES the carrier view into it (alignment with production)', async () => {
    await manager.mountToHost('sess-1', APP, host, 'ws-main', BOUNDS)
    const view = createdViews[0]!
    manager.detachToPopup('sess-1')
    expect(createdWindows).toHaveLength(1)
    const popup = createdWindows[0]!
    expect(popup._ctorOpts.width).toBe(880)
    expect(popup._ctorOpts.height).toBe(720)
    expect(popup._ctorOpts.minWidth).toBe(480)
    expect(popup._ctorOpts.minHeight).toBe(360)
    expect(popup._ctorOpts.title).toBe('Weather Card')
    expect(popup._ctorOpts.autoHideMenuBar).toBe(true)
    // The BASELINE file asserted webPreferences.webviewTag here; production
    // creates the popup window WITHOUT webPreferences — the carrier
    // BrowserView owns them (webviewTag on the view's own loader).
    // The popup window shows itself (no ready-to-show listener in production).
    expect(popup.show).toHaveBeenCalled()
    expect(popup.focus).toHaveBeenCalled()
    // The window never loads anything itself; the carrier VIEW moves in.
    expect(popup.views).toContain(view)
    expect(view.webContents.loadFile).toHaveBeenCalledTimes(1) // unchanged from mountToHost
    expect(manager.isPoppedOut('sess-1')).toBe(true)
    manager.destroyAll()
  })

  it('re-detach on a live popup is mutually exclusive: focuses instead of a second window', async () => {
    await manager.mountToHost('sess-1', APP, host, 'ws-main', BOUNDS)
    manager.detachToPopup('sess-1')
    const popup = createdWindows[0]!
    manager.detachToPopup('sess-1')
    expect(createdWindows).toHaveLength(1)
    expect(popup.show).toHaveBeenCalled()
    expect(popup.focus).toHaveBeenCalled()
    manager.destroyAll()
  })

  it('attachFromPopup closes the popup and returns the carrier (destroy frees the popup)', async () => {
    await manager.mountToHost('sess-1', APP, host, 'ws-main', BOUNDS)
    manager.detachToPopup('sess-1')
    const popup = createdWindows[0]!
    manager.attachFromPopup('sess-1')
    expect(popup.destroy).toHaveBeenCalled()
    expect(manager.isPoppedOut('sess-1')).toBe(false)
    expect(states.at(-1)).toEqual({ sessionId: 'sess-1', poppedOut: false, isVisible: true })
    manager.destroyAll()
  })

  it('attachFromPopup without an entry is a silent no-op (production returns before emitting)', () => {
    // The baseline file asserted a reconciling broadcast here; production
    // `attachFromPopup` returns early when there is no entry — there is no
    // carrier to reconcile, so no state event fires.
    manager.attachFromPopup('sess-unknown')
    expect(states).toEqual([])
  })

  it('focus shows a detached popup; an unknown session is a no-op', async () => {
    await manager.mountToHost('sess-1', APP, host, 'ws-main', BOUNDS)
    manager.detachToPopup('sess-1')
    const popup = createdWindows[0]!
    manager.focus('sess-1')
    expect(popup.show).toHaveBeenCalled()
    expect(popup.focus).toHaveBeenCalled()
    manager.focus('sess-unknown')
    expect(createdWindows).toHaveLength(1)
    manager.destroyAll()
  })

  it('destroyAll closes every popup and frees every carrier (app-quit reconciliation)', async () => {
    await manager.mountToHost('s1', APP, host, 'ws-main', BOUNDS)
    const otherHost = createMockWindow()
    await manager.mountToHost('s2', { ...APP, appId: 'app-2' }, otherHost, 'ws-main', BOUNDS)
    manager.detachToPopup('s1')
    expect(createdWindows).toHaveLength(1)
    manager.destroyAll()
    for (const view of createdViews) expect(view.webContents.close).toHaveBeenCalled()
    expect([...genUiRegistrations.keys()]).toEqual([]) // no carrier registrations leaked
    expect(manager.isPoppedOut('s1')).toBe(false)
    expect(manager.isPoppedOut('s2')).toBe(false)
  })
})
