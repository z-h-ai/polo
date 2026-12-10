/**
 * POO-265 U8a r1 (Major 1) — END-TO-END seam: the REAL trusted-click IPC
 * receiver wired to the REAL BrowserAreaManager over a REAL
 * BrowserPaneManager (only Electron is stubbed — same harness shape as
 * `browser-area-manager.file-open.test.ts`).
 *
 * Pins the fixed id-space contract: the receiver's sender is a WEBCONTENTS
 * id, the manager's open APIs key on the INSTANCE id (`browser-N`) — the
 * receiver resolves through BPM's narrow read-only query, and a trusted
 * click REALLY opens a tab:
 *  - http(s) target  → a new WEB tab in the file tab's area, switched to;
 *  - `polo-file:` target → a second FILE tab in the same area (openFile
 *    pipeline).
 * Before the fix both clicks were dropped (`trusted-click … lost its area`)
 * because the webContents id was passed straight into `openUrlForTab` /
 * `openFileForTab`.
 *
 * (Adapted from the r1 review repro `seam.test.ts` — fixed-behavior
 * assertions instead of defect documentation.)
 */

import { describe, it, expect, beforeEach, afterAll, mock } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const createdViews: any[] = []
const sessionStubs = new Map<string, any>()
const ipcHandlers = new Map<string, (...args: unknown[]) => void>()
const tempRoots: string[] = []

function createSessionStub(partition: string) {
  const stub: any = {
    partition,
    setPermissionCheckHandler: mock(() => {}),
    setPermissionRequestHandler: mock(() => {}),
    clearStorageData: mock(async () => {}),
    protocol: { handle: mock(() => {}) },
    webRequest: { onBeforeRequest: mock(() => {}), onCompleted: mock(() => {}), onErrorOccurred: mock(() => {}) },
    setProxy: mock(async () => {}),
    on: mock(() => {}),
  }
  sessionStubs.set(partition, stub)
  return stub
}

let wcCounter = 0
function createMockWebContents() {
  const listeners: Record<string, Function[]> = {}
  let currentUrl = 'about:blank'
  return {
    id: ++wcCounter,
    userAgent: 'Mock Chrome Electron/99.0.0',
    session: {},
    isDestroyed: mock(() => false),
    on: (event: string, cb: Function) => { (listeners[event] ??= []).push(cb) },
    loadURL: mock(async (url: string) => { currentUrl = url }),
    loadFile: mock(async () => {}),
    getTitle: mock(() => 'Test Page'),
    getURL: mock(() => currentUrl),
    canGoBack: mock(() => false),
    canGoForward: mock(() => false),
    goBack: mock(() => {}),
    goForward: mock(() => {}),
    reload: mock(() => {}),
    stop: mock(() => {}),
    close: mock(() => {}),
    setUserAgent: mock(() => {}),
    setBackgroundColor: mock(() => {}),
    capturePage: mock(async () => ({ isEmpty: () => false, getSize: () => ({ width: 800, height: 600 }), resize: () => ({}), toPNG: () => Buffer.from('png'), toJPEG: () => Buffer.from('jpg') })),
    executeJavaScript: mock(async () => undefined),
    focus: mock(() => {}),
    setWindowOpenHandler: mock(() => {}),
    send: mock(() => {}),
    debugger: { attach: mock(() => {}), detach: mock(() => {}), sendCommand: mock(async () => ({ nodes: [] })), on: mock(() => {}) },
    _listeners: listeners,
  }
}
function createMockBrowserView(opts?: any) {
  return { webContents: createMockWebContents(), _opts: opts, setBounds: mock(() => {}), setAutoResize: mock(() => {}) }
}
function createMockWindow(opts?: any) {
  const listeners: Record<string, Function[]> = {}
  let destroyed = false
  const win: any = {
    webContents: createMockWebContents(),
    on: (event: string, cb: Function) => { (listeners[event] ??= []).push(cb) },
    isDestroyed: mock(() => destroyed), isMinimized: mock(() => false), isVisible: mock(() => false), isResizable: mock(() => true),
    show: mock(() => {}), showInactive: mock(() => {}), hide: mock(() => {}), focus: mock(() => {}),
    destroy: mock(() => { destroyed = true }),
    setTitle: mock(() => {}), getTitle: mock(() => 'Test'),
    setBrowserView: mock(() => {}), addBrowserView: mock(() => {}), removeBrowserView: mock(() => {}), setTopBrowserView: mock(() => {}),
    getContentSize: mock(() => [1200, 900]), setContentSize: mock(() => {}), setResizable: mock(() => {}),
    loadURL: mock(async () => {}), _opts: opts, _listeners: listeners,
  }
  return win
}

mock.module('electron', () => ({
  dialog: { showMessageBox: mock(async () => ({ response: 1 })) },
  app: { getPath: mock((name: string) => `/tmp/mock-${name}`), on: mock(() => {}), emit: mock(() => {}) },
  BrowserWindow: class MockBrowserWindow { constructor(opts?: any) { Object.assign(this, createMockWindow(opts)) } },
  BrowserView: class MockBrowserView { constructor(opts?: any) { const view = createMockBrowserView(opts); Object.assign(this, view); createdViews.push(view) } },
  ipcMain: {
    handle: mock(() => {}),
    on: mock((channel: string, handler: (...args: unknown[]) => void) => { ipcHandlers.set(channel, handler) }),
    removeListener: mock(() => {}),
  },
  Menu: { buildFromTemplate: mock(() => ({ popup: mock(() => {}) })) },
  nativeTheme: { shouldUseDarkColors: false },
  shell: { openExternal: mock(async () => {}) },
  webContents: { fromId: mock(() => undefined) },
  session: { fromPartition: mock((partition: string) => sessionStubs.get(partition) ?? createSessionStub(partition)) },
}))

mock.module('../../logger', () => {
  const stubLog = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }
  return { mainLog: stubLog, sessionLog: stubLog, handlerLog: stubLog, windowLog: stubLog, agentLog: stubLog, searchLog: stubLog, isDebugMode: false, getLogFilePath: () => '/tmp/main.log' }
})

mock.module('../../browser-cdp', () => ({
  BrowserCDP: class MockBrowserCDP {
    detach = mock(() => {})
    getAccessibilitySnapshot = mock(async () => ({ url: '', title: '', nodes: [] }))
    getViewportMetrics = mock(async () => ({ width: 1200, height: 900, dpr: 2, scrollX: 0, scrollY: 0 }))
    inspectAction = mock(async () => ({}))
    withActionGuard = mock((_c: unknown, d: () => Promise<unknown>) => d())
    beforeActionInput = mock(async () => {})
  },
}))

const { BrowserPaneManager } = await import('../../browser-pane-manager')
const { BrowserAreaManager } = await import('../../browser-area-manager')
const { registerBrowserFileTabClickIpc, BROWSER_FILE_TAB_TRUSTED_CLICK_CHANNEL } = await import('../browser-area')
const { isRegisteredFileTabWebContents, buildPoloFileUrl, resetFileTabRegistryForTests, registerFileTabWebContents } = await import('../../browser-file-protocol')

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'poo265-u8a-seam-'))
  tempRoots.push(root)
  const sessionDir = join(root, 'sessions', 'sess-a')
  mkdirSync(sessionDir, { recursive: true })
  const page = join(sessionDir, 'page.html')
  writeFileSync(page, '<html><body><a href="https://example.com/">web</a><a href="other.html">file</a></body></html>')
  const other = join(sessionDir, 'other.html')
  writeFileSync(other, '<html><body>other</body></html>')
  // POO-304 U2 (review P2-C, 方案 b): the preview containment compares the
  // RAW allowed dirs — hand the harness the symlink-free REAL spellings
  // (production scope dirs are real paths).
  return { root: realpathSync(root), sessionDir: realpathSync(sessionDir), page: realpathSync(page), other: realpathSync(other) }
}

function harness(sessionDir: string) {
  const bpm = new BrowserPaneManager()
  bpm.setWindowManager({ getAllWindows: () => [] } as any)
  const manager = new BrowserAreaManager({ browserPaneManager: bpm, listWorkspaces: () => [{ id: 'ws-a' }] } as any)
  manager.attach()
  bpm.onStateChange((info) => manager.onInstanceStateChanged(info))
  bpm.onRemoved(() => {})
  manager.setOpenFileScopeResolver(() => [sessionDir])
  manager.setActiveSession({ workspaceId: 'ws-a', sessionId: 'sess-a' })
  return { bpm, manager }
}

beforeEach(() => {
  createdViews.length = 0
  sessionStubs.clear()
  ipcHandlers.clear()
  resetFileTabRegistryForTests()
})
afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true })
})

describe('r1 Major 1 — trusted-click IPC → real manager → real BPM (end to end)', () => {
  it('an http(s) trusted click opens a WEB tab in the file tab\'s area', () => {
    const f = fixture()
    const { bpm, manager } = harness(f.sessionDir)
    registerBrowserFileTabClickIpc({ browserAreaManager: manager as never })
    const handler = ipcHandlers.get(BROWSER_FILE_TAB_TRUSTED_CLICK_CHANNEL)!
    expect(handler).toBeDefined()

    // Real openFile → real BPM.createFileTab → registry + mirror entry.
    const opened = manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: f.page }) as any
    expect(opened.status).toBe('opened')
    const fileView = createdViews[createdViews.length - 1]
    const wcId = fileView.webContents.id as number
    // The sender passes the receiver's registry check…
    expect(isRegisteredFileTabWebContents(wcId)).toBe(true)
    // …and the two id spaces are provably different (the old bug conflated
    // them): the instance id is `browser-N`, never the webContents id.
    expect(opened.tabId).not.toBe(String(wcId))
    expect(opened.tabId).toMatch(/^browser-/)
    // The narrow read-only seam resolves sender → instance id.
    expect(manager.fileTabInstanceIdForWebContents(wcId)).toBe(opened.tabId)
    expect(manager.fileTabInstanceIdForWebContents(999999)).toBeNull()

    // The trusted click through the REAL receiver: http(s) target.
    const event = { sender: { id: wcId }, senderFrame: { url: buildPoloFileUrl(f.page) } }
    handler(event as any, { url: 'https://example.com/' })

    const area: any = manager.list().find((a: any) => a.sessionId === 'sess-a')
    const webTab = area.tabs.find((t: any) => t.kind === 'web')
    expect(webTab).toBeTruthy()
    expect(webTab.url).toBe('https://example.com/')
    // Switched to (Spec D3).
    expect(area.activeTabId).toBe(webTab.id)
    // The file tab itself is untouched.
    expect(area.tabs.find((t: any) => t.id === opened.tabId)).toBeTruthy()
  })

  it('a polo-file: trusted click opens a second FILE tab in the same area', () => {
    const f = fixture()
    const { bpm, manager } = harness(f.sessionDir)
    registerBrowserFileTabClickIpc({ browserAreaManager: manager as never })
    const handler = ipcHandlers.get(BROWSER_FILE_TAB_TRUSTED_CLICK_CHANNEL)!

    const opened = manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: f.page }) as any
    expect(opened.status).toBe('opened')
    const fileView = createdViews[createdViews.length - 1]
    const wcId = fileView.webContents.id as number

    const event = { sender: { id: wcId }, senderFrame: { url: buildPoloFileUrl(f.page) } }
    handler(event as any, { url: buildPoloFileUrl(f.other) })

    const area: any = manager.list().find((a: any) => a.sessionId === 'sess-a')
    const fileTabs = area.tabs.filter((t: any) => t.kind === 'file-html')
    expect(fileTabs).toHaveLength(2)
    // The mirror pins the REALPATH'd polo-file URL (tmpdir is symlinked on
    // macOS) — decode to compare.
    const otherTab = area.tabs.find((t: any) => t.url === buildPoloFileUrl(realpathSync(f.other)))
    expect(otherTab).toBeTruthy()
    expect(area.activeTabId).toBe(otherTab.id)
    // BPM really owns both tabs (the follow-up ran the openFile pipeline).
    expect((bpm as any).instances.has(otherTab.id)).toBe(true)
    expect(manager.fileTabInstanceIdForWebContents(wcId)).toBe(opened.tabId)
  })

  it('senders without a live file-tab instance are dropped (fail closed)', () => {
    const f = fixture()
    const { manager } = harness(f.sessionDir)
    registerBrowserFileTabClickIpc({ browserAreaManager: manager as never })
    const handler = ipcHandlers.get(BROWSER_FILE_TAB_TRUSTED_CLICK_CHANNEL)!

    // A webContents id that is registered in the protocol registry but has
    // NO live BPM instance (e.g. the tab died without unregistering) —
    // the registry check alone is not enough; resolution must refuse.
    registerFileTabWebContents(4321, [f.sessionDir])
    handler({ sender: { id: 4321 }, senderFrame: { url: buildPoloFileUrl(f.page) } } as any, { url: 'https://example.com/' })

    const area: any = manager.list().find((a: any) => a.sessionId === 'sess-a')
    expect(area?.tabs.filter((t: any) => t.kind === 'web') ?? []).toHaveLength(0)
  })
})
