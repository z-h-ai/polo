import { requireMemberCircleAppAdmission, MemberCircleAdmissionError } from '@polo-ai/shared/admin/member-circle-admission-guard'
import { getAppSdkBridge } from '../app-sdk-service'
import {
  AdminClient,
  getAppCatalogAccessMode,
  getAppCatalogApps,
  getCachedAppCatalog,
  isAppCatalogAccessDeniedForAccount,
  type AppReleaseSummary,
  type CatalogApp,
} from '@polo-ai/shared/admin'
import { getAdminUrl, getWorkspaceByNameOrId } from '@polo-ai/shared/config'
import {
  compareCatalogSemVer,
  normalizeCatalogSemVer,
} from '@polo-ai/shared/admin/semver'
import { getCredentialManager } from '@polo-ai/shared/credentials'
import {
  normalizeLocalAppPermissions,
  isProductSpaceRuntimeRequest,
  projectLocalAppStatusForCatalogAccess,
  RPC_CHANNELS,
} from '@polo-ai/shared/protocol'
import type {
  CatalogLocalAppScope,
  LocalAppAvailableRelease,
  LocalAppBatchStatusRequest,
  LocalAppCatalogInstallRequest,
  LocalAppLifecycleRequest,
  LocalAppLogsOptions,
  LocalAppRuntimeStatus,
  LocalAppUninstallOptions,
  ProductSpaceAppIdentity,
  ProductSpaceAppInstallState,
  ProductSpaceBundleInstallRequest,
  ProductSpaceAppRuntimeStartResult,
} from '@polo-ai/shared/protocol'
import type { ProductSpaceAppRuntimeIdentity } from '@polo-ai/shared/product-spaces'
import type { RpcServer } from '@polo-ai/server-core/transport'
import {
  getScopedLocalAppRuntimeRegistry,
  getLocalAppRuntimeCoordinator,
  LocalAppRuntimeError,
  MAX_CATALOG_STATUS_SCOPES,
  validateCatalogLocalAppScope,
} from '../local-app-runtime'
import {
  getRuntimeActiveProductSpace,
  getRuntimeActiveProductSpaceKind,
  getRuntimeFenceGeneration,
  isSwitchInProgress,
  isRuntimeFenceBoundToAccount,
  isRuntimeOfflineReadOnly,
  isRuntimeProductSpaceRestricted,
  listRegisteredProductSpaceExecutions,
  registerProductSpaceExecution,
  runUnderSwitchMutex,
  unregisterProductSpaceExecution,
  type RegisteredProductSpaceExecution,
} from '@polo-ai/server-core/runtime/product-space-executions'
import {
  PRODUCT_SPACE_CONTRACT_VERSION,
  AccountIdSchema,
  ArtifactInstanceIdSchema,
  ArtifactVersionIdSchema,
  CatalogEntryIdSchema,
  ProductSpaceIdSchema,
  ProductSpaceExecutionScopeSchema,
  createProductSpaceAppRuntimeIdentityKey,
  type TrustedProductSpaceCatalogEntry,
} from '@polo-ai/shared/product-spaces'
import { getAppRuntimeCenter } from '@polo-ai/server-core/runtime'
import {
  getProductSpaceCatalogAuthorityRecord,
  loadProductSpaceCatalogAuthorityTupleSet,
  loadProductSpaceWithdrawnTombstoneTupleSet,
  productSpaceCatalogAuthorityTupleKey,
} from '@polo-ai/server-core/runtime/product-space-catalog-authority'
import { setLegacyLocalAppCleaner } from '@polo-ai/server-core/runtime/legacy-state-cleaners'
import { captureTrustedStartGate, isTrustedStartGateCurrent } from '@polo-ai/server-core/runtime/trusted-start-gate'
import { createProductSpaceDownloadTransport } from '../local-app-runtime/product-space-download'
import type { HandlerDeps } from './handler-deps'
import { prepareNativeAppInstall, prepareNativeAppUninstall, finishNativeAppInstallation, recoverNativeAppInstallationEvidence } from '../local-app-runtime/native-installation-evidence'

/**
 * Trusted active ProductSpace gate for every renderer-reachable Local App
 * business RPC: the scope's space must equal the Main runtime's committed
 * active fence. Only the controlled legacy cleanup path may touch other
 * spaces, and it never goes through this gate.
 */
function assertScopeInsideActiveProductSpace(scope: CatalogLocalAppScope): void {
  const activeProductSpaceId = getRuntimeActiveProductSpace()
  if (!activeProductSpaceId || isRuntimeOfflineReadOnly()) {
    throw new LocalAppRuntimeError(
      'PRODUCT_SPACE_CONTEXT_REQUIRED',
      'No committed ProductSpace is active on this device',
    )
  }
  if (scope.organizationId !== activeProductSpaceId) {
    throw new LocalAppRuntimeError(
      'NOT_AUTHORIZED',
      'Local App requests cannot target another ProductSpace',
    )
  }
}

function requireRendererCatalogScope(reference: unknown): CatalogLocalAppScope {
  if (
    reference
    && typeof reference === 'object'
    && (reference as { kind?: unknown }).kind === 'legacy'
  ) {
    // The renderer has no trusted capability for the POO-12 compatibility
    // namespace. Reject it before session/cache checks so forged legacy calls
    // stay closed while signed out, denied, or in restricted offline mode.
    throw new LocalAppRuntimeError(
      'NOT_AUTHORIZED',
      'Renderer local app RPC only permits authorized Catalog scopes',
    )
  }
  const scope = validateCatalogLocalAppScope(reference)
  assertScopeInsideActiveProductSpace(scope)
  return scope
}

async function requireTrustedCatalogAccount(scope: CatalogLocalAppScope): Promise<void> {
  const tokens = await getCredentialManager().getAdminTokens()
  if (
    !tokens
    || tokens.userId !== scope.accountId
    || isAppCatalogAccessDeniedForAccount(scope.accountId)
  ) {
    throw new LocalAppRuntimeError(
      'NOT_AUTHORIZED',
      'The local app belongs to a different or signed-out account',
    )
  }
}

/**
 * Normalizes ANY exact-generation stop failure into the stable STOP_FAILED
 * transport error. An already-STOP_FAILED LocalAppRuntimeError is preserved
 * as-is; the original code/message travel in details.cause for diagnostics.
 */
function normalizeStopFailure(error: unknown): LocalAppRuntimeError {
  if (error instanceof LocalAppRuntimeError && error.code === 'STOP_FAILED') {
    return error
  }
  const cause = error instanceof LocalAppRuntimeError
    ? { code: error.code, message: error.message }
    : { message: error instanceof Error ? error.message : String(error) }
  return new LocalAppRuntimeError(
    'STOP_FAILED',
    'Failed to stop the exact runtime generation',
    { cause },
  )
}

/**
 * Awaits the post-start rollback and rethrows the ORIGINAL error once the
 * rollback completed. When the rollback's generation-aware stop itself
 * failed, the START boundary must observe that too: the surfaced error
 * becomes the stable STOP_FAILED carrying BOTH the original failure and the
 * rollback stop failure in details.cause — a caller can tell a fully
 * rolled-back registration failure from one whose version-namespaced
 * process still lives.
 */
async function throwOriginalAfterRollback(
  originalError: unknown,
  rollbackPromise: Promise<void>,
): Promise<never> {
  let rollbackFailure: unknown
  try {
    await rollbackPromise
  } catch (rollbackError) {
    rollbackFailure = rollbackError
  }
  if (rollbackFailure === undefined) throw originalError
  const normalized = normalizeStopFailure(rollbackFailure)
  const originalInfo = originalError instanceof LocalAppRuntimeError
    ? { code: originalError.code, message: originalError.message }
    : { message: originalError instanceof Error ? originalError.message : String(originalError) }
  throw new LocalAppRuntimeError(
    normalized.code,
    normalized.message,
    {
      cause: {
        original: originalInfo,
        rollback: normalized.details?.cause ?? { message: normalized.message },
      },
    },
  )
}

/**
 * Shared hooks wiring one exact ProductSpace runtime into the execution
 * registry: generation/version-exact liveness, unified fail-closed rollback
 * (coordinator-first teardown) and the execution-scoped stop.
 */
interface RuntimeRegistrationHooks {
  executionId: string
  publishUiBinding?: (url?: string) => void
  subject: {
    kind: 'artifact_instance'
    artifactType: 'app'
    artifactInstanceId: string
    versionId: string
    version: string
  }
  stop: () => Promise<'stopped' | 'failed'>
  /** Post-spawn rollback: coordinator-first teardown, never stop→revoke. */
  rollback: () => Promise<void>
  /** Generation/version-exact liveness for the execution projection. */
  isActiveExact: () => boolean
}

interface CatalogAppReference {
  app: CatalogApp
  appConfigVersion: string
  accessMode: 'online' | 'offline' | 'denied'
  canAccessDeliveryMetadata: boolean
}

function isCatalogAppLifecycleAuthorized(
  scope: CatalogLocalAppScope,
): boolean {
  try {
    // Withdrawal establishes this in-memory fence before cache persistence or
    // slow runtime cleanup, so a stale authorized cache cannot leak a Release.
    getScopedLocalAppRuntimeRegistry().assertAppAuthorized(scope)
    return true
  } catch {
    return false
  }
}

function canAccessCatalogDeliveryMetadata(
  scope: CatalogLocalAppScope,
): boolean {
  const catalog = getCachedAppCatalog(scope.accountId, scope.organizationId)
  const app = catalog
    ? getAppCatalogApps(catalog).find(candidate => candidate.id === scope.catalogAppId)
    : undefined
  return Boolean(
    catalog?.authorizationStatus === 'authorized'
    && getAppCatalogAccessMode(scope.accountId, scope.organizationId) !== 'denied'
    && app?.availability === 'available'
    && isCatalogAppLifecycleAuthorized(scope),
  )
}

async function requireCatalogAppReference(
  scope: CatalogLocalAppScope,
): Promise<CatalogAppReference> {
  await requireTrustedCatalogAccount(scope)
  const catalog = getCachedAppCatalog(scope.accountId, scope.organizationId)
  const app = catalog
    ? getAppCatalogApps(catalog).find(candidate => candidate.id === scope.catalogAppId)
    : undefined
  const accessMode = getAppCatalogAccessMode(scope.accountId, scope.organizationId)
  if (!catalog || !app) {
    throw new LocalAppRuntimeError(
      'NOT_AUTHORIZED',
      'This organization app is not present in the current account cache',
    )
  }
  return {
    app,
    appConfigVersion: catalog.appConfigVersion,
    accessMode,
    canAccessDeliveryMetadata: canAccessCatalogDeliveryMetadata(scope),
  }
}

async function requireCatalogDataAccess(
  scope: CatalogLocalAppScope,
): Promise<CatalogAppReference> {
  const reference = await requireCatalogAppReference(scope)
  const catalog = getCachedAppCatalog(scope.accountId, scope.organizationId)
  if (
    catalog?.authorizationStatus !== 'authorized'
    || reference.accessMode === 'denied'
  ) {
    throw new LocalAppRuntimeError(
      'NOT_AUTHORIZED',
      'This organization app session is no longer authorized',
    )
  }
  return reference
}

async function requireAuthorizedCatalogEntry(
  scope: CatalogLocalAppScope,
): Promise<CatalogAppReference> {
  const authorized = await requireCatalogDataAccess(scope)
  if (authorized.app.availability !== 'available') {
    throw new LocalAppRuntimeError(
      'NOT_AUTHORIZED',
      'This organization app is no longer authorized for installation or launch',
    )
  }
  // The cache can still contain the previous Catalog when its replacement
  // fails to persist. The process-local scope fence is the newer authorization
  // truth for both Bundle and remote URL launch paths.
  getScopedLocalAppRuntimeRegistry().assertAppAuthorized(scope)
  return authorized
}

async function requireAuthorizedCatalogApp(
  scope: CatalogLocalAppScope,
): Promise<CatalogAppReference> {
  const {
    app,
    appConfigVersion,
    accessMode,
    canAccessDeliveryMetadata,
  } = await requireAuthorizedCatalogEntry(scope)
  if (app.deliveryMode !== 'local_bundle') {
    throw new LocalAppRuntimeError(
      'INVALID_REQUEST',
      'Remote URL apps cannot use the local bundle runtime',
    )
  }
  return { app, appConfigVersion, accessMode, canAccessDeliveryMetadata }
}

async function requireFreshAuthorizedCatalogApp(
  scope: CatalogLocalAppScope,
): Promise<{ app: CatalogApp; appConfigVersion: string }> {
  const tokens = await getCredentialManager().getAdminTokens()
  const adminUrl = getAdminUrl()
  if (!tokens || tokens.userId !== scope.accountId || !adminUrl) {
    throw new LocalAppRuntimeError(
      'NOT_AUTHORIZED',
      'The organization app authorization session is unavailable',
    )
  }
  const result = await new AdminClient(adminUrl).getAppCatalog(
    tokens.accessToken,
    scope.organizationId,
  )
  if (result.notModified) {
    throw new LocalAppRuntimeError(
      'NOT_AUTHORIZED',
      'A fresh organization app Catalog is required',
    )
  }
  const app = result.apps.find(candidate => candidate.id === scope.catalogAppId)
  if (!app || app.availability !== 'available') {
    throw new LocalAppRuntimeError(
      'NOT_AUTHORIZED',
      'The organization app is no longer authorized for installation or launch',
    )
  }
  const current = await requireAuthorizedCatalogApp(scope)
  if (
    current.app.id !== app.id
    || current.appConfigVersion !== result.appConfigVersion
    || current.app.availability !== 'available'
  ) {
    throw new LocalAppRuntimeError(
      'RELEASE_CHANGED',
      'The organization app Catalog changed during authorization',
    )
  }
  return { app, appConfigVersion: result.appConfigVersion }
}

function matchesCatalogRelease(
  release: AppReleaseSummary,
  expected: AppReleaseSummary,
): boolean {
  return release.id === expected.id
    && release.version === expected.version
    && release.runtime === expected.runtime
    && release.checksum === expected.checksum
    && release.sizeBytes === expected.sizeBytes
    && release.platform === expected.platform
    && release.arch === expected.arch
}

async function withCatalogScope<T>(
  rawReference: unknown,
  catalogOperation: (scope: CatalogLocalAppScope) => Promise<T>,
): Promise<T> {
  const reference = requireRendererCatalogScope(rawReference)
  await requireCatalogDataAccess(reference)
  return catalogOperation(reference)
}

async function withCatalogManagementScope<T>(
  rawReference: unknown,
  catalogOperation: (
    scope: CatalogLocalAppScope,
    reference: CatalogAppReference,
  ) => Promise<T>,
): Promise<T> {
  const reference = requireRendererCatalogScope(rawReference)
  const catalogReference = await requireCatalogAppReference(reference)
  if (catalogReference.app.deliveryMode !== 'local_bundle') {
    throw new LocalAppRuntimeError(
      'INVALID_REQUEST',
      'Remote URL apps do not have local runtime data',
    )
  }
  return catalogOperation(reference, catalogReference)
}

function hostPlatform(): 'darwin' | 'win32' | 'linux' {
  if (process.platform === 'darwin' || process.platform === 'win32') {
    return process.platform
  }
  return 'linux'
}

function hostArchitecture(): 'arm64' | 'x64' {
  return process.arch === 'arm64' ? 'arm64' : 'x64'
}

function validateProductSpaceAppIdentity(value: unknown): ProductSpaceAppIdentity {
  if (!value || typeof value !== 'object') {
    throw new LocalAppRuntimeError('INVALID_REQUEST', 'ProductSpace App identity is required')
  }
  const input = value as Partial<ProductSpaceAppIdentity>
  const accountId = AccountIdSchema.safeParse(input.accountId)
  const productSpaceId = ProductSpaceIdSchema.safeParse(input.productSpaceId)
  const catalogEntryId = CatalogEntryIdSchema.safeParse(input.catalogEntryId)
  const artifactInstanceId = ArtifactInstanceIdSchema.safeParse(input.artifactInstanceId)
  const versionId = ArtifactVersionIdSchema.safeParse(input.versionId)
  // Canonical policy: preserve the EXACT renderer bytes. `trim()` is used
  // for non-blank VALIDATION only — it never rewrites the value. The
  // shared schemas validate non-blankness the same way while keeping the
  // original string, so the renderer identity, the captured authority and
  // the fresh row are compared byte-for-byte; a unilateral trim here would
  // both launder distinct values and falsely drift whitespace-padded legal
  // values.
  const catalogRevision = typeof input.catalogRevision === 'string'
    ? input.catalogRevision
    : ''
  // The sealed authoritative sources and availability are REQUIRED identity
  // fields: an identity without them can never be proven against the
  // captured authority binding, so it fails closed as a malformed request.
  const sources = validateIdentitySources(input.sources)
  const availability = validateIdentityAvailability(input.availability)
  if (
    !accountId.success
    || !productSpaceId.success
    || !catalogEntryId.success
    || !artifactInstanceId.success
    || !versionId.success
    || catalogRevision.trim().length === 0
    || catalogRevision.length > 512
    || typeof input.version !== 'string'
    || input.version.trim().length === 0
    || input.version.length > 512
  ) {
    throw new LocalAppRuntimeError('INVALID_REQUEST', 'ProductSpace App identity is invalid')
  }
  return {
    accountId: accountId.data,
    productSpaceId: productSpaceId.data,
    catalogEntryId: catalogEntryId.data,
    artifactInstanceId: artifactInstanceId.data,
    versionId: versionId.data,
    version: input.version,
    catalogRevision,
    sources,
    availability,
  }
}

/**
 * Structural validation of renderer-sealed identity sources. Values keep
 * their EXACT bytes (trim is non-blank validation only, never a rewrite):
 * the canonical comparable form is derived without altering member values,
 * so a whitespace-padded legal source compares against the identical
 * binding bytes, and any genuinely different value still fails closed.
 */
function validateIdentitySources(
  value: unknown,
): ProductSpaceAppIdentity['sources'] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 1_000) {
    throw new LocalAppRuntimeError(
      'INVALID_REQUEST',
      'ProductSpace App identity sources are required',
    )
  }
  return value.map(rawSource => {
    if (!rawSource || typeof rawSource !== 'object') {
      throw new LocalAppRuntimeError(
        'INVALID_REQUEST',
        'ProductSpace App identity source is invalid',
      )
    }
    const source = rawSource as { kind?: unknown; name?: unknown; circleId?: unknown }
    const kind = typeof source.kind === 'string' ? source.kind : ''
    const name = typeof source.name === 'string' ? source.name : null
    const circleId = typeof source.circleId === 'string' ? source.circleId : null
    if (
      kind.trim().length === 0
      || kind.length > 128
      || (name !== null && (name.trim().length === 0 || name.length > 256))
      || (circleId !== null && (circleId.trim().length === 0 || circleId.length > 128))
    ) {
      throw new LocalAppRuntimeError(
        'INVALID_REQUEST',
        'ProductSpace App identity source is invalid',
      )
    }
    return { kind, name, circleId }
  })
}

function validateIdentityAvailability(value: unknown): ProductSpaceAppIdentity['availability'] {
  if (
    value !== 'available'
    && value !== 'unavailable'
    && value !== 'blocked'
    && value !== 'withdrawn'
  ) {
    throw new LocalAppRuntimeError(
      'INVALID_REQUEST',
      'ProductSpace App identity availability is invalid',
    )
  }
  return value
}

/**
 * Canonical comparable form of authoritative sources: null-coalesced
 * members sorted by their JSON encoding, so order can never influence the
 * binding comparison.
 */
function canonicalIdentitySources(
  sources: ReadonlyArray<{ kind: string; name?: string | null; circleId?: string | null }>,
): string {
  return JSON.stringify(sources
    .map(source => ({ circleId: source.circleId ?? null, kind: source.kind, name: source.name ?? null }))
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))))
}

function productSpaceBundleScope(app: ProductSpaceAppIdentity): CatalogLocalAppScope {
  return {
    kind: 'catalog',
    accountId: app.accountId,
    organizationId: app.productSpaceId,
    catalogAppId: app.artifactInstanceId,
  }
}

/**
 * One-pass restricted withdrawn-management validation for an entire batch:
 * every identity's FULL tuple (catalogEntryId + artifactInstanceId +
 * versionId + version) must exist in the Main-owned persisted Catalog
 * authority, and duplicate identities are rejected. O(authority + requests):
 * the authority tuple set is read exactly once, never per item.
 */
/**
 * Collision-free JSON tuple over the FULL ProductSpace App identity
 * (accountId + productSpaceId + catalogEntryId + artifactInstanceId +
 * versionId + version). Shared by the withdrawn-authority and fresh-Catalog
 * duplicate-detection passes so both paths can never drift on the identity
 * contract.
 */
function productSpaceAppIdentityKey(app: ProductSpaceAppIdentity): string {
  return JSON.stringify([
    app.accountId,
    app.productSpaceId,
    app.catalogEntryId,
    app.artifactInstanceId,
    app.versionId,
    app.version,
  ])
}

/**
 * Shared shape/scope validation for EVERY ProductSpace App identity batch:
 * bounded length, syntactic identity validation, one account + one
 * ProductSpace per batch, and duplicate-identity rejection (full identity
 * tuple). Authorization differs per channel and stays with the callers:
 * fresh-Catalog tuple validation for the authoritative channel, persisted
 * authority tuples for the restricted withdrawn channel.
 */
function parseProductSpaceAppIdentityBatch(
  rawApps: unknown,
  errorPrefix: string,
): ProductSpaceAppIdentity[] {
  if (
    !Array.isArray(rawApps)
    || rawApps.length === 0
    || rawApps.length > MAX_CATALOG_STATUS_SCOPES
  ) {
    throw new LocalAppRuntimeError(
      'INVALID_REQUEST',
      `${errorPrefix}: between 1 and ${MAX_CATALOG_STATUS_SCOPES} ProductSpace App identities are required`,
    )
  }
  const apps = rawApps.map(validateProductSpaceAppIdentity)
  const first = apps[0]!
  if (apps.some(app => (
    app.accountId !== first.accountId
    || app.productSpaceId !== first.productSpaceId
  ))) {
    throw new LocalAppRuntimeError(
      'INVALID_REQUEST',
      `${errorPrefix}: a batch must target one account and ProductSpace`,
    )
  }
  const seenIdentityKeys = new Set<string>()
  for (const app of apps) {
    const identityKey = productSpaceAppIdentityKey(app)
    if (seenIdentityKeys.has(identityKey)) {
      throw new LocalAppRuntimeError(
        'INVALID_REQUEST',
        `${errorPrefix}: duplicate ProductSpace App identities are not allowed`,
      )
    }
    seenIdentityKeys.add(identityKey)
  }
  return apps
}

/**
 * RESTRICTED withdrawn-management gate: every identity's FULL tuple
 * (catalogEntryId + artifactInstanceId + versionId + version) must come from
 * the Main-owned persisted Catalog authority. A renderer cannot declare an
 * identity withdrawn — fabricated catalog/version tuples or unknown artifact
 * instances are rejected before any registry read.
 */
/**
 * RETAINED-TOMBSTONE gate for no-fresh-Catalog cleanup: every identity's
 * FULL tuple must be a WITHDRAWN TOMBSTONE of the process-trusted authority
 * record — deliberately NOT the live∪tombstone union. A live (or stale-
 * version live) App can never pass this gate; the live path must go through
 * the fresh-Catalog revalidation instead.
 */
function assertRetainedTombstoneProductSpaceAppAuthority(apps: ProductSpaceAppIdentity[]): void {
  const first = apps[0]!
  const tombstoneTuples = loadProductSpaceWithdrawnTombstoneTupleSet(
    first.accountId,
    first.productSpaceId,
  )
  for (const app of apps) {
    const tupleKey = productSpaceCatalogAuthorityTupleKey(
      app.catalogEntryId,
      app.artifactInstanceId,
      app.versionId,
      app.version,
    )
    if (!tombstoneTuples.has(tupleKey)) {
      throw new LocalAppRuntimeError(
        'NOT_AUTHORIZED',
        'Retained cleanup requires a withdrawn tombstone identity from the trusted Catalog authority',
      )
    }
  }
}

function assertWithdrawnProductSpaceAppAuthority(apps: ProductSpaceAppIdentity[]): void {
  const first = apps[0]!
  const authorityTuples = loadProductSpaceCatalogAuthorityTupleSet(
    first.accountId,
    first.productSpaceId,
  )
  for (const app of apps) {
    const tupleKey = productSpaceCatalogAuthorityTupleKey(
      app.catalogEntryId,
      app.artifactInstanceId,
      app.versionId,
      app.version,
    )
    if (!authorityTuples.has(tupleKey)) {
      throw new LocalAppRuntimeError(
        'NOT_AUTHORIZED',
        'Withdrawn ProductSpace App identity is not in the trusted Catalog authority',
      )
    }
  }
}

/**
 * Shared installation projection for the authoritative (fresh-Catalog
 * validated) and the restricted withdrawn-management channel: scope echo is
 * verified per identity, and only non-secret install state is projected.
 */
function projectProductSpaceInstallStates(
  apps: ProductSpaceAppIdentity[],
  statuses: LocalAppRuntimeStatus[],
): ProductSpaceAppInstallState[] {
  return statuses.map((status, index) => {
    const app = apps[index]!
    const expectedScope = productSpaceBundleScope(app)
    if (
      status.scope?.kind !== 'catalog'
      || status.scope.accountId !== expectedScope.accountId
      || status.scope.organizationId !== expectedScope.organizationId
      || status.scope.catalogAppId !== expectedScope.catalogAppId
    ) {
      throw new LocalAppRuntimeError(
        'NOT_AUTHORIZED',
        'ProductSpace installation state belongs to another App',
      )
    }
    const installing = status.status === 'downloading'
      || status.status === 'installing'
      || status.installationStatus !== undefined
    return {
      app,
      state: installing
        ? 'installing'
        : status.currentVersion
        ? 'installed'
        : 'not_installed',
      ...(status.currentVersion ? { currentVersion: status.currentVersion } : {}),
      ...(typeof status.progress?.percent === 'number'
        ? { progressPercent: status.progress.percent }
        : {}),
    }
  })
}

function assertProductSpaceAppOperationCurrent(app: ProductSpaceAppIdentity): void {
  assertScopeInsideActiveProductSpace(productSpaceBundleScope(app))
  if (
    !isRuntimeFenceBoundToAccount(app.accountId)
    || isRuntimeProductSpaceRestricted(app.productSpaceId)
    || isSwitchInProgress()
  ) {
    throw new LocalAppRuntimeError(
      'NOT_AUTHORIZED',
      'ProductSpace App management requires the current unrestricted ProductSpace',
    )
  }
}

async function assertProductSpaceAccountCurrent(app: ProductSpaceAppIdentity): Promise<{
  accessToken: string
}> {
  assertProductSpaceAppOperationCurrent(app)
  const tokens = await getCredentialManager().getAdminTokens()
  if (!tokens || tokens.userId !== app.accountId) {
    throw new LocalAppRuntimeError(
      'NOT_AUTHORIZED',
      'ProductSpace App management belongs to another or signed-out account',
    )
  }
  return { accessToken: tokens.accessToken }
}

/**
 * Explicit discriminated outcome for the fresh-Catalog revalidation. The
 * MISSING verdict carries the ALREADY schema-validated fresh Catalog so the
 * retained-tombstone cleanup path can still prove the fresh revision — no
 * string/error parsing ever reconstructs it.
 */
type AuthoritativeProductSpaceAppsOutcome =
  | {
    kind: 'live'
    apps: ProductSpaceAppIdentity[]
    accessToken: string
    client: AdminClient
    context: Awaited<ReturnType<AdminClient['listProductSpaces']>>['productSpaces'][number]
    catalog: Exclude<Awaited<ReturnType<AdminClient['getProductSpaceCatalog']>>, { notModified: true }>
  }
  | {
    kind: 'missing'
    apps: ProductSpaceAppIdentity[]
    accessToken: string
    client: AdminClient
    context: Awaited<ReturnType<AdminClient['listProductSpaces']>>['productSpaces'][number]
    catalog: Exclude<Awaited<ReturnType<AdminClient['getProductSpaceCatalog']>>, { notModified: true }>
  }

async function loadAuthoritativeProductSpaceAppsOutcome(
  rawApps: unknown,
  options: {
    /**
     * Error code for a live-drift mismatch (entry EXISTS but its
     * artifact/version differs from the request). Defaults to the legacy
     * `RELEASE_CHANGED`; the uninstall IPC uses the granular
     * `CATALOG_IDENTITY_DRIFT` so live drift can never be confused with an
     * authoritative missing-entry verdict.
     */
    driftCode?: 'RELEASE_CHANGED' | 'CATALOG_IDENTITY_DRIFT'
  } = {},
): Promise<AuthoritativeProductSpaceAppsOutcome> {
  const apps = parseProductSpaceAppIdentityBatch(
    rawApps,
    'ProductSpace App identities',
  )
  const first = apps[0]!
  const { accessToken } = await assertProductSpaceAccountCurrent(first)
  const adminUrl = getAdminUrl()
  if (!adminUrl) {
    throw new LocalAppRuntimeError('NOT_AUTHORIZED', 'Polo Admin is not configured')
  }
  const client = new AdminClient(adminUrl)
  const list = await client.listProductSpaces(accessToken)
  const context = list.productSpaces.find(space => space.id === first.productSpaceId)
  if (!context || context.accessMode !== 'active') {
    throw new LocalAppRuntimeError(
      'NOT_AUTHORIZED',
      'The requested ProductSpace is not active',
    )
  }
  const catalog = await client.getProductSpaceCatalog(accessToken, context)
  if ('notModified' in catalog) {
    throw new LocalAppRuntimeError(
      'NOT_AUTHORIZED',
      'A fresh ProductSpace Catalog is required',
    )
  }
  // One index for the entire batch: the Catalog may hold up to 10,000
  // entries and the request up to 10,000 identities, so per-request
  // `entries.find` scans would cost O(catalog × request) on the Main thread.
  const entriesById = new Map<string, (typeof catalog.entries)[number]>(
    catalog.entries.map(entry => [entry.catalogEntryId as string, entry] as const),
  )
  const seenIdentityKeys = new Set<string>()
  for (const app of apps) {
    const identityKey = productSpaceAppIdentityKey(app)
    if (seenIdentityKeys.has(identityKey)) {
      throw new LocalAppRuntimeError(
        'INVALID_REQUEST',
        'Duplicate ProductSpace App identities are not allowed',
      )
    }
    seenIdentityKeys.add(identityKey)
    const entry = entriesById.get(app.catalogEntryId)
    if (!entry) {
      // Authoritative absence: the CURRENT distribution genuinely has no
      // such entry. This is the ONLY verdict that may route an uninstall to
      // the retained-tombstone cleanup gate — WITH the fresh Catalog kept
      // for the mandatory revision proof.
      return {
        kind: 'missing',
        apps,
        accessToken,
        client,
        context,
        catalog,
      }
    }
    if (entry.kind !== 'app') {
      // KIND DRIFT: the entry ID exists but is no longer an App (skill /
      // built-in row took the stable ID). This is a LIVE identity drift —
      // it must never fall through to retained-tombstone cleanup.
      throw new LocalAppRuntimeError(
        options.driftCode ?? 'RELEASE_CHANGED',
        'The ProductSpace Catalog entry kind changed (live drift)',
      )
    }
    if (
      entry.artifactInstanceId !== app.artifactInstanceId
      || entry.version.versionId !== app.versionId
      || entry.version.version !== app.version
    ) {
      // Live drift: the entry STILL EXISTS but its artifact/version differs
      // from the request. This is a LIVE App mismatch — never a tombstone
      // cleanup candidate.
      throw new LocalAppRuntimeError(
        options.driftCode ?? 'RELEASE_CHANGED',
        'The ProductSpace Catalog App identity changed (live drift)',
      )
    }
  }
  await assertProductSpaceAccountCurrent(first)
  return {
    kind: 'live',
    apps,
    accessToken,
    client,
    context,
    catalog,
  }
}

type PriorAppBinding = NonNullable<ReturnType<typeof getProductSpaceCatalogAuthorityRecord>>['entries'][number]

function capturePriorAppBinding(identity: ProductSpaceAppRuntimeIdentity, catalogEntryId?: string): PriorAppBinding | undefined {
  const record = getProductSpaceCatalogAuthorityRecord(identity.accountId, identity.productSpaceId)
  return [...(record?.entries ?? []), ...(record?.tombstones ?? [])].find(entry =>
    (catalogEntryId === undefined || entry.catalogEntryId === catalogEntryId)
    && entry.artifactInstanceId === identity.artifactInstanceId
    && entry.versionId === identity.versionId && entry.version === identity.version)
}

/** Historical identity supplies explanation only. Fresh member authority must
 * deny that exact account's circle source; entitled never resurrects a missing
 * artifact, and renderer-declared sources never participate.
 */
async function explainMissingCircleAdmission(
  client: AdminClient, accessToken: string, identity: ProductSpaceAppRuntimeIdentity, prior: PriorAppBinding | undefined,
): Promise<void> {
  if (!prior?.sources.some(source => source.kind === 'creator_circle')) return
  const generation = getRuntimeFenceGeneration()
  const app: ProductSpaceAppIdentity = { ...identity, catalogEntryId: prior.catalogEntryId, catalogRevision: '', sources: validateIdentitySources(prior.sources), availability: 'available' }
  const assertCurrent = async () => {
    await assertProductSpaceAccountCurrent(app)
    if (getRuntimeFenceGeneration() !== generation) throw new LocalAppRuntimeError('NOT_AUTHORIZED', 'ProductSpace changed during membership recovery check')
  }
  await assertCurrent()
  try { await requireCircleAppAdmission(client, accessToken, { kind: 'app', sources: prior.sources }) }
  catch (error) { await assertCurrent(); throw error }
  await assertCurrent()
}

async function loadAuthoritativeProductSpaceApps(
  rawApps: unknown,
  options: {
    driftCode?: 'RELEASE_CHANGED' | 'CATALOG_IDENTITY_DRIFT'
    explainMissingAdmission?: boolean
  } = {},
): Promise<{
  apps: ProductSpaceAppIdentity[]
  accessToken: string
  client: AdminClient
  context: Awaited<ReturnType<AdminClient['listProductSpaces']>>['productSpaces'][number]
  catalog: Exclude<Awaited<ReturnType<AdminClient['getProductSpaceCatalog']>>, { notModified: true }>
}> {
  const requested = options.explainMissingAdmission ? parseProductSpaceAppIdentityBatch(rawApps, 'ProductSpace App identities')[0]! : undefined
  const prior = requested ? capturePriorAppBinding(requested, requested.catalogEntryId) : undefined
  const outcome = await loadAuthoritativeProductSpaceAppsOutcome(rawApps, options)
  if (outcome.kind === 'missing') {
    if (requested) await explainMissingCircleAdmission(outcome.client, outcome.accessToken, requested, prior)
    throw new LocalAppRuntimeError(
      'CATALOG_ENTRY_MISSING',
      'The ProductSpace Catalog no longer lists this entry',
    )
  }
  return {
    apps: outcome.apps,
    accessToken: outcome.accessToken,
    client: outcome.client,
    context: outcome.context,
    catalog: outcome.catalog,
  }
}

function matchesConfirmedRelease(
  request: LocalAppCatalogInstallRequest,
  app: CatalogApp,
  appConfigVersion: string,
  release: AppReleaseSummary,
): boolean {
  const confirmed = request.release
  if (
    !Array.isArray(request.permissions)
    || request.permissions.some(permission => typeof permission !== 'string')
  ) {
    return false
  }
  const confirmedPermissions = normalizeLocalAppPermissions(request.permissions)
  const currentPermissions = normalizeLocalAppPermissions(app.permissions)
  return Boolean(
    confirmed
    && request.appConfigVersion === appConfigVersion
    && confirmedPermissions.length === currentPermissions.length
    && confirmedPermissions.every(
      (permission, index) => permission === currentPermissions[index],
    )
    && confirmed.version === release.version
    && confirmed.runtime === release.runtime
    && confirmed.checksum === release.checksum
    && confirmed.sizeBytes === release.sizeBytes
    && confirmed.platform === (release.platform ?? null)
    && confirmed.arch === (release.arch ?? null),
  )
}

function assertProductSpaceLaunchIdentity(
  launch: Awaited<ReturnType<AdminClient['resolveProductSpaceLaunch']>>,
  app: ProductSpaceAppIdentity,
): void {
  if (
    launch.subject.kind !== 'artifact_instance'
    || launch.subject.artifactType !== 'app'
    || launch.subject.artifactInstanceId !== app.artifactInstanceId
    || launch.subject.versionId !== app.versionId
    || launch.subject.version !== app.version
    || launch.productSpaceId !== app.productSpaceId
    || launch.catalogEntryId !== app.catalogEntryId
    || !Number.isFinite(Date.parse(launch.expiresAt))
    || Date.parse(launch.expiresAt) <= Date.now()
  ) {
    throw new LocalAppRuntimeError(
      'RELEASE_CHANGED',
      'The resolved ProductSpace App launch identity changed',
    )
  }
}

async function resolveCatalogDownload(
  scope: CatalogLocalAppScope,
  release: AppReleaseSummary,
): Promise<{
  downloadUrl: string
  checksum: string
  sizeBytes: number
  platform?: 'darwin' | 'win32' | 'linux'
  arch?: 'arm64' | 'x64'
}> {
  if (!release.id) {
    if (release.downloadUrl) {
      return {
        downloadUrl: release.downloadUrl,
        checksum: release.checksum,
        sizeBytes: release.sizeBytes,
        platform: release.platform,
        arch: release.arch,
      }
    }
    throw new LocalAppRuntimeError(
      'INVALID_REQUEST',
      'The authorized Catalog release has no download identity',
    )
  }

  const tokensBefore = await getCredentialManager().getAdminTokens()
  const adminUrl = getAdminUrl()
  if (!tokensBefore || tokensBefore.userId !== scope.accountId || !adminUrl) {
    throw new LocalAppRuntimeError(
      'NOT_AUTHORIZED',
      'The Catalog download session is unavailable',
    )
  }
  const download = await new AdminClient(adminUrl).getAppReleaseDownload(
    tokensBefore.accessToken,
    scope.organizationId,
    scope.catalogAppId,
    release.id,
  )

  const tokensAfter = await getCredentialManager().getAdminTokens()
  const current = await requireAuthorizedCatalogApp(scope)
  const currentRelease = current.app.currentRelease
  if (
    !tokensAfter
    || tokensAfter.userId !== tokensBefore.userId
    || tokensAfter.accessToken !== tokensBefore.accessToken
    || !currentRelease
    || currentRelease.id !== release.id
    || currentRelease.version !== release.version
    || currentRelease.runtime !== release.runtime
    || currentRelease.checksum !== release.checksum
    || currentRelease.sizeBytes !== release.sizeBytes
    || currentRelease.platform !== release.platform
    || currentRelease.arch !== release.arch
    || download.releaseId !== release.id
    || download.runtime !== release.runtime
    || download.checksum !== release.checksum
    || download.sizeBytes !== release.sizeBytes
    || download.platform !== release.platform
    || download.arch !== release.arch
  ) {
    throw new LocalAppRuntimeError(
      'RELEASE_CHANGED',
      'The authorized Catalog release changed while requesting a download',
    )
  }
  return download
}

function clearCatalogUpdateState(
  status: LocalAppRuntimeStatus,
): LocalAppRuntimeStatus {
  const {
    availableRelease: _availableRelease,
    versionError: _versionError,
    ...cleared
  } = status
  if (cleared.status === 'update_available') {
    return {
      ...cleared,
      status: cleared.currentVersion ? 'installed' : 'not_installed',
    }
  }
  return cleared
}

function getOwnBusinessIdValue<T>(
  dictionary: Readonly<Record<string, T>> | undefined,
  businessId: string,
): T | undefined {
  if (
    !dictionary
    || !Object.prototype.hasOwnProperty.call(dictionary, businessId)
  ) {
    return undefined
  }
  return dictionary[businessId]
}

function deriveCatalogReleaseStatus(
  status: LocalAppRuntimeStatus,
  app: CatalogApp,
  trustedRelease?: AppReleaseSummary,
): LocalAppRuntimeStatus {
  const release = app.currentRelease
  if (!release) return clearCatalogUpdateState(status)

  const availableVersion = normalizeCatalogSemVer(release.version)
  if (!availableVersion) {
    // Invalid server metadata stays visible without erasing the last trusted
    // update. Installed-like states may expose that retained update as the
    // primary status; running/busy/broken states keep their lifecycle status.
    const retainedRelease = status.availableRelease ?? trustedRelease
    if (!retainedRelease || !status.currentVersion) {
      return { ...status, versionError: 'invalid_semver' }
    }
    const retainedVersion = normalizeCatalogSemVer(retainedRelease.version)
    const installedVersion = normalizeCatalogSemVer(status.currentVersion)
    const exposesUpdateAsPrimaryStatus = (
      status.status === 'installed'
      || status.status === 'stopped'
      || status.status === 'update_available'
    )
    return {
      ...status,
      ...(retainedVersion
        && installedVersion
        && compareCatalogSemVer(retainedVersion, installedVersion) === 1
        ? {
            status: exposesUpdateAsPrimaryStatus
              ? 'update_available' as const
              : status.status,
            availableRelease: retainedRelease,
          }
        : status.availableRelease
          ? { availableRelease: status.availableRelease }
          : {}),
      versionError: 'invalid_semver',
    }
  }
  if (!status.currentVersion) return clearCatalogUpdateState(status)

  const installedVersion = normalizeCatalogSemVer(status.currentVersion)
  if (!installedVersion) {
    return {
      ...status,
      availableRelease: status.availableRelease ?? trustedRelease ?? release,
      versionError: 'invalid_semver',
    }
  }
  if (compareCatalogSemVer(availableVersion, installedVersion) !== 1) {
    return clearCatalogUpdateState(status)
  }

  const { versionError: _versionError, ...current } = status
  const exposesUpdateAsPrimaryStatus = (
    current.status === 'installed'
    || current.status === 'stopped'
    || current.status === 'update_available'
  )
  return {
    ...current,
    status: exposesUpdateAsPrimaryStatus ? 'update_available' : current.status,
    availableRelease: release,
  }
}

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.localApps.GET_HOST_INFO,
  RPC_CHANNELS.localApps.INSTALL,
  RPC_CHANNELS.localApps.INSTALL_PRODUCT_SPACE_BUNDLE,
  RPC_CHANNELS.localApps.GET_PRODUCT_SPACE_INSTALL_STATES,
  RPC_CHANNELS.localApps.GET_PRODUCT_SPACE_WITHDRAWN_INSTALL_STATES,
  RPC_CHANNELS.localApps.UNINSTALL_PRODUCT_SPACE_BUNDLE,
  RPC_CHANNELS.localApps.CANCEL_INSTALL,
  RPC_CHANNELS.localApps.START,
  RPC_CHANNELS.localApps.STOP,
  RPC_CHANNELS.localApps.RESTART,
  RPC_CHANNELS.localApps.UNINSTALL,
  RPC_CHANNELS.localApps.SET_AVAILABLE_RELEASE,
  RPC_CHANNELS.localApps.GET_INSTALLED_APPS,
  RPC_CHANNELS.localApps.GET_RUNTIME_STATUS,
  RPC_CHANNELS.localApps.GET_RUNTIME_STATUSES,
  RPC_CHANNELS.localApps.RESOLVE_REMOTE_URL,
  RPC_CHANNELS.localApps.GET_LOGS,
] as const

async function requireCircleAppAdmission(...args: Parameters<typeof requireMemberCircleAppAdmission>): Promise<() => void> {
  try {
    const guard = await requireMemberCircleAppAdmission(...args)
    return () => {
      try { guard() } catch (error) {
        if (error instanceof MemberCircleAdmissionError) throw new LocalAppRuntimeError(error.code, error.message, error.details)
        throw error
      }
    }
  } catch (error) {
    if (error instanceof MemberCircleAdmissionError) throw new LocalAppRuntimeError(error.code, error.message, error.details)
    throw error
  }
}

export function registerLocalAppHandlers(server: RpcServer, deps?: { windowManager?: HandlerDeps['windowManager'] }): void {
  void recoverNativeAppInstallationEvidence(getScopedLocalAppRuntimeRegistry()).catch(() => {})
  void server
  // The calling window's Workspace is resolved from the trusted Main-side
  // window registry — never from renderer arguments.
  const callerWorkspaceId = (ctx: { webContentsId?: number | null }): string | null => {
    if (ctx.webContentsId == null) return null
    return deps?.windowManager?.getWorkspaceForWindow(ctx.webContentsId) ?? null
  }
  setLegacyLocalAppCleaner(async () => {
    const registry = getScopedLocalAppRuntimeRegistry()
    const failedRefs: string[] = []
    // The storage tuple is shared by Organization-era and ProductSpace apps.
    // Enumeration alone cannot classify an installation as legacy. Only an
    // exact legacy Catalog cache binding may select it for invalidation;
    // ProductSpace and unclassified installations belong to their accounts.
    let persistedScopes: CatalogLocalAppScope[] = []
    try {
      persistedScopes = await registry.listAllCatalogScopes()
    } catch {
      failedRefs.push('persisted-scope-enumeration')
    }
    for (const scope of persistedScopes) {
      try {
        const cached = getCachedAppCatalog(scope.accountId, scope.organizationId)
        const legacy = cached?.accountId === scope.accountId
          && cached.organizationId === scope.organizationId
          && getAppCatalogApps(cached).some(app => (
            app.id === scope.catalogAppId
            && app.deliveryMode === 'local_bundle'
            && !app.artifactInstanceId
          ))
        if (!legacy) continue
        // A logged-out account remains fenced. This Main-only teardown does
        // not reauthorize it or use renderer lifecycle RPCs.
        await registry.removeLegacyInstallationState(scope)
      } catch {
        failedRefs.push(`${scope.organizationId}:${scope.catalogAppId}`)
      }
    }
    for (const execution of listRegisteredProductSpaceExecutions()) {
      if (execution.kind !== 'local_app') continue
      unregisterProductSpaceExecution(execution.scope.executionId)
    }
    return { ok: failedRefs.length === 0, failedRefs }
  })
  server.handle(RPC_CHANNELS.localApps.GET_HOST_INFO, () => ({
    platform: hostPlatform(),
    arch: hostArchitecture(),
  }))

  server.handle(
    RPC_CHANNELS.localApps.GET_PRODUCT_SPACE_INSTALL_STATES,
    async (_ctx, rawApps: unknown): Promise<ProductSpaceAppInstallState[]> => {
      const { apps } = await loadAuthoritativeProductSpaceApps(rawApps)
      const scopes = apps.map(productSpaceBundleScope)
      const statuses = await getScopedLocalAppRuntimeRegistry().getRuntimeStatuses(scopes)
      await assertProductSpaceAccountCurrent(apps[0]!)
      if (statuses.length !== scopes.length) {
        throw new LocalAppRuntimeError(
          'NOT_AUTHORIZED',
          'ProductSpace installation state response is incomplete',
        )
      }
      return projectProductSpaceInstallStates(apps, statuses)
    },
  )

  server.handle(
    RPC_CHANNELS.localApps.GET_PRODUCT_SPACE_WITHDRAWN_INSTALL_STATES,
    async (_ctx, rawApps: unknown): Promise<ProductSpaceAppInstallState[]> => {
      const apps = parseProductSpaceAppIdentityBatch(
        rawApps,
        'Withdrawn ProductSpace App identities',
      )
      const first = apps[0]!
      // RESTRICTED withdrawn-management gate: every identity's FULL tuple
      // (catalogEntryId + artifactInstanceId + versionId + version) must
      // come from the Main-owned persisted Catalog authority. A renderer
      // cannot declare an identity withdrawn — fabricated catalog/version
      // tuples or unknown artifact instances are rejected before any
      // registry read, so arbitrary local Apps can be neither probed nor
      // targeted. The fresh Catalog stays the only authority for
      // install/start/open.
      assertWithdrawnProductSpaceAppAuthority(apps)
      await assertProductSpaceAccountCurrent(first)
      const scopes = apps.map(productSpaceBundleScope)
      const statuses = await getScopedLocalAppRuntimeRegistry().getRuntimeStatuses(scopes)
      // Post-await fence (same shape as the fresh state channel): the
      // account/space gates are re-verified AFTER the registry await, so a
      // switch or sign-out during the pending read fails the response closed.
      await assertProductSpaceAccountCurrent(first)
      if (statuses.length !== scopes.length) {
        throw new LocalAppRuntimeError(
          'NOT_AUTHORIZED',
          'Withdrawn ProductSpace installation state response is incomplete',
        )
      }
      return projectProductSpaceInstallStates(apps, statuses)
    },
  )

  server.handle(
    RPC_CHANNELS.localApps.INSTALL_PRODUCT_SPACE_BUNDLE,
    async (ctx, rawRequest: ProductSpaceBundleInstallRequest) => {
      const rawApp = rawRequest && typeof rawRequest === 'object'
        ? (rawRequest as Partial<ProductSpaceBundleInstallRequest>).app
        : null
      const startGate = await captureTrustedStartGate()
      const fenceGeneration = getRuntimeFenceGeneration()
      const loaded = await loadAuthoritativeProductSpaceApps([rawApp], { explainMissingAdmission: true })
      const app = loaded.apps[0]!
      const adminUrl = getAdminUrl()
      const assertDownloadCurrent = () => {
        if (!startGate || startGate.accountId !== app.accountId || !isTrustedStartGateCurrent(startGate)
          || getRuntimeFenceGeneration() !== fenceGeneration || getAdminUrl() !== adminUrl) {
          throw new LocalAppRuntimeError('NOT_AUTHORIZED', 'ProductSpace download context changed')
        }
        assertProductSpaceAppOperationCurrent(app)
      }
      assertDownloadCurrent()
      const entry = loaded.catalog.entries.find(
        candidate => candidate.catalogEntryId === app.catalogEntryId,
      )!
      if (entry.availability !== 'available') {
        throw new LocalAppRuntimeError(
          'NOT_AUTHORIZED',
          'This ProductSpace App is not available for installation',
        )
      }
      const assertEntitlement = await requireCircleAppAdmission(loaded.client, loaded.accessToken, entry)
      assertDownloadCurrent()
      const launch = await loaded.client.resolveProductSpaceLaunch(
        loaded.accessToken,
        loaded.context,
        loaded.catalog,
        entry.catalogEntryId,
        { platform: hostPlatform(), arch: hostArchitecture() },
      )
      assertEntitlement()
      await assertProductSpaceAccountCurrent(app)
      assertProductSpaceLaunchIdentity(launch, app)
      if (launch.delivery.kind !== 'bundle') {
        throw new LocalAppRuntimeError(
          'INVALID_REQUEST',
          'This ProductSpace App does not use bundle installation',
        )
      }
      // Only the freshly validated server resolve owns this value. Keep
      // instance identity for the account/space registry and download nonce.
      // Older servers used that same ID inside their original App bundles.
      const expectedManifestAppId = launch.delivery.expectedManifestAppId ?? app.artifactInstanceId
      const downloadTransport = createProductSpaceDownloadTransport({
        app, kind: loaded.context.kind, adminUrl: adminUrl!, downloadUrl: launch.delivery.downloadUrl,
        expectedManifestAppId,
        assertCurrent: () => { assertDownloadCurrent(); assertEntitlement() },
        readCredentials: () => getCredentialManager().getAdminTokens(),
      })
      // Installation reporting is additional evidence. An unavailable older
      // server or damaged journal keeps it unknown; the existing Catalog and
      // native package guards still own authorization and verification.
      const installationIntent = await prepareNativeAppInstall(app,loaded.context.kind,launch.delivery.checksum).catch(() => null)
      await assertProductSpaceAccountCurrent(app)
      assertDownloadCurrent()
      const registry = getScopedLocalAppRuntimeRegistry()
      const installed = await registry.install({
        scope: productSpaceBundleScope(app),
        expectedManifestAppId,
        version: app.version,
        downloadUrl: launch.delivery.downloadUrl,
        checksum: launch.delivery.checksum,
        sizeBytes: launch.delivery.sizeBytes,
        platform: hostPlatform(),
        arch: hostArchitecture(),
      }, {
        signal: ctx.signal,
        downloadTransport,
        ...(installationIntent ? { nativeInstallationAdmissionId: installationIntent.admission.admissionId } : {}),
      })
      await finishNativeAppInstallation(registry,installationIntent).catch(() => {})
      return installed
    },
  )

  server.handle(
    RPC_CHANNELS.localApps.UNINSTALL_PRODUCT_SPACE_BUNDLE,
    async (_ctx, rawApp: unknown, options?: LocalAppUninstallOptions) => {
      // Withdrawn-inclusive uninstall: a withdrawn App is no longer listed in
      // the fresh Catalog, so the authoritative-tuple revalidation cannot
      // apply. Instead the FULL identity tuple (catalogEntryId +
      // artifactInstanceId + versionId + version) MUST come from the
      // Main-owned persisted Catalog authority — a renderer cannot
      // self-declare withdrawn, and fabricated or forged-version identities
      // are rejected BEFORE the registry can touch any installation
      // directory. This path is limited to stop/uninstall/local-data
      // cleanup; it never accepts renderer download or launch data, and
      // install/start/open stay behind the fresh-Catalog availability
      // checks.
      const app = validateProductSpaceAppIdentity(rawApp)
      await assertProductSpaceAccountCurrent(app)

      // CAPTURE PHASE — BEFORE any fresh-fetch await: read the Main-owned
      // confirmed binding ONCE and treat it as an immutable snapshot for the
      // rest of this uninstall. No later authority mutation (a concurrent
      // Catalog commit) can influence this comparison baseline.
      const bindingAtEntry = getProductSpaceCatalogAuthorityRecord(app.accountId, app.productSpaceId)
      if (!bindingAtEntry) {
        // Cold-start default-distrust: without a process-trusted binding the
        // uninstall fails closed.
        throw new LocalAppRuntimeError(
          'NOT_AUTHORIZED',
          'No trusted ProductSpace authority binding exists for this App',
        )
      }
      if (bindingAtEntry.catalogRevision !== app.catalogRevision) {
        throw new LocalAppRuntimeError(
          'CATALOG_IDENTITY_DRIFT',
          'The uninstall request references a stale Catalog revision',
        )
      }
      const bindingEntry = bindingAtEntry.entries.find(
        candidate => candidate.catalogEntryId === app.catalogEntryId
          && candidate.artifactInstanceId === app.artifactInstanceId
          && candidate.versionId === app.versionId
          && candidate.version === app.version,
      )
      const bindingTombstone = bindingAtEntry.tombstones.find(
        candidate => candidate.catalogEntryId === app.catalogEntryId
          && candidate.artifactInstanceId === app.artifactInstanceId
          && candidate.versionId === app.versionId
          && candidate.version === app.version,
      )

      // The renderer-sealed identity must match the captured binding BEYOND
      // the bare tuple: the sealed sources and availability are proven
      // against whichever authoritative record (live entry or retained
      // tombstone) backs this identity. A stale page whose row content was
      // silently re-rendered from a different revision cannot launder its
      // request through the tuple check alone.
      const authoritativeRef = bindingEntry ?? bindingTombstone
      if (authoritativeRef) {
        if (
          canonicalIdentitySources(app.sources)
          !== canonicalIdentitySources(authoritativeRef.sources)
        ) {
          throw new LocalAppRuntimeError(
            'CATALOG_IDENTITY_DRIFT',
            'The uninstall request sources drifted from the trusted binding',
          )
        }
        if (app.availability !== authoritativeRef.availability) {
          throw new LocalAppRuntimeError(
            'CATALOG_IDENTITY_DRIFT',
            'The uninstall request availability drifted from the trusted binding',
          )
        }
      }

      // FRESH PHASE — fresh fetch with an EXPLICIT discriminated outcome:
      // the missing verdict carries the already schema-validated fresh
      // Catalog, so the retained-tombstone path proves the fresh revision
      // too. Comparison runs against the CAPTURED binding only (never a
      // post-await re-read of current authority state).
      const outcome = await loadAuthoritativeProductSpaceAppsOutcome([rawApp], {
        driftCode: 'CATALOG_IDENTITY_DRIFT',
      })

      // UNIFIED POST-AWAIT FENCE — before live/missing classification: an
      // account/space switch or sign-out parked behind the fresh fetch must
      // stop the uninstall BEFORE any destructive side effect (the previous
      // design surfaced such changes only AFTER the registry had run).
      await assertProductSpaceAccountCurrent(app)

      // REVISION PROOF — BOTH branches, before ANY registry call: the fresh
      // Catalog revision must equal the pre-await captured binding revision
      // AND the renderer request revision. A revision-only R2 (tuple,
      // sources, availability all unchanged, only the server revision
      // advanced) means the renderer's page predates the current Catalog —
      // the operation must be re-confirmed from a refreshed page, never
      // laundered through identical row content or through a retained
      // tombstone.
      if (
        outcome.catalog.catalogRevision !== bindingAtEntry.catalogRevision
        || outcome.catalog.catalogRevision !== app.catalogRevision
      ) {
        throw new LocalAppRuntimeError(
          'CATALOG_IDENTITY_DRIFT',
          'The fresh Catalog revision drifted from the captured uninstall binding',
        )
      }
      if (outcome.kind === 'live') {
        // Compare the live row against the PRE-AWAIT captured binding: full
        // tuple must match the binding entry, canonical sources must equal
        // the binding sources, and BOTH the binding and the live row must be
        // available. A concurrent authority commit during the fresh fetch
        // cannot influence this comparison.
        const liveRow = outcome.catalog.entries.find(
          candidate => candidate.catalogEntryId === app.catalogEntryId && candidate.kind === 'app',
        ) as (TrustedProductSpaceCatalogEntry & { kind: 'app'; sources: ReadonlyArray<{ kind: string; name?: string; circleId?: string }> }) | undefined
        if (!bindingEntry || !liveRow) {
          throw new LocalAppRuntimeError(
            'CATALOG_IDENTITY_DRIFT',
            'The live Catalog row no longer matches the trusted binding',
          )
        }
        // The live row keeps the shared Catalog shape (version is a nested
        // object); the trusted binding entry carries versionId/version as
        // flattened authority fields.
        const liveTuple = JSON.stringify([
          liveRow.artifactInstanceId, liveRow.version.versionId, liveRow.version.version,
        ])
        const bindingTuple = JSON.stringify([
          bindingEntry.artifactInstanceId, bindingEntry.versionId, bindingEntry.version,
        ])
        if (liveTuple !== bindingTuple) {
          throw new LocalAppRuntimeError(
            'CATALOG_IDENTITY_DRIFT',
            'The live Catalog App tuple drifted from the trusted binding',
          )
        }
        if (bindingEntry.availability !== 'available' || liveRow.availability !== 'available') {
          throw new LocalAppRuntimeError(
            'CATALOG_IDENTITY_DRIFT',
            'The ProductSpace Catalog App is no longer available (availability drift)',
          )
        }
        if (
          canonicalIdentitySources(liveRow.sources)
          !== canonicalIdentitySources(bindingEntry.sources)
        ) {
          throw new LocalAppRuntimeError(
            'CATALOG_IDENTITY_DRIFT',
            'The ProductSpace Catalog App sources changed since the confirmed revalidation',
          )
        }
      } else {
        // Authoritative missing at the SAME revision: the exact retained
        // tombstone must exist in the pre-await captured binding. KIND/tuple
        // drift never lands here (the outcome helper classifies them as
        // live drift); missing without tombstone evidence fails closed.
        if (!bindingTombstone) {
          throw new LocalAppRuntimeError(
            'NOT_AUTHORIZED',
            'Missing entry has no exact retained tombstone in the trusted binding',
          )
        }
      }

      // FINAL ATOMIC SIDE EFFECT — the minimal region from the last fence
      // checks to the registry mutation runs under the global switch mutex:
      // a ProductSpace switch/revoke/account replacement can never insert
      // itself between verification and destruction. All network/credential
      // awaits already completed ABOVE the lock (lock order: the switch lock
      // must never be held across the Admin session lock or network I/O).
      // The checks are synchronous and re-run INSIDE the lock.
      //
      // This block is the FINAL LINEARIZATION POINT and its completion is
      // the uninstall's returned outcome: once the registry mutation and
      // execution unregister succeed here, the RPC MUST resolve truthfully.
      // A revoke queued behind this mutex correctly runs AFTER it and may
      // clear the fence — it can never retroactively turn the completed
      // destructive operation into NOT_AUTHORIZED (the previous trailing
      // async account recheck did exactly that and invited unsafe retries).
      const uninstallIntent = await prepareNativeAppUninstall(app).catch(() => null)
      await runUnderSwitchMutex(async () => {
        assertProductSpaceAppOperationCurrent(app)
        const scope = productSpaceBundleScope(app)
        await getScopedLocalAppRuntimeRegistry().uninstall(scope, options)
        unregisterLocalAppExecutions(scope)
      })
      await finishNativeAppInstallation(getScopedLocalAppRuntimeRegistry(),uninstallIntent).catch(() => {})
    },
  )

  server.handle(
    RPC_CHANNELS.localApps.INSTALL,
    async (ctx, rawRequest: LocalAppCatalogInstallRequest) => {
      if (!rawRequest || typeof rawRequest !== 'object' || !('scope' in rawRequest)) {
        throw new LocalAppRuntimeError(
          'INVALID_REQUEST',
          'An explicit Catalog install scope is required',
        )
      }
      const reference = requireRendererCatalogScope(rawRequest.scope)

      const cached = await requireAuthorizedCatalogApp(reference)
      const {
        app,
        accessMode,
      } = cached
      if (accessMode !== 'online') {
        throw new LocalAppRuntimeError(
          'NOT_AUTHORIZED',
          'Installing or updating organization apps is unavailable while offline',
        )
      }
      if (!app.currentRelease) {
        throw new LocalAppRuntimeError(
          'NOT_AUTHORIZED',
          'The authorized Catalog app has no installable release',
        )
      }
      const fresh = await requireFreshAuthorizedCatalogApp(reference)
      const release = fresh.app.currentRelease
      if (
        !release
        || !app.currentRelease
        || !matchesCatalogRelease(release, app.currentRelease)
      ) {
        throw new LocalAppRuntimeError(
          'RELEASE_CHANGED',
          'The organization app release changed after confirmation',
        )
      }
      if (!matchesConfirmedRelease(
        rawRequest,
        fresh.app,
        fresh.appConfigVersion,
        release,
      )) {
        throw new LocalAppRuntimeError(
          'RELEASE_CHANGED',
          'The authorized Catalog release changed after confirmation',
        )
      }
      if (!normalizeCatalogSemVer(release.version)) {
        throw new LocalAppRuntimeError(
          'INVALID_REQUEST',
          'The authorized Catalog release has an invalid SemVer version',
        )
      }
      const download = await resolveCatalogDownload(reference, release)
      return getScopedLocalAppRuntimeRegistry().install({
        scope: reference,
        version: release.version,
        downloadUrl: download.downloadUrl,
        checksum: download.checksum,
        sizeBytes: download.sizeBytes,
        platform: download.platform ?? hostPlatform(),
        arch: download.arch ?? hostArchitecture(),
      }, { signal: ctx.signal })
    },
  )

  server.handle(
    RPC_CHANNELS.localApps.CANCEL_INSTALL,
    (_ctx, reference: unknown) => withCatalogManagementScope(
      reference,
      scope => getScopedLocalAppRuntimeRegistry().cancelInstall(scope),
    ),
  )

  let localAppStartSequence = 0

  const registryStopQuietly = async (scope: CatalogLocalAppScope): Promise<void> => {
    try {
      await getScopedLocalAppRuntimeRegistry().stop(scope)
    } catch {
      // Best-effort rollback of a superseded start.
    }
  }

  const unregisterLocalAppExecutions = (
    scope: CatalogLocalAppScope,
    options?: { workspaceId?: string | null },
  ): void => {
    for (const execution of listRegisteredProductSpaceExecutions()) {
      if (execution.kind !== 'local_app') continue
      if (execution.scope.productSpaceId !== scope.organizationId) continue
      // A workspace-scoped management operation may only unregister the
      // calling workspace's execution; UNINSTALL removes the whole
      // installation and therefore every workspace's execution record.
      if (
        options?.workspaceId
        && execution.scope.workspaceId !== options.workspaceId
      ) continue
      if (
        execution.scope.subject.kind === 'artifact_instance'
        && execution.scope.subject.artifactInstanceId === scope.catalogAppId
      ) {
        unregisterProductSpaceExecution(execution.scope.executionId)
      }
    }
  }

  const registerLocalAppExecution = async (
    scope: CatalogLocalAppScope,
    name: string,
    workspaceId: string | null,
    trustedAccountId: string,
    runtime?: RuntimeRegistrationHooks,
  ): Promise<string> => {
    const accountId = trustedAccountId
    if (!accountId) {
      throw new LocalAppRuntimeError(
        'NOT_AUTHORIZED',
        'A trusted Admin session is required to start a ProductSpace app',
      )
    }
    if (!workspaceId) {
      // The shared contract requires an immutable accountId+ProductSpace+
      // Workspace scope: an app start without a resolvable caller Workspace
      // can never be attributed, so it is refused instead of placeholder-bound.
      throw new LocalAppRuntimeError(
        'INVALID_REQUEST',
        'The calling window has no Workspace context for this app start',
      )
    }
    const registry = getScopedLocalAppRuntimeRegistry()
    // Every start is a distinct execution with its own immutable scope.
    const executionId = runtime?.executionId
      ?? `local-app:${scope.organizationId}:${scope.catalogAppId}:${Date.now()}-${++localAppStartSequence}`
    // R33-3/R34-3: real owner-scoped status projection. The runtime status
    // is probed asynchronously (isActive), so the last observed lifecycle is
    // cached for the synchronous getStatus provider; a dispatched stop
    // projects 'stopping' until the terminal outcome. The Local App runtime
    // has no waiting_for_network state — its pre-running startup state is
    // 'starting', which projects as 'preparing'.
    let lastObservedStatus: 'preparing' | 'running' = 'running'
    let stopDispatched = false
    // R34 minor: the scope is validated through the shared runtime schema —
    // no double assertions, no malformed identifiers can reach the registry.
    const executionScope = ProductSpaceExecutionScopeSchema.parse({
      contractVersion: PRODUCT_SPACE_CONTRACT_VERSION,
      executionId,
      accountId,
      productSpaceId: scope.organizationId,
      workspaceId,
      subject: runtime?.subject ?? {
        kind: 'artifact_instance',
        artifactType: 'app',
        artifactInstanceId: scope.catalogAppId,
        versionId: scope.catalogAppId,
        version: name,
      },
    })
    const execution: RegisteredProductSpaceExecution = {
      scope: executionScope,
      kind: 'local_app',
      name,
      ref: executionId,
      generation: 0,
      isActive: async () => {
        // ProductSpace exact runtimes report GENERATION-EXACT liveness from
        // the coordinator's active runtime; the artifact-scoped status probe
        // cannot see per-version process namespaces.
        if (runtime?.isActiveExact) return runtime.isActiveExact()
        try {
          const status = await registry.getRuntimeStatus(scope)
          // R34-3: 'starting' is a genuine non-terminal startup state — a
          // preparing App must stay registered, visible to LIST/PREPARE and
          // blocking switches exactly like a running one. Only a terminal
          // runtime status (stopped/broken/not_installed/...) ends the
          // execution; the probe failure branch below stays fail-closed.
          lastObservedStatus = status.status === 'running' ? 'running' : 'preparing'
          return status.status === 'running' || status.status === 'starting'
        } catch {
          // Liveness probe failure fails closed: treat as still active.
          return true
        }
      },
      getStatus: () => (stopDispatched ? 'stopping' : lastObservedStatus),
      stop: runtime?.stop ?? (async () => {
        stopDispatched = true
        try {
          await registry.stop(scope)
          return 'stopped'
        } catch {
          return 'failed'
        }
      }),
    }
    try {
      registerProductSpaceExecution(execution)
    } catch (error) {
      // Registration failure must not leave an unregistered running runtime:
      // revoke first via the coordinator, then stop the exact generation.
      if (runtime) await throwOriginalAfterRollback(error, runtime.rollback())
      else await registry.stop(scope).catch(() => {})
      throw error
    }
    return executionId
  }

  // Every entry that can reach running/preparing shares this atomic
  // start-and-register path.
  const startAndRegisterLocalApp = async (
    scope: CatalogLocalAppScope,
    startRuntime: () => Promise<{
      url?: string
      version: string
      appId?: string
      runtimeKind?: 'python' | 'js' | 'static'
      runtimeGeneration?: number
      scopeGeneration?: number
    }>,
    workspaceId: string | null,
    runtime?: RuntimeRegistrationHooks,
  ) => {
    // GLOBAL LOCK ORDER: capture the trusted-start gate (resolves the
    // trusted Admin account) BEFORE the switch lock — the Admin session
    // lock must never be acquired while holding the switch lock, because
    // account replacement holds the Admin lock while revoking the fence
    // through the switch lock.
    const gate = await captureTrustedStartGate()
    if (!gate) {
      throw new LocalAppRuntimeError(
        'PRODUCT_SPACE_CONTEXT_REQUIRED',
        'The committed ProductSpace belongs to a different account',
      )
    }
    // Runs under the same mutex as PREPARE_SWITCH/COMMIT_SWITCH: a switch
    // transaction cannot interleave with a starting app, and the app cannot
    // slip past a switch that begins while its runtime boots. The critical
    // section is all in-memory: the shared trusted-start gate (mirror
    // account, account generation, transition epoch, account-bound fence)
    // and fence checks never acquire the Admin session lock.
    return runUnderSwitchMutex(async () => {
      const activeProductSpaceId = getRuntimeActiveProductSpace()
      if (!activeProductSpaceId || isRuntimeOfflineReadOnly()) {
        throw new LocalAppRuntimeError(
          'PRODUCT_SPACE_CONTEXT_REQUIRED',
          'No committed ProductSpace is active on this device',
        )
      }
      // R32-3: a read_only-restricted space starts no Local App work.
      if (isRuntimeProductSpaceRestricted(activeProductSpaceId)) {
        throw new LocalAppRuntimeError(
          'PRODUCT_SPACE_CONTEXT_REQUIRED',
          'The ProductSpace is restricted to read-only access',
        )
      }
      // A fence committed for another (replaced) account is never startable,
      // and a concurrent account transition fails the start closed.
      if (!isTrustedStartGateCurrent(gate)) {
        throw new LocalAppRuntimeError(
          'PRODUCT_SPACE_CONTEXT_REQUIRED',
          'The committed ProductSpace belongs to a different account',
        )
      }
      if (isSwitchInProgress()) {
        throw new LocalAppRuntimeError(
          'SWITCH_IN_PROGRESS',
          'Apps cannot start while a ProductSpace switch is being committed',
        )
      }
      assertScopeInsideActiveProductSpace(scope)
      const result = await startRuntime()

      // Re-verify under the lock after the runtime booted: if a switch or an
      // account replacement began while the start was in flight, the runtime
      // is stopped again and never registered — no orphan execution of the
      // origin space or the replaced account survives.
      if (
        isSwitchInProgress()
        || getRuntimeActiveProductSpace() !== scope.organizationId
        || !isTrustedStartGateCurrent(gate)
      ) {
        // Revoke before stop: the coordinator tears the just-started runtime
        // down (capability/Run/execution/projection) with the exact stop.
        const fenceError = new LocalAppRuntimeError(
          'SWITCH_IN_PROGRESS',
          'A ProductSpace switch superseded this start',
        )
        if (runtime) {
          await throwOriginalAfterRollback(fenceError, runtime.rollback())
        }
        await registryStopQuietly(scope)
        throw fenceError
      }
      await registerLocalAppExecution(scope, result.version, workspaceId, gate.accountId, runtime)
      runtime?.publishUiBinding?.(result.url)
      return result
    })
  }

  /** Legacy caches cannot grant ProductSpace execution or reveal cached URLs.
   * Re-read current scope/catalog even when an older disk schema erased identity.
   * A recognized artifact uses the same paid admission + server resolve as the
   * canonical path, then asks the consumer to send its full runtime identity.
   */
  const requireLegacyLaunchAdmission = async (scope: CatalogLocalAppScope, app: CatalogApp) => {
    // Trusted historical identity restricts a row even if an old schema erased
    // its marker and the fresh Catalog no longer contains the artifact.
    const record = getProductSpaceCatalogAuthorityRecord(scope.accountId, scope.organizationId)
    const knownArtifact = [...(record?.entries ?? []), ...(record?.tombstones ?? [])].some(entry =>
      entry.artifactInstanceId === app.id || entry.catalogEntryId === app.id)
    const marked = Boolean(knownArtifact || app.artifactInstanceId || app.catalogEntryId || app.catalogVersion || app.deliveryMode === 'resolve_launch')
    if (getAppCatalogAccessMode(scope.accountId, scope.organizationId) === 'offline') {
      if (marked || getRuntimeActiveProductSpaceKind() === 'personal') {
        throw new LocalAppRuntimeError('NOT_AUTHORIZED', 'Current ProductSpace admission requires online verification')
      }
      return
    }
    const tokens = await getCredentialManager().getAdminTokens()
    const adminUrl = getAdminUrl()
    if (!tokens || tokens.userId !== scope.accountId || !adminUrl) {
      throw new LocalAppRuntimeError('NOT_AUTHORIZED', 'The current authorization session is unavailable')
    }
    const generation = getRuntimeFenceGeneration()
    const client = new AdminClient(adminUrl)
    const list = await client.listProductSpaces(tokens.accessToken)
    const context = list.productSpaces.find(space => space.id === scope.organizationId)
    if (!context || context.accessMode !== 'active') {
      throw new LocalAppRuntimeError('NOT_AUTHORIZED', 'The requested ProductSpace is not active')
    }
    const fresh = await client.getProductSpaceCatalog(tokens.accessToken, context)
    if ('notModified' in fresh) throw new LocalAppRuntimeError('NOT_AUTHORIZED', 'A fresh ProductSpace Catalog is required')
    const entry = fresh.entries.find(candidate => candidate.kind === 'app' && (
      candidate.artifactInstanceId === (app.artifactInstanceId ?? app.id)
      || candidate.catalogEntryId === (app.catalogEntryId ?? app.id)
    ))
    assertScopeInsideActiveProductSpace(scope)
    if (generation !== getRuntimeFenceGeneration() || !isRuntimeFenceBoundToAccount(scope.accountId)) {
      throw new LocalAppRuntimeError('NOT_AUTHORIZED', 'ProductSpace changed during admission')
    }
    if (entry) {
      const assertEntitlement = await requireCircleAppAdmission(client, tokens.accessToken, entry)
      if (entry.availability !== 'available') throw new LocalAppRuntimeError('NOT_AUTHORIZED', 'The artifact is unavailable')
      await client.resolveProductSpaceLaunch(tokens.accessToken, context, fresh, entry.catalogEntryId, {
        platform: process.platform as 'darwin' | 'win32' | 'linux', arch: process.arch as 'arm64' | 'x64',
      })
      assertEntitlement()
      throw new LocalAppRuntimeError('INVALID_REQUEST', 'ProductSpace Apps require a full runtime identity request')
    }
    if (marked || context.kind === 'personal') {
      throw new LocalAppRuntimeError('INVALID_REQUEST', 'ProductSpace Apps require fresh full identity admission')
    }
  }

  const startCatalogApp = (ctx: { webContentsId?: number | null }, scope: CatalogLocalAppScope) => {
    return (async () => {
      const { app, accessMode } = await requireAuthorizedCatalogApp(scope)
      await requireLegacyLaunchAdmission(scope, app)
      const registry = getScopedLocalAppRuntimeRegistry()
      if (accessMode === 'offline' && !await registry.isInstalledAndReady(scope)) {
        throw new LocalAppRuntimeError(
          'NOT_AUTHORIZED',
          'Only installed and prepared organization apps can start while offline',
        )
      }
      if (accessMode === 'online') {
        await requireFreshAuthorizedCatalogApp(scope)
      }
      return startAndRegisterLocalApp(scope, () => registry.start(scope), callerWorkspaceId(ctx))
    })()
  }

  /**
   * Derives the authoritative App identity from a FRESH Catalog read.
   * Main never trusts renderer identity: the entry is located by the
   * runtime tuple, its raw availability must be 'available', and the
   * derived identity carries the fresh revision/sources.
   */
  const fetchAuthoritativeProductSpaceApp = async (
    identity: ProductSpaceAppRuntimeIdentity,
    requestedEntryId?: string,
  ): Promise<{ app: ProductSpaceAppIdentity; assertEntitlement: () => void }> => {
    const prior = capturePriorAppBinding(identity, requestedEntryId)
    assertProductSpaceAppOperationCurrent({
      ...identity,
      catalogEntryId: '' as ProductSpaceAppIdentity['catalogEntryId'],
      catalogRevision: '',
      sources: [],
      availability: 'available',
    })
    const tokens = await getCredentialManager().getAdminTokens()
    if (!tokens || tokens.userId !== identity.accountId) {
      throw new LocalAppRuntimeError(
        'NOT_AUTHORIZED',
        'ProductSpace App runtime belongs to another or signed-out account',
      )
    }
    const adminUrl = getAdminUrl()
    if (!adminUrl) {
      throw new LocalAppRuntimeError('NOT_AUTHORIZED', 'Polo Admin is not configured')
    }
    const client = new AdminClient(adminUrl)
    const list = await client.listProductSpaces(tokens.accessToken)
    const context = list.productSpaces.find(space => space.id === identity.productSpaceId)
    if (!context || context.accessMode !== 'active') {
      throw new LocalAppRuntimeError(
        'NOT_AUTHORIZED',
        'The requested ProductSpace is not active',
      )
    }
    const catalog = await client.getProductSpaceCatalog(tokens.accessToken, context)
    if ('notModified' in catalog) {
      throw new LocalAppRuntimeError(
        'NOT_AUTHORIZED',
        'A fresh ProductSpace Catalog is required to start an App runtime',
      )
    }
    const entry = catalog.entries.find(candidate =>
      candidate.kind === 'app'
      && candidate.artifactInstanceId === identity.artifactInstanceId
      && candidate.version.versionId === identity.versionId
      && candidate.version.version === identity.version) as
      | (Extract<TrustedProductSpaceCatalogEntry, { kind: 'app' }> & {
        sources: ProductSpaceAppIdentity['sources']
        availability: 'available' | 'unavailable' | 'blocked' | 'withdrawn'
      })
      | undefined
    if (!entry) {
      await explainMissingCircleAdmission(client, tokens.accessToken, identity, prior)
      throw new LocalAppRuntimeError(
        'CATALOG_ENTRY_MISSING',
        'The ProductSpace Catalog no longer lists this App version',
      )
    }
    if (entry.availability !== 'available') {
      throw new LocalAppRuntimeError(
        'APP_UNAVAILABLE',
        'This ProductSpace App is not available to launch',
      )
    }
    const assertEntitlement = await requireCircleAppAdmission(client, tokens.accessToken, entry)
    await assertProductSpaceAccountCurrent({ ...identity, catalogEntryId: entry.catalogEntryId, catalogRevision: catalog.catalogRevision, sources: entry.sources, availability: entry.availability })
    let launch: Awaited<ReturnType<AdminClient['resolveProductSpaceLaunch']>>
    try {
      launch = await client.resolveProductSpaceLaunch(
        tokens.accessToken,
        context,
        catalog,
        entry.catalogEntryId,
        { platform: hostPlatform(), arch: hostArchitecture() },
      )
    } catch (error) {
      if (
        error
        && typeof error === 'object'
        && ['FORBIDDEN', 'MEMBERSHIP_REMOVED', 'ARTIFACT_ACCESS_DENIED']
          .includes(String((error as { errorCode?: unknown }).errorCode))
      ) {
        throw new LocalAppRuntimeError(
          'REMOTE_FORBIDDEN',
          'The server denied this ProductSpace App launch',
          { cause: error },
        )
      }
      throw error
    }
    const app: ProductSpaceAppIdentity = {
      accountId: identity.accountId,
      productSpaceId: identity.productSpaceId,
      catalogEntryId: entry.catalogEntryId,
      artifactInstanceId: identity.artifactInstanceId,
      versionId: identity.versionId,
      version: identity.version,
      catalogRevision: catalog.catalogRevision,
      sources: entry.sources,
      availability: entry.availability,
    }
    await assertProductSpaceAccountCurrent(app)
    assertProductSpaceLaunchIdentity(launch, app)
    assertEntitlement()
    return { app, assertEntitlement }
  }

  /**
   * Trusted ProductSpace runtime START: fresh-Catalog identity derivation
   * (fail-closed on missing/drift/unavailable), single-instance replacement
   * of any prior generation of the same runtime identity, gateway-first
   * capability signing inside the exact-version start, generation-safe
   * execution registration and active projection publish.
   */
  const startProductSpaceRuntime = async (
    ctx: { webContentsId?: number | null },
    rawApp: unknown,
    options: { trustDerivedIdentityOnly?: boolean } = {},
  ): Promise<ProductSpaceAppRuntimeStartResult> => {
    const requested = validateProductSpaceAppIdentity(rawApp)
    // The trusted caller Workspace is resolved and verified BEFORE anything
    // else: no gateway, capability, process or Admin call may exist without
    // a non-empty, existing Workspace ownership.
    const workspaceId = callerWorkspaceId(ctx)
    if (!workspaceId) {
      throw new LocalAppRuntimeError(
        'INVALID_REQUEST',
        'The calling window has no Workspace context for this app start',
      )
    }
    if (!getWorkspaceByNameOrId(workspaceId)) {
      throw new LocalAppRuntimeError(
        'INVALID_REQUEST',
        'The calling window Workspace does not exist',
      )
    }
    const runtimeIdentity: ProductSpaceAppRuntimeIdentity = {
      accountId: requested.accountId,
      productSpaceId: requested.productSpaceId,
      artifactInstanceId: requested.artifactInstanceId,
      versionId: requested.versionId,
      version: requested.version,
    }
    // Fresh-Catalog re-verification BEFORE the switch mutex (network I/O
    // never runs under the lock); the mutex fence re-checks afterwards.
    const { app, assertEntitlement } = await fetchAuthoritativeProductSpaceApp(runtimeIdentity, options.trustDerivedIdentityOnly ? undefined : requested.catalogEntryId)
    if (
      !options.trustDerivedIdentityOnly
      && (
        requested.catalogEntryId !== app.catalogEntryId
        || requested.catalogRevision !== app.catalogRevision
        || requested.availability !== app.availability
        || canonicalIdentitySources(requested.sources) !== canonicalIdentitySources(app.sources)
      )
    ) {
      throw new LocalAppRuntimeError(
        'CATALOG_IDENTITY_DRIFT',
        'The start request identity drifted from the authoritative Catalog',
      )
    }
    const scope = productSpaceBundleScope(app)
    assertEntitlement()
    const registry = getScopedLocalAppRuntimeRegistry()
    const coordinator = getLocalAppRuntimeCoordinator()
    const identityKey = createProductSpaceAppRuntimeIdentityKey(runtimeIdentity)
    const executionId = `local-app:${scope.organizationId}:${scope.catalogAppId}:${Date.now()}-${++localAppStartSequence}`
    let signedCapability: number | undefined
    let startedRuntimeGeneration: number | undefined
    /**
     * The ONLY post-spawn rollback entry (idempotent): coordinator teardown
     * (revoke → abort → bounded cleanup → exact-generation stop → CAS clear)
     * when the runtime registered; otherwise revoke the just-signed
     * capability before any exact stop — never stop-before-revoke. A
     * pre-spawn rollback (no capability issued, no runtime generation
     * started) is a side-effect-free completion: a ProductSpace START must
     * never touch the legacy artifact-scoped namespace, and with no exact
     * generation there is nothing to stop.
     */
    let rollbackStarted: Promise<void> | undefined
    const rollbackRuntime = (): Promise<void> => {
      if (rollbackStarted) return rollbackStarted
      rollbackStarted = (async (): Promise<void> => {
        const active = startedRuntimeGeneration !== undefined
          ? coordinator.getActiveRuntimeByExecution(executionId)
          : undefined
        if (active) {
          // The aggregated process-stop failure must surface: never swallow
          // stopExact here. The teardown RECORDS (never throws) the stop
          // failure and the guard resolves THIS boundary with the SAME
          // immutable outcome, so consumption is race-free — the START
          // boundary exits (the registration/fence helper and the single
          // catch) then surface the stable STOP_FAILED carrying BOTH the
          // original failure and the rollback stop failure.
          const outcome = await coordinator.teardownRuntime(active, 'cancelled', async () => {
            await registry.stopExact(scope, active.runtimeGeneration)
          })
          const consumed = coordinator.consumeTeardownOutcome(outcome)
          if (!consumed.ok) {
            throw normalizeStopFailure(consumed.stopFailure)
          }
          return
        }
        if (signedCapability !== undefined) {
          coordinator.revokeSignedCapability(signedCapability)
        }
        if (startedRuntimeGeneration !== undefined) {
          // Generation-aware fallback: the exact version process lives in a
          // version-namespaced id — a legacy artifact-scoped stop would miss
          // it and leak the running process. The rejection is NEVER
          // swallowed: the START boundary aggregates it with the original
          // failure so callers can tell a fully rolled-back registration
          // failure from one whose version-namespaced process still lives.
          await registry.stopExact(scope, startedRuntimeGeneration)
          return
        }
        // Pre-spawn failure: nothing was signed, nothing spawned, nothing to
        // stop — the rollback completes without any registry namespace call.
      })()
      return rollbackStarted
    }
    let start: {
      url?: string
      version: string
      appId?: string
      runtimeKind?: 'python' | 'js' | 'static'
      runtimeGeneration?: number
      scopeGeneration?: number
    }
    try {
      start = await startAndRegisterLocalApp(
      scope,
      async () => {
        assertEntitlement()
        // INSIDE the switch mutex — cross-Workspace single-instance
        // replacement CAS: the prior generation of the same runtime identity
        // is looked up, fully torn down (capability/Run/execution/projection)
        // and stopped before B starts. Concurrent STARTs serialize here, so
        // the loser can never bypass the winner's cleanup via the manager.
        const existing = coordinator.getActiveRuntime(runtimeIdentity)
        if (existing) {
          const outcome = await coordinator.teardownRuntime(existing, 'cancelled', async () => {
            // Propagate (normalized): the successor must never spawn while
            // the previous generation's process may still be alive.
            try {
              await registry.stopExact(scope, existing.runtimeGeneration)
            } catch (error) {
              throw normalizeStopFailure(error)
            }
          })
          // The teardown RECORDS (never throws) the stop failure and the
          // guard resolves THIS boundary with the SAME immutable outcome:
          // consume it race-free and judge failure by the outcome's `ok`
          // discriminant (never by the error value) — a failed old-generation
          // stop must fail the replacement closed with STOP_FAILED BEFORE any
          // gateway reopen or successor spawn, even when the failure value is
          // `undefined` (Promise.reject(undefined)) or a concurrent
          // consumer-less teardown (expiry/scope/account) drained the
          // retained record first. The registry-side old-generation ownership
          // stays intact as the retry/diagnostic fallback.
          const consumed = coordinator.consumeTeardownOutcome(outcome)
          if (!consumed.ok) {
            throw normalizeStopFailure(consumed.stopFailure)
          }
        }
        // Gateway-first: a listen failure fails closed before any spawn.
        assertEntitlement()
        await coordinator.ensureGateway()
        assertEntitlement()
        const result = await registry.startExact(scope, app.version, {
          runtimeKey: identityKey,
          versionId: app.versionId,
          processEnvironment: ({ runtimeKind, runtimeGeneration, scopeGeneration }) => {
            assertEntitlement()
            const signing = coordinator.signCapability({
              identity: runtimeIdentity,
              workspaceId,
              executionId,
              runtimeKind,
              runtimeGeneration,
              scopeGeneration,
            })
            signedCapability = signing.capabilityGeneration
            // PROVISIONAL registration (spawn-time): the just-signed token is
            // valid the moment the process reads its environment, so the
            // runtime must be registered BEFORE the process can call — the
            // running projection is only published after the health gate.
            startedRuntimeGeneration = runtimeGeneration
            coordinator.registerActiveRuntime({
              identity: runtimeIdentity,
              executionId,
              runtimeGeneration,
              scopeGeneration,
              workspaceId,
              runtimeKind,
              capabilityGeneration: signedCapability,
            })
            return { env: signing.environment, sensitiveValues: signing.sensitiveValues }
          },
        })
        startedRuntimeGeneration = result.runtimeGeneration
        assertEntitlement()
        if (result.runtimeKind === 'static') {
          // Static browser capability remains Main-only; no token/env enters the page.
          startedRuntimeGeneration = result.runtimeGeneration
          try {
            signedCapability = coordinator.issueBrowserCapability({ identity: runtimeIdentity, executionId, workspaceId, runtimeKind: 'static', runtimeGeneration: result.runtimeGeneration, scopeGeneration: result.scopeGeneration })
            coordinator.registerActiveRuntime({
              capabilityGeneration: signedCapability,
              identity: runtimeIdentity,
              executionId,
              runtimeGeneration: result.runtimeGeneration,
              scopeGeneration: result.scopeGeneration,
              workspaceId,
              runtimeKind: 'static',
            })
          } catch (error) {
            // Rollback PRIMITIVES only (never a second aggregation): the
            // single START-boundary exit below surfaces both the original
            // registration failure and any rollback stop failure.
            await rollbackRuntime().catch(() => {})
            throw error
          }
        }
        assertEntitlement()
        getAppRuntimeCenter().publish({
          identityKey,
          identity: runtimeIdentity,
          workspaceId,
          executionId,
          runtimeGeneration: result.runtimeGeneration,
          scopeGeneration: result.scopeGeneration,
          runtimeKind: result.runtimeKind,
          status: 'running',
        }, result.runtimeGeneration)
        return result
      },
      workspaceId,
      {
        executionId,
        publishUiBinding: url => {
          if (!url || !ctx.webContentsId) return
          const active = coordinator.getActiveRuntimeByExecution(executionId)
          if (!active || active.controller.signal.aborted) throw new Error('SDK runtime unavailable')
          getAppSdkBridge().registerLaunch(ctx.webContentsId, active, url)
        },
        subject: {
          kind: 'artifact_instance' as const,
          artifactType: 'app' as const,
          artifactInstanceId: app.artifactInstanceId,
          versionId: app.versionId,
          version: app.version,
        },
        stop: async () => {
          await rollbackRuntime()
          return 'stopped'
        },
        rollback: rollbackRuntime,
        isActiveExact: () => {
          if (startedRuntimeGeneration === undefined) return false
          const active = coordinator.getActiveRuntimeByExecution(executionId)
          return Boolean(
            active && active.runtimeGeneration === startedRuntimeGeneration,
          )
        },
      },
    )
    } catch (error) {
      // A superseded or failed registration must not leave coordinator
      // runtime/capability/projection state behind. The SINGLE aggregation
      // exit: the rollback primitives already ran (idempotent guard); if the
      // generation-aware stop failed, surface the stable STOP_FAILED with
      // BOTH the original failure and the rollback stop failure. When the
      // registration/fence exits already composed that STOP_FAILED (it
      // carries details.cause.original), rethrow it unchanged — the
      // idempotent rollback re-rejects with the same settled failure and
      // must never be double-wrapped.
      if (
        error instanceof LocalAppRuntimeError
        && error.code === 'STOP_FAILED'
        && (error.details?.cause as { original?: unknown } | undefined)?.original
          !== undefined
      ) {
        throw error
      }
      let rollbackStopFailure: { message?: string } | undefined
      try {
        await rollbackRuntime()
      } catch (rollbackError) {
        rollbackStopFailure = {
          message: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
        }
      }
      if (rollbackStopFailure !== undefined) {
        const originalInfo = error instanceof LocalAppRuntimeError
          ? { code: error.code, message: error.message }
          : { message: error instanceof Error ? error.message : String(error) }
        throw new LocalAppRuntimeError(
          'STOP_FAILED',
          'Failed to stop the exact runtime generation',
          { cause: { original: originalInfo, rollback: rollbackStopFailure } },
        )
      }
      throw error
    }
    return {
      appId: start.appId ?? scope.catalogAppId,
      version: start.version,
      executionId,
      runtimeGeneration: start.runtimeGeneration ?? 0,
      scopeGeneration: start.scopeGeneration ?? 0,
      runtimeKind: start.runtimeKind ?? 'static',
      uiUrl: start.url,
      platformApi: { status: 'available' as const, transport: start.runtimeKind === 'static' ? 'browser_bridge' as const : 'process_http' as const },
    }
  }

  /**
   * Validates and resolves one ProductSpace runtime handle (strict
   * executionId + expectedRuntimeGeneration), generation-CAS checks against
   * the coordinator's active runtime, projects the owning scope and runs the
   * unified fail-closed teardown. STOP returns the projected status; RESTART
   * re-runs the authoritative exact-version START afterwards.
   */
  const teardownProductSpaceRuntimeHandle = async (
    rawHandle: unknown,
  ): Promise<{
    identity: ProductSpaceAppRuntimeIdentity
    scope: CatalogLocalAppScope
  }> => {
    const handle = rawHandle as {
      executionId?: unknown
      expectedRuntimeGeneration?: unknown
    }
    if (
      typeof handle?.executionId !== 'string'
      || !Number.isSafeInteger(handle.expectedRuntimeGeneration)
    ) {
      throw new LocalAppRuntimeError(
        'INVALID_REQUEST',
        'A ProductSpace runtime handle requires executionId and expectedRuntimeGeneration',
      )
    }
    const coordinator = getLocalAppRuntimeCoordinator()
    const runtime = coordinator.getActiveRuntimeByExecution(handle.executionId)
    if (!runtime || runtime.runtimeGeneration !== handle.expectedRuntimeGeneration) {
      throw new LocalAppRuntimeError(
        'STALE_RUNTIME_GENERATION',
        'This runtime generation is no longer current',
      )
    }
    const identity = runtime.identity
    const scope: CatalogLocalAppScope = {
      kind: 'catalog',
      accountId: identity.accountId,
      organizationId: identity.productSpaceId,
      catalogAppId: identity.artifactInstanceId,
    }
    assertScopeInsideActiveProductSpace(scope)
    const outcome = await coordinator.teardownRuntime(runtime, 'cancelled', async () => {
      try {
        await getScopedLocalAppRuntimeRegistry()
          .stopExact(scope, handle.expectedRuntimeGeneration as number)
      } catch (error) {
        // Surface ANY failed generation-bound stop as the stable
        // STOP_FAILED (original code/message preserved in details.cause).
        throw normalizeStopFailure(error)
      }
    })
    // The recorded (never thrown) rollback stop failure travels on the
    // SHARED teardown outcome: this explicit STOP/RESTART boundary owns the
    // consumption race-free and judges failure by the outcome's `ok`
    // discriminant (never by the error value) — even when a concurrent
    // consumer-less teardown (expiry/scope/account/shutdown) drained the
    // retained record first, or the failure value itself is `undefined`
    // (Promise.reject(undefined)), the stop still fails this operation
    // closed.
    const consumed = coordinator.consumeTeardownOutcome(outcome)
    if (!consumed.ok) {
      throw normalizeStopFailure(consumed.stopFailure)
    }
    return { identity, scope }
  }

  /** Generation-CAS stop for a ProductSpace runtime execution handle. */
  const stopProductSpaceRuntime = async (
    rawHandle: unknown,
  ): Promise<LocalAppRuntimeStatus> => {
    const { identity, scope } = await teardownProductSpaceRuntimeHandle(rawHandle)
    return {
      appId: scope.catalogAppId,
      scope,
      status: 'stopped',
      currentVersion: identity.version,
    }
  }

  /** Restart: stop the exact generation, then re-run the authoritative START. */
  const restartProductSpaceRuntime = async (
    ctx: { webContentsId?: number | null },
    rawHandle: unknown,
  ): Promise<ProductSpaceAppRuntimeStartResult> => {
    const { identity } = await teardownProductSpaceRuntimeHandle(rawHandle)
    return startProductSpaceRuntime(ctx, {
      ...identity,
      // Placeholder validation-only fields: with trustDerivedIdentityOnly the
      // authoritative identity is re-derived from a fresh Catalog anyway.
      catalogEntryId: 'revalidated-against-fresh-catalog',
      catalogRevision: 'revalidated-against-fresh-catalog',
      sources: [{ kind: 'restart', name: null, circleId: null }],
      availability: 'available',
    } satisfies ProductSpaceAppIdentity, { trustDerivedIdentityOnly: true })
  }

  server.handle(RPC_CHANNELS.localApps.START, (ctx, reference: unknown) => {
    // Strict discriminator union: legacy scope-only requests stay isolated
    // from ProductSpace runtime requests, which carry the full identity.
    if (isProductSpaceRuntimeRequest(reference)) {
      const request = reference as Extract<
        LocalAppLifecycleRequest,
        { kind: 'product_space_runtime_start' }
      >
      if (request.kind !== 'product_space_runtime_start') {
        throw new LocalAppRuntimeError(
          'INVALID_REQUEST',
          'START requires a ProductSpace runtime identity request',
        )
      }
      return startProductSpaceRuntime(ctx, request.app)
    }
    return withCatalogScope(
      reference,
      scope => startCatalogApp(ctx, scope),
    )
  })

  server.handle(RPC_CHANNELS.localApps.STOP, (ctx, reference: unknown) => {
    if (isProductSpaceRuntimeRequest(reference)) {
      const request = reference as Extract<
        LocalAppLifecycleRequest,
        { kind: 'product_space_runtime_handle' }
      >
      if (request.kind !== 'product_space_runtime_handle') {
        throw new LocalAppRuntimeError(
          'INVALID_REQUEST',
          'STOP requires a ProductSpace runtime handle request',
        )
      }
      return stopProductSpaceRuntime(request)
    }
    return withCatalogManagementScope(
      reference,
      async (scope, catalogReference) => {
        const status = await getScopedLocalAppRuntimeRegistry().stop(scope)
        // Only the calling workspace's execution record dies with this stop.
        unregisterLocalAppExecutions(scope, { workspaceId: callerWorkspaceId(ctx) })
        return projectLocalAppStatusForCatalogAccess(
          status,
          catalogReference.canAccessDeliveryMetadata
            && canAccessCatalogDeliveryMetadata(scope),
        )
      },
    )
  })

  server.handle(RPC_CHANNELS.localApps.RESTART, (ctx, reference: unknown) => {
    if (isProductSpaceRuntimeRequest(reference)) {
      const request = reference as Extract<
        LocalAppLifecycleRequest,
        { kind: 'product_space_runtime_handle' }
      >
      if (request.kind !== 'product_space_runtime_handle') {
        throw new LocalAppRuntimeError(
          'INVALID_REQUEST',
          'RESTART requires a ProductSpace runtime handle request',
        )
      }
      return restartProductSpaceRuntime(ctx, request)
    }
    return withCatalogScope(
      reference,
      async scope => {
        const { app, accessMode } = await requireAuthorizedCatalogApp(scope)
        await requireLegacyLaunchAdmission(scope, app)
        if (accessMode === 'online') await requireFreshAuthorizedCatalogApp(scope)
        const registry = getScopedLocalAppRuntimeRegistry()
        if (accessMode === 'offline' && !await registry.isInstalledAndReady(scope)) {
          throw new LocalAppRuntimeError(
            'NOT_AUTHORIZED',
            'Only installed and prepared organization apps can restart while offline',
          )
        }
        unregisterLocalAppExecutions(scope, { workspaceId: callerWorkspaceId(ctx) })
        return startAndRegisterLocalApp(scope, () => registry.restart(scope), callerWorkspaceId(ctx))
      },
    )
  })

  server.handle(
    RPC_CHANNELS.localApps.UNINSTALL,
    (_ctx, reference: unknown, options?: LocalAppUninstallOptions) =>
      withCatalogManagementScope(
        reference,
        async scope => {
          const result = await getScopedLocalAppRuntimeRegistry()
            .uninstall(scope, options)
          unregisterLocalAppExecutions(scope)
          return result
        },
      ),
  )

  server.handle(
    RPC_CHANNELS.localApps.SET_AVAILABLE_RELEASE,
    (_ctx, reference: unknown, _requestedRelease: LocalAppAvailableRelease | null) =>
      withCatalogScope(
        reference,
        async scope => {
          const { app } = await requireAuthorizedCatalogApp(scope)
          const registry = getScopedLocalAppRuntimeRegistry()
          const status = await registry.getRuntimeStatus(scope)
          if (!status.currentVersion) return status
          const availableVersion = app.currentRelease
            ? normalizeCatalogSemVer(app.currentRelease.version)
            : null
          const installedVersion = normalizeCatalogSemVer(status.currentVersion)
          if (
            (app.currentRelease && !availableVersion)
            || !installedVersion
          ) {
            // Keep the last trusted update metadata instead of accepting a
            // renderer-requested clear when either side is invalid.
            return { ...status, versionError: 'invalid_semver' }
          }
          const release = app.currentRelease
            && availableVersion
            && compareCatalogSemVer(availableVersion, installedVersion) === 1
            ? app.currentRelease
            : null
          return registry.setAvailableRelease(scope, release)
        },
      ),
  )

  server.handle(
    RPC_CHANNELS.localApps.GET_INSTALLED_APPS,
    (_ctx, reference: unknown) => withCatalogManagementScope(
      reference,
      async (scope, catalogReference) => {
        const statuses = await getScopedLocalAppRuntimeRegistry()
          .getInstalledApps(scope)
        const canAccessDeliveryMetadata = (
          catalogReference.canAccessDeliveryMetadata
          && canAccessCatalogDeliveryMetadata(scope)
        )
        return statuses.map(status => projectLocalAppStatusForCatalogAccess(
          status,
          canAccessDeliveryMetadata,
        ))
      },
    ),
  )

  server.handle(
    RPC_CHANNELS.localApps.GET_RUNTIME_STATUS,
    (_ctx, reference: unknown) => withCatalogManagementScope(
      reference,
      async (scope, catalogReference) =>
        projectLocalAppStatusForCatalogAccess(
          await getScopedLocalAppRuntimeRegistry().getRuntimeStatus(scope),
          catalogReference.canAccessDeliveryMetadata
            && canAccessCatalogDeliveryMetadata(scope),
        ),
    ),
  )

  server.handle(
    RPC_CHANNELS.localApps.GET_RUNTIME_STATUSES,
    async (_ctx, rawRequest: LocalAppBatchStatusRequest) => {
      if (
        !rawRequest
        || typeof rawRequest !== 'object'
        || !Array.isArray(rawRequest.scopes)
        || rawRequest.scopes.length > MAX_CATALOG_STATUS_SCOPES
      ) {
        throw new LocalAppRuntimeError(
          'INVALID_REQUEST',
          `At most ${MAX_CATALOG_STATUS_SCOPES} catalog app scopes may be queried`,
        )
      }
      if (rawRequest.scopes.length === 0) return []

      const scopes = rawRequest.scopes.map(requireRendererCatalogScope)
      const first = scopes[0]!
      await requireTrustedCatalogAccount(first)
      if (scopes.some(scope => (
        scope.accountId !== first.accountId
        || scope.organizationId !== first.organizationId
      ))) {
        throw new LocalAppRuntimeError(
          'INVALID_REQUEST',
          'A batch status request must target one account and organization',
        )
      }

      // Deliberately one cache read for the entire 10,000-item batch.
      const catalog = getCachedAppCatalog(first.accountId, first.organizationId)
      if (!catalog) {
        throw new LocalAppRuntimeError(
          'NOT_AUTHORIZED',
          'Catalog data is unavailable for this account and organization',
        )
      }
      const localApps = new Map(getAppCatalogApps(catalog)
        .filter(app => app.deliveryMode === 'local_bundle')
        .map(app => [app.id, app]))
      if (scopes.some(scope => !localApps.has(scope.catalogAppId))) {
        throw new LocalAppRuntimeError(
          'NOT_AUTHORIZED',
          'A batch status scope is not present in the account Catalog cache',
        )
      }
      const statuses = await getScopedLocalAppRuntimeRegistry()
        .getRuntimeStatuses(scopes)
      const catalogCanAccessDeliveryMetadata = (
        catalog.authorizationStatus === 'authorized'
        && getAppCatalogAccessMode(first.accountId, first.organizationId) !== 'denied'
      )
      return statuses.map((status, index) => {
        const app = localApps.get(scopes[index]!.catalogAppId)!
        const canAccessDeliveryMetadata = (
          catalogCanAccessDeliveryMetadata
          && app.availability === 'available'
          && isCatalogAppLifecycleAuthorized(scopes[index]!)
        )
        const derived = canAccessDeliveryMetadata
          ? deriveCatalogReleaseStatus(
              status,
              app,
              getOwnBusinessIdValue(
                catalog.trustedReleases,
                scopes[index]!.catalogAppId,
              ),
            )
          : status
        return projectLocalAppStatusForCatalogAccess(
          derived,
          canAccessDeliveryMetadata,
        )
      })
    },
  )

  server.handle(
    RPC_CHANNELS.localApps.RESOLVE_REMOTE_URL,
    async (_ctx, rawScope: unknown) => {
      // Same trusted active-ProductSpace gate as every other renderer
      // business scope: null fence, offline read-only, and cross-space
      // scopes are all rejected before any authorization entry is read.
      const scope = requireRendererCatalogScope(rawScope)
      const { app } = await requireAuthorizedCatalogEntry(scope)
      await requireLegacyLaunchAdmission(scope, app)
      if (app.deliveryMode !== 'remote_url' || !app.remoteUrl) {
        throw new LocalAppRuntimeError(
          'INVALID_REQUEST',
          'The authorized Catalog app is not a remote URL app',
        )
      }
      return {
        appId: app.id,
        scope,
        url: app.remoteUrl,
      }
    },
  )

  server.handle(
    RPC_CHANNELS.localApps.GET_LOGS,
    (_ctx, reference: unknown, options?: LocalAppLogsOptions) =>
      withCatalogManagementScope(
        reference,
        async (scope, catalogReference) => {
          const registry = getScopedLocalAppRuntimeRegistry()
          if (catalogReference.canAccessDeliveryMetadata) {
            return registry.getFailureRecoveryLogs(scope, options)
          }
          const logs = await registry.getRetainedManagementLogs(scope, options)
          // Retained access is a capability of the denied/withdrawn snapshot,
          // not a reusable read token. Re-check synchronously after the
          // bounded tail completes so re-authorization cannot publish healthy
          // runtime logs from a request admitted under the older snapshot.
          if (canAccessCatalogDeliveryMetadata(scope)) {
            throw new LocalAppRuntimeError(
              'NOT_AUTHORIZED',
              'Organization app log authorization changed during the request',
            )
          }
          return logs
        },
      ),
  )
}
