/**
 * POO-450 (U9): the anchored-layer stack of transient result-position cards.
 * Rendered INSIDE the file area's own DOM (AnchoredLayer — never a body
 * portal) at the position the user spoke from, in priority order:
 *
 *   surface (result card / compare panel / failure card / plan-mode card /
 *   review checklist) → 「已另出一份新文件」 fork notice → 「助手没有改文件」
 *   no-result notice.
 *
 * The 「正在改…」 pending card and the mini input stay in FileEditorCards
 * (U8); this layer's cards replace them — FileEditorCards hides both while
 * any surface or notice is up. Null when idle: an untouched file adds ZERO
 * `data-file-editor-*` nodes (UEE-33).
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { FolderOutput, Loader2 } from 'lucide-react'
import { AnchoredLayer, useAnchoredLayerRect } from './AnchoredLayer'
import { computeMiniInputPosition } from './MiniInputCard'
import { AiResultCard, AiFailureCard } from './AiResultCard'
import { AiComparePanel } from './AiComparePanel'
import { AiReviewPanel } from './AiReviewPanel'
import { filterActiveChangeRecords } from './ai-change-model'
import { useFileEditorContext } from './FileEditorContext'
import type { FileSelectionAnchorHint } from '@polo-ai/ui/file-editor'
import { cn } from '@/lib/utils'

/** Card widths per surface kind (the positioner clamps into the area). */
const CARD_WIDTH: Record<string, number> = {
  result: 400,
  compare: 440,
  failed: 400,
  'plan-mode': 400,
  review: 440,
  deferred: 340,
  notice: 340,
}

const AREA_PADDING_X = 8

export function AiResultLayer({ containerRef }: { containerRef: RefObject<HTMLElement | null> }) {
  const editor = useFileEditorContext()
  const ai = editor.ai
  const snapshot = editor.snapshot
  const surface = ai.surface
  const forkNotice = snapshot?.forkNotice ?? null
  const noResultNotice = snapshot?.noResultNotice ?? null

  if (surface.kind === 'none' && !forkNotice && !noResultNotice) return null

  return (
    <AnchoredLayer containerRef={containerRef}>
      {(layerRect) => (
        <AnchoredSurfaceCard
          containerRef={containerRef}
          areaRect={layerRect}
          anchor={editor.selectionAnchor}
          width={CARD_WIDTH[surface.kind === 'none' ? 'notice' : surface.kind] ?? 400}
          fading={ai.highlight?.fading === true}
        >
          {surface.kind === 'result' ? <ResultSurface editor={editor} /> : null}
          {surface.kind === 'compare' ? <CompareSurface editor={editor} /> : null}
          {surface.kind === 'failed' ? <FailedSurface editor={editor} /> : null}
          {surface.kind === 'plan-mode' ? <PlanModeSurface editor={editor} /> : null}
          {surface.kind === 'deferred' ? <DeferredSurface editor={editor} /> : null}
          {surface.kind === 'review' ? <ReviewSurface editor={editor} areaHeight={layerRect?.height ?? null} /> : null}
          {surface.kind === 'none' && forkNotice ? (
            <NoticeCard testId="file-editor-ai-forked-card" icon={<FolderOutput className="size-4 shrink-0 text-accent" aria-hidden="true" />} label={'fileEditor.fork.opened'} name={forkNotice.name ?? ''} />
          ) : null}
          {surface.kind === 'none' && !forkNotice && noResultNotice ? (
            <NoticeCard testId="file-editor-ai-no-result-card" label={'fileEditor.pending.noResult'} />
          ) : null}
        </AnchoredSurfaceCard>
      )}
    </AnchoredLayer>
  )
}

/* ------------------------------------------------------------------ */
/* The individual surfaces (each reads the controller fresh)           */
/* ------------------------------------------------------------------ */

type Editor = ReturnType<typeof useFileEditorContext>

function ResultSurface({ editor }: { editor: Editor }) {
  const [answering, setAnswering] = useState(false)
  const ai = editor.ai
  const surface = ai.surface
  if (surface.kind !== 'result') return null
  const snapshot = editor.snapshot
  const records = filterActiveChangeRecords(snapshot?.changeSets ?? [], surface.event.changes ?? [])

  const handleUndoCurrent = async (): Promise<boolean> => {
    const record = records[ai.highlight?.activeIndex ?? 0]
    if (!record) return false
    const outcome = await ai.undoRecords([record])
    return outcome.status !== 'failed'
  }

  const handleAnswer = (userText: string) => {
    // 回答 = 同一会话普通消息，再次携带同一 fileEdit 目标（走 U7 send）。
    setAnswering(true)
    editor.sendInstruction({ userText, selection: ai.lastInstruction?.selection ?? null })
      .then(() => ai.dismissSurface())
      .catch((error) => {
        console.error('file-editor: answer send failed:', error)
      })
      .finally(() => setAnswering(false))
  }

  return (
    <AiResultCard
      changes={records}
      notDone={surface.event.notDone}
      note={surface.event.note}
      needsReply={surface.event.needsReply}
      activeIndex={ai.highlight?.activeIndex ?? 0}
      onNavigate={ai.setActiveIndex}
      onCompare={ai.openComparePanel}
      onUndoCurrent={handleUndoCurrent}
      onAnswer={handleAnswer}
      answering={answering}
      onPauseChange={ai.setResultFadePaused}
    />
  )
}

function CompareSurface({ editor }: { editor: Editor }) {
  const ai = editor.ai
  const surface = ai.surface
  if (surface.kind !== 'compare') return null
  const snapshot = editor.snapshot
  const records = filterActiveChangeRecords(snapshot?.changeSets ?? [], surface.event.changes ?? [])
  const activeIndex = Math.min(ai.highlight?.activeIndex ?? 0, Math.max(0, records.length - 1))
  const record = records[activeIndex]
  if (!record) return null

  const handleUndo = async (): Promise<boolean> => {
    const outcome = await ai.undoRecords([record])
    return outcome.status !== 'failed'
  }

  return (
    <AiComparePanel
      record={record}
      count={records.length}
      activeIndex={activeIndex}
      onNavigate={ai.setActiveIndex}
      onClose={ai.backToResultCard}
      onUndo={handleUndo}
      onDismiss={ai.dismissSurface}
      onPauseChange={ai.setResultFadePaused}
    />
  )
}

function FailedSurface({ editor }: { editor: Editor }) {
  const ai = editor.ai
  const [retrying, setRetrying] = useState(false)

  const handleRetry = async () => {
    if (retrying) return
    setRetrying(true)
    try {
      // 重试 = 用同一 op 集再发一轮消息，不绕模型 (dispatch scope 9)。
      await ai.retryLastInstruction()
    } catch (error) {
      console.error('file-editor: retry send failed:', error)
    } finally {
      setRetrying(false)
    }
  }

  return <AiFailureCard reason={ai.surface.kind === 'failed' ? ai.surface.event.reason : undefined} onRetry={() => void handleRetry()} retrying={retrying} onPauseChange={ai.setResultFadePaused} />
}

/** U13 礼让: the deferred status — 「正在改，等她停下我就改」 in the result
 * position until the assistant's write applies (appliedAfterWait replaces it
 * with the result card + the system notification). */
function DeferredSurface({ editor }: { editor: Editor }) {
  const { t } = useTranslation()
  const surface = editor.ai.surface
  if (surface.kind !== 'deferred') return null
  return (
    <div
      data-file-editor-ai-card=""
      data-testid="file-editor-ai-deferred-card"
      className="pointer-events-auto w-[340px] max-w-full rounded-lg border bg-popover px-3 py-2.5 text-popover-foreground shadow-strong"
    >
      <div className="flex items-center gap-2 text-[13px] leading-5">
        <Loader2 className="size-4 shrink-0 animate-spin motion-reduce:animate-none text-accent" aria-hidden="true" />
        <span>{t('fileEditor.deferred.waiting')}</span>
      </div>
    </div>
  )
}

function PlanModeSurface({ editor }: { editor: Editor }) {
  const { t } = useTranslation()
  const ai = editor.ai
  return (
    <div
      data-file-editor-ai-card=""
      data-testid="file-editor-ai-plan-mode-card"
      className="pointer-events-auto w-[400px] max-w-full rounded-lg border bg-popover text-popover-foreground shadow-strong"
      onPointerEnter={() => ai.setResultFadePaused(true)}
      onPointerLeave={() => ai.setResultFadePaused(false)}
    >
      <div className="px-3 py-2.5">
        <div className="text-[13px] leading-5">{t('fileEditor.planMode.resultNotice')}</div>
        <button
          type="button"
          data-testid="file-editor-ai-plan-mode-open"
          onClick={ai.dismissSurface}
          className="mt-1.5 cursor-pointer text-[13px] text-accent underline-offset-2 hover:underline"
        >
          {t('fileEditor.planMode.viewInConversation')}
        </button>
      </div>
    </div>
  )
}

function ReviewSurface({ editor, areaHeight }: { editor: Editor; areaHeight: number | null }) {
  const ai = editor.ai
  const snapshot = editor.snapshot
  const records = snapshot ? filterActiveChangeRecords(snapshot.changeSets, snapshot.changeSets.flatMap((set) => set.records)) : []
  // filterActive on the flattened list keeps one stable display order (oldest
  // set first); recompute on every registry emit so undone rows vanish.
  const activeIndex = Math.min(ai.highlight?.activeIndex ?? 0, Math.max(0, records.length - 1))

  return (
    <AiReviewPanel
      records={records}
      activeIndex={activeIndex}
      onReveal={ai.setActiveIndex}
      onUndo={(targets) => ai.undoRecords(targets)}
      onDismiss={ai.dismissSurface}
      areaHeight={areaHeight}
      onPauseChange={ai.setResultFadePaused}
    />
  )
}

/** The light one-line notices (fork / no-result). */
function NoticeCard({ testId, label, name, icon }: {
  testId: string
  label: string
  name?: string
  icon?: ReactNode
}) {
  const { t } = useTranslation()
  return (
    <div
      data-file-editor-ai-card=""
      data-testid={testId}
      className="pointer-events-auto flex max-w-[340px] items-center gap-2 rounded-lg border bg-popover px-3 py-2 text-[13px] text-popover-foreground shadow-strong"
    >
      {icon}
      <span className="min-w-0 break-all">{t(label, name !== undefined ? { name } : {})}</span>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* The positioner (same recipe as the mini input card)                 */
/* ------------------------------------------------------------------ */

function AnchoredSurfaceCard({ containerRef, areaRect, anchor, width, fading, children }: {
  containerRef: RefObject<HTMLElement | null>
  areaRect: { width: number; height: number } | null
  anchor: FileSelectionAnchorHint | null
  width: number
  /** The shared 300ms fade-out pass — the card dims with the highlight. */
  fading: boolean
  children: ReactNode
}) {
  const cardRef = useRef<HTMLDivElement | null>(null)
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)

  const frameRef = useRef<number | null>(null)
  const remeasure = useCallback(() => {
    if (frameRef.current !== null) return
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null
      const next = computeMiniInputPosition(
        containerRef.current,
        anchor,
        cardRef.current?.offsetWidth ?? width,
        cardRef.current?.offsetHeight ?? 48,
      )
      setPosition(next)
    })
  }, [containerRef, anchor, width])

  useLayoutEffect(() => {
    remeasure()
  }, [remeasure, areaRect, children])

  useEffect(() => {
    window.addEventListener('scroll', remeasure, { capture: true, passive: true })
    window.addEventListener('resize', remeasure, { passive: true })
    return () => {
      window.removeEventListener('scroll', remeasure, { capture: true })
      window.removeEventListener('resize', remeasure)
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
  }, [remeasure])

  const cardWidth = areaRect ? Math.min(width, areaRect.width - AREA_PADDING_X * 2) : width

  return (
    <div
      ref={cardRef}
      data-file-editor-ai-layer=""
      className={cn(
        'pointer-events-auto absolute transition-opacity duration-300',
        fading ? 'opacity-0' : 'opacity-100',
      )}
      style={{
        width: cardWidth,
        ...(position ? { left: position.left, top: position.top } : { visibility: 'hidden' as const }),
      }}
    >
      {children}
    </div>
  )
}
