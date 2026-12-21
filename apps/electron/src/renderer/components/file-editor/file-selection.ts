/**
 * POO-450 (U7, mechanism 2): the unified selection product the viewer
 * adapters (U8) hand to the editor. A RENDERER-LOCAL object — never placed on
 * the wire directly; `toFileSelectionReference` reduces it to the persisted
 * snapshot shape (interface C) that rides the send chain.
 *
 * U8: the FileSelection SHAPE moved to @polo-ai/ui (the office/pdf viewer
 * adapters live there and must share ONE context object with this host layer)
 * — this module re-exports it so every U7 import keeps resolving, and owns
 * the send-chain reduction.
 */

import type { FileSelectionReference } from '@polo-ai/shared/protocol'
// Single definition lives in @polo-ai/ui (see header).
export type { FileSelection, FileSelectionFormat } from '@polo-ai/ui/file-editor'
export { FILE_SELECTION_TEXT_MAX } from '@polo-ai/ui/file-editor'
import type { FileSelection, FileSelectionFormat } from '@polo-ai/ui/file-editor'

/** Everything a file editor can be mounted for, including the non-selectable tail. */
export type FileEditorFormat = FileSelectionFormat | 'other'

/** Hard cap on the text of a persisted reference snapshot (interface C). */
export const FILE_SELECTION_REFERENCE_TEXT_MAX = 500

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
