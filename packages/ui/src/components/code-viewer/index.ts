/**
 * Code viewer components for syntax highlighting and diff display.
 *
 * POO-414 R5: the @pierre/diffs renderers (ShikiDiffViewer / UnifiedDiffViewer)
 * are re-exported through lazy boundaries of the same name — the heavy
 * `@pierre/diffs/react` modules load on first render, not in the first-screen
 * static closure. Type-only re-exports still point at the real modules (erased
 * at runtime). The stat helpers moved to diff-stats.ts: they only need the
 * light @pierre/diffs core, and first-screen consumers (TurnCard) call them.
 */

export { ShikiCodeViewer, type ShikiCodeViewerProps } from './ShikiCodeViewer'
export { LazyShikiDiffViewer as ShikiDiffViewer } from './LazyShikiDiffViewer'
export type { ShikiDiffViewerProps } from './ShikiDiffViewer'
export { LazyUnifiedDiffViewer as UnifiedDiffViewer } from './LazyUnifiedDiffViewer'
export type { UnifiedDiffViewerProps } from './UnifiedDiffViewer'
export { getDiffStats, getUnifiedDiffStats } from './diff-stats'
export { DiffViewerControls, type DiffViewerControlsProps } from './DiffViewerControls'
export { DiffSplitIcon, DiffUnifiedIcon, DiffBackgroundIcon } from './DiffIcons'
export { LANGUAGE_MAP, getLanguageFromPath, formatFilePath, truncateFilePath } from './language-map'
