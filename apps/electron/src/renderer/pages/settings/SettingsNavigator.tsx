/**
 * SettingsNavigator
 *
 * Navigator panel content for settings. Displays the settings sections of ONE
 * scope — the assistant scope (input, tools, workspace, permissions, labels,
 * messaging, preferences) or the Polo scope (app, account security, appearance,
 * shortcuts, server) — derived from the selected subpage via the
 * settings-registry. Selecting a row shows it in the details panel.
 *
 * Styling follows SessionList/SourcesListPanel patterns for visual consistency.
 */

import { useState, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue } from 'jotai'
import { MoreHorizontal, AppWindow, Bot } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
} from '@/components/ui/styled-dropdown'
import { DropdownMenuProvider } from '@/components/ui/menu-context'
import { cn } from '@/lib/utils'
import { Separator } from '@/components/ui/separator'
import type { DetailsPageMeta } from '@/lib/navigation-registry'
import type { SettingsSubpage } from '../../../shared/types'
import { ASSISTANT_SETTINGS_DEFAULT_SUBPAGE, DEFAULT_SETTINGS_SUBPAGE, getSettingsPageScope } from '../../../shared/settings-registry'
import { getSettingsItemsForScope } from '../../../shared/menu-schema'
import { SETTINGS_ICONS } from '@/components/icons/SettingsIcons'
import { useOptionalAppShellContext } from '@/context/AppShellContext'
import { committedSpaceKindAtom } from '@/atoms/tab-browser'

export const meta: DetailsPageMeta = {
  navigator: 'settings',
  slug: 'navigator',
}

interface SettingsNavigatorProps {
  /**
   * Currently selected settings subpage. `null` means the bare `settings`
   * route (no row highlighted) — happens in compact mode where the navigator
   * stands alone before the user drills into a subpage.
   */
  selectedSubpage: SettingsSubpage | null
  /** Called when a subpage is selected */
  onSelectSubpage: (subpage: SettingsSubpage) => void
}

interface SettingsItem {
  id: SettingsSubpage
  label: string
  icon: React.ComponentType<{ className?: string }>
  description: string
  /**
   * POO-103: cross-scope shortcut row. The Polo navigator ends with a jump
   * into the assistant scope so the assistant categories stay reachable while
   * the assistant sidebar is hidden (Polo settings is a two-column surface).
   */
  isAssistantShortcut?: boolean
}

interface SettingsItemRowProps {
  item: SettingsItem
  isSelected: boolean
  isFirst: boolean
  onSelect: () => void
}

/**
 * SettingsItemRow - Individual settings item with dropdown menu
 * Tracks menu open state to keep "..." button visible when menu is open
 */
function SettingsItemRow({ item, isSelected, isFirst, onSelect }: SettingsItemRowProps) {
  const { t } = useTranslation()
  const [menuOpen, setMenuOpen] = useState(false)
  const Icon = item.icon

  // Open settings page in a new window via deep link. The assistant shortcut
  // row lands on the assistant scope's first category, same as its click.
  const handleOpenInNewWindow = () => {
    window.electronAPI.openUrl(`poloai://settings/${item.id}?window=focused`)
  }

  return (
    <div className="settings-item" data-selected={isSelected || undefined}>
      {/* Separator - only show if not first */}
      {!isFirst && (
        <div className="settings-separator pl-12 pr-4">
          <Separator />
        </div>
      )}
      {/* Wrapper for button with proper margins */}
      <div className="settings-content relative group select-none pl-2 mr-2">
        {/* Icon - positioned absolutely for consistent alignment */}
        <div className="absolute left-[20px] top-[14px] z-10">
          <Icon
            className={cn(
              'w-4 h-4 shrink-0',
              isSelected ? 'text-foreground' : 'text-muted-foreground'
            )}
          />
        </div>
        {/* Main content button */}
        <button
          data-testid={item.isAssistantShortcut ? 'settings-item-assistant-shortcut' : `settings-item-${item.id}`}
          type="button"
          onClick={onSelect}
          className={cn(
            'flex w-full items-start gap-2 pl-2 pr-4 py-3 text-left text-sm outline-none rounded-[8px]',
            // Fast hover transition (75ms vs default 150ms)
            'transition-[background-color] duration-75',
            isSelected
              ? 'bg-foreground/5 hover:bg-foreground/7'
              : 'hover:bg-foreground/2'
          )}
        >
          {/* Spacer for icon */}
          <div className="w-6 h-5 shrink-0" />
          {/* Content column */}
          <div className="flex flex-col min-w-0 flex-1">
            <span
              className={cn(
                'font-medium',
                isSelected ? 'text-foreground' : 'text-foreground/80'
              )}
            >
              {item.label}
            </span>
            <span className="text-xs text-foreground/60 line-clamp-1">
              {item.description}
            </span>
          </div>
        </button>
        {/* Action buttons - visible on hover or when menu is open */}
        <div
          data-touch-reveal="true"
          className={cn(
            'absolute right-2 top-2 transition-opacity z-10',
            menuOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
          )}
        >
          <div className="flex items-center rounded-[8px] overflow-hidden border border-transparent hover:border-border/50">
            <DropdownMenu modal={true} onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger asChild>
                <div className="p-1.5 hover:bg-foreground/10 data-[state=open]:bg-foreground/10 cursor-pointer">
                  <MoreHorizontal className="h-4 w-4 text-muted-foreground" />
                </div>
              </DropdownMenuTrigger>
              <StyledDropdownMenuContent align="end">
                <DropdownMenuProvider>
                  <StyledDropdownMenuItem onClick={handleOpenInNewWindow}>
                    <AppWindow className="h-3.5 w-3.5" />
                    <span className="flex-1">{t("sessionMenu.openInNewWindow")}</span>
                  </StyledDropdownMenuItem>
                </DropdownMenuProvider>
              </StyledDropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </div>
    </div>
  )
}

export default function SettingsNavigator({
  selectedSubpage,
  onSelectSubpage,
}: SettingsNavigatorProps) {
  const { t } = useTranslation()
  const appShell = useOptionalAppShellContext()
  const isAdminLoggedIn = Boolean(appShell?.currentAdminUser?.username)
  // POO-205 C4 (X1), POO-269 D9: a committed space (personal and enterprise
  // alike) has NO assistant scope — the Polo navigator's cross-scope shortcut
  // row (POO-103) drops out there. Only an uncommitted space (null) keeps it.
  const committedSpace = useAtomValue(committedSpaceKindAtom) !== null

  // One navigator lists a single scope. The scope follows the selected subpage
  // (single source: settings-registry). The bare `settings` route falls back
  // to the same default as MainContentPanel (`app`, Polo scope) so the list
  // and the content panel never disagree.
  const scope = useMemo(
    () => getSettingsPageScope(selectedSubpage ?? DEFAULT_SETTINGS_SUBPAGE),
    [selectedSubpage]
  )

  const settingsItems: SettingsItem[] = useMemo(() => {
    const items: SettingsItem[] = getSettingsItemsForScope(scope, isAdminLoggedIn).map((item) => ({
      id: item.id,
      label: t(item.labelKey),
      icon: SETTINGS_ICONS[item.id],
      description: t(item.descriptionKey),
    }))
    // POO-103: the Polo navigator ends with a shortcut into the assistant
    // scope (lands on its first category) so users can reach the assistant
    // settings directly from the account-menu surface. Clicking navigates to
    // a real assistant subpage — no new settings page, no registry entry.
    if (scope === 'polo' && !committedSpace) {
      items.push({
        id: ASSISTANT_SETTINGS_DEFAULT_SUBPAGE,
        label: t('settings.assistantShortcut.title'),
        icon: Bot,
        description: t('settings.assistantShortcut.description'),
        isAssistantShortcut: true,
      })
    }
    return items
  }, [scope, isAdminLoggedIn, committedSpace, t])

  return (
    <div className="flex flex-col h-full">
      <div className="flex-1 overflow-y-auto">
        <div className="pt-2">
          {settingsItems.map((item, index) => (
            <SettingsItemRow
              key={item.id}
              item={item}
              isSelected={selectedSubpage === item.id}
              isFirst={index === 0}
              onSelect={() => onSelectSubpage(item.id)}
            />
          ))}
        </div>
      </div>
    </div>
  )
}
