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
