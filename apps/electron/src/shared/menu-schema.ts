/**
 * Shared Menu Schema
 *
 * Defines menu structure consumed by both:
 * - Main process: transforms to Electron MenuItemConstructorOptions
 * - Renderer: transforms to React dropdown components
 *
 * Single source of truth for labels, shortcuts, icons, and IPC channels.
 *
 * NOTE: All labels are i18n keys (e.g., "menu.edit"), NOT resolved strings.
 * Consumers must call t(item.labelKey) or i18n.t(item.labelKey) at render/build time.
 * This avoids stale translations from module-level i18n.t() calls.
 */

import { RPC_CHANNELS } from './types'
import { FEATURE_FLAGS } from '@polo-ai/shared/feature-flags'

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface MenuItemAction {
  type: 'action'
  id: string
  labelKey: string              // i18n key — resolve with t() at render time
  /** Link to the action registry (e.g., 'view.toggleSidebar').
   *  Enables future: derive display shortcuts from registry + propagate user overrides. */
  actionId?: string
  shortcut: string              // Electron accelerator: 'CmdOrCtrl+B'
  shortcutDisplayMac: string    // Display on macOS: '⌘B'
  shortcutDisplayOther: string  // Display on Windows/Linux: 'Ctrl+B'
  ipcChannel: string
  icon: string                  // Lucide icon name
}

export interface MenuItemRole {
  type: 'role'
  role: string                  // Electron role: 'undo', 'copy', etc.
  labelKey: string              // i18n key — resolve with t() at render time
  shortcutDisplayMac?: string
  shortcutDisplayOther?: string
  icon: string
  ipcChannel?: string           // Optional IPC for renderer to call
}

export interface MenuItemSeparator {
  type: 'separator'
}

/**
 * External-link menu item (e.g. "Help & Documentation").
 *
 * Renderers turn this into `window.electronAPI.openUrl(url)`. Not consumed by the
 * Electron native menu builder — main process imports only EDIT/VIEW/WINDOW today.
 */
export interface MenuItemUrl {
  type: 'url'
  id: string
  labelKey: string              // i18n key — resolve with t() at render time
  url: string                   // Target URL passed to shell.openExternal
  icon: string                  // Lucide icon name
}

export type MenuItem = MenuItemAction | MenuItemRole | MenuItemSeparator | MenuItemUrl

export interface MenuSection {
  id: string
  labelKey: string              // i18n key — resolve with t() at render time
  icon: string
  items: MenuItem[]
}

// ─────────────────────────────────────────────────────────────────────────────
// Menu Definitions
// ─────────────────────────────────────────────────────────────────────────────

export const EDIT_MENU: MenuSection = {
  id: 'edit',
  labelKey: 'menu.edit',
  icon: 'Pencil',
  items: [
    {
      type: 'role',
      role: 'undo',
      labelKey: 'menu.undo',
      icon: 'Undo2',
      shortcutDisplayMac: '⌘Z',
      shortcutDisplayOther: 'Ctrl+Z',
      ipcChannel: RPC_CHANNELS.menu.UNDO,
    },
    {
      type: 'role',
      role: 'redo',
      labelKey: 'menu.redo',
      icon: 'Redo2',
      shortcutDisplayMac: '⌘⇧Z',
      shortcutDisplayOther: 'Ctrl+Shift+Z',
      ipcChannel: RPC_CHANNELS.menu.REDO,
    },
    { type: 'separator' },
    {
      type: 'role',
      role: 'cut',
      labelKey: 'menu.cut',
      icon: 'Scissors',
      shortcutDisplayMac: '⌘X',
      shortcutDisplayOther: 'Ctrl+X',
      ipcChannel: RPC_CHANNELS.menu.CUT,
    },
    {
      type: 'role',
      role: 'copy',
      labelKey: 'menu.copy',
      icon: 'Copy',
      shortcutDisplayMac: '⌘C',
      shortcutDisplayOther: 'Ctrl+C',
      ipcChannel: RPC_CHANNELS.menu.COPY,
    },
    {
      type: 'role',
      role: 'paste',
      labelKey: 'menu.paste',
      icon: 'ClipboardPaste',
      shortcutDisplayMac: '⌘V',
      shortcutDisplayOther: 'Ctrl+V',
      ipcChannel: RPC_CHANNELS.menu.PASTE,
    },
    { type: 'separator' },
    {
      type: 'role',
      role: 'selectAll',
      labelKey: 'menu.selectAll',
      icon: 'TextSelect',
      shortcutDisplayMac: '⌘A',
      shortcutDisplayOther: 'Ctrl+A',
      ipcChannel: RPC_CHANNELS.menu.SELECT_ALL,
    },
  ],
}

export const VIEW_MENU: MenuSection = {
  id: 'view',
  labelKey: 'menu.view',
  icon: 'Eye',
  items: [
    {
      type: 'role',
      role: 'zoomIn',
      labelKey: 'menu.zoomIn',
      icon: 'ZoomIn',
      shortcutDisplayMac: '⌘+',
      shortcutDisplayOther: 'Ctrl++',
      ipcChannel: RPC_CHANNELS.menu.ZOOM_IN,
    },
    {
      type: 'role',
      role: 'zoomOut',
      labelKey: 'menu.zoomOut',
      icon: 'ZoomOut',
      shortcutDisplayMac: '⌘-',
      shortcutDisplayOther: 'Ctrl+-',
      ipcChannel: RPC_CHANNELS.menu.ZOOM_OUT,
    },
    {
      type: 'role',
      role: 'resetZoom',
      labelKey: 'menu.resetZoom',
      icon: 'RotateCcw',
      shortcutDisplayMac: '⌘0',
      shortcutDisplayOther: 'Ctrl+0',
      ipcChannel: RPC_CHANNELS.menu.ZOOM_RESET,
    },
    { type: 'separator' },
    {
      type: 'action',
      id: 'toggleSessionList',
      actionId: 'view.toggleSessionList',
      labelKey: 'menu.toggleSessionList',
      shortcut: 'CmdOrCtrl+.',
      shortcutDisplayMac: '⌘.',
      shortcutDisplayOther: 'Ctrl+.',
      ipcChannel: RPC_CHANNELS.menu.TOGGLE_SESSION_LIST,
      icon: 'PanelLeft',
    },
    {
      type: 'action',
      id: 'toggleSidebar',
      actionId: 'view.toggleSidebar',
      labelKey: 'menu.toggleSidebar',
      shortcut: 'CmdOrCtrl+B',
      shortcutDisplayMac: '⌘B',
      shortcutDisplayOther: 'Ctrl+B',
      ipcChannel: RPC_CHANNELS.menu.TOGGLE_SIDEBAR,
      icon: 'PanelLeft',
    },
  ],
}

export const WINDOW_MENU: MenuSection = {
  id: 'window',
  labelKey: 'menu.window',
  icon: 'AppWindow',
  items: [
    {
      type: 'role',
      role: 'minimize',
      labelKey: 'menu.minimize',
      icon: 'Minimize2',
      shortcutDisplayMac: '⌘M',
      shortcutDisplayOther: '',
      ipcChannel: RPC_CHANNELS.menu.MINIMIZE,
    },
    {
      type: 'role',
      role: 'zoom',
      labelKey: 'menu.maximize',
      icon: 'Maximize2',
      ipcChannel: RPC_CHANNELS.menu.MAXIMIZE,
    },
  ],
}

// All menu sections in order (for renderer)
export const MENU_SECTIONS: MenuSection[] = [EDIT_MENU, VIEW_MENU, WINDOW_MENU]

// ─────────────────────────────────────────────────────────────────────────────
// Root menu items
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Root-level leaf actions.
 *
 * The avatar menu (WorkbenchAccountMenu) and the macOS native menu both read
 * from this collection. The avatar menu renders `newChat`/`newWindow` and the
 * shortcut-bearing `keyboardShortcuts`; `quit` is consumed by the native menu
 * only — the in-app quit entry was dropped in POO-117.
 *
 * Icons here are Lucide names. The `newChat` item maps to the local `SquarePenRounded`
 * component in the renderer; that's the one approved exception.
 */
export const ROOT_MENU = {
  newChat: {
    type: 'action',
    id: 'newChat',
    actionId: 'app.newChat',
    labelKey: 'menu.newChat',
    shortcut: 'CmdOrCtrl+N',
    shortcutDisplayMac: '⌘N',
    shortcutDisplayOther: 'Ctrl+N',
    ipcChannel: RPC_CHANNELS.menu.NEW_CHAT,
    icon: 'SquarePen',
  },
  newWindow: {
    type: 'action',
    id: 'newWindow',
    actionId: 'app.newWindow',
    labelKey: 'menu.newWindow',
    shortcut: 'CmdOrCtrl+Shift+N',
    shortcutDisplayMac: '⌘⇧N',
    shortcutDisplayOther: 'Ctrl+Shift+N',
    ipcChannel: RPC_CHANNELS.menu.NEW_WINDOW,
    icon: 'AppWindow',
  },
  keyboardShortcuts: {
    type: 'action',
    id: 'keyboardShortcuts',
    actionId: 'app.keyboardShortcuts',
    labelKey: 'menu.keyboardShortcuts',
    shortcut: '',
    shortcutDisplayMac: '',
    shortcutDisplayOther: '',
    ipcChannel: RPC_CHANNELS.menu.KEYBOARD_SHORTCUTS,
    icon: 'Keyboard',
  },
  quit: {
    type: 'action',
    id: 'quit',
    actionId: 'app.quit',
    labelKey: 'menu.quitPoloAi',
    shortcut: 'CmdOrCtrl+Q',
    shortcutDisplayMac: '⌘Q',
    shortcutDisplayOther: 'Ctrl+Q',
    ipcChannel: RPC_CHANNELS.menu.QUIT,
    icon: 'LogOut',
  },
} as const satisfies Record<string, MenuItemAction>

// ─────────────────────────────────────────────────────────────────────────────
// Help links
// ─────────────────────────────────────────────────────────────────────────────

/**
 * External-link items rendered inside the Help submenu (desktop) and the Help
 * sub-page (mobile). Excludes `keyboardShortcuts`, which is a `MenuItemAction`
 * and lives in `ROOT_MENU` so mobile can hoist it to the root list.
 */
export const HELP_LINKS: MenuItemUrl[] = [
  {
    type: 'url',
    id: 'helpAndDocs',
    labelKey: 'menu.helpAndDocs',
    url: 'https://app.polo.z-h-ai.com/docs',
    icon: 'HelpCircle',
  },
]

// ─────────────────────────────────────────────────────────────────────────────
// Debug menu (dev-only)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Debug submenu — only rendered when `window.electronAPI.isDebugMode()` resolves true.
 *
 * `checkForUpdates` and `installUpdate` invoke renderer-only electronAPI methods
 * (`checkForUpdates()` / `installUpdate()`) that bypass the menu IPC channels, so
 * their `ipcChannel` field is intentionally empty.
 */
export const DEBUG_MENU: MenuSection = {
  id: 'debug',
  labelKey: 'menu.debug',
  icon: 'Bug',
  items: [
    {
      type: 'action',
      id: 'checkForUpdates',
      actionId: 'app.checkForUpdates',
      labelKey: 'menu.checkForUpdates',
      shortcut: '',
      shortcutDisplayMac: '',
      shortcutDisplayOther: '',
      ipcChannel: '',
      icon: 'Download',
    },
    {
      type: 'action',
      id: 'installUpdate',
      actionId: 'app.installUpdate',
      labelKey: 'menu.installUpdate',
      shortcut: '',
      shortcutDisplayMac: '',
      shortcutDisplayOther: '',
      ipcChannel: '',
      icon: 'Download',
    },
    { type: 'separator' },
    {
      type: 'action',
      id: 'toggleDevTools',
      actionId: 'app.toggleDevTools',
      labelKey: 'menu.toggleDevTools',
      shortcut: '',
      shortcutDisplayMac: '⌥⌘I',
      shortcutDisplayOther: 'Ctrl+Shift+I',
      ipcChannel: RPC_CHANNELS.menu.TOGGLE_DEV_TOOLS,
      icon: 'Bug',
    },
  ],
}

// ─────────────────────────────────────────────────────────────────────────────
// Settings Menu Items
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Settings item definition — consumed by SettingsNavigator (sidebar panel)
 * and the scope-filtered settings tests.
 */
import { SETTINGS_PAGES, DEFAULT_SETTINGS_SUBPAGE, type SettingsScope, type SettingsSubpage } from './settings-registry'

export interface SettingsMenuItem {
  id: SettingsSubpage
  labelKey: string    // i18n key - resolve with t() at render time
  icon: string        // Lucide icon name
  descriptionKey: string // i18n key - resolve with t() at render time
  requiresAdminLogin: boolean
  /** Which settings surface this item is listed under (from settings-registry) */
  scope: SettingsScope
}

/**
 * Icon mapping for settings pages (Lucide icon names)
 * Only icons need to be defined here - page data comes from settings-registry
 */
const SETTINGS_ICONS: Record<SettingsSubpage, string> = {
  profile: 'UserRound',
  // POO-391: the gear reads as「通用」; the old ToggleRight read as a switch.
  app: 'Settings',
  'account-security': 'ShieldCheck',
  notifications: 'Bell',
  conversation: 'MessageSquare',
  'sub-agents': 'Bot',
  about: 'Info',
  // POO-391: the lock distinguishes 权限 from 账号与安全 (both used ShieldCheck
  // in the same nine-row navigator). The assistant-scope permissions page
  // keeps ShieldCheck — the two scopes never render side by side.
  'permission-grants': 'LockKeyhole',
  // POO-670 C3: the globe reads as「外部访问」(paired CLIs reaching this device).
  'external-access': 'Globe',
  appearance: 'Palette',
  input: 'Keyboard',
  tools: 'Wrench',
  workspace: 'Building2',
  permissions: 'ShieldCheck',
  labels: 'Tag',
  messaging: 'MessageSquare',
  server: 'Server',
  shortcuts: 'Keyboard',
  preferences: 'UserCircle',
  diagnostics: 'Stethoscope',
}

/**
 * Visible settings pages - derived from settings-registry (single source of
 * truth). Order is determined by SETTINGS_PAGES in settings-registry.ts.
 * Feature-gated pages (server) and pages hidden from users (messaging POO-121;
 * diagnostics POO-391 — merged into「关于与帮助」) are filtered out here;
 * everything downstream derives from this list.
 */
export const SETTINGS_ITEMS: SettingsMenuItem[] = SETTINGS_PAGES
  .filter(page => page.id !== 'server' || FEATURE_FLAGS.embeddedServer)
  // POO-121: messaging is still being iterated on — keep the page registered
  // but out of every settings navigator. To re-list it, delete this line.
  .filter(page => page.id !== 'messaging')
  // POO-391: diagnostics lives inside「关于与帮助」now — keep the page
  // registered (old deep links still resolve) but out of every navigator.
  .filter(page => page.id !== 'diagnostics')
  .map(page => ({
    id: page.id,
    labelKey: page.labelKey,
    icon: SETTINGS_ICONS[page.id],
    descriptionKey: page.descriptionKey,
    requiresAdminLogin: 'requiresAdminLogin' in page && page.requiresAdminLogin === true,
    scope: page.scope,
  }))

export function getVisibleSettingsItems(isAdminLoggedIn: boolean): SettingsMenuItem[] {
  return SETTINGS_ITEMS.filter(item =>
    !item.requiresAdminLogin || isAdminLoggedIn)
}

/**
 * Settings pages for one scope, in registry order. Applies the same gates as
 * `getVisibleSettingsItems`: the server page stays behind its feature flag and
 * account-security stays behind the Admin login gate.
 */
export function getSettingsItemsForScope(scope: SettingsScope, isAdminLoggedIn: boolean): SettingsMenuItem[] {
  return getVisibleSettingsItems(isAdminLoggedIn).filter(item => item.scope === scope)
}

/**
 * POO-121 fail-closed: the subpage a settings route may RENDER. Pages hidden
 * from every navigator (messaging is still iterating; server is flag-gated)
 * must not come back through a direct deep link either — an unlisted subpage
 * resolves to the bare-settings default.
 *
 * POO-391 exception: `diagnostics` keeps a valid page ID but is hidden from
 * every navigator because its content merged into「关于与帮助」— old
 * `settings/diagnostics` deep links resolve to `about` (where the U6 unit
 * re-exports the diagnostics sections) instead of the bare default.
 */
export function resolveRenderableSettingsSubpage(subpage: SettingsSubpage): SettingsSubpage {
  if (subpage === 'diagnostics') return 'about'
  return SETTINGS_ITEMS.some(item => item.id === subpage) ? subpage : DEFAULT_SETTINGS_SUBPAGE
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Get the display shortcut for the current platform
 */
export function getShortcutDisplay(item: MenuItemAction | MenuItemRole, isMac: boolean): string {
  return isMac ? (item.shortcutDisplayMac ?? '') : (item.shortcutDisplayOther ?? '')
}
