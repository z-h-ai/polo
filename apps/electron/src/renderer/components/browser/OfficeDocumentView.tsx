/**
 * POO-304 (U4 修复批 P1-8) — the ONE Office viewer entry shared by BOTH file
 * surfaces: the local file tab (FileTabContent's office dispatch) and the
 * project file viewer (the project tab / the no-session overlay — previously
 * project docx/xlsx/pptx hit 「此文件无法预览」 while U3's menu offered
 * 「预览」). Also carries the D9 image-transcode guard (HEIC/HEIF/TIFF the
 * device cannot decode → the localized unsupported face) shared by the local
 * slot and the project viewer's `loadDataUrl`.
 *
 * The fallback chain (rule 11 / Spec 第四节):
 *   xlsx over the library's 25 MiB  → text version (judged BEFORE any read,
 *                                     from the CALLER-SUPPLIED `sizeBytes`
 *                                     snapshot — the local tab's mirror, the
 *                                     project tab's mirror, or the overlay's
 *                                     download grant; U4b 随批改进 1 made all
 *                                     three pass it. No snapshot → no
 *                                     pre-read judgment: the read attempt
 *                                     runs and the library's own 25 MiB
 *                                     rejection still lands in the text
 *                                     version via the render failure)
 *   bytes load / render failure     → text version
 *   text unavailable                → cannot-preview + the two OS actions
 *
 * The GENERIC 100 MB render gate is NOT here (P2-15 dedup): the dispatchers
 * own it — the local tab checks its mirror `sizeBytes` before dispatching,
 * the project tab its own — this view never mounts over a gate.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue } from 'jotai'
import { toast } from 'sonner'
import { Loader2 } from 'lucide-react'
import {
  OfficePreview,
  OfficeTextVersion,
  usePlatform,
  type OfficePreviewKind,
} from '@polo-ai/ui'
import { IMAGE_TRANSCODE_UNSUPPORTED } from '@polo-ai/shared/utils/image-transcode'
import { useOptionalTheme } from '@/context/ThemeContext'
import { viewerFindRequestAtomFamily } from '@/atoms/viewer-find'
import { countActiveChangeRecords } from '@/components/file-editor/ai-change-model'
import { createChatLinkOpener } from '@/lib/chat-link-routing'
import { AiQuietMarker } from '@/components/file-editor/AiQuietMarker'
import { useOptionalFileEditorContext } from '@/components/file-editor/FileEditorContext'
import { FileOsActionButtons } from './FileOsActionButtons'

/**
 * POO-304 (U4, D8): the OFFICE extensions the in-tab renderer handles. The
 * dispatch keys on the EXTENSION. The legacy .doc/.xls/.ppt do NOT match —
 * they keep the cannot-preview face (rule 12).
 */
const OFFICE_PREVIEW_KINDS: Readonly<Record<string, OfficePreviewKind>> = {
  docx: 'docx',
  xlsx: 'xlsx',
  pptx: 'pptx',
}

/** The office kind for a path (slash and backslash separators both work). */
export function officePreviewKind(path: string): OfficePreviewKind | null {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  return OFFICE_PREVIEW_KINDS[ext] ?? null
}

/**
 * react-xlsx's REAL rejection threshold — the library refuses workbooks over
 * 25 MiB (26,214,400 bytes, verified in the office spike), so such tabs skip
 * the render attempt and go straight to the text version (Spec 第四节).
 */
const OFFICE_XLSX_LIBRARY_MAX_BYTES = 26_214_400

/** A status face with the two OS actions (shared implementation). */
function OfficeStatusFace({ message, path, testId }: { message: string; path: string; testId: string }) {
  return (
    <div
      role="status"
      data-testid={testId}
      className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
    >
      <p className="text-[13px] text-muted-foreground">{message}</p>
      <FileOsActionButtons path={path} testIdPrefix={testId} />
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

export interface OfficeDocumentViewProps {
  /** The document's absolute path (slash or backslash separators). */
  path: string
  kind: OfficePreviewKind
  /** The caller's size snapshot (local tab mirror / project tab mirror /
   * overlay download grant) — judges the xlsx library cap pre-read. */
  sizeBytes?: number | null
  /** The conversation links belong to (absent → links open externally). */
  sessionId?: string
  /**
   * POO-449 U6b (UEV-11): the hosting tab's id — the ⌘F nudge channel
   * (`viewerFindRequestAtomFamily`) is keyed per tab; the nonce rides down to
   * the pptx viewer's search panel. Absent (the no-session overlay) → no find
   * receiver.
   */
  tabId?: string
  /**
   * Review P1-2 (UEV-15): the sidebar host has no traffic lights over the
   * content — the viewer header drops the left spacer and protects its right
   * actions at narrow widths. The popout window keeps the default chrome.
   */
  embedded?: boolean
  /** The header close mapping — the tab passes closeTab, the overlay its own. */
  onClose: () => void
}

export function OfficeDocumentView({ path, kind, sizeBytes, sessionId, tabId, embedded, onClose }: OfficeDocumentViewProps) {
  const { t } = useTranslation()
  const platform = usePlatform()
  const isDark = useOptionalTheme()?.isDark ?? false
  // POO-450 (U9): the quiet 「助手改了 N 处」 header marker + the content
  // revision the AI-edit/undo bumps — both ride the optional editor context
  // (absent outside a FileEditorHost; the viewer behaves as before).
  const editor = useOptionalFileEditorContext()
  const contentRevision = editor?.snapshot?.contentRevision ?? 0
  // POO-585 复查 fix (caps answer to the RENDERED controls): the marker
  // element rides only when it will actually render — see FilePreviewPane's
  // matching gate (a permanent element overstated the marker CAP and the
  // ladder hid the page total at widths that keep it full).
  const markerVisible = countActiveChangeRecords(editor?.snapshot?.changeSets ?? []) > 0
  // POO-449 U6b (UEV-11): the tab's ⌘F request counter (U3's family). The
  // '' family atom only exists so the hook is unconditional; without a tab id
  // the nonce never reaches the viewer.
  const findNonceValue = useAtomValue(viewerFindRequestAtomFamily(tabId ?? ''))
  const openLink = useCallback(
    (url: string) => {
      // The url branch of the unified open entry — document links already
      // passed the in-renderer guard (http/https/mailto only). Area failures
      // toast inside the opener; external/legacy failures propagate HERE —
      // surface the SAME localized toast App's outer handler uses instead of
      // an unhandled rejection (U4 修复批 P2-13; details stay console-side).
      createChatLinkOpener({ getSessionId: () => sessionId ?? null, t })(url).catch((error) => {
        console.error('Office document link rejected:', error)
        toast.error(t('toast.failedToOpenLink'), { description: t('link.blocked.generic') })
      })
    },
    [sessionId, t],
  )

  const [phase, setPhase] = useState<'loading' | 'render' | 'text' | 'cannot-preview'>(() => {
    // The xlsx library cap first — judged BEFORE any read.
    if (kind === 'xlsx' && typeof sizeBytes === 'number' && sizeBytes > OFFICE_XLSX_LIBRARY_MAX_BYTES) {
      return 'text'
    }
    return 'loading'
  })
  const [bytes, setBytes] = useState<Uint8Array | null>(null)
  const [text, setText] = useState<string | null>(null)

  // POO-450 (U9): an assistant edit (or an undo) wrote the file OUTSIDE the
  // viewer's own read — re-read the bytes in place so the rendered document
  // and the change marks reflect the new content (POO-449's reloadToken
  // semantics: same file, content refresh, viewer state restored by the
  // providers above). The revision the mount STARTS with is skipped — the
  // initial read below covers it.
  const revisionSeenRef = useRef(contentRevision)
  useEffect(() => {
    if (contentRevision === revisionSeenRef.current) return
    revisionSeenRef.current = contentRevision
    setPhase((current) => (current === 'cannot-preview' ? current : 'loading'))
    setBytes(null)
    setText(null)
  }, [contentRevision])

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
        console.error('Office document read rejected:', error)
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

  if (phase === 'cannot-preview') {
    return (
      <OfficeStatusFace
        message={t('browserArea.file.noPreview')}
        path={path}
        testId="browser-area-file-office-cannot-preview"
      />
    )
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
          // Slash AND backslash separators — a Windows path must not hand the
          // whole path to the library (U4 修复批 P3-16).
          fileName={path.replaceAll('\\', '/').split('/').pop() ?? path}
          isDark={isDark}
          onClose={onClose}
          onOpenLink={openLink}
          onRenderFailed={() => setPhase('text')}
          // POO-449 U6b: the ⌘F nudge rides the tab's family atom — only a
          // real tab id opens the pptx search panel.
          findNonce={tabId ? findNonceValue : undefined}
          // POO-450 (U9): the quiet 「助手改了 N 处」 marker (nothing when the
          // file has no active assistant changes) — passed only when it
          // renders, so the row's marker CAP matches the DOM.
          headerExtra={markerVisible ? <AiQuietMarker /> : undefined}
          // POO-449 review P1-2: the sidebar host drops the traffic-light spacer.
          embedded={embedded}
        />
      )
}

/**
 * POO-304 (D9): the localized face for a transcode-only image the device
 * cannot decode — shared by the local file slot and the project viewer.
 */
export function ImageUnsupportedFace({ path, testIdPrefix }: { path: string; testIdPrefix: string }) {
  const { t } = useTranslation()
  // The face id is the buttons' prefix too — one hook per face, the same
  // convention every other face here follows.
  const faceId = `${testIdPrefix}-image-unsupported`
  return (
    <div
      data-testid={faceId}
      className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
    >
      <p className="text-[13px] text-muted-foreground">{t('browserArea.file.imageUnsupported')}</p>
      <FileOsActionButtons path={path} testIdPrefix={faceId} />
    </div>
  )
}

/**
 * The D9 guard around `readFileDataUrl`: the coded
 * IMAGE_TRANSCODE_UNSUPPORTED answer flips `imageUnsupported` (the caller
 * replaces the viewer with {@link ImageUnsupportedFace}); the raw message
 * stays console-side. The caller resets the flag when its path/reload key
 * changes.
 */
export function useTranscodeGuard(): {
  imageUnsupported: boolean
  reset: () => void
  loadDataUrl: (loadPath: string) => Promise<string>
} {
  const [imageUnsupported, setImageUnsupported] = useState(false)
  const reset = useCallback(() => setImageUnsupported(false), [])
  const loadDataUrl = useCallback(async (loadPath: string) => {
    try {
      return await window.electronAPI.readFileDataUrl(loadPath)
    } catch (error) {
      if (error instanceof Error && error.message === IMAGE_TRANSCODE_UNSUPPORTED) {
        setImageUnsupported(true)
      }
      throw error
    }
  }, [])
  return { imageUnsupported, reset, loadDataUrl }
}
