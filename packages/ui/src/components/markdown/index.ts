/**
 * Markdown component exports for @polo-ai/ui
 */

export { Markdown, MemoizedMarkdown, ShallowMemoMarkdown, type MarkdownProps, type RenderMode, type DisablablePreviewBlock, type OnProjectFileClick, type OnFactEntryClick } from './Markdown'
export { CodeBlock, InlineCode, type CodeBlockProps } from './CodeBlock'
export { preprocessLinks, detectLinks, hasLinks } from './linkify'
export { CollapsibleSection } from './CollapsibleSection'
export { CollapsibleMarkdownProvider, useCollapsibleMarkdown } from './CollapsibleMarkdownContext'
export { MarkdownDatatableBlock, type MarkdownDatatableBlockProps } from './MarkdownDatatableBlock'
export { MarkdownSpreadsheetBlock, type MarkdownSpreadsheetBlockProps } from './MarkdownSpreadsheetBlock'
export { MarkdownImageBlock, type MarkdownImageBlockProps } from './MarkdownImageBlock'
export { MarkdownDocBlock, type MarkdownDocBlockProps } from './MarkdownDocBlock'
export {
  parseMarkdownPreviewSpec,
  normalizePreviewItems,
  type MarkdownPreviewItem,
  type MarkdownPreviewSpec,
} from './markdown-preview-helpers'
export { ImageCardStack, type ImageCardStackProps, type ImageCardStackItem } from './ImageCardStack'
// POO-450 (U13): the sync diff view renders the unified diff through the
// SAME lazy ```diff block the markdown renderer uses.
export { LazyMarkdownDiffBlock, type MarkdownDiffBlockProps } from './LazyMarkdownDiffBlock'
// POO-414 R5: NOTHING from './TiptapMarkdownEditor' is re-exported here — the
// editor AND its types live on '@polo-ai/ui/tiptap' only, so this barrel keeps
// no reference to the module. (An explicit `export type … from` WOULD be
// erased at compile time and cost no bundle bytes — excluding it keeps tiptap
// types out of this barrel's API surface, not out of the bundle.)
