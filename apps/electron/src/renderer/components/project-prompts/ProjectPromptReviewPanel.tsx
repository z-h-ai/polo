/**
 * POO-305 D7 (CMD-05) — the reviewer's review surface. Lists every pending
 * proposal the viewer may review (`ppromptListProposals`, newest first):
 * prompt name, submitter, suggested name, and the 当前 → 建议 body
 * comparison. POO-324: the description fragment is gone (it is derived from
 * the body). 采纳 / 拒绝 ride `ppromptDecideProposal`; a base that moved
 * under the proposal (409 pprompt_version_conflict) surfaces the re-base
 * message and keeps the entry until refreshed.
 */
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, ArrowRight } from 'lucide-react'
import { toast } from 'sonner'
import type { ProjectPrompt, ProjectPromptProposal } from '@polo-ai/shared/protocol'
import { cn } from '@/lib/utils'
import { formatSkillRelativeTime } from '@/components/project-skills/project-skills-utils'
import { extractPpromptErrorCode, getPpromptErrorMessage, type ProjectPromptsViewScope } from './project-prompts-utils'

export interface ProjectPromptReviewPanelProps {
  scope: ProjectPromptsViewScope
  /** The prompt directory — supplies the CURRENT body for the comparison. */
  prompts: ProjectPrompt[]
  /** 返回列表 / 返回对话 — back out of the review area. */
  onBack: () => void
  /** Fired after an adopt/reject lands so the caller refreshes list + counts. */
  onDecided?: () => void
  resolveMemberName?: (accountId: string) => string | null
  compensateStoplight?: boolean
  className?: string
}

export function ProjectPromptReviewPanel({
  scope,
  prompts,
  onBack,
  onDecided,
  resolveMemberName,
  className,
}: ProjectPromptReviewPanelProps) {
  const { t } = useTranslation()
  const [proposals, setProposals] = useState<ProjectPromptProposal[]>([])
  const [loading, setLoading] = useState(true)
  const [decidingId, setDecidingId] = useState<string | null>(null)
  // P3-11: a 409 pprompt_version_conflict leaves the panel a visible reload
  // entry (the toast alone scrolled away; the base moved under the proposal).
  const [conflictStale, setConflictStale] = useState(false)

  const loadProposals = useCallback(async () => {
    setLoading(true)
    try {
      const res = await window.electronAPI.ppromptListProposals(scope)
      setProposals(res.proposals)
      setConflictStale(false)
    } catch (err) {
      console.error('[ProjectPromptReviewPanel] Failed to list prompt proposals:', err)
      toast.error(getPpromptErrorMessage(err, t))
    } finally {
      setLoading(false)
    }
  }, [scope, t])

  useEffect(() => {
    void loadProposals()
  }, [loadProposals])

  const handleDecide = useCallback(async (proposalId: string, decision: 'adopt' | 'reject') => {
    setDecidingId(proposalId)
    try {
      await window.electronAPI.ppromptDecideProposal({
        ...scope,
        proposalId,
        decision,
      })
      toast.success(t(decision === 'adopt' ? 'projectPrompts.review.adoptedToast' : 'projectPrompts.review.rejectedToast'))
      // P1-2: a DECIDED proposal leaves the review list immediately (the outer
      // counts refresh through onDecided; the next loadProposals reconciles).
      // Without this the row stayed and its buttons stayed tappable.
      setProposals(prev => prev.filter(proposal => proposal.id !== proposalId))
      setConflictStale(false)
      onDecided?.()
    } catch (err) {
      console.error('[ProjectPromptReviewPanel] Failed to decide prompt proposal:', err)
      // 409 pprompt_version_conflict — the base moved. P3-11: the review area
      // reuses the SUBMIT dialog's re-base copy (one conflict, one wording)
      // and keeps a visible 重新加载 entry; other failures keep the mapper.
      if (extractPpromptErrorCode(err) === 'pprompt_version_conflict') {
        setConflictStale(true)
        toast.error(t('projectPrompts.submit.versionConflict'), { duration: 9000 })
      } else {
        toast.error(getPpromptErrorMessage(err, t), { duration: 9000 })
      }
    } finally {
      setDecidingId(null)
    }
  }, [scope, t, onDecided])

  return (
    <div data-testid="project-prompt-review-panel" className={cn('flex h-full flex-col min-h-0 bg-background', className)}>
      <div className="titlebar-drag-region relative grid shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-2 border-b border-border/50 px-3 py-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="project-prompt-review-back"
            onClick={onBack}
            className="titlebar-no-drag inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-[12.5px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground transition-colors"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            <span>{t('projectPrompts.backToList')}</span>
          </button>
        </div>
        <span data-testid="project-prompt-review-title" className="truncate px-2 text-[13px] font-semibold text-foreground">
          {t('projectPrompts.review.title')}
        </span>
        <div />
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className="mx-auto flex max-w-[780px] flex-col gap-3 px-6 py-4">
          {/* P3-11: the version-conflict face — the re-base copy plus a real
              reload entry (the entry stays until the next list load). */}
          {conflictStale && !loading && (
            <div
              data-testid="project-prompt-review-conflict-reload"
              className="flex items-center justify-between gap-2 rounded-[8px] border border-amber-500/30 bg-amber-500/[0.06] px-3 py-2 text-[13px] text-amber-700 dark:text-amber-400"
            >
              <span className="min-w-0 flex-1">{t('projectPrompts.submit.versionConflict')}</span>
              <button
                type="button"
                data-testid="project-prompt-review-reload"
                onClick={() => { void loadProposals(); onDecided?.() }}
                className="shrink-0 rounded-[6px] px-2 py-1 text-[13px] font-medium text-foreground hover:bg-foreground/5"
              >
                {t('projectPrompts.review.reload')}
              </button>
            </div>
          )}
          {loading && (
            <div data-testid="project-prompt-review-loading" className="px-3 py-6 text-[14px] text-muted-foreground">
              {t('projectPrompts.review.loading')}
            </div>
          )}

          {!loading && proposals.length === 0 && (
            <div data-testid="project-prompt-review-empty" className="px-3 py-6 text-[14px] text-muted-foreground">
              {t('projectPrompts.review.empty')}
            </div>
          )}

          {proposals.map((proposal) => {
            const submitter = resolveMemberName?.(proposal.createdByAccountId) ?? t('projectPrompts.creatorFallback')
            return (
              <div
                key={proposal.id}
                data-testid="project-prompt-review-item"
                className="rounded-[10px] border border-border/60 bg-background p-3.5 shadow-minimal space-y-3"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span
                        data-testid="project-prompt-review-item-name"
                        className="min-w-0 truncate text-[14px] font-semibold text-foreground"
                      >
                        {proposal.promptName}
                      </span>
                      <span className="shrink-0 rounded-[6px] bg-amber-500/10 px-2 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-400">
                        {t('projectPrompts.review.pendingBadge')}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate text-[12px] text-muted-foreground">
                      {t('projectPrompts.creator')}: {submitter} · {formatSkillRelativeTime(proposal.createdAt)}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="project-prompt-review-reject"
                      disabled={decidingId !== null}
                      onClick={() => void handleDecide(proposal.id, 'reject')}
                      className="h-7 px-2.5 rounded-[6px] border border-border/70 bg-background text-[12px] font-medium text-muted-foreground hover:bg-foreground/[0.04] disabled:opacity-40"
                    >
                      {t('projectPrompts.review.reject')}
                    </button>
                    <button
                      type="button"
                      data-testid="project-prompt-review-adopt"
                      disabled={decidingId !== null}
                      onClick={() => void handleDecide(proposal.id, 'adopt')}
                      className="h-7 px-2.5 rounded-[6px] border border-border/70 bg-background text-[12px] font-medium text-foreground hover:bg-foreground/[0.04] disabled:opacity-40"
                    >
                      {t('projectPrompts.review.adopt')}
                    </button>
                  </div>
                </div>

                {/* POO-324: suggested name only — the description fragment is
                    gone (it is derived from the body's first line). */}
                <div className="text-[12px] text-muted-foreground">
                  {t('projectPrompts.review.suggestedName')}: <span className="font-medium text-foreground">{proposal.name}</span>
                </div>

                {/* 当前 → 建议 body comparison (the CURRENT body rides the
                    prompt directory; a deleted prompt reads as such) */}
                <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                  <div className="rounded-[8px] border border-border/60 bg-foreground/[0.02] p-2.5">
                    <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                      <span>{t('projectPrompts.review.currentLabel')}</span>
                    </div>
                    <pre className="m-0 max-h-[180px] overflow-auto whitespace-pre-wrap break-words font-mono text-[11.5px] leading-[1.5] text-foreground/80">
                      {prompts.find((prompt) => prompt.id === proposal.promptId)?.body ?? t('projectPrompts.review.currentDeleted')}
                    </pre>
                  </div>
                  <div className="rounded-[8px] border border-border/60 bg-foreground/[0.02] p-2.5">
                    <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                      <ArrowRight className="size-3" aria-hidden="true" />
                      <span>{t('projectPrompts.review.suggestedLabel')}</span>
                    </div>
                    <pre className="m-0 max-h-[180px] overflow-auto whitespace-pre-wrap break-words font-mono text-[11.5px] leading-[1.5] text-foreground">
                      {proposal.body}
                    </pre>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
