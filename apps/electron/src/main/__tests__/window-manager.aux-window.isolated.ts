/**
 * POO-265 U6 (decision G) — the WindowManager aux-window contract:
 *
 *  - `getWindowByWorkspace` NEVER resolves an aux window (a browser-area
 *    independent window or canvas popup must not be mistaken for the
 *    workspace's main window — notifications and sidebar-host lookups);
 *  - `registerAuxWindow` records the OWNING main window and the area-popout
 *    marker; `getOwnerMainWindowFor` resolves it (menu pushes aimed at an aux
 *    window forward to the owner);
 *  - `getAllWindowsForWorkspace` still lists aux windows of the workspace
 *    (they are broadcast targets), but `getWindowByWorkspace` stays main-only.
 *  - r1 (review M1): `getWindowStates()` (the persistence snapshot) also
 *    excludes aux windows — a carrier saved as `type: 'main'` would restore a
 *    duplicate main window on the next launch.
 */

import { describe, expect, it, mock } from 'bun:test'
import { EventEmitter } from 'node:events'

let nextId = 1
class FakeWindow extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), {
    id: nextId++, mainFrame: {}, isDestroyed: () => this.destroyed,
    isLoadingMainFrame: () => this.loading,
    setWindowOpenHandler() {}, send() {},
    getURL: () => '',
  })
  destroyed = false
  visible = false
  focused = false
  loading = false
  setTitle() {}
  loadFile() { return Promise.resolve() }
  loadURL() { return Promise.resolve() }
  isDestroyed() { return this.destroyed }
  isVisible() { return this.visible }
  isFocused() { return this.focused }
  show() { this.visible = true }
  focus() { this.focused = true }
  getBounds() { return { x: 0, y: 0, width: 1200, height: 800 } }
  destroy() { this.destroyed = true; this.emit('closed') }
}
mock.module('electron', () => ({
  BrowserWindow: FakeWindow,
  shell: {},
  Menu: {},
  nativeTheme: new EventEmitter(),
  app: { getName: () => 'Polo AI', isPackaged: true },
  session: { fromPartition: () => { throw new Error('electron session is not available in this test') } },
}))
mock.module('../logger', () => ({ windowLog: { info() {}, warn() {}, error() {} } }))
mock.module('../webview-security', () => ({
  installWebviewSecurityHandlers() {},
  setWebviewScopeResolver() {},
  setPaymentCenterPolicy() {},
  setPaymentCenterPartitionRegistrar() {},
  // POO-326 U5: window-manager also injects the admin console gate policy at
  // install time — inert in this test (the real gate is never installed).
  setAdminConsolePolicy() {},
  setAdminConsoleDownloadInstaller() {},
}))
mock.module('@polo-ai/shared/config', () => ({ getWorkspaceByNameOrId: () => ({ name: 'runtime' }) }))
const scope = { accountId: 'account-a', productSpaceId: 'enterprise-a' }
mock.module('@polo-ai/server-core/handlers/rpc/trusted-product-space-account', () => ({
  captureTrustedSessionScope: () => scope,
  getTrustedAccountGeneration: () => 1,
  getAccountTransitionEpoch: () => 1,
  isAccountTransitionInProgress: () => false,
  resolveTrustedProductSpaceAccountId: async () => scope.accountId,
}))
mock.module('@polo-ai/server-core/runtime/product-space-executions', () => ({
  isSwitchInProgress: () => false, isRuntimeOfflineReadOnly: () => false, isRuntimeProductSpaceRestricted: () => false,
  getRuntimeActiveProductSpace: () => scope.productSpaceId,
  isRuntimeFenceBoundToAccount: () => true,
}))
const { WindowManager } = await import('../window-manager')

describe('POO-265 U6: aux windows are not main windows (decision G)', () => {
  it('getWindowByWorkspace excludes aux windows and keeps resolving the main window', () => {
    const manager = new WindowManager()
    const main = manager.createWindow({ workspaceId: 'ws-a' })
    const carrier = new FakeWindow()
    manager.registerAuxWindow(carrier as unknown as Electron.BrowserWindow, 'ws-a', { areaPopout: true })

    expect(manager.getWindowByWorkspace('ws-a')).toBe(main)
    // The aux window IS still a broadcast target for the workspace…
    expect(manager.getAllWindowsForWorkspace('ws-a')).toContain(carrier as unknown as Electron.BrowserWindow)
    // …but the workspace's main-window answer never flips to it.
    expect(manager.getWindowByWorkspace('ws-a')).not.toBe(carrier)
  })

  it('registerAuxWindow records the owner main window; getOwnerMainWindowFor resolves it (and null for a main window)', () => {
    const manager = new WindowManager()
    const main = manager.createWindow({ workspaceId: 'ws-a' })
    const carrier = new FakeWindow()
    const popup = new FakeWindow()

    manager.registerAuxWindow(carrier as unknown as Electron.BrowserWindow, 'ws-a', {
      ownerWindow: main as unknown as Electron.BrowserWindow,
      areaPopout: true,
    })
    // The canvas popup chain passes no options — no owner recorded.
    manager.registerAuxWindow(popup as unknown as Electron.BrowserWindow, 'ws-a')

    expect(manager.getOwnerMainWindowFor(carrier.webContents.id)).toBe(main)
    expect(manager.getOwnerMainWindowFor(popup.webContents.id)).toBeNull()
    // A MAIN window's own webContents is never "owned by" anything.
    expect(manager.getOwnerMainWindowFor(main.webContents.id)).toBeNull()
    expect(manager.getOwnerMainWindowFor(99999)).toBeNull()
  })

  it('a dead owner resolves to null (the forward must not target a destroyed window)', () => {
    const manager = new WindowManager()
    const main = manager.createWindow({ workspaceId: 'ws-a' })
    const carrier = new FakeWindow()
    manager.registerAuxWindow(carrier as unknown as Electron.BrowserWindow, 'ws-a', {
      ownerWindow: main as unknown as Electron.BrowserWindow,
      areaPopout: true,
    })
    main.destroy()
    expect(manager.getOwnerMainWindowFor(carrier.webContents.id)).toBeNull()
  })

  it('getWindowByWorkspace with ONLY aux windows alive returns null (no aux window inherits the main-window role)', () => {
    const manager = new WindowManager()
    const carrier = new FakeWindow()
    manager.registerAuxWindow(carrier as unknown as Electron.BrowserWindow, 'ws-a', { areaPopout: true })
    expect(manager.getWindowByWorkspace('ws-a')).toBeNull()
  })

  it('r1 (review M1): getWindowStates() never persists an aux carrier as a main window', () => {
    const manager = new WindowManager()
    const main = manager.createWindow({ workspaceId: 'ws-a' })
    const carrier = new FakeWindow()
    manager.registerAuxWindow(carrier as unknown as Electron.BrowserWindow, 'ws-a', { areaPopout: true })

    const states = manager.getWindowStates()
    // Exactly the MAIN window survives into the persistence snapshot — the
    // carrier (which shares the workspace id) must not come back as a second
    // `type: 'main'` entry, or the next launch restores a duplicate window.
    expect(states).toHaveLength(1)
    expect(states[0]!.type).toBe('main')
    expect(states[0]!.workspaceId).toBe('ws-a')
    // And it is the main window's bounds, not the carrier's.
    expect(states[0]!.bounds).toEqual(main.getBounds())
  })
})
