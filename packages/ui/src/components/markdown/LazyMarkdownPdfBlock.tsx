/**
 * LazyMarkdownPdfBlock (POO-414 R5) — lazy boundary for the inline PDF
 * preview. `react-pdf` / `pdfjs-dist` leave the first-screen static closure:
 * while the chunk loads, this wrapper shows a pulse placeholder in the SAME
 * fixed 400px container the real block renders its first page in (rule 02),
 * then swaps in `MarkdownPdfBlock`. Failures stay scoped to this block with
 * retry (PERFR-04).
 */

import * as React from 'react'
import { LazyBoundary, loadChunkWithFreshUrl, pickChunkExport } from '../lazy/LazyBoundary'
import { cn } from '../../lib/utils'

/** Factory, not a shared instance: LazyBoundary re-runs it to build a fresh lazy on retry. */
const createLazyMarkdownPdfBlock = () =>
  React.lazy(() =>
    loadChunkWithFreshUrl(() => import('./MarkdownPdfBlock'))().then((module) => ({
      default: pickChunkExport(module, 'MarkdownPdfBlock') as typeof import('./MarkdownPdfBlock')['MarkdownPdfBlock'],
    })),
  )

export interface MarkdownPdfBlockProps {
  code: string
  className?: string
}

/** Same-size placeholder: the real block reserves exactly 400px inline. */
function PdfLoadingPlaceholder({ className }: { className?: string }) {
  return (
    <div
      className={cn('relative h-[400px] overflow-hidden rounded-[8px] border bg-muted/30', className)}
      data-testid="pdf-block-loading"
    >
      <div className="absolute inset-3 rounded-[6px] bg-muted/50 animate-pulse" />
    </div>
  )
}

export function LazyMarkdownPdfBlock({ code, className }: MarkdownPdfBlockProps) {
  return (
    <LazyBoundary
      placeholder={<PdfLoadingPlaceholder className={className} />}
      createLazyComponent={createLazyMarkdownPdfBlock}
    >
      {(MarkdownPdfBlock) => <MarkdownPdfBlock code={code} className={className} />}
    </LazyBoundary>
  )
}
