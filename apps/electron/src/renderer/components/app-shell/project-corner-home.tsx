/**
 * POO-301: the project tab's 返回首页 affordance — one button, one home.
 *
 * The old shape let the top-right × double as 「返回首页」 on a single-panel
 * project tab (POO-249 S1-A) and parked a second return-home × in the compact
 * navigator header (POO-249 M3-A). Both are retired: the × is now EITHER a
 * plain panel close (dual panels) or absent (single panel), and 返回首页 is
 * its own `ProjectTabHomeButton` that always lives in the LEFTMOST VISIBLE
 * column's header — exactly one instance in every layout.
 *
 * `resolveProjectCornerHomeHost` is the pure host derivation (layout facts
 * only — never isMac/isWebUI; `needsFramelessStoplight` carries the Mac gate
 * and must not leak into the host choice, the Mac-only part is the stoplight
 * band's absolute positioning inside the sidebar host). AppShell computes the
 * host once and publishes it through AppShellContext; the four hosts read it:
 *
 * - 'sidebar'   → ProjectTabSidebar's header (stoplight band or inline);
 * - 'navigator' → the session-list PanelHeader's leading cluster (left of the
 *                 sidebar toggle; compact has no toggle, button is alone);
 * - 'panel'     → the first content panel header (ChatPage /
 *                 ProjectConversationEmptyState startActions);
 * - null        → non-project tabs render no corner button.
 */
import { useTranslation } from 'react-i18next'
import { House } from 'lucide-react'
import { PanelHeaderCenterButton } from '@/components/ui/PanelHeaderCenterButton'
import { useTabShell } from '@/context/TabShellContext'

export type ProjectCornerHomeHost = 'sidebar' | 'navigator' | 'panel'

export function resolveProjectCornerHomeHost(params: {
  isProjectTab: boolean
  isAutoCompact: boolean
  isAssistantSidebarVisible: boolean
  isSessionListColumnVisible: boolean
  navigatorAsOverlay: boolean
  navigatorOverlayOpen: boolean
}): ProjectCornerHomeHost | null {
  if (!params.isProjectTab) return null
  if (params.isAutoCompact) return 'navigator'
  if (params.navigatorAsOverlay && params.navigatorOverlayOpen) return 'navigator'
  if (params.isAssistantSidebarVisible) return 'sidebar'
  if (params.isSessionListColumnVisible) return 'navigator'
  return 'panel'
}

/**
 * The corner 返回首页 button — same button primitive the × it replaces uses,
 * the lucide `House` at the existing header-button metrics, the existing
 * `projectTab.returnHome` copy. Clicking activates the HOME tab and keeps the
 * project tab open in the strip; the shell's activateHome ALSO truncates the
 * ClientPage route stack back to its root, so 返回首页 is a true "home from
 * the top" return, not just a tab switch (POO-392 U3).
 */
export function ProjectTabHomeButton() {
  const { t } = useTranslation()
  const { activateHome } = useTabShell()
  return (
    <PanelHeaderCenterButton
      icon={<House className="h-4 w-4" />}
      onClick={() => activateHome()}
      tooltip={t("projectTab.returnHome")}
      aria-label={t("projectTab.returnHome")}
      data-testid="project-home-button"
    />
  )
}
