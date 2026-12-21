import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronRight, X } from 'lucide-react'
import { toast } from 'sonner'
import type { PcEntryDto, PcEntryVersionDetail } from '@polo-ai/shared/protocol'
// POO-449 U2: the SUBPATH import — the root barrel is stubbed wholesale
// in many component-test harnesses; the context module is pure React and
// safe to load real everywhere (same discipline as the drawer shim).
import { useRegisterBodyLayer } from '@polo-ai/ui/context'
import { ViewportPortal } from '@/components/ui/viewport-portal'
import { cn } from '@/lib/utils'
import { formatAssetDate } from './AssetRow'
import { factsErrorKey, type PcScope } from './useProjectFacts'

/**
 * POO-261 D13/Spec 规则 02: the entry's 历史浮层, opened from the detail's
 * 「历史」 button (active entries only — an archived entry is read-only,
 * 拍板点 4). The wire answers newest-first (`PcEntryVersionsResponse`); each
 * row shows 版本 · 谁 · 时间 · kind and expands in place to fetch that
 * version's full text (`pcGetEntryVersion`). 「恢复到此版本」 rides
 * `pcRestoreEntryVersion` with the entry's CURRENT `expectedRevision` — the
 * restore writes a NEW `restore` history row (history is never rewritten,
 * D6), so the popover re-reads both the entry and the history after it.
 *
 * Rendering follows the AssetVersionsPopover floating-layer pattern
 * (ViewportPortal + fixed panel, the repo's unanchored-overlay base).
 */

export interface EntryHistoryPopoverProps {
  scope: PcScope
  /** Non-null opens the overlay for that entry; null renders nothing. */
  entry: PcEntryDto | null
  onClose: () => void
  /** Called with the refreshed entry after a successful restore. */
  onRestored: (entry: PcEntryDto) => void
  /** POO-358 (POL-379 rule 15): false hides the per-version 「恢复到此版本」
   * write buttons — the read-only member keeps the pure reading history.
   * Default true (every existing caller without the prop is writable). */
  canWrite?: boolean
}

export function EntryHistoryPopover({ scope, entry, onClose, onRestored, canWrite = true }: EntryHistoryPopoverProps) {
  const { t } = useTranslation()
  const [loading, setLoading] = React.useState(false)
  const [errorKey, setErrorKey] = React.useState<string | null>(null)
  const [currentVersion, setCurrentVersion] = React.useState(0)
  const [versions, setVersions] = React.useState<Array<{ version: number; kind: string; createdByName: string | null; createdAt: string; restoredFromVersion: number | null }>>([])
  const [expandedVersion, setExpandedVersion] = React.useState<number | null>(null)
  const [expandedDetail, setExpandedDetail] = React.useState<PcEntryVersionDetail | null>(null)
  const [expandedLoading, setExpandedLoading] = React.useState(false)
  const [expandedErrorKey, setExpandedErrorKey] = React.useState<string | null>(null)
  const [restoringVersion, setRestoringVersion] = React.useState<number | null>(null)

  // POO-449 U2: the overlay (ViewportPortal body float) registers for the
  // whole mount window (entry non-null) — the surface owner closes through
  // this component's own onClose.
  useRegisterBodyLayer(entry !== null, onClose, 'EntryHistoryPopover')

  const loadHistory = React.useCallback(async (entryId: string) => {
    setLoading(true)
    setErrorKey(null)
    try {
      const response = await window.electronAPI.pcListEntryVersions({
        workspaceId: scope.workspaceId,
        productSpaceId: scope.productSpaceId,
        projectId: scope.projectId,
        entryId,
      })
      setCurrentVersion(response.currentVersion)
      setVersions(response.versions.map((row) => ({
        version: row.version,
        kind: row.kind,
        createdByName: row.createdByName,
        createdAt: row.createdAt,
        restoredFromVersion: row.restoredFromVersion,
      })))
    } catch (error) {
      setErrorKey(factsErrorKey(error))
    } finally {
      setLoading(false)
    }
  }, [scope.workspaceId, scope.productSpaceId, scope.projectId])

  // One fetch per open; a restore re-reads the history through ITS OWN
  // loadHistory call (POO-261 review fix F11: the effect no longer ALSO
  // re-reads on every `entry` object change — after a restore the parent
  // hands back a fresh entry object and the double pull raced the popover's
  // own refresh). Only a DIFFERENT entry re-opens the popover's fetch, and
  // switching entries collapses any expanded row; a same-entry refresh (the
  // restore) keeps the expanded row and its detail.
  const loadedEntryIdRef = React.useRef<string | null>(null)
  React.useEffect(() => {
    if (!entry) return
    if (loadedEntryIdRef.current === entry.id) return
    loadedEntryIdRef.current = entry.id
    setExpandedVersion(null)
    setExpandedDetail(null)
    setExpandedErrorKey(null)
    void loadHistory(entry.id)
  }, [entry, loadHistory])

  // Esc closes; the outside-pointer click is caught by the transparent
  // backdrop (same contract as the other floating layers).
  React.useEffect(() => {
    if (!entry) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [entry, onClose])

  if (!entry) return null

  const handleExpand = (version: number) => {
    if (expandedVersion === version) {
      setExpandedVersion(null)
      setExpandedDetail(null)
      setExpandedErrorKey(null)
      return
    }
    setExpandedVersion(version)
    setExpandedDetail(null)
    setExpandedErrorKey(null)
    setExpandedLoading(true)
    window.electronAPI.pcGetEntryVersion({
      workspaceId: scope.workspaceId,
      productSpaceId: scope.productSpaceId,
      projectId: scope.projectId,
      entryId: entry.id,
      version,
    }).then((response) => {
      setExpandedDetail(response.version)
    }).catch((error: unknown) => {
      setExpandedErrorKey(factsErrorKey(error))
    }).finally(() => {
      setExpandedLoading(false)
    })
  }

  // Spec 拍板点 4: restore is a WRITE — active entries only (the pane never
  // opens the history for an archived/trashed entry, and the admin would
  // answer 400 anyway).
  const handleRestore = (version: number) => {
    if (restoringVersion !== null || entry.status !== 'active') return
    setRestoringVersion(version)
    window.electronAPI.pcRestoreEntryVersion({
      workspaceId: scope.workspaceId,
      productSpaceId: scope.productSpaceId,
      projectId: scope.projectId,
      entryId: entry.id,
      input: { expectedRevision: entry.revision, version },
    }).then((response) => {
      toast.success(t('projectContext.toast.entryVersionRestored'))
      onRestored(response.entry)
      return loadHistory(entry.id)
    }).catch((error: unknown) => {
      toast.error(t(factsErrorKey(error)))
    }).finally(() => {
      setRestoringVersion(null)
    })
  }

  return (
    <ViewportPortal>
      <div className="fixed inset-0 z-dropdown" role="dialog" aria-modal="true" data-testid="pc-entry-history-overlay">
        <button
          type="button"
          aria-label={t('common.cancel')}
          tabIndex={-1}
          onClick={onClose}
          className="absolute inset-0 cursor-default border-0 bg-transparent p-0"
        />
        <div
          className="absolute left-1/2 top-1/2 flex max-h-[70vh] w-[480px] max-w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2 flex-col gap-2 overflow-y-auto rounded-[12px] border border-border bg-surface p-4 shadow-modal-small"
          data-testid="pc-entry-history-popover"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="m-0 truncate text-[13px] font-medium text-foreground" title={entry.title}>
              {t('projectContext.entry.historyTitle')}
            </h3>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('common.cancel')}
              className="shrink-0 rounded-[8px] p-1 text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground"
              data-testid="pc-entry-history-close"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {loading && (
            <p className="m-0 py-4 text-center text-[12px] text-muted-foreground" role="status" data-testid="pc-entry-history-loading">
              {t('projectContext.facts.loading')}
            </p>
          )}
          {errorKey && (
            <p className="m-0 rounded-[10px] border border-destructive/25 bg-destructive/10 px-3 py-2 text-[12px] text-destructive" role="alert" data-testid="pc-entry-history-error">
              {t(errorKey)}
            </p>
          )}

          {!loading && !errorKey && (
            <div className="flex min-h-0 flex-col gap-1" data-testid="pc-entry-history-list">
              {versions.map((row) => (
                <div
                  key={row.version}
                  className={cn(
                    'rounded-[8px] px-2 py-1.5 text-[12px]',
                    row.version === currentVersion ? 'bg-foreground/[0.03]' : '',
                  )}
                  data-testid={`pc-entry-history-row-${row.version}`}
                  data-current={row.version === currentVersion ? 'true' : 'false'}
                >
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 border-0 bg-transparent p-0 text-left"
                    onClick={() => handleExpand(row.version)}
                    aria-expanded={expandedVersion === row.version}
                    data-testid={`pc-entry-history-toggle-${row.version}`}
                  >
                    {expandedVersion === row.version
                      ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
                    <span className={cn('shrink-0 font-medium tabular-nums', row.version === currentVersion ? 'text-accent' : 'text-foreground')}>
                      {t('projectContext.row.version', { version: row.version })}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">
                      {row.createdByName ?? entry.createdByName ?? entry.createdById}
                      <span aria-hidden="true"> · </span>
                      {formatAssetDate(row.createdAt)}
                      <span aria-hidden="true"> · </span>
                      {t(`projectContext.entry.historyKind.${row.kind}`)}
                      {row.restoredFromVersion !== null && (
                        <>
                          <span aria-hidden="true"> · </span>
                          {t('projectContext.entry.historyRestoredFrom', { version: row.restoredFromVersion })}
                        </>
                      )}
                    </span>
                  </button>

                  {expandedVersion === row.version && (
                    <div className="mt-1" data-testid={`pc-entry-history-detail-${row.version}`}>
                      {expandedLoading && (
                        <p className="m-0 text-[11px] text-muted-foreground" role="status">{t('projectContext.facts.loading')}</p>
                      )}
                      {expandedErrorKey && (
                        <p className="m-0 text-[11px] text-destructive" role="alert">{t(expandedErrorKey)}</p>
                      )}
                      {expandedDetail && (
                        <>
                          <p className="m-0 text-[12px] font-medium text-foreground">{expandedDetail.title}</p>
                          <p className="m-0 mt-0.5 whitespace-pre-wrap break-words text-[11px] leading-[1.6] text-foreground-70">
                            {expandedDetail.body}
                          </p>
                        </>
                      )}
                      {canWrite && row.version !== currentVersion && entry.status === 'active' && (
                        <button
                          type="button"
                          disabled={restoringVersion !== null}
                          onClick={() => handleRestore(row.version)}
                          className="mt-1.5 rounded-[8px] border border-border px-2 py-0.5 text-[11px] text-foreground transition-colors hover:bg-foreground/5 disabled:cursor-not-allowed disabled:opacity-60"
                          data-testid={`pc-entry-history-restore-${row.version}`}
                        >
                          {t('projectContext.entry.restoreVersion')}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </ViewportPortal>
  )
}
