/**
 * POO-359 — legacy-branch file fallback on the `openFile` chain.
 *
 * A branch created before POO-359 content copying holds only the remapped
 * message references: its `data/` is empty while the ancestor session owns
 * the file. Covered here (right-pane path):
 *  - a missing branch file whose ancestor chain holds it opens as a REAL
 *    tab on the ancestor's file (realpath spelling), not a 「找不到文件」 face;
 *  - missing everywhere still degrades to the missing tab (candidates: none);
 *  - a branch that OWNS the copy keeps opening its own file (precedence);
 *  - a sensitive ancestor candidate (.env) is refused — the read-only
 *    fallback never widens what is authorized.
 *
 * Run per-file (electron main tests mock the global electron module):
 * `bun test ./apps/electron/src/main/__tests__/session-branch-files.test.ts`
 */

import { describe, it, expect, beforeEach, afterAll, mock } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const createdWindows: Array<any & { _opts?: any }> = []
const createdViews: any[] = []
const tempRoots: string[] = []
const sessionStubs = new Map<string, any>()

// Fix 8b fixture: an OUT-of-scope ancestor behind an in-scope symlink — the
// fallback's raw-spelling containment accepts `<tmpRoot>/link-out`, but the
// re-run preview decision must reject the REAL target outside home ∪ temp
// (/Users/Shared on macOS), so the open degrades to the missing tab.
const externalGateRoot = join('/Users/Shared', `poo359-gate-${process.pid}`)
const externalAncestorDir = join(externalGateRoot, 'sessions', 's0')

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
    setUserAgent: mock((_ua: string) => {}),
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
    detach: mock(() => {}),
    sendCommand: mock(async () => ({ nodes: [] })),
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

const { BrowserPaneManager } = await import('../browser-pane-manager')
const { BrowserAreaManager } = await import('../browser-area-manager')
const { resetFileTabRegistryForTests } = await import('../browser-file-protocol')

/**
 * A workspace with a legacy-branch pair: `branch` (the session being viewed)
 * and `parent` (its ancestor via branchFromSessionPath). Both real spellings —
 * the preview containment compares raw dirs (POO-304 U2 复查批二).
 */
function makeBranchWorkspace(): { root: string; branchSessionDir: string; parentSessionDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'poo359-branch-open-'))
  tempRoots.push(root)
  const branchSessionDir = join(root, 'sessions', 'sess-branch')
  const parentSessionDir = join(root, 'sessions', 'sess-parent')
  mkdirSync(join(branchSessionDir, 'data'), { recursive: true })
  mkdirSync(join(parentSessionDir, 'data'), { recursive: true })
  writeFileSync(join(branchSessionDir, 'session.jsonl'), `${JSON.stringify({ id: 'sess-branch', branchFromSessionPath: parentSessionDir })}\n`)
  return { root: realpathSync(root), branchSessionDir: realpathSync(branchSessionDir), parentSessionDir: realpathSync(parentSessionDir) }
}

interface Harness {
  manager: InstanceType<typeof BrowserAreaManager>
}

function createHarness(scope: { sessionDir: string; workspaceDir: string }): Harness {
  const bpm = new BrowserPaneManager()
  bpm.setWindowManager({ getAllWindows: () => [] } as any)
  const manager = new BrowserAreaManager({
    browserPaneManager: bpm,
    listWorkspaces: () => [{ id: 'ws-a' }],
  })
  manager.attach()
  bpm.onStateChange((info) => manager.onInstanceStateChanged(info))
  bpm.onRemoved((id) => manager.onInstanceRemoved(id))
  manager.setOpenFileScopeResolver(() => [scope.sessionDir, scope.workspaceDir])
  manager.setOpenFileSessionDirResolver(() => scope.sessionDir)
  manager.setActiveSession({ workspaceId: 'ws-a', sessionId: 'sess-branch' })
  return { manager }
}

beforeEach(() => {
  createdWindows.length = 0
  createdViews.length = 0
  sessionStubs.clear()
  resetFileTabRegistryForTests()
})

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true })
  // Fix 8b cleanup: the out-of-scope fixture lives outside every temp root.
  if (process.platform !== 'win32') rmSync(externalGateRoot, { recursive: true, force: true })
})

describe('POO-359: openFile legacy-branch fallback', () => {
  it('opens the ancestor file when the branch copy is missing (BRF-05)', () => {
    const scope = makeBranchWorkspace()
    writeFileSync(join(scope.parentSessionDir, 'data/md_1219_策划.md'), '# 祖先的策划')
    const h = createHarness({ sessionDir: scope.branchSessionDir, workspaceDir: scope.root })

    const requested = join(scope.branchSessionDir, 'data/md_1219_策划.md')
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-branch', path: requested })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs.find((t) => t.id === result.tabId)!
    // The tab points at the ANCESTOR's file in realpath spelling — a real
    // file tab, not a missing face. (Viewer tabs pin the display path on url.)
    expect(tab.kind).toBe('file-html')
    expect(tab.url).toBe(realpathSync(join(scope.parentSessionDir, 'data/md_1219_策划.md')))
    expect(tab.file?.state).toBeUndefined()
  })

  it('still opens the missing face when no ancestor holds the file (BRF-05)', () => {
    const scope = makeBranchWorkspace()
    const h = createHarness({ sessionDir: scope.branchSessionDir, workspaceDir: scope.root })

    const requested = join(scope.branchSessionDir, 'data/gone.md')
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-branch', path: requested })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs.find((t) => t.id === result.tabId)!
    expect(tab.file?.state).toBe('missing')
    if (tab.file?.state !== 'missing') return
    expect(tab.file.requestedPath).toBe(requested)
  })

  it('prefers the branch own copy over the ancestor file (BRF-01/07)', () => {
    const scope = makeBranchWorkspace()
    writeFileSync(join(scope.parentSessionDir, 'data/plan.md'), 'ancestor')
    writeFileSync(join(scope.branchSessionDir, 'data/plan.md'), 'branch copy')
    const h = createHarness({ sessionDir: scope.branchSessionDir, workspaceDir: scope.root })

    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-branch', path: join(scope.branchSessionDir, 'data/plan.md') })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs.find((t) => t.id === result.tabId)!
    expect(tab.url).toBe(realpathSync(join(scope.branchSessionDir, 'data/plan.md')))
  })

  it('refuses a sensitive ancestor candidate — the missing face stays (BRF-06)', () => {
    const scope = makeBranchWorkspace()
    writeFileSync(join(scope.parentSessionDir, 'data/.env'), 'SECRET=1')
    const h = createHarness({ sessionDir: scope.branchSessionDir, workspaceDir: scope.root })

    const requested = join(scope.branchSessionDir, 'data/.env')
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-branch', path: requested })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs.find((t) => t.id === result.tabId)!
    expect(tab.file?.state).toBe('missing')
  })

  it('the real-path preview gate rejects a fallback candidate reached through an in-scope symlink — missing face stays (fix 8b)', () => {
    if (process.platform === 'win32') return // /Users/Shared is the POSIX fixture location
    const scope = makeBranchWorkspace()
    // Ancestor OUTSIDE home ∪ temp behind a symlink INSIDE the workspace root:
    // the fallback pre-check passes on the raw spelling, then the re-run
    // preview decision must refuse the candidate's REAL path.
    try {
      mkdirSync(join(externalAncestorDir, 'data'), { recursive: true })
    } catch {
      return // no writable out-of-home location on this machine
    }
    writeFileSync(join(externalAncestorDir, 'session.jsonl'), `${JSON.stringify({ id: 's0' })}\n`)
    writeFileSync(join(externalAncestorDir, 'data/a.md'), 'outside gate')
    const linkOut = join(scope.root, 'link-out')
    symlinkSync(externalAncestorDir, linkOut)
    writeFileSync(join(scope.branchSessionDir, 'session.jsonl'), `${JSON.stringify({ id: 'sess-branch', branchFromSessionPath: linkOut })}\n`)

    const h = createHarness({ sessionDir: scope.branchSessionDir, workspaceDir: scope.root })
    const requested = join(scope.branchSessionDir, 'data/a.md')
    const result = h.manager.openFile({ workspaceId: 'ws-a', sessionId: 'sess-branch', path: requested })
    expect(result.status).toBe('opened')
    if (result.status !== 'opened') return
    const tab = result.area.tabs.find((t) => t.id === result.tabId)!
    // The open degrades to the missing face — no tab ever points at the
    // out-of-scope real file.
    expect(tab.file?.state).toBe('missing')
  })
})
