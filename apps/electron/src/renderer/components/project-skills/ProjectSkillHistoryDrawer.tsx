import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { History, Undo2, X } from 'lucide-react'
import { toast } from 'sonner'
import type {
  ListProjectSkillVersionsResponse,
  ProjectSkill,
  ProjectSkillVersion,
} from '@polo-ai/shared/protocol'
import { cn } from '@/lib/utils'
import { useRegisterDismissibleLayer } from '@/context/DismissibleLayerContext'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import {
  formatSkillRelativeTime,
  type ProjectSkillsScope,
} from './project-skills-utils'

export interface ProjectSkillHistoryDrawerProps {
  scope: ProjectSkillsScope
  skill: ProjectSkill
  open: boolean
  onClose: () => void
  /** Only direct editors may roll back (button hidden otherwise). */
  canDirectEdit?: boolean
  /** Fired after a successful rollback so the caller refreshes list/local state. */
  onRolledBack?: () => void
  className?: string
}

/**
 * POO-253 v2 Q3 — the version-history drawer.
 *
 * Right-side drawer over the detail page: the retained versions (newest →
 * oldest, retention capped at 10 server-side), the current version tagged,
 * and one-click rollback for direct editors. Rolling back itself CREATES a
 * new version (content = the chosen old version) — it never rewrites history.
 */
export function ProjectSkillHistoryDrawer({
  scope,
  skill,
  open,
  onClose,
  canDirectEdit = false,
  onRolledBack,
  className,
}: ProjectSkillHistoryDrawerProps) {
  const { t } = useTranslation()
  const { requestConfirm, confirmElement } = useConfirmDialog()

  const [response, setResponse] = useState<ListProjectSkillVersionsResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [rollingBackVersion, setRollingBackVersion] = useState<number | null>(null)
  const requestSeqRef = useRef(0)

  // POO-253 v2 (render-review R1-9): Esc closes the drawer through the shared
  // dismissible-layer bridge (same contract as the session-list overlay). The
  // Radix rollback confirm, when open, consumes Esc first (it prevents
  // default at document capture), so one Esc never closes both.
  const dismissibleLayer = useMemo(
    () => (open
      ? { id: 'project-skill-history-drawer', type: 'modal' as const, isOpen: true, close: onClose }
      : null),
    [open, onClose],
  )
  useRegisterDismissibleLayer(dismissibleLayer)

  // POO-253 v2 (render-review R1-9): opening focuses the close button; closing
  // hands focus back to whatever held it before the drawer opened.
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    if (!open) return
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const raf = requestAnimationFrame(() => closeButtonRef.current?.focus())
    return () => {
      cancelAnimationFrame(raf)
      previouslyFocused?.focus?.()
    }
  }, [open])

  const loadVersions = useCallback(async () => {
    const seq = ++requestSeqRef.current
    setLoading(true)
    setLoadFailed(false)
    try {
      const res = await window.electronAPI.pskillListVersions({
        ...scope,
        skillId: skill.id,
      })
      if (seq !== requestSeqRef.current) return
      setResponse(res)
    } catch (err) {
      if (seq !== requestSeqRef.current) return
      console.error('[ProjectSkillHistoryDrawer] Failed to list versions:', err)
      setLoadFailed(true)
    } finally {
      if (seq === requestSeqRef.current) setLoading(false)
    }
  }, [scope, skill.id])

  // Load on every open (and when the skill's version moves) — cheap LOCAL_ONLY read.
  useEffect(() => {
    if (!open) return
    void loadVersions()
  }, [open, loadVersions, skill.version])

  const handleRollback = useCallback(async (version: ProjectSkillVersion) => {
    const confirmed = await requestConfirm({
      title: t('projectSkills.rollbackConfirmTitle', { version: version.version }),
      description: t('projectSkills.rollbackConfirmDescription', { version: version.version }),
      confirmLabel: t('projectSkills.rollbackToVersion'),
    })
    if (!confirmed) return

    setRollingBackVersion(version.version)
    try {
      await window.electronAPI.pskillRollbackVersion({
        ...scope,
        skillId: skill.id,
        version: version.version,
      })
      toast.success(t('projectSkills.rollbackSuccess'))
      onRolledBack?.()
      // The drawer stays open; the version list reloads via skill.version bump.
    } catch (err) {
      console.error('[ProjectSkillHistoryDrawer] Failed to roll back:', err)
      toast.error(t('projectSkills.rollbackFailed'))
    } finally {
      setRollingBackVersion(null)
    }
  }, [requestConfirm, scope, skill.id, onRolledBack, t])

  if (!open) return null

  const versions = response?.versions ?? []

  const versionAuthorLine = (version: ProjectSkillVersion): string => {
    if (version.kind === 'proposal_adopted' && version.submittedByName && version.submittedByName !== version.createdByName) {
      return t('projectSkills.versionAuthorAdopted', {
        submitted: version.submittedByName,
        reviewer: version.createdByName,
      })
    }
    return version.createdByName
  }

  const versionNote = (version: ProjectSkillVersion): string => {
    if (version.kind === 'rollback' && version.rollbackFromVersion !== null) {
      return t('projectSkills.rolledBackNote', { version: version.rollbackFromVersion })
    }
    return version.changeNote || '—'
  }

  return (
    <div className={cn('absolute inset-0 z-panel', className)}>
      {/* Mask */}
      <div
        data-testid="project-skill-history-mask"
        onClick={onClose}
        className="absolute inset-0 bg-foreground/20"
        aria-hidden="true"
      />
      {/* Drawer */}
      <div
        data-testid="project-skill-history-drawer"
        role="dialog"
        aria-label={t('projectSkills.historyVersions')}
        className="absolute inset-y-0 right-0 flex w-[380px] max-w-[85%] flex-col border-l border-border/60 bg-background shadow-panel-focused"
      >
        <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border/50 px-3">
          <History className="size-4 text-muted-foreground" aria-hidden="true" />
          <span className="text-[13.5px] font-semibold text-foreground">
            {t('projectSkills.historyVersions')}
          </span>
          <span className="flex-1" />
          <button
            ref={closeButtonRef}
            type="button"
            data-testid="project-skill-history-close"
            aria-label={t('common.close')}
            onClick={onClose}
            className="inline-flex size-7 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground transition-colors"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-3 py-2.5">
          <p
            data-testid="project-skill-history-hint"
            className="m-0 mb-2 text-[12px] text-muted-foreground"
          >
            {t('projectSkills.historyHint')}
          </p>

          {loading && versions.length === 0 ? (
            <div className="py-6 text-center text-[12px] text-muted-foreground">…</div>
          ) : loadFailed ? (
            <div
              data-testid="project-skill-history-error"
              className="rounded-[10px] border border-border bg-foreground/[0.03] px-3 py-2.5 text-[12px] text-muted-foreground"
            >
              {t('projectSkills.historyLoadFailed')}
            </div>
          ) : (
            <div
              data-testid="project-skill-history-versions"
              className="flex flex-col gap-2"
            >
              {versions.map((version) => {
                const isCurrent = version.version === response?.currentVersion
                return (
                  <div
                    key={version.version}
                    data-testid={`project-skill-history-row-v${version.version}`}
                    className={cn(
                      'flex flex-col gap-1 rounded-[10px] bg-background px-3 py-2.5 text-[12.5px] shadow-minimal',
                      isCurrent && 'shadow-tinted',
                    )}
                  >
                    <div className="flex items-center gap-2">
                      <b className="font-semibold text-foreground">v{version.version}</b>
                      {isCurrent && (
                        <span
                          data-testid="project-skill-history-current-tag"
                          className="rounded-[5px] bg-accent/10 px-1.5 py-0 text-[10.5px] font-bold text-accent"
                        >
                          {t('projectSkills.currentVersion')}
                        </span>
                      )}
                      <span className="flex-1" />
                      {!isCurrent && canDirectEdit && (
                        <button
                          type="button"
                          data-testid={`project-skill-history-rollback-v${version.version}`}
                          disabled={rollingBackVersion !== null}
                          onClick={() => void handleRollback(version)}
                          className="inline-flex items-center gap-1 h-7 px-2 rounded-[6px] border border-border/70 bg-background text-[12px] font-medium text-foreground hover:bg-foreground/[0.04] disabled:opacity-40 transition-colors"
                        >
                          <Undo2 className="size-3" aria-hidden="true" />
                          {t('projectSkills.rollbackToVersion')}
                        </button>
                      )}
                    </div>
                    <div
                      data-testid={`project-skill-history-note-v${version.version}`}
                      className="text-foreground/85"
                    >
                      {versionNote(version)}
                    </div>
                    <div className="text-[11.5px] text-muted-foreground">
                      {versionAuthorLine(version)} · {formatSkillRelativeTime(version.createdAt)}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
      {confirmElement}
    </div>
  )
}
