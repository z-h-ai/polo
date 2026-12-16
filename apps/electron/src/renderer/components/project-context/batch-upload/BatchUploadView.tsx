import * as React from 'react'
import { useTranslation } from 'react-i18next'
import * as Icons from 'lucide-react'
import { PC_BATCH_SUBMIT_MAX } from '@polo-ai/shared/protocol'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { formatAssetBytes } from '../asset-upload-prep'
import { formatElapsedSeconds, uploadCopyInterpolation, useElapsedSeconds } from '../AssetUploadDialog'
import { fileCopyInterpolation } from '../project-failure-copy'
import type { BatchUploadController, BatchUploadEntry } from './useBatchUpload'

/**
 * The batch checklist view (POO-210, decision D4): every scanned entry with
 * its selection box, exclusion reason, editable upload name and per-entry
 * outcome. The whole list moves through three phases — review → uploading →
 * settled — driven entirely by the `BatchUploadController` the dialog owns.
 *
 * Rendering cap: the scan ceiling (5000) is an ingestion budget, not a DOM
 * budget, so the list shows at most the first PC_BATCH_VIEW_RENDER_MAX rows
 * and states the overflow instead of freezing the dialog.
 */

const PC_BATCH_VIEW_RENDER_MAX = 1000

/** The stable exclusion vocabulary → copy key (never renamed wire values). */
function exclusionReasonKey(reason: BatchUploadEntry['reason']): string {
  return `projectContext.upload.batch.reason.${reason}`
}

function EntryStatusBadge({ entry }: { entry: BatchUploadEntry }) {
  const { t } = useTranslation()
  if (entry.status === 'uploading') {
    // POO-385 review F10: the throttled engine tap drives a live percent —
    // shown only once a first event named this row's total (before that the
    // bare spinner keeps the 「正在上传」 semantics, never a fabricated 0%).
    const percent = entry.totalBytes !== undefined && entry.totalBytes > 0
      ? Math.floor(Math.min(1, (entry.sentBytes ?? 0) / entry.totalBytes) * 100)
      : null
    return (
      <span
        className="inline-flex items-center gap-1 text-muted-foreground"
        data-testid="pc-batch-entry-status"
        data-status="uploading"
      >
        <Icons.Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        {percent !== null && (
          <span className="tabular-nums text-[11px]" data-testid="pc-batch-entry-progress">
            {percent}%
          </span>
        )}
      </span>
    )
  }
  if (entry.status === 'success') {
    return <Icons.Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" data-testid="pc-batch-entry-status" data-status="success" />
  }
  if (entry.status === 'failed') {
    return <Icons.X className="h-3.5 w-3.5 text-destructive" aria-hidden="true" data-testid="pc-batch-entry-status" data-status="failed" />
  }
  // A cancel is the user's own stop — neutral face, never the failure ✗.
  if (entry.status === 'cancelled') {
    return (
      <Icons.CircleSlash
        className="h-3.5 w-3.5 text-muted-foreground"
        aria-label={t('projectContext.upload.batch.cancelled')}
        data-testid="pc-batch-entry-status"
        data-status="cancelled"
      />
    )
  }
  return (
    <span
      className="inline-block h-2 w-2 rounded-full border border-border"
      aria-hidden="true"
      data-testid="pc-batch-entry-status"
      data-status="pending"
      title={t('projectContext.upload.batch.pending')}
    />
  )
}

interface BatchUploadViewProps {
  controller: BatchUploadController
  onBack: () => void
  onClose: () => void
  /** POO-383 (PFR-51): the ceiling the oversized copy interpolates. */
  maxUploadBytes: number
}

export function BatchUploadView({ controller, onBack, onClose, maxUploadBytes }: BatchUploadViewProps) {
  const { t } = useTranslation()
  const {
    phase, sourceKind, sourceLabel, entries, truncated, defaultedDown, scanning,
    sourceNote, uploading, settled,
    selectedCount, selectedBytes, doneCount, failedCount, cancelledCount,
    toggleEntry, toggleAllCheckable, renameEntry, setSourceNote,
    startUpload, cancelUpload, retryFailed,
  } = controller

  const visibleEntries = entries.slice(0, PC_BATCH_VIEW_RENDER_MAX)
  const hiddenCount = entries.length - visibleEntries.length
  const canStart = selectedCount > 0 && !uploading
  // The batch upload is a serial queue of single RPCs with no wire progress —
  // the ticking clock is what tells 「慢」 from 「卡死」.
  const uploadElapsed = useElapsedSeconds(uploading)

  if (scanning) {
    return (
      <div className="flex min-h-[220px] flex-col items-center justify-center gap-2" data-testid="pc-batch-scanning">
        <Icons.Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-hidden="true" />
        <p className="text-[13px] text-muted-foreground" role="status">
          {t(sourceKind === 'zip' ? 'projectContext.upload.batch.unpacking' : 'projectContext.upload.batch.scanning')}
        </p>
      </div>
    )
  }

  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="pc-batch-view" data-phase={phase}>
      {/* Source summary */}
      <div className="flex items-center justify-between gap-2 rounded-[10px] border border-border bg-foreground/[0.02] px-3 py-2 text-[12px]">
        <div className="flex min-w-0 flex-col" data-testid="pc-batch-summary">
          <span className="truncate font-medium text-foreground" title={sourceLabel || undefined}>
            {sourceLabel || t('projectContext.upload.batch.filesSource')}
          </span>
          <span className="text-muted-foreground">
            {t('projectContext.upload.batch.summary', {
              total: entries.length,
              selected: selectedCount,
            })}
            {selectedBytes > 0 && ` · ${formatAssetBytes(t, selectedBytes)}`}
          </span>
        </div>
        {!uploading && (
          <Button
            type="button"
            variant="ghost"
            className="h-7 shrink-0 px-2 text-[12px]"
            onClick={onBack}
            data-testid="pc-batch-back"
          >
            <Icons.ChevronLeft className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {t('projectContext.upload.batch.back')}
          </Button>
        )}
      </div>

      {(truncated || defaultedDown || hiddenCount > 0) && !uploading && (
        <p className="text-[12px] text-amber-600" role="status" data-testid="pc-batch-budget-note">
          {truncated && t('projectContext.upload.batch.truncated')}
          {truncated && (defaultedDown || hiddenCount > 0) && ' '}
          {defaultedDown && t('projectContext.upload.batch.submitCapped', { max: PC_BATCH_SUBMIT_MAX })}
          {defaultedDown && hiddenCount > 0 && ' '}
          {hiddenCount > 0 && t('projectContext.upload.batch.renderCapped', { count: hiddenCount })}
        </p>
      )}

      {/* The checklist */}
      <div
        className="flex max-h-[320px] min-h-[120px] flex-col overflow-y-auto rounded-[10px] border border-border"
        data-testid="pc-batch-list"
      >
        <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-border bg-background px-3 py-1.5 text-[11px] text-muted-foreground">
          <button
            type="button"
            className="text-[11px] text-muted-foreground hover:text-foreground"
            onClick={() => toggleAllCheckable(true)}
            disabled={uploading}
            data-testid="pc-batch-select-all"
          >
            {t('projectContext.upload.batch.selectAll')}
          </button>
          <span aria-hidden="true">·</span>
          <button
            type="button"
            className="text-[11px] text-muted-foreground hover:text-foreground"
            onClick={() => toggleAllCheckable(false)}
            disabled={uploading}
            data-testid="pc-batch-select-none"
          >
            {t('projectContext.upload.batch.selectNone')}
          </button>
        </div>
        {visibleEntries.map((entry) => {
          const blocked = !entry.checkable
          return (
            <div
              key={entry.entryId}
              className={cn(
                'flex items-center gap-2 border-b border-border/60 px-3 py-1.5 last:border-b-0',
                blocked && 'bg-foreground/[0.02] opacity-60',
              )}
              data-testid="pc-batch-entry"
              data-status={entry.status}
              data-included={entry.checkable}
            >
              <input
                type="checkbox"
                checked={entry.selected}
                disabled={blocked || uploading || entry.status === 'success'}
                onChange={() => toggleEntry(entry.entryId)}
                className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                aria-label={entry.displayName}
                data-testid="pc-batch-entry-check"
              />
              <div className="flex min-w-0 flex-1 flex-col">
                {blocked ? (
                  <span className="truncate text-[12px] text-muted-foreground" title={entry.sourcePath}>
                    {entry.displayName}
                  </span>
                ) : (
                  <input
                    value={entry.displayName}
                    onChange={(event) => renameEntry(entry.entryId, event.target.value)}
                    disabled={uploading || entry.status === 'success'}
                    maxLength={512}
                    className="w-full truncate rounded-sm bg-transparent text-[12px] text-foreground outline-none hover:bg-foreground/5 focus:bg-foreground/5"
                    title={entry.sourcePath}
                    aria-label={t('projectContext.upload.batch.entryName')}
                    data-testid="pc-batch-entry-name"
                  />
                )}
                {blocked && entry.reason && (
                  <span className="text-[11px] text-muted-foreground" data-testid="pc-batch-entry-reason">
                    {t(exclusionReasonKey(entry.reason))}
                  </span>
                )}
                {entry.status === 'failed' && entry.errorKey && (
                  <span className="text-[11px] text-destructive" data-testid="pc-batch-entry-error">
                    {t(entry.errorKey, { ...uploadCopyInterpolation(t, maxUploadBytes), ...fileCopyInterpolation(entry.displayName) })}
                  </span>
                )}
                {entry.status === 'cancelled' && (
                  <span className="text-[11px] text-muted-foreground" data-testid="pc-batch-entry-cancelled">
                    {t('projectContext.upload.batch.cancelled')}
                  </span>
                )}
              </div>
              <span className="shrink-0 text-[11px] text-muted-foreground" data-testid="pc-batch-entry-size">
                {entry.sizeBytes === null ? '—' : formatAssetBytes(t, entry.sizeBytes)}
              </span>
              <EntryStatusBadge entry={entry} />
            </div>
          )
        })}
      </div>

      {/* Batch-wide source note (D3b) — POO-261 dropped the batch tags. */}
      {(phase === 'review' || phase === 'uploading') && (
        <label className="flex flex-col gap-1">
          <span className="text-[12px] font-medium text-foreground-80">{t('projectContext.upload.source')}</span>
          <Input
            value={sourceNote}
            onChange={(event) => setSourceNote(event.target.value)}
            disabled={uploading}
            placeholder={t('projectContext.upload.batch.sourcePlaceholder', { source: sourceLabel || t('projectContext.upload.batch.filesSource') })}
            maxLength={512}
            data-testid="pc-batch-source"
          />
        </label>
      )}

      {/* Footer: phase-specific actions */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-[12px] text-muted-foreground" role="status" data-testid="pc-batch-progress">
          {uploading && (
            <>
              <Icons.Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
              <span className="truncate">
                {t('projectContext.upload.batch.progress', { done: doneCount, total: doneCount + selectedCount })}
              </span>
              {uploadElapsed > 0 && (
                <span className="shrink-0 tabular-nums">
                  {t('projectContext.upload.elapsed', { time: formatElapsedSeconds(uploadElapsed) })}
                </span>
              )}
            </>
          )}
          {settled && (
            <span className="truncate">
              {cancelledCount > 0
                ? t('projectContext.upload.batch.settledCancelled', { succeeded: doneCount - failedCount, failed: failedCount, cancelled: cancelledCount })
                : t('projectContext.upload.batch.settled', { succeeded: doneCount - failedCount, failed: failedCount })}
            </span>
          )}
        </div>
        <div className="flex shrink-0 gap-2">
          {uploading && (
            <Button type="button" variant="outline" onClick={cancelUpload} data-testid="pc-batch-cancel">
              {t('projectContext.upload.batch.cancelUpload')}
            </Button>
          )}
          {settled && failedCount > 0 && (
            <Button type="button" variant="outline" onClick={retryFailed} data-testid="pc-batch-retry">
              {t('projectContext.upload.batch.retryFailed', { count: failedCount })}
            </Button>
          )}
          {settled ? (
            <Button type="button" onClick={onClose} data-testid="pc-batch-done">
              {t('projectContext.upload.batch.done')}
            </Button>
          ) : (
            !uploading && (
              <Button type="button" disabled={!canStart} onClick={startUpload} data-testid="pc-batch-start">
                {t('projectContext.upload.batch.start', { count: selectedCount })}
              </Button>
            )
          )}
        </div>
      </div>
    </div>
  )
}
