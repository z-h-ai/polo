/**
 * The member-circle admission error and the Main admission guard —
 * deliberately their own module (POO-420 review item 5).
 *
 * `MemberCircleAdmissionError` is constructed in `packages/server-core`'s
 * admin RPC handlers and the Electron main process (`local-apps`); its
 * `error.message` is relayed verbatim as the RPC error message. Those hosts'
 * headless server subprocess NEVER initializes i18next (`setupI18n` is a
 * window/app shell concern), so the copy goes through
 * `translateRegistryMessage` — the SYNCHRONOUS static table — and is a real
 * sentence in every process, initialized or not (uninitialized reads resolve
 * to English).
 *
 * Renderer MAIN windows must NOT import this module: the static message
 * table would re-enter the first-screen closure (rule 15/16's gate fails on
 * any `i18n/locales/` source there). The renderer-facing module
 * `./member-circle-admission.ts` keeps only the two pure predicates and does
 * not import this file; `MemberCircleView` and every other renderer consumer
 * read those predicates from it directly.
 */

import type { AdminClient } from './client.ts'
import type { MemberMembership } from './member-circles.ts'
import { hasPaidSourceBinding, isCurrentMembershipAuthorityEntitled, isCurrentMembershipAuthorityExpired } from './member-circle-admission.ts'
import { i18n } from '../i18n/instance'
import { translateRegistryMessage } from '../i18n/translate-static'

type CurrentMembership = Pick<MemberMembership,
  'membershipId' | 'status' | 'billingKind' | 'currentPeriodEnd' | 'currentEntitlement'>

/** The registry key this error's copy resolves through, in every language. */
export const MEMBER_CIRCLE_ADMISSION_MESSAGE_KEY = 'homeApps.errors.circleEntitlementRequired'

export class MemberCircleAdmissionError extends Error {
  readonly code = 'CIRCLE_ENTITLEMENT_REQUIRED'
  readonly errorCode = this.code
  readonly details: { reason: 'unknown' | 'not_entitled' | 'expired'; recovery: 'refresh_membership' }
  constructor(reason: 'unknown' | 'not_entitled' | 'expired') {
    // The resolved language when i18next is initialized, English otherwise —
    // NEVER dependent on initialization (the headless server subprocess and
    // the early main-process paths never run setupI18n).
    super(translateRegistryMessage(i18n.resolvedLanguage ?? i18n.language, MEMBER_CIRCLE_ADMISSION_MESSAGE_KEY))
    this.name = 'MemberCircleAdmissionError'
    this.details = { reason, recovery: 'refresh_membership' }
  }
}

/**
 * Read through Main's authenticated Admin client, independently of member RPC
 * UI scope. Only sources of this exact fresh Catalog entry participate. A paid
 * source needs explicit entitled authority; there is no migration exception.
 * The returned pure guard rechecks local deadlines after subsequent awaits.
 */
export async function requireMemberCircleAppAdmission(
  client: Pick<AdminClient, 'listMemberCircleMemberships'>,
  accessToken: string,
  entry: AppSourceEntry | undefined,
): Promise<() => void> {
  if (entry?.kind !== 'app') return () => {}
  const circleIds = new Set(entry.sources?.filter(source => source.kind === 'creator_circle').map(source => source.circleId))
  if (!circleIds.size) return () => {}
  const { memberships } = await client.listMemberCircleMemberships(accessToken)
  const candidates = memberships.filter(membership => circleIds.has(membership.circle.circleId))
  const assertCurrent = () => {
    const now = Date.now()
    if (candidates.some(membership => membership.status === 'active' && (
      // Free membership remains governed by its active state; when v1 is
      // supplied its denial/deadline still wins. Paid never falls back.
      membership.billingKind === 'free' && membership.currentEntitlement === undefined
        || isCurrentMembershipAuthorityEntitled(membership, now)
    ))) return
    const unknown = candidates.length === 0 || candidates.some(membership =>
      !membership.currentEntitlement || membership.currentEntitlement.state === 'unknown' || !hasPaidSourceBinding(membership))
    const expired = candidates.some(membership => membership.currentEntitlement?.state === 'entitled' && isCurrentMembershipAuthorityExpired(membership, now))
    throw new MemberCircleAdmissionError(unknown ? 'unknown' : expired ? 'expired' : 'not_entitled')
  }
  assertCurrent()
  return assertCurrent
}

type AppSourceEntry = {
  kind: string
  sources?: ReadonlyArray<{ kind: string; circleId?: string }>
}
