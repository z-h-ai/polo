import { describe, expect, it } from 'bun:test'
import {
  classifyAdminAuthorizationFailure,
  markAppCatalogAccessDenied,
} from '../authorization-failure.ts'
import { DeniedAppCatalogSnapshotSchema } from '../schemas.ts'

describe('Admin authorization failure classification', () => {
  it('gives HTTP 401 priority over every Catalog body code', () => {
    for (const errorCode of [
      'FORBIDDEN',
      'MEMBERSHIP_REMOVED',
      'unknown_body_error',
    ]) {
      expect(classifyAdminAuthorizationFailure(
        { errorCode, status: 401 },
        { catalogScoped: true },
      )).toBe('session')
    }
  })

  it('separates Catalog scope loss from account session loss', () => {
    for (const errorCode of [
      'FORBIDDEN',
      'MEMBERSHIP_REMOVED',
      'MEMBERSHIP_SUSPENDED',
      'ORGANIZATION_UNAVAILABLE',
      'NOT_FOUND',
    ]) {
      expect(classifyAdminAuthorizationFailure(
        { errorCode, status: errorCode === 'FORBIDDEN' ? 403 : undefined },
        { catalogScoped: true },
      )).toBe('catalog_scope')
    }
    expect(classifyAdminAuthorizationFailure(
      { errorCode: 'ACCOUNT_DISABLED', status: 403 },
      { catalogScoped: true },
    )).toBe('session')
  })

  it('keeps Catalog-scoped denial classification unchanged', () => {
    for (const value of [
      { errorCode: 'FORBIDDEN', status: 403 },
      { errorCode: 'MEMBERSHIP_REMOVED' },
    ]) {
      expect(classifyAdminAuthorizationFailure(
        value,
        { catalogScoped: true },
      )).toBe('catalog_scope')
    }
    // A bare 401 stays authoritative even inside the Catalog scope.
    expect(classifyAdminAuthorizationFailure(
      { errorCode: 'unknown_body_error', status: 401 },
      { catalogScoped: true },
    )).toBe('session')
  })

  // POO-314: outside the Catalog scope, business-level denials no longer end
  // the login session — only a definite account/session verdict does. The
  // desktop keeps its stored credentials and rides offline mode with retry.
  it('keeps the session on non-Catalog business 403/404 and org-level denials', () => {
    for (const value of [
      { errorCode: 'FORBIDDEN', status: 403 },
      { errorCode: 'FORBIDDEN' },
      { errorCode: 'MEMBERSHIP_REMOVED' },
      { errorCode: 'MEMBERSHIP_SUSPENDED' },
      { errorCode: 'ORGANIZATION_UNAVAILABLE' },
      { errorCode: 'NOT_FOUND', status: 404 },
      { status: 403 },
      { errorCode: 'RATE_LIMITED', status: 429 },
    ]) {
      expect(classifyAdminAuthorizationFailure(
        value,
        { catalogScoped: false },
      )).toBe('none')
    }
  })

  it('always classifies a bare 401 and the definite session codes as session', () => {
    for (const value of [
      { status: 401 },
      { errorCode: 'unknown_body_error', status: 401 },
      { errorCode: 'ACCOUNT_DISABLED' },
      { errorCode: 'TOKEN_REVOKED' },
      { errorCode: 'UNAUTHORIZED' },
      { errorCode: 'INVALID_TOKEN' },
      { errorCode: 'TOKEN_EXPIRED' },
    ]) {
      expect(classifyAdminAuthorizationFailure(
        value,
        { catalogScoped: false },
      )).toBe('session')
    }
  })

  it('treats FORBIDDEN and HTTP 403 as session only at the refresh boundary', () => {
    for (const value of [
      { errorCode: 'FORBIDDEN', status: 403 },
      { errorCode: 'FORBIDDEN' },
      { status: 403 },
    ]) {
      expect(classifyAdminAuthorizationFailure(
        value,
        { catalogScoped: false, refreshBoundary: true },
      )).toBe('session')
    }
    // Org-level membership denials stay non-definite even at the refresh
    // boundary: they are business states, not "this token is dead".
    for (const value of [
      { errorCode: 'MEMBERSHIP_REMOVED' },
      { errorCode: 'MEMBERSHIP_SUSPENDED' },
      { errorCode: 'ORGANIZATION_UNAVAILABLE' },
      { errorCode: 'NOT_FOUND', status: 404 },
    ]) {
      expect(classifyAdminAuthorizationFailure(
        value,
        { catalogScoped: false, refreshBoundary: true },
      )).toBe('none')
    }
  })

  it('treats a bare 403 whose code came from the status fallback as indefinite at the refresh boundary', () => {
    // POO-314 review F7: a 403 whose body carried no recognizable machine code
    // (HTML/WAF interstitial) says nothing definite about the account — the
    // client marks such errors `codeFromStatus` and the boundary keeps the
    // credentials. A body code forbidden stays definite.
    for (const value of [
      { errorCode: 'FORBIDDEN', status: 403, codeFromStatus: true },
      { status: 403, codeFromStatus: true },
    ]) {
      expect(classifyAdminAuthorizationFailure(
        value,
        { catalogScoped: false, refreshBoundary: true },
      )).toBe('none')
      // Outside the boundary the rule is unchanged either way.
      expect(classifyAdminAuthorizationFailure(
        value,
        { catalogScoped: false },
      )).toBe('none')
    }
    expect(classifyAdminAuthorizationFailure(
      { errorCode: 'FORBIDDEN', status: 403, codeFromStatus: false },
      { catalogScoped: false, refreshBoundary: true },
    )).toBe('session')
    // A bare 401 stays definite regardless of the marker.
    expect(classifyAdminAuthorizationFailure(
      { status: 401, codeFromStatus: true },
      { catalogScoped: false, refreshBoundary: true },
    )).toBe('session')
  })

  it('creates a sanitized denied Catalog snapshot without mutating the input', () => {
    const catalog = {
      accountId: 'account-a',
      organizationId: 'organization-a',
      appConfigVersion: 'v1',
      authorizationStatus: 'authorized' as const,
      syncedAt: 1,
      apps: [{
        id: 'visible-app',
        organizationId: 'organization-a',
        name: 'Visible',
        description: '',
        deliveryMode: 'remote_url' as const,
        remoteUrl: 'https://example.com',
        sortOrder: 0,
        availability: 'available' as const,
      }],
      withdrawnApps: [{
        id: 'retained-app',
        organizationId: 'organization-a',
        name: 'Retained',
        description: '',
        deliveryMode: 'local_bundle' as const,
        currentRelease: {
          version: '1.0.0',
          runtime: 'static' as const,
          downloadUrl: 'https://private.example.com/bundle.zip',
          checksum: 'a'.repeat(64),
          sizeBytes: 42,
        },
        permissions: ['filesystem'],
        sortOrder: 1,
        availability: 'withdrawn' as const,
      }],
      trustedReleases: {
        'retained-app': {
          version: '1.0.0',
          runtime: 'static' as const,
          downloadUrl: 'https://private.example.com/bundle.zip',
          checksum: 'a'.repeat(64),
          sizeBytes: 42,
        },
      },
    }

    const denied = markAppCatalogAccessDenied(catalog)
    expect(denied).toMatchObject({
      authorizationStatus: 'denied',
      apps: [{ availability: 'unavailable' }],
      withdrawnApps: [{ availability: 'unavailable' }],
    })
    expect(DeniedAppCatalogSnapshotSchema.safeParse(denied).success).toBe(true)
    expect(denied).not.toHaveProperty('trustedReleases')
    expect(denied).not.toHaveProperty('warnings')
    expect(denied.apps[0]).not.toHaveProperty('remoteUrl')
    expect(denied.withdrawnApps?.[0]).not.toHaveProperty('currentRelease')
    expect(denied.withdrawnApps?.[0]).not.toHaveProperty('permissions')
    expect(catalog).toMatchObject({
      authorizationStatus: 'authorized',
      apps: [{
        availability: 'available',
        remoteUrl: 'https://example.com',
      }],
      withdrawnApps: [{
        availability: 'withdrawn',
        currentRelease: {
          downloadUrl: 'https://private.example.com/bundle.zip',
        },
      }],
      trustedReleases: {
        'retained-app': {
          checksum: 'a'.repeat(64),
        },
      },
    })
  })
})
