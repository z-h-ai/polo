/**
 * POO-450 review R3 (D6): the edit-lease identity registry — MODULE level,
 * outside React (the same lifetime discipline as fileEditorRegistry).
 *
 * The controller's last-held lease identity used to live in a hook-instance
 * ref: the browser area mounts ONLY the active tab's content, so a tab
 * switch unmounted the controller and the identity died with it. The
 * remounted controller then read the server's still-valid residual marker
 * (TTL ~5min) as held-by-other — WITH OUR OWN NAME — and the read-only
 * surface (no tabindex without edit rights) could never focus to
 * re-acquire and self-heal. Keying this map by scopeKey means ANY
 * controller instance (across tab switches and remounts) recognizes its
 * own residual marker while it stays valid.
 *
 * Identity = holderUserId + acquiredAt. `expiresAt` is deliberately NOT
 * part of the equality: a renew whose ANSWER was lost (the server extended
 * the marker anyway) must still match, and a different instance of the same
 * account always carries a fresh acquiredAt (never misjudged as ours) —
 * 后端假设: every acquire (and every re-acquire by another instance of the
 * same account) is answered with a NEWLY GENERATED acquiredAt; the marker
 * it minted keeps that acquiredAt across renews. If the backend ever
 * started reusing acquiredAt values across acquires, this equality would
 * misjudge another instance's lease as ours.
 *
 * Scope switches need no explicit invalidation — the map is keyed per
 * scope, so a controller never consults another scope's entry. Records
 * clear when the lease is DEFINITELY gone: a held-by-other answer
 * (acquire/renew) or a confirmed release. They deliberately do NOT clear
 * on unmount — the 停续 / dirty leave keeps the marker valid server-side,
 * which is exactly the window the remount recognition serves.
 *
 * Known boundary: the map is in-memory. After an app restart a residual
 * marker inside its TTL would read as held-by-other once — cross-restart
 * persistence is deliberately not built (the marker's TTL almost certainly
 * lapsed across a restart).
 */

export interface EditLeaseIdentity {
  holderUserId: string
  acquiredAt: string
}

/** R4 G5: capped like LAST_RECHECK_ENTRIES_MAX (use-project-file-source) —
 * tab/asset ids never repeat within a session, so without the cap the map
 * grew by one entry per visited asset for the whole session. FIFO, oldest
 * evicted; a live lease's record is refreshed on every renew, so an evicted
 * record implies a long-idle scope whose marker has almost certainly
 * expired anyway. */
const IDENTITIES_MAX = 200

const identities = new Map<string, EditLeaseIdentity>()

/** The stable scope identity string (object identity churns). */
export function scopeKeyOf(scope: {
  workspaceId: string
  productSpaceId: string
  projectId: string
  assetId: string
} | null): string | null {
  return scope ? `${scope.workspaceId}:${scope.productSpaceId}:${scope.projectId}:${scope.assetId}` : null
}

/** Record the identity of a lease WE hold (an acquire/renew answered held). */
export function noteHeldLeaseIdentity(scopeKey: string, identity: EditLeaseIdentity): void {
  // Re-insertion moves the key to the END of the insertion order, so the
  // eviction below always drops the LONGEST-idle scope (the same discipline
  // as the recheck-dedup map's cap).
  identities.delete(scopeKey)
  identities.set(scopeKey, { holderUserId: identity.holderUserId, acquiredAt: identity.acquiredAt })
  if (identities.size > IDENTITIES_MAX) {
    const oldest = identities.keys().next().value
    if (oldest !== undefined) identities.delete(oldest)
  }
}

/** The lease is definitively gone (a held-by-other answer / a release). */
export function clearHeldLeaseIdentity(scopeKey: string): void {
  identities.delete(scopeKey)
}

/** Does this observed dto carry OUR OWN residual marker for the scope?
 * Matching reads are ignored by the controller — the surface stays idle, no
 * banner, and nothing lands in the 「已中断」 machinery. */
export function isOwnResidualLease(
  scopeKey: string | null,
  dto: { holderUserId: string; acquiredAt: string } | null | undefined,
): boolean {
  if (!scopeKey || !dto) return false
  const identity = identities.get(scopeKey)
  if (!identity) return false
  return dto.holderUserId === identity.holderUserId && dto.acquiredAt === identity.acquiredAt
}

/** Per-test isolation (the map outlives every single test). */
export function __resetEditLeaseIdentityForTests(): void {
  identities.clear()
}
