/**
 * POO-265 owner-key namespacing for browser sessions — ONE normalization for
 * both spellings' consumers.
 *
 * Remotely-run sessions are namespaced `remote:<remoteWorkspaceId>:<sessionId>`
 * (BrowserPaneManager's capability path) so they can never collide with a
 * local session id. Bookkeeping that must outlive a single spelling — the
 * session → area index, the compound area key, teardown callbacks, and the
 * window-lifecycle ownership check (POO-265 U1b r2 review #5: a role-bearing
 * tab is visible/operable only to its OWN session) — compares the BARE
 * session ids on both sides via {@link stripBrowserOwnerKeyPrefix}.
 *
 * This lives in server-core's `domain/` — NOT in electron main — because the
 * dependency direction is one-way: `apps/electron` imports
 * `@polo-ai/server-core`, and `server-core` (whose session-scoped
 * `browser-window-lifecycle` needs the same strip) must never depend on the
 * electron app.
 */

export interface BrowserOwnerKeyParts {
  /** The embedded remote workspace id (`<ws>` of `remote:<ws>:<sid>`). */
  workspaceId: string
  /** The bare session id (`<sid>` of `remote:<ws>:<sid>`). */
  sessionId: string
}

export function isBrowserOwnerKey(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.startsWith('remote:')
}

export function parseBrowserOwnerKey(value: string): BrowserOwnerKeyParts | null {
  if (!isBrowserOwnerKey(value)) return null
  const rest = value.slice('remote:'.length)
  const colon = rest.indexOf(':')
  if (colon === -1) return null
  return { workspaceId: rest.slice(0, colon), sessionId: rest.slice(colon + 1) }
}

/** `remote:<ws>:<sid>` → `<sid>`; non-owner keys pass through unchanged. */
export function stripBrowserOwnerKeyPrefix(value: string): string {
  return parseBrowserOwnerKey(value)?.sessionId ?? value
}
