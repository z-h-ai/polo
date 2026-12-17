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
): (scope: AssistantBillingJournalScope) => Promise<AssistantBillingCapabilities> {
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? CAPABILITY_TTL_MS
  const cached = new Map<string, { expiresAt: number; capabilities: AssistantBillingCapabilities }>()
  const inflight = new Map<string, Promise<AssistantBillingCapabilities>>()
  return async scope => {
    const key = JSON.stringify([scope.adminOrigin, scope.accountId, scope.productSpaceId])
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
}
