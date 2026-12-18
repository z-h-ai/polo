/**
 * routeAgentEvent (POO-421 B1, review M1) — the agent-channel routing rules
 * that App.tsx's `onSessionEvent` applies to every event, extracted as a pure
 * function so they are unit-testable without the App's effect wiring.
 *
 * Rules (card POO-421 / PERF2B-02, rule 01/03):
 * - `session_deleted` DISCARDS the session's pending text-delta buffer (the
 *   session's atoms are about to be removed — landing text into them would
 *   resurrect a ghost session) and never reaches the commit sink;
 * - `text_delta` ALWAYS goes through the coalescer's `schedule` and never
 *   through the commit sink directly (the coalescer's leading edge applies
 *   immediate deltas itself; deferred deltas land via the applier);
 * - ANY other event lands the session's pending buffer FIRST (`flush`), so
 *   start / tool / status / complete / error / stop events keep their order
 *   relative to the text that preceded them, and then commits — so after
 *   `text_complete` / error / interrupted no text remains buffered (a stale
 *   buffer would materialize a phantom streaming message later);
 * - (review L3) a flush that THROWS is logged and swallowed: the triggering
 *   event still commits, because a lost `complete`/`error` would strand the
 *   session in `processing` forever.
 *
 * The clock/timer-free shape (coalescer + commit injected by the caller)
 * keeps this module pure; see __tests__/route-agent-event.isolated.ts.
 */

import type { TextDeltaCoalescer } from './text-delta-coalescer'
import type { AgentEvent } from './types'

/** The coalescer surface the router needs (schedule/flush/drop). */
export type RouteCoalescer = Pick<TextDeltaCoalescer, 'schedule' | 'flush' | 'drop'>

/** Session events that route through the coalescer discipline: the agent
 * channel plus the deletion marker (which must drop, never land). */
export type RoutedSessionEvent =
  | AgentEvent
  | { type: 'session_deleted'; sessionId: string }

export function routeAgentEvent(
  event: RoutedSessionEvent,
  sessionId: string,
  coalescer: RouteCoalescer,
  commit: (event: AgentEvent) => void,
): void {
  if (event.type === 'session_deleted') {
    coalescer.drop(sessionId)
    return
  }

  if (event.type === 'text_delta') {
    coalescer.schedule(sessionId, event)
    return
  }

  try {
    coalescer.flush(sessionId)
  } catch (error) {
    // Review L3: the applier's failure must not swallow the triggering
    // event — a dropped complete/error leaves the session processing
    // forever (no further terminal event is coming).
    console.error(`[routeAgentEvent] flushing pending text before ${event.type} failed:`, error)
  }
  commit(event)
}
