/**
 * POO-450 (U8) — the anchored mini input card (指着说). Renders INSIDE the
 * file area's own DOM (AnchoredLayer) — never a body portal — at the
 * selection's position: below the anchor, flipped above when the space below
 * is short, horizontally clamped into the file area. The textarea grows with
 * its content (`fieldSizing: content`), at least one line, capped at 40% of
 * the file area's height (longer instructions scroll INSIDE the box). Enter
 * sends / Shift+Enter newline following the user's `getSendMessageKey()`
 * setting (`cmd-enter` swaps them); IME composition never sends; Esc closes
 * the card and clears the selection (the card carries `data-file-editor-`
 * markers so the overlay hosts can leave Esc to it).
 *
 * After a send the mount swaps this card for the U7 PendingCard — the card
 * itself is a pure visual + input surface.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowUp } from 'lucide-react'
import type { FileSelectionAnchorHint } from '@polo-ai/ui/file-editor'
import { updateFileSelectionHandoffText } from './pending-handoff'
import { cn } from '@/lib/utils'

/** The card's natural max width, clamped into the file area (plan: 宽
 * min(400px, 文件区宽 − 16px)). */
const MINI_INPUT_MAX_WIDTH = 400
/** Horizontal breathing room inside the file area. */
const AREA_PADDING_X = 8
/** Gap between the card and the anchor. */
const ANCHOR_GAP = 8
/** The textarea's growth cap, as a fraction of the file area height. */
export const MINI_INPUT_MAX_HEIGHT_FRACTION = 0.4
/** The textarea's single-line height (px, 13px font / 20px line + padding). */
const TEXTAREA_MIN_HEIGHT = 32

/** The marker overlay hosts use to leave Esc to the card (the no-session
 * overlay's document-capture handler must not close the whole overlay). */
export const MINI_INPUT_MARKER = 'file-editor-mini-input'

export interface MiniInputCardPosition {
  left: number
  top: number
}

/**
 * Compute the card's position inside the file area from the anchor hint.
 * Viewport coords at measure time − container viewport origin, then: below
 * the anchor → flip above when the space below is short → clamp. Pure apart
 * from DOM reads.
 */
export function computeMiniInputPosition(
  container: HTMLElement | null,
  anchor: FileSelectionAnchorHint | null,
  cardWidth: number,
  cardHeight: number,
): MiniInputCardPosition | null {
  if (!container) return null
  const containerBox = container.getBoundingClientRect()
  if (containerBox.width <= 0 || containerBox.height <= 0) return null
  let anchorBox: { left: number; top: number; bottom: number; right: number } | null = null
  if (anchor?.element && anchor.element.isConnected) {
    const box = anchor.element.getBoundingClientRect()
    anchorBox = { left: box.left, top: box.top, bottom: box.bottom, right: box.right }
  } else if (anchor?.rect) {
    anchorBox = anchor.rect
  }
  if (!anchorBox) {
    // No usable anchor — bottom-center of the file area (whole-file shapes).
    return {
      left: Math.max(AREA_PADDING_X, (containerBox.width - cardWidth) / 2),
      top: Math.max(AREA_PADDING_X, containerBox.height - cardHeight - AREA_PADDING_X),
    }
  }
  const width = Math.min(cardWidth, containerBox.width - AREA_PADDING_X * 2)
  const rawLeft = anchorBox.left - containerBox.left
  const left = Math.min(
    Math.max(AREA_PADDING_X, rawLeft),
    Math.max(AREA_PADDING_X, containerBox.width - width - AREA_PADDING_X),
  )
  const belowTop = anchorBox.bottom - containerBox.top + ANCHOR_GAP
  if (belowTop + cardHeight <= containerBox.height - AREA_PADDING_X) {
    return { left, top: belowTop }
  }
  const aboveTop = anchorBox.top - containerBox.top - cardHeight - ANCHOR_GAP
  if (aboveTop >= AREA_PADDING_X) {
    return { left, top: aboveTop }
  }
  // Neither fits cleanly — clamp inside the area (below wins on ties).
  return { left, top: Math.max(AREA_PADDING_X, Math.min(belowTop, containerBox.height - cardHeight - AREA_PADDING_X)) }
}

export interface MiniInputCardProps {
  /** The file-area container the card clamps into (AnchoredLayer's ref). */
  containerRef: React.RefObject<HTMLElement | null>
  /** The tracked file-area size (from useAnchoredLayerRect). */
  areaRect: { width: number; height: number } | null
  /** Where the card sits (the selection's anchor hint). */
  anchor: FileSelectionAnchorHint | null
  onSend: (userText: string) => void
  onClose: () => void
  className?: string
  /** P3: the draft carried over a pending-card round-trip (a FAILED send
   * remounts this card — the typed text survives, 保留输入). */
  initialValue?: string
  /** P3: draft echo — the host keeps the latest text across remounts. */
  onDraftChange?: (draft: string) => void
}

export function MiniInputCard({ containerRef, areaRect, anchor, onSend, onClose, className, initialValue, onDraftChange }: MiniInputCardProps) {
  const { t } = useTranslation()
  const cardRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const [value, setValue] = useState(() => initialValue ?? '')
  const [position, setPosition] = useState<MiniInputCardPosition | null>(null)
  const [sendKey, setSendKey] = useState<'enter' | 'cmd-enter'>('enter')
  const onDraftChangeRef = useRef(onDraftChange)
  onDraftChangeRef.current = onDraftChange
  // IME composition guard: 合成中不发.
  const composingRef = useRef(false)
  // The latest send callback without re-binding the key handler per render.
  const onSendRef = useRef(onSend)
  onSendRef.current = onSend
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // The send-key setting ('enter' | 'cmd-enter') — loaded once per open.
  useEffect(() => {
    let cancelled = false
    void window.electronAPI?.getSendMessageKey?.().then((key) => {
      if (!cancelled && (key === 'enter' || key === 'cmd-enter')) setSendKey(key)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [])

  // The textarea grows with content (fieldSizing: content) and scrolls INSIDE
  // past the 40% file-area cap.
  const maxTextareaHeight = areaRect
    ? Math.max(TEXTAREA_MIN_HEIGHT, Math.floor(areaRect.height * MINI_INPUT_MAX_HEIGHT_FRACTION))
    : 240

  // Position: below the anchor → flip above → clamp. Re-measured on scroll /
  // resize (capture catches the viewer's INNER scrollers too) through a
  // rAF-throttled pass.
  const frameRef = useRef<number | null>(null)
  const remeasure = useCallback(() => {
    if (frameRef.current !== null) return
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null
      const card = cardRef.current
      const next = computeMiniInputPosition(
        containerRef.current,
        anchor,
        card?.offsetWidth ?? MINI_INPUT_MAX_WIDTH,
        card?.offsetHeight ?? 64,
      )
      setPosition(next)
    })
  }, [containerRef, anchor])

  useLayoutEffect(() => {
    remeasure()
  }, [remeasure, areaRect, value])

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

  const cardWidth = areaRect ? Math.min(MINI_INPUT_MAX_WIDTH, areaRect.width - AREA_PADDING_X * 2) : MINI_INPUT_MAX_WIDTH

  const send = useCallback(() => {
    const text = value.trim()
    if (!text) return
    onSendRef.current(text)
  }, [value])

  const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onCloseRef.current()
      return
    }
    if (event.key !== 'Enter') return
    // IME composition (nativeEvent guard for happy-dom where isComposing may
    // be absent): 合成中的回车是候选确认，不是发送.
    if (composingRef.current || (event.nativeEvent as KeyboardEvent).isComposing) return
    const sendsOnEnter = sendKey === 'enter' ? !event.shiftKey : event.metaKey || event.ctrlKey
    if (sendsOnEnter) {
      event.preventDefault()
      send()
    }
    // Otherwise: the newline goes in natively (Shift+Enter under 'enter',
    // plain Enter under 'cmd-enter').
  }, [send, sendKey])

  return (
    <div
      ref={cardRef}
      data-file-editor-mini-input=""
      data-testid="file-editor-mini-input"
      className={cn(
        'pointer-events-auto absolute rounded-lg border bg-popover text-popover-foreground shadow-strong',
        className ?? '',
      )}
      style={{
        width: cardWidth,
        ...(position ? { left: position.left, top: position.top } : { visibility: 'hidden' as const }),
      }}
    >
      <div className="flex items-end gap-1 p-1">
        <textarea
          ref={textareaRef}
          rows={1}
          autoFocus
          aria-label={t('fileEditor.input.placeholder')}
          placeholder={t('fileEditor.input.placeholder')}
          value={value}
          onChange={(event) => {
            setValue(event.target.value)
            // The handoff carries what was already typed (内容不丢) and the
            // host keeps the draft for a failed-send remount (P3).
            onDraftChangeRef.current?.(event.target.value)
            updateFileSelectionHandoffText(event.target.value)
          }}
          onKeyDown={handleKeyDown}
          onCompositionStart={() => { composingRef.current = true }}
          onCompositionEnd={() => { composingRef.current = false }}
          className="min-h-8 min-w-0 flex-1 resize-none rounded-md border border-foreground/10 bg-foreground/[0.04] px-2.5 py-[6px] text-[13px] leading-5 shadow-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          style={{ fieldSizing: 'content', maxHeight: maxTextareaHeight } as React.CSSProperties}
        />
        <button
          type="button"
          data-testid="file-editor-mini-input-send"
          aria-label={t('fileEditor.input.send')}
          onClick={send}
          className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md bg-foreground text-background transition-colors hover:bg-foreground/90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <ArrowUp className="size-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
