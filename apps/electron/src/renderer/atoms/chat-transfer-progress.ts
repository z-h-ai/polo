/**
 * POO-332 T5 (D7 #5) — transient store of live `chat_transfer_progress`
 * snapshots for the chat-side transfer result rows.
 *
 * The upload executor pushes the session events; App.tsx applies them here
 * and the entry is dropped when the job's TERMINAL event arrives (the landed
 * marker row re-renders from the settled tool result — the snapshot is only
 * the process display). Ephemeral by design: nothing is persisted, a session
 * switch has nothing to restore (same discipline as attachment_store).
 *
 * Snapshots key by the invoking tool call's id (D7 #5 — the main process
 * locates the executing upload tool message and stamps its id on every
 * event), which is exactly the join key the row models carry.
 */

import { atom } from 'jotai'
import { atomFamily } from 'jotai-family'

/** One live transfer snapshot, as the expanded row renders it. Structurally
 * identical to packages/ui's ChatTransferProgressSnapshot (the row join key
 * is toolUseId; the event's jobId is informational and not stored). */
export interface ChatTransferProgressSnapshot {
  transferId?: string
  toolUseId: string
  status: string
  total: number
  done: number
  failed: number
  skipped: number
  rows?: Array<{ n: string; s?: number; t: string; r?: string; b?: number }>
  isTerminal: boolean
}

type JotaiStore = ReturnType<typeof import('jotai').getDefaultStore>

/** sessionId → (toolUseId → snapshot). One session runs at most one transfer. */
export const chatTransferProgressAtomFamily = atomFamily(
  (_sessionId: string) => atom<Map<string, ChatTransferProgressSnapshot>>(new Map()),
  (a, b) => a === b,
)

/** Apply one `chat_transfer_progress` event. Terminal events drop the entry. */
export function applyChatTransferProgress(
  store: JotaiStore,
  sessionId: string,
  event: ChatTransferProgressSnapshot,
): void {
  const progressAtom = chatTransferProgressAtomFamily(sessionId)
  const current = store.get(progressAtom)
  if (event.isTerminal) {
    if (!current.has(event.toolUseId)) return
    const next = new Map(current)
    next.delete(event.toolUseId)
    store.set(progressAtom, next)
    return
  }
  const next = new Map(current)
  next.set(event.toolUseId, event)
  store.set(progressAtom, next)
}

/** Drops one session's snapshots (session deleted / window teardown). */
export function clearChatTransferProgress(store: JotaiStore, sessionId: string): void {
  const progressAtom = chatTransferProgressAtomFamily(sessionId)
  const current = store.get(progressAtom)
  if (current.size === 0) return
  store.set(progressAtom, new Map())
}
