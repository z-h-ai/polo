/**
 * POO-450 (U7): the React context FileEditorHost provides. Viewers attach via
 * the OPTIONAL reader — no context means the viewer behaves exactly as before
 * (UEE-33: all selection/edit capabilities are opt-in, the DOM stays untouched).
 */

import { createContext, useContext } from 'react'
import type { FileEditorController } from './useFileEditor'

const FileEditorContext = createContext<FileEditorController | null>(null)

export const FileEditorContextProvider = FileEditorContext.Provider

/** Required reader for editor surfaces (markdown/plain-text editors, cards). */
export function useFileEditorContext(): FileEditorController {
  const value = useContext(FileEditorContext)
  if (!value) {
    throw new Error('file-editor: useFileEditorContext requires a mounted FileEditorHost')
  }
  return value
}

/** Optional reader for viewer adapters (U8) — null outside a FileEditorHost. */
export function useOptionalFileEditorContext(): FileEditorController | null {
  return useContext(FileEditorContext)
}
