/**
 * POO-670 C3 — the external-access literal i18n key maps, as a LEAF module.
 *
 * Both consumers import from here: the AppShell-mounted overlay host (which
 * must stay out of any lazy page's graph — importing from the settings page
 * would drag the lazy「外部访问」page back into the first-screen closure) and
 * the page itself.
 *
 * lint:i18n:coverage cannot see t(variable) callsites, so these closed-switch
 * maps are exported and walked per-language by the i18n-keys test (the
 * sub-agents page's posture). The capability.<id>.title/summary keys the
 * confirm overlay resolves dynamically are C0's family, pinned by C0's own
 * CI — deliberately not re-walked here.
 */

import type { AuditLine, PairRecord } from '@polo-ai/shared/protocol'

/** PairRecord.status → badge copy. Closed five-value list. */
export function pairStatusKey(status: PairRecord['status']): string {
  switch (status) {
    case 'pending': return 'externalAccess.pair.status.pending'
    case 'approved': return 'externalAccess.pair.status.approved'
    case 'denied': return 'externalAccess.pair.status.denied'
    case 'revoked': return 'externalAccess.pair.status.revoked'
    case 'expired': return 'externalAccess.pair.status.expired'
  }
}

/** AuditLine.outcome → row copy. Closed seven-value list. */
export function auditOutcomeKey(outcome: AuditLine['outcome']): string {
  switch (outcome) {
    case 'allowed': return 'externalAccess.audit.outcome.allowed'
    case 'denied': return 'externalAccess.audit.outcome.denied'
    case 'confirm_approved': return 'externalAccess.audit.outcome.confirm_approved'
    case 'confirm_denied': return 'externalAccess.audit.outcome.confirm_denied'
    case 'confirm_timeout': return 'externalAccess.audit.outcome.confirm_timeout'
    case 'confirm_unavailable': return 'externalAccess.audit.outcome.confirm_unavailable'
    case 'failed': return 'externalAccess.audit.outcome.failed'
  }
}

/** CapabilitySource → one-line source copy (overlay + audit table share it). */
export function sourceLabelKey(source: AuditLine['source']): string {
  switch (source) {
    case 'cli-direct': return 'externalAccess.source.cli-direct'
    case 'cli-turn': return 'externalAccess.source.cli-turn'
    case 'chat': return 'externalAccess.source.chat'
  }
}
