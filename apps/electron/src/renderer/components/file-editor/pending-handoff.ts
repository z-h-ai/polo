/**
 * POO-450 (U8, plan 决定: 点击主输入框带入引用) — the mini-input → composer
 * handoff. While a mini input is open (a live selection + whatever the user
 * already typed), FOCUSING the main composer consumes the handoff: the
 * reference snapshot joins the composer's draft chips
 * (`fileSelectionDraftRefsAtomFamily`), the file-edit target joins the
 * target draft (rides the send's 8th parameter), and the typed words move
 * into the composer text (`craft:insert-text`) — 内容不丢. The mini input
 * closes and the selection clears.
 *
 * Module-level single slot, same discipline as focus-input-events.ts: one
 * mini input exists at a time per window (the popout window has its own
 * module instance and its own composer).
 */

import type { FileSelectionReference } from '@polo-ai/shared/protocol'
import type { FileEditSendParams } from './build-instruction'

/** The `fileEdit.target` the composer send carries (interface C). */
export type FileEditHandoffTarget = NonNullable<NonNullable<FileEditSendParams['fileEdit']>['target']>

export interface FileSelectionHandoff {
  sessionId: string | null
  reference: FileSelectionReference
  /** The file-edit target that rides the composer send (8th parameter). */
  target: FileEditHandoffTarget
  /** What the user already typed in the mini input (moved verbatim). */
  userText: string
}

let pendingHandoff: FileSelectionHandoff | null = null

/** Offer the live handoff (the mount calls this while the mini input is open). */
export function offerFileSelectionHandoff(handoff: FileSelectionHandoff): void {
  pendingHandoff = handoff
}

/** Track what the user has typed (the mini input calls this on every change)
 * — 点击主输入框时已写的文字一并带过去，内容不丢. */
export function updateFileSelectionHandoffText(userText: string): void {
  if (pendingHandoff) pendingHandoff.userText = userText
}

/** Drop the offer (send / close / unmount paths). */
export function clearFileSelectionHandoff(): void {
  pendingHandoff = null
}

/** Consume the offer — the composer side reads and clears it in one call. */
export function consumeFileSelectionHandoff(): FileSelectionHandoff | null {
  const handoff = pendingHandoff
  pendingHandoff = null
  return handoff
}

/** Test seam. */
export function __resetFileSelectionHandoffForTests(): void {
  pendingHandoff = null
}
