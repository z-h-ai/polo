/**
 * POO-450 (U9, 定案 R-C): the ≥2-place review checklist the quiet header
 * marker opens (点开=清单). Every place ships CHECKED (勾着的保留); the rows
 * show the localized position label and the 旧 → 新 pair with only the
 * changed words colored; a row click reveals that place in the document
 * (highlight + scroll through the viewer adapters). 「撤销未勾选的（n）」 is
 * grey at n=0, 「全部撤销」 restores everything, 「没问题」 collapses and
 * clears the highlight without touching the file.
 *
 * One undo is ONE `applyEdits` batch (reason 'undo') — when some rows no
 * longer match (后来又改过) the outcome maps back through the op `point`s
 * and the failed rows explain inline. >12 rows scroll inside the panel (the
 * cap is 60% of the file area's height).
 */

import { useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, RotateCcw, Undo2, X } from 'lucide-react'
import type { FileEditChangeRecord } from '@polo-ai/shared/protocol'
import {
  canInvertChangeRecord,
  changeNotDoneReasonLabel,
  formatChangeLocate,
  splitDiffParts,
} from './ai-change-model'
import type { ChangeLocateTranslate } from './ai-change-model'
import type { UndoOutcome } from './ai-change-undo'
import { cn } from '@/lib/utils'

/** Rows beyond this scroll inside the panel (plan 接口 F). */
export const AI_REVIEW_PANEL_MAX_ROWS = 12
/** The list's height cap as a fraction of the file area (plan 接口 F). */
export const AI_REVIEW_PANEL_MAX_HEIGHT_FRACTION = 0.6

/** The 新 side's changed-middle marker (same visual as the compare panel). */
function ChangedSpan({ text }: { text: string }) {
  if (!text) return null
  return (
    <span
      data-file-editor-ai-diff=""
      className="rounded-[2px] bg-[rgba(250,204,21,0.4)] px-0.5 outline-1 outline-[rgba(202,138,4,0.55)]"
    >
      {text}
    </span>
  )
}

export interface AiReviewPanelProps {
  /** The ACTIVE (not undone) records, display order. */
  records: readonly FileEditChangeRecord[]
  /** The ‹ › / reveal position (0-based). */
  activeIndex: number
  onReveal: (index: number) => void
  /** The batch undo — resolves the outcome so rows can explain failures. */
  onUndo: (records: readonly FileEditChangeRecord[]) => Promise<UndoOutcome>
  /** 没问题 — collapse + clear the highlight. */
  onDismiss: () => void
  /** The file area height, for the 60% scroll cap (null = 480px default). */
  areaHeight?: number | null
  onPauseChange?: (paused: boolean) => void
  className?: string
}

export function AiReviewPanel({
  records,
  activeIndex,
  onReveal,
  onUndo,
  onDismiss,
  areaHeight,
  onPauseChange,
  className,
}: AiReviewPanelProps) {
  const { t } = useTranslation()
  // 打开时每一处都勾着 — track the UNCHECKED ids (default = none unchecked).
  const [uncheckedIds, setUncheckedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [notDoneIds, setNotDoneIds] = useState<ReadonlySet<string>>(() => new Set())
  const [undoError, setUndoError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const pauseRef = useRef(onPauseChange)
  pauseRef.current = onPauseChange
  const reportPause = useCallback((paused: boolean) => {
    pauseRef.current?.(paused)
  }, [])

  const translate = useCallback<ChangeLocateTranslate>((key, values) => t(key, values), [t])

  const uncheckedCount = useMemo(
    () => records.filter((record) => uncheckedIds.has(record.id)).length,
    [records, uncheckedIds],
  )
  const invertibleCount = useMemo(
    () => records.filter((record) => canInvertChangeRecord(record)).length,
    [records],
  )
  const maxHeight = Math.max(200, Math.floor((areaHeight ?? 480) * AI_REVIEW_PANEL_MAX_HEIGHT_FRACTION))

  const toggle = useCallback((record: FileEditChangeRecord) => {
    if (!canInvertChangeRecord(record)) return
    setUncheckedIds((current) => {
      const next = new Set(current)
      if (next.has(record.id)) next.delete(record.id)
      else next.add(record.id)
      return next
    })
  }, [])

  const runUndo = useCallback(async (targets: readonly FileEditChangeRecord[]) => {
    if (busy || targets.length === 0) return
    setBusy(true)
    setUndoError(null)
    try {
      const outcome = await onUndo(targets)
      if (outcome.status === 'failed') {
        setUndoError(t('fileEditor.undo.failed'))
        return
      }
      // Rows the engine could not restore explain themselves inline.
      const failed = new Set(outcome.notDone.map((entry) => entry.point).filter((point): point is string => typeof point === 'string'))
      setNotDoneIds(failed)
    } finally {
      setBusy(false)
    }
  }, [busy, onUndo, t])

  const undoSelected = useCallback(() => {
    const targets = records.filter((record) => uncheckedIds.has(record.id) && canInvertChangeRecord(record))
    void runUndo(targets)
  }, [records, uncheckedIds, runUndo])

  const undoAll = useCallback(() => {
    const targets = records.filter((record) => canInvertChangeRecord(record))
    void runUndo(targets)
  }, [records, runUndo])

  const listScrolls = records.length > AI_REVIEW_PANEL_MAX_ROWS

  return (
    <div
      data-file-editor-ai-card=""
      data-testid="file-editor-ai-review-panel"
      className={cn(
        'pointer-events-auto flex w-[440px] max-w-full flex-col rounded-lg border bg-popover text-popover-foreground shadow-strong',
        className ?? '',
      )}
      onPointerEnter={() => reportPause(true)}
      onPointerLeave={() => reportPause(false)}
      onFocusCapture={() => reportPause(true)}
      onBlurCapture={() => reportPause(false)}
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <span
          aria-hidden="true"
          className="flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground text-background"
        >
          <svg viewBox="0 0 16 16" className="size-3.5" fill="currentColor">
            <circle cx="5" cy="6" r="1.4" />
            <circle cx="11" cy="6" r="1.4" />
            <path d="M4.5 10.2c1 1.2 2.2 1.8 3.5 1.8s2.5-.6 3.5-1.8" stroke="currentColor" strokeWidth="1.3" fill="none" strokeLinecap="round" />
          </svg>
        </span>
        <span data-testid="file-editor-ai-review-title" className="min-w-0 truncate text-[14px] font-medium">
          {t('fileEditor.review.title', { count: records.length })}
        </span>
        <button
          type="button"
          aria-label={t('common.closeEsc')}
          data-testid="file-editor-ai-review-close"
          onClick={onDismiss}
          className="ml-auto flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground"
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>

      <div className="px-3 pb-1.5 text-[12px] leading-4 text-muted-foreground">
        {t('fileEditor.review.hint')}
      </div>

      <div
        data-testid="file-editor-ai-review-rows"
        role="listbox"
        aria-multiselectable="true"
        className={cn('min-h-0 overflow-y-auto px-3', listScrolls && 'py-1')}
        style={listScrolls ? { maxHeight } : undefined}
      >
        {records.map((record, index) => {
          const invertible = canInvertChangeRecord(record)
          const checked = !uncheckedIds.has(record.id)
          const notDone = notDoneIds.has(record.id)
          const [head, changed, tail] = splitDiffParts(record.before, record.after)
          return (
            <div key={record.id}>
              <div
                role="option"
                aria-selected={checked}
                data-testid="file-editor-ai-review-row"
                data-record-id={record.id}
                className={cn(
                  'flex cursor-pointer items-center gap-2 rounded-md px-1 py-1.5 transition-colors hover:bg-foreground/[0.04]',
                  index === activeIndex && 'bg-foreground/[0.05]',
                )}
                onClick={() => onReveal(index)}
              >
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  aria-disabled={!invertible}
                  data-testid="file-editor-ai-review-check"
                  onClick={(event) => {
                    event.stopPropagation()
                    toggle(record)
                  }}
                  className={cn(
                    'flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors',
                    checked
                      ? 'border-transparent bg-primary text-primary-foreground'
                      : 'border-foreground/30 bg-transparent text-transparent',
                    !invertible && 'cursor-not-allowed opacity-40',
                  )}
                >
                  <Check className="size-3" aria-hidden="true" />
                </button>
                <span className="w-36 min-w-0 shrink-0 truncate text-[12px] text-muted-foreground">
                  {formatChangeLocate(record, translate)}
                </span>
                <span className="flex min-w-0 flex-1 items-center gap-1 text-[12px] leading-4">
                  <span className="min-w-0 truncate text-muted-foreground line-through decoration-foreground/30">{record.before}</span>
                  <span className="shrink-0 text-muted-foreground">→</span>
                  <span className="min-w-0 truncate">
                    {head}
                    <ChangedSpan text={changed} />
                    {tail}
                  </span>
                </span>
              </div>
              {notDone ? (
                <div data-testid="file-editor-ai-review-row-notdone" className="pb-1 pl-7 text-[11px] text-muted-foreground">
                  {changeNotDoneReasonLabel('anchor_not_found', translate)}
                </div>
              ) : null}
              {!invertible ? (
                <div data-testid="file-editor-ai-review-row-truncated" className="pb-1 pl-7 text-[11px] text-muted-foreground">
                  {t('fileEditor.undo.rowTruncated')}
                </div>
              ) : null}
            </div>
          )
        })}
      </div>

      {undoError ? (
        <div data-testid="file-editor-ai-review-error" className="px-3 pb-1.5 text-[11px] text-destructive">{undoError}</div>
      ) : null}

      <div className="flex items-center gap-1 px-3 pb-2.5 pt-1">
        <button
          type="button"
          data-testid="file-editor-ai-review-undo-selected"
          disabled={uncheckedCount === 0 || busy}
          onClick={undoSelected}
          className="flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-[13px] text-foreground transition-colors hover:bg-foreground/[0.05] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Undo2 className="size-3.5" aria-hidden="true" />
          {t('fileEditor.review.undoUnchecked', { count: uncheckedCount })}
        </button>
        <button
          type="button"
          data-testid="file-editor-ai-review-undo-all"
          disabled={invertibleCount === 0 || busy}
          onClick={undoAll}
          className="flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-[13px] text-foreground transition-colors hover:bg-foreground/[0.05] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <RotateCcw className="size-3.5" aria-hidden="true" />
          {t('fileEditor.review.undoAll')}
        </button>
        <button
          type="button"
          data-testid="file-editor-ai-review-ok"
          onClick={onDismiss}
          className="ml-auto flex cursor-pointer items-center gap-1.5 rounded-md bg-foreground px-3 py-1.5 text-[13px] text-background transition-colors hover:bg-foreground/90"
        >
          <Check className="size-3.5" aria-hidden="true" />
          {t('fileEditor.result.ok')}
        </button>
      </div>
    </div>
  )
}
