/**
 * POO-265 U3b — the D8 置灰 main-process side in handlers/browser.ts.
 *
 * Plan decision E「D8 置灰」(second bullet): the USER's browserPane
 * navigate / goBack / goForward / reload handlers refuse a tab the assistant
 * is currently operating (`agentControl.active && mode === 'none'`) with a
 * CODED error (`BROWSER_AGENT_OPERATING`). The assistant's own calls go
 * through the capability channel (`dispatchCapability` → `perform`) and are
 * deliberately NOT gated.
 *
 * U3b r1 (review minor 8): the "gate does not bind the assistant path" and
 * "taken-over passes" cases now run against a REAL BrowserPaneManager —
 * `isAssistantOperating` is the true manager predicate (not a stub), and the
 * capability channel really dispatches (`__browser:invoke` →
 * dispatchCapability) once per test instead of only asserting structure.
 * Harness mirrors `browser-pane-manager.agent-overlay.test.ts`.
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'

const createdWindows: Array<any & { _opts?: any }> = []
const createdViews: any[] = []
const ipcHandlers = new Map<string, Function>()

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
    restore: mock(() => {}),
    show: mock(() => {}),
    showInactive: mock(() => {}),
    setWindowButtonVisibility: mock((_visible: boolean) => {}),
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

function createMockWindowManager() {
  const managed: Array<{ window: any; workspaceId: string }> = []
  return {
    managed,
    add(win: any, workspaceId = 'ws-a'): void {
      managed.push({ window: win, workspaceId })
    },
    getAllWindows: mock(() => managed.filter((m) => !m.window.isDestroyed())),
    getFocusedWindow: mock(() => null),
    getWorkspaceForWindow: mock((_wcId: number) => 'ws-a'),
    getWindowByWorkspace: mock((_workspaceId: string) => undefined),
    getWindowByWebContentsId: mock((_wcId: number) => undefined),
  }
}

mock.module('electron', () => ({
  dialog: { showMessageBox: mock(async () => ({ response: 1 })) },
  app: {
    getPath: mock((name: string) => `/tmp/mock-${name}`),
    on: mock(() => {}),
    emit: mock(() => {}),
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

mock.module('../../logger', () => {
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

mock.module('../../browser-cdp', () => ({
  BrowserCDP: class MockBrowserCDP {
    detach = mock(() => {})
    getAccessibilitySnapshot = mock(async () => ({ url: '', title: '', nodes: [] }))
    getViewportMetrics = mock(async () => ({ width: 1200, height: 900, dpr: 2, scrollX: 0, scrollY: 0 }))
    inspectAction = mock(async () => ({}))
    withActionGuard = mock((_check: unknown, dispatch: () => Promise<unknown>) => dispatch())
    beforeActionInput = mock(async () => {})
  },
}))

const { BrowserPaneManager } = await import('../../browser-pane-manager')
const { registerBrowserHandlers } = await import('../browser')

const { setupI18n, i18n } = await import('@polo-ai/shared/i18n')
setupI18n()
i18n.changeLanguage('en')

type HandlerFn = (...args: unknown[]) => unknown

function makeServer(): { server: RpcServer; handlers: Map<string, HandlerFn> } {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) {
      handlers.set(channel, handler as HandlerFn)
    },
    push() {},
    async invokeClient() {},
    hasClientCapability() {
      return false
    },
    findClientsWithCapability() {
      return []
    },
  }
  return { server, handlers }
}

function makePaneManagerStub(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    navigate: mock(async () => ({})),
    goBack: mock(async () => ({})),
    goForward: mock(async () => ({})),
    reload: mock(() => {}),
    stop: mock(() => {}),
    isAssistantOperating: mock(() => false),
    onOpenRequested: mock((_cb: any) => {}),
    onStateChange: mock((_cb: any) => {}),
    onRemoved: mock((_cb: any) => {}),
    onInteracted: mock((_cb: any) => {}),
    onElementPickerEvent: mock((_cb: any) => {}),
    onDownloadEvent: mock((_cb: any) => {}),
    onAgentControlActivated: mock((_cb: any) => {}),
    // U7 merge follow-up (U9): registerBrowserHandlers also subscribes the
    // U7 seams — the stub must carry them or every stub-based test throws at
    // registration.
    onAreaShortcut: mock((_cb: any) => {}),
    onOpenLinkInNewTab: mock((_cb: any) => {}),
    onFindResult: mock((_cb: any) => {}),
    ...overrides,
  }
}

function makeDeps(paneManager: Record<string, any>, areaManager?: Record<string, any>): HandlerDeps {
  return {
    sessionManager: {
      getSession: mock(async (_id: string) => null),
    } as unknown as HandlerDeps['sessionManager'],
    platform: {
      appRootPath: '',
      resourcesPath: '',
      isPackaged: false,
      appVersion: '0.0.0-test',
      isDebugMode: false,
      logger: console,
      imageProcessor: {
        getMetadata: async () => null,
        process: async () => Buffer.from(''),
      },
    },
    windowManager: {
      getWorkspaceForWindow: mock((_wcId: number) => 'ws-a'),
      getClientIdForWindow: mock(() => undefined),
    } as unknown as HandlerDeps['windowManager'],
    browserPaneManager: paneManager as unknown as HandlerDeps['browserPaneManager'],
    browserAreaManager: areaManager as unknown as NonNullable<HandlerDeps['browserAreaManager']>,
    oauthFlowStore: {} as HandlerDeps['oauthFlowStore'],
  }
}

const CTX = { clientId: 'c1', workspaceId: 'ws-a', webContentsId: 42 }

async function awaitOverlayReady(instance: any): Promise<void> {
  for (let i = 0; i < 50 && !instance.nativeOverlayReady; i++) {
    await Bun.sleep(1)
  }
  expect(instance.nativeOverlayReady).toBe(true)
}

async function createMountedAgentTab(manager: any, host: any, sessionId = 'sess-a') {
  const id = manager.createAreaTab({ role: 'agent', workspaceId: 'ws-a', ownerSessionId: sessionId, kind: 'web' })
  manager.bindAreaTab(id, sessionId)
  manager.embedInstance(id, host, { x: 10, y: 20, width: 300, height: 400 })
  const instance = (manager as any).instances.get(id)
  await awaitOverlayReady(instance)
  return { id, instance }
}

function fresh() {
  const manager = new BrowserPaneManager()
  const host = createdWindows[createdWindows.push(createMockWindow()) - 1]
  return { manager, host }
}

describe('POO-265 U3b: D8 gating in handlers/browser.ts (stub manager)', () => {
  let recorder: { server: RpcServer; handlers: Map<string, HandlerFn> }
  let paneManager: Record<string, any>

  beforeEach(() => {
    createdWindows.length = 0
    createdViews.length = 0
    ipcHandlers.clear()
    recorder = makeServer()
    paneManager = makePaneManagerStub()
  })

  it('navigate refuses an assistant-operated tab with the coded BROWSER_AGENT_OPERATING error', async () => {
    paneManager.isAssistantOperating = mock(() => true)
    registerBrowserHandlers(recorder.server, makeDeps(paneManager))

    const handler = recorder.handlers.get(RPC_CHANNELS.browserPane.NAVIGATE)!
    let caught: any = null
    try {
      await handler(CTX, 'inst-1', 'https://example.com')
    } catch (error) {
      caught = error
    }
    expect(caught?.code).toBe('BROWSER_AGENT_OPERATING')
    expect(paneManager.navigate).not.toHaveBeenCalled()
  })

  it('goBack / goForward / reload refuse an assistant-operated tab with the same code', async () => {
    paneManager.isAssistantOperating = mock(() => true)
    registerBrowserHandlers(recorder.server, makeDeps(paneManager))

    for (const [channel, ...args] of [
      [RPC_CHANNELS.browserPane.GO_BACK, 'inst-1'],
      [RPC_CHANNELS.browserPane.GO_FORWARD, 'inst-1'],
      [RPC_CHANNELS.browserPane.RELOAD, 'inst-1'],
    ] as Array<[string, ...string[]]>) {
      let caught: any = null
      try {
        await recorder.handlers.get(channel)!(CTX, ...args)
      } catch (error) {
        caught = error
      }
      expect(caught?.code, channel).toBe('BROWSER_AGENT_OPERATING')
    }
    expect(paneManager.goBack).not.toHaveBeenCalled()
    expect(paneManager.goForward).not.toHaveBeenCalled()
    expect(paneManager.reload).not.toHaveBeenCalled()
  })

  it('STOP is intentionally not gated — it still reaches the manager', async () => {
    registerBrowserHandlers(recorder.server, makeDeps(paneManager))

    recorder.handlers.get(RPC_CHANNELS.browserPane.STOP)!(CTX, 'inst-1')
    expect(paneManager.stop).toHaveBeenCalledWith('inst-1')
    expect(paneManager.isAssistantOperating).toHaveBeenCalledTimes(0)
  })

  it('U6U7-r1 seam gap 3 (U9): onOpenLinkInNewTab routes polo-file: payloads to openFileForTab, http(s) to openUrl', () => {
    let linkCb: ((payload: { instanceId: string; workspaceId: string | null; sessionId: string | null; url: string }) => void) | null = null
    const pane = makePaneManagerStub({
      onOpenLinkInNewTab: mock((cb: typeof linkCb) => { linkCb = cb }),
    })
    const areaManager = {
      openFileForTab: mock((_tabId: string, _path: string) => true),
      openUrl: mock((_input: unknown) => ({})),
    }
    registerBrowserHandlers(recorder.server, makeDeps(pane, areaManager as any))
    expect(linkCb).not.toBeNull()

    // A local link (right-clicked in a rendered file tab): FILE tab, decoded
    // path — never a web tab the whitelist would strand empty.
    linkCb!({ instanceId: 'browser-7', workspaceId: 'ws-a', sessionId: 'sess-a', url: 'polo-file://local/site/other.html' })
    expect((areaManager.openFileForTab as any).mock.calls).toEqual([['browser-7', '/site/other.html']])
    expect((areaManager.openUrl as any).mock.calls).toEqual([])

    // An http(s) link keeps the Spec D3 conversation-link orchestration.
    linkCb!({ instanceId: 'browser-7', workspaceId: 'ws-a', sessionId: 'sess-a', url: 'https://example.com/next' })
    expect((areaManager.openUrl as any).mock.calls).toEqual([[{ url: 'https://example.com/next', workspaceId: 'ws-a', sessionId: 'sess-a', activation: 'active' }]])
    expect((areaManager.openFileForTab as any).mock.calls.length).toBe(1)
  })

  it('onAgentControlActivated forwards into presentInstance(id, host, automatic) — once per registration', async () => {
    const areaManager = {
      presentInstance: mock(() => {}),
    }
    registerBrowserHandlers(recorder.server, makeDeps(paneManager, areaManager))

    expect(paneManager.onAgentControlActivated).toHaveBeenCalledTimes(1)
    const registered = (paneManager.onAgentControlActivated as any).mock.calls[0][0] as (id: string, host: unknown) => void
    registered('inst-9', { fake: 'host' })
    expect(areaManager.presentInstance).toHaveBeenCalledWith('inst-9', { fake: 'host' }, 'automatic')
  })
})

// ---------------------------------------------------------------------------
// U3b r1 (review minor 8): the same gate against a REAL BrowserPaneManager —
// the taken-over/stopped pass-through uses the true isAssistantOperating
// predicate, and the capability channel really dispatches through
// dispatchCapability (registerCapabilityIpc → __browser:invoke).
// ---------------------------------------------------------------------------

describe('POO-265 U3b r1: D8 gating against the REAL pane manager', () => {
  beforeEach(() => {
    createdWindows.length = 0
    createdViews.length = 0
    ipcHandlers.clear()
  })

  it('a taken-over or stopped tab passes the gate through the REAL predicate — the user navigates', async () => {
    const { manager, host } = fresh()
    const { id, instance } = await createMountedAgentTab(manager, host)
    const { server, handlers } = makeServer()
    registerBrowserHandlers(server, makeDeps(manager as any))
    manager.setAgentControl('sess-a', {})
    // Operating: the gate bites (real predicate → true).
    expect(manager.isAssistantOperating(id)).toBe(true)
    let caught: any = null
    try {
      await handlers.get(RPC_CHANNELS.browserPane.NAVIGATE)!(CTX, id, 'https://example.com/while-operating')
    } catch (error) {
      caught = error
    }
    expect(caught?.code).toBe('BROWSER_AGENT_OPERATING')

    const loadURL = instance.pageView.webContents.loadURL as any
    for (const [mode, url] of [
      ['taken_over', 'https://example.com/taken'],
      ['stopped', 'https://example.com/stopped'],
    ] as const) {
      manager.setAgentControlState('sess-a', mode)
      // The REAL manager predicate — not a stub — must report not-operating.
      expect(manager.isAssistantOperating(id)).toBe(false)
      const before = loadURL.mock.calls.length
      await handlers.get(RPC_CHANNELS.browserPane.NAVIGATE)!(CTX, id, url)
      expect(loadURL.mock.calls.length, mode).toBeGreaterThan(before)
      expect(loadURL.mock.calls.at(-1)?.[0], mode).toBe(url)
    }
  })

  it('the capability channel really drives an OPERATING tab the user gate refuses (dispatchCapability runs)', async () => {
    const { manager, host } = fresh()
    manager.setWindowManager(createMockWindowManager() as any)
    manager.registerCapabilityIpc()
    const cap = (method: string, args: unknown[]) =>
      ipcHandlers.get('__browser:invoke')!({ sender: { id: 1 } }, { v: 1, method, workspaceId: 'ws-a', sessionId: 'sess-a', args })

    // The server's tool_start order: getOrCreateForSession → setAgentControl.
    const id = (await cap('getOrCreateForSession', ['sess-a', undefined])) as string
    manager.embedInstance(id, host, { x: 10, y: 20, width: 300, height: 400 })
    const instance = (manager as any).instances.get(id)
    await cap('setAgentControl', ['sess-a', { displayName: 'Browser', intent: 'research' }])
    expect(manager.isAssistantOperating(id)).toBe(true)

    const { server, handlers } = makeServer()
    registerBrowserHandlers(server, makeDeps(manager as any))
    const loadURL = instance.pageView.webContents.loadURL as any

    // The user gate refuses the SAME tab...
    let caught: any = null
    try {
      await handlers.get(RPC_CHANNELS.browserPane.NAVIGATE)!(CTX, id, 'https://example.com/user')
    } catch (error) {
      caught = error
    }
    expect(caught?.code).toBe('BROWSER_AGENT_OPERATING')
    expect(loadURL.mock.calls.some((call: any[]) => call[0] === 'https://example.com/user')).toBe(false)

    // ...while the capability channel (the assistant's path) really navigates.
    const before = loadURL.mock.calls.length
    await cap('navigate', [id, 'https://example.com/agent'])
    expect(loadURL.mock.calls.length).toBeGreaterThan(before)
    expect(loadURL.mock.calls.at(-1)?.[0]).toBe('https://example.com/agent')
  })
})
