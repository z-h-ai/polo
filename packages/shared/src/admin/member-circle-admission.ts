import type { MemberMembership } from './member-circles.ts'

type CurrentMembership = Pick<MemberMembership,
  'membershipId' | 'status' | 'billingKind' | 'currentPeriodEnd' | 'currentEntitlement'>

/** Local deadlines only restrict authority, including after an awaited operation. */
export function isCurrentMembershipAuthorityExpired(membership: Pick<CurrentMembership, 'billingKind' | 'currentPeriodEnd' | 'currentEntitlement'>, now = Date.now()): boolean {
  const authority = membership.currentEntitlement
  return (membership.billingKind === 'paid' && Date.parse(membership.currentPeriodEnd ?? '') <= now)
    || (authority?.state === 'entitled' && authority.validUntil !== null && Date.parse(authority.validUntil) <= now)
}

/** Bound v1 authority only. Recent payment history never grants execution. */
export function isCurrentMembershipAuthorityEntitled(membership: CurrentMembership, now = Date.now()): boolean {
  const authority = membership.currentEntitlement
  if (!hasPaidSourceBinding(membership) || membership.status !== 'active' || !authority || authority.version !== 1
    || authority.state !== 'entitled' || authority.membershipId !== membership.membershipId
    || authority.source?.billingKind !== membership.billingKind
    || !Number.isFinite(Date.parse(authority.computedAt))) return false
  const periodMatches = authority.currentPeriodEnd === null
    ? membership.currentPeriodEnd === null
    : membership.currentPeriodEnd !== null
      && Date.parse(authority.currentPeriodEnd) === Date.parse(membership.currentPeriodEnd)
  if (!periodMatches) return false
  if (authority.validUntil !== null) {
    const until = Date.parse(authority.validUntil)
    if (!Number.isFinite(until)) return false
  }
  if (membership.billingKind === 'paid') {
    const periodEnd = Date.parse(membership.currentPeriodEnd ?? '')
    if (!Number.isFinite(periodEnd)) return false
  }
  return !isCurrentMembershipAuthorityExpired(membership, now)
}

/**
 * A paid membership must bind its entitlement to an explicit order and
 * authority evidence. Exported for the admission guard
 * (`./member-circle-admission-guard.ts`), which is the only other consumer;
 * this module stays free of the guard's copy/static-table imports so the
 * renderer main window's graph keeps only these pure predicates (POO-420
 * review item 5).
 */
export function hasPaidSourceBinding(membership: CurrentMembership): boolean {
  return membership.billingKind !== 'paid' || (
    typeof membership.currentEntitlement?.source.orderId === 'string'
    && membership.currentEntitlement.source.orderId.trim().length > 0
    && typeof membership.currentEntitlement.source.authorityEvidenceId === 'string'
    && membership.currentEntitlement.source.authorityEvidenceId.trim().length > 0
  )
}
