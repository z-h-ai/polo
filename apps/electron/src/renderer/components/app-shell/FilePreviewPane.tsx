import { Component, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ErrorInfo, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Code, ListTree, RotateCw } from 'lucide-react'
import {
  CodeBlock,
  FullscreenOverlayBaseHeader,
  CodePreviewOverlay,
  ImagePreviewOverlay,
  JSONPreviewOverlay,
  Markdown,
  PdfPagedViewer,
  Spinner,
  ViewerChromePortal,
  useViewerChrome,
  useViewerChromeCapabilities,
  useViewerChromeLayout,
  applyChangeHighlights,
  clearChangeHighlights,
  ensureFileEditorHighlightStyles,
  findTextRange,
  revealTextRange,
} from '@polo-ai/ui'
import type { ViewerChromeCapabilities } from '@polo-ai/ui'
import type { FilePreviewState } from '@/hooks/useLinkInterceptor'
import { MarkdownOutlinePanel } from '@/components/browser/MarkdownOutlinePanel'
import { activeHeadingIndex, collectHeadings, type MarkdownHeading } from '@/components/browser/markdown-outline'
import { AiQuietMarker } from '@/components/file-editor/AiQuietMarker'
import { useOptionalFileEditorContext } from '@/components/file-editor/FileEditorContext'
import { countActiveChangeRecords } from '@/components/file-editor/ai-change-model'
import { resolveDirectEditFace } from '@/components/file-editor/direct-edit-face'
import { captureException, reactErrorBoundaryMechanism } from '../../lib/error-reporting'

// F1 (POO-450 staging acceptance): both editing faces pulled the tiptap
// chunk (~838KB) into the first-screen static closure (7,052,844B >
// 4,815,872B budget) — MarkdownFileEditor renders it directly, and
// PlainTextFileEditor reaches it through the static markdown-editability
// guard import (createMarkdownGuardEditor). FilePreviewPane is statically
// imported by App.tsx, so both faces go behind lazy boundaries — same shape
// as the POO-391 settings pages (settings-pages.ts + MainContentPanel's
// centred-Spinner Suspense).
const MarkdownFileEditor = lazy(() =>
  import('@/components/file-editor/MarkdownFileEditor').then((m) => ({ default: m.MarkdownFileEditor })),
)
const PlainTextFileEditor = lazy(() =>
  import('@/components/file-editor/PlainTextFileEditor').then((m) => ({ default: m.PlainTextFileEditor })),
)

// F1 review (R6): a lazy editing face that FAILS (chunk load error — React 18
// caches the failed payload) must not climb to the root boundary and blank
// the whole window into the crash page. Same relationship to
// RootErrorBoundary as SettingsPageBoundary (POO-391): local to the pane, the
// read-only face of the SAME content stays usable, and 「重试」 reloads the
// window — remounting the lazy face re-throws the cached payload error, so a
// whole-window reload is the only retry that can actually succeed.
interface LazyFaceBoundaryProps {
  children: ReactNode
  /** The errorSource tag on the report (one boundary per face). */
  errorSource: string
  /** The pane-local read-only fallback body; receives the retry callback. */
  fallback: (retry: () => void) => ReactNode
}
interface LazyFaceBoundaryState { error: Error | null }
class LazyFaceBoundary extends Component<LazyFaceBoundaryProps, LazyFaceBoundaryState> {
  state: LazyFaceBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): LazyFaceBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[${this.props.errorSource}] lazy face failed:`, error)
    captureException(error, {
      mechanism: reactErrorBoundaryMechanism(),
      tags: { errorSource: this.props.errorSource },
      componentStack: info.componentStack,
    })
  }

  private retry = () => { window.location.reload() }

  render() {
    if (this.state.error) return this.props.fallback(this.retry)
    return this.props.children
  }
}

/**
 * POO-585 (plan §2.1): the pane is the SINGLE caps publisher for the
 * markdown/html fallback branch — it can see the outline/marker presence AND
 * whether the direct-edit face (whose chips/toggle portal from
 * MarkdownFileEditor) is mounted, while every other branch's viewer
 * (image/pdf/code/json/plain-text) publishes its own caps from its subtree.
 * Mounted only where the pane's own header would render, so the early-return
 * branches never clobber their viewer's publication (parent effects run after
 * children's).
 */
function PaneViewerChromeCaps({ caps }: { caps: ViewerChromeCapabilities }) {
  useViewerChromeCapabilities(caps)
  return null
}

export interface FilePreviewPaneProps {
  state: FilePreviewState
  onClose: () => void
  onRetry: () => void
  loadDataUrl: (path: string) => Promise<string>
  loadPdfData: (path: string) => Promise<Uint8Array>
  isDark: boolean
  /**
   * POO-304 (P2 review, FP-09): the project-copy viewer's 「页签内嵌模式」
   * header — the file NAME rides a plain badge instead of the cache-path
   * badge and its open/reveal menu (the on-disk location of a project-folder
   * copy never reaches the interface). Loaders below keep receiving the REAL
   * path through their closures; only the header changes.
   */
  headerBadgeTitle?: string
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** Ordinary files never enter the trusted canvas partition or receive its bridge. */
export function FilePreviewPane({ state, onClose, onRetry, loadDataUrl, loadPdfData, isDark, headerBadgeTitle }: FilePreviewPaneProps) {
  const { t } = useTranslation()
  const [source, setSource] = useState(false)
  const theme = isDark ? 'dark' : 'light'
  // The ui overlays need the REAL path for loading (image/pdf) and language
  // fallbacks — badgeTitle only wins the HEADER badge (FP-09), never the
  // loading pipeline.
  const common = {
    isOpen: true,
    embedded: true,
    onClose,
    theme,
    filePath: state.filePath,
    ...(headerBadgeTitle ? { badgeTitle: headerBadgeTitle } : {}),
  } as const
  // The image/pdf variants carry no `content` — the hook deps need the value
  // BEFORE the branch returns narrow the union.
  const text = state.type === 'image' || state.type === 'pdf' ? null : state.content
  // ── POO-449 (U7): the markdown outline (UEV-08) ────────────────────────
  // Headings come from the RENDERED DOM (collectHeadings) — what the reader
  // sees is what the outline lists, and a `#` inside a fenced code block is
  // never an h1..h6 in the first place. The toggle only appears when the
  // document HAS headings. (The outline hooks stay UNCONDITIONAL above the
  // branch returns — a pane instance can switch its state type in place.)
  const isMarkdown = state.type === 'markdown'
  const markdownScrollRef = useRef<HTMLDivElement | null>(null)
  const [headings, setHeadings] = useState<MarkdownHeading[]>([])
  const [outlineOpen, setOutlineOpen] = useState(false)
  const [activeHeading, setActiveHeading] = useState(-1)

  // Re-collect on every content change (the effect runs after the commit, so
  // Markdown's h1..h6 are in the DOM already).
  useEffect(() => {
    if (!isMarkdown) {
      setHeadings([])
      return
    }
    const container = markdownScrollRef.current
    if (!container) return
    setHeadings(collectHeadings(container))
  }, [isMarkdown, text])

  // While the panel is open, mark the heading the scroll position sits in:
  // the LAST heading whose top has passed the container's top edge.
  useEffect(() => {
    const container = markdownScrollRef.current
    if (!outlineOpen || !container || headings.length === 0) return
    const update = () => setActiveHeading(activeHeadingIndex(headings, container))
    update()
    container.addEventListener('scroll', update, { passive: true })
    return () => container.removeEventListener('scroll', update)
  }, [outlineOpen, headings])

  // ── POO-450 (U9): the assistant-change highlight on the markdown pane ──
  // The read-only markdown DOM carries the changed text — find each record's
  // after-text and register the shared Custom Highlight (the same helpers the
  // docx viewer uses); the active record's range reveals. The U10 editor
  // keeps this mechanism and moves it into the editable surface.
  const editor = useOptionalFileEditorContext()
  const changeHighlight = editor?.changeHighlight ?? null
  // ── POO-450 (U10): the direct-edit face dispatch (resolveFileEditorPolicy
  // verdict + this pane's content type). `none` renders the read-only faces
  // below exactly as before (UEE-33).
  const directFace = resolveDirectEditFace(editor, state.type)

  // ── POO-585 (U8): the tabbed host's second row ─────────────────────────
  // `viewerChrome` non-null = this pane lives under a tabbed host's scoped
  // registry: the own header (FullscreenOverlayBaseHeader) is NOT rendered
  // and the quiet marker + outline/source toggle portal into the host's row
  // instead. Null (legacy filePreview slot, chat overlays, standalone panes)
  // keeps today's header byte-identical.
  const viewerChrome = useViewerChrome()
  const viewerChromeLayout = useViewerChromeLayout()
  // The quiet marker's presence (AiQuietMarker's own render gate, mirrored
  // for the caps budget): a host context with un-reverted assistant changes.
  const markerPresent = editor !== null && countActiveChangeRecords(editor.snapshot?.changeSets ?? []) > 0
  // The edit face carries the save/sync chips + WYSIWYG/source toggle in the
  // row (MarkdownFileEditor portals them); its toggle disappears when the
  // policy answers source-only — same rule as the face's own `canToggle`.
  const editFaceMounted = directFace === 'markdown'
  const editTogglePresent = editFaceMounted && editor !== null && editor.policy.directEditMode !== 'source'
  const row2ToggleCount = state.type === 'html' || (isMarkdown && headings.length > 0) ? 1 : 0
  const row2Caps = useMemo<ViewerChromeCapabilities>(() => ({
    marker: markerPresent,
    toggleCount: row2ToggleCount,
    toggleLabeled: false,
    pageNav: false,
    zoom: false,
    editChips: editFaceMounted,
    editToggle: editTogglePresent,
  }), [markerPresent, row2ToggleCount, editFaceMounted, editTogglePresent])
  // The layout ladder hides the row toggles at the narrowest stages — an
  // outline panel opened before the narrowing must not dead-end with its
  // toggle gone, so it closes with them.
  useEffect(() => {
    if (viewerChromeLayout !== null && !viewerChromeLayout.showToggles) setOutlineOpen(false)
  }, [viewerChromeLayout])

  useEffect(() => {
    if (!isMarkdown) return
    const container = markdownScrollRef.current
    if (!container) {
      clearChangeHighlights()
      return
    }
    if (!changeHighlight || changeHighlight.records.length === 0 || changeHighlight.fading) {
      clearChangeHighlights()
      return
    }
    ensureFileEditorHighlightStyles()
    const ranges: Range[] = []
    let activeRange: Range | null = null
    for (let index = 0; index < changeHighlight.records.length; index++) {
      const record = changeHighlight.records[index]!
      if (record.anchor.kind !== 'text' || !record.after) continue
      const hit = findTextRange(container, record.after)
      if (!hit) continue
      ranges.push(hit.range)
      if (index === changeHighlight.activeIndex) activeRange = hit.range
    }
    applyChangeHighlights(ranges)
    if (activeRange) revealTextRange(activeRange)
    return () => { clearChangeHighlights() }
  }, [changeHighlight, isMarkdown, text])

  const selectHeading = useCallback((index: number) => {
    const heading = headings[index]
    heading?.el.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
  }, [headings])

  // POO-585 复查 fix (P0 ping-pong, pane half): the JSON branch parsed the
  // file text INLINE on every render, handing JSONPreviewOverlay a fresh
  // `data` identity each render — the churn feeding the menu-action
  // republish loop (#185). Parse once per file text; `null` = not parseable
  // to an object (invalid JSON, JSON `null`, primitives) → the branch below
  // falls through to the code overlay exactly as before. The error rides a
  // pre-narrowed variable: the deps array cannot narrow the state union.
  const jsonStateError = state.type === 'json' ? state.error : undefined
  const parsedJsonObject = useMemo<unknown>(() => {
    if (state.type !== 'json' || text === null || jsonStateError) return null
    try {
      const data: unknown = JSON.parse(text)
      return data !== null && typeof data === 'object' ? data : null
    } catch { return null }
  }, [state.type, jsonStateError, text])

  if (state.type === 'image') return <ImagePreviewOverlay {...common} loadDataUrl={loadDataUrl} />
  // POO-449 (U5): the sidebar PDF renders the PAGED viewer (one canvas at a
  // time, page nav + zoom + TOC) instead of the chat-side all-pages overlay.
  // POO-449 (编排者改动): the viewer-state bucket moved UP to the hosts
  // (FileTabContent / ProjectFileViewer wrap this pane in
  // ViewerStateKeyProvider themselves — one provider per surface covering the
  // pdf, markdown AND office viewers); this pane no longer carries its own.
  if (state.type === 'pdf') {
    return (
      <PdfPagedViewer
        filePath={state.filePath}
        loadPdfData={loadPdfData}
        onClose={onClose}
        theme={theme}
        {...(headerBadgeTitle ? { badgeTitle: headerBadgeTitle } : {})}
        // POO-585 复查 fix (caps answer to the RENDERED controls): the marker
        // element is passed only when it will actually render — a permanent
        // element made the viewer's marker CAP true while the row showed no
        // marker, and the ladder then yielded the page total at widths that
        // d8 (no marker → full pill) keeps full.
        headerExtra={markerPresent ? <AiQuietMarker /> : undefined}
      />
    )
  }
  const code = state.type === 'code' || state.type === 'text'
  // POO-450 (U10): a direct-editable text family file swaps the read-only
  // overlay for the editing face (same autosave pipeline, U7 engine).
  if (directFace === 'plain-text' && text !== null && !state.error) {
    return (
      <LazyFaceBoundary
        errorSource="file-preview-pane-plain-text"
        fallback={(retry) => (
          <div data-testid="file-preview-pane-plaintext-fallback" className="h-full flex flex-col">
            <div className="flex-1 min-h-0 overflow-auto p-4">
              <pre className="whitespace-pre-wrap break-words font-mono text-[12.5px] leading-5 text-foreground">{text}</pre>
            </div>
            <div className="flex items-center justify-center gap-2 border-t border-border px-4 py-2">
              <span className="text-[11px] text-muted-foreground">{t('common.errorLoadingContent')}</span>
              <button type="button" data-testid="file-preview-pane-face-retry" onClick={retry} title={t('common.retry')} className="p-1 rounded hover:bg-muted">
                <RotateCw className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}
      >
        <Suspense
          fallback={
            <div className="h-full flex items-center justify-center">
              <Spinner className="text-lg text-muted-foreground" />
            </div>
          }
        >
          <PlainTextFileEditor
            onClose={onClose}
            filePath={state.filePath}
            {...(headerBadgeTitle ? { badgeTitle: headerBadgeTitle } : {})}
          />
        </Suspense>
      </LazyFaceBoundary>
    )
  }
  if (text !== null && !state.error && code) return <CodePreviewOverlay {...common} content={text} language={state.type === 'code' ? state.language : 'plaintext'} mode="read" />
  if (text !== null && !state.error && state.type === 'json') {
    if (parsedJsonObject !== null) return <JSONPreviewOverlay {...common} data={parsedJsonObject} />
    // Invalid JSON (or a non-object document) keeps its source available.
    return <CodePreviewOverlay {...common} content={text} language="json" mode="read" />
  }

  const outlineToggle = isMarkdown && headings.length > 0 && (
    <button
      type="button"
      data-testid="markdown-outline-toggle"
      aria-label={t('viewer.markdown.outlineToggle')}
      title={t('viewer.markdown.outlineToggle')}
      aria-pressed={outlineOpen}
      onClick={() => setOutlineOpen((open) => !open)}
      className="p-1 rounded hover:bg-muted"
    >
      <ListTree className="w-3.5 h-3.5" />
    </button>
  )

  // POO-585 (plan §1-⑬): the recovered-tab HTML source toggle rides the same
  // row-2 portal as the outline toggle (icon button, aria-pressed); outside a
  // host it stays in the pane header below.
  const sourceToggle = state.type === 'html' && (
    <button
      type="button"
      aria-label={t('browserPane.sidebar.viewSource')}
      title={t('browserPane.sidebar.viewSource')}
      aria-pressed={source}
      onClick={() => setSource(!source)}
      className="p-1 rounded hover:bg-muted"
    >
      <Code className="w-3.5 h-3.5" />
    </button>
  )

  // POO-450 (U9): the quiet 「助手改了 N 处」 marker rides the header's right
  // actions (nothing renders when the file has no active assistant changes).
  const quietMarker = <AiQuietMarker />

  return <div className="h-full min-h-0 flex flex-col" data-testid="file-preview-pane">
    {viewerChrome ? (
      <>
        <PaneViewerChromeCaps caps={row2Caps} />
        {/* POO-585 (U8): the header's controls teleport into the host's second
            row (marker first, then the toggle — §2.3's cluster order); the
            ladder's showToggles=false hides the toggle at the narrow stages. */}
        <ViewerChromePortal>
          {quietMarker}
          {(viewerChromeLayout?.showToggles ?? true) && (state.type === 'html' ? sourceToggle : outlineToggle)}
        </ViewerChromePortal>
      </>
    ) : (
      <FullscreenOverlayBaseHeader
        onClose={onClose}
        {...(headerBadgeTitle ? { badgeTitle: headerBadgeTitle } : { filePath: state.filePath })}
        headerActions={<>
          {quietMarker}
          {state.type === 'html' ? sourceToggle : outlineToggle}
        </>}
      />
    )}
    {text === null ? <div role="status" className="p-4 text-xs text-muted-foreground">{t('common.loading')}</div> : state.error ? <div role="alert" className="p-4 text-xs"><p>{state.error}</p><button type="button" onClick={onRetry} title={t('browserPane.sidebar.reload')} className="p-1 mt-2 rounded hover:bg-muted"><RotateCw className="w-4 h-4" /></button></div> : state.type === 'html' ?
      <div className="flex-1 min-h-0 relative">
        <iframe title={state.filePath} sandbox="allow-scripts" srcDoc={text} className="w-full h-full border-0 bg-white" style={{ visibility: source ? 'hidden' : undefined }} />
        {source && <div className="absolute inset-0 overflow-auto p-3"><CodeBlock code={text} language="html" forcedTheme={theme} /></div>}
      </div> :
      <div className="flex min-h-0 flex-1">
        {outlineOpen && headings.length > 0 && (
          <MarkdownOutlinePanel
            headings={headings}
            activeIndex={activeHeading}
            onSelect={selectHeading}
          />
        )}
        {directFace === 'markdown' ? (
          // POO-450 (U10): the editing face — the pane chrome (header /
          // outline / quiet marker / change highlight) stays; only the body
          // swaps. The ref'd container keeps carrying the headings + highlight
          // lookups for both effects above.
          <div ref={markdownScrollRef} className="flex min-h-0 flex-1 flex-col overflow-hidden px-4 pb-4 pt-2">
            {/* F1: the tiptap chunk resolves on first markdown mount; the
                local Suspense keeps the loading state inside the pane body.
                R6: a REFUSED load lands the read-only <Markdown> render of the
                same content instead of the root crash page. */}
            <LazyFaceBoundary
              errorSource="file-preview-pane-markdown"
              fallback={(retry) => (
                <div data-testid="file-preview-pane-markdown-fallback" className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <div className="flex-1 min-h-0 overflow-auto p-4">
                    <Markdown mode="minimal">{text}</Markdown>
                  </div>
                  <div className="flex items-center justify-center gap-2 border-t border-border px-4 py-2">
                    <span className="text-[11px] text-muted-foreground">{t('common.errorLoadingContent')}</span>
                    <button type="button" data-testid="file-preview-pane-face-retry" onClick={retry} title={t('common.retry')} className="p-1 rounded hover:bg-muted">
                      <RotateCw className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              )}
            >
              <Suspense
                fallback={
                  <div className="h-full flex items-center justify-center">
                    <Spinner className="text-lg text-muted-foreground" />
                  </div>
                }
              >
                <MarkdownFileEditor />
              </Suspense>
            </LazyFaceBoundary>
          </div>
        ) : (
          <div ref={markdownScrollRef} className="flex-1 overflow-auto p-4"><Markdown mode="minimal">{text}</Markdown></div>
        )}
      </div>}
  </div>
}
