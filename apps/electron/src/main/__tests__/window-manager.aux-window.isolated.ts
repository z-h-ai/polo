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
    getURL: () => this.urlToLoad,
    // POO-663 U6: the injected rename scripts, recorded for the gate tests.
    executeJavaScriptCalls: [] as string[],
    executeJavaScript: (code: string) => {
      this.webContents.executeJavaScriptCalls.push(code)
      return this.executeJavaScriptMode === 'reject'
        ? Promise.reject(new Error('injection refused'))
        : Promise.resolve(undefined)
    },
  })
  destroyed = false
  visible = false
  focused = false
  loading = false
  minimized = false
  moveTopCalls = 0
  /** POO-663 U6: the URL the page reports (loadURL mirrors the real seam). */
  urlToLoad = ''
  /** POO-663 U6: the executeJavaScript result mode (the swallowed-rejection path). */
  executeJavaScriptMode: 'resolve' | 'reject' = 'resolve'
  /**
   * POO-663 U4: the variant environment — an Electron build whose destroy()
   * ALSO delivers a `close` event. Production destroy() fires none (Electron
   * 39 d.ts); the flag exists to pin "our swap close is not a user cancel"
   * in that variant.
   */
  static emitCloseOnDestroy = false
  /** Every instance ever created (tests grab the connector auth windows). */
  static readonly created: FakeWindow[] = []
  constructor() {
    super()
    FakeWindow.created.push(this)
  }
  setTitle() {}
  loadFile() { return Promise.resolve() }
  loadURL(url: string) { this.urlToLoad = url; return Promise.resolve() }
  isDestroyed() { return this.destroyed }
  isVisible() { return this.visible }
  isFocused() { return this.focused }
  show() { this.visible = true }
  hide() { this.visible = false }
  focus() { this.focused = true }
  isMinimized() { return this.minimized }
  restore() { this.minimized = false }
  moveTop() { this.moveTopCalls += 1 }
  getBounds() { return { x: 0, y: 0, width: 1200, height: 800 } }
  destroy() {
    this.destroyed = true
    if (FakeWindow.emitCloseOnDestroy) this.emit('close', { preventDefault: () => {} })
    this.emit('closed')
  }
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

// ---------------------------------------------------------------------------
// POO-577 U4 — the connector authorization windows: first-show fronting, the
// close guard (hide now, the connect flow owns the verdict), focus-without-
// reload, and the quit-path close-all.
// ---------------------------------------------------------------------------

describe('POO-577 U4-A: connector auth windows', () => {
  function openAuthWindow(connectorId: 'feishu' | 'dingtalk' | 'wecom' = 'feishu'): { manager: InstanceType<typeof WindowManager>; win: FakeWindow } {
    const manager = new WindowManager()
    manager.openConnectorAuthWindow('https://open.feishu.cn/verify?code=x', connectorId)
    const win = FakeWindow.created[FakeWindow.created.length - 1]!
    return { manager, win }
  }

  it('首次显示即最前：ready-to-show → show+focus+moveTop，且只此一次（无常驻置顶）', () => {
    const { win } = openAuthWindow()
    expect(win.visible).toBe(false)
    win.emit('ready-to-show')
    expect(win.visible).toBe(true)
    expect(win.focused).toBe(true)
    expect(win.moveTopCalls).toBe(1)
    // `once` — a later ready-to-show does not re-front (the user's stacking wins).
    win.emit('ready-to-show')
    expect(win.moveTopCalls).toBe(1)
  })

  it('close guard 接管：guard 拦截 → preventDefault + 立即 hide（窗口消失、不销毁）', () => {
    const { manager, win } = openAuthWindow()
    let guardCalls = 0
    manager.setConnectorAuthCloseGuard('feishu', () => {
      guardCalls += 1
      return true
    })
    let prevented = 0
    win.emit('close', { preventDefault: () => { prevented += 1 } })
    expect(prevented).toBe(1)
    expect(win.visible).toBe(false)
    expect(win.destroyed).toBe(false)
    expect(guardCalls).toBe(1)
    // 'blocked' 语义与 true 相同.
    manager.setConnectorAuthCloseGuard('feishu', () => 'blocked')
    win.emit('close', { preventDefault: () => { prevented += 1 } })
    expect(prevented).toBe(2)
    expect(win.destroyed).toBe(false)
  })

  it('guard 放行或不存在 → 现状行为（不拦截）；guard 抛错按放行处理', () => {
    const { manager, win } = openAuthWindow()
    let prevented = 0
    const event = { preventDefault: () => { prevented += 1 } }
    // No guard at all.
    win.emit('close', event)
    expect(prevented).toBe(0)
    // Guard says pass.
    manager.setConnectorAuthCloseGuard('feishu', () => false)
    win.emit('close', event)
    expect(prevented).toBe(0)
    // A throwing guard must never trap the user's window — fail open.
    manager.setConnectorAuthCloseGuard('feishu', () => {
      throw new Error('guard exploded')
    })
    win.emit('close', event)
    expect(prevented).toBe(0)
  })

  it('focusConnectorAuthWindow：窗口在 → restore/show/focus/moveTop + true（含被隐藏的窗）；不在 → false', () => {
    const { manager, win } = openAuthWindow()
    win.emit('ready-to-show')
    win.hide()
    expect(manager.focusConnectorAuthWindow('feishu')).toBe(true)
    expect(win.visible).toBe(true)
    expect(win.focused).toBe(true)
    expect(win.moveTopCalls).toBeGreaterThanOrEqual(2)
    // A missing (never opened) connector answers false.
    expect(manager.focusConnectorAuthWindow('dingtalk')).toBe(false)
    // A destroyed window answers false.
    win.destroy()
    expect(manager.focusConnectorAuthWindow('feishu')).toBe(false)
  })

  it('closeConnectorAuthWindow：destroy + 注销 guard（之后 close 直接放行）', () => {
    const { manager, win } = openAuthWindow()
    manager.setConnectorAuthCloseGuard('feishu', () => true)
    manager.closeConnectorAuthWindow('feishu')
    expect(win.destroyed).toBe(true)
    // The guard died with the window — a new window closes without interception.
    manager.openConnectorAuthWindow('https://open.feishu.cn/verify?code=y', 'feishu')
    const win2 = FakeWindow.created[FakeWindow.created.length - 1]!
    let prevented = 0
    win2.emit('close', { preventDefault: () => { prevented += 1 } })
    expect(prevented).toBe(0)
  })

  it('复审 1 可见性：open+ready-to-show → visible；hide → 不可见；无窗 → false', () => {
    const { manager, win } = openAuthWindow()
    expect(manager.isConnectorAuthWindowVisible('feishu')).toBe(false)
    win.emit('ready-to-show')
    expect(manager.isConnectorAuthWindowVisible('feishu')).toBe(true)
    win.hide()
    expect(manager.isConnectorAuthWindowVisible('feishu')).toBe(false)
    expect(manager.isConnectorAuthWindowVisible('dingtalk')).toBe(false)
    win.destroy()
    expect(manager.isConnectorAuthWindowVisible('feishu')).toBe(false)
  })

  it('复审 2/3 token：destroy 保 guard；remove 按 token 归属；token 不匹配不清除', () => {
    const { manager, win } = openAuthWindow()
    const token = manager.setConnectorAuthCloseGuard('feishu', () => true)
    manager.destroyConnectorAuthWindow('feishu')
    expect(win.destroyed).toBe(true)
    // The verdict teardown keeps the registration (the flow's settle path
    // still owns the guard and disarms through the token).
    expect(manager.hasConnectorAuthCloseGuard('feishu', token)).toBe(true)
    // A foreign token (a residual session's late disarm) clears nothing.
    expect(manager.removeConnectorAuthCloseGuard('feishu', { other: true })).toBe(false)
    expect(manager.hasConnectorAuthCloseGuard('feishu', token)).toBe(true)
    // The owner's disarm works.
    expect(manager.removeConnectorAuthCloseGuard('feishu', token)).toBe(true)
    expect(manager.hasConnectorAuthCloseGuard('feishu', token)).toBe(false)
    // A stale double-disarm is a no-op.
    expect(manager.removeConnectorAuthCloseGuard('feishu', token)).toBe(false)
  })

  it('二轮 4⑥：guard 隐藏后的 ready-to-show 不复活窗口；显式 focus/重开才显示', () => {
    const { manager, win } = openAuthWindow()
    // The page self-closed BEFORE its first paint — the guard intercepts.
    manager.setConnectorAuthCloseGuard('feishu', () => true)
    win.emit('close', { preventDefault: () => {} })
    expect(manager.isConnectorAuthWindowVisible('feishu')).toBe(false)
    // The page finishes loading now: the pending ready-to-show must NOT
    // resurrect the hidden window (the verdict owns the visibility).
    win.emit('ready-to-show')
    expect(win.visible).toBe(false)
    // A deliberate show (the reopen click / the driver's page re-issue)
    // clears the mark and brings it back.
    manager.openConnectorAuthWindow('https://open.feishu.cn/verify?code=reissue', 'feishu')
    expect(win.visible).toBe(true)
    // And focus works the same way after another guard hide.
    manager.setConnectorAuthCloseGuard('feishu', () => true)
    win.emit('close', { preventDefault: () => {} })
    win.emit('ready-to-show')
    expect(win.visible).toBe(false)
    expect(manager.focusConnectorAuthWindow('feishu')).toBe(true)
    expect(win.visible).toBe(true)
  })

  it('closeAllConnectorAuthWindows：遍历 destroy，被 guard 接管的窗口也直接关（退出路径）', () => {
    const { manager, win } = openAuthWindow('feishu')
    manager.openConnectorAuthWindow('https://login.dingtalk.com/device?code=x', 'dingtalk')
    const dingtalkWin = FakeWindow.created[FakeWindow.created.length - 1]!
    manager.setConnectorAuthCloseGuard('dingtalk', () => true)
    manager.closeAllConnectorAuthWindows()
    expect(win.destroyed).toBe(true)
    expect(dingtalkWin.destroyed).toBe(true)
    expect(manager.focusConnectorAuthWindow('feishu')).toBe(false)
    expect(manager.focusConnectorAuthWindow('dingtalk')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// POO-663 U4 — swapConnectorAuthWindow: the connect flow's own window swap.
// Conservative teardown (guard registration SURVIVES — a `close` here would
// have deleted it and broken FCONN-08 后半), the swapping flag silences the
// guard for OUR close during the swap, and every open/close/close-all clears
// the flag.
// ---------------------------------------------------------------------------

describe('POO-663 U4: swapConnectorAuthWindow（保守卫销毁 + 主动换窗标志）', () => {
  function openAuthWindow(connectorId: 'feishu' | 'dingtalk' | 'wecom' = 'feishu'): { manager: InstanceType<typeof WindowManager>; win: FakeWindow } {
    const manager = new WindowManager()
    manager.openConnectorAuthWindow('https://open.feishu.cn/verify?code=x', connectorId)
    const win = FakeWindow.created[FakeWindow.created.length - 1]!
    return { manager, win }
  }

  it('验收8：swap 销毁窗口、guard 登记仍在；新窗的手动关窗仍被同一 guard 拦截', () => {
    const { manager, win } = openAuthWindow()
    const token = manager.setConnectorAuthCloseGuard('feishu', () => true)
    manager.swapConnectorAuthWindow('feishu')
    // The create-page window is gone…
    expect(win.destroyed).toBe(true)
    // …but the guard registration SURVIVED (closeConnectorAuthWindow would
    // have deleted it — the FCONN-08 trap the Plan flags).
    expect(manager.hasConnectorAuthCloseGuard('feishu', token)).toBe(true)
    // The login page re-opens a FRESH window (default position, not the old
    // bounds)…
    manager.openConnectorAuthWindow('https://open.feishu.cn/page/cli?code=login', 'feishu')
    const win2 = FakeWindow.created[FakeWindow.created.length - 1]!
    expect(win2).not.toBe(win)
    // …and its user close is judged by the SAME registration (hide, not
    // destroy — the verdict machinery stays intact).
    let prevented = 0
    win2.emit('close', { preventDefault: () => { prevented += 1 } })
    expect(prevented).toBe(1)
    expect(win2.destroyed).toBe(false)
    expect(win2.visible).toBe(false)
  })

  it('验收9：destroy 同时发 close 的变体环境里，换窗的 close 不问 guard、零拦截', () => {
    const { manager, win } = openAuthWindow()
    let guardCalls = 0
    manager.setConnectorAuthCloseGuard('feishu', () => {
      guardCalls += 1
      return true
    })
    FakeWindow.emitCloseOnDestroy = true
    try {
      manager.swapConnectorAuthWindow('feishu')
      expect(win.destroyed).toBe(true)
      // The swap's own close is NOT a user close: the guard never ran (a
      // guard verdict of true would have preventDefault'ed + hidden instead
      // of letting the window go down).
      expect(guardCalls).toBe(0)
    } finally {
      FakeWindow.emitCloseOnDestroy = false
    }
  })

  it('标志置与清：无窗 swap 也置标志（无害）；open / close / closeAll 都清', () => {
    // ① No window at all: the swap still marks the connector (harmless) and
    //    the next open clears it.
    const manager = new WindowManager()
    manager.swapConnectorAuthWindow('feishu')
    manager.openConnectorAuthWindow('https://open.feishu.cn/page/cli?code=late', 'feishu')
    const win1 = FakeWindow.created[FakeWindow.created.length - 1]!
    manager.setConnectorAuthCloseGuard('feishu', () => true)
    let prevented = 0
    win1.emit('close', { preventDefault: () => { prevented += 1 } })
    expect(prevented).toBe(1)

    // ② The settle-style close clears the flag too: re-mark via a swap, then
    //    close, RE-ARM a guard (the settle close legitimately removed the old
    //    registration), open — the fresh window's close is judged normally.
    manager.swapConnectorAuthWindow('feishu')
    manager.closeConnectorAuthWindow('feishu')
    manager.setConnectorAuthCloseGuard('feishu', () => true)
    manager.openConnectorAuthWindow('https://open.feishu.cn/page/cli?code=late2', 'feishu')
    const win2 = FakeWindow.created[FakeWindow.created.length - 1]!
    prevented = 0
    win2.emit('close', { preventDefault: () => { prevented += 1 } })
    expect(prevented).toBe(1)

    // ③ The quit path clears the WHOLE set.
    manager.swapConnectorAuthWindow('feishu')
    manager.closeAllConnectorAuthWindows()
    manager.setConnectorAuthCloseGuard('feishu', () => true)
    manager.openConnectorAuthWindow('https://open.feishu.cn/page/cli?code=late3', 'feishu')
    const win3 = FakeWindow.created[FakeWindow.created.length - 1]!
    prevented = 0
    win3.emit('close', { preventDefault: () => { prevented += 1 } })
    expect(prevented).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// POO-663 U6 — the auth-window bot-name rewrite: ONLY the feishu window,
// ONLY on the create page (host + exact path), both main-frame load signals,
// and a rejected injection must stay silent.
// ---------------------------------------------------------------------------

describe('POO-663 U6: 授权窗改名注入门控', () => {
  function openAuthWindow(connectorId: 'feishu' | 'dingtalk' | 'wecom' = 'feishu'): { manager: InstanceType<typeof WindowManager>; win: FakeWindow } {
    const manager = new WindowManager()
    manager.openConnectorAuthWindow('https://open.feishu.cn/verify?code=x', connectorId)
    const win = FakeWindow.created[FakeWindow.created.length - 1]!
    return { manager, win }
  }

  it('feishu 窗挂两个主框架事件；创建页 URL 触发脚本（dom-ready 与 did-finish-load 各一次）', () => {
    const { manager, win } = openAuthWindow()
    expect(manager).toBeDefined()
    // The verify page (opened above) is NOT the create page: nothing injected.
    win.webContents.emit('dom-ready')
    win.webContents.emit('did-finish-load')
    expect(win.webContents.executeJavaScriptCalls).toHaveLength(0)
    // The page navigates to the create page → both signals inject the script.
    win.loadURL('https://open.feishu.cn/page/cli?code=create')
    win.webContents.emit('dom-ready')
    win.webContents.emit('did-finish-load')
    expect(win.webContents.executeJavaScriptCalls).toHaveLength(2)
    expect(win.webContents.executeJavaScriptCalls[0]).toContain('的飞书 CLI')
  })

  it('accounts.feishu.cn 登录页与 dingtalk 窗不注入；Lark 域创建页注入（白名单同形）', () => {
    const { manager, win } = openAuthWindow()
    win.loadURL('https://accounts.feishu.cn/oauth/v1/device/verify?code=x')
    win.webContents.emit('dom-ready')
    win.webContents.emit('did-finish-load')
    expect(win.webContents.executeJavaScriptCalls).toHaveLength(0)

    manager.openConnectorAuthWindow('https://login.dingtalk.com/device?code=x', 'dingtalk')
    const dingtalkWin = FakeWindow.created[FakeWindow.created.length - 1]!
    dingtalkWin.webContents.emit('dom-ready')
    dingtalkWin.webContents.emit('did-finish-load')
    expect(dingtalkWin.webContents.executeJavaScriptCalls).toHaveLength(0)

    // A Lark-domain create page is the SAME official-host shape — close the
    // old feishu window first so a FRESH one (with the listeners) opens.
    manager.closeConnectorAuthWindow('feishu')
    manager.openConnectorAuthWindow('https://open.larksuite.com/page/cli?code=create', 'feishu')
    const larkWin = FakeWindow.created[FakeWindow.created.length - 1]!
    larkWin.webContents.emit('did-finish-load')
    expect(larkWin.webContents.executeJavaScriptCalls).toHaveLength(1)
  })

  it('executeJavaScript reject 不产生未处理拒绝（注入失败静默，连接不受影响）', async () => {
    const { win } = openAuthWindow()
    win.loadURL('https://open.feishu.cn/page/cli?code=create')
    win.executeJavaScriptMode = 'reject'
    win.webContents.emit('dom-ready')
    // Let the rejected promise settle — the WindowManager wiring swallows it
    // (void applyFeishuBotNameDefault), so nothing throws and no unhandled
    // rejection escapes this test.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(win.webContents.executeJavaScriptCalls).toHaveLength(1)
    win.executeJavaScriptMode = 'resolve'
  })
})
