/**
 * LazyMarkdownMermaidBlock (POO-414 R5) — lazy boundary for the mermaid
 * renderer. `beautiful-mermaid` leaves the first-screen static closure: this
 * wrapper renders the mermaid SOURCE as a plain code block (the same surface
 * the real block shows while rendering fails), then swaps in
 * `MarkdownMermaidBlock` once its chunk arrives — locally a sub-30ms swap, so
 * the source block doubles as the same-size placeholder (rule 02).
 *
 * Chunk load failures / renderer errors stay scoped to this block via
 * LazyBoundary, with a retry affordance (PERFR-04).
 */

import * as React from 'react'
import { LazyBoundary, loadChunkWithFreshUrl, pickChunkExport } from '../lazy/LazyBoundary'
import { CodeBlock } from './CodeBlock'

/** Factory, not a shared instance: LazyBoundary re-runs it to build a fresh lazy on retry. */
const createLazyMarkdownMermaidBlock = () =>
  React.lazy(() =>
    loadChunkWithFreshUrl(() => import('./MarkdownMermaidBlock'))().then((module) => ({
      default: pickChunkExport(module, 'MarkdownMermaidBlock') as typeof import('./MarkdownMermaidBlock')['MarkdownMermaidBlock'],
    })),
  )

export interface MarkdownMermaidBlockProps {
  code: string
  className?: string
  /** Whether to show the inline expand button. Default true.
   *  Set to false when the mermaid block is the first block in a message,
   *  where the TurnCard's own fullscreen button already occupies the same position. */
  showExpandButton?: boolean
  /** Whether clicking/tapping the inline diagram should open fullscreen.
   *  Enabled by default for chat parity with image blocks; editor node-views can disable it. */
  tapToOpen?: boolean
  /** Optional minimum block height to reserve space before responsive sizing settles. */
  minHeight?: number
}

export function LazyMarkdownMermaidBlock({ code, className, showExpandButton = true, tapToOpen = true, minHeight }: MarkdownMermaidBlockProps) {
  // The source block is both the placeholder and the graceful-degradation
  // surface: invalid syntax shows the exact same view in the real block.
  // (The real block's reserved minHeight applies once its chunk is in.)
  const sourceBlock = (
    <CodeBlock code={code} language="mermaid" mode="full" className={className} />
  )
  return (
    <LazyBoundary placeholder={sourceBlock} createLazyComponent={createLazyMarkdownMermaidBlock}>
      {(MarkdownMermaidBlock) => (
        <MarkdownMermaidBlock
          code={code}
          className={className}
          showExpandButton={showExpandButton}
          tapToOpen={tapToOpen}
          minHeight={minHeight}
        />
      )}
    </LazyBoundary>
  )
}
