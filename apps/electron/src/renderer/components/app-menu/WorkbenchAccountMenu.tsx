import { WorkbenchMenuSubContent } from '@/components/ui/workbench-controls'
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  AppWindow,
  Bug,
  Building2,
  Coins,
  Download,
  ExternalLink,
  HelpCircle,
  Keyboard,
  LogOut,
  Palette,
  Settings,
  SunMoon,
} from "lucide-react"
import { isMac } from "@/lib/platform"
import { useActionLabel } from "@/actions"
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
import { UserAvatar } from "@/components/identity/UserAvatar"
import { useSelfIdentity } from "@/hooks/useSelfIdentity"
import {
  ROOT_MENU,
  HELP_LINKS,
  DEBUG_MENU,
} from "../../../shared/menu-schema"

/**
 * POO-117 P117-02/P117-03 — the single workbench menu, rendered inside the
 * TopBar avatar dropdown. Absorbs the former Polo-logo menu (new chat/window,
 * Edit/View/Window, Help, Debug) next to the existing account entries
 * (summary, settings, payment, space, theme, logout) and drops both the
 * "App operations" framing and the in-app "Quit Polo AI" item — OS-level quit
 * and the window close button stay the exit paths.
 *
 * POO-326 U1 (rule 01): the "Polo AI" submenu group is gone. New Window
 * becomes a top-level leaf; Edit/View/Window leaves have no renderer surface —
 * zoom lives on the U2 global shortcuts, minimize/maximize on the system
 * window buttons, clipboard roles on their platform shortcuts. The macOS
 * native menu keeps its own surface and still reads `shared/menu-schema.ts`.
 */

export interface WorkbenchAccountMenuProps {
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
   * POO-326 U7: the two entries have INDEPENDENT gates — the enterprise
   * console stays on the enterprise owner/manager condition, the creator
   * center follows the account's creator qualification (space-independent).
   * 「新建企业空间」is its own third gate (`enterprise.canCreate`), rendered
   * inside the space switcher.
   */
  canOpenEnterpriseAdmin?: boolean
  onOpenEnterpriseAdmin?: () => void
  canOpenCreatorCenter?: boolean
  onOpenCreatorCenter?: () => void
  canCreateEnterprise?: boolean
  onOpenCreateEnterprise?: () => void
  /**
   * Danger guard: intercepts the logout leaf so the host can confirm first.
   * The dialog must live OUTSIDE the dropdown content — Radix unmounts this
   * menu on every close, so a confirm rendered inside would die mid-ask.
   * When absent the menu falls back to the direct logout (old behavior).
   */
  onLogoutRequest?: () => void
}

const debugHandlers: Record<string, () => void> = {
  checkForUpdates: () => window.electronAPI.checkForUpdates(),
  installUpdate: () => window.electronAPI.installUpdate(),
  toggleDevTools: () => window.electronAPI.menuToggleDevTools(),
}

/**
 * Explicit mapping for the schema-driven icon names (POO-414 R4): `getIcon`'s
 * only inputs are `HELP_LINKS[].icon` and `DEBUG_MENU`/its items in
 * `shared/menu-schema.ts`, which use exactly these three names. A closed map
 * with named imports lets Rollup tree-shake lucide-react; the former dynamic
 * `Icons[name]` lookup forced the whole namespace (~685 KB minified) into the
 * first-screen closure. When a menu-schema icon changes, update this map too.
 */
const SCHEMA_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  Bug,
  Download,
  HelpCircle,
}

function getIcon(name: string): React.ComponentType<{ className?: string }> | null {
  return SCHEMA_ICONS[name] ?? null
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

export function WorkbenchAccountMenu({ onNewWindow, canOpenPayment, onOpenPayment, canOpenEnterpriseAdmin, onOpenEnterpriseAdmin, canOpenCreatorCenter, onOpenCreatorCenter, canCreateEnterprise, onOpenCreateEnterprise, onLogoutRequest }: WorkbenchAccountMenuProps) {
  const { t } = useTranslation()
  const appShell = useOptionalAppShellContext()
  const theme = useOptionalTheme()
  const [isDebugMode, setIsDebugMode] = useState(false)

  useEffect(() => {
    window.electronAPI.isDebugMode().then(setIsDebugMode)
  }, [])

  const user = appShell?.currentAdminUser ?? null
  // POO-487: unified identity chain (space name → personal name → masked
  // phone); the username gray tail is retired (乱码退场).
  const selfIdentity = useSelfIdentity()
  const userLabel = selfIdentity.label

  const newWindowHotkey = useActionLabel('app.newWindow').hotkey
  const keyboardShortcutsHotkey = useActionLabel('app.keyboardShortcuts').hotkey

  return (
    <>
      {user && (
        <div className="flex items-center gap-[10px] px-2 py-1.5 text-[14px]">
          <UserAvatar
            name={userLabel}
            avatarUrl={selfIdentity.avatarUrl}
            userId={user?.userId ?? null}
            className="size-[28px] shrink-0"
            textClassName="text-[14px] font-semibold"
          />
          <span data-testid="account-menu-name" className="min-w-0 truncate font-medium text-foreground">{userLabel}</span>
        </div>
      )}
      {appShell && (
        <StyledDropdownMenuItem onClick={appShell.onOpenSettings} data-testid="topbar-account-settings">
          <Settings className="h-3.5 w-3.5" />
          {/* POO-391 §2.2: the account-menu entry opens a page, not a dialog —
              drop the ellipsis. The macOS native app menu keeps menu.settings. */}
          {t("menu.accountSettings")}
        </StyledDropdownMenuItem>
      )}
      {canOpenPayment && (
        <StyledDropdownMenuItem data-testid="topbar-payment" onClick={() => onOpenPayment?.()}>
          <Coins className="h-4 w-4" />
          {t("topbar.account.payment")}
        </StyledDropdownMenuItem>
      )}
      {/* POO-119 ENTMENU-01/02, POO-326 U7: the two console entries now have
          INDEPENDENT gates — the enterprise admin stays on the enterprise
          owner/manager condition (AMN-04), the creator center follows the
          account qualification (AMN-06). Both clicks go through the TopBar
          lease check before any tab or browser handoff. */}
      {canOpenEnterpriseAdmin && (
        <StyledDropdownMenuItem
          data-testid="topbar-enterprise-admin"
          onClick={() => onOpenEnterpriseAdmin?.()}
        >
          <Building2 className="h-4 w-4" />
          {t("topbar.account.enterpriseAdmin")}
        </StyledDropdownMenuItem>
      )}
      {canOpenCreatorCenter && (
        <StyledDropdownMenuItem
          data-testid="topbar-creator-center"
          onClick={() => onOpenCreatorCenter?.()}
        >
          <Palette className="h-4 w-4" />
          {t("topbar.account.creatorCenter")}
        </StyledDropdownMenuItem>
      )}
      {/* POO-326 U7 (rule 05/06): the switcher's bottom「新建企业空间」entry
          only renders for `canCreate === true` — no separator without it. */}
      <ProductSpaceSwitcher createEnterpriseAction={canCreateEnterprise && onOpenCreateEnterprise ? { onOpen: onOpenCreateEnterprise } : null} />
      {theme && (
        <StyledDropdownMenuItem
          onClick={() => theme.setMode(theme.resolvedMode === "dark" ? "light" : "dark")}
        >
          <SunMoonIcon />
          {t("topbar.account.toggleTheme")}
        </StyledDropdownMenuItem>
      )}

      <StyledDropdownMenuSeparator />

      {/* POO-326 U1 (rule 01): New Window is a top-level leaf between the
          separator and Help — the "Polo AI" submenu and its Edit/View/Window
          sections are gone. No in-app quit entry — OS quit / window close
          remain the exit paths. */}
      <StyledDropdownMenuItem onClick={onNewWindow} data-testid="menu-new-window">
        <AppWindow className="h-3.5 w-3.5" />
        {t(ROOT_MENU.newWindow.labelKey)}
        {newWindowHotkey && <DropdownMenuShortcut className="pl-6">{newWindowHotkey}</DropdownMenuShortcut>}
      </StyledDropdownMenuItem>

      <DropdownMenuSub>
        <StyledDropdownMenuSubTrigger>
          <HelpCircle className="h-3.5 w-3.5" />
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
                <ExternalLink className="h-3 w-3 ml-auto text-muted-foreground" />
              </StyledDropdownMenuItem>
            )
          })}
          <StyledDropdownMenuItem
            onClick={() => openGlobalSettings('shortcuts')}
          >
            <Keyboard className="h-3.5 w-3.5" />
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
            <LogOut className="h-3.5 w-3.5" />
            {t("topbar.account.logout")}
          </StyledDropdownMenuItem>
        </>
      )}
    </>
  )
}

/** Theme-toggle icon kept tiny — lucide `SunMoon` mirrors the previous item. */
function SunMoonIcon() {
  return <SunMoon className="h-3.5 w-3.5" />
}
