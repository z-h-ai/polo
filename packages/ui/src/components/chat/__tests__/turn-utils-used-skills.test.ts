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
    // POO-293 B5: real Claude sessions mint a NEW `msg_…` turnId for every
    // API message — 37 distinct ids were observed inside ONE real user turn
    // — so the default fixture gives each message its own id. No dequeue
    // rule may depend on turnId matching (or differing) across messages.
    turnId: `msg-${messageIdCounter}`,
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
    // Same real-shape default as tools above: every API message carries its
    // own `msg-…` id (POO-293 B5 — turnId identifies an API message, not a
    // user-visible turn).
    turnId: `msg-${messageIdCounter}`,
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
// from the reply still in progress. POO-293 B5: the fixtures give every API
// message a DISTINCT `msg-…` turnId (real Claude shape) — these attributions
// must hold regardless of turnId, since the B5 dequeue rules are turnId-free.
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
      // B5 rule 5: the error releases the head 'always' — whatever u2 awaited
      // ended here, so the following reply inherits no mention.
      createAssistantMessage(false),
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
// Dequeue shapes (POO-293 B5, arbiter re-ruling): the B3 turnId lookahead is
// DELETED — real-session data shows turnId identifies an API message, not a
// user-visible turn (Claude: a new `msg_…` per API message; Pi: bare
// `pi-turn-N` for tools, `pi-turn-N__mK` for text segments). Whether a flush
// releases the FIFO head depends ONLY on which flush site fires:
//   1. final response → dequeue; 2. session-complete → dequeue when stopped;
//   3. plan → dequeue; 4. info interruption → dequeue; 5. error/warning →
//   'always'; 6. user split → NEVER; 7. auth-request → NEVER;
//   8. EVERY terminal dequeue then drains following heads stamped
//   `steered === true` (the server's persisted admission flag — steered into
//   the turn just answered). B6 re-ruling: `isQueued` is NOT a usable signal —
//   the replay flip re-persists `isQueued: false` and the renderer flips it
//   on 'processing', so ordinary queued messages would be drained by the
//   wrong turn and lose their own「已使用技能」row.
// The fixtures below use REAL message-id shapes (Pi-style helpers, Claude-style
// distinct `msg_…`) to prove the rules are turnId-free.
// ============================================================================

describe('groupMessagesByTurn dequeue shapes (POO-293 B5)', () => {
  function readSkill(slug: string, turnId?: string, overrides: Partial<Message> = {}): Message {
    return createSkillReadMessage({ slug, name: slug, source: 'project' }, turnId === undefined ? overrides : { turnId, ...overrides })
  }

  function mentionMessage(content: string, slug: string, overrides: Partial<Message> = {}): Message {
    return createUserMessage(content, {
      skillMentions: [{ slug, state: 'resolved', name: slug, source: 'project' }],
      ...overrides,
    })
  }

  /** Pi-style read: tools carry the BARE segment id (no suffix) */
  function piRead(slug: string, segment: number, overrides: Partial<Message> = {}): Message {
    return readSkill(slug, `pi-turn-${segment}`, overrides)
  }

  /** Pi-style assistant message: text segments carry the `__mK` suffix */
  function piAssistant(
    segment: number,
    overrides: Partial<Message> = {}
  ): Message {
    return createAssistantMessage(false, { turnId: `pi-turn-${segment}__mK`, ...overrides })
  }

  /** Pi-style intermediate commentary inside a turn */
  function piIntermediate(text: string, segment: number): Message {
    return createAssistantMessage(false, {
      content: text,
      isIntermediate: true,
      turnId: `pi-turn-${segment}__mK`,
    })
  }

  function systemLike(role: 'error' | 'warning' | 'info' | 'auth-request' | 'plan', content: string, overrides: Partial<Message> = {}): Message {
    return {
      id: `${role}-${++messageIdCounter}`,
      role,
      content,
      timestamp: Date.now() + messageIdCounter * 100,
      isError: role === 'error' ? true : undefined,
      ...overrides,
    }
  }

  function assistantTurnsOf(turns: ReturnType<typeof groupMessagesByTurn>): AssistantTurn[] {
    return turns.filter((turn): turn is AssistantTurn => turn.type === 'assistant')
  }

  it('shape 1 (regression anchor, Pi real ids): queued split after the last tool keeps [a] on both halves, u2 answers [b]', () => {
    resetCounters()
    // u2 queues between the last tool and the final reply of u1's turn. Every
    // message carries a REAL Pi id — tools bare `pi-turn-N`, text `__mK`
    // suffixed, and the two halves deliberately use DIFFERENT segment ids
    // (Pi mints a new segment per API message) — the dequeue rules must not
    // care.
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      piRead('read-one', 1),
      piIntermediate('Looking into it', 1),
      mentionMessage('u2 use [skill:beta]', 'beta', { isQueued: true }),
      piRead('read-two', 2),
      piAssistant(2), // u1's reply lands (pi-turn-2__mK)
      piAssistant(3), // u2's own reply lands (a fresh Pi segment id)
    ]

    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(3)
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(turns[1])).toEqual(['alpha', 'read-two'])
    expect(usedSlugs(turns[2])).toEqual(['beta'])
  })

  it('shape 2 (Claude real ids): queued split after the FIRST API message — same [a], [a], [b]', () => {
    resetCounters()
    // Claude shape: one real user turn spans MANY API messages, each with its
    // own `msg_…` turnId (observed: 37 distinct ids inside one real turn).
    // u2 queues right after the first API message; the split flush must keep
    // u1 even though EVERY following message has a different turnId.
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one', 'msg_01'),
      mentionMessage('u2 use [skill:beta]', 'beta', { isQueued: true }),
      readSkill('read-two', 'msg_02'),
      createAssistantMessage(false, { content: 'still working', isIntermediate: true, turnId: 'msg_02b' }),
      readSkill('read-three', 'msg_03'),
      createAssistantMessage(false, { turnId: 'msg_04' }), // u1's reply
      createAssistantMessage(false, { turnId: 'msg_05' }), // u2's reply
    ]

    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(3)
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(turns[1])).toEqual(['alpha', 'read-two', 'read-three'])
    expect(usedSlugs(turns[2])).toEqual(['beta'])
  })

  it('shape 3 (plan): the plan flush releases the head — plan segment [a], follow-up [b]', () => {
    resetCounters()
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one', 'msg_01'),
      systemLike('plan', 'The plan'), // the plan is the turn's final output → release u1
      mentionMessage('u2 use [skill:beta]', 'beta'),
      readSkill('read-two', 'msg_02'),
      createAssistantMessage(false, { turnId: 'msg_03' }),
    ]

    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(2)
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(turns[1])).toEqual(['beta', 'read-two'])
  })

  it('shape 4 (KNOWN LIMITATION — previous turn ended on a tool call, user sends again): second segment mis-attributes to [a]', () => {
    resetCounters()
    // 已知限制 (accepted by the B5 re-ruling): the previous turn ended on its
    // tool call (stopped / died mid-turn), then u2 sends. The split flush
    // NEVER dequeues (rule 6) and turnId cannot tell "turn already ended"
    // from "queued continuation" (Claude mints a new id per API message), so
    // u1 stays at the head and u2's reply segment inherits [a] — off by one.
    // Static message arrays cannot disambiguate this; B2 had the same
    // ambiguity and the ruling judges it far cheaper than the B3 lookahead's
    // real-data damage. Asserted AS-IS on purpose — do not "fix".
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one', 'msg_01'), // the turn ends here (tool call last)
      mentionMessage('u2 use [skill:beta]', 'beta'),
      createAssistantMessage(false, { turnId: 'msg_02' }), // answers u2, inherits u1's [a]
    ]

    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(2)
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    // KNOWN LIMITATION: [a], not [b].
    expect(usedSlugs(turns[1])).toEqual(['alpha'])
  })

  it('shape 5 (error with no open turn): releases the queued head anyway — segments are [b], [c]', () => {
    resetCounters()
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      // No open turn to flush, but the error ends whatever u1 was waiting
      // for — the head is released anyway ('always' branch).
      systemLike('error', 'Something broke'),
      mentionMessage('u2 use [skill:beta]', 'beta'),
      createAssistantMessage(false, { turnId: 'msg_01' }),
      mentionMessage('u3 use [skill:gamma]', 'gamma'),
      createAssistantMessage(false, { turnId: 'msg_02' }),
    ]

    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(2)
    expect(usedSlugs(turns[0])).toEqual(['beta'])
    expect(usedSlugs(turns[1])).toEqual(['gamma'])
  })

  it('shape 6 (mid-turn warning, real shape info+infoLevel): the info rules dequeue — the continuation attributes to the NEXT message', () => {
    resetCounters()
    // Real shape: the repository's production code never emits role:'warning';
    // real warnings are info messages with infoLevel 'warning' and follow the
    // INFO dequeue rules (rule 4): the open turn is interrupted and the head
    // IS released. The continuation read therefore attributes to the NEXT
    // user message — asserted as-is per the patch sheet.
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one', 'msg_01'),
      systemLike('info', 'Something looked off', { infoLevel: 'warning' }),
      mentionMessage('u2 use [skill:beta]', 'beta'),
      readSkill('read-two', 'msg_02'),
      createAssistantMessage(false, { turnId: 'msg_03' }),
    ]

    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(2)
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    // 现状: after the info dequeue, the continuation segment belongs to u2.
    expect(usedSlugs(turns[1])).toEqual(['beta', 'read-two'])
    expect(turns[0]!.response).toBeUndefined()
    expect(turns[1]!.response).toBeDefined()
  })

  it('shape 7 (mid-turn credential request): auth NEVER dequeues — the reply segment stays [a]', () => {
    resetCounters()
    // A tool needed OAuth mid-turn: the auth-request pauses the session and
    // the same user turn resumes after the credentials are entered (rule 7:
    // never dequeue). The head is kept so the continuation keeps u1's
    // attribution.
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      readSkill('read-one', 'msg_01'),
      systemLike('auth-request', 'Credentials needed'),
      readSkill('read-two', 'msg_02'), // different msg id — same user turn continues
      createAssistantMessage(false, { turnId: 'msg_03' }),
    ]

    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(2)
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(turns[1])).toEqual(['alpha', 'read-two'])
    expect(turns[0]!.response).toBeUndefined()
    expect(turns[1]!.response).toBeDefined()
  })

  it('shape 8 (steer residue): the final-reply dequeue DRAINS the steered head — [b] joins u1\'s reply, never leaks', () => {
    resetCounters()
    // u2 was STEERED into u1's turn — the server stamped the persisted
    // `steered: true` admission flag at admission (patch B6). u1's reply
    // answers both. Rule 8: after dequeuing u1, the drain releases u2 too —
    // without it u2 sits at the head forever and every later turn
    // mis-attributes to [b]. Patch B8: the drain also merges u2's resolved
    // snapshot into u1's reply's named list (unconditional merge — u3
    // following changes nothing).
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      piRead('read-one', 1),
      mentionMessage('u2 steer use [skill:beta]', 'beta', { steered: true }),
      piRead('read-two', 2),
      piAssistant(2), // u1's reply lands (answers u1 AND the steered u2)
      mentionMessage('u3 use [skill:gamma]', 'gamma'),
      piAssistant(3), // u3's reply lands
    ]

    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(3)
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    // Patch B8 merge: the drained u2's resolved snapshot joins u1's reply's
    // named list (after alpha, before the automatic read-two).
    expect(usedSlugs(turns[1])).toEqual(['alpha', 'beta', 'read-two'])
    // The drain worked: u3's turn reads [c], NOT u2's leaked [b].
    expect(usedSlugs(turns[2])).toEqual(['gamma'])

    // 对照 (no drain): u2 QUEUED for FIFO replay (isQueued: true) must NOT be
    // drained by u1's reply — its own replayed turn answers it and carries [b].
    resetCounters()
    const queuedMessages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      piRead('read-one', 1),
      mentionMessage('u2 use [skill:beta]', 'beta', { isQueued: true }),
      piRead('read-two', 2),
      piAssistant(2), // u1's reply — u2 NOT answered yet, stays queued
      piRead('read-three', 3), // u2's replayed turn works
      piAssistant(4), // u2's reply
    ]
    const queuedTurns = assistantTurnsOf(groupMessagesByTurn(queuedMessages, { isSessionProcessing: false }))
    expect(queuedTurns).toHaveLength(3)
    expect(usedSlugs(queuedTurns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(queuedTurns[1])).toEqual(['alpha', 'read-two'])
    expect(usedSlugs(queuedTurns[2])).toEqual(['beta', 'read-three'])
  })

  it('shape 8b (B6, replay-flip pollution): a queued message persisted with isQueued:false after its replay does NOT drain — its own reply keeps [b]', () => {
    resetCounters()
    // The server flips `existingMessage.isQueued = false` and re-persists the
    // message when it REPLAYS (SessionManager processNextQueuedMessage).
    // After a reload, a normally-replayed message waiting for its own reply
    // therefore carries `isQueued: false` and NO `steered` stamp. B5's
    // `isQueued === false` drain signal mis-read this shape: u1's reply
    // prematurely drained u2, and u2's own reply lost its「已使用技能」row.
    // The B6 signal (`steered === true`) must leave it queued.
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      piRead('read-one', 1),
      mentionMessage('u2 use [skill:beta]', 'beta', { isQueued: false }), // replay-flip persisted shape, no steered stamp
      piRead('read-two', 2),
      piAssistant(2), // u1's reply lands
      piRead('read-three', 3), // u2's own replayed turn works
      piAssistant(3), // u2's reply keeps [b]
    ]
    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(3)
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(turns[1])).toEqual(['alpha', 'read-two'])
    // NOT drained: u2 stays at the head until its own reply's flush, which
    // attributes [b] + its automatic read to u2's turn.
    expect(usedSlugs(turns[2])).toEqual(['beta', 'read-three'])
  })

  it('shape 9 (reload equivalence): shapes 1 and 8 with streaming marks removed match their live runs', () => {
    resetCounters()
    // Reload equivalence. Shape 8 leans on the persistence verification:
    // the server stamps `steered: true` on the user message at steer
    // admission, `messageToStored` passes it through, so a steered message
    // reloads with the stamp and the drain fires identically.
    const shape1 = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      piRead('read-one', 1),
      piIntermediate('Looking into it', 1),
      mentionMessage('u2 use [skill:beta]', 'beta', { isQueued: true }),
      piRead('read-two', 2),
      piAssistant(2, { isStreaming: undefined }),
      piAssistant(3, { isStreaming: undefined }),
    ]
    const shape8 = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      piRead('read-one', 1),
      mentionMessage('u2 steer use [skill:beta]', 'beta', { steered: true }),
      piRead('read-two', 2),
      piAssistant(2, { isStreaming: undefined }),
      mentionMessage('u3 use [skill:gamma]', 'gamma'),
      piAssistant(3, { isStreaming: undefined }),
    ]

    const shape1Live = assistantTurnsOf(groupMessagesByTurn(shape1, { isSessionProcessing: false })).map(usedSlugs)
    const shape1Reloaded = assistantTurnsOf(
      groupMessagesByTurn(JSON.parse(JSON.stringify(shape1)) as Message[], { isSessionProcessing: false })
    ).map(usedSlugs)
    expect(shape1Live).toEqual([['alpha', 'read-one'], ['alpha', 'read-two'], ['beta']])
    expect(shape1Reloaded).toEqual(shape1Live)

    const shape8Live = assistantTurnsOf(groupMessagesByTurn(shape8, { isSessionProcessing: false })).map(usedSlugs)
    const shape8Reloaded = assistantTurnsOf(
      groupMessagesByTurn(JSON.parse(JSON.stringify(shape8)) as Message[], { isSessionProcessing: false })
    ).map(usedSlugs)
    // Patch B8: the steered u2's [b] merges into the reply segment's named
    // list (unconditional), live and reloaded alike.
    expect(shape8Live).toEqual([['alpha', 'read-one'], ['alpha', 'beta', 'read-two'], ['gamma']])
    expect(shape8Reloaded).toEqual(shape8Live)

    // B7 小项 —「实时无章 / 重载有章」对照：同一序列两个版本，只差 u2 上的
    // `steered` 持久章。无章版本（B7 服务端修正之前的实时线包形状——
    // user_message 事件在盖章前发出，IPC 快照带不出该标志；也是 B6 之前
    // 持久行的唯一形状）不排干，u2 的 [b] 泄漏到 u3 的回合；有章版本
    // （patch B6/B7 落盘后的重载行，走 JSON 往返）排干成立，u3 保住 [c]。
    // 服务端 B7 修正后实时事件同样带章，实时与重载一致——此对照锁住
    // 「章是排干的承载信号」这一契约。
    resetCounters()
    const buildContrast = (stamped: boolean): Message[] => [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      piRead('read-one', 1),
      mentionMessage('u2 steer use [skill:beta]', 'beta', stamped ? { steered: true } : {}),
      piRead('read-two', 2),
      piAssistant(2), // u1 的回复落地
      mentionMessage('u3 use [skill:gamma]', 'gamma'),
      piAssistant(3), // u3 的回复落地
    ]
    const unstampedLive = assistantTurnsOf(
      groupMessagesByTurn(buildContrast(false), { isSessionProcessing: false })
    ).map(usedSlugs)
    expect(unstampedLive).toEqual([['alpha', 'read-one'], ['alpha', 'read-two'], ['beta']])
    const stampedReloaded = assistantTurnsOf(
      groupMessagesByTurn(JSON.parse(JSON.stringify(buildContrast(true))) as Message[], { isSessionProcessing: false })
    ).map(usedSlugs)
    // Patch B8: with the stamp the drain fires and the drained u2's [b]
    // merges into the reply segment's named list.
    expect(stampedReloaded).toEqual([['alpha', 'read-one'], ['alpha', 'beta', 'read-two'], ['gamma']])
  })

  it('shape 10 (B6+B8): the drain rides EVERY terminal dequeue and merges [b] — plan, info interruption, error, session-complete fallback', () => {
    // Patch B6: a steered message absorbed by a turn is answered by THAT turn
    // even when the turn ends on a plan or is interrupted — the drain loop
    // moved from the final-response site into flushCurrentTurn's dequeue
    // branch. Fixture note: a steered message's user split ALWAYS closes the
    // open turn, so each variant reopens a turn with one more read BEFORE the
    // terminal message — that segment's flush is the terminal dequeue under
    // test. A later u3 turn observes the queue: under B5 (drain only at the
    // final response) u2 stayed at the head and u3's turn mis-attributed to
    // [b], so the final ['gamma'] assertion is red against B5. Patch B8
    // (arbiter re-ruling, supersedes the B7 P2 gate): the drained u2's [b]
    // merges into the terminal segment's named list at EVERY variant —
    // unconditional, so each segment reads ['alpha', 'beta', 'read-two'].
    resetCounters()

    // (a) plan ending (rule 3): the plan flush dequeues u1 AND drains u2.
    const planVariant = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      piRead('read-one', 1),
      mentionMessage('u2 steer use [skill:beta]', 'beta', { steered: true }),
      piRead('read-two', 2),
      systemLike('plan', 'The plan'), // the segment's final output → release u1, drain u2
      mentionMessage('u3 use [skill:gamma]', 'gamma'),
      piAssistant(3), // u3's reply lands
    ]
    const planTurns = assistantTurnsOf(groupMessagesByTurn(planVariant, { isSessionProcessing: false }))
    expect(planTurns).toHaveLength(3)
    expect(usedSlugs(planTurns[0])).toEqual(['alpha', 'read-one'])
    // Drained at the plan flush — patch B8 merges u2's [b] into the segment.
    expect(usedSlugs(planTurns[1])).toEqual(['alpha', 'beta', 'read-two'])
    // Drained at the plan flush: u3's turn reads [c], not u2's leaked [b].
    expect(usedSlugs(planTurns[2])).toEqual(['gamma'])

    // (b) info interruption (rule 4): the interruption ends the reopened
    // segment — dequeues u1 AND drains u2.
    const infoVariant = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      piRead('read-one', 1),
      mentionMessage('u2 steer use [skill:beta]', 'beta', { steered: true }),
      piRead('read-two', 2),
      systemLike('info', 'Context compacted'), // interrupts the segment → release u1, drain u2
      mentionMessage('u3 use [skill:gamma]', 'gamma'),
      piAssistant(3), // u3's reply lands
    ]
    const infoTurns = assistantTurnsOf(groupMessagesByTurn(infoVariant, { isSessionProcessing: false }))
    expect(infoTurns).toHaveLength(3)
    expect(usedSlugs(infoTurns[0])).toEqual(['alpha', 'read-one'])
    // Drained at the interruption flush — patch B8 merges u2's [b] into the
    // interrupted segment.
    expect(usedSlugs(infoTurns[1])).toEqual(['alpha', 'beta', 'read-two'])
    // Drained at the interruption flush: u3's turn keeps its own [c].
    expect(usedSlugs(infoTurns[2])).toEqual(['gamma'])

    // (c) error 'always' (rule 5): releases u1 with or without an open turn,
    // and the drain follows.
    const errorVariant = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      piRead('read-one', 1),
      mentionMessage('u2 steer use [skill:beta]', 'beta', { steered: true }),
      piRead('read-two', 2),
      systemLike('error', 'Something broke'), // 'always' → release u1, drain u2
      mentionMessage('u3 use [skill:gamma]', 'gamma'),
      piAssistant(3), // u3's reply lands
    ]
    const errorTurns = assistantTurnsOf(groupMessagesByTurn(errorVariant, { isSessionProcessing: false }))
    expect(errorTurns).toHaveLength(3)
    expect(usedSlugs(errorTurns[0])).toEqual(['alpha', 'read-one'])
    // Drained at the error 'always' flush — patch B8 merges u2's [b] into
    // the error-ended segment.
    expect(usedSlugs(errorTurns[1])).toEqual(['alpha', 'beta', 'read-two'])
    expect(usedSlugs(errorTurns[2])).toEqual(['gamma'])

    // (d) session-complete fallback (rule 2): the last segment ends on its
    // tool call, the session stops → the fallback flush releases u1 and
    // drains u2. The fallback is the grouping's FINAL flush, so no later
    // turn exists to observe the drained head — the observable contract
    // locked here is that the fallback segment still attributes from the
    // head u1 (u2's [b] never steals it); patch B8 additionally merges u2's
    // resolved snapshot into that segment's named list.
    const fallbackVariant = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      piRead('read-one', 1),
      mentionMessage('u2 steer use [skill:beta]', 'beta', { steered: true }),
      piRead('read-two', 2),
      // No final response — the session-complete fallback must close the turn.
    ]
    const fallbackTurns = assistantTurnsOf(groupMessagesByTurn(fallbackVariant, { isSessionProcessing: false }))
    expect(fallbackTurns).toHaveLength(2)
    expect(usedSlugs(fallbackTurns[0])).toEqual(['alpha', 'read-one'])
    // Drained at the fallback flush — patch B8 merges u2's [b] into it.
    expect(usedSlugs(fallbackTurns[1])).toEqual(['alpha', 'beta', 'read-two'])
    expect(fallbackTurns[1]!.isComplete).toBe(true)
  })

  // ---- POO-293 patch B7: delayed drain + drained-skill merge ----

  it('shape 11 (B7, two-phase steer): F1 after a steered mid-turn message does NOT drain — segments are [a] / [a] / [b]', () => {
    resetCounters()
    // Pi behavior: a steer arriving mid-turn ends the RUNNING segment with a
    // final reply (F1) and the steered content gets its OWN segment (F2).
    // B6's unconditional drain released u2 at F1's flush, so F2's segment lost
    // its「已使用技能」row entirely (red against B6). The B7 delayed judgment
    // sees piAssistant(3) — real turn work — between F1 and the next user
    // message and keeps u2 queued; F2's own terminal flush answers it.
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      piRead('read-one', 1), // T1 — u1's segment works
      mentionMessage('u2 steer use [skill:beta]', 'beta', { steered: true }),
      piAssistant(2), // F1 — the running segment's final reply (归 u1)
      piAssistant(3), // F2 — the steered content's own segment (归 u2)
    ]
    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(3)
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(turns[1])).toEqual(['alpha'])
    expect(usedSlugs(turns[2])).toEqual(['beta'])
  })

  it('shape 12 (B7, single-segment absorption): the reply answers the steer in the SAME turn — named [a, b] + automatic', () => {
    resetCounters()
    // The steered u2 arrived, the live turn read again (read-two) and replied:
    // the steer was ABSORBED into that turn. The drain fires at the reply's
    // flush (nothing follows it) and — B7 merge — u2's resolved snapshot joins
    // the named list right after u1's, before the automatic read. Red against
    // pre-B7 code, which dropped u2's mention entirely.
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      createToolMessage(), // plain tool inside u1's turn
      mentionMessage('u2 steer use [skill:beta]', 'beta', { steered: true }),
      readSkill('read-two', 'msg_01'), // the turn reads again AFTER the steer
      createAssistantMessage(false, { turnId: 'msg_02' }), // u1 的回复（吸收了 u2）
    ]
    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(2)
    expect(usedSlugs(turns[0])).toEqual(['alpha'])
    expect(usedSlugs(turns[1])).toEqual(['alpha', 'beta', 'read-two'])
  })

  it('shape 13 (B7→B8, existingMessageId re-steer): the drain fires before u3 and merges [b] into F1', () => {
    resetCounters()
    // A replayed existingMessageId steered into the live turn; the reply F1
    // lands and u3 follows immediately. The delayed judgment finds u3 (a user
    // message) right after F1 — no tool/assistant work in between — so the
    // drain releases u2 (its [b] never leaks onto u3's reply). Patch B8
    // (arbiter re-ruling, supersedes the B7 P2 'user-next' keeps the merge
    // off): the merge is unconditional — u2's resolved snapshot joins F1's
    // named list (the steer was absorbed by the turn F1 answers) — while
    // u3's own turn stays [c].
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      createToolMessage(),
      mentionMessage('u2 steer use [skill:beta]', 'beta', { steered: true }),
      piAssistant(2), // F1 — u1 的回复
      mentionMessage('u3 use [skill:gamma]', 'gamma'),
      piAssistant(3), // u3 的回复
    ]
    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(3)
    expect(usedSlugs(turns[0])).toEqual(['alpha'])
    // Patch B8 merge: the drained u2's [b] joins F1's named list even though
    // a user message (u3) follows the flush.
    expect(usedSlugs(turns[1])).toEqual(['alpha', 'beta'])
    expect(usedSlugs(turns[2])).toEqual(['gamma'])
  })

  it('shape 14 (B7, undelivered steer replay): the cleared row replays as its own turn — [a] / [b]', () => {
    resetCounters()
    // The steer was reported undelivered: the server cleared the `steered`
    // stamp (patch B7, steer_undelivered) and re-queued the SAME row, which
    // then replays as an ordinary queued message (isQueued flipped false, no
    // steered key — shape 8b's replay-flip shape). The first reply must NOT
    // drain it (nothing steered at the head, and reply 2 follows anyway); the
    // replayed turn answers it with its own [b].
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      mentionMessage('u2 steer use [skill:beta]', 'beta', { isQueued: false }), // 清章重排后的行：无 steered 键
      createAssistantMessage(false, { turnId: 'msg_01' }), // resp(u1)
      createAssistantMessage(false, { turnId: 'msg_02' }), // resp(u2) — 自己的重放回合
    ]
    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(2)
    expect(usedSlugs(turns[0])).toEqual(['alpha'])
    expect(usedSlugs(turns[1])).toEqual(['beta'])
  })

  // ---- POO-293 patch B9: the lookahead skips steered user rows ----

  it('shape 15 (B9, gap re-steer two-phase): a steer sent in the F1→F2 gap does NOT drain at F1 — [a] / [b+c]', () => {
    resetCounters()
    // Pi two-phase with a SECOND steer inside the gap (after F1 landed,
    // before F2's first token): `redirect()` always succeeds in the gap, so
    // u3 is stamped `steered` too. Pre-B9 the lookahead stopped at that
    // steered user row ('user-next') and F1's flush drained u2 early —
    // [a+b] / [c], F2's segment losing its own row. B9 skips steered user
    // rows while scanning: F1 sees F2's work ('work-first') and drains
    // nothing; F2's terminal flush dequeues u2 and drains u3 into the same
    // segment (B8 merge → named [b, c]).
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      piRead('read-one', 1), // T — u1's segment works
      mentionMessage('u2 steer use [skill:beta]', 'beta', { steered: true }),
      piAssistant(2), // F1 — the running segment's final reply (归 u1)
      mentionMessage('u3 steer use [skill:gamma]', 'gamma', { steered: true }), // 间隙内再 steer
      piAssistant(3), // F2 — the steered content's own segment
    ]
    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(3)
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    // F1's own segment: u1 dequeued, u2 NOT drained (the scan skipped the
    // steered u3 and found F2's work).
    expect(usedSlugs(turns[1])).toEqual(['alpha'])
    // F2's terminal flush dequeues u2 and drains u3 (steered) into the same
    // segment: named [b, c].
    expect(usedSlugs(turns[2])).toEqual(['beta', 'gamma'])
  })

  it('shape 16 (B9, gap re-steer three-phase): every steered segment keeps its own row — [a] / [b] / [c]', () => {
    resetCounters()
    // Same gap re-steer, but Pi continues with TWO segments after the gap:
    // F2 (the steered u2's segment) and F3 (the steered u3's segment).
    // Pre-B9 F1 drained u2 at the sight of the steered u3 ('user-next') —
    // [a+b] / [c] / - ; B9 keeps each head for its own segment's terminal
    // flush: F1 keeps u2 (work follows), F2 keeps u3, F3 answers u3.
    const messages = [
      mentionMessage('u1 use [skill:alpha]', 'alpha'),
      piRead('read-one', 1), // T — u1's segment works
      mentionMessage('u2 steer use [skill:beta]', 'beta', { steered: true }),
      piAssistant(2), // F1 — 归 u1
      mentionMessage('u3 steer use [skill:gamma]', 'gamma', { steered: true }), // 间隙内再 steer
      piAssistant(3), // F2 — u2's own segment
      piAssistant(4), // F3 — u3's own segment
    ]
    const turns = assistantTurnsOf(groupMessagesByTurn(messages, { isSessionProcessing: false }))
    expect(turns).toHaveLength(4)
    expect(usedSlugs(turns[0])).toEqual(['alpha', 'read-one'])
    expect(usedSlugs(turns[1])).toEqual(['alpha'])
    // F2 answers the steered u2, F3 the steered u3 — each segment's terminal
    // flush dequeues its own head (no premature drain, no leak).
    expect(usedSlugs(turns[2])).toEqual(['beta'])
    expect(usedSlugs(turns[3])).toEqual(['gamma'])
  })
})
