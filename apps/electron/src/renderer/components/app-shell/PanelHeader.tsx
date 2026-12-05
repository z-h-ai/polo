/**
 * PanelHeader - Standardized header component for panels
 *
 * Provides consistent header styling with:
 * - Fixed 50px height
 * - Title with optional badge
 * - Optional action buttons
 * - Optional title dropdown menu (renders chevron and makes title interactive)
 * - Automatic padding compensation for macOS traffic lights (via StoplightContext)
 *
 * Usage:
 * ```tsx
 * <PanelHeader
 *   title="Conversations"
 *   actions={<Button>Add</Button>}
 * />
 *
 * // With interactive title menu:
 * <PanelHeader
 *   title="Chat Name"
 *   titleMenu={<><MenuItem>Rename</MenuItem><MenuItem>Delete</MenuItem></>}
 * />
 * ```
 *
 * The header automatically compensates for macOS traffic lights when rendered
 * inside a StoplightProvider (e.g., in MainContentPanel for standalone focused
 * windows or frameless stoplight compensation).
 * You can also explicitly control this with the `compensateForStoplight` prop.
 */

import * as React from 'react'
import { useState } from 'react'
import { motion } from 'motion/react'
import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useCompensateForStoplight, STOPLIGHT_LEFT_INSET } from '@/context/StoplightContext'
import { useAppShellContext } from '@/context/AppShellContext'
import {
  DropdownMenu,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { StyledDropdownMenuContent } from '@/components/ui/styled-dropdown'

// Spring transition for smooth animations (matches sidebar)
const springTransition = { type: 'spring' as const, stiffness: 300, damping: 30 }

// Padding to compensate for macOS traffic lights (stoplight buttons)
// Traffic lights positioned at x:18, ~52px wide = 70px + 14px gap
const STOPLIGHT_PADDING = STOPLIGHT_LEFT_INSET

// Compact header controls are 44px touch targets with a 6px flex gap.
// Reserve the real occupied width for the centered title so long titles truncate
// before the right-side action cluster instead of rendering underneath it.
const COMPACT_HEADER_SIDE_PADDING = 8
const COMPACT_HEADER_BUTTON_SIZE = 44
const COMPACT_HEADER_GAP = 6
const COMPACT_HEADER_TITLE_GAP = 8

function compactTitleInset(controlCount: number): number {
  if (controlCount <= 0) return 16
  return COMPACT_HEADER_SIDE_PADDING
    + (controlCount * COMPACT_HEADER_BUTTON_SIZE)
    + (controlCount * COMPACT_HEADER_GAP)
    + COMPACT_HEADER_TITLE_GAP
}

export interface PanelHeaderProps {
  /** Header title (undefined hides with animation) */
  title?: string
  /** Optional badge element (e.g., agent badge) */
  badge?: React.ReactNode
  /**
   * Optional element rendered in the right-hand cluster, before `actions` —
   * e.g. the navigator's list filter trigger (POO-202). Providing it switches
   * the desktop header to the symmetric left·center·right layout: the title
   * sits at the true center between two flex-1 halves instead of trailing the
   * leading action. Ignored in compact mode (compact owns its own title slot
   * via `compactTitleMenu` and keeps combined controls in the right cluster).
   */
  titleAccessory?: React.ReactNode
  /** Optional dropdown menu content for interactive title (renders chevron when provided) */
  titleMenu?: React.ReactNode
  /**
   * POO-249 PROJ-UI-06: plain project-name prefix rendered BEFORE the session
   * title in the desktop centered title slot (`项目名 / 会话名 ⌄` breadcrumb).
   * Non-interactive text — the title dropdown (SessionMenu) stays attached
   * ONLY to the session title. Truncates first (max-w-[35%]) on narrow
   * headers so the session name stays readable. Ignored in compact mode.
   */
  titlePrefix?: string
  /**
   * Compact-mode replacement for the interactive title. When provided AND
   * `isCompactMode === true`, this node is rendered in place of the desktop
   * Radix DropdownMenu wrapper of `titleMenu`. Caller is responsible for
   * rendering its own trigger button (matching the title styling) — see
   * `CompactSessionMenu` for the canonical example. Radix popovers + nested
   * submenus get clipped by the panel container query on narrow viewports;
   * this lets consumers swap to a vaul `Drawer` instead.
   */
  compactTitleMenu?: React.ReactNode
  /** Optional leading action rendered before the title (e.g., back button in compact mode) */
  leadingAction?: React.ReactNode
  /**
   * POO-207: control(s) pinned to the header's LEFT edge — the content side —
   * without moving the title: the centered title stays centered, unlike
   * `leadingAction` which left-aligns the title after itself. Used by the
   * chat header's message-side controls (e.g. session-list overlay toggle in
   * standalone focused windows or collapsed-sidebar desktop layouts). Ignored
   * in compact mode (compact enumerates its own control slots explicitly).
   */
  startActions?: React.ReactNode
  /** Optional center button rendered between title and right actions */
  centerButton?: React.ReactNode
  /** Optional action buttons rendered on the right */
  actions?: React.ReactNode
  /** Optional right sidebar button (rendered after actions) */
  rightSidebarButton?: React.ReactNode
  /** When true, animates left margin to avoid macOS traffic lights (use when this is the first panel on screen) */
  compensateForStoplight?: boolean
  /** Left padding override (e.g., for standalone focused windows or frameless stoplight compensation) */
  paddingLeft?: string
  /** Optional className for additional styling */
  className?: string
  /** Whether title is being regenerated (shows shimmer effect) */
  isRegeneratingTitle?: boolean
}

/**
 * Standardized panel header with title and actions
 */
export function PanelHeader({
  title,
  badge,
  titleAccessory,
  titleMenu,
  titlePrefix,
  compactTitleMenu,
  leadingAction: explicitLeadingAction,
  startActions,
  centerButton,
  actions,
  rightSidebarButton,
  compensateForStoplight,
  paddingLeft,
  className,
  isRegeneratingTitle,
}: PanelHeaderProps) {
  // Fall back to AppShellContext.leadingAction so per-panel back buttons (set by
  // PanelSlot in compact mode) propagate to every page's PanelHeader without each
  // page having to forward the prop manually. ChatPage explicitly passes its own
  // value, which overrides the context.
  const { leadingAction: contextLeadingAction, isCompactMode, isFramelessProjectTab } = useAppShellContext()
  const leadingAction = explicitLeadingAction ?? contextLeadingAction

  // Use context as fallback when prop is not explicitly set.
  // POO-249 PROJ-UI-01 / M3-A: an EXPLICIT `compensateForStoplight` wins over
  // everything. On compact frameless project tabs, detail headers have BOTH a
  // `leadingAction` (< back button) AND `contextCompensate === true` from
  // StoplightProvider — they must compensate so the < button clears traffic lights.
  const contextCompensate = useCompensateForStoplight()
  const shouldCompensate = compensateForStoplight !== undefined
    ? compensateForStoplight
    : ((isCompactMode && Boolean(isFramelessProjectTab)) ? contextCompensate : (leadingAction ? false : contextCompensate))

  // Controlled dropdown state for anchoring to chevron while keeping full title clickable
  const [dropdownOpen, setDropdownOpen] = useState(false)

  // Force-close the desktop dropdown when compact mode takes over the title
  // slot — otherwise the open state survives unmount and the dropdown
  // resurrects open the next time the user resizes back to desktop width.
  React.useEffect(() => {
    if (isCompactMode && dropdownOpen) setDropdownOpen(false)
  }, [isCompactMode, dropdownOpen])

  // Title content - either static or interactive with dropdown
  // Shimmer effect shows during title regeneration
  const titleContent = (
    <motion.div
      initial={false}
      animate={{ opacity: title ? 1 : 0 }}
      transition={{ duration: 0.15 }}
      className="flex items-center gap-1 min-w-0"
    >
      <h1 className={cn(
        "text-sm font-semibold truncate font-sans leading-tight",
        isRegeneratingTitle && "animate-shimmer-text"
      )}>{title}</h1>
      {badge}
    </motion.div>
  )

  // Title node — wrapped in interactive dropdown trigger when titleMenu is provided,
  // bare when not. Shared between the desktop and compact layouts below.
  // In compact mode, `compactTitleMenu` (if provided) takes over the slot so
  // consumers can render a Drawer-based menu instead of a Radix popover that
  // would otherwise get clipped by the panel container query.
  const desktopTitleNode = titleMenu ? (
    <DropdownMenu open={dropdownOpen} onOpenChange={setDropdownOpen}>
      {/* Wrapper button for the whole clickable area */}
      <button
        onClick={() => setDropdownOpen(true)}
        className={cn(
          "flex items-center gap-1 px-2 py-1 rounded-md titlebar-no-drag min-w-0 max-w-full",
          "hover:bg-foreground/[0.03] transition-colors",
          "focus:outline-none focus-visible:ring-1 focus-visible:ring-ring",
          dropdownOpen && "bg-foreground/[0.03]"
        )}
      >
        {titleContent}
        {/* Chevron is the actual trigger anchor point */}
        <DropdownMenuTrigger asChild>
          <span className="shrink-0 flex items-center justify-center">
            <ChevronDown className="h-3.5 w-3.5 text-muted-foreground translate-y-[1px]" />
          </span>
        </DropdownMenuTrigger>
      </button>
      <StyledDropdownMenuContent align="center" sideOffset={8}>
        {titleMenu}
      </StyledDropdownMenuContent>
    </DropdownMenu>
  ) : titleContent

  const titleNode = (isCompactMode && compactTitleMenu) ? compactTitleMenu : desktopTitleNode

  // POO-249 PROJ-UI-06: desktop breadcrumb — a plain, non-clickable project
  // name prefix before the session title (`项目名 / 会话名 ⌄`). The dropdown
  // trigger stays attached ONLY to `desktopTitleNode`; the prefix caps at 35%
  // of the full title lane width (max-w-[35%]) so short project names never
  // over-truncate while long session names shrink cleanly with `<ChevronDown />`
  // staying visible. Compact mode and omitted prefixes render `titleNode` untouched.
  const titleWithPrefix = (!isCompactMode && titlePrefix) ? (
    <div className={cn("flex items-center min-w-0 max-w-full w-full", !leadingAction && "justify-center")}>
      <span
        data-testid="panel-header-title-prefix"
        className="text-sm font-normal text-muted-foreground truncate max-w-[35%] shrink-0 select-none"
        title={titlePrefix}
      >
        {titlePrefix}
      </span>
      <span className="mx-1 text-sm text-muted-foreground/50 select-none shrink-0" aria-hidden="true">/</span>
      <div className="flex items-center min-w-0 max-w-full overflow-hidden">
        {desktopTitleNode}
      </div>
    </div>
  ) : titleNode

  // Compact (mobile) layout puts the title in an absolute-positioned overlay.
  // The side insets are based on the actual number of control slots so a long
  // title truncates before the right-side action cluster instead of overlapping it.
  const compactLeadingControlCount = leadingAction ? 1 : 0
  const compactTrailingControlCount = [centerButton, actions, rightSidebarButton].filter(Boolean).length
  const compactLeftInset = shouldCompensate
    ? STOPLIGHT_PADDING + (compactLeadingControlCount > 0
      ? compactLeadingControlCount * (COMPACT_HEADER_BUTTON_SIZE + COMPACT_HEADER_GAP) + COMPACT_HEADER_TITLE_GAP
      : COMPACT_HEADER_TITLE_GAP)
    : compactTitleInset(compactLeadingControlCount)
  const compactTitleInsetStyle = isCompactMode
    ? {
        left: compactLeftInset,
        right: compactTitleInset(compactTrailingControlCount),
      }
    : undefined

  const content = isCompactMode ? (
    <>
      {leadingAction && (
        <div className="titlebar-no-drag shrink-0 z-[1]">
          {leadingAction}
        </div>
      )}
      <div className="flex-1" />
      {centerButton && (
        <div className="titlebar-no-drag shrink-0 z-[1]">
          {centerButton}
        </div>
      )}
      {actions && (
        <div className="titlebar-no-drag shrink-0 z-[1]">
          {actions}
        </div>
      )}
      {rightSidebarButton && (
        <div className="titlebar-no-drag shrink-0 z-[1]">
          {rightSidebarButton}
        </div>
      )}
      <div
        className="absolute inset-y-0 flex items-center justify-center pointer-events-none"
        style={compactTitleInsetStyle}
      >
        <div className="max-w-full overflow-hidden pointer-events-auto titlebar-no-drag">
          {titleNode}
        </div>
      </div>
    </>
  ) : titleAccessory ? (
    /* POO-202 symmetric left·center·right: the leading control hugs the left
       edge, the title sits at the true center (two flex-1 min-w-fit halves
       split remaining space evenly when wide and never collapse below their
       button clusters when narrow), and the accessory + action cluster hug the
       right edge. Only the navigator header (leading + title + filter) runs
       this branch today; other headers keep the trailing-title layout below.
       POO-249 PROJ-UI-06: the centered slot renders the breadcrumb form
       (`titleWithPrefix`) when a desktop prefix is provided. */
    <>
      <div className="flex-1 min-w-fit flex items-center gap-0.5">
        {startActions && (
          <div className="titlebar-no-drag shrink-0 flex items-center gap-0.5">
            {startActions}
          </div>
        )}
        {leadingAction && (
          <div className="titlebar-no-drag shrink-0 flex items-center gap-0.5">
            {leadingAction}
          </div>
        )}
      </div>
      <div className="min-w-0 flex-initial overflow-hidden select-none">
        {titleWithPrefix}
      </div>
      <div className="flex-1 min-w-fit flex items-center justify-end gap-1.5">
        <div className="titlebar-no-drag shrink-0">
          {titleAccessory}
        </div>
        {centerButton && (
          <div className="titlebar-no-drag shrink-0">
            {centerButton}
          </div>
        )}
        {actions && (
          <div className="titlebar-no-drag shrink-0">
            {actions}
          </div>
        )}
        {rightSidebarButton && (
          <div className="titlebar-no-drag shrink-0">
            {rightSidebarButton}
          </div>
        )}
      </div>
    </>
  ) : (
    <>
      {startActions && (
        <div className="titlebar-no-drag shrink-0">
          {startActions}
        </div>
      )}
      {leadingAction && (
        <div className="titlebar-no-drag shrink-0 flex items-center gap-0.5">
          {leadingAction}
        </div>
      )}
      <div className="flex-1 min-w-0 flex items-center select-none">
        <div className={cn("w-full min-w-0 overflow-hidden flex items-center", !leadingAction && "justify-center")}>
          {titleWithPrefix}
        </div>
      </div>
      {centerButton && (
        <div className="titlebar-no-drag shrink-0">
          {centerButton}
        </div>
      )}
      {actions && (
        <div className="titlebar-no-drag shrink-0">
          {actions}
        </div>
      )}
      {rightSidebarButton && (
        <div className="titlebar-no-drag shrink-0">
          {rightSidebarButton}
        </div>
      )}
    </>
  )

  // Base padding (16px = pl-4, matches pr-2 when leading action present for symmetry)
  const basePadding = leadingAction ? 8 : 16

  const baseClassName = cn(
    'flex shrink-0 items-center pr-2 min-w-0 gap-1.5 relative z-panel h-[42px]',
    // POO-249 PROJ-UI-01 / M3-A: with the TopBar hidden (frameless project
    // tab, desktop or compact) the headers ARE the window drag regions; every
    // interactive control inside them carries `titlebar-no-drag`.
    (!isCompactMode || Boolean(isFramelessProjectTab)) && 'titlebar-drag-region',
    // Only use static paddingLeft class when not animating
    !shouldCompensate && (paddingLeft || (leadingAction ? 'pl-2' : 'pl-4')),
    className
  )

  // Use motion.div with animated paddingLeft to shift content while keeping background full-width
  return (
    <motion.div
      initial={false}
      animate={{ paddingLeft: shouldCompensate ? STOPLIGHT_PADDING : basePadding }}
      transition={springTransition}
      className={baseClassName}
    >
      {content}
    </motion.div>
  )
}
