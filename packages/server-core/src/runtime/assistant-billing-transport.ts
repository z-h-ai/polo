import type { AdminAdmitAppRequestInput } from '@polo-ai/shared/admin'
import type { AdminClient } from '@polo-ai/shared/admin'
import type { AssistantBillingJournalScope } from '@polo-ai/shared/admin/billing-outbox'
import type { BillingAssistantPreparationInput } from '@polo-ai/shared/admin/billing-runtime-contract'
import { createLogger } from '@polo-ai/shared/utils'
import { createAssistantBillingCapabilityCache } from './assistant-billing-capability'
import type { AssistantBillingTransport } from './assistant-billing'

const log = createLogger('assistant-billing')

/** POO-409 W0: every trusted billing HTTP hop carries exactly one bounded
 * observability line — a monotonic-clock duration plus the machine errorCode.
 * Counts and codes only: never the access token, a request body, receipt
 * content or any path. The codes come from the error's own trusted fields, so
 * a plain failure (no structured code) logs without an errorCode. */
function observe<T>(phase: AssistantBillingTransportPhase, run: () => Promise<T>): Promise<T> {
  const startedAt = performance.now()
  return run().then(
    value => { note(phase, startedAt, undefined); return value },
    error => { note(phase, startedAt, error); throw error },
  )
}
function note(phase: AssistantBillingTransportPhase, startedAt: number, error: unknown): void {
  const source = error as { errorCode?: unknown; status?: unknown } | null
  const errorCode = typeof source?.errorCode === 'string' ? source.errorCode : undefined
  const status = typeof source?.status === 'number' ? source.status : undefined
  log.info('http', {
    phase,
    ok: error === undefined,
    durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(status !== undefined ? { status } : {}),
  })
}
type AssistantBillingTransportPhase = 'capabilities' | 'prepare' | 'start' | 'admit' | 'report' | 'settle' | 'inspect' | 'finish'

/** Session resolution remains owned by the trusted Admin session coordinator. */
export function createAssistantBillingTransport(
  session: (scope: AssistantBillingJournalScope) => Promise<{ client: AdminClient; accessToken: string }>,
): AssistantBillingTransport {
  // AdminClient owns the existing bounded HTTP deadline (15s by default).
  // Do not add a shorter caller timer: admission includes provider verification
  // and reservation, which may still be committing after a 5s disconnect.
  // POO-409 W1: interface discovery is bounded per billing identity (60s) and
  // is never an authorization grant — the probe itself carries no token.
  const readCapabilities = createAssistantBillingCapabilityCache(async scope => {
    const s = await session(scope)
    return s.client.getAssistantBillingCapabilities()
  })
  return {
    capabilities: async (scope, context) => observe('capabilities', async () => {
      context?.signal?.throwIfAborted()
      return readCapabilities(scope)
    }),
    // POO-409 review H1: a v2 route answered 404/405 — forget the cached
    // capability answer for this identity so the next attempt re-probes
    // instead of riding the stale answer for the rest of the 60s window.
    invalidateCapabilities: scope => { readCapabilities.invalidate(scope) },
    prepare: async (scope, runId, input, context) => observe('prepare', async () => {
      context?.signal?.throwIfAborted()
      const s = await session(scope)
      context?.signal?.throwIfAborted()
      // POO-488: the in-memory admission carries the widened search bounds
      // ahead of the generated admin contract copy being regenerated; the
      // server-side schema stays the authority, so the assertion only bridges
      // that regen lag and adds no client-side validation gap.
      return s.client.prepareAssistantRequest(s.accessToken, { runId, admission: input as BillingAssistantPreparationInput['admission'] }, context)
    }),
    start: async (scope, input, context) => observe('start', async () => {
      context?.signal?.throwIfAborted()
      const s = await session(scope)
      context?.signal?.throwIfAborted()
      return s.client.startAssistantRun(s.accessToken, input, context)
    }),
    admit: async (scope, runId, input, context) => observe('admit', async () => {
      context?.signal?.throwIfAborted()
      const s = await session(scope)
      context?.signal?.throwIfAborted()
      // POO-488: same regen-lag bridge as the prepare seam above.
      return s.client.admitAppRequest(s.accessToken, runId, input as AdminAdmitAppRequestInput, context)
    }),
    report: async (scope, input) => observe('report', async () => { const s = await session(scope); return s.client.recordAppUsage(s.accessToken, input) }),
    // POO-409 W7: one settlement round trip; the client banks a validated
    // settled acknowledgement when the run's closure was refused after the fact.
    settle: async (scope, runId, input) => observe('settle', async () => { const s = await session(scope); return s.client.settleAssistantRequest(s.accessToken, input) }),
    inspect: async (scope, runId, requestId) => observe('inspect', async () => { const s = await session(scope); return s.client.getAppRequest(s.accessToken, runId, requestId) }),
    finish: async (scope, runId, input) => observe('finish', async () => { const s = await session(scope); return s.client.finishAppRun(s.accessToken, runId, input) }),
  }
}
