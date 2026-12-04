import { useTranslation } from 'react-i18next'
import { ArrowLeft, Sparkles, Upload, Zap } from 'lucide-react'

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
          className="flex w-full shrink-0 items-center border-b border-border/50 px-3 py-2"
        >
          <button
            type="button"
            data-testid="project-skills-empty-back"
            onClick={onBack}
            className="inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-[12.5px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground transition-colors"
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
            className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[8px] bg-accent text-[12.5px] font-medium text-accent-foreground hover:opacity-90 transition-opacity"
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
