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

  it('U1b-B4 same session id in two workspaces: onSessionDestroyed(L1, s) hits only L1\'s area', () => {
    const l1 = createAgentTab(manager, { workspaceId: 'L1', ownerSessionId: 's' })
    const l2 = createAgentTab(manager, { workspaceId: 'L2', ownerSessionId: 's' })
    manager.bindAreaTab(l1, 's', { workspaceId: 'L1' })

    const emissions: Array<[string | null, string]> = []
    manager.onSessionDestroyed((workspaceId, sessionId) => emissions.push([workspaceId, sessionId]))

    manager.destroyForSession('s')

    // The compound emission names L1 — a subscriber keying on (workspaceId,
    // sessionId) can never merge L2's same-id area into this teardown.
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
