/**
 * Navigation Utilities
 *
 * Provides a unified `navigate()` function for internal navigation.
 * Works by dispatching a custom event that the NavigationContext listens for.
 *
 * Usage:
 *   import { navigate, routes } from '@/lib/navigate'
 *
 *   navigate(routes.tab.settings())
 *   navigate(routes.action.newChat({ agentId: 'claude' }))
 *   navigate(routes.view.allSessions())
 */

import type { SettingsSubpage } from '../../shared/settings-registry'
import { routes, type Route } from '../../shared/routes'

// Re-export routes for convenience
export { routes }
export type { Route }

// Event name for internal navigation
export const NAVIGATE_EVENT = 'polo-ai-navigate'

// POO-125 / POO-392: event name for opening/focusing the global (Polo-scope)
// settings tab.
export const GLOBAL_SETTINGS_EVENT = 'polo-ai-global-settings'

// POO-392 fix2 (C2): event name for the project-tab reactivation broadcast —
// TabShellContext's reactivateTab dispatches it with `detail { tabId }`; the
// project workspace (a later card) listens and returns its own surface to its
// starting point. A listener ignores foreign reactivations via the detail id.
export const TAB_REACTIVATED_EVENT = 'polo-ai-tab-reactivated'

export interface NavigateOptions {
  /** Open the target in a new panel instead of navigating the current one */
  newPanel?: boolean
  /**
   * Optional explicit lane target for new-panel opens.
   *
   * This is intentionally generic (not browser-specific) so future lane types
   * can reuse the same API without introducing per-feature navigation flags.
   */
  targetLaneId?: 'main'
  /** Skip auto-selecting first item when navigating to a list view (used when closing panels) */
  skipAutoSelect?: boolean
  /**
   * POO-205 C4 (R3): the navigation is an EXPLICIT request for the active
   * project's empty state (「新建会话」 inside a project tab / the chat-entry
   * split). NavigationProvider records the intent for this project so the
   * landing invariant and the auto-select-on-load effect leave details=null
   * alone even when the project has landable sessions. Cleared when the
   * project changes or a session gets focused.
   */
  projectEmptyIntent?: boolean
  /**
   * POO-433 (BUG-002): where a deep-linked action came from — set ONLY by the
   * `onDeepLinkNavigate` listener from main's payload (main defaults to
   * `'external'`; the app's own openUrl calls opt into `'internal'`).
   * In-app `navigate()` callers omit it: they are the app's own dispatch and
   * keep the normal permission-resolution chain. The un-committed-space
   * `new-session` branch clamps the default permission only for an EXPLICIT
   * `'external'` payload origin.
   */
  deeplinkOrigin?: 'external' | 'internal'
}

/**
 * Navigate to a route
 *
 * This dispatches a custom event that the NavigationContext listens for.
 * Can be called from anywhere in the app.
 */
export function navigate(route: Route, options?: NavigateOptions): void {
  const event = new CustomEvent(NAVIGATE_EVENT, {
    detail: { route, ...options },
    bubbles: true,
  })
  window.dispatchEvent(event)
}

/**
 * Open-or-focus the singleton global settings tab — POO-125 / POO-392.
 *
 * Global settings belong to the client shell, not to the assistant tab, so
 * this deliberately does NOT go through the route system: no assistant route
 * change, no history entry. TabShell opens (or focuses) the `settings` tab
 * with the requested Polo-scope subpage (`null` keeps the tab's current
 * category).
 *
 * `intent`:
 * - `'open'` (default) — always land on the settings tab (account menu,
 *   error-message actions, shortcuts entries).
 * - `'toggle'` (⌘, / native menu) — with the settings tab already active,
 *   hand focus back to the remembered non-settings tab instead.
 *
 * Assistant-scope categories keep navigating inside the assistant
 * (`navigate(routes.view.settings(...))`) — only the client-shell scope is
 * global.
 */
export function openGlobalSettings(
  subpage?: SettingsSubpage | null,
  intent: 'open' | 'toggle' = 'open',
): void {
  const event = new CustomEvent(GLOBAL_SETTINGS_EVENT, {
    detail: { subpage: subpage ?? null, intent },
    bubbles: true,
  })
  window.dispatchEvent(event)
}
