/**
 * POO-567: pending plan-mode request map semantics (D4/Q7-C/Q22).
 *
 * The capsule's cleanup rules mirror pending-questions: a stale resolution
 * must never delete a newer capsule, and a session snapshot only fills holes
 * — a fresher event-driven entry is never downgraded, and a requestId that
 * already reached a terminal state locally is never re-filled by an older
 * in-flight fetch.
 */

import { describe, expect, it } from 'bun:test'
import {
  clearPendingPlanModeRequestForDeletedSession,
  PendingPlanModeRequestTerminalGuard,
  removePendingPlanModeRequestForSession,
  setPendingPlanModeRequestForSession,
  syncPendingPlanModeRequestFromSession,
} from '../pending-plan-mode-requests'

function makeRequest(requestId: string): { requestId: string; reason: string; createdAt: number } {
  return { requestId, reason: `reason-${requestId}`, createdAt: Date.now() }
}

describe('pendingPlanModeRequests map helpers', () => {
  it('set replaces the previous pending request for the session', () => {
    let map = new Map<string, { requestId: string; reason: string; createdAt: number }>()
    map = setPendingPlanModeRequestForSession(map, 's-1', makeRequest('r1'))
    map = setPendingPlanModeRequestForSession(map, 's-1', makeRequest('r2'))

    expect(map.get('s-1')?.requestId).toBe('r2')
    expect(map.size).toBe(1)
  })

  it('set marks the replaced requestId terminal in the guard', () => {
    const guard = new PendingPlanModeRequestTerminalGuard()
    let map = new Map<string, { requestId: string; reason: string; createdAt: number }>()
    map = setPendingPlanModeRequestForSession(map, 's-1', makeRequest('r1'), guard)
    map = setPendingPlanModeRequestForSession(map, 's-1', makeRequest('r2'), guard)

    // An older in-flight snapshot still carrying r1 must not re-fill it.
    expect(guard.canFill('s-1', 'r1')).toBe(false)
    expect(guard.canFill('s-1', 'r2')).toBe(true)
  })

  it('remove deletes only when the current requestId matches', () => {
    const guard = new PendingPlanModeRequestTerminalGuard()
    let map = new Map<string, { requestId: string; reason: string; createdAt: number }>()
    map = setPendingPlanModeRequestForSession(map, 's-1', makeRequest('r1'), guard)
    map = removePendingPlanModeRequestForSession(map, 's-1', 'r1', guard)
    expect(map.has('s-1')).toBe(false)
  })

  it('remove keeps the newer capsule when the resolution targets the older request', () => {
    const guard = new PendingPlanModeRequestTerminalGuard()
    let map = new Map<string, { requestId: string; reason: string; createdAt: number }>()
    map = setPendingPlanModeRequestForSession(map, 's-1', makeRequest('r1'), guard)
    map = setPendingPlanModeRequestForSession(map, 's-1', makeRequest('r2'), guard)

    const after = removePendingPlanModeRequestForSession(map, 's-1', 'r1', guard)
    expect(after.get('s-1')?.requestId).toBe('r2')
    // The stale r1 resolution still proves r1 terminal.
    expect(guard.canFill('s-1', 'r1')).toBe(false)
  })

  // POO-567 review P1-2: a timeout is NOT a settlement — the server record
  // persists for restart recovery and late clicks, so the capsule stays and
  // the requestId stays fillable (no terminal mark).
  it('timeout resolution keeps the capsule', () => {
    const guard = new PendingPlanModeRequestTerminalGuard()
    let map = new Map<string, { requestId: string; reason: string; createdAt: number }>()
    map = setPendingPlanModeRequestForSession(map, 's-1', makeRequest('r1'), guard)
    map = removePendingPlanModeRequestForSession(map, 's-1', 'r1', guard, 'timeout')
    expect(map.get('s-1')?.requestId).toBe('r1')
    expect(guard.canFill('s-1', 'r1')).toBe(true)
  })

  it('enter resolution still removes the capsule', () => {
    const guard = new PendingPlanModeRequestTerminalGuard()
    let map = new Map<string, { requestId: string; reason: string; createdAt: number }>()
    map = setPendingPlanModeRequestForSession(map, 's-1', makeRequest('r1'), guard)
    map = removePendingPlanModeRequestForSession(map, 's-1', 'r1', guard, 'enter')
    expect(map.has('s-1')).toBe(false)
    expect(guard.canFill('s-1', 'r1')).toBe(false)
  })

  it('clear for a deleted session drops the entry and is idempotent', () => {
    let map = new Map<string, { requestId: string; reason: string; createdAt: number }>()
    map = setPendingPlanModeRequestForSession(map, 's-1', makeRequest('r1'))
    const cleared = clearPendingPlanModeRequestForDeletedSession(map, 's-1')
    expect(cleared.has('s-1')).toBe(false)
    expect(clearPendingPlanModeRequestForDeletedSession(cleared, 's-1')).toBe(cleared)
  })
})

describe('syncPendingPlanModeRequestFromSession (restart/open hydration)', () => {
  it('fills a missing entry from the session DTO (capsule revives after restart)', () => {
    let map = new Map<string, { requestId: string; reason: string; createdAt: number }>()
    map = syncPendingPlanModeRequestFromSession(map, { id: 's-1', pendingPlanModeRequest: makeRequest('r1') })
    expect(map.get('s-1')?.requestId).toBe('r1')
  })

  it('never downgrades a fresher event-driven entry with a stale fetch', () => {
    let map = new Map<string, { requestId: string; reason: string; createdAt: number }>()
    map = setPendingPlanModeRequestForSession(map, 's-1', makeRequest('r2'))
    map = syncPendingPlanModeRequestFromSession(map, { id: 's-1', pendingPlanModeRequest: makeRequest('r1') })
    expect(map.get('s-1')?.requestId).toBe('r2')
  })

  it('never re-fills a requestId that was resolved locally', () => {
    const guard = new PendingPlanModeRequestTerminalGuard()
    let map = new Map<string, { requestId: string; reason: string; createdAt: number }>()
    map = setPendingPlanModeRequestForSession(map, 's-1', makeRequest('r1'), guard)
    map = removePendingPlanModeRequestForSession(map, 's-1', 'r1', guard)
    // An in-flight snapshot carrying the (now resolved) r1 lands late.
    map = syncPendingPlanModeRequestFromSession(map, { id: 's-1', pendingPlanModeRequest: makeRequest('r1') }, guard)
    expect(map.has('s-1')).toBe(false)
  })

  it('returns the same map reference when the payload is absent', () => {
    const map = new Map<string, { requestId: string; reason: string; createdAt: number }>()
    expect(syncPendingPlanModeRequestFromSession(map, { id: 's-1' })).toBe(map)
  })
})
