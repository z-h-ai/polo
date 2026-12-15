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

import { getPermissionMode, type PermissionMode } from '@polo-ai/shared/agent/mode-manager'
import type { BrowserActionSettleReason } from '@polo-ai/shared/agent/browser-action-authorization'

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
