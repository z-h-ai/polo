import type { LucideIcon } from "lucide-react"
import * as React from "react"
import { useTranslation } from "react-i18next"
import { AnimatePresence, motion, type Variants } from "motion/react"
import { AlertTriangle, BarChart3, ChevronDown, ChevronRight, LogOut, Settings2, User } from "lucide-react"

import { cn } from "@/lib/utils"
import {
  ContextMenu,
  ContextMenuTrigger,
  StyledContextMenuContent,
} from '@/components/ui/styled-context-menu'
import { ContextMenuProvider } from '@/components/ui/menu-context'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
  StyledDropdownMenuSeparator,
} from '@/components/ui/styled-dropdown'
import { SidebarMenu, type SidebarMenuType } from './SidebarMenu'
import { SortableList, type SortableItemData } from '@/components/ui/sortable-list'

/** Context menu configuration for sidebar items */
export interface SidebarContextMenuConfig {
  /** Type of sidebar item (determines available menu items) */
  type: SidebarMenuType
  /** Status ID for status items (e.g., 'todo', 'done') - not currently used but kept for future */
  statusId?: string
  /** Label ID — when set, this is an individual label (enables Delete Label) */
  labelId?: string
  /** POO-514 V4 (ROUTE-13): protected SOURCE preset — menu hides 删除/改名. */
  labelProtectedSource?: boolean
  /** Handler for "Configure Statuses" action - for allSessions/status/flagged types */
  onConfigureStatuses?: () => void
  /** Handler for "Mark All Read" action - for allSessions type */
  onMarkAllRead?: () => void
  /** Handler for "Configure Labels" action - receives labelId when triggered from a specific label */
  onConfigureLabels?: (labelId?: string) => void
  /** Handler for "Add New Label" action - creates a label (parentId passed from labelId) */
  onAddLabel?: (parentId?: string) => void
  /** Handler for "Delete Label" action - deletes the label by labelId */
  onDeleteLabel?: (labelId: string) => void
  /** Handler for "Add Source" action - for sources type */
  onAddSource?: () => void
  /** Handler for "Add Skill" action - for skills type */
  onAddSkill?: () => void
  /** Source type filter for "Learn More" link - determines which docs page to open */
  sourceType?: 'api' | 'mcp' | 'local'
  /** Handler for "Edit Views" action - for views type */
  onConfigureViews?: () => void
  /** View ID — when set, this is an individual view (enables Delete) */
  viewId?: string
  /** Handler for "Delete View" action */
  onDeleteView?: (id: string) => void
}

/**
 * Sortable configuration for expandable sidebar items.
 * When present on an expandable LinkItem, its children become drag-sortable.
 */
export interface SortableConfig {
  /** Flat list reorder: called with new ordered array of item IDs after a drag-drop */
  onReorder: (orderedIds: string[]) => void
}

export interface LinkItem {
  id: string            // Unique ID for navigation (e.g., 'nav:allSessions')
  // POO-253 v2: a React node is allowed so the amber「待审核 (N)」row can
  // render bold/colored — SidebarButton already renders the title as a node.
  title: React.ReactNode
  label?: string        // Optional badge (e.g., count)
  icon: LucideIcon | React.ReactNode  // LucideIcon or custom React element
  iconColor?: string    // Optional color class for the icon
  /** Whether the icon responds to color (uses currentColor). Default true for Lucide icons. */
  iconColorable?: boolean
  variant: "default" | "ghost"  // "default" = highlighted, "ghost" = subtle
  onClick?: () => void
  // Expandable item properties
  expandable?: boolean
  expanded?: boolean
  onToggle?: () => void
  items?: SidebarItem[]    // Subitems as data (rendered as nested LeftSidebar) - supports separators
  // Compact mode: reduced vertical padding (4px less total height)
  compact?: boolean
  // Tutorial system
  dataTutorial?: string // data-tutorial attribute for tutorial targeting
  // Context menu configuration (optional - if provided, right-click shows context menu)
  contextMenu?: SidebarContextMenuConfig
  // Drag-and-drop: flat list reorder (e.g., statuses)
  sortable?: SortableConfig
  // Optional element rendered after the title (e.g., label type icon), revealed on hover
  afterTitle?: React.ReactNode
}

export interface SeparatorItem {
  id: string
  type: 'separator'
}

export type SidebarItem = LinkItem | SeparatorItem

export const isSeparatorItem = (item: SidebarItem): item is SeparatorItem =>
  'type' in item && item.type === 'separator'

/** One row of the flattened, currently-visible sidebar keyboard-nav list. */
export interface FlattenedVisibleSidebarItem {
  id: string
  action?: () => void
  expandable?: boolean
  expanded?: boolean
  onToggle?: () => void
}

/**
 * Depth-first flattening of the sidebar tree restricted to what the renderer
 * shows right now: a group's children join the list only while that group is
 * expanded, separators never participate. Flatten and render agree on which
 * rows exist because both sides gate children on the same expression — the
 * recursion condition here (`expandable && expanded && items`) is exactly the
 * condition LeftSidebar's expanded-content render uses, sortable groups like
 * the status list included (SortableStatusList draws the same `items`). The
 * no-drift property holds only under that shared premise, nothing more.
 */
export function flattenVisibleSidebarItems(links: SidebarItem[]): FlattenedVisibleSidebarItem[] {
  const result: FlattenedVisibleSidebarItem[] = []
  for (const item of links) {
    if (isSeparatorItem(item)) continue
    result.push({
      id: item.id,
      action: item.onClick,
      expandable: item.expandable,
      expanded: item.expanded,
      onToggle: item.onToggle,
    })
    if (item.expandable && item.expanded && item.items) {
      result.push(...flattenVisibleSidebarItems(item.items))
    }
  }
  return result
}

/** Discriminated action for one key press on a sidebar row (see resolveSidebarNavKey). */
export type SidebarNavKeyAction =
  | { kind: 'focus'; dir: 'first' | 'last' | 'next' | 'prev' }
  | { kind: 'toggle' }
  | { kind: 'zone' }
  | { kind: 'activate' }
  | { kind: 'none' }

/**
 * Pure key-semantics resolver for the unified sidebar keyboard nav. Maps a
 * key pressed on row `current` (null when focus is outside the derived list)
 * to a discriminated action; the caller (AppShell's handleSidebarKeyDown)
 * owns index math and DOM effects. Mirrors the previous inline switch, plus
 * the review's F3 guards — a collapsed group whose `onToggle` is missing
 * falls back to the zone jump on Right (never "neither expands nor jumps"),
 * and Left toggles nothing when there is no `onToggle`:
 * - ArrowDown → focus next (first when no current row, wrapping at the end);
 * - ArrowUp → focus prev (last when no current row, wrapping at the top);
 * - ArrowLeft → toggle an expanded group, otherwise none;
 * - ArrowRight → toggle a collapsed group (zone if `onToggle` is missing),
 *   otherwise zone (expanded group, leaf, no row);
 * - Enter/space → activate (the caller no-ops when the row has no action);
 * - Home/End → first/last visible row.
 * Unrecognized keys resolve to `none`.
 */
export function resolveSidebarNavKey(
  current: Pick<FlattenedVisibleSidebarItem, 'expandable' | 'expanded' | 'onToggle'> | null,
  key: string
): SidebarNavKeyAction {
  switch (key) {
    case 'ArrowDown':
      return current ? { kind: 'focus', dir: 'next' } : { kind: 'focus', dir: 'first' }
    case 'ArrowUp':
      return current ? { kind: 'focus', dir: 'prev' } : { kind: 'focus', dir: 'last' }
    case 'ArrowLeft':
      return current?.expandable && current.expanded && current.onToggle
        ? { kind: 'toggle' }
        : { kind: 'none' }
    case 'ArrowRight':
      if (current?.expandable && !current.expanded) {
        return current.onToggle ? { kind: 'toggle' } : { kind: 'zone' }
      }
      return { kind: 'zone' }
    case 'Enter':
    case ' ':
      return { kind: 'activate' }
    case 'Home':
      return { kind: 'focus', dir: 'first' }
    case 'End':
      return { kind: 'focus', dir: 'last' }
    default:
      return { kind: 'none' }
  }
}

export interface SidebarUserQuota {
  used: number
  total: number
  resetDate: string
}

export interface SidebarUserMenuConfig {
  user: {
    displayName: string
    username: string
  }
  quota?: SidebarUserQuota
  onProfile?: () => void
  onSettings: () => void
  onLogout: () => void | Promise<void>
}

interface LeftSidebarProps {
  isCollapsed: boolean
  links: SidebarItem[]
  userMenu?: SidebarUserMenuConfig | null
  /** Get props for each item (from unified sidebar navigation) */
  getItemProps?: (id: string) => {
    tabIndex: number
    'data-focused': boolean
    ref: (el: HTMLElement | null) => void
  }
  /** Currently focused item ID */
  focusedItemId?: string | null
  /** Whether this is a nested sidebar (child of expandable item) */
  isNested?: boolean
}

// Stagger animation for child items
const containerVariants: Variants = {
  hidden: { opacity: 0 },
  visible: {
    opacity: 1,
    transition: {
      staggerChildren: 0.025,
      delayChildren: 0.01,
    },
  },
  exit: {
    opacity: 0,
    transition: {
      staggerChildren: 0.015,
      staggerDirection: -1,
    },
  },
}

const itemVariants: Variants = {
  hidden: { opacity: 0, x: -8 },
  visible: {
    opacity: 1,
    x: 0,
    transition: { duration: 0.15, ease: 'easeOut' },
  },
  exit: {
    opacity: 0,
    x: -8,
    transition: { duration: 0.1, ease: 'easeIn' },
  },
}

/**
 * LeftSidebar - Vertical list of navigation buttons with icons
 *
 * Navigation is managed by the parent component (Chat.tsx) for unified
 * sidebar keyboard navigation. This component just renders the items.
 *
 * Styling matches agent items in the sidebar for consistency:
 * - py-[7px] px-2 text-[14px] rounded-md
 * - Icon: h-3.5 w-3.5
 *
 * Link variants:
 * - "default": Highlighted style (used for active/selected items)
 * - "ghost": Subtle style (used for inactive items)
 *
 * Expandable items:
 * - Show a chevron toggle on hover (replaces icon position)
 * - Children are rendered with animated expand/collapse
 * - Nested items have left indentation with vertical line
 *
 * Drag-and-drop:
 * - Expandable items can opt-in to sortable (flat) or sortableTree (hierarchical) DnD
 * - Uses @dnd-kit with DragOverlay portaled to document.body (no clipping)
 * - Two-phase drop animation: overlay fades out, ghost fades in
 */
export function LeftSidebar({ links, isCollapsed, userMenu, getItemProps, focusedItemId, isNested }: LeftSidebarProps) {
  // For nested sidebars, wrap in motion container for stagger effect
  const NavWrapper = isNested ? motion.nav : 'nav'
  const navProps = isNested ? {
    variants: containerVariants,
    initial: 'hidden',
    animate: 'visible',
    exit: 'exit',
  } : {}

  // Root fills the shell's sidebar flex column (AppShell hosts it under
  // ProjectTabSidebar) so the nav itself owns the scrolling. Scrolling no
  // longer keys off `userMenu` (POO-103 removed the bottom avatar menu
  // AppShell never passes — that dead condition froze the whole nav);
  // userMenu itself stays as an unused-prop contract.
  return (
    <div className={cn("flex flex-col select-none", !isNested && "py-1", !isNested && "flex-1 min-h-0")}>
      <NavWrapper
        className={cn(
          "grid gap-0.5",
          isNested ? "pl-5 pr-0 relative" : "px-2",
          !isNested && "flex-1 overflow-y-auto overflow-x-hidden min-h-0 content-start"
        )}
        role="navigation"
        aria-label={isNested ? "Sub navigation" : "Main navigation"}
        {...navProps}
      >
        {/* Vertical line for nested items - 4px left of chevron center */}
        {isNested && (
          <div
            className="absolute left-[13px] top-1 bottom-1 w-px bg-foreground/10"
            aria-hidden="true"
          />
        )}
        {links.map((item) => {
          // Handle separator items
          if (isSeparatorItem(item)) {
            return (
              <div key={item.id} className="py-1 px-2" aria-hidden="true">
                <div className="h-px bg-foreground/5" />
              </div>
            )
          }

          const link = item
          const itemProps = getItemProps?.(link.id)
          const isFocused = focusedItemId === link.id

          // Button element shared by both expandable and non-expandable items
          const buttonElement = (
            <SidebarButton
              link={link}
              itemProps={itemProps}
            />
          )

          // Determine which expanded content to render (sortable vs regular)
          const expandedContent = link.expandable && link.items && link.expanded
            ? renderExpandedContent(link, getItemProps, focusedItemId, isNested)
            : null

          // Wrap with context menu if configured, scoped to button only.
          // ContextMenuTrigger with asChild sets data-state="open" on the button
          // so only the clicked item highlights, not the entire section.
          const content = (
            <div className="group/section">
              {link.contextMenu ? (
                <ContextMenu modal={true}>
                  <ContextMenuTrigger asChild>
                    {buttonElement}
                  </ContextMenuTrigger>
                  <StyledContextMenuContent>
                    <ContextMenuProvider>
                      <SidebarMenu
                        type={link.contextMenu.type}
                        statusId={link.contextMenu.statusId}
                        labelId={link.contextMenu.labelId}
                        labelProtectedSource={link.contextMenu.labelProtectedSource}
                        onConfigureStatuses={link.contextMenu.onConfigureStatuses}
                        onMarkAllRead={link.contextMenu.onMarkAllRead}
                        onConfigureLabels={link.contextMenu.onConfigureLabels}
                        onAddLabel={link.contextMenu.onAddLabel}
                        onDeleteLabel={link.contextMenu.onDeleteLabel}
                        onAddSource={link.contextMenu.onAddSource}
                        onAddSkill={link.contextMenu.onAddSkill}
                        sourceType={link.contextMenu.sourceType}
                        onConfigureViews={link.contextMenu.onConfigureViews}
                        viewId={link.contextMenu.viewId}
                        onDeleteView={link.contextMenu.onDeleteView}
                      />
                    </ContextMenuProvider>
                  </StyledContextMenuContent>
                </ContextMenu>
              ) : (
                buttonElement
              )}
              {/* Expandable subitems — outside context menu scope so only the
                * clicked button gets data-state="open", not nested children */}
              {link.expandable && link.items && (
                <AnimatePresence initial={false}>
                  {link.expanded && (
                    <motion.div
                      initial={{ height: 0, opacity: 0, marginTop: 0, marginBottom: 0 }}
                      animate={{ height: 'auto', opacity: 1, marginTop: 2, marginBottom: isNested ? 4 : 8 }}
                      exit={{ height: 0, opacity: 0, marginTop: 0, marginBottom: 0 }}
                      transition={{ duration: 0.2, ease: 'easeInOut' }}
                      className="overflow-hidden"
                    >
                      {expandedContent}
                    </motion.div>
                  )}
                </AnimatePresence>
              )}
            </div>
          )

          // For nested items, wrap in motion.div for stagger animation
          return isNested ? (
            <motion.div key={link.id} variants={itemVariants}>
              {content}
            </motion.div>
          ) : (
            <React.Fragment key={link.id}>
              {content}
            </React.Fragment>
          )
        })}
      </NavWrapper>
      {!isNested && userMenu && (
        <SidebarUserMenu config={userMenu} />
      )}
    </div>
  )
}

function SidebarUserMenu({ config }: { config: SidebarUserMenuConfig }) {
  const { t } = useTranslation()
  const initials = (config.user.displayName || config.user.username || '?').trim().charAt(0).toUpperCase()
  const displayName = config.user.displayName || config.user.username

  return (
    <div className="mt-auto border-t border-border px-2 py-2 shrink-0">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            data-testid="sidebar-user-menu-trigger"
            type="button"
            className="group flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-sidebar-hover data-[state=open]:bg-sidebar-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {/* POO-452 B2 (D4): 紫色渐变头像跟主题强调色走（Q7-B 派生色） */}
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent text-accent-foreground text-xs font-semibold">
              {initials}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[14px] font-medium text-foreground">
                {displayName}
              </span>
            </span>
            <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
          </button>
        </DropdownMenuTrigger>
        <StyledDropdownMenuContent
          side="top"
          align="start"
          sideOffset={6}
          className="w-[204px] p-0 overflow-hidden"
        >
          <div className="border-b border-border px-3.5 py-2.5">
            <div className="truncate text-[14px] font-medium text-foreground">{displayName}</div>
            <div className="truncate text-[14px] text-muted-foreground">@{config.user.username}</div>
          </div>

          {config.quota && <SidebarQuotaSection quota={config.quota} />}

          <div className="p-1">
            <StyledDropdownMenuItem onSelect={config.onProfile} className="gap-2 px-2 py-1.5 text-[14px]">
              <User className="h-3.5 w-3.5" />
              <span>{t('sidebar.userMenu.profile')}</span>
            </StyledDropdownMenuItem>
            <StyledDropdownMenuItem
              data-testid="sidebar-user-menu-settings"
              onSelect={config.onSettings}
              className="gap-2 px-2 py-1.5 text-[14px]"
            >
              <Settings2 className="h-3.5 w-3.5" />
              <span>{t('sidebar.settings')}</span>
            </StyledDropdownMenuItem>
            <StyledDropdownMenuSeparator className="my-1" />
            <StyledDropdownMenuItem
              data-testid="sidebar-user-menu-logout"
              onSelect={() => {
                void config.onLogout()
              }}
              variant="destructive"
              className="gap-2 px-2 py-1.5 text-[14px]"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>{t('sidebar.userMenu.logout')}</span>
            </StyledDropdownMenuItem>
          </div>
        </StyledDropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

function SidebarQuotaSection({ quota }: { quota: SidebarUserQuota }) {
  const { t } = useTranslation()
  const usagePct = quota.total > 0 ? Math.min(100, Math.round((quota.used / quota.total) * 100)) : 0
  const isExhausted = quota.total > 0 && quota.used >= quota.total
  const isWarning = !isExhausted && usagePct >= 80
  const barClassName = isExhausted
    ? 'bg-destructive'
    : isWarning
      ? 'bg-info'
      : 'bg-accent'
  const statusClassName = isExhausted
    ? 'text-destructive'
    : isWarning
      ? 'text-info'
      : 'text-muted-foreground'

  return (
    <div className="border-b border-border px-3.5 py-2.5">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="flex items-center gap-1 text-[14px] text-muted-foreground">
          <BarChart3 className="h-3 w-3" />
          {t('sidebar.userMenu.monthlyUsage')}
        </span>
        <span className={cn('text-[14px] font-medium', statusClassName)}>
          {formatQuotaNumber(quota.used)} / {formatQuotaNumber(quota.total)}
        </span>
      </div>
      <div className="h-1 overflow-hidden rounded-full bg-foreground/[0.07]">
        <div
          className={cn('h-full rounded-full transition-all duration-300', barClassName)}
          style={{ width: `${usagePct}%` }}
        />
      </div>
      {isWarning && (
        // D3 复审小尾巴：配额警示是文字（2.08:1 不达标）→ text-info-text；
        // 图标显式保留裸 text-info。
        <div className="mt-1.5 flex items-center gap-1 text-[14px] text-info-text">
          <AlertTriangle className="h-2.5 w-2.5 text-info" />
          {t('sidebar.userMenu.quotaWarning', { percent: usagePct })}
        </div>
      )}
      {isExhausted && (
        <div className="mt-1.5 flex items-center gap-1 text-[14px] text-destructive">
          <AlertTriangle className="h-2.5 w-2.5" />
          {t('sidebar.userMenu.quotaExhausted', { resetDate: quota.resetDate })}
        </div>
      )}
      {!isExhausted && (
        <div className="mt-1.5 text-[14px] text-muted-foreground">
          {t('sidebar.userMenu.resetDate', { resetDate: quota.resetDate })}
        </div>
      )}
    </div>
  )
}

function formatQuotaNumber(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`
  return String(value)
}

// ============================================================
// Expanded Content Renderer
// Chooses between sortable, sortableTree, or regular nested sidebar
// ============================================================

function renderExpandedContent(
  link: LinkItem,
  getItemProps: LeftSidebarProps['getItemProps'],
  focusedItemId: string | null | undefined,
  isNested: boolean | undefined
): React.ReactNode {
  // Flat sortable (e.g., statuses): wrap items in SortableList
  if (link.sortable && link.items) {
    // Split at first separator: items before are sortable, items after are trailing (non-sortable)
    const separatorIndex = link.items.findIndex(isSeparatorItem)
    const sortableItems = separatorIndex >= 0 ? link.items.slice(0, separatorIndex) : link.items
    const trailingItems = separatorIndex >= 0
      ? link.items.slice(separatorIndex + 1).filter((item): item is LinkItem => !isSeparatorItem(item))
      : []

    return (
      <SortableStatusList
        items={sortableItems}
        onReorder={link.sortable.onReorder}
        getItemProps={getItemProps}
        focusedItemId={focusedItemId}
        trailingItems={trailingItems.length > 0 ? trailingItems : undefined}
      />
    )
  }

  // Default: regular nested sidebar (no DnD)
  return (
    <LeftSidebar
      isCollapsed={false}
      isNested={true}
      getItemProps={getItemProps}
      focusedItemId={focusedItemId}
      links={link.items!}
    />
  )
}

// ============================================================
// SortableStatusList — flat sortable wrapper for status items
// ============================================================

interface SortableStatusListProps {
  items: SidebarItem[]
  onReorder: (orderedIds: string[]) => void
  getItemProps: LeftSidebarProps['getItemProps']
  focusedItemId: string | null | undefined
  /** Non-sortable items rendered after the sortable list (e.g., Flagged, Archived) */
  trailingItems?: LinkItem[]
}

function SortableStatusList({ items, onReorder, getItemProps, focusedItemId, trailingItems }: SortableStatusListProps) {
  // Filter to LinkItems only (separators don't participate in DnD)
  const linkItems = items.filter((item): item is LinkItem => !isSeparatorItem(item))

  // Map to SortableItemData format (needs `id` field)
  const sortableItems: (LinkItem & SortableItemData)[] = linkItems.map(item => ({
    ...item,
    id: item.id,
  }))

  const handleReorder = React.useCallback((newItems: (LinkItem & SortableItemData)[]) => {
    // Extract the raw IDs (strip 'nav:state:' prefix) for the IPC call
    const orderedIds = newItems.map(item => {
      // Strip navigation prefix to get the actual status/label ID
      const parts = item.id.split(':')
      return parts[parts.length - 1]
    })
    onReorder(orderedIds)
  }, [onReorder])

  return (
    <div className="flex flex-col select-none">
      <div className="pl-5 pr-0 relative">
        {/* Vertical line for nested items */}
        <div
          className="absolute left-[13px] top-1 bottom-1 w-px bg-foreground/10"
          aria-hidden="true"
        />
        <SortableList
          items={sortableItems}
          onReorder={handleReorder}
          className="grid gap-0.5"
          renderItem={(item) => (
            <div className="group/section">
              {item.contextMenu ? (
                <ContextMenu modal={true}>
                  <ContextMenuTrigger asChild>
                    <SidebarButton
                      link={item}
                      itemProps={getItemProps?.(item.id)}
                    />
                  </ContextMenuTrigger>
                  <StyledContextMenuContent>
                    <ContextMenuProvider>
                      <SidebarMenu
                        type={item.contextMenu.type}
                        statusId={item.contextMenu.statusId}
                        labelId={item.contextMenu.labelId}
                        labelProtectedSource={item.contextMenu.labelProtectedSource}
                        onConfigureStatuses={item.contextMenu.onConfigureStatuses}
                        onMarkAllRead={item.contextMenu.onMarkAllRead}
                        onConfigureLabels={item.contextMenu.onConfigureLabels}
                        onAddLabel={item.contextMenu.onAddLabel}
                        onDeleteLabel={item.contextMenu.onDeleteLabel}
                        onAddSource={item.contextMenu.onAddSource}
                        onAddSkill={item.contextMenu.onAddSkill}
                        sourceType={item.contextMenu.sourceType}
                        onConfigureViews={item.contextMenu.onConfigureViews}
                        viewId={item.contextMenu.viewId}
                        onDeleteView={item.contextMenu.onDeleteView}
                      />
                    </ContextMenuProvider>
                  </StyledContextMenuContent>
                </ContextMenu>
              ) : (
                <SidebarButton
                  link={item}
                  itemProps={getItemProps?.(item.id)}
                />
              )}
            </div>
          )}
          renderOverlay={(item) => (
            <SidebarButton
              link={item}
              isOverlay={true}
            />
          )}
        />
        {/* Non-sortable trailing items (e.g., Flagged, Archived) */}
        {trailingItems && trailingItems.length > 0 && (
          <>
            <div className="my-1 ml-2" aria-hidden="true">
              <div className="h-px bg-foreground/5" />
            </div>
            <div className="grid gap-0.5">
              {trailingItems.map(item => (
                <div key={item.id} className="group/section">
                  <SidebarButton
                    link={item}
                    itemProps={getItemProps?.(item.id)}
                  />
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

// ============================================================
// SidebarButton - Extracted button component for reuse in sortable contexts
// ============================================================

interface SidebarButtonProps {
  link: LinkItem
  itemProps?: {
    tabIndex: number
    'data-focused': boolean
    ref: (el: HTMLElement | null) => void
  }
  /** True when rendering inside the DragOverlay (floating clone) */
  isOverlay?: boolean
}

// forwardRef is required so Radix's ContextMenuTrigger (asChild) can attach its ref
// and pass props like data-state="open" directly onto this button element.
const SidebarButton = React.forwardRef<HTMLButtonElement, SidebarButtonProps & React.ButtonHTMLAttributes<HTMLButtonElement>>(
  ({ link, itemProps, isOverlay, className: extraClassName, ...radixProps }, forwardedRef) => {
    return (
      <button
        {...(isOverlay ? {} : (() => {
          // Separate ref from itemProps so we can merge it with forwardedRef
          const { ref: _itemRef, ...rest } = itemProps || { ref: undefined }
          return rest
        })())}
        // Spread Radix props (data-state, onContextMenu, onPointerDown, etc.)
        {...radixProps}
        ref={(el) => {
          // Merge forwarded ref (from Radix) and itemProps ref (for keyboard nav)
          if (typeof forwardedRef === 'function') forwardedRef(el)
          else if (forwardedRef) forwardedRef.current = el
          if (!isOverlay && itemProps?.ref) itemProps.ref(el)
        }}
        onClick={isOverlay ? undefined : link.onClick}
        data-tutorial={link.dataTutorial}
        className={cn(
          "group flex w-full items-center gap-2 rounded-md text-[14px] select-none outline-none",
          "focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
          // Compact mode: 4px less total height (py-[3px] vs py-[5px])
          link.compact ? "py-[3px]" : "py-[5px]",
          "px-2",
          link.variant === "default"
            // POO-105：材质作用域内选中导航项取强调色 9% 背景（Spec §13.14）。
            ? "bg-foreground/[0.07] client-material-selected"
            // Highlight on hover, context menu open (data-state), or EditPopover active (data-edit-active)
            : "hover:bg-sidebar-hover data-[state=open]:bg-sidebar-hover data-[edit-active=true]:bg-sidebar-hover",
          extraClassName,
        )}
      >
        {/* Icon container with hover toggle for expandable items */}
        <span className="relative h-3.5 w-3.5 shrink-0 flex items-center justify-center">
          {link.expandable && !isOverlay ? (
            <>
              {/* Main icon - hidden on hover */}
              <span className="absolute inset-0 flex items-center justify-center group-hover:opacity-0 transition-opacity duration-150">
                {renderIcon(link)}
              </span>
              {/* Toggle chevron - shown on hover. data-no-dnd prevents drag activation on click. */}
              <span
                className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity duration-150 cursor-pointer"
                data-no-dnd="true"
                data-touch-reveal="true"
                onClick={(e) => {
                  e.stopPropagation()
                  link.onToggle?.()
                }}
              >
                <ChevronRight
                  className={cn(
                    "h-3.5 w-3.5 text-muted-foreground transition-transform duration-200",
                    link.expanded && "rotate-90"
                  )}
                />
              </span>
            </>
          ) : (
            renderIcon(link)
          )}
        </span>
        {link.title}
        {/* After-title element: type indicator icon, right-aligned before count badge, revealed on hover */}
        {link.afterTitle && (
          <span data-touch-reveal="true" className="ml-auto opacity-0 group-hover/section:opacity-100 group-data-[state=open]:opacity-100 group-data-[edit-active=true]:opacity-100 transition-opacity">
            {link.afterTitle}
          </span>
        )}
        {/* Label Badge: Shows count or status on the right, revealed on section hover */}
        {link.label && (
          <span data-touch-reveal="true" className={cn(link.afterTitle ? 'ml-0' : 'ml-auto', 'text-xs text-foreground/30 opacity-0 group-hover/section:opacity-100 group-data-[state=open]:opacity-100 group-data-[edit-active=true]:opacity-100 transition-opacity')}>
            {link.label}
          </span>
        )}
      </button>
    )
  }
)

/**
 * Helper to render icon - either component (function/forwardRef) or React element.
 * Colors are always applied via inline style (resolved CSS color strings from EntityColor).
 */
function renderIcon(link: LinkItem) {
  const isComponent = typeof link.icon === 'function' ||
    (typeof link.icon === 'object' && link.icon !== null && 'render' in link.icon)
  // Default color for items without explicit iconColor (foreground at 60% opacity)
  const defaultColor = 'color-mix(in oklch, var(--foreground) 60%, transparent)'

  // Lucide components are always colorable; ReactNode icons check iconColorable
  // Default to true for backwards compatibility (most icons are colorable)
  const applyColor = link.iconColorable !== false
  const colorStyle = applyColor ? { color: link.iconColor || defaultColor } : undefined

  if (isComponent) {
    const Icon = link.icon as React.ComponentType<{ className?: string; style?: React.CSSProperties }>
    return (
      <Icon
        className="h-3.5 w-3.5 shrink-0"
        style={colorStyle}
      />
    )
  }
  // Already a React element or primitive ReactNode
  // Clone with bare={true} to remove EntityIcon container, wrapper provides sizing
  // Only pass bare to components that accept it (have acceptsBare marker) to avoid
  // forwarding unknown props to DOM elements (e.g., Lucide icons → SVG)
  const iconElement = link.icon as React.ReactNode
  const bareIcon = React.isValidElement(iconElement)
    ? (typeof iconElement.type === 'function' && (iconElement.type as { acceptsBare?: boolean }).acceptsBare)
      ? React.cloneElement(iconElement as React.ReactElement<{ bare?: boolean }>, { bare: true })
      : iconElement
    : iconElement
  return (
    <span
      className="h-3.5 w-3.5 shrink-0 flex items-center justify-center [&>svg]:w-full [&>svg]:h-full"
      style={colorStyle}
    >
      {bareIcon}
    </span>
  )
}
