import { beforeEach, describe, expect, it, mock } from 'bun:test'

type PermissionCheckHandler = (wc: unknown, permission: string, origin: string) => boolean
type PermissionRequestHandler = (
  wc: unknown,
  permission: string,
  callback: (allow: boolean) => void,
  details?: { requestingOrigin?: string },
) => void

type FakeSession = {
  partition: string
  permissionChecks: number
  permissionRequests: number
  permissionCheckHandler: PermissionCheckHandler | null
  permissionRequestHandler: PermissionRequestHandler | null
  setPermissionCheckHandler(fn: PermissionCheckHandler): void
  setPermissionRequestHandler(fn: PermissionRequestHandler): void
  clearStorageData(): Promise<void>
}

const sessions = new Map<string, FakeSession>()
const openExternalCalls: string[] = []
const inTabNavigations: string[] = []
const downloadInstalls: string[] = []
const logEntries: unknown[][] = []

const captureLog = (...args: unknown[]) => {
  logEntries.push(args)
}

let webContentsCreated: ((_event: unknown, contents: Record<string, unknown>) => void) | null = null

const electronMock = {
  app: {
    on: (event: string, listener: (...args: unknown[]) => void) => {
      if (event === 'web-contents-created') {
        webContentsCreated = listener as typeof webContentsCreated
      }
    },
  },
  shell: {
    openExternal: async (url: string) => {
      openExternalCalls.push(url)
    },
  },
  session: {
    fromPartition: (partition: string): FakeSession => {
      let ses = sessions.get(partition)
      if (!ses) {
        ses = {
          partition,
          permissionChecks: 0,
          permissionRequests: 0,
          permissionCheckHandler: null,
          permissionRequestHandler: null,
          setPermissionCheckHandler(fn: PermissionCheckHandler) {
            ses!.permissionChecks += 1
            ses!.permissionCheckHandler = fn
          },
          setPermissionRequestHandler(fn: PermissionRequestHandler) {
            ses!.permissionRequests += 1
            ses!.permissionRequestHandler = fn
          },
          clearStorageData: async () => {},
        }
        sessions.set(partition, ses)
      }
      return ses
    },
  },
}

mock.module('../app-sdk-service', () => ({
  getAppSdkBridge: () => ({
    prepareGuest: () => {},
    attachGuest: () => {},
  }),
  setAppSdkWorkspaceResolver: () => {},
}))
mock.module('electron', () => electronMock)
mock.module('../browser-pane-manager', () => ({
  BROWSER_PANE_SESSION_PARTITION: 'persist:browser-pane',
}))
mock.module('../logger', () => ({
  windowLog: {
    info: captureLog,
    warn: captureLog,
    error: captureLog,
    debug: captureLog,
  },
  mainLog: {
    info: captureLog,
    warn: captureLog,
    error: captureLog,
    debug: captureLog,
  },
}))
mock.module('../deep-link-log', () => ({
  describeUrlForLog: (url: string) => ({ url }),
}))

const {
  adminConsolePartitionForAccount,
  paymentCenterPartitionForScope,
} = await import('../../shared/tab-browser-partition')
const {
  __attachWebviewPermissionHandlersForTests,
  __resetWebviewSecurityForTests,
  installWebviewSecurityHandlers,
  setAdminConsoleDownloadInstaller,
  setAdminConsolePolicy,
  setWebviewScopeResolver,
} = await import('../webview-security')
const {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} = await import('@polo-ai/server-core/runtime/product-space-executions')
const {
  setSyncTrustedProductSpaceAccountId,
  setSyncTrustedProductSpaceAccountState,
} = await import('@polo-ai/server-core/handlers/rpc/trusted-product-space-account')

const ADMIN_ORIGIN = 'https://polo-admin.example.com'
const ACCOUNT = 'account-a'
const SPACE = 'space-a'
const WORKSPACE = 'ws-1'

const ENTERPRISE_PARTITION = adminConsolePartitionForAccount(ACCOUNT, 'enterprise')
const CREATOR_PARTITION = adminConsolePartitionForAccount(ACCOUNT, 'creator')
const FOREIGN_ENTERPRISE_PARTITION = adminConsolePartitionForAccount('account-b', 'enterprise')

interface Emitting {
  emit: (event: string, ...args: unknown[]) => void
}

function makeHostWindow(id: number): Record<string, unknown> & Emitting {
  const handlers = new Map<string, (...args: unknown[]) => void>()
  return {
    getType: () => 'window',
    id,
    on: (event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, handler)
    },
    setWindowOpenHandler: () => {},
    emit: (event: string, ...args: unknown[]) => {
      handlers.get(event)?.(...args)
    },
  }
}

type WindowOpenHandler = (details: { url: string, postBody?: { data: unknown[] } }) => unknown

function makeGuestWebview(
  hostId: number,
  partition: string,
): Record<string, unknown> & Emitting & { windowOpenHandler: WindowOpenHandler | null } {
  const handlers = new Map<string, (...args: unknown[]) => void>()
  const guest: Record<string, unknown> & Emitting & { windowOpenHandler: WindowOpenHandler | null } = {
    getType: () => 'webview',
    id: 600 + hostId,
    session: electronMock.session.fromPartition(partition),
    hostWebContents: { id: hostId },
    on: (event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, handler)
    },
    setWindowOpenHandler: (handler: WindowOpenHandler) => {
      guest.windowOpenHandler = handler
    },
    loadURL: (url: string) => {
      inTabNavigations.push(url)
      return Promise.resolve()
    },
    emit: (event: string, ...args: unknown[]) => {
      handlers.get(event)?.(...args)
    },
    windowOpenHandler: null,
  }
  return guest
}

function attachWebview(
  host: Record<string, unknown> & Emitting,
  partition: string | undefined,
  src: string | undefined,
): { prevented: boolean } {
  let prevented = false
  const event = {
    preventDefault: () => {
      prevented = true
    },
  }
  host.emit('will-attach-webview', event, { partition }, { src })
  return { prevented }
}

describe('webview-security admin console gate (POO-326 U5)', () => {
  beforeEach(() => {
    sessions.clear()
    openExternalCalls.length = 0
    inTabNavigations.length = 0
    downloadInstalls.length = 0
    logEntries.length = 0
    webContentsCreated = null

    __resetWebviewSecurityForTests()
    setRuntimeActiveProductSpace(null)
    setSyncTrustedProductSpaceAccountId(ACCOUNT)
    setRuntimeActiveProductSpaceAccount(ACCOUNT)
    setRuntimeActiveProductSpace(SPACE)
    setWebviewScopeResolver({
      getWorkspaceForWebContentsId: (id) => (id === 1 ? WORKSPACE : null),
    })
    setAdminConsolePolicy({ adminOrigin: ADMIN_ORIGIN })
    setAdminConsoleDownloadInstaller((partition) => {
      downloadInstalls.push(partition)
    })
    installWebviewSecurityHandlers()
  })

  it('allows the enterprise partition on the handoff landing path and /enterprise/ prefixes, arming permissions and the download installer once', () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)

    // The handoff landing path: exactly, and with one trailing segment; the
    // mounted landing URL carries its ticket in the FRAGMENT by design (C3).
    expect(attachWebview(host, ENTERPRISE_PARTITION, `${ADMIN_ORIGIN}/console/handoff`).prevented).toBe(false)
    expect(attachWebview(host, ENTERPRISE_PARTITION, `${ADMIN_ORIGIN}/console/handoff#ticket=x`).prevented).toBe(false)
    // Every allowed attach forwards the partition to the download installer;
    // the ONCE-per-partition guarantee lives in the real installer
    // (admin-console-download.isolated.ts).
    expect(downloadInstalls).toEqual([ENTERPRISE_PARTITION, ENTERPRISE_PARTITION])

    expect(attachWebview(host, ENTERPRISE_PARTITION, `${ADMIN_ORIGIN}/enterprise/org-1/members`).prevented).toBe(false)
    expect(downloadInstalls.every(partition => partition === ENTERPRISE_PARTITION)).toBe(true)

    const ses = sessions.get(ENTERPRISE_PARTITION)!
    expect(ses.permissionChecks).toBe(1)
    expect(ses.permissionRequests).toBe(1)
    // The narrowed permission set starts identical to payment's.
    expect(ses.permissionCheckHandler!({}, 'clipboard-sanitized-write', ADMIN_ORIGIN)).toBe(true)
    expect(ses.permissionCheckHandler!({}, 'fullscreen', ADMIN_ORIGIN)).toBe(true)
    expect(ses.permissionCheckHandler!({}, 'geolocation', ADMIN_ORIGIN)).toBe(false)
  })

  it('allows the creator partition only on /creator-center itself or its subpaths', () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)

    expect(attachWebview(host, CREATOR_PARTITION, `${ADMIN_ORIGIN}/creator-center`).prevented).toBe(false)
    expect(attachWebview(host, CREATOR_PARTITION, `${ADMIN_ORIGIN}/creator-center/dashboard`).prevented).toBe(false)
    // The side prefix rule is strict: near-miss paths fail closed.
    expect(attachWebview(host, CREATOR_PARTITION, `${ADMIN_ORIGIN}/creator-centerx`).prevented).toBe(true)
    // The creator side never accepts the enterprise prefix.
    expect(attachWebview(host, CREATOR_PARTITION, `${ADMIN_ORIGIN}/enterprise/org-1/members`).prevented).toBe(true)
  })

  it('blocks foreign origins, ports and schemes on an admin partition', () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)

    for (const badSrc of [
      'https://evil.example.com/console/handoff',
      'http://polo-admin.example.com/console/handoff',
      'https://polo-admin.example.com:8443/enterprise/org-1',
      'file:///console/handoff',
      'javascript:alert(1)',
      'data:text/html,hi',
      '',
      undefined,
    ]) {
      expect(attachWebview(host, ENTERPRISE_PARTITION, badSrc).prevented).toBe(true)
    }
    expect(downloadInstalls).toEqual([])
  })

  it('enforces the landing-path shape: query, fragment, backslash and near-miss paths are blocked', () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)

    for (const badSrc of [
      `${ADMIN_ORIGIN}/console/handoff?next=%2Fenterprise`,
      `${ADMIN_ORIGIN}/console/handoffx`,
      `${ADMIN_ORIGIN}/console/hand`,
      `${ADMIN_ORIGIN}/enterprise/org-1/members?view=all`,
      `${ADMIN_ORIGIN}/enterprise/org-1/members#anchor`,
      `${ADMIN_ORIGIN}/enterprise/org-1\\..\\members`,
      `${ADMIN_ORIGIN}//enterprise/org-1`,
      'https://admin.example.com/console/handoff',
    ]) {
      expect(attachWebview(host, ENTERPRISE_PARTITION, badSrc).prevented).toBe(true)
    }
    expect(downloadInstalls).toEqual([])
  })

  it('blocks side-mismatched, foreign-account and forged partitions', () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)

    for (const partition of [
      // Another account's enterprise partition.
      FOREIGN_ENTERPRISE_PARTITION,
      // A forged name inside the enterprise namespace (side parses, but the
      // re-derivation from the trusted account never equals it).
      'persist:admin-console-enterprise-forged',
      'persist:admin-console-creator-forged',
      // A payment partition must never pass the admin branch.
      'persist:payment-center-forged',
    ]) {
      expect(attachWebview(host, partition, `${ADMIN_ORIGIN}/enterprise/org-1/members`).prevented).toBe(true)
      expect(attachWebview(host, partition, `${ADMIN_ORIGIN}/creator-center`).prevented).toBe(true)
    }
    expect(downloadInstalls).toEqual([])
  })

  it('fails closed without the injected policy, in local-account/closed modes, and after the reset seam', () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)

    setAdminConsolePolicy(null)
    expect(attachWebview(host, ENTERPRISE_PARTITION, `${ADMIN_ORIGIN}/console/handoff`).prevented).toBe(true)
    setAdminConsolePolicy({ adminOrigin: ADMIN_ORIGIN })
    expect(attachWebview(host, ENTERPRISE_PARTITION, `${ADMIN_ORIGIN}/console/handoff`).prevented).toBe(false)

    // local-account: signed out, no fence.
    setSyncTrustedProductSpaceAccountId(null)
    setRuntimeActiveProductSpace(null)
    expect(attachWebview(host, ENTERPRISE_PARTITION, `${ADMIN_ORIGIN}/console/handoff`).prevented).toBe(true)

    // closed: authenticated without fence.
    setSyncTrustedProductSpaceAccountId(ACCOUNT)
    setRuntimeActiveProductSpace(null)
    expect(attachWebview(host, ENTERPRISE_PARTITION, `${ADMIN_ORIGIN}/console/handoff`).prevented).toBe(true)

    // closed: window without workspace mapping.
    setRuntimeActiveProductSpaceAccount(ACCOUNT)
    setRuntimeActiveProductSpace(SPACE)
    const unknownHost = makeHostWindow(99)
    webContentsCreated?.({}, unknownHost)
    expect(attachWebview(unknownHost, ENTERPRISE_PARTITION, `${ADMIN_ORIGIN}/console/handoff`).prevented).toBe(true)

    // Reset seam clears the injected policy and the installer.
    __resetWebviewSecurityForTests()
    setWebviewScopeResolver({ getWorkspaceForWebContentsId: (id) => (id === 1 ? WORKSPACE : null) })
    installWebviewSecurityHandlers()
    const hostAfterReset = makeHostWindow(1)
    webContentsCreated?.({}, hostAfterReset)
    expect(attachWebview(hostAfterReset, ENTERPRISE_PARTITION, `${ADMIN_ORIGIN}/console/handoff`).prevented).toBe(true)
  })

  it('keeps same-origin navigation in the tab, opens cross-origin http(s) externally, blocks redirects and dangerous schemes', () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)
    expect(attachWebview(host, ENTERPRISE_PARTITION, `${ADMIN_ORIGIN}/console/handoff`).prevented).toBe(false)

    const guest = makeGuestWebview(1, ENTERPRISE_PARTITION)
    webContentsCreated?.({}, guest)

    let prevented = false
    guest.emit('will-navigate', { preventDefault: () => { prevented = true } }, `${ADMIN_ORIGIN}/enterprise/org-1/members`)
    expect(prevented).toBe(false)
    expect(openExternalCalls).toEqual([])

    // Cross-origin guest-initiated navigation: blocked AND handed out.
    prevented = false
    guest.emit('will-navigate', { preventDefault: () => { prevented = true } }, 'https://docs.example.com/help')
    expect(prevented).toBe(true)
    expect(openExternalCalls).toEqual(['https://docs.example.com/help'])

    // Cross-origin redirect: blocked and logged only.
    openExternalCalls.length = 0
    prevented = false
    guest.emit('will-redirect', { preventDefault: () => { prevented = true } }, 'https://other.example.com/bounce')
    expect(prevented).toBe(true)
    expect(openExternalCalls).toEqual([])

    // Dangerous schemes: blocked without any external open.
    for (const badUrl of ['file:///etc/passwd', 'javascript:alert(1)', 'poloai://action/dangerous']) {
      prevented = false
      guest.emit('will-navigate', { preventDefault: () => { prevented = true } }, badUrl)
      expect(prevented).toBe(true)
      expect(openExternalCalls).toEqual([])
    }
  })

  it('keeps a same-origin popup IN the tab (deny + in-tab navigation) and hands cross-origin popups out, both with redacted logs', async () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)
    expect(attachWebview(host, ENTERPRISE_PARTITION, `${ADMIN_ORIGIN}/console/handoff`).prevented).toBe(false)

    const secretTicket = 'popup-secret-ticket-31337'
    const guest = makeGuestWebview(1, ENTERPRISE_PARTITION)
    webContentsCreated?.({}, guest)
    expect(typeof guest.windowOpenHandler).toBe('function')

    // Same-origin popup: denied as a window, navigated IN the tab.
    guest.windowOpenHandler!({ url: `${ADMIN_ORIGIN}/enterprise/org-2/members#ticket=${secretTicket}` })
    expect(inTabNavigations).toEqual([`${ADMIN_ORIGIN}/enterprise/org-2/members#ticket=${secretTicket}`])
    expect(openExternalCalls).toEqual([])

    // Cross-origin popup: the external-open failure log must be redacted.
    const previousOpenExternal = electronMock.shell.openExternal
    electronMock.shell.openExternal = async (url: string) => {
      openExternalCalls.push(url)
      throw new Error('no external browser in tests')
    }
    try {
      guest.windowOpenHandler!({ url: `https://evil.example.com/enterprise/steal?foo=bar#ticket=${secretTicket}` })
    } finally {
      electronMock.shell.openExternal = previousOpenExternal
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(openExternalCalls).toEqual(['https://evil.example.com/enterprise/steal?foo=bar#ticket=${secretTicket}'.replace('${secretTicket}', secretTicket)])

    // Redaction: no ticket fragment and no query anywhere in the logs; the
    // blocked attach / navigation / popup records carry origin+path+hasTicket.
    const blockedAttach = attachWebview(host, ENTERPRISE_PARTITION, `https://evil.example.com/console/handoff?foo=bar#ticket=${secretTicket}`)
    expect(blockedAttach.prevented).toBe(true)
    guest.emit('will-navigate', { preventDefault: () => {} }, `https://outside.example.com/land#ticket=${secretTicket}`)
    guest.emit('will-redirect', { preventDefault: () => {} }, `https://outside.example.com/bounce#ticket=${secretTicket}`)

    const serialized = JSON.stringify(logEntries)
    expect(serialized).not.toContain(secretTicket)
    expect(serialized).not.toContain('foo=bar')
    expect(serialized).toContain('"hasTicket":true')
    expect(serialized).toContain('"origin":"https://evil.example.com"')
    expect(serialized).toContain('"path":"/console/handoff"')
  })

  it('with the webview layer now letting popup requests through (裁决2 allowpopups), cross-origin STILL goes external and blob:/about: are denied', () => {
    // The renderer admin webview now carries `allowpopups` — requests REACH
    // this handler. The policy outcome per scheme must be exactly:
    // same-origin http(s) → in-tab; cross-origin http(s) → external; other
    // schemes (blob:, about:, file:, javascript:) → denied outright.
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)
    expect(attachWebview(host, ENTERPRISE_PARTITION, `${ADMIN_ORIGIN}/console/handoff`).prevented).toBe(false)
    const guest = makeGuestWebview(1, ENTERPRISE_PARTITION)
    webContentsCreated?.({}, guest)

    // blob: URLs (renderer-scoped, same-origin-looking) are DENIED — never
    // in-tab, never external.
    guest.windowOpenHandler!({ url: `blob:${ADMIN_ORIGIN}/generated-preview` })
    expect(inTabNavigations).toEqual([])
    expect(openExternalCalls).toEqual([])

    // about: is denied the same way.
    guest.windowOpenHandler!({ url: 'about:blank' })
    expect(inTabNavigations).toEqual([])
    expect(openExternalCalls).toEqual([])

    // file:/javascript: dangerous schemes: denied without any external open.
    guest.windowOpenHandler!({ url: 'file:///etc/passwd' })
    guest.windowOpenHandler!({ url: 'javascript:alert(1)' })
    expect(inTabNavigations).toEqual([])
    expect(openExternalCalls).toEqual([])

    // Cross-origin http(s) STILL goes to the system browser (裁决2: 放开
    // allowpopups 不改变跨源外开的策略结果).
    guest.windowOpenHandler!({ url: 'https://docs.example.com/help' })
    expect(openExternalCalls).toEqual(['https://docs.example.com/help'])
    expect(inTabNavigations).toEqual([])
  })

  it('denies an http popup outright while the console policy is missing (r2 review 建议2: same guard condition as will-navigate)', () => {
    // Without the injected policy the same-origin rule is unresolvable —
    // the navigation guard blocks in the same condition; the popup path
    // must fail closed too, never reach the external open with a URL the
    // gate can no longer vouch for.
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)
    expect(attachWebview(host, ENTERPRISE_PARTITION, `${ADMIN_ORIGIN}/console/handoff`).prevented).toBe(false)
    const guest = makeGuestWebview(1, ENTERPRISE_PARTITION)
    webContentsCreated?.({}, guest)

    setAdminConsolePolicy(null)
    guest.windowOpenHandler!({ url: `${ADMIN_ORIGIN}/enterprise/org-2/members` })
    expect(inTabNavigations).toEqual([])
    expect(openExternalCalls).toEqual([])
    // The denial is logged with the redacted origin/path/hasTicket descriptor.
    const serialized = JSON.stringify(logEntries)
    expect(serialized).toContain('console policy not injected')
    expect(serialized).toContain('"origin":"https://polo-admin.example.com"')
    expect(serialized).not.toContain('?')
    expect(serialized).not.toContain('#')
  })

  it('denies a same-origin popup carrying a POST body (r2 review 建议3: loadURL would downgrade it to GET)', () => {
    // <form method="POST" target="_blank">: an in-tab loadURL replays only
    // the URL — the form body would be silently dropped. Deny the popup;
    // the page's own flow owns the failure.
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)
    expect(attachWebview(host, ENTERPRISE_PARTITION, `${ADMIN_ORIGIN}/console/handoff`).prevented).toBe(false)
    const guest = makeGuestWebview(1, ENTERPRISE_PARTITION)
    webContentsCreated?.({}, guest)

    guest.windowOpenHandler!({
      url: `${ADMIN_ORIGIN}/enterprise/export`,
      postBody: { data: [{ type: 'rawData', data: Uint8Array.from([1, 2, 3]) }] },
    })
    expect(inTabNavigations).toEqual([])
    expect(openExternalCalls).toEqual([])
    const serialized = JSON.stringify(logEntries)
    expect(serialized).toContain('POST body cannot be replayed in-tab')
    // A POST popup without the body flag still navigates in-tab (rule 12).
    guest.windowOpenHandler!({ url: `${ADMIN_ORIGIN}/enterprise/org-2/members` })
    expect(inTabNavigations).toEqual([`${ADMIN_ORIGIN}/enterprise/org-2/members`])
  })

  it('redirects a misrouted admin partition from the generic webview policy to the narrowed console set, leaving the payment redirect intact', () => {
    // A future call site that misroutes an admin partition into the generic
    // attach handler must land on the narrowed console set — never on the
    // loose browser allow list (which allows everything denied below).
    __attachWebviewPermissionHandlersForTests(ENTERPRISE_PARTITION)
    const adminSes = sessions.get(ENTERPRISE_PARTITION)!
    expect(adminSes.permissionChecks).toBe(1)
    expect(adminSes.permissionRequests).toBe(1)
    expect(adminSes.permissionCheckHandler!({}, 'clipboard-sanitized-write', ADMIN_ORIGIN)).toBe(true)
    expect(adminSes.permissionCheckHandler!({}, 'fullscreen', ADMIN_ORIGIN)).toBe(true)
    for (const denied of ['geolocation', 'media', 'notifications', 'clipboard-read', 'pointerLock', 'window-management', 'idle-detection']) {
      expect(adminSes.permissionCheckHandler!({}, denied, ADMIN_ORIGIN)).toBe(false)
    }
    // The redirect path arms ONLY the permission handlers — the save-dialog
    // download installer stays owned by the dedicated will-attach branch.
    expect(downloadInstalls).toEqual([])

    // The payment redirect through the same handler is unaffected: the
    // partition lands on its own narrowed install, and the admin install
    // above is not disturbed.
    const paymentPartition = paymentCenterPartitionForScope({ accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: 'ws-1' })
    __attachWebviewPermissionHandlersForTests(paymentPartition)
    const paymentSes = sessions.get(paymentPartition)!
    expect(paymentSes.permissionChecks).toBe(1)
    expect(paymentSes.permissionRequests).toBe(1)
    expect(paymentSes.permissionCheckHandler!({}, 'clipboard-sanitized-write', ADMIN_ORIGIN)).toBe(true)
    expect(paymentSes.permissionCheckHandler!({}, 'geolocation', ADMIN_ORIGIN)).toBe(false)
    expect(adminSes.permissionCheckHandler!({}, 'geolocation', ADMIN_ORIGIN)).toBe(false)
    expect(downloadInstalls).toEqual([])

    // Idempotent per partition: a repeat call does not reinstall.
    __attachWebviewPermissionHandlersForTests(ENTERPRISE_PARTITION)
    expect(sessions.get(ENTERPRISE_PARTITION)!.permissionChecks).toBe(1)
  })
})
