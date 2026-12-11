/**
 * POO-330 (A4/D1-5) — transient store progress for path-flow attachments.
 *
 * While `file:storeAttachmentByPath` stream-copies a large file into the
 * session attachment dir, the composer's staging strip shows the attachment
 * chip with a percentage and a thin progress bar (design q5-a). The store
 * handler pushes `attachment_store_progress` session events; App.tsx applies
 * them here and removes the entry when the store RPC settles (its return /
 * rejection is the terminal signal — the event stream is only the process
 * display). Ephemeral by design: a session switch does not restore in-flight
 * progress, nothing is persisted.
 */

import { atom } from 'jotai'
import { atomFamily } from 'jotai-family'
import type { FileAttachment } from '../../shared/types'

/** One in-flight path-flow store, as the composer chip renders it. */
export interface StoringAttachmentProgress {
  progressKey: string
  name: string
  type: FileAttachment['type']
  mimeType: string
  copiedBytes: number
  totalBytes: number
}

type JotaiStore = ReturnType<typeof import('jotai').getDefaultStore>

export const attachmentStoreProgressAtomFamily = atomFamily(
  (_sessionId: string) => atom<StoringAttachmentProgress[]>([]),
  (a, b) => a === b,
)

/** Register a storing chip right before the store RPC is invoked. */
export function beginAttachmentStoreProgress(
  store: JotaiStore,
  sessionId: string,
  entry: StoringAttachmentProgress,
): void {
  const progressAtom = attachmentStoreProgressAtomFamily(sessionId)
  const current = store.get(progressAtom)
  if (current.some(existing => existing.progressKey === entry.progressKey)) return
  store.set(progressAtom, [...current, entry])
}

/** Apply one `attachment_store_progress` event (unknown keys are ignored). */
export function applyAttachmentStoreProgress(
  store: JotaiStore,
  sessionId: string,
  progressKey: string,
  copiedBytes: number,
  totalBytes: number,
): void {
  const progressAtom = attachmentStoreProgressAtomFamily(sessionId)
  const current = store.get(progressAtom)
  if (!current.some(existing => existing.progressKey === progressKey)) return
  store.set(progressAtom, current.map(existing =>
    existing.progressKey === progressKey
      ? { ...existing, copiedBytes, totalBytes }
      : existing,
  ))
}

/** Remove the chip when the store RPC settled (returned or rejected). */
export function endAttachmentStoreProgress(
  store: JotaiStore,
  sessionId: string,
  progressKey: string,
): void {
  const progressAtom = attachmentStoreProgressAtomFamily(sessionId)
  const current = store.get(progressAtom)
  if (!current.some(existing => existing.progressKey === progressKey)) return
  store.set(progressAtom, current.filter(existing => existing.progressKey !== progressKey))
}
