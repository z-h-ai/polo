import { describe, expect, it } from 'bun:test'
import { handleTextDelta, handleTextComplete } from '../text'
import { handleInterrupted } from '../session'
import type { SessionState, TextDeltaEvent, TextCompleteEvent, InterruptedEvent } from '../../types'

function makeState(messages: any[]): SessionState {
  return {
    session: {
      id: 'session-1',
      messages,
      lastMessageAt: Date.now(),
    } as any,
    streaming: null,
  }
}

function delta(text: string, turnId?: string): TextDeltaEvent {
  return {
    type: 'text_delta',
    sessionId: 'session-1',
    delta: text,
    ...(turnId !== undefined ? { turnId } : {}),
  }
}

describe('handleTextDelta late delta after a settled turn', () => {
  it('appends the late delta to the settled turn message instead of creating a fragment card', () => {
    // Real Stop-button sequence: deltas stream, the turn is finalized by
    // interrupted + complete, then the main process's pending delta batch
    // (50 ms timer) flushes one last text_delta for the same turn.
    let state = makeState([])
    state = handleTextDelta(state, delta('Hello ', 'turn-1'))
    state = handleTextDelta(state, delta('world', 'turn-1'))

    const interrupted: InterruptedEvent = {
      type: 'interrupted',
      sessionId: 'session-1',
      message: { id: 'info-1', role: 'info', content: 'Response interrupted', timestamp: 0 } as any,
    }
    state = handleInterrupted(state, interrupted).state

    const complete: TextCompleteEvent = {
      type: 'text_complete',
      sessionId: 'session-1',
      text: 'Hello world',
      turnId: 'turn-1',
    }
    state = handleTextComplete(state, complete)

    // The late delta lands after the turn's terminal events
    state = handleTextDelta(state, delta('!', 'turn-1'))

    const assistants = state.session.messages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(1)
    expect((assistants[0] as any).content).toBe('Hello world!')
    expect((assistants[0] as any).isStreaming).toBe(false)
    // The settled turn must not re-open streaming state
    expect(state.streaming).toBeNull()
  })

  it('still creates a new message when the late delta belongs to a different turn', () => {
    const state = makeState([
      { id: 'msg-1', role: 'assistant', content: 'done', timestamp: 100, isStreaming: false, isPending: false, turnId: 'turn-1' },
    ])

    const next = handleTextDelta(state, delta('late', 'turn-2'))

    const assistants = next.session.messages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(2)
    expect((assistants[1] as any).content).toBe('late')
    expect((assistants[1] as any).turnId).toBe('turn-2')
  })

  it('still creates a new message when the late delta has no turnId', () => {
    const state = makeState([
      { id: 'msg-1', role: 'assistant', content: 'done', timestamp: 100, isStreaming: false, isPending: false, turnId: 'turn-1' },
    ])

    const next = handleTextDelta(state, delta('late'))

    const assistants = next.session.messages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(2)
  })
})
