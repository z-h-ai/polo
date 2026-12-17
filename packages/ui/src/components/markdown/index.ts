/**
 * Markdown component exports for @polo-ai/ui
 */

export { Markdown, MemoizedMarkdown, type MarkdownProps, type RenderMode, type DisablablePreviewBlock, type OnProjectFileClick, type OnFactEntryClick } from './Markdown'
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
// POO-414 R5: the editor value export moved to '@polo-ai/ui/tiptap'; type-only
// re-exports are erased at runtime, so the barrel stays tiptap-free.
export { type TiptapMarkdownEditorProps, type MarkdownEngine } from './TiptapMarkdownEditor'
