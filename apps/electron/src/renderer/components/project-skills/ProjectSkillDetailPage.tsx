import * as React from 'react'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, Check, Download, FileText, Pencil, RefreshCw, Trash2, X, Zap } from 'lucide-react'
import { toast } from 'sonner'
import type { ProjectRole, ProjectSkill, ProjectSkillEnablement, ProjectSkillProjectedFile } from '@polo-ai/shared/protocol'
import { cn } from '@/lib/utils'
import { Switch, SwitchThumb, switchThumbClassName } from '@/components/ui/switch'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import {
  Info_Page,
  Info_Section,
  Info_Table,
  Info_Markdown,
} from '@/components/info'
import {
  canDeleteProjectSkill,
  extractProjectSkillErrorCode,
  formatSkillFileSize,
  stripSkillFrontmatter,
  type ProjectSkillsScope,
} from './project-skills-utils'

export interface ProjectSkillDetailPageProps {
  scope: ProjectSkillsScope
  skill: ProjectSkill
  enabled: boolean
  viewerAccountId: string | null | undefined
  viewerRole: ProjectRole | null | undefined
  /** Optional initial SKILL.md source text. */
  initialSource?: string
  /** Open directly in 'preview' or 'source' tab. */
  initialTab?: 'preview' | 'source'
  onBack: () => void
  onSkillUpdated?: (skill: ProjectSkill) => void
  onSkillDeleted?: (skillId: string) => void
  onEnabledChange?: (enabled: boolean, enablement?: ProjectSkillEnablement) => void
  className?: string
}

export function ProjectSkillDetailPage({
  scope,
  skill,
  enabled,
  viewerAccountId,
  viewerRole,
  initialSource,
  initialTab = 'preview',
  onBack,
  onSkillUpdated,
  onSkillDeleted,
  onEnabledChange,
  className,
}: ProjectSkillDetailPageProps) {
  const { t } = useTranslation()
  const { requestConfirm, confirmElement } = useConfirmDialog()

  const [currentSkill, setCurrentSkill] = useState<ProjectSkill>(skill)
  const [currentEnabled, setCurrentEnabled] = useState<boolean>(enabled)
  const [toggling, setToggling] = useState(false)

  // Inline description edit (all members can edit)
  const [editingDescription, setEditingDescription] = useState(false)
  const [descriptionDraft, setDescriptionDraft] = useState(skill.description)
  const [savingDescription, setSavingDescription] = useState(false)

  // Instructions preview <-> source edit tabs (loaded from local projection via pskill:getSource)
  const [activeTab, setActiveTab] = useState<'preview' | 'source'>(initialTab)
  const [sourceDraft, setSourceDraft] = useState(initialSource ?? '')
  const [sourceLoading, setSourceLoading] = useState(initialSource === undefined)
  const [sourceError, setSourceError] = useState<string | null>(null)
  const [sourceReloadTick, setSourceReloadTick] = useState(0)
  const [projectedFiles, setProjectedFiles] = useState<ProjectSkillProjectedFile[] | null>(null)
  const [filesLoading, setFilesLoading] = useState(false)
  const [savingSource, setSavingSource] = useState(false)

  const [exporting, setExporting] = useState(false)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    setCurrentSkill(skill)
    setDescriptionDraft(skill.description)
  }, [skill])

  useEffect(() => {
    setCurrentEnabled(enabled)
  }, [enabled])

  useEffect(() => {
    setActiveTab(initialTab)
  }, [initialTab])

  useEffect(() => {
    if (initialSource !== undefined && sourceReloadTick === 0) {
      setSourceDraft(initialSource)
      setSourceLoading(false)
      setSourceError(null)
      return
    }
    if (typeof window.electronAPI?.pskillGetSource !== 'function') {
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
      slug: skill.slug,
    })
      .then((res) => {
        if (cancelled) return
        setSourceDraft(res.content)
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
    scope.workspaceId,
    scope.productSpaceId,
    scope.projectId,
    skill.slug,
    initialSource,
    sourceReloadTick,
    t,
  ])

  useEffect(() => {
    if (typeof window.electronAPI?.pskillGetFiles !== 'function') {
      setProjectedFiles(null)
      setFilesLoading(false)
      return
    }
    let cancelled = false
    setFilesLoading(true)
    void window.electronAPI.pskillGetFiles({
      workspaceId: scope.workspaceId,
      productSpaceId: scope.productSpaceId,
      projectId: scope.projectId,
      slug: currentSkill.slug,
    })
      .then((res) => {
        if (cancelled) return
        setProjectedFiles(res.files)
      })
      .catch(() => {
        if (cancelled) return
        setProjectedFiles([])
      })
      .finally(() => {
        if (!cancelled) setFilesLoading(false)
      })
    return () => { cancelled = true }
  }, [
    scope.workspaceId,
    scope.productSpaceId,
    scope.projectId,
    currentSkill.slug,
    currentSkill.checksum,
    sourceReloadTick,
  ])

  const filesIncomplete = !filesLoading && (
    projectedFiles === null
    || projectedFiles.length === 0
    || currentSkill.files.some((manifestFile) => !projectedFiles.some((f) => f.path === manifestFile.path))
  )

  const handleRetryLoadSource = useCallback(() => {
    setSourceReloadTick((n) => n + 1)
  }, [])

  const canDelete = canDeleteProjectSkill(currentSkill, viewerAccountId, viewerRole)

  const handleToggleEnabled = useCallback(async (nextEnabled: boolean) => {
    setToggling(true)
    try {
      const res = await window.electronAPI.pskillSetEnablement({
        ...scope,
        input: {
          skillRefKind: 'project',
          skillRefId: currentSkill.id,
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
  }, [scope, currentSkill.id, onEnabledChange, t])

  const handleSaveDescription = useCallback(async () => {
    const trimmed = descriptionDraft.trim()
    if (!trimmed) return
    setSavingDescription(true)
    try {
      const res = await window.electronAPI.pskillUpdate({
        ...scope,
        skillId: currentSkill.id,
        input: { description: trimmed },
      })
      setCurrentSkill(res.skill)
      setEditingDescription(false)
      onSkillUpdated?.(res.skill)
      toast.success(t('projectSkills.detailSaveSuccess'))
    } catch (err) {
      console.error('[ProjectSkillDetailPage] Failed to update description:', err)
      toast.error(t('projectSkills.detailSaveFailed'))
    } finally {
      setSavingDescription(false)
    }
  }, [descriptionDraft, scope, currentSkill.id, onSkillUpdated, t])

  const handleSaveSource = useCallback(async () => {
    if (filesIncomplete || !projectedFiles || projectedFiles.length === 0) {
      return
    }
    setSavingSource(true)
    try {
      const companionFiles = projectedFiles
        .filter((f) => f.path !== 'SKILL.md')
        .map((f) => ({
          path: f.path,
          content: f.contentBase64,
          encoding: 'base64' as const,
        }))
      const res = await window.electronAPI.pskillUpdate({
        ...scope,
        skillId: currentSkill.id,
        input: {
          files: [
            { path: 'SKILL.md', content: sourceDraft, encoding: 'utf8' },
            ...companionFiles,
          ],
        },
      })
      setCurrentSkill(res.skill)
      onSkillUpdated?.(res.skill)
      toast.success(t('projectSkills.detailSaveSuccess'))
    } catch (err) {
      console.error('[ProjectSkillDetailPage] Failed to update SKILL.md source:', err)
      toast.error(t('projectSkills.detailSaveFailed'))
    } finally {
      setSavingSource(false)
    }
  }, [filesIncomplete, projectedFiles, sourceDraft, scope, currentSkill.id, onSkillUpdated, t])

  const handleExport = useCallback(async () => {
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
  }, [scope, currentSkill.id, currentSkill.slug, t])

  const handleDelete = useCallback(async () => {
    if (!canDelete) return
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
      onSkillDeleted?.(currentSkill.id)
      onBack()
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
  }, [canDelete, requestConfirm, scope, currentSkill.id, currentSkill.name, onSkillDeleted, onBack, t])

  return (
    <div
      data-testid="project-skill-detail-page"
      className={cn('flex h-full flex-col min-h-0 bg-background', className)}
    >
      {/* Top back bar */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-border/50 shrink-0">
        <button
          type="button"
          data-testid="project-skill-detail-back"
          onClick={onBack}
          className="inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-[12px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground transition-colors"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          <span>{t('projectSkills.detailBack')}</span>
        </button>
      </div>

      <Info_Page className="flex-1 min-h-0">
        <Info_Page.Content className="space-y-5">
          {/* Hero header: large icon + name + source badge + personal switch */}
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="flex size-11 shrink-0 items-center justify-center rounded-[10px] bg-foreground/[0.06] text-[22px]">
                {currentSkill.icon ? <span>{currentSkill.icon}</span> : <Zap className="size-5 text-muted-foreground" />}
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h2
                    data-testid="project-skill-detail-name"
                    className="m-0 truncate text-[16px] font-semibold text-foreground"
                  >
                    {currentSkill.name}
                  </h2>
                  <span
                    data-testid="project-skill-detail-source-badge"
                    className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium bg-foreground/[0.06] text-muted-foreground"
                  >
                    {currentSkill.source === 'chat'
                      ? t('projectSkills.sourceChat')
                      : t('projectSkills.sourceImport')}
                  </span>
                </div>
                <div className="text-[12px] text-muted-foreground truncate">
                  {currentSkill.slug}
                </div>
              </div>
            </div>

            <Switch
              data-testid="project-skill-detail-switch"
              checked={currentEnabled}
              disabled={toggling}
              onCheckedChange={(checked) => void handleToggleEnabled(checked)}
              aria-label={currentSkill.name}
            >
              <SwitchThumb className={switchThumbClassName} />
            </Switch>
          </div>

          {/* Metadata table */}
          <Info_Section title={t('projectSkills.detailStatus')}>
            <Info_Table>
              <Info_Table.Row
                label={t('projectSkills.detailSource')}
                value={currentSkill.source === 'chat' ? t('projectSkills.sourceChat') : t('projectSkills.sourceImport')}
              />
              <Info_Table.Row
                label={t('projectSkills.detailCreator')}
                value={currentSkill.createdByAccountId}
              />
              <Info_Table.Row
                label={t('projectSkills.detailUpdatedAt')}
                value={currentSkill.updatedAt}
              />
              <Info_Table.Row
                label={t('projectSkills.detailStatus')}
                value={currentEnabled
                  ? t('projectSkills.detailStatusEnabled')
                  : t('projectSkills.detailStatusDisabled')}
              />
            </Info_Table>
          </Info_Section>

          {/* Inline description edit */}
          <Info_Section
            title={t('projectSkills.detailDescription')}
            actions={
              !editingDescription ? (
                <button
                  type="button"
                  data-testid="project-skill-edit-description-btn"
                  aria-label={t('projectSkills.detailEditDescription')}
                  onClick={() => {
                    setDescriptionDraft(currentSkill.description)
                    setEditingDescription(true)
                  }}
                  className="inline-flex size-6 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground transition-colors"
                >
                  <Pencil className="size-3.5" aria-hidden="true" />
                </button>
              ) : undefined
            }
          >
            {editingDescription ? (
              <div className="space-y-2">
                <textarea
                  data-testid="project-skill-description-input"
                  value={descriptionDraft}
                  onChange={(e) => setDescriptionDraft(e.target.value)}
                  rows={3}
                  className="w-full rounded-[8px] border border-border bg-background px-2.5 py-2 text-[13px] text-foreground outline-none focus:ring-1 focus:ring-ring"
                />
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    data-testid="project-skill-description-save"
                    disabled={savingDescription || descriptionDraft.trim().length === 0}
                    onClick={() => void handleSaveDescription()}
                    className="inline-flex items-center gap-1 h-7 px-2.5 rounded-[6px] text-[12px] font-medium bg-foreground text-background disabled:opacity-40"
                  >
                    <Check className="size-3.5" aria-hidden="true" />
                    {t('projectSkills.detailSave')}
                  </button>
                  <button
                    type="button"
                    data-testid="project-skill-description-cancel"
                    onClick={() => {
                      setEditingDescription(false)
                      setDescriptionDraft(currentSkill.description)
                    }}
                    className="inline-flex items-center gap-1 h-7 px-2.5 rounded-[6px] text-[12px] text-muted-foreground hover:bg-foreground/[0.05]"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                    {t('projectSkills.detailCancel')}
                  </button>
                </div>
              </div>
            ) : (
              <p
                data-testid="project-skill-description-text"
                className="m-0 text-[13px] leading-relaxed text-foreground/90"
              >
                {currentSkill.description}
              </p>
            )}
          </Info_Section>

          {/* Instructions: Preview <-> Source tabs */}
          <Info_Section
            title={t('projectSkills.detailInstructions')}
            actions={
              <div className="inline-flex rounded-[6px] bg-foreground/[0.05] p-0.5 text-[12px]">
                <button
                  type="button"
                  data-testid="project-skill-tab-preview"
                  onClick={() => setActiveTab('preview')}
                  className={cn(
                    'px-2 py-0.5 rounded-[5px] transition-colors',
                    activeTab === 'preview'
                      ? 'bg-background text-foreground shadow-minimal'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {t('projectSkills.detailTabPreview')}
                </button>
                <button
                  type="button"
                  data-testid="project-skill-tab-source"
                  onClick={() => setActiveTab('source')}
                  className={cn(
                    'px-2 py-0.5 rounded-[5px] transition-colors',
                    activeTab === 'source'
                      ? 'bg-background text-foreground shadow-minimal'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {t('projectSkills.detailTabSource')}
                </button>
              </div>
            }
          >
            {sourceLoading ? (
              <div
                data-testid="project-skill-source-loading"
                className="py-4 text-[12px] text-muted-foreground"
              >
                {t('projectSkills.detailSourceLoading')}
              </div>
            ) : sourceError ? (
              <div
                data-testid="project-skill-source-error"
                className="flex items-center justify-between gap-2 rounded-[8px] border border-border bg-foreground/[0.03] px-3 py-2.5 text-[12px] text-muted-foreground"
              >
                <span>{sourceError}</span>
                <button
                  type="button"
                  data-testid="project-skill-source-retry"
                  onClick={handleRetryLoadSource}
                  className="inline-flex shrink-0 items-center gap-1 h-7 px-2.5 rounded-[6px] text-[12px] font-medium bg-foreground/[0.08] text-foreground hover:bg-foreground/[0.12] transition-colors"
                >
                  <RefreshCw className="size-3" aria-hidden="true" />
                  {t('projectSkills.detailSourceRetry')}
                </button>
              </div>
            ) : activeTab === 'preview' ? (
              <div data-testid="project-skill-instructions-preview">
                <Info_Markdown maxHeight={360}>
                  {stripSkillFrontmatter(sourceDraft) || currentSkill.description}
                </Info_Markdown>
              </div>
            ) : (
              <div data-testid="project-skill-instructions-source" className="space-y-2">
                <textarea
                  data-testid="project-skill-source-textarea"
                  value={sourceDraft}
                  onChange={(e) => setSourceDraft(e.target.value)}
                  placeholder={t('projectSkills.detailSourcePlaceholder')}
                  rows={10}
                  className="w-full rounded-[8px] border border-border bg-background px-2.5 py-2 font-mono text-[12px] text-foreground outline-none focus:ring-1 focus:ring-ring"
                />
                <div className="flex items-center justify-end gap-2">
                  {filesIncomplete && (
                    <span
                      data-testid="project-skill-files-incomplete-hint"
                      className="text-[11px] text-destructive"
                    >
                      {t('projectSkills.detailFilesIncomplete')}
                    </span>
                  )}
                  <button
                    type="button"
                    data-testid="project-skill-source-save"
                    disabled={savingSource || filesLoading || filesIncomplete}
                    onClick={() => void handleSaveSource()}
                    className="inline-flex items-center gap-1 h-7 px-3 rounded-[6px] text-[12px] font-medium bg-foreground text-background disabled:opacity-40"
                  >
                    <Check className="size-3.5" aria-hidden="true" />
                    {t('projectSkills.detailSave')}
                  </button>
                </div>
              </div>
            )}
          </Info_Section>

          {/* Package file manifest */}
          <Info_Section title={t('projectSkills.detailFiles')}>
            {currentSkill.files.length === 0 ? (
              <p className="m-0 text-[12px] text-muted-foreground">
                {t('projectSkills.detailNoFiles')}
              </p>
            ) : (
              <ul
                data-testid="project-skill-files-list"
                className="m-0 list-none space-y-1 p-0"
              >
                {currentSkill.files.map((file) => (
                  <li
                    key={file.path}
                    className="flex items-center justify-between gap-2 rounded-[6px] px-2 py-1 text-[12px] bg-foreground/[0.03]"
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <FileText className="size-3.5 text-muted-foreground shrink-0" aria-hidden="true" />
                      <span className="truncate font-mono text-foreground">{file.path}</span>
                    </span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">
                      {formatSkillFileSize(file.sizeBytes)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Info_Section>

          {/* Footer actions: Export + Delete */}
          <div className="flex items-center justify-between gap-2 pt-3 border-t border-border/50">
            <button
              type="button"
              data-testid="project-skill-detail-export"
              disabled={exporting}
              onClick={() => void handleExport()}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[6px] text-[13px] bg-foreground/[0.05] text-foreground hover:bg-foreground/[0.09] disabled:opacity-40 transition-colors"
            >
              <Download className="size-3.5" aria-hidden="true" />
              {t('projectSkills.menuExport')}
            </button>

            <div className="flex items-center gap-2">
              {!canDelete && (
                <span
                  data-testid="project-skill-delete-disabled-hint"
                  className="text-[11px] text-muted-foreground"
                >
                  {t('projectSkills.deleteForbidden')}
                </span>
              )}
              <button
                type="button"
                data-testid="project-skill-detail-delete"
                disabled={!canDelete || deleting}
                title={!canDelete ? t('projectSkills.deleteForbidden') : undefined}
                onClick={() => void handleDelete()}
                className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[6px] text-[13px] font-medium text-destructive bg-destructive/10 hover:bg-destructive/15 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
                {t('projectSkills.menuDelete')}
              </button>
            </div>
          </div>
        </Info_Page.Content>
      </Info_Page>

      {confirmElement}
    </div>
  )
}
