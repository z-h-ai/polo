import * as React from 'react'
import { useTranslation } from "react-i18next"
import { cn } from '@/lib/utils'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import { SlashCommandMenu, DEFAULT_SLASH_COMMAND_GROUPS, type SlashCommandId, type CommandGroup } from '@/components/ui/slash-command-menu'
import { ChevronDown, Info, Target } from 'lucide-react'
import { PERMISSION_MODE_CONFIG, DEFAULT_PERMISSION_MODE, type PermissionMode } from '@polo-ai/shared/agent/modes'
import { isGoalTerminal } from '@polo-ai/shared/protocol'
import type { BackgroundTask } from './ActiveTasksBar'
import { LabelIcon, LabelValueTypeIcon } from '@/components/ui/label-icon'
import { LabelValuePopover } from '@/components/ui/label-value-popover'
import type { LabelConfig } from '@polo-ai/shared/labels'
import { flattenLabels, parseLabelEntry, formatLabelEntry } from '@polo-ai/shared/labels'
import { resolveEntityColor } from '@polo-ai/shared/colors'
import { useTheme } from '@/context/ThemeContext'
import { useDynamicStack } from '@/hooks/useDynamicStack'
import type { SessionStatus } from '@/config/session-status-config'
import { getState, getStatusLabel } from '@/config/session-status-config'
import { SessionStatusMenu } from '@/components/ui/session-status-menu'
import { MetadataBadge } from '@/components/ui/metadata-badge'
import { SessionInfoPopover } from './SessionInfoPopover'
import { PlanModeChip } from './input/PlanModeChip'

// ============================================================================
// Permission Mode Icon Component
// ============================================================================

function PermissionModeIcon({ mode, className }: { mode: PermissionMode; className?: string }) {
  const config = PERMISSION_MODE_CONFIG[mode]
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d={config.svgPath} />
    </svg>
  )
}

export interface ActiveOptionBadgesProps {
  /** Current permission mode */
  permissionMode?: PermissionMode
  /** Callback when permission mode changes */
  onPermissionModeChange?: (mode: PermissionMode) => void
  /** POO-565/POO-567: the session plan overlay — the chip's gray 计划 face. */
  planMode?: boolean
  onPlanModeChange?: (value: boolean) => void
  /** POO-134: Goal mode armed, or a Goal owns the session — button reads "目标模式 · <mode>" */
  goalModeActive?: boolean
  /** POO-134: a non-terminal Goal currently owns the session */
  goalRunning?: boolean
  /** POO-134: toggle Goal mode (mode menu first item); no-op while a Goal runs */
  onGoalModeToggle?: () => void
  /** POO-134: end the running Goal (mode menu trailing action) */
  onGoalEnd?: () => void
  /** Background tasks to display */
  tasks?: BackgroundTask[]
  /** Session ID for opening preview windows */
  sessionId?: string
  /** Absolute path to the session folder (for Files header actions) */
  sessionFolderPath?: string
  /** Callback when kill button is clicked on a task */
  onKillTask?: (taskId: string) => void
  /** Callback to insert message into input field */
  onInsertMessage?: (text: string) => void
  /** Label entries applied to this session (e.g., ["bug", "priority::3"]) */
  sessionLabels?: string[]
  /** Available label configs (tree structure) for resolving label display */
  labels?: LabelConfig[]
  /** Callback when a label is removed (legacy — prefer onLabelsChange) */
  onRemoveLabel?: (labelId: string) => void
  /** Callback when session labels array changes (value edits or removals) */
  onLabelsChange?: (updatedLabels: string[]) => void
  /** Label ID whose value popover should auto-open (set when a valued label is added via # menu) */
  autoOpenLabelId?: string | null
  /** Called after the auto-open has been consumed, so the parent can clear the signal */
  onAutoOpenConsumed?: () => void
  // ── State/status badge (in dynamic stack) ──
  /** Available workflow states */
  sessionStatuses?: SessionStatus[]
  /** Current session state ID */
  currentSessionStatus?: string
  /** Callback when state changes */
  onSessionStatusChange?: (stateId: string) => void
  /**
   * POO-221 D3: when false, the row drops the permission-mode dropdown, the
   * state badge and the 「信息」 button — the desktop host renders those in
   * the input toolbar instead, and this row only carries tasks + label
   * badges. Default true: compact and every existing consumer keep the
   * current look untouched.
   */
  showModeAndState?: boolean
  /** Additional CSS classes */
  className?: string
}

/** Resolved label entry: config + parsed value + original index in sessionLabels */
interface ResolvedLabelEntry {
  config: LabelConfig
  rawValue?: string
  index: number
}

/**
 * POO-221 D3: shared state-badge resolution for the badge row AND
 * ChatInputZone's toolbar slot — never copy this logic. Every session always
 * has a state: fall back to the default state (or 'todo') when
 * currentSessionStatus isn't explicitly set, matching SessionList's behavior.
 */
export function resolveSessionStateBadge(
  currentSessionStatus: string | undefined,
  sessionStatuses: SessionStatus[]
): SessionStatus | undefined {
  if (sessionStatuses.length === 0) return undefined
  return getState(currentSessionStatus || 'todo', sessionStatuses)
}

export function ActiveOptionBadges({
  // POO-363 规则 01: default to the shared default mode, not a hardcoded one.
  permissionMode = DEFAULT_PERMISSION_MODE,
  onPermissionModeChange,
  planMode = false,
  onPlanModeChange,
  goalModeActive = false,
  goalRunning = false,
  onGoalModeToggle,
  onGoalEnd,
  tasks = [],
  sessionId,
  sessionFolderPath,
  onKillTask,
  onInsertMessage,
  sessionLabels = [],
  labels = [],
  onRemoveLabel,
  onLabelsChange,
  autoOpenLabelId,
  onAutoOpenConsumed,
  sessionStatuses = [],
  currentSessionStatus,
  onSessionStatusChange,
  showModeAndState = true,
  className,
}: ActiveOptionBadgesProps) {
  // Resolve session label entries to their config objects + parsed values.
  // Entries may be bare IDs ("bug") or valued ("priority::3").
  // Preserves the raw value and original index for editing/removal.
  const resolvedLabels = React.useMemo((): ResolvedLabelEntry[] => {
    if (sessionLabels.length === 0 || labels.length === 0) return []
    const flat = flattenLabels(labels)
    const result: ResolvedLabelEntry[] = []
    for (let i = 0; i < sessionLabels.length; i++) {
      const parsed = parseLabelEntry(sessionLabels[i])
      const config = flat.find(l => l.id === parsed.id)
      if (config) {
        result.push({ config, rawValue: parsed.rawValue, index: i })
      }
    }
    return result
  }, [sessionLabels, labels])

  const hasLabels = resolvedLabels.length > 0

  // Resolve the current state from sessionStatuses for the badge display
  // (POO-221 D3: resolution shared with the input toolbar slot).
  const resolvedState = resolveSessionStateBadge(currentSessionStatus, sessionStatuses)
  const hasState = !!resolvedState

  // Show the stacking container when there are labels (state badge is now rendered standalone on the left)
  const hasStackContent = hasLabels

  // Dynamic stacking with equal visible strips: ResizeObserver computes per-badge
  // margins directly on children. Wider badges get more negative margins so each
  // shows the same visible strip when stacked. No React re-renders needed.
  const stackRef = useDynamicStack({ gap: 8, minVisible: 20, reservedStart: 0 })

  // Only render if badges or tasks are active. POO-221 D3: without
  // mode/state/信息 the row only carries tasks and label badges.
  // FX3 (P3): `tasks` never renders in this component — an in-flight task
  // with no labels must not blank the row out (the empty-row artifact came
  // from gating the container on it while rendering nothing for it). The
  // tasks prop stays (callers still pass it).
  if (showModeAndState) {
    if (!permissionMode && !hasState && !hasStackContent) {
      return null
    }
  } else if (!hasStackContent) {
    return null
  }

  return (
    <div className={cn("flex items-start gap-2 mb-2 px-px pt-px pb-0.5", className)}>
      {/* Left side: mode → state → labels stack */}
      <div className="flex items-start gap-2 min-w-0 flex-1">
        {/* Permission Mode Badge — POO-567 (Q1-A): the single three-state
            chip (完全访问紫 / 计划灰 / 变更前确认琥珀). The Goal rows ride
            the same popover as before. */}
        {showModeAndState && permissionMode && (
          <div className="shrink-0">
            <PlanModeChip
              variant="badge"
              permissionMode={permissionMode}
              planMode={planMode}
              onPermissionModeChange={onPermissionModeChange}
              onPlanModeChange={onPlanModeChange}
              goalModeActive={goalModeActive}
              goalRunning={goalRunning}
              onGoalModeToggle={onGoalModeToggle}
              onGoalEnd={onGoalEnd}
              sessionId={sessionId}
            />
          </div>
        )}

        {/* State Badge — standalone on the left, after Mode */}
        {showModeAndState && hasState && resolvedState && (
          <div className="shrink-0">
            <StateBadge
              state={resolvedState}
              sessionStatuses={sessionStatuses}
              onSessionStatusChange={onSessionStatusChange}
              sessionId={sessionId}
            />
          </div>
        )}

        {/* Stacking container for label badges (left side).
         * useDynamicStack sets per-child marginLeft directly via ResizeObserver.
         * overflow: clip prevents scroll container while py/-my gives shadow room. */}
        {hasStackContent && (
          <div
            className="flex-1 min-w-0 max-w-full py-0.5 -my-0.5"
            style={{
              // shadow-minimal replicated as drop-shadow (traces masked alpha, no clipping).
              // Ring uses higher blur+opacity for visible border feel (hard 1px ring can't be replicated exactly).
              // Blur shadows use reduced blur+opacity to stay tight (accounting for no negative spread in drop-shadow).
              filter: 'drop-shadow(0px 0px 0.5px rgba(var(--foreground-rgb), 0.3)) drop-shadow(0px 1px 0.1px rgba(0,0,0,0.04)) drop-shadow(0px 3px 0.2px rgba(0,0,0,0.03))',
            }}
          >
            <div
              ref={stackRef}
              className="flex items-center min-w-0 py-1 -my-1"
              style={{ overflow: 'clip' }}
            >
              {/* Label badges */}
              {resolvedLabels.map(({ config, rawValue, index }) => (
                <LabelBadge
                  key={`${config.id}-${index}`}
                  label={config}
                  value={rawValue}
                  autoOpen={config.id === autoOpenLabelId}
                  onAutoOpenConsumed={onAutoOpenConsumed}
                  sessionId={sessionId}
                  onValueChange={(newValue) => {
                    // Rebuild the sessionLabels array with the updated entry
                    const updated = [...sessionLabels]
                    updated[index] = formatLabelEntry(config.id, newValue)
                    onLabelsChange?.(updated)
                  }}
                  onRemove={() => {
                    if (onLabelsChange) {
                      onLabelsChange(sessionLabels.filter((_, i) => i !== index))
                    } else {
                      onRemoveLabel?.(config.id)
                    }
                  }}
                />
              ))}
            </div>
          </div>
        )}

      </div>

      {/* Right side: Files popover button */}
      {showModeAndState && (
        <div className="shrink-0">
          <FilesPopoverButton sessionId={sessionId} sessionFolderPath={sessionFolderPath} />
        </div>
      )}
    </div>
  )
}

// ============================================================================
// Label Badge Component
// ============================================================================

/**
 * Format a raw value for display based on the label's valueType.
 * Dates render as locale short format; numbers and strings pass through.
 */
function formatDisplayValue(rawValue: string, valueType?: 'string' | 'number' | 'date'): string {
  if (valueType === 'date') {
    const date = new Date(rawValue.includes('T') ? rawValue + ':00Z' : rawValue + 'T00:00:00Z')
    if (!isNaN(date.getTime())) {
      return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    }
  }
  return rawValue
}

/**
 * Renders a single label badge with LabelValuePopover for editing/removal.
 * No box-shadow on the badge itself — all shadows come from the parent
 * wrapper's drop-shadow filter (traces masked alpha without clipping).
 * Shows: [color circle] [name] [· value in mono] [chevron]
 */
function LabelBadge({
  label,
  value,
  autoOpen,
  onAutoOpenConsumed,
  onValueChange,
  onRemove,
  sessionId,
}: {
  label: LabelConfig
  value?: string
  /** When true, auto-open the value popover on mount (for newly added valued labels) */
  autoOpen?: boolean
  onAutoOpenConsumed?: () => void
  onValueChange?: (newValue: string | undefined) => void
  onRemove: () => void
  sessionId?: string
}) {
  const { isDark } = useTheme()
  const [open, setOpen] = React.useState(false)

  // Auto-open the value popover when this label was just added via # menu
  // and has a valueType. Opens exactly once, then clears the signal.
  React.useEffect(() => {
    if (autoOpen && label.valueType) {
      setOpen(true)
      onAutoOpenConsumed?.()
    }
  }, [autoOpen, label.valueType, onAutoOpenConsumed])

  // Resolve label color for tinting background and text via CSS color-mix
  const resolvedColor = label.color
    ? resolveEntityColor(label.color, isDark)
    : 'var(--foreground)'

  const displayValue = value ? formatDisplayValue(value, label.valueType) : undefined

  return (
    <LabelValuePopover
      label={label}
      value={value}
      open={open}
      onOpenChange={setOpen}
      onValueChange={onValueChange}
      onRemove={onRemove}
      sessionId={sessionId}
    >
      <MetadataBadge
        label={label.name}
        value={displayValue}
        icon={<LabelIcon label={label} size="lg" />}
        valueHintIcon={label.valueType ? <LabelValueTypeIcon valueType={label.valueType} /> : undefined}
        badgeColor={resolvedColor}
        interactive
        isActive={open}
        showChevron
        shadow="none"
        className="relative"
      />
    </LabelValuePopover>
  )
}

// ============================================================================
// State Badge Component
// ============================================================================

export interface StateBadgeProps {
  state: SessionStatus
  sessionStatuses: SessionStatus[]
  onSessionStatusChange?: (stateId: string) => void
  sessionId?: string
  /**
   * POO-221 D3: 'badge' (default) is the existing badge-row look; 'toolbar'
   * restyles the trigger to the input-toolbar button sizing (icon + label,
   * no chevron) for the desktop composer slot. Popover behavior is identical.
   */
  variant?: 'badge' | 'toolbar'
}

/**
 * Renders the current workflow state as a badge in the dynamic stacking container.
 * Click opens a SessionStatusMenu popover for changing the state.
 * Styled consistently with label badges (h-[30px], rounded-lg, color-mix tinting).
 */
export function StateBadge({
  state,
  sessionStatuses,
  onSessionStatusChange,
  sessionId,
  variant = 'badge',
}: StateBadgeProps) {
  const { t } = useTranslation()
  const [open, setOpen] = React.useState(false)
  const toolbar = variant === 'toolbar'

  const handleSelect = React.useCallback((stateId: string) => {
    setOpen(false)
    onSessionStatusChange?.(stateId)
  }, [onSessionStatusChange])

  // Use the state's resolved color for tinting (same color-mix pattern as labels)
  const badgeColor = state.resolvedColor || 'var(--foreground)'
  const applyColor = state.iconColorable

  const stateLabel = getStatusLabel(state, t)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <MetadataBadge
          label={stateLabel}
          badgeColor={badgeColor}
          interactive
          isActive={open}
          showChevron={!toolbar}
          shadow={toolbar ? 'none' : 'minimal'}
          icon={(
            <span
              className="shrink-0 flex items-center w-3.5 h-3.5 [&>svg]:w-full [&>svg]:h-full [&>img]:w-full [&>img]:h-full [&>span]:text-xs"
              style={applyColor ? { color: state.resolvedColor } : undefined}
            >
              {state.icon}
            </span>
          )}
          className={toolbar
            ? 'input-toolbar-btn h-7 rounded-md text-[14px] font-medium pl-2.5 pr-2.5 outline-none focus-visible:ring-2 focus-visible:ring-ring'
            : 'pl-2.5'}
        />
      </PopoverTrigger>
      <PopoverContent
        className="w-auto p-0 border-0 shadow-none bg-transparent"
        side="top"
        align="end"
        sideOffset={4}
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          window.dispatchEvent(new CustomEvent('craft:focus-input', {
            detail: { sessionId }
          }))
        }}
      >
        <SessionStatusMenu
          activeState={state.id}
          onSelect={handleSelect}
          states={sessionStatuses}
        />
      </PopoverContent>
    </Popover>
  )
}

export interface SessionInfoButtonProps {
  sessionId?: string
  sessionFolderPath?: string
  /**
   * POO-221 D3: 'badge' (default) is the existing badge-row trigger
   * (「信息」+ icon); 'toolbar' is a compact icon-only button for the
   * desktop composer's trailing slot. Same SessionInfoPopover either way.
   */
  variant?: 'badge' | 'toolbar'
}

/**
 * POO-221 D3: the 「信息」 trigger for SessionInfoPopover, extracted from the
 * badge row's FilesPopoverButton so ChatInputZone can reuse it in the input
 * toolbar. Behavior (popover, guard on sessionId) is unchanged.
 */
export function SessionInfoButton({ sessionId, sessionFolderPath, variant = 'badge' }: SessionInfoButtonProps) {
  const { t } = useTranslation()
  const toolbar = variant === 'toolbar'

  if (!sessionId) return null

  return (
    <SessionInfoPopover
      sessionId={sessionId}
      sessionFolderPath={sessionFolderPath}
      trigger={(
        <button
          type="button"
          aria-label={t("common.info")}
          className={toolbar
            ? 'input-toolbar-btn inline-flex items-center justify-center h-7 w-7 rounded-md text-[14px] transition-colors select-none shrink-0 outline-none focus-visible:ring-2 focus-visible:ring-ring'
            : cn(
              "h-[30px] pl-[12px] pr-[14px] text-xs font-medium rounded-lg flex items-center gap-1.5 shrink-0",
              "outline-none select-none transition-colors shadow-minimal",
              "hover:bg-foreground/5 data-[state=open]:bg-foreground/5",
              "bg-[color-mix(in_srgb,var(--background)_97%,var(--foreground)_3%)]",
              "text-foreground/80",
            )}
        >
          <Info className={toolbar ? 'h-4 w-4 shrink-0' : 'h-3.5 w-3.5 shrink-0'} />
          {!toolbar && <span className="whitespace-nowrap">{t("common.info")}</span>}
        </button>
      )}
    />
  )
}

function FilesPopoverButton({ sessionId, sessionFolderPath }: { sessionId?: string; sessionFolderPath?: string }) {
  return <SessionInfoButton sessionId={sessionId} sessionFolderPath={sessionFolderPath} />
}

export interface PermissionModeDropdownProps {
  permissionMode: PermissionMode
  onPermissionModeChange?: (mode: PermissionMode) => void
  /** POO-134: Goal mode armed, or a Goal owns the session */
  goalModeActive?: boolean
  /** POO-134: a non-terminal Goal currently owns the session */
  goalRunning?: boolean
  onGoalModeToggle?: () => void
  onGoalEnd?: () => void
  sessionId?: string
  /**
   * POO-221 D3: 'badge' (default) is the existing badge-row look; 'toolbar'
   * restyles the trigger to the input-toolbar button sizing with the mode's
   * text color (no bg, no tinted shadow). Menu / Goal / confirm behavior is
   * identical; data-tutorial="permission-mode-dropdown" is kept in both.
   */
  variant?: 'badge' | 'toolbar'
}

export function PermissionModeDropdown({
  permissionMode,
  onPermissionModeChange,
  goalModeActive = false,
  goalRunning = false,
  onGoalModeToggle,
  onGoalEnd,
  sessionId,
  variant = 'badge',
}: PermissionModeDropdownProps) {
  const { t } = useTranslation()
  const [open, setOpen] = React.useState(false)
  // Journey #5/#7: goal-end asks via the shared design-system confirm dialog.
  const { requestConfirm, confirmElement } = useConfirmDialog()
  // Optimistic local state - updates immediately, syncs with prop
  const [optimisticMode, setOptimisticMode] = React.useState(permissionMode)

  // Sync optimistic state when prop changes (confirmation from backend)
  React.useEffect(() => {
    setOptimisticMode(permissionMode)
  }, [permissionMode])

  const activeCommands = React.useMemo((): SlashCommandId[] => {
    // POO-134: Goal mode rides above permission modes — highlight it when armed/running
    return goalModeActive ? ['goal', optimisticMode as SlashCommandId] : [optimisticMode as SlashCommandId]
  }, [optimisticMode, goalModeActive])

  // POO-134: menu opens with the Goal entry as its own first group, above the
  // permission modes; while a Goal runs, the entry is disabled and a trailing
  // group offers "End goal". Orthogonal to PermissionMode — nothing re-enumerated.
  const commandGroups = React.useMemo((): CommandGroup[] => {
    const groups: CommandGroup[] = []
    if (onGoalModeToggle || goalModeActive || goalRunning) {
      groups.push({
        id: 'goal-mode',
        commands: [{
          id: 'goal',
          label: t('goal.modeMenuLabel'),
          description: t('goal.modeMenuDescription'),
          icon: <Target className="h-3.5 w-3.5" />,
          disabled: goalRunning,
        }],
      })
    }
    groups.push(...DEFAULT_SLASH_COMMAND_GROUPS)
    if (goalRunning) {
      groups.push({
        id: 'goal-actions',
        commands: [{
          id: 'goal-end',
          label: t('goal.endMenuLabel'),
          description: t('goal.endMenuDescription'),
          icon: <Target className="h-3.5 w-3.5" />,
        }],
      })
    }
    return groups
  }, [t, onGoalModeToggle, goalModeActive, goalRunning])

  // Handle command selection from dropdown
  const handleSelect = React.useCallback((commandId: SlashCommandId) => {
    if (commandId === 'ask' || commandId === 'allow-all') {
      setOptimisticMode(commandId)
      onPermissionModeChange?.(commandId)
    } else if (commandId === 'goal') {
      onGoalModeToggle?.()
    } else if (commandId === 'goal-end') {
      // Journey #5: ending a goal is irreversible — ask first via the shared
      // design-system confirm. The command only goes out from the dialog's
      // explicit confirm; cancel/ESC sends nothing.
      setOpen(false)
      void requestConfirm({
        testId: 'goal-end-confirm',
        title: t('goal.endConfirmTitle'),
        description: t('goal.endConfirmDescription'),
        confirmLabel: t('goal.endConfirmAction'),
        onConfirm: () => { onGoalEnd?.() },
      })
      return
    }
    setOpen(false)
  }, [onPermissionModeChange, onGoalModeToggle, requestConfirm, t])

  // Get config for current mode (use optimistic state for instant UI update)
  const config = PERMISSION_MODE_CONFIG[optimisticMode]

  // Mode-specific styling using CSS variables (theme-aware)
  // - safe (Explore): foreground at 60% opacity - subtle, read-only feel
  // - ask (Ask to Edit): info color - amber, prompts for edits
  // - allow-all (Auto): accent color - purple, full autonomy
  // textClassName is the explicit text-color-only field the toolbar trigger
  // uses (no background) — kept separate instead of re-parsing `className`.
  const modeStyles: Record<PermissionMode, { className: string; textClassName: string; shadowVar: string }> = {
    'ask': {
      // D3 复审小尾巴：className 里的 text-info 留给 pill 内图标（色块/图标
      // 保留裸色），文字走 textClassName = text-info-text（非 toolbar 变体
      // 由下方内层 span 显式取用；toolbar 变体沿用按钮级 textClassName）。
      className: 'bg-info/10 text-info',
      textClassName: 'text-info-text',
      shadowVar: 'var(--info-rgb)',
    },
    'allow-all': {
      className: 'bg-accent/5 text-accent',
      textClassName: 'text-accent',
      shadowVar: 'var(--accent-rgb)',
    },
  }
  const currentStyle = modeStyles[optimisticMode]
  const toolbar = variant === 'toolbar'

  return (
    <>
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-tutorial="permission-mode-dropdown"
          className={toolbar
            ? cn(
              "input-toolbar-btn inline-flex items-center gap-1.5 h-7 rounded-md text-[14px] font-medium transition-colors select-none shrink min-w-0 outline-none focus-visible:ring-2 focus-visible:ring-ring",
              currentStyle.textClassName
            )
            : cn(
              "h-[30px] pl-2.5 pr-2 text-xs font-medium rounded-lg flex items-center gap-1.5 shadow-tinted outline-none select-none",
              currentStyle.className
            )}
          style={toolbar ? undefined : ({ '--shadow-color': currentStyle.shadowVar } as React.CSSProperties)}
        >
          <PermissionModeIcon mode={optimisticMode} className="h-3.5 w-3.5" />
          <span className={currentStyle.textClassName}>
            {goalModeActive
              ? t('goal.activeButtonLabel', { mode: t(`mode.${optimisticMode}`) })
              : t(`mode.${optimisticMode}`)}
          </span>
          <ChevronDown className="h-3.5 w-3.5 opacity-60" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        className="w-auto p-0 rounded-lg bg-background text-foreground shadow-modal-small"
        side="top"
        align="start"
        sideOffset={4}
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          // Don't auto-focus the text input on touch devices — it pulls up the virtual keyboard
          const isTouchDevice = 'ontouchstart' in window || navigator.maxTouchPoints > 0
          if (!isTouchDevice) {
            window.dispatchEvent(new CustomEvent('craft:focus-input', {
              detail: { sessionId }
            }))
          }
        }}
      >
        <SlashCommandMenu
          commandGroups={commandGroups}
          activeCommands={activeCommands}
          onSelect={handleSelect}
          showFilter
        />
      </PopoverContent>
    </Popover>

    {/* Journey #5/#7: goal-end confirmation. Cancel/ESC close without sending
        anything; only the explicit confirm issues the goalEnd command. */}
    {confirmElement}
    </>
  )
}

