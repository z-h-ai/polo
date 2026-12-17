/**
 * LazyShikiDiffViewer (POO-414 R5) — lazy boundary for the @pierre/diffs
 * FileDiff renderer. Static importers (overlay chrome, app wrappers) keep a
 * same-name component without pulling `@pierre/diffs/react` into the
 * first-screen closure. The pulse placeholder fills the host area; failures
 * stay scoped here with retry (rule 02 / PERFR-04).
 */

import * as React from 'react'
import { LazyBoundary, loadChunkWithFreshUrl, pickChunkExport } from '../lazy/LazyBoundary'
import { cn } from '../../lib/utils'
import type { ShikiDiffViewerProps } from './ShikiDiffViewer'

/** Factory, not a shared instance: LazyBoundary re-runs it to build a fresh lazy on retry. */
const createLazyShikiDiffViewer = () =>
  React.lazy(() =>
    loadChunkWithFreshUrl(() => import('./ShikiDiffViewer'))().then((module) => ({
      default: pickChunkExport(module, 'ShikiDiffViewer') as typeof import('./ShikiDiffViewer')['ShikiDiffViewer'],
    })),
  )

export type { ShikiDiffViewerProps } from './ShikiDiffViewer'

/** Fill-height pulse block: the final diff height is content-dependent. */
function DiffViewerPlaceholder({ className }: { className?: string }) {
  return (
    <div
      className={cn('min-h-[120px] h-full w-full rounded-[6px] bg-muted/40 animate-pulse', className)}
      data-testid="diff-viewer-loading"
    />
  )
}

export function LazyShikiDiffViewer(props: ShikiDiffViewerProps) {
  return (
    <LazyBoundary
      placeholder={<DiffViewerPlaceholder className={props.className} />}
      createLazyComponent={createLazyShikiDiffViewer}
    >
      {(ShikiDiffViewer) => <ShikiDiffViewer {...props} />}
    </LazyBoundary>
  )
}
