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
 *
 * P2 review (页签内嵌模式 / FP-09): the header shows the file NAME as a plain
 * badge — the cache-path badge and its open/reveal menu never render (the
 * project folder's on-disk location is not exposed); the header close maps to
 * the HOST's close (the tab passes closeTab, the overlay its own onClose).
 */

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Code, Loader2 } from 'lucide-react'
import { CodeBlock, classifyFile, legacyOfficeKind, ViewerStateKeyProvider } from '@polo-ai/ui'
import { FilePreviewPane } from '@/components/app-shell/FilePreviewPane'
import { useOptionalTheme } from '@/context/ThemeContext'
import { buildInitialTextState, type FilePreviewState } from '@/hooks/useLinkInterceptor'
import { hardenProjectPreviewHtml } from '@/lib/harden-project-preview-html'
import { FileEditorMount, localPreviewFormat } from '@/components/file-editor/FileEditorMount'
import type { FileEditorMountOptions } from '@/components/file-editor/useFileEditor'
import type { EditLeaseState } from '@/components/file-editor/useEditLease'
import type { PcEditLeaseDto } from '@polo-ai/shared/protocol'
import { UnsupportedFileNotice } from './UnsupportedFileNotice'
import { loadPdfDataViaApi } from '@/lib/electron-file-loaders'
import { LegacyOfficeConvertFace } from './LegacyOfficeConvertFace'
import { ImageUnsupportedFace, OfficeDocumentView, officePreviewKind, useTranscodeGuard } from './OfficeDocumentView'

/** POO-450 (U8): the mount-enriching inputs the callers know better than the
 * viewer — the project identity, the policy/plan-mode policy fields and the
 * workspace for the lease scope + no-session creation.
 * D6 (staging acceptance): the tab recheck's observed lease read (into the
 * lease controller) and the lease state publisher (out, for the tab's
 * 「XX 正在编辑」 banner) ride the same input. */
export interface ProjectFileViewerFileEditorInput {
  project?: { productSpaceId: string; projectId: string; assetId: string }
  projectPolicy?: FileEditorMountOptions['projectPolicy']
  planMode?: boolean
  workspaceId?: string | null
  observedEditLease?: PcEditLeaseDto | null
  onLeaseStateChange?: (state: EditLeaseState) => void
}

export interface ProjectFileViewerProps {
  /** The local copy's absolute path. */
  path: string
  /** The header/overlay close mapping — the TAB passes closeTab (P2 review: the tab id and session are both in hand), the overlay its own onClose. */
  onClose: () => void
  /** The area's conversation — office document links open as its area tabs (U4 修复批 P1-8). */
  sessionId?: string
  /** The caller's size snapshot for the office entry's pre-read xlsx cap —
   * the TAB passes its mirror `sizeBytes` (U4b 随批改进 1: without it a
   * project xlsx over the library's 25 MiB attempted the render first), the
   * OVERLAY the download grant's. */
  sizeBytes?: number | null
  /**
   * POO-449 U6b: the hosting tab's id — feeds the ⌘F nudge channel of the
   * pptx viewer (absent on the no-session overlay, which has no tab).
   */
  tabId?: string
  /** POO-450 (U8): the 指着说 mount inputs — absent = the host still mounts
   * (with the identity it can derive) and the capability matrix decides. */
  fileEditor?: ProjectFileViewerFileEditorInput
  /**
   * POO-449 review P1-2 ②-2 (UEV-15): the sidebar host's embedded header
   * mode — the OFFICE branch threads it to OfficeDocumentView. The no-session
   * overlay host omits it.
   */
  embedded?: boolean
}

export function ProjectFileViewer({ path, onClose, sessionId, sizeBytes, tabId, fileEditor, embedded }: ProjectFileViewerProps) {
  const { t } = useTranslation()
  const isDark = useOptionalTheme()?.isDark ?? false
  const [state, setState] = useState<FilePreviewState | null>(null)
  const [unpreviewable, setUnpreviewable] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)
  const [sourceMode, setSourceMode] = useState(false)
  const requestRef = useRef(0)
  // POO-304 (D9): the shared transcode guard — a HEIC/HEIF/TIFF the device
  // cannot decode flips this and the unsupported face replaces the viewer
  // (the local file slot runs the SAME hook — U4 修复批 P1-8).
  const { imageUnsupported, reset: resetImageUnsupported, loadDataUrl: guardedLoadDataUrl } = useTranscodeGuard()

  const isHtml = /\.html?$/i.test(path)
  // POO-304 (U4 修复批 P1-8): the OFFICE formats go through the SHARED viewer
  // entry — before this dispatch a project docx/xlsx/pptx showed 「此文件无法
  // 预览」 while the U3 menu offered 「预览」 (menu said yes, tab said no).
  const officeKind = officePreviewKind(path)

  useEffect(() => {
    const request = ++requestRef.current
    setUnpreviewable(false)
    setSourceMode(false)
    resetImageUnsupported()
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
  }, [path, isHtml, reloadToken, t, resetImageUnsupported])

  // FP-09: the header badge carries the NAME only — never the cache path.
  const headerBadgeTitle = path.replaceAll('\\', '/').split('/').pop() ?? path

  // POO-449 (编排者改动): the viewer-state bucket moved UP from FilePreviewPane
  // — this viewer names it per BOUND FILE (`project-file:<绑定键 path>`; the
  // bound local copy path is stable per asset, so the tab and the no-session
  // overlay share one bucket). FilePreviewPane no longer carries its own
  // provider. The wrap covers the office viewer AND the FilePreviewPane
  // family alike.
  const viewerStateKey = `project-file:${path}`

  // POO-450 (U8): the 指着说 mount options — the bound copy's identity plus
  // whatever the caller enriched (policy fields / plan mode / workspace).
  // D6: the recheck's observed lease read feeds the lease controller, the
  // controller's state publishes back for the tab banner.
  const fileEditorOptions: FileEditorMountOptions = {
    realPath: path,
    fileName: path.replaceAll('\\', '/').split('/').pop() ?? path,
    format: officeKind ?? localPreviewFormat(path),
    ...(fileEditor?.project ? { project: fileEditor.project } : {}),
    ...(fileEditor?.projectPolicy ? { projectPolicy: fileEditor.projectPolicy } : {}),
    ...(fileEditor?.planMode ? { planMode: true } : {}),
    ...(tabId ? { tabId } : {}),
    ...(fileEditor?.observedEditLease !== undefined ? { observedEditLease: fileEditor.observedEditLease } : {}),
    ...(fileEditor?.onLeaseStateChange ? { onLeaseStateChange: fileEditor.onLeaseStateChange } : {}),
  }

  // The OFFICE dispatch — docx/xlsx/pptx render through the shared entry with
  // the full fallback chain (the 100 MB render gate lives with the tab/overlay
  // callers; this viewer never mounts over it). The caller's size snapshot is
  // forwarded so the entry can judge the xlsx LIBRARY cap pre-read.
  // POO-450 (U8): the FileEditorMount wraps BOTH viewer branches — the
  // adapters inside the office/text viewers are opt-in (no capability ⇒ zero
  // DOM, UEE-33).
  if (officeKind) {
    return (
      <FileEditorMount options={fileEditorOptions} sessionId={sessionId} workspaceId={fileEditor?.workspaceId}>
        <ViewerStateKeyProvider stateKey={viewerStateKey}>
          <OfficeDocumentView path={path} kind={officeKind} sizeBytes={sizeBytes} sessionId={sessionId} tabId={tabId} embedded={embedded} onClose={onClose} />
        </ViewerStateKeyProvider>
      </FileEditorMount>
    )
  }
  if (unpreviewable) {
    // POO-449 (U10): a LEGACY Office copy (.doc/.xls/.ppt) gets the
    // 「转成新格式后打开」 face — the local copy is ALREADY on disk here (the
    // viewer only mounts over bound paths), so the conversion converts the
    // copy; the OS exits keep it reachable either way. The product opens as
    // a new area tab and this viewer's close runs after it.
    if (legacyOfficeKind(path)) {
      return (
        <LegacyOfficeConvertFace
          path={path}
          sessionId={sessionId}
          testIdPrefix="project-file-viewer-legacy"
          onOpenProduct={(newPath) => {
            if (!sessionId) return
            void window.electronAPI?.browserArea?.openFile?.({ sessionId, path: newPath })?.catch((error: unknown) => {
              console.error('Legacy product open rejected:', error)
            })
            onClose()
          }}
        />
      )
    }
    // POO-368 rule 10 (D): the unified 「无法预览」 face — same title/body and
    // primary exit as every other face. The copy is ALREADY on disk here (the
    // viewer only mounts over bound paths), so there is no download action to
    // name — the reveal exit keeps the file reachable.
    return (
      <UnsupportedFileNotice
        path={path}
        testId="project-file-viewer-unpreviewable"
        testIdPrefix="project-file-viewer"
      />
    )
  }
  if (imageUnsupported) {
    return <ImageUnsupportedFace path={path} testIdPrefix="project-file-viewer" />
  }
  if (!state) return null
  if (state.type === 'html') {
    // The hardened sandbox — the SAME protection the preview overlay has
    // always had (拍板点 1): scripts-only sandbox + non-relaxable CSP meta +
    // the navigation guard script, never a `polo-file:` page tab.
    //
    // POO-394 (FB-XZGU-CYQ2): the frame mounts only once the content has
    // arrived. Mounting with EMPTY content and swapping srcdoc a few
    // milliseconds later cancels the frame's own first about:srcdoc load —
    // that sub-frame ERR_ABORTED tripped the main window's did-fail-load
    // fallback into reloading the whole app. While the read is in flight a
    // same-sized spinner placeholder holds the slot (no text, no new i18n
    // keys). A read FAILURE still mounts the frame (empty hardened document,
    // the pre-fix face).
    const htmlReady = state.content !== null
    return (
      <div className="relative flex h-full min-h-0 w-full flex-col" data-testid="project-file-viewer-html">
        {htmlReady ? (
          <iframe
            title={path}
            sandbox="allow-scripts"
            srcDoc={hardenProjectPreviewHtml(state.content ?? '')}
            className="h-full w-full border-0 bg-white"
            style={{ visibility: sourceMode ? 'hidden' : undefined }}
            data-testid="project-file-viewer-html-frame"
          />
        ) : (
          <div
            className="flex h-full w-full items-center justify-center"
            data-testid="project-file-viewer-html-loading"
          >
            <Loader2 className="size-5 animate-spin motion-reduce:animate-none text-muted-foreground" aria-hidden="true" />
          </div>
        )}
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
    <FileEditorMount options={fileEditorOptions} sessionId={sessionId} workspaceId={fileEditor?.workspaceId}>
      <ViewerStateKeyProvider stateKey={viewerStateKey}>
        <FilePreviewPane
          key={path}
          state={state}
          onClose={onClose}
          onRetry={() => setReloadToken((token) => token + 1)}
          loadDataUrl={guardedLoadDataUrl}
          loadPdfData={loadPdfDataViaApi}
          isDark={isDark}
          headerBadgeTitle={headerBadgeTitle}
        />
      </ViewerStateKeyProvider>
    </FileEditorMount>
  )
}
