/**
 * POO-467 整合修复二轮 — the WindowManager focus-source wiring contract
 * (setWindowFocusListener / getFocusedWindowIds), the seam the session
 * layer's attention set (失焦＝不看了) is fed from:
 *
 *  - focus / blur / closed each push through the listener EXACTLY ONCE,
 *    with the window's webContents.id (closed arrives as focused=false —
 *    attention gone; ownership tokens are a session-layer concern);
 *  - the manager's own focusedWindows set updates UNCONDITIONALLY, so
 *    transitions that fire BEFORE the listener is wired (during bootstrap)
 *    are never lost — the index.ts wiring seeds the session layer from
 *    getFocusedWindowIds and receives nothing double;
 *  - after 'closed' the window leaves the seed set.
 *
 * Run: `bun test apps/electron/src/main/__tests__/window-manager.focus-listener.isolated.ts`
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

describe('POO-467 整合修复二轮: window-manager focus-source wiring (setWindowFocusListener)', () => {
  it('focus / blur / closed each push through the listener exactly once; closed arrives as focused=false', () => {
    const manager = new WindowManager()
    const win = manager.createWindow({ workspaceId: 'ws-a' }) as unknown as FakeWindow
    const wcId = win.webContents.id

    // Wiring happens after bootstrap (index.ts) — nothing pushed yet, and the
    // listener receives no synthetic replay of the manager's own state.
    const events: Array<[number, boolean]> = []
    manager.setWindowFocusListener((id, focused) => events.push([id, focused]))
    expect(events).toHaveLength(0)

    win.emit('focus')
    expect(events).toEqual([[wcId, true]])
    win.emit('blur')
    expect(events).toEqual([[wcId, true], [wcId, false]])
    // Window closed — the 'closed' event pushes focused=false exactly once
    // (attention gone; no separate blur push from destroy itself).
    win.destroy()
    expect(events).toEqual([[wcId, true], [wcId, false], [wcId, false]])
    // The closed window also left the manager's own seed set.
    expect(manager.getFocusedWindowIds()).not.toContain(wcId)
  })

  it('pre-wiring transitions are recorded unconditionally and seed via getFocusedWindowIds (bootstrap seeding path)', () => {
    const manager = new WindowManager()
    const winA = manager.createWindow({ workspaceId: 'ws-a' }) as unknown as FakeWindow
    const winB = manager.createWindow({ workspaceId: 'ws-b' }) as unknown as FakeWindow
    const idA = winA.webContents.id
    const idB = winB.webContents.id

    // Windows focused BEFORE the listener is wired — the manager's own set
    // records them so the post-bootstrap seeding loses nothing.
    winA.emit('focus')
    winB.emit('focus')
    expect(manager.getFocusedWindowIds()).toEqual([idA, idB])

    // Wire the listener (index.ts): no double push for the already-focused
    // windows — the wiring seeds the session layer from getFocusedWindowIds.
    const events: Array<[number, boolean]> = []
    manager.setWindowFocusListener((id, focused) => events.push([id, focused]))
    expect(manager.getFocusedWindowIds()).toEqual([idA, idB])
    expect(events).toHaveLength(0)

    // Live transitions flow through from now on; blur only drops one window.
    winB.emit('blur')
    expect(events).toEqual([[idB, false]])
    expect(manager.getFocusedWindowIds()).toEqual([idA])
  })
})
