import type { AssistantBillingCapabilities } from '@polo-ai/shared/admin'
import type { AssistantBillingJournalScope } from '@polo-ai/shared/admin/billing-outbox'

/** POO-409 W1: how long one discovered capability answer may be reused. Short
 * by design — a deployment that flips its contract must be picked up within a
 * minute, and no admission decision ever rides a stale answer for longer. */
const CAPABILITY_TTL_MS = 60_000

export interface AssistantBillingCapabilityCacheOptions {
  now?: () => number
  ttlMs?: number
}

export interface AssistantBillingCapabilityCache {
  (scope: AssistantBillingJournalScope): Promise<AssistantBillingCapabilities>
  /** POO-409 review H1: drop one identity's cached answer immediately. A v2
   * route answering 404/405 proves the deployment no longer serves the contract
   * the cache still claims, so the very next read must re-probe instead of
   * riding the stale answer for the rest of the TTL. An in-flight probe is
   * deliberately left alone: its answer reflects the deployment's state at the
   * time it was sent and lands after this invalidation either way. */
  invalidate(scope: AssistantBillingJournalScope): void
}

/**
 * POO-409 W1: a bounded cache for assistant billing interface discovery.
 *
 * - Keyed by the billing identity (admin origin × account × product space), so
 *   one identity can never read another identity's answer.
 * - Bounded: each entry expires after 60s, expired entries are pruned on
 *   every successful probe, failures are never cached, and concurrent probes
 *   of one identity share a single in-flight request.
 * - Interface discovery only. It never caches an authorization, a balance, a
 *   quota or a budget verdict — those stay decision-time reads on the server.
 */
export function createAssistantBillingCapabilityCache(
  probe: (scope: AssistantBillingJournalScope) => Promise<AssistantBillingCapabilities>,
  options: AssistantBillingCapabilityCacheOptions = {},
): AssistantBillingCapabilityCache {
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? CAPABILITY_TTL_MS
  const cached = new Map<string, { expiresAt: number; capabilities: AssistantBillingCapabilities }>()
  const inflight = new Map<string, Promise<AssistantBillingCapabilities>>()
  const keyOf = (scope: AssistantBillingJournalScope): string =>
    JSON.stringify([scope.adminOrigin, scope.accountId, scope.productSpaceId])
  const read = async (scope: AssistantBillingJournalScope): Promise<AssistantBillingCapabilities> => {
    const key = keyOf(scope)
    const entry = cached.get(key)
    if (entry && entry.expiresAt > now()) return entry.capabilities
    cached.delete(key)
    const pending = inflight.get(key)
    if (pending) return pending
    const flight = probe(scope).then(
      capabilities => {
        inflight.delete(key)
        cached.set(key, { expiresAt: now() + ttlMs, capabilities })
        // Keep the map bounded: a long-lived process must not accumulate one
        // slot per identity it has ever seen.
        for (const [staleKey, stale] of cached) if (stale.expiresAt <= now()) cached.delete(staleKey)
        return capabilities
      },
      error => {
        inflight.delete(key)
        throw error
      },
    )
    inflight.set(key, flight)
    return flight
  }
  read.invalidate = (scope: AssistantBillingJournalScope): void => {
    cached.delete(keyOf(scope))
  }
  return read
}
