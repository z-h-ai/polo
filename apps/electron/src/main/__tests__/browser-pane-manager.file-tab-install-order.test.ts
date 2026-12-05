/**
 * POO-265 U8a r1 (suggestion 4a) — the file-tab session's install order.
 *
 * `fileTabSessionInitialized` must go up only AFTER the installs succeeded:
 * a throw mid-install leaves the flag DOWN so a retry re-attempts the
 * install. (Previously the flag was set before installing, so a failed
 * install left every later file tab on an uninstalled session forever.)
 *
 * `browser-file-protocol` is fully mocked (its real install functions
 * cannot be made to throw selectively once imported); only the session
 * install surface is stubbed — the partition constant keeps its production
 * value and `registerFileTabWebContents` records its calls.
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test'
import { join } from 'node:path'

let installAttempts = 0

function createMockWindow() {
  const listeners: Record<string, Function[]> = {}
  return {
    webContents: { id: Math.floor(Math.random() * 1e6), isDestroyed: () => true, on: () => {} },
    on: (event: string, cb: Function) => { (listeners[event] ??= []).push(cb) },
    isDestroyed: mock(() => false),
    isMinimized: mock(() => false),
    isVisible: mock(() => false),
    isResizable: mock(() => true),
    show: mock(() => {}), showInactive: mock(() => {}), hide: mock(() => {}), focus: mock(() => {}),
    destroy: mock(() => {}),
    setTitle: mock(() => {}), getTitle: mock(() => 'Test'),
    setBrowserView: mock(() => {}), addBrowserView: mock(() => {}), removeBrowserView: mock(() => {}), setTopBrowserView: mock(() => {}),
    getContentSize: mock(() => [1200, 900]), setContentSize: mock(() => {}), setResizable: mock(() => {}),
    loadURL: mock(async () => {}),
  }
}

mock.module('electron', () => ({
  app: { getPath: mock((name: string) => `/tmp/mock-${name}`), on: mock(() => {}), emit: mock(() => {}) },
  BrowserWindow: class MockBrowserWindow { constructor() { Object.assign(this, createMockWindow()) } },
  BrowserView: class MockBrowserView { constructor() { Object.assign(this, { webContents: { id: Math.floor(Math.random() * 1e6), userAgent: 'Mock Chrome Electron/99.0.0', session: {}, isDestroyed: () => false, on: () => {}, setUserAgent: () => {}, setBackgroundColor: () => {}, close: () => {}, loadURL: mock(async () => {}), setWindowOpenHandler: mock(() => {}), send: mock(() => {}) }, setBounds: () => {}, setAutoResize: () => {} }) } },
  ipcMain: { handle: mock(() => {}), on: mock(() => {}), removeListener: mock(() => {}) },
  Menu: { buildFromTemplate: mock(() => ({ popup: mock(() => {}) })) },
  nativeTheme: { shouldUseDarkColors: false },
  shell: { openExternal: mock(async () => {}) },
  webContents: { fromId: mock(() => undefined) },
  session: {
    fromPartition: mock((_partition: string) => ({
      setPermissionCheckHandler: mock(() => {}),
      setPermissionRequestHandler: mock(() => {}),
      clearStorageData: mock(async () => {}),
      protocol: { handle: mock(() => {}) },
      webRequest: { onBeforeRequest: mock(() => {}), onCompleted: mock(() => {}), onErrorOccurred: mock(() => {}) },
      setProxy: mock(async () => {}),
      on: mock(() => {}),
    })),
  },
  dialog: { showMessageBox: mock(async () => ({ response: 1 })) },
}))

mock.module('../logger', () => {
  const stubLog = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }
  return { default: stubLog, mainLog: stubLog, sessionLog: stubLog, handlerLog: stubLog, windowLog: stubLog, agentLog: stubLog, searchLog: stubLog, isDebugMode: false, getLogFilePath: () => '/tmp/main.log' }
})

mock.module('../browser-cdp', () => ({
  BrowserCDP: class MockBrowserCDP {
    detach = mock(() => {})
    getAccessibilitySnapshot = mock(async () => ({ url: '', title: '', nodes: [] }))
    getViewportMetrics = mock(async () => ({ width: 1200, height: 900, dpr: 2, scrollX: 0, scrollY: 0 }))
    inspectAction = mock(async () => ({}))
    withActionGuard = mock((_c: unknown, d: () => Promise<unknown>) => d())
    beforeActionInput = mock(async () => {})
  },
}))

mock.module('../browser-file-protocol', () => ({
  FILE_TAB_SESSION_PARTITION: 'browser-file-tab',
  // FIRST attempt fails — the flag must stay DOWN so the retry re-installs.
  installPoloFileProtocol: mock((_ses: unknown) => {
    installAttempts += 1
    if (installAttempts === 1) throw new Error('install exploded')
  }),
  installFileTabSessionPolicies: mock(() => {}),
  decideFileTabFrameNavigation: mock(() => ({ allow: false, reason: 'mock' })),
  registerFileTabWebContents: mock(() => {}),
  unregisterFileTabWebContents: mock(() => {}),
  isRegisteredFileTabWebContents: mock(() => false),
}))

const { BrowserPaneManager } = await import('../browser-pane-manager')

describe('file-tab session install order (r1 suggestion 4)', () => {
  beforeEach(() => {
    installAttempts = 0
  })

  it('a failed install leaves the session uninitialized — a retry re-installs and succeeds', () => {
    const manager = new BrowserPaneManager()
    expect(() => manager.createFileTab({
      role: 'user',
      workspaceId: 'ws-a',
      ownerSessionId: 'sess-a',
      kind: 'file-html',
      url: '/tmp/mock-workspace/page.html',
    })).toThrow('install exploded')
    // The flag did NOT go up on the failed attempt (fix: set after installs).
    expect((manager as any).fileTabSessionInitialized).toBe(false)

    // The retry re-attempts the install (2nd call) and now initializes.
    const id = manager.createFileTab({
      role: 'user',
      workspaceId: 'ws-a',
      ownerSessionId: 'sess-a',
      kind: 'file-html',
      url: '/tmp/mock-workspace/other.html',
      subtreeRoot: join('/tmp/mock-workspace'),
    })
    expect((manager as any).fileTabSessionInitialized).toBe(true)
    expect(installAttempts).toBe(2)
    expect((manager as any).instances.get(id)).toBeTruthy()
  })
})
