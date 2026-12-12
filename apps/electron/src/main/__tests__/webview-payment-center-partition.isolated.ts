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
const prepareGuestCalls: Array<{ hostId: number; src: string }> = []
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
    prepareGuest: (hostId: number, src: string) => {
      prepareGuestCalls.push({ hostId, src })
    },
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
  // browser-file-protocol (imported via webview-security's guard opening)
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
  paymentCenterPartitionForScope,
  tabAppPartitionForScope,
} = await import('../../shared/tab-browser-partition')
const {
  __resetWebviewSecurityForTests,
  installWebviewSecurityHandlers,
  setPaymentCenterPartitionRegistrar,
  setPaymentCenterPolicy,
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
const SCOPE = { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: WORKSPACE }
const OWN_PAYMENT_PARTITION = paymentCenterPartitionForScope(SCOPE)
const OWN_TAB_APP_PARTITION = tabAppPartitionForScope(SCOPE)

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

type WindowOpenHandler = (details: { url: string }) => unknown

function makeGuestWebview(
  hostId: number,
  partition: string,
): Record<string, unknown> & Emitting & { windowOpenHandler: WindowOpenHandler | null } {
  const handlers = new Map<string, (...args: unknown[]) => void>()
  const guest: Record<string, unknown> & Emitting & { windowOpenHandler: WindowOpenHandler | null } = {
    getType: () => 'webview',
    id: 500 + hostId,
    session: electronMock.session.fromPartition(partition),
    hostWebContents: { id: hostId },
    on: (event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, handler)
    },
    // Review F3: capture the shared popup handler instead of discarding it.
    setWindowOpenHandler: (handler: WindowOpenHandler) => {
      guest.windowOpenHandler = handler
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
): { prevented: boolean; webPreferences: Record<string, unknown> } {
  let prevented = false
  const event = {
    preventDefault: () => {
      prevented = true
    },
  }
  const webPreferences: Record<string, unknown> = { partition }
  const params: Record<string, unknown> = { src }
  host.emit('will-attach-webview', event, webPreferences, params)
  return { prevented, webPreferences }
}

describe('webview-security payment center gate and navigation (POO-259 U3)', () => {
  const registeredPartitions: Array<{
    partition: string
    scope: { accountId: string; productSpaceId: string; workspaceId: string }
  }> = []

  beforeEach(() => {
    sessions.clear()
    openExternalCalls.length = 0
    prepareGuestCalls.length = 0
    logEntries.length = 0
    registeredPartitions.length = 0
    webContentsCreated = null

    __resetWebviewSecurityForTests()
    setRuntimeActiveProductSpace(null)
    setSyncTrustedProductSpaceAccountId(ACCOUNT)
    setRuntimeActiveProductSpaceAccount(ACCOUNT)
    setRuntimeActiveProductSpace(SPACE)
    setWebviewScopeResolver({
      getWorkspaceForWebContentsId: (id) => (id === 1 ? WORKSPACE : null),
    })
    setPaymentCenterPolicy({ adminOrigin: ADMIN_ORIGIN })
    setPaymentCenterPartitionRegistrar((partition, scope) => {
      registeredPartitions.push({ partition, scope })
    })
    installWebviewSecurityHandlers()
  })

  it('allows matching payment partition on configured admin /pay/ path with narrowed permissions and no prepareGuest', () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)

    const { prevented, webPreferences } = attachWebview(
      host,
      OWN_PAYMENT_PARTITION,
      `${ADMIN_ORIGIN}/pay/${SPACE}/credits/consumption`,
    )

    expect(prevented).toBe(false)
    expect(webPreferences.nodeIntegration).toBe(false)
    expect(webPreferences.contextIsolation).toBe(true)
    expect(webPreferences.sandbox).toBe(true)
    expect(prepareGuestCalls).toEqual([])
    expect(registeredPartitions).toEqual([{ partition: OWN_PAYMENT_PARTITION, scope: SCOPE }])

    const ses = sessions.get(OWN_PAYMENT_PARTITION)!
    expect(ses.permissionChecks).toBe(1)
    expect(ses.permissionRequests).toBe(1)

    // Narrowed permission set: ONLY clipboard-sanitized-write and fullscreen.
    expect(ses.permissionCheckHandler!({}, 'clipboard-sanitized-write', ADMIN_ORIGIN)).toBe(true)
    expect(ses.permissionCheckHandler!({}, 'fullscreen', ADMIN_ORIGIN)).toBe(true)
    for (const denied of ['geolocation', 'media', 'notifications', 'clipboard-read', 'pointerLock', 'window-management', 'idle-detection']) {
      expect(ses.permissionCheckHandler!({}, denied, ADMIN_ORIGIN)).toBe(false)
      let reqAllowed: boolean | undefined
      ses.permissionRequestHandler!({}, denied, (allowed) => { reqAllowed = allowed }, { requestingOrigin: ADMIN_ORIGIN })
      expect(reqAllowed).toBe(false)
    }

    let clipAllowed: boolean | undefined
    ses.permissionRequestHandler!({}, 'clipboard-sanitized-write', (allowed) => { clipAllowed = allowed }, { requestingOrigin: ADMIN_ORIGIN })
    expect(clipAllowed).toBe(true)
    let fullAllowed: boolean | undefined
    ses.permissionRequestHandler!({}, 'fullscreen', (allowed) => { fullAllowed = allowed }, { requestingOrigin: ADMIN_ORIGIN })
    expect(fullAllowed).toBe(true)

    // POO-281: the DIRECT entry URL Main actually builds is the BARE payment
    // home `/pay/<psid>` (no deeper path segment) — pin that exact shape
    // through the gate as well, alongside the deeper legacy-shaped URL above.
    const direct = attachWebview(host, OWN_PAYMENT_PARTITION, `${ADMIN_ORIGIN}/pay/${SPACE}`)
    expect(direct.prevented).toBe(false)
  })

  it('blocks wrong origin on a payment partition', () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)

    for (const badSrc of [
      'https://evil.example.com/pay/space-a/credits/consumption',
      'http://polo-admin.example.com/pay/space-a/credits/consumption',
      'https://polo-admin.example.com:8443/pay/space-a/credits/consumption',
    ]) {
      const { prevented } = attachWebview(host, OWN_PAYMENT_PARTITION, badSrc)
      expect(prevented).toBe(true)
    }
    expect(registeredPartitions).toEqual([])
  })

  it('blocks non-/pay/ paths and non-http(s) schemes on a payment partition', () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)

    for (const badSrc of [
      `${ADMIN_ORIGIN}/`,
      `${ADMIN_ORIGIN}/pay`,
      `${ADMIN_ORIGIN}/payment/credits`,
      `${ADMIN_ORIGIN}/admin/users`,
      'file:///pay/handoff',
      'javascript:alert(1)',
      'data:text/html,hi',
      '',
      undefined,
    ]) {
      const { prevented } = attachWebview(host, OWN_PAYMENT_PARTITION, badSrc)
      expect(prevented).toBe(true)
    }
    expect(registeredPartitions).toEqual([])
  })

  it('blocks another account, ProductSpace, or Workspace payment partition', () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)

    const foreignPartitions = [
      paymentCenterPartitionForScope({ accountId: 'account-b', productSpaceId: SPACE, workspaceId: WORKSPACE }),
      paymentCenterPartitionForScope({ accountId: ACCOUNT, productSpaceId: 'space-b', workspaceId: WORKSPACE }),
      paymentCenterPartitionForScope({ accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: 'ws-2' }),
      'persist:payment-center-forged',
    ]
    for (const partition of foreignPartitions) {
      const { prevented } = attachWebview(host, partition, `${ADMIN_ORIGIN}/pay/${SPACE}/credits/consumption`)
      expect(prevented).toBe(true)
    }
    expect(registeredPartitions).toEqual([])
  })

  it('blocks payment partitions in local-account and closed decisions', () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)

    // local-account: signed out, no fence.
    setSyncTrustedProductSpaceAccountId(null)
    setRuntimeActiveProductSpace(null)
    expect(attachWebview(host, OWN_PAYMENT_PARTITION, `${ADMIN_ORIGIN}/pay/handoff`).prevented).toBe(true)

    // closed: unknown account state.
    setSyncTrustedProductSpaceAccountState({ status: 'unknown' })
    expect(attachWebview(host, OWN_PAYMENT_PARTITION, `${ADMIN_ORIGIN}/pay/handoff`).prevented).toBe(true)

    // closed: authenticated without fence.
    setSyncTrustedProductSpaceAccountId(ACCOUNT)
    setRuntimeActiveProductSpace(null)
    expect(attachWebview(host, OWN_PAYMENT_PARTITION, `${ADMIN_ORIGIN}/pay/handoff`).prevented).toBe(true)

    // closed: window without workspace mapping.
    setRuntimeActiveProductSpaceAccount(ACCOUNT)
    setRuntimeActiveProductSpace(SPACE)
    const unknownHost = makeHostWindow(99)
    webContentsCreated?.({}, unknownHost)
    expect(attachWebview(unknownHost, OWN_PAYMENT_PARTITION, `${ADMIN_ORIGIN}/pay/handoff`).prevented).toBe(true)
  })

  it('fails closed when payment center policy is not injected or reset', () => {
    setPaymentCenterPolicy(null)
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)

    expect(attachWebview(host, OWN_PAYMENT_PARTITION, `${ADMIN_ORIGIN}/pay/handoff`).prevented).toBe(true)

    // Reset seam also clears the injected policy.
    setPaymentCenterPolicy({ adminOrigin: ADMIN_ORIGIN })
    expect(attachWebview(host, OWN_PAYMENT_PARTITION, `${ADMIN_ORIGIN}/pay/handoff`).prevented).toBe(false)

    __resetWebviewSecurityForTests()
    setWebviewScopeResolver({ getWorkspaceForWebContentsId: (id) => (id === 1 ? WORKSPACE : null) })
    installWebviewSecurityHandlers()
    const hostAfterReset = makeHostWindow(1)
    webContentsCreated?.({}, hostAfterReset)
    expect(attachWebview(hostAfterReset, OWN_PAYMENT_PARTITION, `${ADMIN_ORIGIN}/pay/handoff`).prevented).toBe(true)
  })

  it('allows same-origin navigation, opens cross-origin http(s) externally, blocks cross-origin redirects, and blocks dangerous schemes without opening', () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)
    expect(attachWebview(host, OWN_PAYMENT_PARTITION, `${ADMIN_ORIGIN}/pay/handoff`).prevented).toBe(false)

    const guest = makeGuestWebview(1, OWN_PAYMENT_PARTITION)
    webContentsCreated?.({}, guest)

    // Same admin origin: allowed on will-navigate and will-redirect.
    let prevented = false
    guest.emit('will-navigate', { preventDefault: () => { prevented = true } }, `${ADMIN_ORIGIN}/pay/${SPACE}/credits/consumption`)
    expect(prevented).toBe(false)
    expect(openExternalCalls).toEqual([])

    prevented = false
    guest.emit('will-redirect', { preventDefault: () => { prevented = true } }, `${ADMIN_ORIGIN}/pay/${SPACE}/orders`)
    expect(prevented).toBe(false)
    expect(openExternalCalls).toEqual([])

    // Cross-origin http(s) top-level navigation: prevented AND handed to shell.openExternal.
    prevented = false
    guest.emit('will-navigate', { preventDefault: () => { prevented = true } }, 'https://docs.example.com/billing-faq')
    expect(prevented).toBe(true)
    expect(openExternalCalls).toEqual(['https://docs.example.com/billing-faq'])

    // Cross-origin redirect: prevented and logged ONLY — never opened externally.
    openExternalCalls.length = 0
    prevented = false
    guest.emit('will-redirect', { preventDefault: () => { prevented = true } }, 'https://other.example.com/bounce')
    expect(prevented).toBe(true)
    expect(openExternalCalls).toEqual([])

    // Dangerous schemes and internal deeplinks: blocked without calling shell.openExternal.
    for (const badUrl of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'poloai://action/dangerous',
      'not-a-valid-url',
    ]) {
      prevented = false
      guest.emit('will-navigate', { preventDefault: () => { prevented = true } }, badUrl)
      expect(prevented).toBe(true)
      expect(openExternalCalls).toEqual([])
    }
  })

  it('leaves non-payment guest navigation unchanged', () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)
    expect(attachWebview(host, OWN_TAB_APP_PARTITION, 'https://app.example.com').prevented).toBe(false)

    const tabAppGuest = makeGuestWebview(1, OWN_TAB_APP_PARTITION)
    webContentsCreated?.({}, tabAppGuest)

    // Non-payment guest can navigate to any http(s) origin without external open.
    let prevented = false
    tabAppGuest.emit('will-navigate', { preventDefault: () => { prevented = true } }, 'https://third-party.example.com/page')
    expect(prevented).toBe(false)
    expect(openExternalCalls).toEqual([])

    // Non-payment guest redirect is untouched.
    prevented = false
    tabAppGuest.emit('will-redirect', { preventDefault: () => { prevented = true } }, 'https://third-party.example.com/redirect')
    expect(prevented).toBe(false)
    expect(openExternalCalls).toEqual([])
  })

  it('redacts fragments/tickets from payment logs (records origin, path, and hasTicket only)', () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)

    const secretTicket = 'super-secret-handoff-ticket-987654321'
    const badAttachUrl = `https://evil.example.com/pay/handoff?foo=bar#ticket=${secretTicket}`
    expect(attachWebview(host, OWN_PAYMENT_PARTITION, badAttachUrl).prevented).toBe(true)

    // Also verify navigation and redirect logs for an allowed payment guest.
    expect(attachWebview(host, OWN_PAYMENT_PARTITION, `${ADMIN_ORIGIN}/pay/handoff#ticket=${secretTicket}`).prevented).toBe(false)
    const guest = makeGuestWebview(1, OWN_PAYMENT_PARTITION)
    webContentsCreated?.({}, guest)

    guest.emit('will-navigate', { preventDefault: () => {} }, `https://outside.example.com/land#ticket=${secretTicket}`)
    guest.emit('will-redirect', { preventDefault: () => {} }, `https://outside.example.com/bounce#ticket=${secretTicket}`)

    const serialized = JSON.stringify(logEntries)
    expect(serialized).not.toContain(secretTicket)
    expect(serialized).not.toContain('foo=bar')
    expect(serialized).toContain('"origin":"https://evil.example.com"')
    expect(serialized).toContain('"path":"/pay/handoff"')
    expect(serialized).toContain('"hasTicket":true')
  })

  it('never logs a payment guest popup URL in full (origin/path/hasTicket only)', async () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)
    // will-attach registers the partition's session as a payment guest.
    expect(attachWebview(host, OWN_PAYMENT_PARTITION, `${ADMIN_ORIGIN}/pay/handoff`).prevented).toBe(false)

    const secretTicket = 'popup-secret-ticket-424242'
    const guest = makeGuestWebview(1, OWN_PAYMENT_PARTITION)
    webContentsCreated?.({}, guest)
    expect(typeof guest.windowOpenHandler).toBe('function')

    // Dangerous/internal popup: blocked, and the block log must be redacted.
    guest.windowOpenHandler!({ url: `poloai://pay/ticket?ticket=${secretTicket}` })
    expect(openExternalCalls).toEqual([])

    // External-open failure path (openExternal rejects): the failure log
    // must also carry the redacted descriptor only.
    const previousOpenExternal = electronMock.shell.openExternal
    electronMock.shell.openExternal = async (url: string) => {
      openExternalCalls.push(url)
      throw new Error('no external browser in tests')
    }
    try {
      guest.windowOpenHandler!({ url: `https://evil.example.com/pay/handoff?foo=bar#ticket=${secretTicket}` })
    } finally {
      electronMock.shell.openExternal = previousOpenExternal
    }
    await new Promise((resolve) => setTimeout(resolve, 0))

    const serialized = JSON.stringify(logEntries)
    expect(serialized).not.toContain(secretTicket)
    expect(serialized).not.toContain('foo=bar')
    expect(serialized).toContain('"hasTicket":true')
    expect(serialized).toContain('"origin":"https://evil.example.com"')
    expect(serialized).toContain('"path":"/pay/handoff"')

    // Contrast: a NON-payment guest's popup failure keeps the shared
    // descriptor (full URL via the mocked describeUrlForLog) — the gate is
    // payment-specific.
    logEntries.length = 0
    const tabAppGuest = makeGuestWebview(2, OWN_TAB_APP_PARTITION)
    webContentsCreated?.({}, tabAppGuest)
    electronMock.shell.openExternal = async (url: string) => {
      openExternalCalls.push(url)
      throw new Error('no external browser in tests')
    }
    try {
      tabAppGuest.windowOpenHandler!({ url: `https://docs.example.com/faq?foo=bar#ticket=${secretTicket}` })
    } finally {
      electronMock.shell.openExternal = previousOpenExternal
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(JSON.stringify(logEntries)).toContain(`https://docs.example.com/faq?foo=bar#ticket=${secretTicket}`)
  })

  it('redacts a ticketed admin-origin src when the renderer MISLABELS the partition (descriptor picked by src shape)', () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)

    // A tab-app partition of ANOTHER account: neither payment nor admin (the
    // dedicated branches never run), so the generic mismatch branch logs the
    // src. The src IS a ticketed embedded-console landing URL on the
    // configured admin origin — both the /console/handoff and the /pay/
    // shape — so the log must carry the origin/path/hasTicket descriptor
    // only, as its own windowLog argument (a template string would render
    // "[object Object]").
    const mislabeledPartition = tabAppPartitionForScope({ accountId: 'account-b', productSpaceId: SPACE, workspaceId: WORKSPACE })
    const secretTicket = 'mislabeled-attach-secret-ticket-13579'
    const mislabeledHandoff = attachWebview(
      host,
      mislabeledPartition,
      `${ADMIN_ORIGIN}/console/handoff#ticket=${secretTicket}`,
    )
    expect(mislabeledHandoff.prevented).toBe(true)
    const mislabeledPay = attachWebview(
      host,
      mislabeledPartition,
      `${ADMIN_ORIGIN}/pay/${SPACE}/credits/consumption#ticket=${secretTicket}`,
    )
    expect(mislabeledPay.prevented).toBe(true)

    const serialized = JSON.stringify(logEntries)
    expect(serialized).not.toContain(secretTicket)
    expect(serialized).not.toContain('[object Object]')
    expect(serialized).toContain('"origin":"https://polo-admin.example.com"')
    expect(serialized).toContain('"path":"/console/handoff"')
    expect(serialized).toContain(`"path":"/pay/${SPACE}/credits/consumption"`)
    expect(serialized).toContain('"hasTicket":true')
    // The block record keeps its own context args alongside the descriptor.
    expect(serialized).toContain('blocked webview with unexpected partition')
    expect(serialized).toContain(`expected=${OWN_TAB_APP_PARTITION}`)
  })

  it('keeps the generic full-URL descriptor for a mislabeled attach whose src is NOT an embedded-console shape', () => {
    const host = makeHostWindow(1)
    webContentsCreated?.({}, host)

    // A plain third-party URL on a mislabeled partition keeps the shared
    // descriptor — the redaction is scoped to the embedded-console src
    // shapes, not to every blocked attach.
    const mislabeledPartition = tabAppPartitionForScope({ accountId: 'account-b', productSpaceId: SPACE, workspaceId: WORKSPACE })
    expect(attachWebview(host, mislabeledPartition, 'https://docs.example.com/page?foo=bar').prevented).toBe(true)

    const serialized = JSON.stringify(logEntries)
    expect(serialized).toContain('https://docs.example.com/page?foo=bar')
    expect(serialized).not.toContain('"hasTicket"')
  })
})
