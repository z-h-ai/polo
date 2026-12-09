/**
 * POO-304 (D5/D6, U3) — the PROJECT FILE tab's CONTENT, replacing U2's
 * spinner placeholder (`ReferencePendingFace`) for `file.state === 'project'`.
 *
 * The download choreography lives in `use-project-file-source` (the D5 state
 * machine): unbound → spinner-only (界面题 2 Q2-C: NO percent, NO text — the
 * a11y label explains the wait) → the >50 MB confirm dialog floats over it →
 * the local copy binds and the viewer shows it. Failure faces + 重试 use the
 * closed reason set; an already-bound tab shows content immediately with a
 * deduped background version recheck.
 *
 * Content (once bound, the mirror URL is the local copy's absolute path):
 * - the FilePreviewPane family (image / markdown / code / text / pdf / json),
 *   fed by the same classification the local viewer uses;
 * - HTML renders through the HARDENED sandbox (`hardenProjectPreviewHtml` —
 *   the same iframe+CSP+guard protection the preview overlay has always had,
 *   per 拍板点 1) instead of widening the `polo-file:` web-render scope;
 * - over the 100 MB render gate (rule 15): the 「文件过大，无法预览」 face
 *   with the two OS actions — the bytes are on disk, only the render stops.
 *
 * Above the content: the version notice (Q3-A — referenced vs current) and
 * the unverified-copy notice (offline fallback / failed recheck), both
 * dismissible and occupying the same slot.
 */

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Code, ExternalLink, FolderOpen, Loader2, X } from 'lucide-react'
import { CodeBlock, classifyFile, usePlatform } from '@polo-ai/ui'
import { FilePreviewPane } from '@/components/app-shell/FilePreviewPane'
import { useOptionalTheme } from '@/context/ThemeContext'
import { buildInitialTextState, type FilePreviewState } from '@/hooks/useLinkInterceptor'
import {
  PROJECT_FILE_PREVIEW_MAX_BYTES,
  useProjectFileSource,
  type ProjectFileFailureReason,
} from '@/hooks/use-project-file-source'
import { hardenProjectPreviewHtml } from '@/lib/harden-project-preview-html'
import { getFileManagerName } from '@/lib/platform'
import { ReferenceFailureFace } from './FileTabStatusFaces'
import type { BrowserAreaTabInfo } from '../../../shared/types'

export interface ProjectFileTabContentProps {
  tab: BrowserAreaTabInfo
  /** The area's conversation. */
  sessionId?: string
  /** The LOCAL workspace id for the pc* channels. */
  workspaceId?: string | null
}

/** A dismissible top notice bar — the version / unverified slot (Q3-A). */
function NoticeBar({ testId, children, onDismiss }: {
  testId: string
  children: React.ReactNode
  onDismiss: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      role="status"
      data-testid={testId}
      className="flex items-center gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-[12px]"
    >
      <span className="min-w-0 flex-1">{children}</span>
      <button
        type="button"
        aria-label={t('common.close')}
        data-testid={`${testId}-dismiss`}
        onClick={onDismiss}
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] text-muted-foreground/70 hover:text-foreground hover:bg-foreground/[0.05] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  )
}

/** The two OS actions shared by the too-large and cannot-render faces (the
 * bytes are on disk — only the in-app render stops). */
function OsActionButtons({ path }: { path: string }) {
  const { t } = useTranslation()
  const platform = usePlatform()
  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        data-testid="browser-area-file-project-open-default-app"
        onClick={() => platform.onOpenFileExternal?.(path)}
        className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <ExternalLink className="size-3.5" aria-hidden="true" />
        {t('browserArea.file.openWithDefaultApp')}
      </button>
      <button
        type="button"
        data-testid="browser-area-file-project-reveal"
        onClick={() => platform.onRevealInFinder?.(path)}
        className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <FolderOpen className="size-3.5" aria-hidden="true" />
        {t('browserArea.file.revealInFolder', { fileManager: getFileManagerName() })}
      </button>
    </div>
  )
}

/** The failure face: the mapped reason + 重试 (the shared status face — D6). */
function ProjectFileFailureFace({ reason, onRetry }: { reason: ProjectFileFailureReason; onRetry: () => void }) {
  return <ReferenceFailureFace reason={reason} onRetry={onRetry} testId="browser-area-file-project-failure" />
}

/** Rule 15: over the 100 MB render gate — 「文件过大，无法预览」 + the two OS actions. */
function TooLargeFace({ path }: { path: string }) {
  const { t } = useTranslation()
  return (
    <div
      role="status"
      data-testid="browser-area-file-project-too-large"
      className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
    >
      <p className="text-[13px] text-muted-foreground">{t('browserArea.file.tooLarge')}</p>
      <OsActionButtons path={path} />
    </div>
  )
}

/** The spinner-only wait (界面题 2 Q2-C): no percent, no text — the a11y
 * label explains the download. The confirm dialog (when up) floats above it
 * through the hook's Radix portal. */
function DownloadingFace() {
  const { t } = useTranslation()
  return (
    <div
      role="status"
      aria-label={t('browserArea.file.downloading')}
      data-testid="browser-area-file-project-downloading"
      className="flex h-full min-h-0 flex-col items-center justify-center gap-3 p-6"
    >
      <Loader2 className="size-5 animate-spin motion-reduce:animate-none text-muted-foreground" aria-hidden="true" />
    </div>
  )
}

/** The bound copy's viewer — the same family the local file tab uses, with
 * HTML switched to the hardened sandbox (拍板点 1). */
function ProjectFileViewer({ path }: { path: string }) {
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
        console.error('Project file tab read rejected:', error)
        if (!cancelled && request === requestRef.current) {
          setState((prev) => (prev && prev.filePath === path ? ({ ...prev, content: '', error: t('chat.unknownError') }) : prev))
        }
      })
    return () => { cancelled = true }
  }, [path, isHtml, reloadToken, t])

  if (unpreviewable) {
    return (
      <div
        data-testid="browser-area-file-project-no-preview"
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
      <div className="relative flex h-full min-h-0 w-full flex-col" data-testid="browser-area-file-project-html">
        <iframe
          title={path}
          sandbox="allow-scripts"
          srcDoc={hardenProjectPreviewHtml(state.content ?? '')}
          className="h-full w-full border-0 bg-white"
          style={{ visibility: sourceMode ? 'hidden' : undefined }}
          data-testid="browser-area-file-project-html-frame"
        />
        {sourceMode && (
          <div className="absolute inset-0 overflow-auto bg-background p-3" data-testid="browser-area-file-project-html-source">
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
      onClose={() => { /* the viewer header close has no tab id here — the strip × closes the tab */ }}
      onRetry={() => setReloadToken((token) => token + 1)}
      loadDataUrl={(loadPath) => window.electronAPI.readFileDataUrl(loadPath)}
      loadPdfData={(loadPath) => window.electronAPI.readFileBinary(loadPath)}
      isDark={isDark}
    />
  )
}

export function ProjectFileTabContent({ tab, sessionId, workspaceId }: ProjectFileTabContentProps) {
  const { t } = useTranslation()
  const source = useProjectFileSource({ tab, sessionId, workspaceId })
  const file = tab.file?.state === 'project' ? tab.file : null

  const [versionNoticeDismissed, setVersionNoticeDismissed] = useState(false)
  const [unverifiedDismissed, setUnverifiedDismissed] = useState(false)
  // A NEW notice value re-arms its bar (the dismissal is per value, the same
  // per-identity discipline as the recovered notice's per-path memory).
  useEffect(() => { setVersionNoticeDismissed(false) }, [source.versionNotice?.referenced, source.versionNotice?.current])
  useEffect(() => {
    if (!source.unverified) setUnverifiedDismissed(false)
  }, [source.unverified])

  if (!file) return null
  const oversized = typeof tab.sizeBytes === 'number' && tab.sizeBytes > PROJECT_FILE_PREVIEW_MAX_BYTES
  const waiting = source.phase === 'downloading' || source.phase === 'confirm'

  return (
    <div data-testid="browser-area-file-project" className="relative flex h-full min-h-0 w-full flex-col bg-background">
      {source.confirmElement}
      {waiting ? (
        <DownloadingFace />
      ) : source.phase === 'failure' ? (
        <ProjectFileFailureFace reason={source.failureReason ?? 'unknown'} onRetry={source.retry} />
      ) : oversized ? (
        <TooLargeFace path={tab.url} />
      ) : (
        <>
          {source.versionNotice && !versionNoticeDismissed && (
            <NoticeBar
              testId="browser-area-file-project-version-notice"
              onDismiss={() => setVersionNoticeDismissed(true)}
            >
              {t('browserArea.file.versionNotice', { referenced: source.versionNotice.referenced, current: source.versionNotice.current })}
            </NoticeBar>
          )}
          {source.unverified && !unverifiedDismissed && (
            <NoticeBar
              testId="browser-area-file-project-unverified-notice"
              onDismiss={() => setUnverifiedDismissed(true)}
            >
              {t('browserArea.file.unverifiedVersion')}
            </NoticeBar>
          )}
          <div className="min-h-0 flex-1" data-testid="browser-area-file-project-viewer">
            <ProjectFileViewer path={tab.url} />
          </div>
        </>
      )}
    </div>
  )
}
