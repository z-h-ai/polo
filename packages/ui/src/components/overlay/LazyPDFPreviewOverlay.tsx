/**
 * LazyPDFPreviewOverlay (POO-414 R5) — lazy boundary for the PDF overlay.
 * `react-pdf` / `pdfjs-dist` leave the first-screen static closure: overlay
 * hosts (FilePreviewPane) import this same-name wrapper and pay for the pdf
 * chunk only when a preview actually opens. While the chunk loads, the
 * placeholder is the SAME PreviewOverlay frame the real overlay renders (same
 * badge, same size), with a spinner body — rule 02. Failures stay scoped to
 * the overlay with retry (PERFR-04).
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { FileText, Loader2 } from 'lucide-react'
import { LazyBoundary, loadChunkWithFreshUrl, pickChunkExport } from '../lazy/LazyBoundary'
import { PreviewOverlay } from './PreviewOverlay'
import type { PDFPreviewOverlayProps } from './PDFPreviewOverlay'

/** Factory, not a shared instance: LazyBoundary re-runs it to build a fresh lazy on retry. */
const createLazyPDFPreviewOverlay = () =>
  React.lazy(() =>
    loadChunkWithFreshUrl(() => import('./PDFPreviewOverlay'))().then((module) => ({
      default: pickChunkExport(module, 'PDFPreviewOverlay') as typeof import('./PDFPreviewOverlay')['PDFPreviewOverlay'],
    })),
  )

export type { PDFPreviewOverlayProps } from './PDFPreviewOverlay'

/**
 * Same-frame placeholder. Non-open overlays render nothing at all — no chunk
 * load, no placeholder.
 */
function PdfOverlayLoadingPlaceholder(props: PDFPreviewOverlayProps) {
  const { t } = useTranslation()
  if (!props.isOpen) return null
  return (
    <PreviewOverlay
      embedded={props.embedded}
      isOpen={props.isOpen}
      onClose={props.onClose}
      theme={props.theme}
      typeBadge={{ icon: FileText, label: 'PDF', variant: 'orange' }}
      filePath={props.filePath}
      badgeTitle={props.badgeTitle}
    >
      <div
        className="flex h-full w-full flex-col items-center justify-center gap-2"
        data-testid="pdf-overlay-loading"
      >
        <Loader2 className="size-5 animate-spin motion-reduce:animate-none text-muted-foreground" aria-hidden="true" />
        <span className="text-muted-foreground text-sm select-none">{t('common.loading')}</span>
      </div>
    </PreviewOverlay>
  )
}

export function LazyPDFPreviewOverlay(props: PDFPreviewOverlayProps) {
  return (
    <LazyBoundary
      placeholder={<PdfOverlayLoadingPlaceholder {...props} />}
      createLazyComponent={createLazyPDFPreviewOverlay}
    >
      {(PDFPreviewOverlay) => <PDFPreviewOverlay {...props} />}
    </LazyBoundary>
  )
}
