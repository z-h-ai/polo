/**
 * POO-265 U3b — desktop agent-control state and the native overlay capsule.
 *
 * Plan decision E「U3b 桌面端」+ Spec D8 coverage:
 *  - E「setAgentControlState 实现」: the desktop mirror of the server's
 *    browser-control mode — 'taken_over' / 'stopped' set `agentControl.mode`
 *    on the bound assistant tab, unlock the page input, and broadcast a state
 *    change; an unbound session / an inactive control / an unchanged mode are
 *    no-ops; 'none' is restored through the existing setAgentControl /
 *    clearAgentControl paths.
 *  - E「dispatchCapability 新分支」: the server's optional capability method
 *    `setAgentControlState` (positional args [sessionId, mode]) lands on the
 *    bound instance via the owner-key spelling.
 *  - E「自动呈现跳变」: `onAgentControlActivated` fires exactly once per
 *    未激活 → 激活 jump (`setAgentControl`), never on an update of an
 *    already-active control, again after release + re-activation.
 *  - D8 浮层: the assistant area tab's overlay view is allocated lazily on
 *    first mount, shows the capsule while operating (bounds follow the page
 *    view rect; r2: the payload carries the accent page outline — the native
 *    view composites above the renderer's DOM ring), switches to
 *    「已接管 · 交还」 on taken_over (page unlocked, no outline on the strip),
 *    hides on stopped and while parked, rides the POO-198 occlusion yield,
 *    and is closed + unregistered when the tab dies. User tabs never get an
 *    overlay.
 *  - D8 文案重推: `broadcastToolbarLanguage` re-pushes i18n-resolved capsule
 *    texts (de checked verbatim).
 *  - D8 IPC: the overlay IPC handlers refuse senders that are not the
 *    registered overlay webContents; 接管 / 交还 / 停止 invoke the injected
 *    invoker with ('taken_over' | 'none' | 'stopped').
 *
 * The Electron harness mirrors `browser-pane-manager.agent-tab.test.ts`
 * (r4 o-4 timing included).
 */

import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test'

const createdWindows: Array<any & { _opts?: any }> = []
const createdViews: any[] = []
const ipcHandlers = new Map<string, Function>()
const dialogShowMessageBox = mock(async (..._args: unknown[]) => ({ response: 1 }))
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
    setBackgroundColor: mock((_color: string) => {}),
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

/** The overlay STATE pushes an instance received (channel-filtered payloads). */
function overlayStates(instance: any): any[] {
  const wc = instance?.nativeOverlayView?.webContents
  if (!wc) return []
  return (wc.send as any).mock.calls
    .filter((call: any[]) => call[0] === 'browser-overlay:state')
    .map((call: any[]) => call[1])
}

async function awaitOverlayReady(instance: any): Promise<void> {
  for (let i = 0; i < 50 && !instance.nativeOverlayReady; i++) {
    await Bun.sleep(1)
  }
  expect(instance.nativeOverlayReady).toBe(true)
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
    getWindowByWebContentsId: mock((_wcId: number) => undefined),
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
  ipcMain: {
    handle: (channel: string, handler: Function) => {
      ipcHandlers.set(channel, handler)
    },
    on: mock(() => {}),
    removeListener: mock(() => {}),
  },
  Menu: { buildFromTemplate: mock(() => ({ popup: mock(() => {}) })) },
  nativeTheme: { shouldUseDarkColors: false },
  shell: { openExternal: mock(() => {}) },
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

// U3b r2 (review minor 3): the guard logs through mainLog.error now — record
// those calls so the M2 tests can assert on them (console.error is no longer
// the guard's channel).
const mainLogErrors: string[] = []
mock.module('../logger', () => {
  const stubLog = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }
  return {
    mainLog: {
      info: () => {},
      error: (...args: unknown[]) => { mainLogErrors.push(args.map(String).join(' ')) },
      warn: () => {},
      debug: () => {},
    },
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

// Real i18n resources (synchronous init) so the capsule-text assertions check
// actual translations; force 'en' — bun exposes no localStorage and the
// navigator language would make the suite machine-dependent.
const { setupI18n, i18n } = await import('@polo-ai/shared/i18n')
setupI18n()
i18n.changeLanguage('en')

beforeEach(() => {
  createdWindows.length = 0
  createdViews.length = 0
  ipcHandlers.clear()
  for (const key of Object.keys(appListeners)) delete appListeners[key]
})

/** Bound + mounted agent tab with a live overlay page. */
async function createMountedAgentTab(manager: InstanceType<typeof BrowserPaneManager>, host: any, sessionId = 'sess-a') {
  const id = manager.createAreaTab({ role: 'agent', workspaceId: 'ws-a', ownerSessionId: sessionId, kind: 'web' })
  manager.bindAreaTab(id, sessionId)
  manager.embedInstance(id, host, { x: 10, y: 20, width: 300, height: 400 })
  const instance = (manager as any).instances.get(id)
  await awaitOverlayReady(instance)
  return { id, instance }
}

// ---------------------------------------------------------------------------
// decision E: setAgentControlState (desktop mirror of the server mode)
// ---------------------------------------------------------------------------

describe('POO-265 U3b: setAgentControlState', () => {
  let manager: InstanceType<typeof BrowserPaneManager>
  let host: any
  let states: any[]

  beforeEach(() => {
    manager = new BrowserPaneManager()
    host = createdWindows[createdWindows.push(createMockWindow()) - 1]
    states = []
    manager.onStateChange((info) => states.push(info))
  })

  it('E: taken_over sets agentControl.mode, unlocks the page input and broadcasts', async () => {
    const { instance } = await createMountedAgentTab(manager, host)
    manager.setAgentControl('sess-a', { displayName: 'Browser' })
    expect(instance.agentControl.mode).toBe('none')
    expect(instance.lockState.active).toBe(true)
    states.length = 0

    manager.setAgentControlState('sess-a', 'taken_over')
    expect(instance.agentControl.mode).toBe('taken_over')
    expect(instance.agentControl.active).toBe(true)
    // Spec D8: the taken-over page is unlocked.
    expect(instance.lockState.active).toBe(false)
    // The state change is broadcast (renderer mirrors re-sync).
    expect(states).toHaveLength(1)
    expect(states[0].id).toBe(instance.id)
  })

  it('E: stopped sets mode stopped and stays unlocked', async () => {
    const { instance } = await createMountedAgentTab(manager, host)
    manager.setAgentControl('sess-a', { displayName: 'Browser' })
    manager.setAgentControlState('sess-a', 'taken_over')
    states.length = 0

    manager.setAgentControlState('sess-a', 'stopped')
    expect(instance.agentControl.mode).toBe('stopped')
    expect(instance.agentControl.active).toBe(true)
    expect(instance.lockState.active).toBe(false)
    expect(states).toHaveLength(1)
  })

  it('E: none is restored through the existing paths (setAgentControl recreates with mode none, clearAgentControl clears)', async () => {
    const { instance } = await createMountedAgentTab(manager, host)
    manager.setAgentControl('sess-a', {})
    manager.setAgentControlState('sess-a', 'taken_over')
    expect(instance.agentControl.mode).toBe('taken_over')

    // Turn start (R2-A): the server notifies via clearAgentControl → cleared.
    manager.clearAgentControl('sess-a')
    expect(instance.agentControl).toBeNull()

    // Next turn: a fresh control starts at mode none again.
    manager.setAgentControl('sess-a', { intent: 'research' })
    expect(instance.agentControl.mode).toBe('none')
    expect(instance.lockState.active).toBe(true)
  })

  it('E: an unbound session is a no-op', async () => {
    const { instance } = await createMountedAgentTab(manager, host)
    manager.setAgentControl('sess-a', {})
    states.length = 0

    expect(() => manager.setAgentControlState('sess-unknown', 'taken_over')).not.toThrow()
    expect(instance.agentControl.mode).toBe('none')
    expect(states).toHaveLength(0)
  })

  it('E: no active control (stale takeover) is a no-op', async () => {
    const { instance } = await createMountedAgentTab(manager, host)
    states.length = 0

    expect(() => manager.setAgentControlState('sess-a', 'taken_over')).not.toThrow()
    expect(instance.agentControl).toBeNull()
    expect(states).toHaveLength(0)
  })

  it('E: an unchanged mode is a silent no-op (no broadcast)', async () => {
    const { instance } = await createMountedAgentTab(manager, host)
    manager.setAgentControl('sess-a', {})
    manager.setAgentControlState('sess-a', 'taken_over')
    states.length = 0

    manager.setAgentControlState('sess-a', 'taken_over')
    expect(states).toHaveLength(0)
  })

  it('E: the capability method (dispatchCapability setAgentControlState) lands on the owner-key-bound instance', async () => {
    manager.setWindowManager(createMockWindowManager() as any)
    manager.registerCapabilityIpc()
    const id = manager.createAreaTab({ role: 'agent', workspaceId: 'R', ownerSessionId: 'sess-a', kind: 'web' })
    manager.bindAreaTab(id, 'remote:R:sess-a')
    const instance = (manager as any).instances.get(id)
    manager.setAgentControl('remote:R:sess-a', {})

    const handler = ipcHandlers.get('__browser:invoke')!
    await handler({ sender: { id: 1 } }, { v: 1, method: 'setAgentControlState', workspaceId: 'R', sessionId: 'sess-a', args: ['sess-a', 'taken_over'] })
    expect(instance.agentControl.mode).toBe('taken_over')

    await handler({ sender: { id: 1 } }, { v: 1, method: 'setAgentControlState', workspaceId: 'R', sessionId: 'sess-a', args: ['sess-a', 'stopped'] })
    expect(instance.agentControl.mode).toBe('stopped')
  })
})

// ---------------------------------------------------------------------------
// decision E: onAgentControlActivated (未激活 → 激活 jump)
// ---------------------------------------------------------------------------

describe('POO-265 U3b: onAgentControlActivated', () => {
  let manager: InstanceType<typeof BrowserPaneManager>
  let host: any

  beforeEach(() => {
    manager = new BrowserPaneManager()
    host = createdWindows[createdWindows.push(createMockWindow()) - 1]
  })

  it('E: fires exactly once on the 未激活 → 激活 jump with the instance id and its display host', async () => {
    const { id, instance } = await createMountedAgentTab(manager, host)
    const activations: Array<{ id: string; host: any }> = []
    manager.onAgentControlActivated((instanceId, activatedHost) => activations.push({ id: instanceId, host: activatedHost }))

    manager.setAgentControl('sess-a', { displayName: 'Browser' })
    expect(activations).toEqual([{ id, host }])
    // An UPDATE of the already-active control does not re-fire.
    manager.setAgentControl('sess-a', { intent: 'new intent' })
    expect(activations).toHaveLength(1)
    expect(instance.agentControl.intent).toBe('new intent')
  })

  it('E: fires again after release + re-activation (next turn), not while active', async () => {
    await createMountedAgentTab(manager, host)
    const activations: string[] = []
    manager.onAgentControlActivated((instanceId) => activations.push(instanceId))

    manager.setAgentControl('sess-a', {})
    manager.setAgentControl('sess-a', { intent: 'x' })
    expect(activations).toHaveLength(1)
    manager.clearAgentControl('sess-a')
    expect(activations).toHaveLength(1)
    manager.setAgentControl('sess-a', {})
    expect(activations).toHaveLength(2)
  })

  it('E: parked tab reports a null host (displayHostOf)', () => {
    const id = manager.createAreaTab({ role: 'agent', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'web' })
    manager.bindAreaTab(id, 'sess-a')
    const activations: Array<{ id: string; host: any }> = []
    manager.onAgentControlActivated((instanceId, activatedHost) => activations.push({ id: instanceId, host: activatedHost }))

    manager.setAgentControl('sess-a', {})
    expect(activations).toEqual([{ id, host: null }])
  })
})

// ---------------------------------------------------------------------------
// Spec D8: the native overlay capsule
// ---------------------------------------------------------------------------

describe('POO-265 U3b: native overlay capsule', () => {
  let manager: InstanceType<typeof BrowserPaneManager>
  let host: any

  beforeEach(() => {
    manager = new BrowserPaneManager()
    host = createdWindows[createdWindows.push(createMockWindow()) - 1]
  })

  it('D8: lazily allocated on the assistant tab first mount, bounds follow the page view', async () => {
    const id = manager.createAreaTab({ role: 'agent', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'web' })
    const instance = (manager as any).instances.get(id)
    // Parked: no overlay yet (lazy).
    expect(instance.nativeOverlayView).toBeNull()

    manager.bindAreaTab(id, 'sess-a')
    manager.embedInstance(id, host, { x: 10, y: 20, width: 300, height: 400 })
    const overlay = instance.nativeOverlayView
    expect(overlay).toBeTruthy()
    expect(instance.nativeOverlayReady).toBe(false)
    // Not wanted yet (no active control) — the lazy view stays at ZERO bounds
    // so the transparent view cannot eat clicks aimed at the page.
    expect(overlay.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 0, height: 0 })

    manager.setAgentControl('sess-a', { displayName: 'Browser' })
    await awaitOverlayReady(instance)

    // The overlay rides the embed host and follows the page view rect.
    expect(host.addBrowserView).toHaveBeenCalledWith(overlay)
    expect(overlay.setBounds).toHaveBeenLastCalledWith({ x: 10, y: 20, width: 300, height: 400 })

    // Re-mounting / re-bounds never allocates a second view.
    manager.setEmbedBounds(id, { x: 5, y: 6, width: 310, height: 420 })
    expect(instance.nativeOverlayView).toBe(overlay)
    expect(overlay.setBounds).toHaveBeenLastCalledWith({ x: 5, y: 6, width: 310, height: 420 })

    // Hand-back to none-mode via release: not wanted again → zeroed.
    manager.clearAgentControl('sess-a')
    expect(overlay.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 0, height: 0 })
  })

  it('D8: operating → capsule visible with 接管 + 停止, page locked, payload carries the accent outline', async () => {
    const { instance } = await createMountedAgentTab(manager, host)
    const { i18n } = await import('@polo-ai/shared/i18n')
    manager.setAgentControl('sess-a', { displayName: 'Browser', intent: 'research' })
    await Bun.sleep(1)

    const last = overlayStates(instance).at(-1)
    expect(last).toMatchObject({
      visible: true,
      controlMode: 'operating',
      chipLabel: 'Browser — research',
      capsuleText: i18n.t('browserArea.overlay.working'),
      primaryLabel: i18n.t('browserArea.overlay.takeOver'),
      primaryAction: 'take-over',
      stopLabel: i18n.t('browserArea.overlay.stop'),
    })
    // U3b r2 (review R1): the accent outline is back on the overlay payload —
    // the native pageView composites ABOVE the renderer's DOM, so the
    // renderer's `ring-1 ring-inset` is invisible behind it; the full-size
    // operating overlay draws the Spec D8 page outline itself. Restores the
    // pre-r1 assertion (strictness unchanged: non-empty string again).
    expect(typeof last.accent).toBe('string')
    expect(last.accent.length).toBeGreaterThan(0)
    expect(instance.lockState.active).toBe(true)
  })

  it('D8: taken_over → capsule swaps to 交还, stop button gone, chip gone, page unlocked', async () => {
    const { instance } = await createMountedAgentTab(manager, host)
    const { i18n } = await import('@polo-ai/shared/i18n')
    manager.setAgentControl('sess-a', { displayName: 'Browser', intent: 'research' })
    manager.setAgentControlState('sess-a', 'taken_over')
    await Bun.sleep(1)

    const last = overlayStates(instance).at(-1)
    expect(last).toMatchObject({
      visible: true,
      controlMode: 'taken-over',
      capsuleText: i18n.t('browserArea.overlay.takenOver'),
      primaryLabel: i18n.t('browserArea.overlay.handBack'),
      primaryAction: 'hand-back',
    })
    expect(last.stopLabel).toBeUndefined()
    // U3b r1 (review minor 3): the chip says nothing in the taken-over state —
    // the capsule strip already carries it.
    expect(last.chipLabel).toBeUndefined()
    // U3b r2 (review R1): and it carries no page outline either — the overlay
    // is the bottom capsule strip; outlines are an operating-state thing.
    expect('accent' in last).toBe(false)
    expect(instance.lockState.active).toBe(false)
  })

  it('D8: stopped → capsule hidden, page unlocked', async () => {
    const { instance } = await createMountedAgentTab(manager, host)
    manager.setAgentControl('sess-a', {})
    manager.setAgentControlState('sess-a', 'stopped')
    await Bun.sleep(1)

    const last = overlayStates(instance).at(-1)
    expect(last).toMatchObject({ visible: false })
    expect(instance.lockState.active).toBe(false)
  })

  it('D8: parked → overlay taken off the host, bounds zeroed, hidden state pushed', async () => {
    const { id, instance } = await createMountedAgentTab(manager, host)
    manager.setAgentControl('sess-a', {})
    await Bun.sleep(1)
    expect(overlayStates(instance).at(-1).visible).toBe(true)
    host.removeBrowserView.mockClear()
    instance.nativeOverlayView.setBounds.mockClear()

    manager.parkTab(id)
    expect(host.removeBrowserView).toHaveBeenCalledWith(instance.nativeOverlayView)
    expect(instance.nativeOverlayView.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 0, height: 0 })
    expect(overlayStates(instance).at(-1)).toMatchObject({ visible: false })
  })

  it('D8: re-embed after parking re-attaches the overlay and resumes the capsule', async () => {
    const { id, instance } = await createMountedAgentTab(manager, host)
    manager.setAgentControl('sess-a', {})
    manager.parkTab(id)
    host.addBrowserView.mockClear()

    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    expect(host.addBrowserView).toHaveBeenCalledWith(instance.nativeOverlayView)
    await Bun.sleep(1)
    expect(overlayStates(instance).at(-1)).toMatchObject({ visible: true })
  })

  it('D8: POO-198 occlusion yield takes the overlay off the host and back', async () => {
    const { instance } = await createMountedAgentTab(manager, host)
    manager.setAgentControl('sess-a', {})
    await Bun.sleep(1)
    host.removeBrowserView.mockClear()
    host.addBrowserView.mockClear()

    manager.setEmbedOcclusion(host, true)
    expect(host.removeBrowserView).toHaveBeenCalledWith(instance.nativeOverlayView)
    expect(overlayStates(instance).at(-1)).toMatchObject({ visible: false })

    manager.setEmbedOcclusion(host, false)
    expect(host.addBrowserView).toHaveBeenCalledWith(instance.nativeOverlayView)
    await Bun.sleep(1)
    expect(overlayStates(instance).at(-1)).toMatchObject({ visible: true })
  })

  it('D8: user tabs never get an overlay', () => {
    const id = manager.createAreaTab({ role: 'user', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'web' })
    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    const instance = (manager as any).instances.get(id)
    expect(instance.role).toBe('user')
    expect(instance.nativeOverlayView).toBeNull()
  })

  it('D8: destroying the tab closes the overlay webContents and unregisters it', async () => {
    const { id, instance } = await createMountedAgentTab(manager, host)
    const overlayWc = instance.nativeOverlayView.webContents

    manager.destroyAreaTab(id)
    expect(overlayWc.close).toHaveBeenCalled()
    expect((manager as any).overlayWebContentsById.has(overlayWc.id)).toBe(false)
  })

  it('D8: broadcastToolbarLanguage re-pushes the capsule in the new language', async () => {
    const { instance } = await createMountedAgentTab(manager, host)
    const { i18n } = await import('@polo-ai/shared/i18n')
    manager.setAgentControl('sess-a', { displayName: 'Browser' })
    await Bun.sleep(1)
    expect(overlayStates(instance).at(-1).capsuleText).toBe(i18n.t('browserArea.overlay.working'))
    instance.nativeOverlayView.webContents.send.mockClear()

    // index.ts changes the language BEFORE broadcasting (i18n:changeLanguage).
    i18n.changeLanguage('de')
    manager.broadcastToolbarLanguage('de')
    const last = overlayStates(instance).at(-1)
    expect(last.capsuleText).toBe('Der Assistent bedient diese Seite')
    expect(last.primaryLabel).toBe('Übernehmen')
    expect(last.stopLabel).toBe('Stopp')
    i18n.changeLanguage('en')
  })
})

// ---------------------------------------------------------------------------
// Spec D8: overlay IPC — sender validation + 接管 / 交还 / 停止 routing
// ---------------------------------------------------------------------------

describe('POO-265 U3b: overlay IPC', () => {
  let manager: InstanceType<typeof BrowserPaneManager>
  let host: any

  beforeEach(() => {
    manager = new BrowserPaneManager()
    host = createdWindows[createdWindows.push(createMockWindow()) - 1]
  })

  it('registers three handlers (take-over / hand-back / stop) with sender validation', async () => {
    const { instance } = await createMountedAgentTab(manager, host)
    const invoker = mock(async () => ({ mode: 'taken_over' as const }))
    manager.registerOverlayIpc(invoker as any)

    expect(ipcHandlers.get('browser-overlay:take-over')).toBeTruthy()
    expect(ipcHandlers.get('browser-overlay:hand-back')).toBeTruthy()
    expect(ipcHandlers.get('browser-overlay:stop')).toBeTruthy()

    const overlayWcId = instance.nativeOverlayView.webContents.id
    const takeOver = ipcHandlers.get('browser-overlay:take-over')!
    const result = await takeOver({ sender: { id: overlayWcId } })
    expect(result).toEqual({ mode: 'taken_over' })
    expect(invoker).toHaveBeenCalledWith({ sessionKey: 'sess-a', workspaceId: 'ws-a', mode: 'taken_over' })
  })

  it('a sender that is not the registered overlay webContents is refused', async () => {
    await createMountedAgentTab(manager, host)
    const invoker = mock(async () => ({ mode: 'taken_over' as const }))
    manager.registerOverlayIpc(invoker as any)

    const takeOver = ipcHandlers.get('browser-overlay:take-over')!
    await expect(takeOver({ sender: { id: 987_654 } })).rejects.toThrow('does not own this sender')
    await expect(takeOver({ sender: { id: host.webContents.id } })).rejects.toThrow('does not own this sender')
    expect(invoker).not.toHaveBeenCalled()
  })

  it('交还 routes mode none and 停止 routes mode stopped through the invoker', async () => {
    const { instance } = await createMountedAgentTab(manager, host)
    const invoker = mock(async () => ({ mode: 'none' as const }))
    manager.registerOverlayIpc(invoker as any)
    const overlayWcId = instance.nativeOverlayView.webContents.id

    await ipcHandlers.get('browser-overlay:hand-back')!({ sender: { id: overlayWcId } })
    expect(invoker).toHaveBeenLastCalledWith({ sessionKey: 'sess-a', workspaceId: 'ws-a', mode: 'none' })
    await ipcHandlers.get('browser-overlay:stop')!({ sender: { id: overlayWcId } })
    expect(invoker).toHaveBeenLastCalledWith({ sessionKey: 'sess-a', workspaceId: 'ws-a', mode: 'stopped' })
  })

  it('an unbound assistant tab (no session yet) is refused', async () => {
    const id = manager.createAreaTab({ role: 'agent', workspaceId: 'ws-a', ownerSessionId: 'sess-a', kind: 'web' })
    manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })
    const instance = (manager as any).instances.get(id)
    const invoker = mock(async () => ({ mode: 'taken_over' as const }))
    manager.registerOverlayIpc(invoker as any)

    await expect(
      ipcHandlers.get('browser-overlay:take-over')!({ sender: { id: instance.nativeOverlayView.webContents.id } }),
    ).rejects.toThrow('no bound session')
    expect(invoker).not.toHaveBeenCalled()
  })

  it('legacy popup instances participate in the same contract (bound session, null workspace)', async () => {
    const legacyId = manager.createInstance('legacy-overlay', { show: false })
    manager.bindSession(legacyId, 'sess-legacy')
    const instance = (manager as any).instances.get(legacyId)
    expect(instance.nativeOverlayView).toBeTruthy()
    const invoker = mock(async () => ({ mode: 'none' as const }))
    manager.registerOverlayIpc(invoker as any)

    await ipcHandlers.get('browser-overlay:hand-back')!({ sender: { id: instance.nativeOverlayView.webContents.id } })
    expect(invoker).toHaveBeenCalledWith({ sessionKey: 'sess-legacy', workspaceId: null, mode: 'none' })
  })
})

// ---------------------------------------------------------------------------
// U3b r1 (review M1): the taken-over capsule strip — the overlay must NOT
// cover the page while the user holds it.
// ---------------------------------------------------------------------------

describe('POO-265 U3b r1: taken-over capsule strip', () => {
  let manager: InstanceType<typeof BrowserPaneManager>
  let host: any

  beforeEach(() => {
    manager = new BrowserPaneManager()
    host = createdWindows[createdWindows.push(createMockWindow()) - 1]
  })

  function lastOverlayBounds(instance: any) {
    return (instance.nativeOverlayView.setBounds as any).mock.calls.at(-1)?.[0]
  }
  function lastPageBounds(instance: any) {
    return (instance.pageView.setBounds as any).mock.calls.at(-1)?.[0]
  }

  it('M1: taken_over shrinks the overlay to a bottom capsule strip — shorter than the page, bottom aligned', async () => {
    const { instance } = await createMountedAgentTab(manager, host, 'sess-strip')
    manager.setAgentControl('sess-strip', {})
    await Bun.sleep(1)
    // Operating stays full-size (the shield is what blocks clicks).
    expect(lastOverlayBounds(instance)).toEqual({ x: 10, y: 20, width: 300, height: 400 })

    manager.setAgentControlState('sess-strip', 'taken_over')
    await Bun.sleep(1)

    const strip = lastOverlayBounds(instance)
    expect(strip.height).toBeLessThan(lastPageBounds(instance).height)
    expect(strip).toEqual({ x: 10, y: 20 + 400 - 56, width: 300, height: 56 })
    // x / width follow the page rect, bottom aligned with it.
    expect(strip.x).toBe(10)
    expect(strip.width).toBe(300)
    expect(strip.y + strip.height).toBe(20 + 400)
  })

  it('M1: operating keeps the FULL page-size overlay (禁点遮罩), stopped and parked zero it, re-embed restores', async () => {
    const { id, instance } = await createMountedAgentTab(manager, host, 'sess-cycle')
    manager.setAgentControl('sess-cycle', {})
    await Bun.sleep(1)
    expect(lastOverlayBounds(instance)).toEqual({ x: 10, y: 20, width: 300, height: 400 })

    manager.setAgentControlState('sess-cycle', 'taken_over')
    await Bun.sleep(1)
    expect(lastOverlayBounds(instance)).toEqual({ x: 10, y: 364, width: 300, height: 56 })

    // Back to operating (hand-back): the full-size lock view returns.
    manager.setAgentControlState('sess-cycle', 'stopped')
    await Bun.sleep(1)
    expect(lastOverlayBounds(instance)).toEqual({ x: 0, y: 0, width: 0, height: 0 })

    manager.clearAgentControl('sess-cycle')
    manager.setAgentControl('sess-cycle', {})
    await Bun.sleep(1)
    expect(lastOverlayBounds(instance)).toEqual({ x: 10, y: 20, width: 300, height: 400 })

    // Park: off the host, zero bounds. Re-embed: back at full size (operating).
    manager.parkTab(id)
    expect(lastOverlayBounds(instance)).toEqual({ x: 0, y: 0, width: 0, height: 0 })

    manager.embedInstance(id, host, { x: 7, y: 8, width: 280, height: 360 })
    await Bun.sleep(1)
    expect(lastOverlayBounds(instance)).toEqual({ x: 7, y: 8, width: 280, height: 360 })
  })

  it('M1: taken_over survives a bounds change — the strip re-bottom-aligns to the new page rect', async () => {
    const { id, instance } = await createMountedAgentTab(manager, host, 'sess-realign')
    manager.setAgentControl('sess-realign', {})
    manager.setAgentControlState('sess-realign', 'taken_over')
    await Bun.sleep(1)

    manager.setEmbedBounds(id, { x: 4, y: 9, width: 220, height: 500 })
    expect(lastOverlayBounds(instance)).toEqual({ x: 4, y: 9 + 500 - 56, width: 220, height: 56 })
  })

  it('M1: the legacy popup shrinks to a bottom strip of the content area too', async () => {
    const id = manager.createInstance('legacy-strip', { show: false })
    manager.bindSession(id, 'sess-legacy-strip')
    const instance = (manager as any).instances.get(id)
    await awaitOverlayReady(instance)
    manager.setAgentControl('sess-legacy-strip', {}, { workspaceId: 'ws-a' })
    await Bun.sleep(1)

    // Operating: the full content area under the toolbar (mock window 1200×900).
    expect(lastOverlayBounds(instance)).toEqual({ x: 0, y: 48, width: 1200, height: 852 })

    manager.setAgentControlState('sess-legacy-strip', 'taken_over')
    await Bun.sleep(1)

    // The strip: 56px tall, bottom-aligned with the page rect
    // (y + height = 48 + 852 = 900), same x / width.
    expect(lastOverlayBounds(instance)).toEqual({ x: 0, y: 48 + 852 - 56, width: 1200, height: 56 })
  })

  it('M1: a tiny page rect clamps the strip to the rect height (never taller than the page)', async () => {
    const { instance } = await createMountedAgentTab(manager, host, 'sess-tiny')
    manager.setAgentControl('sess-tiny', {})
    manager.setAgentControlState('sess-tiny', 'taken_over')
    await Bun.sleep(1)

    manager.setEmbedBounds(instance.id, { x: 0, y: 0, width: 100, height: 30 })
    expect(lastOverlayBounds(instance)).toEqual({ x: 0, y: 0, width: 100, height: 30 })
  })
})

// ---------------------------------------------------------------------------
// U3b r1 (review M2): the overlay preload runtime guard.
// ---------------------------------------------------------------------------

describe('POO-265 U3b r1: overlay preload guard', () => {
  let manager: InstanceType<typeof BrowserPaneManager>
  let host: any

  beforeEach(() => {
    manager = new BrowserPaneManager()
    host = createdWindows[createdWindows.push(createMockWindow()) - 1]
    // The guard logs through mainLog.error (r2 review minor 3) — the logger
    // mock records into `mainLogErrors`.
    mainLogErrors.length = 0
  })

  afterEach(async () => {
    const { setOverlayPreloadPresentOverrideForTests } = await import('../overlay-preload-guard')
    setOverlayPreloadPresentOverrideForTests(null)
  })

  it('M2: a missing overlay preload means NO overlay view is allocated (no blind blocker)', async () => {
    const { setOverlayPreloadPresentOverrideForTests } = await import('../overlay-preload-guard')
    setOverlayPreloadPresentOverrideForTests(false)

    const id = manager.createAreaTab({ role: 'agent', workspaceId: 'ws-a', ownerSessionId: 'sess-guard', kind: 'web' })
    manager.bindAreaTab(id, 'sess-guard')
    expect(() => manager.embedInstance(id, host, { x: 0, y: 0, width: 300, height: 400 })).not.toThrow()

    const instance = (manager as any).instances.get(id)
    expect(instance.nativeOverlayView).toBeNull()
    // The failure is loud and explicit.
    expect(mainLogErrors.join('\n')).toContain('browser-overlay-preload.cjs is missing')
    // U3b r2 (review minor 3): and logged ONCE — every later state push hits
    // the same missing-artifact skip without re-logging.
    manager.setAgentControl('sess-guard', {})
    manager.setAgentControl('sess-guard', {})
    await Bun.sleep(1)
    expect(mainLogErrors.filter((line) => line.includes('browser-overlay-preload.cjs is missing'))).toHaveLength(1)
    // The page view is untouched — the tab still works.
    expect(host.addBrowserView).toHaveBeenCalledWith(instance.pageView)
    // The overlay IPC registry must not hold a dangling sender.
    expect((manager as any).overlayWebContentsById.size).toBe(0)
  })

  it('M2: a missing preload also skips the LEGACY popup overlay (page stays visible, not blocked)', async () => {
    const { setOverlayPreloadPresentOverrideForTests } = await import('../overlay-preload-guard')
    setOverlayPreloadPresentOverrideForTests(false)

    const id = manager.createInstance('legacy-guard', { show: false })
    const instance = (manager as any).instances.get(id)
    expect(instance.nativeOverlayView).toBeNull()
    expect(mainLogErrors.join('\n')).toContain('browser-overlay-preload.cjs is missing')
    // Page + toolbar still attach to the instance's OWN window (createInstance
    // builds it); only the (useless) overlay view is skipped.
    expect(instance.window._attachedViews.has(instance.pageView)).toBe(true)
    expect(instance.window._attachedViews.has(instance.toolbarView)).toBe(true)
    expect(instance.window._attachedViews.has(instance.nativeOverlayView)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// U3b r1 (review M4): agentControlActive = operating; agentControlMode rides
// along; requestDestroy only confirms while the assistant still holds the tab.
// ---------------------------------------------------------------------------

describe('POO-265 U3b r1: agentControlActive semantics (M4)', () => {
  let manager: InstanceType<typeof BrowserPaneManager>
  let host: any

  beforeEach(() => {
    manager = new BrowserPaneManager()
    host = createdWindows[createdWindows.push(createMockWindow()) - 1]
  })

  it('M4: DTO agentControlActive is true ONLY while operating; agentControlMode carries the state', async () => {
    const { instance } = await createMountedAgentTab(manager, host, 'sess-dto')
    manager.setAgentControl('sess-dto', {})

    let info = manager.listInstances().find((i) => i.id === instance.id)!
    expect(info.agentControlActive).toBe(true) // operating
    expect(info.agentControlMode).toBe('none')

    manager.setAgentControlState('sess-dto', 'taken_over')
    info = manager.listInstances().find((i) => i.id === instance.id)!
    expect(info.agentControlActive).toBe(false) // user holds the page
    expect(info.agentControlMode).toBe('taken_over')

    manager.setAgentControlState('sess-dto', 'stopped')
    info = manager.listInstances().find((i) => i.id === instance.id)!
    expect(info.agentControlActive).toBe(false) // stopped (徽标消失)
    expect(info.agentControlMode).toBe('stopped')

    manager.clearAgentControl('sess-dto')
    info = manager.listInstances().find((i) => i.id === instance.id)!
    expect(info.agentControlActive).toBe(false)
    expect(info.agentControlMode).toBeUndefined()
  })

  it('M4: requestDestroy confirms while operating or taken_over, NOT while stopped', async () => {
    const { instance } = await createMountedAgentTab(manager, host, 'sess-destroy')
    const dialog = (await import('electron') as any).dialog

    // Operating: confirmation fires.
    manager.setAgentControl('sess-destroy', {})
    dialog.showMessageBox.mockClear()
    let destroyed = manager.requestDestroy(instance.id)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    expect(await destroyed).toBe(true) // mock answers "close"

    // Re-create (destroyed above), taken_over: confirmation still fires — the
    // assistant still holds the tab this turn.
    const id2 = manager.createAreaTab({ role: 'agent', workspaceId: 'ws-a', ownerSessionId: 'sess-destroy', kind: 'web' })
    manager.bindAreaTab(id2, 'sess-destroy')
    manager.embedInstance(id2, host, { x: 0, y: 0, width: 300, height: 400 })
    manager.setAgentControl('sess-destroy', {})
    manager.setAgentControlState('sess-destroy', 'taken_over')
    dialog.showMessageBox.mockClear()
    destroyed = manager.requestDestroy(id2)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    expect(await destroyed).toBe(true)

    // Stopped: NO confirmation — the tab is already unlocked (Spec D8).
    const id3 = manager.createAreaTab({ role: 'agent', workspaceId: 'ws-a', ownerSessionId: 'sess-destroy', kind: 'web' })
    manager.bindAreaTab(id3, 'sess-destroy')
    manager.embedInstance(id3, host, { x: 0, y: 0, width: 300, height: 400 })
    manager.setAgentControl('sess-destroy', {})
    manager.setAgentControlState('sess-destroy', 'stopped')
    dialog.showMessageBox.mockClear()
    destroyed = manager.requestDestroy(id3)
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    expect(await destroyed).toBe(true)
  })

  it('M4: suspendOverlayForCapture suspends only while operating', async () => {
    const { instance } = await createMountedAgentTab(manager, host, 'sess-capture')
    const suspend = () => (manager as any).suspendOverlayForCapture(instance) as boolean

    manager.setAgentControl('sess-capture', {})
    expect(suspend()).toBe(true)

    manager.setAgentControlState('sess-capture', 'taken_over')
    expect(suspend()).toBe(false)

    manager.setAgentControlState('sess-capture', 'stopped')
    expect(suspend()).toBe(false)

    manager.clearAgentControl('sess-capture')
    expect(suspend()).toBe(false)
  })

  it('M4: invalid setAgentControlState modes are refused (closed set); all bound instances get the mode', async () => {
    const { instance: instanceA } = await createMountedAgentTab(manager, host, 'sess-multi')
    // A SECOND instance bound to the same session (another workspace mirror).
    const idB = manager.createAreaTab({ role: 'agent', workspaceId: 'ws-b', ownerSessionId: 'sess-multi', kind: 'web' })
    manager.bindAreaTab(idB, 'sess-multi')
    manager.embedInstance(idB, createdWindows[createdWindows.push(createMockWindow()) - 1], { x: 0, y: 0, width: 200, height: 200 })
    const instanceB = (manager as any).instances.get(idB)
    // `setAgentControl` still early-returns on its first match (pre-r1
    // behavior, out of this round's scope) — stamp the second mirror's control
    // directly so the transition has two active holders to walk.
    manager.setAgentControl('sess-multi', {})
    instanceB.agentControl = { active: true, sessionId: 'sess-multi', displayName: undefined, intent: undefined, mode: 'none' }
    // Garbage mode (cast: the wire is untrusted) must not touch anything.
    ;(manager as any).setAgentControlState('sess-multi', 'hijack')
    expect(instanceA.agentControl.mode).toBe('none')
    expect(instanceB.agentControl.mode).toBe('none')

    manager.setAgentControlState('sess-multi', 'taken_over')
    expect(instanceA.agentControl.mode).toBe('taken_over')
    expect(instanceB.agentControl.mode).toBe('taken_over')
  })
})
