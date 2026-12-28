import type { ActionDefinition } from './types'

export const actions = {
  // ═══════════════════════════════════════════
  // General
  // ═══════════════════════════════════════════
  'app.newChat': {
    id: 'app.newChat',
    label: 'New Chat',
    description: 'Create a new chat session',
    defaultHotkey: 'mod+n',
    category: 'General',
  },
  'app.newChatInPanel': {
    id: 'app.newChatInPanel',
    label: 'New Chat in Panel',
    description: 'Create a new chat session in a new panel',
    // POO-392 U4: no default hotkey — ⌘T is owned by the shell's own ⌘T
    // handler (it executes app.newChat, mirroring ⌘N) and must not be
    // double-claimed here. The action stays invocable (panels UI).
    defaultHotkey: null,
    category: 'General',
  },
  'app.settings': {
    id: 'app.settings',
    label: 'Settings',
    description: 'Open application settings',
    defaultHotkey: 'mod+,',
    category: 'General',
  },
  'app.toggleTheme': {
    id: 'app.toggleTheme',
    label: 'Toggle Theme',
    description: 'Switch between light and dark mode',
    defaultHotkey: 'mod+shift+a',
    category: 'General',
  },
  'app.search': {
    id: 'app.search',
    label: 'Search',
    description: 'Open search panel',
    defaultHotkey: 'mod+f',
    category: 'General',
  },
  'app.keyboardShortcuts': {
    id: 'app.keyboardShortcuts',
    label: 'Keyboard Shortcuts',
    description: 'Show keyboard shortcuts reference',
    defaultHotkey: 'mod+/',
    category: 'General',
  },
  'app.newWindow': {
    id: 'app.newWindow',
    label: 'New Window',
    description: 'Open a new window',
    defaultHotkey: 'mod+shift+n',
    category: 'General',
  },
  'app.quit': {
    id: 'app.quit',
    label: 'Quit',
    description: 'Quit the application',
    defaultHotkey: 'mod+q',
    category: 'General',
  },

  // ═══════════════════════════════════════════
  // Navigation
  // ═══════════════════════════════════════════
  // POO-392 U4 / POO-289: the ⌘1/⌘2/⌘3 digits belong to the TAB STRIP
  // (TabShell: ⌘1 = Home, ⌘2… = strip order) — these zone-focus actions move
  // to ⌃1/⌃2/⌃3 so ⌘-digits can never steal the panel focus again.
  'nav.focusSidebar': {
    id: 'nav.focusSidebar',
    label: 'Focus Sidebar',
    defaultHotkey: 'ctrl+1',
    category: 'Navigation',
  },
  'nav.focusNavigator': {
    id: 'nav.focusNavigator',
    label: 'Focus Navigator',
    defaultHotkey: 'ctrl+2',
    category: 'Navigation',
  },
  'nav.focusChat': {
    id: 'nav.focusChat',
    label: 'Focus Chat',
    defaultHotkey: 'ctrl+3',
    category: 'Navigation',
  },
  'nav.nextZone': {
    id: 'nav.nextZone',
    label: 'Focus Next Zone',
    defaultHotkey: 'tab',
    category: 'Navigation',
    when: '!inputFocus',  // Tab should work normally in text inputs
  },
  'nav.goBack': {
    id: 'nav.goBack',
    label: 'Go Back',
    description: 'Navigate to previous session',
    defaultHotkey: 'mod+[',
    category: 'Navigation',
  },
  'nav.goForward': {
    id: 'nav.goForward',
    label: 'Go Forward',
    description: 'Navigate to next session',
    defaultHotkey: 'mod+]',
    category: 'Navigation',
  },
  'nav.goBackAlt': {
    id: 'nav.goBackAlt',
    label: 'Go Back',
    description: 'Navigate to previous session (arrow key)',
    defaultHotkey: 'mod+left',
    category: 'Navigation',
    when: '!inputFocus',  // CMD+Left = cursor to line start in text inputs
  },
  'nav.goForwardAlt': {
    id: 'nav.goForwardAlt',
    label: 'Go Forward',
    description: 'Navigate to next session (arrow key)',
    defaultHotkey: 'mod+right',
    category: 'Navigation',
    when: '!inputFocus',  // CMD+Right = cursor to line end in text inputs
  },

  // ═══════════════════════════════════════════
  // View
  // ═══════════════════════════════════════════
  // POO-326 U2: zoom as global shortcuts. On macOS the native menu-bar roles
  // stay the only responder (probe fallback — handlers below register with
  // enabled: !isWebUI && !isMac); focus inside embedded webview pages never
  // reaches the registry, so those pages keep their own zoom behavior.
  'view.zoomIn': {
    id: 'view.zoomIn',
    label: 'Zoom In',
    defaultHotkey: 'mod+=',
    category: 'View',
  },
  'view.zoomOut': {
    id: 'view.zoomOut',
    label: 'Zoom Out',
    defaultHotkey: 'mod+-',
    category: 'View',
  },
  'view.zoomReset': {
    id: 'view.zoomReset',
    label: 'Reset Zoom',
    defaultHotkey: 'mod+0',
    category: 'View',
  },
  'view.toggleSessionList': {
    id: 'view.toggleSessionList',
    // POO-398 复查 P1-4: ⌘. is ALWAYS the classification sidebar switch —
    // state-paired copy matching navigator.s1.hide/open (⌘B counterpart below).
    label: 'Hide/Open Category Navigation',
    defaultHotkey: 'mod+.',
    category: 'View',
  },
  'view.toggleSidebar': {
    id: 'view.toggleSidebar',
    // POO-398 复查 P1-4: ⌘B is ALWAYS show/hide of the LEFT SIDEBAR —
    // state-paired copy matching navigator.leftbar.open.
    label: 'Hide/Open Left Sidebar',
    defaultHotkey: 'mod+b',
    category: 'View',
  },
  // POO-393 U3: Esc leaves the project skills / prompts sub-views one layer at
  // a time (review → detail → list → close the view back to the conversation).
  // Both MUST stay defined BEFORE `chat.stopProcessing` AND BEFORE
  // `view.projectContextBack` below: the registry matches in definition order,
  // so while a sub-view is open Esc lands HERE and consumes the key — closing
  // the view wins even while a session is processing (the conversation
  // interrupt keeps its double-Esc on the chat view itself), and the sub-view
  // peels BEFORE the 文件 view's own exit: ChatPage's 文件/置顶 page can sit
  // open UNDER the sub-view, and a later-defined projectContextBack would
  // otherwise swallow the first Esc, silently flipping the covered page back
  // to messages (POO-393 review). Handlers live in AppShell (the view state
  // is shell-owned).
  'view.projectSkillsBack': {
    id: 'view.projectSkillsBack',
    label: 'Back from Project Skills View',
    defaultHotkey: 'escape',
    category: 'View',
    scope: 'chat',
  },
  'view.projectPromptsBack': {
    id: 'view.projectPromptsBack',
    label: 'Back from Project Prompts View',
    defaultHotkey: 'escape',
    category: 'View',
    scope: 'chat',
  },
  // POO-221 D2: Esc returns from the 文件/置顶 content view to messages. The
  // ChatPage handler (registered separately) enables it only while that view
  // is open — and only AFTER the sub-view exits above have had their chance
  // (registry definition order): an open sub-view always takes the first Esc.
  'view.projectContextBack': {
    id: 'view.projectContextBack',
    label: 'Back to Messages',
    defaultHotkey: 'escape',
    category: 'View',
    scope: 'chat',
  },

  // ═══════════════════════════════════════════
  // Navigator (scoped — active entity list in middle panel)
  // ═══════════════════════════════════════════
  'navigator.selectAll': {
    id: 'navigator.selectAll',
    label: 'Select All',
    defaultHotkey: 'mod+a',
    category: 'Navigator',
    scope: 'navigator',
    when: 'navigatorFocus',  // CMD+A = select all text when in input
  },
  'navigator.clearSelection': {
    id: 'navigator.clearSelection',
    label: 'Clear Selection',
    defaultHotkey: 'escape',
    category: 'Navigator',
    scope: 'navigator',
    when: 'navigatorFocus',
  },

  // ═══════════════════════════════════════════
  // Panels
  // ═══════════════════════════════════════════
  'panel.focusNext': {
    id: 'panel.focusNext',
    label: 'Focus Next Panel',
    description: 'Move focus to the next panel',
    defaultHotkey: 'mod+shift+]',
    category: 'Navigation',
  },
  'panel.focusPrev': {
    id: 'panel.focusPrev',
    label: 'Focus Previous Panel',
    description: 'Move focus to the previous panel',
    defaultHotkey: 'mod+shift+[',
    category: 'Navigation',
  },

  // ═══════════════════════════════════════════
  // Chat
  // ═══════════════════════════════════════════
  'chat.stopProcessing': {
    id: 'chat.stopProcessing',
    label: 'Stop Processing',
    description: 'Cancel the current agent task (double-press)',
    defaultHotkey: 'escape',
    category: 'Chat',
    scope: 'chat',
    when: '!hasSelection',  // Let browser clear selection first; overlays handled by hasOpenOverlay() in enabled callback
  },
  'chat.cyclePermissionMode': {
    id: 'chat.cyclePermissionMode',
    label: 'Cycle Permission Mode',
    // POO-567 (Explore 清单清理): Shift+Tab toggles the session plan overlay
    // between the two states (off ↔ on); the base mode is untouched.
    description: 'Toggle plan mode (plan first ↔ direct execution)',
    defaultHotkey: 'shift+tab',
    category: 'Chat',
  },
  'chat.nextSearchMatch': {
    id: 'chat.nextSearchMatch',
    label: 'Next Search Match',
    defaultHotkey: 'mod+g',
    category: 'Chat',
  },
  'chat.prevSearchMatch': {
    id: 'chat.prevSearchMatch',
    label: 'Previous Search Match',
    defaultHotkey: 'mod+shift+g',
    category: 'Chat',
  },

} as const satisfies Record<string, ActionDefinition>

// Type-safe action IDs
export type ActionId = keyof typeof actions

// Get all actions as array (for shortcuts page)
export const actionList = Object.values(actions)

// Get actions by category (for organized display)
export const actionsByCategory = actionList.reduce((acc, action) => {
  if (!acc[action.category]) acc[action.category] = []
  acc[action.category].push(action)
  return acc
}, {} as Record<string, ActionDefinition[]>)
