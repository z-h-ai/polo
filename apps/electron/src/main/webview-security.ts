import { getAppSdkBridge, setAppSdkWorkspaceResolver } from './app-sdk-service'
import { app, session, shell } from 'electron'
import { classifyExternalUrl, formatBlockedUrlError } from '@polo-ai/shared/utils/url-safety'
import { BROWSER_PANE_SESSION_PARTITION } from './browser-pane-manager'
import { isPageNavigationProtocolAllowed } from './browser-navigation-scheme'
import { isRegisteredFileTabWebContents } from './browser-file-protocol'
import { describeUrlForLog } from './deep-link-log'
import { windowLog } from './logger'
import { extractPoloBridgeCapabilities, getUiCardRegistry } from './ui-card-registry'
import {
  adminConsolePartitionForAccount,
  adminConsoleSideFromPartition,
  isAdminConsolePartition,
  isPaymentCenterPartition,
  legacyTabAppPartitionForScope,
  paymentCenterPartitionForScope,
  tabAppPartitionForScope,
  type AdminConsoleSide,
} from '../shared/tab-browser-partition'
import {
  getRuntimeActiveProductSpace,
  getRuntimeActiveProductSpaceAccount,
} from '@polo-ai/server-core/runtime/product-space-executions'
import { getSyncTrustedProductSpaceAccountState } from '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'

const allow = new Set([
  'fullscreen',
  'pointerLock',
  'window-management',
  'notifications',
  'geolocation',
  'media',
  'clipboard-read',
  'clipboard-sanitized-write',
  'idle-detection',
])

const handledPartitions = new Set<string>()
const cleanedLegacyPartitions = new Set<string>()

/**
 * Main-trusted validator for a genui canvas guest's initial src (POO-102
 * review): the session id comes from the already-gated partition name and the
 * src must be a `data:` URL or a `file:` URL that resolves to a generated
 * bundle under that session's data directory. Wired from the genui RPC
 * handler registration (which owns the session/storage deps); while unset the
 * verdict is fail-closed — `data:` only.
 */
type GenUiGuestSrcValidator = (sessionId: string, src: string) => boolean
let genUiGuestSrcValidator: GenUiGuestSrcValidator | null = null

export function setGenUiGuestSrcValidator(validator: GenUiGuestSrcValidator | null): void {
  genUiGuestSrcValidator = validator
}

/** Recovers the chat session id from a validated genui-app-<sessionId> partition. */
export function sessionIdFromGenUiPartition(partition: string): string {
  return partition.replace(/^genui-app-/, '')
}

/**
 * POO-103: the one deep-link shape a canvas guest may navigate to —
 * `poloai://action/ui-event/{sessionId}`. Forwarded to the ui-event handler
 * (wired below), never navigated. Everything else from a canvas guest stays
 * blocked.
 */
export function isGenUiGuestUiEventUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return (
      parsed.protocol === 'poloai:' &&
      parsed.hostname === 'action' &&
      parsed.pathname.split('/').filter(Boolean)[0] === 'ui-event'
    )
  } catch {
    return false
  }
}

type GenUiGuestDeepLinkForwarder = (url: string, guestWebContentsId: number) => void
let genUiGuestDeepLinkForwarder: GenUiGuestDeepLinkForwarder | null = null

/**
 * P1-3/P2-1 canvas app data channel hooks, installed by the genui RPC handler
 * registration (which owns the data-channel deps). did-attach carries the
 * validated initial src so the observer can read the document's
 * polo-app-data declaration; dom-ready re-injects once the page can actually
 * receive postMessage; destroyed releases the card's channel and watcher.
 * While unset the channel is simply inert — fail closed.
 */
export interface GenUiGuestAppDataHooks {
  onGuestAttached(info: { sessionId: string; guestWebContentsId: number; hostWebContentsId: number; src: string }): void
  onGuestDomReady(guestWebContentsId: number): void
  onGuestDestroyed(guestWebContentsId: number): void
}

let genUiGuestAppDataHooks: GenUiGuestAppDataHooks | null = null

export function setGenUiGuestAppDataHooks(hooks: GenUiGuestAppDataHooks | null): void {
  genUiGuestAppDataHooks = hooks
}

/**
 * Wires the ui-event forwarding (from the genui handler registration, which
 * owns the ui-event deps). Setter injection keeps this module free of the
 * bridge/registry import graph. While unset, canvas-guest ui-event URLs are
 * simply dropped (fail closed).
 */
export function setGenUiGuestDeepLinkForwarder(forwarder: GenUiGuestDeepLinkForwarder | null): void {
  genUiGuestDeepLinkForwarder = forwarder
}

// ── POO-103 attach correlation ───────────────────────────────────────────────
// will-attach knows the validated src (and therefore the document's bridge
// capability declaration) but not the guest id; did-attach knows the guest but
// not the src. A short FIFO queue per host correlates the two — webviews of
// one window attach in creation order. Entries expire quickly: a miss only
// ever costs the card its (optional) capability grant, never grants one.

interface PendingGenUiAttach {
  partition: string
  src: string
  hostWebContentsId: number
  queuedAt: number
}

const GENUI_ATTACH_PENDING_TTL_MS = 10_000
let pendingGenUiAttaches: PendingGenUiAttach[] = []

function queuePendingGenUiAttach(entry: PendingGenUiAttach): void {
  const now = Date.now()
  pendingGenUiAttaches = pendingGenUiAttaches.filter(pending => now - pending.queuedAt <= GENUI_ATTACH_PENDING_TTL_MS)
  pendingGenUiAttaches.push(entry)
}

function takePendingGenUiAttach(hostWebContentsId: number, guest: Electron.WebContents): PendingGenUiAttach | undefined {
  const now = Date.now()
  const index = pendingGenUiAttaches.findIndex(
    pending =>
      pending.hostWebContentsId === hostWebContentsId &&
      now - pending.queuedAt <= GENUI_ATTACH_PENDING_TTL_MS &&
      matchesPartition(pending.partition, guest),
  )
  if (index < 0) return undefined
  const [entry] = pendingGenUiAttaches.splice(index, 1)
  return entry
}

function matchesPartition(partitionName: string, guest: Electron.WebContents): boolean {
  try {
    return session.fromPartition(partitionName) === guest.session
  } catch {
    return false
  }
}

/**
 * Whether the initial src of a genui canvas guest may load. `data:` URLs are
 * inert (no network — the fence below cancels every non-file/data/blob
 * request — and no navigation). Everything else needs the Main-trusted path
 * validator; a missing validator fails closed.
 */
function isAllowedGenUiGuestSrc(partition: string, src: string | undefined): boolean {
  if (typeof src !== 'string' || src.length === 0) return false
  try {
    const parsed = new URL(src)
    if (parsed.protocol === 'data:') return true
    if (parsed.protocol !== 'file:') return false
  } catch {
    return false
  }
  return genUiGuestSrcValidator?.(sessionIdFromGenUiPartition(partition), src) ?? false
}

/**
 * Ephemeral per-session partition namespace for generate_app canvas guests.
 * The strict shape doubles as the will-attach allow-list: it can never carry
 * the `persist:` prefix (in-memory storage only, so canvas state dies with
 * the guest and can never leak across accounts, ProductSpaces or restarts),
 * and it can never collide with the scoped tab-app or browser-pane
 * partitions that the gate below expects.
 */
export const GENUI_APP_PARTITION_PATTERN = /^genui-app-[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export function isGenUiAppPartition(partition: string | undefined | null): partition is string {
  return typeof partition === 'string' && GENUI_APP_PARTITION_PATTERN.test(partition)
}

// Session objects created from a genui-app partition, tracked by identity so
// the guest-side popup/navigation policy can recognize canvas guests without
// re-deriving partition names from WebContents.
let genuiGuestSessions = new WeakSet<Electron.Session>()

// Session objects whose canvas policy (network fence + permission deny-all)
// has been installed, tracked by identity — genui partitions are in-memory
// and recreated per process, so identity is stable exactly as long as the
// policy is.
let genUiPolicySessions = new WeakSet<Electron.Session>()

/**
 * Canvas-guest policy (POO-102 review): deliberately separate from the
 * browser-pane/tab-app permission set. A generated bundle is untrusted model
 * output rendered locally, so it gets
 *
 * 1. a fail-closed request fence — every request whose scheme is not
 *    file:/data:/blob: is cancelled (fetch/XHR/WebSocket/images/fonts: a
 *    bundle can never call home even if the static generation scan missed an
 *    encoding), and
 * 2. deny-all permissions — no clipboard, geolocation, media, notifications,
 *    or any other power; the loose `allow` set below stays exclusive to the
 *    user-facing browser surfaces.
 */
function attachGenUiGuestPolicyToSession(ses: Electron.Session): void {
  if (genUiPolicySessions.has(ses)) return
  genUiPolicySessions.add(ses)

  if (typeof ses.setPermissionCheckHandler === 'function') {
    ses.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
      windowLog.warn(
        '[webview-security] genui guest permission denied:',
        permission,
        describeUrlForLog(requestingOrigin),
      )
      return false
    })
  }

  if (typeof ses.setPermissionRequestHandler === 'function') {
    ses.setPermissionRequestHandler((_webContents, permission, callback, details) => {
      const requestingOrigin = (
        details as { requestingOrigin?: string } | undefined
      )?.requestingOrigin ?? 'unknown'
      windowLog.warn(
        '[webview-security] genui guest permission request denied:',
        permission,
        describeUrlForLog(requestingOrigin),
      )
      callback(false)
    })
  }

  if (typeof ses.webRequest?.onBeforeRequest === 'function') {
    ses.webRequest.onBeforeRequest((details, callback) => {
      let allowed = false
      try {
        allowed = ['file:', 'data:', 'blob:'].includes(new URL(details.url).protocol)
      } catch {
        allowed = false
      }
      if (!allowed) {
        windowLog.warn(
          '[webview-security] cancelled genui guest request:',
          String(details.resourceType ?? 'unknown'),
          describeUrlForLog(details.url),
        )
        callback({ cancel: true })
        return
      }
      callback({})
    })
  }
}

function attachGenUiGuestPolicy(partitionName: string): void {
  attachGenUiGuestPolicyToSession(session.fromPartition(partitionName))
}

interface WebviewScopeResolver {
  getWorkspaceForWebContentsId?: (webContentsId: number) => string | null
}

const trustedWebviewScopeResolver: WebviewScopeResolver = {}

// ── POO-259: payment center guests ──────────────────────────────────────────
// The embedded payment center (「积分与用量」) runs on the configured admin
// origin inside its own `persist:payment-center-*` partition. Everything this
// gate needs about it is INJECTED via the setters below — never a static
// import of the config storage / Admin client owning module
// (./payment-center), which would widen every gate test's module graph.
// While no policy is injected, the gate fails CLOSED for payment partitions.

export interface PaymentCenterGatePolicy {
  /** The configured admin origin (`scheme://host[:port]`) guests may load. */
  adminOrigin: string
}

let paymentCenterPolicy: PaymentCenterGatePolicy | null = null

/** Injects the admin origin policy (installed by payment-center.ts). */
export function setPaymentCenterPolicy(policy: PaymentCenterGatePolicy | null): void {
  paymentCenterPolicy = policy
}

type PaymentCenterPartitionRegistrar = (
  partition: string,
  scope: { accountId: string; productSpaceId: string; workspaceId: string },
) => void

let paymentCenterPartitionRegistrar: PaymentCenterPartitionRegistrar | null = null

/**
 * Wires the per-account partition index registrar (owned by
 * payment-center.ts). Called on every allowed payment attach: the in-memory
 * index updates synchronously, the persisted copy is written deferred.
 */
export function setPaymentCenterPartitionRegistrar(registrar: PaymentCenterPartitionRegistrar | null): void {
  paymentCenterPartitionRegistrar = registrar
}

// Payment guest sessions, tracked by identity so the navigation policy below
// recognizes them without re-deriving partition names from WebContents.
let paymentCenterGuestSessions = new WeakSet<Electron.Session>()

// Payment partitions whose narrowed permission policy is installed.
const paymentCenterHandledPartitions = new Set<string>()

// Deliberately narrower than the user-facing browser `allow` set: an admin
// payment page never needs geolocation, media, notifications, etc.
const paymentCenterAllow = new Set(['clipboard-sanitized-write', 'fullscreen'])

// ── POO-326 U5: embedded admin console guests ───────────────────────────────
// Same injection discipline as the payment block above: admin-console.ts (the
// owner of the revoke/download logic) injects everything the gate needs —
// never a static import of it. While no policy is injected, the gate fails
// CLOSED for admin-console partitions.

export interface AdminConsoleGatePolicy {
  /** The configured admin origin (`scheme://host[:port]`) guests may load. */
  adminOrigin: string
}

let adminConsolePolicy: AdminConsoleGatePolicy | null = null

/** Injects the admin origin policy (installed by admin-console.ts). */
export function setAdminConsolePolicy(policy: AdminConsoleGatePolicy | null): void {
  adminConsolePolicy = policy
}

/**
 * The partition download installer (owned by admin-console.ts — save-dialog
 * policy per rule 13). Injected so the gate does not import the module; the
 * gate calls it once per allowed admin-console attach.
 */
type AdminConsoleDownloadInstaller = (partition: string) => void
let adminConsoleDownloadInstaller: AdminConsoleDownloadInstaller | null = null

export function setAdminConsoleDownloadInstaller(installer: AdminConsoleDownloadInstaller | null): void {
  adminConsoleDownloadInstaller = installer
}

// Admin console guest sessions, tracked by identity — same pattern as the
// payment block: the navigation/popup policy below recognizes them without
// re-deriving partition names from WebContents.
let adminConsoleGuestSessions = new WeakSet<Electron.Session>()

// Admin partitions whose narrowed permission policy is installed.
const adminConsoleHandledPartitions = new Set<string>()

// POO-326 U5: the admin permission set starts IDENTICAL to the payment one
// (plan: 权限集先与支付相同，re-pin 时按预发走查结果再定). Deliberately a
// separate set so the admin side can diverge without touching payment.
const adminConsoleAllow = new Set(['clipboard-sanitized-write', 'fullscreen'])

/**
 * The only metadata allowed in payment-guest logs: origin, path and whether
 * the URL carried a fragment (the handoff ticket). Never the search, never
 * the fragment, never the full URL.
 */
function describePaymentUrlForLog(url: string): { origin: string; path: string; hasTicket: boolean } {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { origin: parsed.protocol, path: '', hasTicket: false }
    }
    return { origin: parsed.origin, path: parsed.pathname, hasTicket: parsed.hash.length > 0 }
  } catch {
    return { origin: '(unparseable)', path: '', hasTicket: false }
  }
}

/**
 * Whether an attach src has the embedded-console shape whose landing URL may
 * carry the handoff ticket in its fragment: http(s) on the configured admin
 * origin, path under /pay/ or the /console/handoff landing (exactly, or with
 * a trailing segment). This is ONLY the selection input for the generic
 * attach-block log descriptor — never an allow rule; the dedicated branches
 * keep their own stricter full-URL validation.
 */
function isEmbeddedConsoleSrcForLog(src: string): boolean {
  if (src.length === 0) return false
  let parsed: URL
  try {
    parsed = new URL(src)
  } catch {
    return false
  }
  const adminOrigin = paymentCenterPolicy?.adminOrigin ?? adminConsolePolicy?.adminOrigin
  if (!adminOrigin) return false
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (parsed.origin !== adminOrigin) return false
  const path = parsed.pathname
  return path.startsWith('/pay/') || path === '/console/handoff' || path.startsWith('/console/handoff/')
}

/**
 * Whether the initial src of a payment center guest may load: http(s) on the
 * configured admin origin, path under /pay/. A missing policy fails closed.
 */
function isAllowedPaymentCenterSrc(adminOrigin: string, src: string | undefined): boolean {
  if (typeof src !== 'string' || src.length === 0) return false
  try {
    const parsed = new URL(src)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (parsed.origin !== adminOrigin) return false
    return parsed.pathname.startsWith('/pay/')
  } catch {
    return false
  }
}

/**
 * POO-326 U5: whether the initial src of an admin console guest may load:
 * http(s) on the configured admin origin AND either
 * - the handoff landing path `/console/handoff` (exactly, or with a trailing
 *   segment) — the mounted landing URL by design carries its ticket in the
 *   FRAGMENT (contract C3: `/console/handoff#ticket=…`), so a fragment is
 *   allowed exactly on this shape, or
 * - a path under the side's landing prefix: the enterprise side accepts
 *   `/enterprise/…`; the creator side only `/creator-center` itself or a
 *   `/creator-center/…` subpath — these never carry a fragment.
 * Any query, backslash, foreign origin or traversal shape fails closed (the
 * contract's "不含查询、反斜杠" applies to the whole URL; the landing PATH
 * value itself is fragment-free by C6 and validated again server-side).
 */
function isAllowedAdminConsoleSrc(adminOrigin: string, side: AdminConsoleSide, src: string | undefined): boolean {
  if (typeof src !== 'string' || src.length === 0) return false
  if (src.includes('\\')) return false
  let parsed: URL
  try {
    parsed = new URL(src)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (parsed.origin !== adminOrigin) return false
  if (parsed.search.length > 0) return false
  const path = parsed.pathname
  if (!path.startsWith('/') || path.startsWith('//')) return false
  if (path === '/console/handoff' || path.startsWith('/console/handoff/')) return true
  if (parsed.hash.length > 0) return false
  if (side === 'enterprise') return path.startsWith('/enterprise/')
  return path === '/creator-center' || path.startsWith('/creator-center/')
}

/**
 * Installs the narrowed embedded-console permission policy on a partition —
 * exclusive of `attachWebviewPermissionHandlers` and its loose `allow` set.
 * One installer for BOTH embedded surfaces (payment + admin console): the
 * handled-partition bookkeeping is per surface so the two never install over
 * each other, and the log label keeps each surface's wording (the payment
 * call sites' log text is unchanged).
 */
function attachEmbeddedConsolePermissionHandlers(
  partitionName: string,
  options: {
    handled: Set<string>
    allow: Set<string>
    label: string
  },
): void {
  if (options.handled.has(partitionName)) return
  options.handled.add(partitionName)
  const ses = session.fromPartition(partitionName)

  if (typeof ses.setPermissionCheckHandler === 'function') {
    ses.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
      const allowed = options.allow.has(permission)
      if (!allowed) {
        windowLog.warn(
          `[webview-security] ${options.label} permission check denied:`,
          permission,
          describeUrlForLog(requestingOrigin),
        )
      }
      return allowed
    })
  }

  if (typeof ses.setPermissionRequestHandler === 'function') {
    ses.setPermissionRequestHandler((_webContents, permission, callback, details) => {
      const allowed = options.allow.has(permission)
      if (!allowed) {
        const requestingOrigin = (
          details as { requestingOrigin?: string } | undefined
        )?.requestingOrigin ?? 'unknown'
        windowLog.warn(
          `[webview-security] ${options.label} permission request denied:`,
          permission,
          describeUrlForLog(requestingOrigin),
        )
      }
      callback(allowed)
    })
  }
}

function attachPaymentCenterPermissionHandlers(partitionName: string): void {
  attachEmbeddedConsolePermissionHandlers(partitionName, {
    handled: paymentCenterHandledPartitions,
    allow: paymentCenterAllow,
    label: 'payment center',
  })
}

function attachAdminConsolePermissionHandlers(partitionName: string): void {
  attachEmbeddedConsolePermissionHandlers(partitionName, {
    handled: adminConsoleHandledPartitions,
    allow: adminConsoleAllow,
    label: 'admin console',
  })
}

/**
 * Navigation policy for an embedded console guest (POO-259 payment; POO-326
 * U5 admin console). Same admin origin stays in the tab; any other http(s)
 * navigation is blocked and — for guest-initiated navigations — handed to the
 * system browser after `classifyExternalUrl` (dangerous schemes and internal
 * deeplinks are blocked only, never opened). Cross-origin REDIRECTS never
 * leave the app: they are blocked and logged, since the page did not
 * deliberately send the user there. The log label parameter keeps each
 * surface's wording (payment call sites' text is unchanged).
 */
function guardEmbeddedConsoleGuestNavigation(
  event: { preventDefault: () => void },
  url: string,
  options: {
    allowExternalOpen: boolean
    policy: { adminOrigin: string } | null
    label: string
  },
): void {
  const policy = options.policy
  let parsed: URL | null = null
  try {
    parsed = new URL(url)
  } catch {
    parsed = null
  }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    event.preventDefault()
    windowLog.warn(
      `[webview-security] blocked ${options.label} guest navigation`,
      describePaymentUrlForLog(url),
    )
    return
  }
  if (policy && parsed.origin === policy.adminOrigin) {
    // Same origin as the configured admin: stays inside the embedded tab.
    return
  }
  event.preventDefault()
  const described = describePaymentUrlForLog(url)
  if (!options.allowExternalOpen || !policy) {
    windowLog.warn(`[webview-security] blocked ${options.label} guest redirect`, described)
    return
  }
  const classification = classifyExternalUrl(url)
  if (classification.kind === 'dangerous' || classification.kind === 'internal-deeplink') {
    const reason = classification.kind === 'internal-deeplink'
      ? 'internal_deeplink'
      : formatBlockedUrlError(classification)
    windowLog.warn(`[webview-security] blocked ${options.label} guest external open: ${reason}`, described)
    return
  }
  windowLog.info(
    `[webview-security] handing ${options.label} guest navigation to the system browser`,
    described,
  )
  void shell.openExternal(url).catch((error) => {
    windowLog.warn(
      `[webview-security] failed to open ${options.label} navigation externally: ${error instanceof Error ? error.message : String(error)}`,
      described,
    )
  })
}

function guardPaymentCenterGuestNavigation(
  event: { preventDefault: () => void },
  url: string,
  options: { allowExternalOpen: boolean },
): void {
  guardEmbeddedConsoleGuestNavigation(event, url, {
    allowExternalOpen: options.allowExternalOpen,
    policy: paymentCenterPolicy,
    label: 'payment center',
  })
}

/**
 * Wires the Main-trusted window→Workspace mapping. The account and
 * ProductSpace are always read synchronously from the runtime fence so an
 * account change is reflected at every attach, never cached.
 */
export function setWebviewScopeResolver(resolver: WebviewScopeResolver): void {
  trustedWebviewScopeResolver.getWorkspaceForWebContentsId = resolver.getWorkspaceForWebContentsId
  setAppSdkWorkspaceResolver(id => resolver.getWorkspaceForWebContentsId?.(id) ?? null)
}

/** Test seam: resets the caches and the scope resolver. */
export function __resetWebviewSecurityForTests(): void {
  handledPartitions.clear()
  cleanedLegacyPartitions.clear()
  genuiGuestSessions = new WeakSet()
  genUiPolicySessions = new WeakSet()
  genUiGuestSrcValidator = null
  genUiGuestDeepLinkForwarder = null
  genUiGuestAppDataHooks = null
  pendingGenUiAttaches = []
  paymentCenterPolicy = null
  paymentCenterPartitionRegistrar = null
  paymentCenterGuestSessions = new WeakSet()
  paymentCenterHandledPartitions.clear()
  adminConsolePolicy = null
  adminConsoleDownloadInstaller = null
  adminConsoleGuestSessions = new WeakSet()
  adminConsoleHandledPartitions.clear()
  delete trustedWebviewScopeResolver.getWorkspaceForWebContentsId
}

/**
 * The attach-time trust decision for one host window:
 *
 * - `scoped`: a committed fence bound to the authenticated account AND a
 *   resolved Workspace — the guest must use exactly the derived partition.
 * - `local-account`: genuinely signed out — no authenticated Admin session
 *   AND no committed fence — only the shared browser-pane partition is
 *   acceptable.
 * - `closed`: any partial state — authenticated but no fence (contract
 *   blocked, logout's revoke step, startup re-bootstrap: revoking the fence
 *   clears the fence account while the Admin session lives on), a fence
 *   bound to another account, or a missing Workspace mapping — NO partition
 *   is acceptable; the webview is prevented unconditionally.
 *
 * The authenticated account comes from a lifecycle-maintained synchronous
 * mirror (Admin session commits/ends), NOT from the runtime fence, which a
 * revoke clears together with the fence.
 */
type TabAppAttachDecision =
  | { mode: 'scoped'; partition: string; accountId: string; productSpaceId: string; workspaceId: string }
  | { mode: 'local-account' }
  | { mode: 'closed' }

function decideTabAppAttach(
  hostWebContentsId: number,
): TabAppAttachDecision {
  // The lifecycle-maintained mirror is tri-state: `unknown` means the
  // persisted credentials have not been read yet (process start before the
  // initial restore) — neither signed in nor signed out is known, so the
  // decision is fail-closed. Main awaits the initial restore before creating
  // the first window, so `unknown` is a transient strictly-narrower state.
  const accountState = getSyncTrustedProductSpaceAccountState()
  if (accountState.status === 'unknown') {
    return { mode: 'closed' }
  }
  const authenticatedAccountId = accountState.status === 'authenticated'
    ? accountState.accountId
    : null
  const fenceAccountId = getRuntimeActiveProductSpaceAccount()
  const productSpaceId = getRuntimeActiveProductSpace()
  if (!authenticatedAccountId) {
    // Confirmed signed out: a leftover fence would be unowned runtime
    // state — fail closed; otherwise the pre-ProductSpace local-account
    // window.
    return productSpaceId ? { mode: 'closed' } : { mode: 'local-account' }
  }
  if (!productSpaceId || fenceAccountId !== authenticatedAccountId) {
    // Authenticated but the ProductSpace scope is gone, mid-rebuild, or
    // bound to a replaced account — fail closed.
    return { mode: 'closed' }
  }
  const workspaceId = trustedWebviewScopeResolver.getWorkspaceForWebContentsId?.(hostWebContentsId)
  if (!workspaceId) {
    // A fence whose window→Workspace mapping is missing is an incomplete
    // scope — never degrade to a shared partition.
    return { mode: 'closed' }
  }
  return {
    mode: 'scoped',
    partition: tabAppPartitionForScope({ accountId: authenticatedAccountId, productSpaceId, workspaceId }),
    accountId: authenticatedAccountId,
    productSpaceId,
    workspaceId,
  }
}

/**
 * Installs the webview permission policy on a session partition. The base
 * browser-pane partition is handled eagerly; scoped tab-app partitions are
 * attached at `will-attach-webview` (before the guest navigates) and — as
 * defense in depth — on guest web-contents creation.
 *
 * Genui canvas partitions are redirected to their own deny-all + fenced
 * policy: the loose `allow` set must never govern a generated bundle, no
 * matter which future call site passes the partition name in.
 *
 * POO-326 review: the embedded console partitions are redirected the same
 * way as the payment partition — a future call site that misroutes an admin
 * console partition here must land on the narrowed permission set, never on
 * the loose browser `allow` list.
 */
function attachWebviewPermissionHandlers(partitionName: string): void {
  if (isGenUiAppPartition(partitionName)) {
    attachGenUiGuestPolicy(partitionName)
    return
  }
  if (isPaymentCenterPartition(partitionName)) {
    attachPaymentCenterPermissionHandlers(partitionName)
    return
  }
  if (isAdminConsolePartition(partitionName)) {
    attachAdminConsolePermissionHandlers(partitionName)
    return
  }
  if (handledPartitions.has(partitionName)) return
  handledPartitions.add(partitionName)
  const ses = session.fromPartition(partitionName)

  if (typeof ses.setPermissionCheckHandler === 'function') {
    ses.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
      const allowed = allow.has(permission)
      if (!allowed) {
        windowLog.warn(
          `[webview-security] permission check denied: ${permission}`,
          describeUrlForLog(requestingOrigin),
        )
      }
      return allowed
    })
  }

  if (typeof ses.setPermissionRequestHandler === 'function') {
    ses.setPermissionRequestHandler((_webContents, permission, callback, details) => {
      const allowed = allow.has(permission)
      if (!allowed) {
        const requestingOrigin = (
          details as { requestingOrigin?: string } | undefined
        )?.requestingOrigin ?? 'unknown'
        windowLog.warn(
          `[webview-security] permission request denied: ${permission}`,
          describeUrlForLog(requestingOrigin),
        )
      }
      callback(allowed)
    })
  }
}

/**
 * Test seam: the embedded-console redirects inside
 * `attachWebviewPermissionHandlers` are pure defense in depth — the real
 * attach flow routes those partitions through their dedicated will-attach
 * branches first, so only a future misrouting call site can reach them.
 * Exposed so the redirect itself stays under test.
 */
export const __attachWebviewPermissionHandlersForTests = attachWebviewPermissionHandlers

/**
 * One-shot cleanup of the superseded 32-bit tab-app partitions: after the
 * digest change the old `persist:tab-app-<fnv>` cookies/storage are orphaned
 * (never loaded again), so they are cleared instead of lingering.
 */
function cleanupLegacyTabAppPartition(legacyPartition: string): void {
  if (cleanedLegacyPartitions.has(legacyPartition)) return
  cleanedLegacyPartitions.add(legacyPartition)
  try {
    void session.fromPartition(legacyPartition).clearStorageData().catch(error => {
      windowLog.warn(
        '[webview-security] legacy tab-app partition cleanup failed:',
        error instanceof Error ? error.message : String(error),
      )
    })
  } catch (error) {
    windowLog.warn(
      '[webview-security] legacy tab-app partition cleanup failed:',
      error instanceof Error ? error.message : String(error),
    )
  }
}

function clearLegacyPartitionsForScope(
  accountId: string,
  productSpaceId: string,
  workspaceId: string,
): void {
  // The superseded 425e90a1 naming hashed the JSON triple INCLUDING the
  // workspace id with its own prefix — reproduce that exact name so the
  // orphaned storage of this tuple's workspaces is actually cleared.
  const legacyPartition = legacyTabAppPartitionForScope({
    accountId,
    productSpaceId,
    workspaceId,
  })
  cleanupLegacyTabAppPartition(legacyPartition)
}

// Only Main-created persistent canvas carriers may host the named session's guest.
const genUiCarriers = new Map<number, string>()
export function registerGenUiCarrier(webContentsId: number, sessionId: string): void { genUiCarriers.set(webContentsId, sessionId) }
export function unregisterGenUiCarrier(webContentsId: number): void { genUiCarriers.delete(webContentsId) }
/** POO-265 U7: the canvas carrier a webContents id belongs to (guest host lookup for area shortcuts), or null. */
export function getGenUiCarrierSessionId(webContentsId: number): string | null { return genUiCarriers.get(webContentsId) ?? null }

export function installWebviewSecurityHandlers(): void {
  attachWebviewPermissionHandlers(BROWSER_PANE_SESSION_PARTITION)

  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() === 'webview') {
      // Defense in depth: the authoritative gate is the host's
      // will-attach-webview below; this guest-side hook covers guests whose
      // window predates the resolver wiring. A session already recognized as
      // a genui canvas guest re-arms its deny-all + fenced policy here too
      // (no return: the common popup/navigation policy below still applies).
      if (genuiGuestSessions.has(contents.session)) {
        attachGenUiGuestPolicyToSession(contents.session)
      }
      const host = contents.hostWebContents
      const decision = host ? decideTabAppAttach(host.id) : { mode: 'closed' as const }
      if (decision.mode === 'scoped') {
        attachWebviewPermissionHandlers(decision.partition)
      }
    } else if (contents.getType() !== 'window' && contents.getType() !== 'browserView') {
      return
    }

    // Common webview/window policy: popups open externally (never inside the
    // guest), and only HTTP(S) navigations are allowed. Canvas guests are the
    // exception on both counts: model-generated content gets no popups at all
    // (never handed to the user's browser) and no in-guest navigation — its
    // one document is the generated bundle.
    contents.setWindowOpenHandler((details) => {
      // POO-259 review: payment guest popups must never log a handoff ticket.
      // The shared descriptor only redacts poloai: deeplinks, so payment
      // sessions switch to the origin/path/hasTicket descriptor. POO-326 U5:
      // admin console sessions get the same redaction (their landing URLs
      // carry the handoff ticket too). Checked at CALL time: the session is
      // registered at will-attach, after this handler is installed.
      const describePopupUrlForLog = paymentCenterGuestSessions.has(contents.session)
        || adminConsoleGuestSessions.has(contents.session)
        ? describePaymentUrlForLog
        : describeUrlForLog
      if (genuiGuestSessions.has(contents.session)) {
        windowLog.warn(
          '[webview-security] blocked popup from a genui canvas guest',
          describeUrlForLog(details.url),
        )
        return { action: 'deny' }
      }
      // POO-326 U5 (rule 12): an admin console session's SAME-ORIGIN http(s)
      // popup stays in the SAME tab — the popup window is denied and this
      // guest navigates itself to the URL (the system browser holds no
      // console session, so opening there would only land on a login page).
      // POO-326 裁决2: with the webview layer now passing popup requests
      // through (`allowpopups`), this handler is the ONE policy point — only
      // a cross-origin http(s) address falls through to the external-open
      // path; every other scheme (about:, blob:, file:, …) is denied here:
      // a popup that cannot resolve in a system browser is never handed out.
      if (adminConsoleGuestSessions.has(contents.session)) {
        let parsedUrl: URL | null = null
        try {
          parsedUrl = new URL(details.url)
        } catch {
          parsedUrl = null
        }
        const isHttp = parsedUrl !== null && (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:')
        const sameOriginHttp = isHttp
          && adminConsolePolicy !== null
          && parsedUrl !== null
          && parsedUrl.origin === adminConsolePolicy.adminOrigin
        if (sameOriginHttp) {
          // POO-326 r2 review: a same-origin POST popup (<form method="POST"
          // target="_blank">) cannot be replayed in-tab — loadURL carries only
          // the URL, silently downgrading the submit to a GET and dropping
          // the form body. Deny it; the page's own flow surfaces the failure.
          if (details.postBody) {
            windowLog.warn(
              '[webview-security] blocked admin console popup (POST body cannot be replayed in-tab)',
              describePopupUrlForLog(details.url),
            )
            return { action: 'deny' }
          }
          windowLog.info(
            '[webview-security] admin console same-origin popup stays in its tab',
            describePopupUrlForLog(details.url),
          )
          void contents.loadURL(details.url).catch((error) => {
            windowLog.warn(
              `[webview-security] admin console in-tab popup navigation failed: ${error instanceof Error ? error.message : String(error)}`,
              describePopupUrlForLog(details.url),
            )
          })
          return { action: 'deny' }
        }
        // POO-326 r2 review: without an injected policy the same-origin rule
        // is unresolvable — the navigation guard blocks outright in the same
        // condition (`!policy` fails closed), so an http popup must not fall
        // through to the external-open path either.
        if (!isHttp || adminConsolePolicy === null) {
          windowLog.warn(
            isHttp
              ? '[webview-security] blocked admin console popup (console policy not injected)'
              : '[webview-security] blocked admin console popup (non-http scheme)',
            describePopupUrlForLog(details.url),
          )
          return { action: 'deny' }
        }
      }
      const classification = classifyExternalUrl(details.url)
      if (classification.kind === 'dangerous' || classification.kind === 'internal-deeplink') {
        const reason = classification.kind === 'internal-deeplink'
          ? 'internal_deeplink'
          : formatBlockedUrlError(classification)
        windowLog.warn(
          `[webview-security] blocked popup: ${reason}`,
          describePopupUrlForLog(details.url),
        )
        return { action: 'deny' }
      }

      void shell.openExternal(details.url).catch((error) => {
        windowLog.warn(
          `[webview-security] failed to open popup externally: ${error instanceof Error ? error.message : String(error)}`,
          describePopupUrlForLog(details.url),
        )
      })
      return { action: 'deny' }
    })

    contents.on('will-navigate', (event, url) => {
      // POO-265 U8 (Plan decision F): registered FILE-TAB webContents are
      // exempt from the generic http(s)-only rule — the dedicated rules in
      // browser-file-protocol / BrowserPaneManager.createFileTab own them
      // (will-navigate + setWindowOpenHandler pure deny, will-frame-navigate
      // subtree matrix). The opening is keyed on the webContents REGISTRY,
      // not on session equality, so nothing else can masquerade as a file
      // tab by sharing the partition.
      if (isRegisteredFileTabWebContents(contents.id)) {
        return
      }
      if (genuiGuestSessions.has(contents.session)) {
        event.preventDefault()
        // POO-103: the ui-event deep link is the single sanctioned bridge —
        // forwarded Main-side (the handler re-validates the URL strictly).
        // The guest's URL never changes: the navigation stays prevented.
        if (isGenUiGuestUiEventUrl(url)) {
          if (genUiGuestDeepLinkForwarder) {
            genUiGuestDeepLinkForwarder(url, contents.id)
          } else {
            windowLog.warn(
              '[webview-security] dropped genui guest ui-event (no forwarder wired)',
              describeUrlForLog(url),
            )
          }
          return
        }
        windowLog.warn(
          '[webview-security] blocked navigation from a genui canvas guest',
          describeUrlForLog(url),
        )
        return
      }
      // POO-259: payment guests get their own policy — same admin origin
      // stays in the tab, other http(s) is blocked and handed to the system
      // browser, everything else is blocked outright.
      if (paymentCenterGuestSessions.has(contents.session)) {
        guardPaymentCenterGuestNavigation(event, url, { allowExternalOpen: true })
        return
      }
      // POO-326 U5: admin console guests follow the same policy shape —
      // same origin stays in the tab, guest-initiated cross-origin http(s)
      // goes to the system browser, the rest is blocked.
      if (adminConsoleGuestSessions.has(contents.session)) {
        guardEmbeddedConsoleGuestNavigation(event, url, {
          allowExternalOpen: true,
          policy: adminConsolePolicy,
          label: 'admin console',
        })
        return
      }
      try {
        const parsed = new URL(url)
        if (isPageNavigationProtocolAllowed(parsed.protocol)) return
      } catch {
        // Invalid URLs fall through to blocking.
      }

      event.preventDefault()
      windowLog.warn(
        '[webview-security] blocked navigation',
        describeUrlForLog(url),
      )
    })

    // POO-259: a cross-origin REDIRECT of a payment guest is blocked and
    // logged only — never handed to the system browser (the page did not
    // deliberately send the user there). Non-payment guests are unaffected.
    // POO-326 U5: admin console guests get the same redirect treatment.
    contents.on('will-redirect', (event, url) => {
      if (paymentCenterGuestSessions.has(contents.session)) {
        guardPaymentCenterGuestNavigation(event, url, { allowExternalOpen: false })
        return
      }
      if (adminConsoleGuestSessions.has(contents.session)) {
        guardEmbeddedConsoleGuestNavigation(event, url, {
          allowExternalOpen: false,
          policy: adminConsolePolicy,
          label: 'admin console',
        })
      }
    })

    if (contents.getType() !== 'window' && contents.getType() !== 'browserView') return

    // The host window gate: when the renderer attaches a <webview>, verify
    // the guest's actual partition against the one Main derives from the
    // trusted account+ProductSpace+Workspace tuple. A mismatching, missing,
    // or unresolvable partition (compromised or buggy renderer, partial
    // scope) never loads.
    contents.on('did-attach-webview', (_event, guest) => {
      getAppSdkBridge().attachGuest(contents, guest)
      // POO-103: observe canvas guest attaches for the UiCardRegistry — the
      // registration RPC from the renderer is only honored against these
      // Main-observed records.
      if (genuiGuestSessions.has(guest.session)) {
        const pending = takePendingGenUiAttach(contents.id, guest)
        if (pending) {
          const registry = getUiCardRegistry()
          const sessionId = sessionIdFromGenUiPartition(pending.partition)
          registry.noteGuestAttached({
            guestWebContentsId: guest.id,
            hostWebContentsId: contents.id,
            sessionId,
            partition: pending.partition,
            capabilities: extractPoloBridgeCapabilities(pending.src),
          })
          // A destroyed guest drops its attach record and every card bound
          // to it — closed cards can never keep accepting events.
          guest.once('destroyed', () => {
            getUiCardRegistry().noteGuestDetached(guest.id)
            genUiGuestAppDataHooks?.onGuestDestroyed(guest.id)
          })
          // P1-3: the canvas app data channel observes the same validated
          // attach (declaration read from the exact initial src) and gets one
          // dom-ready re-injection — the attach-time push can outrun the
          // page's message listener.
          genUiGuestAppDataHooks?.onGuestAttached({
            sessionId,
            guestWebContentsId: guest.id,
            hostWebContentsId: contents.id,
            src: pending.src,
          })
          guest.once('dom-ready', () => {
            genUiGuestAppDataHooks?.onGuestDomReady(guest.id)
          })
        } else {
          windowLog.warn(
            '[webview-security] genui guest attached without a correlated will-attach record; bridge capabilities stay empty',
          )
        }
      }
    })
    contents.on('will-attach-webview', (event, webPreferences, params) => {
      if (contents.getType() === 'browserView') {
        const sessionId = genUiCarriers.get(contents.id)
        if (!sessionId || webPreferences.partition !== `genui-app-${sessionId}`) { event.preventDefault(); return }
      }
      delete params.preload
      delete webPreferences.preload
      webPreferences.nodeIntegration = false
      webPreferences.nodeIntegrationInSubFrames = false
      webPreferences.contextIsolation = true
      webPreferences.sandbox = true
      const requestedPartition = webPreferences.partition
      const decision = decideTabAppAttach(contents.id)
      // POO-326 review: the generic attach-block logs below record the src of
      // a webview the renderer MISLABELED — when the wrong partition name
      // arrives, the src can be a ticketed embedded-console landing URL. The
      // descriptor is chosen by the SRC SHAPE, not by the requested partition:
      // payment/admin partitions never reach these branches (the dedicated
      // branches above return unconditionally), so only the src shape — a
      // configured-admin-origin URL under /pay/ or /console/handoff — tells a
      // ticketed landing URL apart and keeps it out of the log in full. The
      // descriptor is passed to windowLog as its OWN argument (the dedicated
      // branches' style): both descriptors return objects, and a template
      // string would render them as a literal "[object Object]".
      // (The guest session sets are not usable here: at will-attach the
      // guest is not registered yet, and `contents.session` is the host's.)
      const describeAttachSrcForLog = isEmbeddedConsoleSrcForLog(params.src ?? '')
        ? describePaymentUrlForLog
        : describeUrlForLog

      // Genui canvas guests: the ephemeral genui-app-* namespace is allowed in
      // every resolvable window mode (its storage is in-memory only), while an
      // incomplete scope ('closed') still blocks everything. The SDK bridge
      // stays inert here — prepareGuest only ever injects a preload for
      // registered 127.0.0.1 launch origins, never for file/data content.
      //
      // The initial src is Main-validated too (POO-102 review): a data: URL or
      // a file: URL that resolves to a generated bundle of exactly the session
      // named by the partition. A renderer-supplied arbitrary file path (or
      // any remote URL) never loads.
      if (decision.mode !== 'closed' && isGenUiAppPartition(requestedPartition)) {
        if (!isAllowedGenUiGuestSrc(requestedPartition, params.src)) {
          event.preventDefault()
          windowLog.warn(
            '[webview-security] blocked genui guest with an untrusted initial src',
            describeUrlForLog(params.src ?? ''),
          )
          return
        }
        attachGenUiGuestPolicy(requestedPartition)
        genuiGuestSessions.add(session.fromPartition(requestedPartition))
        // POO-103: remember the validated src so did-attach can extract the
        // document's bridge capability declaration Main-side (issue at mount,
        // invalidate on document change — the exact attached document is the
        // only trust input).
        queuePendingGenUiAttach({
          partition: requestedPartition,
          src: params.src ?? '',
          hostWebContentsId: contents.id,
          queuedAt: Date.now(),
        })
        return
      }

      // POO-259: payment center guests. The branch deliberately sits BEFORE
      // the scoped tab-app branch: a payment partition never equals the
      // tab-app partition, so a payment attach falling through would be
      // rejected by the scoped branch's partition mismatch check instead of
      // running its own rules. Allow only when ALL hold: the requested
      // partition is a payment partition, the window decision is a committed
      // scope, the partition equals the one Main re-derives from its trusted
      // state, the policy (configured admin origin) is injected, and the
      // initial src is http(s) on exactly that origin under /pay/. The SDK
      // bridge stays inert (no prepareGuest — this is not a registered launch
      // origin) and the narrowed permission set replaces the loose browser
      // one. Everything else fails closed.
      if (isPaymentCenterPartition(requestedPartition)) {
        const policy = paymentCenterPolicy
        const allowed =
          decision.mode === 'scoped'
          && policy !== null
          && requestedPartition === paymentCenterPartitionForScope(decision)
          && isAllowedPaymentCenterSrc(policy.adminOrigin, params.src)
        if (!allowed) {
          event.preventDefault()
          windowLog.warn(
            '[webview-security] blocked payment center webview',
            describePaymentUrlForLog(params.src ?? ''),
            `requested=${requestedPartition ?? '(none)'}`,
          )
          return
        }
        attachPaymentCenterPermissionHandlers(requestedPartition)
        paymentCenterGuestSessions.add(session.fromPartition(requestedPartition))
        // Register in the per-account partition index (registrar injected
        // from payment-center.ts): in-memory synchronously, disk deferred.
        paymentCenterPartitionRegistrar?.(requestedPartition, {
          accountId: decision.accountId,
          productSpaceId: decision.productSpaceId,
          workspaceId: decision.workspaceId,
        })
        return
      }

      // POO-326 U5: embedded admin console guests (「企业管理后台」 /
      // 「创作者中心」 / 「新建企业空间」). The branch deliberately sits
      // AFTER the payment branch and BEFORE the generic scoped branch (same
      // disjoint-namespace reasoning: an admin partition never equals a
      // payment or tab-app partition). Allow only when ALL hold: the window
      // decision is a committed scope, the policy (configured admin origin)
      // is injected, the requested partition's SIDE re-derives the exact
      // partition name from Main's trusted account (the renderer's tab model
      // is never trusted for the account identity), and the initial src is
      // http(s) on exactly that origin under the landing-path rule or the
      // side's landing prefix. The SDK bridge stays inert, the narrowed
      // permission set (same contents as payment for now) replaces the loose
      // browser one, and the save-dialog download policy arms once per
      // partition. Everything else fails closed.
      if (isAdminConsolePartition(requestedPartition)) {
        const policy = adminConsolePolicy
        const side = adminConsoleSideFromPartition(requestedPartition)
        const allowed =
          decision.mode === 'scoped'
          && policy !== null
          && side !== null
          && requestedPartition === adminConsolePartitionForAccount(decision.accountId, side)
          && isAllowedAdminConsoleSrc(policy.adminOrigin, side, params.src)
        if (!allowed) {
          event.preventDefault()
          windowLog.warn(
            '[webview-security] blocked admin console webview',
            describePaymentUrlForLog(params.src ?? ''),
            `requested=${requestedPartition ?? '(none)'}`,
          )
          return
        }
        attachAdminConsolePermissionHandlers(requestedPartition)
        adminConsoleGuestSessions.add(session.fromPartition(requestedPartition))
        // Save-dialog download policy (rule 13) — installer injected from
        // admin-console.ts, armed once per partition.
        adminConsoleDownloadInstaller?.(requestedPartition)
        return
      }


      if (decision.mode === 'scoped') {
        // Before any navigation the scoped policy is guaranteed on the
        // exact session the guest will use. The superseded 425e90a1
        // partitions are cleared once per process.
        clearLegacyPartitionsForScope(
          decision.accountId,
          decision.productSpaceId,
          decision.workspaceId,
        )
        if (requestedPartition !== decision.partition) {
          event.preventDefault()
          windowLog.warn(
            '[webview-security] blocked webview with unexpected partition',
            describeAttachSrcForLog(params.src ?? ''),
            `requested=${requestedPartition ?? '(none)'} expected=${decision.partition}`,
          )
          return
        }
        attachWebviewPermissionHandlers(decision.partition)
        getAppSdkBridge().prepareGuest(contents.id, params.src ?? '', webPreferences)
        return
      }

      if (decision.mode === 'local-account') {
        // Genuinely signed out: only the shared legacy browser-pane
        // partition is acceptable.
        if (requestedPartition !== BROWSER_PANE_SESSION_PARTITION) {
          event.preventDefault()
          windowLog.warn(
            '[webview-security] blocked webview partition in local-account mode',
            describeAttachSrcForLog(params.src ?? ''),
            `requested=${requestedPartition ?? '(none)'}`,
          )
        }
        return
      }

      // Partial or unresolvable scope: nothing may load.
      event.preventDefault()
      windowLog.warn(
        '[webview-security] blocked webview for an incomplete ProductSpace scope',
        describeAttachSrcForLog(params.src ?? ''),
        `requested=${requestedPartition ?? '(none)'}`,
      )
    })
  })
}
