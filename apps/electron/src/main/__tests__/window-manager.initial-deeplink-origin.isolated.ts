/**
 * POO-433 (BUG-002) review L-C① — the `window=` new-window hand-off: when
 * WindowManager relays an `initialDeepLink` to the fresh renderer
 * (window-manager.ts ready-to-show → deeplink:navigate push), the payload must
 * carry the origin the link entered main with. Dropping the field would make
 * every new window's payload read as 'external', silently clamping an
 * allow-all default down to `ask` for the app's own internal links
 * (SidebarMenu「新窗口新对话」). Proven contracts:
 * - initialDeepLinkOrigin 'internal' → payload origin 'internal';
 * - no initialDeepLinkOrigin (e.g. the app-internal open-session-in-new-window
 *   handler) → payload origin 'external' (fail safe).
 */
import { describe, expect, it, mock } from 'bun:test'
import { EventEmitter } from 'node:events'

let nextId = 100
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
  setTitle() {}
  loadFile() { return Promise.resolve() }
  loadURL() { return Promise.resolve() }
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
mock.module('../logger', () => ({
  windowLog: { info() {}, warn() {}, error() {} },
  // deep-link.ts (dynamically imported by the ready-to-show relay) logs via mainLog.
  mainLog: { info() {}, warn() {}, error() {}, debug() {} },
}))
mock.module('../webview-security', () => ({
  installWebviewSecurityHandlers() {},
  setWebviewScopeResolver() {},
  setPaymentCenterPolicy() {},
  setPaymentCenterPartitionRegistrar() {},
  setAdminConsolePolicy() {},
  setAdminConsoleDownloadInstaller() {},
}))
mock.module('@polo-ai/shared/config', () => ({ getWorkspaceByNameOrId: () => ({ name: 'runtime' }) }))
mock.module('@polo-ai/server-core/handlers/rpc/trusted-product-space-account', () => ({
  captureTrustedSessionScope: () => null,
  getTrustedAccountGeneration: () => 1,
  getAccountTransitionEpoch: () => 1,
  isAccountTransitionInProgress: () => false,
  resolveTrustedProductSpaceAccountId: async () => null,
  // Consumed by webview-security / browser-pane-manager chains in the import
  // graph — inert here.
  getSyncTrustedProductSpaceAccountState: () => ({ status: 'unknown' }),
  captureCompleteTrustedSessionScopeToken: () => null,
  isTrustedSessionScopeTokenCurrent: () => false,
}))
mock.module('@polo-ai/server-core/runtime/product-space-executions', () => ({
  isSwitchInProgress: () => false, isRuntimeOfflineReadOnly: () => false, isRuntimeProductSpaceRestricted: () => false,
  getRuntimeActiveProductSpace: () => null,
  isRuntimeFenceBoundToAccount: () => false,
}))

const { WindowManager } = await import('../window-manager')
const { RPC_CHANNELS } = await import('../../shared/types')

interface PushedNavigation {
  channel: string
  payload: Record<string, unknown>
}

/** Creates a window with an initial deep link and captures its direct pushes. */
async function captureInitialDeepLinkPayload(options: {
  initialDeepLink: string
  initialDeepLinkOrigin?: 'external' | 'internal'
}): Promise<PushedNavigation | null> {
  const manager = new WindowManager()
  const sent: PushedNavigation[] = []
  const window = manager.createWindow({
    workspaceId: 'runtime-a',
    initialDeepLink: options.initialDeepLink,
    ...(options.initialDeepLinkOrigin !== undefined ? { initialDeepLinkOrigin: options.initialDeepLinkOrigin } : {}),
  })
  const webContents = window.webContents as unknown as EventEmitter & { send: (...args: unknown[]) => void }
  webContents.send = (channel: unknown, ...args: unknown[]) => {
    sent.push({ channel: String(channel), payload: args[0] as Record<string, unknown> })
  }

  window.emit('ready-to-show')
  // The relay waits did-finish-load/ready-to-show + 100ms for React mount.
  await new Promise(resolve => setTimeout(resolve, 350))

  return sent.find(push => push.channel === RPC_CHANNELS.deeplink.NAVIGATE) ?? null
}

describe('initialDeepLink → deeplink:navigate payload origin (POO-433 review L-C①)', () => {
  it('relays initialDeepLinkOrigin internal as payload origin internal', async () => {
    const pushed = await captureInitialDeepLinkPayload({
      initialDeepLink: 'poloai://action/new-session',
      initialDeepLinkOrigin: 'internal',
    })

    expect(pushed).not.toBeNull()
    expect(pushed!.payload.action).toBe('new-session')
    expect(pushed!.payload.origin).toBe('internal')
  })

  it('defaults the payload origin to external when the createWindow caller names none', async () => {
    const pushed = await captureInitialDeepLinkPayload({
      initialDeepLink: 'poloai://action/new-session?input=hi',
    })

    expect(pushed).not.toBeNull()
    expect(pushed!.payload.action).toBe('new-session')
    expect(pushed!.payload.origin).toBe('external')
  })
})
