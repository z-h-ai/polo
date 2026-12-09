/**
 * Tests for the per-turn "used skills" computation in turn-utils.ts (POO-293).
 *
 * groupMessagesByTurn() attaches `usedSkills` to each assistant turn:
 * - Named — the starting user message's resolved `skillMentions` snapshot.
 * - Automatic — completed top-level tool activities with `toolDisplayMeta.skill`.
 * Named first, deduped by slug; absent when the turn used no skills.
 */

import { describe, it, expect } from 'bun:test'
import { groupMessagesByTurn, type AssistantTurn } from '../turn-utils'
import type { Message } from '@polo-ai/core'

// ============================================================================
// Test Helpers
// ============================================================================

let messageIdCounter = 0

function resetCounters() {
  messageIdCounter = 0
}

function createUserMessage(
  content = 'Hello',
  overrides: Partial<Message> = {}
): Message {
  return {
    id: `user-${++messageIdCounter}`,
    role: 'user',
    content,
    timestamp: Date.now() + messageIdCounter * 100,
    ...overrides,
  }
}

function createToolMessage(
  overrides: Partial<Message> = {}
): Message {
  return {
    id: `tool-${++messageIdCounter}`,
    role: 'tool',
    content: 'Tool result',
    timestamp: Date.now() + messageIdCounter * 100,
    toolName: 'Read',
    toolUseId: `tu-${messageIdCounter}`,
    toolStatus: 'completed',
    toolResult: 'Tool result',
    turnId: 'turn-1',
    ...overrides,
  }
}

/** Completed top-level tool read carrying a skill marker (automatic hit) */
function createSkillReadMessage(
  skill: { slug: string; name: string; source: 'project' | 'space'; skillId?: string },
  overrides: Partial<Message> = {}
): Message {
  return createToolMessage({
    toolDisplayMeta: { displayName: 'Read', skill },
    ...overrides,
  })
}

function createAssistantMessage(isStreaming = false, overrides: Partial<Message> = {}): Message {
  return {
    id: `assistant-${++messageIdCounter}`,
    role: 'assistant',
    content: 'Response text',
    timestamp: Date.now() + messageIdCounter * 100,
    isStreaming,
    isIntermediate: false,
    turnId: 'turn-1',
    ...overrides,
  }
}

function getLastAssistantTurn(turns: ReturnType<typeof groupMessagesByTurn>): AssistantTurn | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i]?.type === 'assistant') {
      return turns[i] as AssistantTurn
    }
  }
  return undefined
}

// ============================================================================
// usedSkills Tests
// ============================================================================

describe('groupMessagesByTurn usedSkills (POO-293)', () => {
  it('omits usedSkills when the turn used no skills', () => {
    resetCounters()
    const messages = [
      createUserMessage('Do the thing'),
      createToolMessage(),
      createAssistantMessage(),
    ]

    const turn = getLastAssistantTurn(groupMessagesByTurn(messages))
    expect(turn).toBeDefined()
    expect(turn!.usedSkills).toBeUndefined()
  })

  it('omits usedSkills when mentions exist but none resolved', () => {
    resetCounters()
    const messages = [
      createUserMessage('Use [skill:gone]', {
        skillMentions: [
          { slug: 'gone', state: 'not_found' },
          { slug: 'off', state: 'disabled', name: 'Off' },
        ],
      }),
      createAssistantMessage(),
    ]

    const turn = getLastAssistantTurn(groupMessagesByTurn(messages))
    expect(turn).toBeDefined()
    expect(turn!.usedSkills).toBeUndefined()
  })

  it('attaches one named skill from the resolved mention snapshot', () => {
    resetCounters()
    const messages = [
      createUserMessage('Use [skill:release-checklist]', {
        skillMentions: [
          { slug: 'release-checklist', state: 'resolved', name: '发布检查清单', source: 'project', skillId: 'ps-1' },
        ],
      }),
      createAssistantMessage(),
    ]

    const turn = getLastAssistantTurn(groupMessagesByTurn(messages))
    expect(turn!.usedSkills).toEqual([
      { slug: 'release-checklist', name: '发布检查清单', source: 'project', skillId: 'ps-1' },
    ])
  })

  it('keeps snapshot order for two named skills and falls back to slug as name', () => {
    resetCounters()
    const messages = [
      createUserMessage('Use two', {
        skillMentions: [
          { slug: 'release-checklist', state: 'resolved', name: '发布检查清单', source: 'project', skillId: 'ps-1' },
          { slug: 'meeting-notes', state: 'resolved' },
        ],
      }),
      createAssistantMessage(),
    ]

    const turn = getLastAssistantTurn(groupMessagesByTurn(messages))
    expect(turn!.usedSkills).toEqual([
      { slug: 'release-checklist', name: '发布检查清单', source: 'project', skillId: 'ps-1' },
      { slug: 'meeting-notes', name: 'meeting-notes', source: 'project', skillId: undefined },
    ])
  })

  it('combines named and automatic hits with named first', () => {
    resetCounters()
    const messages = [
      createUserMessage('Use [skill:release-checklist]', {
        skillMentions: [
          { slug: 'release-checklist', state: 'resolved', name: '发布检查清单', source: 'project', skillId: 'ps-1' },
        ],
      }),
      // Two automatic reads: the later-timestamped one must still follow the
      // named entry (activities are timestamp-sorted before the computation).
      // Both reads sit INSIDE the turn (before the final response): since the
      // FIFO queue change (POO-293 P2-3) an orphan trailing turn no longer
      // inherits the user message's snapshot.
      createSkillReadMessage({ slug: 'meeting-notes', name: '会议纪要整理', source: 'space' }, { timestamp: Date.now() + 300 }),
      createSkillReadMessage({ slug: 'api-docs', name: '接口文档生成', source: 'space' }, { timestamp: Date.now() + 200 }),
      createAssistantMessage(),
    ]

    const turn = getLastAssistantTurn(groupMessagesByTurn(messages))
    expect(turn!.usedSkills).toEqual([
      { slug: 'release-checklist', name: '发布检查清单', source: 'project', skillId: 'ps-1' },
      { slug: 'api-docs', name: '接口文档生成', source: 'space', skillId: undefined },
      { slug: 'meeting-notes', name: '会议纪要整理', source: 'space', skillId: undefined },
    ])
  })

  it('dedupes a skill that was both named and read', () => {
    resetCounters()
    const messages = [
      createUserMessage('Use [skill:release-checklist]', {
        skillMentions: [
          { slug: 'release-checklist', state: 'resolved', name: '发布检查清单', source: 'project', skillId: 'ps-1' },
        ],
      }),
      createSkillReadMessage({ slug: 'release-checklist', name: '发布检查清单', source: 'project', skillId: 'ps-1' }),
      createAssistantMessage(),
    ]

    const turn = getLastAssistantTurn(groupMessagesByTurn(messages))
    expect(turn!.usedSkills).toEqual([
      { slug: 'release-checklist', name: '发布检查清单', source: 'project', skillId: 'ps-1' },
    ])
  })

  it('does not count sub-agent reads (parentId set)', () => {
    resetCounters()
    const messages = [
      createUserMessage('Go'),
      createSkillReadMessage(
        { slug: 'meeting-notes', name: '会议纪要整理', source: 'space' },
        { parentToolUseId: 'parent-task-1' }
      ),
      createAssistantMessage(),
    ]

    const turn = getLastAssistantTurn(groupMessagesByTurn(messages))
    expect(turn!.usedSkills).toBeUndefined()
  })

  it('does not count failed tool reads', () => {
    resetCounters()
    const messages = [
      createUserMessage('Go'),
      createSkillReadMessage(
        { slug: 'meeting-notes', name: '会议纪要整理', source: 'space' },
        { isError: true, toolStatus: undefined }
      ),
      createAssistantMessage(),
    ]

    const turn = getLastAssistantTurn(groupMessagesByTurn(messages))
    expect(turn!.usedSkills).toBeUndefined()
  })

  it('keeps usedSkills across a JSON round-trip (history reload)', () => {
    resetCounters()
    const messages: Message[] = [
      createUserMessage('Use [skill:release-checklist]', {
        skillMentions: [
          { slug: 'release-checklist', state: 'resolved', name: '发布检查清单', source: 'project', skillId: 'ps-1' },
        ],
      }),
      createSkillReadMessage({ slug: 'meeting-notes', name: '会议纪要整理', source: 'space' }),
      createAssistantMessage(),
    ]

    const direct = getLastAssistantTurn(groupMessagesByTurn(messages))
    const reloaded = getLastAssistantTurn(
      groupMessagesByTurn(JSON.parse(JSON.stringify(messages)) as Message[])
    )
    expect(reloaded!.usedSkills).toEqual(direct!.usedSkills)
    expect(reloaded!.usedSkills).toHaveLength(2)
  })

  it('uses each turn\'s own starting user message snapshot', () => {
    resetCounters()
    const messages = [
      createUserMessage('Use [skill:release-checklist]', {
        skillMentions: [
          { slug: 'release-checklist', state: 'resolved', name: '发布检查清单', source: 'project', skillId: 'ps-1' },
        ],
      }),
      createAssistantMessage(),
      createUserMessage('Next question without mentions'),
      createAssistantMessage(),
    ]

    const turns = groupMessagesByTurn(messages)
    const assistantTurns = turns.filter((turn): turn is AssistantTurn => turn.type === 'assistant')
    expect(assistantTurns).toHaveLength(2)
    expect(assistantTurns[0]!.usedSkills).toEqual([
      { slug: 'release-checklist', name: '发布检查清单', source: 'project', skillId: 'ps-1' },
    ])
    expect(assistantTurns[1]!.usedSkills).toBeUndefined()
  })
})

// ============================================================================
// FIFO attribution: named skills come from the oldest UNANSWERED user message
// (POO-293 review P2-3). A queued/steer message must not steal the snapshot
// from the reply still in progress.
// ============================================================================

function usedSlugs(turn: AssistantTurn | undefined): string[] {
  return (turn?.usedSkills ?? []).map(skill => skill.slug)
}

describe('groupMessagesByTurn FIFO unanswered-user-message queue (POO-293 P2-3)', () => {
  /** Skill read messages with distinct slugs so automatic vs named entries are distinguishable */
  function readSkill(slug: string, overrides: Partial<Message> = {}): Message {
    return createSkillReadMessage({ slug, name: slug, source: 'project' }, overrides)
  }

  function mentionMessage(content: string, slug: string, overrides: Partial<Message> = {}): Message {
    return createUserMessage(content, {
      skillMentions: [{ slug, state: 'resolved', name: slug, source: 'project' }],
      ...overrides,
    })
  }

  it('keeps u1\'s snapshot on the reply in progress when a queued u2 arrives mid-turn', () => {
    resetCounters()
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one'),
      mentionMessage('u2 use [skill:beta]', 'beta', { isQueued: true }),
      readSkill('read-two'),
      createAssistantMessage(), // u1's reply lands
      createAssistantMessage(), // u2's reply lands
    ]

    const turns = groupMessagesByTurn(messages, { isSessionProcessing: false })
    const assistantTurns = turns.filter((turn): turn is AssistantTurn => turn.type === 'assistant')
    expect(assistantTurns).toHaveLength(3)
    // Turn 1 (work before the queue split): named alpha + automatic read-one.
    expect(usedSlugs(assistantTurns[0])).toEqual(['alpha', 'read-one'])
    // Turn 2 carries u1's reply: named from u1 only — NOT the queued u2's beta.
    expect(usedSlugs(assistantTurns[1])).toEqual(['alpha', 'read-two'])
    // Turn 3 answers u2: named from u2.
    expect(usedSlugs(assistantTurns[2])).toEqual(['beta'])
  })

  it('attributes the same way for steer-shaped messages (same order, no isQueued flag)', () => {
    resetCounters()
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one'),
      mentionMessage('u2 steer use [skill:beta]', 'beta'),
      readSkill('read-two'),
      createAssistantMessage(), // u1's reply lands
      createAssistantMessage(), // u2's reply lands
    ]

    const turns = groupMessagesByTurn(messages, { isSessionProcessing: false })
    const assistantTurns = turns.filter((turn): turn is AssistantTurn => turn.type === 'assistant')
    expect(assistantTurns).toHaveLength(3)
    expect(usedSlugs(assistantTurns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(assistantTurns[1])).toEqual(['alpha', 'read-two'])
    expect(usedSlugs(assistantTurns[2])).toEqual(['beta'])
  })

  it('produces identical attribution without any streaming marks (history reload)', () => {
    resetCounters()
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one'),
      mentionMessage('u2 use [skill:beta]', 'beta'),
      readSkill('read-two'),
      createAssistantMessage(false, { isStreaming: undefined }),
      createAssistantMessage(false, { isStreaming: undefined }),
    ]

    const turns = groupMessagesByTurn(messages, { isSessionProcessing: false })
    const assistantTurns = turns.filter((turn): turn is AssistantTurn => turn.type === 'assistant')
    expect(assistantTurns).toHaveLength(3)
    expect(usedSlugs(assistantTurns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(assistantTurns[1])).toEqual(['alpha', 'read-two'])
    expect(usedSlugs(assistantTurns[2])).toEqual(['beta'])
  })

  it('handles two consecutively queued mentions: each reply turn takes its own asker\'s snapshot', () => {
    resetCounters()
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one'),
      mentionMessage('u2 use [skill:beta]', 'beta', { isQueued: true }),
      mentionMessage('u3 use [skill:gamma]', 'gamma', { isQueued: true }),
      createAssistantMessage(), // answers u1
      createAssistantMessage(), // answers u2
      createAssistantMessage(), // answers u3
    ]

    const turns = groupMessagesByTurn(messages, { isSessionProcessing: false })
    const assistantTurns = turns.filter((turn): turn is AssistantTurn => turn.type === 'assistant')
    expect(assistantTurns).toHaveLength(4)
    expect(usedSlugs(assistantTurns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(assistantTurns[1])).toEqual(['alpha'])
    expect(usedSlugs(assistantTurns[2])).toEqual(['beta'])
    expect(usedSlugs(assistantTurns[3])).toEqual(['gamma'])
  })

  it('releases the queue on info interruption and error turns', () => {
    resetCounters()
    // Built inline (in array order) so the shared counter — and therefore the
    // timestamps — follow the message order.
    const systemLike = (role: 'info' | 'error', content: string): Message => ({
      id: `${role}-${++messageIdCounter}`,
      role,
      content,
      timestamp: Date.now() + messageIdCounter * 100,
      isError: role === 'error' ? true : undefined,
    })
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one'),
      systemLike('info', 'Context compacted'), // interrupts u1's open turn → releases u1
      mentionMessage('u2 use [skill:beta]', 'beta'),
      readSkill('read-two'),
      systemLike('error', 'Something broke'), // ends u2's open turn → releases u2
      // B3 rule 5: the reply after the error belongs to a NEW turn (turnId
      // differs), so the lookahead at the error does not see same-turn work
      // and releases u2 — the reply inherits no mention.
      createAssistantMessage(false, { turnId: 'turn-2' }),
    ]

    const turns = groupMessagesByTurn(messages, { isSessionProcessing: false })
    const assistantTurns = turns.filter((turn): turn is AssistantTurn => turn.type === 'assistant')
    expect(assistantTurns).toHaveLength(3)
    expect(usedSlugs(assistantTurns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(assistantTurns[1])).toEqual(['beta', 'read-two'])
    expect(usedSlugs(assistantTurns[2])).toEqual([])
  })
})

// ============================================================================
// Dequeue lookahead (POO-293 B3, arbiter ruling): whether a flush may release
// the FIFO head is decided by a ONE-MESSAGE LOOKAHEAD. Only a same-turn
// tool/assistant NEXT message means the turn is still running (head stays
// queued); any other shape (plan, auth-request, an error/warning with no
// same-turn work following, a split whose turn had already ended, no open
// turn at all) ends the turn and releases the head. Legacy data without
// turnId falls back to the unique message id — the comparison never matches,
// so every flush dequeues and attribution degrades to the pre-FIFO
// nearest-user-message behavior (accepted by the ruling).
// ============================================================================

describe('groupMessagesByTurn dequeue lookahead shapes (POO-293 B3)', () => {
  function readSkill(slug: string, turnId: string | undefined, overrides: Partial<Message> = {}): Message {
    return createSkillReadMessage({ slug, name: slug, source: 'project' }, { turnId, ...overrides })
  }

  function mentionMessage(content: string, slug: string, overrides: Partial<Message> = {}): Message {
    return createUserMessage(content, {
      skillMentions: [{ slug, state: 'resolved', name: slug, source: 'project' }],
      ...overrides,
    })
  }

  function assistantReply(turnId: string | undefined, overrides: Partial<Message> = {}): Message {
    return createAssistantMessage(false, { turnId, ...overrides })
  }

  function systemLike(role: 'error' | 'warning' | 'info' | 'auth-request' | 'plan', content: string): Message {
    return {
      id: `${role}-${++messageIdCounter}`,
      role,
      content,
      timestamp: Date.now() + messageIdCounter * 100,
      isError: role === 'error' ? true : undefined,
    }
  }

  function assistantTurnsOf(turns: ReturnType<typeof groupMessagesByTurn>): AssistantTurn[] {
    return turns.filter((turn): turn is AssistantTurn => turn.type === 'assistant')
  }

  it('shape 1 (regression anchor): guided continuation keeps [a] on both halves of the split turn', () => {
    resetCounters()
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one', 'turn-1'),
      mentionMessage('u2 use [skill:beta]', 'beta', { isQueued: true }),
      readSkill('read-two', 'turn-1'), // same-turn continuation after the queue split
      assistantReply('turn-1'), // u1's reply lands
      assistantReply('turn-2'), // u2's reply lands
    ]

    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(3)
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(turns[1])).toEqual(['alpha', 'read-two'])
    expect(usedSlugs(turns[2])).toEqual(['beta'])
  })

  it('shape 2 (plan): the plan flush releases the head — plan segment [a], follow-up [b]', () => {
    resetCounters()
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one', 'turn-1'),
      systemLike('plan', 'The plan'), // the plan is the turn's final output → release u1
      mentionMessage('u2 use [skill:beta]', 'beta'),
      readSkill('read-two', 'turn-2'),
      assistantReply('turn-2'),
    ]

    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(2)
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(turns[1])).toEqual(['beta', 'read-two'])
  })

  it('shape 3 (ended on a tool call): a different-turn reply after the split → second segment [b]', () => {
    resetCounters()
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one', 'turn-1'),
      mentionMessage('u2 use [skill:beta]', 'beta'),
      // Previous turn had already ended on its tool call — the reply's
      // turnId differs from the split turn's, so u1 is released here.
      assistantReply('turn-2'),
    ]

    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(2)
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(turns[1])).toEqual(['beta'])
  })

  it('shape 4 (error with no open turn): releases the queued head — segments are [b], [c]', () => {
    resetCounters()
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      // No open turn to flush, but the error ends whatever u1 was waiting
      // for — the head is released anyway ('always' branch).
      systemLike('error', 'Something broke'),
      mentionMessage('u2 use [skill:beta]', 'beta'),
      assistantReply('turn-2'),
      mentionMessage('u3 use [skill:gamma]', 'gamma'),
      assistantReply('turn-3'),
    ]

    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(2)
    expect(usedSlugs(turns[0])).toEqual(['beta'])
    expect(usedSlugs(turns[1])).toEqual(['gamma'])
  })

  it('shape 5 (auth-request): the flush before an auth request releases the head → [a], [b]', () => {
    resetCounters()
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one', 'turn-1'),
      systemLike('auth-request', 'Credentials needed'), // the flushed turn was marked complete → release u1
      mentionMessage('u2 use [skill:beta]', 'beta'),
      assistantReply('turn-2'),
    ]

    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(2)
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(turns[1])).toEqual(['beta'])
  })

  it('shape 6 (mid-turn warning keeps the same turn running): the reply segment stays [a]', () => {
    resetCounters()
    // NOTE: no server-side evidence was found that same-turn work continues
    // after a warning (warnings surface as info events with level 'warning'),
    // so per the patch sheet this shape is asserted from the message sequence
    // itself: a same-turn read follows the warning.
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one', 'turn-1'),
      systemLike('warning', 'Something looked off'),
      readSkill('read-two', 'turn-1'), // same turn continues after the warning
      assistantReply('turn-1'),
    ]

    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(2)
    // Both segments keep u1's attribution; only the final one has a response.
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(turns[1])).toEqual(['alpha', 'read-two'])
    expect(turns[0]!.response).toBeUndefined()
    expect(turns[1]!.response).toBeDefined()
  })

  it('shape 7 (reload equivalence): shapes 1 and 3 with streaming marks removed match their live runs', () => {
    resetCounters()
    const shape1 = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one', 'turn-1'),
      mentionMessage('u2 use [skill:beta]', 'beta'),
      readSkill('read-two', 'turn-1'),
      assistantReply('turn-1', { isStreaming: undefined }),
      assistantReply('turn-2', { isStreaming: undefined }),
    ]
    const shape3 = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one', 'turn-1'),
      mentionMessage('u2 use [skill:beta]', 'beta'),
      assistantReply('turn-2', { isStreaming: undefined }),
    ]

    const shape1Live = assistantTurnsOf(groupMessagesByTurn(shape1, { isSessionProcessing: false })).map(usedSlugs)
    const shape1Reloaded = assistantTurnsOf(
      groupMessagesByTurn(JSON.parse(JSON.stringify(shape1)) as Message[], { isSessionProcessing: false })
    ).map(usedSlugs)
    expect(shape1Live).toEqual([['alpha', 'read-one'], ['alpha', 'read-two'], ['beta']])
    expect(shape1Reloaded).toEqual(shape1Live)

    const shape3Live = assistantTurnsOf(groupMessagesByTurn(shape3, { isSessionProcessing: false })).map(usedSlugs)
    const shape3Reloaded = assistantTurnsOf(
      groupMessagesByTurn(JSON.parse(JSON.stringify(shape3)) as Message[], { isSessionProcessing: false })
    ).map(usedSlugs)
    expect(shape3Live).toEqual([['alpha', 'read-one'], ['beta']])
    expect(shape3Reloaded).toEqual(shape3Live)
  })

  it('shape 8 (legacy data without turnId): degrades to nearest-user-message attribution', () => {
    resetCounters()
    // Every message lacks turnId → the rollback identity (message.id) is
    // unique per message, so the lookahead never matches a same-turn
    // continuation and the split flush dequeues. The reply segment then
    // inherits the NEAREST user message's snapshot — the pre-FIFO
    // lastUserMessage behavior the ruling accepts as the legacy degradation.
    // (Patch-sheet shape 8 text says "[a]"; the ruling's mechanism — dequeue
    // on unmatched rollback ids — yields [b] here. Implemented per the
    // ruling; flagged in the task report for sign-off.)
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one', undefined),
      mentionMessage('u2 use [skill:beta]', 'beta'),
      assistantReply(undefined),
    ]

    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(2)
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(turns[1])).toEqual(['beta'])
  })

  it('shape 9 (mid-turn credential request): auth mid-turn keeps the head — the reply segment stays [a]', () => {
    resetCounters()
    // A tool needed OAuth mid-turn: the auth-request pauses the session and
    // the SAME turn resumes after the credentials are entered (same-turn
    // read, same-turn reply). The auth flush must keep the queue head so the
    // continuation segment keeps u1's attribution — the old unconditional
    // dequeue dropped it (continuation segment without [a]).
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one', 'turn-1'),
      systemLike('auth-request', 'Credentials needed'), // mid-turn credential pause
      readSkill('read-two', 'turn-1'), // same turn continues after credentials
      assistantReply('turn-1'),
    ]

    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(2)
    // Both segments keep u1's attribution; only the final one has a response.
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(turns[1])).toEqual(['alpha', 'read-two'])
    expect(turns[0]!.response).toBeUndefined()
    expect(turns[1]!.response).toBeDefined()
  })
})
