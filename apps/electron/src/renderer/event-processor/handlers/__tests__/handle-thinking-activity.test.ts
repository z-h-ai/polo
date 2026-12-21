import { describe, expect, it } from 'bun:test'
import {
  handleThinkingActivity,
  handleComplete,
  handleError,
  handleTypedError,
  handleInterrupted,
  handleAuthRequest,
} from '../session'
import { processEvent } from '../../processor'
import type { SessionState, ThinkingActivityEvent } from '../../types'

function makeState(thinkingSince?: number, isProcessing = true): SessionState {
  return {
    session: {
      id: 'session-1',
      messages: [],
      lastMessageAt: Date.now(),
      isProcessing,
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

  it('a start landing after a terminal event does not open a timer on an idle session', () => {
    // A `start` may arrive after complete/interrupted/error already flipped the
    // session idle (out-of-order delivery). It must not reopen the timer.
    const processing = makeState()
    const done = handleComplete(processing, {
      type: 'complete',
      sessionId: 'session-1',
    })
    const late = handleThinkingActivity(done.state, {
      type: 'thinking_activity',
      sessionId: 'session-1',
      phase: 'start',
    })

    expect(late.state.session.isProcessing).toBe(false)
    expect(late.state.session.thinkingSince).toBeUndefined()
  })

  it('a start on a never-processing session is ignored too', () => {
    const next = handleThinkingActivity(makeState(undefined, false), {
      type: 'thinking_activity',
      sessionId: 'session-1',
      phase: 'start',
    })

    expect(next.state.session.isProcessing).toBe(false)
    expect(next.state.session.thinkingSince).toBeUndefined()
  })

  it('end still clears after an ignored start (no-op on an idle session)', () => {
    // The start must actually be ignored (idle session), and the end must
    // still leave the session clean. Preconditions pin the starting shape:
    // the session carries an already-expired timing from an EARLIER turn, so
    // a mutant where `end` only fires on the start's own timing would still
    // pass here, but a mutant where `end` does nothing at all cannot.
    const idle = makeState(Date.now() - 60_000, false)
    const ignored = handleThinkingActivity(idle, {
      type: 'thinking_activity',
      sessionId: 'session-1',
      phase: 'start',
    })
    expect(ignored.state.session.thinkingSince).toBe(Date.now() - 60_000)

    const next = handleThinkingActivity(ignored.state, {
      type: 'thinking_activity',
      sessionId: 'session-1',
      phase: 'end',
    })

    expect(next.state.session.thinkingSince).toBeUndefined()
  })

  it('never stores any thinking text (content-free channel)', () => {
    // A misbehaving upstream smuggles thinking text onto the event. The event
    // type has no text field — the handler must not copy ANY unknown field
    // into the session state, so the whole session JSON stays free of it.
    const SMUGGLED = 'SMUGGLED-THINKING-TEXT-7f3a'
    const next = handleThinkingActivity(makeState(), {
      type: 'thinking_activity',
      sessionId: 'session-1',
      phase: 'start',
      ...({ delta: SMUGGLED } as Record<string, unknown>),
    } as ThinkingActivityEvent)

    expect(Object.keys(next.state.session)).not.toContain('thinkingText')
    expect(JSON.stringify(next.state.session)).not.toContain(SMUGGLED)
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

  it('auth_request pauses processing and clears a dangling thinkingSince', () => {
    const opened = handleThinkingActivity(makeState(), {
      type: 'thinking_activity',
      sessionId: 'session-1',
      phase: 'start',
    })
    const next = handleAuthRequest(opened.state, {
      type: 'auth_request',
      sessionId: 'session-1',
      message: { id: 'auth-1', role: 'auth-request', content: 'Sign in', timestamp: 0 } as any,
      request: { authRequestId: 'auth-1' } as any,
    })

    expect(next.state.session.isProcessing).toBe(false)
    expect(next.state.session.thinkingSince).toBeUndefined()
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
