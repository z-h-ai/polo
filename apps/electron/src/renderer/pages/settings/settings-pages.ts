/**
 * Settings Page Components Registry
 *
 * Maps settings subpage IDs to their React components.
 * TypeScript enforces that all pages defined in settings-registry have a component here.
 *
 * To add a new settings page:
 * 1. Add to SETTINGS_PAGES in shared/settings-registry.ts
 * 2. Create the page component (e.g., NewSettingsPage.tsx)
 * 3. Add to SETTINGS_PAGE_COMPONENTS below
 * 4. Add icon to SETTINGS_ICONS in components/icons/SettingsIcons.tsx
 */

import { lazy, type ComponentType } from 'react'
import type { SettingsSubpage } from '../../../shared/settings-registry'
import { resolveRenderableSettingsSubpage } from '../../../shared/menu-schema'

import AppSettingsPage from './AppSettingsPage'
import AccountSecuritySettingsPage from './AccountSecuritySettingsPage'
import PermissionGrantsSettingsPage from './PermissionGrantsSettingsPage'
import AppearanceSettingsPage from './AppearanceSettingsPage'
import InputSettingsPage from './InputSettingsPage'
import ToolsSettingsPage from './ToolsSettingsPage'
import WorkspaceSettingsPage from './WorkspaceSettingsPage'
import PermissionsSettingsPage from './PermissionsSettingsPage'
import LabelsSettingsPage from './LabelsSettingsPage'
import MessagingSettingsPage from './MessagingSettingsPage'
import ServerSettingsPage from './ServerSettingsPage'
import ShortcutsPage from './ShortcutsPage'
import PreferencesPage from './PreferencesPage'

// POO-391 U0: the four new Polo-scope pages load through React.lazy so their
// code stays out of the renderer's first-screen closure. They are
// intentionally NOT re-exported from the settings index barrel (a static
// barrel export would pull them right back into the first-screen bundle).
// The hosts (SettingsTabContent / MainContentPanel) wrap the page component
// in <Suspense> with a centred Spinner fallback.
const ProfileSettingsPage = lazy(() => import('./ProfileSettingsPage'))
const NotificationsSettingsPage = lazy(() => import('./NotificationsSettingsPage'))
const ConversationSettingsPage = lazy(() => import('./ConversationSettingsPage'))
// POO-613: the「子智能体」section joins the other Polo-scope lazy pages —
// never through the settings index barrel (first-screen closure).
const SubAgentsSettingsPage = lazy(() => import('./SubAgentsSettingsPage'))
// POO-670 C3: 「外部访问」is a lazy Polo-scope page for the same reason —
// the settings index barrel must not pull it into the first-screen closure.
const ExternalAccessSettingsPage = lazy(() => import('./ExternalAccessSettingsPage'))
const AboutSettingsPage = lazy(() => import('./AboutSettingsPage'))

/**
 * Map of settings subpage IDs to their page components.
 * POO-391 U6: `diagnostics` has no page of its own any more — its content
 * (the three fact sections) lives inside「关于与帮助」, and both render hosts
 * resolve non-renderable IDs through `resolveRenderableSettingsSubpage`
 * ('diagnostics' → 'about') before looking up here, so the map excludes it.
 * TypeScript still errors if a RENDERABLE page from SETTINGS_PAGES is missing.
 *
 * Review-B: this exclusion + resolve-first shape is correct BY DESIGN, not an
 * oversight — a `Record<SettingsSubpage, …>` would force a dead 'diagnostics'
 * entry for a slug that can never be looked up after the hosts' resolve, and
 * the narrow `Exclude` keeps the compiler enforcing every renderable page.
 * Keep the resolve-then-index order in `getSettingsPageComponent` (and in the
 * hosts) so the narrowing stays truthful at runtime.
 */
export const SETTINGS_PAGE_COMPONENTS: Record<Exclude<SettingsSubpage, 'diagnostics'>, ComponentType> = {
  profile: ProfileSettingsPage,
  app: AppSettingsPage,
  'account-security': AccountSecuritySettingsPage,
  notifications: NotificationsSettingsPage,
  conversation: ConversationSettingsPage,
  'sub-agents': SubAgentsSettingsPage,
  about: AboutSettingsPage,
  'permission-grants': PermissionGrantsSettingsPage,
  'external-access': ExternalAccessSettingsPage,
  appearance: AppearanceSettingsPage,
  input: InputSettingsPage,
  tools: ToolsSettingsPage,
  workspace: WorkspaceSettingsPage,
  permissions: PermissionsSettingsPage,
  labels: LabelsSettingsPage,
  messaging: MessagingSettingsPage,
  server: ServerSettingsPage,
  shortcuts: ShortcutsPage,
  preferences: PreferencesPage,
}

/**
 * Get the component for a settings subpage. Non-renderable IDs resolve to
 * their landing page first (POO-121 fail-closed), mirroring the hosts — so
 * the result is never 'diagnostics' and the narrowed record always matches.
 */
export function getSettingsPageComponent(subpage: SettingsSubpage): ComponentType {
  return SETTINGS_PAGE_COMPONENTS[resolveRenderableSettingsSubpage(subpage) as Exclude<SettingsSubpage, 'diagnostics'>]
}
