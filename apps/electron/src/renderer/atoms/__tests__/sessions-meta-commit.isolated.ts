/**
 * POO-416 C6-① — `updateSessionAtom` commits the session metadata map BY
 * VALUE (C1). Streaming text deltas only rewrite `messages`, so a steady
 * stream of increments must NOT touch `sessionMetaMapAtom` at all: its map
 * identity (and every subscriber behind it) stays untouched until a field
 * really changes (rename, tokenUsage, isProcessing …). Run per-file:
 * `bun test ./apps/electron/src/renderer/atoms/__tests__/sessions-meta-commit.isolated.ts`
 */
import { describe, expect, it } from 'bun:test'
import { createStore } from 'jotai'
import type { Message, Session } from '../../../shared/types'
import { commitSessionMetaIfChanged, extractSessionMeta, sessionAtomFamily, sessionMetaEquals, sessionMetaMapAtom, updateSessionAtom } from '../sessions'

function streamingSession(id = 'stream-1'): Session {
  const assistantMessage: Message = {
    id: `${id}-assistant`,
    role: 'assistant',
    content: 'answer',
    timestamp: 2,
    isStreaming: true,
    isIntermediate: false,
  }
  return {
    id,
    workspaceId: 'workspace-1',
    name: 'streaming session',
    messages: [
      { id: `${id}-user`, role: 'user', content: 'question', timestamp: 1 },
      assistantMessage,
    ],
    isProcessing: true,
    // Explicit fallback overrides: a text delta must not shift any metadata
    // field (the card facts note the fallbacks — lastFinalMessageId /
    // messageCount — would move without them).
    lastMessageAt: 2,
    lastMessageRole: 'assistant',
    lastFinalMessageId: `${id}-assistant`,
    messageCount: 2,
    permissionMode: 'ask',
    supportsBranching: true,
  } as Session
}

/** Grown-last-message updater — the shape of a renderer text delta. */
function appendDelta(prev: Session | null): Session | null {
  if (!prev) return prev
  const messages = [...prev.messages]
  const last = messages[messages.length - 1]!
  messages[messages.length - 1] = { ...last, content: `${last.content}x` }
  return { ...prev, messages }
}

describe('POO-416 C1 metadata map value-commit', () => {
  it('100 streaming deltas notify sessionMetaMapAtom subscribers 0 times and keep the map identity', () => {
    const store = createStore()
    const sessionId = 'stream-1'
    store.set(sessionAtomFamily(sessionId), streamingSession(sessionId))
    store.set(updateSessionAtom, sessionId, prev => prev)

    let notifications = 0
    let notifiedMap: unknown = null
    store.sub(sessionMetaMapAtom, () => {
      notifications += 1
      notifiedMap = store.get(sessionMetaMapAtom)
    })

    const mapBefore = store.get(sessionMetaMapAtom)
    const entryBefore = mapBefore.get(sessionId)

    for (let delta = 0; delta < 100; delta++) {
      store.set(updateSessionAtom, sessionId, appendDelta)
    }

    const mapAfter = store.get(sessionMetaMapAtom)
    expect(notifications).toBe(0)
    expect(notifiedMap).toBe(null)
    expect(mapAfter).toBe(mapBefore)
    expect(mapAfter.get(sessionId)).toBe(entryBefore)
    // The session atom itself DID absorb the deltas (streaming content flows).
    const streamedSession = store.get(sessionAtomFamily(sessionId))
    expect(streamedSession?.messages[1]?.content).toBe(`${'answer'}${'x'.repeat(100)}`)
  })

  it('a rename, a changed tokenUsage and an isProcessing flip each notify exactly once', () => {
    const store = createStore()
    const sessionId = 'stream-1'
    store.set(sessionAtomFamily(sessionId), streamingSession(sessionId))
    store.set(updateSessionAtom, sessionId, prev => prev)

    let notifications = 0
    store.sub(sessionMetaMapAtom, () => { notifications += 1 })

    notifications = 0
    store.set(updateSessionAtom, sessionId, prev => prev ? { ...prev, name: 'renamed' } : prev)
    expect(notifications).toBe(1)

    // Adding a tokenUsage field is a real change (key appears on one side only).
    notifications = 0
    store.set(updateSessionAtom, sessionId, prev => prev
      ? { ...prev, tokenUsage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, costUsd: 0.01, contextTokens: 1000 } }
      : prev)
    expect(notifications).toBe(1)

    // Replacing it with a NEW object carrying identical values is NOT a
    // change (by-value comparison reaches into object fields).
    notifications = 0
    store.set(updateSessionAtom, sessionId, prev => prev
      ? { ...prev, tokenUsage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, costUsd: 0.01, contextTokens: 1000 } }
      : prev)
    expect(notifications).toBe(0)

    // A real tokenUsage change notifies once.
    notifications = 0
    store.set(updateSessionAtom, sessionId, prev => prev
      ? { ...prev, tokenUsage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, costUsd: 0.02, contextTokens: 1000 } }
      : prev)
    expect(notifications).toBe(1)

    // Stop generating (isProcessing flip) notifies once.
    notifications = 0
    store.set(updateSessionAtom, sessionId, prev => prev ? { ...prev, isProcessing: false } : prev)
    expect(notifications).toBe(1)
  })

  it('commitSessionMetaIfChanged treats a key added/removed on the meta as a change', () => {
    const store = createStore()
    const sessionId = 'keys-1'
    store.set(sessionMetaMapAtom, new Map([[sessionId, { id: sessionId, workspaceId: 'ws' }]]))

    // Same fields → no write.
    const before = store.get(sessionMetaMapAtom)
    commitSessionMetaIfChanged(store, sessionId, { id: sessionId, workspaceId: 'ws' })
    expect(store.get(sessionMetaMapAtom)).toBe(before)

    // Extra key → write.
    commitSessionMetaIfChanged(store, sessionId, { id: sessionId, workspaceId: 'ws', hidden: true })
    expect(store.get(sessionMetaMapAtom)).not.toBe(before)

    // Missing key (field disappeared) → write.
    const withExtra = store.get(sessionMetaMapAtom)
    commitSessionMetaIfChanged(store, sessionId, { id: sessionId, workspaceId: 'ws' })
    expect(store.get(sessionMetaMapAtom)).not.toBe(withExtra)
  })

  it('commitSessionMetaIfChanged still writes a first entry for an unknown session', () => {
    const store = createStore()
    commitSessionMetaIfChanged(store, 'fresh', { id: 'fresh', workspaceId: 'ws' })
    expect(store.get(sessionMetaMapAtom).get('fresh')?.id).toBe('fresh')
    expect(store.get(sessionMetaMapAtom).size).toBe(1)
  })

  it('extractSessionMeta output for a delta-unchanged session compares equal (documented guard)', () => {
    // Pins the premise the skip rests on: two extractions of the same
    // session are value-equal even though every call returns a new object.
    const session = streamingSession('premise-1')
    expect(sessionMetaEquals(extractSessionMeta(session), extractSessionMeta(session))).toBe(true)
  })
})
