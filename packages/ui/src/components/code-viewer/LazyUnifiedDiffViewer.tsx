/**
 * LazyUnifiedDiffViewer (POO-414 R5) — lazy boundary for the unified-diff
 * FileDiff renderer (Codex file operations). Same contract as
 * LazyShikiDiffViewer: static importers keep the same name without pulling
 * `@pierre/diffs/react` into the first-screen closure; pulse placeholder fills
 * the host area; failures stay scoped here with retry.
 */

import * as React from 'react'
import { LazyBoundary, loadChunkWithFreshUrl, pickChunkExport } from '../lazy/LazyBoundary'
import { cn } from '../../lib/utils'
import type { UnifiedDiffViewerProps } from './UnifiedDiffViewer'

/** Factory, not a shared instance: LazyBoundary re-runs it to build a fresh lazy on retry. */
const createLazyUnifiedDiffViewer = () =>
  React.lazy(() =>
    loadChunkWithFreshUrl(() => import('./UnifiedDiffViewer'))().then((module) => ({
      default: pickChunkExport(module, 'UnifiedDiffViewer') as typeof import('./UnifiedDiffViewer')['UnifiedDiffViewer'],
    })),
  )

export type { UnifiedDiffViewerProps } from './UnifiedDiffViewer'

/** Fill-height pulse block: the final diff height is content-dependent. */
function DiffViewerPlaceholder({ className }: { className?: string }) {
  return (
    <div
      className={cn('min-h-[120px] h-full w-full rounded-[6px] bg-muted/40 animate-pulse', className)}
      data-testid="diff-viewer-loading"
    />
  )
}

export function LazyUnifiedDiffViewer(props: UnifiedDiffViewerProps) {
  return (
    <LazyBoundary
      placeholder={<DiffViewerPlaceholder className={props.className} />}
      createLazyComponent={createLazyUnifiedDiffViewer}
    >
      {(UnifiedDiffViewer) => <UnifiedDiffViewer {...props} />}
    </LazyBoundary>
  )
}
