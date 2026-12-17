/**
 * Tiptap editor exports (POO-414 R5).
 *
 * `@tiptap/*` is only rendered by the playground planner; shipping it through
 * the main package barrel pinned the whole Tiptap graph onto every consumer
 * of `@polo-ai/ui`. The value exports live on this subpath instead — import
 * the editor from `@polo-ai/ui/tiptap`. The props/engine types remain
 * re-exported (type-only) from the main barrel for signature compatibility.
 */

export { TiptapMarkdownEditor, type TiptapMarkdownEditorProps, type MarkdownEngine } from './components/markdown/TiptapMarkdownEditor'
