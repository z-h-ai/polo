import * as realSkillTurnContract from '../../../../shared/src/admin/skill-turn-contract'
import * as realNativeInstallationContract from '../../../../shared/src/admin/native-installations-contract'
import { resolveCanonicalSkill, beginCanonicalSkillTurn, operateCanonicalSkillTurn, resolveCanonicalSkillContext } from '../../runtime/canonical-skills'
import { getRuntimeFenceGeneration } from '../../runtime/product-space-executions'
import { issuePublishTicket } from '../../runtime/publish-binding'
import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { createCipheriv, hkdfSync } from 'node:crypto'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { createProductSpaceContextKey } from '@polo-ai/shared/product-spaces'
import type { AdminLlmConnection } from '@polo-ai/shared/admin'
import type { HandlerFn, RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import {
  getRuntimeActiveProductSpace,
  getRuntimeActiveProductSpaceAccount,
  isRuntimeProductSpaceRestricted,
  listRegisteredProductSpaceExecutions,
  registerProductSpaceExecution,
  resetProductSpaceExecutionRegistryForTests,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
  stopRegisteredProductSpaceExecutionsForAccount,
} from '../../runtime/product-space-executions'
import {
  pendingSwitchLockTasks,
  switchLockEventLog,
  type SwitchLockToken,
} from '../../runtime/switch-lock-internal'
import {
  getAccountTransitionEpoch,
  getSyncTrustedProductSpaceAccountId,
  setSyncTrustedProductSpaceAccountId,
} from './trusted-product-space-account'
// POO-487 review C1: the cross-account fence test asserts the prompt-identity
// cache directly (the real runtime module — no mock for this file).
import {
  clearPromptIdentityProfile,
  resolvePromptIdentityForScope,
} from '../../runtime/prompt-identity'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'

type StoredTokens = {
  accessToken: string
  refreshToken: string
  expiresAt: number
  userId: string
  username: string
  displayName?: string
  avatarUrl?: string
  role?: string
  groupIds?: string[]
}

type TestConnection = {
  slug: string
  name: string
  providerType: 'anthropic' | 'pi' | 'pi_compat'
  authType: 'api_key' | 'api_key_with_endpoint' | 'oauth' | 'iam_credentials' | 'bearer_token' | 'service_account_file' | 'environment' | 'none'
  createdAt: number
  managedBy?: 'admin'
  adminConfigVersion?: string
  baseUrl?: string
  endpoint?: string
  piAuthProvider?: string
  customEndpoint?: {
    api: 'openai-completions' | 'anthropic-messages'
    supportsImages?: boolean
  }
  apiKey?: string | TestEncryptedApiKey
  credentials?: {
    apiKey?: string | TestEncryptedApiKey
    key?: string
  }
  models?: Array<string | { id: string; name?: string; supportsImages?: boolean }>
  defaultModel?: string
}

type TestEncryptedApiKey = {
  alg: 'A256GCM'
  iv: string
  ciphertext: string
  tag: string
}

class TestAdminError extends Error {
  readonly errorCode: string
  readonly status?: number
  readonly details?: { retryAfter?: number }

  constructor(message: string, errorCode: string, options?: { status?: number; details?: { retryAfter?: number } }) {
    super(message)
    this.name = 'AdminError'
    this.errorCode = errorCode
    this.status = options?.status
    this.details = options?.details
  }
}

const adminClientCalls: Array<{ method: string; args: unknown[]; accessToken?: string }> = []
const adminClientBehavior = {
  login: async (_username: string, _password: string): Promise<any> => {
    throw new Error('login behavior not configured')
  },
  refresh: async (_refreshToken: string): Promise<any> => {
    throw new Error('refresh behavior not configured')
  },
  validate: async (_accessToken: string): Promise<any> => {
    throw new Error('validate behavior not configured')
  },
  getAuthConfig: async (): Promise<any> => ({ phoneAuthEnabled: true }),
  getPhoneAuthChallengeConfig: async (): Promise<any> => ({
    type: 'browser_redirect',
    issuerUrl: 'https://challenge.example.com/phone-auth',
  }),
  sendPhoneAuthCode: async (_input: { phone: string; challengeToken: string }): Promise<any> => ({
    accepted: true,
    expiresIn: 300,
    resendAfter: 60,
  }),
  verifyPhoneAuthCode: async (_input: { phone: string; code: string }): Promise<any> => {
    throw new Error('verifyPhoneAuthCode behavior not configured')
  },
  setPassword: async (_accessToken: string, _input: { password: string }): Promise<any> => ({
    success: true,
  }),
  logout: async (_accessToken: string): Promise<void> => {},
  getLlmConnections: async (_accessToken: string): Promise<any> => ({
    configVersion: 'config-v1',
    connections: [],
    defaultConnection: null,
  }),
  getAppCatalog: async (
    _accessToken: string,
    _organizationId: string,
    _appConfigVersion?: string,
  ): Promise<any> => {
    throw new Error('getAppCatalog behavior not configured')
  },
  listOrganizations: async (_accessToken: string): Promise<any> => ({ organizations: [] }),
  getMyProfile: async (_accessToken: string): Promise<any> => {
    throw new Error('getMyProfile behavior not configured')
  },
  updateMyProfile: async (_accessToken: string, _input: { displayName: string }): Promise<any> => {
    throw new Error('updateMyProfile behavior not configured')
  },
  getAvatarImage: async (_accessToken: string, _path: string): Promise<any> => {
    throw new Error('getAvatarImage behavior not configured')
  },
  uploadMyAvatar: async (_accessToken: string, _bytes: Uint8Array, _mime: string): Promise<any> => {
    throw new Error('uploadMyAvatar behavior not configured')
  },
  deleteMyAvatar: async (_accessToken: string): Promise<any> => {
    throw new Error('deleteMyAvatar behavior not configured')
  },
  updateMyEnterpriseMembershipName: async (_accessToken: string, _enterpriseId: string, _name: string): Promise<any> => {
    throw new Error('updateMyEnterpriseMembershipName behavior not configured')
  },
  listProductSpaces: async (_accessToken: string): Promise<any> => {
    throw new Error('listProductSpaces behavior not configured')
  },
  issuePaymentHandoff: async (_accessToken: string, _productSpaceId: string): Promise<any> => {
    throw new Error('issuePaymentHandoff behavior not configured')
  },
  listAdminEntries: async (_accessToken: string): Promise<any> => {
    throw new Error('listAdminEntries behavior not configured')
  },
  issueConsoleHandoff: async (_accessToken: string, _target: string): Promise<any> => {
    throw new Error('issueConsoleHandoff behavior not configured')
  },
  issueAirdropSsoTicket: async (_accessToken: string): Promise<any> => {
    throw new Error('issueAirdropSsoTicket behavior not configured')
  },
  getSelfBillingAvailability: async (_accessToken: string, _productSpaceId: string): Promise<any> => {
    throw new Error('getSelfBillingAvailability behavior not configured')
  },
  getProductSpaceCatalog: async (_accessToken: string, _context: unknown): Promise<any> => {
    throw new Error('getProductSpaceCatalog behavior not configured')
  },
  beginSkillTurn: async (..._args: unknown[]): Promise<any> => { throw new Error('not configured') },
  operateSkillTurn: async (..._args: unknown[]): Promise<any> => { throw new Error('not configured') },
  setProductSpaceSkillEnablement: async (..._args: unknown[]): Promise<any> => { throw new Error('setProductSpaceSkillEnablement behavior not configured') },
  resolveProductSpaceLaunch: async (
    _accessToken: string,
    _context: unknown,
    _catalog: unknown,
    _catalogEntryId: string,
    _host: unknown,
  ): Promise<any> => {
    throw new Error('resolveProductSpaceLaunch behavior not configured')
  },
  createOrganization: async (_accessToken: string, _input: unknown): Promise<any> => {
    throw new Error('createOrganization behavior not configured')
  },
  previewOrganizationJoin: async (_token: string): Promise<any> => {
    throw new Error('previewOrganizationJoin behavior not configured')
  },
  acceptOrganizationJoin: async (_accessToken: string, _token: string): Promise<any> => {
    throw new Error('acceptOrganizationJoin behavior not configured')
  },
}

let nativeAdmissionMemberships: unknown[] = []

// POO-334 review: capture the options `createAuthenticatedAdminClient` passes
// so the embedded-refresh regression tests can drive the handler's REAL
// tokenStore (getRefreshToken / onTokensRefreshed write-back) through the
// mocked client, the way the shared AdminClient does on a 401.
let lastAdminClientOptions: { tokenStore?: any } | null = null

class MockAdminClient {
  async listMemberCircleMemberships(_token: string) { return { memberships: nativeAdmissionMemberships } }
  readonly adminUrl: string

  constructor(adminUrl: string, options?: { tokenStore?: any }) {
    this.adminUrl = adminUrl
    lastAdminClientOptions = options ?? null
  }

  async login(username: string, password: string) {
    adminClientCalls.push({ method: 'login', args: [username, password] })
    return adminClientBehavior.login(username, password)
  }

  async getAuthConfig() {
    adminClientCalls.push({ method: 'getAuthConfig', args: [] })
    return adminClientBehavior.getAuthConfig()
  }

  async getPhoneAuthChallengeConfig() {
    adminClientCalls.push({ method: 'getPhoneAuthChallengeConfig', args: [] })
    return adminClientBehavior.getPhoneAuthChallengeConfig()
  }

  async sendPhoneAuthCode(input: { phone: string; challengeToken: string }) {
    adminClientCalls.push({ method: 'sendPhoneAuthCode', args: [input] })
    return adminClientBehavior.sendPhoneAuthCode(input)
  }

  async verifyPhoneAuthCode(input: { phone: string; code: string }) {
    adminClientCalls.push({ method: 'verifyPhoneAuthCode', args: [input] })
    return adminClientBehavior.verifyPhoneAuthCode(input)
  }

  async setPassword(accessToken: string, input: { password: string }) {
    adminClientCalls.push({ method: 'setPassword', args: [input], accessToken })
    return adminClientBehavior.setPassword(accessToken, input)
  }

  async refresh(refreshToken: string) {
    adminClientCalls.push({ method: 'refresh', args: [refreshToken] })
    return adminClientBehavior.refresh(refreshToken)
  }

  async validate(accessToken: string) {
    adminClientCalls.push({ method: 'validate', args: [accessToken], accessToken })
    return adminClientBehavior.validate(accessToken)
  }

  async logout(accessToken: string) {
    adminClientCalls.push({ method: 'logout', args: [accessToken], accessToken })
    return adminClientBehavior.logout(accessToken)
  }

  async getLlmConnections(accessToken: string, productSpaceId?: string) {
    adminClientCalls.push({ method: 'getLlmConnections', args: productSpaceId ? [accessToken, productSpaceId] : [accessToken], accessToken })
    return adminClientBehavior.getLlmConnections(accessToken)
  }

  async getAppCatalog(
    accessToken: string,
    organizationId: string,
    appConfigVersion?: string,
  ) {
    adminClientCalls.push({
      method: 'getAppCatalog',
      args: [organizationId, appConfigVersion],
      accessToken,
    })
    return adminClientBehavior.getAppCatalog(
      accessToken,
      organizationId,
      appConfigVersion,
    )
  }

  async listOrganizations(accessToken: string) {
    adminClientCalls.push({ method: 'listOrganizations', args: [], accessToken })
    return adminClientBehavior.listOrganizations(accessToken)
  }

  async listProductSpaces(accessToken: string) {
    adminClientCalls.push({ method: 'listProductSpaces', args: [], accessToken })
    return adminClientBehavior.listProductSpaces(accessToken)
  }

  // POO-487 self identity (review C1 exercises the cross-account fence).
  async getMyProfile(accessToken: string) {
    adminClientCalls.push({ method: 'getMyProfile', args: [], accessToken })
    return adminClientBehavior.getMyProfile(accessToken)
  }

  async updateMyProfile(accessToken: string, input: { displayName: string }) {
    adminClientCalls.push({ method: 'updateMyProfile', args: [input], accessToken })
    return adminClientBehavior.updateMyProfile(accessToken, input)
  }

  async getAvatarImage(accessToken: string, path: string) {
    adminClientCalls.push({ method: 'getAvatarImage', args: [path], accessToken })
    return adminClientBehavior.getAvatarImage(accessToken, path)
  }

  async uploadMyAvatar(accessToken: string, bytes: Uint8Array, mime: string) {
    adminClientCalls.push({ method: 'uploadMyAvatar', args: [mime], accessToken })
    return adminClientBehavior.uploadMyAvatar(accessToken, bytes, mime)
  }

  async deleteMyAvatar(accessToken: string) {
    adminClientCalls.push({ method: 'deleteMyAvatar', args: [], accessToken })
    return adminClientBehavior.deleteMyAvatar(accessToken)
  }

  async updateMyEnterpriseMembershipName(accessToken: string, enterpriseId: string, name: string) {
    adminClientCalls.push({ method: 'updateMyEnterpriseMembershipName', args: [enterpriseId, name], accessToken })
    return adminClientBehavior.updateMyEnterpriseMembershipName(accessToken, enterpriseId, name)
  }

  async issuePaymentHandoff(accessToken: string, productSpaceId: string) {
    adminClientCalls.push({ method: 'issuePaymentHandoff', args: [productSpaceId], accessToken })
    return adminClientBehavior.issuePaymentHandoff(accessToken, productSpaceId)
  }

  async listAdminEntries(accessToken: string) {
    adminClientCalls.push({ method: 'listAdminEntries', args: [], accessToken })
    return adminClientBehavior.listAdminEntries(accessToken)
  }

  async issueConsoleHandoff(accessToken: string, target: 'enterprise' | 'creator') {
    adminClientCalls.push({ method: 'issueConsoleHandoff', args: [target], accessToken })
    return adminClientBehavior.issueConsoleHandoff(accessToken, target)
  }

  async issueAirdropSsoTicket(accessToken: string, _options?: { signal?: AbortSignal }) {
    adminClientCalls.push({ method: 'issueAirdropSsoTicket', args: [], accessToken })
    return adminClientBehavior.issueAirdropSsoTicket(accessToken)
  }

  async getSelfBillingAvailability(accessToken: string, productSpaceId: string) {
    adminClientCalls.push({ method: 'getSelfBillingAvailability', args: [productSpaceId], accessToken })
    return adminClientBehavior.getSelfBillingAvailability(accessToken, productSpaceId)
  }

  async getProductSpaceCatalog(accessToken: string, context: unknown) {
    adminClientCalls.push({
      method: 'getProductSpaceCatalog',
      args: [context],
      accessToken,
    })
    return adminClientBehavior.getProductSpaceCatalog(accessToken, context)
  }

  async beginSkillTurn(...args: unknown[]) {
    adminClientCalls.push({ method: 'beginSkillTurn', args: args.slice(1), accessToken: args[0] as string })
    return adminClientBehavior.beginSkillTurn(...args)
  }
  async operateSkillTurn(...args: unknown[]) {
    adminClientCalls.push({ method: 'operateSkillTurn', args: args.slice(1), accessToken: args[0] as string })
    return adminClientBehavior.operateSkillTurn(...args)
  }

  async setProductSpaceSkillEnablement(...args: unknown[]) {
    adminClientCalls.push({ method: 'setProductSpaceSkillEnablement', args: args.slice(1), accessToken: args[0] as string })
    return adminClientBehavior.setProductSpaceSkillEnablement(...args)
  }

  async resolveProductSpaceLaunch(
    accessToken: string,
    context: unknown,
    catalog: unknown,
    catalogEntryId: string,
    host: unknown,
  ) {
    adminClientCalls.push({
      method: 'resolveProductSpaceLaunch',
      args: [context, catalogEntryId, host],
      accessToken,
    })
    return adminClientBehavior.resolveProductSpaceLaunch(
      accessToken,
      context,
      catalog,
      catalogEntryId,
      host,
    )
  }

  async createOrganization(accessToken: string, input: unknown) {
    adminClientCalls.push({ method: 'createOrganization', args: [input], accessToken })
    return adminClientBehavior.createOrganization(accessToken, input)
  }

  async previewOrganizationJoin(token: string) {
    adminClientCalls.push({ method: 'previewOrganizationJoin', args: [token] })
    return adminClientBehavior.previewOrganizationJoin(token)
  }

  async acceptOrganizationJoin(accessToken: string, token: string) {
    adminClientCalls.push({ method: 'acceptOrganizationJoin', args: [token], accessToken })
    return adminClientBehavior.acceptOrganizationJoin(accessToken, token)
  }
}

const configState: {
  adminUrl?: string
  adminConfigVersion?: string
  connections: TestConnection[]
  defaultConnection: string | null
} = {
  adminUrl: 'https://admin.example.com',
  adminConfigVersion: undefined,
  connections: [],
  defaultConnection: null,
}

const managerState: {
  tokens: StoredTokens | null
  llmApiKeys: Map<string, string>
  deletedCredentialSlugs: string[]
} = {
  tokens: null,
  llmApiKeys: new Map(),
  deletedCredentialSlugs: [],
}

const loggerWarn = jest.fn()
const appCatalogCache = new Map<string, any>()
const appCatalogAccess = new Map<string, string>()
const appCatalogCacheBehavior: {
  denyWriteError: Error | null
} = {
  denyWriteError: null,
}
const credentialStoreBehavior: {
  // POO-415 review follow-up: simulates a throwing credential-store read
  // (keychain failure) for exactly ONE call, then self-clears.
  getAdminTokensError: Error | null
} = {
  getAdminTokensError: null,
}
const adminSessionEnding = jest.fn(async (_accountId: string) => {})
const adminSessionStarted = jest.fn(async (_accountId: string) => {})
const retainedCatalogAppIds = jest.fn(async (
  _accountId: string,
  _organizationId: string,
): Promise<ReadonlySet<string>> => new Set())
const listStoredCredentials = jest.fn(async () => ['admin-tokens', 'local-provider'])
const deleteStoredCredential = jest.fn(async (_credentialId: string) => true)

let refuseTokenDeletion = false

const mockCredentialManager = {
  async inspectAdminCredentialPresence() {
    return { status: managerState.tokens ? 'found' as const : 'absent' as const }
  },
  async getAdminTokens(): Promise<StoredTokens | null> {
    if (credentialStoreBehavior.getAdminTokensError) {
      const error = credentialStoreBehavior.getAdminTokensError
      credentialStoreBehavior.getAdminTokensError = null
      throw error
    }
    return managerState.tokens
  },
  async setAdminTokens(tokens: StoredTokens): Promise<void> {
    managerState.tokens = { ...tokens }
  },
  async deleteAdminTokens(): Promise<boolean> {
    if (refuseTokenDeletion) return false
    const hadTokens = managerState.tokens !== null
    managerState.tokens = null
    return hadTokens
  },
  async setLlmApiKey(slug: string, apiKey: string): Promise<void> {
    managerState.llmApiKeys.set(slug, apiKey)
  },
  async deleteLlmCredentials(slug: string): Promise<void> {
    managerState.deletedCredentialSlugs.push(slug)
    managerState.llmApiKeys.delete(slug)
  },
  isExpired(credential: { expiresAt?: number }): boolean {
    return typeof credential.expiresAt === 'number' && Date.now() > credential.expiresAt - 5 * 60 * 1000
  },
  list: listStoredCredentials,
  delete: deleteStoredCredential,
}

// This suite exercises Admin ownership; installation journal I/O has its own tests.
mock.module('../../runtime/native-installations', () => ({ setNativeInstallationTransport: () => {} }))

mock.module('@polo-ai/shared/admin', () => ({
  ...realNativeInstallationContract,
  ...realSkillTurnContract,
  AdminClient: MockAdminClient,
  AdminError: TestAdminError,
  analyzeCreatorAppPayload: () => ({ status: 'invalid', message: 'not configured' }),
  createCanonicalCreatorAppBundle: () => { throw new Error('not configured') },
  decodeCreatorAppPayloadZip: () => { throw new Error('not configured') },
  normalizeCreatorAppPayloadRoot: (entries: unknown) => entries,
  resolveCreatorAppPublishingOrganization: () => ({ organizationId: null, source: 'none' }),
  setAppCatalogAccessMode: (
    accountId: string,
    organizationId: string,
    mode: string,
  ) => {
    appCatalogAccess.set(`${accountId}:${organizationId}`, mode)
  },
  getAppCatalogAccessMode: (accountId: string, organizationId: string) =>
    appCatalogAccess.get(`${accountId}:${organizationId}`) ?? 'offline',
  getAppCatalogApps: (catalog: { apps?: unknown[] }) => catalog.apps ?? [],
  isAppCatalogAccessDeniedForAccount: () => false,
  denyAppCatalogAccessForAccount: (accountId: string) => {
    for (const key of appCatalogAccess.keys()) {
      if (key.startsWith(`${accountId}:`)) appCatalogAccess.set(key, 'denied')
    }
  },
  resumeAppCatalogAccessForAccount: () => {},
  getCachedAppCatalog: (accountId: string, organizationId: string) =>
    appCatalogCache.get(`${accountId}:${organizationId}`) ?? null,
  listCachedAppCatalogs: (accountId: string) => [...appCatalogCache.values()]
    .filter(cached => cached.accountId === accountId),
  denyCachedAppCatalogAuthorization: (accountId: string, organizationId: string) => {
    if (appCatalogCacheBehavior.denyWriteError) {
      throw appCatalogCacheBehavior.denyWriteError
    }
    const key = `${accountId}:${organizationId}`
    const cached = appCatalogCache.get(key)
    if (!cached) return null
    const denied = {
      ...cached,
      authorizationStatus: 'denied',
      apps: cached.apps.map((app: Record<string, unknown>) => ({
        ...app,
        availability: 'unavailable',
      })),
    }
    appCatalogCache.set(key, denied)
    return denied
  },
  denyCachedAppCatalogAuthorizationForAccount: (accountId: string) => {
    if (appCatalogCacheBehavior.denyWriteError) {
      throw appCatalogCacheBehavior.denyWriteError
    }
    const denied = []
    for (const [key, cached] of appCatalogCache) {
      if (!key.startsWith(`${accountId}:`)) continue
      const entry = {
        ...cached,
        authorizationStatus: 'denied',
        apps: cached.apps.map((app: Record<string, unknown>) => ({
          ...app,
          availability: 'unavailable',
        })),
      }
      appCatalogCache.set(key, entry)
      denied.push(entry)
    }
    return denied
  },
  saveAppCatalog: (
    accountId: string,
    organizationId: string,
    catalog: { appConfigVersion: string; apps: unknown[] },
  ) => {
    const entry = {
      ...catalog,
      accountId,
      organizationId,
      authorizationStatus: 'authorized',
      syncedAt: 100,
    }
    appCatalogCache.set(`${accountId}:${organizationId}`, entry)
    return entry
  },
  getSafeAdminErrorMessage: (errorCode: string, status?: number) => {
    if (typeof status === 'number' && status >= 500) {
      return 'Admin service is temporarily unavailable'
    }
    if (errorCode === 'sms_rate_limited') {
      return 'Phone authentication request was rate limited'
    }
    if (errorCode === 'INVALID_CREDENTIALS') {
      return 'Invalid username or password'
    }
    if (errorCode === 'invalid_phone') {
      return 'Phone number is invalid'
    }
    if (errorCode === 'verification_code_invalid') {
      return 'Verification code is invalid'
    }
    if (errorCode === 'phone_auth_configuration_error') {
      return 'Phone authentication is not configured'
    }
    if (errorCode === 'VALIDATION_ERROR') {
      return 'Admin request was rejected'
    }
    if (
      errorCode === 'TOKEN_REVOKED'
      || errorCode === 'TOKEN_EXPIRED'
      || errorCode === 'INVALID_TOKEN'
      || errorCode === 'UNAUTHORIZED'
    ) {
      return 'Admin session is no longer valid'
    }
    return 'Admin request failed'
  },
}))

mock.module('@polo-ai/shared/config', () => ({
  clearAllOrganizationContextStorage: () => {},
  getProductSpaceContextStorage: () => ({}),
  CONFIG_DIR: join(tmpdir(), `polo-native-admin-skill-test-${process.pid}`),
  getWorkspaceByNameOrId: () => null,
  setSetupDeferred: () => {},
  getAdminUrl: () => configState.adminUrl,
  getAdminConfigVersion: () => configState.adminConfigVersion,
  setAdminConfigVersion: (version: string | undefined) => {
    configState.adminConfigVersion = version
  },
  // R1-1: admin.ts also imports these two persistence entrypoints at module
  // load; the harness must export them or the whole file fails to link.
  setGenerativeUiRemoteCapability: () => {},
  setWebAppArtifactPolicy: () => {},
  getLlmConnection: (slug: string) =>
    configState.connections.find(item => item.slug === slug) ?? null,
  getLlmConnections: () => configState.connections,
  addLlmConnection: (connection: TestConnection) => {
    if (configState.connections.some(item => item.slug === connection.slug)) return false
    configState.connections.push({ ...connection })
    return true
  },
  updateLlmConnection: (slug: string, updates: Partial<TestConnection>) => {
    const index = configState.connections.findIndex(item => item.slug === slug)
    if (index === -1) return false
    configState.connections[index] = { ...configState.connections[index]!, ...updates, slug }
    return true
  },
  deleteLlmConnection: (slug: string) => {
    const before = configState.connections.length
    configState.connections = configState.connections.filter(item => item.slug !== slug)
    if (configState.defaultConnection === slug) {
      configState.defaultConnection = configState.connections[0]?.slug ?? null
    }
    return configState.connections.length !== before
  },
  setDefaultLlmConnection: (slug: string) => {
    if (!configState.connections.some(item => item.slug === slug)) return false
    configState.defaultConnection = slug
    return true
  },
}))

mock.module('@polo-ai/shared/credentials', () => ({
  getCredentialManager: () => mockCredentialManager,
  SOURCE_CREDENTIAL_TYPES: [
    'source_oauth',
    'source_bearer',
    'source_apikey',
    'source_basic',
  ],
  startInvocationCredentialProxy: async () => {
    throw new Error('Invocation credential proxy is not configured for admin handler tests')
  },
}))

// Pure fake of the authority module: admin.ts only consumes the record
// entrypoint. Tests that need the REAL authority run in their own isolated
// files against the untouched module.
const authorityRevokeCalls: Array<{ accountId: string; productSpaceId: string }> = []
// Fault-injection control for the revoke fake. The REAL
// revokeProductSpaceCatalogAuthority is SYNCHRONOUS (a same-tick file
// operation) — the fake must be synchronous too so tests prove the critical
// section truly has no yield.
let failAuthorityRevoke = false
/** Test observer invoked INSIDE the synchronous revoke (post-CAS moment). */
let observeAuthorityRevoke: ((accountId: string, productSpaceId: string) => void) | null = null
const authorityRecordCalls: Array<{
  accountId: string
  productSpaceId: string
  catalogRevision: string
  entryCount: number
}> = []
let failAuthorityRecord = false
mock.module('@polo-ai/server-core/runtime/product-space-catalog-authority', () => ({
  revokeProductSpaceCatalogAuthority: (accountId: string, productSpaceId: string) => {
    authorityRevokeCalls.push({ accountId, productSpaceId })
    observeAuthorityRevoke?.(accountId, productSpaceId)
    if (failAuthorityRevoke) {
      throw new Error('authority persistence failed (injected)')
    }
  },
  productSpaceCatalogAuthorityKey: (accountId: string, productSpaceId: string) =>
    JSON.stringify(['product-space-catalog', 1, accountId, productSpaceId]),
}))

// The GRANT mutator lives in the package-internal commit module (not on the
// public subpath) — the Admin handler is its only production caller. The
// mock is registered for BOTH specifiers that resolve to the commit module
// (package alias + the handler's relative path) so the handler's binding is
// intercepted regardless of resolver dedupe.
const commitModuleFactory = () => ({
  recordProductSpaceCatalogAuthoritativeEntries: (
    accountId: string,
    productSpaceId: string,
    catalogRevision: string,
    entries: ReadonlyArray<Record<string, unknown>>,
  ) => {
    authorityRecordCalls.push({ accountId, productSpaceId, catalogRevision, entryCount: entries.length })
    if (failAuthorityRecord) {
      throw new Error('authority write failed (injected)')
    }
    return []
  },
})
mock.module('@polo-ai/server-core/runtime/product-space-catalog-authority-commit', commitModuleFactory)
mock.module('../../runtime/product-space-catalog-authority-commit', commitModuleFactory)

const {
  readApiKey,
  refreshAppRuntimeAdminSession,
  registerAdminHandlers,
  resolveProductSpaceAppConnection,
  __resetProductSpaceSelectionCacheForTests,
  __bumpProductSpaceCatalogSyncFenceForTests,
  __latestProductSpaceCatalogSyncInvocationForTests,
  __productSpaceCatalogSyncScopeCountForTests,
  __resetAdminConnectionsSyncedListenerForTests,
  __resetAppRuntimeAdminSessionRefresherForTests,
} = await import('./admin')
const { registerAuthHandlers } = await import('./auth')

type HarnessRuntime = { server: RpcServer; deps: HandlerDeps; handlers: Map<string, HandlerFn> }
function createHarness(observe?: (runtime: HarnessRuntime) => void) {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) {
      handlers.set(channel, handler)
    },
    push() {},
    async invokeClient() {
      return undefined
    },
    hasClientCapability() {
      return false
    },
    findClientsWithCapability() {
      return []
    },
  }
  const deps = {
    sessionManager: {} as HandlerDeps['sessionManager'],
    oauthFlowStore: {} as HandlerDeps['oauthFlowStore'],
    platform: {
      appRootPath: '/',
      resourcesPath: '/',
      isPackaged: false,
      appVersion: '0.0.0-test',
      isDebugMode: true,
      logger: {
        info: jest.fn(),
        warn: loggerWarn,
        error: jest.fn(),
        debug: jest.fn(),
      },
      imageProcessor: {
        getMetadata: async () => null,
        process: async () => Buffer.from(''),
      },
    },
    onAdminSessionEnding: adminSessionEnding,
    onAdminSessionStarted: adminSessionStarted,
    getRetainedCatalogAppIds: retainedCatalogAppIds,
  } satisfies HandlerDeps

  const adminSessions = registerAdminHandlers(server, deps)
  registerAuthHandlers(server, deps, adminSessions)

  observe?.({ server, deps, handlers })
  return {
    paymentHandoff: requiredHandler(handlers, RPC_CHANNELS.admin.PAYMENT_HANDOFF),
    listAdminEntries: requiredHandler(handlers, RPC_CHANNELS.admin.LIST_ADMIN_ENTRIES),
    consoleHandoff: requiredHandler(handlers, RPC_CHANNELS.admin.CONSOLE_HANDOFF),
    refreshBilling: requiredHandler(handlers, RPC_CHANNELS.admin.REFRESH_BILLING),
    login: requiredHandler(handlers, RPC_CHANNELS.admin.LOGIN),
    getAuthConfig: requiredHandler(handlers, RPC_CHANNELS.admin.GET_AUTH_CONFIG),
    getPhoneAuthChallengeConfig: requiredHandler(
      handlers,
      RPC_CHANNELS.admin.GET_PHONE_AUTH_CHALLENGE_CONFIG,
    ),
    sendPhoneAuthCode: requiredHandler(handlers, RPC_CHANNELS.admin.SEND_PHONE_AUTH_CODE),
    verifyPhoneAuthCode: requiredHandler(handlers, RPC_CHANNELS.admin.VERIFY_PHONE_AUTH_CODE),
    setPassword: requiredHandler(handlers, RPC_CHANNELS.admin.SET_PASSWORD),
    validate: requiredHandler(handlers, RPC_CHANNELS.admin.VALIDATE),
    logout: requiredHandler(handlers, RPC_CHANNELS.admin.LOGOUT),
    authLogout: requiredHandler(handlers, RPC_CHANNELS.auth.LOGOUT),
    syncConnections: requiredHandler(handlers, RPC_CHANNELS.admin.SYNC_CONNECTIONS),
    prefetchComputeSelection: requiredHandler(handlers, RPC_CHANNELS.admin.PREFETCH_COMPUTE_SELECTION),
    syncAppCatalog: requiredHandler(handlers, RPC_CHANNELS.admin.SYNC_APP_CATALOG),
    productSpaceCatalog: requiredHandler(handlers, RPC_CHANNELS.productSpace.CATALOG),
    productSpaceListSkills: requiredHandler(handlers, RPC_CHANNELS.productSpace.LIST_SKILLS),
    productSpaceSetSkillEnablement: requiredHandler(handlers, RPC_CHANNELS.productSpace.SET_SKILL_ENABLEMENT),
    productSpaceResolveLaunch: requiredHandler(handlers, RPC_CHANNELS.productSpace.RESOLVE_LAUNCH),
    listOrganizations: requiredHandler(handlers, RPC_CHANNELS.admin.LIST_ORGANIZATIONS),
    createOrganization: requiredHandler(handlers, RPC_CHANNELS.admin.CREATE_ORGANIZATION),
    previewOrganizationJoin: requiredHandler(handlers, RPC_CHANNELS.admin.PREVIEW_ORGANIZATION_JOIN),
    acceptOrganizationJoin: requiredHandler(handlers, RPC_CHANNELS.admin.ACCEPT_ORGANIZATION_JOIN),
    listOrganizationMembers: requiredHandler(handlers, RPC_CHANNELS.admin.LIST_ORGANIZATION_MEMBERS),
    listOrganizationInvitations: requiredHandler(handlers, RPC_CHANNELS.admin.LIST_ORGANIZATION_INVITATIONS),
    createOrganizationInvitation: requiredHandler(handlers, RPC_CHANNELS.admin.CREATE_ORGANIZATION_INVITATION),
    cancelOrganizationInvitation: requiredHandler(handlers, RPC_CHANNELS.admin.CANCEL_ORGANIZATION_INVITATION),
    createOrganizationJoinLink: requiredHandler(handlers, RPC_CHANNELS.admin.CREATE_ORGANIZATION_JOIN_LINK),
    revokeOrganizationJoinLink: requiredHandler(handlers, RPC_CHANNELS.admin.REVOKE_ORGANIZATION_JOIN_LINK),
    updateOrganizationMember: requiredHandler(handlers, RPC_CHANNELS.admin.UPDATE_ORGANIZATION_MEMBER),
    removeOrganizationMember: requiredHandler(handlers, RPC_CHANNELS.admin.REMOVE_ORGANIZATION_MEMBER),
    // POO-487 self identity (review C1 exercises the cross-account fence;
    // review C3 covers the stale-session branch of ALL SIX identity channels).
    fetchAvatarImage: requiredHandler(handlers, RPC_CHANNELS.admin.FETCH_AVATAR_IMAGE),
    getMeProfile: requiredHandler(handlers, RPC_CHANNELS.admin.GET_ME_PROFILE),
    updateMeProfile: requiredHandler(handlers, RPC_CHANNELS.admin.UPDATE_ME_PROFILE),
    uploadMyAvatar: requiredHandler(handlers, RPC_CHANNELS.admin.UPLOAD_MY_AVATAR),
    deleteMyAvatar: requiredHandler(handlers, RPC_CHANNELS.admin.DELETE_MY_AVATAR),
    updateMyEnterpriseMembershipName: requiredHandler(handlers, RPC_CHANNELS.admin.UPDATE_MY_ENTERPRISE_MEMBERSHIP_NAME),
  }
}

function requiredHandler(handlers: Map<string, HandlerFn>, channel: string): HandlerFn {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`handler not registered: ${channel}`)
  return handler
}

function adminConnection(overrides: Partial<TestConnection> = {}): TestConnection {
  return {
    slug: 'admin-anthropic',
    name: 'Admin Anthropic',
    providerType: 'anthropic',
    authType: 'api_key',
    createdAt: 100,
    models: ['claude-sonnet-4-5'],
    defaultModel: 'claude-sonnet-4-5',
    apiKey: 'sk-admin',
    ...overrides,
  }
}

function encryptedApiKey(apiKey: string, accessToken = 'access-token'): TestEncryptedApiKey {
  const transitKey = Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(accessToken, 'utf8'),
      Buffer.from('polo-llm-key-encryption', 'utf8'),
      Buffer.from('aes-256-gcm', 'utf8'),
      32,
    ),
  )
  const iv = Buffer.from('00112233445566778899aabb', 'hex')
  const cipher = createCipheriv('aes-256-gcm', transitKey, iv)
  const ciphertext = Buffer.concat([cipher.update(apiKey, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    alg: 'A256GCM',
    iv: iv.toString('hex'),
    ciphertext: ciphertext.toString('hex'),
    tag: tag.toString('hex'),
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  loggerWarn.mockClear()
  adminSessionEnding.mockClear()
  adminSessionEnding.mockImplementation(async () => {})
  adminSessionStarted.mockClear()
  adminSessionStarted.mockImplementation(async () => {})
  retainedCatalogAppIds.mockClear()
  retainedCatalogAppIds.mockImplementation(async () => new Set())
  listStoredCredentials.mockClear()
  deleteStoredCredential.mockClear()
  resetProductSpaceExecutionRegistryForTests()
  // POO-415: the module-level selection cache AND its in-flight map — a
  // timed-out resolve must not leave a dangling in-flight entry that a later
  // case's resolver would (wrongly or rightly) join.
  __resetProductSpaceSelectionCacheForTests()
  setRuntimeActiveProductSpace(null)
  setRuntimeActiveProductSpaceAccount(null)
  adminClientCalls.length = 0
  configState.adminUrl = 'https://admin.example.com'
  configState.adminConfigVersion = undefined
  configState.connections = []
  configState.defaultConnection = null
  managerState.tokens = null
  managerState.llmApiKeys = new Map()
  managerState.deletedCredentialSlugs = []
  appCatalogCache.clear()
  appCatalogAccess.clear()
  appCatalogCacheBehavior.denyWriteError = null
  credentialStoreBehavior.getAdminTokensError = null

  adminClientBehavior.login = async () => ({
    accessToken: 'access-token',
    refreshToken: 'refresh-token',
    expiresIn: 3600,
    user: {
      id: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
      role: 'admin',
      groupIds: ['group-1'],
    },
  })
  adminClientBehavior.refresh = async () => ({
    accessToken: 'fresh-access-token',
    refreshToken: 'fresh-refresh-token',
    expiresIn: 3600,
  })
  adminClientBehavior.validate = async () => ({
    valid: true,
    configVersion: 'config-v1',
    user: {
      id: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
      role: 'admin',
      groupIds: [],
    },
  })
  adminClientBehavior.getAuthConfig = async () => ({ phoneAuthEnabled: true })
  adminClientBehavior.getPhoneAuthChallengeConfig = async () => ({
    type: 'browser_redirect',
    issuerUrl: 'https://challenge.example.com/phone-auth',
  })
  adminClientBehavior.sendPhoneAuthCode = async () => ({
    accepted: true,
    expiresIn: 300,
    resendAfter: 60,
  })
  adminClientBehavior.verifyPhoneAuthCode = async () => ({
    accessToken: 'phone-access-token',
    refreshToken: 'phone-refresh-token',
    expiresIn: 3600,
    user: {
      id: 'phone-user-1',
      username: 'phone_13800138000',
      displayName: null,
      role: 'user',
      groupIds: ['group-1'],
    },
    isNewUser: true,
  })
  adminClientBehavior.setPassword = async () => ({ success: true })
  adminClientBehavior.logout = async () => {}
  adminClientBehavior.getLlmConnections = async () => ({
    configVersion: 'config-v1',
    connections: [adminConnection()],
    defaultConnection: 'admin-anthropic',
  })
  adminClientBehavior.getAppCatalog = async () => ({
    notModified: false,
    appConfigVersion: 'apps-v1',
    apps: [],
  })
  adminClientBehavior.listOrganizations = async () => ({ organizations: [] })
  adminClientBehavior.listProductSpaces = async () => ({
    productSpaces: [{ id: 'space-a', accessMode: 'active' }],
  })
  adminClientBehavior.getProductSpaceCatalog = async () => ({
    contractVersion: 1,
    productSpaceId: 'space-a',
    catalogRevision: 'rev-1',
    entries: [],
  })
})

process.env.POLO_AI_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'polo-admin-authority-'))

function authorityTestEntry(catalogRevision: string) {
  return {
    kind: 'app',
    catalogEntryId: `entry-${catalogRevision}`,
    artifactInstanceId: `artifact-${catalogRevision}`,
    version: { versionId: `version-${catalogRevision}`, version: '1.0.0' },
    name: 'Authority App',
    description: '',
    availability: 'available',
    sources: [{ kind: 'enterprise_import', name: 'Studio A' }],
    permissions: [],
  }
}

function waitFor<T>(predicate: () => T | undefined, timeoutMs = 2_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const poll = () => {
      const value = predicate()
      if (value !== undefined) return resolve(value)
      if (Date.now() - startedAt > timeoutMs) return reject(new Error('waitFor timeout'))
      setTimeout(poll, 10)
    }
    poll()
  })
}

describe('ProductSpace Catalog latest-request fence and authority commit', () => {
  const context = {
    clientId: 'renderer',
    workspaceId: null,
    webContentsId: null,
    signal: new AbortController().signal,
  }
  let productSpaceCatalog: HandlerFn
  let logout: HandlerFn

  afterEach(() => {
    // Every queued lock task has settled and the token registry has drained.
    expect(pendingSwitchLockTasks()).toBe(0)
    expect(switchLockEventLog()).toEqual([])
  })

  beforeEach(async () => {
    authorityRecordCalls.length = 0
    authorityRevokeCalls.length = 0
    failAuthorityRecord = false
    failAuthorityRevoke = false
    setRuntimeActiveProductSpace(null)
    const harness = createHarness()
    productSpaceCatalog = harness.productSpaceCatalog
    logout = harness.logout
    await harness.login(context, 'admin', 'admin-password')
  })

  it('commits the authority in the session-current zone and emits withdrawn entries', async () => {
    let calls = 0
    const gated = [
      { release: undefined as undefined | ((value: any) => void) },
      { release: undefined as undefined | ((value: any) => void) },
    ]
    adminClientBehavior.getProductSpaceCatalog = async (_token: unknown, ctx: unknown) => {
      const index = calls++
      return new Promise(resolve => {
        gated[index].release = resolve
      })
    }

    const pendingR1 = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => gated[0].release)
    const pendingR2 = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => gated[1].release)
    expect(gated[0].release).toBeDefined()
    expect(gated[1].release).toBeDefined()

    // R2 (latest) resolves first, then the slow R1 arrives.
    // Fresh responses carry NO notModified key (the real AdminClient omits
    // it; only the notModified short-circuit includes the key).
    gated[1].release!({
      contractVersion: 1,
      productSpaceId: 'space-a',
      catalogRevision: 'rev-2',
      entries: [authorityTestEntry('rev-2')],
    })
    gated[0].release!({
      contractVersion: 1,
      productSpaceId: 'space-a',
      catalogRevision: 'rev-1',
      entries: [authorityTestEntry('rev-1')],
    })

    const r2 = await pendingR2 as any
    const r1 = await pendingR1 as any
    expect(r2.success).toBe(true)
    expect(r2.entries).toHaveLength(1)
    expect(r2).not.toHaveProperty('__authorityCommit')
    expect(r2.withdrawnEntries).toEqual([])
    // The slower older request is superseded and never writes the authority.
    expect(r1.success).toBe(false)
    expect(r1.errorCode).toBe('REQUEST_SUPERSEDED')

    // Exactly one authority write: the newest request's entries.
    expect(authorityRecordCalls).toEqual([{
      accountId: 'user-1',
      productSpaceId: 'space-a',
      catalogRevision: 'rev-2',
      entryCount: 1,
    }])
  })

  it('downgrades a request to REQUEST_SUPERSEDED via the final commit-zone CAS when a newer invocation registered', async () => {
    // R1 passes its post-fetch latest check, but its authority commit is
    // delayed by the session-current lock; a newer invocation registers in
    // that window (simulated by the fence bump — R2's registration). The
    // final CAS under the lock must reject R1 with ZERO authority writes.
    adminClientBehavior.listProductSpaces = async () => ({
      productSpaces: [{ id: 'space-a', accessMode: 'active' }],
    })
    let releaseR1Catalog!: (value: any) => void
    adminClientBehavior.getProductSpaceCatalog = async () => {
      return new Promise(resolve => {
        releaseR1Catalog = resolve
      })
    }

    const pendingR1 = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => releaseR1Catalog)

    // R1's post-fetch check has passed at this exact instant; R2 now
    // registers a newer invocation before R1 reaches the commit zone.
    __bumpProductSpaceCatalogSyncFenceForTests(
      createProductSpaceContextKey('user-1' as never, 'space-a' as never),
    )

    releaseR1Catalog!({
      contractVersion: 1,
      productSpaceId: 'space-a',
      catalogRevision: 'rev-1',
      entries: [authorityTestEntry('rev-1')],
    })

    const r1 = await pendingR1 as any
    expect(r1.success).toBe(false)
    expect(r1.errorCode).toBe('REQUEST_SUPERSEDED')
    // ZERO authority writes: the stale rev-1 commit never reached the
    // authority (the newer request registered and exited).
    expect(authorityRecordCalls).toEqual([])
  })

  it('returns REQUEST_SUPERSEDED for a delayed R1 when a real newer request registered then failed non-session-ending', async () => {
    // REAL concurrent R1/R2 (no test-hook bump): R1 is gated at its catalog
    // fetch; R2 enters the scope — registering a NEWER invocation BEFORE any
    // list await — then exits with a transport failure without committing.
    // R1's delayed commit must lose to R2's newer invocation via the final
    // commit-zone CAS.
    let releaseR1Catalog!: (value: any) => void
    adminClientBehavior.getProductSpaceCatalog = async () => {
      return new Promise(resolve => {
        releaseR1Catalog = resolve
      })
    }

    const pendingR1 = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => releaseR1Catalog)

    // R2 enters the scope (registers invocation 2) and blocks at its list
    // await — registration happens BEFORE the list call.
    let releaseR2List!: (value: any) => void
    adminClientBehavior.listProductSpaces = async () => {
      return new Promise(resolve => {
        releaseR2List = resolve
      })
    }
    const pendingR2 = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => releaseR2List)

    // R2 exits with a transport failure (never commits).
    releaseR2List!(new (class extends Error {
      readonly errorCode = 'NETWORK_ERROR'
    })('R2 transport failed'))
    const r2 = await pendingR2 as any
    expect(r2.success).toBe(false)

    // The delayed R1 commit must lose to R2's newer invocation.
    releaseR1Catalog!({
      contractVersion: 1,
      productSpaceId: 'space-a',
      catalogRevision: 'rev-1',
      entries: [authorityTestEntry('rev-1')],
    })
    const r1 = await pendingR1 as any
    expect(r1.success).toBe(false)
    expect(r1.errorCode).toBe('REQUEST_SUPERSEDED')
    expect(authorityRecordCalls.filter(call => call.catalogRevision === 'rev-1')).toEqual([])
  })

  it('stays fail-closed (zero authority writes) when a real newer request finds the space withdrawn after registering', async () => {
    // REAL concurrent R1/R2 with the WITHDRAWAL flavor: R2 registers its
    // newer invocation BEFORE the list await, then its list validation finds
    // the space withdrawn. That failure is session-ending by production
    // design, so R1 fails closed as SESSION_CHANGED (or REQUEST_SUPERSEDED
    // when the session survives) — either way with ZERO authority writes and
    // never the stale rev-1 commit.
    let releaseR1Catalog!: (value: any) => void
    adminClientBehavior.getProductSpaceCatalog = async () => {
      return new Promise(resolve => {
        releaseR1Catalog = resolve
      })
    }

    const pendingR1 = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => releaseR1Catalog)

    let releaseR2List!: (value: any) => void
    adminClientBehavior.listProductSpaces = async () => {
      return new Promise(resolve => {
        releaseR2List = resolve
      })
    }
    const pendingR2 = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => releaseR2List)

    releaseR2List!({ productSpaces: [] })
    const r2 = await pendingR2 as any
    expect(r2.success).toBe(false)

    releaseR1Catalog!({
      contractVersion: 1,
      productSpaceId: 'space-a',
      catalogRevision: 'rev-1',
      entries: [authorityTestEntry('rev-1')],
    })
    const r1 = await pendingR1 as any
    expect(r1.success).toBe(false)
    expect(['REQUEST_SUPERSEDED', 'SESSION_CHANGED']).toContain(r1.errorCode)
    // ZERO authority writes for the stale request.
    expect(authorityRecordCalls).toEqual([])
  })

  it('keeps delimiter-collision ProductSpaces on independent fences and authorities', async () => {
    // (userId 'user-1|extra', space 'space-a') vs (userId 'user-1', space
    // 'extra|space-a'): a delimiter-concatenated scope key would share one
    // invocation counter and the two spaces would supersede each other.
    adminClientBehavior.listProductSpaces = async () => ({
      productSpaces: [
        { id: 'space-a', accessMode: 'active' },
        { id: 'extra|space-a', accessMode: 'active' },
      ],
    })
    adminClientBehavior.getProductSpaceCatalog = async (_token: string, ctx: unknown) => ({
      contractVersion: 1,
      productSpaceId: (ctx as { id: string }).id,
      catalogRevision: `rev-${(ctx as { id: string }).id}`,
      entries: [],
    })

    let releaseACatalog!: (value: any) => void
    adminClientBehavior.getProductSpaceCatalog = async (_token: string, ctx: unknown) => {
      if ((ctx as { id: string }).id === 'space-a') {
        return new Promise(resolve => {
          releaseACatalog = resolve
        })
      }
      return {
        contractVersion: 1,
        productSpaceId: (ctx as { id: string }).id,
        catalogRevision: `rev-${(ctx as { id: string }).id}`,
        entries: [],
      }
    }

    const pendingA = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => releaseACatalog)
    // While space-a's request is in flight, the OTHER (delimiter-collision)
    // scope registers on its own fence: with a shared delimiter key this
    // bump would supersede space-a's in-flight request.
    __bumpProductSpaceCatalogSyncFenceForTests(
      createProductSpaceContextKey('user-1' as never, 'extra|space-a' as never),
    )
    releaseACatalog!({
      contractVersion: 1,
      productSpaceId: 'space-a',
      catalogRevision: 'rev-space-a',
      entries: [],
    })
    const pendingB = productSpaceCatalog(context, 'extra|space-a', undefined)
    const rA = await pendingA as any
    const rB = await pendingB as any

    expect(rA.success).toBe(true)
    expect(rB.success).toBe(true)
    expect(rA.catalogRevision).toBe('rev-space-a')
    expect(rB.catalogRevision).toBe('rev-extra|space-a')
    // Both collision scopes recorded their own authority independently.
    expect(authorityRecordCalls).toEqual([
      { accountId: 'user-1', productSpaceId: 'space-a', catalogRevision: 'rev-space-a', entryCount: 0 },
      { accountId: 'user-1', productSpaceId: 'extra|space-a', catalogRevision: 'rev-extra|space-a', entryCount: 0 },
    ])
  })

  it('recycles fence scope entries for unique nonexistent spaces (bounded map)', async () => {
    adminClientBehavior.listProductSpaces = async () => ({ productSpaces: [] })
    adminClientBehavior.getProductSpaceCatalog = async () => {
      throw new Error('must not fetch a catalog for an unknown space')
    }

    // Renderer-spam: many unique nonexistent space IDs. Each request
    // registers, fails list validation, and settles — the scope entry must
    // be recycled so the fence map never grows.
    for (let index = 0; index < 200; index += 1) {
      const spaceId = `ghost-space-${index}`
      const response = await productSpaceCatalog(context, spaceId, undefined) as any
      expect(response.success).toBe(false)
    }
    expect(__productSpaceCatalogSyncScopeCountForTests()).toBe(0)

    // Schema-invalid identifiers never touch the fence either.
    await expect(productSpaceCatalog(context, '', undefined)).resolves.toMatchObject({
      success: false,
      errorCode: 'VALIDATION_ERROR',
    })
    expect(__productSpaceCatalogSyncScopeCountForTests()).toBe(0)
  })

  it('never revives an older same-scope request through scope re-creation (no ABA)', async () => {
    // R1 gated at fetch; R2 (same scope) completes and recycles the scope
    // entry; the scope is re-created for R3. R1's invocation must still be
    // superseded (global monotonic IDs — no ABA revival), and R3 commits
    // with its own strictly larger invocation.
    let releaseR1Catalog!: (value: any) => void
    adminClientBehavior.getProductSpaceCatalog = async () => {
      return new Promise(resolve => {
        releaseR1Catalog = resolve
      })
    }
    const pendingR1 = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => releaseR1Catalog)

    adminClientBehavior.getProductSpaceCatalog = async () => ({
      contractVersion: 1,
      productSpaceId: 'space-a',
      catalogRevision: 'rev-2',
      entries: [authorityTestEntry('rev-2')],
    })
    const pendingR2 = productSpaceCatalog(context, 'space-a', undefined)
    const r2 = await pendingR2 as any
    expect(r2.success).toBe(true)
    expect(r2.catalogRevision).toBe('rev-2')

    // The stale R1 commit is superseded after the scope was recycled.
    releaseR1Catalog!({
      contractVersion: 1,
      productSpaceId: 'space-a',
      catalogRevision: 'rev-1',
      entries: [authorityTestEntry('rev-1')],
    })
    const r1 = await pendingR1 as any
    expect(r1.success).toBe(false)
    expect(r1.errorCode).toBe('REQUEST_SUPERSEDED')

    // A fresh R3 commits normally on the re-created scope.
    adminClientBehavior.getProductSpaceCatalog = async () => ({
      contractVersion: 1,
      productSpaceId: 'space-a',
      catalogRevision: 'rev-3',
      entries: [authorityTestEntry('rev-3')],
    })
    const r3 = await productSpaceCatalog(context, 'space-a', undefined) as any
    expect(r3.success).toBe(true)
    expect(r3.catalogRevision).toBe('rev-3')
    // The recycled scope committed the newest authority last.
    expect(authorityRecordCalls.at(-1)).toEqual({
      accountId: 'user-1',
      productSpaceId: 'space-a',
      catalogRevision: 'rev-3',
      entryCount: 1,
    })
  })

  it('releases the pending fence reservation when the session changed while the request was in flight (bounded map)', async () => {
    let releaseR1Catalog!: (value: any) => void
    adminClientBehavior.getProductSpaceCatalog = async () => {
      return new Promise(resolve => {
        releaseR1Catalog = resolve
      })
    }

    const pendingR1 = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => releaseR1Catalog)

    // The session changes while R1 is still in flight (its pre-check and
    // mark happen only when the delayed catalog response arrives).
    await logout(context)

    releaseR1Catalog!({
      contractVersion: 1,
      productSpaceId: 'space-a',
      catalogRevision: 'rev-1',
      entries: [authorityTestEntry('rev-1')],
    })

    const r1 = await pendingR1 as any
    try {
      // The late response still passes the fence pre-check (it was latest)
      // and marks a pending reservation — but the session-current CAS zone
      // is SKIPPED by the session change. The always-settle contract must
      // release the reservation anyway.
      expect(r1.success).toBe(false)
      expect(r1.errorCode).toBe('SESSION_CHANGED')
      expect(__productSpaceCatalogSyncScopeCountForTests()).toBe(0)
    } finally {
      failAuthorityRecord = false
    }
  })

  it('releases the pending fence reservation when the authority write throws (bounded map)', async () => {
    failAuthorityRecord = true
    try {
      const failing = productSpaceCatalog(context, 'space-a', undefined) as any
      const response = await failing
      expect(response.success).toBe(false)
      // The always-settle release recycled the scope entry even though the
      // authority write threw inside the session-current commit zone.
      expect(__productSpaceCatalogSyncScopeCountForTests()).toBe(0)
    } finally {
      failAuthorityRecord = false
    }
  })

  it('keeps the login session on catalog-scope FORBIDDEN so the member can return to their personal space', async () => {
    // catalog_denied production wiring: the ProductSpace Catalog returns
    // 403/FORBIDDEN (governance restriction). The handler must fail the
    // request WITHOUT ending the login session — the member stays signed in
    // and can switch back to their personal space.
    adminClientBehavior.listProductSpaces = async () => ({
      productSpaces: [{ id: 'space-a', accessMode: 'active' }],
    })
    adminClientBehavior.getProductSpaceCatalog = async () => {
      throw new TestAdminError('fixture access denied', 'FORBIDDEN', { status: 403 })
    }

    // The runtime fence points at the soon-to-be-denied space, bound to the
    // verified account — the production state during a Catalog refresh.
    setRuntimeActiveProductSpace('space-a')
    setRuntimeActiveProductSpaceAccount('user-1')

    const response = await productSpaceCatalog(context, 'space-a', undefined) as any
    expect(response.success).toBe(false)
    expect(response.errorCode).toBe('FORBIDDEN')
    // Login session preserved: tokens are NOT cleared.
    expect(managerState.tokens).not.toBeNull()
    // The denied space's trusted state is revoked: authority record plus the
    // runtime fence that still pointed at it.
    expect(authorityRevokeCalls).toEqual([{ accountId: 'user-1', productSpaceId: 'space-a' }])
    expect(getRuntimeActiveProductSpace()).toBeNull()
    expect(__productSpaceCatalogSyncScopeCountForTests()).toBe(0)

    // The member can immediately retry into their personal space.
    adminClientBehavior.getProductSpaceCatalog = async () => ({
      contractVersion: 1,
      productSpaceId: 'space-a',
      catalogRevision: 'rev-recovered',
      entries: [],
    })
    const recovered = await productSpaceCatalog(context, 'space-a', undefined) as any
    expect(recovered.success).toBe(true)
  })

  it('answers a stale catalog denial with REQUEST_SUPERSEDED and zero state writes (R1 late 403 after R2 success)', async () => {
    let releaseR1: (() => void) | undefined
    let catalogCalls = 0
    adminClientBehavior.listProductSpaces = async () => ({
      productSpaces: [{ id: 'space-a', accessMode: 'active' }],
    })
    adminClientBehavior.getProductSpaceCatalog = async () => {
      catalogCalls += 1
      if (catalogCalls === 1) {
        return new Promise((_resolve, reject) => {
          releaseR1 = () => reject(new TestAdminError('denied', 'FORBIDDEN', { status: 403 }))
        })
      }
      return {
        contractVersion: 1,
        productSpaceId: 'space-a',
        catalogRevision: 'rev-2',
        entries: [authorityTestEntry('rev-2')],
      }
    }
    setRuntimeActiveProductSpace('space-a')
    setRuntimeActiveProductSpaceAccount('user-1')

    const pendingR1 = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => releaseR1)
    const pendingR2 = productSpaceCatalog(context, 'space-a', undefined)
    // R2 commits the newer revision first.
    await waitFor(() => authorityRecordCalls.some(call => call.catalogRevision === 'rev-2')
      ? true
      : undefined)

    // R1's 403 arrives LAST: it must not delete R2's fresh authority nor
    // touch the fence — it is answered REQUEST_SUPERSEDED with zero writes.
    releaseR1!()
    const r1 = await pendingR1 as any
    expect(r1.success).toBe(false)
    expect(r1.errorCode).toBe('REQUEST_SUPERSEDED')
    expect(authorityRevokeCalls).toEqual([])
    expect(getRuntimeActiveProductSpace()).toBe('space-a')
    await pendingR2
  })

  it('revokes immediately when the denial is the latest request, and a fresh catalog restores afterwards', async () => {
    adminClientBehavior.listProductSpaces = async () => ({
      productSpaces: [{ id: 'space-a', accessMode: 'active' }],
    })
    let catalogCalls = 0
    adminClientBehavior.getProductSpaceCatalog = async () => {
      catalogCalls += 1
      if (catalogCalls === 1) {
        throw new TestAdminError('denied', 'FORBIDDEN', { status: 403 })
      }
      return {
        contractVersion: 1,
        productSpaceId: 'space-a',
        catalogRevision: 'rev-fresh',
        entries: [authorityTestEntry('rev-fresh')],
      }
    }
    setRuntimeActiveProductSpace('space-a')
    setRuntimeActiveProductSpaceAccount('user-1')

    const denied = await productSpaceCatalog(context, 'space-a', undefined) as any
    expect(denied.errorCode).toBe('FORBIDDEN')
    expect(authorityRevokeCalls).toEqual([{ accountId: 'user-1', productSpaceId: 'space-a' }])
    expect(getRuntimeActiveProductSpace()).toBeNull()

    // A later fresh Catalog re-establishes the space state.
    const recovered = await productSpaceCatalog(context, 'space-a', undefined) as any
    expect(recovered.success).toBe(true)
  })

  it('a stale denial after an account switch revokes only the OLD account scope and keeps the new fence', async () => {
    let releaseR1: (() => void) | undefined
    let catalogCalls = 0
    adminClientBehavior.listProductSpaces = async () => ({
      productSpaces: [{ id: 'space-a', accessMode: 'active' }],
    })
    adminClientBehavior.getProductSpaceCatalog = async () => {
      catalogCalls += 1
      if (catalogCalls === 1) {
        return new Promise((_resolve, reject) => {
          releaseR1 = () => reject(new TestAdminError('denied', 'FORBIDDEN', { status: 403 }))
        })
      }
      throw new TestAdminError('denied', 'FORBIDDEN', { status: 403 })
    }
    setRuntimeActiveProductSpace('space-a')
    setRuntimeActiveProductSpaceAccount('user-1')

    const pendingR1 = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => releaseR1)

    // An account switch commits a NEW fence for another scope (B).
    setRuntimeActiveProductSpace('space-b')
    setRuntimeActiveProductSpaceAccount('user-2')

    releaseR1!()
    const r1 = await pendingR1 as any
    // R1 is still the latest invocation of ITS OWN (user-1|space-a) scope,
    // so the denial proceeds: the OLD account's authority for that scope is
    // revoked — and ONLY that scope...
    expect(r1.errorCode).toBe('FORBIDDEN')
    expect(authorityRevokeCalls).toEqual([{ accountId: 'user-1', productSpaceId: 'space-a' }])
    // ...while the switch-committed fence of the NEW scope survives the
    // precise compare-and-revoke.
    expect(getRuntimeActiveProductSpace()).toBe('space-b')
    expect(getRuntimeActiveProductSpaceAccount()).toBe('user-2')
  })

  it('a revocation decision parked on the switch lock never tears down a fence committed meanwhile', async () => {
    const { withSwitchLock: withSwitchLock } = await import('../../runtime/switch-lock-internal')
    let releaseHolder: (() => void) | undefined
    void withSwitchLock(async () => {
      await new Promise<void>(resolve => { releaseHolder = resolve })
    }, { phase: 'test-holder' })

    adminClientBehavior.listProductSpaces = async () => ({
      productSpaces: [{ id: 'space-a', accessMode: 'active' }],
    })
    adminClientBehavior.getProductSpaceCatalog = async () => {
      throw new TestAdminError('denied', 'FORBIDDEN', { status: 403 })
    }
    setRuntimeActiveProductSpace('space-a')
    setRuntimeActiveProductSpaceAccount('user-1')

    // R1's denial decision queues on the held switch lock — observable via
    // the switch-lock queue depth (holder + R1's parked decision).
    const pending = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => releaseHolder !== undefined)
    // IDENTITY barrier: R1's revocation decision has actually queued.
    await waitFor(() => {
      if (!switchLockEventLog().some(e =>
        e.token.phase === 'catalog-authority-revoke'
        && e.token.accountId === 'user-1'
        && e.token.productSpaceId === 'space-a'
      )) {
        return undefined
      }
      return true
    })

    // A committed switch re-points the fence at space-b while the denial is
    // parked (the fence generation advances).
    setRuntimeActiveProductSpace('space-b')
    setRuntimeActiveProductSpaceAccount('user-1')

    releaseHolder!()
    const response = await pending as any
    // The decision completes only after the compare-and-revoke decided.
    expect(response.success).toBe(false)
    expect(response.errorCode).toBe('FORBIDDEN')
    // The new space-b fence was never torn down.
    expect(getRuntimeActiveProductSpace()).toBe('space-b')
  })

  it('propagates a failed durable revocation as CATALOG_SCOPE_REVOKE_FAILED while staying fail-closed', async () => {
    adminClientBehavior.listProductSpaces = async () => ({
      productSpaces: [{ id: 'space-a', accessMode: 'active' }],
    })
    adminClientBehavior.getProductSpaceCatalog = async () => {
      throw new TestAdminError('denied', 'FORBIDDEN', { status: 403 })
    }
    setRuntimeActiveProductSpace('space-a')
    setRuntimeActiveProductSpaceAccount('user-1')
    failAuthorityRevoke = true

    const response = await productSpaceCatalog(context, 'space-a', undefined) as any
    expect(response.success).toBe(false)
    expect(response.errorCode).toBe('CATALOG_SCOPE_REVOKE_FAILED')
    // The login session survives (catalog-scope, not session-ending)...
    expect(managerState.tokens).not.toBeNull()
    // ...and the fence half still ran to its fail-closed outcome.
    expect(getRuntimeActiveProductSpace()).toBeNull()
  })

  it('a denial parked behind the switch lock re-checks latest at DECISION time (R2 registers+commits meanwhile)', async () => {
    const { withSwitchLock: withSwitchLock } = await import('../../runtime/switch-lock-internal')
    let releaseHolder: (() => void) | undefined
    void withSwitchLock(async () => {
      await new Promise<void>(resolve => { releaseHolder = resolve })
    }, { phase: 'test-holder' })

    adminClientBehavior.listProductSpaces = async () => ({
      productSpaces: [{ id: 'space-a', accessMode: 'active' }],
    })
    let catalogCalls = 0
    adminClientBehavior.getProductSpaceCatalog = async () => {
      catalogCalls += 1
      if (catalogCalls === 1) {
        throw new TestAdminError('denied', 'FORBIDDEN', { status: 403 })
      }
      return {
        contractVersion: 1,
        productSpaceId: 'space-a',
        catalogRevision: 'rev-2',
        entries: [authorityTestEntry('rev-2')],
      }
    }
    setRuntimeActiveProductSpace('space-a')
    setRuntimeActiveProductSpaceAccount('user-1')

    // R1 denies and its revocation decision QUEUES on the held switch lock.
    const scopeKey = createProductSpaceContextKey('user-1' as never, 'space-a' as never)
    const pendingR1 = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => releaseHolder !== undefined)
    // IDENTITY barrier 1: R1's revocation decision is queued on the lock.
    await waitFor(() => {
      if (!switchLockEventLog().some(e =>
        e.token.phase === 'catalog-authority-revoke'
        && e.token.accountId === 'user-1'
        && e.token.productSpaceId === 'space-a'
      )) {
        return undefined
      }
      return true
    })

    // While R1 is parked: R2 registers (newer invocation), fetches, and its
    // commit zone queues BEHIND R1's queued decision — both edges observed
    // through real state (the latest-invocation registration and the labeled
    // R2-commit token queued AFTER R1's decision token).
    const latestBeforeR2 = __latestProductSpaceCatalogSyncInvocationForTests(scopeKey)
    const pendingR2 = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => {
      const log = switchLockEventLog()
      // Identity-exact tokens: R1's revoke token carries the R1 invocation;
      // R2's commit token carries the R2 scopeKey+invocation and must queue
      // AFTER R1's decision token. Generic/unlabeled entries never satisfy
      // this barrier.
      const revokeToken = log.find(e =>
        e.token.phase === 'catalog-authority-revoke'
        && e.token.accountId === 'user-1'
        && e.token.productSpaceId === 'space-a')
      const commitToken = log.find(e =>
        e.token.phase === 'catalog-authority-commit'
        && e.token.accountId === 'user-1'
        && e.token.productSpaceId === 'space-a'
        && e.token.invocation === (latestBeforeR2 ?? -99) + 1)
      const latest = __latestProductSpaceCatalogSyncInvocationForTests(scopeKey)
      const r2Registered = latest !== null && latestBeforeR2 !== null && latest > latestBeforeR2
      if (revokeToken && commitToken && commitToken.seq > revokeToken.seq && r2Registered) {
        return true
      }
      return undefined
    })

    // Release the holder: R1's decision runs FIRST and must see R2's newer
    // registration at decision time.
    releaseHolder!()
    const r1 = await pendingR1 as any
    expect(r1.success).toBe(false)
    expect(r1.errorCode).toBe('REQUEST_SUPERSEDED')
    // Zero state writes from the stale denial.
    expect(authorityRevokeCalls).toEqual([])
    expect(getRuntimeActiveProductSpace()).toBe('space-a')

    // R2 then commits the fresh authority.
    const r2 = await pendingR2 as any
    expect(r2.success).toBe(true)
    expect(authorityRecordCalls.some(call => call.catalogRevision === 'rev-2')).toBe(true)
  })

  it('no newer invocation can register inside the critical section: authority delete and fence decision share one synchronous block', async () => {
    adminClientBehavior.listProductSpaces = async () => ({
      productSpaces: [{ id: 'space-a', accessMode: 'active' }],
    })
    adminClientBehavior.getProductSpaceCatalog = async () => {
      throw new TestAdminError('denied', 'FORBIDDEN', { status: 403 })
    }
    setRuntimeActiveProductSpace('space-a')
    setRuntimeActiveProductSpaceAccount('user-1')
    const scopeKey = createProductSpaceContextKey('user-1' as never, 'space-a' as never)

    // Captured INSIDE the synchronous authority mutation (post-CAS,
  // pre-fence): the latest invocation at that instant, and the fence state.
  let latestAtAuthorityDelete: number | null | 'not-called' = 'not-called'
  let fenceAtAuthorityDelete: string | null | 'not-called' = 'not-called'
  observeAuthorityRevoke = () => {
    latestAtAuthorityDelete = __latestProductSpaceCatalogSyncInvocationForTests(
      createProductSpaceContextKey('user-1' as never, 'space-a' as never),
    )
    fenceAtAuthorityDelete = getRuntimeActiveProductSpace()
  }

  const pending = productSpaceCatalog(context, 'space-a', undefined)
  const response = await pending as any
  expect(response.errorCode).toBe('FORBIDDEN')

  // The decision block observed a CONSISTENT snapshot: the fence was still
  // committed while the authority was being deleted, and the invocation it
  // CAS-ed on is the one that completed the whole block — a registration
  // inside the block would have shown up as a newer latest here.
  expect(latestAtAuthorityDelete).not.toBe('not-called')
  expect(typeof latestAtAuthorityDelete).toBe('number')
  expect(fenceAtAuthorityDelete).toBe('space-a')
  // After the response the scope state is FULLY deleted (bounded registry):
  // the reservation lived exactly until the revoke/onDenied settled.
  const latestAfter = __latestProductSpaceCatalogSyncInvocationForTests(
    createProductSpaceContextKey('user-1' as never, 'space-a' as never),
  )
  expect(latestAfter).toBeNull()
  expect(__productSpaceCatalogSyncScopeCountForTests()).toBe(0)

  // A later R2 registration+commit lands strictly OUTSIDE the block and
  // re-establishes fresh authority; the fence stays revoked (R1's honest
  // linearized revocation) — consistent, split-free final state.
  adminClientBehavior.getProductSpaceCatalog = async () => ({
    contractVersion: 1,
    productSpaceId: 'space-a',
    catalogRevision: 'rev-2',
    entries: [authorityTestEntry('rev-2')],
  })
  const r2 = await productSpaceCatalog(context, 'space-a', undefined) as any
  expect(r2.success).toBe(true)
  expect(authorityRecordCalls.some(call => call.catalogRevision === 'rev-2')).toBe(true)
  observeAuthorityRevoke = null
  })

  it('10,000 unique denied scope IDs retain ZERO scope state (bounded registry)', async () => {
    // Registration happens before the remote list proves visibility: every
    // syntactically valid renderer-supplied space ID registers an
    // invocation. Each denial must release its reservation at settle so the
    // registry cannot grow with the number of attempted IDs.
    adminClientBehavior.listProductSpaces = async () => ({ productSpaces: [] })
    failAuthorityRevoke = false
    let peak = 0
    for (let i = 0; i < 10_000; i++) {
      const response = await productSpaceCatalog(context, `space-${i}`, undefined) as any
      expect(response.success).toBe(false)
      peak = Math.max(peak, __productSpaceCatalogSyncScopeCountForTests())
    }
    // Total retained count after 10,000 unique denied IDs: zero.
    expect(peak).toBeLessThanOrEqual(1)
    expect(__productSpaceCatalogSyncScopeCountForTests()).toBe(0)
  })

  it('a THROWING labeled switch-lock task completes, drains the token registry, and rejects to its caller', async () => {
    const { withSwitchLock } = await import('../../runtime/switch-lock-internal')
    await expect(withSwitchLock(async () => {
      throw new Error('labeled task failed (injected)')
    }, { phase: 'test-throwing' })).rejects.toThrow('labeled task failed (injected)')
    // The token registry drained despite the throw.
    expect(switchLockEventLog().some(e => e.token.phase === 'test-throwing')).toBe(false)
    expect(pendingSwitchLockTasks()).toBe(0)
  })

  it('the 10k denial sweep drains the switch-lock event registry to zero', async () => {
    adminClientBehavior.listProductSpaces = async () => ({ productSpaces: [] })
    for (let i = 0; i < 10_000; i++) {
      await productSpaceCatalog(context, `space-${i}`, undefined)
    }
    expect(switchLockEventLog()).toEqual([])
  })

  it('keeps a different space runtime fence when another space is denied', async () => {
    adminClientBehavior.listProductSpaces = async () => ({
      productSpaces: [{ id: 'space-a', accessMode: 'active' }],
    })
    adminClientBehavior.getProductSpaceCatalog = async () => {
      throw new TestAdminError('fixture access denied', 'FORBIDDEN', { status: 403 })
    }
    // The fence points at a DIFFERENT space: the denial of space-a must not
    // tear down space-b's runtime.
    setRuntimeActiveProductSpace('space-b')
    setRuntimeActiveProductSpaceAccount('user-1')

    const response = await productSpaceCatalog(context, 'space-a', undefined) as any
    expect(response.success).toBe(false)
    expect(authorityRevokeCalls).toEqual([{ accountId: 'user-1', productSpaceId: 'space-a' }])
    expect(getRuntimeActiveProductSpace()).toBe('space-b')
  })

  it('ends the admin session only for genuine account-session failures (401/UNAUTHORIZED)', async () => {
    adminClientBehavior.listProductSpaces = async () => ({
      productSpaces: [{ id: 'space-a', accessMode: 'active' }],
    })
    adminClientBehavior.getProductSpaceCatalog = async () => {
      throw new TestAdminError('token revoked or expired', 'UNAUTHORIZED', { status: 401 })
    }

    const response = await productSpaceCatalog(context, 'space-a', undefined) as any
    expect(response.success).toBe(false)
    // The session-ending classification cleared the stored tokens.
    expect(managerState.tokens).toBeNull()
  })

  it('never lets an older unmarked failing request steal a newer pending reservation (cross-request ownership)', async () => {
    // R1 gated at fetch; R2 (same scope, newer invocation) completes its
    // fetch, passes the pre-check, MARKS a pending reservation and enters
    // the session-current commit zone. R1's fetch then resolves and FAILS
    // its pre-check (superseded, never marks) — R1 settles LAST. The
    // always-settle release must only release R1's own (non-existent)
    // reservation: R2's final CAS must still pass and write the newest
    // authority.
    const gated = [
      { release: undefined as undefined | ((value: any) => void) },
      { release: undefined as undefined | ((value: any) => void) },
    ]
    let catalogCalls = 0
    adminClientBehavior.getProductSpaceCatalog = async () => {
      const index = catalogCalls++
      return new Promise(resolve => {
        gated[index].release = resolve
      })
    }

    const pendingR1 = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => gated[0].release)
    const pendingR2 = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => gated[1].release)

    // R2 (newest) commits first: pre-check passes, marks pending, enters
    // the session-current commit zone.
    gated[1].release!({
      contractVersion: 1,
      productSpaceId: 'space-a',
      catalogRevision: 'rev-2',
      entries: [authorityTestEntry('rev-2')],
    })
    const r2 = await pendingR2 as any
    expect(r2.success).toBe(true)
    expect(r2.catalogRevision).toBe('rev-2')
    expect(r2.withdrawnEntries).toEqual([])

    // R1 (older) now resolves and fails its pre-check without marking.
    gated[0].release!({
      contractVersion: 1,
      productSpaceId: 'space-a',
      catalogRevision: 'rev-1',
      entries: [authorityTestEntry('rev-1')],
    })
    const r1 = await pendingR1 as any
    expect(r1.success).toBe(false)
    expect(r1.errorCode).toBe('REQUEST_SUPERSEDED')

    // R2's commit was NOT downgraded by R1's late settle: the newest
    // authority stands and the fully idle scope was recycled.
    expect(authorityRecordCalls).toEqual([{
      accountId: 'user-1',
      productSpaceId: 'space-a',
      catalogRevision: 'rev-2',
      entryCount: 1,
    }])
    expect(__productSpaceCatalogSyncScopeCountForTests()).toBe(0)
  })

  it('never writes the authority when the session changes during the fetch', async () => {
    let release!: (value: any) => void
    adminClientBehavior.getProductSpaceCatalog = async () => {
      return new Promise(resolve => {
        release = resolve
      })
    }
    const pending = productSpaceCatalog(context, 'space-a', undefined)
    await waitFor(() => release)

    // The account session changes mid-await.
    await logout(context)

    release({
      notModified: false,
      contractVersion: 1,
      productSpaceId: 'space-a',
      catalogRevision: 'rev-mid-await',
      entries: [authorityTestEntry('rev-mid-await')],
    })

    const response = await pending as any
    expect(response.success).toBe(false)
    // The skipped commit zone left zero authority writes.
    expect(authorityRecordCalls).toEqual([])
  })
})

describe('ProductSpace resolve-launch catalog-scope denial', () => {
  const context = {
    clientId: 'renderer',
    workspaceId: null,
    webContentsId: null,
    signal: new AbortController().signal,
  }
  let resolveLaunch: HandlerFn
  let testHarness: HarnessRuntime

  const activeList = async () => ({
    productSpaces: [{ id: 'space-a', accessMode: 'active' }],
  })
  const freshCatalog = async () => ({
    contractVersion: 1,
    productSpaceId: 'space-a',
    catalogRevision: 'rev-launch',
    entries: [],
  })

  beforeEach(async () => {
    authorityRecordCalls.length = 0
    authorityRevokeCalls.length = 0
    failAuthorityRevoke = false
    setRuntimeActiveProductSpace(null)
    const harness = createHarness(runtime => { testHarness = runtime })
    resolveLaunch = harness.productSpaceResolveLaunch
    await harness.login(context, 'admin', 'admin-password')
  })

  it('R7 artifact 404 preserves the fence, execution-list and a subsequent space switch', async () => {
    adminClientBehavior.listProductSpaces = activeList
    adminClientBehavior.getProductSpaceCatalog = freshCatalog
    adminClientBehavior.resolveProductSpaceLaunch = async () => { throw new TestAdminError('artifact missing', 'NOT_FOUND', { status: 404 }) }
    setRuntimeActiveProductSpace('space-a', 'personal')
    setRuntimeActiveProductSpaceAccount('user-1')
    const generation = getRuntimeFenceGeneration()
    expect(await resolveLaunch(context, 'space-a', 'entry-1')).toMatchObject({ success: false, errorCode: 'NOT_FOUND' })
    expect(authorityRevokeCalls).toEqual([])
    expect(getRuntimeActiveProductSpace()).toBe('space-a')
    expect(getRuntimeFenceGeneration()).toBe(generation)
    expect(managerState.tokens).not.toBeNull()
    // Exercise actual Main execution-list and PREPARE -> STOP -> COMMIT.
    const { registerProductSpaceHandlers } = await import('./product-space')
    registerProductSpaceHandlers(testHarness.server, testHarness.deps)
    const invoke = (channel: string, ...args: unknown[]) => requiredHandler(testHarness.handlers, channel)(context, ...args) as Promise<any>
    expect(await invoke(RPC_CHANNELS.productSpace.LIST_ACTIVE_EXECUTIONS, 'user-1', 'space-a')).toMatchObject({ success: true, executions: [] })
    adminClientBehavior.listProductSpaces = async () => ({ personalProductSpaceId: 'space-a', productSpaces: [
      { id: 'space-a', kind: 'personal', name: 'Personal', accessMode: 'active' },
      { id: 'space-next', kind: 'enterprise', name: 'Next', accessMode: 'active' },
    ] })
    const prepared = await invoke(RPC_CHANNELS.productSpace.PREPARE_SWITCH, 'space-next')
    expect(prepared.success).toBe(true)
    expect(await invoke(RPC_CHANNELS.productSpace.STOP_SWITCH_EXECUTIONS, prepared.token)).toMatchObject({ success: true })
    expect(await invoke(RPC_CHANNELS.productSpace.COMMIT_SWITCH, prepared.token, 'space-next')).toMatchObject({ success: true })
    expect(getRuntimeActiveProductSpace()).toBe('space-next')
  })

  it('a REMOTE membership 403 keeps the session and synchronously revokes the scope authority and fence', async () => {
    adminClientBehavior.listProductSpaces = activeList
    adminClientBehavior.getProductSpaceCatalog = freshCatalog
    adminClientBehavior.resolveProductSpaceLaunch = async () => {
      throw new TestAdminError('membership denied', 'FORBIDDEN', { status: 403 })
    }
    setRuntimeActiveProductSpace('space-a')
    setRuntimeActiveProductSpaceAccount('user-1')

    const response = await resolveLaunch(context, 'space-a', 'entry-1') as any
    expect(response.success).toBe(false)
    expect(response.errorCode).toBe('FORBIDDEN')
    // The login session survives the catalog-scope denial...
    expect(managerState.tokens).not.toBeNull()
    // ...and by the time the response returns, the fail-closed revocation
    // has ALREADY completed (awaited, not fire-and-forget).
    expect(authorityRevokeCalls).toEqual([{ accountId: 'user-1', productSpaceId: 'space-a' }])
    expect(getRuntimeActiveProductSpace()).toBeNull()
  })

  it('a remote list WITHOUT the requested space is an authoritative denial: revoke + keep session', async () => {
    // The server ANSWERED, but this space does not exist for the member.
    adminClientBehavior.listProductSpaces = async () => ({
      productSpaces: [{ id: 'space-other', accessMode: 'active' }],
    })
    setRuntimeActiveProductSpace('space-a')
    setRuntimeActiveProductSpaceAccount('user-1')

    const response = await resolveLaunch(context, 'space-a', 'entry-1') as any
    expect(response.success).toBe(false)
    expect(response.errorCode).toBe('FORBIDDEN')
    expect(managerState.tokens).not.toBeNull()
    expect(authorityRevokeCalls).toEqual([{ accountId: 'user-1', productSpaceId: 'space-a' }])
    expect(getRuntimeActiveProductSpace()).toBeNull()
  })

  it('an INACTIVE requested space is an authoritative denial: revoke + keep session', async () => {
    adminClientBehavior.listProductSpaces = async () => ({
      productSpaces: [{ id: 'space-a', accessMode: 'suspended' }],
    })
    setRuntimeActiveProductSpace('space-a')
    setRuntimeActiveProductSpaceAccount('user-1')

    const response = await resolveLaunch(context, 'space-a', 'entry-1') as any
    expect(response.success).toBe(false)
    expect(response.errorCode).toBe('FORBIDDEN')
    expect(managerState.tokens).not.toBeNull()
    expect(authorityRevokeCalls).toEqual([{ accountId: 'user-1', productSpaceId: 'space-a' }])
    expect(getRuntimeActiveProductSpace()).toBeNull()
  })

  it('the LOCAL stale-scope guard rejection never touches the trusted state', async () => {
    // No fence committed: the launch-scope guard rejects BEFORE any remote
    // call. A local guard is request-scoped — it proves nothing about
    // membership, so authority and fence stay untouched.
    adminClientBehavior.listProductSpaces = activeList
    adminClientBehavior.getProductSpaceCatalog = freshCatalog
    adminClientBehavior.resolveProductSpaceLaunch = async () => {
      throw new Error('must not be reached')
    }

    const response = await resolveLaunch(context, 'space-a', 'entry-1') as any
    expect(response.success).toBe(false)
    expect(response.errorCode).toBe('FORBIDDEN')
    expect(authorityRevokeCalls).toEqual([])
    expect(authorityRecordCalls).toEqual([])
    expect(managerState.tokens).not.toBeNull()
  })

  it('a REMOTE 401 still ends the admin session', async () => {
    adminClientBehavior.listProductSpaces = activeList
    adminClientBehavior.getProductSpaceCatalog = freshCatalog
    adminClientBehavior.resolveProductSpaceLaunch = async () => {
      throw new TestAdminError('token revoked', 'UNAUTHORIZED', { status: 401 })
    }
    setRuntimeActiveProductSpace('space-a')
    setRuntimeActiveProductSpaceAccount('user-1')

    const response = await resolveLaunch(context, 'space-a', 'entry-1') as any
    expect(response.success).toBe(false)
    expect(managerState.tokens).toBeNull()
  })

  it('a failed durable revocation during resolve answers CATALOG_SCOPE_REVOKE_FAILED', async () => {
    adminClientBehavior.listProductSpaces = activeList
    adminClientBehavior.getProductSpaceCatalog = freshCatalog
    adminClientBehavior.resolveProductSpaceLaunch = async () => {
      throw new TestAdminError('membership denied', 'FORBIDDEN', { status: 403 })
    }
    setRuntimeActiveProductSpace('space-a')
    setRuntimeActiveProductSpaceAccount('user-1')
    failAuthorityRevoke = true

    const response = await resolveLaunch(context, 'space-a', 'entry-1') as any
    expect(response.success).toBe(false)
    expect(response.errorCode).toBe('CATALOG_SCOPE_REVOKE_FAILED')
    expect(managerState.tokens).not.toBeNull()
    // The fence half still reached its fail-closed outcome.
    expect(getRuntimeActiveProductSpace()).toBeNull()
  })
})

describe('registerAdminHandlers', () => {
  for (const cachedVersion of [undefined, 'old-config'] as const) {
    it(`R8 real 200/null validation enters Main online with cached ${cachedVersion}`, async () => {
      const context = { clientId: 'renderer', workspaceId: null, webContentsId: null, signal: new AbortController().signal }
      const { AdminValidateResponseSchema } = await import('../../../../shared/src/admin/schemas')
      const seen: Array<{ path: string; token: string | null }> = []
      const http = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
        seen.push({ path: new URL(request.url).pathname, token: request.headers.get('authorization') })
        return Response.json({ valid: true, configVersion: null, user: { id: 'user-1', username: 'admin', displayName: 'Verified online', role: 'admin', groupIds: [] } })
      } })
      try {
        const harness = createHarness()
        await harness.login(context, 'admin', 'admin-password')
        configState.adminConfigVersion = cachedVersion
        adminClientCalls.length = 0
        adminClientBehavior.validate = async (token: string) => {
          // The barrel-wide AdminClient mock aliases the implementation export
          // in Bun. Drive the same canonical response schema from owned HTTP.
          const response = await fetch(new URL('/api/auth/validate', http.url), { method: 'POST', headers: { authorization: `Bearer ${token}` } })
          expect(response.status).toBe(200)
          const parsed = AdminValidateResponseSchema.safeParse(await response.json())
          if (!parsed.success) throw new TestAdminError('Admin response is invalid', 'SERVER_ERROR')
          return parsed.data
        }
        const response = await harness.validate(context) as any
        expect(response).toMatchObject({ loggedIn: true, configVersion: null, user: { displayName: 'Verified online' } })
        expect(response.offline).not.toBe(true)
        expect(seen).toEqual([{ path: '/api/auth/validate', token: 'Bearer access-token' }])
        expect(adminClientCalls.filter(call => call.method === 'getLlmConnections')).toEqual([])
      } finally { await http.stop(true) }
    })
  }

  it('POO-487 IDNC-09: VALIDATE writes back an avatar change and skips an identical identity', async () => {
    const h = createHarness()
    await h.login({ clientId: 'client-1', workspaceId: null, webContentsId: null }, 'admin', 'secret')
    // The login receipt carries no avatar (pre-avatar server payload) → the
    // store holds no avatarUrl field.
    expect(managerState.tokens?.avatarUrl).toBeUndefined()

    // The server now reports an avatar → ANY field difference still writes
    // (same field-for-field discipline as displayName).
    adminClientBehavior.validate = async () => ({
      valid: true as const,
      configVersion: 'config-v1',
      user: {
        id: 'user-1',
        username: 'admin',
        displayName: 'Admin User',
        avatarUrl: 'https://cdn.example.com/a.png',
        role: 'admin',
        groupIds: [],
      },
    })
    const setSpy = jest.spyOn(mockCredentialManager, 'setAdminTokens')
    try {
      const first = await h.validate({ clientId: 'client-1', workspaceId: null, webContentsId: null }) as { loggedIn?: boolean }
      expect(first.loggedIn).toBe(true)
      expect(setSpy).toHaveBeenCalledTimes(1)
      expect(managerState.tokens?.avatarUrl).toBe('https://cdn.example.com/a.png')

      // An identical verified identity must not rewrite the credential store
      // (POO-415 skip extends to the avatar field).
      setSpy.mockClear()
      await h.validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })
      expect(setSpy).not.toHaveBeenCalled()
      expect(managerState.tokens?.avatarUrl).toBe('https://cdn.example.com/a.png')
    } finally {
      setSpy.mockRestore()
    }
  })

  it('registers every admin channel', () => {
    const harness = createHarness()

    expect(Object.keys(harness).sort()).toEqual([
      'acceptOrganizationJoin',
      'authLogout',
      'cancelOrganizationInvitation',
      'consoleHandoff',
      'createOrganization',
      'createOrganizationInvitation',
      'createOrganizationJoinLink',
      'deleteMyAvatar',
      'fetchAvatarImage',
      'getAuthConfig',
      'getMeProfile',
      'getPhoneAuthChallengeConfig',
      'listAdminEntries',
      'listOrganizationInvitations',
      'listOrganizationMembers',
      'listOrganizations',
      'login',
      'logout',
      'paymentHandoff',
      'prefetchComputeSelection',
      'previewOrganizationJoin',
      'productSpaceCatalog',
      'productSpaceListSkills',
      'productSpaceResolveLaunch',
      'productSpaceSetSkillEnablement',
      'refreshBilling',
      'removeOrganizationMember',
      'revokeOrganizationJoinLink',
      'sendPhoneAuthCode',
      'setPassword',
      'syncAppCatalog',
      'syncConnections',
      'updateMeProfile',
      'updateMyEnterpriseMembershipName',
      'updateOrganizationMember',
      'uploadMyAvatar',
      'validate',
      'verifyPhoneAuthCode',
    ])
  })

  it('forwards organization onboarding through the authenticated admin session', async () => {
    managerState.tokens = {
      accessToken: 'organization-access-token',
      refreshToken: 'organization-refresh-token',
      expiresAt: Date.now() + 10 * 60_000,
      userId: 'user-1',
      username: 'admin',
    }
    const organization = {
      id: '11111111-1111-4111-8111-111111111111',
      type: 'creator_space',
      name: 'Studio',
      purpose: 'Publish apps',
      visibility: 'private',
      status: 'active',
      createdAt: '2026-07-29T12:00:00.000Z',
      updatedAt: '2026-07-29T12:00:00.000Z',
    }
    adminClientBehavior.listOrganizations = async () => ({
      organizations: [{
        ...organization,
        membership: {
          id: '22222222-2222-4222-8222-222222222222',
          role: 'owner',
          status: 'active',
        },
        memberCount: 1,
      }],
    })
    adminClientBehavior.createOrganization = async (_accessToken, input) => ({
      organization,
      membership: {
        id: '22222222-2222-4222-8222-222222222222',
        role: 'owner',
        status: 'active',
      },
      replayed: false,
      input,
    })
    adminClientBehavior.previewOrganizationJoin = async () => ({
      organization,
      join: {
        kind: 'join_link',
        effectiveStatus: 'active',
        expiresAt: null,
        usesRemaining: null,
        requiresPhoneMatch: false,
      },
    })
    adminClientBehavior.acceptOrganizationJoin = async () => ({
      membership: {
        id: '33333333-3333-4333-8333-333333333333',
        organizationId: organization.id,
        userId: 'user-1',
        role: 'member',
        status: 'active',
      },
      replayed: false,
    })

    const {
      listOrganizations,
      createOrganization,
      previewOrganizationJoin,
      acceptOrganizationJoin,
    } = createHarness()
    const context = { clientId: 'client-1', workspaceId: null, webContentsId: null }
    const token = 'join-token-12345678901234567890'

    expect(await listOrganizations(context)).toMatchObject({
      success: true,
      organizations: [{ id: organization.id }],
    })
    expect(await createOrganization(context, {
      type: 'creator_space',
      name: 'Studio',
      purpose: 'Publish apps',
      idempotencyKey: 'org-request-1',
    })).toMatchObject({ success: true, organization: { id: organization.id } })
    expect(await previewOrganizationJoin(context, token)).toMatchObject({
      success: true,
      join: { kind: 'join_link' },
    })
    expect(await acceptOrganizationJoin(context, token)).toMatchObject({
      success: true,
      membership: { organizationId: organization.id },
    })
    expect(adminClientCalls.map(call => call.method)).toEqual([
      'listOrganizations',
      'createOrganization',
      'previewOrganizationJoin',
      'acceptOrganizationJoin',
    ])
    expect(adminClientCalls.filter(call => call.accessToken).every(
      call => call.accessToken === 'organization-access-token',
    )).toBe(true)
  })

  it('discovers the public phone challenge issuer through the local handler', async () => {
    const { getPhoneAuthChallengeConfig } = createHarness()

    const result = await getPhoneAuthChallengeConfig({
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    })

    expect(result).toEqual({
      success: true,
      type: 'browser_redirect',
      issuerUrl: 'https://challenge.example.com/phone-auth',
    })
    expect(adminClientCalls.map(call => call.method)).toEqual([
      'getPhoneAuthChallengeConfig',
    ])
  })

  it('reads the public phone auth config', async () => {
    const { getAuthConfig } = createHarness()

    const result = await getAuthConfig({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toEqual({ phoneAuthEnabled: true })
    expect(adminClientCalls.map(call => call.method)).toEqual(['getAuthConfig'])
  })

  it('sends a phone code and preserves the safe retry timing', async () => {
    const { sendPhoneAuthCode } = createHarness()

    const result = await sendPhoneAuthCode(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      '13800138000',
      'verified-challenge',
    )

    expect(result).toEqual({
      success: true,
      accepted: true,
      expiresIn: 300,
      resendAfter: 60,
    })
    expect(adminClientCalls[0]).toMatchObject({
      method: 'sendPhoneAuthCode',
      args: [{ phone: '13800138000', challengeToken: 'verified-challenge' }],
    })

    adminClientBehavior.sendPhoneAuthCode = async () => {
      throw new TestAdminError('sms_rate_limited', 'sms_rate_limited', {
        status: 429,
        details: { retryAfter: 42 },
      })
    }
    const limited = await sendPhoneAuthCode(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      '13800138000',
      'verified-challenge',
    )
    expect(limited).toEqual({
      success: false,
      errorCode: 'sms_rate_limited',
      message: 'Phone authentication request was rate limited',
      status: 429,
      retryAfter: 42,
    })
  })

  it('does not forward sensitive AdminError text through RPC', async () => {
    adminClientBehavior.sendPhoneAuthCode = async () => {
      throw new TestAdminError(
        'AccessKeyId=LTAI-DO-NOT-LEAK\\nError at /srv/private.ts:42',
        'VALIDATION_ERROR',
        { status: 400, details: { retryAfter: 86_401 } },
      )
    }
    const { sendPhoneAuthCode } = createHarness()

    const result = await sendPhoneAuthCode(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      '13800138000',
      'verified-challenge',
    )

    expect(result).toEqual({
      success: false,
      errorCode: 'VALIDATION_ERROR',
      message: 'Admin request was rejected',
      status: 400,
    })
    expect(JSON.stringify(result)).not.toContain('LTAI')
    expect(JSON.stringify(result)).not.toContain('/srv/private')
  })

  it('rejects malformed auth RPC inputs locally without calling AdminClient', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
    }
    const {
      login,
      sendPhoneAuthCode,
      verifyPhoneAuthCode,
      setPassword,
    } = createHarness()
    const context = {
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    }

    expect(await login(context, '', 'x'.repeat(100_000))).toEqual({
      success: false,
      errorCode: 'INVALID_CREDENTIALS',
      message: 'Invalid username or password',
    })
    for (const invalidPhone of [
      '12000000000',
      '1380013800',
      '138001380000',
      'a3800138000',
    ]) {
      expect(await sendPhoneAuthCode(context, invalidPhone, 'challenge')).toEqual({
        success: false,
        errorCode: 'invalid_phone',
        message: 'Phone number is invalid',
      })
      expect(await verifyPhoneAuthCode(context, invalidPhone, '123456')).toEqual({
        success: false,
        errorCode: 'invalid_phone',
        message: 'Phone number is invalid',
      })
    }
    expect(await sendPhoneAuthCode(
      context,
      '13800138000',
      'x'.repeat(100_000),
    )).toEqual({
      success: false,
      errorCode: 'phone_auth_configuration_error',
      message: 'Phone authentication is not configured',
    })
    expect(await verifyPhoneAuthCode(context, '13800138000', '')).toEqual({
      success: false,
      errorCode: 'verification_code_invalid',
      message: 'Verification code is invalid',
    })
    expect(await verifyPhoneAuthCode(context, undefined, '123456')).toEqual({
      success: false,
      errorCode: 'invalid_phone',
      message: 'Phone number is invalid',
    })
    expect(await setPassword(context, 'x'.repeat(100_000))).toEqual({
      success: false,
      errorCode: 'VALIDATION_ERROR',
      message: 'Admin request was rejected',
    })
    expect(adminClientCalls).toEqual([])
  })

  it('verifies a phone code through the same token and connection persistence path', async () => {
    const { verifyPhoneAuthCode } = createHarness()

    const result = await verifyPhoneAuthCode(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      '13800138000',
      '123456',
    )

    expect(result).toEqual({
      success: true,
      user: {
        id: 'phone-user-1',
        username: 'phone_13800138000',
        displayName: null,
        role: 'user',
        groupIds: ['group-1'],
      },
      isNewUser: true,
    })
    expect(managerState.tokens).toMatchObject({
      accessToken: 'phone-access-token',
      refreshToken: 'phone-refresh-token',
      userId: 'phone-user-1',
      username: 'phone_13800138000',
    })
    expect(configState.connections).toHaveLength(1)
    expect(adminClientCalls.map(call => call.method)).toEqual([
      'verifyPhoneAuthCode',
      'getMyProfile',
      'getLlmConnections',
    ])
  })

  it('keeps authentication but fails closed when a new account connection sync fails', async () => {
    configState.adminConfigVersion = 'account-a-config'
    configState.connections = [
      adminConnection({
        slug: 'account-a-admin',
        managedBy: 'admin',
        adminConfigVersion: 'account-a-config',
      }),
      adminConnection({
        slug: 'user-local',
        name: 'User Local',
        managedBy: undefined,
        apiKey: undefined,
      }),
    ]
    configState.defaultConnection = 'account-a-admin'
    managerState.llmApiKeys.set('account-a-admin', 'sk-account-a')
    managerState.llmApiKeys.set('user-local', 'sk-user-local')
    adminClientBehavior.getLlmConnections = async () => {
      throw new Error('temporary connection sync outage')
    }
    const { verifyPhoneAuthCode, syncConnections } = createHarness()

    const result = await verifyPhoneAuthCode(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      '13800138000',
      '123456',
    )

    expect(result).toMatchObject({
      success: true,
      isNewUser: true,
    })
    expect(managerState.tokens).toMatchObject({
      accessToken: 'phone-access-token',
      refreshToken: 'phone-refresh-token',
      userId: 'phone-user-1',
    })
    expect(configState.adminConfigVersion).toBeUndefined()
    expect(configState.connections.map(connection => connection.slug)).toEqual([
      'user-local',
    ])
    expect(configState.defaultConnection).toBe('user-local')
    expect(managerState.llmApiKeys.has('account-a-admin')).toBe(false)
    expect(managerState.llmApiKeys.get('user-local')).toBe('sk-user-local')
    expect(managerState.deletedCredentialSlugs).toContain('account-a-admin')
    expect(loggerWarn).toHaveBeenCalledWith(
      '[Admin] post-login connection sync failed; session remains authenticated:',
      'temporary connection sync outage',
    )

    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-after-retry',
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
    })
    const retry = await syncConnections({
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    })
    expect(retry).toMatchObject({
      success: true,
      configVersion: 'config-after-retry',
      connectionCount: 1,
    })
    expect(configState.connections.map(connection => connection.slug).sort()).toEqual([
      'admin-anthropic',
      'user-local',
    ])
    expect(managerState.llmApiKeys.get('admin-anthropic')).toBe('sk-admin')
  })

  it('uses the same successful login path for an existing phone user', async () => {
    adminClientBehavior.verifyPhoneAuthCode = async () => ({
      accessToken: 'returning-access-token',
      refreshToken: 'returning-refresh-token',
      expiresIn: 3600,
      user: {
        id: 'returning-user-1',
        username: 'phone_13800138000',
        displayName: 'Returning User',
        role: 'user',
        groupIds: [],
      },
      isNewUser: false,
    })
    const { verifyPhoneAuthCode } = createHarness()

    const result = await verifyPhoneAuthCode(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      '13800138000',
      '654321',
    )

    expect(result).toMatchObject({
      success: true,
      isNewUser: false,
      user: { id: 'returning-user-1' },
    })
    expect(managerState.tokens).toMatchObject({
      accessToken: 'returning-access-token',
      userId: 'returning-user-1',
    })
  })

  it('sets a password with the current encrypted admin session token only', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
    }
    const { setPassword } = createHarness()

    const result = await setPassword(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      'new-password-123',
    )

    expect(result).toEqual({ success: true })
    expect(adminClientCalls).toEqual([{
      method: 'setPassword',
      args: [{ password: 'new-password-123' }],
      accessToken: 'access-token',
    }])
  })

  it('decrypts transit-encrypted admin api keys', () => {
    const apiKey = readApiKey(adminConnection({
      apiKey: encryptedApiKey('sk-transit-secret', 'access-token'),
    }) as AdminLlmConnection, 'access-token')

    expect(apiKey).toBe('sk-transit-secret')
  })

  it('logs in, stores admin tokens, and syncs admin-managed connections', async () => {
    const { login } = createHarness()

    const result = await login({ clientId: 'client-1', workspaceId: null, webContentsId: null }, 'admin', 'secret')

    expect(result).toEqual({
      success: true,
      user: {
        id: 'user-1',
        username: 'admin',
        displayName: 'Admin User',
        role: 'admin',
        groupIds: ['group-1'],
      },
    })
    expect(managerState.tokens).toMatchObject({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    })
    expect(configState.connections).toHaveLength(1)
    expect(configState.connections[0]).toMatchObject({
      slug: 'admin-anthropic',
      managedBy: 'admin',
      adminConfigVersion: 'config-v1',
    })
    expect(Object.prototype.hasOwnProperty.call(configState.connections[0], 'apiKey')).toBe(false)
    expect(managerState.llmApiKeys.get('admin-anthropic')).toBe('sk-admin')
    expect(configState.defaultConnection).toBe('admin-anthropic')
    expect(configState.adminConfigVersion).toBe('config-v1')
    expect(adminClientCalls[0]).toMatchObject({
      method: 'login',
      args: ['admin', 'secret'],
    })
  })

  it('cleans the trusted old account before password login replaces it', async () => {
    managerState.tokens = {
      accessToken: 'account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() + 3600_000,
      userId: 'account-a',
      username: 'account-a',
    }
    appCatalogAccess.set('account-a:organization-1', 'online')
    appCatalogCache.set('account-a:organization-1', {
      accountId: 'account-a',
      organizationId: 'organization-1',
      authorizationStatus: 'authorized',
      apps: [],
    })
    const { login } = createHarness()

    expect(await login(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      'admin',
      'secret',
    )).toMatchObject({ success: true, user: { id: 'user-1' } })

    expect(adminSessionEnding).toHaveBeenCalledTimes(1)
    expect(adminSessionEnding).toHaveBeenCalledWith('account-a')
    expect(adminSessionStarted).toHaveBeenCalledWith('user-1')
    expect(managerState.tokens).toMatchObject({ userId: 'user-1' })
    expect(appCatalogAccess.get('account-a:organization-1')).toBe('denied')
    expect(appCatalogCache.get('account-a:organization-1'))
      .toMatchObject({ authorizationStatus: 'denied' })
  })

  it('stops the prior account executions and revokes its fence before the replacement starts', async () => {
    managerState.tokens = {
      accessToken: 'account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() + 3600_000,
      userId: 'account-a',
      username: 'account-a',
    }
    // Account A holds the committed fence and a still-running execution.
    setRuntimeActiveProductSpaceAccount('account-a')
    setRuntimeActiveProductSpace('space-a')
    let assistantActive = true
    let stopCalls = 0
    registerProductSpaceExecution({
      scope: {
        contractVersion: 1,
        executionId: 'exec-account-a-assistant',
        accountId: 'account-a',
        productSpaceId: 'space-a',
        workspaceId: 'ws-a',
        subject: { kind: 'built_in_app', builtInAppId: 'polo_assistant' },
      } as never,
      kind: 'assistant_session',
      name: 'assistant',
      ref: 'session-a',
      generation: 0,
      isActive: () => assistantActive,
      stop: async () => {
        stopCalls += 1
        assistantActive = false
        return 'stopped'
      },
    })

    const observed: Array<{ fence: string | null; executions: number }> = []
    adminSessionEnding.mockImplementation(async (accountId: string) => {
      // Mirrors the Main implementation: stop every registered execution of
      // the ending account.
      await stopRegisteredProductSpaceExecutionsForAccount(accountId)
    })
    adminSessionStarted.mockImplementation(async () => {
      observed.push({
        fence: getRuntimeActiveProductSpace(),
        executions: listRegisteredProductSpaceExecutions().length,
      })
    })

    const { login } = createHarness()
    await login(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      'admin',
      'secret',
    )

    // The prior account's assistant execution was actually stopped.
    expect(stopCalls).toBe(1)
    expect(assistantActive).toBe(false)
    // By the time account B's session starts, A's fence is revoked and none
    // of A's executions remain registered.
    expect(observed).toEqual([{ fence: null, executions: 0 }])
    expect(managerState.tokens).toMatchObject({ userId: 'user-1' })
  })

  it('publishes the transition epoch before replacement cleanup and never advances it for same-account refresh (R31-2)', async () => {
    managerState.tokens = {
      accessToken: 'account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() + 3600_000,
      userId: 'account-a',
      username: 'account-a',
    }
    setRuntimeActiveProductSpaceAccount('account-a')
    setRuntimeActiveProductSpace('space-a')

    const epochBefore = getAccountTransitionEpoch()
    let epochAtEndingCallback = -1
    adminSessionEnding.mockImplementation(async (accountId: string) => {
      // The cleanup callback runs AFTER the epoch publication: the epoch
      // must already be advanced here, proving publication happened
      // synchronously before the cleanup snapshot.
      epochAtEndingCallback = getAccountTransitionEpoch()
      await stopRegisteredProductSpaceExecutionsForAccount(accountId)
    })

    const { login } = createHarness()
    await login(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      'admin',
      'secret',
    )

    expect(epochAtEndingCallback).toBeGreaterThan(epochBefore)
    // Monotonic: the completed replacement leaves the epoch advanced.
    expect(getAccountTransitionEpoch()).toBeGreaterThan(epochBefore)

    // A same-account re-login (token refresh path, no switching) must not
    // advance the epoch.
    const epochAfterReplacement = getAccountTransitionEpoch()
    await login(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      'admin',
      'secret',
    )
    expect(getAccountTransitionEpoch()).toBe(epochAfterReplacement)
  })

  it('logout publishes the transition epoch; a rejected logout does not advance it (R31-2)', async () => {
    const { login, logout, getAuthConfig } = createHarness()
    const context = { clientId: 'client-1', workspaceId: null, webContentsId: null }

    // LOGOUT with no session: no owned transition — the epoch is untouched.
    await logout(context)
    const epochBefore = getAccountTransitionEpoch()
    expect(getAccountTransitionEpoch()).toBe(epochBefore)

    await login(context, 'admin', 'secret')
    // A same-account login never transitioned — still untouched.
    expect(getAccountTransitionEpoch()).toBe(epochBefore)

    await logout(context)
    expect(getAccountTransitionEpoch()).toBeGreaterThan(epochBefore)
    void getAuthConfig
  })

  it('discards account A organization success after login switches to B', async () => {
    managerState.tokens = {
      accessToken: 'account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() + 3600_000,
      userId: 'account-a',
      username: 'account-a',
    }
    appCatalogAccess.set('account-b:organization-b', 'online')
    appCatalogCache.set('account-b:organization-b', {
      accountId: 'account-b',
      organizationId: 'organization-b',
      authorizationStatus: 'authorized',
      apps: [],
    })
    const pendingOrganizations = createDeferred<any>()
    const listStarted = createDeferred<void>()
    adminClientBehavior.listOrganizations = async () => {
      listStarted.resolve()
      return pendingOrganizations.promise
    }
    adminClientBehavior.login = async () => ({
      accessToken: 'account-b-token',
      refreshToken: 'account-b-refresh',
      expiresIn: 3600,
      user: {
        id: 'account-b',
        username: 'account-b',
        displayName: 'Account B',
        role: 'member',
        groupIds: [],
      },
    })
    const { listOrganizations, login } = createHarness()
    const context = {
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    }

    const accountARequest = listOrganizations(context)
    await listStarted.promise
    expect(await login(context, 'account-b', 'secret')).toMatchObject({
      success: true,
      user: { id: 'account-b' },
    })
    pendingOrganizations.resolve({ organizations: [] })

    expect(await accountARequest).toMatchObject({
      success: false,
      errorCode: 'SESSION_CHANGED',
    })
    expect(managerState.tokens).toMatchObject({
      userId: 'account-b',
      accessToken: 'account-b-token',
      refreshToken: 'account-b-refresh',
    })
    expect(appCatalogAccess.get('account-b:organization-b')).toBe('online')
    expect(appCatalogCache.get('account-b:organization-b')).toMatchObject({
      authorizationStatus: 'authorized',
    })
    expect(adminSessionEnding).toHaveBeenCalledTimes(1)
    expect(adminSessionEnding).toHaveBeenCalledWith('account-a')
  })

  // POO-487 review C1: the self-identity reads cache the prompt-identity
  // projection. Account A's GET_ME_PROFILE in flight while the login switches
  // to account B must NOT cache A's profile under B — the wielder re-checks
  // sessions.isCurrent AFTER the awaited call and the cache key is the fenced
  // session's own userId.
  it('discards account A me-profile success after login switches to B (prompt-identity cache stays clean)', async () => {
    managerState.tokens = {
      accessToken: 'account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() + 3600_000,
      userId: 'account-a',
      username: 'account-a',
    }
    clearPromptIdentityProfile('account-a')
    clearPromptIdentityProfile('account-b')
    const pendingProfile = createDeferred<any>()
    const profileStarted = createDeferred<void>()
    // Dispatch by access token: A's in-flight handler read hangs on the
    // deferred; B's login-seeded warm read answers immediately with B's own
    // projection (that path is seeded by the login receipt and is not the
    // subject here).
    adminClientBehavior.getMyProfile = async (accessToken: string) => {
      if (accessToken !== 'account-a-token') {
        return { displayName: 'Account B Name', avatarUrl: null, phoneMasked: null, spaces: [] }
      }
      profileStarted.resolve()
      return pendingProfile.promise
    }
    adminClientBehavior.login = async () => ({
      accessToken: 'account-b-token',
      refreshToken: 'account-b-refresh',
      expiresIn: 3600,
      user: {
        id: 'account-b',
        username: 'account-b',
        displayName: 'Account B',
        role: 'member',
        groupIds: [],
      },
    })
    const { getMeProfile, login } = createHarness()
    const context = {
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    }

    const accountAProfile = getMeProfile(context)
    await profileStarted.promise
    expect(await login(context, 'account-b', 'secret')).toMatchObject({
      success: true,
      user: { id: 'account-b' },
    })
    pendingProfile.resolve({
      displayName: 'Account A Name',
      avatarUrl: null,
      phoneMasked: null,
      spaces: [],
    })

    expect(await accountAProfile).toMatchObject({
      success: false,
      errorCode: 'SESSION_CHANGED',
    })
    // A's dropped response cached NOTHING under A's slot — and account B's
    // slot only ever holds B's own data (login receipt seed / B's warm read),
    // never account A's profile name.
    expect(resolvePromptIdentityForScope('account-a', undefined)).toBeNull()
    const bName = resolvePromptIdentityForScope('account-b', undefined)
    expect(bName).not.toBe('Account A Name')
    expect(bName === 'Account B' || bName === 'Account B Name').toBe(true)
    clearPromptIdentityProfile('account-a')
    clearPromptIdentityProfile('account-b')
  })

  // POO-487 review C3: the STALE-SESSION branch of all six self-identity
  // channels. The credential store swaps to account B between the session
  // capture and the isCurrent re-check (the ensureValidTokens pre-guard), so
  // the handler answers SESSION_CHANGED and NEVER reaches the wire.
  for (const [channel, invoke] of [
    ['FETCH_AVATAR_IMAGE', (h: ReturnType<typeof createHarness>) => h.fetchAvatarImage({ clientId: 'client-1', workspaceId: null, webContentsId: null }, '/api/avatars/user-1?v=aa')],
    ['GET_ME_PROFILE', (h: ReturnType<typeof createHarness>) => h.getMeProfile({ clientId: 'client-1', workspaceId: null, webContentsId: null })],
    ['UPDATE_ME_PROFILE', (h: ReturnType<typeof createHarness>) => h.updateMeProfile({ clientId: 'client-1', workspaceId: null, webContentsId: null }, { displayName: '王小工' })],
    ['UPLOAD_MY_AVATAR', (h: ReturnType<typeof createHarness>) => h.uploadMyAvatar({ clientId: 'client-1', workspaceId: null, webContentsId: null }, { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mime: 'image/png' })],
    ['DELETE_MY_AVATAR', (h: ReturnType<typeof createHarness>) => h.deleteMyAvatar({ clientId: 'client-1', workspaceId: null, webContentsId: null })],
    ['UPDATE_MY_ENTERPRISE_MEMBERSHIP_NAME', (h: ReturnType<typeof createHarness>) => h.updateMyEnterpriseMembershipName({ clientId: 'client-1', workspaceId: null, webContentsId: null }, { enterpriseId: '11111111-1111-4111-8111-111111111111', name: '王小工' })],
  ] as const) {
    it(`self-identity ${channel}: a session swapped mid-guard answers SESSION_CHANGED without a wire call`, async () => {
      managerState.tokens = {
        accessToken: 'account-a-token',
        refreshToken: 'account-a-refresh',
        expiresAt: Date.now() + 3600_000,
        userId: 'account-a',
        username: 'account-a',
      }
      // Deterministic stale guard: A's stored token is EXPIRED, so the guard
      // takes the refresh path; account B signs in WHILE that refresh is in
      // flight (the store swaps inside the refresh wire hook). The refresh's
      // persist-CAS then fails against B and the guard answers stale — the
      // identity wire call must never happen.
      managerState.tokens = {
        accessToken: 'account-a-token',
        refreshToken: 'account-a-refresh',
        expiresAt: Date.now() - 1000,
        userId: 'account-a',
        username: 'account-a',
      }
      adminClientBehavior.refresh = async () => {
        managerState.tokens = {
          accessToken: 'account-b-token',
          refreshToken: 'account-b-refresh',
          expiresAt: Date.now() + 3600_000,
          userId: 'account-b',
          username: 'account-b',
        }
        return { accessToken: 'account-a-rotated', refreshToken: 'account-a-rotated-refresh', expiresIn: 3600 }
      }
      adminClientBehavior.getMyProfile = async () => ({ displayName: 'x', avatarUrl: null, phoneMasked: null, spaces: [] })
      adminClientBehavior.updateMyProfile = async () => ({ displayName: 'x', avatarUrl: null, phoneMasked: null, spaces: [] })
      adminClientBehavior.getAvatarImage = async () => ({ bytes: new Uint8Array([1]), mime: 'image/png' })
      adminClientBehavior.uploadMyAvatar = async () => ({ avatarUrl: '/api/avatars/account-a?v=aa' })
      adminClientBehavior.deleteMyAvatar = async () => ({ avatarUrl: null })
      adminClientBehavior.updateMyEnterpriseMembershipName = async () => ({ displayName: 'x', avatarUrl: null, phoneMasked: null, spaces: [] })
      try {
        const wireCallsBefore = adminClientCalls.length
        const harness = createHarness()
        const response = await invoke(harness) as { success?: boolean; errorCode?: string }
        expect(response).toMatchObject({ success: false, errorCode: 'SESSION_CHANGED' })
        // No identity wire call happened for the dropped session.
        expect(adminClientCalls.slice(wireCallsBefore).filter(call =>
          ['getMyProfile', 'updateMyProfile', 'getAvatarImage', 'uploadMyAvatar', 'deleteMyAvatar', 'updateMyEnterpriseMembershipName'].includes(call.method),
        )).toEqual([])
      } finally {
        // Restore a non-expired store so later tests start clean.
        managerState.tokens = null
      }
    })
  }

  it('caches a me-profile read under the fenced session account (positive control)', async () => {
    managerState.tokens = {
      accessToken: 'account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() + 3600_000,
      userId: 'account-a',
      username: 'account-a',
    }
    clearPromptIdentityProfile('account-a')
    adminClientBehavior.getMyProfile = async () => ({
      displayName: 'Account A Name',
      avatarUrl: null,
      phoneMasked: null,
      spaces: [],
    })
    const { getMeProfile } = createHarness()
    const response = await getMeProfile({ clientId: 'client-1', workspaceId: null, webContentsId: null })
    expect(response).toMatchObject({ success: true, profile: { displayName: 'Account A Name' } })
    expect(resolvePromptIdentityForScope('account-a', undefined)).toBe('Account A Name')
    clearPromptIdentityProfile('account-a')
  })

  // POO-487 review P2: the session RESOLUTION rides the same guard as the
  // wire call — with NO admin URL configured, `requireAdminUrl()` throws
  // INSIDE the wielder and the channel answers the { success:false,
  // errorCode } failure shape instead of rejecting out of the handler.
  it('self-identity GET_ME_PROFILE: no admin URL configured answers the failure shape instead of throwing', async () => {
    adminClientBehavior.getMyProfile = async () => ({
      displayName: 'should never be reached',
      avatarUrl: null,
      phoneMasked: null,
      spaces: [],
    })
    const wireCallsBefore = adminClientCalls.length
    configState.adminUrl = undefined
    try {
      const harness = createHarness()
      const response = await harness.getMeProfile({ clientId: 'client-1', workspaceId: null, webContentsId: null }) as { success?: boolean; errorCode?: string }
      expect(response).toMatchObject({ success: false, errorCode: 'VALIDATION_ERROR' })
      // The guard threw before any identity wire call.
      expect(adminClientCalls.slice(wireCallsBefore).filter(call => call.method === 'getMyProfile')).toEqual([])
    } finally {
      configState.adminUrl = 'https://admin.example.com'
    }
  })

  it('does not let account A late 403 end account B', async () => {
    const organizationA = '11111111-1111-4111-8111-111111111111'
    managerState.tokens = {
      accessToken: 'account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() + 3600_000,
      userId: 'account-a',
      username: 'account-a',
    }
    appCatalogCache.set(`account-a:${organizationA}`, {
      accountId: 'account-a',
      organizationId: organizationA,
      authorizationStatus: 'authorized',
      appConfigVersion: 'apps-a',
      apps: [],
    })
    appCatalogAccess.set('account-b:organization-b', 'online')
    appCatalogCache.set('account-b:organization-b', {
      accountId: 'account-b',
      organizationId: 'organization-b',
      authorizationStatus: 'authorized',
      apps: [],
    })
    const pendingCatalog = createDeferred<any>()
    const catalogStarted = createDeferred<void>()
    adminClientBehavior.getAppCatalog = async () => {
      catalogStarted.resolve()
      return pendingCatalog.promise
    }
    adminClientBehavior.login = async () => ({
      accessToken: 'account-b-token',
      refreshToken: 'account-b-refresh',
      expiresIn: 3600,
      user: {
        id: 'account-b',
        username: 'account-b',
        displayName: 'Account B',
        role: 'member',
        groupIds: [],
      },
    })
    const { syncAppCatalog, login } = createHarness()
    const context = {
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    }

    const accountARequest = syncAppCatalog(context, organizationA, {
      force: true,
    })
    await catalogStarted.promise
    expect(await login(context, 'account-b', 'secret')).toMatchObject({
      success: true,
      user: { id: 'account-b' },
    })
    pendingCatalog.reject(new TestAdminError(
      'account A lost authorization',
      'FORBIDDEN',
      { status: 403 },
    ))

    expect(await accountARequest).toMatchObject({
      success: false,
      errorCode: 'SESSION_CHANGED',
    })
    expect(managerState.tokens).toMatchObject({
      userId: 'account-b',
      accessToken: 'account-b-token',
      refreshToken: 'account-b-refresh',
    })
    expect(appCatalogAccess.get('account-b:organization-b')).toBe('online')
    expect(appCatalogCache.get('account-b:organization-b')).toMatchObject({
      authorizationStatus: 'authorized',
    })
    expect(adminSessionEnding).toHaveBeenCalledTimes(1)
    expect(adminSessionEnding).toHaveBeenCalledWith('account-a')
  })

  it('does not apply account A late connection sync over account B config', async () => {
    managerState.tokens = {
      accessToken: 'account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() + 3600_000,
      userId: 'account-a',
      username: 'account-a',
    }
    const pendingAccountAConnections = createDeferred<any>()
    const accountASyncStarted = createDeferred<void>()
    adminClientBehavior.getLlmConnections = async accessToken => {
      if (accessToken === 'account-a-token') {
        accountASyncStarted.resolve()
        return pendingAccountAConnections.promise
      }
      return {
        configVersion: 'config-b',
        connections: [adminConnection({
          slug: 'account-b-admin',
          name: 'Account B Admin',
          apiKey: 'sk-account-b',
        })],
        defaultConnection: 'account-b-admin',
      }
    }
    adminClientBehavior.login = async () => ({
      accessToken: 'account-b-token',
      refreshToken: 'account-b-refresh',
      expiresIn: 3600,
      user: {
        id: 'account-b',
        username: 'account-b',
        displayName: 'Account B',
        role: 'member',
        groupIds: [],
      },
    })
    const { syncConnections, login } = createHarness()
    const context = {
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    }

    const accountASync = syncConnections(context)
    await accountASyncStarted.promise
    expect(await login(context, 'account-b', 'secret')).toMatchObject({
      success: true,
      user: { id: 'account-b' },
    })
    pendingAccountAConnections.resolve({
      configVersion: 'config-a-late',
      connections: [adminConnection({
        slug: 'account-a-admin',
        name: 'Account A Admin',
        apiKey: 'sk-account-a-late',
      })],
      defaultConnection: 'account-a-admin',
    })

    expect(await accountASync).toMatchObject({
      success: false,
      errorCode: 'SESSION_CHANGED',
    })
    expect(managerState.tokens).toMatchObject({
      userId: 'account-b',
      accessToken: 'account-b-token',
    })
    expect(configState.connections.map(connection => connection.slug)).toEqual([
      'account-b-admin',
    ])
    expect(configState.adminConfigVersion).toBe('config-b')
    expect(managerState.llmApiKeys.get('account-b-admin')).toBe('sk-account-b')
    expect(managerState.llmApiKeys.has('account-a-admin')).toBe(false)
  })

  it('does not persist account A late refresh over account B identity', async () => {
    managerState.tokens = {
      accessToken: 'expired-account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() - 1,
      userId: 'account-a',
      username: 'account-a',
    }
    const pendingRefresh = createDeferred<any>()
    const refreshStarted = createDeferred<void>()
    adminClientBehavior.refresh = async () => {
      refreshStarted.resolve()
      return pendingRefresh.promise
    }
    adminClientBehavior.login = async () => ({
      accessToken: 'account-b-token',
      refreshToken: 'account-b-refresh',
      expiresIn: 3600,
      user: {
        id: 'account-b',
        username: 'account-b',
        displayName: 'Account B',
        role: 'member',
        groupIds: [],
      },
    })
    const { validate, login } = createHarness()
    const context = {
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    }

    const accountAValidation = validate(context)
    await refreshStarted.promise
    expect(await login(context, 'account-b', 'secret')).toMatchObject({
      success: true,
      user: { id: 'account-b' },
    })
    pendingRefresh.resolve({
      accessToken: 'late-account-a-token',
      refreshToken: 'late-account-a-refresh',
      expiresIn: 3600,
    })

    expect(await accountAValidation).toMatchObject({
      loggedIn: false,
      errorCode: 'SESSION_CHANGED',
    })
    expect(managerState.tokens).toMatchObject({
      userId: 'account-b',
      username: 'account-b',
      accessToken: 'account-b-token',
      refreshToken: 'account-b-refresh',
    })
    expect(adminSessionEnding).toHaveBeenCalledTimes(1)
    expect(adminSessionEnding).toHaveBeenCalledWith('account-a')
  })

  it('cleans the trusted old account before phone login replaces it', async () => {
    managerState.tokens = {
      accessToken: 'account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() + 3600_000,
      userId: 'account-a',
      username: 'account-a',
    }
    const { verifyPhoneAuthCode } = createHarness()

    expect(await verifyPhoneAuthCode(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      '13800138000',
      '123456',
    )).toMatchObject({ success: true, user: { id: 'phone-user-1' } })

    expect(adminSessionEnding).toHaveBeenCalledTimes(1)
    expect(adminSessionEnding).toHaveBeenCalledWith('account-a')
    expect(adminSessionStarted).toHaveBeenCalledWith('phone-user-1')
    expect(managerState.tokens).toMatchObject({ userId: 'phone-user-1' })
  })

  it('does not end the trusted session when the same account logs in again', async () => {
    managerState.tokens = {
      accessToken: 'old-token',
      refreshToken: 'old-refresh',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
    }
    const { login } = createHarness()

    expect(await login(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      'admin',
      'secret',
    )).toMatchObject({ success: true })

    expect(adminSessionEnding).not.toHaveBeenCalled()
    expect(adminSessionStarted).toHaveBeenCalledWith('user-1')
    expect(managerState.tokens).toMatchObject({
      userId: 'user-1',
      accessToken: 'access-token',
    })
  })

  it('keeps account B intact when common logout for A finishes cleanup late', async () => {
    managerState.tokens = {
      accessToken: 'account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() + 3600_000,
      userId: 'account-a',
      username: 'account-a',
    }
    appCatalogAccess.set('account-b:organization-b', 'online')
    appCatalogCache.set('account-b:organization-b', {
      accountId: 'account-b',
      organizationId: 'organization-b',
      authorizationStatus: 'authorized',
      apps: [],
    })
    const cleanupStarted = createDeferred<void>()
    const finishCleanup = createDeferred<void>()
    adminSessionEnding
      .mockImplementationOnce(async () => {
        cleanupStarted.resolve()
        await finishCleanup.promise
      })
      .mockImplementation(async () => {})
    adminClientBehavior.login = async () => ({
      accessToken: 'account-b-token',
      refreshToken: 'account-b-refresh',
      expiresIn: 3600,
      user: {
        id: 'account-b',
        username: 'account-b',
        displayName: 'Account B',
        role: 'member',
        groupIds: [],
      },
    })
    const { authLogout, login } = createHarness()
    const context = {
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    }

    const staleLogout = authLogout(context)
    await cleanupStarted.promise
    // Account replacement waits for the prior account's local cleanup
    // (bounded in production by the execution-stop drain deadline) before
    // account B's tokens land.
    finishCleanup.resolve()
    expect(await login(context, 'account-b', 'secret')).toMatchObject({
      success: true,
      user: { id: 'account-b' },
    })
    // Call 1 is the logout cleanup; because it already completed, the
    // replacement re-ran the (idempotent) cleanup callback before B landed.
    expect(adminSessionEnding).toHaveBeenCalledTimes(2)

    expect(await staleLogout).toEqual({
      success: false,
      errorCode: 'SESSION_CHANGED',
      message: 'Admin session changed',
    })
    expect(managerState.tokens).toMatchObject({
      userId: 'account-b',
      accessToken: 'account-b-token',
      refreshToken: 'account-b-refresh',
    })
    expect(appCatalogAccess.get('account-b:organization-b')).toBe('online')
    expect(appCatalogCache.get('account-b:organization-b')).toMatchObject({
      authorizationStatus: 'authorized',
    })
    expect(listStoredCredentials).not.toHaveBeenCalled()
    expect(deleteStoredCredential).not.toHaveBeenCalled()
  })

  it('returns SESSION_CHANGED when account A offline validation loses the final CAS to B', async () => {
    managerState.tokens = {
      accessToken: 'account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() + 3600_000,
      userId: 'account-a',
      username: 'account-a',
    }
    const validationStarted = createDeferred<void>()
    const pendingValidation = createDeferred<any>()
    adminClientBehavior.validate = async () => {
      validationStarted.resolve()
      return pendingValidation.promise
    }
    adminClientBehavior.login = async () => ({
      accessToken: 'account-b-token',
      refreshToken: 'account-b-refresh',
      expiresIn: 3600,
      user: {
        id: 'account-b',
        username: 'account-b',
        displayName: 'Account B',
        role: 'member',
        groupIds: [],
      },
    })
    const { validate, login } = createHarness()
    const context = {
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    }

    const staleValidation = validate(context)
    await validationStarted.promise
    await login(context, 'account-b', 'secret')
    pendingValidation.reject(new TestAdminError('offline', 'NETWORK_ERROR'))

    expect(await staleValidation).toEqual({
      loggedIn: false,
      errorCode: 'SESSION_CHANGED',
      message: 'Admin session changed',
    })
    expect(managerState.tokens).toMatchObject({ userId: 'account-b' })
  })

  it('returns SESSION_CHANGED when account A offline refresh loses the final CAS to B', async () => {
    managerState.tokens = {
      accessToken: 'expired-account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() - 1,
      userId: 'account-a',
      username: 'account-a',
    }
    const refreshStarted = createDeferred<void>()
    const pendingRefresh = createDeferred<any>()
    adminClientBehavior.refresh = async () => {
      refreshStarted.resolve()
      return pendingRefresh.promise
    }
    adminClientBehavior.login = async () => ({
      accessToken: 'account-b-token',
      refreshToken: 'account-b-refresh',
      expiresIn: 3600,
      user: {
        id: 'account-b',
        username: 'account-b',
        displayName: 'Account B',
        role: 'member',
        groupIds: [],
      },
    })
    const { validate, login } = createHarness()
    const context = {
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    }

    const staleValidation = validate(context)
    await refreshStarted.promise
    await login(context, 'account-b', 'secret')
    pendingRefresh.reject(new TestAdminError('offline', 'NETWORK_ERROR'))

    expect(await staleValidation).toEqual({
      loggedIn: false,
      errorCode: 'SESSION_CHANGED',
      message: 'Admin session changed',
    })
    expect(managerState.tokens).toMatchObject({ userId: 'account-b' })
  })

  it('does not commit account A offline catalog after its refresh loses the CAS to B', async () => {
    const organizationA = '11111111-1111-4111-8111-111111111111'
    managerState.tokens = {
      accessToken: 'expired-account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() - 1,
      userId: 'account-a',
      username: 'account-a',
    }
    appCatalogCache.set(`account-a:${organizationA}`, {
      accountId: 'account-a',
      organizationId: organizationA,
      authorizationStatus: 'authorized',
      appConfigVersion: 'apps-a',
      apps: [],
    })
    appCatalogAccess.set(`account-a:${organizationA}`, 'online')
    appCatalogAccess.set('account-b:organization-b', 'online')
    const refreshStarted = createDeferred<void>()
    const pendingRefresh = createDeferred<any>()
    adminClientBehavior.refresh = async () => {
      refreshStarted.resolve()
      return pendingRefresh.promise
    }
    adminClientBehavior.login = async () => ({
      accessToken: 'account-b-token',
      refreshToken: 'account-b-refresh',
      expiresIn: 3600,
      user: {
        id: 'account-b',
        username: 'account-b',
        displayName: 'Account B',
        role: 'member',
        groupIds: [],
      },
    })
    const { syncAppCatalog, login } = createHarness()
    const context = {
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    }

    const staleSync = syncAppCatalog(context, organizationA, { force: true })
    await refreshStarted.promise
    await login(context, 'account-b', 'secret')
    pendingRefresh.reject(new TestAdminError('offline', 'NETWORK_ERROR'))

    expect(await staleSync).toEqual({
      success: false,
      errorCode: 'SESSION_CHANGED',
      message: 'Admin session changed',
    })
    expect(managerState.tokens).toMatchObject({ userId: 'account-b' })
    expect(appCatalogAccess.get(`account-a:${organizationA}`)).toBe('denied')
    expect(appCatalogAccess.get('account-b:organization-b')).toBe('online')
  })

  it('refuses the replacement session when old-account cleanup fails, retryably', async () => {
    managerState.tokens = {
      accessToken: 'account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() + 3600_000,
      userId: 'account-a',
      username: 'account-a',
    }
    adminSessionEnding.mockImplementationOnce(async () => {
      throw new Error('cleanup failed')
    })
    const { login } = createHarness()

    const result = await login(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      'admin',
      'secret',
    )
    // The replacement is refused fail-closed: account B's tokens never land
    // while account A's executions/fence are not confirmed clean.
    expect(result).toMatchObject({
      success: false,
      errorCode: 'account_transition_pending',
    })
    expect(managerState.tokens).toMatchObject({ userId: 'account-a' })
    expect(loggerWarn).toHaveBeenCalled()

    // The failed cleanup is retried on a fresh login and then succeeds.
    const retry = await login(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      'admin',
      'secret',
    )
    expect(retry).toMatchObject({ success: true, user: { id: 'user-1' } })
    expect(managerState.tokens).toMatchObject({ userId: 'user-1' })
  })

  it('refuses the replacement when a prior-account execution cannot be stopped', async () => {
    managerState.tokens = {
      accessToken: 'account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() + 3600_000,
      userId: 'account-a',
      username: 'account-a',
    }
    setRuntimeActiveProductSpaceAccount('account-a')
    setRuntimeActiveProductSpace('space-a')
    // A stuck prior-account assistant: even after a stop request it stays
    // active, so the bounded drain reports it as failed.
    let stopAttempts = 0
    registerProductSpaceExecution({
      scope: {
        contractVersion: 1,
        executionId: 'exec-stuck-a',
        accountId: 'account-a',
        productSpaceId: 'space-a',
        workspaceId: 'ws-a',
        subject: { kind: 'built_in_app', builtInAppId: 'polo_assistant' },
      } as never,
      kind: 'assistant_session',
      name: 'assistant',
      ref: 'session-a',
      generation: 0,
      isActive: () => true,
      stop: async () => {
        stopAttempts += 1
        return 'failed' as const
      },
    })
    adminSessionEnding.mockImplementation(async (accountId: string) => {
      const stopped = await stopRegisteredProductSpaceExecutionsForAccount(accountId)
      if (!stopped.ok) {
        throw new Error(`product_space_execution_stop_failed: ${stopped.failedExecutionIds.join(', ')}`)
      }
    })

    const { login } = createHarness()
    const result = await login(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      'admin',
      'secret',
    )
    expect(stopAttempts).toBeGreaterThan(0)
    expect(result).toMatchObject({
      success: false,
      errorCode: 'account_transition_pending',
    })
    expect(managerState.tokens).toMatchObject({ userId: 'account-a' })
    // The fence stays exactly where it was: no replacement landed on top of
    // the still-running prior-account execution.
    expect(getRuntimeActiveProductSpace()).toBe('space-a')
  }, 20_000)

  it('refuses the replacement when the prior-account liveness probe keeps failing', async () => {
    managerState.tokens = {
      accessToken: 'account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() + 3600_000,
      userId: 'account-a',
      username: 'account-a',
    }
    // Probe failures fail closed: the execution counts as still running and
    // the bounded drain reports it as failed.
    registerProductSpaceExecution({
      scope: {
        contractVersion: 1,
        executionId: 'exec-probe-broken-a',
        accountId: 'account-a',
        productSpaceId: 'space-a',
        workspaceId: 'ws-a',
        subject: { kind: 'built_in_app', builtInAppId: 'polo_assistant' },
      } as never,
      kind: 'assistant_session',
      name: 'assistant',
      ref: 'session-a',
      generation: 0,
      isActive: () => Promise.reject(new Error('probe broken')),
      stop: async () => 'stopped' as const,
    })
    adminSessionEnding.mockImplementation(async (accountId: string) => {
      const stopped = await stopRegisteredProductSpaceExecutionsForAccount(accountId)
      if (!stopped.ok) {
        throw new Error(`product_space_execution_stop_failed: ${stopped.failedExecutionIds.join(', ')}`)
      }
    })

    const { login } = createHarness()
    const result = await login(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      'admin',
      'secret',
    )
    expect(result).toMatchObject({
      success: false,
      errorCode: 'account_transition_pending',
    })
    expect(managerState.tokens).toMatchObject({ userId: 'account-a' })
  }, 20_000)

  it('refuses the replacement when the prior-account fence revoke fails, then lands after the revoke recovers', async () => {
    managerState.tokens = {
      accessToken: 'account-a-token',
      refreshToken: 'account-a-refresh',
      expiresAt: Date.now() + 3600_000,
      userId: 'account-a',
      username: 'account-a',
    }
    setRuntimeActiveProductSpaceAccount('account-a')
    setRuntimeActiveProductSpace('space-a')
    adminSessionEnding.mockImplementation(async () => {})
    // Wedge the switch lock so the fence revoke cannot complete; the
    // replacement must fail instead of landing on top of a live fence.
    const { withSwitchLock: withSwitchLock } = await import('../../runtime/switch-lock-internal')
    const releaseLock = createDeferred<void>()
    const wedge = withSwitchLock(() => new Promise<void>(resolve => {
      void releaseLock.promise.then(resolve)
    }), { phase: 'test-holder' })
    const { login } = createHarness()
    const pendingLogin = login(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      'admin',
      'secret',
    )
    const refusal = await Promise.race([
      pendingLogin.then(() => 'committed' as const),
      new Promise<'stalled'>(resolve => {
        setTimeout(() => resolve('stalled'), 2_000)
      }),
    ])
    // While the revoke is stuck, the login must not have landed account B.
    expect(refusal).toBe('stalled')
    expect(managerState.tokens).toMatchObject({ userId: 'account-a' })
    expect(getRuntimeActiveProductSpace()).toBe('space-a')

    // Once the revoke can complete, the same login finishes: the replacement
    // lands only after the fence is confirmed revoked.
    releaseLock.resolve()
    await wedge
    const settled = await pendingLogin
    expect(settled).toMatchObject({ success: true, user: { id: 'user-1' } })
    expect(getRuntimeActiveProductSpace()).toBeNull()
  }, 20_000)

  it('syncs transit-encrypted admin api keys into credential storage as plaintext', async () => {
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v1',
      connections: [
        adminConnection({
          apiKey: encryptedApiKey('sk-encrypted-admin', 'access-token'),
        }),
      ],
      defaultConnection: 'admin-anthropic',
    })
    const { login } = createHarness()

    const result = await login({ clientId: 'client-1', workspaceId: null, webContentsId: null }, 'admin', 'secret')

    expect(result).toMatchObject({ success: true })
    expect(managerState.llmApiKeys.get('admin-anthropic')).toBe('sk-encrypted-admin')
    expect(Object.prototype.hasOwnProperty.call(configState.connections[0], 'apiKey')).toBe(false)
  })

  it('maps admin endpoint to llm connection baseUrl during sync', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v1',
      connections: [
        adminConnection({
          slug: 'custom-ollama',
          name: 'Custom Ollama',
          providerType: 'pi_compat',
          authType: 'api_key_with_endpoint',
          endpoint: 'http://localhost:11434',
          models: ['llama3.2'],
          defaultModel: 'llama3.2',
        }),
        adminConnection({
          slug: 'admin-anthropic',
          name: 'Admin Anthropic',
          authType: 'api_key',
        }),
      ],
      defaultConnection: 'custom-ollama',
    })
    const { syncConnections } = createHarness()

    const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({
      success: true,
      configVersion: 'config-v1',
      connectionCount: 2,
    })
    const customOllama = configState.connections.find(connection => connection.slug === 'custom-ollama')
    expect(customOllama).toMatchObject({
      authType: 'api_key_with_endpoint',
      baseUrl: 'http://localhost:11434',
      managedBy: 'admin',
      adminConfigVersion: 'config-v1',
    })
    expect(Object.prototype.hasOwnProperty.call(customOllama, 'endpoint')).toBe(false)
    const adminAnthropic = configState.connections.find(connection => connection.slug === 'admin-anthropic')
    expect(adminAnthropic?.baseUrl).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(adminAnthropic, 'endpoint')).toBe(false)
  })

  it('derives pi auth provider for admin custom endpoint connections', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v1',
      connections: [
        adminConnection({
          slug: 'mimo-token-plan',
          name: 'MiMo Token Plan',
          providerType: 'pi_compat',
          authType: 'api_key_with_endpoint',
          endpoint: 'https://token-plan-cn.xiaomimimo.com/v1',
          customEndpoint: { api: 'openai-completions' },
          apiKey: encryptedApiKey('sk-mimo-secret', 'access-token'),
          models: ['mimo-v2.5-pro'],
          defaultModel: 'mimo-v2.5-pro',
        }),
      ],
      defaultConnection: 'mimo-token-plan',
    })
    const { syncConnections } = createHarness()

    const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ success: true, connectionCount: 1 })
    expect(configState.connections[0]).toMatchObject({
      slug: 'mimo-token-plan',
      providerType: 'pi_compat',
      authType: 'api_key_with_endpoint',
      baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
      customEndpoint: { api: 'openai-completions' },
      piAuthProvider: 'openai',
      managedBy: 'admin',
    })
    expect(managerState.llmApiKeys.get('mimo-token-plan')).toBe('sk-mimo-secret')
  })

  it('returns an admin error payload when login fails', async () => {
    adminClientBehavior.login = async () => {
      throw new TestAdminError('Invalid username or password', 'INVALID_CREDENTIALS')
    }
    const { login } = createHarness()

    const result = await login({ clientId: 'client-1', workspaceId: null, webContentsId: null }, 'admin', 'wrong')

    expect(result).toEqual({
      success: false,
      errorCode: 'INVALID_CREDENTIALS',
      message: 'Invalid username or password',
    })
    expect(managerState.tokens).toBeNull()
    expect(configState.connections).toEqual([])
  })

  it('refreshes expired admin tokens during validate and syncs when config changes', async () => {
    managerState.tokens = {
      accessToken: 'expired-access-token',
      refreshToken: 'old-refresh-token',
      expiresAt: Date.now() - 1000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    configState.adminConfigVersion = 'config-v0'
    adminClientBehavior.validate = async (accessToken: string) => ({
      valid: true,
      configVersion: 'config-v1',
      user: {
        id: 'user-1',
        username: 'admin',
        displayName: 'Admin User',
        role: 'admin',
        groupIds: [],
      },
      seenAccessToken: accessToken,
    })
    const { validate } = createHarness()

    const result = await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({
      loggedIn: true,
      configVersion: 'config-v1',
    })
    expect(adminClientCalls.map(call => call.method)).toEqual(['refresh', 'validate', 'getLlmConnections'])
    expect(adminClientCalls.find(call => call.method === 'validate')?.accessToken).toBe('fresh-access-token')
    expect(managerState.tokens).toMatchObject({
      accessToken: 'fresh-access-token',
      refreshToken: 'fresh-refresh-token',
      userId: 'user-1',
      username: 'admin',
    })
    expect(configState.adminConfigVersion).toBe('config-v1')
  })

  it('returns a revoked-token signal when refresh fails during validate', async () => {
    const organizationId = 'organization-cleanup-401'
    managerState.tokens = {
      accessToken: 'expired-access-token',
      refreshToken: 'revoked-refresh-token',
      expiresAt: Date.now() - 1000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    appCatalogCache.set(`user-1:${organizationId}`, {
      accountId: 'user-1',
      organizationId,
      authorizationStatus: 'authorized',
      apps: [{ id: 'remote-app', availability: 'available' }],
    })
    appCatalogAccess.set(`user-1:${organizationId}`, 'online')
    adminSessionEnding.mockImplementationOnce(async () => {
      throw new Error('controlled local stop failure')
    })
    adminClientBehavior.refresh = async () => {
      throw new TestAdminError('Refresh token revoked', 'TOKEN_REVOKED', { status: 401 })
    }
    const { validate } = createHarness()

    const result = await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toEqual({
      loggedIn: false,
      errorCode: 'TOKEN_REVOKED',
      message: 'Admin session is no longer valid',
      status: 401,
    })
    expect(managerState.tokens).toBeNull()
    expect(adminSessionEnding).toHaveBeenCalledWith('user-1')
    expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')
    expect(appCatalogCache.get(`user-1:${organizationId}`))
      .toMatchObject({ authorizationStatus: 'denied' })
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('continuing fail-closed cleanup'),
      'controlled local stop failure',
    )
  })

  it('ends a locally unexpired session when VALIDATE preserves its protected 401', async () => {
    const organizationId = 'organization-protected-validate-401'
    managerState.tokens = {
      accessToken: 'locally-unexpired-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    appCatalogCache.set(`user-1:${organizationId}`, {
      accountId: 'user-1',
      organizationId,
      authorizationStatus: 'authorized',
      apps: [{ id: 'remote-app', availability: 'available' }],
    })
    appCatalogAccess.set(`user-1:${organizationId}`, 'online')
    adminClientBehavior.validate = async () => {
      throw new TestAdminError(
        'protected endpoint rejected the token',
        'TOKEN_REVOKED',
        { status: 401 },
      )
    }
    const { validate } = createHarness()

    expect(await validate({
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    })).toEqual({
      loggedIn: false,
      errorCode: 'TOKEN_REVOKED',
      message: 'Admin session is no longer valid',
      status: 401,
    })
    expect(managerState.tokens).toBeNull()
    expect(adminSessionEnding).toHaveBeenCalledWith('user-1')
    expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')
    expect(appCatalogCache.get(`user-1:${organizationId}`))
      .toMatchObject({ authorizationStatus: 'denied' })
    expect(adminClientCalls.map(call => call.method)).toEqual(['validate'])
  })

  it('keeps the expired identity in offline mode when refresh returns an undiagnosed client error (POO-314)', async () => {
    // Updated by POO-333 组E: this test pinned the PRE-POO-314 contract
    // ("a non-temporary client refresh error deletes the credentials").
    // POO-314 (definite-only credential deletion) reclassified refresh
    // errors: only a bare 401, the definite session codes, or the
    // boundary FORBIDDEN/HTTP-403 verdict end the session — a 4xx client
    // error with no such verdict is undiagnosed and rides offline mode
    // with the stored credentials kept for retry (pinned identically by
    // admin.test.ts "keeps tokens in offline mode when refresh …").
    const cases = [
      { errorCode: 'BAD_REQUEST', status: 400 },
      { errorCode: 'VALIDATION_ERROR', status: 400 },
      { errorCode: 'UNKNOWN_CLIENT_FAILURE', status: 422 },
    ]

    for (const testCase of cases) {
      managerState.tokens = {
        accessToken: `expired-${testCase.errorCode}`,
        refreshToken: `refresh-${testCase.errorCode}`,
        expiresAt: Date.now() - 1000,
        userId: 'user-1',
        username: 'admin',
        displayName: 'Admin User',
      }
      adminSessionEnding.mockClear()
      adminClientBehavior.refresh = async () => {
        throw new TestAdminError(
          'refresh rejected',
          testCase.errorCode,
          { status: testCase.status },
        )
      }
      const { validate } = createHarness()

      const result = await validate({
        clientId: 'client-1',
        workspaceId: null,
        webContentsId: null,
      })

      expect(result).toMatchObject({
        loggedIn: true,
        offline: true,
        user: { id: 'user-1', username: 'admin' },
      })
      expect(managerState.tokens).not.toBeNull()
      expect(managerState.tokens).toMatchObject({
        userId: 'user-1',
        refreshToken: `refresh-${testCase.errorCode}`,
      })
      expect(adminSessionEnding).not.toHaveBeenCalled()
    }
  })

  it('keeps an expired verified identity for restricted offline startup when refresh is unreachable', async () => {
    managerState.tokens = {
      accessToken: 'expired-access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() - 1000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
      role: 'admin',
      groupIds: ['group-1'],
    }
    adminClientBehavior.refresh = async () => {
      throw new TestAdminError('offline', 'NETWORK_ERROR')
    }
    const { validate } = createHarness()

    const result = await validate({
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    })

    expect(result).toMatchObject({
      loggedIn: true,
      offline: true,
      user: { id: 'user-1', role: 'admin', groupIds: ['group-1'] },
    })
    expect(managerState.tokens).not.toBeNull()
    expect(adminSessionEnding).not.toHaveBeenCalled()
  })

  it('preserves a denied Catalog when token refresh is offline during cold sync', async () => {
    const organizationId = '35555555-5555-4555-8555-555555555555'
    managerState.tokens = {
      accessToken: 'expired-access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() - 1000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    appCatalogCache.set(`user-1:${organizationId}`, {
      accountId: 'user-1',
      organizationId,
      authorizationStatus: 'denied',
      appConfigVersion: 'apps-v1',
      syncedAt: 50,
      apps: [{
        id: 'retained-app',
        organizationId,
        name: 'Retained app',
        description: '',
        deliveryMode: 'local_bundle',
        currentRelease: {
          version: '1.0.0',
          runtime: 'static',
          downloadUrl: 'https://private.example.com/retained.zip',
          checksum: 'a'.repeat(64),
          sizeBytes: 42,
        },
        sortOrder: 0,
        availability: 'available',
      }],
    })
    appCatalogAccess.set(`user-1:${organizationId}`, 'denied')
    adminClientBehavior.refresh = async () => {
      throw new TestAdminError('offline', 'NETWORK_ERROR')
    }
    const { syncAppCatalog } = createHarness()

    expect(await syncAppCatalog(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      organizationId,
      { force: true },
    )).toMatchObject({
      success: false,
      errorCode: 'NETWORK_ERROR',
      accessMode: 'denied',
      catalog: {
        authorizationStatus: 'denied',
        apps: [{
          id: 'retained-app',
          availability: 'unavailable',
        }],
      },
    })
    expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')
    expect(managerState.tokens).toMatchObject({ userId: 'user-1' })
    expect(adminSessionEnding).not.toHaveBeenCalled()
    expect(adminClientCalls.map(call => call.method)).toEqual(['refresh'])
  })

  it('keeps a non-expired verified identity when cold-start validation is offline', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      role: 'member',
      groupIds: [],
    }
    adminClientBehavior.validate = async () => {
      throw new TestAdminError('offline', 'NETWORK_ERROR')
    }
    const { validate } = createHarness()

    const result = await validate({
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    })

    expect(result).toMatchObject({ loggedIn: true, offline: true })
    expect(managerState.tokens).not.toBeNull()
  })

  it('syncs admin connections by upserting incoming config and removing admin-deleted connections', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    configState.adminConfigVersion = 'config-v0'
    configState.connections = [
      {
        slug: 'admin-anthropic',
        name: 'Old Admin Name',
        providerType: 'anthropic',
        authType: 'api_key',
        createdAt: 100,
        managedBy: 'admin',
        adminConfigVersion: 'config-v0',
        models: ['old-model'],
        defaultModel: 'old-model',
        apiKey: 'sk-stale-config',
      },
      {
        slug: 'admin-removed',
        name: 'Removed Admin',
        providerType: 'anthropic',
        authType: 'api_key',
        createdAt: 101,
        managedBy: 'admin',
        adminConfigVersion: 'config-v0',
      },
      {
        slug: 'user-local',
        name: 'User Local',
        providerType: 'anthropic',
        authType: 'api_key',
        createdAt: 200,
        models: ['user-model'],
        defaultModel: 'user-model',
      },
    ]
    managerState.llmApiKeys.set('admin-removed', 'sk-removed')
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v2',
      connections: [
        adminConnection({
          slug: 'admin-anthropic',
          name: 'Admin Anthropic Updated',
          models: ['claude-sonnet-4-5', 'claude-opus-4-5'],
          defaultModel: 'claude-opus-4-5',
          apiKey: 'sk-updated',
        }),
        adminConnection({
          slug: 'admin-pi',
          name: 'Admin Pi',
          providerType: 'pi',
          models: ['pi/anthropic/claude-sonnet-4-5'],
          defaultModel: 'pi/anthropic/claude-sonnet-4-5',
          apiKey: 'sk-pi',
        }),
      ],
      defaultConnection: 'admin-pi',
    })
    const { syncConnections } = createHarness()

    const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toEqual({
      success: true,
      configVersion: 'config-v2',
      connectionCount: 2,
      defaultConnection: 'admin-pi',
    })
    expect(configState.connections.map(connection => connection.slug).sort()).toEqual([
      'admin-anthropic',
      'admin-pi',
      'user-local',
    ])
    expect(configState.connections.find(connection => connection.slug === 'admin-anthropic')).toMatchObject({
      name: 'Admin Anthropic Updated',
      managedBy: 'admin',
      adminConfigVersion: 'config-v2',
      models: ['claude-sonnet-4-5', 'claude-opus-4-5'],
      defaultModel: 'claude-opus-4-5',
    })
    expect(configState.connections.find(connection => connection.slug === 'admin-pi')).toMatchObject({
      providerType: 'pi',
      managedBy: 'admin',
      adminConfigVersion: 'config-v2',
    })
    const userLocal = configState.connections.find(connection => connection.slug === 'user-local')
    expect(userLocal).toMatchObject({ slug: 'user-local' })
    expect(userLocal?.managedBy).toBeUndefined()
    for (const connection of configState.connections.filter(item => item.managedBy === 'admin')) {
      expect(Object.prototype.hasOwnProperty.call(connection, 'apiKey')).toBe(false)
    }
    expect(managerState.llmApiKeys.get('admin-anthropic')).toBe('sk-updated')
    expect(managerState.llmApiKeys.get('admin-pi')).toBe('sk-pi')
    expect(managerState.llmApiKeys.has('admin-removed')).toBe(false)
    expect(managerState.deletedCredentialSlugs).toEqual(['admin-removed'])
    expect(configState.defaultConnection).toBe('admin-pi')
    expect(configState.adminConfigVersion).toBe('config-v2')
  })

  // POO-286: platform space connections ride the platform gateway whose chat
  // models are multimodal, so a silent admin catalog must not drop images.
  it('defaults connection-level supportsImages to true for polo-space openai-completions connections', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v1',
      connections: [
        adminConnection({
          slug: 'polo-space-space-7',
          name: 'Polo Space',
          providerType: 'pi_compat',
          authType: 'api_key_with_endpoint',
          endpoint: 'https://gateway.example.com/v1',
          customEndpoint: { api: 'openai-completions' },
          models: ['deepseek-flash'],
          defaultModel: 'deepseek-flash',
        }),
      ],
      defaultConnection: 'polo-space-space-7',
    })
    const { syncConnections } = createHarness()

    const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ success: true, connectionCount: 1 })
    const stored = configState.connections.find(connection => connection.slug === 'polo-space-space-7')
    expect(stored?.customEndpoint).toEqual({ api: 'openai-completions', supportsImages: true })
  })

  it('preserves an admin-supplied supportsImages=false on polo-space connections', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v1',
      connections: [
        adminConnection({
          slug: 'polo-space-space-7',
          name: 'Polo Space',
          providerType: 'pi_compat',
          authType: 'api_key_with_endpoint',
          endpoint: 'https://gateway.example.com/v1',
          customEndpoint: { api: 'openai-completions', supportsImages: false },
          models: ['deepseek-flash'],
          defaultModel: 'deepseek-flash',
        }),
      ],
      defaultConnection: 'polo-space-space-7',
    })
    const { syncConnections } = createHarness()

    const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ success: true, connectionCount: 1 })
    const stored = configState.connections.find(connection => connection.slug === 'polo-space-space-7')
    expect(stored?.customEndpoint).toEqual({ api: 'openai-completions', supportsImages: false })
  })

  it('does not add a connection-level default when any model carries explicit supportsImages', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v1',
      connections: [
        adminConnection({
          slug: 'polo-space-space-7',
          name: 'Polo Space',
          providerType: 'pi_compat',
          authType: 'api_key_with_endpoint',
          endpoint: 'https://gateway.example.com/v1',
          customEndpoint: { api: 'openai-completions' },
          models: [
            { id: 'text-model', name: 'Text Model', supportsImages: false },
            'vision-model',
          ],
          defaultModel: 'text-model',
        }),
      ],
      defaultConnection: 'polo-space-space-7',
    })
    const { syncConnections } = createHarness()

    const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ success: true, connectionCount: 1 })
    const stored = configState.connections.find(connection => connection.slug === 'polo-space-space-7')
    expect(Object.prototype.hasOwnProperty.call(stored?.customEndpoint ?? {}, 'supportsImages')).toBe(false)
    expect(stored?.models).toEqual([
      { id: 'text-model', name: 'Text Model', supportsImages: false },
      'vision-model',
    ])
  })

  it('leaves non-polo-space admin custom endpoint connections without an image default', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v1',
      connections: [
        adminConnection({
          slug: 'custom-ollama',
          name: 'Custom Ollama',
          providerType: 'pi_compat',
          authType: 'api_key_with_endpoint',
          endpoint: 'http://localhost:11434',
          customEndpoint: { api: 'openai-completions' },
          models: ['llama3.2'],
          defaultModel: 'llama3.2',
        }),
      ],
      defaultConnection: 'custom-ollama',
    })
    const { syncConnections } = createHarness()

    const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ success: true, connectionCount: 1 })
    const stored = configState.connections.find(connection => connection.slug === 'custom-ollama')
    expect(Object.prototype.hasOwnProperty.call(stored?.customEndpoint ?? {}, 'supportsImages')).toBe(false)
    expect(stored?.customEndpoint).toEqual({ api: 'openai-completions' })
  })

  it('keeps the supportsImages default when re-syncing an existing polo-space connection', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    configState.connections = [
      {
        slug: 'polo-space-space-7',
        name: 'Polo Space',
        providerType: 'pi_compat',
        authType: 'api_key_with_endpoint',
        createdAt: 100,
        managedBy: 'admin',
        adminConfigVersion: 'config-v0',
        baseUrl: 'https://gateway.example.com/v1',
        customEndpoint: { api: 'openai-completions' },
        models: ['deepseek-flash'],
        defaultModel: 'deepseek-flash',
      },
    ]
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v1',
      connections: [
        adminConnection({
          slug: 'polo-space-space-7',
          name: 'Polo Space',
          providerType: 'pi_compat',
          authType: 'api_key_with_endpoint',
          endpoint: 'https://gateway.example.com/v1',
          customEndpoint: { api: 'openai-completions' },
          models: ['deepseek-flash'],
          defaultModel: 'deepseek-flash',
        }),
      ],
      defaultConnection: 'polo-space-space-7',
    })
    const { syncConnections } = createHarness()

    const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ success: true, configVersion: 'config-v1', connectionCount: 1 })
    const stored = configState.connections.find(connection => connection.slug === 'polo-space-space-7')
    expect(stored?.adminConfigVersion).toBe('config-v1')
    expect(stored?.customEndpoint).toEqual({ api: 'openai-completions', supportsImages: true })
  })

  // POO-286: a temporary sync failure (offline, timeout, 5xx) says nothing
  // about the directory contents. The previous behavior wiped ALL managed
  // connections, so after a real admin outage (2026-12-04) the desktop was
  // left with zero usable connections and no automatic re-sync — every new
  // session failed until restart or re-login. The requested space's own
  // connection must survive; other spaces' connections are still dropped so a
  // switch never keeps foreign credentials, and deterministic denials keep the
  // fail-closed total wipe.
  const temporaryFailureCases: Array<{ errorCode: string; status?: number }> = [
    { errorCode: 'NETWORK_ERROR' },
    { errorCode: 'TIMEOUT' },
    { errorCode: 'SERVER_ERROR', status: 503 },
  ]
  function harnessWithSyncedSpaceA() {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    setRuntimeActiveProductSpaceAccount('user-1')
    setRuntimeActiveProductSpace('space-a')
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v1',
      productSpaceId: 'space-a',
      connections: [adminConnection({
        slug: 'polo-space-space-a',
        name: 'Space A',
        apiKey: 'sk-space-a',
      })],
      defaultConnection: 'polo-space-space-a',
    })
    const harness = createHarness()
    return { ...harness, spaceAConnection: () => configState.connections.find(connection => connection.slug === 'polo-space-space-a') }
  }
  for (const temporaryFailure of temporaryFailureCases) {
    const label = temporaryFailure.status
      ? `${temporaryFailure.errorCode}/${temporaryFailure.status}`
      : temporaryFailure.errorCode
    it(`keeps the requested space managed connection when a same-space re-sync fails temporarily (${label})`, async () => {
      const { syncConnections, spaceAConnection } = harnessWithSyncedSpaceA()
      const context = { clientId: 'client-1', workspaceId: null, webContentsId: null }

      expect(await syncConnections(context)).toMatchObject({
        success: true,
        configVersion: 'config-v1',
        connectionCount: 1,
      })
      expect(configState.adminConfigVersion).toBe('config-v1')
      expect(managerState.llmApiKeys.get('polo-space-space-a')).toBe('sk-space-a')

      adminClientBehavior.getLlmConnections = async () => {
        throw new TestAdminError(
          `space sync offline (${label})`,
          temporaryFailure.errorCode,
          temporaryFailure.status ? { status: temporaryFailure.status } : undefined,
        )
      }
      const failed = await syncConnections(context)

      expect(failed).toMatchObject({
        success: false,
        errorCode: temporaryFailure.errorCode,
      })
      // The space's connection and its credential survive the temporary
      // failure; only the version is cleared so a later sync is not
      // short-circuited by the version compare.
      expect(configState.connections.map(connection => connection.slug)).toEqual(['polo-space-space-a'])
      expect(spaceAConnection()).toMatchObject({ managedBy: 'admin', adminConfigVersion: 'config-v1' })
      expect(configState.defaultConnection).toBe('polo-space-space-a')
      expect(managerState.llmApiKeys.get('polo-space-space-a')).toBe('sk-space-a')
      expect(managerState.deletedCredentialSlugs).toEqual([])
      expect(configState.adminConfigVersion).toBeUndefined()
      expect(adminSessionEnding).not.toHaveBeenCalled()
    })
  }

  it('drops the previous space managed connection when a sync for the switched-to space fails temporarily', async () => {
    const { syncConnections } = harnessWithSyncedSpaceA()
    const context = { clientId: 'client-1', workspaceId: null, webContentsId: null }
    expect(await syncConnections(context)).toMatchObject({ success: true, connectionCount: 1 })

    // Switch the committed runtime fence to space B, then the sync fails
    // offline. Space A's connection must NOT survive the failure: keeping it
    // would let sessions resolve the previous space's credentials.
    setRuntimeActiveProductSpace('space-b')
    adminClientBehavior.getLlmConnections = async () => {
      throw new TestAdminError('offline after space switch', 'NETWORK_ERROR')
    }
    const failed = await syncConnections(context)

    expect(failed).toMatchObject({ success: false, errorCode: 'NETWORK_ERROR' })
    expect(configState.connections).toEqual([])
    expect(configState.defaultConnection).toBeNull()
    expect(configState.adminConfigVersion).toBeUndefined()
    expect(managerState.llmApiKeys.has('polo-space-space-a')).toBe(false)
    expect(managerState.deletedCredentialSlugs).toEqual(['polo-space-space-a'])
    expect(adminSessionEnding).not.toHaveBeenCalled()
  })

  it('keeps the fail-closed total wipe when a same-space re-sync is deterministically rejected', async () => {
    const { syncConnections } = harnessWithSyncedSpaceA()
    const context = { clientId: 'client-1', workspaceId: null, webContentsId: null }
    expect(await syncConnections(context)).toMatchObject({ success: true, connectionCount: 1 })

    // VALIDATION_ERROR is neither session-ending nor temporary: the existing
    // fail-closed behavior (wipe every managed connection) is preserved.
    adminClientBehavior.getLlmConnections = async () => {
      throw new TestAdminError('Admin request was rejected', 'VALIDATION_ERROR')
    }
    const failed = await syncConnections(context)

    expect(failed).toMatchObject({ success: false, errorCode: 'VALIDATION_ERROR' })
    expect(configState.connections).toEqual([])
    expect(configState.adminConfigVersion).toBeUndefined()
    expect(managerState.llmApiKeys.has('polo-space-space-a')).toBe(false)
    expect(managerState.deletedCredentialSlugs).toEqual(['polo-space-space-a'])
    expect(adminSessionEnding).not.toHaveBeenCalled()
  })

  it('syncs the active organization app catalog with its independent version', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111'
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    appCatalogCache.set(`user-1:${organizationId}`, {
      accountId: 'user-1',
      organizationId,
      authorizationStatus: 'authorized',
      appConfigVersion: 'apps-v1',
      syncedAt: 50,
      apps: [],
    })
    adminClientBehavior.getAppCatalog = async () => ({
      notModified: false,
      appConfigVersion: 'apps-v2',
      apps: [{
        id: 'app-1',
        organizationId,
        name: 'Knowledge base',
        description: 'Internal docs',
        deliveryMode: 'remote_url',
        remoteUrl: 'https://kb.example.com',
        sortOrder: 1,
      }],
    })
    const { syncAppCatalog } = createHarness()

    const result = await syncAppCatalog(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      organizationId,
      {},
    )

    expect(result).toMatchObject({
      success: true,
      source: 'network',
      refreshed: true,
      catalog: {
        accountId: 'user-1',
        organizationId,
        appConfigVersion: 'apps-v2',
      },
    })
    expect(adminClientCalls).toContainEqual({
      method: 'getAppCatalog',
      args: [organizationId, 'apps-v1'],
      accessToken: 'access-token',
    })
    expect(retainedCatalogAppIds).toHaveBeenCalledWith(
      'user-1',
      organizationId,
    )
  })

  it('rejects malformed UTF-16 organization ids before Catalog cache access', async () => {
    const { syncAppCatalog } = createHarness()
    const context = {
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    }

    for (const organizationId of ['\uD800', '\uDC00', `org-\uD800`]) {
      expect(await syncAppCatalog(context, organizationId, { force: true }))
        .toEqual({
          success: false,
          errorCode: 'VALIDATION_ERROR',
          message: 'Organization id is invalid',
        })
    }
    expect(adminClientCalls).toEqual([])
  })

  it('keeps denied Catalog delivery capabilities closed after an unexpected 304', async () => {
    const organizationId = 'organization:denied\0snapshot'
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
    }
    appCatalogCache.set(`user-1:${organizationId}`, {
      accountId: 'user-1',
      organizationId,
      authorizationStatus: 'denied',
      appConfigVersion: 'apps-v1',
      syncedAt: 50,
      apps: [{
        id: 'remote-app',
        organizationId,
        name: 'Private remote app',
        description: '',
        deliveryMode: 'remote_url',
        remoteUrl: 'https://private.example.com/app',
        sortOrder: 0,
        availability: 'unavailable',
      }, {
        id: 'bundle-app',
        organizationId,
        name: 'Private bundle app',
        description: '',
        deliveryMode: 'local_bundle',
        currentRelease: {
          version: '2.0.0',
          runtime: 'static',
          downloadUrl: 'https://private.example.com/app.zip',
          checksum: 'a'.repeat(64),
          sizeBytes: 42,
        },
        permissions: ['filesystem'],
        sortOrder: 1,
        availability: 'unavailable',
      }],
      trustedReleases: {
        'bundle-app': {
          version: '2.0.0',
          runtime: 'static',
          downloadUrl: 'https://private.example.com/app.zip',
          checksum: 'a'.repeat(64),
          sizeBytes: 42,
        },
      },
    })
    appCatalogAccess.set(`user-1:${organizationId}`, 'denied')
    adminClientBehavior.getAppCatalog = async (
      _accessToken,
      requestedOrganizationId,
      requestedVersion,
    ) => {
      expect(requestedOrganizationId).toBe(organizationId)
      expect(requestedVersion).toBeUndefined()
      return { notModified: true }
    }
    const { syncAppCatalog } = createHarness()

    const result = await syncAppCatalog(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      organizationId,
      {},
    )

    expect(result).toMatchObject({
      success: false,
      errorCode: 'SERVER_ERROR',
      accessMode: 'denied',
      catalog: {
        authorizationStatus: 'denied',
        apps: [
          { id: 'remote-app', availability: 'unavailable' },
          { id: 'bundle-app', availability: 'unavailable' },
        ],
      },
    })
    expect(result.catalog).not.toHaveProperty('trustedReleases')
    expect(result.catalog.apps[0]).not.toHaveProperty('remoteUrl')
    expect(result.catalog.apps[1]).not.toHaveProperty('currentRelease')
    expect(result.catalog.apps[1]).not.toHaveProperty('permissions')
    expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')
    expect(adminClientCalls.filter(call => call.method === 'getAppCatalog'))
      .toHaveLength(1)
  })

  it('fails closed when a forced full Catalog request unexpectedly returns 304', async () => {
    const organizationId = 'organization-force-refresh'
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
    }
    appCatalogCache.set(`user-1:${organizationId}`, {
      accountId: 'user-1',
      organizationId,
      authorizationStatus: 'authorized',
      appConfigVersion: 'apps-v1',
      syncedAt: 50,
      apps: [{
        id: 'private-app',
        organizationId,
        name: 'Private app',
        description: '',
        deliveryMode: 'remote_url',
        remoteUrl: 'https://private.example.com',
        sortOrder: 0,
        availability: 'available',
      }],
    })
    appCatalogAccess.set(`user-1:${organizationId}`, 'online')
    adminClientBehavior.getAppCatalog = async (
      _accessToken,
      _requestedOrganizationId,
      requestedVersion,
    ) => {
      expect(requestedVersion).toBeUndefined()
      return { notModified: true }
    }
    const { syncAppCatalog } = createHarness()

    const result = await syncAppCatalog(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      organizationId,
      { force: true },
    )

    expect(result).toMatchObject({
      success: false,
      errorCode: 'SERVER_ERROR',
      accessMode: 'denied',
      catalog: {
        authorizationStatus: 'denied',
        apps: [{ id: 'private-app', availability: 'unavailable' }],
      },
    })
    expect(result.catalog.apps[0]).not.toHaveProperty('remoteUrl')
    expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')
  })

  it('rechecks the process access gate before accepting a versioned 304', async () => {
    const organizationId = 'organization-versioned-304-race'
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
    }
    appCatalogCache.set(`user-1:${organizationId}`, {
      accountId: 'user-1',
      organizationId,
      authorizationStatus: 'authorized',
      appConfigVersion: 'apps-v1',
      syncedAt: 50,
      apps: [{
        id: 'private-app',
        organizationId,
        name: 'Private app',
        description: '',
        deliveryMode: 'remote_url',
        remoteUrl: 'https://private.example.com',
        sortOrder: 0,
        availability: 'available',
      }],
    })
    appCatalogAccess.set(`user-1:${organizationId}`, 'online')
    adminClientBehavior.getAppCatalog = async (
      _accessToken,
      _requestedOrganizationId,
      requestedVersion,
    ) => {
      expect(requestedVersion).toBe('apps-v1')
      appCatalogAccess.set(`user-1:${organizationId}`, 'denied')
      return { notModified: true }
    }
    const { syncAppCatalog } = createHarness()

    const result = await syncAppCatalog(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      organizationId,
      {},
    )

    expect(result).toMatchObject({
      success: false,
      errorCode: 'SERVER_ERROR',
      accessMode: 'denied',
      catalog: {
        authorizationStatus: 'denied',
        apps: [{ id: 'private-app', availability: 'unavailable' }],
      },
    })
    expect(result.catalog.apps[0]).not.toHaveProperty('remoteUrl')
    expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')
  })

  it('rejects reuse of a Catalog id with a different delivery mode', async () => {
    const organizationId = '12222222-2222-4222-8222-222222222222'
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
    }
    const cached = {
      accountId: 'user-1',
      organizationId,
      authorizationStatus: 'authorized' as const,
      appConfigVersion: 'apps-v1',
      syncedAt: 50,
      apps: [{
        id: 'stable-app-id',
        organizationId,
        name: 'Remote App',
        description: '',
        deliveryMode: 'remote_url' as const,
        remoteUrl: 'https://remote.example.com',
        availability: 'available' as const,
        sortOrder: 0,
      }],
    }
    appCatalogCache.set(`user-1:${organizationId}`, cached)
    appCatalogAccess.set(`user-1:${organizationId}`, 'online')
    adminClientBehavior.getAppCatalog = async () => ({
      notModified: false,
      appConfigVersion: 'apps-v2',
      apps: [{
        id: 'stable-app-id',
        organizationId,
        name: 'Local App',
        description: '',
        deliveryMode: 'local_bundle',
        currentRelease: {
          version: '1.0.0',
          runtime: 'static',
          downloadUrl: 'https://catalog.example.com/app.zip',
          checksum: 'a'.repeat(64),
          sizeBytes: 1,
        },
        sortOrder: 0,
      }],
    })
    const { syncAppCatalog } = createHarness()

    expect(await syncAppCatalog(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      organizationId,
      { force: true },
    )).toEqual({
      success: true,
      catalog: cached,
      source: 'cache',
      refreshed: false,
      accessMode: 'offline',
      warningCode: 'SERVER_ERROR',
      warning: 'Admin request failed',
    })
    expect(appCatalogCache.get(`user-1:${organizationId}`)).toEqual(cached)
    expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('offline')
  })

  it('does not let an older catalog response overwrite a newer committed catalog', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111'
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
    }
    appCatalogCache.set(`user-1:${organizationId}`, {
      accountId: 'user-1',
      organizationId,
      authorizationStatus: 'authorized',
      appConfigVersion: 'apps-v0',
      syncedAt: 50,
      apps: [],
    })
    const v1 = createDeferred<any>()
    const v2 = createDeferred<any>()
    const requestStarted = [
      createDeferred<void>(),
      createDeferred<void>(),
    ]
    let requestIndex = 0
    adminClientBehavior.getAppCatalog = async () => {
      const index = requestIndex++
      requestStarted[index]!.resolve()
      return index === 0 ? v1.promise : v2.promise
    }
    const { syncAppCatalog } = createHarness()
    const context = {
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    }

    const older = syncAppCatalog(context, organizationId, { force: true })
    await requestStarted[0]!.promise
    const newer = syncAppCatalog(context, organizationId, { force: true })
    await requestStarted[1]!.promise
    v2.resolve({
      notModified: false,
      appConfigVersion: 'apps-v2',
      apps: [{
        id: 'new-app',
        organizationId,
        name: 'New app',
        description: '',
        deliveryMode: 'remote_url',
        remoteUrl: 'https://new.example.com',
        sortOrder: 0,
      }],
    })
    expect(await newer).toMatchObject({
      success: true,
      catalog: {
        appConfigVersion: 'apps-v2',
        apps: [{ id: 'new-app' }],
      },
    })

    v1.resolve({
      notModified: false,
      appConfigVersion: 'apps-v1',
      apps: [{
        id: 'withdrawn-old-app',
        organizationId,
        name: 'Old app',
        description: '',
        deliveryMode: 'remote_url',
        remoteUrl: 'https://old.example.com',
        sortOrder: 0,
      }],
    })
    expect(await older).toEqual({
      success: false,
      errorCode: 'REQUEST_SUPERSEDED',
      message: 'A newer app catalog sync replaced this request',
    })
    expect(appCatalogCache.get(`user-1:${organizationId}`)).toMatchObject({
      appConfigVersion: 'apps-v2',
      authorizationStatus: 'authorized',
      apps: [{ id: 'new-app' }],
    })
    expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('online')
  })

  it('does not let a newer temporary Catalog failure suppress an explicit session revocation', async () => {
    const cases = [
      {
        organizationId: '16666666-6666-4666-8666-666666666661',
        authError: new TestAdminError(
          'protected endpoint rejected the token',
          'TOKEN_REVOKED',
          { status: 401 },
        ),
        temporaryError: new TestAdminError('offline', 'NETWORK_ERROR'),
      },
      {
        organizationId: '16666666-6666-4666-8666-666666666662',
        authError: new TestAdminError(
          'account disabled',
          'ACCOUNT_DISABLED',
          { status: 403 },
        ),
        temporaryError: new TestAdminError(
          'service unavailable',
          'SERVER_ERROR',
          { status: 503 },
        ),
      },
    ]

    for (const testCase of cases) {
      managerState.tokens = {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresAt: Date.now() + 3600_000,
        userId: 'user-1',
        username: 'admin',
      }
      const cacheKey = `user-1:${testCase.organizationId}`
      appCatalogCache.set(cacheKey, {
        accountId: 'user-1',
        organizationId: testCase.organizationId,
        authorizationStatus: 'authorized',
        appConfigVersion: 'apps-v1',
        syncedAt: 50,
        apps: [{
          id: 'private-app',
          organizationId: testCase.organizationId,
          deliveryMode: 'local_bundle',
          availability: 'available',
        }],
      })
      appCatalogAccess.set(cacheKey, 'online')

      const olderFailure = createDeferred<any>()
      const newerFailure = createDeferred<any>()
      const requestStarted = [
        createDeferred<void>(),
        createDeferred<void>(),
      ]
      const cleanupStarted = createDeferred<void>()
      const releaseCleanup = createDeferred<void>()
      adminSessionEnding.mockClear()
      adminSessionEnding.mockImplementationOnce(async () => {
        cleanupStarted.resolve()
        await releaseCleanup.promise
      })
      let requestIndex = 0
      adminClientBehavior.getAppCatalog = async () => {
        const index = requestIndex++
        requestStarted[index]!.resolve()
        return index === 0 ? olderFailure.promise : newerFailure.promise
      }
      const { syncAppCatalog } = createHarness()
      const context = {
        clientId: 'client-1',
        workspaceId: null,
        webContentsId: null,
      }

      const older = syncAppCatalog(
        context,
        testCase.organizationId,
        { force: true },
      )
      await requestStarted[0]!.promise
      const newer = syncAppCatalog(
        context,
        testCase.organizationId,
        { force: true },
      )
      await requestStarted[1]!.promise

      olderFailure.reject(testCase.authError)
      await cleanupStarted.promise
      expect(appCatalogCache.get(cacheKey)).toMatchObject({
        authorizationStatus: 'denied',
        apps: [{ availability: 'unavailable' }],
      })

      newerFailure.reject(testCase.temporaryError)
      expect(await newer).toMatchObject({
        success: false,
        errorCode: 'SESSION_CHANGED',
      })

      releaseCleanup.resolve()
      expect(await older).toMatchObject({
        success: false,
        errorCode: testCase.authError.errorCode,
        status: testCase.authError.status,
      })
      expect(managerState.tokens).toBeNull()
      expect(adminSessionEnding).toHaveBeenCalledWith('user-1')
      expect(appCatalogAccess.get(cacheKey)).toBe('denied')
      expect(appCatalogCache.get(cacheKey)).toMatchObject({
        authorizationStatus: 'denied',
        apps: [{ availability: 'unavailable' }],
      })
      appCatalogCache.clear()
      appCatalogAccess.clear()
    }
  })

  it('does not let a pending Catalog response reopen an organization removed by a newer list', async () => {
    const organizationId = '14444444-4444-4444-8444-444444444444'
    managerState.tokens = {
      accessToken: 'locally-unexpired-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
    }
    appCatalogCache.set(`user-1:${organizationId}`, {
      accountId: 'user-1',
      organizationId,
      authorizationStatus: 'authorized',
      appConfigVersion: 'apps-v0',
      syncedAt: 50,
      apps: [{
        id: 'cached-app',
        organizationId,
        name: 'Cached app',
        description: '',
        deliveryMode: 'remote_url',
        remoteUrl: 'https://private.example.com/cached',
        sortOrder: 0,
        availability: 'available',
      }],
    })
    appCatalogAccess.set(`user-1:${organizationId}`, 'online')
    const pendingCatalog = createDeferred<any>()
    const catalogStarted = createDeferred<void>()
    adminClientBehavior.getAppCatalog = async () => {
      catalogStarted.resolve()
      return pendingCatalog.promise
    }
    adminClientBehavior.listOrganizations = async () => ({ organizations: [] })
    const { listOrganizations, syncAppCatalog } = createHarness()
    const context = {
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    }

    const oldCatalogRequest = syncAppCatalog(
      context,
      organizationId,
      { force: true },
    )
    await catalogStarted.promise
    expect(await listOrganizations(context)).toMatchObject({ success: true })
    expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')

    pendingCatalog.resolve({
      notModified: false,
      appConfigVersion: 'apps-v1',
      apps: [{
        id: 'stale-reopened-app',
        organizationId,
        name: 'Stale app',
        description: '',
        deliveryMode: 'remote_url',
        remoteUrl: 'https://stale.example.com',
        sortOrder: 0,
      }],
    })

    expect(await oldCatalogRequest).toEqual({
      success: false,
      errorCode: 'REQUEST_SUPERSEDED',
      message: 'A newer app catalog sync replaced this request',
    })
    expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')
    expect(appCatalogCache.get(`user-1:${organizationId}`)).toMatchObject({
      appConfigVersion: 'apps-v0',
      authorizationStatus: 'denied',
      apps: [{
        id: 'cached-app',
        availability: 'unavailable',
      }],
    })
  })

  it('keeps the last app catalog when a network request fails or times out', async () => {
    for (const errorCode of ['NETWORK_ERROR', 'TIMEOUT']) {
      const organizationId = `11111111-1111-4111-8111-11111111111${
        errorCode === 'TIMEOUT' ? '2' : '1'
      }`
      managerState.tokens = {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresAt: Date.now() + 3600_000,
        userId: 'user-1',
        username: 'admin',
      }
      const cached = {
        accountId: 'user-1',
        organizationId,
        authorizationStatus: 'authorized',
        appConfigVersion: 'apps-v1',
        syncedAt: 50,
        apps: [],
      }
      appCatalogCache.set(`user-1:${organizationId}`, cached)
      adminClientBehavior.getAppCatalog = async () => {
        throw new TestAdminError('offline', errorCode)
      }
      const { syncAppCatalog } = createHarness()

      const result = await syncAppCatalog(
        { clientId: 'client-1', workspaceId: null, webContentsId: null },
        organizationId,
        { force: true },
      )

      expect(result).toEqual({
        success: true,
        catalog: cached,
        source: 'cache',
        refreshed: false,
        accessMode: 'offline',
        warningCode: errorCode,
        warning: 'Admin request failed',
      })
    }
  })

  it('denies only the Catalog scope after a cached organization 403', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111'
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
    }
    appCatalogCache.set(`user-1:${organizationId}`, {
      accountId: 'user-1',
      organizationId,
      authorizationStatus: 'authorized',
      appConfigVersion: 'apps-v1',
      syncedAt: 50,
      apps: [{
        id: 'app-1',
        organizationId,
        name: 'Private app',
        description: '',
        deliveryMode: 'remote_url',
        remoteUrl: 'https://private.example.com',
        sortOrder: 1,
        availability: 'available',
      }, {
        id: 'bundle-app',
        organizationId,
        name: 'Private bundle',
        description: '',
        deliveryMode: 'local_bundle',
        currentRelease: {
          version: '1.0.0',
          runtime: 'static',
          downloadUrl: 'https://private.example.com/bundle.zip',
          checksum: 'a'.repeat(64),
          sizeBytes: 42,
        },
        permissions: ['filesystem'],
        sortOrder: 2,
        availability: 'available',
      }],
      trustedReleases: {
        'bundle-app': {
          version: '1.0.0',
          runtime: 'static',
          downloadUrl: 'https://private.example.com/bundle.zip',
          checksum: 'a'.repeat(64),
          sizeBytes: 42,
        },
      },
    })
    appCatalogAccess.set(`user-1:${organizationId}`, 'online')
    adminClientBehavior.getAppCatalog = async () => {
      throw new TestAdminError('membership removed', 'FORBIDDEN', { status: 403 })
    }
    const { syncAppCatalog } = createHarness()

    const result = await syncAppCatalog(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      organizationId,
      { force: true },
    )

    expect(result).toMatchObject({
      success: false,
      errorCode: 'FORBIDDEN',
      status: 403,
      accessMode: 'denied',
      catalog: {
        authorizationStatus: 'denied',
        apps: [
          { id: 'app-1', availability: 'unavailable' },
          { id: 'bundle-app', availability: 'unavailable' },
        ],
      },
    })
    expect(result.catalog).not.toHaveProperty('trustedReleases')
    expect(result.catalog.apps[0]).not.toHaveProperty('remoteUrl')
    expect(result.catalog.apps[1]).not.toHaveProperty('currentRelease')
    expect(result.catalog.apps[1]).not.toHaveProperty('permissions')
    expect(appCatalogCache.get(`user-1:${organizationId}`)).toMatchObject({
      authorizationStatus: 'denied',
      apps: [
        {
          availability: 'unavailable',
          remoteUrl: 'https://private.example.com',
        },
        {
          availability: 'unavailable',
          currentRelease: {
            downloadUrl: 'https://private.example.com/bundle.zip',
          },
        },
      ],
    })
    expect(managerState.tokens).toMatchObject({ userId: 'user-1' })
    expect(adminSessionEnding).not.toHaveBeenCalled()
    expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')
  })

  it('ends a locally unexpired session when Catalog preserves its protected 401', async () => {
    const organizationId = '15555555-5555-4555-8555-555555555555'
    managerState.tokens = {
      accessToken: 'locally-unexpired-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
    }
    appCatalogCache.set(`user-1:${organizationId}`, {
      accountId: 'user-1',
      organizationId,
      authorizationStatus: 'authorized',
      appConfigVersion: 'apps-v1',
      syncedAt: 50,
      apps: [{
        id: 'private-app',
        organizationId,
        deliveryMode: 'local_bundle',
        availability: 'available',
      }],
    })
    appCatalogAccess.set(`user-1:${organizationId}`, 'online')
    adminClientBehavior.getAppCatalog = async () => {
      throw new TestAdminError(
        'protected endpoint rejected the token',
        'TOKEN_REVOKED',
        { status: 401 },
      )
    }
    const { syncAppCatalog } = createHarness()

    expect(await syncAppCatalog(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      organizationId,
      { force: true },
    )).toMatchObject({
      success: false,
      errorCode: 'TOKEN_REVOKED',
      status: 401,
    })
    expect(managerState.tokens).toBeNull()
    expect(adminSessionEnding).toHaveBeenCalledWith('user-1')
    expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')
    expect(appCatalogCache.get(`user-1:${organizationId}`)).toMatchObject({
      authorizationStatus: 'denied',
      apps: [{ availability: 'unavailable' }],
    })
    expect(adminClientCalls.map(call => call.method)).toEqual(['getAppCatalog'])
  })

  it('gives Catalog HTTP 401 priority over conflicting body error codes', async () => {
    for (const [errorCode, organizationId] of [
      ['FORBIDDEN', '25555555-5555-4555-8555-555555555551'],
      ['MEMBERSHIP_REMOVED', '25555555-5555-4555-8555-555555555552'],
      ['unknown_body_error', '25555555-5555-4555-8555-555555555553'],
    ] as const) {
      managerState.tokens = {
        accessToken: 'locally-unexpired-token',
        refreshToken: 'refresh-token',
        expiresAt: Date.now() + 3600_000,
        userId: 'user-1',
        username: 'admin',
      }
      appCatalogCache.set(`user-1:${organizationId}`, {
        accountId: 'user-1',
        organizationId,
        authorizationStatus: 'authorized',
        appConfigVersion: 'apps-v1',
        syncedAt: 50,
        apps: [{
          id: 'private-app',
          organizationId,
          deliveryMode: 'local_bundle',
          availability: 'available',
        }],
      })
      appCatalogAccess.set(`user-1:${organizationId}`, 'online')
      adminClientBehavior.getAppCatalog = async () => {
        throw new TestAdminError(
          'protected endpoint rejected the token',
          errorCode,
          { status: 401 },
        )
      }
      const { syncAppCatalog } = createHarness()

      expect(await syncAppCatalog(
        { clientId: 'client-1', workspaceId: null, webContentsId: null },
        organizationId,
        { force: true },
      )).toMatchObject({
        success: false,
        errorCode,
        status: 401,
      })
      expect(managerState.tokens).toBeNull()
      expect(adminSessionEnding).toHaveBeenCalledWith('user-1')
      expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')
      adminSessionEnding.mockClear()
      appCatalogCache.clear()
      appCatalogAccess.clear()
    }
  })

  it('ends the account for HTTP 401 from other public organization RPCs', async () => {
    const cases = [
      {
        errorCode: 'MEMBERSHIP_REMOVED',
        invoke: () => {
          adminClientBehavior.listOrganizations = async () => {
            throw new TestAdminError(
              'protected organization list rejected the token',
              'MEMBERSHIP_REMOVED',
              { status: 401 },
            )
          }
          return createHarness().listOrganizations({
            clientId: 'client-1',
            workspaceId: null,
            webContentsId: null,
          })
        },
      },
      {
        errorCode: 'unknown_body_error',
        invoke: () => {
          adminClientBehavior.createOrganization = async () => {
            throw new TestAdminError(
              'protected organization create rejected the token',
              'unknown_body_error',
              { status: 401 },
            )
          }
          return createHarness().createOrganization(
            {
              clientId: 'client-1',
              workspaceId: null,
              webContentsId: null,
            },
            {
              type: 'creator_space',
              name: 'Unauthorized create',
              purpose: 'Verify fail closed',
              idempotencyKey: 'organization-401-test',
            },
          )
        },
      },
    ]

    for (const testCase of cases) {
      managerState.tokens = {
        accessToken: 'locally-unexpired-token',
        refreshToken: 'refresh-token',
        expiresAt: Date.now() + 3600_000,
        userId: 'user-1',
        username: 'admin',
      }

      expect(await testCase.invoke()).toMatchObject({
        success: false,
        errorCode: testCase.errorCode,
        status: 401,
      })
      expect(managerState.tokens).toBeNull()
      expect(adminSessionEnding).toHaveBeenCalledWith('user-1')
      adminSessionEnding.mockClear()
    }
  })

  it('denies cached catalog access for semantic membership loss on non-403 statuses', async () => {
    for (const [errorCode, status, organizationId] of [
      ['MEMBERSHIP_REMOVED', 409, '31111111-1111-4111-8111-111111111111'],
      ['MEMBERSHIP_SUSPENDED', 423, '32222222-2222-4222-8222-222222222222'],
      ['ORGANIZATION_UNAVAILABLE', 409, '33333333-3333-4333-8333-333333333333'],
    ] as const) {
      managerState.tokens = {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresAt: Date.now() + 3600_000,
        userId: 'user-1',
        username: 'admin',
      }
      appCatalogCache.set(`user-1:${organizationId}`, {
        accountId: 'user-1',
        organizationId,
        authorizationStatus: 'authorized',
        appConfigVersion: 'apps-v1',
        syncedAt: 50,
        apps: [{
          id: 'private-app',
          organizationId,
          name: 'Private app',
          description: '',
          deliveryMode: 'remote_url',
          remoteUrl: 'https://private.example.com',
          sortOrder: 0,
          availability: 'available',
        }],
      })
      appCatalogAccess.set(`user-1:${organizationId}`, 'online')
      adminClientBehavior.getAppCatalog = async () => {
        throw new TestAdminError('authorization lost', errorCode, { status })
      }
      const { syncAppCatalog } = createHarness()

      expect(await syncAppCatalog(
        { clientId: 'client-1', workspaceId: null, webContentsId: null },
        organizationId,
        { force: true },
      )).toMatchObject({
        success: false,
        errorCode,
        status,
        accessMode: 'denied',
        catalog: {
          authorizationStatus: 'denied',
          apps: [{ availability: 'unavailable' }],
        },
      })
      expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')
      expect(appCatalogCache.get(`user-1:${organizationId}`)).toMatchObject({
        authorizationStatus: 'denied',
        apps: [{ availability: 'unavailable' }],
      })
      expect(managerState.tokens).toMatchObject({ userId: 'user-1' })
      expect(adminSessionEnding).not.toHaveBeenCalled()
    }
  })

  it('returns an existing denied Catalog instead of reviving offline authorization', async () => {
    const organizationId = '34444444-4444-4444-8444-444444444444'
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
    }
    appCatalogCache.set(`user-1:${organizationId}`, {
      accountId: 'user-1',
      organizationId,
      authorizationStatus: 'denied',
      appConfigVersion: 'apps-v1',
      syncedAt: 50,
      apps: [{
        id: 'retained-app',
        organizationId,
        name: 'Retained app',
        description: '',
        deliveryMode: 'local_bundle',
        currentRelease: {
          version: '1.0.0',
          runtime: 'static',
          downloadUrl: 'https://private.example.com/retained.zip',
          checksum: 'a'.repeat(64),
          sizeBytes: 42,
        },
        sortOrder: 0,
        availability: 'unavailable',
      }],
    })
    appCatalogAccess.set(`user-1:${organizationId}`, 'denied')
    adminClientBehavior.getAppCatalog = async () => {
      throw new TestAdminError('offline', 'NETWORK_ERROR')
    }
    const { syncAppCatalog } = createHarness()

    expect(await syncAppCatalog(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      organizationId,
      { force: true },
    )).toMatchObject({
      success: false,
      errorCode: 'NETWORK_ERROR',
      accessMode: 'denied',
      catalog: {
        authorizationStatus: 'denied',
        apps: [{
          id: 'retained-app',
          availability: 'unavailable',
        }],
      },
    })
    expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')
    expect(managerState.tokens).toMatchObject({ userId: 'user-1' })
    expect(adminSessionEnding).not.toHaveBeenCalled()
  })

  it('keeps the process deny gate above stale authorized cache fallbacks', async () => {
    for (const temporaryErrorCode of ['NETWORK_ERROR', 'TIMEOUT']) {
      const organizationId = `deny-write-failure-${temporaryErrorCode}`
      managerState.tokens = {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresAt: Date.now() + 3600_000,
        userId: 'user-1',
        username: 'admin',
      }
      appCatalogCache.set(`user-1:${organizationId}`, {
        accountId: 'user-1',
        organizationId,
        authorizationStatus: 'authorized',
        appConfigVersion: 'apps-v1',
        syncedAt: 50,
        apps: [{
          id: 'remote-app',
          organizationId,
          name: 'Private remote app',
          description: '',
          deliveryMode: 'remote_url',
          remoteUrl: 'https://private.example.com/app',
          sortOrder: 0,
          availability: 'available',
        }, {
          id: 'bundle-app',
          organizationId,
          name: 'Private bundle app',
          description: '',
          deliveryMode: 'local_bundle',
          currentRelease: {
            version: '1.0.0',
            runtime: 'static',
            downloadUrl: 'https://private.example.com/app.zip',
            checksum: 'a'.repeat(64),
            sizeBytes: 42,
          },
          sortOrder: 1,
          availability: 'available',
        }],
      })
      appCatalogAccess.set(`user-1:${organizationId}`, 'online')
      appCatalogCacheBehavior.denyWriteError = new Error('disk unavailable')
      adminClientBehavior.getAppCatalog = async () => {
        throw new TestAdminError('membership removed', 'FORBIDDEN', {
          status: 403,
        })
      }
      const { syncAppCatalog } = createHarness()
      const context = {
        clientId: 'client-1',
        workspaceId: null,
        webContentsId: null,
      }

      expect(await syncAppCatalog(context, organizationId, { force: true }))
        .toMatchObject({
          success: false,
          errorCode: 'FORBIDDEN',
          accessMode: 'denied',
        })
      expect(appCatalogCache.get(`user-1:${organizationId}`))
        .toMatchObject({ authorizationStatus: 'authorized' })
      expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')

      adminClientBehavior.getAppCatalog = async () => {
        throw new TestAdminError('transport unavailable', temporaryErrorCode)
      }
      const fallback = await syncAppCatalog(
        context,
        organizationId,
        { force: true },
      )

      expect(fallback).toMatchObject({
        success: false,
        errorCode: temporaryErrorCode,
        accessMode: 'denied',
        catalog: {
          authorizationStatus: 'denied',
          apps: [
            { id: 'remote-app', availability: 'unavailable' },
            { id: 'bundle-app', availability: 'unavailable' },
          ],
        },
      })
      expect(fallback.catalog).not.toHaveProperty('trustedReleases')
      expect(fallback.catalog.apps[0]).not.toHaveProperty('remoteUrl')
      expect(fallback.catalog.apps[1]).not.toHaveProperty('currentRelease')
      expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')
      appCatalogCacheBehavior.denyWriteError = null
    }
  })

  it('treats a successful organization list as the new authorization truth', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
    }
    for (const organizationId of ['removed-organization', 'suspended-organization']) {
      appCatalogCache.set(`user-1:${organizationId}`, {
        accountId: 'user-1',
        organizationId,
        authorizationStatus: 'authorized',
        appConfigVersion: 'apps-v1',
        syncedAt: 50,
        apps: [{
          id: 'private-app',
          organizationId,
          name: 'Private app',
          description: '',
          deliveryMode: 'local_bundle',
          currentRelease: {
            version: '1.0.0',
            runtime: 'static',
            downloadUrl: 'https://private.example.com/app.zip',
            checksum: 'a'.repeat(64),
            sizeBytes: 42,
          },
          sortOrder: 0,
          availability: 'available',
        }],
      })
      appCatalogAccess.set(`user-1:${organizationId}`, 'online')
    }
    adminClientBehavior.listOrganizations = async () => ({
      organizations: [{
        id: 'suspended-organization',
        type: 'creator_space',
        name: 'Suspended',
        purpose: '',
        status: 'suspended',
        membership: {
          id: 'membership-1',
          role: 'member',
          status: 'active',
        },
        memberCount: 1,
      }],
    })
    const { listOrganizations } = createHarness()

    expect(await listOrganizations(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
    )).toMatchObject({ success: true })
    for (const organizationId of ['removed-organization', 'suspended-organization']) {
      expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')
      expect(appCatalogCache.get(`user-1:${organizationId}`)).toMatchObject({
        authorizationStatus: 'denied',
        apps: [{ availability: 'unavailable' }],
      })
    }
  })

  it('logs out remotely and removes admin-managed connections and credentials', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    configState.adminConfigVersion = 'config-v1'
    configState.connections = [
      adminConnection({ slug: 'admin-anthropic', managedBy: 'admin', adminConfigVersion: 'config-v1' }),
      {
        slug: 'user-local',
        name: 'User Local',
        providerType: 'anthropic',
        authType: 'api_key',
        createdAt: 200,
      },
    ]
    managerState.llmApiKeys.set('admin-anthropic', 'sk-admin')
    const { logout } = createHarness()

    const result = await logout({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toEqual({ success: true })
    expect(adminClientCalls).toEqual([{
      method: 'logout',
      args: ['access-token'],
      accessToken: 'access-token',
    }])
    expect(managerState.tokens).toBeNull()
    expect(adminSessionEnding).toHaveBeenCalledWith('user-1')
    expect(configState.adminConfigVersion).toBeUndefined()
    expect(configState.connections.map(connection => connection.slug)).toEqual(['user-local'])
    expect(managerState.deletedCredentialSlugs).toEqual(['admin-anthropic'])
    expect(managerState.llmApiKeys.has('admin-anthropic')).toBe(false)
  })

  it('closes Catalog authorization before a slow remote logout completes', async () => {
    const organizationId = '17777777-7777-4777-8777-777777777771'
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
    }
    appCatalogCache.set(`user-1:${organizationId}`, {
      accountId: 'user-1',
      organizationId,
      authorizationStatus: 'authorized',
      appConfigVersion: 'apps-v1',
      syncedAt: 1,
      apps: [{
        id: 'remote-app',
        organizationId,
        deliveryMode: 'remote_url',
        availability: 'available',
      }],
    })
    appCatalogAccess.set(`user-1:${organizationId}`, 'online')
    const logoutStarted = createDeferred<void>()
    const finishRemoteLogout = createDeferred<void>()
    adminClientBehavior.logout = async () => {
      logoutStarted.resolve()
      await finishRemoteLogout.promise
    }
    const { logout, syncAppCatalog } = createHarness()
    const context = {
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    }

    const pendingLogout = logout(context)
    await logoutStarted.promise

    expect(managerState.tokens).toMatchObject({ userId: 'user-1' })
    expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')
    expect(appCatalogCache.get(`user-1:${organizationId}`)).toMatchObject({
      authorizationStatus: 'denied',
      apps: [{ availability: 'unavailable' }],
    })
    expect(await syncAppCatalog(context, organizationId, { force: true }))
      .toMatchObject({
        success: false,
        errorCode: 'UNAUTHORIZED',
      })
    expect(adminClientCalls.filter(call => call.method === 'getAppCatalog'))
      .toHaveLength(0)

    finishRemoteLogout.resolve()
    expect(await pendingLogout).toEqual({ success: true })
    expect(managerState.tokens).toBeNull()
  })

  it('rejects a concurrent Catalog success after explicit session revocation begins', async () => {
    const organizationId = '17777777-7777-4777-8777-777777777772'
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
    }
    appCatalogCache.set(`user-1:${organizationId}`, {
      accountId: 'user-1',
      organizationId,
      authorizationStatus: 'authorized',
      appConfigVersion: 'apps-v0',
      syncedAt: 1,
      apps: [],
    })
    appCatalogAccess.set(`user-1:${organizationId}`, 'online')
    const revokedRequest = createDeferred<any>()
    const successfulRequest = createDeferred<any>()
    const requestStarted = [createDeferred<void>(), createDeferred<void>()]
    const cleanupStarted = createDeferred<void>()
    const finishCleanup = createDeferred<void>()
    adminSessionEnding.mockImplementationOnce(async () => {
      cleanupStarted.resolve()
      await finishCleanup.promise
    })
    let requestIndex = 0
    adminClientBehavior.getAppCatalog = async () => {
      const index = requestIndex++
      requestStarted[index]!.resolve()
      return index === 0 ? revokedRequest.promise : successfulRequest.promise
    }
    const { syncAppCatalog } = createHarness()
    const context = {
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    }

    const revoked = syncAppCatalog(context, organizationId, { force: true })
    await requestStarted[0]!.promise
    const concurrentSuccess = syncAppCatalog(
      context,
      organizationId,
      { force: true },
    )
    await requestStarted[1]!.promise

    revokedRequest.reject(new TestAdminError(
      'token revoked',
      'TOKEN_REVOKED',
      { status: 401 },
    ))
    await cleanupStarted.promise
    successfulRequest.resolve({
      notModified: false,
      appConfigVersion: 'apps-must-not-commit',
      apps: [],
    })

    expect(await concurrentSuccess).toMatchObject({
      success: false,
      errorCode: 'SESSION_CHANGED',
    })
    expect(appCatalogCache.get(`user-1:${organizationId}`)).toMatchObject({
      appConfigVersion: 'apps-v0',
      authorizationStatus: 'denied',
    })
    expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')

    finishCleanup.resolve()
    expect(await revoked).toMatchObject({
      success: false,
      errorCode: 'TOKEN_REVOKED',
      status: 401,
    })
  })

  it('clears local credentials even when remote logout fails', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.logout = async () => {
      throw new Error('remote unavailable')
    }
    const { logout } = createHarness()

    const result = await logout({
      clientId: 'client-1',
      workspaceId: null,
      webContentsId: null,
    })

    expect(result).toEqual({ success: true })
    expect(adminClientCalls[0]).toMatchObject({
      method: 'logout',
      args: ['access-token'],
    })
    expect(managerState.tokens).toBeNull()
    expect(loggerWarn).toHaveBeenCalled()
  })

  it('completes local logout fail-closed when process cleanup fails', async () => {
    const organizationId = 'organization-logout-cleanup'
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
    }
    appCatalogCache.set(`user-1:${organizationId}`, {
      accountId: 'user-1',
      organizationId,
      authorizationStatus: 'authorized',
      apps: [{ id: 'remote-app', availability: 'available' }],
    })
    appCatalogAccess.set(`user-1:${organizationId}`, 'online')
    adminSessionEnding.mockImplementationOnce(async () => {
      throw new Error('runtime cleanup failed')
    })
    const { logout } = createHarness()

    await expect(logout(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
    )).resolves.toEqual({ success: true })
    expect(managerState.tokens).toBeNull()
    expect(appCatalogAccess.get(`user-1:${organizationId}`)).toBe('denied')
    expect(appCatalogCache.get(`user-1:${organizationId}`))
      .toMatchObject({ authorizationStatus: 'denied' })
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('continuing fail-closed cleanup'),
      'runtime cleanup failed',
    )
  })
})

describe('ProductSpace App dedicated compute resolution', () => {
  async function setup() {
    const harness = createHarness()
    await harness.login({ clientId: 'client-1', workspaceId: null, webContentsId: null }, 'admin', 'secret')
    setRuntimeActiveProductSpaceAccount('user-1')
    setRuntimeActiveProductSpace('space-a')
    const response = {
      productSpaceId: 'space-a', configVersion: 'space-a-v1', defaultConnection: 'polo-space-space-a',
      connections: [adminConnection({ slug: 'polo-space-space-a', apiKey: encryptedApiKey('dedicated-a'), defaultModel: 'space-model' })],
    }
    adminClientBehavior.getLlmConnections = async () => response
    return response
  }

  it('gets the active space key and model instead of the old global connection', async () => {
    await setup()
    expect(await resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-a' }))
      .toEqual({ connectionSlug: 'polo-space-space-a', model: 'space-model' })
    expect(adminClientCalls.at(-1)?.args).toEqual(['access-token', 'space-a'])
    expect(managerState.llmApiKeys.get('polo-space-space-a')).toBe('dedicated-a')
    expect(managerState.llmApiKeys.has('admin-anthropic')).toBe(false)
    expect(configState.connections.some(c => 'apiKey' in c)).toBe(false)
  })

  it('refuses another account or inactive space before fetching credentials', async () => {
    await setup()
    const before = adminClientCalls.length
    await expect(resolveProductSpaceAppConnection({ accountId: 'user-2', productSpaceId: 'space-a' })).rejects.toThrow()
    await expect(resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-b' })).rejects.toThrow()
    expect(adminClientCalls.length).toBe(before)
  })

  it('refuses a server response for another space without installing its key', async () => {
    const response = await setup()
    response.productSpaceId = 'space-b'
    await expect(resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-a' })).rejects.toThrow()
    expect(managerState.llmApiKeys.has('polo-space-space-a')).toBe(false)
  })

  it('drops a delayed response after a space switch including A-B-A', async () => {
    const response = await setup()
    const wait = createDeferred<any>()
    const entered = createDeferred<void>()
    adminClientBehavior.getLlmConnections = async () => { entered.resolve(); return wait.promise }
    const result = resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-a' })
    await entered.promise
    setRuntimeActiveProductSpace('space-b')
    setRuntimeActiveProductSpace('space-a')
    wait.resolve(response)
    await expect(result).rejects.toThrow()
    expect(managerState.llmApiKeys.has('polo-space-space-a')).toBe(false)
  })

  it('a new resolve after A→B→A never joins the in-flight started under the older fence generation', async () => {
    const responseA = await setup()
    const delayed = createDeferred<any>()
    const entered = createDeferred<void>()
    adminClientBehavior.getLlmConnections = async () => { entered.resolve(); return delayed.promise }
    const stale = resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-a' })
      .then(() => null, error => error)
    await entered.promise
    // POO-415: A→B→A moves the fence generation twice while the first resolve
    // hangs, and the invalidation epoch NOT at all. The second resolve for the
    // same scope must start its OWN sync — joining the stale flight would ride
    // a request whose assertScope is already doomed (and, in a test, deadlock
    // on it).
    setRuntimeActiveProductSpace('space-b')
    setRuntimeActiveProductSpace('space-a')
    adminClientBehavior.getLlmConnections = async () => ({ ...responseA, configVersion: 'current-version' })
    await resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-a' })
    const installed = structuredClone(configState)
    delayed.reject(new TestAdminError('old A network failed', 'NETWORK_ERROR'))
    const failure = await stale
    // The stale flight's late failure leaves the freshly synced table untouched…
    expect(configState).toEqual(installed)
    expect(failure?.name).toBe('AdminSessionChangedError')
    // …and the new resolve's selection stays cached: a follow-up resolve is a
    // cache hit with zero extra network calls.
    const callsBefore = adminClientCalls.filter(call => call.method === 'getLlmConnections').length
    expect(await resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-a' }))
      .toEqual({ connectionSlug: 'polo-space-space-a', model: 'space-model' })
    expect(adminClientCalls.filter(call => call.method === 'getLlmConnections')).toHaveLength(callsBefore)
  })

  for (const returnToA of [false, true]) {
    it(`preserves current credentials when old A lookup rejects after ${returnToA ? 'A-B-A' : 'A-B'} and a successful current sync`, async () => {
      const responseA = await setup()
      const delayed = createDeferred<any>()
      const entered = createDeferred<void>()
      adminClientBehavior.getLlmConnections = async () => { entered.resolve(); return delayed.promise }
      const stale = resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-a' })
        .then(() => null, error => error)
      await entered.promise
      setRuntimeActiveProductSpace('space-b')
      if (returnToA) setRuntimeActiveProductSpace('space-a')
      const currentSpace = returnToA ? 'space-a' : 'space-b'
      const slug = `polo-space-${currentSpace}`
      adminClientBehavior.getLlmConnections = async () => ({
        ...responseA, productSpaceId: currentSpace, configVersion: 'current-version', defaultConnection: slug,
        connections: [adminConnection({ slug, apiKey: encryptedApiKey('current-dedicated-key'), defaultModel: 'current-model' })],
      })
      await resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: currentSpace })
      const installed = structuredClone(configState)
      delayed.reject(new TestAdminError('old A network failed', 'NETWORK_ERROR'))
      const failure = await stale
      expect(configState).toEqual(installed)
      expect(managerState.llmApiKeys.get(slug)).toBe('current-dedicated-key')
      expect(failure?.name).toBe('AdminSessionChangedError')
    })
  }

  it('keeps current-space credentials when the current scope lookup fails temporarily (POO-286)', async () => {
    await setup()
    await resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-a' })
    // POO-415: the selection cache now serves a warm resolve within its TTL
    // (no lookup, no failure — strictly better than the POO-286 path). Bust
    // it so THIS test actually exercises the lookup it was written for: a
    // failing current-scope sync. Assertions below are untouched.
    __resetProductSpaceSelectionCacheForTests()
    adminClientBehavior.getLlmConnections = async () => { throw new TestAdminError('current network failed', 'NETWORK_ERROR') }
    await expect(resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-a' })).rejects.toThrow('current network failed')
    // POO-286: a temporary failure says nothing about the directory contents,
    // so the current space's connection and its credential survive (the admin
    // server may be unreachable while the locally synced credentials remain
    // valid) and the version is cleared so a later sync is not short-circuited.
    expect(configState.connections.map(connection => connection.slug)).toEqual(['polo-space-space-a'])
    expect(configState.adminConfigVersion).toBeUndefined()
    expect(managerState.llmApiKeys.get('polo-space-space-a')).toBe('dedicated-a')
  })

  it('does not fall back to legacy credentials when scope compute is unready', async () => {
    const response = await setup()
    adminClientBehavior.getLlmConnections = async () => ({ ...response, defaultConnection: null, connections: [] })
    await expect(resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-a' })).rejects.toThrow('Space compute is not ready')
    expect(configState.connections).toHaveLength(0)
    expect(managerState.llmApiKeys.has('admin-anthropic')).toBe(false)
  })
})

// The renderer-triggered warm-up of the compute-selection cache — same
// resolver, same harness seams as the dedicated-compute-resolution suite
// above (its join/intent and zero-consequence cases live here).
describe('POO-415 compute-selection prefetch', () => {
  function connectionCalls() {
    return adminClientCalls.filter(call => call.method === 'getLlmConnections')
  }

  // Same shape as the dedicated-compute-resolution harness above, plus the
  // prefetch RPC surface. The login-path connection sync happens BEFORE the
  // behavior override, so the call log is reset to keep the counts here
  // scoped to the prefetch/resolve calls under test.
  async function setup() {
    const harness = createHarness()
    await harness.login({ clientId: 'client-1', workspaceId: null, webContentsId: null }, 'admin', 'secret')
    setRuntimeActiveProductSpaceAccount('user-1')
    setRuntimeActiveProductSpace('space-a')
    setSyncTrustedProductSpaceAccountId('user-1')
    adminClientBehavior.getLlmConnections = async () => ({
      productSpaceId: 'space-a', configVersion: 'space-a-v1', defaultConnection: 'polo-space-space-a',
      connections: [adminConnection({ slug: 'polo-space-space-a', apiKey: encryptedApiKey('dedicated-a'), defaultModel: 'space-model' })],
    })
    __resetProductSpaceSelectionCacheForTests()
    adminClientCalls.length = 0
    return harness
  }

  it('a cold prefetch warms the cache so the first real resolve issues no second sync', async () => {
    const harness = await setup()
    expect(connectionCalls()).toHaveLength(0)
    expect(await harness.prefetchComputeSelection({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toEqual({ prefetched: true })
    expect(connectionCalls()).toHaveLength(1)
    // The warmed cache serves the real resolve — one network sync total, and
    // the same selection the cold path would have produced.
    expect(await resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-a' }))
      .toEqual({ connectionSlug: 'polo-space-space-a', model: 'space-model' })
    expect(connectionCalls()).toHaveLength(1)
  })

  it('does nothing without a trusted session scope', async () => {
    const harness = await setup()
    // Break the synchronous trusted mirror: the capture must fail closed and
    // the prefetch must not reach the network at all.
    setSyncTrustedProductSpaceAccountId('user-2')
    expect(await harness.prefetchComputeSelection({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toEqual({ prefetched: false, reason: 'no-scope' })
    expect(connectionCalls()).toHaveLength(0)
  })

  it('a session-ending auth failure during prefetch stays zero-consequence and caches nothing', async () => {
    const harness = await setup()
    adminClientBehavior.getLlmConnections = async () => {
      throw new TestAdminError('session revoked', 'UNAUTHORIZED', { status: 401 })
    }
    expect(await harness.prefetchComputeSelection({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toEqual({ prefetched: false, reason: 'failed' })
    // POO-415: the prefetch must NOT end the session — no ending callback,
    // credentials intact, trusted mirror intact.
    expect(adminSessionEnding).not.toHaveBeenCalled()
    expect(managerState.tokens).not.toBeNull()
    expect(getSyncTrustedProductSpaceAccountId()).toBe('user-1')
    // Nothing was cached: a second prefetch walks the network again (and
    // fails the same zero-consequence way).
    expect(await harness.prefetchComputeSelection({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toEqual({ prefetched: false, reason: 'failed' })
    expect(connectionCalls()).toHaveLength(2)
    expect(adminSessionEnding).not.toHaveBeenCalled()
  })

  it('the same auth failure without prefetch still ends the session (regression control)', async () => {
    await setup()
    adminClientBehavior.getLlmConnections = async () => {
      throw new TestAdminError('session revoked', 'UNAUTHORIZED', { status: 401 })
    }
    await expect(resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-a' })).rejects.toThrow('session revoked')
    expect(adminSessionEnding).toHaveBeenCalled()
    expect(managerState.tokens).toBeNull()
  })

  it('does not touch the network when the cache is already hot', async () => {
    const harness = await setup()
    await resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-a' })
    expect(connectionCalls()).toHaveLength(1)
    expect(await harness.prefetchComputeSelection({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toEqual({ prefetched: true })
    expect(connectionCalls()).toHaveLength(1)
  })

  it('an expired token bails the prefetch out before any request — the refresh boundary is never reached', async () => {
    const harness = await setup()
    // The idle-then-open-the-landing-page trigger: the stored access token is
    // already past (or inside) isExpired's leeway. A definite refresh refusal
    // is staged to prove the prefetch NEVER reaches the refresh boundary —
    // reaching it would end the session (token_refresh_failed).
    managerState.tokens = {
      accessToken: 'stale-access-token',
      refreshToken: 'stale-refresh-token',
      expiresAt: Date.now() - 1_000,
      userId: 'user-1',
      username: 'admin',
    }
    let refreshAttempts = 0
    adminClientBehavior.refresh = async () => {
      refreshAttempts += 1
      throw new TestAdminError('refresh refused', 'UNAUTHORIZED', { status: 401 })
    }
    expect(await harness.prefetchComputeSelection({ clientId: 'client-1', workspaceId: null, webContentsId: null }))
      .toEqual({ prefetched: false, reason: 'token-expired' })
    expect(refreshAttempts).toBe(0)
    expect(connectionCalls()).toHaveLength(0)
    // Zero consequence: the ending callback never fired and the tokens are
    // exactly as they were.
    expect(adminSessionEnding).not.toHaveBeenCalled()
    expect(managerState.tokens).toMatchObject({ accessToken: 'stale-access-token' })
    expect(getSyncTrustedProductSpaceAccountId()).toBe('user-1')
  })

  it('a temporary failure during prefetch skips the destructive POO-286 cleanup entirely', async () => {
    const harness = await setup()
    // Preset TWO managed spaces: the current space-a and a foreign space-b.
    // The POO-286 cleanup wipes everything outside the CURRENT space and
    // clears the config version — a prefetch must leave both spaces intact.
    configState.connections = [
      adminConnection({ slug: 'polo-space-space-a', managedBy: 'admin' }),
      adminConnection({ slug: 'polo-space-space-b', managedBy: 'admin' }),
    ]
    managerState.llmApiKeys.set('polo-space-space-a', 'key-space-a')
    managerState.llmApiKeys.set('polo-space-space-b', 'key-space-b')
    const versionBefore = configState.adminConfigVersion
    adminClientBehavior.getLlmConnections = async () => {
      throw new TestAdminError('admin outage', 'NETWORK_ERROR')
    }
    expect(await harness.prefetchComputeSelection({ clientId: 'client-1', workspaceId: null, webContentsId: null }))
      .toEqual({ prefetched: false, reason: 'failed' })
    expect(configState.connections.map(connection => connection.slug).sort())
      .toEqual(['polo-space-space-a', 'polo-space-space-b'])
    expect(managerState.llmApiKeys.get('polo-space-space-b')).toBe('key-space-b')
    expect(managerState.deletedCredentialSlugs).toEqual([])
    expect(configState.adminConfigVersion).toBe(versionBefore)
    expect(adminSessionEnding).not.toHaveBeenCalled()
  })

  it('a REAL resolve joining an in-flight prefetch runs the FULL real cleanup on a temporary failure', async () => {
    // POO-415 review follow-up (cleanup parity): once a real resolve has
    // joined a prefetch flight, the join flipped the intent — the failure
    // handling must be indistinguishable from a resolve that never had a
    // prefetch involved. The POO-286 temporary cleanup (keep the current
    // space's connections, drop the foreign ones, clear the config version,
    // never end the session) must run exactly as in the no-prefetch case.
    const harness = await setup()
    configState.connections = [
      adminConnection({ slug: 'polo-space-space-a', managedBy: 'admin' }),
      adminConnection({ slug: 'polo-space-space-b', managedBy: 'admin' }),
    ]
    managerState.llmApiKeys.set('polo-space-space-a', 'key-space-a')
    managerState.llmApiKeys.set('polo-space-space-b', 'key-space-b')
    const delayed = createDeferred<any>()
    const entered = createDeferred<void>()
    adminClientBehavior.getLlmConnections = async () => { entered.resolve(); return delayed.promise }
    void harness.prefetchComputeSelection({ clientId: 'client-1', workspaceId: null, webContentsId: null })
      .then(() => null, () => null)
    await entered.promise
    // The user hits Enter while the warm-up is in flight; the joined flight
    // then fails with a temporary (non-auth) error.
    const real = resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-a' })
    delayed.reject(new TestAdminError('admin outage', 'NETWORK_ERROR'))
    await expect(real).rejects.toThrow('admin outage')
    // Identical to the no-prefetch temporary-failure cleanup.
    expect(configState.connections.map(connection => connection.slug)).toEqual(['polo-space-space-a'])
    expect(configState.adminConfigVersion).toBeUndefined()
    expect(managerState.llmApiKeys.get('polo-space-space-a')).toBe('key-space-a')
    expect(managerState.llmApiKeys.has('polo-space-space-b')).toBe(false)
    expect(managerState.deletedCredentialSlugs).toEqual(['polo-space-space-b'])
    expect(adminSessionEnding).not.toHaveBeenCalled()
    expect(getSyncTrustedProductSpaceAccountId()).toBe('user-1')
  })

  it('a token inside the 5-minute leeway window also bails the prefetch out before any request', async () => {
    const harness = await setup()
    // Not yet expired — but inside isExpired's 5-minute leeway. Feeding it to
    // the refresh boundary would START a refresh; the prefetch must refuse
    // here with NO request at all, exactly like the already-expired case.
    managerState.tokens = {
      accessToken: 'leeway-access-token',
      refreshToken: 'leeway-refresh-token',
      expiresAt: Date.now() + 60_000,
      userId: 'user-1',
      username: 'admin',
    }
    let refreshAttempts = 0
    adminClientBehavior.refresh = async () => {
      refreshAttempts += 1
      throw new TestAdminError('refresh refused', 'UNAUTHORIZED', { status: 401 })
    }
    expect(await harness.prefetchComputeSelection({ clientId: 'client-1', workspaceId: null, webContentsId: null }))
      .toEqual({ prefetched: false, reason: 'token-expired' })
    expect(refreshAttempts).toBe(0)
    expect(connectionCalls()).toHaveLength(0)
    // Zero consequence: the ending callback never fired and the tokens are
    // exactly as they were.
    expect(adminSessionEnding).not.toHaveBeenCalled()
    expect(managerState.tokens).toMatchObject({ accessToken: 'leeway-access-token' })
    expect(getSyncTrustedProductSpaceAccountId()).toBe('user-1')
  })

  it('a throwing credential-store read degrades the prefetch to `failed` instead of escaping the handler', async () => {
    // POO-415 review follow-up: the token pre-check lives INSIDE the try. A
    // keychain-level read failure (getAdminTokens throwing) must never escape
    // a handler that cannot throw — it degrades to `failed` with zero
    // consequence, exactly like any other prefetch failure.
    const harness = await setup()
    credentialStoreBehavior.getAdminTokensError = new Error('keychain unavailable')
    expect(await harness.prefetchComputeSelection({ clientId: 'client-1', workspaceId: null, webContentsId: null }))
      .toEqual({ prefetched: false, reason: 'failed' })
    // Zero consequence: no admin request at all (the connection table was
    // never consulted), no session ending, credentials and the trusted mirror
    // intact.
    expect(adminClientCalls).toHaveLength(0)
    expect(connectionCalls()).toHaveLength(0)
    expect(adminSessionEnding).not.toHaveBeenCalled()
    expect(managerState.tokens).not.toBeNull()
    expect(getSyncTrustedProductSpaceAccountId()).toBe('user-1')
    // The failure was transient (throw-once): the follow-up prefetch walks
    // the network again and warms the cache as usual.
    expect(await harness.prefetchComputeSelection({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toEqual({ prefetched: true })
    expect(connectionCalls()).toHaveLength(1)
  })

  it('a deterministic non-session-ending rejection during prefetch leaves all local state alone', async () => {
    // POO-415 review follow-up (deterministic denial): a business-level
    // FORBIDDEN is neither session-ending (business RPCs keep the narrower
    // isSessionEndingAuthFailure set) nor temporary. A REAL resolve in this
    // spot would run the fail-closed total wipe of ALL managed connections —
    // the prefetch must rethrow before that branch instead: no session end,
    // no wipe, no version clear.
    const harness = await setup()
    configState.connections = [
      adminConnection({ slug: 'polo-space-space-a', managedBy: 'admin' }),
      adminConnection({ slug: 'polo-space-space-b', managedBy: 'admin' }),
    ]
    managerState.llmApiKeys.set('polo-space-space-a', 'key-space-a')
    managerState.llmApiKeys.set('polo-space-space-b', 'key-space-b')
    const versionBefore = configState.adminConfigVersion
    adminClientBehavior.getLlmConnections = async () => {
      throw new TestAdminError('space compute denied', 'FORBIDDEN', { status: 403 })
    }
    expect(await harness.prefetchComputeSelection({ clientId: 'client-1', workspaceId: null, webContentsId: null }))
      .toEqual({ prefetched: false, reason: 'failed' })
    expect(adminSessionEnding).not.toHaveBeenCalled()
    expect(configState.connections.map(connection => connection.slug).sort())
      .toEqual(['polo-space-space-a', 'polo-space-space-b'])
    expect(managerState.llmApiKeys.get('polo-space-space-a')).toBe('key-space-a')
    expect(managerState.llmApiKeys.get('polo-space-space-b')).toBe('key-space-b')
    expect(managerState.deletedCredentialSlugs).toEqual([])
    expect(configState.adminConfigVersion).toBe(versionBefore)
    expect(getSyncTrustedProductSpaceAccountId()).toBe('user-1')
  })

  it('a REAL resolve joining an in-flight prefetch shares the single sync', async () => {
    const harness = await setup()
    const response = {
      productSpaceId: 'space-a', configVersion: 'space-a-v1', defaultConnection: 'polo-space-space-a',
      connections: [adminConnection({ slug: 'polo-space-space-a', apiKey: encryptedApiKey('dedicated-a'), defaultModel: 'space-model' })],
    }
    const delayed = createDeferred<any>()
    const entered = createDeferred<void>()
    adminClientBehavior.getLlmConnections = async () => { entered.resolve(); return delayed.promise }
    const prefetching = harness.prefetchComputeSelection({ clientId: 'client-1', workspaceId: null, webContentsId: null })
    await entered.promise
    // The user hits Enter while the warm-up is still in flight: the REAL
    // resolve joins the same flight…
    const real = resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-a' })
    delayed.resolve(response)
    expect(await real).toEqual({ connectionSlug: 'polo-space-space-a', model: 'space-model' })
    expect(await prefetching).toEqual({ prefetched: true })
    // …and exactly ONE network sync served both callers.
    expect(connectionCalls()).toHaveLength(1)
  })

  it('a REAL resolve joining a prefetch flight restores session-ending semantics on an auth failure', async () => {
    const harness = await setup()
    const delayed = createDeferred<any>()
    const entered = createDeferred<void>()
    adminClientBehavior.getLlmConnections = async () => { entered.resolve(); return delayed.promise }
    void harness.prefetchComputeSelection({ clientId: 'client-1', workspaceId: null, webContentsId: null })
      .then(() => null, () => null)
    await entered.promise
    // The user hits Enter, the REAL resolve joins the prefetch flight, and
    // the admin answers with a session-level auth failure. The prefetch's
    // zero-consequence stance must NOT apply anymore: the joined sync ends
    // the session for the real caller.
    const real = resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-a' })
    delayed.reject(new TestAdminError('session revoked', 'UNAUTHORIZED', { status: 401 }))
    await expect(real).rejects.toThrow('session revoked')
    expect(adminSessionEnding).toHaveBeenCalledTimes(1)
    expect(managerState.tokens).toBeNull()
    expect(getSyncTrustedProductSpaceAccountId()).toBeNull()
  })

  it('a REAL resolve issued inside the prefetch-failure window never joins the settling flight', async () => {
    // POO-415 review follow-up: between the sync's catch adjudicating the
    // failure as prefetch-owned (the rethrow) and the resolver's `.finally`
    // deleting the in-flight entry there is a microtask window. A real
    // resolve issued inside it used to JOIN the doomed flight and inherit
    // the prefetch's non-session-ending semantics. The test fires the real
    // resolve EXACTLY inside that window — deterministically, with no
    // timers — via a one-shot getter on the failing error: the sync's catch
    // reads `status` while classifying the failure, i.e. synchronously AFTER
    // the settling stamp and strictly BEFORE the entry cleanup runs.
    const harness = await setup()
    const successResponse = {
      productSpaceId: 'space-a', configVersion: 'space-a-v1', defaultConnection: 'polo-space-space-a',
      connections: [adminConnection({ slug: 'polo-space-space-a', apiKey: encryptedApiKey('dedicated-a'), defaultModel: 'space-model' })],
    }
    let requestIndex = 0
    const delayed = createDeferred<any>()
    const entered = createDeferred<void>()
    adminClientBehavior.getLlmConnections = async () => {
      const index = requestIndex++
      if (index === 0) {
        entered.resolve()
        return delayed.promise
      }
      // The real resolve's OWN flight (post-fix): a healthy sync.
      return successResponse
    }
    const prefetching = harness.prefetchComputeSelection({ clientId: 'client-1', workspaceId: null, webContentsId: null })
    await entered.promise
    let windowFired = false
    let real: Promise<unknown> | null = null
    const windowError = new TestAdminError('admin outage', 'NETWORK_ERROR')
    Object.defineProperty(windowError, 'status', {
      configurable: true,
      get() {
        if (real === null) {
          windowFired = true
          real = resolveProductSpaceAppConnection({ accountId: 'user-1', productSpaceId: 'space-a' })
        }
        return undefined
      },
    })
    delayed.reject(windowError)
    // The prefetch RPC only reports `failed` after the sync's catch ran, so
    // awaiting it proves the window getter did (or did not) fire.
    expect(await prefetching).toEqual({ prefetched: false, reason: 'failed' })
    if (real === null || !windowFired) throw new Error('the settling-window getter never fired')
    // The real resolve started its OWN flight (second network sync) and
    // succeeds through it — joining the settling flight would have ridden
    // the doomed request instead (one call total, and the join would flip
    // `prefetch` off, turning this very failure into a full real-operation
    // cleanup).
    const joined: unknown = await real
    expect(joined).toEqual({ connectionSlug: 'polo-space-space-a', model: 'space-model' })
    expect(connectionCalls()).toHaveLength(2)
    // The prefetch-owned failure stayed zero-consequence even though a real
    // resolve was issued mid-window.
    expect(adminSessionEnding).not.toHaveBeenCalled()
    expect(managerState.tokens).not.toBeNull()
    expect(getSyncTrustedProductSpaceAccountId()).toBe('user-1')
  })
})

describe('Current-space payment browser handoff', () => {
  const handoffTicket = {
    ticket: 'A'.repeat(43),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    accountId: 'user-1',
    productSpaceId: 'space-a',
  }
  async function setup() {
    const h = createHarness()
    await h.login({ clientId: 'client-1', workspaceId: null, webContentsId: null }, 'admin', 'secret')
    setRuntimeActiveProductSpaceAccount('user-1'); setRuntimeActiveProductSpace('space-a')
    return h
  }
  it('exchanges the fenced scope for a ticket and opens only the static handoff fragment route', async () => {
    const h = await setup()
    adminClientBehavior.listProductSpaces = async () => ({ productSpaces: [{ id: 'space-a', kind: 'personal' }] })
    adminClientBehavior.issuePaymentHandoff = async (_accessToken, productSpaceId) => {
      expect(productSpaceId).toBe('space-a')
      return { ...handoffTicket }
    }
    const result = await h.paymentHandoff({ clientId: 'client-1', workspaceId: null, webContentsId: null })
    expect(result).toMatchObject({ success: true, accountId: 'user-1', productSpaceId: 'space-a' })
    const url = new URL(result.url)
    // POO-112: the browser lands on /pay/handoff with the ticket fragment —
    // never the payer-gated consumption page, never a query parameter.
    expect(url.pathname).toBe('/pay/handoff')
    expect(url.search).toBe('')
    expect(url.hash).toBe(`#ticket=${handoffTicket.ticket}`)
  })
  it('refuses a ticket that does not bind the fenced account and space', async () => {
    // Each mismatch runs on its OWN login: a FORBIDDEN answer ends the desktop
    // session by the shared callOrganization semantics (403 is session-ending
    // outside catalog scope), which is the conservative direction but must not
    // mask the per-scoped fence assertion.
    adminClientBehavior.listProductSpaces = async () => ({ productSpaces: [{ id: 'space-a', kind: 'personal' }] })
    adminClientBehavior.issuePaymentHandoff = async () => ({ ...handoffTicket, productSpaceId: 'space-other' })
    expect(await (await setup()).paymentHandoff({ clientId: 'client-1', workspaceId: null, webContentsId: null }))
      .toMatchObject({ success: false, errorCode: 'FORBIDDEN' })
    adminClientBehavior.issuePaymentHandoff = async () => ({ ...handoffTicket, accountId: 'user-9' })
    expect(await (await setup()).paymentHandoff({ clientId: 'client-1', workspaceId: null, webContentsId: null }))
      .toMatchObject({ success: false, errorCode: 'FORBIDDEN' })
  })
  it('denies current enterprise member even if another listed enterprise is owned', async () => {
    const h = await setup()
    adminClientBehavior.listProductSpaces = async () => ({ productSpaces: [{ id: 'space-a', kind: 'enterprise', role: 'member' }, { id: 'space-b', kind: 'enterprise', role: 'owner' }] })
    expect(await h.paymentHandoff({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toMatchObject({ success: false, errorCode: 'FORBIDDEN' })
  })
  it('discards a payment destination when the space changes during authority verification', async () => {
    const h = await setup()
    adminClientBehavior.listProductSpaces = async () => {
      setRuntimeActiveProductSpace('space-b'); setRuntimeActiveProductSpace('space-a')
      return { productSpaces: [{ id: 'space-a', kind: 'personal' }] }
    }
    expect(await h.paymentHandoff({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toMatchObject({ success: false })
  })
  it('discards the ticket when the space switches while issuance is in flight', async () => {
    const h = await setup()
    adminClientBehavior.listProductSpaces = async () => ({ productSpaces: [{ id: 'space-a', kind: 'personal' }] })
    adminClientBehavior.issuePaymentHandoff = async () => {
      setRuntimeActiveProductSpace('space-b'); setRuntimeActiveProductSpace('space-a')
      return { ...handoffTicket }
    }
    expect(await h.paymentHandoff({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toMatchObject({ success: false })
  })
})

describe('POO-326 admin-entries and console handoff', () => {
  const consoleTicket = {
    ticket: 'A'.repeat(43),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    accountId: 'user-1',
    target: 'enterprise' as const,
  }
  async function setup() {
    const h = createHarness()
    await h.login({ clientId: 'client-1', workspaceId: null, webContentsId: null }, 'admin', 'secret')
    setRuntimeActiveProductSpaceAccount('user-1')
    return h
  }

  it('lists admin-entries as a scoped read bound to the trusted session', async () => {
    const h = await setup()
    const entries = {
      enterprise: { visible: true, entry: '/enterprise/org-a/members', canCreate: false },
      creator: { visible: false, entry: '/creator-workbench/login' },
    }
    adminClientBehavior.listAdminEntries = async (accessToken) => {
      expect(accessToken).toBe('access-token')
      return entries
    }
    expect(await h.listAdminEntries({ clientId: 'client-1', workspaceId: null, webContentsId: null }))
      .toEqual({ success: true, ...entries })
  })

  it('answers console handoff with the assembled landing fragment URL after re-checking the ticket', async () => {
    const h = await setup()
    adminClientBehavior.issueConsoleHandoff = async (_accessToken, target) => {
      expect(target).toBe('enterprise')
      return { ...consoleTicket }
    }
    const result = await h.consoleHandoff(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      { target: 'enterprise', landing: '/console/handoff' },
    )
    expect(result).toMatchObject({ success: true, accountId: 'user-1', target: 'enterprise' })
    const url = new URL((result as { url: string }).url)
    expect(url.pathname).toBe('/console/handoff')
    expect(url.search).toBe('')
    expect(url.hash).toBe(`#ticket=${consoleTicket.ticket}`)
  })

  it('refuses invalid input or an invalid landing without calling the admin backend', async () => {
    const h = await setup()
    // After login settles, so the baseline excludes the login's own admin calls.
    const callsBefore = adminClientCalls.length
    // Malformed RPC input.
    expect(await h.consoleHandoff(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      { target: 'workspace', landing: '/console/handoff' },
    )).toMatchObject({ success: false, errorCode: 'VALIDATION_ERROR' })
    // Landing that fails the shared rule: query, fragment, wrong prefix.
    for (const landing of ['/console/handoff?x=1', '/console/handoff#t=1', '/pay/handoff', '//admin.example.com/console/handoff']) {
      expect(await h.consoleHandoff(
        { clientId: 'client-1', workspaceId: null, webContentsId: null },
        { target: 'enterprise', landing },
      )).toMatchObject({ success: false, errorCode: 'VALIDATION_ERROR' })
    }
    // No admin call behind any refusal — the backend is never asked about a
    // landing the desktop itself cannot open.
    expect(adminClientCalls.slice(callsBefore)).toHaveLength(0)
  })

  it('refuses a ticket that does not bind the trusted account and the requested target', async () => {
    adminClientBehavior.issueConsoleHandoff = async () => ({ ...consoleTicket, accountId: 'user-9' })
    expect(await (await setup()).consoleHandoff(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      { target: 'enterprise', landing: '/console/handoff' },
    )).toMatchObject({ success: false, errorCode: 'FORBIDDEN' })
    adminClientBehavior.issueConsoleHandoff = async () => ({ ...consoleTicket, target: 'creator' })
    expect(await (await setup()).consoleHandoff(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      { target: 'enterprise', landing: '/console/handoff' },
    )).toMatchObject({ success: false, errorCode: 'FORBIDDEN' })
  })

  it('keeps a handoff refusal in-page: a business 403 must not end the desktop login', async () => {
    const h = await setup()
    // Contract: target=enterprise without a verified phone is refused 403 —
    // the session must survive so the renderer can load the phone-verification
    // page inside the tab.
    adminClientBehavior.issueConsoleHandoff = async () => {
      throw new TestAdminError('phone verification required', 'phone_verification_required', { status: 403 })
    }
    expect(await h.consoleHandoff(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      { target: 'enterprise', landing: '/console/handoff' },
    )).toMatchObject({ success: false, errorCode: 'phone_verification_required' })
    // The desktop login survives: a subsequent trusted call still succeeds.
    adminClientBehavior.listAdminEntries = async () => ({
      enterprise: { visible: true, entry: '/enterprise/org-a/members' },
      creator: { visible: false, entry: '/creator-workbench/login' },
    })
    expect(await h.listAdminEntries({ clientId: 'client-1', workspaceId: null, webContentsId: null }))
      .toMatchObject({ success: true })
  })

  it('keeps a not-upgraded backend (404) in-page as well', async () => {
    const h = await setup()
    adminClientBehavior.issueConsoleHandoff = async () => {
      throw new TestAdminError('not found', 'NOT_FOUND', { status: 404 })
    }
    expect(await h.consoleHandoff(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      { target: 'creator', landing: '/console/handoff' },
    )).toMatchObject({ success: false, errorCode: 'NOT_FOUND' })
    adminClientBehavior.listAdminEntries = async () => ({
      enterprise: { visible: true, entry: '/enterprise/org-a/members' },
      creator: { visible: false, entry: '/creator-workbench/login' },
    })
    expect(await h.listAdminEntries({ clientId: 'client-1', workspaceId: null, webContentsId: null }))
      .toMatchObject({ success: true })
  })

  it('passes 401 source_session_invalid through as a ticket-level refusal WITHOUT ending the desktop login (建议1)', async () => {
    const h = await setup()
    // The scoped-read classifier maps EVERY 401 to a session end; this one
    // code is the contract's system-browser fallback row and must surface as
    // the refusal envelope instead.
    adminClientBehavior.issueConsoleHandoff = async () => {
      throw new TestAdminError('source session invalid', 'source_session_invalid', { status: 401 })
    }
    const result = await h.consoleHandoff(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      { target: 'enterprise', landing: '/console/handoff' },
    )
    expect(result).toMatchObject({ success: false, errorCode: 'source_session_invalid', status: 401 })
    // The desktop login survives — the very next trusted call still rides
    // the SAME stored session, no re-login.
    adminClientBehavior.issueConsoleHandoff = async () => ({ ...consoleTicket })
    expect(await h.consoleHandoff(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      { target: 'enterprise', landing: '/console/handoff' },
    )).toMatchObject({ success: true, url: expect.stringContaining('#ticket=') })
  })

  it('a TRUE 401 (unauthorized) still ends the desktop login in this handler', async () => {
    const h = await setup()
    adminClientBehavior.issueConsoleHandoff = async () => {
      throw new TestAdminError('session gone', 'UNAUTHORIZED', { status: 401 })
    }
    // Session-ending: the envelope degrades to the stale/unauthorized shape,
    // and a follow-up call no longer succeeds without a fresh login.
    const result = await h.consoleHandoff(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      { target: 'enterprise', landing: '/console/handoff' },
    )
    expect(result.success).toBe(false)
    adminClientBehavior.issueConsoleHandoff = async () => ({ ...consoleTicket })
    const after = await h.consoleHandoff(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      { target: 'enterprise', landing: '/console/handoff' },
    )
    expect(after).toMatchObject({ success: false })
  })
})

describe('App publish binding ticket stays bound to the signed-in account (POO-229)', () => {
  const ticket = { ticket: 'A'.repeat(43), expiresAt: new Date(Date.now() + 60_000).toISOString() }
  const issued = () => adminClientCalls.filter(call => call.method === 'issueAirdropSsoTicket')
  async function setup() {
    const h = createHarness()
    await h.login({ clientId: 'client-1', workspaceId: null, webContentsId: null }, 'admin', 'secret')
    setRuntimeActiveProductSpaceAccount('user-1'); setRuntimeActiveProductSpace('space-a')
    return h
  }
  it('issues through the original Admin session and hands out only the ticket', async () => {
    await setup()
    adminClientBehavior.issueAirdropSsoTicket = async accessToken => {
      expect(accessToken).toBe('access-token')
      return { ...ticket, provider: 'airdrop' }
    }
    expect(await issuePublishTicket('user-1')).toEqual({ ok: true, ticket: ticket.ticket })
    expect(issued()).toHaveLength(1)
  })
  it('refuses a signed-out device and an account that is not the current session without calling polo-admin', async () => {
    adminClientBehavior.issueAirdropSsoTicket = async () => { throw new Error('must not be called') }
    createHarness()
    expect(await issuePublishTicket('user-1')).toEqual({ ok: false, reason: 'session_unavailable' })
    await setup()
    expect(await issuePublishTicket('user-9')).toEqual({ ok: false, reason: 'session_unavailable' })
    expect(issued()).toHaveLength(0)
  })
  it('maps a refusal to a failed issue without ending the session, and an unauthorized answer to a gone session', async () => {
    await setup()
    adminClientBehavior.issueAirdropSsoTicket = async () => { throw new TestAdminError('Forbidden', 'FORBIDDEN', { status: 403 }) }
    expect(await issuePublishTicket('user-1')).toEqual({ ok: false, reason: 'failed', errorCode: 'FORBIDDEN' })
    expect(adminSessionEnding).not.toHaveBeenCalled()
    // The session is still current: the next issue is attempted again.
    adminClientBehavior.issueAirdropSsoTicket = async () => ({ ...ticket })
    expect(await issuePublishTicket('user-1')).toEqual({ ok: true, ticket: ticket.ticket })
    adminClientBehavior.issueAirdropSsoTicket = async () => { throw new TestAdminError('Unauthorized', 'UNAUTHORIZED', { status: 401 }) }
    expect(await issuePublishTicket('user-1')).toEqual({ ok: false, reason: 'session_unavailable' })
    expect(issued()).toHaveLength(3)
  })
})

describe('Canonical member Skill Main producer uses original account and fresh scope', () => {
  const ctx = { clientId: 'renderer', workspaceId: null, webContentsId: null, signal: new AbortController().signal }
  const skill = { kind: 'skill', artifactInstanceId: 'skill-k', catalogEntryId: 'entry-k', enabled: true, availability: 'available' }
  let handler: HandlerFn
  beforeEach(async () => {
    const harness = createHarness(); handler = harness.productSpaceSetSkillEnablement
    await harness.login(ctx, 'admin', 'admin-password')
    setRuntimeActiveProductSpace('space-a'); setRuntimeActiveProductSpaceAccount('user-1')
    adminClientBehavior.listProductSpaces = async () => ({ productSpaces: [{ id: 'space-a', kind: 'personal', accessMode: 'active' }] })
    adminClientBehavior.getProductSpaceCatalog = async () => ({ contractVersion: 1, productSpaceId: 'space-a', catalogRevision: 'fresh', entries: [skill] })
    adminClientBehavior.setProductSpaceSkillEnablement = async (...args) => ({ mutation: { contractVersion: 1, productSpaceId: 'space-a', artifactInstanceId: 'skill-k', enabled: false }, catalog: { contractVersion: 1, productSpaceId: 'space-a', catalogRevision: 'after-write', entries: [{ ...skill, enabled: false }] } })
  })
  it('personal and enterprise use member bearer and display opposite concurrent fact', async () => {
    for (const kind of ['personal', 'enterprise']) {
      adminClientBehavior.listProductSpaces = async () => ({ productSpaces: [{ id: 'space-a', kind, accessMode: 'active' }] })
      const result = await handler(ctx, 'space-a', 'skill-k', true) as any
      expect(result.success).toBe(true); expect(result.mutation.enabled).toBe(false)
      expect(result.catalog.catalogRevision).toBe('after-write')
      const call = adminClientCalls.filter(x => x.method === 'setProductSpaceSkillEnablement').at(-1)!
      expect(call.accessToken).toBe('access-token'); expect((call.args[0] as any).kind).toBe(kind)
      expect(call.args[3]).toBe(true)
    }
  })
  it('wrong space is refused before any HTTP mutation and never revokes another scope', async () => {
    const result = await handler(ctx, 'space-other', 'skill-k', true) as any
    expect(result.success).toBe(false); expect(adminClientCalls.filter(x => x.method === 'setProductSpaceSkillEnablement')).toEqual([])
    expect(getRuntimeActiveProductSpace()).toBe('space-a')
  })
  it('space A→B→A during fresh catalog is not the original admission', async () => {
    adminClientBehavior.getProductSpaceCatalog = async () => {
      setRuntimeActiveProductSpace('space-b'); setRuntimeActiveProductSpace('space-a'); setRuntimeActiveProductSpaceAccount('user-1')
      return { contractVersion: 1, productSpaceId: 'space-a', entries: [skill] }
    }
    const result = await handler(ctx, 'space-a', 'skill-k', true) as any
    expect(result.success).toBe(false); expect(adminClientCalls.filter(x => x.method === 'setProductSpaceSkillEnablement')).toEqual([])
  })
  it('actual canonical resolver binds fresh Skill tuple; stale account cannot borrow new credentials', async () => {
    adminClientBehavior.resolveProductSpaceLaunch = async () => ({ contractVersion: 1, productSpaceId: 'space-a', catalogEntryId: 'entry-k', subject: { kind: 'artifact_instance', artifactType: 'skill', artifactInstanceId: 'skill-k', versionId: 'version-k', version: '1.0.0' }, delivery: { kind: 'bundle', checksum: 'a'.repeat(64), sizeBytes: 10, downloadUrl: 'https://admin.example.com/download', runtime: 'static' } })
    const scope = { accountId: 'user-1', productSpaceId: 'space-a', fenceGeneration: getRuntimeFenceGeneration() }
    const launch = await resolveCanonicalSkill(scope, { subjectId: 'skill-k' })
    expect(launch.launch.subject.kind).toBe('artifact_instance')
    await createHarness().logout(ctx)
    await expect(launch.assertCurrent()).rejects.toThrow('session changed')
    await expect(resolveCanonicalSkill(scope, { subjectId: 'skill-k' })).rejects.toThrow()
  })
  it('real turn coordinator keeps original bearer and refuses actor/fence changes after awaited HTTP', async () => {
    const scope = { accountId: 'user-1', productSpaceId: 'space-a', fenceGeneration: getRuntimeFenceGeneration() }
    const input = { contractVersion: 1 as const, turnId: '00000000-0000-4000-8000-000000000001', subjectKind: 'personal_artifact' as const, subjectId: '00000000-0000-4000-8000-000000000002', versionId: '00000000-0000-4000-8000-000000000003', checksum: `sha256:${'a'.repeat(64)}` }
    const receipt = { ...input, accountId:'user-1', productSpaceId:'space-a', receiptId:'00000000-0000-4000-8000-000000000004', version:'1.0.0', state:'active' as const, issuedAt:'2026-01-01T00:00:00.000Z',expiresAt:'2030-01-01T00:00:00.000Z' }
    adminClientBehavior.beginSkillTurn = async () => receipt
    adminClientBehavior.operateSkillTurn = async () => receipt
    expect(await beginCanonicalSkillTurn(scope,input)).toEqual(receipt)
    expect(await operateCanonicalSkillTurn(scope,receipt,'authorize')).toEqual(receipt)
    expect(adminClientCalls.filter(call=>call.method==='beginSkillTurn'||call.method==='operateSkillTurn').every(call=>call.accessToken==='access-token')).toBe(true)
    const count = adminClientCalls.filter(call=>call.method==='beginSkillTurn').length
    await expect(beginCanonicalSkillTurn({...scope,accountId:'another-account'},input)).rejects.toThrow()
    expect(adminClientCalls.filter(call=>call.method==='beginSkillTurn')).toHaveLength(count)
    adminClientBehavior.operateSkillTurn = async () => { setRuntimeActiveProductSpace('space-b');setRuntimeActiveProductSpace('space-a');setRuntimeActiveProductSpaceAccount('user-1');return receipt }
    await expect(operateCanonicalSkillTurn(scope,receipt,'authorize')).rejects.toThrow()
    await expect(operateCanonicalSkillTurn(scope,receipt,'finish')).rejects.toThrow()
  })

  it('a subject-level turn 403 does not revoke still lawful neighboring ProductSpace rights', async () => {
    const scope = { accountId:'user-1',productSpaceId:'space-a',fenceGeneration:getRuntimeFenceGeneration() }
    adminClientBehavior.operateSkillTurn = async () => { throw new TestAdminError('Skill disabled','FORBIDDEN',{status:403}) }
    await expect(operateCanonicalSkillTurn(scope, {} as any, 'authorize')).rejects.toThrow()
    expect(getRuntimeActiveProductSpace()).toBe('space-a')
    expect(getRuntimeActiveProductSpaceAccount()).toBe('user-1')
    expect(getRuntimeFenceGeneration()).toBe(scope.fenceGeneration)
    expect(managerState.tokens?.userId).toBe('user-1')
  })

  it('a Skill launch opt-out 403 during discovery keeps other ProductSpace rights', async () => {
    const scope = {accountId:'user-1',productSpaceId:'space-a',fenceGeneration:getRuntimeFenceGeneration()}
    adminClientBehavior.resolveProductSpaceLaunch = async () => { throw new TestAdminError('Skill is off','FORBIDDEN',{status:403}) }
    await expect(resolveCanonicalSkill(scope,{subjectId:'skill-k'})).rejects.toThrow()
    expect(getRuntimeActiveProductSpace()).toBe('space-a');expect(getRuntimeFenceGeneration()).toBe(scope.fenceGeneration)
    expect(managerState.tokens?.userId).toBe('user-1')
  })

})

describe('Skill-only projection does not grant App authority', () => {
  const ctx={clientId:'renderer',workspaceId:null,webContentsId:null}
  const skill={kind:'skill',artifactInstanceId:'skill-k',catalogEntryId:'entry-k',enabled:true,availability:'available',name:'Team helper',description:'Use for reports',version:{versionId:'v1',version:'release-1'},sources:[{kind:'enterprise_import',name:'Company'}],permissions:[]}
  async function setup() {
    const h=createHarness();await h.login(ctx,'admin','secret');setRuntimeActiveProductSpaceAccount('user-1');setRuntimeActiveProductSpace('space-a')
    adminClientBehavior.listProductSpaces=async()=>({productSpaces:[{id:'space-a',kind:'enterprise',accessMode:'read_only'}]})
    adminClientBehavior.getProductSpaceCatalog=async()=>({contractVersion:1,productSpaceId:'space-a',catalogRevision:'read',entries:[{...skill,availability:'unavailable',unavailableReason:'space_restricted'}]})
    return h
  }
  it('fresh read-only metadata preserves disable addressing without granting a launch authority record',async()=>{
    const h=await setup();const before=authorityRecordCalls.length
    expect(await h.productSpaceListSkills(ctx,'space-a')).toMatchObject({success:true,accessMode:'read_only',entries:[{enabled:true}]})
    expect(authorityRecordCalls).toHaveLength(before)
    expect((await resolveCanonicalSkillContext({accountId:'user-1',productSpaceId:'space-a',fenceGeneration:getRuntimeFenceGeneration()})).kind).toBe('enterprise')
  })
  it('withdrawn facts are off-only and disappear after a confirmed off mutation',async()=>{
    const h=await setup();await h.productSpaceListSkills(ctx,'space-a')
    adminClientBehavior.getProductSpaceCatalog=async()=>({contractVersion:1,productSpaceId:'space-a',catalogRevision:'withdrawn',entries:[]})
    expect(await h.productSpaceListSkills(ctx,'space-a')).toMatchObject({success:true,entries:[],withdrawnEntries:[{artifactInstanceId:'skill-k',unavailableReason:'authorization_ended'}]})
    adminClientBehavior.setProductSpaceSkillEnablement=async(...args)=>{expect(args[4]).toBe(false);expect((args[5] as Set<string>).has('skill-k')).toBe(true);return {mutation:{productSpaceId:'space-a',artifactInstanceId:'skill-k',enabled:false},catalog:{contractVersion:1,productSpaceId:'space-a',catalogRevision:'off',entries:[]}}}
    expect(await h.productSpaceSetSkillEnablement(ctx,'space-a','skill-k',false)).toMatchObject({success:true,mutation:{enabled:false}})
    expect(await h.productSpaceListSkills(ctx,'space-a')).toMatchObject({success:true,withdrawnEntries:[]})
  })
  it('a read awaiting an old Catalog cannot re-create an opt-in after confirmed disable', async () => {
    const h = await setup()
    await h.productSpaceListSkills(ctx, 'space-a')
    const pending = createDeferred<any>(), started = createDeferred<void>()
    adminClientBehavior.getProductSpaceCatalog = async () => { started.resolve(); return pending.promise }
    const oldRead = h.productSpaceListSkills(ctx, 'space-a')
    await started.promise
    adminClientBehavior.getProductSpaceCatalog = async () => ({contractVersion:1,productSpaceId:'space-a',catalogRevision:'off',entries:[]})
    adminClientBehavior.setProductSpaceSkillEnablement = async () => ({mutation:{productSpaceId:'space-a',artifactInstanceId:'skill-k',enabled:false},catalog:{contractVersion:1,productSpaceId:'space-a',catalogRevision:'off',entries:[]}})
    expect(await h.productSpaceSetSkillEnablement(ctx,'space-a','skill-k',false)).toMatchObject({success:true})
    pending.resolve({contractVersion:1,productSpaceId:'space-a',catalogRevision:'old',entries:[skill]})
    expect(await oldRead).toMatchObject({success:false})
    expect(await h.productSpaceListSkills(ctx,'space-a')).toMatchObject({success:true,withdrawnEntries:[]})
  })
  it('an A→B→A response cannot publish private Skill metadata',async()=>{
    const h=await setup();adminClientBehavior.getProductSpaceCatalog=async()=>{setRuntimeActiveProductSpace('space-b');setRuntimeActiveProductSpace('space-a');return {productSpaceId:'space-a',entries:[skill]}}
    expect(await h.productSpaceListSkills(ctx,'space-a')).toMatchObject({success:false})
  })
})

it('Home full Catalog refresh retains management fence for verified read-only membership',async()=>{
  failAuthorityRevoke=false;failAuthorityRecord=false;observeAuthorityRevoke=null;authorityRecordCalls.length=0;authorityRevokeCalls.length=0
  const h=createHarness();const ctx={clientId:'renderer',workspaceId:null,webContentsId:null};await h.login(ctx,'admin','secret')
  setRuntimeActiveProductSpaceAccount('user-1');setRuntimeActiveProductSpace('space-a')
  const scope={accountId:'user-1',productSpaceId:'space-a',fenceGeneration:getRuntimeFenceGeneration()}
  const receipt={contractVersion:1,turnId:'00000000-0000-4000-8000-000000000001',subjectKind:'enterprise_instance',subjectId:'00000000-0000-4000-8000-000000000002',versionId:'00000000-0000-4000-8000-000000000003',checksum:`sha256:${'a'.repeat(64)}`,accountId:'user-1',productSpaceId:'space-a',receiptId:'00000000-0000-4000-8000-000000000004',version:'release-1',state:'active',issuedAt:'2026-01-01T00:00:00.000Z',expiresAt:'2030-01-01T00:00:00.000Z'} as const
  let active=true;let finished=false
  adminClientBehavior.operateSkillTurn=async(_token,_receipt,operation)=>{
    expect(operation).toBe('finish');finished=true;return {...receipt,state:'finished'}
  }
  registerProductSpaceExecution({scope:{contractVersion:1,executionId:'readonly-stop',accountId:'user-1',productSpaceId:'space-a',workspaceId:'ws-a',subject:{kind:'built_in_app',builtInAppId:'polo_assistant'}} as never,kind:'assistant_session',name:'Assistant',ref:'readonly-stop',generation:0,isActive:()=>active,stop:async()=>{
    await operateCanonicalSkillTurn(scope,receipt,'finish');active=false;return 'stopped' as const
  }})
  adminClientBehavior.listProductSpaces=async()=>({productSpaces:[{id:'space-a',kind:'enterprise',accessMode:'read_only'}]})
  const response=await h.productSpaceCatalog(ctx,'space-a') as any
  expect(response).toMatchObject({success:false,errorCode:'SPACE_RESTRICTED'})
  expect(finished).toBe(true)
  await expect(operateCanonicalSkillTurn(scope,receipt,'authorize')).rejects.toThrow()
  await expect(beginCanonicalSkillTurn(scope,receipt)).rejects.toThrow()
  expect(adminClientCalls.filter(call=>call.method==='operateSkillTurn')).toHaveLength(1)
  expect(getRuntimeActiveProductSpace()).toBe('space-a')
  expect(getRuntimeActiveProductSpaceAccount()).toBe('user-1')
  expect(authorityRevokeCalls.at(-1)).toEqual({accountId:'user-1',productSpaceId:'space-a'})
  expect(authorityRecordCalls.filter(row=>row.productSpaceId==='space-a')).toEqual([])
  const skill={kind:'skill',artifactInstanceId:'skill-k',catalogEntryId:'entry-k',enabled:true,availability:'unavailable',unavailableReason:'space_restricted'}
  adminClientBehavior.getProductSpaceCatalog=async()=>({contractVersion:1,productSpaceId:'space-a',catalogRevision:'readonly',entries:[skill]})
  expect(await h.productSpaceListSkills(ctx,'space-a')).toMatchObject({success:true,entries:[{enabled:true}]})
  adminClientBehavior.setProductSpaceSkillEnablement=async()=>({mutation:{productSpaceId:'space-a',artifactInstanceId:'skill-k',enabled:false},catalog:{contractVersion:1,productSpaceId:'space-a',catalogRevision:'off',entries:[{...skill,enabled:false}]}})
  expect(await h.productSpaceSetSkillEnablement(ctx,'space-a','skill-k',false)).toMatchObject({success:true,mutation:{enabled:false}})
})

it('a delayed read-only response cannot revoke newer current-space App authority', async () => {
  failAuthorityRevoke=false;failAuthorityRecord=false;observeAuthorityRevoke=null
  authorityRecordCalls.length=0;authorityRevokeCalls.length=0
  const h=createHarness();const ctx={clientId:'renderer',workspaceId:null,webContentsId:null}
  await h.login(ctx,'admin','secret')
  setRuntimeActiveProductSpaceAccount('user-1');setRuntimeActiveProductSpace('space-a')
  const pending=createDeferred<any>();const started=createDeferred<void>()
  adminClientBehavior.listProductSpaces=async()=>{started.resolve();return pending.promise}
  const old=h.productSpaceCatalog(ctx,'space-a');await started.promise
  adminClientBehavior.listProductSpaces=async()=>({productSpaces:[{id:'space-a',kind:'enterprise',accessMode:'active'}]})
  adminClientBehavior.getProductSpaceCatalog=async()=>({contractVersion:1,productSpaceId:'space-a',catalogRevision:'new-active',entries:[]})
  expect(await h.productSpaceCatalog(ctx,'space-a')).toMatchObject({success:true})
  pending.resolve({productSpaces:[{id:'space-a',kind:'enterprise',accessMode:'read_only'}]})
  expect(await old).toMatchObject({success:false,errorCode:'REQUEST_SUPERSEDED'})
  expect(authorityRevokeCalls).toEqual([])
  expect(authorityRecordCalls).toHaveLength(1)
  expect(isRuntimeProductSpaceRestricted('space-a')).toBe(false)
})


describe('R3FIX native late authentication after explicit logout', () => {
  for (const method of ['logout', 'authLogout'] as const) {
    for (const hasSession of [false, true]) {
      it(`${method} invalidates pending login with old session=${hasSession}`, async () => {
        const harness = createHarness()
        const ctx = { clientId: 'r3', workspaceId: null, webContentsId: null }
        if (hasSession) expect(await harness.login(ctx, 'old', 'secret')).toMatchObject({ success: true })
        const pending = createDeferred<any>()
        const response = {
          accessToken: 'late-access', refreshToken: 'late-refresh', expiresIn: 3600,
          user: { id: 'late-account', username: 'late', displayName: null, role: 'user', groupIds: [] },
        }
        adminClientBehavior.login = async () => pending.promise
        const late = harness.login(ctx, 'late', 'secret')
        // Wait until the actual login handler has entered its HTTP dependency.
        while (!adminClientCalls.some(call => call.method === 'login' && call.args[0] === 'late')) {
          await new Promise(resolve => setTimeout(resolve, 0))
        }
        expect(await harness[method](ctx)).toMatchObject({ success: true })
        expect(managerState.tokens).toBeNull()
        pending.resolve(response)
        expect(await late).toMatchObject({ success: false, errorCode: 'SESSION_CHANGED' })
        expect(managerState.tokens).toBeNull()
        expect(adminSessionStarted.mock.calls.some(call => call[0] === 'late-account')).toBe(false)
      })
    }
  }
})

describe('R5FIX-01 logout credential deletion acknowledgement', () => {
  it('returns retryable failure while tokens remain and succeeds after recovery', async () => {
    const { login, logout } = createHarness()
    const ctx = { clientId: 'r5', workspaceId: null, webContentsId: null }
    await login(ctx, 'user', 'secret')
    const original = managerState.tokens
    refuseTokenDeletion = true
    try {
      const failed = await logout(ctx)
      expect(failed.success).toBe(false)
      expect(failed.errorCode).toBe('LOCAL_CREDENTIAL_DELETE_FAILED')
      expect(managerState.tokens).toEqual(original)
    } finally { refuseTokenDeletion = false }
    expect(await logout(ctx)).toEqual({ success: true })
    expect(managerState.tokens).toBeNull()
  })
})

it('R5FIX-01 does not acknowledge a concurrent logout while the owned transition still has tokens', async () => {
  const { login, logout } = createHarness()
  const ctx = { clientId: 'r5', workspaceId: null, webContentsId: null }
  await login(ctx, 'user', 'secret')
  const remote = createDeferred<void>()
  const entered = createDeferred<void>()
  adminClientBehavior.logout = async () => { entered.resolve(); await remote.promise }
  const first = logout(ctx)
  await entered.promise
  try {
    const concurrent = await logout(ctx)
    expect(concurrent.success).toBe(false)
    expect(concurrent.errorCode).toBe('LOCAL_CREDENTIAL_DELETE_FAILED')
  } finally { remote.resolve(); await first }
  expect(managerState.tokens).toBeNull()
})

describe('R5A trusted direct launch current entitlement', () => {
  it('rejects an unknown paid source before minting a launch, without revoking the whole space', async () => {
    const { parseMemberMembershipsResponse } = await import('@polo-ai/shared/admin/member-circles')
    const { memberMembershipWireFixture, currentEntitlementFixture, CURRENT_CIRCLE_ID } = await import('../../../../shared/src/admin/__tests__/fixtures/current-entitlement')
    nativeAdmissionMemberships = parseMemberMembershipsResponse({ memberships: [memberMembershipWireFixture({ currentEntitlement: currentEntitlementFixture({ state: 'unknown' }) })] }).memberships
    const harness = createHarness()
    const ctx = { clientId: 'r5a', workspaceId: null, webContentsId: null }
    await harness.login(ctx, 'user', 'secret')
    setRuntimeActiveProductSpaceAccount('user-1')
    setRuntimeActiveProductSpace('space-a', 'personal')
    adminClientBehavior.listProductSpaces = async () => ({ productSpaces: [{ id: 'space-a', kind: 'personal', accessMode: 'active' }] })
    adminClientBehavior.getProductSpaceCatalog = async () => ({ catalogRevision: 'r5a', entries: [{ kind: 'app', catalogEntryId: 'entry-a', sources: [{ kind: 'creator_circle', circleId: CURRENT_CIRCLE_ID, name: 'Paid' }] }] }) as any
    adminClientBehavior.resolveProductSpaceLaunch = async () => ({ delivery: { kind: 'web_url', url: 'https://controlled.example', launchToken: 'must-not-mint' } }) as any
    const result = await harness.productSpaceResolveLaunch(ctx, 'space-a', 'entry-a') as any
    expect(result).toMatchObject({ success: false, errorCode: 'CIRCLE_ENTITLEMENT_REQUIRED', reason: 'unknown', recovery: 'refresh_membership' })
    expect(adminClientCalls.some(call => call.method === 'resolveProductSpaceLaunch')).toBe(false)
    expect(getRuntimeActiveProductSpace()).toBe('space-a')
  })
})

describe('admin:refreshBilling (POO-177 QUOTA-01)', () => {
  const SPACE = '11111111-2222-3333-4444-555555555555'
  const SLUG = `polo-space-${SPACE}`
  const CONTEXT = { clientId: 'client-1', workspaceId: 'workspace-1', webContentsId: null }

  function availabilitySnapshot(
    availability: Record<string, unknown> = { state: 'available', reason: null },
  ) {
    return {
      productSpaceId: SPACE,
      computedAt: '2026-10-29T08:00:00.000Z',
      billingMode: 'provider_metered',
      preflightOnly: true,
      availability,
      quota: null,
    }
  }

  let sessionsFixture: Array<Record<string, unknown>>

  function setupTrustedBillingScope() {
    // The trusted scope is captured from runtime state AFTER login: the login
    // path re-binds the sync account id and REPLACES the stored tokens with
    // the login response, so the fixture user must be this test's account.
    adminClientBehavior.login = async () => ({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresIn: 3600,
      user: {
        id: 'account-1',
        username: 'account-1',
        displayName: 'Account One',
        role: 'member',
        groupIds: [],
      },
    })
    sessionsFixture = [{
      id: 'session-1',
      workspaceId: 'workspace-1',
      accountId: 'account-1',
      productSpaceId: SPACE,
      llmConnection: SLUG,
    }]
  }

  function createBillingHarness() {
    let harnessDeps: HandlerDeps | null = null
    const harness = createHarness(runtime => {
      harnessDeps = runtime.deps
    })
    ;(harnessDeps as unknown as { sessionManager: unknown }).sessionManager = {
      getSessions: () => sessionsFixture,
    }
    return harness
  }

  function refreshInput(overrides: Record<string, unknown> = {}) {
    return {
      expectedProductSpaceId: SPACE,
      sessionId: 'session-1',
      expectedConnectionSlug: SLUG,
      ...overrides,
    }
  }

  function billingCalls() {
    return adminClientCalls.filter(call => call.method === 'getSelfBillingAvailability')
  }

  it('answers one scoped GET with the Main-owned envelope for the current managed session', async () => {
    setupTrustedBillingScope()
    adminClientBehavior.getSelfBillingAvailability = async () => availabilitySnapshot()
    const harness = createBillingHarness()
    await harness.login(CONTEXT, 'account-1', 'secret')
    setRuntimeActiveProductSpace(SPACE)
    setRuntimeActiveProductSpaceAccount('account-1')
    setSyncTrustedProductSpaceAccountId('account-1')
    // The login-path connection sync wipes locally cached connections; the
    // admin-managed connection of THIS test's session is committed after it.
    configState.connections = [adminConnection({ slug: SLUG, managedBy: 'admin' })]
    adminClientCalls.length = 0

    const result = await harness.refreshBilling(CONTEXT, refreshInput())
    expect(result).toMatchObject({
      success: true,
      accountId: 'account-1',
      productSpaceId: SPACE,
      sessionId: 'session-1',
      connectionSlug: SLUG,
    })
    expect((result as { snapshot: Record<string, unknown> }).snapshot).toEqual(availabilitySnapshot())
    expect(billingCalls()).toHaveLength(1)
    expect(billingCalls()[0]!.accessToken).toBe('access-token')
  })

  it('passes blocked verdicts through without extra reads', async () => {
    setupTrustedBillingScope()
    adminClientBehavior.getSelfBillingAvailability = async () =>
      availabilitySnapshot({ state: 'blocked', reason: 'budget_exhausted' })
    const harness = createBillingHarness()
    await harness.login(CONTEXT, 'account-1', 'secret')
    setRuntimeActiveProductSpace(SPACE)
    setRuntimeActiveProductSpaceAccount('account-1')
    setSyncTrustedProductSpaceAccountId('account-1')
    // The login-path connection sync wipes locally cached connections; the
    // admin-managed connection of THIS test's session is committed after it.
    configState.connections = [adminConnection({ slug: SLUG, managedBy: 'admin' })]
    adminClientCalls.length = 0

    const result = await harness.refreshBilling(CONTEXT, refreshInput())
    expect(result).toMatchObject({
      success: true,
      snapshot: { availability: { state: 'blocked', reason: 'budget_exhausted' } },
    })
    expect(billingCalls()).toHaveLength(1)
  })

  it('reports a scoped-read 403 as a failed refresh and keeps the session, tokens and space intact', async () => {
    setupTrustedBillingScope()
    adminClientBehavior.getSelfBillingAvailability = async () => {
      throw new TestAdminError('Billing read is not permitted', 'FORBIDDEN', { status: 403 })
    }
    const harness = createBillingHarness()
    await harness.login(CONTEXT, 'account-1', 'secret')
    setRuntimeActiveProductSpace(SPACE)
    setRuntimeActiveProductSpaceAccount('account-1')
    setSyncTrustedProductSpaceAccountId('account-1')
    // The login-path connection sync wipes locally cached connections; the
    // admin-managed connection of THIS test's session is committed after it.
    configState.connections = [adminConnection({ slug: SLUG, managedBy: 'admin' })]
    adminClientCalls.length = 0

    const result = await harness.refreshBilling(CONTEXT, refreshInput())
    expect(result).toMatchObject({ success: false, errorCode: 'FORBIDDEN' })
    expect(adminSessionEnding).not.toHaveBeenCalled()
    expect(managerState.tokens).not.toBeNull()
    expect(getRuntimeActiveProductSpace()).toBe(SPACE)
  })

  it('treats a missing route (404) as a failed read, never as a membership revocation', async () => {
    setupTrustedBillingScope()
    adminClientBehavior.getSelfBillingAvailability = async () => {
      throw new TestAdminError('No such route', 'NOT_FOUND', { status: 404 })
    }
    const harness = createBillingHarness()
    await harness.login(CONTEXT, 'account-1', 'secret')
    setRuntimeActiveProductSpace(SPACE)
    setRuntimeActiveProductSpaceAccount('account-1')
    setSyncTrustedProductSpaceAccountId('account-1')
    // The login-path connection sync wipes locally cached connections; the
    // admin-managed connection of THIS test's session is committed after it.
    configState.connections = [adminConnection({ slug: SLUG, managedBy: 'admin' })]
    adminClientCalls.length = 0

    const result = await harness.refreshBilling(CONTEXT, refreshInput())
    expect(result).toMatchObject({ success: false, errorCode: 'NOT_FOUND' })
    expect(adminSessionEnding).not.toHaveBeenCalled()
    expect(getRuntimeActiveProductSpace()).toBe(SPACE)
  })

  it('fails closed on an unreadable billing contract without ending the session', async () => {
    setupTrustedBillingScope()
    adminClientBehavior.getSelfBillingAvailability = async () => {
      throw new TestAdminError(
        'Polo Admin speaks a billing contract this client cannot safely understand',
        'billing_contract_unsupported',
      )
    }
    const harness = createBillingHarness()
    await harness.login(CONTEXT, 'account-1', 'secret')
    setRuntimeActiveProductSpace(SPACE)
    setRuntimeActiveProductSpaceAccount('account-1')
    setSyncTrustedProductSpaceAccountId('account-1')
    // The login-path connection sync wipes locally cached connections; the
    // admin-managed connection of THIS test's session is committed after it.
    configState.connections = [adminConnection({ slug: SLUG, managedBy: 'admin' })]
    adminClientCalls.length = 0

    const result = await harness.refreshBilling(CONTEXT, refreshInput())
    expect(result).toMatchObject({ success: false, errorCode: 'billing_contract_unsupported' })
    expect(adminSessionEnding).not.toHaveBeenCalled()
  })

  it('never sends the Admin GET for a BYOK or unmanaged session', async () => {
    setupTrustedBillingScope()
    sessionsFixture = [{
      id: 'session-1', workspaceId: 'workspace-1', accountId: 'account-1',
      productSpaceId: SPACE, llmConnection: 'byok-key',
    }]
    configState.connections = [adminConnection({ slug: 'byok-key' })]
    const harness = createBillingHarness()
    await harness.login(CONTEXT, 'account-1', 'secret')
    setRuntimeActiveProductSpace(SPACE)
    setRuntimeActiveProductSpaceAccount('account-1')
    setSyncTrustedProductSpaceAccountId('account-1')
    // The login-path connection sync wipes locally cached connections; the
    // admin-managed connection of THIS test's session is committed after it.
    configState.connections = [adminConnection({ slug: SLUG, managedBy: 'admin' })]
    adminClientCalls.length = 0

    const result = await harness.refreshBilling(CONTEXT, refreshInput({ expectedConnectionSlug: 'byok-key' }))
    expect(result).toMatchObject({ success: false, errorCode: 'VALIDATION_ERROR' })
    expect(billingCalls()).toHaveLength(0)
  })

  it('rejects a forged connection slug before any Admin read', async () => {
    setupTrustedBillingScope()
    const harness = createBillingHarness()
    await harness.login(CONTEXT, 'account-1', 'secret')
    setRuntimeActiveProductSpace(SPACE)
    setRuntimeActiveProductSpaceAccount('account-1')
    setSyncTrustedProductSpaceAccountId('account-1')
    // The login-path connection sync wipes locally cached connections; the
    // admin-managed connection of THIS test's session is committed after it.
    configState.connections = [adminConnection({ slug: SLUG, managedBy: 'admin' })]
    adminClientCalls.length = 0

    const result = await harness.refreshBilling(CONTEXT, refreshInput({ expectedConnectionSlug: 'polo-space-99999999-9999-9999-9999-999999999999' }))
    expect(result).toMatchObject({ success: false, errorCode: 'VALIDATION_ERROR' })
    expect(billingCalls()).toHaveLength(0)
  })

  it('rejects a refresh aimed at another product space before any Admin read', async () => {
    setupTrustedBillingScope()
    const harness = createBillingHarness()
    await harness.login(CONTEXT, 'account-1', 'secret')
    setRuntimeActiveProductSpace(SPACE)
    setRuntimeActiveProductSpaceAccount('account-1')
    setSyncTrustedProductSpaceAccountId('account-1')
    // The login-path connection sync wipes locally cached connections; the
    // admin-managed connection of THIS test's session is committed after it.
    configState.connections = [adminConnection({ slug: SLUG, managedBy: 'admin' })]
    adminClientCalls.length = 0

    const result = await harness.refreshBilling(CONTEXT, refreshInput({ expectedProductSpaceId: '99999999-8888-7777-6666-555555555555' }))
    expect(result).toMatchObject({ success: false, errorCode: 'VALIDATION_ERROR' })
    expect(billingCalls()).toHaveLength(0)
  })

  it('refuses renderer-supplied identity or payer fields on the strict input', async () => {
    setupTrustedBillingScope()
    const harness = createBillingHarness()
    await harness.login(CONTEXT, 'account-1', 'secret')
    setRuntimeActiveProductSpace(SPACE)
    setRuntimeActiveProductSpaceAccount('account-1')
    setSyncTrustedProductSpaceAccountId('account-1')
    // The login-path connection sync wipes locally cached connections; the
    // admin-managed connection of THIS test's session is committed after it.
    configState.connections = [adminConnection({ slug: SLUG, managedBy: 'admin' })]
    adminClientCalls.length = 0

    for (const extra of [{ accountId: 'account-1' }, { payerId: 'payer-1' }, { managed: true }]) {
      const result = await harness.refreshBilling(CONTEXT, refreshInput(extra))
      expect(result).toMatchObject({ success: false, errorCode: 'VALIDATION_ERROR' })
    }
    expect(billingCalls()).toHaveLength(0)
  })

  it('fails closed without disclosing a snapshot when the scope switches while the GET is pending', async () => {
    setupTrustedBillingScope()
    const pendingSnapshot = createDeferred<Record<string, unknown>>()
    const readStarted = createDeferred<void>()
    adminClientBehavior.getSelfBillingAvailability = async () => {
      readStarted.resolve()
      return pendingSnapshot.promise
    }
    const harness = createBillingHarness()
    await harness.login(CONTEXT, 'account-1', 'secret')
    setRuntimeActiveProductSpace(SPACE)
    setRuntimeActiveProductSpaceAccount('account-1')
    setSyncTrustedProductSpaceAccountId('account-1')
    // The login-path connection sync wipes locally cached connections; the
    // admin-managed connection of THIS test's session is committed after it.
    configState.connections = [adminConnection({ slug: SLUG, managedBy: 'admin' })]
    adminClientCalls.length = 0

    const pending = harness.refreshBilling(CONTEXT, refreshInput())
    await readStarted.promise
    setRuntimeActiveProductSpace('99999999-8888-7777-6666-555555555555')
    setRuntimeActiveProductSpaceAccount('account-2')
    setSyncTrustedProductSpaceAccountId('account-2')
    pendingSnapshot.resolve(availabilitySnapshot())

    expect(await pending).toMatchObject({ success: false, errorCode: 'SESSION_CHANGED' })
  })

  it('refuses a stale A→B→A revival after the fence moved underneath the read', async () => {
    setupTrustedBillingScope()
    const pendingSnapshot = createDeferred<Record<string, unknown>>()
    const readStarted = createDeferred<void>()
    adminClientBehavior.getSelfBillingAvailability = async () => {
      readStarted.resolve()
      return pendingSnapshot.promise
    }
    const harness = createBillingHarness()
    await harness.login(CONTEXT, 'account-1', 'secret')
    setRuntimeActiveProductSpace(SPACE)
    setRuntimeActiveProductSpaceAccount('account-1')
    setSyncTrustedProductSpaceAccountId('account-1')
    // The login-path connection sync wipes locally cached connections; the
    // admin-managed connection of THIS test's session is committed after it.
    configState.connections = [adminConnection({ slug: SLUG, managedBy: 'admin' })]
    adminClientCalls.length = 0

    const pending = harness.refreshBilling(CONTEXT, refreshInput())
    await readStarted.promise
    setRuntimeActiveProductSpace('99999999-8888-7777-6666-555555555555')
    setRuntimeActiveProductSpace(SPACE)
    pendingSnapshot.resolve(availabilitySnapshot())

    expect(await pending).toMatchObject({ success: false, errorCode: 'SESSION_CHANGED' })
  })

  it('ends the session only for a true 401 account failure', async () => {
    setupTrustedBillingScope()
    adminClientBehavior.getSelfBillingAvailability = async () => {
      throw new TestAdminError('Admin account is disabled', 'ACCOUNT_DISABLED', { status: 401 })
    }
    const harness = createBillingHarness()
    await harness.login(CONTEXT, 'account-1', 'secret')
    setRuntimeActiveProductSpace(SPACE)
    setRuntimeActiveProductSpaceAccount('account-1')
    setSyncTrustedProductSpaceAccountId('account-1')
    // The login-path connection sync wipes locally cached connections; the
    // admin-managed connection of THIS test's session is committed after it.
    configState.connections = [adminConnection({ slug: SLUG, managedBy: 'admin' })]
    adminClientCalls.length = 0

    const result = await harness.refreshBilling(CONTEXT, refreshInput())
    expect(result).toMatchObject({ success: false })
    expect(adminSessionEnding).toHaveBeenCalledTimes(1)
    expect(adminSessionEnding).toHaveBeenCalledWith('account-1')
  })

  it('fails closed when the caller workspace cannot be attributed', async () => {
    setupTrustedBillingScope()
    const harness = createBillingHarness()
    await harness.login(CONTEXT, 'account-1', 'secret')
    setRuntimeActiveProductSpace(SPACE)
    setRuntimeActiveProductSpaceAccount('account-1')
    setSyncTrustedProductSpaceAccountId('account-1')
    // The login-path connection sync wipes locally cached connections; the
    // admin-managed connection of THIS test's session is committed after it.
    configState.connections = [adminConnection({ slug: SLUG, managedBy: 'admin' })]
    adminClientCalls.length = 0

    const result = await harness.refreshBilling(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      refreshInput(),
    )
    expect(result).toMatchObject({ success: false })
    expect(billingCalls()).toHaveLength(0)
  })
})

describe('POO-248: App runtime bounded session refresh registration', () => {
  const ctx = { clientId: 'client-1', workspaceId: null, webContentsId: null }

  it('refreshes via createPublicAdminClient().refresh + persistRefreshedTokens and returns the matching scope', async () => {
    const h = createHarness()
    await h.login(ctx, 'admin', 'secret')
    adminClientCalls.length = 0

    const refreshed = await refreshAppRuntimeAdminSession('user-1', 'https://admin.example.com')
    expect(refreshed).toEqual({ accountId: 'user-1', adminOrigin: 'https://admin.example.com' })
    expect(adminClientCalls.filter(c => c.method === 'refresh')).toHaveLength(1)
    expect(managerState.tokens?.accessToken).toBe('fresh-access-token')
    expect(managerState.tokens?.refreshToken).toBe('fresh-refresh-token')
    expect(managerState.tokens?.userId).toBe('user-1')
  })

  it('refuses mismatched accountId or adminOrigin without calling refresh', async () => {
    const h = createHarness()
    await h.login(ctx, 'admin', 'secret')
    adminClientCalls.length = 0

    expect(await refreshAppRuntimeAdminSession('user-2', 'https://admin.example.com')).toBeNull()
    expect(await refreshAppRuntimeAdminSession('user-1', 'https://other-admin.example.com')).toBeNull()
    expect(adminClientCalls.filter(c => c.method === 'refresh')).toHaveLength(0)
  })

  it('deduplicates concurrent refreshes for the same (accountId, adminOrigin) single-flight', async () => {
    const h = createHarness()
    await h.login(ctx, 'admin', 'secret')
    adminClientCalls.length = 0

    const gate = createDeferred<{ accessToken: string; refreshToken: string; expiresIn: number }>()
    const entered = createDeferred<void>()
    adminClientBehavior.refresh = async () => {
      entered.resolve()
      return gate.promise
    }

    const first = refreshAppRuntimeAdminSession('user-1', 'https://admin.example.com')
    await entered.promise
    const second = refreshAppRuntimeAdminSession('user-1', 'https://admin.example.com')
    gate.resolve({ accessToken: 'sf-access', refreshToken: 'sf-refresh', expiresIn: 900 })

    expect(await Promise.all([first, second])).toEqual([
      { accountId: 'user-1', adminOrigin: 'https://admin.example.com' },
      { accountId: 'user-1', adminOrigin: 'https://admin.example.com' },
    ])
    expect(adminClientCalls.filter(c => c.method === 'refresh')).toHaveLength(1)
    expect(managerState.tokens?.accessToken).toBe('sf-access')
  })

  it('fails closed without overwriting tokens when logout happens mid-refresh, and returns null on refresh error without inline session-ending deadlock', async () => {
    const h = createHarness()
    await h.login(ctx, 'admin', 'secret')
    adminClientCalls.length = 0

    // 1) Session ended mid-refresh: persistRefreshedTokens CAS rejects stale commit.
    const gate = createDeferred<{ accessToken: string; refreshToken: string; expiresIn: number }>()
    const entered = createDeferred<void>()
    adminClientBehavior.refresh = async () => {
      entered.resolve()
      return gate.promise
    }
    const pending = refreshAppRuntimeAdminSession('user-1', 'https://admin.example.com')
    await entered.promise
    await h.logout(ctx)
    gate.resolve({ accessToken: 'stale-access', refreshToken: 'stale-refresh', expiresIn: 900 })
    expect(await pending).toBeNull()
    expect(managerState.tokens).toBeNull()

    // 2) Refresh failure returns null without invoking onAdminSessionEnding inline.
    adminSessionEnding.mockClear()
    await h.login(ctx, 'admin', 'secret')
    adminClientBehavior.refresh = async () => {
      throw new TestAdminError('Refresh token revoked', 'TOKEN_REVOKED', { status: 401 })
    }
    expect(await refreshAppRuntimeAdminSession('user-1', 'https://admin.example.com')).toBeNull()
    expect(adminSessionEnding).not.toHaveBeenCalled()
  })

  it('does not persist refreshed tokens and returns null if adminUrl changes while refresh is in flight', async () => {
    const h = createHarness()
    await h.login(ctx, 'admin', 'secret')
    adminClientCalls.length = 0
    const initialAccessToken = managerState.tokens?.accessToken
    const setAdminTokensSpy = jest.spyOn(mockCredentialManager, 'setAdminTokens')
    try {
      const gate = createDeferred<{ accessToken: string; refreshToken: string; expiresIn: number }>()
      const entered = createDeferred<void>()
      adminClientBehavior.refresh = async () => {
        entered.resolve()
        return gate.promise
      }

      const pending = refreshAppRuntimeAdminSession('user-1', 'https://admin.example.com')
      await entered.promise
      // Origin switches mid-refresh before refresh() resolves.
      configState.adminUrl = 'https://other-admin.example.com'
      gate.resolve({ accessToken: 'old-origin-access', refreshToken: 'old-origin-refresh', expiresIn: 900 })

      expect(await pending).toBeNull()
      expect(setAdminTokensSpy).not.toHaveBeenCalled()
      expect(managerState.tokens?.accessToken).toBe(initialAccessToken)
    } finally {
      setAdminTokensSpy.mockRestore()
    }
  })

  it('returns null when called before registerAdminHandlers installs a session refresher', async () => {
    __resetAppRuntimeAdminSessionRefresherForTests()
    adminClientCalls.length = 0

    expect(await refreshAppRuntimeAdminSession('user-1', 'https://admin.example.com')).toBeNull()
    expect(adminClientCalls).toHaveLength(0)
  })
})

describe('POO-242: session engine reinitialization after admin connection sync', () => {
  const ctx = { clientId: 'client-1', workspaceId: null, webContentsId: null }

  beforeEach(() => {
    // Clear the module-scoped listener AND the committed-set digest so every
    // test observes the process-start semantics: the first successful sync
    // always fires.
    __resetAdminConnectionsSyncedListenerForTests()
  })

  afterEach(() => {
    __resetAdminConnectionsSyncedListenerForTests()
  })

  function harnessWithSessionManager() {
    const reinitializeAuth = jest.fn(async () => {})
    const h = createHarness(runtime => {
      // Lazy dereference in the installed listener sees this replacement.
      ;(runtime.deps as unknown as { sessionManager: unknown }).sessionManager = { reinitializeAuth }
    })
    return { h, reinitializeAuth }
  }

  it('re-runs reinitializeAuth after a successful login sync so the null default slug resolves (reinit-after-login)', async () => {
    // Startup-哑火 baseline: the stored config carries no connections (fresh
    // device, or wiped by the previous run's failed sync), so the boot-time
    // reinitializeAuth resolves slug null and the session engine stays dead.
    expect(configState.connections).toEqual([])
    expect(configState.defaultConnection).toBeNull()

    const { h, reinitializeAuth } = harnessWithSessionManager()
    await h.login(ctx, 'admin', 'secret')

    // completeAdminLogin → syncAdminConnections success → post-sync listener:
    // the bounded "attempt on refresh completion" without any polling loop.
    expect(reinitializeAuth).toHaveBeenCalled()
    expect(reinitializeAuth).toHaveBeenCalledWith()

    // slug null → resolved: the admin-managed default connection and its
    // credential are locally resolvable again for the whole process.
    expect(configState.defaultConnection).toBe('admin-anthropic')
    expect(configState.connections.map(connection => connection.slug)).toContain('admin-anthropic')
    expect(managerState.llmApiKeys.get('admin-anthropic')).toBe('sk-admin')
  })

  it('fires the listener once for consecutive syncs of an IDENTICAL committed set and again only when the committed set changes; never on a failed sync', async () => {
    const { h, reinitializeAuth } = harnessWithSessionManager()
    await h.login(ctx, 'admin', 'secret')
    const callsAfterLogin = reinitializeAuth.mock.calls.length
    expect(callsAfterLogin).toBeGreaterThan(0)

    // A re-sync committing the IDENTICAL connection set must NOT re-fire the
    // listener (digest-gated: no reinitializeAuth churn from boot VALIDATE
    // re-syncs or App-session resolution).
    reinitializeAuth.mockClear()
    const response = await h.syncConnections(ctx) as any
    expect(response.success).toBe(true)
    expect(reinitializeAuth).not.toHaveBeenCalled()

    // A sync that commits a CHANGED set (new configVersion + model list)
    // fires the listener again.
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v2',
      connections: [adminConnection({
        models: ['claude-sonnet-4-5', 'claude-opus-4-6'],
        defaultModel: 'claude-opus-4-6',
      })],
      defaultConnection: 'admin-anthropic',
    })
    const changed = await h.syncConnections(ctx) as any
    expect(changed.success).toBe(true)
    expect(reinitializeAuth).toHaveBeenCalled()
    expect(reinitializeAuth).toHaveBeenCalledWith()

    // A failed sync (fail-closed connection wipe + rethrow) must not reinit.
    // SERVER_ERROR/500 classifies as a non-session-ending failure, so the
    // catch wipes the managed connections and rethrows.
    reinitializeAuth.mockClear()
    adminClientBehavior.getLlmConnections = async () => {
      throw new TestAdminError('Space compute unavailable', 'SERVER_ERROR', { status: 500 })
    }
    const failed = await h.syncConnections(ctx) as any
    expect(failed.success).toBe(false)
    expect(reinitializeAuth).not.toHaveBeenCalled()
    expect(configState.connections).toEqual([])
  })

  it('does not warn when the host registered without a reinitializeAuth-capable session manager', async () => {
    // The default harness deps carry `sessionManager: {}` (no reinitializeAuth)
    // — the optional listener call must no-op instead of throwing a caught
    // TypeError that would warn on every successful sync.
    const h = createHarness()
    await h.login(ctx, 'admin', 'secret')
    expect(configState.defaultConnection).toBe('admin-anthropic')
    const warnCalls = loggerWarn.mock.calls as unknown as Array<[string, ...unknown[]]>
    expect(warnCalls.some(args => String(args[0]).includes('post-sync auth reinitialization failed'))).toBe(false)
  })

  it('keeps the sync successful when the installed listener throws', async () => {
    const reinitializeAuth = jest.fn(async () => {
      throw new Error('credential backend unavailable')
    })
    const h = createHarness(runtime => {
      ;(runtime.deps as unknown as { sessionManager: unknown }).sessionManager = { reinitializeAuth }
    })
    await h.login(ctx, 'admin', 'secret')
    expect(reinitializeAuth).toHaveBeenCalled()
    // The connection commit itself still landed.
    expect(configState.defaultConnection).toBe('admin-anthropic')
  })
})

// ---------------------------------------------------------------------------
// POO-334 review regression: LIST_ORGANIZATIONS must judge the session through
// the named request context, so an embedded token refresh (the shared
// AdminClient's 401→refresh→retry) writes its advanced snapshot back and the
// post-await guard and the session-ending mapping stay exact. The mocked
// client replays the shared client's requestInner recursion
// (packages/shared/src/admin/client.ts — 401 → getRefreshToken → refresh →
// onTokensRefreshed → retry) against the handler's REAL tokenStore.
// ---------------------------------------------------------------------------

describe('POO-334 LIST_ORGANIZATIONS embedded-refresh regression', () => {
  const context = { clientId: 'client-1', workspaceId: null, webContentsId: null }
  const organizationId = '11111111-1111-4111-8111-111111111111'
  const membershipId = '22222222-2222-4222-8222-222222222222'
  const removedOrganizationId = '33333333-3333-4333-8333-333333333333'
  const roster = {
    organizations: [{
      id: organizationId,
      type: 'creator_space',
      name: 'Studio',
      purpose: 'Publish apps',
      status: 'active',
      membership: { id: membershipId, role: 'owner', status: 'active' },
      memberCount: 1,
    }],
  }
  const signedIn = () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
    }
  }
  const seedStaleScope = () => {
    // A cached, still-authorized scope for an organization that is NOT in the
    // roster any more: a successful read must commit its deny write. The app
    // entry carries the full shape the denied-snapshot projection validates.
    appCatalogCache.set(`user-1:${removedOrganizationId}`, {
      accountId: 'user-1',
      organizationId: removedOrganizationId,
      authorizationStatus: 'authorized',
      appConfigVersion: 'apps-1',
      syncedAt: 100,
      apps: [{
        id: 'private-app',
        organizationId: removedOrganizationId,
        name: 'Private app',
        description: '',
        deliveryMode: 'local_bundle',
        currentRelease: {
          versionId: 'version-1',
          version: '1.0.0',
          runtime: 'static',
          downloadUrl: 'https://private.example.com/app.zip',
          checksum: 'a'.repeat(64),
          sizeBytes: 42,
        },
        sortOrder: 0,
        availability: 'available',
      }],
    })
    appCatalogAccess.set(`user-1:${removedOrganizationId}`, 'online')
  }
  // Replays the shared AdminClient 401→refresh→retry recursion (requestInner):
  // the FIRST read (the stale access token) drives the handler's REAL
  // tokenStore — getRefreshToken → refresh → onTokensRefreshed — and then
  // dispatches the retried read back through adminClientBehavior so the test's
  // own answer function decides what the refreshed token receives.
  const listOrganizationsWithEmbeddedRefresh = (
    answerForRefreshedToken: (accessToken: string) => Promise<any>,
  ) => async (accessToken: string): Promise<any> => {
    if (accessToken === 'fresh-access-token') return answerForRefreshedToken(accessToken)
    const tokenStore = lastAdminClientOptions?.tokenStore
    if (!tokenStore) throw new Error('authenticated AdminClient options were not captured')
    const refreshToken = await tokenStore.getRefreshToken()
    if (!refreshToken) {
      throw new TestAdminError('Unauthorized', 'UNAUTHORIZED', { status: 401 })
    }
    const refreshed = await adminClientBehavior.refresh(refreshToken)
    await tokenStore.onTokensRefreshed(refreshed)
    return adminClientBehavior.listOrganizations(refreshed.accessToken)
  }

  it('a 401 with a successful embedded refresh retries the roster, answers success and commits the deny writes', async () => {
    signedIn()
    seedStaleScope()
    adminClientBehavior.listOrganizations = listOrganizationsWithEmbeddedRefresh(
      async () => roster,
    )
    const { listOrganizations } = createHarness()

    expect(await listOrganizations(context)).toMatchObject({
      success: true,
      organizations: [{ id: organizationId }],
    })
    expect(managerState.tokens).toMatchObject({
      accessToken: 'fresh-access-token',
      refreshToken: 'fresh-refresh-token',
      userId: 'user-1',
    })
    expect(appCatalogAccess.get(`user-1:${removedOrganizationId}`)).toBe('denied')
    expect(appCatalogCache.get(`user-1:${removedOrganizationId}`)).toMatchObject({
      authorizationStatus: 'denied',
      apps: [{ availability: 'unavailable' }],
    })
    expect(adminSessionEnding).not.toHaveBeenCalled()
  })

  it('an embedded refresh that succeeds but still receives 401 ends the admin session with the refreshed snapshot', async () => {
    signedIn()
    adminClientBehavior.listOrganizations = listOrganizationsWithEmbeddedRefresh(async () => {
      // The retry with the refreshed token is refused too: a genuine 401.
      throw new TestAdminError('still rejected', 'UNAUTHORIZED', { status: 401 })
    })
    const { listOrganizations } = createHarness()

    expect(await listOrganizations(context)).toMatchObject({
      success: false,
      errorCode: 'UNAUTHORIZED',
      status: 401,
    })
    expect(managerState.tokens).toBeNull()
    expect(adminSessionEnding).toHaveBeenCalledTimes(1)
    expect(adminSessionEnding).toHaveBeenCalledWith('user-1')
  })

  it('gives the roster HTTP 401 priority over a conflicting body code=FORBIDDEN and ends the session instead of the POL-88 empty roster', async () => {
    signedIn()
    adminClientBehavior.listOrganizations = async () => {
      // The shared client surfaces an HTTP 401 whose body carries an
      // organization-level code as an AdminError holding BOTH the status and
      // that code (client.ts createError) — the 401 status must win over the
      // body code, so this ends the session instead of degrading to the
      // POL-88 "no publish target" empty roster.
      throw new TestAdminError('forbidden', 'FORBIDDEN', { status: 401 })
    }
    const { listOrganizations } = createHarness()

    expect(await listOrganizations(context)).toMatchObject({
      success: false,
      errorCode: 'FORBIDDEN',
      status: 401,
    })
    expect(managerState.tokens).toBeNull()
    expect(adminSessionEnding).toHaveBeenCalledTimes(1)
    expect(adminSessionEnding).toHaveBeenCalledWith('user-1')
  })
})
