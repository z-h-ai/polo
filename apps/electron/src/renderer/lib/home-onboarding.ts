/**
 * POO-430 U1 — the redesigned home's one-shot onboarding-guide state.
 *
 * Device-local user preference only (the home guide was closed / its steps
 * were acted on), stored through the centralized craft- KEYS registry — the
 * same one-shot precedent as whatsNewLastSeenVersion. Never an authorization
 * or activity fact; losing it only re-shows the guide.
 *
 * Wire shape: `{ closedAt?: number; actedAt?: number }` — epoch ms. Any
 * corrupted or wrong-typed payload reads as `{}` (no state → the guide may
 * show again), mirroring the fail-closed discipline of the directory module.
 */

import { KEYS, get, set } from './local-storage'

export interface HomeOnboardingState {
  /** Epoch ms when the user closed the guide (one-shot dismissal). */
  closedAt?: number
  /** Epoch ms when the user acted on (clicked through) a guide step. */
  actedAt?: number
}

/** Wire-shape guard: optional numeric epoch-ms fields, nothing else counts. */
function isHomeOnboardingState(value: unknown): value is HomeOnboardingState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (record.closedAt === undefined || (typeof record.closedAt === 'number' && Number.isFinite(record.closedAt)))
    && (record.actedAt === undefined || (typeof record.actedAt === 'number' && Number.isFinite(record.actedAt)))
}

/**
 * The device-local guide state, or `{}` when absent or corrupted (bad values
 * never crash a read — they simply mean "not seen yet"). The read NORMALIZES:
 * only the two known epoch-ms fields survive, so stale junk keys in storage
 * never leak into the caller's shape.
 */
export function readHomeOnboardingState(): HomeOnboardingState {
  const raw: unknown = get<unknown>(KEYS.homeOnboardingGuide, {})
  if (!isHomeOnboardingState(raw)) return {}
  const state: HomeOnboardingState = {}
  if (raw.closedAt !== undefined) state.closedAt = raw.closedAt
  if (raw.actedAt !== undefined) state.actedAt = raw.actedAt
  return state
}

/** Marks the guide closed (one-shot); preserves a previously recorded actedAt. */
export function markHomeOnboardingClosed(now = Date.now()): void {
  set(KEYS.homeOnboardingGuide, { ...readHomeOnboardingState(), closedAt: now })
}

/** Marks a guide step acted on; preserves a previously recorded closedAt. */
export function markHomeOnboardingActed(now = Date.now()): void {
  set(KEYS.homeOnboardingGuide, { ...readHomeOnboardingState(), actedAt: now })
}
