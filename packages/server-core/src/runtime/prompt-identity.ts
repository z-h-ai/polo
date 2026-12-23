/**
 * POO-487 — the system prompt's identity-name resolver (server-core side).
 *
 * The Name line in the system prompt comes from the CURRENT conversation
 * space's name, never from the retired local prefs.name:
 * - enterprise space → that space's EnterpriseMembership displayName (from
 *   GET /api/me/profile's `spaces`);
 * - personal / no space → the account's User.displayName;
 * - all empty → null, and the prompt layer omits the Name line entirely.
 *
 * The product-space→enterprise mapping reads the same verified product-space
 * list the session layer uses (getProductSpaceContextStorage). The profile
 * projection is cached per account with a small TTL and refreshed
 * opportunistically on login and on every successful self-identity read/edit
 * — the resolver itself stays SYNCHRONOUS (the shared prompt seam is sync).
 */
import {
  getProductSpaceContextStorage,
  setPromptIdentityNameReader,
  type PromptIdentityNameReader,
} from '@polo-ai/shared/config'
import type { MeProfile } from '@polo-ai/shared/admin/me-profile'

const PROMPT_IDENTITY_TTL_MS = 5 * 60_000
const PROMPT_IDENTITY_CACHE_MAX = 8

interface CachedIdentityProfile {
  profile: MeProfile
  fetchedAt: number
}

const identityProfileCache = new Map<string, CachedIdentityProfile>()

/** Cache a fresh projection (login/profile read/edit success paths). */
export function cachePromptIdentityProfile(accountId: string, profile: MeProfile): void {
  if (!accountId) return
  if (!identityProfileCache.has(accountId) && identityProfileCache.size >= PROMPT_IDENTITY_CACHE_MAX) {
    // Drop the oldest entry — a tiny LRU over signed-in accounts.
    const oldest = identityProfileCache.keys().next().value
    if (oldest !== undefined) identityProfileCache.delete(oldest)
  }
  identityProfileCache.set(accountId, { profile, fetchedAt: Date.now() })
}

export function clearPromptIdentityProfile(accountId: string): void {
  identityProfileCache.delete(accountId)
}

export function isPromptIdentityProfileFresh(accountId: string): boolean {
  const cached = identityProfileCache.get(accountId)
  return !!cached && Date.now() - cached.fetchedAt < PROMPT_IDENTITY_TTL_MS
}

/** POO-487 review D5: the admin RPC layer registers the session-fenced
 * refresher here (this module has no client access). The resolver stays
 * SYNCHRONOUS — a stale cache only TRIGGERS the refresh. */
type PromptIdentityRefresher = (accountId: string) => Promise<void>
let promptIdentityRefresher: PromptIdentityRefresher | null = null
const refreshInFlight = new Set<string>()

export function registerPromptIdentityRefresher(refresh: PromptIdentityRefresher | null): void {
  promptIdentityRefresher = refresh
}

/** Fire-and-forget single-flight refresh for one stale account: while the
 * refresh runs, further stale reads do NOT stack another one. */
function noteStaleIdentityForRefresh(accountId: string): void {
  if (!promptIdentityRefresher || refreshInFlight.has(accountId)) return
  refreshInFlight.add(accountId)
  void (async () => {
    try {
      await promptIdentityRefresher?.(accountId)
    } catch {
      // Refresh is best-effort; the cache keeps its previous value.
    } finally {
      refreshInFlight.delete(accountId)
    }
  })()
}

/**
 * The synchronous resolver installed into the shared prompt seam.
 * Enterprise space → membership name in THAT space; personal/no space →
 * account displayName; all empty → null (no Name line).
 */
export const resolvePromptIdentityForScope: PromptIdentityNameReader = (
  accountId,
  productSpaceId,
) => {
  if (!accountId) return null
  const cached = identityProfileCache.get(accountId)
  if (!cached) return null
  // POO-487 review D5: a stale projection still answers THIS call from the
  // cached value (the shared prompt seam is synchronous) but triggers one
  // single-flight async refresh so the next turn reads fresh data.
  if (!isPromptIdentityProfileFresh(accountId)) {
    noteStaleIdentityForRefresh(accountId)
  }
  const { profile } = cached

  let enterpriseId: string | null = null
  try {
    const verified = getProductSpaceContextStorage(accountId)?.verifiedContext
    const space = verified?.list.productSpaces.find(candidate => candidate.id === productSpaceId)
    if (space && space.kind === 'enterprise') enterpriseId = space.enterpriseId
  } catch {
    // Storage unavailable — fall through to the personal-space name.
  }

  if (enterpriseId) {
    const membershipName = profile.spaces.find(space => space.enterpriseId === enterpriseId)?.name
    if (membershipName && membershipName.trim().length > 0) return membershipName.trim()
    // An EMPTY membership name falls through to the account name — the
    // prompt's "全空不注入" refers to the whole chain being empty, matching
    // the display chain's fallback order (membership → account name).
  }

  const displayName = profile.displayName
  return displayName && displayName.trim().length > 0 ? displayName.trim() : null
}

/** Install the seam (idempotent). */
export function installPromptIdentityNameReader(): void {
  setPromptIdentityNameReader(resolvePromptIdentityForScope)
}
