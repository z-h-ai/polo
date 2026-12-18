import { describe, expect, it } from 'bun:test'
import { handleTextDelta, handleTextComplete, LATE_DELTA_WINDOW_MS } from '../text'
import { handleInterrupted, handleComplete, handleUserMessage } from '../session'
import type { SessionState, TextDeltaEvent, TextCompleteEvent, InterruptedEvent, CompleteEvent, UserMessageEvent } from '../../types'

// POO-421: a user Stop finalizes the turn (`interrupted` + `complete`), then
// the main process's pending delta batch (≤50 ms timer) flushes one last
// text_delta for the SAME turn. The straggler must append to the message the
// Stop JUST settled — identified by message id within LATE_DELTA_WINDOW_MS —
// instead of spawning a stray fragment card. Matching an arbitrary settled
// message by turnId alone is NOT allowed: Pi turn ids restart per agent
// instance (`pi-turn-${turnIndex}__m${subTurnCounter}`), so an old answer can
// carry the identical turnId as a new turn after a restart/rebuild.

const TURN_ID = 'pi-turn-1__m0'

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

function userStop(): InterruptedEvent {
  return {
    type: 'interrupted',
    sessionId: 'session-1',
    // User-initiated stop: the real handler appends this marker message
    message: { id: 'info-1', role: 'info', content: 'Response interrupted', timestamp: 0 } as any,
  }
}

function completeEvent(): CompleteEvent {
  return { type: 'complete', sessionId: 'session-1' }
}

/** The real Stop sequence up to (and including) the terminal events. */
function runRealStopSequence(turnId: string | undefined, initialMessages: any[] = []): SessionState {
  let state = makeState(initialMessages)
  state = handleTextDelta(state, delta('Hello ', turnId))
  state = handleTextDelta(state, delta('world', turnId))
  state = handleInterrupted(state, userStop()).state
  state = handleComplete(state, completeEvent()).state
  return state
}

describe('handleTextDelta late delta after a settled turn (POO-421)', () => {
  it('real Stop sequence: the straggler appends to the settled message instead of creating a fragment card', () => {
    const stateAfterStop = runRealStopSequence(TURN_ID)
    const lastMessageAtBefore = stateAfterStop.session.lastMessageAt
    const settledMessage = stateAfterStop.session.messages.find(m => m.role === 'assistant') as any
    // Precondition: the Stop really pinned the target to the settled message
    expect(stateAfterStop.lateDeltaTarget).toEqual({
      messageId: settledMessage.id,
      turnId: TURN_ID,
      at: expect.any(Number),
    })

    // The ≤50 ms batch straggler lands after the terminal events
    const state = handleTextDelta(stateAfterStop, delta('!', TURN_ID))

    const assistants = state.session.messages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(1)
    expect((assistants[0] as any).content).toBe('Hello world!')
    expect((assistants[0] as any).isStreaming).toBe(false)
    // The settled turn must not re-open streaming state
    expect(state.streaming).toBeNull()
    // Appending a straggler is not a "new message": lastMessageAt must not move
    expect(state.session.lastMessageAt).toBe(lastMessageAtBefore)
    // The target is kept: several stragglers may follow within the window
    expect(state.lateDeltaTarget).toEqual(stateAfterStop.lateDeltaTarget)
  })

  it('keeps the target so several straggler batches all append to the same message', () => {
    const stateAfterStop = runRealStopSequence(TURN_ID)

    let state = handleTextDelta(stateAfterStop, delta('!', TURN_ID))
    state = handleTextDelta(state, delta('?', TURN_ID))

    const assistants = state.session.messages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(1)
    expect((assistants[0] as any).content).toBe('Hello world!?')
    expect(state.lateDeltaTarget).toBeDefined()
  })

  it('regression (review High): a same-turnId delta with NO late-delta target still creates a NEW streaming message', () => {
    // Loaded session whose previous agent instance answered once: after an
    // app restart / runtime rebuild the NEW adapter's first turn re-uses
    // `pi-turn-1__m0`. Nothing was interrupted in this renderer state, so
    // there is no lateDeltaTarget — the delta must open a NEW message and
    // leave the old answer untouched.
    const state = makeState([
      { id: 'msg-old', role: 'assistant', content: 'old answer', timestamp: 100, isStreaming: false, isPending: false, turnId: TURN_ID },
    ])

    const next = handleTextDelta(state, delta('new', TURN_ID))

    const assistants = next.session.messages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(2)
    // Old answer untouched
    expect((assistants[0] as any).id).toBe('msg-old')
    expect((assistants[0] as any).content).toBe('old answer')
    expect((assistants[0] as any).isStreaming).toBe(false)
    // New streaming message carries the reused turnId
    expect((assistants[1] as any).content).toBe('new')
    expect((assistants[1] as any).turnId).toBe(TURN_ID)
    expect((assistants[1] as any).isStreaming).toBe(true)
    expect(next.streaming).toEqual({ content: 'new', turnId: TURN_ID })
  })

  it('window expiry: a straggler outside LATE_DELTA_WINDOW_MS creates a new message and clears the target', () => {
    const stateAfterStop = runRealStopSequence(TURN_ID)
    // Age the target past the window (as if the same turnId reappeared later).
    // The window is measured on the monotonic clock, so the aged stamp uses it
    // too (same clock the handlers compare against).
    const stateWithStaleTarget: SessionState = {
      ...stateAfterStop,
      lateDeltaTarget: {
        ...stateAfterStop.lateDeltaTarget!,
        at: performance.now() - LATE_DELTA_WINDOW_MS - 1000,
      },
    }

    const state = handleTextDelta(stateWithStaleTarget, delta('!', TURN_ID))

    const assistants = state.session.messages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(2)
    expect((assistants[0] as any).content).toBe('Hello world')
    expect((assistants[1] as any).content).toBe('!')
    expect((assistants[1] as any).isStreaming).toBe(true)
    // A genuinely new turn began — the stale target must be dropped
    expect(state.lateDeltaTarget).toBeUndefined()
  })

  it('clock pin (review): the window is measured on the clock the stamping side uses — a straggler past the REAL stamp opens a NEW message', () => {
    // The window-expiry case above OVERWRITES `at` by hand, so it cannot
    // detect the two halves of the window drifting onto different clocks. If
    // only the stamp in handleInterrupted fell back to `Date.now()`,
    // `performance.now() - Date.now()` is always negative and the window
    // would NEVER expire in production — with every overwrite-style test
    // staying green. So this case lets the REAL handleInterrupted stamp the
    // target and ages the monotonic clock from the value the stamping side
    // actually observed.
    let state = makeState([])
    state = handleTextDelta(state, delta('Hello ', TURN_ID))
    state = handleTextDelta(state, delta('world', TURN_ID))
    state = handleInterrupted(state, userStop()).state
    // Capture the monotonic clock right after the stamping side ran (the
    // sequence is inlined, instead of reusing runRealStopSequence, so the
    // capture lands between `interrupted` and `complete`).
    const realBase = performance.now()
    state = handleComplete(state, completeEvent()).state

    // Age the clock past the window, offset from what the stamp observed —
    // the stamp is `realBase' <= realBase`, so the delta is >= window + 1000.
    const realPerformanceNow = globalThis.performance.now
    globalThis.performance.now = () => realBase + LATE_DELTA_WINDOW_MS + 1000
    try {
      const next = handleTextDelta(state, delta('!', TURN_ID))

      const assistants = next.session.messages.filter(m => m.role === 'assistant')
      expect(assistants).toHaveLength(2)
      expect((assistants[0] as any).content).toBe('Hello world')
      expect((assistants[1] as any).content).toBe('!')
      expect((assistants[1] as any).isStreaming).toBe(true)
      expect(next.lateDeltaTarget).toBeUndefined()
    } finally {
      globalThis.performance.now = realPerformanceNow
    }
  })

  it('control: a delta with a different turnId inside the window still creates a new message', () => {
    const stateAfterStop = runRealStopSequence(TURN_ID)

    const state = handleTextDelta(stateAfterStop, delta('other turn', 'pi-turn-2__m0'))

    const assistants = state.session.messages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(2)
    expect((assistants[0] as any).content).toBe('Hello world')
    expect((assistants[1] as any).content).toBe('other turn')
    expect(state.lateDeltaTarget).toBeUndefined()
  })

  it('control: a delta with no turnId still creates a new message', () => {
    const stateAfterStop = runRealStopSequence(TURN_ID)

    const state = handleTextDelta(stateAfterStop, delta('late'))

    const assistants = state.session.messages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(2)
    expect(state.lateDeltaTarget).toBeUndefined()
  })

  it('straggler still appends when a queued user_message is processed between interrupted and the delta', () => {
    let state = runRealStopSequence(TURN_ID)

    // Queued-messages order: the replayed user message is confirmed BEFORE
    // the pending delta batch flushes. The user_message must not clear the
    // target — the window + turnId/messageId match are the guard.
    const userMessage: UserMessageEvent = {
      type: 'user_message',
      sessionId: 'session-1',
      message: { id: 'user-2', role: 'user', content: 'queued prompt', timestamp: 1 } as any,
      status: 'accepted',
    }
    state = handleUserMessage(state, userMessage).state

    const state2 = handleTextDelta(state, delta('!', TURN_ID))

    const assistants = state2.session.messages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(1)
    expect((assistants[0] as any).content).toBe('Hello world!')
    // The replayed user bubble is present next to it
    expect(state2.session.messages.some(m => m.id === 'user-2')).toBe(true)
  })

  it('a text_complete after the Stop does not discard the target (final text then straggler)', () => {
    const stateAfterStop = runRealStopSequence(TURN_ID)
    const textComplete: TextCompleteEvent = {
      type: 'text_complete',
      sessionId: 'session-1',
      text: 'Hello world',
      turnId: TURN_ID,
    }
    const state = handleTextComplete(stateAfterStop, textComplete)
    expect(state.lateDeltaTarget).toEqual(stateAfterStop.lateDeltaTarget)

    const next = handleTextDelta(state, delta('!', TURN_ID))
    const assistants = next.session.messages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(1)
    expect((assistants[0] as any).content).toBe('Hello world!')
    expect(next.streaming).toBeNull()
  })

  it('review: text_complete replacing the target message id rewrites the target — the straggler still appends', () => {
    // Stop settles the message the renderer created under its local id
    let state = makeState([
      { id: 'local-1', role: 'assistant', content: 'Hello world', timestamp: 100, isStreaming: false, isPending: true, turnId: TURN_ID },
    ])
    state = handleInterrupted(state, userStop()).state
    expect(state.lateDeltaTarget).toEqual({ messageId: 'local-1', turnId: TURN_ID, at: expect.any(Number) })

    // text_complete carries the authoritative server id for that turn — the
    // renderer id 'local-1' is replaced, so the target must follow it
    const textComplete: TextCompleteEvent = {
      type: 'text_complete',
      sessionId: 'session-1',
      text: 'Hello world',
      turnId: TURN_ID,
      messageId: 'server-1',
    }
    state = handleTextComplete(state, textComplete)
    expect(state.session.messages.some(m => m.id === 'server-1')).toBe(true)
    expect(state.lateDeltaTarget).toEqual({ messageId: 'server-1', turnId: TURN_ID, at: expect.any(Number) })

    const next = handleTextDelta(state, delta('!', TURN_ID))
    const assistants = next.session.messages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(1)
    expect((assistants[0] as any).id).toBe('server-1')
    expect((assistants[0] as any).content).toBe('Hello world!')
  })

  it('review: the target message gone — a same-turnId delta never appends to ANOTHER settled message carrying that turnId', () => {
    const stateAfterStop = runRealStopSequence(TURN_ID)
    const targetId = stateAfterStop.lateDeltaTarget!.messageId
    // Another settled assistant message with the SAME turnId but a different
    // id (Pi turnId reuse): appending to it would corrupt the wrong bubble.
    const other = { id: 'msg-other', role: 'assistant' as const, content: 'old answer', timestamp: 100, isStreaming: false, isPending: false, turnId: TURN_ID }
    const stateWithOther: SessionState = {
      ...stateAfterStop,
      session: { ...stateAfterStop.session, messages: [other] },
    }
    expect(targetId).not.toBe('msg-other')

    const state = handleTextDelta(stateWithOther, delta('!', TURN_ID))

    const assistants = state.session.messages.filter(m => m.role === 'assistant')
    // The straggler opens a NEW streaming message — it never lands on the
    // turnId-sharing message (the target match is by message id, not turnId)
    expect(assistants).toHaveLength(2)
    expect((assistants[0] as any).id).toBe('msg-other')
    expect((assistants[0] as any).content).toBe('old answer')
    expect((assistants[1] as any).content).toBe('!')
    expect((assistants[1] as any).isStreaming).toBe(true)
    expect(state.lateDeltaTarget).toBeUndefined()
  })

  it('review: an interrupted that settles no assistant message keeps the previous target', () => {
    const stateAfterStop = runRealStopSequence(TURN_ID)
    const settledId = stateAfterStop.lateDeltaTarget!.messageId

    // A silent redirect with nothing pending: no assistant message is settled
    // here, so the target pinned by the Stop must survive untouched.
    const bare: InterruptedEvent = { type: 'interrupted', sessionId: 'session-1' }
    const state = handleInterrupted(stateAfterStop, bare).state
    expect(state.lateDeltaTarget).toEqual(stateAfterStop.lateDeltaTarget)

    const next = handleTextDelta(state, delta('!', TURN_ID))
    const assistants = next.session.messages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(1)
    expect((assistants[0] as any).id).toBe(settledId)
    expect((assistants[0] as any).content).toBe('Hello world!')
  })
})
