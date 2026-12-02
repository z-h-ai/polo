import { AdminError } from '@polo-ai/shared/admin'
import type { CoordinatorAdminAdapter } from './runtime-coordinator'

/**
 * HTTP 401-class AdminError codes that indicate the stored access token is
 * expired, revoked, or otherwise rejected by polo-admin.
 */
export const ADMIN_AUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  'TOKEN_REVOKED',
  'TOKEN_EXPIRED',
  'UNAUTHORIZED',
  'INVALID_TOKEN',
])

export function isAdminAuthError(error: unknown): error is AdminError {
  return error instanceof AdminError
    && (error.status === undefined || error.status === 401)
    && ADMIN_AUTH_ERROR_CODES.has(error.errorCode)
}

export interface RefreshedAdminSession {
  accountId: string
  adminOrigin: string
}

export type AdminSessionRefresher = (
  accountId: string,
  adminOrigin: string,
) => Promise<RefreshedAdminSession | null>

export interface AdminCallSessionOptions {
  signal?: AbortSignal
  accountId?: string
  adminOrigin?: string
}

async function awaitWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T | null> {
  if (!signal) return promise
  if (signal.aborted) return null
  return new Promise<T | null>((resolve, reject) => {
    const onAbort = () => resolve(null)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Creates a bounded, single-flight 401 refresh-and-retry guard for App runtime
 * Admin calls (POO-248):
 * - Fresh token / non-401 failure: transparent pass-through (zero extra calls).
 * - First 401 (`TOKEN_REVOKED`, `TOKEN_EXPIRED`, `UNAUTHORIZED`, `INVALID_TOKEN`):
 *   runs `refreshAdminSession(accountId, adminOrigin)` single-flight per
 *   `(accountId, adminOrigin)`, verifies the refreshed session still belongs to
 *   the exact same `accountId` and `adminOrigin`, then retries `operation` once.
 * - If refresh is unavailable, fails, returns a mismatched account/origin, or
 *   the caller's signal aborted: rethrows the original 401 `AdminError` without
 *   retrying (never loops; never downgrades a 401 into a generic error).
 */
export function createSessionRefreshGuard(
  refreshAdminSession?: AdminSessionRefresher,
): <T>(
  options: AdminCallSessionOptions | undefined,
  operation: () => Promise<T>,
) => Promise<T> {
  const inFlight = new Map<string, Promise<RefreshedAdminSession | null>>()

  const refreshOnce = (
    accountId: string,
    adminOrigin: string,
  ): Promise<RefreshedAdminSession | null> => {
    if (!refreshAdminSession) return Promise.resolve(null)
    const key = JSON.stringify([accountId, adminOrigin])
    const existing = inFlight.get(key)
    if (existing) return existing
    const pending = Promise.resolve()
      .then(() => refreshAdminSession(accountId, adminOrigin))
      .catch(() => null)
      .finally(() => {
        if (inFlight.get(key) === pending) {
          inFlight.delete(key)
        }
      })
    inFlight.set(key, pending)
    return pending
  }

  return async function withFreshSession<T>(
    options: AdminCallSessionOptions | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      if (!isAdminAuthError(error)) throw error
      const accountId = options?.accountId
      const adminOrigin = options?.adminOrigin
      if (!accountId || !adminOrigin || !refreshAdminSession || options?.signal?.aborted) {
        throw error
      }
      const refreshed = await awaitWithSignal(
        refreshOnce(accountId, adminOrigin),
        options?.signal,
      )
      if (
        !refreshed
        || refreshed.accountId !== accountId
        || refreshed.adminOrigin !== adminOrigin
        || options?.signal?.aborted
      ) {
        throw error
      }
      return await operation()
    }
  }
}

/**
 * Wraps every method on a `CoordinatorAdminAdapter` with bounded single-flight
 * 401 refresh-and-retry, preserving optional method presence (`admitAppRequest`,
 * `getAppRequest`).
 */
export function wrapAdminAdapterWithSessionRefresh(
  admin: CoordinatorAdminAdapter,
  refreshAdminSession?: AdminSessionRefresher,
): CoordinatorAdminAdapter {
  const withFreshSession = createSessionRefreshGuard(refreshAdminSession)
  return {
    ...(admin.admitAppRequest
      ? {
          admitAppRequest: (runId, input, options) =>
            withFreshSession(options, () => admin.admitAppRequest!(runId, input, options)),
        }
      : {}),
    ...(admin.getAppRequest
      ? {
          getAppRequest: (runId, requestId, options) =>
            withFreshSession(options, () => admin.getAppRequest!(runId, requestId, options)),
        }
      : {}),
    startAppRun: (input, options) =>
      withFreshSession(options, () => admin.startAppRun(input, options)),
    recordAppUsage: (input, options) =>
      withFreshSession(options, () => admin.recordAppUsage(input, options)),
    finishAppRun: (runId, input, options) =>
      withFreshSession(options, () => admin.finishAppRun(runId, input, options)),
  }
}
