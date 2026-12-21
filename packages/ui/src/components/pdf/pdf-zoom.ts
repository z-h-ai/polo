/**
 * pdf-zoom (POO-449 U5) — pure zoom math for PdfPagedViewer, kept free of
 * React so the gear table / fit rules are directly unit-testable.
 *
 * Render priority: fit-width → `width = 可视宽 − 2×16`; fit-page →
 * `min(可视宽/页宽, 可视高/页高)` (page's natural size comes from
 * `page.getViewport({ scale: 1 })`); manual → `scale`. −/+ walk a fixed
 * gear table relative to the current EFFECTIVE zoom and switch to manual.
 */

export type PdfZoomMode = 'fit-width' | 'fit-page' | 'manual'

export interface PdfZoomState {
  mode: PdfZoomMode
  /** Manual scale (the value honored when `mode` is `'manual'`). */
  scale: number
}

/** −/+ gear table; 100% sits exactly on a step. */
export const PDF_ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4] as const

export const PDF_ZOOM_MIN: number = PDF_ZOOM_STEPS[0] ?? 0.25
export const PDF_ZOOM_MAX: number = PDF_ZOOM_STEPS[PDF_ZOOM_STEPS.length - 1] ?? 4

/** fit-width keeps this much horizontal breathing room on both sides. */
export const PDF_FIT_WIDTH_PADDING = 16

/**
 * Review P2-6: fit-page subtracts the viewer body's `p-4` padding from BOTH
 * dimensions (PdfPagedViewer wraps the page in `p-4` — a page scaled to the
 * bare container height left the bottom 16px under the fold and triggered a
 * scrollbar).
 */
export const PDF_FIT_PAGE_PADDING = 16

export function clampPdfScale(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return PDF_ZOOM_MIN
  return Math.min(PDF_ZOOM_MAX, Math.max(PDF_ZOOM_MIN, scale))
}

/**
 * The next/previous gear RELATIVE to `current` (which may sit between steps
 * when a fit computation produced an odd scale). Returns the clamped end
 * value when `current` is already past the last step in the direction.
 */
export function nextPdfZoomStep(current: number, direction: 1 | -1): number {
  const epsilon = 1e-6
  if (direction > 0) {
    for (const step of PDF_ZOOM_STEPS) {
      if (step > current + epsilon) return step
    }
    return PDF_ZOOM_MAX
  }
  for (let index = PDF_ZOOM_STEPS.length - 1; index >= 0; index -= 1) {
    const step = PDF_ZOOM_STEPS[index]
    if (step !== undefined && step < current - epsilon) return step
  }
  return PDF_ZOOM_MIN
}

export interface PdfPageSize {
  width: number
  height: number
}

export interface PdfContainerSize {
  width: number
  height: number
}

function hasUsableContainer(container: PdfContainerSize | null): container is PdfContainerSize {
  return !!container && container.width > 0 && container.height > 0
}

function hasUsablePage(page: PdfPageSize | null): page is PdfPageSize {
  return !!page && page.width > 0 && page.height > 0
}

/** fit-width scale: usable width minus the symmetric padding, over the page. */
export function fitWidthScale(containerWidth: number, pageWidth: number): number {
  return (containerWidth - 2 * PDF_FIT_WIDTH_PADDING) / pageWidth
}

/** fit-page scale: the whole page must fit the container MINUS the `p-4`
 * body padding on both axes (review P2-6). */
export function fitPageScale(container: PdfContainerSize, page: PdfPageSize): number {
  const usableWidth = container.width - 2 * PDF_FIT_PAGE_PADDING
  const usableHeight = container.height - 2 * PDF_FIT_PAGE_PADDING
  if (!(usableWidth > 0) || !(usableHeight > 0)) return 0
  return Math.min(usableWidth / page.width, usableHeight / page.height)
}

/**
 * The CSS width to hand react-pdf's `<Page width>` for the current zoom
 * state — `null` when the inputs are not measurable yet (the viewer then
 * renders at the page's natural size).
 */
export function computePdfRenderWidth(
  zoom: PdfZoomState,
  container: PdfContainerSize | null,
  page: PdfPageSize | null,
): number | null {
  if (!hasUsablePage(page)) return null
  if (zoom.mode === 'manual') {
    return Math.max(1, page.width * clampPdfScale(zoom.scale))
  }
  if (!hasUsableContainer(container)) return null
  if (zoom.mode === 'fit-width') {
    if (!(container.width > 2 * PDF_FIT_WIDTH_PADDING)) return null
    return Math.max(1, container.width - 2 * PDF_FIT_WIDTH_PADDING)
  }
  const pageScale = fitPageScale(container, page)
  if (!(pageScale > 0)) return null
  return Math.max(1, page.width * pageScale)
}

/**
 * The scale the ZoomControl should DISPLAY for the current state — fit
 * modes derive it from the live container/page sizes, manual uses its own.
 * Falls back to the stored manual scale when a fit mode cannot be measured.
 */
export function effectivePdfZoomScale(
  zoom: PdfZoomState,
  container: PdfContainerSize | null,
  page: PdfPageSize | null,
): number {
  const manual = clampPdfScale(zoom.scale)
  if (zoom.mode === 'manual' || !hasUsablePage(page) || !hasUsableContainer(container)) {
    return manual
  }
  if (zoom.mode === 'fit-width') {
    const scale = fitWidthScale(container.width, page.width)
    return scale > 0 ? scale : manual
  }
  const scale = fitPageScale(container, page)
  return scale > 0 ? scale : manual
}
