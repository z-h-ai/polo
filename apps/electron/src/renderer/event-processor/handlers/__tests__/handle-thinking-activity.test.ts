import { describe, expect, it } from 'bun:test'
import {
  handleThinkingActivity,
  handleComplete,
  handleError,
  handleTypedError,
  handleInterrupted,
} from '../session'
import { processEvent } from '../../processor'
import type { SessionState, ThinkingActivityEvent } from '../../types'

function makeState(thinkingSince?: number): SessionState {
  return {
    session: {
      id: 'session-1',
      messages: [],
      lastMessageAt: Date.now(),
      isProcessing: true,
      thinkingSince,
    } as any,
    streaming: null,
  }
}

describe('handleThinkingActivity (POO-436)', () => {
  it('start sets thinkingSince on the session', () => {
    const before = Date.now()
    const next = handleThinkingActivity(makeState(), {
      type: 'thinking_activity',
      sessionId: 'session-1',
      phase: 'start',
    })

    const since = next.state.session.thinkingSince
    expect(since).toBeDefined()
    expect(since!).toBeGreaterThanOrEqual(before)
    expect(since!).toBeLessThanOrEqual(Date.now())
  })

  it('end clears thinkingSince', () => {
    const next = handleThinkingActivity(makeState(Date.now() - 5000), {
      type: 'thinking_activity',
      sessionId: 'session-1',
      phase: 'end',
    })

    expect(next.state.session.thinkingSince).toBeUndefined()
  })

  it('end on a session with no open stretch is a harmless no-op', () => {
    const next = handleThinkingActivity(makeState(), {
      type: 'thinking_activity',
      sessionId: 'session-1',
      phase: 'end',
    })

    expect(next.state.session.thinkingSince).toBeUndefined()
  })

  it('a new start re-times the stretch (each stretch timed on its own)', () => {
    const first = handleThinkingActivity(makeState(), {
      type: 'thinking_activity',
      sessionId: 'session-1',
      phase: 'start',
    })
    const second = handleThinkingActivity(first.state, {
      type: 'thinking_activity',
      sessionId: 'session-1',
      phase: 'start',
    })

    expect(second.state.session.thinkingSince).toBeDefined()
    expect(second.state.session.thinkingSince!).toBeGreaterThanOrEqual(first.state.session.thinkingSince!)
  })

  it('never stores any thinking text (content-free channel)', () => {
    const next = handleThinkingActivity(makeState(), {
      type: 'thinking_activity',
      sessionId: 'session-1',
      phase: 'start',
      // no text field exists on the type; assert the session gained none
    } as ThinkingActivityEvent)

    expect(Object.keys(next.state.session)).not.toContain('thinkingText')
    expect(JSON.stringify(next.state.session.messages)).toBe('[]')
  })

  // ============================================================
  // Turn-end paths clear a dangling timer (complete/error/stop/quota)
  // ============================================================

  it('complete clears a dangling thinkingSince', () => {
    const opened = handleThinkingActivity(makeState(), {
      type: 'thinking_activity',
      sessionId: 'session-1',
      phase: 'start',
    })
    const next = handleComplete(opened.state, {
      type: 'complete',
      sessionId: 'session-1',
    })

    expect(next.state.session.thinkingSince).toBeUndefined()
    expect(next.state.session.isProcessing).toBe(false)
  })

  it('error clears a dangling thinkingSince (network / provider failure)', () => {
    const opened = handleThinkingActivity(makeState(), {
      type: 'thinking_activity',
      sessionId: 'session-1',
      phase: 'start',
    })
    const next = handleError(opened.state, {
      type: 'error',
      sessionId: 'session-1',
      error: 'boom',
    })

    expect(next.state.session.thinkingSince).toBeUndefined()
    expect(next.state.session.isProcessing).toBe(false)
  })

  it('typed_error clears a dangling thinkingSince (quota / auth classification)', () => {
    const opened = handleThinkingActivity(makeState(), {
      type: 'thinking_activity',
      sessionId: 'session-1',
      phase: 'start',
    })
    const next = handleTypedError(opened.state, {
      type: 'typed_error',
      sessionId: 'session-1',
      error: {
        code: 'insufficient_credit',
        title: 'Quota',
        message: 'out of credit',
      } as any,
    })

    expect(next.state.session.thinkingSince).toBeUndefined()
    expect(next.state.session.isProcessing).toBe(false)
  })

  it('interrupted (user Stop) clears a dangling thinkingSince', () => {
    const opened = handleThinkingActivity(makeState(), {
      type: 'thinking_activity',
      sessionId: 'session-1',
      phase: 'start',
    })
    const next = handleInterrupted(opened.state, {
      type: 'interrupted',
      sessionId: 'session-1',
      message: { id: 'info-1', role: 'info', content: 'Response interrupted', timestamp: 0 } as any,
    })

    expect(next.state.session.thinkingSince).toBeUndefined()
    expect(next.state.session.isProcessing).toBe(false)
  })

  it('routes through the processor dispatch', () => {
    const next = processEvent(makeState(), {
      type: 'thinking_activity',
      sessionId: 'session-1',
      phase: 'start',
    })

    expect(next.state.session.thinkingSince).toBeDefined()
    expect(next.effects).toEqual([])
  })
})
