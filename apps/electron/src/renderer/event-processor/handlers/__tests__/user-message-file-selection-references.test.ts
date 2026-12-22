/**
 * D2 (POO-450 staging acceptance): a point-and-say user message carries
 * `fileSelectionReferences` — the reference snapshots the server persists
 * (slideIndex/page/shapeName/text were all in session.jsonl). Two gaps kept
 * the reference chips (FileSelectionReferenceChips) off the live bubbles:
 * - the optimistic message the renderer builds sent without the field (App's
 *   handleSendMessage has `fileEditSend` in hand — it stamps its snapshots);
 * - the `user_message` confirm merge kept only skillMentions/steered, so the
 *   server's authoritative snapshots were dropped on the kept message.
 */
import { describe, expect, it } from 'bun:test'
import { handleUserMessage } from '../session'
import type { SessionState, UserMessageEvent } from '../../types'
import type { Message, FileSelectionReference } from '@polo-ai/core'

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

const REFERENCES: FileSelectionReference[] = [
  {
    id: 'ref-1',
    fileName: '市场调研报告.pptx',
    filePath: '/tmp/project/市场调研报告.pptx',
    format: 'pptx',
    anchor: { kind: 'pptx', slideIndex: 2, shapeId: 'shape-7' },
    text: '把这段标题改成 2027 年度节奏',
    locate: { page: 3, shapeName: '标题 1' },
  },
]

describe('handleUserMessage fileSelectionReferences (D2)', () => {
  it('merges the server reference snapshots onto the confirmed optimistic message', () => {
    // The optimistic copy the renderer built may carry its own snapshots —
    // the confirming event's authoritative ones must land on the KEPT
    // message either way (the chips read the field off the message).
    const optimistic: Message = {
      id: 'opt-1',
      role: 'user',
      content: '把这段标题改成 2027 年度节奏',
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
        fileSelectionReferences: REFERENCES,
      },
    }

    const next = handleUserMessage(makeState([optimistic]), event)
    expect(next.state.session.messages).toHaveLength(1)
    const msg = next.state.session.messages[0] as any
    expect(msg.id).toBe('opt-1')
    expect(msg.isPending).toBe(false)
    expect(msg.fileSelectionReferences).toEqual(REFERENCES)
  })

  it('keeps the optimistic snapshots when the confirming event carries none', () => {
    // The optimistic stamp (App stamps fileEditSend's snapshots) must not be
    // wiped by a confirm event that omits the field.
    const optimistic: Message = {
      id: 'opt-1',
      role: 'user',
      content: '把这段标题改成 2027 年度节奏',
      timestamp: 100,
      isPending: true,
      fileSelectionReferences: REFERENCES,
    } as Message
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
      },
    }

    const next = handleUserMessage(makeState([optimistic]), event)
    expect((next.state.session.messages[0] as any).fileSelectionReferences).toEqual(REFERENCES)
  })

  it('a backend-only message (no optimistic hit) carries the field as-is', () => {
    const event: UserMessageEvent = {
      type: 'user_message',
      sessionId: 'session-1',
      status: 'accepted',
      message: {
        id: 'srv-2',
        role: 'user',
        content: '调整第 3 页的配色',
        timestamp: 200,
        fileSelectionReferences: REFERENCES,
      },
    }

    const next = handleUserMessage(makeState([]), event)
    expect(next.state.session.messages).toHaveLength(1)
    expect((next.state.session.messages[0] as any).fileSelectionReferences).toEqual(REFERENCES)
  })
})
