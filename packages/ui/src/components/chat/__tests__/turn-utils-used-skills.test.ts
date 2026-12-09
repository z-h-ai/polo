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

function createAssistantMessage(isStreaming = false): Message {
  return {
    id: `assistant-${++messageIdCounter}`,
    role: 'assistant',
    content: 'Response text',
    timestamp: Date.now() + messageIdCounter * 100,
    isStreaming,
    isIntermediate: false,
    turnId: 'turn-1',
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
      createSkillReadMessage({ slug: 'meeting-notes', name: '会议纪要整理', source: 'space' }, { timestamp: Date.now() + 900 }),
      createSkillReadMessage({ slug: 'api-docs', name: '接口文档生成', source: 'space' }, { timestamp: Date.now() + 500 }),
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
