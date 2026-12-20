import { describe, expect, it, mock, beforeEach } from 'bun:test'

// Electron / heavyweight-module mocks — same pattern as
// deep-link-callback-bridge.test.ts. The mutable `focusedWindow` lets each
// test control what BrowserWindow.getFocusedWindow() reports.
let focusedWindow: {
  isDestroyed: () => boolean
  webContents: { isDestroyed: () => boolean; id: number }
} | null = null

const appListeners = new Map<string, Array<(...args: unknown[]) => void>>()
const appOn = mock((name: string, handler: (...args: unknown[]) => void) => {
  const handlers = appListeners.get(name) ?? []
  handlers.push(handler)
  appListeners.set(name, handlers)
})
const menuSetApplicationMenu = mock(() => {})
// Captures every template handed to Menu.buildFromTemplate so tests can
// assert on the built menu items (accelerators, visibility, clicks).
const builtTemplates: Array<Record<string, unknown>[]> = []

// POO-391 review-A H1: the zoom items' clicks route through the ui-zoom
// executor — mocked here so the click assertions observe the calls.
const stepZoomMock = mock((_direction: 'in' | 'out') => 0)
const resetZoomMock = mock(() => 0)

mock.module('electron', () => ({
  app: { on: appOn, isPackaged: true },
  Menu: {
    buildFromTemplate: (template: Record<string, unknown>[]) => {
      builtTemplates.push(template)
      return {}
    },
    setApplicationMenu: menuSetApplicationMenu,
  },
  shell: { openExternal: () => {} },
  BrowserWindow: { getFocusedWindow: () => focusedWindow },
  dialog: { showMessageBox: async () => ({ response: 0 }) },
}))

mock.module('../ui-zoom', () => ({
  stepZoom: stepZoomMock,
  resetZoom: resetZoomMock,
}))

mock.module('../logger', () => ({
  mainLog: { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} },
  isDebugMode: false,
}))

// Review-B M3: a seam so the「检查更新」flow test can hold a check mid-flight.
let checkForUpdatesImpl: (opts: unknown) => Promise<unknown> = async () => ({ available: false })
mock.module('../auto-update', () => ({
  getUpdateInfo: () => ({ available: false, downloadState: 'idle', latestVersion: '0.0.0' }),
  installUpdate: async () => {},
  checkForUpdates: (opts: unknown) => checkForUpdatesImpl(opts),
}))
// runMenuCheckForUpdates reads the persisted toggle through this dynamic import.
mock.module('@polo-ai/shared/config', () => ({
  getAutoUpdateEnabled: () => true,
}))

const { i18n, setupI18n } = await import('@polo-ai/shared/i18n')
setupI18n()

const { matchWebviewMenuShortcut, matchBrowserAreaShortcut, createApplicationMenu, setCanvasGuestShortcutWiring } = await import('../menu')
const { RPC_CHANNELS } = await import('../../shared/types')

/** Pin process.platform so CmdOrCtrl semantics are deterministic. */
function withPlatform<T>(platform: string, run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return run()
  } finally {
    if (original) Object.defineProperty(process, 'platform', original)
  }
}

function input(partial: Partial<Parameters<typeof matchWebviewMenuShortcut>[0]>) {
  return {
    type: 'keyDown',
    key: 'n',
    control: false,
    meta: false,
    shift: false,
    alt: false,
    ...partial,
  }
}

describe('matchWebviewMenuShortcut (pure matcher)', () => {
  it('matches all seven renderer-owned menu accelerators on macOS (meta = CmdOrCtrl)', () => {
    withPlatform('darwin', () => {
      expect(matchWebviewMenuShortcut(input({ key: 'n', meta: true }))).toBe('newChat')
      expect(matchWebviewMenuShortcut(input({ key: 'w', meta: true }))).toBe('closeTab')
      expect(matchWebviewMenuShortcut(input({ key: 'N', meta: true, shift: true }))).toBe('newWindow')
      expect(matchWebviewMenuShortcut(input({ key: ',', meta: true }))).toBe('openSettings')
      expect(matchWebviewMenuShortcut(input({ key: '.', meta: true }))).toBe('toggleSessionList')
      expect(matchWebviewMenuShortcut(input({ key: 'b', meta: true }))).toBe('toggleSidebar')
      expect(matchWebviewMenuShortcut(input({ key: '/', meta: true }))).toBe('keyboardShortcuts')
    })
  })

  it('matches the same accelerators on Windows/Linux (control = CmdOrCtrl)', () => {
    withPlatform('win32', () => {
      expect(matchWebviewMenuShortcut(input({ key: 'n', control: true }))).toBe('newChat')
      expect(matchWebviewMenuShortcut(input({ key: 'w', control: true }))).toBe('closeTab')
      expect(matchWebviewMenuShortcut(input({ key: 'n', control: true, shift: true }))).toBe('newWindow')
      expect(matchWebviewMenuShortcut(input({ key: ',', control: true }))).toBe('openSettings')
      expect(matchWebviewMenuShortcut(input({ key: '.', control: true }))).toBe('toggleSessionList')
      expect(matchWebviewMenuShortcut(input({ key: 'b', control: true }))).toBe('toggleSidebar')
      expect(matchWebviewMenuShortcut(input({ key: '/', control: true }))).toBe('keyboardShortcuts')
    })
  })

  it('rejects non-keyDown event types', () => {
    withPlatform('darwin', () => {
      expect(matchWebviewMenuShortcut(input({ type: 'keyUp', key: 'n', meta: true }))).toBeNull()
      expect(matchWebviewMenuShortcut(input({ type: 'rawKeyDown', key: 'n', meta: true }))).toBeNull()
      expect(matchWebviewMenuShortcut(input({ type: 'char', key: 'n', meta: true }))).toBeNull()
    })
  })

  it('rejects wrong modifier combinations', () => {
    withPlatform('darwin', () => {
      // No modifier at all.
      expect(matchWebviewMenuShortcut(input({ key: 'n' }))).toBeNull()
      // Alt held alongside the accelerator modifier.
      expect(matchWebviewMenuShortcut(input({ key: 'n', meta: true, alt: true }))).toBeNull()
      // The non-platform cmd/ctrl modifier is also down.
      expect(matchWebviewMenuShortcut(input({ key: 'n', meta: true, control: true }))).toBeNull()
      // Windows modifier on macOS.
      expect(matchWebviewMenuShortcut(input({ key: 'n', control: true }))).toBeNull()
    })
    withPlatform('win32', () => {
      // macOS modifier on Windows.
      expect(matchWebviewMenuShortcut(input({ key: 'n', meta: true }))).toBeNull()
      expect(matchWebviewMenuShortcut(input({ key: ',', control: true, alt: true }))).toBeNull()
    })
  })

  it('rejects unexpected shift and unbound keys', () => {
    withPlatform('darwin', () => {
      // Shift only pairs with N (newWindow); every other combo must miss.
      // POO-392 fix2 (M3): ⇧⌘W especially — it is the registered Close
      // WINDOW accelerator and must reach that role, never this forwarder.
      expect(matchWebviewMenuShortcut(input({ key: 'b', meta: true, shift: true }))).toBeNull()
      expect(matchWebviewMenuShortcut(input({ key: ',', meta: true, shift: true }))).toBeNull()
      expect(matchWebviewMenuShortcut(input({ key: '/', meta: true, shift: true }))).toBeNull()
      expect(matchWebviewMenuShortcut(input({ key: 'w', meta: true, shift: true }))).toBeNull()
      // Keys without a menu accelerator.
      expect(matchWebviewMenuShortcut(input({ key: 'x', meta: true }))).toBeNull()
      expect(matchWebviewMenuShortcut(input({ key: 'r', meta: true }))).toBeNull()
      expect(matchWebviewMenuShortcut(input({ key: 'Escape', meta: true }))).toBeNull()
    })
  })
})

describe('webview menu-shortcut forwarding wiring', () => {
  const eventSink = mock(() => {})
  const createNewMainWindow = mock(async (_id: number, _source: string) => ({ ok: true, reason: undefined as string | undefined }))
  const windowManager = { createNewMainWindow }

  /** Lets the void-launched async new-window chain settle before asserting. */
  function flushAsync() {
    return new Promise((resolve) => setTimeout(resolve, 0))
  }

  /** Builds a fake webview contents and returns its before-input-event handler. */
  function attachWebview(getType: () => string): (...args: unknown[]) => void {
    let handler: ((...args: unknown[]) => void) | null = null
    const contents = {
      getType,
      on: (_name: string, cb: (...args: unknown[]) => void) => { handler = cb },
    }
    const created = appListeners.get('web-contents-created')!
    for (const fn of created) fn({}, contents)
    expect(handler).toBeTypeOf('function')
    return handler!
  }

  function dispatch(handler: (...args: unknown[]) => void, payload: ReturnType<typeof input>) {
    const preventDefault = mock(() => {})
    handler({ preventDefault }, payload)
    return preventDefault
  }

  const isDarwin = process.platform === 'darwin'
  const modForPlatform = isDarwin ? { meta: true, control: false } : { meta: false, control: true }

  /** Init the menu with the sink/resolver wired (createApplicationMenu overwrites cached values). */
  function initMenu() {
    createApplicationMenu(windowManager as never, eventSink as never, () => 'client-1')
  }

  beforeEach(() => {
    eventSink.mockClear()
    createNewMainWindow.mockClear()
    createNewMainWindow.mockImplementation(async () => ({ ok: true, reason: undefined }))
    focusedWindow = {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, id: 5 },
    }
  })

  it('registers the web-contents-created listener exactly once across menu rebuilds', () => {
    createApplicationMenu(windowManager as never)
    createApplicationMenu(windowManager as never)
    const registrations = (appListeners.get('web-contents-created') ?? []).length
    expect(registrations).toBe(1)
  })

  it('ignores non-webview contents', () => {
    createApplicationMenu(windowManager as never)
    let handler: ((...args: unknown[]) => void) | null = null
    const contents = {
      getType: () => 'window',
      on: (_name: string, cb: (...args: unknown[]) => void) => { handler = cb },
    }
    for (const fn of appListeners.get('web-contents-created')!) fn({}, contents)
    expect(handler).toBeNull()
  })

  it('forwards newChat/closeTab/openSettings/toggles/keyboardShortcuts to the focused renderer client', () => {
    initMenu()
    const handler = attachWebview(() => 'webview')

    const cases: Array<{ payload: ReturnType<typeof input>; channel: string }> = [
      { payload: input({ key: 'n', ...modForPlatform }), channel: RPC_CHANNELS.menu.NEW_CHAT },
      { payload: input({ key: ',', ...modForPlatform }), channel: RPC_CHANNELS.menu.OPEN_SETTINGS },
      { payload: input({ key: '.', ...modForPlatform }), channel: RPC_CHANNELS.menu.TOGGLE_SESSION_LIST },
      { payload: input({ key: 'b', ...modForPlatform }), channel: RPC_CHANNELS.menu.TOGGLE_SIDEBAR },
      { payload: input({ key: '/', ...modForPlatform }), channel: RPC_CHANNELS.menu.KEYBOARD_SHORTCUTS },
    ]
    for (const { payload, channel } of cases) {
      eventSink.mockClear()
      const preventDefault = dispatch(handler, payload)
      expect(preventDefault).toHaveBeenCalledTimes(1)
      expect(eventSink).toHaveBeenCalledTimes(1)
      expect(eventSink).toHaveBeenCalledWith(channel, { to: 'client', clientId: 'client-1' })
    }
  })

  it('POO-392 fix2 (M3): forwards guest-focused ⌘W as the Close Tab relay (the dead key)', () => {
    initMenu()
    const handler = attachWebview(() => 'webview')

    const preventDefault = dispatch(handler, input({ key: 'w', ...modForPlatform }))
    // The keystroke is swallowed (the guest page never sees it) and the SAME
    // channel the native Close Tab leaf's click relays reaches the host
    // renderer, whose TabShell closes the active tab through the managed
    // close.
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(eventSink).toHaveBeenCalledTimes(1)
    expect(eventSink).toHaveBeenCalledWith(RPC_CHANNELS.menu.CLOSE_TAB, { to: 'client', clientId: 'client-1' })
  })

  it('POO-392 fix2 (M3): a canvas carrier guest still answers ⌘W on the AREA branch (early return, no menu relay)', () => {
    initMenu()
    const dispatched: Array<[unknown, string, unknown]> = []
    setCanvasGuestShortcutWiring(
      (hostWebContentsId) => (hostWebContentsId === 4242 ? { workspaceId: 'ws-a', sessionId: 'sess-1' } : null),
      (target, action) => { dispatched.push([target, action, null]) },
    )
    // Guest double carrying the host link the area branch reads.
    let handler: ((...args: unknown[]) => void) | null = null
    const contents = {
      getType: () => 'webview',
      hostWebContents: { id: 4242 },
      on: (_name: string, cb: (...args: unknown[]) => void) => { handler = cb },
    }
    for (const fn of appListeners.get('web-contents-created')!) fn({}, contents)
    expect(handler).toBeTypeOf('function')

    const preventDefault = mock(() => {})
    handler!({ preventDefault }, input({ key: 'w', ...modForPlatform }))

    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(dispatched).toEqual([[{ workspaceId: 'ws-a', sessionId: 'sess-1' }, 'closeTab', null]])
    // The area branch consumed the key — the menu forwarder never ran.
    expect(eventSink).not.toHaveBeenCalled()
  })

  it('does not forward or swallow unmatched keystrokes', () => {
    initMenu()
    const handler = attachWebview(() => 'webview')

    for (const payload of [
      input({ key: '.', shift: true, ...modForPlatform }),
      input({ key: 'x', ...modForPlatform }),
      input({ key: 'n', type: 'keyUp', ...modForPlatform }),
      input({ key: 'n' }),
    ]) {
      eventSink.mockClear()
      const preventDefault = dispatch(handler, payload)
      expect(preventDefault).not.toHaveBeenCalled()
      expect(eventSink).not.toHaveBeenCalled()
    }
  })

  it('newWindow replicates the native File > New Window click via WindowManager', async () => {
    initMenu()
    const handler = attachWebview(() => 'webview')
    const preventDefault = dispatch(handler, input({ key: 'n', shift: true, ...modForPlatform }))
    expect(preventDefault).toHaveBeenCalledTimes(1)
    await flushAsync()
    expect(createNewMainWindow).toHaveBeenCalledTimes(1)
    expect(createNewMainWindow).toHaveBeenCalledWith(5, 'webview_shortcut')
    // Success: no failure broadcast to the originating window.
    expect(eventSink).not.toHaveBeenCalled()
  })

  it('newWindow surfaces an observable failure when the focused window has no workspace (POO-117)', async () => {
    initMenu()
    const handler = attachWebview(() => 'webview')
    createNewMainWindow.mockImplementation(async () => ({ ok: false, reason: 'workspace_unresolved' }))

    const preventDefault = dispatch(handler, input({ key: 'n', shift: true, ...modForPlatform }))
    expect(preventDefault).toHaveBeenCalledTimes(1)
    await flushAsync()
    expect(createNewMainWindow).toHaveBeenCalledTimes(1)
    expect(createNewMainWindow).toHaveBeenCalledWith(5, 'webview_shortcut')
    // The old behavior was a silent no-op; the originating renderer is now told.
    expect(eventSink).toHaveBeenCalledWith(
      RPC_CHANNELS.menu.NEW_WINDOW_FAILED,
      { to: 'client', clientId: 'client-1' },
      'workspace_unresolved',
    )
  })
})

describe('POO-265 U7: matchBrowserAreaShortcut (decision J)', () => {
  // Same structural口径 as matchWebviewMenuShortcut: keyDown only, meta on
  // macOS / control elsewhere, the opposite modifier or alt disqualifies.
  const mac = (over: Partial<Record<string, unknown>> = {}) => ({
    type: 'keyDown', key: 'w', control: false, meta: true, shift: false, alt: false, ...over,
  } as never)

  it('matches ⌘W / ⌘⇧T / ⌘F / ⌘L on macOS (meta)', () => {
    expect(matchBrowserAreaShortcut(mac())).toBe('closeTab')
    expect(matchBrowserAreaShortcut(mac({ key: 't', shift: true }))).toBe('restoreClosedTab')
    expect(matchBrowserAreaShortcut(mac({ key: 'f' }))).toBe('find')
    expect(matchBrowserAreaShortcut(mac({ key: 'l' }))).toBe('focusAddress')
  })

  it('matches zoom: ⌘+ AND ⌘= both zoom in; ⌘- out; ⌘0 resets; other shift combos disqualify', () => {
    // F2: a real keyboard's ⌘⇧= / Ctrl++ reports `{key:'+', shift:true}` —
    // the `+` glyph requires shift, so the matcher must admit it there.
    expect(matchBrowserAreaShortcut(mac({ key: '+', shift: true }))).toBe('zoomIn')
    // `=` is the unshifted shape (synthetic events / some layouts).
    expect(matchBrowserAreaShortcut(mac({ key: '=' }))).toBe('zoomIn')
    expect(matchBrowserAreaShortcut(mac({ key: '-' }))).toBe('zoomOut')
    expect(matchBrowserAreaShortcut(mac({ key: '0' }))).toBe('zoomReset')
    // Shift still disqualifies everything else, including synthetic `=`.
    expect(matchBrowserAreaShortcut(mac({ key: '=', shift: true }))).toBeNull()
    expect(matchBrowserAreaShortcut(mac({ key: 'w', shift: true }))).toBeNull()
  })

  it('non-keyDown, foreign modifier, alt, and unlisted keys never match', () => {
    expect(matchBrowserAreaShortcut(mac({ type: 'keyUp' }))).toBeNull()
    expect(matchBrowserAreaShortcut(mac({ control: true }))).toBeNull()
    expect(matchBrowserAreaShortcut(mac({ alt: true }))).toBeNull()
    expect(matchBrowserAreaShortcut(mac({ key: 'x' }))).toBeNull()
    expect(matchBrowserAreaShortcut(mac({ shift: true }))).toBeNull()
  })

  it('Windows/Linux: the SAME matcher answers Ctrl combos (and rejects ⌘)', () => {
    // The matcher reads process.platform at call time — pin win32 for this
    // case and restore afterwards (the suite otherwise runs on darwin).
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      const win = (over: Partial<Record<string, unknown>> = {}) => ({
        type: 'keyDown', key: 'w', control: true, meta: false, shift: false, alt: false, ...over,
      } as never)
      expect(matchBrowserAreaShortcut(win())).toBe('closeTab')
      expect(matchBrowserAreaShortcut(win({ key: 'f' }))).toBe('find')
      expect(matchBrowserAreaShortcut(win({ key: 'l' }))).toBe('focusAddress')
      expect(matchBrowserAreaShortcut(win({ key: 't', shift: true }))).toBe('restoreClosedTab')
      expect(matchBrowserAreaShortcut(win({ key: '=' }))).toBe('zoomIn')
      expect(matchBrowserAreaShortcut(win({ meta: true }))).toBeNull()
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform })
    }
  })
})

describe('POO-265 U6U7 r1: canvas guest / carrier-page area-shortcut dispatch (decision J wiring)', () => {
  const isDarwin = process.platform === 'darwin'
  const mod = isDarwin ? { meta: true, control: false } : { meta: false, control: true }

  /** Builds a fake contents of `type`, attaches it through the real web-contents-created path, returns its before-input-event handler + the contents double. */
  function attachContents(type: string, extra: Record<string, unknown> = {}): { handler: (...args: unknown[]) => void; contents: Record<string, unknown> } {
    let handler: ((...args: unknown[]) => void) | null = null
    const contents: Record<string, unknown> = {
      getType: () => type,
      on: (_name: string, cb: (...args: unknown[]) => void) => { handler = cb },
      ...extra,
    }
    for (const fn of appListeners.get('web-contents-created')!) fn({}, contents)
    return { handler: handler!, contents }
  }

  it('a registered carrier guest dispatches the COMPOUND target with the GUEST webContents relayed (zoom is not a dead key)', () => {
    createApplicationMenu({} as never)
    const dispatched: Array<[unknown, string, unknown]> = []
    setCanvasGuestShortcutWiring(
      (hostWebContentsId) => (hostWebContentsId === 4242 ? { workspaceId: 'ws-a', sessionId: 'sess-1' } : null),
      (target, action, guestWebContents) => { dispatched.push([target, action, guestWebContents]) },
    )
    const { handler, contents } = attachContents('webview', { hostWebContents: { id: 4242 } })

    const preventDefault = mock(() => {})
    handler({ preventDefault }, { type: 'keyDown', key: '=', control: false, meta: true, shift: false, alt: false })

    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(dispatched).toEqual([[{ workspaceId: 'ws-a', sessionId: 'sess-1' }, 'zoomIn', contents]])
  })

  it('a guest whose host is NOT a registered canvas carrier keeps today behavior (no dispatch, no swallow for zoom)', () => {
    createApplicationMenu({} as never)
    const dispatched: Array<[unknown, string, unknown]> = []
    setCanvasGuestShortcutWiring(
      () => null,
      (target, action, guestWebContents) => { dispatched.push([target, action, guestWebContents]) },
    )
    const { handler } = attachContents('webview', { hostWebContents: { id: 7 } })

    const preventDefault = mock(() => {})
    handler({ preventDefault }, { type: 'keyDown', key: '=', control: false, meta: true, shift: false, alt: false })
    // The area branch must not answer; the webview menu matcher does not own
    // zoom either, so the combo passes to the page (app tabs zoom themselves).
    expect(preventDefault).not.toHaveBeenCalled()
    expect(dispatched).toEqual([])
  })

  it('the canvas carrier PAGE itself (browserView) dispatches — focus on the carrier page no longer leaves ⌘W unblocked', () => {
    createApplicationMenu({} as never)
    const dispatched: Array<[unknown, string, unknown]> = []
    setCanvasGuestShortcutWiring(
      (wcId) => (wcId === 5150 ? { workspaceId: 'ws-a', sessionId: 'sess-1' } : null),
      (target, action, pageWebContents) => { dispatched.push([target, action, pageWebContents]) },
    )
    // A registered carrier view: its OWN id is what the registration maps.
    const { handler, contents } = attachContents('browserView', { id: 5150 })

    const preventDefault = mock(() => {})
    handler({ preventDefault }, { type: 'keyDown', key: 'w', control: false, meta: true, shift: false, alt: false })

    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(dispatched).toEqual([[{ workspaceId: 'ws-a', sessionId: 'sess-1' }, 'closeTab', contents]])
  })

  it('an unregistered browserView (BPM page views, parked views) is untouched — no swallow, no dispatch', () => {
    createApplicationMenu({} as never)
    const dispatched: Array<[unknown, string, unknown]> = []
    setCanvasGuestShortcutWiring(
      () => null,
      (target, action, pageWebContents) => { dispatched.push([target, action, pageWebContents]) },
    )
    const { handler } = attachContents('browserView', { id: 99 })

    const preventDefault = mock(() => {})
    handler({ preventDefault }, { type: 'keyDown', key: 'w', control: false, meta: true, shift: false, alt: false })
    expect(preventDefault).not.toHaveBeenCalled()
    expect(dispatched).toEqual([])
  })
})

describe('POO-391 review-B M3: menu「检查更新…」in-flight gray-out and restore', () => {
  /** The most recently built「检查更新」item (label identifies it). */
  function latestUpdateMenuItem(): Record<string, unknown> {
    for (const template of [...builtTemplates].reverse()) {
      for (const menu of template) {
        const submenu = menu.submenu as Array<Record<string, unknown>> | undefined
        if (!Array.isArray(submenu)) continue
        const item = submenu.find((it) =>
          it.label === i18n.t('menu.checkForUpdatesEllipsis') || it.label === i18n.t('common.checking'))
        if (item) return item
      }
    }
    throw new Error('no「检查更新」item was built')
  }

  it('while a check runs the item is disabled「Checking...」, afterwards it restores enabled', async () => {
    builtTemplates.length = 0
    createApplicationMenu({} as never)
    // rebuildMenu builds asynchronously (dynamic imports precede the build).
    await new Promise((resolve) => setTimeout(resolve, 5))
    const idle = latestUpdateMenuItem()
    expect(idle.label).toBe(i18n.t('menu.checkForUpdatesEllipsis'))
    expect(idle.enabled).toBe(true)

    // Hold the check mid-flight; the menu must rebuild once with the grayed
    //「Checking...」item BEFORE the outcome is known. (Holder object on
    // purpose — a plain `let` never sees the async executor's assignment.)
    const holder: { release: (() => void) | null } = { release: null }
    checkForUpdatesImpl = () => new Promise((resolve) => {
      holder.release = () => resolve({ available: false })
    })
    const click = idle.click as () => Promise<void>
    const running = click()

    await new Promise((resolve) => setTimeout(resolve, 5))
    const inFlight = latestUpdateMenuItem()
    expect(inFlight.label).toBe(i18n.t('common.checking'))
    expect(inFlight.enabled).toBe(false)
    // A re-click while in flight is a no-op (the guard returns early).
    ;(inFlight.click as () => Promise<void>)()

    // Finish the check: the outcome dialog resolves and a final rebuild
    // restores the enabled「检查更新…」item.
    holder.release?.()
    await running
    await new Promise((resolve) => setTimeout(resolve, 5))
    const restored = latestUpdateMenuItem()
    expect(restored.label).toBe(i18n.t('menu.checkForUpdatesEllipsis'))
    expect(restored.enabled).toBe(true)
  })
})

describe('POO-391 review-A H1: zoom menu accelerators', () => {
  /** The submenu that contains the CmdOrCtrl+Plus zoom-in item. */
  function zoomSubmenu(): Array<Record<string, unknown>> {
    createApplicationMenu({} as never)
    for (const template of builtTemplates) {
      for (const menu of template) {
        const submenu = menu.submenu as Array<Record<string, unknown>> | undefined
        if (Array.isArray(submenu) && submenu.some((item) => item.accelerator === 'CmdOrCtrl+Plus')) {
          return submenu
        }
      }
    }
    throw new Error('no submenu with a CmdOrCtrl+Plus item was built')
  }

  it('zoom-in uses a plain string accelerator, followed by a hidden CmdOrCtrl+= twin with the same click', () => {
    const submenu = zoomSubmenu()
    const index = submenu.findIndex((item) => item.accelerator === 'CmdOrCtrl+Plus')
    const zoomIn = submenu[index]!
    // Electron 39 accepts only strings — the previous array cast registered
    // an empty keyEquivalent and every zoom-in shortcut was dead on macOS.
    expect(typeof zoomIn.accelerator).toBe('string')
    expect(zoomIn.accelerator).toBe('CmdOrCtrl+Plus')
    expect(zoomIn.visible).toBeUndefined()

    const twin = submenu[index + 1]!
    expect(twin.accelerator).toBe('CmdOrCtrl+=')
    expect(twin.visible).toBe(false)
    // Same click: the twin is purely an extra accelerator registration.
    expect(twin.click).toBe(zoomIn.click)
  })

  it('zoom-out and reset keep their string accelerators', () => {
    const submenu = zoomSubmenu()
    const zoomOut = submenu.find((item) => item.accelerator === 'CmdOrCtrl+-')!
    const resetZoomItem = submenu.find((item) => item.accelerator === 'CmdOrCtrl+0')!
    expect(typeof zoomOut.accelerator).toBe('string')
    expect(typeof resetZoomItem.accelerator).toBe('string')
  })

  it('the three zoom clicks still route through the ui-zoom executor', () => {
    stepZoomMock.mockClear()
    resetZoomMock.mockClear()
    const submenu = zoomSubmenu()
    const zoomIn = submenu.find((item) => item.accelerator === 'CmdOrCtrl+Plus')! as { click: () => void }
    const zoomOut = submenu.find((item) => item.accelerator === 'CmdOrCtrl+-')! as { click: () => void }
    const resetZoomItem = submenu.find((item) => item.accelerator === 'CmdOrCtrl+0')! as { click: () => void }

    zoomIn.click()
    expect(stepZoomMock).toHaveBeenCalledWith('in')
    zoomOut.click()
    expect(stepZoomMock).toHaveBeenCalledWith('out')
    resetZoomItem.click()
    expect(resetZoomMock).toHaveBeenCalledTimes(1)
  })
})
