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
import DiagnosticsSettingsPage from './DiagnosticsSettingsPage'

// POO-391 U0: the four new Polo-scope pages load through React.lazy so their
// code stays out of the renderer's first-screen closure. They are
// intentionally NOT re-exported from the settings index barrel (a static
// barrel export would pull them right back into the first-screen bundle).
// The hosts (SettingsTabContent / MainContentPanel) wrap the page component
// in <Suspense> with a centred Spinner fallback.
const ProfileSettingsPage = lazy(() => import('./ProfileSettingsPage'))
const NotificationsSettingsPage = lazy(() => import('./NotificationsSettingsPage'))
const ConversationSettingsPage = lazy(() => import('./ConversationSettingsPage'))
const AboutSettingsPage = lazy(() => import('./AboutSettingsPage'))

/**
 * Map of settings subpage IDs to their page components.
 * TypeScript will error if a page from SETTINGS_PAGES is missing here.
 */
export const SETTINGS_PAGE_COMPONENTS: Record<SettingsSubpage, ComponentType> = {
  profile: ProfileSettingsPage,
  app: AppSettingsPage,
  'account-security': AccountSecuritySettingsPage,
  notifications: NotificationsSettingsPage,
  conversation: ConversationSettingsPage,
  about: AboutSettingsPage,
  'permission-grants': PermissionGrantsSettingsPage,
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
  diagnostics: DiagnosticsSettingsPage,
}

/**
 * Get the component for a settings subpage
 */
export function getSettingsPageComponent(subpage: SettingsSubpage): ComponentType {
  return SETTINGS_PAGE_COMPONENTS[subpage]
}
