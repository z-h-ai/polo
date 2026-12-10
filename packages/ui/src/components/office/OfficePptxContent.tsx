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
 * ResizeObserver on the scroll root — slides fit the pane's CURRENT width
 * (mount-time zero width waits instead of clamping to 200px; panel resizes
 * re-fit with style updates only). onReady keeps its 「首帧已绘制」 meaning:
 * it fires only after the first slide painted at a REAL width.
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
} from '@aiden0z/pptx-renderer/browser'
import { installLinkGuard, safeDocumentLink } from './office-link-guard'
import type { OfficeContentProps } from './OfficePreview'

/** Gutter between slides (px). */
const GAP = 16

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
    '  background: #ffffff;',
    '  box-shadow: 0 2px 10px rgba(15, 23, 42, 0.08), 0 1px 2px rgba(15, 23, 42, 0.05);',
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

export default function OfficePptxContent({ bytes, onOpenLink, onReady, onFailed }: OfficeContentProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const callbacks = useRef({ onOpenLink, onReady, onFailed })
  callbacks.current = { onOpenLink, onReady, onFailed }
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

  useEffect(() => {
    const list = listRef.current
    if (!list) return
    let cancelled = false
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
      // the canvas content is resolution-independent through the transform).
      //
      // CSS `zoom` note: this component lives inside OfficePreview's zoom
      // wrapper (`<div style={{ zoom: scale }}>`). In Chromium a zoomed
      // subtree's `clientWidth` is reported in LOCAL (unzoomed) units, and
      // frame width/transform are local units too — so the fit-width math
      // needs NO zoom compensation and behaves identically at zoom ≠ 1 as
      // docx/xlsx: content scales, the OUTER `office-preview-scroll` scroller
      // owns the overflow.
      layoutRef.current = () => {
        const pres = presentation.current
        if (!pres || !(pres.width > 0) || !(pres.height > 0)) return false
        const paneWidth = (scrollRef.current?.clientWidth ?? 0) - GAP * 2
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
        if (!cancelled) callbacks.current.onReady()
      }
    })().catch((error: unknown) => {
      if (!cancelled) callbacks.current.onFailed(error)
    })

    return () => {
      cancelled = true
      layoutRef.current = () => false
      firstFrameReadyRef.current = false
      for (const slot of slots.current) slot.handle?.dispose()
      slots.current = []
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
  useEffect(() => {
    const scroll = scrollRef.current
    if (!scroll || typeof ResizeObserver === 'undefined') return
    let frame = 0
    const observer = new ResizeObserver(() => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (!layoutRef.current()) return
        if (!firstFrameReadyRef.current) {
          firstFrameReadyRef.current = true
          void ensureRendered(0).then(() => callbacks.current.onReady())
        }
      })
    })
    observer.observe(scroll)
    return () => {
      observer.disconnect()
      if (frame) cancelAnimationFrame(frame)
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
  useEffect(() => {
    if (!presentation.current) return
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
  }, [buildToken])

  // The whole preview root is a link-guard surface too (any DOM anchors the
  // slide renderer emits); shape-level links go through onNavigate above. A
  // `#` anchor has no in-document target here (slides are canvas) — the guard
  // keeps those clicks cancelled (U4 review P2: xlsx/pptx 无对应物则 cancel).
  useEffect(() => {
    const scroll = scrollRef.current
    return scroll ? installLinkGuard(scroll, (url) => callbacks.current.onOpenLink(url)) : undefined
  }, [])

  return (
    <div ref={scrollRef} data-office-preview-kind="pptx" data-testid="office-pptx-content" className="min-h-0 min-w-0 overflow-hidden">
      <div ref={listRef} />
    </div>
  )
}
