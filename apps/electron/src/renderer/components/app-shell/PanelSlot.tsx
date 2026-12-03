/**
 * PanelSlot
 *
 * Renders a single content panel within the PanelStackContainer.
 *
 * When a panel is the only one (isOnly), it flex-grows to fill available space.
 * When multiple panels exist, each uses flex-grow with its proportion as the weight,
 * combined with min-width to prevent shrinking below PANEL_MIN_WIDTH.
 *
 * Each PanelSlot overrides AppShellContext to inject a per-panel close button
 * into PanelHeader's rightSidebarButton slot. All panels are equal — closing
 * any panel removes it from the stack. A reactive effect handles window close
 * when the stack becomes empty.
 */

import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useSetAtom } from 'jotai'
import { cn } from '@/lib/utils'
import { X, ChevronLeft } from 'lucide-react'
import { parseRouteToNavigationState } from '../../../shared/route-parser'
import { closePanelAtom, focusedPanelIdAtom, type PanelStackEntry } from '@/atoms/panel-stack'
import { useAppShellContext, AppShellProvider } from '@/context/AppShellContext'
import { useOptionalTabShell } from '@/context/TabShellContext'
import { PanelHeaderCenterButton } from '@/components/ui/PanelHeaderCenterButton'
import { MainContentPanel } from './MainContentPanel'
import { PANEL_MIN_WIDTH, RADIUS_EDGE, RADIUS_INNER } from './panel-constants'

interface PanelSlotProps {
  entry: PanelStackEntry
  isOnly: boolean
  /** Whether this panel is the focused panel in a multi-panel layout */
  isFocusedPanel: boolean
  isSidebarAndNavigatorHidden: boolean
  /**
   * POO-249 PROJ-UI-01: frameless desktop project tab, no leftmost navigation
   * column — this panel (only ever index 0, set by PanelStackContainer)
   * clears the macOS traffic lights via its own StoplightProvider.
   */
  compensateForStoplight?: boolean
  /** Whether this panel's left corners touch the window edge (no sidebar/navigator before it) */
  isAtLeftEdge: boolean
  /** Whether this panel's right corners touch the window edge (no right sidebar after it) */
  isAtRightEdge: boolean
  /** Flex-grow weight for proportional sizing */
  proportion: number
  /** Optional sash element rendered before this panel */
  sash?: React.ReactNode
  /** Compact (mobile) mode — shows back button in panel header */
  isCompact?: boolean
  /** POO-249 M3-A: compact frameless project tab (flush at y=0, no top corner radius) */
  isFramelessCompact?: boolean
}

export function PanelSlot({
  entry,
  isOnly,
  isFocusedPanel,
  isSidebarAndNavigatorHidden,
  compensateForStoplight,
  isAtLeftEdge,
  isAtRightEdge,
  proportion,
  sash,
  isCompact,
  isFramelessCompact,
}: PanelSlotProps) {
  const { t } = useTranslation()
  const closePanel = useSetAtom(closePanelAtom)
  const setFocusedPanel = useSetAtom(focusedPanelIdAtom)
  const parentContext = useAppShellContext()
  const navState = parseRouteToNavigationState(entry.route)
  // POO-249 PROJ-UI-05 / M3-A: the frameless project tab's single-panel ×
  // hands the surface back to HOME and keeps the project tab OPEN in the
  // strip (activateHome touches only activeTabId — openTabs is untouched).
  // Optional on purpose: hosts without a TabShellProvider (isolated tests,
  // embedded surfaces) fall through to the plain close-panel behavior.
  const tabShell = useOptionalTabShell()
  const isProjectSinglePanel = isOnly && tabShell?.activeTab?.type === 'project'
  const activateHome = tabShell?.activateHome

  const handleClose = useCallback(() => {
    if (isProjectSinglePanel && activateHome) {
      activateHome()
      return
    }
    closePanel(entry.id)
  }, [isProjectSinglePanel, activateHome, closePanel, entry.id])

  const handleBackToList = useCallback(() => {
    closePanel(entry.id)
  }, [closePanel, entry.id])

  // Build close button for PanelHeader (via context override). The project
  // single-panel shape relabels it as the return-home affordance.
  const closeButton = useMemo(() => {
    if (isProjectSinglePanel) {
      return (
        <PanelHeaderCenterButton
          icon={<X className="h-4 w-4" />}
          onClick={handleClose}
          tooltip={t("projectTab.returnHome")}
          aria-label={t("projectTab.returnHome")}
          data-testid="project-return-home-button"
        />
      )
    }
    return (
      <PanelHeaderCenterButton
        icon={<X className="h-4 w-4" />}
        onClick={handleClose}
        tooltip={t("common.close")}
      />
    )
  }, [handleClose, isProjectSinglePanel, t])

  // Build back button for compact mode — closes the panel to reveal the session list.
  // Same PanelHeaderCenterButton style as X and share, just on the left side.
  const backButton = useMemo(() => {
    if (!isCompact) return undefined
    return (
      <PanelHeaderCenterButton
        icon={<ChevronLeft className="h-4 w-4" />}
        onClick={handleBackToList}
        tooltip={t("common.backToList")}
      />
    )
  }, [isCompact, handleBackToList, t])

  // Override AppShellContext so ChatPage/PanelHeader gets our per-panel close button,
  // back button (compact mode), and isFocusedPanel for input field appearance
  const contextOverride = useMemo(() => ({
    ...parentContext,
    rightSidebarButton: <>{parentContext.rightSidebarButton}{closeButton}</>,
    leadingAction: backButton,
    isFocusedPanel,
  }), [parentContext, closeButton, backButton, isFocusedPanel])

  const handlePointerDown = useCallback(() => {
    if (!isFocusedPanel) {
      setFocusedPanel(entry.id)
    }
  }, [isFocusedPanel, setFocusedPanel, entry.id])

  return (
    <>
      {sash}
      <div
        onPointerDown={handlePointerDown}
        data-panel-role="content"
        data-compact={isCompact || undefined}
        // POO-221 D6：桌面单面板打扁平标记，材质作用域 CSS 据此取消卡片层次
        // （多面板与 compact 不打标，保持既有卡片）。
        data-flat={isOnly && !isCompact ? 'true' : undefined}
        className={cn(
          'h-full overflow-hidden relative @container/panel',
          !isOnly && isFocusedPanel ? 'shadow-panel-focused z-[1]' : 'shadow-middle z-0',
          'bg-foreground-2',
          // POO-105：材质作用域内聚焦面板取阅读面（99% 表面 + blur），
          // 非聚焦面板保持实色 elevated 底以维持三栏层次（Spec §13.14）。
          (isOnly || isFocusedPanel) && 'client-material-reading',
        )}
        style={{
          // In multi-panel, unfocused panels override --background so all
          // bg-background children render at the elevated (dimmed) background.
          ...(!isFocusedPanel && !isOnly
            ? {
                '--background': 'var(--background-elevated)',
                '--shadow-minimal': 'var(--shadow-minimal-flat)',
                '--user-message-bubble': 'var(--user-message-bubble-dimmed)',
              } as React.CSSProperties
            : {}
          ),
          // Corner radii: edge corners (touching window boundary) vs interior corners.
          // Compact mode panels run flush to the viewport floor — no rounded bottom.
          // Frameless compact panels also sit flush at y=0 (no TopBar above).
          borderTopLeftRadius: isCompact && isFramelessCompact ? 0 : RADIUS_INNER,
          borderBottomLeftRadius: isCompact ? 0 : (isAtLeftEdge ? RADIUS_EDGE : RADIUS_INNER),
          borderTopRightRadius: isCompact && isFramelessCompact ? 0 : RADIUS_INNER,
          borderBottomRightRadius: isCompact ? 0 : (isAtRightEdge ? RADIUS_EDGE : RADIUS_INNER),
          ...(isOnly
            ? { flexGrow: 1, minWidth: 0 }
            : { flexGrow: proportion, flexShrink: 1, flexBasis: 0, minWidth: PANEL_MIN_WIDTH }
          ),
        }}
      >
        <div className="h-full flex flex-col">
          <AppShellProvider value={contextOverride}>
            <MainContentPanel
              navStateOverride={navState}
              isSidebarAndNavigatorHidden={isSidebarAndNavigatorHidden}
              stoplightCompensation={compensateForStoplight ?? false}
            />
          </AppShellProvider>
        </div>
      </div>
    </>
  )
}
