import { DeniedAppCatalogSnapshotSchema } from './schemas.ts'
import type {
  AppCatalogCacheEntry,
  CatalogApp,
  DeniedAppCatalogSnapshot,
  DeniedCatalogApp,
} from './types.ts'

export interface AdminAuthorizationErrorLike {
  code?: string
  errorCode?: string
  status?: number
  /**
   * POO-314 review F7: the wire answer's code was derived from the HTTP
   * status alone (no recognizable machine code in the body). A boundary
   * must not read such an answer as a definite verdict.
   */
  codeFromStatus?: boolean
}

export type AdminAuthorizationFailureKind =
  | 'session'
  | 'catalog_scope'
  | 'none'

const SESSION_ENDING_CODES = new Set([
  'ACCOUNT_DISABLED',
  'TOKEN_REVOKED',
  'UNAUTHORIZED',
  'INVALID_TOKEN',
  'TOKEN_EXPIRED',
])

const CATALOG_SCOPE_CODES = new Set([
  'FORBIDDEN',
  'MEMBERSHIP_REMOVED',
  'MEMBERSHIP_SUSPENDED',
  'ORGANIZATION_UNAVAILABLE',
  'NOT_FOUND',
])

export function getAdminAuthorizationErrorCode(
  value: AdminAuthorizationErrorLike,
): string | undefined {
  return value.code || value.errorCode
}

export interface AdminAuthorizationFailureOptions {
  catalogScoped: boolean
  /**
   * POO-314: mark the caller as the token refresh/validate boundary. There a
   * "this account may not use the desktop" answer (FORBIDDEN, HTTP 403) is a
   * DEFINITE decision the caller cannot ride out offline, so it ends the
   * session. Everywhere else (business RPCs) a business-level 403/FORBIDDEN
   * keeps the login session and stays retryable/offline.
   */
  refreshBoundary?: boolean
}

export function classifyAdminAuthorizationFailure(
  value: AdminAuthorizationErrorLike,
  options: AdminAuthorizationFailureOptions,
): AdminAuthorizationFailureKind {
  // HTTP authentication status is authoritative even when an untrusted or
  // partial response body contains a conflicting organization-level code.
  if (value.status === 401) return 'session'

  const code = getAdminAuthorizationErrorCode(value)
  if (code && SESSION_ENDING_CODES.has(code)) return 'session'

  if (options.catalogScoped) {
    if ((code && CATALOG_SCOPE_CODES.has(code)) || value.status === 403) {
      return 'catalog_scope'
    }
    return 'none'
  }

  // POO-314 narrowing: outside the Catalog scope, org/membership denials and
  // business-level 403/404 no longer end the login session. Only the refresh
  // boundary treats the account-level "may not use the desktop" verdict
  // (FORBIDDEN, HTTP 403) as definite; everything else keeps the stored
  // credentials and rides offline mode with retry.
  //
  // POO-314 review F7: boundary-definite FORBIDDEN requires the server's own
  // machine code. A bare HTTP 403 whose body carried no recognizable code
  // (HTML/WAF interstitial, captive portal) says nothing definite about the
  // account — it keeps the credentials and rides offline like any other
  // undiagnosed answer. A JSON body with code forbidden still ends the
  // session.
  if (
    options.refreshBoundary
    && !value.codeFromStatus
    && (code === 'FORBIDDEN' || value.status === 403)
  ) {
    return 'session'
  }
  return 'none'
}

export function markAppCatalogAccessDenied(
  catalog: AppCatalogCacheEntry,
): DeniedAppCatalogSnapshot {
  const projectApp = (app: CatalogApp): DeniedCatalogApp => ({
    id: app.id,
    organizationId: app.organizationId,
    // Non-secret stable UI identity retained so the frozen restricted view
    // can key/address live vs withdrawn rows. Every delivery capability
    // (remoteUrl, currentRelease, permissions, checksums, launch data)
    // remains stripped.
    ...(app.catalogEntryId ? { catalogEntryId: app.catalogEntryId } : {}),
    ...(app.artifactInstanceId ? { artifactInstanceId: app.artifactInstanceId } : {}),
    ...(app.sourceNames ? { sourceNames: app.sourceNames } : {}),
    name: app.name,
    description: app.description,
    ...(app.iconUrl ? { iconUrl: app.iconUrl } : {}),
    ...(app.creatorName ? { creatorName: app.creatorName } : {}),
    deliveryMode: app.deliveryMode,
    sortOrder: app.sortOrder,
    availability: 'unavailable' as const,
  })
  return DeniedAppCatalogSnapshotSchema.parse({
    accountId: catalog.accountId,
    organizationId: catalog.organizationId,
    appConfigVersion: catalog.appConfigVersion,
    authorizationStatus: 'denied',
    syncedAt: catalog.syncedAt,
    apps: catalog.apps.map(projectApp),
    ...(catalog.withdrawnApps
      ? { withdrawnApps: catalog.withdrawnApps.map(projectApp) }
      : {}),
  })
}
