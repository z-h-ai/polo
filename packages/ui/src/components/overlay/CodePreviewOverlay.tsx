/**
 * CodePreviewOverlay - Overlay for code file preview (Read/Write tools)
 *
 * Uses PreviewOverlay for presentation and ShikiCodeViewer for syntax highlighting.
 * File path badge provides "Open" / "Reveal in {file manager}" via PlatformContext.
 *
 * POO-449 U8: the header carries a CopyButton (full content, unified
 * clipboard feedback) in BOTH modes — read/write, embedded and fullscreen.
 * POO-449 U9: the non-embedded (modal/fullscreen) modes additionally carry
 * the merged ZoomControl — CSS `zoom` applies to the wrapper AROUND the
 * ContentFrame; the embedded right-sidebar viewer does NOT zoom.
 *
 * POO-585 (plan §1-⑩): inside a tabbed host (`useViewerChrome()` non-null,
 * embedded) the header is suppressed by PreviewOverlay and the 「全部复制」
 * entry is PUBLISHED into the host's merged 「⋯」 menu instead (same
 * clipboard helper, so the feedback semantics do not change). Outside a
 * host (null) every path is byte-identical to POO-449.
 */

import * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { BookOpen, PenLine } from 'lucide-react'
import { PreviewOverlay } from './PreviewOverlay'
import { ContentFrame } from './ContentFrame'
import { CopyButton } from './CopyButton'
import { ZoomControl } from './ZoomControl'
import { useViewerChromeCapabilities, useViewerChromeMenuActions, type ViewerChromeCapabilities, type ViewerChromeMenuAction } from './viewer-chrome'
import { ShikiCodeViewer } from '../code-viewer/ShikiCodeViewer'
import { copyTextWithFeedback } from '../../lib/clipboard'
import { computeFitShrinkZoom } from '../../lib/zoom-fit'

/** U9 zoom bounds and −/+ step — same shape as OfficePreview's rule. */
const CODE_ZOOM_MIN = 0.25
const CODE_ZOOM_MAX = 4
const CODE_ZOOM_FACTOR = 1.2

/**
 * POO-585 (plan §2.1): the read-only embedded code viewer offers the row
 * nothing but the published menu action — no marker, toggles, page nav,
 * zoom or edit chips — so the host's budget reserves no control width.
 */
const CODE_EMBEDDED_CHROME_CAPS: ViewerChromeCapabilities = {
  marker: false,
  toggleCount: 0,
  toggleLabeled: false,
  pageNav: false,
  zoom: false,
  editChips: false,
  editToggle: false,
}

export interface CodePreviewOverlayProps {
  /** Whether the overlay is visible */
  isOpen: boolean
  /** Callback when the overlay should close */
  onClose: () => void
  /** The code content to display */
  content: string
  /** File path for language detection and display */
  filePath: string
  /** POO-304 (FP-09): name-only header badge that wins over the path badge (no menu, no path). */
  badgeTitle?: string
  /** Language for syntax highlighting (auto-detected if not provided) */
  language?: string
  /** Mode: 'read' or 'write' */
  mode?: 'read' | 'write'
  /** Starting line number (default: 1) */
  startLine?: number
  /** Total lines in original file (for display) */
  totalLines?: number
  /** Number of lines shown */
  numLines?: number
  /** Theme mode */
  theme?: 'light' | 'dark'
  /** Error message if tool failed */
  error?: string
  /** Render inline without dialog (for playground) */
  embedded?: boolean
  /** Original shell command (for Codex reads) - shown above code */
  command?: string
}

export function CodePreviewOverlay({
  isOpen,
  onClose,
  content,
  filePath,
  badgeTitle,
  language,
  mode = 'read',
  startLine = 1,
  totalLines,
  numLines,
  theme = 'light',
  error,
  embedded,
  command,
}: CodePreviewOverlayProps) {
  const { t } = useTranslation()

  // POO-585 (plan §1-⑩): inside a tabbed host the copy button teleports into
  // the merged 「⋯」 menu (the header itself is suppressed by PreviewOverlay);
  // outside a host the hook pair no-ops and the header button stays. Review
  // P2-3: the publishing requires `embedded` — a MODAL overlay mounted inside
  // a tabbed host's provider (embedded=false) must leave the tab's registry
  // (caps + published menu) exactly as the tab's own viewer wrote it.
  const copyAllActions = useMemo<ViewerChromeMenuAction[]>(() => [{
    id: 'copy-all',
    i18nKey: 'common.copyAll',
    icon: 'copy',
    run: () => { void copyTextWithFeedback(content) },
  }], [content])
  useViewerChromeCapabilities(CODE_EMBEDDED_CHROME_CAPS, embedded === true)
  useViewerChromeMenuActions(copyAllActions, embedded === true)

  // POO-449 U9: fullscreen preview zoom. Default 100%; a reopen resets it;
  // fit-width only shrinks an actual overflow (same rule as Office).
  const [zoomScale, setZoomScale] = useState(1)
  const zoomWrapperRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (isOpen) setZoomScale(1)
  }, [isOpen])

  const stepCodeZoom = useCallback((direction: 1 | -1) => {
    setZoomScale((current) => {
      const next = current * (direction > 0 ? CODE_ZOOM_FACTOR : 1 / CODE_ZOOM_FACTOR)
      return Math.min(CODE_ZOOM_MAX, Math.max(CODE_ZOOM_MIN, Math.round(next * 100) / 100))
    })
  }, [])

  const fitCodeWidth = useCallback(() => {
    const next = computeFitShrinkZoom(zoomWrapperRef.current)
    if (next != null) setZoomScale(next)
  }, [])

  const zoomControl = !embedded ? (
    <ZoomControl
      scale={zoomScale}
      fit={null}
      onZoomIn={() => stepCodeZoom(1)}
      onZoomOut={() => stepCodeZoom(-1)}
      onFitWidth={fitCodeWidth}
      onPreset={(percent) => setZoomScale(percent / 100)}
      minScale={CODE_ZOOM_MIN}
      maxScale={CODE_ZOOM_MAX}
    />
  ) : null

  // POO-449 U8: copy rides the unified clipboard helper (visible 「已复制」
  // feedback / failure toast) in every mode this overlay renders in.
  const headerActions = (
    <div className="flex shrink-0 items-center gap-2">
      {zoomControl}
      <CopyButton content={content} testId="code-preview-copy" title={t('common.copyAll')} className="bg-background shadow-minimal" />
    </div>
  )

  // Build subtitle with line info
  const subtitle =
    startLine !== undefined && totalLines !== undefined && numLines !== undefined
      ? t('overlay.lines', { start: startLine, end: startLine + numLines - 1, total: totalLines })
      : undefined

  return (
    <PreviewOverlay
      isOpen={isOpen}
      onClose={onClose}
      theme={theme}
      typeBadge={{
        icon: mode === 'write' ? PenLine : BookOpen,
        label: mode === 'write' ? t('overlay.write') : t('overlay.read'),
        variant: mode === 'write' ? 'amber' : 'blue',
      }}
      filePath={filePath}
      badgeTitle={badgeTitle}
      subtitle={subtitle}
      error={error ? { label: mode === 'write' ? t('overlay.writeFailed') : t('overlay.readFailed'), message: error } : undefined}
      headerActions={headerActions}
      embedded={embedded}
      className="bg-foreground-3"
    >
      {/* U9: CSS zoom wraps everything OUTSIDE the ContentFrame card. */}
      <div ref={zoomWrapperRef} style={{ zoom: zoomScale }} data-testid="overlay-zoom-wrapper">
        {/* Show command if present (Codex reads via shell commands) */}
        {command && (
          <div className="px-6 mb-4">
            <div className="w-full max-w-[850px] mx-auto">
              <div className="bg-background shadow-minimal rounded-lg px-4 py-3 font-mono">
                <div className="text-xs font-semibold text-muted-foreground/70 mb-1">{t('overlay.command')}</div>
                <div className="text-sm text-foreground overflow-x-auto">
                  <span className="text-muted-foreground select-none">$ </span>
                  <span>{command}</span>
                </div>
              </div>
            </div>
          </div>
        )}

        <ContentFrame title={t('overlay.code')} fitContent minWidth={850}>
          <div>
            <ShikiCodeViewer
              code={content}
              filePath={filePath}
              language={language}
              startLine={startLine}
              theme={theme}
            />
          </div>
        </ContentFrame>
      </div>
    </PreviewOverlay>
  )
}
