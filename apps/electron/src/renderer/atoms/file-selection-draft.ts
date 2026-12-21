/**
 * POO-450 (U7): per-session draft of file-selection references queued for the
 * next send. Process-local by design (same discipline as
 * atoms/project-context.ts): a captured selection rides the NEXT send as
 * `SendMessageOptions.fileSelectionReferences` — persisted verbatim on the
 * user message as a point-in-time snapshot — and an unsent draft dies with
 * the session.
 */

import { atom } from 'jotai'
import { atomFamily } from 'jotai/utils'
import type { FileSelectionReference } from '@polo-ai/shared/protocol'

/** Per-session draft of captured file-selection references (point-in-time). */
export const fileSelectionDraftRefsAtomFamily = atomFamily((_sessionId: string) =>
  atom<FileSelectionReference[]>([]),
)
