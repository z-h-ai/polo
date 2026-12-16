import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, Check, FileText, X } from 'lucide-react'
import { toast } from 'sonner'
import type {
  ListProjectSkillProposalsResponse,
  ProjectSkillProposal,
} from '@polo-ai/shared/protocol'
import { cn } from '@/lib/utils'
import { useCompensateForStoplight, STOPLIGHT_LEFT_INSET } from '@/context/StoplightContext'
import { Info_Markdown } from '@/components/info'
import {
  decodeBase64Utf8,
  getProjectSkillErrorMessage,
  formatSkillRelativeTime,
  stripSkillFrontmatter,
  type ProjectSkillsScope,
} from './project-skills-utils'

export interface ProjectSkillReviewPanelProps {
  scope: ProjectSkillsScope
  /** 返回技能列表 — back to the detail/list main area. */
  onBack: () => void
  /** Fired after an adopt/reject lands so the caller refreshes list + local state. */
  onDecided?: () => void
  className?: string
}

interface ProposalPreview {
  skillMdBody: string | null
  companionFiles: Array<{ path: string }>
}

/**
 * POO-253 v2 Q2 — the direct-editor's review surface.
 *
 * Lists every pending proposal the viewer may review (pskillListProposals →
 * reviewable). Each card carries the skill hero, who submitted what and when,
 * the required "What changed" note, and the FULL proposal content (SKILL.md
 * rendered + companion file list — deliberately no line-by-line diff).
 * Adopt applies the proposal as a new team version; reject frees the package
 * and leaves the team version untouched.
 */
export function ProjectSkillReviewPanel({
  scope,
  onBack,
  onDecided,
  className,
}: ProjectSkillReviewPanelProps) {
  const { t } = useTranslation()
  // POO-393 review: this overlay mounts OUTSIDE the only StoplightProvider
  // (MainContentPanel's), so the hook always reads `false` and the top bar's
  // traffic-light padding branch below is unreachable — kept as a defensive
  // leftover (POO-268's frameless reading is retired).
  const compensateStoplight = useCompensateForStoplight()

  const [response, setResponse] = useState<ListProjectSkillProposalsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [previews, setPreviews] = useState<Record<string, ProposalPreview>>({})
  const [decidingId, setDecidingId] = useState<string | null>(null)
  const requestSeqRef = useRef(0)

  const loadProposals = useCallback(async () => {
    const seq = ++requestSeqRef.current
    setLoading(true)
    setLoadFailed(false)
    try {
      const res = await window.electronAPI.pskillListProposals(scope)
      if (seq !== requestSeqRef.current) return
      setResponse(res)
    } catch (err) {
      if (seq !== requestSeqRef.current) return
      console.error('[ProjectSkillReviewPanel] Failed to list proposals:', err)
      setLoadFailed(true)
    } finally {
      if (seq === requestSeqRef.current) setLoading(false)
    }
  }, [scope])

  useEffect(() => {
    void loadProposals()
  }, [loadProposals])

  // Fetch the full proposal content per card (SKILL.md preview + file list).
  useEffect(() => {
    const reviewable = response?.reviewable ?? []
    if (reviewable.length === 0) return
    let cancelled = false
    for (const proposal of reviewable) {
      if (previews[proposal.id]) continue
      void window.electronAPI.pskillGetProposalFiles({
        ...scope,
        proposalId: proposal.id,
      })
        .then((res) => {
          if (cancelled) return
          const skillMdEntry = res.files.find((f) => f.path === 'SKILL.md')
          setPreviews((prev) => ({
            ...prev,
            [proposal.id]: {
              skillMdBody: skillMdEntry ? stripSkillFrontmatter(decodeBase64Utf8(skillMdEntry.contentBase64)) : null,
              companionFiles: res.files.filter((f) => f.path !== 'SKILL.md').map((f) => ({ path: f.path })),
            },
          }))
        })
        .catch((err) => {
          if (cancelled) return
          console.error('[ProjectSkillReviewPanel] Failed to load proposal files:', err)
          setPreviews((prev) => ({
            ...prev,
            [proposal.id]: { skillMdBody: null, companionFiles: [] },
          }))
        })
    }
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [response, scope])

  const handleDecide = useCallback(async (proposal: ProjectSkillProposal, decision: 'adopt' | 'reject') => {
    setDecidingId(proposal.id)
    try {
      await window.electronAPI.pskillDecideProposal({
        ...scope,
        proposalId: proposal.id,
        decision,
      })
      if (decision === 'adopt') {
        toast.success(t('projectSkills.reviewAdoptSuccess'))
      } else {
        toast.success(t('projectSkills.reviewRejectSuccess'))
      }
      onDecided?.()
      // Refresh this panel's list; the card disappears once no longer pending.
      void loadProposals()
    } catch (err) {
      console.error('[ProjectSkillReviewPanel] Failed to decide proposal:', err)
      // POO-253 v2 (core-review fix): AdminClient errors carry fixed English
      // text — the toast resolves the wire code through i18n instead (the card
      // stays for a retry).
      // POO-253 v2 (render-review R1-5): in the review surface a
      // pskill_revision_conflict means the SUBMITTED PROPOSAL was based on an
      // older version — the dedicated copy says so (never the local-copy text).
      toast.error(getProjectSkillErrorMessage(err, t, { context: 'review' }))
    } finally {
      setDecidingId(null)
    }
  }, [scope, onDecided, loadProposals, t])

  const reviewable = response?.reviewable ?? []

  return (
    <div
      data-testid="project-skill-review-panel"
      className={cn('flex h-full flex-col min-h-0 bg-background', className)}
    >
      {/* Top bar: 返回技能列表 / 待审核的修改.
          POO-393 U1: the permanent TopBar owns the window drag region now —
          this bar overlays the panel header but is NOT a drag region; the
          back button's titlebar-no-drag opt-out is an inert leftover kept
          harmless. */}
      <div
        className="relative grid shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-2 border-b border-border/50 px-3 py-2"
        style={compensateStoplight ? { paddingLeft: STOPLIGHT_LEFT_INSET } : undefined}
      >
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="project-skill-review-back"
            onClick={onBack}
            className="titlebar-no-drag inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-[12.5px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground transition-colors"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            <span>{t('projectSkills.backToSkillsList')}</span>
          </button>
        </div>
        <span data-testid="project-skill-review-title" className="truncate px-2 text-[13px] font-semibold text-foreground">
          {t('projectSkills.reviewTitle')}
        </span>
        <span />
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className="mx-auto flex max-w-[780px] flex-col gap-4 px-8 pb-7 pt-5">
          {loading && reviewable.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-muted-foreground">…</div>
          ) : loadFailed ? (
            <div
              data-testid="project-skill-review-error"
              className="rounded-[10px] border border-border bg-foreground/[0.03] px-3 py-2.5 text-[12px] text-muted-foreground"
            >
              {t('projectSkills.loadFailed')}
            </div>
          ) : reviewable.length === 0 ? (
            <div
              data-testid="project-skill-review-empty"
              className="py-12 text-center text-[13px] text-muted-foreground"
            >
              {t('projectSkills.reviewEmpty')}
            </div>
          ) : (
            reviewable.map((proposal) => {
              const preview = previews[proposal.id]
              return (
                <section
                  key={proposal.id}
                  data-testid={`project-skill-review-card-${proposal.id}`}
                  className="flex flex-col gap-2.5 rounded-[10px] bg-background px-3.5 py-3 shadow-minimal"
                >
                  {/* Skill hero */}
                  <div className="flex items-center gap-3">
                    <div className="flex size-11 shrink-0 items-center justify-center rounded-[10px] bg-background text-[22px] shadow-minimal">
                      {proposal.skillIcon ? <span>{proposal.skillIcon}</span> : <FileText className="size-4 text-muted-foreground" />}
                    </div>
                    <div className="min-w-0">
                      <h2
                        data-testid={`project-skill-review-card-name-${proposal.id}`}
                        className="m-0 truncate text-[16px] font-semibold text-foreground"
                      >
                        {proposal.skillName}
                      </h2>
                      <div className="truncate font-mono text-[12px] text-muted-foreground">
                        {proposal.slug}
                      </div>
                    </div>
                  </div>

                  {/* Submitted row: avatar-initial + name + relative time */}
                  <div className="flex items-center gap-2 text-[12.5px] text-foreground">
                    <span
                      aria-hidden="true"
                      className="inline-flex size-[22px] shrink-0 items-center justify-center rounded-full bg-accent/10 text-[11px] font-bold text-accent"
                    >
                      {proposal.submittedByName.slice(0, 1).toUpperCase()}
                    </span>
                    <span data-testid={`project-skill-review-card-submitted-${proposal.id}`}>
                      {t('projectSkills.reviewSubmitted', { name: proposal.submittedByName })}
                    </span>
                    <span className="flex-1" />
                    <span className="text-[12px] text-muted-foreground">
                      {formatSkillRelativeTime(proposal.submittedAt)}
                    </span>
                  </div>

                  {/* What changed */}
                  <div>
                    <h3 className="m-0 mb-1 text-[13px] font-semibold text-foreground">
                      {t('projectSkills.reviewWhatChanged')}
                    </h3>
                    <div
                      data-testid={`project-skill-review-card-note-${proposal.id}`}
                      className="rounded-[8px] bg-foreground/[0.03] px-2.5 py-2 text-[12.5px] leading-[1.5] text-foreground/90"
                    >
                      {proposal.note}
                    </div>
                  </div>

                  {/* Full-content preview (no line-by-line diff) */}
                  <div>
                    <div className="mb-1 flex items-center gap-2">
                      <h3 className="m-0 text-[13px] font-semibold text-foreground">
                        {t('projectSkills.reviewPreview')}
                      </h3>
                      <span className="flex-1" />
                      <span className="text-[11px] text-muted-foreground">
                        {t('projectSkills.reviewNoDiffHint')}
                      </span>
                    </div>
                    {preview ? (
                      <div
                        data-testid={`project-skill-review-card-preview-${proposal.id}`}
                        className="rounded-[10px] bg-background px-4 py-3.5 shadow-minimal"
                      >
                        {preview.skillMdBody ? (
                          <Info_Markdown maxHeight={360}>
                            {preview.skillMdBody}
                          </Info_Markdown>
                        ) : (
                          <p className="m-0 text-[12px] text-muted-foreground">
                            {t('projectSkills.reviewPreviewUnavailable')}
                          </p>
                        )}
                        {preview.companionFiles.length > 0 && (
                          <ul
                            data-testid={`project-skill-review-card-files-${proposal.id}`}
                            className="m-0 mt-2 flex list-none flex-wrap gap-2 border-t border-border/40 pt-2 p-0"
                          >
                            {preview.companionFiles.map((file) => (
                              <li
                                key={file.path}
                                className="inline-flex items-center gap-1.5 h-7 rounded-[7px] bg-foreground/[0.03] px-2.5 text-[12px] text-foreground/80"
                              >
                                <FileText className="size-3 text-muted-foreground shrink-0" aria-hidden="true" />
                                <span className="truncate font-mono">{file.path}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    ) : (
                      <div className="rounded-[10px] bg-background px-4 py-3 text-[12px] text-muted-foreground shadow-minimal">
                        …
                      </div>
                    )}
                  </div>

                  {/* Decide actions */}
                  <div className="flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      data-testid={`project-skill-review-reject-${proposal.id}`}
                      disabled={decidingId !== null}
                      onClick={() => void handleDecide(proposal, 'reject')}
                      className="inline-flex items-center gap-1 h-7 px-2.5 rounded-[8px] border border-border/70 bg-background text-[12px] font-medium text-foreground hover:bg-foreground/[0.04] disabled:opacity-40 transition-colors"
                    >
                      <X className="size-3" aria-hidden="true" />
                      {t('projectSkills.reject')}
                    </button>
                    <button
                      type="button"
                      data-testid={`project-skill-review-adopt-${proposal.id}`}
                      disabled={decidingId !== null}
                      onClick={() => void handleDecide(proposal, 'adopt')}
                      className="inline-flex items-center gap-1 h-7 px-2.5 rounded-[8px] bg-accent text-[12px] font-medium text-accent-foreground hover:opacity-90 disabled:opacity-40 transition-opacity"
                    >
                      <Check className="size-3" aria-hidden="true" />
                      {t('projectSkills.adoptAndUpdate')}
                    </button>
                  </div>
                </section>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
