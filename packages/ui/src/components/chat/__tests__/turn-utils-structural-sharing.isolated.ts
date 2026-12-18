/**
 * POO-416 C6-③ — `groupMessagesByTurn` structural sharing (turn-utils C3).
 *
 * The optional `previous` argument must reuse the PREVIOUS turn object for
 * every turn whose provenance (sorted source message references + the
 * external messages the flush consumed + the option value) is unchanged, and
 * build a fresh object otherwise. In every scenario the returned array must
 * deep-equal a full recomputation without `previous`. Run per-file:
 * `bun test ./packages/ui/src/components/chat/__tests__/turn-utils-structural-sharing.isolated.ts`
 */
import { describe, expect, it } from 'bun:test'
import { groupMessagesByTurn, type Turn } from '../turn-utils'
import type { Message } from '@polo-ai/core'

let clock = 0
function message(partial: Partial<Message> & { id: string; role: Message['role'] }): Message {
  clock += 1
  return { content: `content:${partial.id}`, timestamp: clock, ...partial } as Message
}

const finalAssistant = (id: string, text = 'final answer'): Message => message({
  id, role: 'assistant', content: text, isIntermediate: false, isStreaming: false,
})

const completedTool = (id: string, name = 'Read', timestamp?: number): Message => message({
  id, role: 'tool', content: 'tool ok', toolName: name, toolStatus: 'completed', toolResult: 'tool ok', timestamp,
})

/** All turns fresh objects, pairwise, by identity. */
function assertAllFresh(next: Turn[], prev: Turn[], label: string) {
  expect(next.length, `${label}: turn count changed`).toBe(prev.length)
  for (let i = 0; i < next.length; i++) {
    expect(next[i], `${label}: turn #${i} (${prev[i]?.type}) was reused, expected a fresh object`).not.toBe(prev[i])
  }
}

describe('POO-416 C3 turn structural sharing', () => {
  it('append at the end: every existing turn keeps identity, only the new turn is built', () => {
    const base = [
      message({ id: 'u1', role: 'user' }),
      finalAssistant('a1'),
      message({ id: 'u2', role: 'user' }),
      finalAssistant('a2'),
    ]
    const turns0 = groupMessagesByTurn(base, { isSessionProcessing: false })
    expect(turns0.length).toBe(4)

    const appended = [...base, message({ id: 'u3', role: 'user' })]
    const turns1 = groupMessagesByTurn(appended, { isSessionProcessing: false }, turns0)

    expect(turns1.length).toBe(5)
    for (let i = 0; i < 4; i++) expect(turns1[i]).toBe(turns0[i])
    expect(turns1[4]?.type).toBe('user')
    expect(turns1[4]).not.toBe(turns0[4])
    // Field-for-field identical to a from-scratch computation.
    expect(turns1).toStrictEqual(groupMessagesByTurn(appended, { isSessionProcessing: false }))
  })

  it('streaming growth of the last message: earlier turns keep identity, the open turn rebuilds', () => {
    const base = [
      message({ id: 'u1', role: 'user' }),
      finalAssistant('a1'),
      message({ id: 'u2', role: 'user' }),
      message({ id: 'a2', role: 'assistant', content: 'stream', isIntermediate: false, isStreaming: true }),
    ]
    const streaming = { isSessionProcessing: true } as const
    const turns0 = groupMessagesByTurn(base, streaming)
    expect(turns0.length).toBe(4)

    // One text delta: the last message object is replaced with grown content.
    const grown = base.map((m, index) => index === 3
      ? { ...m, content: 'stream + more' }
      : m)
    const turns1 = groupMessagesByTurn(grown, streaming, turns0)

    expect(turns1.length).toBe(4)
    for (let i = 0; i < 3; i++) expect(turns1[i]).toBe(turns0[i])
    expect(turns1[3]).not.toBe(turns0[3])
    expect(turns1).toStrictEqual(groupMessagesByTurn(grown, streaming))
  })

  it('middle insertion (branch edit): turns before the edit keep identity, regenerated turns are new', () => {
    const base = [
      message({ id: 'u1', role: 'user' }),
      finalAssistant('a1'),
      message({ id: 'u2', role: 'user' }),
      finalAssistant('a2'),
    ]
    const opts = { isSessionProcessing: false } as const
    const turns0 = groupMessagesByTurn(base, opts)

    // Branch edit at u2: u2/a2 are regenerated as NEW objects with new ids.
    const edited = [
      base[0]!,
      base[1]!,
      message({ id: 'u2-edited', role: 'user', content: 'edited question' }),
      finalAssistant('a2-regenerated'),
    ]
    const turns1 = groupMessagesByTurn(edited, opts, turns0)

    expect(turns1.length).toBe(4)
    expect(turns1[0]).toBe(turns0[0]) // untouched turn before the edit
    expect(turns1[1]).toBe(turns0[1]) // untouched turn before the edit
    expect(turns1[2]).not.toBe(turns0[2])
    expect(turns1[3]).not.toBe(turns0[3])
    expect(turns1).toStrictEqual(groupMessagesByTurn(edited, opts))
  })

  it('message spliced into a history turn: that turn rebuilds, earlier turns keep identity', () => {
    const base = [
      message({ id: 'u1', role: 'user' }),
      completedTool('t1'),
      finalAssistant('a1'),
      message({ id: 'u2', role: 'user' }),
      finalAssistant('a2'),
    ]
    const opts = { isSessionProcessing: false } as const
    const turns0 = groupMessagesByTurn(base, opts)
    // [user u1] [assistant t1+a1] [user u2] [assistant a2]
    expect(turns0.length).toBe(4)
    expect(turns0[1]?.type).toBe('assistant')

    // A late-arriving tool message joins the FIRST assistant turn (explicit
    // timestamp slots it between t1 and a1 in the sorted order).
    const spliced = [
      base[0]!,
      base[1]!,
      completedTool('t1b', 'Read', 2.5),
      base[2]!,
      base[3]!,
      base[4]!,
    ]
    const turns1 = groupMessagesByTurn(spliced, opts, turns0)

    expect(turns1.length).toBe(4)
    expect(turns1[0]).toBe(turns0[0]) // user turn before the splice
    expect(turns1[1]).not.toBe(turns0[1]) // the turn that absorbed the splice
    expect(turns1).toStrictEqual(groupMessagesByTurn(spliced, opts))
  })

  it('a steered message drained into a turn is part of its provenance', () => {
    const steeredUser = (id: string, slug: string): Message => message({
      id, role: 'user', steered: true,
      skillMentions: [{ slug, state: 'resolved', source: 'project' }],
    })
    // u2 steers INTO the gap after a1's reply; u3 steers on top of it. a2's
    // terminal flush dequeues the head (u2) and drains u3 into a2 — so both
    // steered rows feed a2's usedSkills from OUTSIDE a2's message slice.
    const base = [
      message({ id: 'u1', role: 'user', skillMentions: [{ slug: 'base', state: 'resolved' }] }),
      finalAssistant('a1'),
      steeredUser('u2', 'steer-one'),
      steeredUser('u3', 'steer-two'),
      finalAssistant('a2'),
    ]
    const opts = { isSessionProcessing: false } as const

    const turns0 = groupMessagesByTurn(base, opts)
    const replyTurn = turns0[turns0.length - 1]
    expect(replyTurn?.type).toBe('assistant')
    // named from the queue head (u2) + the drained steered row (u3)
    expect(replyTurn?.type === 'assistant' ? replyTurn.usedSkills?.map(s => s.slug) : null)
      .toStrictEqual(['steer-one', 'steer-two'])

    // Same inputs again → the reply turn is reused as the SAME object.
    const turns1 = groupMessagesByTurn(base, opts, turns0)
    expect(turns1[turns1.length - 1]).toBe(turns0[turns0.length - 1])

    // Replacing a drained message (its skillMentions feed the turn's
    // usedSkills) must rebuild the turn, not reuse a stale one.
    const replacedSteer = base.map((m, index) => index === 3
      ? steeredUser('u3-other', 'steer-other')
      : m)
    const turns2 = groupMessagesByTurn(replacedSteer, opts, turns0)
    expect(turns2[turns2.length - 1]).not.toBe(turns0[turns0.length - 1])
    expect(turns2).toStrictEqual(groupMessagesByTurn(replacedSteer, opts))
  })

  it('an option flip invalidates reuse everywhere (options are part of the provenance)', () => {
    const base = [
      message({ id: 'u1', role: 'user' }),
      finalAssistant('a1'),
    ]
    const turns0 = groupMessagesByTurn(base, { isSessionProcessing: true })
    const turns1 = groupMessagesByTurn(base, { isSessionProcessing: false }, turns0)
    assertAllFresh(turns1, turns0, 'option flip')
    expect(turns1).toStrictEqual(groupMessagesByTurn(base, { isSessionProcessing: false }))
  })

  it('a previous array without provenance (hand-built by a caller) is safe and changes nothing', () => {
    const base = [
      message({ id: 'u1', role: 'user' }),
      finalAssistant('a1'),
    ]
    const handBuilt: Turn[] = [{ type: 'user', message: base[0]!, timestamp: base[0]!.timestamp }]
    const expected = groupMessagesByTurn(base, { isSessionProcessing: false })
    const turns = groupMessagesByTurn(base, { isSessionProcessing: false }, handBuilt)
    expect(turns).not.toBe(expected)
    expect(turns).toStrictEqual(expected)
  })

  it('a previous array from ANOTHER session (colliding ids, different messages) is never reused', () => {
    // Message ids are only unique PER SESSION — two sessions legitimately
    // produce colliding reuse keys (user:u1). Provenance compares message
    // REFERENCES, so the foreign turns must never satisfy the match.
    const mkSession = (): Message[] => [
      message({ id: 'u1', role: 'user' }),
      finalAssistant('a1'),
    ]
    const foreign = groupMessagesByTurn(mkSession(), { isSessionProcessing: false })
    const own = mkSession()
    const turns = groupMessagesByTurn(own, { isSessionProcessing: false }, foreign)
    assertAllFresh(turns, foreign, 'foreign-session previous')
    expect(turns).toStrictEqual(groupMessagesByTurn(own, { isSessionProcessing: false }))
  })

  it('duplicate turnIds reuse positionally: each fresh turn pairs with its own previous counterpart', () => {
    // The backend reuses turnId across visually split assistant cards, so
    // the reuse candidates for `assistant:T` form a QUEUE. The pairing must
    // be positional (first fresh ↔ first previous); provenance keeps it
    // honest — a cross pairing can never match (different source slices).
    const toolWithTurnId = (id: string, turnId: string): Message => message({
      id, role: 'tool', content: id, toolName: 'Read', toolStatus: 'completed', toolResult: id, turnId,
    })
    const base = [
      message({ id: 'u1', role: 'user' }),
      toolWithTurnId('t1', 'T'),
      message({ id: 'u2', role: 'user' }),
      toolWithTurnId('t2', 'T'),
      finalAssistant('a2'),
    ]
    const opts = { isSessionProcessing: false } as const
    const turns0 = groupMessagesByTurn(base, opts)
    // [user u1] [assistant T (t1)] [user u2] [assistant T (t2 + a2)]
    expect(turns0.length).toBe(4)
    expect(turns0[1]?.type === 'assistant' ? turns0[1].turnId : null).toBe('T')
    expect(turns0[3]?.type === 'assistant' ? turns0[3].turnId : null).toBe('T')

    const turns1 = groupMessagesByTurn(base, opts, turns0)
    expect(turns1[1]).toBe(turns0[1])
    expect(turns1[3]).toBe(turns0[3])
    expect(turns1).toStrictEqual(groupMessagesByTurn(base, opts))
  })

  it('no previous argument behaves exactly as before (backward compatible)', () => {
    const base = [
      message({ id: 'u1', role: 'user' }),
      completedTool('t1'),
      finalAssistant('a1'),
    ]
    const turns = groupMessagesByTurn(base, { isSessionProcessing: false })
    // [user u1] [assistant t1 (activities) + a1 (response)]
    expect(turns.length).toBe(2)
    expect(turns[0]?.type).toBe('user')
    expect(turns[1]?.type).toBe('assistant')
    expect(turns[1]?.type === 'assistant' ? turns[1].activities.length : 0).toBe(1)
    expect(turns[1]?.type === 'assistant' ? turns[1].response?.text : null).toBe('final answer')
  })
})

// ============================================================================
// POO-416 review fix 1 — the closing flush SITE is part of a turn's output.
//
// While streaming, an open turn is snapshot by the array-end fallback
// (isComplete=false, no promoted answer). A message appended afterwards — a
// mid-stream follow-up question, a transient info line, an auth request, an
// error — closes that turn through a DIFFERENT site, and the site changes
// the result: the user / auth-request / error / warning sites complete the
// turn (the intermediate-promotion branch may fire), the info site flushes
// it interrupted. The turn's source slice is unchanged by all of this, so
// the site message itself is part of the provenance: appending such a
// message with isProcessing UNCHANGED must rebuild the open turn, never
// reuse the previous object (a reused one would keep the card on
// "Thinking…" and hide the promoted answer until isProcessing flips).
// ============================================================================

const intermediateText = (id: string, text: string): Message => message({
  id, role: 'assistant', content: text, isIntermediate: true, isStreaming: false,
})
const runningTool = (id: string, name = 'Bash'): Message => message({
  id, role: 'tool', content: 'working…', toolName: name, toolStatus: 'running',
})

describe('POO-416 review fix 1 — flush site is part of the provenance', () => {
  const streaming = { isSessionProcessing: true } as const

  it('append a user follow-up (tool done + intermediate text): the open turn rebuilds and its answer is promoted', () => {
    const base = [
      message({ id: 'u1', role: 'user' }),
      completedTool('t1'),
      intermediateText('m1', 'partial thought'),
    ]
    const turns0 = groupMessagesByTurn(base, streaming)
    expect(turns0.length).toBe(2)
    // Array-end snapshot while streaming: incomplete, nothing promoted yet.
    expect(turns0[1]?.type === 'assistant' ? turns0[1].isComplete : null).toBe(false)
    expect(turns0[1]?.type === 'assistant' ? turns0[1].response : undefined).toBeUndefined()

    // Follow-up question mid-stream — isProcessing UNCHANGED.
    const appended = [...base, message({ id: 'u2', role: 'user' })]
    const turns1 = groupMessagesByTurn(appended, streaming, turns0)

    // The untouched user turn keeps identity; the closed turn must be fresh.
    expect(turns1[0]).toBe(turns0[0])
    expect(turns1[1]).not.toBe(turns0[1])
    expect(turns1[1]?.type === 'assistant' ? turns1[1].isComplete : null).toBe(true)
    expect(turns1[1]?.type === 'assistant' ? turns1[1].response?.text : null).toBe('partial thought')
    expect(turns1).toStrictEqual(groupMessagesByTurn(appended, streaming))
  })

  it('append a user follow-up (final answer streaming): the open turn rebuilds with isComplete', () => {
    const base = [
      message({ id: 'u1', role: 'user' }),
      message({ id: 'a1', role: 'assistant', content: 'typing…', isIntermediate: false, isStreaming: true }),
    ]
    const turns0 = groupMessagesByTurn(base, streaming)
    expect(turns0.length).toBe(2)
    expect(turns0[1]?.type === 'assistant' ? turns0[1].isComplete : null).toBe(false)

    const appended = [...base, message({ id: 'u2', role: 'user' })]
    const turns1 = groupMessagesByTurn(appended, streaming, turns0)

    expect(turns1[0]).toBe(turns0[0])
    expect(turns1[1]).not.toBe(turns0[1])
    expect(turns1[1]?.type === 'assistant' ? turns1[1].isComplete : null).toBe(true)
    expect(turns1[1]?.type === 'assistant' ? turns1[1].response?.text : null).toBe('typing…')
    expect(turns1).toStrictEqual(groupMessagesByTurn(appended, streaming))
  })

  it('append an info interruption: the open turn rebuilds interrupted (running tool → error)', () => {
    const base = [
      message({ id: 'u1', role: 'user' }),
      runningTool('t1'),
    ]
    const turns0 = groupMessagesByTurn(base, streaming)
    expect(turns0.length).toBe(2)
    expect(turns0[1]?.type === 'assistant' ? turns0[1].isComplete : null).toBe(false)

    const appended = [...base, message({ id: 'i1', role: 'info', content: 'interrupted by the user' })]
    const turns1 = groupMessagesByTurn(appended, streaming, turns0)

    // [user u1] [assistant (interrupted)] [system i1]
    expect(turns1.length).toBe(3)
    expect(turns1[0]).toBe(turns0[0])
    expect(turns1[1]).not.toBe(turns0[1])
    const rebuilt = turns1[1]
    expect(rebuilt?.type === 'assistant' ? rebuilt.isComplete : null).toBe(true)
    expect(rebuilt?.type === 'assistant' ? rebuilt.activities[0]?.status : null).toBe('error')
    expect(turns1).toStrictEqual(groupMessagesByTurn(appended, streaming))
  })

  it('append an auth request: the open turn rebuilds completed', () => {
    const base = [
      message({ id: 'u1', role: 'user' }),
      runningTool('t1'),
    ]
    const turns0 = groupMessagesByTurn(base, streaming)
    expect(turns0.length).toBe(2)
    expect(turns0[1]?.type === 'assistant' ? turns0[1].isComplete : null).toBe(false)

    const appended = [...base, message({ id: 'auth1', role: 'auth-request', content: 'credentials needed' })]
    const turns1 = groupMessagesByTurn(appended, streaming, turns0)

    // [user u1] [assistant (completed)] [auth-request]
    expect(turns1.length).toBe(3)
    expect(turns1[0]).toBe(turns0[0])
    expect(turns1[1]).not.toBe(turns0[1])
    expect(turns1[1]?.type === 'assistant' ? turns1[1].isComplete : null).toBe(true)
    expect(turns1).toStrictEqual(groupMessagesByTurn(appended, streaming))
  })

  it('append an error: the open turn rebuilds completed and its answer is promoted', () => {
    const base = [
      message({ id: 'u1', role: 'user' }),
      completedTool('t1'),
      intermediateText('m1', 'partial thought'),
    ]
    const turns0 = groupMessagesByTurn(base, streaming)
    expect(turns0.length).toBe(2)
    expect(turns0[1]?.type === 'assistant' ? turns0[1].isComplete : null).toBe(false)

    const appended = [...base, message({ id: 'e1', role: 'error', content: 'stream failed' })]
    const turns1 = groupMessagesByTurn(appended, streaming, turns0)

    // [user u1] [assistant (completed, promoted)] [system e1]
    expect(turns1.length).toBe(3)
    expect(turns1[0]).toBe(turns0[0])
    expect(turns1[1]).not.toBe(turns0[1])
    expect(turns1[1]?.type === 'assistant' ? turns1[1].isComplete : null).toBe(true)
    expect(turns1[1]?.type === 'assistant' ? turns1[1].response?.text : null).toBe('partial thought')
    expect(turns1).toStrictEqual(groupMessagesByTurn(appended, streaming))
  })

  it('a turn closed by the array-end fallback keeps sharing with another array-end flush', () => {
    // The fix must not overcorrect: the SAME site (array-end, undefined)
    // with the same sources still reuses — streaming snapshot → snapshot.
    const base = [
      message({ id: 'u1', role: 'user' }),
      message({ id: 'a1', role: 'assistant', content: 'typing…', isIntermediate: false, isStreaming: true }),
    ]
    const turns0 = groupMessagesByTurn(base, streaming)
    const grown = base.map((m, index) => index === 1 ? { ...m, content: 'typing… more' } : m)
    const turns1 = groupMessagesByTurn(grown, streaming, turns0)
    expect(turns1[0]).toBe(turns0[0])
    expect(turns1[1]).not.toBe(turns0[1]) // the grown message changed the slice
    expect(turns1).toStrictEqual(groupMessagesByTurn(grown, streaming))
  })
})
