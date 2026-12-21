/**
 * POO-450 (U8, mechanism 2 — PPT): the element-level hit layer over the
 * rendered slides. The library DOM carries no per-node markers (verified in
 * the POO-450 plan), so the model comes from `buildTextIndex` — the SAME
 * primitives the POO-449 search uses — and each entry's `bounds` positions a
 * transparent hit overlay INSIDE the slide host (intrinsic slide units; the
 * host's `transform: scale` carries the overlays with the slide at every
 * zoom, the same recipe as the search highlights).
 *
 * Selection model (plan 机制 2): a click on an overlay selects the WHOLE
 * element (text = the element's text); a native drag-selection over a
 * rendered slide refines `text` to the selected substring (the tool edits
 * just that span via `find`) while keeping the element anchor from the
 * hit-test at the selection's start point. Overlays are opt-in: they exist
 * only while a FileEditorHost with `selectionAllowed` sits above.
 */

import { buildTextIndex } from '@aiden0z/pptx-renderer/browser'
import type { PresentationData, SlideData, TextIndexEntry } from '@aiden0z/pptx-renderer/browser'
import type { FileEditChangeRecord } from '@polo-ai/shared/protocol'

/** The hit overlay marker — idle DOM (no FileEditorHost) renders none of these. */
export const PPTX_HIT_CLASS = 'polo-pptx-selection-hit'
/** Marks the overlay (and its data) of the CURRENTLY selected element. */
export const PPTX_HIT_SELECTED_CLASS = 'is-selected'
/** U9: the persistent assistant-change mark (the pale yellow place marker). */
export const PPTX_CHANGE_CLASS = 'polo-pptx-change-mark'
export const PPTX_CHANGE_FADING_CLASS = 'is-fading'

/** Which model entries become hit targets. `includeTables: true` so table
 * cells are selectable (the anchor's rowIndex/cellIndex exist for them). */
export const PPTX_INDEX_OPTIONS = { includeGroups: true, includeShapes: true, includeTables: true } as const

/** The slide scoping of `buildTextIndex` — the full-deck index is built once
 * per document and filtered per slide (entries carry `slideIndex`). */
export function buildPptxElementIndex(presentation: PresentationData): TextIndexEntry[] {
  return buildTextIndex(presentation, { ...PPTX_INDEX_OPTIONS })
}

/** The entries of one slide, topmost last (later siblings win hit-tests). */
export function slideElements(entries: TextIndexEntry[], slideIndex: number): TextIndexEntry[] {
  return entries.filter((entry) => entry.slideIndex === slideIndex)
}

/**
 * The cNvPr/@name of every TOP-LEVEL node on a slide (OOXML shape name — the
 * human-facing locate hint). Group children stay raw XML until render, so an
 * entry inside a group falls back to its group ancestor's name.
 */
export function collectSlideShapeNames(slide: SlideData): Map<string, string> {
  const names = new Map<string, string>()
  for (const node of slide.nodes ?? []) {
    if (node && typeof node.id === 'string') {
      names.set(node.id, typeof node.name === 'string' && node.name ? node.name : node.id)
    }
  }
  return names
}

export interface PptxHitPoint {
  x: number
  y: number
}

/**
 * Hit-test one point (intrinsic slide units, from `getBoundingClientRect`
 * math divided by the applied scale) against a slide's element bounds.
 * Returns the LAST entry containing the point — the topmost in z-order —
 * mirroring how the renderer paints later siblings above earlier ones.
 */
export function hitTestPptxElement(
  entries: TextIndexEntry[],
  slideIndex: number,
  point: PptxHitPoint,
): TextIndexEntry | null {
  let hit: TextIndexEntry | null = null
  for (const entry of slideElements(entries, slideIndex)) {
    const { x, y, w, h } = entry.bounds
    if (point.x >= x && point.x <= x + w && point.y >= y && point.y <= y + h) {
      hit = entry
    }
  }
  return hit
}

/** A rendered slide's applied scale (frame width / intrinsic width). */
export function slideScale(frame: HTMLElement, presentation: PresentationData): number {
  const intrinsic = presentation.width
  if (!(intrinsic > 0)) return 1
  const rendered = frame.getBoundingClientRect().width
  return rendered > 0 ? rendered / intrinsic : 1
}

/**
 * Convert a pointer event into intrinsic slide coordinates: the host element
 * carries `transform: scale`, so `getBoundingClientRect()` spans the SCALED
 * box while the overlays' left/top live in UNSCALED units.
 */
export function pointerToIntrinsic(host: HTMLElement, presentation: PresentationData, event: { clientX: number; clientY: number }): PptxHitPoint {
  const box = host.getBoundingClientRect()
  const scale = slideScale(host, presentation)
  const divisor = scale > 0 ? scale : 1
  return {
    x: (event.clientX - box.left) / divisor,
    y: (event.clientY - box.top) / divisor,
  }
}

/**
 * Build the hit overlays for one slide: one absolutely-positioned div per
 * element entry, appended to the slide host (intrinsic coordinates — the
 * host's transform carries them). Returns the remove function.
 */
export function mountPptxHitOverlays(
  host: HTMLElement,
  entries: TextIndexEntry[],
  slideIndex: number,
  handlers: {
    onElementClick(entry: TextIndexEntry, event: PointerEvent): void
  },
): () => void {
  const overlays: HTMLDivElement[] = []
  for (const entry of slideElements(entries, slideIndex)) {
    if (!entry.text || !entry.text.trim()) continue
    const overlay = document.createElement('div')
    overlay.className = PPTX_HIT_CLASS
    overlay.dataset.fileEditor = 'pptx-hit'
    overlay.dataset.hitSlide = String(slideIndex)
    overlay.dataset.hitShape = entry.nodeId
    overlay.style.left = `${entry.bounds.x}px`
    overlay.style.top = `${entry.bounds.y}px`
    overlay.style.width = `${entry.bounds.w}px`
    overlay.style.height = `${entry.bounds.h}px`
    overlay.addEventListener('pointerdown', (event) => {
      // The click selects the element; the drag path (native text selection
      // refinement) hides the layer first via the host listener.
      handlers.onElementClick(entry, event)
    })
    host.appendChild(overlay)
    overlays.push(overlay)
  }
  return () => {
    for (const overlay of overlays) overlay.remove()
  }
}

/** Mark one overlay as the selected element (the visual `is-selected` cue). */
export function markPptxSelectedOverlay(host: HTMLElement, slideIndex: number, nodeId: string | null): void {
  for (const overlay of Array.from(host.querySelectorAll(`.${PPTX_HIT_CLASS}`))) {
    const isTarget = nodeId !== null
      && overlay instanceof HTMLElement
      && overlay.dataset.hitSlide === String(slideIndex)
      && overlay.dataset.hitShape === nodeId
    overlay.classList.toggle(PPTX_HIT_SELECTED_CLASS, isTarget)
  }
}

/**
 * U9: draw the assistant-change marks on one slide — a persistent pale-yellow
 * box at each record's element bounds (the model entries carry them; the hit
 * layer's recipe). Fading toggles the CSS transition's target class; removal
 * happens when the highlight batch clears. Returns the remove function.
 */
export function mountPptxChangeOverlays(
  host: HTMLElement,
  entries: TextIndexEntry[],
  slideIndex: number,
  records: readonly FileEditChangeRecord[],
  fading: boolean,
): () => void {
  const overlays: HTMLDivElement[] = []
  for (const record of records) {
    const anchor = record.anchor
    if (anchor.kind !== 'pptx' || anchor.slideIndex !== slideIndex) continue
    const entry = slideElements(entries, slideIndex).find((candidate) => candidate.nodeId === anchor.shapeId)
    if (!entry) continue
    const overlay = document.createElement('div')
    overlay.className = PPTX_CHANGE_CLASS
    overlay.dataset.fileEditor = 'pptx-change'
    overlay.dataset.changeId = record.id
    overlay.style.left = `${entry.bounds.x}px`
    overlay.style.top = `${entry.bounds.y}px`
    overlay.style.width = `${entry.bounds.w}px`
    overlay.style.height = `${entry.bounds.h}px`
    if (fading) overlay.classList.add(PPTX_CHANGE_FADING_CLASS)
    host.appendChild(overlay)
    overlays.push(overlay)
  }
  return () => {
    for (const overlay of overlays) overlay.remove()
  }
}

/** Drop every change mark from a slide host. */
export function clearPptxChangeOverlays(host: HTMLElement): void {
  for (const overlay of Array.from(host.querySelectorAll(`.${PPTX_CHANGE_CLASS}`))) overlay.remove()
}

/** The selected-substring window sent alongside an element anchor. */
export function substringWithinElement(elementText: string, selectedText: string): boolean {
  if (!selectedText) return false
  return elementText.includes(selectedText.trim()) || selectedText.includes(elementText.trim())
}
