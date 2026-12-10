/**
 * POO-305 D6 (CMD-06) — the chat prompt draft card. The assistant's
 * `propose_project_prompt` call lands here as an ephemeral
 * `pprompt:draftProposed` event (UI-only: no DB write, no disk write); the
 * user's 保存到项目 runs `ppromptCreate` — only then does anything persist.
 *
 * Same-session discipline: a NEW draft event for the same session REPLACES
 * the previous card (继续对话修改后再保存 — the newest proposal is the one
 * the user acts on). A FAILED save keeps the card (and its content) with the
 * localized failure reason inline.
 */
import * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertCircle, Check, ChevronDown, ChevronRight, ExternalLink, NotebookPen } from 'lucide-react'
import { toast } from 'sonner'
import type { ProjectPrompt, ProjectPromptDraftProposedEvent } from '@polo-ai/shared/protocol'
import { cn } from '@/lib/utils'
import { collectProjectPromptDraftIssues } from '@/lib/project-prompts'
import { getPpromptErrorMessage, type ProjectPromptsViewScope } from './project-prompts-utils'

export interface ProjectPromptDraftCardProps {
  /** Current chat session ID — incoming draft events are filtered to this session. */
  sessionId: string
  /**
   * Non-null only in a committed project session.
   * When null/undefined, no listener is mounted and nothing is rendered.
   */
  scope: ProjectPromptsViewScope | null | undefined
  /** Invoked after a draft is saved so the prompt directory refreshes. */
  onPromptSaved?: (prompt: ProjectPrompt) => void
  /** Invoked when the user clicks "查看常用提示词" on a saved card. */
  onViewPrompt?: (prompt: ProjectPrompt) => void
  /** Invoked when the user clicks 放弃 to dismiss the card and keep chatting. */
  onContinueEditing?: () => void
  className?: string
}

interface DraftCardItemProps {
  draft: ProjectPromptDraftProposedEvent
  scope: ProjectPromptsViewScope
  onDismiss: (draftId: string) => void
  onPromptSaved?: (prompt: ProjectPrompt) => void
  onViewPrompt?: (prompt: ProjectPrompt) => void
  onContinueEditing?: () => void
}

function ProjectPromptDraftCardItem({
  draft,
  scope,
  onDismiss,
  onPromptSaved,
  onViewPrompt,
  onContinueEditing,
}: DraftCardItemProps) {
  const { t } = useTranslation()

  const [editableName, setEditableName] = useState(draft.name)
  const [editableDescription, setEditableDescription] = useState(draft.description)
  const [previewExpanded, setPreviewExpanded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [savedPrompt, setSavedPrompt] = useState<ProjectPrompt | null>(null)

  // CMD-08 pre-check rides the same rule set as the page editor (the server
  // stays authoritative — a failing save shows its wire reason inline).
  const precheckIssues = useMemo(() => (
    savedPrompt ? [] : collectProjectPromptDraftIssues({
      name: editableName,
      description: editableDescription,
      body: draft.body,
    })
  ), [editableName, editableDescription, draft.body, savedPrompt])

  const handleSave = useCallback(async () => {
    if (saving || savedPrompt) return
    setSaving(true)
    setSaveError(null)
    try {
      const res = await window.electronAPI.ppromptCreate({
        workspaceId: scope.workspaceId,
        productSpaceId: scope.productSpaceId,
        projectId: scope.projectId,
        input: {
          name: editableName.trim(),
          description: editableDescription.trim(),
          body: draft.body,
        },
      })
      setSavedPrompt(res.prompt)
      toast.success(t('projectPrompts.draft.saveSuccess'))
      onPromptSaved?.(res.prompt)
    } catch (err) {
      console.error('[ProjectPromptDraftCard] Failed to save prompt draft:', err)
      // CMD-06: a failed save shows the reason ON THE CARD — the draft is not lost.
      setSaveError(getPpromptErrorMessage(err, t))
    } finally {
      setSaving(false)
    }
  }, [saving, savedPrompt, scope, editableName, editableDescription, draft.body, t, onPromptSaved])

  const handleContinueEditing = useCallback(() => {
    if (saving) return
    onDismiss(draft.draftId)
    onContinueEditing?.()
  }, [saving, onDismiss, draft.draftId, onContinueEditing])

  const isSaved = savedPrompt !== null
  // P3-14: the name line shows the ACTUAL validation result (too long /
  // invalid characters / reserved / conflicts), not a hardcoded
  // invalid-characters copy; a blank name stays silent (the input is empty).
  const nameIssue = precheckIssues.find(issue =>
    issue === 'name_too_long'
    || issue === 'name_invalid_characters'
    || issue === 'name_reserved'
    || issue === 'name_conflicts_with_existing'
  )

  return (
    <div
      data-testid={`project-prompt-draft-card-${draft.draftId}`}
      data-draft-card="true"
      className="rounded-[10px] border border-border bg-background/95 p-3.5 shadow-minimal space-y-3"
    >
      {/* Header: icon + name + badge + description */}
      <div className="flex items-start gap-2.5">
        <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-[8px] bg-foreground/[0.06]">
          <NotebookPen className="size-4 text-muted-foreground" aria-hidden="true" />
        </div>

        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-2">
            <h4
              data-testid="project-prompt-draft-name"
              className="m-0 truncate text-[14px] font-semibold text-foreground"
            >
              {savedPrompt?.name ?? editableName}
            </h4>
            <span
              data-testid="project-prompt-draft-badge"
              className={cn(
                'shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium',
                isSaved
                  ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                  : 'bg-foreground/[0.06] text-muted-foreground',
              )}
            >
              {isSaved ? t('projectPrompts.draft.savedBadge') : t('projectPrompts.draft.badge')}
            </span>
          </div>

          {!isSaved ? (
            <input
              type="text"
              data-testid="project-prompt-draft-description"
              value={editableDescription}
              onChange={(e) => setEditableDescription(e.target.value)}
              disabled={saving}
              placeholder={t('projectPrompts.descriptionPlaceholder')}
              className="w-full rounded-[6px] border border-transparent bg-transparent px-0 py-0 text-[12px] leading-relaxed text-muted-foreground outline-none hover:border-border focus:border-border focus:text-foreground disabled:opacity-50"
            />
          ) : (
            <p
              data-testid="project-prompt-draft-description"
              className="m-0 text-[12px] leading-relaxed text-muted-foreground"
            >
              {savedPrompt.description}
            </p>
          )}
        </div>
      </div>

      {/* Pre-check name issue (CMD-08) — shown before any wire round-trip */}
      {!isSaved && nameIssue && editableName.trim().length > 0 && (
        <div
          data-testid="project-prompt-draft-name-issue"
          className="flex items-center gap-1.5 text-[12px] text-destructive"
        >
          <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{t(`projectPrompts.issue.${nameIssue}`)}</span>
        </div>
      )}

      {/* Failed save: the localized wire reason, draft intact (CMD-06) */}
      {saveError && !isSaved && (
        <div
          data-testid="project-prompt-draft-save-error"
          className="flex items-center gap-1.5 text-[12px] text-destructive"
        >
          <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{saveError}</span>
        </div>
      )}

      {/* Collapsible body preview */}
      <div className="rounded-[8px] border border-border/60 bg-foreground/[0.02]">
        <button
          type="button"
          data-testid="project-prompt-draft-preview-toggle"
          aria-expanded={previewExpanded}
          onClick={() => setPreviewExpanded((prev) => !prev)}
          className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-[12px] font-medium text-muted-foreground hover:text-foreground transition-colors"
        >
          {previewExpanded
            ? <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
            : <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />}
          <span>{t('projectPrompts.draft.bodyPreview')}</span>
        </button>
        {previewExpanded && (
          <pre
            data-testid="project-prompt-draft-preview-content"
            className="m-0 max-h-[220px] overflow-auto border-t border-border/50 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-foreground/90 whitespace-pre-wrap break-words"
          >
            {draft.body}
          </pre>
        )}
      </div>

      {/* Footer actions */}
      {isSaved ? (
        <div className="flex items-center justify-between gap-2 pt-1 border-t border-border/50">
          <span
            data-testid="project-prompt-draft-saved-status"
            className="inline-flex items-center gap-1 text-[12px] text-emerald-600 dark:text-emerald-400"
          >
            <Check className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{t('projectPrompts.draft.savedMessage')}</span>
          </span>
          <button
            type="button"
            data-testid="project-prompt-draft-view-prompt"
            onClick={() => onViewPrompt?.(savedPrompt!)}
            className="inline-flex items-center gap-1 h-7 px-2.5 rounded-[6px] text-[12px] font-medium bg-foreground/[0.08] text-foreground hover:bg-foreground/[0.12] transition-colors"
          >
            <span>{t('projectPrompts.draft.viewPrompt')}</span>
            <ExternalLink className="size-3" aria-hidden="true" />
          </button>
        </div>
      ) : (
        <div className="flex items-center justify-end gap-2 pt-1 border-t border-border/50">
          <button
            type="button"
            data-testid="project-prompt-draft-dismiss"
            disabled={saving}
            onClick={handleContinueEditing}
            className="inline-flex items-center h-7 px-2.5 rounded-[6px] text-[12px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground disabled:opacity-40 transition-colors"
          >
            {t('projectPrompts.draft.dismiss')}
          </button>
          <button
            type="button"
            data-testid="project-prompt-draft-save"
            disabled={saving || editableName.trim().length === 0 || precheckIssues.length > 0}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1 h-7 px-3 rounded-[6px] text-[12px] font-medium bg-foreground text-background hover:opacity-90 disabled:opacity-40 transition-opacity"
          >
            {saving ? t('projectPrompts.draft.saving') : t('projectPrompts.draft.save')}
          </button>
        </div>
      )}
    </div>
  )
}

/**
 * POO-305 chat prompt draft card host. Mounts an ephemeral listener on
 * `pprompt:draftProposed` ONLY inside a committed project session
 * (`scope !== null`), filters events to the active session + project scope,
 * and REPLACES the held draft on each new event (the newest proposal wins —
 * 继续对话修改后再保存).
 */
export function ProjectPromptDraftCard({
  sessionId,
  scope,
  onPromptSaved,
  onViewPrompt,
  onContinueEditing,
  className,
}: ProjectPromptDraftCardProps) {
  const [draft, setDraft] = useState<ProjectPromptDraftProposedEvent | null>(null)
  const seenDraftIdsRef = useRef<Set<string>>(new Set())

  const workspaceId = scope?.workspaceId ?? null
  const productSpaceId = scope?.productSpaceId ?? null
  const projectId = scope?.projectId ?? null

  // Reset the ephemeral draft when switching sessions or project scope.
  useEffect(() => {
    setDraft(null)
    seenDraftIdsRef.current.clear()
  }, [sessionId, workspaceId, productSpaceId, projectId])

  // Subscribe ONLY in committed project sessions.
  useEffect(() => {
    if (!workspaceId || !productSpaceId || !projectId) return
    if (typeof window.electronAPI?.onProjectPromptDraftProposed !== 'function') return

    const unsubscribe = window.electronAPI.onProjectPromptDraftProposed((incoming) => {
      if (!incoming || typeof incoming.draftId !== 'string') return
      if (incoming.sessionId !== sessionId) return
      if (incoming.projectId !== projectId) return
      if (incoming.productSpaceId !== productSpaceId) return
      if (incoming.workspaceId !== workspaceId) return
      if (seenDraftIdsRef.current.has(incoming.draftId)) return
      seenDraftIdsRef.current.add(incoming.draftId)
      // D6: a newer draft for the same session REPLACES the older card.
      setDraft(incoming)
    })

    return () => {
      unsubscribe?.()
    }
  }, [sessionId, workspaceId, productSpaceId, projectId])

  const handleDismiss = useCallback(() => {
    setDraft(null)
  }, [])

  if (!scope || !draft) return null

  return (
    <div
      data-testid="project-prompt-draft-list"
      className={cn('space-y-2.5 pt-2', className)}
    >
      <ProjectPromptDraftCardItem
        key={draft.draftId}
        draft={draft}
        scope={scope}
        onDismiss={handleDismiss}
        onPromptSaved={onPromptSaved}
        onViewPrompt={onViewPrompt}
        onContinueEditing={onContinueEditing}
      />
    </div>
  )
}
