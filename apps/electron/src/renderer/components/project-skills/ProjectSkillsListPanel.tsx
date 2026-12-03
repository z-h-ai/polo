import * as React from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ChevronDown,
  ChevronRight,
  Download,
  FileArchive,
  FolderInput,
  MessageSquarePlus,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Zap,
} from 'lucide-react'
import { toast } from 'sonner'
import type {
  ProjectSkill,
  ProjectSkillEnablement,
  ProjectSkillPersonalSkillSummary,
  ProjectSkillRefKind,
} from '@polo-ai/shared/protocol'
import { cn } from '@/lib/utils'
import { Switch, SwitchThumb, switchThumbClassName } from '@/components/ui/switch'
import { EntityListEmptyScreen } from '@/components/ui/entity-list-empty'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
} from '@/components/ui/styled-dropdown'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  countEnabledProjectSkills,
  extractProjectSkillErrorCode,
  resolveProjectSkillEnabled,
  type ProjectSkillsScope,
  type SpaceSkillRow,
} from './project-skills-utils'

export interface ProjectSkillsListPanelProps {
  scope: ProjectSkillsScope
  /** Optional externally loaded project skills (falls back to pskillList). */
  initialSkills?: ProjectSkill[]
  /** Optional externally loaded enablements (falls back to pskillList). */
  initialEnablements?: ProjectSkillEnablement[]
  /** Space-level skills available in the workspace (default collapsed group). */
  spaceSkills?: SpaceSkillRow[]
  /** Currently selected project skill ID for highlight. */
  selectedSkillId?: string | null
  /** Open detail page for a project skill. */
  onSelectSkill: (skill: ProjectSkill, initialTab?: 'preview' | 'source') => void
  /** Create a new session prefilled with the skill creation prompt. */
  onCreateInChat: (prefillPrompt: string) => void
  /** Notify parent when the enabled count changes (for sidebar badge). */
  onEnabledCountChange?: (count: number) => void
  className?: string
}

export function ProjectSkillsListPanel({
  scope,
  initialSkills,
  initialEnablements,
  spaceSkills = [],
  selectedSkillId,
  onSelectSkill,
  onCreateInChat,
  onEnabledCountChange,
  className,
}: ProjectSkillsListPanelProps) {
  const { t } = useTranslation()
  const { requestConfirm, confirmElement } = useConfirmDialog()

  const [skills, setSkills] = useState<ProjectSkill[]>(initialSkills ?? [])
  const [enablements, setEnablements] = useState<ProjectSkillEnablement[]>(initialEnablements ?? [])
  const [loading, setLoading] = useState(initialSkills === undefined)
  const [searchQuery, setSearchQuery] = useState('')
  const [projectGroupExpanded, setProjectGroupExpanded] = useState(true)
  const [spaceGroupExpanded, setSpaceGroupExpanded] = useState(false)
  const [togglingKey, setTogglingKey] = useState<string | null>(null)
  const [exportingAll, setExportingAll] = useState(false)

  // Personal skill picker dialog
  const [personalPickerOpen, setPersonalPickerOpen] = useState(false)
  const [personalSkills, setPersonalSkills] = useState<ProjectSkillPersonalSkillSummary[]>([])
  const [personalLoading, setPersonalLoading] = useState(false)
  const [selectedPersonalSlug, setSelectedPersonalSlug] = useState<string | null>(null)
  const [importingPersonal, setImportingPersonal] = useState(false)

  useEffect(() => {
    if (initialSkills !== undefined) setSkills(initialSkills)
  }, [initialSkills])

  useEffect(() => {
    if (initialEnablements !== undefined) setEnablements(initialEnablements)
  }, [initialEnablements])

  const loadSkills = useCallback(async () => {
    setLoading(true)
    try {
      const res = await window.electronAPI.pskillList(scope)
      setSkills(res.skills)
      setEnablements(res.enablements)
    } catch (err) {
      console.error('[ProjectSkillsListPanel] Failed to list project skills:', err)
      toast.error(t('projectSkills.loadFailed'))
    } finally {
      setLoading(false)
    }
  }, [scope, t])

  useEffect(() => {
    if (initialSkills !== undefined) return
    void loadSkills()
  }, [initialSkills, loadSkills])

  useEffect(() => {
    onEnabledCountChange?.(countEnabledProjectSkills(skills, enablements))
  }, [skills, enablements, onEnabledCountChange])

  const normalizedQuery = searchQuery.trim().toLowerCase()

  const filteredProjectSkills = useMemo(() => {
    if (!normalizedQuery) return skills
    return skills.filter((s) =>
      s.name.toLowerCase().includes(normalizedQuery)
      || s.slug.toLowerCase().includes(normalizedQuery)
      || s.description.toLowerCase().includes(normalizedQuery),
    )
  }, [skills, normalizedQuery])

  const filteredSpaceSkills = useMemo(() => {
    if (!normalizedQuery) return spaceSkills
    return spaceSkills.filter((s) =>
      s.name.toLowerCase().includes(normalizedQuery)
      || s.slug.toLowerCase().includes(normalizedQuery)
      || s.description.toLowerCase().includes(normalizedQuery),
    )
  }, [spaceSkills, normalizedQuery])

  const handleToggleEnablement = useCallback(async (
    skillRefKind: ProjectSkillRefKind,
    skillRefId: string,
    nextEnabled: boolean,
  ) => {
    const key = `${skillRefKind}:${skillRefId}`
    setTogglingKey(key)
    try {
      const res = await window.electronAPI.pskillSetEnablement({
        ...scope,
        input: {
          skillRefKind,
          skillRefId,
          enabled: nextEnabled,
        },
      })
      setEnablements((prev) => {
        const idx = prev.findIndex(
          (entry) => entry.skillRefKind === skillRefKind && entry.skillRefId === skillRefId,
        )
        if (idx >= 0) {
          const copy = prev.slice()
          copy[idx] = res.enablement
          return copy
        }
        return [...prev, res.enablement]
      })
    } catch (err) {
      console.error('[ProjectSkillsListPanel] Failed to toggle enablement:', err)
      toast.error(t('projectSkills.enableFailed'))
    } finally {
      setTogglingKey(null)
    }
  }, [scope, t])

  const handleImportFromLocal = useCallback(async () => {
    try {
      const paths = await window.electronAPI.openFileDialog()
      const sourcePath = paths?.[0]
      if (!sourcePath) return
      const res = await window.electronAPI.pskillImportFromLocal({
        ...scope,
        sourcePath,
      })
      setSkills((prev) => [res.skill, ...prev.filter((s) => s.id !== res.skill.id)])
      toast.success(t('projectSkills.importSuccess'))
    } catch (err) {
      console.error('[ProjectSkillsListPanel] Failed to import local skill:', err)
      toast.error(t('projectSkills.importFailed'))
    }
  }, [scope, t])

  const handleOpenPersonalPicker = useCallback(async () => {
    setPersonalPickerOpen(true)
    setSelectedPersonalSlug(null)
    setPersonalLoading(true)
    try {
      const res = await window.electronAPI.pskillListPersonalSkills(scope)
      setPersonalSkills(res.skills)
    } catch (err) {
      console.error('[ProjectSkillsListPanel] Failed to list personal skills:', err)
      toast.error(t('projectSkills.loadFailed'))
    } finally {
      setPersonalLoading(false)
    }
  }, [scope, t])

  const handleConfirmImportPersonal = useCallback(async () => {
    if (!selectedPersonalSlug) return
    setImportingPersonal(true)
    try {
      const res = await window.electronAPI.pskillImportFromPersonalSkills({
        ...scope,
        personalSlug: selectedPersonalSlug,
      })
      setSkills((prev) => [res.skill, ...prev.filter((s) => s.id !== res.skill.id)])
      setPersonalPickerOpen(false)
      toast.success(t('projectSkills.importSuccess'))
    } catch (err) {
      console.error('[ProjectSkillsListPanel] Failed to import personal skill:', err)
      toast.error(t('projectSkills.importFailed'))
    } finally {
      setImportingPersonal(false)
    }
  }, [scope, selectedPersonalSlug, t])

  const handleExportAll = useCallback(async () => {
    setExportingAll(true)
    try {
      const res = await window.electronAPI.pskillExportAll(scope)
      if (!res.canceled) {
        toast.success(t('projectSkills.exportSuccess'))
      }
    } catch (err) {
      console.error('[ProjectSkillsListPanel] Failed to export all skills:', err)
      toast.error(t('projectSkills.exportFailed'))
    } finally {
      setExportingAll(false)
    }
  }, [scope, t])

  const handleExportOne = useCallback(async (skill: ProjectSkill) => {
    try {
      const res = await window.electronAPI.pskillExport({
        ...scope,
        skillId: skill.id,
        suggestedFileName: `${skill.slug}.zip`,
      })
      if (!res.canceled) {
        toast.success(t('projectSkills.exportSuccess'))
      }
    } catch (err) {
      console.error('[ProjectSkillsListPanel] Failed to export skill:', err)
      toast.error(t('projectSkills.exportFailed'))
    }
  }, [scope, t])

  const handleDeleteSkill = useCallback(async (skill: ProjectSkill) => {
    const confirmed = await requestConfirm({
      title: t('projectSkills.deleteConfirmTitle'),
      description: t('projectSkills.deleteConfirmDescription', { name: skill.name }),
      confirmLabel: t('projectSkills.menuDelete'),
    })
    if (!confirmed) return

    try {
      await window.electronAPI.pskillDelete({
        ...scope,
        skillId: skill.id,
      })
      setSkills((prev) => prev.filter((s) => s.id !== skill.id))
      toast.success(t('projectSkills.deleteSuccess'))
    } catch (err) {
      const code = extractProjectSkillErrorCode(err)
      if (code === 'pskill_forbidden') {
        toast.error(t('projectSkills.deleteForbidden'))
      } else {
        toast.error(t('projectSkills.deleteFailed'))
      }
    }
  }, [requestConfirm, scope, t])

  const showEmptyState = !loading && skills.length === 0 && !normalizedQuery

  return (
    <div
      data-testid="project-skills-list-panel"
      className={cn('flex h-full flex-col min-h-0 bg-background', className)}
    >
      {/* Header: title + count + '+' dropdown + export all */}
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-border/50 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <Zap className="size-4 text-muted-foreground shrink-0" aria-hidden="true" />
          <h3 className="text-[14px] font-semibold text-foreground truncate">
            {t('projectSkills.title')}
          </h3>
          <span
            data-testid="project-skills-count"
            className="text-[12px] text-muted-foreground tabular-nums"
          >
            {skills.length}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            data-testid="project-skills-export-all"
            disabled={exportingAll || skills.length === 0}
            onClick={() => void handleExportAll()}
            title={t('projectSkills.exportAll')}
            aria-label={t('projectSkills.exportAll')}
            className="inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-[12px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground disabled:opacity-40 transition-colors"
          >
            <Download className="size-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">{t('projectSkills.exportAll')}</span>
          </button>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-testid="project-skills-add-trigger"
                aria-label={t('projectSkills.addButton')}
                className="inline-flex size-7 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground transition-colors"
              >
                <Plus className="size-4" aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
            <StyledDropdownMenuContent align="end" minWidth="min-w-[180px]">
              <StyledDropdownMenuItem
                data-testid="project-skills-add-chat"
                onClick={() => onCreateInChat(t('projectSkills.createInChatPrompt'))}
              >
                <MessageSquarePlus className="size-3.5 mr-2" aria-hidden="true" />
                {t('projectSkills.createInChat')}
              </StyledDropdownMenuItem>
              <StyledDropdownMenuItem
                data-testid="project-skills-add-local"
                onClick={() => void handleImportFromLocal()}
              >
                <FileArchive className="size-3.5 mr-2" aria-hidden="true" />
                {t('projectSkills.importFromFile')}
              </StyledDropdownMenuItem>
              <StyledDropdownMenuItem
                data-testid="project-skills-add-personal"
                onClick={() => void handleOpenPersonalPicker()}
              >
                <FolderInput className="size-3.5 mr-2" aria-hidden="true" />
                {t('projectSkills.importFromPersonal')}
              </StyledDropdownMenuItem>
            </StyledDropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* Search bar */}
      <div className="px-3 py-2 border-b border-border/40 shrink-0">
        <div className="flex items-center gap-1.5 rounded-[6px] bg-foreground/[0.04] px-2 py-1">
          <Search className="size-3.5 text-muted-foreground shrink-0" aria-hidden="true" />
          <input
            type="text"
            data-testid="project-skills-search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t('projectSkills.searchPlaceholder')}
            className="w-full bg-transparent text-[13px] text-foreground placeholder:text-muted-foreground outline-none"
          />
        </div>
      </div>

      {/* Scrollable body */}
      <div className="flex-1 min-h-0 overflow-y-auto px-2 py-2 space-y-3">
        {showEmptyState ? (
          <EntityListEmptyScreen
            icon={<Zap />}
            title={t('projectSkills.emptyTitle')}
            description={t('projectSkills.emptyDescription')}
          >
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                data-testid="project-skills-empty-create-chat"
                onClick={() => onCreateInChat(t('projectSkills.createInChatPrompt'))}
                className="inline-flex items-center gap-1.5 h-7 px-3 text-xs font-medium rounded-[8px] bg-foreground text-background hover:opacity-90 transition-opacity"
              >
                <MessageSquarePlus className="size-3.5" aria-hidden="true" />
                {t('projectSkills.createInChat')}
              </button>
              <button
                type="button"
                data-testid="project-skills-empty-import"
                onClick={() => void handleImportFromLocal()}
                className="inline-flex items-center gap-1.5 h-7 px-3 text-xs font-medium rounded-[8px] bg-background shadow-minimal hover:bg-foreground/[0.03] transition-colors"
              >
                <FileArchive className="size-3.5" aria-hidden="true" />
                {t('projectSkills.importFromFile')}
              </button>
            </div>
          </EntityListEmptyScreen>
        ) : (
          /* Project skills group (default expanded) */
          <section data-testid="project-skills-group-project">
            <button
              type="button"
              data-testid="project-skills-group-project-toggle"
              onClick={() => setProjectGroupExpanded((v) => !v)}
              className="flex w-full items-center gap-1 px-1.5 py-1 text-[12px] font-medium text-muted-foreground hover:text-foreground transition-colors"
            >
              {projectGroupExpanded
                ? <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
                : <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />}
              <span>{t('projectSkills.projectGroupTitle')}</span>
              <span className="ml-auto tabular-nums">{filteredProjectSkills.length}</span>
            </button>

            {projectGroupExpanded && (
              <div className="mt-1 space-y-1">
                {filteredProjectSkills.map((skill) => {
                  const enabled = resolveProjectSkillEnabled(enablements, 'project', skill.id, true)
                  const isSelected = selectedSkillId === skill.id
                  const toggleKey = `project:${skill.id}`
                  return (
                    <div
                      key={skill.id}
                      data-testid={`project-skill-row-${skill.slug}`}
                      onClick={() => onSelectSkill(skill, 'preview')}
                      className={cn(
                        'group flex items-start gap-2 rounded-[8px] px-2 py-2 cursor-pointer transition-colors',
                        isSelected ? 'bg-foreground/[0.08]' : 'hover:bg-foreground/[0.04]',
                      )}
                    >
                      <div className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-[6px] bg-foreground/[0.06] text-[13px]">
                        {skill.icon ? <span>{skill.icon}</span> : <Zap className="size-3.5 text-muted-foreground" />}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[13px] font-medium text-foreground">
                            {skill.name}
                          </span>
                          <span
                            data-testid={`project-skill-source-${skill.slug}`}
                            className="shrink-0 rounded px-1 py-0.5 text-[10px] font-medium bg-foreground/[0.06] text-muted-foreground"
                          >
                            {skill.source === 'chat'
                              ? t('projectSkills.sourceChat')
                              : t('projectSkills.sourceImport')}
                          </span>
                        </div>
                        <p className="m-0 mt-0.5 truncate text-[12px] text-muted-foreground">
                          {skill.description}
                        </p>
                      </div>

                      <div
                        className="flex items-center gap-1 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <Switch
                          data-testid={`project-skill-switch-${skill.slug}`}
                          checked={enabled}
                          disabled={togglingKey === toggleKey}
                          onCheckedChange={(checked) => void handleToggleEnablement('project', skill.id, checked)}
                          aria-label={skill.name}
                        >
                          <SwitchThumb className={switchThumbClassName} />
                        </Switch>

                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              type="button"
                              data-testid={`project-skill-menu-${skill.slug}`}
                              aria-label={skill.name}
                              className="inline-flex size-6 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground transition-colors"
                            >
                              <MoreHorizontal className="size-3.5" aria-hidden="true" />
                            </button>
                          </DropdownMenuTrigger>
                          <StyledDropdownMenuContent align="end" minWidth="min-w-[140px]">
                            <StyledDropdownMenuItem
                              data-testid={`project-skill-edit-${skill.slug}`}
                              onClick={() => onSelectSkill(skill, 'source')}
                            >
                              <Pencil className="size-3.5 mr-2" aria-hidden="true" />
                              {t('projectSkills.menuEdit')}
                            </StyledDropdownMenuItem>
                            <StyledDropdownMenuItem
                              data-testid={`project-skill-export-${skill.slug}`}
                              onClick={() => void handleExportOne(skill)}
                            >
                              <Download className="size-3.5 mr-2" aria-hidden="true" />
                              {t('projectSkills.menuExport')}
                            </StyledDropdownMenuItem>
                            <StyledDropdownMenuItem
                              data-testid={`project-skill-delete-${skill.slug}`}
                              onClick={() => void handleDeleteSkill(skill)}
                              className="text-destructive focus:text-destructive"
                            >
                              <Trash2 className="size-3.5 mr-2" aria-hidden="true" />
                              {t('projectSkills.menuDelete')}
                            </StyledDropdownMenuItem>
                          </StyledDropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        )}

        {/* Space skills group (default collapsed) */}
        {spaceSkills.length > 0 && (
          <section data-testid="project-skills-group-space" className="pt-1 border-t border-border/40">
            <button
              type="button"
              data-testid="project-skills-group-space-toggle"
              onClick={() => setSpaceGroupExpanded((v) => !v)}
              className="flex w-full items-center gap-1 px-1.5 py-1 text-[12px] font-medium text-muted-foreground hover:text-foreground transition-colors"
            >
              {spaceGroupExpanded
                ? <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
                : <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />}
              <span>{t('projectSkills.spaceGroupTitle')}</span>
              <span className="ml-auto tabular-nums">{filteredSpaceSkills.length}</span>
            </button>

            {spaceGroupExpanded && (
              <div className="mt-1 space-y-1">
                <p
                  data-testid="project-skills-space-override-hint"
                  className="m-0 px-2 pb-1 text-[11px] text-muted-foreground"
                >
                  {t('projectSkills.spaceOverrideHint')}
                </p>
                {filteredSpaceSkills.map((skill) => {
                  const enabled = resolveProjectSkillEnabled(enablements, 'space', skill.slug, true)
                  const toggleKey = `space:${skill.slug}`
                  return (
                    <div
                      key={skill.slug}
                      data-testid={`space-skill-row-${skill.slug}`}
                      className="flex items-start gap-2 rounded-[8px] px-2 py-2 hover:bg-foreground/[0.04] transition-colors"
                    >
                      <div className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-[6px] bg-foreground/[0.06] text-[13px]">
                        {skill.icon ? <span>{skill.icon}</span> : <Sparkles className="size-3.5 text-muted-foreground" />}
                      </div>

                      <div className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium text-foreground">
                          {skill.name}
                        </span>
                        <p className="m-0 mt-0.5 truncate text-[12px] text-muted-foreground">
                          {skill.description}
                        </p>
                      </div>

                      <Switch
                        data-testid={`space-skill-switch-${skill.slug}`}
                        checked={enabled}
                        disabled={togglingKey === toggleKey}
                        onCheckedChange={(checked) => void handleToggleEnablement('space', skill.slug, checked)}
                        aria-label={skill.name}
                      >
                        <SwitchThumb className={switchThumbClassName} />
                      </Switch>
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        )}
      </div>

      {/* Personal skills picker dialog */}
      <Dialog open={personalPickerOpen} onOpenChange={(open) => { if (!open) setPersonalPickerOpen(false) }}>
        <DialogContent data-testid="project-skills-personal-picker-dialog">
          <DialogHeader>
            <DialogTitle>{t('projectSkills.personalPickerTitle')}</DialogTitle>
          </DialogHeader>
          <p
            data-testid="project-skills-personal-picker-notice"
            className="m-0 text-[12px] text-muted-foreground"
          >
            {t('projectSkills.personalPickerNotice')}
          </p>
          <div className="max-h-[45vh] overflow-y-auto space-y-1 py-1">
            {personalLoading ? (
              <div className="py-6 text-center text-[12px] text-muted-foreground">…</div>
            ) : personalSkills.length === 0 ? (
              <div className="py-6 text-center text-[12px] text-muted-foreground">
                {t('projectSkills.personalPickerEmpty')}
              </div>
            ) : (
              personalSkills.map((item) => {
                const selected = selectedPersonalSlug === item.slug
                return (
                  <button
                    key={item.slug}
                    type="button"
                    data-testid={`personal-skill-option-${item.slug}`}
                    onClick={() => setSelectedPersonalSlug(item.slug)}
                    className={cn(
                      'w-full text-left rounded-[8px] px-2.5 py-2 border transition-colors',
                      selected
                        ? 'border-foreground/40 bg-foreground/[0.06]'
                        : 'border-transparent hover:bg-foreground/[0.04]',
                    )}
                  >
                    <div className="text-[13px] font-medium text-foreground">{item.name}</div>
                    <div className="truncate text-[12px] text-muted-foreground">{item.description}</div>
                  </button>
                )
              })
            )}
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setPersonalPickerOpen(false)}
              className="h-8 px-3 rounded-[6px] text-[13px] text-muted-foreground hover:bg-foreground/[0.05]"
            >
              {t('projectSkills.personalPickerCancel')}
            </button>
            <button
              type="button"
              data-testid="project-skills-personal-picker-confirm"
              disabled={!selectedPersonalSlug || importingPersonal}
              onClick={() => void handleConfirmImportPersonal()}
              className="h-8 px-3 rounded-[6px] text-[13px] font-medium bg-foreground text-background disabled:opacity-40"
            >
              {t('projectSkills.personalPickerConfirm')}
            </button>
          </div>
        </DialogContent>
      </Dialog>

      {confirmElement}
    </div>
  )
}
