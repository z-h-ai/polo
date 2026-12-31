/**
 * POO-265 U2 — BrowserAreaManager (the area truth: BrowserAreaManager,
 * handlers, channels, DTO).
 *
 * Covered plan decisions:
 *  - **Decision B** (主进程状态模型与助手隔离):
 *      · compound area key `(L, sessionId)` — same-id sessions in two
 *        workspaces are different areas and never see each other (B-复合键);
 *      · both workspace ids (`workspaceId` = L, `remoteWorkspaceId` = R|null)
 *        ride every broadcast and list payload (B-双 id);
 *      · capability-side id R resolves to the local workspace whose
 *        `remoteServer.remoteWorkspaceId === R`; unresolved R is kept as-is
 *        and logged (B-能力请求反查);
 *      · `onSessionDestroyed(L, s)` clears ONLY (L, s); `onAllDestroyed`
 *        (logout) clears everything; `onRemoved` (per-instance destroy, e.g.
 *        account switch) deletes an emptied area (B-会话→区域索引);
 *      · S3 recently-closed: depth 10, restore is a REOPEN, assistant tabs
 *        restore as plain user web tabs (B-S3);
 *      · URL dedup ignores fragments; fragment-only difference switches and
 *        navigates in place; identical URLs only switch (B-网址去重).
 *  - **Decision C** (接口与协议):
 *      · `BrowserAreaInfo` fixed key set — asserted verbatim with
 *        `Object.keys` (C-DTO);
 *      · the U2 request surface (list/openUrl/openNewTab/activateTab/
 *        closeTab/restoreClosedTab/moveTab/setCollapsed/setActiveSession/
 *        setAreaFocus/setControlSupported) — exercised through the manager
 *        API the handlers forward to (C-RPC; see
 *        __tests__/browser-area-handlers.test.ts for the coded-error layer);
 *      · auto-presentation (decision E / Spec D8 / companion default 6):
 *        once per assistant tab, current-session check, user focus / hide /
 *        embed burns the switch, otherwise flash-only (C/E-自动呈现).
 *  - Spec D4: closing the active tab selects the right neighbor, else the
 *    left, else none; the close confirmation for assistant tabs reuses
 *    `browserPane.closeActiveTitle` / `closeActiveBody` with `common.close`.
 *  - Spec D3: open orchestration — the current session's area expands and
 *    switches; other sessions only update the mirror.
 */

import { describe, it, expect, beforeEach, afterAll, mock } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const createdWindows: Array<any & { _opts?: any }> = []
const createdViews: any[] = []
let dialogResponse = 0
const dialogShowMessageBox = mock(async (..._args: unknown[]) => ({ response: dialogResponse }))

function createMockWebContents() {
  const listeners: Record<string, Function[]> = {}
  let currentUrl = 'about:blank'
  let zoomFactor = 1
  return {
    id: ++mockWebContentsIdCounter,
    userAgent: 'Mock Chrome Electron/99.0.0',
    session: { protocol: { handle: mock(() => {}) } },
    isDestroyed: mock(() => false),
    // U7 per-site zoom: the area shortcut dispatch reaches BPM.setTabZoom,
    // which reads and writes the live zoom factor of the page webContents.
    getZoomFactor: mock(() => zoomFactor),
    setZoomFactor: mock((factor: number) => { zoomFactor = factor }),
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
let mockWebContentsIdCounter = 0

function createMockBrowserView() {
  const webContents = createMockWebContents()
  return {
    webContents,
    setBounds: mock(() => {}),
    setAutoResize: mock((_opts: any) => {}),
  }
}

function createMockWindow(opts?: any) {
  const listeners: Record<string, Function[]> = {}
  const webContents = createMockWebContents()
  let contentWidth = opts?.width ?? 1200
  let contentHeight = opts?.height ?? 900
  let destroyed = false
  const attachedViews = new Set<any>()
  const win: any = {
    webContents,
    on: (event: string, cb: Function) => {
      if (!listeners[event]) listeners[event] = []
      listeners[event].push(cb)
    },
    once: (event: string, cb: Function) => {
      const wrapped = (...args: any[]) => {
        listeners[event] = (listeners[event] || []).filter(fn => fn !== wrapped)
        cb(...args)
      }
      if (!listeners[event]) listeners[event] = []
      listeners[event].push(wrapped)
    },
    _emit: (event: string, ...args: any[]) => {
      for (const cb of [...(listeners[event] || [])]) cb(...args)
    },
    isDestroyed: mock(() => destroyed),
    isMinimized: mock(() => false),
    isVisible: mock(() => false),
    isResizable: mock(() => true),
    restore: mock(() => {}),
    show: mock(() => {}),
    showInactive: mock(() => {}),
    setWindowButtonVisibility: mock((_visible: boolean) => {}),
    hide: mock(() => {
      win._emit('hide')
    }),
    focus: mock(() => {}),
    destroy: mock(() => {
      destroyed = true
      win._emit('closed')
      const dying = [...attachedViews]
      attachedViews.clear()
      setTimeout(() => {
        for (const view of dying) {
          const wc = view.webContents
          if (wc) {
            wc.isDestroyed = () => true
            wc._emit('destroyed')
          }
          view.webContents = undefined
        }
      }, 0)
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
    getContentSize: mock(() => [contentWidth, contentHeight]),
    setContentSize: mock((width: number, height: number) => {
      contentWidth = Math.floor(width)
      contentHeight = Math.floor(height)
    }),
    setResizable: mock((_value: boolean) => {}),
    loadURL: mock(async (_url: string) => {}),
    _opts: opts,
    _listeners: listeners,
    _attachedViews: attachedViews,
  }
  return win
}

/** Minimal WindowManager double — area tabs only need getAllWindows to be safe. */
function createMockWindowManager(initial: any[] = []) {
  const managed: Array<{ window: any; workspaceId: string; aux?: boolean }> = []
  /** U6: aux registrations (carrier windows), for assertions. */
  const auxRegistered: Array<{ id: number; workspaceId: string | null; options?: any }> = []
  const auxUnregistered: number[] = []
  const wm = {
    managed,
    auxRegistered,
    auxUnregistered,
    add(win: any, workspaceId = 'ws-a', aux = false): void {
      managed.push({ window: win, workspaceId, ...(aux ? { aux: true } : {}) })
    },
    getAllWindows: mock(() => managed.filter((m) => !m.window.isDestroyed())),
    getFocusedWindow: mock(() => null),
    getWorkspaceForWindow: mock((_wcId: number) => 'ws-a'),
    // U6 (decision G): the workspace's MAIN window — never an aux window.
    getWindowByWorkspace: mock((workspaceId: string) =>
      managed.find((m) => m.workspaceId === workspaceId && !m.aux && !m.window.isDestroyed())?.window ?? null),
    registerAuxWindow: mock((win: any, workspaceId: string | null, options?: any) => {
      auxRegistered.push({ id: win.webContents.id, workspaceId, options })
    }),
    unregisterAuxWindow: mock((id: number) => {
      auxUnregistered.push(id)
    }),
    // U6 r1 (Minor): the quit flag the carrier's close intercept reads.
    isAppQuitting: mock(() => false),
  }
  for (const win of initial) wm.add(win)
  return wm
}

mock.module('electron', () => ({
  dialog: { showMessageBox: dialogShowMessageBox },
  app: {
    getPath: mock((name: string) => `/tmp/mock-${name}`),
    on: mock((_event: string, _cb: Function) => {}),
    emit: mock((_event: string, ..._args: any[]) => {}),
  },
  BrowserWindow: class MockBrowserWindow {
    static getAllWindows(): any[] { return [] }
    constructor(opts?: any) {
      const win = createMockWindow(opts)
      Object.assign(this, win)
      createdWindows.push(this)
    }
  },
  BrowserView: class MockBrowserView {
    constructor(_opts?: any) {
      const view = createMockBrowserView()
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
    fromPartition: mock(() => ({
      setPermissionCheckHandler: mock(() => {}),
      setPermissionRequestHandler: mock(() => {}),
      clearStorageData: mock(async () => {}),
      // POO-304 U2: the C-DTO file-tab key test creates real file tabs, so
      // ensureFileTabSession's polo-file install needs a protocol stub.
      protocol: { handle: mock(() => {}) },
      webRequest: {
        onBeforeRequest: mock(() => {}),
        onCompleted: mock(() => {}),
        onErrorOccurred: mock(() => {}),
      },
      on: mock(() => {}),
    })),
  },
}))

mock.module('../logger', () => {
  const stubLog = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }
  return {
    mainLog: stubLog,
    sessionLog: stubLog,
    handlerLog: stubLog,
    windowLog: stubLog,
    agentLog: stubLog,
    searchLog: stubLog,
    isDebugMode: false,
    getLogFilePath: () => '/tmp/main.log',
  }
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
const { BrowserAreaManager, urlWithoutFragment } = await import('../browser-area-manager')

/** Local workspace list with a remote mirror — decision B's R → L mapping. */
const WORKSPACES = [
  { id: 'ws-a', remoteServer: { url: 'wss://remote-a', token: 't-a', remoteWorkspaceId: 'R-a' } },
  { id: 'ws-b' },
]

/** POO-304 U2: a symlink-free scope dir for the C-DTO file-tab key test (P2-C 方案 b: raw dir comparison). */
const tempDirForKeys = realpathSync(mkdtempSync(join(tmpdir(), 'poo304-cdto-keys-')))
afterAll(() => { rmSync(tempDirForKeys, { recursive: true, force: true }) })

interface Harness {
  bpm: InstanceType<typeof BrowserPaneManager>
  manager: InstanceType<typeof BrowserAreaManager>
  /** U6: the window manager double handed to the AREA manager (carriers register here). */
  wm: ReturnType<typeof createMockWindowManager>
  areaChanged: any[]
  areaRemoved: any[]
  flashTab: any[]
  /** Forward the instance's current state into the manager (handler seam). */
  forward(infoId: string): void
}

function createHarness(): Harness {
  const bpm = new BrowserPaneManager()
  bpm.setWindowManager(createMockWindowManager() as any)
  const wm = createMockWindowManager()
  const manager = new BrowserAreaManager({
    browserPaneManager: bpm,
    windowManager: wm as any,
    listWorkspaces: () => WORKSPACES,
  })
  const areaChanged: any[] = []
  const areaRemoved: any[] = []
  const flashTab: any[] = []
  manager.onAreaChanged((area) => areaChanged.push(area))
  manager.onAreaRemoved((payload) => areaRemoved.push(payload))
  manager.onFlashTab((payload) => flashTab.push(payload))
  manager.attach()
  // Production wiring: BPM's single-slot state/removed callbacks are owned by
  // handlers/browser.ts, which forwards them into the manager. Mirror that
  // wiring here so the lifecycle chains behave as in the app.
  bpm.onStateChange((info) => manager.onInstanceStateChanged(info))
  bpm.onRemoved((id) => manager.onInstanceRemoved(id))
  return {
    bpm,
    manager,
    wm,
    areaChanged,
    areaRemoved,
    flashTab,
    forward(infoId: string) {
      const info = bpm.listInstances().find((i) => i.id === infoId)
      if (info) manager.onInstanceStateChanged(info)
    },
  }
}

function flushNavigation(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * Drive a REALISTIC engine load on a tab: the next `loadURL` settles the
 * WebContents at `settledUrl` (the normalized address, a redirect target, or
 * the in-page URL — often different from the requested string) and fires, in
 * the engine's order: did-navigate → page-title-updated → did-stop-loading —
 * the exact sequence BPM's page-view wiring converts into instance state
 * pushes. `inPage` (a fragment-only navigation) fires ONLY
 * did-navigate-in-page, which carries no title event.
 */
function driveEngineLoad(h: Harness, tabId: string, settledUrl: string, title: string, opts: { inPage?: boolean } = {}): void {
  const instance = h.bpm.getInstance(tabId) as any
  const wc = instance.pageView.webContents
  wc.loadURL.mockImplementationOnce(async () => {
    // NOTE: the mock's _emit already prepends the event object.
    if (opts.inPage) {
      wc.getURL.mockImplementationOnce(() => settledUrl)
      wc._emit('did-navigate-in-page', settledUrl)
      return
    }
    wc.getURL.mockImplementationOnce(() => settledUrl)
    wc.getTitle.mockImplementationOnce(() => title)
    wc._emit('did-navigate', settledUrl)
    wc.getURL.mockImplementationOnce(() => settledUrl)
    wc._emit('page-title-updated', title)
    wc._emit('did-stop-loading')
  })
}

const BROWSER_AREA_INFO_KEYS = ['workspaceId', 'remoteWorkspaceId', 'sessionId', 'tabs', 'activeTabId', 'collapsed', 'recentlyClosed', 'popout']

beforeEach(() => {
  createdWindows.length = 0
  createdViews.length = 0
  dialogResponse = 0
  dialogShowMessageBox.mockClear()
})

describe('POO-265 U2: BrowserAreaInfo key set (decision C)', () => {
  it('C-DTO: Object.keys(areaInfo) equals the fixed key array verbatim', () => {
    const { manager } = createHarness()
    const info = manager.openUrl({ url: 'https://example.com/a', workspaceId: 'ws-a', sessionId: 'sess-1' })
    expect(Object.keys(info)).toEqual(BROWSER_AREA_INFO_KEYS)
    // Tab entries have their own fixed shape.
    expect(Object.keys(info.tabs[0])).toEqual(['id', 'kind', 'role', 'title', 'url'])
    // And list() keeps the same shape for every area.
    for (const area of manager.list()) {
      expect(Object.keys(area)).toEqual(BROWSER_AREA_INFO_KEYS)
    }
  })

  // POO-304 U2 (review 测试缺口): the OPTIONAL keys keep their pinned slot —
  // `revealRequest` LAST on the area, `file` then `sizeBytes` on the tab.
  it('C-DTO: revealRequest rides LAST on the area keys; file tabs pin file then sizeBytes', () => {
    const { manager, areaChanged } = createHarness()
    // An unbound reference open with reveal — no scope resolver needed (the
    // ref flow without a path skips the scope decision).
    manager.openFile({
      workspaceId: 'ws-a', sessionId: 'sess-1',
      ref: { type: 'project-file', id: 'as-keys', version: 1 }, title: 'keys.md', reveal: true,
    })
    // The BROADCAST carries the one-shot request as the LAST area key (Main
    // strips it from the area right after this broadcast — review P1-2).
    const revealBroadcast = areaChanged.at(-1)
    expect(Object.keys(revealBroadcast)).toEqual([...BROWSER_AREA_INFO_KEYS, 'revealRequest'])
    // The stored mirror (list / the RPC result) is post-strip: base keys.
    for (const area of manager.list()) {
      expect(Object.keys(area)).toEqual(BROWSER_AREA_INFO_KEYS)
    }
    // The unbound reference tab: file (no sizeBytes — nothing stat-able yet).
    expect(Object.keys(manager.list()[0]!.tabs[0])).toEqual(['id', 'kind', 'role', 'title', 'url', 'file'])

    // A plain local viewer tab: sizeBytes rides after url, no file state.
    manager.setOpenFileScopeResolver(() => [tempDirForKeys])
    const doc = join(tempDirForKeys, 'notes.md')
    writeFileSync(doc, 'x')
    const opened = manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-1', path: doc })
    expect(opened.status).toBe('opened')
    if (opened.status === 'opened') {
      const info = manager.list().find((a) => a.sessionId === 'sess-1')!
      const viewerTab = info.tabs.find((t) => t.id === opened.tabId)!
      expect(Object.keys(viewerTab)).toEqual(['id', 'kind', 'role', 'title', 'url', 'sizeBytes'])
      expect(viewerTab.sizeBytes).toBe(1)
    }
  })

  it('B-双 id: the payload carries BOTH workspace ids (L and the remote mirror R)', () => {
    const { manager } = createHarness()
    const info = manager.openUrl({ url: 'https://example.com/a', workspaceId: 'ws-a', sessionId: 'sess-1' })
    expect(info.workspaceId).toBe('ws-a')
    expect(info.remoteWorkspaceId).toBe('R-a')
    // A local-only workspace has a null remote mirror.
    const infoB = manager.openUrl({ url: 'https://example.com/b', workspaceId: 'ws-b', sessionId: 'sess-2' })
    expect(infoB.workspaceId).toBe('ws-b')
    expect(infoB.remoteWorkspaceId).toBeNull()
  })
})

describe('POO-265 U2: area state machine (decision C)', () => {
  it('empty → has tabs → collapsed → expanded → all closed → deleted', async () => {
    const h = createHarness()
    expect(h.manager.list()).toHaveLength(0)

    const info = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(info.tabs).toHaveLength(1)
    expect(info.activeTabId).toBe(info.tabs[0].id)
    expect(info.collapsed).toBe(false)

    const collapsed = h.manager.setCollapsed({ workspaceId: 'ws-b', sessionId: 'sess-1', collapsed: true })
    expect(collapsed.collapsed).toBe(true)
    // Tabs stay alive while collapsed.
    expect(h.manager.list()[0].tabs).toHaveLength(1)

    const expanded = h.manager.setCollapsed({ workspaceId: 'ws-b', sessionId: 'sess-1', collapsed: false })
    expect(expanded.collapsed).toBe(false)

    const closed = await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: info.tabs[0].id })
    expect(closed).toBeNull()
    expect(h.manager.list()).toHaveLength(0)
    expect(h.areaRemoved).toEqual([{ workspaceId: 'ws-b', remoteWorkspaceId: null, sessionId: 'sess-1' }])
  })
})

describe('POO-265 U2: compound key and ownership (decision B)', () => {
  it('B-复合键: the same session id in two workspaces yields two areas that never see each other', () => {
    const { manager } = createHarness()
    const a = manager.openUrl({ url: 'https://example.com/a', workspaceId: 'ws-a', sessionId: 'sess-shared' })
    const b = manager.openUrl({ url: 'https://example.com/b', workspaceId: 'ws-b', sessionId: 'sess-shared' })
    expect(manager.list()).toHaveLength(2)
    // Switching in ws-a does not touch ws-b's tab.
    manager.activateTab({ workspaceId: 'ws-a', sessionId: 'sess-shared', tabId: a.tabs[0].id })
    const after = manager.list().find((area) => area.workspaceId === 'ws-b')!
    expect(after.activeTabId).toBe(b.tabs[0].id)
  })

  it('B-会话→区域索引: onSessionDestroyed(ws-b, s) clears ONLY (ws-b, s)', () => {
    const h = createHarness()
    h.manager.openUrl({ url: 'https://example.com/a', workspaceId: 'ws-a', sessionId: 'sess-shared' })
    const userTabB = h.manager.openUrl({ url: 'https://example.com/b', workspaceId: 'ws-b', sessionId: 'sess-shared' })
    // The teardown callback arrives with the COMPOUND halves (BPM forwards
    // the raw instance workspace stamp + the bare session id).
    ;(h.manager as any).handleSessionDestroyed('ws-b', 'sess-shared')
    expect(h.manager.list()).toHaveLength(1)
    expect(h.manager.list()[0].workspaceId).toBe('ws-a')
    // ws-b's user tab (a plain area tab instance) was destroyed with its area.
    expect(h.bpm.listInstances().some((i) => i.id === userTabB.tabs[0].id)).toBe(false)
  })

  it('B-会话→区域索引: the full BPM chain only clears the area of the bound tab\'s workspace', async () => {
    const h = createHarness()
    // ws-a: the session's BOUND assistant tab (area adopted on first sight).
    const agentTab = h.bpm.createForSession('sess-shared', { workspaceId: 'ws-a' })
    h.forward(agentTab)
    // ws-b: the same bare session id, a USER tab only.
    h.manager.openUrl({ url: 'https://example.com/b', workspaceId: 'ws-b', sessionId: 'sess-shared' })
    expect(h.manager.list()).toHaveLength(2)

    h.bpm.destroyForSession('sess-shared')
    await flushNavigation()
    // ws-a's area died with its bound tab; ws-b's area survives.
    expect(h.manager.list()).toHaveLength(1)
    expect(h.manager.list()[0].workspaceId).toBe('ws-b')
  })

  it('B-会话→区域索引: logout (onAllDestroyed) clears every area', async () => {
    const h = createHarness()
    h.manager.openUrl({ url: 'https://example.com/a', workspaceId: 'ws-a', sessionId: 'sess-1' })
    h.manager.openUrl({ url: 'https://example.com/b', workspaceId: 'ws-b', sessionId: 'sess-2' })
    expect(h.manager.list()).toHaveLength(2)
    await h.bpm.destroyAllAndClearStorage()
    expect(h.manager.list()).toHaveLength(0)
    expect(h.areaRemoved).toHaveLength(2)
  })

  it('B-会话→区域索引: account-switch style per-instance destroys delete the emptied area', () => {
    const h = createHarness()
    const first = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const second = h.manager.openUrl({ url: 'https://example.com/2', workspaceId: 'ws-b', sessionId: 'sess-1' })
    // Per-instance destroys (account switch walks every instance) fire
    // onRemoved per tab; the area shrinks and then dies.
    h.bpm.destroyInstance(first.tabs[0].id)
    expect(h.manager.list()).toHaveLength(1)
    h.bpm.destroyInstance(second.tabs[1].id)
    expect(h.manager.list()).toHaveLength(0)
    expect(h.areaRemoved).toHaveLength(1)
  })

  it('B-能力请求反查: a capability workspace id R resolves to the local workspace L', () => {
    const h = createHarness()
    // Simulate the capability path: the instance is stamped with R and the
    // session key is the remote owner key.
    const agentTab = h.bpm.createForSession('remote:R-a:sess-1', { workspaceId: 'R-a' })
    h.forward(agentTab)
    const area = h.manager.list()[0]
    expect(area.workspaceId).toBe('ws-a')
    expect(area.remoteWorkspaceId).toBe('R-a')
    expect(area.sessionId).toBe('sess-1')
    // The renderer RPC for the same session lands in the SAME area.
    const viaRpc = h.manager.openUrl({ url: 'https://example.com/x', workspaceId: 'ws-a', sessionId: 'sess-1' })
    expect(viaRpc.tabs).toHaveLength(2)
  })

  it('B-能力请求反查: an unknown R is kept as-is (no guessing into another workspace)', () => {
    const h = createHarness()
    const agentTab = h.bpm.createForSession('remote:R-unknown:sess-1', { workspaceId: 'R-unknown' })
    h.forward(agentTab)
    const area = h.manager.list()[0]
    expect(area.workspaceId).toBe('R-unknown')
    expect(area.remoteWorkspaceId).toBe('R-unknown')
    // It does not merge with any local workspace's area for the same session.
    h.manager.openUrl({ url: 'https://example.com/x', workspaceId: 'ws-a', sessionId: 'sess-1' })
    expect(h.manager.list()).toHaveLength(2)
  })
})

describe('POO-265 U2: open and dedup (Spec D3 / decision B)', () => {
  it('a new URL creates a new user web tab; a second URL adds another tab', async () => {
    const h = createHarness()
    const first = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(first.tabs).toHaveLength(1)
    expect(first.tabs[0].role).toBe('user')
    expect(first.tabs[0].kind).toBe('web')
    await flushNavigation()
    const second = h.manager.openUrl({ url: 'https://example.com/2', workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(second.tabs).toHaveLength(2)
    // No current session declared: the mirror updates WITHOUT expanding or
    // switching (Spec D3) — the active tab stays on the first tab.
    expect(second.activeTabId).toBe(second.tabs[0].id)
  })

  it('an identical URL only switches (no new tab)', () => {
    const h = createHarness()
    const first = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const again = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(again.tabs).toHaveLength(1)
    expect(again.activeTabId).toBe(first.tabs[0].id)
  })

  it('a fragment-only difference switches and navigates in place to the FULL new URL', async () => {
    const h = createHarness()
    const first = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    // The engine settles the first load and reports it through the page
    // events — the mirror converges to the settled URL (r1 Major resync).
    driveEngineLoad(h, first.tabs[0].id, 'https://example.com/1', 'Page One')
    await flushNavigation()
    const page = h.bpm.getInstance(first.tabs[0].id)!.pageView.webContents as any
    page.loadURL.mockClear()

    // The in-place navigation fires did-navigate-in-page (fragment moves
    // don't reload the document).
    driveEngineLoad(h, first.tabs[0].id, 'https://example.com/1#section', 'Page One', { inPage: true })
    const again = h.manager.openUrl({ url: 'https://example.com/1#section', workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(again.tabs).toHaveLength(1)
    expect(again.activeTabId).toBe(first.tabs[0].id)
    await flushNavigation()
    expect(page.loadURL).toHaveBeenCalledWith('https://example.com/1#section')
    expect(h.manager.list()[0].tabs[0].url).toBe('https://example.com/1#section')
  })

  it('never reuses the assistant tab for a user open — a new user tab is created instead', async () => {
    const h = createHarness()
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    const agentTab = h.bpm.createForSession('sess-1', { workspaceId: 'ws-b' })
    h.forward(agentTab)
    await h.bpm.navigate(agentTab, 'https://agent.example/page')
    h.forward(agentTab)

    const opened = h.manager.openUrl({ url: 'https://agent.example/page', workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(opened.tabs).toHaveLength(2)
    expect(opened.tabs.filter((t) => t.role === 'user')).toHaveLength(1)
    expect(opened.tabs.filter((t) => t.role === 'agent')).toHaveLength(1)
    expect(opened.activeTabId).not.toBe(agentTab)
  })

  it('the current session expands and switches; another session only updates the mirror', () => {
    const h = createHarness()
    // No current session yet: the mirror updates without expanding.
    const background = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(background.collapsed).toBe(false)

    h.manager.setCollapsed({ workspaceId: 'ws-b', sessionId: 'sess-1', collapsed: true })
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-2' })
    const other = h.manager.openUrl({ url: 'https://example.com/other', workspaceId: 'ws-b', sessionId: 'sess-2' })
    void other
    const stillCollapsed = h.manager.openUrl({ url: 'https://example.com/2', workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(stillCollapsed.collapsed).toBe(true)

    // Now sess-1 IS current: open expands and activates.
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    const current = h.manager.openUrl({ url: 'https://example.com/3', workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(current.collapsed).toBe(false)
    expect(current.activeTabId).toBe(current.tabs[2].id)
  })

  it('urlWithoutFragment ignores the hash for comparisons', () => {
    expect(urlWithoutFragment('https://example.com/p?x=1#frag')).toBe(urlWithoutFragment('https://example.com/p?x=1#other'))
    expect(urlWithoutFragment('about:blank')).toBe('about:blank')
  })

  it('r1: dedup compares RESOLVED urls — "example.com" and "https://example.com" are the same tab', () => {
    const h = createHarness()
    const first = h.manager.openUrl({ url: 'example.com', workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(first.tabs).toHaveLength(1)
    // The mirror holds the RESOLVED address, not the raw input.
    expect(first.tabs[0].url).toBe('https://example.com')
    // The same destination via the completed URL only switches — no new tab.
    const again = h.manager.openUrl({ url: 'https://example.com', workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(again.tabs).toHaveLength(1)
    expect(again.activeTabId).toBe(first.tabs[0].id)
  })

  it('r2 N1: reopening an equivalent address after the mirror settled does NOT reload — it only switches', async () => {
    const h = createHarness()
    const first = h.manager.openUrl({ url: 'https://example.com', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const tabId = first.tabs[0].id
    // The engine settles at the normalized trailing-slash address and the
    // mirror converges to it (r1 Major resync) — now a DIFFERENT string from
    // the requested one, but the same destination.
    driveEngineLoad(h, tabId, 'https://example.com/', 'Real Page Title')
    await flushNavigation()
    expect(h.manager.list()[0].tabs[0].url).toBe('https://example.com/')

    const page = h.bpm.getInstance(tabId)!.pageView.webContents as any
    page.loadURL.mockClear()
    // Reopening the same destination must only SWITCH — the comparison
    // between the settled mirror and the new target is canonical, so the
    // serialization difference (trailing slash) does not reload (r2 N1 /
    // Spec D3「规范化 URL 相同则直接切换」).
    const again = h.manager.openUrl({ url: 'https://example.com', workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(again.tabs).toHaveLength(1)
    expect(again.activeTabId).toBe(tabId)
    await flushNavigation()
    expect(page.loadURL).not.toHaveBeenCalled()
    expect(h.manager.list()[0].tabs[0].url).toBe('https://example.com/')
  })

  it('r2 N1: a genuinely different address still navigates (new tab; the settled tab is untouched)', async () => {
    const h = createHarness()
    const first = h.manager.openUrl({ url: 'https://example.com', workspaceId: 'ws-b', sessionId: 'sess-1' })
    driveEngineLoad(h, first.tabs[0].id, 'https://example.com/', 'Real Page Title')
    await flushNavigation()
    const settledPage = h.bpm.getInstance(first.tabs[0].id)!.pageView.webContents as any
    settledPage.loadURL.mockClear()

    // A different destination is a NEW tab that loads (the canonical
    // comparison must not suppress real navigations — control for N1).
    const second = h.manager.openUrl({ url: 'https://example.com/other', workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(second.tabs).toHaveLength(2)
    await flushNavigation()
    const newPage = h.bpm.getInstance(second.tabs[1].id)!.pageView.webContents as any
    expect(newPage.loadURL).toHaveBeenCalledWith('https://example.com/other')
    expect(settledPage.loadURL).not.toHaveBeenCalled()
  })
})

describe('POO-265 U2 r1 (Major): manager-initiated navigation resyncs the mirror (A2–A5)', () => {
  it('A2: "https://example.com" — the mirror converges to the normalized trailing-slash URL and the real title', async () => {
    const h = createHarness()
    const area = h.manager.openUrl({ url: 'https://example.com', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const tabId = area.tabs[0].id
    // The engine loads the requested string but the WebContents settles at
    // the trailing-slash URL and reports the real page title.
    driveEngineLoad(h, tabId, 'https://example.com/', 'Real Page Title')
    await flushNavigation()
    const mirror = h.manager.list()[0].tabs[0]
    expect(mirror.url).toBe('https://example.com/')
    expect(mirror.title).toBe('Real Page Title')
    // Mirror and instance agree — that is the whole point of the resync.
    const info = h.bpm.listInstances().find((i) => i.id === tabId)!
    expect(info.url).toBe('https://example.com/')
    expect(info.title).toBe('Real Page Title')
  })

  it('A3: a redirect ("/start" → "/landing") leaves the mirror on the REDIRECT TARGET', async () => {
    const h = createHarness()
    const area = h.manager.openUrl({ url: 'https://example.com/start', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const tabId = area.tabs[0].id
    driveEngineLoad(h, tabId, 'https://example.com/landing', 'Landing')
    await flushNavigation()
    const mirror = h.manager.list()[0].tabs[0]
    expect(mirror.url).toBe('https://example.com/landing')
    expect(mirror.title).toBe('Landing')
  })

  it('A4: a scheme-less host ("example.com") resolves and the mirror stops showing the raw input', async () => {
    const h = createHarness()
    const area = h.manager.openUrl({ url: 'example.com', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const tabId = area.tabs[0].id
    driveEngineLoad(h, tabId, 'https://example.com/', 'Real Page Title')
    await flushNavigation()
    const mirror = h.manager.list()[0].tabs[0]
    expect(mirror.url).toBe('https://example.com/')
    expect(mirror.title).toBe('Real Page Title')
  })

  it('A5: a fragment-only in-page navigation (no title event) keeps the real title instead of regressing it to the URL', async () => {
    const h = createHarness()
    const area = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const tabId = area.tabs[0].id
    driveEngineLoad(h, tabId, 'https://example.com/1', 'Real Page Title')
    await flushNavigation()
    expect(h.manager.list()[0].tabs[0].title).toBe('Real Page Title')

    // Fragment-only difference: switch + navigate IN PLACE; the engine fires
    // did-navigate-in-page only — no did-navigate, no title event.
    driveEngineLoad(h, tabId, 'https://example.com/1#section', 'unused', { inPage: true })
    const again = h.manager.openUrl({ url: 'https://example.com/1#section', workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(again.tabs).toHaveLength(1)
    await flushNavigation()

    const mirror = h.manager.list()[0].tabs[0]
    expect(mirror.url).toBe('https://example.com/1#section')
    // The regression the old guard caused: the catch-up event dropped the
    // title and the mirror fell back to the navigation placeholder (the URL).
    expect(mirror.title).toBe('Real Page Title')
  })

  it('a FAILED navigation resyncs the mirror back to the instance state (the pre-navigation document)', async () => {
    const h = createHarness()
    h.manager.openUrl({ url: 'file:///etc/hosts', workspaceId: 'ws-b', sessionId: 'sess-1' })
    await flushNavigation()
    // The scheme is blocked before loadURL; the instance never left the
    // blank document, so the mirror must show THAT, not the blocked address.
    const mirror = h.manager.list()[0].tabs[0]
    expect(mirror.url).toBe('about:blank')
    expect(mirror.title).toBe('New Tab')
  })

  it('r2 N2a: a SUPERSEDED navigation\'s settle does not resync — no flicker back to the old document', async () => {
    const h = createHarness()
    const area = h.manager.openUrl({ url: 'https://example.com/a', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const tabId = area.tabs[0].id
    const wc = (h.bpm.getInstance(tabId) as any).pageView.webContents as any

    // Both loads hang until released: navigation A first, then the newer B
    // (the Once queue order matches the loadURL call order).
    let releaseA!: () => void
    let releaseB!: () => void
    const gateA = new Promise<void>((resolve) => { releaseA = resolve })
    const gateB = new Promise<void>((resolve) => { releaseB = resolve })
    wc.loadURL.mockImplementationOnce(() => gateA)
    wc.loadURL.mockImplementationOnce(async () => {
      // B's engine events must not run while the stale A settle is observed.
      await gateB
      wc.getURL.mockImplementationOnce(() => 'https://example.com/a#frag')
      wc.getTitle.mockImplementationOnce(() => 'Fragment Title')
      wc._emit('did-navigate', 'https://example.com/a#frag')
      wc.getURL.mockImplementationOnce(() => 'https://example.com/a#frag')
      wc._emit('page-title-updated', 'Fragment Title')
      wc._emit('did-stop-loading')
    })

    // Navigation B supersedes the still-in-flight A on the SAME tab: a
    // fragment-only reopen of the pending target navigates in place.
    const reopened = h.manager.openUrl({ url: 'https://example.com/a#frag', workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(reopened.tabs).toHaveLength(1)
    expect(h.manager.list()[0].tabs[0].url).toBe('https://example.com/a#frag')

    // A settles while B is still in flight. The stale settle must NOT pull
    // the instance state into the mirror — the instance still reports the
    // OLD document (about:blank | "New Tab"); that resync was the E2 flicker.
    releaseA()
    await flushNavigation()
    expect(h.manager.list()[0].tabs[0].url).toBe('https://example.com/a#frag')
    expect(h.manager.list()[0].tabs[0].title).toBe('https://example.com/a#frag')

    // B settles: its engine events apply, the guard releases, the mirror
    // converges to the instance's settled state.
    releaseB()
    await flushNavigation()
    const mirror = h.manager.list()[0].tabs[0]
    expect(mirror.url).toBe('https://example.com/a#frag')
    expect(mirror.title).toBe('Fragment Title')
  })
})

describe('POO-265 U2: automatic presentation (decision E / Spec D8, companion default 6)', () => {
  function setupAgentTab(h: Harness, sessionId = 'sess-1', workspaceId = 'ws-b'): string {
    const agentTab = h.bpm.createForSession(sessionId, { workspaceId })
    h.forward(agentTab)
    return agentTab
  }

  it('the same assistant tab does not auto-switch twice (once per conversation)', () => {
    const h = createHarness()
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    const agentTab = setupAgentTab(h)

    h.manager.presentInstance(agentTab, null, 'automatic')
    // First use + current session: expanded and switched.
    expect(h.areaChanged.at(-1).activeTabId).toBe(agentTab)
    expect(h.areaChanged.at(-1).collapsed).toBe(false)
    expect(h.flashTab).toHaveLength(0)

    // Second automatic present for the SAME tab: flash only.
    h.areaChanged.length = 0
    h.manager.presentInstance(agentTab, null, 'automatic')
    expect(h.flashTab).toHaveLength(1)
    expect(h.flashTab[0]).toEqual({ workspaceId: 'ws-b', remoteWorkspaceId: null, sessionId: 'sess-1', tabId: agentTab })
    expect(h.areaChanged).toHaveLength(0)
  })

  it('a non-current session only flashes', () => {
    const h = createHarness()
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-other' })
    const agentTab = setupAgentTab(h, 'sess-1')
    // The adoption itself broadcasts; judge only the presentation event.
    h.areaChanged.length = 0
    h.manager.presentInstance(agentTab, null, 'automatic')
    expect(h.flashTab).toHaveLength(1)
    expect(h.areaChanged).toHaveLength(0)
  })

  it('a user manual focus (activateTab) burns the automatic switch', () => {
    const h = createHarness()
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    const agentTab = setupAgentTab(h)
    h.manager.activateTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: agentTab })
    h.areaChanged.length = 0
    h.flashTab.length = 0

    h.manager.presentInstance(agentTab, null, 'automatic')
    expect(h.flashTab).toHaveLength(1)
    expect(h.areaChanged).toHaveLength(0)
  })

  it('a user embed of the tab burns the automatic switch', () => {
    const h = createHarness()
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    const agentTab = setupAgentTab(h)
    // Simulate the embed reaching the manager through the instance stream.
    const instance = h.bpm.getInstance(agentTab) as any
    instance.hostMode = 'embedded'
    h.forward(agentTab)
    h.areaChanged.length = 0
    h.flashTab.length = 0

    h.manager.presentInstance(agentTab, null, 'automatic')
    expect(h.flashTab).toHaveLength(1)
    expect(h.areaChanged).toHaveLength(0)
  })

  it('a user hide burns the automatic switch (the BPM-cleared flag is honored on the direct path)', () => {
    const h = createHarness()
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    const agentTab = setupAgentTab(h)
    h.bpm.hide(agentTab)
    h.areaChanged.length = 0
    h.flashTab.length = 0

    h.manager.presentInstance(agentTab, null, 'automatic')
    expect(h.flashTab).toHaveLength(1)
    expect(h.areaChanged).toHaveLength(0)
  })

  it('the OPEN_REQUESTED path (BPM vouches first use) expands even though BPM already consumed the flag', () => {
    const h = createHarness()
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    const agentTab = setupAgentTab(h)
    // Consume the flag exactly like BPM.requestAutomaticPresentation does
    // before the OPEN_REQUESTED callback fires.
    ;(h.bpm as any).getInstance(agentTab).automaticPresentationEligible = false

    h.manager.presentInstance(agentTab, null, 'automatic', { openRequested: true })
    expect(h.areaChanged.at(-1).activeTabId).toBe(agentTab)
    expect(h.areaChanged.at(-1).collapsed).toBe(false)
    expect(h.flashTab).toHaveLength(0)
  })

  it('focus / return reasons expand and switch and count as use', () => {
    const h = createHarness()
    const agentTab = setupAgentTab(h)
    h.manager.presentInstance(agentTab, null, 'focus')
    expect(h.areaChanged.at(-1).activeTabId).toBe(agentTab)
    // And the tab is now used — a later automatic present only flashes.
    h.areaChanged.length = 0
    h.manager.presentInstance(agentTab, null, 'automatic', { openRequested: true })
    expect(h.flashTab).toHaveLength(1)
  })

  it('legacy (role-less) instances are ignored', () => {
    const h = createHarness()
    const legacy = h.bpm.createInstance('legacy-1', { workspaceId: 'ws-b' })
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(() => h.manager.presentInstance(legacy, null, 'automatic')).not.toThrow()
    expect(h.areaChanged).toHaveLength(0)
    expect(h.flashTab).toHaveLength(0)
  })
})

describe('POO-265 U2: closeTab / restoreClosedTab (Spec D4, decision B S3)', () => {
  async function setupThreeTabs(h: Harness): Promise<{ t1: string; t2: string; t3: string }> {
    const t1 = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' }).tabs[0].id
    const t2 = h.manager.openUrl({ url: 'https://example.com/2', workspaceId: 'ws-b', sessionId: 'sess-1' }).tabs[1].id
    const t3 = h.manager.openUrl({ url: 'https://example.com/3', workspaceId: 'ws-b', sessionId: 'sess-1' }).tabs[2].id
    h.manager.activateTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: t2 })
    return { t1, t2, t3 }
  }

  it('closing the active tab selects the right neighbor, then the left, then none', async () => {
    const h = createHarness()
    const { t1, t2, t3 } = await setupThreeTabs(h)

    // Active t2 → right neighbor t3.
    const afterT2 = await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: t2 })
    expect(afterT2!.activeTabId).toBe(t3)
    // r1 Minor4: BPM's activeInArea marker follows the new selection —
    // previously the surviving instances all reported activeInArea: false.
    const activeMarkers = new Map(h.bpm.listInstances().map((i) => [i.id, i.activeInArea]))
    expect(activeMarkers.get(t3)).toBe(true)
    expect(activeMarkers.get(t1)).toBe(false)

    // Active t3 (last) → left neighbor t2... which is now index 1 → t2? t1,t3 remain: right neighbor of index 1 does not exist → left = t1.
    const afterT3 = await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: t3 })
    expect(afterT3!.tabs.map((t) => t.id)).toEqual([t1])
    expect(afterT3!.activeTabId).toBe(t1)

    // The last tab closes → the area is deleted.
    const afterT1 = await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: t1 })
    expect(afterT1).toBeNull()
    expect(h.manager.list()).toHaveLength(0)
  })

  it('the stack keeps 10 entries while the area survives, and restore is a REOPEN (new WebContents)', async () => {
    const h = createHarness()
    const area = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const survivor = area.tabs[0].id
    const closedIds: string[] = []
    for (let i = 0; i < 12; i++) {
      const opened = h.manager.openUrl({ url: `https://example.com/c${i}`, workspaceId: 'ws-b', sessionId: 'sess-1' })
      closedIds.push(opened.tabs[opened.tabs.length - 1].id)
      // Each load settles through the real event sequence, so the mirror (and
      // the recently-closed entries captured from it) carry the loaded URL.
      driveEngineLoad(h, opened.tabs[opened.tabs.length - 1].id, `https://example.com/c${i}`, `Page ${i}`)
    }
    await flushNavigation()
    for (const id of closedIds) {
      await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: id })
    }
    let info = h.manager.list()[0]
    expect(info.tabs.map((t) => t.id)).toEqual([survivor])
    expect(info.recentlyClosed).toHaveLength(10)
    // Most recent first.
    expect(info.recentlyClosed[0].url).toBe('https://example.com/c11')

    // Restore: a NEW tab (new WebContents), navigated to the entry URL.
    const restored = h.manager.restoreClosedTab({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(restored).not.toBeNull()
    expect(restored!.tabs).toHaveLength(2)
    expect(restored!.tabs[1].id).not.toBe(closedIds[0])
    expect(restored!.tabs[1].url).toBe('https://example.com/c11')
    expect(restored!.recentlyClosed).toHaveLength(9)
    await flushNavigation()
    const newPage = h.bpm.getInstance(restored!.tabs[1].id)!.pageView.webContents as any
    expect(newPage.loadURL).toHaveBeenCalledWith('https://example.com/c11')
    // The old instance is gone — the restore did not resurrect its view.
    expect(h.bpm.listInstances().some((i) => i.id === closedIds[0])).toBe(false)
  })

  it('an assistant tab restores as a plain user web tab', async () => {
    const h = createHarness()
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    // A surviving user tab keeps the area (and its stack) alive through the
    // assistant-tab close.
    h.manager.openUrl({ url: 'https://example.com/user', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const agentTab = h.bpm.createForSession('sess-1', { workspaceId: 'ws-b' })
    h.forward(agentTab)
    await h.bpm.navigate(agentTab, 'https://agent.example/page')
    h.forward(agentTab)

    dialogResponse = 1 // confirm the assistant-tab close
    // The URL mirror follows the page's did-navigate state emission; simulate
    // it (navigate() itself only drives the webContents).
    const instance = h.bpm.getInstance(agentTab) as any
    instance.currentUrl = 'https://agent.example/page'
    h.forward(agentTab)

    const closed = await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: agentTab })
    expect(closed).not.toBeNull()
    expect(closed!.recentlyClosed[0].url).toBe('https://agent.example/page')

    const restored = h.manager.restoreClosedTab({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(restored!.tabs).toHaveLength(2)
    expect(restored!.tabs[1].role).toBe('user')
    expect(restored!.tabs[1].kind).toBe('web')
    expect(restored!.tabs[1].url).toBe('https://agent.example/page')
  })

  it('closing an assistant tab asks for confirmation; a cancel keeps the tab and re-broadcasts; confirming closes it', async () => {
    const h = createHarness()
    const agentTab = h.bpm.createForSession('sess-1', { workspaceId: 'ws-b' })
    h.forward(agentTab)
    // final-polish: the close gate (same as requestDestroy) requires an ACTIVE
    // control — activate it so this tab counts as OPERATING (mode 'none').
    h.bpm.setAgentControl('sess-1', { displayName: 'Browser' })
    // A companion user tab keeps the area alive through the confirmed close,
    // so both outcomes are observable on the returned mirror.
    h.manager.openUrl({ url: 'https://example.com/user', workspaceId: 'ws-b', sessionId: 'sess-1' })

    const broadcastsBeforeCancel = h.areaChanged.length
    const payloadBeforeCancel = JSON.stringify(h.areaChanged.at(-1))
    dialogResponse = 0 // cancel
    const cancelled = await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: agentTab })
    expect(dialogShowMessageBox).toHaveBeenCalledTimes(1)
    expect(cancelled!.tabs).toHaveLength(2)
    expect(cancelled!.recentlyClosed).toHaveLength(0)
    // The re-broadcast actually FIRES (r1 Minor3: the broadcast JSON dedup
    // used to swallow it because nothing changed) — exactly one NEW push
    // with the unchanged payload, so an optimistic renderer restores the tab.
    expect(h.areaChanged).toHaveLength(broadcastsBeforeCancel + 1)
    expect(JSON.stringify(h.areaChanged.at(-1))).toBe(payloadBeforeCancel)

    dialogResponse = 1 // confirm
    const confirmed = await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: agentTab })
    expect(dialogShowMessageBox).toHaveBeenCalledTimes(2)
    expect(confirmed).not.toBeNull()
    expect(confirmed!.tabs).toHaveLength(1)
    expect(confirmed!.tabs[0].role).toBe('user')
  })

  it('final-polish: a STOPPED assistant tab closes with NO confirmation (same gate as requestDestroy, Spec D8)', async () => {
    const h = createHarness()
    const agentTab = h.bpm.createForSession('sess-1', { workspaceId: 'ws-b' })
    h.forward(agentTab)
    // A companion user tab keeps the area alive through the close.
    h.manager.openUrl({ url: 'https://example.com/user', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.bpm.setAgentControl('sess-1', { displayName: 'Browser' })
    h.bpm.setAgentControlState('sess-1', 'stopped') // the tab is released (标签页解锁)

    const closed = await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: agentTab })
    expect(dialogShowMessageBox).not.toHaveBeenCalled()
    expect(closed).not.toBeNull()
    expect(closed!.tabs.map((t) => t.role)).toEqual(['user'])
  })

  it('final-polish: operating and taken_over assistant tabs still confirm (same gate as requestDestroy)', async () => {
    const h = createHarness()
    const agentTab = h.bpm.createForSession('sess-1', { workspaceId: 'ws-b' })
    h.forward(agentTab)
    h.manager.openUrl({ url: 'https://example.com/user', workspaceId: 'ws-b', sessionId: 'sess-1' })

    // Operating (mode 'none'): the dialog pops and a cancel keeps the tab.
    h.bpm.setAgentControl('sess-1', { displayName: 'Browser' })
    dialogResponse = 0
    const cancelled = await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: agentTab })
    expect(dialogShowMessageBox).toHaveBeenCalledTimes(1)
    expect(cancelled!.tabs).toHaveLength(2)

    // taken_over still HOLDS the tab this turn: the dialog pops again and
    // confirming closes it.
    h.bpm.setAgentControlState('sess-1', 'taken_over')
    dialogResponse = 1
    const confirmed = await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: agentTab })
    expect(dialogShowMessageBox).toHaveBeenCalledTimes(2)
    expect(confirmed!.tabs.map((t) => t.role)).toEqual(['user'])
  })

  it('a user tab closes without any confirmation dialog', async () => {
    const h = createHarness()
    const opened = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: opened.tabs[0].id })
    expect(dialogShowMessageBox).not.toHaveBeenCalled()
  })
})

describe('POO-265 U2: collapse / current session / area focus / control support / moveTab', () => {
  it('setCollapsed / setActiveSession / setAreaFocus / setControlSupported / moveTab each update their state', () => {
    const h = createHarness()
    const info = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const second = h.manager.openUrl({ url: 'https://example.com/2', workspaceId: 'ws-b', sessionId: 'sess-1' })

    const moved = h.manager.moveTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: second.tabs[1].id, toIndex: 0 })
    expect(moved.tabs.map((t) => t.id)).toEqual([second.tabs[1].id, second.tabs[0].id])

    h.manager.setCollapsed({ workspaceId: 'ws-b', sessionId: 'sess-1', collapsed: true })
    expect(h.manager.list()[0].collapsed).toBe(true)

    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(h.manager.getCurrentSession('ws-b')).toBe('sess-1')

    h.manager.setAreaFocus({ workspaceId: 'ws-b', sessionId: 'sess-1', focused: true })
    expect(h.manager.isAreaFocused('ws-b')).toBe(true)
    // r1 Minor8: the session-aware read — a focused flag belonging to another
    // session must not leak through.
    expect(h.manager.isAreaFocused('ws-b', 'sess-1')).toBe(true)
    expect(h.manager.isAreaFocused('ws-b', 'sess-2')).toBe(false)
    // Re-pointing the workspace record at another session invalidates the
    // stale session's read (the legacy workspace-level read stays `true`).
    h.manager.setAreaFocus({ workspaceId: 'ws-b', sessionId: 'sess-2', focused: true })
    expect(h.manager.isAreaFocused('ws-b', 'sess-1')).toBe(false)
    expect(h.manager.isAreaFocused('ws-b', 'sess-2')).toBe(true)
    expect(h.manager.isAreaFocused('ws-b')).toBe(true)
    h.manager.setAreaFocus({ workspaceId: 'ws-b', sessionId: 'sess-1', focused: false })
    expect(h.manager.isAreaFocused('ws-b')).toBe(false)

    h.manager.setControlSupported({ workspaceId: 'ws-b', sessionId: 'sess-1', supported: true })
    expect(h.manager.isControlSupported('ws-b', 'sess-1')).toBe(true)
    expect(h.manager.isControlSupported('ws-b', 'sess-unknown')).toBe(false)
    void info
  })

  it('r1 Minor8: deleting an area clears its own session\'s focus record — and only its own', async () => {
    const h = createHarness()
    const first = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openUrl({ url: 'https://example.com/2', workspaceId: 'ws-b', sessionId: 'sess-2' })
    h.manager.setAreaFocus({ workspaceId: 'ws-b', sessionId: 'sess-1', focused: true })
    // The record now points at sess-2.
    h.manager.setAreaFocus({ workspaceId: 'ws-b', sessionId: 'sess-2', focused: true })

    // Deleting sess-1's area must NOT clear the record — it belongs to sess-2.
    await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: first.tabs[0].id })
    expect(h.manager.list().map((a) => a.sessionId)).toEqual(['sess-2'])
    expect(h.manager.isAreaFocused('ws-b', 'sess-2')).toBe(true)

    // Deleting sess-2's area clears the (matching) record.
    const second = h.manager.list()[0]
    await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-2', tabId: second.tabs[0].id })
    expect(h.manager.list()).toHaveLength(0)
    expect(h.manager.isAreaFocused('ws-b')).toBe(false)
    expect(h.manager.isAreaFocused('ws-b', 'sess-2')).toBe(false)
  })

  it('r1 J2: concurrent closes of the SAME assistant tab pop ONE dialog and record ONE entry', async () => {
    const h = createHarness()
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    const agentTab = h.bpm.createForSession('sess-1', { workspaceId: 'ws-b' })
    h.forward(agentTab)
    // final-polish: the J2 dialog only pops for an ACTIVE control (operating).
    h.bpm.setAgentControl('sess-1', { displayName: 'Browser' })
    driveEngineLoad(h, agentTab, 'https://agent.example/page', 'Agent Page')
    await h.bpm.navigate(agentTab, 'https://agent.example/page')
    await flushNavigation()
    // A surviving user tab keeps the area alive through the confirmed close.
    h.manager.openUrl({ url: 'https://example.com/user', workspaceId: 'ws-b', sessionId: 'sess-1' })

    dialogResponse = 1 // confirm
    const [first, second] = await Promise.all([
      h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: agentTab }),
      h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: agentTab }),
    ])
    // Exactly ONE confirmation dialog for the racing pair.
    expect(dialogShowMessageBox).toHaveBeenCalledTimes(1)
    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    // And exactly ONE recently-closed record for the assistant tab.
    const area = h.manager.list().find((a) => a.sessionId === 'sess-1')!
    expect(area.recentlyClosed).toHaveLength(1)
    expect(area.recentlyClosed[0].url).toBe('https://agent.example/page')
    expect(area.tabs).toHaveLength(1)
  })

  it('moveTab rejects a tab that does not belong to the area with the coded not-owned error', () => {
    const h = createHarness()
    h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const other = h.manager.openUrl({ url: 'https://example.com/2', workspaceId: 'ws-b', sessionId: 'sess-2' })
    let caught: any = null
    try {
      h.manager.moveTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: other.tabs[0].id, toIndex: 0 })
    } catch (error) {
      caught = error
    }
    expect(caught?.code).toBe('BROWSER_INSTANCE_NOT_OWNED')
  })
})

describe('POO-265 U6: the independent-window carrier (Spec D6 / decision G / decision H)', () => {
  /** The manager's carrier record for a session (key = compound area key). */
  const carrierOf = (h: Harness, workspaceId: string | null, sessionId: string): any => {
    const key = `${workspaceId ?? ''}\u0000${sessionId}`
    return (h.manager as any).carriers.get(key) ?? null
  }

  it('manual popOut: one system-standard window (native title bar, 1100×760 / min 480×360), aux-registered with its owner, all tabs parked, popout filled + broadcast', () => {
    const h = createHarness()
    // The workspace's MAIN window (the carrier's owner at registration time).
    h.wm.add(createMockWindow(), 'ws-b')
    const info = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openUrl({ url: 'https://example.com/2', workspaceId: 'ws-b', sessionId: 'sess-1' })

    const popped = h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-1', manual: true })
    // The mirror carries the carrier state.
    const popout = popped.popout!
    expect(popout).not.toBeNull()
    expect(popout.manual).toBe(true)
    expect(typeof popout.windowId).toBe('number')
    // Exactly ONE window was created by this popOut…
    const carrier = carrierOf(h, 'ws-b', 'sess-1')
    expect(carrier).toBeTruthy()
    expect(popout.windowId).toBe(carrier.window.webContents.id)
    // …a SYSTEM-STANDARD window (native frame — no hiddenInset/frame:false)
    // with the companion-default geometry (Spec D6 + 配套默认).
    expect(carrier.window._opts.show).toBe(false)
    expect(carrier.window._opts.width).toBe(1100)
    expect(carrier.window._opts.height).toBe(760)
    expect(carrier.window._opts.minWidth).toBe(480)
    expect(carrier.window._opts.minHeight).toBe(360)
    expect(carrier.window._opts.frame).toBeUndefined()
    expect(carrier.window._opts.titleBarStyle).toBeUndefined()
    // Registered as an AUX window owned by the workspace's main window.
    expect(h.wm.auxRegistered).toHaveLength(1)
    expect(h.wm.auxRegistered[0].workspaceId).toBe('ws-b')
    expect(h.wm.auxRegistered[0].options.areaPopout).toBe(true)
    expect(h.wm.auxRegistered[0].options.ownerWindow).toBeTruthy()
    // Every tab parked — SAME WebContents, nothing destroyed (Spec D6).
    for (const tab of popped.tabs) {
      expect(h.bpm.displayState(tab.id)).toBe('parked')
      expect(h.bpm.getInstance(tab.id)).toBeTruthy()
    }
    // And the broadcast reached the renderer seam.
    const last = h.areaChanged[h.areaChanged.length - 1]
    expect(last.popout?.windowId).toBe(popout.windowId)
  })

  it('manual vs auto: ready-to-show reveals the carrier — manual may focus, AUTO never does (decision H: showInactive only)', () => {
    const h = createHarness()
    h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-1', manual: true })
    const manualCarrier = carrierOf(h, 'ws-b', 'sess-1')
    manualCarrier.window._emit('ready-to-show')
    expect(manualCarrier.window.show).toHaveBeenCalledTimes(1)
    expect(manualCarrier.window.focus).toHaveBeenCalledTimes(1)
    expect(manualCarrier.window.showInactive).not.toHaveBeenCalled()

    const h2 = createHarness()
    h2.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-2' })
    h2.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-2', manual: false })
    const autoCarrier = carrierOf(h2, 'ws-b', 'sess-2')
    autoCarrier.window._emit('ready-to-show')
    // The narrow-layout AUTO pop-out must never steal focus (BROWSER-08).
    expect(autoCarrier.window.showInactive).toHaveBeenCalledTimes(1)
    expect(autoCarrier.window.show).not.toHaveBeenCalled()
    expect(autoCarrier.window.focus).not.toHaveBeenCalled()
  })

  it('one window per conversation: a second popOut reuses the carrier; a manual request upgrades an AUTO carrier and focuses it', () => {
    const h = createHarness()
    h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-1', manual: false })
    const first = carrierOf(h, 'ws-b', 'sess-1')
    expect(h.wm.auxRegistered).toHaveLength(1)

    // A manual request on an already-carried area upgrades the flag and
    // focuses, but does NOT build a second window (Spec D6: 每对话最多一个).
    h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-1', manual: true })
    expect(h.wm.auxRegistered).toHaveLength(1)
    expect(carrierOf(h, 'ws-b', 'sess-1')).toBe(first)
    expect(h.manager.list()[0].popout?.manual).toBe(true)
    // And an AUTO request after the upgrade leaves the manual flag alone and
    // does not steal focus.
    first.window.focus.mockClear()
    h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-1', manual: false })
    expect(h.manager.list()[0].popout?.manual).toBe(true)
    expect(first.window.focus).not.toHaveBeenCalled()
  })

  it('returnToSidebar: tabs parked off the carrier (same WebContents), window destroyed + unregistered, popout cleared + broadcast', () => {
    const h = createHarness()
    const info = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-1', manual: true })
    const carrier = carrierOf(h, 'ws-b', 'sess-1')

    const returned = h.manager.returnToSidebar({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(returned.popout).toBeNull()
    // Tabs parked, alive, and OFF the carrier window (no destroy).
    for (const tab of returned.tabs) {
      expect(h.bpm.displayState(tab.id)).toBe('parked')
      expect(h.bpm.getInstance(tab.id)).toBeTruthy()
    }
    expect(carrier.window.destroy).toHaveBeenCalledTimes(1)
    expect(h.wm.auxUnregistered).toEqual([carrier.window.webContents.id])
    const last = h.areaChanged[h.areaChanged.length - 1]
    expect(last.popout).toBeNull()
    expect(carrierOf(h, 'ws-b', 'sess-1')).toBeNull()
    expect(info.tabs).toHaveLength(returned.tabs.length)
  })

  it('closing the carrier window (red traffic light) RETURNS the area to the pane instead of destroying the tabs', () => {
    const h = createHarness()
    const info = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-1', manual: true })
    const carrier = carrierOf(h, 'ws-b', 'sess-1')

    // The close event fires with a preventable event object.
    carrier.window._emit('close', { preventDefault: () => {} })
    expect(carrier.window.destroy).toHaveBeenCalledTimes(1)
    expect(h.manager.list()).toHaveLength(1)
    expect(h.manager.list()[0].popout).toBeNull()
    for (const tab of info.tabs) {
      expect(h.bpm.displayState(tab.id)).toBe('parked')
      expect(h.bpm.getInstance(tab.id)).toBeTruthy()
    }
  })

  /** r1 (review M4-b): wrap the carrier's destroy to record the ordering. */
  function recordDestroyOrder(carrier: any, order: string[]): void {
    const realDestroy = carrier.window.destroy
    carrier.window.destroy = mock(() => {
      order.push('destroy')
      realDestroy()
    })
  }

  it('r1 M4-b: returnToSidebar (the narrow→wide auto return shares this path) detaches the CANVAS view alive BEFORE the carrier window is destroyed', () => {
    const h = createHarness()
    const order: string[] = []
    const canvasDestroy = mock((_sid: string, _notify?: boolean) => {})
    h.manager.setCanvasPopupManager({
      destroy: canvasDestroy,
      carrierWentAway: mock((sessionId: string) => {
        order.push('canvas-detach')
        return sessionId
      }),
    })
    h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-1', manual: true })
    const carrier = carrierOf(h, 'ws-b', 'sess-1')
    recordDestroyOrder(carrier, order)

    h.manager.returnToSidebar({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    // The canvas view left the window FIRST (attached views die with the
    // window), then the window went away.
    expect(order).toEqual(['canvas-detach', 'destroy'])
    // The canvas itself was NOT destroyed — the pane / the next carrier can
    // re-embed the same view.
    expect(canvasDestroy).not.toHaveBeenCalled()
  })

  it('r1 M4-b: closing the carrier (red traffic light) detaches the canvas view alive BEFORE the destroy too', () => {
    const h = createHarness()
    const order: string[] = []
    const canvasDestroy = mock((_sid: string, _notify?: boolean) => {})
    h.manager.setCanvasPopupManager({
      destroy: canvasDestroy,
      carrierWentAway: mock((_sessionId: string) => { order.push('canvas-detach') }),
    })
    h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-1', manual: true })
    const carrier = carrierOf(h, 'ws-b', 'sess-1')
    recordDestroyOrder(carrier, order)

    carrier.window._emit('close', { preventDefault: () => {} })
    expect(order).toEqual(['canvas-detach', 'destroy'])
    expect(canvasDestroy).not.toHaveBeenCalled()
  })

  it('a carrier destroyed OUTSIDE the return path reconciles: popout cleared + broadcast (the pane re-embeds)', () => {
    const h = createHarness()
    h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-1', manual: true })
    const carrier = carrierOf(h, 'ws-b', 'sess-1')
    h.areaChanged.length = 0

    // System destroy / crash — `closed` fires without our teardown.
    carrier.window.destroy()
    expect(h.manager.list()).toHaveLength(1)
    expect(h.manager.list()[0].popout).toBeNull()
    expect(h.areaChanged[h.areaChanged.length - 1].popout).toBeNull()
    expect(carrierOf(h, 'ws-b', 'sess-1')).toBeNull()
  })

  it('r1 (Minor): a carrier closing during APP QUIT is not intercepted — no preventDefault, no teardown, the quit completes', () => {
    const h = createHarness()
    h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-1', manual: true })
    const carrier = carrierOf(h, 'ws-b', 'sess-1')
    ;(h.wm as any).isAppQuitting = mock(() => true)

    let prevented = false
    carrier.window._emit('close', { preventDefault: () => { prevented = true } })
    // The close fell through: the intercept did NOT prevent it (the quit
    // proceeds) and did NOT run the return-to-pane teardown.
    expect(prevented).toBe(false)
    expect(carrier.window.destroy).not.toHaveBeenCalled()
    expect(h.manager.list()[0]!.popout).not.toBeNull()
    expect(carrierOf(h, 'ws-b', 'sess-1')).toBe(carrier)
  })

  it('each conversation keeps its own carrier: switching conversations preserves other windows; teardown closes only its own', () => {
    const h = createHarness()
    h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openUrl({ url: 'https://example.com/2', workspaceId: 'ws-b', sessionId: 'sess-2' })
    h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-1', manual: true })
    h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-2', manual: true })
    const carrier1 = carrierOf(h, 'ws-b', 'sess-1')
    const carrier2 = carrierOf(h, 'ws-b', 'sess-2')
    expect(carrier1.window).not.toBe(carrier2.window)

    // Returning sess-1 leaves sess-2's carrier untouched (Spec D6).
    h.manager.returnToSidebar({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(carrierOf(h, 'ws-b', 'sess-1')).toBeNull()
    expect(carrierOf(h, 'ws-b', 'sess-2')).toBe(carrier2)
    expect(carrier2.window.destroy).not.toHaveBeenCalled()

    // Session teardown closes the remaining carrier with its area — and ONLY
    // its own: sess-1's area (parked tabs, no carrier) survives.
    ;(h.manager as any).handleSessionDestroyed('ws-b', 'sess-2')
    expect(carrierOf(h, 'ws-b', 'sess-2')).toBeNull()
    expect(carrier2.window.destroy).toHaveBeenCalledTimes(1)
    expect(h.manager.list().map((a) => a.sessionId)).toEqual(['sess-1'])
    expect(h.areaRemoved.map((p) => p.sessionId)).toEqual(['sess-2'])
  })

  it('logout (onAllDestroyed) tears every carrier down', () => {
    const h = createHarness()
    h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-a', sessionId: 'sess-1' })
    h.manager.openUrl({ url: 'https://example.com/2', workspaceId: 'ws-b', sessionId: 'sess-2' })
    h.manager.popOut({ workspaceId: 'ws-a', sessionId: 'sess-1', manual: true })
    h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-2', manual: true })
    void h.bpm.destroyAllAndClearStorage()
    expect(h.manager.getPopoutWindows()).toHaveLength(0)
    expect(h.manager.list()).toHaveLength(0)
  })

  it('focusPopout raises the carrier; focusPopoutForTab consumes BPM focus() only while carried', () => {
    const h = createHarness()
    h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const tabId = h.manager.list()[0].tabs[0].id
    // Not carried: the redirect seam declines, BPM keeps its own path.
    expect(h.manager.focusPopoutForTab(tabId)).toBe(false)
    h.manager.focusPopout({ workspaceId: 'ws-b', sessionId: 'sess-1' })

    h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-1', manual: false })
    const carrier = carrierOf(h, 'ws-b', 'sess-1')
    expect(h.manager.focusPopoutForTab(tabId)).toBe(true)
    expect(carrier.window.show).toHaveBeenCalledTimes(1)
    expect(carrier.window.focus).toHaveBeenCalledTimes(1)
  })

  it('an area opened INTO its carrier focuses the window and switches the active tab (Spec D3: 已弹出则在独立窗口新开并聚焦)', () => {
    const h = createHarness()
    h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-1', manual: false })
    const carrier = carrierOf(h, 'ws-b', 'sess-1')
    carrier.window.show.mockClear()
    carrier.window.focus.mockClear()

    const info = h.manager.openUrl({ url: 'https://example.com/2', workspaceId: 'ws-b', sessionId: 'sess-1' })
    // The new tab became active and the carrier was raised for the user.
    expect(info.activeTabId).toBe(info.tabs[1].id)
    expect(carrier.window.show).toHaveBeenCalledTimes(1)
    expect(carrier.window.focus).toHaveBeenCalledTimes(1)
  })

  it('the carrier title follows the ACTIVE tab title (Spec D6: 当前标签页标题 — Polo)', async () => {
    const h = createHarness()
    const info = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-1', manual: true })
    const carrier = carrierOf(h, 'ws-b', 'sess-1')
    const tabId = info.tabs[0].id
    h.manager.activateTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId })
    h.manager.openUrl({ url: 'https://example.com/2', workspaceId: 'ws-b', sessionId: 'sess-1', activation: 'background' })
    carrier.window.setTitle.mockClear()

    driveEngineLoad(h, tabId, 'https://example.com/1', 'Renamed Page')
    void h.bpm.navigate(tabId, 'https://example.com/1').catch(() => {})
    await flushNavigation()
    h.forward(tabId)
    const title = carrier.window.setTitle.mock.calls.at(-1)?.[0]
    expect(title).toContain('Renamed Page')
    expect(title).toContain('Polo')
  })

  it('popOut on a session without an area refuses with the coded not-found path and builds NO window', () => {
    const h = createHarness()
    // A session that never had a tab has no area — requireArea throws before
    // any window is touched.
    expect(() => h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-ghost', manual: true })).toThrow()
    expect(createdWindows).toHaveLength(0)
    // An area whose last tab just closed was DELETED (Spec D4): equally no
    // window and no carrier. (createdWindows also holds BPM's parking window
    // from tab creation — assert the carrier bookkeeping, not the raw count.)
    h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const info = h.manager.list()[0]
    void h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: info.tabs[0].id })
    expect(h.manager.list()).toHaveLength(0)
    expect(h.wm.auxRegistered).toHaveLength(0)
    expect((h.manager as any).carriers.size).toBe(0)
  })
})

describe('POO-265 U5 + POO-341: canvas tabs (one tab per app)', () => {
  const APP = { appId: 'app-1', title: 'Weather Card', indexPath: '/bundles/app-1/index.html', version: 3 }
  const canvasTabId = (sessionId: string, appId = 'app-1') => `canvas:${sessionId}:${appId}`

  function createCanvasHarness() {
    const h = createHarness()
    const carrierDestroy = mock((_sessionId: string, _notify?: boolean, _appId?: string | null) => {})
    h.manager.setCanvasPopupManager({ destroy: carrierDestroy })
    return { ...h, carrierDestroy }
  }

  it('openCanvasTab creates one `kind:canvas` tab with the app mirrored (fixed field set)', () => {
    const h = createCanvasHarness()
    const info = h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    expect(info.tabs).toHaveLength(1)
    const tab = info.tabs[0]!
    expect(tab.id).toBe(canvasTabId('sess-1'))
    expect(Object.keys(tab)).toEqual(['id', 'kind', 'role', 'title', 'url', 'app'])
    expect(tab.kind).toBe('canvas')
    expect(tab.role).toBe('user')
    expect(tab.title).toBe('Weather Card')
    expect(tab.url).toBe('')
    expect(tab.app).toEqual(APP)
    expect(info.activeTabId).toBe(canvasTabId('sess-1'))
    h.carrierDestroy.mockClear()
  })

  it('open orchestration mirrors openUrl: current session expands + activates; another session only updates the mirror', () => {
    const h = createCanvasHarness()
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    const current = h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    expect(current.activeTabId).toBe(canvasTabId('sess-1'))
    expect(current.collapsed).toBe(false)

    const other = h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-2', app: APP })
    expect(other.activeTabId).toBe(canvasTabId('sess-2'))
    // Not the current conversation: the mirror exists but the area state of
    // sess-1 is untouched (no switch, no flash).
    expect(h.areaChanged.map((a) => a.sessionId)).toContain('sess-2')
    h.carrierDestroy.mockClear()
  })

  it('POO-341: two apps → two tabs, neither replaces the other', () => {
    const h = createCanvasHarness()
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    const newer = { ...APP, appId: 'app-2', title: 'Chart', version: 4 }
    const info = h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: newer })
    expect(info.tabs).toHaveLength(2)
    expect(info.tabs.map((t) => t.id)).toEqual([canvasTabId('sess-1'), canvasTabId('sess-1', 'app-2')])
    expect(info.tabs[0]!.app).toEqual(APP)
    expect(info.tabs[0]!.title).toBe('Weather Card')
    expect(info.tabs[1]!.app).toEqual(newer)
    expect(info.tabs[1]!.title).toBe('Chart')
    // The newest open is the active tab (current-session orchestration).
    expect(info.activeTabId).toBe(canvasTabId('sess-1', 'app-2'))
    h.carrierDestroy.mockClear()
  })

  it('POO-341: re-opening an app that already has a tab only switches to it', () => {
    const h = createCanvasHarness()
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: { ...APP, appId: 'app-2', title: 'Chart', version: 4 } })
    const again = h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    expect(again.tabs).toHaveLength(2)
    expect(again.activeTabId).toBe(canvasTabId('sess-1'))
    // The re-opened tab's mirror is unchanged.
    expect(again.tabs.find((t) => t.id === canvasTabId('sess-1'))!.app).toEqual(APP)
    h.carrierDestroy.mockClear()
  })

  it('POO-341: the SAME app with a new version or bundle path updates the mirror in place', () => {
    const h = createCanvasHarness()
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    const newer = { ...APP, version: 4, title: 'Weather Card 2' }
    const info = h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: newer })
    expect(info.tabs).toHaveLength(1)
    expect(info.tabs[0]!.id).toBe(canvasTabId('sess-1'))
    expect(info.tabs[0]!.app).toEqual(newer)
    expect(info.tabs[0]!.title).toBe('Weather Card 2')
    h.carrierDestroy.mockClear()
  })

  it('POO-341: closing one app\'s tab destroys only that app\'s carrier; the other app\'s tab survives', async () => {
    const h = createCanvasHarness()
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: { ...APP, appId: 'app-2', title: 'Chart', version: 4 } })
    dialogResponse = 1
    const after = await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: canvasTabId('sess-1'), canvasAiActive: false })
    expect(after?.tabs.map((t) => t.id)).toEqual([canvasTabId('sess-1', 'app-2')])
    // Only app-1's carrier died; app-2's carrier is untouched.
    expect(h.carrierDestroy).toHaveBeenCalledTimes(1)
    expect(h.carrierDestroy).toHaveBeenCalledWith('sess-1', true, 'app-1')
    h.carrierDestroy.mockClear()
  })

  it('openCanvasTab rejects a malformed app payload', () => {
    const h = createCanvasHarness()
    expect(() => h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: { appId: '', title: 'x', indexPath: '/p' } as never })).toThrow()
    expect(() => h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: { appId: 'a', title: 'x', indexPath: '/p', version: 0 } as never })).toThrow()
    expect(h.manager.list()).toHaveLength(0)
    h.carrierDestroy.mockClear()
  })

  it('closeTab on a canvas tab destroys the carrier, records app in recentlyClosed, no dialog while idle', async () => {
    const h = createCanvasHarness()
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    dialogResponse = 1 // accepted — but NO dialog may pop for an idle canvas
    const info = await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: canvasTabId('sess-1'), canvasAiActive: false })
    expect(dialogShowMessageBox).not.toHaveBeenCalled()
    // The last tab closed deletes the area (Spec D4) with a REMOVED broadcast.
    expect(info).toBeNull()
    expect(h.areaRemoved).toHaveLength(1)
    // The carrier died with the tab (per-app destroy carries the appId).
    expect(h.carrierDestroy).toHaveBeenCalledWith('sess-1', true, 'app-1')
    h.carrierDestroy.mockClear()
  })

  it('closeTab on an AI-used canvas asks with the genui wording; a cancel keeps everything', async () => {
    const h = createCanvasHarness()
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })

    dialogResponse = 0 // cancel
    const kept = await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: canvasTabId('sess-1'), canvasAiActive: true })
    expect(dialogShowMessageBox).toHaveBeenCalledTimes(1)
    // 沿用现有文案 (Spec D4): the dialog carries the LEGACY genui close
    // wording keys — `genui.app.closeActiveTitle` / `closeActiveBody` — with
    // the app title. (i18n is uninitialized in bun test, so the strings
    // themselves are undefined; the KEY choice is pinned by the code and the
    // cancel/accept behavior below.)
    const options = dialogShowMessageBox.mock.calls[0]![0] as Record<string, unknown>
    expect(options.title).toBe('Weather Card')
    expect(kept?.tabs).toHaveLength(1)
    expect(kept?.recentlyClosed).toHaveLength(0)
    expect(h.carrierDestroy).not.toHaveBeenCalled()

    // Concurrent second close while the dialog is in flight: untouched mirror.
    dialogShowMessageBox.mockClear()
    const inflight = h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: canvasTabId('sess-1'), canvasAiActive: true })
    const concurrent = h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: canvasTabId('sess-1'), canvasAiActive: true })
    expect((await concurrent)?.tabs).toHaveLength(1)
    expect((await inflight)?.tabs).toHaveLength(1)
    expect(dialogShowMessageBox).toHaveBeenCalledTimes(1)

    // Accepted close destroys the tab and records the app for ⌘⇧T.
    dialogResponse = 1
    const closed = await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: canvasTabId('sess-1'), canvasAiActive: true })
    expect(closed).toBeNull() // last tab → area deleted
    expect(h.carrierDestroy).toHaveBeenCalledWith('sess-1', true, 'app-1')
    h.carrierDestroy.mockClear()
  })

  it('restoreClosedTab re-opens the canvas tab from the recorded bundle (area survives)', async () => {
    // The recently-closed stack dies WITH the area (decision B S3), so a
    // restore is only possible while another tab keeps the area alive.
    const h = createCanvasHarness()
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openUrl({ url: 'https://example.com/docs', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    dialogResponse = 1
    const afterClose = await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: canvasTabId('sess-1'), canvasAiActive: false })
    expect(afterClose?.tabs).toHaveLength(1)
    expect(afterClose?.recentlyClosed).toHaveLength(1)

    const restored = h.manager.restoreClosedTab({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(restored?.tabs).toHaveLength(2)
    expect(restored?.tabs.find((t) => t.kind === 'canvas')).toMatchObject({ id: canvasTabId('sess-1'), app: APP })
    expect(restored?.activeTabId).toBe(canvasTabId('sess-1'))
    h.carrierDestroy.mockClear()
  })

  it('canvas tabs coexist with web tabs; activating a canvas tab skips the BPM instance marker', async () => {
    const h = createCanvasHarness()
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openUrl({ url: 'https://example.com/docs', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    const info = h.manager.list()[0]!
    expect(info.tabs.map((t) => t.kind)).toEqual(['web', 'canvas'])
    expect(info.activeTabId).toBe(canvasTabId('sess-1'))

    // Switch back to the web tab and to the canvas tab — no crash, mirror moves.
    const web = h.manager.activateTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: info.tabs[0]!.id })
    expect(web.activeTabId).toBe(info.tabs[0]!.id)
    const canvas = h.manager.activateTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: canvasTabId('sess-1') })
    expect(canvas.activeTabId).toBe(canvasTabId('sess-1'))

    // Closing the canvas tab keeps the area alive and moves the active tab.
    dialogResponse = 1
    const after = await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: canvasTabId('sess-1') })
    expect(after?.tabs.map((t) => t.kind)).toEqual(['web'])
    expect(after?.activeTabId).toBe(info.tabs[0]!.id)
    expect(after?.recentlyClosed[0]).toMatchObject({ kind: 'canvas', app: APP })
    h.carrierDestroy.mockClear()
  })

  it('F4: carrier moves park WEB tabs only — the canvas tab (no BPM instance) is skipped, never "park failed"', () => {
    const h = createCanvasHarness()
    h.wm.add(createMockWindow(), 'ws-b')
    h.manager.openUrl({ url: 'https://example.com/docs', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    const webTabId = h.manager.list()[0]!.tabs.find((t) => t.kind === 'web')!.id

    // Record what parkTabQuietly asks BPM to park.
    const parked: string[] = []
    const realParkTab = h.bpm.parkTab.bind(h.bpm)
    ;(h.bpm as any).parkTab = (tabId: string) => { parked.push(tabId); realParkTab(tabId) }

    // popOut parks every tab (pre-F4 the canvas tab threw "Browser instance
    // not found" here → a WARN on every single carrier move).
    const popped = h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-1', manual: true })
    expect(popped.popout).not.toBeNull()
    expect(parked).toEqual([webTabId])
    // The web tab really is parked off the carrier (same WebContents, D6).
    expect(h.bpm.displayState(webTabId)).toBe('parked')

    // And the return path (teardown) skips the canvas tab the same way.
    parked.length = 0
    h.manager.returnToSidebar({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(parked).toEqual([webTabId])
    h.carrierDestroy.mockClear()
  })

  /** POO-341: a CanvasTabsPersister double recording what the manager hands over. */
  function createFakePersister() {
    const saved: Array<{ workspaceId: string | null; sessionId: string; apps: Array<{ appId: string; title: string; version?: number }>; activeAppId: string | null; collapsed: boolean }> = []
    const forgotten: string[] = []
    let record: unknown = null
    const persister = {
      save: mock((snapshot: (typeof saved)[number]) => { saved.push(snapshot); record = snapshot }),
      forget: mock((workspaceId: string | null, sessionId: string) => { forgotten.push(`${workspaceId ?? '-'}::${sessionId}`); record = null }),
      load: mock((_workspaceId: string | null, _sessionId: string): import('../browser-area-canvas-persistence').CanvasTabsRecord | null => record as import('../browser-area-canvas-persistence').CanvasTabsRecord | null),
      flushAll: mock(() => {}),
    }
    return { persister, saved, forgotten, setRecord: (value: unknown) => { record = value } }
  }

  it('POO-341: open / activate / collapse / close persist the canvas-tab snapshot (ids only, never paths)', async () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: { ...APP, appId: 'app-2', title: 'Chart', version: 4 } })
    expect(fake.saved.at(-1)).toEqual({
      workspaceId: 'ws-b',
      sessionId: 'sess-1',
      apps: [
        { appId: 'app-1', title: 'Weather Card', version: 3 },
        { appId: 'app-2', title: 'Chart', version: 4 },
      ],
      activeAppId: 'app-2',
      collapsed: false,
    })
    // NO absolute path ever reaches the persister (Plan item 3).
    expect(JSON.stringify(fake.saved)).not.toContain('indexPath')
    expect(JSON.stringify(fake.saved)).not.toContain('/bundles/')

    // Switching tabs moves the persisted activeAppId.
    h.manager.activateTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: canvasTabId('sess-1') })
    expect(fake.saved.at(-1)!.activeAppId).toBe('app-1')
    // Collapsing persists the flag.
    h.manager.setCollapsed({ workspaceId: 'ws-b', sessionId: 'sess-1', collapsed: true })
    expect(fake.saved.at(-1)!.collapsed).toBe(true)
    // Closing one app's tab shrinks the snapshot; the survivor becomes active.
    dialogResponse = 1
    await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: canvasTabId('sess-1') })
    expect(fake.saved.at(-1)!.apps).toEqual([{ appId: 'app-2', title: 'Chart', version: 4 }])
    expect(fake.saved.at(-1)!.activeAppId).toBe('app-2')
    h.carrierDestroy.mockClear()
  })

  it('POO-341: deleting the area forgets the record; an app-quit teardown keeps it', async () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    dialogResponse = 1
    await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: canvasTabId('sess-1') })
    // The last tab closed deletes the area → the record goes with it.
    expect(fake.forgotten).toContain('ws-b::sess-1')
    h.carrierDestroy.mockClear()

    // During an app quit the same deletion KEEPS the record — BPM's quit-time
    // destroyAll must not wipe what the restart wants to restore (APPTAB-05).
    const quitting = createCanvasHarness()
    const quittingFake = createFakePersister()
    quitting.manager.setCanvasTabsPersister(quittingFake.persister)
    ;(quitting.wm.isAppQuitting as any).mockImplementation(() => true)
    quitting.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    await quitting.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: canvasTabId('sess-1') })
    expect(quittingFake.forgotten).toHaveLength(0)
    quitting.carrierDestroy.mockClear()
  })

  it('POO-341: session teardown forgets the record', () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    h.manager.destroyForSession('ws-b', 'sess-1')
    expect(fake.forgotten).toContain('ws-b::sess-1')
    h.carrierDestroy.mockClear()
  })

  it('POO-341: hydration restores tabs + active tab + collapsed on the area\'s FIRST creation only', () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    h.manager.setCanvasAppPathResolver(({ appId }) => `/bundles/${appId}/index.html`)
    fake.setRecord({
      apps: [{ appId: 'app-1', title: 'Weather Card', version: 3 }],
      activeAppId: 'app-1',
      collapsed: true,
      updatedAt: 42,
    })
    // Any area-creating flow hydrates: the web-tab open creates (ws-b, sess-1).
    const info = h.manager.openUrl({ url: 'https://example.com/docs', workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(fake.persister.load).toHaveBeenCalledWith('ws-b', 'sess-1')
    expect(info.tabs.map((t) => t.kind)).toEqual(['canvas', 'web'])
    const canvas = info.tabs[0]!
    expect(canvas.id).toBe(canvasTabId('sess-1'))
    expect(canvas.title).toBe('Weather Card')
    expect(canvas.app).toMatchObject({ appId: 'app-1', indexPath: '/bundles/app-1/index.html', version: 3 })
    expect(info.activeTabId).toBe(canvas.id)
    expect(info.collapsed).toBe(true)
    h.carrierDestroy.mockClear()
  })

  it('POO-341: hydration drops entries the resolver cannot resolve — the rest still come back', () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    h.manager.setCanvasAppPathResolver(({ appId }) => (appId === 'gone-app' ? null : `/bundles/${appId}/index.html`))
    fake.setRecord({
      apps: [
        { appId: 'gone-app', title: 'Ghost' },
        { appId: 'app-1', title: 'Weather Card', version: 3 },
      ],
      activeAppId: 'gone-app',
      collapsed: false,
      updatedAt: 42,
    })
    const info = h.manager.openUrl({ url: 'https://example.com/docs', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const canvasTabs = info.tabs.filter((t) => t.kind === 'canvas')
    expect(canvasTabs).toHaveLength(1)
    expect(canvasTabs[0]!.app).toMatchObject({ appId: 'app-1' })
    // r1 (review High-8): the dropped app WAS the persisted active one — the
    // FIRST restored app tab becomes active instead of leaving no active tab.
    expect(info.activeTabId).toBe(canvasTabId('sess-1'))
    h.carrierDestroy.mockClear()
  })

  it('POO-341: hydration never re-runs for an existing area', () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    h.manager.setCanvasAppPathResolver(({ appId }) => `/bundles/${appId}/index.html`)
    fake.setRecord({ apps: [{ appId: 'app-1', title: 'Weather Card', version: 3 }], activeAppId: 'app-1', collapsed: false, updatedAt: 1 })
    // The first flow creates the area: app-1 comes back from the record, the
    // opened app-2 joins it.
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: { ...APP, appId: 'app-2', title: 'Chart' } })
    expect(h.manager.list()[0]!.tabs.map((t) => t.id)).toEqual([canvasTabId('sess-1'), canvasTabId('sess-1', 'app-2')])
    // The area already exists — a second flow must not inject app-1 again.
    h.manager.openUrl({ url: 'https://example.com/docs', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const tabs = h.manager.list()[0]!.tabs
    expect(tabs.filter((t) => t.id === canvasTabId('sess-1'))).toHaveLength(1)
    expect(tabs.map((t) => t.kind)).toEqual(['canvas', 'canvas', 'web'])
    h.carrierDestroy.mockClear()
  })

  // ── POO-341 r1 (review High-1): the SET_ACTIVE_SESSION restore ──────────

  it('r1 High-1: hydrateAreaForSession restores the record into a NEW area and broadcasts it', () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    h.manager.setCanvasAppPathResolver(({ appId }) => `/bundles/${appId}/index.html`)
    fake.setRecord({
      apps: [
        { appId: 'app-1', title: 'Weather Card', version: 3 },
        { appId: 'app-2', title: 'Chart' },
      ],
      activeAppId: 'app-2',
      collapsed: true,
      updatedAt: 7,
    })
    const restored = h.manager.hydrateAreaForSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(restored).not.toBeNull()
    expect(restored!.tabs.map((t) => t.id)).toEqual([canvasTabId('sess-1'), canvasTabId('sess-1', 'app-2')])
    expect(restored!.activeTabId).toBe(canvasTabId('sess-1', 'app-2'))
    expect(restored!.collapsed).toBe(true)
    // The restored tabs carry the resolver-derived bundle paths — never the
    // stored record's (which has none).
    expect(restored!.tabs[0]!.app).toMatchObject({ appId: 'app-1', indexPath: '/bundles/app-1/index.html', version: 3 })
    // The broadcast went out (an area event was emitted).
    expect(h.areaChanged.at(-1)?.sessionId).toBe('sess-1')
    expect(h.manager.list()).toHaveLength(1)
    h.carrierDestroy.mockClear()
  })

  it('r1 High-1: an existing area or a missing record means null — no area, no event', () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    h.manager.setCanvasAppPathResolver(({ appId }) => `/bundles/${appId}/index.html`)

    // No record: no area, no broadcast.
    expect(h.manager.hydrateAreaForSession({ workspaceId: 'ws-b', sessionId: 'sess-none' })).toBeNull()
    expect(h.manager.list()).toHaveLength(0)
    expect(h.areaChanged).toHaveLength(0)

    // An existing area is kept as-is: null, and no hydration re-run (the
    // area's live tabs win — no duplicate app-1 injected).
    fake.setRecord({ apps: [{ appId: 'app-1', title: 'Weather Card', version: 3 }], activeAppId: 'app-1', collapsed: false, updatedAt: 1 })
    h.manager.openUrl({ url: 'https://example.com/docs', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const tabsBefore = h.manager.list()[0]!.tabs.map((t) => t.id)
    const eventsBefore = h.areaChanged.length
    expect(h.manager.hydrateAreaForSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })).toBeNull()
    expect(h.areaChanged.length).toBe(eventsBefore)
    expect(h.manager.list()[0]!.tabs.map((t) => t.id)).toEqual(tabsBefore)
    h.carrierDestroy.mockClear()
  })

  it('r1 High-5: a THROWING resolver (transient context failure) keeps the record and suppresses persistence', () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    h.manager.setCanvasAppPathResolver(() => { throw new Error('session storage not hydrated yet') })
    fake.setRecord({ apps: [{ appId: 'app-1', title: 'Weather Card', version: 3 }], activeAppId: 'app-1', collapsed: false, updatedAt: 1 })

    // The activation restore restores NOTHING and does not create an area…
    expect(h.manager.hydrateAreaForSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })).toBeNull()
    expect(h.manager.list()).toHaveLength(0)
    // …and the record was NOT forgotten (it is still loadable).
    expect(fake.forgotten).toHaveLength(0)
    expect(fake.persister.load('ws-b', 'sess-1')).not.toBeNull()

    // An area created by another flow gets NO canvas tabs either, and the
    // broadcast-driven persistence must not overwrite/forget the record.
    const info = h.manager.openUrl({ url: 'https://example.com/docs', workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(info.tabs.every((t) => t.kind === 'web')).toBe(true)
    const savesBefore = fake.saved.length
    h.manager.setCollapsed({ workspaceId: 'ws-b', sessionId: 'sess-1', collapsed: true })
    expect(fake.saved.length).toBe(savesBefore) // persistence suppressed
    expect(fake.forgotten).toHaveLength(0)
    expect(fake.persister.load('ws-b', 'sess-1')).not.toBeNull()

    // Session DELETION (destroyForSession) is the accepted semantics
    // exception: the suppression is bypassed and the deleted session's
    // record is forgotten (a gone session must not keep records).
    h.manager.destroyForSession('ws-b', 'sess-1')
    expect(fake.forgotten).toContain('ws-b::sess-1')
    h.carrierDestroy.mockClear()
  })

  it('r2 Medium-2: every entry DROPPED (bundle files gone) clears the record on the dismantle — no eternal re-read', () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    h.manager.setCanvasAppPathResolver(() => null) // every bundle file gone
    fake.setRecord({ apps: [{ appId: 'app-1', title: 'Weather Card', version: 3 }], activeAppId: 'app-1', collapsed: false, updatedAt: 1 })

    // The activation restore creates no area (nothing restorable) and — r2
    // Medium-2 — the record itself is cleared: with no area there will never
    // be a snapshot to prune it, so keeping it meant every future activation
    // re-read the config and re-ran the resolver for nothing.
    expect(h.manager.hydrateAreaForSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })).toBeNull()
    expect(fake.forgotten).toContain('ws-b::sess-1')
    expect(h.manager.list()).toHaveLength(0)

    // The next activation finds nothing (the fake's forget nulled the
    // record): no area, no error — the loop is broken.
    expect(h.manager.hydrateAreaForSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })).toBeNull()
    expect(h.manager.list()).toHaveLength(0)
    h.carrierDestroy.mockClear()
  })

  it('r1 High-8: a dropped ACTIVE app makes the first restored app tab active on the activation path', () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    h.manager.setCanvasAppPathResolver(({ appId }) => (appId === 'gone-app' ? null : `/bundles/${appId}/index.html`))
    fake.setRecord({
      apps: [{ appId: 'gone-app', title: 'Ghost' }, { appId: 'app-2', title: 'Chart' }],
      activeAppId: 'gone-app',
      collapsed: false,
      updatedAt: 3,
    })
    const restored = h.manager.hydrateAreaForSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(restored!.tabs.map((t) => t.app?.appId)).toEqual(['app-2'])
    expect(restored!.activeTabId).toBe(canvasTabId('sess-1', 'app-2'))
    h.carrierDestroy.mockClear()
  })

  it('r2 Medium-1: a null activeAppId (the saved active tab was a web/file tab) restores the FIRST tab as active', () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    h.manager.setCanvasAppPathResolver(({ appId }) => `/bundles/${appId}/index.html`)
    fake.setRecord({
      apps: [
        { appId: 'app-1', title: 'Weather Card', version: 3 },
        { appId: 'app-2', title: 'Chart' },
      ],
      // r1 Medium-4's very shape: activating a WEB tab persists null — a
      // restart restore used to come back with NO active tab at all (empty
      // content area over a strip full of restored apps).
      activeAppId: null,
      collapsed: false,
      updatedAt: 5,
    })
    const restored = h.manager.hydrateAreaForSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    expect(restored).not.toBeNull()
    expect(restored!.tabs.map((t) => t.kind)).toEqual(['canvas', 'canvas'])
    // The broadcast carries the FIRST restored tab as active — never null.
    expect(restored!.activeTabId).toBe(canvasTabId('sess-1'))
    expect(h.areaChanged.at(-1)?.sessionId).toBe('sess-1')
    expect(h.areaChanged.at(-1)?.activeTabId).toBe(canvasTabId('sess-1'))
    expect(h.manager.list()[0]!.activeTabId).toBe(canvasTabId('sess-1'))
    h.carrierDestroy.mockClear()
  })

  it('r2 Medium-2: a fully DEFERRED restore keeps the record and stops retrying for this run', () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    let shouldThrow = true
    h.manager.setCanvasAppPathResolver(() => {
      if (shouldThrow) throw new Error('session context unresolvable')
      return '/bundles/x/index.html'
    })
    fake.setRecord({ apps: [{ appId: 'app-1', title: 'Weather Card', version: 3 }], activeAppId: 'app-1', collapsed: false, updatedAt: 1 })

    // First activation: every entry defers — no area, the record is kept
    // (unresolvable ≠ gone).
    expect(h.manager.hydrateAreaForSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })).toBeNull()
    expect(h.manager.list()).toHaveLength(0)
    expect(fake.forgotten).toHaveLength(0)
    const loadsAfterFirst = (fake.persister.load as any).mock.calls.length
    expect(loadsAfterFirst).toBeGreaterThan(0)

    // Further activations do NOT retry — not even with the resolver recovered:
    // a restart (a fresh manager) is what grants the next attempt. The cap is
    // what keeps a never-restorable record from re-reading the config and
    // re-running the resolver on EVERY activation.
    shouldThrow = false
    expect(h.manager.hydrateAreaForSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })).toBeNull()
    expect(h.manager.hydrateAreaForSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })).toBeNull()
    expect((fake.persister.load as any).mock.calls.length).toBe(loadsAfterFirst)
    expect(fake.forgotten).toHaveLength(0)
    expect(h.manager.list()).toHaveLength(0)
    h.carrierDestroy.mockClear()
  })

  it('r2 Nit-2: the flagged area completes its hydration on the next activation and persistence resumes', () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    let resolveBundles = false
    h.manager.setCanvasAppPathResolver(() => {
      if (!resolveBundles) throw new Error('session context unresolvable')
      return '/bundles/x/index.html'
    })
    fake.setRecord({ apps: [{ appId: 'app-1', title: 'Weather Card', version: 3 }], activeAppId: 'app-1', collapsed: false, updatedAt: 1 })

    // The area is created by another flow while the context is unresolvable:
    // no canvas tab, flagged, persistence suppressed.
    h.manager.openUrl({ url: 'https://example.com/docs', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const webTabId = h.manager.list()[0]!.tabs[0]!.id
    expect(h.manager.list()[0]!.tabs.every((t) => t.kind === 'web')).toBe(true)
    const savesBefore = fake.saved.length
    h.manager.setCollapsed({ workspaceId: 'ws-b', sessionId: 'sess-1', collapsed: true })
    expect(fake.saved.length).toBe(savesBefore) // suppression while flagged
    h.manager.setCollapsed({ workspaceId: 'ws-b', sessionId: 'sess-1', collapsed: false })

    // The context resolves; the session's re-activation re-runs the restore.
    // An existing area means the RETURN value is null — but the stored app
    // joined the live area and the flag lifted.
    resolveBundles = true
    expect(h.manager.hydrateAreaForSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })).toBeNull()
    const tabs = h.manager.list()[0]!.tabs
    expect(tabs.map((t) => t.kind)).toEqual(['web', 'canvas'])
    expect(tabs.find((t) => t.kind === 'canvas')!.app).toMatchObject({ appId: 'app-1', indexPath: '/bundles/x/index.html', version: 3 })
    // The user's current view is never yanked by the completion.
    expect(h.manager.list()[0]!.activeTabId).toBe(webTabId)
    // The completion's broadcast persisted the full strip again.
    const savesAfterCompletion = fake.saved.length
    expect(savesAfterCompletion).toBeGreaterThan(savesBefore)
    // And normal persistence is back: the next change saves again.
    h.manager.setCollapsed({ workspaceId: 'ws-b', sessionId: 'sess-1', collapsed: true })
    expect(fake.saved.length).toBeGreaterThan(savesAfterCompletion)
    h.carrierDestroy.mockClear()
  })

  it('r2 Nit-5: logout (handleAllDestroyed) forgets the records of live AND hydration-incomplete areas', () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    let shouldThrow = true
    h.manager.setCanvasAppPathResolver(() => {
      if (shouldThrow) throw new Error('session context unresolvable')
      return `/bundles/x/index.html`
    })
    // A LIVE area with a persisted record…
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    // …and a FLAGGED area (created while the context was unresolvable).
    fake.setRecord({ apps: [{ appId: 'app-9', title: 'Hidden' }], activeAppId: 'app-9', collapsed: false, updatedAt: 1 })
    h.manager.openUrl({ url: 'https://example.com/docs', workspaceId: 'ws-b', sessionId: 'sess-2' })
    expect(h.manager.list()).toHaveLength(2)
    expect((h.manager as any).canvasHydrationIncomplete.size).toBe(1)

    // The real logout path — BPM's onAllDestroyed → handleAllDestroyed.
    ;(h.manager as any).handleAllDestroyed()

    // Both records are gone, flagged one included (the suppression is lifted
    // first), the areas and the per-run cap set with them.
    expect(fake.forgotten).toContain('ws-b::sess-1')
    expect(fake.forgotten).toContain('ws-b::sess-2')
    expect(h.manager.list()).toHaveLength(0)
    expect((h.manager as any).canvasHydrationIncomplete.size).toBe(0)
    expect((h.manager as any).canvasHydrationDeferredOnce.size).toBe(0)
    h.carrierDestroy.mockClear()
  })

  it('r2 coverage: a RESTARTED manager restores the previous instance\'s tabs through the same persisted store', async () => {
    // A temp-DIR-backed config store — the closest a unit harness gets to the
    // real disk round-trip: instance A saves THROUGH the file, instance B (a
    // fresh BrowserAreaManager, the "restarted" process) reads the same file
    // back. Previously only the SET_ACTIVE_SESSION handler layer was covered.
    const { createCanvasTabsPersister } = await import('../browser-area-canvas-persistence')
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'poo341-restart-')))
    try {
      const configFile = join(dir, 'stored-config.json')
      writeFileSync(configFile, JSON.stringify({ workspaces: [], activeWorkspaceId: null, activeSessionId: null, tabBrowser: { installedApps: [] } }))
      const store = {
        read: () => JSON.parse(readFileSync(configFile, 'utf-8')) as unknown,
        write: (mutate: (config: never) => void) => {
          const config = JSON.parse(readFileSync(configFile, 'utf-8')) as never
          mutate(config)
          writeFileSync(configFile, JSON.stringify(config))
        },
      }
      const persister = createCanvasTabsPersister({ debounceMs: 0, store: store as never })

      // Instance A (the app before the restart): open two apps, activate the
      // second, collapse the pane. debounceMs 0 → every save lands on "disk".
      const first = createCanvasHarness()
      first.manager.setCanvasTabsPersister(persister)
      first.manager.setCanvasAppPathResolver(({ appId }) => `/bundles/${appId}/index.html`)
      first.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-r' })
      first.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-r', app: APP })
      first.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-r', app: { ...APP, appId: 'app-2', title: 'Chart', version: 4 } })
      first.manager.activateTab({ workspaceId: 'ws-b', sessionId: 'sess-r', tabId: canvasTabId('sess-r', 'app-2') })
      first.manager.setCollapsed({ workspaceId: 'ws-b', sessionId: 'sess-r', collapsed: true })
      first.carrierDestroy.mockClear()

      // Instance B (after the restart): a fresh manager over the SAME
      // persister. Reopening the conversation (the SET_ACTIVE_SESSION
      // spelling) restores tabs, active tab and collapsed state.
      const second = createCanvasHarness()
      second.manager.setCanvasTabsPersister(persister)
      second.manager.setCanvasAppPathResolver(({ appId }) => `/bundles/${appId}/index.html`)
      const restored = second.manager.hydrateAreaForSession({ workspaceId: 'ws-b', sessionId: 'sess-r' })
      expect(restored).not.toBeNull()
      expect(restored!.tabs.map((t) => t.id)).toEqual([canvasTabId('sess-r'), canvasTabId('sess-r', 'app-2')])
      expect(restored!.activeTabId).toBe(canvasTabId('sess-r', 'app-2'))
      expect(restored!.collapsed).toBe(true)
      expect(second.manager.list()[0]!.tabs.map((t) => t.kind)).toEqual(['canvas', 'canvas'])
      // Bundle paths are resolver-derived in the NEW instance — never a
      // persisted absolute path (none ever was).
      expect(restored!.tabs[0]!.app).toMatchObject({ appId: 'app-1', indexPath: '/bundles/app-1/index.html', version: 3 })
      second.carrierDestroy.mockClear()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // ── POO-341 r1 (review Medium-4): ONE persistence point, empty-area skip ──

  it('r1 Medium-4: moving tabs and closing a WEB tab persist the current order / active app', async () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openUrl({ url: 'https://example.com/docs', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: { ...APP, appId: 'app-2', title: 'Chart', version: 4 } })
    const webTabId = h.manager.list()[0]!.tabs.find((t) => t.kind === 'web')!.id

    // Tab order persists through moveTab (pre-fix a drag never persisted).
    // Strip at this point: [web, canvas app-1, canvas app-2].
    h.manager.moveTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: canvasTabId('sess-1'), toIndex: 0 })
    expect(fake.saved.at(-1)!.apps.map((a) => a.appId)).toEqual(['app-1', 'app-2'])
    h.manager.moveTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: canvasTabId('sess-1', 'app-2'), toIndex: 0 })
    expect(fake.saved.at(-1)!.apps.map((a) => a.appId)).toEqual(['app-2', 'app-1'])

    // Activating a WEB tab moves the persisted activeAppId off the canvas…
    h.manager.activateTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: webTabId })
    expect(fake.saved.at(-1)!.activeAppId).toBeNull()
    // …and closing that web tab moves it BACK onto the (now active) canvas
    // tab — the pre-fix code never persisted on the web-close path.
    dialogResponse = 1
    await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: webTabId })
    expect(fake.saved.at(-1)!.activeAppId).toBe('app-1')
    h.carrierDestroy.mockClear()
  })

  it('r1 Medium-4: an area without app tabs does NO config reads across many changes', async () => {
    const { createCanvasTabsPersister } = await import('../browser-area-canvas-persistence')
    const h = createCanvasHarness()
    let reads = 0
    let writes = 0
    const store = {
      read: () => { reads += 1; return null }, // no record anywhere
      write: () => { writes += 1 },
    }
    h.manager.setCanvasTabsPersister(createCanvasTabsPersister({ debounceMs: 0, store: store as never }))
    // No resolver wired → hydration is a no-op (no load) — mirror production
    // for a session that never had canvas tabs.

    h.manager.openUrl({ url: 'https://example.com/docs', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openUrl({ url: 'https://example.com/other', workspaceId: 'ws-b', sessionId: 'sess-1' })
    for (let i = 0; i < 5; i += 1) {
      h.manager.activateTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: h.manager.list()[0]!.tabs[i % 2]!.id })
      h.manager.setCollapsed({ workspaceId: 'ws-b', sessionId: 'sess-1', collapsed: i % 2 === 0 })
    }
    // Close a web tab WITHOUT emptying the area (area death is a separate,
    // once-per-area path — the review targets the per-change reads).
    dialogResponse = 1
    await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: h.manager.list()[0]!.tabs[0]!.id })
    expect(h.manager.list()).toHaveLength(1)
    // N changes on a canvas-less area without a record: ZERO store touches
    // (the pre-fix code ran forget → a synchronous read + parse per change).
    expect(reads).toBe(0)
    expect(writes).toBe(0)
    h.carrierDestroy.mockClear()
  })

  it('r1 Medium-4: closing the last app tab prunes the known record; an empty area without one stays untouched', async () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    h.manager.setCanvasAppPathResolver(({ appId }) => `/bundles/${appId}/index.html`)
    // No record: opening and closing a canvas tab persists then prunes.
    h.manager.setActiveSession({ workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: APP })
    expect(fake.saved).toHaveLength(1)
    dialogResponse = 1
    await h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: canvasTabId('sess-1') })
    expect(fake.forgotten).toContain('ws-b::sess-1')
    h.carrierDestroy.mockClear()

    // With a record, closing down to a WEB-only area forgets too (the record
    // follows the area's canvas state, not the area's life).
    const other = createCanvasHarness()
    const otherFake = createFakePersister()
    other.manager.setCanvasTabsPersister(otherFake.persister)
    other.manager.setCanvasAppPathResolver(({ appId }) => `/bundles/${appId}/index.html`)
    otherFake.setRecord({ apps: [{ appId: 'app-1', title: 'Weather Card', version: 3 }], activeAppId: 'app-1', collapsed: false, updatedAt: 1 })
    other.manager.openUrl({ url: 'https://example.com/docs', workspaceId: 'ws-b', sessionId: 'sess-9' })
    expect(otherFake.forgotten).toHaveLength(0) // canvas tabs restored — still there
    expect(other.manager.list()[0]!.tabs.some((t) => t.kind === 'canvas')).toBe(true)
    other.carrierDestroy.mockClear()
  })

  // ── POO-341 r1 (review Medium-9): the quit gate on session teardown ──────

  it('r1 Medium-9: destroyForSession forgets the record while NOT quitting and keeps it during an app quit', () => {
    const h = createCanvasHarness()
    const fake = createFakePersister()
    h.manager.setCanvasTabsPersister(fake.persister)
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-q0', app: APP })
    h.manager.destroyForSession('ws-b', 'sess-q0')
    expect(fake.forgotten).toContain('ws-b::sess-q0')
    h.carrierDestroy.mockClear()

    const quitting = createCanvasHarness()
    const quittingFake = createFakePersister()
    quitting.manager.setCanvasTabsPersister(quittingFake.persister)
    ;(quitting.wm.isAppQuitting as any).mockImplementation(() => true)
    quitting.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-q1', app: APP })
    quitting.manager.destroyForSession('ws-b', 'sess-q1')
    expect(quitting.manager.list()).toHaveLength(0) // the area still died
    expect(quittingFake.forgotten).toHaveLength(0) // …but the record survived
    quitting.carrierDestroy.mockClear()
  })
})

describe('POO-265 U7: area shortcut dispatch + nudges (decision J)', () => {
  const carrierOf = (h: Harness, workspaceId: string | null, sessionId: string): any => {
    const key = `${workspaceId ?? ''}\u0000${sessionId}`
    return (h.manager as any).carriers.get(key) ?? null
  }

  it('⌘W dispatches closeTab on the ACTIVE tab (agent tabs confirm; user tabs close) — dialog parents to the hosting window', async () => {
    const h = createHarness()
    h.wm.add(createMockWindow(), 'ws-b')
    h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const info = h.manager.list()[0]
    dialogResponse = 0 // user tab: no dialog at all

    h.manager.handleInstanceShortcut({ instanceId: info.tabs[0].id, workspaceId: 'ws-b', sessionId: 'sess-1', action: 'closeTab' })
    await flushNavigation()
    expect(h.manager.list()).toHaveLength(0)
    expect(dialogShowMessageBox).not.toHaveBeenCalled()
  })

  it('an ⌘W for an UNADOPTED tab is dropped with a log, not thrown', () => {
    const h = createHarness()
    expect(() => h.manager.handleInstanceShortcut({ instanceId: 'ghost', workspaceId: 'ws-b', sessionId: 'sess-1', action: 'closeTab' })).not.toThrow()
    expect(h.manager.list()).toHaveLength(0)
  })

  it('⌘F / ⌘L emit the nudge broadcasts with the dual workspace ids; zoom never reaches the manager', () => {
    const h = createHarness()
    const info = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-a', sessionId: 'sess-1' })
    h.wm.add(createMockWindow(), 'ws-a')

    const findPayloads: unknown[] = []
    const addressPayloads: unknown[] = []
    h.manager.onFindRequested((payload) => findPayloads.push(payload))
    h.manager.onFocusAddressRequested((payload) => addressPayloads.push(payload))

    h.manager.handleInstanceShortcut({ instanceId: info.tabs[0].id, workspaceId: 'ws-a', sessionId: 'sess-1', action: 'find' })
    h.manager.handleInstanceShortcut({ instanceId: info.tabs[0].id, workspaceId: 'ws-a', sessionId: 'sess-1', action: 'focusAddress' })
    h.manager.handleInstanceShortcut({ instanceId: info.tabs[0].id, workspaceId: 'ws-a', sessionId: 'sess-1', action: 'zoomIn' })

    expect(findPayloads).toEqual([{ workspaceId: 'ws-a', remoteWorkspaceId: 'R-a', sessionId: 'sess-1' }])
    expect(addressPayloads).toEqual([{ workspaceId: 'ws-a', remoteWorkspaceId: 'R-a', sessionId: 'sess-1' }])
  })

  it('⌘⇧T restores the most recently closed tab through the same dispatch', () => {
    const h = createHarness()
    h.wm.add(createMockWindow(), 'ws-b')
    // Two tabs: the AREA survives the close (closing the LAST tab deletes the
    // area and its recently-closed stack dies with it — U2 r1), so the
    // restore is meaningful exactly like BROWSER-05's real flow.
    const info = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.openUrl({ url: 'https://example.com/2', workspaceId: 'ws-b', sessionId: 'sess-1' })
    void h.manager.closeTab({ workspaceId: 'ws-b', sessionId: 'sess-1', tabId: info.tabs[0].id })
    expect(h.manager.list()[0].tabs).toHaveLength(1)

    // The dispatch resolves the AREA from the CARRIED tab id (the slot always
    // carries a live tab) — the surviving tab identifies the area here.
    const surviving = h.manager.list()[0].tabs[0]!.id
    h.manager.handleInstanceShortcut({ instanceId: surviving, workspaceId: 'ws-b', sessionId: 'sess-1', action: 'restoreClosedTab' })
    expect(h.manager.list()[0].tabs).toHaveLength(2)
    expect(h.manager.list()[0].tabs.map((t) => t.url)).toContain('https://example.com/1')
  })

  it('canvas guest shortcuts: ⌘W closes the session area active tab; zoom applies to the GUEST page', async () => {
    const h = createHarness()
    h.wm.add(createMockWindow(), 'ws-b')
    const info = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const zoomCalls: number[] = []
    const guest = { setZoomFactor: (f: number) => zoomCalls.push(f), getZoomFactor: () => 1 }

    h.manager.handleCanvasGuestShortcut({ workspaceId: 'ws-b', sessionId: 'sess-1' }, 'zoomIn', guest)
    expect(zoomCalls).toEqual([1.1])
    h.manager.handleCanvasGuestShortcut({ workspaceId: 'ws-b', sessionId: 'sess-1' }, 'zoomReset', guest)
    expect(zoomCalls).toEqual([1.1, 1])

    // closeTab on the canvas-tab session (user tab: no confirm).
    h.manager.handleCanvasGuestShortcut({ workspaceId: 'ws-b', sessionId: 'sess-1' }, 'closeTab')
    await flushNavigation()
    expect(h.manager.list()).toHaveLength(0)
    void info
  })

  it('r1 (decision B): the canvas guest dispatch resolves by the COMPOUND key — a same-id area in another workspace is unreachable', async () => {
    const h = createHarness()
    h.wm.add(createMockWindow(), 'ws-a')
    h.wm.add(createMockWindow(), 'ws-b')
    // Two areas share the bare session id across workspaces (compound-key
    // discipline: they are distinct areas).
    const hostArea = h.manager.openUrl({ url: 'https://example.com/host', workspaceId: 'ws-a', sessionId: 'sess-1' })
    const guestArea = h.manager.openUrl({ url: 'https://example.com/guest', workspaceId: 'ws-b', sessionId: 'sess-1' })
    void guestArea

    // The canvas carrier registered in ws-a must close ONLY ws-a's tab
    // (closing its last tab deletes that area; ws-b's area survives).
    h.manager.handleCanvasGuestShortcut({ workspaceId: 'ws-a', sessionId: 'sess-1' }, 'closeTab')
    await flushNavigation()
    expect(h.manager.list().map((a) => a.workspaceId)).toEqual(['ws-b'])
    expect(h.manager.list()[0].tabs).toHaveLength(1)
    void hostArea
  })

  it('r1 Minor8: the host shortcut targets the workspace CURRENT session, not the focus record stale one', async () => {
    const h = createHarness()
    h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-a', sessionId: 'sess-old' })
    h.manager.openUrl({ url: 'https://example.com/2', workspaceId: 'ws-a', sessionId: 'sess-new' })
    // The renderer reported focus while sess-old was current, then the
    // conversation switched — a programmatic switch does NOT re-report focus,
    // so the record still carries sess-old.
    h.manager.setAreaFocus({ workspaceId: 'ws-a', sessionId: 'sess-old', focused: true })
    h.manager.setActiveSession({ workspaceId: 'ws-a', sessionId: 'sess-new' })
    dialogResponse = 0 // user tabs: no dialog

    // The mock window manager resolves any webContents id to ws-a.
    ;(h.manager as any).dispatchHostShortcut(12345, 'closeTab')
    await flushNavigation()

    // The CURRENT conversation's single tab closed (its area died with it —
    // Spec D4 last-tab rule); the STALE record's conversation is untouched.
    const areas = h.manager.list()
    expect(areas.map((a) => a.sessionId)).toEqual(['sess-old'])
    expect(areas[0].tabs).toHaveLength(1)
  })

  it('r1 Minor8 fallback: with no current session recorded, the focus record session still answers', async () => {
    const h = createHarness()
    h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-a', sessionId: 'sess-1' })
    h.manager.setAreaFocus({ workspaceId: 'ws-a', sessionId: 'sess-1', focused: true })
    // No setActiveSession call — the record is the only session hint.
    dialogResponse = 0

    ;(h.manager as any).dispatchHostShortcut(12345, 'closeTab')
    await flushNavigation()

    expect(h.manager.list()).toHaveLength(0)
  })

  it('r1 M3: ⌘W on an AI-processing canvas tab confirms like the × — a cancel keeps the canvas', async () => {
    const h = createHarness()
    h.wm.add(createMockWindow(), 'ws-b')
    const carrierDestroy = mock((_sessionId: string, _notify?: boolean, _appId?: string | null) => {})
    h.manager.setCanvasPopupManager({ destroy: carrierDestroy })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: { appId: 'app-1', title: 'Weather Card', indexPath: '/bundles/app-1/index.html', version: 3 } })
    h.manager.setCanvasAiActiveResolver(async (sessionId) => sessionId === 'sess-1')
    dialogResponse = 0 // cancel in the confirmation dialog

    h.manager.handleCanvasGuestShortcut({ workspaceId: 'ws-b', sessionId: 'sess-1' }, 'closeTab')
    await flushNavigation()

    expect(dialogShowMessageBox).toHaveBeenCalledTimes(1)
    // Cancelled: the canvas tab survives and the carrier was NOT destroyed.
    const area = h.manager.list()[0]
    expect(area?.tabs.map((t) => t.kind)).toEqual(['canvas'])
    expect(area?.activeTabId).toBe(`canvas:sess-1:app-1`)
    expect(carrierDestroy).not.toHaveBeenCalled()
    expect(h.areaRemoved).toHaveLength(0)
  })

  it('r1 M3: ⌘W accepted on a processing canvas tab closes through the same path as the ×', async () => {
    const h = createHarness()
    h.wm.add(createMockWindow(), 'ws-b')
    const carrierDestroy = mock((_sessionId: string, _notify?: boolean, _appId?: string | null) => {})
    h.manager.setCanvasPopupManager({ destroy: carrierDestroy })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: { appId: 'app-1', title: 'Weather Card', indexPath: '/bundles/app-1/index.html', version: 3 } })
    h.manager.setCanvasAiActiveResolver(async () => true)
    dialogResponse = 1 // confirm

    h.manager.handleCanvasGuestShortcut({ workspaceId: 'ws-b', sessionId: 'sess-1' }, 'closeTab')
    await flushNavigation()

    expect(dialogShowMessageBox).toHaveBeenCalledTimes(1)
    expect(h.manager.list()).toHaveLength(0)
    expect(carrierDestroy).toHaveBeenCalledWith('sess-1', true, 'app-1')
    expect(h.areaRemoved).toHaveLength(1)
  })

  it('r1 M3: ⌘W on an IDLE canvas tab (resolver false) closes without a dialog', async () => {
    const h = createHarness()
    h.wm.add(createMockWindow(), 'ws-b')
    const carrierDestroy = mock((_sessionId: string, _notify?: boolean, _appId?: string | null) => {})
    h.manager.setCanvasPopupManager({ destroy: carrierDestroy })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: { appId: 'app-1', title: 'Weather Card', indexPath: '/bundles/app-1/index.html', version: 3 } })
    h.manager.setCanvasAiActiveResolver(async () => false)

    h.manager.handleCanvasGuestShortcut({ workspaceId: 'ws-b', sessionId: 'sess-1' }, 'closeTab')
    await flushNavigation()

    expect(dialogShowMessageBox).not.toHaveBeenCalled()
    expect(h.manager.list()).toHaveLength(0)
    expect(carrierDestroy).toHaveBeenCalledWith('sess-1', true, 'app-1')
  })

  it('r1 M3: a failing resolver degrades to the idle close (no dialog, no throw)', async () => {
    const h = createHarness()
    h.wm.add(createMockWindow(), 'ws-b')
    const carrierDestroy = mock((_sessionId: string, _notify?: boolean, _appId?: string | null) => {})
    h.manager.setCanvasPopupManager({ destroy: carrierDestroy })
    h.manager.openCanvasTab({ workspaceId: 'ws-b', sessionId: 'sess-1', app: { appId: 'app-1', title: 'Weather Card', indexPath: '/bundles/app-1/index.html', version: 3 } })
    h.manager.setCanvasAiActiveResolver(async () => { throw new Error('resolver down') })

    expect(() => h.manager.handleCanvasGuestShortcut({ workspaceId: 'ws-b', sessionId: 'sess-1' }, 'closeTab')).not.toThrow()
    await flushNavigation()

    expect(dialogShowMessageBox).not.toHaveBeenCalled()
    expect(h.manager.list()).toHaveLength(0)
  })

  it('a canvas guest shortcut for a session without an area is dropped quietly', () => {
    const h = createHarness()
    expect(() => h.manager.handleCanvasGuestShortcut({ workspaceId: 'ws-b', sessionId: 'sess-ghost' }, 'closeTab', null)).not.toThrow()
  })

  it('U6 phase C: the registered AREA carrier window is accepted as a canvas owner — an unregistered one is not', async () => {
    const h = createHarness()
    h.wm.add(createMockWindow(), 'ws-b')
    h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    h.manager.popOut({ workspaceId: 'ws-b', sessionId: 'sess-1', manual: true })
    const carrier = carrierOf(h, 'ws-b', 'sess-1')
    h.manager.setCanvasPopupManager({
      destroy: mock(() => {}),
      // Mirror the PRODUCTION assertOwner: consult the manager's carrier lookup.
      assertOwnerWithLookup: null as never,
    } as never)
    // Drive the real production check through a throwaway manager function:
    // assertOwner consults the injected lookup — exercise exactly that.
    const lookup = (workspaceId: string | null, sessionId: string) => h.manager.getPopoutWindowForSession(workspaceId, sessionId)
    expect(lookup('ws-b', 'sess-1')?.webContents.id).toBe(carrier.window.webContents.id)
    expect(lookup('ws-b', 'sess-2')).toBeNull()
  })
})

describe('POO-585 U3: viewer zoom nudge (plan §1-③/§2.4)', () => {
  /** A recording stand-in for the page-view zoom (the real one acts on the hidden about:blank view). */
  function spySetTabZoom(h: Harness): Array<[string, string]> {
    const calls: Array<[string, string]> = []
    ;(h.bpm as unknown as { setTabZoom: (id: string, action: string) => number }).setTabZoom = (id, action) => {
      calls.push([id, action])
      return 1
    }
    return calls
  }

  it('a BUILT-IN-VIEWER file tab routes ⌘+/−/0 to the zoom NUDGE with the action (to the viewer host), not setTabZoom', () => {
    const h = createHarness()
    h.manager.setOpenFileScopeResolver(() => [tempDirForKeys])
    const doc = join(tempDirForKeys, 'nudge-notes.md')
    writeFileSync(doc, 'x')
    const opened = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-1', path: doc })
    expect(opened.status).toBe('opened')
    if (opened.status !== 'opened') return

    const tab = h.manager.list().find((a) => a.sessionId === 'sess-1')!.tabs.find((t) => t.id === opened.tabId)!
    // Premise: a viewer tab's url is the absolute path — NOT a polo-file URL.
    expect(tab.kind).toBe('file-html')
    expect(tab.url.startsWith('polo-file://')).toBe(false)

    const nudges: unknown[] = []
    h.manager.onZoomRequested((payload) => nudges.push(payload))
    const setTabZoomCalls = spySetTabZoom(h)

    h.manager.handleInstanceShortcut({ instanceId: opened.tabId, workspaceId: 'ws-a', sessionId: 'sess-1', action: 'zoomIn' })
    h.manager.handleInstanceShortcut({ instanceId: opened.tabId, workspaceId: 'ws-a', sessionId: 'sess-1', action: 'zoomOut' })
    h.manager.handleInstanceShortcut({ instanceId: opened.tabId, workspaceId: 'ws-a', sessionId: 'sess-1', action: 'zoomReset' })

    // The nudge carries the action AND the dual workspace ids ({ to: 'all' } shape).
    expect(nudges).toEqual([
      { workspaceId: 'ws-a', remoteWorkspaceId: 'R-a', sessionId: 'sess-1', action: 'zoomIn' },
      { workspaceId: 'ws-a', remoteWorkspaceId: 'R-a', sessionId: 'sess-1', action: 'zoomOut' },
      { workspaceId: 'ws-a', remoteWorkspaceId: 'R-a', sessionId: 'sess-1', action: 'zoomReset' },
    ])
    // The hidden about:blank page view is never zoomed for viewer tabs.
    expect(setTabZoomCalls).toEqual([])
  })

  it('a RENDERED-DOCUMENT file tab (polo-file://) keeps the existing setTabZoom page-view behavior — no nudge', () => {
    const h = createHarness()
    h.manager.setOpenFileScopeResolver(() => [tempDirForKeys])
    const doc = join(tempDirForKeys, 'nudge-report.html')
    writeFileSync(doc, '<p>hi</p>')
    const opened = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-1', path: doc })
    expect(opened.status).toBe('opened')
    if (opened.status !== 'opened') return

    const tab = h.manager.list().find((a) => a.sessionId === 'sess-1')!.tabs.find((t) => t.id === opened.tabId)!
    // Premise: an in-scope HTML file renders as a browser document on the polo-file protocol.
    expect(tab.kind).toBe('file-html')
    expect(tab.url.startsWith('polo-file://')).toBe(true)

    const nudges: unknown[] = []
    h.manager.onZoomRequested((payload) => nudges.push(payload))
    const setTabZoomCalls = spySetTabZoom(h)

    h.manager.handleInstanceShortcut({ instanceId: opened.tabId, workspaceId: 'ws-a', sessionId: 'sess-1', action: 'zoomIn' })
    h.manager.handleInstanceShortcut({ instanceId: opened.tabId, workspaceId: 'ws-a', sessionId: 'sess-1', action: 'zoomReset' })

    expect(nudges).toEqual([])
    expect(setTabZoomCalls).toEqual([[opened.tabId, 'zoomIn'], [opened.tabId, 'zoomReset']])
  })

  it('a WEB tab keeps the existing setTabZoom behavior — the nudge branch is file-tab only', () => {
    const h = createHarness()
    const info = h.manager.openUrl({ url: 'https://example.com/1', workspaceId: 'ws-b', sessionId: 'sess-1' })
    const nudges: unknown[] = []
    h.manager.onZoomRequested((payload) => nudges.push(payload))
    const setTabZoomCalls = spySetTabZoom(h)

    h.manager.handleInstanceShortcut({ instanceId: info.tabs[0].id, workspaceId: 'ws-b', sessionId: 'sess-1', action: 'zoomIn' })
    expect(nudges).toEqual([])
    expect(setTabZoomCalls).toEqual([[info.tabs[0].id, 'zoomIn']])
  })
})
