import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Code, RotateCw } from 'lucide-react'
import { CodeBlock, FullscreenOverlayBaseHeader, CodePreviewOverlay, ImagePreviewOverlay, JSONPreviewOverlay, Markdown, PdfPagedViewer, ViewerStateKeyProvider } from '@polo-ai/ui'
import type { FilePreviewState } from '@/hooks/useLinkInterceptor'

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
  if (state.type === 'image') return <ImagePreviewOverlay {...common} loadDataUrl={loadDataUrl} />
  // POO-449 (U5): the sidebar PDF renders the PAGED viewer (one canvas at a
  // time, page nav + zoom + TOC) instead of the chat-side all-pages overlay.
  // Its page/zoom/TOC survive the pane's unmounts through viewer-state — the
  // bucket key rides the file path, so only a DIFFERENT file starts at page 1.
  if (state.type === 'pdf') {
    return (
      <ViewerStateKeyProvider stateKey={`file-preview:${state.filePath}`}>
        <PdfPagedViewer
          filePath={state.filePath}
          loadPdfData={loadPdfData}
          onClose={onClose}
          theme={theme}
          {...(headerBadgeTitle ? { badgeTitle: headerBadgeTitle } : {})}
        />
      </ViewerStateKeyProvider>
    )
  }
  const text = state.content
  const code = state.type === 'code' || state.type === 'text'
  if (text !== null && !state.error && code) return <CodePreviewOverlay {...common} content={text} language={state.type === 'code' ? state.language : 'plaintext'} mode="read" />
  if (text !== null && !state.error && state.type === 'json') {
    try {
      const data: unknown = JSON.parse(text)
      if (data !== null && typeof data === 'object') return <JSONPreviewOverlay {...common} data={data} />
    } catch { /* Invalid JSON keeps its source available. */ }
    return <CodePreviewOverlay {...common} content={text} language="json" mode="read" />
  }
  return <div className="h-full min-h-0 flex flex-col" data-testid="file-preview-pane">
    <FullscreenOverlayBaseHeader
      onClose={onClose}
      {...(headerBadgeTitle ? { badgeTitle: headerBadgeTitle } : { filePath: state.filePath })}
      headerActions={state.type === 'html' ? <button type="button" title={t('browserPane.sidebar.viewSource')} aria-pressed={source} onClick={() => setSource(!source)} className="p-1 rounded hover:bg-muted"><Code className="w-3.5 h-3.5" /></button> : undefined} />
    {text === null ? <div role="status" className="p-4 text-xs text-muted-foreground">{t('common.loading')}</div> : state.error ? <div role="alert" className="p-4 text-xs"><p>{state.error}</p><button type="button" onClick={onRetry} title={t('browserPane.sidebar.reload')} className="p-1 mt-2 rounded hover:bg-muted"><RotateCw className="w-4 h-4" /></button></div> : state.type === 'html' ?
      <div className="flex-1 min-h-0 relative">
        <iframe title={state.filePath} sandbox="allow-scripts" srcDoc={text} className="w-full h-full border-0 bg-white" style={{ visibility: source ? 'hidden' : undefined }} />
        {source && <div className="absolute inset-0 overflow-auto p-3"><CodeBlock code={text} language="html" forcedTheme={theme} /></div>}
      </div> :
      <div className="flex-1 overflow-auto p-4"><Markdown mode="minimal">{text}</Markdown></div>}
  </div>
}
