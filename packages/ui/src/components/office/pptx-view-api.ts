/**
 * PptxViewApi (POO-449 U6a) — the low-level VIEW surface OfficePptxContent
 * hands to its chrome (OfficePreview): slide count, slide navigation, model
 * level text search, in-slide highlight overlays and thumbnail rendering.
 *
 * 定案 §2.3: keep the existing OfficePptxContent architecture — the API rides
 * the SAME library primitives the main frames already use
 * (`searchPresentation` for search — model-level, no rendered DOM needed;
 * `materializeSlideNodes` + `renderSlide` for thumbnails into SEPARATE
 * containers so the POO-321 sizing pass and the main frames stay untouched).
 * The high-level `PptxViewer` class is deliberately NOT adopted (it would
 * reopen every POO-321 sizing regression and the link guard).
 *
 * - search: grouped by `slideIndex`, ascending; an empty (blank) query is []
 *   — the 200ms input debounce lives in the chrome layer (PptxSearchPanel).
 * - highlight: overlays `.polo-pptx-search-hit` divs INSIDE a slide's host,
 *   positioned at the result's intrinsic-slide bounds — the host's
 *   `transform: scale` carries them with the slide, the text itself is never
 *   touched. Rendering waits for `ensureRendered` so an overlay never lands
 *   in an unrendered slide.
 * - renderThumbnail: renders into a caller-owned container at a target width,
 *   sharing the main frames' media cache (`pdfjs:false`, same as the main
 *   frames). Every returned dispose is also tracked here so the CONTENT's
 *   document-swap/unmount cleanup (OfficePptxContent's build teardown) can
 *   release thumbnails the chrome left behind.
 */

import {
  materializeSlideNodes,
  renderSlide,
  searchPresentation,
  type PresentationData,
  type TextSearchResult,
} from '@aiden0z/pptx-renderer/browser'

/** The overlay drawn inside a slide host for one search result. */
export const PPTX_SEARCH_HIT_CLASS = 'polo-pptx-search-hit'
/** Added to the overlay the user actually navigated to. */
export const PPTX_SEARCH_HIT_ACTIVE_CLASS = 'is-active'

/** One slide's matches — `results` carries the intrinsic bounds for highlights. */
export interface PptxSearchHit {
  slideIndex: number
  count: number
  snippet: string
  results: TextSearchResult[]
}

export interface PptxViewApi {
  /** Total slides in the loaded deck. */
  readonly slideCount: number
  /**
   * Scroll the slide frame into view and report the target slide IMMEDIATELY
   * (the chrome's page indicator flips at once, before the scroll settles).
   * Honors `prefers-reduced-motion` (auto instead of smooth).
   */
  goToSlide(index: number): void
  /** Case-insensitive text search grouped per slide, ascending. Blank → []. */
  search(query: string): PptxSearchHit[]
  /**
   * Draw the highlight overlay for ONE result (after the slide is rendered).
   * `active` marks the result the user navigated to (`.is-active`).
   */
  highlight(result: TextSearchResult, options?: { active?: boolean }): Promise<void>
  /** Remove every highlight overlay from every slide. */
  clearHighlights(): void
  /**
   * Render one slide into an EXTERNAL container at `width` CSS px (the
   * thumbnail rail). Resolves to the dispose that removes this thumbnail —
   * also tracked for the content's document-swap/unmount cleanup.
   */
  renderThumbnail(index: number, container: HTMLElement, width: number): Promise<() => void>
}

/** OfficePptxContent internals the API operates on (latest per call). */
export interface PptxViewApiDeps {
  getPresentation(): PresentationData | null
  getSlot(index: number): { frame: HTMLElement; host: HTMLElement } | null
  /** Render a main slide on demand (idempotent per slide). */
  ensureRendered(index: number): Promise<void>
  /** The shared blob-URL cache the main frames render with. */
  getMediaCache(): Map<string, string>
  /** Report the current slide to the chrome (`onCurrentSlideChange`). */
  reportCurrentSlide(index: number): void
}

export interface PptxViewApiHandle {
  api: PptxViewApi
  /** Release chrome-side artifacts (thumbnails, highlights). Content cleanup. */
  dispose(): void
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function clampIndex(index: number, count: number): number {
  const floored = Math.floor(Number.isFinite(index) ? index : 0)
  return Math.min(Math.max(floored, 0), Math.max(0, count - 1))
}

export function createPptxViewApi(deps: PptxViewApiDeps): PptxViewApiHandle {
  /** Thumbnail disposes registered since the last document build. */
  const thumbnailDisposes = new Set<() => void>()

  const slideCount = () => deps.getPresentation()?.slides.length ?? 0

  // Review P3-2: a highlight appends AFTER its `ensureRendered` await — a
  // stale append (the panel closed, or the user clicked another row) would
  // land late on the page. Every `clearHighlights` bumps this generation;
  // an in-flight highlight that was captured before the bump is dropped.
  let highlightGeneration = 0

  const removeHighlights = (): void => {
    const count = slideCount()
    for (let index = 0; index < count; index++) {
      const slot = deps.getSlot(index)
      if (!slot) continue
      for (const node of Array.from(slot.host.querySelectorAll(`.${PPTX_SEARCH_HIT_CLASS}`))) {
        node.remove()
      }
    }
  }

  const api: PptxViewApi = {
    get slideCount(): number {
      return slideCount()
    },

    goToSlide(index: number): void {
      const count = slideCount()
      if (count <= 0) return
      const target = clampIndex(index, count)
      const slot = deps.getSlot(target)
      slot?.frame.scrollIntoView({
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        block: 'start',
      })
      // The chrome flips its indicator at once — the scroll catching up is
      // only visual.
      deps.reportCurrentSlide(target)
    },

    search(query: string): PptxSearchHit[] {
      const presentation = deps.getPresentation()
      const trimmed = query.trim()
      if (!presentation || !trimmed) return []
      const results = searchPresentation(presentation, trimmed, { matchCase: false })
      const bySlide = new Map<number, PptxSearchHit>()
      for (const result of results) {
        const existing = bySlide.get(result.slideIndex)
        if (existing) {
          existing.count += 1
          existing.results.push(result)
        } else {
          bySlide.set(result.slideIndex, {
            slideIndex: result.slideIndex,
            count: 1,
            snippet: result.snippet,
            results: [result],
          })
        }
      }
      return [...bySlide.values()].sort((a, b) => a.slideIndex - b.slideIndex)
    },

    async highlight(result: TextSearchResult, options?: { active?: boolean }): Promise<void> {
      const slot = deps.getSlot(result.slideIndex)
      if (!slot) return
      // An overlay must not land in an unrendered slide — render first.
      const generation = highlightGeneration
      await deps.ensureRendered(result.slideIndex)
      // Review P3-2: a clear/close/newer selection that happened during the
      // await wins — this stale overlay is never appended.
      if (generation !== highlightGeneration) return
      const overlay = document.createElement('div')
      overlay.className = options?.active
        ? `${PPTX_SEARCH_HIT_CLASS} ${PPTX_SEARCH_HIT_ACTIVE_CLASS}`
        : PPTX_SEARCH_HIT_CLASS
      overlay.dataset.hitSlide = String(result.slideIndex)
      // Intrinsic slide coordinates — the host's transform: scale carries the
      // overlay with the slide at every zoom/fit.
      overlay.style.left = `${result.bounds.x}px`
      overlay.style.top = `${result.bounds.y}px`
      overlay.style.width = `${result.bounds.w}px`
      overlay.style.height = `${result.bounds.h}px`
      slot.host.appendChild(overlay)
    },

    clearHighlights(): void {
      // Review P3-2: the bump is what disarms in-flight (stale) highlights.
      highlightGeneration += 1
      removeHighlights()
    },

    async renderThumbnail(index: number, container: HTMLElement, width: number): Promise<() => void> {
      const presentation = deps.getPresentation()
      const slide = presentation?.slides[index]
      if (!presentation || !slide || !(presentation.width > 0) || !(width > 0)) {
        return () => {}
      }
      materializeSlideNodes(presentation, slide)
      const handle = renderSlide(presentation, slide, {
        mediaUrlCache: deps.getMediaCache(),
        // Same as the main frames: no EMF-PDF fallback (no second heavy
        // engine for a legacy-clip corner case).
        pdfjs: false,
      })
      const scale = width / presentation.width
      // The slide renders at INTRINSIC size and a transform scales it — the
      // library's own thumbnail recipe (no thumbnail-only reflow).
      const wrapper = document.createElement('div')
      wrapper.style.position = 'relative'
      wrapper.style.width = `${presentation.width}px`
      wrapper.style.height = `${presentation.height}px`
      wrapper.style.transform = `scale(${scale})`
      wrapper.style.transformOrigin = 'top left'
      wrapper.appendChild(handle.element)
      container.replaceChildren(wrapper)
      container.style.height = `${Math.round(presentation.height * scale)}px`
      let disposed = false
      const dispose = (): void => {
        if (disposed) return
        disposed = true
        thumbnailDisposes.delete(dispose)
        handle.dispose()
        wrapper.remove()
      }
      thumbnailDisposes.add(dispose)
      await handle.ready.catch(() => undefined)
      return dispose
    },
  }

  return {
    api,
    dispose(): void {
      removeHighlights()
      for (const dispose of [...thumbnailDisposes]) dispose()
      thumbnailDisposes.clear()
    },
  }
}
