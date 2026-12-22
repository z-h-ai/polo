/**
 * POO-467 — the bell's deep-link target (B4).
 *
 * Clicking a panel row navigates to the conversation AND focuses the event:
 * the route carries `?focusMessage=<messageId>`, and the navigate handler
 * strips it here (route strings stay clean — the compound parser has no
 * query support). The chat page picks the target up for its session, hands
 * it to the transcript (expand + scroll), and clears it once consumed.
 */
import { atom } from 'jotai'

export interface PendingFocusMessage {
  sessionId: string
  messageId: string
}

/** One-shot deep-link target; cleared by the consumer after the scroll. */
export const pendingFocusMessageAtom = atom<PendingFocusMessage | null>(null)
