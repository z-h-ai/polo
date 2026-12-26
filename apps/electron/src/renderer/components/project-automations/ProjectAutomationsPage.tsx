/**
 * POO-497 PA-UI (W3-a/W7-a) — the 自动任务 navigator list panel: the filter
 * chips (全部/定时任务/触发任务) + the「+」新 建 entry, one two-line card per
 * automation (line 1: name + switch — others' tasks carry a「××创建」grey
 * tag and NO switch; line 2: 什么时候做 · 下次 … · 上次 …), paused tasks
 * dimmed with a grey tag, and the empty face (one sentence + three tappable
 * example chips that prefill the project conversation — PA-CHAT lands the
 * 交办 flow itself; the chips only carry the sentence today).
 *
 * Layout discipline mirrors ProjectPromptsPage: this rides the navigator
 * slot; the detail overlays the content panels through AppShell's
 * contentOverlay.
 */
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Plus, Timer } from 'lucide-react'

import type { ProjectAutomationWithRecords } from '@polo-ai/shared/admin/project-automations-contract'
import { cn } from '@/lib/utils'
import { Switch } from '@/components/ui/switch'
import {
  describeLastResult,
  describeNextRun,
  describePausedReason,
  describeSchedule,
  describeTrigger,
  type ProjectAutomationTriggerNameResolution,
} from './project-automations-format'

export type ProjectAutomationsFilter = 'all' | 'scheduled' | 'triggered'

export interface ProjectAutomationsPageProps {
  automations: ProjectAutomationWithRecords[]
  loading: boolean
  /** The human-language failure line (useProjectAutomations.error). */
  loadFailed: string | null
  onRetry: () => void
  filter: ProjectAutomationsFilter
  onFilterChange: (filter: ProjectAutomationsFilter) => void
  selectedAutomationId?: string | null
  onSelect: (automation: ProjectAutomationWithRecords) => void
  /** Roster display name for the「××创建」tag (null falls back to 成员). */
  resolveMemberName?: (accountId: string) => string | null
  /** POO-527 tri-state: the trigger's display name ({resolved}), a dead
   * labelAdd condition ({unresolved} → the 已失效 copy), or null when the
   * host cannot judge (config still loading → raw-value fallback). */
  resolveTriggerName?: (trigger: ProjectAutomationWithRecords['trigger']) => ProjectAutomationTriggerNameResolution | null
  viewerAccountId?: string | null
  /** List-card switch flip — the HOST owns the update + toasts. */
  onEnabledChange: (automation: ProjectAutomationWithRecords, enabled: boolean) => void
  /** 「+」/ empty-state chips → the project conversation, prefilled. */
  onCreateInChat: (prefill?: string) => void
  /** Injectable clock — tests pin this; production uses the render instant. */
  now?: Date
  className?: string
}

const FILTERS: ReadonlyArray<{ id: ProjectAutomationsFilter; labelKey: string }> = [
  { id: 'all', labelKey: 'projectAutomations.filter.all' },
  { id: 'scheduled', labelKey: 'projectAutomations.kind.scheduled' },
  { id: 'triggered', labelKey: 'projectAutomations.kind.triggered' },
]

const EMPTY_EXAMPLE_KEYS = [
  'projectAutomations.examples.dailyDigest',
  'projectAutomations.examples.weeklyReport',
  'projectAutomations.examples.reviewChecklist',
] as const

export function ProjectAutomationsPage({
  automations,
  loading,
  loadFailed,
  onRetry,
  filter,
  onFilterChange,
  selectedAutomationId,
  onSelect,
  resolveMemberName,
  resolveTriggerName,
  viewerAccountId,
  onEnabledChange,
  onCreateInChat,
  now,
  className,
}: ProjectAutomationsPageProps) {
  const { t } = useTranslation()

  const filtered = useMemo(
    () => (filter === 'all' ? automations : automations.filter((a) => a.kind === filter)),
    [automations, filter],
  )
  const isEmpty = !loadFailed && !loading && automations.length === 0

  const secondLine = (automation: ProjectAutomationWithRecords): string => {
    const parts: string[] = []
    if (automation.kind === 'scheduled' && automation.schedule) {
      parts.push(describeSchedule(automation.schedule, t))
      // POO-504 C4-c: a PAUSED task has no next occurrence (spec — the second
      // line reads 什么时候做 · 上次结果, never a 下次 it will not run).
      if (automation.enabled) {
        parts.push(describeNextRun(automation.schedule, now ?? new Date(), t))
      }
    } else if (automation.trigger) {
      parts.push(describeTrigger(automation.trigger, (trigger) => resolveTriggerName?.(trigger) ?? null, t))
    }
    parts.push(describeLastResult(automation.recentRecords, t))
    return parts.join(' · ')
  }

  return (
    <div className={cn('flex h-full min-h-0 flex-col bg-background', className)} data-testid="project-automations-page">
      {/* Header: 自动任务 title + filter chips + 「+」 — the 「+」 walks the
          conversation guided flow (spec §3: 交办主入口＝对话里说一句), it
          never opens a create form. */}
      <div className="flex shrink-0 items-center gap-1.5 px-3 pt-1 pb-2">
        <div className="flex min-w-0 flex-1 items-center gap-1">
          {FILTERS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              data-testid={`project-automations-filter-${entry.id}`}
              onClick={() => onFilterChange(entry.id)}
              className={cn(
                'rounded-md px-2 py-1 text-[12.5px] transition-colors',
                filter === entry.id
                  ? 'bg-foreground/[0.06] font-medium text-foreground'
                  : 'text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground',
              )}
            >
              {t(entry.labelKey)}
            </button>
          ))}
        </div>
        <button
          type="button"
          data-testid="project-automations-create"
          onClick={() => onCreateInChat()}
          title={t('projectAutomations.createInChat')}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border/70 bg-background text-foreground hover:bg-foreground/[0.04]"
        >
          <Plus className="size-3.5" aria-hidden="true" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-1">
        {loadFailed && automations.length === 0 && (
          <div
            data-testid="project-automations-load-failed"
            className="flex items-center justify-between gap-2 px-3 py-2 text-[14px] text-muted-foreground"
          >
            <span className="min-w-0 flex-1">{loadFailed}</span>
            <button
              type="button"
              data-testid="project-automations-retry"
              onClick={onRetry}
              className="shrink-0 rounded-md px-2 py-1 text-[14px] font-medium text-foreground hover:bg-foreground/5"
            >
              {t('projectAutomations.retry')}
            </button>
          </div>
        )}

        {loading && automations.length === 0 && (
          <div data-testid="project-automations-loading" className="px-3 py-2 text-[14px] text-muted-foreground">
            {t('projectAutomations.loading')}
          </div>
        )}

        {isEmpty && (
          <div data-testid="project-automations-empty" className="flex flex-col items-center gap-3 px-4 py-10 text-center">
            <Timer className="size-6 text-muted-foreground/60" aria-hidden="true" />
            <span className="text-[14px] leading-[1.5] text-foreground">{t('projectAutomations.empty.title')}</span>
            <div className="mt-1 flex w-full flex-col gap-1.5">
              {EMPTY_EXAMPLE_KEYS.map((key) => (
                <button
                  key={key}
                  type="button"
                  data-testid="project-automations-example-chip"
                  onClick={() => onCreateInChat(t(key))}
                  className="w-full rounded-lg border border-border/70 bg-background px-3 py-2 text-left text-[13px] leading-[1.45] text-muted-foreground transition-colors hover:bg-foreground/[0.04] hover:text-foreground"
                >
                  {t(key)}
                </button>
              ))}
            </div>
          </div>
        )}

        {!isEmpty && automations.length > 0 && filtered.length === 0 && (
          <div className="px-3 py-2 text-[14px] text-muted-foreground/60">{t('chat.noResults')}</div>
        )}

        {filtered.map((automation) => {
          const isSelected = automation.id === selectedAutomationId
          const paused = !automation.enabled
          const isOwn = automation.createdByAccountId === viewerAccountId
          const creatorName = resolveMemberName?.(automation.createdByAccountId) ?? t('projectAutomations.creatorFallback')
          return (
            <div
              key={automation.id}
              data-testid="project-automations-row"
              data-selected={isSelected}
              data-paused={paused}
              onClick={() => onSelect(automation)}
              className={cn(
                'group cursor-pointer select-none rounded-md px-3 py-2 outline-none',
                isSelected && 'bg-foreground/5',
                paused && 'opacity-50',
              )}
            >
              {/* Line 1: name + switch (own) / creator tag (others') */}
              <div className="flex items-center gap-2">
                <span
                  data-testid="project-automations-row-name"
                  className="min-w-0 flex-1 truncate text-[14px] font-medium text-foreground"
                >
                  {automation.name}
                </span>
                {paused && automation.pausedReason && (
                  <span
                    data-testid="project-automations-row-paused"
                    className="shrink-0 text-[11px] text-muted-foreground"
                  >
                    {describePausedReason(automation.pausedReason, t)}
                  </span>
                )}
                {isOwn ? (
                  // The flip is the switch's business — the click wrapper
                  // keeps it from also selecting the row (keyboard toggles
                  // ride onCheckedChange the same way).
                  <span onClick={(event) => event.stopPropagation()}>
                    <Switch
                      data-testid="project-automations-row-switch"
                      checked={automation.enabled}
                      onCheckedChange={(next) => onEnabledChange(automation, next)}
                      aria-label={t(automation.enabled ? 'projectAutomations.pause' : 'projectAutomations.resume')}
                    />
                  </span>
                ) : (
                  <span
                    data-testid="project-automations-row-created-by"
                    className="shrink-0 text-[11px] text-muted-foreground"
                  >
                    {t('projectAutomations.createdBy', { name: creatorName })}
                  </span>
                )}
              </div>
              {/* Line 2: 什么时候做 · 下次 … · 上次 … — POO-504 C4-b: the
                  three segments must stay READABLE at a 420px sidebar: the
                  line wraps naturally when it does not fit instead of being
                  clipped by `truncate` (same size/leading/color tokens as
                  before). */}
              <div
                data-testid="project-automations-row-meta"
                className="mt-0.5 text-[12.5px] leading-[1.4] text-foreground/50"
              >
                {secondLine(automation)}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
