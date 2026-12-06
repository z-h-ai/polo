/**
 * POO-267 / NAVS-04: regression for the generic page-side will-navigate
 * guard in webview-security. Main-frame, page-initiated navigation may only
 * use http:/https: (via the shared isPageNavigationProtocolAllowed set) —
 * file://, javascript:, about: and data: URLs are prevented here, without
 * relying on any engine default.
 *
 * Isolated file: mocks electron before importing webview-security.
 */

import { beforeEach, describe, expect, it, mock } from 'bun:test'

const appListeners = new Map<string, (...args: unknown[]) => void>()

mock.module('../app-sdk-service', () => ({ getAppSdkBridge: () => ({ prepareGuest: () => {}, attachGuest: () => {} }), setAppSdkWorkspaceResolver: () => {} }))

mock.module('electron', () => ({
  app: {
    on: mock((event: string, listener: (...args: unknown[]) => void) => {
      appListeners.set(event, listener)
    }),
  },
  session: {
    fromPartition: mock(() => ({
      setPermissionCheckHandler: mock(() => {}),
      setPermissionRequestHandler: mock(() => {}),
    })),
  },
  shell: {
    openExternal: mock(async (_url: string) => {}),
  },
}))

mock.module('../browser-pane-manager', () => ({
  BROWSER_PANE_SESSION_PARTITION: 'persist:browser-pane',
}))

mock.module('../logger', () => ({
  windowLog: {
    debug: () => {},
    error: () => {},
    info: () => {},
    warn: () => {},
  },
  mainLog: {
    debug: () => {},
    error: () => {},
    info: () => {},
    warn: () => {},
  },
}))

const { installWebviewSecurityHandlers } = await import('../webview-security')
const {
  registerFileTabWebContents,
  unregisterFileTabWebContents,
  resetFileTabRegistryForTests,
} = await import('../browser-file-protocol')

/** Registers a plain (non-guest) webview and captures its will-navigate handler. */
function captureWillNavigateHandler(webContentsId = 0): (event: { preventDefault: () => void }, url: string) => void {
  installWebviewSecurityHandlers()
  const webContentsCreated = appListeners.get('web-contents-created')
  expect(webContentsCreated).toBeDefined()

  let willNavigateHandler!: (event: { preventDefault: () => void }, url: string) => void
  const contents = {
    id: webContentsId,
    getType: () => 'webview',
    setWindowOpenHandler: () => {},
    on: (event: string, handler: typeof willNavigateHandler) => {
      if (event === 'will-navigate') willNavigateHandler = handler
    },
  }
  webContentsCreated?.({}, contents)
  expect(willNavigateHandler).toBeDefined()
  return willNavigateHandler
}

beforeEach(() => {
  appListeners.clear()
  resetFileTabRegistryForTests()
})

describe('generic will-navigate guard protocol allowlist (POO-267)', () => {
  it('allows page-initiated main-frame http: navigation', () => {
    const handler = captureWillNavigateHandler()
    const preventDefault = mock(() => {})
    handler({ preventDefault }, 'http://example.com/page')
    expect(preventDefault).not.toHaveBeenCalled()
  })

  it('allows page-initiated main-frame https: navigation', () => {
    const handler = captureWillNavigateHandler()
    const preventDefault = mock(() => {})
    handler({ preventDefault }, 'https://example.com/page')
    expect(preventDefault).not.toHaveBeenCalled()
  })

  it('prevents page-initiated navigation to file:// (NAVS-04, no engine reliance)', () => {
    const handler = captureWillNavigateHandler()
    const preventDefault = mock(() => {})
    handler({ preventDefault }, 'file:///etc/hosts')
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })

  it('prevents page-initiated navigation to javascript:', () => {
    const handler = captureWillNavigateHandler()
    const preventDefault = mock(() => {})
    handler({ preventDefault }, 'javascript:alert(1)')
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })

  it('prevents page-initiated navigation to about:blank', () => {
    const handler = captureWillNavigateHandler()
    const preventDefault = mock(() => {})
    handler({ preventDefault }, 'about:blank')
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })

  it('prevents page-initiated navigation to data:', () => {
    const handler = captureWillNavigateHandler()
    const preventDefault = mock(() => {})
    handler({ preventDefault }, 'data:text/html,<script>1</script>')
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })
})

describe('POO-265 U8: the guard opening for registered file tabs (Plan decision F)', () => {
  it('a REGISTERED file-tab webContents bypasses the generic guard — the dedicated rules own it', () => {
    registerFileTabWebContents(4242, [])
    const handler = captureWillNavigateHandler(4242)
    const preventDefault = mock(() => {})
    // http(s) would pass the generic rule anyway, but polo-file:/file: would
    // be blocked by it — with the opening, ALL of them are delegated.
    for (const url of [
      'http://example.com/',
      'polo-file://local/tmp/index.html',
      'file:///etc/hosts',
      'mailto:x@y.z',
    ]) {
      handler({ preventDefault }, url)
    }
    expect(preventDefault).not.toHaveBeenCalled()
  })

  it('an UNREGISTERED webContents (or one whose registration was dropped) keeps the generic guard', () => {
    registerFileTabWebContents(5151, [])
    unregisterFileTabWebContents(5151)
    const handler = captureWillNavigateHandler(5151)
    const preventDefault = mock(() => {})
    handler({ preventDefault }, 'file:///etc/hosts')
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })

  it('the opening is keyed on the webContents REGISTRY, not on session or partition', () => {
    // A different, unregistered webContents is still guarded even though a
    // file tab exists in the same process.
    registerFileTabWebContents(6161, [])
    const handler = captureWillNavigateHandler(6262)
    const preventDefault = mock(() => {})
    handler({ preventDefault }, 'polo-file://local/tmp/index.html')
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })
})
