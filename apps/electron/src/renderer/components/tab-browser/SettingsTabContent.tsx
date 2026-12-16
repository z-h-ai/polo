/**
 * SettingsTabContent (POO-392) — the body of the singleton settings tab
 * (「设置」), the former TabShell-level GlobalSettingsSurface remounted as an
 * ordinary tab surface.
 *
 * The selected Polo-scope category lives in `settingsTabSubpageAtom`, so the
 * tab state is just the atom + the tab's presence in the strip: switching
 * away and back keeps the category, and opening again focuses the existing
 * tab. There is no 返回-to-previous-tab action — focus moves through the
 * normal tab strip (⌘, with the tab active is the toggle that hands the
 * previous tab back).
 *
 * Layout mirrors the in-tab two-column settings surface (navigator + details)
 * and reuses the same production components: SettingsNavigator renders the
 * Polo scope (derived from the selected subpage via settings-registry), and
 * the details column renders the registry page component. Below the 768px
 * compact line the tab drills list → details in a single column, like the
 * assistant's compact settings.
 */

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue, useStore } from 'jotai'
import { ArrowLeft } from 'lucide-react'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { RADIUS_INNER } from '@/components/app-shell/panel-constants'
import { HeaderIconButton } from '@/components/ui/HeaderIconButton'
import SettingsNavigator from '@/pages/settings/SettingsNavigator'
import { getSettingsPageComponent } from '@/pages/settings/settings-pages'
import { resolveRenderableSettingsSubpage } from '../../../shared/menu-schema'
import { getSettingsPage, getSettingsPageScope, type SettingsSubpage } from '../../../shared/settings-registry'
import { navigate, routes } from '@/lib/navigate'
import { committedSpaceKindAtom, settingsTabSubpageAtom } from '@/atoms/tab-browser'
import { POLO_APP_DEFINITION } from '../../../shared/tab-browser-types'
import { useTabShell } from '@/context/TabShellContext'
import { EscapeInterruptProvider } from '@/context/EscapeInterruptContext'

/** Same compact line the assistant shell uses (AppShell MOBILE_THRESHOLD). */
const COMPACT_QUERY = '(max-width: 767px)'

/** Navigator column width — the session-list default, shared for visual parity. */
const NAVIGATOR_WIDTH = 300

function useCompactSettingsViewport(): boolean {
  const [compact, setCompact] = useState(() => window.matchMedia(COMPACT_QUERY).matches)

  useEffect(() => {
    const query = window.matchMedia(COMPACT_QUERY)
    const update = () => { setCompact(query.matches) }
    update()
    query.addEventListener('change', update)
    return () => { query.removeEventListener('change', update) }
  }, [])

  return compact
}

/**
 * Mounted inside the TabContent subtree. POO-258: the appearance page's
 * tool-icons section mounts an EditPopover once tool-icons.json resolves, and
 * EditPopover calls useEscapeInterrupt() during render — keep the provider
 * wrapper (the old floating surface carried it for the same reason; the
 * TabContent subtree does not inherit one).
 */
export function SettingsTabContent() {
  return (
    <EscapeInterruptProvider>
      <SettingsTabContentInner />
    </EscapeInterruptProvider>
  )
}

function SettingsTabContentInner() {
  const { t } = useTranslation()
  const store = useStore()
  const { openApp } = useTabShell()
  // POO-205 C4, POO-269 D9: in a committed space the assistant shortcut row
  // is filtered from the navigator — a hand-off click here is defensively
  // ignored (the row cannot exist).
  const committedSpaceKind = useAtomValue(committedSpaceKindAtom)
  const subpage = useAtomValue(settingsTabSubpageAtom)
  const isCompact = useCompactSettingsViewport()
  // Compact drills straight into the landing subpage; desktop shows both columns.
  const [drilled, setDrilled] = useState(isCompact)

  // POO-121 fail-closed: pages hidden from every navigator never render here
  // either — same single source as MainContentPanel.
  const page = resolveRenderableSettingsSubpage(subpage)
  const SettingsPageComponent = getSettingsPageComponent(page)

  const handleSelect = (next: SettingsSubpage) => {
    // POO-103: assistant-scope categories live in the assistant tab (their
    // pages consume workspace-scoped providers) — hand off instead of pointing
    // the settings tab at them. The settings tab stays open behind the
    // assistant surface.
    if (getSettingsPageScope(next) === 'assistant') {
      if (committedSpaceKind !== null) return
      openApp(POLO_APP_DEFINITION)
      navigate(routes.view.settings(next))
      return
    }
    store.set(settingsTabSubpageAtom, next)
    if (isCompact) setDrilled(true)
  }

  const header = (
    <PanelHeader
      title={(isCompact && drilled) ? t(getSettingsPage(page).labelKey) : t('sidebar.settings')}
      leadingAction={
        // Compact drill-back only: the tab itself is left through the strip,
        // never through a header arrow.
        (isCompact && drilled) ? (
          <HeaderIconButton
            icon={<ArrowLeft className="h-4 w-4" />}
            tooltip={t('common.back')}
            data-testid="settings-tab-back"
            onClick={() => setDrilled(false)}
          />
        ) : undefined
      }
    />
  )

  // Compact (<768px): single column — the list, or the drilled-in page.
  if (isCompact) {
    return (
      <div
        data-testid="settings-tab-surface"
        className="flex h-full min-h-0 flex-col bg-background"
      >
        {header}
        <div className="min-h-0 flex-1">
          {drilled ? (
            <SettingsPageComponent />
          ) : (
            <SettingsNavigator selectedSubpage={subpage} onSelectSubpage={handleSelect} />
          )}
        </div>
      </div>
    )
  }

  // Desktop: navigator column + details panel, same panel materials as the
  // in-tab surface (POO-105 list/reading surfaces, interior corner radius).
  return (
    <div
      data-testid="settings-tab-surface"
      className="flex h-full min-h-0 gap-[6px] bg-background px-[6px] pb-[6px]"
    >
      <div
        data-panel-role="navigator"
        className="relative flex h-full shrink-0 flex-col overflow-hidden bg-background shadow-middle client-material-list"
        style={{
          width: NAVIGATOR_WIDTH,
          borderTopLeftRadius: RADIUS_INNER,
          borderTopRightRadius: RADIUS_INNER,
          borderBottomLeftRadius: RADIUS_INNER,
          borderBottomRightRadius: RADIUS_INNER,
        }}
      >
        {header}
        <div className="min-h-0 flex-1">
          <SettingsNavigator selectedSubpage={subpage} onSelectSubpage={handleSelect} />
        </div>
      </div>
      <div
        data-panel-role="content"
        className="relative h-full min-w-0 flex-1 overflow-hidden bg-foreground-2 shadow-middle client-material-reading"
        style={{
          borderTopLeftRadius: RADIUS_INNER,
          borderTopRightRadius: RADIUS_INNER,
          borderBottomLeftRadius: RADIUS_INNER,
          borderBottomRightRadius: RADIUS_INNER,
        }}
      >
        <SettingsPageComponent />
      </div>
    </div>
  )
}
