import { useTranslation } from 'react-i18next'
import { ArrowLeft, Sparkles, Upload, Zap } from 'lucide-react'
import { useCompensateForStoplight, STOPLIGHT_LEFT_INSET } from '@/context/StoplightContext'

export interface ProjectSkillsEmptyStateProps {
  /** Prefill a new conversation with the skill-creation prompt. */
  onCreateInChat: () => void
  /** Open the file dialog to import a Skill zip / folder. */
  onImport: () => void
  /**
   * POO-253 v2 (render-review R1-1 follow-up): the empty state keeps the same
   * top-bar「返回对话」exit as the detail/review surfaces — the sidebar rows
   * navigate AWAY from the project tab, this one just closes the skills view.
   */
  onBack?: () => void
  className?: string
}

/**
 * POO-253 v2 — the skills view main-area empty state (no skill selected and
 * the project has none). Dual entry points per the confirmed mock: create in
 * a conversation, or drag / import a Skill zip / folder. With `onBack` the
 * component carries the same top bar as detail/review (返回对话 closes the
 * whole skills view).
 */
export function ProjectSkillsEmptyState({ onCreateInChat, onImport, onBack, className }: ProjectSkillsEmptyStateProps) {
  const { t } = useTranslation()
  // POO-393 review: this overlay mounts OUTSIDE the only StoplightProvider
  // (MainContentPanel's), so the hook always reads `false` and the top bar's
  // traffic-light padding branch below is unreachable — kept as a defensive
  // leftover (POO-268's frameless reading is retired).
  const compensateStoplight = useCompensateForStoplight()

  return (
    <div
      data-testid="project-skills-empty-state"
      // POO-253 v2 (render-review R3-8/N7): h-full so the inner
      // justify-center actually centers inside the overlay height.
      className={`flex h-full min-h-0 flex-1 flex-col ${className ?? ''}`}
    >
      {onBack ? (
        <div
          data-testid="project-skills-empty-topbar"
          // POO-393 U1: the permanent TopBar owns the window drag region now —
          // this bar overlays the panel header but is NOT a drag region; the
          // back button's titlebar-no-drag opt-out is an inert leftover kept
          // harmless.
          className="flex w-full shrink-0 items-center border-b border-border/50 px-3 py-2"
          style={compensateStoplight ? { paddingLeft: STOPLIGHT_LEFT_INSET } : undefined}
        >
          <button
            type="button"
            data-testid="project-skills-empty-back"
            onClick={onBack}
            className="titlebar-no-drag inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-[12.5px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground transition-colors"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            <span>{t('projectSkills.backToChat')}</span>
          </button>
        </div>
      ) : null}
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-8 text-center">
        <span className="inline-flex size-14 items-center justify-center rounded-[14px] bg-background text-muted-foreground shadow-minimal">
          <Zap className="size-6" aria-hidden="true" />
        </span>
        <h3
          data-testid="project-skills-empty-title"
          className="m-0 mt-1 text-[15px] font-semibold text-foreground"
        >
          {t('projectSkills.emptyTitle')}
        </h3>
        <p
          data-testid="project-skills-empty-body"
          className="m-0 max-w-[360px] text-[12.5px] leading-[1.6] text-muted-foreground"
        >
          {t('projectSkills.emptyBody')}
        </p>
        <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            data-testid="project-skills-empty-create-chat"
            onClick={onCreateInChat}
            className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[8px] border border-accent bg-accent text-[12.5px] font-semibold text-accent-foreground shadow-minimal hover:bg-accent/90 transition-[background-color,box-shadow] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <Sparkles className="size-3.5" aria-hidden="true" />
            {t('projectSkills.emptyCreateInChat')}
          </button>
          <button
            type="button"
            data-testid="project-skills-empty-import"
            onClick={onImport}
            className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[8px] border border-border/70 bg-background text-[12.5px] font-medium text-foreground hover:bg-foreground/[0.04] transition-colors"
          >
            <Upload className="size-3.5" aria-hidden="true" />
            {t('projectSkills.emptyImport')}
          </button>
        </div>
      </div>
    </div>
  )
}
