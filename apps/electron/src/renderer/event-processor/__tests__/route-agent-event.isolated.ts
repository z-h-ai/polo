/**
 * POO-421 B1 (review M1 + L3) — routeAgentEvent: the agent-channel routing
 * rules App.tsx's `onSessionEvent` applies, as a pure unit.
 *
 * Covered here (the B1 coalescer tests only hand-wrote this routing before):
 * - a non-delta event flushes the pending buffer BEFORE it commits (rule 01);
 * - `text_delta` always schedules and never commits directly (rule 02);
 * - `session_deleted` discards the buffer and never commits (rule 03);
 * - after text_complete / error / interrupted the buffer holds no text (a
 *   stale buffer would materialize a phantom streaming message later);
 * - (review L3) a throwing flush is logged and swallowed — the triggering
 *   event still commits, because a lost complete/error strands the session
 *   in `processing` forever.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/event-processor/__tests__/route-agent-event.isolated.ts`
 */
import { describe, expect, it } from 'bun:test'
import { routeAgentEvent, type RouteCoalescer } from '../route-agent-event'
import {
  STREAM_TEXT_COMMIT_MIN_INTERVAL_MS,
  createTextDeltaCoalescer,
  type TextDeltaCoalescerDeps,
} from '../text-delta-coalescer'
import type { AgentEvent, TextDeltaEvent } from '../types'

const INTERVAL = STREAM_TEXT_COMMIT_MIN_INTERVAL_MS

/** Recording stub: what the router did to the coalescer, in order. */
function recordingCoalescer() {
  const calls: string[] = []
  const coalescer: RouteCoalescer = {
    schedule: (_sessionId, event) => {
      calls.push(`schedule:${event.delta}`)
      return true
    },
    flush: (sessionId) => { calls.push(`flush:${sessionId}`) },
    drop: (sessionId) => { calls.push(`drop:${sessionId}`) },
  }
  return { coalescer, calls }
}

/** Deterministic fake clock + timer queue (same recipe as the coalescer
 * tests) for the real-coalescer sections. */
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
  return { deps, advance, pendingTimerCount }
}

const delta = (text: string, turnId?: string): TextDeltaEvent => ({
  type: 'text_delta',
  sessionId: 's1',
  delta: text,
  ...(turnId !== undefined ? { turnId } : {}),
})

const asAgentEvent = (event: Record<string, unknown>): AgentEvent => event as unknown as AgentEvent

describe('POO-421 B1 routing (review M1) — routeAgentEvent', () => {
  it('rule 01: a non-delta event flushes the pending buffer BEFORE it commits', () => {
    const { coalescer, calls } = recordingCoalescer()
    const committed: string[] = []

    routeAgentEvent(
      asAgentEvent({ type: 'tool_start', sessionId: 's1', toolUseId: 't1' }),
      's1',
      coalescer,
      (event) => committed.push(event.type),
    )

    expect(calls).toEqual(['flush:s1'])
    expect(committed).toEqual(['tool_start'])
  })

  it('rule 02: text_delta always schedules and never commits directly', () => {
    const { coalescer, calls } = recordingCoalescer()
    const committed: AgentEvent[] = []

    routeAgentEvent(delta('deferred'), 's1', coalescer, (event) => committed.push(event))

    expect(calls).toEqual(['schedule:deferred'])
    expect(committed).toEqual([])
  })

  it('rule 02 through the REAL coalescer: the leading edge lands via the applier, not via commit', () => {
    const clock = createFakeClock()
    const applied: TextDeltaEvent[] = []
    const real = createTextDeltaCoalescer(clock.deps, (event) => applied.push(event))
    const committed: AgentEvent[] = []

    routeAgentEvent(delta('leading'), 's1', real, (event) => committed.push(event))

    // The coalescer applied the delta itself (leading edge); commit saw nothing.
    expect(applied.map(event => event.delta)).toEqual(['leading'])
    expect(committed).toEqual([])
  })

  it('rule 03: session_deleted drops the buffer and never commits', () => {
    const { coalescer, calls } = recordingCoalescer()
    const committed: AgentEvent[] = []

    routeAgentEvent(
      asAgentEvent({ type: 'session_deleted', sessionId: 's1' }),
      's1',
      coalescer,
      (event) => committed.push(event),
    )

    expect(calls).toEqual(['drop:s1'])
    expect(committed).toEqual([])
  })

  it('after text_complete / error / interrupted the buffer holds no text (each terminal event flushes first)', () => {
    for (const terminalType of ['text_complete', 'error', 'interrupted'] as const) {
      const clock = createFakeClock()
      const applied: TextDeltaEvent[] = []
      const committed: AgentEvent[] = []
      const real = createTextDeltaCoalescer(clock.deps, (event) => applied.push(event))

      // First delta is a leading edge; the second defers into the buffer.
      routeAgentEvent(delta('one '), 's1', real, (event) => committed.push(event))
      routeAgentEvent(delta('two deferred'), 's1', real, (event) => committed.push(event))
      expect(applied).toHaveLength(1)

      routeAgentEvent(
        asAgentEvent({ type: terminalType, sessionId: 's1' }),
        's1',
        real,
        (event) => committed.push(event),
      )

      // The pending text landed BEFORE the terminal event, and nothing is
      // left: advancing the clock produces no further applies (no phantom
      // streaming message after the turn ended).
      expect(applied.map(event => event.delta)).toEqual(['one ', 'two deferred'])
      expect(committed.map(event => event.type)).toEqual([terminalType])
      clock.advance(10 * INTERVAL)
      expect(applied).toHaveLength(2)
      expect(clock.pendingTimerCount()).toBe(0)
    }
  })

  it('review L3: a throwing flush is logged and swallowed — the triggering event still commits', () => {
    const consoleErrors: unknown[][] = []
    const realConsoleError = console.error
    console.error = (...args: unknown[]) => { consoleErrors.push(args) }
    try {
      const calls: string[] = []
      const coalescer: RouteCoalescer = {
        schedule: () => true,
        flush: () => { calls.push('flush'); throw new Error('applier exploded') },
        drop: () => { calls.push('drop') },
      }
      const committed: string[] = []

      routeAgentEvent(
        asAgentEvent({ type: 'complete', sessionId: 's1' }),
        's1',
        coalescer,
        (event) => committed.push(event.type),
      )

      expect(calls).toEqual(['flush'])
      expect(committed).toEqual(['complete'])
      expect(consoleErrors.length).toBe(1)
      expect(String(consoleErrors[0]?.[0])).toContain('complete')
      expect(String(consoleErrors[0]?.[1])).toContain('applier exploded')
    } finally {
      console.error = realConsoleError
    }
  })
})
