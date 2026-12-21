/**
 * POO-450 (U7, mechanism 2): the unified selection product the viewer
 * adapters (U8) hand to the editor. A RENDERER-LOCAL object — never placed on
 * the wire directly; `toFileSelectionReference` reduces it to the persisted
 * snapshot shape (interface C) that rides the send chain.
 */

import type { FileEditAnchor } from '@polo-ai/shared/protocol'
import type { FileSelectionReference } from '@polo-ai/shared/protocol'

/** Formats a viewer can capture a selection from (mechanism 2). */
export type FileSelectionFormat = 'pptx' | 'docx' | 'xlsx' | 'pdf' | 'markdown' | 'text'

/** Everything a file editor can be mounted for, including the non-selectable tail. */
export type FileEditorFormat = FileSelectionFormat | 'other'

/** Hard cap on the selected text carried by a `FileSelection` (mechanism 2). */
export const FILE_SELECTION_TEXT_MAX = 2000

/** Hard cap on the text of a persisted reference snapshot (interface C). */
export const FILE_SELECTION_REFERENCE_TEXT_MAX = 500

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

let referenceSeq = 0

/** Opaque, collision-free id for a reference snapshot (unique per process run). */
function nextReferenceId(): string {
  referenceSeq += 1
  return `fsr-${Date.now().toString(36)}-${referenceSeq.toString(36)}`
}

/**
 * Reduce a captured selection to the wire snapshot (interface C): point-in-time,
 * ≤500 chars of text, no editor state. Pure apart from id minting.
 */
export function toFileSelectionReference(selection: FileSelection): FileSelectionReference {
  const text = selection.text.length > FILE_SELECTION_REFERENCE_TEXT_MAX
    ? selection.text.slice(0, FILE_SELECTION_REFERENCE_TEXT_MAX)
    : selection.text
  return {
    id: nextReferenceId(),
    fileName: selection.fileName,
    filePath: selection.realPath,
    format: selection.format,
    anchor: selection.anchor,
    text,
    locate: selection.locate,
  }
}
