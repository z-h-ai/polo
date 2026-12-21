/**
 * Zoom-fit DOM helpers (POO-449 U9) — shared by the overlay zoom hosts
 * (code / multi-diff full-screen previews). The rule mirrors OfficePreview's
 * fit-width: fit only SHRINKS an actual overflow, never enlarges, and the
 * SCROLL container (which carries no zoom itself) is the measuring stick —
 * its clientWidth/scrollWidth are outer units that already include the
 * content's current zoom.
 */

function isScrollable(node: HTMLElement): boolean {
  const style = window.getComputedStyle(node)
  return /(auto|scroll)/.test(`${style.overflowY}${style.overflow}`)
}

/** Nearest ancestor (or self) with a scrollable overflow, for fit math. */
export function findScrollParent(element: HTMLElement | null): HTMLElement | null {
  let node = element?.parentElement ?? null
  while (node) {
    if (isScrollable(node)) return node
    node = node.parentElement
  }
  return null
}

/**
 * The new zoom that lands the zoomed wrapper's content within the scroll
 * container's width — or `null` when there is nothing to shrink (no
 * overflow, no scroll container, or nothing measurable). One proportion
 * lands the fit: `current × clientWidth / scrollWidth`.
 */
export function computeFitShrinkZoom(wrapper: HTMLElement | null): number | null {
  if (!wrapper) return null
  const scroll = findScrollParent(wrapper)
  if (!scroll) return null
  const available = scroll.clientWidth
  const contentWidth = scroll.scrollWidth
  if (!(available > 0) || !(contentWidth > available)) return null
  const current = Number.parseFloat(wrapper.style.zoom || '1') || 1
  const next = current * (available / contentWidth)
  // Only shrink, never enlarge; never below the zoom floor.
  if (next >= current) return null
  return Math.max(0.25, next)
}
