/**
 * POO-378 U6: session-scoped "always allow" grants for browser loopback
 * origins, plus the pure helpers the SessionManager browser wiring needs
 * (settled-reason → conversation-flow notice, interactive-confirmation guard,
 * permission-mode resolution).
 *
 * The `BrowserActionAuthorization` instance is rebuilt every turn (the
 * SessionManager browser wiring block runs per agent construction), so the
 * rule 10 session grant CANNOT live inside it — that would silently degrade
 * it to a per-turn grant. It is hosted here instead, on the SessionManager
 * (same shape as `sessionFolderMemories`, POO-365 precedent): in-memory only,
 * survives per-turn agent rebuilds, cleared with the session, never persisted.
 */

import { getPermissionMode, getPlanMode, type PermissionMode } from '@polo-ai/shared/agent/mode-manager'
import type { BrowserActionSettleReason } from '@polo-ai/shared/agent/browser-action-authorization'
import type { WebsiteGrantCategory } from '@polo-ai/shared/agent/core/remembered-grants'
import type { RememberedGrantsStore } from '@polo-ai/shared/agent/core/remembered-grants-store'

/**
 * Session-scoped "always allow" grants (POO-378 rule 10): per session a set
 * of loopback page origins (`scheme://host:port`, the trusted top-level origin
 * the authorization layer keys its own per-turn grant by). Written ONLY
 * through the authorization's `deps.sessionGrant.add(origin)` after the user
 * pressed 「始终允许」 on a card that offered it; read on every later local
 * action of the same session.
 */
export class BrowserLocalSessionGrants {
  private readonly bySession = new Map<string, Set<string>>()

  has(sessionId: string, origin: string): boolean {
    return this.bySession.get(sessionId)?.has(origin) ?? false
  }

  add(sessionId: string, origin: string): void {
    let origins = this.bySession.get(sessionId)
    if (!origins) {
      origins = new Set<string>()
      this.bySession.set(sessionId, origins)
    }
    origins.add(origin)
  }

  /** Session deletion clears its grants (cleared alongside the pending
   *  permission requests); user takeover/stop does NOT touch them. */
  clear(sessionId: string): void {
    this.bySession.delete(sessionId)
  }
}

/**
 * POO-472 (spec §4 记住的授权): session-scoped 「这次对话都允许」 grants for
 * REAL website actions, hosted on the SessionManager in the same pattern as
 * `BrowserLocalSessionGrants` — the `BrowserActionAuthorization` instance is
 * rebuilt every turn, so the session level must live outside it: in-memory
 * only, surviving per-turn rebuilds, cleared with the session, never
 * persisted. One grant is keyed by the full remember dimension —
 * 每 会话 × 账号 × 网站 origin × 动作类别 (outbound/script/upload) — so
 * switching accounts never inherits a grant and a different category of the
 * same site still asks. The FOREVER level (「始终允许」) lives in the
 * persistent remembered-grants store instead (`hasWebsiteGrant` there); the
 * two hosts are read together by the authorization wiring.
 *
 * The LOCAL-page semantics of `BrowserLocalSessionGrants` are untouched:
 * loopback preview pages keep their own per-origin grants (POO-378 rule 10).
 */
export class BrowserAuthorizationGrants {
  /** sessionId → accountId → origin → granted categories. */
  private readonly bySession = new Map<string, Map<string, Map<string, Set<WebsiteGrantCategory>>>>()

  has(sessionId: string, accountId: string, origin: string, category: WebsiteGrantCategory): boolean {
    return this.bySession.get(sessionId)?.get(accountId)?.get(origin)?.has(category) ?? false
  }

  add(sessionId: string, accountId: string, origin: string, category: WebsiteGrantCategory): void {
    let byAccount = this.bySession.get(sessionId)
    if (!byAccount) {
      byAccount = new Map()
      this.bySession.set(sessionId, byAccount)
    }
    let byOrigin = byAccount.get(accountId)
    if (!byOrigin) {
      byOrigin = new Map()
      byAccount.set(accountId, byOrigin)
    }
    let categories = byOrigin.get(origin)
    if (!categories) {
      categories = new Set()
      byOrigin.set(origin, categories)
    }
    categories.add(category)
  }

  /** Session deletion clears its grants (same sites as
   *  `BrowserLocalSessionGrants.clear`); user takeover/stop does NOT. */
  clear(sessionId: string): void {
    this.bySession.delete(sessionId)
  }
}

/** The remembered level of one 账号+网站+类别 query (POO-472): the session
 *  level is fresher and wins when both exist; `null` = not remembered. The
 *  authorization signal itself consumes the two boolean flags separately
 *  (the model reads `grant.session` before `grant.forever`), this naming is
 *  for diagnostics and tests. */
export function websiteGrantLevel(sessionHosted: boolean, foreverStored: boolean): 'session' | 'forever' | null {
  if (sessionHosted) return 'session'
  return foreverStored ? 'forever' : null
}

/** What the authorization core's `deps.authzSignalHints` callback answers. */
export interface WebsiteGrantHint {
  grant: { session: boolean; forever: boolean }
  deniedThisTurn: boolean
}

/** The per-action query the authorization core hands its hints callback. */
export interface WebsiteGrantQuery {
  /** The page's trusted top-level http(s) origin; '' when facts.url carries none. */
  origin: string
  /** The recordable categories this action could classify into. */
  categories: readonly WebsiteGrantCategory[]
}

/**
 * POO-472: the REAL `authzSignalHints` implementation for the SessionManager
 * browser wiring — the 账号+网站+类别 query against BOTH grant levels: the
 * per-session in-memory host (「这次对话都允许」) and the persistent
 * remembered-grants store (「始终允许」). Guards (all fail-safe toward 「无
 * 授权」, never toward 「放行」):
 * - GRANT-06 无人值守: an unattended turn (non-desktop source or hidden
 *   window) NEVER consults the hosts — a remembered grant must not free an
 *   action with nobody present; the card path then fails through the
 *   existing interactive-confirmation guard with its reason.
 * - an empty origin, an empty category set, or an unavailable trusted
 *   account answer the empty grant.
 * `deniedThisTurn` is always false here: the authorization core ORs this
 * value with its own per-turn denial list, which stays authoritative.
 */
export function createWebsiteGrantHints(deps: {
  sessionId: string
  /** The trusted account, resolved fresh per query; a throw answers empty. */
  accountId: () => string
  /** Whether an interactive user is present (false = unattended). */
  attended: () => boolean
  sessionHost: BrowserAuthorizationGrants
  store: Pick<RememberedGrantsStore, 'hasWebsiteGrant'>
}): (request: WebsiteGrantQuery) => WebsiteGrantHint {
  return request => {
    const empty: WebsiteGrantHint = { grant: { session: false, forever: false }, deniedThisTurn: false }
    if (!deps.attended()) return empty
    if (request.origin === '' || request.categories.length === 0) return empty
    let accountId: string
    try {
      accountId = deps.accountId()
    } catch {
      return empty
    }
    const grant = { session: false, forever: false }
    for (const category of request.categories) {
      if (deps.sessionHost.has(deps.sessionId, accountId, request.origin, category)) grant.session = true
      if (deps.store.hasWebsiteGrant(accountId, request.origin, category)) grant.forever = true
    }
    return { grant, deniedThisTurn: false }
  }
}

/**
 * POO-473 (spec §7 统一四键): the LOCAL preview page's FOREVER level host —
 * the persistent remembered-grants store's `localSite` kind, keyed
 * 账号+loopback origin (no category dimension: it covers every clean
 * local-page action on the origin; dangerous-word actions re-ask because the
 * authorization core never consults any grant for them).
 *
 * Same guard pattern as `createWebsiteGrantHints` (GRANT-06 无人值守 + spec
 * §4: 无人值守不认记住的授权): a turn with no interactive user present NEVER
 * consults the store (`has` answers false), and an unavailable trusted
 * account answers false — every failure direction is 「无授权」.
 * `add` validates through the store (account + http(s) origin) and THROWS on
 * rejection so the wiring's error logging records it — a grant is never
 * reported as written when it was not.
 */
export function createLocalSiteForeverGrantHost(deps: {
  /** The trusted account, resolved fresh per call; a throw answers false. */
  accountId: () => string
  /** Whether an interactive user is present (false = unattended). */
  attended: () => boolean
  store: Pick<RememberedGrantsStore, 'hasLocalSiteGrant' | 'addLocalSiteGrant'>
}): { has(origin: string): boolean; add(origin: string): void } {
  return {
    has(origin: string): boolean {
      if (!deps.attended()) return false
      if (origin === '') return false
      let accountId: string
      try {
        accountId = deps.accountId()
      } catch {
        return false
      }
      return deps.store.hasLocalSiteGrant(accountId, origin)
    },
    add(origin: string): void {
      deps.store.addLocalSiteGrant(deps.accountId(), origin)
    },
  }
}

/**
 * POO-378 rules 16/17: why a presented card was settled, mapped to the
 * post-hoc conversation-flow notice key. Aborted and native-refused cards
 * carry no notice (`null`) — the renderer retires the card and the tool
 * result already explains what happened.
 */
export function settleReasonNoticeKey(reason: BrowserActionSettleReason): string | null {
  switch (reason) {
    case 'timeout':
      return 'browserAuthorization.notice.timeout'
    case 'page_or_policy_changed':
      return 'browserAuthorization.notice.pageChanged'
    case 'outcome_unknown':
      return 'browserAuthorization.notice.outcomeUnknown'
    case 'aborted':
    case 'native_refused':
      return null
  }
}

/**
 * POO-378 rule 4: an unattended turn (not driven from the desktop, or the
 * desktop window is hidden) has no interactive user who could press a card —
 * the host refuses instead of suspending. Extracted verbatim from the
 * SessionManager confirm callback so it stays unit-testable; the error text
 * and behavior are unchanged.
 */
export function requiresInteractiveConfirmation(turnSource: string | undefined, hidden: boolean | undefined): boolean {
  return turnSource !== 'desktop' || hidden === true
}

/**
 * POO-378 rule 1: the session permission mode, resolved fresh for every
 * action — the managed in-memory mirror first, the shared mode store as the
 * fallback. A missing mirror with a failing/absent store resolves to
 * `undefined`, which the authorization layer treats as "always confirm"
 * (fail-safe default).
 */
export function resolveBrowserPermissionMode(
  managedMode: PermissionMode | undefined,
  sessionId: string,
  readStoredMode: (sessionId: string) => PermissionMode = getPermissionMode,
): PermissionMode | undefined {
  if (managedMode !== undefined) return managedMode
  try {
    return readStoredMode(sessionId)
  } catch {
    return undefined
  }
}

/**
 * POO-565: the session plan-mode overlay, resolved fresh for every browser
 * action — the managed in-memory mirror first, the shared mode store as the
 * fallback. A missing mirror with a failing/absent store resolves to
 * `undefined`, which the authorization layer treats as "overlay off" (legacy
 * hosts unchanged; the overlay never loosens anything, only tightens).
 */
export function resolveBrowserPlanMode(
  managedPlanMode: boolean | undefined,
  sessionId: string,
  readStoredPlanMode: (sessionId: string) => boolean = getPlanMode,
): boolean | undefined {
  if (managedPlanMode !== undefined) return managedPlanMode
  try {
    return readStoredPlanMode(sessionId)
  } catch {
    return undefined
  }
}
