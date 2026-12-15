/**
 * POO-394 (FB-XZGU-CYQ2) — the main window's did-fail-load fallback gate,
 * isolated happy coverage over the PRODUCTION WindowManager.createWindow
 * handler:
 *
 * - a SUB-frame load failure (notably the project HTML preview's sandboxed
 *   iframe, whose empty→real srcdoc swap cancels its own first about:srcdoc
 *   load with net::ERR_ABORTED) must NOT trigger the recovery loadFile —
 *   before the fix it reloaded the whole app to Home;
 * - a MAIN-frame ERR_ABORTED (-3) is a superseded load, not a failure — no
 *   recovery either;
 * - a MAIN-frame real failure (-6) still rides the production fallback:
 *   loadFile('renderer/index.html', { query: { workspaceId } }).
 *
 * Run per-file (main-process tests mock electron per file — never co-run):
 * `bun test ./apps/electron/src/main/__tests__/window-manager.did-fail-load.isolated.ts`
 */

import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { EventEmitter } from 'node:events'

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
  /** POO-394: every recovery/navigation load recorded here (test-installed spy). */
  loads: Array<{ kind: 'loadFile' | 'loadURL'; target: string; query?: Record<string, string> }> = []
  setTitle() {}
  loadFile(_path: string, opts?: { query?: Record<string, string> }) {
    this.loads.push({ kind: 'loadFile', target: _path, query: opts?.query })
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
// Prod branch: VITE_DEV_SERVER_URL must be UNSET here (the dev-retry branch is
// covered by window-manager.did-fail-load-dev.isolated.ts, which imports its
// own module instance with the env set).
process.env.VITE_DEV_SERVER_URL = ''

const { WindowManager } = await import('../window-manager')

beforeEach(() => { trusted = scope; process.env.VITE_DEV_SERVER_URL = '' })

function createWindow(): FakeWindow {
  const manager = new WindowManager()
  const win = manager.createWindow({ workspaceId: 'ws-fix' }) as unknown as FakeWindow
  // The initial createWindow load already recorded one loadFile — drop it so
  // every assertion below counts only the handler's reactions.
  win.loads.length = 0
  return win
}

function emitFailLoad(
  win: FakeWindow,
  errorCode: number,
  isMainFrame: boolean,
  errorDescription = '',
  url = 'about:srcdoc',
): void {
  win.webContents.emit('did-fail-load', {}, errorCode, errorDescription, url, isMainFrame)
}

describe('POO-394: the main-window did-fail-load recovery only fires for real main-frame failures', () => {
  it('a SUB-frame ERR_ABORTED (-3, the project HTML preview srcdoc swap) does NOT reload the app', () => {
    const win = createWindow()
    emitFailLoad(win, -3, false, '')
    expect(win.loads).toEqual([])
  })

  it('a SUB-frame real failure (-6) does NOT reload the app either', () => {
    const win = createWindow()
    emitFailLoad(win, -6, false, 'ERR_FILE_NOT_FOUND')
    expect(win.loads).toEqual([])
  })

  it('a MAIN-frame ERR_ABORTED (-3) is a superseded load, not a failure — no reload', () => {
    const win = createWindow()
    emitFailLoad(win, -3, true, '', 'file:///app/index.html')
    expect(win.loads).toEqual([])
  })

  it('a MAIN-frame real failure (-6) still rides the production fallback loadFile(index.html)', async () => {
    const win = createWindow()
    emitFailLoad(win, -6, true, 'ERR_FILE_NOT_FOUND', 'file:///app/index.html')
    // The handler's else-branch runs synchronously.
    await Promise.resolve()
    expect(win.loads).toHaveLength(1)
    const load = win.loads[0]!
    expect(load.kind).toBe('loadFile')
    expect(load.target).toContain('renderer')
    expect(load.target.endsWith('index.html')).toBe(true)
    expect(load.query).toEqual({ workspaceId: 'ws-fix' })
  })
})
