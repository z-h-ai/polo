import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Code, ListTree, RotateCw } from 'lucide-react'
import { CodeBlock, FullscreenOverlayBaseHeader, CodePreviewOverlay, ImagePreviewOverlay, JSONPreviewOverlay, Markdown, PdfPagedViewer } from '@polo-ai/ui'
import type { FilePreviewState } from '@/hooks/useLinkInterceptor'
import { MarkdownOutlinePanel } from '@/components/browser/MarkdownOutlinePanel'
import { activeHeadingIndex, collectHeadings, type MarkdownHeading } from '@/components/browser/markdown-outline'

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

  const selectHeading = useCallback((index: number) => {
    const heading = headings[index]
    heading?.el.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
  }, [headings])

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
      />
    )
  }
  const code = state.type === 'code' || state.type === 'text'
  if (text !== null && !state.error && code) return <CodePreviewOverlay {...common} content={text} language={state.type === 'code' ? state.language : 'plaintext'} mode="read" />
  if (text !== null && !state.error && state.type === 'json') {
    try {
      const data: unknown = JSON.parse(text)
      if (data !== null && typeof data === 'object') return <JSONPreviewOverlay {...common} data={data} />
    } catch { /* Invalid JSON keeps its source available. */ }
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

  return <div className="h-full min-h-0 flex flex-col" data-testid="file-preview-pane">
    <FullscreenOverlayBaseHeader
      onClose={onClose}
      {...(headerBadgeTitle ? { badgeTitle: headerBadgeTitle } : { filePath: state.filePath })}
      headerActions={state.type === 'html'
        ? <button type="button" title={t('browserPane.sidebar.viewSource')} aria-pressed={source} onClick={() => setSource(!source)} className="p-1 rounded hover:bg-muted"><Code className="w-3.5 h-3.5" /></button>
        : outlineToggle}
    />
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
        <div ref={markdownScrollRef} className="flex-1 overflow-auto p-4"><Markdown mode="minimal">{text}</Markdown></div>
      </div>}
  </div>
}
