import { requireMemberCircleAppAdmission, MemberCircleAdmissionError } from '@polo-ai/shared/admin/member-circle-admission-guard'
import { parseDelegatePolicy } from '@polo-ai/shared/admin/delegate-policy'
import { parseCompactionAutomation } from '@polo-ai/shared/admin/compaction-automation'
import { parseOfficialSubAgents } from '@polo-ai/shared/admin/official-sub-agents'
import { writeOfficialSubAgentsCache } from '@polo-ai/shared/admin/official-sub-agents-cache'
import {setBrowserPolicyReader} from '../../runtime/browser-policy'
import { paymentHandoffUrl } from './payment-handoff'
import {
  AdminConsoleHandoffRpcInputSchema,
  consoleHandoffUrl,
  isValidConsoleHandoffLanding,
} from './console-handoff'
import {
  AdminClient,
  AdminError,
  type AdminErrorDetails,
  denyAppCatalogAccessForAccount,
  denyCachedAppCatalogAuthorization,
  denyCachedAppCatalogAuthorizationForAccount,
  getAppCatalogAccessMode,
  getCachedAppCatalog,
  getSafeAdminErrorMessage,
  listCachedAppCatalogs,
  resumeAppCatalogAccessForAccount,
  saveAppCatalog,
  setAppCatalogAccessMode,
  type AppCatalogCacheEntry,
  type AppCatalogSyncResult,
  type AdminErrorCode,
  type AdminLlmConnection,
  type AdminLoginResponse,
  type AdminRefreshResponse,
  type AdminUser,
  type DeniedAppCatalogSnapshot,
  LOCAL_ADMIN_ERROR_CODES,
  analyzeCreatorAppPayload,
  createCanonicalCreatorAppBundle,
  decodeCreatorAppPayloadZip,
  resolveCreatorAppPublishingOrganization,
} from '@polo-ai/shared/admin'
import { z } from 'zod'
import { setNativeInstallationTransport } from '../../runtime/native-installations'
import {
  cachePromptIdentityProfile,
  clearPromptIdentityProfile,
  installPromptIdentityNameReader,
  isPromptIdentityProfileFresh,
  registerPromptIdentityRefresher,
} from '../../runtime/prompt-identity'
import type { AvatarMutationResponse, MeProfile } from '@polo-ai/shared/admin/me-profile'
import { isAvatarImagePath } from '@polo-ai/shared/admin/me-profile'
import { setPublishTicketIssuer, type PublishTicketOutcome } from '../../runtime/publish-binding'
import { setAssistantBillingTransport, resetAssistantBillingChannel } from '../../runtime/assistant-billing'
import { createAssistantBillingTransport } from '../../runtime/assistant-billing-transport'
import {
  classifyAdminAuthorizationFailure,
  markAppCatalogAccessDenied,
} from '@polo-ai/shared/admin/authorization'
import { createOrganizationContextKey } from '@polo-ai/shared/admin/context-key'
import {
  AdminLoginRpcInputSchema,
  AdminDesktopLoginInitRpcInputSchema,
  AdminDesktopLoginPollRpcInputSchema,
  CatalogOrganizationIdRpcInputSchema,
  CreateOrganizationInvitationRpcInputSchema,
  CreateOrganizationJoinLinkRpcInputSchema,
  CreateOrganizationRpcInputSchema,
  OrganizationIdRpcInputSchema,
  OrganizationJoinTokenRpcInputSchema,
  RemoveOrganizationMemberRpcInputSchema,
  SendPhoneAuthCodeRpcInputSchema,
  SetAdminPasswordRpcInputSchema,
  UpdateOrganizationMemberRpcInputSchema,
  AdminRefreshBillingRpcInputSchema,
  VerifyPhoneAuthCodeRpcInputSchema,
  UpdateMeProfileRpcInputSchema,
  UploadMyAvatarRpcInputSchema,
  UpdateMyEnterpriseMembershipNameRpcInputSchema,
  thinkingPolicySchema,
} from '@polo-ai/shared/admin/schemas'
import {
  CreateCreatorArtifactRpcInputSchema,
  CreatorArtifactArchiveRpcInputSchema,
  CreatorArtifactIdRpcInputSchema,
  CreatorArtifactDetailSchema,
  CreatorArtifactListRpcInputSchema,
  CreatorArtifactRevokeRpcInputSchema,
  CreatorArtifactUploadCompleteRpcInputSchema,
  CreatorArtifactUploadGrantRpcInputSchema,
  CreatorArtifactVersionRpcInputSchema,
  CreatorSkillArchiveError,
  CreatorSkillDownloadRpcInputSchema,
  CreatorSkillSafetyRpcInputSchema,
  CreateCreatorArtifactVersionRpcInputSchema,
} from '@polo-ai/shared/creator-skills'
import {
  addLlmConnection,
  deleteLlmConnection,
  getAdminConfigVersion,
  getAdminThinkingPolicy,
  getAdminUrl,
  getLlmConnection,
  getLlmConnections,
  setAdminConfigVersion,
  setAdminCompactionAutomation,
  setAdminDelegatePolicy,
  setAdminPersonalMemory,
  setAdminThinkingPolicy,
  setBrowserFastDeciderEnabled,
  setDefaultLlmConnection,
  setGenerativeUiRemoteCapability,
  setWebAppArtifactPolicy,
  updateLlmConnection,
  type LlmConnection,
} from '@polo-ai/shared/config'
import { parsePersonalMemory } from '@polo-ai/shared/admin/personal-memory'
import {
  installMemorySwitchScopeListener,
  refreshMemorySpaceSwitchCache,
  setMemoryCapabilitiesFetcher,
} from '../../memory/switch-cache'
import { setMemoryAdminSessionFactory } from '../../memory/session-funnel'
import {
  MemoryAdminClient,
  MemoryDisabledError,
  MemoryFeatureDisabledError,
  MemoryUnavailable,
} from '@polo-ai/shared/admin/memory-admin-client'
import { CredentialStorageError, getCredentialManager, type CredentialManager } from '@polo-ai/shared/credentials'
import { machineWordDiagSummary, writeDiagEvent } from '@polo-ai/shared/diagnostics'
import {
  ArtifactInstanceIdSchema,
  CatalogEntryIdSchema,
  ProductSpaceIdSchema,
  createProductSpaceContextKey,
} from '@polo-ai/shared/product-spaces'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import {
  beginAccountTransition,
  captureCompleteTrustedSessionScopeToken,
  captureTrustedSessionScope,
  getTrustedAccountGeneration,
  isTrustedSessionScopeTokenCurrent,
  settleAccountTransition,
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
  setTrustedProductSpaceListFetcher,
  trustedScopeMatchesSessionRecord,
  type TrustedProductSpaceListResult,
} from './trusted-product-space-account'
import {
  getRuntimeActiveProductSpace,
  getRuntimeFenceGeneration,
  isRuntimeFenceBoundToAccount,
  isRuntimeOfflineReadOnly,
  isRuntimeProductSpaceRestricted,
  setRuntimeProductSpaceRestricted,
  stopRegisteredProductSpaceExecutionsForSpace,
  isSwitchInProgress,
  revokeRuntimeProductSpaceFence,
  revokeRuntimeProductSpaceFenceIfBoundLocked,
} from '../../runtime/product-space-executions'
import { bindCanonicalSkillResolver, bindCanonicalSkillTurnAuthority, bindCanonicalSkillContextResolver } from '../../runtime/canonical-skills'
import { withSwitchLock } from '../../runtime/switch-lock-internal'
import { revokeProductSpaceCatalogAuthority } from '../../runtime/product-space-catalog-authority'
// INTERNAL commit entry: the ONLY grant-capable mutator, reachable solely
// from this schema-validated Admin Catalog commit path (not exported by the
// package `exports` map — asserted by the authority boundary tests).
import { recordProductSpaceCatalogAuthoritativeEntries } from '../../runtime/product-space-catalog-authority-commit'
import type { HandlerDeps } from '../handler-deps'
import { decryptTransitApiKey, deriveTransitKey } from '../../lib/admin-transit-decrypt'

// Latest-request fence per (account, ProductSpace) for the unified Catalog —
// a BOUNDED in-flight structure: each scope tracks its latest (global
// monotonic) invocation and the number of in-flight requests; the scope
// entry is deleted once every request for that scope has finished, so
// renderer-supplied identifiers cannot grow the map without bound. Global
// invocation IDs prevent ABA revival across scope re-creation.
interface ProductSpaceCatalogSyncScope {
  latestInvocation: number
  inFlight: number
  /**
   * Invocations that passed the pre-check and are about to commit. The set
   * is per-INVOCATION: an older request settling (even last) can never
   * release a newer request's reservation.
   */
  pendingCommitInvocations: Set<number>
}
const productSpaceCatalogSyncScopes = new Map<string, ProductSpaceCatalogSyncScope>()
let nextProductSpaceCatalogSyncInvocation = 0

function beginProductSpaceCatalogSync(scopeKey: string): number {
  const invocation = ++nextProductSpaceCatalogSyncInvocation
  let scope = productSpaceCatalogSyncScopes.get(scopeKey)
  if (!scope) {
    scope = {
      latestInvocation: 0,
      inFlight: 0,
      pendingCommitInvocations: new Set<number>(),
    }
    productSpaceCatalogSyncScopes.set(scopeKey, scope)
  }
  scope.latestInvocation = invocation
  scope.inFlight += 1
  return invocation
}

/**
 * Marks a request as having passed its pre-check and heading for the
 * session-current commit zone: its final CAS must stay decidable even when
 * another (older) request settles last and drains the in-flight count.
 */
function markProductSpaceCatalogCommitPending(
  scopeKey: string,
  invocation: number,
): void {
  const scope = productSpaceCatalogSyncScopes.get(scopeKey)
  if (!scope) return
  scope.pendingCommitInvocations.add(invocation)
}

function isLatestProductSpaceCatalogSync(scopeKey: string, invocation: number): boolean {
  return productSpaceCatalogSyncScopes.get(scopeKey)?.latestInvocation === invocation
}

/**
 * Settles one finished request. The scope entry survives while a commit is
 * still pending in the session-current zone or another request is in
 * flight; a fully idle scope (no in-flight requests, no pending commits) is
 * deleted immediately so the map stays bounded.
 */
function settleProductSpaceCatalogSync(scopeKey: string): void {
  const scope = productSpaceCatalogSyncScopes.get(scopeKey)
  if (!scope) return
  scope.inFlight = Math.max(0, scope.inFlight - 1)
  if (scope.inFlight === 0 && scope.pendingCommitInvocations.size === 0) {
    productSpaceCatalogSyncScopes.delete(scopeKey)
  }
}

/**
 * Releases a consumed commit from the session-current zone: once the scope
 * is fully idle its entry is deleted.
 */
/**
 * Releases THIS invocation's own reservation. A request that never marked
 * (list/Catalog failure, notModified, superseded) has nothing to release and
 * can never consume a newer request's pending reservation.
 */
function releaseProductSpaceCatalogCommit(
  scopeKey: string,
  invocation: number,
): void {
  const scope = productSpaceCatalogSyncScopes.get(scopeKey)
  if (!scope) return
  scope.pendingCommitInvocations.delete(invocation)
  if (scope.inFlight === 0 && scope.pendingCommitInvocations.size === 0) {
    productSpaceCatalogSyncScopes.delete(scopeKey)
  }
}

/**
 * Test-only: force-bump the ProductSpace Catalog latest-request fence,
 * simulating a newer request's registration-and-exit without a second full
 * session (the registered invocation permanently supersedes older ones).
 */
export function __bumpProductSpaceCatalogSyncFenceForTests(scopeKey: string): void {
  beginProductSpaceCatalogSync(scopeKey)
  settleProductSpaceCatalogSync(scopeKey)
}

/** Test-only: scope count for fence-bounds regressions. */
export function __productSpaceCatalogSyncScopeCountForTests(): number {
  return productSpaceCatalogSyncScopes.size
}

/** Test-only: whether an invocation is still the fence's latest. */
export function __isLatestProductSpaceCatalogSyncForTests(scopeKey: string, invocation: number): boolean {
  return isLatestProductSpaceCatalogSync(scopeKey, invocation)
}

/** Test-only: the latest registered invocation for a scope (or null). */
export function __latestProductSpaceCatalogSyncInvocationForTests(scopeKey: string): number | null {
  return productSpaceCatalogSyncScopes.get(scopeKey)?.latestInvocation ?? null
}

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.admin.LOGIN,
  RPC_CHANNELS.admin.GET_AUTH_CONFIG,
  // POO-487 identity/avatar channels (handlers at FETCH_AVATAR_IMAGE…UPDATE_MY_ENTERPRISE_MEMBERSHIP_NAME):
  // registered below but missing from this declaration list, which the electron
  // registration pins derive from — the 77c995b8d planProjection fix pattern.
  RPC_CHANNELS.admin.FETCH_AVATAR_IMAGE,
  RPC_CHANNELS.admin.GET_ME_PROFILE,
  RPC_CHANNELS.admin.UPDATE_ME_PROFILE,
  RPC_CHANNELS.admin.UPLOAD_MY_AVATAR,
  RPC_CHANNELS.admin.DELETE_MY_AVATAR,
  RPC_CHANNELS.admin.UPDATE_MY_ENTERPRISE_MEMBERSHIP_NAME,
  RPC_CHANNELS.admin.GET_PHONE_AUTH_CHALLENGE_CONFIG,
  RPC_CHANNELS.admin.SEND_PHONE_AUTH_CODE,
  RPC_CHANNELS.admin.VERIFY_PHONE_AUTH_CODE,
  RPC_CHANNELS.admin.SET_PASSWORD,
  RPC_CHANNELS.admin.VALIDATE,
  RPC_CHANNELS.admin.LOGOUT,
  RPC_CHANNELS.admin.GET_STATUS,
  RPC_CHANNELS.admin.SYNC_CONNECTIONS,
  RPC_CHANNELS.admin.SYNC_APP_CATALOG,
  RPC_CHANNELS.admin.LIST_ORGANIZATIONS,
  RPC_CHANNELS.admin.LIST_PRODUCT_SPACES,
  RPC_CHANNELS.productSpace.CATALOG,
  RPC_CHANNELS.productSpace.RESOLVE_LAUNCH,
  RPC_CHANNELS.productSpace.SET_SKILL_ENABLEMENT,
  RPC_CHANNELS.admin.CREATE_ORGANIZATION,
  RPC_CHANNELS.admin.PREVIEW_ORGANIZATION_JOIN,
  RPC_CHANNELS.admin.ACCEPT_ORGANIZATION_JOIN,
  RPC_CHANNELS.admin.LIST_ORGANIZATION_MEMBERS,
  RPC_CHANNELS.admin.LIST_ORGANIZATION_INVITATIONS,
  RPC_CHANNELS.admin.CREATE_ORGANIZATION_INVITATION,
  RPC_CHANNELS.admin.CANCEL_ORGANIZATION_INVITATION,
  RPC_CHANNELS.admin.CREATE_ORGANIZATION_JOIN_LINK,
  RPC_CHANNELS.admin.REVOKE_ORGANIZATION_JOIN_LINK,
  RPC_CHANNELS.admin.UPDATE_ORGANIZATION_MEMBER,
  RPC_CHANNELS.admin.REMOVE_ORGANIZATION_MEMBER,
  RPC_CHANNELS.admin.GET_CREATOR_ARTIFACT_CAPABILITIES,
  RPC_CHANNELS.admin.LIST_CREATOR_ARTIFACTS,
  RPC_CHANNELS.admin.GET_CREATOR_ARTIFACT,
  RPC_CHANNELS.admin.CREATE_CREATOR_ARTIFACT,
  RPC_CHANNELS.admin.DELETE_CREATOR_ARTIFACT_DRAFT,
  RPC_CHANNELS.admin.CREATE_CREATOR_ARTIFACT_VERSION,
  RPC_CHANNELS.admin.CREATE_CREATOR_SKILL_UPLOAD_GRANT,
  RPC_CHANNELS.admin.COMPLETE_CREATOR_SKILL_UPLOAD,
  RPC_CHANNELS.admin.PUBLISH_CREATOR_ARTIFACT_VERSION,
  RPC_CHANNELS.admin.DELETE_CREATOR_ARTIFACT_VERSION_DRAFT,
  RPC_CHANNELS.admin.SET_CREATOR_ARTIFACT_ARCHIVED,
  RPC_CHANNELS.admin.REVOKE_CREATOR_ARTIFACT_VERSION,
  RPC_CHANNELS.admin.GET_CREATOR_SKILL_DOWNLOAD_GRANT,
  RPC_CHANNELS.admin.GET_CREATOR_SKILL_SAFETY_STATUS,
  RPC_CHANNELS.admin.PUBLISH_CREATOR_APP,
  // Registered inline below but previously missing from this manifest —
  // the registration coverage test (registration.test.ts) counts them.
  RPC_CHANNELS.admin.PAYMENT_HANDOFF,
  // POO-415: renderer-triggered compute-selection warm-up (registered inline
  // below); zero-consequence by contract, so no error/diag surface.
  RPC_CHANNELS.admin.PREFETCH_COMPUTE_SELECTION,
  // POO-177 QUOTA-01: manual billing refresh — a scoped preflight read.
  RPC_CHANNELS.admin.REFRESH_BILLING,
  // POO-326: admin-entries gates + console handoff ticket — both resolve on
  // the local trusted Admin session with scoped-read error semantics.
  RPC_CHANNELS.admin.LIST_ADMIN_ENTRIES,
  // POO-338: desktop browser-login flow (registered inline below).
  RPC_CHANNELS.admin.DESKTOP_LOGIN_INIT,
  RPC_CHANNELS.admin.DESKTOP_LOGIN_POLL,
  RPC_CHANNELS.admin.CONSOLE_HANDOFF,
  RPC_CHANNELS.productSpace.LIST_SKILLS,
  // POO-487 self identity — registered inline below (wieldSelfIdentityCall);
  // previously missing from this manifest — the registration coverage test
  // (registration.test.ts) counts them.
  RPC_CHANNELS.admin.GET_ME_PROFILE,
  RPC_CHANNELS.admin.FETCH_AVATAR_IMAGE,
  RPC_CHANNELS.admin.UPDATE_ME_PROFILE,
  RPC_CHANNELS.admin.UPLOAD_MY_AVATAR,
  RPC_CHANNELS.admin.DELETE_MY_AVATAR,
  RPC_CHANNELS.admin.UPDATE_MY_ENTERPRISE_MEMBERSHIP_NAME,
] as const

const CreatorAppPublishRpcInputSchema = z.object({
  organizationId: z.string().min(1).max(512),
  name: z.string().trim().min(1).max(128),
  visibility: z.literal('all_members'),
  mode: z.enum(['website', 'upload']),
  websiteUrl: z.string().url().max(16_384).optional(),
  /** ZIP bytes cross the authenticated local RPC only as base64. */
  payloadBase64: z.string().min(1).max(70 * 1024 * 1024).optional(),
  selectedEntry: z.object({ runtime: z.enum(['static', 'python', 'js']), path: z.string().min(1).max(4_096) }).strict().optional(),
  appId: z.string().min(1).max(512).optional(),
}).strict().superRefine((input, context) => {
  if (input.mode === 'website') {
    if (!input.websiteUrl || new URL(input.websiteUrl).protocol !== 'https:') {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['websiteUrl'], message: 'HTTPS URL required' })
    }
  } else if (!input.payloadBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.payloadBase64)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['payloadBase64'], message: 'ZIP payload required' })
  }
})

const CREATOR_APP_RELEASE_CONFLICT_RETRIES = 3

function nextCreatorAppPatchVersion(releases: readonly { version: string }[]): string {
  const patches = releases
    .map(release => /^1\.0\.(\d+)$/.exec(release.version)?.[1])
    .filter((patch): patch is string => patch !== undefined)
    .map(Number)
  return `1.0.${patches.length ? Math.max(...patches) + 1 : 0}`
}

type StoredAdminTokens = NonNullable<Awaited<ReturnType<CredentialManager['getAdminTokens']>>>
interface AdminSessionSnapshot {
  generation: number
  tokens: StoredAdminTokens
}

interface AdminSessionEndingTransition {
  session: AdminSessionSnapshot
  cleanup: Promise<void>
  /** R39-1: the immutable transition epoch THIS flow began and owns. */
  transitionEpoch: number
}

interface AdminRequestContext {
  session: AdminSessionSnapshot
}

type TokenValidationResult =
  | {
      tokens: StoredAdminTokens
      session: AdminSessionSnapshot
      accessMode: 'online' | 'offline'
      warning?: string
    }
  | {
      tokens: null
      stale?: boolean
      authError?: { errorCode: string; message: string; status?: number }
    }

interface AdminSessionMutationResult<T> {
  applied: boolean
  value?: T
}

export type AdminSessionEndResult = 'ended' | 'no_session' | 'session_changed'

/**
 * POO-227: where the signed-in session was ended from. The one diagnostic
 * record a session end writes (`admin_session_ended`) carries this and
 * nothing else — a short fixed code, never a payload. Error reporting
 * clears its account tag on that record: until it existed, every path that
 * deleted the tokens without going through the LOGOUT handler (a dead
 * refresh token, a refused validation, a password change, …) left the
 * previous account's tag on every later event.
 */
export type AdminSessionEndReason =
  | 'logout'
  | 'token_refresh_failed'
  | 'validate_failed'
  | 'password_changed'
  | 'organization_request_failed'
  | 'catalog_sync_failed'
  | 'sync_failed'

export interface AdminSessionControl {
  endCurrentSession(
    beforeDelete?: (manager: CredentialManager) => void | Promise<void>,
  ): Promise<AdminSessionEndResult>
}

class AdminSessionChangedError extends Error {
  constructor() {
    super('Admin session changed while the request was in flight')
    this.name = 'AdminSessionChangedError'
  }
}

type ProductSpaceConnectionScope = { accountId: string; productSpaceId: string }
type ProductSpaceConnectionSelection = { connectionSlug: string; model?: string }
/**
 * POO-415: the optional second argument carries the prefetch intent. A
 * prefetch resolve must stay zero-consequence on a session-ending auth
 * failure (see `syncAdminConnections`); real callers omit it and keep the
 * existing semantics untouched.
 *
 * POO-415 review follow-up: `settling` marks a prefetch flight whose failure
 * has ALREADY been adjudicated as prefetch-owned (see the sync's catch) and
 * is only waiting for its in-flight entry to be deleted. A REAL resolve must
 * never join a settling flight — it would inherit the prefetch's
 * non-session-ending semantics for its own operation.
 */
type ProductSpacePrefetchIntent = { prefetch: boolean; settling?: boolean }
type ProductSpaceAppConnectionResolverOptions = { prefetchIntent?: ProductSpacePrefetchIntent }
let productSpaceAppConnectionResolver: ((scope: ProductSpaceConnectionScope, options?: ProductSpaceAppConnectionResolverOptions) => Promise<ProductSpaceConnectionSelection>) | null = null

/**
 * POO-415: cached managed-compute selection per scope key (admin origin +
 * account + space), valid for PRODUCT_SPACE_SELECTION_TTL_MS, so session
 * creation and per-turn starts stop re-pulling the managed connection table
 * on every round. Discipline (rule 03):
 * - The fence / switch / offline / restriction preconditions run on EVERY
 *   resolve and are never served from the cache.
 * - A hit must still find the cached connection in the local store; a
 *   missing connection bypasses the cache and re-syncs (never falls back to
 *   a user-owned endpoint).
 * - Only a SUCCESSFUL sync is cached; failures propagate and cache nothing.
 * - Invalidated by any changed connection-table commit (digest compare, the
 *   same trigger as adminConnectionsSyncedListener), every admin session
 *   end, and every account/space switch the resolver itself observes.
 */
interface ProductSpaceSelectionCacheEntry {
  selection: ProductSpaceConnectionSelection
  expiresAt: number
}
const PRODUCT_SPACE_SELECTION_TTL_MS = 60_000
const productSpaceSelectionCache = new Map<string, ProductSpaceSelectionCacheEntry>()
const inFlightProductSpaceSelections = new Map<string, {
  promise: Promise<ProductSpaceConnectionSelection>
  /** Invalidation epoch this resolve was started under. */
  invalidationEpoch: number
  /** POO-415: fence generation this resolve was started under. */
  fenceGeneration: number
  /** POO-415: trusted account generation this resolve was started under. */
  accountGeneration: number
  /**
   * POO-415: MUTABLE prefetch intent shared with the running sync. A REAL
   * resolve joining this flight flips it to false so the sync's failure
   * handling reverts to full real-operation semantics. The sync's catch sets
   * `settling` on a prefetch-owned failure so the doomed flight stops
   * absorbing joiners during the microtasks before its entry is deleted.
   */
  prefetchIntent: ProductSpacePrefetchIntent
}>()
/**
 * POO-415 review: bumped by every clear. An in-flight resolve started under
 * an older epoch carries a table that a concurrent sync has already
 * superseded — it must never absorb new joiners and never write the cache.
 */
let productSpaceSelectionInvalidationEpoch = 0

function productSpaceSelectionCacheKey(
  adminUrl: string,
  scope: ProductSpaceConnectionScope,
): string {
  return `${adminUrl}\u241f${scope.accountId}\u241f${scope.productSpaceId}`
}

function clearProductSpaceSelectionCache(): void {
  // POO-415 review: the epoch advance is the part that fences IN-FLIGHT
  // resolves — the map clear alone cannot reach a promise that is already
  // running.
  productSpaceSelectionInvalidationEpoch += 1
  productSpaceSelectionCache.clear()
}

/** @internal Test-only reset for the module-scoped selection cache. */
export function __resetProductSpaceSelectionCacheForTests(): void {
  productSpaceSelectionCache.clear()
  inFlightProductSpaceSelections.clear()
}

/** Installed by the trusted Admin session owner, never supplied by a renderer. */
export async function resolveProductSpaceConnection(scope: ProductSpaceConnectionScope): Promise<ProductSpaceConnectionSelection> {
  if (!productSpaceAppConnectionResolver) throw new Error('Admin session owner is unavailable')
  return productSpaceAppConnectionResolver(scope)
}

/** Compatibility name for the existing App runtime consumer. */
export const resolveProductSpaceAppConnection = resolveProductSpaceConnection

/**
 * POO-415: result of the renderer-triggered compute-selection prefetch. The
 * Electron wire shape mirrors `AdminPrefetchComputeSelectionResult` in
 * apps/electron/src/shared/types.ts — keep the two in step.
 */
type AdminPrefetchComputeSelectionResult = { prefetched: boolean; reason?: 'no-scope' | 'unavailable' | 'token-expired' | 'failed' }

/**
 * POO-415: event-driven warm-up of the scoped compute-selection cache, fired
 * when the project landing page mounts (and re-armed by the renderer on a
 * 10s throttle). Runs the SAME resolver the first `sessions:create` would
 * run (its preconditions, single-flight and invalidation rules all apply
 * unchanged) so the user's first send stops waiting on the admin round-trip
 * when the cache is cold. Zero-consequence by construction: no trusted scope
 * → no request at all; an expired/expiring token is never fed to the refresh
 * boundary; every failure is swallowed and the next REAL operation
 * re-resolves exactly as before.
 */
async function prefetchProductSpaceSelection(): Promise<AdminPrefetchComputeSelectionResult> {
  const scope = captureTrustedSessionScope()
  if (!scope) return { prefetched: false, reason: 'no-scope' }
  if (!productSpaceAppConnectionResolver) return { prefetched: false, reason: 'unavailable' }
  try {
    // POO-415: never reach `ensureValidTokens`' refresh boundary from a
    // prefetch. An access token that is expired (or inside isExpired's leeway)
    // would make that boundary attempt a refresh whose DEFINITE refusal (401 /
    // TOKEN_REVOKED / ACCOUNT_DISABLED / 403) ends the whole session — exactly
    // the trigger "idle a while, then open the project page" hits. Give up
    // here with NO request at all; the next REAL operation re-validates on the
    // existing path (same `isExpired` the boundary consults).
    // POO-415 review follow-up: the token pre-check lives INSIDE the try so a
    // throwing credential-store read (keychain failure) cannot escape a
    // handler that must never throw — it degrades to `failed` like any other
    // prefetch failure.
    const tokens = await getCredentialManager().getAdminTokens()
    if (
      !tokens?.refreshToken
      || getCredentialManager().isExpired({
        value: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
      })
    ) {
      return { prefetched: false, reason: 'token-expired' }
    }
    await productSpaceAppConnectionResolver(scope, { prefetchIntent: { prefetch: true } })
    return { prefetched: true }
  } catch {
    return { prefetched: false, reason: 'failed' }
  }
}

export type AppRuntimeAdminSessionRefreshScope = {
  accountId: string
  adminOrigin: string
}
export type AppRuntimeAdminSessionRefreshResult = {
  accountId: string
  adminOrigin: string
}
let appRuntimeAdminSessionRefresher: ((scope: AppRuntimeAdminSessionRefreshScope) => Promise<AppRuntimeAdminSessionRefreshResult | null>) | null = null

/**
 * POO-242: invoked after a SUCCESSFUL `syncAdminConnections` commit whose
 * committed connection set actually changed (see the digest below), i.e. the
 * first completed token refresh + connection pull (login, boot VALIDATE
 * re-sync, explicit SYNC_CONNECTIONS, App session connection resolution) and
 * every later sync that commits a different set. The desktop host installs a
 * listener that re-runs `SessionManager.reinitializeAuth()` so the session
 * engine recovers from a startup run whose stored Admin access token was
 * already expired (slug was `null` then) without an app restart. Installed by
 * the trusted Admin session owner, never supplied by a renderer.
 */
let adminConnectionsSyncedListener: (() => Promise<void> | void) | null = null

/**
 * POO-242: digest of the connection set committed by the last listener fire.
 * Repeated no-op syncs (boot VALIDATE re-syncs, App-session resolution) commit
 * the identical set and must not spam `reinitializeAuth`; only a changed
 * committed set re-fires the listener. `null` (process start or test reset)
 * always fires. Module-level on purpose: read/compare outside every lock.
 */
let lastFiredAdminConnectionsDigest: string | null = null

/**
 * Cheap structural digest of a committed managed-connection set: sorted
 * `slug:defaultModel:modelCount` entries plus the Admin `configVersion`.
 */
function adminConnectionsCommitDigest(
  connections: ReadonlyArray<{ slug: string; defaultModel?: string; models?: ReadonlyArray<unknown> }>,
  configVersion: string,
): string {
  const entries = connections
    .map(connection => `${connection.slug}:${connection.defaultModel ?? ''}:${connection.models?.length ?? 0}`)
    .sort()
  return `${configVersion}#${entries.join(',')}`
}

/** @internal Test-only reset for the module-scoped post-sync listener state. */
export function __resetAdminConnectionsSyncedListenerForTests(): void {
  adminConnectionsSyncedListener = null
  lastFiredAdminConnectionsDigest = null
}

/**
 * POO-248: bounded single-flight session refresh for App runtime Admin calls,
 * installed by the trusted Admin session owner (`registerAdminHandlers`) and
 * never supplied by a renderer. Returns null when no session owner is active,
 * the account/origin changed, or refresh/persistence fails.
 */
export async function refreshAppRuntimeAdminSession(
  accountId: string,
  adminOrigin: string,
): Promise<AppRuntimeAdminSessionRefreshResult | null> {
  if (!appRuntimeAdminSessionRefresher) return null
  return appRuntimeAdminSessionRefresher({ accountId, adminOrigin })
}

/** @internal Test-only reset for the module-scoped App runtime session refresher. */
export function __resetAppRuntimeAdminSessionRefresherForTests(): void {
  appRuntimeAdminSessionRefresher = null
}

/**
 * Serializes trusted Admin session transitions. The session generation, login
 * attempt, and ending snapshot are advanced only by code running under
 * `runExclusive`; an ending generation therefore closes every older commit
 * before the lock is released. Host cleanup is started while that transition
 * is locked, but its slow promise stays outside the mutation tail so a new
 * login is not blocked. Cleanup is single-flight per account until settlement,
 * and the recorded generation keeps an older finalizer from deleting a newer
 * cleanup entry.
 */
class AdminSessionCoordinator {
  private generation = 0
  private mutationTail: Promise<void> = Promise.resolve()
  private loginAttempt = 0
  private endingSession: AdminSessionSnapshot | null = null
  private readonly accountCleanups = new Map<string, {
    generation: number
    promise: Promise<void>
  }>()

  constructor(
    private readonly closeCatalogAuthorization: (accountId: string) => void,
  ) {}

  async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.mutationTail
    let release!: () => void
    this.mutationTail = new Promise<void>(resolve => {
      release = resolve
    })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }

  async beginLoginAttempt(): Promise<number> {
    return this.runExclusive(async () => {
      this.loginAttempt += 1
      return this.loginAttempt
    })
  }

  isLatestLoginAttempt(attempt: number): boolean {
    return attempt === this.loginAttempt
  }

  advanceGeneration(): number {
    this.generation += 1
    return this.generation
  }

  closeAuthorizationForEnding(accountId: string): void {
    this.closeCatalogAuthorization(accountId)
  }

  getOrStartAccountCleanup(
    accountId: string,
    cleanupGeneration: number,
    operation: () => void | Promise<void>,
  ): Promise<void> {
    const existing = this.accountCleanups.get(accountId)
    if (existing) return existing.promise

    let operationResult: Promise<void>
    try {
      operationResult = Promise.resolve(operation())
    } catch (error) {
      operationResult = Promise.reject(error)
    }
    let trackedPromise!: Promise<void>
    trackedPromise = operationResult.finally(() => {
      const current = this.accountCleanups.get(accountId)
      if (
        current?.generation === cleanupGeneration
        && current.promise === trackedPromise
      ) {
        this.accountCleanups.delete(accountId)
      }
    })
    this.accountCleanups.set(accountId, {
      generation: cleanupGeneration,
      promise: trackedPromise,
    })
    return trackedPromise
  }

  createSnapshot(tokens: StoredAdminTokens): AdminSessionSnapshot {
    // Every authenticated-session snapshot (login commit, startup restore,
    // validate/refresh capture) refreshes the synchronous authenticated-
    // account mirror consumed by sync gates such as the webview attach
    // check; session endings clear it explicitly.
    setSyncTrustedProductSpaceAccountId(tokens.userId)
    return {
      generation: this.generation,
      tokens: { ...tokens },
    }
  }

  async capture(
    manager: CredentialManager,
  ): Promise<AdminSessionSnapshot | null> {
    return this.runExclusive(async () => {
      const tokens = await manager.getAdminTokens()
      return tokens && !this.isCurrentSessionEnding(tokens)
        ? this.createSnapshot(tokens)
        : null
    })
  }

  /** Logout/cancel invalidates pending auth even when no tokens exist yet. */
  async captureForLogout(manager: CredentialManager): Promise<AdminSessionSnapshot | null> {
    return this.runExclusive(async () => {
      this.loginAttempt += 1
      const tokens = await manager.getAdminTokens()
      return tokens && !this.isCurrentSessionEnding(tokens)
        ? this.createSnapshot(tokens)
        : null
    })
  }

  async isCurrent(
    manager: CredentialManager,
    expected: AdminSessionSnapshot,
  ): Promise<boolean> {
    return this.runExclusive(async () => {
      const current = await manager.getAdminTokens()
      return this.matches(current, expected)
    })
  }

  async mutateIfCurrent<T>(
    manager: CredentialManager,
    expected: AdminSessionSnapshot,
    operation: (current: StoredAdminTokens) => Promise<T>,
  ): Promise<AdminSessionMutationResult<T>> {
    return this.runExclusive(async () => {
      const current = await manager.getAdminTokens()
      if (!this.matches(current, expected)) return { applied: false }
      return { applied: true, value: await operation(current!) }
    })
  }

  async beginEnding(
    manager: CredentialManager,
    expected: AdminSessionSnapshot,
    beginAccountCleanup: (accountId: string) => void | Promise<void>,
  ): Promise<AdminSessionEndingTransition | null> {
    return this.runExclusive(async () => {
      const current = await manager.getAdminTokens()
      if (!this.matches(current, expected)) return null
      this.advanceGeneration()
      const ending = this.createSnapshot(current!)
      this.endingSession = ending
      this.closeAuthorizationForEnding(current!.userId)
      // R31: the lock-free account-transition epoch is published inside the
      // successful transition-ownership section — after the current-session
      // CAS matched, before getOrStartAccountCleanup can snapshot
      // executions. Rejected/non-owner transitions never advance it, and it
      // is monotonic (never reset) for failed/aborted owned transitions.
      // R39-1: the epoch returned here is the IMMUTABLE owner token for
      // this flow — settlement must use it, never the mutable global.
      const transitionEpoch = beginAccountTransition()
      const cleanup = this.getOrStartAccountCleanup(
        current!.userId,
        ending.generation,
        () => beginAccountCleanup(current!.userId),
      )
      // The caller awaits and reports this promise after any remote side
      // effect. Observe it now so a fast rejection cannot become unhandled.
      void cleanup.catch(() => {})
      return { session: ending, cleanup, transitionEpoch }
    })
  }

  async finishEndingIfCurrent<T>(
    manager: CredentialManager,
    ending: AdminSessionSnapshot,
    operation: (current: StoredAdminTokens) => Promise<T>,
  ): Promise<AdminSessionMutationResult<T>> {
    return this.runExclusive(async () => {
      const current = await manager.getAdminTokens()
      if (!this.matchesEnding(current, ending)) {
        if (this.sameSnapshot(this.endingSession, ending)) {
          this.endingSession = null
        }
        return { applied: false }
      }
      let value: T
      try {
        value = await operation(current!)
      } catch (error) {
        // The transition failed to delete credentials. Release only this
        // ending marker so explicit logout can retry; epochs stay advanced
        // and the denied Catalog/runtime fences are not reopened.
        this.endingSession = null
        this.advanceGeneration()
        throw error
      }
      this.advanceGeneration()
      this.endingSession = null
      return { applied: true, value }
    })
  }

  private isCurrentSessionEnding(current: StoredAdminTokens): boolean {
    return Boolean(
      this.endingSession
      && this.endingSession.generation === this.generation
      && this.tokensMatch(current, this.endingSession.tokens),
    )
  }

  private matchesEnding(
    current: StoredAdminTokens | null,
    ending: AdminSessionSnapshot,
  ): boolean {
    return Boolean(
      current
      && this.sameSnapshot(this.endingSession, ending)
      && ending.generation === this.generation
      && this.tokensMatch(current, ending.tokens),
    )
  }

  private sameSnapshot(
    left: AdminSessionSnapshot | null,
    right: AdminSessionSnapshot,
  ): boolean {
    return Boolean(
      left
      && left.generation === right.generation
      && this.tokensMatch(left.tokens, right.tokens),
    )
  }

  private tokensMatch(
    current: StoredAdminTokens,
    expected: StoredAdminTokens,
  ): boolean {
    return (
      current.userId === expected.userId
      && current.accessToken === expected.accessToken
      && current.refreshToken === expected.refreshToken
    )
  }

  private matches(
    current: StoredAdminTokens | null,
    expected: AdminSessionSnapshot,
  ): boolean {
    return Boolean(
      current
      && expected.generation === this.generation
      && !this.isCurrentSessionEnding(current)
      && this.tokensMatch(current, expected.tokens),
    )
  }
}

function staleAdminSessionResult(): {
  success: false
  errorCode: 'SESSION_CHANGED'
  message: string
} {
  return {
    success: false,
    errorCode: LOCAL_ADMIN_ERROR_CODES.sessionChanged,
    message: 'Admin session changed',
  }
}

function staleAdminValidationResult(): {
  loggedIn: false
  errorCode: 'SESSION_CHANGED'
  message: string
} {
  return {
    loggedIn: false,
    errorCode: 'SESSION_CHANGED',
    message: 'Admin session changed',
  }
}

let initialSyncAccountRestorePromise: Promise<void> | null = null

/**
 * Resolves once the synchronous authenticated-account mirror has been
 * committed from the persisted Admin credentials (authenticated or the
 * explicitly confirmed signed_out). Electron main awaits this BEFORE
 * creating the first window so the webview attach gate never has to decide
 * on the fail-closed `unknown` state in practice.
 */
export function whenInitialSyncTrustedProductSpaceAccountRestored(): Promise<void> {
  return initialSyncAccountRestorePromise ?? Promise.resolve()
}

// POO-487: the system prompt's Name line resolves through the current
// conversation space's identity — install the seam once at import time
// (idempotent; tests may re-install a stub over it).
installPromptIdentityNameReader()

export function registerAdminHandlers(
  server: RpcServer,
  deps: HandlerDeps,
): AdminSessionControl {
  const log = deps.platform.logger
  // This remembers only previously observed Skill IDs for convergence-to-off.
  // It grants no installation or invocation permission and starts empty on
  // process restart. Enable always requires a new complete server Catalog.
  type SkillEntry = Extract<import('@polo-ai/shared/product-spaces').TrustedProductSpaceCatalog['entries'][number], {kind:'skill'}>
  const seenSkillTuples = new Map<string, Set<string>>()
  const seenSkillEntries = new Map<string, Map<string, SkillEntry>>()
  const latestSkillRead = new Map<string,number>()
  let skillReadSequence = 0
  const skillTupleScopeKey = (accountId: string, productSpaceId: string) =>
    JSON.stringify(['member-skill', accountId, productSpaceId])
  const rememberSkillTuples = (
    accountId: string, productSpaceId: string,
    entries: ReadonlyArray<{ kind?: unknown; artifactInstanceId?: unknown }>,
  ) => {
    const key = skillTupleScopeKey(accountId, productSpaceId)
    const ids = seenSkillTuples.get(key) ?? new Set<string>()
    for (const entry of entries) {
      if (entry.kind !== 'skill') continue
      const parsed = ArtifactInstanceIdSchema.safeParse(entry.artifactInstanceId)
      if (parsed.success) {
        ids.add(parsed.data)
        const facts = seenSkillEntries.get(key) ?? new Map<string, SkillEntry>()
        facts.set(parsed.data, entry as SkillEntry)
        while (facts.size > 10_000) facts.delete(facts.keys().next().value!)
        seenSkillEntries.set(key, facts)
      }
    }
    while (ids.size > 10_000) ids.delete(ids.values().next().value!)
    seenSkillTuples.set(key, ids)
    return ids
  }
  let appCatalogSyncInvocation = 0
  const latestAppCatalogSyncByScope = new Map<string, number>()
  const appCatalogAuthorizationEpochByScope = new Map<string, number>()
  // Keep tuple members structured for account-wide authorization changes.
  // Entity IDs may contain every delimiter used by older prefix encodings.
  const appCatalogScopeByKey = new Map<string, {
    accountId: string
    organizationId: string
  }>()
  const appCatalogScopeKey = (accountId: string, organizationId: string) => {
    const scopeKey = createOrganizationContextKey(accountId, organizationId)
    if (!appCatalogScopeByKey.has(scopeKey)) {
      appCatalogScopeByKey.set(scopeKey, { accountId, organizationId })
    }
    return scopeKey
  }
  const currentAppCatalogAuthorizationEpoch = (scopeKey: string) =>
    appCatalogAuthorizationEpochByScope.get(scopeKey) ?? 0
  const advanceAppCatalogAuthorizationEpoch = (scopeKey: string) => {
    appCatalogAuthorizationEpochByScope.set(
      scopeKey,
      currentAppCatalogAuthorizationEpoch(scopeKey) + 1,
    )
  }
  const closeCatalogAuthorizationForAccount = (accountId: string) => {
    for (const [scopeKey, scope] of appCatalogScopeByKey) {
      if (
        scope.accountId === accountId
        && appCatalogAuthorizationEpochByScope.has(scopeKey)
      ) {
        advanceAppCatalogAuthorizationEpoch(scopeKey)
      }
    }
    denyAppCatalogAccessForAccount(accountId)
    try {
      denyCachedAppCatalogAuthorizationForAccount(accountId)
    } catch (error) {
      log?.warn(
        '[Admin] failed to persist denied Catalog cache while ending the session:',
        error instanceof Error ? error.message : String(error),
      )
    }
  }
  const catalogOrganizationIdsForAccount = (accountId: string) => {
    const organizationIds = new Set(
      listCachedAppCatalogs(accountId).map(cached => cached.organizationId),
    )
    for (const [scopeKey, scope] of appCatalogScopeByKey) {
      if (
        scope.accountId === accountId
        && appCatalogAuthorizationEpochByScope.has(scopeKey)
      ) {
        organizationIds.add(scope.organizationId)
      }
    }
    return organizationIds
  }
  const markCatalogAccessOfflineForAccount = (accountId: string) => {
    for (const organizationId of catalogOrganizationIdsForAccount(accountId)) {
      if (getAppCatalogAccessMode(accountId, organizationId) === 'online') {
        setAppCatalogAccessMode(accountId, organizationId, 'offline')
      }
    }
  }
  const denyCatalogScope = (
    accountId: string,
    organizationId: string,
  ): DeniedAppCatalogSnapshot | null => {
    const scopeKey = appCatalogScopeKey(accountId, organizationId)
    // The in-memory epoch and gate are the security boundary. Persistence is
    // recovery metadata and must never keep a previously-online process open
    // when a denied-cache write fails.
    advanceAppCatalogAuthorizationEpoch(scopeKey)
    setAppCatalogAccessMode(accountId, organizationId, 'denied')
    try {
      const cleanup = deps.onAdminCatalogScopeDenied?.(
        accountId,
        organizationId,
      )
      void cleanup?.catch(error => {
        log?.warn(
          '[Admin] organization local app cleanup failed after Catalog denial:',
          error instanceof Error ? error.message : String(error),
        )
      })
    } catch (error) {
      log?.warn(
        '[Admin] failed to establish organization local app lifecycle fence:',
        error instanceof Error ? error.message : String(error),
      )
    }
    const cached = getCachedAppCatalog(accountId, organizationId)
    try {
      const deniedCache = denyCachedAppCatalogAuthorization(
        accountId,
        organizationId,
      )
      return deniedCache
        ? markAppCatalogAccessDenied(deniedCache)
        : cached
          ? markAppCatalogAccessDenied(cached)
          : null
    } catch (error) {
      log?.warn(
        '[Admin] failed to persist denied Catalog cache:',
        error instanceof Error ? error.message : String(error),
      )
      return cached ? markAppCatalogAccessDenied(cached) : null
    }
  }
  const sessions = new AdminSessionCoordinator(
    closeCatalogAuthorizationForAccount,
  )
  // POO-415 review: the resolver records the last (account, space) pair it
  // served; a DIFFERENT pair is a real account/space switch and clears the
  // cache. The runtime-scope-change notification must NOT drive this — it
  // fires on EVERY authenticated-session snapshot (ensureValidTokens' capture
  // and persistVerifiedAdminUser's snapshots, i.e. once per send/validate),
  // so a subscription here made the cache unreachable on the real send path.
  // The cache key already scopes by account+space, so a switch can never
  // SERVE a foreign entry; the clear keeps an old entry from sitting out its
  // remaining TTL and being served after switching back.
  let lastResolvedProductSpaceScope: ProductSpaceConnectionScope | null = null
  productSpaceAppConnectionResolver = async (scope, options) => {
    // Preconditions run on EVERY resolve — a cached selection never bypasses
    // the fence/switch/offline/restriction gates.
    if (!isRuntimeFenceBoundToAccount(scope.accountId)
      || getRuntimeActiveProductSpace() !== scope.productSpaceId
      || isSwitchInProgress() || isRuntimeOfflineReadOnly()
      || isRuntimeProductSpaceRestricted(scope.productSpaceId)) {
      throw new Error('Original ProductSpace is not active')
    }
    const adminUrl = requireAdminUrl()
    const cacheKey = productSpaceSelectionCacheKey(adminUrl, scope)
    if (
      lastResolvedProductSpaceScope
      && (lastResolvedProductSpaceScope.accountId !== scope.accountId
        || lastResolvedProductSpaceScope.productSpaceId !== scope.productSpaceId)
    ) {
      clearProductSpaceSelectionCache()
    }
    lastResolvedProductSpaceScope = scope
    const cached = productSpaceSelectionCache.get(cacheKey)
    if (cached && Date.now() < cached.expiresAt) {
      // A hit must still exist locally: the connection may have been deleted
      // since (by hand or by another flow). Bypass the cache and re-resolve
      // from a fresh sync — never fall back to a user-owned endpoint.
      if (getLlmConnection(cached.selection.connectionSlug)) {
        return cached.selection
      }
      productSpaceSelectionCache.delete(cacheKey)
    }
    const existing = inFlightProductSpaceSelections.get(cacheKey)
    // POO-415: an in-flight resolve stamped before an invalidation carries
    // the pre-commit table — never join it. Joining also requires the fence
    // and account generations to be UNCHANGED since the flight started: a
    // space switch A→B→A (or an account-generation bump) leaves the
    // invalidation epoch untouched but puts the old flight on a fence that
    // no longer exists — its sync's assertScope will fail it as a session
    // change, so a new resolve must start its OWN sync instead of riding the
    // doomed one (and in tests, deadlocking on it).
    if (
      existing
      && existing.invalidationEpoch === productSpaceSelectionInvalidationEpoch
      && existing.fenceGeneration === getRuntimeFenceGeneration()
      && existing.accountGeneration === getTrustedAccountGeneration()
      // POO-415 review follow-up: a prefetch flight whose failure the sync's
      // catch has ALREADY adjudicated as prefetch-owned is SETTLING — it only
      // awaits its `.finally` cleanup. Joining it in that window would hand
      // the prefetch's non-session-ending semantics to a real operation, so
      // the joiner starts its own flight instead.
      && !existing.prefetchIntent?.settling
    ) {
      // POO-415: a REAL resolve joining a prefetch flight adopts its
      // consequences — from this point the joined sync's failure handling must
      // behave like a real operation again (a session-ending auth failure it
      // hits ends the session; the destructive temporary-failure cleanup runs).
      // The intent object is read by syncAdminConnections at catch time, so the
      // flip lands no matter how far the flight already progressed.
      existing.prefetchIntent.prefetch = false
      return existing.promise
    }
    // The epoch this resolve started under — the reference the sync's
    // pre-clear commit epoch is compared against below. The fence/account
    // generations ride along as the join reference (see the join above); the
    // intent object is what syncAdminConnections reads at catch time, so a
    // later REAL join (see above) can retire the prefetch consequences.
    const resolveStartEpoch = productSpaceSelectionInvalidationEpoch
    const resolveStartFenceGeneration = getRuntimeFenceGeneration()
    const resolveStartAccountGeneration = getTrustedAccountGeneration()
    const prefetchIntent = options?.prefetchIntent ?? { prefetch: false }
    const pending = (async (): Promise<ProductSpaceConnectionSelection> => {
      const synced = await syncAdminConnections({
        adminUrl, manager: getCredentialManager(), sessions, deps,
        requiredScope: scope,
        prefetchIntent,
      })
      if (!synced.defaultConnection) throw new Error('Space compute is not ready')
      const selection = { connectionSlug: synced.defaultConnection, model: synced.defaultModel }
      // POO-415 review: the sync reports the invalidation epoch observed at
      // its commit BEFORE its own optional digest clear. Only when that
      // equals the epoch this resolve STARTED under was the table still the
      // latest committed one for the whole flight — any intervening
      // invalidation (the concurrent other-path sync that submitted a newer
      // table, a session end, or this older sync's own digest clear when it
      // lands after the newer commit) makes the two differ and fences the
      // stale result out of the cache. A resolve with no intervening
      // invalidation — the cold-start first sync included — still caches.
      if (synced.selectionCacheEpochAtCommit === resolveStartEpoch) {
        productSpaceSelectionCache.set(cacheKey, {
          selection,
          expiresAt: Date.now() + PRODUCT_SPACE_SELECTION_TTL_MS,
        })
      }
      return selection
    })()
    inFlightProductSpaceSelections.set(cacheKey, {
      promise: pending,
      invalidationEpoch: resolveStartEpoch,
      fenceGeneration: resolveStartFenceGeneration,
      accountGeneration: resolveStartAccountGeneration,
      prefetchIntent,
    })
    void pending.catch(() => {}).finally(() => {
      if (inFlightProductSpaceSelections.get(cacheKey)?.promise === pending) {
        inFlightProductSpaceSelections.delete(cacheKey)
      }
    })
    return pending
  }

  // POO-248: single-flight bounded token refresh for the App runtime's Admin
  // calls, reusing createPublicAdminClient().refresh + persistRefreshedTokens
  // under this coordinator's runExclusive CAS. Never switches account or
  // origin, and never runs endAdminSession inline (which would deadlock on
  // coordinator drain before the 401 maps to host_auth_failed).
  const inFlightAppRuntimeRefreshes = new Map<string, Promise<AppRuntimeAdminSessionRefreshResult | null>>()
  appRuntimeAdminSessionRefresher = async ({ accountId, adminOrigin }) => {
    const key = JSON.stringify([accountId, adminOrigin])
    const existing = inFlightAppRuntimeRefreshes.get(key)
    if (existing) return existing

    const pending = (async (): Promise<AppRuntimeAdminSessionRefreshResult | null> => {
      try {
        const currentAdminUrl = getAdminUrl()
        if (!currentAdminUrl || currentAdminUrl !== adminOrigin) return null
        const manager = getCredentialManager()
        const initialSession = await sessions.capture(manager)
        if (
          !initialSession
          || initialSession.tokens.userId !== accountId
          || !initialSession.tokens.refreshToken
          || !await sessions.isCurrent(manager, initialSession)
        ) {
          return null
        }
        const refreshed = await createPublicAdminClient(currentAdminUrl)
          .refresh(initialSession.tokens.refreshToken)
        if (getAdminUrl() !== adminOrigin) return null
        const refreshedSession = await persistRefreshedTokens(
          manager,
          sessions,
          initialSession,
          refreshed,
          () => getAdminUrl() === adminOrigin,
        )
        if (!refreshedSession) return null
        const postAdminUrl = getAdminUrl()
        if (
          !postAdminUrl
          || postAdminUrl !== adminOrigin
          || refreshedSession.tokens.userId !== accountId
          || !await sessions.isCurrent(manager, refreshedSession)
        ) {
          return null
        }
        return {
          accountId: refreshedSession.tokens.userId,
          adminOrigin: postAdminUrl,
        }
      } catch {
        return null
      }
    })().finally(() => {
      if (inFlightAppRuntimeRefreshes.get(key) === pending) {
        inFlightAppRuntimeRefreshes.delete(key)
      }
    })
    inFlightAppRuntimeRefreshes.set(key, pending)
    return pending
  }

  // POO-242: every successful connection sync happens right after the stored
  // Admin access token was validated or refreshed (`ensureValidTokens`) and
  // the managed connections were (re)committed locally. Re-running the host's
  // LLM connection resolution + `reinitializeAuth` here is the bounded
  // "attempt on refresh completion" retry for a startup whose resolution ran
  // before the credentials/config were ready — one attempt per changed
  // committed set, never a polling loop. `deps.sessionManager` is dereferenced
  // lazily so hosts that replace it after registration are still observed;
  // hosts registered without a session manager (or without `reinitializeAuth`)
  // simply no-op instead of throwing a caught TypeError on every sync.
  adminConnectionsSyncedListener = () => deps.sessionManager?.reinitializeAuth?.()

  // One-shot trusted credential restore for the synchronous authenticated-
  // account mirror: reads the persisted Admin credentials once and commits
  // either `authenticated(accountId)` or the explicitly confirmed
  // `signed_out`. Main awaits this before creating the first window so the
  // webview attach gate never decides on the fail-closed `unknown` state in
  // practice; until it resolves the gate refuses every partition.
  let initialSyncAccountRestore: Promise<void> | null = null
  const captureInitialSyncTrustedProductSpaceAccount = (): Promise<void> => {
    initialSyncAccountRestore ??= (async () => {
      try {
        const manager = getCredentialManager()
        // Discriminative read: `signed_out` is committed ONLY when the
        // credential store confirms the admin token does not exist. A
        // store that exists but cannot be read, decrypted or validated
        // stays `unknown` (the sync gate refuses everything) so a corrupt
        // credentials.enc is never mistaken for a signed-out device.
        const presence = await manager.inspectAdminCredentialPresence()
        if (presence.status === 'unreadable_or_invalid') {
          deps.platform.logger.warn(
            '[Admin] persisted Admin credentials are unreadable or invalid; the sync gate stays fail-closed:',
            presence.reason,
          )
          return
        }
        if (presence.status === 'absent') {
          setSyncTrustedProductSpaceAccountId(null)
          return
        }
        // Credential found: resolve the live session snapshot for its user.
        const snapshot = await sessions.capture(manager)
        if (!snapshot) {
          deps.platform.logger.warn(
            '[Admin] persisted Admin credentials exist but no session snapshot could be captured; the sync gate stays fail-closed',
          )
          return
        }
        setSyncTrustedProductSpaceAccountId(snapshot.tokens.userId)
      } catch (error) {
        deps.platform.logger.warn(
          '[Admin] initial ProductSpace account restore failed; the sync gate stays fail-closed:',
          error instanceof Error ? error.message : String(error),
        )
        // Deliberately NOT committed to signed_out: an unreadable credential
        // store is `unknown`, and the sync gate refuses everything.
      }
    })()
    initialSyncAccountRestorePromise = initialSyncAccountRestore
    return initialSyncAccountRestore
  }
  void captureInitialSyncTrustedProductSpaceAccount()

  // The ProductSpace runtime derives the account from this trusted session
  // snapshot instead of trusting RPC arguments. Registered by the admin
  // handler module because only it owns the session coordinator.
  setTrustedProductSpaceAccountProvider(async (): Promise<string | null> => {
    try {
      const adminUrl = requireAdminUrl()
      const manager = getCredentialManager()
      const snapshot = await sessions.capture(manager)
      if (!snapshot) {
        return null
      }
      return snapshot.tokens.userId
    } catch {
      return null
    }
  })

  // Only this coordinator owns the token snapshot. Reports for account A
  // remain queued during account B's session; the AdminClient methods disable
  // mutable credential refresh and cannot transplant B's token into A's work.
  const installationSession = async (accountId: string, originalOrigin?: string) => {
    const adminUrl = requireAdminUrl(), manager = getCredentialManager()
    if (originalOrigin !== undefined && adminUrl !== originalOrigin) throw new Error('Original billing origin changed')
    const snapshot = await sessions.capture(manager)
    if (!snapshot || snapshot.tokens.userId !== accountId || !await sessions.isCurrent(manager,snapshot)) {
      throw new Error('Original installation account is not the current trusted session')
    }
    const refreshed = await ensureValidTokens(adminUrl, manager, sessions, deps, snapshot)
    if (!refreshed.tokens || !refreshed.session || refreshed.tokens.userId !== accountId
      || !await sessions.isCurrent(manager, refreshed.session) || requireAdminUrl() !== adminUrl) {
      throw new Error('Original installation session changed during token recovery')
    }
    return { client: new AdminClient(adminUrl), accessToken: refreshed.tokens.accessToken }
  }
  setNativeInstallationTransport({
    admit: async (accountId,input) => { const session = await installationSession(accountId); return session.client.admitNativeInstallation(session.accessToken,input) },
    report: async (accountId,input) => { const session = await installationSession(accountId); return session.client.reportNativeInstallation(session.accessToken,input) },
  })
  // POO-229: an App's AirDrop publish binding gets its single sign-on ticket
  // through the same original-identity session as installation and billing. The
  // account must still be the current trusted session when asked, so a signed
  // out, switched or ended account can never mint a ticket for its old identity.
  setPublishTicketIssuer({
    issue: async (accountId): Promise<PublishTicketOutcome> => {
      try {
        const manager = getCredentialManager()
        const snapshot = await sessions.capture(manager)
        if (!snapshot || snapshot.tokens.userId !== accountId || !await sessions.isCurrent(manager, snapshot)) {
          return { ok: false, reason: 'session_unavailable' }
        }
        const session = await installationSession(accountId)
        const ticket = await session.client.issueAirdropSsoTicket(session.accessToken, { signal: AbortSignal.timeout(15_000) })
        return { ok: true, ticket: ticket.ticket }
      } catch (error) {
        if (error instanceof AdminSessionChangedError
          || error instanceof AdminError && (error.status === 401 || error.errorCode === 'UNAUTHORIZED')) {
          return { ok: false, reason: 'session_unavailable' }
        }
        return { ok: false, reason: 'failed', errorCode: error instanceof AdminError ? error.errorCode : 'LOCAL_ERROR' }
      }
    },
  })
  const billingSession = async (scope: { accountId: string; adminOrigin: string }) => installationSession(scope.accountId, scope.adminOrigin)
  const billingOptions = () => ({ signal: AbortSignal.timeout(5_000) })
  setBrowserPolicyReader(async scope => {
    const session = await billingSession(scope)
    return session.client.getBrowserPolicy(session.accessToken, scope.productSpaceId, billingOptions())
  })
  setAssistantBillingTransport(createAssistantBillingTransport(billingSession), async () => {
    const manager = getCredentialManager(), adminOrigin = getAdminUrl()
    if (!adminOrigin) return null
    const snapshot = await sessions.capture(manager)
    if (!snapshot || !await sessions.isCurrent(manager, snapshot)) return null
    return { accountId: snapshot.tokens.userId, adminOrigin }
  })

  // POO-260 U-C13: the memory user-switch cache fetcher — same shape as the
  // trusted product-space list fetcher (adminUrl + current-session token
  // resolved here, per call). Typed memory outcomes (pm_disabled /
  // pm_feature_disabled / pm_unavailable) are rethrown so
  // refreshMemorySpaceSwitchCache owns them (D7/D8: cache write-off, ops-flag
  // clear, cache untouched); every other local failure resolves to the
  // structured "not fetched" result and never escapes.
  setMemoryCapabilitiesFetcher(async scope => {
    try {
      const adminUrl = requireAdminUrl()
      const manager = getCredentialManager()
      const tokenResult = await ensureValidTokens(adminUrl, manager, sessions, deps)
      if (!tokenResult.tokens) return { ok: false as const, reason: 'not_logged_in' as const }
      const client = new MemoryAdminClient({
        adminUrl,
        accountId: scope.accountId,
        productSpaceId: scope.productSpaceId,
        accessToken: tokenResult.tokens.accessToken,
      })
      const capabilities = await client.getCapabilities(scope.productSpaceId)
      return { ok: true as const, capabilities }
    } catch (error) {
      if (
        error instanceof MemoryDisabledError
        || error instanceof MemoryFeatureDisabledError
        || error instanceof MemoryUnavailable
      ) {
        throw error
      }
      return { ok: false as const, reason: 'fetcher_error' as const }
    }
  })
  // POO-260 U-C13: 提交空间/撤销提交（runtime fence 变更）是第二个刷新时机。
  // Once-per-process; the listener itself is synchronous registration and the
  // refresh inside is fire-and-forget + single-flight + silent.
  installMemorySwitchScopeListener()

  // POO-260 U-C4/C5: 提取排水的生产客户端工厂——与 capabilities 取数器同一
  // 鉴权链路（ensureValidTokens 的 bearer 交给 MemoryAdminClient 的 fetch
  // transport）。未登录 → null（排水跳过）；SessionManager 只见本工厂接口。
  setMemoryAdminSessionFactory(async scope => {
    try {
      const adminUrl = requireAdminUrl()
      const manager = getCredentialManager()
      const tokenResult = await ensureValidTokens(adminUrl, manager, sessions, deps)
      if (!tokenResult.tokens) return null
      return new MemoryAdminClient({
        adminUrl,
        accountId: scope.accountId,
        productSpaceId: scope.productSpaceId,
        accessToken: tokenResult.tokens.accessToken,
      })
    } catch {
      // 鉴权链路故障按「本次不可用」处理：排水方按 MemoryUnavailable 语义退避。
      return null
    }
  })

  // The Main-side switch transaction verifies the target space against the
  // account's contract-validated visible list (server-authoritative). The
  // failure mode is typed: an Admin server speaking an incompatible
  // ProductSpace contract is preserved as `product_space_contract_unsupported`
  // so PREPARE/target-revalidation/COMMIT all fail closed into
  // contract-blocked — it must never masquerade as a transient outage.
  setTrustedProductSpaceListFetcher(async (): Promise<TrustedProductSpaceListResult> => {
    try {
      const adminUrl = requireAdminUrl()
      const manager = getCredentialManager()
      const tokenResult = await ensureValidTokens(adminUrl, manager, sessions, deps)
      if (!tokenResult.tokens) return { ok: false, errorCode: 'service_unavailable' }
      const client = createAuthenticatedAdminClient(adminUrl, manager, sessions, {
        session: tokenResult.session,
      })
      const list = await client.listProductSpaces(tokenResult.tokens.accessToken)
      return {
        ok: true,
        list: {
          personalProductSpaceId: list.personalProductSpaceId,
          productSpaces: list.productSpaces.map(space => ({
            id: space.id,
            kind: space.kind,
            name: space.name,
            accessMode: space.accessMode,
          })),
        },
      }
    } catch (error) {
      if (
        error instanceof AdminError
        && error.errorCode === 'product_space_contract_unsupported'
      ) {
        return { ok: false, errorCode: 'product_space_contract_unsupported' }
      }
      return { ok: false, errorCode: 'service_unavailable' }
    }
  })

  type ProductSpaceDenialOrigin = 'remote_authority' | 'local_scope_guard'

  /**
   * Typed denial representation: the origin is a DECLARED readonly field on
   * an AdminError subclass — no dynamic property attachment, no forced
   * casts. `instanceof` + the field give the revocation policy an auditable
   * discriminator.
   */
  class ProductSpaceDenialError extends AdminError {
    readonly denialOrigin: ProductSpaceDenialOrigin

    constructor(
      message: string,
      errorCode: AdminErrorCode,
      origin: ProductSpaceDenialOrigin,
      options?: { status?: number; details?: AdminErrorDetails },
    ) {
      super(message, errorCode, options)
      this.name = 'ProductSpaceDenialError'
      this.denialOrigin = origin
    }
  }

  function denialOriginOf(error: unknown): ProductSpaceDenialOrigin | null {
    return error instanceof ProductSpaceDenialError ? error.denialOrigin : null
  }

  /**
   * THE exact-scope revocation primitive shared by every ProductSpace
   * catalog-scope denial (Catalog sync and direct-open resolution alike).
   * ONE switch-lock critical section decides EVERYTHING: the optional
   * latest-wins CAS, the durable authority deletion, and the fence
   * compare-and-revoke — a newer commit can never interleave between the
   * check and the state writes. Failures propagate after both halves ran.
   */
  async function revokeProductSpaceTrustedScope(options: {
    accountId: string
    productSpaceId: string
    /** Fence generation observed when the denial's request entered scope. */
    fenceGeneration: number | null
    /** Latest-wins CAS evaluated inside the critical section. */
    requireLatestInvocation?: () => boolean
    /** Denial invocation identity for the test-observable token. */
    invocation?: number
  }): Promise<'revoked' | 'superseded'> {
    return withSwitchLock(async (): Promise<'revoked' | 'superseded'> => {
      if (options.requireLatestInvocation && !options.requireLatestInvocation()) {
        return 'superseded'
      }
      let firstError: unknown = null
      // SYNCHRONOUS: the authority mutation is a same-tick file operation.
      // There must be NO yield between the final latest CAS, the authority
      // mutation and the fence mutation — a yield here would let a queued R2
      // register a newer invocation inside the critical section and split
      // the linearization.
      try {
        revokeProductSpaceCatalogAuthority(options.accountId, options.productSpaceId)
      } catch (error) {
        firstError = error
      }
      revokeRuntimeProductSpaceFenceIfBoundLocked({
        accountId: options.accountId,
        productSpaceId: options.productSpaceId,
        fenceGeneration: options.fenceGeneration ?? getRuntimeFenceGeneration(),
      })
      if (firstError) throw firstError
      return 'revoked'
    }, {
      phase: 'catalog-authority-revoke',
      accountId: options.accountId,
      productSpaceId: options.productSpaceId,
      invocation: options.invocation ?? -1,
    })
  }

  interface CatalogScopeRevocationPolicy {
    productSpaceId: string
    /**
     * Awaitable fail-closed revocation for EXACTLY this scope. Receives the
     * denial error and the verified scope (account id + the policy's own
     * productSpaceId). Must throw on failure — callOrganization answers
     * CATALOG_SCOPE_REVOKE_FAILED instead of pretending the state closed.
     * Returns 'superseded' when the denial's latest-wins CAS (evaluated
     * INSIDE the revocation critical section) finds a newer committed
     * invocation: the caller then answers REQUEST_SUPERSEDED with zero
     * state writes.
     */
    onDenied: (
      error: AdminError,
      scope: { accountId: string; productSpaceId: string },
    ) => 'superseded' | void | Promise<'superseded' | void>
  }

  interface CallOrganizationOptions<T> {
    onCurrentSuccess?: (
      result: T,
      session: AdminSessionSnapshot,
    ) => void | Promise<void>
    // ALWAYS-SETTLE cleanup contract: runs exactly once after the callback
    // has settled — whether the session-current CAS applied, was skipped, or
    // the commit-zone work threw. Receives the callback result (or null when
    // the callback never completed).
    onSettled?: (result: T | null) => void
    /**
     * Catalog-scope semantics: org/space-level 403/FORBIDDEN and membership
     * denials stay IN-PAGE (login session preserved, only the failing
     * request fails); 401/TOKEN_REVOKED still end the session. The bundled
     * policy makes the deny hook structurally mandatory.
     */
    catalogScope?: CatalogScopeRevocationPolicy
    /**
     * POO-177 scoped-read semantics (billing refresh): a denied read
     * (403/FORBIDDEN/membership/404/enterprise restriction/unreadable DTO)
     * reports the failed refresh WITHOUT ending the session, WITHOUT a
     * catalog deny hook and WITHOUT any revocation — a read refusal proves
     * nothing about membership. Only a true 401/account_disabled still ends
     * the session. Mutually exclusive with `catalogScope`.
     */
    scopedRead?: true
  }

  const callOrganization = async <T extends object>(
    operation: string,
    callback: (
      client: AdminClient,
      accessToken: string,
      userId: string,
      authority: { assertCurrent: () => Promise<void>; downloadFetch: typeof fetch },
    ) => Promise<T>,
    optionsOrOnCurrentSuccess?:
      | CallOrganizationOptions<T>
      | ((
        result: T,
        session: AdminSessionSnapshot,
      ) => void | Promise<void>),
    // Legacy positional ALWAYS-SETTLE cleanup contract (non-catalog callers).
    legacyOnSettled?: (result: T | null) => void,
  ) => {
    const objectOptions = typeof optionsOrOnCurrentSuccess === 'object' && optionsOrOnCurrentSuccess !== null
      ? optionsOrOnCurrentSuccess as CallOrganizationOptions<T>
      : null
    const onCurrentSuccess = objectOptions
      ? objectOptions.onCurrentSuccess
      : optionsOrOnCurrentSuccess as ((result: T, session: AdminSessionSnapshot) => void | Promise<void>) | undefined
    const onSettled = objectOptions ? objectOptions.onSettled : legacyOnSettled
    // Presence of a catalogScope policy enables catalog-scope error
    // semantics AND carries the mandatory deny hook: a ProductSpace handler
    // cannot opt into scoped 403s while forgetting the fail-closed
    // revocation.
    const catalogScope = objectOptions?.catalogScope ?? null
    const scopedRead = objectOptions?.scopedRead ?? false
    if (catalogScope && scopedRead) {
      throw new Error('callOrganization: catalogScope and scopedRead are mutually exclusive')
    }
    let requestContext: AdminRequestContext | null = null
    let manager: CredentialManager | null = null
    let settledResult: T | null = null
    let verifiedUserId: string | null = null
    try {
      const adminUrl = requireAdminUrl()
      manager = getCredentialManager()
      const tokenResult = await ensureValidTokens(
        adminUrl,
        manager,
        sessions,
        deps,
      )
      if (!tokenResult.tokens) {
        if (tokenResult.stale) return staleAdminSessionResult()
        return {
          success: false as const,
          ...(tokenResult.authError ?? {
            errorCode: 'UNAUTHORIZED',
            message: 'Admin session is not logged in',
          }),
        }
      }
      if (tokenResult.accessMode === 'offline') {
        return {
          success: false as const,
          errorCode: 'NETWORK_ERROR',
          message: tokenResult.warning ?? 'Failed to reach admin server',
        }
      }
      requestContext = { session: tokenResult.session }
      verifiedUserId = tokenResult.tokens.userId
      const assertCurrent = async () => {
        if (!manager || !requestContext || !await sessions.isCurrent(manager, requestContext.session)) throw new AdminSessionChangedError()
      }
      const downloadFetch = (async (input, init) => {
        await assertCurrent()
        const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url
        if (new URL(url).origin !== new URL(adminUrl).origin) throw new AdminError('Skill download origin is invalid', 'FORBIDDEN')
        const headers = new Headers(init?.headers)
        headers.set('Authorization', `Bearer ${requestContext!.session.tokens.accessToken}`)
        const response = await fetch(input, { ...init, headers, redirect: 'error' })
        await assertCurrent()
        return response
      }) as typeof fetch
      const result = await callback(
        createAuthenticatedAdminClient(
          adminUrl,
          manager,
          sessions,
          requestContext,
        ),
        tokenResult.tokens.accessToken,
        tokenResult.tokens.userId,
        { assertCurrent, downloadFetch },
      )
      settledResult = result
      const current = onCurrentSuccess
        ? await sessions.mutateIfCurrent(
            manager,
            requestContext.session,
            async () => onCurrentSuccess!(result, requestContext!.session),
          ).then(applied => applied.applied)
        : await sessions.isCurrent(manager, requestContext.session)
      if (!current) return staleAdminSessionResult()
      return { success: true as const, ...result }
    } catch (error) {
      if (error instanceof AdminSessionChangedError) {
        return staleAdminSessionResult()
      }
      const sessionEnding = catalogScope || scopedRead
        ? isSessionEndingCatalogScopedError(error)
        : isSessionEndingAuthFailure(error)
      if (sessionEnding) {
        if (!manager || !requestContext) return staleAdminSessionResult()
        const ended = await endAdminSession(
          manager,
          deps,
          sessions,
          requestContext.session,
          'organization_request_failed',
        )
        if (!ended) return staleAdminSessionResult()
      } else if (
        catalogScope
        && error instanceof AdminError
        && classifyAdminAuthorizationFailure(
          error,
          { catalogScoped: true },
        ) === 'catalog_scope'
      ) {
        // The space itself denied this member: revoke that space's trusted
        // state BEFORE answering so installs/opens/uninstalls and launch
        // resolution fail closed while the login session survives. The
        // revocation is AWAITED — the response is only produced after the
        // durable fail-closed outcome (or its failure) is known. The
        // latest-wins CAS is evaluated INSIDE the revocation's critical
        // section and may still return 'superseded'.
        try {
          const verdict = await catalogScope.onDenied(
            error,
            {
              accountId: verifiedUserId ?? '',
              productSpaceId: catalogScope.productSpaceId,
            },
          )
          if (verdict === 'superseded') {
            log?.warn(
              `[Admin] ${operation} catalog-scope denial is stale (a newer request already committed); zero state writes`,
            )
            return {
              success: false as const,
              errorCode: 'REQUEST_SUPERSEDED',
              message: 'A newer ProductSpace catalog request replaced this one',
            }
          }
        } catch (revokeError) {
          log?.warn(
            `[Admin] ${operation} catalog-scope revocation failed:`,
            revokeError instanceof Error ? revokeError.message : String(revokeError),
          )
          return {
            success: false as const,
            errorCode: 'CATALOG_SCOPE_REVOKE_FAILED',
            message: 'The denied ProductSpace state could not be durably revoked',
          }
        }
      }
      const adminError = toAdminRpcError(error)
      log?.warn(`[Admin] ${operation} failed:`, adminError.message)
      return { success: false as const, ...adminError }
    } finally {
      onSettled?.(settledResult)
    }
  }

  server.handle(RPC_CHANNELS.admin.LOGIN, async (_ctx, identifier: unknown, password: unknown) => {
    const input = AdminLoginRpcInputSchema.safeParse({ identifier, password })
    if (!input.success) {
      return adminInputError('INVALID_CREDENTIALS')
    }

    const loginAttempt = await sessions.beginLoginAttempt()
    // POO-223: one diagnostic line per stage (start → server result → local
    // save → outcome), each carrying the same error code the renderer gets.
    const diag = startLoginDiag('password')
    try {
      const adminUrl = requireAdminUrl()
      const manager = getCredentialManager()
      const client = createPublicAdminClient(adminUrl)
      const login = await client.login(input.data.identifier, input.data.password)
      diag.serverResult()
      const session = await completeAdminLogin({
        adminUrl,
        manager,
        login,
        loginAttempt,
        sessions,
        deps,
        onSyncFailure: error => logPostLoginSyncFailure(log, error),
      })
      if (!session || !await sessions.isCurrent(manager, session)) {
        diag.localSave(false, LOCAL_ADMIN_ERROR_CODES.sessionChanged)
        diag.finished(false, staleAdminSessionResult())
        return staleAdminSessionResult()
      }
      diag.localSave(true)
      diag.finished(true)
      invalidateAllCreatorArtifactCaches()

      return { success: true, user: login.user }
    } catch (error) {
      const adminError = toAdminRpcError(error)
      diag.stageFailure(adminError)
      diag.finished(false, adminError)
      log?.warn('[Admin] login failed:', adminError.message)
      return { success: false, ...adminError }
    }
  })

  server.handle(RPC_CHANNELS.admin.GET_AUTH_CONFIG, async () => {
    try {
      return await createPublicAdminClient(requireAdminUrl()).getAuthConfig()
    } catch (error) {
      const adminError = toAdminRpcError(error)
      log?.warn('[Admin] getAuthConfig failed:', adminError.message)
      return { phoneAuthEnabled: false, ...adminError }
    }
  })

  server.handle(RPC_CHANNELS.admin.GET_PHONE_AUTH_CHALLENGE_CONFIG, async () => {
    try {
      const result = await createPublicAdminClient(
        requireAdminUrl(),
      ).getPhoneAuthChallengeConfig()
      return { success: true, ...result }
    } catch (error) {
      const adminError = toAdminRpcError(error)
      log?.warn('[Admin] getPhoneAuthChallengeConfig failed:', adminError.message)
      return { success: false, ...adminError }
    }
  })

  server.handle(
    RPC_CHANNELS.admin.SEND_PHONE_AUTH_CODE,
    async (_ctx, phone: unknown, challengeToken: unknown) => {
      const input = SendPhoneAuthCodeRpcInputSchema.safeParse({ phone, challengeToken })
      if (!input.success) {
        return adminInputError(hasValidationIssue(input.error.issues, 'phone')
          ? 'invalid_phone'
          : 'phone_auth_configuration_error')
      }

      try {
        const result = await createPublicAdminClient(requireAdminUrl())
          .sendPhoneAuthCode(input.data)
        return { success: true, ...result }
      } catch (error) {
        const adminError = toAdminRpcError(error)
        log?.warn('[Admin] sendPhoneAuthCode failed:', adminError.message)
        return { success: false, ...adminError }
      }
    },
  )

  server.handle(
    RPC_CHANNELS.admin.VERIFY_PHONE_AUTH_CODE,
    async (_ctx, phone: unknown, code: unknown) => {
      const input = VerifyPhoneAuthCodeRpcInputSchema.safeParse({ phone, code })
      if (!input.success) {
        return adminInputError(hasValidationIssue(input.error.issues, 'phone')
          ? 'invalid_phone'
          : 'verification_code_invalid')
      }

      const loginAttempt = await sessions.beginLoginAttempt()
      const diag = startLoginDiag('phone_code')
      try {
        const adminUrl = requireAdminUrl()
        const manager = getCredentialManager()
        const login = await createPublicAdminClient(adminUrl)
          .verifyPhoneAuthCode(input.data)
        diag.serverResult()
        const session = await completeAdminLogin({
          adminUrl,
          manager,
          login,
          loginAttempt,
          sessions,
          deps,
          onSyncFailure: error => logPostLoginSyncFailure(log, error),
        })
        if (!session || !await sessions.isCurrent(manager, session)) {
          diag.localSave(false, LOCAL_ADMIN_ERROR_CODES.sessionChanged)
          diag.finished(false, staleAdminSessionResult())
          return staleAdminSessionResult()
        }
        diag.localSave(true)
        diag.finished(true)
        invalidateAllCreatorArtifactCaches()
        return {
          success: true,
          user: login.user,
          isNewUser: login.isNewUser,
        }
      } catch (error) {
        const adminError = toAdminRpcError(error)
        diag.stageFailure(adminError)
        diag.finished(false, adminError)
        log?.warn('[Admin] verifyPhoneAuthCode failed:', adminError.message)
        return { success: false, ...adminError }
      }
    },
  )

  // POO-338: the desktop browser-login flow. INIT mints a flow — no session
  // participates, the browser session is the consent authority — and POLL
  // presents BOTH init secrets. The two channels are deliberately separate:
  // POLL fires once per second for up to the flow's TTL, and a failed poll is
  // a transient the renderer retries, while a successful ready consumes the
  // flow exactly once and must run the same completeAdminLogin chain (login
  // attempt fencing, token storage, connection sync) as the password login.
  // POO-401: the renderer may pass the optional UI-language input; absent or
  // undefined keeps the historical empty body, unknown keys are rejected by
  // the strict schema.
  server.handle(RPC_CHANNELS.admin.DESKTOP_LOGIN_INIT, async (_ctx, rawInput: unknown) => {
    const input = AdminDesktopLoginInitRpcInputSchema.safeParse(rawInput ?? {})
    if (!input.success) {
      return adminInputError('VALIDATION_ERROR')
    }
    try {
      const flow = await createPublicAdminClient(requireAdminUrl())
        .initDesktopLogin(input.data)
      return { success: true, ...flow }
    } catch (error) {
      const adminError = toAdminRpcError(error)
      log?.warn('[Admin] desktopLoginInit failed:', adminError.message)
      return { success: false, ...adminError }
    }
  })

  server.handle(
    RPC_CHANNELS.admin.DESKTOP_LOGIN_POLL,
    async (_ctx, flowId: unknown, pollToken: unknown) => {
      const input = AdminDesktopLoginPollRpcInputSchema.safeParse({ flowId, pollToken })
      if (!input.success) {
        return adminInputError('VALIDATION_ERROR')
      }

      const loginAttempt = await sessions.beginLoginAttempt()
      const diag = startLoginDiag('browser')
      try {
        const outcome = await createPublicAdminClient(requireAdminUrl())
          .pollDesktopLogin(input.data)
        diag.serverResult()
        if (outcome.status !== 'ready') {
          // Keep-waiting and terminal refusals are answers, not failures: the
          // renderer decides whether to keep polling (pending / transient
          // transport) or to stop (denied / expired).
          return { success: true, status: outcome.status }
        }
        const session = await completeAdminLogin({
          adminUrl: requireAdminUrl(),
          manager: getCredentialManager(),
          login: outcome,
          loginAttempt,
          sessions,
          deps,
          onSyncFailure: error => logPostLoginSyncFailure(log, error),
        })
        if (!session || !await sessions.isCurrent(getCredentialManager(), session)) {
          diag.localSave(false, LOCAL_ADMIN_ERROR_CODES.sessionChanged)
          diag.finished(false, staleAdminSessionResult())
          return staleAdminSessionResult()
        }
        diag.localSave(true)
        diag.finished(true)
        invalidateAllCreatorArtifactCaches()
        return { status: 'ready', success: true, user: outcome.user }
      } catch (error) {
        const adminError = toAdminRpcError(error)
        diag.stageFailure(adminError)
        diag.finished(false, adminError)
        log?.warn('[Admin] desktopLoginPoll failed:', adminError.message)
        return { success: false, ...adminError }
      }
    },
  )

  server.handle(RPC_CHANNELS.admin.SET_PASSWORD, async (_ctx, password: unknown) => {
    const input = SetAdminPasswordRpcInputSchema.safeParse({ password })
    if (!input.success) {
      return adminInputError('VALIDATION_ERROR')
    }

    let requestContext: AdminRequestContext | null = null
    let manager: CredentialManager | null = null
    try {
      const adminUrl = requireAdminUrl()
      manager = getCredentialManager()
      const tokenResult = await ensureValidTokens(
        adminUrl,
        manager,
        sessions,
        deps,
      )
      if (!tokenResult.tokens) {
        if (tokenResult.stale) return staleAdminSessionResult()
        return {
          success: false,
          ...(tokenResult.authError ?? {
            errorCode: 'UNAUTHORIZED',
            message: 'Admin session is not logged in',
          }),
        }
      }
      if (tokenResult.accessMode === 'offline') {
        return {
          success: false,
          errorCode: 'NETWORK_ERROR',
          message: tokenResult.warning ?? 'Failed to reach admin server',
        }
      }

      requestContext = { session: tokenResult.session }
      const result = await createAuthenticatedAdminClient(
        adminUrl,
        manager,
        sessions,
        requestContext,
      )
        .setPassword(tokenResult.tokens.accessToken, input.data)
      if (!await sessions.isCurrent(manager, requestContext.session)) {
        return staleAdminSessionResult()
      }
      return { success: result.success }
    } catch (error) {
      if (error instanceof AdminSessionChangedError) {
        return staleAdminSessionResult()
      }
      if (isSessionEndingAuthFailure(error)) {
        if (!manager || !requestContext) return staleAdminSessionResult()
        const ended = await endAdminSession(
          manager,
          deps,
          sessions,
          requestContext.session,
          'password_changed',
        )
        if (!ended) return staleAdminSessionResult()
      }
      const adminError = toAdminRpcError(error)
      log?.warn('[Admin] setPassword failed:', adminError.message)
      return { success: false, ...adminError }
    }
  })

  // POO-415: concurrent VALIDATE calls (boot gate, pre-send check, the
  // post-wakeup revalidation) share ONE in-flight round trip per admin origin
  // instead of stacking duplicate request groups. Single-flight ONLY — the
  // result is never cached and each settled run removes its own entry, so the
  // next validate always performs a fresh remote check (an account-disabled
  // verdict is a security decision and must never ride a stale answer).
  const runAdminValidate = async (adminUrl: string) => {
    const manager = getCredentialManager()
    const tokenResult = await ensureValidTokens(
      adminUrl,
      manager,
      sessions,
      deps,
    )
    if (!tokenResult.tokens) {
      if (tokenResult.stale) {
        return staleAdminValidationResult()
      }
      if (tokenResult.authError) {
        return { loggedIn: false, ...tokenResult.authError }
      }
      return { loggedIn: false }
    }
    if (tokenResult.accessMode === 'offline') {
      const committed = await sessions.mutateIfCurrent(
        manager,
        tokenResult.session,
        async () => {
          markCatalogAccessOfflineForAccount(tokenResult.tokens.userId)
          return {
            loggedIn: true as const,
            user: adminUserFromStoredTokens(tokenResult.tokens),
            configVersion: getAdminConfigVersion() ?? 'offline',
            offline: true as const,
          }
        },
      )
      return committed.applied
        ? committed.value!
        : staleAdminValidationResult()
    }

    const requestContext: AdminRequestContext = {
      session: tokenResult.session,
    }
    try {
      const client = createAuthenticatedAdminClient(
        adminUrl,
        manager,
        sessions,
        requestContext,
      )
      // POO-415 (rule 02): the validate round trip and the two best-effort
      // capability refreshes start AT THE SAME TIME and the handler waits for
      // all three, so both remote caches are fresh when a SUCCESS response
      // returns — only the serial waiting changed. Each refresh still
      // swallows its own failure (it can never reject), so the rejection that
      // reaches the outer catch below is still the validate() error ONLY.
      const validateOutcome = await Promise.all([
        (async (): Promise<
          | { kind: 'validated'; validation: Awaited<ReturnType<typeof client.validate>> }
          | { kind: 'ended'; error: unknown }
          | { kind: 'stale' }
        > => {
          try {
            return { kind: 'validated', validation: await client.validate(tokenResult.tokens.accessToken) }
          } catch (error) {
            // POO-314 review F2: the refresh-boundary classification applies to
            // the validate() call ONLY. A business 403 thrown by
            // syncAdminConnections (or the capability refreshes) must never
            // delete credentials through the boundary classifier. Sync
            // failures keep their own sync_failed path below; non-boundary
            // validate failures fall through to the outer temporary/offline
            // handling.
            if (isSessionEndingRefreshBoundaryFailure(error)) {
              const ended = await endAdminSession(
                manager,
                deps,
                sessions,
                requestContext.session,
                'validate_failed',
              )
              if (!ended) return { kind: 'stale' }
              return { kind: 'ended', error }
            }
            throw error
          }
        })(),
        refreshGenerativeUiRemoteCapability(client, tokenResult.tokens.accessToken),
        refreshWebAppArtifactPolicy(client, tokenResult.tokens.accessToken),
      ]).then(([outcome]) => outcome)
      if (validateOutcome.kind === 'stale') return staleAdminValidationResult()
      if (validateOutcome.kind === 'ended') {
        return { loggedIn: false, ...toAdminRpcError(validateOutcome.error) }
      }
      const validation = validateOutcome.validation
      if (!validation.valid) {
        // POO-314: only a DEFINITE negative verdict ends the session. A bare
        // `{valid:false}` with no code (a server that has not shipped POL-333,
        // or a code this build does not know) is undiagnosed: keep the stored
        // credentials and answer offline like a temporary failure — the next
        // definite answer (401/TOKEN_*/ACCOUNT_DISABLED) is what deletes them.
        if (!isDefiniteValidateVerdict(validation)) {
          // POO-314 review F9: one diagnostic line per keep-credential
          // decision, so field logs can explain a persistent offline state.
          writeDiagEvent({
            event: 'admin_validate_kept_offline',
            ...(validation.code ? { code: validation.code } : {}),
          })
          const committed = await sessions.mutateIfCurrent(
            manager,
            tokenResult.session,
            async () => {
              markCatalogAccessOfflineForAccount(tokenResult.tokens.userId)
              return {
                loggedIn: true as const,
                user: adminUserFromStoredTokens(tokenResult.tokens),
                configVersion: getAdminConfigVersion() ?? 'offline',
                offline: true as const,
              }
            },
          )
          return committed.applied
            ? committed.value!
            : staleAdminValidationResult()
        }
        const ended = await endAdminSession(
          manager,
          deps,
          sessions,
          requestContext.session,
          'validate_failed',
        )
        if (!ended) return staleAdminValidationResult()
        // POO-314 review F1: carry the verdict's machine code (normalized to
        // the upper-case local vocabulary) as errorCode so the renderer can
        // route TOKEN_EXPIRED to the session-expired login copy. Shape is the
        // same `errorCode` the other validation results use.
        return { loggedIn: false, errorCode: definiteValidateVerdictErrorCode(validation) }
      }
      // The two refreshes above also carry the org-level generativeUI.inline
      // toggle and the web_app artifact policy (POO-102): VALIDATE is the
      // production path that runs on every logged-in boot and after login
      // (before any turn), and the creator-artifact capabilities RPC alone
      // has no production caller, which left the remote switch ineffective.
      const verifiedSession = await persistVerifiedAdminUser(
        manager,
        sessions,
        requestContext.session,
        validation.user,
      )
      if (!verifiedSession) {
        return staleAdminValidationResult()
      }
      requestContext.session = verifiedSession

      if (validation.configVersion !== null && getAdminConfigVersion() !== validation.configVersion) {
        const synced = await syncAdminConnections({
          adminUrl,
          manager,
          sessions,
          session: requestContext.session,
          // Review M2: without deps the committed thinking policy never
          // triggered applyThinkingPolicyChange — VALIDATE is the production
          // path on every login/start-up, exactly when a new policy must
          // reach the already-open sessions.
          deps,
        })
        requestContext.session = synced.session
      }
      if (!await sessions.isCurrent(manager, requestContext.session)) {
        return staleAdminValidationResult()
      }

      return {
        loggedIn: true,
        user: validation.user,
        configVersion: validation.configVersion,
      }
    } catch (error) {
      if (error instanceof AdminSessionChangedError) {
        return staleAdminValidationResult()
      }
      // POO-314 review F2: the refresh-boundary classification lives in the
      // inner catch around client.validate() only. This outer catch therefore
      // never deletes credentials for a sync/capability-refresh failure — a
      // genuine 401 keeps its sync_failed path inside syncAdminConnections,
      // temporary failures answer offline, everything else propagates.
      if (isTemporaryAdminFailure(error)) {
        // POO-314 review F9: one diagnostic line per keep-credential decision.
        writeDiagEvent({
          event: 'admin_validate_kept_offline',
          ...pickDiagFailure(toAdminRpcError(error)),
        })
        const committed = await sessions.mutateIfCurrent(
          manager,
          requestContext.session,
          async () => {
            markCatalogAccessOfflineForAccount(
              requestContext.session.tokens.userId,
            )
            return {
              loggedIn: true as const,
              user: adminUserFromStoredTokens(requestContext.session.tokens),
              configVersion: getAdminConfigVersion() ?? 'offline',
              offline: true as const,
            }
          },
        )
        return committed.applied
          ? committed.value!
          : staleAdminValidationResult()
      }
      throw error
    }
  }

  const inFlightValidations = new Map<string, ReturnType<typeof runAdminValidate>>()
  server.handle(RPC_CHANNELS.admin.VALIDATE, async () => {
    const adminUrl = getAdminUrl()
    if (!adminUrl) {
      return { loggedIn: false }
    }
    const existing = inFlightValidations.get(adminUrl)
    if (existing) return existing
    const pending = runAdminValidate(adminUrl)
    inFlightValidations.set(adminUrl, pending)
    void pending.catch(() => {}).finally(() => {
      if (inFlightValidations.get(adminUrl) === pending) {
        inFlightValidations.delete(adminUrl)
      }
    })
    return pending
  })

  server.handle(RPC_CHANNELS.admin.LOGOUT, async () => {
    const adminUrl = getAdminUrl()
    const manager = getCredentialManager()
    const session = await sessions.captureForLogout(manager)
    if (!session) {
      // Another logout may own the ending marker. No session snapshot does
      // not mean its credentials have disappeared yet.
      return sessions.runExclusive(async () => {
        if ((await manager.inspectAdminCredentialPresence()).status !== 'absent') {
          writeLogoutDiag(false, LOCAL_ADMIN_ERROR_CODES.credentialDeleteFailed)
          return {
            success: false,
            errorCode: LOCAL_ADMIN_ERROR_CODES.credentialDeleteFailed,
            message: 'Local sign-out is not complete. Retry logout.',
          }
        }
        writeLogoutDiag(true)
        return { success: true }
      })
    }

    try {
      const ended = await endAdminSession(
        manager,
        deps,
        sessions,
        session,
        'logout',
        async () => {
          await deleteAdminManagedConnections(manager)
          setAdminConfigVersion(undefined)
        },
        async () => {
          if (!adminUrl) return
          try {
            await createPublicAdminClient(adminUrl)
              .logout(session.tokens.accessToken)
          } catch (error) {
            log?.warn(
              '[Admin] remote logout failed; clearing local state:',
              error instanceof Error ? error.message : String(error),
            )
          }
        },
      )
      if (!ended) {
        writeLogoutDiag(false, LOCAL_ADMIN_ERROR_CODES.sessionChanged)
        return staleAdminSessionResult()
      }

    } catch (error) {
      if (error instanceof AdminCredentialDeletionError) {
        writeLogoutDiag(false, error.errorCode)
        return { success: false, errorCode: error.errorCode, message: error.message }
      }
      throw error
    }

    if (session) clearPromptIdentityProfile(session.tokens.userId)
    writeLogoutDiag(true)
    return { success: true }
  })

  // POO-487 review D5/C1: the shared prompt-identity refresh — SESSION-FENCED
  // (ensureValidTokens + the per-session authenticated client + an isCurrent
  // re-check after the awaited read) so a swapped account's late profile is
  // dropped instead of cached, and the cache key is the fenced session's own
  // userId. Registered so the synchronous resolver can trigger it on staleness.
  const refreshPromptIdentityProfile = async (expectedUserId?: string): Promise<void> => {
    const adminUrl = requireAdminUrl()
    const mgr = getCredentialManager()
    const tokenResult = await ensureValidTokens(adminUrl, mgr, sessions, deps)
    if (!tokenResult.tokens) return
    if (expectedUserId && tokenResult.session.tokens.userId !== expectedUserId) return
    const client = createAuthenticatedAdminClient(adminUrl, mgr, sessions, { session: tokenResult.session })
    const fresh = await client.getMyProfile(tokenResult.tokens.accessToken)
    if (!(await sessions.isCurrent(mgr, tokenResult.session))) return
    cachePromptIdentityProfile(tokenResult.session.tokens.userId, fresh)
  }
  registerPromptIdentityRefresher(refreshPromptIdentityProfile)

  server.handle(RPC_CHANNELS.admin.GET_STATUS, async () => {
    const manager = getCredentialManager()
    const tokens = await manager.getAdminTokens()

    // POO-487: keep the prompt-identity projection warm (TTL-gated,
    // best-effort — the status read never waits for it). The warm-up rides the
    // session-fenced refresh above, never a bare public client.
    if (tokens?.userId && !isPromptIdentityProfileFresh(tokens.userId)) {
      void refreshPromptIdentityProfile(tokens.userId).catch(() => {
        // Warm-up only; the cache keeps its previous value.
      })
    }

    return {
      adminUrl: getAdminUrl(),
      loggedIn: !!tokens,
      userId: tokens?.userId ?? null,
      username: tokens?.username ?? null,
      // POO-487: raw displayName (no username fallback) — the renderer owns
      // the display chain; the avatar rides the same verified store.
      displayName: tokens?.displayName ?? null,
      avatarUrl: tokens?.avatarUrl ?? null,
    }
  })

  // POO-415: the project landing page fires this on mount to warm the
  // compute-selection cache. The handler never throws and never logs — a
  // prefetch failure is zero-consequence by contract (see
  // prefetchProductSpaceSelection).
  server.handle(RPC_CHANNELS.admin.PREFETCH_COMPUTE_SELECTION, () => prefetchProductSpaceSelection())

  // -------------------------------------------------------------------------
  // POO-487: self identity (polo-admin POL-401 §2). Every handler derives the
  // subject from THIS device's trusted Admin session — the renderer never
  // sends a userId — and each edit returns the fresh profile projection so
  // the caller updates its display state from one authoritative read.
  // -------------------------------------------------------------------------

  /** Shared guard: token freshness + the per-session authenticated client. */
  const resolveSelfIdentityCall = async (): Promise<
    | { ok: true; client: AdminClient; accessToken: string; session: AdminSessionSnapshot }
    | { ok: false; result: Record<string, unknown> }
  > => {
    const adminUrl = requireAdminUrl()
    const manager = getCredentialManager()
    const tokenResult = await ensureValidTokens(adminUrl, manager, sessions, deps)
    if (!tokenResult.tokens) {
      if (tokenResult.stale) return { ok: false, result: staleAdminSessionResult() }
      return {
        ok: false,
        result: tokenResult.authError ?? { success: false, errorCode: 'UNAUTHORIZED', message: 'Admin session is not logged in' },
      }
    }
    return {
      ok: true,
      client: createAuthenticatedAdminClient(adminUrl, manager, sessions, { session: tokenResult.session }),
      accessToken: tokenResult.tokens.accessToken,
      session: tokenResult.session,
    }
  }

  const selfIdentityFailure = (error: unknown, op: string): Record<string, unknown> => {
    if (error instanceof AdminSessionChangedError) return staleAdminSessionResult()
    const adminError = toAdminRpcError(error)
    log?.warn(`[Admin] ${op} failed:`, adminError.message)
    return { success: false, ...adminError }
  }

  /** POO-487 review C1: the awaited wire call does NOT own the session. The
   * wielder runs the call, then re-checks `sessions.isCurrent` — an account
   * switch while the call was in flight drops the response (the SAME
   * AdminSessionChangedError fence the per-session token store raises), so
   * account A's late profile can never enter account B's cache or renderer.
   * `accountUserId` comes from the fenced session snapshot itself: the cache
   * key never re-reads the (possibly swapped) credential store.
   * POO-487 review P2: the session RESOLUTION itself is inside the guard —
   * `requireAdminUrl()` / `ensureValidTokens` throwing resolves the SAME
   * `{ success: false, errorCode }` shape through `selfIdentityFailure`
   * instead of rejecting out of the handler (every self-identity channel is
   * a never-throws handler by contract). */
  const wieldSelfIdentityCall = async (
    op: string,
    run: (wielder: { client: AdminClient; accessToken: string }) => Promise<unknown>,
  ): Promise<
    | { ok: true; outcome: unknown; accountUserId: string }
    | { ok: false; result: Record<string, unknown> }
  > => {
    let outcome: unknown
    let resolved: Awaited<ReturnType<typeof resolveSelfIdentityCall>>
    try {
      resolved = await resolveSelfIdentityCall()
      if (!resolved.ok) return { ok: false, result: resolved.result }
      outcome = await run({ client: resolved.client, accessToken: resolved.accessToken })
    } catch (error) {
      return { ok: false, result: selfIdentityFailure(error, op) }
    }
    if (!(await sessions.isCurrent(getCredentialManager(), resolved.session))) {
      return { ok: false, result: staleAdminSessionResult() }
    }
    return { ok: true, outcome, accountUserId: resolved.session.tokens.userId }
  }

  server.handle(RPC_CHANNELS.admin.FETCH_AVATAR_IMAGE, async (_ctx, rawPath: unknown) => {
    // POO-487: the avatarUrl is a PATH-style URL (`/api/avatars/<id>?v=sha`)
    // that only reads with the session bearer — the renderer never gets a
    // directly <img>-able URL. Same-origin /api/avatars/ paths only.
    if (typeof rawPath !== 'string' || !isAvatarImagePath(rawPath)) {
      return adminInputError('VALIDATION_ERROR')
    }
    try {
      const adminUrl = requireAdminUrl()
      const manager = getCredentialManager()
      const tokenResult = await ensureValidTokens(adminUrl, manager, sessions, deps)
      if (!tokenResult.tokens) {
        if (tokenResult.stale) return staleAdminSessionResult()
        return { success: false, ...(tokenResult.authError ?? { errorCode: 'UNAUTHORIZED' as const, message: 'Admin session is not logged in' }) }
      }
      const client = createAuthenticatedAdminClient(adminUrl, manager, sessions, { session: tokenResult.session })
      const image = await client.getAvatarImage(tokenResult.tokens.accessToken, rawPath)
      return { success: true, bytes: image.bytes, mime: image.mime }
    } catch (error) {
      return selfIdentityFailure(error, 'fetchAvatarImage')
    }
  })

  server.handle(RPC_CHANNELS.admin.GET_ME_PROFILE, async () => {
    const wielded = await wieldSelfIdentityCall(
      'getMeProfile',
      ({ client, accessToken }) => client.getMyProfile(accessToken),
    )
    if (!wielded.ok) return wielded.result
    const profile = wielded.outcome as MeProfile
    cachePromptIdentityProfile(wielded.accountUserId, profile)
    return { success: true, profile }
  })

  server.handle(RPC_CHANNELS.admin.UPDATE_ME_PROFILE, async (_ctx, rawInput: unknown) => {
    const input = UpdateMeProfileRpcInputSchema.safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    const name = input.data.displayName.trim()
    if (name.length < 1 || name.length > 64) return adminInputError('VALIDATION_ERROR')
    const wielded = await wieldSelfIdentityCall(
      'updateMeProfile',
      ({ client, accessToken }) => client.updateMyProfile(accessToken, { displayName: name }),
    )
    if (!wielded.ok) return wielded.result
    const profile = wielded.outcome as MeProfile
    cachePromptIdentityProfile(wielded.accountUserId, profile)
    return { success: true, profile }
  })

  server.handle(RPC_CHANNELS.admin.UPLOAD_MY_AVATAR, async (_ctx, rawInput: unknown) => {
    const input = UploadMyAvatarRpcInputSchema.safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    const wielded = await wieldSelfIdentityCall(
      'uploadMyAvatar',
      ({ client, accessToken }) => client.uploadMyAvatar(accessToken, input.data.bytes, input.data.mime),
    )
    if (!wielded.ok) return wielded.result
    return { success: true, avatarUrl: (wielded.outcome as AvatarMutationResponse).avatarUrl }
  })

  server.handle(RPC_CHANNELS.admin.DELETE_MY_AVATAR, async () => {
    const wielded = await wieldSelfIdentityCall(
      'deleteMyAvatar',
      ({ client, accessToken }) => client.deleteMyAvatar(accessToken),
    )
    if (!wielded.ok) return wielded.result
    return { success: true, avatarUrl: (wielded.outcome as AvatarMutationResponse).avatarUrl }
  })

  server.handle(RPC_CHANNELS.admin.UPDATE_MY_ENTERPRISE_MEMBERSHIP_NAME, async (_ctx, rawInput: unknown) => {
    const input = UpdateMyEnterpriseMembershipNameRpcInputSchema.safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    const name = input.data.name.trim()
    if (name.length < 1 || name.length > 64) return adminInputError('VALIDATION_ERROR')
    const wielded = await wieldSelfIdentityCall(
      'updateMyEnterpriseMembershipName',
      ({ client, accessToken }) => client.updateMyEnterpriseMembershipName(accessToken, input.data.enterpriseId, name),
    )
    if (!wielded.ok) return wielded.result
    const profile = wielded.outcome as MeProfile
    cachePromptIdentityProfile(wielded.accountUserId, profile)
    return { success: true, profile }
  })

  server.handle(RPC_CHANNELS.admin.SYNC_CONNECTIONS, async () => {
    try {
      const adminUrl = requireAdminUrl()
      const manager = getCredentialManager()
      // POO-415 review: selectionCacheEpochAtCommit is resolver-internal —
      // the RPC response shape is unchanged (rule 05).
      const { session: _session, selectionCacheEpochAtCommit: _selectionEpoch, ...result } = await syncAdminConnections({
        adminUrl,
        manager,
        sessions,
        deps,
      })
      return { success: true, ...result }
    } catch (error) {
      if (error instanceof AdminSessionChangedError) {
        return staleAdminSessionResult()
      }
      const adminError = toAdminRpcError(error)
      log?.warn('[Admin] syncConnections failed:', adminError.message)
      return { success: false, ...adminError }
    }
  })

  server.handle(
    RPC_CHANNELS.admin.SYNC_APP_CATALOG,
    async (
      _ctx,
      rawOrganizationId: unknown,
      rawOptions?: unknown,
    ): Promise<AppCatalogSyncResult> => {
      const organizationId =
        CatalogOrganizationIdRpcInputSchema.safeParse(rawOrganizationId)
      if (!organizationId.success) {
        return {
          success: false,
          errorCode: 'VALIDATION_ERROR',
          message: 'Organization id is invalid',
        }
      }
      const force = Boolean(
        rawOptions
        && typeof rawOptions === 'object'
        && (rawOptions as Record<string, unknown>).force === true,
      )
      const syncInvocation = ++appCatalogSyncInvocation

      const adminUrl = getAdminUrl()
      if (!adminUrl) {
        return {
          success: false,
          errorCode: 'VALIDATION_ERROR',
          message: 'Admin URL is not configured',
        }
      }
      const manager = getCredentialManager()
      const tokenResult = await ensureValidTokens(
        adminUrl,
        manager,
        sessions,
        deps,
      )
      if (!tokenResult.tokens) {
        if (tokenResult.stale) return staleAdminSessionResult()
        return {
          success: false,
          ...(tokenResult.authError ?? {
            errorCode: 'UNAUTHORIZED',
            message: 'Admin session is not logged in',
          }),
        }
      }

      const accountId = tokenResult.tokens.userId
      const requestContext: AdminRequestContext = {
        session: tokenResult.session,
      }
      const catalogSyncKey = appCatalogScopeKey(accountId, organizationId.data)
      const registeredRequest = await sessions.mutateIfCurrent(
        manager,
        requestContext.session,
        async () => {
          if (!appCatalogAuthorizationEpochByScope.has(catalogSyncKey)) {
            appCatalogAuthorizationEpochByScope.set(catalogSyncKey, 0)
          }
          latestAppCatalogSyncByScope.set(
            catalogSyncKey,
            Math.max(
              latestAppCatalogSyncByScope.get(catalogSyncKey) ?? 0,
              syncInvocation,
            ),
          )
          return currentAppCatalogAuthorizationEpoch(catalogSyncKey)
        },
      )
      if (!registeredRequest.applied) return staleAdminSessionResult()
      const registeredAuthorizationEpoch = registeredRequest.value!
      const isCurrentCatalogSync = () => (
        latestAppCatalogSyncByScope.get(catalogSyncKey) === syncInvocation
        && currentAppCatalogAuthorizationEpoch(catalogSyncKey)
          === registeredAuthorizationEpoch
      )
      const supersededCatalogResult = (): AppCatalogSyncResult => ({
        success: false,
        errorCode: 'REQUEST_SUPERSEDED',
        message: 'A newer app catalog sync replaced this request',
      })
      const cached = getCachedAppCatalog(accountId, organizationId.data)
      if (tokenResult.accessMode === 'offline') {
        const committed = await sessions.mutateIfCurrent(
          manager,
          requestContext.session,
          async (): Promise<AppCatalogSyncResult> => {
            if (!isCurrentCatalogSync()) return supersededCatalogResult()
            const current = getCachedAppCatalog(accountId, organizationId.data)
            if (
              getAppCatalogAccessMode(accountId, organizationId.data) === 'denied'
              || current?.authorizationStatus === 'denied'
            ) {
              // A refresh transport failure is not new authorization evidence.
              // The process-local deny gate is authoritative even when writing
              // its denied snapshot failed and disk still contains an older
              // authorized cache.
              setAppCatalogAccessMode(accountId, organizationId.data, 'denied')
              return {
                success: false,
                errorCode: 'NETWORK_ERROR',
                message: tokenResult.warning ?? 'Failed to reach admin server',
                accessMode: 'denied',
                ...(current
                  ? {
                      catalog: markAppCatalogAccessDenied(current),
                    }
                  : {}),
              }
            }
            if (current?.authorizationStatus === 'authorized') {
              setAppCatalogAccessMode(accountId, organizationId.data, 'offline')
              return {
                success: true,
                catalog: current,
                source: 'cache',
                refreshed: false,
                accessMode: 'offline',
                warningCode: 'NETWORK_ERROR',
                warning: tokenResult.warning ?? 'Failed to reach admin server',
              }
            }
            setAppCatalogAccessMode(accountId, organizationId.data, 'offline')
            return {
              success: false,
              errorCode: 'NETWORK_ERROR',
              message: tokenResult.warning ?? 'Failed to reach admin server',
            }
          }
        )
        return committed.applied
          ? committed.value!
          : staleAdminSessionResult()
      }
      try {
        const client = createAuthenticatedAdminClient(
          adminUrl,
          manager,
          sessions,
          requestContext,
        )
        const requestedAppConfigVersion = (
          !force
          && cached?.authorizationStatus === 'authorized'
          && getAppCatalogAccessMode(
            accountId,
            organizationId.data,
          ) !== 'denied'
        )
          ? cached.appConfigVersion
          : undefined
        const result = await client.getAppCatalog(
          tokenResult.tokens.accessToken,
          organizationId.data,
          requestedAppConfigVersion,
        )
        if (
          !result.notModified
          && result.apps.some(app => app.organizationId !== organizationId.data)
        ) {
          throw new AdminError(
            'Admin app catalog contains an app from another organization',
            'SERVER_ERROR',
          )
        }
        if (result.notModified) {
          const committed = await sessions.mutateIfCurrent(
            manager,
            requestContext.session,
            async (): Promise<AppCatalogSyncResult> => {
              if (!isCurrentCatalogSync()) return supersededCatalogResult()
              const currentCatalog = getCachedAppCatalog(
                accountId,
                organizationId.data,
              )
              if (
                force
                || requestedAppConfigVersion === undefined
                || currentCatalog?.authorizationStatus !== 'authorized'
                || currentCatalog.appConfigVersion
                  !== requestedAppConfigVersion
                || getAppCatalogAccessMode(
                  accountId,
                  organizationId.data,
                ) === 'denied'
              ) {
                const deniedCatalog = denyCatalogScope(
                  accountId,
                  organizationId.data,
                )
                return {
                  success: false,
                  errorCode: 'SERVER_ERROR',
                  message: 'Admin returned not modified for an ineligible Catalog request',
                  ...(deniedCatalog
                    ? {
                        catalog: deniedCatalog,
                        accessMode: 'denied' as const,
                      }
                    : {}),
                }
              }
              setAppCatalogAccessMode(accountId, organizationId.data, 'online')
              return {
                success: true as const,
                catalog: currentCatalog,
                source: 'cache' as const,
                refreshed: false,
                accessMode: 'online' as const,
                ...(currentCatalog.warnings?.length
                  ? { warningCode: 'INVALID_SEMVER' }
                  : {}),
              }
            },
          )
          return committed.applied
            ? committed.value!
            : staleAdminSessionResult()
        }

        const updatedCatalog = result
        const preliminaryRetainedAppIds =
          await deps.getRetainedCatalogAppIds?.(
            accountId,
            organizationId.data,
          ) ?? new Set<string>()
        const findDeliveryModeConflict = (
          currentCatalog: AppCatalogCacheEntry | null,
        ) => {
          const currentAppsById = new Map(
            [
              ...(currentCatalog?.withdrawnApps ?? []),
              ...(currentCatalog?.apps ?? []),
            ].map(app => [app.id, app]),
          )
          return updatedCatalog.apps.find(app => {
            const currentApp = currentAppsById.get(app.id)
            return currentApp
              && currentApp.deliveryMode !== app.deliveryMode
          })
        }
        const getWithdrawnAppIds = (
          currentCatalog: AppCatalogCacheEntry | null,
        ) => {
          const nextAvailableAppIds = new Set(
            updatedCatalog.apps.map(app => app.id),
          )
          return (currentCatalog?.apps ?? [])
            .filter(app => (
              (
                app.availability === undefined
                || app.availability === 'available'
              )
              && !nextAvailableAppIds.has(app.id)
            ))
            .map(app => app.id)
        }
        const preparation = await sessions.mutateIfCurrent(
          manager,
          requestContext.session,
          async () => {
            if (!isCurrentCatalogSync()) return null
            const currentCatalog = getCachedAppCatalog(
              accountId,
              organizationId.data,
            )
            const deliveryModeConflict = findDeliveryModeConflict(
              currentCatalog,
            )
            if (deliveryModeConflict) {
              // deliveryMode determines whether this identity is resolved as a
              // remote URL or bound to a scoped local runtime. Reusing the same
              // Catalog ID for the other mode would make lifecycle and data
              // management authorization ambiguous, so preserve the last
              // trusted cache and reject the replacement response.
              throw new AdminError(
                `Catalog app ${deliveryModeConflict.id} changed delivery mode`,
                'SERVER_ERROR',
              )
            }
            const withdrawnAppIds = getWithdrawnAppIds(currentCatalog)
            let cleanup: Promise<void> | undefined
            if (withdrawnAppIds.length > 0) {
              // This host callback must advance every exact app lifecycle
              // generation synchronously for local and remote Apps. The slow
              // cleanup is awaited outside the session lock; a final retained
              // state scan and a second sync/session CAS precede cache commit.
              cleanup = deps.onAdminCatalogAppsWithdrawn?.(
                accountId,
                organizationId.data,
                withdrawnAppIds,
              )
              void cleanup?.catch(() => {})
            }
            return { withdrawnAppIds, cleanup }
          },
        )
        if (!preparation.applied) return staleAdminSessionResult()
        if (!preparation.value) return supersededCatalogResult()
        const preparedCommit = preparation.value
        if (preparedCommit.cleanup) {
          try {
            await preparedCommit.cleanup
          } catch (error) {
            log?.warn(
              '[Admin] withdrawn Catalog app cleanup failed:',
              error instanceof Error ? error.message : String(error),
            )
            throw new AdminError(
              'Failed to quiesce withdrawn Catalog app lifecycle operations',
              'SERVER_ERROR',
            )
          }
        }
        const finalRetainedAppIds = await deps.getRetainedCatalogAppIds?.(
          accountId,
          organizationId.data,
        ) ?? new Set<string>()
        const retainedWithdrawnAppIds = new Set([
          ...preliminaryRetainedAppIds,
          ...finalRetainedAppIds,
        ])
        const committed = await sessions.mutateIfCurrent(
          manager,
          requestContext.session,
          async (): Promise<AppCatalogSyncResult> => {
            if (!isCurrentCatalogSync()) return supersededCatalogResult()
            const currentCatalog = getCachedAppCatalog(
              accountId,
              organizationId.data,
            )
            const deliveryModeConflict = findDeliveryModeConflict(
              currentCatalog,
            )
            if (deliveryModeConflict) {
              throw new AdminError(
                `Catalog app ${deliveryModeConflict.id} changed delivery mode`,
                'SERVER_ERROR',
              )
            }
            const finalWithdrawnAppIds = getWithdrawnAppIds(currentCatalog)
            const fencedAppIds = new Set(preparedCommit.withdrawnAppIds)
            if (finalWithdrawnAppIds.some(appId => !fencedAppIds.has(appId))) {
              throw new AdminError(
                'Catalog changed after withdrawn app lifecycle preparation',
                'SERVER_ERROR',
              )
            }
            const savedCatalog = saveAppCatalog(
              accountId,
              organizationId.data,
              updatedCatalog,
              Date.now(),
              retainedWithdrawnAppIds,
            )
            deps.onAdminCatalogAppsAuthorized?.(
              accountId,
              organizationId.data,
              updatedCatalog.apps.map(app => app.id),
            )
            setAppCatalogAccessMode(accountId, organizationId.data, 'online')
            return {
              success: true as const,
              catalog: savedCatalog,
              source: 'network' as const,
              refreshed: true,
              accessMode: 'online' as const,
              ...(savedCatalog.warnings?.length
                ? { warningCode: 'INVALID_SEMVER' }
                : {}),
            }
          },
        )
        return committed.applied ? committed.value! : staleAdminSessionResult()
      } catch (error) {
        if (error instanceof AdminSessionChangedError) {
          return staleAdminSessionResult()
        }
        const adminError = toAdminRpcError(error)
        if (isCatalogSessionEndingAuthFailure(error)) {
          const ended = await endAdminSession(
            manager,
            deps,
            sessions,
            requestContext.session,
            'catalog_sync_failed',
          )
          if (!ended) {
            // Catalog request ordering is not an authentication truth source.
            // Only a real session generation/account change may suppress an
            // explicit session-ending failure from an older request.
            return staleAdminSessionResult()
          }
          log?.warn('[Admin] app catalog authorization denied:', adminError.message)
          return { success: false, ...adminError }
        } else if (isCatalogAuthorizationFailure(error)) {
          const denied = await sessions.mutateIfCurrent(
            manager,
            requestContext.session,
            async (): Promise<AppCatalogSyncResult> => {
              if (!isCurrentCatalogSync()) return supersededCatalogResult()
              const deniedCatalog = denyCatalogScope(
                accountId,
                organizationId.data,
              )
              return {
                success: false,
                ...adminError,
                ...(deniedCatalog
                  ? {
                      catalog: deniedCatalog,
                      accessMode: 'denied' as const,
                    }
                  : {}),
              }
            },
          )
          if (!denied.applied) return staleAdminSessionResult()
          log?.warn('[Admin] app catalog authorization denied:', adminError.message)
          return denied.value!
        } else if (cached && isTemporaryAdminFailure(error)) {
          const markedOffline = await sessions.mutateIfCurrent(
            manager,
            requestContext.session,
            async (): Promise<AppCatalogSyncResult> => {
              if (!isCurrentCatalogSync()) return supersededCatalogResult()
              const current = getCachedAppCatalog(accountId, organizationId.data)
              if (
                getAppCatalogAccessMode(
                  accountId,
                  organizationId.data,
                ) === 'denied'
                || !current
                || current.authorizationStatus !== 'authorized'
              ) {
                setAppCatalogAccessMode(
                  accountId,
                  organizationId.data,
                  'denied',
                )
                return {
                  success: false,
                  ...adminError,
                  accessMode: 'denied',
                  ...(current
                    ? {
                        catalog: markAppCatalogAccessDenied(current),
                      }
                    : {}),
                }
              }
              setAppCatalogAccessMode(
                accountId,
                organizationId.data,
                'offline',
              )
              return {
                success: true,
                catalog: current,
                source: 'cache',
                refreshed: false,
                accessMode: 'offline',
                warningCode: adminError.errorCode,
                warning: adminError.message,
              }
            },
          )
          if (!markedOffline.applied) return staleAdminSessionResult()
          log?.warn('[Admin] app catalog refresh failed; using cache:', adminError.message)
          return markedOffline.value!
        }
        const current = await sessions.mutateIfCurrent(
          manager,
          requestContext.session,
          async (): Promise<AppCatalogSyncResult> => {
            if (!isCurrentCatalogSync()) return supersededCatalogResult()
            const deniedCatalog = getCachedAppCatalog(
              accountId,
              organizationId.data,
            )
            return {
              success: false,
              ...adminError,
              ...(deniedCatalog?.authorizationStatus === 'denied'
                ? {
                    catalog: markAppCatalogAccessDenied(deniedCatalog),
                    accessMode: 'denied' as const,
                  }
                : {}),
            }
          },
        )
        if (!current.applied) return staleAdminSessionResult()
        log?.warn('[Admin] app catalog sync failed:', adminError.message)
        return current.value!
      }
    },
  )

  server.handle(RPC_CHANNELS.admin.LIST_ORGANIZATIONS, async () => {
    // POL-88: /api/me/organizations is the legacy enterprise-admin console
    // surface — a Polo client bearer token is always answered 403 FORBIDDEN
    // by design. The only desktop consumer is the GenUI publish gate
    // (POO-109), which must degrade to "no publish target" instead of
    // ending the login session over a boundary denial, so the boundary
    // answer is mapped to an empty roster here and the publish chain keeps
    // surfacing precise errors at publish time.
    const adminUrl = requireAdminUrl()
    const manager = getCredentialManager()
    const tokenResult = await ensureValidTokens(adminUrl, manager, sessions, deps)
    if (!tokenResult.tokens) {
      if (tokenResult.stale) return staleAdminSessionResult()
      if (tokenResult.authError) return { success: false, message: tokenResult.authError.message }
      return { success: false, message: 'Admin session is not logged in' }
    }
    // POO-334 review P1: hold the named request context (same convention as
    // callOrganization/VALIDATE above) so an embedded token refresh inside the
    // client's 401→refresh→retry writes the advanced snapshot back HERE — the
    // guard and the session-ending mapping below must judge the refreshed
    // session, never a stale inline literal that isCurrent() rejects forever
    // once advanceGeneration() ran.
    const requestContext: AdminRequestContext = { session: tokenResult.session }
    const client = createAuthenticatedAdminClient(adminUrl, manager, sessions, requestContext)
    try {
      const response = await client.listOrganizations(tokenResult.tokens.accessToken)
      // POO-334 (FIX-03): post-await session fence — an in-flight roster read
      // for account A must never answer success (nor commit catalog deny
      // writes from A's snapshot) once the login switched to B. Same
      // isCurrent-after-await convention as the other handlers in this file.
      if (!await sessions.isCurrent(manager, requestContext.session)) {
        return staleAdminSessionResult()
      }
      const accountId = tokenResult.session.tokens.userId
      invalidateCreatorArtifactCache(accountId)
      const scopedOrganizationIds = catalogOrganizationIdsForAccount(accountId)
      const activeOrganizationIds = new Set(response.organizations
        .filter(organization => (
          organization.status !== 'suspended'
          && organization.membership.status === 'active'
        ))
        .map(organization => organization.id))
      for (const organizationId of scopedOrganizationIds) {
        if (activeOrganizationIds.has(organizationId)) continue
        denyCatalogScope(accountId, organizationId)
      }
      return { success: true, ...response }
    } catch (error) {
      // POO-334 review P3: an HTTP 401 whose body carries code=FORBIDDEN is a
      // session-ending answer (the 401 status outranks the body code, same
      // precedence as classifyAdminAuthorizationFailure) — it must reach the
      // mapping below, never degrade to the POL-88 empty roster.
      if (
        error instanceof AdminError
        && error.status !== 401
        && (error.status === 403 || error.errorCode === 'FORBIDDEN')
      ) {
        return { success: true, organizations: [] }
      }
      // POO-334 (FIX-04): align with the callOrganization mapping
      // (CREATE_ORGANIZATION et al.) — a session-ending auth failure (a true
      // HTTP 401) ends the login session and answers a structured error
      // instead of rethrowing a raw rejection at the renderer.
      if (isSessionEndingAuthFailure(error)) {
        const ended = await endAdminSession(
          manager,
          deps,
          sessions,
          requestContext.session,
          'organization_request_failed',
        )
        if (!ended) return staleAdminSessionResult()
      }
      const adminError = toAdminRpcError(error)
      log?.warn('[Admin] listOrganizations failed:', adminError.message)
      return { success: false, ...adminError }
    }
  })

  server.handle(RPC_CHANNELS.admin.PAYMENT_HANDOFF, async () => {
    return callOrganization('paymentHandoff', async (client, accessToken, accountId) => {
      const productSpaceId = getRuntimeActiveProductSpace()
      const generation = getRuntimeFenceGeneration()
      const assertCurrent = () => {
        if (!productSpaceId || !isRuntimeFenceBoundToAccount(accountId)
          || getRuntimeActiveProductSpace() !== productSpaceId
          || getRuntimeFenceGeneration() !== generation || isSwitchInProgress()
          || isRuntimeOfflineReadOnly()) throw new AdminSessionChangedError()
      }
      assertCurrent()
      const list = await client.listProductSpaces(accessToken)
      assertCurrent()
      const space = list.productSpaces.find(item => item.id === productSpaceId)
      if (!space || space.kind === 'enterprise' && space.role !== 'owner') {
        throw new AdminError('Only the current space payer may open billing', 'FORBIDDEN')
      }
      // The ticket is minted for the exact fenced scope and re-checked after
      // issuance, so a space or account switch can never ship a stale ticket
      // to the browser handoff page.
      const ticket = await client.issuePaymentHandoff(accessToken, space.id)
      assertCurrent()
      if (ticket.accountId !== accountId || ticket.productSpaceId !== space.id) {
        throw new AdminError('Payment handoff ticket does not match the current scope', 'FORBIDDEN')
      }
      return { url: paymentHandoffUrl(requireAdminUrl(), ticket), accountId, productSpaceId: space.id }
    })
  })

  // POO-326: admin-entries display gates (contract C6) for the three embedded
  // console entries. A scoped read: a denied/failed read proves nothing about
  // the session, so 403/404 stay in-page (the renderer falls back to cached
  // gates or hides the entries) and only a true 401/account_disabled ends the
  // desktop login.
  server.handle(RPC_CHANNELS.admin.LIST_ADMIN_ENTRIES, async () => {
    return callOrganization('listAdminEntries', async (client, accessToken) => {
      const entries = await client.listAdminEntries(accessToken)
      return { ...entries }
    }, { scopedRead: true })
  })

  // POO-326: single-use console handoff ticket (polo-admin POL-353, contract
  // C1). Account-level, no ProductSpace fence — the renderer re-checks the
  // account before and after. Scoped-read semantics: a handoff refusal (403
  // phone/qualification, 404 not-upgraded, 429 rate limit) is an entry-level
  // outcome the renderer acts on; it must NOT end the desktop login. The
  // landing path is validated here against the shared rule before any admin
  // call, and the returned ticket is re-checked against the trusted account
  // and the requested target before the fragment URL leaves the process.
  server.handle(RPC_CHANNELS.admin.CONSOLE_HANDOFF, async (_ctx, rawInput: unknown) => {
    const parsedInput = AdminConsoleHandoffRpcInputSchema.safeParse(rawInput)
    if (!parsedInput.success) {
      return {
        success: false as const,
        errorCode: 'VALIDATION_ERROR',
        message: 'Console handoff request is invalid',
      }
    }
    const { target, landing } = parsedInput.data
    if (!isValidConsoleHandoffLanding(landing)) {
      return {
        success: false as const,
        errorCode: 'VALIDATION_ERROR',
        message: 'Console handoff landing path is invalid',
      }
    }
    // POO-326 review 建议1: 401 `source_session_invalid` is a TICKET-level
    // refusal (contract §2: the renderer falls back to the system browser on
    // a click) — it must NOT end the desktop login the way a bare 401 does.
    // The scoped-read classifier maps EVERY 401 to a session end, so this
    // handler intercepts that one code inside the callback: the refusal is
    // carried as a result and re-wrapped below, before any session teardown
    // can run. The other rows keep the scoped-read behavior exactly (403×3,
    // 404, 429 → error envelope; a true 401 unauthorized/token_revoked still
    // ends the desktop login).
    const outcome = await callOrganization('consoleHandoff', async (client, accessToken, accountId) => {
      let ticket
      try {
        ticket = await client.issueConsoleHandoff(accessToken, target)
      } catch (error) {
        if (error instanceof AdminError && error.errorCode === 'source_session_invalid') {
          // POO-326 r2 review 建议4: this ticket-level refusal leaves the
          // handler as a RESULT (a bare 401 would end the desktop login
          // through the scoped-read classifier), so the shared failure-path
          // warn below never sees it — one diagnostic line keeps the refusal
          // observable. The sanitized message only; never a ticket or token.
          log?.warn(
            '[Admin] consoleHandoff failed: source session refused the ticket (source_session_invalid)',
            getSafeAdminErrorMessage(error.errorCode, error.status),
          )
          return {
            sourceSessionInvalid: {
              message: getSafeAdminErrorMessage(error.errorCode, error.status),
              ...(typeof error.status === 'number' ? { status: error.status } : {}),
            },
          }
        }
        throw error
      }
      if (ticket.accountId !== accountId || ticket.target !== target) {
        throw new AdminError('Console handoff ticket does not match the current account', 'FORBIDDEN')
      }
      return { url: consoleHandoffUrl(requireAdminUrl(), landing, ticket), accountId, target }
    }, { scopedRead: true })
    const refusal = outcome.success && 'sourceSessionInvalid' in outcome
      ? outcome.sourceSessionInvalid
      : undefined
    if (refusal) {
      return {
        success: false as const,
        errorCode: 'source_session_invalid',
        message: refusal.message,
        ...(typeof refusal.status === 'number' ? { status: refusal.status } : {}),
      }
    }
    return outcome
  })


  // POO-177 QUOTA-01: the renderer's manual billing refresh. A preflight read
  // bound to the caller's own trusted session — the input's three fields
  // exist ONLY to fail closed against Main's own facts (trusted session
  // scope, session metadata, actual admin-managed connection); they are
  // never an identity or permission source. The scoped-read policy keeps a
  // refused read (403/404/unreadable DTO) a failed refresh: no logout, no
  // space revocation, no catalog write; only a true 401/account_disabled
  // ends the session. The snapshot disclosure is bounded by the publication
  // token captured BEFORE the first await, re-checked after every await and
  // once more before the envelope leaves the handler.
  server.handle(RPC_CHANNELS.admin.REFRESH_BILLING, async (ctx, rawInput: unknown) => {
    const parsedInput = AdminRefreshBillingRpcInputSchema.safeParse(rawInput)
    if (!parsedInput.success) {
      return {
        success: false as const,
        errorCode: 'VALIDATION_ERROR',
        message: 'Billing refresh request is invalid',
      }
    }
    const input = parsedInput.data
    const callerWorkspaceId = ctx.workspaceId
      ?? (ctx.webContentsId !== null
        ? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId) ?? null
        : null)
    // Capture BEFORE the first await: this lease is what every later check
    // and the final envelope are bound to.
    const scopeToken = captureCompleteTrustedSessionScopeToken(callerWorkspaceId)
    if (!scopeToken || isSwitchInProgress()) {
      return {
        success: false as const,
        errorCode: 'SESSION_CHANGED',
        message: 'The trusted product space scope changed',
      }
    }
    if (input.expectedProductSpaceId !== scopeToken.productSpaceId) {
      return {
        success: false as const,
        errorCode: 'VALIDATION_ERROR',
        message: 'Billing refresh does not match the current product space',
      }
    }
    const findSession = () => deps.sessionManager.getSessions().find(item => item.id === input.sessionId)
    const session = findSession()
    if (!session || !trustedScopeMatchesSessionRecord(session, scopeToken)) {
      return {
        success: false as const,
        errorCode: 'NOT_FOUND',
        message: 'Session was not found in the current trusted scope',
      }
    }
    const connection = session.llmConnection ? getLlmConnection(session.llmConnection) : undefined
    // Canonical billing evidence only: the actual admin-managed connection of
    // THIS session, matching its committed slug for THIS space. A name, a
    // slug prefix or the workspace default prove nothing.
    if (
      !connection
      || connection.managedBy !== 'admin'
      || connection.slug !== input.expectedConnectionSlug
      || connection.slug !== `polo-space-${scopeToken.productSpaceId}`
    ) {
      return {
        success: false as const,
        errorCode: 'VALIDATION_ERROR',
        message: 'Billing refresh requires the current admin-managed connection',
      }
    }
    const connectionSlug = connection.slug
    const assertUnchanged = () => {
      if (!isTrustedSessionScopeTokenCurrent(scopeToken) || isSwitchInProgress()) {
        throw new AdminSessionChangedError()
      }
      const currentSession = findSession()
      if (!currentSession || currentSession.llmConnection !== session.llmConnection) {
        throw new AdminSessionChangedError()
      }
      const currentConnection = currentSession.llmConnection
        ? getLlmConnection(currentSession.llmConnection)
        : undefined
      if (!currentConnection || currentConnection.slug !== connectionSlug || currentConnection.managedBy !== 'admin') {
        throw new AdminSessionChangedError()
      }
    }
    const envelope = await callOrganization(
      'refreshBilling',
      async (client, accessToken, accountId) => {
        assertUnchanged()
        if (accountId !== scopeToken.accountId) throw new AdminSessionChangedError()
        const snapshot = await client.getSelfBillingAvailability(accessToken, scopeToken.productSpaceId)
        assertUnchanged()
        if (snapshot.productSpaceId !== scopeToken.productSpaceId) {
          throw new AdminError(
            'Admin billing availability belongs to another product space',
            'FORBIDDEN',
          )
        }
        return {
          accountId,
          productSpaceId: scopeToken.productSpaceId,
          sessionId: session.id,
          connectionSlug,
          snapshot,
        }
      },
      { scopedRead: true },
    )
    if (!envelope.success) return envelope
    if (!isTrustedSessionScopeTokenCurrent(scopeToken) || isSwitchInProgress()) {
      return {
        success: false as const,
        errorCode: 'SESSION_CHANGED',
        message: 'The trusted product space scope changed',
      }
    }
    return envelope
  })

  server.handle(RPC_CHANNELS.admin.LIST_PRODUCT_SPACES, async () => {
    return callOrganization(
      'listProductSpaces',
      (client, accessToken) => client.listProductSpaces(accessToken),
    )
  })

  // Unified ProductSpace Catalog (S01). The requested space is validated
  // against a freshly fetched trusted list before the catalog is read, and
  // the response passes the shared ProductSpace boundary parser — a catalog
  // for another space can never be hydrated.
  server.handle(
    RPC_CHANNELS.productSpace.CATALOG,
    async (_ctx, productSpaceId: unknown, knownRevision: unknown) => {
      if (typeof productSpaceId !== 'string' || !productSpaceId) {
        return { success: false as const, errorCode: 'VALIDATION_ERROR', message: 'Catalog request is invalid' }
      }
      // The requested identifier is validated BEFORE it can touch the
      // fence: a renderer-supplied arbitrary string never becomes a
      // long-lived scope key.
      const requestedSpaceId = ProductSpaceIdSchema.safeParse(productSpaceId)
      if (!requestedSpaceId.success) {
        return { success: false as const, errorCode: 'VALIDATION_ERROR', message: 'Catalog request is invalid' }
      }
      // The fence scope key is only knowable after authentication (it binds
      // the verified account), so the settle hook releases via this captured
      // key once the callback has entered the authenticated scope. The
      // reservation is owned by the marking invocation: only a request that
      // actually marked may release.
      let syncScopeKey: string | null = null
      let markedCommitInvocation: number | null = null
      // This request's fence registration; null until the callback entered
      // the authenticated scope. The catalog-scope denial decision re-checks
      // latest-wins AGAINST THIS invocation inside its revocation critical
      // section: a stale denial must never revoke a newer request's
      // committed state.
      let denialInvocation: number | null = null
      // Fence generation observed at scope entry — the revocation only
      // applies while the live fence is still EXACTLY this one.
      let fenceGenerationAtEntry: number | null = null
      type RestrictedCommit = {
        accountId: string
        productSpaceId: string
        fenceGeneration: number
        scopeKey: string
        invocation: number
      }
      let restrictedCommit: RestrictedCommit | null = null
      const response = await callOrganization(
        'getProductSpaceCatalog',
        async (client, accessToken, userId) => {
          // The fence registration happens the moment the request enters the
          // authenticated ProductSpace Catalog scope — BEFORE any ProductSpace
          // list or Catalog await — so an older in-flight response can never
          // commit past a newer request, even when the newer request exits
          // early (e.g. its list validation finds the space withdrawn).
          const catalogSyncKey = createProductSpaceContextKey(
            userId as never,
            requestedSpaceId.data,
          )
          syncScopeKey = catalogSyncKey
          const syncInvocation = beginProductSpaceCatalogSync(catalogSyncKey)
          denialInvocation = syncInvocation
          fenceGenerationAtEntry = getRuntimeFenceGeneration()
          const supersededCatalogResult = () => ({
            success: false as const,
            errorCode: 'REQUEST_SUPERSEDED',
            message: 'A newer ProductSpace catalog request replaced this one',
          })
          try {
            const list = await client.listProductSpaces(accessToken)
            const context = list.productSpaces.find(
              space => space.id === requestedSpaceId.data,
            )
            if (!context) {
              throw new AdminError(
                'The requested ProductSpace is not available for this account',
                'FORBIDDEN',
              )
            }
            if (context.id !== requestedSpaceId.data) {
              throw new AdminError(
                'The requested ProductSpace is not available for this account',
                'FORBIDDEN',
              )
            }

            if (context.accessMode === 'read_only') {
              if (!isLatestProductSpaceCatalogSync(catalogSyncKey, syncInvocation)) {
                return supersededCatalogResult()
              }
              return {
                __restrictedCommit: {
                  accountId: userId,
                  productSpaceId: context.id,
                  fenceGeneration: fenceGenerationAtEntry!,
                  scopeKey: catalogSyncKey,
                  invocation: syncInvocation,
                },
                success: false,
                errorCode: 'SPACE_RESTRICTED',
                message: 'This ProductSpace is read-only',
                accessMode: 'denied',
              } as never
            }

            const result = await client.getProductSpaceCatalog(
              accessToken,
              context,
              typeof knownRevision === 'string' && knownRevision
                ? knownRevision
                : undefined,
            )
            if ('notModified' in result) {
              if (!isLatestProductSpaceCatalogSync(catalogSyncKey, syncInvocation)) {
                return supersededCatalogResult()
              }
              // The notModified short-circuit commits nothing; settle the
              // scope without a pending authority commit.
              return { notModified: true as const, catalogRevision: knownRevision as string }
            }
            if (!isLatestProductSpaceCatalogSync(catalogSyncKey, syncInvocation)) {
              return supersededCatalogResult()
            }
            // The authority write happens in the session-current commit zone
            // (onCurrentSuccess), where a FINAL CAS re-checks this fence
            // under the session lock — a failing CAS downgrades the response
            // to REQUEST_SUPERSEDED with zero authority writes. The pending
            // reservation is ALWAYS released by callOrganization's settle
            // contract afterwards — even when the session changed (commit
            // skipped) or the authority write threw. The reservation is
            // owned by THIS invocation: an older unmarked request settling
            // last can never release it.
            markProductSpaceCatalogCommitPending(catalogSyncKey, syncInvocation)
            markedCommitInvocation = syncInvocation
            return {
              __authorityCommit: {
                scopeKey: catalogSyncKey,
                invocation: syncInvocation,
                accountId: userId,
                productSpaceId: requestedSpaceId.data,
                catalogRevision: result.catalogRevision,
                entries: result.entries,
              },
              notModified: false as const,
              contractVersion: result.contractVersion,
              productSpaceId: result.productSpaceId,
              catalogRevision: result.catalogRevision,
              entries: result.entries,
            } as never
          } finally {
            // NOTE: the scope entry is deliberately NOT settled here. It must
            // survive until callOrganization's ALWAYS-SETTLE hook runs — i.e.
            // AFTER a catalog-scope denial's revocation decision — so the
            // decision-time latest CAS reads a live registration. The settle
            // (and full state deletion) happens in onSettled below.
          }
        },
        {
          onCurrentSuccess: result => {
            const restricted = (result as { __restrictedCommit?: RestrictedCommit }).__restrictedCommit
            if (restricted) {
              delete (result as { __restrictedCommit?: RestrictedCommit }).__restrictedCommit
              return withSwitchLock(async () => {
                if (!isLatestProductSpaceCatalogSync(restricted.scopeKey, restricted.invocation)) {
                  Object.assign(result, {
                    success: false,
                    errorCode: 'REQUEST_SUPERSEDED',
                    message: 'A newer Catalog request replaced this one',
                  })
                  return
                }
                if (getRuntimeActiveProductSpace() !== restricted.productSpaceId
                  || !isRuntimeFenceBoundToAccount(restricted.accountId)
                  || getRuntimeFenceGeneration() !== restricted.fenceGeneration
                  || isRuntimeOfflineReadOnly() || isSwitchInProgress()) {
                  throw new AdminSessionChangedError()
                }
                // Fence new execution first. Read-only membership retains only
                // the current management scope; it creates no launch authority.
                setRuntimeProductSpaceRestricted(restricted.productSpaceId, true)
                restrictedCommit = restricted
                revokeProductSpaceCatalogAuthority(restricted.accountId, restricted.productSpaceId)
              }, {
                phase: 'catalog-authority-revoke',
                accountId: restricted.accountId,
                productSpaceId: restricted.productSpaceId,
                invocation: restricted.invocation,
              })
            }

            const commit = (result as {
              __authorityCommit?: {
              scopeKey: string
              invocation: number
              accountId: string
              productSpaceId: string
              catalogRevision: string
              entries: ReadonlyArray<Record<string, unknown>>
            }
            willCommitAuthority?: boolean
          }).__authorityCommit
          if (!commit) return
          delete (result as { __authorityCommit?: unknown }).__authorityCommit
          // FINAL CAS + authority write inside the SAME switch-lock critical
          // section the catalog-scope denial revocation uses: a denial
          // decision can never interleave between this CAS check and the
          // authority write (and vice versa) — the freshest verified state
          // and a stale denial are strictly serialized. A CAS failure
          // downgrades the response to REQUEST_SUPERSEDED with ZERO
          // authority writes.
          return withSwitchLock(async () => {
            if (!isLatestProductSpaceCatalogSync(commit.scopeKey, commit.invocation)) {
              Object.assign(result, {
                success: false,
                errorCode: 'REQUEST_SUPERSEDED',
                message: 'A newer ProductSpace catalog request replaced this one',
              })
              return
            }
            const withdrawnEntries = recordProductSpaceCatalogAuthoritativeEntries(
              commit.accountId,
              commit.productSpaceId,
              commit.catalogRevision,
              commit.entries,
            )
            rememberSkillTuples(commit.accountId, commit.productSpaceId, commit.entries)
            ;(result as {
              withdrawnEntries?: ReadonlyArray<Record<string, unknown>>
            }).withdrawnEntries = withdrawnEntries.map(entry => ({
              kind: 'app' as const,
              catalogEntryId: entry.catalogEntryId,
              artifactInstanceId: entry.artifactInstanceId,
              version: {
                versionId: entry.versionId,
                version: entry.version,
              },
              name: entry.name,
              description: entry.description,
              ...(entry.iconUrl ? { iconUrl: entry.iconUrl } : {}),
              availability: 'withdrawn' as const,
              sources: entry.sources,
              permissions: entry.permissions,
            }))
          }, {
            phase: 'catalog-authority-commit',
            accountId: commit.accountId,
            productSpaceId: commit.productSpaceId,
            invocation: commit.invocation,
          })
        },
          // ALWAYS-SETTLE: release the pending commit reservation no matter
        // how the request concluded (committed, CAS-skipped by a session
        // change, or authority write failure) — the scope entry is recycled
          // as soon as it is fully idle. Only THIS request's own marked
          // reservation is released; an unmarked failure (list/Catalog error,
          // notModified, superseded) must never steal a newer request's
          // pending reservation on the same scope.
          onSettled: () => {
            if (syncScopeKey !== null && markedCommitInvocation !== null) {
              releaseProductSpaceCatalogCommit(syncScopeKey, markedCommitInvocation)
            }
            // ALWAYS-SETTLE the scope itself — after the denial decision —
            // so the bounded in-flight structure is fully deleted once idle.
            if (syncScopeKey !== null) {
              settleProductSpaceCatalogSync(syncScopeKey)
            }
          },
          // Catalog-scope error semantics: a 403/FORBIDDEN (governance
          // restriction, membership loss for this space) must NOT end the
          // login session — the member stays on the home with the frozen
          // restricted view and can return to their personal space. Only
          // genuine session failures (401/TOKEN_REVOKED/…) end it. The
          // revocation is ONE switch-lock critical section: the latest-wins
          // CAS is evaluated at DECISION time inside the lock, so a newer
          // invocation that registered while this denial waited still wins
          // ('superseded' → REQUEST_SUPERSEDED with zero state writes).
          catalogScope: {
            productSpaceId: requestedSpaceId.data,
            onDenied: async (_error, scope) => {
              const verdict = await revokeProductSpaceTrustedScope({
                accountId: scope.accountId,
                productSpaceId: scope.productSpaceId,
                fenceGeneration: fenceGenerationAtEntry,
                invocation: denialInvocation ?? undefined,
                requireLatestInvocation: () =>
                  syncScopeKey !== null
                  && denialInvocation !== null
                  && isLatestProductSpaceCatalogSync(syncScopeKey, denialInvocation),
              })
              return verdict === 'superseded' ? 'superseded' : undefined
            },
          },
        },
      )
      // Runtime shutdown may finish a Skill via the Admin coordinator. Do
      // this after its session-current commit lock has been released.
      const restricted = restrictedCommit as RestrictedCommit | null
      if (restricted && getRuntimeActiveProductSpace() === restricted.productSpaceId
        && isRuntimeFenceBoundToAccount(restricted.accountId)
        && getRuntimeFenceGeneration() === restricted.fenceGeneration
        && isRuntimeProductSpaceRestricted(restricted.productSpaceId)) {
        const stopped = await stopRegisteredProductSpaceExecutionsForSpace(
          restricted.accountId, restricted.productSpaceId,
        )
        if (!stopped.ok) return {
          success: false as const,
          errorCode: 'runtime_stop_failed',
          message: 'The space remains restricted while executions finish',
        }
      }
      return response
    })

  const skillTurnCall = async <T>(scope: import('../../runtime/canonical-skills').CanonicalSkillScope, operationKind: 'begin' | 'authorize' | 'finish', operation: (client: AdminClient, accessToken: string) => Promise<T>): Promise<T> => {
    const assertScope = () => {
      // Terminal cleanup consumes only the original immutable receipt. A
      // read-only transition blocks begin/renew, while allowing that receipt
      // to be finished under every other original account/session/fence guard.
      if (getRuntimeActiveProductSpace() !== scope.productSpaceId || !isRuntimeFenceBoundToAccount(scope.accountId) || getRuntimeFenceGeneration() !== scope.fenceGeneration || isRuntimeOfflineReadOnly() || (operationKind !== 'finish' && isRuntimeProductSpaceRestricted(scope.productSpaceId)) || isSwitchInProgress()) throw new ProductSpaceDenialError('Original Skill turn scope changed', 'FORBIDDEN', 'local_scope_guard')
    }
    const result = await callOrganization(`skillTurn:${operationKind}`, async (client, accessToken, accountId, authority) => {
      assertScope()
      if (accountId !== scope.accountId) throw new ProductSpaceDenialError('Original Skill turn account changed', 'FORBIDDEN', 'local_scope_guard')
      const value = await operation(client, accessToken)
      await authority.assertCurrent(); assertScope()
      return { value }
    }, { catalogScope: { productSpaceId: scope.productSpaceId, onDenied: async () => {
      // A turn/subject denial (including member opt-out or terminal receipt)
      // is not evidence that all rights in this ProductSpace were withdrawn.
      // Auth-session failures retain the coordinator's existing cleanup path.
    } } })
    if (!result.success || !('value' in result)) throw new Error('Skill turn authority refused')
    return result.value as T
  }
  bindCanonicalSkillTurnAuthority({
    begin: (scope, input) => skillTurnCall(scope, 'begin', (client, token) => client.beginSkillTurn(token, scope.accountId, scope.productSpaceId, input)),
    operate: (scope, receipt, operation) => skillTurnCall(scope, operation, (client, token) => client.operateSkillTurn(token, receipt, operation)),
  })

  // This read projection grants no App launch or Skill execution authority.
  // It allows current members to converge previously observed opt-ins to off.
  const readSkillContext = async (scope: {accountId:string;productSpaceId:string;fenceGeneration:number}) => {
    const assertCurrent = (accountId:string) => {
      if(accountId !== scope.accountId || !isRuntimeFenceBoundToAccount(accountId) || getRuntimeActiveProductSpace() !== scope.productSpaceId || getRuntimeFenceGeneration() !== scope.fenceGeneration || isRuntimeOfflineReadOnly() || isSwitchInProgress()) throw new AdminSessionChangedError()
    }
    const result = await callOrganization('readSkillContext', async (client, token, accountId) => {
      assertCurrent(accountId)
      const list = await client.listProductSpaces(token); assertCurrent(accountId)
      const context = list.productSpaces.find(space => space.id === scope.productSpaceId)
      if (!context) throw new AdminError('ProductSpace membership is unavailable','FORBIDDEN')
      return {context}
    })
    if (!result.success) throw new AdminError(result.message ?? 'Skill context unavailable','FORBIDDEN')
    assertCurrent(scope.accountId)
    return result.context
  }
  bindCanonicalSkillContextResolver(readSkillContext)
  server.handle(RPC_CHANNELS.productSpace.LIST_SKILLS, async (_ctx, rawId: unknown) => {
    const id = ProductSpaceIdSchema.safeParse(rawId)
    if (!id.success) return { success: false as const, errorCode: 'VALIDATION_ERROR', message: 'Skill scope invalid' }
    const generation = getRuntimeFenceGeneration()
    let invocation: number | null = null
    let scopeKey: string | null = null
    const assertCurrent = (accountId: string) => {
      if (!isRuntimeFenceBoundToAccount(accountId) || getRuntimeActiveProductSpace() !== id.data
        || getRuntimeFenceGeneration() !== generation || isRuntimeOfflineReadOnly() || isSwitchInProgress()
        || (scopeKey !== null && latestSkillRead.get(scopeKey) !== invocation)) throw new AdminSessionChangedError()
    }
    return callOrganization('listProductSpaceSkills', async (client, token, accountId) => {
      assertCurrent(accountId)
      scopeKey = skillTupleScopeKey(accountId, id.data)
      invocation = ++skillReadSequence
      latestSkillRead.set(scopeKey, invocation)
      const list = await client.listProductSpaces(token)
      assertCurrent(accountId)
      const context = list.productSpaces.find(space => space.id === id.data)
      if (!context) throw new AdminError('ProductSpace membership is unavailable', 'FORBIDDEN')
      const catalog = await client.getProductSpaceCatalog(token, context)
      assertCurrent(accountId)
      if ('notModified' in catalog) throw new AdminError('A complete Skill catalog is required', 'SERVER_ERROR')
      const entries = catalog.entries.filter((entry): entry is SkillEntry => entry.kind === 'skill')
      const currentIds = new Set(entries.map(entry => entry.artifactInstanceId))
      // These withdrawn values describe the previous choice, never current
      // permission or a launch grant. Only convergence-to-off is offered.
      const withdrawnEntries = [...seenSkillEntries.get(scopeKey)?.values() ?? []]
        .filter(entry => entry.enabled && !currentIds.has(entry.artifactInstanceId))
        .map(entry => ({ ...entry, availability: 'unavailable' as const, unavailableReason: 'authorization_ended' as const }))
      return { productSpaceId: id.data, entries, withdrawnEntries, accessMode: context.accessMode }
    }, { onCurrentSuccess: (result, session) => withSwitchLock(async () => {
      assertCurrent(session.tokens.userId)
      rememberSkillTuples(session.tokens.userId, id.data, result.entries)
    }, { phase: 'skill-read-commit', accountId: session.tokens.userId, productSpaceId: id.data }) })
  })

  bindCanonicalSkillResolver(async (scope, selector) => {
    let requestingSpaceAuthority = true
    const assertScope = () => {
      if (getRuntimeActiveProductSpace() !== scope.productSpaceId || !isRuntimeFenceBoundToAccount(scope.accountId)
        || getRuntimeFenceGeneration() !== scope.fenceGeneration || isRuntimeOfflineReadOnly()
        || isRuntimeProductSpaceRestricted(scope.productSpaceId) || isSwitchInProgress()) {
        throw new ProductSpaceDenialError('Original canonical Skill scope changed', 'FORBIDDEN', 'local_scope_guard')
      }
    }
    const result = await callOrganization('canonicalSkillLaunch', async (client, accessToken, accountId, authority) => {
      assertScope()
      if (accountId !== scope.accountId) throw new ProductSpaceDenialError('Original Skill account changed', 'FORBIDDEN', 'local_scope_guard')
      const list = await client.listProductSpaces(accessToken)
      await authority.assertCurrent(); assertScope()
      const context = list.productSpaces.find(space => space.id === scope.productSpaceId && space.accessMode === 'active')
      if (!context) throw new ProductSpaceDenialError('Skill ProductSpace is unavailable', 'FORBIDDEN', 'remote_authority')
      const catalog = await client.getProductSpaceCatalog(accessToken, context)
      await authority.assertCurrent(); assertScope()
      if ('notModified' in catalog) throw new AdminError('Fresh Skill Catalog is required', 'SERVER_ERROR')
      requestingSpaceAuthority = false
      const entry = catalog.entries.find(entry => entry.kind === 'skill' && ('subjectId' in selector
        ? entry.artifactInstanceId === selector.subjectId : entry.catalogEntryId === selector.catalogEntryId))
      if (!entry || entry.kind !== 'skill') throw new ProductSpaceDenialError('Skill is unavailable', 'FORBIDDEN', 'remote_authority')
      const platform = process.platform, arch = process.arch
      if ((platform !== 'darwin' && platform !== 'win32' && platform !== 'linux') || (arch !== 'arm64' && arch !== 'x64')) throw new AdminError('Unsupported host', 'VALIDATION_ERROR')
      const launch = await client.resolveProductSpaceLaunch(accessToken, context, catalog, entry.catalogEntryId, { platform, arch })
      await authority.assertCurrent(); assertScope()
      if (launch.subject.kind !== 'artifact_instance' || launch.subject.artifactType !== 'skill' || launch.delivery.kind !== 'bundle') throw new AdminError('Expected canonical Skill bundle', 'SERVER_ERROR')
      const assertCurrent = async () => { await authority.assertCurrent(); assertScope() }
      const guardedFetch = (async (input, init) => { await assertCurrent(); const response = await authority.downloadFetch(input, init); await assertCurrent(); return response }) as typeof fetch
      return { context, launch, fetch: guardedFetch, assertCurrent }
    }, { catalogScope: { productSpaceId: scope.productSpaceId, onDenied: async (error) => {
      if (denialOriginOf(error) === 'local_scope_guard' || !requestingSpaceAuthority) return
      await revokeProductSpaceTrustedScope({ accountId: scope.accountId, productSpaceId: scope.productSpaceId, fenceGeneration: scope.fenceGeneration })
    } } })
    if (!result.success) throw new AdminError(result.message ?? 'Canonical Skill launch refused', 'FORBIDDEN')
    return result
  })

  server.handle(
    RPC_CHANNELS.productSpace.SET_SKILL_ENABLEMENT,
    async (_ctx, rawProductSpaceId: unknown, rawArtifactInstanceId: unknown, enabled: unknown) => {
      const productSpaceId = ProductSpaceIdSchema.safeParse(rawProductSpaceId)
      const artifactInstanceId = ArtifactInstanceIdSchema.safeParse(rawArtifactInstanceId)
      if (!productSpaceId.success || !artifactInstanceId.success || typeof enabled !== 'boolean') {
        return { success: false as const, errorCode: 'VALIDATION_ERROR', message: 'Skill enablement request is invalid' }
      }
      const generation = getRuntimeFenceGeneration()
      const assertScope = (accountId: string) => {
        if (getRuntimeActiveProductSpace() !== productSpaceId.data
          || !isRuntimeFenceBoundToAccount(accountId)
          || getRuntimeFenceGeneration() !== generation
          || isRuntimeOfflineReadOnly() || isSwitchInProgress()
          || (enabled && isRuntimeProductSpaceRestricted(productSpaceId.data))) {
          throw new ProductSpaceDenialError('Skill enablement scope changed', 'FORBIDDEN', 'local_scope_guard')
        }
      }
      const remote = async <T>(promise: Promise<T>): Promise<T> => {
        try { return await promise }
        catch (error) {
          if (error instanceof AdminError && denialOriginOf(error) === null) {
            throw new ProductSpaceDenialError(error.message, error.errorCode, 'remote_authority', { status: error.status, details: error.details })
          }
          throw error
        }
      }
      return callOrganization('setProductSpaceSkillEnablement', async (client, accessToken, accountId) => {
        assertScope(accountId)
        const list = await remote(client.listProductSpaces(accessToken))
        assertScope(accountId)
        const context = list.productSpaces.find(space => space.id === productSpaceId.data)
        if (!context) throw new ProductSpaceDenialError('The requested ProductSpace is unavailable', 'FORBIDDEN', 'remote_authority')
        const catalog = await remote(client.getProductSpaceCatalog(accessToken, context))
        assertScope(accountId)
        if ('notModified' in catalog) throw new AdminError('A full Skill Catalog is required', 'SERVER_ERROR')
        // These facts came from this fresh request; remembered IDs are used
        // solely for a disable after withdrawal, never for enable/launch.
        const trustedIds = new Set(seenSkillTuples.get(skillTupleScopeKey(accountId, context.id)))
        for (const entry of catalog.entries) if (entry.kind === 'skill') trustedIds.add(entry.artifactInstanceId)
        const result = await remote(client.setProductSpaceSkillEnablement(
          accessToken, context, catalog, artifactInstanceId.data, enabled, trustedIds,
        ))
        assertScope(accountId)
        return result
      }, {
        onCurrentSuccess: (result, session) => withSwitchLock(async () => {
          assertScope(session.tokens.userId)
          rememberSkillTuples(session.tokens.userId, productSpaceId.data, result.catalog.entries)
          latestSkillRead.set(skillTupleScopeKey(session.tokens.userId,productSpaceId.data),++skillReadSequence)
          if (!result.mutation.enabled) seenSkillEntries.get(skillTupleScopeKey(session.tokens.userId,productSpaceId.data))?.delete(result.mutation.artifactInstanceId)
        }, { phase: 'skill-enablement-commit', accountId: session.tokens.userId, productSpaceId: productSpaceId.data }),
        catalogScope: {
          productSpaceId: productSpaceId.data,
          onDenied: async (error, scope) => {
            if (denialOriginOf(error) !== 'remote_authority') return
            await revokeProductSpaceTrustedScope({ accountId: scope.accountId, productSpaceId: scope.productSpaceId, fenceGeneration: generation })
          },
        },
      })
    },
  )

  // Direct-open preparation for POO-47. Main derives the host tuple and
  // resolves against a fresh server-authoritative Catalog. The renderer can
  // name only an entry in the currently committed ProductSpace; old ids,
  // cross-space ids, offline state and a concurrent switch all fail closed.
  server.handle(
    RPC_CHANNELS.productSpace.RESOLVE_LAUNCH,
    async (_ctx, rawProductSpaceId: unknown, rawCatalogEntryId: unknown) => {
      const productSpaceId = ProductSpaceIdSchema.safeParse(rawProductSpaceId)
      const catalogEntryId = CatalogEntryIdSchema.safeParse(rawCatalogEntryId)
      if (!productSpaceId.success || !catalogEntryId.success) {
        return {
          success: false as const,
          errorCode: 'VALIDATION_ERROR',
          message: 'Launch request is invalid',
        }
      }
      // Typed denial origins: only REMOTE authority denials (the server's
      // own membership/catalog verdicts — including a list that lacks the
      // requested space or marks it inactive) prove the member lost access
      // and may revoke the trusted authority/fence for this scope. The LOCAL
      // stale-scope guard is a request-scoped rejection, never a revocation.
      let fenceGenerationAtEntry: number | null = null
      return callOrganization(
        'resolveProductSpaceLaunch',
        async (client, accessToken, userId) => {
          const requireCurrentLaunchScope = () => {
            if (
              getRuntimeActiveProductSpace() !== productSpaceId.data
              || !isRuntimeFenceBoundToAccount(userId)
              || isRuntimeOfflineReadOnly()
              || isRuntimeProductSpaceRestricted(productSpaceId.data)
              || isSwitchInProgress()
            ) {
              throw new ProductSpaceDenialError(
                'Launch is not allowed outside the current active ProductSpace',
                'FORBIDDEN',
                'local_scope_guard',
              )
            }
          }
          requireCurrentLaunchScope()
          fenceGenerationAtEntry = getRuntimeFenceGeneration()

          // Wraps REAL server calls: a thrown AdminError from them is a
          // remote authority verdict.
          const tagRemoteAuthority = async <S>(call: Promise<S>, entryScoped = false): Promise<S> => {
            try {
              return await call
            } catch (error) {
              if (error instanceof AdminError && denialOriginOf(error) === null) {
                // A missing artifact does not revoke membership of its containing space.
                // Genuine 403 permission denials retain the existing space revocation.
                if (entryScoped && error.status !== 403 && (error.status === 404 || error.errorCode === 'NOT_FOUND')) throw error
                throw new ProductSpaceDenialError(
                  error.message,
                  error.errorCode,
                  'remote_authority',
                  { status: error.status, details: error.details },
                )
              }
              throw error
            }
          }

          const platform = process.platform
          const arch = process.arch
          if (
            (platform !== 'darwin' && platform !== 'win32' && platform !== 'linux')
            || (arch !== 'arm64' && arch !== 'x64')
          ) {
            throw new AdminError('This host cannot resolve App launches', 'VALIDATION_ERROR')
          }

          const list = await tagRemoteAuthority(client.listProductSpaces(accessToken))
          const context = list.productSpaces.find(
            space => space.id === productSpaceId.data,
          )
          if (!context || context.accessMode !== 'active') {
            // The server ANSWERED, but this space does not exist for the
            // member or is not active: an authoritative remote denial.
            throw new ProductSpaceDenialError(
              'The requested ProductSpace is not available for launch',
              'FORBIDDEN',
              'remote_authority',
            )
          }
          const catalog = await tagRemoteAuthority(client.getProductSpaceCatalog(accessToken, context))
          if ('notModified' in catalog) {
            throw new AdminError('Fresh ProductSpace Catalog is required for launch', 'SERVER_ERROR')
          }
          requireCurrentLaunchScope()
          const assertEntitlement = await requireMemberCircleAppAdmission(client, accessToken,
            catalog.entries.find(entry => entry.catalogEntryId === catalogEntryId.data))
          requireCurrentLaunchScope()
          const launch = await tagRemoteAuthority(client.resolveProductSpaceLaunch(
            accessToken,
            context,
            catalog,
            catalogEntryId.data,
            { platform, arch },
          ), true)
          requireCurrentLaunchScope()
          assertEntitlement()
          return { launch }
        },
        {
          // Catalog-scope error semantics for direct-open resolution too: a
          // 403/FORBIDDEN stays IN-PAGE — the login session survives and the
          // member can return to their personal space. Only genuine session
          // failures end it.
          catalogScope: {
            productSpaceId: productSpaceId.data,
            onDenied: async (error, scope) => {
              if (denialOriginOf(error) !== 'remote_authority') return
              await revokeProductSpaceTrustedScope({
                accountId: scope.accountId,
                productSpaceId: scope.productSpaceId,
                fenceGeneration: fenceGenerationAtEntry,
              })
            },
          },
        },
      )
    },
  )

  server.handle(RPC_CHANNELS.admin.CREATE_ORGANIZATION, async (_ctx, rawInput: unknown) => {
    const input = CreateOrganizationRpcInputSchema.safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization('createOrganization', (client, accessToken) =>
      client.createOrganization(accessToken, input.data))
  })

  server.handle(RPC_CHANNELS.admin.PREVIEW_ORGANIZATION_JOIN, async (_ctx, rawToken: unknown) => {
    const token = OrganizationJoinTokenRpcInputSchema.safeParse(rawToken)
    if (!token.success) return adminInputError('VALIDATION_ERROR')
    try {
      const result = await createPublicAdminClient(requireAdminUrl())
        .previewOrganizationJoin(token.data)
      return { success: true, ...result }
    } catch (error) {
      const adminError = toAdminRpcError(error)
      log?.warn('[Admin] previewOrganizationJoin failed:', adminError.message)
      return { success: false, ...adminError }
    }
  })

  server.handle(RPC_CHANNELS.admin.ACCEPT_ORGANIZATION_JOIN, async (_ctx, rawToken: unknown) => {
    const token = OrganizationJoinTokenRpcInputSchema.safeParse(rawToken)
    if (!token.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization('acceptOrganizationJoin', (client, accessToken) =>
      client.acceptOrganizationJoin(accessToken, token.data))
  })

  server.handle(RPC_CHANNELS.admin.LIST_ORGANIZATION_MEMBERS, async (_ctx, rawOrganizationId: unknown) => {
    const organizationId = OrganizationIdRpcInputSchema.safeParse(rawOrganizationId)
    if (!organizationId.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization('listOrganizationMembers', (client, accessToken) =>
      client.listOrganizationMembers(accessToken, organizationId.data))
  })

  server.handle(RPC_CHANNELS.admin.LIST_ORGANIZATION_INVITATIONS, async (_ctx, rawOrganizationId: unknown) => {
    const organizationId = OrganizationIdRpcInputSchema.safeParse(rawOrganizationId)
    if (!organizationId.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization('listOrganizationInvitations', (client, accessToken) =>
      client.listOrganizationInvitations(accessToken, organizationId.data))
  })

  server.handle(
    RPC_CHANNELS.admin.CREATE_ORGANIZATION_INVITATION,
    async (_ctx, rawOrganizationId: unknown, rawInput: unknown) => {
      const organizationId = OrganizationIdRpcInputSchema.safeParse(rawOrganizationId)
      const input = CreateOrganizationInvitationRpcInputSchema.safeParse(rawInput)
      if (!organizationId.success || !input.success) return adminInputError('VALIDATION_ERROR')
      return callOrganization('createOrganizationInvitation', (client, accessToken) =>
        client.createOrganizationInvitation(accessToken, organizationId.data, input.data))
    },
  )

  server.handle(
    RPC_CHANNELS.admin.CANCEL_ORGANIZATION_INVITATION,
    async (_ctx, rawOrganizationId: unknown, rawInvitationId: unknown) => {
      const organizationId = OrganizationIdRpcInputSchema.safeParse(rawOrganizationId)
      const invitationId = OrganizationIdRpcInputSchema.safeParse(rawInvitationId)
      if (!organizationId.success || !invitationId.success) return adminInputError('VALIDATION_ERROR')
      return callOrganization('cancelOrganizationInvitation', (client, accessToken) =>
        client.cancelOrganizationInvitation(accessToken, organizationId.data, invitationId.data))
    },
  )

  server.handle(
    RPC_CHANNELS.admin.CREATE_ORGANIZATION_JOIN_LINK,
    async (_ctx, rawOrganizationId: unknown, rawInput: unknown) => {
      const organizationId = OrganizationIdRpcInputSchema.safeParse(rawOrganizationId)
      const input = CreateOrganizationJoinLinkRpcInputSchema.safeParse(rawInput)
      if (!organizationId.success || !input.success) return adminInputError('VALIDATION_ERROR')
      return callOrganization('createOrganizationJoinLink', (client, accessToken) =>
        client.createOrganizationJoinLink(accessToken, organizationId.data, input.data))
    },
  )

  server.handle(
    RPC_CHANNELS.admin.REVOKE_ORGANIZATION_JOIN_LINK,
    async (_ctx, rawOrganizationId: unknown, rawJoinLinkId: unknown) => {
      const organizationId = OrganizationIdRpcInputSchema.safeParse(rawOrganizationId)
      const joinLinkId = OrganizationIdRpcInputSchema.safeParse(rawJoinLinkId)
      if (!organizationId.success || !joinLinkId.success) return adminInputError('VALIDATION_ERROR')
      return callOrganization('revokeOrganizationJoinLink', (client, accessToken) =>
        client.revokeOrganizationJoinLink(accessToken, organizationId.data, joinLinkId.data))
    },
  )

  server.handle(
    RPC_CHANNELS.admin.UPDATE_ORGANIZATION_MEMBER,
    async (
      _ctx,
      rawOrganizationId: unknown,
      rawMemberId: unknown,
      rawInput: unknown,
    ) => {
      const organizationId = OrganizationIdRpcInputSchema.safeParse(rawOrganizationId)
      const memberId = OrganizationIdRpcInputSchema.safeParse(rawMemberId)
      const input = UpdateOrganizationMemberRpcInputSchema.safeParse(rawInput)
      if (!organizationId.success || !memberId.success || !input.success) {
        return adminInputError('VALIDATION_ERROR')
      }
      return callOrganization('updateOrganizationMember', async (client, accessToken, userId) => {
        const result = await client.updateOrganizationMember(
          accessToken,
          organizationId.data,
          memberId.data,
          input.data,
        )
        invalidateCreatorArtifactCache(userId, organizationId.data)
        return result
      })
    },
  )

  server.handle(
    RPC_CHANNELS.admin.REMOVE_ORGANIZATION_MEMBER,
    async (
      _ctx,
      rawOrganizationId: unknown,
      rawMemberId: unknown,
      rawReason: unknown,
    ) => {
      const organizationId = OrganizationIdRpcInputSchema.safeParse(rawOrganizationId)
      const memberId = OrganizationIdRpcInputSchema.safeParse(rawMemberId)
      const input = RemoveOrganizationMemberRpcInputSchema.safeParse(
        rawReason === undefined ? {} : { reason: rawReason },
      )
      if (!organizationId.success || !memberId.success || !input.success) {
        return adminInputError('VALIDATION_ERROR')
      }
      return callOrganization('removeOrganizationMember', async (client, accessToken, userId) => {
        const result = await client.removeOrganizationMember(
          accessToken,
          organizationId.data,
          memberId.data,
          input.data.reason,
        )
        invalidateCreatorArtifactCache(userId, organizationId.data)
        return result
      })
    },
  )

  server.handle(RPC_CHANNELS.admin.GET_CREATOR_ARTIFACT_CAPABILITIES, async () =>
    callOrganization('getCreatorArtifactCapabilities', async (client, accessToken) => {
      const capability = await client.getCreatorArtifactCapabilities(accessToken);
      // Same /api/capabilities endpoint also carries the Generative UI flag;
      // refresh the synchronous toggle cache whenever capabilities are read.
      // Absent field keeps the feature enabled, so pre-flag servers are
      // unaffected. The web_app artifact policy refreshes alongside it.
      await refreshGenerativeUiRemoteCapability(client, accessToken);
      await refreshWebAppArtifactPolicy(client, accessToken);
      return capability;
    }))

  server.handle(RPC_CHANNELS.admin.LIST_CREATOR_ARTIFACTS, async (_ctx, rawInput: unknown) => {
    const input = CreatorArtifactListRpcInputSchema.safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization(
      'listCreatorArtifacts',
      async (client, accessToken, userId) => {
        const key = [
          userId,
          input.data.organizationId,
          input.data.type ?? '',
          input.data.includeDrafts ? 'drafts' : 'published',
          input.data.cursor ?? '',
        ].join('\0')
        const cached = creatorArtifactCatalogCache.get(key)
        if (cached && cached.expiresAt > Date.now()) return cached.value
        const generation = creatorArtifactCacheGeneration(
          userId,
          input.data.organizationId,
        )
        const value = await client.listCreatorArtifacts(accessToken, input.data)
        if (creatorArtifactCacheGenerationMatches(
          userId,
          input.data.organizationId,
          generation,
        )) {
          creatorArtifactCatalogCache.set(key, {
            expiresAt: Date.now() + CREATOR_ARTIFACT_CACHE_TTL_MS,
            value,
          })
        }
        return value
      },
    )
  })

  server.handle(RPC_CHANNELS.admin.GET_CREATOR_ARTIFACT, async (_ctx, rawInput: unknown) => {
    const input = CreatorArtifactIdRpcInputSchema.safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization('getCreatorArtifact', async (client, accessToken) => {
      const detail = await client.getCreatorArtifact(
        accessToken,
        input.data.organizationId,
        input.data.artifactId,
        input.data.version,
        input.data.referencePath,
      )
      return CreatorArtifactDetailSchema.parse(detail)
    })
  })

  server.handle(RPC_CHANNELS.admin.CREATE_CREATOR_ARTIFACT, async (_ctx, rawInput: unknown) => {
    const input = CreateCreatorArtifactRpcInputSchema.safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization('createCreatorArtifact', async (client, accessToken, userId) => {
      const result = await client.createCreatorArtifact(accessToken, input.data)
      invalidateCreatorArtifactCache(userId, input.data.organizationId)
      return result
    })
  })

  server.handle(RPC_CHANNELS.admin.DELETE_CREATOR_ARTIFACT_DRAFT, async (_ctx, rawInput: unknown) => {
    const input = CreatorArtifactVersionRpcInputSchema.omit({ version: true })
      .safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization('deleteCreatorArtifactDraft', async (client, accessToken, userId) => {
      const result = await client.deleteCreatorArtifactDraft(
        accessToken,
        input.data.organizationId,
        input.data.artifactId,
        input.data.idempotencyKey,
      )
      invalidateCreatorArtifactCache(userId, input.data.organizationId)
      return result
    })
  })

  server.handle(RPC_CHANNELS.admin.CREATE_CREATOR_ARTIFACT_VERSION, async (_ctx, rawInput: unknown) => {
    const input = CreateCreatorArtifactVersionRpcInputSchema.safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization('createCreatorArtifactVersion', async (client, accessToken, userId) => {
      const result = await client.createCreatorArtifactVersion(accessToken, input.data)
      invalidateCreatorArtifactCache(userId, input.data.organizationId)
      return result
    })
  })

  // The renderer owns the selected File and PUTs it directly. This RPC only
  // renews a short-lived grant and never receives archive bytes.
  server.handle(RPC_CHANNELS.admin.CREATE_CREATOR_SKILL_UPLOAD_GRANT, async (_ctx, rawInput: unknown) => {
    const input = CreatorArtifactUploadGrantRpcInputSchema.safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization('createCreatorSkillUploadGrant', async (client, accessToken) => ({
      grant: await client.createCreatorSkillUploadGrant(accessToken, input.data),
    }))
  })

  server.handle(RPC_CHANNELS.admin.COMPLETE_CREATOR_SKILL_UPLOAD, async (_ctx, rawInput: unknown) => {
    const input = CreatorArtifactUploadCompleteRpcInputSchema.safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization('completeCreatorSkillUpload', async (client, accessToken, userId) => {
      const completed = await client.completeCreatorSkillUpload(accessToken, input.data)
      if (completed.uploadGeneration !== input.data.uploadGeneration) {
        throw new AdminError(
          'Admin service did not bind the upload generation',
          'version_conflict',
        )
      }
      const archiveChecksum = completed.archiveChecksum
      if (!archiveChecksum || archiveChecksum !== input.data.archiveChecksum) {
        throw new AdminError(
          'Admin service did not bind the uploaded archive checksum',
          'checksum_mismatch',
        )
      }
      if (completed.sizeBytes !== input.data.sizeBytes) {
        throw new AdminError(
          'Admin service did not bind the uploaded archive size',
          'checksum_mismatch',
        )
      }
      const result = await client.triggerCreatorSkillValidation(accessToken, {
        artifactId: input.data.artifactId,
        version: input.data.version,
      })
      invalidateCreatorArtifactCache(userId, input.data.organizationId)
      return { version: result }
    })
  })

  server.handle(RPC_CHANNELS.admin.PUBLISH_CREATOR_ARTIFACT_VERSION, async (_ctx, rawInput: unknown) => {
    const input = CreatorArtifactVersionRpcInputSchema.safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization('publishCreatorArtifactVersion', async (client, accessToken, userId) => {
      const result = await client.publishCreatorArtifactVersion(accessToken, input.data)
      invalidateCreatorArtifactCache(userId, input.data.organizationId)
      return result
    })
  })

  server.handle(RPC_CHANNELS.admin.DELETE_CREATOR_ARTIFACT_VERSION_DRAFT, async (_ctx, rawInput: unknown) => {
    const input = CreatorArtifactVersionRpcInputSchema.safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization('deleteCreatorArtifactVersionDraft', async (client, accessToken, userId) => {
      const result = await client.deleteCreatorArtifactVersionDraft(accessToken, input.data)
      invalidateCreatorArtifactCache(userId, input.data.organizationId)
      return result
    })
  })

  server.handle(RPC_CHANNELS.admin.SET_CREATOR_ARTIFACT_ARCHIVED, async (_ctx, rawInput: unknown) => {
    const input = CreatorArtifactArchiveRpcInputSchema.safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization('setCreatorArtifactArchived', async (client, accessToken, userId) => {
      const result = await client.setCreatorArtifactArchived(accessToken, input.data)
      invalidateCreatorArtifactCache(userId, input.data.organizationId)
      return result
    })
  })

  server.handle(RPC_CHANNELS.admin.REVOKE_CREATOR_ARTIFACT_VERSION, async (_ctx, rawInput: unknown) => {
    const input = CreatorArtifactRevokeRpcInputSchema.safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization('revokeCreatorArtifactVersion', async (client, accessToken, userId) => {
      const result = await client.revokeCreatorArtifactVersion(accessToken, input.data)
      invalidateCreatorArtifactCache(userId, input.data.organizationId)
      return result
    })
  })

  server.handle(RPC_CHANNELS.admin.GET_CREATOR_SKILL_DOWNLOAD_GRANT, async (_ctx, rawInput: unknown) => {
    const input = CreatorSkillDownloadRpcInputSchema.safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization('getCreatorSkillDownloadGrant', (client, accessToken) =>
      client.getCreatorSkillDownloadGrant(accessToken, input.data))
  })

  server.handle(RPC_CHANNELS.admin.GET_CREATOR_SKILL_SAFETY_STATUS, async (_ctx, rawInput: unknown) => {
    const input = CreatorSkillSafetyRpcInputSchema.safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization('getCreatorSkillSafetyStatus', (client, accessToken) =>
      client.getCreatorSkillSafetyStatus(accessToken, input.data))
  })

  // This is the authenticated receiving boundary for Creator Space's publish
  // intent.  It resolves the requested source organization from the current
  // Admin session before creating the draft, so query parameters can never
  // select an organization the session cannot access.
  server.handle(RPC_CHANNELS.admin.PUBLISH_CREATOR_APP, async (_ctx, rawInput: unknown) => {
    const input = CreatorAppPublishRpcInputSchema.safeParse(rawInput)
    if (!input.success) return adminInputError('VALIDATION_ERROR')
    return callOrganization('publishCreatorApp', async (client, accessToken, userId) => {
      const organizations = await client.listOrganizations(accessToken)
      const activeOrganizations = organizations.organizations.filter(item => (
        item.status !== 'suspended' && item.membership?.status === 'active'
      ))
      const resolved = resolveCreatorAppPublishingOrganization({
        requestedOrganizationId: input.data.organizationId,
        availableOrganizationIds: activeOrganizations.map(item => item.id),
        fallbackOrganizationId: null,
      })
      if (!resolved.organizationId) {
        throw new AdminError('The source organization is unavailable', 'ORGANIZATION_UNAVAILABLE')
      }
      if (input.data.mode === 'website') {
        const app = await client.createPlatformApp(accessToken, resolved.organizationId, { name: input.data.name, visibility: input.data.visibility, deliveryMode: 'remote_url', remoteUrl: input.data.websiteUrl! })
        const publication = { appId: app.id, releaseId: '', version: '1.0.0', status: 'published' as const }
        invalidateCreatorArtifactCache(userId, resolved.organizationId)
        return { publication }
      }
      const archive = Uint8Array.from(Buffer.from(input.data.payloadBase64!, 'base64'))
      const entries = decodeCreatorAppPayloadZip(archive)
      const analysis = analyzeCreatorAppPayload(entries)
      if (analysis.status === 'invalid') throw new AdminError(analysis.message, 'VALIDATION_ERROR')
      if (analysis.status === 'needs_entry_selection' && !input.data.selectedEntry) return { status: 'needs_entry_selection' as const, candidates: analysis.candidates }
      const entry = input.data.selectedEntry ?? (analysis.status === 'ready' ? analysis.candidate : undefined)
      if (!entry) throw new AdminError('Choose which detected file starts the application.', 'VALIDATION_ERROR')
      const app = input.data.appId
        ? { id: input.data.appId }
        : await client.createPlatformApp(accessToken, resolved.organizationId, { name: input.data.name, visibility: input.data.visibility, deliveryMode: 'local_bundle' })
      let created: {
        release: { id: string; appId: string; version: string }
        upload: { url: string; method: 'PUT'; headers?: Record<string, string> }
        bundle: ReturnType<typeof createCanonicalCreatorAppBundle>
      } | undefined
      for (let attempt = 0; attempt < CREATOR_APP_RELEASE_CONFLICT_RETRIES; attempt += 1) {
        const releases = await client.listPlatformAppReleases(accessToken, resolved.organizationId, app.id)
        const version = nextCreatorAppPatchVersion(releases)
        const bundle = createCanonicalCreatorAppBundle({
          entries, appId: app.id, version, name: input.data.name, entry,
        })
        try {
          const result = await client.createPlatformRelease(
            accessToken,
            resolved.organizationId,
            app.id,
            {
              version,
              runtime: bundle.manifest.runtime,
              checksum: `sha256:${bundle.checksum}`,
              sizeBytes: bundle.sizeBytes,
              platform: 'any',
              arch: 'any',
            },
          )
          created = { ...result, bundle }
          break
        } catch (error) {
          if (!(error instanceof AdminError) || error.status !== 409) throw error
        }
      }
      if (!created) {
        throw new AdminError(
          'Release version allocation conflicted repeatedly',
          'version_conflict',
          { status: 409 },
        )
      }
      const { release, upload, bundle } = created
      await client.uploadPlatformReleaseBundle(accessToken, upload, bundle.archive)
      await client.completeAndPublishPlatformRelease(accessToken, resolved.organizationId, app.id, release.id)
      const version = release.version
      const publication = { appId: app.id, releaseId: release.id, version, status: 'published' as const, checksum: bundle.checksum, sizeBytes: bundle.sizeBytes }
      invalidateCreatorArtifactCache(userId, resolved.organizationId)
      return { publication }
    })
  })
  return {
    async endCurrentSession(beforeDelete): Promise<AdminSessionEndResult> {
      const manager = getCredentialManager()
      const session = await sessions.captureForLogout(manager)
      if (session) {
        return await endAdminSession(
          manager,
          deps,
          sessions,
          session,
          'logout',
          () => beforeDelete?.(manager),
        )
          ? 'ended'
          : 'session_changed'
      }

      const cleared = await sessions.runExclusive(async () => {
        if (await manager.getAdminTokens()) return false
        await beforeDelete?.(manager)
        if ((await manager.inspectAdminCredentialPresence()).status !== 'absent') {
          throw new AdminCredentialDeletionError()
        }
        return true
      })
      return cleared ? 'no_session' : 'session_changed'
    },
  }
}

const CREATOR_ARTIFACT_CACHE_TTL_MS = 30_000
const creatorArtifactCatalogCache = new Map<string, {
  expiresAt: number
  value: Awaited<ReturnType<AdminClient['listCreatorArtifacts']>>
}>()
let creatorArtifactGlobalGeneration = 0
const creatorArtifactUserGenerations = new Map<string, number>()
const creatorArtifactOrganizationGenerations = new Map<string, number>()

interface CreatorArtifactCacheGeneration {
  global: number
  user: number
  organization: number
}

function creatorArtifactCacheGeneration(
  userId: string,
  organizationId: string,
): CreatorArtifactCacheGeneration {
  return {
    global: creatorArtifactGlobalGeneration,
    user: creatorArtifactUserGenerations.get(userId) ?? 0,
    organization: creatorArtifactOrganizationGenerations
      .get(`${userId}\0${organizationId}`) ?? 0,
  }
}

function creatorArtifactCacheGenerationMatches(
  userId: string,
  organizationId: string,
  generation: CreatorArtifactCacheGeneration,
): boolean {
  const current = creatorArtifactCacheGeneration(userId, organizationId)
  return current.global === generation.global
    && current.user === generation.user
    && current.organization === generation.organization
}

function invalidateAllCreatorArtifactCaches(): void {
  creatorArtifactGlobalGeneration += 1
  creatorArtifactCatalogCache.clear()
  creatorArtifactUserGenerations.clear()
  creatorArtifactOrganizationGenerations.clear()
}

/**
 * One-shot direct-switch cleanup step: invalidates every cached creator
 * artifact / skill view. There is no client-side skill-enablement cache —
 * enablement state is server-authoritative — so this covers the local skill
 * caches that do exist.
 */
export function clearLegacySkillCaches(): boolean {
  try {
    invalidateAllCreatorArtifactCaches()
    return true
  } catch {
    return false
  }
}

function invalidateCreatorArtifactCache(userId: string, organizationId?: string): void {
  if (organizationId) {
    // Publication and membership changes alter what every member may see.
    // A per-actor eviction leaves a recently cached member catalog showing a
    // stale role view after an owner changes that member's role.
    creatorArtifactGlobalGeneration += 1
    creatorArtifactCatalogCache.clear()
    creatorArtifactOrganizationGenerations.clear()
    return
  } else {
    creatorArtifactUserGenerations.set(
      userId,
      (creatorArtifactUserGenerations.get(userId) ?? 0) + 1,
    )
  }
  const prefix = organizationId ? `${userId}\0${organizationId}\0` : `${userId}\0`
  for (const key of creatorArtifactCatalogCache.keys()) {
    if (key.startsWith(prefix)) creatorArtifactCatalogCache.delete(key)
  }
}

/**
 * Best-effort refresh of the synchronous Generative UI remote-toggle cache
 * from /api/capabilities. Called on production paths that run while logged in
 * (post-login VALIDATE, creator artifact capabilities) so the org-level
 * `generativeUI.inline` kill switch actually reaches per-turn tool eligibility.
 * A failed read keeps the previously cached value (absent still = enabled).
 */
async function refreshGenerativeUiRemoteCapability(
  client: AdminClient,
  accessToken: string,
): Promise<void> {
  try {
    setGenerativeUiRemoteCapability(await client.getGenerativeUiCapability(accessToken));
  } catch {
    // Capability read is best-effort; toggle cache keeps its previous value.
  }
}

/**
 * Best-effort refresh of the remote web_app artifact policy cache (POO-102),
 * from the same authenticated org context as the Generative UI toggle above
 * and on the same production paths. The result is clamped before caching, so
 * only tightened policies ever land. A failed read keeps the previously
 * cached policy (defaulting to enabled + local hard caps when nothing was
 * ever received).
 */
async function refreshWebAppArtifactPolicy(
  client: AdminClient,
  accessToken: string,
): Promise<void> {
  try {
    setWebAppArtifactPolicy(await client.getWebAppArtifactPolicy(accessToken));
  } catch {
    // Policy read is best-effort; the cache keeps its previous value.
  }
}

function requireAdminUrl(): string {
  const adminUrl = getAdminUrl()
  if (!adminUrl) {
    throw new AdminError('Admin URL is not configured', 'VALIDATION_ERROR')
  }
  return adminUrl
}

function createPublicAdminClient(adminUrl: string): AdminClient {
  return new AdminClient(adminUrl)
}

function createAuthenticatedAdminClient(
  adminUrl: string,
  manager: CredentialManager,
  sessions: AdminSessionCoordinator,
  requestContext: AdminRequestContext,
): AdminClient {
  return new AdminClient(adminUrl, {
    tokenStore: {
      async getRefreshToken() {
        return await sessions.isCurrent(manager, requestContext.session)
          ? requestContext.session.tokens.refreshToken
          : null
      },
      async onTokensRefreshed(tokens) {
        const refreshedSession = await persistRefreshedTokens(
          manager,
          sessions,
          requestContext.session,
          tokens,
        )
        if (!refreshedSession) throw new AdminSessionChangedError()
        requestContext.session = refreshedSession
      },
    },
  })
}

function adminUserFromStoredTokens(tokens: StoredAdminTokens): AdminUser {
  return {
    id: tokens.userId,
    username: tokens.username,
    displayName: tokens.displayName ?? null,
    avatarUrl: tokens.avatarUrl ?? null,
    role: tokens.role ?? 'member',
    groupIds: tokens.groupIds ?? [],
  }
}

async function persistVerifiedAdminUser(
  manager: CredentialManager,
  sessions: AdminSessionCoordinator,
  expected: AdminSessionSnapshot,
  user: AdminUser,
): Promise<AdminSessionSnapshot | null> {
  if (user.id !== expected.tokens.userId) {
    throw new AdminError(
      'Admin validation identity does not match the current session',
      'INVALID_TOKEN',
    )
  }
  const persisted = await sessions.mutateIfCurrent(
    manager,
    expected,
    async current => {
      const updated: StoredAdminTokens = {
        accessToken: current.accessToken,
        refreshToken: current.refreshToken,
        expiresAt: current.expiresAt,
        userId: user.id,
        username: user.username,
        displayName: user.displayName ?? undefined,
        // POO-487: the verified identity write-back carries the avatar too —
        // same field-for-field discipline as displayName (IDNC-01/02/09).
        avatarUrl: user.avatarUrl ?? undefined,
        role: user.role,
        groupIds: user.groupIds,
      }
      // POO-415: VALIDATE runs before every turn, so the identical verified
      // identity used to rewrite the credential store each time. When the
      // verified user fields match the stored tokens field-for-field, the
      // write (and its generation advance) changes nothing observable — skip
      // it and hand back the current snapshot unchanged. The server remains
      // authoritative: ANY field difference still writes.
      const verifiedIdentityMatchesStored =
        current.userId === updated.userId
        && current.username === updated.username
        && (current.displayName ?? undefined) === updated.displayName
        && (current.avatarUrl ?? undefined) === updated.avatarUrl
        && current.role === updated.role
        && storedGroupIdsEqual(current.groupIds, updated.groupIds)
      if (verifiedIdentityMatchesStored) {
        return sessions.createSnapshot(current)
      }
      sessions.advanceGeneration()
      await manager.setAdminTokens(updated)
      return sessions.createSnapshot(updated)
    },
  )
  return persisted.applied ? persisted.value! : null
}

/** POO-415: strict element-wise comparison for the optional groupIds field. */
function storedGroupIdsEqual(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  const leftIds = left ?? []
  const rightIds = right ?? []
  return leftIds.length === rightIds.length
    && leftIds.every((id, index) => id === rightIds[index])
}

class AdminCredentialDeletionError extends Error {
  readonly errorCode = 'LOCAL_CREDENTIAL_DELETE_FAILED'
  constructor() { super('Local credentials could not be cleared. Retry logout.') }
}

async function endAdminSession(
  manager: CredentialManager,
  deps: Pick<HandlerDeps, 'onAdminSessionEnding' | 'platform'> | undefined,
  sessions: AdminSessionCoordinator,
  expected: AdminSessionSnapshot,
  reason: AdminSessionEndReason,
  beforeDelete?: () => void | Promise<void>,
  whileEnding?: () => void | Promise<void>,
): Promise<boolean> {
  const transition = await sessions.beginEnding(
    manager,
    expected,
    accountId => deps?.onAdminSessionEnding?.(accountId),
  )
  if (!transition) return false
  // POO-415: an ending session invalidates every cached compute selection —
  // the next resolution must come from a fresh, re-verified sync.
  clearProductSpaceSelectionCache()
  const { session: ending, cleanup, transitionEpoch: ownedTransitionEpoch } = transition
  // R38-1/R39-1: this flow OWNS the immutable transition epoch returned by
  // beginEnding. It never reads the mutable global active epoch, so a newer
  // transition queued concurrently can never be aborted by this older flow.
  // R31: the transition epoch was already published inside beginEnding's
  // ownership section — synchronously before its cleanup could snapshot
  // executions. Publication at the caller would be too late.

  // R39-1: settlement happens in this outer finally using ONLY the owned
  // epoch: commit after the credential/session transition committed, abort
  // on every earlier exit or thrown dependency. The settle CAS protects a
  // newer transition from being cleared by this older flow.
  let didEnd = false
  try {
  // Catalog authorization and the host lifecycle fence are already active.
  // Slow remote/process cleanup stays outside the lock so a replacement login
  // can proceed; final token deletion is guarded by the ending snapshot CAS.
  try {
    await whileEnding?.()
  } catch (error) {
    deps?.platform.logger.warn(
      '[Admin] session-ending side effect failed; continuing fail-closed cleanup:',
      error instanceof Error ? error.message : String(error),
    )
  }
  try {
    await cleanup
  } catch (error) {
    deps?.platform.logger.warn(
      '[Admin] local app cleanup failed while ending the session; continuing fail-closed cleanup:',
      error instanceof Error ? error.message : String(error),
    )
  }

  // The ProductSpace fence is Main state that outlives the renderer's own
  // revoke attempt: end the session's runtime scope too, so a logout can
  // never return while a committed fence (or offline view) survives.
  try {
    await revokeRuntimeProductSpaceFence()
  } catch (error) {
    deps?.platform.logger.warn(
      '[Admin] ProductSpace fence revoke failed while ending the session:',
      error instanceof Error ? error.message : String(error),
    )
  }

  const ended = await sessions.finishEndingIfCurrent(
    manager,
    ending,
    async () => {
      try {
        await beforeDelete?.()
      } catch (error) {
        deps?.platform.logger.warn(
          '[Admin] secondary session cleanup failed; deleting Admin credentials:',
          error instanceof Error ? error.message : String(error),
        )
      }
      try {
        // A common logout may already have removed this token in beforeDelete.
        // False is idempotent success only when a fresh presence read proves
        // absence; unreadable storage and retained tokens are failures.
        await manager.deleteAdminTokens()
        if ((await manager.inspectAdminCredentialPresence()).status !== 'absent') {
          throw new Error('Admin credentials remain after deletion')
        }
      } catch {
        throw new AdminCredentialDeletionError()
      }
      return true
    },
  )
  didEnd = ended.applied && ended.value === true
  if (didEnd) {
    // The Admin credentials are gone: the synchronous authenticated-account
    // mirror drops to signed-out (a replacement login re-commits it).
    setSyncTrustedProductSpaceAccountId(null)
    invalidateAllCreatorArtifactCaches()
    // POO-227: written only once the tokens are really gone — never on the
    // exits above, where there was nothing to end. The LOGOUT handler's own
    // `admin_logout` record follows this one and stays as it was.
    writeDiagEvent({ event: 'admin_session_ended', reason })
  }
  } finally {
    // R39-1: owner-matched settlement from the outer finally — commit only
    // after the credential/session transition committed; abort on every
    // earlier exit or thrown dependency. The epoch CAS makes this a no-op
    // if a newer transition has superseded this owner.
    settleAccountTransition(ownedTransitionEpoch, didEnd ? 'commit' : 'abort')
  }
  return didEnd
}

async function completeAdminLogin(args: {
  adminUrl: string
  manager: CredentialManager
  login: AdminLoginResponse
  loginAttempt: number
  sessions: AdminSessionCoordinator
  deps: Pick<
    HandlerDeps,
    'onAdminSessionEnding' | 'onAdminSessionStarted' | 'platform' | 'sessionManager'
  >
  onSyncFailure: (error: unknown) => void
}): Promise<AdminSessionSnapshot | null> {
  // R38-1/R39-1: handle for the transition this replacement login may
  // begin. Settlement is owner-matched and happens on EVERY path below:
  // commit only after the credential/session snapshot committed, abort on
  // stale-attempt exit, cleanup rejection, or any thrown dependency.
  let replacementTransitionEpoch: number | null = null
  let replacementCommitted = false
  const replacement = await args.sessions.runExclusive(async () => {
    if (!args.sessions.isLatestLoginAttempt(args.loginAttempt)) return null

    const previousTokens = await args.manager.getAdminTokens()
    const previousAdminConnectionSlugs = getAdminManagedConnectionSlugs()
    const switchingAccounts = Boolean(
      previousTokens && previousTokens.userId !== args.login.user.id,
    )

    // Advancing before the first cleanup await makes every older request
    // stale for the full account-transition window.
    const transitionGeneration = args.sessions.advanceGeneration()
    if (previousTokens && switchingAccounts) {
      args.sessions.closeAuthorizationForEnding(previousTokens.userId)
      // Account replacement must be total before account B becomes usable:
      // every registered execution of account A (assistant sessions and
      // Local Apps alike) must reach a terminal state, and account A's
      // ProductSpace fence must be revoked — BEFORE account B's tokens land
      // or its session starts. A failed stop or revoke propagates: the
      // replacement is refused with a retryable local error and the login
      // can be retried once the runtime is clean. The coordinator
      // deduplicates this against an already-running logout cleanup.
      //
      // The lock-free account-transition epoch is advanced SYNCHRONOUSLY
      // before the first cleanup await: in-flight execution starts that
      // captured the previous epoch fail closed even while the mirror still
      // shows account A and the fence revoke is queued behind the switch
      // lock. The epoch is monotonic — an aborted replacement keeps stale
      // starts refused while fresh starts simply capture the new epoch.
      replacementTransitionEpoch = beginAccountTransition()
      try {
        await args.sessions.getOrStartAccountCleanup(
          previousTokens.userId,
          transitionGeneration,
          async () => {
            await args.deps.onAdminSessionEnding?.(previousTokens.userId)
            await revokeRuntimeProductSpaceFence()
          },
        )
      } catch (error) {
        // R38-1: the owner explicitly aborts — the prior account boundary
        // is restored as valid instead of leaving the runtime stuck on
        // account_transition_pending forever.
        settleAccountTransition(replacementTransitionEpoch, 'abort')
        args.deps.platform.logger.warn(
          '[Admin] previous account cleanup failed during login replacement; refusing the replacement:',
          error instanceof Error ? error.message : String(error),
        )
        throw new AdminError(
          'The previous account is still shutting down. Retry the sign-in.',
          'account_transition_pending',
        )
      }
      await deleteAdminManagedConnections(
        args.manager,
        previousAdminConnectionSlugs,
      )
      setAdminConfigVersion(undefined)
    }

    const nextTokens: StoredAdminTokens = {
      accessToken: args.login.accessToken,
      refreshToken: args.login.refreshToken,
      expiresAt: expiresAtFromNow(args.login.expiresIn),
      userId: args.login.user.id,
      username: args.login.user.username,
      displayName: args.login.user.displayName ?? undefined,
      avatarUrl: args.login.user.avatarUrl ?? undefined,
      role: args.login.user.role,
      groupIds: args.login.user.groupIds,
    }
    await args.deps.onAdminSessionStarted?.(args.login.user.id)
    // POO-256: a freshly authenticated session invalidates the old billing
    // transport's channel cooldown on both recovery loops.
    resetAssistantBillingChannel()
    await args.manager.setAdminTokens(nextTokens)
    // POO-487: seed the prompt-identity cache from the login receipt (the
    // full spaces projection follows via the best-effort read below — never
    // blocking the login path).
    cachePromptIdentityProfile(args.login.user.id, {
      displayName: args.login.user.displayName,
      avatarUrl: args.login.user.avatarUrl,
      phoneMasked: null,
      spaces: [],
    })
    void (async () => {
      try {
        const fresh = await createPublicAdminClient(args.adminUrl)
          .getMyProfile(nextTokens.accessToken)
        cachePromptIdentityProfile(args.login.user.id, fresh)
      } catch {
        // The seeded receipt stands until the next successful read.
      }
    })()
    // Only a newly authenticated session may reopen the account-level Catalog
    // gate. Individual organizations remain offline until their own sync.
    resumeAppCatalogAccessForAccount(args.login.user.id)
    setAdminConfigVersion(undefined)

    if (!switchingAccounts) {
      await deleteAdminManagedConnections(
        args.manager,
        previousAdminConnectionSlugs,
      )
    }
    return args.sessions.createSnapshot(nextTokens)
  })
  // R39-1: owner-matched settlement — commit only when the credential/
  // session snapshot committed; abort on stale attempt or any thrown
  // dependency. The outer catch guarantees the abort on every throw.
  try {
    if (replacement) replacementCommitted = true
    if (replacementTransitionEpoch !== null) {
      settleAccountTransition(replacementTransitionEpoch, replacementCommitted ? 'commit' : 'abort')
    }
    if (!replacement) return null

    try {
      const synced = await syncAdminConnections({
        adminUrl: args.adminUrl,
        manager: args.manager,
        sessions: args.sessions,
        session: replacement,
        // Review M2: deps so a policy carried by the NEW account's first
        // sync triggers applyThinkingPolicyChange. Ordering is safe as-is:
        // the sync (and its recompute) runs AFTER the replacement snapshot
        // committed, so sessions re-resolve against the new account's
        // policy — no deferral needed.
        deps: args.deps,
      })
      return synced.session
    } catch (error) {
      if (error instanceof AdminSessionChangedError) return null
      // Authentication has already succeeded and the one-time code may already
      // be consumed. Keep the persisted session, but fail closed for model
      // authorization so a previous account's managed connections cannot be used.
      args.onSyncFailure(error)
      return await args.sessions.isCurrent(args.manager, replacement)
        ? replacement
        : null
    }
  } catch (error) {
    // R39-1: a dependency thrown after begin must abort the owned
    // transition (the settle CAS makes a repeated settlement a no-op).
    if (replacementTransitionEpoch !== null && !replacementCommitted) {
      settleAccountTransition(replacementTransitionEpoch, 'abort')
    }
    throw error
  }
}

function logPostLoginSyncFailure(
  log: HandlerDeps['platform']['logger'],
  error: unknown,
): void {
  const failure = toAdminRpcError(error)
  writeDiagEvent({
    event: 'admin_post_login_sync_failed',
    ...pickDiagFailure(failure),
  })
  log?.warn(
    '[Admin] post-login connection sync failed; session remains authenticated:',
    error instanceof Error ? error.message : String(error),
  )
}

/** Error-code subset of an RPC failure that the diagnostic log may carry. */
type DiagFailure = { errorCode: string; status?: number; requestId?: string }

function pickDiagFailure(failure: DiagFailure): {
  errorCode: string
  status?: number
  requestId?: string
} {
  return {
    errorCode: failure.errorCode,
    ...(typeof failure.status === 'number' ? { status: failure.status } : {}),
    ...(failure.requestId ? { requestId: failure.requestId } : {}),
  }
}

/**
 * POO-223 (OBS-LOG-02): the diagnostic trail of one login attempt. Each stage
 * writes one line with the same stable error code the renderer receives, so a
 * user report can be matched to the log by code alone. Nothing here can throw
 * or change the login outcome: the writer is inert outside the desktop main
 * process and drops on failure.
 */
function startLoginDiag(method: 'password' | 'phone_code' | 'browser') {
  const startedAt = Date.now()
  let serverAnswered = false
  writeDiagEvent({ event: 'admin_login_started', method })
  const serverResult = (failure?: DiagFailure): void => {
    serverAnswered = true
    writeDiagEvent({
      event: 'admin_login_server_result',
      method,
      ok: !failure,
      ...(failure ? pickDiagFailure(failure) : {}),
      durationMs: Date.now() - startedAt,
    })
  }
  const localSave = (ok: boolean, errorCode?: string): void => {
    writeDiagEvent({ event: 'admin_login_local_save', ok, ...(errorCode ? { errorCode } : {}) })
  }
  return {
    /** The server answered the credential check — success or failure. */
    serverResult,
    /** Tokens were persisted locally (or the attempt was superseded). */
    localSave,
    /** Attribute a thrown error to the stage that was running when it threw. */
    stageFailure(failure: DiagFailure): void {
      if (serverAnswered) localSave(false, failure.errorCode)
      else serverResult(failure)
    },
    finished(ok: boolean, failure?: DiagFailure): void {
      writeDiagEvent({ event: 'admin_login_finished', method, ok, ...(failure ? pickDiagFailure(failure) : {}) })
    },
  }
}

function writeLogoutDiag(ok: boolean, errorCode?: string): void {
  writeDiagEvent({ event: 'admin_logout', ok, ...(errorCode ? { errorCode } : {}) })
}

async function ensureValidTokens(
  adminUrl: string,
  manager: CredentialManager,
  sessions: AdminSessionCoordinator,
  deps?: Pick<HandlerDeps, 'onAdminSessionEnding' | 'platform'>,
  expectedSession?: AdminSessionSnapshot,
): Promise<TokenValidationResult> {
  const initialSession = expectedSession ?? await sessions.capture(manager)
  if (!initialSession) return { tokens: null }
  if (!await sessions.isCurrent(manager, initialSession)) return { tokens: null, stale: true }
  const { tokens } = initialSession

  if (!manager.isExpired({
    value: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: tokens.expiresAt,
  })) {
    return {
      tokens,
      session: initialSession,
      accessMode: 'online',
    }
  }

  try {
    const refreshed = await createPublicAdminClient(adminUrl)
      .refresh(tokens.refreshToken)
    const refreshedSession = await persistRefreshedTokens(
      manager,
      sessions,
      initialSession,
      refreshed,
    )
    if (!refreshedSession) return { tokens: null, stale: true }
    return {
      tokens: refreshedSession.tokens,
      session: refreshedSession,
      accessMode: 'online',
    }
  } catch (error) {
    if (error instanceof AdminSessionChangedError) {
      return { tokens: null, stale: true }
    }
    // POO-314: the refresh boundary. A DEFINITE negative answer (401, the
    // session codes, or "this account may not use the desktop" — FORBIDDEN /
    // HTTP 403) ends the session and deletes the stored credentials, so the
    // user is never left holding tokens the server has unambiguously refused.
    if (isSessionEndingRefreshBoundaryFailure(error)) {
      const ended = await endAdminSession(
        manager,
        deps,
        sessions,
        initialSession,
        'token_refresh_failed',
      )
      if (!ended) return { tokens: null, stale: true }
      return {
        tokens: null,
        authError: toAdminRpcError(error),
      }
    }
    if (isTemporaryAdminFailure(error)) {
      // POO-314 review F9: one diagnostic line per keep-credential decision,
      // so field logs can explain a persistent offline state (rate limit,
      // outage) without any token or payload content.
      writeDiagEvent({
        event: 'admin_refresh_kept_offline',
        ...pickDiagFailure(toAdminRpcError(error)),
      })
      if (!await sessions.isCurrent(manager, initialSession)) {
        return { tokens: null, stale: true }
      }
      return {
        tokens,
        session: initialSession,
        accessMode: 'offline',
        warning: toAdminRpcError(error).message,
      }
    }
    // POO-314: an unknown refresh failure carries no definite verdict about
    // the account or its tokens — it could be a proxy hiccup, a captive
    // portal, a new transient server code this build does not know. The old
    // behavior deleted the stored credentials here, logging the user out on
    // an undiagnosed error. Keep the stored credentials and answer offline
    // exactly like the temporary branch; only a DEFINITE decision deletes.
    // POO-314 review F9: same one-line explanation for field logs.
    writeDiagEvent({
      event: 'admin_refresh_kept_offline',
      ...pickDiagFailure(toAdminRpcError(error)),
    })
    if (!await sessions.isCurrent(manager, initialSession)) {
      return { tokens: null, stale: true }
    }
    return {
      tokens,
      session: initialSession,
      accessMode: 'offline',
      warning: toAdminRpcError(error).message,
    }
  }
}

async function persistRefreshedTokens(
  manager: CredentialManager,
  sessions: AdminSessionCoordinator,
  expected: AdminSessionSnapshot,
  refreshed: AdminRefreshResponse,
  shouldPersist?: () => boolean,
): Promise<AdminSessionSnapshot | null> {
  const persisted = await sessions.mutateIfCurrent(
    manager,
    expected,
    async existing => {
      if (shouldPersist && !shouldPersist()) return null
      const updated: StoredAdminTokens = {
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken,
        expiresAt: expiresAtFromNow(refreshed.expiresIn),
        userId: existing.userId,
        username: existing.username,
        displayName: existing.displayName,
        avatarUrl: existing.avatarUrl,
        role: existing.role,
        groupIds: existing.groupIds,
      }
      sessions.advanceGeneration()
      await manager.setAdminTokens(updated)
      return sessions.createSnapshot(updated)
    },
  )
  return persisted.applied ? (persisted.value ?? null) : null
}

async function syncAdminConnections(args: {
  adminUrl: string
  manager: CredentialManager
  sessions: AdminSessionCoordinator
  session?: AdminSessionSnapshot
  deps?: Pick<HandlerDeps, 'onAdminSessionEnding' | 'platform' | 'sessionManager'>
  requiredScope?: ProductSpaceConnectionScope
  /**
   * POO-415: MUTABLE intent of the selection resolve that owns this sync. A
   * prefetch sync must never end the session on an auth failure nor run the
   * destructive temporary-failure cleanup; a REAL resolve joining the flight
   * flips the flag (see the resolver's join) so the catch below reads the
   * live value and reverts to full real-operation semantics. When the catch
   * adjudicates the failure as prefetch-owned it stamps `settling` on this
   * same object before rethrowing.
   */
  prefetchIntent?: ProductSpacePrefetchIntent
}): Promise<{
  defaultModel?: string
  configVersion: string
  connectionCount: number
  defaultConnection: string | null
  session: AdminSessionSnapshot
  /**
   * POO-415 review: the compute-selection invalidation epoch observed at this
   * sync's commit, BEFORE its own optional digest clear. The selection
   * resolver requires it to equal the epoch its in-flight resolve was
   * STARTED under: any invalidation that landed while the resolve was in
   * flight — including the older sync's own digest clear when it commits
   * after a newer table — makes the two differ and fences the stale result
   * out of the cache. A resolve whose sync commits with no intervening
   * invalidation (the cold-start first sync included) still caches.
   */
  selectionCacheEpochAtCommit: number
}> {
  let session = args.session
  if (!session) {
    const tokens = await ensureValidTokens(
      args.adminUrl,
      args.manager,
      args.sessions,
      args.deps,
    )
    if (!tokens.tokens) {
      if (tokens.stale) throw new AdminSessionChangedError()
      throw new AdminError('Admin session is not logged in', 'UNAUTHORIZED')
    }
    if (tokens.accessMode === 'offline') {
      throw new AdminError('Failed to reach admin server', 'NETWORK_ERROR')
    }
    session = tokens.session
  }
  const requestContext: AdminRequestContext = { session }
  const fenceGeneration = getRuntimeFenceGeneration()
  const activeSpaceId = isRuntimeFenceBoundToAccount(session.tokens.userId)
    ? getRuntimeActiveProductSpace() : null
  const requestedSpaceId = args.requiredScope?.productSpaceId ?? activeSpaceId
  const assertScope = () => {
    if (getRuntimeFenceGeneration() !== fenceGeneration
      || args.requiredScope && (session.tokens.userId !== args.requiredScope.accountId
        || !isRuntimeFenceBoundToAccount(args.requiredScope.accountId)
        || getRuntimeActiveProductSpace() !== args.requiredScope.productSpaceId
        || isSwitchInProgress() || isRuntimeOfflineReadOnly() || isRuntimeProductSpaceRestricted(args.requiredScope.productSpaceId))) {
      throw new AdminSessionChangedError()
    }
  }
  assertScope()
  try {
    const client = createAuthenticatedAdminClient(
      args.adminUrl,
      args.manager,
      args.sessions,
      requestContext,
    )
    const response = await client.getLlmConnections(
      requestContext.session.tokens.accessToken,
      requestedSpaceId ?? undefined,
    )
    assertScope()
    const wrongRequestedScope = args.requiredScope && response.productSpaceId !== requestedSpaceId
    const wrongScopedConnection = response.productSpaceId && (
      (requestedSpaceId && response.productSpaceId !== requestedSpaceId)
      || response.connections.some(connection => connection.slug !== `polo-space-${response.productSpaceId}`)
      || (response.defaultConnection !== null && response.defaultConnection !== `polo-space-${response.productSpaceId}`)
    )
    if (wrongRequestedScope || wrongScopedConnection) {
      throw new AdminError('Compute configuration belongs to another ProductSpace', 'FORBIDDEN')
    }
    // POO-435: captured before the commit so the post-commit re-resolution
    // only fires when this sync actually changed the stored policy.
    const previousThinkingPolicy = getAdminThinkingPolicy()
    const applied = await args.sessions.mutateIfCurrent(
      args.manager,
      requestContext.session,
      // Global lock order is Admin session → ProductSpace switch, matching
      // account replacement. Network I/O stays outside both mutation locks.
      async () => withSwitchLock(async () => {
        assertScope()
        const incomingSlugs = new Set(
          response.connections.map(connection => connection.slug),
        )
        for (const existing of getLlmConnections()) {
          if (
            existing.managedBy === 'admin'
            && !incomingSlugs.has(existing.slug)
          ) {
            await deleteConnectionAndCredentials(args.manager, existing.slug)
          }
        }

        for (const connection of response.connections) {
          await upsertAdminConnection(
            args.manager,
            connection,
            response.configVersion,
            requestContext.session.tokens.accessToken,
          )
        }

        if (
          response.defaultConnection
          && getLlmConnections().some(
            connection => connection.slug === response.defaultConnection,
          )
        ) {
          setDefaultLlmConnection(response.defaultConnection)
        }
        setAdminConfigVersion(response.configVersion)
        // POO-113: consume the admin rollout switch for the browser fast
        // decider. An absent field means enabled so an older admin keeps the
        // new client on the managed path.
        setBrowserFastDeciderEnabled(response.browserFastDecider?.enabled ?? true)
        // POO-435 / POL-398: consume the optional backend thinking policy.
        // Lenient parse — an absent, malformed or wrong-versioned field
        // stores "no policy" and the built-in default applies (THK-06).
        const parsedThinkingPolicy = thinkingPolicySchema.safeParse(response.thinkingPolicy)
        setAdminThinkingPolicy(parsedThinkingPolicy.success ? parsedThinkingPolicy.data : undefined)
        // POO-533: consume the optional delegate policy. Lenient parse — an
        // absent, malformed or wrong-versioned field stores "no policy" and
        // the delegate tool never registers (fail closed).
        setAdminDelegatePolicy(parseDelegatePolicy(response.delegatePolicy))
        // POO-568: consume the optional compaction-automation switch (large-
        // output envelope + pressure-triggered microcompact). Lenient parse —
        // only the literal `true` stores the switch; anything else clears it
        // and the feature stays off (fail closed, 运营不配即关).
        setAdminCompactionAutomation(parseCompactionAutomation(response.compactionAutomation))
        // POO-260 U-C1: consume the optional personal-memory switch (memory
        // app card + every memory entry point). Same lenient contract — only
        // the literal `true` stores it; absent/malformed stays hidden
        // (fail closed, 运营不配即关). U-C13: the per-space user-switch cache
        // refresh fires AFTER the commit below (outside the mutation locks).
        setAdminPersonalMemory(parsePersonalMemory(response.personalMemory))
        // POO-611: consume the optional official sub-agents roster. Lenient
        // per-entry parse — an absent/malformed field writes an empty cache
        // (built-in roster applies, no diag); a wrong version lands
        // `unsupported_version`; bad entries are dropped one by one so a
        // single broken entry never takes down the rest. The roster lives in
        // its OWN device-level cache file — deliberately NOT via
        // setAdminDelegatePolicy / config.json, so a roster change never
        // rebuilds the coordinator (live-read: the next turn reads the new
        // cache).
        // POO-610 (C4 review hand-off ③): the try is NARROWED to parse +
        // cache-write only; the outcome diag moved AFTER the try so a diag
        // write failure can never be misattributed as `write_failed`.
        // `write_failed` carries a `errorSummary` machine word + errno/syscall
        // via machineWordDiagSummary (brain_library_write precedent — the
        // cache-write error messages embed local paths, so the message itself
        // never travels). A parse/write failure lands one diag line and never
        // fails the sync.
        let rosterDiag: { outcome: 'unsupported_version' | 'fallback_all_invalid' | 'dropped_invalid'; count: number } | undefined
        try {
          const parsedRoster = parseOfficialSubAgents(response.officialSubAgents)
          writeOfficialSubAgentsCache(parsedRoster?.agents ?? [])
          if (parsedRoster && parsedRoster.outcome !== 'ok') {
            rosterDiag = { outcome: parsedRoster.outcome, count: parsedRoster.count }
          }
        } catch (error) {
          writeDiagEvent({
            event: 'sub_agents_sync',
            outcome: 'write_failed',
            count: 0,
            errorSummary: machineWordDiagSummary('write_failed', error),
          })
        }
        if (rosterDiag) {
          writeDiagEvent({ event: 'sub_agents_sync', outcome: rosterDiag.outcome, count: rosterDiag.count })
        }
      }, { phase: 'compute-connection-commit', productSpaceId: requestedSpaceId }),
    )
    if (!applied.applied) throw new AdminSessionChangedError()
    // POO-435: when the committed policy differs from the previous one,
    // re-resolve sessions that follow the policy (no caller override). Runs
    // AFTER the commit, outside the session/switch locks, and a failure only
    // warns — it must never fail the sync itself (same contract as the
    // post-sync auth listener below).
    const thinkingPolicyChanged = JSON.stringify(previousThinkingPolicy ?? null)
      !== JSON.stringify(getAdminThinkingPolicy() ?? null)
    if (thinkingPolicyChanged) {
      try {
        args.deps?.sessionManager?.applyThinkingPolicyChange?.()
      } catch (error) {
        args.deps?.platform.logger?.warn(
          '[Admin] thinking policy re-resolution after sync failed:',
          error instanceof Error ? error.message : String(error),
        )
      }
    }
    // POO-260 U-C13: refresh the per-space memory user-switch cache after a
    // sync lands (提交空间之外的另一刷新时机). Fire-and-forget and error-
    // isolated — a memory API failure must never fail the sync itself (same
    // contract as the post-sync listeners above). 运营不配即关: when the
    // feature is not configured the refresh skips without any network call.
    void refreshMemorySpaceSwitchCache('sync_connections').catch(() => {
      // 静默：refreshMemorySpaceSwitchCache 结构化为 outcome，不抛业务错误。
    })
    // POO-242: the commit landed (connections + credentials persisted), so the
    // host can now re-resolve the default connection and re-apply process
    // auth. Fire the listener only when the committed set actually changed
    // (digest compare; the first sync after process start has no previous
    // digest and always fires) so repeated no-op syncs never churn
    // `reinitializeAuth`. The digest read/compare/write and the listener stay
    // outside the session/switch locks, and a listener failure must never
    // fail the sync itself — it only warns.
    const committedDigest = adminConnectionsCommitDigest(response.connections, response.configVersion)
    const shouldFireListener = committedDigest !== lastFiredAdminConnectionsDigest
    lastFiredAdminConnectionsDigest = committedDigest
    // POO-415 review: captured synchronously in the commit's block BEFORE
    // this sync's own optional digest clear — the commit, its optional clear
    // and this read cannot interleave. This is the epoch the in-flight
    // selection resolve was started under iff NO other path committed a
    // changed table (or otherwise invalidated) while it was in flight: an
    // older sync that lands its commit AFTER the newer table and fires its
    // own digest clear cannot re-earn freshness through its own bump.
    const selectionCacheEpochAtCommit = productSpaceSelectionInvalidationEpoch
    if (shouldFireListener) {
      // POO-415: the committed connection table (slugs, default models,
      // configVersion) changed — any cached compute selection may be stale.
      clearProductSpaceSelectionCache()
      try {
        await adminConnectionsSyncedListener?.()
      } catch (error) {
        args.deps?.platform.logger?.warn(
          '[Admin] post-sync auth reinitialization failed:',
          error instanceof Error ? error.message : String(error),
        )
      }
    }
    return {
      configVersion: response.configVersion,
      connectionCount: response.connections.length,
      defaultConnection: response.defaultConnection,
      ...(response.productSpaceId ? { defaultModel: response.connections.find(connection => connection.slug === response.defaultConnection)?.defaultModel } : {}),
      session: requestContext.session,
      selectionCacheEpochAtCommit,
    }
  } catch (error) {
    if (error instanceof AdminSessionChangedError) throw error
    // POO-415: read LIVE — a REAL resolve that joined this flight has already
    // flipped the flag off (see the resolver's join), and the failure must
    // then keep its full real-operation consequences below.
    const isPrefetchSync = args.prefetchIntent?.prefetch === true
    if (isPrefetchSync && args.prefetchIntent) {
      // POO-415 review follow-up: the failure is prefetch-owned. Stamp the
      // flight SETTLING synchronously, before the rethrow propagates — the
      // in-flight entry is only deleted a few microtasks later by the
      // resolver's `.finally`, and a REAL resolve issued inside that window
      // would otherwise join the doomed flight and inherit the prefetch's
      // non-session-ending semantics for its own operation. The join refuses
      // a settling flight, so such a resolve starts its OWN flight with full
      // real-operation semantics.
      args.prefetchIntent.settling = true
    }
    if (isSessionEndingAuthFailure(error)) {
      // POO-415: a PREFETCH runs in the background before the user has acted
      // on anything, so its failure must be zero-consequence — a genuine auth
      // failure is left for the next REAL operation to diagnose on this very
      // path (which still ends the session exactly as before).
      if (isPrefetchSync) throw error
      const ended = await endAdminSession(
        args.manager,
        args.deps,
        args.sessions,
        requestContext.session,
        'sync_failed',
      )
      if (!ended) throw new AdminSessionChangedError()
      throw error
    }
    // POO-415: the POO-286 cleanup below is DESTRUCTIVE — it clears the
    // config version and deletes every managed connection (and its keychain
    // credential) outside the current space. The POO-271 review r2/r3 ruling
    // already keeps silent syncs off healthy spaces for exactly this reason;
    // the landing-page warm-up is a silent trigger that fires on every cold
    // cache, so it must rethrow before that branch and leave all state alone.
    if (isPrefetchSync) throw error
    // POO-286: a temporary failure (offline, timeout, 5xx) carries no
    // information about the connection directory contents. Wiping ALL managed
    // connections on it (the previous behavior) left the desktop with zero
    // usable connections for minutes on a real device (2026-12-04 admin
    // outage): after the admin server recovered there was no automatic
    // re-sync, every new session fell back to the default provider and failed
    // with "Unknown Error" until restart or re-login. Keep the requested
    // space's own managed connections (they are still locally valid and
    // scoped), drop everything else so a space/account switch can never keep
    // foreign credentials, and clear the config version so the next sync is
    // not short-circuited by the version compare. Deterministic denials
    // (auth failures, FORBIDDEN, VALIDATION_ERROR, ...) keep the previous
    // fail-closed total wipe.
    const temporary = isTemporaryAdminFailure(error)
    const cleaned = await args.sessions.mutateIfCurrent(
      args.manager,
      requestContext.session,
      // A rejected lookup still belongs to its original scope. Hold the
      // same session → switch locks as a successful commit so an old error
      // cannot erase credentials installed by a newer ProductSpace.
      async () => withSwitchLock(async () => {
        assertScope()
        setAdminConfigVersion(undefined)
        if (temporary) {
          await deleteAdminManagedConnectionsOutsideSpace(args.manager, requestedSpaceId)
        } else {
          await deleteAdminManagedConnections(args.manager)
        }
      }, { phase: 'compute-connection-commit', productSpaceId: requestedSpaceId }),
    )
    if (!cleaned.applied) throw new AdminSessionChangedError()
    throw error
  }
}

async function upsertAdminConnection(
  manager: CredentialManager,
  connection: AdminLlmConnection,
  configVersion: string,
  accessToken: string,
): Promise<void> {
  const apiKey = readApiKey(connection, accessToken)
  const { apiKey: _apiKey, key: _key, credentials: _credentials, endpoint, ...configConnection } = connection
  const adminConnection: LlmConnection = {
    ...configConnection,
    baseUrl: endpoint ?? configConnection.baseUrl,
    createdAt: configConnection.createdAt ?? Date.now(),
    managedBy: 'admin',
    adminConfigVersion: configVersion,
  }
  const piAuthProvider = deriveAdminPiAuthProvider(adminConnection)
  if (piAuthProvider && !adminConnection.piAuthProvider) {
    adminConnection.piAuthProvider = piAuthProvider
  }

  // POO-286: platform space connections (`polo-space-*`) serve the platform's
  // own gateway catalog, whose chat models are multimodal — app sessions over
  // the same managed-billing path already run with `supportsImages: true`
  // (app-sdk-session.ts). The admin contract (AdminLlmConnection extends
  // LlmConnection) lets the admin express image capability explicitly, either
  // connection-level (`customEndpoint.supportsImages`) or per model
  // (`models[].supportsImages`); when the admin stays silent on both we
  // default the connection to image-capable so synced desktop sessions don't
  // silently drop images. An explicit `false` — connection-level or on any
  // model — is preserved verbatim, and non-`polo-space-*` admin connections
  // (e.g. a self-hosted Ollama) are untouched.
  if (
    adminConnection.slug.startsWith('polo-space-')
    && adminConnection.customEndpoint?.api === 'openai-completions'
    && adminConnection.customEndpoint.supportsImages === undefined
    && !adminConnection.models?.some(
      model => typeof model !== 'string' && typeof model.supportsImages === 'boolean',
    )
  ) {
    adminConnection.customEndpoint = { ...adminConnection.customEndpoint, supportsImages: true }
  }

  const existing = getLlmConnections().find(item => item.slug === adminConnection.slug)
  if (existing) {
    scrubCredentialFields(existing)
    const { slug: _slug, ...updates } = adminConnection
    updateLlmConnection(adminConnection.slug, updates)
  } else {
    addLlmConnection(adminConnection)
  }

  if (apiKey) {
    await manager.setLlmApiKey(adminConnection.slug, apiKey)
  }
}

function deriveAdminPiAuthProvider(connection: LlmConnection): string | undefined {
  if (
    connection.providerType !== 'pi_compat' ||
    !connection.baseUrl?.trim() ||
    !connection.customEndpoint?.api
  ) {
    return undefined
  }

  return connection.customEndpoint.api === 'anthropic-messages' ? 'anthropic' : 'openai'
}

export function readApiKey(connection: AdminLlmConnection, accessToken: string): string | null {
  const value =
    connection.apiKey ??
    connection.key ??
    connection.credentials?.apiKey ??
    connection.credentials?.key
  if (isTransitEncryptedApiKey(value)) {
    return decryptTransitApiKey(value, deriveTransitKey(accessToken))
  }
  return typeof value === 'string' && value.length > 0 ? value : null
}

function isTransitEncryptedApiKey(value: unknown): value is { alg: string; iv: string; ciphertext: string; tag: string } {
  if (!value || typeof value !== 'object') return false
  const encrypted = value as { alg?: unknown; iv?: unknown; ciphertext?: unknown; tag?: unknown }
  return encrypted.alg === 'A256GCM' &&
    typeof encrypted.iv === 'string' &&
    typeof encrypted.ciphertext === 'string' &&
    typeof encrypted.tag === 'string'
}

function scrubCredentialFields(connection: LlmConnection): void {
  const mutable = connection as LlmConnection & {
    apiKey?: unknown
    key?: unknown
    credentials?: unknown
  }
  delete mutable.apiKey
  delete mutable.key
  delete mutable.credentials
}

function getAdminManagedConnectionSlugs(): string[] {
  return getLlmConnections()
    .filter(connection => connection.managedBy === 'admin')
    .map(connection => connection.slug)
}

async function deleteAdminManagedConnections(
  manager: CredentialManager,
  additionalSlugs: Iterable<string> = [],
): Promise<void> {
  const slugs = new Set([
    ...additionalSlugs,
    ...getAdminManagedConnectionSlugs(),
  ])

  // Remove every connection from active configuration before awaiting keychain
  // cleanup. Even if credential deletion fails, model dispatch can no longer
  // resolve a previous account's Admin-managed connection.
  for (const slug of slugs) {
    deleteLlmConnection(slug)
  }

  await Promise.all(
    [...slugs].map(slug => manager.deleteLlmCredentials(slug)),
  )
}

async function deleteConnectionAndCredentials(manager: CredentialManager, slug: string): Promise<void> {
  deleteLlmConnection(slug)
  await manager.deleteLlmCredentials(slug)
}

/**
 * POO-286: temporary-failure cleanup for `syncAdminConnections`. Deletes every
 * Admin-managed connection EXCEPT the one serving `keepProductSpaceId`
 * (identified by the same `polo-space-<productSpaceId>` slug convention the
 * scope validation uses), so an offline/timeout/5xx sync failure cannot leave
 * the current space without its connection while a switch to another space
 * (or an unscoped sync) still drops everything that could carry foreign
 * credentials.
 */
async function deleteAdminManagedConnectionsOutsideSpace(
  manager: CredentialManager,
  keepProductSpaceId: string | null,
): Promise<void> {
  const keepSlug = keepProductSpaceId ? `polo-space-${keepProductSpaceId}` : null
  const slugs = getAdminManagedConnectionSlugs().filter(slug => slug !== keepSlug)

  // Remove every connection from active configuration before awaiting keychain
  // cleanup. Even if credential deletion fails, model dispatch can no longer
  // resolve another space's Admin-managed connection.
  for (const slug of slugs) {
    deleteLlmConnection(slug)
  }

  await Promise.all(
    slugs.map(slug => deleteConnectionAndCredentials(manager, slug)),
  )
}

function expiresAtFromNow(expiresInSeconds: number): number {
  return Date.now() + expiresInSeconds * 1000
}

function isSessionEndingAuthFailure(error: unknown): boolean {
  return error instanceof AdminError
    && classifyAdminAuthorizationFailure(
      error,
      { catalogScoped: false },
    ) === 'session'
}

/**
 * POO-314: the token refresh/validate boundary. There "this account may not
 * use the desktop" (FORBIDDEN, HTTP 403) is a DEFINITE decision the caller
 * cannot ride out offline — the tokens themselves are being refused — so it
 * joins the session-ending set. Business RPCs keep the narrower
 * `isSessionEndingAuthFailure`, where a business 403 no longer ends login.
 */
function isSessionEndingRefreshBoundaryFailure(error: unknown): boolean {
  return error instanceof AdminError
    && classifyAdminAuthorizationFailure(
      error,
      { catalogScoped: false, refreshBoundary: true },
    ) === 'session'
}

/**
 * Catalog-scoped error semantics for ProductSpace Catalog/launch calls: only
 * genuine account-session failures (401, UNAUTHORIZED, TOKEN_REVOKED,
 * ACCOUNT_DISABLED) end the login session. Org/space-level denials
 * (FORBIDDEN, MEMBERSHIP_*, NOT_FOUND, 403) stay in-page so the member can
 * return to their personal space.
 */
function isSessionEndingCatalogScopedError(error: unknown): boolean {
  return error instanceof AdminError
    && classifyAdminAuthorizationFailure(
      error,
      { catalogScoped: true },
    ) === 'session'
}

function isTemporaryAdminFailure(error: unknown): boolean {
  if (!(error instanceof AdminError)) return false
  // POO-314: a rate limit says nothing about the account's state — it is
  // "come back later", never "sign in again". The code may arrive registered
  // (`rate_limited`, or a future upper-case registration), or only as the
  // HTTP status; all three spellings are temporary.
  const errorCode: string = error.errorCode
  return (
    errorCode === 'TIMEOUT'
    || errorCode === 'NETWORK_ERROR'
    || errorCode === 'SERVER_ERROR'
    || errorCode === 'RATE_LIMITED'
    || errorCode === 'rate_limited'
    || (typeof error.status === 'number' && (error.status >= 500 || error.status === 429))
  )
}

/**
 * POO-314: machine codes of a `{valid:false}` validate verdict that DEFINITELY
 * end the desktop session. Case-insensitive: POL-333 ships lower-case wire
 * codes (`token_expired`), the local vocabulary is upper-case. FORBIDDEN is
 * included — "this account may not use the desktop" is definite at the
 * validate boundary, matching the refresh boundary. Any other (or missing)
 * code leaves the stored credentials in place.
 */
const DEFINITE_VALIDATE_VERDICT_CODES = new Set([
  'TOKEN_REVOKED',
  'TOKEN_EXPIRED',
  'ACCOUNT_DISABLED',
  'UNAUTHORIZED',
  'INVALID_TOKEN',
  'FORBIDDEN',
])

/**
 * POO-314 review F1: the verdict's definite code normalized to the upper-case
 * local vocabulary, or undefined when the verdict is undiagnosed. The VALIDATE
 * handler returns it as `errorCode` so the renderer can route TOKEN_EXPIRED to
 * the session-expired login copy.
 */
function definiteValidateVerdictErrorCode(verdict: { code?: string }): string | undefined {
  const code = verdict.code?.trim().toUpperCase()
  return code && DEFINITE_VALIDATE_VERDICT_CODES.has(code) ? code : undefined
}

function isDefiniteValidateVerdict(verdict: { code?: string }): boolean {
  return Boolean(definiteValidateVerdictErrorCode(verdict))
}

function isCatalogSessionEndingAuthFailure(error: unknown): boolean {
  return error instanceof AdminError
    && classifyAdminAuthorizationFailure(
      error,
      { catalogScoped: true },
    ) === 'session'
}

function isCatalogAuthorizationFailure(error: unknown): boolean {
  return error instanceof AdminError
    && classifyAdminAuthorizationFailure(
      error,
      { catalogScoped: true },
    ) === 'catalog_scope'
}

function toAdminRpcError(error: unknown): {
  errorCode: string
  message: string
  status?: number
  retryAfter?: number
  requestId?: string
  reason?: string
  recovery?: string
} {
  if (error instanceof MemberCircleAdmissionError) {
    return { errorCode: error.code, message: error.message, ...error.details }
  }
  // POO-223: a local credential-store failure keeps its stable code; the raw
  // I/O message (which may carry a path) stays on `cause` for the debug log.
  if (error instanceof CredentialStorageError) {
    return { errorCode: error.errorCode, message: getSafeAdminErrorMessage(error.errorCode) }
  }
  if (error instanceof AdminError) {
    return {
      errorCode: error.errorCode,
      message: getSafeAdminErrorMessage(error.errorCode, error.status),
      ...(typeof error.status === 'number' ? { status: error.status } : {}),
      ...(typeof error.details?.retryAfter === 'number'
        && Number.isFinite(error.details.retryAfter)
        && error.details.retryAfter > 0
        && error.details.retryAfter <= 86_400
        ? { retryAfter: error.details.retryAfter }
        : {}),
      ...(error.details?.requestId ? { requestId: error.details.requestId } : {}),
    }
  }
  if (error instanceof Error) {
    return { errorCode: 'UNKNOWN_ERROR', message: 'Admin request failed' }
  }
  return { errorCode: 'UNKNOWN_ERROR', message: 'Admin request failed' }
}

function adminInputError(errorCode: AdminErrorCode): {
  success: false
  errorCode: AdminErrorCode
  message: string
} {
  return {
    success: false,
    errorCode,
    message: getSafeAdminErrorMessage(errorCode),
  }
}

function hasValidationIssue(
  issues: ReadonlyArray<{ path: PropertyKey[] }>,
  field: string,
): boolean {
  return issues.some(issue => issue.path[0] === field)
}
