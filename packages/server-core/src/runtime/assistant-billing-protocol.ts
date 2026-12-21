/**
 * POO-437 review (high): the admission protocol each journal scope last
 * negotiated, as recorded by the assistant billing coordinator at its two
 * decision points (the combined capability negotiation inside `beforeSend`
 * and the "v2 route answered 404/405 → run this attempt's admission over the
 * legacy two-step" fallback).
 *
 * WHY A SEPARATE MODULE: the map must be readable by the per-turn timing
 * tracker (turn-timing.ts) WITHOUT pulling the billing module's transport,
 * journal and `@polo-ai/shared/config` surface into whatever imports the
 * tracker — the app-SDK session deliberately deep-imports turn-timing so its
 * module graph stays out of mocked config surfaces. The recording function
 * and the read are re-exported from `assistant-billing.ts`, which owns the
 * decision points; this module only holds the in-memory registry and is
 * behavior-neutral: two synchronous writes per admission attempt, no
 * network, no negotiation change.
 *
 * Why this exists: the per-turn timing record carries the `billing` protocol
 * dimension, and nothing outside the billing module can observe which
 * protocol an attempt actually used — the admission diagnostic record's
 * `settledAt` stamp rides the same lease under BOTH protocols, so the old
 * "saw settledAt ⇒ v2" inference reported every legacy turn as `v2`. The
 * tracker reads this map read-only at the turn's exit; an un-negotiated
 * scope answers `null` and the turn produces no record rather than a
 * guessed one.
 */
import type { AssistantBillingJournalScope } from '@polo-ai/shared/admin/billing-outbox'

export type AssistantBillingProtocol = 'v2' | 'legacy'

const negotiatedProtocols = new Map<string, AssistantBillingProtocol>()
/** A process holds one scope per (admin, account, space) it bills under. */
const MAX_NEGOTIATED_PROTOCOLS = 128

function protocolKeyOf(scope: AssistantBillingJournalScope): string {
  return `${scope.subjectKind}|${scope.adminOrigin}|${scope.accountId}|${scope.productSpaceId}`
}

/** Record THIS attempt's negotiated admission protocol for `scope`. */
export function noteAssistantBillingProtocol(scope: AssistantBillingJournalScope, protocol: AssistantBillingProtocol): void {
  const key = protocolKeyOf(scope)
  if (!negotiatedProtocols.has(key) && negotiatedProtocols.size >= MAX_NEGOTIATED_PROTOCOLS) {
    const oldest = negotiatedProtocols.keys().next().value
    if (oldest !== undefined) negotiatedProtocols.delete(oldest)
  }
  negotiatedProtocols.set(key, protocol)
}

/**
 * The admission protocol this process last negotiated for `scope`, or `null`
 * when THIS process has never negotiated one (no admission ran yet). The
 * caller decides what a null means — for the POO-437 turn timing it means
 * the turn produces no `billing` attribution and therefore no record.
 */
export function readAssistantBillingProtocol(scope: AssistantBillingJournalScope): AssistantBillingProtocol | null {
  return negotiatedProtocols.get(protocolKeyOf(scope)) ?? null
}

/** Test seam: forget every negotiated protocol. */
export function resetAssistantBillingProtocolForTests(): void {
  negotiatedProtocols.clear()
}
