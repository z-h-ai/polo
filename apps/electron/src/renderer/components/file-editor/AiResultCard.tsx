/**
 * POO-450 (U9): the transient result card — the compact 「改好了，N 处」 pill
 * at the position the user spoke from (the MiniInputCard's place). One change
 * reads 「改好了，1 处」; several read 「改好了，第 {{index}} 处，共 {{count}}
 * 处」 with ‹ › navigation (each step reveals + re-marks that place);
 * 对照 opens the single-place compare panel; 撤销 restores the currently
 * shown place. A turn `note` embeds the AiAskCard (助手有话要说).
 *
 * The AUTO-FADE (6s / outside pointerdown / typing / hover-focus pause) and
 * the shared 300ms fade-out live in the surface controller — this component
 * is the visual + action surface and reports hover/focus for the pause.
 *
 * Also here: the failure card (tool `failed`/`blocked`) — what happened / why
 * / what to do, plus 重试 = re-send the SAME instruction as a fresh message
 * round (不绕模型).
 */

import { useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronLeft, ChevronRight, CircleAlert, RotateCcw } from 'lucide-react'
import { AiAskCard } from './AiAskCard'
import { cn } from '@/lib/utils'

/** The shared hover/focus pause contract every result-position card reports. */
export interface AiCardFadePause {
  onPauseChange?: (paused: boolean) => void
}

export interface AiResultCardProps {
  /** The settled turn (changes/notDone/note/needsReply). */
  changes: readonly import('@polo-ai/shared/protocol').FileEditChangeRecord[]
  notDone?: readonly import('@polo-ai/shared/protocol').FileEditNotDone[]
  note?: string
  needsReply?: boolean
  /** The ‹ › position (0-based into `changes`). */
  activeIndex: number
  onNavigate: (index: number) => void
  onCompare: () => void
  /** 撤销 the currently shown place; resolves true when it succeeded. */
  onUndoCurrent: () => Promise<boolean>
  onAnswer: (userText: string) => void
  answering?: boolean
  onPauseChange?: (paused: boolean) => void
  className?: string
}

export function AiResultCard({
  changes,
  notDone,
  note,
  needsReply,
  activeIndex,
  onNavigate,
  onCompare,
  onUndoCurrent,
  onAnswer,
  answering = false,
  onPauseChange,
  className,
}: AiResultCardProps) {
  const { t } = useTranslation()
  const count = changes.length
  const safeIndex = Math.min(Math.max(activeIndex, 0), Math.max(0, count - 1))
  const pauseRef = useRef(onPauseChange)
  pauseRef.current = onPauseChange

  const reportPause = useCallback((paused: boolean) => {
    pauseRef.current?.(paused)
  }, [])

  const title = count === 1
    ? t('fileEditor.result.doneOne')
    : t('fileEditor.result.doneIndexed', { index: safeIndex + 1, count })
  // notDone rides the event for context only — the engine re-validates every
  // anchor at undo time and maps failures back through `point`.
  void notDone

  return (
    <div
      data-file-editor-ai-card=""
      data-testid="file-editor-ai-result-card"
      className={cn(
        'pointer-events-auto w-[400px] max-w-full rounded-lg border bg-popover text-popover-foreground shadow-strong',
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
        <span data-testid="file-editor-ai-result-title" className="min-w-0 truncate text-[14px] font-medium">{title}</span>
        {count > 1 ? (
          <span className="flex shrink-0 items-center" data-testid="file-editor-ai-result-nav">
            <button
              type="button"
              aria-label={t('fileEditor.result.prev')}
              title={t('fileEditor.result.prev')}
              disabled={safeIndex <= 0}
              onClick={() => onNavigate(safeIndex - 1)}
              className="flex h-6 w-5 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-30"
            >
              <ChevronLeft className="size-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label={t('fileEditor.result.next')}
              title={t('fileEditor.result.next')}
              disabled={safeIndex >= count - 1}
              onClick={() => onNavigate(safeIndex + 1)}
              className="flex h-6 w-5 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-30"
            >
              <ChevronRight className="size-4" aria-hidden="true" />
            </button>
          </span>
        ) : null}
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="file-editor-ai-result-compare"
            onClick={onCompare}
            className="cursor-pointer rounded px-1.5 py-0.5 text-[13px] text-foreground/80 transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
          >
            {t('fileEditor.result.compare')}
          </button>
          <button
            type="button"
            data-testid="file-editor-ai-result-undo"
            onClick={() => void onUndoCurrent()}
            className="flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[13px] text-foreground/80 transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            {t('fileEditor.result.undo')}
          </button>
        </span>
      </div>
      {(note || needsReply) ? (
        <div className="px-3 pb-2">
          <AiAskCard note={note ?? ''} needsReply={!!needsReply} onAnswer={onAnswer} sending={answering} />
        </div>
      ) : null}
    </div>
  )
}

export interface AiFailureCardProps {
  /** The failed/blocked turn — the copy is generic (the conversation holds
   * the assistant's explanation). */
  onRetry: () => void
  retrying?: boolean
  onPauseChange?: (paused: boolean) => void
  className?: string
  /** P2: the event's `reason` — known causes get the specific 「为什么」 line
   * (非点名文件 / 需位置授权 / 仅管理员可改 / 等待超时); anything else keeps
   * the generic body. */
  reason?: string
}

/** The closed reason → copy mapping (file_edit_result blocked/failed). */
export function failureReasonLabelKey(reason: string | undefined): string {
  if (!reason) return 'fileEditor.failed.body'
  if (reason === 'not_the_named_file') return 'fileEditor.failed.reason.notNamed'
  if (reason === 'grant-required') return 'fileEditor.failed.reason.grantRequired'
  if (reason === 'policy_forbidden') return 'fileEditor.failed.reason.managersOnly'
  if (reason === 'lease-timeout') return 'fileEditor.failed.reason.leaseTimeout'
  return 'fileEditor.failed.body'
}

/**
 * The failure card: 出了什么事 / 为什么 / 怎么办, with 重试 sending the same
 * op set as a NEW message round (the model re-plans; we never replay the tool
 * call behind its back).
 */
export function AiFailureCard({ onRetry, retrying = false, onPauseChange, className, reason }: AiFailureCardProps) {
  const { t } = useTranslation()
  const pauseRef = useRef(onPauseChange)
  pauseRef.current = onPauseChange
  const reportPause = useCallback((paused: boolean) => {
    pauseRef.current?.(paused)
  }, [])
  return (
    <div
      data-file-editor-ai-card=""
      data-testid="file-editor-ai-failed-card"
      className={cn(
        'pointer-events-auto w-[400px] max-w-full rounded-lg border bg-popover text-popover-foreground shadow-strong',
        className ?? '',
      )}
      onPointerEnter={() => reportPause(true)}
      onPointerLeave={() => reportPause(false)}
      onFocusCapture={() => reportPause(true)}
      onBlurCapture={() => reportPause(false)}
    >
      <div className="px-3 py-2">
        <div className="flex items-center gap-2">
          <CircleAlert className="size-4 shrink-0 text-destructive" aria-hidden="true" />
          <span className="text-[14px] font-medium">{t('fileEditor.failed.title')}</span>
        </div>
        <p className="mt-1.5 text-[13px] leading-5 text-muted-foreground">{t(failureReasonLabelKey(reason))}</p>
        <div className="mt-2 flex items-center justify-end">
          <button
            type="button"
            data-testid="file-editor-ai-failed-retry"
            disabled={retrying}
            onClick={onRetry}
            className="flex cursor-pointer items-center gap-1.5 rounded-md bg-foreground px-2.5 py-1.5 text-[13px] text-background transition-colors hover:bg-foreground/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            {t('fileEditor.failed.retry')}
          </button>
        </div>
      </div>
    </div>
  )
}
