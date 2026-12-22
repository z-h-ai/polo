/**
 * POO-450 (U7): the send entry the mini input (U8) calls. Assembles the send
 * params (see build-instruction.ts), marks the pending instruction the
 * 「正在改…」 card renders, then hands the VERBATIM user text + the 8th send
 * parameter to the mount-provided send bridge (the shell context's
 * `onSendMessage`; App.handleSendMessage carries it as its trailing argument).
 */

import * as fileEditorRegistry from './fileEditorRegistry'
import { buildFileEditSendParams } from './build-instruction'
import type { FileEditInstructionTarget, FileEditSendParams } from './build-instruction'
import type { FileSelection } from './file-selection'

/** The mount-provided send bridge — normally the shell context's onSendMessage. */
export type FileEditorSendBridge = (request: {
  sessionId: string
  message: string
  fileEditSend: FileEditSendParams
}) => void | Promise<void>

export interface FileEditInstructionRequest {
  sessionId: string
  target: FileEditInstructionTarget
  /** Captured selection; null = whole-file/rule instruction. */
  selection?: FileSelection | null
  /** The user's words — sent verbatim as the message text. */
  userText: string
  forkOnWrite?: boolean
}

/**
 * Send a point-and-say instruction. Throws when no session is bound (the
 * project-file overlay flow binds one first — U8's wiring). P3: a FAILED
 * send (transport refused, bridge threw) closes the 「正在改…」 card and its
 * no-result timer — the mini input stays open with the typed text (保留输入),
 * never lingering as a pending card that the 5s timeout would answer with a
 * wrong 「助手没有改文件」.
 */
export async function sendFileEditInstruction(
  request: FileEditInstructionRequest,
  send: FileEditorSendBridge,
): Promise<FileEditSendParams> {
  if (!request.sessionId) {
    throw new Error('file-editor: sendInstruction requires a sessionId')
  }
  const params = buildFileEditSendParams({
    target: request.target,
    selection: request.selection ?? null,
    forkOnWrite: request.forkOnWrite,
  })
  fileEditorRegistry.setPendingInstruction(request.target.path, {
    point: request.userText,
    sentAt: Date.now(),
    // U9: routes fork notifications (rule 3) back to the asked-on file.
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
  })
  try {
    await send({ sessionId: request.sessionId, message: request.userText, fileEditSend: params })
  } catch (error) {
    fileEditorRegistry.clearPendingInstruction(request.target.path)
    throw error
  }
  return params
}
