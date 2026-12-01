/**
 * POO-229: trusted source of single-use AirDrop single sign-on tickets for the
 * App SDK publish binding. The issuer is installed by the Admin session owner
 * (`registerAdminHandlers`), which alone holds the session coordinator; it is
 * never supplied by a renderer or an App page, and it is bound to one Polo
 * `accountId` that must still be the current trusted session when asked.
 */
export type PublishTicketOutcome =
  | { ok: true; ticket: string }
  /** No current trusted Polo session for that account (signed out, switched, ended). */
  | { ok: false; reason: 'session_unavailable' }
  /** polo-admin refused or could not be reached; `errorCode` is content-free. */
  | { ok: false; reason: 'failed'; errorCode: string }

export interface PublishTicketIssuer {
  issue(accountId: string): Promise<PublishTicketOutcome>
}

let issuer: PublishTicketIssuer | null = null

export function setPublishTicketIssuer(next: PublishTicketIssuer | null): void { issuer = next }

export async function issuePublishTicket(accountId: string): Promise<PublishTicketOutcome> {
  const current = issuer
  if (!current) return { ok: false, reason: 'session_unavailable' }
  try {
    return await current.issue(accountId)
  } catch {
    // The owner maps its own typed failures; anything unexpected is a failed issue,
    // never a ticket, and the error text (which may carry request details) is dropped.
    return { ok: false, reason: 'failed', errorCode: 'LOCAL_ERROR' }
  }
}
