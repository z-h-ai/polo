import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { createCipheriv, hkdfSync } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { AdminLlmConnection } from '@polo-ai/shared/admin'
import type { HandlerFn, RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import * as realNativeInstallationContract from '../../../../shared/src/admin/native-installations-contract'
// POO-611: the official sub-agents cache/roster modules are imported by admin.ts
// through their package subpaths (NOT the mocked '@polo-ai/shared/admin'
// barrel), so the real implementations run inside these harness tests — the
// cache file lands in the per-test sandbox via POLO_AI_CONFIG_DIR.
import { getOfficialSubAgentsCachePath, readOfficialSubAgentsCache, resetOfficialSubAgentsCacheForTests, writeOfficialSubAgentsCache } from '../../../../shared/src/admin/official-sub-agents-cache'
import { listEffectiveOfficialSubAgents } from '../../../../shared/src/agent/delegate/library/official'
import { LOCAL_ADMIN_ERROR_CODES as realLocalAdminErrorCodes, type AdminDesktopLoginInitInput, type AdminErrorCode } from '../../../../shared/src/admin/types'
import { getSafeAdminErrorMessage as realGetSafeAdminErrorMessage } from '../../../../shared/src/admin/client'
import { CredentialStorageError as realCredentialStorageError } from '../../../../shared/src/credentials/backends/secure-storage'
import { disableDiagLog, enableDiagLog, onDiagEvent, readDiagTail } from '@polo-ai/shared/diagnostics'
import {
  analyzeCreatorAppPayload as realAnalyzeCreatorAppPayload,
  createCanonicalCreatorAppBundle as realCreateCanonicalCreatorAppBundle,
  createPlatformOwnedManifest as realCreatePlatformOwnedManifest,
  decodeCreatorAppPayloadZip as realDecodeCreatorAppPayloadZip,
  CREATOR_APP_CANONICAL_ENTRIES as realCreatorAppCanonicalEntries,
  CREATOR_APP_PAYLOAD_LIMITS as realCreatorAppPayloadLimits,
  CREATOR_APP_PAYLOAD_MAX_BYTES as realCreatorAppPayloadMaxBytes,
} from '../../../../shared/src/admin/creator-app-publishing'
// Member-circle contract helpers: re-exported VERBATIM through the barrel
// stub below (review P2-2, authorized by the integration owner) so modules
// that consume '@polo-ai/shared/admin' in the same non-isolated bun process
// keep the real contract behavior instead of undefined bindings.
import {
  mapMemberCircleApiError as realMapMemberCircleApiError,
  resolveMemberCirclePurchaseUrl as realResolveMemberCirclePurchaseUrl,
  MemberCircleUuidSchema as realMemberCircleUuidSchema,
} from '../../../../shared/src/admin/member-circles'
// Canonical-skill turn contract constant: consumed through the barrel by
// server-core/runtime/canonical-skills.ts, which admin.ts binds at import
// time — the barrel stub below must carry it or the file fails to load.
import {
  SKILL_TURN_CONTRACT_VERSION as realSkillTurnContractVersion,
} from '../../../../shared/src/admin/skill-turn-contract'

type StoredTokens = {
  accessToken: string
  refreshToken: string
  expiresAt: number
  userId: string
  username: string
  displayName?: string
  // The real credential store persists the verified identity's role and
  // group memberships (persistVerifiedAdminUser writes them verbatim).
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
  }
  apiKey?: string | TestEncryptedApiKey
  credentials?: {
    apiKey?: string | TestEncryptedApiKey
    key?: string
  }
  models?: string[]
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
  readonly details?: { retryAfter?: number; requestId?: string }

  constructor(message: string, errorCode: string, options?: { status?: number; details?: { retryAfter?: number; requestId?: string } }) {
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
  getSelfBillingAvailability: async (_accessToken: string, _productSpaceId: string): Promise<any> => {
    throw new Error('getSelfBillingAvailability behavior not configured')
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
  initDesktopLogin: async (_input: AdminDesktopLoginInitInput): Promise<any> => {
    throw new Error('initDesktopLogin behavior not configured')
  },
  pollDesktopLogin: async (_input: { flowId: string; pollToken: string }): Promise<any> => {
    throw new Error('pollDesktopLogin behavior not configured')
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
  listOrganizations: async (_accessToken: string): Promise<any> => ({ organizations: [] }),
  getGenerativeUiCapability: async (_accessToken: string): Promise<any> => ({}),
  getWebAppArtifactPolicy: async (_accessToken: string): Promise<any> => ({
    enabled: true, maxBundleBytes: 512 * 1024, maxFileCount: 1,
  }),
  createCreatorAppPublicationDraft: async (_accessToken: string, _input: unknown): Promise<any> => ({
    appId: 'app-id', releaseId: 'release-id', version: '1.0.0', status: 'draft',
  }),
  publishCreatorApp: async (_accessToken: string, _input: unknown): Promise<any> => ({
    appId: 'app-id', releaseId: 'release-id', version: '1.0.0', status: 'published',
  }),
  listPlatformAppReleases: async (): Promise<any[]> => [],
  createPlatformRelease: async (_input: unknown): Promise<any> => ({
    release: { id: 'release-id', appId: 'app-id', version: '1.0.0' },
    upload: { method: 'PUT', url: 'https://admin.example.com/upload' },
  }),
  uploadPlatformReleaseBundle: async (): Promise<void> => {},
  completeAndPublishPlatformRelease: async (): Promise<void> => {},
  listCreatorArtifacts: async (
    _accessToken: string,
    _input: unknown,
  ): Promise<any> => ({ artifacts: [] }),
  getCreatorArtifact: async (
    _accessToken: string,
    _organizationId: string,
    _artifactId: string,
    _version?: string,
    _referencePath?: string,
  ): Promise<any> => {
    throw new Error('getCreatorArtifact behavior not configured')
  },
  createCreatorSkillUploadGrant: async (_accessToken: string, _input: unknown): Promise<any> => ({
    method: 'PUT',
    url: 'https://uploads.example.test/object',
    expiresAt: '2030-01-01T00:00:00.000Z',
    uploadGeneration: 1,
  }),
  completeCreatorSkillUpload: async (_accessToken: string, _input: unknown): Promise<any> => ({
    version: {
      id: 'version-id',
      artifactId: 'artifact-id',
      version: '1.0.0',
      status: 'uploaded',
      archiveChecksum: 'a'.repeat(64),
      uploadGeneration: 1,
      createdAt: '2026-07-31T00:00:00.000Z',
    },
  }),
  triggerCreatorSkillValidation: async (_accessToken: string, _input: unknown): Promise<any> => ({
    version: {
      id: 'version-id',
      artifactId: 'artifact-id',
      version: '1.0.0',
      status: 'validating',
      archiveChecksum: 'a'.repeat(64),
      uploadGeneration: 1,
      createdAt: '2026-07-31T00:00:00.000Z',
    },
  }),
  createOrganization: async (_accessToken: string, _input: unknown): Promise<any> => {
    throw new Error('createOrganization behavior not configured')
  },
  previewOrganizationJoin: async (_token: string): Promise<any> => {
    throw new Error('previewOrganizationJoin behavior not configured')
  },
  acceptOrganizationJoin: async (_accessToken: string, _token: string): Promise<any> => {
    throw new Error('acceptOrganizationJoin behavior not configured')
  },
  updateOrganizationMember: async (
    _accessToken: string,
    _organizationId: string,
    _memberId: string,
    _input: unknown,
  ): Promise<any> => ({ membership: { role: 'manager', status: 'active' } }),
  removeOrganizationMember: async (
    _accessToken: string,
    _organizationId: string,
    _memberId: string,
    _reason?: string,
  ): Promise<any> => ({ membership: { role: 'member', status: 'removed' } }),
}

class MockAdminClient {
  readonly adminUrl: string

  constructor(adminUrl: string) {
    this.adminUrl = adminUrl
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

  async initDesktopLogin(input: AdminDesktopLoginInitInput) {
    adminClientCalls.push({ method: 'initDesktopLogin', args: [input] })
    return adminClientBehavior.initDesktopLogin(input)
  }

  async pollDesktopLogin(input: { flowId: string; pollToken: string }) {
    adminClientCalls.push({ method: 'pollDesktopLogin', args: [input] })
    return adminClientBehavior.pollDesktopLogin(input)
  }

  async setPassword(accessToken: string, input: { password: string }) {
    adminClientCalls.push({ method: 'setPassword', args: [input], accessToken })
    return adminClientBehavior.setPassword(accessToken, input)
  }

  async refresh(refreshToken: string) {
    adminClientCalls.push({ method: 'refresh', args: [refreshToken] })
    return adminClientBehavior.refresh(refreshToken)
  }

  async getSelfBillingAvailability(accessToken: string, productSpaceId: string) {
    adminClientCalls.push({ method: 'getSelfBillingAvailability', args: [productSpaceId], accessToken })
    return adminClientBehavior.getSelfBillingAvailability(accessToken, productSpaceId)
  }

  async admitNativeInstallation(accessToken: string, input: any) {
    adminClientCalls.push({method: 'admitNativeInstallation',args: [input],accessToken})
    return {contractVersion: 1,admissionId: '399d872f-9a2b-472c-862e-7369f09e97d4',accountId: managerState.tokens!.userId,
      productSpaceId: input.productSpaceId,subjectKind: input.subjectKind,subjectId: input.subjectId,versionId: input.versionId,version: input.version,checksum: input.checksum}
  }

  async validate(accessToken: string) {
    adminClientCalls.push({ method: 'validate', args: [accessToken], accessToken })
    return adminClientBehavior.validate(accessToken)
  }

  async logout(accessToken: string) {
    adminClientCalls.push({ method: 'logout', args: [accessToken], accessToken })
    return adminClientBehavior.logout(accessToken)
  }

  async getLlmConnections(accessToken: string) {
    adminClientCalls.push({ method: 'getLlmConnections', args: [accessToken], accessToken })
    return adminClientBehavior.getLlmConnections(accessToken)
  }

  async listOrganizations(accessToken: string) {
    adminClientCalls.push({ method: 'listOrganizations', args: [], accessToken })
    return adminClientBehavior.listOrganizations(accessToken)
  }

  async getGenerativeUiCapability(accessToken: string) {
    adminClientCalls.push({ method: 'getGenerativeUiCapability', args: [], accessToken })
    return adminClientBehavior.getGenerativeUiCapability(accessToken)
  }

  async getWebAppArtifactPolicy(accessToken: string) {
    adminClientCalls.push({ method: 'getWebAppArtifactPolicy', args: [], accessToken })
    return adminClientBehavior.getWebAppArtifactPolicy(accessToken)
  }

  async listCreatorArtifacts(accessToken: string, input: unknown) {
    adminClientCalls.push({
      method: 'listCreatorArtifacts',
      args: [input],
      accessToken,
    })
    return adminClientBehavior.listCreatorArtifacts(accessToken, input)
  }

  async getCreatorArtifact(
    accessToken: string,
    organizationId: string,
    artifactId: string,
    version?: string,
    referencePath?: string,
  ) {
    adminClientCalls.push({
      method: 'getCreatorArtifact',
      args: [organizationId, artifactId, version, referencePath],
      accessToken,
    })
    return adminClientBehavior.getCreatorArtifact(
      accessToken,
      organizationId,
      artifactId,
      version,
      referencePath,
    )
  }

  async createCreatorAppPublicationDraft(accessToken: string, input: unknown) {
    adminClientCalls.push({ method: 'createCreatorAppPublicationDraft', args: [input], accessToken })
    return adminClientBehavior.createCreatorAppPublicationDraft(accessToken, input)
  }

  async publishCreatorApp(accessToken: string, input: unknown) {
    adminClientCalls.push({ method: 'publishCreatorApp', args: [input], accessToken })
    return adminClientBehavior.publishCreatorApp(accessToken, input)
  }

  async createPlatformApp(accessToken: string, organizationId: string, input: any) {
    adminClientCalls.push({ method: 'createPlatformApp', args: [organizationId, input], accessToken })
    return { id: 'app-id', organizationId, name: input.name, deliveryMode: input.deliveryMode }
  }

  async listPlatformAppReleases(accessToken: string, organizationId: string, appId: string) {
    adminClientCalls.push({ method: 'listPlatformAppReleases', args: [organizationId, appId], accessToken })
    return adminClientBehavior.listPlatformAppReleases()
  }

  async createPlatformRelease(accessToken: string, organizationId: string, appId: string, input: any) {
    adminClientCalls.push({ method: 'createPlatformRelease', args: [organizationId, appId, input], accessToken })
    return adminClientBehavior.createPlatformRelease(input)
  }

  async uploadPlatformReleaseBundle(accessToken: string, upload: unknown, bundle: Uint8Array) {
    adminClientCalls.push({ method: 'uploadPlatformReleaseBundle', args: [upload, bundle], accessToken })
    return adminClientBehavior.uploadPlatformReleaseBundle()
  }

  async completeAndPublishPlatformRelease(accessToken: string, organizationId: string, appId: string, releaseId: string) {
    adminClientCalls.push({ method: 'completeAndPublishPlatformRelease', args: [organizationId, appId, releaseId], accessToken })
    return adminClientBehavior.completeAndPublishPlatformRelease()
  }

  async createCreatorSkillUploadGrant(accessToken: string, input: unknown) {
    adminClientCalls.push({ method: 'createCreatorSkillUploadGrant', args: [input], accessToken })
    return adminClientBehavior.createCreatorSkillUploadGrant(accessToken, input)
  }

  async completeCreatorSkillUpload(accessToken: string, input: unknown) {
    adminClientCalls.push({ method: 'completeCreatorSkillUpload', args: [input], accessToken })
    return adminClientBehavior.completeCreatorSkillUpload(accessToken, input)
  }

  async triggerCreatorSkillValidation(accessToken: string, input: unknown) {
    adminClientCalls.push({ method: 'triggerCreatorSkillValidation', args: [input], accessToken })
    return adminClientBehavior.triggerCreatorSkillValidation(accessToken, input)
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

  async updateOrganizationMember(
    accessToken: string,
    organizationId: string,
    memberId: string,
    input: unknown,
  ) {
    adminClientCalls.push({
      method: 'updateOrganizationMember',
      args: [organizationId, memberId, input],
      accessToken,
    })
    return adminClientBehavior.updateOrganizationMember(accessToken, organizationId, memberId, input)
  }

  async removeOrganizationMember(
    accessToken: string,
    organizationId: string,
    memberId: string,
    reason?: string,
  ) {
    adminClientCalls.push({
      method: 'removeOrganizationMember',
      args: [organizationId, memberId, reason],
      accessToken,
    })
    return adminClientBehavior.removeOrganizationMember(accessToken, organizationId, memberId, reason)
  }
}

const configState: {
  adminUrl?: string
  adminConfigVersion?: string
  connections: TestConnection[]
  defaultConnection: string | null
  generativeUiRemoteCapability?: unknown
  webAppArtifactPolicy?: unknown
  browserFastDeciderEnabled?: boolean
  thinkingPolicy?: unknown
  delegatePolicy?: unknown
  compactionAutomation?: boolean
  personalMemory?: boolean
} = {
  adminUrl: 'https://admin.example.com',
  adminConfigVersion: undefined,
  connections: [],
  defaultConnection: null,
  generativeUiRemoteCapability: undefined,
  webAppArtifactPolicy: undefined,
  browserFastDeciderEnabled: undefined,
  delegatePolicy: undefined,
  thinkingPolicy: undefined,
  compactionAutomation: undefined,
  personalMemory: undefined,
}

// POO-260 U-C13: backing map for the mocked per-space memory switch cache
// (see the '@polo-ai/shared/config' mock below).
const memorySwitchCacheState: Record<string, { enabled: boolean; fetchedAt: number }> = {}

// POO-435: exposed so tests can observe the thinking-policy re-resolution
// hook the sync fires on the session manager.
const harnessSessionManager: { applyThinkingPolicyChange?: () => void } = {}

const managerState: {
  tokens: StoredTokens | null
  llmApiKeys: Map<string, string>
  deletedCredentialSlugs: string[]
  /** POO-223: injected local credential-store failure for setAdminTokens. */
  setAdminTokensError: Error | null
} = {
  tokens: null,
  llmApiKeys: new Map(),
  deletedCredentialSlugs: [],
  setAdminTokensError: null,
}

const loggerWarn = jest.fn()

const mockCredentialManager = {
  async getAdminTokens(): Promise<StoredTokens | null> {
    return managerState.tokens
  },
  async setAdminTokens(tokens: StoredTokens): Promise<void> {
    if (managerState.setAdminTokensError) throw managerState.setAdminTokensError
    managerState.tokens = { ...tokens }
  },
  async deleteAdminTokens(): Promise<boolean> {
    const hadTokens = managerState.tokens !== null
    managerState.tokens = null
    return hadTokens
  },
  // R5FIX-01 durable deletion verifies absence through this; the harness
  // mirrors the real manager's answer from its own token state.
  async inspectAdminCredentialPresence(): Promise<{ status: 'found' | 'absent' }> {
    return { status: managerState.tokens ? 'found' : 'absent' }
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
}

mock.module('@polo-ai/shared/admin', () => ({
  ...realNativeInstallationContract,
  AdminClient: MockAdminClient,
  // Re-exported constants must survive the mock — later test files in the same
  // bun process (e.g. manager.test.ts) import them through this module path.
  CREATOR_APP_CANONICAL_ENTRIES: realCreatorAppCanonicalEntries,
  SKILL_TURN_CONTRACT_VERSION: realSkillTurnContractVersion,
  CREATOR_APP_PAYLOAD_LIMITS: realCreatorAppPayloadLimits,
  CREATOR_APP_PAYLOAD_MAX_BYTES: realCreatorAppPayloadMaxBytes,
  // Shared test stub authorization (reviewer P2-2, POO-70 orchestration):
  // member-circle contract helpers pass through verbatim.
  MemberCircleUuidSchema: realMemberCircleUuidSchema,
  mapMemberCircleApiError: realMapMemberCircleApiError,
  resolveMemberCirclePurchaseUrl: realResolveMemberCirclePurchaseUrl,
  AdminError: TestAdminError,
  // POO-223: the handler reads the local error-code registry for the codes it
  // writes to the diagnostic log; pass the real one through.
  LOCAL_ADMIN_ERROR_CODES: realLocalAdminErrorCodes,
  analyzeCreatorAppPayload: realAnalyzeCreatorAppPayload,
  createCanonicalCreatorAppBundle: realCreateCanonicalCreatorAppBundle,
  createPlatformOwnedManifest: realCreatePlatformOwnedManifest,
  decodeCreatorAppPayloadZip: realDecodeCreatorAppPayloadZip,
  normalizeCreatorAppPayloadRoot: (entries: unknown) => entries,
  resolveCreatorAppPublishingOrganization: (input: any) => input.requestedOrganizationId
    && input.availableOrganizationIds.includes(input.requestedOrganizationId)
    ? { organizationId: input.requestedOrganizationId, source: 'requested' }
    : { organizationId: null, source: 'none' },
  denyAppCatalogAccessForAccount: () => {},
  denyCachedAppCatalogAuthorization: () => null,
  denyCachedAppCatalogAuthorizationForAccount: () => [],
  getAppCatalogAccessMode: () => 'online',
  getAppCatalogApps: (catalog: { apps?: unknown[] }) => catalog.apps ?? [],
  getCachedAppCatalog: () => null,
  isAppCatalogAccessDeniedForAccount: () => false,
  listCachedAppCatalogs: () => [],
  resumeAppCatalogAccessForAccount: () => {},
  saveAppCatalog: () => {},
  setAppCatalogAccessMode: () => {},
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
    // POO-223: local codes resolve through the real table so the harness does
    // not have to mirror every LOCAL_* message.
    return realGetSafeAdminErrorMessage(errorCode as AdminErrorCode)
  },
}))

mock.module('@polo-ai/shared/config', () => ({
  // POO-533 delegate policy: admin.ts now imports the setter through the
  // barrel — the mock must provide it (captured like its siblings; the
  // resolver itself is exercised by the delegate suites). Replaces the
  // POO-530-era no-op stub of the same name (duplicate object key, TS1117).
  CONFIG_DIR: join(tmpdir(), `polo-native-admin-session-test-${process.pid}`),
  getWorkspaceByNameOrId: () => null,
  setSetupDeferred: () => {},
  // POO-487: the prompt-identity seam — tests here install nothing, so the
  // default (no reader / no space context) keeps the Name line empty.
  setPromptIdentityNameReader: () => {},
  resolvePromptIdentityName: () => null,
  // The resolver reads the verified product-space list through this module;
  // tests here have no space context (no storage file) → null.
  getProductSpaceContextStorage: () => null,
  getAdminUrl: () => configState.adminUrl,
  getAdminConfigVersion: () => configState.adminConfigVersion,
  setAdminConfigVersion: (version: string | undefined) => {
    configState.adminConfigVersion = version
  },
  // POO-533 delegate policy: admin.ts now imports the setter through the
  // barrel — the mock must provide it (captured like its siblings; the
  // resolver itself is exercised by the delegate suites).
  setAdminDelegatePolicy: (policy: unknown) => {
    configState.delegatePolicy = policy ?? undefined
  },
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
  // Captured so tests can assert the Generative UI toggle-cache refresh
  // wiring without coupling to the real module's state.
  setGenerativeUiRemoteCapability: (capability: unknown) => {
    configState.generativeUiRemoteCapability = capability ?? undefined
  },
  // Captured so tests can assert the web_app artifact-policy refresh wiring
  // (POO-102) the same way.
  setWebAppArtifactPolicy: (policy: unknown) => {
    configState.webAppArtifactPolicy = policy ?? undefined
  },
  // Captured so tests can assert the admin rollout switch for the browser
  // fast decider (POO-113) lands in stored config the same way.
  setBrowserFastDeciderEnabled: (enabled: boolean) => {
    configState.browserFastDeciderEnabled = enabled
  },
  // POO-435: the backend thinking policy sync lands here the same way.
  getAdminThinkingPolicy: () => configState.thinkingPolicy,
  setAdminThinkingPolicy: (policy: unknown) => {
    configState.thinkingPolicy = policy
  },
  // POO-568 compaction automation: admin.ts now imports the setter through
  // the barrel — the mock must provide it (captured like its siblings; the
  // parser is exercised by the compaction-automation suite).
  setAdminCompactionAutomation: (enabled: unknown) => {
    configState.compactionAutomation = enabled === true
  },
  // POO-260 U-C1 personal memory: same barrel-import shape; captured for the
  // sync-wiring test (the parser is exercised by the personal-memory suite).
  // U-C13's switch-cache module also reads the operational flag through this
  // barrel — backing it with configState keeps the post-sync refresh hook
  // deterministic (skips unless a test opts in).
  getAdminPersonalMemory: () => configState.personalMemory === true,
  setAdminPersonalMemory: (enabled: unknown) => {
    configState.personalMemory = enabled === true
  },
  // U-C13 per-space switch cache: switch-cache writes through the barrel.
  // Backed by a plain map; real-file round-trip is covered by the
  // personal-memory suite (real storage).
  getMemorySpaceSwitch: (contextKey: string) => memorySwitchCacheState[contextKey],
  setMemorySpaceSwitch: (contextKey: string, entry: { enabled: boolean; fetchedAt: number }) => {
    memorySwitchCacheState[contextKey] = entry
  },
}))

mock.module('@polo-ai/shared/credentials', () => ({
  getCredentialManager: () => mockCredentialManager,
  // POO-223: the handler branches on this class to keep the local code.
  CredentialStorageError: realCredentialStorageError,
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

const {
  readApiKey,
  registerAdminHandlers,
  resolveProductSpaceConnection,
  __resetAdminConnectionsSyncedListenerForTests,
  __resetProductSpaceSelectionCacheForTests,
} = await import('./admin')
const {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} = await import('../../runtime/product-space-executions')

function createHarness() {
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
    sessionManager: harnessSessionManager as HandlerDeps['sessionManager'],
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
    creatorAppPublicationRoot: join(tmpdir(), 'polo-admin-handler-publications'),
  } satisfies HandlerDeps

  registerAdminHandlers(server, deps)

  return {
    login: requiredHandler(handlers, RPC_CHANNELS.admin.LOGIN),
    getAuthConfig: requiredHandler(handlers, RPC_CHANNELS.admin.GET_AUTH_CONFIG),
    getPhoneAuthChallengeConfig: requiredHandler(
      handlers,
      RPC_CHANNELS.admin.GET_PHONE_AUTH_CHALLENGE_CONFIG,
    ),
    sendPhoneAuthCode: requiredHandler(handlers, RPC_CHANNELS.admin.SEND_PHONE_AUTH_CODE),
    verifyPhoneAuthCode: requiredHandler(handlers, RPC_CHANNELS.admin.VERIFY_PHONE_AUTH_CODE),
    desktopLoginInit: requiredHandler(handlers, RPC_CHANNELS.admin.DESKTOP_LOGIN_INIT),
    desktopLoginPoll: requiredHandler(handlers, RPC_CHANNELS.admin.DESKTOP_LOGIN_POLL),
    setPassword: requiredHandler(handlers, RPC_CHANNELS.admin.SET_PASSWORD),
    validate: requiredHandler(handlers, RPC_CHANNELS.admin.VALIDATE),
    logout: requiredHandler(handlers, RPC_CHANNELS.admin.LOGOUT),
    syncConnections: requiredHandler(handlers, RPC_CHANNELS.admin.SYNC_CONNECTIONS),
    listOrganizations: requiredHandler(handlers, RPC_CHANNELS.admin.LIST_ORGANIZATIONS),
    listCreatorArtifacts: requiredHandler(
      handlers,
      RPC_CHANNELS.admin.LIST_CREATOR_ARTIFACTS,
    ),
    getCreatorArtifact: requiredHandler(
      handlers,
      RPC_CHANNELS.admin.GET_CREATOR_ARTIFACT,
    ),
    createCreatorSkillUploadGrant: requiredHandler(
      handlers,
      RPC_CHANNELS.admin.CREATE_CREATOR_SKILL_UPLOAD_GRANT,
    ),
    completeCreatorSkillUpload: requiredHandler(
      handlers,
      RPC_CHANNELS.admin.COMPLETE_CREATOR_SKILL_UPLOAD,
    ),
    publishCreatorApp: requiredHandler(handlers, RPC_CHANNELS.admin.PUBLISH_CREATOR_APP),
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
    refreshBilling: requiredHandler(handlers, RPC_CHANNELS.admin.REFRESH_BILLING),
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

beforeEach(() => {
  loggerWarn.mockClear()
  adminClientCalls.length = 0
  configState.adminUrl = 'https://admin.example.com'
  configState.adminConfigVersion = undefined
  configState.connections = []
  configState.defaultConnection = null
  configState.generativeUiRemoteCapability = undefined
  configState.webAppArtifactPolicy = undefined
  configState.browserFastDeciderEnabled = undefined
  configState.thinkingPolicy = undefined
  delete harnessSessionManager.applyThinkingPolicyChange
  managerState.tokens = null
  managerState.llmApiKeys = new Map()
  managerState.deletedCredentialSlugs = []
  managerState.setAdminTokensError = null
  disableDiagLog()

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
  adminClientBehavior.initDesktopLogin = async () => ({
    flowId: 'f'.repeat(43),
    pollToken: 'p'.repeat(43),
    authorizeUrl: 'https://admin.example.com/authorize?flow=f',
    pollIntervalMs: 1000,
    expiresAt: '2030-01-01T00:00:00.000Z',
  })
  adminClientBehavior.pollDesktopLogin = async () => ({ status: 'pending', pollIntervalMs: 1000 })
  adminClientBehavior.getLlmConnections = async () => ({
    configVersion: 'config-v1',
    connections: [adminConnection()],
    defaultConnection: 'admin-anthropic',
  })
  adminClientBehavior.listOrganizations = async () => ({ organizations: [] })
  // Absent generativeUI section = enabled; keeps every existing test's
  // validate() path on the fail-open default.
  adminClientBehavior.getGenerativeUiCapability = async () => ({})
  adminClientBehavior.getWebAppArtifactPolicy = async () => ({
    enabled: true, maxBundleBytes: 512 * 1024, maxFileCount: 1,
  })
  adminClientBehavior.createCreatorAppPublicationDraft = async () => ({
    appId: 'app-id', releaseId: 'release-id', version: '1.0.0', status: 'draft',
  })
  adminClientBehavior.publishCreatorApp = async () => ({
    appId: 'app-id', releaseId: 'release-id', version: '1.0.0', status: 'published',
  })
  adminClientBehavior.listPlatformAppReleases = async () => []
  adminClientBehavior.createPlatformRelease = async input => ({
    release: { id: 'release-id', appId: 'app-id', version: (input as { version: string }).version },
    upload: { method: 'PUT', url: 'https://admin.example.com/upload' },
  })
  adminClientBehavior.uploadPlatformReleaseBundle = async () => {}
  adminClientBehavior.completeAndPublishPlatformRelease = async () => {}
  adminClientBehavior.listCreatorArtifacts = async () => ({ artifacts: [] })
  adminClientBehavior.getCreatorArtifact = async () => {
    throw new Error('getCreatorArtifact behavior not configured')
  }
  adminClientBehavior.createCreatorSkillUploadGrant = async () => ({
    method: 'PUT',
    url: 'https://uploads.example.test/object',
    headers: { 'content-type': 'application/zip' },
    expiresAt: '2030-01-01T00:00:00.000Z',
    uploadGeneration: 1,
    expectedSizeBytes: 42,
    expectedArchiveChecksum: 'a'.repeat(64),
  })
  adminClientBehavior.completeCreatorSkillUpload = async () => ({
    id: 'version-id',
    artifactId: 'artifact-id',
    version: '1.0.0',
    status: 'uploaded',
    archiveChecksum: 'a'.repeat(64),
    sizeBytes: 42,
    uploadGeneration: 1,
    createdAt: '2026-07-31T00:00:00.000Z',
  })
  adminClientBehavior.triggerCreatorSkillValidation = async () => ({
    id: 'version-id',
    artifactId: 'artifact-id',
    version: '1.0.0',
    status: 'validating',
    archiveChecksum: 'a'.repeat(64),
    uploadGeneration: 1,
    createdAt: '2026-07-31T00:00:00.000Z',
  })
  adminClientBehavior.updateOrganizationMember = async () => ({
    membership: { role: 'manager', status: 'active' },
  })
  adminClientBehavior.removeOrganizationMember = async () => ({
    membership: { role: 'member', status: 'removed' },
  })
})

describe('registerAdminHandlers', () => {
  it('registers every admin channel', () => {
    const harness = createHarness()

    expect(Object.keys(harness).sort()).toEqual([
      'acceptOrganizationJoin',
      'cancelOrganizationInvitation',
      'completeCreatorSkillUpload',
      'createCreatorSkillUploadGrant',
      'createOrganization',
      'createOrganizationInvitation',
      'createOrganizationJoinLink',
      'desktopLoginInit',
      'desktopLoginPoll',
      'getAuthConfig',
      'getCreatorArtifact',
      'getPhoneAuthChallengeConfig',
      'listCreatorArtifacts',
      'listOrganizationInvitations',
      'listOrganizationMembers',
      'listOrganizations',
      'login',
      'logout',
      'previewOrganizationJoin',
      'publishCreatorApp',
      'refreshBilling',
      'removeOrganizationMember',
      'revokeOrganizationJoinLink',
      'sendPhoneAuthCode',
      'setPassword',
      'syncConnections',
      'updateOrganizationMember',
      'validate',
      'verifyPhoneAuthCode',
    ])
  })

  it('issues an upload grant and finalizes metadata without receiving archive bytes or paths', async () => {
    managerState.tokens = {
      accessToken: 'creator-access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 10 * 60_000,
      userId: 'user-1',
      username: 'creator',
    }
    const { createCreatorSkillUploadGrant, completeCreatorSkillUpload } = createHarness()
    const context = { clientId: 'client-1', workspaceId: null, webContentsId: null }
    const base = {
      organizationId: 'organization-id',
      artifactId: 'artifact-id',
      version: '1.0.0',
      sizeBytes: 42,
      archiveChecksum: 'a'.repeat(64),
      idempotencyKey: 'upload-request-1',
    }

    await expect(createCreatorSkillUploadGrant(context, {
      ...base,
      archivePath: '/renderer/controlled.zip',
    })).resolves.toMatchObject({ success: false, errorCode: 'VALIDATION_ERROR' })
    await expect(createCreatorSkillUploadGrant(context, base)).resolves.toMatchObject({
      success: true,
      grant: { method: 'PUT', uploadGeneration: 1 },
    })
    await expect(completeCreatorSkillUpload(context, {
      ...base,
      uploadGeneration: 1,
    })).resolves.toMatchObject({
      success: true,
      version: { status: 'validating' },
    })
    expect(adminClientCalls.filter(call => call.method.includes('CreatorSkill'))).toEqual([
      {
        method: 'createCreatorSkillUploadGrant',
        args: [base],
        accessToken: 'creator-access-token',
      },
      {
        method: 'completeCreatorSkillUpload',
        args: [{ ...base, uploadGeneration: 1 }],
        accessToken: 'creator-access-token',
      },
      {
        method: 'triggerCreatorSkillValidation',
        args: [{
          artifactId: 'artifact-id',
          version: '1.0.0',
        }],
        accessToken: 'creator-access-token',
      },
    ])
  })

  it('fails closed before validation when completion returns another upload generation', async () => {
    managerState.tokens = {
      accessToken: 'creator-access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 10 * 60_000,
      userId: 'user-1',
      username: 'creator',
    }
    adminClientBehavior.completeCreatorSkillUpload = async () => ({
      id: 'version-id',
      artifactId: 'artifact-id',
      version: '1.0.0',
      status: 'uploaded',
      archiveChecksum: 'a'.repeat(64),
      sizeBytes: 42,
      uploadGeneration: 2,
      createdAt: '2026-07-31T00:00:00.000Z',
    })
    const { completeCreatorSkillUpload } = createHarness()
    const context = { clientId: 'client-1', workspaceId: null, webContentsId: null }

    await expect(completeCreatorSkillUpload(context, {
      organizationId: 'organization-id',
      artifactId: 'artifact-id',
      version: '1.0.0',
      uploadGeneration: 1,
      sizeBytes: 42,
      archiveChecksum: 'a'.repeat(64),
      idempotencyKey: 'upload-complete-1',
    })).resolves.toMatchObject({
      success: false,
      errorCode: 'version_conflict',
    })
    expect(adminClientCalls.map(call => call.method)).toEqual([
      'completeCreatorSkillUpload',
    ])
  })

  it('strips upload generation from Member detail at the RPC boundary', async () => {
    managerState.tokens = {
      accessToken: 'member-access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 10 * 60_000,
      userId: 'member-1',
      username: 'member',
    }
    adminClientBehavior.getCreatorArtifact = async () => ({
      artifact: {
        id: 'artifact-id',
        organizationId: 'organization-id',
        type: 'skill',
        slug: 'review-helper',
        status: 'published',
        latestPublishedVersion: '1.0.0',
        createdByUserId: 'user-1',
        createdAt: '2026-07-30T00:00:00.000Z',
        updatedAt: '2026-07-30T00:00:00.000Z',
      },
      versions: [{
        id: 'version-id',
        artifactId: 'artifact-id',
        version: '1.0.0',
        status: 'published',
        archiveChecksum: 'a'.repeat(64),
        sizeBytes: 42,
        uploadGeneration: 8,
        createdAt: '2026-07-30T00:00:00.000Z',
        publishedAt: '2026-07-30T00:01:00.000Z',
      }],
      selectedVersion: '1.0.0',
    })
    const { getCreatorArtifact } = createHarness()
    const context = { clientId: 'client-1', workspaceId: null, webContentsId: null }

    const response = await getCreatorArtifact(context, {
      organizationId: 'organization-id',
      artifactId: 'artifact-id',
      version: '1.0.0',
    }) as { success: boolean; versions?: Array<Record<string, unknown>> }

    expect(response.success).toBe(true)
    expect(response.versions?.[0]).not.toHaveProperty('uploadGeneration')
  })

  it('receives a source organization over authenticated RPC and creates then publishes a website App', async () => {
    managerState.tokens = {
      accessToken: 'creator-access-token', refreshToken: 'refresh-token',
      expiresAt: Date.now() + 10 * 60_000, userId: 'user-1', username: 'creator',
    }
    adminClientBehavior.listOrganizations = async () => ({ organizations: [{ id: 'creator-space', status: 'active', membership: { status: 'active' } }] })
    const { publishCreatorApp } = createHarness()
    const result = await publishCreatorApp(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      {
        organizationId: 'creator-space', name: 'Website', visibility: 'all_members',
        mode: 'website', websiteUrl: 'https://app.example.test',
      },
    )
    expect(result).toMatchObject({ success: true, publication: { status: 'published' } })
    expect(adminClientCalls.some(call => call.method.includes('CreatorAppPublication'))).toBe(false)
  })

  it('publishes canonical Bundle bytes with complete Release metadata and retries a version conflict', async () => {
    managerState.tokens = {
      accessToken: 'creator-access-token', refreshToken: 'refresh-token',
      expiresAt: Date.now() + 10 * 60_000, userId: 'user-1', username: 'creator',
    }
    adminClientBehavior.listOrganizations = async () => ({
      organizations: [{ id: 'creator-space', status: 'active', membership: { status: 'active' } }],
    })
    let listAttempt = 0
    adminClientBehavior.listPlatformAppReleases = async () => {
      listAttempt += 1
      return listAttempt === 1
        ? [{ id: 'release-0', appId: 'app-id', version: '1.0.0' }]
        : [
            { id: 'release-0', appId: 'app-id', version: '1.0.0' },
            { id: 'release-1', appId: 'app-id', version: '1.0.1' },
          ]
    }
    let createAttempt = 0
    adminClientBehavior.createPlatformRelease = async input => {
      createAttempt += 1
      if (createAttempt === 1) {
        throw new TestAdminError('Release version already exists', 'VALIDATION_ERROR', { status: 409 })
      }
      return {
        release: { id: 'release-2', appId: 'app-id', version: (input as { version: string }).version },
        upload: { method: 'PUT', url: 'https://admin.example.com/upload' },
      }
    }
    const payload = zipSync({
      'index.html': new TextEncoder().encode('<!doctype html><title>Creator App</title>'),
    })
    const { publishCreatorApp } = createHarness()
    const result = await publishCreatorApp(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      {
        organizationId: 'creator-space', appId: 'app-id', name: 'Static App',
        visibility: 'all_members', mode: 'upload',
        payloadBase64: Buffer.from(payload).toString('base64'),
      },
    )

    expect(result).toMatchObject({
      success: true,
      publication: { appId: 'app-id', releaseId: 'release-2', version: '1.0.2', status: 'published' },
    })
    const releaseCalls = adminClientCalls.filter(call => call.method === 'createPlatformRelease')
    expect(releaseCalls).toHaveLength(2)
    expect(releaseCalls[1]!.args[2]).toMatchObject({
      version: '1.0.2', runtime: 'static', sizeBytes: expect.any(Number),
      checksum: expect.stringMatching(/^sha256:[a-f0-9]{64}$/), platform: 'any', arch: 'any',
    })
    const uploadCall = adminClientCalls.find(call => call.method === 'uploadPlatformReleaseBundle')
    expect(uploadCall?.accessToken).toBe('creator-access-token')
    expect(uploadCall?.args[1]).toBeInstanceOf(Uint8Array)
    expect(adminClientCalls.at(-1)).toMatchObject({
      method: 'completeAndPublishPlatformRelease',
      args: ['creator-space', 'app-id', 'release-2'],
    })
  })

  it('rejects unavailable, removed, and absent source organizations without a fallback publication', async () => {
    managerState.tokens = {
      accessToken: 'creator-access-token', refreshToken: 'refresh-token',
      expiresAt: Date.now() + 10 * 60_000, userId: 'user-1', username: 'creator',
    }
    adminClientBehavior.listOrganizations = async () => ({ organizations: [{ id: 'allowed-space' }] })
    const { publishCreatorApp } = createHarness()
    const context = { clientId: 'client-1', workspaceId: null, webContentsId: null }
    for (const organizationId of ['deleted-space', 'removed-space', '']) {
      const result = await publishCreatorApp(context, {
        organizationId, name: 'Website', visibility: 'all_members', mode: 'website',
        websiteUrl: 'https://app.example.test',
      })
      expect(result.success).toBe(false)
    }
    expect(adminClientCalls.some(call => call.method === 'createCreatorAppPublicationDraft')).toBe(false)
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

  it('does not let an in-flight Catalog response refill cache after membership refresh', async () => {
    managerState.tokens = {
      accessToken: 'catalog-access-token',
      refreshToken: 'catalog-refresh-token',
      expiresAt: Date.now() + 10 * 60_000,
      userId: 'catalog-user',
      username: 'catalog-user',
    }
    const organizationId = '11111111-1111-4111-8111-111111111111'
    let resolveStale!: (value: { artifacts: Array<{ id: string }> }) => void
    let markStarted!: () => void
    const started = new Promise<void>(resolve => {
      markStarted = resolve
    })
    const staleResponse = new Promise<{ artifacts: Array<{ id: string }> }>(
      resolve => {
        resolveStale = resolve
      },
    )
    let catalogRequests = 0
    adminClientBehavior.listCreatorArtifacts = async () => {
      catalogRequests += 1
      if (catalogRequests === 1) {
        markStarted()
        return staleResponse
      }
      return { artifacts: [] }
    }

    const { listCreatorArtifacts, listOrganizations } = createHarness()
    const context = { clientId: 'client-1', workspaceId: null, webContentsId: null }
    const input = {
      organizationId,
      includeDrafts: true,
    }
    const staleRequest = listCreatorArtifacts(context, input)
    await started

    // LIST_ORGANIZATIONS is the membership snapshot boundary. The response
    // that began before it may finish, but must not become reusable cache data.
    expect(await listOrganizations(context)).toMatchObject({ success: true })
    resolveStale({ artifacts: [{ id: 'stale-private-draft' }] })
    expect(await staleRequest).toMatchObject({
      success: true,
      artifacts: [{ id: 'stale-private-draft' }],
    })

    expect(await listCreatorArtifacts(context, input)).toMatchObject({
      success: true,
      artifacts: [],
    })
    expect(catalogRequests).toBe(2)
  })

  it('invalidates another member Catalog cache after an owner changes their role', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111'
    const memberId = '22222222-2222-4222-8222-222222222222'
    const context = { clientId: 'client-1', workspaceId: null, webContentsId: null }
    const input = { organizationId, type: 'skill', includeDrafts: true }
    let catalogRequests = 0
    adminClientBehavior.listCreatorArtifacts = async () => {
      catalogRequests += 1
      return catalogRequests === 1
        ? { artifacts: [] }
        : { artifacts: [{ id: 'newly-visible-draft' }] }
    }
    const { listCreatorArtifacts, updateOrganizationMember } = createHarness()

    managerState.tokens = {
      accessToken: 'member-access-token',
      refreshToken: 'member-refresh-token',
      expiresAt: Date.now() + 10 * 60_000,
      userId: 'member-user',
      username: 'member',
    }
    expect(await listCreatorArtifacts(context, input)).toMatchObject({
      success: true,
      artifacts: [],
    })

    managerState.tokens = {
      accessToken: 'owner-access-token',
      refreshToken: 'owner-refresh-token',
      expiresAt: Date.now() + 10 * 60_000,
      userId: 'owner-user',
      username: 'owner',
    }
    expect(await updateOrganizationMember(context, organizationId, memberId, {
      role: 'manager',
    })).toMatchObject({ success: true })

    managerState.tokens = {
      accessToken: 'member-access-token',
      refreshToken: 'member-refresh-token',
      expiresAt: Date.now() + 10 * 60_000,
      userId: 'member-user',
      username: 'member',
    }
    expect(await listCreatorArtifacts(context, input)).toMatchObject({
      success: true,
      artifacts: [{ id: 'newly-visible-draft' }],
    })
    expect(catalogRequests).toBe(2)
  })

  it('invalidates Catalog work that begins while a membership refresh is pending', async () => {
    managerState.tokens = {
      accessToken: 'catalog-access-token',
      refreshToken: 'catalog-refresh-token',
      expiresAt: Date.now() + 10 * 60_000,
      userId: 'catalog-user',
      username: 'catalog-user',
    }
    const organizationId = '22222222-2222-4222-8222-222222222222'
    let markRefreshStarted!: () => void
    let finishRefresh!: () => void
    const refreshStarted = new Promise<void>(resolve => {
      markRefreshStarted = resolve
    })
    const refreshBlocked = new Promise<void>(resolve => {
      finishRefresh = resolve
    })
    adminClientBehavior.listOrganizations = async () => {
      markRefreshStarted()
      await refreshBlocked
      return { organizations: [] }
    }
    let catalogRequests = 0
    adminClientBehavior.listCreatorArtifacts = async () => {
      catalogRequests += 1
      return catalogRequests === 1
        ? { artifacts: [{ id: 'stale-during-refresh' }] }
        : { artifacts: [] }
    }

    const { listCreatorArtifacts, listOrganizations } = createHarness()
    const context = { clientId: 'client-1', workspaceId: null, webContentsId: null }
    const input = {
      organizationId,
      includeDrafts: true,
    }
    const refresh = listOrganizations(context)
    await refreshStarted
    expect(await listCreatorArtifacts(context, input)).toMatchObject({
      success: true,
      artifacts: [{ id: 'stale-during-refresh' }],
    })
    finishRefresh()
    expect(await refresh).toMatchObject({ success: true })

    expect(await listCreatorArtifacts(context, input)).toMatchObject({
      success: true,
      artifacts: [],
    })
    expect(catalogRequests).toBe(2)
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

  // ============================================================
  // POO-338: the desktop browser-login flow. INIT is a sessionless mint;
  // POLL presents both secrets and, on `ready`, must land in the SAME
  // persistence chain as the password/phone logins.
  // ============================================================

  const DESKTOP_FLOW = {
    flowId: 'f'.repeat(43),
    pollToken: 'p'.repeat(43),
    authorizeUrl: 'https://admin.example.com/authorize?flow=f',
    pollIntervalMs: 1000,
    expiresAt: '2030-01-01T00:00:00.000Z',
  }
  const BROWSER_USER = {
    id: 'browser-user-1',
    username: 'browser_user',
    displayName: 'Browser User',
    role: 'user',
    groupIds: [],
  }

  it('mints the browser-login flow verbatim without touching any local session', async () => {
    const { desktopLoginInit } = createHarness()

    const result = await desktopLoginInit(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
    )

    expect(result).toEqual({ success: true, ...DESKTOP_FLOW })
    expect(adminClientCalls).toEqual([{ method: 'initDesktopLogin', args: [{}] }])
    // Minting a flow is not a sign-in: nothing is stored locally.
    expect(managerState.tokens).toBeNull()
    expect(configState.connections).toHaveLength(0)
  })

  it('POO-401: forwards the optional UI language to the init call', async () => {
    const { desktopLoginInit } = createHarness()

    const result = await desktopLoginInit(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      { lang: 'zh' },
    )

    expect(result).toEqual({ success: true, ...DESKTOP_FLOW })
    expect(adminClientCalls).toEqual([
      { method: 'initDesktopLogin', args: [{ lang: 'zh' }] },
    ])
  })

  it('POO-401: an undefined init input keeps the historical empty body', async () => {
    const { desktopLoginInit } = createHarness()

    await expect(desktopLoginInit(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      undefined,
    )).resolves.toEqual({ success: true, ...DESKTOP_FLOW })
    expect(adminClientCalls).toEqual([{ method: 'initDesktopLogin', args: [{}] }])
  })

  it('POO-401: an unknown init input key is rejected before any request', async () => {
    const { desktopLoginInit } = createHarness()

    await expect(desktopLoginInit(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      { lang: 'zh', extra: true } as Record<string, unknown>,
    )).resolves.toMatchObject({ success: false, errorCode: 'VALIDATION_ERROR' })
    expect(adminClientCalls).toEqual([])
  })

  it('keeps the admin origin out of the browser-login error copy', async () => {
    adminClientBehavior.initDesktopLogin = async () => {
      throw new TestAdminError('Deployment refused the flow', 'browser_login_disabled', { status: 403 })
    }
    const { desktopLoginInit } = createHarness()

    const result = await desktopLoginInit(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
    )

    expect(result).toMatchObject({
      success: false,
      errorCode: 'browser_login_disabled',
      status: 403,
    })
    expect((result as { message?: string }).message).not.toContain('Deployment refused the flow')
  })

  it('answers keep-waiting poll statuses without storing anything', async () => {
    const { desktopLoginPoll } = createHarness()

    await expect(desktopLoginPoll(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      DESKTOP_FLOW.flowId,
      DESKTOP_FLOW.pollToken,
    )).resolves.toEqual({ success: true, status: 'pending' })
    expect(managerState.tokens).toBeNull()

    adminClientBehavior.pollDesktopLogin = async () => ({ status: 'denied' })
    await expect(desktopLoginPoll(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      DESKTOP_FLOW.flowId,
      DESKTOP_FLOW.pollToken,
    )).resolves.toEqual({ success: true, status: 'denied' })

    adminClientBehavior.pollDesktopLogin = async () => ({ status: 'expired' })
    await expect(desktopLoginPoll(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      DESKTOP_FLOW.flowId,
      DESKTOP_FLOW.pollToken,
    )).resolves.toEqual({ success: true, status: 'expired' })
    expect(managerState.tokens).toBeNull()
    expect(configState.connections).toHaveLength(0)
  })

  it('rejects malformed poll inputs locally without calling AdminClient', async () => {
    const { desktopLoginPoll } = createHarness()

    for (const [flowId, pollToken] of [
      ['', DESKTOP_FLOW.pollToken],
      [DESKTOP_FLOW.flowId, ''],
      ['f'.repeat(200), DESKTOP_FLOW.pollToken],
    ]) {
      await expect(desktopLoginPoll(
        { clientId: 'client-1', workspaceId: null, webContentsId: null },
        flowId,
        pollToken,
      )).resolves.toMatchObject({ success: false, errorCode: 'VALIDATION_ERROR' })
    }
    expect(adminClientCalls).toEqual([])
  })

  it('lands a ready poll in the same token and connection persistence path', async () => {
    adminClientBehavior.pollDesktopLogin = async () => ({
      status: 'ready',
      accessToken: 'browser-access-token',
      refreshToken: 'browser-refresh-token',
      expiresIn: 3600,
      user: BROWSER_USER,
    })
    const { desktopLoginPoll } = createHarness()

    const result = await desktopLoginPoll(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      DESKTOP_FLOW.flowId,
      DESKTOP_FLOW.pollToken,
    )

    expect(result).toEqual({
      status: 'ready',
      success: true,
      user: BROWSER_USER,
    })
    expect(managerState.tokens).toMatchObject({
      accessToken: 'browser-access-token',
      refreshToken: 'browser-refresh-token',
      userId: 'browser-user-1',
      username: 'browser_user',
    })
    expect(configState.connections).toHaveLength(1)
    expect(adminClientCalls.map(call => call.method)).toEqual([
      'pollDesktopLogin',
      'getLlmConnections',
    ])
  })

  it('maps a refused flow poll to the admin error payload', async () => {
    adminClientBehavior.pollDesktopLogin = async () => {
      throw new TestAdminError('Flow no longer exists', 'flow_invalid', { status: 403 })
    }
    const { desktopLoginPoll } = createHarness()

    const result = await desktopLoginPoll(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      DESKTOP_FLOW.flowId,
      DESKTOP_FLOW.pollToken,
    )

    expect(result).toMatchObject({
      success: false,
      errorCode: 'flow_invalid',
      status: 403,
    })
    expect((result as { message?: string }).message).not.toContain('Flow no longer exists')
    expect(managerState.tokens).toBeNull()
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

  it('persists browserFastDecider enabled=false from the sync response', async () => {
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
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
      browserFastDecider: { enabled: false },
    })
    const { syncConnections } = createHarness()

    const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ success: true })
    expect(configState.browserFastDeciderEnabled).toBe(false)
  })

  it('persists browserFastDecider enabled=true from the sync response', async () => {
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
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
      browserFastDecider: { enabled: true },
    })
    const { syncConnections } = createHarness()

    const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ success: true })
    expect(configState.browserFastDeciderEnabled).toBe(true)
  })

  it('persists a valid thinkingPolicy from the sync response (POO-435)', async () => {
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
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
      thinkingPolicy: {
        version: 1,
        defaultLevel: 'max',
        models: { 'deepseek-flash': 'xhigh' },
        callerOverride: 'allowed',
        callerAllowedLevels: ['low', 'max'],
      },
    })
    const { syncConnections } = createHarness()

    const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ success: true })
    expect(configState.thinkingPolicy).toEqual({
      version: 1,
      defaultLevel: 'max',
      models: { 'deepseek-flash': 'xhigh' },
      callerOverride: 'allowed',
      callerAllowedLevels: ['low', 'max'],
    })
  })

  it('treats an invalid thinkingPolicy as no policy and clears the stored value (POO-435)', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    configState.thinkingPolicy = { version: 1, defaultLevel: 'high' }
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v2',
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
      // Wrong version — the whole policy counts as absent (THK-06 rollback).
      thinkingPolicy: { version: 2, defaultLevel: 'low' },
    })
    const { syncConnections } = createHarness()

    const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ success: true })
    expect(configState.thinkingPolicy).toBeUndefined()
  })

  it('persists a literal-true compactionAutomation from the sync response and clears on anything else (POO-568)', async () => {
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
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
      compactionAutomation: true,
    })
    const { syncConnections } = createHarness()

    const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ success: true })
    // P2-4: the setter runs — the literal true lands in stored config.
    expect(configState.compactionAutomation).toBe(true)

    // Lenient parse: anything but the literal true clears the switch
    // (fail closed, 运营不配即关).
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v2',
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
      compactionAutomation: 'yes',
    })
    await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(configState.compactionAutomation).toBe(false)
  })

  it('persists a literal-true personalMemory from the sync response and clears on anything else (POO-260 U-C1)', async () => {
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
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
      personalMemory: true,
    })
    const { syncConnections } = createHarness()

    const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ success: true })
    // The setter runs — the literal true lands in stored config (运营开).
    expect(configState.personalMemory).toBe(true)

    // Lenient parse: anything but the literal true clears the switch
    // (fail closed, 运营不配即关). An older admin that never sends the field
    // parses as absent → off, backward compatible.
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v2',
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
      personalMemory: 'yes',
    })
    await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(configState.personalMemory).toBe(false)

    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v3',
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
    })
    await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(configState.personalMemory).toBe(false)
  })

  // ============================================================
  // POO-611: official sub-agents sync wiring（官方清单客户端链路）
  // ============================================================

  /**
   * 缓存文件沙箱（存储纪律同 brain-library-service.test.ts）：把
   * POLO_AI_CONFIG_DIR 指到一次性目录（缓存模块按**调用时**的 env 解析），
   * afterEach 恢复。绝不触碰真实 ~/.polo-ai。
   */
  const officialRosterSandbox = mkdtempSync(join(tmpdir(), 'polo-admin-official-roster-'))
  let savedConfigDirBeforeRosterTests: string | undefined
  let rosterSandboxActive = false
  const savedRosterModuleState = () => {
    resetOfficialSubAgentsCacheForTests()
  }
  function useRosterSandbox(): void {
    if (!rosterSandboxActive) {
      savedConfigDirBeforeRosterTests = process.env.POLO_AI_CONFIG_DIR
      rosterSandboxActive = true
    }
    process.env.POLO_AI_CONFIG_DIR = officialRosterSandbox
    savedRosterModuleState()
  }

  // POO-610（C4 移交⑤ 测试卫生）：沙箱目录随套件收尾清掉（此前只恢复 env
  // 不清盘，临时目录会随测试进程残留）。
  afterAll(() => {
    restoreRosterSandbox()
    rmSync(officialRosterSandbox, { recursive: true, force: true })
  })
  function restoreRosterSandbox(): void {
    if (!rosterSandboxActive) return
    rosterSandboxActive = false
    if (savedConfigDirBeforeRosterTests === undefined) delete process.env.POLO_AI_CONFIG_DIR
    else process.env.POLO_AI_CONFIG_DIR = savedConfigDirBeforeRosterTests
    savedRosterModuleState()
  }
  afterEach(restoreRosterSandbox)

  /** 合法下发条目夹具（逐字段按需覆写）。 */
  function rosterEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: 'ag-3f2a9c1b7d',
      name: '定方案',
      description: '需求清楚后比较做法、拿定主意，给出别人照着做的结论',
      tier: 'gatekeeper',
      tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'bash'] },
      brief: 'Compare approaches once the requirement is clear and settle on one.',
      ...overrides,
    }
  }

  function rosterTokens(): void {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
  }

  it('persists a valid officialSubAgents roster from the sync response into the device cache (POO-611)', async () => {
    rosterTokens()
    useRosterSandbox()
    const roster = [
      rosterEntry({ id: 'ag-aaaaaaaaaa1', name: '定方案' }),
      rosterEntry({ id: 'ag-bbbbbbbbbb2', name: '跑腿', tier: 'runner', tools: { mode: 'custom', names: ['read'] } }),
    ]
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v1',
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
      delegatePolicy: { version: 1, tiers: { gatekeeper: { defaultModel: 'gk-x', models: ['gk-x'] } } },
      officialSubAgents: { version: 1, agents: roster },
    })
    // SA-C4-01 附带：全部合法（outcome ok）不落诊断。
    const syncEvents: any[] = []
    const off = onDiagEvent(record => {
      if (record.event === 'sub_agents_sync') syncEvents.push(record)
    })
    enableDiagLog()
    try {
      const { syncConnections } = createHarness()

      const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

      expect(result).toMatchObject({ success: true })
      // 存储纪律：缓存文件落点在沙箱临时目录内（绝不触碰真实 ~/.polo-ai）。
      expect(getOfficialSubAgentsCachePath().startsWith(officialRosterSandbox)).toBe(true)
      // 缓存文件内容＝合法条目（顺序同下发）。
      const cached = readOfficialSubAgentsCache()
      expect(cached).toHaveLength(2)
      expect(cached.map(entry => entry.name)).toEqual(['定方案', '跑腿'])
      expect(cached[0]!.tools).toEqual({ mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'bash'] })
      // 生效清单（定义形状）已切到下发清单：source delivered、id 用下发 id。
      const effective = listEffectiveOfficialSubAgents()
      expect(effective.map(def => def.name)).toEqual(['定方案', '跑腿'])
      expect(effective.map(def => def.source)).toEqual(['delivered', 'delivered'])
      expect(effective.map(def => def.id)).toEqual(['ag-aaaaaaaaaa1', 'ag-bbbbbbbbbb2'])
      // POO-610（C4 移交⑤ 三小用例之三）：夹具捕获的 setAdminDelegatePolicy
      // 入参不含清单数据——同一响应同时带 delegatePolicy 与 roster，存下的
      // policy 只有策略形状（version/tiers），绝无 officialSubAgents 键或任
      // 何 roster id/条目名（清单走独立缓存文件，config.json 不沾）——清单
      // 变化才不可能触发协调器重建。
      const storedPolicy = configState.delegatePolicy as Record<string, unknown> | undefined
      expect(storedPolicy).toBeDefined()
      expect(storedPolicy).not.toHaveProperty('officialSubAgents')
      expect(JSON.stringify(storedPolicy)).not.toContain('ag-aaaaaaaaaa1')
      expect(JSON.stringify(storedPolicy)).not.toContain('定方案')
      expect(JSON.stringify(storedPolicy)).not.toContain('agents')
      // 全部合法＝ok，不落 sub_agents_sync 诊断。
      expect(syncEvents).toEqual([])
    } finally {
      off()
      disableDiagLog()
    }
  })

  it('writes an empty cache and falls back to the built-ins when the roster field is absent (POO-611)', async () => {
    rosterTokens()
    useRosterSandbox()
    // 上一轮同步留下的非空缓存。
    writeOfficialSubAgentsCache([rosterEntry()] as any)
    expect(readOfficialSubAgentsCache()).toHaveLength(1)
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v2',
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic', // 无 officialSubAgents 字段
    })
    // POO-610（C4 移交⑤ 三小用例之二）：字段缺失不落诊断的接线层断言——
    // parseOfficialSubAgents 返回 undefined ＝ 未配置，同步侧不写 sub_agents_sync。
    const syncEvents: any[] = []
    const off = onDiagEvent(record => {
      if (record.event === 'sub_agents_sync') syncEvents.push(record)
    })
    enableDiagLog()
    try {
      const { syncConnections } = createHarness()

      const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

      expect(result).toMatchObject({ success: true })
      // 字段缺失＝未配置：缓存整体覆盖为空数组、生效清单回落兜底两条、不落诊断。
      expect(readOfficialSubAgentsCache()).toEqual([])
      expect(listEffectiveOfficialSubAgents().map(def => def.name)).toEqual(['探查', '通用'])
      expect(syncEvents).toEqual([])
    } finally {
      off()
      disableDiagLog()
    }
  })

  it('drops invalid entries one by one and lands a sub_agents_sync diag (POO-611)', async () => {
    rosterTokens()
    useRosterSandbox()
    // 名字用字母区分（保留名归一键剥数字——纯数字编号的名字会同键互撞）。
    const agents = Array.from({ length: 8 }, (_, i) => rosterEntry({ id: `ag-roster${i}aaa`, name: `条目${'abcdefgh'[i]}` }))
    agents[5] = rosterEntry({ id: 'BAD-ID', name: '坏条目' })
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v1',
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
      officialSubAgents: { version: 1, agents },
    })
    const syncEvents: any[] = []
    const off = onDiagEvent(record => {
      if (record.event === 'sub_agents_sync') syncEvents.push(record)
    })
    enableDiagLog()
    try {
      const { syncConnections } = createHarness()

      const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

      expect(result).toMatchObject({ success: true })
      // 坏条只丢坏条：其余 7 条生效（SA-C4-03）。
      expect(readOfficialSubAgentsCache()).toHaveLength(7)
      expect(syncEvents).toEqual([
        expect.objectContaining({ event: 'sub_agents_sync', outcome: 'dropped_invalid', count: 1 }),
      ])
    } finally {
      off()
      disableDiagLog()
    }
  })

  it('lands an unsupported_version diag for a wrong-versioned roster and falls back (POO-611)', async () => {
    rosterTokens()
    useRosterSandbox()
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v1',
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
      officialSubAgents: { version: 2, agents: [rosterEntry()] },
    })
    const syncEvents: any[] = []
    const off = onDiagEvent(record => {
      if (record.event === 'sub_agents_sync') syncEvents.push(record)
    })
    enableDiagLog()
    try {
      const { syncConnections } = createHarness()

      const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

      expect(result).toMatchObject({ success: true })
      // version≠1：清单作空、回落兜底、unsupported_version（SA-C4-05）。
      expect(readOfficialSubAgentsCache()).toEqual([])
      expect(listEffectiveOfficialSubAgents().map(def => def.name)).toEqual(['探查', '通用'])
      expect(syncEvents).toEqual([
        expect.objectContaining({ event: 'sub_agents_sync', outcome: 'unsupported_version', count: 0 }),
      ])
    } finally {
      off()
      disableDiagLog()
    }
  })

  it('a cache-write failure only lands a diag and never fails the sync (POO-611)', async () => {
    rosterTokens()
    useRosterSandbox()
    // 让缓存路径不可创建：以一个「文件」为父目录（mkdirSync ENOTDIR）。
    const blocker = join(officialRosterSandbox, 'blocker')
    writeFileSync(blocker, 'x', 'utf8')
    process.env.POLO_AI_CONFIG_DIR = join(blocker, 'child')
    savedRosterModuleState()
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v1',
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
      officialSubAgents: { version: 1, agents: [rosterEntry()] },
    })
    const syncEvents: any[] = []
    const off = onDiagEvent(record => {
      if (record.event === 'sub_agents_sync') syncEvents.push(record)
    })
    enableDiagLog()
    try {
      const { syncConnections } = createHarness()

      const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

      // 写缓存抛错不影响 admin 同步本身，只落一条 write_failed 诊断（SA-C4-10）。
      expect(result).toMatchObject({ success: true })
      expect(syncEvents).toEqual([
        expect.objectContaining({ event: 'sub_agents_sync', outcome: 'write_failed', count: 0 }),
      ])
      // POO-610（C4 移交③，审查 T5）：errorSummary = 固定机器词 + errno/
      // syscall（machineWordDiagSummary，照 brain_library_write 先例——缓存
      // 写错误消息内嵌本地路径，message 本体永不过网）。ENOTDIR 来自
      // atomicWriteFileSync 的 mkdirSync（配置目录父级是一个文件）。
      expect(String(syncEvents[0]!.errorSummary)).toBe('write_failed errno=ENOTDIR syscall=mkdir')
      expect(String(syncEvents[0]!.errorSummary)).not.toContain(officialRosterSandbox)
    } finally {
      off()
      disableDiagLog()
    }
  })

  it('static guard: setAdminDelegatePolicy has exactly one production call site — admin.ts (POO-611)', () => {
    // POO-611 P2-8 的静态半边：官方清单走独立缓存文件活读，绝不改写
    // delegatePolicy（config.json）——生产源码里 setAdminDelegatePolicy 的
    // 调用点必须只有 admin.ts 一处，清单变化才不可能触发协调器重建。
    // 口径（POO-610 C2 复查移交④收紧）：只数**调用出现**且带词边界
    // （`(?<![\w$])setAdminDelegatePolicy\s*\(`——`fooSetAdminDelegatePolicy(`
    // 这类更长标识符不算）；注释提及与 `export function` 定义行不算；
    // **import 别名**（`setAdminDelegatePolicy as …`）本身就是违规——改名
    // 后的调用点会逃过调用扫描，一律列出。
    const repoRoot = join(import.meta.dir, '..', '..', '..', '..', '..')
    const sourceRoots = [
      join(repoRoot, 'packages', 'shared', 'src'),
      join(repoRoot, 'packages', 'server-core', 'src'),
      join(repoRoot, 'packages', 'server', 'src'),
      join(repoRoot, 'packages', 'pi-agent-server', 'src'),
      join(repoRoot, 'apps', 'electron', 'src'),
    ]
    const offenders: string[] = []
    const scan = (dir: string): void => {
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        const fullPath = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === '__tests__' || entry.name === 'dist') continue
          scan(fullPath)
          continue
        }
        if (!/\.(ts|tsx|cts|mts)$/.test(entry.name)) continue
        if (/\.(test|isolated)\./.test(entry.name)) continue
        let text: string
        try {
          text = readFileSync(fullPath, 'utf8')
        } catch {
          continue
        }
        const calls = text.split('\n').filter(line => {
          const trimmed = line.trim()
          if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return false
          if (trimmed.includes('export function setAdminDelegatePolicy')) return false
          // import 别名：`setAdminDelegatePolicy as X`（X 改名后的调用点会
          // 逃过调用扫描）——本身就是违规，不数进 calls（下方单独计）。
          if (/setAdminDelegatePolicy\s+as\s+/.test(line)) return false
          return /(?<![\w$])setAdminDelegatePolicy\s*\(/.test(line)
        })
        const aliasImports = text.split('\n').filter(line => {
          const trimmed = line.trim()
          if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return false
          return /setAdminDelegatePolicy\s+as\s+/.test(line)
        })
        const hits = calls.length + aliasImports.length
        if (hits > 0) offenders.push(`${fullPath.replaceAll('\\', '/')} (${hits})`)
      }
    }
    for (const root of sourceRoots) scan(root)
    expect(offenders).toEqual([`${join(repoRoot, 'packages', 'server-core', 'src', 'handlers', 'rpc', 'admin.ts')} (1)`])
  })

  it('fires the session manager thinking-policy re-resolution only when the policy changed (POO-435)', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    const policy = { version: 1, defaultLevel: 'high' }
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v1',
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
      thinkingPolicy: policy,
    })
    const reapply = jest.fn()
    harnessSessionManager.applyThinkingPolicyChange = reapply
    const { syncConnections } = createHarness()

    // First sync: no stored policy -> policy — changed, must fire.
    await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })
    expect(reapply).toHaveBeenCalledTimes(1)

    // Second sync with the identical policy — unchanged, must not fire.
    await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })
    expect(reapply).toHaveBeenCalledTimes(1)

    // Third sync without the field — policy rolled back to "no policy",
    // changed again, must fire (THK-06).
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v2',
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
    })
    await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })
    expect(reapply).toHaveBeenCalledTimes(2)
  })

  it('a throwing thinking-policy re-resolution never fails the sync (POO-435)', async () => {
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
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
      thinkingPolicy: { version: 1, defaultLevel: 'high' },
    })
    harnessSessionManager.applyThinkingPolicyChange = () => {
      throw new Error('reapply exploded')
    }
    const { syncConnections } = createHarness()

    const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })
    expect(result).toMatchObject({ success: true })
    expect(configState.thinkingPolicy).toEqual({ version: 1, defaultLevel: 'high' })
  })

  it('the start-up VALIDATE sync carries deps so a changed policy re-resolves sessions (POO-435 review M2)', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    // Stored config version differs from the validate verdict → the validate
    // path runs syncAdminConnections. It must receive deps so the committed
    // policy reaches applyThinkingPolicyChange (review M2: previously the
    // recompute never fired on the login/start-up path).
    configState.adminConfigVersion = 'config-v0'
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
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v1',
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
      thinkingPolicy: { version: 1, defaultLevel: 'high' },
    })
    const reapply = jest.fn()
    harnessSessionManager.applyThinkingPolicyChange = reapply
    const { validate } = createHarness()

    const result = await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ loggedIn: true })
    expect(configState.thinkingPolicy).toEqual({ version: 1, defaultLevel: 'high' })
    expect(reapply).toHaveBeenCalledTimes(1)
  })

  it('the post-login (account replacement) sync carries deps so a changed policy re-resolves sessions (POO-435 review M2)', async () => {
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v1',
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
      thinkingPolicy: { version: 1, defaultLevel: 'high' },
    })
    const reapply = jest.fn()
    harnessSessionManager.applyThinkingPolicyChange = reapply
    const { login } = createHarness()

    const result = await login({ clientId: 'client-1', workspaceId: null, webContentsId: null }, 'admin', 'secret')

    expect(result).toMatchObject({ success: true })
    expect(configState.thinkingPolicy).toEqual({ version: 1, defaultLevel: 'high' })
    expect(reapply).toHaveBeenCalledTimes(1)
  })

  it('treats an absent browserFastDecider field as enabled during sync', async () => {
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
      connections: [adminConnection()],
      defaultConnection: 'admin-anthropic',
    })
    const { syncConnections } = createHarness()

    const result = await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ success: true })
    expect(configState.browserFastDeciderEnabled).toBe(true)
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

  // POO-223 (OBS-LOG-02 / OBS-ERR-01): every login attempt leaves one line per
  // stage in the diagnostic log, each carrying the same error code the renderer
  // receives, and nothing secret ever reaches the file.
  const diagDirs: string[] = []
  afterEach(() => {
    disableDiagLog()
    for (const dir of diagDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  function enableTestDiagLog(): string {
    const dir = mkdtempSync(join(tmpdir(), 'polo-admin-diag-'))
    diagDirs.push(dir)
    const filePath = join(dir, 'logs', 'diag.log')
    enableDiagLog({ filePath })
    return filePath
  }
  function readDiagEvents(): Array<Record<string, unknown>> {
    return readDiagTail(500).map(line => JSON.parse(line) as Record<string, unknown>)
  }
  const diagPassword = 'CorrectHorseBattery!'
  const diagIdentifier = 'user-13812345678'

  it('writes the server-side login failure to the diagnostic log with the code and request id', async () => {
    const filePath = enableTestDiagLog()
    const requestId = 'req_5f2c9d1e-8a4b-4c3d-9e7f-0a1b2c3d4e5f'
    adminClientBehavior.login = async () => {
      throw new TestAdminError('Invalid username or password', 'INVALID_CREDENTIALS', { status: 401, details: { requestId } })
    }
    const { login } = createHarness()

    const result = await login({ clientId: 'client-1', workspaceId: null, webContentsId: null }, diagIdentifier, diagPassword)

    expect(result).toEqual({
      success: false,
      errorCode: 'INVALID_CREDENTIALS',
      message: 'Invalid username or password',
      status: 401,
      requestId,
    })
    const events = readDiagEvents()
    expect(events.map(event => event.event)).toEqual([
      'admin_login_started',
      'admin_login_server_result',
      'admin_login_finished',
    ])
    expect(events[0]).toMatchObject({ event: 'admin_login_started', method: 'password' })
    expect(events[1]).toMatchObject({
      event: 'admin_login_server_result', method: 'password', ok: false,
      errorCode: 'INVALID_CREDENTIALS', status: 401, requestId, durationMs: expect.any(Number),
    })
    expect(events[2]).toMatchObject({
      event: 'admin_login_finished', method: 'password', ok: false,
      errorCode: 'INVALID_CREDENTIALS', status: 401, requestId,
    })
    const raw = readFileSync(filePath, 'utf8')
    expect(raw).not.toContain(diagPassword)
    expect(raw).not.toContain(diagIdentifier)
    expect(raw).not.toContain('13812345678')
  })

  it('writes a local credential-store failure with its LOCAL_* code instead of a generic error', async () => {
    const filePath = enableTestDiagLog()
    managerState.setAdminTokensError = new realCredentialStorageError(
      'LOCAL_CREDENTIAL_WRITE_FAILED',
      'Credential store could not be written',
      { cause: new Error('ENOSPC: no space left on device at /Users/someone/.polo-ai/credentials.enc') },
    )
    const { login } = createHarness()

    const result = await login({ clientId: 'client-1', workspaceId: null, webContentsId: null }, diagIdentifier, diagPassword)

    expect(result).toEqual({
      success: false,
      errorCode: 'LOCAL_CREDENTIAL_WRITE_FAILED',
      message: 'Local credentials could not be written; sign-in was not saved',
    })
    const events = readDiagEvents()
    expect(events.map(event => event.event)).toEqual([
      'admin_login_started',
      'admin_login_server_result',
      'admin_login_local_save',
      'admin_login_finished',
    ])
    expect(events[1]).toMatchObject({ event: 'admin_login_server_result', ok: true })
    expect(events[2]).toEqual({ ts: expect.any(String), event: 'admin_login_local_save', ok: false, errorCode: 'LOCAL_CREDENTIAL_WRITE_FAILED' })
    expect(events[3]).toMatchObject({ event: 'admin_login_finished', ok: false, errorCode: 'LOCAL_CREDENTIAL_WRITE_FAILED' })
    const raw = readFileSync(filePath, 'utf8')
    expect(raw).not.toContain('/Users/someone')
    expect(raw).not.toContain('ENOSPC')
    expect(raw).not.toContain(diagPassword)
  })

  it('records a successful login as ok at every stage without storing tokens', async () => {
    const filePath = enableTestDiagLog()
    const { login } = createHarness()

    const result = await login({ clientId: 'client-1', workspaceId: null, webContentsId: null }, diagIdentifier, diagPassword)

    expect(result).toMatchObject({ success: true })
    const events = readDiagEvents()
    expect(events.map(event => [event.event, event.ok])).toEqual([
      ['admin_login_started', undefined],
      ['admin_login_server_result', true],
      ['admin_login_local_save', true],
      ['admin_login_finished', true],
    ])
    const raw = readFileSync(filePath, 'utf8')
    expect(raw).not.toContain('access-token')
    expect(raw).not.toContain('refresh-token')
    expect(raw).not.toContain(diagPassword)
  })

  it('tags phone-code logins with their own method in the diagnostic log', async () => {
    enableTestDiagLog()
    adminClientBehavior.verifyPhoneAuthCode = async () => {
      throw new TestAdminError('Verification code is invalid', 'verification_code_invalid', { status: 400 })
    }
    const { verifyPhoneAuthCode } = createHarness()

    const result = await verifyPhoneAuthCode(
      { clientId: 'client-1', workspaceId: null, webContentsId: null },
      '13800138000',
      '000000',
    )

    expect(result).toMatchObject({ success: false, errorCode: 'verification_code_invalid' })
    expect(readDiagEvents().map(event => [event.event, event.method, event.ok, event.errorCode])).toEqual([
      ['admin_login_started', 'phone_code', undefined, undefined],
      ['admin_login_server_result', 'phone_code', false, 'verification_code_invalid'],
      ['admin_login_finished', 'phone_code', false, 'verification_code_invalid'],
    ])
  })

  it('writes the logout outcome to the diagnostic log', async () => {
    enableTestDiagLog()
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    const { logout } = createHarness()

    expect(await logout({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toEqual({ success: true })
    // POO-227: the session-end record is written where the tokens are
    // deleted (inside `endAdminSession`), before the handler's own outcome
    // line; it carries the reason code and nothing else.
    const events = readDiagEvents()
    expect(events.map(event => [event.event, event.reason, event.ok])).toEqual([
      ['admin_session_ended', 'logout', undefined],
      ['admin_logout', undefined, true],
    ])
    expect(Object.keys(events[0]!).sort()).toEqual(['event', 'reason', 'ts'])
  })

  it('writes admin_session_ended with the call site\'s reason when a refused validation ends the session, and nothing when there is no session to end', async () => {
    const filePath = enableTestDiagLog()
    const { validate } = createHarness()

    // No tokens: nothing to end, no record.
    managerState.tokens = null
    await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })
    expect(readDiagEvents().filter(event => event.event === 'admin_session_ended')).toEqual([])

    // A stored session the server refuses with a DEFINITE verdict code:
    // VALIDATE ends it — the path that used to delete the tokens without any
    // diagnostic record at all. (POO-314: the wire code arrives lower-case.)
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.validate = async () => ({ valid: false, code: 'token_expired' } as unknown as Awaited<ReturnType<typeof adminClientBehavior.validate>>)
    // POO-314 review F1: the definite verdict's machine code rides the result
    // as `errorCode` (normalized upper-case), so the renderer can route
    // TOKEN_EXPIRED to the session-expired login copy.
    expect(await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toEqual({
      loggedIn: false,
      errorCode: 'TOKEN_EXPIRED',
    })
    expect(readDiagEvents().filter(event => event.event === 'admin_session_ended')).toEqual([
      { ts: expect.any(String), event: 'admin_session_ended', reason: 'validate_failed' },
    ])
    expect(managerState.tokens).toBeNull()
    const raw = readFileSync(filePath, 'utf8')
    expect(raw).not.toContain('access-token')
    expect(raw).not.toContain('refresh-token')
    expect(raw).not.toContain('user-1')
  })

  it('keeps the session offline when a validate verdict is undiagnosed (no definite code)', async () => {
    // POO-314: a bare `{valid:false}` — no machine code, no HTTP 401/403 —
    // is not a definite negative decision. The stored credentials survive
    // and VALIDATE answers the loggedIn/offline shape, exactly like a
    // temporary validate failure.
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.validate = async () => ({ valid: false, configVersion: 'config-v1', user: null } as unknown as Awaited<ReturnType<typeof adminClientBehavior.validate>>)
    const { validate } = createHarness()

    const result = await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({
      loggedIn: true,
      offline: true,
      configVersion: 'offline',
      user: { id: 'user-1', username: 'admin' },
    })
    expect(managerState.tokens).not.toBeNull()
    expect(managerState.tokens).toMatchObject({ accessToken: 'access-token' })
  })

  it('keeps credentials offline when the validate verdict carries an unknown code', async () => {
    // POO-314 coverage gap: a `{valid:false}` verdict whose code this build
    // does not know is NOT a definite decision — the stored credentials stay
    // and no session-end is recorded. F9: one diagnostic line explains the
    // offline state with the unknown verdict code.
    enableTestDiagLog()
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.validate = async () => ({ valid: false, code: 'brand_new_server_code' } as unknown as Awaited<ReturnType<typeof adminClientBehavior.validate>>)
    const { validate } = createHarness()

    const result = await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ loggedIn: true, offline: true, configVersion: 'offline' })
    expect(managerState.tokens).not.toBeNull()
    expect(managerState.tokens).toMatchObject({ accessToken: 'access-token' })
    const events = readDiagEvents()
    expect(events.filter(event => event.event === 'admin_session_ended')).toEqual([])
    expect(events.filter(event => event.event === 'admin_validate_kept_offline')).toEqual([
      { ts: expect.any(String), event: 'admin_validate_kept_offline', code: 'brand_new_server_code' },
    ])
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
    // POO-415: the validate round trip and the two capability refreshes are
    // issued together (the token refresh still gates them all) and the
    // response only lands after all three complete — so the config sync is
    // issued strictly after every one of them finished. Staggered delays make
    // a serial implementation fail the issue-offset assertions below.
    const completions: string[] = []
    // POO-415 review: completion order alone cannot distinguish "issued in
    // parallel" from "issued serially, completed in the same order" — record
    // how many completions had landed when EACH request was ISSUED. Parallel
    // issue means all three saw an empty completion list.
    const issueOffsets: Record<string, number> = {}
    adminClientBehavior.validate = async (accessToken: string) => {
      issueOffsets.validate = completions.length
      await new Promise(resolve => setTimeout(resolve, 10))
      completions.push('validate')
      return {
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
      }
    }
    adminClientBehavior.getGenerativeUiCapability = async () => {
      issueOffsets.capabilities = completions.length
      await new Promise(resolve => setTimeout(resolve, 5))
      completions.push('capabilities')
      return {}
    }
    adminClientBehavior.getWebAppArtifactPolicy = async () => {
      issueOffsets['artifact-policy'] = completions.length
      await new Promise(resolve => setTimeout(resolve, 20))
      completions.push('artifact-policy')
      return { enabled: true, maxBundleBytes: 512 * 1024, maxFileCount: 1 }
    }
    adminClientBehavior.getLlmConnections = async () => {
      completions.push('sync')
      return {
        configVersion: 'config-v1',
        connections: [adminConnection()],
        defaultConnection: 'admin-anthropic',
      }
    }
    const { validate } = createHarness()

    const result = await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({
      loggedIn: true,
      configVersion: 'config-v1',
    })
    expect(adminClientCalls[0]!.method).toBe('refresh')
    // All three validated requests were issued (in some order) before the
    // config sync — and all three COMPLETED before it was even issued.
    expect(adminClientCalls.slice(1, 4).map(call => call.method).sort()).toEqual([
      'getGenerativeUiCapability', 'getWebAppArtifactPolicy', 'validate',
    ])
    expect(completions.slice(0, 3).sort()).toEqual(['artifact-policy', 'capabilities', 'validate'])
    expect(completions[3]).toBe('sync')
    // POO-415 review: all three were issued while NOTHING had completed yet
    // — a serial issue would see its predecessors' completions on the wire.
    expect(issueOffsets).toEqual({ validate: 0, capabilities: 0, 'artifact-policy': 0 })
    expect(adminClientCalls[4]!.method).toBe('getLlmConnections')
    expect(adminClientCalls.find(call => call.method === 'validate')?.accessToken).toBe('fresh-access-token')
    expect(managerState.tokens).toMatchObject({
      accessToken: 'fresh-access-token',
      refreshToken: 'fresh-refresh-token',
      userId: 'user-1',
      username: 'admin',
    })
    expect(configState.adminConfigVersion).toBe('config-v1')
  })

  it('POO-415: concurrent validate calls share one in-flight round trip, without result caching', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
      role: 'admin',
      groupIds: [],
    }
    // Hold the remote validate open so both callers provably overlap.
    let releaseValidate!: () => void
    const validateGate = new Promise<void>(resolve => { releaseValidate = resolve })
    adminClientBehavior.validate = async () => {
      await validateGate
      return {
        valid: true,
        configVersion: 'config-v1',
        user: {
          id: 'user-1',
          username: 'admin',
          displayName: 'Admin User',
          role: 'admin',
          groupIds: [],
        },
      }
    }
    const { validate } = createHarness()

    const first = validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })
    const second = validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })
    releaseValidate()
    const [firstResult, secondResult] = await Promise.all([first, second])

    // Same shared in-flight promise → one result object, one request group.
    expect(firstResult).toBe(secondResult)
    expect(firstResult).toMatchObject({ loggedIn: true, configVersion: 'config-v1' })
    expect(adminClientCalls.filter(call => call.method === 'validate')).toHaveLength(1)
    expect(adminClientCalls.filter(call => call.method === 'getGenerativeUiCapability')).toHaveLength(1)
    expect(adminClientCalls.filter(call => call.method === 'getWebAppArtifactPolicy')).toHaveLength(1)
    expect(adminClientCalls.filter(call => call.method === 'getLlmConnections')).toHaveLength(1)

    // Single-flight only — a settled validate never serves the next caller
    // from memory: the next call performs a fresh remote round trip.
    await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })
    expect(adminClientCalls.filter(call => call.method === 'validate')).toHaveLength(2)
  })

  it('POO-415: skips the credential write when the verified user matches the stored tokens field-for-field', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
      role: 'admin',
      groupIds: [],
    }
    const setAdminTokensSpy = jest.spyOn(mockCredentialManager, 'setAdminTokens')
    const { validate } = createHarness()

    // Two sequential validates over an unchanged verified identity: the
    // identity fields already match the stored tokens, so neither run
    // rewrites the credential store.
    expect(await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toMatchObject({ loggedIn: true })
    expect(await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toMatchObject({ loggedIn: true })
    expect(setAdminTokensSpy).not.toHaveBeenCalled()
    expect(managerState.tokens).toMatchObject({ accessToken: 'access-token', userId: 'user-1' })

    // The server stays authoritative: any identity field difference writes.
    adminClientBehavior.validate = async () => ({
      valid: true,
      configVersion: 'config-v1',
      user: {
        id: 'user-1',
        username: 'admin',
        displayName: 'Renamed Admin',
        role: 'admin',
        groupIds: [],
      },
    })
    expect(await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toMatchObject({ loggedIn: true })
    expect(setAdminTokensSpy).toHaveBeenCalledTimes(1)
    expect(managerState.tokens).toMatchObject({ displayName: 'Renamed Admin' })
    setAdminTokensSpy.mockRestore()
  })

  it('returns a revoked-token signal when refresh fails during validate', async () => {
    managerState.tokens = {
      accessToken: 'expired-access-token',
      refreshToken: 'revoked-refresh-token',
      expiresAt: Date.now() - 1000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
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
  })

  // POO-314: the refresh boundary keeps the stored credentials unless the
  // server made a DEFINITE negative decision. A rate limit, an unknown error
  // and an org-level membership denial all ride offline mode with retry; only
  // a definite refusal (or "may not use the desktop" FORBIDDEN/403) deletes.
  it('keeps tokens in offline mode when refresh is rate limited (429)', async () => {
    enableTestDiagLog()
    managerState.tokens = {
      accessToken: 'expired-access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() - 1000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.refresh = async () => {
      throw new TestAdminError('Too many requests', 'VALIDATION_ERROR', { status: 429 })
    }
    const { validate } = createHarness()

    const result = await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({
      loggedIn: true,
      offline: true,
      user: { id: 'user-1', username: 'admin' },
    })
    expect(managerState.tokens).not.toBeNull()
    expect(managerState.tokens).toMatchObject({ refreshToken: 'refresh-token' })
    expect(readDiagEvents().filter(event => event.event === 'admin_session_ended')).toEqual([])
    // POO-314 review F9: the keep-credential decision gets one diagnostic
    // line so field logs can explain the offline state.
    expect(readDiagEvents().filter(event => event.event === 'admin_refresh_kept_offline')).toEqual([
      { ts: expect.any(String), event: 'admin_refresh_kept_offline', errorCode: 'VALIDATION_ERROR', status: 429 },
    ])
  })

  it('keeps tokens in offline mode when refresh fails with an unknown error', async () => {
    enableTestDiagLog()
    managerState.tokens = {
      accessToken: 'expired-access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() - 1000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.refresh = async () => {
      throw new TestAdminError('Gateway answered in an unknown body', 'VALIDATION_ERROR', { status: 418 })
    }
    const { validate } = createHarness()

    const result = await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ loggedIn: true, offline: true })
    expect(managerState.tokens).not.toBeNull()
    expect(managerState.tokens).toMatchObject({ accessToken: 'expired-access-token' })
    expect(readDiagEvents().filter(event => event.event === 'admin_session_ended')).toEqual([])
    // POO-314 review F9: same one-line explanation for the undiagnosed answer.
    expect(readDiagEvents().filter(event => event.event === 'admin_refresh_kept_offline')).toEqual([
      { ts: expect.any(String), event: 'admin_refresh_kept_offline', errorCode: 'VALIDATION_ERROR', status: 418 },
    ])
  })

  it('keeps tokens in offline mode when refresh carries a membership denial without a definite refusal status', async () => {
    // The refresh boundary treats the code set {FORBIDDEN} and the HTTP 403
    // STATUS as definite. A membership code riding a non-403 status (or no
    // status at all) is a business state, not "this token is dead".
    managerState.tokens = {
      accessToken: 'expired-access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() - 1000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.refresh = async () => {
      throw new TestAdminError('Membership suspended', 'MEMBERSHIP_SUSPENDED', { status: 400 })
    }
    const { validate } = createHarness()

    const result = await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ loggedIn: true, offline: true })
    expect(managerState.tokens).not.toBeNull()
  })

  it('ends the session when refresh is forbidden at the refresh boundary', async () => {
    enableTestDiagLog()
    managerState.tokens = {
      accessToken: 'expired-access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() - 1000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.refresh = async () => {
      throw new TestAdminError('Desktop use not permitted', 'FORBIDDEN', { status: 403 })
    }
    const { validate } = createHarness()

    const result = await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ loggedIn: false, errorCode: 'FORBIDDEN' })
    expect(managerState.tokens).toBeNull()
    expect(readDiagEvents().filter(event => event.event === 'admin_session_ended')).toEqual([
      { ts: expect.any(String), event: 'admin_session_ended', reason: 'token_refresh_failed' },
    ])
  })

  it('answers offline when the validate call itself fails with a network error', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.validate = async () => {
      throw new TestAdminError('Failed to reach admin server', 'NETWORK_ERROR')
    }
    const { validate } = createHarness()

    const result = await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({
      loggedIn: true,
      offline: true,
      configVersion: 'offline',
      user: { id: 'user-1', username: 'admin' },
    })
    expect(managerState.tokens).not.toBeNull()
  })

  // POO-314 coverage gap: the validate() call itself answering HTTP 401/403
  // (real wire shape — a JSON body with a machine code) is a definite refusal
  // of these tokens and ends the session. F2: the boundary classification is
  // scoped to this call — a business 403 from the CONNECTION SYNC below must
  // not reach it.
  it('ends the session when the validate call itself answers 401 or 403 with a body code', async () => {
    for (const wireFailure of [
      new TestAdminError('Admin session is no longer valid', 'UNAUTHORIZED', { status: 401 }),
      new TestAdminError('Desktop use not permitted', 'FORBIDDEN', { status: 403 }),
    ]) {
      // enableDiagLog keeps its first configuration while enabled — each
      // iteration needs a fresh log file, not an accumulated one.
      disableDiagLog()
      enableTestDiagLog()
      managerState.tokens = {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresAt: Date.now() + 3600_000,
        userId: 'user-1',
        username: 'admin',
        displayName: 'Admin User',
      }
      adminClientBehavior.validate = async () => {
        throw wireFailure
      }
      const { validate } = createHarness()

      const result = await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })

      expect(result).toMatchObject({ loggedIn: false, errorCode: wireFailure.errorCode })
      expect(managerState.tokens).toBeNull()
      expect(readDiagEvents().filter(event => event.event === 'admin_session_ended')).toEqual([
        { ts: expect.any(String), event: 'admin_session_ended', reason: 'validate_failed' },
      ])
    }
  })

  it('keeps the session when a business 403 comes from the connection sync, not the validate call', async () => {
    // POO-314 review F2: the refresh-boundary classification applies to
    // client.validate() ONLY. A sync-time business 403 (e.g. the scope-mismatch
    // guard) used to delete the credentials through the boundary classifier;
    // now it surfaces as the sync's own failure with the credentials intact.
    enableTestDiagLog()
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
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
    configState.adminConfigVersion = 'config-v0'
    adminClientBehavior.getLlmConnections = async () => {
      throw new TestAdminError('Compute configuration belongs to another ProductSpace', 'FORBIDDEN', { status: 403 })
    }
    const { validate } = createHarness()

    await expect(validate({ clientId: 'client-1', workspaceId: null, webContentsId: null }))
      .rejects.toMatchObject({ errorCode: 'FORBIDDEN' })

    expect(managerState.tokens).not.toBeNull()
    expect(managerState.tokens).toMatchObject({ accessToken: 'access-token' })
    expect(readDiagEvents().filter(event => event.event === 'admin_session_ended')).toEqual([])
  })

  it('validate refreshes the Generative UI remote capability cache', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.getGenerativeUiCapability = async () => ({
      generativeUI: { inline: false },
    })
    const { validate } = createHarness()

    const result = await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ loggedIn: true })
    expect(configState.generativeUiRemoteCapability).toEqual({
      generativeUI: { inline: false },
    })
  })

  it('a failed Generative UI capability read keeps the previous cache value', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    configState.generativeUiRemoteCapability = { generativeUI: { inline: true } }
    adminClientBehavior.getGenerativeUiCapability = async () => {
      throw new Error('temporary capabilities outage')
    }
    const { validate } = createHarness()

    const result = await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ loggedIn: true })
    expect(configState.generativeUiRemoteCapability).toEqual({ generativeUI: { inline: true } })
  })

  it('validate refreshes the web_app artifact policy cache alongside the capability', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.getWebAppArtifactPolicy = async () => ({
      enabled: false, maxBundleBytes: 64 * 1024, maxFileCount: 1,
    })
    const { validate } = createHarness()

    const result = await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ loggedIn: true })
    // The mock captures the raw server policy — the wiring contract is that
    // the fetch result reaches the cache setter on the VALIDATE path.
    expect(configState.webAppArtifactPolicy).toEqual({
      enabled: false, maxBundleBytes: 64 * 1024, maxFileCount: 1,
    })
  })

  it('a failed web_app policy read keeps the previous cache value', async () => {
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: 'user-1',
      username: 'admin',
      displayName: 'Admin User',
    }
    const previous = { enabled: true, maxBundleBytes: 128 * 1024, maxFileCount: 1 }
    configState.webAppArtifactPolicy = previous
    adminClientBehavior.getWebAppArtifactPolicy = async () => {
      throw new Error('temporary policy outage')
    }
    const { validate } = createHarness()

    const result = await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })

    expect(result).toMatchObject({ loggedIn: true })
    expect(configState.webAppArtifactPolicy).toEqual(previous)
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
    expect(configState.adminConfigVersion).toBeUndefined()
    expect(configState.connections.map(connection => connection.slug)).toEqual(['user-local'])
    expect(managerState.deletedCredentialSlugs).toEqual(['admin-anthropic'])
    expect(managerState.llmApiKeys.has('admin-anthropic')).toBe(false)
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
})

describe('original native installation session transport', () => {
  const accountId = '4cfc3c67-7291-4b28-a9b6-c0ebcd193b28'
  const input = {contractVersion: 1 as const,productSpaceId: 'e28016e4-e0a9-40f9-934e-cec7c750a03e',subjectKind: 'personal_artifact' as const,
    subjectId: '824558a4-1a14-4ba2-a58d-833dc641495d',versionId: '97367039-20b8-493c-855d-eebba7fd2a91',version: '1.0.0',checksum: `sha256:${'a'.repeat(64)}`}
  it('refreshes an expired original session before transmitting its immutable work', async () => {
    createHarness()
    managerState.tokens = {userId: accountId,username: 'native-a',accessToken: 'expired-native-a',refreshToken: 'refresh-native-a',expiresAt: Date.now()-1}
    const {admitTrustedNativeInstallation} = await import('../../runtime/native-installations')
    expect((await admitTrustedNativeInstallation(accountId,input)).accountId).toBe(accountId)
    expect(adminClientCalls.map(call=>call.method)).toEqual(['refresh','admitNativeInstallation'])
    expect(adminClientCalls[1]!.accessToken).toBe('fresh-access-token')
  })
  it('does not transmit account A work when account B replaces A during refresh', async () => {
    createHarness()
    managerState.tokens = {userId: accountId,username: 'native-a',accessToken: 'expired-native-a',refreshToken: 'refresh-native-a',expiresAt: Date.now()-1}
    let started!: () => void, release!: () => void
    const ready = new Promise<void>(resolve=>{started=resolve}), blocked = new Promise<void>(resolve=>{release=resolve})
    adminClientBehavior.refresh = async () => {started();await blocked;return {accessToken: 'new-a',refreshToken: 'new-refresh-a',expiresIn: 3600}}
    const {admitTrustedNativeInstallation} = await import('../../runtime/native-installations')
    const pending = admitTrustedNativeInstallation(accountId,input)
    const result = pending.then(value => ({value,error: null as Error|null}),error => ({value: null,error: error as Error}))
    await ready
    managerState.tokens = {userId: 'fc578cce-c646-44a0-9f6c-1bca1b98b8b4',username: 'native-b',accessToken: 'b',refreshToken: 'refresh-b',expiresAt: Date.now()+3600000}
    release();expect((await result).error?.message).toContain('Original installation session changed')
    expect(adminClientCalls.map(call=>call.method)).toEqual(['refresh'])
    expect(managerState.tokens.accessToken).toBe('b')
  })
})

describe('POO-415 product-space compute selection cache', () => {
  const SCOPE = { accountId: 'user-1', productSpaceId: 'space-1' }
  const scopedConnectionsResponse = (configVersion: string, defaultModel: string, productSpaceId: string = SCOPE.productSpaceId) => ({
    configVersion,
    productSpaceId,
    connections: [{ ...adminConnection(), slug: `polo-space-${productSpaceId}`, defaultModel }],
    defaultConnection: `polo-space-${productSpaceId}`,
  })
  const connectionPulls = () => adminClientCalls.filter(call => call.method === 'getLlmConnections')

  beforeEach(() => {
    __resetProductSpaceSelectionCacheForTests()
    __resetAdminConnectionsSyncedListenerForTests()
    managerState.tokens = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      userId: SCOPE.accountId,
      username: 'admin',
      displayName: 'Admin User',
    }
    adminClientBehavior.getLlmConnections = async () => scopedConnectionsResponse('config-v1', 'space-model')
    setRuntimeActiveProductSpaceAccount(SCOPE.accountId)
    setRuntimeActiveProductSpace(SCOPE.productSpaceId, 'enterprise')
  })

  afterEach(() => {
    setRuntimeActiveProductSpace(null)
    __resetProductSpaceSelectionCacheForTests()
  })

  it('caches the selection per scope: the second resolve within the lifetime does not re-pull the connection table', async () => {
    createHarness()
    const first = await resolveProductSpaceConnection(SCOPE)
    expect(first).toEqual({ connectionSlug: 'polo-space-space-1', model: 'space-model' })
    const second = await resolveProductSpaceConnection(SCOPE)
    expect(second).toEqual(first)
    expect(connectionPulls()).toHaveLength(1)
  })

  it('re-syncs once the 60s cache lifetime has passed', async () => {
    createHarness()
    await resolveProductSpaceConnection(SCOPE)
    const realNow = Date.now
    Date.now = () => realNow() + 61_000
    try {
      const selection = await resolveProductSpaceConnection(SCOPE)
      expect(selection).toEqual({ connectionSlug: 'polo-space-space-1', model: 'space-model' })
      expect(connectionPulls()).toHaveLength(2)
    } finally {
      Date.now = realNow
    }
  })

  it('drops the cache when a connection sync commits a changed digest', async () => {
    const { syncConnections } = createHarness()
    await resolveProductSpaceConnection(SCOPE)
    expect(connectionPulls()).toHaveLength(1)
    // An explicit sync commits a CHANGED table (new config version + default
    // model) — a cached selection must not survive it.
    adminClientBehavior.getLlmConnections = async () => scopedConnectionsResponse('config-v2', 'new-space-model')
    expect(await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toMatchObject({ success: true })
    const selection = await resolveProductSpaceConnection(SCOPE)
    expect(selection).toEqual({ connectionSlug: 'polo-space-space-1', model: 'new-space-model' })
    expect(connectionPulls()).toHaveLength(3)
  })

  it('bypasses the cache and re-syncs when the cached connection no longer exists locally', async () => {
    createHarness()
    await resolveProductSpaceConnection(SCOPE)
    configState.connections = []
    configState.defaultConnection = null
    const selection = await resolveProductSpaceConnection(SCOPE)
    // The fresh sync reinstalls the MANAGED selection — never a user-owned
    // endpoint fallback.
    expect(selection).toEqual({ connectionSlug: 'polo-space-space-1', model: 'space-model' })
    expect(connectionPulls()).toHaveLength(2)
    expect(configState.connections.map(connection => connection.slug)).toEqual(['polo-space-space-1'])
  })

  it('does not fall back when the deleted connection is gone server-side too — the original error surfaces', async () => {
    createHarness()
    await resolveProductSpaceConnection(SCOPE)
    configState.connections = []
    configState.defaultConnection = null
    adminClientBehavior.getLlmConnections = async () => ({
      configVersion: 'config-v3',
      productSpaceId: SCOPE.productSpaceId,
      connections: [],
      defaultConnection: null,
    })
    await expect(resolveProductSpaceConnection(SCOPE)).rejects.toThrow('Space compute is not ready')
  })

  it('merges concurrent resolves for the same scope into one connection-table pull', async () => {
    createHarness()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    adminClientBehavior.getLlmConnections = async () => {
      await gate
      return scopedConnectionsResponse('config-v1', 'space-model')
    }
    const first = resolveProductSpaceConnection(SCOPE)
    const second = resolveProductSpaceConnection(SCOPE)
    release()
    const [a, b] = await Promise.all([first, second])
    expect(a).toBe(b)
    expect(connectionPulls()).toHaveLength(1)
  })

  it('POO-415 review: a validate between two resolves does not evict the cache — the table is still pulled once', async () => {
    const { validate } = createHarness()
    const first = await resolveProductSpaceConnection(SCOPE)
    expect(first).toEqual({ connectionSlug: 'polo-space-space-1', model: 'space-model' })
    expect(connectionPulls()).toHaveLength(1)
    // The pre-send validate runs between the two resolves. The config
    // version is unchanged, so it syncs nothing — and the session-snapshot
    // notifications it fires must NOT clear the cache (that blanket
    // subscription is what made the cache unreachable on the real send
    // path, where validate runs before every turn).
    expect(await validate({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toMatchObject({ loggedIn: true })
    expect(connectionPulls()).toHaveLength(1)
    const second = await resolveProductSpaceConnection(SCOPE)
    expect(second).toEqual(first)
    expect(connectionPulls()).toHaveLength(1)
  })

  it('POO-415 review: ending the admin session drops the cached selection', async () => {
    const { logout } = createHarness()
    await resolveProductSpaceConnection(SCOPE)
    expect(connectionPulls()).toHaveLength(1)
    expect(await logout({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toEqual({ success: true })
    // A next login re-commits the fence before its first send, and its own
    // sync would reinstall the local connections the logout wiped — put one
    // back so the ONLY thing standing between this resolve and the stale
    // cache is the session-end clear. With the cache intact this resolve
    // would answer FROM IT (the local existence check passes) instead of
    // re-syncing.
    setRuntimeActiveProductSpace(SCOPE.productSpaceId, 'enterprise')
    setRuntimeActiveProductSpaceAccount(SCOPE.accountId)
    configState.connections = [{ ...adminConnection(), slug: 'polo-space-space-1', defaultModel: 'space-model' }]
    configState.defaultConnection = 'polo-space-space-1'
    await expect(resolveProductSpaceConnection(SCOPE)).rejects.toThrow(/not logged in/i)
  })

  it('POO-415 review: a failed sync never caches — the next resolve re-syncs fresh', async () => {
    createHarness()
    adminClientBehavior.getLlmConnections = async () => {
      throw new TestAdminError('admin unreachable', 'NETWORK_ERROR')
    }
    await expect(resolveProductSpaceConnection(SCOPE)).rejects.toThrow('admin unreachable')
    // The failed attempt cached nothing: with the table reachable again, the
    // next resolve performs a fresh sync and lands the managed selection.
    adminClientBehavior.getLlmConnections = async () => scopedConnectionsResponse('config-v1', 'space-model')
    const selection = await resolveProductSpaceConnection(SCOPE)
    expect(selection).toEqual({ connectionSlug: 'polo-space-space-1', model: 'space-model' })
    expect(connectionPulls()).toHaveLength(2)
  })

  it('POO-415 review: an account switch drops the cache — the new account resolves fresh', async () => {
    createHarness()
    await resolveProductSpaceConnection(SCOPE)
    expect(connectionPulls()).toHaveLength(1)
    // Another account commits the same space: the fence rebinds, and the
    // resolver observes a changed (account, space) pair — the old account's
    // cached selection must not survive the switch.
    managerState.tokens = { ...managerState.tokens!, userId: 'user-2' }
    setRuntimeActiveProductSpaceAccount('user-2')
    const switched = await resolveProductSpaceConnection({ accountId: 'user-2', productSpaceId: SCOPE.productSpaceId })
    expect(switched).toEqual({ connectionSlug: 'polo-space-space-1', model: 'space-model' })
    expect(connectionPulls()).toHaveLength(2)
    // Switching back: the cache was cleared both ways, so the first account
    // re-syncs instead of serving its pre-switch entry.
    managerState.tokens = { ...managerState.tokens!, userId: SCOPE.accountId }
    setRuntimeActiveProductSpaceAccount(SCOPE.accountId)
    const back = await resolveProductSpaceConnection(SCOPE)
    expect(back).toEqual({ connectionSlug: 'polo-space-space-1', model: 'space-model' })
    expect(connectionPulls()).toHaveLength(3)
  })

  it('POO-415 review: a resolve never joins an in-flight one that an invalidation has superseded', async () => {
    const { syncConnections } = createHarness()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    // The FIRST pull belongs to the gated resolve (it carries the
    // pre-commit table); every later pull answers with the committed table.
    let pullIndex = 0
    adminClientBehavior.getLlmConnections = async () => {
      pullIndex += 1
      if (pullIndex === 1) {
        await gate
        // A VALID pre-commit selection — the guard under test must fence it
        // from the cache even though the resolve itself succeeds.
        return scopedConnectionsResponse('config-v1', 'space-model')
      }
      return scopedConnectionsResponse('config-v2', 'new-space-model')
    }
    const stale = resolveProductSpaceConnection(SCOPE)
    // Let the stale resolve actually issue its (gated) pull before anything
    // else runs.
    for (let i = 0; i < 100 && connectionPulls().length === 0; i += 1) await Promise.resolve()
    expect(connectionPulls()).toHaveLength(1)
    // A concurrent OTHER-PATH sync commits a CHANGED table while the resolve
    // is in flight — the in-flight resolve is stamped before that commit.
    expect(await syncConnections({ clientId: 'client-1', workspaceId: null, webContentsId: null })).toMatchObject({ success: true })
    // A resolve arriving NOW must not join the stale in-flight one: it
    // re-syncs and lands the committed table.
    const fresh = await resolveProductSpaceConnection(SCOPE)
    expect(fresh).toEqual({ connectionSlug: 'polo-space-space-1', model: 'new-space-model' })
    expect(connectionPulls()).toHaveLength(3)
    release()
    // The stale resolve carries a VALID pre-commit selection, but its commit
    // lands AFTER the newer table — its own digest clear must not re-earn
    // freshness (round-2 review, finding 3): it settles without writing the
    // cache, so the next resolve re-syncs instead of serving the pre-commit
    // table.
    expect(await stale).toEqual({ connectionSlug: 'polo-space-space-1', model: 'space-model' })
    const afterStale = await resolveProductSpaceConnection(SCOPE)
    expect(afterStale).toEqual({ connectionSlug: 'polo-space-space-1', model: 'new-space-model' })
    expect(connectionPulls()).toHaveLength(4)
  })

  it('never serves a cached selection across an account/space switch — the resolver clears on a changed scope', async () => {
    createHarness()
    await resolveProductSpaceConnection(SCOPE)
    expect(connectionPulls()).toHaveLength(1)
    // A fence replacement must fail closed even with a warm cache.
    setRuntimeActiveProductSpace('space-2', 'enterprise')
    await expect(resolveProductSpaceConnection(SCOPE)).rejects.toThrow('Original ProductSpace is not active')
    expect(connectionPulls()).toHaveLength(1)
    // Resolving a DIFFERENT space commits the switch: the fresh sync answers
    // it, and the changed (account, space) pair cleared the old entry.
    adminClientBehavior.getLlmConnections = async () => scopedConnectionsResponse('config-v1', 'space-2-model', 'space-2')
    const switched = await resolveProductSpaceConnection({ accountId: SCOPE.accountId, productSpaceId: 'space-2' })
    expect(switched).toEqual({ connectionSlug: 'polo-space-space-2', model: 'space-2-model' })
    expect(connectionPulls()).toHaveLength(2)
    // Back on the original scope: the switch cleared the cache, so this
    // resolve re-syncs instead of serving the pre-switch entry.
    adminClientBehavior.getLlmConnections = async () => scopedConnectionsResponse('config-v1', 'space-model')
    setRuntimeActiveProductSpace(SCOPE.productSpaceId, 'enterprise')
    const selection = await resolveProductSpaceConnection(SCOPE)
    expect(selection).toEqual({ connectionSlug: 'polo-space-space-1', model: 'space-model' })
    expect(connectionPulls()).toHaveLength(3)
  })
})
