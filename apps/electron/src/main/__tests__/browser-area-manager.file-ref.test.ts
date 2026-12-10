/**
 * POO-304 (D3 / D4 / D11) — reference tabs, missing-file recovery, dedup
 * keys, recently-closed semantics and the reveal request on
 * `BrowserAreaManager.openFile`:
 *  - the THREE dedup keys: local files by real path, project files by
 *    assetId, fact entries by entryId (a dedup hit with a new title/version
 *    updates IN PLACE and broadcasts);
 *  - unbound reference marker URLs are `polo-ref://…` and NEVER start with
 *    `polo-file://` (the guard `file-tab-menu-items.ts` relies on);
 *  - a ref+path pair BINDS the local copy on the SAME tab;
 *  - a collapsed area EXPANDS when the session is the current conversation;
 *  - `reveal: true` stamps a one-shot `revealRequest` onto the broadcast;
 *  - a missing path: unique same-name candidate → `recovered`; several/none →
 *    a `missing` tab; a `missing` tab never enters recently-closed; a
 *    reference tab re-opens BY REF on ⌘⇧T.
 * Run per-file: `bun test apps/electron/src/main/__tests__/browser-area-manager.file-ref.test.ts`
 */

import { describe, it, expect, beforeEach, afterAll, mock } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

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
  areaRemoved: any[]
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
  const areaRemoved: any[] = []
  const fileFallbacks: any[] = []
  manager.onAreaChanged((area) => areaChanged.push(area))
  manager.onAreaRemoved((payload) => areaRemoved.push(payload))
  manager.onFileFallback((payload) => fileFallbacks.push(payload))
  manager.attach()
  bpm.onStateChange((info) => manager.onInstanceStateChanged(info))
  // Production forwarding (handlers/browser.ts): instance removal reaches the
  // area manager — areas shrink with their tabs and an EMPTIED area is
  // deleted. The no-op stub this fixture used before U2 复查批二 hid that
  // contract (and made the cleanup's mirror-before-destroy order untestable).
  bpm.onRemoved((id) => manager.onInstanceRemoved(id))
  manager.setOpenFileScopeResolver(() => [scope.sessionDir, scope.workspaceDir])
  manager.setOpenFileSessionDirResolver(() => scope.sessionDir)
  // D3/D4 opens expand + switch for the workspace's CURRENT conversation.
  manager.setActiveSession({ workspaceId: 'ws-a', sessionId: 'sess-a' })
  return {
    bpm,
    manager,
    areaChanged,
    areaRemoved,
    fileFallbacks,
    forward(infoId: string) {
      const info = bpm.listInstances().find((i) => i.id === infoId)
      if (info) manager.onInstanceStateChanged(info)
    },
  }
}

function makeTempWorkspace(): { root: string; sessionDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'poo304-file-ref-'))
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

beforeEach(() => {
  createdWindows.length = 0
  createdViews.length = 0
  sessionStubs.clear()
  resetFileTabRegistryForTests()
})

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true })
})

describe('POO-304 D4: the three dedup keys', () => {
  it('local files dedup by REAL path — a different spelling switches to the same tab', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const file = join(scope.sessionDir, 'notes.md')
    writeFileSync(file, 'x')
    const r1 = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: file })
    expect(r1.status).toBe('opened')
    // A spelling that resolves to the SAME real path (`..` walk).
    const detour = join(scope.sessionDir, '..', 'sess-a', 'notes.md')
    const r2 = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: detour })
    expect(r2.status).toBe('opened')
    if (r1.status === 'opened' && r2.status === 'opened') {
      expect(r2.tabId).toBe(r1.tabId)
      expect(r2.area.tabs).toHaveLength(1)
    }
  })

  it('project files dedup by assetId; a hit with a new title updates IN PLACE', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const r1 = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-1', version: 2 }, title: '需求说明.md' })
    expect(r1.status).toBe('opened')
    const r2 = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-1', version: 2 }, title: '需求说明（改）.md' })
    expect(r2.status).toBe('opened')
    if (r1.status === 'opened' && r2.status === 'opened') {
      expect(r2.tabId).toBe(r1.tabId)
      expect(r2.area.tabs).toHaveLength(1)
      expect(r2.area.tabs[0]?.title).toBe('需求说明（改）.md')
      expect(r2.area.tabs[0]?.file).toEqual({ state: 'project', assetId: 'as-1', version: 2, refVersion: null })
    }
    // A DIFFERENT asset is a different tab.
    const r3 = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-2', version: 1 }, title: '其他.md' })
    if (r3.status === 'opened') expect(r3.area.tabs).toHaveLength(2)
  })

  it('a dedup hit does NOT overwrite the tab version with the caller\'s REFERENCED version (review P3)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    // First open creates the tab at the referenced version 5.
    const r1 = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-ver', version: 5 }, title: 'v.md' })
    expect(r1.status).toBe('opened')
    // A later click on an OLDER link (?v=2) must not drag the tab back —
    // title and refVersion update, version stays 5 (binding changes it).
    const r2 = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-ver', version: 2, refVersion: 3 }, title: 'v（改）.md' })
    expect(r2.status).toBe('opened')
    if (r1.status === 'opened' && r2.status === 'opened') {
      expect(r2.tabId).toBe(r1.tabId)
      expect(r2.area.tabs[0]?.title).toBe('v（改）.md')
      expect(r2.area.tabs[0]?.file).toEqual({ state: 'project', assetId: 'as-ver', version: 5, refVersion: 3 })
    }
  })

  it('fact entries dedup by entryId with the entry marker URL', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const r1 = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'fact-entry', id: 'en-1', version: 3 }, title: '排期约定' })
    expect(r1.status).toBe('opened')
    const r2 = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'fact-entry', id: 'en-1' } })
    expect(r2.status).toBe('opened')
    if (r1.status === 'opened' && r2.status === 'opened') {
      expect(r2.tabId).toBe(r1.tabId)
      expect(r2.area.tabs).toHaveLength(1)
      const tab = r2.area.tabs[0]
      expect(tab.file).toEqual({ state: 'entry', entryId: 'en-1', version: 3 })
    }
  })

  it('marker URLs start with polo-ref:// and NEVER with polo-file://', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const project = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as/mark 1', version: null }, title: 'a.md' })
    const entry = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'fact-entry', id: 'en/2' }, title: 'b' })
    expect(project.status).toBe('opened')
    expect(entry.status).toBe('opened')
    if (entry.status === 'opened') {
      const [p, e] = entry.area.tabs
      expect(p?.url.startsWith('polo-file://')).toBe(false)
      expect(p?.url.startsWith('polo-ref://project/')).toBe(true)
      expect(e?.url.startsWith('polo-file://')).toBe(false)
      expect(e?.url.startsWith('polo-ref://entry/')).toBe(true)
    }
  })

  it('a ref+path pair BINDS the local copy on the SAME tab (url becomes the real path)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const local = join(scope.sessionDir, '需求说明.md')
    writeFileSync(local, '# bound')
    const opened = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-9', version: 2, refVersion: 1 }, title: '需求说明.md' })
    expect(opened.status).toBe('opened')
    if (opened.status !== 'opened') return
    const before = opened.area.tabs[0]
    expect(before.url.startsWith('polo-ref://project/')).toBe(true)

    const bound = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-9', version: 2, refVersion: 1 }, title: '需求说明.md', path: local })
    expect(bound.status).toBe('opened')
    if (bound.status !== 'opened') return
    expect(bound.tabId).toBe(opened.tabId)
    const tab = bound.area.tabs[0]
    expect(tab.url).toBe(realpathSync(local))
    expect(tab.url.startsWith('polo-file://')).toBe(false)
    expect(tab.sizeBytes).toBe(statSync(realpathSync(local)).size)
    expect(tab.file).toEqual({ state: 'project', assetId: 'as-9', version: 2, refVersion: 1 })
    // The local file dedup now matches the bound tab too.
    const again = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: local })
    if (again.status === 'opened') expect(again.tabId).toBe(opened.tabId)
  })

  it('清理批 (U3 复查自报): binding a NEW local copy updates file.version to the bound version; a bare dedup hit still does not', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const local = join(scope.sessionDir, '绑定版本.md')
    writeFileSync(local, '# bound v7')
    // The tab is created at the referenced version 2.
    const r1 = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-bindv', version: 2 }, title: '绑定版本.md' })
    expect(r1.status).toBe('opened')
    // A dedup hit with a NEWER referenced version but NO path: review P3 —
    // `version` stays the tab's own; only `refVersion` rides.
    const hit = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-bindv', version: 7, refVersion: 3 }, title: '绑定版本.md' })
    expect(hit.status).toBe('opened')
    if (hit.status !== 'opened' || r1.status !== 'opened') return
    expect(hit.tabId).toBe(r1.tabId)
    expect(hit.area.tabs[0]?.file).toEqual({ state: 'project', assetId: 'as-bindv', version: 2, refVersion: 3 })
    // The SAME open WITH the path binds the local copy — and `version`
    // re-points at THIS binding's current version (7), so the address bar's
    // version chip follows the content the tab now actually shows.
    const bound = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-bindv', version: 7, refVersion: 3 }, title: '绑定版本.md', path: local })
    expect(bound.status).toBe('opened')
    if (bound.status !== 'opened') return
    expect(bound.tabId).toBe(r1.tabId)
    expect(bound.area.tabs[0]?.url).toBe(realpathSync(local))
    expect(bound.area.tabs[0]?.file).toEqual({ state: 'project', assetId: 'as-bindv', version: 7, refVersion: 3 })
    // P2 review (同路径重绑): a repeat open WITH the path is the binding
    // flow too — the bound copy may have been replaced IN PLACE at the
    // registered path, so the binding's version is ADOPTED (9). The former
    // expectation (7 stays) pinned the stale-chip behavior the review
    // flagged; only a NO-path dedup hit still overwrites nothing.
    const repeat = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-bindv', version: 9 }, title: '绑定版本.md', path: local })
    if (repeat.status !== 'opened') return
    expect(repeat.tabId).toBe(r1.tabId)
    expect(repeat.area.tabs[0]?.file).toEqual({ state: 'project', assetId: 'as-bindv', version: 9, refVersion: 3 })
  })

  it('P0 review cross-layer (middle link): a link-path ref with scope ids creates the tab WITH them — the hook can scope its fetch', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    // The payload `createChatReferenceOpener` produces (its tests pin it);
    // Main must copy the scope + referenced version into the tab mirror
    // verbatim — before the fix the fields rode the wire but died here.
    const opened = h.manager.openFile({
      workspaceId: 'ws-a',
      sessionId: 'sess-a',
      ref: { type: 'project-file', id: 'as-link', version: 1, refVersion: 1, productSpaceId: 'ps-1', projectId: 'pj-1' },
      title: '链接引用.md',
    })
    expect(opened.status).toBe('opened')
    if (opened.status !== 'opened') return
    expect(opened.area.tabs[0]?.file).toEqual({
      state: 'project',
      assetId: 'as-link',
      productSpaceId: 'ps-1',
      projectId: 'pj-1',
      version: 1,
      refVersion: 1,
    })
    // An entry ref carries the scope the same way.
    const entry = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'fact-entry', id: 'en-link', productSpaceId: 'ps-1', projectId: 'pj-1' }, title: '条目' })
    expect(entry.status).toBe('opened')
    if (entry.status !== 'opened') return
    expect(entry.area.tabs[1]?.file).toEqual({ state: 'entry', entryId: 'en-link', productSpaceId: 'ps-1', projectId: 'pj-1', version: null })
  })

  it('P2 review (同路径重绑): a repeat open refreshes sizeBytes — a new version grown past the 100 MB render gate reaches the tab mirror', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const local = join(scope.sessionDir, '变大.md')
    writeFileSync(local, 'small')
    const r1 = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-grow', version: 2 }, title: '变大.md', path: local })
    expect(r1.status).toBe('opened')
    if (r1.status !== 'opened') return
    expect(r1.area.tabs[0]?.sizeBytes).toBe(5)

    // The new version overwrites the SAME registered path with bytes over
    // the render gate; the next WITH-path open must stat it again — the
    // FileTabContent 100 MB gate reads exactly this mirror field.
    writeFileSync(local, Buffer.alloc(100_000_001, 0x61))
    const r2 = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-grow', version: 3 }, title: '变大.md', path: local })
    expect(r2.status).toBe('opened')
    if (r2.status !== 'opened') return
    expect(r2.tabId).toBe(r1.tabId)
    expect(r2.area.tabs[0]?.sizeBytes).toBe(100_000_001)
    expect(r2.area.tabs[0]?.file).toEqual({ state: 'project', assetId: 'as-grow', version: 3, refVersion: null })
  })

  it('P3 review (窄竞态): a binding call whose tabId is already gone answers tab-gone — the tab is never re-created', async () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const local = join(scope.sessionDir, '竞态.md')
    writeFileSync(local, '# race')
    const opened = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-race', version: 2 }, title: '竞态.md' })
    expect(opened.status).toBe('opened')
    if (opened.status !== 'opened') return
    // Main closed the tab while the renderer's download was still running.
    const closedId = opened.tabId
    await h.manager.closeTab({ workspaceId: 'ws-a', sessionId: 'sess-a', tabId: closedId })

    // The download completes AFTER the close: the binding call carries the
    // dead tabId and must NOT create a fresh tab for the same ref id.
    const rebinding = h.manager.openFile({
      workspaceId: 'ws-a',
      sessionId: 'sess-a',
      ref: { type: 'project-file', id: 'as-race', version: 2 },
      title: '竞态.md',
      path: local,
      tabId: closedId,
    })
    expect(rebinding.status).toBe('tab-gone')
    if (rebinding.status === 'tab-gone') {
      expect(rebinding.area.tabs.some((t) => t.file?.state === 'project' && t.file.assetId === 'as-race')).toBe(false)
    }

    // Sanity: the same open WITHOUT the dead tabId still creates the tab.
    const normal = h.manager.openFile({
      workspaceId: 'ws-a',
      sessionId: 'sess-a',
      ref: { type: 'project-file', id: 'as-race', version: 2 },
      title: '竞态.md',
      path: local,
    })
    expect(normal.status).toBe('opened')
  })

  it('a local file tab records sizeBytes from statSync', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const file = join(scope.sessionDir, 'sized.md')
    writeFileSync(file, '12345')
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: file })
    expect(result.status).toBe('opened')
    if (result.status === 'opened') {
      expect(result.area.tabs[0]?.sizeBytes).toBe(5)
    }
  })
})

describe('POO-304 D4/D11: expand on collapsed, revealRequest, ⌘⇧T', () => {
  it('opening a reference into a COLLAPSED current-session area expands and switches (FP-19)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    // The area must exist before it can collapse — open one tab, collapse.
    const first = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-c0', version: 1 }, title: 'c0.md' })
    expect(first.status).toBe('opened')
    h.manager.setCollapsed({ workspaceId: 'ws-a', sessionId: 'sess-a', collapsed: true })
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-c', version: 1 }, title: 'c.md' })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    expect(result.area.collapsed).toBe(false)
    expect(result.area.activeTabId).toBe(result.tabId)
  })

  it('reveal: true stamps a one-shot revealRequest onto the broadcast (D11)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const r1 = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-r', version: 1 }, title: 'r.md', reveal: true })
    expect(r1.status).toBe('opened')
    const first = h.areaChanged.at(-1)
    expect(first?.revealRequest).toEqual({ kind: 'asset', id: 'as-r', nonce: expect.any(Number) })
    const firstNonce = first?.revealRequest?.nonce
    // A SECOND reveal re-fires: a fresh nonce replaces the old request.
    h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-r', version: 1 }, title: 'r.md', reveal: true })
    const second = h.areaChanged.at(-1)
    expect(second?.revealRequest?.nonce).not.toBe(firstNonce)
    expect(second?.revealRequest).toEqual({ kind: 'asset', id: 'as-r', nonce: expect.any(Number) })
    // An entry reveal carries kind 'entry'.
    const r3 = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'fact-entry', id: 'en-r' }, title: 'e', reveal: true })
    expect(r3.status).toBe('opened')
    expect(h.areaChanged.at(-1)?.revealRequest).toEqual({ kind: 'entry', id: 'en-r', nonce: expect.any(Number) })
  })

  it('the revealRequest leaves the area after its broadcast — later ordinary broadcasts never replay it (review P1-2)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const r1 = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-1shot', version: 1 }, title: 'one.md', reveal: true })
    expect(r1.status).toBe('opened')
    const revealBroadcast = h.areaChanged.at(-1)
    expect(revealBroadcast?.revealRequest).toEqual({ kind: 'asset', id: 'as-1shot', nonce: expect.any(Number) })

    // An ORDINARY follow-up change broadcasts WITHOUT the request — the field
    // left the area (and the lastBroadcast snapshot) with the reveal broadcast.
    h.manager.setCollapsed({ workspaceId: 'ws-a', sessionId: 'sess-a', collapsed: true })
    const ordinary = h.areaChanged.at(-1)
    expect(ordinary?.collapsed).toBe(true)
    expect(ordinary?.revealRequest).toBeUndefined()

    // A no-op repeat (state identical to the post-strip snapshot) stays
    // silent — the snapshot sync means no second broadcast can sneak the
    // request back in.
    const broadcastsBefore = h.areaChanged.length
    h.manager.setCollapsed({ workspaceId: 'ws-a', sessionId: 'sess-a', collapsed: true })
    expect(h.areaChanged).toHaveLength(broadcastsBefore)
    // And a subsequent REAL change still broadcasts (no revealRequest on it).
    h.manager.setCollapsed({ workspaceId: 'ws-a', sessionId: 'sess-a', collapsed: false })
    expect(h.areaChanged.at(-1)?.revealRequest).toBeUndefined()
    expect(h.areaChanged.length).toBe(broadcastsBefore + 1)
  })

  it('a reference tab closes into recently-closed WITH its ref and restores BY REF', async () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    // A second tab keeps the area alive across the close (an emptied area is
    // deleted and would return null).
    const anchor = h.manager.openNewTab({ workspaceId: 'ws-a', sessionId: 'sess-a' })
    const opened = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', ref: { type: 'project-file', id: 'as-t', version: 4 }, title: 't.md' })
    expect(opened.status).toBe('opened')
    if (opened.status !== 'opened') return
    const closed = await h.manager.closeTab({ workspaceId: 'ws-a', sessionId: 'sess-a', tabId: opened.tabId })
    expect(closed?.recentlyClosed[0]?.ref).toEqual({ type: 'project-file', id: 'as-t', version: 4 })
    expect(closed?.tabs.some((t) => t.id === anchor.activeTabId)).toBe(true)

    const restored = h.manager.restoreClosedTab({ workspaceId: 'ws-a', sessionId: 'sess-a' })
    const tab = restored?.tabs.find((t) => t.file?.state === 'project' && t.file.assetId === 'as-t')
    expect(tab).toBeDefined()
    expect(tab?.url.startsWith('polo-ref://project/')).toBe(true)
    expect(tab?.url.startsWith('polo-file://')).toBe(false)
    expect(tab?.title).toBe('t.md')
  })
})

describe('POO-304 D3: missing paths and the same-name lookup', () => {
  it('a unique same-name candidate opens as a recovered tab (clicked path recorded)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    mkdirSync(join(scope.sessionDir, 'backup'), { recursive: true })
    const found = join(scope.sessionDir, 'backup', '真报告.md')
    writeFileSync(found, 'found')
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: join(scope.sessionDir, '真报告.md') })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs[0]
    expect(tab.file).toEqual({ state: 'recovered', requestedPath: join(scope.sessionDir, '真报告.md') })
    expect(tab.url).toBe(realpathSync(found))
    expect(tab.title).toBe('真报告.md')
  })

  it('multiple candidates open ONE missing tab carrying all of them + the session dir', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    writeFileSync(join(scope.sessionDir, '需求.md'), '1')
    mkdirSync(join(scope.sessionDir, 'v2'), { recursive: true })
    writeFileSync(join(scope.sessionDir, 'v2', '需求.md'), '2')
    // The clicked path does not exist, but its BASE NAME matches two files
    // inside the session dir (one at the root, one in a subfolder).
    const clicked = join(scope.sessionDir, 'v3', '需求.md')
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: clicked })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    expect(result.area.tabs).toHaveLength(1)
    const tab = result.area.tabs[0]
    expect(tab.file?.state).toBe('missing')
    if (tab.file?.state !== 'missing') return
    expect(tab.file.requestedPath).toBe(clicked)
    expect(tab.file.sessionDir).toBe(scope.sessionDir)
    expect(tab.file.candidates.map((c) => c.dir).sort()).toEqual(['', 'v2'])
    // A repeated click switches to the SAME missing tab (never a second one).
    const again = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: clicked })
    if (again.status === 'opened') {
      expect(again.tabId).toBe(result.tabId)
      expect(again.area.tabs).toHaveLength(1)
    }
  })

  it('the file appearing later: the next click opens the REAL content and RETIRES the missing tab (review P1-1)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const clicked = join(scope.sessionDir, 'later.md')
    const first = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: clicked })
    expect(first.status).toBe('opened')
    if (first.status !== 'opened') return
    const missingId = first.tabId
    const missingTab = first.area.tabs.find((t) => t.id === missingId)
    // The missing face is on the wire; the no-`path` mirror identity is pinned
    // behaviorally below (the next open creates a NEW tab instead of
    // switching to this one).
    expect(missingTab?.file?.state).toBe('missing')

    // The file appears; the next click opens a REAL content tab.
    writeFileSync(clicked, 'real content')
    const second = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: clicked })
    expect(second.status).toBe('opened')
    if (second.status !== 'opened') return
    expect(second.tabId).not.toBe(missingId)
    const realTab = second.area.tabs.find((t) => t.id === second.tabId)
    expect(realTab?.url).toBe(realpathSync(clicked))
    expect(realTab?.file).toBeUndefined()
    // The stale missing tab is GONE (not a 「找不到文件」 + content pair).
    expect(second.area.tabs).toHaveLength(1)
    expect(second.area.tabs.some((t) => t.file?.state === 'missing')).toBe(false)
  })

  it('the stale-missing cleanup keys on the RESOLVED file — a different spelling of the same path retires the tab too (review P1-1, U2 复查批二)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    // A HOME file reached by BOTH spellings (home is inside the preview
    // scope; the file starts missing). The probe lives under the REAL home
    // spelling (a symlinked-home host would otherwise hand back a realpath
    // the requested spelling never named) and NEVER enters tempRoots —
    // afterAll rmSync's that list.
    const homeFile = join(realHome(), `poo304-test-u2-spell-${Date.now()}.md`)
    tempRoots.push(homeFile)
    // The `~/` spelling of the same location (what resolvePreviewableFilePath
    // expands against homedir()).
    const tilde = `~/${homeFile.slice(realHome().length + 1)}`
    const first = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: tilde })
    expect(first.status).toBe('opened')
    if (first.status !== 'opened') return
    const missingId = first.tabId
    expect(first.area.tabs.find((t) => t.id === missingId)?.file?.state).toBe('missing')

    // The file appears; the click comes in under the ABSOLUTE spelling — a
    // different requested spelling, but the RESOLVED file is the same one the
    // missing tab was opened for, so the stale tab is retired anyway (U2
    // 复查批二: the cleanup keys on the file, not the spelling).
    writeFileSync(homeFile, 'real content')
    const absolute = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: homeFile })
    expect(absolute.status).toBe('opened')
    if (absolute.status !== 'opened') return
    expect(absolute.tabId).not.toBe(missingId)
    expect(absolute.area.tabs).toHaveLength(1)
    expect(absolute.area.tabs.some((t) => t.id === missingId)).toBe(false)
    expect(absolute.area.tabs[0]?.file?.state).toBeUndefined()
    expect(absolute.area.tabs[0]?.url).toBe(realpathSync(homeFile))

    // The SAME tilde spelling again: dedups onto the existing real tab.
    const again = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: tilde })
    expect(again.status).toBe('opened')
    if (again.status !== 'opened') return
    expect(again.tabId).toBe(absolute.tabId)
    expect(again.area.tabs).toHaveLength(1)
  })

  it('a RESOLVED ⌘⇧T restore retires the stale missing tab for the same path (review P1-1)', async () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const local = join(scope.sessionDir, 'comeback.md')
    writeFileSync(local, 'x')
    const opened = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: local })
    expect(opened.status).toBe('opened')
    if (opened.status !== 'opened') return
    // A keep-alive tab: under the production REMOVED forward the close would
    // otherwise empty (and delete) the area — the ⌘⇧T would throw "No browser
    // area" instead of exercising the restore.
    const anchor = h.manager.openNewTab({ workspaceId: 'ws-a', sessionId: 'sess-a' })
    const closed = await h.manager.closeTab({ workspaceId: 'ws-a', sessionId: 'sess-a', tabId: opened.tabId })
    expect(closed?.recentlyClosed).toHaveLength(1)

    // The file disappears; openFile records the missing face.
    rmSync(local, { force: true })
    const missingOpen = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: local })
    expect(missingOpen.status).toBe('opened')
    if (missingOpen.status !== 'opened') return
    expect(missingOpen.area.tabs.some((t) => t.file?.state === 'missing')).toBe(true)

    // The file returns; the restore RESOLVES, so the stale missing tab is
    // retired and the restored content tab joins the anchor.
    writeFileSync(local, 'back')
    const restored = h.manager.restoreClosedTab({ workspaceId: 'ws-a', sessionId: 'sess-a' })
    expect(restored).not.toBeNull()
    expect(restored?.tabs.some((t) => t.file?.state === 'missing')).toBe(false)
    expect(restored?.tabs.find((t) => t.url === realpathSync(local))).toBeDefined()
    expect(restored?.tabs.some((t) => t.id === anchor.activeTabId)).toBe(true)
  })

  it('the stale-missing cleanup with the missing tab as the ONLY tab keeps the area alive (mirror removed before destroy, U2 复查批二)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    const clicked = join(scope.sessionDir, 'only-tab.md')
    const first = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: clicked })
    expect(first.status).toBe('opened')
    if (first.status !== 'opened') return
    expect(first.area.tabs).toHaveLength(1)

    // The file appears; the next click retires the missing tab and opens the
    // real one. The cleanup MUST remove the mirror entry BEFORE destroying
    // the backing instance: the harness forwards BPM REMOVED like production
    // (handlers/browser.ts), so a destroy-first order would find the still
    // mirrored tab, empty the area and DELETE it mid-open — the new tab would
    // land in a detached area and the area would vanish from list().
    writeFileSync(clicked, 'real content')
    const second = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: clicked })
    expect(second.status).toBe('opened')
    if (second.status !== 'opened') return
    // The area was NEVER deleted mid-open (a destroy-first order would fire
    // the area-removed event before the new tab exists; a state-adoption
    // lookalike would then paper over list()).
    expect(h.areaRemoved).toEqual([])
    const live = (h.manager.list() as any[]).find((a) => a.sessionId === 'sess-a')
    expect(live).toBeDefined()
    expect(live.tabs).toHaveLength(1)
    expect(live.tabs[0].id).toBe(second.tabId)
    expect(live.tabs[0].file?.state).toBeUndefined()
    expect(live.tabs[0].url).toBe(realpathSync(clicked))
    expect(live.tabs.some((t: any) => t.file?.state === 'missing')).toBe(false)
  })

  it('no candidates → a missing tab with an empty list; sensitive-looking content stays filtered', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    // A same-named SENSITIVE file is NOT offered as a candidate.
    writeFileSync(join(scope.sessionDir, '.env'), 'SECRET=1')
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: join(scope.sessionDir, 'missing.env') })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs[0]
    expect(tab.file?.state).toBe('missing')
    if (tab.file?.state === 'missing') {
      expect(tab.file.candidates).toEqual([])
      expect(tab.file.sessionDir).toBe(scope.sessionDir)
    }
  })

  it('a missing tab never enters recently-closed; local tabs still do', async () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    // A second tab keeps the area alive across the closes.
    h.manager.openNewTab({ workspaceId: 'ws-a', sessionId: 'sess-a' })
    const clicked = join(scope.sessionDir, 'gone.md')
    const missingOpen = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: clicked })
    expect(missingOpen.status).toBe('opened')
    if (missingOpen.status !== 'opened') return
    const afterMissing = await h.manager.closeTab({ workspaceId: 'ws-a', sessionId: 'sess-a', tabId: missingOpen.tabId })
    expect(afterMissing?.recentlyClosed ?? []).toHaveLength(0)

    const local = join(scope.sessionDir, 'real.md')
    writeFileSync(local, 'x')
    const localOpen = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: local })
    if (localOpen.status === 'opened') {
      const afterLocal = await h.manager.closeTab({ workspaceId: 'ws-a', sessionId: 'sess-a', tabId: localOpen.tabId })
      expect(afterLocal?.recentlyClosed).toHaveLength(1)
      expect(afterLocal?.recentlyClosed[0]?.path).toBe(realpathSync(local))
    }
  })

  it('a missing lookup without a session dir falls back (D3 does not apply)', () => {
    const scope = makeTempWorkspace()
    const h = createHarness({ sessionDir: scope.sessionDir, workspaceDir: scope.root })
    // Drop the session-dir resolver: a missing path has no lookup.
    h.manager.setOpenFileSessionDirResolver(() => null)
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-a', path: join(scope.sessionDir, 'nope.md') })
    expect(result.status).toBe('fallback')
    if (result.status === 'fallback') expect(result.reason).toBe('missing')
    expect(h.fileFallbacks).toHaveLength(1)
    expect(result.area?.tabs ?? []).toHaveLength(0)
  })
})
