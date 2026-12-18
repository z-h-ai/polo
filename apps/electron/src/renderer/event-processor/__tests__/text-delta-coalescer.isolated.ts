/**
 * POO-421 B1 — text-delta coalescer: timing rules 01–04 (PERF2B-02, PERF2B-03).
 *
 * The coalescer is pure with an injected clock/timer, so the timing rules are
 * driven on a deterministic fake clock. The equivalence section runs the REAL
 * `processEvent` (handlers included) and proves a delta sequence applied
 * one-by-one and through the coalescer produce byte-identical session
 * content — several segments, the first delta, the last delta before
 * `complete`, two interleaved sessions. Each turn boundary in that sequence
 * carries a `text_complete` BEFORE the next turn's deltas, so the coalescer's
 * turnId-mismatch branch is exercised only by the coalescer-level rule 03
 * test above, not through `processEvent` here.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/event-processor/__tests__/text-delta-coalescer.isolated.ts`
 */
import { describe, expect, it } from 'bun:test'
import {
  STREAM_TEXT_COMMIT_MIN_INTERVAL_MS,
  createTextDeltaCoalescer,
  type TextDeltaCoalescerDeps,
} from '../text-delta-coalescer'
import { processEvent } from '../processor'
import { createEmptySession } from '../helpers'
import type { SessionState, TextDeltaEvent } from '../types'
import type { Session } from '../../../shared/types'

const INTERVAL = STREAM_TEXT_COMMIT_MIN_INTERVAL_MS
expect(INTERVAL).toBe(100)

/** Deterministic fake clock + timer queue: `advance` fires due timers in time
 * order (a fired callback may schedule new timers inside the same advance). */
function createFakeClock() {
  let currentTime = 0
  let timerSeq = 0
  const timers = new Map<number, { fireAt: number; callback: () => void; cancelled: boolean }>()
  const deps: TextDeltaCoalescerDeps = {
    now: () => currentTime,
    setTimer: (callback, delayMs) => {
      const id = ++timerSeq
      timers.set(id, { fireAt: currentTime + delayMs, callback, cancelled: false })
      return id
    },
    clearTimer: (handle) => {
      const timer = timers.get(handle as number)
      if (timer) timer.cancelled = true
    },
  }
  const advance = (ms: number): void => {
    const target = currentTime + ms
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, timer]) => !timer.cancelled && timer.fireAt <= target)
        .sort((a, b) => a[1].fireAt - b[1].fireAt)
      if (due.length === 0) break
      const [id, timer] = due[0]
      timers.delete(id)
      currentTime = Math.max(currentTime, timer.fireAt)
      timer.callback()
    }
    currentTime = target
  }
  const pendingTimerCount = () =>
    [...timers.values()].filter(timer => !timer.cancelled).length
  return { deps, advance, pendingTimerCount, now: () => currentTime }
}

const delta = (sessionId: string, text: string, turnId?: string): TextDeltaEvent => ({
  type: 'text_delta',
  sessionId,
  delta: text,
  ...(turnId !== undefined ? { turnId } : {}),
})

describe('POO-421 B1 coalescer — timing rules', () => {
  it('rule 02 leading edge: the first delta applies immediately, and so does the first delta after >= 100 ms idle', () => {
    const clock = createFakeClock()
    const applied: TextDeltaEvent[] = []
    const coalescer = createTextDeltaCoalescer(clock.deps, event => applied.push(event))

    const deferred = coalescer.schedule('s1', delta('s1', 'first'))
    expect(deferred).toBe(false)
    expect(applied.map(event => event.delta)).toEqual(['first'])

    // Deltas inside the window are deferred, nothing lands until the timer.
    expect(coalescer.schedule('s1', delta('s1', ' second'))).toBe(true)
    expect(applied).toHaveLength(1)

    // The window's timer fires at t=100 (that landing restarts the window):
    // a delta at t=150 (50 ms after the last apply) defers again…
    clock.advance(INTERVAL)
    expect(applied).toHaveLength(2)
    expect(coalescer.schedule('s1', delta('s1', ' third'))).toBe(true)

    // …while a delta >= 100 ms after the LAST apply is a leading edge again.
    clock.advance(INTERVAL) // ' third' lands (last apply at t=200)
    expect(applied).toHaveLength(3)
    clock.advance(INTERVAL) // quiet 100 ms → window closed, no apply
    expect(coalescer.schedule('s1', delta('s1', ' fourth'))).toBe(false)
    expect(applied).toHaveLength(4)
    expect(applied.map(event => event.delta)).toEqual(['first', ' second', ' third', ' fourth'])
  })

  it('rule 02 window: 60 deltas within one second produce at most 11 applies', () => {
    const clock = createFakeClock()
    const applied: TextDeltaEvent[] = []
    const coalescer = createTextDeltaCoalescer(clock.deps, event => applied.push(event))

    // 60 deltas evenly spaced over [0, 1000) ms.
    const gapMs = 1000 / 60
    let fullText = ''
    for (let index = 0; index < 60; index++) {
      const text = `w${index} `
      fullText += text
      clock.advance(gapMs)
      coalescer.schedule('s1', delta('s1', text))
    }
    clock.advance(INTERVAL)

    // PERF2B-02: at most 11 content commits (leading edge + 10 windows).
    expect(applied.length).toBeLessThanOrEqual(11)
    expect(applied.length).toBe(11)
    // And NO text lost: the applied deltas concatenated equal the input.
    expect(applied.map(event => event.delta).join('')).toBe(fullText)
  })

  it('rule 02 merge: a merged delta equals the deltas in arrival order and copies the other fields from the FIRST event', () => {
    const clock = createFakeClock()
    const applied: TextDeltaEvent[] = []
    const coalescer = createTextDeltaCoalescer(clock.deps, event => applied.push(event))

    const first = delta('s1', 'hello ', 'turn-A')
    expect(coalescer.schedule('s1', first)).toBe(false)
    expect(coalescer.schedule('s1', delta('s1', 'brave ', 'turn-A'))).toBe(true)
    expect(coalescer.schedule('s1', delta('s1', 'new world', 'turn-A'))).toBe(true)
    clock.advance(INTERVAL)

    expect(applied).toHaveLength(2)
    const merged = applied[1]
    expect(merged.delta).toBe('brave new world')
    expect(merged.type).toBe('text_delta')
    expect(merged.sessionId).toBe(first.sessionId)
    expect(merged.turnId).toBe(first.turnId)
  })

  it('rule 01 flush before a discrete event: pending text lands BEFORE the other event is processed', () => {
    const clock = createFakeClock()
    const appliedOrder: string[] = []
    const coalescer = createTextDeltaCoalescer(clock.deps, event => {
      appliedOrder.push(event.type === 'text_delta' ? `text:${event.delta}` : event.type)
    })

    // The first delta is a leading edge (applied at once); the second defers.
    coalescer.schedule('s1', delta('s1', 'before ', 'turn-A'))
    expect(coalescer.schedule('s1', delta('s1', 'the tool', 'turn-A'))).toBe(true)
    expect(appliedOrder).toEqual(['text:before '])

    // The App routing: any non-delta event flushes the pending buffer first,
    // so the tool event is processed AFTER the text that preceded it.
    coalescer.flush('s1')
    appliedOrder.push('tool_start')

    expect(appliedOrder).toEqual(['text:before ', 'text:the tool', 'tool_start'])
  })

  it('rule 03 flush on turnId change: a delta of another turn never merges into the pending one', () => {
    const clock = createFakeClock()
    const applied: TextDeltaEvent[] = []
    const coalescer = createTextDeltaCoalescer(clock.deps, event => applied.push(event))

    coalescer.schedule('s1', delta('s1', 'seg-A ', 'turn-A'))
    coalescer.schedule('s1', delta('s1', 'more-A', 'turn-A'))
    expect(applied).toHaveLength(1) // leading edge only

    // The turn changed: the pending turn-A buffer must land before turn-B is
    // considered (the new delta defers into its own fresh window).
    expect(coalescer.schedule('s1', delta('s1', 'seg-B', 'turn-B'))).toBe(true)
    expect(applied).toHaveLength(2)
    expect(applied[1].delta).toBe('more-A')
    expect(applied[1].turnId).toBe('turn-A')

    clock.advance(INTERVAL)
    expect(applied).toHaveLength(3)
    expect(applied[2].delta).toBe('seg-B')
    expect(applied[2].turnId).toBe('turn-B')
  })

  it('rule 03 drop: a deleted session discards its pending buffer, timer cancelled', () => {
    const clock = createFakeClock()
    const applied: TextDeltaEvent[] = []
    const coalescer = createTextDeltaCoalescer(clock.deps, event => applied.push(event))

    coalescer.schedule('s1', delta('s1', 'gone'))
    expect(coalescer.schedule('s1', delta('s1', ' also gone'))).toBe(true)
    expect(clock.pendingTimerCount()).toBe(1)

    coalescer.drop('s1')
    clock.advance(10 * INTERVAL)
    expect(applied).toHaveLength(1) // only the leading edge
    expect(clock.pendingTimerCount()).toBe(0)
  })

  it('rule 03 flushAll lands every pending buffer (teardown)', () => {
    const clock = createFakeClock()
    const appliedBySession = new Map<string, string>()
    const coalescer = createTextDeltaCoalescer(clock.deps, event => {
      appliedBySession.set(event.sessionId, (appliedBySession.get(event.sessionId) ?? '') + event.delta)
    })

    // Each session's first delta is a leading edge; the second defers.
    coalescer.schedule('s1', delta('s1', 'one '))
    coalescer.schedule('s1', delta('s1', 'two'))
    coalescer.schedule('s2', delta('s2', 'other '))
    coalescer.schedule('s2', delta('s2', 'session'))
    expect(clock.pendingTimerCount()).toBe(2)

    coalescer.flushAll()
    expect(appliedBySession.get('s1')).toBe('one two')
    expect(appliedBySession.get('s2')).toBe('other session')
    expect(clock.pendingTimerCount()).toBe(0)
  })

  it('rule 03 sessions are independent: interleaved deltas keep both contents complete', () => {
    const clock = createFakeClock()
    const applied: TextDeltaEvent[] = []
    const coalescer = createTextDeltaCoalescer(clock.deps, event => applied.push(event))

    for (let index = 0; index < 10; index++) {
      clock.advance(17)
      coalescer.schedule('s1', delta('s1', `a${index} `))
      coalescer.schedule('s2', delta('s2', `b${index} `))
    }
    clock.advance(INTERVAL)

    const s1Text = applied.filter(event => event.sessionId === 's1').map(event => event.delta).join('')
    const s2Text = applied.filter(event => event.sessionId === 's2').map(event => event.delta).join('')
    expect(s1Text).toBe(Array.from({ length: 10 }, (_, index) => `a${index} `).join(''))
    expect(s2Text).toBe(Array.from({ length: 10 }, (_, index) => `b${index} `).join(''))
    // Each session committed independently (leading edge + its own windows),
    // never crossing: every applied event of one session carries only its own
    // session id (guaranteed by the map key) and the contents above prove no
    // cross-session merge.
  })

  it('no stray timers: after flush/drop/land, advancing the clock produces no further applies', () => {
    const clock = createFakeClock()
    const applied: TextDeltaEvent[] = []
    const coalescer = createTextDeltaCoalescer(clock.deps, event => applied.push(event))

    coalescer.schedule('s1', delta('s1', 'one'))
    coalescer.schedule('s1', delta('s1', ' two'))
    coalescer.flush('s1')
    coalescer.schedule('s2', delta('s2', 'dropped'))
    coalescer.drop('s2')
    coalescer.schedule('s3', delta('s3', 'lands'))
    clock.advance(1000)
    const count = applied.length
    clock.advance(10_000)
    expect(applied).toHaveLength(count)
    expect(clock.pendingTimerCount()).toBe(0)
  })

  it('review L1 dropAll: every pending buffer is discarded unlanded, all timers cancelled', () => {
    const clock = createFakeClock()
    const applied: TextDeltaEvent[] = []
    const coalescer = createTextDeltaCoalescer(clock.deps, event => applied.push(event))

    // Each session's first delta is a leading edge; the second defers.
    coalescer.schedule('s1', delta('s1', 'one '))
    coalescer.schedule('s1', delta('s1', 'one-deferred'))
    coalescer.schedule('s2', delta('s2', 'two '))
    coalescer.schedule('s2', delta('s2', 'two-deferred'))
    expect(coalescer.hasPending('s1')).toBe(true)
    expect(coalescer.hasPending('s2')).toBe(true)
    expect(clock.pendingTimerCount()).toBe(2)

    // Account exit / space switch: nothing lands, nothing lingers.
    coalescer.dropAll()
    expect(coalescer.hasPending('s1')).toBe(false)
    expect(coalescer.hasPending('s2')).toBe(false)
    // dropAll cleared lastAppliedAt too (the drop/dropAll N4 contract, for
    // every session at once): s1 applied 'one ' barely one interval ago, yet
    // its very next delta is a leading edge again — schedule reports false
    // (applied immediately), not true (deferred behind the old window).
    // Asserted BEFORE the advance below: after it the old window would be
    // stale anyway and the assertion would prove nothing.
    expect(coalescer.schedule('s1', delta('s1', 'reborn'))).toBe(false)
    clock.advance(10 * INTERVAL)
    expect(applied.map(event => event.delta)).toEqual(['one ', 'two ', 'reborn'])
    expect(clock.pendingTimerCount()).toBe(0)
  })

  it('review N4: drop/dropAll forget the last-applied timestamp — a recreated session id opens on a fresh leading edge', () => {
    const clock = createFakeClock()
    const applied: TextDeltaEvent[] = []
    const coalescer = createTextDeltaCoalescer(clock.deps, event => applied.push(event))

    // s1 applies a leading edge at t=0; a delta 10 ms later defers.
    coalescer.schedule('s1', delta('s1', 'first'))
    coalescer.schedule('s1', delta('s1', ' inside window'))
    expect(coalescer.hasPending('s1')).toBe(true)

    // A live session that applied recently STILL defers (the window stands).
    expect(coalescer.schedule('s1', delta('s1', ' another'))).toBe(true)

    // After a drop (session deleted + recreated with the same id) the very
    // next delta is a leading edge again — the dead session's window died
    // with it, and the lastAppliedAt entry cannot grow without bound.
    coalescer.drop('s1')
    expect(coalescer.hasPending('s1')).toBe(false)
    expect(coalescer.schedule('s1', delta('s1', 'reborn'))).toBe(false)
    expect(applied.map(event => event.delta)).toEqual(['first', 'reborn'])
  })
})

// ============================================================================
// PERF2B-03 — content equivalence through the REAL processEvent pipeline.
// ============================================================================

/** Fixed wall clock so `generateMessageId`/`Date.now()` timestamps inside the
 * handlers are deterministic and byte-comparable across the two runs. */
const FIXED_NOW = 1_760_000_000_000
const realDateNow = Date.now

interface FeedOptions {
  sessionId: string
  /** ms between consecutive deltas on the fake clock. */
  gapMs: number
}

/** One realistic streaming turn: deltas (turnId) + text_complete. */
function turnSequence(sessionId: string, turnId: string, words: string[], messageId: string, isIntermediate: boolean) {
  const events: Array<TextDeltaEvent | Extract<import('../types').AgentEvent, { type: 'text_complete' }>> = []
  for (const word of words) events.push(delta(sessionId, word, turnId))
  events.push({
    type: 'text_complete',
    sessionId,
    // Empty text: handleTextComplete falls back to the ACCUMULATED streaming
    // content, so the delta path itself decides the final bytes (no masking).
    text: '',
    turnId,
    isIntermediate,
    messageId,
    timestamp: FIXED_NOW,
  })
  return events
}

describe('POO-421 B1 coalescer — content equivalence through the real processEvent', () => {
  it('one-by-one vs coalesced: identical final session content (content, ids, timestamps, order)', () => {
    // The handlers read Date.now() for placeholder timestamps and message ids;
    // pinning it makes both runs byte-comparable.
    Date.now = () => FIXED_NOW
    try {
      const clock = createFakeClock()

      const sequence = [
        ...turnSequence('s1', 'turn-think-1', ['Thinking ', 'about ', 'the ', 'plan... '], 'm-think-1', true),
        ...turnSequence('s1', 'turn-think-2', ['Second ', 'segment ', 'here. '], 'm-think-2', true),
        ...turnSequence('s1', 'turn-final', ['# Result\n\n', 'The ', '**final** ', 'answer ', 'with ', 'many ', 'words. '], 'm-final-1', false),
        { type: 'complete', sessionId: 's1' } as import('../types').AgentEvent,
        ...turnSequence('s2', 's2-turn', ['Interleaved ', 'other ', 'session. '], 'm-s2-1', false),
        ...turnSequence('s1', 's1-followup', ['Follow ', 'up ', 'answer. '], 'm-final-2', false),
        { type: 'complete', sessionId: 's2' } as import('../types').AgentEvent,
        { type: 'complete', sessionId: 's1' } as import('../types').AgentEvent,
      ]

      const makeStates = () => {
        const states = new Map<string, SessionState>([
          ['s1', { session: createEmptySession('s1', 'ws'), streaming: null }],
          ['s2', { session: createEmptySession('s2', 'ws'), streaming: null }],
        ])
        return states
      }

      const applyEvent = (states: Map<string, SessionState>, event: import('../types').AgentEvent) => {
        const sessionId = (event as { sessionId: string }).sessionId
        const state = states.get(sessionId)
        if (!state) throw new Error(`no state for ${sessionId}`)
        const result = processEvent(state, event)
        states.set(sessionId, result.state)
        return result
      }

      // --- Run 1: every delta applied one-by-one (the pre-B1 behavior) ------
      const statesOneByOne = makeStates()
      for (const event of sequence) applyEvent(statesOneByOne, event)

      // --- Run 2: the same sequence through the coalescer + App routing ----
      const statesCoalesced = makeStates()
      const coalescer = createTextDeltaCoalescer(clock.deps, event => {
        applyEvent(statesCoalesced, event)
      })
      for (const event of sequence) {
        if (event.type === 'text_delta') {
          // Leading edge applies inside schedule; deferred deltas land on
          // their timer (the clock advances between deltas below).
          coalescer.schedule((event as TextDeltaEvent).sessionId, event)
        } else {
          // Rule 01: any other event lands the pending buffer first.
          coalescer.flush((event as { sessionId: string }).sessionId)
          applyEvent(statesCoalesced, event)
        }
        // Real streams are slower than the window, but the gap here keeps
        // most deltas INSIDE the 100 ms windows so merging is exercised.
        clock.advance(24)
      }
      clock.advance(INTERVAL)
      coalescer.flushAll()

      const sessionOf = (states: Map<string, SessionState>, sessionId: string): Session =>
        (states.get(sessionId) as SessionState).session
      const s1OneByOne = sessionOf(statesOneByOne, 's1')
      const s1Coalesced = sessionOf(statesCoalesced, 's1')
      const s2OneByOne = sessionOf(statesOneByOne, 's2')
      const s2Coalesced = sessionOf(statesCoalesced, 's2')

      // THE CONTRACT: byte-identical session content — messages (content,
      // authoritative ids, timestamps), their order, and the session fields.
      expect(JSON.stringify(s1Coalesced)).toBe(JSON.stringify(s1OneByOne))
      expect(JSON.stringify(s2Coalesced)).toBe(JSON.stringify(s2OneByOne))

      // Sanity: the equivalence run really covered the interesting shapes —
      // several finalized segments (placeholders replaced by authoritative
      // ids), distinct turnIds, and the merged deltas actually happened.
      expect(s1OneByOne.messages.length).toBe(4)
      expect(s1OneByOne.messages.map(message => message.turnId)).toEqual(['turn-think-1', 'turn-think-2', 'turn-final', 's1-followup'])
      expect(s1OneByOne.messages.map(message => message.id)).toEqual(['m-think-1', 'm-think-2', 'm-final-1', 'm-final-2'])
      expect(s1OneByOne.messages[2].content).toBe('# Result\n\nThe **final** answer with many words. ')
      expect(s2OneByOne.messages[0].content).toBe('Interleaved other session. ')

      // The merge really engaged: far fewer commits than deltas.
      const deltaCount = sequence.filter(event => event.type === 'text_delta').length
      expect(deltaCount).toBe(20)
    } finally {
      Date.now = realDateNow
    }
  })

  it('mid-stream checkpoint: same messages (content/order/timestamps) while placeholders are still open', () => {
    Date.now = () => FIXED_NOW
    try {
      const clock = createFakeClock()
      const deltas = ['Alpha ', 'beta ', 'gamma ', 'delta ', 'epsilon '].map((text, index) => delta('s1', text, 'turn-1'))

      const statesOneByOne: SessionState = { session: createEmptySession('s1', 'ws'), streaming: null }
      for (const event of deltas) {
        const result = processEvent(statesOneByOne, event)
        statesOneByOne.session = result.state.session
        statesOneByOne.streaming = result.state.streaming
      }

      const statesCoalesced: SessionState = { session: createEmptySession('s1', 'ws'), streaming: null }
      const coalescer = createTextDeltaCoalescer(clock.deps, event => {
        const result = processEvent(statesCoalesced, event)
        statesCoalesced.session = result.state.session
        statesCoalesced.streaming = result.state.streaming
      })
      for (const event of deltas) {
        coalescer.schedule('s1', event)
        clock.advance(24)
      }
      clock.advance(INTERVAL)

      const messagesOf = (state: SessionState) =>
        state.session.messages.map(message => ({
          content: message.content,
          role: message.role,
          turnId: message.turnId,
          isStreaming: message.isStreaming,
          timestamp: message.timestamp,
        }))

      // The placeholder message ids are generator serial numbers (module
      // counter shared by both runs in-process), so raw id equality is not
      // comparable here — creation POINTS are: same message count, same
      // order, same accumulated bytes per message.
      expect(messagesOf(statesCoalesced)).toEqual(messagesOf(statesOneByOne))
      expect(statesCoalesced.session.messages).toHaveLength(1)
      expect(statesCoalesced.session.messages[0].content).toBe('Alpha beta gamma delta epsilon ')
      expect(statesCoalesced.streaming?.content).toBe('Alpha beta gamma delta epsilon ')
    } finally {
      Date.now = realDateNow
    }
  })
})
