/**
 * POO-293: a `user_message` event confirming an optimistic message carries the
 * server's `skillMentions` snapshot. The optimistic-hit branch must merge that
 * snapshot onto the kept message WITHOUT swapping its id (a swap would remount
 * the UserMessageBubble), and the snapshot must survive into the turn grouping
 * so a live session's assistant turn shows the「已使用技能」row.
 */
import { describe, expect, it } from 'bun:test'
import { handleUserMessage } from '../session'
import { groupMessagesByTurn, type AssistantTurn } from '@polo-ai/ui/chat/turn-utils'
import type { SessionState, UserMessageEvent } from '../../types'
import type { Message } from '@polo-ai/core'

function makeState(messages: Message[]): SessionState {
  return {
    session: {
      id: 'session-1',
      messages,
      lastMessageAt: Date.now(),
    } as any,
    streaming: null,
  }
}

const SNAPSHOT = [
  { slug: 'release-checklist', state: 'resolved' as const, name: '发布检查清单', source: 'project' as const, skillId: 'ps-1' },
]

describe('handleUserMessage skillMentions snapshot (POO-293)', () => {
  it('merges the server snapshot onto the optimistic message and keeps its id', () => {
    const optimistic: Message = {
      id: 'opt-1',
      role: 'user',
      content: '用 [skill:release-checklist] 检查一下',
      timestamp: 100,
      isPending: true,
    }
    const event: UserMessageEvent = {
      type: 'user_message',
      sessionId: 'session-1',
      status: 'accepted',
      optimisticMessageId: 'opt-1',
      message: {
        id: 'srv-1',
        role: 'user',
        content: optimistic.content,
        timestamp: 105,
        skillMentions: SNAPSHOT,
      },
    }

    const next = handleUserMessage(makeState([optimistic]), event)
    expect(next.state.session.messages).toHaveLength(1)
    const msg = next.state.session.messages[0] as any
    expect(msg.id).toBe('opt-1')
    expect(msg.isPending).toBe(false)
    expect(msg.skillMentions).toEqual(SNAPSHOT)
  })

  it('merges the server steered stamp onto the optimistic message (POO-293 B6)', () => {
    // The steer admission stamp rides the same confirming event: the optimistic
    // copy has no `steered`, so the merge branch must carry it over — the chat
    // grouping drains the message at the absorbing turn's end only when the
    // live copy is stamped (a dropped stamp would leave it stuck at the queue
    // head until the session is reopened).
    const optimistic: Message = {
      id: 'opt-1',
      role: 'user',
      content: '再检查一下 [skill:release-checklist]',
      timestamp: 100,
      isPending: true,
    }
    const event: UserMessageEvent = {
      type: 'user_message',
      sessionId: 'session-1',
      status: 'accepted',
      optimisticMessageId: 'opt-1',
      message: {
        id: 'srv-1',
        role: 'user',
        content: optimistic.content,
        timestamp: 105,
        steered: true,
      },
    }

    const next = handleUserMessage(makeState([optimistic]), event)
    expect(next.state.session.messages).toHaveLength(1)
    const msg = next.state.session.messages[0] as any
    expect(msg.id).toBe('opt-1')
    expect(msg.steered).toBe(true)
  })

  it('clears the live steered stamp when the replay processing event carries no steered key (POO-293 B9)', () => {
    // steer_undelivered clears the persisted `steered` stamp when the row
    // re-queues for replay WITHOUT emitting any event, so the replay's
    // 'processing' event is the ONLY chance to sync the live copy. The
    // processing branch must therefore OVERRIDE unconditionally from the
    // server's value (steered ?? false): a merge-if-present would leave the
    // stale stamp and the replayed turn's reply would show a phantom
    // 「已使用技能」row until reload.
    const optimistic: Message = {
      id: 'opt-1',
      role: 'user',
      content: '再检查一下 [skill:release-checklist]',
      timestamp: 100,
      isPending: true,
    }
    const confirmSteered: UserMessageEvent = {
      type: 'user_message',
      sessionId: 'session-1',
      status: 'accepted',
      optimisticMessageId: 'opt-1',
      message: {
        id: 'srv-1',
        role: 'user',
        content: optimistic.content,
        timestamp: 105,
        steered: true,
      },
    }
    const replayProcessing: UserMessageEvent = {
      type: 'user_message',
      sessionId: 'session-1',
      status: 'processing',
      optimisticMessageId: 'opt-1',
      message: {
        id: 'srv-1',
        role: 'user',
        content: optimistic.content,
        timestamp: 105,
        // 清章后的重放行：无 steered 键（falsy）
      },
    }

    const confirmed = handleUserMessage(makeState([optimistic]), confirmSteered)
    expect((confirmed.state.session.messages[0] as any).steered).toBe(true)

    const next = handleUserMessage(confirmed.state, replayProcessing)
    expect(next.state.session.messages).toHaveLength(1)
    const msg = next.state.session.messages[0] as any
    expect(msg.id).toBe('opt-1')
    expect(msg.steered).toBe(false)
  })

  it('feeds the snapshot through to the turn grouping (handler → usedSkills)', () => {
    const optimistic: Message = {
      id: 'opt-1',
      role: 'user',
      content: '用 [skill:release-checklist] 检查一下',
      timestamp: 100,
      isPending: true,
    }
    const event: UserMessageEvent = {
      type: 'user_message',
      sessionId: 'session-1',
      status: 'accepted',
      optimisticMessageId: 'opt-1',
      message: {
        id: 'srv-1',
        role: 'user',
        content: optimistic.content,
        timestamp: 105,
        skillMentions: SNAPSHOT,
      },
    }

    const next = handleUserMessage(makeState([optimistic]), event)
    const withReply: Message[] = [
      ...next.state.session.messages,
      {
        id: 'assistant-1',
        role: 'assistant',
        content: '已按清单检查完毕',
        timestamp: 200,
        isIntermediate: false,
        turnId: 'turn-1',
      },
    ]

    const turns = groupMessagesByTurn(withReply)
    const assistantTurns = turns.filter((turn): turn is AssistantTurn => turn.type === 'assistant')
    expect(assistantTurns).toHaveLength(1)
    expect(assistantTurns[0]!.usedSkills).toEqual([
      { slug: 'release-checklist', name: '发布检查清单', source: 'project', skillId: 'ps-1' },
    ])
  })
})
