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
}))

const { installWebviewSecurityHandlers } = await import('../webview-security')

/** Registers a plain (non-guest) webview and captures its will-navigate handler. */
function captureWillNavigateHandler(): (event: { preventDefault: () => void }, url: string) => void {
  installWebviewSecurityHandlers()
  const webContentsCreated = appListeners.get('web-contents-created')
  expect(webContentsCreated).toBeDefined()

  let willNavigateHandler!: (event: { preventDefault: () => void }, url: string) => void
  const contents = {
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
