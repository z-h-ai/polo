/**
 * POO-305 D5 (CMD-07) — the project prompts page: the navigator list (search
 * + one row per prompt, name first), the detail overlay (name / creator /
 * updated time / read-only body), the create & edit form, and the delete
 * confirmation. Layout discipline mirrors the project skills page (the list
 * rides the navigator slot; the detail overlays the content panels through
 * AppShell's contentOverlay).
 *
 * Editing is a SERVER-BACKED form (name / body — DB rows, no file backing),
 * so unlike the skills page the mini-editor is a dedicated dialog, not the
 * file-backed EditPopover; the field rules come from the generated contract
 * through `collectProjectPromptDraftIssues` (CMD-08) and the server stays
 * authoritative. POO-324: the description is no longer a user field — the
 * write input is built by `buildProjectPromptWriteInput`, which derives it
 * from the body's first non-blank line.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, NotebookPen, Plus, Search } from 'lucide-react'
import { toast } from 'sonner'
import type { ProjectPrompt, CreateProjectPromptInput, UpdateProjectPromptInput } from '@polo-ai/shared/protocol'
import { useCompensateForStoplight, STOPLIGHT_LEFT_INSET } from '@/context/StoplightContext'
import { cn } from '@/lib/utils'
import { filterBySearchQuery } from '@polo-ai/shared/search'
import { usePinyinMatcherRefresh } from '@/hooks/usePinyinMatcherRefresh'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { formatSkillRelativeTime } from '@/components/project-skills/project-skills-utils'
import { buildProjectPromptWriteInput, collectProjectPromptDraftIssues, type ProjectPromptFieldIssue } from '@/lib/project-prompts'
import { PROJECT_PROMPT_COUNT_SOFT_LIMIT } from '@polo-ai/shared/protocol'
import { extractPpromptErrorCode, getPpromptErrorMessage } from './project-prompts-utils'
import { ProjectPromptSubmitDialog } from './ProjectPromptSubmitDialog'

export interface ProjectPromptsScope {
  workspaceId: string
  productSpaceId: string
  projectId: string
}

// ============================================================================
// Shared styles (the skills page's card/row language)
// ============================================================================

const ROW_CLASS = 'flex w-full cursor-pointer select-none items-start gap-2.5 rounded-md px-3 py-2 text-left text-[14px] outline-none'
const FIELD_LABEL_CLASS = 'text-[12.5px] font-medium text-foreground'
const FIELD_INPUT_CLASS = 'w-full resize-none rounded-lg border border-border bg-background px-2.5 py-2 text-[13px] text-foreground outline-none focus:ring-1 focus:ring-ring disabled:opacity-50'

// ============================================================================
// Create / edit dialog
// ============================================================================

export interface ProjectPromptEditorDialogProps {
  open: boolean
  /** Create mode when null; edit mode carries the prompt being edited. */
  editing: ProjectPrompt | null
  /** Names already in the project (uniqueness pre-check); in edit mode the
   * prompt's own current name never collides with itself. */
  existingNames: ReadonlyArray<string>
  /** P3-11: the per-project prompt count already sits at the contract's
   * ceiling — create stays blocked client-side with its own line. */
  countLimitReached?: boolean
  saving: boolean
  /** A FAILED save keeps the dialog open and shows the localized wire error. */
  errorMessage?: string | null
  onCancel: () => void
  onSave: (input: CreateProjectPromptInput) => void
}

/** The create / edit form — 名称 / 指令正文 (POO-324: the description is
 * derived from the body, not asked), gated by the contract's field rules
 * client-side (CMD-08) before the wire ever sees it. P3-14: the name/body
 * reasons render inline (a disabled save alone never said WHY) — gated at
 * the FORM level: the reasons show when the form was TOUCHED, or when the
 * edited prompt's initial values themselves carry issues (a fresh, valid
 * dialog stays silent; the greyed save never fires a click, so there is no
 * attempted-save reveal). */
export function ProjectPromptEditorDialog({
  open,
  editing,
  existingNames,
  countLimitReached = false,
  saving,
  errorMessage,
  onCancel,
  onSave,
}: ProjectPromptEditorDialogProps) {
  const { t } = useTranslation()
  const [name, setName] = useState('')
  const [body, setBody] = useState('')
  const [initialName, setInitialName] = useState('')
  const [initialBody, setInitialBody] = useState('')
  // The reset gate below keys on the last-reset identity; a ref (not state)
  // keeps the gate itself from re-triggering renders.
  const lastResetKeyRef = useRef('')

  // Fresh dialog, fresh fields: the reset fires when the dialog OPENS (or the
  // edited prompt's IDENTITY changes), and NOT on `errorMessage` any more.
  // A failed save keeps the dialog (and the typed fields) open; the old
  // `errorMessage` dependency reset the form on a retry, wiping what the user
  // had typed while the failing request itself carried the new values
  // (POO-324 review). P1-3: the reset keys on the prompt's IDENTITY
  // (id + version), never on the list-object reference — a background
  // directory refresh re-creates the `editing` object and must not wipe what
  // the user is typing.
  useEffect(() => {
    if (!open) {
      // Closed: forget the key so the next open resets again.
      lastResetKeyRef.current = ''
      return
    }
    const resetKey = `${editing?.id ?? 'new'}:${editing?.version ?? ''}`
    if (lastResetKeyRef.current === resetKey) return
    lastResetKeyRef.current = resetKey
    const nextName = editing?.name ?? ''
    const nextBody = editing?.body ?? ''
    setName(nextName)
    setBody(nextBody)
    setInitialName(nextName)
    setInitialBody(nextBody)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- P1-3: identity
    // (id+version) is the reset trigger; the object reference is deliberately
    // not a dependency. `errorMessage` is deliberately not one either — a
    // retried save must not reset the form.
  }, [open, editing?.id, editing?.version])

  const issues = useMemo(
    () => collectProjectPromptDraftIssues({
      name,
      body,
      existingNames,
      ...(editing ? { ignoreExistingName: editing.name } : {}),
    }),
    [name, body, existingNames, editing],
  )
  // The EDITED prompt's own pre-check (edit mode only): when its initial
  // values are already invalid (historical data the old pre-check let
  // through — e.g. a whitespace-only body), the reasons show as soon as the
  // dialog opens instead of hiding behind an untouched form.
  const initialIssues = useMemo(
    () => (editing ? collectProjectPromptDraftIssues({
      name: initialName,
      body: initialBody,
      existingNames,
      ignoreExistingName: editing.name,
    }) : []),
    [editing, initialName, initialBody, existingNames],
  )
  const canSave = issues.length === 0 && !saving && !countLimitReached

  const handleSave = () => {
    if (!canSave) return
    // The wire input carries the TRIMMED name (the contract trims names too);
    // the body travels verbatim and the description is derived from it.
    onSave(buildProjectPromptWriteInput({ name, body }))
  }

  // P3-14 / POO-324 form-level gating: the greyed save button never fires a
  // click while issues exist (a disabled button swallows it), so the reasons'
  // reveal rides TWO conditions — the form was touched (any field changed)
  // or the edited prompt's initial values themselves carry issues. A fresh,
  // valid dialog shows no red lines; a dialog over invalid initial values
  // explains itself right away.
  const touched = name !== initialName || body !== initialBody
  const showIssues = touched || initialIssues.length > 0

  const issueLine = (issue: ProjectPromptFieldIssue) => t(`projectPrompts.issue.${issue}`)

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => { if (!next && !saving) onCancel() }}
    >
      <DialogContent data-testid="project-prompt-editor-dialog">
        <DialogHeader>
          <DialogTitle>
            {editing ? t('projectPrompts.dialogEditTitle') : t('projectPrompts.dialogCreateTitle')}
          </DialogTitle>
        </DialogHeader>
        {errorMessage ? (
          <p
            data-testid="project-prompt-editor-error"
            role="alert"
            className="m-0 text-[12px] text-destructive"
          >
            {errorMessage}
          </p>
        ) : null}
        {/* P3-11: the per-project ceiling (100) has its own line — the wire
            would answer a bare pprompt_validation_error. */}
        {countLimitReached && (
          <p data-testid="project-prompt-editor-count-limit" className="m-0 text-[12px] text-destructive">
            {t('projectPrompts.error.countLimit', { limit: PROJECT_PROMPT_COUNT_SOFT_LIMIT })}
          </p>
        )}
        <div className="space-y-3">
          <div className="space-y-1.5">
            <label htmlFor="project-prompt-name" className={FIELD_LABEL_CLASS}>
              {t('projectPrompts.nameLabel')}
            </label>
            <input
              id="project-prompt-name"
              data-testid="project-prompt-name"
              type="text"
              value={name}
              disabled={saving}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('projectPrompts.namePlaceholder')}
              className={FIELD_INPUT_CLASS}
            />
            {showIssues && issues.some(issue => issue === 'name_blank') && (
              <p data-testid="project-prompt-name-blank" className="m-0 text-[11px] text-destructive">
                {issueLine('name_blank')}
              </p>
            )}
            {showIssues && issues.some(issue => issue === 'name_conflicts_with_existing') && (
              <p data-testid="project-prompt-name-conflict" className="m-0 text-[11px] text-destructive">
                {issueLine('name_conflicts_with_existing')}
              </p>
            )}
            {showIssues && issues.some(issue => issue === 'name_reserved') && (
              <p data-testid="project-prompt-name-reserved" className="m-0 text-[11px] text-destructive">
                {issueLine('name_reserved')}
              </p>
            )}
            {showIssues && (issues.some(issue => issue === 'name_invalid_characters' || issue === 'name_too_long') && !issues.includes('name_blank')) && (
              <p data-testid="project-prompt-name-invalid" className="m-0 text-[11px] text-destructive">
                {issues.includes('name_invalid_characters')
                  ? issueLine('name_invalid_characters')
                  : issueLine('name_too_long')}
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <label htmlFor="project-prompt-body" className={FIELD_LABEL_CLASS}>
              {t('projectPrompts.bodyLabel')}
            </label>
            <textarea
              id="project-prompt-body"
              data-testid="project-prompt-body"
              value={body}
              disabled={saving}
              onChange={(e) => setBody(e.target.value)}
              placeholder={t('projectPrompts.bodyPlaceholder')}
              rows={8}
              className={cn(FIELD_INPUT_CLASS, 'min-h-[160px] resize-y font-mono')}
            />
            {showIssues && issues.some(issue => issue === 'body_blank') && (
              <p data-testid="project-prompt-body-blank" className="m-0 text-[11px] text-destructive">
                {issueLine('body_blank')}
              </p>
            )}
            {showIssues && issues.some(issue => issue === 'body_too_large') && (
              <p data-testid="project-prompt-body-too-large" className="m-0 text-[11px] text-destructive">
                {issueLine('body_too_large')}
              </p>
            )}
          </div>
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            data-testid="project-prompt-editor-cancel"
            disabled={saving}
            onClick={onCancel}
            className="h-8 px-3 rounded-md text-[13px] text-muted-foreground hover:bg-foreground/[0.05] disabled:opacity-40"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            data-testid="project-prompt-editor-save"
            disabled={!canSave}
            onClick={handleSave}
            className="h-8 px-3 rounded-md text-[13px] font-medium bg-accent text-accent-foreground disabled:opacity-40 hover:opacity-90"
          >
            {editing ? t('projectPrompts.save') : t('projectPrompts.create')}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ============================================================================
// Navigator list panel
// ============================================================================

export interface ProjectPromptsPageProps {
  scope: ProjectPromptsScope
  /** The AppShell-owned prompt directory (the shared atom's last good list). */
  prompts: ProjectPrompt[]
  /** D1: the latest load failed — the list keeps the previous data and the
   * page shows the unavailable face with retry. */
  loadFailed: boolean
  onRetry: () => void
  selectedPromptId?: string | null
  resolveMemberName?: (accountId: string) => string | null
  /** Hide the inner heading when the navigator header already shows it. */
  hideTitle?: boolean
  /** D5/D7: reviewers see the 「待审核 (N)」 header entry when N > 0. */
  pendingReviewCount?: number
  onOpenReview?: () => void
  onSelectPrompt: (prompt: ProjectPrompt) => void
  /** 「新建常用提示词」 — opens the editor dialog in create mode. */
  onCreate: () => void
  className?: string
}

export function ProjectPromptsPage({
  prompts,
  loadFailed,
  onRetry,
  selectedPromptId,
  hideTitle = false,
  pendingReviewCount = 0,
  onOpenReview,
  onSelectPrompt,
  onCreate,
  className,
}: ProjectPromptsPageProps) {
  const { t } = useTranslation()
  const [searchQuery, setSearchQuery] = useState('')

  // POO-414 review fix: this page is itself a search surface, so its mount is
  // the「面板打开」trigger — retry the preload if the startup idle prefetch
  // failed, and recompute `filtered` once the pinyin tiers land.
  const pinyinReadyBump = usePinyinMatcherRefresh(true)

  // CMD-11: the page's search box screens by name (verbatim → initials →
  // full pinyin) and description (verbatim) — the SAME matcher as the
  // composer surfaces.
  const filtered = useMemo(() => {
    void pinyinReadyBump // recompute trigger once the lazy module lands
    return filterBySearchQuery(prompts, searchQuery, prompt => ({ name: prompt.name, description: prompt.description }))
  }, [prompts, searchQuery, pinyinReadyBump])

  return (
    <div className={cn('flex h-full min-h-0 flex-col bg-background', className)} data-testid="project-prompts-page">
      <div className="flex shrink-0 items-center gap-2 px-3 pt-1 pb-2">
        {!hideTitle && (
          <span className="truncate text-[13px] font-semibold text-foreground">{t('projectPrompts.title')}</span>
        )}
        <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-border/70 bg-background px-2 py-1">
          <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            data-testid="project-prompts-search"
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t('projectPrompts.search')}
            className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted-foreground/50"
          />
        </div>
        <button
          type="button"
          data-testid="project-prompts-create"
          onClick={onCreate}
          title={t('projectPrompts.create')}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border/70 bg-background text-foreground hover:bg-foreground/[0.04]"
        >
          <Plus className="size-3.5" aria-hidden="true" />
        </button>
      </div>

      {/* D5/D7: the reviewer's 待审核 entry — one row, no second sidebar row
          (two identically named rows would be indistinguishable). */}
      {pendingReviewCount > 0 && onOpenReview && (
        <div className="shrink-0 px-2 pb-1">
          <button
            type="button"
            data-testid="project-prompts-open-review"
            onClick={onOpenReview}
            className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-[13px] font-medium text-info-text hover:bg-info/[0.06]"
          >
            {t('projectPrompts.review.navCount', { count: pendingReviewCount })}
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-1">
        {loadFailed && prompts.length === 0 && (
          <div
            data-testid="project-prompts-load-failed"
            className="flex items-center justify-between gap-2 px-3 py-2 text-[14px] text-muted-foreground"
          >
            <span className="min-w-0 flex-1">{t('projectPrompts.unavailable')}</span>
            <button
              type="button"
              data-testid="project-prompts-retry"
              onClick={onRetry}
              className="shrink-0 rounded-md px-2 py-1 text-[14px] font-medium text-foreground hover:bg-foreground/5"
            >
              {t('projectPrompts.retry')}
            </button>
          </div>
        )}

        {!loadFailed && prompts.length === 0 && (
          // POO-453 复审：列表空态的「新建」与 ProjectPromptsEmptyState 覆层空态
          // 的「新建」曾经同 testid——BUG-048 双入口形态下两块会同时挂载
          // （列表在导航位、覆层在主区），getByTestId 会撞车；列表侧改用
          // `-list-` 命名区分。
          <div data-testid="project-prompts-empty" className="flex flex-col items-center gap-3 px-4 py-8 text-center">
            <span className="text-[14px] leading-[1.5] text-muted-foreground">{t('projectPrompts.empty')}</span>
            <button
              type="button"
              data-testid="project-prompts-list-empty-create"
              onClick={onCreate}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/70 bg-background px-3 text-[13px] font-medium text-foreground hover:bg-foreground/[0.04]"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              {t('projectPrompts.create')}
            </button>
          </div>
        )}

        {!loadFailed && prompts.length > 0 && filtered.length === 0 && (
          <div className="px-3 py-2 text-[14px] text-muted-foreground/60">{t('chat.noResults')}</div>
        )}

        {filtered.map((prompt) => {
          const isSelected = prompt.id === selectedPromptId
          return (
            <button
              key={prompt.id}
              type="button"
              data-testid="project-prompts-row"
              data-name={prompt.name}
              data-selected={isSelected}
              onClick={() => onSelectPrompt(prompt)}
              className={cn(ROW_CLASS, isSelected && 'bg-foreground/5')}
            >
              <span className="mt-0.5 shrink-0">
                <NotebookPen className="size-4 text-muted-foreground" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block min-w-0 truncate font-medium">{prompt.name}</span>
                {prompt.description && (
                  // POO-397 规则 08: NO display utility beside `line-clamp-2`
                  // — the built CSS orders `.block` AFTER `.line-clamp-2`, so
                  // `block` overrode `-webkit-box` and the clamp never fired.
                  <span className="mt-0.5 line-clamp-2 text-[13px] leading-[1.4] text-foreground/50">
                    {prompt.description}
                  </span>
                )}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

// ============================================================================
// Detail overlay
// ============================================================================

export interface ProjectPromptDetailPageProps {
  scope: ProjectPromptsScope
  prompt: ProjectPrompt
  isCompact?: boolean
  resolveMemberName?: (accountId: string) => string | null
  /** P3-14: the whole directory's names — the edit dialog's uniqueness
   * pre-check covers renames onto OTHER prompts too (the collector excludes
   * the prompt's own name). Absent (tests) falls back to the name itself. */
  directoryNames?: ReadonlyArray<string>
  /** Delete runs here; the page reports the outcome to the host. */
  onDeleted: (promptId: string) => void
  /** The host closes the whole view (top-bar 返回对话). */
  onBack: () => void
  /** Compact's 返回列表 — clears the selection only. */
  onBackToList: () => void
  /** Notify the host after a saved edit so the directory refreshes. */
  onSaved?: () => void
  compensateStoplight?: boolean
}

export function ProjectPromptDetailPage({
  scope,
  prompt,
  isCompact = false,
  resolveMemberName,
  directoryNames,
  onDeleted,
  onBack,
  onBackToList,
  onSaved,
  compensateStoplight = false,
}: ProjectPromptDetailPageProps) {
  const { t } = useTranslation()
  const { requestConfirm, confirmElement } = useConfirmDialog()
  const [editorOpen, setEditorOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editorError, setEditorError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  // D7: the non-direct-editor's proposal dialog (fields prefilled; a failed
  // submit keeps it open with the localized wire error inline).
  const [submitOpen, setSubmitOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  // Rules of hooks: the stoplight reader runs unconditionally; the explicit
  // prop (AppShell's first-panel computation) wins when provided — though no
  // call site passes it today. POO-393 review: this detail overlay mounts
  // OUTSIDE the only StoplightProvider (MainContentPanel's), so the hook
  // always reads `false` and the top bar's traffic-light padding branch
  // below is unreachable — kept as a defensive leftover.
  const stoplightHook = useCompensateForStoplight()
  const compensate = compensateStoplight || stoplightHook

  const creatorName = resolveMemberName?.(prompt.createdByAccountId) ?? t('projectPrompts.creatorFallback')
  const existingNames = useMemo(
    () => directoryNames ?? [prompt.name],
    [directoryNames, prompt.name],
  )
  // P3-11: the read-only fence maps to its own line at the call site (the
  // shared error mapper stays in the unlisted utils file).
  const localizedWireError = useCallback((error: unknown) => (
    extractPpromptErrorCode(error) === 'pprompt_read_only'
      ? t('projectPrompts.error.readOnly')
      : getPpromptErrorMessage(error, t)
  ), [t])

  const handleSave = async (input: CreateProjectPromptInput) => {
    setSaving(true)
    setEditorError(null)
    try {
      const payload: UpdateProjectPromptInput = {
        expectedVersion: prompt.version,
        name: input.name,
        description: input.description,
        body: input.body,
      }
      await window.electronAPI.ppromptUpdate({
        ...scope,
        promptId: prompt.id,
        input: payload,
      })
      setEditorOpen(false)
      onSaved?.()
    } catch (error) {
      console.error('[ProjectPromptDetailPage] Failed to update prompt:', error)
      setEditorError(localizedWireError(error))
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    const confirmed = await requestConfirm({
      title: t('projectPrompts.deleteConfirmTitle'),
      description: t('projectPrompts.deleteConfirmBody', { name: prompt.name }),
      confirmLabel: t('projectPrompts.delete'),
    })
    if (!confirmed) return
    setDeleting(true)
    try {
      await window.electronAPI.ppromptDelete({
        ...scope,
        promptId: prompt.id,
      })
      onDeleted(prompt.id)
    } catch (error) {
      console.error('[ProjectPromptDetailPage] Failed to delete prompt:', error)
      toast.error(localizedWireError(error))
    } finally {
      setDeleting(false)
    }
  }

  // D7: submit the full-replacement proposal against the prompt's current
  // version; success closes with the 已提交 toast (the dialog's own hint
  // already explains the review flow).
  const handleSubmitProposal = async (input: { name: string; description: string; body: string }) => {
    setSubmitting(true)
    setSubmitError(null)
    try {
      await window.electronAPI.ppromptSubmitProposal({
        ...scope,
        promptId: prompt.id,
        input: {
          expectedVersion: prompt.version,
          name: input.name,
          description: input.description,
          body: input.body,
        },
      })
      setSubmitOpen(false)
      toast.success(t('projectPrompts.submit.successToast'))
    } catch (error) {
      console.error('[ProjectPromptDetailPage] Failed to submit prompt proposal:', error)
      setSubmitError(getPpromptErrorMessage(error, t))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      data-testid="project-prompt-detail-page"
      className={cn('flex h-full flex-col min-h-0 bg-background')}
    >
      {confirmElement}
      <div
        className="relative grid shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-2 border-b border-border/50 px-3 py-2"
        style={compensate ? { paddingLeft: STOPLIGHT_LEFT_INSET } : undefined}
      >
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="project-prompt-detail-back"
            onClick={isCompact ? onBackToList : onBack}
            className="titlebar-no-drag inline-flex items-center gap-1 h-7 px-2 rounded-md text-[12.5px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground transition-colors"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            <span>{t(isCompact ? 'projectPrompts.backToList' : 'projectPrompts.backToChat')}</span>
          </button>
        </div>
        <span
          data-testid="project-prompt-detail-title"
          className="truncate px-2 text-[13px] font-semibold text-foreground"
        >
          {prompt.name}
        </span>
        <div className="flex items-center justify-end gap-1.5">
          {prompt.canDelete && (
            <button
              type="button"
              data-testid="project-prompt-detail-delete"
              disabled={deleting}
              onClick={() => void handleDelete()}
              className="titlebar-no-drag inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-border/70 bg-background text-[12px] font-medium text-destructive hover:bg-destructive/[0.06] transition-colors disabled:opacity-40"
            >
              {t('projectPrompts.delete')}
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className="mx-auto flex max-w-[780px] flex-col gap-4 px-8 pb-7 pt-5">
          {/* Hero: icon + name + meta line */}
          <div className="flex items-start justify-between gap-4">
            <div className="flex min-w-0 items-center gap-3.5">
              <div className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-background shadow-minimal">
                <NotebookPen className="size-5 text-muted-foreground" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <h2
                  data-testid="project-prompt-detail-name"
                  className="m-0 truncate text-[18px] font-bold text-foreground"
                >
                  {prompt.name}
                </h2>
                <div
                  data-testid="project-prompt-detail-meta"
                  className="mt-0.5 truncate text-[12px] text-muted-foreground"
                >
                  {t('projectPrompts.creator')}: {creatorName} · {t('projectPrompts.updatedAt')}: {formatSkillRelativeTime(prompt.updatedAt)}
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2 pt-1">
              {prompt.canDirectEdit ? (
                <button
                  type="button"
                  data-testid="project-prompt-detail-edit"
                  onClick={() => { setEditorError(null); setEditorOpen(true) }}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border/70 bg-background px-2.5 text-[12px] font-medium text-foreground hover:bg-foreground/[0.04]"
                >
                  {t('projectPrompts.edit')}
                </button>
              ) : (
                // CMD-05: non-direct-editors propose instead of editing in place.
                <button
                  type="button"
                  data-testid="project-prompt-detail-submit-proposal"
                  onClick={() => { setSubmitError(null); setSubmitOpen(true) }}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border/70 bg-background px-2.5 text-[12px] font-medium text-foreground hover:bg-foreground/[0.04]"
                >
                  {t('projectPrompts.submit.open')}
                </button>
              )}
            </div>
          </div>

          {/* POO-324: the standalone description card is gone — the derived
              description still rides the navigator list's second line. */}

          {/* Read-only body */}
          <div className="rounded-xl bg-background p-3 shadow-minimal">
            <div className="text-[12px] font-medium text-muted-foreground">{t('projectPrompts.bodyLabel')}</div>
            <pre
              data-testid="project-prompt-detail-body"
              className="m-0 mt-1 max-h-[420px] overflow-y-auto whitespace-pre-wrap break-words font-mono text-[12.5px] leading-[1.55] text-foreground"
            >
              {prompt.body}
            </pre>
          </div>
        </div>
      </div>

      <ProjectPromptEditorDialog
        open={editorOpen}
        editing={prompt}
        existingNames={existingNames}
        saving={saving}
        errorMessage={editorError}
        onCancel={() => { if (!saving) { setEditorOpen(false); setEditorError(null) } }}
        onSave={(input) => { void handleSave(input) }}
      />

      <ProjectPromptSubmitDialog
        open={submitOpen}
        prompt={prompt}
        submitting={submitting}
        errorMessage={submitError}
        onCancel={() => { if (!submitting) { setSubmitOpen(false); setSubmitError(null) } }}
        onSubmit={(input) => { void handleSubmitProposal(input) }}
      />
    </div>
  )
}
