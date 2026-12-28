/**
 * The persisted plan-mode confirmation record — structurally the Session DTO
 * field (protocol/dto.ts `pendingPlanModeRequest`), mirrored here so the
 * helpers stay decoupled from the full Session type.
 */
export interface PendingPlanModeRequest {
  requestId: string
  reason: string
  createdAt: number
}

/** Minimal structural shape needed from the Session DTO. */
type PlanModeRequestSession = {
  id: string
  pendingPlanModeRequest?: PendingPlanModeRequest
}

/**
 * Pending plan-mode request map helpers (POO-567, D4/Q7-C/Q22).
 *
 * Pure functions so the cleanup semantics stay unit-testable. At most one
 * pending confirmation capsule exists per session; a new requestId replaces
 * the old one.
 *
 * State model (a deliberately light mirror of pending-questions.ts — the
 * plan-mode capsule has no answer payload to guard, so the terminal guard
 * class collapses to two rules):
 * - REALTIME events (plan_mode_request / plan_mode_request_resolved) are
 *   authoritative and mutate the map directly;
 * - session snapshots only FILL HOLES — an existing entry (fresher
 *   event-driven state) is never downgraded, and a resolution recorded
 *   locally is never re-filled by an older in-flight snapshot
 *   (see {@link PendingPlanModeRequestTerminalGuard}).
 */

/**
 * requestId-scoped terminal markers for snapshot filling. A requestId is
 * terminal once a resolution (or a replacement) consumed it locally; a
 * session snapshot that was already in flight carries OLDER state and must
 * never re-fill that capsule.
 */
export class PendingPlanModeRequestTerminalGuard {
  private terminal = new Map<string, Set<string>>()

  /** Record a requestId as terminally settled (resolution consumed it). */
  markResolved(sessionId: string, requestId: string): void {
    let ids = this.terminal.get(sessionId)
    if (!ids) {
      ids = new Set()
      this.terminal.set(sessionId, ids)
    }
    ids.add(requestId)
  }

  /** Whether a snapshot payload with this requestId may fill the hole. */
  canFill(sessionId: string, requestId: string): boolean {
    return !this.terminal.get(sessionId)?.has(requestId)
  }
}

/**
 * Set (replace) the pending plan-mode request for a session. A new requestId
 * automatically replaces the previous entry; the REPLACED requestId is
 * recorded terminal so an older in-flight snapshot can never re-fill it.
 */
export function setPendingPlanModeRequestForSession(
  map: Map<string, PendingPlanModeRequest>,
  sessionId: string,
  request: PendingPlanModeRequest,
  guard?: PendingPlanModeRequestTerminalGuard,
): Map<string, PendingPlanModeRequest> {
  const next = new Map(map)
  const previous = next.get(sessionId)
  next.set(sessionId, request)
  if (guard && previous && previous.requestId !== request.requestId) {
    guard.markResolved(sessionId, previous.requestId)
  }
  return next
}

/**
 * Remove the pending plan-mode request for a session ONLY when its current
 * requestId matches resolvedRequestId — a stale resolution must not delete a
 * newer capsule. The resolved requestId is marked terminal REGARDLESS of the
 * match (same rule as question_resolved).
 *
 * POO-567 review P1-2: a `timeout` resolution is NOT a settlement — the
 * server-side record persists for restart recovery and late clicks (branch ④),
 * so the capsule stays and the requestId is NOT marked terminal (the live
 * record must keep being fillable/refreshable from snapshots).
 */
export function removePendingPlanModeRequestForSession(
  map: Map<string, PendingPlanModeRequest>,
  sessionId: string,
  resolvedRequestId: string,
  guard?: PendingPlanModeRequestTerminalGuard,
  action?: 'enter' | 'execute' | 'feedback' | 'timeout',
): Map<string, PendingPlanModeRequest> {
  if (action === 'timeout') return map
  guard?.markResolved(sessionId, resolvedRequestId)
  const current = map.get(sessionId)
  if (!current || current.requestId !== resolvedRequestId) return map
  const next = new Map(map)
  next.delete(sessionId)
  return next
}

/**
 * Hydrate the pending map from a fully-loaded Session payload. Only FILLS a
 * missing entry — an existing entry (fresher realtime state) is never
 * downgraded or resurrected by an in-flight session fetch, and a payload
 * whose requestId already reached a terminal state locally is never re-filled
 * from an older snapshot.
 */
export function syncPendingPlanModeRequestFromSession(
  map: Map<string, PendingPlanModeRequest>,
  session: PlanModeRequestSession,
  guard?: PendingPlanModeRequestTerminalGuard,
): Map<string, PendingPlanModeRequest> {
  const payload = session.pendingPlanModeRequest
  if (!payload) return map
  if (map.has(session.id)) return map
  if (guard && !guard.canFill(session.id, payload.requestId)) return map
  const next = new Map(map)
  next.set(session.id, payload)
  return next
}

/** Unconditionally clear the capsule for a deleted session. */
export function clearPendingPlanModeRequestForDeletedSession(
  map: Map<string, PendingPlanModeRequest>,
  sessionId: string,
): Map<string, PendingPlanModeRequest> {
  if (!map.has(sessionId)) return map
  const next = new Map(map)
  next.delete(sessionId)
  return next
}
