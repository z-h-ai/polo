/**
 * POO-362: after the user skips an assistant question, the server broadcasts
 * the retroactive「已跳过助手的问题，未作回答。」note as a `user_message` with
 * status 'accepted' — while the session is actually idle (the model does not
 * resume). That record carries `message.questionResolution`; treating it as a
 * turn start lit up `isProcessing` and left the UI stuck on「工作中」with a
 * dead Stop button / double-Esc (cancelProcessing early-returns on an idle
 * session). The handler must keep the session's `isProcessing` unchanged for
 * settlement records and only touch the message list.
 */
import { describe, expect, it } from 'bun:test'
import { handleInterrupted, handleQuestionResolved, handleUserMessage } from '../session'
import type { SessionState, UserMessageEvent, InterruptedEvent, QuestionResolvedEvent } from '../../types'
import type { Message } from '@polo-ai/core'

function makeState(messages: Message[], isProcessing = false): SessionState {
  return {
    session: {
      id: 'session-1',
      messages,
      isProcessing,
      lastMessageAt: Date.now(),
    } as any,
    streaming: null,
  }
}

function makeSkipRecordEvent(): UserMessageEvent {
  return {
    type: 'user_message',
    sessionId: 'session-1',
    status: 'accepted',
    message: {
      id: 'srv-skip-1',
      role: 'user',
      content: '已跳过助手的问题，未作回答。',
      timestamp: 105,
      questionResolution: { action: 'cancel', requestId: 'q-1' },
    },
  }
}

describe('handleUserMessage questionResolution settlement record (POO-362)', () => {
  it('keeps an idle session idle and appends the skip record', () => {
    const prior: Message = {
      id: 'asst-0',
      role: 'assistant',
      content: '请问要采用哪种方案？',
      timestamp: 90,
    }
    const next = handleUserMessage(makeState([prior], false), makeSkipRecordEvent())

    expect(next.state.session.isProcessing).toBe(false)
    expect(next.state.session.messages).toHaveLength(2)
    expect(next.state.session.messages[next.state.session.messages.length - 1]!.id).toBe('srv-skip-1')
    expect(next.state.session.lastMessageRole).toBe('user')
  })

  it('still lights up isProcessing for a regular accepted user_message (regression guard)', () => {
    const event: UserMessageEvent = {
      type: 'user_message',
      sessionId: 'session-1',
      status: 'accepted',
      message: {
        id: 'srv-user-1',
        role: 'user',
        content: '继续吧',
        timestamp: 105,
      },
    }

    const next = handleUserMessage(makeState([], false), event)
    expect(next.state.session.isProcessing).toBe(true)
  })

  it('keeps a processing session processing when the settlement record arrives', () => {
    // While a real turn runs, a question can be settled out-of-band (e.g. by a
    // stop racing the model); the record must not pull isProcessing down —
    // only the terminal events own that transition.
    const prior: Message = {
      id: 'asst-0',
      role: 'assistant',
      content: '正在生成…',
      timestamp: 90,
      isPending: true,
    }
    const next = handleUserMessage(makeState([prior], true), makeSkipRecordEvent())

    expect(next.state.session.isProcessing).toBe(true)
    expect(next.state.session.messages).toHaveLength(2)
  })

  it('still lights up isProcessing for an ANSWER record (questionResponse, no questionResolution)', () => {
    // Review P2: the answer path stamps `questionResponse` (SessionManager
    // answer commit), only the SKIP path stamps `questionResolution`. If the
    // guard ever widened to both fields, an answered question's resume turn
    // would stay dark (no user_message fires again until the turn ends).
    const event: UserMessageEvent = {
      type: 'user_message',
      sessionId: 'session-1',
      status: 'accepted',
      message: {
        id: 'srv-answer-1',
        role: 'user',
        content: '选方案 A',
        timestamp: 105,
        questionResponse: { requestId: 'q-1', answers: [] },
      } as Message,
    }

    const next = handleUserMessage(makeState([], false), event)
    expect(next.state.session.isProcessing).toBe(true)
  })

  it('keeps idle idle when the record MERGES into an existing message (both branches share the guard)', () => {
    // Review P3: exercise the merge branch (existingIndex >= 0) — another
    // window already appended the record, so this event matches by id.
    const existing: Message = {
      id: 'srv-skip-1',
      role: 'user',
      content: '已跳过助手的问题，未作回答。',
      timestamp: 105,
    }
    const next = handleUserMessage(makeState([existing], false), makeSkipRecordEvent())

    expect(next.state.session.isProcessing).toBe(false)
    expect(next.state.session.messages).toHaveLength(1)
    expect(next.state.session.messages[0]!.isPending).toBe(false)
  })

  it('full skip sequence stays idle: record → question_resolved → bare interrupted', () => {
    // The production event chain for「skip while idle」: the settlement record
    // (user_message/accepted + questionResolution), then question_resolved,
    // then the server's bare interrupted answering the user's Stop press.
    // None of the three may light up processing, restore input, or drop an
    // interruption marker.
    let state = makeState([], false)
    const collectedEffects: Array<{ type: string }> = []

    const record = handleUserMessage(state, makeSkipRecordEvent())
    state = record.state
    collectedEffects.push(...record.effects)

    const resolvedEvent: QuestionResolvedEvent = {
      type: 'question_resolved',
      sessionId: 'session-1',
      requestId: 'q-1',
      action: 'cancel',
    }
    const resolved = handleQuestionResolved(state, resolvedEvent)
    state = resolved.state
    collectedEffects.push(...resolved.effects)

    const interruptedEvent: InterruptedEvent = {
      type: 'interrupted',
      sessionId: 'session-1',
    }
    const interrupted = handleInterrupted(state, interruptedEvent)
    state = interrupted.state
    collectedEffects.push(...interrupted.effects)

    expect(state.session.isProcessing).toBe(false)
    expect(collectedEffects.some(e => e.type === 'restore_input')).toBe(false)
    expect(state.session.messages.some(m => m.role === 'info')).toBe(false)
    expect(state.session.messages.map(m => m.id)).toEqual(['srv-skip-1'])
  })
})
