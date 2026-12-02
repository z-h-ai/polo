import { WorkbenchMenuSubContent } from '@/components/ui/workbench-controls'
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import * as Icons from "lucide-react"
import { isMac } from "@/lib/platform"
import { useActionLabel, useOptionalActionRegistry } from "@/actions"
import { useOptionalAppShellContext } from "@/context/AppShellContext"
import { useOptionalTheme } from "@/context/ThemeContext"
import { openGlobalSettings } from "@/lib/navigate"
import {
  DropdownMenuSub,
  DropdownMenuShortcut,
  StyledDropdownMenuItem,
  StyledDropdownMenuSeparator,
  StyledDropdownMenuSubTrigger,
} from "@/components/ui/styled-dropdown"
import { ProductSpaceSwitcher } from "@/components/product-space/ProductSpaceSwitcher"
import { SquarePenRounded } from "../icons/SquarePenRounded"
import {
  EDIT_MENU,
  VIEW_MENU,
  WINDOW_MENU,
  ROOT_MENU,
  HELP_LINKS,
  DEBUG_MENU,
  getShortcutDisplay,
} from "../../../shared/menu-schema"
import type { MenuItem } from "../../../shared/menu-schema"

/**
 * POO-117 P117-02/P117-03 — the single workbench menu, rendered inside the
 * TopBar avatar dropdown. Absorbs the former Polo-logo menu (new chat/window,
 * Edit/View/Window, Help, Debug) next to the existing account entries
 * (summary, settings, payment, space, theme, logout) and drops both the
 * "App operations" framing and the in-app "Quit Polo AI" item — OS-level quit
 * and the window close button stay the exit paths.
 *
 * Menu leaves stay wired to `shared/menu-schema.ts` so the desktop renderer
 * and the macOS native menu keep one definition source.
 */

type MenuActionHandlers = {
  toggleSessionList?: () => void
  toggleSidebar?: () => void
}

export interface WorkbenchAccountMenuProps {
  onNewChat: () => void
  onNewWindow: () => void
  /**
   * Payment stays TopBar-owned (POO-117): the handoff in-flight guard and the
   * visible-scope mirror must outlive this component, which Radix unmounts
   * every time the dropdown closes — per-mount state there would drop a
   * delayed handoff and re-mint tickets across close/reopen.
   */
  canOpenPayment?: boolean
  onOpenPayment?: () => void
  /**
   * POO-119: the enterprise admin console / creator center entries share the
   * same TopBar-owned lifetime — the visibility gate AND the fail-closed
   * click-time lease check (admin session + unchanged space context) live in
   * the TopBar, which survives menu close/reopen.
   */
  canOpenEnterpriseWorkflows?: boolean
  onOpenEnterpriseWorkflow?: (workflow: 'members' | 'publishing') => void
  /**
   * Danger guard: intercepts the logout leaf so the host can confirm first.
   * The dialog must live OUTSIDE the dropdown content — Radix unmounts this
   * menu on every close, so a confirm rendered inside would die mid-ask.
   * When absent the menu falls back to the direct logout (old behavior).
   */
  onLogoutRequest?: () => void
}

const roleHandlers: Record<string, () => void> = {
  undo: () => window.electronAPI.menuUndo(),
  redo: () => window.electronAPI.menuRedo(),
  cut: () => window.electronAPI.menuCut(),
  copy: () => window.electronAPI.menuCopy(),
  paste: () => window.electronAPI.menuPaste(),
  selectAll: () => window.electronAPI.menuSelectAll(),
  zoomIn: () => window.electronAPI.menuZoomIn(),
  zoomOut: () => window.electronAPI.menuZoomOut(),
  resetZoom: () => window.electronAPI.menuZoomReset(),
  minimize: () => window.electronAPI.menuMinimize(),
  zoom: () => window.electronAPI.menuMaximize(),
}

const debugHandlers: Record<string, () => void> = {
  checkForUpdates: () => window.electronAPI.checkForUpdates(),
  installUpdate: () => window.electronAPI.installUpdate(),
  toggleDevTools: () => window.electronAPI.menuToggleDevTools(),
}

function getIcon(name: string): React.ComponentType<{ className?: string }> | null {
  const IconComponent = Icons[name as keyof typeof Icons] as React.ComponentType<{ className?: string }> | undefined
  return IconComponent ?? null
}

function renderSubmenuItem(
  item: MenuItem,
  index: number,
  actionHandlers: MenuActionHandlers,
  t: (key: string) => string,
): React.ReactNode {
  if (item.type === 'separator') {
    return <StyledDropdownMenuSeparator key={`sep-${index}`} />
  }

  if (item.type === 'url') {
    const Icon = getIcon(item.icon)
    return (
      <StyledDropdownMenuItem key={item.id} onClick={() => window.electronAPI.openUrl(item.url)}>
        {Icon && <Icon className="h-3.5 w-3.5" />}
        {t(item.labelKey)}
        <Icons.ExternalLink className="h-3 w-3 ml-auto text-muted-foreground" />
      </StyledDropdownMenuItem>
    )
  }

  const Icon = getIcon(item.icon)
  const shortcut = getShortcutDisplay(item, isMac)

  if (item.type === 'role') {
    const handler = roleHandlers[item.role]
    const safeHandler = handler ?? (() => {
      console.warn(`[WorkbenchAccountMenu] No handler registered for role: ${item.role}`)
    })
    return (
      <StyledDropdownMenuItem key={item.role} onClick={safeHandler}>
        {Icon && <Icon className="h-3.5 w-3.5" />}
        {t(item.labelKey)}
        {shortcut && <DropdownMenuShortcut className="pl-6">{shortcut}</DropdownMenuShortcut>}
      </StyledDropdownMenuItem>
    )
  }

  if (item.type === 'action') {
    const handler = item.id === 'toggleSessionList'
      ? actionHandlers.toggleSessionList
      : item.id === 'toggleSidebar'
        ? actionHandlers.toggleSidebar
        : undefined
    return (
      <StyledDropdownMenuItem key={item.id} onClick={handler}>
        {Icon && <Icon className="h-3.5 w-3.5" />}
        {t(item.labelKey)}
        {shortcut && <DropdownMenuShortcut className="pl-6">{shortcut}</DropdownMenuShortcut>}
      </StyledDropdownMenuItem>
    )
  }

  return null
}

function renderMenuSection(
  section: typeof EDIT_MENU,
  actionHandlers: MenuActionHandlers,
  t: (key: string) => string,
): React.ReactNode {
  const Icon = getIcon(section.icon)
  return (
    <DropdownMenuSub>
      <StyledDropdownMenuSubTrigger>
        {Icon && <Icon className="h-3.5 w-3.5" />}
        {t(section.labelKey)}
      </StyledDropdownMenuSubTrigger>
      <WorkbenchMenuSubContent>
        {section.items.map((item, index) => renderSubmenuItem(item, index, actionHandlers, t))}
      </WorkbenchMenuSubContent>
    </DropdownMenuSub>
  )
}

/**
 * Renders the Debug submenu by mapping over `DEBUG_MENU.items`. The three actions
 * that drive it (`checkForUpdates`, `installUpdate`, `toggleDevTools`) all live on
 * `window.electronAPI` directly and never traverse the menu IPC channels.
 */
function renderDebugSubmenu(t: (key: string) => string): React.ReactNode {
  const SectionIcon = getIcon(DEBUG_MENU.icon)
  return (
    <DropdownMenuSub>
      <StyledDropdownMenuSubTrigger>
        {SectionIcon && <SectionIcon className="h-3.5 w-3.5" />}
        {t(DEBUG_MENU.labelKey)}
      </StyledDropdownMenuSubTrigger>
      <WorkbenchMenuSubContent>
        {DEBUG_MENU.items.map((item, index) => {
          if (item.type === 'separator') {
            return <StyledDropdownMenuSeparator key={`sep-${index}`} />
          }
          if (item.type !== 'action') return null
          const Icon = getIcon(item.icon)
          const shortcut = isMac ? item.shortcutDisplayMac : item.shortcutDisplayOther
          const handler = debugHandlers[item.id]
          if (!handler) {
            console.warn(`[WorkbenchAccountMenu] No debug handler for id: ${item.id}`)
            return null
          }
          return (
            <StyledDropdownMenuItem key={item.id} onClick={handler}>
              {Icon && <Icon className="h-3.5 w-3.5" />}
              {t(item.labelKey)}
              {shortcut && <DropdownMenuShortcut className="pl-6">{shortcut}</DropdownMenuShortcut>}
            </StyledDropdownMenuItem>
          )
        })}
      </WorkbenchMenuSubContent>
    </DropdownMenuSub>
  )
}

export function WorkbenchAccountMenu({ onNewChat, onNewWindow, canOpenPayment, onOpenPayment, canOpenEnterpriseWorkflows, onOpenEnterpriseWorkflow, onLogoutRequest }: WorkbenchAccountMenuProps) {
  const { t } = useTranslation()
  const appShell = useOptionalAppShellContext()
  const theme = useOptionalTheme()
  const actionRegistry = useOptionalActionRegistry()
  const [isDebugMode, setIsDebugMode] = useState(false)

  useEffect(() => {
    window.electronAPI.isDebugMode().then(setIsDebugMode)
  }, [])

  const user = appShell?.currentAdminUser ?? null
  const userLabel = user?.displayName || user?.username || ""

  const newChatHotkey = useActionLabel('app.newChat').hotkey
  const newWindowHotkey = useActionLabel('app.newWindow').hotkey
  const keyboardShortcutsHotkey = useActionLabel('app.keyboardShortcuts').hotkey

  const actionHandlers: MenuActionHandlers = {
    toggleSessionList: actionRegistry ? () => actionRegistry.execute('view.toggleSessionList') : undefined,
    toggleSidebar: actionRegistry ? () => actionRegistry.execute('view.toggleSidebar') : undefined,
  }

  return (
    <>
      {user && (
        <div className="truncate px-2 py-1.5 text-[14px]">
          <span className="font-medium text-foreground">{userLabel}</span>
          {user.displayName && user.username ? (
            <span className="text-muted-foreground"> · {user.username}</span>
          ) : null}
        </div>
      )}
      {appShell && (
        <StyledDropdownMenuItem onClick={appShell.onOpenSettings} data-testid="topbar-account-settings">
          <Icons.Settings className="h-3.5 w-3.5" />
          {t("menu.settings")}
        </StyledDropdownMenuItem>
      )}
      {canOpenPayment && (
        <StyledDropdownMenuItem data-testid="topbar-payment" onClick={() => onOpenPayment?.()}>
          <Icons.Coins className="h-4 w-4" />
          {t("topbar.account.payment")}
        </StyledDropdownMenuItem>
      )}
      {/* POO-119 ENTMENU-01/02: enterprise-scope console entries. Visibility is
          TopBar-gated (enterprise space + owner/manager only — ENTMENU-03
          members and ENTMENU-04 personal spaces see neither); the click goes
          through the TopBar lease check before any browser handoff. */}
      {canOpenEnterpriseWorkflows && (
        <>
          <StyledDropdownMenuItem
            data-testid="topbar-enterprise-admin"
            onClick={() => onOpenEnterpriseWorkflow?.('members')}
          >
            <Icons.Building2 className="h-4 w-4" />
            {t("topbar.account.enterpriseAdmin")}
          </StyledDropdownMenuItem>
          <StyledDropdownMenuItem
            data-testid="topbar-creator-center"
            onClick={() => onOpenEnterpriseWorkflow?.('publishing')}
          >
            <Icons.Palette className="h-4 w-4" />
            {t("topbar.account.creatorCenter")}
          </StyledDropdownMenuItem>
        </>
      )}
      <ProductSpaceSwitcher />
      {theme && (
        <StyledDropdownMenuItem
          onClick={() => theme.setMode(theme.resolvedMode === "dark" ? "light" : "dark")}
        >
          <SunMoonIcon />
          {t("topbar.account.toggleTheme")}
        </StyledDropdownMenuItem>
      )}

      <StyledDropdownMenuSeparator />

      {/* POO-117 P117-02: the migrated app menu, grouped under "Polo AI".
          No in-app quit entry — OS quit / window close remain the exit paths. */}
      <DropdownMenuSub>
        <StyledDropdownMenuSubTrigger>
          <Icons.Sparkles className="h-3.5 w-3.5" />
          {t("menu.poloAiGroup")}
        </StyledDropdownMenuSubTrigger>
        <WorkbenchMenuSubContent>
          <StyledDropdownMenuItem onClick={onNewChat} data-testid="menu-new-chat">
            <SquarePenRounded className="h-3.5 w-3.5" />
            {t(ROOT_MENU.newChat.labelKey)}
            {newChatHotkey && <DropdownMenuShortcut className="pl-6">{newChatHotkey}</DropdownMenuShortcut>}
          </StyledDropdownMenuItem>
          <StyledDropdownMenuItem onClick={onNewWindow} data-testid="menu-new-window">
            <Icons.AppWindow className="h-3.5 w-3.5" />
            {t(ROOT_MENU.newWindow.labelKey)}
            {newWindowHotkey && <DropdownMenuShortcut className="pl-6">{newWindowHotkey}</DropdownMenuShortcut>}
          </StyledDropdownMenuItem>

          <StyledDropdownMenuSeparator />

          {renderMenuSection(EDIT_MENU, actionHandlers, t)}
          {renderMenuSection(VIEW_MENU, actionHandlers, t)}
          {renderMenuSection(WINDOW_MENU, actionHandlers, t)}
        </WorkbenchMenuSubContent>
      </DropdownMenuSub>

      <DropdownMenuSub>
        <StyledDropdownMenuSubTrigger>
          <Icons.HelpCircle className="h-3.5 w-3.5" />
          {t("menu.help")}
        </StyledDropdownMenuSubTrigger>
        <WorkbenchMenuSubContent>
          {HELP_LINKS.map((link) => {
            const Icon = getIcon(link.icon)
            return (
              <StyledDropdownMenuItem
                key={link.id}
                onClick={() => window.electronAPI.openUrl(link.url)}
              >
                {Icon && <Icon className="h-3.5 w-3.5" />}
                {t(link.labelKey)}
                <Icons.ExternalLink className="h-3 w-3 ml-auto text-muted-foreground" />
              </StyledDropdownMenuItem>
            )
          })}
          <StyledDropdownMenuItem
            onClick={() => openGlobalSettings('shortcuts')}
          >
            <Icons.Keyboard className="h-3.5 w-3.5" />
            {t(ROOT_MENU.keyboardShortcuts.labelKey)}
            {keyboardShortcutsHotkey && <DropdownMenuShortcut className="pl-6">{keyboardShortcutsHotkey}</DropdownMenuShortcut>}
          </StyledDropdownMenuItem>
        </WorkbenchMenuSubContent>
      </DropdownMenuSub>

      {isDebugMode && renderDebugSubmenu(t)}

      {user && appShell?.onAdminLogout && (
        <>
          <StyledDropdownMenuSeparator />
          <StyledDropdownMenuItem onClick={() => {
            // Danger guard: revoke + logout clears ALL local account state and
            // stops running executions, so the click asks first (the confirm
            // itself is owned by the host via onLogoutRequest — see above).
            if (onLogoutRequest) {
              onLogoutRequest()
              return
            }
            void appShell.onAdminLogout?.()
          }}>
            <Icons.LogOut className="h-3.5 w-3.5" />
            {t("topbar.account.logout")}
          </StyledDropdownMenuItem>
        </>
      )}
    </>
  )
}

/** Theme-toggle icon kept tiny — lucide `SunMoon` mirrors the previous item. */
function SunMoonIcon() {
  return <Icons.SunMoon className="h-3.5 w-3.5" />
}
