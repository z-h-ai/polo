/**
 * POO-565 review P2-8 (Plan §6 事件兼容), rewritten by POO-567: the U8
 * plan_mode_request / plan_mode_request_resolved types now have REAL renderer
 * handlers (the confirmation capsule consumes them). This file keeps the two
 * halves of the original contract:
 *
 * 1. the request/_resolved events are processed WITHOUT touching session
 *    state (pass-through effects only — App-layer state, never the
 *    transcript), and
 * 2. a genuinely unknown plan_* event type is still swallowed with no
 *    effects and no state change — an unknown event must never wedge the
 *    transcript.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/event-processor/__tests__/unknown-plan-events.isolated.ts`
 */
import { describe, expect, it } from 'bun:test'
import { processEvent } from '../processor'
import type { AgentEvent, SessionState } from '../types'

const baseState: SessionState = {
  session: { id: 's1', messages: [] },
  streaming: null,
} as unknown as SessionState

describe('plan_mode_request events are pass-through effects (POO-567)', () => {
  it('plan_mode_request emits its effect and leaves session state untouched', () => {
    const result = processEvent(baseState, {
      type: 'plan_mode_request',
      sessionId: 's1',
      request: { requestId: 'r1', reason: 'multi-step change' },
    } as unknown as AgentEvent)
    expect(result.effects).toEqual([{
      type: 'plan_mode_request',
      sessionId: 's1',
      request: { requestId: 'r1', reason: 'multi-step change' },
    }])
    expect(result.state.session).toEqual(baseState.session)
  })

  it('plan_mode_request_resolved emits its effect and leaves session state untouched', () => {
    const result = processEvent(baseState, {
      type: 'plan_mode_request_resolved',
      sessionId: 's1',
      requestId: 'r1',
      action: 'enter',
    } as unknown as AgentEvent)
    expect(result.effects).toEqual([{
      type: 'plan_mode_request_resolved',
      sessionId: 's1',
      requestId: 'r1',
      action: 'enter',
    }])
    expect(result.state.session).toEqual(baseState.session)
  })
})

describe('unknown plan_* events do not throw (POO-565 review P2-8)', () => {
  // Shapes this renderer build genuinely does not know.
  const unknownPlanEvents: Array<Record<string, unknown>> = [
    { type: 'plan_mode_request_v2', sessionId: 's1', request: { requestId: 'r2' } },
    { type: 'plan_projection_v9', sessionId: 's1', projection: {} },
  ]

  for (const event of unknownPlanEvents) {
    it(`${event.type} is swallowed with no effects and no state change`, () => {
      const result = processEvent(baseState, event as unknown as AgentEvent)
      expect(result.effects).toEqual([])
      // The unknown branch returns a fresh reference with the SAME session
      // content — nothing was read off the event or written into the state.
      expect(result.state.session).toEqual(baseState.session)
    })
  }
})
