/**
 * POO-304 (D2) — the RENDER-scope boundary for HTML-family file tabs
 * (对 POO-265 D9 的修订):
 *  - an HTML file inside the PREVIEW scope (home ∪ temp ∪ session ∪
 *    workspace) but OUTSIDE the render scope (session ∪ workspace) NEVER
 *    becomes a `polo-file:` tab — it opens as a read-only SOURCE tab
 *    (`file.state='source-only'`, url = the real path, nothing loaded);
 *  - an HTML file inside the render scope keeps the exact POO-265 behavior
 *    (`polo-file://local/…` tab, no `file` field);
 *  - a non-renderable file outside the render scope is still a plain viewer
 *    tab (no `file` field — source-only is an HTML-family state only);
 *  - sensitive files are refused before any tab regardless of scope.
 * Run per-file: `bun test apps/electron/src/main/__tests__/browser-area-manager.html-scope.test.ts`
 */

import { describe, it, expect, beforeEach, afterAll, mock } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'

const createdWindows: Array<any & { _opts?: any }> = []
const createdViews: any[] = []
const tempRoots: string[] = []
const sessionStubs = new Map<string, any>()

function createSessionStub(partition: string) {
  const stub: any = {
    partition,
    setPermissionCheckHandler: mock((_fn: unknown) => {}),
    setPermissionRequestHandler: mock((_fn: unknown) => {}),
    clearStorageData: mock(async () => {}),
    protocol: { handle: mock((_scheme: string, _handler: unknown) => {}) },
    webRequest: {
      onBeforeRequest: mock((_fn: unknown) => {}),
      onCompleted: mock((_fn: unknown) => {}),
      onErrorOccurred: mock((_fn: unknown) => {}),
    },
    setProxy: mock(async (_config: unknown) => {}),
    on: mock((_event: string, _cb: Function) => {}),
  }
  sessionStubs.set(partition, stub)
  return stub
}

let mockWebContentsIdCounter = 0

function createMockWebContents() {
  const listeners: Record<string, Function[]> = {}
  let currentUrl = 'about:blank'
  return {
    id: ++mockWebContentsIdCounter,
    userAgent: 'Mock Chrome Electron/99.0.0',
    session: {},
    isDestroyed: mock(() => false),
    on: (event: string, cb: Function) => {
      if (!listeners[event]) listeners[event] = []
      listeners[event].push(cb)
    },
    loadURL: mock(async (url: string) => {
      currentUrl = url
    }),
    loadFile: mock(async (_path: string, _opts?: unknown) => {}),
    getTitle: mock(() => 'Test Page'),
    getURL: mock(() => currentUrl),
    canGoBack: mock(() => false),
    canGoForward: mock(() => false),
    goBack: mock(() => {}),
    goForward: mock(() => {}),
    reload: mock(() => {}),
    stop: mock(() => {}),
    close: mock((_opts?: unknown) => {}),
    setUserAgent: mock(() => {}),
    setBackgroundColor: mock(() => {}),
    capturePage: mock(async () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 800, height: 600 }),
      resize: () => ({}),
      toPNG: () => Buffer.from('fake-png'),
      toJPEG: () => Buffer.from('fake-jpeg'),
    })),
    executeJavaScript: mock(async (expr: string) => {
      if (typeof expr === 'string' && expr.length > 400) return undefined
      return eval(expr)
    }),
    focus: mock(() => {}),
    setWindowOpenHandler: mock((_handler: any) => {}),
    send: mock((_channel: string, _payload?: unknown) => {}),
    debugger: {
      attach: mock(() => {}),
      detach: mock(() => {}),
      sendCommand: mock(async () => ({ nodes: [] })),
      on: mock(() => {}),
    },
    _listeners: listeners,
    _emit: (event: string, ...args: any[]) => {
      for (const cb of [...(listeners[event] || [])]) cb({}, ...args)
    },
  }
}

function createMockBrowserView(opts?: any) {
  const webContents = createMockWebContents()
  return {
    webContents,
    _opts: opts,
    setBounds: mock(() => {}),
    setAutoResize: mock((_opts: any) => {}),
  }
}

function createMockWindow(opts?: any) {
  const listeners: Record<string, Function[]> = {}
  const webContents = createMockWebContents()
  let destroyed = false
  const win: any = {
    webContents,
    on: (event: string, cb: Function) => {
      if (!listeners[event]) listeners[event] = []
      listeners[event].push(cb)
    },
    _emit: (event: string, ...args: any[]) => {
      for (const cb of [...(listeners[event] || [])]) cb(...args)
    },
    isDestroyed: mock(() => destroyed),
    isMinimized: mock(() => false),
    isVisible: mock(() => false),
    isResizable: mock(() => true),
    show: mock(() => {}),
    showInactive: mock(() => {}),
    hide: mock(() => {}),
    focus: mock(() => {}),
    destroy: mock(() => {
      destroyed = true
      win._emit('closed')
    }),
    setTitle: mock((_title: string) => {}),
    getTitle: mock(() => 'Test'),
    setBrowserView: mock((_view: any) => {}),
    addBrowserView: mock((_view: any) => {}),
    removeBrowserView: mock((_view: any) => {}),
    setTopBrowserView: mock((_view: any) => {}),
    getContentSize: mock(() => [1200, 900]),
    setContentSize: mock((_w: number, _h: number) => {}),
    setResizable: mock((_value: boolean) => {}),
    loadURL: mock(async (_url: string) => {}),
    _opts: opts,
    _listeners: listeners,
  }
  return win
}

mock.module('electron', () => ({
  dialog: { showMessageBox: mock(async (..._args: unknown[]) => ({ response: 1 })) },
  app: {
    getPath: mock((name: string) => `/tmp/mock-${name}`),
    on: mock((_event: string, _cb: Function) => {}),
    emit: mock((_event: string, ..._args: any[]) => {}),
  },
  BrowserWindow: class MockBrowserWindow {
    constructor(opts?: any) {
      const win = createMockWindow(opts)
      Object.assign(this, win)
      createdWindows.push(this)
    }
  },
  BrowserView: class MockBrowserView {
    constructor(opts?: any) {
      const view = createMockBrowserView(opts)
      createdViews.push(view)
      Object.assign(this, view)
    }
  },
  ipcMain: { handle: mock(() => {}), on: mock(() => {}), removeListener: mock(() => {}) },
  Menu: { buildFromTemplate: mock(() => ({ popup: mock(() => {}) })) },
  nativeTheme: { shouldUseDarkColors: false },
  shell: { openExternal: mock(async () => {}) },
  webContents: { fromId: mock(() => undefined) },
  session: {
    fromPartition: mock((partition: string) => sessionStubs.get(partition) ?? createSessionStub(partition)),
  },
}))

mock.module('../logger', () => {
  const stubLog = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }
  return { mainLog: stubLog, sessionLog: stubLog, handlerLog: stubLog, windowLog: stubLog, agentLog: stubLog, searchLog: stubLog, isDebugMode: false, getLogFilePath: () => '/tmp/main.log' }
})

mock.module('../browser-cdp', () => ({
  BrowserCDP: class MockBrowserCDP {
    detach = mock(() => {})
    getAccessibilitySnapshot = mock(async () => ({ url: '', title: '', nodes: [] }))
    getViewportMetrics = mock(async () => ({ width: 1200, height: 900, dpr: 2, scrollX: 0, scrollY: 0 }))
    inspectAction = mock(async () => ({}))
    withActionGuard = mock((_check: unknown, dispatch: () => Promise<unknown>) => dispatch())
    beforeActionInput = mock(async () => {})
  },
}))

const { BrowserPaneManager } = await import('../browser-pane-manager')
const { BrowserAreaManager } = await import('../browser-area-manager')
const { resetFileTabRegistryForTests } = await import('../browser-file-protocol')

interface Harness {
  bpm: InstanceType<typeof BrowserPaneManager>
  manager: InstanceType<typeof BrowserAreaManager>
  areaChanged: any[]
  fileFallbacks: any[]
  forward(infoId: string): void
}

/**
 * The render scope is ONLY sessionDir + workspaceDir; the preview scope adds
 * home ∪ temp — a sibling temp folder is therefore inside the preview scope
 * and outside the render scope at the same time (the D2 test wedge).
 */
function createHarness(scope: { sessionDir: string; workspaceDir: string }): Harness {
  const bpm = new BrowserPaneManager()
  bpm.setWindowManager({ getAllWindows: () => [] } as any)
  const manager = new BrowserAreaManager({
    browserPaneManager: bpm,
    listWorkspaces: () => [{ id: 'ws-a' }],
  })
  const areaChanged: any[] = []
  const fileFallbacks: any[] = []
  manager.onAreaChanged((area) => areaChanged.push(area))
  manager.onFileFallback((payload) => fileFallbacks.push(payload))
  manager.attach()
  bpm.onStateChange((info) => manager.onInstanceStateChanged(info))
  // Production forwarding (handlers/browser.ts): instance removal reaches the
  // area manager — areas shrink with their tabs and an EMPTIED area is
  // deleted. The no-op stub this fixture used before U2 复查批二 hid that
  // contract (a ⌘⇧T after the last close would throw "No browser area").
  bpm.onRemoved((id) => manager.onInstanceRemoved(id))
  manager.setOpenFileScopeResolver(() => [scope.sessionDir, scope.workspaceDir])
  manager.setOpenFileSessionDirResolver(() => scope.sessionDir)
  manager.setActiveSession({ workspaceId: 'ws-a', sessionId: 'sess-a' })
  return {
    bpm,
    manager,
    areaChanged,
    fileFallbacks,
    forward(infoId: string) {
      const info = bpm.listInstances().find((i) => i.id === infoId)
      if (info) manager.onInstanceStateChanged(info)
    },
  }
}

function makeScope(): { root: string; sessionDir: string; outsideRenderDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'poo304-html-scope-'))
  tempRoots.push(root)
  const sessionDir = join(root, 'sessions', 'sess-a')
  mkdirSync(sessionDir, { recursive: true })
  // POO-304 U2 (review P2-C, 方案 b): the preview containment compares the
  // RAW allowed dirs (verbatim validateFilePath), so the harness hands the
  // manager the symlink-free REAL spellings — production scope dirs are real
  // paths, and on macOS a raw /var/folders/… spelling would reject files
  // whose realpath is /private/var/….
  const realRoot = realpathSync(root)
  const realSessionDir = realpathSync(sessionDir)
  // A HOME dir OUTSIDE the render scope (session ∪ workspace) — preview-OK
  // via the home allowance, render-forbidden. It sits under the REAL home
  // spelling (U2 复查批二: a symlinked-home host must not hand the previews a
  // requested spelling whose realpath names a different directory — the
  // raw-dir comparison since 方案 b) and a $TMPDIR sibling would be refused
  // by both entries anyway.
  const outsideRenderDir = mkdtempSync(join(realHome(), 'poo304-test-outside-render-'))
  tempRoots.push(outsideRenderDir)
  return { root: realRoot, sessionDir: realSessionDir, outsideRenderDir }
}

/**
 * U2 复查批二: HOME probes live under the REAL home spelling — a
 * symlinked-home host would otherwise hand the previews a requested spelling
 * whose realpath names a different directory (P2-C 方案 b compares the RAW
 * dirs). A subdirectory of `realpathSync(homedir())` satisfies the new
 * containment on every host and never touches user data; the `poo304-test-`
 * prefix keeps the entries recognizable.
 */
function realHome(): string {
  return realpathSync.native(homedir())
}

beforeEach(() => {
  createdWindows.length = 0
  createdViews.length = 0
  sessionStubs.clear()
  resetFileTabRegistryForTests()
})

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true })
})

describe('POO-304 D2: the render-scope boundary for HTML file tabs', () => {
  it('an out-of-render-scope HTML NEVER becomes a polo-file: tab — it opens as read-only source', () => {
    const scope = makeScope()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const pageDir = join(scope.outsideRenderDir, 'site')
    mkdirSync(pageDir)
    const page = join(pageDir, 'untrusted.html')
    writeFileSync(page, '<html><body>hi</body></html>')

    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: page })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs[0]
    expect(tab.kind).toBe('file-html')
    expect(tab.url.startsWith('polo-file://')).toBe(false)
    expect(tab.url).toBe(realpathSync(page))
    expect(tab.file).toEqual({ state: 'source-only' })
    // The instance did NOT load a page — the source face reads the file
    // through the regular read IPC instead.
    const instance = (h.bpm as any).instances.get(result.tabId)
    expect(instance.currentUrl).toBe(realpathSync(page))
    expect(h.fileFallbacks).toHaveLength(0)
  })

  it('an svg outside the render scope is source-only too; in-scope html keeps the polo-file tab', () => {
    const scope = makeScope()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const svgOutside = join(scope.outsideRenderDir, 'pic.svg')
    writeFileSync(svgOutside, '<svg xmlns="http://www.w3.org/2000/svg"/>')
    const r1 = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: svgOutside })
    expect(r1.status).toBe('opened')
    if (r1.status === 'opened') {
      const tab = r1.area.tabs[0]
      expect(tab.url).toBe(realpathSync(svgOutside))
      expect(tab.url.startsWith('polo-file://')).toBe(false)
      expect(tab.file?.state).toBe('source-only')
    }

    const page = join(scope.sessionDir, 'inside.html')
    writeFileSync(page, '<html></html>')
    const r2 = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: page })
    expect(r2.status).toBe('opened')
    if (r2.status === 'opened') {
      const tab = r2.area.tabs[1]
      expect(tab.url.startsWith('polo-file://local/')).toBe(true)
      expect(tab.file).toBeUndefined()
    }
  })

  it('a non-renderable file outside the render scope stays a plain viewer tab (no file state)', () => {
    const scope = makeScope()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const doc = join(scope.outsideRenderDir, 'notes.txt')
    writeFileSync(doc, 'plain text')
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: doc })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs[0]
    expect(tab.url.startsWith('polo-file://')).toBe(false)
    expect(tab.url).toBe(realpathSync(doc))
    expect(tab.file).toBeUndefined()
  })

  it('a sensitive file is refused before any tab, in preview scope or not', () => {
    const scope = makeScope()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const secret = join(scope.sessionDir, '.env')
    writeFileSync(secret, 'SECRET=1')
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: secret })
    expect(result.status).toBe('fallback')
    if (result.status === 'fallback') expect(result.reason).toBe('sensitive')
    expect(h.fileFallbacks).toHaveLength(1)
    expect(result.area?.tabs ?? []).toHaveLength(0)
  })

  // -- POO-304 U2 (review 测试缺口): the boundary's regression coverage for
  // the restore / binding / symlink / relativeToSession paths. --------------

  it('⌘⇧T restore re-judges the render scope: a restored in-scope HTML is a polo-file: tab again', async () => {
    const scope = makeScope()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const page = join(scope.sessionDir, 'restorable.html')
    writeFileSync(page, '<html></html>')
    const opened = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: page })
    expect(opened.status).toBe('opened')
    if (opened.status !== 'opened') return
    expect(opened.area.tabs[0]?.url.startsWith('polo-file://')).toBe(true)
    // A keep-alive tab: under the production REMOVED forward the close would
    // otherwise empty (and delete) the area — the ⌘⇧T would throw "No browser
    // area" instead of exercising the restore.
    const anchor = h.manager.openNewTab({ workspaceId: 'ws-a', sessionId: 'sess-a' })
    const closed = await h.manager.closeTab({ workspaceId: 'ws-a', sessionId: 'sess-a', tabId: opened.tabId })
    expect(closed?.recentlyClosed).toHaveLength(1)

    const restored = h.manager.restoreClosedTab({ workspaceId: 'ws-a', sessionId: 'sess-a' })
    expect(restored).not.toBeNull()
    const restoredTab = restored?.tabs.find((t) => t.kind === 'file-html')
    expect(restoredTab).toBeDefined()
    expect(restored?.tabs.some((t) => t.id === anchor.activeTabId)).toBe(true)
    // The restore goes through the SAME createFileTabInArea verdict — the
    // document renders again, it did not degrade to a viewer/source tab.
    expect(restoredTab?.url.startsWith('polo-file://local/')).toBe(true)
    expect(restoredTab?.file).toBeUndefined()
  })

  it('binding a reference to an OUT-OF-RENDER HTML local copy never yields a polo-file: URL', () => {
    const scope = makeScope()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const untrusted = join(scope.outsideRenderDir, 'bound.html')
    writeFileSync(untrusted, '<html><body>x</body></html>')
    const result = h.manager.openFile({
      workspaceId: 'ws-a',
      sessionId: 'sess-a',
      ref: { type: 'project-file', id: 'as-html', version: 1 },
      title: 'bound.html',
      path: untrusted,
    })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs.find((t) => t.file?.state === 'project')
    expect(tab).toBeDefined()
    // The bound url is the plain local path (a source/reader tab, NOT an
    // executing page) — the render boundary holds on the binding path too.
    expect(tab!.url.startsWith('polo-file://')).toBe(false)
    expect(tab!.url).toBe(realpathSync(untrusted))
  })

  it('a symlink INSIDE the session dir pointing at an out-of-render HTML is judged by its TARGET', () => {
    const scope = makeScope()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const target = join(scope.outsideRenderDir, 'target.html')
    writeFileSync(target, '<html><body>outside</body></html>')
    const link = join(scope.sessionDir, 'link.html')
    try {
      symlinkSync(target, link)
    } catch {
      // Host forbids symlinks — nothing to pin here.
      return
    }
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: link })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs[0]
    // realpath of the LINK resolves to the out-of-render target → source-only.
    expect(tab.url.startsWith('polo-file://')).toBe(false)
    expect(tab.url).toBe(realpathSync(target))
    expect(tab.file).toEqual({ state: 'source-only' })
  })

  it('relativeToSession with `../` stays render-scope constrained: in-scope renders, escape refuses', () => {
    const scope = makeScope()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    h.manager.setOpenFileSessionDirResolver(() => scope.sessionDir)
    // `../inside.html` → <root>/sessions/inside.html — inside the workspace
    // (render scope) → a polo-file: tab.
    const sibling = join(scope.sessionDir, '..', 'inside-rel.html')
    writeFileSync(sibling, '<html></html>')
    const opened = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: '../inside-rel.html', relativeToSession: true })
    expect(opened.status).toBe('opened')
    if (opened.status === 'opened') {
      const tab = opened.area.tabs.find((t) => t.id === opened.tabId)
      expect(tab?.url.startsWith('polo-file://local/')).toBe(true)
    }

    // A `../` chain to a HOME file: preview-OK (home) but render-FORBIDDEN →
    // a source-only tab, never a page. The probe lives under the REAL home
    // spelling (see realHome) and joins tempRoots for the afterAll sweep.
    const homePage = join(realHome(), `poo304-test-rel-escape-${Date.now()}.html`)
    tempRoots.push(homePage)
    writeFileSync(homePage, '<html></html>')
    try {
      const rel = relative(scope.sessionDir, homePage)
      const escaped = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: rel, relativeToSession: true })
      expect(escaped.status).toBe('opened')
      if (escaped.status === 'opened') {
        const tab = escaped.area.tabs.find((t) => t.id === escaped.tabId)
        expect(tab?.url.startsWith('polo-file://')).toBe(false)
        expect(tab?.url).toBe(realpathSync(homePage))
        expect(tab?.file).toEqual({ state: 'source-only' })
      }
    } finally {
      rmSync(homePage, { force: true })
    }
  })
})
