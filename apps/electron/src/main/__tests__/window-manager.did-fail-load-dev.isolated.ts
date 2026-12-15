/**
 * POO-394 (FB-XZGU-CYQ2) — the did-fail-load gate on the DEV-retry branch.
 *
 * This file owns a module instance imported with VITE_DEV_SERVER_URL set, so
 * the handler's Vite-retry branch is live: a sub-frame / -3 failure must be
 * filtered BEFORE the branch (no loadURL retry), and a real main-frame failure
 * still schedules the dev-server retry loadURL. The prod-branch counterpart
 * lives in window-manager.did-fail-load.isolated.ts (env unset there).
 *
 * Run per-file (main-process tests mock electron per file — never co-run):
 * `bun test ./apps/electron/src/main/__tests__/window-manager.did-fail-load-dev.isolated.ts`
 */

import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { EventEmitter } from 'node:events'

const DEV_SERVER = 'http://127.0.0.1:5173'
// Must precede the window-manager import: the module captures the env at load.
process.env.VITE_DEV_SERVER_URL = DEV_SERVER

let nextId = 1
class FakeWindow extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), {
    id: nextId++, mainFrame: {}, isDestroyed: () => this.destroyed,
    isLoadingMainFrame: () => this.loading,
    setWindowOpenHandler() {}, send() {},
  })
  destroyed = false
  visible = false
  focused = false
  loading = false
  loads: Array<{ kind: 'loadFile' | 'loadURL'; target: string }> = []
  setTitle() {}
  loadFile(_path: string, _opts?: { query?: Record<string, string> }) {
    this.loads.push({ kind: 'loadFile', target: _path })
    return Promise.resolve()
  }
  loadURL(_url: string) {
    this.loads.push({ kind: 'loadURL', target: _url })
    return Promise.resolve()
  }
  isDestroyed() { return this.destroyed }
  isVisible() { return this.visible }
  isFocused() { return this.focused }
  show() { this.visible = true }
  focus() { this.focused = true }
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
let trusted: typeof scope | null = scope
mock.module('@polo-ai/server-core/handlers/rpc/trusted-product-space-account', () => ({
  captureTrustedSessionScope: () => trusted,
  getTrustedAccountGeneration: () => 1,
  getAccountTransitionEpoch: () => 1,
  isAccountTransitionInProgress: () => false,
  resolveTrustedProductSpaceAccountId: async () => (trusted ? scope.accountId : null),
}))
mock.module('@polo-ai/server-core/runtime/product-space-executions', () => ({
  isSwitchInProgress: () => false, isRuntimeOfflineReadOnly: () => false, isRuntimeProductSpaceRestricted: () => false,
  getRuntimeActiveProductSpace: () => (trusted ? scope.productSpaceId : null),
  isRuntimeFenceBoundToAccount: (accountId: string | null) => Boolean(trusted) && accountId === scope.accountId,
}))

const { WindowManager } = await import('../window-manager')

beforeEach(() => { trusted = scope })

function createWindow(): FakeWindow {
  const manager = new WindowManager()
  const win = manager.createWindow({ workspaceId: 'ws-dev' }) as unknown as FakeWindow
  win.loads.length = 0
  return win
}

describe('POO-394: the dev-retry branch is behind the same sub-frame / -3 gate', () => {
  it('a SUB-frame ERR_ABORTED does not schedule a dev-server retry', () => {
    const win = createWindow()
    win.webContents.emit('did-fail-load', {}, -3, '', 'about:srcdoc', false)
    expect(win.loads).toEqual([])
  })

  it('a MAIN-frame real failure still schedules the Vite retry loadURL', async () => {
    const win = createWindow()
    win.webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'file:///app/index.html', true)
    // The retry rides a 1s setTimeout.
    await new Promise((resolve) => setTimeout(resolve, 1300))
    expect(win.loads).toHaveLength(1)
    const load = win.loads[0]!
    expect(load.kind).toBe('loadURL')
    expect(load.target).toBe(`${DEV_SERVER}?${new URLSearchParams({ workspaceId: 'ws-dev' }).toString()}`)
  })
})
