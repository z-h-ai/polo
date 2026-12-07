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
 *
 * POO-301: a PROJECT tab with a single content panel renders NO × at all —
 * return-home moved out of the panel header into the leftmost visible
 * column's corner button (project-corner-home.tsx). Dual panels keep one
 * plain close × each; non-project tabs are unchanged (× = close panel).
 *
 * POO-301 RT-03: only the FIRST content panel keeps the corner-home host —
 * a later panel's context override clears projectCornerHomeHost so a
 * dual-panel layout still renders exactly one project-home-button.
 */

import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useSetAtom } from 'jotai'
import { cn } from '@/lib/utils'
import { X, ChevronLeft } from 'lucide-react'
import { parseRouteToNavigationState } from '../../../shared/route-parser'
import { closePanelAtom, focusedPanelIdAtom, type PanelStackEntry } from '@/atoms/panel-stack'
import { useAppShellContext, AppShellProvider } from '@/context/AppShellContext'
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
  // POO-301 D1: the shell publishes whether the ACTIVE tab is a frameless
  // project tab (AppShellContext.isFramelessProjectTab); combined with
  // isOnly it gates the × entirely — a single-panel project tab renders no
  // close button (the corner 返回首页 button lives in the leftmost column).
  const isProjectSinglePanel = isOnly && parentContext.isFramelessProjectTab === true

  const handleClose = useCallback(() => {
    closePanel(entry.id)
  }, [closePanel, entry.id])

  const handleBackToList = useCallback(() => {
    closePanel(entry.id)
  }, [closePanel, entry.id])

  // Build close button for PanelHeader (via context override). Hidden on a
  // project tab's single panel — its × was the ambiguous「× = 返回首页」
  // affordance, retired by POO-301.
  const closeButton = useMemo(() => {
    if (isProjectSinglePanel) {
      return null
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

  // POO-301 RT-03: whether this slot is the stack's first (only) panel.
  // PanelStackContainer's desktop branch passes a sash to index > 0 only, and
  // its compact branch never passes one (it always renders a single focused
  // panel) — so `sash === undefined` marks the first/only slot.
  const isFirstPanel = sash === undefined

  // Override AppShellContext so ChatPage/PanelHeader gets our per-panel close button,
  // back button (compact mode), and isFocusedPanel for input field appearance
  const contextOverride = useMemo(() => ({
    ...parentContext,
    // An empty Fragment is truthy — PanelHeader's `.filter(Boolean)` would
    // count it as a trailing control (padding the compact header, spacing the
    // desktop cluster) for content that never renders. Null when both empty.
    rightSidebarButton:
      parentContext.rightSidebarButton || closeButton
        ? <>{parentContext.rightSidebarButton}{closeButton}</>
        : null,
    leadingAction: backButton,
    // RT-03: the corner 返回首页 button is hosted by the first/only panel
    // alone — clearing the host here keeps a dual-panel layout at exactly one
    // project-home-button.
    projectCornerHomeHost: isFirstPanel ? parentContext.projectCornerHomeHost : null,
    isFocusedPanel,
  }), [parentContext, closeButton, backButton, isFocusedPanel, isFirstPanel])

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
