import { describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

// POO-421 review: the reducer tests stay green even if the hook never
// writes/reads the late-delta target Map — this file tests the REAL
// `useEventProcessor` hook (the only link that makes the Stop-straggler fix
// effective in the live pipeline): `handleInterrupted` pins the target in the
// hook's per-session ref Map, `complete`/`status`/`info`/`error` must leave it
// there, and the late `text_delta` must see it again when the hook rebuilds
// `currentState`.
//
// DOM first, then hook imports via dynamic import (same pattern as
// useEditPopoverSessionRestore.test.tsx — no mock.module, keeps the process
// clean for the full-suite shared-process run). Pin a macOS userAgent: happy-dom
// defaults to Windows, which would flip `isWindows`/`PATH_SEP` in @/lib/platform
// for every test file that runs after this one in the shared bun process.
if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

const { renderHook, act } = await import('@testing-library/react')
const { useEventProcessor } = await import('../useEventProcessor')

type AgentEvent = import('../types').AgentEvent
type TextDeltaEvent = import('../types').TextDeltaEvent
type Session = import('../../../shared/types').Session

const SESSION_ID = 'session-1'
const TURN_ID = 'pi-turn-1__m0'

function delta(text: string, turnId?: string): TextDeltaEvent {
  return {
    type: 'text_delta',
    sessionId: SESSION_ID,
    delta: text,
    ...(turnId !== undefined ? { turnId } : {}),
  }
}

/** User-initiated stop (the shape the Stop button produces). */
function userStop(): AgentEvent {
  return {
    type: 'interrupted',
    sessionId: SESSION_ID,
    message: { id: 'info-1', role: 'info', content: 'Response interrupted', timestamp: 0 } as any,
  }
}

function completeEvent(): AgentEvent {
  return { type: 'complete', sessionId: SESSION_ID }
}

describe('useEventProcessor late-delta target Map (POO-421)', () => {
  it('interrupted → complete → late text_delta: the straggler is appended to the settled message (exactly one assistant message)', () => {
    const { result } = renderHook(() => useEventProcessor())
    // Mirrors commitAgentEvent: each processed session becomes the NEXT call's
    // currentSession (the atom's value in the live pipeline). A holder object
    // keeps `session`'s declared type across the closures (TS flow-narrowing
    // would otherwise pin the outer `let` to null).
    const state: { session: Session | null } = { session: null }
    const feed = (event: AgentEvent) => {
      act(() => {
        ;({ session: state.session } = result.current.processAgentEvent(event, state.session, 'ws-1'))
      })
    }

    feed(delta('Hello ', TURN_ID))
    feed(delta('world', TURN_ID))
    feed(userStop())
    feed(completeEvent())

    const assistantsOf = (holder: { session: Session | null }) =>
      (holder.session as Session).messages.filter(m => m.role === 'assistant')
    expect(assistantsOf(state)).toHaveLength(1)
    expect((assistantsOf(state)[0] as any).content).toBe('Hello world')

    // The ≤50 ms delta batch flushes AFTER the terminal events
    feed(delta('!', TURN_ID))

    const assistants = assistantsOf(state)
    expect(assistants).toHaveLength(1)
    expect((assistants[0] as any).content).toBe('Hello world!')
    expect((assistants[0] as any).isStreaming).toBe(false)
    expect((state.session as Session).isProcessing).toBe(false)
  })

  it('status / info / error interleaved between interrupted and the straggler: still appended', () => {
    const { result } = renderHook(() => useEventProcessor())
    const state: { session: Session | null } = { session: null }
    const feed = (event: AgentEvent) => {
      act(() => {
        ;({ session: state.session } = result.current.processAgentEvent(event, state.session, 'ws-1'))
      })
    }

    feed(delta('Hello ', TURN_ID))
    feed(delta('world', TURN_ID))
    feed(userStop())
    feed(completeEvent())
    // These handlers don't participate in the target's lifecycle (their
    // ProcessResult lacks the field) — the hook must keep the Map entry.
    feed({ type: 'status', sessionId: SESSION_ID, message: 'Compacting…', statusType: 'compacting' })
    feed({ type: 'info', sessionId: SESSION_ID, message: 'done', level: 'info' })
    feed({ type: 'error', sessionId: SESSION_ID, error: 'late bookkeeping failure' })

    feed(delta('!', TURN_ID))

    const assistants = (state.session as Session).messages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(1)
    expect((assistants[0] as any).content).toBe('Hello world!')
  })

  it('a delta with no target in the Map (no interrupted before it) still opens a NEW streaming message', () => {
    // Guard against a hook that would keep a target forever: without the Stop
    // there IS no target, so a delta for a fresh turn creates a new message
    // (text_complete finalized the previous one — nothing is streaming).
    const { result } = renderHook(() => useEventProcessor())
    const state: { session: Session | null } = { session: null }
    const feed = (event: AgentEvent) => {
      act(() => {
        ;({ session: state.session } = result.current.processAgentEvent(event, state.session, 'ws-1'))
      })
    }

    feed(delta('Hello ', TURN_ID))
    feed({ type: 'text_complete', sessionId: SESSION_ID, text: 'Hello', turnId: TURN_ID })
    feed(completeEvent())
    feed(delta('!', 'pi-turn-2__m0'))

    const assistants = (state.session as Session).messages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(2)
    expect((assistants[0] as any).content).toBe('Hello')
    expect((assistants[1] as any).content).toBe('!')
  })

  it('clearLateDeltaTargets drops the target — the next same-turnId delta opens a NEW message', () => {
    const { result } = renderHook(() => useEventProcessor())
    const state: { session: Session | null } = { session: null }
    const feed = (event: AgentEvent) => {
      act(() => {
        ;({ session: state.session } = result.current.processAgentEvent(event, state.session, 'ws-1'))
      })
    }

    feed(delta('Hello ', TURN_ID))
    feed(userStop())
    feed(completeEvent())
    // The teardown path (session_deleted / whole-population rewrite)
    result.current.clearLateDeltaTargets(SESSION_ID)

    feed(delta('!', TURN_ID))

    const assistants = (state.session as Session).messages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(2)
    expect((assistants[0] as any).content).toBe('Hello ')
  })

  it('clearLateDeltaTargets() without an id clears EVERY session', () => {
    const { result } = renderHook(() => useEventProcessor())
    const a = { session: null as Session | null }
    const b = { session: null as Session | null }
    const feedTo = (holder: { session: Session | null }, event: AgentEvent) => {
      act(() => {
        ;({ session: holder.session } = result.current.processAgentEvent(event, holder.session, 'ws-1'))
      })
    }

    feedTo(a, delta('Hello ', TURN_ID))
    feedTo(a, userStop())
    feedTo(b, delta('Other ', 'pi-turn-9__m0'))
    feedTo(b, userStop())
    // The teardown path (account exit / space switch / population rewrite)
    result.current.clearLateDeltaTargets()

    feedTo(a, delta('!', TURN_ID))
    feedTo(b, delta('!', 'pi-turn-9__m0'))

    expect((a.session as Session).messages.filter(m => m.role === 'assistant')).toHaveLength(2)
    expect((b.session as Session).messages.filter(m => m.role === 'assistant')).toHaveLength(2)
  })
})
