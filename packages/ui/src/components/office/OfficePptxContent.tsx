/**
 * POO-304 (D8) — the PowerPoint (.pptx) renderer,
 * `@aiden0z/pptx-renderer@1.2.4` (pinned, patched — the tooltip escape lives
 * in the vendored patch, guaranteed by the marker tests + the build-output
 * assertion, never by this file).
 *
 * Structure borrowed from ZCode's PptxView (office-runtime): lazy zip media
 * parse with the library's RECOMMENDED_ZIP_LIMITS, `lazySlides: true`, one
 * scaled frame per slide rendered ON DEMAND via an IntersectionObserver,
 * shared blob media cache revoked on unmount. Polo scope is READ-ONLY
 * display: no selection/reveal/find machinery (U4 renders 接近原排版; the
 * quality bar is the library's own, Spec 第四节).
 *
 * Security: slide hyperlinks arrive through `renderSlide`'s `onNavigate` —
 * external URLs pass the SAME `safeDocumentLink` allow-list as every other
 * document link before reaching the host's url branch; slide jumps scroll.
 *
 * POO-321 (OFFSZ): frame sizing is a RE-RUNNABLE layout pass driven by a
 * ResizeObserver — slides fit the pane's CURRENT width (mount-time zero width
 * waits instead of clamping to 200px; panel resizes re-fit with style updates
 * only). POO-321 复查 (P1): the observed/measured node is the HOST's unzoomed
 * scroll container (`OfficePreview`'s office-preview-scroll via
 * `getOuterSizing`) whenever provided — the component's own root sits INSIDE
 * OfficePreview's zoom wrapper and Chromium reports a zoomed subtree's
 * clientWidth in units that track the zoom, so self-observation re-fit the
 * frames on every zoom step and cancelled the zoom. Direct mounts (isolated
 * tests, non-zoom hosts) keep the own-root fallback. onReady keeps its
 * 「首帧已绘制」 meaning: it fires only after the first slide painted at a
 * REAL width.
 */

import { useEffect, useRef, useState } from 'react'
import {
  RECOMMENDED_ZIP_LIMITS,
  buildPresentation,
  materializeSlideNodes,
  parseZipLazyMedia,
  renderSlide,
  type PresentationData,
  type SlideHandle,
  type TextIndexEntry,
} from '@aiden0z/pptx-renderer/browser'
import { installLinkGuard, safeDocumentLink } from './office-link-guard'
import { createPptxViewApi, PPTX_SEARCH_HIT_ACTIVE_CLASS, PPTX_SEARCH_HIT_CLASS, type PptxViewApiHandle } from './pptx-view-api'
import {
  PPTX_CHANGE_CLASS,
  PPTX_CHANGE_FADING_CLASS,
  PPTX_HIT_CLASS,
  buildPptxElementIndex,
  clearPptxChangeOverlays,
  collectSlideShapeNames,
  hitTestPptxElement,
  markPptxSelectedOverlay,
  mountPptxChangeOverlays,
  mountPptxHitOverlays,
  pointerToIntrinsic,
} from './pptx-selection-adapter'
import { truncateFileSelectionText, useOptionalFileEditorViewerContext } from '../../components/file-editor'
import { useViewerViewState } from '../../context/viewer-state'
import type { OfficeContentProps } from './OfficePreview'

/** Gutter between slides (px). */
const GAP = 16

/**
 * POO-321 复查 (P2-2): quiet period after the last successful sizing pass
 * before the lazy-render IntersectionObserver attaches. The parking→embed
 * open springs the pane from 0% to its final width in a burst of resize
 * callbacks — while the frames are still tiny, EVERY slide fits inside
 * viewport+800px, so an observer attached mid-spring materializes the whole
 * deck before any scroll (probe: 7–11 of 11 pages). Attaching only after the
 * width has stopped changing restores the on-demand contract.
 */
const SIZE_STABLE_DELAY_MS = 350

/**
 * Slide frame styling — a scoped stylesheet (not inline styles) because the
 * frames are DOM-built; the quiet paper shadow matches the docx pages.
 */
const PPTX_FRAME_CLASS = 'polo-pptx-frame'
const PPTX_FRAME_STYLE_ID = 'polo-pptx-frame-style'

function ensurePptxFrameStyles(): void {
  if (document.getElementById(PPTX_FRAME_STYLE_ID)) return
  const style = document.createElement('style')
  style.id = PPTX_FRAME_STYLE_ID
  style.textContent = [
    `.${PPTX_FRAME_CLASS} {`,
    '  position: relative;',
    '  margin: 0 auto 16px;',
    '  overflow: hidden;',
    /* POO-452 B2 (D2): 真阴影退 1px 细线（shadow-thin 等值），写死白底/石板灰改令牌色跟主题走 */
    '  background: var(--surface);',
    '  box-shadow: 0 0 0 1px rgba(var(--foreground-rgb), 0.06);',
    '}',
    // POO-449 U6a: the search overlays live INSIDE the scaled host, so the
    // coordinates are intrinsic slide units — no zoom math here. Non-zero
    // text stays untouched (pointer-events none).
    `.${PPTX_SEARCH_HIT_CLASS} {`,
    '  position: absolute;',
    '  pointer-events: none;',
    '  border-radius: 2px;',
    '  background: rgba(250, 204, 21, 0.35);',
    '  outline: 1px solid rgba(202, 138, 4, 0.55);',
    '  z-index: 5;',
    '}',
    `.${PPTX_SEARCH_HIT_CLASS}.${PPTX_SEARCH_HIT_ACTIVE_CLASS} {`,
    '  background: rgba(250, 204, 21, 0.55);',
    '  outline: 2px solid rgba(202, 138, 4, 0.85);',
    '}',
  ].join('\n')
  document.head.appendChild(style)
}

/** The selection hit-layer stylesheet (POO-450 U8) — mounted once, like the
 * frame styles above, and keyed on its own id so idle hosts never add it. */
const PPTX_HIT_STYLE_ID = 'polo-pptx-selection-hit-style'

function ensurePptxHitStyles(): void {
  if (document.getElementById(PPTX_HIT_STYLE_ID)) return
  const style = document.createElement('style')
  style.id = PPTX_HIT_STYLE_ID
  style.textContent = [
    `.${PPTX_HIT_CLASS} {`,
    '  position: absolute;',
    '  border-radius: 2px;',
    '  background: transparent;',
    '  outline: 1px dashed transparent;',
    '  cursor: pointer;',
    '  z-index: 6;',
    '}',
    `.${PPTX_HIT_CLASS}:hover {`,
    '  background: rgba(59, 130, 246, 0.08);',
    '  outline-color: rgba(59, 130, 246, 0.45);',
    '}',
    `.${PPTX_HIT_CLASS}.is-selected {`,
    '  background: rgba(59, 130, 246, 0.12);',
    '  outline: 1.5px solid rgba(59, 130, 246, 0.8);',
    '}',
    // U9: the assistant-change marks (persistent pale yellow; they fade with
    // the result card through the .is-fading transition).
    `.${PPTX_CHANGE_CLASS} {`,
    '  position: absolute;',
    '  pointer-events: none;',
    '  border-radius: 2px;',
    '  background: rgba(250, 204, 21, 0.35);',
    '  outline: 1px solid rgba(202, 138, 4, 0.55);',
    '  z-index: 5;',
    '  transition: opacity 300ms ease;',
    '}',
    `.${PPTX_CHANGE_CLASS}.${PPTX_CHANGE_FADING_CLASS} {`,
    '  opacity: 0;',
    '}',
  ].join('\n')
  document.head.appendChild(style)
}

interface Slot {
  frame: HTMLDivElement
  host: HTMLDivElement
  handle?: SlideHandle
  ready?: Promise<void>
}

/** POO-450 U8: which slide a DOM node belongs to (host containment walk),
 * null when the node sits outside every slide host. */
function slideIndexOfNode(node: Node | null, currentSlots: Slot[]): number | null {
  if (!node) return null
  const element = node instanceof Element ? node : node.parentElement
  if (!element) return null
  for (let index = 0; index < currentSlots.length; index++) {
    const slot = currentSlots[index]
    if (slot && slot.host.contains(element)) return index
  }
  return null
}

export default function OfficePptxContent({
  bytes,
  onOpenLink,
  onReady,
  onFailed,
  getOuterSizing,
  viewApiRef,
  onCurrentSlideChange,
}: OfficeContentProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const callbacks = useRef({ onOpenLink, onReady, onFailed, onCurrentSlideChange })
  callbacks.current = { onOpenLink, onReady, onFailed, onCurrentSlideChange }
  // POO-321 复查 (P1): the host's zoom-invariant sizing source, latest
  // identity per render (the effects below read it at call time).
  const getOuterSizingRef = useRef(getOuterSizing)
  getOuterSizingRef.current = getOuterSizing
  // POO-321 复查 (P2-1): the build effect's cancellation as seen from the
  // OTHER effects — the build path guards its own `cancelled` closure, but
  // the deferred first-frame render in the ResizeObserver callback can
  // outlive an unmount or a document swap and must not report the OLD
  // document's readiness afterwards.
  const docCancelledRef = useRef(false)
  // Presentation + slots live in refs (built imperatively); `buildToken` only
  // triggers the render-observer effect.
  const presentation = useRef<PresentationData | null>(null)
  const slots = useRef<Slot[]>([])
  const mediaCache = useRef(new Map<string, string>())
  const [buildToken, setBuildToken] = useState(0)
  // POO-321 (OFFSZ-01): the frame-sizing pass, re-runnable — the build effect
  // runs it once and the ResizeObserver effect re-runs it on every panel
  // resize (rAF-throttled).
  const layoutRef = useRef<() => boolean>(() => false)
  // onReady means 「the first frame HAS painted at a REAL width」: true once
  // ensureRendered(0) + onReady ran (build-time when the pane had a width,
  // else deferred to the first real-width ResizeObserver callback).
  const firstFrameReadyRef = useRef(false)
  // POO-321 复查 (P2-2): flips to ≥1 SIZE_STABLE_DELAY_MS after the FIRST
  // successful sizing pass stopped being followed by further ones — the
  // lazy-render IntersectionObserver waits for it so the opening pane's
  // near-zero frames never all count as 「in viewport」.
  const [sizedToken, setSizedToken] = useState(0)
  // POO-449 U6a: the view API handed to the chrome (search / highlights /
  // thumbnails / slide navigation). Built per document; disposed in the build
  // teardown below (thumbnails + highlights ride the same lifecycle as the
  // media cache).
  const apiHandleRef = useRef<PptxViewApiHandle | null>(null)
  // POO-449 U6a: the saved slide is restored ONCE per document, at the first
  // frame-ready moment (a real pane width + slide 1 painted) — scrollIntoView
  // against unsized frames (the zero-width mount) would land nowhere.
  const restoredRef = useRef(false)
  // Latest saved viewer state for the restore (read at the ready moment, not
  // captured by the build effect's closure).
  const savedViewerState = useViewerViewState()
  const savedViewerStateRef = useRef(savedViewerState)
  savedViewerStateRef.current = savedViewerState
  // The slide frames currently pressed by the scroll container's TOP EDGE —
  // the current-page source of truth (§U6a: the frame the top edge line rests
  // on; in the gaps between frames the set empties and the value HOLDS).
  const topEdgeSlidesRef = useRef<Set<number>>(new Set())

  // ── POO-450 U8: the point-and-say selection adapter (opt-in) ────────────
  // Without a FileEditorHost above (or with selection disallowed) this stays
  // completely inert — zero extra DOM (UEE-33). The latest context rides a
  // ref so the hit handlers never capture a stale closure.
  const editorContext = useOptionalFileEditorViewerContext()
  const selectionEnabled = !!editorContext && editorContext.selectionAllowed
  const editorContextRef = useRef(editorContext)
  editorContextRef.current = editorContext

  // POO-449 U6a: report the current slide to the chrome (header indicator +
  // viewer-state persistence). `total` rides along so the chrome can render
  // 「3 / 12」 without a second channel.
  const reportSlide = (index: number): void => {
    const total = presentation.current?.slides.length ?? 0
    callbacks.current.onCurrentSlideChange?.(index, total)
  }

  // POO-449 U6a: restore the saved slide (viewer-state bucket via the host's
  // provider) once per document, at the first frame-ready moment — going home
  // and back must land on the slide the user left (UEV-01). A saved 0/absent
  // stays at slide 1; the restore goes through the SAME goToSlide path the
  // chrome uses, so the chrome's indicator reports the target immediately.
  const maybeRestoreSavedSlide = (): void => {
    if (restoredRef.current) return
    restoredRef.current = true
    const saved = savedViewerStateRef.current.slideIndex
    if (typeof saved === 'number' && saved >= 1) {
      apiHandleRef.current?.api.goToSlide(Math.floor(saved))
      return
    }
    reportSlide(0)
  }

  useEffect(() => {
    const list = listRef.current
    if (!list) return
    let cancelled = false
    docCancelledRef.current = false
    restoredRef.current = false
    topEdgeSlidesRef.current = new Set()
    let built: PresentationData | null = null

    ;(async () => {
      const files = await parseZipLazyMedia(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, RECOMMENDED_ZIP_LIMITS)
      if (cancelled) return
      built = buildPresentation(files, { lazySlides: true })
      presentation.current = built

      list.replaceChildren()
      slots.current = built.slides.map((_, index) => {
        ensurePptxFrameStyles()
        const frame = document.createElement('div')
        frame.className = PPTX_FRAME_CLASS
        frame.dataset.slideIndex = String(index)
        // POO-321: frames are created UNMEASURED — the layout pass below (and
        // the ResizeObserver after it) owns width/height/scale. The old
        // `Math.max(200, …)` mount-time clamp is GONE: it turned a zero-width
        // pane (embed/parking mount, hidden pane) into every slide rendering
        // as an unreadable 200px strip that never recovered.
        const host = document.createElement('div')
        host.style.position = 'absolute'
        host.style.left = '0'
        host.style.top = '0'
        host.style.width = `${built!.width}px`
        host.style.height = `${built!.height}px`
        host.style.transformOrigin = 'top left'
        frame.appendChild(host)
        list!.appendChild(frame)
        return { frame, host }
      })

      // POO-321 (OFFSZ-01) — the sizing pass. Reads the pane width fresh every
      // call; already-rendered slides only get style updates (no re-render —
      // the rendered SVG subtree is resolution-independent through the
      // transform).
      //
      // POO-321 复查 (P1) — CSS `zoom` note, MEASURED on real Electron: this
      // component lives inside OfficePreview's zoom wrapper
      // (`<div style={{ zoom: scale }}>`) and in Chromium a zoomed subtree's
      // clientWidth TRACKS the zoom — the old own-root read re-fit the frames
      // on every zoom step and cancelled the zoom (probe: 100%→576px frames,
      // 57%→602px, 245%→485px; zoom could neither shrink nor enlarge). The
      // width therefore comes from the host's UNZOOMED scroller via
      // `getOuterSizing` when provided (its clientWidth minus the zoom
      // wrapper's padding — zoom-invariant, so zoom steps stop re-layouting
      // and the frame's local width stays fixed after the first fit, CSS zoom
      // alone scaling the visuals like docx/xlsx: 50%→288px, 200%→1152px +
      // horizontal scroll). Without the hook (direct mounts, isolated tests)
      // the fallback stays the own-root read, unchanged.
      layoutRef.current = () => {
        const pres = presentation.current
        if (!pres || !(pres.width > 0) || !(pres.height > 0)) return false
        const outer = getOuterSizingRef.current?.()
        const paneWidth = ((outer ? outer.clientWidth : scrollRef.current?.clientWidth) ?? 0) - GAP * 2
        // 零宽守卫 ONLY — no minimum clamp: a ≤0 width leaves the frames
        // unsized (nothing rendered yet) and waits for the ResizeObserver's
        // first real-width callback. 200px is never a final render width.
        if (!(paneWidth > 0)) return false
        const scale = paneWidth / pres.width
        for (const slot of slots.current) {
          slot.frame.style.width = `${Math.round(pres.width * scale)}px`
          slot.frame.style.height = `${Math.round(pres.height * scale)}px`
          slot.host.style.transform = `scale(${scale})`
        }
        return true
      }

      // POO-449 U6a: the chrome-facing view API — search, highlights,
      // thumbnails, slide navigation. Rebuilt per document; the previous
      // handle's thumbnails/highlights release before the new build's frames
      // replace the DOM.
      apiHandleRef.current?.dispose()
      const handle = createPptxViewApi({
        getPresentation: () => presentation.current,
        getSlot: (index) => {
          const slot = slots.current[index]
          return slot ? { frame: slot.frame, host: slot.host } : null
        },
        ensureRendered,
        getMediaCache: () => mediaCache.current,
        reportCurrentSlide: reportSlide,
      })
      apiHandleRef.current = handle
      if (viewApiRef) viewApiRef.current = handle.api

      setBuildToken((token) => token + 1)
      // The FIRST slide paints immediately — and readiness is only reported
      // once it HAS painted (U4 review P2: onReady used to fire before the
      // first renderSlide even started). POO-321: readiness ALSO requires a
      // real pane width — mounted at width 0 (embed/parking flow) the first
      // render + onReady defer to the ResizeObserver's first real-width
      // layout, so 「ready」 never describes an invisible/zero-width document.
      if (layoutRef.current()) {
        firstFrameReadyRef.current = true
        await ensureRendered(0)
        if (!cancelled) {
          maybeRestoreSavedSlide()
          callbacks.current.onReady()
        }
      }
    })().catch((error: unknown) => {
      if (!cancelled) callbacks.current.onFailed(error)
    })

    return () => {
      cancelled = true
      docCancelledRef.current = true
      layoutRef.current = () => false
      firstFrameReadyRef.current = false
      // POO-321 复查 (P2-2): a swapped document re-runs the sizing ladder —
      // the lazy-render observer must wait out the NEW stability window too.
      setSizedToken(0)
      for (const slot of slots.current) slot.handle?.dispose()
      slots.current = []
      // POO-449 U6a: the chrome's artifacts (thumbnail handles, highlight
      // overlays) release with the document — BEFORE the shared blob URLs
      // revoke, since rendered thumbnails reference them.
      apiHandleRef.current?.dispose()
      apiHandleRef.current = null
      if (viewApiRef) viewApiRef.current = null
      topEdgeSlidesRef.current = new Set()
      presentation.current = null
      for (const url of mediaCache.current.values()) URL.revokeObjectURL(url)
      mediaCache.current.clear()
    }
  }, [bytes])

  // POO-321 (OFFSZ-01/03): re-run the sizing pass whenever the pane's box
  // changes — the initial zero-width mount (ResizeObserver fires an initial
  // callback on observe), the sidebar pane's drag/keyboard resize, and the
  // parking→embed reveal all land here. rAF-throttled; the first real-width
  // pass also performs the deferred first-frame render + onReady.
  //
  // POO-321 复查 (P1): the OBSERVED node is the host's UNZOOMED scroll
  // container when `getOuterSizing` is provided — NOT this component's own
  // root, which sits inside OfficePreview's zoom wrapper (the content root
  // in the zoom subtree). Chromium reports a zoomed subtree's clientWidth in
  // units that track the zoom, so observing the own root re-fit the frames
  // on every zoom step and cancelled the zoom; the outer scroller never
  // resizes on zoom, so zoom steps stop triggering re-layouts. Direct mounts
  // (tests, non-zoom hosts) keep observing the own root.
  useEffect(() => {
    const observed = getOuterSizingRef.current?.()?.element ?? scrollRef.current
    if (!observed || typeof ResizeObserver === 'undefined') return
    let frame = 0
    // POO-321 复查 (P2-2): every SUCCESSFUL sizing pass re-arms this quiet
    // timer; the lazy-render observer attaches only once the passes have
    // stopped (SIZE_STABLE_DELAY_MS without a following one) — see
    // `sizedToken` below.
    let stableTimer: ReturnType<typeof setTimeout> | undefined
    const markSizingStable = () => {
      clearTimeout(stableTimer)
      stableTimer = setTimeout(() => {
        stableTimer = undefined
        setSizedToken((token) => token + 1)
      }, SIZE_STABLE_DELAY_MS)
    }
    const observer = new ResizeObserver(() => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (!layoutRef.current()) return
        markSizingStable()
        if (!firstFrameReadyRef.current) {
          firstFrameReadyRef.current = true
          void ensureRendered(0).then(() => {
            // POO-321 复查 (P2-1): the render is async — an unmount or a
            // document swap while it was pending must not report the OLD
            // document's readiness (the build path guards the same way).
            if (!docCancelledRef.current) {
              // POO-449 U6a: the deferred first-frame render is also the
              // restore moment for the zero-width mount (parking→embed).
              maybeRestoreSavedSlide()
              callbacks.current.onReady()
            }
          })
        }
      })
    })
    observer.observe(observed)
    return () => {
      observer.disconnect()
      if (frame) cancelAnimationFrame(frame)
      clearTimeout(stableTimer)
    }
  }, [])

  /** Render one slide into its slot (idempotent — the ready promise is kept). */
  const ensureRendered = (index: number): Promise<void> => {
    const built = presentation.current
    const slot = slots.current[index]
    const slide = built?.slides[index]
    if (!built || !slot || !slide) return Promise.resolve()
    if (slot.ready) return slot.ready
    materializeSlideNodes(built, slide)
    const handle = renderSlide(built, slide, {
      mediaUrlCache: mediaCache.current,
      // No EMF-PDF fallback: pdf.js would add a second heavy engine for a
      // legacy-clip corner case (ZCode disables it the same way).
      pdfjs: false,
      onNavigate: (target) => {
        if (target.url) {
          const safe = safeDocumentLink(target.url)
          if (safe) callbacks.current.onOpenLink(safe)
          return
        }
        if (typeof target.slideIndex === 'number') {
          slots.current[target.slideIndex]?.frame.scrollIntoView({ behavior: 'smooth', block: 'start' })
        }
      },
    })
    slot.handle = handle
    slot.host.insertBefore(handle.element, slot.host.firstChild)
    const ready = handle.ready.catch(() => undefined)
    slot.ready = ready
    return ready
  }

  // Lazy-render slides as they approach the VIEWPORT — `root: null` on
  // purpose (U4 review P2): this component's own root is a non-scrolling
  // auto-height box, and observing against it made every frame intersect on
  // every frame check (30/30 in the review's probe) — the lazy render was
  // de-facto eager. The REAL scroller is the host's pane above this
  // component; the document viewport already accounts for that clipping (a
  // frame scrolled out of the pane's overflow has an empty intersectionRect).
  // U4b 复查 随批改进 5 — about the margin, AS MEASURED: the 800px
  // rootMargin is best-effort only and does NOT guarantee a prefetch — under
  // a fast scroll a new slide still paints when it ENTERS the panel, not one
  // screen ahead. The delay is the renderer's own mount cost per slide; do
  // not rely on the margin for smoothness. (The fix that mattered —
  // `root: null` — stays.)
  //
  // POO-321 复查 (P2-2): the observer waits for `sizedToken` — the first
  // sizing pass that stayed un-followed for SIZE_STABLE_DELAY_MS. Attached
  // mid-open, viewport+800px swallowed every near-zero frame and the whole
  // deck materialized before any scroll (probe: 7–11/11 pages). Attaching
  // after the open settles keeps on-demand rendering; the initial callbacks
  // then report the REAL viewport intersections, so the visible slides still
  // paint immediately (no onReady coupling — readiness rides the sizing
  // pass, not this observer).
  useEffect(() => {
    if (!presentation.current || sizedToken === 0) return
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          const index = slots.current.findIndex((slot) => slot.frame === entry.target)
          if (index >= 0) void ensureRendered(index)
        }
      },
      { root: null, rootMargin: '800px 0px' },
    )
    for (const slot of slots.current) observer.observe(slot.frame)
    return () => observer.disconnect()
  }, [buildToken, sizedToken])

  // POO-449 U6a — the CURRENT-SLIDE tracking (opt-in: the chrome passes
  // `onCurrentSlideChange`/`viewApiRef`). §U6a 定案: the current page is the
  // frame the OUTER SCROLLER'S TOP EDGE rests on. The observer's root is that
  // scroller shrunk to a thin line at its top edge (bottom rootMargin
  // −99.9%); a frame intersecting the line is 「压着」 it. Frames parked IN a
  // gap leave the set empty and the last value HOLDS. Of the (at most two)
  // frames on the line the LATER one wins — its top edge has already passed.
  // `goToSlide` reports its target immediately (the api), so the indicator
  // never waits for the scroll to settle.
  useEffect(() => {
    if (buildToken === 0) return
    if (!onCurrentSlideChange && !viewApiRef) return
    if (typeof IntersectionObserver === 'undefined') return
    const root = getOuterSizingRef.current?.()?.element ?? null
    const tracked = topEdgeSlidesRef.current
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const index = slots.current.findIndex((slot) => slot.frame === entry.target)
          if (index < 0) continue
          if (entry.isIntersecting) tracked.add(index)
          else tracked.delete(index)
        }
        let current = -1
        for (const index of tracked) current = Math.max(current, index)
        if (current >= 0) reportSlide(current)
      },
      { root, rootMargin: '0px 0px -99.9% 0px', threshold: 0 },
    )
    for (const slot of slots.current) observer.observe(slot.frame)
    return () => observer.disconnect()
  }, [buildToken, onCurrentSlideChange, viewApiRef])

  // Review P2-1: the top-edge line can never reach SLIDE 0 through the
  // intersection window — at absolute top the first frame's top edge sits
  // `p-4 × zoom` px BELOW the line, and scrolled back from later slides the
  // indicator (and the persisted slideIndex) stuck on the previous page, so
  // 「下一页」 skipped one. While the scroll position rests ABOVE the first
  // frame's top edge (the top padding zone), slide 0 IS the current page —
  // report it directly from the scroll position.
  useEffect(() => {
    if (buildToken === 0) return
    if (!onCurrentSlideChange && !viewApiRef) return
    const scroll = getOuterSizingRef.current?.()?.element ?? scrollRef.current
    if (!scroll) return
    const reportFirstPageWhenAboveIt = () => {
      const firstFrame = slots.current[0]?.frame
      if (!firstFrame) return
      const firstTop =
        firstFrame.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop
      if (scroll.scrollTop <= firstTop) reportSlide(0)
    }
    reportFirstPageWhenAboveIt()
    scroll.addEventListener('scroll', reportFirstPageWhenAboveIt, { passive: true })
    return () => scroll.removeEventListener('scroll', reportFirstPageWhenAboveIt)
  }, [buildToken, onCurrentSlideChange, viewApiRef])

  // The whole preview root is a link-guard surface too (any DOM anchors the
  // slide renderer emits); shape-level links go through onNavigate above. A
  // `#` anchor has no in-document target here (slides are canvas) — the guard
  // keeps those clicks cancelled (U4 review P2: xlsx/pptx 无对应物则 cancel).
  useEffect(() => {
    const scroll = scrollRef.current
    return scroll ? installLinkGuard(scroll, (url) => callbacks.current.onOpenLink(url)) : undefined
  }, [])

  // ── POO-450 U8: the selection hit layer (mechanism 2) ───────────────────
  // Mounted per document only when a FileEditorHost with selectionAllowed
  // sits above: `buildTextIndex` element bounds → transparent overlays inside
  // each slide host (intrinsic units; the transform carries them). A click
  // selects the whole element; a native drag-selection over a rendered slide
  // refines `text` to the substring (plan: 工具用 find 只换这段). The layer
  // tears down on document swap/unmount and CLEARS the selection then — an
  // office file that falls back to the text version gets 无选区、无输入框.
  useEffect(() => {
    const currentPresentation = presentation.current
    if (!selectionEnabled || !currentPresentation || buildToken === 0) return
    ensurePptxHitStyles()
    const editor = editorContextRef.current
    if (!editor) return
    const realPath = editor.realPath
    const fileName = editor.fileName
    const entries = buildPptxElementIndex(currentPresentation)
    const shapeNames = new Map<number, Map<string, string>>()
    const shapeNameFor = (entry: TextIndexEntry): string | undefined => {
      let perSlide = shapeNames.get(entry.slideIndex)
      if (!perSlide) {
        const slide = currentPresentation.slides[entry.slideIndex]
        perSlide = slide ? collectSlideShapeNames(slide) : new Map()
        shapeNames.set(entry.slideIndex, perSlide)
      }
      return perSlide.get(entry.nodeId)
    }
    const disposers: Array<() => void> = []

    const emitSelection = (entry: TextIndexEntry, textOverride?: string, element?: HTMLElement | null) => {
      const current = editorContextRef.current
      if (!current) return
      const clipped = truncateFileSelectionText(textOverride ?? entry.text)
      current.setSelection({
        realPath,
        fileName,
        format: 'pptx',
        anchor: {
          kind: 'pptx',
          slideIndex: entry.slideIndex,
          shapeId: entry.nodeId,
          ...(entry.rowIndex !== undefined ? { rowIndex: entry.rowIndex } : {}),
          ...(entry.cellIndex !== undefined ? { cellIndex: entry.cellIndex } : {}),
          ...(entry.paragraphIndex !== undefined ? { paragraphIndex: entry.paragraphIndex } : {}),
        },
        text: clipped.text,
        truncated: clipped.truncated,
        locate: {
          page: entry.slideIndex + 1,
          ...(shapeNameFor(entry) ? { shapeName: shapeNameFor(entry) } : {}),
          ...(entry.paragraphIndex !== undefined ? { paragraph: entry.paragraphIndex } : {}),
        },
      }, { element: element ?? null })
    }

    // Per-slide overlays. The slide hosts exist from the build; the overlays
    // need only the MODEL bounds, not a rendered slide.
    for (let index = 0; index < slots.current.length; index++) {
      const slot = slots.current[index]
      if (!slot) continue
      disposers.push(mountPptxHitOverlays(slot.host, entries, index, {
        onElementClick: (entry, event) => {
          const current = editorContextRef.current
          if (!current) return
          // Mark first (the overlay div carries the selected cue), then emit.
          markPptxSelectedOverlay(slot.host, entry.slideIndex, entry.nodeId)
          const target = event.target instanceof HTMLElement ? event.target : null
          emitSelection(entry, undefined, target)
        },
      }))
    }

    // Native text-selection refinement: a drag-selection over a rendered
    // slide lands on the rendered SVG/DOM (the overlays only cover element
    // bounds, so text glyphs stay selectable); on settle the selection's
    // start point hit-tests back to an element and `text` becomes the
    // substring (plan: 工具用 find 只换这段).
    const onSelectionChange = () => {
      const current = editorContextRef.current
      if (!current) return
      const domSelection = window.getSelection()
      if (!domSelection || domSelection.isCollapsed || domSelection.rangeCount === 0) return
      const range = domSelection.getRangeAt(0)
      const slideIndex = slideIndexOfNode(range.startContainer, slots.current)
      if (slideIndex === null) return
      const slot = slots.current[slideIndex]
      if (!slot) return
      const text = domSelection.toString()
      if (!text.trim()) return
      const startRect = range.startContainer instanceof Element
        ? range.startContainer.getBoundingClientRect()
        : (range.startContainer.parentElement?.getBoundingClientRect() ?? null)
      if (!startRect) return
      const point = pointerToIntrinsic(slot.host, currentPresentation, { clientX: startRect.left, clientY: startRect.top })
      const entry = hitTestPptxElement(entries, slideIndex, point)
      if (!entry) return
      markPptxSelectedOverlay(slot.host, slideIndex, entry.nodeId)
      emitSelection(entry, text, null)
    }
    document.addEventListener('selectionchange', onSelectionChange)

    return () => {
      document.removeEventListener('selectionchange', onSelectionChange)
      for (const dispose of disposers) dispose()
      // The file fell back / swapped / unmounted — 无选区、无输入框.
      editorContextRef.current?.clearSelection()
    }
  }, [buildToken, selectionEnabled])

  // ── POO-450 U9: the assistant-change highlight (mechanism 6) ────────────
  // The hit-layer recipe again: each change record's element bounds draw a
  // persistent pale-yellow mark INSIDE its slide host; the active record's
  // slide renders + scrolls into view (reveal). The marks fade with the
  // result card (`.is-fading` transition) and clear when the batch drops.
  // Presentational only — it does not need selectionAllowed.
  const changeHighlight = editorContext?.changeHighlight ?? null
  const elementIndexRef = useRef<{ token: number; entries: TextIndexEntry[] } | null>(null)
  useEffect(() => {
    const currentPresentation = presentation.current
    if (!currentPresentation || buildToken === 0) return
    ensurePptxHitStyles()
    if (!changeHighlight || changeHighlight.records.length === 0) {
      for (const slot of slots.current) clearPptxChangeOverlays(slot.host)
      elementIndexRef.current = null
      return
    }
    // The element index is per DOCUMENT — a swapped/reloaded deck rebuilds it.
    if (!elementIndexRef.current || elementIndexRef.current.token !== buildToken) {
      elementIndexRef.current = { token: buildToken, entries: buildPptxElementIndex(currentPresentation) }
    }
    const entries = elementIndexRef.current.entries
    const pptxRecords = changeHighlight.records.filter((record) => record.anchor.kind === 'pptx')
    for (let index = 0; index < slots.current.length; index++) {
      const slot = slots.current[index]
      if (!slot) continue
      mountPptxChangeOverlays(slot.host, entries, index, pptxRecords, changeHighlight.fading)
    }
    // Reveal the active place: render its slide, then scroll the frame to it.
    const active = changeHighlight.records[changeHighlight.activeIndex]
    if (active && active.anchor.kind === 'pptx') {
      const slideIndex = active.anchor.slideIndex
      void ensureRendered(slideIndex).then(() => {
        const slot = slots.current[slideIndex]
        slot?.frame.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      })
    }
    return () => {
      for (const slot of slots.current) clearPptxChangeOverlays(slot.host)
    }
  }, [buildToken, changeHighlight])

  return (
    <div ref={scrollRef} data-office-preview-kind="pptx" data-testid="office-pptx-content" className="min-h-0 min-w-0 overflow-hidden">
      <div ref={listRef} />
    </div>
  )
}
