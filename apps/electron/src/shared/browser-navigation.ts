/**
 * POO-267: shared recognition of the browser navigate scheme-block error.
 *
 * The blocked-navigation error crosses several boundaries that only preserve
 * `message` — Electron IPC wraps rejections as
 * `Error invoking remote method '<channel>': <name>: <message>` and the WS
 * transport re-wraps it as a plain Error — so consumers identify it by the
 * message tag below, never by the error class. Main and renderer both import
 * the tag from here so the string exists in exactly one place.
 */

export const BROWSER_NAVIGATE_BLOCKED_TAG = '[BROWSER_NAVIGATE_BLOCKED]'

/**
 * Any `scheme:` prefix — with or without `//`. Single source of the scheme
 * shape: the main-process allowlist extracts the protocol with it, and
 * renderers use `hasUrlScheme` to keep scheme-carrying input verbatim
 * instead of blindly wrapping it in `https://`.
 */
export const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i

/** True when the input carries an explicit URL scheme (`file:///x`, `localhost:3000`, …). */
export function hasUrlScheme(input: string): boolean {
  // Strip inner tabs/newlines exactly like the main-process resolver does —
  // Chromium drops them when parsing, so `fi\tle:///etc/hosts` must still be
  // recognized as scheme-carrying (and passed through verbatim to the
  // allowlist) instead of being wrapped in `https://`.
  return URL_SCHEME_RE.test(input.trim().replace(/[\t\n\r]/g, ''))
}

/**
 * Extracts the rejected protocol from a blocked-navigation error message
 * (e.g. `{ protocol: 'file:' }`). Returns null for any other error, so
 * callers can leave unrelated rejections untouched.
 */
export function parseBrowserNavigationBlocked(message: string): { protocol: string } | null {
  const tagIndex = message.indexOf(BROWSER_NAVIGATE_BLOCKED_TAG)
  if (tagIndex === -1) return null
  // The protocol is the first quoted string after the tag; the original user
  // input is never part of the message (it may contain local paths).
  const quoted = /"([^"]*)"/.exec(message.slice(tagIndex))
  const protocol = quoted?.[1]
  return protocol != null ? { protocol } : null
}
