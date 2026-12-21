/**
 * POO-450 (U9): the single-place compare panel (对照) — 「原来 → 现在」 with
 * ONLY the changed words colored (`splitDiffParts`, plan 机制 3), plus
 * 「撤销」 (restore the place on show) and 「没问题」 (collapse the card and
 * clear the highlight — the file stays as the assistant wrote it; 红线: there
 * is no per-place accept, 没问题 only closes).
 */

import { useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ChevronLeft, ChevronRight, RotateCcw, X } from 'lucide-react'
import { splitDiffParts } from './ai-change-model'
import type { FileEditChangeRecord } from '@polo-ai/shared/protocol'
import { cn } from '@/lib/utils'

/** The 新 row's changed-middle highlight (the pale marker the 定案 shots use). */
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

export interface AiComparePanelProps {
  /** The place on show. */
  record: FileEditChangeRecord
  /** Total places in this turn (the title counts them; ‹ › browses when > 1). */
  count: number
  /** The ‹ › position (0-based). */
  activeIndex: number
  onNavigate: (index: number) => void
  onClose: () => void
  /** 撤销 this place; resolves true when it succeeded. */
  onUndo: () => Promise<boolean>
  /** 没问题 — collapse + clear the highlight (the file stays). */
  onDismiss: () => void
  onPauseChange?: (paused: boolean) => void
  className?: string
}

export function AiComparePanel({
  record,
  count,
  activeIndex,
  onNavigate,
  onClose,
  onUndo,
  onDismiss,
  onPauseChange,
  className,
}: AiComparePanelProps) {
  const { t } = useTranslation()
  const undoBusyRef = useRef(false)
  const pauseRef = useRef(onPauseChange)
  pauseRef.current = onPauseChange
  const reportPause = useCallback((paused: boolean) => {
    pauseRef.current?.(paused)
  }, [])

  const [head, changed, tail] = splitDiffParts(record.before, record.after)

  const handleUndo = useCallback(() => {
    if (undoBusyRef.current) return
    undoBusyRef.current = true
    void onUndo().finally(() => {
      undoBusyRef.current = false
    })
  }, [onUndo])

  return (
    <div
      data-file-editor-ai-card=""
      data-testid="file-editor-ai-compare-panel"
      className={cn(
        'pointer-events-auto w-[440px] max-w-full rounded-lg border bg-popover text-popover-foreground shadow-strong',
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
        <span className="min-w-0 truncate text-[14px] font-medium">
          {t('fileEditor.review.title', { count })}
        </span>
        {count > 1 ? (
          <span className="flex shrink-0 items-center" data-testid="file-editor-ai-compare-nav">
            <button
              type="button"
              aria-label={t('fileEditor.result.prev')}
              title={t('fileEditor.result.prev')}
              disabled={activeIndex <= 0}
              onClick={() => onNavigate(activeIndex - 1)}
              className="flex h-6 w-5 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-30"
            >
              <ChevronLeft className="size-4" aria-hidden="true" />
            </button>
            <span className="min-w-10 text-center text-[12px] tabular-nums text-muted-foreground">
              {t('fileEditor.result.indexed', { index: activeIndex + 1, count })}
            </span>
            <button
              type="button"
              aria-label={t('fileEditor.result.next')}
              title={t('fileEditor.result.next')}
              disabled={activeIndex >= count - 1}
              onClick={() => onNavigate(activeIndex + 1)}
              className="flex h-6 w-5 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-30"
            >
              <ChevronRight className="size-4" aria-hidden="true" />
            </button>
          </span>
        ) : null}
        <button
          type="button"
          aria-label={t('common.closeEsc')}
          data-testid="file-editor-ai-compare-close"
          onClick={onClose}
          className="ml-auto flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground"
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>

      <div className="mx-3 mb-2 rounded-md border border-foreground/[0.06] bg-foreground/[0.03] px-3 py-2">
        <div className="text-[11px] text-muted-foreground">{t('fileEditor.compare.before')}</div>
        <div data-testid="file-editor-ai-compare-before" className="mt-0.5 text-[13px] leading-5 text-muted-foreground line-through decoration-foreground/40">
          {record.before}
        </div>
        <div className="mt-2 text-[11px] text-muted-foreground">{t('fileEditor.compare.after')}</div>
        <div data-testid="file-editor-ai-compare-after" className="mt-0.5 text-[13px] leading-5">
          {head}
          <ChangedSpan text={changed} />
          {tail}
        </div>
      </div>

      <div className="flex items-center gap-2 px-3 pb-2.5">
        <button
          type="button"
          data-testid="file-editor-ai-compare-undo"
          onClick={handleUndo}
          className="flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-[13px] text-foreground transition-colors hover:bg-foreground/[0.05]"
        >
          <RotateCcw className="size-3.5" aria-hidden="true" />
          {t('fileEditor.result.undo')}
        </button>
        <button
          type="button"
          data-testid="file-editor-ai-compare-ok"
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
