import * as React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  Zap,
} from 'lucide-react'
import { toast } from 'sonner'
import type {
  ProjectSkill,
  ProjectSkillDraftProposedEvent,
} from '@polo-ai/shared/protocol'
import { cn } from '@/lib/utils'
import {
  deriveProjectSkillSlug,
  extractProjectSkillErrorCode,
  formatSkillFileSize,
  type ProjectSkillsScope,
} from './project-skills-utils'

export interface ProjectSkillDraftCardItemProps {
  draft: ProjectSkillDraftProposedEvent
  scope: ProjectSkillsScope
  onDismiss: (draftId: string) => void
  /** Invoked after a draft is saved so the skills list panel & sidebar badge refresh. */
  onSkillSaved?: (skill: ProjectSkill) => void
  /** Invoked when the user clicks "View skill" on a saved draft card. */
  onViewSkill?: (skill: ProjectSkill) => void
  /** Invoked when the user clicks "Continue editing" to dismiss the card and keep chatting. */
  onContinueEditing?: () => void
}

export function ProjectSkillDraftCardItem({
  draft,
  scope,
  onDismiss,
  onSkillSaved,
  onViewSkill,
  onContinueEditing,
}: ProjectSkillDraftCardItemProps) {
  const { t } = useTranslation()

  const [previewExpanded, setPreviewExpanded] = useState(false)
  const [filesExpanded, setFilesExpanded] = useState(false)
  const [editableName, setEditableName] = useState(draft.name)
  const [slugConflict, setSlugConflict] = useState(false)
  const [saving, setSaving] = useState(false)
  const [savedSkill, setSavedSkill] = useState<ProjectSkill | null>(null)

  // POO-331 S6: the SKILL.md preview rides the event as bounded plain text —
  // the package bytes never reach the renderer.
  const skillMdPreview = draft.skillMdPreview

  const handleSave = useCallback(async () => {
    const trimmedName = editableName.trim()
    if (!trimmedName || saving || savedSkill) return

    setSaving(true)
    try {
      const slug = deriveProjectSkillSlug(trimmedName, draft.draftId)
      // Save via pskill:create's draft branch: the card sends ONLY the draft id
      // plus the (possibly edited) display fields — the service re-reads the
      // package from the staged path, compares hashes, and creates with the
      //「对话创建」source. No bytes cross this boundary.
      const res = await window.electronAPI.pskillCreate({
        workspaceId: scope.workspaceId,
        productSpaceId: scope.productSpaceId,
        projectId: scope.projectId,
        draftId: draft.draftId,
        input: {
          slug,
          name: trimmedName,
        },
      })
      setSlugConflict(false)
      setSavedSkill(res.skill)
      toast.success(t('projectSkills.draft.saveSuccess'))
      onSkillSaved?.(res.skill)
    } catch (err) {
      const code = extractProjectSkillErrorCode(err)
      if (code === 'pskill_slug_conflict') {
        setSlugConflict(true)
        toast.error(t('projectSkills.draft.slugConflict'))
      } else if (code === 'pskill_draft_changed') {
        toast.error(t('projectSkills.draft.draftChanged'))
      } else {
        toast.error(t('projectSkills.draft.saveFailed'))
      }
    } finally {
      setSaving(false)
    }
  }, [editableName, saving, savedSkill, draft, scope, t, onSkillSaved])

  const handleContinueEditing = useCallback(() => {
    if (saving) return
    onDismiss(draft.draftId)
    onContinueEditing?.()
  }, [saving, onDismiss, draft.draftId, onContinueEditing])

  const isSaved = savedSkill !== null

  return (
    <div
      data-testid={`project-skill-draft-card-${draft.draftId}`}
      data-draft-card="true"
      className="rounded-xl bg-background/95 p-3.5 shadow-minimal space-y-3"
    >
      {/* Header: icon + name + badge + description */}
      <div className="flex items-start gap-2.5">
        <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.06] text-[18px]">
          {draft.icon ? <span>{draft.icon}</span> : <Zap className="size-4 text-muted-foreground" aria-hidden="true" />}
        </div>

        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-2">
            <h4
              data-testid="project-skill-draft-name"
              className="m-0 truncate text-[14px] font-semibold text-foreground"
            >
              {savedSkill?.name ?? editableName}
            </h4>
            <span
              data-testid="project-skill-draft-badge"
              className={cn(
                'shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium',
                isSaved
                  ? 'bg-success/15 text-success-text'
                  : 'bg-foreground/[0.06] text-muted-foreground',
              )}
            >
              {isSaved ? t('projectSkills.draft.savedBadge') : t('projectSkills.draft.badge')}
            </span>
          </div>

          <p
            data-testid="project-skill-draft-description"
            className="m-0 text-[12px] leading-relaxed text-muted-foreground"
          >
            {draft.description}
          </p>
        </div>
      </div>

      {/* Slug conflict rename prompt */}
      {slugConflict && !isSaved && (
        <div
          data-testid="project-skill-draft-conflict-panel"
          className="rounded-lg border border-destructive/30 bg-destructive/5 p-2.5 space-y-2"
        >
          <div
            data-testid="project-skill-draft-conflict-error"
            className="flex items-center gap-1.5 text-[12px] text-destructive"
          >
            <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{t('projectSkills.draft.slugConflict')}</span>
          </div>
          <label className="block space-y-1">
            <span className="block text-[11px] font-medium text-muted-foreground">
              {t('projectSkills.draft.renameLabel')}
            </span>
            <input
              type="text"
              data-testid="project-skill-draft-name-input"
              value={editableName}
              onChange={(e) => setEditableName(e.target.value)}
              disabled={saving}
              placeholder={t('projectSkills.draft.renamePlaceholder')}
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-[13px] text-foreground outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
            />
          </label>
        </div>
      )}

      {/* Collapsible SKILL.md preview */}
      {skillMdPreview && (
        <div className="rounded-lg border border-border/60 bg-foreground/[0.02]">
          <button
            type="button"
            data-testid="project-skill-draft-preview-toggle"
            aria-expanded={previewExpanded}
            onClick={() => setPreviewExpanded((prev) => !prev)}
            className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-[12px] font-medium text-muted-foreground hover:text-foreground transition-colors"
          >
            {previewExpanded
              ? <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
              : <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />}
            <span>
              {previewExpanded
                ? t('projectSkills.draft.previewHide')
                : t('projectSkills.draft.previewShow')}
            </span>
          </button>
          {previewExpanded && (
            <pre
              data-testid="project-skill-draft-preview-content"
              className="m-0 max-h-[220px] overflow-auto border-t border-border/50 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-foreground/90 whitespace-pre-wrap break-words"
            >
              {skillMdPreview}
            </pre>
          )}
        </div>
      )}

      {/* Package files list — collapsed by default: the card stays a compact
          confirmation surface and the file inventory is one click away. */}
      <div className="rounded-lg border border-border/60 bg-foreground/[0.02]">
        <button
          type="button"
          data-testid="project-skill-draft-files-toggle"
          aria-expanded={filesExpanded}
          onClick={() => setFilesExpanded((prev) => !prev)}
          className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-[12px] font-medium text-muted-foreground hover:text-foreground transition-colors"
        >
          {filesExpanded
            ? <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
            : <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />}
          <span>{t('projectSkills.draft.filesTitle', { count: draft.files.length })}</span>
        </button>
        {filesExpanded && (
          <ul
            data-testid="project-skill-draft-files"
            className="m-0 list-none space-y-1 border-t border-border/50 p-2"
          >
            {draft.files.map((file) => (
              <li
                key={file.path}
                className="flex items-center justify-between gap-2 rounded-md bg-foreground/[0.03] px-2 py-1 text-[11px]"
              >
                <span className="flex items-center gap-1.5 min-w-0">
                  <FileText className="size-3 text-muted-foreground shrink-0" aria-hidden="true" />
                  <span className="truncate font-mono text-foreground">{file.path}</span>
                </span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {formatSkillFileSize(file.sizeBytes)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Footer actions */}
      {isSaved ? (
        <div className="flex items-center justify-between gap-2 pt-1 border-t border-border/50">
          <span
            data-testid="project-skill-draft-saved-status"
            className="inline-flex items-center gap-1 text-[12px] text-success-text"
          >
            <Check className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{t('projectSkills.draft.savedMessage')}</span>
          </span>
          <button
            type="button"
            data-testid="project-skill-draft-view-skill"
            onClick={() => onViewSkill?.(savedSkill)}
            className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md text-[12px] font-medium bg-foreground/[0.08] text-foreground hover:bg-foreground/[0.12] transition-colors"
          >
            <span>{t('projectSkills.draft.viewSkill')}</span>
            <ExternalLink className="size-3" aria-hidden="true" />
          </button>
        </div>
      ) : (
        <div className="flex items-center justify-end gap-2 pt-1 border-t border-border/50">
          <button
            type="button"
            data-testid="project-skill-draft-dismiss"
            disabled={saving}
            onClick={handleContinueEditing}
            className="inline-flex items-center h-7 px-2.5 rounded-md text-[12px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground disabled:opacity-40 transition-colors"
          >
            {t('projectSkills.draft.continueEditing')}
          </button>
          <button
            type="button"
            data-testid="project-skill-draft-save"
            disabled={saving || editableName.trim().length === 0}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1 h-7 px-3 rounded-md text-[12px] font-medium bg-foreground text-background hover:opacity-90 disabled:opacity-40 transition-opacity"
          >
            {saving ? t('projectSkills.draft.saving') : t('projectSkills.draft.save')}
          </button>
        </div>
      )}
    </div>
  )
}

export interface ProjectSkillDraftsController {
  drafts: ProjectSkillDraftProposedEvent[]
  dismissDraft: (draftId: string) => void
}

/**
 * POO-253 ephemeral project-skill draft subscription. Mounts a listener on
 * `pskill:draftProposed` ONLY inside an enterprise project session
 * (`scope !== null`), filters events to the active `sessionId` and project
 * scope, deduplicates by `draftId`, and exposes the draft list + dismissal.
 * The cards themselves are rendered by the chat stream (ChatDisplay) at the
 * chronological position where each draft was proposed — see
 * chat-anchored-cards.ts.
 */
export function useProjectSkillDrafts(
  sessionId: string,
  scope: ProjectSkillsScope | null | undefined,
): ProjectSkillDraftsController {
  const [drafts, setDrafts] = useState<ProjectSkillDraftProposedEvent[]>([])
  const seenDraftIdsRef = useRef<Set<string>>(new Set())

  const workspaceId = scope?.workspaceId ?? null
  const productSpaceId = scope?.productSpaceId ?? null
  const projectId = scope?.projectId ?? null

  // Reset ephemeral drafts when switching sessions or project scope
  useEffect(() => {
    setDrafts([])
    seenDraftIdsRef.current.clear()
  }, [sessionId, workspaceId, productSpaceId, projectId])

  // Subscribe ONLY in enterprise project sessions
  useEffect(() => {
    if (!workspaceId || !productSpaceId || !projectId) return
    if (typeof window.electronAPI?.onProjectSkillDraftProposed !== 'function') return

    const unsubscribe = window.electronAPI.onProjectSkillDraftProposed((draft) => {
      if (!draft || typeof draft.draftId !== 'string') return
      if (draft.sessionId !== sessionId) return
      if (draft.projectId !== projectId) return
      if (draft.productSpaceId !== productSpaceId) return
      if (draft.workspaceId !== workspaceId) return
      if (seenDraftIdsRef.current.has(draft.draftId)) return

      seenDraftIdsRef.current.add(draft.draftId)
      setDrafts((prev) => [...prev, draft])
    })

    return () => {
      unsubscribe?.()
    }
  }, [sessionId, workspaceId, productSpaceId, projectId])

  const dismissDraft = useCallback((draftId: string) => {
    setDrafts((prev) => prev.filter((item) => item.draftId !== draftId))
  }, [])

  return { drafts, dismissDraft }
}
