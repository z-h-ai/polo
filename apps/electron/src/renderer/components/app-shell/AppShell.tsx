import type { ProjectFileEditPolicy } from "@polo-ai/shared/protocol"
import * as React from "react"
import { useTranslation, Trans } from "react-i18next"
import { useRef, useState, useEffect, useCallback, useMemo, useSyncExternalStore } from "react"
import { useAtomValue, useStore } from "jotai"
import { motion, AnimatePresence, useReducedMotion } from "motion/react"
import { useConfirmDialog } from "@/components/ui/confirm-dialog"
import {
  Archive,
  ChevronRight,
  ChevronDown,
  MoreHorizontal,
  RotateCw,
  Flag,
  ListFilter,
  Tag,
  Check,
  X,
  Search,
  Plus,
  Trash2,
  DatabaseZap,
  Zap,
  Inbox,
  Globe,
  FolderOpen,
  Calendar,
  Layers,
  ListTodo,
  Clock,
  Radio,
  Bot,
  Info,
  MailOpen,
  Settings2,
  NotebookPen,
  CalendarClock,
} from "lucide-react"
// SessionStatusIcons no longer used - icons come from dynamic sessionStatuses
import { SourceAvatar } from "@/components/ui/source-avatar"
import { SquarePenRounded } from "../icons/SquarePenRounded"
import { PanelLeftRounded } from "../icons/PanelLeftRounded"
import { McpIcon } from "../icons/McpIcon"
import { cn } from "@/lib/utils"
import { isMac, isWebUI } from "@/lib/platform"
import { Button } from "@/components/ui/button"
import { HeaderIconButton } from "@/components/ui/HeaderIconButton"
import { PanelHeaderCenterButton } from "@/components/ui/PanelHeaderCenterButton"
import { Separator } from "@/components/ui/separator"
import { Tooltip, TooltipTrigger, TooltipContent } from "@polo-ai/ui"
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuSub,
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
  StyledDropdownMenuSeparator,
  StyledDropdownMenuSubTrigger,
  StyledDropdownMenuSubContent,
} from "@/components/ui/styled-dropdown"
import {
  ContextMenu,
  ContextMenuTrigger,
  StyledContextMenuContent,
} from "@/components/ui/styled-context-menu"
import { ContextMenuProvider } from "@/components/ui/menu-context"
import { SidebarMenu } from "./SidebarMenu"
import { ScrollArea } from "@/components/ui/scroll-area"
import { FadingText } from "@/components/ui/fading-text"
import {
  Collapsible,
  CollapsibleTrigger,
  AnimatedCollapsibleContent,
  springTransition as collapsibleSpring,
} from "@/components/ui/collapsible"
import { SessionList, type ChatGroupingMode } from "./SessionList"
import { MainContentPanel } from "./MainContentPanel"
import { PanelStackContainer } from "./PanelStackContainer"
import { CompactSessionListFilter } from "./CompactSessionListFilter"
import type { ChatDisplayHandle } from "./ChatDisplay"
import { LeftSidebar, type SidebarItem as SidebarEntry } from "./LeftSidebar"
import { useSession } from "@/hooks/useSession"
import { ensureSessionMessagesLoadedAtom } from "@/atoms/sessions"
import { AppShellProvider, type AppShellContextType } from "@/context/AppShellContext"
import { EscapeInterruptProvider, useEscapeInterrupt } from "@/context/EscapeInterruptContext"
import { useTheme } from "@/context/ThemeContext"
import { getResizeGradientStyle } from "@/hooks/useResizeGradient"
import { useAction, useActionLabel } from "@/actions"
import { useFocusZone } from "@/hooks/keyboard"
import { useFocusContext, adjacentZone } from "@/context/FocusContext"
import { useTabShell } from "@/context/TabShellContext"
import { useOptionalClientPage } from "@/context/ClientPageContext"
import { getSessionTitle } from "@/utils/session"
import { useSetAtom } from "jotai"
import type { Session, Workspace, FileAttachment, PermissionRequest, LoadedSource, LoadedSkill, PermissionMode, SourceFilter, AutomationFilter } from "../../../shared/types"
import { sessionMetaMapAtom, sendToWorkspaceAtom, type SessionMeta } from "@/atoms/sessions"
import { workspacePermissionDefaultsRefresherAtom } from "@/atoms/app-settings"
import { getActiveProjectRaw, publishProjectUpdated, subscribeActiveProject } from "@/components/projects/projects-bus"
import { activateTabAtom, committedSpaceKindAtom } from "@/atoms/tab-browser"
import { invalidateProjectCapabilities } from '@/components/project-context/useProjectAssets'
import { ProjectTabSidebar, projectTabSidebarItems, projectTabViewerRole, isProjectTabLayout } from "./ProjectTabSidebar"
import { useCollaborationRoster } from "@/components/project-context/useCollaborationRoster"
import { ProjectSkillsListPanel } from "@/components/project-skills/ProjectSkillsListPanel"
import { ProjectSkillDetailPage } from "@/components/project-skills/ProjectSkillDetailPage"
import { ProjectSkillHistoryDrawer } from "@/components/project-skills/ProjectSkillHistoryDrawer"
import { ProjectSkillReviewPanel } from "@/components/project-skills/ProjectSkillReviewPanel"
import { ProjectSkillsEmptyState } from "@/components/project-skills/ProjectSkillsEmptyState"
import {
  activateProjectSkillsNav,
  countEnabledProjectSkills,
  extractProjectSkillErrorCode,
  getProjectSkillErrorMessage,
  reducePendingUsedSkillSelect,
  resolveProjectSkillEnabled,
  resolveProjectSkillsNavigatorCloseAction,
  resolveProjectSkillsNavigatorState,
  resolveProjectSkillsOverlayState,
  resolveProjectSkillsEscapeTarget,
  resolveProjectSkillsReviewBack,
  resolveProjectSkillsSelection,
  resolveUsedSkillSelectDecision,
  selectEnterpriseSpaceSkills,
  selectSystemSkillRow,
  subscribeOpenProjectSkillDetail,
  subscribeOpenProjectSkillsView,
  subscribeGuidedCreateInChat,
  subscribeOpenUsedSkill,
  subscribeProjectSkillSaved,
  upsertProjectSkill,
  upsertProjectSkillEnablement,
  USED_SKILL_SELECT_TIMEOUT_MS,
  type PendingUsedSkillSelect,
} from "@/components/project-skills/project-skills-utils"
import { ProjectPromptsPage, ProjectPromptDetailPage, ProjectPromptEditorDialog } from "@/components/project-prompts/ProjectPromptsPage"
import { ProjectPromptsEmptyState } from "@/components/project-prompts/ProjectPromptsEmptyState"
import { ProjectPromptReviewPanel } from "@/components/project-prompts/ProjectPromptReviewPanel"
// POO-497 PA-UI: 项目里的自动任务 — the left-rail group + list/detail/editor
// (the view rides the skills/prompts overlay pattern).
import { ProjectAutomationsPage, type ProjectAutomationsFilter } from "@/components/project-automations/ProjectAutomationsPage"
import { ProjectAutomationDetailPage } from "@/components/project-automations/ProjectAutomationDetailPage"
import { ProjectAutomationEditorDialog } from "@/components/project-automations/ProjectAutomationEditorDialog"
import { describeNextRun } from "@/components/project-automations/project-automations-format"
import { useProjectAutomations, projectAutomationFailureMessage } from "@/hooks/useProjectAutomations"
import type { ProjectAutomationRunRecord, ProjectAutomationWithRecords, UpdateProjectAutomationInput } from "@polo-ai/shared/admin/project-automations-contract"
import { useProjectPrompts, refreshProjectPrompts, usePromptsViewClosedWhileSkillsViewOpen } from "@/atoms/projectPrompts"
import {
  extractPpromptErrorCode,
  getPpromptErrorMessage,
  isProjectPromptsDirectoryReady,
  resolveProjectPromptsEscapeTarget,
  resolveProjectPromptsSelection,
  subscribeOpenProjectPromptsView,
} from "@/components/project-prompts/project-prompts-utils"
import type { CreateProjectPromptInput, ProjectPrompt } from "@polo-ai/shared/protocol"
import { PROJECT_PROMPT_COUNT_SOFT_LIMIT } from "@polo-ai/shared/protocol"
// POO-403 U4: the guided-create prefill mentions the bundled system skill by
// slug. Renderer imports of skills state go through the LEAF subpath — the
// barrel reaches the koffi native plugin and breaks the Vite build (see
// project-skills-utils.ts + the eslint no-restricted-imports guard).
import { SYSTEM_SKILL_CREATOR_SLUG } from "@polo-ai/shared/skills/types"
import type { ProjectSkill, ProjectSkillEnablement, ProjectSkillLocalState } from "@polo-ai/shared/protocol"
import { workbenchSidebarVisibleAtom } from "@/atoms/workbench-view"
import { sourcesAtom } from "@/atoms/sources"
import { skillsAtom } from "@/atoms/skills"
import { reportTargetProjectionFailure } from '@/lib/target-projection'
import {
  creatorSkillSafetyCheckStatesAtom,
  creatorSkillSafetyIdentityKey,
} from "@/atoms/creator-skill-safety"
import { panelStackAtom, panelCountAtom, focusedPanelIdAtom, focusedSessionIdAtom, focusNextPanelAtom, focusPrevPanelAtom, parseSessionIdFromRoute } from "@/atoms/panel-stack"
import { getStatusLabel, type SessionStatusId, type SessionStatus, statusConfigsToSessionStatuses } from "@/config/session-status-config"
import { useStatuses } from "@/hooks/useStatuses"
import { useLabels } from "@/hooks/useLabels"
import { useViews } from "@/hooks/useViews"
import { useContainerWidth } from "@/hooks/useContainerWidth"
import { LabelIcon, LabelValueTypeIcon } from "@/components/ui/label-icon"
import { filterSessionStatuses as filterLabelMenuStates } from "@/components/ui/label-menu"
import { createLabelMenuItems, filterItems as filterLabelMenuItems, type LabelMenuItem } from "@/components/ui/label-menu-utils"
import { buildLabelTree, getDescendantIds, getLabelDisplayName, flattenLabels, extractLabelId, findLabelById, sortLabelsForDisplay } from "@polo-ai/shared/labels"
import type { LabelConfig, LabelTreeNode } from "@polo-ai/shared/labels"
import { resolveEntityColor } from "@polo-ai/shared/colors"
import { DEFAULT_PERMISSION_MODE, DEFAULT_CYCLABLE_PERMISSION_MODES } from "@polo-ai/shared/agent/modes"
import * as storage from "@/lib/local-storage"
import { toast } from "sonner"
import { navigate, routes, TAB_REACTIVATED_EVENT } from "@/lib/navigate"
import { requestNewMainWindow } from "@/lib/new-window-request"
import { useAssistantViewActions } from '@/hooks/useAssistantViewActions'
import { useDefaultProjectEntry } from '@/hooks/useDefaultProjectEntry'
import { useProjectTabSidebarCollapse } from '@/hooks/useProjectTabSidebarCollapse'
import {
  useNavigation,
  useNavigationState,
  isSessionsNavigation,
  isSourcesNavigation,
  isSettingsNavigation,
  isSkillsNavigation,
  isAutomationsNavigation,
  type NavigationState,
} from "@/contexts/NavigationContext"
import type { SettingsSubpage } from "../../../shared/types"
import { ASSISTANT_SETTINGS_DEFAULT_SUBPAGE, getSettingsPageScope } from "../../../shared/settings-registry"
import { SourcesListPanel } from "./SourcesListPanel"
import { SkillsListPanel } from "./SkillsListPanel"
import { AutomationsListPanel } from "../automations/AutomationsListPanel"
import { APP_EVENTS, AGENT_EVENTS, type AutomationFilterKind, AUTOMATION_TYPE_TO_FILTER_KIND } from "../automations/types"
import { useAutomations } from "@/hooks/useAutomations"
import { useCreatorSkillSafetyMonitor } from "@/hooks/useCreatorSkillSafetyMonitor"
import { deleteWorkspaceSkillWithModifiedConfirmation } from "@/lib/creator-skill-delete"
import { creatorSkillErrorDiagnostic, translateCreatorSkillError } from "@/lib/creator-skill-errors"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog"
import { PanelHeader } from "./PanelHeader"
import { FabNewChat } from "./FabNewChat"
import { SendToWorkspaceDialog } from "./SendToWorkspaceDialog"
import { RightSidebarPane, useRightPaneReturnVisibility } from "./RightSidebarPane"
import { rightPaneProjectOverlaySuspendAtom } from "@/atoms/right-pane-suspension"
import { rightPaneLayoutKey } from "@/atoms/canvas-pane"
import { useBrowserAreaSync } from "@/hooks/use-browser-area-sync"
import { useBrowserAreaNarrowLayout } from "@/hooks/use-browser-area-narrow-layout"
import { useBrowserPaneEvents } from "@/hooks/use-browser-pane-events"
import {
  agentControlOperating,
  browserAreaMirrorsAtom,
  resolveSessionArea,
} from "@/atoms/browser-area"
import { useFilePreviewAreaHandoff } from "@/hooks/use-file-preview-area-handoff"
import { BrowserAreaEntry } from "@/components/browser/BrowserAreaEntry"
// POO-398 规则 04/06: space-derived form (the SMALL_DESKTOP_THRESHOLD
// one-size-fits-all and the auto-hide are gone).
import {
  COMPACT_SHELL_WIDTH,
  isRightPanePressureBand,
  MIN_CHAT_WIDTH,
  resolveLeftColumnDragMaxWidth,
  resolveRightPaneMinChatWidth,
  resolveRightPaneYieldEpisode,
  resolveSessionListRestoreMaxWidth,
  resolveSessionListSpace,
  RIGHT_PANE_MIN_WIDTH,
  SMALL_DESKTOP_MIN_CHAT_WIDTH,
} from "./right-pane-layout"
import {
  type SessionListLayoutMode,
  SESSION_LIST_COLLAPSE_THRESHOLD,
  SESSION_LIST_MIN_WIDTH,
  SESSION_LIST_MAX_WIDTH,
  SESSION_LIST_HOVER_OPEN_DELAY_MS,
  SESSION_LIST_HOVER_CLOSE_DELAY_MS,
  SESSION_LIST_OVERLAY_LAYER_ID,
  readInitialSessionListLayoutMode,
  isSessionListOverlayActive,
  clampSessionListWidth,
  resolveNavigatorToggleAction,
  resolveSessionListDrag,
  resolveSessionListDragEnd,
} from "./session-list-layout"
import { MessagingDialogHost } from "@/components/messaging/MessagingDialogHost"
import { EditPopover, getEditConfig, type EditContextKey } from "@/components/ui/EditPopover"
import SettingsNavigator from "@/pages/settings/SettingsNavigator"
import {
  PANEL_GAP,
  PANEL_EDGE_INSET,
  PANEL_SASH_HALF_HIT_WIDTH,
  PANEL_SASH_HIT_WIDTH,
  PANEL_SASH_LINE_WIDTH,
  PANEL_STACK_VERTICAL_OVERFLOW,
  RADIUS_EDGE,
  RADIUS_INNER,
} from "./panel-constants"
import { hasOpenOverlay, hasOpenOverlayExcluding } from "@/lib/overlay-detection"

export {
  SESSION_LIST_COLLAPSE_THRESHOLD,
  SESSION_LIST_MIN_WIDTH,
  SESSION_LIST_MAX_WIDTH,
}
import { clearSourceIconCaches } from "@/lib/icon-cache"
import { dispatchFocusInputEvent } from "./input/focus-input-events"

/**
 * AppShellProps - Minimal props interface for AppShell component
 *
 * Data and callbacks come via contextValue (AppShellContextType).
 * Only UI-specific state is passed as separate props.
 *
 * Adding new features:
 * 1. Add to AppShellContextType in context/AppShellContext.tsx
 * 2. Update App.tsx to include in contextValue
 * 3. Use via useAppShellContext() hook in child components
 */
interface AppShellProps {
  /** All data and callbacks - passed directly to AppShellProvider */
  contextValue: AppShellContextType
  /** UI-specific props */
  defaultLayout?: number[]
  defaultCollapsed?: boolean
  menuNewChatTrigger?: number
  /** Focused mode - hides sidebars, shows only the chat content */
  isFocusedMode?: boolean
}

/** Filter mode for tri-state filtering: include shows only matching, exclude hides matching */
type FilterMode = 'include' | 'exclude'

const altClickTooltipLabel = isMac ? '⌥ click to exclude' : 'Alt click to exclude'

/**
 * POO-326 U2: zoom shortcuts are owned by the renderer action registry, but
 * not on every surface — macOS keeps its native menu-bar roles as the only
 * responder (plan probe fallback: the renderer handlers stand down on macOS),
 * and WebUI leaves zoom to the browser itself. Focus inside embedded webview
 * pages (app tabs, payment, admin consoles, canvas) never reaches the
 * window-level registry either, and the main-process webview key forwarding
 * deliberately carries no zoom combos — those pages keep today's behavior.
 */
const canHandleZoomShortcuts = !isWebUI && !isMac

/** Wraps children in a Tooltip that shows instantly on hover — only rendered when `show` is true. */
function AltExcludeTooltip({ show, children }: { show: boolean; children: React.ReactNode }) {
  if (!show) return children
  return (
    <Tooltip delayDuration={0}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="right" className="text-xs">{altClickTooltipLabel}</TooltipContent>
    </Tooltip>
  )
}

/**
 * FilterModeBadge - Display-only badge showing the current filter mode.
 * Shows a checkmark for 'include' and an X for 'exclude'. Used as a visual
 * indicator inside DropdownMenuSubTrigger rows (the actual mode switching
 * happens via the sub-menu content, not this badge).
 */
function FilterModeBadge({ mode }: { mode: FilterMode }) {
  return (
    <span
      className={cn(
        "flex items-center justify-center h-5 w-5 rounded -mr-1",
        mode === 'include'
          ? "bg-background text-foreground shadow-minimal"
          : "bg-destructive/10 text-destructive shadow-tinted",
      )}
      style={mode === 'exclude' ? { '--shadow-color': 'var(--destructive-rgb)' } as React.CSSProperties : undefined}
    >
      {mode === 'include' ? <Check className="!h-2.5 !w-2.5" /> : <X className="!h-2.5 !w-2.5" />}
    </span>
  )
}

/**
 * FilterModeSubMenuItems - Shared sub-menu content for switching filter mode.
 * Renders Include / Exclude / Remove options using StyledDropdownMenuItem for
 * consistent styling. Used inside StyledDropdownMenuSubContent by both leaf
 * and group label items when they have an active filter mode.
 */
function FilterModeSubMenuItems({
  mode,
  onChangeMode,
  onRemove,
}: {
  mode: FilterMode
  onChangeMode: (mode: FilterMode) => void
  onRemove: () => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <StyledDropdownMenuItem
        onClick={(e) => { e.preventDefault(); onChangeMode('include') }}
        className={cn(mode === 'include' && "bg-foreground/[0.03]")}
      >
        <Check className="h-3.5 w-3.5 shrink-0" />
        <span className="flex-1">{t("filter.include")}</span>
      </StyledDropdownMenuItem>
      <StyledDropdownMenuItem
        onClick={(e) => { e.preventDefault(); onChangeMode('exclude') }}
        className={cn(mode === 'exclude' && "bg-foreground/[0.03]")}
      >
        <X className="h-3.5 w-3.5 shrink-0" />
        <span className="flex-1">{t("filter.exclude")}</span>
      </StyledDropdownMenuItem>
      <StyledDropdownMenuSeparator />
      <StyledDropdownMenuItem
        onClick={(e) => { e.preventDefault(); onRemove() }}
      >
        <Trash2 className="h-3.5 w-3.5 shrink-0" />
        <span className="flex-1">{t("common.clear")}</span>
      </StyledDropdownMenuItem>
    </>
  )
}

/**
 * FilterMenuRow - Consistent layout for filter menu items.
 * Enforces: [icon 14px box] [label flex] [accessory 12px box]
 */
function FilterMenuRow({
  icon,
  label,
  accessory,
  iconClassName,
  iconStyle,
  noIconContainer,
}: {
  icon: React.ReactNode
  label: React.ReactNode
  accessory?: React.ReactNode
  /** Additional classes for icon container (e.g., for status icon scaling) */
  iconClassName?: string
  /** Style for icon container (e.g., for status icon color) */
  iconStyle?: React.CSSProperties
  /** When true, skip the icon container (for icons that have their own container) */
  noIconContainer?: boolean
}) {
  return (
    <>
      {noIconContainer ? (
        // Wrapper for color inheritance. Clone icon to add bare prop (removes EntityIcon container).
        <span style={iconStyle}>
          {React.isValidElement(icon) ? React.cloneElement(icon as React.ReactElement<{ bare?: boolean }>, { bare: true }) : icon}
        </span>
      ) : (
        <span
          className={cn("h-3.5 w-3.5 flex items-center justify-center shrink-0", iconClassName)}
          style={iconStyle}
        >
          {icon}
        </span>
      )}
      <span className="flex-1">{label}</span>
      <span className="shrink-0">{accessory}</span>
    </>
  )
}

/**
 * FilterLabelItems - Recursive component for rendering label tree in the filter dropdown.
 *
 * Rendering rules by label state:
 * - **Inactive leaf**: StyledDropdownMenuItem — click to add as 'include'
 * - **Active leaf**: DropdownMenuSub — SubTrigger shows label + mode badge, SubContent
 *   has Include/Exclude/Remove options (uses Radix's built-in safe-triangle hover)
 * - **Group (with children)**: Always a DropdownMenuSub. When active, SubContent shows
 *   mode options first, then separator, then children. When inactive, shows a self-toggle
 *   item, then separator, then children.
 * - **Pinned labels**: Shown with a check mark, non-interactive (no toggle/sub-menu).
 */
function FilterLabelItems({
  labels,
  labelFilter,
  setLabelFilter,
  pinnedLabelId,
  altHeld,
}: {
  labels: LabelConfig[]
  labelFilter: Map<string, FilterMode>
  setLabelFilter: (updater: Map<string, FilterMode> | ((prev: Map<string, FilterMode>) => Map<string, FilterMode>)) => void
  /** Label ID pinned by the current route (non-removable, shown as checked+disabled) */
  pinnedLabelId?: string | null
  altHeld?: boolean
}) {
  /** Toggle a label filter: if active → remove, if inactive → add as 'include' (or 'exclude' with Alt) */
  const toggleLabel = (id: string, altKey = false) => {
    setLabelFilter(prev => {
      const next = new Map(prev)
      if (next.has(id)) next.delete(id)
      else next.set(id, altKey ? 'exclude' : 'include')
      return next
    })
  }

  /** Build callbacks for changing/removing a label's filter mode */
  const makeModeCallbacks = (id: string) => ({
    onChangeMode: (newMode: FilterMode) => setLabelFilter(prev => {
      const next = new Map(prev)
      next.set(id, newMode)
      return next
    }),
    onRemove: () => setLabelFilter(prev => {
      const next = new Map(prev)
      next.delete(id)
      return next
    }),
  })

  return (
    <>
      {labels.map(label => {
        const hasChildren = label.children && label.children.length > 0
        const isPinned = label.id === pinnedLabelId
        const mode = labelFilter.get(label.id)
        const isActive = !!mode && !isPinned

        // --- Group labels (have children) → always DropdownMenuSub ---
        if (hasChildren) {
          // Check if any child has an active filter (to show indicator on parent)
          const hasActiveChild = label.children!.some(child => {
            const childMode = labelFilter.get(child.id)
            return !!childMode && child.id !== pinnedLabelId
          })
          const showIndicator = isActive || hasActiveChild || isPinned

          return (
            <DropdownMenuSub key={label.id}>
              <StyledDropdownMenuSubTrigger>
                <FilterMenuRow
                  icon={<LabelIcon label={label} size="lg" hasChildren />}
                  label={label.name}
                  accessory={
                    showIndicator ? <Check className="h-3 w-3 text-muted-foreground" /> : undefined
                  }
                />
              </StyledDropdownMenuSubTrigger>
              <StyledDropdownMenuSubContent minWidth="min-w-[160px]">
                {isActive ? (
                  // Active group: group title as nested sub-trigger for mode options, then children
                  <>
                    <DropdownMenuSub>
                      {/* Click the group title to clear, hover to open mode submenu */}
                      <StyledDropdownMenuSubTrigger onClick={(e) => { e.preventDefault(); toggleLabel(label.id, e.altKey) }}>
                        <FilterMenuRow
                          icon={<LabelIcon label={label} size="lg" hasChildren />}
                          label={label.name}
                          accessory={<FilterModeBadge mode={mode} />}
                        />
                      </StyledDropdownMenuSubTrigger>
                      <StyledDropdownMenuSubContent minWidth="min-w-[140px]">
                        <FilterModeSubMenuItems mode={mode} {...makeModeCallbacks(label.id)} />
                      </StyledDropdownMenuSubContent>
                    </DropdownMenuSub>
                    <StyledDropdownMenuSeparator />
                    <FilterLabelItems
                      labels={label.children!}
                      labelFilter={labelFilter}
                      setLabelFilter={setLabelFilter}
                      pinnedLabelId={pinnedLabelId}
                      altHeld={altHeld}
                    />
                  </>
                ) : (
                  // Inactive group: self-toggle item, then children
                  <>
                    <AltExcludeTooltip show={!!altHeld && !isPinned}>
                      <StyledDropdownMenuItem
                        disabled={isPinned}
                        onClick={(e) => {
                          if (isPinned) return
                          e.preventDefault()
                          toggleLabel(label.id, e.altKey)
                        }}
                      >
                        <FilterMenuRow
                          icon={<LabelIcon label={label} size="lg" hasChildren />}
                          label={label.name}
                          accessory={isPinned ? <Check className="h-3 w-3 text-muted-foreground" /> : undefined}
                        />
                      </StyledDropdownMenuItem>
                    </AltExcludeTooltip>
                    <StyledDropdownMenuSeparator />
                    <FilterLabelItems
                      labels={label.children!}
                      labelFilter={labelFilter}
                      setLabelFilter={setLabelFilter}
                      pinnedLabelId={pinnedLabelId}
                      altHeld={altHeld}
                    />
                  </>
                )}
              </StyledDropdownMenuSubContent>
            </DropdownMenuSub>
          )
        }

        // --- Active leaf label → DropdownMenuSub with mode options ---
        if (isActive) {
          return (
            <DropdownMenuSub key={label.id}>
              {/* Click the item itself to clear, hover to open mode submenu */}
              <StyledDropdownMenuSubTrigger onClick={(e) => { e.preventDefault(); toggleLabel(label.id, e.altKey) }}>
                <FilterMenuRow
                  icon={<LabelIcon label={label} size="lg" />}
                  label={label.name}
                  accessory={<FilterModeBadge mode={mode} />}
                />
              </StyledDropdownMenuSubTrigger>
              <StyledDropdownMenuSubContent minWidth="min-w-[140px]">
                <FilterModeSubMenuItems mode={mode} {...makeModeCallbacks(label.id)} />
              </StyledDropdownMenuSubContent>
            </DropdownMenuSub>
          )
        }

        // --- Inactive / pinned leaf label → simple toggleable item ---
        return (
          <AltExcludeTooltip key={label.id} show={!!altHeld && !isPinned}>
            <StyledDropdownMenuItem
              disabled={isPinned}
              onClick={(e) => {
                if (isPinned) return
                e.preventDefault()
                toggleLabel(label.id, e.altKey)
              }}
            >
              <FilterMenuRow
                icon={<LabelIcon label={label} size="lg" />}
                label={label.name}
                accessory={isPinned ? <Check className="h-3 w-3 text-muted-foreground" /> : undefined}
              />
            </StyledDropdownMenuItem>
          </AltExcludeTooltip>
        )
      })}
    </>
  )
}


/**
 * AppShell - Main 3-panel layout container
 *
 * Layout: [LeftSidebar 20%] | [NavigatorPanel 32%] | [MainContentPanel 48%]
 *
 * Session Filters:
 * - 'allSessions': Shows all sessions
 * - 'flagged': Shows flagged sessions
 * - 'state': Shows sessions with a specific todo state
 */
export function AppShell(props: AppShellProps) {
  // Wrap with EscapeInterruptProvider so AppShellContent can use useEscapeInterrupt
  return (
    <EscapeInterruptProvider>
      <AppShellContent {...props} />
    </EscapeInterruptProvider>
  )
}

/**
 * AppShellContent - Inner component that contains all the AppShell logic
 * Separated to allow useEscapeInterrupt hook to work (must be inside provider)
 */
function AppShellContent({
  contextValue,
  defaultLayout = [20, 32, 48],
  defaultCollapsed = false,
  menuNewChatTrigger,
  isFocusedMode = false,
}: AppShellProps) {
  // Destructure commonly used values from context
  // Note: sessions is NOT destructured here - we use sessionMetaMapAtom instead
  // to prevent closures from retaining the full messages array
  const {
    workspaces,
    activeWorkspaceId,
    sessionOptions,
    onSelectWorkspace,
    onRefreshWorkspaces,
    onDeleteSession,
    onFlagSession,
    onUnflagSession,
    onArchiveSession,
    onUnarchiveSession,
    onMarkSessionRead,
    onMarkSessionUnread,
    onSetActiveViewingSession,
    onClearActiveViewingSession,
    onSessionStatusChange,
    onRenameSession,
  onOpenSettings,
  onOpenSettingsToggle,
  onOpenKeyboardShortcuts,
    onReset,
    onSendMessage,
    openNewChat,
    pendingPermissions,
    pendingQuestions,
  } = contextValue

  const { t } = useTranslation()

  // Journey #7: the force-delete ask for modified creator skills goes through
  // the shared confirm dialog instead of a native window.confirm.
  const { requestConfirm: requestDeleteConfirm, confirmElement: deleteConfirmElement } = useConfirmDialog()

  // Get hotkey labels from centralized action registry
  const newChatHotkey = useActionLabel('app.newChat').hotkey

  const [isSidebarVisible, setIsSidebarVisible] = React.useState(() => {
    return storage.get(storage.KEYS.sidebarVisible, !defaultCollapsed)
  })
  const [sidebarWidth, setSidebarWidth] = React.useState(() => {
    return storage.get(storage.KEYS.sidebarWidth, 220)
  })
  // Session list width in pixels (min 240, max 480)
  const [sessionListWidth, setSessionListWidth] = React.useState(() => {
    return storage.get(storage.KEYS.sessionListWidth, 300)
  })

  // Standalone focused window (?focused=true) hides both sidebar and navigator.
  const isSidebarAndNavigatorHidden = isFocusedMode

  // POO-249 PROJ-UI-09: unified desktop session list layout mode ('auto' |
  // 'collapsed'). POO-398 规则 05 (Q5-A): the retired 'pinned' (and the legacy
  // POO-221 D7 `sessionListPinned` boolean) normalize to 'auto' on read — the
  // form is space-derived from now on (rule 04) and no write path pins again.
  const [sessionListLayoutMode, setSessionListLayoutMode] = React.useState<SessionListLayoutMode>(() =>
    readInitialSessionListLayoutMode(
      storage.get<unknown>(storage.KEYS.sessionListLayoutMode, null),
    )
  )
  const [navigatorOverlayOpen, setNavigatorOverlayOpen] = React.useState(false)
  // POO-434 U3 (Q16-A): the yield-band category navigation overlay — the main
  // switch summons the classification sidebar as a floating overlay when the
  // space derivation hosts no sidebar column. Transient: NOTHING is written
  // (both stored sub-states open it; the column returns by itself when the
  // window widens and the overlay closes with it).
  const [categoryNavOverlayOpen, setCategoryNavOverlayOpen] = React.useState(false)
  const [sessionListCollapsePreview, setSessionListCollapsePreview] = React.useState(false)
  // POO-398 规则 07 (Q7-A): the sidebar sash mirrors the session-list drag —
  // crossing below 140px turns the drag into a live-narrowing collapse
  // preview; releasing folds the classification sidebar (S1) and restores
  // the pre-drag width.
  const [sidebarCollapsePreview, setSidebarCollapsePreview] = React.useState(false)
  // 复查 P3: the collapse preview's inline opacity dim transitions only when
  // motion is allowed (reduced-motion users get the instant flip).
  const sidebarPreviewReduceMotion = useReducedMotion()
  const sidebarDragStartWidthRef = React.useRef(sidebarWidth)
  const sidebarCollapsePreviewRef = React.useRef(false)
  const sessionListDragStartWidthRef = React.useRef(sessionListWidth)
  const sessionListLatestWidthRef = React.useRef(sessionListWidth)
  const sessionListCollapsePreviewRef = React.useRef(false)
  const hoverOpenTimerRef = React.useRef<number | null>(null)
  const hoverCloseTimerRef = React.useRef<number | null>(null)
  const isOverlayDraggingRef = React.useRef(false)

  // POO-207: an enterprise PROJECT tab opens with the sidebar COLLAPSED. The
  // project tab's sidebar only re-skins the conversation filter (C8 R7) —
  // everything it shows is already in the adjacent navigator strip — so the
  // tab starts with it closed and gives the width back to the conversation.
  // The collapse is a tab-scoped OVERRIDE, not a new persisted preference:
  // `storage.KEYS.sidebarVisible` keeps the user's workspace-wide choice, the
  // toggle writes the override while a project tab hosts the shell, and
  // leaving the project tab (any non-project tab, home included) hands the
  // pre-entry visibility back (the hook + its contract test own the rules).
  // Computed early because the auto-compact width math below needs the
  // effective value.
  // POO-393 U2: the POO-301 corner 返回首页 button is retired — returning
  // home is the tab strip's own job again (⌘1 / activating the Home tab).
  const { activeTab: shellActiveTab } = useTabShell()
  // POO-392 U3: the home tab's OWN history lives in the ClientPage route
  // stack (home root → circles → circle detail). Null outside the App's
  // provider tree (isolated probes) — the split below then degrades to the
  // session-history handlers.
  const clientPage = useOptionalClientPage()
  // POO-240 U3 (P5): the first-entry default-project trigger lives HERE —
  // AppShell mounts inside both NavigationProvider (the landing entry) and
  // TabShellProvider (hydration readiness). The effect keys on the committed
  // scope identity + TabShell isReady; it is deliberately NOT App's
  // `setAppState('ready')` (shell-internal switches never pass it) and never
  // inside the switch transaction (Plan P5).
  useDefaultProjectEntry()
  const committedSpaceKind = useAtomValue(committedSpaceKindAtom)
  const isProjectTab = isProjectTabLayout(committedSpaceKind, shellActiveTab)
  const activeProjectTabId = shellActiveTab.project?.projectId ?? null
  const [projectTabSidebarOverride, setProjectTabSidebarOverride] = useProjectTabSidebarCollapse(isProjectTab, activeProjectTabId)
  const effectiveSidebarVisible = projectTabSidebarOverride ?? isSidebarVisible

  // Auto-compact mode: shell width below mobile threshold hides sidebar/navigator
  // and switches to single-panel mode. Works in both webui (narrow viewport) and
  // desktop (narrow window or small screen).
  // 复审 P3: the threshold is the shared COMPACT_SHELL_WIDTH — the space
  // derivation's compact band and isAutoCompact are the same line by design.
  const shellRef = useRef<HTMLDivElement>(null)
  const shellWidth = useContainerWidth(shellRef)
  const MOBILE_THRESHOLD = COMPACT_SHELL_WIDTH
  const isAutoCompact = shellWidth > 0 && shellWidth < MOBILE_THRESHOLD


  const [isResizing, setIsResizing] = React.useState<'sidebar' | 'session-list' | null>(null)
  const [sidebarHandleY, setSidebarHandleY] = React.useState<number | null>(null)
  const [sessionListHandleY, setSessionListHandleY] = React.useState<number | null>(null)
  const resizeHandleRef = React.useRef<HTMLDivElement>(null)
  const sessionListHandleRef = React.useRef<HTMLDivElement>(null)
  const [session, setSession] = useSession()

  // POO-115/POO-135 named this the selected session's right-side canvas pane;
  // since POO-265 U4b it is the unified browser AREA (RightSidebarPane) and
  // the canvas is one of its tabs (Spec D10). Auto-compact (single-panel
  // mode) keeps the pane state but renders nothing — the pane reappears with
  // the desktop layout. The sidebar exists while the area is open (derived
  // from the mirror below).
  const rightPaneSessionId = session.selected
  const activeWorkspace = workspaces.find(w => w.id === activeWorkspaceId)
  const remoteWorkspaceId = activeWorkspace?.remoteServer?.remoteWorkspaceId
  // POO-265 U4b, refined U5: the right pane's occupancy is derived from the
  // browser AREA mirror (Spec D1: the conversation's area has ≥1 tab — the
  // canvas tab included, Spec D10) plus the file-preview slot until U8.
  // `collapsed` does not gate the MOUNT (the tabs stay alive); it folds the
  // pane to zero width via `hasRightPane`.
  const browserAreaMirrors = useAtomValue(browserAreaMirrorsAtom)
  const sessionBrowserArea = useMemo(
    () => (rightPaneSessionId ? resolveSessionArea(browserAreaMirrors, rightPaneSessionId, activeWorkspaceId ?? null, remoteWorkspaceId ?? null) : null),
    [browserAreaMirrors, rightPaneSessionId, activeWorkspaceId, remoteWorkspaceId],
  )
  const sessionAreaHasTabs = Boolean(sessionBrowserArea && sessionBrowserArea.info.tabs.length > 0)
  const sessionAreaOpen = sessionAreaHasTabs && !sessionBrowserArea!.info.collapsed && !sessionBrowserArea!.info.popout
  // POO-265 (long-term rule): Spec D3 — the preview keeps the pane while it
  // is visible (preview > area); the area reclaims it on a PRESENTATION EDGE
  // of the conversation's area mirror (closed → open, collapsed → expanded,
  // tab added, active tab switched). The hook owns the edge detection over
  // the mirror facts already derived above (no new subscriptions).
  useFilePreviewAreaHandoff({
    filePreviewVisible: Boolean(contextValue.filePreviewVisible),
    areaPresented: sessionAreaOpen,
    areaSignature: {
      tabCount: sessionBrowserArea?.info.tabs.length ?? 0,
      activeTabId: sessionBrowserArea?.info.activeTabId ?? null,
      collapsed: sessionBrowserArea?.info.collapsed ?? false,
    },
    onHideFilePreview: contextValue.onHideFilePreview,
  })
  const hasRightPane = Boolean(contextValue.filePreviewVisible) || sessionAreaOpen
  // POO-398 规则 04/06 (Q4-A/Q6-A): the column/overlay form derives from
  // available space — no SMALL_DESKTOP_THRESHOLD one-size-fits-all and no
  // auto-hide: the yield chain narrows the right pane, folds it, yields the
  // sidebar column and only then floats the list (the main switch stays
  // visible in every form, killing the corner-sheet B/G traps).
  // 复查 P1-3: the fold step arms only for a collapsible pane — an open
  // browser AREA. A pure file-preview slot cannot fold to a header entry,
  // so it must not trigger the fold+toast; the chain yields the left columns
  // instead.
  // 终审 P1 ①: the derivation input carries the list's REAL occupancy — a
  // stored 'collapsed' preference means the list occupies NO column, and
  // measuring it at its preference width inflated the fold verdict (the pane
  // mis-folded on widths the chain has room for). This is a preference input,
  // so there is no feedback loop. ② (the space-DERIVED overlay form) is
  // handled inside the derivation itself (two-pass) — the caller must not
  // feed the form back into the call.
  const spaceDecision = resolveSessionListSpace({
    shellWidth,
    rightPaneOpen: hasRightPane,
    rightPaneFoldable: sessionAreaOpen,
    sidebarColumnPx: effectiveSidebarVisible ? sidebarWidth + PANEL_GAP : 0,
    sessionListColumnPx: sessionListLayoutMode === 'collapsed' ? 0 : sessionListWidth + PANEL_GAP,
    chromePx: PANEL_EDGE_INSET * 2 + PANEL_GAP,
  })
  // POO-434 复审 H1（第二轮）: the YIELD-BAND surfaces must not depend on the
  // stored preference. The derivation above feeds the sidebar's REAL
  // occupancy, so with the preference OFF it counts the column at 0 and then
  // claims to "host" it (both-columns floor trivially clears with a
  // zero-width sidebar) — every yield-band consumer downstream flips with the
  // preference. Re-derive with the sidebar ASKED FOR (column pinned to its
  // width): a width that cannot host the asked-for column is the yield band
  // for BOTH stored sub-states, the floating layer mounts there before any
  // preference write, and the main switch opens the overlay on the first
  // click. The layout truth (column widths, fold verdicts, real visibility)
  // stays on the preference-real `spaceDecision`.
  const sidebarAskedSpaceDecision = resolveSessionListSpace({
    shellWidth,
    rightPaneOpen: hasRightPane,
    rightPaneFoldable: sessionAreaOpen,
    sidebarColumnPx: sidebarWidth + PANEL_GAP,
    sessionListColumnPx: sessionListLayoutMode === 'collapsed' ? 0 : sessionListWidth + PANEL_GAP,
    chromePx: PANEL_EDGE_INSET * 2 + PANEL_GAP,
  })
  // 终审 P1 ①+②: the same REAL occupancy for the hard-floor and pressure-band
  // predicates — consumed AFTER the derivation (no loop): a collapsed
  // preference or a space-derived overlay form both leave the list occupying
  // zero layout width. Measuring the preference width here made
  // rightPaneHardFloorBreaking read true on every manual expand in the
  // overlay band, re-folding the pane each time (the right pane could never
  // open) and mis-firing first folds at 1000/1100.
  const sessionListRealColumnPx = sessionListLayoutMode === 'collapsed' || spaceDecision.form === 'overlay'
    ? 0
    : sessionListWidth + PANEL_GAP
  // POO-398 复查 P1-1: the fold episode's pressure band, measured
  // fold-INDEPENDENTLY — the pane OPEN at its 240 floor beside the user's
  // REAL left columns cannot keep the yield floor. Unlike
  // spaceDecision.rightPaneMustCollapse (which reads false again once the
  // fold itself removes the pane) this keeps the episode armed while the
  // width stays under pressure; only widening out of the band clears it.
  const preferredLeftColumnsPx =
    (effectiveSidebarVisible ? sidebarWidth + PANEL_GAP : 0) +
    sessionListRealColumnPx +
    PANEL_EDGE_INSET * 2 + PANEL_GAP
  const rightPanePressureBand = isRightPanePressureBand({
    shellWidth,
    preferredLeftColumnsPx,
  })
  const effectiveSidebarAndNavigatorHidden = isSidebarAndNavigatorHidden
  // POO-249 PROJ-UI-09: unified desktop overlay state — 'collapsed' overlays
  // at any width; 'auto' follows the space-derived form (rule 04). The
  // retired 'pinned' read-normalizes to 'auto' (rule 05).
  const navigatorAsOverlay = isSessionListOverlayActive({
    isAutoCompact,
    isSidebarAndNavigatorHidden,
    layoutMode: sessionListLayoutMode,
    spaceForm: spaceDecision.form,
  })
  // POO-221 D8: px occupied left of the conversation column — sidebar column,
  // session-list column (only when it really shows as a column), inter-panel
  // gaps and the window edge inset. The right pane is clamped so the
  // conversation keeps at least SMALL_DESKTOP_MIN_CHAT_WIDTH after them.
  // POO-221 R6: the stack's own horizontal chrome (edge inset + collapsed-column
  // gap residue, measured 13px at 1024) is included so the floor is measured on
  // the conversation column itself.
  const isSessionListColumnVisible = !isAutoCompact && !effectiveSidebarAndNavigatorHidden && !navigatorAsOverlay
  // POO-103/POO-125: the assistant scope (sidebar Settings row) keeps the main
  // sidebar. Polo-scope (global) settings no longer renders INSIDE the Polo
  // tab at all — POO-392: it opens the singleton settings TAB owned by
  // TabShell, so this tab keeps its own route and its sidebar. A Polo-scope
  // settings route can only still land here through a restored route/history
  // entry from an earlier build; it then behaves like any other navigator
  // view, sidebar included, so the user can always leave.
  // FX3 (P2-5): defined BEFORE leftColumnsPx — the real column width follows
  // THIS, not the raw `effectiveSidebarVisible`, so both the auto-hide
  // collapse (which clears effectiveSidebarAndNavigatorHidden) and the
  // space-derived yield (POO-398 规则 06: 分类导航收起 when the pane already
  // yielded and the chat floor still cannot hold) must be reflected here or
  // the right-pane clamp counts a sidebar column that is not on screen.
  const isAssistantSidebarVisible = effectiveSidebarVisible
    && !effectiveSidebarAndNavigatorHidden
    && spaceDecision.sidebarColumnVisible
  // POO-434 U3 (Q16-A): the category navigation floats as an overlay exactly
  // when the navigator itself is a COLUMN and the yield chain hosts no sidebar
  // column — measured on the sidebar-ASKED derivation (复审 H1: preference-
  // independent, or a preference-OFF user in the yield band would neither get
  // the floating layer nor the column). The session-list overlay form
  // (collapsed preference or space overlay) keeps the main switch in restore
  // mode — the two overlays are mutually exclusive by this derivation, never
  // stacked. Compact/focused own no left region at all, so they never reach
  // the overlay either.
  const sidebarAsOverlay = !isAutoCompact
    && !effectiveSidebarAndNavigatorHidden
    && !navigatorAsOverlay
    && !sidebarAskedSpaceDecision.sidebarColumnVisible
  // POO-393 U1/U2: the POO-249 frameless wiring is retired — the TopBar is
  // permanent again, so the macOS traffic lights belong to it once more and
  // the shell's own columns never compensate for them (the per-column
  // needsFramelessStoplight / *Compensates derivations are gone). The only
  // remaining stoplight compensation is the PRE-POO-249 focused-window path
  // (MainContentPanel's StoplightProvider on ?focused=true), untouched here.
  // `isProjectTab` still rides the context for PanelSlot's POO-301
  // single-panel criterion (a project tab's single panel renders no ×).
  const leftColumnsPx =
    (isAssistantSidebarVisible ? sidebarWidth + PANEL_GAP : 0) +
    (isSessionListColumnVisible ? sessionListWidth + PANEL_GAP : 0) +
    PANEL_EDGE_INSET * 2 + PANEL_GAP
  // POO-398 规则 06 (Q6-A) + 复查 P2-3 (Q4-A 口径拆分): the pane yield goes
  // through the minChatWidth clamp, but the reserved conversation floor is
  // the GLOBAL 360px on roomy widths (wide-screen behavior — the pane may
  // grow until the chat keeps 360). 560 is only the yield TRIGGER: once the
  // width cannot hold chat 560 + pane 240 beside the left columns the
  // reservation widens to leftColumns + 560, pinning the pane against its
  // 240 min (「收窄」); when even that cannot keep the floor the derivation
  // folds the pane (+toast, rule 06) instead. Pane closed: the global floor.
  const rightPaneMinChatWidth = resolveRightPaneMinChatWidth({
    shellWidth,
    leftColumnsPx,
    rightPaneOpen: hasRightPane,
  })
  const getCanvasLayoutRect = useCallback(() => shellRef.current?.getBoundingClientRect() ?? null, [])
  const { resolvedMode, isDark, setMode } = useTheme()
  const { canGoBack, canGoForward, goBack, goForward, navigateToSource, navigateToSession } = useNavigation()

  // Double-Esc interrupt feature: first Esc shows warning, second Esc interrupts
  const { handleEscapePress } = useEscapeInterrupt()

  // UNIFIED NAVIGATION STATE - single source of truth from NavigationContext
  // Derived from focused panel's route — all panels are peers
  const navState = useNavigationState()

  const store = useStore()
  const panelStack = useAtomValue(panelStackAtom)
  const panelCount = useAtomValue(panelCountAtom)
  const focusedSessionId = useAtomValue(focusedSessionIdAtom)

  // Navigate the focused panel to a session.
  // If the session is already open in another panel, focus that panel instead.
  const setFocusedPanel = useSetAtom(focusedPanelIdAtom)
  const navigateToSessionInPanel = useCallback((sessionId: string) => {
    // Check if the session is already open in any panel — focus it instead of navigating
    const stack = store.get(panelStackAtom)
    for (const entry of stack) {
      if (parseSessionIdFromRoute(entry.route) === sessionId) {
        setFocusedPanel(entry.id)
        return
      }
    }

    // Not open in any panel — navigate() updates the focused panel
    navigateToSession(sessionId)
  }, [store, setFocusedPanel, navigateToSession])

  const sessionsContext = React.useMemo(() => {
    if (isSessionsNavigation(navState)) {
      return {
        filter: navState.filter,
        sessionId: navState.details?.sessionId ?? null,
      }
    }
    return null
  }, [navState])

  // [leak fix] SHELL-OWNED viewing registration — the single emission path
  // (token model), with the TAB-VISIBILITY dimension (真机 98ecf6e90 复验:
  // 「首页」是独立 tab，sessions 视图 keep-alive 隐藏——navState.details 不变、
  // ChatPage 不卸载，只看 navState 的 effect 对回首页天然失明). Viewing now
  // follows "which chat view is actually DISPLAYED":
  //   visible = sessions surface on the active tab (polo workbench / project
  //   tab — home / settings / webapp tabs hide it entirely) && a session selected
  //   visible→hidden：clear(token, sessionId)（token CAS 幂等；ref 保留以便
  //   回来时重注册对上同一会话）
  //   hidden→visible 或 sessionId 变化：set(sessionId, 新 token)
  // No focus gate: window blur is not a tab switch (shellActiveTab unchanged),
  // 失焦≠离开. The main process CASes each clear against the token's own
  // binding, so ordering is idempotent and the successor is never hurt.
  const activeViewingRegistrationRef = React.useRef<{ token: string; sessionId: string } | null>(null)
  const sessionsSurfaceVisible = shellActiveTab.type === 'polo' || shellActiveTab.type === 'project'
  const viewedSessionId = sessionsSurfaceVisible && isSessionsNavigation(navState)
    ? navState.details?.sessionId ?? null
    : null
  React.useEffect(() => {
    const registered = activeViewingRegistrationRef.current
    if (registered?.sessionId === viewedSessionId) return // same session still displayed (e.g. filter tweak) — keep the token
    if (registered) {
      onClearActiveViewingSession(registered.sessionId, registered.token)
      activeViewingRegistrationRef.current = null
    }
    if (viewedSessionId) {
      const token = crypto.randomUUID()
      onSetActiveViewingSession(viewedSessionId, token)
      activeViewingRegistrationRef.current = { token, sessionId: viewedSessionId }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewedSessionId])

  const sessionFilter = sessionsContext?.filter ?? null

  // Derive source filter from navigation state (only when in sources navigator)
  const sourceFilter: SourceFilter | null = isSourcesNavigation(navState) ? navState.filter ?? null : null

  // Derive automation filter from navigation state (only when in automations navigator)
  const automationFilter: AutomationFilter | null = isAutomationsNavigation(navState) ? navState.filter ?? null : null

  // Per-view filter storage: each session list view (allSessions, flagged, state:X, label:X, view:X)
  // has its own independent set of status and label filters.
  // Each filter entry stores a mode ('include' or 'exclude') for tri-state filtering.
  type FilterEntry = Record<string, FilterMode> // id → mode
  type ViewFiltersMap = Record<string, { statuses: FilterEntry, labels: FilterEntry, groupingMode?: ChatGroupingMode }>

  // Compute a stable key for the current chat filter view
  const sessionFilterKey = useMemo(() => {
    if (!sessionFilter) return null
    switch (sessionFilter.kind) {
      case 'allSessions': return 'allSessions'
      case 'flagged': return 'flagged'
      case 'archived': return 'archived'
      case 'state': return `state:${sessionFilter.stateId}`
      case 'label': return `label:${sessionFilter.labelId}`
      case 'view': return `view:${sessionFilter.viewId}`
      default: return 'allSessions'
    }
  }, [sessionFilter])

  const [viewFiltersMap, setViewFiltersMap] = React.useState<ViewFiltersMap>(() => {
    const saved = storage.get<ViewFiltersMap>(storage.KEYS.viewFilters, {})
    // Backward compat: migrate old format (arrays) into new format (Record<string, FilterMode>)
    if (saved.allSessions && Array.isArray((saved.allSessions as any).statuses)) {
      // Old format: { statuses: string[], labels: string[] } → new: { statuses: Record, labels: Record }
      for (const key of Object.keys(saved)) {
        const entry = saved[key] as any
        if (Array.isArray(entry.statuses)) {
          const newStatuses: FilterEntry = {}
          for (const id of entry.statuses) newStatuses[id] = 'include'
          const newLabels: FilterEntry = {}
          for (const id of entry.labels) newLabels[id] = 'include'
          saved[key] = { statuses: newStatuses, labels: newLabels }
        }
      }
    }
    // Also migrate legacy global filters if no allSessions entry exists
    if (!saved.allSessions) {
      const oldStatuses = storage.get<SessionStatusId[]>(storage.KEYS.listFilter, [])
      const oldLabels = storage.get<string[]>(storage.KEYS.labelFilter, [])
      if (oldStatuses.length > 0 || oldLabels.length > 0) {
        const statuses: FilterEntry = {}
        for (const id of oldStatuses) statuses[id] = 'include'
        const labels: FilterEntry = {}
        for (const id of oldLabels) labels[id] = 'include'
        saved.allSessions = { statuses, labels }
      }
    }
    return saved
  })

  // Derive current view's status filter as a Map<SessionStatusId, FilterMode>
  const listFilter = useMemo(() => {
    if (!sessionFilterKey) return new Map<SessionStatusId, FilterMode>()
    const entry = viewFiltersMap[sessionFilterKey]?.statuses ?? {}
    return new Map<SessionStatusId, FilterMode>(Object.entries(entry) as [SessionStatusId, FilterMode][])
  }, [viewFiltersMap, sessionFilterKey])

  // Derive current view's label filter as a Map<string, FilterMode>
  const labelFilter = useMemo(() => {
    if (!sessionFilterKey) return new Map<string, FilterMode>()
    const entry = viewFiltersMap[sessionFilterKey]?.labels ?? {}
    return new Map<string, FilterMode>(Object.entries(entry) as [string, FilterMode][])
  }, [viewFiltersMap, sessionFilterKey])

  // Setter for status filter — updates only the current view's entry in the map
  const setListFilter = useCallback((updater: Map<SessionStatusId, FilterMode> | ((prev: Map<SessionStatusId, FilterMode>) => Map<SessionStatusId, FilterMode>)) => {
    setViewFiltersMap(prev => {
      if (!sessionFilterKey) return prev
      const current = new Map<SessionStatusId, FilterMode>(Object.entries(prev[sessionFilterKey]?.statuses ?? {}) as [SessionStatusId, FilterMode][])
      const next = typeof updater === 'function' ? updater(current) : updater
      return {
        ...prev,
        [sessionFilterKey]: { statuses: Object.fromEntries(next), labels: prev[sessionFilterKey]?.labels ?? {} }
      }
    })
  }, [sessionFilterKey])

  // Setter for label filter — updates only the current view's entry in the map
  const setLabelFilter = useCallback((updater: Map<string, FilterMode> | ((prev: Map<string, FilterMode>) => Map<string, FilterMode>)) => {
    setViewFiltersMap(prev => {
      if (!sessionFilterKey) return prev
      const current = new Map<string, FilterMode>(Object.entries(prev[sessionFilterKey]?.labels ?? {}) as [string, FilterMode][])
      const next = typeof updater === 'function' ? updater(current) : updater
      return {
        ...prev,
        [sessionFilterKey]: { statuses: prev[sessionFilterKey]?.statuses ?? {}, labels: Object.fromEntries(next) }
      }
    })
  }, [sessionFilterKey])
  // Search state for session list
  const [searchActive, setSearchActive] = React.useState(false)
  const [searchQuery, setSearchQuery] = React.useState('')

  // Grouping mode for chat list: per-view (stored in viewFiltersMap), forced to 'date' for state sub-views
  const isStateSubView = sessionFilter?.kind === 'state'

  const chatGroupingMode: ChatGroupingMode = isStateSubView
    ? 'date'
    : (viewFiltersMap[sessionFilterKey ?? '']?.groupingMode ?? 'date')

  const setChatGroupingMode = useCallback((mode: ChatGroupingMode) => {
    setViewFiltersMap(prev => {
      if (!sessionFilterKey) return prev
      const existing = prev[sessionFilterKey] ?? { statuses: {}, labels: {} }
      return {
        ...prev,
        [sessionFilterKey]: { ...existing, groupingMode: mode }
      }
    })
  }, [sessionFilterKey])

  // Ref for ChatDisplay navigation (exposed via forwardRef)
  const chatDisplayRef = React.useRef<ChatDisplayHandle>(null)
  // Track match count and index from ChatDisplay (for SessionList navigation UI)
  const [chatMatchInfo, setChatMatchInfo] = React.useState<{ sessionId: string | null; count: number; index: number; isHighlighting?: boolean }>({ sessionId: null, count: 0, index: 0 })

  // Callback for immediate match info updates from ChatDisplay
  // Memo guard prevents render feedback loops from identical updates
  const handleChatMatchInfoChange = React.useCallback((info: { sessionId: string | null; count: number; index: number; isHighlighting: boolean }) => {
    setChatMatchInfo(prev => {
      if (prev.sessionId === info.sessionId && prev.count === info.count && prev.index === info.index && prev.isHighlighting === info.isHighlighting) {
        return prev
      }
      return info
    })
  }, [])

  // Reset match info when search is deactivated
  React.useEffect(() => {
    if (!searchActive || !searchQuery) {
      setChatMatchInfo({ sessionId: null, count: 0, index: 0 })
    }
  }, [searchActive, searchQuery])

  // Filter dropdown: inline search query for filtering statuses/labels in a flat list.
  // When empty, the dropdown shows hierarchical submenus. When typing, shows a flat filtered list.
  const [filterDropdownQuery, setFilterDropdownQuery] = React.useState('')
  const [filterAltHeld, setFilterAltHeld] = React.useState(false)

  // Reset search only when navigator or filter changes (not when selecting sessions)
  const navFilterKey = React.useMemo(() => {
    if (isSessionsNavigation(navState)) {
      const filter = navState.filter
      return `chats:${filter.kind}:${filter.kind === 'state' ? filter.stateId : ''}`
    }
    return navState.navigator
  }, [navState])

  React.useEffect(() => {
    setSearchActive(false)
    setSearchQuery('')
  }, [navFilterKey])

  // Cmd+F to activate search
  useAction('app.search', () => setSearchActive(true))

  // Unified sidebar keyboard navigation state
  // Load expanded folders from localStorage (default: all collapsed)
  const [expandedFolders, setExpandedFolders] = React.useState<Set<string>>(() => {
    const saved = storage.get<string[]>(storage.KEYS.expandedFolders, [])
    return new Set(saved)
  })
  const [focusedSidebarItemId, setFocusedSidebarItemId] = React.useState<string | null>(null)
  const sidebarItemRefs = React.useRef<Map<string, HTMLElement>>(new Map())
  // Track which expandable sidebar items are collapsed
  // Labels are collapsed by default; user preference is persisted once toggled
  const [collapsedItems, setCollapsedItems] = React.useState<Set<string>>(() => {
    const saved = storage.get<string[] | null>(storage.KEYS.collapsedSidebarItems, null)
    if (saved !== null) return new Set(saved)
    return new Set(['nav:labels'])
  })
  const isExpanded = React.useCallback((id: string) => !collapsedItems.has(id), [collapsedItems])
  const toggleExpanded = React.useCallback((id: string) => {
    setCollapsedItems(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])
  // Sources state (workspace-scoped)
  const [sources, setSources] = React.useState<LoadedSource[]>([])
  // Sync sources to atom for NavigationContext auto-selection
  const setSourcesAtom = useSetAtom(sourcesAtom)
  React.useEffect(() => {
    setSourcesAtom(sources)
  }, [sources, setSourcesAtom])

  // Skills state (workspace-scoped)
  const [skills, setSkills] = React.useState<LoadedSkill[]>([])
  const availableCreatorSkillVersions = useCreatorSkillSafetyMonitor(
    skills,
    activeWorkspaceId || undefined,
  )
  const creatorSkillSafetyCheckStates = useAtomValue(
    creatorSkillSafetyCheckStatesAtom,
  )
  const skillsWithLiveSafety = React.useMemo(() => skills.map(skill => {
    const installed = skill.creatorInstallation
    if (!installed || !activeWorkspaceId) return skill
    const status = creatorSkillSafetyCheckStates[creatorSkillSafetyIdentityKey({
      workspaceId: activeWorkspaceId,
      artifactId: installed.artifactId,
      version: installed.version,
      archiveChecksum: installed.archiveChecksum,
    })]
    return status ? { ...skill, creatorSafetyCheckStatus: status } : skill
  }), [activeWorkspaceId, creatorSkillSafetyCheckStates, skills])
  // Sync skills to atom for NavigationContext auto-selection
  const setSkillsAtom = useSetAtom(skillsAtom)
  React.useEffect(() => {
    setSkillsAtom(skillsWithLiveSafety)
  }, [setSkillsAtom, skillsWithLiveSafety])
  // Automations — state, handlers, loading, subscriptions

  // Send to Workspace dialog state (driven by sendToWorkspaceAtom set from SessionMenu/BatchSessionMenu)
  const sendToWorkspaceIds = useAtomValue(sendToWorkspaceAtom)
  const setSendToWorkspaceIds = useSetAtom(sendToWorkspaceAtom)
  const handleTransferComplete = useCallback((targetWorkspaceId: string, _newSessionIds: string[]) => {
    onSelectWorkspace(targetWorkspaceId)
  }, [onSelectWorkspace])
  const {
    automations, automationTestResults,
    automationPendingDelete, pendingDeleteAutomation, setAutomationPendingDelete,
    handleTestAutomation, handleToggleAutomation, handleDuplicateAutomation, handleDeleteAutomation, confirmDeleteAutomation,
    getAutomationHistory, handleReplayAutomation,
  } = useAutomations(activeWorkspaceId)

  // Whether local MCP servers are enabled (affects stdio source status)
  const [localMcpEnabled, setLocalMcpEnabled] = React.useState(true)

  // Enabled permission modes for Shift+Tab cycling (min 2 modes)
  // POO-363 规则 01: pre-settings state mirrors the shared two-mode default.
  const [enabledModes, setEnabledModes] = React.useState<PermissionMode[]>([...DEFAULT_CYCLABLE_PERMISSION_MODES])
  // Workspace default permission mode (used by empty-state composer before session creation)
  const [defaultPermissionMode, setDefaultPermissionMode] = React.useState<PermissionMode | undefined>(undefined)

  // Load workspace settings (for localMcpEnabled, permissionMode, and cyclablePermissionModes) on workspace change
  // POO-391 U7: extracted into a repeatable callback so the settings page can
  // trigger the same reload through workspacePermissionDefaultsRefresherAtom
  // after saving new defaults (this effect keeps covering mount / switch).
  const permissionDefaultsLoadSeqRef = React.useRef(0)
  const loadWorkspacePermissionDefaults = React.useCallback((workspaceId: string | null) => {
    if (!workspaceId) return
    const loadSeq = ++permissionDefaultsLoadSeqRef.current
    setDefaultPermissionMode(undefined)
    window.electronAPI.getWorkspaceSettings(workspaceId).then((settings) => {
      if (loadSeq !== permissionDefaultsLoadSeqRef.current) return
      if (settings) {
        setLocalMcpEnabled(settings.localMcpEnabled ?? true)
        setDefaultPermissionMode(settings.permissionMode)
        // Load cyclablePermissionModes from workspace settings
        if (settings.cyclablePermissionModes && settings.cyclablePermissionModes.length >= 2) {
          setEnabledModes(settings.cyclablePermissionModes)
        }
      }
    }).catch((err) => {
      if (loadSeq !== permissionDefaultsLoadSeqRef.current) return
      console.error('[Chat] Failed to load workspace settings:', err)
    })
  }, [])

  React.useEffect(() => {
    loadWorkspacePermissionDefaults(activeWorkspaceId)
  }, [activeWorkspaceId, loadWorkspacePermissionDefaults])

  // POO-391 review-B (H1): publish the same reload through the app-level atom
  // so the settings TAB (rendered outside AppShell's provider subtree) and the
  // general page's reset-defaults can trigger it after a successful save.
  // Object-wrapped (never a bare function — jotai would run it as an updater).
  // Cleared on unmount / without an active workspace.
  const setPermissionDefaultsRefresher = useSetAtom(workspacePermissionDefaultsRefresherAtom)
  React.useEffect(() => {
    setPermissionDefaultsRefresher(
      activeWorkspaceId
        ? { run: () => loadWorkspacePermissionDefaults(activeWorkspaceId) }
        : null,
    )
    return () => { setPermissionDefaultsRefresher(null) }
  }, [activeWorkspaceId, loadWorkspacePermissionDefaults, setPermissionDefaultsRefresher])

  // Reset UI state when workspace changes
  // This prevents stale search queries, focused items, and filter state from persisting
  const previousWorkspaceRef = React.useRef<string | null>(null)
  React.useEffect(() => {
    if (!activeWorkspaceId) return

    const previousWorkspaceId = previousWorkspaceRef.current

    // Clear transient UI state only on workspace SWITCH (not initial mount)
    if (previousWorkspaceId !== null && previousWorkspaceId !== activeWorkspaceId) {
      // Clear search state
      setSearchActive(false)
      setSearchQuery('')

      // Clear filter dropdown state
      setFilterDropdownQuery('')
      setFilterDropdownSelectedIdx(0)

      // Clear focused sidebar item
      setFocusedSidebarItemId(null)
    }

    // Load workspace-scoped state on BOTH initial mount AND workspace switch
    // This fixes CMD+R losing filters - previously only ran on workspace switch
    if (previousWorkspaceId !== activeWorkspaceId) {
      const newViewFilters = storage.get<ViewFiltersMap>(storage.KEYS.viewFilters, {}, activeWorkspaceId)
      setViewFiltersMap(newViewFilters)

      const newExpandedFolders = storage.get<string[]>(storage.KEYS.expandedFolders, [], activeWorkspaceId)
      setExpandedFolders(new Set(newExpandedFolders))

      const newCollapsedItems = storage.get<string[] | null>(storage.KEYS.collapsedSidebarItems, null, activeWorkspaceId)
      setCollapsedItems(newCollapsedItems !== null ? new Set(newCollapsedItems) : new Set(['nav:labels']))
    }

    previousWorkspaceRef.current = activeWorkspaceId
  }, [activeWorkspaceId])

  // Load sources from backend on mount
  React.useEffect(() => {
    if (!activeWorkspaceId) return
    window.electronAPI.getSources(activeWorkspaceId).then((loaded) => {
      setSources(loaded || [])
    }).catch(err => {
      console.error('[Chat] Failed to load sources:', err)
      reportTargetProjectionFailure({ source: 'sources', message: String(err) })
    })
  }, [activeWorkspaceId])

  // Subscribe to live source updates (when sources are added/removed dynamically)
  React.useEffect(() => {
    const cleanup = window.electronAPI.onSourcesChanged((workspaceId, updatedSources) => {
      if (workspaceId !== activeWorkspaceId) return
      // Clear icon cache so updated source icons are re-fetched on render
      clearSourceIconCaches()
      setSources(updatedSources || [])
    })
    return cleanup
  }, [activeWorkspaceId])

  // Handle session source selection changes
  const handleSessionSourcesChange = React.useCallback(async (sessionId: string, sourceSlugs: string[]) => {
    try {
      await window.electronAPI.sessionCommand(sessionId, { type: 'setSources', sourceSlugs })
      // Session will emit a 'sources_changed' event that updates the session state
    } catch (err) {
      console.error('[Chat] Failed to set session sources:', err)
    }
  }, [])

  // Handle session label changes (add/remove via # menu or badge X)
  const handleSessionLabelsChange = React.useCallback(async (sessionId: string, labels: string[]) => {
    try {
      await window.electronAPI.sessionCommand(sessionId, { type: 'setLabels', labels })
      // Session will emit a 'labels_changed' event that updates the session state
    } catch (err) {
      console.error('[Chat] Failed to set session labels:', err)
    }
  }, [])


  // Load dynamic statuses from workspace config
  const { statuses: statusConfigs, isLoading: isLoadingStatuses } = useStatuses(activeWorkspace?.id || null)
  const [sessionStatuses, setSessionStatuses] = React.useState<SessionStatus[]>([])

  // Convert StatusConfig to SessionStatus with resolved icons
  React.useEffect(() => {
    if (!activeWorkspace?.id || statusConfigs.length === 0) {
      setSessionStatuses([])
      return
    }

    setSessionStatuses(statusConfigsToSessionStatuses(statusConfigs, activeWorkspace.id, isDark))
  }, [statusConfigs, activeWorkspace?.id, isDark])

  // Optimistic status order: immediately reflects drag-drop order while IPC propagates.
  // Cleared when statusConfigs changes (config watcher is source of truth).
  const [optimisticStatusOrder, setOptimisticStatusOrder] = React.useState<string[] | null>(null)

  // Clear optimistic state when the config watcher fires (statusConfigs changes)
  React.useEffect(() => {
    setOptimisticStatusOrder(null)
  }, [statusConfigs])

  // Derive effective todo states: apply optimistic reorder if active, otherwise use canonical order
  const effectiveSessionStatuses = React.useMemo(() => {
    if (!optimisticStatusOrder) return sessionStatuses
    // Reorder sessionStatuses array to match optimistic order
    const stateMap = new Map(sessionStatuses.map(s => [s.id, s]))
    const reordered: SessionStatus[] = []
    for (const id of optimisticStatusOrder) {
      const state = stateMap.get(id)
      if (state) reordered.push(state)
    }
    // Append any states not in the optimistic order (shouldn't happen, but defensive)
    for (const state of sessionStatuses) {
      if (!optimisticStatusOrder.includes(state.id)) reordered.push(state)
    }
    return reordered
  }, [sessionStatuses, optimisticStatusOrder])

  // Load labels from workspace config
  const { labels: labelConfigs } = useLabels(activeWorkspace?.id || null)
  const displayLabelConfigs = useMemo(() => sortLabelsForDisplay(labelConfigs), [labelConfigs])

  // Views: compiled once on config load, evaluated per session in list/chat
  const { evaluateSession: evaluateViews, viewConfigs } = useViews(activeWorkspace?.id || null)

  // Build hierarchical label tree from the display-sorted label config structure
  const labelTree = useMemo(() => buildLabelTree(displayLabelConfigs), [displayLabelConfigs])

  // Build flat LabelMenuItem[] from hierarchical labels for the filter dropdown's search mode.
  // Uses the same structure as the # inline menu so the two search surfaces stay aligned.
  const flatLabelMenuItems = useMemo(
    (): LabelMenuItem[] => createLabelMenuItems(displayLabelConfigs),
    [displayLabelConfigs],
  )

  // Filter dropdown keyboard navigation: tracks highlighted item index in flat search mode.
  // Unified index: [0..matchedStates-1] = statuses, [matchedStates..total-1] = labels.
  const [filterDropdownSelectedIdx, setFilterDropdownSelectedIdx] = React.useState(0)
  const filterDropdownListRef = React.useRef<HTMLDivElement>(null)
  const filterDropdownInputRef = React.useRef<HTMLInputElement>(null)

  // Compute filtered results for the dropdown's search mode (memoized for use in both
  // the keyboard handler and the JSX render).
  const filterDropdownResults = useMemo(() => {
    if (!filterDropdownQuery.trim()) return { states: [] as SessionStatus[], labels: [] as LabelMenuItem[] }
    return {
      states: filterLabelMenuStates(effectiveSessionStatuses, filterDropdownQuery, t),
      labels: filterLabelMenuItems(flatLabelMenuItems, filterDropdownQuery),
    }
  }, [filterDropdownQuery, effectiveSessionStatuses, flatLabelMenuItems, t])

  // Reset selected index when query changes
  React.useEffect(() => {
    setFilterDropdownSelectedIdx(0)
  }, [filterDropdownQuery])

  // Scroll keyboard-highlighted item into view
  React.useEffect(() => {
    if (!filterDropdownListRef.current) return
    const el = filterDropdownListRef.current.querySelector('[data-filter-selected="true"]')
    if (el) el.scrollIntoView({ block: 'nearest' })
  }, [filterDropdownSelectedIdx])

  // Ensure session messages are loaded when selected
  const ensureMessagesLoaded = useSetAtom(ensureSessionMessagesLoadedAtom)

  // Handle selecting a source from the list (preserves current filter type)
  const handleSourceSelect = React.useCallback((source: LoadedSource) => {
    if (!activeWorkspaceId) return
    navigateToSource(source.config.slug)
  }, [activeWorkspaceId, navigateToSource])

  // Handle selecting a skill from the list
  const handleSkillSelect = React.useCallback((skill: LoadedSkill) => {
    if (!activeWorkspaceId) return
    navigate(routes.view.skills(skill.slug))
  }, [activeWorkspaceId, navigate])

  // Handle selecting an automation from the list
  const handleAutomationSelect = React.useCallback((automationId: string) => {
    // Preserve current automation filter when selecting an automation
    const type = isAutomationsNavigation(navState) ? navState.filter?.automationType : undefined
    navigate(routes.view.automations({ automationId, type }))
  }, [navState, navigate])

  // Focus zone management
  const { focusZone, focusNextZone, focusPreviousZone, currentZone } = useFocusContext()

  // Register focus zones
  const { zoneRef: sidebarRef, isFocused: sidebarFocused } = useFocusZone({ zoneId: 'sidebar' })

  // Global keyboard shortcuts using centralized action registry
  // Actions are defined in @/actions/definitions.ts

  // Zone navigation - explicit keyboard intent, always move DOM focus
  useAction('nav.focusSidebar', () => focusZone('sidebar', { intent: 'keyboard' }))
  // FX3 (P2-7): with the session list an overlay and CLOSED, the navigator
  // zone's DOM is off-stage and `inert` — `.focus()` silently does nothing, so
  // ⌃2 / zone cycling must open the overlay first, then move focus once the
  // slide-in settles (350ms covers the spring). FX4 (N4): the deferred focus
  // reads a ref so a ⌘B that re-closes the overlay inside the window, or an
  // unmount, never lands focus in a hidden list.
  const navigatorOverlayOpenRef = useRef(navigatorOverlayOpen)
  useEffect(() => {
    navigatorOverlayOpenRef.current = navigatorOverlayOpen
  }, [navigatorOverlayOpen])
  const navigatorFocusTimerRef = useRef<number | null>(null)
  useEffect(() => () => {
    if (navigatorFocusTimerRef.current !== null) window.clearTimeout(navigatorFocusTimerRef.current)
  }, [])
  const focusNavigatorZone = useCallback(() => {
    if (navigatorAsOverlay && !navigatorOverlayOpenRef.current) {
      setNavigatorOverlayOpen(true)
      if (navigatorFocusTimerRef.current !== null) window.clearTimeout(navigatorFocusTimerRef.current)
      navigatorFocusTimerRef.current = window.setTimeout(() => {
        navigatorFocusTimerRef.current = null
        if (navigatorOverlayOpenRef.current) focusZone('navigator', { intent: 'keyboard' })
      }, 350)
      return
    }
    focusZone('navigator', { intent: 'keyboard' })
  }, [navigatorAsOverlay, focusZone])
  useAction('nav.focusNavigator', focusNavigatorZone)
  useAction('nav.focusChat', () => focusZone('chat', { intent: 'keyboard' }))

  // Tab navigation between zones. The capture is keyboard-active ONLY while
  // this workbench shell is the VISIBLE surface (the active tab is Polo):
  // on the POO-43 Home/Catalog surfaces the shell layer is display-hidden,
  // and plain Tab must fall through to native traversal so the launcher
  // controls (management entry, All Apps, every App action) stay reachable
  // and the dedicated launcher scroll owner advances with focus (R42).
  // FX4 (N3): a cycle whose TARGET is the navigator routes through
  // focusNavigatorZone, so a closed overlay opens instead of receiving a
  // silently-failing focus (the zone order stays owned by FocusContext).
  const isWorkbenchSurfaceActive = shellActiveTab.type === 'polo'
  const cycleFocusZone = useCallback((direction: 1 | -1) => {
    if (adjacentZone(currentZone, direction) === 'navigator') {
      focusNavigatorZone()
      return
    }
    if (direction === 1) focusNextZone()
    else focusPreviousZone()
  }, [currentZone, focusNavigatorZone, focusNextZone, focusPreviousZone])
  useAction('nav.nextZone', () => {
    cycleFocusZone(1)
  }, { enabled: () => !document.querySelector('[role="dialog"]') && isWorkbenchSurfaceActive })

  // Shift+Tab cycles permission mode through enabled modes (textarea handles its own, this handles when focus is elsewhere)
  // In multi-panel, targets the focused panel's session
  const effectiveSessionId = focusedSessionId ?? session.selected

  // Focus chat input for the target session only (multi-panel safe).
  const focusChatInputForSession = useCallback((targetSessionId?: string | null) => {
    if (!targetSessionId) return
    dispatchFocusInputEvent({ sessionId: targetSessionId })
  }, [])

  // Only target a session for Shift+Tab cycling when a panel is focused or the
  // sessions navigator currently displays a session (not the project empty
  // landing page where navState.details is null while session.selected may hold
  // a stale session id).
  const cyclePermissionTargetSessionId =
    focusedSessionId ?? (isSessionsNavigation(navState) && navState.details?.type === 'session' ? session.selected : null)

  useAction('chat.cyclePermissionMode', () => {
    if (cyclePermissionTargetSessionId) {
      const currentOptions = contextValue.sessionOptions.get(cyclePermissionTargetSessionId)
      const currentMode = currentOptions?.permissionMode ?? DEFAULT_PERMISSION_MODE
      // Cycle through enabled permission modes (POO-363 规则 01: fallback is
      // the shared two-mode default cycle)
      const modes = enabledModes.length >= 2 ? enabledModes : DEFAULT_CYCLABLE_PERMISSION_MODES
      const currentIndex = modes.indexOf(currentMode)
      // If current mode not in enabled list, jump to first enabled mode
      const nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % modes.length
      const nextMode = modes[nextIndex]
      contextValue.onSessionOptionsChange(cyclePermissionTargetSessionId, { permissionMode: nextMode })
    }
  }, { enabled: () => Boolean(cyclePermissionTargetSessionId) })

  const clearSessionListHoverTimers = useCallback(() => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current)
      hoverOpenTimerRef.current = null
    }
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current)
      hoverCloseTimerRef.current = null
    }
  }, [])

  // POO-249 PROJ-UI-09/10: collapse/restore session list across all desktop widths.
  const collapseSessionList = useCallback(() => {
    clearSessionListHoverTimers()
    setSessionListLayoutMode('collapsed')
    storage.set(storage.KEYS.sessionListLayoutMode, 'collapsed')
    setNavigatorOverlayOpen(false)
    if (effectiveSidebarVisible) {
      if (projectTabSidebarOverride !== null) {
        setProjectTabSidebarOverride(false)
      } else {
        setIsSidebarVisible(false)
      }
    }
  }, [clearSessionListHoverTimers, effectiveSidebarVisible, projectTabSidebarOverride, setProjectTabSidebarOverride])

  // POO-398 复查 P2-1: restore reads render-scoped space facts through refs
  // (synced post-render) so this callback's identity stays stable — it hangs
  // off handleRestoreSessionList, which is a contextValue memo dependency; a
  // per-render identity would bust the memo on every shell render.
  const restoreSpaceFormRef = React.useRef<'column' | 'overlay'>('column')
  const restoreShellWidthRef = React.useRef(0)
  const restoreRightPaneOpenRef = React.useRef(false)
  const restoreSidebarColumnPxRef = React.useRef(0)
  React.useEffect(() => {
    restoreSpaceFormRef.current = spaceDecision.form
    restoreShellWidthRef.current = shellWidth
    restoreRightPaneOpenRef.current = hasRightPane
    restoreSidebarColumnPxRef.current = effectiveSidebarVisible ? sidebarWidth + PANEL_GAP : 0
  })

  const restoreSessionList = useCallback((newWidth?: number) => {
    clearSessionListHoverTimers()
    isOverlayDraggingRef.current = false
    // POO-398 复查 P2-1: when the space derivation cannot host the list as a
    // column, restore is TRANSIENT — summon the floating overlay without
    // writing the permanent layout preference (the old path stored 'auto',
    // which the derivation immediately floated again: a silent no-op that
    // still dirtied the preference). The column lands by itself once the
    // space allows, or via a later restore in a roomy window.
    if (restoreSpaceFormRef.current === 'overlay') {
      setNavigatorOverlayOpen(true)
      return
    }
    // Space allows the column: land it (rule 05 — back to 'auto', never
    // pinned; the form follows space).
    setSessionListLayoutMode('auto')
    storage.set(storage.KEYS.sessionListLayoutMode, 'auto')
    setNavigatorOverlayOpen(false)
    if (typeof newWidth === 'number' && Number.isFinite(newWidth)) {
      // 复查 P2-1: clamp the restored width to what fits beside the sidebar
      // (and the pane's yielded 240 floor) while the conversation keeps its
      // global 360px floor — an oversized width must not squeeze the chat.
      const maxWidth = resolveSessionListRestoreMaxWidth({
        shellWidth: restoreShellWidthRef.current,
        rightPaneOpen: restoreRightPaneOpenRef.current,
        sidebarColumnPx: restoreSidebarColumnPxRef.current,
        chromePx: PANEL_EDGE_INSET * 2 + PANEL_GAP,
      })
      const clamped = clampSessionListWidth(Math.min(newWidth, maxWidth))
      sessionListLatestWidthRef.current = clamped
      setSessionListWidth(clamped)
      storage.set(storage.KEYS.sessionListWidth, clamped)
    }
  }, [clearSessionListHoverTimers])

  const handleRestoreSessionList = useCallback(() => {
    restoreSessionList()
  }, [restoreSessionList])

  const handleSetSessionListPinned = useCallback((next: boolean) => {
    if (next) restoreSessionList()
    else collapseSessionList()
  }, [restoreSessionList, collapseSessionList])

  // Toggling the classification sidebar column (POO-398 规则 01: the navigator
  // header button's column-mode action — state-paired 收起/打开分类导航 copy).
  // In overlay mode the navigator header button opens the left sidebar column
  // first (see resolveNavigatorToggleAction), after which this toggles S1.
  // Declared ABOVE handleToggleSessionList so the ⌘. handler can delegate to
  // it (the old inline flip copy existed only as a TDZ workaround).
  const toggleSidebarColumn = useCallback(() => {
    if (isSidebarAndNavigatorHidden) return
    // POO-207: on an enterprise project tab the toggle rides the tab-scoped
    // override (POO-207 collapse default above) — the persisted workspace
    // preference stays put and the pre-entry visibility returns with the tab.
    // 复查 P2-2: the flip direction follows the DERIVED visibility — when the
    // space yield currently hides the column while the stored intent still
    // says visible, a toggle must RE-ASK for the column (wantVisible true)
    // instead of inverting the stored value into hidden, which would keep the
    // column hidden even after the window widens.
    const wantVisible = !isAssistantSidebarVisible
    if (projectTabSidebarOverride !== null) {
      setProjectTabSidebarOverride(wantVisible)
      return
    }
    setIsSidebarVisible(wantVisible)
  }, [isSidebarAndNavigatorHidden, isAssistantSidebarVisible, projectTabSidebarOverride, setProjectTabSidebarOverride])

  const handleToggleNavigatorOverlay = useCallback(() => {
    clearSessionListHoverTimers()
    setNavigatorOverlayOpen(v => !v)
  }, [clearSessionListHoverTimers])
  const handleNavigatorOverlayClose = useCallback(() => {
    clearSessionListHoverTimers()
    setNavigatorOverlayOpen(false)
  }, [clearSessionListHoverTimers])

  // POO-434 U3 (Q16-A): the yield-band main switch toggles the category
  // navigation overlay. It is preference-free in both directions: the stored
  // sub-state (ON or OFF) never gates it and NO preference is written — the
  // overlay is transient; the column returns by itself once the window widens
  // (the close effect below). The
  // floating session list never coexists with it (sidebarAsOverlay requires
  // !navigatorAsOverlay); the explicit navigator close keeps that invariant
  // total across mode flips.
  // POO-434 复审 S1: opening it also moves DOM focus into the sidebar zone
  // once the slide-in settles — the same deferred-focus contract as the
  // session overlay (350ms spring; PanelStackContainer lifts `inert` on
  // open). The deferred focus reads a ref so a re-close inside the window
  // never lands focus in a hidden layer.
  const categoryNavOverlayOpenRef = React.useRef(categoryNavOverlayOpen)
  React.useEffect(() => {
    categoryNavOverlayOpenRef.current = categoryNavOverlayOpen
  }, [categoryNavOverlayOpen])
  const categoryNavFocusTimerRef = React.useRef<number | null>(null)
  React.useEffect(() => () => {
    if (categoryNavFocusTimerRef.current !== null) window.clearTimeout(categoryNavFocusTimerRef.current)
  }, [])
  const handleToggleCategoryNavOverlay = useCallback(() => {
    if (isSidebarAndNavigatorHidden || isAutoCompact || navigatorAsOverlay) return
    setNavigatorOverlayOpen(false)
    const next = !categoryNavOverlayOpen
    setCategoryNavOverlayOpen(next)
    if (next) {
      if (categoryNavFocusTimerRef.current !== null) window.clearTimeout(categoryNavFocusTimerRef.current)
      categoryNavFocusTimerRef.current = window.setTimeout(() => {
        categoryNavFocusTimerRef.current = null
        if (categoryNavOverlayOpenRef.current) focusZone('sidebar', { intent: 'keyboard' })
      }, 350)
    }
  }, [isSidebarAndNavigatorHidden, isAutoCompact, navigatorAsOverlay, categoryNavOverlayOpen, focusZone])

  // POO-398 规则 08 (Q8-A): ⌘. is ALWAYS the classification sidebar switch.
  // In overlay mode it opens the left sidebar (restore — in the overlay form
  // that summons the floating list, 复查 P2-1); in the yield band it rides the
  // SAME category-overlay branch as the main switch (复审收尾: the stored ask
  // can never land there — the sidebar-ASKED derivation hosts no column — and
  // the old toggleSidebarColumn flip either wrote the preference while
  // nothing appeared (preference OFF) or was a silent no-op (preference ON));
  // in a hosting column it flips S1 in place via toggleSidebarColumn.
  // Declared AFTER handleToggleCategoryNavOverlay (TDZ order — same reason
  // toggleSidebarColumn above is declared before this).
  const handleToggleSessionList = useCallback(() => {
    if (isAutoCompact || isSidebarAndNavigatorHidden) return
    if (navigatorAsOverlay) {
      restoreSessionList()
      return
    }
    if (!sidebarAskedSpaceDecision.sidebarColumnVisible) {
      handleToggleCategoryNavOverlay()
      return
    }
    toggleSidebarColumn()
  }, [isAutoCompact, isSidebarAndNavigatorHidden, navigatorAsOverlay, restoreSessionList, sidebarAskedSpaceDecision.sidebarColumnVisible, handleToggleCategoryNavOverlay, toggleSidebarColumn])

  const handleCategoryNavOverlayClose = useCallback(() => {
    setCategoryNavOverlayOpen(false)
  }, [])

  const handleSessionListHoverEnter = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current)
      hoverCloseTimerRef.current = null
    }
    if (!navigatorAsOverlay || navigatorOverlayOpenRef.current) return
    if (hoverOpenTimerRef.current !== null) return
    hoverOpenTimerRef.current = window.setTimeout(() => {
      hoverOpenTimerRef.current = null
      setNavigatorOverlayOpen(true)
    }, SESSION_LIST_HOVER_OPEN_DELAY_MS)
  }, [navigatorAsOverlay])

  const handleSessionListHoverLeave = useCallback(() => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current)
      hoverOpenTimerRef.current = null
    }
    if (!navigatorAsOverlay || isOverlayDraggingRef.current) return
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current)
    }
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null
      if (isOverlayDraggingRef.current || hasOpenOverlayExcluding(SESSION_LIST_OVERLAY_LAYER_ID)) return
      setNavigatorOverlayOpen(false)
    }, SESSION_LIST_HOVER_CLOSE_DELAY_MS)
  }, [navigatorAsOverlay])

  const handleNavigatorOverlayDraggingChange = useCallback((dragging: boolean) => {
    isOverlayDraggingRef.current = dragging
    if (dragging) {
      clearSessionListHoverTimers()
    }
  }, [clearSessionListHoverTimers])

  // POO-398 规则 05/07 (LSB-10): the floating overlay's right-edge drag only
  // adjusts the width — live clamp during the drag, persist on release. No
  // restore/pin side effects (the ≥40px restore is retired).
  const handleNavigatorOverlayWidthChange = useCallback((width: number) => {
    const clamped = clampSessionListWidth(width)
    sessionListLatestWidthRef.current = clamped
    setSessionListWidth(clamped)
  }, [])

  const handleNavigatorOverlayResizeEnd = useCallback(() => {
    storage.set(storage.KEYS.sessionListWidth, sessionListLatestWidthRef.current)
  }, [])

  const handleToggleSidebar = useCallback(() => {
    // POO-398 复查 P1-2: focused windows (?focused=true) and auto-compact own
    // no left region at all — ⌘B must be a no-op there, never a preference
    // write (aligns with toggleSidebarColumn's guard; without it ⌘B would
    // persist 'collapsed' from a surface that cannot show the list back).
    if (isSidebarAndNavigatorHidden || isAutoCompact) return
    // POO-398 规则 08 (Q8-A): ⌘B is ALWAYS show/hide of the LEFT SIDEBAR —
    // in overlay mode it summons or dismisses the floating overlay; in
    // column mode it collapses the left region (space rules bring the column
    // back; the pinned concept is retired, rule 05).
    if (navigatorAsOverlay) {
      handleToggleNavigatorOverlay()
      return
    }
    collapseSessionList()
  }, [isSidebarAndNavigatorHidden, isAutoCompact, navigatorAsOverlay, handleToggleNavigatorOverlay, collapseSessionList])

  useAssistantViewActions(handleToggleSidebar, handleToggleSessionList)

  useEffect(() => () => {
    clearSessionListHoverTimers()
  }, [clearSessionListHoverTimers])

  // POO-221 D7 / POO-249: leaving overlay mode (pin, wider window, focused window)
  // retires an open overlay and cancels any pending hover timers.
  useEffect(() => {
    if (!navigatorAsOverlay) {
      clearSessionListHoverTimers()
      isOverlayDraggingRef.current = false
      setNavigatorOverlayOpen(false)
    }
  }, [navigatorAsOverlay, clearSessionListHoverTimers])

  // POO-434 U3 (Q16-A): the category navigation overlay is transient — the
  // moment the yield band ends (the derivation hosts the sidebar column again,
  // i.e. the window widened) the overlay closes and the column is back. It
  // also closes when the navigator itself becomes the floating overlay (the
  // switch reverts to restore mode) or the shell enters compact/focused modes
  // where the switch cannot summon it. The yield band reads the sidebar-ASKED
  // derivation (复审 H1: the preference-real derivation claims a hosted column
  // while the preference is OFF — keying the close on it would slam the
  // overlay shut the moment it opened).
  useEffect(() => {
    if (navigatorAsOverlay || isAutoCompact || effectiveSidebarAndNavigatorHidden || sidebarAskedSpaceDecision.sidebarColumnVisible) {
      setCategoryNavOverlayOpen(false)
    }
  }, [navigatorAsOverlay, isAutoCompact, effectiveSidebarAndNavigatorHidden, sidebarAskedSpaceDecision.sidebarColumnVisible])

  // POO-221 D7: selecting a session (navigation from the floating list) closes
  // the overlay. Guarded by a prev-value ref so the effect only reacts to an
  // actual selection CHANGE — re-running on open would slam it shut instantly.
  const prevSelectedSessionRef = React.useRef<string | null>(session.selected)
  useEffect(() => {
    const prev = prevSelectedSessionRef.current
    prevSelectedSessionRef.current = session.selected
    if (prev !== session.selected && navigatorAsOverlay && navigatorOverlayOpen) {
      setNavigatorOverlayOpen(false)
    }
  }, [session.selected, navigatorAsOverlay, navigatorOverlayOpen])

  // Panel focus navigation (CMD+SHIFT+[ / ])
  const focusNextPanel = useSetAtom(focusNextPanelAtom)
  const focusPrevPanel = useSetAtom(focusPrevPanelAtom)
  useAction('panel.focusNext', focusNextPanel, { enabled: () => panelCount > 1 })
  useAction('panel.focusPrev', focusPrevPanel, { enabled: () => panelCount > 1 })

  // New chat
  useAction('app.newChat', () => handleNewChat())
  useAction('app.newChatInPanel', () => handleNewChat(true))

  // Settings — POO-125 / POO-392: the shortcut TOGGLES the singleton settings
  // tab (⌘, with the tab already active hands the previous tab back).
  // 复查 A3: the toggle wins whenever the settings TAB is active — the Polo
  // route handback below would swallow it (navigate() fires but the settings
  // tab stays active, so ⌘, reads dead). POO-392 fix2 (D1): while a NON-
  // settings tab is active AND a settings route still sits inside the
  // possibly-hidden Polo surface (the assistant-scope hand-off also produces
  // those routes, not just stale
  // pre-POO-392 entries), ⌘, does BOTH steps: hand the assistant view back
  // (navigate allSessions, so the Polo surface keeps no settings route) AND
  // run the toggle entry — the user always lands on the settings tab or back
  // on their previous tab, and no settings route lingers inside the Polo
  // surface. Minimal hosts without the toggle entry degrade to the plain
  // open semantics.
  useAction('app.settings', () => {
    if (shellActiveTab.type === 'settings') {
      (onOpenSettingsToggle ?? onOpenSettings)()
      return
    }
    if (isSettingsNavigation(navState)) {
      navigate(routes.view.allSessions())
      ;(onOpenSettingsToggle ?? onOpenSettings)()
      return
    }
    (onOpenSettingsToggle ?? onOpenSettings)()
  })

  // Keyboard shortcuts
  useAction('app.keyboardShortcuts', onOpenKeyboardShortcuts)

  // New window — POO-117: shared helper owns the in-flight guard and the
  // failure toast, same outcome as the avatar-menu entry.
  useAction('app.newWindow', () => { void requestNewMainWindow() })

  // Quit (note: also handled by native menu on macOS)
  useAction('app.quit', () => window.electronAPI.menuQuit())

  // History navigation — POO-392 U3: it follows the ACTIVE TAB. While the
  // home tab is active, "back"/"forward" walk the ClientPage route stack
  // (the home surface's own history); every other tab keeps the
  // conversation-history navigation.
  useAction('nav.goBack', () => {
    if (shellActiveTab.type === 'home') {
      // The route stack's root is home itself — back() at the root is a
      // no-op, so this is safe to press anywhere on the home surface.
      clientPage?.back()
      return
    }
    goBack()
  })
  useAction('nav.goForward', () => {
    if (shellActiveTab.type === 'home') {
      // ClientPageContext publishes no forward walk — its stack can only be
      // truncated/popped, never re-walked. Forward on the home tab is a
      // deliberate no-op.
      return
    }
    goForward()
  })

  // History navigation (arrow key alternatives)
  useAction('nav.goBackAlt', goBack)
  useAction('nav.goForwardAlt', goForward)

  // Search match navigation (CMD+G next, CMD+SHIFT+G prev)
  useAction('chat.nextSearchMatch', () => chatDisplayRef.current?.goToNextMatch(), {
    enabled: () => searchActive && (chatMatchInfo.count ?? 0) > 0
  })
  useAction('chat.prevSearchMatch', () => chatDisplayRef.current?.goToPrevMatch(), {
    enabled: () => searchActive && (chatMatchInfo.count ?? 0) > 0
  })

  // ESC to stop processing - requires double-press within 1 second
  // First press shows warning overlay, second press interrupts
  // In multi-panel, targets the focused panel's session
  useAction('chat.stopProcessing', () => {
    if (effectiveSessionId) {
      const meta = sessionMetaMap.get(effectiveSessionId)
      if (meta?.isProcessing) {
        // handleEscapePress returns true on second press (within timeout)
        const shouldInterrupt = handleEscapePress()
        if (shouldInterrupt) {
          window.electronAPI.cancelProcessing(effectiveSessionId, false).catch(err => {
            console.error('[AppShell] Failed to cancel processing:', err)
          })
        }
      }
    }
  }, {
    // Only active when no overlay is open and session is processing
    // Overlays (dialogs, menus, popovers, etc.) should handle their own Escape
    enabled: () => {
      if (hasOpenOverlay()) return false
      if (!effectiveSessionId) return false
      const meta = sessionMetaMap.get(effectiveSessionId)
      return meta?.isProcessing ?? false
    }
  }, [effectiveSessionId, handleEscapePress])

  // Theme toggle (CMD+SHIFT+A)
  useAction('app.toggleTheme', () => setMode(resolvedMode === 'dark' ? 'light' : 'dark'))

  // POO-326 U2: global zoom shortcuts (⌘/Ctrl + =, -, 0). The handlers reuse
  // the same main-process RPC as the menu entries, so the step size is the
  // shared one in main/window-zoom.ts. Gated off on macOS (native menu-bar
  // roles stay the single responder) and WebUI (browser owns its zoom).
  useAction('view.zoomIn', () => { void window.electronAPI.menuZoomIn() }, {
    enabled: () => canHandleZoomShortcuts
  })
  useAction('view.zoomOut', () => { void window.electronAPI.menuZoomOut() }, {
    enabled: () => canHandleZoomShortcuts
  })
  useAction('view.zoomReset', () => { void window.electronAPI.menuZoomReset() }, {
    enabled: () => canHandleZoomShortcuts
  })

  // Global paste listener for file attachments
  // Fires when Cmd+V is pressed anywhere in the app (not just textarea)
  React.useEffect(() => {
    const handleGlobalPaste = (e: ClipboardEvent) => {
      // Skip if a dialog or menu is open
      if (document.querySelector('[role="dialog"], [role="menu"]')) {
        return
      }

      // Skip if there are no files in the clipboard
      const files = e.clipboardData?.files
      if (!files || files.length === 0) return

      // Skip if the active element is an input/textarea/contenteditable (let it handle paste directly)
      const activeElement = document.activeElement as HTMLElement | null
      if (
        activeElement?.tagName === 'TEXTAREA' ||
        activeElement?.tagName === 'INPUT' ||
        activeElement?.isContentEditable
      ) {
        return
      }

      // Prevent default paste behavior
      e.preventDefault()

      // Dispatch custom event for FreeFormInput to handle (target focused session only)
      const filesArray = Array.from(files)
      const targetSessionId = focusedSessionId ?? session.selected
      if (!targetSessionId) return
      window.dispatchEvent(new CustomEvent('craft:paste-files', {
        detail: { files: filesArray, sessionId: targetSessionId }
      }))
    }

    document.addEventListener('paste', handleGlobalPaste)
    return () => document.removeEventListener('paste', handleGlobalPaste)
  }, [focusedSessionId, session.selected])

  // POO-398 复查 P2-2 + P3 (S1 下限语义): the S1 column width bands — the
  // live drag collapses below SESSION_LIST_COLLAPSE_THRESHOLD (140px = the
  // preview trigger, shared with the session-list sash); a collapse release
  // restores the pre-drag width clamped into [SIDEBAR_RESTORE_MIN_WIDTH,
  // SIDEBAR_DRAG_DESIGN_MAX_WIDTH] so the column reopens at a usable width.
  // SIDEBAR_DRAG_DESIGN_MAX_WIDTH is also the drag's design cap — the
  // space-derived cap (P2-2) can only narrow it, never widen.
  const SIDEBAR_RESTORE_MIN_WIDTH = 180
  const SIDEBAR_DRAG_DESIGN_MAX_WIDTH = 320
  // 复审 P3 (对称钳制): both left sashes cap at the space-derived max — the S1
  // drag passes the session-list column as the OTHER column, the session-list
  // drag passes the sidebar column, so widening either can never demote the
  // other mid-drag. Each passes 0 when the other column is not showing as a
  // column (overlay form) — it occupies no layout width then.
  const sidebarDragMaxWidth = resolveLeftColumnDragMaxWidth({
    shellWidth,
    otherColumnPx: isSessionListColumnVisible ? sessionListWidth + PANEL_GAP : 0,
    chromePx: PANEL_EDGE_INSET * 2 + PANEL_GAP,
    rightPaneOpen: hasRightPane,
    designMaxWidth: SIDEBAR_DRAG_DESIGN_MAX_WIDTH,
  })
  const sessionListDragMaxWidth = resolveLeftColumnDragMaxWidth({
    shellWidth,
    otherColumnPx: isAssistantSidebarVisible ? sidebarWidth + PANEL_GAP : 0,
    chromePx: PANEL_EDGE_INSET * 2 + PANEL_GAP,
    rightPaneOpen: hasRightPane,
    designMaxWidth: SESSION_LIST_MAX_WIDTH,
  })

  // Resize effect for sidebar, session list, browser host lane, and metadata right sidebar.
  React.useEffect(() => {
    if (!isResizing) return

    const handleMouseMove = (e: MouseEvent) => {
      if (isResizing === 'sidebar') {
        // POO-398 规则 07 (Q7-A) + 复查 P3 (S1 下限统一): the drag's lower band
        // is SESSION_LIST_COLLAPSE_THRESHOLD (140px) — below it the drag
        // becomes a live-narrow collapse preview: the column narrows
        // following the pointer and dims; releasing folds S1 (the
        // session-list sash pattern). The upper cap is the space-derived
        // width (复查 P2-2, capped at the 320px design max) so dragging wider
        // can never demote another column mid-drag.
        if (e.clientX < SESSION_LIST_COLLAPSE_THRESHOLD) {
          if (!sidebarCollapsePreviewRef.current) {
            sidebarCollapsePreviewRef.current = true
            setSidebarCollapsePreview(true)
          }
          setSidebarWidth(Math.max(e.clientX, 48))
        } else {
          if (sidebarCollapsePreviewRef.current) {
            sidebarCollapsePreviewRef.current = false
            setSidebarCollapsePreview(false)
          }
          setSidebarWidth(Math.min(Math.max(e.clientX, SESSION_LIST_COLLAPSE_THRESHOLD), Math.max(SESSION_LIST_COLLAPSE_THRESHOLD, sidebarDragMaxWidth)))
        }
        if (resizeHandleRef.current) {
          const rect = resizeHandleRef.current.getBoundingClientRect()
          setSidebarHandleY(e.clientY - rect.top)
        }
      } else if (isResizing === 'session-list') {
        const offset = isAssistantSidebarVisible ? sidebarWidth : 0
        const rawWidth = e.clientX - offset
        // 复审 P3: the mirror space cap — dragging the list wider cannot
        // squeeze the S1 column (or the chat floor) out mid-drag.
        const drag = resolveSessionListDrag(rawWidth, Math.max(SESSION_LIST_COLLAPSE_THRESHOLD, sessionListDragMaxWidth))
        if (drag.collapsePreview) {
          if (!sessionListCollapsePreviewRef.current) {
            sessionListCollapsePreviewRef.current = true
            setSessionListCollapsePreview(true)
          }
        } else {
          if (sessionListCollapsePreviewRef.current) {
            sessionListCollapsePreviewRef.current = false
            setSessionListCollapsePreview(false)
          }
          sessionListLatestWidthRef.current = drag.width
          setSessionListWidth(drag.width)
        }
        if (sessionListHandleRef.current) {
          const rect = sessionListHandleRef.current.getBoundingClientRect()
          setSessionListHandleY(e.clientY - rect.top)
        }
      }
    }

    const handleMouseUp = () => {
      if (isResizing === 'sidebar') {
        // POO-398 规则 07 (Q7-A): releasing a collapse drag folds the
        // classification sidebar (S1, override-aware inline flip) and
        // restores the pre-drag width for future expands — clamped into the
        // restore band [180, 320] (复查 P3: distinct from the 140px live-drag
        // preview trigger above, so the reopened column is never a sliver).
        if (sidebarCollapsePreviewRef.current) {
          sidebarCollapsePreviewRef.current = false
          setSidebarCollapsePreview(false)
          const restoredWidth = Math.min(Math.max(sidebarDragStartWidthRef.current, SIDEBAR_RESTORE_MIN_WIDTH), SIDEBAR_DRAG_DESIGN_MAX_WIDTH)
          setSidebarWidth(restoredWidth)
          storage.set(storage.KEYS.sidebarWidth, restoredWidth)
          if (effectiveSidebarVisible) {
            if (projectTabSidebarOverride !== null) setProjectTabSidebarOverride(false)
            else setIsSidebarVisible(false)
          }
        } else {
          storage.set(storage.KEYS.sidebarWidth, sidebarWidth)
        }
        setSidebarHandleY(null)
      } else if (isResizing === 'session-list') {
        const outcome = resolveSessionListDragEnd({
          collapsePreview: sessionListCollapsePreviewRef.current,
          startWidth: sessionListDragStartWidthRef.current,
          latestWidth: sessionListLatestWidthRef.current,
        })
        if (outcome.action === 'collapse') {
          setSessionListWidth(outcome.restoredWidth)
          sessionListCollapsePreviewRef.current = false
          setSessionListCollapsePreview(false)
          collapseSessionList()
        } else {
          storage.set(storage.KEYS.sessionListWidth, outcome.width)
        }
        setSessionListHandleY(null)
      }
      setIsResizing(null)
    }

    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)

    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
    }
  }, [
    isResizing,
    sidebarWidth,
    sidebarDragMaxWidth,
    sessionListDragMaxWidth,
    isAssistantSidebarVisible,
    collapseSessionList,
    effectiveSidebarVisible,
    projectTabSidebarOverride,
    setProjectTabSidebarOverride,
  ])

  // Spring transition config - shared between sidebar and header
  // Critical damping (no bounce): damping = 2 * sqrt(stiffness * mass)
  const springTransition = {
    type: "spring" as const,
    stiffness: 600,
    damping: 49,
  }

  // Use session metadata from Jotai atom (lightweight, no messages)
  // This prevents closures from retaining full message arrays
  const sessionMetaMap = useAtomValue(sessionMetaMapAtom)
  const setSessionMetaMap = useSetAtom(sessionMetaMapAtom)

  const hasPendingPrompt = React.useCallback((sessionId: string) => {
    return (pendingPermissions.get(sessionId)?.length ?? 0) > 0
      || pendingQuestions.has(sessionId)
  }, [pendingPermissions, pendingQuestions])

  // Session list "waiting for answer" marker (request_user_input)
  const hasPendingQuestion = React.useCallback((sessionId: string) => {
    return pendingQuestions.has(sessionId)
  }, [pendingQuestions])

  // Reload skills when active session's workingDirectory changes (for project-level skills)
  // Skills are loaded from: global (~/.agents/skills/), workspace, and project ({workingDirectory}/.agents/skills/)
  const activeSessionWorkingDirectory = session.selected
    ? sessionMetaMap.get(session.selected)?.workingDirectory
    : undefined
  // A change event is only an invalidation signal. Re-read the complete list
  // using the active session directory so project-level Skills keep priority.
  React.useEffect(() => {
    const cleanup = window.electronAPI.onSkillsChanged((workspaceId) => {
      if (workspaceId !== activeWorkspaceId) return
      window.electronAPI.getSkills(
        activeWorkspaceId,
        activeSessionWorkingDirectory,
      ).then(loaded => {
        setSkills(loaded || [])
      }).catch(err => {
        console.error('[Chat] Failed to refresh skills:', err)
      })
    })
    return cleanup
  }, [activeWorkspaceId, activeSessionWorkingDirectory])
  React.useEffect(() => {
    if (!activeWorkspaceId) return
    window.electronAPI.getSkills(activeWorkspaceId, activeSessionWorkingDirectory).then((loaded) => {
      setSkills(loaded || [])
    }).catch(err => {
      console.error('[Chat] Failed to load skills:', err)
      reportTargetProjectionFailure({ source: 'skills', message: String(err) })
    })
  }, [activeWorkspaceId, activeSessionWorkingDirectory])

  // Filter session metadata by active workspace
  // Also exclude hidden sessions (mini-agent sessions) from all counts and lists
  // For remote workspaces, sessions have the remote workspace ID (not the local one),
  // so we match against both the local and remote workspace IDs.
  // POO-265 U4b: the browser AREA sync lives HERE — in the always-mounted
  // shell, above the right pane — so area broadcasts keep filling the mirror
  // (openUrl creates tabs while the pane is closed) and take-over support is
  // reported for the current conversation even before the pane mounts. The
  // surviving browserPane event surface (instance mirror for the active tab's
  // nav state, picker outcomes, download toasts) mounts at the same layer.
  const browserArea = useBrowserAreaSync({
    currentSessionId: session.selected ?? null,
    activeWorkspaceId: activeWorkspaceId ?? null,
    remoteWorkspaceId: remoteWorkspaceId ?? null,
  })
  useBrowserPaneEvents({
    currentSessionId: session.selected ?? null,
    activeWorkspaceId: activeWorkspaceId ?? null,
    remoteWorkspaceId: remoteWorkspaceId ?? null,
    onSelectSession: navigateToSession,
  })
  // D3/D8 switch target: register the workspace's current conversation so
  // link opens and the assistant tab's first-use presentation expand HERE.
  React.useEffect(() => {
    if (!session.selected) return
    void browserArea.setActiveSession(session.selected)
  }, [browserArea, session.selected])
  // POO-368 U2 (rule 02 C): the popout RETURN visibility — owning surface
  // keeps the existing presentation; a return initiated on a foreign surface
  // (首页 / 别的项目 / 空间应用) lands silently (the suspension channel keeps
  // the tabs parked) with a toast + 「前往」 action. Mounted HERE because the
  // pane itself is unmounted while its area is carried.
  useRightPaneReturnVisibility({
    currentSessionId: session.selected ?? null,
    activeWorkspaceId: activeWorkspaceId ?? null,
    remoteWorkspaceId: remoteWorkspaceId ?? null,
    navigateToSession,
    activateProjectTab: (tabId) => store.set(activateTabAtom, tabId),
    expandArea: (sessionId) => { void browserArea.setCollapsed(sessionId, false) },
  })
  // POO-265 U6 / Spec D7 (decision H): the narrow layout carries the current
  // conversation's browser area in its standalone window (AUTO pop-out, never
  // stealing focus); widening returns AUTO carriers; switching conversations
  // the auto carrier follows. Manual carriers are never touched. The signal is
  // the same isAutoCompact shell-container width that already unmounts the pane.
  useBrowserAreaNarrowLayout({
    isAutoCompact,
    currentSessionId: session.selected ?? null,
    activeWorkspaceId: activeWorkspaceId ?? null,
    remoteWorkspaceId: remoteWorkspaceId ?? null,
    sync: browserArea,
  })
  // POO-398 规则 06 (Q6-A / LSB-03) + 复查 P1-1/P2-N1: the yield chain's last
  // step — when even the right pane narrowed to its 240px floor cannot keep
  // the conversation floor, the pane folds to its header entry with a toast.
  // The left columns stay and the main switch remains visible (no auto-hide:
  // the 「点击后无恢复按钮」state is gone).
  // One fold per pressure EPISODE, and the episode state machine
  // (resolveRightPaneYieldEpisode) re-arms on a NEW pressure event: a session
  // switch, an S1 preference change, or the hard 360px floor about to break —
  // a width key alone muted every later event at the same width (P2-N1).
  // Within the SAME episode (same session, same S1 preference, same width
  // band) a manual re-expand is not fought, the toast fires at most once and
  // only after the fold lands (P1-3: gated on the resolved area flag).
  // 终审 P2: the surface key carries NO live column widths — a sash drag or an
  // overlay-edge drag flipping the key every mousemove would fire fold IPC +
  // toast mid-gesture; column-width pressure is covered by the width key,
  // the pressure band and the hard-floor rule instead.
  const rightPaneYieldRef = React.useRef(false)
  const rightPaneYieldEpisodeWidthRef = React.useRef(0)
  const rightPaneYieldEpisodeKeyRef = React.useRef('')
  // 终审 P2 in-flight guard: while a fold IPC is unresolved the state machine
  // never re-fires — mid-gesture key flips and dev StrictMode double
  // invocation cannot stack a second fold.
  const rightPaneFoldInFlightRef = React.useRef(false)
  React.useEffect(() => {
    // 终审 P2: the surface identity — session + S1 on/off preference only.
    // Column WIDTHS are deliberately absent: they change continuously under
    // a drag, and the pressure they create is judged by the width key / band
    // / hard-floor inputs instead.
    const rightPaneYieldSurfaceKey = `${session.selected ?? ''}|${effectiveSidebarVisible}`
    // Hard floor breaking: even the pane at its 240 floor cannot keep the
    // GLOBAL 360px conversation floor beside the REAL left columns (终审 P1).
    const rightPaneHardFloorBreaking = shellWidth > 0
      && shellWidth - RIGHT_PANE_MIN_WIDTH - preferredLeftColumnsPx < MIN_CHAT_WIDTH
    const episode = resolveRightPaneYieldEpisode({
      compact: isAutoCompact,
      armed: rightPaneYieldRef.current,
      episodeWidth: rightPaneYieldEpisodeWidthRef.current,
      episodeKey: rightPaneYieldEpisodeKeyRef.current,
      surfaceKey: rightPaneYieldSurfaceKey,
      shellWidth,
      pressureBand: rightPanePressureBand,
      hardFloorBreaking: rightPaneHardFloorBreaking,
      mustCollapse: spaceDecision.rightPaneMustCollapse,
      hasSession: Boolean(session.selected),
      // 复查 P1-3: the derivation only arms this for a foldable pane (an open
      // browser AREA) — a pure file-preview slot never reaches the fold, and
      // an already-collapsed area is not folded a second time.
      areaCollapsed: sessionBrowserArea?.info.collapsed ?? false,
      foldPending: rightPaneFoldInFlightRef.current,
    })
    rightPaneYieldRef.current = episode.armed
    rightPaneYieldEpisodeWidthRef.current = episode.episodeWidth
    rightPaneYieldEpisodeKeyRef.current = episode.episodeKey
    if (episode.fold && session.selected) {
      rightPaneFoldInFlightRef.current = true
      void browserArea.setCollapsed(session.selected, true).then((area) => {
        // 复查 P1-3: the toast confirms a fold that actually LANDED — a
        // resolve without the collapsed flag (the area vanished mid-flight)
        // stays mute. The episode flag holds either way, so the toast cannot
        // repeat within the episode.
        if (area?.collapsed) toast.info(t('navigator.space.yieldHint'))
      }).finally(() => {
        rightPaneFoldInFlightRef.current = false
      })
    }
  }, [
    isAutoCompact,
    rightPanePressureBand,
    shellWidth,
    preferredLeftColumnsPx,
    effectiveSidebarVisible,
    spaceDecision.rightPaneMustCollapse,
    session.selected,
    sessionBrowserArea,
    browserArea,
    t,
  ])
  // POO-205 §10: while a PROJECT tab is active, the sidebar shows ONLY that
  // project's conversations — every conversation in the strip belongs to the
  // project whose name the tab carries. activeProject is null for home /
  // personal-chat / webapp tabs (driven by ProjectTabActiveProjectBridge).
  const activeProject = useSyncExternalStore(subscribeActiveProject, getActiveProjectRaw)
  // POO-205 C8 (R7): an ENTERPRISE project tab re-skins the sidebar as the
  // PROJECT — the identity header (name/purpose/members/settings) replaces
  // the workspace-global rows (sources/skills/automations/settings), which
  // are workspace data and can never create a session from here. The
  // personal space (and every other tab) keeps the unified sidebar untouched.
  // POO-207: the tab also opens with the sidebar collapsed (the override near
  // the sidebar-visibility state) and its header lost the 「新建会话」 button —
  // the navigator header owns new-session since POO-202.
  const handleProjectSaved = useCallback((fresh: { name: string; purpose?: string; instructions?: string; fileEditPolicy?: ProjectFileEditPolicy | null; myRole: 'owner' | 'manager' | 'member' }) => {
    // C9 (R12): a successful save BROADCASTS the fresh snapshot — the
    // directory-event bridge refreshes EVERY open tab carrying the project
    // (title included, background tabs too) and the active-project ref;
    // focus never moves, no tab is created. A failed save never reaches this
    // callback (ProjectSettingsView calls onSaved only on success).
    // onSaved does not carry the identity fields, so they ride the active
    // tab's payload — the tab hosting the settings dialog IS that project.
    const carried = shellActiveTab.project
    if (!carried?.projectId) return
    publishProjectUpdated({
      id: carried.projectId,
      name: fresh.name,
      ...(fresh.purpose ? { purpose: fresh.purpose } : {}),
      ...(fresh.instructions ? { instructions: fresh.instructions } : {}),
      // POO-269 D11: absent for a personal project's tab payload.
      ...(carried.organizationEnterpriseId !== undefined
        ? { organizationEnterpriseId: carried.organizationEnterpriseId }
        : {}),
      // POL-379 (POO-358): a policy-only save must reach the open tabs and
      // the active ref (the file page's read-only face follows it live).
      ...(fresh.fileEditPolicy !== undefined ? { fileEditPolicy: fresh.fileEditPolicy } : {}),
      organizationProductSpaceId: carried.organizationProductSpaceId,
      myRole: fresh.myRole,
    })
    // POO-358 review fix (M1, PFC-10): the settings save is the PRODUCTION
    // trigger for the reverse policy switch (managers → everyone). The
    // broadcast above refreshes tabs + the active ref; the shared capability
    // store must be invalidated too, so the mounted file page and the
    // conversation refetch NOW and the write entries come back without
    // waiting out the 60s TTL. (The forward switch needs no special trigger:
    // the next pc_forbidden write invalidates — PFC-09.)
    if (activeProject?.projectId === carried.projectId && activeWorkspaceId) {
      invalidateProjectCapabilities({
        accountId: activeProject.accountId,
        workspaceId: activeWorkspaceId,
        productSpaceId: carried.organizationProductSpaceId,
        projectId: carried.projectId,
      })
    }
  }, [shellActiveTab, activeProject, activeWorkspaceId])
  /** C8 (R7): the sidebar trim is a no-op everywhere except an enterprise
   * project tab — the unified list passes through untouched there.
   * POO-253 v2: `reviewsItem` (when present) is inserted after
   * nav:projectSkills by the whitelist trim itself. */
  const trimSidebarForProjectTab = useCallback((items: SidebarEntry[], reviewsItem?: SidebarEntry) => (
    isProjectTab ? projectTabSidebarItems(items, { reviewsItem }) : items
  ), [isProjectTab])

  // POO-253: Enterprise project tab dedicated skills view state (does not enter
  // the personal-space route table). Resets on project or space change.
  // POO-253 v2: the selection is an ID (project skill) or a slug (read-only
  // space skill) — the skill objects derive from the AppShell-owned list, and
  // the main content area overlays the chat panel (detail | review | empty).
  const [projectSkillsViewOpen, setProjectSkillsViewOpen] = useState(false)
  const [selectedProjectSkillId, setSelectedProjectSkillId] = useState<string | null>(null)
  const [selectedSpaceSkillSlug, setSelectedSpaceSkillSlug] = useState<string | null>(null)
  // POO-403 U3: the read-only system skill selected in the skills page
  // (at most one bundled row exists).
  const [selectedSystemSkillSlug, setSelectedSystemSkillSlug] = useState<string | null>(null)
  const [projectSkillsMain, setProjectSkillsMain] = useState<'detail' | 'review'>('detail')
  const [projectSkillsHistoryOpen, setProjectSkillsHistoryOpen] = useState(false)
  const [projectSkillsList, setProjectSkillsList] = useState<ProjectSkill[]>([])
  const [projectSkillsEnablements, setProjectSkillsEnablements] = useState<ProjectSkillEnablement[]>([])
  const [projectSkillsLocalStates, setProjectSkillsLocalStates] = useState<Record<string, ProjectSkillLocalState>>({})
  const [projectSkillsPendingReviewCount, setProjectSkillsPendingReviewCount] = useState(0)
  const [projectSkillsRefreshVersion, setProjectSkillsRefreshVersion] = useState(0)
  // POO-253 v2 (render-review R1-11): monotonic ticket for refreshProjectSkills —
  // a stale response must never overwrite fresher shell state.
  const projectSkillsRefreshSeqRef = useRef(0)
  // POO-293 B3 (P1-B): a「已使用技能」click whose id is not in the current
  // list parks here; the list effect below selects and clears it once a
  // refreshed list contains the id (the click never consumes a refresh's
  // return value — that raced the view-open refresh's ticket and read a
  // stale closure list).
  const [pendingUsedSkillSelect, setPendingUsedSkillSelect] = useState<PendingUsedSkillSelect | null>(null)

  const projectSkillsEnabledCount = useMemo(
    () => countEnabledProjectSkills(projectSkillsList, projectSkillsEnablements),
    [projectSkillsList, projectSkillsEnablements],
  )

  const spaceSkillRows = useMemo(
    () => (isProjectTab ? selectEnterpriseSpaceSkills(skillsWithLiveSafety) : []),
    [isProjectTab, skillsWithLiveSafety],
  )

  // POO-403 U3: the「系统技能」group holds exactly ONE bundled skill
  // (polo-skill-creator) — derived from the same live list the space rows use
  // (loadProductSpaceSkills ships the bundled tier in every ACTIVE space, so
  // read-only / restricted spaces drop it automatically).
  const systemSkillRow = useMemo(
    () => (isProjectTab ? selectSystemSkillRow(skillsWithLiveSafety) : null),
    [isProjectTab, skillsWithLiveSafety],
  )
  const systemSkillRows = useMemo(
    () => (systemSkillRow ? [systemSkillRow] : []),
    [systemSkillRow],
  )

  // POO-253 v2 (render-review R1-1/R1-2): the skills-view selection reduces in
  // ONE pure function — desktop default-selects the first skill, compact never
  // selects (the navigator list stays the tappable surface), and a selection
  // that vanished from the list falls back instead of stranding the view on
  // the wrong empty state. The refs above are reconciled to the reduction by
  // the effect below; the derived objects read the REDUCED selection so a
  // delete lands on the next skill within the same render.
  const resolvedProjectSkillsSelection = useMemo(
    () => resolveProjectSkillsSelection({
      isCompact: isAutoCompact,
      viewOpen: projectSkillsViewOpen,
      selectedProjectSkillId,
      selectedSpaceSkillSlug,
      selectedSystemSkillSlug,
      skills: projectSkillsList,
      spaceSkills: spaceSkillRows,
      systemSkills: systemSkillRows,
    }),
    [isAutoCompact, projectSkillsViewOpen, selectedProjectSkillId, selectedSpaceSkillSlug, selectedSystemSkillSlug, projectSkillsList, spaceSkillRows, systemSkillRows],
  )
  useEffect(() => {
    if (resolvedProjectSkillsSelection.projectSkillId !== selectedProjectSkillId) {
      setSelectedProjectSkillId(resolvedProjectSkillsSelection.projectSkillId)
    }
    if (resolvedProjectSkillsSelection.spaceSkillSlug !== selectedSpaceSkillSlug) {
      setSelectedSpaceSkillSlug(resolvedProjectSkillsSelection.spaceSkillSlug)
    }
    if (resolvedProjectSkillsSelection.systemSlug !== selectedSystemSkillSlug) {
      setSelectedSystemSkillSlug(resolvedProjectSkillsSelection.systemSlug)
    }
  }, [resolvedProjectSkillsSelection, selectedProjectSkillId, selectedSpaceSkillSlug, selectedSystemSkillSlug])

  // Skill objects derive from the list — the detail page never holds a stale copy.
  const selectedProjectSkill = useMemo(
    () => (resolvedProjectSkillsSelection.projectSkillId
      ? projectSkillsList.find((s) => s.id === resolvedProjectSkillsSelection.projectSkillId) ?? null
      : null),
    [resolvedProjectSkillsSelection.projectSkillId, projectSkillsList],
  )
  const selectedSpaceSkill = useMemo(
    () => (resolvedProjectSkillsSelection.spaceSkillSlug
      ? spaceSkillRows.find((s) => s.slug === resolvedProjectSkillsSelection.spaceSkillSlug) ?? null
      : null),
    [resolvedProjectSkillsSelection.spaceSkillSlug, spaceSkillRows],
  )
  // POO-403 U3: the read-only system detail derives from the single bundled row.
  const selectedSystemSkill = useMemo(
    () => (resolvedProjectSkillsSelection.systemSlug ? systemSkillRow : null),
    [resolvedProjectSkillsSelection.systemSlug, systemSkillRow],
  )

  const projectSkillsRosterScope = useMemo(() => {
    // POO-269 D13: the skills-page roster is ENTERPRISE-only — a personal
    // project (no organizationEnterpriseId) never pulls the member wire.
    if (!isProjectTab || !activeProject || activeProject.organizationEnterpriseId === undefined) return null
    return {
      accountId: activeProject.accountId,
      // POO-383 review F6: the unified store key form acct::workspace::space::project.
      workspaceId: activeWorkspaceId ?? undefined,
      productSpaceId: activeProject.organizationProductSpaceId,
      organizationEnterpriseId: activeProject.organizationEnterpriseId,
      projectId: activeProject.projectId,
    }
  }, [isProjectTab, activeProject, activeWorkspaceId])
  const projectSkillsRoster = useCollaborationRoster(projectSkillsRosterScope)
  const projectSkillsViewerRole = activeProject
    ? projectTabViewerRole(activeProject, projectSkillsRoster.viewerRole)
    : null

  const activeProjectSpaceId = activeProject?.organizationProductSpaceId ?? null
  const activeProjectId = activeProject?.projectId ?? null
  const projectSkillsScope = useMemo(() => {
    if (!isProjectTab || !activeProjectSpaceId || !activeProjectId || !activeWorkspaceId) return null
    return {
      workspaceId: activeWorkspaceId,
      productSpaceId: activeProjectSpaceId,
      projectId: activeProjectId,
    }
  }, [isProjectTab, activeProjectSpaceId, activeProjectId, activeWorkspaceId])

  // Roster-backed display names for the list subline + detail meta grid.
  const resolveProjectMemberName = useCallback((accountId: string) => {
    const member = projectSkillsRoster.members.find((m) => m.accountId === accountId)
    return member?.displayName ?? null
  }, [projectSkillsRoster.members])

  /**
   * POO-253 v2 single refresh: `pskillList` + `pskillGetLocalState` in one
   * go — fired when the skills view opens, on window refocus (while open),
   * after the mini-editor popover closes, and after submit / discard /
   * rollback / adopt / reject / copy. Returns the fresh list for callers
   * that need to auto-select a newly created skill.
   */
  const refreshProjectSkills = useCallback(async (): Promise<ProjectSkill[]> => {
    if (!projectSkillsScope) return []
    // POO-253 v2 (render-review R1-11): a response that lost the race (scope
    // switch, newer refresh started) must never overwrite fresher shell state.
    const seq = ++projectSkillsRefreshSeqRef.current
    try {
      const [listRes, localRes] = await Promise.all([
        window.electronAPI.pskillList(projectSkillsScope),
        window.electronAPI.pskillGetLocalState(projectSkillsScope),
      ])
      if (seq !== projectSkillsRefreshSeqRef.current) return projectSkillsList
      setProjectSkillsList(listRes.skills)
      setProjectSkillsEnablements(listRes.enablements)
      // POO-269 D13/D16: the review flow is enterprise-only — a personal
      // project tab's pending count is恒 0, so no「待审核」row is ever built.
      setProjectSkillsPendingReviewCount(committedSpaceKind === 'personal' ? 0 : (listRes.pendingReviewCount ?? 0))
      const localMap: Record<string, ProjectSkillLocalState> = {}
      for (const entry of localRes.skills) localMap[entry.skillId] = entry
      setProjectSkillsLocalStates(localMap)
      return listRes.skills
    } catch (error) {
      // Non-fatal: the view keeps its previous data until the next refresh.
      if (seq !== projectSkillsRefreshSeqRef.current) return projectSkillsList
      console.error('[AppShell] Failed to refresh project skills:', error)
      return projectSkillsList
    }
  }, [committedSpaceKind, projectSkillsScope, projectSkillsList])

  /** Clear the main-area selection (detail | review | history all reset).
   * POO-293 B3 (P1-B): a parked used-skill selection dies with the view —
   * its click targeted THIS project's list. */
  const clearProjectSkillsSelection = useCallback(() => {
    setSelectedProjectSkillId(null)
    setSelectedSpaceSkillSlug(null)
    setSelectedSystemSkillSlug(null)
    setProjectSkillsMain('detail')
    setProjectSkillsHistoryOpen(false)
    setPendingUsedSkillSelect(null)
  }, [])

  // ==========================================================================
  // POO-497 PA-UI — the project 自动任务 view. Same overlay pattern as the
  // skills/prompts views: the list rides the navigator slot, the detail
  // overlays the content panels; the three project views are mutually
  // exclusive. The data layer is useProjectAutomations (POO-496); the hook is
  // mounted for the ACTIVE project tab whenever the tab is a project tab so
  // the left-rail counts stay live, and refreshes when the view opens.
  // ==========================================================================
  const [projectAutomationsViewOpen, setProjectAutomationsViewOpen] = useState(false)
  const [projectAutomationsFilter, setProjectAutomationsFilter] = useState<ProjectAutomationsFilter>('all')
  const [selectedProjectAutomationId, setSelectedProjectAutomationId] = useState<string | null>(null)
  const {
    automations: projectAutomations,
    loading: projectAutomationsLoading,
    error: projectAutomationsError,
    refresh: refreshProjectAutomations,
    updateAutomation: updateProjectAutomationById,
    runAutomationNow: runProjectAutomationById,
    listRunRecords: listProjectAutomationRunRecords,
  } = useProjectAutomations(isProjectTab ? activeProjectId : null)

  const projectAutomationsScheduledCount = useMemo(
    () => projectAutomations.reduce((count, a) => (a.kind === 'scheduled' ? count + 1 : count), 0),
    [projectAutomations],
  )
  const projectAutomationsTriggeredCount = useMemo(
    () => projectAutomations.reduce((count, a) => (a.kind === 'triggered' ? count + 1 : count), 0),
    [projectAutomations],
  )

  const selectedProjectAutomation = useMemo(
    () => (selectedProjectAutomationId
      ? projectAutomations.find((a) => a.id === selectedProjectAutomationId) ?? null
      : null),
    [projectAutomations, selectedProjectAutomationId],
  )

  /** Trigger target display names for the human line — labels from the live
   * workspace label tree, session statuses from the effective list. A
   * vanished target returns null (the UI falls back to the raw id). */
  const resolveProjectAutomationTriggerName = useCallback((trigger: ProjectAutomationWithRecords['trigger']): string | null => {
    if (!trigger) return null
    if (trigger.event === 'labelAdd') {
      if (!trigger.labelId) return null
      return findLabelById(labelConfigs, trigger.labelId)?.name ?? null
    }
    if (!trigger.status) return null
    const state = effectiveSessionStatuses.find((s) => s.id === trigger.status)
    return state ? getStatusLabel(state, t) : null
  }, [effectiveSessionStatuses, labelConfigs, t])

  // D12 editor — hosted at the shell level like the prompt create editor.
  const [projectAutomationEditorOpen, setProjectAutomationEditorOpen] = useState(false)
  const [projectAutomationEditorSaving, setProjectAutomationEditorSaving] = useState(false)
  const [projectAutomationEditorError, setProjectAutomationEditorError] = useState<string | null>(null)

  const openProjectAutomationsView = useCallback((filter: ProjectAutomationsFilter = 'all') => {
    setProjectAutomationsViewOpen(true)
    setProjectAutomationsFilter(filter)
    setSelectedProjectAutomationId(null)
    // Mutual exclusion — one project overlay is authoritative.
    setProjectSkillsViewOpen(false)
    clearProjectSkillsSelection()
    setProjectPromptsViewOpen(false)
    setSelectedProjectPromptId(null)
    void refreshProjectAutomations()
    if (navigatorAsOverlay) handleRestoreSessionList()
  }, [clearProjectSkillsSelection, navigatorAsOverlay, refreshProjectAutomations, handleRestoreSessionList])

  /** 返回对话 — the same leave-the-view path as the skills/prompts views. */
  const closeProjectAutomationsView = useCallback(() => {
    setProjectAutomationsViewOpen(false)
    setSelectedProjectAutomationId(null)
    setProjectAutomationEditorOpen(false)
    if (navigatorAsOverlay) collapseSessionList()
  }, [navigatorAsOverlay, collapseSessionList])

  /** POO-498 (PA-CHAT): the chat-flow task pill's「编辑」link — the pill has
   * no prop path into the shell, so it dispatches `poloai:open-project-automation`
   * and the shell (owner of the automations view mount) opens THAT task's
   * detail page through the PA-UI pathway. Clicks for tasks of a project
   * other than the active tab are ignored (the pill only exists inside that
   * project's conversation). */
  React.useEffect(() => {
    const handleOpenProjectAutomation = (event: Event) => {
      const automationId = (event as CustomEvent<{ automationId?: string }>).detail?.automationId
      if (!automationId || !isProjectTab) return
      setProjectSkillsViewOpen(false)
      clearProjectSkillsSelection()
      setProjectPromptsViewOpen(false)
      setSelectedProjectPromptId(null)
      setProjectAutomationEditorOpen(false)
      setSelectedProjectAutomationId(automationId)
      setProjectAutomationsViewOpen(true)
      void refreshProjectAutomations()
    }
    window.addEventListener('poloai:open-project-automation', handleOpenProjectAutomation)
    return () => window.removeEventListener('poloai:open-project-automation', handleOpenProjectAutomation)
  }, [isProjectTab, refreshProjectAutomations, clearProjectSkillsSelection])

  /** Empty-state chips / 「+」: prefill the CURRENT project conversation and
   * close the view so the chat is the foreground (the guided 交办 flow itself
   * is PA-CHAT; today the composer just carries the sentence). */
  const handleProjectAutomationsCreateInChat = useCallback((prefill?: string) => {
    closeProjectAutomationsView()
    navigate(routes.action.newSession({ input: prefill ?? t('projectAutomations.createSeed') }))
    setTimeout(() => focusZone('chat', { intent: 'programmatic' }), 50)
    // `navigate` is the module-scope hop (@/lib/navigate) — outer-scope, not
    // a dep.
  }, [closeProjectAutomationsView, focusZone, t])

  /** List-card switch flip — one update + one toast; a failure speaks the
   * shared pauto failure vocabulary and leaves the server truth in place
   * (the controlled switch flips back on the next list read). */
  const handleProjectAutomationEnabledChange = useCallback(async (automation: ProjectAutomationWithRecords, enabled: boolean) => {
    try {
      await updateProjectAutomationById(automation.id, { enabled })
      toast.success(t(enabled ? 'projectAutomations.toast.resumed' : 'projectAutomations.toast.paused'))
    } catch (error) {
      console.error('[AppShell] Failed to toggle project automation:', error)
      toast.error(projectAutomationFailureMessage(error))
    }
  }, [t, updateProjectAutomationById])

  /** 立即运行 — the run session is created by the scheduler; the toast only
   * acknowledges the START (the result lands in 运行记录). */
  const [projectAutomationRunStartingId, setProjectAutomationRunStartingId] = useState<string | null>(null)
  const handleProjectAutomationRunNow = useCallback(async (automationId: string) => {
    setProjectAutomationRunStartingId(automationId)
    try {
      const outcome = await runProjectAutomationById(automationId)
      if (outcome.accepted) {
        toast.success(t('projectAutomations.toast.runStarted'))
      } else {
        toast.error(outcome.reason ?? t('projectAutomations.toast.runRejected'))
      }
    } catch (error) {
      console.error('[AppShell] Failed to run project automation now:', error)
      toast.error(projectAutomationFailureMessage(error))
    } finally {
      setProjectAutomationRunStartingId(null)
    }
  }, [runProjectAutomationById, t])

  /** W5-a 去看 — open THAT conversation through the session pathway; a record
   * whose session is not on this machine explains instead of navigating. */
  const handleProjectAutomationOpenRecord = useCallback(async (record: ProjectAutomationRunRecord) => {
    if (!record.sessionId) {
      toast.error(t('projectAutomations.toast.recordNoSession'))
      return
    }
    if (!sessionMetaMap.has(record.sessionId)) {
      // S1-a (POO-498): automation run sessions no longer ride the session
      // list, so list membership is no longer proof of local existence —
      // probe the by-id read instead (same honest toast when the run happened
      // on another machine / the session is gone).
      const probe = await window.electronAPI.getSessionMessages(record.sessionId).catch(() => null)
      if (!probe) {
        toast.error(t('projectAutomations.toast.recordSessionMissing'))
        return
      }
    }
    closeProjectAutomationsView()
    navigate(routes.view.allSessions(record.sessionId))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `navigate` is module-scope; sessionMetaMap is read at call time
  }, [closeProjectAutomationsView, sessionMetaMap, t])

  /** POO-499 PA-NOTIFY 「重跑这一次」 — the failed row's button re-runs the
   * task NOW through the same runNow channel as 立即运行 (the run's record
   * lands in 运行记录 when it settles). The toast only acknowledges the
   * START (or speaks the rejection); the records refresh so the detail page
   * picks up whatever the server already knows. */
  const [projectAutomationRerunStartingRecordId, setProjectAutomationRerunStartingRecordId] = useState<string | null>(null)
  const handleProjectAutomationRerunRecord = useCallback(async (record: ProjectAutomationRunRecord) => {
    if (!selectedProjectAutomation) return
    setProjectAutomationRerunStartingRecordId(record.id)
    try {
      const outcome = await runProjectAutomationById(selectedProjectAutomation.id)
      if (outcome.accepted) {
        toast.success(t('projectAutomations.toast.rerunStarted'))
      } else {
        toast.error(outcome.reason ?? t('projectAutomations.toast.runRejected'))
      }
    } catch (error) {
      console.error('[AppShell] Failed to re-run project automation record:', error)
      toast.error(projectAutomationFailureMessage(error))
    } finally {
      setProjectAutomationRerunStartingRecordId(null)
      // 记录行刷新 — the list read is the renderer's only record source.
      void refreshProjectAutomations()
    }
  }, [refreshProjectAutomations, runProjectAutomationById, selectedProjectAutomation, t])

  // D12 editor save — the host performs the update and, when the schedule
  // changed, toasts the NEW next occurrence (same local rule as the card).
  const handleProjectAutomationEditorSave = useCallback(async (input: UpdateProjectAutomationInput) => {
    if (!selectedProjectAutomation) return
    setProjectAutomationEditorSaving(true)
    setProjectAutomationEditorError(null)
    const scheduleChanged = input.schedule !== undefined && selectedProjectAutomation.kind === 'scheduled'
    try {
      await updateProjectAutomationById(selectedProjectAutomation.id, input)
      setProjectAutomationEditorOpen(false)
      if (scheduleChanged && input.schedule) {
        // PA-UI-04: a time change tells the user the NEW next occurrence
        // (computed locally under the same rule the card line uses).
        toast.success(t('projectAutomations.toast.savedNext', { next: describeNextRun(input.schedule, new Date(), t) }))
      } else {
        toast.success(t('projectAutomations.toast.saved'))
      }
    } catch (error) {
      console.error('[AppShell] Failed to update project automation:', error)
      setProjectAutomationEditorError(projectAutomationFailureMessage(error))
    } finally {
      setProjectAutomationEditorSaving(false)
    }
  }, [selectedProjectAutomation, t, updateProjectAutomationById])

  /** Open the skills view. POO-253 v2 (render-review R1-1): the selection is
   * owned by resolveProjectSkillsSelection — desktop default-selects the first
   * skill, compact opens straight onto the tappable list. */
  const openProjectSkillsView = useCallback((main: 'detail' | 'review' = 'detail') => {
    setProjectSkillsViewOpen(true)
    setSelectedProjectSkillId(null)
    setSelectedSpaceSkillSlug(null)
    setSelectedSystemSkillSlug(null)
    // POO-269 D16 (UI-3): the review flow is ENTERPRISE-only — a personal
    // space never opens the review main area (there is nothing to review;
    // a personal submit publishes in place).
    setProjectSkillsMain(committedSpaceKind === 'personal' ? 'detail' : main)
    setProjectSkillsHistoryOpen(false)
    // POO-305: the two project views overlay the same main area — mutual
    // exclusion keeps one overlay authoritative.
    setProjectPromptsViewOpen(false)
    setSelectedProjectPromptId(null)
    // POO-497: the automations view joins the same overlay slot.
    setProjectAutomationsViewOpen(false)
    setSelectedProjectAutomationId(null)
    if (navigatorAsOverlay) handleRestoreSessionList()
  }, [committedSpaceKind, navigatorAsOverlay, handleRestoreSessionList])

  /** 返回对话 — closes the skills view (the same leave-the-view path as the
   * conversation-filter entries, including collapsing the session list back
   * to its floating overlay when the skills view had restored it). */
  const handleProjectSkillsCloseView = useCallback(() => {
    setProjectSkillsViewOpen(false)
    clearProjectSkillsSelection()
    if (navigatorAsOverlay) collapseSessionList()
  }, [clearProjectSkillsSelection, navigatorAsOverlay, collapseSessionList])

  // ==========================================================================
  // POO-305 D5 — the project prompts view state. Same pattern as the skills
  // view above: the list rides the navigator slot, the detail overlays the
  // content panels; the two project views are mutually exclusive.
  // ==========================================================================
  const [projectPromptsViewOpen, setProjectPromptsViewOpen] = useState(false)
  const [selectedProjectPromptId, setSelectedProjectPromptId] = useState<string | null>(null)
  // D7: the review area is the prompts view's second main ('detail'|'review');
  // the pending count loads while the view is open (reviewer-gated wire).
  const [projectPromptsMain, setProjectPromptsMain] = useState<'detail' | 'review'>('detail')
  const [projectPromptsPendingReviewCount, setProjectPromptsPendingReviewCount] = useState(0)
  // CMD-12: the create editor opens straight from the 「+」 menu; hosted here
  // so both the page's 「+」 and the bus event land on one dialog.
  const [projectPromptsCreateOpen, setProjectPromptsCreateOpen] = useState(false)
  const [projectPromptsSaving, setProjectPromptsSaving] = useState(false)
  const [projectPromptsCreateError, setProjectPromptsCreateError] = useState<string | null>(null)

  // D1/D5: the shared prompt directory (atom family — the composer surfaces
  // and this view read ONE cached list; a failed refresh keeps the last good
  // answer and raises the unavailable face).
  const projectPromptsDirectory = useProjectPrompts(projectSkillsScope)

  const resolvedProjectPromptsSelection = useMemo(
    () => resolveProjectPromptsSelection({
      isCompact: isAutoCompact,
      viewOpen: projectPromptsViewOpen,
      selectedPromptId: selectedProjectPromptId,
      prompts: projectPromptsDirectory.prompts,
    }),
    [isAutoCompact, projectPromptsViewOpen, selectedProjectPromptId, projectPromptsDirectory.prompts],
  )
  useEffect(() => {
    if (resolvedProjectPromptsSelection.promptId !== selectedProjectPromptId) {
      setSelectedProjectPromptId(resolvedProjectPromptsSelection.promptId)
    }
  }, [resolvedProjectPromptsSelection, selectedProjectPromptId])

  const selectedProjectPrompt = useMemo(
    () => (resolvedProjectPromptsSelection.promptId
      ? projectPromptsDirectory.prompts.find((p) => p.id === resolvedProjectPromptsSelection.promptId) ?? null
      : null),
    [resolvedProjectPromptsSelection.promptId, projectPromptsDirectory.prompts],
  )

  const openProjectPromptsView = useCallback((main: 'detail' | 'review' = 'detail') => {
    setProjectPromptsViewOpen(true)
    setProjectSkillsViewOpen(false)
    clearProjectSkillsSelection()
    setSelectedProjectPromptId(null) // desktop reducer default-selects the first
    setProjectPromptsMain(main)
    // POO-497: the automations view joins the same overlay slot.
    setProjectAutomationsViewOpen(false)
    setSelectedProjectAutomationId(null)
    if (navigatorAsOverlay) handleRestoreSessionList()
  }, [clearProjectSkillsSelection, navigatorAsOverlay, handleRestoreSessionList])

  // P1-4: the two project views were only HALF mutually exclusive —
  // `openProjectSkillsView` closed the prompts view, but the sidebar 技能 nav
  // and the draft-card / used-skill / 添加技能 bus entries set the skills view
  // open DIRECTLY and left the prompts overlay alive. One guard covers every
  // path: skills view open ⇒ prompts view closed (the hook lives beside the
  // prompts atom and is behavior-tested in isolation).
  const closeProjectPromptsViewForSkills = useCallback(() => {
    setProjectPromptsViewOpen(false)
    setSelectedProjectPromptId(null)
    setProjectPromptsCreateOpen(false)
  }, [])
  usePromptsViewClosedWhileSkillsViewOpen(projectSkillsViewOpen, closeProjectPromptsViewForSkills)

  // POO-368 U2 (rule 04/06), suspension source C: while a project sub-view
  // overlay is up (skills view, prompts view, or the settings route) the
  // right pane suspends and folds instantly — the overlay is the surface the
  // user is looking at, and a live native view beside it is the same 残留
  // class of bug as the hidden-surface one. The flags are AppShell component
  // state (not atoms), so this bridge writes the suspension atom; the
  // unmount cleanup resets it. Left mounted, the pane reacts through
  // rightPaneSurfaceFoldedAtom / rightPaneSuspendedAtom.
  // This atom is exclusively AppShell's overlays. The TabShell-level global
  // settings face that once rode its own
  // `rightPaneGlobalSettingsSuspendAtom` (FIX3 复查 P1-5) retired with
  // POO-392: the face is now the singleton settings TAB, whose hidden body
  // folds the pane through TabContent's surface-hidden source B — no second
  // writer, so the old clobber cannot recur.
  const rightPaneProjectOverlayOpen =
    projectSkillsViewOpen
    || projectPromptsViewOpen
    || projectAutomationsViewOpen
    || isSettingsNavigation(navState)
  React.useEffect(() => {
    store.set(rightPaneProjectOverlaySuspendAtom, rightPaneProjectOverlayOpen)
    return () => {
      store.set(rightPaneProjectOverlaySuspendAtom, false)
    }
  }, [rightPaneProjectOverlayOpen, store])

  // D7: the pending-proposal count rides the view being open (and refreshes
  // after every decision). Non-reviewers get a forbidden answer → 0.
  // P3-10 (修正单): like the skills sidebar, the count is NOT cleared when the
  // view closes — the last value persists (and the sidebar label keeps
  // matching the 「待审核 (N)」 row); it re-syncs on the next view open and on
  // every project switch (see the project-switch reset below).
  const refreshProjectPromptProposals = useCallback(async () => {
    if (!projectSkillsScope) return
    try {
      const res = await window.electronAPI.ppromptListProposals(projectSkillsScope)
      setProjectPromptsPendingReviewCount(res.proposals.length)
    } catch {
      setProjectPromptsPendingReviewCount(0)
    }
  }, [projectSkillsScope])
  useEffect(() => {
    if (!projectPromptsViewOpen) return
    void refreshProjectPromptProposals()
  }, [projectPromptsViewOpen, refreshProjectPromptProposals])

  /** 返回对话 — closes the prompts view (same leave-the-view path as skills). */
  const handleProjectPromptsCloseView = useCallback(() => {
    setProjectPromptsViewOpen(false)
    setSelectedProjectPromptId(null)
    setProjectPromptsCreateOpen(false)
    setProjectPromptsMain('detail')
    if (navigatorAsOverlay) collapseSessionList()
  }, [navigatorAsOverlay, collapseSessionList])

  /** Create flow (CMD-07 / CMD-12): ppromptCreate → refresh + select. A
   * failed save keeps the dialog open with the localized wire error. P3-9:
   * `refreshProjectPrompts()` now RESOLVES after the directory write, so the
   * selection set below lands on a list that already contains the new id —
   * the selection reducer keeps it instead of falling back to the first row. */
  const handleProjectPromptCreate = useCallback(async (input: CreateProjectPromptInput) => {
    if (!projectSkillsScope) return
    setProjectPromptsSaving(true)
    setProjectPromptsCreateError(null)
    try {
      const res = await window.electronAPI.ppromptCreate({
        workspaceId: projectSkillsScope.workspaceId,
        productSpaceId: projectSkillsScope.productSpaceId,
        projectId: projectSkillsScope.projectId,
        input,
      })
      await refreshProjectPrompts()
      setProjectPromptsCreateOpen(false)
      setSelectedProjectPromptId(res.prompt.id)
    } catch (error) {
      console.error('[AppShell] Failed to create project prompt:', error)
      // P3-11: the read-only fence has its own line (the shared error mapper
      // cannot be taught the code without touching the unlisted utils file).
      setProjectPromptsCreateError(
        extractPpromptErrorCode(error) === 'pprompt_read_only'
          ? t('projectPrompts.error.readOnly')
          : getPpromptErrorMessage(error, t),
      )
    } finally {
      setProjectPromptsSaving(false)
    }
  }, [projectSkillsScope, t])

  // CMD-12: the composer's 「新建常用提示词…」 opens the view straight into
  // the create editor; the draft card's 查看常用提示词 selects its saved
  // prompt.
  useEffect(() => {
    return subscribeOpenProjectPromptsView((event) => {
      if (event.projectId !== projectSkillsScope?.projectId) return
      openProjectPromptsView()
      if (event.create) {
        setProjectPromptsCreateOpen(true)
        setProjectPromptsCreateError(null)
      }
      if (event.selectPromptId) {
        // Park the selection: the refreshed directory carries the saved
        // prompt, and the reducer keeps it once the list contains the id.
        setSelectedProjectPromptId(event.selectPromptId)
      }
    })
  }, [projectSkillsScope?.projectId, openProjectPromptsView])

  // POO-253 v2: the amber「待审核 (N)」sidebar row — built here, INSERTED by
  // projectTabSidebarItems right after nav:projectSkills, and ONLY when the
  // viewer has reviewable pending proposals (pendingReviewCount > 0).
  const projectSkillReviewsItem = useMemo<import('./LeftSidebar').LinkItem | null>(() => {
    if (!isProjectTab || projectSkillsPendingReviewCount <= 0) return null
    return {
      id: "nav:projectSkillReviews",
      title: (
        <span className="font-semibold text-info-text">
          {t("projectSkills.reviewsNavCount", { count: projectSkillsPendingReviewCount })}
        </span>
      ),
      icon: Check,
      iconColor: "text-info-text",
      variant: (projectSkillsViewOpen && projectSkillsMain === 'review') ? "default" : "ghost",
      onClick: () => {
        openProjectSkillsView('review')
      },
    }
  }, [isProjectTab, projectSkillsPendingReviewCount, projectSkillsViewOpen, projectSkillsMain, openProjectSkillsView, t])

  useEffect(() => {
    setProjectSkillsViewOpen(false)
    clearProjectSkillsSelection()
    setProjectSkillsList([])
    setProjectSkillsEnablements([])
    setProjectSkillsLocalStates({})
    setProjectSkillsPendingReviewCount(0)
  }, [activeProjectId, isProjectTab, clearProjectSkillsSelection])

  // P3-16: the prompts view state resets on a project switch too — the same
  // discipline as the skills reset above (a parked selection, an open create
  // dialog, the review main and the pending count must not survive into the
  // next project; the directory itself is scope-keyed in the atom).
  useEffect(() => {
    setProjectPromptsViewOpen(false)
    setSelectedProjectPromptId(null)
    setProjectPromptsCreateOpen(false)
    setProjectPromptsMain('detail')
    setProjectPromptsPendingReviewCount(0)
  }, [activeProjectId, isProjectTab])

  useEffect(() => {
    if (!projectSkillsScope) return
    const unsubSaved = subscribeProjectSkillSaved((event) => {
      if (event.projectId !== projectSkillsScope.projectId) return
      // POO-253 F4: optimistically upsert the saved skill so the sidebar badge
      // updates immediately even when the Skills list panel is closed, then
      // bump refreshVersion so pskillList reconciles authoritative state.
      setProjectSkillsList((prev) => upsertProjectSkill(prev, event.skill))
      setProjectSkillsRefreshVersion((v) => v + 1)
    })
    const unsubOpen = subscribeOpenProjectSkillDetail((event) => {
      if (event.projectId !== projectSkillsScope.projectId) return
      // POO-253 v2: the draft card opens the skill by id — the detail derives
      // the object from the (upserted) list.
      setProjectSkillsList((prev) => upsertProjectSkill(prev, event.skill))
      setProjectSkillsViewOpen(true)
      setSelectedSpaceSkillSlug(null)
      setSelectedSystemSkillSlug(null)
      setProjectSkillsMain('detail')
      setSelectedProjectSkillId(event.skill.id)
      if (navigatorAsOverlay) handleRestoreSessionList()
    })
    // POO-293: a turn's「已使用技能」name opens the matching skill detail.
    // Unlike the draft-card event this carries only a REFERENCE (no full
    // ProjectSkill object), so nothing is upserted — the detail derives from
    // the list. POO-293 B3 (P1-B): the project branch NEVER consumes a
    // refresh's return value — the view-open refresh effect advances the
    // monotonic ticket, so the handler's own refresh is judged stale and
    // resolves to the OLD closure list. Instead: id already in the CURRENT
    // list → select synchronously; absent → park it and let the list effect
    // below select once a refreshed list contains it.
    const unsubOpenUsedSkill = subscribeOpenUsedSkill((event) => {
      if (event.projectId !== projectSkillsScope.projectId) return
      if (event.skill.skillId) {
        // Project skill: locate by id against the current (authoritative
        // once refreshed) list.
        const skillId = event.skill.skillId
        setProjectSkillsViewOpen(true)
        setSelectedSpaceSkillSlug(null)
        setSelectedSystemSkillSlug(null)
        setProjectSkillsMain('detail')
        setProjectSkillsHistoryOpen(false)
        const decision = resolveUsedSkillSelectDecision(projectSkillsList, skillId)
        if (decision.selectNow != null) {
          setSelectedProjectSkillId(decision.selectNow)
          // POO-293 B5（复查 P3）：用户点开的命中是最终意志——显式清掉之前
          // 暂存的选择；否则稍后刷新到的列表若包含更早点过的 id，会选中它，
          // 把视图从用户实际打开的技能上切走。
          setPendingUsedSkillSelect(null)
        }
        // A second click overwrites the parking — last click wins.
        if (decision.pending) setPendingUsedSkillSelect(decision.pending)
      } else {
        // Space skill: locate by slug (same selection the navigator's
        // onSelectSpaceSkill sets).
        setProjectSkillsViewOpen(true)
        setSelectedProjectSkillId(null)
        setSelectedSpaceSkillSlug(event.skill.slug)
        setSelectedSystemSkillSlug(null)
        setProjectSkillsMain('detail')
        setProjectSkillsHistoryOpen(false)
      }
      if (navigatorAsOverlay) handleRestoreSessionList()
    })
    // POO-306 D4: the composer's 「添加技能到项目…」 opens the skills view
    // (no selection — the roster/list is the landing the user asked for).
    const unsubOpenSkillsView = subscribeOpenProjectSkillsView((event) => {
      if (event.projectId !== projectSkillsScope.projectId) return
      openProjectSkillsView()
    })
    return () => {
      unsubSaved()
      unsubOpen()
      unsubOpenUsedSkill()
      unsubOpenSkillsView()
    }
    // projectSkillsList is read for the open-used-skill decision; the
    // subscriptions re-arm on list refreshes (refreshProjectSkills' identity
    // follows the list too).
  }, [projectSkillsScope, navigatorAsOverlay, handleRestoreSessionList, refreshProjectSkills, projectSkillsList, openProjectSkillsView])

  // POO-293 B3 (P1-B): consume the parked used-skill selection once the list
  // contains its id; clear it when the skills view closes or after the
  // expiry window (a list that never loads must not leave it behind). The
  // timer re-checks at the moment the parking would expire so an idle shell
  // still cleans up.
  useEffect(() => {
    if (!pendingUsedSkillSelect) return
    if (!projectSkillsViewOpen) {
      setPendingUsedSkillSelect(null)
      return
    }
    const decision = reducePendingUsedSkillSelect(pendingUsedSkillSelect, {
      type: 'list-updated',
      list: projectSkillsList,
      now: Date.now(),
    })
    if (decision.selectNow != null && decision.selectNow !== selectedProjectSkillId) {
      setSelectedProjectSkillId(decision.selectNow)
    }
    // Same-reference sets bail out in React — no update loop while parked.
    if (decision.pending !== pendingUsedSkillSelect) {
      setPendingUsedSkillSelect(decision.pending)
    }
    const remainingMs = USED_SKILL_SELECT_TIMEOUT_MS - (Date.now() - pendingUsedSkillSelect.requestedAt)
    const expiryTimer = window.setTimeout(() => {
      setPendingUsedSkillSelect((current) => {
        if (!current) return null
        const expired = reducePendingUsedSkillSelect(current, { type: 'expire-check', now: Date.now() })
        return expired.pending
      })
    }, Math.max(remainingMs, 0))
    return () => window.clearTimeout(expiryTimer)
  }, [pendingUsedSkillSelect, projectSkillsList, projectSkillsViewOpen, selectedProjectSkillId])

  // Single refresh = pskillList + pskillGetLocalState (POO-253 v2).
  useEffect(() => {
    if (!projectSkillsScope) {
      setProjectSkillsList([])
      setProjectSkillsEnablements([])
      setProjectSkillsLocalStates({})
      setProjectSkillsPendingReviewCount(0)
      return
    }
    void refreshProjectSkills()
    // refreshProjectSkills identity changes with the list; scope+tick are the
    // actual triggers (saved-event bumps and scope switches).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectSkillsScope, projectSkillsRefreshVersion])

  // Refresh when the skills view opens (also picks the fresh local state).
  useEffect(() => {
    if (projectSkillsViewOpen && projectSkillsScope) {
      void refreshProjectSkills()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectSkillsViewOpen])

  // Refresh on window refocus while the skills view is open.
  useEffect(() => {
    if (!projectSkillsViewOpen) return
    const handleFocus = () => { void refreshProjectSkills() }
    window.addEventListener('focus', handleFocus)
    return () => window.removeEventListener('focus', handleFocus)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectSkillsViewOpen])

  /**
   * POO-403 U4: the guided-create entry points (composer 「创建技能…」 /
   * 「新建常用提示词…」, the empty state's twin rows) all land on ONE
   * new-session route prefilled with the bundled system skill's mention plus
   * the kind's opening line. No send — the composer carries the draft (edge ①
   * below pins that a second click on the SAME route still refreshes the
   * prefill via the atom's nonce).
   */
  const handleGuidedCreateInChat = useCallback((kind: 'skill' | 'prompt') => {
    const opening = kind === 'skill'
      ? t('projectSkills.createGuidedSkillPrompt')
      : t('projectSkills.createGuidedPromptPrompt')
    const input = `[skill:${SYSTEM_SKILL_CREATOR_SLUG}] ${opening}`
    navigate(routes.action.newSession({ input }))
    setTimeout(() => focusZone('chat', { intent: 'programmatic' }), 50)
    // `navigate` is the module-scope hop (@/lib/navigate) — outer-scope, not
    // a dep.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t, focusZone])

  // POO-403 U4: the skills page's 「在对话中创建」 entry — the prefill copy
  // moved into handleGuidedCreateInChat, so this is now a plain no-arg hop
  // that also closes the skills view (the guided entries fired from the
  // composer have no view to close).
  const handleProjectSkillsCreateInChat = useCallback(() => {
    setProjectSkillsViewOpen(false)
    clearProjectSkillsSelection()
    handleGuidedCreateInChat('skill')
  }, [handleGuidedCreateInChat, clearProjectSkillsSelection])

  // POO-403 U4: the composer/empty-state guided-create entries ask the shell
  // to open a prefilled new session — the guided-create bus. Only the ACTIVE
  // project's events act (same scope discipline as the view bus above).
  useEffect(() => subscribeGuidedCreateInChat((event) => {
    if (event.projectId !== projectSkillsScope?.projectId) return
    handleGuidedCreateInChat(event.kind)
  }), [projectSkillsScope, handleGuidedCreateInChat])

  // --- POO-253 v2 mutation handlers (each refreshes list + local state) ---

  const handleProjectSkillDiscardLocal = useCallback(async () => {
    if (!projectSkillsScope || !selectedProjectSkill) return
    await window.electronAPI.pskillDiscardLocalChanges({
      ...projectSkillsScope,
      skillId: selectedProjectSkill.id,
    })
    await refreshProjectSkills()
  }, [projectSkillsScope, selectedProjectSkill, refreshProjectSkills])

  const handleProjectSkillSubmitLocalCopy = useCallback(async (note?: string) => {
    if (!projectSkillsScope || !selectedProjectSkill) return
    const result = await window.electronAPI.pskillSubmitLocalCopy({
      ...projectSkillsScope,
      skillId: selectedProjectSkill.id,
      ...(note !== undefined ? { note } : {}),
    })
    if (result.mode === 'published') {
      // POO-269 D16 (UI-3): a personal publish lands IN the project at once —
      // the「已提交，团队技能已更新」review copy is enterprise-only.
      toast.success(t(committedSpaceKind === 'personal' ? 'projectSkills.publishSuccessPersonal' : 'projectSkills.submitSuccess'))
    } else {
      toast.success(t('projectSkills.submitProposedSuccess'))
    }
    await refreshProjectSkills()
  }, [committedSpaceKind, projectSkillsScope, selectedProjectSkill, refreshProjectSkills, t])

  const handleProjectSkillRollback = useCallback(async () => {
    // The drawer rolls back itself; this refreshes the shell-owned state.
    await refreshProjectSkills()
  }, [refreshProjectSkills])

  const handleProjectSkillDecided = useCallback(async () => {
    await refreshProjectSkills()
  }, [refreshProjectSkills])

  const handleProjectSkillCopySpaceSkill = useCallback(async () => {
    // The detail page already ran pskillCopySpaceSkillToProject and toasted;
    // here we refresh and auto-select the freshly created project copy
    // (PROJ-SKILL-15: 复制后自动选中进入详情).
    if (!projectSkillsScope) return
    const knownIds = new Set(projectSkillsList.map((s) => s.id))
    const fresh = await refreshProjectSkills()
    const created = fresh.find((s) => !knownIds.has(s.id))
      ?? fresh.find((s) => selectedSpaceSkill && s.slug === selectedSpaceSkill.slug)
      ?? null
    if (created) {
      setSelectedSpaceSkillSlug(null)
      setSelectedSystemSkillSlug(null)
      setProjectSkillsMain('detail')
      setSelectedProjectSkillId(created.id)
    }
  }, [projectSkillsScope, selectedSpaceSkill, projectSkillsList, refreshProjectSkills])

  const handleProjectSkillDeleted = useCallback(async (deletedSkillId: string) => {
    setProjectSkillsList((prev) => prev.filter((s) => s.id !== deletedSkillId))
    setProjectSkillsLocalStates((prev) => {
      const next = { ...prev }
      delete next[deletedSkillId]
      return next
    })
    await refreshProjectSkills()
  }, [refreshProjectSkills])

  const handleProjectSkillsImportFromEmpty = useCallback(async () => {
    if (!projectSkillsScope) return
    try {
      const paths = await window.electronAPI.openFileDialog()
      const sourcePath = paths?.[0]
      if (!sourcePath) return
      try {
        await window.electronAPI.pskillImportFromLocal({
          ...projectSkillsScope,
          sourcePath,
        })
        toast.success(t('projectSkills.importSuccess'))
      } catch (err) {
        const code = extractProjectSkillErrorCode(err)
        if (code === 'pskill_slug_conflict') {
          toast.error(t('projectSkills.draft.slugConflict'))
        } else {
          console.error('[AppShell] Failed to import local skill:', err)
          toast.error(getProjectSkillErrorMessage(err, t), { duration: 9000 })
        }
      }
      await refreshProjectSkills()
    } catch (err) {
      console.error('[AppShell] Skill import file-dialog rejected:', err)
      toast.error(t('projectSkills.importFailed'))
    }
  }, [projectSkillsScope, refreshProjectSkills, t])

  // POO-253 v2: the skills view MAIN AREA — review / detail (project or
  // read-only space skill) / empty — overlaid on the content panels while the
  // skills view is open. POO-253 v2 (render-review R3): the shape reduces in a
  // PURE function; COMPACT with skills but nothing selected resolves to
  // 'hidden' — NO overlay — so the navigator list itself stays the view
  // (tappable, header X reachable). Returning a fake empty-state overlay there
  // would strand the user above an off-screen, inert navigator.
  const projectSkillsOverlayState = resolveProjectSkillsOverlayState({
    isCompact: isAutoCompact,
    main: projectSkillsMain,
    selectedProjectSkill,
    selectedSpaceSkill,
    selectedSystemSkill,
    hasProjectSkills: projectSkillsList.length > 0,
    hasSpaceSkills: spaceSkillRows.length > 0,
    hasSystemSkills: systemSkillRows.length > 0,
  })
  // POO-253 v2 (render-review R4-1): compact + skills view open + nothing
  // selected ('hidden') — the navigator LIST is the foreground even when a
  // chat/detail route is focused underneath; 返回技能列表 must land there.
  const projectSkillsForceNavigatorVisible = isAutoCompact
    && projectSkillsViewOpen
    && projectSkillsOverlayState === 'hidden'
  const projectSkillsContentOverlay = useMemo(() => {
    if (!isProjectTab || !projectSkillsViewOpen || !projectSkillsScope || !activeProject) {
      return null
    }
    if (projectSkillsOverlayState === 'review') {
      return (
        <ProjectSkillReviewPanel
          scope={projectSkillsScope}
          // POO-253 v2 (render-review R3): compact「返回技能列表」clears the
          // retained selection so it lands on the LIST; desktop resumes the
          // previously selected detail (reducer auto-picks when none).
          onBack={() => {
            const back = resolveProjectSkillsReviewBack({ isCompact: isAutoCompact })
            setProjectSkillsMain(back.main)
            if (back.clearSelection) clearProjectSkillsSelection()
          }}
          onDecided={() => { void refreshProjectSkills() }}
        />
      )
    }
    if (projectSkillsOverlayState === 'project-detail' && selectedProjectSkill) {
      return (
        <>
          <ProjectSkillDetailPage
            scope={projectSkillsScope}
            skill={selectedProjectSkill}
            localState={projectSkillsLocalStates[selectedProjectSkill.id] ?? null}
            enabled={resolveProjectSkillEnabled(projectSkillsEnablements, 'project', selectedProjectSkill.id, true)}
            viewerAccountId={activeProject.accountId}
            viewerRole={projectSkillsViewerRole}
            resolveMemberName={resolveProjectMemberName}
            isCompact={isAutoCompact}
            onBack={handleProjectSkillsCloseView}
            onBackToList={clearProjectSkillsSelection}
            onOpenHistory={() => setProjectSkillsHistoryOpen(true)}
            {.../* POO-269 D16 (UI-3): the detail page's「去审核」shortcut is
                enterprise-only — a personal project has no review flow, so
                the prop (and with it the shortcut bar) is absent there;
                `onSubmitLocalCopy` stays wired (the in-place publish). */
              (committedSpaceKind === 'personal' ? {} : { onOpenReview: () => setProjectSkillsMain('review') })}
            onDiscardLocal={handleProjectSkillDiscardLocal}
            onSubmitLocalCopy={handleProjectSkillSubmitLocalCopy}
            onCopySpaceSkill={handleProjectSkillCopySpaceSkill}
            onEditPopoverClosed={() => { void refreshProjectSkills() }}
            onSkillDeleted={(deletedSkillId) => { void handleProjectSkillDeleted(deletedSkillId) }}
            onEnabledChange={(nextEnabled, enablement) => {
              const row: ProjectSkillEnablement = enablement ?? {
                accountId: activeProject.accountId,
                projectId: projectSkillsScope.projectId,
                skillRefKind: 'project',
                skillRefId: selectedProjectSkill.id,
                enabled: nextEnabled,
                updatedAt: new Date().toISOString(),
              }
              setProjectSkillsEnablements((prev) => upsertProjectSkillEnablement(prev, row))
            }}
          />
          <ProjectSkillHistoryDrawer
            scope={projectSkillsScope}
            skill={selectedProjectSkill}
            open={projectSkillsHistoryOpen}
            onClose={() => setProjectSkillsHistoryOpen(false)}
            canDirectEdit={selectedProjectSkill.canDirectEdit === true}
            onRolledBack={() => { void refreshProjectSkills() }}
          />
        </>
      )
    }
    if (projectSkillsOverlayState === 'space-detail' && selectedSpaceSkill) {
      return (
        <ProjectSkillDetailPage
          scope={projectSkillsScope}
          spaceSkill={selectedSpaceSkill}
          localState={null}
          enabled={resolveProjectSkillEnabled(projectSkillsEnablements, 'space', selectedSpaceSkill.slug, true)}
          isCompact={isAutoCompact}
          onBack={handleProjectSkillsCloseView}
          onBackToList={clearProjectSkillsSelection}
          onCopySpaceSkill={handleProjectSkillCopySpaceSkill}
          onEnabledChange={(nextEnabled, enablement) => {
            const row: ProjectSkillEnablement = enablement ?? {
              accountId: activeProject.accountId,
              projectId: projectSkillsScope.projectId,
              skillRefKind: 'space',
              skillRefId: selectedSpaceSkill.slug,
              enabled: nextEnabled,
              updatedAt: new Date().toISOString(),
            }
            setProjectSkillsEnablements((prev) => upsertProjectSkillEnablement(prev, row))
          }}
        />
      )
    }
    // POO-403 U3: the bundled system skill's read-only detail — no enablement,
    // no copy/export/delete (the page hides every mutating control).
    if (projectSkillsOverlayState === 'system-detail' && selectedSystemSkill) {
      return (
        <ProjectSkillDetailPage
          scope={projectSkillsScope}
          systemSkill={selectedSystemSkill}
          localState={null}
          enabled={true}
          isCompact={isAutoCompact}
          onBack={handleProjectSkillsCloseView}
          onBackToList={clearProjectSkillsSelection}
        />
      )
    }
    // POO-253 v2 (render-review R3): 'hidden' (compact, list is the view) →
    // null so the navigator stays interactive; 'empty' → the dual-entry state.
    if (projectSkillsOverlayState === 'hidden') return null
    return (
      <ProjectSkillsEmptyState
        // POO-253 v2 (render-review R1-1 follow-up): the empty state carries the
        // same 返回对话 top-bar exit — the sidebar rows navigate AWAY, this one
        // just closes the skills view.
        onBack={handleProjectSkillsCloseView}
        onCreateInChat={handleProjectSkillsCreateInChat}
        onImport={() => { void handleProjectSkillsImportFromEmpty() }}
      />
    )
  }, [
    isProjectTab,
    isAutoCompact,
    projectSkillsViewOpen,
    projectSkillsScope,
    projectSkillsMain,
    projectSkillsList,
    projectSkillsOverlayState,
    projectSkillsEnablements,
    projectSkillsLocalStates,
    projectSkillsHistoryOpen,
    selectedProjectSkill,
    selectedSpaceSkill,
    selectedSystemSkill,
    activeProject,
    projectSkillsViewerRole,
    resolveProjectMemberName,
    refreshProjectSkills,
    clearProjectSkillsSelection,
    handleProjectSkillsCloseView,
    handleProjectSkillDiscardLocal,
    handleProjectSkillSubmitLocalCopy,
    handleProjectSkillCopySpaceSkill,
    handleProjectSkillDeleted,
    handleProjectSkillsCreateInChat,
    handleProjectSkillsImportFromEmpty,
    t,
  ])

  // POO-305 D5: the prompts view's main-area overlay — the detail page when a
  // prompt is selected; null otherwise (the navigator list IS the page; an
  // empty project shows its empty state + 新建 button in the list, and the
  // compact 'hidden' case keeps the chat foreground — same reducer logic as
  // the skills view, minus the review/detail variants that POO-305's later
  // commits add).
  const projectPromptsOverlayState = useMemo(() => {
    if (!isProjectTab || !projectPromptsViewOpen) return 'closed'
    if (projectPromptsMain === 'review') return 'review'
    if (isAutoCompact) return selectedProjectPrompt ? 'detail' : 'hidden'
    return selectedProjectPrompt ? 'detail' : 'empty'
  }, [isProjectTab, projectPromptsViewOpen, projectPromptsMain, isAutoCompact, selectedProjectPrompt])
  const projectPromptsForceNavigatorVisible = isAutoCompact
    && projectPromptsViewOpen
    && (projectPromptsOverlayState === 'hidden' || projectPromptsOverlayState === 'review')
  const projectPromptsContentOverlay = useMemo(() => {
    if (!isProjectTab || !projectPromptsViewOpen || !projectSkillsScope || !activeProject) {
      return null
    }
    if (projectPromptsOverlayState === 'hidden') return null
    if (projectPromptsOverlayState === 'review') {
      return (
        <ProjectPromptReviewPanel
          scope={projectSkillsScope}
          prompts={projectPromptsDirectory.prompts}
          resolveMemberName={resolveProjectMemberName}
          onBack={() => setProjectPromptsMain('detail')}
          onDecided={() => {
            void refreshProjectPrompts()
            void refreshProjectPromptProposals()
          }}
        />
      )
    }
    if (projectPromptsOverlayState === 'detail' && selectedProjectPrompt) {
      return (
        <ProjectPromptDetailPage
          scope={projectSkillsScope}
          prompt={selectedProjectPrompt}
          isCompact={isAutoCompact}
          resolveMemberName={resolveProjectMemberName}
          // P3-14: the edit dialog's uniqueness pre-check sees the WHOLE
          // directory (minus the prompt's own name inside the collector), so
          // a rename to an existing name is flagged before the wire.
          directoryNames={projectPromptsDirectory.prompts.map((prompt) => prompt.name)}
          onBack={handleProjectPromptsCloseView}
          onBackToList={() => setSelectedProjectPromptId(null)}
          onDeleted={() => {
            setSelectedProjectPromptId(null)
            void refreshProjectPrompts()
          }}
          onSaved={() => { void refreshProjectPrompts() }}
        />
      )
    }
    // Desktop 'empty': POO-453 B3 U7 (BUG-048) — the navigator list shows the
    // empty list with its 新建 entry AND the content overlay now carries the
    // prompts empty face (same dual-entry language as the skills view; the
    // blank right column was the registered BUG-048 inconsistency).
    // POO-453 复审（BUG-048 闭环）: the face is only truthful for a LOADED
    // directory — while the first load is in flight, or after it failed (the
    // list shows its 不可用+重试 face), rendering 还没有常用提示词 would
    // contradict the navigator and flash on non-empty projects. The gate is
    // the pure three-state reducer (loadedAt distinguishes the idle
    // `loadFailed: false` from a real clean load).
    if (!isProjectPromptsDirectoryReady({
      loadFailed: projectPromptsDirectory.loadFailed,
      loadedAt: projectPromptsDirectory.loadedAt,
    })) {
      return null
    }
    return (
      <ProjectPromptsEmptyState
        onBack={handleProjectPromptsCloseView}
        onCreate={() => { setProjectPromptsCreateOpen(true); setProjectPromptsCreateError(null) }}
      />
    )
  }, [
    isProjectTab,
    isAutoCompact,
    projectPromptsViewOpen,
    projectSkillsScope,
    projectPromptsOverlayState,
    projectPromptsMain,
    projectPromptsDirectory.prompts,
    projectPromptsDirectory.loadFailed,
    projectPromptsDirectory.loadedAt,
    selectedProjectPrompt,
    activeProject,
    resolveProjectMemberName,
    handleProjectPromptsCloseView,
    refreshProjectPrompts,
    refreshProjectPromptProposals,
  ])

  // POO-497 PA-UI: the automations view's main-area overlay — the detail page
  // while a task is selected; null otherwise (the navigator list IS the page,
  // including the empty face + example chips). Desktop-only for now: compact
  // keeps the list as the foreground, the detail opens over the navigator
  // column exactly like the prompts detail ('hidden' + forceNavigatorVisible).
  const projectAutomationsOverlayState = useMemo(() => {
    if (!isProjectTab || !projectAutomationsViewOpen) return 'closed'
    if (isAutoCompact) return selectedProjectAutomation ? 'detail' : 'hidden'
    return selectedProjectAutomation ? 'detail' : 'empty'
  }, [isProjectTab, projectAutomationsViewOpen, isAutoCompact, selectedProjectAutomation])
  const projectAutomationsForceNavigatorVisible = isAutoCompact
    && projectAutomationsViewOpen
    && projectAutomationsOverlayState === 'hidden'
  const projectAutomationsContentOverlay = useMemo(() => {
    if (!isProjectTab || !projectAutomationsViewOpen || !projectSkillsScope || !activeProject) {
      return null
    }
    if (projectAutomationsOverlayState !== 'detail' || !selectedProjectAutomation) return null
    return (
      <ProjectAutomationDetailPage
        key={selectedProjectAutomation.id}
        automation={selectedProjectAutomation}
        isCompact={isAutoCompact}
        onBack={closeProjectAutomationsView}
        onBackToList={() => setSelectedProjectAutomationId(null)}
        resolveTriggerName={resolveProjectAutomationTriggerName}
        onEdit={() => { setProjectAutomationEditorError(null); setProjectAutomationEditorOpen(true) }}
        onRunNow={() => { void handleProjectAutomationRunNow(selectedProjectAutomation.id) }}
        runStarting={projectAutomationRunStartingId === selectedProjectAutomation.id}
        onOpenRecord={handleProjectAutomationOpenRecord}
        onRerunRecord={(record) => { void handleProjectAutomationRerunRecord(record) }}
        rerunStartingRecordId={projectAutomationRerunStartingRecordId}
        loadRecords={listProjectAutomationRunRecords}
      />
    )
  }, [
    isProjectTab,
    isAutoCompact,
    projectAutomationsViewOpen,
    projectSkillsScope,
    projectAutomationsOverlayState,
    selectedProjectAutomation,
    activeProject,
    closeProjectAutomationsView,
    resolveProjectAutomationTriggerName,
    handleProjectAutomationRunNow,
    projectAutomationRunStartingId,
    handleProjectAutomationOpenRecord,
    handleProjectAutomationRerunRecord,
    projectAutomationRerunStartingRecordId,
    listProjectAutomationRunRecords,
  ])

  // The D12 editor dialog (hosted at the shell level like the prompt editor).
  const projectAutomationsEditorDialog = (isProjectTab && projectSkillsScope && selectedProjectAutomation) ? (
    <ProjectAutomationEditorDialog
      open={projectAutomationEditorOpen}
      automation={selectedProjectAutomation}
      saving={projectAutomationEditorSaving}
      errorMessage={projectAutomationEditorError}
      resolveTriggerName={resolveProjectAutomationTriggerName}
      onCancel={() => { if (!projectAutomationEditorSaving) { setProjectAutomationEditorOpen(false); setProjectAutomationEditorError(null) } }}
      onSave={(input) => { void handleProjectAutomationEditorSave(input) }}
    />
  ) : null

  // The create editor lives at the shell level: the page's 「+」, the list's
  // empty-state entry and the composer's 「新建常用提示词…」 bus event all
  // land here (CMD-07 / CMD-12).
  const projectPromptsCreateDialog = (isProjectTab && projectSkillsScope) ? (
    <ProjectPromptEditorDialog
      open={projectPromptsCreateOpen}
      editing={null}
      existingNames={projectPromptsDirectory.prompts.map((prompt) => prompt.name)}
      // P3-11: the per-project 100-prompt ceiling pre-checks here with its own
      // line (the wire answers pprompt_validation_error; the client explains).
      countLimitReached={projectPromptsDirectory.prompts.length >= PROJECT_PROMPT_COUNT_SOFT_LIMIT}
      saving={projectPromptsSaving}
      errorMessage={projectPromptsCreateError}
      onCancel={() => { if (!projectPromptsSaving) { setProjectPromptsCreateOpen(false); setProjectPromptsCreateError(null) } }}
      onSave={(input) => { void handleProjectPromptCreate(input) }}
    />
  ) : null

  // ==========================================================================
  // POO-393 U3 — the project sub-views' unified Esc exit. Both actions are
  // DEFINED BEFORE `chat.stopProcessing` in the registry, so while a view is
  // open Esc lands HERE and consumes the key: the view closes even while the
  // focused session is processing (deliberately NO !processing gate — the
  // conversation interrupt keeps its double-Esc contract on the chat view
  // itself, where these actions are disabled). `view.projectContextBack`
  // (文件 view, ChatPage) is untouched.
  // ==========================================================================
  /** Esc leaves the skills view ONE layer at a time — the layering reduces in
   * resolveProjectSkillsEscapeTarget (unit-tested; see the resolver's contract
   * notes: desktop has no list-only main area, so desktop detail → close). */
  const handleProjectSkillsEscape = useCallback(() => {
    const target = resolveProjectSkillsEscapeTarget({
      isCompact: isAutoCompact,
      historyOpen: projectSkillsHistoryOpen,
      main: projectSkillsMain,
      overlayState: projectSkillsOverlayState,
    })
    // Defensive (theoretical layer): while the history drawer is up it
    // registers a dismissible layer, so the `!hasOpenOverlay()` gate below
    // disables THIS action and the drawer closes through its own
    // DismissibleLayerProvider Esc handling — this branch only fires if that
    // layer registration ever lapses (same posture as the prompts side's
    // 'close-create-editor' branch).
    if (target === 'close-history') {
      setProjectSkillsHistoryOpen(false)
      return
    }
    if (target === 'back-to-detail') {
      const back = resolveProjectSkillsReviewBack({ isCompact: isAutoCompact })
      setProjectSkillsMain(back.main)
      if (back.clearSelection) clearProjectSkillsSelection()
      return
    }
    if (target === 'back-to-list') {
      clearProjectSkillsSelection()
      return
    }
    handleProjectSkillsCloseView()
  }, [clearProjectSkillsSelection, handleProjectSkillsCloseView, isAutoCompact, projectSkillsHistoryOpen, projectSkillsMain, projectSkillsOverlayState])
  useAction('view.projectSkillsBack', handleProjectSkillsEscape, {
    enabled: () => projectSkillsViewOpen && !hasOpenOverlay(),
  })

  /** Same layering for the prompts view via resolveProjectPromptsEscapeTarget
   * (the create-editor branch is defensive — while it is up the overlay gate
   * below disables this action and Radix owns the key). */
  const handleProjectPromptsEscape = useCallback(() => {
    const target = resolveProjectPromptsEscapeTarget({
      isCompact: isAutoCompact,
      createEditorOpen: projectPromptsCreateOpen,
      main: projectPromptsMain,
      overlayState: projectPromptsOverlayState,
    })
    if (target === 'close-create-editor') {
      setProjectPromptsCreateOpen(false)
      setProjectPromptsCreateError(null)
      return
    }
    if (target === 'back-to-detail') {
      setProjectPromptsMain('detail')
      return
    }
    if (target === 'back-to-list') {
      setSelectedProjectPromptId(null)
      return
    }
    handleProjectPromptsCloseView()
  }, [handleProjectPromptsCloseView, isAutoCompact, projectPromptsCreateOpen, projectPromptsMain, projectPromptsOverlayState])
  useAction('view.projectPromptsBack', handleProjectPromptsEscape, {
    enabled: () => projectPromptsViewOpen && !hasOpenOverlay(),
  })

  // POO-393 U3: re-clicking the ACTIVE project tab (TabShellContext's
  // reactivateTab) broadcasts TAB_REACTIVATED_EVENT — the workspace returns
  // its own surfaces to their starting points: skills view and prompts view
  // close back to the conversation (ChatPage handles the 文件/事实 page on
  // its own state). The detail tabId filters foreign reactivations
  // (multi-project tabs). Drafts and scroll survive: nothing unmounts.
  React.useEffect(() => {
    const handleTabReactivated = (event: Event) => {
      const reactivatedTabId = (event as CustomEvent<{ tabId?: string }>).detail?.tabId
      if (!reactivatedTabId || reactivatedTabId !== shellActiveTab.id) return
      if (shellActiveTab.type !== 'project') return
      if (projectSkillsViewOpen) handleProjectSkillsCloseView()
      if (projectPromptsViewOpen) handleProjectPromptsCloseView()
      if (projectAutomationsViewOpen) closeProjectAutomationsView()
    }
    window.addEventListener(TAB_REACTIVATED_EVENT, handleTabReactivated)
    return () => window.removeEventListener(TAB_REACTIVATED_EVENT, handleTabReactivated)
  }, [closeProjectAutomationsView, handleProjectPromptsCloseView, handleProjectSkillsCloseView, projectAutomationsViewOpen, projectPromptsViewOpen, projectSkillsViewOpen, shellActiveTab])

  const workspaceSessionMetas = useMemo(() => {
    const metas = Array.from(sessionMetaMap.values())
    if (!activeWorkspaceId) return metas.filter(s => !s.hidden)
    return metas.filter(s =>
      !s.hidden
      && (s.workspaceId === activeWorkspaceId || (remoteWorkspaceId && s.workspaceId === remoteWorkspaceId))
      && (!activeProject || s.projectId === activeProject.projectId)
    )
  }, [sessionMetaMap, activeWorkspaceId, remoteWorkspaceId, activeProject])

  // Active sessions exclude archived - use this for all counts and filters except archived view
  const activeSessionMetas = useMemo(() => {
    return workspaceSessionMetas.filter(s => !s.isArchived)
  }, [workspaceSessionMetas])

  // POO-416 C5: the write-only workspaceUnreadMap state and its three writer
  // effects were removed as dead code — their only declared consumers
  // (WorkspaceSwitcher props) have no render site, and the main process's
  // unread badge side effects run independently of any renderer subscription.

  // Count sessions by todo state (scoped to workspace)
  const isMetaDone = (s: SessionMeta) => s.sessionStatus === 'done' || s.sessionStatus === 'cancelled'
  const flaggedCount = activeSessionMetas.filter(s => s.isFlagged).length
  const archivedCount = workspaceSessionMetas.filter(s => s.isArchived).length

  // Compute session counts per label (cumulative: parent includes descendants).
  // Flatten the tree for iteration, use the tree for descendant lookups.
  // Uses activeSessionMetas to exclude archived sessions from counts.
  const labelCounts = useMemo(() => {
    const allLabels = flattenLabels(labelConfigs)
    const counts: Record<string, number> = {}
    for (const label of allLabels) {
      // Direct count: sessions explicitly tagged with this label (handles valued entries like "priority::3")
      const directCount = activeSessionMetas.filter(
        s => s.labels?.some(l => extractLabelId(l) === label.id)
      ).length
      counts[label.id] = directCount
    }
    // Add descendant counts to parents (cumulative)
    for (const label of allLabels) {
      const descendants = getDescendantIds(labelConfigs, label.id)
      if (descendants.length > 0) {
        const descendantCount = activeSessionMetas.filter(
          s => s.labels?.some(l => descendants.includes(extractLabelId(l)))
        ).length
        counts[label.id] = (counts[label.id] || 0) + descendantCount
      }
    }
    return counts
  }, [activeSessionMetas, labelConfigs])

  // Count sessions by individual todo state (dynamic based on effectiveSessionStatuses)
  // Uses activeSessionMetas to exclude archived sessions from counts.
  const sessionStatusCounts = useMemo(() => {
    const counts: Record<SessionStatusId, number> = {}
    // Initialize counts for all dynamic statuses
    for (const state of effectiveSessionStatuses) {
      counts[state.id] = 0
    }
    // Count sessions
    for (const s of activeSessionMetas) {
      const state = (s.sessionStatus || 'todo') as SessionStatusId
      // Increment count (initialize to 0 if status not in effectiveSessionStatuses yet)
      counts[state] = (counts[state] || 0) + 1
    }
    return counts
  }, [activeSessionMetas, effectiveSessionStatuses])

  // Count sources by type for the Sources dropdown subcategories
  const sourceTypeCounts = useMemo(() => {
    const counts = { api: 0, mcp: 0, local: 0 }
    for (const source of sources) {
      const t = source.config.type
      if (t === 'api' || t === 'mcp' || t === 'local') {
        counts[t]++
      }
    }
    return counts
  }, [sources])

  // Count automations by type for the Automations dropdown subcategories
  const automationTypeCounts = useMemo(() => {
    const counts = { scheduled: 0, event: 0, agentic: 0 }
    for (const automation of automations) {
      if (automation.event === 'SchedulerTick') counts.scheduled++
      else if ((APP_EVENTS as string[]).includes(automation.event)) counts.event++
      else if ((AGENT_EVENTS as string[]).includes(automation.event)) counts.agentic++
    }
    return counts
  }, [automations])

  // Filter session metadata based on sidebar mode and chat filter
  const filteredSessionMetas = useMemo(() => {
    // When in sources mode, return empty (no sessions to show)
    if (!sessionFilter) {
      return []
    }

    let result: SessionMeta[]

    switch (sessionFilter.kind) {
      case 'allSessions':
        // "All Sessions" - shows active (non-archived) sessions
        result = activeSessionMetas
        break
      case 'flagged':
        result = activeSessionMetas.filter(s => s.isFlagged)
        break
      case 'archived':
        // Archived view shows only archived sessions
        result = workspaceSessionMetas.filter(s => s.isArchived)
        break
      case 'state':
        // Filter by specific todo state (excludes archived)
        result = activeSessionMetas.filter(s => (s.sessionStatus || 'todo') === sessionFilter.stateId)
        break
      case 'label': {
        if (sessionFilter.labelId === '__all__') {
          // "Labels" header: show all active sessions that have at least one label
          result = activeSessionMetas.filter(s => s.labels && s.labels.length > 0)
        } else {
          // Specific label: includes sessions tagged with this label or any descendant
          const descendants = getDescendantIds(labelConfigs, sessionFilter.labelId)
          const matchIds = new Set([sessionFilter.labelId, ...descendants])
          result = activeSessionMetas.filter(
            s => s.labels?.some(l => matchIds.has(extractLabelId(l)))
          )
        }
        break
      }
      case 'view': {
        // Filter by view: __all__ shows any session matched by any view,
        // otherwise filter to the specific view (excludes archived)
        result = activeSessionMetas.filter(s => {
          const matched = evaluateViews(s)
          if (sessionFilter.viewId === '__all__') {
            return matched.length > 0
          }
          return matched.some(v => v.id === sessionFilter.viewId)
        })
        break
      }
      default:
        result = activeSessionMetas
    }

    // Apply secondary filters (status + labels, AND-ed together) in ALL views.
    // These layer on top of the primary sessionFilter to allow further narrowing.
    // Each filter supports include/exclude modes:
    //   - Includes: if any exist, only matching items pass
    //   - Excludes: matching items are removed (applied after includes)
    if (listFilter.size > 0) {
      const statusIncludes = new Set<SessionStatusId>()
      const statusExcludes = new Set<SessionStatusId>()
      for (const [id, mode] of listFilter) {
        if (mode === 'include') statusIncludes.add(id)
        else statusExcludes.add(id)
      }
      if (statusIncludes.size > 0) {
        result = result.filter(s => statusIncludes.has((s.sessionStatus || 'todo') as SessionStatusId))
      }
      if (statusExcludes.size > 0) {
        result = result.filter(s => !statusExcludes.has((s.sessionStatus || 'todo') as SessionStatusId))
      }
    }
    // Filter by labels — supports include/exclude with descendant expansion
    if (labelFilter.size > 0) {
      const labelIncludes = new Set<string>()
      const labelExcludes = new Set<string>()
      for (const [id, mode] of labelFilter) {
        // Expand to include descendant label IDs
        const ids = [id, ...getDescendantIds(labelConfigs, id)]
        for (const expandedId of ids) {
          if (mode === 'include') labelIncludes.add(expandedId)
          else labelExcludes.add(expandedId)
        }
      }
      if (labelIncludes.size > 0) {
        result = result.filter(s =>
          s.labels?.some(l => labelIncludes.has(extractLabelId(l)))
        )
      }
      if (labelExcludes.size > 0) {
        result = result.filter(s =>
          !s.labels?.some(l => labelExcludes.has(extractLabelId(l)))
        )
      }
    }

    return result
  }, [workspaceSessionMetas, activeSessionMetas, sessionFilter, listFilter, labelFilter, labelConfigs])

  // Derive "pinned" (non-removable) filters from the current sessionFilter path.
  // These represent filters that are implicit in the current deeplink/route and
  // should be displayed as fixed chips in the filter bar that users cannot remove.
  const pinnedFilters = useMemo(() => {
    if (!sessionFilter) return { pinnedStatusId: null as string | null, pinnedLabelId: null as string | null, pinnedFlagged: false }
    switch (sessionFilter.kind) {
      case 'state':
        return { pinnedStatusId: sessionFilter.stateId, pinnedLabelId: null, pinnedFlagged: false }
      case 'label':
        // Don't pin the __all__ pseudo-label — that just means "any label"
        return { pinnedStatusId: null, pinnedLabelId: sessionFilter.labelId !== '__all__' ? sessionFilter.labelId : null, pinnedFlagged: false }
      case 'flagged':
        return { pinnedStatusId: null, pinnedLabelId: null, pinnedFlagged: true }
      default:
        return { pinnedStatusId: null, pinnedLabelId: null, pinnedFlagged: false }
    }
  }, [sessionFilter])

  // Ensure session messages are loaded when selected
  React.useEffect(() => {
    if (session.selected) {
      ensureMessagesLoaded(session.selected)
    }
  }, [session.selected, ensureMessagesLoaded])

  // Wrap delete handler to clear selection when deleting the currently selected session
  // This prevents stale state during re-renders that could cause crashes
  const handleDeleteSession = useCallback(async (sessionId: string, skipConfirmation?: boolean): Promise<boolean> => {
    // Clear selection first if this is the selected session
    if (session.selected === sessionId) {
      setSession({ selected: null })
    }
    return onDeleteSession(sessionId, skipConfirmation)
  }, [session.selected, setSession, onDeleteSession])

  // Extend context value with local overrides (wrapped onDeleteSession, sources, skills, labels, enabledModes, rightSidebarOpenButton, effectiveSessionStatuses)
  const appShellContextValue = React.useMemo<AppShellContextType>(() => ({
    ...contextValue,
    onDeleteSession: handleDeleteSession,
    enabledSources: sources,
    skills: skillsWithLiveSafety,
    activeSessionId: session.selected ?? undefined,
    activeSessionWorkingDirectory,
    labels: displayLabelConfigs,
    onSessionLabelsChange: handleSessionLabelsChange,
    enabledModes,
    defaultPermissionMode,
    sessionStatuses: effectiveSessionStatuses,
    onSessionSourcesChange: handleSessionSourcesChange,
    // Spec D5: the header entry lives entirely in the U4a component — hidden
    // without an area, the 右栏入口 (PanelRight) toggle with one, the
    // standalone-window chip once U6 fills `popout`. Toggle =
    // browserArea.setCollapsed on this area.
    rightSidebarButton: (
      <BrowserAreaEntry
        hasArea={sessionAreaHasTabs}
        collapsed={sessionBrowserArea?.info.collapsed ?? false}
        // U6: the mirror's carrier state — non-null while the standalone
        // window hosts the area (the chip renders 「在独立窗口中 · 放回主窗口」, or the
        // narrow 「在独立窗口中 · 显示」).
        popout={sessionBrowserArea ? sessionBrowserArea.info.popout != null : null}
        // Spec D5 active look = the assistant is operating (U3b/U4a M4 contract:
        // taken_over keeps the badge on the tab but the entry goes quiet).
        agentControlActive={agentControlOperating(sessionBrowserArea?.agentControl)}
        narrow={isAutoCompact}
        onToggle={() => {
          if (!session.selected || !sessionBrowserArea) return
          // r1 (review M2): NARROW there is no pane to expand into — the
          // entry click is a MANUAL pop-out (focused, upgraded so widening
          // will not return it), with the collapse flag cleared.
          if (isAutoCompact) {
            void browserArea.setCollapsed(session.selected, false)
            void browserArea.popOut(session.selected, true)
            return
          }
          void browserArea.setCollapsed(session.selected, !sessionBrowserArea.info.collapsed)
        }}
        onReturn={() => {
          // U6 (Spec D5/D6): 「在独立窗口中 · 放回主窗口」 — the area moves back to the
          // pane; Main parks the tabs off the carrier, the pane re-embeds.
          // (Narrow layout has no pane: the r1 narrow-layout hook collapses
          // the area when the carrier disappears — review M2.)
          if (!session.selected) return
          void browserArea.returnToSidebar(session.selected)
        }}
        onFocusPopout={() => {
          // U6 (Spec D5 narrow chip): 「在独立窗口中 · 显示」. r1 (review M2):
          // narrow = MANUAL pop-out — an AUTO carrier upgrades to manual
          // (widening will not return it) and a collapsed area re-opens; the
          // manual reveal is the ONLY carrier path that focuses.
          if (!session.selected) return
          if (isAutoCompact) {
            void browserArea.setCollapsed(session.selected, false)
            void browserArea.popOut(session.selected, true)
            return
          }
          void browserArea.focusPopout(session.selected)
        }}
      />
    ),
    isCompactMode: isAutoCompact,
    // POO-249 PROJ-UI-09/10 + POO-398 规则 03/05: floating session list state
    // and restore handlers. The POO-393 hover preview and pinned toggle stay
    // (dev retained them alongside the space-derived overlay form); POO-398
    // adds the restore-dead-click disabled state below.
    isSessionListOverlayMode: navigatorAsOverlay,
    isSessionListOverlayOpen: navigatorAsOverlay && navigatorOverlayOpen,
    // 复审 P3: the restore action is a dead click while the overlay form
    // already hosts the open overlay (the column cannot land) — the header
    // button renders disabled with its aria label kept.
    isSessionListRestoreDisabled: spaceDecision.form === 'overlay' && navigatorOverlayOpen,
    onToggleSessionListOverlay: handleToggleNavigatorOverlay,
    onRestoreSessionList: handleRestoreSessionList,
    onSessionListHoverEnter: handleSessionListHoverEnter,
    onSessionListHoverLeave: handleSessionListHoverLeave,
    isSessionListPinned: !navigatorAsOverlay,
    onSetSessionListPinned: handleSetSessionListPinned,
    isProjectTab,
    // Search state for ChatDisplay highlighting
    sessionListSearchQuery: searchActive ? searchQuery : undefined,
    isSearchModeActive: searchActive,
    chatDisplayRef,
    onChatMatchInfoChange: handleChatMatchInfoChange,
    onTestAutomation: handleTestAutomation,
    onToggleAutomation: handleToggleAutomation,
    onDuplicateAutomation: handleDuplicateAutomation,
    onDeleteAutomation: handleDeleteAutomation,
    automationTestResults,
    getAutomationHistory,
    onReplayAutomation: handleReplayAutomation,
  }), [contextValue, activeWorkspaceId, remoteWorkspaceId, handleDeleteSession, sources, skillsWithLiveSafety, session.selected, activeSessionWorkingDirectory, displayLabelConfigs, handleSessionLabelsChange, enabledModes, defaultPermissionMode, effectiveSessionStatuses, handleSessionSourcesChange, isAutoCompact, navigatorAsOverlay, navigatorOverlayOpen, spaceDecision.form, handleToggleNavigatorOverlay, handleRestoreSessionList, handleSessionListHoverEnter, handleSessionListHoverLeave, handleSetSessionListPinned, isProjectTab, searchActive, searchQuery, handleChatMatchInfoChange, handleTestAutomation, handleToggleAutomation, handleDuplicateAutomation, handleDeleteAutomation, automationTestResults, getAutomationHistory, handleReplayAutomation, browserArea, sessionBrowserArea, sessionAreaHasTabs])

  // Persist expanded folders to localStorage (workspace-scoped)
  React.useEffect(() => {
    if (!activeWorkspaceId) return
    storage.set(storage.KEYS.expandedFolders, [...expandedFolders], activeWorkspaceId)
  }, [expandedFolders, activeWorkspaceId])

  // Persist sidebar visibility to localStorage; POO-191 mirrors the same fact
  // to the TopBar view controls (atoms read-only — the shell stays the truth).
  // POO-207: storage keeps the workspace-wide preference (the project-tab
  // collapse never writes it) while the mirror carries the EFFECTIVE value so
  // the bar's view controls read what the shell is actually showing.
  const setWorkbenchSidebarVisible = useSetAtom(workbenchSidebarVisibleAtom)
  React.useEffect(() => {
    storage.set(storage.KEYS.sidebarVisible, isSidebarVisible)
    setWorkbenchSidebarVisible(effectiveSidebarVisible)
  }, [isSidebarVisible, effectiveSidebarVisible, setWorkbenchSidebarVisible])

  // Persist per-view filter map to localStorage (workspace-scoped)
  React.useEffect(() => {
    if (!activeWorkspaceId) return
    storage.set(storage.KEYS.viewFilters, viewFiltersMap, activeWorkspaceId)
  }, [viewFiltersMap, activeWorkspaceId])

  // Persist sidebar section collapsed states (workspace-scoped)
  React.useEffect(() => {
    if (!activeWorkspaceId) return
    storage.set(storage.KEYS.collapsedSidebarItems, [...collapsedItems], activeWorkspaceId)
  }, [collapsedItems, activeWorkspaceId])

  const handleAllSessionsClick = useCallback(() => {
    setProjectSkillsViewOpen(false)
    clearProjectSkillsSelection()
    navigate(routes.view.allSessions())
  }, [clearProjectSkillsSelection])

  const handleFlaggedClick = useCallback(() => {
    setProjectSkillsViewOpen(false)
    clearProjectSkillsSelection()
    navigate(routes.view.flagged())
  }, [clearProjectSkillsSelection])

  const handleArchivedClick = useCallback(() => {
    setProjectSkillsViewOpen(false)
    clearProjectSkillsSelection()
    navigate(routes.view.archived())
  }, [clearProjectSkillsSelection])

  // Handler for individual todo state views
  const handleSessionStatusClick = useCallback((stateId: SessionStatusId) => {
    setProjectSkillsViewOpen(false)
    clearProjectSkillsSelection()
    navigate(routes.view.state(stateId))
  }, [clearProjectSkillsSelection])

  // Handler for label filter views (hierarchical — includes descendant labels)
  const handleLabelClick = useCallback((labelId: string) => {
    setProjectSkillsViewOpen(false)
    clearProjectSkillsSelection()
    navigate(routes.view.label(labelId))
  }, [clearProjectSkillsSelection])

  const handleViewClick = useCallback((viewId: string) => {
    navigate(routes.view.view(viewId))
  }, [])

  // DnD handler: reorder statuses (flat list drag-and-drop)
  // Sets optimistic order immediately for instant UI feedback, then fires IPC.
  const handleStatusReorder = useCallback((orderedIds: string[]) => {
    if (!activeWorkspaceId) return
    setOptimisticStatusOrder(orderedIds)
    window.electronAPI.reorderStatuses(activeWorkspaceId, orderedIds)
  }, [activeWorkspaceId])

  // Handler for sources view (all sources)
  const handleSourcesClick = useCallback(() => {
    navigate(routes.view.sources())
  }, [])

  // Handlers for source type filter views (subcategories in Sources dropdown)
  const handleSourcesApiClick = useCallback(() => {
    navigate(routes.view.sourcesApi())
  }, [])

  const handleSourcesMcpClick = useCallback(() => {
    navigate(routes.view.sourcesMcp())
  }, [])

  const handleSourcesLocalClick = useCallback(() => {
    navigate(routes.view.sourcesLocal())
  }, [])

  // Handler for skills view
  const handleSkillsClick = useCallback(() => {
    navigate(routes.view.skills())
  }, [])

  // Handlers for automations view
  const handleAutomationsClick = useCallback(() => {
    navigate(routes.view.automations())
  }, [])

  const handleAutomationsScheduledClick = useCallback(() => {
    navigate(routes.view.automationsScheduled())
  }, [])

  const handleAutomationsEventClick = useCallback(() => {
    navigate(routes.view.automationsEvent())
  }, [])

  const handleAutomationsAgenticClick = useCallback(() => {
    navigate(routes.view.automationsAgentic())
  }, [])

  // Handler for settings view. With no arg → bare `settings` route (navigator-only
  // in compact mode, App fallback on desktop). With an arg → `settings/<subpage>`.
  const handleSettingsClick = useCallback((subpage?: SettingsSubpage) => {
    navigate(routes.view.settings(subpage))
  }, [])

  // Assistant-scope settings entry (sidebar, below Automations). Lands on the
  // first assistant category — the navigator derives the assistant scope from
  // the subpage via settings-registry.
  const handleAssistantSettingsClick = useCallback(() => {
    handleSettingsClick(ASSISTANT_SETTINGS_DEFAULT_SUBPAGE)
  }, [handleSettingsClick])

  // ============================================================================
  // EDIT POPOVER STATE
  // ============================================================================
  // State to control which EditPopover is open (triggered from context menus).
  // We use controlled popovers instead of deep links so the user can type
  // their request in the popover UI before opening a new chat window.
  // add-source variants: add-source (generic), add-source-api, add-source-mcp, add-source-local
  const [editPopoverOpen, setEditPopoverOpen] = useState<'statuses' | 'labels' | 'views' | 'add-source' | 'add-source-api' | 'add-source-mcp' | 'add-source-local' | 'add-skill' | 'add-label' | 'automation-config' | null>(null)

  // Stores the Y position of the last right-clicked sidebar item so the EditPopover
  // appears near it rather than at a fixed location. Updated synchronously before
  // the setTimeout that opens the popover, ensuring the ref is set before render.
  const editPopoverAnchorY = useRef<number>(120)
  // Tracks which label was right-clicked when opening label EditPopovers,
  // so the agent knows the target for commands like "make this red" or "add below this"
  const editLabelTargetId = useRef<string | undefined>(undefined)

  // Stores the trigger element (button) so we can keep it highlighted while the
  // EditPopover is open (after Radix removes data-state="open" on context menu close).
  const editPopoverTriggerRef = useRef<Element | null>(null)

  // Captures the bounding rect of the currently-open context menu trigger (the button).
  // Radix sets data-state="open" on the button (via ContextMenuTrigger asChild)
  // while the menu is visible, so we can locate it in the DOM at click time.
  const captureContextMenuPosition = useCallback(() => {
    const trigger = document.querySelector('.group\\/section > [data-state="open"]')
    if (trigger) {
      const rect = trigger.getBoundingClientRect()
      editPopoverAnchorY.current = rect.top
      editPopoverTriggerRef.current = trigger
    }
  }, [])

  // Sync data-edit-active attribute on the trigger element with EditPopover open state.
  // This keeps the sidebar item visually highlighted while the popover is shown,
  // since Radix's data-state="open" disappears when the context menu closes.
  useEffect(() => {
    const el = editPopoverTriggerRef.current
    if (!el) return
    if (editPopoverOpen) {
      el.setAttribute('data-edit-active', 'true')
    } else {
      el.removeAttribute('data-edit-active')
      editPopoverTriggerRef.current = null
    }
  }, [editPopoverOpen])

  // Handler for "Configure Statuses" context menu action
  // Opens the EditPopover for status configuration
  // Uses setTimeout to delay opening until after context menu closes,
  // preventing the popover from immediately closing due to focus shift
  const openConfigureStatuses = useCallback(() => {
    captureContextMenuPosition()
    setTimeout(() => setEditPopoverOpen('statuses'), 50)
  }, [captureContextMenuPosition])

  // Handler for "Configure Labels" context menu action
  // Opens the EditPopover for label configuration, storing which label was right-clicked
  const openConfigureLabels = useCallback((labelId?: string) => {
    editLabelTargetId.current = labelId
    captureContextMenuPosition()
    setTimeout(() => setEditPopoverOpen('labels'), 50)
  }, [captureContextMenuPosition])

  // Handler for "Edit Views" context menu action
  // Opens the EditPopover for view configuration
  const openConfigureViews = useCallback(() => {
    captureContextMenuPosition()
    setTimeout(() => setEditPopoverOpen('views'), 50)
  }, [captureContextMenuPosition])

  // Handler for "Delete View" context menu action
  // Removes the view from config by filtering it out and saving
  const handleDeleteView = useCallback(async (viewId: string) => {
    if (!activeWorkspace?.id) return
    try {
      const updated = viewConfigs.filter(v => v.id !== viewId)
      await window.electronAPI.saveViews(activeWorkspace.id, updated)
    } catch (err) {
      console.error('[AppShell] Failed to delete view:', err)
    }
  }, [activeWorkspace?.id, viewConfigs])

  // Handler for "Add New Label" context menu action
  // Opens the EditPopover with 'add-label' context, storing which label was right-clicked
  // so the agent knows to add the new label relative to it
  const handleAddLabel = useCallback((parentId?: string) => {
    editLabelTargetId.current = parentId
    captureContextMenuPosition()
    setTimeout(() => setEditPopoverOpen('add-label'), 50)
  }, [captureContextMenuPosition])

  // Handler for "Delete Label" context menu action
  // Deletes the label and all its descendants, stripping from sessions
  const handleDeleteLabel = useCallback(async (labelId: string) => {
    if (!activeWorkspace?.id) return
    try {
      await window.electronAPI.deleteLabel(activeWorkspace.id, labelId)
    } catch (err) {
      console.error('[AppShell] Failed to delete label:', err)
    }
  }, [activeWorkspace?.id])

  // Handler for "Add Source" context menu action
  // Opens the EditPopover for adding a new source
  // Optional sourceType param allows filter-aware context (from subcategory menus or filtered views)
  const openAddSource = useCallback((sourceType?: 'api' | 'mcp' | 'local') => {
    captureContextMenuPosition()
    const key = sourceType ? `add-source-${sourceType}` as const : 'add-source' as const
    setTimeout(() => setEditPopoverOpen(key), 50)
  }, [captureContextMenuPosition])

  // Handler for "Add Skill" context menu action
  // Opens the EditPopover for adding a new skill
  const openAddSkill = useCallback(() => {
    captureContextMenuPosition()
    setTimeout(() => setEditPopoverOpen('add-skill'), 50)
  }, [captureContextMenuPosition])

  // Handler for "Add Automation" context menu action
  // Opens the EditPopover for adding a new automation
  const openAddAutomation = useCallback(() => {
    captureContextMenuPosition()
    setTimeout(() => setEditPopoverOpen('automation-config'), 50)
  }, [captureContextMenuPosition])

  // Create a new chat and select it
  const handleNewChat = useCallback((newPanel: boolean = false) => {
    if (!activeWorkspace) {
      // POO-117 P117-06: the scope is not ready (e.g. mid space switch) — the
      // request must not die silently, the user is told to wait and retry.
      toast.error(t('toast.newChatNotReady'))
      return
    }

    // Exit search mode and switch to All Sessions
    setSearchActive(false)
    setSearchQuery('')

    // Delegate to NavigationContext which handles session creation
    navigate(
      routes.action.newSession(),
      newPanel ? { newPanel: true, targetLaneId: 'main' } : undefined
    )

    // Focus the chat input after navigation completes
    setTimeout(() => focusZone('chat', { intent: 'programmatic' }), 50)
  }, [activeWorkspace, focusZone, navigate, t])

  // Create a new workspace browser and open it in the unified right sidebar.
  const handleNewBrowserWindow = useCallback(async () => {
    try {
      const instanceId = await window.electronAPI.browserPane.create({
        show: false,
      })
      await window.electronAPI.browserPane.focus(instanceId)
    } catch (error) {
      console.error('[Chat] Failed to create browser window:', error)
      toast.error(t('toast.failedToCreateBrowser'))
    }
  }, [t])

  // Delete Source - simplified since agents system is removed
  const handleDeleteSource = useCallback(async (sourceSlug: string) => {
    if (!activeWorkspace) return
    try {
      await window.electronAPI.deleteSource(activeWorkspace.id, sourceSlug)
      toast.success(t('toast.deletedSource'))
    } catch (error) {
      console.error('[Chat] Failed to delete source:', error)
      toast.error(t('toast.failedToDeleteSource'))
    }
  }, [activeWorkspace])

  // Delete Skill
  const handleDeleteSkill = useCallback(async (skillSlug: string) => {
    if (!activeWorkspace) return
    try {
      const outcome = await deleteWorkspaceSkillWithModifiedConfirmation({
        workspaceId: activeWorkspace.id,
        slug: skillSlug,
        api: window.electronAPI,
        confirmPermanentDelete: () => requestDeleteConfirm({
          testId: 'skill-force-delete-confirm',
          title: t('creatorSkills.uninstall.forceDeleteTitle'),
          description: t('creatorSkills.uninstall.confirmForceDeleteModified'),
          confirmLabel: t('creatorSkills.uninstall.forceDeleteConfirm'),
        }),
      })
      if (outcome.status === 'error') {
        toast.error(translateCreatorSkillError(t, outcome.result), {
          description: creatorSkillErrorDiagnostic(outcome.result),
        })
        return
      }
      toast.success(
        outcome.status === 'detached'
          ? t('creatorSkills.uninstall.detached')
          : outcome.status === 'force_deleted'
            ? t('creatorSkills.uninstall.forceDeleted')
            : t('toast.deletedSkill', { slug: skillSlug }),
      )
    } catch (error) {
      console.error('[Chat] Failed to delete skill:', error)
      toast.error(t('toast.failedToDeleteSkill'))
    }
  }, [activeWorkspace, t, requestDeleteConfirm])

  // Respond to menu bar "New Chat" trigger
  const menuTriggerRef = useRef(menuNewChatTrigger)
  useEffect(() => {
    // Skip initial render
    if (menuTriggerRef.current === menuNewChatTrigger) return
    menuTriggerRef.current = menuNewChatTrigger
    handleNewChat()
  }, [menuNewChatTrigger, handleNewChat])

  // Unified sidebar items: nav buttons only (agents system removed)
  type SidebarItem = {
    id: string
    type: 'nav'
    action?: () => void
  }

  const unifiedSidebarItems = React.useMemo((): SidebarItem[] => {
    const result: SidebarItem[] = []

    // 1. Sessions section: All Sessions (expandable) with status items, Flagged, Archived as children
    result.push({ id: 'nav:allSessions', type: 'nav', action: handleAllSessionsClick })
    for (const state of effectiveSessionStatuses) {
      result.push({ id: `nav:state:${state.id}`, type: 'nav', action: () => handleSessionStatusClick(state.id) })
    }
    result.push({ id: 'nav:flagged', type: 'nav', action: handleFlaggedClick })
    result.push({ id: 'nav:archived', type: 'nav', action: handleArchivedClick })

    // 2. Labels section header + regular label tree for keyboard nav
    result.push({ id: 'nav:labels', type: 'nav', action: () => handleLabelClick('__all__') })
    // Flatten regular label tree for keyboard navigation (depth-first)
    const flattenTree = (nodes: LabelTreeNode[]) => {
      for (const node of nodes) {
        if (node.label) {
          result.push({ id: `nav:label:${node.fullId}`, type: 'nav', action: () => handleLabelClick(node.fullId) })
        }
        if (node.children.length > 0) flattenTree(node.children)
      }
    }
    flattenTree(labelTree)

    // 3. Sources, Skills, Automations, Settings
    result.push({ id: 'nav:sources', type: 'nav', action: handleSourcesClick })
    result.push({ id: 'nav:skills', type: 'nav', action: handleSkillsClick })
    result.push({ id: 'nav:automations', type: 'nav', action: handleAutomationsClick })
    result.push({ id: 'nav:settings', type: 'nav', action: handleAssistantSettingsClick })

    return result
  }, [handleAllSessionsClick, handleFlaggedClick, handleArchivedClick, handleSessionStatusClick, effectiveSessionStatuses, handleLabelClick, labelTree, handleSourcesClick, handleSkillsClick, handleAutomationsClick, handleAssistantSettingsClick])

  // Toggle folder expanded state
  const handleToggleFolder = React.useCallback((path: string) => {
    setExpandedFolders(prev => {
      const next = new Set(prev)
      if (next.has(path)) {
        next.delete(path)
      } else {
        next.add(path)
      }
      return next
    })
  }, [])

  // Get props for any sidebar item (unified roving tabindex pattern)
  const getSidebarItemProps = React.useCallback((id: string) => ({
    tabIndex: focusedSidebarItemId === id ? 0 : -1,
    'data-focused': focusedSidebarItemId === id,
    ref: (el: HTMLElement | null) => {
      if (el) {
        sidebarItemRefs.current.set(id, el)
      } else {
        sidebarItemRefs.current.delete(id)
      }
    },
  }), [focusedSidebarItemId])

  // Unified sidebar keyboard navigation
  const handleSidebarKeyDown = React.useCallback((e: React.KeyboardEvent) => {
    if (!sidebarFocused || unifiedSidebarItems.length === 0) return

    const currentIndex = unifiedSidebarItems.findIndex(item => item.id === focusedSidebarItemId)
    const currentItem = currentIndex >= 0 ? unifiedSidebarItems[currentIndex] : null

    switch (e.key) {
      case 'ArrowDown': {
        e.preventDefault()
        const nextIndex = currentIndex < unifiedSidebarItems.length - 1 ? currentIndex + 1 : 0
        const nextItem = unifiedSidebarItems[nextIndex]
        setFocusedSidebarItemId(nextItem.id)
        sidebarItemRefs.current.get(nextItem.id)?.focus()
        break
      }
      case 'ArrowUp': {
        e.preventDefault()
        const prevIndex = currentIndex > 0 ? currentIndex - 1 : unifiedSidebarItems.length - 1
        const prevItem = unifiedSidebarItems[prevIndex]
        setFocusedSidebarItemId(prevItem.id)
        sidebarItemRefs.current.get(prevItem.id)?.focus()
        break
      }
      case 'ArrowLeft': {
        e.preventDefault()
        // At boundary - do nothing (Left doesn't change zones from sidebar)
        break
      }
      case 'ArrowRight': {
        e.preventDefault()
        // Move to next zone (navigator) - keyboard navigation. Same overlay
        // awareness as ⌃2 (FX3 P2-7): a closed overlay would swallow focus.
        focusNavigatorZone()
        break
      }
      case 'Enter':
      case ' ': {
        e.preventDefault()
        if (currentItem?.type === 'nav' && currentItem.action) {
          currentItem.action()
        }
        break
      }
      case 'Home': {
        e.preventDefault()
        if (unifiedSidebarItems.length > 0) {
          const firstItem = unifiedSidebarItems[0]
          setFocusedSidebarItemId(firstItem.id)
          sidebarItemRefs.current.get(firstItem.id)?.focus()
        }
        break
      }
      case 'End': {
        e.preventDefault()
        if (unifiedSidebarItems.length > 0) {
          const lastItem = unifiedSidebarItems[unifiedSidebarItems.length - 1]
          setFocusedSidebarItemId(lastItem.id)
          sidebarItemRefs.current.get(lastItem.id)?.focus()
        }
        break
      }
    }
  }, [sidebarFocused, unifiedSidebarItems, focusedSidebarItemId, focusNavigatorZone])

  // Focus sidebar item when sidebar zone gains focus
  React.useEffect(() => {
    if (sidebarFocused && unifiedSidebarItems.length > 0) {
      // Set focused item if not already set
      const itemId = focusedSidebarItemId || unifiedSidebarItems[0].id
      if (!focusedSidebarItemId) {
        setFocusedSidebarItemId(itemId)
      }
      // Actually focus the DOM element
      requestAnimationFrame(() => {
        sidebarItemRefs.current.get(itemId)?.focus()
      })
    }
  }, [sidebarFocused, focusedSidebarItemId, unifiedSidebarItems])

  // Get title based on navigation state
  const listTitle = React.useMemo(() => {
    // Sources navigator
    if (isSourcesNavigation(navState)) {
      return t("sidebar.sources")
    }

    // Skills navigator
    if (isSkillsNavigation(navState)) {
      return t("sidebar.allSkills")
    }

    // Automations navigator
    if (isAutomationsNavigation(navState)) {
      if (!automationFilter) return t("sidebar.allAutomations")
      switch (automationFilter.automationType) {
        case 'scheduled': return t("sidebar.scheduled")
        case 'event': return t("sidebar.eventBased")
        case 'agentic': return t("sidebar.agentic")
        default: return t("sidebar.allAutomations")
      }
    }

    // Settings navigator
    if (isSettingsNavigation(navState)) return t("sidebar.settings")

    // Sessions navigator - use sessionFilter
    if (!sessionFilter) return t("sidebar.allSessions")

    switch (sessionFilter.kind) {
      case 'flagged':
        return t("sidebar.flagged")
      case 'state': {
        const state = effectiveSessionStatuses.find(s => s.id === sessionFilter.stateId)
        return state ? getStatusLabel(state, t) : t("sidebar.allSessions")
      }
      case 'label':
        return sessionFilter.labelId === '__all__' ? t("sidebar.labels") : getLabelDisplayName(labelConfigs, sessionFilter.labelId)
      case 'view':
        return sessionFilter.viewId === '__all__' ? t("sidebar.views") : viewConfigs.find(v => v.id === sessionFilter.viewId)?.name || t("sidebar.views")
      default:
        return t("sidebar.allSessions")
    }
  }, [navState, t, sessionFilter, automationFilter, labelConfigs, viewConfigs, effectiveSessionStatuses])

  const projectSkillsNavHeaderState = useMemo(() => resolveProjectSkillsNavigatorState({
    isProjectTab,
    projectSkillsViewOpen,
    isSessionsNav: isSessionsNavigation(navState),
    defaultTitle: listTitle,
    projectSkillsTitle: t('projectSkills.title'),
  }), [isProjectTab, projectSkillsViewOpen, navState, listTitle, t])
  // POO-305 D5: the prompts view shares the navigator header — the two
  // project views are mutually exclusive, so the open one wins the title.
  const projectPromptsNavHeaderState = useMemo(() => resolveProjectSkillsNavigatorState({
    isProjectTab,
    projectSkillsViewOpen: projectPromptsViewOpen,
    isSessionsNav: isSessionsNavigation(navState),
    defaultTitle: listTitle,
    projectSkillsTitle: t('projectPrompts.title'),
  }), [isProjectTab, projectPromptsViewOpen, navState, listTitle, t])
  // POO-497 PA-UI: the automations view rides the same header — its open
  // state wins (the three project views stay mutually exclusive).
  const projectAutomationsNavHeaderState = useMemo(() => resolveProjectSkillsNavigatorState({
    isProjectTab,
    projectSkillsViewOpen: projectAutomationsViewOpen,
    isSessionsNav: isSessionsNavigation(navState),
    defaultTitle: listTitle,
    projectSkillsTitle: t('projectAutomations.title'),
  }), [isProjectTab, projectAutomationsViewOpen, navState, listTitle, t])
  const projectNavHeaderState = projectAutomationsViewOpen
    ? projectAutomationsNavHeaderState
    : (projectPromptsViewOpen ? projectPromptsNavHeaderState : projectSkillsNavHeaderState)
  // Each node renders with condensed height (compact: true) since many labels expected.
  // Clicking any label navigates to its filter view; the chevron toggles expand/collapse.
  const buildLabelSidebarItems = useCallback((nodes: LabelTreeNode[]): any[] => {
    return nodes.map(node => {
      const hasChildren = node.children.length > 0
      const isActive = sessionFilter?.kind === 'label' && sessionFilter.labelId === node.fullId
      const count = labelCounts[node.fullId] || 0

      const item: any = {
        id: `nav:label:${node.fullId}`,
        title: node.label?.name || node.segment.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' '),
        label: count > 0 ? String(count) : undefined,
        // Show label type icon (Hash/Calendar/Type) right-aligned before count, with tooltip explaining the type
        afterTitle: node.label?.valueType ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="flex items-center"><LabelValueTypeIcon valueType={node.label.valueType} size={10} /></span>
            </TooltipTrigger>
            <TooltipContent side="top" className="text-xs">
              {t("sidebar.labelValueTypeTooltip", { valueType: t(`sidebar.labelValueType.${node.label.valueType}`) })}
            </TooltipContent>
          </Tooltip>
        ) : undefined,
        icon: node.label && activeWorkspace?.id ? (
          <LabelIcon
            label={node.label}
            size="sm"
            hasChildren={hasChildren}
          />
        ) : <Tag className="h-3.5 w-3.5" />,
        variant: isActive ? "default" : "ghost",
        compact: true, // Reduced height for label items (many labels expected)
        // All labels navigate on click — parent and leaf alike
        onClick: () => handleLabelClick(node.fullId),
        contextMenu: {
          type: 'labels' as const,
          labelId: node.fullId,
          onConfigureLabels: openConfigureLabels,
          onAddLabel: handleAddLabel,
          onDeleteLabel: handleDeleteLabel,
        },
      }

      if (hasChildren) {
        item.expandable = true
        item.expanded = isExpanded(`nav:label:${node.fullId}`)
        // Chevron toggles expand/collapse independently of navigation
        item.onToggle = () => toggleExpanded(`nav:label:${node.fullId}`)
        item.items = buildLabelSidebarItems(node.children)
      }

      return item
    })
  }, [sessionFilter, labelCounts, activeWorkspace?.id, handleLabelClick, isExpanded, toggleExpanded, openConfigureLabels, handleAddLabel, handleDeleteLabel])

  return (
    <AppShellProvider value={appShellContextValue}>
      {/* === WORKBENCH BAR === */}
      {/* The unified workbench bar (brand + tabs + space/account actions) is
          rendered by TabShell inside the hydration gate — see
          tab-browser/TabShell.tsx. Rendering it there keeps the bar absent
          while a new ProductSpace scope hydrates (Review R33 fail-closed
          boundary) and visible on every shell surface, Home included. */}

      {/* === OUTER LAYOUT: Unified Panel Stack | Right Sidebar === */}
      {/* POO-393 U1: the POO-249 top inset + drag strip pair is retired with
          the frameless project workspace — the permanent TopBar owns the top
          edge again, so the shell mirrors the bottom PANEL_EDGE_INSET on the
          right/bottom only (compact stays 0 on all outer edges). */}
      <div
        ref={shellRef}
        data-assistant-shell="true"
        data-shell-compact={isAutoCompact || undefined}
        className="flex items-stretch relative"
        style={{
          height: '100%',
          paddingRight: isAutoCompact ? 0 : PANEL_EDGE_INSET,
          paddingBottom: isAutoCompact ? 0 : PANEL_EDGE_INSET,
          paddingLeft: 0,
          gap: PANEL_GAP,
        }}
      >
        <PanelStackContainer
          sidebarSlot={
            <div
              ref={sidebarRef}
              style={{ width: sidebarWidth, opacity: sidebarCollapsePreview ? 0.5 : undefined, transition: sidebarCollapsePreview && !sidebarPreviewReduceMotion ? 'opacity 120ms ease-out' : undefined }}
              className="h-full font-sans relative"
              data-focus-zone="sidebar"
              data-collapse-preview={sidebarCollapsePreview ? 'true' : undefined}
              tabIndex={sidebarFocused ? 0 : -1}
              onKeyDown={handleSidebarKeyDown}
            >
            <div className="flex h-full flex-col select-none">
              {/* Sidebar Top Section — POO-202: the new-session button moved to
                  the navigator (session list) header, above the list. */}
              <div className="flex-1 flex flex-col min-h-0">
                {/* Primary Nav: All Sessions (▸ Statuses, Flagged, Archived), Labels | Sources, Skills */}
                <div className="flex-1 min-h-0">
                {/* POO-205 C8 (R7): an ENTERPRISE project tab opens with the
                    project identity header — name/purpose, the members panel
                    entry and the settings gear. The workspace-global rows
                    below disappear on the same condition (sidebar trim); the
                    personal sidebar never renders this block. POO-207: the
                    tab opens with the whole sidebar collapsed, and the header
                    has no 「新建会话」 — the navigator header owns it. */}
                {isProjectTab && activeProject && (
                  <ProjectTabSidebar
                    project={activeProject}
                    onProjectSaved={handleProjectSaved}
                  />
                )}
                <LeftSidebar
                  isCollapsed={false}
                  getItemProps={getSidebarItemProps}
                  focusedItemId={focusedSidebarItemId}
                  // POO-103: no bottom-left avatar/user menu. Assistant settings
                  // live in the "Settings" row below Automations; account actions
                  // (logout, spaces) stay in the TopBar account menu.
                  // POO-205 C8 (R7): an enterprise project tab keeps ONLY the
                  // conversation-filter rows (allSessions + labels) — the
                  // whitelist trim; every other committed space passes the
                  // unified list through untouched.
                  links={trimSidebarForProjectTab([
                    // --- Sessions Section ---
                    // All Sessions: expandable with status children (sortable) + Flagged & Archived as trailing items
                    {
                      id: "nav:allSessions",
                      title: t("sidebar.allSessions"),
                      label: String(workspaceSessionMetas.length),
                      icon: Inbox,
                      variant: (!projectSkillsViewOpen && sessionFilter?.kind === 'allSessions') ? "default" : "ghost",
                      onClick: handleAllSessionsClick,
                      expandable: true,
                      expanded: isExpanded('nav:allSessions'),
                      onToggle: () => toggleExpanded('nav:allSessions'),
                      contextMenu: {
                        type: 'allSessions',
                        onConfigureStatuses: openConfigureStatuses,
                        onMarkAllRead: () => {
                          if (!activeWorkspaceId) return
                          // POO-205 C9 (R12): inside an active PROJECT tab the
                          // sweep is project-scoped — optimistic clear and the
                          // RPC both stay inside the project; any other tab
                          // keeps the workspace-wide behavior.
                          const projectId = isProjectTab && activeProject
                            ? activeProject.projectId
                            : null
                          // Optimistic: clear hasUnread on the swept session metas
                          setSessionMetaMap(prev => {
                            const next = new Map(prev)
                            for (const [id, meta] of next) {
                              if (meta.workspaceId === activeWorkspaceId && meta.hasUnread
                                && (!projectId || meta.projectId === projectId)) {
                                next.set(id, { ...meta, hasUnread: false })
                              }
                            }
                            return next
                          })
                          window.electronAPI.markAllSessionsRead(
                            activeWorkspaceId,
                            projectId ? { projectId } : undefined,
                          )
                        },
                      },
                      // Enable flat DnD reorder for status items
                      sortable: { onReorder: handleStatusReorder },
                      items: [
                        // Status items (sortable via SortableStatusList)
                        ...effectiveSessionStatuses.map(state => ({
                          id: `nav:state:${state.id}`,
                          title: getStatusLabel(state, t),
                          label: String(sessionStatusCounts[state.id] || 0),
                          icon: state.icon,
                          iconColor: state.resolvedColor,
                          iconColorable: state.iconColorable,
                          variant: (sessionFilter?.kind === 'state' && sessionFilter.stateId === state.id ? "default" : "ghost") as "default" | "ghost",
                          onClick: () => handleSessionStatusClick(state.id),
                          contextMenu: {
                            type: 'status' as const,
                            statusId: state.id,
                            onConfigureStatuses: openConfigureStatuses,
                          },
                        })),
                        // Separator: SortableStatusList splits here — items after become non-sortable trailingItems
                        { id: 'separator:states-flagged', type: 'separator' as const },
                        // Flagged (trailing, non-sortable)
                        {
                          id: "nav:flagged",
                          title: t("sidebar.flagged"),
                          label: String(flaggedCount),
                          icon: <Flag className="h-3.5 w-3.5" />,
                          variant: (sessionFilter?.kind === 'flagged' ? "default" : "ghost") as "default" | "ghost",
                          onClick: handleFlaggedClick,
                        },
                        // Archived (trailing, non-sortable)
                        {
                          id: "nav:archived",
                          title: t("sidebar.archived"),
                          label: archivedCount > 0 ? String(archivedCount) : undefined,
                          icon: Archive,
                          variant: (sessionFilter?.kind === 'archived' ? "default" : "ghost") as "default" | "ghost",
                          onClick: handleArchivedClick,
                        },
                      ],
                    },
                    // Labels: navigable header (shows all labeled sessions) + hierarchical tree (drag-and-drop reorder + re-parent)
                    {
                      id: "nav:labels",
                      title: t("sidebar.labels"),
                      icon: Tag,
                      // Only highlighted when "Labels" itself is selected (not sub-labels)
                      variant: (!projectSkillsViewOpen && !projectAutomationsViewOpen && sessionFilter?.kind === 'label' && sessionFilter.labelId === '__all__') ? "default" as const : "ghost" as const,
                      // Clicking navigates to "all labeled sessions" view
                      onClick: () => handleLabelClick('__all__'),
                      expandable: true,
                      expanded: isExpanded('nav:labels'),
                      onToggle: () => toggleExpanded('nav:labels'),
                      contextMenu: {
                        type: 'labels' as const,
                        onConfigureLabels: openConfigureLabels,
                        onAddLabel: handleAddLabel,
                      },
                      items: buildLabelSidebarItems(labelTree),
                    },
                    // POO-497 PA-UI (W1-b/W2-b): the project 自动任务 group —
                    // RIGHT AFTER 标签, BEFORE 技能 (the W2-B placement), with
                    // the 定时/触发 sub-items carrying live kind counts. The
                    // sub-item click opens the list pre-filtered; the group
                    // itself opens the unfiltered list.
                    ...(isProjectTab ? [
                      {
                        id: "nav:projectAutomations",
                        title: t("projectAutomations.sidebarTitle"),
                        icon: CalendarClock,
                        variant: projectAutomationsViewOpen ? "default" as const : "ghost" as const,
                        onClick: () => openProjectAutomationsView('all'),
                        expandable: true,
                        expanded: isExpanded('nav:projectAutomations'),
                        onToggle: () => toggleExpanded('nav:projectAutomations'),
                        items: [
                          {
                            id: "nav:projectAutomations:scheduled",
                            title: t("projectAutomations.kind.scheduled"),
                            label: projectAutomationsScheduledCount > 0 ? String(projectAutomationsScheduledCount) : undefined,
                            icon: Clock,
                            variant: (projectAutomationsViewOpen && projectAutomationsFilter === 'scheduled') ? "default" as const : "ghost" as const,
                            onClick: () => openProjectAutomationsView('scheduled'),
                          },
                          {
                            id: "nav:projectAutomations:triggered",
                            title: t("projectAutomations.kind.triggered"),
                            label: projectAutomationsTriggeredCount > 0 ? String(projectAutomationsTriggeredCount) : undefined,
                            icon: Radio,
                            variant: (projectAutomationsViewOpen && projectAutomationsFilter === 'triggered') ? "default" as const : "ghost" as const,
                            onClick: () => openProjectAutomationsView('triggered'),
                          },
                        ],
                      },
                      { id: "separator:project-skills", type: "separator" as const },
                      {
                        id: "nav:projectSkills",
                        title: t("projectSkills.sidebarTitle"),
                        label: projectSkillsEnabledCount > 0 ? String(projectSkillsEnabledCount) : undefined,
                        icon: Zap,
                        variant: projectSkillsViewOpen ? "default" as const : "ghost" as const,
                        onClick: () => {
                          activateProjectSkillsNav({
                            navigatorAsOverlay,
                            setProjectSkillsViewOpen,
                            clearSelectedProjectSkill: clearProjectSkillsSelection,
                            onRestoreSessionList: handleRestoreSessionList,
                          })
                          // POO-253 v2 (render-review R1-1): the selection is the
                          // reducer's business — desktop default-selects the
                          // first skill, compact opens onto the list itself.
                          setProjectSkillsMain('detail')
                        },
                      },
                      // POO-305 D5 (CMD-10): 「常用提示词」 rides right after
                      // 技能 (and its 待审核 row, which the sidebar trim inserts
                      // after nav:projectSkills) — the Q5-B placement. D7: for
                      // reviewers with pending proposals, the row's count IS
                      // the review count (no second 待审核 row).
                      {
                        id: "nav:projectPrompts",
                        title: t("projectPrompts.sidebarTitle"),
                        label: projectPromptsPendingReviewCount > 0
                          ? String(projectPromptsPendingReviewCount)
                          : (projectPromptsDirectory.prompts.length > 0 ? String(projectPromptsDirectory.prompts.length) : undefined),
                        icon: NotebookPen,
                        variant: (projectPromptsViewOpen && (projectPromptsMain === 'detail' || projectPromptsPendingReviewCount === 0)) ? "default" as const : "ghost" as const,
                        onClick: () => {
                          openProjectPromptsView('detail')
                        },
                      },
                    ] : []),
                    // --- Separator ---
                    { id: "separator:chats-sources", type: "separator" },
                    // --- Sources & Skills Section ---
                    {
                      id: "nav:sources",
                      title: t("sidebar.sources"),
                      label: String(sources.length),
                      icon: DatabaseZap,
                      variant: (isSourcesNavigation(navState) && !sourceFilter) ? "default" : "ghost",
                      onClick: handleSourcesClick,
                      dataTutorial: "sources-nav",
                      expandable: true,
                      expanded: isExpanded('nav:sources'),
                      onToggle: () => toggleExpanded('nav:sources'),
                      contextMenu: {
                        type: 'sources',
                        onAddSource: () => openAddSource(),
                      },
                      items: [
                        {
                          id: "nav:sources:api",
                          title: t("sidebar.apis"),
                          label: String(sourceTypeCounts.api),
                          icon: Globe,
                          variant: (sourceFilter?.kind === 'type' && sourceFilter.sourceType === 'api') ? "default" : "ghost",
                          onClick: handleSourcesApiClick,
                          contextMenu: {
                            type: 'sources' as const,
                            onAddSource: () => openAddSource('api'),
                            sourceType: 'api',
                          },
                        },
                        {
                          id: "nav:sources:mcp",
                          title: t("sidebar.mcps"),
                          label: String(sourceTypeCounts.mcp),
                          icon: <McpIcon className="h-3.5 w-3.5" />,
                          variant: (sourceFilter?.kind === 'type' && sourceFilter.sourceType === 'mcp') ? "default" : "ghost",
                          onClick: handleSourcesMcpClick,
                          contextMenu: {
                            type: 'sources' as const,
                            onAddSource: () => openAddSource('mcp'),
                            sourceType: 'mcp',
                          },
                        },
                        {
                          id: "nav:sources:local",
                          title: t("sidebar.localFolders"),
                          label: String(sourceTypeCounts.local),
                          icon: FolderOpen,
                          variant: (sourceFilter?.kind === 'type' && sourceFilter.sourceType === 'local') ? "default" : "ghost",
                          onClick: handleSourcesLocalClick,
                          contextMenu: {
                            type: 'sources' as const,
                            onAddSource: () => openAddSource('local'),
                            sourceType: 'local',
                          },
                        },
                      ],
                    },
                    {
                      id: "nav:skills",
                      title: t("sidebar.skills"),
                      label: String(skills.length),
                      icon: Zap,
                      variant: isSkillsNavigation(navState) ? "default" : "ghost",
                      onClick: handleSkillsClick,
                      contextMenu: {
                        type: 'skills',
                        onAddSkill: openAddSkill,
                      },
                    },
                    {
                      id: "nav:automations",
                      title: t("sidebar.automations"),
                      label: String(automations.length),
                      icon: ListTodo,
                      variant: (isAutomationsNavigation(navState) && !automationFilter) ? "default" : "ghost",
                      onClick: handleAutomationsClick,
                      expandable: true,
                      expanded: isExpanded('nav:automations'),
                      onToggle: () => toggleExpanded('nav:automations'),
                      contextMenu: {
                        type: 'automations' as const,
                        onAddAutomation: openAddAutomation,
                      },
                      items: [
                        {
                          id: "nav:automations:scheduled",
                          title: t("sidebar.scheduled"),
                          label: String(automationTypeCounts.scheduled),
                          icon: Clock,
                          variant: (automationFilter?.kind === 'type' && automationFilter.automationType === 'scheduled') ? "default" : "ghost",
                          onClick: handleAutomationsScheduledClick,
                          contextMenu: { type: 'automations' as const, onAddAutomation: openAddAutomation },
                        },
                        {
                          id: "nav:automations:event",
                          title: t("sidebar.eventBased"),
                          label: String(automationTypeCounts.event),
                          icon: Radio,
                          variant: (automationFilter?.kind === 'type' && automationFilter.automationType === 'event') ? "default" : "ghost",
                          onClick: handleAutomationsEventClick,
                          contextMenu: { type: 'automations' as const, onAddAutomation: openAddAutomation },
                        },
                        {
                          id: "nav:automations:agentic",
                          title: t("sidebar.agentic"),
                          label: String(automationTypeCounts.agentic),
                          icon: Bot,
                          variant: (automationFilter?.kind === 'type' && automationFilter.automationType === 'agentic') ? "default" : "ghost",
                          onClick: handleAutomationsAgenticClick,
                          contextMenu: { type: 'automations' as const, onAddAutomation: openAddAutomation },
                        },
                      ],
                    },
                    // --- Assistant Settings (one click, below Automations) ---
                    {
                      id: "nav:settings",
                      title: t("sidebar.settings"),
                      icon: Settings2,
                      // Highlighted only while an assistant-scope category is open;
                      // Polo-scope pages (app/account/appearance/shortcuts) belong to
                      // the account menu entry, not this sidebar row.
                      variant: (isSettingsNavigation(navState) && navState.subpage !== null && getSettingsPageScope(navState.subpage) === 'assistant') ? "default" : "ghost",
                      onClick: handleAssistantSettingsClick,
                    },
                  ], projectSkillReviewsItem ?? undefined)}
                />
                {/* Agent Tree: Hierarchical list of agents */}
                {/* Agents section removed */}
                </div>
              </div>

            </div>
          </div>
          }
          sidebarWidth={isAssistantSidebarVisible ? sidebarWidth : 0}
          navigatorSlot={
            <div
              style={{ width: isAutoCompact ? '100%' : sessionListWidth }}
              className="h-full flex flex-col min-w-0 relative z-panel"
            >
            <PanelHeader
              title={projectNavHeaderState.title}
              rightSidebarButton={(() => {
                // POO-253 v2 (render-review R3): the compact header X reduces in
                // a pure helper — while the skills view is open it is the
                // 「返回对话」exit (the only way out of the overlay stack in
                // compact). POO-301/POO-393 U2: the former return-home × branch
                // renders nothing — the corner 返回首页 button it hosted is
                // RETIRED (the permanent TopBar owns the way home again);
                // resolveProjectSkillsNavigatorCloseAction itself is unchanged.
                // POO-497: the automations view owns the compact header X
                // first (mutual exclusion makes at most one view open).
                if (isAutoCompact && isProjectTab && projectAutomationsViewOpen) {
                  return (
                    <PanelHeaderCenterButton
                      icon={<X className="h-4 w-4" />}
                      onClick={closeProjectAutomationsView}
                      tooltip={t('projectAutomations.backToChat')}
                      aria-label={t('projectAutomations.backToChat')}
                      data-testid="project-automations-navigator-close-view-button"
                    />
                  )
                }
                const closeAction = resolveProjectSkillsNavigatorCloseAction({
                  isAutoCompact,
                  isProjectTab,
                  projectSkillsViewOpen,
                })
                if (closeAction === 'close-skills-view') {
                  return (
                    <PanelHeaderCenterButton
                      icon={<X className="h-4 w-4" />}
                      onClick={handleProjectSkillsCloseView}
                      tooltip={t('projectSkills.backToChat')}
                      aria-label={t('projectSkills.backToChat')}
                      data-testid="project-skills-navigator-close-view-button"
                    />
                  )
                }
                return undefined
              })()}
              badge={automationFilter?.automationType === 'scheduled' ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="text-muted-foreground/50 cursor-default flex items-center titlebar-no-drag">
                      <Info className="h-3 w-3" />
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-[220px]">
                    {t('automations.schedulingRequiresRunning')}
                  </TooltipContent>
                </Tooltip>
              ) : undefined}
              leadingAction={
                /* POO-202 + POO-249 M1-A: single PanelLeft button in the
                   navigator header — the main switch (主开关). In overlay mode
                   it restores the permanent session list column in 1 click; in
                   permanent column mode it toggles the left classification
                   sidebar (1 ↔ 2 columns). Auto-compact force-hides the
                   sidebar, so omit it there.
                   POO-393 U2: the POO-301 corner 返回首页 button that once led
                   this cluster is retired. */
                (() => {
                  const navToggle = !isAutoCompact ? (() => {
                    // 复查 P2-2 + POO-434 U3 (Q16-A): the action matrix rides
                    // BOTH sidebar facts — the sidebar-ASKED derivation's
                    // column hosting (the yield-band key: navigator is a
                    // column while the derivation hosts none, whatever the
                    // stored preference — 复审 H1: the preference-real
                    // derivation counts a 0-width column as hosted while the
                    // preference is OFF and would land the switch in the
                    // preference-writing ask) and the DERIVED visibility (for
                    // label/pressed). In the yield band the switch opens the
                    // category navigation overlay instead of the dead ask.
                    const toggle = resolveNavigatorToggleAction({
                      navigatorAsOverlay,
                      derivationHostsSidebarColumn: sidebarAskedSpaceDecision.sidebarColumnVisible,
                      sidebarColumnVisible: isAssistantSidebarVisible,
                    })
                    // 复审 P3: in the overlay form with the overlay ALREADY
                    // open the restore action is a dead click (the column
                    // cannot land — the space derivation says overlay; the
                    // overlay is already summoned). Disable with the aria
                    // label kept instead of a silent no-op. The sidebar/
                    // category modes have no dead state left: the former
                    // 终审 P3② disabled ask IS the category-overlay mode now.
                    const restoreDisabled = spaceDecision.form === 'overlay' && navigatorOverlayOpen
                    return (
                      <HeaderIconButton
                        icon={<PanelLeftRounded className="h-4 w-4" />}
                        tooltip={t(toggle.labelKey)}
                        aria-label={t(toggle.labelKey)}
                        aria-pressed={toggle.pressed}
                        disabled={toggle.mode === 'restore' ? restoreDisabled : false}
                        data-testid="navigator-sidebar-toggle"
                        onClick={() => {
                          if (toggle.mode === 'restore') restoreSessionList()
                          else if (toggle.mode === 'category-overlay') handleToggleCategoryNavOverlay()
                          else toggleSidebarColumn()
                        }}
                        className={toggle.pressed ? 'bg-foreground/[0.06] text-foreground' : undefined}
                      />
                    )
                  })() : undefined
                  return navToggle
                })()}
              titleAccessory={
                <>
                  {/* Filter dropdown — available in ALL chat views.
                      Shows user-added filters (removable) and pinned filters (non-removable, derived from route).
                      Pinned filters: state views pin a status, label views pin a label, flagged pins the flag.
                      POO-202: the desktop trigger sits in the right cluster (titleAccessory slot) so the
                      header reads left·center·right — sidebar toggle, centered title, filter; compact
                      (mobile) keeps the combined control in the right action cluster below. */}
                  {projectNavHeaderState.showSessionListFilter && !isAutoCompact && (
                    <DropdownMenu onOpenChange={(open) => { if (!open) { setFilterDropdownQuery(''); setFilterAltHeld(false) } }}>
                      <DropdownMenuTrigger asChild>
                        <HeaderIconButton
                          icon={<ListFilter className="h-4 w-4" />}
                          className={(listFilter.size > 0 || labelFilter.size > 0) ? "bg-accent/5 text-accent rounded-lg shadow-tinted" : "rounded-lg"}
                          style={(listFilter.size > 0 || labelFilter.size > 0) ? { '--shadow-color': 'var(--accent-rgb)' } as React.CSSProperties : undefined}
                        />
                      </DropdownMenuTrigger>
                      <StyledDropdownMenuContent
                        align="end"
                        light
                        minWidth="min-w-[200px]"
                        onKeyDown={(e: React.KeyboardEvent) => {
                          if (e.key === 'Alt') setFilterAltHeld(true)
                          // When on the first menu item and pressing Up, refocus the search input
                          if (e.key === 'ArrowUp' && !filterDropdownQuery.trim()) {
                            const menu = (e.target as HTMLElement).closest('[role="menu"]')
                            const items = menu?.querySelectorAll('[role="menuitem"]')
                            if (items && items.length > 0 && document.activeElement === items[0]) {
                              e.preventDefault()
                              e.stopPropagation()
                              filterDropdownInputRef.current?.focus()
                            }
                          }
                        }}
                        onKeyUp={(e: React.KeyboardEvent) => {
                          if (e.key === 'Alt') setFilterAltHeld(false)
                        }}
                      >
                        {/* Header with title and clear button (only clears user-added filters, never pinned) */}
                        <div className="flex items-center justify-between px-2 py-1.5">
                          <span className="text-xs font-medium text-muted-foreground">{t("sidebar.filterChats")}</span>
                          {(listFilter.size > 0 || labelFilter.size > 0) && (
                            <button
                              onClick={(e) => {
                                e.preventDefault()
                                setListFilter(new Map())
                                setLabelFilter(new Map())
                              }}
                              className="text-xs text-muted-foreground hover:text-foreground"
                            >
                              {t("common.clear")}
                            </button>
                          )}
                        </div>

                        {/* Search input — typing switches from hierarchical submenus to a flat filtered list.
                            stopPropagation prevents Radix from intercepting keys. Arrow/Enter handled for navigation. */}
                        <div className="px-1 pb-3 border-b border-foreground/5">
                          <div className="bg-background rounded-md shadow-minimal px-2 py-1.5">
                            <input
                              ref={filterDropdownInputRef}
                              type="text"
                              value={filterDropdownQuery}
                              onChange={(e) => setFilterDropdownQuery(e.target.value)}
                              onKeyDown={(e) => {
                                // When input is empty, let ArrowDown/ArrowUp blur the input
                                // so Radix's native menu keyboard navigation takes over
                                if (!filterDropdownQuery.trim() && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                                  e.preventDefault()
                                  ;(e.target as HTMLInputElement).blur()
                                  // Focus the first menu item so Radix's keyboard navigation activates
                                  const menu = (e.target as HTMLElement).closest('[role="menu"]')
                                  const firstItem = menu?.querySelector('[role="menuitem"]') as HTMLElement | null
                                  firstItem?.focus()
                                  return
                                }
                                e.stopPropagation()
                                const { states: ms, labels: ml } = filterDropdownResults
                                const total = ms.length + ml.length
                                if (total === 0) return
                                switch (e.key) {
                                  case 'ArrowDown':
                                    e.preventDefault()
                                    setFilterDropdownSelectedIdx(prev => (prev < total - 1 ? prev + 1 : 0))
                                    break
                                  case 'ArrowUp':
                                    e.preventDefault()
                                    setFilterDropdownSelectedIdx(prev => (prev > 0 ? prev - 1 : total - 1))
                                    break
                                  case 'Enter': {
                                    e.preventDefault()
                                    const mode: FilterMode = e.altKey ? 'exclude' : 'include'
                                    const idx = filterDropdownSelectedIdx
                                    if (idx < ms.length) {
                                      // Toggle a status filter
                                      const state = ms[idx]
                                      if (state.id !== pinnedFilters.pinnedStatusId) {
                                        setListFilter(prev => {
                                          const next = new Map(prev)
                                          if (next.has(state.id)) next.delete(state.id)
                                          else next.set(state.id, mode)
                                          return next
                                        })
                                      }
                                    } else {
                                      // Toggle a label filter
                                      const item = ml[idx - ms.length]
                                      if (item && item.id !== pinnedFilters.pinnedLabelId) {
                                        setLabelFilter(prev => {
                                          const next = new Map(prev)
                                          if (next.has(item.id)) next.delete(item.id)
                                          else next.set(item.id, mode)
                                          return next
                                        })
                                      }
                                    }
                                    break
                                  }
                                }
                              }}
                              placeholder={t("sidebar.searchStatusesLabels")}
                              className="w-full bg-transparent text-sm text-foreground placeholder:text-muted-foreground outline-none"
                              autoFocus
                            />
                          </div>
                        </div>

                        {/* ── Conditional body: hierarchical (no query) vs flat filtered list (has query) ── */}
                        {filterDropdownQuery.trim() === '' ? (
                          <>
                            {/* === HIERARCHICAL MODE (default) === */}

                            {/* Active filter chips: pinned (non-removable) + user-added (removable) */}
                            {(pinnedFilters.pinnedFlagged || pinnedFilters.pinnedStatusId || pinnedFilters.pinnedLabelId || listFilter.size > 0 || labelFilter.size > 0) && (
                              <>
                                {/* Pinned: flagged */}
                                {pinnedFilters.pinnedFlagged && (
                                  <StyledDropdownMenuItem disabled>
                                    <FilterMenuRow
                                      icon={<Flag className="h-3.5 w-3.5" />}
                                      label={t("sidebar.flagged")}
                                      accessory={<Check className="h-3 w-3 text-muted-foreground" />}
                                    />
                                  </StyledDropdownMenuItem>
                                )}
                                {/* Pinned: status from state view */}
                                {(() => {
                                  if (!pinnedFilters.pinnedStatusId) return null
                                  const state = effectiveSessionStatuses.find(s => s.id === pinnedFilters.pinnedStatusId)
                                  if (!state) return null
                                  return (
                                    <StyledDropdownMenuItem disabled key={`pinned-status-${state.id}`}>
                                      <FilterMenuRow
                                        icon={state.icon}
                                        label={getStatusLabel(state, t)}
                                        accessory={<Check className="h-3 w-3 text-muted-foreground" />}
                                        iconStyle={state.iconColorable ? { color: state.resolvedColor } : undefined}
                                        noIconContainer
                                      />
                                    </StyledDropdownMenuItem>
                                  )
                                })()}
                                {/* Pinned: label from label view */}
                                {(() => {
                                  if (!pinnedFilters.pinnedLabelId) return null
                                  const label = findLabelById(labelConfigs, pinnedFilters.pinnedLabelId)
                                  if (!label) return null
                                  return (
                                    <StyledDropdownMenuItem disabled key={`pinned-label-${label.id}`}>
                                      <FilterMenuRow
                                        icon={<LabelIcon label={label} size="lg" />}
                                        label={label.name}
                                        accessory={<Check className="h-3 w-3 text-muted-foreground" />}
                                      />
                                    </StyledDropdownMenuItem>
                                  )
                                })()}
                                {/* User-added: selected statuses with mode pill (include/exclude) */}
                                {effectiveSessionStatuses.filter(s => listFilter.has(s.id)).map(state => {
                                  const applyColor = state.iconColorable
                                  const mode = listFilter.get(state.id)!
                                  return (
                                    <DropdownMenuSub key={`sel-status-${state.id}`}>
                                      <StyledDropdownMenuSubTrigger onClick={(e) => { e.preventDefault(); setListFilter(prev => { const next = new Map(prev); next.delete(state.id); return next }) }}>
                                        <FilterMenuRow
                                          icon={state.icon}
                                          label={getStatusLabel(state, t)}
                                          accessory={<FilterModeBadge mode={mode} />}
                                          iconStyle={applyColor ? { color: state.resolvedColor } : undefined}
                                          noIconContainer
                                        />
                                      </StyledDropdownMenuSubTrigger>
                                      <StyledDropdownMenuSubContent minWidth="min-w-[140px]">
                                        <FilterModeSubMenuItems
                                          mode={mode}
                                          onChangeMode={(newMode) => setListFilter(prev => {
                                            const next = new Map(prev)
                                            next.set(state.id, newMode)
                                            return next
                                          })}
                                          onRemove={() => setListFilter(prev => {
                                            const next = new Map(prev)
                                            next.delete(state.id)
                                            return next
                                          })}
                                        />
                                      </StyledDropdownMenuSubContent>
                                    </DropdownMenuSub>
                                  )
                                })}
                                {/* User-added: selected labels with mode pill (include/exclude) */}
                                {Array.from(labelFilter).map(([labelId, mode]) => {
                                  const label = findLabelById(labelConfigs, labelId)
                                  if (!label) return null
                                  return (
                                    <DropdownMenuSub key={`sel-label-${labelId}`}>
                                      <StyledDropdownMenuSubTrigger onClick={(e) => { e.preventDefault(); setLabelFilter(prev => { const next = new Map(prev); next.delete(labelId); return next }) }}>
                                        <FilterMenuRow
                                          icon={<LabelIcon label={label} size="lg" />}
                                          label={label.name}
                                          accessory={<FilterModeBadge mode={mode} />}
                                        />
                                      </StyledDropdownMenuSubTrigger>
                                      <StyledDropdownMenuSubContent minWidth="min-w-[140px]">
                                        <FilterModeSubMenuItems
                                          mode={mode}
                                          onChangeMode={(newMode) => setLabelFilter(prev => {
                                            const next = new Map(prev)
                                            next.set(labelId, newMode)
                                            return next
                                          })}
                                          onRemove={() => setLabelFilter(prev => {
                                            const next = new Map(prev)
                                            next.delete(labelId)
                                            return next
                                          })}
                                        />
                                      </StyledDropdownMenuSubContent>
                                    </DropdownMenuSub>
                                  )
                                })}
                                <StyledDropdownMenuSeparator />
                              </>
                            )}

                            {/* Statuses submenu - hierarchical with toggle selection */}
                            <DropdownMenuSub>
                              <StyledDropdownMenuSubTrigger>
                                <Inbox className="h-3.5 w-3.5" />
                                <span className="flex-1">{t("sidebar.statuses")}</span>
                              </StyledDropdownMenuSubTrigger>
                              <StyledDropdownMenuSubContent minWidth="min-w-[180px]">
                                {effectiveSessionStatuses.map(state => {
                                  const applyColor = state.iconColorable
                                  const isPinned = state.id === pinnedFilters.pinnedStatusId
                                  const currentMode = listFilter.get(state.id)
                                  const isActive = !!currentMode && !isPinned
                                  // Active status → DropdownMenuSub with mode options (Radix safe-triangle hover)
                                  if (isActive) {
                                    return (
                                      <DropdownMenuSub key={state.id}>
                                        <StyledDropdownMenuSubTrigger onClick={(e) => { e.preventDefault(); setListFilter(prev => { const next = new Map(prev); next.delete(state.id); return next }) }}>
                                          <FilterMenuRow
                                            icon={state.icon}
                                            label={getStatusLabel(state, t)}
                                            accessory={<FilterModeBadge mode={currentMode} />}
                                            iconStyle={applyColor ? { color: state.resolvedColor } : undefined}
                                            noIconContainer
                                          />
                                        </StyledDropdownMenuSubTrigger>
                                        <StyledDropdownMenuSubContent minWidth="min-w-[140px]">
                                          <FilterModeSubMenuItems
                                            mode={currentMode}
                                            onChangeMode={(newMode) => setListFilter(prev => {
                                              const next = new Map(prev)
                                              next.set(state.id, newMode)
                                              return next
                                            })}
                                            onRemove={() => setListFilter(prev => {
                                              const next = new Map(prev)
                                              next.delete(state.id)
                                              return next
                                            })}
                                          />
                                        </StyledDropdownMenuSubContent>
                                      </DropdownMenuSub>
                                    )
                                  }
                                  // Inactive / pinned status → simple toggleable item
                                  return (
                                    <AltExcludeTooltip key={state.id} show={filterAltHeld && !isPinned}>
                                      <StyledDropdownMenuItem
                                        disabled={isPinned}
                                        onClick={(e) => {
                                          if (isPinned) return
                                          e.preventDefault()
                                          setListFilter(prev => {
                                            const next = new Map(prev)
                                            if (next.has(state.id)) next.delete(state.id)
                                            else next.set(state.id, e.altKey ? 'exclude' : 'include')
                                            return next
                                          })
                                        }}
                                      >
                                        <FilterMenuRow
                                          icon={state.icon}
                                          label={getStatusLabel(state, t)}
                                          accessory={isPinned ? <Check className="h-3 w-3 text-muted-foreground" /> : null}
                                          iconStyle={applyColor ? { color: state.resolvedColor } : undefined}
                                          noIconContainer
                                        />
                                      </StyledDropdownMenuItem>
                                    </AltExcludeTooltip>
                                  )
                                })}
                              </StyledDropdownMenuSubContent>
                            </DropdownMenuSub>

                            {/* Labels submenu - hierarchical tree with recursive submenus */}
                            <DropdownMenuSub>
                              <StyledDropdownMenuSubTrigger>
                                <Tag className="h-3.5 w-3.5" />
                                <span className="flex-1">{t("sidebar.labels")}</span>
                              </StyledDropdownMenuSubTrigger>
                              <StyledDropdownMenuSubContent minWidth="min-w-[180px]">
                                {labelConfigs.length === 0 ? (
                                  <StyledDropdownMenuItem disabled>
                                    <span className="text-muted-foreground">{t("table.noLabelsConfigured")}</span>
                                  </StyledDropdownMenuItem>
                                ) : (
                                  <FilterLabelItems
                                    labels={displayLabelConfigs}
                                    labelFilter={labelFilter}
                                    setLabelFilter={setLabelFilter}
                                    pinnedLabelId={pinnedFilters.pinnedLabelId}
                                    altHeld={filterAltHeld}
                                  />
                                )}
                              </StyledDropdownMenuSubContent>
                            </DropdownMenuSub>

                            {/* Group by submenu - hidden in state sub-views (always date there) */}
                            {!isStateSubView && (
                              <>
                                <StyledDropdownMenuSeparator />
                                <DropdownMenuSub>
                                  <StyledDropdownMenuSubTrigger>
                                    <Layers className="h-3.5 w-3.5" />
                                    <span className="flex-1">{t("sidebar.group")}</span>
                                  </StyledDropdownMenuSubTrigger>
                                  <StyledDropdownMenuSubContent minWidth="min-w-[140px]">
                                    <StyledDropdownMenuItem onClick={() => setChatGroupingMode('date')}>
                                      <Calendar className="h-3.5 w-3.5" />
                                      <span className="flex-1">{t("sidebar.groupByDate")}</span>
                                      {chatGroupingMode === 'date' && <Check className="h-3 w-3 text-muted-foreground" />}
                                    </StyledDropdownMenuItem>
                                    <StyledDropdownMenuItem onClick={() => setChatGroupingMode('status')}>
                                      <Inbox className="h-3.5 w-3.5" />
                                      <span className="flex-1">{t("sidebar.groupByStatus")}</span>
                                      {chatGroupingMode === 'status' && <Check className="h-3 w-3 text-muted-foreground" />}
                                    </StyledDropdownMenuItem>
                                    <StyledDropdownMenuItem onClick={() => setChatGroupingMode('unread')}>
                                      <MailOpen className="h-3.5 w-3.5" />
                                      <span className="flex-1">{t("sidebar.groupByUnread")}</span>
                                      {chatGroupingMode === 'unread' && <Check className="h-3 w-3 text-muted-foreground" />}
                                    </StyledDropdownMenuItem>
                                  </StyledDropdownMenuSubContent>
                                </DropdownMenuSub>
                              </>
                            )}

                            <StyledDropdownMenuSeparator />
                            <StyledDropdownMenuItem
                              onClick={() => {
                                setSearchActive(true)
                              }}
                            >
                              <Search className="h-3.5 w-3.5" />
                              <span className="flex-1">{t("sidebar.search")}</span>
                            </StyledDropdownMenuItem>
                          </>
                        ) : (
                          <>
                            {/* === FLAT FILTERED MODE (has query) ===
                                Uses the same filter/score logic as the # inline menu.
                                Shows matching statuses and labels in a single flat list.
                                Supports keyboard navigation (ArrowUp/Down/Enter in input). */}
                            {filterDropdownResults.states.length === 0 && filterDropdownResults.labels.length === 0 ? (
                              <div className="px-3 py-4 text-center text-xs text-muted-foreground">
                                {t('chat.noStatusLabelMatches')}
                              </div>
                            ) : (
                              <div ref={filterDropdownListRef} className="max-h-[240px] overflow-y-auto py-1">
                                {/* Matched statuses */}
                                {filterDropdownResults.states.length > 0 && (
                                  <>
                                    <div className="px-3 pt-1.5 pb-1 text-[14px] font-medium text-muted-foreground/60 uppercase tracking-wider">
                                      Statuses
                                    </div>
                                    {filterDropdownResults.states.map((state, index) => {
                                      const applyColor = state.iconColorable
                                      const isPinned = state.id === pinnedFilters.pinnedStatusId
                                      const currentMode = listFilter.get(state.id)
                                      const isHighlighted = index === filterDropdownSelectedIdx
                                      const isActive = !!currentMode && !isPinned
                                      // Active status → DropdownMenuSub with mode options
                                      if (isActive) {
                                        return (
                                          <DropdownMenuSub key={`flat-status-${state.id}`}>
                                            <StyledDropdownMenuSubTrigger
                                              data-filter-selected={isHighlighted}
                                              onMouseEnter={() => setFilterDropdownSelectedIdx(index)}
                                              className={cn("mx-1", isHighlighted && "bg-foreground/5")}
                                              onClick={(e) => { e.preventDefault(); setListFilter(prev => { const next = new Map(prev); next.delete(state.id); return next }) }}
                                            >
                                              <FilterMenuRow
                                                icon={state.icon}
                                                label={getStatusLabel(state, t)}
                                                accessory={<FilterModeBadge mode={currentMode} />}
                                                iconStyle={applyColor ? { color: state.resolvedColor } : undefined}
                                                noIconContainer
                                              />
                                            </StyledDropdownMenuSubTrigger>
                                            <StyledDropdownMenuSubContent minWidth="min-w-[140px]">
                                              <FilterModeSubMenuItems
                                                mode={currentMode}
                                                onChangeMode={(newMode) => setListFilter(prev => {
                                                  const next = new Map(prev)
                                                  next.set(state.id, newMode)
                                                  return next
                                                })}
                                                onRemove={() => setListFilter(prev => {
                                                  const next = new Map(prev)
                                                  next.delete(state.id)
                                                  return next
                                                })}
                                              />
                                            </StyledDropdownMenuSubContent>
                                          </DropdownMenuSub>
                                        )
                                      }
                                      // Inactive / pinned status → plain div with click-to-toggle
                                      return (
                                        <AltExcludeTooltip key={`flat-status-${state.id}`} show={filterAltHeld && !isPinned}>
                                          <div
                                            data-filter-selected={isHighlighted}
                                            onMouseEnter={() => setFilterDropdownSelectedIdx(index)}
                                            onClick={(e) => {
                                              if (isPinned) return
                                              e.preventDefault()
                                              setListFilter(prev => {
                                                const next = new Map(prev)
                                                if (next.has(state.id)) next.delete(state.id)
                                                else next.set(state.id, e.altKey ? 'exclude' : 'include')
                                                return next
                                              })
                                            }}
                                            className={cn(
                                              // SVG sizing matches StyledDropdownMenuSubTrigger so icons render at the same size
                                              "flex cursor-pointer select-none items-center gap-2 rounded mx-1 px-2 py-1.5 text-sm [&_svg:not([class*='size-'])]:size-4 [&_svg]:shrink-0",
                                              isHighlighted && "bg-foreground/5",
                                              isPinned && "opacity-50 pointer-events-none",
                                            )}
                                          >
                                            <FilterMenuRow
                                              icon={state.icon}
                                              label={getStatusLabel(state, t)}
                                              accessory={isPinned ? <Check className="h-3 w-3 text-muted-foreground" /> : null}
                                              iconStyle={applyColor ? { color: state.resolvedColor } : undefined}
                                              noIconContainer
                                            />
                                          </div>
                                        </AltExcludeTooltip>
                                      )
                                    })}
                                  </>
                                )}
                                {/* Separator between sections */}
                                {filterDropdownResults.states.length > 0 && filterDropdownResults.labels.length > 0 && (
                                  <div className="my-1 mx-2 border-t border-border/40" />
                                )}
                                {/* Matched labels — flat list with parent breadcrumbs */}
                                {filterDropdownResults.labels.length > 0 && (
                                  <>
                                    <div className="px-3 pt-1.5 pb-1 text-[14px] font-medium text-muted-foreground/60 uppercase tracking-wider">
                                      Labels
                                    </div>
                                    {filterDropdownResults.labels.map((item, index) => {
                                      // Offset by state count for unified index
                                      const flatIndex = filterDropdownResults.states.length + index
                                      const isPinned = item.id === pinnedFilters.pinnedLabelId
                                      const currentMode = labelFilter.get(item.id)
                                      const isHighlighted = flatIndex === filterDropdownSelectedIdx
                                      const isActive = !!currentMode && !isPinned
                                      const labelDisplay = item.parentPath
                                        ? <><span className="text-muted-foreground">{item.parentPath}</span>{item.label}</>
                                        : item.label
                                      // Active label → DropdownMenuSub with mode options
                                      if (isActive) {
                                        return (
                                          <DropdownMenuSub key={`flat-label-${item.id}`}>
                                            <StyledDropdownMenuSubTrigger
                                              data-filter-selected={isHighlighted}
                                              onMouseEnter={() => setFilterDropdownSelectedIdx(flatIndex)}
                                              className={cn("mx-1", isHighlighted && "bg-foreground/5")}
                                              onClick={(e) => { e.preventDefault(); setLabelFilter(prev => { const next = new Map(prev); next.delete(item.id); return next }) }}
                                            >
                                              <FilterMenuRow
                                                icon={<LabelIcon label={item.config} size="lg" />}
                                                label={labelDisplay}
                                                accessory={<FilterModeBadge mode={currentMode} />}
                                              />
                                            </StyledDropdownMenuSubTrigger>
                                            <StyledDropdownMenuSubContent minWidth="min-w-[140px]">
                                              <FilterModeSubMenuItems
                                                mode={currentMode}
                                                onChangeMode={(newMode) => setLabelFilter(prev => {
                                                  const next = new Map(prev)
                                                  next.set(item.id, newMode)
                                                  return next
                                                })}
                                                onRemove={() => setLabelFilter(prev => {
                                                  const next = new Map(prev)
                                                  next.delete(item.id)
                                                  return next
                                                })}
                                              />
                                            </StyledDropdownMenuSubContent>
                                          </DropdownMenuSub>
                                        )
                                      }
                                      // Inactive / pinned label → plain div with click-to-toggle
                                      return (
                                        <AltExcludeTooltip key={`flat-label-${item.id}`} show={filterAltHeld && !isPinned}>
                                          <div
                                            data-filter-selected={isHighlighted}
                                            onMouseEnter={() => setFilterDropdownSelectedIdx(flatIndex)}
                                            onClick={(e) => {
                                              if (isPinned) return
                                              e.preventDefault()
                                              setLabelFilter(prev => {
                                                const next = new Map(prev)
                                                if (next.has(item.id)) next.delete(item.id)
                                                else next.set(item.id, e.altKey ? 'exclude' : 'include')
                                                return next
                                              })
                                            }}
                                            className={cn(
                                              // SVG sizing matches StyledDropdownMenuSubTrigger so icons render at the same size
                                              "flex cursor-pointer select-none items-center gap-2 rounded mx-1 px-2 py-1.5 text-sm [&_svg:not([class*='size-'])]:size-4 [&_svg]:shrink-0",
                                              isHighlighted && "bg-foreground/5",
                                              isPinned && "opacity-50 pointer-events-none",
                                            )}
                                          >
                                            <FilterMenuRow
                                              icon={<LabelIcon label={item.config} size="lg" />}
                                              label={labelDisplay}
                                              accessory={isPinned ? <Check className="h-3 w-3 text-muted-foreground" /> : null}
                                            />
                                          </div>
                                        </AltExcludeTooltip>
                                      )
                                    })}
                                  </>
                                )}
                              </div>
                            )}
                          </>
                        )}
                      </StyledDropdownMenuContent>
                    </DropdownMenu>
                  )}
                </>
              }
              actions={
                <>
                  {projectNavHeaderState.showSessionListFilter && isAutoCompact && (
                    <CompactSessionListFilter
                      listFilter={listFilter}
                      setListFilter={setListFilter}
                      labelFilter={labelFilter}
                      setLabelFilter={setLabelFilter}
                      pinnedFilters={pinnedFilters}
                      effectiveSessionStatuses={effectiveSessionStatuses}
                      displayLabelConfigs={displayLabelConfigs}
                      labelConfigs={labelConfigs}
                      chatGroupingMode={chatGroupingMode}
                      setChatGroupingMode={setChatGroupingMode}
                      isStateSubView={isStateSubView}
                      onOpenSearch={() => setSearchActive(true)}
                    />
                  )}
                  {/* Add Source button (only for sources mode) - uses filter-aware edit config */}
                  {isSourcesNavigation(navState) && activeWorkspace && (
                    <EditPopover
                      trigger={
                        <HeaderIconButton
                          icon={<Plus className="h-4 w-4" />}
                          tooltip={t("sidebarMenu.addSource")}
                          data-tutorial="add-source-button"
                        />
                      }
                      {...getEditConfig(
                        sourceFilter?.kind === 'type' ? `add-source-${sourceFilter.sourceType}` as EditContextKey : 'add-source',
                        activeWorkspace.rootPath
                      )}
                    />
                  )}
                  {/* Add Skill button (only for skills mode) */}
                  {isSkillsNavigation(navState) && activeWorkspace && (
                    <EditPopover
                      trigger={
                        <HeaderIconButton
                          icon={<Plus className="h-4 w-4" />}
                          tooltip={t("sidebarMenu.addSkill")}
                          data-tutorial="add-skill-button"
                        />
                      }
                      {...getEditConfig('add-skill', activeWorkspace.rootPath)}
                    />
                  )}
                  {/* Add Automation button (only for automations mode) */}
                  {isAutomationsNavigation(navState) && activeWorkspace && (
                    <EditPopover
                      trigger={
                        <HeaderIconButton
                          icon={<Plus className="h-4 w-4" />}
                          tooltip={t("sidebarMenu.addAutomation")}
                        />
                      }
                      {...getEditConfig('automation-config', activeWorkspace.rootPath)}
                    />
                  )}
                </>
              }
            />
            {/* POO-253 v2: the navigator slot carries ONLY the skills list —
                detail / review / empty render in the content-panel overlay
                (PanelStackContainer contentOverlay), the 三栏 layout.
                POO-305 D5: the prompts view rides the same slot, mutually
                exclusive with the skills view.
                POO-497 PA-UI: the 自动任务 list rides the same slot too (the
                empty face + example chips render INSIDE the list — the
                detail overlays the content panels). */}
            {isProjectTab && projectAutomationsViewOpen && projectSkillsScope && activeProject ? (
              <ProjectAutomationsPage
                key={`pauto-${projectSkillsScope.projectId}`}
                automations={projectAutomations}
                loading={projectAutomationsLoading}
                loadFailed={projectAutomationsError}
                onRetry={() => { void refreshProjectAutomations() }}
                filter={projectAutomationsFilter}
                onFilterChange={setProjectAutomationsFilter}
                selectedAutomationId={selectedProjectAutomationId}
                onSelect={(automation) => setSelectedProjectAutomationId(automation.id)}
                resolveMemberName={resolveProjectMemberName}
                resolveTriggerName={resolveProjectAutomationTriggerName}
                viewerAccountId={activeProject.accountId}
                onEnabledChange={(automation, enabled) => { void handleProjectAutomationEnabledChange(automation, enabled) }}
                onCreateInChat={handleProjectAutomationsCreateInChat}
              />
            ) : isProjectTab && projectPromptsViewOpen && projectSkillsScope && activeProject ? (
              <ProjectPromptsPage
                key={`prompts-${projectSkillsScope.projectId}`}
                scope={projectSkillsScope}
                prompts={projectPromptsDirectory.prompts}
                loadFailed={projectPromptsDirectory.loadFailed}
                onRetry={projectPromptsDirectory.reload}
                selectedPromptId={resolvedProjectPromptsSelection.promptId}
                hideTitle
                pendingReviewCount={projectPromptsPendingReviewCount}
                onOpenReview={() => setProjectPromptsMain('review')}
                onSelectPrompt={(prompt) => { setProjectPromptsMain('detail'); setSelectedProjectPromptId(prompt.id) }}
                onCreate={() => { setProjectPromptsCreateOpen(true); setProjectPromptsCreateError(null) }}
              />
            ) : isProjectTab && projectSkillsViewOpen && projectSkillsScope && activeProject ? (
              <ProjectSkillsListPanel
                key={projectSkillsScope.projectId}
                scope={projectSkillsScope}
                initialSkills={projectSkillsList}
                initialEnablements={projectSkillsEnablements}
                spaceSkills={spaceSkillRows}
                systemSkills={systemSkillRows}
                localStates={projectSkillsLocalStates}
                pendingReviewCount={projectSkillsPendingReviewCount}
                resolveMemberName={resolveProjectMemberName}
                hideTitle
                selectedSkillId={resolvedProjectSkillsSelection.projectSkillId}
                selectedSpaceSlug={resolvedProjectSkillsSelection.spaceSkillSlug}
                selectedSystemSlug={resolvedProjectSkillsSelection.systemSlug}
                onSelectSkill={(skill) => {
                  setSelectedSpaceSkillSlug(null)
                  setSelectedSystemSkillSlug(null)
                  setProjectSkillsMain('detail')
                  setProjectSkillsHistoryOpen(false)
                  setSelectedProjectSkillId(skill.id)
                  // POO-293 B5 (复查 P3): a manual pick is the user's last say
                  // — drop any parked used-skill click so a later refreshed
                  // list that gains the parked id cannot switch the view back
                  // from the row the user just chose.
                  setPendingUsedSkillSelect(null)
                }}
                onSelectSpaceSkill={(spaceSkill) => {
                  setSelectedProjectSkillId(null)
                  setSelectedSystemSkillSlug(null)
                  setProjectSkillsMain('detail')
                  setProjectSkillsHistoryOpen(false)
                  setSelectedSpaceSkillSlug(spaceSkill.slug)
                }}
                onSelectSystemSkill={(systemSkill) => {
                  setSelectedProjectSkillId(null)
                  setSelectedSpaceSkillSlug(null)
                  setProjectSkillsMain('detail')
                  setProjectSkillsHistoryOpen(false)
                  setSelectedSystemSkillSlug(systemSkill.slug)
                }}
                onCreateInChat={handleProjectSkillsCreateInChat}
                onEnablementsChange={setProjectSkillsEnablements}
                onSkillsChange={setProjectSkillsList}
              />
            ) : (
            <>
            {/* POO-202: the new-session action (moved from the left sidebar's
                top slot) sits under the navigator header, above the session
                list. Same Gmail-style button and "Open in New Window" context
                menu; only on the session list itself (compact mode keeps its
                FAB instead). */}
            {isSessionsNavigation(navState) && !isAutoCompact && (
              <div className="px-2 pb-1.5 shrink-0">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <div>
                      <ContextMenu modal={true}>
                        <ContextMenuTrigger asChild>
                          <Button
                            variant="ghost"
                            onClick={(e) => handleNewChat(e.metaKey || e.ctrlKey)}
                            className="w-full justify-start gap-2 py-[7px] px-2 text-[14px] font-normal rounded-md shadow-minimal bg-background"
                            data-tutorial="new-chat-button"
                          >
                            <SquarePenRounded className="h-3.5 w-3.5 shrink-0" />
                            {t("session.newSession")}
                          </Button>
                        </ContextMenuTrigger>
                        <StyledContextMenuContent>
                          <ContextMenuProvider>
                            <SidebarMenu type="newSession" />
                          </ContextMenuProvider>
                        </StyledContextMenuContent>
                      </ContextMenu>
                    </div>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">{newChatHotkey}</TooltipContent>
                </Tooltip>
              </div>
            )}
            {/* Content: SessionList, SourcesListPanel, or SettingsNavigator based on navigation state */}
            {isSourcesNavigation(navState) && (
              /* Sources List - filtered by type if sourceFilter is active */
              <SourcesListPanel
                sources={sources}
                sourceFilter={sourceFilter}
                workspaceRootPath={activeWorkspace?.rootPath}
                onDeleteSource={handleDeleteSource}
                onSourceClick={handleSourceSelect}
                selectedSourceSlug={isSourcesNavigation(navState) && navState.details ? navState.details.sourceSlug : null}
                localMcpEnabled={localMcpEnabled}
              />
            )}
            {isSkillsNavigation(navState) && activeWorkspaceId && (
              /* Skills List */
              <SkillsListPanel
                skills={skillsWithLiveSafety}
                workspaceId={activeWorkspaceId}
                workspaceRootPath={activeWorkspace?.rootPath}
                availableCreatorSkillVersions={availableCreatorSkillVersions}
                onSkillClick={handleSkillSelect}
                onDeleteSkill={handleDeleteSkill}
                selectedSkillSlug={isSkillsNavigation(navState) && navState.details?.type === 'skill' ? navState.details.skillSlug : null}
              />
            )}
            {isAutomationsNavigation(navState) && (
              /* Automations List - filtered by type if automationFilter is active */
              <AutomationsListPanel
                automations={automations}
                automationFilter={automationFilter ? { kind: AUTOMATION_TYPE_TO_FILTER_KIND[automationFilter.automationType] ?? 'all' } : undefined}
                onAutomationClick={handleAutomationSelect}
                onTestAutomation={handleTestAutomation}
                onToggleAutomation={handleToggleAutomation}
                onDuplicateAutomation={handleDuplicateAutomation}
                onDeleteAutomation={handleDeleteAutomation}
                selectedAutomationId={isAutomationsNavigation(navState) && navState.details ? navState.details.automationId : null}
                workspaceRootPath={activeWorkspace?.rootPath}
              />
            )}
            {isSettingsNavigation(navState) && (
              /* Settings Navigator */
              <SettingsNavigator
                selectedSubpage={navState.subpage}
                onSelectSubpage={(subpage) => handleSettingsClick(subpage)}
              />
            )}
            {isSessionsNavigation(navState) && (
              /* Sessions List */
              <>
                {/* SessionList: Scrollable list of session cards */}
                {/* Key on sidebarMode forces full remount when switching views, skipping animations */}
                <SessionList
                  key={sessionFilter?.kind}
                  items={searchActive ? workspaceSessionMetas : filteredSessionMetas}
                  onDelete={handleDeleteSession}
                  onFlag={onFlagSession}
                  onUnflag={onUnflagSession}
                  onArchive={onArchiveSession}
                  onUnarchive={onUnarchiveSession}
                  onMarkUnread={onMarkSessionUnread}
                  onSessionStatusChange={onSessionStatusChange}
                  onRename={onRenameSession}
                  onFocusChatInput={(targetSessionId) => {
                    focusChatInputForSession(targetSessionId ?? focusedSessionId ?? session.selected)
                  }}
                  onSessionSelect={(selectedMeta) => {
                    navigateToSession(selectedMeta.id)
                  }}
                  onOpenInNewWindow={(selectedMeta) => {
                    if (activeWorkspaceId) {
                      window.electronAPI.openSessionInNewWindow(activeWorkspaceId, selectedMeta.id)
                    }
                  }}
                  onNavigateToView={(view) => {
                    if (view === 'allSessions') {
                      navigate(routes.view.allSessions())
                    } else if (view === 'flagged') {
                      navigate(routes.view.flagged())
                    }
                  }}
                  sessionOptions={sessionOptions}
                  searchActive={searchActive}
                  searchQuery={searchQuery}
                  onSearchChange={setSearchQuery}
                  onSearchClose={() => {
                    setSearchActive(false)
                    setSearchQuery('')
                  }}
                  sessionStatuses={effectiveSessionStatuses}
                  evaluateViews={evaluateViews}
                  labels={displayLabelConfigs}
                  onLabelsChange={handleSessionLabelsChange}
                  groupingMode={chatGroupingMode}
                  workspaceId={activeWorkspaceId ?? undefined}
                  statusFilter={listFilter}
                  labelFilterMap={labelFilter}
                  focusedSessionId={panelCount === 0 ? null : panelCount > 1 ? focusedSessionId : undefined}
                  onNavigateToSession={panelCount > 1 ? navigateToSessionInPanel : undefined}
                  hasPendingPrompt={hasPendingPrompt}
                  hasPendingQuestion={hasPendingQuestion}
                  activeChatMatchInfo={chatMatchInfo}
                />
              </>
            )}
            {/* Mobile/compact-only FAB for starting a new chat — only on the
                session list itself, not when a chat is open (it would overlap
                the chat input). */}
            {isAutoCompact && isSessionsNavigation(navState) && !navState.details && (
              <FabNewChat onClick={() => handleNewChat()} />
            )}
            </>
            )}
            </div>
          }
          navigatorWidth={isAutoCompact ? sessionListWidth : (navigatorAsOverlay ? 0 : (effectiveSidebarAndNavigatorHidden ? 0 : sessionListWidth))}
          isSidebarAndNavigatorHidden={effectiveSidebarAndNavigatorHidden}
          // POO-253 v2: the skills view main area — detail / review / empty —
          // overlays the content panels (chat stays mounted underneath).
          // POO-497: the automations detail joins the same overlay slot.
          contentOverlay={projectAutomationsContentOverlay ?? projectSkillsContentOverlay ?? projectPromptsContentOverlay}
          forceNavigatorVisible={projectAutomationsForceNavigatorVisible || projectSkillsForceNavigatorVisible || projectPromptsForceNavigatorVisible}
          // POO-221: this prop only drives PanelSlot's `isAtRightEdge` corner
          // rounding (and its compact-branch equivalent) — it never controls
          // whether the right pane mounts (that is the RightSidebarPane block
          // below). Focus mode (D9) suppresses the pane through it, but the
          // right-pane auto-hide (the `effective` var) must NOT feed it, or
          // the rounding would flip with every auto-hide cycle.
          // POO-368 U2 复查 (P2-3): while a project sub-view overlay is up the
          // pane is FOLDED (source C) — feed that fact in too, or PanelSlot's
          // right-edge rounding and the auto-hide width math would still
          // reserve pane space that is visually collapsed.
          isRightSidebarVisible={hasRightPane && !isAutoCompact && !isSidebarAndNavigatorHidden && !rightPaneProjectOverlayOpen}
          isCompact={isAutoCompact}
          isResizing={!!isResizing}
          // POO-434 U3 (Q16-A): the yield-band category navigation overlay —
          // the sidebarSlot mounts in the floating layer instead of its yielded
          // column; the wrapper (sidebarRef / data-focus-zone) travels with it.
          sidebarAsOverlay={sidebarAsOverlay}
          sidebarOverlayOpen={sidebarAsOverlay && categoryNavOverlayOpen}
          sidebarOverlayWidth={sidebarWidth}
          onSidebarOverlayClose={handleCategoryNavOverlayClose}
          navigatorAsOverlay={navigatorAsOverlay}
          navigatorOverlayOpen={navigatorAsOverlay && navigatorOverlayOpen}
          navigatorOverlayWidth={sessionListWidth}
          navigatorCollapsePreview={sessionListCollapsePreview}
          onNavigatorOverlayClose={handleNavigatorOverlayClose}
          onNavigatorHoverEnter={handleSessionListHoverEnter}
          onNavigatorHoverLeave={handleSessionListHoverLeave}
          onNavigatorOverlayWidthChange={handleNavigatorOverlayWidthChange}
          onNavigatorOverlayResizeEnd={handleNavigatorOverlayResizeEnd}
          onNavigatorOverlayDraggingChange={handleNavigatorOverlayDraggingChange}
        />

        {/* POO-115/POO-135/POO-265: the unified right sidebar — the browser
            AREA (canvas included as a tab since U5) + the legacy file-preview
            slot — outside the panel stack. Mount rule: a file preview (until
            U8) or the conversation's area with ≥1 tab (collapsed keeps it
            mounted; the pane folds to zero width).
            Spec D1 width memory key =「本地工作区 id + 会话 id」. */}
        {(contextValue.filePreview || (sessionAreaHasTabs && !sessionBrowserArea?.info.popout)) && !isAutoCompact && !isSidebarAndNavigatorHidden && (
          <RightSidebarPane
            layoutKey={rightPaneLayoutKey(activeWorkspaceId ?? null, rightPaneSessionId)}
            visible={hasRightPane}
            minChatWidth={rightPaneMinChatWidth}
            // POO-398 规则 06: the 240px pane floor is the yield chain's step 1
            // on every desktop width (was a <1280 clamp only).
            minPaneWidth={RIGHT_PANE_MIN_WIDTH}
            filePreviewVisible={contextValue.filePreviewVisible}
            filePreview={contextValue.filePreview}
            getLayoutRect={getCanvasLayoutRect}
            currentSessionId={session.selected ?? null}
            activeWorkspaceId={activeWorkspaceId ?? null}
            remoteWorkspaceId={remoteWorkspaceId ?? null}
          />
        )}

        {/* Sidebar Resize Handle (absolute, hidden when sidebar is collapsed or in focused mode).
            FX3 (P1-2): also hidden while the session-list overlay is OPEN —
            the handle would sit on top of the floating list.
            POO-249: only render while the left sidebar is actually visible so an
            invisible col-resize handle never sits at x = 0..2px above session-list-hover-zone. */}
        {isAssistantSidebarVisible && !(navigatorAsOverlay && navigatorOverlayOpen) && (
        <div
          ref={resizeHandleRef}
          onMouseDown={(e) => {
            e.preventDefault()
            // POO-398 规则 07: remember the pre-drag width — releasing a
            // collapse drag restores it.
            sidebarDragStartWidthRef.current = sidebarWidth
            sidebarCollapsePreviewRef.current = false
            setSidebarCollapsePreview(false)
            setIsResizing('sidebar')
          }}
          onDoubleClick={(e) => {
            // POO-398 规则 07 (LSB-06): double-click resets the default 220px.
            e.preventDefault()
            sidebarDragStartWidthRef.current = sidebarWidth
            setSidebarWidth(220)
            storage.set(storage.KEYS.sidebarWidth, 220)
          }}
          onMouseMove={(e) => {
            if (resizeHandleRef.current) {
              const rect = resizeHandleRef.current.getBoundingClientRect()
              setSidebarHandleY(e.clientY - rect.top)
            }
          }}
          onMouseLeave={() => { if (!isResizing) setSidebarHandleY(null) }}
          className="absolute cursor-col-resize z-panel flex justify-center"
          style={{
            width: PANEL_SASH_HIT_WIDTH,
            top: PANEL_STACK_VERTICAL_OVERFLOW,
            bottom: PANEL_STACK_VERTICAL_OVERFLOW,
            left: sidebarWidth + (PANEL_GAP / 2) - PANEL_SASH_HALF_HIT_WIDTH,
            transition: isResizing === 'sidebar' ? undefined : 'left 0.15s ease-out',
          }}
        >
          <div
            className="h-full"
            style={{
              ...getResizeGradientStyle(sidebarHandleY, resizeHandleRef.current?.clientHeight ?? null),
              width: PANEL_SASH_LINE_WIDTH,
            }}
          />
        </div>
        )}

        {/* Session List Resize Handle (absolute, hidden in focused mode).
            FX3 (P1-2): overlay mode keeps the list width but shows no column
            (navigatorWidth 0), so the `left` formula lands the handle ON the
            conversation column — it must not render there at all. */}
        {!effectiveSidebarAndNavigatorHidden && !navigatorAsOverlay && (
        <div
          ref={sessionListHandleRef}
          onMouseDown={(e) => {
            e.preventDefault()
            sessionListDragStartWidthRef.current = sessionListWidth
            sessionListLatestWidthRef.current = sessionListWidth
            sessionListCollapsePreviewRef.current = false
            setSessionListCollapsePreview(false)
            setIsResizing('session-list')
          }}
          onDoubleClick={(e) => {
            // POO-398 规则 07 (LSB-06): double-click resets the default 300px.
            e.preventDefault()
            sessionListDragStartWidthRef.current = sessionListWidth
            setSessionListWidth(300)
            storage.set(storage.KEYS.sessionListWidth, 300)
          }}
          onMouseMove={(e) => {
            if (sessionListHandleRef.current) {
              const rect = sessionListHandleRef.current.getBoundingClientRect()
              setSessionListHandleY(e.clientY - rect.top)
            }
          }}
          onMouseLeave={() => { if (isResizing !== 'session-list') setSessionListHandleY(null) }}
          className="absolute cursor-col-resize z-panel flex justify-center"
          style={{
            width: PANEL_SASH_HIT_WIDTH,
            top: PANEL_STACK_VERTICAL_OVERFLOW,
            bottom: PANEL_STACK_VERTICAL_OVERFLOW,
            left:
              (isAssistantSidebarVisible ? sidebarWidth + PANEL_GAP : PANEL_EDGE_INSET) +
              sessionListWidth +
              (PANEL_GAP / 2) -
              PANEL_SASH_HALF_HIT_WIDTH,
            transition: isResizing === 'session-list' ? undefined : 'left 0.15s ease-out',
          }}
        >
          <div
            className="h-full"
            style={{
              ...getResizeGradientStyle(sessionListHandleY, sessionListHandleRef.current?.clientHeight ?? null),
              width: PANEL_SASH_LINE_WIDTH,
            }}
          />
        </div>
        )}
      </div>

      {/* ============================================================================
       * CONTEXT MENU TRIGGERED EDIT POPOVERS
       * ============================================================================
       * These EditPopovers are opened programmatically from sidebar context menus.
       * They use controlled state (editPopoverOpen) and invisible anchors for positioning.
       * The anchor Y position is captured from the right-clicked item (editPopoverAnchorY ref)
       * so the popover appears near the triggering item rather than at a fixed location.
       * modal={true} prevents auto-close when focus shifts after context menu closes.
       *
       * POO-206: an ENTERPRISE project tab must not mount this group. Each of
       * these triggers is a `fixed w-0 h-0` virtual anchor — out of flow, so
       * the personal-space PopoverTrigger branch costs nothing. But the
       * enterprise blocked branch wraps the trigger in an IN-FLOW
       * `inline-flex` span (EditPopover's POO-205 C6 gate), and ten of those
       * spans rendered after the 100%-height shell root formed an anonymous
       * line box (~23px strut) that leaked into #root's scrollHeight.
       * overflow:hidden still scrolls programmatically, so the next
       * focus/scrollIntoView yanked the whole shell up under the fixed
       * TopBar with a grey band below — and no scrollbar to undo it. The
       * entries feeding this group are unreachable or inert in an enterprise
       * project tab anyway (sidebar whitelist trim + open forced false), so
       * skipping the group is behavior-neutral there. If you ever add another
       * virtual-anchor popover here, it must stay out of this gate's path or
       * use an out-of-flow trigger wrapper itself.
       */}
      {activeWorkspace && !isProjectTab && (
        <>
          {/* Configure Statuses EditPopover - anchored near sidebar */}
          <EditPopover
            open={editPopoverOpen === 'statuses'}
            onOpenChange={(isOpen) => setEditPopoverOpen(isOpen ? 'statuses' : null)}
            modal={true}
            trigger={
              <div
                className="fixed w-0 h-0 pointer-events-none"
                style={{ left: sidebarWidth + 20, top: editPopoverAnchorY.current }}
                aria-hidden="true"
              />
            }
            side="bottom"
            align="start"
            secondaryAction={{
              label: t('common.editFile'),
              filePath: `${activeWorkspace.rootPath}/statuses/config.json`,
            }}
            {...getEditConfig('edit-statuses', activeWorkspace.rootPath)}
          />
          {/* Configure Labels EditPopover - anchored near sidebar */}
          <EditPopover
            open={editPopoverOpen === 'labels'}
            onOpenChange={(isOpen) => setEditPopoverOpen(isOpen ? 'labels' : null)}
            modal={true}
            trigger={
              <div
                className="fixed w-0 h-0 pointer-events-none"
                style={{ left: sidebarWidth + 20, top: editPopoverAnchorY.current }}
                aria-hidden="true"
              />
            }
            side="bottom"
            align="start"
            secondaryAction={{
              label: t('common.editFile'),
              filePath: `${activeWorkspace.rootPath}/labels/config.json`,
            }}
            {...(() => {
              // Spread base config, override context to include which label was right-clicked
              const config = getEditConfig('edit-labels', activeWorkspace.rootPath)
              const targetLabel = editLabelTargetId.current
                ? findLabelById(labelConfigs, editLabelTargetId.current)
                : undefined
              if (!targetLabel) return config
              return {
                ...config,
                context: {
                  ...config.context,
                  context: (config.context.context || '') +
                    ` The user right-clicked on the label "${targetLabel.name}" (id: "${targetLabel.id}"). ` +
                    'If they refer to "this label" or "this", they mean this specific label.',
                },
              }
            })()}
          />
          {/* Edit Views EditPopover - anchored near sidebar */}
          <EditPopover
            open={editPopoverOpen === 'views'}
            onOpenChange={(isOpen) => setEditPopoverOpen(isOpen ? 'views' : null)}
            modal={true}
            trigger={
              <div
                className="fixed w-0 h-0 pointer-events-none"
                style={{ left: sidebarWidth + 20, top: editPopoverAnchorY.current }}
                aria-hidden="true"
              />
            }
            side="bottom"
            align="start"
            secondaryAction={{
              label: t('common.editFile'),
              filePath: `${activeWorkspace.rootPath}/views.json`,
            }}
            {...getEditConfig('edit-views', activeWorkspace.rootPath)}
          />
          {/* Add Source EditPopovers - one for each variant (generic + filter-specific)
           * editPopoverOpen can be: 'add-source', 'add-source-api', 'add-source-mcp', 'add-source-local'
           * Each variant uses its corresponding EditContextKey for filter-aware agent context */}
          {(['add-source', 'add-source-api', 'add-source-mcp', 'add-source-local'] as const).map((variant) => (
            <EditPopover
              key={variant}
              open={editPopoverOpen === variant}
              onOpenChange={(isOpen) => setEditPopoverOpen(isOpen ? variant : null)}
              modal={true}
              trigger={
                <div
                  className="fixed w-0 h-0 pointer-events-none"
                  style={{ left: sidebarWidth + 20, top: editPopoverAnchorY.current }}
                  aria-hidden="true"
                />
              }
              side="bottom"
              align="start"
              {...getEditConfig(variant, activeWorkspace.rootPath)}
            />
          ))}
          {/* Add Skill EditPopover */}
          <EditPopover
            open={editPopoverOpen === 'add-skill'}
            onOpenChange={(isOpen) => setEditPopoverOpen(isOpen ? 'add-skill' : null)}
            modal={true}
            trigger={
              <div
                className="fixed w-0 h-0 pointer-events-none"
                style={{ left: sidebarWidth + 20, top: editPopoverAnchorY.current }}
                aria-hidden="true"
              />
            }
            side="bottom"
            align="start"
            {...getEditConfig('add-skill', activeWorkspace.rootPath)}
          />
          {/* Add Automation EditPopover - triggered from "Add Automation" context menu in automations */}
          <EditPopover
            open={editPopoverOpen === 'automation-config'}
            onOpenChange={(isOpen) => setEditPopoverOpen(isOpen ? 'automation-config' : null)}
            modal={true}
            trigger={
              <div
                className="fixed w-0 h-0 pointer-events-none"
                style={{ left: sidebarWidth + 20, top: editPopoverAnchorY.current }}
                aria-hidden="true"
              />
            }
            side="bottom"
            align="start"
            {...getEditConfig('automation-config', activeWorkspace.rootPath)}
          />
          {/* Add Label EditPopover - triggered from "Add New Label" context menu on labels */}
          <EditPopover
            open={editPopoverOpen === 'add-label'}
            onOpenChange={(isOpen) => setEditPopoverOpen(isOpen ? 'add-label' : null)}
            modal={true}
            trigger={
              <div
                className="fixed w-0 h-0 pointer-events-none"
                style={{ left: sidebarWidth + 20, top: editPopoverAnchorY.current }}
                aria-hidden="true"
              />
            }
            side="bottom"
            align="start"
            secondaryAction={{
              label: t('common.editFile'),
              filePath: `${activeWorkspace.rootPath}/labels/config.json`,
            }}
            {...(() => {
              // Spread base config, override context to include which label was right-clicked
              const config = getEditConfig('add-label', activeWorkspace.rootPath)
              const targetLabel = editLabelTargetId.current
                ? findLabelById(labelConfigs, editLabelTargetId.current)
                : undefined
              if (!targetLabel) return config
              return {
                ...config,
                context: {
                  ...config.context,
                  context: (config.context.context || '') +
                    ` The user right-clicked on the label "${targetLabel.name}" (id: "${targetLabel.id}"). ` +
                    'The new label should be added as a sibling after this label, or as a child if the user specifies.',
                },
              }
            })()}
          />
        </>
      )}

      {/* POO-305 D5/CMD-12: the project prompt create editor (hosted at the
          shell level; the page's 「+」, the empty state and the composer bus
          all open it). */}
      {projectPromptsCreateDialog}

      {/* POO-497 PA-UI (D12): the 自动任务 三行轻编辑器 — the detail's 编辑
          opens it; the save goes through automations:update (no AI hop). */}
      {projectAutomationsEditorDialog}

      {/* Delete automation confirmation dialog */}
      <Dialog open={!!automationPendingDelete} onOpenChange={(open) => { if (!open) setAutomationPendingDelete(null) }}>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{t("dialog.deleteAutomation.title")}</DialogTitle>
            <DialogDescription>
              <Trans
                i18nKey="dialog.deleteAutomation.description"
                values={{ name: pendingDeleteAutomation?.name }}
                components={{ strong: <strong /> }}
              />
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAutomationPendingDelete(null)}>{t("common.cancel")}</Button>
            <Button variant="destructive" onClick={confirmDeleteAutomation}>{t("common.delete")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Send to Workspace dialog (driven by sendToWorkspaceAtom) */}
      <SendToWorkspaceDialog
        open={sendToWorkspaceIds.length > 0}
        onOpenChange={(open) => { if (!open) setSendToWorkspaceIds([]) }}
        sessionIds={sendToWorkspaceIds}
        workspaces={workspaces}
        activeWorkspaceId={activeWorkspaceId}
        onTransferComplete={handleTransferComplete}
      />

      {/* Messaging dialogs (pairing-code + WA connect) — driven by messagingDialogAtom.
          Mounted here so they survive context-menu / dropdown close. */}
      <MessagingDialogHost />

      {/* Journey #7: shared confirm host for creator-skill force delete. */}
      {deleteConfirmElement}

    </AppShellProvider>
  )
}
