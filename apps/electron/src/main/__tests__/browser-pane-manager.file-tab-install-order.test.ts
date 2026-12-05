/**
 * POO-265 U8a r1 (suggestion 4) + r2 (review A-m1) — the file-tab session's
 * install order and per-step idempotence.
 *
 * r1: an install step that throws must not leave a half-initialized session
 * that a retry would skip — each step's flag goes up only AFTER it succeeds.
 * r2 A-m1: the flags are PER STEP. `protocol.handle` throws on a second
 * registration of the same scheme on the same session ("Failed to register
 * protocol: polo-file"), so with the old single end-of-install flag a throw
 * in a LATER step made every retry crash at step 1 forever. The retry must
 * re-run exactly the steps that have not completed — and NEVER re-install
 * the protocol.
 *
 * `browser-file-protocol` is fully mocked (its real install functions
 * cannot be made to throw selectively once imported — the r1 blind spot);
 * only the session install surface is stubbed — the partition constant keeps
 * its production value and `registerFileTabWebContents` records its calls.
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test'
import { join } from 'node:path'

/**
 * Mutable install behavior shared with the mocks (reset per test):
 * `failsFirstN` — the first N calls of that step throw; `calls` — total
 * call count, so a test can assert a step was (or was not) re-attempted.
 */
const install = {
  protocol: { calls: 0, failsFirstN: 0 },
  policies: { calls: 0, failsFirstN: 0 },
}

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
  // Step 1 — the protocol install. Throws for the first `failsFirstN` calls.
  installPoloFileProtocol: mock((_ses: unknown) => {
    install.protocol.calls += 1
    if (install.protocol.calls <= install.protocol.failsFirstN) throw new Error('protocol install exploded')
  }),
  // Step 2 — the session policies. Throws for the first `failsFirstN` calls.
  installFileTabSessionPolicies: mock((_ses: unknown) => {
    install.policies.calls += 1
    if (install.policies.calls <= install.policies.failsFirstN) throw new Error('policy install exploded')
  }),
  decideFileTabFrameNavigation: mock(() => ({ allow: false, reason: 'mock' })),
  registerFileTabWebContents: mock(() => {}),
  unregisterFileTabWebContents: mock(() => {}),
  isRegisteredFileTabWebContents: mock(() => false),
}))

const { BrowserPaneManager } = await import('../browser-pane-manager')

describe('file-tab session install order (r1 suggestion 4, r2 A-m1 per-step flags)', () => {
  beforeEach(() => {
    install.protocol.calls = 0
    install.protocol.failsFirstN = 0
    install.policies.calls = 0
    install.policies.failsFirstN = 0
  })

  it('a failed PROTOCOL install is re-attempted on the retry and then succeeds', () => {
    install.protocol.failsFirstN = 1
    const manager = new BrowserPaneManager()
    expect(() => manager.createFileTab({
      role: 'user',
      workspaceId: 'ws-a',
      ownerSessionId: 'sess-a',
      kind: 'file-html',
      url: '/tmp/mock-workspace/page.html',
    })).toThrow('protocol install exploded')
    // No step's flag went up on the failed attempt.
    expect((manager as any).fileTabProtocolInstalled).toBe(false)
    expect((manager as any).fileTabPoliciesInstalled).toBe(false)
    expect((manager as any).fileTabDownloadObserverInstalled).toBe(false)

    // The retry re-attempts the protocol install (2nd call) and completes.
    const id = manager.createFileTab({
      role: 'user',
      workspaceId: 'ws-a',
      ownerSessionId: 'sess-a',
      kind: 'file-html',
      url: '/tmp/mock-workspace/other.html',
      subtreeRoot: join('/tmp/mock-workspace'),
    })
    expect((manager as any).fileTabProtocolInstalled).toBe(true)
    expect((manager as any).fileTabPoliciesInstalled).toBe(true)
    expect(install.protocol.calls).toBe(2)
    expect(install.policies.calls).toBe(1)
    expect((manager as any).instances.get(id)).toBeTruthy()
  })

  it("a failed POLICIES install does NOT re-install the protocol on the retry — it can't (protocol.handle throws twice)", () => {
    // The r2 A-m1 scenario: step 1 succeeded, step 2 threw. The retry must
    // run ONLY the unfinished steps — re-calling `protocol.handle` for the
    // same scheme on the same session throws ("Failed to register protocol:
    // polo-file"), which with the old single flag crashed every future file
    // tab forever.
    install.policies.failsFirstN = 1
    const manager = new BrowserPaneManager()
    expect(() => manager.createFileTab({
      role: 'user',
      workspaceId: 'ws-b',
      ownerSessionId: 'sess-b',
      kind: 'file-html',
      url: '/tmp/mock-workspace/page.html',
    })).toThrow('policy install exploded')
    // Step 1's flag is UP (it succeeded), step 2's is down.
    expect((manager as any).fileTabProtocolInstalled).toBe(true)
    expect((manager as any).fileTabPoliciesInstalled).toBe(false)
    expect(install.protocol.calls).toBe(1)
    expect(install.policies.calls).toBe(1)

    // The retry does NOT touch the protocol install and completes the rest.
    const id = manager.createFileTab({
      role: 'user',
      workspaceId: 'ws-b',
      ownerSessionId: 'sess-b',
      kind: 'file-html',
      url: '/tmp/mock-workspace/other.html',
      subtreeRoot: join('/tmp/mock-workspace'),
    })
    expect(install.protocol.calls, 'protocol must be installed exactly once per session').toBe(1)
    expect(install.policies.calls, 'the failed policies install is re-attempted').toBe(2)
    expect((manager as any).fileTabPoliciesInstalled).toBe(true)
    expect((manager as any).fileTabDownloadObserverInstalled).toBe(true)
    expect((manager as any).instances.get(id)).toBeTruthy()
  })
})
