import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ChevronDown, ListTodo, Target } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import { cn } from '@/lib/utils'
import {
  PERMISSION_MODE_CONFIG,
  type PermissionMode,
} from '@polo-ai/shared/agent/modes'

// ============================================================================
// POO-567 (Q1-A 单芯片三态 / Q2-B 安静灰) — the ONE composer chip.
//
// One chip presents the combined permission state:
//   完全访问 (allow-all)  → purple  (accent, the existing execute tint)
//   变更前确认 (ask)      → amber   (info, the existing ask tint)
//   计划 (plan overlay)   → quiet gray (bg-foreground/5, text-foreground/60)
//                           — no green, no composite dot (Q2-B: 沿用现计划档
//                           的灰，最低调).
//
// Shift+Tab stays a two-state round trip (plan off ↔ on, base mode
// untouched — the POO-565 U3 seam in AppShell); clicking the chip opens the
// popover where the plan row AND the two base modes are selectable with
// their descriptions. Picking a base mode while the overlay is on turns the
// overlay off (the chip shows ONE state — the plan display is the overlay's
// face, so a base-mode pick reads as "execute in that mode now").
//
// Visual language: the same chip shell the PermissionModeDropdown toolbar /
// badge variants use (h-7 rounded-md text-xs shadow-tinted); colors are the
// existing tokens only — accent (purple), info (amber), foreground (gray).
// ============================================================================

/** The plan overlay icon — ListTodo, the plan card header's glyph. */
function PlanIcon({ className }: { className?: string }) {
  return <ListTodo className={className} aria-hidden="true" />
}

function ModeIcon({ mode, className }: { mode: PermissionMode; className?: string }) {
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
      aria-hidden="true"
    >
      <path d={config.svgPath} />
    </svg>
  )
}

/**
 * Per-state chip face. `className`/`textClassName` reuse the exact tint
 * pairs the mode chip already had; the plan state borrows the quiet gray of
 * the old Explore chip (bg-foreground/5 + foreground/60).
 */
const CHIP_STYLES: Record<'plan' | PermissionMode, { className: string; textClassName: string; shadowVar: string }> = {
  plan: {
    className: 'bg-foreground/5 text-foreground/60',
    textClassName: 'text-foreground/60',
    shadowVar: 'var(--foreground-rgb)',
  },
  'ask': {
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

export interface PlanModeChipProps {
  permissionMode: PermissionMode
  /** POO-565: the session plan overlay. True renders the gray 计划 chip. */
  planMode?: boolean
  onPermissionModeChange?: (mode: PermissionMode) => void
  onPlanModeChange?: (value: boolean) => void
  /** POO-134: Goal mode armed, or a Goal owns the session — menu gains the Goal rows. */
  goalModeActive?: boolean
  /** POO-134: a non-terminal Goal currently owns the session. */
  goalRunning?: boolean
  /** POO-134: toggle Goal mode; no-op while a Goal runs. */
  onGoalModeToggle?: () => void
  /** POO-134: end the running Goal (menu trailing action, confirmed). */
  onGoalEnd?: () => void
  /**
   * 'toolbar' (default) is the input-toolbar button sizing (icon + label, no
   * bg); 'badge' is the tinted badge-row chip (shadow-tinted). Same popover
   * either way; data-tutorial="permission-mode-dropdown" is kept in both.
   */
  variant?: 'toolbar' | 'badge'
  sessionId?: string
}

export function PlanModeChip({
  permissionMode,
  planMode = false,
  onPermissionModeChange,
  onPlanModeChange,
  goalModeActive = false,
  goalRunning = false,
  onGoalModeToggle,
  onGoalEnd,
  variant = 'toolbar',
  sessionId,
}: PlanModeChipProps) {
  const { t } = useTranslation()
  const [open, setOpen] = React.useState(false)
  // Journey #5/#7: goal-end asks via the shared design-system confirm dialog
  // (same contract as the previous mode dropdown's menu).
  const { requestConfirm, confirmElement } = useConfirmDialog()
  // Optimistic mirrors — update immediately, sync with props (the same
  // discipline as PermissionModeDropdown / CompactPermissionModeSelector).
  const [optimisticMode, setOptimisticMode] = React.useState(permissionMode)
  const [optimisticPlan, setOptimisticPlan] = React.useState(planMode)

  React.useEffect(() => {
    setOptimisticMode(permissionMode)
  }, [permissionMode])
  React.useEffect(() => {
    setOptimisticPlan(planMode === true)
  }, [planMode])

  const handlePlanToggle = React.useCallback(() => {
    setOptimisticPlan(current => !current)
    onPlanModeChange?.(!optimisticPlan)
    setOpen(false)
  }, [onPlanModeChange, optimisticPlan])

  const handleModePick = React.useCallback((mode: PermissionMode) => {
    setOptimisticMode(mode)
    // Single-chip semantics: a base-mode pick executes in THAT mode — the
    // overlay closes (it was the chip's displayed face).
    if (optimisticPlan) {
      setOptimisticPlan(false)
      onPlanModeChange?.(false)
    }
    onPermissionModeChange?.(mode)
    setOpen(false)
  }, [onPermissionModeChange, onPlanModeChange, optimisticPlan])

  // POO-134: ending a goal is irreversible — ask first via the shared
  // confirm. Cancel/ESC closes without sending anything.
  const handleGoalEndClick = React.useCallback(() => {
    setOpen(false)
    void requestConfirm({
      testId: 'goal-end-confirm',
      title: t('goal.endConfirmTitle'),
      description: t('goal.endConfirmDescription'),
      confirmLabel: t('goal.endConfirmAction'),
      onConfirm: () => { onGoalEnd?.() },
    })
  }, [onGoalEnd, requestConfirm, t])

  const state = optimisticPlan ? 'plan' as const : optimisticMode
  const style = CHIP_STYLES[state]
  const toolbar = variant === 'toolbar'
  // POO-134: with a Goal armed/running, the chip reads 「目标模式 · <mode>」
  // exactly as the previous dropdown did. The plan overlay still wins the
  // icon (it owns the session's read-only gate).
  const label = goalModeActive && !optimisticPlan
    ? t('goal.activeButtonLabel', { mode: t(`mode.${optimisticMode}`) })
    : optimisticPlan
      ? t('mode.planDisplayName')
      : t(`mode.${optimisticMode}`)

  return (
    <>
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-tutorial="permission-mode-dropdown"
          aria-label={`${t('editPopover.label.permissionSettings')}: ${label}`}
          className={toolbar
            ? cn(
              "input-toolbar-btn inline-flex items-center gap-1.5 h-7 rounded-md text-[14px] font-medium transition-colors select-none shrink min-w-0 outline-none focus-visible:ring-2 focus-visible:ring-ring",
              style.textClassName,
            )
            : cn(
              "h-[30px] pl-2.5 pr-2 text-xs font-medium rounded-lg flex items-center gap-1.5 shadow-tinted outline-none select-none shrink-0",
              style.className,
            )}
          style={toolbar ? undefined : ({ '--shadow-color': style.shadowVar } as React.CSSProperties)}
        >
          {optimisticPlan
            ? <PlanIcon className="h-3.5 w-3.5" />
            : <ModeIcon mode={optimisticMode} className="h-3.5 w-3.5" />}
          <span className={toolbar ? undefined : style.textClassName}>{label}</span>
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
          if (!isTouchDevice && sessionId) {
            window.dispatchEvent(new CustomEvent('craft:focus-input', {
              detail: { sessionId },
            }))
          }
        }}
      >
        <div className="flex flex-col gap-1 p-1.5 min-w-[264px]">
          {/* POO-134: the Goal row rides above everything, exactly as it did
              in the mode dropdown's menu; disabled while a Goal runs, and a
              trailing 「结束目标」 row appears while one is live. */}
          {(onGoalModeToggle || goalModeActive || goalRunning) && (
            <>
              <button
                type="button"
                data-testid="plan-mode-chip-goal-row"
                data-tutorial="permission-mode-goal"
                aria-disabled={goalRunning || undefined}
                className={cn(
                  "flex items-center gap-3 w-full px-3 py-3 rounded-lg text-left transition-colors",
                  goalModeActive ? "bg-foreground/5" : "hover:bg-foreground/5",
                  goalRunning && "cursor-not-allowed opacity-60",
                )}
                disabled={goalRunning}
                onClick={() => {
                  onGoalModeToggle?.()
                  setOpen(false)
                }}
              >
                <span className="shrink-0 text-muted-foreground"><Target className="h-5 w-5" /></span>
                <span className="flex-1 min-w-0">
                  <span className="block text-sm font-medium">{t('goal.modeMenuLabel')}</span>
                  <span className="block text-xs text-muted-foreground">{t('goal.modeMenuDescription')}</span>
                </span>
                {goalModeActive && <Check className="h-4 w-4 shrink-0 text-foreground/60" />}
              </button>
              <div className="mx-2 my-0.5 border-t border-border/50" role="separator" />
            </>
          )}

          {/* Plan overlay row (D1/Q1): the toggle with its explanation. */}
          <button
            type="button"
            data-testid="plan-mode-chip-plan-row"
            data-tutorial="permission-mode-plan"
            className={cn(
              "flex items-center gap-3 w-full px-3 py-3 rounded-lg text-left transition-colors",
              optimisticPlan ? "bg-foreground/5" : "hover:bg-foreground/5",
            )}
            onClick={handlePlanToggle}
          >
            <span className={cn("shrink-0", optimisticPlan ? "text-foreground/60" : "text-muted-foreground")}>
              <PlanIcon className="h-5 w-5" />
            </span>
            <span className="flex-1 min-w-0">
              <span className="block text-sm font-medium">{t('mode.planDisplayName')}</span>
              <span className="block text-xs text-muted-foreground">{t('settings.workspace.planModeRowDesc')}</span>
            </span>
            {optimisticPlan && <Check className="h-4 w-4 shrink-0 text-foreground/60" />}
          </button>

          <div className="mx-2 my-0.5 border-t border-border/50" role="separator" />

          {/* The two base modes (D5): 细选档位与说明. */}
          {(['ask', 'allow-all'] as PermissionMode[]).map((mode) => {
            const modeConfig = PERMISSION_MODE_CONFIG[mode]
            const isSelected = !optimisticPlan && mode === optimisticMode
            return (
              <button
                type="button"
                key={mode}
                data-testid={`plan-mode-chip-mode-row-${mode}`}
                data-tutorial={`permission-mode-${mode}`}
                className={cn(
                  "flex items-center gap-3 w-full px-3 py-3 rounded-lg text-left transition-colors",
                  isSelected ? "bg-foreground/5" : "hover:bg-foreground/5",
                )}
                onClick={() => handleModePick(mode)}
              >
                <span className={cn("shrink-0", modeConfig.colorClass.text)}>
                  <ModeIcon mode={mode} className="h-5 w-5" />
                </span>
                <span className="flex-1 min-w-0">
                  <span className="block text-sm font-medium">{t(`mode.${mode === 'ask' ? 'askToEdit' : 'execute'}`)}</span>
                  <span className="block text-xs text-muted-foreground">{t(mode === 'ask' ? 'mode.askFullDesc' : 'mode.executeFullDesc')}</span>
                </span>
                {isSelected && <Check className="h-4 w-4 shrink-0 text-foreground/60" />}
              </button>
            )
          })}

          {/* POO-134: trailing 「结束目标」 — irreversible, so it asks first
              (handleGoalEndClick opens the shared confirm). */}
          {goalRunning && (
            <>
              <div className="mx-2 my-0.5 border-t border-border/50" role="separator" />
              <button
                type="button"
                data-testid="plan-mode-chip-goal-end-row"
                data-tutorial="permission-mode-goal-end"
                className="flex items-center gap-3 w-full px-3 py-3 rounded-lg text-left transition-colors hover:bg-foreground/5"
                onClick={handleGoalEndClick}
              >
                <span className="shrink-0 text-muted-foreground"><Target className="h-5 w-5" /></span>
                <span className="flex-1 min-w-0">
                  <span className="block text-sm font-medium">{t('goal.endMenuLabel')}</span>
                  <span className="block text-xs text-muted-foreground">{t('goal.endMenuDescription')}</span>
                </span>
              </button>
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>

    {/* Journey #5/#7: goal-end confirmation. Cancel/ESC closes without
        sending anything; only the explicit confirm issues goalEnd. */}
    {confirmElement}
    </>
  )
}
