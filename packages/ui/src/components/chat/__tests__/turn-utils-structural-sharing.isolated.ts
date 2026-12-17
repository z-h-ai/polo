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
  expect(next.length).toBe(prev.length)
  for (let i = 0; i < next.length; i++) {
    expect(next[i]).not.toBe(prev[i])
  }
  void label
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
    expect(turns1).toEqual(groupMessagesByTurn(appended, { isSessionProcessing: false }))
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
    expect(turns1).toEqual(groupMessagesByTurn(grown, streaming))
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
    expect(turns1).toEqual(groupMessagesByTurn(edited, opts))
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
    expect(turns1).toEqual(groupMessagesByTurn(spliced, opts))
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
      .toEqual(['steer-one', 'steer-two'])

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
    expect(turns2).toEqual(groupMessagesByTurn(replacedSteer, opts))
  })

  it('an option flip invalidates reuse everywhere (options are part of the provenance)', () => {
    const base = [
      message({ id: 'u1', role: 'user' }),
      finalAssistant('a1'),
    ]
    const turns0 = groupMessagesByTurn(base, { isSessionProcessing: true })
    const turns1 = groupMessagesByTurn(base, { isSessionProcessing: false }, turns0)
    assertAllFresh(turns1, turns0, 'option flip')
    expect(turns1).toEqual(groupMessagesByTurn(base, { isSessionProcessing: false }))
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
    expect(turns).toEqual(expected)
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
