/**
 * POO-450 (U9, interface F): the quiet header entry — 「助手改了 N 处」 at
 * the file viewer header's right side (N = 未撤销记录总数；0 hides it
 * entirely, so an untouched file adds ZERO header DOM). Clicking opens the
 * review checklist (点开即清单) through the surface controller.
 *
 * Mounted inside BOTH viewer header families (OfficePreview via
 * OfficeDocumentView's headerExtra, FilePreviewPane / PdfPagedViewer
 * directly) — the component itself only needs the FileEditorHost context and
 * renders nothing without one.
 */

import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { useViewerChromeLayout } from '@polo-ai/ui'
import { useOptionalFileEditorContext } from './FileEditorContext'
import { countActiveChangeRecords } from './ai-change-model'

export function AiQuietMarker({ className }: { className?: string }) {
  const { t } = useTranslation()
  const editor = useOptionalFileEditorContext()
  const activeCount = countActiveChangeRecords(editor?.snapshot?.changeSets ?? [])
  // POO-585 (U9, plan §2.3): inside a tabbed host the layout ladder may ask
  // for the compact form — badge + bare count, still clickable. Outside one
  // (layout null) the full form stays.
  const viewerChromeLayout = useViewerChromeLayout()
  const compact = viewerChromeLayout?.markerForm === 'compact'

  const open = useCallback(() => {
    editor?.ai.openReviewPanel()
  }, [editor])

  if (!editor || activeCount === 0) return null
  return (
    <button
      type="button"
      data-file-editor-quiet-marker=""
      data-testid="file-editor-quiet-marker"
      aria-label={t('fileEditor.quiet.label', { count: activeCount })}
      title={t('fileEditor.quiet.label', { count: activeCount })}
      onClick={open}
      className={
        'flex h-7 cursor-pointer items-center gap-1 rounded-[6px] bg-background text-[12px] text-foreground/80 shadow-minimal transition-opacity hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring '
        + (compact ? 'px-1' : 'px-2')
        + (className ? ` ${className}` : '')
      }
    >
      <span
        aria-hidden="true"
        className="flex size-4 items-center justify-center rounded-full bg-foreground text-[9px] font-medium text-background"
      >
        助
      </span>
      <span data-testid="file-editor-quiet-marker-label">
        {compact ? activeCount : t('fileEditor.quiet.label', { count: activeCount })}
      </span>
    </button>
  )
}
