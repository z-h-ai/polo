/**
 * PdfPagedViewer (POO-449 U5) — the right-sidebar PDF viewer: ONE page
 * rendered at a time (a 60-page PDF is one canvas, not sixty), with a
 * paged header (‹ [input] / N ›), the merged ZoomControl, keyboard paging,
 * a table of contents when the document carries an outline, and viewer
 * state persisted across unmounts through viewer-state (only a filePath
 * change resets to page 1).
 *
 * Rendering itself rides the same react-pdf primitives as the chat-side
 * PDFPreviewOverlay (text + annotation layers on); only the chrome around
 * them is new. Errors reuse the overlay.loadFailed / loadPdfFailed copy
 * with a retry.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import { Document, Page } from 'react-pdf'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { ChevronLeft, ChevronRight, FileText, ListTree, RotateCw } from 'lucide-react'
import { FullscreenOverlayBaseHeader } from '../overlay/FullscreenOverlayBaseHeader'
import { OverlayErrorBanner } from '../overlay/OverlayErrorBanner'
import { ZoomControl } from '../overlay/ZoomControl'
// POO-585 (plan §1-②): the tabbed host's second chrome row — null registry
// keeps this viewer's own header, a registry portals the controls into the row.
import {
  ViewerChromePortal,
  useViewerChrome,
  useViewerChromeCapabilities,
  useViewerChromeLayout,
  useViewerChromeZoom,
  type ViewerChromeCapabilities,
  type ViewerChromeZoomRequest,
} from '../overlay/viewer-chrome'
import { truncateFileSelectionText, useOptionalFileEditorViewerContext } from '../file-editor'
import { useViewerViewState, useUpdateViewerViewState } from '../../context/viewer-state'
import { flattenPdfOutline, computeActiveOutlineIndices, type PdfOutlineEntry } from './pdf-outline'
import {
  computePdfRenderWidth,
  effectivePdfZoomScale,
  nextPdfZoomStep,
  clampPdfScale,
  PDF_ZOOM_MAX,
  PDF_ZOOM_MIN,
  type PdfContainerSize,
  type PdfPageSize,
  type PdfZoomMode,
  type PdfZoomState,
} from './pdf-zoom'
import { ensurePdfjsWorker } from './pdfjs-setup'
import { cn } from '../../lib/utils'
import 'react-pdf/dist/Page/AnnotationLayer.css'
import 'react-pdf/dist/Page/TextLayer.css'
// POO-585 (plan §1-⑧): the scoped un-clamp that lets this viewer's canvas
// render past the container width (the chat-side global clamps stay global).
import './pdf-paged-viewer.css'

ensurePdfjsWorker()

export interface PdfPagedViewerProps {
  /** Absolute PDF path — also part of the viewer-state bucket key. */
  filePath: string
  /** Async loader that returns PDF data as Uint8Array (same as the overlay). */
  loadPdfData: (path: string) => Promise<Uint8Array>
  onClose: () => void
  /** Extra host-side refresh on the viewer's retry (bytes reload locally regardless). */
  onRetry?: () => void
  /** POO-304 (FP-09): name-only header badge that wins over the path badge. */
  badgeTitle?: string
  theme?: 'light' | 'dark'
  /** Reserved (POO-450): same-file content refresh that KEEPS the current page. */
  reloadToken?: number
  /**
   * POO-450 (U9): extra RIGHT-side header content — the quiet
   * 「助手改了 N 处」 marker the host mounts before the page nav.
   */
  headerExtra?: ReactNode
}

/** TOC becomes a persistent left column at this container width; narrower overlays it. */
const TOC_WIDE_MIN_WIDTH = 420
const TOC_WIDE_WIDTH = 180
/** Below this the ZoomControl's middle label collapses to the bare N%. */
const ZOOM_COMPACT_MAX_WIDTH = 340
/**
 * Review P1-2 ②-1: the PDF header's two narrow tiers, on the SAME measured
 * width as `ZOOM_COMPACT_MAX_WIDTH` (the scroll column ≈ the header line).
 * Fit math — right side = page pill + zoom + close + the two gap-2 gaps,
 * against the line minus the header's px-3 (24px); pill = px-1 8 + ‹ 24 +
 * input 36 + › 24 + gaps 4 = 96 (with the 「/ N」 span ≈ +34), compact zoom
 * 28+1+56+1+28 = 114, mini zoom 28+1+28 = 57, close 28:
 * - full (≥320): 130 + 114 + 28 + 16 = 288 ≤ line−24 (needs ≥312 — 8px slack);
 * - pill-narrow (280–320): the pill drops the 「/ N」 total → 96 + 114 + 28
 *   + 16 = 254 ≤ line−24 (needs ≥278 — 2px slack at 280);
 * - mini (<280): the zoom middle menu comes OUT (−/+ only) → 96 + 57 + 28
 *   + 16 = 197 ≤ line−24 (needs ≥221), so the 240px sidebar floor keeps the
 *   close button's rect inside the pane and both zoom steps clickable (the
 *   full right side could never: ≈282px of shrink-0 content in a 216px line
 *   pushed the close button out the right edge — the new overflow this tier
 *   kills).
 */
const PILL_NARROW_MAX_WIDTH = 320
const ZOOM_MINI_MAX_WIDTH = 280

export function PdfPagedViewer({
  filePath,
  loadPdfData,
  onClose,
  onRetry,
  badgeTitle,
  theme,
  reloadToken = 0,
  headerExtra,
}: PdfPagedViewerProps) {
  const { t } = useTranslation()
  // theme rides the props for viewer-host symmetry; the canvas chrome is theme-agnostic.

  // ── POO-450 U8: the selection adapter (opt-in) ──────────────────────────
  // PDF is reference-only (mechanism 1): a text-layer selection reduces to
  // `{ kind: 'pdf', pageNumber }` + the selected words — the assistant forks
  // a NEW file and the original stays put. Without a FileEditorHost above
  // this stays inert — zero extra DOM (UEE-33).
  const editorContext = useOptionalFileEditorViewerContext()
  const selectionEnabled = !!editorContext && editorContext.selectionAllowed
  const editorContextRef = useRef(editorContext)
  editorContextRef.current = editorContext

  // ── POO-585 (U6): the tabbed host's second-row chrome ──────────────────
  // null registry (chat overlays, standalone panes) → the self header below
  // renders exactly as before; a registry → the header is NOT rendered and
  // its controls portal into the host's second row instead.
  const viewerChrome = useViewerChrome()
  const chromeLayout = useViewerChromeLayout()

  // ── persisted viewer state (restore on mount, write on change) ────────
  const savedState = useViewerViewState()
  const updateViewerState = useUpdateViewerViewState()
  const [pageNumber, setPageNumber] = useState(() => {
    const saved = savedState.pageNumber
    return typeof saved === 'number' && saved >= 1 ? Math.floor(saved) : 1
  })
  const [zoom, setZoom] = useState<PdfZoomState>(() => ({
    mode: (savedState.zoomMode as PdfZoomMode | undefined) ?? 'fit-width',
    scale: clampPdfScale(typeof savedState.zoomScale === 'number' ? savedState.zoomScale : 1),
  }))
  const [tocOpen, setTocOpen] = useState(() => savedState.tocOpen ?? false)

  // ── document data ──────────────────────────────────────────────────────
  const [pdfData, setPdfData] = useState<Uint8Array | null>(null)
  const [numPages, setNumPages] = useState(0)
  const [docProxy, setDocProxy] = useState<PDFDocumentProxy | null>(null)
  const [outline, setOutline] = useState<PdfOutlineEntry[]>([])
  const [pageSize, setPageSize] = useState<PdfPageSize | null>(null)
  const [error, setError] = useState<{ raw: string | null } | null>(null)
  const [isLoading, setIsLoading] = useState(false)
  const [attempt, setAttempt] = useState(0)

  // ── container measurement (fit modes + compact header) ────────────────
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [containerSize, setContainerSize] = useState<PdfContainerSize>({ width: 0, height: 0 })

  const docRef = useRef<PDFDocumentProxy | null>(null)
  const loadPdfDataRef = useRef(loadPdfData)
  loadPdfDataRef.current = loadPdfData

  // Load the bytes (retry bumps `attempt`; reloadToken keeps the page).
  useEffect(() => {
    let cancelled = false
    setIsLoading(true)
    setError(null)
    setPdfData(null)
    setNumPages(0)
    setDocProxy(null)
    setOutline([])
    setPageSize(null)

    loadPdfDataRef.current(filePath)
      .then((data) => {
        if (!cancelled) {
          setPdfData(data)
          setIsLoading(false)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError({ raw: err instanceof Error ? err.message : null })
          setIsLoading(false)
        }
      })

    return () => { cancelled = true }
  }, [filePath, reloadToken, attempt])

  // A filePath change (same viewer instance reused for another document)
  // resets to page 1 — the ONLY reset trigger; retries keep the page.
  const filePathRef = useRef(filePath)
  useEffect(() => {
    if (filePathRef.current === filePath) return
    filePathRef.current = filePath
    setPageNumber(1)
  }, [filePath])

  const fileObj = useMemo(() => (pdfData ? { data: pdfData } : null), [pdfData])

  const handleDocumentLoadSuccess = useCallback(async (doc: PDFDocumentProxy) => {
    docRef.current = doc
    setNumPages(doc.numPages)
    setDocProxy(doc)
    try {
      const entries = await flattenPdfOutline(doc)
      if (docRef.current === doc) setOutline(entries)
    } catch {
      if (docRef.current === doc) setOutline([])
    }
  }, [])

  const handleDocumentLoadError = useCallback((loadError: Error) => {
    setError({ raw: loadError.message })
  }, [])

  // Natural page size (scale 1) — the fit-mode math reads it.
  useEffect(() => {
    if (!docProxy) {
      setPageSize(null)
      return
    }
    let cancelled = false
    docProxy.getPage(pageNumber)
      .then((page) => {
        if (cancelled) return
        const viewport = page.getViewport({ scale: 1 })
        setPageSize({ width: viewport.width, height: viewport.height })
      })
      .catch(() => {
        if (!cancelled) setPageSize(null)
      })
    return () => { cancelled = true }
  }, [docProxy, pageNumber])

  // Keep the persisted page inside the loaded document.
  useEffect(() => {
    if (numPages > 0) {
      setPageNumber((current) => Math.min(Math.max(1, current), numPages))
    }
  }, [numPages])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const measure = () => setContainerSize({ width: el.clientWidth, height: el.clientHeight })
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // ── persistence writes ─────────────────────────────────────────────────
  useEffect(() => {
    updateViewerState({ pageNumber })
  }, [pageNumber, updateViewerState])

  // ── POO-450 U8: the text-layer selection → reference anchor ────────────
  // One page renders at a time, so any non-collapsed selection inside the
  // scroller IS the current page's selection. Selecting elsewhere (the mini
  // input, the composer) collapses the DOCUMENT selection and is ignored —
  // the captured reference survives until Esc/teardown.
  useEffect(() => {
    if (!selectionEnabled) return
    const onSelectionChange = () => {
      const editor = editorContextRef.current
      const scroller = scrollRef.current
      if (!editor || !scroller) return
      const domSelection = window.getSelection()
      if (!domSelection || domSelection.isCollapsed || domSelection.rangeCount === 0) return
      const range = domSelection.getRangeAt(0)
      const startNode = range.startContainer
      const startElement = startNode instanceof Element ? startNode : startNode.parentElement
      if (!startElement || !scroller.contains(startElement)) return
      const selectedText = domSelection.toString()
      if (!selectedText.trim()) return
      const clipped = truncateFileSelectionText(selectedText)
      const pageEl = startElement.closest('.pdf-page')
      editor.setSelection({
        realPath: editor.realPath,
        fileName: editor.fileName,
        format: 'pdf',
        anchor: { kind: 'pdf', pageNumber },
        text: clipped.text,
        truncated: clipped.truncated,
        locate: { page: pageNumber },
      }, { element: ((pageEl ?? startElement) as HTMLElement), rect: null })
    }
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange)
      editorContextRef.current?.clearSelection()
    }
  }, [selectionEnabled, pageNumber])
  useEffect(() => {
    updateViewerState({ zoomMode: zoom.mode, zoomScale: zoom.scale })
  }, [zoom, updateViewerState])
  useEffect(() => {
    updateViewerState({ tocOpen })
  }, [tocOpen, updateViewerState])

  // ── navigation ─────────────────────────────────────────────────────────
  const goToPage = useCallback((target: number) => {
    const bounded = Math.floor(target)
    if (!Number.isFinite(bounded)) return
    const max = numPages > 0 ? numPages : Math.max(1, bounded)
    const next = Math.min(Math.max(1, bounded), max)
    setPageNumber(next)
    // A page turn lands on the TOP of the new page (side effect stays OUT
    // of the state updater).
    scrollRef.current?.scrollTo({ top: 0 })
  }, [numPages])

  const goToPrev = useCallback(() => goToPage(pageNumber - 1), [goToPage, pageNumber])
  const goToNext = useCallback(() => goToPage(pageNumber + 1), [goToPage, pageNumber])

  // ── POO-450 U9: the change reveal (pdf 引用跳页) ─────────────────────────
  // PDFs are never edited in place — a pdf-anchored record is a REFERENCE,
  // so the reveal is the page jump only (no in-page mark).
  const changeHighlight = editorContext?.changeHighlight ?? null
  const revealedRef = useRef('')
  useEffect(() => {
    if (!changeHighlight || changeHighlight.records.length === 0) return
    const active = changeHighlight.records[changeHighlight.activeIndex]
    if (!active || active.anchor.kind !== 'pdf') return
    const page = active.anchor.pageNumber
    if (typeof page !== 'number' || page < 1) return
    const signature = `${changeHighlight.seq}:${changeHighlight.activeIndex}:${active.id}`
    if (revealedRef.current === signature) return
    revealedRef.current = signature
    goToPage(page)
  }, [changeHighlight, goToPage])

  // Keyboard paging — the viewer root receives focus on click (tabIndex -1);
  // the page input handles its own keys and is skipped here.
  const handleViewerKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (numPages <= 0) return
    const target = event.target as HTMLElement | null
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
    switch (event.key) {
      case 'ArrowLeft':
      case 'PageUp':
        event.preventDefault()
        goToPage(pageNumber - 1)
        break
      case 'ArrowRight':
      case 'PageDown':
        event.preventDefault()
        goToPage(pageNumber + 1)
        break
      case 'Home':
        event.preventDefault()
        goToPage(1)
        break
      case 'End':
        event.preventDefault()
        goToPage(numPages)
        break
    }
  }, [goToPage, numPages, pageNumber])

  // ── page input (‹ [input] / N ›) ───────────────────────────────────────
  const [pageInput, setPageInput] = useState(String(pageNumber))
  useEffect(() => {
    setPageInput(String(pageNumber))
  }, [pageNumber])

  // Escape reverts WITHOUT committing: the blur that follows would otherwise
  // run the commit closure with the stale (bad) input still in state.
  const skipCommitRef = useRef(false)

  const commitPageInput = useCallback(() => {
    if (skipCommitRef.current) {
      skipCommitRef.current = false
      setPageInput(String(pageNumber))
      return
    }
    const parsed = Number.parseInt(pageInput.trim(), 10)
    const max = numPages > 0 ? numPages : 0
    if (Number.isInteger(parsed) && parsed >= 1 && max > 0 && parsed <= max) {
      goToPage(parsed)
    } else {
      setPageInput(String(pageNumber))
    }
  }, [goToPage, numPages, pageInput, pageNumber])

  const handleRetry = useCallback(() => {
    setAttempt((current) => current + 1)
    onRetry?.()
  }, [onRetry])

  // ── zoom ───────────────────────────────────────────────────────────────
  const effectiveScale = effectivePdfZoomScale(zoom, containerSize, pageSize)
  const renderWidth = computePdfRenderWidth(zoom, containerSize, pageSize)
  const zoomFit: 'width' | 'page' | null =
    zoom.mode === 'fit-width' ? 'width' : zoom.mode === 'fit-page' ? 'page' : null

  const setZoomMode = useCallback((mode: PdfZoomMode) => {
    setZoom((current) => (current.mode === mode ? current : { ...current, mode }))
  }, [])

  // The step math reads the LATEST measurements without re-binding the callback.
  const containerSizeRef = useRef(containerSize)
  containerSizeRef.current = containerSize
  const pageSizeRef = useRef(pageSize)
  pageSizeRef.current = pageSize

  const stepZoom = useCallback((direction: 1 | -1) => {
    setZoom((current) => ({
      mode: 'manual',
      scale: nextPdfZoomStep(effectivePdfZoomScale(current, containerSizeRef.current, pageSizeRef.current), direction),
    }))
  }, [])

  // ── POO-585 (U6): Main's zoom nudges drive the SAME step functions as the
  // pointer paths (plan §1-③); the hook never replays pre-mount requests.
  // 复原 = fit-width (the viewer's default, plan §1-③).
  const handleChromeZoom = useCallback((request: ViewerChromeZoomRequest) => {
    if (request.action === 'zoomIn') stepZoom(1)
    else if (request.action === 'zoomOut') stepZoom(-1)
    else setZoomMode('fit-width')
  }, [stepZoom, setZoomMode])
  useViewerChromeZoom(handleChromeZoom)

  // ── TOC ────────────────────────────────────────────────────────────────
  const tocAvailable = outline.length > 0
  const tocWide = containerSize.width >= TOC_WIDE_MIN_WIDTH
  // Review P1-2 ②-1: the header's narrow tiers (see the constants' fit math).
  const pillNarrow = containerSize.width > 0 && containerSize.width < PILL_NARROW_MAX_WIDTH
  const zoomMini = containerSize.width > 0 && containerSize.width < ZOOM_MINI_MAX_WIDTH
  const activeOutlineIndices = useMemo(
    () => computeActiveOutlineIndices(outline, pageNumber),
    [outline, pageNumber],
  )

  // ── POO-585 (U6): chrome caps + layout-driven forms ────────────────────
  // The outline toggle is this viewer's one toggle (labeled chip); the quiet
  // assistant marker rides `headerExtra` and keeps rendering INSIDE the row.
  // POO-585 复查 fix (caps ping-pong): the caps memo must NOT depend on the
  // `headerExtra` ELEMENT — callers render `<AiQuietMarker />` inline, a new
  // element identity on every parent render, and the parent is itself a
  // layout subscriber; every render then re-ran this effect (cleanup
  // publishes ZERO caps → emit → subscribers re-render → new element → setup
  // republishes → emit …) up to React's nested-update limit (#185). The caps
  // VALUES only ever depended on the marker's PRESENCE — depend on that
  // primitive instead.
  const markerPresent = headerExtra != null
  const chromeCaps = useMemo<ViewerChromeCapabilities>(() => ({
    marker: markerPresent,
    toggleCount: tocAvailable ? 1 : 0,
    toggleLabeled: tocAvailable,
    pageNav: true,
    zoom: true,
    editChips: false,
    editToggle: false,
  }), [markerPresent, tocAvailable])
  useViewerChromeCapabilities(chromeCaps)

  // The host's layout ladder decides the row's forms; the self thresholds
  // above stay for the null-registry path ONLY (plan §1-⑦).
  const chromeShowToggles = chromeLayout?.showToggles ?? true
  const chromeShowPageTotal = chromeLayout?.showPageTotal ?? true
  const chromeZoomForm = chromeLayout?.zoomForm ?? 'full'

  const zoomControl = (
    <ZoomControl
      scale={effectiveScale}
      fit={zoomFit}
      onZoomIn={() => stepZoom(1)}
      onZoomOut={() => stepZoom(-1)}
      onFitWidth={() => setZoomMode('fit-width')}
      onFitPage={() => setZoomMode('fit-page')}
      onPreset={(percent) => setZoom({ mode: 'manual', scale: clampPdfScale(percent / 100) })}
      minScale={PDF_ZOOM_MIN}
      maxScale={PDF_ZOOM_MAX}
      compact={viewerChrome ? chromeZoomForm !== 'full' : containerSize.width > 0 && containerSize.width < ZOOM_COMPACT_MAX_WIDTH}
      mini={viewerChrome ? chromeZoomForm === 'mini' : zoomMini}
    />
  )

  const pageNav = (
    <div
      className="flex shrink-0 items-center gap-0.5 rounded-[6px] bg-background px-1 shadow-minimal"
      title={t('viewer.pageIndicator', { current: pageNumber, total: numPages > 0 ? numPages : '–' })}
      aria-label={t('viewer.pageIndicator', { current: pageNumber, total: numPages > 0 ? numPages : '–' })}
    >
      <button
        type="button"
        data-testid="pdf-prev"
        aria-label={t('viewer.prevPage')}
        title={t('viewer.prevPage')}
        disabled={pageNumber <= 1}
        onClick={goToPrev}
        className="flex h-7 w-6 cursor-pointer items-center justify-center opacity-70 transition-opacity hover:opacity-100 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-30"
      >
        <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      <input
        data-testid="pdf-page-input"
        aria-label={t('viewer.pageInputAria')}
        inputMode="numeric"
        value={pageInput}
        onChange={(event) => setPageInput(event.target.value)}
        onFocus={(event) => event.currentTarget.select()}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.currentTarget.blur()
          } else if (event.key === 'Escape') {
            skipCommitRef.current = true
            setPageInput(String(pageNumber))
            event.currentTarget.blur()
          }
        }}
        onBlur={commitPageInput}
        className="h-7 w-9 min-w-0 bg-transparent text-center text-[12px] tabular-nums outline-none"
      />
      {/* Review P1-2 ②-1: the pill-narrow tier drops the total (the input's
          aria-label above still carries the full 「N / M」 for assistive tech).
          POO-585 (U6): inside a tabbed host the HOST's ladder decides (§2.3
          stage 2) instead of the self threshold. */}
      {(viewerChrome ? chromeShowPageTotal : !pillNarrow) && (
        <span
          data-testid="pdf-page-total"
          className="select-none pr-1 text-[12px] tabular-nums text-muted-foreground"
        >
          / {numPages > 0 ? numPages : '–'}
        </span>
      )}
      <button
        type="button"
        data-testid="pdf-next"
        aria-label={t('viewer.nextPage')}
        title={t('viewer.nextPage')}
        disabled={numPages > 0 && pageNumber >= numPages}
        onClick={goToNext}
        className="flex h-7 w-6 cursor-pointer items-center justify-center opacity-70 transition-opacity hover:opacity-100 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-30"
      >
        <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  )

  const tocList = (
    <nav
      data-testid="pdf-toc"
      aria-label={t('viewer.pdf.tocToggle')}
      className={cn('flex flex-col overflow-y-auto py-2', tocWide ? 'w-full' : 'flex-1')}
    >
      {outline.map((entry, index) => {
        const active = activeOutlineIndices.has(index)
        const jumpable = entry.pageNumber != null
        return (
          <button
            key={index}
            type="button"
            data-testid={`pdf-toc-item-${index}`}
            disabled={!jumpable}
            onClick={() => {
              if (!jumpable) return
              goToPage(entry.pageNumber as number)
              // Narrow (overlay) mode: picking an entry dismisses the panel.
              if (!tocWide) setTocOpen(false)
            }}
            style={{ paddingLeft: 10 + entry.depth * 12 }}
            className={cn(
              'flex w-full shrink-0 items-center gap-1.5 pr-2.5 py-1.5 text-left text-[12px] leading-snug transition-colors hover:bg-foreground/[0.05]',
              'focus:outline-none focus-visible:bg-foreground/[0.05] disabled:cursor-not-allowed disabled:opacity-40',
              active && 'bg-foreground/[0.05] font-medium'
            )}
          >
            <span className="truncate">{entry.title || '…'}</span>
            {entry.pageNumber != null && (
              <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">{entry.pageNumber}</span>
            )}
          </button>
        )
      })}
    </nav>
  )

  // The TOC toggle: the labeled chip in BOTH modes (self header child / row-2
  // control); in a tabbed host the ladder's stage 4 can hide it.
  const tocToggle = tocAvailable && (
    <button
      type="button"
      data-testid="pdf-toc-toggle"
      aria-label={t('viewer.pdf.tocToggle')}
      title={t('viewer.pdf.tocToggle')}
      aria-pressed={tocOpen}
      onClick={() => setTocOpen((open) => !open)}
      className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-[6px] bg-background px-2.5 font-sans text-[14px] font-medium text-foreground/70 shadow-minimal transition-opacity hover:opacity-80 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <ListTree className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="truncate">{t('viewer.pdf.tocToggle')}</span>
    </button>
  )

  return (
    <div
      data-testid="pdf-viewer"
      tabIndex={-1}
      onKeyDown={handleViewerKeyDown}
      className="flex h-full min-h-0 w-full flex-col bg-background outline-none"
    >
      {viewerChrome ? (
        // POO-585 (plan §1-②): a tabbed host carries the chrome — the header
        // is NOT rendered; the controls teleport into the second row's outlet
        // (the outlet owns the gap). The quiet marker stays INSIDE the row.
        <ViewerChromePortal>
          {headerExtra}
          {tocAvailable && chromeShowToggles ? tocToggle : null}
          {pageNav}
          {zoomControl}
        </ViewerChromePortal>
      ) : (
        <FullscreenOverlayBaseHeader
          embedded
          onClose={onClose}
          typeBadge={{ icon: FileText, label: 'PDF', variant: 'orange' }}
          filePath={filePath}
          badgeTitle={badgeTitle}
          headerActions={(
            <div className="flex shrink-0 items-center gap-2">
              {headerExtra}
              {pageNav}
              {zoomControl}
            </div>
          )}
        >
          {tocToggle}
        </FullscreenOverlayBaseHeader>
      )}

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {tocAvailable && tocOpen && tocWide && (
          <aside
            className="border-r border-foreground/5"
            style={{ width: TOC_WIDE_WIDTH, flex: `0 0 ${TOC_WIDE_WIDTH}px` }}
          >
            {tocList}
          </aside>
        )}

        <div ref={scrollRef} className="pdf-paged-viewer-scroll min-h-0 flex-1 overflow-auto">
          {/* POO-585 (plan review P1-2): once the canvas is un-clamped it can
              outgrow the container — `w-max min-w-full` keeps the wrapper at
              container width when content is narrower (centering unchanged)
              and at content width when wider, so the LEFT edge stays
              reachable by scrolling instead of overflowing left-unreachable. */}
          <div className="flex min-h-full w-max min-w-full flex-col items-center p-4">
            {error ? (
              <div className="flex w-full flex-col items-center gap-3 py-6">
                <OverlayErrorBanner
                  label={t('overlay.loadFailed')}
                  message={
                    error.raw !== null
                      ? t('overlay.loadPdfFailedDetail', { message: error.raw })
                      : t('overlay.loadPdfFailed')
                  }
                />
                <button
                  type="button"
                  data-testid="pdf-viewer-retry"
                  onClick={handleRetry}
                  className="flex cursor-pointer items-center gap-1.5 rounded-[6px] bg-background px-2.5 py-1.5 text-[12px] shadow-minimal transition-opacity hover:opacity-80 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('common.retry')}
                </button>
              </div>
            ) : (
              <>
                {isLoading && (
                  <div className="text-muted-foreground text-sm">{t('preview.loadingPdf')}</div>
                )}
                {fileObj && (
                  <Document
                    file={fileObj}
                    onLoadSuccess={handleDocumentLoadSuccess}
                    onLoadError={handleDocumentLoadError}
                    loading={<div className="text-muted-foreground text-sm">{t('common.rendering')}</div>}
                  >
                    <Page
                      pageNumber={numPages > 0 ? Math.min(Math.max(1, pageNumber), numPages) : pageNumber}
                      width={renderWidth ?? undefined}
                      renderTextLayer
                      renderAnnotationLayer
                      className="pdf-page"
                      loading={<div className="text-muted-foreground text-sm">{t('common.rendering')}</div>}
                    />
                  </Document>
                )}
              </>
            )}
          </div>
        </div>

        {tocAvailable && tocOpen && !tocWide && (
          <div className="absolute inset-0 z-20 flex">
            <button
              type="button"
              aria-label={t('common.closeEsc')}
              onClick={() => setTocOpen(false)}
              className="min-w-0 flex-1 cursor-default bg-foreground/10"
            />
            <aside
              className="flex w-[220px] max-w-[80%] flex-col border-l border-border/50 bg-background shadow-strong"
            >
              <div className="flex items-center justify-between px-2.5 py-2 text-xs font-semibold text-muted-foreground">
                <span className="truncate">{t('viewer.pdf.tocToggle')}</span>
              </div>
              {tocList}
            </aside>
          </div>
        )}
      </div>
    </div>
  )
}
