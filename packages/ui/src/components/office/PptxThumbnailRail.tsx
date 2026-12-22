/**
 * PptxThumbnailRail (POO-449 U6b) — the collapsible vertical thumbnail strip
 * beside the pptx scroller (UEV-07).
 *
 * DOM-cost discipline (§2.3): a big deck must NOT render all its slides twice.
 * - LAZY: each item renders only when it approaches the rail's viewport
 *   (IntersectionObserver, root = the rail's scroll box);
 * - SERIAL: renders queue one at a time through the view API (each is a full
 *   `materializeSlideNodes` + `renderSlide` pass into its own container —
 *   never a main frame);
 * - the API tracks every thumbnail dispose, and OfficePptxContent's document
 *   teardown releases whatever this rail leaves behind; this component
 *   additionally disposes its items when IT unmounts (toggle off).
 *
 * The current slide's thumb carries a ring; clicking a thumb navigates via
 * `goToSlide` (the chrome's indicator flips immediately).
 */

import { useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '../../lib/utils'
import type { PptxViewApi } from './pptx-view-api'

/** Thumbnail width in CSS px (the rail itself is a touch wider for padding). */
export const PPTX_THUMB_WIDTH = 64
/** Approximate 16:9 item height before the real render sizes the box — a
 * MINIMUM now (review P3-3): a 4:3 deck's 64px-wide thumb is ~48px tall and
 * the fixed 36px box clipped its bottom. The button height follows the
 * rendered content once the api sizes the inner container. */
const PLACEHOLDER_MIN_HEIGHT = 36

export interface PptxThumbnailRailProps {
  /** The running pptx view API (absent until the content built the deck). */
  api: PptxViewApi | null
  /** Current slide index (0-based) — drives the ring + auto-scroll. */
  currentSlide: number
  onSelect: (index: number) => void
}

export function PptxThumbnailRail({ api, currentSlide, onSelect }: PptxThumbnailRailProps) {
  const { t } = useTranslation()
  const railRef = useRef<HTMLDivElement | null>(null)
  const itemRefs = useRef(new Map<number, HTMLDivElement>())
  const renderedRef = useRef(new Set<number>())
  const disposesRef = useRef(new Map<number, () => void>())
  // Serial render queue — one thumbnail at a time (§2.3).
  const queueRef = useRef<Promise<void>>(Promise.resolve())
  const apiRef = useRef(api)
  apiRef.current = api
  const slideCount = api?.slideCount ?? 0

  const enqueueRender = useCallback((index: number, container: HTMLElement) => {
    if (renderedRef.current.has(index)) return
    renderedRef.current.add(index)
    queueRef.current = queueRef.current
      .then(async () => {
        const current = apiRef.current
        // The container may be gone (toggle off / doc swap) by its turn.
        if (!current || !container.isConnected) return
        const dispose = await current.renderThumbnail(index, container, PPTX_THUMB_WIDTH)
        disposesRef.current.set(index, dispose)
      })
      .catch(() => {
        renderedRef.current.delete(index)
      })
  }, [])

  // Lazy: observe the item boxes; approaching the rail's viewport queues the
  // render. Re-armed when the api appears (slideCount flips 0 → N).
  useEffect(() => {
    const rail = railRef.current
    if (!rail || slideCount === 0) return
    if (typeof IntersectionObserver === 'undefined') {
      // No observer support: render everything (tiny embeds / test DOM only).
      for (const [index, container] of itemRefs.current) enqueueRender(index, container)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          const index = Number((entry.target as HTMLElement).dataset.thumbIndex)
          if (Number.isInteger(index)) enqueueRender(index, entry.target as HTMLElement)
        }
      },
      { root: rail, rootMargin: '240px 0px' },
    )
    for (const container of itemRefs.current.values()) observer.observe(container)
    return () => observer.disconnect()
  }, [slideCount, enqueueRender])

  // Item-level dispose on unmount (toggle off); a document swap is covered by
  // OfficePptxContent's api teardown as well — disposing twice is a no-op.
  useEffect(() => {
    const disposes = disposesRef.current
    return () => {
      for (const dispose of disposes.values()) dispose()
      disposes.clear()
      renderedRef.current.clear()
    }
  }, [])

  // Keep the current thumb visible (thumbnail click / arrow nav / restore).
  useEffect(() => {
    itemRefs.current.get(currentSlide)?.scrollIntoView({ block: 'nearest' })
  }, [currentSlide, slideCount])

  return (
    <div
      ref={railRef}
      data-testid="office-thumb-rail"
      aria-label={t('viewer.pptx.thumbsToggle')}
      className="flex w-[88px] shrink-0 flex-col gap-2 overflow-y-auto border-r border-foreground/5 px-3 py-3"
    >
      {Array.from({ length: slideCount }, (_, index) => {
        const active = index === currentSlide
        return (
          <button
            key={index}
            type="button"
            data-testid={`office-thumb-${index}`}
            aria-label={t('viewer.pptx.thumbAria', { page: index + 1 })}
            aria-current={active || undefined}
            onClick={() => onSelect(index)}
            className={cn(
              'relative mx-auto block w-[64px] cursor-pointer overflow-hidden rounded-[4px] border bg-muted/40 transition-colors hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
              active ? 'border-foreground/70' : 'border-transparent',
            )}
            style={{ minHeight: PLACEHOLDER_MIN_HEIGHT }}
          >
            <div
              ref={(node) => {
                if (node) itemRefs.current.set(index, node)
                else itemRefs.current.delete(index)
              }}
              data-thumb-index={index}
              className="pointer-events-none w-[64px]"
              style={{ transformOrigin: 'top left' }}
            />
          </button>
        )
      })}
    </div>
  )
}
