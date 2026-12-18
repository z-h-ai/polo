import * as React from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue } from 'jotai'
import {
  ChevronDown,
  ChevronRight,
  Download,
  FileArchive,
  FolderInput,
  MessageSquarePlus,
  Plus,
  Search,
  Sparkles,
  Zap,
} from 'lucide-react'
import { toast } from 'sonner'
import type {
  ProjectSkill,
  ProjectSkillEnablement,
  ProjectSkillLocalState,
  ProjectSkillPersonalSkillSummary,
  ProjectSkillRefKind,
} from '@polo-ai/shared/protocol'
import { committedSpaceKindAtom } from '@/atoms/tab-browser'
import { matchSearchQuery } from '@polo-ai/shared/search'
import { usePinyinMatcherRefresh } from '@/hooks/usePinyinMatcherRefresh'
import { cn } from '@/lib/utils'
import { Switch, SwitchThumb, switchThumbClassName } from '@/components/ui/switch'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
} from '@/components/ui/styled-dropdown'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  countEnabledProjectSkills,
  deriveProjectSkillSlug,
  extractProjectSkillErrorCode,
  formatSkillRelativeTime,
  getProjectSkillErrorMessage,
  resolveProjectSkillEnabled,
  upsertProjectSkillEnablement,
  type ProjectSkillsScope,
  type SpaceSkillRow,
  type SystemSkillRow,
} from './project-skills-utils'

/**
 * R3: the shared selected-row highlight for the three groups (project / space /
 * system). One module constant so the value is spelled exactly once. The
 * inset accent marker is the named `.inset-marker-accent` utility
 * (renderer index.css, POO-417 U3) — the arbitrary-value class this used to
 * inline was the tracked follow-up.
 */
const selectedSkillRowClassName = 'bg-accent/[0.09] inset-marker-accent'

export interface ProjectSkillsListPanelProps {
  scope: ProjectSkillsScope
  /** Optional externally loaded project skills (falls back to pskillList). */
  initialSkills?: ProjectSkill[]
  /** Optional externally loaded enablements (falls back to pskillList). */
  initialEnablements?: ProjectSkillEnablement[]
  /** Space-level skills available in the workspace (default collapsed group). */
  spaceSkills?: SpaceSkillRow[]
  /** POO-403 U3: the bundled system skill (「系统技能」group, default expanded). */
  systemSkills?: SystemSkillRow[]
  /** Machine-local working-copy states keyed by skill id (POO-253 v2 dirty dots). */
  localStates?: Record<string, ProjectSkillLocalState>
  /** Pending proposals the viewer may review (amber group badge when > 0). */
  pendingReviewCount?: number
  /** Resolve a member account id to a display name for the row subline. */
  resolveMemberName?: (accountId: string) => string | null
  /** Currently selected project skill ID for highlight. */
  selectedSkillId?: string | null
  /** POO-253 v2 (render-review R2-14): selected space-skill slug — highlights the read-only row too. */
  selectedSpaceSlug?: string | null
  /** POO-403 U3: selected system-skill slug — highlights the read-only row too. */
  selectedSystemSlug?: string | null
  /** Hide the inner heading when embedded under a PanelHeader that already displays the title. */
  hideTitle?: boolean
  /** Open detail page for a project skill. */
  onSelectSkill: (skill: ProjectSkill) => void
  /** Open the read-only detail page for a space skill. */
  onSelectSpaceSkill?: (spaceSkill: SpaceSkillRow) => void
  /** POO-403 U3: open the read-only detail page for the system skill. */
  onSelectSystemSkill?: (systemSkill: SystemSkillRow) => void
  /** POO-403 U4: hop to the guided create-in-chat flow (the shell owns the
   * prefilled new session; the opening copy moved there). */
  onCreateInChat: () => void
  /** Notify parent when the enabled count changes (for sidebar badge). */
  onEnabledCountChange?: (count: number) => void
  /** Notify parent when enablements change so AppShell and detail page stay in sync. */
  onEnablementsChange?: (enablements: ProjectSkillEnablement[]) => void
  /** Notify parent when the project skills list changes (load/import/delete). */
  onSkillsChange?: (skills: ProjectSkill[]) => void
  className?: string
}

type PendingImportConflict =
  | { kind: 'local'; sourcePath: string }
  | { kind: 'personal'; personalSlug: string }

export function ProjectSkillsListPanel({
  scope,
  initialSkills,
  initialEnablements,
  spaceSkills = [],
  systemSkills = [],
  localStates,
  pendingReviewCount = 0,
  resolveMemberName,
  selectedSkillId,
  selectedSpaceSlug,
  selectedSystemSlug,
  hideTitle = false,
  onSelectSkill,
  onSelectSpaceSkill,
  onSelectSystemSkill,
  onCreateInChat,
  onEnabledCountChange,
  onEnablementsChange,
  onSkillsChange,
  className,
}: ProjectSkillsListPanelProps) {
  const { t } = useTranslation()
  // POO-269 D16 (UI-3): the personal-space picker notice drops the「对项目成员
  // 可见」clause — a personal project has no members. Absent/null kind keeps
  // the enterprise copy.
  const committedSpaceKind = useAtomValue(committedSpaceKindAtom)
  const isPersonalSpace = committedSpaceKind === 'personal'
  const [skills, setSkills] = useState<ProjectSkill[]>(initialSkills ?? [])
  const [enablements, setEnablements] = useState<ProjectSkillEnablement[]>(initialEnablements ?? [])
  const [loading, setLoading] = useState(initialSkills === undefined)
  const [searchQuery, setSearchQuery] = useState('')
  const [projectGroupExpanded, setProjectGroupExpanded] = useState(true)
  const [spaceGroupExpanded, setSpaceGroupExpanded] = useState(false)
  // POO-403 U3: the single bundled system skill starts expanded (it is the
  // discoverable entry point; hiding it collapsed defeats that).
  const [systemGroupExpanded, setSystemGroupExpanded] = useState(true)
  const [togglingKey, setTogglingKey] = useState<string | null>(null)
  const [exportingAll, setExportingAll] = useState(false)

  // Personal skill picker dialog
  const [personalPickerOpen, setPersonalPickerOpen] = useState(false)
  const [personalSkills, setPersonalSkills] = useState<ProjectSkillPersonalSkillSummary[]>([])
  const [personalLoading, setPersonalLoading] = useState(false)
  const [selectedPersonalSlug, setSelectedPersonalSlug] = useState<string | null>(null)
  const [importingPersonal, setImportingPersonal] = useState(false)

  // Slug conflict rename dialog (for local & personal imports)
  const [importConflict, setImportConflict] = useState<PendingImportConflict | null>(null)
  const [conflictRenameInput, setConflictRenameInput] = useState('')
  const [retryingConflictImport, setRetryingConflictImport] = useState(false)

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
      onSkillsChange?.(res.skills)
      onEnablementsChange?.(res.enablements)
    } catch (err) {
      console.error('[ProjectSkillsListPanel] Failed to list project skills:', err)
      toast.error(t('projectSkills.loadFailed'))
    } finally {
      setLoading(false)
    }
  }, [scope, onSkillsChange, onEnablementsChange, t])

  useEffect(() => {
    if (initialSkills !== undefined) return
    void loadSkills()
  }, [initialSkills, loadSkills])

  useEffect(() => {
    onEnabledCountChange?.(countEnabledProjectSkills(skills, enablements))
  }, [skills, enablements, onEnabledCountChange])

  const normalizedQuery = searchQuery.trim().toLowerCase()

  // POO-414 review fix: this page is itself a search surface, so its mount is
  // the「面板打开」trigger — retry the preload if the startup idle prefetch
  // failed, and recompute the three filtered lists once the pinyin tiers land.
  const pinyinReadyBump = usePinyinMatcherRefresh(true)

  // POO-305 D8 (CMD-11): both lists screen through the SAME pinyin matcher as
  // the composer surfaces — name verbatim → initials → full pinyin, then the
  // description (verbatim). The slug keeps its raw-substring screen so
  // slug-style lookups keep working, and the original list order is kept.
  const filteredProjectSkills = useMemo(() => {
    void pinyinReadyBump // recompute trigger once the lazy module lands
    if (!normalizedQuery) return skills
    return skills.filter((s) =>
      matchSearchQuery(searchQuery, { name: s.name, description: s.description }).matched
      || s.slug.toLowerCase().includes(normalizedQuery),
    )
  }, [skills, searchQuery, normalizedQuery, pinyinReadyBump])

  const filteredSpaceSkills = useMemo(() => {
    void pinyinReadyBump // recompute trigger once the lazy module lands
    if (!normalizedQuery) return spaceSkills
    return spaceSkills.filter((s) =>
      matchSearchQuery(searchQuery, { name: s.name, description: s.description }).matched
      || s.slug.toLowerCase().includes(normalizedQuery),
    )
  }, [spaceSkills, searchQuery, normalizedQuery, pinyinReadyBump])

  // POO-403 U3: the system group screens through the SAME matcher as the
  // other groups so a search reaches the bundled skill too.
  const filteredSystemSkills = useMemo(() => {
    void pinyinReadyBump // recompute trigger once the lazy module lands
    if (!normalizedQuery) return systemSkills
    return systemSkills.filter((s) =>
      matchSearchQuery(searchQuery, { name: s.name, description: s.description }).matched
      || s.slug.toLowerCase().includes(normalizedQuery),
    )
  }, [systemSkills, searchQuery, normalizedQuery, pinyinReadyBump])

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
      const nextEnablements = upsertProjectSkillEnablement(enablements, res.enablement)
      setEnablements(nextEnablements)
      onEnablementsChange?.(nextEnablements)
    } catch (err) {
      console.error('[ProjectSkillsListPanel] Failed to toggle enablement:', err)
      toast.error(t('projectSkills.enableFailed'))
    } finally {
      setTogglingKey(null)
    }
  }, [scope, enablements, onEnablementsChange, t])

  const handleImportFromLocal = useCallback(async () => {
    try {
      const paths = await window.electronAPI.openFileDialog()
      const sourcePath = paths?.[0]
      if (!sourcePath) return
      try {
        const res = await window.electronAPI.pskillImportFromLocal({
          ...scope,
          sourcePath,
        })
        const nextSkills = [res.skill, ...skills.filter((s) => s.id !== res.skill.id)]
        setSkills(nextSkills)
        onSkillsChange?.(nextSkills)
        toast.success(t('projectSkills.importSuccess'))
      } catch (err) {
        const code = extractProjectSkillErrorCode(err)
        if (code === 'pskill_slug_conflict') {
          setImportConflict({ kind: 'local', sourcePath })
          setConflictRenameInput('')
          toast.error(t('projectSkills.draft.slugConflict'))
        } else {
          console.error('[ProjectSkillsListPanel] Failed to import local skill:', err)
          toast.error(getProjectSkillErrorMessage(err, t), { duration: 9000 })
        }
      }
    } catch (err) {
      console.error('[ProjectSkillsListPanel] Skill import file-dialog rejected:', err)
      toast.error(t('projectSkills.importFailed'))
    }
  }, [scope, skills, onSkillsChange, t])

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
      const nextSkills = [res.skill, ...skills.filter((s) => s.id !== res.skill.id)]
      setSkills(nextSkills)
      onSkillsChange?.(nextSkills)
      setPersonalPickerOpen(false)
      toast.success(t('projectSkills.importSuccess'))
    } catch (err) {
      const code = extractProjectSkillErrorCode(err)
      if (code === 'pskill_slug_conflict') {
        setPersonalPickerOpen(false)
        setImportConflict({ kind: 'personal', personalSlug: selectedPersonalSlug })
        setConflictRenameInput('')
        toast.error(t('projectSkills.draft.slugConflict'))
      } else {
        console.error('[ProjectSkillsListPanel] Failed to import personal skill:', err)
        toast.error(getProjectSkillErrorMessage(err, t), { duration: 9000 })
      }
    } finally {
      setImportingPersonal(false)
    }
  }, [scope, selectedPersonalSlug, skills, onSkillsChange, t])

  const handleRetryConflictImport = useCallback(async () => {
    if (!importConflict) return
    const trimmedName = conflictRenameInput.trim()
    if (!trimmedName) return
    const nextSlug = deriveProjectSkillSlug(trimmedName)
    setRetryingConflictImport(true)
    try {
      const res = importConflict.kind === 'local'
        ? await window.electronAPI.pskillImportFromLocal({
          ...scope,
          sourcePath: importConflict.sourcePath,
          slug: nextSlug,
          name: trimmedName,
        })
        : await window.electronAPI.pskillImportFromPersonalSkills({
          ...scope,
          personalSlug: importConflict.personalSlug,
          targetSlug: nextSlug,
          name: trimmedName,
        })
      const nextSkills = [res.skill, ...skills.filter((s) => s.id !== res.skill.id)]
      setSkills(nextSkills)
      onSkillsChange?.(nextSkills)
      setImportConflict(null)
      setConflictRenameInput('')
      toast.success(t('projectSkills.importSuccess'))
    } catch (err) {
      const code = extractProjectSkillErrorCode(err)
      if (code === 'pskill_slug_conflict') {
        toast.error(t('projectSkills.draft.slugConflict'))
      } else {
        console.error('[ProjectSkillsListPanel] Failed to retry renamed skill import:', err)
        toast.error(getProjectSkillErrorMessage(err, t), { duration: 9000 })
      }
    } finally {
      setRetryingConflictImport(false)
    }
  }, [importConflict, conflictRenameInput, scope, skills, onSkillsChange, t])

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

  const showEmptyState = !loading && skills.length === 0 && !normalizedQuery

  // POO-253 v2 (render-review R2-14): clickable rows are real buttons —
  // Enter/Space activate, focusable, exposed as button + aria-current.
  // POO-253 v2 (render-review R3-3): ONLY the row's OWN keystrokes activate
  // it — Enter/Space from an inner control (the personal enablement Switch
  // bubbles up) must keep powering that control, never select the row.
  const handleRowKeyDown = (event: React.KeyboardEvent, action: () => void) => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      action()
    }
  }

  const renderSkillRowSubline = useCallback((skill: ProjectSkill) => {
    const creatorName = resolveMemberName?.(skill.createdByAccountId) ?? null
    const updated = formatSkillRelativeTime(skill.updatedAt)
    return [creatorName, updated].filter(Boolean).join(' · ')
  }, [resolveMemberName])

  return (
    <div
      data-testid="project-skills-list-panel"
      className={cn('flex h-full flex-col min-h-0 bg-background', className)}
    >
      {/* Header: title (optional) + count + '+' dropdown + export all.
          POO-393 U1: the permanent TopBar owns the window drag region — this
          row is ordinary chrome, not a drag region; the controls'
          titlebar-no-drag opt-outs are inert leftovers kept harmless. */}
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-border/50 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          {!hideTitle && (
            <>
              <Zap className="size-4 text-muted-foreground shrink-0" aria-hidden="true" />
              <h3 className="text-[14px] font-semibold text-foreground truncate">
                {t('projectSkills.title')}
              </h3>
            </>
          )}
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
            className="titlebar-no-drag inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-[12px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground disabled:opacity-40 transition-colors"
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
                className="titlebar-no-drag inline-flex size-7 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground transition-colors"
              >
                <Plus className="size-4" aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
            <StyledDropdownMenuContent align="end" minWidth="min-w-[180px]">
              <StyledDropdownMenuItem
                data-testid="project-skills-add-chat"
                onClick={onCreateInChat}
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

      {/* Search bar — POO-253 v2 (render-review R2-16): hidden when there is
          nothing to filter (the main-area empty state owns the zero-skills
          face; the list keeps only its header). */}
      {!(showEmptyState && spaceSkills.length === 0 && systemSkills.length === 0) && (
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
      )}

      {/* Scrollable body — POO-253 v2 (render-review R2-16): the inline
          project-skills empty screen is GONE; with zero skills the list keeps
          only its header (count / export / +) and the space-skill group if
          present. The main-area ProjectSkillsEmptyState is the single
          zero-skills face. */}
      <div className="flex-1 min-h-0 overflow-y-auto px-2 py-2 space-y-3">
        {!showEmptyState && (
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
              {(pendingReviewCount ?? 0) > 0 && (
                <span
                  data-testid="project-skills-group-review-badge"
                  className="ml-auto inline-flex items-center rounded-[5px] bg-amber-500/10 px-1.5 py-0 text-[10px] font-bold text-amber-700 dark:text-amber-400"
                >
                  {t('projectSkills.reviewsNav')}
                </span>
              )}
              {(pendingReviewCount ?? 0) <= 0 && (
                <span className="ml-auto tabular-nums">{filteredProjectSkills.length}</span>
              )}
            </button>

            {projectGroupExpanded && (
              <div className="mt-1 space-y-1">
                {filteredProjectSkills.map((skill) => {
                  const enabled = resolveProjectSkillEnabled(enablements, 'project', skill.id, true)
                  const isSelected = selectedSkillId === skill.id
                  const toggleKey = `project:${skill.id}`
                  // POO-253 v2 (core-review fix): a local copy that cannot be
                  // evaluated (localError) never shows the dirty dot — dirty
                  // is simply unknown there.
                  const skillLocalState = localStates?.[skill.id]
                  const localDirty = skillLocalState?.dirty === true && !skillLocalState.localError
                  return (
                    <div
                      key={skill.id}
                      data-testid={`project-skill-row-${skill.slug}`}
                      role="button"
                      tabIndex={0}
                      aria-current={isSelected || undefined}
                      onClick={() => onSelectSkill(skill)}
                      onKeyDown={(e) => handleRowKeyDown(e, () => onSelectSkill(skill))}
                      className={cn(
                        'group flex items-center gap-2 rounded-[8px] px-2 py-2 cursor-pointer transition-colors',
                        isSelected
                          ? selectedSkillRowClassName
                          : 'hover:bg-foreground/[0.04]',
                      )}
                    >
                      <div className="flex size-7 shrink-0 items-center justify-center rounded-[7px] bg-background text-[14px] shadow-minimal">
                        {skill.icon ? <span>{skill.icon}</span> : <Zap className="size-3.5 text-muted-foreground" />}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[13px] font-medium text-foreground">
                            {skill.name}
                          </span>
                          {localDirty && (
                            <span
                              data-testid={`project-skill-dirty-dot-${skill.slug}`}
                              role="img"
                              title={t('projectSkills.localChangesTag')}
                              aria-label={t('projectSkills.localChangesTag')}
                              className="inline-block size-1.5 shrink-0 rounded-full bg-amber-500"
                            />
                          )}
                        </div>
                        <p className="m-0 mt-0.5 truncate text-[11.5px] text-muted-foreground">
                          {renderSkillRowSubline(skill)}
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
                  const isSelected = selectedSpaceSlug === skill.slug
                  return (
                    <div
                      key={skill.slug}
                      data-testid={`space-skill-row-${skill.slug}`}
                      role={onSelectSpaceSkill ? 'button' : undefined}
                      tabIndex={onSelectSpaceSkill ? 0 : undefined}
                      aria-current={isSelected || undefined}
                      onClick={() => onSelectSpaceSkill?.(skill)}
                      onKeyDown={onSelectSpaceSkill ? (e) => handleRowKeyDown(e, () => onSelectSpaceSkill?.(skill)) : undefined}
                      className={cn(
                        'flex items-center gap-2 rounded-[8px] px-2 py-2 transition-colors',
                        onSelectSpaceSkill ? 'cursor-pointer' : '',
                        isSelected
                          ? selectedSkillRowClassName
                          : 'hover:bg-foreground/[0.04]',
                      )}
                    >
                      <div className="flex size-7 shrink-0 items-center justify-center rounded-[7px] bg-background text-[14px] shadow-minimal">
                        {skill.icon ? <span>{skill.icon}</span> : <Sparkles className="size-3.5 text-muted-foreground" />}
                      </div>

                      <div className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium text-foreground">
                          {skill.name}
                        </span>
                        <p className="m-0 mt-0.5 truncate text-[11.5px] text-muted-foreground">
                          {skill.description}
                        </p>
                      </div>

                      <div
                        className="flex items-center gap-1 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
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
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        )}

        {/* POO-403 U3: system skills group (default expanded) — the bundled,
            read-only app skill. Rows carry a「系统」tag and NO enablement
            switch; a tap opens the read-only detail. */}
        {systemSkills.length > 0 && (
          <section data-testid="project-skills-group-system" className="pt-1 border-t border-border/40">
            <button
              type="button"
              data-testid="project-skills-group-system-toggle"
              onClick={() => setSystemGroupExpanded((v) => !v)}
              className="flex w-full items-center gap-1 px-1.5 py-1 text-[12px] font-medium text-muted-foreground hover:text-foreground transition-colors"
            >
              {systemGroupExpanded
                ? <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
                : <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />}
              <span>{t('projectSkills.systemGroupTitle')}</span>
              <span className="ml-auto tabular-nums">{filteredSystemSkills.length}</span>
            </button>

            {systemGroupExpanded && (
              <div className="mt-1 space-y-1">
                {filteredSystemSkills.map((skill) => {
                  const isSelected = selectedSystemSlug === skill.slug
                  return (
                    <div
                      key={skill.slug}
                      data-testid={`system-skill-row-${skill.slug}`}
                      role={onSelectSystemSkill ? 'button' : undefined}
                      tabIndex={onSelectSystemSkill ? 0 : undefined}
                      aria-current={isSelected || undefined}
                      onClick={() => onSelectSystemSkill?.(skill)}
                      onKeyDown={onSelectSystemSkill ? (e) => handleRowKeyDown(e, () => onSelectSystemSkill?.(skill)) : undefined}
                      className={cn(
                        'flex items-center gap-2 rounded-[8px] px-2 py-2 transition-colors',
                        onSelectSystemSkill ? 'cursor-pointer' : '',
                        isSelected
                          ? selectedSkillRowClassName
                          : 'hover:bg-foreground/[0.04]',
                      )}
                    >
                      <div className="flex size-7 shrink-0 items-center justify-center rounded-[7px] bg-background text-[14px] shadow-minimal">
                        {skill.icon ? <span>{skill.icon}</span> : <Sparkles className="size-3.5 text-muted-foreground" />}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[13px] font-medium text-foreground">
                            {skill.name}
                          </span>
                          <span
                            data-testid={`system-skill-tag-${skill.slug}`}
                            className="shrink-0 rounded-[5px] bg-foreground/[0.06] px-1.5 py-0 text-[10px] font-semibold text-muted-foreground"
                          >
                            {t('chat.skillPicker.systemTag')}
                          </span>
                        </div>
                        <p className="m-0 mt-0.5 truncate text-[11.5px] text-muted-foreground">
                          {skill.description}
                        </p>
                      </div>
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
            {isPersonalSpace ? t('projectSkills.personalPickerNoticePersonal') : t('projectSkills.personalPickerNotice')}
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

      {/* Slug conflict rename dialog for local / personal imports */}
      <Dialog open={importConflict !== null} onOpenChange={(open) => { if (!open) setImportConflict(null) }}>
        <DialogContent data-testid="project-skills-import-conflict-dialog">
          <DialogHeader>
            <DialogTitle>{t('projectSkills.draft.renameLabel')}</DialogTitle>
          </DialogHeader>
          <p
            data-testid="project-skills-import-conflict-error"
            className="m-0 text-[12px] text-destructive"
          >
            {t('projectSkills.draft.slugConflict')}
          </p>
          <input
            type="text"
            data-testid="project-skills-import-conflict-input"
            value={conflictRenameInput}
            onChange={(e) => setConflictRenameInput(e.target.value)}
            disabled={retryingConflictImport}
            placeholder={t('projectSkills.draft.renamePlaceholder')}
            className="w-full rounded-[6px] border border-border bg-background px-2.5 py-1.5 text-[13px] text-foreground outline-none focus:ring-1 focus:ring-ring"
          />
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setImportConflict(null)}
              className="h-8 px-3 rounded-[6px] text-[13px] text-muted-foreground hover:bg-foreground/[0.05]"
            >
              {t('projectSkills.detailCancel')}
            </button>
            <button
              type="button"
              data-testid="project-skills-import-conflict-confirm"
              disabled={!conflictRenameInput.trim() || retryingConflictImport}
              onClick={() => void handleRetryConflictImport()}
              className="h-8 px-3 rounded-[6px] text-[13px] font-medium bg-foreground text-background disabled:opacity-40"
            >
              {t('projectSkills.detailSave')}
            </button>
          </div>
        </DialogContent>
      </Dialog>

    </div>
  )
}
