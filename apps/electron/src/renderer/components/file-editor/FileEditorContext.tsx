/**
 * POO-450 (U7): the React context FileEditorHost provides. Viewers attach via
 * the OPTIONAL reader — no context means the viewer behaves exactly as before
 * (UEE-33: all selection/edit capabilities are opt-in, the DOM stays untouched).
 *
 * U8: the context OBJECT lives in @polo-ai/ui (the office/pdf adapter
 * components are package-side and must see the same object) — this module
 * re-exports it with the renderer controller typing. `FileEditorController`
 * structurally satisfies the UI `FileEditorViewerController` slice.
 */

import { useOptionalFileEditorViewerContext } from '@polo-ai/ui/file-editor'
import type { FileEditorController } from './useFileEditor'

export { FileEditorViewerContextProvider as FileEditorContextProvider } from '@polo-ai/ui/file-editor'

/** Required reader for editor surfaces (markdown/plain-text editors, cards). */
export function useFileEditorContext(): FileEditorController {
  const value = useOptionalFileEditorViewerContext()
  if (!value) {
    throw new Error('file-editor: useFileEditorContext requires a mounted FileEditorHost')
  }
  // The renderer controller structurally satisfies the viewer slice; the
  // provider only ever receives the full controller (typed through unknown —
  // the UI slice is a strict subset).
  return value as unknown as FileEditorController
}

/** Optional reader for viewer adapters (U8) — null outside a FileEditorHost. */
export function useOptionalFileEditorContext(): FileEditorController | null {
  return useOptionalFileEditorViewerContext() as FileEditorController | null
}
