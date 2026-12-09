/**
 * POO-304 (D10, U3) — the ONE viewer for a BOUND project file's local copy,
 * shared by the file tab (`ProjectFileTabContent`) and the no-session preview
 * overlay (`ProjectAssetPreviewOverlay` — 正文复用页签查看器):
 *
 * - the FilePreviewPane family (image / markdown / code / text / pdf / json),
 *   fed by the same classification the local viewer uses;
 * - HTML renders through the HARDENED sandbox (`hardenProjectPreviewHtml` —
 *   the same iframe+CSP+guard protection the preview overlay has always had,
 *   per 拍板点 1) instead of widening the `polo-file:` web-render scope;
 * - a file the viewer cannot render (an unknown binary) shows the
 *   cannot-render face with the two OS actions — the copy is on disk either
 *   way. (The 100 MB render gate lives with the CALLERS: the tab checks its
 *   mirror `sizeBytes`, the overlay checks the download grant's `sizeBytes`
 *   and passes `tooLarge` — the viewer never mounts over the gate.)
 */

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Code, ExternalLink, FolderOpen } from 'lucide-react'
import { CodeBlock, classifyFile, usePlatform } from '@polo-ai/ui'
import { FilePreviewPane } from '@/components/app-shell/FilePreviewPane'
import { useOptionalTheme } from '@/context/ThemeContext'
import { buildInitialTextState, type FilePreviewState } from '@/hooks/useLinkInterceptor'
import { hardenProjectPreviewHtml } from '@/lib/harden-project-preview-html'
import { getFileManagerName } from '@/lib/platform'

export interface ProjectFileViewerProps {
  /** The local copy's absolute path. */
  path: string
  /** The header/overlay close mapping (the tab passes a no-op — its strip × closes). */
  onClose: () => void
}

/** The two OS actions shared by the cannot-render face (the bytes are on disk). */
function OsActionButtons({ path }: { path: string }) {
  const { t } = useTranslation()
  const platform = usePlatform()
  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        data-testid="project-file-viewer-open-default-app"
        onClick={() => platform.onOpenFileExternal?.(path)}
        className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <ExternalLink className="size-3.5" aria-hidden="true" />
        {t('browserArea.file.openWithDefaultApp')}
      </button>
      <button
        type="button"
        data-testid="project-file-viewer-reveal"
        onClick={() => platform.onRevealInFinder?.(path)}
        className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <FolderOpen className="size-3.5" aria-hidden="true" />
        {t('browserArea.file.revealInFolder', { fileManager: getFileManagerName() })}
      </button>
    </div>
  )
}

export function ProjectFileViewer({ path, onClose }: ProjectFileViewerProps) {
  const { t } = useTranslation()
  const isDark = useOptionalTheme()?.isDark ?? false
  const [state, setState] = useState<FilePreviewState | null>(null)
  const [unpreviewable, setUnpreviewable] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)
  const [sourceMode, setSourceMode] = useState(false)
  const requestRef = useRef(0)

  const isHtml = /\.html?$/i.test(path)

  useEffect(() => {
    const request = ++requestRef.current
    setUnpreviewable(false)
    setSourceMode(false)
    const classification = isHtml ? { type: 'html' as const, canPreview: true } : classifyFile(path)
    if (!classification.canPreview || !classification.type) {
      // A project file the viewer cannot render (an unknown binary) — the
      // open/reveal fallback (the copy is on disk either way).
      setUnpreviewable(true)
      setState(null)
      return
    }
    const type = classification.type
    if (type === 'image' || type === 'pdf') {
      // The overlay loads its own data asynchronously.
      setState({ type, filePath: path })
      return
    }
    const base: FilePreviewState = type === 'html'
      ? { type: 'html', filePath: path, content: null }
      : buildInitialTextState(type, path)
    setState(base)
    let cancelled = false
    window.electronAPI?.readFile?.(path)
      .then((content) => {
        if (!cancelled && request === requestRef.current) setState((prev) => (prev && prev.filePath === path ? ({ ...prev, content }) : prev))
      })
      .catch((error) => {
        // The interface keeps the localized generic; details go to the console.
        console.error('Project file read rejected:', error)
        if (!cancelled && request === requestRef.current) {
          setState((prev) => (prev && prev.filePath === path ? ({ ...prev, content: '', error: t('chat.unknownError') }) : prev))
        }
      })
    return () => { cancelled = true }
  }, [path, isHtml, reloadToken, t])

  if (unpreviewable) {
    return (
      <div
        data-testid="project-file-viewer-unpreviewable"
        className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
      >
        <p className="text-[13px] text-muted-foreground">{t('browserArea.file.noPreview')}</p>
        <OsActionButtons path={path} />
      </div>
    )
  }
  if (!state) return null
  if (state.type === 'html') {
    // The hardened sandbox — the SAME protection the preview overlay has
    // always had (拍板点 1): scripts-only sandbox + non-relaxable CSP meta +
    // the navigation guard script, never a `polo-file:` page tab.
    return (
      <div className="relative flex h-full min-h-0 w-full flex-col" data-testid="project-file-viewer-html">
        <iframe
          title={path}
          sandbox="allow-scripts"
          srcDoc={hardenProjectPreviewHtml(state.content ?? '')}
          className="h-full w-full border-0 bg-white"
          style={{ visibility: sourceMode ? 'hidden' : undefined }}
          data-testid="project-file-viewer-html-frame"
        />
        {sourceMode && (
          <div className="absolute inset-0 overflow-auto bg-background p-3" data-testid="project-file-viewer-html-source">
            <CodeBlock code={state.content ?? ''} language="html" forcedTheme={isDark ? 'dark' : 'light'} />
          </div>
        )}
        <button
          type="button"
          aria-label={t('browserPane.sidebar.viewSource')}
          aria-pressed={sourceMode}
          onClick={() => setSourceMode(!sourceMode)}
          className="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-[4px] bg-background/80 text-muted-foreground hover:bg-foreground/[0.05] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <Code className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    )
  }
  return (
    <FilePreviewPane
      key={path}
      state={state}
      onClose={onClose}
      onRetry={() => setReloadToken((token) => token + 1)}
      loadDataUrl={(loadPath) => window.electronAPI.readFileDataUrl(loadPath)}
      loadPdfData={(loadPath) => window.electronAPI.readFileBinary(loadPath)}
      isDark={isDark}
    />
  )
}
