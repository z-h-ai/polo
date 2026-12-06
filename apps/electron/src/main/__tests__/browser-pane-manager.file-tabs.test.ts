/**
 * POO-265 U8 — file tabs on the BrowserPaneManager side.
 *
 * Covered Plan decision F / U8 dispatch items:
 *  - createFileTab: an area tab (role 'user', kind 'file-html') on the
 *    `browser-file-tab` partition (no `persist:`), sandbox + contextIsolation
 *    unchanged, nodeIntegrationInSubFrames only to carry the preload into
 *    sub frames;
 *  - 登记先于首载: the webContents + subtree are registered BEFORE loadURL
 *    is even started;
 *  - 首载的三种异常: the tab exists and is visible while loadURL is still
 *    pending; an ERR_ABORTED rejection (CSP-cancelled navigation) keeps the
 *    tab alive; only a destroyed webContents reclaims it (and unregisters
 *    the subtree);
 *  - navigation rules: will-navigate pure deny, setWindowOpenHandler pure
 *    deny, will-frame-navigate matrix attached (main frame denied; local
 *    sub-frame loads through);
 *  - 会话级安装: downloads on the file session cancel without a user gesture
 *    (browser partition unchanged); logout clears the file-tab partition
 *    together with the browser partition; the file-tab preload guard only
 *    logs (never refuses the tab) when the artifact is missing;
 *  - agent-control non-interaction (dispatch revision 3): a file tab is
 *    never an agent tab — all gating predicates stay inert for it.
 */

import { describe, it, expect, beforeEach, afterAll, mock } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const createdWindows: Array<any & { _opts?: any }> = []
const createdViews: any[] = []
const appListeners: Record<string, Function[]> = {}
const tempRoots: string[] = []

/** Per-partition session stubs, captured so tests can drive their handlers. */
const sessionStubs = new Map<string, any>()
function createSessionStub(partition: string) {
  const downloadHandlers: Array<Function> = []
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
    on: (event: string, cb: Function) => {
      if (event === 'will-download') downloadHandlers.push(cb)
    },
    _downloadHandlers: downloadHandlers,
  }
  sessionStubs.set(partition, stub)
  return stub
}

let mockWebContentsIdCounter = 0
let lastWindowOpenHandler: ((details: any) => any) | null = null
/** Test switch for the NEXT created webContents' loadURL behavior. */
let nextLoadUrlBehavior: 'hang' | 'reject' = 'hang'

function createMockWebContents() {
  const listeners: Record<string, Function[]> = {}
  let currentUrl = 'about:blank'
  const behavior = nextLoadUrlBehavior
  nextLoadUrlBehavior = 'hang'
  return {
    id: ++mockWebContentsIdCounter,
    userAgent: 'Mock Chrome Electron/99.0.0',
    session: {},
    isDestroyed: mock(() => false),
    on: (event: string, cb: Function) => {
      if (!listeners[event]) listeners[event] = []
      listeners[event].push(cb)
    },
    loadURL: mock((_url: string) => behavior === 'reject'
      ? Promise.reject(new Error('Error: ERR_ABORTED'))
      : new Promise<void>(() => {})),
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
    setWindowOpenHandler: mock((handler: (details: any) => any) => {
      lastWindowOpenHandler = handler
    }),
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
  const attachedViews = new Set<any>()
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
    addBrowserView: mock((view: any) => {
      attachedViews.add(view)
    }),
    removeBrowserView: mock((view: any) => {
      attachedViews.delete(view)
    }),
    setTopBrowserView: mock((_view: any) => {}),
    getContentSize: mock(() => [1200, 900]),
    setContentSize: mock((_width: number, _height: number) => {}),
    setResizable: mock((_value: boolean) => {}),
    loadURL: mock(async (_url: string) => {}),
    _opts: opts,
    _listeners: listeners,
    _attachedViews: attachedViews,
  }
  return win
}

mock.module('electron', () => ({
  dialog: { showMessageBox: mock(async (..._args: unknown[]) => ({ response: 1 })) },
  app: {
    getPath: mock((name: string) => `/tmp/mock-${name}`),
    on: mock((event: string, cb: Function) => {
      if (!appListeners[event]) appListeners[event] = []
      appListeners[event].push(cb)
    }),
    emit: mock((event: string, ...args: any[]) => {
      for (const cb of [...(appListeners[event] || [])]) cb(...args)
    }),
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
  shell: { openExternal: mock(async () => {}), openPath: mock(async () => ''), showItemInFolder: mock(() => {}) },
  clipboard: { writeText: mock((_text: string) => {}) },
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

const { setupI18n, i18n } = await import('@polo-ai/shared/i18n')
await setupI18n()
void i18n.changeLanguage('en').catch(() => {})

const { BrowserPaneManager } = await import('../browser-pane-manager')
const {
  FILE_TAB_SESSION_PARTITION,
  isRegisteredFileTabWebContents,
  registeredSubtreeRootsFor,
  resetFileTabRegistryForTests,
  buildPoloFileUrl,
} = await import('../browser-file-protocol')
const { setFileTabPreloadPresentOverrideForTests } = await import('../file-tab-preload-guard')

function makeTempSite(): { root: string; page: string } {
  const root = mkdtempSync(join(tmpdir(), 'poo265-u8a-bpm-'))
  tempRoots.push(root)
  const site = join(root, 'site')
  mkdirSync(site)
  const page = join(site, 'index.html')
  const frame = join(site, 'frame.html')
  writeFileSync(page, '<html><body>hi</body></html>')
  writeFileSync(frame, '<html><body>frame</body></html>')
  return { root, page }
}

function lastView(): any {
  return createdViews[createdViews.length - 1]
}

beforeEach(() => {
  createdWindows.length = 0
  createdViews.length = 0
  sessionStubs.clear()
  lastWindowOpenHandler = null
  for (const key of Object.keys(appListeners)) delete appListeners[key]
  resetFileTabRegistryForTests()
})

describe('POO-265 U8: createFileTab — session, view preferences and registration', () => {
  it('creates a user file-html area tab on the browser-file-tab partition (no persist:)', async () => {
    const manager = new BrowserPaneManager()
    const { page } = makeTempSite()
    const id = manager.createFileTab({
      role: 'user',
      workspaceId: 'ws-a',
      ownerSessionId: 'sess-a',
      kind: 'file-html',
      url: buildPoloFileUrl(page),
      subtreeRoot: join(page, '..'),
    })
    expect(FILE_TAB_SESSION_PARTITION).toBe('browser-file-tab')
    expect(FILE_TAB_SESSION_PARTITION.startsWith('persist:')).toBe(false)
    const view = lastView()
    expect(view._opts.webPreferences.partition).toBe(FILE_TAB_SESSION_PARTITION)
    // sandbox / contextIsolation unchanged; sub-frame preload only.
    expect(view._opts.webPreferences.sandbox).toBe(true)
    expect(view._opts.webPreferences.contextIsolation).toBe(true)
    expect(view._opts.webPreferences.nodeIntegration).toBe(false)
    expect(view._opts.webPreferences.nodeIntegrationInSubFrames).toBe(true)
    const instance = (manager as any).instances.get(id)
    expect(instance.isFileTab).toBe(true)
    expect(instance.role).toBe('user')
    expect(instance.kind).toBe('file-html')
    expect(instance.hostMode).toBe('parked')
    const info = manager.listInstances().find((i) => i.id === id)!
    expect(info.role).toBe('user')
    expect(info.kind).toBe('file-html')
    expect(info.hostMode).toBe('parked')
  })

  it('registers the webContents + subtree BEFORE the first loadURL (登记先于首载)', async () => {
    const manager = new BrowserPaneManager()
    const { page } = makeTempSite()
    let registeredAtLoadCall = false
    // The default loadURL never resolves — createFileTab must already have
    // registered the tab by the time createFileTab RETURNS.
    const id = manager.createFileTab({
      role: 'user',
      workspaceId: 'ws-a',
      ownerSessionId: 'sess-a',
      kind: 'file-html',
      url: buildPoloFileUrl(page),
      subtreeRoot: join(page, '..'),
    })
    const wc = lastView().webContents
    registeredAtLoadCall = isRegisteredFileTabWebContents(wc.id)
    expect(registeredAtLoadCall).toBe(true)
    const roots = registeredSubtreeRootsFor(wc.id)
    expect(roots).toHaveLength(1)
    expect((roots[0] as string).endsWith('site')).toBe(true)
    // The instance id matches the registry entry (the tab is the only one).
    expect((manager as any).instances.get(id).pageView.webContents.id).toBe(wc.id)
  })

  it('a viewer tab (no subtree) registers with an EMPTY subtree — fail closed', () => {
    const manager = new BrowserPaneManager()
    const id = manager.createFileTab({
      role: 'user',
      workspaceId: 'ws-a',
      ownerSessionId: 'sess-a',
      kind: 'file-html',
      url: '/tmp/mock-workspace/report.pdf',
    })
    const wc = lastView().webContents
    expect(isRegisteredFileTabWebContents(wc.id)).toBe(true)
    expect(registeredSubtreeRootsFor(wc.id)).toEqual([])
    expect((manager as any).instances.get(id).currentUrl).toBe('/tmp/mock-workspace/report.pdf')
  })

  it('first load is fire-and-forget: a pending loadURL still yields a visible, listed tab', () => {
    const manager = new BrowserPaneManager()
    const { page } = makeTempSite()
    const id = manager.createFileTab({
      role: 'user',
      workspaceId: 'ws-a',
      ownerSessionId: 'sess-a',
      kind: 'file-html',
      url: buildPoloFileUrl(page),
      subtreeRoot: join(page, '..'),
      loadUrl: buildPoloFileUrl(page),
    })
    // loadURL never resolves (mock hangs), yet the tab is alive and listed.
    expect((manager as any).instances.get(id)).toBeTruthy()
    expect(manager.listInstances().some((i) => i.id === id)).toBe(true)
  })

  it('an ERR_ABORTED rejection (CSP-cancelled navigation) does NOT kill the tab', async () => {
    const manager = new BrowserPaneManager()
    const { page } = makeTempSite()
    // The page view's loadURL rejects immediately (CSP-cancelled navigation).
    nextLoadUrlBehavior = 'reject'
    const id = manager.createFileTab({
      role: 'user',
      workspaceId: 'ws-a',
      ownerSessionId: 'sess-a',
      kind: 'file-html',
      url: buildPoloFileUrl(page),
      subtreeRoot: join(page, '..'),
      loadUrl: buildPoloFileUrl(page),
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect((manager as any).instances.get(id)).toBeTruthy()
    expect(manager.listInstances().some((i) => i.id === id)).toBe(true)
  })

  it('a DESTROYED webContents reclaims the instance and unregisters the subtree', async () => {
    const manager = new BrowserPaneManager()
    const { page } = makeTempSite()
    const id = manager.createFileTab({
      role: 'user',
      workspaceId: 'ws-a',
      ownerSessionId: 'sess-a',
      kind: 'file-html',
      url: buildPoloFileUrl(page),
      subtreeRoot: join(page, '..'),
      loadUrl: buildPoloFileUrl(page),
    })
    const wc = lastView().webContents
    expect(isRegisteredFileTabWebContents(wc.id)).toBe(true)
    wc.isDestroyed = () => true
    wc._emit('destroyed')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(isRegisteredFileTabWebContents(wc.id)).toBe(false)
    expect((manager as any).instances.has(id)).toBe(false)
  })
})

describe('POO-265 U8: file tab navigation rules (pure deny + frame matrix)', () => {
  function makeFileTab(manager: InstanceType<typeof BrowserPaneManager>, page: string) {
    return manager.createFileTab({
      role: 'user',
      workspaceId: 'ws-a',
      ownerSessionId: 'sess-a',
      kind: 'file-html',
      url: buildPoloFileUrl(page),
      subtreeRoot: join(page, '..'),
    })
  }

  it('will-navigate is a PURE DENY for every scheme (http(s), polo-file:, poloai:, mailto:)', () => {
    const manager = new BrowserPaneManager()
    const { page } = makeTempSite()
    makeFileTab(manager, page)
    const wc = lastView().webContents
    const handlers = wc._listeners['will-navigate'] as Array<(event: { preventDefault: () => void }, url: string) => void>
    expect(handlers.length).toBeGreaterThanOrEqual(1)
    for (const url of [
      'https://example.com/evil',
      'http://example.com/evil',
      buildPoloFileUrl(page),
      'poloai://open/session',
      'mailto:x@y.z',
      'file:///etc/hosts',
    ]) {
      let prevented = 0
      for (const handler of handlers) {
        const event = { preventDefault: () => { prevented++ } }
        handler(event, url)
      }
      expect(prevented).toBeGreaterThan(0)
    }
  })

  it('setWindowOpenHandler is a PURE DENY (window.open, target=_blank)', () => {
    const manager = new BrowserPaneManager()
    const { page } = makeTempSite()
    makeFileTab(manager, page)
    expect(lastWindowOpenHandler).not.toBeNull()
    for (const url of ['https://example.com/popup', 'about:blank']) {
      expect(lastWindowOpenHandler!({ url, disposition: 'new-window' }).action).toBe('deny')
    }
  })

  it('will-frame-navigate: main frame denied; local-initiator in-subtree sub frames pass; remote frames denied', () => {
    const manager = new BrowserPaneManager()
    const { page } = makeTempSite()
    makeFileTab(manager, page)
    const wc = lastView().webContents
    const allHandlers = (wc._listeners['will-frame-navigate'] as Array<(details: any) => void>)
    const handler = allHandlers.at(-1)
    expect(handler).toBeDefined()
    const target = buildPoloFileUrl(join(page, '..', 'frame.html'))
    // Main frame: denied even for the tab's own document.
    let prevented = 0
    handler!({ url: buildPoloFileUrl(page), isMainFrame: true, initiator: { url: buildPoloFileUrl(page) }, preventDefault: () => { prevented++ } })
    expect(prevented).toBe(1)
    // Sub frame with a local initiator: allowed (initial iframe / srcdoc loads).
    prevented = 0
    handler!({ url: target, isMainFrame: false, initiator: { url: buildPoloFileUrl(page) }, preventDefault: () => { prevented++ } })
    expect(prevented).toBe(0)
    // Sub frame from a remote initiator: denied.
    handler!({ url: target, isMainFrame: false, initiator: { url: 'https://evil.example/frame' }, preventDefault: () => { prevented++ } })
    expect(prevented).toBe(1)
    // Sub frame with a remote target: denied.
    prevented = 0
    handler!({ url: 'https://evil.example/frame', isMainFrame: false, initiator: { url: buildPoloFileUrl(page) }, preventDefault: () => { prevented++ } })
    expect(prevented).toBe(1)
  })

  it('regular web area tabs do NOT get the will-frame-navigate handler (unchanged surface)', () => {
    const manager = new BrowserPaneManager()
    manager.createAreaTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'web' })
    const wc = lastView().webContents
    expect(wc._listeners['will-frame-navigate']).toBeUndefined()
  })
})

describe('POO-265 U8: session-level installs on the file-tab session', () => {
  it('installs the polo-file handler, the deny-all permission policy and the download observer exactly once', () => {
    const manager = new BrowserPaneManager()
    const { page } = makeTempSite()
    manager.createFileTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'file-html', url: buildPoloFileUrl(page), subtreeRoot: join(page, '..') })
    const ses = sessionStubs.get(FILE_TAB_SESSION_PARTITION)
    expect(ses).toBeTruthy()
    expect(ses.protocol.handle).toHaveBeenCalledTimes(1)
    expect((ses.protocol.handle as any).mock.calls[0][0]).toBe('polo-file')
    expect(ses.setPermissionCheckHandler).toHaveBeenCalledTimes(1)
    expect(ses.setPermissionRequestHandler).toHaveBeenCalledTimes(1)
    expect(ses.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1)
    // A second file tab reuses the session without re-installing.
    manager.createFileTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'file-html', url: '/tmp/mock-workspace/x.pdf' })
    expect(ses.protocol.handle).toHaveBeenCalledTimes(1)
  })

  it('downloads without a user gesture are CANCELLED on the file session (browser partition unaffected)', () => {
    const manager = new BrowserPaneManager()
    const { page } = makeTempSite()
    manager.createFileTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'file-html', url: buildPoloFileUrl(page), subtreeRoot: join(page, '..') })
    // Also create a browser-partition tab so its session installs too.
    manager.createAreaTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'web' })

    const fileSes = sessionStubs.get(FILE_TAB_SESSION_PARTITION)
    const browserSes = sessionStubs.get('persist:browser-pane')
    const preventDefault = mock(() => {})
    const item = { hasUserGesture: () => false, getURL: () => 'polo-file://local/x.html', getFilename: () => 'x.html' }
    for (const handler of fileSes._downloadHandlers) handler({ preventDefault }, item, undefined)
    expect(preventDefault).toHaveBeenCalledTimes(fileSes._downloadHandlers.length)

    // The browser partition keeps its semantics: no gesture requirement.
    const browserPreventDefault = mock(() => {})
    for (const handler of browserSes._downloadHandlers) {
      handler({ preventDefault: browserPreventDefault }, { ...item, hasUserGesture: () => false }, undefined)
    }
    expect(browserPreventDefault).not.toHaveBeenCalled()
  })

  it('logout (destroyAllAndClearStorage) clears the file-tab partition together with the browser partition', async () => {
    const manager = new BrowserPaneManager()
    const { page } = makeTempSite()
    manager.createFileTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'file-html', url: buildPoloFileUrl(page), subtreeRoot: join(page, '..') })
    manager.createAreaTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'web' })
    await manager.destroyAllAndClearStorage()
    expect((sessionStubs.get('persist:browser-pane').clearStorageData as any).mock.calls.length).toBeGreaterThan(0)
    expect((sessionStubs.get(FILE_TAB_SESSION_PARTITION).clearStorageData as any).mock.calls.length).toBeGreaterThan(0)
  })

  it('a missing preload artifact logs an error but still opens the tab (no refusal)', () => {
    setFileTabPreloadPresentOverrideForTests(false)
    try {
      const manager = new BrowserPaneManager()
      const { page } = makeTempSite()
      const id = manager.createFileTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'file-html', url: buildPoloFileUrl(page), subtreeRoot: join(page, '..') })
      const view = lastView()
      expect(view._opts.webPreferences.preload).toBeUndefined()
      expect((manager as any).instances.get(id)).toBeTruthy()
    } finally {
      setFileTabPreloadPresentOverrideForTests(null)
    }
  })

  it('the preload is attached when the artifact is present (unit default)', () => {
    const manager = new BrowserPaneManager()
    const { page } = makeTempSite()
    manager.createFileTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'file-html', url: buildPoloFileUrl(page), subtreeRoot: join(page, '..') })
    const view = lastView()
    expect(String(view._opts.webPreferences.preload)).toContain('browser-file-tab-preload.cjs')
  })
})

describe('POO-265 U8 (dispatch revision 3): agent control never gates file tabs', () => {
  it('a file tab has no agent control state: the operating predicates read false, setAgentControlState does not touch it', () => {
    const manager = new BrowserPaneManager()
    const { page } = makeTempSite()
    const fileTabId = manager.createFileTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'file-html', url: buildPoloFileUrl(page), subtreeRoot: join(page, '..') })
    const agentTabId = manager.createAreaTab({ role: 'agent', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'web' })
    manager.bindAreaTab(agentTabId, 'sess-a', { workspaceId: 'ws-a' })
    // The assistant takes over the AGENT tab (the file tab is never an agent tab).
    manager.setAgentControlState('sess-a', 'taken_over')
    const fileInfo = manager.listInstances().find((i) => i.id === fileTabId)!
    expect(fileInfo.role).toBe('user')
    expect(fileInfo.agentControlActive).toBe(false)
    expect(fileInfo.agentControlMode).toBeUndefined()
    // The file tab is not the assistant's instance: navigation/close/present
    // gating (isAssistantOperating) reads false for it by construction.
    expect((manager as any).isAssistantOperating(fileTabId)).toBe(false)
  })
})

describe('POO-265 U8a r1 fixes on the pane manager', () => {
  it('suggestion 1: navigate() refuses a FILE tab — it never leaves its first document', async () => {
    const manager = new BrowserPaneManager()
    const { page } = makeTempSite()
    const id = manager.createFileTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'file-html', url: buildPoloFileUrl(page), subtreeRoot: join(page, '..') })
    const wc = lastView().webContents
    const loadCallsBefore = (wc.loadURL as any).mock.calls.length
    await expect(manager.navigate(id, 'https://example.com/')).rejects.toThrow(/file tab/)
    // Nothing was loaded — the page view stayed on its first document.
    expect((wc.loadURL as any).mock.calls.length).toBe(loadCallsBefore)
  })

  it('suggestion 4: a subtree registration failure reclaims the view and never leaves a half-registered instance', () => {
    const manager = new BrowserPaneManager()
    const instancesBefore = (manager as any).instances.size
    const ghostRoot = join(makeTempSite().root, 'gone')
    // `gone` does not exist → normalizeSubtreeRoot's realpathSync throws.
    expect(() => manager.createFileTab({
      role: 'user',
      workspaceId: 'ws-a',
      ownerSessionId: 'sess-a',
      kind: 'file-html',
      url: buildPoloFileUrl(join(ghostRoot, 'index.html')),
      subtreeRoot: ghostRoot,
    })).toThrow()
    // No instance entered the map, the view was closed, the registry is clean.
    expect((manager as any).instances.size).toBe(instancesBefore)
    const view = lastView()
    expect((view.webContents.close as any).mock.calls.length).toBe(1)
    expect(isRegisteredFileTabWebContents(view.webContents.id)).toBe(false)
  })

  it('suggestion 8: a failed file-tab partition clear on logout THROWS, like the browser partition', async () => {
    const manager = new BrowserPaneManager()
    const { page } = makeTempSite()
    manager.createFileTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'file-html', url: buildPoloFileUrl(page), subtreeRoot: join(page, '..') })
    manager.createAreaTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'web' })
    const fileSes = sessionStubs.get(FILE_TAB_SESSION_PARTITION)
    fileSes.clearStorageData = mock(async () => { throw new Error('clear failed') })
    await expect(manager.destroyAllAndClearStorage()).rejects.toThrow('clear failed')
    // The browser partition was still cleared (same order as before).
    expect((sessionStubs.get('persist:browser-pane').clearStorageData as any).mock.calls.length).toBeGreaterThan(0)
    expect((fileSes.clearStorageData as any).mock.calls.length).toBe(1)
  })
})


// ---------------------------------------------------------------------------
// POO-265 U9: the file tab's U7 context menu — U8b's fileTabContextMenuItems
// definitions wired onto the Main-side template. Constraints under test:
// the file items act on the OS only (the tab never leaves its first
// document), the web-only items are skipped for file tabs, and the generic
// web template is unchanged.
// ---------------------------------------------------------------------------
describe('POO-265 U9: file tab context menu (fileTabContextMenuItems wired)', () => {
  const menuLabels = (template: Array<Record<string, unknown>>) =>
    template.filter((item) => typeof item.label === 'string').map((item) => item.label)

  // The mocked electron module is created once per file — clear the shell /
  // clipboard recorders so each test asserts exactly its own calls.
  beforeEach(async () => {
    const { shell, clipboard } = await import('electron')
    for (const fn of [shell.openExternal, shell.openPath, shell.showItemInFolder, clipboard.writeText]) (fn as any).mockClear()
  })

  it('a rendered file tab shows the three file items and NO web-only link items', async () => {
    const manager = new BrowserPaneManager()
    const { page } = makeTempSite()
    const id = manager.createFileTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'file-html', url: buildPoloFileUrl(page), subtreeRoot: join(page, '..') })
    const instance = (manager as any).instances.get(id)
    const pageWc = instance.pageView.webContents
    const { Menu } = await import('electron')
    ;(Menu.buildFromTemplate as any).mockClear()

    pageWc._emit('context-menu', { isEditable: false, editFlags: { canCopy: true, canCut: false, canPaste: false, canSelectAll: false }, linkURL: 'polo-file://local/site/other.html', x: 4, y: 6 })

    expect((Menu.buildFromTemplate as any).mock.calls.length).toBe(1)
    const template = (Menu.buildFromTemplate as any).mock.calls[0][0] as Array<Record<string, unknown>>
    const labels = menuLabels(template)
    // U8b definitions, in their declared order (open-in-system-browser only
    // for rendered documents); the link items keep web semantics — U6U7-r1
    // seam gap 3: 「open link in new tab」 rides the U7 seam and the handler
    // routes polo-file: payloads to openFileForTab (a FILE tab), while
    // 「copy link address」 copies the DECODED display path.
    expect(labels).toEqual([
      'Back', 'Forward', 'Reload',
      'Copy',
      'Open link in new tab',
      'Copy link address',
      'Open in default browser', // browserArea.file.openInSystemBrowser
      'Open with default app',
      'Show in Finder',
    ])
    // No separate generic「用默认浏览器打开」beyond the file item — the raw
    // polo-file:// URL has no OS handler.
    expect(labels.filter((l) => l === 'Open in default browser').length).toBe(1)
    // click handlers act on the OS / open OTHER tabs, never navigate this
    // tab: the mirrored URL is untouched after clicking every item.
    const { shell, clipboard } = await import('electron')
    const seamCalls: Array<Record<string, unknown>> = []
    manager.onOpenLinkInNewTab((payload: Record<string, unknown>) => { seamCalls.push(payload) })
    const openSystem = template.find((item) => item.label === 'Open in default browser') as { click: () => void }
    const openDefaultApp = template.find((item) => item.label === 'Open with default app') as { click: () => void }
    const reveal = template.find((item) => item.label === 'Show in Finder') as { click: () => void }
    const openLink = template.find((item) => item.label === 'Open link in new tab') as { click: () => void }
    const copyLink = template.find((item) => item.label === 'Copy link address') as { click: () => void }
    openSystem.click()
    openDefaultApp.click()
    reveal.click()
    openLink.click()
    copyLink.click()
    // copyLinkAddress writes through a dynamic import — one tick for it.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect((shell.openExternal as any).mock.calls).toEqual([[`file://${page}`]])
    expect((shell.openPath as any).mock.calls).toEqual([[page]])
    expect((shell.showItemInFolder as any).mock.calls).toEqual([[page]])
    // The link items went through the U7 seam (payload names THIS tab and the
    // raw polo-file target — handlers/browser.ts routes it to openFileForTab)
    // and copied the DISPLAY PATH, not the internal scheme.
    expect(seamCalls).toEqual([{ instanceId: id, workspaceId: 'ws-a', sessionId: 'sess-a', url: 'polo-file://local/site/other.html' }])
    expect((clipboard.writeText as any).mock.calls).toEqual([['/site/other.html']])
    expect(instance.currentUrl).toBe(buildPoloFileUrl(page))
  })

  it('a viewer file tab (display path URL) omits open-in-system-browser', async () => {
    const manager = new BrowserPaneManager()
    const viewerPath = join(tmpdir(), `poo265-u9-viewer-${Date.now()}.pdf`)
    const id = manager.createFileTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'file-html', url: viewerPath })
    const instance = (manager as any).instances.get(id)
    const { Menu } = await import('electron')
    ;(Menu.buildFromTemplate as any).mockClear()

    instance.pageView.webContents._emit('context-menu', { isEditable: false, editFlags: { canCopy: true, canCut: false, canPaste: false, canSelectAll: false }, x: 0, y: 0 })

    const template = (Menu.buildFromTemplate as any).mock.calls[0][0] as Array<Record<string, unknown>>
    const labels = menuLabels(template)
    expect(labels).toEqual([
      'Back', 'Forward', 'Reload',
      'Copy',
      'Open with default app',
      'Show in Finder',
    ])
    const { shell } = await import('electron')
    ;(template.find((item) => item.label === 'Open with default app') as { click: () => void }).click()
    expect((shell.openPath as any).mock.calls).toEqual([[viewerPath]])
  })

  it('a WEB tab keeps the generic template (no file items leaked in)', async () => {
    const manager = new BrowserPaneManager()
    const id = manager.createAreaTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'web' })
    const instance = (manager as any).instances.get(id)
    const { Menu } = await import('electron')
    ;(Menu.buildFromTemplate as any).mockClear()

    instance.pageView.webContents._emit('context-menu', { isEditable: false, editFlags: { canCopy: true, canCut: false, canPaste: false, canSelectAll: false }, linkURL: 'https://example.com/next', x: 0, y: 0 })

    const template = (Menu.buildFromTemplate as any).mock.calls[0][0] as Array<Record<string, unknown>>
    const labels = menuLabels(template)
    expect(labels).toContain('Open link in new tab')
    expect(labels).toContain('Open in default browser')
    expect(labels).not.toContain('Open with default app')
    expect(labels).not.toContain('Show in Finder')
  })
})

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true })
})
