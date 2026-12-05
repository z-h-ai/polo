/**
 * POO-265 U8a — the proxy reconfigure covers the file-tab session too
 * (Plan decision F "会话级安装": file tabs share the browser partition's
 * proxy configuration; the reviewer's Plan判据「代理…一条单测」).
 *
 * `applyConfiguredProxySettings` (the export the app actually calls) must
 * drive `session.setProxy` on exactly three sessions: the default session,
 * the browser-pane partition (`persist:browser-pane`) and the file-tab
 * partition (`browser-file-tab`). (Adapted from the r1 review's Minor6 —
 * the partition list changed in U8a without a case pinning it.)
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test'

const proxiedPartitions: Array<string | null> = []

function sessionStub(partition: string | null) {
  return {
    partition,
    setProxy: mock(async () => {
      proxiedPartitions.push(partition)
    }),
  }
}

const stubSessions = new Map<string, any>()

mock.module('electron', () => ({
  app: {
    isReady: () => true,
    getPath: mock((name: string) => `/tmp/mock-${name}`),
    on: mock(() => {}),
    emit: mock(() => {}),
  },
  session: {
    defaultSession: sessionStub(null),
    fromPartition: mock((partition: string) => {
      let ses = stubSessions.get(partition)
      if (!ses) {
        ses = sessionStub(partition)
        stubSessions.set(partition, ses)
      }
      return ses
    }),
  },
  // The network-proxy import graph pulls browser-pane-manager — give it the
  // same minimal Electron surface the area-manager harness uses.
  BrowserWindow: class MockBrowserWindow { constructor() { Object.assign(this, { webContents: { id: 1 }, isDestroyed: () => true }) } },
  BrowserView: class MockBrowserView { constructor() { Object.assign(this, { webContents: { id: 2, isDestroyed: () => false, on: () => {}, setUserAgent: () => {} } }) } },
  ipcMain: { handle: mock(() => {}), on: mock(() => {}), removeListener: mock(() => {}) },
  Menu: { buildFromTemplate: mock(() => ({ popup: mock(() => {}) })) },
  nativeTheme: { shouldUseDarkColors: false },
  shell: { openExternal: mock(async () => {}) },
  webContents: { fromId: mock(() => undefined) },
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

// Keep the Node side of the reconfigure inert — only the session list matters.
mock.module('undici', () => ({
  Agent: class MockAgent { close = mock(async () => {}); destroy = mock(async () => {}); dispatch = mock(() => true) },
  Dispatcher: class MockDispatcher {},
  ProxyAgent: class MockProxyAgent { close = mock(async () => {}); destroy = mock(async () => {}); dispatch = mock(() => true) },
  setGlobalDispatcher: mock(() => {}),
}))

// The persisted proxy settings are NOT mocked: the storage module is shared
// by several modules in this import graph (a partial mock would break their
// imports). With no persisted settings the reconfigure applies `mode:
// 'direct'` — which still drives setProxy on every session in the list,
// exactly what this test pins.

const { applyConfiguredProxySettings } = await import('../network-proxy')
const { BROWSER_PANE_SESSION_PARTITION } = await import('../browser-pane-manager')
const { FILE_TAB_SESSION_PARTITION } = await import('../browser-file-protocol')

beforeEach(() => {
  proxiedPartitions.length = 0
  stubSessions.clear()
})

describe('network proxy — the file-tab session is in the proxy scope', () => {
  it('setProxy covers default + browser-pane + browser-file-tab (exactly these three)', async () => {
    await applyConfiguredProxySettings()
    expect(proxiedPartitions).toContain(null) // session.defaultSession
    expect(proxiedPartitions).toContain(BROWSER_PANE_SESSION_PARTITION)
    expect(proxiedPartitions).toContain(FILE_TAB_SESSION_PARTITION) // 'browser-file-tab'
    expect(proxiedPartitions).toHaveLength(3)
  })

  it('the file-tab partition constant stays in-memory (no persist: prefix)', () => {
    expect(FILE_TAB_SESSION_PARTITION).toBe('browser-file-tab')
    expect(FILE_TAB_SESSION_PARTITION.startsWith('persist:')).toBe(false)
  })
})
