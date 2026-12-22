/**
 * POO-304 (D8 / FP-14) — the Office preview HOST for Word / Excel / PPT tabs.
 *
 * - the three renderers load LAZILY (Spec 第四节: the Office render code only
 *   loads the first time a file of that kind opens — the docx / xlsx / pptx
 *   chunks are ~175 KB / 2.3 MB / 1.1 MB); `Suspense` falls back to a
 *   spinner, and ANY lazy-load or render failure reaches the boundary, which
 *   hands the error to the host — the fallback chain continues to the text
 *   version (rule 11);
 * - the header reuses `FullscreenOverlayBaseHeader` with NO typeBadge, file
 *   path or title (定案 Q5-A 备注: the tab strip already names the file — the
 *   header's left side stays EMPTY for docx/xlsx; POO-449 U6b puts the pptx
 *   chrome there: ‹ 3 / 12 › + thumbnail toggle + search toggle);
 *   `headerActions` = the merged `ZoomControl` (POO-449 U6b replaces the old
 *   `ZoomControls` + 「适合宽度」 text button — one control answers 「怎么让
 *   内容大小合适」, and the narrow header survives the 25% pane, UEV-15);
 *   close rides the header's own `onClose`;
 * - the zoom scale applies to the CONTENT via CSS `zoom` (Chromium-only
 *   renderer, the same mechanism ZCode's docx view uses), so layout/scroll
 *   stay in step;
 * - POO-449 U6b (UEV-07): the pptx body is a flex row — a collapsible
 *   thumbnail rail on the left + the SAME `office-preview-scroll` container
 *   (POO-321's `getOuterSizing` reads it as before; the scroller is just
 *   narrower); the search panel docks INLINE under the header (not a portal,
 *   not a body layer); slide/zoom/thumbs state persists through viewer-state
 *   (the host provides the bucket key via `ViewerStateKeyProvider`); a ⌘F
 *   find request (`findNonce`, the host routes `viewerFindRequestAtomFamily`)
 *   opens the search panel and focuses its input;
 * - the whole tab column order (tab strip → address row → version notice →
 *   THIS header → body) is decided by the tab host outside this component.
 */

import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronLeft, ChevronRight, GalleryVertical, Loader2, MoveHorizontal, Search } from 'lucide-react'
import { FullscreenOverlayBaseHeader } from '../overlay/FullscreenOverlayBaseHeader'
import { ZoomControl } from '../overlay/ZoomControl'
import { useViewerViewState, useUpdateViewerViewState } from '../../context/viewer-state'
import { PptxSearchPanel } from './PptxSearchPanel'
import { PptxThumbnailRail } from './PptxThumbnailRail'
import type { PptxViewApi } from './pptx-view-api'
import { cn } from '../../lib/utils'

export type OfficePreviewKind = 'docx' | 'xlsx' | 'pptx'

/** Props every lazy content renderer receives. */
export interface OfficeContentProps {
  bytes: Uint8Array
  fileName: string
  isDark: boolean
  /** The host's url branch — ONLY http/https/mailto ever reach it. */
  onOpenLink: (url: string) => void
  /** The document rendered (drives the host's spinner → content swap). */
  onReady: () => void
  /** Parse or render failed — the host falls back to the text version. */
  onFailed: (error: unknown) => void
  /**
   * POO-321 复查 (P1) — the zoom-invariant sizing source for hosts that wrap
   * the content in a CSS `zoom` subtree. OfficePreview provides its own scroll
   * container (`office-preview-scroll`, OUTSIDE the zoom wrapper): in Chromium
   * a zoomed subtree's clientWidth TRACKS the zoom, so a ResizeObserver on the
   * content's own root re-fits the frames on every zoom step and cancels the
   * zoom (real-Electron probe: 100%→576px frames, 57%→602px, 245%→485px —
   * zoom could neither shrink nor enlarge).
   * - `element`: the unzoomed scroller — the ResizeObserver target. Zoom never
   *   resizes it, so zoom steps stop triggering re-layouts; the frame's local
   *   width stays fixed after the first fit and CSS zoom alone scales the
   *   visuals (docx/xlsx semantics: 50%→288px, 200%→1152px + horizontal
   *   scroll);
   * - `clientWidth`: that scroller's available content width in unzoomed units
   *   (scroller clientWidth − the zoom wrapper's horizontal padding) — the
   *   same number the content root itself reports at zoom 1, so the 100%
   *   fit-width is byte-identical.
   * Absent (direct mounts: isolated tests, non-zoom hosts) the content falls
   * back to reading/observing its own root — the pre-P1 behavior, unchanged.
   */
  getOuterSizing?: () => { element: Element; clientWidth: number } | null
  /**
   * POO-449 U6a: the chrome's handle onto the running PPT view (slide count,
   * navigation, search, highlights, thumbnails). Only OfficePptxContent sets
   * it; docx/xlsx ignore it.
   */
  viewApiRef?: MutableRefObject<PptxViewApi | null>
  /**
   * POO-449 U6a: the current slide (0-based) + deck size, reported when the
   * top edge of the scroll container comes to rest on a frame and when
   * `goToSlide` navigates. OfficePreview renders the header indicator and
   * persists the slide through viewer-state.
   */
  onCurrentSlideChange?: (index: number, total: number) => void
}

const MIN_SCALE = 0.25
const MAX_SCALE = 3
const ZOOM_PRESETS: readonly number[] = [50, 75, 100, 125, 150, 200]
/** The zoom wrapper's `p-4` horizontal padding (16px × 2 sides) — subtracted
 * from the scroller's clientWidth so the sizing source equals the content
 * root's own zoom-1 reading (POO-321 复查 P1). */
const ZOOM_WRAPPER_PAD_X = 32
/** OfficePptxContent's slide frame class (POO-321) — the fit-page probe reads
 * the first frame's local box. Keep the literal in ONE place per file. */
const PPTX_FRAME_SELECTOR = 'polo-pptx-frame'

/** The renderers report readiness for their own spinners; the host chain's
 * next step is driven by onRenderFailed only, so this slot stays a noop. */
const NOOP_ON_READY = () => {}

const OfficeDocxContent = lazy(() => import('./OfficeDocxContent'))
const OfficeXlsxContent = lazy(() => import('./OfficeXlsxContent'))
const OfficePptxContent = lazy(() => import('./OfficePptxContent'))

/**
 * Lazy chunk load failures and renderer errors both land here; the host swaps
 * to the text version (the boundary stays silent — the host owns the UI).
 */
class OfficeRenderBoundary extends Component<
  { resetKey: string; onRenderFailed: (error: unknown) => void; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: Error) {
    this.props.onRenderFailed(error)
  }

  componentDidUpdate(previous: { resetKey: string }) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) {
      this.setState({ failed: false })
    }
  }

  render() {
    return this.state.failed ? null : this.props.children
  }
}

function OfficeSpinner({ testId }: { testId: string }) {
  return (
    <div
      role="status"
      aria-busy="true"
      data-testid={testId}
      className="flex h-full min-h-0 w-full items-center justify-center"
    >
      <Loader2 className="size-5 animate-spin motion-reduce:animate-none text-muted-foreground" aria-hidden="true" />
    </div>
  )
}

export interface OfficePreviewProps {
  kind: OfficePreviewKind
  bytes: Uint8Array
  fileName: string
  isDark: boolean
  onClose: () => void
  /** The host's url branch (browser-area tab for http(s), external for mailto). */
  onOpenLink: (url: string) => void
  /** Any renderer/lazy-load failure — the host continues the fallback chain. */
  onRenderFailed: (error: unknown) => void
  /**
   * POO-449 U6b (UEV-11): the ⌘F request nonce for the hosting tab (the
   * host's `viewerFindRequestAtomFamily(tabId)` subscription). A NEW nonce
   * (strictly greater than the one present at mount) opens the pptx search
   * panel and focuses its input. Absent / 0 / unchanged → no-op. Only
   * meaningful for pptx (the only kind with a find receiver).
   */
  findNonce?: number
  /**
   * POO-450 (U9): extra RIGHT-side header content — the quiet
   * 「助手改了 N 处」 marker the host mounts beside the zoom control.
   */
  headerExtra?: ReactNode
  /**
   * POO-449 review P1-2 (UEV-15): the header mounts WITHOUT the macOS
   * traffic-light spacer when the host is the sidebar pane (the popout
   * window keeps it). Threads to FullscreenOverlayBaseHeader → PreviewHeader.
   */
  embedded?: boolean
}

/** POO-449 review P1-2 ②-3 (UEV-15): below this the header starts shedding
 * the pptx toggles and compacting the zoom middle — everything still fits at
 * ~370–380px; above it every control is present at full width. */
const HEADER_NARROW_WIDTH = 380

export function OfficePreview({ kind, bytes, fileName, isDark, onClose, onOpenLink, onRenderFailed, findNonce, headerExtra, embedded }: OfficePreviewProps) {
  const { t } = useTranslation()
  const isPptx = kind === 'pptx'
  // POO-449 U6b: slide/zoom/thumbs survive the viewer's unmounts through
  // viewer-state (the host's provider names the bucket; no provider → the
  // reads are empty and the writes are dropped).
  const savedState = useViewerViewState()
  const updateViewerState = useUpdateViewerViewState()
  // 定案 final-q5-a-office: a document OPENS at 100% — no auto fit on ready
  // (the old onReady→fit-width opened a non-overflowing docx at 98% and
  // crushed xlsx grids to ~29%); the button stays for every manual adjust.
  // A saved zoom (same file, remount) restores instead.
  const [scale, setScale] = useState(() => {
    const saved = savedState.zoomScale
    return typeof saved === 'number' && saved > 0
      ? Math.min(MAX_SCALE, Math.max(MIN_SCALE, saved))
      : 1
  })
  const [thumbsOpen, setThumbsOpen] = useState(() => savedState.thumbsOpen ?? false)
  // The current slide: seeded from the saved bucket so a remount renders the
  // right 「N / M」 before the content's first report; the CONTENT drives it
  // from here on (top-edge tracking + goToSlide's immediate report).
  const [currentSlide, setCurrentSlide] = useState(() => {
    const saved = savedState.slideIndex
    return typeof saved === 'number' && saved >= 0 ? Math.floor(saved) : 0
  })
  const [slideTotal, setSlideTotal] = useState(0)
  const [searchOpen, setSearchOpen] = useState(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  // POO-449 U6a: the chrome's handle onto the running pptx view — filled by
  // OfficePptxContent once its document is built (a ref mutation; the
  // currentSlide reports double as the 「api is ready」 re-render trigger, so
  // the rail/panel render with the api).
  const viewApiRef = useRef<PptxViewApi | null>(null)

  const handleCurrentSlideChange = useCallback((index: number, total: number) => {
    setCurrentSlide(index)
    setSlideTotal(total)
    updateViewerState({ slideIndex: index })
  }, [updateViewerState])

  // POO-449 U6b (UEV-11): a fresh ⌘F nonce opens the search panel and focuses
  // the input (the panel focuses on mount too). pptx only — the other kinds
  // have no find receiver (U3's routing).
  // Review P1-3: the nonce counter LIVES OUTSIDE this component (the host's
  // atomFamily never resets), so a remount with nonce ≥ 1 must NOT count as a
  // new ⌘F — `seenRef` seeds from the mount-time value and only a CHANGE
  // after mount opens the panel. This restores 「unchanged → no-op」 for
  // tab switches / collapse-remount cycles (UEV-01/02).
  const [searchFocusNonce, setSearchFocusNonce] = useState(0)
  const seenFindNonceRef = useRef<number>(typeof findNonce === 'number' && findNonce > 0 ? findNonce : 0)
  useEffect(() => {
    if (!isPptx) return
    if (typeof findNonce !== 'number' || findNonce <= 0) return
    if (seenFindNonceRef.current >= findNonce) return
    seenFindNonceRef.current = findNonce
    setSearchOpen(true)
    setSearchFocusNonce(findNonce)
  }, [findNonce, isPptx])

  // Review P1-2 (UEV-15): the header must keep every control clickable at the
  // pane's 240px floor. Collapse order (plan §U4, adapted — OfficePreview has
  // no filename badge; `embedded` already drops the traffic-light spacer):
  // the zoom middle goes COMPACT (bare N%) and the thumbs/search toggles come
  // out below the narrow threshold, leaving page nav + zoom + close. The page
  // nav's own label truncates under flex pressure (its capsule is min-w-0;
  // the arrows and every other control stay shrink-0), so even the 240px pptx
  // floor never pushes the close button out.
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [rootWidth, setRootWidth] = useState<number | null>(null)
  useEffect(() => {
    const root = rootRef.current
    if (!root || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      setRootWidth(root.clientWidth)
    })
    observer.observe(root)
    setRootWidth(root.clientWidth)
    return () => observer.disconnect()
  }, [])
  const headerNarrow = rootWidth !== null && rootWidth > 0 && rootWidth < HEADER_NARROW_WIDTH

  // Persistence writes (no provider → dropped).
  useEffect(() => {
    updateViewerState({ zoomMode: 'manual', zoomScale: scale })
  }, [scale, updateViewerState])
  useEffect(() => {
    updateViewerState({ thumbsOpen })
  }, [thumbsOpen, updateViewerState])

  const stepZoom = useCallback((direction: number) => {
    setScale((current) => {
      const next = current * (direction > 0 ? 1.2 : 1 / 1.2)
      return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(next * 100) / 100))
    })
  }, [])

  /** Shrink overflowing content so its width fits the scroll container. */
  const fitWidth = useCallback(() => {
    const scroll = scrollRef.current
    if (!scroll) return
    // U4b 复查 (阻塞 2): the SCROLL container is the measuring stick — it
    // carries no zoom itself, so its clientWidth / scrollWidth are OUTER units
    // that already include the content's zoom. The previous read took the
    // zoomed `w-fit min-w-full` WRAPPER's own scrollWidth, which under any
    // zoom stays above 「pane − 16」 — the only-shrink guard could never hold
    // and every click multiplied the scale by (pane−16)/pane (real Electron:
    // 98%→96%→94% on a non-overflowing doc, 60%→58%→56% on a real 520px
    // overflow, xlsx crushed to 29%).
    const scrollWidth = scroll.scrollWidth
    const available = scroll.clientWidth
    if (!(available > 0)) return
    // 适合宽度 only SHRINKS an actual overflow — no overflow (an xlsx grid
    // filling the pane, a narrow document) stays untouched.
    if (scrollWidth <= available) return
    // One proportion lands the fit: the rendered overflow is exactly
    // `current × scrollWidth / clientWidth` in the container's units, so the
    // next click reads no overflow and holds the value.
    setScale((current) => {
      const next = current * (available / scrollWidth)
      return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(next * 100) / 100))
    })
  }, [])

  const reset = useCallback(() => setScale(1), [])

  // POO-449 U6b: pptx 适合整页 — scale the zoom so the WHOLE slide fits the
  // visible pane (width AND height). Reads the first frame's LOCAL box (the
  // fit-width pass already sized it; `offsetWidth/Height` are the unzoomed
  // units the zoom math needs — same convention as `getOuterSizing` below).
  // The POO-321 sizing pass itself is untouched: this only sets CSS zoom.
  const fitPptxPage = useCallback(() => {
    const scroll = scrollRef.current
    if (!scroll) return
    const frame = scroll.querySelector(`.${PPTX_FRAME_SELECTOR}`) as HTMLElement | null
    const frameWidth = frame?.offsetWidth ?? 0
    const frameHeight = frame?.offsetHeight ?? 0
    if (!(frameWidth > 0) || !(frameHeight > 0)) return
    const availableWidth = scroll.clientWidth - ZOOM_WRAPPER_PAD_X
    const availableHeight = scroll.clientHeight - ZOOM_WRAPPER_PAD_X
    if (!(availableWidth > 0) || !(availableHeight > 0)) return
    setScale((current) => {
      const next = Math.min(availableWidth / frameWidth, availableHeight / frameHeight)
      const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(next * 100) / 100))
      return Math.abs(clamped - current) < 0.01 ? current : clamped
    })
  }, [])

  // POO-321 复查 (P1): the content's sizing source, OUTSIDE the zoom wrapper.
  // The scroller carries no zoom itself, so its geometry is zoom-invariant;
  // the wrapper's `p-4` horizontal padding is subtracted here (OfficePreview
  // owns the wrapper) so the number equals the content root's own clientWidth
  // at zoom 1 — 640px scroller → 608 → fit-width frame 576, byte-identical.
  const getOuterSizing = useCallback(() => {
    const scroll = scrollRef.current
    if (!scroll) return null
    return {
      element: scroll,
      clientWidth: Math.max(0, scroll.clientWidth - ZOOM_WRAPPER_PAD_X),
    }
  }, [])

  // POO-449 U6b: navigation + chrome toggles (pptx only). goToSlide reports
  // the target immediately, so the indicator flips without waiting for the
  // scroll to settle.
  const goToSlide = useCallback((index: number) => {
    viewApiRef.current?.goToSlide(index)
  }, [])

  const closeSearch = useCallback(() => {
    setSearchOpen(false)
    // 关闭清高亮 (§U6b) — the overlays live in the content; drop them now.
    viewApiRef.current?.clearHighlights()
  }, [])

  // ── header (right): the merged zoom control ────────────────────────────
  // POO-449 U6b: one control answers 「怎么让内容大小合适」 for all three
  // kinds (the old ZoomControls + 适合宽度 text button is gone; docx/xlsx get
  // no 适合整页 entry, pptx does). 100% preset = reset. Review P1-2: compact
  // under the narrow threshold — the middle button shrinks to the bare N%.
  const headerActions = (
    <span className="flex shrink-0 items-center gap-2">
      {headerExtra}
      <ZoomControl
        scale={scale}
        fit={null}
        compact={headerNarrow}
        onZoomIn={() => stepZoom(1)}
        onZoomOut={() => stepZoom(-1)}
        onFitWidth={fitWidth}
        onFitPage={isPptx ? fitPptxPage : undefined}
        onPreset={(percent) => setScale(percent / 100)}
        presets={ZOOM_PRESETS}
        minScale={MIN_SCALE}
        maxScale={MAX_SCALE}
      />
    </span>
  )

  // ── header (left): the pptx page chrome ────────────────────────────────
  // Review P1-2: the capsule is min-w-0 (NOT shrink-0) and its label
  // truncates — under flex pressure the 「N / M」 text yields BEFORE the
  // arrows, so the ‹ › buttons stay clickable and the close button never
  // leaves the pane even at the 240px floor.
  const pageNav = (
    <div
      className="flex min-w-0 items-center gap-0.5 rounded-[6px] bg-background px-1 shadow-minimal"
      data-testid="office-page-indicator"
      title={t('viewer.pageIndicator', { current: slideTotal > 0 ? currentSlide + 1 : '–', total: slideTotal > 0 ? slideTotal : '–' })}
      // Review P1-2 ②偏离条件 3: the full 「N / M」 lives on the accessible
      // name too — under flex pressure the visible text may truncate to the
      // bare arrows (the recorded UEV-15 deviation), the label never does.
      aria-label={t('viewer.pageIndicator', { current: slideTotal > 0 ? currentSlide + 1 : '–', total: slideTotal > 0 ? slideTotal : '–' })}
    >
      <button
        type="button"
        data-testid="office-preview-fit-width"
        aria-label={t('overlay.fitWidth')}
        title={t('overlay.fitWidth')}
        onClick={fitWidth}
        className={cn(
          'flex h-7 items-center gap-1.5 rounded-md bg-background px-2 text-[12px] shadow-minimal cursor-pointer',
          'opacity-70 hover:opacity-100 transition-opacity',
          'focus:outline-none focus-visible:ring-1 focus-visible:ring-ring',
        )}
      >
        <MoveHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
        {t('overlay.fitWidth')}
      </button>
      <button
        type="button"
        data-testid="office-prev-slide"
        aria-label={t('viewer.prevSlide')}
        title={t('viewer.prevSlide')}
        disabled={currentSlide <= 0}
        onClick={() => goToSlide(currentSlide - 1)}
        className="flex h-7 w-6 shrink-0 cursor-pointer items-center justify-center opacity-70 transition-opacity hover:opacity-100 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-30"
      >
        <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      <span className="min-w-0 truncate select-none px-0.5 text-[12px] tabular-nums text-foreground/80">
        {slideTotal > 0 ? `${currentSlide + 1} / ${slideTotal}` : '– / –'}
      </span>
      <button
        type="button"
        data-testid="office-next-slide"
        aria-label={t('viewer.nextSlide')}
        title={t('viewer.nextSlide')}
        disabled={slideTotal > 0 && currentSlide >= slideTotal - 1}
        onClick={() => goToSlide(currentSlide + 1)}
        className="flex h-7 w-6 shrink-0 cursor-pointer items-center justify-center opacity-70 transition-opacity hover:opacity-100 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-30"
      >
        <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  )

  const thumbsToggle = (
    <button
      type="button"
      data-testid="office-thumbs-toggle"
      aria-label={t('viewer.pptx.thumbsToggle')}
      title={t('viewer.pptx.thumbsToggle')}
      aria-pressed={thumbsOpen}
      onClick={() => setThumbsOpen((open) => !open)}
      className={cn(
        'flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[6px] bg-background shadow-minimal transition-opacity',
        'opacity-70 hover:opacity-100 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring',
        thumbsOpen && 'text-foreground opacity-100',
      )}
    >
      <GalleryVertical className="h-3.5 w-3.5" aria-hidden="true" />
    </button>
  )

  const searchToggle = (
    <button
      type="button"
      data-testid="office-search-toggle"
      aria-label={t('viewer.pptx.searchToggle')}
      title={t('viewer.pptx.searchToggle')}
      aria-pressed={searchOpen}
      onClick={() => (searchOpen ? closeSearch() : setSearchOpen(true))}
      className={cn(
        'flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[6px] bg-background shadow-minimal transition-opacity',
        'opacity-70 hover:opacity-100 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring',
        searchOpen && 'text-foreground opacity-100',
      )}
    >
      <Search className="h-3.5 w-3.5" aria-hidden="true" />
    </button>
  )

  const Content =
    kind === 'docx' ? OfficeDocxContent : kind === 'xlsx' ? OfficeXlsxContent : OfficePptxContent

  return (
    <div
      ref={rootRef}
      className="flex h-full min-h-0 w-full flex-col bg-background"
      data-testid="office-preview"
      data-office-kind={kind}
    >
      {/* 定案 Q5-A 备注: no typeBadge / filePath / title — docx/xlsx keep the
          left side empty; the pptx chrome rides the header's children slot.
          Review P1-2: `embedded` (sidebar host) drops the traffic-light
          spacer and lets the right actions keep their content width. */}
      <FullscreenOverlayBaseHeader onClose={onClose} headerActions={headerActions} embedded={embedded}>
        {isPptx && pageNav}
        {isPptx && !headerNarrow && thumbsToggle}
        {isPptx && !headerNarrow && searchToggle}
      </FullscreenOverlayBaseHeader>
      {/* POO-449 U6b: the search panel docks INLINE under the header — NOT a
          portal, NOT a body layer (it unmounts with the viewer chrome). */}
      {isPptx && searchOpen && (
        <PptxSearchPanel
          api={viewApiRef.current}
          focusSignal={searchFocusNonce}
          onClose={closeSearch}
        />
      )}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {isPptx && thumbsOpen && (
          <PptxThumbnailRail
            api={viewApiRef.current}
            currentSlide={currentSlide}
            onSelect={goToSlide}
          />
        )}
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto" data-testid="office-preview-scroll">
          <OfficeRenderBoundary resetKey={`${kind}:${fileName}:${bytes.byteLength}`} onRenderFailed={onRenderFailed}>
            <Suspense fallback={<OfficeSpinner testId="office-preview-pending" />}>
              {/* U4 review (P1): the xlsx grid's `h-full` chain needs a
                  DEFINITE height — a zoom wrapper with height auto broke it and
                  high-row-count workbooks rendered blank (and the page scrolled
                  as a whole). xlsx fills the pane and scrolls INSIDE; the
                  flowing documents (docx pages / pptx slides) keep the natural
                  size + outer scroll. */}
              <div
                style={{ zoom: scale }}
                className={cn(
                  'mx-auto p-4',
                  kind === 'xlsx' ? 'h-full min-h-0 w-full min-w-0' : 'w-fit min-w-full',
                )}
                data-testid="office-preview-content"
              >
                <Content
                  bytes={bytes}
                  fileName={fileName}
                  isDark={isDark}
                  onOpenLink={onOpenLink}
                  onReady={NOOP_ON_READY}
                  onFailed={onRenderFailed}
                  getOuterSizing={getOuterSizing}
                  viewApiRef={viewApiRef}
                  onCurrentSlideChange={handleCurrentSlideChange}
                />
              </div>
            </Suspense>
          </OfficeRenderBoundary>
        </div>
      </div>
    </div>
  )
}
