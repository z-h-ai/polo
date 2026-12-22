import * as React from 'react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Code } from 'lucide-react'
import { CodeBlock, FullscreenOverlayBaseHeader } from '@polo-ai/ui'
import { useRegisterModal } from '@/context/ModalContext'
import type { FilePreviewState } from '@/hooks/useLinkInterceptor'
import { hardenProjectPreviewHtml } from '@/lib/harden-project-preview-html'
import { ProjectFileViewer } from '@/components/browser/ProjectFileViewer'
import { FileOsActionButtons } from '@/components/browser/FileOsActionButtons'

/**
 * The project file preview overlay — now the GENERIC no-session host
 * (POO-196 consensus S-10 + X20; POO-304 D10 widened it):
 *
 * - `path` (the D10 download-first flow): the local copy renders through the
 *   SAME viewer the file tab uses (`ProjectFileViewer` — FilePreviewPane
 *   family + the hardened-sandbox HTML branch), so the overlay and the tab
 *   are one experience. 清理批 (rule 15): with `tooLarge` (the caller judged
 *   the download grant against the 100 MB render gate) the viewer never
 *   mounts — the tab's 「文件过大，无法预览」 face shows instead, with the
 *   two OS actions on the local copy.
 * - `state` (the LEGACY cloud fallback, HTML only): the short-lived preview
 *   grant's text renders through the hardened sandbox as before. This cloud
 *   path remains ONLY on the no-session overlay route (the session route
 *   opens the reference tab instead) — kept alive for the offline-download
 *   degradation there.
 *
 * Isolation contract (adjudication D3.1.7): a shared project file is
 * UNTRUSTED content — HTML renders from `srcDoc` into a frame whose sandbox
 * keeps only `allow-scripts`, with a non-relaxable CSP `<meta>` and a
 * bootstrap guard script injected ahead of it
 * (`lib/harden-project-preview-html.ts`, shared with the tab).
 *
 * Chrome (consensus X20): Esc closes (via useRegisterModal + a keydown
 * listener), focus moves into the overlay on open and returns to the trigger
 * on close, and the overlay floats on the z-modal token instead of a raw
 * z-40 absolute layer.
 */

export interface ProjectAssetPreviewOverlayProps {
  /** The local copy's absolute path (the D10 download-first flow). */
  path?: string
  /** The legacy cloud HTML fallback's preview state (HTML only). */
  state?: FilePreviewState
  /** 清理批 (rule 15): true when the download grant reported over the
   * 100 MB render gate — the too-large face replaces the viewer (the copy
   * IS on disk; the OS actions below still work). */
  tooLarge?: boolean
  /** U4b 随批改进 1: the download grant's size snapshot — forwarded so the
   * shared office viewer can judge the xlsx library cap BEFORE reading. */
  sizeBytes?: number | null
  /** POO-450 (U8): the asset's identity — the 指着说 mount binds it (the
   * no-session overlay sends into a NEW visible session on first send). */
  project?: { productSpaceId: string; projectId: string; assetId: string }
  /** POO-450 (U8): the project policy/asset lifecycle verdicts (U12's reads)
   * and the workspace — the lease scope + session creation input. */
  fileEditorPolicy?: {
    projectPolicy?: { fileEditPolicy?: 'everyone' | 'managers'; myRole?: 'owner' | 'manager' | 'member'; assetStatus?: string; trashedAt?: string | null }
    workspaceId?: string | null
  }
  isDark: boolean
  onClose: () => void
}

export function ProjectAssetPreviewOverlay({ path, state, tooLarge, sizeBytes, project, fileEditorPolicy, isDark, onClose }: ProjectAssetPreviewOverlayProps) {
  const { t } = useTranslation()
  const [source, setSource] = useState(false)
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  const restoreRef = React.useRef<HTMLElement | null>(null)
  const theme = isDark ? 'dark' : 'light'
  // The legacy branch is only ever fed the surface's own html preview state;
  // the union narrows here so the other preview kinds cannot reach srcDoc.
  const html = !path && state?.type === 'html' ? state : null
  const text = html?.content ?? null

  // Esc + layered close (consensus X20), same contract as ConfirmDialog.
  useRegisterModal(true, onClose)

  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // POO-450 (U8): Esc inside the file editor's mini input belongs to
        // the CARD (关闭并清选区) — the overlay stays up.
        if (event.target instanceof HTMLElement && event.target.closest('[data-file-editor-mini-input]')) return
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('keydown', handleKeyDown, true)
    return () => document.removeEventListener('keydown', handleKeyDown, true)
  }, [onClose])

  // Focus enters the overlay on open and returns to the trigger on close.
  React.useEffect(() => {
    restoreRef.current = document.activeElement as HTMLElement | null
    containerRef.current?.focus()
    return () => {
      restoreRef.current?.focus?.()
    }
  }, [])

  return (
    <div
      ref={containerRef}
      // Fixed to the pane's viewport with the z-modal token (consensus X20):
      // the previous `absolute inset-0 z-40` resolved against whatever ancestor
      // happened to be positioned and stacked below real modals.
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={t('projectContext.preview.ariaLabel')}
      className="fixed inset-0 z-modal flex min-h-0 flex-col bg-background outline-none"
      data-testid="pc-preview-overlay"
    >
      {/* P2 review (双头部): the download-first path renders NO overlay chrome —
          the shared `ProjectFileViewer` owns the ONE header (name badge +
          close). The legacy CLOUD html branch keeps the overlay header (it
          has no viewer of its own). */}
      {html && (
        <FullscreenOverlayBaseHeader
          onClose={onClose}
          filePath={state?.filePath ?? ''}
          headerActions={(
            <button
              type="button"
              title={t('browserPane.sidebar.viewSource')}
              aria-pressed={source}
              onClick={() => setSource(!source)}
              className="rounded p-1 hover:bg-muted"
              data-testid="pc-preview-source-toggle"
            >
              <Code className="h-3.5 w-3.5" />
            </button>
          )}
        />
      )}
      {path && tooLarge ? (
        // 清理批 (rule 15): over the 100 MB render gate the viewer never
        // mounts — the same face the project file tab shows (the copy IS on
        // disk; only the in-app render stops), with the two OS actions
        // (P3 review: the ONE shared implementation).
        <div
          role="status"
          data-testid="pc-preview-too-large"
          className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
        >
          <p className="text-[13px] text-muted-foreground">{t('browserArea.file.tooLarge')}</p>
          <FileOsActionButtons path={path} testIdPrefix="pc-preview-too-large" />
        </div>
      ) : path ? (
        <div className="min-h-0 flex-1">
          {/* U4b 复查 (阻塞 1): keyed on the path — the shared viewer chain
              holds mount-time state, so a same-instance path switch must
              remount it (same discipline as the project file tab).
              POO-450 (U8): the 指着说 mount inputs ride along — the viewer's
              FileEditorMount creates a visible session on the first send
              (no conversation is bound on this overlay). */}
          <ProjectFileViewer
            key={path}
            path={path}
            sizeBytes={sizeBytes}
            onClose={onClose}
            fileEditor={{
              ...(project ? { project } : {}),
              ...(fileEditorPolicy?.projectPolicy ? { projectPolicy: fileEditorPolicy.projectPolicy } : {}),
              workspaceId: fileEditorPolicy?.workspaceId,
            }}
          />
        </div>
      ) : text === null ? (
        <div role="status" className="p-4 text-xs text-muted-foreground">{t('common.loading')}</div>
      ) : (
        <div className="relative min-h-0 flex-1">
          <iframe
            title={state!.filePath}
            // Sandboxing keeps scripts only: no same-origin access, no popups,
            // no top navigation, no forms (consensus S-10).
            sandbox="allow-scripts"
            srcDoc={hardenProjectPreviewHtml(text)}
            className="h-full w-full border-0 bg-white"
            style={{ visibility: source ? 'hidden' : undefined }}
            data-testid="pc-preview-frame"
          />
          {source && (
            <div className="absolute inset-0 overflow-auto p-3" data-testid="pc-preview-source">
              <CodeBlock code={text} language="html" forcedTheme={theme} />
            </div>
          )}
        </div>
      )}
    </div>
  )
}
