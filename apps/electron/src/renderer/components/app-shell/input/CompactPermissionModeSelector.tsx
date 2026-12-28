import * as React from 'react'
import { Check } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  Drawer,
  DrawerTrigger,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerClose,
} from '@/components/ui/drawer'
import { cn } from '@/lib/utils'
import {
  PERMISSION_MODE_CONFIG,
  type PermissionMode,
} from '@polo-ai/shared/agent/modes'
import { ListTodo } from 'lucide-react'

// ============================================================================
// Mode Icon (same SVG pattern as ActiveOptionBadges.PermissionModeIcon)
// ============================================================================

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
    >
      <path d={config.svgPath} />
    </svg>
  )
}

// ============================================================================
// Trigger chip styling per mode (matches desktop PermissionModeDropdown)
// ============================================================================

const MODE_STYLES: Record<'plan' | PermissionMode, { className: string; textClassName: string; shadowVar: string }> = {
  plan: {
    // POO-567 (Q2-B): the plan face is the quiet gray — no green, no dot.
    className: 'bg-foreground/5 text-foreground/60',
    textClassName: 'text-foreground/60',
    shadowVar: 'var(--foreground-rgb)',
  },
  ask: {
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

// ============================================================================
// Component
// ============================================================================

/**
 * POO-179: display-copy keys per mode id. The shared config keeps its English
 * literals (protocol-adjacent, also used as search/fallback values); only what
 * this drawer renders is localized.
 */
const MODE_I18N_KEYS: Record<PermissionMode, { name: string; short: string; fullDesc: string }> = {
  'ask': { name: 'mode.askToEdit', short: 'mode.askToEditShort', fullDesc: 'mode.askFullDesc' },
  'allow-all': { name: 'mode.execute', short: 'mode.executeShort', fullDesc: 'mode.executeFullDesc' },
}

interface CompactPermissionModeSelectorProps {
  permissionMode: PermissionMode
  onPermissionModeChange?: (mode: PermissionMode) => void
  /** POO-565/POO-567: the session plan overlay — the chip's gray 计划 face. */
  planMode?: boolean
  onPlanModeChange?: (value: boolean) => void
}

export function CompactPermissionModeSelector({
  permissionMode,
  onPermissionModeChange,
  planMode = false,
  onPlanModeChange,
}: CompactPermissionModeSelectorProps) {
  const [open, setOpen] = React.useState(false)
  // Optimistic local state — updates immediately, syncs with prop
  const [optimisticMode, setOptimisticMode] = React.useState(permissionMode)
  const [optimisticPlan, setOptimisticPlan] = React.useState(planMode)

  React.useEffect(() => {
    setOptimisticMode(permissionMode)
  }, [permissionMode])
  React.useEffect(() => {
    setOptimisticPlan(planMode === true)
  }, [planMode])

  const handleSelect = React.useCallback((mode: PermissionMode) => {
    setOptimisticMode(mode)
    // Single-chip semantics (PlanModeChip): a base-mode pick closes the
    // overlay — the chip shows ONE state.
    if (optimisticPlan) {
      setOptimisticPlan(false)
      onPlanModeChange?.(false)
    }
    onPermissionModeChange?.(mode)
    setOpen(false)
  }, [onPermissionModeChange, onPlanModeChange, optimisticPlan])

  const handlePlanToggle = React.useCallback(() => {
    setOptimisticPlan(current => !current)
    onPlanModeChange?.(!optimisticPlan)
    setOpen(false)
  }, [onPlanModeChange, optimisticPlan])

  const state = optimisticPlan ? 'plan' as const : optimisticMode
  const config = optimisticPlan ? undefined : PERMISSION_MODE_CONFIG[optimisticMode]
  const style = MODE_STYLES[state]
  const modeKeys = optimisticPlan
    ? undefined
    : MODE_I18N_KEYS[optimisticMode]
  const { t } = useTranslation()

  return (
    <Drawer open={open} onOpenChange={setOpen}>
      <DrawerTrigger asChild>
        <button
          type="button"
          aria-label={`${t('editPopover.label.permissionSettings')}: ${optimisticPlan ? t('mode.planDisplayName') : t(modeKeys!.name, config!.displayName)}`}
          className={cn(
            "h-7 pl-2 pr-2.5 text-xs font-medium rounded-md flex items-center gap-1.5 shadow-tinted outline-none select-none shrink-0",
            style.className,
          )}
          style={{ '--shadow-color': style.shadowVar } as React.CSSProperties}
        >
          {optimisticPlan ? (
            <ListTodo className="h-3.5 w-3.5" />
          ) : (
            <ModeIcon mode={optimisticMode} className="h-3.5 w-3.5" />
          )}
          <span className={style.textClassName}>
            {optimisticPlan ? t('mode.planDisplayName') : t(modeKeys!.short, config!.shortName)}
          </span>
        </button>
      </DrawerTrigger>

      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{t('editPopover.label.permissionSettings')}</DrawerTitle>
        </DrawerHeader>

        <div className="px-4 pb-6 flex flex-col gap-1">
          {/* POO-567 (Q1-A): the plan overlay row leads the drawer — the
              toggle with its explanation, then the two base modes. */}
          <DrawerClose asChild>
            <button
              type="button"
              className={cn(
                "flex items-center gap-3 w-full px-3 py-3 rounded-lg text-left transition-colors",
                optimisticPlan ? "bg-foreground/5" : "hover:bg-foreground/5",
              )}
              onClick={handlePlanToggle}
            >
              <span className={cn("shrink-0", optimisticPlan ? "text-foreground/60" : "text-muted-foreground")}>
                <ListTodo className="h-5 w-5" />
              </span>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium">{t('mode.planDisplayName')}</div>
                <div className="text-xs text-muted-foreground">{t('settings.workspace.planModeRowDesc')}</div>
              </div>
              {optimisticPlan && (
                <Check className="h-4 w-4 shrink-0 text-foreground/60" />
              )}
            </button>
          </DrawerClose>

          <div className="mx-2 my-0.5 border-t border-border/50" role="separator" />

          {(Object.keys(PERMISSION_MODE_CONFIG) as PermissionMode[]).map((mode) => {
            const modeConfig = PERMISSION_MODE_CONFIG[mode]
            const modeKeys = MODE_I18N_KEYS[mode]
            const isSelected = !optimisticPlan && mode === optimisticMode
            return (
              <DrawerClose asChild key={mode}>
                <button
                  type="button"
                  className={cn(
                    "flex items-center gap-3 w-full px-3 py-3 rounded-lg text-left transition-colors",
                    isSelected ? "bg-foreground/5" : "hover:bg-foreground/5",
                  )}
                  onClick={() => handleSelect(mode)}
                >
                  <span className={cn("shrink-0", PERMISSION_MODE_CONFIG[mode].colorClass.text)}>
                    <ModeIcon mode={mode} className="h-5 w-5" />
                  </span>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium">{t(modeKeys.name, modeConfig.displayName)}</div>
                    <div className="text-xs text-muted-foreground">{t(modeKeys.fullDesc, modeConfig.description)}</div>
                  </div>
                  {isSelected && (
                    <Check className="h-4 w-4 shrink-0 text-foreground/60" />
                  )}
                </button>
              </DrawerClose>
            )
          })}
        </div>
      </DrawerContent>
    </Drawer>
  )
}
