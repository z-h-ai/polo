/**
 * POO-265 U8 — `openFile` on the BrowserAreaManager (Spec D9 / Plan decision
 * F) and the trusted-click follow-up seams.
 *
 * Covered criteria:
 *  - HTML/xhtml/svg/xml → a browser-rendered file tab on `polo-file:` in the
 *    session's area; the mirror carries kind 'file-html', the basename title
 *    and the polo-file URL; the instance loaded the decoded real path inside
 *    its own directory subtree;
 *  - same path open → switch, never a second tab (Spec D3);
 *  - non-HTML files → a built-in-viewer tab (native page view stays on
 *    about:blank; the mirror PINs the display path against state events —
 *    U8b draws the viewer);
 *  - the scope decision: session dir + workspace allowed dirs; sensitive
 *    list refused; relative input, unknown files, an unresolvable session
 *    path (remote workspace) and an unwired resolver all FALL BACK to the
 *    sandbox viewer (FILE_FALLBACK broadcast) without creating a tab;
 *  - recently-closed file entries carry path + fileKind and re-validate on
 *    restore (in scope → reopen; rejected → fallback);
 *  - trusted-click seams: openUrlForTab / openFileForTab resolve the tab's
 *    area and behave exactly like the user-facing opens (dispatch item 3);
 *  - agent control never gates file opens (dispatch revision 3).
 */

import { describe, it, expect, beforeEach, afterAll, mock } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { tmpdir } from 'node:os'
import { join, basename, dirname, relative } from 'node:path'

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
type BrowserAreaOpenFileFallbackReason = import('@polo-ai/shared/protocol').BrowserAreaOpenFileFallbackReason
const { resolvePoloFileUrlPath, resetFileTabRegistryForTests, registeredSubtreeRootsFor } = await import('../browser-file-protocol')

function makeTempWorkspace(): { root: string; sessionDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'poo265-u8a-open-'))
  tempRoots.push(root)
  const sessionDir = join(root, 'sessions', 'sess-a')
  mkdirSync(sessionDir, { recursive: true })
  // POO-304 U2 (review P2-C, 方案 b): the preview containment compares the
  // RAW allowed dirs (verbatim validateFilePath), so the harness hands the
  // manager the symlink-free REAL spellings — production scope dirs are real
  // paths, and on macOS a raw /var/folders/… spelling would reject files
  // whose realpath is /private/var/….
  return { root: realpathSync(root), sessionDir: realpathSync(sessionDir) }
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

interface Harness {
  bpm: InstanceType<typeof BrowserPaneManager>
  manager: InstanceType<typeof BrowserAreaManager>
  areaChanged: any[]
  fileFallbacks: any[]
  forward(infoId: string): void
}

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
  // contract (a ⌘⇧T after the last close would find no area at all).
  bpm.onRemoved((id) => manager.onInstanceRemoved(id))
  manager.setOpenFileScopeResolver(({ workspaceId }) =>
    workspaceId === 'ws-remote' ? null : [scope.sessionDir, scope.workspaceDir])
  // D3 opens expand + switch for the workspace's CURRENT conversation.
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

beforeEach(() => {
  createdWindows.length = 0
  createdViews.length = 0
  sessionStubs.clear()
  resetFileTabRegistryForTests()
})

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true })
})

describe('POO-265 U8: openFile — browser-rendered HTML file tabs', () => {
  it('opens an in-scope HTML file as a file tab on polo-file: with the basename title', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const pageDir = join(scope.sessionDir, 'site')
    mkdirSync(pageDir)
    const page = join(pageDir, 'index.html')
    writeFileSync(page, '<html><body>hi</body></html>')

    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: page })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const area = result.area
    expect(area.tabs).toHaveLength(1)
    const tab = area.tabs[0]
    expect(tab.kind).toBe('file-html')
    expect(tab.role).toBe('user')
    expect(tab.title).toBe('index.html')
    expect(tab.url.startsWith('polo-file://local/')).toBe(true)
    // The decoded URL is the real path; the instance loaded it; subtree is
    // the file's own directory.
    const decoded = resolvePoloFileUrlPath(tab.url)
    expect(decoded.ok).toBe(true)
    if (decoded.ok) expect(decoded.path).toBe(realpathSync(page))
    const instance = (h.bpm as any).instances.get(result.tabId)
    expect(instance.isFileTab).toBe(true)
    expect(instance.currentUrl).toBe(tab.url)
    expect(instance.areaKey).toBe('ws-a:sess-a')
    // Activation: the current session's area expanded and switched.
    expect(area.activeTabId).toBe(result.tabId)
    expect(area.collapsed).toBe(false)
    expect(h.areaChanged.length).toBeGreaterThan(0)
  })

  it('the SAME path open switches instead of adding a second tab (Spec D3)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const page = join(scope.sessionDir, 'page.html')
    writeFileSync(page, '<html></html>')
    const first = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: page })
    const second = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: page })
    expect(first.status).toBe('opened')
    expect(second.status).toBe('opened')
    if (first.status === 'opened' && second.status === 'opened') {
      expect(second.tabId).toBe(first.tabId)
      expect(second.area.tabs).toHaveLength(1)
    }
  })

  it('agent control on the assistant tab never gates openFile (dispatch revision 3)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const agentTabId = h.bpm.createAreaTab({ role: 'agent', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'web' })
    h.manager.activateTab({ workspaceId: 'ws-a', sessionId: 'sess-a', tabId: agentTabId })
    const page = join(scope.sessionDir, 'while-agent-active.html')
    writeFileSync(page, '<html></html>')
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: page })
    expect(result.status).toBe('opened')
  })
})

describe('POO-265 U8: openFile — built-in viewer tabs for non-HTML files', () => {
  it('opens a Markdown file as a viewer tab whose mirror pins the path', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const doc = join(scope.sessionDir, 'notes.md')
    writeFileSync(doc, '# hello')
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: doc })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs.find((t) => t.id === result.tabId)!
    expect(tab.kind).toBe('file-html')
    expect(tab.title).toBe('notes.md')
    expect(tab.url).toBe(realpathSync(doc))
    // The viewer tab's page view never leaves about:blank.
    const instance = (h.bpm as any).instances.get(result.tabId)
    expect(instance.isFileTab).toBe(true)
    expect(instance.pageStartup).toBeTruthy()
    // State events do not regress the mirror away from the display path.
    // (The viewer tab's page view never leaves about:blank; BPM's instance
    // url keeps the display path as the tab identity.)
    h.forward(result.tabId)
    const info = h.bpm.listInstances().find((i) => i.id === result.tabId)!
    expect(info.url).toBe(realpathSync(doc))
    const mirrored = (h.manager as any).areas.get('ws-a\0sess-a') as any
    expect(mirrored.tabs.find((t: any) => t.id === result.tabId).url).toBe(realpathSync(doc))
  })

  it('a RENDERABLE file inside the file-tab ADDITIONS territory (.git/ html) becomes a viewer tab, not a polo-file: tab (r2 review A suggestion)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const page = join(scope.sessionDir, '.git', 'index.html')
    mkdirSync(join(page, '..'), { recursive: true })
    writeFileSync(page, '<html><body>x</body></html>')
    // The ENTRY decision runs on the shared list only, which does NOT cover
    // `.git/` — the open proceeds past it (no fallback). The TAB decision
    // must apply the file-tab superset: otherwise the tab is created on
    // polo-file: and its first load is 403-cancelled by the protocol — a
    // dead tab.
    const entry = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: page })
    expect(entry.status).toBe('opened')
    if (entry.status !== 'opened') return
    const tab = entry.area.tabs.find((t) => t.id === entry.tabId)!
    // Viewer-tab identity: the display path (NOT a polo-file: URL), no
    // registered polo-file subtree for its webContents.
    expect(tab.url).toBe(realpathSync(page))
    expect(tab.url.startsWith('polo-file://local/')).toBe(false)
    const instance = (h.bpm as any).instances.get(entry.tabId)
    expect(instance.isFileTab).toBe(true)
    expect(registeredSubtreeRootsFor(instance.pageView.webContents.id)).toHaveLength(0)
  })
})

describe('POO-304 (U5 集成验证): the FIRST area broadcast of a new file tab already carries sizeBytes', () => {
  it('the adopt broadcast (BPM STATE_CHANGED during create) never shows a snapshot-less viewer tab', () => {
    // Defect measured in the POO-304 E2E harness: BPM's STATE_CHANGED fires
    // DURING createFileTabInArea, the adopt broadcast ran BEFORE that method
    // wrote `path`/`sizeBytes`, and the renderer — whose 100 MB gate and xlsx
    // 25 MiB shortcut both key on `sizeBytes` — rendered the office preview
    // for one frame and started READING the file before the second broadcast
    // tore it down. The adopt now stats a local-absolute viewer URL itself.
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const big = join(scope.sessionDir, '大表格-超限.xlsx')
    writeFileSync(big, Buffer.alloc(2048, 0x50))
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: big })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const broadcasts = h.areaChanged.filter((area) => area.tabs.some((t: any) => t.id === result.tabId))
    expect(broadcasts.length).toBeGreaterThanOrEqual(1)
    for (const area of broadcasts) {
      const tab = area.tabs.find((t: any) => t.id === result.tabId)
      expect(typeof tab.sizeBytes).toBe('number')
      expect(tab.sizeBytes).toBe(2048)
    }
    // And the live mirror matches createFileTabInArea's snapshot (toInfo's
    // wire shape carries sizeBytes; `path` stays an internal mirror field).
    const mirror = ((h.manager as any).areas.get('ws-a\0sess-a') as any)?.tabs.find((t: any) => t.id === result.tabId)
    expect(mirror.sizeBytes).toBe(2048)
    expect(mirror.path).toBe(realpathSync(big))
  })
})

describe('POO-265 U8: openFile scope decision — fallback to the sandbox viewer', () => {
  const cases: Array<{ name: string; file: string; reason: BrowserAreaOpenFileFallbackReason }> = [
    { name: 'a sensitive file inside the allowed dirs (.env)', file: '.env', reason: 'sensitive' },
    { name: 'a sensitive key file (.pem)', file: 'server.pem', reason: 'sensitive' },
    { name: 'an ssh path', file: join('.ssh', 'id_rsa'), reason: 'sensitive' },
  ]
  for (const c of cases) {
    it(`falls back for ${c.name}`, () => {
      const scope = makeTempWorkspace()
      const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
      const sensitive = join(scope.sessionDir, c.file)
      mkdirSync(join(sensitive, '..'), { recursive: true })
      writeFileSync(sensitive, 'secret')
      const before = (h.manager.list() as any[]).find((a) => a.sessionId === 'sess-a')?.tabs.length ?? 0
      const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: sensitive })
      expect(result.status).toBe('fallback')
      if (result.status !== 'fallback') return
      expect(result.reason).toBe(c.reason)
      expect(result.path).toBe(sensitive)
      const area = (h.manager.list() as any[]).find((a) => a.sessionId === 'sess-a')
      expect(area.tabs.length).toBe(before)
      expect(h.fileFallbacks.at(-1)).toMatchObject({ path: sensitive, reason: c.reason, sessionId: 'sess-a' })
    })
  }

  it('falls back for a path outside the PREVIEW scope and cancels via the broadcast only', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    // POO-304 (D2, 修订 POO-265 D9): the tab scope widened to home ∪ temp ∪
    // session ∪ workspace — a tmpdir sibling is IN scope now (it opens as a
    // source-only tab; covered by browser-area-manager.html-scope.test.ts).
    // A file outside ALL FOUR still refuses with a broadcast and no tab.
    // The probe must exist outside home and temp on the running platform.
    const outside = process.platform === 'win32' ? 'C:\\Windows\\notepad.exe' : '/etc/hosts'
    if (!existsSync(outside)) {
      // Defensive: nothing to probe with on an exotic host — the D2 render
      // boundary itself is covered by the html-scope suite.
      return
    }
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: outside })
    expect(result.status).toBe('fallback')
    if (result.status === 'fallback') expect(result.reason).toBe('outside-scope')
    expect(h.fileFallbacks.at(-1)).toMatchObject({ reason: 'outside-scope' })
    expect(result.area?.tabs ?? []).toHaveLength(0)
  })

  it('falls back with `missing` for a path that does not exist locally (remote workspace)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const ghost = join(scope.sessionDir, 'ghost.html')
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: ghost })
    expect(result.status).toBe('fallback')
    if (result.status === 'fallback') expect(result.reason).toBe('missing')
  })

  it('falls back with `missing` when the session path is unresolvable (remote workspace)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const page = join(scope.sessionDir, 'ok.html')
    writeFileSync(page, '<html></html>')
    const result = h.manager.openFile({ workspaceId: 'ws-remote', sessionId: 'sess-a', path: page })
    expect(result.status).toBe('fallback')
    if (result.status === 'fallback') expect(result.reason).toBe('missing')
    expect(h.fileFallbacks.at(-1)).toMatchObject({ reason: 'missing' })
  })

  it('falls back with `invalid-path` for relative input and for an unwired resolver fails closed', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const relative = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: 'relative/page.html' })
    expect(relative.status).toBe('fallback')
    if (relative.status === 'fallback') expect(relative.reason).toBe('invalid-path')

    const unwired = new BrowserAreaManager({ browserPaneManager: h.bpm, listWorkspaces: () => [{ id: 'ws-a' }] })
    const page = join(scope.sessionDir, 'fine.html')
    writeFileSync(page, '<html></html>')
    const result = unwired.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: page })
    expect(result.status).toBe('fallback')
    if (result.status === 'fallback') expect(result.reason).toBe('outside-scope')
  })
})

describe('POO-304 D1: relativeToSession resolution (Main-side, review 测试缺口)', () => {
  it('a `../` relative target normalizes and stays CONSTRAINED by the scope', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    h.manager.setOpenFileSessionDirResolver(() => scope.sessionDir)
    // `../sibling.html` normalizes to <root>/sessions/sibling.html — the
    // session dir's parent IS in scope (workspace dir), so it opens as a
    // rendered tab.
    const sibling = join(scope.sessionDir, '..', 'sibling.html')
    writeFileSync(sibling, '<html></html>')
    const opened = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: '../sibling.html', relativeToSession: true })
    expect(opened.status).toBe('opened')
    if (opened.status === 'opened') {
      const tab = opened.area.tabs.find((t: any) => t.id === opened.tabId)
      expect(tab).toBeDefined()
      const decoded = resolvePoloFileUrlPath(tab!.url)
      expect(decoded.ok).toBe(true)
      if (decoded.ok) expect(decoded.path).toBe(realpathSync(sibling))
    }
    // A `../` chain climbing ABOVE the workspace root resolves OUTSIDE every
    // scope dir → refused with the broadcast and no tab (the constraint,
    // not the session-dir join, decides). The probe must exist outside home
    // and temp on the running platform.
    const outside = process.platform === 'win32' ? 'C:\\Windows\\notepad.exe' : '/etc/hosts'
    if (existsSync(outside)) {
      const rel = relative(scope.sessionDir, outside)
      const escaped = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: rel, relativeToSession: true })
      expect(escaped.status).toBe('fallback')
      if (escaped.status === 'fallback') expect(escaped.reason).toBe('outside-scope')
      // No NEW tab — the area still holds only the sibling tab from above.
      expect(escaped.area?.tabs ?? []).toHaveLength(1)
      expect(escaped.area?.tabs.every((t: any) => t.file?.state !== 'missing')).toBe(true)
    }
  })

  it('an ABSOLUTE path passes through untouched (never joined onto the session dir)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    h.manager.setOpenFileSessionDirResolver(() => scope.sessionDir)
    // A HOME file (in the preview scope), reached absolutely while the flag
    // is on — the session dir must NOT be prefixed. The probe lives under the
    // REAL home spelling (see realHome) and joins tempRoots for the afterAll
    // sweep.
    const homePage = join(realHome(), `poo304-test-abs-probe-${Date.now()}.html`)
    tempRoots.push(homePage)
    writeFileSync(homePage, '<html></html>')
    try {
      const opened = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: homePage, relativeToSession: true })
      expect(opened.status).toBe('opened')
      if (opened.status === 'opened') {
        const tab = opened.area.tabs.find((t: any) => t.id === opened.tabId)
        expect(tab).toBeDefined()
        // Not rendered (outside the render scope) and NOT session-joined.
        expect(tab!.url).toBe(realpathSync(homePage))
        expect(tab!.file?.state).toBe('source-only')
      }
    } finally {
      rmSync(homePage, { force: true })
    }
  })

  it('no session dir (unwired / remote) leaves the relative input untouched → invalid-path fallback', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    h.manager.setOpenFileSessionDirResolver(() => null)
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: 'relative/page.html', relativeToSession: true })
    expect(result.status).toBe('fallback')
    if (result.status === 'fallback') expect(result.reason).toBe('invalid-path')
    expect(h.fileFallbacks.at(-1)).toMatchObject({ path: 'relative/page.html', reason: 'invalid-path' })
  })
})

describe('POO-265 U8: recently closed + restore re-validation', () => {
  it('closing a file tab records path + fileKind; restore revalidates and reopens in scope', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const page = join(scope.sessionDir, 'site.html')
    writeFileSync(page, '<html></html>')
    const opened = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: page })
    if (opened.status !== 'opened') throw new Error('expected open')
    // A keep-alive tab: under the production REMOVED forward the close would
    // otherwise empty (and delete) the area, losing the recently-closed entry.
    h.manager.openNewTab({ workspaceId: 'ws-a', sessionId: 'sess-a' })
    h.manager.closeTab({ workspaceId: 'ws-a', sessionId: 'sess-a', tabId: opened.tabId })
    const area = (h.manager.list() as any[]).find((a) => a.sessionId === 'sess-a')
    expect(area.recentlyClosed[0]).toMatchObject({ kind: 'file-html', path: realpathSync(page), fileKind: 'html' })

    const restored = h.manager.restoreClosedTab({ workspaceId: 'ws-a', sessionId: 'sess-a' })
    expect(restored).not.toBeNull()
    const restoredTab = restored!.tabs.find((t) => t.kind === 'file-html')
    expect(restoredTab).toBeTruthy()
    expect(restoredTab!.url.startsWith('polo-file://local/')).toBe(true)
  })

  it('restore of a now-MISSING file without a session dir falls back (D3 lookup does not apply), no tab', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    // This harness wires NO session-dir resolver, so the deleted-file restore
    // cannot run the D3 same-name lookup — the plain fallback covers it. The
    // WITH-resolver missing-tab flow is pinned by the next case.
    const page = join(scope.sessionDir, 'gone.html')
    writeFileSync(page, '<html></html>')
    const opened = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: page })
    if (opened.status !== 'opened') throw new Error('expected open')
    // Keep-alive tab: the production REMOVED forward deletes an EMPTIED area
    // at the close — the ⌘⇧T would throw "No browser area".
    h.manager.openNewTab({ workspaceId: 'ws-a', sessionId: 'sess-a' })
    h.manager.closeTab({ workspaceId: 'ws-a', sessionId: 'sess-a', tabId: opened.tabId })
    // The file disappears between close and restore (workspace deleted it).
    const realPage = realpathSync(page)
    rmSync(page)
    const before = (h.manager.list() as any[]).find((a) => a.sessionId === 'sess-a')!.tabs.length
    const restored = h.manager.restoreClosedTab({ workspaceId: 'ws-a', sessionId: 'sess-a' })
    expect(restored).not.toBeNull()
    const area = (h.manager.list() as any[]).find((a) => a.sessionId === 'sess-a')
    expect(area.tabs.length).toBe(before)
    expect(h.fileFallbacks.at(-1)).toMatchObject({ path: realPage, reason: 'missing' })
  })

  it('restore of a DELETED file with a resolvable session dir opens the 「找不到文件」 missing tab (U2 复查批二, review 探针零覆盖)', async () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    // Wire the session dir: the U2 P3 branch (restore → resolution 'missing')
    // routes the deleted file through the SAME D3 flow as openFile — zero or
    // several same-name candidates yield the missing face, not a bare
    // fallback.
    h.manager.setOpenFileSessionDirResolver(() => scope.sessionDir)
    const page = join(scope.sessionDir, 'vanished.html')
    writeFileSync(page, '<html></html>')
    const opened = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: page })
    if (opened.status !== 'opened') throw new Error('expected open')
    // Keep-alive tab (see above: the REMOVED forward deletes an emptied area).
    h.manager.openNewTab({ workspaceId: 'ws-a', sessionId: 'sess-a' })
    const closed = await h.manager.closeTab({ workspaceId: 'ws-a', sessionId: 'sess-a', tabId: opened.tabId })
    expect(closed?.recentlyClosed).toHaveLength(1)
    const realPage = realpathSync(page)
    rmSync(page)

    const restored = h.manager.restoreClosedTab({ workspaceId: 'ws-a', sessionId: 'sess-a' })
    expect(restored).not.toBeNull()
    const missing = restored?.tabs.find((t) => t.file?.state === 'missing')
    expect(missing).toBeDefined()
    expect(missing?.file).toMatchObject({ state: 'missing', requestedPath: realPage })
    // The restore consumed its recently-closed entry and announced NO
    // sandbox-viewer fallback — the missing tab IS the answer.
    expect(h.fileFallbacks).toHaveLength(0)
    const area = (h.manager.list() as any[]).find((a) => a.sessionId === 'sess-a')
    expect(area.recentlyClosed).toHaveLength(0)
    expect(area.tabs).toHaveLength(2)
  })

  it('restore does NOT bypass openFile same-path dedup: open → close → reopen → restore stays ONE tab (r1 Minor3)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const page = join(scope.sessionDir, 'page.html')
    writeFileSync(page, '<html></html>')
    const first = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: page })
    if (first.status !== 'opened') throw new Error('expected open')
    // Keep-alive tab: the production REMOVED forward would delete the area at
    // the close, and the reopened area's empty recently-closed would make the
    // ⌘⇧T a silent no-op (the old assertions passed for the wrong reason).
    h.manager.openNewTab({ workspaceId: 'ws-a', sessionId: 'sess-a' })
    h.manager.closeTab({ workspaceId: 'ws-a', sessionId: 'sess-a', tabId: first.tabId })
    // The file is reopened via openFile before the ⌘⇧T restore.
    const second = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: page })
    if (second.status !== 'opened') throw new Error('expected reopen')
    const restored = h.manager.restoreClosedTab({ workspaceId: 'ws-a', sessionId: 'sess-a' })
    expect(restored).not.toBeNull()
    const area = (h.manager.list() as any[]).find((a) => a.sessionId === 'sess-a')
    // The mirror strips `path` — compare by the decoded polo-file URL.
    const realPage = realpathSync(page)
    const samePathTabs = area.tabs.filter((t: any) => {
      const decoded = resolvePoloFileUrlPath(t.url)
      return decoded.ok && decoded.path === realPage
    })
    expect(samePathTabs).toHaveLength(1)
    // The EXISTING tab was activated, not duplicated — and it is the one
    // openFile created (its id), now active.
    expect(samePathTabs[0].id).toBe(second.tabId)
    expect(area.activeTabId).toBe(second.tabId)
    // The restore consumed its recently-closed entry either way.
    expect(area.recentlyClosed).toHaveLength(0)
  })
})

describe('POO-366: openFile — trusted decoded path + rawPath retry (production spellings)', () => {
  it('DEC-01: the production decoded 中文 spelling opens directly — Main never decodes again', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const doc = join(scope.sessionDir, 'data', 'md_1219_策划.md')
    mkdirSync(dirname(doc), { recursive: true })
    writeFileSync(doc, '# 策划')
    // The renderer classifier already decoded the href into `path`; Main
    // stats exactly that spelling.
    const result = h.manager.openFile({
      workspaceId: 'ws-a',
      sessionId: 'sess-a',
      path: doc,
    })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs.find((t) => t.id === result.tabId)!
    expect(tab.title).toBe('md_1219_策划.md')
    // A .md file opens as a viewer tab pinned to the REAL path.
    expect(tab.url).toBe(realpathSync(doc))
  })

  it('DEC-03: an existing path wins — rawPath never triggers a switch when `path` stats', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const doc = join(scope.sessionDir, '50%off.md')
    writeFileSync(doc, '# sale')
    // Production payload for href `50%25off.md`: path = the decoded name that
    // EXISTS, rawPath = the encoded spelling. The first stat hits; the
    // rawPath retry must not fire (fallback is missing-only).
    const result = h.manager.openFile({
      workspaceId: 'ws-a',
      sessionId: 'sess-a',
      path: doc,
      rawPath: join(scope.sessionDir, '50%25off.md'),
    })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs.find((t) => t.id === result.tabId)!
    expect(tab.title).toBe('50%off.md')
    expect(tab.url).toBe(realpathSync(doc))
    expect(result.area.tabs).toHaveLength(1)
  })

  it('DEC-03: a missing decoded name retries the caller\'s rawPath (a name that really contains %XX text)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    // Disk holds ONLY the literal `%20` name; the decoded spelling (`a b.md`)
    // is absent. href `a%20b.md` → classify path `…/a b.md` (missing) → the
    // rawPath retry asks for `…/a%20b.md` (present).
    const doc = join(scope.sessionDir, 'a%20b.md')
    writeFileSync(doc, '# raw')
    const result = h.manager.openFile({
      workspaceId: 'ws-a',
      sessionId: 'sess-a',
      path: join(scope.sessionDir, 'a b.md'),
      rawPath: join(scope.sessionDir, 'a%20b.md'),
    })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs.find((t) => t.id === result.tabId)!
    expect(tab.title).toBe('a%20b.md')
    expect(tab.url).toBe(realpathSync(doc))
    expect(result.area.tabs).toHaveLength(1)
  })

  it('P1: with BOTH the literal %XX name and a decoded-name sibling on disk, the literal wins — no second decode', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    // href `a%2520b.md` → classify path `a%20b.md`, raw `a%2520b.md`. Both
    // `a%20b.md` and the decoded-name sibling `a b.md` exist; the path stat
    // hits first and the sibling must NEVER be opened (Main does not decode
    // a second time), not even through openFileForTab.
    const literal = join(scope.sessionDir, 'a%20b.md')
    const sibling = join(scope.sessionDir, 'a b.md')
    writeFileSync(literal, '# literal')
    writeFileSync(sibling, '# sibling')
    const open = (path: string, rawPath: string) =>
      h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path, rawPath })
    const first = open(join(scope.sessionDir, 'a%20b.md'), join(scope.sessionDir, 'a%2520b.md'))
    expect(first.status).toBe('opened')
    if (first.status !== 'opened') return
    expect(first.area.tabs).toHaveLength(1)
    const tab = first.area.tabs.find((t) => t.id === first.tabId)!
    expect(tab.title).toBe('a%20b.md')
    expect(tab.url).toBe(realpathSync(literal))
    // The trusted-click seam runs the same pipeline with the same verdict.
    const webTabId = h.bpm.createAreaTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'web' })
    h.manager.activateTab({ workspaceId: 'ws-a', sessionId: 'sess-a', tabId: webTabId })
    expect(h.manager.openFileForTab(webTabId, join(scope.sessionDir, 'a%20b.md'))).toBe(true)
    const area = (h.manager.list() as any[]).find((a) => a.sessionId === 'sess-a')
    expect(area.tabs.filter((t: any) => t.kind === 'file-html')).toHaveLength(1)
  })

  it('DEC-05: D3 same-name recovery walks the caller spelling\'s basename (中文 moved file)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    h.manager.setOpenFileSessionDirResolver(() => scope.sessionDir)
    // The file moved from data/ to the session root; the clicked spelling is
    // the DECODED old path (production form).
    const moved = join(scope.sessionDir, 'md_1219_策划.md')
    writeFileSync(moved, '# 策划')
    const gone = join(scope.sessionDir, 'data', 'md_1219_策划.md')
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: gone })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs.find((t) => t.id === result.tabId)!
    expect(tab.file?.state).toBe('recovered')
    expect(tab.title).toBe('md_1219_策划.md')
    expect(tab.url).toBe(realpathSync(moved))
  })

  it('DEC-05: D3 recovery falls back to the rawPath basename when the decoded name finds nothing', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    h.manager.setOpenFileSessionDirResolver(() => scope.sessionDir)
    // The moved file's REAL name contains `%20` text: href `data/a%20b.md` →
    // path `data/a b.md` (missing), rawPath `data/a%20b.md` (missing). The
    // decoded basename matches nothing; the rawPath basename finds the file.
    const moved = join(scope.sessionDir, 'a%20b.md')
    writeFileSync(moved, '# raw')
    const result = h.manager.openFile({
      workspaceId: 'ws-a',
      sessionId: 'sess-a',
      path: join(scope.sessionDir, 'data', 'a b.md'),
      rawPath: join(scope.sessionDir, 'data', 'a%20b.md'),
    })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs.find((t) => t.id === result.tabId)!
    expect(tab.file?.state).toBe('recovered')
    expect(tab.title).toBe('a%20b.md')
    expect(tab.url).toBe(realpathSync(moved))
  })

  it('P1/D3: recovery keys the LITERAL name — it never lands on the decoded-name sibling', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    h.manager.setOpenFileSessionDirResolver(() => scope.sessionDir)
    // href `data/a%2520b.md` → path basename `a%20b.md` (the literal, moved
    // to root), rawPath basename `a%2520b.md`. A decoded-name sibling
    // `a b.md` also exists — the walk must find the literal only.
    const literal = join(scope.sessionDir, 'a%20b.md')
    const sibling = join(scope.sessionDir, 'a b.md')
    writeFileSync(literal, '# literal')
    writeFileSync(sibling, '# sibling')
    const result = h.manager.openFile({
      workspaceId: 'ws-a',
      sessionId: 'sess-a',
      path: join(scope.sessionDir, 'data', 'a%20b.md'),
      rawPath: join(scope.sessionDir, 'data', 'a%2520b.md'),
    })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs.find((t) => t.id === result.tabId)!
    expect(tab.file?.state).toBe('recovered')
    expect(tab.title).toBe('a%20b.md')
    expect(tab.url).toBe(realpathSync(literal))
  })

  it('safety gate: a rawPath that resolves SENSITIVE is refused — 0 tabs, missing broadcast', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    // The rawPath spelling must pass the SAME preview gate — a rawPath that
    // names `.env` may never smuggle a sensitive open past a missing `path`.
    writeFileSync(join(scope.sessionDir, '.env'), 'secret')
    const result = h.manager.openFile({
      workspaceId: 'ws-a',
      sessionId: 'sess-a',
      path: join(scope.sessionDir, 'ghost.md'),
      rawPath: join(scope.sessionDir, '.env'),
    })
    expect(result.status).toBe('fallback')
    if (result.status === 'fallback') expect(result.reason).toBe('missing')
    expect(h.fileFallbacks.at(-1)).toMatchObject({ reason: 'missing' })
    expect(result.area?.tabs ?? []).toHaveLength(0)
  })

  it('safety gate: a rawPath OUTSIDE the preview scope is refused — 0 tabs', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    // The probe MUST exist: resolvePreviewableFilePath checks existsSync
    // BEFORE containment, so a ghost path would come back `missing` and the
    // case would assert nothing. A probe chain keeps it live on every host.
    const outside = process.platform === 'win32'
      ? 'C:\\Windows\\notepad.exe'
      : ['/etc/hosts', '/etc/passwd', '/usr/bin/env'].find((p) => existsSync(p))
    if (!outside) return
    const result = h.manager.openFile({
      workspaceId: 'ws-a',
      sessionId: 'sess-a',
      path: join(scope.sessionDir, 'ghost.md'),
      rawPath: outside,
    })
    expect(result.status).toBe('fallback')
    if (result.status === 'fallback') expect(result.reason).toBe('missing')
    expect(result.area?.tabs ?? []).toHaveLength(0)
  })

  it('safety gate: an encoded sensitive rawPath (%2Eenv) never opens — the gate is not bypassed', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    // The raw spelling hides `.env` behind %2E — still refused (and a file
    // literally named `%2Eenv` would be stat'd as-is by the gate, not decoded
    // into a sensitive name).
    writeFileSync(join(scope.sessionDir, '.env'), 'secret')
    const result = h.manager.openFile({
      workspaceId: 'ws-a',
      sessionId: 'sess-a',
      path: join(scope.sessionDir, 'ghost.md'),
      rawPath: join(scope.sessionDir, '%2Eenv'),
    })
    expect(result.status).toBe('fallback')
    if (result.status === 'fallback') expect(result.reason).toBe('missing')
    expect(result.area?.tabs ?? []).toHaveLength(0)
  })

  it('DEC-02: an encoded RELATIVE path rides relativeToSession through the session-dir join', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    h.manager.setOpenFileSessionDirResolver(() => scope.sessionDir)
    // href `data/a%20b.md` (decode → `data/a b.md`, absent) with the literal
    // `data/a%20b.md` on disk: the rawPath retry joins against the session
    // dir exactly like the decoded spelling.
    const doc = join(scope.sessionDir, 'data', 'a%20b.md')
    mkdirSync(dirname(doc), { recursive: true })
    writeFileSync(doc, '# raw')
    const result = h.manager.openFile({
      workspaceId: 'ws-a',
      sessionId: 'sess-a',
      path: join('data', 'a b.md'),
      rawPath: join('data', 'a%20b.md'),
      relativeToSession: true,
    })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs.find((t) => t.id === result.tabId)!
    expect(tab.title).toBe('a%20b.md')
    expect(tab.url).toBe(realpathSync(doc))
  })

  it('DEC-02: a decoded session-relative 中文 path joins and opens (production spelling)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    h.manager.setOpenFileSessionDirResolver(() => scope.sessionDir)
    const doc = join(scope.sessionDir, 'data', 'md_1219_策划.md')
    mkdirSync(dirname(doc), { recursive: true })
    writeFileSync(doc, '# 策划')
    const result = h.manager.openFile({
      workspaceId: 'ws-a',
      sessionId: 'sess-a',
      path: join('data', 'md_1219_策划.md'),
      relativeToSession: true,
    })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs.find((t) => t.id === result.tabId)!
    expect(tab.title).toBe('md_1219_策划.md')
    expect(tab.url).toBe(realpathSync(doc))
  })

  it('regression: a genuinely absent 中文 file still opens the 「找不到文件」 missing tab', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    h.manager.setOpenFileSessionDirResolver(() => scope.sessionDir)
    const ghost = join(scope.sessionDir, 'data', '不存在的_策划.md')
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: ghost })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs.find((t) => t.id === result.tabId)!
    expect(tab.file?.state).toBe('missing')
    expect(tab.file).toMatchObject({ state: 'missing', requestedPath: ghost })
  })

  it('restore: a deleted literal %XX name with a decoded-name sibling lands MISSING — never recovered to the sibling', async () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    h.manager.setOpenFileSessionDirResolver(() => scope.sessionDir)
    // The literal `%20` name existed and was opened; a decoded-name sibling
    // (`a b.md`) lives in the session dir. After the deletion, ⌘⇧T must NOT
    // "recover" the click onto the sibling — restore passes no rawPath and
    // Main never decodes a second time (review P1), so the D3 walk finds
    // nothing and the missing face is the answer.
    const literal = join(scope.sessionDir, 'a%20b.md')
    writeFileSync(literal, '# raw')
    const sibling = join(scope.sessionDir, 'a b.md')
    writeFileSync(sibling, '# sibling')
    const realLiteral = realpathSync(literal)
    const opened = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: literal })
    if (opened.status !== 'opened') throw new Error('expected open')
    // Keep-alive tab: the REMOVED forward would otherwise delete the emptied
    // area before the ⌘⇧T (see the U8 restore suite above).
    h.manager.openNewTab({ workspaceId: 'ws-a', sessionId: 'sess-a' })
    await h.manager.closeTab({ workspaceId: 'ws-a', sessionId: 'sess-a', tabId: opened.tabId })
    rmSync(literal)

    const restored = h.manager.restoreClosedTab({ workspaceId: 'ws-a', sessionId: 'sess-a' })
    expect(restored).not.toBeNull()
    const missing = restored?.tabs.find((t) => t.file?.state === 'missing')
    expect(missing).toBeDefined()
    expect(missing?.file).toMatchObject({ state: 'missing', requestedPath: realLiteral })
    // No tab shows the sibling.
    const siblingTabs = (restored?.tabs ?? []).filter((t) => t.kind !== 'canvas' && t.url === realpathSync(sibling))
    expect(siblingTabs).toHaveLength(0)
  })
})

describe('POO-265 U8: trusted-click seams (openUrlForTab / openFileForTab)', () => {
  it('openUrlForTab opens a WEB tab in the file tab\'s area and switches to it', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const page = join(scope.sessionDir, 'with-links.html')
    writeFileSync(page, '<html></html>')
    const opened = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: page })
    if (opened.status !== 'opened') throw new Error('expected open')
    expect(h.manager.openUrlForTab(opened.tabId, 'https://example.com/docs')).toBe(true)
    const area = (h.manager.list() as any[]).find((a) => a.sessionId === 'sess-a')
    const webTab = area.tabs.find((t: any) => t.kind === 'web')
    expect(webTab).toBeTruthy()
    expect(area.activeTabId).toBe(webTab.id)
    expect(h.manager.openUrlForTab('no-such-tab', 'https://example.com/')).toBe(false)
  })

  it('openFileForTab reuses the same openFile pipeline (dedup + fallback broadcast)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const page = join(scope.sessionDir, 'origin.html')
    const other = join(scope.sessionDir, 'other.html')
    writeFileSync(page, '<html></html>')
    writeFileSync(other, '<html></html>')
    const opened = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: page })
    if (opened.status !== 'opened') throw new Error('expected open')
    expect(h.manager.openFileForTab(opened.tabId, other)).toBe(true)
    let area = (h.manager.list() as any[]).find((a) => a.sessionId === 'sess-a')
    expect(area.tabs.filter((t: any) => t.kind === 'file-html')).toHaveLength(2)
    // Dedup: same path again → still two tabs.
    h.manager.openFileForTab(opened.tabId, other)
    area = (h.manager.list() as any[]).find((a) => a.sessionId === 'sess-a')
    expect(area.tabs.filter((t: any) => t.kind === 'file-html')).toHaveLength(2)
    // Sensitive target via trusted click → fallback broadcast, no new tab.
    const env = join(scope.sessionDir, '.env.local')
    writeFileSync(env, 'x')
    expect(h.manager.openFileForTab(opened.tabId, env)).toBe(true)
    expect(h.fileFallbacks.at(-1)).toMatchObject({ reason: 'sensitive' })
    expect(h.manager.openFileForTab('no-such-tab', page)).toBe(false)
  })
})
