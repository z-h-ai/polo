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
import { Code } from 'lucide-react'
import { toast } from 'sonner'
import { CodeBlock, classifyFile, isPreviewableFileName, legacyOfficeKind, usePlatform, ViewerStateKeyProvider } from '@polo-ai/ui'
import { FilePreviewPane } from '@/components/app-shell/FilePreviewPane'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import { useOptionalTheme } from '@/context/ThemeContext'
import { fileTabHistoryPanelAtomFamily, fileTabSourceModeAtomFamily } from '@/atoms/file-tab'
import { PROJECT_FILE_PREVIEW_MAX_BYTES } from '@/hooks/use-project-file-source'
import { cn } from '@/lib/utils'
import { buildInitialTextState, type FilePreviewState } from '@/hooks/useLinkInterceptor'
import type { BrowserEmbedBounds } from '../../../shared/types'
import type { BrowserAreaTabInfo } from '../../../shared/types'
import { fileTabPathFromUrl, isFileTabUnboundReference } from './file-tab-menu-items'
import { FileOsActionButtons } from './FileOsActionButtons'
import { UnsupportedFileNotice } from './UnsupportedFileNotice'
import { LegacyOfficeConvertFace } from './LegacyOfficeConvertFace'
import { ImageUnsupportedFace, OfficeDocumentView, officePreviewKind, useTranscodeGuard } from './OfficeDocumentView'
import { MissingFileFace, RecoveredNotice, ReferencePendingFace, SourceOnlyFace } from './FileTabStatusFaces'
import { ProjectFileTabContent } from './ProjectFileTabContent'
import { FactEntryTabContent } from './FactEntryTabContent'
import { HistoryVersionsPanel } from '../file-editor/HistoryVersionsPanel'
import { FileEditorMount, localPreviewFormat } from '../file-editor/FileEditorMount'

export type FileTabContentHost = 'sidebar' | 'popout'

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

/**
 * POO-449 review (user-reported flicker): an INLINE loader arrow gives the
 * viewer a NEW function identity on every parent render; the PDF viewer's
 * load effect lists it as a dependency, so every re-render (version-notice
 * state, tab-strip updates, typing in the tab header) cleared the bytes and
 * re-read them — the PDF visibly flashed/reloaded. `window.electronAPI` is
 * read at CALL time, so a module-level arrow is safe and its identity never
 * changes.
 */
const loadPdfDataViaApi = (loadPath: string) => window.electronAPI.readFileBinary(loadPath)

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
  // POO-368 rule 10 (Q8 子状态②, ahead of that dispatch): a PROJECT file the
  // POO-304 type table cannot preview opens the unified explanation page
  // DIRECTLY — downloading the copy first only to say 「无法预览」 would be
  // the exact 「点了没反应」 shape rule 10 kills. The page's exits are real:
  // open-external rides the bound path, 「下载到本机」 rides the same
  // pcFetchProjectFile fetch the row menu uses.
  const fileState = tab.file?.state
  const unpreviewableProjectFile = fileState === 'project' && !isPreviewableFileName(tab.title)
  // POO-450 (U11): the ⋯ menu's 「历史版本」 item flips this per-tab atom; the
  // panel overlays INSIDE the file area DOM (never a body portal) and the
  // rendered-document slot withdraws its native embed while it is up.
  const historyOpen = useAtomValue(fileTabHistoryPanelAtomFamily(tab.id))
  const setHistoryOpen = useSetAtom(fileTabHistoryPanelAtomFamily(tab.id))
  // POO-449 (U10): a not-previewable PROJECT file whose name is a LEGACY
  // Office format gets the conversion choreography (fetch the local copy
  // first, then convert) instead of the plain explanation page.
  const legacyProjectFile = unpreviewableProjectFile && !!legacyOfficeKind(tab.title)
  return (
    <div
      data-testid="browser-area-content-file"
      data-host={host}
      data-file-tab-id={tab.id}
      // POO-321 (OFFSZ-02): `min-h-0` on BOTH flex levels — a flex child
      // defaults to min-height:auto, so the office viewer's `h-full` chain
      // used to stretch this root (and the viewer wrapper below) to the
      // DOCUMENT's content height — the baseline receipts show ALL THREE
      // office kinds were stretched, not just pptx (docx scroll container
      // 2524px, xlsx 9674px, pptx 1449px vs 682px of visible height), and
      // this clamp is what fixed all of them. Below the window edge nothing
      // was reachable (no overflow anywhere to scroll); with it,
      // `office-preview-scroll` (OfficePreview's `min-h-0 flex-1
      // overflow-auto`) stays pinned to the pane height and docx / xlsx /
      // pptx alike scroll INSIDE it.
      className="relative flex min-h-0 flex-1 flex-col bg-background"
    >
      <div className="min-h-0 flex-1 overflow-hidden" data-testid="browser-area-file-viewer">
        {legacyProjectFile
          ? <ProjectLegacyOfficeFace tab={tab} sessionId={sessionId} workspaceId={workspaceId} />
          : unpreviewableProjectFile
            ? <UnsupportedProjectPreviewFace tab={tab} sessionId={sessionId} workspaceId={workspaceId} />
            : fileState === 'missing'
            ? <MissingFileFace tab={tab} sessionId={sessionId} />
            : fileState === 'source-only'
              ? <SourceOnlyFace tab={tab} />
                : fileState === 'project'
                ? <ProjectFileTabContent tab={tab} sessionId={sessionId} workspaceId={workspaceId} embedded={host === 'sidebar'} />
                : fileState === 'entry'
                  ? <FactEntryTabContent tab={tab} workspaceId={workspaceId} />
                  : isFileTabUnboundReference(tab.url)
                    ? <ReferencePendingFace tab={tab} />
                    : tab.url.startsWith('polo-file://')
                      ? <FileDocSlot tab={tab} />
                      : <FileViewerWithStatusSlot tab={tab} sessionId={sessionId} workspaceId={workspaceId} embedded={host === 'sidebar'} />}
      </div>
      {historyOpen && (
        <HistoryVersionsPanel tab={tab} onClose={() => setHistoryOpen(false)} />
      )}
    </div>
  )
}

/**
 * POO-368 rule 10: the not-previewable PROJECT file's explanation page — the
 * unified face (UnsupportedFileNotice) with the project tab's REAL exits.
 * 「用默认应用打开」 rides the production pcFetchProjectFile fetch and opens
 * the fetched ABSOLUTE path (FIX3 复查 P1-1: the tab's `polo-ref://` marker
 * was being handed to openFileExternal as a path — validateFilePath rejected
 * it, so the primary button failed EVERY time; an oversized grant answers
 * `needsConfirm` and the shared large-file dialog confirms before the
 * retry); 「下载到本机」 is the same RPC with the explicit click as the
 * size confirmation (D5), answered by the fetched-to-local toast.
 */
function UnsupportedProjectPreviewFace({ tab, sessionId, workspaceId }: {
  tab: BrowserAreaTabInfo
  sessionId?: string
  workspaceId?: string | null
}) {
  const { t } = useTranslation()
  const platform = usePlatform()
  const { requestConfirm, confirmElement } = useConfirmDialog()
  const file = tab.file?.state === 'project' ? tab.file : null
  const canFetch = !!workspaceId && !!file?.productSpaceId && !!file.projectId
  const fetchToLocal = useCallback(() => {
    if (!workspaceId || !file?.productSpaceId || !file.projectId) return
    void window.electronAPI?.pcFetchProjectFile?.({
      workspaceId,
      productSpaceId: file.productSpaceId,
      projectId: file.projectId,
      ...(sessionId ? { sessionId } : {}),
      assetId: file.assetId,
      // The explicit 「下载到本机」 click IS the size confirmation (the row
      // menu's D5 semantics — no dialog on top of the click).
      largeFileConfirmed: true,
    })?.then((result) => {
      if (!('needsConfirm' in result)) {
        toast.success(t('projectContext.toast.fetchedToLocal', { path: result.path, name: result.name }), {
          action: {
            label: t('projectContext.toast.reveal'),
            onClick: () => void window.electronAPI.showInFolder(result.path),
          },
        })
      }
    }).catch((error: unknown) => {
      // The row menu's shared pc_* copy — no new face for the failure.
      toast.error(t('projectContext.errors.localFileFailed'))
      console.error('Fetch-to-local from the explanation page failed:', error)
    })
  }, [workspaceId, file, sessionId, t])

  // The primary exit: fetch the local copy (honoring the oversized gate),
  // then hand the ABSOLUTE path to the platform bridge — the marker URL
  // itself is never opened.
  const openExternal = useCallback(() => {
    // Destructure first: the closure below needs the narrowed locals (TS
    // does not carry optional-chain narrowing into nested functions).
    const productSpaceId = file?.productSpaceId
    const projectId = file?.projectId
    if (!workspaceId || !productSpaceId || !projectId) return
    const fetch = (largeFileConfirmed: boolean) => window.electronAPI?.pcFetchProjectFile?.({
      workspaceId,
      productSpaceId,
      projectId,
      ...(sessionId ? { sessionId } : {}),
      assetId: file.assetId,
      ...(largeFileConfirmed ? { largeFileConfirmed: true } : {}),
    })
    void (async () => {
      try {
        const first = await fetch(false)
        if (!first) return
        let result = first
        if ('needsConfirm' in result) {
          const confirmed = await requestConfirm({
            testId: 'browser-area-file-open-large-confirm',
            title: t('browserArea.file.largeTitle', { size: Math.ceil(result.sizeBytes / 1_000_000) }),
            description: t('browserArea.file.largeBody'),
            confirmLabel: t('browserArea.file.downloadToLocal'),
            destructive: false,
          })
          if (!confirmed) return
          const retry = await fetch(true)
          if (!retry || 'needsConfirm' in retry) throw new Error('unexpected needsConfirm after confirmation')
          result = retry
        }
        platform.onOpenFileExternal?.(result.path)
      } catch (error: unknown) {
        // The row menu's shared pc_* copy — no new face for the failure.
        toast.error(t('projectContext.errors.localFileFailed'))
        console.error('Open-external from the explanation page failed:', error)
      }
    })()
  }, [workspaceId, file, sessionId, requestConfirm, platform, t])

  return (
    <>
      <UnsupportedFileNotice
        path={tab.url}
        onOpen={canFetch ? openExternal : undefined}
        onDownload={file ? fetchToLocal : undefined}
        testId="browser-area-file-unsupported-preview"
        testIdPrefix="browser-area-file-unsupported"
      />
      {confirmElement}
    </>
  )
}

/**
 * POO-449 (U10): the not-previewable PROJECT file's LEGACY Office variant —
 * the same conversion choreography as the local tab's face, with the source
 * resolved on demand: after the user confirms the ask, the wrapper runs the
 * production pcFetchProjectFile fetch (the >50 MB dialog included — the same
 * choreography UnsupportedProjectPreviewFace's open-external uses) and hands
 * the fetched ABSOLUTE copy to `file:convert-legacy-office`. Until a copy
 * exists there is nothing local to open/reveal, so the OS exits stay hidden
 * (the 「下载到本机」 exit below keeps the file reachable without converting).
 */
function ProjectLegacyOfficeFace({ tab, sessionId, workspaceId }: {
  tab: BrowserAreaTabInfo
  sessionId?: string
  workspaceId?: string | null
}) {
  const { t } = useTranslation()
  const platform = usePlatform()
  const { requestConfirm, confirmElement } = useConfirmDialog()
  const file = tab.file?.state === 'project' ? tab.file : null
  const canFetch = !!workspaceId && !!file?.productSpaceId && !!file.projectId
  const legacyExt = legacyOfficeKind(tab.title)

  // The source resolver the face calls AFTER the confirm — the fetch (with
  // the oversized grant) and the ABSOLUTE local copy it produced.
  const resolveSourcePath = useCallback(async () => {
    const productSpaceId = file?.productSpaceId
    const projectId = file?.projectId
    if (!workspaceId || !productSpaceId || !projectId) throw new Error('project reference incomplete')
    const fetch = (largeFileConfirmed: boolean) => window.electronAPI?.pcFetchProjectFile?.({
      workspaceId,
      productSpaceId,
      projectId,
      ...(sessionId ? { sessionId } : {}),
      assetId: file.assetId,
      ...(largeFileConfirmed ? { largeFileConfirmed: true } : {}),
    })
    const first = await fetch(false)
    if (!first) throw new Error('fetch returned nothing')
    let result = first
    if ('needsConfirm' in result) {
      const confirmed = await requestConfirm({
        testId: 'browser-area-file-open-large-confirm',
        title: t('browserArea.file.largeTitle', { size: Math.ceil(result.sizeBytes / 1_000_000) }),
        description: t('browserArea.file.largeBody'),
        confirmLabel: t('browserArea.file.legacy.convertAction'),
        destructive: false,
      })
      if (!confirmed) throw new Error('large-file confirmation declined')
      const retry = await fetch(true)
      if (!retry || 'needsConfirm' in retry) throw new Error('unexpected needsConfirm after confirmation')
      result = retry
    }
    return result.path
  }, [workspaceId, file, sessionId, requestConfirm, t])

  // The 「下载到本机」 exit is NOT duplicated here: the conversion IS the
  // path for a legacy project file, and the plain explanation page (rule 10)
  // remains one dispatch away for everything else.
  if (!file || !legacyExt) return null
  return (
    <>
      <LegacyOfficeConvertFace
        // Review P2-3: keyed on the path — the tab being retargeted IN PLACE
        // to another file must not inherit the old face's phase (or open the
        // old product on an in-flight conversion landing).
        key={tab.url}
        path={tab.url}
        sourceExt={legacyExt}
        osPath={null}
        resolveSourcePath={canFetch ? resolveSourcePath : undefined}
        sessionId={sessionId}
        closeTabId={tab.id}
        testIdPrefix="browser-area-file-project-legacy"
        // Review P2-2: the rule-10 exits stay reachable on every resting
        // state (no local copy is needed to offer them) — the SAME
        // open-external / fetch-to-local choreography the plain unsupported
        // project face uses.
        projectExits={canFetch ? {
          onOpen: async () => {
            try {
              platform.onOpenFileExternal?.(await resolveSourcePath())
            } catch (error) {
              toast.error(t('projectContext.errors.localFileFailed'))
              console.error('Open-external from the legacy convert face failed:', error)
            }
          },
          onDownload: () => {
            // Destructure first — TS does not carry the optional-chain
            // narrowing into the closure (the plain unsupported face's same
            // comment).
            const productSpaceId = file?.productSpaceId
            const projectId = file?.projectId
            if (!workspaceId || !productSpaceId || !projectId) return
            void window.electronAPI?.pcFetchProjectFile?.({
              workspaceId,
              productSpaceId,
              projectId,
              ...(sessionId ? { sessionId } : {}),
              assetId: file.assetId,
              // The explicit 「下载到本机」 click IS the size confirmation.
              largeFileConfirmed: true,
            })?.then((result) => {
              if (!('needsConfirm' in result)) {
                toast.success(t('projectContext.toast.fetchedToLocal', { path: result.path, name: result.name }), {
                  action: {
                    label: t('projectContext.toast.reveal'),
                    onClick: () => void window.electronAPI.showInFolder(result.path),
                  },
                })
              }
            }).catch((error: unknown) => {
              toast.error(t('projectContext.errors.localFileFailed'))
              console.error('Fetch-to-local from the legacy convert face failed:', error)
            })
          },
        } : undefined}
      />
      {confirmElement}
    </>
  )
}

/**
 * POO-304 (D4): the built-in viewer slot plus the reference status chrome —
 * a `recovered` tab shows the dismissible 「已打开：…」 notice above the
 * regular viewer content (the recovered file itself renders normally).
 * POO-304 (U4, D8): an OFFICE path dispatches to the renderer host instead —
 * the extension check happens BEFORE the generic classification.
 * 收口 (rule 15): the GENERIC local-tab render gate — a mirror `sizeBytes`
 * over 100 MB (the U2 statSync snapshot) goes straight to the 「文件过大」
 * face BEFORE any viewer/office dispatch reads the file; the recovered
 * notice's cleanup logic is untouched (a recovered REAL file is gated the
 * same way, beneath its notice).
 *
 * POO-450 (U8): the viewer rides inside a FileEditorMount — the local tab's
 * 指着说 surface (office selection adapters + mini input, both opt-in: no
 * capability ⇒ zero DOM, UEE-33).
 */
function FileViewerWithStatusSlot({ tab, sessionId, workspaceId, embedded }: { tab: BrowserAreaTabInfo; sessionId?: string; workspaceId?: string | null; embedded?: boolean }) {
  const recovered = tab.file?.state === 'recovered'
  const path = fileTabPathFromUrl(tab.url)
  const oversized = typeof tab.sizeBytes === 'number' && tab.sizeBytes > PROJECT_FILE_PREVIEW_MAX_BYTES
  // POO-304 (U4 修复批 P1-8): the office dispatch hands the SHARED viewer
  // entry (OfficeDocumentView) — the same one the project file viewer uses.
  const kind = oversized ? null : officePreviewKind(path)
  const viewer = oversized
    ? <OversizedFileFace path={path} />
    : kind
      ? <OfficeDocumentView
          // U4b 复查 (阻塞 1): keyed on the PATH — the shared viewer entry
          // holds phase/bytes/text in mount-time state and its read effect
          // returns once past `loading`, so a same-instance path switch (the
          // mirror reusing this slot for another document) would otherwise
          // render docx A's bytes under xlsx B. The key remounts the chain.
          key={path}
          path={path}
          kind={kind}
          sizeBytes={tab.sizeBytes}
          sessionId={sessionId}
          // POO-449 U6b: the tab's ⌘F nudge channel keys on the tab id.
          tabId={tab.id}
          // Review P1-2 (UEV-15): the sidebar host drops the traffic-light
          // spacer (the popout window keeps it).
          embedded={embedded}
          onClose={() => {
            // The viewer header's close maps to closing the TAB (the strip ×
            // does the same); without the area's conversation it cannot act.
            if (!sessionId) return
            void window.electronAPI?.browserArea?.closeTab?.({ sessionId, tabId: tab.id }).catch(() => {})
          }} />
      : <FileViewerSlot tab={tab} sessionId={sessionId} />
  // POO-449 (编排者改动): the viewer-state bucket moved UP from FilePreviewPane
  // — this slot names it per TAB so the same file opened in two different
  // tabs keeps independent page/zoom buckets (`file-tab:<tabId>:<path>`;
  // FilePreviewPane no longer carries its own provider). The wrap covers the
  // office viewer AND the FilePreviewPane family alike.
  const keyedViewer = (
    <ViewerStateKeyProvider stateKey={`file-tab:${tab.id}:${path}`}>
      {viewer}
    </ViewerStateKeyProvider>
  )
  // POO-450 (U8): the editor mount wraps BOTH office and FilePreviewPane
  // viewers; an unpreviewable face (oversized) still mounts the host but the
  // capability matrix answers 「other」 — the cards render nothing.
  const editorFormat = kind ?? localPreviewFormat(path)
  const mountedViewer = (
    <FileEditorMount
      options={{ realPath: path, fileName: path.replaceAll('\\', '/').split('/').pop() ?? path, format: editorFormat }}
      sessionId={sessionId}
      workspaceId={workspaceId}
    >
      {keyedViewer}
    </FileEditorMount>
  )
  if (!recovered) return mountedViewer
  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      <RecoveredNotice path={tab.url} />
      <div className="min-h-0 flex-1">
        {mountedViewer}
      </div>
    </div>
  )
}

/** 收口 (rule 15): the generic too-large face — same copy and OS actions as
 * the office chain's (the bytes are on disk; only the in-app render stops). */
function OversizedFileFace({ path }: { path: string }) {
  const { t } = useTranslation()
  return (
    <div
      role="status"
      data-testid="browser-area-file-too-large"
      className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
    >
      <p className="text-[13px] text-muted-foreground">{t('browserArea.file.tooLarge')}</p>
      <FileOsActionButtons path={path} testIdPrefix="browser-area-file" />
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
  // POO-450 (U11): the history panel overlays this slot too — the native view
  // withdraws while EITHER overlay is up (same POO-198 layering discipline).
  const historyOpen = useAtomValue(fileTabHistoryPanelAtomFamily(tab.id))
  const overlayUp = sourceMode || historyOpen

  // Embed + bounds reporting for THIS tab — same contract and same
  // partial-zero-size park guard as the web slot (decision A: a report with a
  // non-positive side parks the tab in Main; during the pane's open animation
  // the slot legitimately measures width-0/height-full). While the source
  // overlay is up the native view withdraws (unembed) — DOM would lose to it
  // (POO-198 layering) — and the toggle-off re-runs this effect (re-embed).
  // POO-368 U2 (rule 04): right-pane SUSPENSION (members drawer, hidden
  // surface, project overlay) reaches this slot through the pane's
  // `{!suspended && <BrowserAreaContent/>}` unmount — the cleanup's unembed
  // of an area tab PARKS it in Main (nothing destroyed), and the resume
  // remount re-embeds at the same bounds. No separate hide channel needed.
  useEffect(() => {
    const slot = slotRef.current
    const api = window.electronAPI?.browserPane
    if (!api?.embed || !slot) return

    if (overlayUp) {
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
  }, [tab.id, overlayUp])

  return (
    <div className="relative flex h-full min-h-0 w-full flex-col">
      <div
        ref={slotRef}
        data-testid="browser-area-file-doc-slot"
        data-embed-tab-id={tab.id}
        data-native-surface="true"
        className={cn('flex-1 bg-white', overlayUp && 'invisible')}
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
// Built-in viewer (everything else) — the existing preview components.
// (The OFFICE renderer host moved to OfficeDocumentView — the ONE entry the
// local tab and the project file viewer share.)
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
  // The guard is the SHARED hook (U4 修复批 P1-8 — the project viewer uses
  // the same one).
  const { imageUnsupported, reset: resetImageUnsupported, loadDataUrl: guardedLoadDataUrl } = useTranscodeGuard()
  const [reloadToken, setReloadToken] = useState(0)
  const requestRef = useRef(0)

  useEffect(() => {
    const request = ++requestRef.current
    setUnpreviewable(false)
    resetImageUnsupported()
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
  }, [path, reloadToken, t, resetImageUnsupported])

  const closeTab = useCallback(() => {
    // The viewer header's close maps to closing the TAB (the strip × does the
    // same); without the area's conversation the button cannot act.
    if (!sessionId) return
    void window.electronAPI?.browserArea?.closeTab?.({ sessionId, tabId: tab.id }).catch(() => {})
  }, [sessionId, tab.id])

  if (unpreviewable) {
    // POO-449 (U10): a LEGACY Office file (.doc/.xls/.ppt) gets the
    // 「转成新格式后打开」 face — the source is on disk, so the OS exits stay
    // available around the conversion flow.
    if (legacyOfficeKind(path)) {
      return (
        <LegacyOfficeConvertFace
          // Review P2-3: keyed on the path — an in-place retarget of this
          // slot must not inherit the old face's phase or product-open.
          key={path}
          path={path}
          sessionId={sessionId}
          closeTabId={tab.id}
          testIdPrefix="browser-area-file-legacy"
        />
      )
    }
    // POO-368 rule 10 (D): the unified 「无法预览」 face — the legacy single
    // line + OS actions pair is gone; the copy is already local here, so the
    // reveal exit stays the second action (no download channel to name).
    return (
      <UnsupportedFileNotice
        path={path}
        testId="browser-area-file-no-preview"
        testIdPrefix="browser-area-file-no-preview"
      />
    )
  }
  if (imageUnsupported) {
    return <ImageUnsupportedFace path={path} testIdPrefix="browser-area-file" />
  }
  if (!state) return null
  return (
    <FilePreviewPane
      key={path}
      state={state}
      onClose={closeTab}
      onRetry={() => setReloadToken((token) => token + 1)}
      loadDataUrl={guardedLoadDataUrl}
      loadPdfData={loadPdfDataViaApi}
      isDark={isDark}
    />
  )
}
