/**
 * POO-565 review P2-8 (Plan §6 事件兼容): a NEWER main process may emit
 * plan_* event types this renderer build does not know (e.g. the U7/U8
 * additions). The processor must swallow them without throwing and leave the
 * session state untouched — an unknown event must never wedge the transcript.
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

const unknownPlanEvents: Array<Record<string, unknown>> = [
  // U7/U8 shapes not present in this build's union.
  { type: 'plan_mode_unsupported', sessionId: 's1', reason: 'backend_unsupported' },
  { type: 'plan_mode_request', sessionId: 's1', request: { requestId: 'r1', reason: 'multi-step change' } },
  { type: 'plan_mode_request_resolved', sessionId: 's1', requestId: 'r1', action: 'enter' },
]

describe('unknown plan_* events do not throw (POO-565 review P2-8)', () => {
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
