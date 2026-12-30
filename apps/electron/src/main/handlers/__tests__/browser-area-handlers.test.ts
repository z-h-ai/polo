/**
 * POO-265 U2 — browserArea handler layer (Plan decision C).
 *
 * Covers:
 *  - the U2 request surface (list / openUrl / openNewTab / activateTab /
 *    closeTab / restoreClosedTab / moveTab / setCollapsed / setActiveSession /
 *    setAreaFocus / setControlSupported) is forwarded to the
 *    handler-deps-injected BrowserAreaManager double with TRANSPARENT
 *    arguments, and the caller workspace L = `ctx.workspaceId ??
 *    windowManager.getWorkspaceForWindow(ctx.webContentsId)` (decision B);
 *  - ownership validation: a locally-known session from another workspace is
 *    refused with a CODED error (decision B / canvas.ts precedent); a
 *    locally-unknown (e.g. remote-only) session opens its `(L, sessionId)`
 *    area in the CALLER workspace — the compound key makes another
 *    workspace's area unreachable, which the r1 real-manager tests pin;
 *  - openUrl scheme guard (r1 Minor1): only http(s) (`about:blank` allowed)
 *    passes BEFORE a tab is created — a blocked scheme is a coded
 *    HANDLER_ERROR, never a ghost tab;
 *  - payload typing (r1 Minor6): non-string session/tab ids fail with
 *    HANDLER_ERROR instead of a raw TypeError deep in the manager;
 *  - the broadcasts (STATE_CHANGED / REMOVED / FLASH_TAB) go to
 *    `{ to: 'all' }` — the renderer filters on the dual workspace ids;
 *  - `handlers/browser.ts` OPEN_REQUESTED forwards into
 *    `browserAreaManager.presentInstance(..., { openRequested: true })`
 *    BEFORE the legacy push (Plan decision C「回调先调 presentInstance，再推送」).
 */

import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { RPC_CHANNELS, type BrowserAreaInfo } from '@polo-ai/shared/protocol'

// POO-341: the canvasPane RELOAD gate resolves the EMBED-style owner window
// through BrowserWindow.getAllWindows — mutable so tests can stage a host.
const mockAllWindows: Array<{ webContents: { id: number }; isDestroyed: () => boolean }> = []

mock.module('electron', () => ({
  ipcMain: { handle: () => {}, on: () => {} },
  BrowserWindow: { getAllWindows: () => mockAllWindows },
  // The real BrowserAreaManager (r1 real-manager tests) imports `dialog`;
  // user-tab closes never reach it.
  dialog: { showMessageBox: async () => ({ response: 0 }) },
  // POO-265 U6: the real manager also reads `nativeTheme` (carrier window
  // background) and `app.getName()` (carrier title) at import/call time —
  // inert in these handler-level tests.
  nativeTheme: { shouldUseDarkColors: false },
  app: { getName: () => 'Polo AI' },
  // POO-265 U7: BPM (pulled in by the real-manager tests) imports Menu for
  // the area context menu; the templates are asserted in the BPM shortcuts
  // test file.
  Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
  shell: { openExternal: async () => {} },
  clipboard: { writeText: () => {} },
}))

// POO-265 U5: the canvas handlers load the genui trust-anchor module
// LAZILY at request time; intercept it here so the area-handler tests never
// pull genui's heavy dependency chain (webview-security et al).
// U5 r1 (review Minor1): the dataPath points at a REAL temp directory — the
// openCanvasTab gate now also requires the bundle FILE to exist (existsSync).
// POO-341 r1: an UNKNOWN session id throws — the transient shape the restore
// resolver must distinguish from a missing bundle file (review High-5).
const auditCalls: unknown[][] = []
let mockDataPath = '/tmp/mock-data'
mock.module('../genui', () => ({
  resolveTrustedSessionContext: (_ctx: unknown, _deps: unknown, sessionId: string) => {
    if (sessionId === 'unknown-session') throw new Error('session not found in storage')
    return {
      sessionPath: `/tmp/mock-session/${sessionId}`,
      dataPath: mockDataPath,
    }
  },
  auditGenUiAppPin: (_ctx: unknown, _deps: unknown, request: unknown) => {
    auditCalls.push([request])
    return Promise.resolve({ ok: true })
  },
}))

// The r1 real-manager tests import the real BrowserAreaManager, which pulls
// the file logger — keep it silent in tests.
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

type HandlerFn = (...args: unknown[]) => unknown
type Push = { channel: string; target: unknown; args: unknown[] }

interface Recorder {
  server: RpcServer
  handlers: Map<string, HandlerFn>
  pushes: Push[]
}

function makeServer(): Recorder {
  const handlers = new Map<string, HandlerFn>()
  const pushes: Push[] = []
  const server: RpcServer = {
    handle(channel, handler) {
      handlers.set(channel, handler as HandlerFn)
    },
    push(channel, target, ...args) {
      pushes.push({ channel, target, args })
    },
    async invokeClient() {},
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }
  return { server, handlers, pushes }
}

function makeAreaInfo(sessionId: string, workspaceId: string | null): BrowserAreaInfo {
  return {
    workspaceId,
    remoteWorkspaceId: null,
    sessionId,
    tabs: [{ id: 'tab-1', kind: 'web', role: 'user', title: 'Example', url: 'https://example.com' }],
    activeTabId: 'tab-1',
    collapsed: false,
    recentlyClosed: [],
    popout: null,
  }
}

function makeManagerStub(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    list: mock(() => []),
    openUrl: mock(() => makeAreaInfo('s1', 'ws-a')),
    openNewTab: mock(() => makeAreaInfo('s1', 'ws-a')),
    activateTab: mock(() => makeAreaInfo('s1', 'ws-a')),
    closeTab: mock(async () => makeAreaInfo('s1', 'ws-a')),
    restoreClosedTab: mock(() => makeAreaInfo('s1', 'ws-a')),
    moveTab: mock(() => makeAreaInfo('s1', 'ws-a')),
    setCollapsed: mock(() => makeAreaInfo('s1', 'ws-a')),
    setActiveSession: mock(() => undefined),
    hydrateAreaForSession: mock(() => null),
    setAreaFocus: mock(() => undefined),
    setControlSupported: mock(() => undefined),
    openFile: mock(() => ({ status: 'opened', tabId: 'tab-1', area: makeAreaInfo('s1', 'ws-a') })),
    onAreaChanged: mock((_cb: any) => {}),
    onAreaRemoved: mock((_cb: any) => {}),
    onFlashTab: mock((_cb: any) => {}),
    onFindRequested: mock((_cb: any) => {}),
    onFocusAddressRequested: mock((_cb: any) => {}),
    onZoomRequested: mock((_cb: any) => {}),
    onFileFallback: mock((_cb: any) => {}),
    presentInstance: mock(() => {}),
    ...overrides,
  }
}

function makeDeps(manager: Record<string, any>, sessionOverrides: Record<string, any> = {}): HandlerDeps {
  return {
    sessionManager: {
      getSession: mock(async (_id: string) => null),
      ...sessionOverrides,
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
      getWorkspaceForWindow: mock((_wcId: number) => 'ws-from-window'),
      getClientIdForWindow: mock(() => undefined),
    } as unknown as HandlerDeps['windowManager'],
    browserPaneManager: {} as HandlerDeps['browserPaneManager'],
    browserAreaManager: manager as unknown as NonNullable<HandlerDeps['browserAreaManager']>,
    oauthFlowStore: {} as HandlerDeps['oauthFlowStore'],
  }
}

const CTX = { clientId: 'c1', workspaceId: 'ws-a', webContentsId: 42 }

describe('browserArea handlers — request forwarding (decision C)', () => {
  let recorder: Recorder
  let manager: Record<string, any>

  beforeEach(() => {
    recorder = makeServer()
    manager = makeManagerStub()
  })

  it('LIST returns the manager mirror without any workspace filter (renderer dual-id filters)', async () => {
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    const areas = [makeAreaInfo('s1', 'ws-a'), makeAreaInfo('s2', 'ws-b')]
    manager.list = mock(() => areas)
    registerBrowserAreaHandlers(recorder.server, makeDeps(manager))

    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.LIST)!
    expect(handler(CTX)).toBe(areas)
  })

  it('openUrl forwards { url, workspaceId: L, sessionId, activation } transparently', async () => {
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    registerBrowserAreaHandlers(recorder.server, makeDeps(manager))

    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.OPEN_URL)!
    const input = { sessionId: 's1', url: 'https://example.com/x', activation: 'background' as const }
    await handler(CTX, input)
    expect(manager.openUrl).toHaveBeenCalledWith({ url: 'https://example.com/x', workspaceId: 'ws-a', sessionId: 's1', activation: 'background' })
  })

  it('a caller without ctx.workspaceId falls back to its window workspace mapping', async () => {
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    registerBrowserAreaHandlers(recorder.server, makeDeps(manager))

    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.OPEN_NEW_TAB)!
    await handler({ clientId: 'c1', workspaceId: null, webContentsId: 42 }, { sessionId: 's1' })
    expect(manager.openNewTab).toHaveBeenCalledWith({ workspaceId: 'ws-from-window', sessionId: 's1' })
  })

  it('each remaining request reaches the manager with the caller workspace stamped in', async () => {
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    registerBrowserAreaHandlers(recorder.server, makeDeps(manager))

    await recorder.handlers.get(RPC_CHANNELS.browserArea.ACTIVATE_TAB)!(CTX, { sessionId: 's1', tabId: 'tab-1' })
    expect(manager.activateTab).toHaveBeenCalledWith({ workspaceId: 'ws-a', sessionId: 's1', tabId: 'tab-1' })

    await recorder.handlers.get(RPC_CHANNELS.browserArea.CLOSE_TAB)!(CTX, { sessionId: 's1', tabId: 'tab-1' })
    expect(manager.closeTab).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'ws-a', sessionId: 's1', tabId: 'tab-1' }))

    await recorder.handlers.get(RPC_CHANNELS.browserArea.RESTORE_CLOSED_TAB)!(CTX, { sessionId: 's1' })
    expect(manager.restoreClosedTab).toHaveBeenCalledWith({ workspaceId: 'ws-a', sessionId: 's1' })

    await recorder.handlers.get(RPC_CHANNELS.browserArea.MOVE_TAB)!(CTX, { sessionId: 's1', tabId: 'tab-1', toIndex: 0 })
    expect(manager.moveTab).toHaveBeenCalledWith({ workspaceId: 'ws-a', sessionId: 's1', tabId: 'tab-1', toIndex: 0 })

    await recorder.handlers.get(RPC_CHANNELS.browserArea.SET_COLLAPSED)!(CTX, { sessionId: 's1', collapsed: true })
    expect(manager.setCollapsed).toHaveBeenCalledWith({ workspaceId: 'ws-a', sessionId: 's1', collapsed: true })

    await recorder.handlers.get(RPC_CHANNELS.browserArea.SET_ACTIVE_SESSION)!(CTX, { sessionId: 's1' })
    expect(manager.setActiveSession).toHaveBeenCalledWith({ workspaceId: 'ws-a', sessionId: 's1' })
    // POO-341 r1 (review High-1): the activation restore rides the same call.
    expect(manager.hydrateAreaForSession).toHaveBeenCalledWith({ workspaceId: 'ws-a', sessionId: 's1' })

    await recorder.handlers.get(RPC_CHANNELS.browserArea.SET_AREA_FOCUS)!(CTX, { sessionId: 's1', focused: true })
    expect(manager.setAreaFocus).toHaveBeenCalledWith({ workspaceId: 'ws-a', sessionId: 's1', focused: true })

    await recorder.handlers.get(RPC_CHANNELS.browserArea.SET_CONTROL_SUPPORTED)!(CTX, { sessionId: 's1', supported: true })
    expect(manager.setControlSupported).toHaveBeenCalledWith({ workspaceId: 'ws-a', sessionId: 's1', supported: true })
  })

  it('malformed payloads fail with the HANDLER_ERROR code', async () => {
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    registerBrowserAreaHandlers(recorder.server, makeDeps(manager))

    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.OPEN_URL)!
    let caught: any = null
    try {
      await handler(CTX, { sessionId: 's1' } as any)
    } catch (error) {
      caught = error
    }
    expect(caught?.code).toBe('HANDLER_ERROR')
  })

  it('r1 Minor6: non-string session/tab ids fail with HANDLER_ERROR — never a raw TypeError', async () => {
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    registerBrowserAreaHandlers(recorder.server, makeDeps(manager))

    // Evidence P2: `{}` or `123` used to slip through the truthiness check
    // and die as `TypeError: sessionKey.startsWith is not a function` inside
    // the manager.
    const cases = [
      [RPC_CHANNELS.browserArea.OPEN_URL, { sessionId: 123, url: 'https://example.com' }],
      [RPC_CHANNELS.browserArea.OPEN_URL, {}],
      [RPC_CHANNELS.browserArea.OPEN_NEW_TAB, { sessionId: 123 }],
      [RPC_CHANNELS.browserArea.OPEN_NEW_TAB, {}],
      [RPC_CHANNELS.browserArea.ACTIVATE_TAB, { sessionId: 123, tabId: 'tab-1' }],
      [RPC_CHANNELS.browserArea.ACTIVATE_TAB, { sessionId: 's1', tabId: 456 }],
      [RPC_CHANNELS.browserArea.CLOSE_TAB, { sessionId: 123, tabId: 'tab-1' }],
      [RPC_CHANNELS.browserArea.RESTORE_CLOSED_TAB, { sessionId: 123 }],
      [RPC_CHANNELS.browserArea.MOVE_TAB, { sessionId: 's1', tabId: 456, toIndex: 0 }],
      [RPC_CHANNELS.browserArea.SET_COLLAPSED, { sessionId: 123, collapsed: true }],
      [RPC_CHANNELS.browserArea.SET_ACTIVE_SESSION, { sessionId: {} }],
      [RPC_CHANNELS.browserArea.SET_AREA_FOCUS, { sessionId: 123, focused: true }],
      [RPC_CHANNELS.browserArea.SET_CONTROL_SUPPORTED, { sessionId: 123, supported: true }],
    ] as const
    for (const [channel, input] of cases) {
      const handler = recorder.handlers.get(channel)!
      let caught: any = null
      try {
        await handler(CTX, input as any)
      } catch (error) {
        caught = error
      }
      expect(caught?.code, `${channel} with ${JSON.stringify(input)}`).toBe('HANDLER_ERROR')
    }
    // The manager was never reached with a malformed id.
    expect(manager.openUrl).not.toHaveBeenCalled()
    expect(manager.activateTab).not.toHaveBeenCalled()
    expect(manager.closeTab).not.toHaveBeenCalled()
    expect(manager.restoreClosedTab).not.toHaveBeenCalled()
    expect(manager.moveTab).not.toHaveBeenCalled()
  })
})

describe('browserArea handlers — ownership validation (decision B)', () => {
  let recorder: Recorder
  let manager: Record<string, any>

  beforeEach(() => {
    recorder = makeServer()
    manager = makeManagerStub()
  })

  it('a locally-known session from ANOTHER workspace is refused with BROWSER_INSTANCE_NOT_OWNED', async () => {
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    const deps = makeDeps(manager, {
      getSession: mock(async (id: string) => (id === 's1' ? { id: 's1', workspaceId: 'ws-OTHER' } : null)),
    })
    registerBrowserAreaHandlers(recorder.server, deps)

    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.OPEN_URL)!
    let caught: any = null
    try {
      await handler(CTX, { sessionId: 's1', url: 'https://example.com' })
    } catch (error) {
      caught = error
    }
    expect(caught?.code).toBe('BROWSER_INSTANCE_NOT_OWNED')
    // The manager was never reached.
    expect(manager.openUrl).not.toHaveBeenCalled()
  })

  it('a locally-known session in the caller workspace passes', async () => {
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    const deps = makeDeps(manager, {
      getSession: mock(async (id: string) => (id === 's1' ? { id: 's1', workspaceId: 'ws-a' } : null)),
    })
    registerBrowserAreaHandlers(recorder.server, deps)

    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.OPEN_URL)!
    await handler(CTX, { sessionId: 's1', url: 'https://example.com' })
    expect(manager.openUrl).toHaveBeenCalled()
  })
})

describe('browserArea handlers — real-manager guarantees (r1 Minor2 / Minor1)', () => {
  /**
   * The old "remote-only session whose area lives in another workspace" test
   * passed only because the manager DOUBLE reported `{ workspaceId:
   * 'ws-OTHER' }` — a shape the real manager can never produce (areas are
   * keyed by the caller workspace). These tests wire the REAL
   * BrowserAreaManager behind the handlers and assert the actual guarantees.
   */
  async function setupRealManager() {
    const recorder = makeServer()
    const { BrowserAreaManager } = await import('../../browser-area-manager')
    let fakeTabCounter = 0
    const fakeBpm = {
      listInstances: () => [],
      navigate: async () => ({ url: '', title: '' }),
      createAreaTab: () => `tab-${++fakeTabCounter}`,
      activateAreaTab: () => {},
      destroyAreaTab: () => {},
      onSessionDestroyed: () => {},
      onAllDestroyed: () => {},
      onStateChange: () => {},
      onRemoved: () => {},
      onOpenRequested: () => {},
      isAutomaticPresentationEligible: () => true,
    }
    const manager = new BrowserAreaManager({
      browserPaneManager: fakeBpm as any,
      listWorkspaces: () => [{ id: 'ws-a' }, { id: 'ws-OTHER' }],
    })
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    registerBrowserAreaHandlers(recorder.server, makeDeps(manager as any))
    return { recorder, manager }
  }

  it('another workspace\'s area is unreachable: ACTIVATE/CLOSE/SET_COLLAPSED fail with HANDLER_ERROR and the area is untouched', async () => {
    const { recorder, manager } = await setupRealManager()
    // An area that lives in ANOTHER workspace (created via that workspace's
    // own id — the only way it can exist there).
    const foreign = manager.openUrl({ url: 'https://example.com/foreign', workspaceId: 'ws-OTHER', sessionId: 'sess-remote' })
    expect(foreign.workspaceId).toBe('ws-OTHER')

    const attempts = [
      [RPC_CHANNELS.browserArea.ACTIVATE_TAB, { sessionId: 'sess-remote', tabId: foreign.tabs[0].id }],
      [RPC_CHANNELS.browserArea.CLOSE_TAB, { sessionId: 'sess-remote', tabId: foreign.tabs[0].id }],
      [RPC_CHANNELS.browserArea.SET_COLLAPSED, { sessionId: 'sess-remote', collapsed: true }],
    ] as const
    for (const [channel, input] of attempts) {
      const handler = recorder.handlers.get(channel)!
      let caught: any = null
      try {
        await handler(CTX, input as any)
      } catch (error) {
        caught = error
      }
      // Fail-closed via the compound key — not via the deleted dead branch.
      expect(caught?.code).toBe('HANDLER_ERROR')
    }

    // The foreign area was never touched.
    const after = manager.list()
    expect(after).toHaveLength(1)
    expect(after[0].workspaceId).toBe('ws-OTHER')
    expect(after[0].tabs.map((t) => t.id)).toEqual([foreign.tabs[0].id])
    expect(after[0].collapsed).toBe(false)
  })

  it('openUrl for a locally-unknown session id creates the area in the CALLER workspace (Plan B remote-only sessions)', async () => {
    const { recorder, manager } = await setupRealManager()
    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.OPEN_URL)!
    // getSession → null: the session exists only on a remote server. The area
    // is created keyed by the caller's workspace, so its workspaceId IS L by
    // construction.
    const info = await handler(CTX, { sessionId: 'remote-sess', url: 'https://example.com' }) as BrowserAreaInfo
    expect(info.workspaceId).toBe('ws-a')
    expect(info.sessionId).toBe('remote-sess')
    expect(info.tabs).toHaveLength(1)
    expect(manager.list().map((a) => a.workspaceId)).toEqual(['ws-a'])
  })

  it('r1 Minor1: openUrl refuses non-http(s) schemes BEFORE any tab is created (no ghost tab)', async () => {
    const { recorder, manager } = await setupRealManager()
    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.OPEN_URL)!
    for (const url of ['file:///etc/hosts', 'javascript:alert(1)']) {
      let caught: any = null
      try {
        await handler(CTX, { sessionId: 'remote-sess', url })
      } catch (error) {
        caught = error
      }
      expect(caught?.code).toBe('HANDLER_ERROR')
    }
    // No tab, no area — the blocked open left nothing behind.
    expect(manager.list()).toHaveLength(0)
  })

  it('r2 N4: an all-whitespace url is rejected as HANDLER_ERROR — no empty-query search open', async () => {
    const { recorder, manager } = await setupRealManager()
    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.OPEN_URL)!
    // Whitespace-only input used to pass the truthiness check and resolve to
    // an empty-query search page (probe U1); the trim check refuses it.
    for (const url of ['   ', ' \t\r\n ']) {
      let caught: any = null
      try {
        await handler(CTX, { sessionId: 'remote-sess', url })
      } catch (error) {
        caught = error
      }
      expect(caught?.code, JSON.stringify(url)).toBe('HANDLER_ERROR')
    }
    // Nothing was opened — no ghost tab, no area.
    expect(manager.list()).toHaveLength(0)
  })

  it('r1 Minor1: openUrl accepts http(s) URLs and about:blank', async () => {
    const { recorder, manager } = await setupRealManager()
    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.OPEN_URL)!
    await handler(CTX, { sessionId: 's-unknown', url: 'https://example.com' })
    await handler(CTX, { sessionId: 's-unknown', url: 'http://example.com/x' })
    await handler(CTX, { sessionId: 's-unknown', url: 'about:blank' })
    expect(manager.list()[0].tabs).toHaveLength(3)
  })
})

describe('POO-341 r1 High-1: SET_ACTIVE_SESSION restores the persisted canvas tabs (real RPC handler)', () => {
  /**
   * Reopening a conversation sends ONLY setActiveSession — before the
   * hydrateAreaForSession hook, the restart restore (APPTAB-05) never ran
   * unless the user opened another tab first. These tests drive the REAL
   * handler → REAL BrowserAreaManager behind it, with the REAL persister
   * over an in-memory store (same isolation discipline as
   * browser-area-canvas-persistence.test.ts).
   */
  const APPS = [
    { appId: 'app-1', title: 'Weather Card', version: 3 },
    { appId: 'app-2', title: 'Chart' },
  ]

  async function setupWithPersister(loadThrowing = false) {
    const recorder = makeServer()
    const { BrowserAreaManager } = await import('../../browser-area-manager')
    const { createCanvasTabsPersister } = await import('../../browser-area-canvas-persistence')
    const fakeBpm = {
      listInstances: () => [],
      navigate: async () => ({ url: '', title: '' }),
      createAreaTab: () => `tab-${Math.random()}`,
      activateAreaTab: () => {},
      destroyAreaTab: () => {},
      onSessionDestroyed: () => {},
      onAllDestroyed: () => {},
      onStateChange: () => {},
      onRemoved: () => {},
      onOpenRequested: () => {},
      isAutomaticPresentationEligible: () => true,
    }
    const manager = new BrowserAreaManager({
      browserPaneManager: fakeBpm as any,
      listWorkspaces: () => [{ id: 'ws-a' }],
    })
    let config = { workspaces: [], activeWorkspaceId: null, activeSessionId: null, tabBrowser: { installedApps: [] } } as import('@polo-ai/shared/config/storage').StoredConfig
    const persister = createCanvasTabsPersister({
      debounceMs: 0,
      store: {
        read: () => config,
        write: (mutate) => { mutate(config) },
      },
    })
    manager.setCanvasTabsPersister(loadThrowing
      ? { save: () => {}, forget: () => {}, load: () => { throw new Error('disk gone') }, flushAll: () => {} }
      : persister)
    // The trusted restore resolver: same shape as the production seam
    // (createCanvasAppPathResolver) — derives a path per appId.
    manager.setCanvasAppPathResolver(({ appId }) => `/bundles/${appId}/index.html`)
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    registerBrowserAreaHandlers(recorder.server, makeDeps(manager as any))
    const writeRecord = (value: unknown) => {
      ;(config.tabBrowser ??= { installedApps: [] }).canvasTabsBySession = { 'ws-a::sess-1': value } as never
    }
    return { recorder, manager, writeRecord }
  }

  it('(a) a persisted record + ONLY setActiveSession → the area exists with its tabs, active tab and collapsed state, broadcast', async () => {
    const { recorder, writeRecord } = await setupWithPersister()
    // Simulate the previous run's state sitting in the config.
    writeRecord({ apps: APPS, activeAppId: 'app-2', collapsed: true, updatedAt: 42 })

    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.SET_ACTIVE_SESSION)!
    await expect(handler(CTX, { sessionId: 'sess-1' })).resolves.toBeUndefined()

    // The real manager behind the handler now holds the restored area.
    const list = (recorder.handlers.get(RPC_CHANNELS.browserArea.LIST)!() as BrowserAreaInfo[])
    expect(list).toHaveLength(1)
    const area = list[0]!
    expect(area.tabs.map((t) => t.id)).toEqual(['canvas:sess-1:app-1', 'canvas:sess-1:app-2'])
    expect(area.tabs[0]!.app).toMatchObject({ appId: 'app-1', indexPath: '/bundles/app-1/index.html', version: 3 })
    expect(area.activeTabId).toBe('canvas:sess-1:app-2')
    expect(area.collapsed).toBe(true)
    // An area event was broadcast (STATE_CHANGED to all renderers).
    const statePush = recorder.pushes.find((p) => p.channel === RPC_CHANNELS.browserArea.STATE_CHANGED)
    expect(statePush).toBeDefined()
    expect(statePush!.target).toEqual({ to: 'all' })
    expect(statePush!.args[0]).toMatchObject({ sessionId: 'sess-1', collapsed: true })
  })

  it('(b) no record → no area, no event', async () => {
    const { recorder } = await setupWithPersister()
    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.SET_ACTIVE_SESSION)!
    await expect(handler(CTX, { sessionId: 'sess-none' })).resolves.toBeUndefined()
    expect(recorder.handlers.get(RPC_CHANNELS.browserArea.LIST)!()).toHaveLength(0)
    expect(recorder.pushes.find((p) => p.channel === RPC_CHANNELS.browserArea.STATE_CHANGED)).toBeUndefined()
  })

  it('(c) a throwing persister → activation still succeeds, nothing created', async () => {
    const { recorder } = await setupWithPersister(true)
    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.SET_ACTIVE_SESSION)!
    await expect(handler(CTX, { sessionId: 'sess-1' })).resolves.toBeUndefined()
    expect(recorder.handlers.get(RPC_CHANNELS.browserArea.LIST)!()).toHaveLength(0)
    expect(recorder.pushes.find((p) => p.channel === RPC_CHANNELS.browserArea.STATE_CHANGED)).toBeUndefined()
  })
})

describe('browserArea handlers — broadcasts', () => {
  it('STATE_CHANGED / REMOVED / FLASH_TAB broadcast to all renderers', async () => {
    const recorder = makeServer()
    let areaCb: any = null
    let removedCb: any = null
    let flashCb: any = null
    const manager = makeManagerStub({
      onAreaChanged: mock((cb: any) => { areaCb = cb }),
      onAreaRemoved: mock((cb: any) => { removedCb = cb }),
      onFlashTab: mock((cb: any) => { flashCb = cb }),
      onFindRequested: mock((_cb: any) => {}),
      onFocusAddressRequested: mock((_cb: any) => {}),
      onZoomRequested: mock((_cb: any) => {}),
    })
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    registerBrowserAreaHandlers(recorder.server, makeDeps(manager))

    const area = makeAreaInfo('s1', 'ws-a')
    areaCb(area)
    removedCb({ workspaceId: 'ws-a', remoteWorkspaceId: null, sessionId: 's1' })
    flashCb({ workspaceId: 'ws-a', remoteWorkspaceId: null, sessionId: 's1', tabId: 'tab-1' })

    expect(recorder.pushes).toEqual([
      { channel: RPC_CHANNELS.browserArea.STATE_CHANGED, target: { to: 'all' }, args: [area] },
      { channel: RPC_CHANNELS.browserArea.REMOVED, target: { to: 'all' }, args: [{ workspaceId: 'ws-a', remoteWorkspaceId: null, sessionId: 's1' }] },
      { channel: RPC_CHANNELS.browserArea.FLASH_TAB, target: { to: 'all' }, args: [{ workspaceId: 'ws-a', remoteWorkspaceId: null, sessionId: 's1', tabId: 'tab-1' }] },
    ])
  })
})

describe('browserPane handler — OPEN_REQUESTED presents through the area manager first (decision C)', () => {
  it('calls presentInstance(info.id, host, reason, { openRequested: true }) BEFORE the legacy push', async () => {
    const recorder = makeServer()
    let openCb: any = null
    const manager = makeManagerStub()
    const bpm = {
      listInstances: () => [],
      onOpenRequested: mock((cb: any) => { openCb = cb }),
      onStateChange: mock((_cb: any) => {}),
      onRemoved: mock((_cb: any) => {}),
      onInteracted: mock((_cb: any) => {}),
      onElementPickerEvent: mock((_cb: any) => {}),
      onDownloadEvent: mock((_cb: any) => {}),
      // POO-265 U3b: the agent-control jump forward (not driven in this file).
      onAgentControlActivated: mock((_cb: any) => {}),
      onAreaShortcut: mock((_cb: any) => {}),
      onOpenLinkInNewTab: mock((_cb: any) => {}),
      onFindResult: mock((_cb: any) => {}),
    }
    const deps = makeDeps(manager)
    ;(deps as any).browserPaneManager = bpm
    // The clientId resolver must answer so the push path completes.
    ;(deps.windowManager as any).getClientIdForWindow = mock(() => 'client-1')

    const { registerBrowserHandlers } = await import('../browser')
    registerBrowserHandlers(recorder.server, deps)

    expect(openCb).toBeTypeOf('function')
    const info = {
      id: 'tab-1', url: 'https://example.com', title: 'Example', favicon: null,
      isLoading: false, canGoBack: false, canGoForward: false, boundSessionId: null,
      ownerType: 'manual' as const, ownerSessionId: null, isVisible: false,
      agentControlActive: false, themeColor: null, workspaceId: 'ws-a',
    }
    const host = { webContents: { id: 42 } }
    openCb(info, host, 'automatic')

    expect(manager.presentInstance).toHaveBeenCalledTimes(1)
    expect(manager.presentInstance).toHaveBeenCalledWith('tab-1', host, 'automatic', { openRequested: true })
    // The legacy push still happened, AFTER the present call.
    expect(recorder.pushes).toHaveLength(1)
    expect(recorder.pushes[0].channel).toBe(RPC_CHANNELS.browserPane.OPEN_REQUESTED)
    expect(recorder.pushes[0].target).toEqual({ to: 'client', clientId: 'client-1' })
  })

  it('presents even when no renderer client is connected (the push then throws, as before)', async () => {
    const recorder = makeServer()
    let openCb: any = null
    const manager = makeManagerStub()
    const bpm = {
      listInstances: () => [],
      onOpenRequested: mock((cb: any) => { openCb = cb }),
      onStateChange: mock((_cb: any) => {}),
      onRemoved: mock((_cb: any) => {}),
      onInteracted: mock((_cb: any) => {}),
      onElementPickerEvent: mock((_cb: any) => {}),
      onDownloadEvent: mock((_cb: any) => {}),
      // POO-265 U3b: the agent-control jump forward (not driven in this file).
      onAgentControlActivated: mock((_cb: any) => {}),
      onAreaShortcut: mock((_cb: any) => {}),
      onOpenLinkInNewTab: mock((_cb: any) => {}),
      onFindResult: mock((_cb: any) => {}),
    }
    const deps = makeDeps(manager)
    ;(deps as any).browserPaneManager = bpm
    ;(deps.windowManager as any).getClientIdForWindow = mock(() => undefined)

    const { registerBrowserHandlers } = await import('../browser')
    registerBrowserHandlers(recorder.server, deps)

    const info = {
      id: 'tab-1', url: 'https://example.com', title: 'Example', favicon: null,
      isLoading: false, canGoBack: false, canGoForward: false, boundSessionId: null,
      ownerType: 'manual' as const, ownerSessionId: null, isVisible: false,
      agentControlActive: false, themeColor: null, workspaceId: 'ws-a',
    }
    expect(() => openCb(info, { webContents: { id: 42 } }, 'focus')).toThrow('sidebar renderer is not connected')
    // The present happened before the throw — the area mirror still updated.
    expect(manager.presentInstance).toHaveBeenCalledTimes(1)
  })
})

describe('POO-265 U8 — browserArea.openFile handler + file-fallback broadcast', () => {
  it('openFile forwards { path, workspaceId: L, sessionId, activation } transparently', async () => {
    const recorder = makeServer()
    const manager = makeManagerStub()
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    registerBrowserAreaHandlers(recorder.server, makeDeps(manager))
    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.OPEN_FILE)
    expect(handler).toBeDefined()
    await handler!(CTX, { sessionId: 's1', path: '/tmp/x/page.html', activation: 'background' })
    expect(manager.openFile).toHaveBeenCalledWith({ path: '/tmp/x/page.html', workspaceId: 'ws-a', sessionId: 's1', activation: 'background' })
  })

  it('openFile requires string sessionId and path (HANDLER_ERROR, r1 Minor6 pattern)', async () => {
    const recorder = makeServer()
    const manager = makeManagerStub()
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    registerBrowserAreaHandlers(recorder.server, makeDeps(manager))
    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.OPEN_FILE)!
    await expect(handler!(CTX, { sessionId: 7, path: '/tmp/x.html' })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    await expect(handler!(CTX, { sessionId: 's1', path: '' })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    expect(manager.openFile).not.toHaveBeenCalled()
  })

  it('openFile forwards a ref-only request and the ref+path binding pair (POO-304 D4)', async () => {
    const recorder = makeServer()
    const manager = makeManagerStub()
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    registerBrowserAreaHandlers(recorder.server, makeDeps(manager))
    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.OPEN_FILE)!
    await handler!(CTX, { sessionId: 's1', ref: { type: 'project-file', id: 'as-1', version: 3 }, title: '需求.md' })
    expect(manager.openFile).toHaveBeenCalledWith({ sessionId: 's1', workspaceId: 'ws-a', ref: { type: 'project-file', id: 'as-1', version: 3 }, title: '需求.md', activation: undefined })
    await handler!(CTX, { sessionId: 's1', ref: { type: 'fact-entry', id: 'en-1' }, path: '/tmp/x/local.md' })
    expect(manager.openFile).toHaveBeenLastCalledWith(expect.objectContaining({ ref: { type: 'fact-entry', id: 'en-1' }, path: '/tmp/x/local.md' }))
  })

  it('openFile rejects an over-long path with a length message, not the missing-operand one (review P2 robustness)', async () => {
    const recorder = makeServer()
    const manager = makeManagerStub()
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    registerBrowserAreaHandlers(recorder.server, makeDeps(manager))
    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.OPEN_FILE)!
    const longPath = `/tmp/${'a'.repeat(4200)}.md`
    await expect(handler!(CTX, { sessionId: 's1', path: longPath })).rejects.toThrow(/too long/)
    expect(manager.openFile).not.toHaveBeenCalled()
  })

  it('openFile validates the ref SHAPE: id length, separators, version types (review P2 robustness)', async () => {
    const recorder = makeServer()
    const manager = makeManagerStub()
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    registerBrowserAreaHandlers(recorder.server, makeDeps(manager))
    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.OPEN_FILE)!
    const refBase = { type: 'project-file' as const, id: 'as-1' }
    // id length cap (≤128).
    await expect(handler!(CTX, { sessionId: 's1', ref: { ...refBase, id: 'a'.repeat(129) } })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    // id separators / traversal.
    await expect(handler!(CTX, { sessionId: 's1', ref: { ...refBase, id: 'as/1' } })).rejects.toThrow(/separator/)
    await expect(handler!(CTX, { sessionId: 's1', ref: { ...refBase, id: '../etc' } })).rejects.toThrow(/separator/)
    // version / refVersion: positive integer or null ONLY (review ruling —
    // objects, arrays, strings, 0, negatives and floats are refused).
    await expect(handler!(CTX, { sessionId: 's1', ref: { ...refBase, version: { evil: 1 } } })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    await expect(handler!(CTX, { sessionId: 's1', ref: { ...refBase, refVersion: ['a'] } })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    await expect(handler!(CTX, { sessionId: 's1', ref: { ...refBase, version: '3' } })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    await expect(handler!(CTX, { sessionId: 's1', ref: { ...refBase, version: 0 } })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    await expect(handler!(CTX, { sessionId: 's1', ref: { ...refBase, version: -2 } })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    await expect(handler!(CTX, { sessionId: 's1', ref: { ...refBase, version: 1.5 } })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    // The legal shapes still forward.
    await handler!(CTX, { sessionId: 's1', ref: { ...refBase, version: 3, refVersion: null } })
    expect(manager.openFile).toHaveBeenLastCalledWith(expect.objectContaining({ ref: { type: 'project-file', id: 'as-1', version: 3, refVersion: null } }))
    // productSpaceId / projectId: strings with the same cap.
    await expect(handler!(CTX, { sessionId: 's1', ref: { ...refBase, productSpaceId: 42 } })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    await expect(handler!(CTX, { sessionId: 's1', ref: { ...refBase, projectId: 'p'.repeat(129) } })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    // The single legal forward is all the manager ever saw.
    expect(manager.openFile).toHaveBeenCalledTimes(1)
  })

  it('openFile keeps the option type guards (title / relativeToSession / reveal)', async () => {
    const recorder = makeServer()
    const manager = makeManagerStub()
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    registerBrowserAreaHandlers(recorder.server, makeDeps(manager))
    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.OPEN_FILE)!
    await expect(handler!(CTX, { sessionId: 's1', path: '/tmp/x.md', title: 5 })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    await expect(handler!(CTX, { sessionId: 's1', path: '/tmp/x.md', relativeToSession: 'yes' })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    await expect(handler!(CTX, { sessionId: 's1', path: '/tmp/x.md', reveal: 1 })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    expect(manager.openFile).not.toHaveBeenCalled()
  })

  it('POO-366: rawPath wire guard — non-string / over-long refused, legal value forwarded, absent omitted', async () => {
    const recorder = makeServer()
    const manager = makeManagerStub()
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    registerBrowserAreaHandlers(recorder.server, makeDeps(manager))
    const handler = recorder.handlers.get(RPC_CHANNELS.browserArea.OPEN_FILE)!
    // Non-string and over-long rawPath fail CODED (same cap as `path`).
    await expect(handler!(CTX, { sessionId: 's1', path: '/tmp/x.md', rawPath: 42 })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    await expect(handler!(CTX, { sessionId: 's1', path: '/tmp/x.md', rawPath: `/tmp/${'a'.repeat(4200)}` })).rejects.toThrow(/at most 4096/)
    expect(manager.openFile).not.toHaveBeenCalled()
    // A legal rawPath forwards verbatim.
    await handler!(CTX, { sessionId: 's1', path: '/tmp/策划.md', rawPath: '/tmp/%E7%AD%96%E5%88%92.md' })
    expect(manager.openFile).toHaveBeenLastCalledWith(expect.objectContaining({
      path: '/tmp/策划.md',
      rawPath: '/tmp/%E7%AD%96%E5%88%92.md',
    }))
    // Backward compatible: an absent rawPath adds nothing to the wire.
    await handler!(CTX, { sessionId: 's1', path: '/tmp/x.md' })
    const lastCall = manager.openFile.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(lastCall).not.toHaveProperty('rawPath')
  })

  it('the FILE_FALLBACK broadcast goes to { to: "all" } (in-page trusted clicks have no RPC caller)', async () => {
    const recorder = makeServer()
    const manager = makeManagerStub()
    let fallbackCb: any = null
    manager.onFileFallback = mock((cb: any) => { fallbackCb = cb })
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    registerBrowserAreaHandlers(recorder.server, makeDeps(manager))
    expect(fallbackCb).not.toBeNull()
    fallbackCb({ workspaceId: 'ws-a', remoteWorkspaceId: null, sessionId: 's1', path: '/tmp/x/.env', reason: 'sensitive' })
    const push = recorder.pushes.find((p) => p.channel === RPC_CHANNELS.browserArea.FILE_FALLBACK)
    expect(push).toBeDefined()
    expect(push!.target).toEqual({ to: 'all' })
    expect(push!.args[0]).toMatchObject({ path: '/tmp/x/.env', reason: 'sensitive' })
  })
})

describe('POO-265 U5: canvas tab handlers (Spec D10)', () => {
  // indexPath matching the mocked resolveTrustedSessionContext dataPath —
  // exactly the generated artifact for this app id (POO-102 gate). U5 r1
  // (review Minor1): the gate also requires the bundle FILE to exist, so the
  // fixture lays a real bundle out under a per-test temp dataPath.
  let dataRoot: string
  const APP = { appId: 'app-1', title: 'Weather Card', indexPath: '', version: 3 }

  beforeEach(() => {
    dataRoot = mkdtempSync(join(tmpdir(), 'area-canvas-gate-'))
    mockDataPath = dataRoot
    const appDir = join(dataRoot, 'genui-apps', 'app-1')
    mkdirSync(appDir, { recursive: true })
    APP.indexPath = join(appDir, 'index.html')
    writeFileSync(APP.indexPath, '<html><body>app</body></html>', 'utf-8')
  })

  afterEach(() => {
    mockDataPath = '/tmp/mock-data'
    rmSync(dataRoot, { recursive: true, force: true })
  })

  async function setupCanvas(managerOverrides: Record<string, any> = {}) {
    const { server, handlers } = makeServer()
    const manager = makeManagerStub(managerOverrides)
    const { registerBrowserAreaHandlers } = await import('../browser-area')
    registerBrowserAreaHandlers(server, makeDeps(manager) as unknown as HandlerDeps)
    return handlers
  }

  it('openCanvasTab forwards { workspaceId: L, sessionId, app } and returns the fresh mirror', async () => {
    const manager = { openCanvasTab: mock(() => makeAreaInfo('sess-1', 'ws-a')) }
    const handlers = await setupCanvas(manager)
    const result = await handlers.get(RPC_CHANNELS.browserArea.OPEN_CANVAS_TAB)!(CTX, { sessionId: 'sess-1', app: APP })
    expect(manager.openCanvasTab).toHaveBeenCalledWith({ workspaceId: 'ws-a', sessionId: 'sess-1', app: APP })
    expect(result).toEqual(makeAreaInfo('sess-1', 'ws-a'))
  })

  it('openCanvasTab refuses a bundle path outside the session data dir (POO-102 gate)', async () => {
    const handlers = await setupCanvas()
    await expect(handlers.get(RPC_CHANNELS.browserArea.OPEN_CANVAS_TAB)!(CTX, {
      sessionId: 'sess-1',
      app: { ...APP, indexPath: '/somewhere/else/index.html' },
    })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
  })

  it('U5 r1 Minor1 (T2): a traversal appId is refused by the SHAPE gate before any tab is created', async () => {
    const manager = { openCanvasTab: mock(() => makeAreaInfo('sess-1', 'ws-a')) }
    const handlers = await setupCanvas(manager)
    // The traversal appId names its own escape path — the path-equality gate
    // alone would accept it; the appId shape check (canvasPane.embed's regex)
    // refuses it.
    const appId = '../../../../../../tmp/evil'
    const indexPath = join(dataRoot, 'genui-apps', appId, 'index.html')
    await expect(handlers.get(RPC_CHANNELS.browserArea.OPEN_CANVAS_TAB)!(CTX, {
      sessionId: 'sess-1',
      app: { appId, title: 'Evil', indexPath, version: 1 },
    })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    expect(manager.openCanvasTab).not.toHaveBeenCalled()
  })

  it('U5 r1 Minor1 (T4): a MISSING bundle file is refused before any tab is created', async () => {
    const manager = { openCanvasTab: mock(() => makeAreaInfo('sess-1', 'ws-a')) }
    const handlers = await setupCanvas(manager)
    // A well-shaped appId whose bundle was never written — the ghost tab the
    // pre-fix gate accepted.
    const indexPath = join(dataRoot, 'genui-apps', 'ghost-app', 'index.html')
    await expect(handlers.get(RPC_CHANNELS.browserArea.OPEN_CANVAS_TAB)!(CTX, {
      sessionId: 'sess-1',
      app: { appId: 'ghost-app', title: 'Ghost', indexPath, version: 1 },
    })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    expect(manager.openCanvasTab).not.toHaveBeenCalled()
  })

  it('openCanvasTab validates the payload BEFORE anything else: string sessionId + app shape', async () => {
    const handlers = await setupCanvas()
    await expect(handlers.get(RPC_CHANNELS.browserArea.OPEN_CANVAS_TAB)!({}, { sessionId: 42, app: APP })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    await expect(handlers.get(RPC_CHANNELS.browserArea.OPEN_CANVAS_TAB)!({}, { sessionId: 'sess-1', app: { appId: 'a', title: 't' } })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    await expect(handlers.get(RPC_CHANNELS.browserArea.OPEN_CANVAS_TAB)!({}, { sessionId: 'sess-1', app: { ...APP, version: 0 } })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    // (the stub's call recorder is scoped per setup — the three rejections above ran against fresh stubs)
  })

  it('pinCanvasTab forwards the audit into genui.auditGenUiAppPin with the derived pinnedAppId', async () => {
    auditCalls.length = 0
    const handlers = await setupCanvas()
    // The audit core lives in handlers/genui.ts (loaded lazily by the
    // handler); its result passes through verbatim.
    const result = await handlers.get(RPC_CHANNELS.browserArea.PIN_CANVAS_TAB)!(CTX, { sessionId: 'sess-1', app: APP })
    // The audit core (the genui.AUDIT_APP_PIN body) receives the request with
    // the DERIVED pinnedAppId — the flow is forwarded, not changed — and its
    // result passes through verbatim.
    expect(auditCalls).toEqual([[
      { sessionId: 'sess-1', appId: APP.appId, title: APP.title, indexPath: APP.indexPath, version: APP.version, pinnedAppId: 'gen-ui-app-app-1' },
    ]])
    expect(result).toEqual({ ok: true })
    auditCalls.length = 0
  })

  it('pinCanvasTab validates the payload shape first', async () => {
    const handlers = await setupCanvas()
    await expect(handlers.get(RPC_CHANNELS.browserArea.PIN_CANVAS_TAB)!({}, { sessionId: 'sess-1', app: {} })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
    await expect(handlers.get(RPC_CHANNELS.browserArea.PIN_CANVAS_TAB)!({}, { sessionId: '', app: APP })).rejects.toMatchObject({ code: 'HANDLER_ERROR' })
  })
})

describe('POO-341: canvasPane.RELOAD gate (handlers/canvas.ts)', () => {
  // Same fixture discipline as the U5 block above: the dataPath points at a
  // REAL temp dir and the bundle file must exist (the EMBED-style gate).
  let dataRoot: string
  const APP = { appId: 'app-1', title: 'Weather Card', indexPath: '', version: 3 }

  beforeEach(() => {
    dataRoot = mkdtempSync(join(tmpdir(), 'canvas-reload-gate-'))
    mockDataPath = dataRoot
    const appDir = join(dataRoot, 'genui-apps', 'app-1')
    mkdirSync(appDir, { recursive: true })
    APP.indexPath = join(appDir, 'index.html')
    writeFileSync(APP.indexPath, '<html><body>app</body></html>', 'utf-8')
    // A SECOND, real bundle — the "foreign app" fixture for the identity gate.
    const otherDir = join(dataRoot, 'genui-apps', 'app-2')
    mkdirSync(otherDir, { recursive: true })
    writeFileSync(join(otherDir, 'index.html'), '<html><body>other</body></html>', 'utf-8')
    // The RELOAD gate resolves the owner window exactly like EMBED: the
    // caller's window must map to ctx.workspaceId.
    mockAllWindows.length = 0
    mockAllWindows.push({ webContents: { id: CTX.webContentsId }, isDestroyed: () => false })
  })

  afterEach(() => {
    mockDataPath = '/tmp/mock-data'
    rmSync(dataRoot, { recursive: true, force: true })
    mockAllWindows.length = 0
  })

  async function setupReload(managerOverrides: Record<string, any> = {}) {
    const { server, handlers } = makeServer()
    const manager = {
      embed: mock(async () => {}),
      reload: mock(() => {}),
      assertOwner: mock(() => undefined),
      onStateChanged: mock((_cb: unknown) => {}),
      ...managerOverrides,
    }
    const { registerCanvasPaneHandlers } = await import('../canvas')
    const deps = makeDeps(manager as unknown as Record<string, any>)
    const getWorkspaceForWindow = mock((_wcId: number) => 'ws-a')
    ;(deps.windowManager as any).getWorkspaceForWindow = getWorkspaceForWindow
    // canvasPane handlers consume deps.canvasPopupManager, not browserAreaManager.
    ;(deps as any).canvasPopupManager = manager
    registerCanvasPaneHandlers(server, deps as unknown as HandlerDeps)
    return { manager, handlers, getWorkspaceForWindow }
  }

  it('a matching bundle identity forwards reload(sessionId, app) to the manager', async () => {
    const { manager, handlers } = await setupReload()
    await handlers.get(RPC_CHANNELS.canvasPane.RELOAD)!(CTX, 'sess-1', APP)
    expect(manager.reload).toHaveBeenCalledWith('sess-1', APP)
  })

  it('a bundle path OUTSIDE the session data dir is refused before the manager sees it', async () => {
    const { manager, handlers } = await setupReload()
    await expect(handlers.get(RPC_CHANNELS.canvasPane.RELOAD)!(CTX, 'sess-1', { ...APP, indexPath: '/somewhere/else/index.html' })).rejects.toThrow('Canvas bundle identity mismatch')
    expect(manager.reload).not.toHaveBeenCalled()
  })

  it('a traversal appId is refused by the SHAPE gate before any path comparison', async () => {
    const { manager, handlers } = await setupReload()
    const appId = '../../../../../../tmp/evil'
    await expect(handlers.get(RPC_CHANNELS.canvasPane.RELOAD)!(CTX, 'sess-1', { ...APP, appId, indexPath: join(dataRoot, 'genui-apps', appId, 'index.html') })).rejects.toThrow('Canvas bundle identity mismatch')
    expect(manager.reload).not.toHaveBeenCalled()
  })

  it('a FOREIGN app\'s bundle path is refused — the appId and the path must name the same app', async () => {
    const { manager, handlers } = await setupReload()
    const foreignPath = join(dataRoot, 'genui-apps', 'app-2', 'index.html')
    await expect(handlers.get(RPC_CHANNELS.canvasPane.RELOAD)!(CTX, 'sess-1', { ...APP, indexPath: foreignPath })).rejects.toThrow('Canvas bundle identity mismatch')
    expect(manager.reload).not.toHaveBeenCalled()
  })

  it('a caller whose window does not map to ctx.workspaceId is refused (EMBED ownership check)', async () => {
    const { manager, handlers } = await setupReload()
    mockAllWindows.length = 0 // no host window at all
    await expect(handlers.get(RPC_CHANNELS.canvasPane.RELOAD)!(CTX, 'sess-1', APP)).rejects.toThrow('Canvas owner window is unavailable')
    expect(manager.reload).not.toHaveBeenCalled()
  })

  it('r1 Medium-3: a window mapped to ANOTHER workspace is refused before the manager sees anything', async () => {
    const { manager, handlers, getWorkspaceForWindow } = await setupReload()
    // The sender's window belongs to a different workspace than ctx claims.
    ;(getWorkspaceForWindow as any).mockImplementation(() => 'ws-OTHER')
    await expect(handlers.get(RPC_CHANNELS.canvasPane.RELOAD)!(CTX, 'sess-1', APP)).rejects.toThrow('Canvas owner window is unavailable')
    expect(manager.reload).not.toHaveBeenCalled()
    expect(manager.assertOwner).not.toHaveBeenCalled()
  })

  it('r1 Medium-3: an UNKNOWN session is refused — the trusted context resolution throws', async () => {
    const { manager, handlers } = await setupReload()
    // The mocked genui module throws for 'unknown-session' (the transient
    // unresolved-context shape) — RELOAD must not swallow it.
    await expect(handlers.get(RPC_CHANNELS.canvasPane.RELOAD)!({ ...CTX, workspaceId: 'ws-a' }, 'unknown-session', { ...APP, indexPath: '/bundles/unknown-session/app-1/index.html' })).rejects.toThrow('session not found in storage')
    expect(manager.reload).not.toHaveBeenCalled()
    expect(manager.assertOwner).not.toHaveBeenCalled()
  })

  it('r1 Medium-3: assertOwner runs before the reload with the sender host, caller workspace and appId pinned', async () => {
    const { manager, handlers } = await setupReload()
    await handlers.get(RPC_CHANNELS.canvasPane.RELOAD)!(CTX, 'sess-1', APP)
    // The SAME ownership check EMBED gets through mountToHost, called
    // explicitly: (sessionId, sender webContents id, ctx.workspaceId, appId).
    expect(manager.assertOwner).toHaveBeenCalledWith('sess-1', CTX.webContentsId, 'ws-a', 'app-1')
    // The reload only ran because the gate passed (assertOwner resolved).
    expect(manager.reload).toHaveBeenCalledWith('sess-1', APP)
    expect(manager.reload).toHaveBeenCalledTimes(1)
  })

  it('r1 Medium-3: an assertOwner rejection aborts the reload', async () => {
    const { manager, handlers } = await setupReload({
      assertOwner: mock(() => { throw new Error('Canvas belongs to another window or workspace') }),
    })
    await expect(handlers.get(RPC_CHANNELS.canvasPane.RELOAD)!(CTX, 'sess-1', APP)).rejects.toThrow('Canvas belongs to another window or workspace')
    expect(manager.reload).not.toHaveBeenCalled()
  })

  it('a malformed payload (missing appId / indexPath / sessionId) is refused', async () => {
    const { manager, handlers } = await setupReload()
    await expect(handlers.get(RPC_CHANNELS.canvasPane.RELOAD)!(CTX, 'sess-1', { title: 'x' })).rejects.toThrow('Invalid canvas reload request')
    await expect(handlers.get(RPC_CHANNELS.canvasPane.RELOAD)!(CTX, 'sess-1', { appId: 'app-1', title: 'x' })).rejects.toThrow('Invalid canvas reload request')
    await expect(handlers.get(RPC_CHANNELS.canvasPane.RELOAD)!(CTX, '', APP)).rejects.toThrow('Invalid canvas reload request')
    expect(manager.reload).not.toHaveBeenCalled()
  })
})
