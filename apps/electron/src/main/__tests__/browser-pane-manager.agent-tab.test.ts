/**
 * POO-265 U1b — agent tab resolution and user-tab isolation.
 *
 * Decision B (plan.md「B. 主进程状态模型与助手隔离」) coverage:
 *  - B「createForSession 解析顺序」: bound agent area tab → unbound agent area
 *    tab (rebind = cross-turn reuse) → LEGACY bound / allowReuseManual (only
 *    role-less legacy instances) → create agent area tab when the session
 *    already lives in the area flow. Never returns a user tab.
 *  - B「用户标签页归属 (A)」: role:'user', boundSessionId=null, ownerType=
 *    'manual' — invisible to `listInstancesForOwner`, refused by
 *    `requireOwnedInstance`, never hit by `setAgentControl` /
 *    `clearAgentControl` (they walk `boundSessionId`).
 *  - B「会话 → 区域索引」: registration at `createAreaTab` (remote owner-key
 *    prefixes stripped), compound `(workspaceId, sessionId)` key — a session
 *    id shared by two workspaces only tears down its own area via
 *    `onSessionDestroyed(workspaceId, sessionId)`; `onAllDestroyed` fires on
 *    the logout path; `onRemoved` still fires per instance.
 *  - B/C「role 落到协议」: `toInfo` emits the shared-DTO `role` / `kind` /
 *    `hostMode: 'parked'` / `activeInArea` fields; legacy instances carry no
 *    role.
 *
 * The Electron harness mirrors `browser-pane-manager.area-tabs.test.ts`
 * (r4 o-4 timing included); `clearStorageData` is added for the logout path.
 *
 * U1b r1 review fixes are pinned in the dedicated describes at the bottom:
 * area workspace bookkeeping via `setAreaTabWorkspace` (review #1: step-1
 * adoption, bindSession delegation/refusal, setAgentControl backfill), the
 * owner-key-normalized area key (review #3), step-2 workspace preservation
 * (review #4), the byte-identical not-found reply for user tabs (review #5),
 * and `areaCompatibility` tiers plus the session-destroyed scoping
 * (review #2: the callback keeps the 「bound tabs, else the index」 sources —
 * the follow-up main-session ruling rejected a cross-workspace union, which
 * would tear down another workspace's same-id area on an id collision).
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test'

const createdWindows: Array<any & { _opts?: any }> = []
const createdViews: any[] = []
const mockIpcMainHandle = mock(() => {})
const dialogShowMessageBox = mock(async (..._args: unknown[]) => ({ response: 1 }))
const mockShellOpenExternal = mock(async () => {})
// The manager subscribes to app window-lifecycle events — the mock needs a
// minimal emitter so tests can simulate `browser-window-created`.
const appListeners: Record<string, Function[]> = {}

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
  // Views still attached at destroy time die with the window (webContents →
  // undefined on the next tick); detached views survive (area-tabs r1 M-4,
  // r4 o-4 timing).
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

function createMockWindowManager(initial: any[] = []) {
  const managed: Array<{ window: any; workspaceId: string; aux?: boolean }> = []
  const wm = {
    managed,
    add(win: any, workspaceId = 'ws-a', aux = false): void {
      managed.push({ window: win, workspaceId, ...(aux ? { aux: true } : {}) })
    },
    getAllWindows: mock(() => managed.filter((m) => !m.window.isDestroyed())),
    getFocusedWindow: mock(() => null),
    getWorkspaceForWindow: mock((_wcId: number) => 'ws-a'),
    getWindowByWorkspace: mock((_workspaceId: string) => undefined),
  }
  for (const win of initial) wm.add(win)
  return wm
}

mock.module('electron', () => ({
  dialog: { showMessageBox: dialogShowMessageBox },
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
    constructor(_opts?: any) {
      const view = createMockBrowserView()
      createdViews.push(view)
      Object.assign(this, view)
    }
  },
  ipcMain: { handle: mockIpcMainHandle, on: mock(() => {}), removeListener: mock(() => {}) },
  Menu: { buildFromTemplate: mock(() => ({ popup: mock(() => {}) })) },
  nativeTheme: { shouldUseDarkColors: false },
  shell: { openExternal: mockShellOpenExternal },
  webContents: { fromId: mock(() => undefined) },
  session: {
    fromPartition: mock(() => ({
      setPermissionCheckHandler: mock(() => {}),
      setPermissionRequestHandler: mock(() => {}),
      clearStorageData: mock(async () => {}),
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
// U1b r2 end-to-end coverage imports the REAL U2 area manager — the
// subscriber whose `resolveAreaIds` normalization is what teardown
// correctness rests on for remotely-run sessions (bottom describes).
const { BrowserAreaManager } = await import('../browser-area-manager')

function createAgentTab(manager: InstanceType<typeof BrowserPaneManager>, opts?: { workspaceId?: string | null; ownerSessionId?: string | null; kind?: 'web' | 'file-html'; role?: 'agent' | 'user' }): string {
  return manager.createAreaTab({
    role: opts?.role ?? 'agent',
    workspaceId: opts?.workspaceId ?? 'ws-a',
    ownerSessionId: opts?.ownerSessionId ?? 'sess-a',
    kind: opts?.kind ?? 'web',
  })
}

describe('POO-265 U1b: decision B — createForSession resolution order', () => {
  let manager: InstanceType<typeof BrowserPaneManager>

  beforeEach(() => {
    createdWindows.length = 0
    createdViews.length = 0
    for (const key of Object.keys(appListeners)) delete appListeners[key]
    manager = new BrowserPaneManager()
  })

  it('U1b-B3 cross-turn reuse: two rounds of createForSession return the same instance id', () => {
    const first = manager.createForSession('sess-a', { workspaceId: 'ws-a' })
    const second = manager.createForSession('sess-a', { workspaceId: 'ws-a' })
    expect(second).toBe(first)
    expect(manager.listInstances()).toHaveLength(1)
  })

  it('U1b-B3 cross-turn reuse: an unbound agent area tab of the area is REBOUND, not recreated', () => {
    // U2-era shape: the area flow created the session's agent tab, the turn
    // ended and unbound it (ownerType=manual, ownerSessionId retained).
    const tabId = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    manager.bindAreaTab(tabId, 'sess-a', { workspaceId: 'ws-a' })
    manager.unbindAllForSession('sess-a')

    const resolved = manager.createForSession('sess-a', { workspaceId: 'ws-a' })
    expect(resolved).toBe(tabId)
    const instance = (manager as any).instances.get(tabId)
    expect(instance.boundSessionId).toBe('sess-a')
    expect(instance.ownerType).toBe('session')
    expect(manager.listInstances()).toHaveLength(1)
  })

  it('U1b-B3 legacy instances are reusable only while they carry no role', () => {
    // A USER tab in the caller's workspace must never be adopted — not via
    // allowReuseManual (role filter), not via the area steps (role gate).
    const userTab = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a', role: 'user' })
    const legacy = manager.createInstance('legacy-1', { workspaceId: 'ws-a' })

    const resolved = manager.createForSession('sess-a', { workspaceId: 'ws-a', allowReuseManual: true })
    expect(resolved).toBe(legacy)
    expect((manager as any).instances.get(userTab).boundSessionId).toBeNull()
    expect((manager as any).instances.get(userTab).ownerType).toBe('manual')
    expect((manager as any).instances.get(legacy).boundSessionId).toBe('sess-a')
  })

  it('U1b-B3 an agent area tab of ANOTHER session is never adopted (allowReuseManual)', () => {
    const agentTab = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    manager.bindAreaTab(agentTab, 'sess-a', { workspaceId: 'ws-a' })
    manager.unbindAllForSession('sess-a')

    const resolved = manager.createForSession('sess-b', { workspaceId: 'ws-a', allowReuseManual: true })
    expect(resolved).not.toBe(agentTab)
    expect((manager as any).instances.get(agentTab).boundSessionId).toBeNull()
    expect(manager.listInstances()).toHaveLength(2)
  })

  it('U1b-B3 step 4: once the session lives in the area flow, a missing agent tab is created as an agent area tab', () => {
    // The user opened the session's pane first (a USER tab registered the
    // area) — the next browser_tool create must produce an agent AREA TAB.
    createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a', role: 'user' })
    const resolved = manager.createForSession('sess-a', { workspaceId: 'ws-a' })
    const instance = (manager as any).instances.get(resolved)
    expect(instance).toBeTruthy()
    expect(instance.role).toBe('agent')
    expect(instance.kind).toBe('web')
    expect(instance.window).toBeNull()
    expect(instance.hostMode).toBe('parked')
    expect(instance.boundSessionId).toBe('sess-a')
    expect(instance.areaKey).toBe('ws-a:sess-a')
    // The user tab was not touched.
    expect(manager.listInstances()).toHaveLength(2)
  })

  // POO-265 U2 (main-session ruling on U1b deviation 1): the transitional
  // `sessionHasAreaContext` gate is REMOVED — step 4 creates the assistant
  // tab as an agent AREA tab unconditionally (Plan decision B「新建助手标签
  // 页」). The U1b-era assertion「sessions without any area tab still create
  // legacy popup instances」described the gate, not the target behavior, so
  // it is inverted here rather than relaxed: the new assertion is STRICTER
  // about the tab shape (role=agent, no window, parked) and drops the legacy
  // popup outcome entirely.
  it('U2 step 4 (gate removed): a session without any area tab now also creates its assistant tab as an agent area tab', () => {
    const resolved = manager.createForSession('sess-a', { workspaceId: 'ws-a' })
    const instance = (manager as any).instances.get(resolved)
    expect(instance.role).toBe('agent')
    expect(instance.kind).toBe('web')
    expect(instance.window).toBeNull()
    expect(instance.hostMode).toBe('parked')
    expect(instance.boundSessionId).toBe('sess-a')
    expect(instance.ownerType).toBe('session')
    expect(instance.areaKey).toBe('ws-a:sess-a')
  })

  it('U1b-B3 legacy bound instance wins at step 3 even when agent tabs exist for other sessions', () => {
    const other = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-other' })
    manager.bindAreaTab(other, 'sess-other', { workspaceId: 'ws-a' })
    const legacy = manager.createInstance('legacy-bound', { workspaceId: 'ws-a' })
    manager.bindSession(legacy, 'sess-a')

    const resolved = manager.createForSession('sess-a', { workspaceId: 'ws-a' })
    expect(resolved).toBe(legacy)
  })
})

describe('POO-265 U1b: decision B — user tabs invisible & non-drivable', () => {
  let manager: InstanceType<typeof BrowserPaneManager>

  beforeEach(() => {
    createdWindows.length = 0
    createdViews.length = 0
    for (const key of Object.keys(appListeners)) delete appListeners[key]
    manager = new BrowserPaneManager()
  })

  it('U1b-B2 user tab ownership shape: role=user, boundSessionId=null, ownerType=manual, ownerSessionId=<session>', () => {
    const id = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a', role: 'user' })
    const instance = (manager as any).instances.get(id)
    expect(instance.role).toBe('user')
    expect(instance.boundSessionId).toBeNull()
    expect(instance.ownerType).toBe('manual')
    expect(instance.ownerSessionId).toBe('sess-a')
    const info = manager.listInstances().find((i) => i.id === id)!
    expect(info.boundSessionId).toBeNull()
    expect(info.ownerType).toBe('manual')
  })

  it('U1b-B2 the capability listInstances never contains user tabs (even the owner session misses them)', async () => {
    // ownerSessionId matches the capability owner key exactly — only the
    // role guard keeps the tab out of the list.
    createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'remote:R:s', role: 'user' })
    const agentTab = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'remote:R:s', role: 'agent' })
    manager.bindAreaTab(agentTab, 'remote:R:s', { workspaceId: 'ws-a' })

    const infos = await (manager as any).dispatchCapability({ v: 1, workspaceId: 'R', sessionId: 's', method: 'listInstances', args: [] })
    expect(infos.map((i: any) => i.id)).toEqual([agentTab])
    expect(infos[0].role).toBe('agent')
  })

  it('U1b-B2 requireOwnedInstance refuses user tabs with the coded not-owned error (no new protocol)', async () => {
    const userTab = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'remote:R:s', role: 'user' })

    let caught: any = null
    try {
      await (manager as any).dispatchCapability({ v: 1, workspaceId: 'R', sessionId: 's', method: 'getInstance', args: [userTab] })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeTruthy()
    expect(caught.code).toBe('BROWSER_INSTANCE_NOT_OWNED')

    // Same refusal for a driving command (hide), same code.
    let caughtHide: any = null
    try {
      await (manager as any).dispatchCapability({ v: 1, workspaceId: 'R', sessionId: 's', method: 'hide', args: [userTab] })
    } catch (error) {
      caughtHide = error
    }
    expect(caughtHide?.code).toBe('BROWSER_INSTANCE_NOT_OWNED')
    expect((manager as any).instances.get(userTab)).toBeTruthy()
  })

  it('U1b-B2 setAgentControl / clearAgentControl never hit a user tab (they walk boundSessionId)', () => {
    const userTab = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a', role: 'user' })
    // A bound agent tab proves the overlay path itself still works.
    const agentTab = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a', role: 'agent' })
    manager.bindAreaTab(agentTab, 'sess-a', { workspaceId: 'ws-a' })

    manager.setAgentControl('sess-a', { displayName: 'Browser' })
    expect((manager as any).instances.get(agentTab).agentControl?.active).toBe(true)
    expect((manager as any).instances.get(userTab).agentControl).toBeNull()
    expect(manager.listInstances().find((i) => i.id === userTab)?.agentControlActive).toBe(false)

    manager.clearAgentControl('sess-a')
    expect((manager as any).instances.get(agentTab).agentControl).toBeNull()
    expect((manager as any).instances.get(userTab).agentControl).toBeNull()
  })
})

describe('POO-265 U1b: decision B — session→area index & teardown callbacks', () => {
  let manager: InstanceType<typeof BrowserPaneManager>

  beforeEach(() => {
    createdWindows.length = 0
    createdViews.length = 0
    for (const key of Object.keys(appListeners)) delete appListeners[key]
    manager = new BrowserPaneManager()
  })

  // U1b r1 follow-up (main-session ruling): the callback sources stay
  // 「primary or fallback」 — a union with the index would report another
  // workspace's same-id area on an id collision and tear it down (including
  // its user tabs), exactly what Plan decision B forbids. The compound
  // emission names L1 — a subscriber keying on (workspaceId, sessionId) can
  // never merge L2's same-id area into this teardown.
  it('U1b-B4 same session id in two workspaces: onSessionDestroyed(L1, s) hits only L1\'s area', () => {
    const l1 = createAgentTab(manager, { workspaceId: 'L1', ownerSessionId: 's' })
    const l2 = createAgentTab(manager, { workspaceId: 'L2', ownerSessionId: 's' })
    manager.bindAreaTab(l1, 's', { workspaceId: 'L1' })

    const emissions: Array<[string | null, string]> = []
    manager.onSessionDestroyed((workspaceId, sessionId) => emissions.push([workspaceId, sessionId]))

    manager.destroyForSession('s')

    // A bound area tab exists → the emission is pinned to ITS workspace; L2
    // (same bare id, unbound tab) is NOT reported.
    expect(emissions).toEqual([['L1', 's']])
    expect(manager.getInstance(l1)).toBeUndefined()
    // L2's area is untouched: its tab survives and stays registered.
    expect(manager.getInstance(l2)).toBeTruthy()
    expect((manager as any).areaTabsBySession.get('s').has('L2')).toBe(true)
  })

  it('U1b-B4 remote owner-key sessions strip the prefix when registering and emitting', async () => {
    const tabId = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'remote:R:s', role: 'agent' })
    manager.bindAreaTab(tabId, 'remote:R:s', { workspaceId: 'ws-a' })

    const emissions: Array<[string | null, string]> = []
    manager.onSessionDestroyed((workspaceId, sessionId) => emissions.push([workspaceId, sessionId]))

    // The capability path destroys by owner key.
    await (manager as any).dispatchCapability({ v: 1, workspaceId: 'R', sessionId: 's', method: 'destroyForSession', args: ['s'] })
    expect(manager.getInstance(tabId)).toBeUndefined()
    expect(emissions).toEqual([['ws-a', 's']])
    expect((manager as any).areaTabsBySession.has('s')).toBe(false)
  })

  it('U1b-B4 the index counts area tabs per compound key and shrinks as tabs die', () => {
    const a = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    const b = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    expect((manager as any).areaTabsBySession.get('sess-a').get('ws-a')).toBe(2)

    manager.destroyAreaTab(a)
    expect((manager as any).areaTabsBySession.get('sess-a').get('ws-a')).toBe(1)
    manager.destroyAreaTab(b)
    expect((manager as any).areaTabsBySession.has('sess-a')).toBe(false)
    expect((manager as any).areaTabsBySession.size).toBe(0)
  })

  it('U1b-B4 a bound bind move updates the index (old compound key released)', () => {
    const tabId = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    expect((manager as any).areaTabsBySession.get('sess-a').has('ws-a')).toBe(true)

    manager.bindAreaTab(tabId, 'sess-b', { workspaceId: 'ws-b' })
    expect((manager as any).areaTabsBySession.has('sess-a')).toBe(false)
    expect((manager as any).areaTabsBySession.get('sess-b').get('ws-b')).toBe(1)
  })

  it('U1b-B4 destroyForSession with no bound area tabs still reports the area from the index (user-tab-only area)', () => {
    const userTab = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a', role: 'user' })
    const emissions: Array<[string | null, string]> = []
    manager.onSessionDestroyed((workspaceId, sessionId) => emissions.push([workspaceId, sessionId]))

    manager.destroyForSession('sess-a')
    // Nothing was bound — the index fallback still names the area, and the
    // user tab itself is left for the subscriber (U2) to tear down.
    expect(emissions).toEqual([['ws-a', 'sess-a']])
    expect(manager.getInstance(userTab)).toBeTruthy()
  })

  it('U1b-B4 onAllDestroyed fires on the logout path; onRemoved fires per area tab', async () => {
    const tabId = createAgentTab(manager)
    const removed: string[] = []
    manager.onRemoved((id) => removed.push(id))
    let allDestroyed = 0
    manager.onAllDestroyed(() => {
      allDestroyed += 1
    })

    await manager.destroyAllAndClearStorage()
    expect(allDestroyed).toBe(1)
    expect(removed).toEqual([tabId])
    expect(manager.listInstances()).toHaveLength(0)
  })
})

describe('POO-265 U1b: decision B/C — role fields on the shared DTO', () => {
  let manager: InstanceType<typeof BrowserPaneManager>

  beforeEach(() => {
    createdWindows.length = 0
    createdViews.length = 0
    for (const key of Object.keys(appListeners)) delete appListeners[key]
    manager = new BrowserPaneManager()
  })

  it('U1b-B1 toInfo emits role/kind/hostMode/activeInArea for area tabs and stays role-less for legacy', () => {
    const areaTab = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    manager.activateAreaTab(areaTab)
    const legacy = manager.createInstance('legacy-info')

    const areaInfo = manager.listInstances().find((i) => i.id === areaTab)!
    expect(areaInfo.role).toBe('agent')
    expect(areaInfo.kind).toBe('web')
    expect(areaInfo.hostMode).toBe('parked')
    expect(areaInfo.activeInArea).toBe(true)

    const legacyInfo = manager.listInstances().find((i) => i.id === legacy)!
    expect(legacyInfo.role).toBeUndefined()
    expect(legacyInfo.kind).toBeUndefined()
    expect(legacyInfo.hostMode).toBe('popup')
    expect(legacyInfo.activeInArea).toBe(false)
  })

  it('U1b-B1 activating another tab of the area moves the activeInArea marker both ways', () => {
    const a = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    const b = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    manager.activateAreaTab(a)
    manager.activateAreaTab(b)
    const infos = manager.listInstances()
    expect(infos.find((i) => i.id === a)?.activeInArea).toBe(false)
    expect(infos.find((i) => i.id === b)?.activeInArea).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// U1b r1 review fixes: area workspace bookkeeping (review #1), owner-key
// area key (review #3), step-2 workspace preservation (review #4), no
// existence leak (review #5), union teardown + compatibility tiers (review
// #2 and the coverage gaps).
// ---------------------------------------------------------------------------
describe('POO-265 U1b r1 fixes: area workspace bookkeeping', () => {
  let manager: InstanceType<typeof BrowserPaneManager>

  beforeEach(() => {
    createdWindows.length = 0
    createdViews.length = 0
    for (const key of Object.keys(appListeners)) delete appListeners[key]
    manager = new BrowserPaneManager()
  })

  // U1b r2 fix (review #3): an area tab never adopts NULL. The old name —
  // 「step-1 adoption to an explicit null workspace keeps teardown and the
  // index consistent」— pinned the r1 behavior where the explicit-null caller
  // moved the tab OFF its area (workspace null, area key `:s`, index under
  // '', teardown (null, s) missing the (L, s) area). An explicit null now
  // preserves the tab's workspace, same as a workspace-less caller.
  it('U1b-r2-3 step-1 adoption with an explicit null workspace KEEPS the tab\'s workspace, area key and index', () => {
    const tab = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    manager.bindAreaTab(tab, 'sess-a', { workspaceId: 'ws-a' })

    // handlers/browser.ts CREATE with a workspace-less ctx passes null.
    const resolved = manager.createForSession('sess-a', { workspaceId: null, allowReuseManual: false })
    expect(resolved).toBe(tab)
    const inst = (manager as any).instances.get(tab)
    expect(inst.workspaceId).toBe('ws-a')
    expect(inst.areaKey).toBe('ws-a:sess-a')
    // The index never moved — the tab stayed in its area.
    expect((manager as any).areaTabsBySession.get('sess-a').get('ws-a')).toBe(1)
    expect((manager as any).areaTabsBySession.get('sess-a').has('')).toBe(false)

    const emissions: Array<[string | null, string]> = []
    manager.onSessionDestroyed((workspaceId, sessionId) => emissions.push([workspaceId, sessionId]))
    manager.destroyForSession('sess-a')
    // Teardown still names the tab's real workspace, and the area is
    // reported exactly once.
    expect(emissions).toEqual([['ws-a', 'sess-a']])
    expect((manager as any).areaTabsBySession.has('sess-a')).toBe(false)
    expect(manager.listInstances()).toHaveLength(0)
  })

  // U1b r2 follow-up (main-session ruling on review #3): step 2 hands the
  // caller's workspace VERBATIM to bindAreaTab, so an explicit null would
  // have moved the tab off its area on the REBIND path too. bindAreaTab now
  // shares step-1's guard: null never re-stamps an area tab.
  it('U1b-r2-3 step-2 rebind with an explicit null workspace KEEPS the tab\'s workspace, area key and index', () => {
    const tab = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    manager.bindAreaTab(tab, 'sess-a', { workspaceId: 'ws-a' })
    manager.unbindAllForSession('sess-a')

    // Unbound + owner session retained → step 2 (findRebindableAgentAreaTab,
    // a null-workspace caller is 'compatible').
    const resolved = manager.createForSession('sess-a', { workspaceId: null, allowReuseManual: false })
    expect(resolved).toBe(tab)
    const inst = (manager as any).instances.get(tab)
    // Rebound, but the workspace stamp was NOT replaced with null.
    expect(inst.boundSessionId).toBe('sess-a')
    expect(inst.ownerType).toBe('session')
    expect(inst.workspaceId).toBe('ws-a')
    expect(inst.areaKey).toBe('ws-a:sess-a')
    // The index stayed under ws-a — no '' residue.
    expect((manager as any).areaTabsBySession.get('sess-a').get('ws-a')).toBe(1)
    expect((manager as any).areaTabsBySession.get('sess-a').has('')).toBe(false)

    const emissions: Array<[string | null, string]> = []
    manager.onSessionDestroyed((workspaceId, sessionId) => emissions.push([workspaceId, sessionId]))
    manager.destroyForSession('sess-a')
    // Teardown still names the tab's real workspace, and the area is
    // reported exactly once.
    expect(emissions).toEqual([['ws-a', 'sess-a']])
    expect((manager as any).areaTabsBySession.has('sess-a')).toBe(false)
    expect(manager.listInstances()).toHaveLength(0)
  })

  it('U1b-r1-1 bindSession on an agent area tab rebinds through bindAreaTab — area key and index move', () => {
    const tab = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    manager.bindAreaTab(tab, 'sess-a', { workspaceId: 'ws-a' })
    manager.unbindAllForSession('sess-a')

    // browser-window-lifecycle focusWindow and the capability dispatcher both
    // land here for an unbound agent area tab.
    manager.bindSession(tab, 'sess-b', { workspaceId: 'ws-b' })
    const inst = (manager as any).instances.get(tab)
    expect(inst.boundSessionId).toBe('sess-b')
    expect(inst.ownerType).toBe('session')
    expect(inst.ownerSessionId).toBe('sess-b')
    expect(inst.workspaceId).toBe('ws-b')
    expect(inst.areaKey).toBe('ws-b:sess-b')
    expect((manager as any).areaTabsBySession.has('sess-a')).toBe(false)
    expect((manager as any).areaTabsBySession.get('sess-b').get('ws-b')).toBe(1)

    const emissions: Array<[string | null, string]> = []
    manager.onSessionDestroyed((workspaceId, sessionId) => emissions.push([workspaceId, sessionId]))
    manager.destroyForSession('sess-b')
    expect(emissions).toEqual([['ws-b', 'sess-b']])
    expect(manager.listInstances()).toHaveLength(0)
    expect((manager as any).areaTabsBySession.size).toBe(0)
  })

  it('U1b-r1-1 setAgentControl workspace backfill moves the area key and index with the stamp', () => {
    // r2 follow-up: bindAreaTab never re-stamps null, and the createAgentTab
    // helper coerces an explicit null to 'ws-a' — so the unplaced tab is
    // created directly with workspaceId null (the real production shape),
    // then bound without a workspace (the null bind is a no-op stamp-wise).
    const tab = manager.createAreaTab({ role: 'agent', kind: 'web', workspaceId: null, ownerSessionId: 's' })
    manager.bindAreaTab(tab, 's', { workspaceId: null })
    expect((manager as any).areaTabsBySession.get('s').get('')).toBe(1)

    manager.setAgentControl('s', { displayName: 'Browser' }, { workspaceId: 'ws-a' })
    const inst = (manager as any).instances.get(tab)
    expect(inst.workspaceId).toBe('ws-a')
    expect(inst.areaKey).toBe('ws-a:s')
    expect((manager as any).areaTabsBySession.get('s').has('')).toBe(false)
    expect((manager as any).areaTabsBySession.get('s').get('ws-a')).toBe(1)

    // Turn ends (unbind), then the session dies: the fallback reports the
    // backfilled workspace, not the stale null one.
    manager.unbindAllForSession('s')
    const emissions: Array<[string | null, string]> = []
    manager.onSessionDestroyed((workspaceId, sessionId) => emissions.push([workspaceId, sessionId]))
    manager.destroyForSession('s')
    expect(emissions).toEqual([['ws-a', 's']])
  })

  it('U1b-r1-1 bindSession refuses a USER area tab with the coded not-owned error and leaves it untouched', () => {
    const userTab = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a', role: 'user' })
    let caught: any = null
    try {
      manager.bindSession(userTab, 'sess-b', { workspaceId: 'ws-b' })
    } catch (error) {
      caught = error
    }
    expect(caught?.code).toBe('BROWSER_INSTANCE_NOT_OWNED')
    const inst = (manager as any).instances.get(userTab)
    expect(inst.boundSessionId).toBeNull()
    expect(inst.ownerType).toBe('manual')
    expect(inst.workspaceId).toBe('ws-a')
    expect((manager as any).areaTabsBySession.get('sess-a').get('ws-a')).toBe(1)
  })
})

describe('POO-265 U1b r1 fixes: resolution and isolation details', () => {
  let manager: InstanceType<typeof BrowserPaneManager>

  beforeEach(() => {
    createdWindows.length = 0
    createdViews.length = 0
    for (const key of Object.keys(appListeners)) delete appListeners[key]
    manager = new BrowserPaneManager()
  })

  it('U1b-r1-4 step 2 with a workspace-less caller keeps the rebound tab\'s workspace', () => {
    const tab = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'sess-a' })
    manager.bindAreaTab(tab, 'sess-a', { workspaceId: 'ws-a' })
    manager.unbindAllForSession('sess-a')

    // No options at all — the r1 bug normalized the missing workspace to null
    // and stripped the tab's workspace (empty area key, index under '').
    const resolved = manager.createForSession('sess-a')
    expect(resolved).toBe(tab)
    const inst = (manager as any).instances.get(tab)
    expect(inst.workspaceId).toBe('ws-a')
    expect(inst.areaKey).toBe('ws-a:sess-a')
    expect((manager as any).areaTabsBySession.get('sess-a').get('ws-a')).toBe(1)

    const emissions: Array<[string | null, string]> = []
    manager.onSessionDestroyed((workspaceId, sessionId) => emissions.push([workspaceId, sessionId]))
    manager.destroyForSession('sess-a')
    expect(emissions).toEqual([['ws-a', 'sess-a']])
  })

  it('U1b-r1-3 an owner-key-spelled agent tab and the same session\'s user tab share one area key — activeInArea moves', () => {
    // Same workspace, same bare session — the agent tab just carries the
    // remote owner-key spelling (the capability path's shape).
    const agent = createAgentTab(manager, { workspaceId: 'R', ownerSessionId: 'remote:R:s', role: 'agent' })
    const user = createAgentTab(manager, { workspaceId: 'R', ownerSessionId: 's', role: 'user' })
    expect((manager as any).instances.get(agent).areaKey).toBe('R:s')
    expect((manager as any).instances.get(user).areaKey).toBe('R:s')

    manager.activateAreaTab(agent)
    expect(manager.listInstances().find((i) => i.id === user)?.activeInArea).toBe(false)
    manager.activateAreaTab(user)
    const infos = manager.listInstances()
    expect(infos.find((i) => i.id === agent)?.activeInArea).toBe(false)
    expect(infos.find((i) => i.id === user)?.activeInArea).toBe(true)
  })

  it('U1b-r1-5 a user tab reply is byte-identical to the not-found reply for the same probed id', async () => {
    const userTab = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 'remote:R:s', role: 'user' })
    const probe = async (id: string) => {
      try {
        await (manager as any).dispatchCapability({ v: 1, workspaceId: 'R', sessionId: 's', method: 'getInstance', args: [id] })
        return { code: 'ok', message: 'ok' }
      } catch (error: any) {
        return { code: error.code, message: error.message }
      }
    }
    // While the tab exists: NOT_OWNED code, but the NOT-FOUND message.
    const whileExists = await probe(userTab)
    expect(whileExists.code).toBe('BROWSER_INSTANCE_NOT_OWNED')
    expect(whileExists.message).toBe(`Browser instance "${userTab}" not found.`)
    // Same probe once the id no longer names anything: byte-identical reply —
    // the sequential `browser-N` ids must not let a remote agent probe which
    // ids ever named a user tab. (The embedded id makes cross-id messages
    // differ trivially, so identity is pinned per probed id string.)
    manager.destroyAreaTab(userTab)
    const afterDestroy = await probe(userTab)
    expect(afterDestroy.code).toBe(whileExists.code)
    expect(afterDestroy.message).toBe(whileExists.message)
    // A never-existing id answers with the same code and message template.
    const missing = await probe('browser-9999')
    const normalize = (reply: { code: string; message: string }, id: string) =>
      ({ code: reply.code, message: reply.message.replace(`"${id}"`, '"<id>"') })
    expect(normalize(whileExists, userTab)).toEqual(normalize(missing, 'browser-9999'))
  })
})

describe('POO-265 U1b r1 fixes: areaCompatibility tiers & session-destroyed scoping', () => {
  let manager: InstanceType<typeof BrowserPaneManager>

  beforeEach(() => {
    createdWindows.length = 0
    createdViews.length = 0
    for (const key of Object.keys(appListeners)) delete appListeners[key]
    manager = new BrowserPaneManager()
  })

  it('U1b-r1-6 exact beats compatible regardless of insertion order; null caller takes the first compatible; unplaced tab is compatible', () => {
    // r2 follow-up: the createAgentTab helper coerces an explicit null to
    // 'ws-a', and bindAreaTab no longer re-stamps null — so the unplaced tab
    // is created directly with workspaceId null (a null bind stays a no-op).
    const unplaced = manager.createAreaTab({ role: 'agent', kind: 'web', workspaceId: null, ownerSessionId: 's' })
    manager.bindAreaTab(unplaced, 's', { workspaceId: null })
    const exact = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 's' })
    manager.bindAreaTab(exact, 's', { workspaceId: 'ws-a' })

    // Step 1 (bound): the caller's exact workspace wins over the unplaced tab.
    expect(manager.createForSession('s', { workspaceId: 'ws-a', allowReuseManual: false })).toBe(exact)

    // Step 2 (unbound, null caller): everything is compatible — insertion
    // order decides, and the unplaced tab keeps its null workspace (fix #4).
    manager.unbindAllForSession('s')
    expect(manager.createForSession('s', { allowReuseManual: false })).toBe(unplaced)
    expect((manager as any).instances.get(unplaced).workspaceId).toBeNull()

    // Step 2 again with a caller workspace: exact beats the unplaced tab.
    manager.unbindAllForSession('s')
    expect(manager.createForSession('s', { workspaceId: 'ws-a', allowReuseManual: false })).toBe(exact)
    // U1b r2 fix (review #4): the comment here used to claim「the unplaced
    // tab was adopted into the caller's workspace by the rebind」while the
    // assertion below it checked `exact`. The rebind resolves to ONE tab
    // (`exact`, already in the caller's workspace); the unplaced tab is NOT
    // swept along — it keeps its null workspace and stays unbound.
    expect((manager as any).instances.get(unplaced).workspaceId).toBeNull()
    expect((manager as any).instances.get(unplaced).boundSessionId).toBeNull()
    expect((manager as any).instances.get(exact).workspaceId).toBe('ws-a')
    expect((manager as any).instances.get(exact).boundSessionId).toBe('s')
  })

  it('U1b-r1-6 owner-key third tier: the L-mirror tab rebinds for the R caller and re-stamps bare', () => {
    const tab = createAgentTab(manager, { workspaceId: 'L', ownerSessionId: 'remote:R:s' })
    manager.bindAreaTab(tab, 'remote:R:s', { workspaceId: 'L' })
    manager.unbindAllForSession('remote:R:s')

    const resolved = manager.createForSession('remote:R:s', { workspaceId: 'R', allowReuseManual: false })
    expect(resolved).toBe(tab)
    const inst = (manager as any).instances.get(tab)
    expect(inst.workspaceId).toBe('R')
    // Bare spelling after the move — same normalization as the index (fix #3).
    expect(inst.areaKey).toBe('R:s')
    expect((manager as any).areaTabsBySession.get('s').get('R')).toBe(1)
    expect((manager as any).areaTabsBySession.get('s').has('L')).toBe(false)
  })

  it('U1b-r1-6 none: a second bound agent tab is created in the caller workspace', () => {
    const a = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 's' })
    manager.bindAreaTab(a, 's', { workspaceId: 'ws-a' })

    const b = manager.createForSession('s', { workspaceId: 'ws-b', allowReuseManual: false })
    expect(b).not.toBe(a)
    const inst = (manager as any).instances.get(b)
    expect(inst.role).toBe('agent')
    expect(inst.workspaceId).toBe('ws-b')
    expect(inst.boundSessionId).toBe('s')
    expect((manager as any).areaTabsBySession.get('s').get('ws-a')).toBe(1)
    expect((manager as any).areaTabsBySession.get('s').get('ws-b')).toBe(1)
  })

  // U1b r1 follow-up (main-session ruling), pair (a): nothing is bound —
  // the fallback reads the session → area index, so areas that hold ONLY
  // user tabs of the session are still reported for the subscriber (U2) to
  // tear down.
  it('U1b-r1-2 session-destroyed fallback: user-tab-only areas are reported via the index when nothing is bound', () => {
    const userA = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 's', role: 'user' })
    const userB = createAgentTab(manager, { workspaceId: 'ws-b', ownerSessionId: 's', role: 'user' })

    const emissions: Array<[string | null, string]> = []
    manager.onSessionDestroyed((workspaceId, sessionId) => emissions.push([workspaceId, sessionId]))
    manager.destroyForSession('s')

    expect(emissions).toEqual([['ws-a', 's'], ['ws-b', 's']])
    // BPM itself destroys only BOUND tabs — the user tabs are left for the
    // subscriber, which the per-workspace emissions name.
    expect(manager.getInstance(userA)).toBeTruthy()
    expect(manager.getInstance(userB)).toBeTruthy()
    expect((manager as any).areaTabsBySession.get('s').has('ws-a')).toBe(true)
    expect((manager as any).areaTabsBySession.get('s').has('ws-b')).toBe(true)
  })

  // U1b r1 follow-up (main-session ruling), pair (b): a bound area tab pins
  // the emission to ITS workspace — another workspace's same-bare-id user
  // tab is NOT reported, so a collision can never merge (and tear down) the
  // other workspace's area (Plan decision B; U2's browser-area-manager.test
  // pins the same contract through the full chain).
  it('U1b-r1-2 session-destroyed scoping: a bound tab pins the emission to its workspace — same-id user tabs elsewhere stay unreported', () => {
    const agent = createAgentTab(manager, { workspaceId: 'ws-a', ownerSessionId: 's', role: 'agent' })
    const user = createAgentTab(manager, { workspaceId: 'ws-b', ownerSessionId: 's', role: 'user' })
    manager.bindAreaTab(agent, 's', { workspaceId: 'ws-a' })

    const emissions: Array<[string | null, string]> = []
    manager.onSessionDestroyed((workspaceId, sessionId) => emissions.push([workspaceId, sessionId]))
    manager.destroyForSession('s')

    expect(emissions).toEqual([['ws-a', 's']])
    expect(manager.getInstance(agent)).toBeUndefined()
    // The other workspace's area is untouched: its user tab survives and
    // stays registered.
    expect(manager.getInstance(user)).toBeTruthy()
    expect((manager as any).areaTabsBySession.get('s').has('ws-b')).toBe(true)
    expect((manager as any).areaTabsBySession.get('s').has('ws-a')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// U1b r2 additions. (a) The REAL shapes of a remotely-run session's area
// tabs: the capability path creates the assistant tab in the remote
// workspace `R` (SessionManager passes `session.workspace.id` through the
// capability create), while U2's user tabs live in the local mirror `L` —
// the two compound area keys differ, so `activateAreaTab` cannot move the
// `activeInArea` marker between them. (b) End-to-end teardown through the
// REAL U2 subscriber: with the assistant tab still bound,
// `destroyForSession` emits only `(R, s)`, and clearing the `(L, s)` area
// rests on the subscriber's `resolveAreaIds` normalization — the corrected
// invariant of review #1, pinned so a future change of the callback source
// cannot silently break remote-session teardown.
// ---------------------------------------------------------------------------
describe('POO-265 U1b r2: remotely-run session — agent tab in R, user tab in L (real shapes)', () => {
  let manager: InstanceType<typeof BrowserPaneManager>

  beforeEach(() => {
    createdWindows.length = 0
    createdViews.length = 0
    for (const key of Object.keys(appListeners)) delete appListeners[key]
    manager = new BrowserPaneManager()
  })

  it('U1b-r2-2 area keys differ (R:s vs L:s) and activateAreaTab cannot move the activeInArea marker between them', () => {
    // The capability path's assistant tab: remote workspace id, owner-key
    // session spelling (what dispatchCapability's create lands as).
    const agent = createAgentTab(manager, { workspaceId: 'R', ownerSessionId: 'remote:R:s', role: 'agent' })
    manager.bindAreaTab(agent, 'remote:R:s', { workspaceId: 'R' })
    // U2's user tab in the local mirror: bare session id, mirror workspace
    // (browser-area-manager openUrl stamps area.workspaceId).
    const user = createAgentTab(manager, { workspaceId: 'L', ownerSessionId: 's', role: 'user' })

    // The real shapes — the owner-key strip normalizes the SESSION halves to
    // the bare id, but the WORKSPACE halves differ (R vs L), so the compound
    // keys differ. The r1 test (U1b-r1-3) covers the same-workspace shape;
    // this pins the production shape of a mirrored remote session.
    expect((manager as any).instances.get(agent).areaKey).toBe('R:s')
    expect((manager as any).instances.get(user).areaKey).toBe('L:s')

    // Activating both leaves BOTH marked: the marker is cleared only within
    // one area key, and these are two. 区域激活态的真相是 U2 的
    // `activeTabId` — `activeInArea` 只在同一工作区内有意义（现状即如此：
    // 今天没有消费方；U4 不得把它当跨工作区的区域激活态读）。
    manager.activateAreaTab(agent)
    manager.activateAreaTab(user)
    const infos = manager.listInstances()
    expect(infos.find((i) => i.id === agent)?.activeInArea).toBe(true)
    expect(infos.find((i) => i.id === user)?.activeInArea).toBe(true)
  })
})

describe('POO-265 U1b r2: teardown through the real U2 subscriber (real BPM + real BrowserAreaManager)', () => {
  // Production wiring: handlers/browser.ts forwards BPM's single-slot
  // session-destroyed callback into U2's BrowserAreaManager; state changes
  // and removals are forwarded the same way.
  function harness(workspaces: Array<{ id: string; remoteServer?: { remoteWorkspaceId: string } | null }>) {
    const bpm: any = new BrowserPaneManager()
    const am: any = new BrowserAreaManager({ browserPaneManager: bpm, listWorkspaces: () => workspaces })
    am.attach()
    const emissions: Array<[string | null, string]> = []
    // Single slot: replace attach()'s registration with an observing forwarder.
    bpm.onSessionDestroyed((w: string | null, s: string) => { emissions.push([w, s]); am.handleSessionDestroyed(w, s) })
    bpm.onStateChange((info: any) => am.onInstanceStateChanged(info))
    bpm.onRemoved((id: string) => am.onInstanceRemoved(id))
    return { bpm, am, emissions }
  }

  it('U1b-r2-e2e a still-bound capability-path assistant tab emits (R, s); the subscriber normalizes it and clears the (L, s) area', () => {
    const { bpm, am, emissions } = harness([{ id: 'L', remoteServer: { remoteWorkspaceId: 'R' } }])
    // The assistant tab via the capability path: owner-key session spelling,
    // remote workspace id (SessionManager passes session.workspace.id).
    bpm.createForSession('remote:R:s', { workspaceId: 'R', allowReuseManual: false })
    // U2's user tab lands in the local mirror workspace.
    am.openUrl({ url: 'https://example.com/a', workspaceId: 'L', sessionId: 's' })
    // The corrected invariant (review #1): a remotely-run session spans TWO
    // keys — `s → {R:1, L:1}`. Expected, not a bug.
    expect((bpm as any).areaTabsBySession.get('s').get('R')).toBe(1)
    expect((bpm as any).areaTabsBySession.get('s').get('L')).toBe(1)
    expect(am.list()).toHaveLength(1)

    // Session teardown while the assistant tab is STILL BOUND.
    bpm.destroyForSession('remote:R:s')
    // Primary source pins the emission to the assistant tab's workspace: R only.
    expect(emissions).toEqual([['R', 's']])
    // The subscriber's resolveAreaIds maps R → L and clears the (L, s) area —
    // the user tab dies with it; instances and the index zero out.
    expect(am.list()).toHaveLength(0)
    expect(bpm.listInstances()).toHaveLength(0)
    expect((bpm as any).areaTabsBySession.size).toBe(0)
  })
})
