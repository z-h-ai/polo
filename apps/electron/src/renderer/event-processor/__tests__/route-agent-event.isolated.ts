/**
 * POO-421 B1 (review M1 + L3) — routeAgentEvent: the agent-channel routing
 * rules App.tsx's `onSessionEvent` applies, as a pure unit.
 *
 * Covered here (the B1 coalescer tests only hand-wrote this routing before):
 * - a non-delta event flushes the pending buffer BEFORE it commits (rule 01)
 *   — coalescer calls and commits share ONE log array, so the order itself
 *   is pinned, not just both outcomes having happened;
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

/** Recording stub: what the router did to the coalescer AND the commit sink,
 * in ONE shared log, so the relative order (flush BEFORE commit) is pinned —
 * two separate arrays would let a commit-before-flush implementation pass. */
function recordingCoalescer() {
  const log: string[] = []
  const coalescer: RouteCoalescer = {
    schedule: (_sessionId, event) => {
      log.push(`schedule:${event.delta}`)
      return true
    },
    flush: (sessionId) => { log.push(`flush:${sessionId}`) },
    drop: (sessionId) => { log.push(`drop:${sessionId}`) },
  }
  const commit = (event: AgentEvent) => { log.push(`commit:${event.type}`) }
  return { coalescer, log, commit }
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
    const { coalescer, log, commit } = recordingCoalescer()

    routeAgentEvent(
      asAgentEvent({ type: 'tool_start', sessionId: 's1', toolUseId: 't1' }),
      's1',
      coalescer,
      commit,
    )

    // One shared log: the flush must appear BEFORE the commit, not merely
    // have happened at some point during the call.
    expect(log).toEqual(['flush:s1', 'commit:tool_start'])
  })

  it('rule 02: text_delta always schedules and never commits directly', () => {
    const { coalescer, log, commit } = recordingCoalescer()

    routeAgentEvent(delta('deferred'), 's1', coalescer, commit)

    expect(log).toEqual(['schedule:deferred'])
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
    const { coalescer, log, commit } = recordingCoalescer()

    routeAgentEvent(
      asAgentEvent({ type: 'session_deleted', sessionId: 's1' }),
      's1',
      coalescer,
      commit,
    )

    expect(log).toEqual(['drop:s1'])
  })

  it('after text_complete / error / interrupted the buffer holds no text (buffered text applies BEFORE the event commits)', () => {
    for (const terminalType of ['text_complete', 'error', 'interrupted'] as const) {
      const clock = createFakeClock()
      const log: string[] = []
      const committed: AgentEvent[] = []
      const real = createTextDeltaCoalescer(clock.deps, (event) => log.push(`apply:${event.delta}`))
      const commit = (event: AgentEvent) => {
        log.push(`commit:${event.type}`)
        committed.push(event)
      }

      // First delta is a leading edge; the second defers into the buffer.
      routeAgentEvent(delta('one '), 's1', real, commit)
      routeAgentEvent(delta('two deferred'), 's1', real, commit)
      expect(log).toEqual(['apply:one '])

      routeAgentEvent(
        asAgentEvent({ type: terminalType, sessionId: 's1' }),
        's1',
        real,
        commit,
      )

      // One shared log: the buffered text lands BEFORE the terminal event
      // commits, and nothing is left — advancing the clock produces no
      // further applies (no phantom streaming message after the turn ended).
      expect(log).toEqual(['apply:one ', 'apply:two deferred', `commit:${terminalType}`])
      expect(committed.map(event => event.type)).toEqual([terminalType])
      clock.advance(10 * INTERVAL)
      expect(log.filter(entry => entry.startsWith('apply:'))).toHaveLength(2)
      expect(clock.pendingTimerCount()).toBe(0)
    }
  })

  it('review L3: a throwing flush is logged and swallowed — the triggering event still commits', () => {
    const consoleErrors: unknown[][] = []
    const realConsoleError = console.error
    console.error = (...args: unknown[]) => { consoleErrors.push(args) }
    try {
      const log: string[] = []
      const coalescer: RouteCoalescer = {
        schedule: () => true,
        flush: () => { log.push('flush'); throw new Error('applier exploded') },
        drop: () => { log.push('drop') },
      }
      const commit = (event: AgentEvent) => { log.push(`commit:${event.type}`) }
      const committed: string[] = []

      routeAgentEvent(
        asAgentEvent({ type: 'complete', sessionId: 's1' }),
        's1',
        coalescer,
        (event) => { commit(event); committed.push(event.type) },
      )

      expect(log).toEqual(['flush', 'commit:complete'])
      expect(committed).toEqual(['complete'])
      expect(consoleErrors.length).toBe(1)
      expect(String(consoleErrors[0]?.[0])).toContain('complete')
      expect(String(consoleErrors[0]?.[1])).toContain('applier exploded')
    } finally {
      console.error = realConsoleError
    }
  })
})
