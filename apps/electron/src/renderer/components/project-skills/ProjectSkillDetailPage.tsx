import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue } from 'jotai'
import { ArrowLeft, Check, Copy, Download, FileText, History, Pencil, Sparkles, Trash2, Undo2, Zap } from 'lucide-react'
import { toast } from 'sonner'
import type {
  ProjectRole,
  ProjectSkill,
  ProjectSkillEnablement,
  ProjectSkillLocalState,
} from '@polo-ai/shared/protocol'
import { committedSpaceKindAtom } from '@/atoms/tab-browser'
import { cn } from '@/lib/utils'
import { useCompensateForStoplight, STOPLIGHT_LEFT_INSET } from '@/context/StoplightContext'
import { Switch, SwitchThumb, switchThumbClassName } from '@/components/ui/switch'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { EditPopover, getProjectSkillEditConfig } from '@/components/ui/EditPopover'
import { Info_Markdown } from '@/components/info'
import { ProjectSkillSubmitDialog } from './ProjectSkillSubmitDialog'
import {
  canDeleteProjectSkill,
  deriveProjectSkillSlug,
  extractProjectSkillErrorCode,
  formatSkillFileSize,
  formatSkillRelativeTime,
  getProjectSkillErrorMessage,
  getProjectSkillLocalErrorMessage,
  stripSkillFrontmatter,
  type ProjectSkillsScope,
  type SpaceSkillRow,
  type SystemSkillRow,
} from './project-skills-utils'

export interface ProjectSkillDetailPageProps {
  scope: ProjectSkillsScope
  /** The project skill under edit (absent for the read-only space variant). */
  skill?: ProjectSkill | null
  /** Read-only space-skill variant (POO-253 v2 Q4). */
  spaceSkill?: SpaceSkillRow | null
  /** POO-403 U3: read-only bundled system-skill variant (「系统技能」group). */
  systemSkill?: SystemSkillRow | null
  /** Machine-local working-copy state (project variant; null until loaded). */
  localState: ProjectSkillLocalState | null
  enabled: boolean
  viewerAccountId?: string | null
  viewerRole?: ProjectRole | null
  /** Resolve a member account id to a display name (meta grid 创建人). */
  resolveMemberName?: (accountId: string) => string | null
  /**
   * POO-253 v2 (render-review R1-1): true in the compact (<768px) shell — the
   * back button then leads to the SKILLS LIST (which is the navigator itself)
   * instead of closing the whole view.
   */
  isCompact?: boolean
  /** 返回对话 — closes the whole skills view (AppShell owns the path). */
  onBack: () => void
  /** POO-253 v2 (render-review R1-1): compact back-to-list — clears the
   * selection so the navigator list regains the foreground. */
  onBackToList?: () => void
  /** Opens the version-history drawer. */
  onOpenHistory?: () => void
  /** Opens the review main area (creator-side 去审核 shortcut). */
  onOpenReview?: () => void
  /** Discard machine-local changes; the caller refreshes list + local state. */
  onDiscardLocal?: () => Promise<void>
  /** Submit the machine-local copy (publish for direct editors, propose otherwise). */
  onSubmitLocalCopy?: (note?: string) => Promise<void>
  /** The read-only space skill was copied into the project — caller refreshes
   * the list and auto-selects the fresh copy. */
  onCopySpaceSkill?: () => Promise<void>
  /** The mini-editor popover closed — caller refreshes list + local state. */
  onEditPopoverClosed?: () => void
  onSkillDeleted?: (skillId: string) => void
  onEnabledChange?: (enabled: boolean, enablement?: ProjectSkillEnablement) => void
  className?: string
}

export function ProjectSkillDetailPage({
  scope,
  skill,
  spaceSkill,
  systemSkill,
  localState,
  enabled,
  viewerAccountId,
  viewerRole,
  resolveMemberName,
  isCompact = false,
  onBack,
  onBackToList,
  onOpenHistory,
  onOpenReview,
  onDiscardLocal,
  onSubmitLocalCopy,
  onCopySpaceSkill,
  onEditPopoverClosed,
  onSkillDeleted,
  onEnabledChange,
  className,
}: ProjectSkillDetailPageProps) {
  const { t } = useTranslation()
  const { requestConfirm, confirmElement } = useConfirmDialog()
  // POO-393 review: this overlay mounts OUTSIDE the only StoplightProvider
  // (MainContentPanel's), so the hook always reads `false` and the top bar's
  // traffic-light padding branch below is unreachable — kept as a defensive
  // leftover (POO-268's frameless reading is retired).
  const compensateStoplight = useCompensateForStoplight()
  // POO-269 D16 (UI-3): the committed-PERSONAL space reads the personal copy
  // of the local-changes lines —「团队版本」presumes a team. Absent/null kind
  // (un-hydrated window) keeps the enterprise copy, as before.
  const committedSpaceKind = useAtomValue(committedSpaceKindAtom)
  const isPersonalSpace = committedSpaceKind === 'personal'

  const isSpaceVariant = !skill && Boolean(spaceSkill)
  // POO-403 U3: the bundled system skill — same read-only treatment as a
  // space skill, but nothing may be copied out or toggled either.
  const isSystemVariant = !skill && !spaceSkill && Boolean(systemSkill)
  const currentSkill = skill ?? null

  const [currentEnabled, setCurrentEnabled] = useState<boolean>(enabled)
  const [toggling, setToggling] = useState(false)

  // SKILL.md body for the instructions preview (loaded from the machine-local
  // working copy via pskill:getSource; space skills preview the carried body).
  const [sourceDraft, setSourceDraft] = useState('')
  const [sourceLoading, setSourceLoading] = useState(!isSpaceVariant && !isSystemVariant)
  const [sourceError, setSourceError] = useState<string | null>(null)
  const [sourceReloadTick, setSourceReloadTick] = useState(0)

  const [exporting, setExporting] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [copying, setCopying] = useState(false)
  const [submitDialogOpen, setSubmitDialogOpen] = useState(false)
  // POO-253 v2 (render-review R1-7): a FAILED member submit keeps the dialog
  // open (note intact) and surfaces the localized wire error INLINE.
  const [submitError, setSubmitError] = useState<string | null>(null)
  // POO-253 v2 (render-review R1-6): space-skill copy hit a slug conflict —
  // rename and retry with targetSlug instead of a dead-end generic toast.
  const [copyConflictOpen, setCopyConflictOpen] = useState(false)
  const [copyConflictInput, setCopyConflictInput] = useState('')
  const [copyRetrying, setCopyRetrying] = useState(false)

  useEffect(() => {
    setCurrentEnabled(enabled)
  }, [enabled])

  useEffect(() => {
    if (isSpaceVariant || isSystemVariant) {
      setSourceDraft(spaceSkill?.content ?? systemSkill?.content ?? '')
      setSourceLoading(false)
      setSourceError(null)
      return
    }
    if (typeof window.electronAPI?.pskillGetSource !== 'function' || !currentSkill) {
      setSourceLoading(false)
      return
    }
    let cancelled = false
    setSourceLoading(true)
    setSourceError(null)
    void window.electronAPI.pskillGetSource({
      workspaceId: scope.workspaceId,
      productSpaceId: scope.productSpaceId,
      projectId: scope.projectId,
      slug: currentSkill.slug,
    })
      .then((res) => {
        if (cancelled) return
        // POO-268: a missing/odd `content` must degrade to the description
        // fallback, never crash the whole skills surface.
        setSourceDraft(typeof res.content === 'string' ? res.content : '')
        setSourceError(null)
      })
      .catch((err) => {
        if (cancelled) return
        const code = extractProjectSkillErrorCode(err)
        setSourceError(
          code === 'pskill_not_found'
            ? t('projectSkills.detailSourceNotFound')
            : t('projectSkills.detailSourceLoadFailed'),
        )
      })
      .finally(() => {
        if (!cancelled) setSourceLoading(false)
      })
    return () => { cancelled = true }
  }, [
    isSpaceVariant,
    isSystemVariant,
    spaceSkill?.content,
    systemSkill?.content,
    scope.workspaceId,
    scope.productSpaceId,
    scope.projectId,
    currentSkill?.slug,
    currentSkill?.checksum,
    localState?.dirty,
    localState?.baseVersion,
    sourceReloadTick,
    t,
  ])

  const canDelete = currentSkill ? canDeleteProjectSkill(currentSkill, viewerAccountId, viewerRole) : false
  const isDirty = localState?.dirty === true
  const serverAhead = localState?.serverHasNewerVersion === true
  // POO-253 v2 (core-review fix): the local copy could not be evaluated/read
  // (e.g. the package exceeds limits) — dirty cannot be trusted and submit
  // must be unavailable until the copy is readable again.
  const localError = localState?.localError ?? null
  const localErrorCode = localState?.localErrorCode ?? null
  const hasPendingProposal = (currentSkill?.pendingProposalCount ?? 0) > 0
  const canDirectEdit = currentSkill?.canDirectEdit === true
  // POO-253 v2 (render-review R1-1): compact shells back to the skills LIST.
  const backTargetsList = isCompact && typeof onBackToList === 'function'

  const handleToggleEnabled = useCallback(async (nextEnabled: boolean) => {
    setToggling(true)
    try {
      const res = await window.electronAPI.pskillSetEnablement({
        ...scope,
        input: {
          skillRefKind: isSpaceVariant ? 'space' : 'project',
          skillRefId: isSpaceVariant ? spaceSkill!.slug : currentSkill!.id,
          enabled: nextEnabled,
        },
      })
      setCurrentEnabled(nextEnabled)
      onEnabledChange?.(nextEnabled, res?.enablement)
    } catch (err) {
      console.error('[ProjectSkillDetailPage] Failed to toggle enablement:', err)
      toast.error(t('projectSkills.enableFailed'))
    } finally {
      setToggling(false)
    }
  }, [scope, isSpaceVariant, spaceSkill, currentSkill, onEnabledChange, t])

  const handleDiscard = useCallback(async () => {
    if (!onDiscardLocal || !currentSkill) return
    setDiscarding(true)
    try {
      await onDiscardLocal()
      toast.success(t('projectSkills.discardSuccess'))
    } catch (err) {
      console.error('[ProjectSkillDetailPage] Failed to discard local changes:', err)
      toast.error(t('projectSkills.discardFailed'))
    } finally {
      setDiscarding(false)
    }
  }, [onDiscardLocal, currentSkill, t])

  const handleSubmit = useCallback(async (note?: string) => {
    if (!onSubmitLocalCopy || !currentSkill) return
    setSubmitting(true)
    setSubmitError(null)
    try {
      await onSubmitLocalCopy(note)
      // POO-253 v2 (render-review R1-7): only a SUCCESSFUL submit closes the
      // dialog — a failure keeps it open with the note intact.
      setSubmitDialogOpen(false)
    } catch (err) {
      console.error('[ProjectSkillDetailPage] Failed to submit local copy:', err)
      // POO-253 v2 (core-review fix): AdminClient errors carry fixed English
      // text — every code resolves through i18n instead.
      // POO-253 v2 (render-review R1-7): the member path (dialog) shows the
      // failure INLINE; the direct-editor path has no dialog and still toasts.
      const message = getProjectSkillErrorMessage(err, t)
      if (canDirectEdit) {
        toast.error(message)
      } else {
        setSubmitError(message)
      }
    } finally {
      setSubmitting(false)
    }
  }, [onSubmitLocalCopy, currentSkill, canDirectEdit, t])

  const handleSubmitClick = useCallback(() => {
    if (!onSubmitLocalCopy || !currentSkill) return
    if (serverAhead || localError) return
    if (canDirectEdit) {
      // Direct editors publish straight away; the note is optional.
      void handleSubmit()
    } else {
      // Members must describe what changed before the proposal travels.
      setSubmitError(null)
      setSubmitDialogOpen(true)
    }
  }, [onSubmitLocalCopy, currentSkill, serverAhead, localError, canDirectEdit, handleSubmit])

  const runCopySpaceSkill = useCallback(async (targetSlug?: string) => {
    if (!spaceSkill) return
    setCopying(true)
    try {
      // POO-253 v2 Q4: the copy runs through the LOCAL_ONLY channel with the
      // space skill's slug (target slug defaults server-side to the same).
      await window.electronAPI.pskillCopySpaceSkillToProject({
        ...scope,
        spaceSkillSlug: spaceSkill.slug,
        ...(targetSlug ? { targetSlug } : {}),
      })
      toast.success(t('projectSkills.copyToProjectSuccess'))
      setCopyConflictOpen(false)
      setCopyConflictInput('')
      await onCopySpaceSkill?.()
    } catch (err) {
      const code = extractProjectSkillErrorCode(err)
      if (code === 'pskill_slug_conflict') {
        // POO-253 v2 (render-review R1-6): a slug conflict is recoverable —
        // open the rename dialog (same pattern as the import flow) instead of
        // the dead-end generic failure toast.
        console.error('[ProjectSkillDetailPage] Space-skill copy slug conflict:', err)
        setCopyConflictOpen(true)
        setCopyConflictInput('')
        toast.error(t('projectSkills.copyConflictSlugExists'))
      } else {
        console.error('[ProjectSkillDetailPage] Failed to copy space skill:', err)
        toast.error(t('projectSkills.copyToProjectFailed'))
      }
    } finally {
      setCopying(false)
    }
  }, [scope, spaceSkill, onCopySpaceSkill, t])

  const handleRetryCopyWithSlug = useCallback(async () => {
    const trimmed = copyConflictInput.trim()
    if (!trimmed) return
    setCopyRetrying(true)
    try {
      await runCopySpaceSkill(deriveProjectSkillSlug(trimmed))
    } finally {
      setCopyRetrying(false)
    }
  }, [copyConflictInput, runCopySpaceSkill])

  const handleExport = useCallback(async () => {
    if (!currentSkill) return
    setExporting(true)
    try {
      const res = await window.electronAPI.pskillExport({
        ...scope,
        skillId: currentSkill.id,
        suggestedFileName: `${currentSkill.slug}.zip`,
      })
      if (!res.canceled) {
        toast.success(t('projectSkills.exportSuccess'))
      }
    } catch (err) {
      console.error('[ProjectSkillDetailPage] Failed to export skill:', err)
      toast.error(t('projectSkills.exportFailed'))
    } finally {
      setExporting(false)
    }
  }, [scope, currentSkill, t])

  const handleDelete = useCallback(async () => {
    if (!currentSkill || !canDelete) return
    const confirmed = await requestConfirm({
      title: t('projectSkills.deleteConfirmTitle'),
      description: t('projectSkills.deleteConfirmDescription', { name: currentSkill.name }),
      confirmLabel: t('projectSkills.menuDelete'),
    })
    if (!confirmed) return

    setDeleting(true)
    try {
      await window.electronAPI.pskillDelete({
        ...scope,
        skillId: currentSkill.id,
      })
      toast.success(t('projectSkills.deleteSuccess'))
      // POO-253 v2 (render-review R1-3): do NOT close the skills view — the
      // AppShell removes the skill from the list and the selection reduction
      // picks the next skill (or the empty state when none remain).
      onSkillDeleted?.(currentSkill.id)
    } catch (err) {
      const code = extractProjectSkillErrorCode(err)
      if (code === 'pskill_forbidden') {
        toast.error(t('projectSkills.deleteForbidden'))
      } else {
        toast.error(t('projectSkills.deleteFailed'))
      }
    } finally {
      setDeleting(false)
    }
  }, [currentSkill, canDelete, requestConfirm, scope, onSkillDeleted, t])

  const displayName = isSpaceVariant
    ? spaceSkill!.name
    : isSystemVariant ? systemSkill!.name : currentSkill!.name
  const displayIcon = isSpaceVariant
    ? spaceSkill!.icon
    : isSystemVariant ? systemSkill!.icon : currentSkill!.icon
  const creatorName = currentSkill
    ? (resolveMemberName?.(currentSkill.createdByAccountId) ?? t('projectSkills.metaCreatorFallback'))
    : null

  const editPopoverTrigger = (disabled: boolean, testId: 'project-skill-edit-description-btn' | 'project-skill-edit-instructions-btn') => (
    <button
      type="button"
      data-testid={testId}
      disabled={disabled}
      title={t('projectSkills.editWithAi')}
      aria-label={t('projectSkills.editWithAi')}
      className="inline-flex size-6 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 transition-colors"
    >
      <Pencil className="size-3.5" aria-hidden="true" />
    </button>
  )

  return (
    <div
      data-testid="project-skill-detail-page"
      className={cn('flex h-full flex-col min-h-0 bg-background', className)}
    >
      {/* Top bar: 返回对话 (compact: 返回技能列表) / skill name / 历史版本.
          POO-393 U1: the permanent TopBar owns the window drag region now —
          this bar overlays the panel header but is NOT a drag region; the
          buttons' titlebar-no-drag opt-out is an inert leftover kept
          harmless. */}
      <div
        className="relative grid shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-2 border-b border-border/50 px-3 py-2"
        style={compensateStoplight ? { paddingLeft: STOPLIGHT_LEFT_INSET } : undefined}
      >
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="project-skill-detail-back"
            onClick={backTargetsList ? onBackToList : onBack}
            className="titlebar-no-drag inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-[12.5px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground transition-colors"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            <span>{t(backTargetsList ? 'projectSkills.backToSkillsList' : 'projectSkills.backToChat')}</span>
          </button>
        </div>
        <span
          data-testid="project-skill-detail-title"
          className="truncate px-2 text-[13px] font-semibold text-foreground"
        >
          {displayName}
        </span>
        <div className="flex items-center justify-end gap-1.5">
          {!isSpaceVariant && !isSystemVariant && (
            <button
              type="button"
              data-testid="project-skill-detail-history"
              onClick={onOpenHistory}
              className="titlebar-no-drag inline-flex items-center gap-1.5 h-7 px-2.5 rounded-[6px] border border-border/70 bg-background text-[12px] font-medium text-foreground hover:bg-foreground/[0.04] transition-colors"
            >
              <History className="size-3.5" aria-hidden="true" />
              {t('projectSkills.historyVersions')}
            </button>
          )}
        </div>
      </div>

      {/* Scrollable detail body */}
      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className="mx-auto flex max-w-[780px] flex-col gap-4 px-8 pb-7 pt-5">
          {/* Hero: avatar + name (+ dirty tag / space badge) + slug + enable switch */}
          <div className="flex items-start justify-between gap-4">
            <div className="flex min-w-0 items-center gap-3.5">
              <div className="flex size-12 shrink-0 items-center justify-center rounded-[12px] bg-background text-2xl shadow-minimal">
                {displayIcon ? <span>{displayIcon}</span> : <Zap className="size-5 text-muted-foreground" />}
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h2
                    data-testid="project-skill-detail-name"
                    className="m-0 truncate text-[18px] font-bold text-foreground"
                  >
                    {displayName}
                  </h2>
                  {isSpaceVariant ? (
                    <span
                      data-testid="project-skill-space-badge"
                      className="shrink-0 rounded-[6px] bg-foreground/[0.06] px-2 py-0.5 text-[11px] font-semibold text-muted-foreground"
                    >
                      {t('projectSkills.spaceReadonlyBadge')}
                    </span>
                  ) : (isDirty && !localError) ? (
                    <span
                      data-testid="project-skill-local-tag"
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-[6px] bg-amber-500/10 px-2 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-400"
                    >
                      <span className="inline-block size-1.5 rounded-full bg-amber-500" aria-hidden="true" />
                      {t('projectSkills.localChangesTag')}
                    </span>
                  ) : null}
                </div>
                <div
                  data-testid="project-skill-detail-slug"
                  className="mt-0.5 truncate font-mono text-[12px] text-muted-foreground"
                >
                  {isSpaceVariant ? t('projectSkills.fromSpaceSkill') : isSystemVariant ? systemSkill!.slug : currentSkill!.slug}
                </div>
              </div>
            </div>

            {!isSystemVariant && (
              <div className="flex shrink-0 items-center gap-2 pt-1">
                <span className="text-[12px] font-medium text-muted-foreground">
                  {t('projectSkills.enableForMe')}
                </span>
                <Switch
                  data-testid="project-skill-detail-switch"
                  checked={currentEnabled}
                  disabled={toggling}
                  onCheckedChange={(checked) => void handleToggleEnabled(checked)}
                  aria-label={displayName}
                >
                  <SwitchThumb className={switchThumbClassName} />
                </Switch>
              </div>
            )}
          </div>

          {/* POO-253 v2 (core-review fix): the local copy cannot be evaluated —
              a neutral bar replaces the dirty/server-ahead bars and submit is
              unavailable until the copy is readable again.
              POO-253 v2 (render-review R1-4): the copy is LOCALIZED via the
              stable `localErrorCode` (never the raw English evaluator text —
              that survives only as the tooltip), and the bar offers 放弃 so the
              user has a way out of an unreadable copy. */}
          {localError ? (
            <div
              data-testid="project-skill-local-error-bar"
              className="flex items-center gap-2.5 rounded-[10px] border border-border/60 bg-foreground/[0.03] px-3 py-2 text-[12.5px] text-muted-foreground"
            >
              <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1" title={localError}>
                {getProjectSkillLocalErrorMessage(localErrorCode, t, { personalSpace: isPersonalSpace })}
              </span>
              <button
                type="button"
                data-testid="project-skill-local-error-discard"
                disabled={discarding}
                onClick={() => void handleDiscard()}
                className="inline-flex shrink-0 items-center gap-1 h-7 px-2.5 rounded-[8px] border border-border/70 bg-background text-[12px] font-medium text-foreground hover:bg-foreground/[0.04] disabled:opacity-40 transition-colors"
              >
                <Undo2 className="size-3" aria-hidden="true" />
                {t('projectSkills.discardLocal')}
              </button>
            </div>
          ) : (
            <>
              {/* Server-ahead bar: local copy protected while the team moved on */}
              {serverAhead && (isDirty || localState?.pending) && (
                <div
                  data-testid="project-skill-server-ahead-bar"
                  className="flex items-center gap-2.5 rounded-[10px] border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12.5px] text-amber-700 dark:text-amber-300"
                >
                  <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1">{t('projectSkills.serverAheadBar')}</span>
                  <button
                    type="button"
                    data-testid="project-skill-server-ahead-discard"
                    disabled={discarding}
                    onClick={() => void handleDiscard()}
                    className="inline-flex shrink-0 items-center gap-1 h-7 px-2.5 rounded-[8px] border border-border/70 bg-background text-[12px] font-medium text-foreground hover:bg-foreground/[0.04] disabled:opacity-40 transition-colors"
                  >
                    <Undo2 className="size-3" aria-hidden="true" />
                    {t('projectSkills.discardLocal')}
                  </button>
                </div>
              )}

              {/* Dirty bar: machine-local changes, submit travels them to the team */}
              {!serverAhead && isDirty && (
                <div
                  data-testid="project-skill-local-bar"
                  className="flex items-center gap-2.5 rounded-[10px] border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12.5px] text-foreground"
                >
                  <Sparkles className="size-3.5 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">
                    <b className="font-semibold">{t('projectSkills.localChangesBarStrong')}</b>
                    {isPersonalSpace ? t('projectSkills.localChangesBarPersonal') : t('projectSkills.localChangesBar')}
                  </span>
                  <button
                    type="button"
                    data-testid="project-skill-local-discard"
                    disabled={discarding}
                    onClick={() => void handleDiscard()}
                    className="inline-flex shrink-0 items-center gap-1 h-7 px-2.5 rounded-[8px] border border-border/70 bg-background text-[12px] font-medium text-foreground hover:bg-foreground/[0.04] disabled:opacity-40 transition-colors"
                  >
                    <Undo2 className="size-3" aria-hidden="true" />
                    {t('projectSkills.discardLocal')}
                  </button>
                  {/* POO-253 v2 (render-review R1-8): while the member's own
                      proposal is PENDING, another submission is meaningless —
                      the pending bar takes priority and 提交更新 is withheld. */}
                  {!localState?.pending && (
                    <button
                      type="button"
                      data-testid="project-skill-local-submit"
                      disabled={submitting}
                      onClick={handleSubmitClick}
                      className="inline-flex shrink-0 items-center h-7 px-2.5 rounded-[8px] bg-accent text-[12px] font-medium text-accent-foreground hover:opacity-90 disabled:opacity-40 transition-opacity"
                    >
                      {t('projectSkills.submitUpdate')}
                    </button>
                  )}
                </div>
              )}
            </>
          )}

          {/* Pending proposal bar (my submitted changes await review) */}
          {localState?.pending && (
            <div
              data-testid="project-skill-pending-bar"
              className="flex items-center gap-2.5 rounded-[10px] border border-accent/30 bg-accent/10 px-3 py-2 text-[12.5px] text-foreground"
            >
              <Check className="size-3.5 shrink-0 text-accent" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">
                <b className="font-semibold">{t('projectSkills.myProposalPendingBarStrong')}</b>
                {t('projectSkills.myProposalPendingBar')}
              </span>
            </div>
          )}

          {/* Review shortcut bar (direct editor sees pending proposals).
              POO-269 D16 (UI-3): the shortcut needs its destination — without
              `onOpenReview` (the PERSONAL project detail page) the bar does
              not render at all; a personal project has no review flow. */}
          {hasPendingProposal && canDirectEdit && typeof onOpenReview === 'function' && (
            <div
              data-testid="project-skill-review-bar"
              className="flex items-center gap-2.5 rounded-[10px] border border-accent/30 bg-accent/10 px-3 py-2 text-[12.5px] text-foreground"
            >
              <Check className="size-3.5 shrink-0 text-accent" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">
                {t('projectSkills.pendingReviewBar', { count: currentSkill!.pendingProposalCount })}
              </span>
              <button
                type="button"
                data-testid="project-skill-review-bar-goto"
                onClick={onOpenReview}
                className="inline-flex shrink-0 items-center h-7 px-2.5 rounded-[8px] border border-border/70 bg-background text-[12px] font-medium text-foreground hover:bg-foreground/[0.04] transition-colors"
              >
                {t('projectSkills.goToReview')}
              </button>
            </div>
          )}

          {/* Meta grid (project variant) — no source row (POO-253 v2) */}
          {!isSpaceVariant && currentSkill && (
            <div
              data-testid="project-skill-detail-meta"
              className="grid grid-cols-[auto_1fr_auto_1fr] items-baseline gap-x-4 gap-y-2 rounded-[10px] bg-background px-4 py-3 text-[12.5px] shadow-minimal"
            >
              <span className="text-muted-foreground">{t('projectSkills.metaCreatedBy')}</span>
              <span data-testid="project-skill-meta-created-by" className="truncate text-foreground">
                {creatorName}
              </span>
              <span className="text-muted-foreground">{t('projectSkills.metaUpdatedAt')}</span>
              <span data-testid="project-skill-meta-updated-at" className="truncate text-foreground">
                {formatSkillRelativeTime(currentSkill.updatedAt)}
              </span>
              <span className="text-muted-foreground">{t('projectSkills.metaEnablement')}</span>
              <span data-testid="project-skill-meta-enablement" className="truncate text-foreground">
                {currentEnabled
                  ? t('projectSkills.enabledOnlyMe')
                  : t('projectSkills.detailStatusDisabled')}
              </span>
              <span className="text-muted-foreground">{t('projectSkills.metaVersion')}</span>
              <span data-testid="project-skill-meta-version" className="truncate text-foreground">
                {t('projectSkills.versionSummary', {
                  version: currentSkill.version,
                  count: currentSkill.versionCount,
                })}
              </span>
            </div>
          )}

          {/* Space-skill grey bar */}
          {isSpaceVariant && (
            <div
              data-testid="project-skill-space-bar"
              className="flex items-center gap-2.5 rounded-[10px] border border-border/60 bg-foreground/[0.03] px-3 py-2 text-[12.5px] text-muted-foreground"
            >
              <Copy className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{t('projectSkills.spaceReadonlyBar')}</span>
            </div>
          )}

          {/* POO-403 U3: system-skill grey bar — the bundle is read-only here */}
          {isSystemVariant && (
            <div
              data-testid="project-skill-system-bar"
              className="flex items-center gap-2.5 rounded-[10px] border border-border/60 bg-foreground/[0.03] px-3 py-2 text-[12.5px] text-muted-foreground"
            >
              <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{t('projectSkills.systemReadonlyBar')}</span>
            </div>
          )}

          {/* Description section (project variant only; space skill carries its own) */}
          {!isSpaceVariant && currentSkill && (
            <div>
              <div className="mb-1.5 flex items-center gap-2">
                <h3 className="m-0 text-[13px] font-semibold text-foreground">
                  {t('projectSkills.detailDescription')}
                </h3>
                <span className="flex-1" />
                {localState?.path ? (
                  <EditPopover
                    trigger={editPopoverTrigger(false, 'project-skill-edit-description-btn')}
                    onOpenChange={(open) => {
                      // Mini-editor closed — the local copy likely changed.
                      if (!open) onEditPopoverClosed?.()
                    }}
                    {...getProjectSkillEditConfig('metadata', localState.path, scope.projectId)}
                  />
                ) : (
                  editPopoverTrigger(true, 'project-skill-edit-description-btn')
                )}
              </div>
              <div
                data-testid="project-skill-description-text"
                className="rounded-[10px] bg-background px-4 py-3 text-[13px] leading-[1.6] text-foreground/90 shadow-minimal"
              >
                {currentSkill.description}
              </div>
            </div>
          )}

          {/* Instructions (SKILL.md) section */}
          <div>
            <div className="mb-1.5 flex items-center gap-2">
              <h3 className="m-0 text-[13px] font-semibold text-foreground">
                {t('projectSkills.detailInstructions')}
              </h3>
              <span className="flex-1" />
              {!isSpaceVariant && localState?.path && (
                <EditPopover
                  trigger={editPopoverTrigger(false, 'project-skill-edit-instructions-btn')}
                  onOpenChange={(open) => {
                    if (!open) onEditPopoverClosed?.()
                  }}
                  {...getProjectSkillEditConfig('instructions', localState.path, scope.projectId)}
                />
              )}
            </div>
            {sourceLoading ? (
              <div
                data-testid="project-skill-source-loading"
                className="rounded-[10px] bg-background px-4 py-3 text-[12px] text-muted-foreground shadow-minimal"
              >
                {t('projectSkills.detailSourceLoading')}
              </div>
            ) : sourceError ? (
              <div
                data-testid="project-skill-source-error"
                className="flex items-center justify-between gap-2 rounded-[10px] border border-border bg-foreground/[0.03] px-3 py-2.5 text-[12px] text-muted-foreground"
              >
                <span>{sourceError}</span>
                <button
                  type="button"
                  data-testid="project-skill-source-retry"
                  onClick={() => setSourceReloadTick((n) => n + 1)}
                  className="inline-flex shrink-0 items-center gap-1 h-7 px-2.5 rounded-[6px] text-[12px] font-medium bg-foreground/[0.08] text-foreground hover:bg-foreground/[0.12] transition-colors"
                >
                  {t('projectSkills.detailSourceRetry')}
                </button>
              </div>
            ) : (
              <div
                data-testid="project-skill-instructions-preview"
                className="rounded-[10px] bg-background px-4 py-3.5 shadow-minimal"
              >
                <Info_Markdown maxHeight={420}>
                  {isSpaceVariant
                    ? (sourceDraft || spaceSkill!.description)
                    : isSystemVariant
                      ? (sourceDraft || systemSkill!.description)
                      : (stripSkillFrontmatter(sourceDraft) || currentSkill!.description)}
                </Info_Markdown>
              </div>
            )}
          </div>

          {/* Package file chips (project variant) */}
          {!isSpaceVariant && currentSkill && (
            <div>
              <div className="mb-1.5 flex items-center gap-2">
                <h3 className="m-0 text-[13px] font-semibold text-foreground">
                  {t('projectSkills.detailFiles')}
                </h3>
              </div>
              {currentSkill.files.length === 0 ? (
                <p className="m-0 text-[12px] text-muted-foreground">
                  {t('projectSkills.detailNoFiles')}
                </p>
              ) : (
                <ul
                  data-testid="project-skill-files-list"
                  className="m-0 flex list-none flex-wrap gap-2 p-0"
                >
                  {currentSkill.files.map((file) => (
                    <li
                      key={file.path}
                      className="inline-flex items-center gap-1.5 h-7 rounded-[7px] bg-background px-2.5 text-[12px] text-foreground/80 shadow-minimal"
                      title={formatSkillFileSize(file.sizeBytes)}
                    >
                      <FileText className="size-3 text-muted-foreground shrink-0" aria-hidden="true" />
                      <span className="truncate font-mono">{file.path}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* Footer actions — POO-403 U3: the system variant has none (nothing
              to copy out, export or delete). */}
          {!isSystemVariant && (
            <div className="flex items-center gap-2 border-t border-border/50 pt-2.5">
              {isSpaceVariant ? (
                <>
                  <span className="text-[12px] text-muted-foreground">
                    {t('projectSkills.copyToProjectHint')}
                  </span>
                  <span className="flex-1" />
                  <button
                    type="button"
                    data-testid="project-skill-copy-to-project"
                    disabled={copying}
                    onClick={() => void runCopySpaceSkill()}
                    className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[8px] border border-border/70 bg-background text-[12.5px] font-medium text-foreground hover:bg-foreground/[0.04] disabled:opacity-40 transition-colors"
                  >
                    <Copy className="size-3.5" aria-hidden="true" />
                    {t('projectSkills.copyToProjectAndEdit')}
                  </button>
                </>
              ) : (
                <>
                  <span className="flex-1" />
                  <button
                    type="button"
                    data-testid="project-skill-detail-export"
                    disabled={exporting}
                    onClick={() => void handleExport()}
                    className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[8px] border border-border/70 bg-background text-[12.5px] font-medium text-foreground hover:bg-foreground/[0.04] disabled:opacity-40 transition-colors"
                  >
                    <Download className="size-3.5" aria-hidden="true" />
                    {t('projectSkills.menuExport')}
                  </button>
                  <button
                    type="button"
                    data-testid="project-skill-detail-delete"
                    disabled={!canDelete || deleting}
                    title={!canDelete ? t('projectSkills.deleteForbidden') : undefined}
                    onClick={() => void handleDelete()}
                    className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[8px] text-[12.5px] font-medium text-destructive hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-40 transition-colors"
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                    {t('projectSkills.menuDelete')}
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Member submit dialog: the proposal must carry a non-blank change note.
          POO-253 v2 (render-review R1-7): a failed submit keeps it OPEN (note
          preserved) and shows the localized wire error inline. */}
      {!isSpaceVariant && !isSystemVariant && (
        <ProjectSkillSubmitDialog
          open={submitDialogOpen}
          submitting={submitting}
          errorMessage={submitError}
          onCancel={() => {
            setSubmitDialogOpen(false)
            setSubmitError(null)
          }}
          onSubmit={(note) => void handleSubmit(note)}
        />
      )}

      {/* POO-253 v2 (render-review R1-6): space-skill copy slug conflict —
          rename (same pattern as the import flow) and retry with targetSlug.
          POO-253 v2 (render-review R4-3): title and conflict line speak in
          SLUG terms — the retry picks only the target slug; the skill keeps
          its own name. */}
      <Dialog open={copyConflictOpen} onOpenChange={(open) => { if (!open) setCopyConflictOpen(false) }}>
        <DialogContent data-testid="project-skill-copy-conflict-dialog">
          <DialogHeader>
            <DialogTitle>{t('projectSkills.copyConflictTitle')}</DialogTitle>
          </DialogHeader>
          <p
            data-testid="project-skill-copy-conflict-error"
            className="m-0 text-[12px] text-destructive"
          >
            {t('projectSkills.copyConflictSlugExists')}
          </p>
          <input
            type="text"
            data-testid="project-skill-copy-conflict-input"
            value={copyConflictInput}
            onChange={(e) => setCopyConflictInput(e.target.value)}
            disabled={copyRetrying}
            // POO-253 v2 (render-review R3-7/N6): this rename only picks the
            // TARGET SLUG (the copy keeps the space skill's own frontmatter
            // name — the IPC carries no name parameter), so the placeholder
            // must say slug, not 技能名称.
            placeholder={t('projectSkills.copyConflictSlugPlaceholder')}
            className="w-full rounded-[6px] border border-border bg-background px-2.5 py-1.5 text-[13px] text-foreground outline-none focus:ring-1 focus:ring-ring"
          />
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setCopyConflictOpen(false)}
              className="h-8 px-3 rounded-[6px] text-[13px] text-muted-foreground hover:bg-foreground/[0.05]"
            >
              {t('projectSkills.detailCancel')}
            </button>
            <button
              type="button"
              data-testid="project-skill-copy-conflict-confirm"
              disabled={!copyConflictInput.trim() || copyRetrying}
              onClick={() => void handleRetryCopyWithSlug()}
              className="h-8 px-3 rounded-[6px] text-[13px] font-medium bg-foreground text-background disabled:opacity-40"
            >
              {t('projectSkills.detailSave')}
            </button>
          </div>
        </DialogContent>
      </Dialog>

      {confirmElement}
    </div>
  )
}
