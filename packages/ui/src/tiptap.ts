/**
 * Tiptap editor exports (POO-414 R5).
 *
 * `@tiptap/*` is only rendered by the playground planner; shipping it through
 * the main package barrel pinned the whole Tiptap graph onto every consumer
 * of `@polo-ai/ui`. The editor AND its props/engine types live on this
 * subpath only — import them from `@polo-ai/ui/tiptap`; the main barrel
 * re-exports nothing from this module.
 */

export {
  TiptapMarkdownEditor,
  type TiptapMarkdownEditorProps,
  type TiptapMarkdownEditorHandle,
  type MarkdownEngine,
  markdownCoreNodes,
  createMarkdownGuardEditor,
} from './components/markdown/TiptapMarkdownEditor'
