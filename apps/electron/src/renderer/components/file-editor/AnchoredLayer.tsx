/**
 * POO-450 (U7): the anchored floating layer. Cards render inside the file
 * area's own DOM (absolutely positioned over it) — never a body portal — so
 * they unmount with the tab and cannot linger over other panes (POO-449's
 * residue lesson). Geometry recalculates on scroll/resize/zoom through a
 * rAF-throttled measure so anchored cards track the viewport without
 * re-rendering the document itself.
 */

import { useEffect, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'

export interface AnchoredLayerRect {
  width: number
  height: number
}

interface UseAnchoredLayerRectResult {
  rect: AnchoredLayerRect | null
  /** Re-measure manually (e.g. after a zoom change U8 knows about). */
  remeasure(): void
}

/**
 * Track the container's box with a rAF-throttled recompute. Scroll events are
 * captured at the window level (scroll does not bubble); ResizeObserver covers
 * layout/zoom-driven size changes.
 */
export function useAnchoredLayerRect(containerRef: RefObject<HTMLElement | null>): UseAnchoredLayerRectResult {
  const [rect, setRect] = useState<AnchoredLayerRect | null>(null)
  const frameRef = useRef<number | null>(null)
  const measureRef = useRef<() => void>(() => {})

  useEffect(() => {
    const measure = () => {
      if (frameRef.current !== null) return
      frameRef.current = window.requestAnimationFrame(() => {
        frameRef.current = null
        const container = containerRef.current
        if (!container) return
        const box = container.getBoundingClientRect()
        setRect((previous) => {
          if (previous && previous.width === box.width && previous.height === box.height) return previous
          return { width: box.width, height: box.height }
        })
      })
    }
    measureRef.current = measure
    measure()
    window.addEventListener('scroll', measure, { capture: true, passive: true })
    window.addEventListener('resize', measure, { passive: true })
    const observer = typeof ResizeObserver === 'function'
      ? new ResizeObserver(measure)
      : null
    if (observer && containerRef.current) observer.observe(containerRef.current)
    return () => {
      window.removeEventListener('scroll', measure, { capture: true })
      window.removeEventListener('resize', measure)
      observer?.disconnect()
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
  }, [containerRef])

  return { rect, remeasure: () => measureRef.current() }
}

export interface AnchoredLayerProps {
  /** The file-area element the layer spans (must be positioned or made so). */
  containerRef: RefObject<HTMLElement | null>
  /**
   * Cards. A function receives the tracked container rect for positioning.
   * Null/undefined children render NOTHING — an idle file has zero
   * `data-file-editor-*` nodes (UEE-33).
   */
  children?: ReactNode | ((rect: AnchoredLayerRect | null) => ReactNode)
}

export function AnchoredLayer({ containerRef, children }: AnchoredLayerProps) {
  const { rect } = useAnchoredLayerRect(containerRef)
  if (children === null || children === undefined) return null
  return (
    <div
      data-file-editor-layer=""
      className="pointer-events-none absolute inset-0 z-40"
    >
      <div className="relative h-full w-full">
        {typeof children === 'function' ? children(rect) : children}
      </div>
    </div>
  )
}
