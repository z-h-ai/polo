import { useTranslation } from 'react-i18next'
import { ArrowLeft, NotebookPen } from 'lucide-react'
import { useCompensateForStoplight, STOPLIGHT_LEFT_INSET } from '@/context/StoplightContext'

export interface ProjectPromptsEmptyStateProps {
  /** Open the editor dialog in create mode（与导航列表的「新建」同一入口）。 */
  onCreate: () => void
  /**
   * POO-453 B3 U7 (BUG-048): the empty state keeps the same top-bar「返回对话」
   * exit as the detail/review surfaces — the sidebar rows navigate AWAY from
   * the project tab, this one just closes the prompts view.
   */
  onBack?: () => void
  className?: string
}

/**
 * POO-453 B3 U7 (BUG-048) — the prompts view main-area empty state (project
 * has no prompts). BUG-048: with the list empty the content overlay used to
 * stay blank while the skills view shows a full empty page — this face
 * mirrors ProjectSkillsEmptyState's visual language (icon tile + copy +
 * primary action + 返回对话 top bar) for the prompts view.
 */
export function ProjectPromptsEmptyState({ onCreate, onBack, className }: ProjectPromptsEmptyStateProps) {
  const { t } = useTranslation()
  // Same overlay context as ProjectSkillsEmptyState: mounted OUTSIDE the
  // StoplightProvider, so this always reads false (defensive leftover).
  const compensateStoplight = useCompensateForStoplight()

  return (
    <div
      data-testid="project-prompts-empty-state"
      className={`flex h-full min-h-0 flex-1 flex-col ${className ?? ''}`}
    >
      {onBack ? (
        <div
          data-testid="project-prompts-empty-topbar"
          className="flex w-full shrink-0 items-center border-b border-border/50 px-3 py-2"
          style={compensateStoplight ? { paddingLeft: STOPLIGHT_LEFT_INSET } : undefined}
        >
          <button
            type="button"
            data-testid="project-prompts-empty-back"
            onClick={onBack}
            className="titlebar-no-drag inline-flex items-center gap-1 h-7 px-2 rounded-md text-[12.5px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground transition-colors"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            <span>{t('projectPrompts.backToChat')}</span>
          </button>
        </div>
      ) : null}
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-8 text-center">
        <span className="inline-flex size-14 items-center justify-center rounded-2xl bg-background text-muted-foreground shadow-minimal">
          <NotebookPen className="size-6" aria-hidden="true" />
        </span>
        <h3
          data-testid="project-prompts-empty-title"
          className="m-0 mt-1 text-[15px] font-semibold text-foreground"
        >
          {t('projectPrompts.emptyTitle')}
        </h3>
        <p
          data-testid="project-prompts-empty-body"
          className="m-0 max-w-[360px] text-[12.5px] leading-[1.6] text-muted-foreground"
        >
          {t('projectPrompts.emptyBody')}
        </p>
        <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            data-testid="project-prompts-empty-create"
            onClick={onCreate}
            className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-accent text-[12.5px] font-semibold text-accent-foreground shadow-minimal hover:bg-accent/90 transition-[background-color,box-shadow] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <NotebookPen className="size-3.5" aria-hidden="true" />
            {t('projectPrompts.emptyCreate')}
          </button>
        </div>
      </div>
    </div>
  )
}
