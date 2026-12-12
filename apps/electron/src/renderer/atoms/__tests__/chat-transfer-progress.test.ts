/** POO-332 T5 (D7 #5) focus tests: the transient chat-transfer progress
 *  snapshots. Apply upserts by toolUseId; the TERMINAL event drops the entry
 *  (the landed marker row re-renders from the settled tool result); nothing
 *  persists and per-session isolation follows the atom-family discipline. */
import { describe, expect, it } from 'bun:test'
import { getDefaultStore } from 'jotai'
import {
  applyChatTransferProgress,
  chatTransferProgressAtomFamily,
  clearChatTransferProgress,
} from '../chat-transfer-progress'

const store = getDefaultStore()

function current(sessionId: string): Map<string, Record<string, unknown>> {
  return store.get(chatTransferProgressAtomFamily(sessionId)) as unknown as Map<string, Record<string, unknown>>
}

function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'chat_transfer_progress',
    sessionId: 's-1',
    jobId: 'ct-1',
    transferId: 'dt-1',
    toolUseId: 'tu-1',
    status: 'executing',
    total: 8,
    done: 3,
    failed: 0,
    skipped: 0,
    isTerminal: false,
    ...overrides,
  }
}

describe('chat transfer progress atoms (POO-332 T5)', () => {
  it('upserts the snapshot by toolUseId; a later tick replaces it', () => {
    applyChatTransferProgress(store, 's-apply', event() as never)
    expect(current('s-apply').get('tu-1')).toMatchObject({ done: 3, total: 8 })
    applyChatTransferProgress(store, 's-apply', event({ done: 5 }) as never)
    expect(current('s-apply').get('tu-1')).toMatchObject({ done: 5 })
    expect(current('s-apply').size).toBe(1)
  })

  it('the terminal event drops the entry; unknown keys are a no-op', () => {
    applyChatTransferProgress(store, 's-term', event() as never)
    applyChatTransferProgress(store, 's-term', event({ isTerminal: true, status: 'done' }) as never)
    expect(current('s-term').has('tu-1')).toBe(false)
    applyChatTransferProgress(store, 's-term', event({ isTerminal: true }) as never)
    expect(current('s-term').size).toBe(0)
  })

  it('sessions isolate (atom family) and clearChatTransferProgress empties one session', () => {
    applyChatTransferProgress(store, 's-iso-a', event() as never)
    applyChatTransferProgress(store, 's-iso-b', event({ toolUseId: 'tu-2' }) as never)
    expect(current('s-iso-a').size).toBe(1)
    expect(current('s-iso-b').size).toBe(1)
    clearChatTransferProgress(store, 's-iso-a')
    expect(current('s-iso-a').size).toBe(0)
    expect(current('s-iso-b').size).toBe(1)
  })
})
