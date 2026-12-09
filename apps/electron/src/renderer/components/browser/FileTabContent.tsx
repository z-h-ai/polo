/**
 * POO-265 U8b — the file tab's CONTENT (Spec D2 file row / D9 / Plan decision
 * F renderer half). Dispatch on the tab's mirror address (the U8a contract:
 * browser-rendered documents carry `polo-file://local/…`, built-in-viewer
 * tabs the absolute path):
 *
 * - rendered document (html/xhtml/svg/xml): the native embed slot over the
 *   file-tab partition's pageView — the SAME bounds reporting contract as the
 *   web tab slot (`browserPane.embed` / `setEmbedBounds`, ResizeObserver, the
 *   partial-zero-size park guard, decision A) and the same
 *   `data-native-surface` marker for the POO-198 occlusion probe. Main owns
 *   the view; this DOM never loads content itself.
 * - everything else: the built-in viewer — `FilePreviewPane` (the existing
 *   preview overlay components, embedded mode) fed by the same
 *   classification `useLinkInterceptor` uses; files the viewer cannot show
 *   fall back to a minimal open/reveal surface. webui has no file tabs (no
 *   browserArea), so the old overlay stays the only preview surface there
 *   (Spec D14).
 *
 * POO-304 (D4): tabs carrying a `file` sub-state dispatch FIRST —
 * `missing` / `source-only` / unbound `project`-`entry` references render the
 * status faces (`FileTabStatusFaces`); a `recovered` tab shows its notice
 * above the regular viewer; the sub-states come from Main, so the sidebar
 * pane and the popout window mirror identically.
 *
 * The 「⋯」 menu is NOT here (U4a review m12: a file tab has exactly ONE —
 * it lives in the nav row's read-only address). The menu's view-source item
 * flips `fileTabSourceModeAtomFamily` (atoms/file-tab): this slot withdraws
 * the native view (unembed), shows the document source as DOM, and re-embeds
 * on toggle-off. The file tab itself never navigates away from its first
 * document (Plan decision F) — the source view is an overlay, not a
 * navigation.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue, useSetAtom } from 'jotai'
import { Code, ExternalLink, FolderOpen, Loader2 } from 'lucide-react'
import { CodeBlock, classifyFile, OfficePreview, OfficeTextVersion, usePlatform, type OfficePreviewKind } from '@polo-ai/ui'
import { IMAGE_TRANSCODE_UNSUPPORTED } from '@polo-ai/shared/utils/image-transcode'
import { FilePreviewPane } from '@/components/app-shell/FilePreviewPane'
import { useOptionalTheme } from '@/context/ThemeContext'
import { fileTabSourceModeAtomFamily } from '@/atoms/file-tab'
import { PROJECT_FILE_PREVIEW_MAX_BYTES } from '@/hooks/use-project-file-source'
import { createChatLinkOpener } from '@/lib/chat-link-routing'
import { getFileManagerName } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { buildInitialTextState, type FilePreviewState } from '@/hooks/useLinkInterceptor'
import type { BrowserEmbedBounds } from '../../../shared/types'
import type { BrowserAreaTabInfo } from '../../../shared/types'
import { fileTabPathFromUrl, isFileTabUnboundReference } from './file-tab-menu-items'
import { MissingFileFace, RecoveredNotice, ReferencePendingFace, SourceOnlyFace } from './FileTabStatusFaces'
import { ProjectFileTabContent } from './ProjectFileTabContent'
import { FactEntryTabContent } from './FactEntryTabContent'

export type FileTabContentHost = 'sidebar' | 'popout'

/**
 * POO-304 (U4, D8): the OFFICE formats the in-tab renderer handles. The
 * dispatch keys on the EXTENSION and runs BEFORE the generic classification
 * (classifyFile has no office member by design). The legacy .doc/.xls/.ppt do
 * NOT match — they keep the cannot-preview face (rule 12).
 */
const OFFICE_PREVIEW_KINDS: Readonly<Record<string, OfficePreviewKind>> = {
  docx: 'docx',
  xlsx: 'xlsx',
  pptx: 'pptx',
}

function officePreviewKind(url: string): OfficePreviewKind | null {
  const path = fileTabPathFromUrl(url)
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  return OFFICE_PREVIEW_KINDS[ext] ?? null
}

/**
 * react-xlsx's REAL rejection threshold — the library refuses workbooks over
 * 25 MiB (26,214,400 bytes, verified in the office spike), so such tabs skip
 * the render attempt and go straight to the text version (Spec 第四节).
 */
const OFFICE_XLSX_LIBRARY_MAX_BYTES = 26_214_400

export interface FileTabContentProps {
  tab: BrowserAreaTabInfo
  /** Which host renders the content — the sidebar pane or the U6 standalone window. */
  host?: FileTabContentHost
  /**
   * Accepted for backward compatibility but a NO-OP (U4a r1 M3): file tabs are
   * never agent-driven, so they are never grayed — D8 visuals belong on the
   * assistant tab only.
   */
  agentControlActive?: boolean
  /** The conversation the area belongs to — the viewer header's close maps to closing this tab. */
  sessionId?: string
  /**
   * POO-304 (U3): the LOCAL workspace id for the pc* channels the reference
   * tab contents call (`pcFetchProjectFile` / `pcGetEntry`). The sidebar
   * passes the area mirror's id; the popout carrier passes its `?workspaceId=`
   * param — absent (webui) the reference faces read noProject instead of
   * firing a request that could not be scoped.
   */
  workspaceId?: string | null
}

export function FileTabContent({
  tab,
  host = 'sidebar',
  // `agentControlActive` is accepted but intentionally not read — see prop docs.
  sessionId,
  workspaceId,
}: FileTabContentProps) {
  // POO-304 (D4): the file sub-state owns the dispatch FIRST — a
  // missing/recovered/source-only tab carries a plain-path URL that the
  // legacy branches would misread (a missing tab's path must not be "read").
  // POO-304 (U3): the project / entry sub-states render the full content
  // components (the download choreography / the entry read) — the U2 spinner
  // face remains only as the defensive face for a bare `polo-ref://` marker.
  const fileState = tab.file?.state
  return (
    <div
      data-testid="browser-area-content-file"
      data-host={host}
      data-file-tab-id={tab.id}
      className="relative flex flex-1 flex-col bg-background"
    >
      <div className="flex-1 overflow-hidden" data-testid="browser-area-file-viewer">
        {fileState === 'missing'
          ? <MissingFileFace tab={tab} sessionId={sessionId} />
          : fileState === 'source-only'
            ? <SourceOnlyFace tab={tab} />
            : fileState === 'project'
              ? <ProjectFileTabContent tab={tab} sessionId={sessionId} workspaceId={workspaceId} />
              : fileState === 'entry'
                ? <FactEntryTabContent tab={tab} workspaceId={workspaceId} />
                : isFileTabUnboundReference(tab.url)
                  ? <ReferencePendingFace tab={tab} />
                  : tab.url.startsWith('polo-file://')
                    ? <FileDocSlot tab={tab} />
                    : <FileViewerWithStatusSlot tab={tab} sessionId={sessionId} />}
      </div>
    </div>
  )
}

/**
 * POO-304 (D4): the built-in viewer slot plus the reference status chrome —
 * a `recovered` tab shows the dismissible 「已打开：…」 notice above the
 * regular viewer content (the recovered file itself renders normally).
 * POO-304 (U4, D8): an OFFICE path dispatches to the renderer host instead —
 * the extension check happens BEFORE the generic classification.
 */
function FileViewerWithStatusSlot({ tab, sessionId }: { tab: BrowserAreaTabInfo; sessionId?: string }) {
  const recovered = tab.file?.state === 'recovered'
  const viewer = officePreviewKind(tab.url)
    ? <OfficeFileTabView tab={tab} sessionId={sessionId} />
    : <FileViewerSlot tab={tab} sessionId={sessionId} />
  if (!recovered) return viewer
  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      <RecoveredNotice path={tab.url} />
      <div className="min-h-0 flex-1">
        {viewer}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Rendered document (polo-file:) — native embed slot + view-source overlay
// ---------------------------------------------------------------------------

/** Convert a DOMRect into main-window content coordinates (page offset) — the same contract as the web tab slot (BrowserAreaContent). */
function rectToBounds(rect: DOMRect): BrowserEmbedBounds {
  return {
    x: Math.round(rect.x + window.scrollX),
    y: Math.round(rect.y + window.scrollY),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  }
}

function FileDocSlot({ tab }: { tab: BrowserAreaTabInfo }) {
  const { t } = useTranslation()
  const slotRef = useRef<HTMLDivElement | null>(null)
  const sourceMode = useAtomValue(fileTabSourceModeAtomFamily(tab.id))
  const setSourceMode = useSetAtom(fileTabSourceModeAtomFamily(tab.id))

  // Embed + bounds reporting for THIS tab — same contract and same
  // partial-zero-size park guard as the web slot (decision A: a report with a
  // non-positive side parks the tab in Main; during the pane's open animation
  // the slot legitimately measures width-0/height-full). While the source
  // overlay is up the native view withdraws (unembed) — DOM would lose to it
  // (POO-198 layering) — and the toggle-off re-runs this effect (re-embed).
  useEffect(() => {
    const slot = slotRef.current
    const api = window.electronAPI?.browserPane
    if (!api?.embed || !slot) return

    if (sourceMode) {
      void api.unembed?.(tab.id).catch(() => {})
      return
    }

    let lastBounds: string | null = null
    const report = () => {
      const bounds = rectToBounds(slot.getBoundingClientRect())
      const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`
      if (key === lastBounds || bounds.width < 1 || bounds.height < 1) return
      lastBounds = key
      void api.setEmbedBounds?.(tab.id, bounds).catch(() => {})
    }

    let disposed = false
    // First a bounds report, then the embed — embed(id, bounds) attaches at
    // the right rectangle without a visible jump (web-slot order). The embed
    // is UNCONDITIONAL, exactly like the web slot (BrowserAreaContent): during
    // the pane's 0%→N% spring the slot legitimately measures zero, and a
    // zero-size embed still attaches the native view — the ResizeObserver's
    // first measurable report then moves it into place. (setEmbedBounds is
    // what Main ignores for parked tabs and what report() guards below; only
    // measurable reports are ever sent.) A measured-only embed would leave
    // the tab permanently blank until the next tab switch (review B-M1).
    const initial = rectToBounds(slot.getBoundingClientRect())
    lastBounds = `${initial.x},${initial.y},${initial.width},${initial.height}`
    void (async () => {
      try {
        await api.embed!(tab.id, initial)
        if (disposed) return
        report()
      } catch {
        // Main refuses when the tab cannot host (destroyed / webui) — the
        // slot stays a plain div.
      }
    })()

    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(report)
      observer.observe(slot)
    } else {
      window.addEventListener('resize', report)
    }

    return () => {
      disposed = true
      observer?.disconnect()
      window.removeEventListener('resize', report)
      // Hand the slot back when the tab changes, unmounts, or the source
      // overlay takes over.
      void api.unembed?.(tab.id).catch(() => {})
    }
  }, [tab.id, sourceMode])

  return (
    <div className="relative flex h-full min-h-0 w-full flex-col">
      <div
        ref={slotRef}
        data-testid="browser-area-file-doc-slot"
        data-embed-tab-id={tab.id}
        data-native-surface="true"
        className={cn('flex-1 bg-white', sourceMode && 'invisible')}
      >
        {/* the native pageView composites over this div while embedded */}
      </div>
      <DocSourceOverlay tab={tab} active={sourceMode} />
      {sourceMode && (
        <button
          type="button"
          data-testid="browser-area-file-source-toggle"
          aria-label={t('browserPane.sidebar.viewSource')}
          aria-pressed="true"
          onClick={() => setSourceMode(false)}
          className="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-[4px] bg-background/80 text-muted-foreground hover:bg-foreground/[0.05] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <Code className="size-3.5" aria-hidden="true" />
        </button>
      )}
    </div>
  )
}

/** The view-source overlay: DOM over the withdrawn native view — a navigation never happens (Plan decision F). */
function DocSourceOverlay({ tab, active }: { tab: BrowserAreaTabInfo; active: boolean }) {
  const { t } = useTranslation()
  const path = fileTabPathFromUrl(tab.url)
  const [read, setRead] = useState<{ content: string | null; error?: string } | null>(null)

  useEffect(() => {
    if (!active) { setRead(null); return }
    let cancelled = false
    setRead({ content: null })
    window.electronAPI?.readFile?.(path)
      .then((content) => { if (!cancelled) setRead({ content }) })
      .catch((error) => {
        // POO-304 修复批 P2-8: the interface shows the localized generic (the
        // IPC error is un-coded English Node prose — no mappable reason), the
        // ORIGINAL goes to the console for diagnosis.
        console.error('Source view read rejected:', error)
        if (!cancelled) setRead({ content: '', error: t('chat.unknownError') })
      })
    return () => { cancelled = true }
  }, [active, path, t])

  if (!active) return null
  if (!read || read.content === null) {
    return (
      <div role="status" className="p-4 text-xs text-muted-foreground" data-testid="browser-area-file-source-overlay">
        {t('common.loading')}
      </div>
    )
  }
  if (read.error) {
    return (
      <div role="alert" className="p-4 text-xs" data-testid="browser-area-file-source-overlay">
        <p>{read.error}</p>
      </div>
    )
  }
  return (
    <div className="absolute inset-0 overflow-auto bg-background p-3" data-testid="browser-area-file-source-overlay">
      <CodeBlock code={read.content} language="html" />
    </div>
  )
}

/** The overlay's floating toggle mirrors the menu item's state (exit without reopening the menu) — see FileDocSlot. */

// ---------------------------------------------------------------------------
// POO-304 (U4, D8) — the OFFICE renderer host: one component owning the
// fallback chain (rule 11 / Spec 第四节):
//
//   100 MB gate (rule 15, the tab mirror's statSync size)   → 「文件过大」face
//   xlsx over the library's 25 MiB                          → text version
//   bytes load / render / lazy-load failure                 → text version
//   text unavailable (unsupported/timeout/failed)           → cannot-preview
//
// Document links go through the SAME url branch as conversation links
// (`createChatLinkOpener`: browser-area tab for http(s), external for the
// registered schemes) — the office-link-guard inside the renderers has
// already reduced every document link to http/https/mailto.
// ---------------------------------------------------------------------------

function OfficeOsActionButtons({ path, testIdPrefix }: { path: string; testIdPrefix: string }) {
  const { t } = useTranslation()
  const platform = usePlatform()
  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        data-testid={`${testIdPrefix}-open-default-app`}
        onClick={() => platform.onOpenFileExternal?.(path)}
        className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <ExternalLink className="size-3.5" aria-hidden="true" />
        {t('browserArea.file.openWithDefaultApp')}
      </button>
      <button
        type="button"
        data-testid={`${testIdPrefix}-reveal`}
        onClick={() => platform.onRevealInFinder?.(path)}
        className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <FolderOpen className="size-3.5" aria-hidden="true" />
        {t('browserArea.file.revealInFolder', { fileManager: getFileManagerName() })}
      </button>
    </div>
  )
}

function OfficeStatusFace({ message, path, testId }: { message: string; path: string; testId: string }) {
  return (
    <div
      role="status"
      data-testid={testId}
      className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
    >
      <p className="text-[13px] text-muted-foreground">{message}</p>
      <OfficeOsActionButtons path={path} testIdPrefix={testId} />
    </div>
  )
}

function OfficeSpinner({ testId }: { testId: string }) {
  const { t } = useTranslation()
  return (
    <div role="status" aria-busy="true" data-testid={testId} className="flex h-full items-center justify-center">
      <Loader2 className="size-5 animate-spin motion-reduce:animate-none text-muted-foreground" aria-label={t('common.loading')} />
    </div>
  )
}

function OfficeFileTabView({ tab, sessionId }: { tab: BrowserAreaTabInfo; sessionId?: string }) {
  const { t } = useTranslation()
  const platform = usePlatform()
  const isDark = useOptionalTheme()?.isDark ?? false
  const path = fileTabPathFromUrl(tab.url)
  const kind = officePreviewKind(tab.url)!
  const closeTab = useCallback(() => {
    if (!sessionId) return
    void window.electronAPI?.browserArea?.closeTab?.({ sessionId, tabId: tab.id }).catch(() => {})
  }, [sessionId, tab.id])
  // The url branch of the unified open entry — document links already passed
  // the in-renderer guard (http/https/mailto only).
  const openLink = useCallback(
    (url: string) => {
      void createChatLinkOpener({ getSessionId: () => sessionId ?? null, t })(url)
    },
    [sessionId, t],
  )

  const sizeBytes = typeof tab.sizeBytes === 'number' ? tab.sizeBytes : null
  const [phase, setPhase] = useState<'loading' | 'render' | 'text' | 'too-large' | 'cannot-preview'>(() => {
    // Rule 15 first, then the xlsx library cap — both judged BEFORE any read.
    if (sizeBytes !== null && sizeBytes > PROJECT_FILE_PREVIEW_MAX_BYTES) return 'too-large'
    if (kind === 'xlsx' && sizeBytes !== null && sizeBytes > OFFICE_XLSX_LIBRARY_MAX_BYTES) return 'text'
    return 'loading'
  })
  const [bytes, setBytes] = useState<Uint8Array | null>(null)
  const [text, setText] = useState<string | null>(null)

  // Bytes via the SAME read path as PDF (readFileBinary)…
  useEffect(() => {
    if (phase !== 'loading') return
    let cancelled = false
    window.electronAPI?.readFileBinary?.(path)
      .then((data) => {
        if (!cancelled) {
          setBytes(data)
          setPhase('render')
        }
      })
      .catch((error) => {
        console.error('Office tab read rejected:', error)
        if (!cancelled) setPhase('text')
      })
    return () => { cancelled = true }
  }, [path, phase])

  // …then the text version through the bounded extractor (the ONE new channel).
  useEffect(() => {
    if (phase !== 'text' || text !== null) return
    let cancelled = false
    window.electronAPI?.extractDocumentText?.(path)
      .then((result) => {
        if (cancelled) return
        if (result.status === 'ok') setText(result.text)
        else setPhase('cannot-preview')
      })
      .catch((error) => {
        console.error('Document text extraction rejected:', error)
        if (!cancelled) setPhase('cannot-preview')
      })
    return () => { cancelled = true }
  }, [phase, text, path])

  if (phase === 'too-large') {
    return <OfficeStatusFace message={t('browserArea.file.tooLarge')} path={path} testId="browser-area-file-office-too-large" />
  }
  if (phase === 'cannot-preview') {
    return <OfficeStatusFace message={t('browserArea.file.noPreview')} path={path} testId="browser-area-file-office-cannot-preview" />
  }
  if (phase === 'text') {
    return text === null
      ? <OfficeSpinner testId="browser-area-file-office-text-loading" />
      : (
          <OfficeTextVersion
            text={text}
            onOpenExternal={() => platform.onOpenFileExternal?.(path)}
          />
        )
  }
  return bytes === null
    ? <OfficeSpinner testId="browser-area-file-office-loading" />
    : (
        <OfficePreview
          key={path}
          kind={kind}
          bytes={bytes}
          fileName={path.split('/').pop() ?? path}
          isDark={isDark}
          onClose={closeTab}
          onOpenLink={openLink}
          onRenderFailed={() => setPhase('text')}
        />
      )
}

// ---------------------------------------------------------------------------
// Built-in viewer (everything else) — the existing preview components
// ---------------------------------------------------------------------------

function FileViewerSlot({ tab, sessionId }: { tab: BrowserAreaTabInfo; sessionId?: string }) {
  const { t } = useTranslation()
  const platform = usePlatform()
  const isDark = useOptionalTheme()?.isDark ?? false
  // Viewer tabs carry the absolute path in the mirror (U8a contract); the
  // decode is a pass-through for non-polo-file addresses.
  const path = fileTabPathFromUrl(tab.url)
  const [state, setState] = useState<FilePreviewState | null>(null)
  const [unpreviewable, setUnpreviewable] = useState(false)
  // POO-304 (D9): the device could not decode a transcode-only image
  // (HEIC/HEIF/TIFF) — the localized unsupported face replaces the viewer.
  const [imageUnsupported, setImageUnsupported] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)
  const requestRef = useRef(0)

  useEffect(() => {
    const request = ++requestRef.current
    setUnpreviewable(false)
    setImageUnsupported(false)
    const classification = /\.html?$/i.test(path) ? { type: 'html' as const, canPreview: true } : classifyFile(path)
    if (!classification.canPreview || !classification.type) {
      // Main opened a viewer tab for a file the viewer cannot render (an
      // unknown binary) — show the open/reveal fallback instead.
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
    const base = type === 'html' ? { type: 'html' as const, filePath: path, content: null } : buildInitialTextState(type, path)
    setState(base)
    let cancelled = false
    window.electronAPI?.readFile?.(path)
      .then((content) => {
        if (!cancelled && request === requestRef.current) setState((prev) => (prev && prev.filePath === path ? ({ ...prev, content }) : prev))
      })
      .catch((error) => {
        // POO-304 修复批 P2-8: localized generic on the interface, ORIGINAL
        // error in the console (no mappable reason code on the IPC error).
        console.error('File tab read rejected:', error)
        if (!cancelled && request === requestRef.current) {
          setState((prev) => (prev && prev.filePath === path ? ({ ...prev, content: '', error: t('chat.unknownError') }) : prev))
        }
      })
    return () => { cancelled = true }
  }, [path, reloadToken, t])

  const closeTab = useCallback(() => {
    // The viewer header's close maps to closing the TAB (the strip × does the
    // same); without the area's conversation the button cannot act.
    if (!sessionId) return
    void window.electronAPI?.browserArea?.closeTab?.({ sessionId, tabId: tab.id }).catch(() => {})
  }, [sessionId, tab.id])

  // The OS actions ride the platform actions (App wires them to the external
  // open / reveal bridges — the same surface the preview overlays use).
  const openWithDefaultApp = useCallback(() => {
    platform.onOpenFileExternal?.(path)
  }, [path, platform])

  const revealInFolder = useCallback(() => {
    platform.onRevealInFinder?.(path)
  }, [path, platform])

  if (unpreviewable) {
    return (
      <div
        data-testid="browser-area-file-no-preview"
        className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
      >
        <p className="text-[13px] text-muted-foreground">{t('browserArea.file.noPreview')}</p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={openWithDefaultApp}
            className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <ExternalLink className="size-3.5" aria-hidden="true" />
            {t('browserArea.file.openWithDefaultApp')}
          </button>
          <button
            type="button"
            onClick={revealInFolder}
            className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <FolderOpen className="size-3.5" aria-hidden="true" />
            {t('browserArea.file.revealInFolder', { fileManager: getFileManagerName() })}
          </button>
        </div>
      </div>
    )
  }
  if (imageUnsupported) {
    return (
      <div
        data-testid="browser-area-file-image-unsupported"
        className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
      >
        <p className="text-[13px] text-muted-foreground">{t('browserArea.file.imageUnsupported')}</p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={openWithDefaultApp}
            className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <ExternalLink className="size-3.5" aria-hidden="true" />
            {t('browserArea.file.openWithDefaultApp')}
          </button>
          <button
            type="button"
            onClick={revealInFolder}
            className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <FolderOpen className="size-3.5" aria-hidden="true" />
            {t('browserArea.file.revealInFolder', { fileManager: getFileManagerName() })}
          </button>
        </div>
      </div>
    )
  }
  if (!state) return null
  return (
    <FilePreviewPane
      key={path}
      state={state}
      onClose={closeTab}
      onRetry={() => setReloadToken((token) => token + 1)}
      loadDataUrl={async (loadPath) => {
        try {
          return await window.electronAPI.readFileDataUrl(loadPath)
        } catch (error) {
          // The coded D9 answer — the face replaces the viewer; the raw
          // message stays console-side.
          if (error instanceof Error && error.message === IMAGE_TRANSCODE_UNSUPPORTED) {
            setImageUnsupported(true)
          }
          throw error
        }
      }}
      loadPdfData={(loadPath) => window.electronAPI.readFileBinary(loadPath)}
      isDark={isDark}
    />
  )
}
