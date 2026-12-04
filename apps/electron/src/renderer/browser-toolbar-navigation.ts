/**
 * POO-267: pure helper behind the toolbar's inline navigation hint.
 *
 * Split out of browser-toolbar.tsx (that entry mounts at module load and is
 * not unit-testable) so the "is this rejection a scheme block → which
 * protocol → which message" decision can be tested directly.
 */

import { parseBrowserNavigationBlocked } from '../shared/browser-navigation'

/** i18n key of the address-bar scheme-block hint. */
export const NAVIGATE_SCHEME_BLOCKED_KEY = 'browserPane.navigate.schemeBlocked'

/**
 * Resolves a rejected `navigate()` promise into a user-facing hint string.
 * Returns undefined for any other failure (timeout, IPC loss, …) — those
 * keep their existing behavior of being silently ignored.
 */
export function resolveNavigationHint(
  error: unknown,
  translate: (key: string, options: { protocol: string }) => string,
): string | undefined {
  const message = error instanceof Error ? error.message : String(error)
  const blocked = parseBrowserNavigationBlocked(message)
  if (!blocked) return undefined
  return translate(NAVIGATE_SCHEME_BLOCKED_KEY, { protocol: blocked.protocol })
}
