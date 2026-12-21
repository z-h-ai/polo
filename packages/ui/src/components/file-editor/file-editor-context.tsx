/**
 * POO-450 (U8, mechanism 2) — the shared selection context primitives.
 *
 * The unified `FileSelection` the viewer adapters hand to the editor lives
 * here (in @polo-ai/ui) because the ADAPTERS are the UI office/pdf viewers
 * while the PROVIDER (FileEditorHost) is renderer-side — a single context
 * object must be visible to both packages, and `@polo-ai/ui` is the lower
 * layer. The renderer re-exports the types (`apps/electron/.../file-editor/
 * file-selection.ts`) so every U7 import keeps resolving.
 *
 * The context is opt-in by construction (UEE-33): the adapters read it with
 * the OPTIONAL reader — a viewer mounted outside a FileEditorHost gets null
 * and renders exactly the pre-U8 DOM (zero `data-file-editor-*` nodes).
 */

import { createContext, useContext } from 'react'
import type { FileEditAnchor, FileEditChangeRecord } from '@polo-ai/shared/protocol'

/** Formats a viewer can capture a selection from (mechanism 2). */
export type FileSelectionFormat = 'pptx' | 'docx' | 'xlsx' | 'pdf' | 'markdown' | 'text'

/** Hard cap on the selected text carried by a `FileSelection` (mechanism 2). */
export const FILE_SELECTION_TEXT_MAX = 2000

/**
 * One captured selection. `text` is plain text truncated at
 * `FILE_SELECTION_TEXT_MAX` (`truncated` marks the cut); `locate` carries the
 * human-facing position hints per format.
 */
export interface FileSelection {
  realPath: string
  fileName: string
  format: FileSelectionFormat
  anchor: FileEditAnchor
  text: string
  truncated: boolean
  locate: {
    page?: number
    sheet?: string
    range?: string
    shapeName?: string
    line?: number
    paragraph?: number
  }
}

/** The anchor position hint adapters hand over with a selection (U8): the
 * card is placed below it (flipped above when the space is short, clamped
 * into the file area horizontally). Viewport coordinates at CAPTURE time —
 * the card re-reads the live element when one is available. */
export interface FileSelectionAnchorHint {
  /** A live DOM element the selection sits under (PPT hit overlay, docx
   * paragraph, pdf text-layer node) — the card re-measures it on scroll. */
  element?: HTMLElement | null
  /** Static viewport rect fallback (xlsx canvas — no per-cell DOM). */
  rect?: { left: number; right: number; top: number; bottom: number } | null
}

/** The slice of the editor controller the viewer adapters consume. The
 * renderer-side controller satisfies this structurally. */
export interface FileEditorViewerController {
  /** The mounted file's identity — every FileSelection carries it. */
  realPath: string
  fileName: string
  /** Capability-matrix verdict for the adapters (mechanism 1). */
  selectionAllowed: boolean
  currentSelection: FileSelection | null
  /** Bumped on every set/clear — lets adapters avoid stale-closure loops. */
  selectionVersion: number
  /** Capture a selection (adapters; replaces any previous one). */
  setSelection(selection: FileSelection, hint?: FileSelectionAnchorHint): void
  /** Drop the current selection (adapter teardown / Esc). */
  clearSelection(): void
  /**
   * U9: the active assistant-change highlight (null = none). OPTIONAL so the
   * U8-era controller stubs stay valid — absent behaves as none.
   */
  changeHighlight?: FileEditorChangeHighlight | null
}

/**
 * POO-450 (U9, mechanism 6): the assistant-change highlight the viewer
 * adapters render while the result card / review checklist is up. `seq`
 * bumps on every new batch (the adapters re-scan the fresh document),
 * `activeIndex` names the record to REVEAL (‹ › navigation, checklist row
 * clicks), `fading` starts the 300ms fade-out (adapters that cannot
 * transition — canvas cells, ::highlight styles — drop the mark immediately).
 */
export interface FileEditorChangeHighlight {
  seq: number
  activeIndex: number
  fading: boolean
  records: FileEditChangeRecord[]
}

const FileEditorViewerContext = createContext<FileEditorViewerController | null>(null)

/** The provider the renderer FileEditorHost mounts (single shared object). */
export const FileEditorViewerContextProvider = FileEditorViewerContext.Provider

/** Optional reader for viewer adapters (U8) — null outside a FileEditorHost. */
export function useOptionalFileEditorViewerContext(): FileEditorViewerController | null {
  return useContext(FileEditorViewerContext)
}

/** Truncate a captured text to the selection cap (mechanism 2). */
export function truncateFileSelectionText(text: string): { text: string; truncated: boolean } {
  if (text.length <= FILE_SELECTION_TEXT_MAX) return { text, truncated: false }
  return { text: text.slice(0, FILE_SELECTION_TEXT_MAX), truncated: true }
}
