/**
 * POO-286 U3 / D4: main-assistant image dispatcher — one billing run per call.
 *
 * The HTTP request never leaves the app-side path: this module hands the
 * trusted billing hooks to `createElectronAppImageExecutor`, which starts an
 * `InvocationCredentialProxy` for the connection. The connection's real API
 * key, the provider correlation nonce and the `credentialFingerprint` live
 * only inside that proxy (`packages/shared/src/credentials/
 * invocation-credential-proxy.ts`); this module sees neither of them and never
 * fetches the gateway itself. Out-of-allowlist models are refused by the
 * executor's local `openModels` check before any network request or billing
 * call. Never retries and never re-batches (D10); aborts map to
 * `request_cancelled`.
 *
 * Failure codes (D10):
 * - admission rejected before any provider send → `insufficient_credit` /
 *   `in_flight_limit` / `host_auth_failed`; any other admission failure
 *   (network, timeout, 5xx) → `metering_unconfirmed`
 * - already admitted → mapped from the observed gateway outcome (402 / 409 +
 *   POLO_IN_FLIGHT_LIMIT / 401·403 / 504·local timeout / oversized or broken
 *   response / empty data) by `executeImageHttpRequest` and the executor
 */

import { AdminError } from '@polo-ai/shared/admin'
import { isAdminAuthErrorCode } from '@polo-ai/shared/admin/billing-recovery'
import type { AssistantSettlement } from '@polo-ai/shared/agent/assistant-host-tools'
import { meteringUnconfirmedHint } from '@polo-ai/shared/agent/assistant-host-tools'
import type { ManagedBillingHooks, ManagedBillingLease } from '@polo-ai/shared/credentials/managed-billing-observation'
import { isInsufficientCreditCode, isInFlightLimitCode } from '@polo-ai/shared/credentials/insufficient-credit-codes'
import type { PoloErrorCode } from '../../../../../packages/sdk/src/protocol'
import {
  AppSdkImageError,
  createElectronAppImageExecutor,
  type CoordinatorImageResult,
  type ImageGenerateDispatchInput,
  type ImageGenerateDispatchResult,
  type ImageGenerateDispatcher,
  type ImageHttpFetch,
} from '../app-sdk-image'

/** POO-286 D6: the main-assistant billing coordinator
 * (`packages/server-core/src/runtime/assistant-billing.ts`) attaches run
 * identity and settlement visibility to its leases. Declared structurally so
 * this module stays decoupled from server-core; a plain lease without these
 * members reads as settlement `unknown`. */
type AssistantBillingLeaseView = ManagedBillingLease & {
  runId?: string
  requestId?: string
  settlement?: () => AssistantSettlement
}

interface DispatchObservation {
  signal: AbortSignal
  lease: AssistantBillingLeaseView | undefined
  admissionError: unknown | undefined
}

/**
 * Maps an admission that never reached a provider send (D10). The credit and
 * in-flight predicates are the same lists the credential proxy uses for its
 * HTTP translation, so this mapping cannot drift from the wire behavior.
 */
function mapAdmissionError(error: unknown): PoloErrorCode {
  if (error instanceof AdminError) {
    if (isInsufficientCreditCode(error.errorCode)) return 'insufficient_credit'
    if (isInFlightLimitCode(error.errorCode)) return 'in_flight_limit'
    if (isAdminAuthErrorCode(error.errorCode, error.status)) return 'host_auth_failed'
  }
  return 'metering_unconfirmed'
}

function fallbackCodeByStatus(status: CoordinatorImageResult['status']): PoloErrorCode {
  if (status === 'timed_out') return 'image_timeout'
  if (status === 'cancelled') return 'request_cancelled'
  if (status === 'no_output') return 'no_output'
  return 'image_failed'
}

/**
 * Local mirror of server-core `isTemporaryAdminFailure`
 * (`packages/server-core/src/handlers/rpc/admin.ts`): the admin server did
 * not answer — TIMEOUT / NETWORK_ERROR / SERVER_ERROR codes, or a 5xx status.
 * Kept textual here so the renderer/admin surface stays untouched; if the
 * server-side predicate grows a cause, this mirror must grow with it.
 */
function isTemporaryAdminFailure(error: AdminError): boolean {
  return error.errorCode === 'TIMEOUT'
    || error.errorCode === 'NETWORK_ERROR'
    || error.errorCode === 'SERVER_ERROR'
    || (typeof error.status === 'number' && error.status >= 500)
}

/**
 * POO-286 review R3: `metering_unconfirmed` has distinct causes and the
 * appended hint must match the observed one — a temporary admin outage must
 * NOT tell the model to switch models. AdminError errors split into
 * temporary (unreachable) vs deterministic (refused); anything else stays
 * strictly neutral.
 */
function meteringUnconfirmedDetail(model: string, admissionError: unknown): string {
  if (admissionError instanceof AdminError) {
    if (isTemporaryAdminFailure(admissionError)) {
      return meteringUnconfirmedHint('admin_unreachable', { errorCode: admissionError.errorCode })
    }
    return meteringUnconfirmedHint('refused', { model, errorCode: admissionError.errorCode })
  }
  return meteringUnconfirmedHint('unclassified')
}

function mapFailureCode(outcome: CoordinatorImageResult, observation: DispatchObservation): PoloErrorCode {
  // An aborted caller wins over every other classification (D10).
  if (observation.signal.aborted) return 'request_cancelled'
  // Rejected or failed admission: no provider request can have been sent, so
  // the observed gateway outcome is only the proxy's translation of the
  // admission error — classify from the trusted error itself.
  if (!observation.lease && observation.admissionError !== undefined) {
    return mapAdmissionError(observation.admissionError)
  }
  return outcome.errorCode ?? fallbackCodeByStatus(outcome.status)
}

/**
 * Creates the dispatcher the main-assistant host tool executor (U5) hands to
 * `AppSdkImageService.generate/batch`. Exactly one admission, one provider
 * request and one settlement per call; failures throw `AppSdkImageError` so
 * `AppSdkImageService` batch fault isolation keeps working unchanged.
 */
export function createAssistantImageDispatcher(options: {
  connectionSlug: string
  billing: ManagedBillingHooks
  fetch?: ImageHttpFetch
}): ImageGenerateDispatcher {
  return async (input: ImageGenerateDispatchInput, signal: AbortSignal): Promise<ImageGenerateDispatchResult> => {
    let lease: AssistantBillingLeaseView | undefined
    let admissionError: unknown | undefined
    const executor = createElectronAppImageExecutor({
      connectionSlug: options.connectionSlug,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      beforeSend: async (facts, context) => {
        try {
          const admitted = await options.billing.beforeSend(facts, context)
          lease = admitted as AssistantBillingLeaseView
          return admitted
        } catch (error) {
          admissionError = error
          throw error
        }
      },
    })
    let outcome: CoordinatorImageResult
    try {
      outcome = await executor.execute({
        prompt: input.prompt,
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.size !== undefined ? { size: input.size } : {}),
        ...(input.n !== undefined ? { n: input.n } : {}),
        ...(input.referenceImages && input.referenceImages.length > 0 ? { referenceImages: input.referenceImages } : {}),
        signal,
      })
    } finally {
      await executor.dispose().catch(() => {})
    }
    if (outcome.status === 'completed' && outcome.images && outcome.images.length > 0) {
      return {
        requestId: outcome.requestId,
        images: outcome.images,
        // D6: settlement visibility comes from the billing lease — `pending`
        // while the receipt awaits its terminal acknowledgement, `unknown`
        // when it could not be staged.
        settlement: lease?.settlement?.() ?? 'unknown',
      }
    }
    const failureCode = mapFailureCode(outcome, { signal, lease, admissionError })
    let detail = outcome.upstreamMessage ?? outcome.status
    if (failureCode === 'metering_unconfirmed') {
      detail += meteringUnconfirmedDetail(outcome.model, admissionError)
    }
    throw new AppSdkImageError(failureCode, detail)
  }
}
