import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Archive, ArchiveRestore, ArrowLeft, Download, FolderClosed, History, Pencil, Trash2, Undo2, X } from 'lucide-react'
import { toast } from 'sonner'
import type { PcAssetDto, PcEntryDto } from '@polo-ai/shared/protocol'
import { Button } from '@/components/ui/button'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import { basenameOfPath } from './asset-upload-prep'
import { formatAssetDate } from './AssetRow'
import { EntryEditor } from './EntryEditor'
import { EntryHistoryPopover } from './EntryHistoryPopover'
import { SourceNoticeIcon } from './SourceNoticeIcon'
import { factsErrorKey, type PcScope } from './useProjectFacts'
import type { FactItem } from './useProjectFacts'

/**
 * POO-261 D13: the facts page's detail — an ENTRY's full text with its
 * source line, provenance (留痕) rows and the action area (编辑 / 历史 /
 * 归档 / 删除 / 恢复, confirm-asked where destructive), or a fact-source
 * FILE's detail (marker, 在文件页查看, 下载). Archived entries are
 * read-only (拍板点 4): only 取消归档 or 删除 remain. Every write carries
 * `expectedRevision`; a 409 surfaces the shared conflict copy and re-pulls
 * the detail instead of overwriting anyone.
 */

export interface FactDetailPanelProps {
  scope: PcScope
  /** The selected list row; null renders nothing (the pane decides). */
  selection: FactItem | null
  /** True renders the create editor instead of a detail body. */
  createMode?: boolean
  /** Compact mode: the back-to-list exit above the detail. */
  onBack?: () => void
  /** Wide mode: dismiss the detail column. */
  onClose?: () => void
  /** After any entry mutation/create: the pane re-syncs its list. */
  onChanged: () => void
  /** Create mode only: the saved entry — the pane swaps the editor out for
   * the new detail. */
  onCreated?: (entry: PcEntryDto) => void
  /** 「在文件页查看」 — POO-328 D8: stays on the merged files page (type 文件
   * + highlight). The SOURCE file's id rides along when the detail knows it
   * (the asset face's own file, the entry's asset source), so the host can
   * highlight that row. */
  onOpenInFiles: (assetId?: string) => void
  /** POO-358 (POL-379 rule 15): false renders the PURE READING face — the
   * edit / archive / trash / restore / version-restore buttons all hide.
   * Default true (hostless usages keep the old behavior). */
  canWrite?: boolean
  /** POO-358 (PFC-09, review round 2 必改 2): classifies a write failure for
   * the host — a `pc_forbidden` invalidates the host's shared capability
   * store and AWAITS the refreshed answer: the precise policy copy key when
   * the new verdict says member+!canShare on a writable space, else the
   * caller's shared table copy. */
  onWriteForbidden?: (error: unknown) => Promise<string>
}

export function FactDetailPanel({ scope, selection, createMode = false, onBack, onClose, onChanged, onCreated, onOpenInFiles, canWrite = true, onWriteForbidden }: FactDetailPanelProps) {
  const { t } = useTranslation()
  const { requestConfirm, confirmElement } = useConfirmDialog()

  const [entry, setEntry] = React.useState<PcEntryDto | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [errorKey, setErrorKey] = React.useState<string | null>(null)
  const [editing, setEditing] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [historyOpen, setHistoryOpen] = React.useState(false)
  const [sourceAsset, setSourceAsset] = React.useState<PcAssetDto | null>(null)
  const [downloading, setDownloading] = React.useState(false)

  const entryId = selection?.kind === 'entry' ? selection.entry.id : null
  const selectionRef = React.useRef(selection)
  selectionRef.current = selection

  // The full entry rides pcGetEntry — the list row only carries the summary.
  // `isCancelled` lets the selection effect abandon an in-flight fetch (F10):
  // a fast selection switch must not let the slower answer overwrite the new
  // selection's state (same guard as the sourceAsset effect below).
  const loadEntry = React.useCallback(async (targetId: string, isCancelled?: () => boolean) => {
    setLoading(true)
    setErrorKey(null)
    try {
      const response = await window.electronAPI.pcGetEntry({
        workspaceId: scope.workspaceId,
        productSpaceId: scope.productSpaceId,
        projectId: scope.projectId,
        entryId: targetId,
      })
      if (isCancelled?.()) return
      setEntry(response.entry)
      setEditing(false)
    } catch (error) {
      if (isCancelled?.()) return
      setEntry(null)
      setErrorKey(factsErrorKey(error))
    } finally {
      if (!isCancelled?.()) setLoading(false)
    }
  }, [scope.workspaceId, scope.productSpaceId, scope.projectId])

  React.useEffect(() => {
    setEntry(null)
    setEditing(false)
    setHistoryOpen(false)
    setSourceAsset(null)
    setErrorKey(null)
    if (!entryId) return
    // POO-261 review fix (F10): a stale pcGetEntry answer for a PREVIOUS
    // selection must not land after the selection changed.
    let cancelled = false
    void loadEntry(entryId, () => cancelled)
    return () => { cancelled = true }
  }, [entryId, loadEntry])

  // Resolve the source file's NAME (the wire source carries only id+version).
  React.useEffect(() => {
    if (!entry || entry.source?.kind !== 'asset') return
    let cancelled = false
    window.electronAPI.pcGetAsset({
      workspaceId: scope.workspaceId,
      productSpaceId: scope.productSpaceId,
      projectId: scope.projectId,
      assetId: entry.source.assetId,
    }).then((response) => {
      if (!cancelled) setSourceAsset(response.asset)
    }).catch(() => {
      if (!cancelled) setSourceAsset(null) // deleted source: the notice icon already says so
    })
    return () => { cancelled = true }
  }, [entry, scope.workspaceId, scope.productSpaceId, scope.projectId])

  /** POO-358: the failure copy for THIS panel's writes — the host's
   * refreshed-answer classifier (precise manager-only copy + capability
   * refresh) when wired, else the shared facts table. The 409 exit keeps its
   * dedicated flow. */
  const writeErrorCopy = async (error: unknown): Promise<string> => {
    if (onWriteForbidden) return onWriteForbidden(error)
    return factsErrorKey(error)
  }

  /** Shared write wrapper: busy flag, refreshed detail, re-synced list, and
   * the 409 exit (re-pull the truth instead of overwriting anyone). */
  const withWrite = async (write: () => Promise<PcEntryDto>): Promise<boolean> => {
    if (busy) return false
    setBusy(true)
    try {
      const updated = await write()
      setEntry(updated)
      setEditing(false)
      onChanged()
      return true
    } catch (error) {
      if (factsErrorKey(error) === 'projectContext.errors.entryRevisionConflict') {
        toast.error(t('projectContext.errors.entryRevisionConflict'))
        if (entryId) void loadEntry(entryId)
      } else {
        toast.error(t(await writeErrorCopy(error)))
      }
      return false
    } finally {
      setBusy(false)
    }
  }

  const handleArchive = () => {
    if (!entry) return
    const current = entry
    void withWrite(() => window.electronAPI.pcArchiveEntry({
      workspaceId: scope.workspaceId,
      productSpaceId: scope.productSpaceId,
      projectId: scope.projectId,
      entryId: current.id,
      input: { expectedRevision: current.revision },
    }).then((response) => response.entry))
      .then((ok) => { if (ok) toast.success(t('projectContext.toast.entryArchived')) })
  }

  const handleUnarchive = () => {
    if (!entry) return
    void withWrite(() => window.electronAPI.pcUnarchiveEntry({
      workspaceId: scope.workspaceId,
      productSpaceId: scope.productSpaceId,
      projectId: scope.projectId,
      entryId: entry.id,
      input: { expectedRevision: entry.revision },
    }).then((response) => response.entry))
      .then((ok) => { if (ok) toast.success(t('projectContext.toast.entryUnarchived')) })
  }

  // Destructive move to trash: the explicit second ask names the entry and
  // the retention semantics before anything is sent.
  const handleDelete = () => {
    if (!entry) return
    const current = entry
    void requestConfirm({
      testId: 'pc-entry-delete-confirm',
      title: t('projectContext.entryDelete.title', { title: current.title }),
      description: t('projectContext.entryDelete.description'),
      confirmLabel: t('projectContext.entryDelete.confirm'),
      cancelLabel: t('projectContext.entry.cancel'),
      onConfirm: async () => {
        try {
          const response = await window.electronAPI.pcDeleteEntry({
            workspaceId: scope.workspaceId,
            productSpaceId: scope.productSpaceId,
            projectId: scope.projectId,
            entryId: current.id,
            input: { expectedRevision: current.revision },
          })
          setEntry(response.entry)
          onChanged()
          toast.success(t('projectContext.toast.trashed'))
        } catch (error) {
          throw new Error(t(await writeErrorCopy(error)))
        }
      },
    })
  }

  // Out of the trash back to preTrashStatus: the second ask names the entry.
  const handleRestore = () => {
    if (!entry) return
    const current = entry
    void requestConfirm({
      testId: 'pc-entry-restore-confirm',
      title: t('projectContext.entryRestore.title', { title: current.title }),
      description: t('projectContext.entryRestore.description'),
      confirmLabel: t('projectContext.trash.restore'),
      cancelLabel: t('projectContext.entry.cancel'),
      destructive: false,
      onConfirm: async () => {
        try {
          const response = await window.electronAPI.pcRestoreEntry({
            workspaceId: scope.workspaceId,
            productSpaceId: scope.productSpaceId,
            projectId: scope.projectId,
            entryId: current.id,
            input: { expectedRevision: current.revision },
          })
          setEntry(response.entry)
          onChanged()
          toast.success(t('projectContext.toast.restored', { name: current.title }))
        } catch (error) {
          throw new Error(t(await writeErrorCopy(error)))
        }
      },
    })
  }

  const handleDownloadAsset = (asset: PcAssetDto) => {
    if (downloading) return
    setDownloading(true)
    void (async () => {
      try {
        const homeDir = await window.electronAPI.getHomeDir()
        const safeName = asset.name.replace(/[/\\:]+/g, '_')
        const targetPath = `${homeDir.replace(/\/+$/, '')}/Downloads/${safeName}`
        const result = await window.electronAPI.pcDownloadAsset({
          workspaceId: scope.workspaceId,
          productSpaceId: scope.productSpaceId,
          projectId: scope.projectId,
          assetId: asset.id,
          targetPath,
        })
        toast.success(t('projectContext.toast.downloaded', { name: basenameOfPath(result.savedPath) }), {
          action: {
            label: t('projectContext.toast.reveal'),
            onClick: () => void window.electronAPI.showInFolder(result.savedPath),
          },
        })
      } catch (error) {
        toast.error(t(factsErrorKey(error)))
      } finally {
        setDownloading(false)
      }
    })()
  }

  /* ---------------- create mode ---------------- */

  if (createMode) {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="pc-fact-detail-create">
        {(onBack || onClose) && (
          <div className="flex items-center gap-1 pb-1">
            {onBack && <BackButton onClick={onBack} />}
            <div className="flex-1" />
            {onClose && <CloseButton onClick={onClose} />}
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto pr-1">
          <EntryEditor
            scope={scope}
            entry={null}
            onSaved={(created) => {
              // The pane swaps the editor out for the new entry's detail and
              // re-syncs the list (handleCreated owns the refresh — no double
              // fetch here).
              onCreated?.(created)
            }}
            // POO-261 review fix (F11): compact mode passes only onBack — the
            // cancel exit must not be a dead button there.
            onCancel={() => (onClose ?? onBack)?.()}
            // POO-358 review round 4 (缺陷 1+2): the CREATE save rides the
            // same refreshed-answer classifier as every other write — a
            // policy-refused save shows the judged copy here and the page
            // behind flips read-only via the store's write-through.
            onWriteForbidden={onWriteForbidden}
          />
        </div>
        {confirmElement}
      </div>
    )
  }

  if (!selection) return null

  /* ---------------- file-fact detail ---------------- */

  if (selection.kind === 'asset') {
    const { asset, markedByName, markedAt } = selection
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="pc-fact-detail" data-detail-kind="asset">
        <div className="flex items-center gap-1">
          {onBack && <BackButton onClick={onBack} />}
          <SourceNoticeIconSpacer />
          <h3 className="m-0 min-w-0 flex-1 truncate text-[14px] font-medium text-foreground" title={asset.name} data-testid="pc-fact-detail-title">
            {asset.name}
          </h3>
          {onClose && <CloseButton onClick={onClose} />}
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
          <p className="m-0 text-[12px] text-muted-foreground" data-testid="pc-fact-detail-markedby">
            {t('projectContext.facts.markedBy', { name: markedByName ?? asset.uploaderDisplayName ?? asset.uploaderUserId })}
            <span aria-hidden="true"> · </span>
            {formatAssetDate(markedAt)}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              className="h-8 gap-1.5 px-3 text-[12px]"
              onClick={() => onOpenInFiles(asset.id)}
              data-testid="pc-fact-detail-view-in-files"
            >
              <FolderClosed className="h-3.5 w-3.5" aria-hidden="true" />
              {t('projectContext.entry.viewInFiles')}
            </Button>
            <Button
              variant="outline"
              className="h-8 gap-1.5 px-3 text-[12px]"
              onClick={() => handleDownloadAsset(asset)}
              disabled={downloading}
              data-testid="pc-fact-detail-download"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              {t('projectContext.actions.download')}
            </Button>
          </div>
        </div>
        {confirmElement}
      </div>
    )
  }

  /* ---------------- entry detail ---------------- */

  const current = entry ?? selection.entry

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="pc-fact-detail" data-detail-kind="entry" data-status={current.status}>
      <div className="flex items-center gap-1.5">
        {onBack && <BackButton onClick={onBack} />}
        {current.sourceNotice && <SourceNoticeIcon notice={current.sourceNotice} className="mt-0.5" />}
        <h3 className="m-0 min-w-0 flex-1 truncate text-[14px] font-medium text-foreground" title={current.title} data-testid="pc-fact-detail-title">
          {current.title}
        </h3>
        {onClose && <CloseButton onClick={onClose} />}
      </div>

      {loading && (
        <p className="m-0 py-6 text-center text-[13px] text-muted-foreground" role="status" data-testid="pc-fact-detail-loading">
          {t('projectContext.facts.loading')}
        </p>
      )}
      {!loading && errorKey && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-[12px] text-destructive" role="alert" data-testid="pc-fact-detail-error">
          <span className="flex-1">{t(errorKey)}</span>
          <Button variant="ghost" className="h-6 px-2 text-[12px] text-destructive" onClick={() => void loadEntry(current.id)} data-testid="pc-fact-detail-retry">
            {t('projectContext.library.retry')}
          </Button>
        </div>
      )}

      {!loading && editing && entry && (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pr-1">
          <EntryEditor
            scope={scope}
            entry={entry}
            onSaved={(updated) => {
              setEntry(updated)
              onChanged()
            }}
            onCancel={() => setEditing(false)}
          />
        </div>
      )}

      {!loading && !editing && (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
          {/* Source line (来源行). */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-muted-foreground" data-testid="pc-fact-detail-source">
            {current.source === null ? (
              <span>{t('projectContext.entry.sourceEmpty')}</span>
            ) : current.source.kind === 'session' ? (
              <span>{t('projectContext.entry.sourceFromSession', { title: current.source.title ?? '' })}</span>
            ) : current.source.kind === 'connector' ? (
              /* POO-486: connector placeholder — the note names the bundle,
                  the back-link opens the source doc in the system browser. */
              <>
                <span>{current.source.note?.trim() ? current.source.note.trim() : t('projectContext.entry.sourceFromConnector')}</span>
                <a
                  href={current.source.url}
                  target="_blank"
                  rel="noreferrer"
                  className="cursor-pointer font-medium text-accent underline underline-offset-2 hover:text-accent/80"
                  data-testid="pc-fact-detail-view-in-source"
                >
                  {t('projectContext.entry.viewInSource')}
                </a>
              </>
            ) : (
              <>
                <span className="min-w-0 truncate">
                  {sourceAsset
                    ? t('projectContext.entry.sourceFileVersion', { name: sourceAsset.name, version: current.source.version })
                    : t('projectContext.entry.sourceFromFile', { name: `#${current.source.assetId.slice(0, 8)}` })}
                </span>
                {sourceAsset && (
                  <button
                    type="button"
                    onClick={() => onOpenInFiles(sourceAsset.id)}
                    className="cursor-pointer border-0 bg-transparent p-0 font-medium text-accent underline underline-offset-2 hover:text-accent/80"
                    data-testid="pc-fact-detail-view-in-files"
                  >
                    {t('projectContext.entry.viewInFiles')}
                  </button>
                )}
              </>
            )}
          </div>

          {/* Full body. */}
          {entry?.body ? (
            <p className="m-0 whitespace-pre-wrap break-words text-[13px] leading-[1.7] text-foreground" data-testid="pc-fact-detail-body">
              {entry.body}
            </p>
          ) : (
            <p className="m-0 text-[13px] text-muted-foreground" data-testid="pc-fact-detail-body-preview">
              {current.bodyPreview}
            </p>
          )}

          {/* 拍板点 4: archived entries are read-only — say so where the edit
              button would otherwise be. */}
          {current.status === 'archived' && (
            <p className="m-0 rounded-xl bg-foreground/[0.04] px-3 py-2 text-[12px] text-muted-foreground" data-testid="pc-fact-detail-readonly">
              {t('projectContext.entry.archivedReadOnly')}
            </p>
          )}

          {/* Provenance rows (留痕, Spec 规则 14) — shown by status. */}
          <div className="flex flex-col gap-0.5 text-[11px] text-muted-foreground" data-testid="pc-fact-detail-audit">
            <span>
              {t('projectContext.entry.createdBy', { name: current.createdByName ?? current.createdById })}
              <span aria-hidden="true"> · </span>
              {formatAssetDate(current.createdAt)}
            </span>
            {(current.lastEditedById || current.lastEditedAt) && (
              <span>
                {t('projectContext.entry.lastEditedBy', { name: current.lastEditedByName ?? current.lastEditedById ?? (current.createdByName ?? current.createdById) })}
                <span aria-hidden="true"> · </span>
                {formatAssetDate(current.lastEditedAt || current.createdAt)}
              </span>
            )}
            {current.archivedAt && (
              <span>
                {t('projectContext.entry.archivedBy', { name: current.archivedByName ?? current.archivedById ?? '' })}
                <span aria-hidden="true"> · </span>
                {formatAssetDate(current.archivedAt)}
              </span>
            )}
            {current.status === 'trashed' && (
              <span>
                {current.deletedByName ? t('projectContext.entry.deletedBy', { name: current.deletedByName }) : null}
                {current.trashedAt ? (
                  <>
                    {(current.deletedByName ? <span aria-hidden="true"> · </span> : null)}
                    {formatAssetDate(current.trashedAt)}
                  </>
                ) : null}
              </span>
            )}
            {current.status === 'trashed' && current.trashExpiresAt && (
              <span>{t('projectContext.trash.expires', { date: formatAssetDate(current.trashExpiresAt) })}</span>
            )}
          </div>

          {/* Action area. POO-358 (rule 15): a read-only member keeps ONLY
              the history reader — edit/archive/unarchive/delete/restore all
              hide; the version history stays browsable without its restore
              buttons (canWrite into EntryHistoryPopover). */}
          <div className="flex flex-wrap items-center gap-2 pb-1">
            {canWrite && current.status === 'active' && entry && (
              <>
                <Button
                  variant="outline"
                  className="h-8 gap-1.5 px-3 text-[12px]"
                  onClick={() => setEditing(true)}
                  disabled={busy}
                  data-testid="pc-fact-detail-edit"
                >
                  <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('projectContext.entry.edit')}
                </Button>
                <Button
                  variant="outline"
                  className="h-8 gap-1.5 px-3 text-[12px]"
                  onClick={() => setHistoryOpen(true)}
                  disabled={busy}
                  data-testid="pc-fact-detail-history"
                >
                  <History className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('projectContext.entry.history')}
                </Button>
                <Button
                  variant="outline"
                  className="h-8 gap-1.5 px-3 text-[12px]"
                  onClick={handleArchive}
                  disabled={busy}
                  data-testid="pc-fact-detail-archive"
                >
                  <Archive className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('projectContext.actions.archive')}
                </Button>
              </>
            )}
            {!canWrite && current.status === 'active' && entry && (
              <Button
                variant="outline"
                className="h-8 gap-1.5 px-3 text-[12px]"
                onClick={() => setHistoryOpen(true)}
                disabled={busy}
                data-testid="pc-fact-detail-history"
              >
                <History className="h-3.5 w-3.5" aria-hidden="true" />
                {t('projectContext.entry.history')}
              </Button>
            )}
            {canWrite && current.status === 'archived' && (
              <>
                <Button
                  variant="outline"
                  className="h-8 gap-1.5 px-3 text-[12px]"
                  onClick={handleUnarchive}
                  disabled={busy}
                  data-testid="pc-fact-detail-unarchive"
                >
                  <ArchiveRestore className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('projectContext.actions.unarchive')}
                </Button>
              </>
            )}
            {canWrite && (current.status === 'active' || current.status === 'archived') && (
              <Button
                variant="outline"
                className="h-8 gap-1.5 px-3 text-[12px] text-destructive hover:text-destructive"
                onClick={handleDelete}
                disabled={busy}
                data-testid="pc-fact-detail-delete"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                {t('projectContext.actions.delete')}
              </Button>
            )}
            {canWrite && current.status === 'trashed' && (
              <Button
                variant="outline"
                className="h-8 gap-1.5 px-3 text-[12px]"
                onClick={handleRestore}
                disabled={busy}
                data-testid="pc-fact-detail-restore"
              >
                <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                {t('projectContext.trash.restore')}
              </Button>
            )}
          </div>
        </div>
      )}

      {historyOpen && entry && (
        <EntryHistoryPopover
          scope={scope}
          entry={entry}
          canWrite={canWrite}
          onClose={() => setHistoryOpen(false)}
          onRestored={(updated) => {
            setEntry(updated)
            onChanged()
          }}
        />
      )}

      {confirmElement}
    </div>
  )
}

function BackButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation()
  return (
    <Button
      variant="ghost"
      className="h-7 shrink-0 gap-1 px-2 text-[12px] text-muted-foreground"
      onClick={onClick}
      data-testid="pc-fact-detail-back"
    >
      <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
      {t('projectContext.facts.backToList')}
    </Button>
  )
}

function CloseButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={t('common.cancel')}
      className="shrink-0 rounded-lg p-1 text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground"
      data-testid="pc-fact-detail-close"
    >
      <X className="h-4 w-4" />
    </button>
  )
}

/** Keeps the asset-detail title aligned with the entry-detail title (which
 * reserves space for the notice icon). */
function SourceNoticeIconSpacer() {
  return <span className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
}
