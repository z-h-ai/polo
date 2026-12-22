/**
 * LazyPdfPagedViewer (POO-449 U5) — lazy boundary for the paged PDF viewer,
 * mirroring the overlay barrel's LazyPDFPreviewOverlay (POO-414 R5): the
 * `react-pdf` / `pdfjs-dist` chunk stays out of the first-screen static
 * closure — anything importing the `@polo-ai/ui` barrel pays for the PDF
 * machinery only when a paged viewer actually mounts. While the chunk
 * loads, the placeholder keeps the viewer's pane frame with a spinner.
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import { LazyBoundary, loadChunkWithFreshUrl, pickChunkExport } from '../lazy/LazyBoundary'
import type { PdfPagedViewerProps } from './PdfPagedViewer'

export type { PdfPagedViewerProps } from './PdfPagedViewer'

/** Factory, not a shared instance: LazyBoundary re-runs it to build a fresh lazy on retry. */
const createLazyPdfPagedViewer = () =>
  React.lazy(() =>
    loadChunkWithFreshUrl(() => import('./PdfPagedViewer'))().then((module) => ({
      default: pickChunkExport(module, 'PdfPagedViewer') as typeof import('./PdfPagedViewer')['PdfPagedViewer'],
    })),
  )

/**
 * Same-frame placeholder: the pane root keeps the viewer's testid and
 * layout while the chunk loads.
 */
function PdfPagedViewerLoadingPlaceholder() {
  const { t } = useTranslation()
  return (
    <div
      data-testid="pdf-viewer"
      className="flex h-full min-h-0 w-full flex-col bg-background"
    >
      <div className="flex h-full w-full flex-col items-center justify-center gap-2">
        <Loader2 className="size-5 animate-spin motion-reduce:animate-none text-muted-foreground" aria-hidden="true" />
        <span className="select-none text-muted-foreground text-sm">{t('common.loading')}</span>
      </div>
    </div>
  )
}

export function LazyPdfPagedViewer(props: PdfPagedViewerProps) {
  return (
    <LazyBoundary
      placeholder={<PdfPagedViewerLoadingPlaceholder />}
      createLazyComponent={createLazyPdfPagedViewer}
    >
      {(PdfPagedViewer) => <PdfPagedViewer {...props} />}
    </LazyBoundary>
  )
}
