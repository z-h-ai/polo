/**
 * LazyMarkdownDiffBlock (POO-414 R5) — lazy boundary for the ```diff renderer.
 * `@pierre/diffs/react` (PatchDiff) leaves the first-screen static closure:
 * while the chunk loads, this wrapper shows the raw diff as a plain code block
 * — the same surface the real block falls back to when rendering fails, so the
 * swap stays invisible (rule 02). Failures stay scoped here with retry
 * (PERFR-04).
 */

import * as React from 'react'
import { LazyBoundary, loadChunkWithFreshUrl, pickChunkExport } from '../lazy/LazyBoundary'
import { CodeBlock } from './CodeBlock'

/** Factory, not a shared instance: LazyBoundary re-runs it to build a fresh lazy on retry. */
const createLazyMarkdownDiffBlock = () =>
  React.lazy(() =>
    loadChunkWithFreshUrl(() => import('./MarkdownDiffBlock'))().then((module) => ({
      default: pickChunkExport(module, 'MarkdownDiffBlock') as typeof import('./MarkdownDiffBlock')['MarkdownDiffBlock'],
    })),
  )

export interface MarkdownDiffBlockProps {
  /** Raw diff text from the markdown code block */
  code: string
  className?: string
}

export function LazyMarkdownDiffBlock({ code, className }: MarkdownDiffBlockProps) {
  return (
    <LazyBoundary
      placeholder={<CodeBlock code={code} language="diff" mode="full" className={className} />}
      createLazyComponent={createLazyMarkdownDiffBlock}
    >
      {(MarkdownDiffBlock) => <MarkdownDiffBlock code={code} className={className} />}
    </LazyBoundary>
  )
}
