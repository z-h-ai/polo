/**
 * POO-450 (U7, interface C): assemble the send parameters for a point-and-say
 * instruction. The MESSAGE TEXT is the user's verbatim words — everything the
 * assistant needs (the target file, the selection snapshot) rides the optional
 * send options: `fileEdit` carries the target (SessionManager turns it into
 * the `<file_edit_target>` reminder block in U6) and `fileSelectionReferences`
 * carries the point-in-time reference snapshots persisted on the user message.
 */

import type { FileSelectionReference, SendMessageOptions } from '@polo-ai/shared/protocol'
import { toFileSelectionReference } from './file-selection'
import type { FileSelection } from './file-selection'

/** Where the assistant should edit. `path` is the realpath. */
export interface FileEditInstructionTarget {
  path: string
  fileName: string
  project?: { productSpaceId: string; projectId: string; assetId: string }
}

/**
 * The 8th optional `handleSendMessage` parameter (interface C): the file-edit
 * target plus the persisted selection references.
 */
export interface FileEditSendParams {
  fileEdit?: NonNullable<SendMessageOptions['fileEdit']>
  fileSelectionReferences?: FileSelectionReference[]
}

export interface BuildFileEditSendParamsInput {
  target: FileEditInstructionTarget
  /** Captured selection; null/undefined = whole-file/rule instruction. */
  selection?: FileSelection | null
  forkOnWrite?: boolean
}

/**
 * Build the send params. Pure apart from reference id minting; the user text
 * is NOT part of the result (it is sent verbatim by the caller).
 */
export function buildFileEditSendParams(input: BuildFileEditSendParamsInput): FileEditSendParams {
  const fileEdit: FileEditSendParams['fileEdit'] = {
    target: input.target.project
      ? { path: input.target.path, fileName: input.target.fileName, project: input.target.project }
      : { path: input.target.path, fileName: input.target.fileName },
    ...(input.forkOnWrite ? { forkOnWrite: true } : {}),
  }
  const fileSelectionReferences = input.selection
    ? [toFileSelectionReference(input.selection)]
    : undefined
  return {
    fileEdit,
    ...(fileSelectionReferences ? { fileSelectionReferences } : {}),
  }
}
