/**
 * Feedback submission that never throws (POO-226 · OBS-FB-03/04).
 *
 * One function for the main process: it posts the package through
 * `AdminClient` — same identity headers, trace id, timeout and diagnostic
 * observer as every other admin request — and converts every failure into a
 * `SupportReportOutcome` the renderer can turn into copy. Nothing here
 * touches the credential store.
 *
 * Anonymous submissions are first-class on the server (POL-294): when the
 * stored token is refused (401/403 — expired, revoked, or not a business
 * account) the same package is sent once more without it. The feedback still
 * gets a number; only the account link is lost.
 */
import { AdminClient } from '../admin/client.ts';
import { AdminError, SUPPORT_REPORT_ERROR_CODES } from '../admin/types.ts';
import {
  LOCAL_SUPPORT_REPORT_ERROR_CODES,
  type SupportReportFailureCode,
  type SupportReportFailureReason,
  type SupportReportOutcome,
  type SupportReportPayload,
  type SupportReportReceipt,
} from './report-contract.ts';

/** Twice the admin default: the package carries up to 256 KB of attachments. */
export const SUPPORT_REPORT_TIMEOUT_MS = 30_000;

export interface SubmitSupportReportOptions {
  requestTimeoutMs?: number;
}

type AttemptResult =
  | { ok: true; receipt: SupportReportReceipt; anonymous: boolean }
  | { ok: false; error: AdminError; anonymous: boolean };

function isAuthRefusal(error: AdminError): boolean {
  return error.status === 401 || error.status === 403;
}

async function attempt(
  client: AdminClient,
  payload: SupportReportPayload,
  accessToken: string | null,
): Promise<AttemptResult> {
  const anonymous = accessToken === null;
  try {
    const receipt = await client.submitSupportReport(payload, anonymous ? undefined : accessToken);
    return { ok: true, receipt, anonymous };
  } catch (error) {
    if (error instanceof AdminError) return { ok: false, error, anonymous };
    throw error;
  }
}

function outcomeFromReceipt(receipt: SupportReportReceipt, anonymous: boolean): SupportReportOutcome {
  return { ok: true, reportNumber: receipt.reportNumber, receivedAt: receipt.receivedAt, anonymous };
}

/** Map one refused request onto the reason the copy branches on. */
export function classifySupportReportFailure(
  errorCode: SupportReportFailureCode,
  status?: number,
): SupportReportFailureReason {
  if (errorCode === LOCAL_SUPPORT_REPORT_ERROR_CODES.notConfigured) return 'not_configured';
  if (errorCode === LOCAL_SUPPORT_REPORT_ERROR_CODES.invalidPayload) return 'invalid';
  if (errorCode === SUPPORT_REPORT_ERROR_CODES.rateLimited || status === 429) return 'rate_limited';
  if (errorCode === SUPPORT_REPORT_ERROR_CODES.payloadTooLarge || status === 413) return 'too_large';
  if (
    errorCode === 'TIMEOUT'
    || errorCode === 'NETWORK_ERROR'
    || errorCode === 'SERVER_ERROR'
    || errorCode === SUPPORT_REPORT_ERROR_CODES.unavailable
    || errorCode === SUPPORT_REPORT_ERROR_CODES.configurationError
    || errorCode === LOCAL_SUPPORT_REPORT_ERROR_CODES.localFailure
    || (typeof status === 'number' && status >= 500)
  ) {
    return 'unreachable';
  }
  return 'rejected';
}

function outcomeFromError(error: AdminError, anonymous: boolean): SupportReportOutcome {
  const retryAfterSeconds = error.details?.retryAfter;
  const rateLimitWindow = error.details?.window;
  const requestId = error.details?.requestId;
  return {
    ok: false,
    reason: classifySupportReportFailure(error.errorCode, error.status),
    errorCode: error.errorCode,
    anonymous,
    ...(typeof error.status === 'number' ? { status: error.status } : {}),
    ...(typeof retryAfterSeconds === 'number' ? { retryAfterSeconds } : {}),
    ...(rateLimitWindow ? { rateLimitWindow } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

/**
 * Submit one feedback package. Resolves — never rejects — with the receipt
 * or a classified failure. `accessToken` is optional: without it the report
 * is anonymous (OBS-FB-03); with it the server links the report to the
 * account and a refusal falls back to anonymous once.
 */
export async function submitSupportReport(
  adminUrl: string | null | undefined,
  payload: SupportReportPayload,
  accessToken?: string | null,
  options: SubmitSupportReportOptions = {},
): Promise<SupportReportOutcome> {
  const normalizedUrl = typeof adminUrl === 'string' ? adminUrl.trim().replace(/\/+$/, '') : '';
  if (!normalizedUrl) {
    return {
      ok: false,
      reason: 'not_configured',
      errorCode: LOCAL_SUPPORT_REPORT_ERROR_CODES.notConfigured,
      anonymous: true,
    };
  }
  const token = typeof accessToken === 'string' && accessToken.length > 0 ? accessToken : null;
  let client: AdminClient;
  try {
    client = new AdminClient(normalizedUrl, {
      requestTimeoutMs: options.requestTimeoutMs ?? SUPPORT_REPORT_TIMEOUT_MS,
    });
  } catch {
    return {
      ok: false,
      reason: 'unreachable',
      errorCode: LOCAL_SUPPORT_REPORT_ERROR_CODES.localFailure,
      anonymous: token === null,
    };
  }

  try {
    const first = await attempt(client, payload, token);
    if (first.ok) return outcomeFromReceipt(first.receipt, first.anonymous);
    if (token !== null && isAuthRefusal(first.error)) {
      const anonymousRetry = await attempt(client, payload, null);
      return anonymousRetry.ok
        ? outcomeFromReceipt(anonymousRetry.receipt, true)
        : outcomeFromError(anonymousRetry.error, true);
    }
    return outcomeFromError(first.error, first.anonymous);
  } catch (error) {
    return {
      ok: false,
      reason: 'unreachable',
      errorCode: error instanceof AdminError ? error.errorCode : LOCAL_SUPPORT_REPORT_ERROR_CODES.localFailure,
      anonymous: token === null,
    };
  }
}
