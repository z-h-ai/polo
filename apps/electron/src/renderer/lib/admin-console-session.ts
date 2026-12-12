/**
 * POO-326 U7: the pure, unit-testable half of the three embedded admin
 * console kinds (enterprise console / creator center / create-enterprise).
 * Mirrors `lib/payment-center-session.ts` for the console handoff contract
 * (polo-admin POL-353): the probe SCRIPT executed inside the guest, the
 * snapshot parser, the session classifier, the consoleHandoff capability
 * judgment, the per-(account, kind) ticket-rejection memory and the
 * create-enterprise success tracker. The Main-process gate re-derives the
 * same landing rules server-side; nothing here is trusted across the
 * boundary.
 */
import type { AdminConsoleTabKind } from '../../shared/tab-browser-types'

/** Marker meta the two console login pages render when the session is expired (contract C5). */
export const ADMIN_CONSOLE_SESSION_STATE_META = 'polo-session-state'
/** The landing path the upgraded backend advertises in `consoleHandoff.landing`. */
export const ADMIN_CONSOLE_HANDOFF_PATH = '/console/handoff'
/** Login page of the enterprise side (contract C5: default expired marker). */
export const ADMIN_CONSOLE_ENTERPRISE_LOGIN_PATH = '/enterprise/login'
/** Login page of the creator side (contract C5: default expired marker). */
export const ADMIN_CONSOLE_CREATOR_LOGIN_PATH = '/creator-workbench/login'
/** Ticket-free enterprise create page (phone-verification fallback for the create-enterprise kind). */
export const ADMIN_CONSOLE_ENTERPRISE_CREATE_PATH = '/enterprise/create'

/** Query flag the two login pages carry after the user signed out in-page (contract C5). */
const SIGNED_OUT_QUERY_FLAG = 'signedOut=1'

/**
 * Dot segments are never legitimate in the landing path: `/console/handoff/../pay/handoff`
 * climbs out of the landing prefix, and URL resolvers normalize it AFTER the
 * prefix check would have passed. Literal, single-encoded (`%2e`) and
 * double-encoded (`%252e`) spellings are all rejected — the same discipline
 * the backend's shared landing rule applies (POO-326 review 建议5).
 */
function hasDisguisedDotSegment(path: string): boolean {
  let candidate = path
  for (let round = 0; round < 4; round += 1) {
    if (candidate.split('/').some(segment => segment === '.' || segment === '..')) return true
    // ANY percent sign triggers a decode attempt: an invalid escaping (bare
    // `%zz`) throws and counts as hostile, never as a landing path.
    if (!candidate.includes('%')) return false
    try {
      candidate = decodeURIComponent(candidate)
    } catch {
      return true
    }
  }
  // POO-326 r2 review: percent signs surviving the decode budget mean the
  // encoding depth exceeded it (a 5+-layer `%2525…2e` dot segment would only
  // surface after more rounds). Fail closed — the backend never advertises
  // an encoded landing, and a path with a legitimate literal `%` (`%25`)
  // already fails the throw branch one round in, so nothing honest is lost.
  if (candidate.includes('%')) return true
  return candidate.split('/').some(segment => segment === '.' || segment === '..')
}

/**
 * The landing-path rule shared with server-core (`isValidConsoleHandoffLanding`)
 * and the Main gate: single leading `/`, starts with `/console/handoff`
 * followed by end-of-string or `/`, no query, no fragment, no backslash, no
 * control character, no dot segment in any spelling (literal, single- or
 * double-encoded).
 */
export function isValidAdminConsoleLanding(landing: string): boolean {
  if (!landing.startsWith('/') || landing.startsWith('//')) return false
  if (landing.includes('?') || landing.includes('#') || landing.includes('\\')) return false
  // POO-326 r2 review: WHATWG URL parsing strips TAB/LF/CR BEFORE dot-segment
  // normalization, so `/console/handoff/\t../pay/handoff` reaches the guest
  // as `/console/pay/handoff` — control characters are hostile outright.
  if (/[\t\n\r]/.test(landing)) return false
  if (!landing.startsWith(ADMIN_CONSOLE_HANDOFF_PATH)) return false
  const rest = landing.slice(ADMIN_CONSOLE_HANDOFF_PATH.length)
  if (rest !== '' && !rest.startsWith('/')) return false
  return !hasDisguisedDotSegment(landing)
}

/**
 * Executed in the guest via `webview.executeJavaScript`. Returns a
 * serializable snapshot — NEVER a live DOM node. `search` is what the
 * signed-out rule needs (contract C5: the in-page logout lands on the login
 * page WITH `?signedOut=1` and WITHOUT the expired marker).
 */
export const ADMIN_CONSOLE_PROBE_SCRIPT = `(() => {
  let expired = false
  try {
    const meta = document.querySelector('meta[name="${ADMIN_CONSOLE_SESSION_STATE_META}"]')
    if (meta && meta.getAttribute('content') === 'expired') expired = true
  } catch { expired = false }
  return {
    expired,
    path: String(location.pathname || ''),
    hash: String(location.hash || ''),
    search: String(location.search || ''),
  }
})()`

/** Serializable guest snapshot the console probe script returns. */
export interface AdminConsoleProbeSnapshot {
  expired: boolean
  path: string
  hash: string
  search: string
}

/** Guest data is host-untrusted: only the exact shape is accepted, everything else is null. */
export function parseAdminConsoleProbeSnapshot(raw: unknown): AdminConsoleProbeSnapshot | null {
  if (typeof raw !== 'object' || raw === null) return null
  const candidate = raw as Record<string, unknown>
  if (typeof candidate.expired !== 'boolean') return null
  if (typeof candidate.path !== 'string' || typeof candidate.hash !== 'string'
    || typeof candidate.search !== 'string') return null
  return {
    expired: candidate.expired,
    path: candidate.path,
    hash: candidate.hash,
    search: candidate.search,
  }
}

/** Which side (and therefore which login page + prefix) a kind drives. */
export type AdminConsoleSide = 'enterprise' | 'creator'

export function adminConsoleLoginPathForSide(side: AdminConsoleSide): string {
  return side === 'creator' ? ADMIN_CONSOLE_CREATOR_LOGIN_PATH : ADMIN_CONSOLE_ENTERPRISE_LOGIN_PATH
}

/**
 * Full classification of one probe outcome (contract「过期判定」+ 决定 3b, in
 * order): hit the expired marker → expired; on the login page with
 * `signedOut=1` → the user signed out in-page (never renewed); on the login
 * page otherwise → expired (marker rendered late, or a backend defect — the
 * budget bounds the loop); after having landed, back on the bare landing
 * path → expired; everything else → ok. A thrown/missing probe is `unknown`
 * — never expired, so a flaky probe can never trigger a renewal.
 */
export type AdminConsoleSessionState = 'expired' | 'signed-out' | 'ok' | 'unknown'

export function classifyAdminConsoleProbe(
  snapshot: AdminConsoleProbeSnapshot | null,
  landedOnce: boolean,
  side: AdminConsoleSide,
): AdminConsoleSessionState {
  if (!snapshot) return 'unknown'
  if (snapshot.expired) return 'expired'
  const loginPath = adminConsoleLoginPathForSide(side)
  if (snapshot.path === loginPath) {
    return snapshot.search.includes(SIGNED_OUT_QUERY_FLAG) ? 'signed-out' : 'expired'
  }
  if (
    landedOnce
    && snapshot.path === ADMIN_CONSOLE_HANDOFF_PATH
    && snapshot.hash === ''
  ) return 'expired'
  return 'ok'
}

// ── consoleHandoff capability judgment (contract C6, 决定 3d) ──────────────

const CONSOLE_HANDOFF_TARGETS: readonly AdminConsoleSide[] = ['enterprise', 'creator']

/**
 * Reads the raw top-level `consoleHandoff` field of an admin-entries payload
 * and answers whether THIS target is embedded-capable, returning the landing
 * path to hand to the issue RPC. The four inputs degrade independently:
 * missing field → not supported; malformed (not an object, landing not a
 * string, targets not an array or carries unknown values) → the whole field
 * counts as missing; landing failing the shared path rule → the whole field
 * unsupported (no ticket request is ever minted); requested target missing
 * from `targets` → only this target is unsupported.
 */
export function consoleHandoffCapabilityForTarget(
  consoleHandoff: unknown,
  target: AdminConsoleSide,
): { landing: string } | null {
  if (typeof consoleHandoff !== 'object' || consoleHandoff === null) return null
  const record = consoleHandoff as Record<string, unknown>
  if (typeof record.landing !== 'string') {
    console.warn('[admin-console] consoleHandoff field malformed: landing is not a string — field treated as missing')
    return null
  }
  if (!Array.isArray(record.targets)) {
    console.warn('[admin-console] consoleHandoff field malformed: targets is not an array — field treated as missing')
    return null
  }
  for (const item of record.targets) {
    if (!CONSOLE_HANDOFF_TARGETS.includes(item as AdminConsoleSide)) {
      console.warn('[admin-console] consoleHandoff field malformed: unknown target value — field treated as missing')
      return null
    }
  }
  if (!isValidAdminConsoleLanding(record.landing)) {
    console.warn('[admin-console] consoleHandoff landing path failed the shared rule — field unsupported, no ticket request is minted')
    return null
  }
  if (!record.targets.includes(target)) return null
  return { landing: record.landing }
}

// ── ticket-rejection memory (决定 3e) ──────────────────────────────────────

/**
 * Remembers which (account, kind) pairs were refused a ticket with
 * `phone_verification_required`. Crosses activation segments; cleared when
 * the guest leaves the login path or on a manual reload (both re-run entry
 * resolution). Keys are `accountId\u0000kind` — never a nested map.
 */
export class AdminConsoleRejectionMemory {
  private readonly rejected = new Set<string>()

  static keyFor(accountId: string, kind: AdminConsoleTabKind): string {
    return `${accountId}\u0000${kind}`
  }

  markRejected(accountId: string, kind: AdminConsoleTabKind): void {
    this.rejected.add(AdminConsoleRejectionMemory.keyFor(accountId, kind))
  }

  isRejected(accountId: string, kind: AdminConsoleTabKind): boolean {
    return this.rejected.has(AdminConsoleRejectionMemory.keyFor(accountId, kind))
  }

  clearFor(accountId: string, kind: AdminConsoleTabKind): void {
    this.rejected.delete(AdminConsoleRejectionMemory.keyFor(accountId, kind))
  }

  /** Logout/account teardown clears every memory for one account. */
  clearAccount(accountId: string): void {
    for (const key of [...this.rejected]) {
      if (key.startsWith(`${accountId}\u0000`)) this.rejected.delete(key)
    }
  }

  /** Test-only: the app-level instance is process-global; suites reset it. */
  clearAllForTests(): void {
    this.rejected.clear()
  }
}

/**
 * POO-326 review 裁决1: the memory lives at the APP level — one instance for
 * the whole renderer lifetime, shared by every admin tab (the click-origin
 * registry below follows the same module-singleton pattern). A closed tab
 * must NOT forget a remembered refusal: reopening it would mint a ticket the
 * backend provably refuses (S03's「returning does not re-issue」). Clearing
 * stays exactly: the guest leaving the login path, a manual reload (both in
 * the view), and — new — an account change (App clears the outgoing
 * account's keys).
 */
const appConsoleRejectionMemory = new AdminConsoleRejectionMemory()

/** The app-level memory every admin tab reads and writes. */
export function adminConsoleRejectionMemory(): AdminConsoleRejectionMemory {
  return appConsoleRejectionMemory
}

/** POO-326 裁决1: an account change clears that account's remembered refusals. */
export function clearAdminConsoleRejectionsForAccount(accountId: string): void {
  appConsoleRejectionMemory.clearAccount(accountId)
}

/** Test-only: the memory is process-global; isolated suites reset it per test. */
export function __resetAdminConsoleRejectionMemoryForTests(): void {
  appConsoleRejectionMemory.clearAllForTests()
}

// ── create-enterprise success detection (决定 4 + 预发实测第二信号) ─────────

/**
 * Second creation signal (预发实测适配): the backend's create page can STAY on
 * the「企业已创建」success panel instead of navigating to
 * `/enterprise/<id>/…` — the staging deployment (v1.32.0) does exactly that,
 * so the navigation-only detection never fires on a real device. Executed in
 * the guest via the SAME `webview.executeJavaScript` channel as the
 * session-state probe, this script answers whether the success panel is on
 * screen and — only then — reads the creation receipt the panel flow itself
 * wrote for the client (`enterprise-create.tsx` acknowledge():
 * `localStorage.setItem("polo.product-spaces.refresh", …)` with
 * `{ state: "created", enterpriseId, productSpaceId, createdAt }`). Everything
 * is try-guarded: a guest mid-navigation answers
 * `{ onCreatePage: false, panelPresent: false, enterpriseId: null }`.
 */
export const ADMIN_CONSOLE_CREATE_PANEL_PROBE_SCRIPT = `(() => {
  let onCreatePage = false
  let panelPresent = false
  let enterpriseId = null
  try {
    onCreatePage = location.pathname === '${ADMIN_CONSOLE_ENTERPRISE_CREATE_PATH}'
  } catch { onCreatePage = false }
  if (onCreatePage) {
    try {
      panelPresent = Boolean(document.querySelector('[data-testid="enterprise-create-success"]'))
    } catch { panelPresent = false }
    if (panelPresent) {
      try {
        const raw = window.localStorage.getItem('polo.product-spaces.refresh')
        if (raw) {
          const receipt = JSON.parse(raw)
          if (receipt && typeof receipt === 'object' && receipt.state === 'created'
            && typeof receipt.enterpriseId === 'string' && receipt.enterpriseId) {
            enterpriseId = receipt.enterpriseId
          }
        }
      } catch { enterpriseId = null }
    }
  }
  return { onCreatePage, panelPresent, enterpriseId }
})()`

/** Serializable guest answer of the create-success-panel probe. */
export interface AdminConsoleCreatePanelProbe {
  /** The guest is on `/enterprise/create` right now. */
  onCreatePage: boolean
  /** The backend's「企业已创建」success panel is rendered. */
  panelPresent: boolean
  /** The receipt's enterprise id, when readable — else null (失败静默). */
  enterpriseId: string | null
}

/** Guest data is host-untrusted: only the exact shape is accepted, everything else is null. */
export function parseAdminConsoleCreatePanelProbe(raw: unknown): AdminConsoleCreatePanelProbe | null {
  if (typeof raw !== 'object' || raw === null) return null
  const candidate = raw as Record<string, unknown>
  if (typeof candidate.onCreatePage !== 'boolean') return null
  if (typeof candidate.panelPresent !== 'boolean') return null
  if (candidate.enterpriseId !== null && typeof candidate.enterpriseId !== 'string') return null
  return {
    onCreatePage: candidate.onCreatePage,
    panelPresent: candidate.panelPresent,
    enterpriseId: candidate.enterpriseId === '' ? null : candidate.enterpriseId,
  }
}

/** Second path segments that are static routes, never a fresh enterprise id. */
const CREATE_STATIC_SEGMENTS = new Set(['create', 'login', 'register', 'access', 'recovery'])

/** One navigation's create-enterprise outcome (决定 4 + rule 08). */
export interface CreationTrackerEvent {
  /** Freshly created enterprise id, when THIS navigation is the creation jump. */
  createdId: string | null
  /**
   * True ONLY on the navigation that departs the create page (rule 08's ONE
   * forced space read per departure; later navigations of the segment answer
   * false — 建议3).
   */
  leftCreatePage: boolean
}

/**
 * Tracks one create-enterprise tab's navigation to answer "did the account
 * just create an enterprise?". The guest must first visit
 * `/enterprise/create`; afterwards, ANY navigation (full page or in-page) to
 * `/enterprise/<id>/…` where the second segment is not a static route name
 * and the id was not already in the exclusion list counts as a fresh
 * creation. The exclusion list is the ENTERPRISE ids captured while the
 * guest sat on the create page — the backend's console URLs carry
 * `Enterprise.id`, which is a DIFFERENT value from the ProductSpace.id
 * (POO-326 review 阻塞1: comparing the reported segment against space ids
 * never matched). Fires once per id; `reset()` re-arms the tracker (manual
 * reload re-runs entry resolution).
 */
export class AdminConsoleCreationTracker {
  private sawCreatePage = false
  private enterpriseIdsAtCreate: readonly string[] = []
  private readonly reported = new Set<string>()
  /**
   * 建议3: rule 08's forced space read fires ONCE per departure from the
   * create page — not on every later navigation of the segment. A fresh
   * visit to the create page re-arms it (that is a new departure waiting to
   * happen); `reset()` (manual reload) re-arms too.
   */
  private forcedReadFired = false

  /**
   * Records one navigation path with the CURRENT visible ENTERPRISE ids.
   * While on the create page the ids are captured as the pre-jump snapshot;
   * a subsequent `/enterprise/<id>/…` path is judged against that snapshot.
   */
  notePath(path: string, currentEnterpriseIds: readonly string[]): CreationTrackerEvent {
    const segments = path.split('/').filter(Boolean)
    if (segments[0] === 'enterprise' && segments[1] === 'create') {
      if (!this.sawCreatePage) {
        this.sawCreatePage = true
        this.enterpriseIdsAtCreate = currentEnterpriseIds
      }
      this.forcedReadFired = false
      return { createdId: null, leftCreatePage: false }
    }
    if (!this.sawCreatePage) return { createdId: null, leftCreatePage: false }
    const candidate = segments[0] === 'enterprise' && segments.length >= 2 ? segments[1] : null
    const leftCreatePage = !this.forcedReadFired
    this.forcedReadFired = true
    if (candidate !== null && !CREATE_STATIC_SEGMENTS.has(candidate)
      && !this.enterpriseIdsAtCreate.includes(candidate) && !this.reported.has(candidate)) {
      this.reported.add(candidate)
      return { createdId: candidate, leftCreatePage }
    }
    return { createdId: null, leftCreatePage }
  }

  /** Manual reload: entry resolution starts over, so the create-page visit must too. */
  reset(): void {
    this.sawCreatePage = false
    this.enterpriseIdsAtCreate = []
    this.forcedReadFired = false
  }

  /**
   * True once the guest visited the create page this segment — the gate that
   * scopes the success-panel probe (the panel only means a creation after the
   * create page was reached; a receipt on any other page is noise).
   */
  hasSeenCreatePage(): boolean {
    return this.sawCreatePage
  }

  /**
   * Second signal (预发实测适配): the backend can stay on the「企业已创建」
   * success panel without navigating — the staging deployment does, so the
   * navigation rule above never fires there. The panel probe reads the
   * receipt id the panel flow wrote for the client and reports it here. The
   * SAME one-shot/dedupe semantics as the navigation signal: the id must not
   * be in the pre-jump snapshot (a stale localStorage receipt from an older
   * creation was already visible before the create page) nor already reported
   * (whichever of the two signals fired first wins); a readable id is
   * required — a panel without one stays silent (失败静默, 决定 4) and does
   * not consume the one-shot. Returns the freshly created enterprise id, or
   * null when this detection must not fire.
   */
  noteCreatePanel(enterpriseId: string | null): string | null {
    if (!this.sawCreatePage) return null
    if (enterpriseId === null) return null
    if (this.enterpriseIdsAtCreate.includes(enterpriseId)) return null
    if (this.reported.has(enterpriseId)) return null
    this.reported.add(enterpriseId)
    return enterpriseId
  }
}

// ── click-origin registry (签票错误面的「用户点击」列) ─────────────────────

/**
 * Marks WHEN a console tab was last opened by an explicit user click. The
 * view cannot tell a click-opened bootstrap from a restart-restored one, but
 * the error contract differs: a click-originated handoff failure closes the
 * tab and falls back to the system browser; a restored tab shows its error
 * placeholder with retry (closing a tab the user never touched at startup
 * and popping a browser window would be hostile). The open callback marks;
 * the view asks with a recency window that covers a slow handoff.
 */
const ADMIN_CONSOLE_CLICK_ORIGIN_WINDOW_MS = 20_000
const adminConsoleClickAt = new Map<string, number>()

export function markAdminConsoleClickOrigin(accountId: string, kind: AdminConsoleTabKind): void {
  adminConsoleClickAt.set(AdminConsoleRejectionMemory.keyFor(accountId, kind), Date.now())
}

export function wasAdminConsoleClickRecent(accountId: string, kind: AdminConsoleTabKind): boolean {
  const at = adminConsoleClickAt.get(AdminConsoleRejectionMemory.keyFor(accountId, kind))
  if (at === undefined) return false
  return Date.now() - at <= ADMIN_CONSOLE_CLICK_ORIGIN_WINDOW_MS
}

/** Test-only: the registry is process-global; isolated suites clear it per test. */
export function __resetAdminConsoleClickOriginsForTests(): void {
  adminConsoleClickAt.clear()
}
