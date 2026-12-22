import { afterAll, afterEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HandlerDeps } from '@polo-ai/server-core/handlers'
import type { HandlerFn, RpcServer } from '@polo-ai/server-core/transport'
import type { AppCatalogCacheEntry } from '@polo-ai/shared/admin'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type {
  CatalogLocalAppScope,
  LocalAppCatalogInstallRequest,
  LocalAppInstalledApp,
  LocalAppRuntimeStatus,
  LocalAppStartResult,
} from '@polo-ai/shared/protocol'
import {
  createCatalogRuntimeAppId,
  MAX_CATALOG_STATUS_SCOPES,
  ScopedLocalAppRuntimeRegistry,
  validateCatalogLocalAppScope,
} from '../../local-app-runtime/scoped-registry'
import {
  LocalAppRuntimeManager,
  type LocalAppRuntimeManagerOptions,
} from '../../local-app-runtime/manager'
import { LocalAppRuntimeError } from '../../local-app-runtime/runtime-error'

type StoredTokens = {
  accessToken: string
  refreshToken: string
  expiresAt: number
  userId: string
  username: string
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

// Partial-mock baseline: load the real contract/type modules (not the mocked
// barrel) so the barrel mocks below can expose the exports that product code
// now imports from '@polo-ai/shared/admin' (POO-333 组B).
const actualNativeInstallationsContract = await import(
  '../../../../../../packages/shared/src/admin/native-installations-contract'
)
const actualSkillTurnContract = await import(
  '../../../../../../packages/shared/src/admin/skill-turn-contract'
)
const actualProjectSkillsContract = await import(
  '../../../../../../packages/shared/src/admin/project-skills-contract'
)
const actualAdminTypes = await import('../../../../../../packages/shared/src/admin/types')
const actualCredentials = await import(
  '../../../../../../packages/shared/src/credentials/index'
)
// Real server-core runtime namespaces, loaded through the relative (mock-linked)
// graph. They are re-registered under their package specifiers below so every
// package-spelled import in the electron chain binds the SAME instances the
// relative-imported admin handler uses (single runtime-state graph).
const actualServerCoreAdmin = await import(
  '../../../../../../packages/server-core/src/handlers/rpc/admin'
)
const actualServerCoreRuntimeIndex = await import(
  '../../../../../../packages/server-core/src/runtime/index'
)
const actualServerCoreProductSpaceExecutions = await import(
  '../../../../../../packages/server-core/src/runtime/product-space-executions'
)
const actualServerCoreTrustedStartGate = await import(
  '../../../../../../packages/server-core/src/runtime/trusted-start-gate'
)
const actualServerCoreCatalogAuthority = await import(
  '../../../../../../packages/server-core/src/runtime/product-space-catalog-authority'
)
const actualServerCoreLegacyStateCleaners = await import(
  '../../../../../../packages/server-core/src/runtime/legacy-state-cleaners'
)
const actualServerCorePublishBinding = await import(
  '../../../../../../packages/server-core/src/runtime/publish-binding'
)

const scope: CatalogLocalAppScope = {
  kind: 'catalog',
  accountId: 'account\0a',
  organizationId: '16666666-6666-4666-8666-666666666661',
  catalogAppId: 'catalog-app',
}
let tokens: StoredTokens | null = null
let accessMode: 'online' | 'offline' | 'denied' | null = 'online'
const deniedAccounts = new Set<string>()
let runtimeRegistry: ScopedLocalAppRuntimeRegistry | null = null
let remoteLogout: (accessToken: string) => Promise<void> = async () => {}
let refreshAdmin: (refreshToken: string) => Promise<{
  accessToken: string
  refreshToken: string
  expiresIn: number
}> = async () => ({
  accessToken: 'refreshed-access',
  refreshToken: 'refreshed-refresh',
  expiresIn: 3_600,
})
let validateAdmin: (accessToken: string) => Promise<unknown> = async () => ({
  valid: true,
  user: {
    id: scope.accountId,
    username: 'account-a',
    displayName: null,
    role: 'member',
    groupIds: [],
  },
  configVersion: 'catalog-v1',
})
let getAppCatalogAdmin: (
  accessToken: string,
  organizationId: string,
  appConfigVersion?: string,
) => Promise<unknown> = defaultGetAppCatalogAdmin
let listOrganizationsAdmin: (accessToken: string) => Promise<unknown> =
  async () => ({ organizations: [] })
// POO-333 组B: ProductSpace launch admission (requireLegacyLaunchAdmission,
// local-apps.ts:1898/:1903) reads the negotiated ProductSpace surfaces off the
// same AdminClient; default to the signed-in active-space answer the
// session-ending tests assume. 'enterprise' is the real wire kind —
// 'organization' is not in the ProductSpaceRefSchema enum (POO-333 审查修复).
let listProductSpacesAdmin: (accessToken: string) => Promise<unknown> = async () => ({
  productSpaces: [{
    id: scope.organizationId,
    accessMode: 'active',
    kind: 'enterprise',
  }],
})
let getProductSpaceCatalogAdmin: (
  accessToken: string,
  context: unknown,
) => Promise<unknown> = async () => ({ entries: [] })
let tokensExpired = false
let denyCatalogCacheError: Error | null = null
let saveCatalogError: Error | null = null
let catalog = createCatalog()
const temporaryRoots: string[] = []

function createCatalog(): AppCatalogCacheEntry {
  return {
    accountId: scope.accountId,
    organizationId: scope.organizationId,
    authorizationStatus: 'authorized' as const,
    appConfigVersion: 'catalog-v1',
    syncedAt: 1,
    apps: [{
      id: scope.catalogAppId,
      organizationId: scope.organizationId,
      name: 'Catalog App',
      description: '',
      deliveryMode: 'local_bundle' as const,
      availability: 'available' as const,
      sortOrder: 0,
      currentRelease: {
        version: '1.0.0',
        runtime: 'static' as const,
        downloadUrl: 'https://catalog.example/app.zip',
        checksum: 'a'.repeat(64),
        sizeBytes: 1,
      },
    }],
  }
}

async function defaultGetAppCatalogAdmin(
  _accessToken: string,
  _organizationId: string,
  appConfigVersion?: string,
): Promise<unknown> {
  return appConfigVersion === undefined
    ? {
        notModified: false,
        appConfigVersion: catalog.appConfigVersion,
        apps: catalog.apps,
      }
    : { notModified: true }
}

// Extends the REAL AdminError (loaded before the barrel mock below) so every
// cross-module `instanceof AdminError` in product code — including modules
// that import concrete files (authorization, secure-storage) rather than the
// mocked barrel — recognizes test-thrown errors.
class TestAdminError extends actualAdminTypes.AdminError {
  constructor(message: string, errorCode: any, options?: { status?: number }) {
    super(message, errorCode, options)
  }
}

class TestAdminClient {
  constructor(_adminUrl: string) {}

  refresh(refreshToken: string): Promise<unknown> {
    return refreshAdmin(refreshToken)
  }

  validate(accessToken: string): Promise<unknown> {
    return validateAdmin(accessToken)
  }

  logout(accessToken: string): Promise<void> {
    return remoteLogout(accessToken)
  }

  getAppCatalog(
    accessToken: string,
    organizationId: string,
    appConfigVersion?: string,
  ): Promise<unknown> {
    return getAppCatalogAdmin(accessToken, organizationId, appConfigVersion)
  }

  listOrganizations(accessToken: string): Promise<unknown> {
    return listOrganizationsAdmin(accessToken)
  }

  listProductSpaces(accessToken: string): Promise<unknown> {
    return listProductSpacesAdmin(accessToken)
  }

  getProductSpaceCatalog(accessToken: string, context: unknown): Promise<unknown> {
    return getProductSpaceCatalogAdmin(accessToken, context)
  }
}

const credentialManager = {
  async getAdminTokens(): Promise<StoredTokens | null> {
    return tokens
  },
  async setAdminTokens(next: StoredTokens): Promise<void> {
    tokens = { ...next }
  },
  async deleteAdminTokens(): Promise<boolean> {
    const existed = tokens !== null
    tokens = null
    return existed
  },
  // POO-333 组B: endAdminSession now proves deletion with a presence read.
  async inspectAdminCredentialPresence(): Promise<
    { status: 'absent' } | { status: 'found' } | { status: 'unreadable_or_invalid'; reason: string }
  > {
    return tokens === null ? { status: 'absent' } : { status: 'found' }
  },
  async deleteLlmCredentials(): Promise<void> {},
  isExpired(): boolean {
    return tokensExpired
  },
  async list(): Promise<string[]> {
    return []
  },
  async delete(): Promise<boolean> {
    return false
  },
}

// app-sdk-service (loaded transitively via ../local-apps → app-sdk-service)
// imports { app, ipcMain, shell } from 'electron' at module load; bun test has
// no real electron runtime, so stub the surface these paths touch.
mock.module('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
  },
  ipcMain: {
    handle: () => {},
    handleOnce: () => {},
    on: () => {},
    once: () => {},
    removeAllListeners: () => {},
  },
  shell: {
    openExternal: async () => {},
    openPath: async () => '',
  },
}))

// Dual registration (same pattern as admin.isolated.ts's commit-module mock):
// bun keys mock re-binding by how the registering file resolves the specifier,
// so the shared barrels are registered under BOTH the package spelling and the
// file-path spelling server-core modules resolve to from their own tree.
const credentialsMock = () => ({
  // Real barrel namespace (CredentialStorageError and the rest of the value
  // surface product modules import); only the manager itself is replaced.
  ...actualCredentials,
  getCredentialManager: () => credentialManager,
  // App-SDK session/image services import this from the barrel at module
  // load; session-ending tests never spawn an SDK session, so fail closed.
  startInvocationCredentialProxy: async () => {
    throw new Error('Invocation credential proxy is not available in this test')
  },
})
mock.module('@polo-ai/shared/credentials', credentialsMock)
mock.module(
  '../../../../../../packages/shared/src/credentials/index',
  credentialsMock,
)

// The native-installations runtime reads CONFIG_DIR at module load. Point it
// at a private per-process temp dir instead of a fixed shared path, and remove
// it in afterAll (POO-333 审查修复 P3-1, consistent with the other suites).
const configDirRoot = mkdtempSync(join(tmpdir(), 'polo-test-config-'))

const configMock = () => ({
  getAdminUrl: () => 'https://admin.example.com',
  getAdminConfigVersion: () => undefined,
  setAdminConfigVersion: () => {},
  getLlmConnections: () => [],
  getLlmConnection: () => null,
  addLlmConnection: () => true,
  updateLlmConnection: () => true,
  deleteLlmConnection: () => true,
  setDefaultLlmConnection: () => true,
  setBrowserFastDeciderEnabled: () => {},
  setGenerativeUiRemoteCapability: () => {},
  setWebAppArtifactPolicy: () => {},
  CONFIG_DIR: configDirRoot,
  // Trusted caller-Workspace existence check (POO-54 START path); session
  // ending tests never start a ProductSpace runtime.
  getWorkspaceByNameOrId: () => null,
})
mock.module('@polo-ai/shared/config', configMock)
mock.module('../../../../../../packages/shared/src/config/index', configMock)

const adminBarrelMock = () => ({
  AdminClient: TestAdminClient,
  // Value exports product modules now import from the barrel (POO-333 组B):
  // contract schemas/types and the local error-code table are the real
  // module namespaces so behavior stays closed. Real namespaces spread first;
  // the deliberate TestAdminError binding below must not be overwritten by
  // `...actualAdminTypes`'s real AdminError (cross-module `instanceof` above).
  ...actualNativeInstallationsContract,
  ...actualSkillTurnContract,
  ...actualProjectSkillsContract,
  ...actualAdminTypes,
  AdminError: TestAdminError,
  analyzeCreatorAppPayload: () => ({ status: 'invalid', message: 'not configured' }),
  createCanonicalCreatorAppBundle: () => { throw new Error('not configured') },
  decodeCreatorAppPayloadZip: () => { throw new Error('not configured') },
  normalizeCreatorAppPayloadRoot: (entries: unknown) => entries,
  resolveCreatorAppPublishingOrganization: () => ({ organizationId: null, source: 'none' }),
  getSafeAdminErrorMessage: () => 'Admin request failed',
  getAppCatalogApps: (entry: AppCatalogCacheEntry) => [
    ...entry.apps,
    ...(entry.withdrawnApps ?? []),
  ],
  getCachedAppCatalog: (
    accountId: string,
    organizationId: string,
  ) => accountId === catalog.accountId && organizationId === catalog.organizationId
    ? catalog
    : null,
  listCachedAppCatalogs: (accountId: string) =>
    accountId === catalog.accountId ? [catalog] : [],
  saveAppCatalog: (
    accountId: string,
    organizationId: string,
    response: {
      appConfigVersion: string
      apps: AppCatalogCacheEntry['apps']
    },
    _syncedAt?: number,
    retainedWithdrawnAppIds: ReadonlySet<string> = new Set(),
  ) => {
    if (saveCatalogError) throw saveCatalogError
    const visibleIds = new Set(response.apps.map(app => app.id))
    const withdrawnById = new Map([
      ...(catalog.withdrawnApps ?? []).filter(app => !visibleIds.has(app.id)),
      ...catalog.apps
        .filter(app => !visibleIds.has(app.id))
        .map(app => ({ ...app, availability: 'withdrawn' as const })),
    ].map(app => [app.id, app]))
    const withdrawnCandidates = [...withdrawnById.values()]
    const retained = withdrawnCandidates.filter(app =>
      retainedWithdrawnAppIds.has(app.id))
    const retainedIds = new Set(retained.map(app => app.id))
    const withdrawnApps = [
      ...retained,
      ...withdrawnCandidates.filter(app => !retainedIds.has(app.id)),
    ].slice(0, 10_000)
    catalog = {
      ...catalog,
      accountId,
      organizationId,
      authorizationStatus: 'authorized',
      appConfigVersion: response.appConfigVersion,
      syncedAt: Date.now(),
      apps: response.apps.map(app => ({
        ...app,
        availability: 'available' as const,
      })),
      withdrawnApps,
    }
    return catalog
  },
  getAppCatalogAccessMode: (accountId: string) =>
    deniedAccounts.has(accountId) ? 'denied' : accessMode ?? 'offline',
  isAppCatalogAccessDeniedForAccount: (accountId: string) =>
    deniedAccounts.has(accountId),
  setAppCatalogAccessMode: (
    _accountId: string,
    _organizationId: string,
    mode: typeof accessMode,
  ) => {
    accessMode = mode
  },
  denyAppCatalogAccessForAccount: (accountId: string) => {
    deniedAccounts.add(accountId)
    if (accountId === scope.accountId && accessMode !== null) {
      accessMode = 'denied'
    }
  },
  resumeAppCatalogAccessForAccount: (accountId: string) => {
    deniedAccounts.delete(accountId)
  },
  denyCachedAppCatalogAuthorization: () => {
    if (denyCatalogCacheError) throw denyCatalogCacheError
    catalog = {
      ...catalog,
      authorizationStatus: 'denied',
      apps: catalog.apps.map(app => ({
        ...app,
        availability: 'unavailable' as const,
      })),
    }
    return catalog
  },
  denyCachedAppCatalogAuthorizationForAccount: (accountId: string) => {
    if (accountId !== scope.accountId) return []
    if (denyCatalogCacheError) throw denyCatalogCacheError
    catalog = {
      ...catalog,
      authorizationStatus: 'denied',
      apps: catalog.apps.map(app => ({
        ...app,
        availability: 'unavailable' as const,
      })),
    }
    return [catalog]
  },
})
mock.module('@polo-ai/shared/admin', adminBarrelMock)
mock.module('../../../../../../packages/shared/src/admin/index', adminBarrelMock)

// Identity re-registration: expose the relative-graph real namespaces under
// their package specifiers so electron modules (local-app-runtime/index,
// local-apps.ts, app-sdk-service.ts) resolve the SAME admin handler and
// runtime-state instances as the test (single graph, shared state).
mock.module('@polo-ai/server-core/handlers/rpc/admin', () => actualServerCoreAdmin)
mock.module('@polo-ai/server-core/runtime', () => actualServerCoreRuntimeIndex)
mock.module('@polo-ai/server-core/runtime/product-space-executions', () => actualServerCoreProductSpaceExecutions)
mock.module('@polo-ai/server-core/runtime/trusted-start-gate', () => actualServerCoreTrustedStartGate)
mock.module('@polo-ai/server-core/runtime/product-space-catalog-authority', () => actualServerCoreCatalogAuthority)
mock.module('@polo-ai/server-core/runtime/legacy-state-cleaners', () => actualServerCoreLegacyStateCleaners)
mock.module('@polo-ai/server-core/runtime/publish-binding', () => actualServerCorePublishBinding)

mock.module('../../local-app-runtime', () => ({
  getScopedLocalAppRuntimeRegistry: () => {
    if (!runtimeRegistry) throw new Error('Scoped runtime registry is not ready')
    return runtimeRegistry
  },
  // The trusted runtime coordinator is a local-app-runtime production
  // dependency of the handler module; session-ending tests never start a
  // ProductSpace runtime, so a minimal fail-closed stub is sufficient.
  getLocalAppRuntimeCoordinator: () => {
    throw new Error('ProductSpace runtime coordinator is not available in this test')
  },
  hasLocalAppRuntimeCoordinator: () => false,
  // app-sdk-service imports these from the barrel at module load; the
  // session-ending tests never create App SDK sessions, so path stubs mirroring
  // the real layout (userData/local-apps/...) are sufficient.
  createCatalogRuntimeAppId,
  getLocalAppDataDir: (appId: string) => `/tmp/polo-test-local-apps/apps/${appId}/data`,
  getLocalAppVersionDir: (appId: string, version: string) =>
    `/tmp/polo-test-local-apps/apps/${appId}/versions/${version}`,
  LocalAppRuntimeError,
  MAX_CATALOG_STATUS_SCOPES,
  validateCatalogLocalAppScope,
}))

// NOTE: admin.ts must be imported by RELATIVE path. bun mock.module bindings
// registered from this electron test only re-link server-core modules pulled
// in through a relative specifier; the package-spelled import binds the REAL
// credential manager and every test then reads "Admin session is not logged
// in". The identity re-registrations above route the package-spelled imports
// of the electron chain (local-app-runtime/index, local-apps.ts,
// app-sdk-service.ts) to these SAME instances, so runtime state stays shared.
const { registerAdminHandlers } = await import(
  '../../../../../../packages/server-core/src/handlers/rpc/admin'
)
const { registerLocalAppHandlers } = await import('../local-apps')
const {
  getRuntimeActiveProductSpace,
  listRegisteredProductSpaceExecutions,
  registerProductSpaceExecution,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
  stopRegisteredProductSpaceExecutionsForAccount,
} = await import(
  '../../../../../../packages/server-core/src/runtime/product-space-executions'
)

function createSignedInTokens(): StoredTokens {
  return {
    accessToken: 'account-a-access',
    refreshToken: 'account-a-refresh',
    expiresAt: Date.now() + 60_000,
    userId: scope.accountId,
    username: 'account-a',
  }
}

function installRequest(): LocalAppCatalogInstallRequest {
  const release = catalog.apps[0]!.currentRelease!
  return {
    scope,
    appConfigVersion: catalog.appConfigVersion,
    permissions: [],
    release: {
      version: release.version,
      runtime: release.runtime,
      checksum: release.checksum,
      sizeBytes: release.sizeBytes,
      platform: release.platform ?? null,
      arch: release.arch ?? null,
    },
  }
}

function registerProductionHandlers(
  root: string,
  options: {
    onAdminSessionEnding?: (accountId: string) => Promise<void>
    onAdminCatalogScopeDenied?: (
      accountId: string,
      organizationId: string,
    ) => Promise<void>
    onAdminCatalogAppsWithdrawn?: (
      accountId: string,
      organizationId: string,
      catalogAppIds: readonly string[],
    ) => Promise<void>
    onAdminCatalogAppsAuthorized?: (
      accountId: string,
      organizationId: string,
      catalogAppIds: readonly string[],
    ) => void
    getRetainedCatalogAppIds?: (
      accountId: string,
      organizationId: string,
    ) => Promise<ReadonlySet<string>>
  } = {},
) {
  const handlers = new Map<string, HandlerFn>()
  const server = {
    handle(channel, handler) {
      handlers.set(channel, handler)
    },
    push() {},
    async invokeClient() {
      return null
    },
    hasClientCapability() {
      return false
    },
    findClientsWithCapability() {
      return []
    },
  } satisfies RpcServer
  const deps = {
    // POO-467: the bell aggregate members joined ISessionManager — this
    // fixture only exercises admin/local-app handlers, so they answer empty.
    sessionManager: {
      getNotificationCenter: () => ({ needs: [], fresh: [], seen: [], runningCount: 0 }),
      markNotificationsSeen: async () => ({ marked: [] }),
      clearActiveViewingSessionFor: () => {},
    } as unknown as HandlerDeps['sessionManager'],
    oauthFlowStore: {} as HandlerDeps['oauthFlowStore'],
    platform: {
      appRootPath: root,
      resourcesPath: root,
      isPackaged: false,
      appVersion: '0.0.0-test',
      isDebugMode: true,
      logger: {
        info() {},
        warn() {},
        error() {},
        debug() {},
      },
      imageProcessor: {
        async getMetadata() {
          return null
        },
        async process() {
          return Buffer.from('')
        },
      },
    },
    onAdminSessionEnding: options.onAdminSessionEnding
      ?? (async (accountId: string) => {
        // Mirrors the production wiring in main/index.ts: session ending
        // stops EVERY registered execution of the account — assistant
        // sessions and Local Apps alike.
        await stopRegisteredProductSpaceExecutionsForAccount(accountId)
        await runtimeRegistry!.stopAccount(accountId)
      }),
    onAdminCatalogScopeDenied: options.onAdminCatalogScopeDenied
      ?? ((accountId: string, organizationId: string) =>
        runtimeRegistry!.stopOrganization(accountId, organizationId)),
    onAdminCatalogAppsWithdrawn: options.onAdminCatalogAppsWithdrawn
      ?? ((
        accountId: string,
        organizationId: string,
        catalogAppIds: readonly string[],
      ) => runtimeRegistry!.stopApps(catalogAppIds.map(catalogAppId => ({
        kind: 'catalog',
        accountId,
        organizationId,
        catalogAppId,
      })))),
    onAdminCatalogAppsAuthorized: options.onAdminCatalogAppsAuthorized
      ?? ((
        accountId: string,
        organizationId: string,
        catalogAppIds: readonly string[],
      ) => runtimeRegistry!.authorizeApps(catalogAppIds.map(catalogAppId => ({
        kind: 'catalog',
        accountId,
        organizationId,
        catalogAppId,
      })))),
    getRetainedCatalogAppIds: options.getRetainedCatalogAppIds
      ?? ((accountId: string, organizationId: string) =>
        runtimeRegistry!.getRetainedCatalogAppIds(
          accountId,
          organizationId,
        )),
    onAdminSessionStarted: (accountId: string) =>
      runtimeRegistry!.resumeAccount(accountId),
  } satisfies HandlerDeps
  registerAdminHandlers(server, deps)
  registerLocalAppHandlers(server, {
    windowManager: {
      getWorkspaceForWindow: () => 'ws-window',
    },
  } as never)
  setRuntimeActiveProductSpace(scope.organizationId)
  setRuntimeActiveProductSpaceAccount(scope.accountId)
  return {
    handlers,
    context: {
      clientId: 'renderer',
      workspaceId: null,
      webContentsId: 1,
      signal: new AbortController().signal,
    },
  }
}

async function createAuthorizationHarness() {
  const root = await mkdtemp(join(tmpdir(), 'polo-admin-authorization-'))
  temporaryRoots.push(root)
  let managerFactoryCalls = 0
  runtimeRegistry = new ScopedLocalAppRuntimeRegistry({
    rootDir: root,
    managerFactory: () => {
      managerFactoryCalls += 1
      throw new Error('authorization test must not create a runtime manager')
    },
  })
  tokens = createSignedInTokens()
  accessMode = 'denied'
  return {
    ...registerProductionHandlers(root),
    managerFactoryCalls: () => managerFactoryCalls,
  }
}

afterAll(async () => {
  await rm(configDirRoot, { recursive: true, force: true })
})

afterEach(async () => {
  runtimeRegistry = null
  tokens = null
  accessMode = 'online'
  deniedAccounts.clear()
  remoteLogout = async () => {}
  refreshAdmin = async () => ({
    accessToken: 'refreshed-access',
    refreshToken: 'refreshed-refresh',
    expiresIn: 3_600,
  })
  validateAdmin = async () => ({
    valid: true,
    user: {
      id: scope.accountId,
      username: 'account-a',
      displayName: null,
      role: 'member',
      groupIds: [],
    },
    configVersion: 'catalog-v1',
  })
  getAppCatalogAdmin = defaultGetAppCatalogAdmin
  listOrganizationsAdmin = async () => ({ organizations: [] })
  tokensExpired = false
  denyCatalogCacheError = null
  saveCatalogError = null
  catalog = createCatalog()
  await Promise.all(temporaryRoots.splice(0).map(root =>
    rm(root, { recursive: true, force: true })))
})

describe('Admin session and scoped local app production wiring', () => {
  it('accepts full organization entity ids through Catalog sync and batch status', async () => {
    const root = await mkdtemp(join(tmpdir(), 'polo-catalog-entity-id-'))
    temporaryRoots.push(root)
    let managerFactoryCalls = 0
    runtimeRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir: root,
      managerFactory: () => {
        managerFactoryCalls += 1
        throw new Error('status reads must not materialize a runtime manager')
      },
    })
    tokens = createSignedInTokens()
    accessMode = 'online'
    const { handlers, context } = registerProductionHandlers(root)
    const sync = handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!
    const getStatuses = handlers.get(
      RPC_CHANNELS.localApps.GET_RUNTIME_STATUSES,
    )!

    for (const organizationId of [
      'tenant:creator-space',
      '组织：研发圈',
      'organization\0creator',
      `org:${'x'.repeat(508)}`,
    ]) {
      // The committed active fence follows the space under test.
      setRuntimeActiveProductSpace(organizationId)
      setRuntimeActiveProductSpaceAccount(scope.accountId)
      const entityScope = { ...scope, organizationId }
      catalog = {
        ...createCatalog(),
        organizationId,
        apps: createCatalog().apps.map(app => ({ ...app, organizationId })),
      }
      getAppCatalogAdmin = async (
        _accessToken,
        requestedOrganizationId,
        requestedVersion,
      ) => {
        expect(requestedOrganizationId).toBe(organizationId)
        expect(requestedVersion).toBeUndefined()
        return {
          notModified: false,
          appConfigVersion: catalog.appConfigVersion,
          apps: catalog.apps,
        }
      }

      await expect(sync(context, organizationId, { force: true }))
        .resolves.toMatchObject({
          success: true,
          catalog: { organizationId },
        })
      await expect(getStatuses(context, { scopes: [entityScope] }))
        .resolves.toEqual([expect.objectContaining({
          appId: scope.catalogAppId,
          scope: entityScope,
          status: 'not_installed',
        })])
    }
    expect(managerFactoryCalls).toBe(0)
  })

  it('denies cold cached scopes while session cleanup and denied-cache persistence are pending', async () => {
    const root = await mkdtemp(join(tmpdir(), 'polo-admin-cold-cache-ending-'))
    temporaryRoots.push(root)
    let managerFactoryCalls = 0
    runtimeRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir: root,
      managerFactory: () => {
        managerFactoryCalls += 1
        throw new Error('account gate must reject before runtime access')
      },
    })
    tokens = createSignedInTokens()
    accessMode = null
    denyCatalogCacheError = new Error('disk full')
    catalog = {
      ...createCatalog(),
      apps: [
        ...createCatalog().apps,
        {
          id: 'remote-app',
          organizationId: scope.organizationId,
          name: 'Remote App',
          description: '',
          deliveryMode: 'remote_url' as const,
          remoteUrl: 'https://catalog.example/remote',
          availability: 'available' as const,
          sortOrder: 1,
        },
      ],
    }
    const cleanupStarted = createDeferred<void>()
    const finishCleanup = createDeferred<void>()
    const { handlers, context } = registerProductionHandlers(root, {
      onAdminSessionEnding: async () => {
        cleanupStarted.resolve()
        await finishCleanup.promise
      },
    })
    const logout = handlers.get(RPC_CHANNELS.admin.LOGOUT)!
    const resolveRemote = handlers.get(
      RPC_CHANNELS.localApps.RESOLVE_REMOTE_URL,
    )!
    const start = handlers.get(RPC_CHANNELS.localApps.START)!
    const remoteScope: CatalogLocalAppScope = {
      ...scope,
      catalogAppId: 'remote-app',
    }

    const pendingLogout = logout(context)
    await cleanupStarted.promise

    expect(catalog.authorizationStatus).toBe('authorized')
    await expect(resolveRemote(context, remoteScope)).rejects.toMatchObject({
      code: 'NOT_AUTHORIZED',
    })
    await expect(start(context, scope)).rejects.toMatchObject({
      code: 'NOT_AUTHORIZED',
    })
    expect(managerFactoryCalls).toBe(0)

    finishCleanup.resolve()
    await expect(pendingLogout).resolves.toEqual({ success: true })
  })

  it('fences an entered start before slow remote logout and stops its process', async () => {
    const startEntered = createDeferred<void>()
    const finishStart = createDeferred<LocalAppStartResult>()
    const processStopped = createDeferred<void>()
    const calls: string[] = []

    class DeferredStartManager extends LocalAppRuntimeManager {
      constructor(options: LocalAppRuntimeManagerOptions) {
        super(options)
      }

      override start(appId: string): Promise<LocalAppStartResult> {
        calls.push('start')
        startEntered.resolve()
        return finishStart.promise
      }

      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        calls.push('stop')
        processStopped.resolve()
        return { appId, status: 'stopped' }
      }
    }

    const root = await mkdtemp(join(tmpdir(), 'polo-admin-ending-'))
    temporaryRoots.push(root)
    runtimeRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir: root,
      managerFactory: options => new DeferredStartManager(options),
    })
    tokens = createSignedInTokens()
    const remoteLogoutStarted = createDeferred<void>()
    const finishRemoteLogout = createDeferred<void>()
    let remoteLogoutCompleted = false
    remoteLogout = async () => {
      remoteLogoutStarted.resolve()
      await finishRemoteLogout.promise
      remoteLogoutCompleted = true
    }

    const { handlers, context } = registerProductionHandlers(root)
    const start = handlers.get(RPC_CHANNELS.localApps.START)!
    const logout = handlers.get(RPC_CHANNELS.admin.LOGOUT)!

    const pendingStart = start(context, scope)
    await startEntered.promise
    const pendingLogout = logout(context)
    await remoteLogoutStarted.promise

    finishStart.resolve({
      appId: createCatalogRuntimeAppId(scope),
      version: '1.0.0',
      url: 'http://127.0.0.1:4567',
      port: 4567,
    })
    await expect(pendingStart).rejects.toMatchObject({
      code: 'NOT_AUTHORIZED',
    })
    await processStopped.promise
    expect(calls).toEqual(['start', 'stop'])
    expect(remoteLogoutCompleted).toBe(false)
    expect(tokens).toMatchObject({ userId: scope.accountId })

    finishRemoteLogout.resolve()
    await expect(pendingLogout).resolves.toEqual({ success: true })
    expect(tokens).toBeNull()
  })

  it('session ending stops registered assistant executions and revokes the fence', async () => {
    const root = await mkdtemp(join(tmpdir(), 'polo-admin-ending-executions-'))
    temporaryRoots.push(root)
    runtimeRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir: root,
      managerFactory: () => {
        throw new Error('assistant-execution test must not create a runtime manager')
      },
    })
    tokens = createSignedInTokens()

    const { handlers, context } = registerProductionHandlers(root)
    const logout = handlers.get(RPC_CHANNELS.admin.LOGOUT)!

    // A prior-account assistant execution is running when the session ends.
    let assistantActive = true
    let stopCalls = 0
    registerProductSpaceExecution({
      scope: {
        contractVersion: 1,
        executionId: 'exec-assistant-a',
        accountId: scope.accountId,
        productSpaceId: scope.organizationId,
        workspaceId: 'ws-window',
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

    await expect(logout(context)).resolves.toEqual({ success: true })

    // The assistant execution received a real stop and is gone from the
    // registry, and the account+ProductSpace fence is revoked — a replaced
    // account can never inherit it.
    expect(stopCalls).toBe(1)
    expect(assistantActive).toBe(false)
    expect(listRegisteredProductSpaceExecutions()).toEqual([])
    expect(getRuntimeActiveProductSpace()).toBeNull()
  })

  it('downgrades online Catalog access when token refresh is offline', async () => {
    const {
      handlers,
      context,
      managerFactoryCalls,
    } = await createAuthorizationHarness()
    const sync = handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!
    const validate = handlers.get(RPC_CHANNELS.admin.VALIDATE)!
    const install = handlers.get(RPC_CHANNELS.localApps.INSTALL)!

    await expect(sync(context, scope.organizationId, { force: true }))
      .resolves.toMatchObject({ success: true, accessMode: 'online' })
    expect(accessMode).toBe('online')

    tokensExpired = true
    refreshAdmin = async () => {
      throw new TestAdminError('network unavailable', 'NETWORK_ERROR')
    }
    await expect(validate(context)).resolves.toMatchObject({
      loggedIn: true,
      offline: true,
    })
    expect(accessMode).toBe('offline')
    await expect(install(context, installRequest())).rejects.toMatchObject({
      code: 'NOT_AUTHORIZED',
    })
    expect(managerFactoryCalls()).toBe(0)
  })

  it('keeps a persisted denied Catalog closed when cold token refresh is offline', async () => {
    const {
      handlers,
      context,
      managerFactoryCalls,
    } = await createAuthorizationHarness()
    catalog = {
      ...catalog,
      authorizationStatus: 'denied',
      apps: catalog.apps.map(app => ({
        ...app,
        availability: 'available',
      })),
    }
    accessMode = 'denied'
    tokensExpired = true
    refreshAdmin = async () => {
      throw new TestAdminError('network unavailable', 'NETWORK_ERROR')
    }

    const result = await handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!(
      context,
      scope.organizationId,
      { force: true },
    )
    expect(result).toMatchObject({
      success: false,
      errorCode: 'NETWORK_ERROR',
      accessMode: 'denied',
      catalog: {
        authorizationStatus: 'denied',
        apps: [{
          id: scope.catalogAppId,
          availability: 'unavailable',
        }],
      },
    })
    expect(result.catalog).not.toHaveProperty('trustedReleases')
    expect(result.catalog.apps[0]).not.toHaveProperty('currentRelease')
    expect(result.catalog.apps[0]).not.toHaveProperty('permissions')
    expect(accessMode).toBe('denied')
    expect(tokens).toMatchObject({ userId: scope.accountId })
    await expect(handlers.get(RPC_CHANNELS.localApps.INSTALL)!(
      context,
      installRequest(),
    )).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    await expect(handlers.get(RPC_CHANNELS.localApps.START)!(context, scope))
      .rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    expect(managerFactoryCalls()).toBe(0)
  })

  it('downgrades online Catalog access when validation is offline', async () => {
    const {
      handlers,
      context,
      managerFactoryCalls,
    } = await createAuthorizationHarness()
    const sync = handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!
    const validate = handlers.get(RPC_CHANNELS.admin.VALIDATE)!
    const install = handlers.get(RPC_CHANNELS.localApps.INSTALL)!

    await expect(sync(context, scope.organizationId, { force: true }))
      .resolves.toMatchObject({ success: true, accessMode: 'online' })
    validateAdmin = async () => {
      throw new TestAdminError('network unavailable', 'NETWORK_ERROR')
    }
    await expect(validate(context)).resolves.toMatchObject({
      loggedIn: true,
      offline: true,
    })

    expect(accessMode).toBe('offline')
    await expect(install(context, installRequest())).rejects.toMatchObject({
      code: 'NOT_AUTHORIZED',
    })
    expect(managerFactoryCalls()).toBe(0)
  })

  it('preserves account session and local data management after Catalog organization 403', async () => {
    const managerCalls: string[] = []
    class DeniedCatalogDataManager extends LocalAppRuntimeManager {
      override async getRuntimeStatus(appId: string): Promise<LocalAppRuntimeStatus> {
        managerCalls.push('status')
        return {
          appId,
          status: 'installed',
          currentVersion: '1.0.0',
        }
      }

      override async getLogs(): Promise<string> {
        managerCalls.push('logs')
        return 'retained organization logs'
      }

      override async getInstalledApps(): Promise<LocalAppInstalledApp[]> {
        managerCalls.push('installedApps')
        return [{
          appId: createCatalogRuntimeAppId(scope),
          name: 'Private runtime name',
          currentVersion: '1.0.0',
          previousVersion: '0.9.0',
          versions: ['0.9.0', '1.0.0'],
          runtime: 'python',
          status: 'installed',
          installedAt: 123,
          availableRelease: {
            version: '2.0.0',
            downloadUrl: 'https://private.example.com/app.zip',
            checksum: 'b'.repeat(64),
            sizeBytes: 42,
            platform: 'darwin',
            arch: 'arm64',
          },
        }]
      }

      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        managerCalls.push('stop')
        return {
          appId,
          status: 'stopped',
          currentVersion: '1.0.0',
        }
      }

      override async uninstall(): Promise<void> {
        managerCalls.push('uninstall')
      }

      override async start(appId: string): Promise<LocalAppStartResult> {
        managerCalls.push('start')
        return {
          appId,
          version: '1.0.0',
          url: 'http://127.0.0.1:4680',
          port: 4680,
        }
      }
    }

    const root = await mkdtemp(join(tmpdir(), 'polo-catalog-org-denied-'))
    temporaryRoots.push(root)
    runtimeRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir: root,
      managerFactory: options => new DeniedCatalogDataManager(options),
    })
    tokens = createSignedInTokens()
    accessMode = 'online'
    const { handlers, context } = registerProductionHandlers(root)
    const sync = handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!

    await expect(runtimeRegistry.getLogs(scope))
      .resolves.toBe('retained organization logs')
    getAppCatalogAdmin = async () => {
      throw new TestAdminError('membership removed', 'FORBIDDEN', {
        status: 403,
      })
    }
    await expect(sync(context, scope.organizationId, { force: true }))
      .resolves.toMatchObject({
        success: false,
        errorCode: 'FORBIDDEN',
        status: 403,
      })

    expect(tokens).toMatchObject({ userId: scope.accountId })
    expect(deniedAccounts.has(scope.accountId)).toBe(false)
    expect(accessMode as 'online' | 'offline' | 'denied' | null).toBe('denied')
    expect(catalog).toMatchObject({
      authorizationStatus: 'denied',
      apps: [{
        id: scope.catalogAppId,
        availability: 'unavailable',
      }],
    })

    await expect(handlers.get(RPC_CHANNELS.localApps.INSTALL)!(
      context,
      installRequest(),
    )).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    for (const channel of [
      RPC_CHANNELS.localApps.START,
      RPC_CHANNELS.localApps.RESTART,
    ]) {
      await expect(handlers.get(channel)!(context, scope))
        .rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    }
    await expect(handlers.get(RPC_CHANNELS.localApps.SET_AVAILABLE_RELEASE)!(
      context,
      scope,
      null,
    )).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    expect(managerCalls).not.toContain('start')

    await expect(handlers.get(RPC_CHANNELS.localApps.GET_RUNTIME_STATUS)!(
      context,
      scope,
    )).resolves.toMatchObject({
      status: 'installed',
      currentVersion: '1.0.0',
    })
    await expect(handlers.get(RPC_CHANNELS.localApps.GET_INSTALLED_APPS)!(
      context,
      scope,
    )).resolves.toEqual([{
      appId: scope.catalogAppId,
      scope,
      currentVersion: '1.0.0',
      status: 'installed',
    }])
    await expect(handlers.get(RPC_CHANNELS.localApps.GET_LOGS)!(
      context,
      scope,
    )).resolves.toBe('retained organization logs')
    await expect(handlers.get(RPC_CHANNELS.localApps.STOP)!(
      context,
      scope,
    )).resolves.toMatchObject({ status: 'stopped' })
    await expect(handlers.get(RPC_CHANNELS.localApps.UNINSTALL)!(
      context,
      scope,
      { preserveData: true },
    )).resolves.toBeUndefined()
    expect(managerCalls).toContain('status')
    expect(managerCalls).toContain('installedApps')
    expect(managerCalls).toContain('logs')
    expect(managerCalls).toContain('stop')
    expect(managerCalls).toContain('uninstall')
  })

  it('retains local data management when organization listing removes the current organization', async () => {
    const managerCalls: string[] = []
    class RemovedOrganizationDataManager extends LocalAppRuntimeManager {
      override async getRuntimeStatus(appId: string): Promise<LocalAppRuntimeStatus> {
        managerCalls.push('status')
        return {
          appId,
          status: 'running',
          currentVersion: '1.0.0',
          runningVersion: '1.0.0',
        }
      }

      override async getLogs(): Promise<string> {
        managerCalls.push('logs')
        return 'removed organization logs'
      }

      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        managerCalls.push('stop')
        return {
          appId,
          status: 'stopped',
          currentVersion: '1.0.0',
        }
      }

      override async uninstall(): Promise<void> {
        managerCalls.push('uninstall')
      }

      override async start(appId: string): Promise<LocalAppStartResult> {
        managerCalls.push('start')
        return {
          appId,
          version: '1.0.0',
          url: 'http://127.0.0.1:4681',
          port: 4681,
        }
      }
    }

    const root = await mkdtemp(join(tmpdir(), 'polo-organization-list-removed-'))
    temporaryRoots.push(root)
    runtimeRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir: root,
      managerFactory: options => new RemovedOrganizationDataManager(options),
    })
    tokens = createSignedInTokens()
    accessMode = 'online'
    listOrganizationsAdmin = async () => ({ organizations: [] })
    const { handlers, context } = registerProductionHandlers(root)

    // Materialize the retained installation before the authorization truth
    // changes, matching a previously installed local app.
    await expect(runtimeRegistry.getLogs(scope))
      .resolves.toBe('removed organization logs')
    await expect(handlers.get(RPC_CHANNELS.admin.LIST_ORGANIZATIONS)!(context))
      .resolves.toMatchObject({
        success: true,
        organizations: [],
      })

    expect(tokens).toMatchObject({ userId: scope.accountId })
    expect(deniedAccounts.has(scope.accountId)).toBe(false)
    expect(accessMode as 'online' | 'offline' | 'denied' | null).toBe('denied')
    expect(catalog).toMatchObject({
      authorizationStatus: 'denied',
      apps: [{
        id: scope.catalogAppId,
        availability: 'unavailable',
      }],
    })

    await expect(handlers.get(RPC_CHANNELS.localApps.INSTALL)!(
      context,
      installRequest(),
    )).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    for (const channel of [
      RPC_CHANNELS.localApps.START,
      RPC_CHANNELS.localApps.RESTART,
    ]) {
      await expect(handlers.get(channel)!(context, scope))
        .rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    }
    await expect(handlers.get(RPC_CHANNELS.localApps.SET_AVAILABLE_RELEASE)!(
      context,
      scope,
      null,
    )).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    expect(managerCalls).not.toContain('start')

    await expect(handlers.get(RPC_CHANNELS.localApps.GET_RUNTIME_STATUSES)!(
      context,
      { scopes: [scope] },
    )).resolves.toEqual([
      expect.objectContaining({
        appId: scope.catalogAppId,
        status: 'running',
      }),
    ])
    await expect(handlers.get(RPC_CHANNELS.localApps.GET_LOGS)!(
      context,
      scope,
    )).resolves.toBe('removed organization logs')
    await expect(handlers.get(RPC_CHANNELS.localApps.STOP)!(
      context,
      scope,
    )).resolves.toMatchObject({ status: 'stopped' })
    await expect(handlers.get(RPC_CHANNELS.localApps.UNINSTALL)!(
      context,
      scope,
      { preserveData: true },
    )).resolves.toBeUndefined()
    expect(managerCalls).toContain('status')
    expect(managerCalls).toContain('logs')
    expect(managerCalls).toContain('stop')
    expect(managerCalls).toContain('uninstall')
  })

  it('denies lifecycle access when NOT_FOUND cache persistence fails', async () => {
    const {
      handlers,
      context,
      managerFactoryCalls,
    } = await createAuthorizationHarness()
    const sync = handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!
    const install = handlers.get(RPC_CHANNELS.localApps.INSTALL)!

    await expect(sync(context, scope.organizationId, { force: true }))
      .resolves.toMatchObject({ success: true, accessMode: 'online' })
    denyCatalogCacheError = new Error('disk full')
    getAppCatalogAdmin = async () => {
      throw new TestAdminError('organization unavailable', 'NOT_FOUND', {
        status: 404,
      })
    }
    await expect(sync(context, scope.organizationId, { force: true }))
      .resolves.toMatchObject({ success: false, errorCode: 'NOT_FOUND' })

    expect(catalog.authorizationStatus).toBe('authorized')
    expect(accessMode).toBe('denied')
    await expect(install(context, installRequest())).rejects.toMatchObject({
      code: 'NOT_AUTHORIZED',
    })
    expect(managerFactoryCalls()).toBe(0)
  })

  it('keeps a failed persisted denial closed when the next Catalog response is 304', async () => {
    catalog = {
      ...createCatalog(),
      apps: [
        ...createCatalog().apps,
        {
          id: 'remote-app',
          organizationId: scope.organizationId,
          name: 'Private Remote App',
          description: '',
          deliveryMode: 'remote_url' as const,
          remoteUrl: 'https://private.example.com/app',
          availability: 'available' as const,
          sortOrder: 1,
        },
      ],
    }
    const { handlers, context } = await createAuthorizationHarness()
    const sync = handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!

    await expect(sync(context, scope.organizationId, { force: true }))
      .resolves.toMatchObject({ success: true, accessMode: 'online' })
    denyCatalogCacheError = new Error('disk full')
    getAppCatalogAdmin = async () => {
      throw new TestAdminError('organization unavailable', 'NOT_FOUND', {
        status: 404,
      })
    }
    await expect(sync(context, scope.organizationId, { force: true }))
      .resolves.toMatchObject({ success: false, errorCode: 'NOT_FOUND' })
    expect(catalog.authorizationStatus).toBe('authorized')
    expect(accessMode).toBe('denied')

    const requestedVersions: Array<string | undefined> = []
    getAppCatalogAdmin = async (
      _accessToken,
      _organizationId,
      appConfigVersion,
    ) => {
      requestedVersions.push(appConfigVersion)
      return { notModified: true }
    }
    const retry = await sync(context, scope.organizationId, {})

    expect(requestedVersions).toEqual([undefined])
    expect(retry).toMatchObject({
      success: false,
      errorCode: 'SERVER_ERROR',
      accessMode: 'denied',
      catalog: {
        authorizationStatus: 'denied',
        apps: [
          { id: scope.catalogAppId, availability: 'unavailable' },
          { id: 'remote-app', availability: 'unavailable' },
        ],
      },
    })
    expect(retry.catalog.apps[0]).not.toHaveProperty('currentRelease')
    expect(retry.catalog.apps[1]).not.toHaveProperty('remoteUrl')
    expect(retry.catalog).not.toHaveProperty('trustedReleases')
    expect(accessMode).toBe('denied')
    expect(catalog.authorizationStatus).toBe('authorized')
    expect(catalog.apps[0]).toHaveProperty('currentRelease')
    expect(catalog.apps[1]).toHaveProperty('remoteUrl')
  })

  it('keeps every delivery capability closed after denied persistence and transport failures', async () => {
    for (const errorCode of ['NETWORK_ERROR', 'TIMEOUT']) {
      catalog = {
        ...createCatalog(),
        apps: [
          ...createCatalog().apps,
          {
            id: 'remote-app',
            organizationId: scope.organizationId,
            name: 'Private Remote App',
            description: '',
            deliveryMode: 'remote_url' as const,
            remoteUrl: 'https://private.example.com/app',
            availability: 'available' as const,
            sortOrder: 1,
          },
        ],
      }
      getAppCatalogAdmin = defaultGetAppCatalogAdmin
      denyCatalogCacheError = null
      const {
        handlers,
        context,
        managerFactoryCalls,
      } = await createAuthorizationHarness()
      const sync = handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!
      const remoteScope = {
        ...scope,
        catalogAppId: 'remote-app',
      }

      await expect(sync(context, scope.organizationId, { force: true }))
        .resolves.toMatchObject({ success: true, accessMode: 'online' })
      denyCatalogCacheError = new Error('disk full')
      getAppCatalogAdmin = async () => {
        throw new TestAdminError('membership removed', 'FORBIDDEN', {
          status: 403,
        })
      }
      await expect(sync(context, scope.organizationId, { force: true }))
        .resolves.toMatchObject({
          success: false,
          errorCode: 'FORBIDDEN',
          accessMode: 'denied',
        })
      expect(catalog.authorizationStatus).toBe('authorized')
      expect(accessMode).toBe('denied')

      getAppCatalogAdmin = async () => {
        throw new TestAdminError('transport unavailable', errorCode)
      }
      const fallback = await sync(
        context,
        scope.organizationId,
        { force: true },
      )

      expect(fallback).toMatchObject({
        success: false,
        errorCode,
        accessMode: 'denied',
        catalog: {
          authorizationStatus: 'denied',
          apps: [
            { id: scope.catalogAppId, availability: 'unavailable' },
            { id: 'remote-app', availability: 'unavailable' },
          ],
        },
      })
      expect(fallback.catalog).not.toHaveProperty('trustedReleases')
      expect(fallback.catalog.apps[0]).not.toHaveProperty('currentRelease')
      expect(fallback.catalog.apps[1]).not.toHaveProperty('remoteUrl')
      await expect(handlers.get(RPC_CHANNELS.localApps.RESOLVE_REMOTE_URL)!(
        context,
        remoteScope,
      )).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
      await expect(handlers.get(RPC_CHANNELS.localApps.INSTALL)!(
        context,
        installRequest(),
      )).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
      for (const channel of [
        RPC_CHANNELS.localApps.START,
        RPC_CHANNELS.localApps.RESTART,
      ]) {
        await expect(handlers.get(channel)!(context, scope))
          .rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
      }
      expect(managerFactoryCalls()).toBe(0)
    }
  })

  it('denies lifecycle access when membership-removal cache persistence fails', async () => {
    const {
      handlers,
      context,
      managerFactoryCalls,
    } = await createAuthorizationHarness()
    const sync = handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!
    const listOrganizations = handlers.get(
      RPC_CHANNELS.admin.LIST_ORGANIZATIONS,
    )!
    const install = handlers.get(RPC_CHANNELS.localApps.INSTALL)!

    await expect(sync(context, scope.organizationId, { force: true }))
      .resolves.toMatchObject({ success: true, accessMode: 'online' })
    denyCatalogCacheError = new Error('disk full')
    listOrganizationsAdmin = async () => ({ organizations: [] })
    await expect(listOrganizations(context)).resolves.toMatchObject({
      success: true,
      organizations: [],
    })

    expect(catalog.authorizationStatus).toBe('authorized')
    expect(accessMode).toBe('denied')
    await expect(install(context, installRequest())).rejects.toMatchObject({
      code: 'NOT_AUTHORIZED',
    })
    expect(managerFactoryCalls()).toBe(0)
  })

  it('fences an entered start when organization listing removes membership', async () => {
    const startEntered = createDeferred<void>()
    const finishStart = createDeferred<LocalAppStartResult>()
    const processStopped = createDeferred<void>()
    const calls: string[] = []
    class DeferredStartManager extends LocalAppRuntimeManager {
      override start(appId: string): Promise<LocalAppStartResult> {
        calls.push('start')
        startEntered.resolve()
        return finishStart.promise
      }

      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        calls.push('stop')
        processStopped.resolve()
        return { appId, status: 'stopped' }
      }
    }
    const root = await mkdtemp(join(tmpdir(), 'polo-org-removal-start-'))
    temporaryRoots.push(root)
    runtimeRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir: root,
      managerFactory: options => new DeferredStartManager(options),
    })
    tokens = createSignedInTokens()
    accessMode = 'online'
    listOrganizationsAdmin = async () => ({ organizations: [] })
    const { handlers, context } = registerProductionHandlers(root)
    const start = handlers.get(RPC_CHANNELS.localApps.START)!
    const listOrganizations = handlers.get(
      RPC_CHANNELS.admin.LIST_ORGANIZATIONS,
    )!

    const pendingStart = start(context, scope)
    await startEntered.promise
    await expect(listOrganizations(context)).resolves.toMatchObject({
      success: true,
      organizations: [],
    })
    expect(accessMode as 'online' | 'offline' | 'denied' | null).toBe('denied')

    finishStart.resolve({
      appId: createCatalogRuntimeAppId(scope),
      version: '1.0.0',
      url: 'http://127.0.0.1:4671',
      port: 4671,
    })
    await expect(pendingStart).rejects.toMatchObject({
      code: 'NOT_AUTHORIZED',
    })
    await processStopped.promise
    expect(calls).toEqual(['start', 'stop'])
  })

  it('fences an entered start when a successful Catalog refresh withdraws that app', async () => {
    const startEntered = createDeferred<void>()
    const withdrawalFenced = createDeferred<void>()
    const finishStart = createDeferred<LocalAppStartResult>()
    const processStopped = createDeferred<void>()
    const calls: string[] = []
    class DeferredStartManager extends LocalAppRuntimeManager {
      override start(appId: string): Promise<LocalAppStartResult> {
        calls.push('start')
        startEntered.resolve()
        return finishStart.promise
      }

      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        calls.push('stop')
        processStopped.resolve()
        return { appId, status: 'stopped' }
      }
    }
    const root = await mkdtemp(join(tmpdir(), 'polo-app-withdrawn-start-'))
    temporaryRoots.push(root)
    runtimeRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir: root,
      managerFactory: options => new DeferredStartManager(options),
    })
    tokens = createSignedInTokens()
    accessMode = 'online'
    // The START flow now re-checks a fresh Catalog before entering the
    // runtime: serve the retained app until the start has entered, then
    // withdraw it for the in-flight sync (POO-333 组B fixture update).
    let withdrawAfterEnter = false
    getAppCatalogAdmin = async () => withdrawAfterEnter
      ? {
          notModified: false,
          appConfigVersion: 'catalog-v2',
          apps: [],
        }
      : {
          notModified: false,
          appConfigVersion: 'catalog-v1',
          apps: [catalog.apps[0]!],
        }
    const { handlers, context } = registerProductionHandlers(root, {
      onAdminCatalogAppsWithdrawn: (
        accountId,
        organizationId,
        catalogAppIds,
      ) => {
        const cleanup = runtimeRegistry!.stopApps(
          catalogAppIds.map(catalogAppId => ({
            kind: 'catalog',
            accountId,
            organizationId,
            catalogAppId,
          })),
        )
        withdrawalFenced.resolve()
        return cleanup
      },
    })
    const start = handlers.get(RPC_CHANNELS.localApps.START)!
    const sync = handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!

    const pendingStart = start(context, scope)
    await startEntered.promise
    withdrawAfterEnter = true
    const pendingSync = sync(
      context,
      scope.organizationId,
      { force: true },
    )
    await withdrawalFenced.promise

    finishStart.resolve({
      appId: createCatalogRuntimeAppId(scope),
      version: '1.0.0',
      url: 'http://127.0.0.1:4672',
      port: 4672,
    })
    await expect(pendingStart).rejects.toMatchObject({
      code: 'NOT_AUTHORIZED',
    })
    await expect(pendingSync).resolves.toMatchObject({
      success: true,
      catalog: {
        appConfigVersion: 'catalog-v2',
        apps: [],
        withdrawnApps: [{ id: scope.catalogAppId }],
      },
    })
    await processStopped.promise
    expect(calls).toEqual(['start', 'stop'])
  })

  it('rejects a deferred retained log tail after Catalog re-authorizes the App', async () => {
    const retainedLogsEntered = createDeferred<void>()
    const finishRetainedLogs = createDeferred<string>()
    const availableApp = { ...catalog.apps[0]! }
    class DeferredRetainedLogsManager extends LocalAppRuntimeManager {
      override async getRuntimeStatus(appId: string): Promise<LocalAppRuntimeStatus> {
        return {
          appId,
          status: 'running',
          currentVersion: '1.0.0',
          runningVersion: '1.0.0',
        }
      }

      override async getLogs(): Promise<string> {
        return 'materialized logs'
      }

      override getRetainedManagementLogs(): Promise<string> {
        retainedLogsEntered.resolve()
        return finishRetainedLogs.promise
      }

      override async getInstalledApps(): Promise<LocalAppInstalledApp[]> {
        return [{
          appId: createCatalogRuntimeAppId(scope),
          name: 'Private runtime name',
          currentVersion: '1.0.0',
          previousVersion: '0.9.0',
          versions: ['0.9.0', '1.0.0'],
          runtime: 'js',
          status: 'running',
          installedAt: 123,
          availableRelease: {
            version: '2.0.0',
            downloadUrl: 'https://private.example.com/app.zip',
            checksum: 'c'.repeat(64),
            sizeBytes: 99,
          },
        }]
      }

      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        return {
          appId,
          status: 'stopped',
          currentVersion: '1.0.0',
        }
      }
    }

    const root = await mkdtemp(join(tmpdir(), 'polo-retained-log-reauthorize-'))
    temporaryRoots.push(root)
    runtimeRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir: root,
      managerFactory: options => new DeferredRetainedLogsManager(options),
    })
    tokens = createSignedInTokens()
    accessMode = 'online'
    const { handlers, context } = registerProductionHandlers(root)
    const sync = handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!
    const getLogs = handlers.get(RPC_CHANNELS.localApps.GET_LOGS)!

    await expect(runtimeRegistry.getLogs(scope)).resolves.toBe('materialized logs')
    getAppCatalogAdmin = async () => ({
      notModified: false,
      appConfigVersion: 'catalog-v2',
      apps: [],
    })
    await expect(sync(context, scope.organizationId, { force: true }))
      .resolves.toMatchObject({
        success: true,
        catalog: {
          appConfigVersion: 'catalog-v2',
          withdrawnApps: [{ id: scope.catalogAppId }],
        },
      })
    await expect(handlers.get(RPC_CHANNELS.localApps.GET_INSTALLED_APPS)!(
      context,
      scope,
    )).resolves.toEqual([{
      appId: scope.catalogAppId,
      scope,
      currentVersion: '1.0.0',
      status: 'running',
    }])

    const pendingLogs = getLogs(context, scope, { tail: 20 })
    await retainedLogsEntered.promise

    getAppCatalogAdmin = async () => ({
      notModified: false,
      appConfigVersion: 'catalog-v3',
      apps: [availableApp],
    })
    await expect(sync(context, scope.organizationId, { force: true }))
      .resolves.toMatchObject({
        success: true,
        catalog: {
          appConfigVersion: 'catalog-v3',
          apps: [{ id: scope.catalogAppId, availability: 'available' }],
        },
      })
    expect(() => runtimeRegistry!.assertAppAuthorized(scope)).not.toThrow()

    finishRetainedLogs.resolve('stale healthy runtime logs')
    await expect(pendingLogs).rejects.toMatchObject({
      code: 'NOT_AUTHORIZED',
    })
  })

  it('keeps a withdrawn App denied when the replacement Catalog cache write fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'polo-app-withdrawn-save-failure-'))
    temporaryRoots.push(root)
    let managerFactoryCalls = 0
    const managerCalls: string[] = []
    class RetainedDataManager extends LocalAppRuntimeManager {
      override async getRuntimeStatus(appId: string): Promise<LocalAppRuntimeStatus> {
        return {
          appId,
          status: 'installed',
          currentVersion: '1.0.0',
        }
      }

      override async getLogs(): Promise<string> {
        managerCalls.push('logs')
        return 'retained logs'
      }

      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        managerCalls.push('stop')
        return { appId, status: 'stopped', currentVersion: '1.0.0' }
      }

      override async uninstall(): Promise<void> {
        managerCalls.push('uninstall')
      }

      override async start(appId: string): Promise<LocalAppStartResult> {
        managerCalls.push('start')
        return {
          appId,
          version: '1.0.0',
          url: 'http://127.0.0.1:4674',
          port: 4674,
        }
      }
    }
    runtimeRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir: root,
      managerFactory: options => {
        managerFactoryCalls += 1
        return new RetainedDataManager(options)
      },
    })
    tokens = createSignedInTokens()
    accessMode = 'online'
    saveCatalogError = new Error('disk full')
    getAppCatalogAdmin = async () => ({
      notModified: false,
      appConfigVersion: 'catalog-v2',
      apps: [],
    })
    const { handlers, context } = registerProductionHandlers(root)
    const sync = handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!

    await expect(sync(context, scope.organizationId, { force: true }))
      .resolves.toEqual({
        success: false,
        errorCode: 'UNKNOWN_ERROR',
        message: 'Admin request failed',
      })
    expect(catalog.appConfigVersion).toBe('catalog-v1')
    expect(catalog.apps).toHaveLength(1)

    for (const channel of [
      RPC_CHANNELS.localApps.START,
      RPC_CHANNELS.localApps.RESTART,
    ]) {
      await expect(handlers.get(channel)!(context, scope))
        .rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    }
    await expect(handlers.get(RPC_CHANNELS.localApps.INSTALL)!(
      context,
      installRequest(),
    )).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    expect(managerFactoryCalls).toBe(0)

    await expect(handlers.get(RPC_CHANNELS.localApps.GET_RUNTIME_STATUS)!(
      context,
      scope,
    )).resolves.toMatchObject({ status: 'not_installed' })
    await expect(handlers.get(RPC_CHANNELS.localApps.GET_LOGS)!(
      context,
      scope,
    )).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    await expect(handlers.get(RPC_CHANNELS.localApps.STOP)!(
      context,
      scope,
    )).resolves.toMatchObject({ status: 'stopped' })
    await expect(handlers.get(RPC_CHANNELS.localApps.UNINSTALL)!(
      context,
      scope,
      { preserveData: true },
    )).resolves.toBeUndefined()
    await expect(runtimeRegistry.getRetainedCatalogAppIds(
      scope.accountId,
      scope.organizationId,
    )).resolves.toEqual(new Set([scope.catalogAppId]))
    expect(managerFactoryCalls).toBe(1)
    expect(managerCalls).toEqual(['stop', 'uninstall'])

    // POO-333 组B: keep availability on the fresh-catalog row. Real wire
    // payloads carry no such field (CatalogAppSchema safeParse strips it);
    // serving it here is a test fixture workaround for the POO-335 product
    // gap — the START flow's fresh re-check still expects 'available' — not a
    // product contract.
    const networkApp = catalog.apps[0]!
    saveCatalogError = null
    getAppCatalogAdmin = async () => ({
      notModified: false,
      appConfigVersion: 'catalog-v3',
      apps: [networkApp],
    })
    await expect(sync(context, scope.organizationId, { force: true }))
      .resolves.toMatchObject({
        success: true,
        catalog: {
          appConfigVersion: 'catalog-v3',
          apps: [{ id: scope.catalogAppId }],
        },
      })
    await expect(handlers.get(RPC_CHANNELS.localApps.START)!(context, scope))
      .resolves.toMatchObject({ url: 'http://127.0.0.1:4674' })
    expect(managerCalls).toEqual(['stop', 'uninstall', 'start'])
  })

  it('keeps a withdrawn remote URL denied when its replacement cache write fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'polo-remote-withdrawn-save-failure-'))
    temporaryRoots.push(root)
    const remoteScope: CatalogLocalAppScope = {
      ...scope,
      catalogAppId: 'remote-app',
    }
    catalog = {
      ...createCatalog(),
      apps: [{
        id: remoteScope.catalogAppId,
        organizationId: remoteScope.organizationId,
        name: 'Remote App',
        description: '',
        deliveryMode: 'remote_url',
        remoteUrl: 'https://stale.example.com/app',
        availability: 'available',
        sortOrder: 0,
      }],
    }
    runtimeRegistry = new ScopedLocalAppRuntimeRegistry({ rootDir: root })
    tokens = createSignedInTokens()
    accessMode = 'online'
    saveCatalogError = new Error('disk full')
    getAppCatalogAdmin = async () => ({
      notModified: false,
      appConfigVersion: 'catalog-v2',
      apps: [],
    })
    const { handlers, context } = registerProductionHandlers(root)
    const sync = handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!
    const resolveRemoteUrl = handlers.get(
      RPC_CHANNELS.localApps.RESOLVE_REMOTE_URL,
    )!

    await expect(sync(context, scope.organizationId, { force: true }))
      .resolves.toEqual({
        success: false,
        errorCode: 'UNKNOWN_ERROR',
        message: 'Admin request failed',
      })
    expect(catalog.appConfigVersion).toBe('catalog-v1')
    expect(catalog.apps).toEqual([
      expect.objectContaining({
        id: remoteScope.catalogAppId,
        remoteUrl: 'https://stale.example.com/app',
        availability: 'available',
      }),
    ])
    await expect(resolveRemoteUrl(context, remoteScope))
      .rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
  })

  it('keeps an entered start valid when a successful refresh retains that app', async () => {
    const startEntered = createDeferred<void>()
    const finishStart = createDeferred<LocalAppStartResult>()
    const calls: string[] = []
    class DeferredStartManager extends LocalAppRuntimeManager {
      override start(): Promise<LocalAppStartResult> {
        calls.push('start')
        startEntered.resolve()
        return finishStart.promise
      }

      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        calls.push('stop')
        return { appId, status: 'stopped' }
      }
    }
    const root = await mkdtemp(join(tmpdir(), 'polo-app-retained-start-'))
    temporaryRoots.push(root)
    runtimeRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir: root,
      managerFactory: options => new DeferredStartManager(options),
    })
    tokens = createSignedInTokens()
    accessMode = 'online'
    // The START flow now re-checks a fresh Catalog before entering: serve the
    // retained app at the cached version until the start has entered, then
    // let the sync refresh to catalog-v2 with the app still retained
    // (POO-333 组B fixture update). The availability kept on the fresh row is
    // a fixture workaround for the POO-335 product gap — real wire payloads
    // have no such field (safeParse strips it) — not a product requirement.
    let refreshedAfterEnter = false
    getAppCatalogAdmin = async () => refreshedAfterEnter
      ? {
          notModified: false,
          appConfigVersion: 'catalog-v2',
          apps: [{ ...catalog.apps[0]! }],
        }
      : {
          notModified: false,
          appConfigVersion: 'catalog-v1',
          apps: [catalog.apps[0]!],
        }
    const { handlers, context } = registerProductionHandlers(root)
    const start = handlers.get(RPC_CHANNELS.localApps.START)!
    const sync = handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!

    const pendingStart = start(context, scope)
    await startEntered.promise
    refreshedAfterEnter = true
    await expect(sync(context, scope.organizationId, { force: true }))
      .resolves.toMatchObject({
        success: true,
        catalog: {
          appConfigVersion: 'catalog-v2',
          apps: [{ id: scope.catalogAppId }],
        },
      })

    finishStart.resolve({
      appId: createCatalogRuntimeAppId(scope),
      version: '1.0.0',
      url: 'http://127.0.0.1:4673',
      port: 4673,
    })
    await expect(pendingStart).resolves.toMatchObject({
      url: 'http://127.0.0.1:4673',
    })
    expect(calls).toEqual(['start'])
  })

  it('rejects a local-to-remote mode change without fencing an entered start', async () => {
    const startEntered = createDeferred<void>()
    const finishStart = createDeferred<LocalAppStartResult>()
    const calls: string[] = []
    class ModeConflictStartManager extends LocalAppRuntimeManager {
      override start(): Promise<LocalAppStartResult> {
        calls.push('start')
        startEntered.resolve()
        return finishStart.promise
      }

      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        calls.push('stop')
        return { appId, status: 'stopped', currentVersion: '1.0.0' }
      }

      override async uninstall(): Promise<void> {
        calls.push('uninstall')
      }
    }
    const root = await mkdtemp(join(tmpdir(), 'polo-app-mode-conflict-start-'))
    temporaryRoots.push(root)
    runtimeRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir: root,
      managerFactory: options => new ModeConflictStartManager(options),
    })
    tokens = createSignedInTokens()
    accessMode = 'online'
    const currentApp = catalog.apps[0]!
    // The START flow re-checks a fresh Catalog before entering: serve the
    // unchanged local-mode app at catalog v1 until the start has entered, then
    // flip to the mode-changed row. The in-flight sync must refuse the
    // local-to-remote replacement itself — the degraded cache result below is
    // produced by the product's delivery-mode conflict fence, not by an
    // injected transport failure (POO-333 审查修复 P1-1).
    let changedAfterEnter = false
    getAppCatalogAdmin = async () => changedAfterEnter
      ? {
          notModified: false,
          appConfigVersion: 'catalog-v2',
          apps: [{
            ...currentApp,
            deliveryMode: 'remote_url',
            remoteUrl: 'https://catalog.example/changed-mode',
            currentRelease: undefined,
          }],
        }
      : {
          notModified: false,
          appConfigVersion: 'catalog-v1',
          apps: [currentApp],
        }
    const { handlers, context } = registerProductionHandlers(root)
    const pendingStart = handlers.get(RPC_CHANNELS.localApps.START)!(context, scope)
    await startEntered.promise
    changedAfterEnter = true

    await expect(handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!(
      context,
      scope.organizationId,
      { force: true },
    )).resolves.toMatchObject({
      success: true,
      source: 'cache',
      refreshed: false,
      accessMode: 'offline',
      warningCode: 'SERVER_ERROR',
      catalog: {
        appConfigVersion: 'catalog-v1',
        apps: [{
          id: scope.catalogAppId,
          deliveryMode: 'local_bundle',
        }],
      },
    })

    finishStart.resolve({
      appId: createCatalogRuntimeAppId(scope),
      version: '1.0.0',
      url: 'http://127.0.0.1:4675',
      port: 4675,
    })
    await expect(pendingStart).resolves.toMatchObject({
      url: 'http://127.0.0.1:4675',
    })
    await expect(handlers.get(RPC_CHANNELS.localApps.STOP)!(context, scope))
      .resolves.toMatchObject({ status: 'stopped' })
    await expect(handlers.get(RPC_CHANNELS.localApps.UNINSTALL)!(
      context,
      scope,
      { preserveData: true },
    )).resolves.toBeUndefined()
    expect(calls).toEqual(['start', 'stop', 'uninstall'])
  })

  it('rejects a local-to-remote mode change without cancelling an entered install', async () => {
    const installEntered = createDeferred<void>()
    const finishInstall = createDeferred<LocalAppInstalledApp>()
    const calls: string[] = []
    class ModeConflictInstallManager extends LocalAppRuntimeManager {
      override install(): Promise<LocalAppInstalledApp> {
        calls.push('install')
        installEntered.resolve()
        return finishInstall.promise
      }
    }
    const root = await mkdtemp(join(tmpdir(), 'polo-app-mode-conflict-install-'))
    temporaryRoots.push(root)
    runtimeRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir: root,
      managerFactory: options => new ModeConflictInstallManager(options),
    })
    tokens = createSignedInTokens()
    accessMode = 'online'
    // The INSTALL flow re-checks a fresh Catalog before entering, and a mode
    // change to remote_url (no local release) is refused before any runtime is
    // entered — so the unchanged local-mode app stays at catalog v1 until the
    // install has entered, then the fixture flips to the mode-changed row. The
    // in-flight sync must refuse the local-to-remote replacement itself and
    // degrade to the offline cache so the local install completes undisturbed
    // (POO-333 审查修复 P1-1).
    let changedAfterEnter = false
    getAppCatalogAdmin = async () => changedAfterEnter
      ? {
          notModified: false,
          appConfigVersion: 'catalog-v2',
          apps: [{
            ...catalog.apps[0]!,
            deliveryMode: 'remote_url',
            remoteUrl: 'https://catalog.example/changed-mode',
            currentRelease: undefined,
          }],
        }
      : {
          notModified: false,
          appConfigVersion: 'catalog-v1',
          apps: [catalog.apps[0]!],
        }
    const { handlers, context } = registerProductionHandlers(root)
    const pendingInstall = handlers.get(RPC_CHANNELS.localApps.INSTALL)!(
      context,
      installRequest(),
    )
    await installEntered.promise
    changedAfterEnter = true

    await expect(handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!(
      context,
      scope.organizationId,
      { force: true },
    )).resolves.toMatchObject({
      success: true,
      source: 'cache',
      accessMode: 'offline',
      catalog: {
        appConfigVersion: 'catalog-v1',
        apps: [{
          id: scope.catalogAppId,
          deliveryMode: 'local_bundle',
        }],
      },
    })

    finishInstall.resolve({
      appId: createCatalogRuntimeAppId(scope),
      currentVersion: '1.0.0',
      versions: ['1.0.0'],
      runtime: 'static',
      status: 'installed',
      installedAt: 1,
    })
    await expect(pendingInstall).resolves.toMatchObject({
      appId: scope.catalogAppId,
      currentVersion: '1.0.0',
      scope,
    })
    expect(calls).toEqual(['install'])
  })

  it('cancels an entered install when a successful Catalog refresh withdraws that app', async () => {
    const installEntered = createDeferred<void>()
    const finishInstall = createDeferred<LocalAppInstalledApp>()
    const processStopped = createDeferred<void>()
    const calls: string[] = []
    class DeferredInstallManager extends LocalAppRuntimeManager {
      override install(): Promise<LocalAppInstalledApp> {
        calls.push('install')
        installEntered.resolve()
        return finishInstall.promise
      }

      override cancelInstall(): boolean {
        calls.push('cancel-install')
        finishInstall.reject(new LocalAppRuntimeError(
          'INSTALL_CANCELLED',
          'Catalog app was withdrawn',
        ))
        return true
      }

      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        calls.push('stop')
        processStopped.resolve()
        return { appId, status: 'stopped' }
      }
    }
    const root = await mkdtemp(join(tmpdir(), 'polo-app-withdrawn-install-'))
    temporaryRoots.push(root)
    runtimeRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir: root,
      managerFactory: options => new DeferredInstallManager(options),
    })
    tokens = createSignedInTokens()
    accessMode = 'online'
    // The INSTALL flow now re-checks a fresh Catalog before entering: serve
    // the retained app until the install has entered, then withdraw it for
    // the in-flight sync (POO-333 组B fixture update).
    let withdrawAfterEnter = false
    getAppCatalogAdmin = async () => withdrawAfterEnter
      ? {
          notModified: false,
          appConfigVersion: 'catalog-v2',
          apps: [],
        }
      : {
          notModified: false,
          appConfigVersion: 'catalog-v1',
          apps: [catalog.apps[0]!],
        }
    const { handlers, context } = registerProductionHandlers(root)
    const install = handlers.get(RPC_CHANNELS.localApps.INSTALL)!
    const sync = handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!

    const pendingInstall = install(context, installRequest())
    const installOutcome = pendingInstall.then(
      () => ({ success: true as const }),
      (error: unknown) => ({ success: false as const, error }),
    )
    await installEntered.promise
    withdrawAfterEnter = true
    await expect(sync(context, scope.organizationId, { force: true }))
      .resolves.toMatchObject({
        success: true,
        catalog: { apps: [] },
      })

    await expect(installOutcome).resolves.toMatchObject({
      success: false,
      error: { code: 'NOT_AUTHORIZED' },
    })
    await processStopped.promise
    expect(calls).toEqual([
      'install',
      'cancel-install',
      'cancel-install',
      'stop',
    ])
  })

  it('rechecks retained state after fencing an install completed after the first scan', async () => {
    const initialScanReached = createDeferred<void>()
    const releaseInitialScan = createDeferred<void>()
    const installEntered = createDeferred<void>()
    const finishInstall = createDeferred<LocalAppInstalledApp>()
    let runtimeStatus: LocalAppRuntimeStatus = {
      appId: createCatalogRuntimeAppId(scope),
      status: 'installing',
    }
    const calls: string[] = []
    class RetainedBoundaryManager extends LocalAppRuntimeManager {
      override install(): Promise<LocalAppInstalledApp> {
        calls.push('install')
        installEntered.resolve()
        return finishInstall.promise.then(installed => {
          runtimeStatus = {
            appId: installed.appId,
            status: 'installed',
            currentVersion: installed.currentVersion,
          }
          return installed
        })
      }

      override async getRuntimeStatus(): Promise<LocalAppRuntimeStatus> {
        return runtimeStatus
      }

      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        calls.push('stop')
        runtimeStatus = {
          appId,
          status: 'stopped',
          currentVersion: '1.0.0',
        }
        return runtimeStatus
      }

      override async uninstall(): Promise<void> {
        calls.push('uninstall')
        runtimeStatus = {
          appId: createCatalogRuntimeAppId(scope),
          status: 'not_installed',
        }
      }
    }
    const root = await mkdtemp(join(tmpdir(), 'polo-app-retained-boundary-'))
    temporaryRoots.push(root)
    runtimeRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir: root,
      managerFactory: options => new RetainedBoundaryManager(options),
    })
    tokens = createSignedInTokens()
    accessMode = 'online'
    catalog = {
      ...createCatalog(),
      withdrawnApps: Array.from({ length: 10_000 }, (_, index) => ({
        id: `old-tombstone-${index}`,
        organizationId: scope.organizationId,
        name: `Old tombstone ${index}`,
        description: '',
        deliveryMode: 'local_bundle' as const,
        availability: 'withdrawn' as const,
        sortOrder: index + 1,
      })),
    }
    // The INSTALL flow now re-checks a fresh Catalog before entering: serve
    // the retained app until the install has entered, then withdraw it for
    // the in-flight sync (POO-333 组B fixture update).
    let withdrawAfterEnter = false
    getAppCatalogAdmin = async () => withdrawAfterEnter
      ? {
          notModified: false,
          appConfigVersion: 'catalog-v2',
          apps: [],
        }
      : {
          notModified: false,
          appConfigVersion: 'catalog-v1',
          apps: [catalog.apps[0]!],
        }
    let retainedScans = 0
    const { handlers, context } = registerProductionHandlers(root, {
      getRetainedCatalogAppIds: async (accountId, organizationId) => {
        retainedScans += 1
        if (retainedScans === 1) {
          initialScanReached.resolve()
          await releaseInitialScan.promise
          return new Set()
        }
        return runtimeRegistry!.getRetainedCatalogAppIds(
          accountId,
          organizationId,
        )
      },
    })
    const pendingInstall = handlers.get(RPC_CHANNELS.localApps.INSTALL)!(
      context,
      installRequest(),
    )
    await installEntered.promise
    withdrawAfterEnter = true
    const pendingSync = handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!(
      context,
      scope.organizationId,
      { force: true },
    )
    await initialScanReached.promise

    finishInstall.resolve({
      appId: createCatalogRuntimeAppId(scope),
      currentVersion: '1.0.0',
      versions: ['1.0.0'],
      runtime: 'static',
      status: 'installed',
      installedAt: 1,
    })
    await expect(pendingInstall).resolves.toMatchObject({
      appId: scope.catalogAppId,
      currentVersion: '1.0.0',
    })
    releaseInitialScan.resolve()

    const syncResult = await pendingSync
    expect(syncResult).toMatchObject({
      success: true,
      catalog: {
        appConfigVersion: 'catalog-v2',
        apps: [],
      },
    })
    expect(syncResult.catalog?.withdrawnApps?.[0]).toMatchObject({
      id: scope.catalogAppId,
      availability: 'withdrawn',
    })
    expect(retainedScans).toBe(2)
    expect(catalog.withdrawnApps).toHaveLength(10_000)
    expect(catalog.withdrawnApps?.[0]).toMatchObject({
      id: scope.catalogAppId,
      availability: 'withdrawn',
    })
    await expect(handlers.get(RPC_CHANNELS.localApps.GET_RUNTIME_STATUS)!(
      context,
      scope,
    )).resolves.toMatchObject({
      status: 'stopped',
      currentVersion: '1.0.0',
    })
    await expect(handlers.get(RPC_CHANNELS.localApps.STOP)!(context, scope))
      .resolves.toMatchObject({ status: 'stopped' })
    await expect(handlers.get(RPC_CHANNELS.localApps.UNINSTALL)!(
      context,
      scope,
      { preserveData: true },
    )).resolves.toBeUndefined()
    expect(calls).toEqual(['install', 'stop', 'stop', 'uninstall'])
  })

  it('cancels an entered install when Catalog returns NOT_FOUND', async () => {
    const installEntered = createDeferred<void>()
    const finishInstall = createDeferred<LocalAppInstalledApp>()
    const processStopped = createDeferred<void>()
    const calls: string[] = []
    class DeferredInstallManager extends LocalAppRuntimeManager {
      override install(): Promise<LocalAppInstalledApp> {
        calls.push('install')
        installEntered.resolve()
        return finishInstall.promise
      }

      override cancelInstall(): boolean {
        calls.push('cancel-install')
        finishInstall.reject(new LocalAppRuntimeError(
          'INSTALL_CANCELLED',
          'Catalog authorization was withdrawn',
        ))
        return true
      }

      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        calls.push('stop')
        processStopped.resolve()
        return { appId, status: 'stopped' }
      }
    }
    const root = await mkdtemp(join(tmpdir(), 'polo-org-not-found-install-'))
    temporaryRoots.push(root)
    runtimeRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir: root,
      managerFactory: options => new DeferredInstallManager(options),
    })
    tokens = createSignedInTokens()
    accessMode = 'online'
    const { handlers, context } = registerProductionHandlers(root)
    const install = handlers.get(RPC_CHANNELS.localApps.INSTALL)!
    const sync = handlers.get(RPC_CHANNELS.admin.SYNC_APP_CATALOG)!

    const pendingInstall = install(context, installRequest())
    const installOutcome = pendingInstall.then(
      () => ({ success: true as const }),
      (error: unknown) => ({ success: false as const, error }),
    )
    await installEntered.promise
    getAppCatalogAdmin = async () => {
      throw new TestAdminError('organization unavailable', 'NOT_FOUND', {
        status: 404,
      })
    }
    await expect(sync(context, scope.organizationId, { force: true }))
      .resolves.toMatchObject({ success: false, errorCode: 'NOT_FOUND' })
    expect(accessMode as 'online' | 'offline' | 'denied' | null).toBe('denied')

    await expect(installOutcome).resolves.toMatchObject({
      success: false,
      error: { code: 'NOT_AUTHORIZED' },
    })
    await processStopped.promise
    expect(calls).toEqual([
      'install',
      'cancel-install',
      'cancel-install',
      'stop',
    ])
  })
})
