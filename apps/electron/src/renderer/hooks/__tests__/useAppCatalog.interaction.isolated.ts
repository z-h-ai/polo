import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  mock,
} from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type {
  AppCatalogCacheEntry,
  AppCatalogSyncResult,
  DeniedAppCatalogSnapshot,
} from '@polo-ai/shared/admin'
import type {
  CatalogLocalAppScope,
  LocalAppCatalogInstallRequest,
  LocalAppRuntimeStatus,
  LocalAppStartResult,
} from '@polo-ai/shared/protocol'
import { createLocalAppScopeKey } from '@polo-ai/shared/protocol'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import type { CatalogApp } from '@polo-ai/shared/admin'

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

// POO-486 merge: the hook's component graph pulls ConnectorBrandIcon, which
// imports brand image assets directly. Under bun test the loader pick for
// them is unstable (sometimes the file loader, sometimes transpile-as-JS —
// the jpg fails with "Expected \";\"", the svgs with "Legacy HTML comments
// not implemented yet"). Pin every asset before the graph is imported.
mock.module('@/assets/messaging-icons/feishu-app-icon.jpg', () => ({
  default: 'data:image/jpeg;base64,',
}))
for (const svgSpec of [
  '@/assets/messaging-icons/dingtalk.svg',
  '@/assets/messaging-icons/wecom.svg',
  '@/assets/messaging-icons/wechat.svg',
]) {
  mock.module(svgSpec, () => ({ default: 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E' }))
}

GlobalRegistrator.register()
setupI18n()

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function app(
  organizationId: string,
  id = 'shared-app-id',
): CatalogApp {
  return {
    id,
    organizationId,
    name: `App ${organizationId} ${id}`,
    description: '',
    deliveryMode: 'local_bundle',
    currentRelease: {
      version: '1.0.0',
      runtime: 'static',
      downloadUrl: 'https://example.com/app.zip',
      checksum: 'a'.repeat(64),
      sizeBytes: 1,
    },
    sortOrder: 0,
    availability: 'available',
  }
}

function catalog(
  organizationId: string,
  appConfigVersion: string,
  apps: CatalogApp[] = [app(organizationId)],
  accountId = 'account-a',
): AppCatalogCacheEntry {
  return {
    accountId,
    organizationId,
    appConfigVersion,
    authorizationStatus: 'authorized',
    apps,
    syncedAt: 1,
  }
}

function syncResult(
  organizationId: string,
  version: string,
  apps?: CatalogApp[],
  accountId?: string,
): Extract<AppCatalogSyncResult, { success: true }> {
  return {
    success: true,
    catalog: catalog(organizationId, version, apps, accountId),
    source: 'network',
    refreshed: true,
    accessMode: 'online',
  }
}

let productSpaceContextState = productSpaceContext('organization-a')
let syncCatalog = mock(async (
  organizationId: string,
  _options?: { force?: boolean },
): Promise<AppCatalogSyncResult> => syncResult(organizationId, 'initial'))
let getRuntimeStatuses = mock(async (
  request: { scopes: CatalogLocalAppScope[] },
): Promise<LocalAppRuntimeStatus[]> => request.scopes.map(scope => ({
  appId: scope.catalogAppId,
  scope,
  status: 'not_installed',
})))
let startLocalApp = mock(async (
  scope: CatalogLocalAppScope,
): Promise<LocalAppStartResult> => ({
  appId: scope.catalogAppId,
  scope,
  version: '1.0.0',
  url: 'http://127.0.0.1:9876',
  port: 9876,
}))
let stopLocalApp = mock(async (
  scope: CatalogLocalAppScope,
): Promise<LocalAppRuntimeStatus> => ({
  appId: scope.catalogAppId,
  scope,
  status: 'stopped',
}))
let uninstallLocalApp = mock(async (
  _scope: CatalogLocalAppScope,
  _options: { preserveData: boolean },
): Promise<void> => {})
let getLocalAppLogs = mock(async (
  _scope: CatalogLocalAppScope,
  _options: { tail: number },
): Promise<string> => 'retained logs')
let installLocalApp = mock(async (
  _request: LocalAppCatalogInstallRequest,
): Promise<void> => {})
let cancelInstall = mock(async (
  _scope: CatalogLocalAppScope,
): Promise<boolean> => true)
let setAvailableRelease = mock(async (
  scope: CatalogLocalAppScope,
): Promise<LocalAppRuntimeStatus> => ({
  appId: scope.catalogAppId,
  scope,
  status: 'not_installed',
}))
let getProductSpaceInstallStates: (identities: any[]) => Promise<any[]> = mock(async (identities: any[]) =>
  identities.map(identity => ({ app: identity, state: 'not_installed' as const })))
let getProductSpaceWithdrawnInstallStates: any = mock(async (identities: any[]) =>
  identities.map(identity => ({ app: identity, state: 'not_installed' as const })))
let installProductSpaceBundle = mock(async (request: any) => ({
  appId: request.app.artifactInstanceId,
  scope: {
    kind: 'catalog' as const,
    accountId: request.app.accountId,
    organizationId: request.app.productSpaceId,
    catalogAppId: request.app.artifactInstanceId,
  },
  status: 'installed' as const,
  currentVersion: request.app.version,
}))
let uninstallProductSpaceBundle = mock(async (
  _identity: any,
  _options: { preserveData: boolean },
) => {})

function productSpaceContext(organizationId: string, accountId = 'account-a') {
  return {
    onRecoverActiveProductSpace: async () => true,
    accountId,
    activeProductSpaceId: organizationId,
    productSpaceContextKey: createProductSpaceContextKey(
      accountId,
      organizationId,
    ),
    activeProductSpace: {
      id: organizationId,
      kind: 'enterprise' as const,
      name: organizationId,
    },
  }
}

let launchHandoffPublish = mock((_accountId: string, _launch: unknown) => ({
  handoffId: 'test-handoff',
}))
mock.module('@/context/ProductSpaceContext', () => ({
  useOptionalProductSpaceContext: () => productSpaceContextState,
  useProductSpaceAppLaunchHandoff: () => ({
    publish: launchHandoffPublish,
    take: () => null,
    onLaunch: () => () => {},
    commitContext: () => {},
    dispose: () => {},
  }),
}))

mock.module('@/context/TabShellContext', () => ({
  useTabShell: () => ({
    installedApps: [],
    openApp: () => {},
    removeApp: async () => {},
  }),
}))

// The R8 block mounts the production HomePage, which in the real app always
// runs inside the app shell. The 我的应用 partition's scope triple needs the
// shell's activeWorkspaceId — without a shell context the partition gates
// off (POO-205 C12) and its testid can never serve as the mount marker.
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({ activeWorkspaceId: 'unit-workspace' }),
  // POO-486 merge: EditPopover (in HomePage's graph) imports this named
  // export; null = uncommitted space, the popover stays enabled.
  useActiveWorkspace: () => null,
}))

const {
  act,
  cleanup,
  fireEvent,
  renderHook,
  screen,
  waitFor,
  within,
} = await import('@testing-library/react')
const { useAppCatalog } = await import('../useAppCatalog')
const { subscribeToAdminAuthFailures } = await import('@/lib/admin-auth-failure')

beforeEach(() => {
  launchHandoffPublish.mockClear()
  productSpaceContextState = productSpaceContext('organization-a')
  syncCatalog = mock(async (
    organizationId: string,
    _options?: { force?: boolean },
  ): Promise<AppCatalogSyncResult> => syncResult(organizationId, 'initial'))
  getRuntimeStatuses = mock(async (
    request: { scopes: CatalogLocalAppScope[] },
  ): Promise<LocalAppRuntimeStatus[]> => request.scopes.map(scope => ({
    appId: scope.catalogAppId,
    scope,
    status: 'not_installed',
  })))
  startLocalApp = mock(async (
    scope: CatalogLocalAppScope,
  ): Promise<LocalAppStartResult> => ({
    appId: scope.catalogAppId,
    scope,
    version: '1.0.0',
    url: 'http://127.0.0.1:9876',
    port: 9876,
  }))
  stopLocalApp = mock(async (
    scope: CatalogLocalAppScope,
  ): Promise<LocalAppRuntimeStatus> => ({
    appId: scope.catalogAppId,
    scope,
    status: 'stopped',
  }))
  uninstallLocalApp = mock(async (
    _scope: CatalogLocalAppScope,
    _options: { preserveData: boolean },
  ): Promise<void> => {})
  getLocalAppLogs = mock(async (
    _scope: CatalogLocalAppScope,
    _options: { tail: number },
  ): Promise<string> => 'retained logs')
  installLocalApp = mock(async (
    _request: LocalAppCatalogInstallRequest,
  ): Promise<void> => {})
  cancelInstall = mock(async (
    _scope: CatalogLocalAppScope,
  ): Promise<boolean> => true)
  setAvailableRelease = mock(async (
    scope: CatalogLocalAppScope,
  ): Promise<LocalAppRuntimeStatus> => ({
    appId: scope.catalogAppId,
    scope,
    status: 'not_installed',
  }))
  getProductSpaceInstallStates = mock(async (identities: any[]) =>
    identities.map(identity => ({ app: identity, state: 'not_installed' as const })))
  getProductSpaceWithdrawnInstallStates = mock(async (identities: any[]) =>
    identities.map(identity => ({ app: identity, state: 'not_installed' as const })))
  installProductSpaceBundle = mock(async (request: any) => ({
    appId: request.app.artifactInstanceId,
    scope: {
      kind: 'catalog' as const,
      accountId: request.app.accountId,
      organizationId: request.app.productSpaceId,
      catalogAppId: request.app.artifactInstanceId,
    },
    status: 'installed' as const,
    currentVersion: request.app.version,
  }))
  uninstallProductSpaceBundle = mock(async (
    _identity: any,
    _options: { preserveData: boolean },
  ) => {})
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      productSpaceGetCatalog: (
        productSpaceId: string,
        _knownRevision?: string,
      ) => syncCatalog(productSpaceId).then((result: AppCatalogSyncResult) => {
        if (!result.success) {
          return {
            success: false as const,
            errorCode: result.errorCode ?? 'request_failed',
            message: result.message ?? 'catalog unavailable',
            status: result.status,
            ...(result.accessMode === 'denied' && result.catalog
              ? { accessMode: 'denied' as const, catalog: result.catalog }
              : {}),
          }
        }
        return {
          success: true as const,
          notModified: false as const,
          catalogRevision: result.catalog.appConfigVersion,
          productSpaceId,
          accessMode: result.accessMode,
          warningCode: result.warningCode,
          entries: result.catalog.apps.map(app => ({
            kind: 'app',
            catalogEntryId: app.id,
            name: app.name,
            description: app.description,
            availability: app.availability === 'available' ? 'available' : 'unavailable',
            deliveryMode: app.deliveryMode,
            remoteUrl: app.remoteUrl,
            currentRelease: app.currentRelease,
            permissions: app.permissions,
            sortOrder: app.sortOrder,
          })),
          withdrawnEntries: (result.catalog.withdrawnApps ?? []).map(app => ({
            kind: 'app',
            catalogEntryId: app.id,
            name: app.name,
            description: app.description,
            availability: 'withdrawn',
            deliveryMode: app.deliveryMode,
            remoteUrl: app.remoteUrl,
            currentRelease: app.currentRelease,
            permissions: app.permissions,
            sortOrder: app.sortOrder,
          })),
        }
      }),
      localApps: {
        getProductSpaceInstallStates: (identities: any[]) =>
          getProductSpaceInstallStates(identities),
        getProductSpaceWithdrawnInstallStates: (identities: any[]) =>
          getProductSpaceWithdrawnInstallStates(identities),
        installProductSpaceBundle: (request: any) =>
          installProductSpaceBundle(request),
        uninstallProductSpaceBundle: (identity: any, options: any) =>
          uninstallProductSpaceBundle(identity, options),
        getHostInfo: async () => ({ platform: 'darwin', arch: 'arm64' }),
        getRuntimeStatuses: (
          request: { scopes: CatalogLocalAppScope[] },
        ) => getRuntimeStatuses(request),
        setAvailableRelease: (
          scope: CatalogLocalAppScope,
        ) => setAvailableRelease(scope),
        install: (request: LocalAppCatalogInstallRequest) =>
          installLocalApp(request),
        cancelInstall: (scope: CatalogLocalAppScope) => cancelInstall(scope),
        start: (scope: CatalogLocalAppScope) => startLocalApp(scope),
        stop: (scope: CatalogLocalAppScope) => stopLocalApp(scope),
        uninstall: (
          scope: CatalogLocalAppScope,
          options: { preserveData: boolean },
        ) => uninstallLocalApp(scope, options),
        getLogs: (
          scope: CatalogLocalAppScope,
          options: { tail: number },
        ) => getLocalAppLogs(scope, options),
        resolveRemoteUrl: async (scope: CatalogLocalAppScope) => ({
          appId: scope.catalogAppId,
          scope,
          url: 'https://trusted.example.com',
        }),
      },
    },
  })
})

afterEach(() => {
  cleanup()
})

describe('useAppCatalog creator circle relations', () => {
  it('POO-205 Catalog v2: a work-App-free Catalog (built-in apps retired) hydrates to zero work Apps', async () => {
    // Catalog v2 lists only app/skill entries — the built-in Polo assistant
    // is no longer a catalog entry (it survives only as an execution/billing
    // subject identity). A Catalog without app/skill entries therefore
    // hydrates to an EMPTY work-App list: the projection must neither invent
    // rows nor treat the vacuum as an error.
    const api = window.electronAPI as any
    api.productSpaceGetCatalog = async () => ({
      success: true as const,
      notModified: false as const,
      catalogRevision: 'rev-assistant-only',
      productSpaceId: 'organization-a',
      accessMode: 'online' as const,
      entries: [],
      withdrawnEntries: [],
    })

    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => {
      expect(result.current.state.catalog?.appConfigVersion).toBe('rev-assistant-only')
    })
    // The built-in assistant is projected OUT: zero work Apps, no circles,
    // and no install-state IPC is even needed for an empty work-App list.
    expect(result.current.state.catalog?.apps).toHaveLength(0)
    expect(result.current.state.errorCode).toBeNull()
    expect(getProductSpaceInstallStates).not.toHaveBeenCalled()
  })

  it('clears derived creator circles when a Catalog refresh fails', async () => {
    // The wrapper stub maps entries from catalog.apps; for this test the
    // product-space RPC is replaced directly so raw entries (with
    // creator_circle sources) reach the hook.
    const entriesWithCircle = [{
      kind: 'app',
      catalogEntryId: 'circle-app',
      name: 'Circle App',
      description: '',
      availability: 'available',
      deliveryMode: 'remote_url',
      remoteUrl: 'https://example.com/circle-app',
      sortOrder: 0,
      sources: [{
        kind: 'creator_circle',
        circleId: 'circle-1',
        name: '桥岸圈子',
      }],
    }]
    const catalogApi = window.electronAPI as unknown as {
      productSpaceGetCatalog: (
        productSpaceId: string,
        knownRevision?: string,
      ) => Promise<unknown>
    }
    catalogApi.productSpaceGetCatalog = async () => ({
      success: true as const,
      notModified: false as const,
      catalogRevision: 'rev-circles',
      productSpaceId: 'organization-a',
      accessMode: 'online' as const,
      entries: entriesWithCircle,
    })

    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => {
      expect(result.current.state.catalog?.appConfigVersion).toBe('rev-circles')
    })
    // The creator_circle source is derived into a visible relation.
    expect(result.current.creatorCircles).toEqual([
      { circleId: 'circle-1', name: '桥岸圈子' },
    ])

    // The refresh fails: stale relations are invalidated (fail-closed) and
    // the relation entry must not re-echo the previous Catalog.
    catalogApi.productSpaceGetCatalog = async () => ({
      success: false as const,
      errorCode: 'NETWORK_ERROR',
      message: 'catalog unavailable',
    })
    await result.current.sync(true)
    await waitFor(() => {
      expect(result.current.state.errorCode).toBe('NETWORK_ERROR')
    })
    expect(result.current.creatorCircles).toEqual([])
  })

  it('clears derived creator circles when a Catalog refresh throws', async () => {
    const entriesWithCircle = [{
      kind: 'app',
      catalogEntryId: 'circle-app',
      name: 'Circle App',
      description: '',
      availability: 'available',
      deliveryMode: 'remote_url',
      remoteUrl: 'https://example.com/circle-app',
      sortOrder: 0,
      sources: [{
        kind: 'creator_circle',
        circleId: 'circle-1',
        name: '桥岸圈子',
      }],
    }]
    const catalogApi = window.electronAPI as unknown as {
      productSpaceGetCatalog: (
        productSpaceId: string,
        knownRevision?: string,
      ) => Promise<unknown>
    }
    catalogApi.productSpaceGetCatalog = async () => ({
      success: true as const,
      notModified: false as const,
      catalogRevision: 'rev-circles',
      productSpaceId: 'organization-a',
      accessMode: 'online' as const,
      entries: entriesWithCircle,
    })

    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => {
      expect(result.current.state.catalog?.appConfigVersion).toBe('rev-circles')
    })
    expect(result.current.creatorCircles).toEqual([
      { circleId: 'circle-1', name: '桥岸圈子' },
    ])

    // THROWN failure (the fetch promise rejects — distinct from the
    // success:false errorCode path): stale relations are still invalidated.
    catalogApi.productSpaceGetCatalog = async () => {
      throw new Error('socket down')
    }
    await result.current.sync(true)
    await waitFor(() => {
      expect(result.current.state.errorCode).toBe('request_failed')
    })
    expect(result.current.state.accessMode).toBe('offline')
    expect(result.current.creatorCircles).toEqual([])
  })

  it('downgrades a 304 Catalog response to offline while retaining the recovery cache', async () => {
    const catalogApi = window.electronAPI as unknown as {
      productSpaceGetCatalog: (
        productSpaceId: string,
        knownRevision?: string,
      ) => Promise<unknown>
    }
    catalogApi.productSpaceGetCatalog = async () => ({
      success: true as const,
      notModified: false as const,
      catalogRevision: 'rev-online',
      productSpaceId: 'organization-a',
      accessMode: 'online' as const,
      entries: [],
    })
    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => {
      expect(result.current.state.catalog?.appConfigVersion).toBe('rev-online')
    })

    catalogApi.productSpaceGetCatalog = async () => ({
      success: true as const,
      notModified: true as const,
    })
    await result.current.sync(true)
    await waitFor(() => {
      expect(result.current.state.accessMode).toBe('offline')
    })

    expect(result.current.state.catalog?.appConfigVersion).toBe('rev-online')
    expect(result.current.state.errorCode).toBeNull()
  })

  it('clears derived creator circles on a thrown authorization failure', async () => {
    const entriesWithCircle = [{
      kind: 'app',
      catalogEntryId: 'circle-app',
      name: 'Circle App',
      description: '',
      availability: 'available',
      deliveryMode: 'remote_url',
      remoteUrl: 'https://example.com/circle-app',
      sortOrder: 0,
      sources: [{
        kind: 'creator_circle',
        circleId: 'circle-1',
        name: '桥岸圈子',
      }],
    }]
    const catalogApi = window.electronAPI as unknown as {
      productSpaceGetCatalog: (
        productSpaceId: string,
        knownRevision?: string,
      ) => Promise<unknown>
    }
    catalogApi.productSpaceGetCatalog = async () => ({
      success: true as const,
      notModified: false as const,
      catalogRevision: 'rev-circles',
      productSpaceId: 'organization-a',
      accessMode: 'online' as const,
      entries: entriesWithCircle,
    })

    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => {
      expect(result.current.state.catalog?.appConfigVersion).toBe('rev-circles')
    })
    expect(result.current.creatorCircles).toEqual([
      { circleId: 'circle-1', name: '桥岸圈子' },
    ])

    // THROWN authorization failure (FORBIDDEN, catalog-scoped): the denied
    // fail-closed branch must also invalidate the stale relations.
    catalogApi.productSpaceGetCatalog = async () => {
      throw Object.assign(new Error('Admin request is not permitted'), {
        code: 'FORBIDDEN',
      })
    }
    await result.current.sync(true)
    await waitFor(() => {
      expect(result.current.state.accessMode).toBe('denied')
    })
    expect(result.current.creatorCircles).toEqual([])
  })
})

describe('useAppCatalog ProductSpace launch binding', () => {
  function installStrictCatalogAndResolver(overrides: Record<string, unknown> = {}) {
    const api = window.electronAPI as any
    api.productSpaceGetCatalog = async () => ({
      success: true as const,
      notModified: false as const,
      contractVersion: 1,
      catalogRevision: 'strict-revision-1',
      productSpaceId: 'organization-a',
      accessMode: 'online' as const,
      entries: [{
        kind: 'app',
        catalogEntryId: 'catalog-entry-a',
        artifactInstanceId: 'artifact-instance-a',
        version: { versionId: 'version-a', version: '2.3.4' },
        name: 'Bound App',
        description: 'Bound to one artifact instance',
        availability: 'available',
        sources: [{ kind: 'enterprise_import', name: 'Studio A' }],
        permissions: [],
      }],
    })
    api.productSpaceResolveLaunch = mock(async () => ({
      success: true as const,
      launch: {
        contractVersion: 1,
        productSpaceId: 'organization-a',
        catalogEntryId: 'catalog-entry-a',
        resolvedAt: '2099-01-01T00:00:00.000Z',
        expiresAt: '2099-01-01T00:10:00.000Z',
        subject: {
          kind: 'artifact_instance' as const,
          artifactType: 'app' as const,
          artifactInstanceId: 'artifact-instance-a',
          versionId: 'version-a',
          version: '2.3.4',
        },
        payer: { kind: 'personal' as const, accountId: 'account-a' },
        delivery: {
          kind: 'web_url' as const,
          url: 'https://app.example.test',
          launchToken: 'fresh-launch-token',
        },
        ...overrides,
      },
    }))
    return api.productSpaceResolveLaunch as ReturnType<typeof mock>
  }

  it('carries the exact ProductSpace, artifact instance, and version', async () => {
    const resolver = installStrictCatalogAndResolver()
    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => {
      expect(result.current.state.catalog?.apps[0]?.artifactInstanceId)
        .toBe('artifact-instance-a')
    })

    const app = result.current.state.catalog!.apps[0]!
    const launch = await result.current.resolveLaunch(app)

    expect(resolver).toHaveBeenCalledWith('organization-a', 'catalog-entry-a')
    expect(launch.subject).toMatchObject({
      artifactInstanceId: 'artifact-instance-a',
      versionId: 'version-a',
      version: '2.3.4',
    })
  })

  it('rejects a valid-looking launch response for another ProductSpace', async () => {
    installStrictCatalogAndResolver({ productSpaceId: 'organization-b' })
    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => {
      expect(result.current.state.catalog?.apps).toHaveLength(1)
    })

    await expect(result.current.resolveLaunch(
      result.current.state.catalog!.apps[0]!,
    )).rejects.toThrow()
  })

  for (const rejection of ['unknown identity', 'missing row', 'changed version', 'extra field', 'source drift']) {
    it(`clears installed on refresh for ${rejection}`, async () => {
      installStrictCatalogAndResolver()
      getProductSpaceInstallStates = mock(async (identities: any[]) => identities.map(identity => ({
        app: identity, state: 'installed', currentVersion: identity.version,
      })))
      const { result } = renderHook(() => useAppCatalog())
      await waitFor(() => {
        const app = result.current.state.catalog?.apps[0]
        expect(app && result.current.getInstallState(app)?.state).toBe('installed')
      })
      getProductSpaceInstallStates = mock(async (identities: any[]) => {
        if (rejection === 'missing row') return []
        return identities.map(identity => ({
          app: {
            ...identity,
            ...(rejection === 'unknown identity' ? { catalogEntryId: 'foreign-entry' } : {}),
            ...(rejection === 'changed version' ? { version: '9.9.9' } : {}),
            ...(rejection === 'extra field' ? { extra: 'unexpected' } : {}),
            ...(rejection === 'source drift' ? { sources: [{ ...identity.sources[0], name: 'other' }] } : {}),
          },
          state: 'installed', currentVersion: identity.version,
        }))
      })
      await act(async () => { await result.current.sync(true) })
      expect(result.current.state.installStates).toEqual({})
    })
  }

  it('ignores an old install-state response after a newer Catalog snapshot wins', async () => {
    installStrictCatalogAndResolver()
    const oldResponse = deferred<any[]>()
    let calls = 0
    let oldIdentities: any[] = []
    getProductSpaceInstallStates = mock(async (identities: any[]) => {
      calls += 1
      if (calls === 1) {
        oldIdentities = identities
        return oldResponse.promise
      }
      return identities.map(identity => ({ app: identity, state: 'installed', currentVersion: identity.version }))
    })
    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => { expect(calls).toBe(1) })
    await act(async () => { await result.current.sync(true) })
    const app = result.current.state.catalog!.apps[0]!
    expect(result.current.getInstallState(app)?.state).toBe('installed')
    await act(async () => {
      oldResponse.resolve(oldIdentities.map(identity => ({ app: identity, state: 'not_installed' })))
      await oldResponse.promise
    })
    expect(result.current.getInstallState(app)?.state).toBe('installed')
  })

  it('retains installed after refresh with Main field order and opens without install confirmation', async () => {
    const resolver = installStrictCatalogAndResolver({
      delivery: {
        kind: 'bundle', downloadUrl: 'https://app.example.test/bundle.zip',
        checksum: 'a'.repeat(64), sizeBytes: 1024, runtime: 'js',
      },
    })
    getProductSpaceInstallStates = mock(async (identities: any[]) => identities.map(input => ({
      // validateProductSpaceAppIdentity in Main reconstructs this order;
      // notably catalogRevision follows version, unlike the renderer request.
      app: {
        accountId: input.accountId,
        productSpaceId: input.productSpaceId,
        catalogEntryId: input.catalogEntryId,
        artifactInstanceId: input.artifactInstanceId,
        versionId: input.versionId,
        version: input.version,
        catalogRevision: input.catalogRevision,
        sources: input.sources.map((source: any) => ({
          kind: source.kind, name: source.name, circleId: source.circleId,
        })),
        availability: input.availability,
      },
      state: 'installed', currentVersion: input.version,
    })))
    const { useMemberAppActions } = await import('../useMemberAppActions')
    const { useProductSpaceAppLaunchHandoff } = await import('@/context/ProductSpaceContext')
    const { result } = renderHook(() => {
      const catalog = useAppCatalog()
      const launchHandoff = useProductSpaceAppLaunchHandoff()
      const actions = useMemberAppActions({
        catalog, context: { spaceKind: 'enterprise', launchHandoff },
      })
      return { catalog, actions }
    })
    await waitFor(() => {
      const app = result.current.catalog.state.catalog?.apps[0]
      expect(app && result.current.catalog.getInstallState(app)?.state).toBe('installed')
    })
    await act(async () => { await result.current.catalog.sync(true) })
    const app = result.current.catalog.state.catalog!.apps[0]!
    expect(result.current.catalog.getInstallState(app)).toMatchObject({
      state: 'installed', currentVersion: '2.3.4',
    })
    expect(getProductSpaceInstallStates).toHaveBeenCalledTimes(2)
    await act(async () => { await result.current.actions.open(app) })
    expect(resolver).toHaveBeenCalledWith('organization-a', 'catalog-entry-a')
    expect(installProductSpaceBundle).not.toHaveBeenCalled()
    expect(launchHandoffPublish).toHaveBeenCalledTimes(1)
    expect(launchHandoffPublish).toHaveBeenCalledWith('account-a', expect.objectContaining({
      subject: expect.objectContaining({ artifactInstanceId: 'artifact-instance-a', version: '2.3.4' }),
      delivery: expect.objectContaining({ kind: 'bundle' }),
    }))
  })

  it('binds installation and removal to the exact Catalog artifact version', async () => {
    installStrictCatalogAndResolver()
    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => {
      expect(result.current.state.catalog?.apps).toHaveLength(1)
    })
    const catalogApp = result.current.state.catalog!.apps[0]!

    await result.current.installProductSpaceBundle(catalogApp)
    expect(installProductSpaceBundle).toHaveBeenCalledWith({
      app: {
        accountId: 'account-a',
        productSpaceId: 'organization-a',
        catalogRevision: 'strict-revision-1',
        catalogEntryId: 'catalog-entry-a',
        artifactInstanceId: 'artifact-instance-a',
        versionId: 'version-a',
        version: '2.3.4',
        // The identity seals the authoritative sources + raw availability.
        sources: [{ kind: 'enterprise_import', name: 'Studio A', circleId: null }],
        availability: 'available',
      },
    })

    await result.current.uninstallProductSpaceBundle(catalogApp, true)
    expect(uninstallProductSpaceBundle).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'account-a',
        productSpaceId: 'organization-a',
        catalogRevision: 'strict-revision-1',
        catalogEntryId: 'catalog-entry-a',
        artifactInstanceId: 'artifact-instance-a',
        versionId: 'version-a',
      }),
      { preserveData: true },
    )
  })
})

describe('withdrawn tombstones emitted by the Main catalog authority', () => {
  function strictEntry(version: { versionId: string; version: string } = {
    versionId: 'version-a',
    version: '2.3.4',
  }) {
    return {
      kind: 'app' as const,
      catalogEntryId: 'catalog-entry-a',
      artifactInstanceId: 'artifact-instance-a',
      version,
      name: 'Bound App',
      description: 'Bound to one artifact instance',
      availability: 'available' as const,
      // POO-205 Catalog v2: every app entry carries visibility.
      visibility: 'space' as const,
      sources: [{ kind: 'enterprise_import' as const, name: 'Studio A' }],
      permissions: ['camera'],
    }
  }

  function withdrawnTombstoneEntry() {
    return {
      kind: 'app' as const,
      catalogEntryId: 'catalog-entry-w',
      artifactInstanceId: 'artifact-w',
      version: { versionId: 'version-w', version: '1.5.0' },
      name: 'Withdrawn App',
      description: 'No longer distributed',
      availability: 'withdrawn' as const,
      sources: [{ kind: 'enterprise_import' as const, name: 'Studio W' }],
      permissions: [],
    }
  }

  function withdrawnInstallStatesInstalled() {
    getProductSpaceWithdrawnInstallStates = mock(async (identities: any[]) =>
      identities.map(identity => ({
        app: identity,
        state: 'installed' as const,
        currentVersion: identity.version as string,
      })))
  }

  it('hydrates persisted tombstones on renderer restart and keeps them uninstallable', async () => {
    const api = window.electronAPI as any
    // Restart scenario: the FIRST response already carries the Main
    // authority's persisted tombstone alongside the live entries.
    api.productSpaceGetCatalog = async () => ({
      success: true as const,
      notModified: false as const,
      contractVersion: 1,
      catalogRevision: 'restart-revision-1',
      productSpaceId: 'organization-a',
      accessMode: 'online' as const,
      entries: [strictEntry()],
      withdrawnEntries: [withdrawnTombstoneEntry()],
    })
    withdrawnInstallStatesInstalled()
    const { result } = renderHook(() => useAppCatalog())

    await waitFor(() => {
      expect(result.current.state.catalog?.apps).toHaveLength(1)
    })
    const tombstone = result.current.state.catalog?.withdrawnApps?.[0]
    expect(tombstone).toMatchObject({
      id: 'catalog-entry-w',
      catalogEntryId: 'catalog-entry-w',
      artifactInstanceId: 'artifact-w',
      catalogVersion: { versionId: 'version-w', version: '1.5.0' },
      availability: 'withdrawn',
      sourceNames: ['Studio W'],
      deliveryMode: 'resolve_launch',
    })
    expect(tombstone?.currentRelease).toBeUndefined()
    expect(tombstone?.remoteUrl).toBeUndefined()

    // The retained installation stays visible and uninstallable through the
    // restricted withdrawn identity channel.
    await waitFor(() => {
      expect(result.current.getInstallState(tombstone!)?.state).toBe('installed')
    })
    expect(getProductSpaceWithdrawnInstallStates).toHaveBeenCalledWith([{
      accountId: 'account-a',
      productSpaceId: 'organization-a',
      catalogRevision: 'restart-revision-1',
      catalogEntryId: 'catalog-entry-w',
      artifactInstanceId: 'artifact-w',
      versionId: 'version-w',
      version: '1.5.0',
      // The withdrawn identity seals the tombstone sources + raw availability.
      sources: [{ kind: 'enterprise_import', name: 'Studio W', circleId: null }],
      availability: 'withdrawn',
    }])

    // A tombstone can never be opened.
    await expect(result.current.resolveLaunch(tombstone!)).rejects.toThrow()

    // Uninstall routes through the withdrawn identity.
    await result.current.uninstallProductSpaceBundle(tombstone!, true)
    expect(uninstallProductSpaceBundle).toHaveBeenCalledWith(
      expect.objectContaining({
        catalogEntryId: 'catalog-entry-w',
        artifactInstanceId: 'artifact-w',
      }),
      { preserveData: true },
    )
  })

  it('P-R2-05: real persisted authority survives repeated reads, renderer remount, and fresh restoration', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { recordProductSpaceCatalogAuthoritativeEntries: record } = await import('../../../../../../packages/server-core/src/runtime/product-space-catalog-authority-commit')
    const { resetProductSpaceCatalogAuthorityForTests: reset } = await import('../../../../../../packages/server-core/src/runtime/product-space-catalog-authority')
    const previousConfig = process.env.POLO_AI_CONFIG_DIR
    const config = mkdtempSync(join(tmpdir(), 'polo-r2-renderer-'))
    process.env.POLO_AI_CONFIG_DIR = config
    reset()
    try {
      let entries = [strictEntry()]
      let revision = 0
      const api = window.electronAPI as any
      api.productSpaceGetCatalog = async () => {
        const catalogRevision = `authority-${++revision}`
        const withdrawn = record('account-a', 'organization-a', catalogRevision, entries)
        return {
          success: true, notModified: false, contractVersion: 1, catalogRevision,
          productSpaceId: 'organization-a', accessMode: 'online', entries,
          withdrawnEntries: withdrawn.map(row => ({ ...row, version: { versionId: row.versionId, version: row.version } })),
        }
      }
      withdrawnInstallStatesInstalled()
      const first = renderHook(() => useAppCatalog())
      await waitFor(() => expect(first.result.current.state.catalog?.apps).toHaveLength(1))
      entries = []
      for (let poll = 0; poll < 4; poll++) {
        await act(async () => { await first.result.current.sync(true) })
        expect(first.result.current.state.catalog?.withdrawnApps).toHaveLength(1)
        expect(first.result.current.state.catalog?.apps).toHaveLength(0)
      }
      first.unmount()
      const reopened = renderHook(() => useAppCatalog())
      await waitFor(() => expect(reopened.result.current.state.catalog?.withdrawnApps).toHaveLength(1))
      const withdrawn = reopened.result.current.state.catalog!.withdrawnApps![0]!
      expect(withdrawn.catalogSources).toEqual([{ kind: 'enterprise_import', name: 'Studio A' }])
      await expect(reopened.result.current.resolveLaunch(withdrawn)).rejects.toThrow()
      entries = [strictEntry({ versionId: 'version-restored', version: '3.0.0' })]
      await act(async () => { await reopened.result.current.sync(true) })
      expect(reopened.result.current.state.catalog?.withdrawnApps).toHaveLength(0)
      expect(reopened.result.current.state.catalog?.apps[0]?.catalogVersion?.version).toBe('3.0.0')
      reopened.unmount()
    } finally {
      reset()
      if (previousConfig === undefined) delete process.env.POLO_AI_CONFIG_DIR
      else process.env.POLO_AI_CONFIG_DIR = previousConfig
      rmSync(config, { recursive: true, force: true })
    }
  })

  it('does not create tombstones on version upgrades and keeps install states fresh', async () => {
    const api = window.electronAPI as any
    let entries = [strictEntry()]
    api.productSpaceGetCatalog = async () => ({
      success: true as const,
      notModified: false as const,
      contractVersion: 1,
      catalogRevision: 'upgrade-revision',
      productSpaceId: 'organization-a',
      accessMode: 'online' as const,
      entries,
    })
    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => {
      expect(result.current.state.catalog?.apps).toHaveLength(1)
    })
    expect(result.current.state.catalog?.withdrawnApps ?? []).toHaveLength(0)
    const v1 = result.current.state.catalog!.apps[0]!

    // Version upgrade v1 -> v2: the SAME catalogEntryId + artifactInstanceId.
    entries = [strictEntry({ versionId: 'version-b', version: '3.0.0' })]
    await act(async () => {
      await result.current.sync(true)
    })
    await waitFor(() => {
      expect(result.current.state.catalog?.apps[0]?.catalogVersion?.version).toBe('3.0.0')
    })
    // NO tombstone for the old version; the live row replaced it.
    expect(result.current.state.catalog?.withdrawnApps ?? []).toHaveLength(0)
    expect(result.current.state.catalog!.apps).toHaveLength(1)

    const v2 = result.current.state.catalog!.apps[0]!
    expect(v2.catalogVersion).toEqual({ versionId: 'version-b', version: '3.0.0' })
    // Install state keys stayed consistent (no stale active/withdrawn mix).
    await waitFor(() => {
      expect(result.current.getInstallState(v2)).toBeDefined()
    })
    // Direct open resolves against the fresh v2 context.
    const apiResolve = window.electronAPI as any
    apiResolve.productSpaceResolveLaunch = mock(async () => ({
      success: true as const,
      launch: {
        contractVersion: 1,
        productSpaceId: 'organization-a',
        catalogEntryId: 'catalog-entry-a',
        resolvedAt: '2099-01-01T00:00:00.000Z',
        expiresAt: '2099-01-01T00:10:00.000Z',
        subject: {
          kind: 'artifact_instance' as const,
          artifactType: 'app' as const,
          artifactInstanceId: 'artifact-instance-a',
          versionId: 'version-b',
          version: '3.0.0',
        },
        payer: { kind: 'personal' as const, accountId: 'account-a' },
        delivery: {
          kind: 'web_url' as const,
          url: 'https://v2.example.com',
          launchToken: 'v2-launch-token',
        },
      },
    }))
    const resolved = await result.current.resolveLaunch(v2)
    expect(resolved.subject).toMatchObject({ versionId: 'version-b', version: '3.0.0' })
    // The stale v1 object can never resolve (version drift fails closed).
    await expect(result.current.resolveLaunch(v1)).rejects.toThrow()
  })

  it('shows a tombstone after the entry disappears from the fresh Catalog', async () => {
    const api = window.electronAPI as any
    let payload: { entries: unknown[]; withdrawnEntries?: unknown[] } = { entries: [strictEntry()] }
    api.productSpaceGetCatalog = async () => ({
      success: true as const,
      notModified: false as const,
      contractVersion: 1,
      catalogRevision: 'disappear-revision',
      productSpaceId: 'organization-a',
      accessMode: 'online' as const,
      ...payload,
    })
    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => {
      expect(result.current.state.catalog?.apps).toHaveLength(1)
    })

    // Main authority diff: the entry stopped being distributed and returns
    // as a withdrawn tombstone while the fresh entries no longer list it.
    payload = { entries: [], withdrawnEntries: [withdrawnTombstoneEntry()] }
    await act(async () => {
      await result.current.sync(true)
    })

    const tombstone = result.current.state.catalog?.withdrawnApps?.[0]
    expect(tombstone).toBeTruthy()
    expect(result.current.state.catalog?.apps).toHaveLength(0)
    await expect(result.current.resolveLaunch(tombstone!)).rejects.toThrow()
  })

  it('keeps live and withdrawn install states separate when a catalogEntryId is reused across artifact instances', async () => {
    const api = window.electronAPI as any
    api.productSpaceGetCatalog = async () => ({
      success: true as const,
      notModified: false as const,
      contractVersion: 1,
      catalogRevision: 'collision-revision',
      productSpaceId: 'organization-a',
      accessMode: 'online' as const,
      entries: [{
        kind: 'app' as const,
        catalogEntryId: 'entry-1',
        artifactInstanceId: 'artifact-new',
        version: { versionId: 'version-new', version: '2.0.0' },
        name: 'Reused Entry',
        description: '',
        availability: 'available' as const,
        sources: [{ kind: 'enterprise_import' as const, name: 'Studio A' }],
        permissions: [],
      }],
      withdrawnEntries: [{
        kind: 'app' as const,
        catalogEntryId: 'entry-1',
        artifactInstanceId: 'artifact-old',
        version: { versionId: 'version-old', version: '1.0.0' },
        name: 'Reused Entry (old)',
        description: '',
        availability: 'withdrawn' as const,
        sources: [{ kind: 'enterprise_import' as const, name: 'Studio A' }],
        permissions: [],
      }],
    })
    getProductSpaceWithdrawnInstallStates = mock(async (identities: any[]) =>
      identities.map(identity => ({
        app: identity,
        state: 'installed' as const,
        currentVersion: identity.version as string,
      })))
    getProductSpaceInstallStates = mock(async (identities: any[]) =>
      identities.map(identity => ({
        app: identity,
        state: 'installed' as const,
        currentVersion: identity.version as string,
      }))) as never

    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => {
      expect(result.current.state.catalog?.apps).toHaveLength(1)
    })
    const live = result.current.state.catalog!.apps[0]!
    const tombstone = result.current.state.catalog!.withdrawnApps?.[0]!
    expect(tombstone).toMatchObject({
      catalogEntryId: 'entry-1',
      artifactInstanceId: 'artifact-old',
      availability: 'withdrawn',
    })

    // Both rows keep SEPARATE install states despite the shared
    // catalogEntryId.
    await waitFor(() => {
      expect(result.current.getInstallState(live)?.state).toBe('installed')
      expect(result.current.getInstallState(tombstone)?.state).toBe('installed')
    })
    expect(result.current.getInstallState(live)?.currentVersion).toBe('2.0.0')
    expect(result.current.getInstallState(tombstone)?.currentVersion).toBe('1.0.0')

    // The withdrawn old instance stays uninstallable.
    await result.current.uninstallProductSpaceBundle(tombstone!, true)
    expect(uninstallProductSpaceBundle).toHaveBeenCalledWith(
      expect.objectContaining({
        catalogEntryId: 'entry-1',
        artifactInstanceId: 'artifact-old',
        versionId: 'version-old',
      }),
      { preserveData: true },
    )
    // ...and the live new instance keeps its own uninstall path too.
    await result.current.uninstallProductSpaceBundle(live, true)
    expect(uninstallProductSpaceBundle).toHaveBeenCalledWith(
      expect.objectContaining({
        catalogEntryId: 'entry-1',
        artifactInstanceId: 'artifact-new',
      }),
      { preserveData: true },
    )
  })

  it('never merges install operations across colon-colliding catalog identities in one hook', async () => {
    const api = window.electronAPI as any
    let installDispatched = 0
    const installGates: Array<() => void> = []
    installProductSpaceBundle = mock((request: any) => {
      installDispatched += 1
      return new Promise<void>(resolve => {
        installGates.push(resolve)
      }).then(() => ({
        appId: request.app.artifactInstanceId,
        scope: {
          kind: 'catalog' as const,
          accountId: request.app.accountId,
          organizationId: request.app.productSpaceId,
          catalogAppId: request.app.artifactInstanceId,
        },
        status: 'installed' as const,
        currentVersion: request.app.version,
      }))
    })

    // One mounted hook (one ProductSpace context): the catalog swaps between
    // two identities whose delimiter-joined op keys would both be
    // 'product-space:a:b:c:v'.
    let current = {
      kind: 'app' as const,
      catalogEntryId: 'c',
      artifactInstanceId: 'a:b',
      version: { versionId: 'v', version: '1.0.0' },
      name: 'Collision A',
      description: '',
      availability: 'available' as const,
      sources: [{ kind: 'enterprise_import' as const, name: 'Studio' }],
      permissions: [],
    }
    api.productSpaceGetCatalog = async () => ({
      success: true as const,
      notModified: false as const,
      contractVersion: 1,
      catalogRevision: 'op-key-revision',
      productSpaceId: 'organization-a',
      accessMode: 'online' as const,
      entries: [current],
    })

    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => {
      expect(result.current.state.catalog?.apps).toHaveLength(1)
    })
    const appA = result.current.state.catalog!.apps[0]!
    const pendingA = result.current.installProductSpaceBundle(appA)
    await waitFor(() => expect(installDispatched).toBe(1))

    // Swap the catalog to the colliding identity while A's install is still
    // in flight, then install B: it must dispatch its OWN IPC instead of
    // riding A's in-flight promise.
    current = {
      ...current,
      catalogEntryId: 'b:c',
      artifactInstanceId: 'a',
      name: 'Collision B',
    }
    await result.current.sync(true)
    await waitFor(() => {
      expect(result.current.state.catalog?.apps[0]?.catalogEntryId).toBe('b:c')
    })
    const appB = result.current.state.catalog!.apps[0]!
    const pendingB = result.current.installProductSpaceBundle(appB)
    await waitFor(() => expect(installDispatched).toBe(2))

    installGates.forEach(release => release())
    await Promise.all([pendingA, pendingB])
    // Each identity dispatched exactly one install.
    expect(installDispatched).toBe(2)
  })

  it('single-flights concurrent same-instance installs without bypassing the in-flight slot', async () => {
    const api = window.electronAPI as any
    api.productSpaceGetCatalog = async () => ({
      success: true as const,
      notModified: false as const,
      contractVersion: 1,
      catalogRevision: 'single-flight-revision',
      productSpaceId: 'organization-a',
      accessMode: 'online' as const,
      entries: [{
        kind: 'app' as const,
        catalogEntryId: 'entry-sf',
        artifactInstanceId: 'artifact-sf',
        version: { versionId: 'version-sf', version: '1.0.0' },
        name: 'Single Flight App',
        description: '',
        availability: 'available' as const,
        sources: [{ kind: 'enterprise_import' as const, name: 'Studio SF' }],
        permissions: [],
      }],
    })
    let installDispatched = 0
    const installGates: Array<() => void> = []
    installProductSpaceBundle = mock((request: any) => {
      installDispatched += 1
      return new Promise<void>(resolve => {
        installGates.push(resolve)
      }).then(() => ({
        appId: request.app.artifactInstanceId,
        scope: {
          kind: 'catalog' as const,
          accountId: request.app.accountId,
          organizationId: request.app.productSpaceId,
          catalogAppId: request.app.artifactInstanceId,
        },
        status: 'installed' as const,
        currentVersion: request.app.version,
      }))
    })

    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => {
      expect(result.current.state.catalog?.apps).toHaveLength(1)
    })
    const app = result.current.state.catalog!.apps[0]!
    const first = result.current.installProductSpaceBundle(app)
    const second = result.current.installProductSpaceBundle(app)
    await waitFor(() => expect(installDispatched).toBe(1))
    // The concurrent duplicate rides the in-flight slot: no second IPC.
    installGates.forEach(release => release())
    await Promise.all([first, second])
    expect(installDispatched).toBe(1)
  })

  it('never merges uninstall operations across colon-collision identities, cross-scope reuse, or versions', async () => {
    const api = window.electronAPI as any
    let uninstallDispatched = 0
    const uninstallGates: Array<() => void> = []
    uninstallProductSpaceBundle = mock((identity: any, _options: { preserveData: boolean }) => {
      uninstallDispatched += 1
      return new Promise<void>(resolve => {
        uninstallGates.push(resolve)
      })
    })

    let current = {
      kind: 'app' as const,
      catalogEntryId: 'c',
      artifactInstanceId: 'a:b',
      version: { versionId: 'v', version: '1.0.0' },
      name: 'Collision A',
      description: '',
      availability: 'available' as const,
      sources: [{ kind: 'enterprise_import' as const, name: 'Studio' }],
      permissions: [],
    }
    api.productSpaceGetCatalog = async () => ({
      success: true as const,
      notModified: false as const,
      contractVersion: 1,
      catalogRevision: 'uninstall-key-revision',
      productSpaceId: 'space-a',
      accessMode: 'online' as const,
      entries: [current],
    })
    api.productSpaceResolveLaunch = async () => ({
      success: true as const,
      launch: {
        contractVersion: 1,
        productSpaceId: 'space-a',
        catalogEntryId: current.catalogEntryId,
        resolvedAt: '2099-01-01T00:00:00.000Z',
        expiresAt: '2099-01-01T00:10:00.000Z',
        subject: {
          kind: 'artifact_instance' as const,
          artifactType: 'app' as const,
          artifactInstanceId: current.artifactInstanceId,
          versionId: current.version.versionId,
          version: current.version.version,
        },
        payer: { kind: 'personal' as const, accountId: 'account-a' },
        delivery: {
          kind: 'web_url' as const,
          url: 'https://app.example.test',
          launchToken: 'launch-token-value',
        },
      },
    })

    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => {
      expect(result.current.state.catalog?.apps).toHaveLength(1)
    })
    const appA = result.current.state.catalog!.apps[0]!

    // Uninstall A (colon-joined key would be product-space:a:b:c:v) and hold
    // the slot open.
    const pendingA = result.current.uninstallProductSpaceBundle(appA, true)
    await waitFor(() => expect(uninstallDispatched).toBe(1))

    // Swap the catalog to the COLLIDING identity (artifact a, entry b:c —
    // same delimiter-joined key) while A's uninstall is in flight: B must
    // dispatch its OWN uninstall instead of riding A's promise.
    current = {
      ...current,
      catalogEntryId: 'b:c',
      artifactInstanceId: 'a',
      name: 'Collision B',
    }
    await result.current.sync(true)
    await waitFor(() => {
      expect(result.current.state.catalog?.apps[0]?.catalogEntryId).toBe('b:c')
    })
    const appB = result.current.state.catalog!.apps[0]!
    const pendingB = result.current.uninstallProductSpaceBundle(appB, true)
    await waitFor(() => expect(uninstallDispatched).toBe(2))

    // Release both gates: each identity completes its own uninstall.
    uninstallGates.forEach(release => release())
    await Promise.all([pendingA, pendingB])
    expect(uninstallDispatched).toBe(2)
  })

  it('single-flights concurrent uninstalls of the same stable instance across version updates', async () => {
    const api = window.electronAPI as any
    let uninstallDispatched = 0
    const uninstallGates: Array<() => void> = []
    uninstallProductSpaceBundle = mock((identity: any, _options: { preserveData: boolean }) => {
      uninstallDispatched += 1
      return new Promise<void>(resolve => {
        uninstallGates.push(resolve)
      })
    })

    let version = { versionId: 'version-1', version: '1.0.0' }
    api.productSpaceGetCatalog = async () => ({
      success: true as const,
      notModified: false as const,
      contractVersion: 1,
      catalogRevision: 'uninstall-version-revision',
      productSpaceId: 'organization-a',
      accessMode: 'online' as const,
      entries: [{
        kind: 'app' as const,
        catalogEntryId: 'entry-sf',
        artifactInstanceId: 'artifact-sf',
        version,
        name: 'Versioned App',
        description: '',
        availability: 'available' as const,
        sources: [{ kind: 'enterprise_import' as const, name: 'Studio SF' }],
        permissions: [],
      }],
    })

    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => {
      expect(result.current.state.catalog?.apps).toHaveLength(1)
    })
    const appV1 = result.current.state.catalog!.apps[0]!

    // Two concurrent uninstalls of the same stable instance: the second must
    // ride the in-flight slot (no bypass), even though a version update
    // between them changes the version tuple.
    const first = result.current.uninstallProductSpaceBundle(appV1, true)
    await waitFor(() => expect(uninstallDispatched).toBe(1))

    version = { versionId: 'version-2', version: '2.0.0' }
    await result.current.sync(true)
    const appV2 = result.current.state.catalog!.apps[0]!
    const second = result.current.uninstallProductSpaceBundle(appV2, true)

    uninstallGates.forEach(release => release())
    await Promise.all([first, second])
    // The single-flight slot belongs to the stable instance: exactly one IPC.
    expect(uninstallDispatched).toBe(1)
  })

  it('keeps live and withdrawn install states separate when the same artifactInstanceId is reissued under a new catalogEntryId', async () => {
    const api = window.electronAPI as any
    // Legal cross-version history: entry-old (artifact-X, v1) was withdrawn
    // and the artifact was REISSUED as entry-new (artifact-X, v2). Both
    // identities share the SAME runtime scope (artifact-X) but must remain
    // separately addressable install states.
    api.productSpaceGetCatalog = async () => ({
      success: true as const,
      notModified: false as const,
      contractVersion: 1,
      catalogRevision: 'reissue-revision',
      productSpaceId: 'organization-a',
      accessMode: 'online' as const,
      entries: [{
        kind: 'app' as const,
        catalogEntryId: 'entry-new',
        artifactInstanceId: 'artifact-X',
        version: { versionId: 'version-2', version: '2.0.0' },
        name: 'Reissued App',
        description: '',
        availability: 'available' as const,
        sources: [{ kind: 'enterprise_import' as const, name: 'Studio A' }],
        permissions: [],
      }],
      withdrawnEntries: [{
        kind: 'app' as const,
        catalogEntryId: 'entry-old',
        artifactInstanceId: 'artifact-X',
        version: { versionId: 'version-1', version: '1.0.0' },
        name: 'Reissued App (old)',
        description: '',
        availability: 'withdrawn' as const,
        sources: [{ kind: 'enterprise_import' as const, name: 'Studio A' }],
        permissions: [],
      }],
    })
    // The retained installation reports through BOTH channels (the runtime
    // scope is the shared artifact instance).
    getProductSpaceInstallStates = mock(async (identities: any[]) =>
      identities.map(identity => ({
        app: identity,
        state: 'installed' as const,
        currentVersion: identity.version as string,
      }))) as never
    getProductSpaceWithdrawnInstallStates = mock(async (identities: any[]) =>
      identities.map(identity => ({
        app: identity,
        state: 'installed' as const,
        currentVersion: identity.version as string,
      })))

    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => {
      expect(result.current.state.catalog?.apps).toHaveLength(1)
    })
    const live = result.current.state.catalog!.apps[0]!
    const withdrawn = result.current.state.catalog!.withdrawnApps?.[0]!

    // Both echoed states COEXIST (no reconciliation wipe).
    await waitFor(() => {
      expect(result.current.getInstallState(live)?.state).toBe('installed')
      expect(result.current.getInstallState(withdrawn)?.state).toBe('installed')
    })
    expect(result.current.getInstallState(live)?.currentVersion).toBe('2.0.0')
    expect(result.current.getInstallState(withdrawn)?.currentVersion).toBe('1.0.0')

    // The withdrawn row keeps its uninstall entry (its own identity).
    await result.current.uninstallProductSpaceBundle(withdrawn, true)
    expect(uninstallProductSpaceBundle).toHaveBeenCalledWith(
      expect.objectContaining({
        catalogEntryId: 'entry-old',
        artifactInstanceId: 'artifact-X',
        versionId: 'version-1',
      }),
      { preserveData: true },
    )
    // ...and the live row uninstalls as its own identity too.
    await result.current.uninstallProductSpaceBundle(live, true)
    expect(uninstallProductSpaceBundle).toHaveBeenCalledWith(
      expect.objectContaining({
        catalogEntryId: 'entry-new',
        artifactInstanceId: 'artifact-X',
        versionId: 'version-2',
      }),
      { preserveData: true },
    )
  })
})


describe('real ProductSpace payload projection through useAppCatalog into the UI', () => {
  function rawEntry(overrides: Record<string, unknown> = {}) {
    return {
      kind: 'app' as const,
      catalogEntryId: 'entry-live',
      artifactInstanceId: 'artifact-live',
      version: { versionId: 'version-live', version: '1.0.0' },
      name: 'Live App',
      description: 'launchable',
      availability: 'available' as const,
      // POO-205 Catalog v2: every app entry carries visibility.
      visibility: 'space' as const,
      sources: [{ kind: 'enterprise_import' as const, name: 'Studio L' }],
      permissions: [],
      ...overrides,
    }
  }

  async function mountCatalog(entries: unknown[], spaceId = 'organization-a', accountId = 'account-a') {
    productSpaceContextState = productSpaceContext(spaceId, accountId)
    const catalogApi = window.electronAPI as unknown as {
      productSpaceGetCatalog: (
        productSpaceId: string,
        knownRevision?: string,
      ) => Promise<unknown>
    }
    catalogApi.productSpaceGetCatalog = async () => ({
      success: true as const,
      notModified: false as const,
      catalogRevision: `rev-${spaceId}-${accountId}`,
      productSpaceId: spaceId,
      accessMode: 'online' as const,
      entries,
    })
    const react = await import('@testing-library/react')
    const { result } = react.renderHook(() => useAppCatalog())
    await react.waitFor(() => {
      if (result.current.state.catalog === null) throw new Error('catalog pending')
    })
    return result
  }

  it('a version_blocked raw entry reaches the blocked badge, reason reveal, and pin gating', async () => {
    const result = await mountCatalog([
      rawEntry(),
      rawEntry({
        catalogEntryId: 'entry-blocked',
        artifactInstanceId: 'artifact-blocked',
        name: 'Blocked App',
        availability: 'blocked',
        unavailableReason: 'version_blocked',
      }),
    ])
    // The production mapper normalizes the blocked raw entry.
    const blockedApp = result.current.state.catalog!.apps.find(
      (app: CatalogApp) => app.catalogEntryId === 'entry-blocked',
    )
    expect(blockedApp).toMatchObject({
      availability: 'unavailable',
      unavailableReason: 'version_blocked',
    })
    // A blocked App can never enter the home pin source (available only).
    expect(
      result.current.state.catalog!.apps.filter(
        (app: CatalogApp) => app.availability === 'available',
      ).map((app: CatalogApp) => app.catalogEntryId),
    ).toEqual(['entry-live'])

    // AllAppsView rendered with the REAL mapped apps and the REAL identity
    // keys from the hook (no test-side algorithm).
    const { AllAppsView } = await import('@/components/tab-browser/AllAppsView')
    const react = await import('@testing-library/react')
    const { createElement } = await import('react')
    const { I18nextProvider } = await import('react-i18next')
    react.render(createElement(
      I18nextProvider,
      { i18n },
      createElement(AllAppsView, {
        spaceName: 'Space',
        spaceKind: 'enterprise',
        apps: result.current.state.catalog!.apps,
        loading: false,
        refreshing: false,
        warningCode: null,
        errorCode: null,
        offline: false,
        restricted: false,
        circleCount: 0,
        pinnedIds: new Set<string>(),
        onPin: () => {},
        getInstallState: () => undefined,
        identityKeyForApp: result.current.uiIdentityKeyForApp,
        onRefresh: () => {},
        onOpen: () => {},
        onUninstall: () => {},
        onBack: () => {},
      }),
    ))
    const blockedKey = result.current.uiIdentityKeyForApp(blockedApp!)
    expect(react.screen.getByText('Blocked')).toBeTruthy()
    const reasonControl = react.screen.getByTestId(`all-apps-reason-${blockedKey}`)
    expect((reasonControl as HTMLElement).getAttribute('aria-expanded')).toBe('false')
    react.fireEvent.click(reasonControl)
    expect(react.screen.getByTestId(`all-apps-reason-text-${blockedKey}`).textContent)
      .toContain('Version blocked')
    expect((reasonControl as HTMLElement).getAttribute('aria-expanded')).toBe('true')
    expect(react.screen.queryByTestId(`all-apps-pin-${blockedKey}`)).toBeNull()
    const liveApp = result.current.state.catalog!.apps.find(
      (app: CatalogApp) => app.catalogEntryId === 'entry-live',
    )
    expect(react.screen.getByTestId(`all-apps-pin-${result.current.uiIdentityKeyForApp(liveApp!)}`))
      .toBeTruthy()
    react.cleanup()
  })

  it('schema-valid same-name Apps stay distinct through real pin/open/uninstall, and the parser rejects duplicates', async () => {
    const { ProductSpaceCatalogResponseSchema } = await import('@polo-ai/shared/product-spaces')
    // Production fixture: SAME NAME with DISTINCT entry AND artifact ids
    // (both collision-relevant axes) — must be ACCEPTED by the real parser.
    // POO-205 Catalog v2: no built_in_app entries anymore (kind is app|skill).
    const schemaValidEntries = [
      rawEntry({
        catalogEntryId: 'entry-alpha',
        artifactInstanceId: 'artifact-alpha',
        version: { versionId: 'version-alpha', version: '1.1.0' },
        name: 'Same Name App',
      }),
      rawEntry({
        catalogEntryId: 'entry-beta',
        artifactInstanceId: 'artifact-beta',
        version: { versionId: 'version-beta', version: '1.2.0' },
        name: 'Same Name App',
      }),
    ]
    const parsed = ProductSpaceCatalogResponseSchema.safeParse({
      contractVersion: 1,
      productSpaceId: 'organization-a',
      catalogRevision: 'rev-schema-valid',
      entries: schemaValidEntries,
    })
    expect(parsed.success).toBe(true)

    // Parser boundary: duplicate catalogEntryId is fail-closed rejected...
    const duplicateEntry = ProductSpaceCatalogResponseSchema.safeParse({
      contractVersion: 1,
      productSpaceId: 'organization-a',
      catalogRevision: 'rev-dup-entry',
      entries: [
        ...schemaValidEntries,
        rawEntry({
          catalogEntryId: 'entry-alpha',
          artifactInstanceId: 'artifact-another',
          version: { versionId: 'version-another', version: '9.0.0' },
          name: 'Same Name App',
        }),
      ],
    })
    expect(duplicateEntry.success).toBe(false)
    // ...and duplicate artifactInstanceId is fail-closed rejected too.
    const duplicateArtifact = ProductSpaceCatalogResponseSchema.safeParse({
      contractVersion: 1,
      productSpaceId: 'organization-a',
      catalogRevision: 'rev-dup-artifact',
      entries: [
        ...schemaValidEntries,
        rawEntry({
          catalogEntryId: 'entry-another',
          artifactInstanceId: 'artifact-alpha',
          version: { versionId: 'version-another', version: '9.0.0' },
          name: 'Same Name App',
        }),
      ],
    })
    expect(duplicateArtifact.success).toBe(false)

    // Drive the schema-valid payload through the real mapper into the UI.
    const result = await mountCatalog(schemaValidEntries)
    const apps: CatalogApp[] = result.current.state.catalog!.apps.filter(
      (app: CatalogApp) => app.catalogEntryId !== 'assistant-entry',
    )
    expect(apps).toHaveLength(2)
    const keys = apps.map(app => result.current.uiIdentityKeyForApp(app))
    expect(new Set(keys).size).toBe(2)

    const { AllAppsView } = await import('@/components/tab-browser/AllAppsView')
    const react = await import('@testing-library/react')
    const { createElement } = await import('react')
    const { I18nextProvider } = await import('react-i18next')
    const onPin = jest.fn()
    const onOpen = jest.fn()
    const onUninstall = jest.fn()
    react.render(createElement(
      I18nextProvider,
      { i18n },
      createElement(AllAppsView, {
        spaceName: 'Space',
        spaceKind: 'enterprise',
        apps: result.current.state.catalog!.apps,
        loading: false,
        refreshing: false,
        warningCode: null,
        errorCode: null,
        offline: false,
        restricted: false,
        circleCount: 0,
        pinnedIds: new Set<string>(),
        onPin,
        getInstallState: (target: CatalogApp) => ({
          app: {
            accountId: 'account-a',
            productSpaceId: 'organization-a',
            catalogRevision: 'rev-e2e',
            catalogEntryId: target.catalogEntryId!,
            artifactInstanceId: target.artifactInstanceId!,
            versionId: target.catalogVersion!.versionId,
            version: target.catalogVersion!.version,
            sources: [{ kind: 'enterprise_import', name: 'Organization A', circleId: null }],
            availability: 'available' as const,
          },
          state: 'installed' as const,
          currentVersion: target.catalogVersion!.version,
        }),
        identityKeyForApp: result.current.uiIdentityKeyForApp,
        onRefresh: () => {},
        onOpen,
        onUninstall,
        onBack: () => {},
      }),
    ))
    expect(react.screen.getAllByTestId('all-apps-row')).toHaveLength(2)
    for (const key of keys) {
      react.fireEvent.click(react.screen.getByTestId(`all-apps-pin-${key}`))
    }
    expect(onPin).toHaveBeenCalledTimes(2)
    const pinnedTargets = new Set(onPin.mock.calls.map((call: any[]) => {
      const app = call[0] as CatalogApp
      return `${app.catalogEntryId}:${app.artifactInstanceId}:${app.catalogVersion?.version}`
    }))
    expect(pinnedTargets).toEqual(new Set([
      'entry-alpha:artifact-alpha:1.1.0',
      'entry-beta:artifact-beta:1.2.0',
    ]))
    for (const app of apps) {
      react.fireEvent.click(react.screen.getByTestId(
        `all-apps-action-${result.current.uiIdentityKeyForApp(app)}`,
      ))
    }
    expect(onOpen.mock.calls.map((call: any[]) => {
      const app = call[0] as CatalogApp
      return `${app.catalogEntryId}:${app.artifactInstanceId}:${app.catalogVersion?.version}`
    }).sort()).toEqual([
      'entry-alpha:artifact-alpha:1.1.0',
      'entry-beta:artifact-beta:1.2.0',
    ])
    // BOTH same-name rows are installed → both uninstallable, complete targets.
    const uninstallButtons = react.screen.getAllByTestId(/^all-apps-uninstall-/)
    expect(uninstallButtons).toHaveLength(2)
    for (const button of uninstallButtons) {
      react.fireEvent.click(button)
    }
    expect(onUninstall.mock.calls.map((call: any[]) => {
      const app = call[0] as CatalogApp
      return `${app.catalogEntryId}:${app.artifactInstanceId}:${app.catalogVersion?.version}`
    }).sort()).toEqual([
      'entry-alpha:artifact-alpha:1.1.0',
      'entry-beta:artifact-beta:1.2.0',
    ])
    react.cleanup()
  })

  it('both account/space contexts render from raw payloads and drive pin/open/uninstall with complete targets', async () => {
    const { AllAppsView } = await import('@/components/tab-browser/AllAppsView')
    const react = await import('@testing-library/react')
    const { createElement } = await import('react')
    const { I18nextProvider } = await import('react-i18next')

    // BOTH collision directions live in EVERY context, with install states
    // bound to that context's account+space.
    const rawEntries = [
      rawEntry({
        catalogEntryId: 'entry-s1',
        name: 'Shared S1',
      }),
      rawEntry({
        catalogEntryId: 'entry-s2',
        name: 'Shared S2',
      }),
      rawEntry({
        catalogEntryId: 'entry-dup',
        artifactInstanceId: 'artifact-old',
        name: 'Dup Old',
        version: { versionId: 'version-old', version: '1.0.0' },
      }),
      rawEntry({
        catalogEntryId: 'entry-dup',
        artifactInstanceId: 'artifact-new',
        name: 'Dup New',
        version: { versionId: 'version-new', version: '2.0.0' },
      }),
    ]

    for (const scope of [
      { accountId: 'account-a', productSpaceId: 'organization-a' },
      { accountId: 'account-b', productSpaceId: 'organization-b' },
    ]) {
      const result = await mountCatalog(rawEntries, scope.productSpaceId, scope.accountId)
      const apps: CatalogApp[] = result.current.state.catalog!.apps
      expect(apps).toHaveLength(4)
      // Production keys from the REAL hook are context-bound.
      const keys = apps.map(app => result.current.uiIdentityKeyForApp(app))
      expect(new Set(keys).size).toBe(4)

      const onPin = jest.fn()
      const onOpen = jest.fn()
      const onUninstall = jest.fn()
      react.render(createElement(
        I18nextProvider,
        { i18n },
        createElement(AllAppsView, {
          spaceName: scope.productSpaceId,
          spaceKind: 'enterprise',
          apps,
          loading: false,
          refreshing: false,
          warningCode: null,
          errorCode: null,
          offline: false,
          restricted: false,
          circleCount: 0,
          pinnedIds: new Set<string>(),
          onPin,
          getInstallState: (target: CatalogApp) => target.artifactInstanceId === 'artifact-old'
            || target.artifactInstanceId === 'artifact-new'
            ? {
              app: {
                accountId: scope.accountId,
                productSpaceId: scope.productSpaceId,
                catalogRevision: 'rev-schema-valid',
                catalogEntryId: target.catalogEntryId!,
                artifactInstanceId: target.artifactInstanceId!,
                versionId: target.catalogVersion!.versionId,
                version: target.catalogVersion!.version,
                sources: [{ kind: 'enterprise_import', name: 'Organization A', circleId: null }],
                availability: 'available' as const,
              },
              state: 'installed' as const,
              currentVersion: target.catalogVersion!.version,
            }
            : undefined,
          identityKeyForApp: result.current.uiIdentityKeyForApp,
          onRefresh: () => {},
          onOpen,
          onUninstall,
          onBack: () => {},
        }),
      ))

      // Pin: every row pinnable through its own production key, target carries
      // the COMPLETE identity.
      for (const key of keys) {
        react.fireEvent.click(react.screen.getByTestId(`all-apps-pin-${key}`))
      }
      expect(onPin).toHaveBeenCalledTimes(4)
      for (const call of onPin.mock.calls) {
        const app = call[0] as CatalogApp
        expect(app.organizationId).toBe(scope.productSpaceId)
        expect(app.catalogEntryId).toBeTruthy()
        expect(app.artifactInstanceId).toBeTruthy()
        expect(app.catalogVersion?.versionId).toBeTruthy()
        expect(app.catalogVersion?.version).toBeTruthy()
      }
      expect(new Set(onPin.mock.calls.map((call: any[]) => {
        const app = call[0] as CatalogApp
        return `${app.catalogEntryId}:${app.artifactInstanceId}`
      })).size).toBe(4)

      // Open: each row's action targets exactly its own identity.
      for (const app of apps) {
        react.fireEvent.click(react.screen.getByTestId(
          `all-apps-action-${result.current.uiIdentityKeyForApp(app)}`,
        ))
      }
      expect(onOpen).toHaveBeenCalledTimes(4)
      const opened = onOpen.mock.calls.map((call: any[]) => {
        const app = call[0] as CatalogApp
        return `${app.catalogEntryId}:${app.artifactInstanceId}:${app.catalogVersion?.version}`
      }).sort()
      expect(opened).toEqual([
        'entry-dup:artifact-new:2.0.0',
        'entry-dup:artifact-old:1.0.0',
        'entry-s1:artifact-live:1.0.0',
        'entry-s2:artifact-live:1.0.0',
      ])

      // Uninstall: BOTH collision directions are installed in this context,
      // each uninstall targeting its complete distinct identity.
      const uninstallButtons = react.screen.getAllByTestId(/^all-apps-uninstall-/)
      expect(uninstallButtons).toHaveLength(2)
      react.fireEvent.click(uninstallButtons[0]!)
      react.fireEvent.click(uninstallButtons[1]!)
      expect(onUninstall).toHaveBeenCalledTimes(2)
      const uninstalled = onUninstall.mock.calls.map((call: any[]) => {
        const app = call[0] as CatalogApp
        return `${app.catalogEntryId}:${app.artifactInstanceId}:${app.catalogVersion?.version}`
      }).sort()
      expect(uninstalled).toEqual([
        'entry-dup:artifact-new:2.0.0',
        'entry-dup:artifact-old:1.0.0',
      ])
      // The context binding of the install states is the rendering scope.
      const installedArtifacts = apps
        .filter(app => app.artifactInstanceId === 'artifact-old'
          || app.artifactInstanceId === 'artifact-new')
        .map(app => result.current.uiIdentityKeyForApp(app))
      expect(new Set(installedArtifacts).size).toBe(2)

      react.cleanup()
      cleanup()
      // The two contexts' production keys never collide with each other.
      if (scope.accountId === 'account-a') {
        (globalThis as Record<string, unknown>).__spaceAKeys = keys
      } else {
        const spaceAKeys = (globalThis as Record<string, unknown>).__spaceAKeys as string[]
        for (const key of keys) {
          expect(spaceAKeys).not.toContain(key)
        }
      }
    }
  })
})

const { HomePage } = await import('@/components/tab-browser/HomePage')

describe('raw Catalog payload drives the production Home open/uninstall paths', () => {

  function rawEntry(overrides: Record<string, unknown> = {}) {
    return {
      kind: 'app' as const,
      catalogEntryId: 'entry-live',
      artifactInstanceId: 'artifact-live',
      version: { versionId: 'version-live', version: '1.0.0' },
      name: 'Live App',
      description: 'launchable',
      availability: 'available' as const,
      // POO-205 Catalog v2: every app entry carries visibility.
      visibility: 'space' as const,
      sources: [{ kind: 'enterprise_import' as const, name: 'Studio L' }],
      permissions: [],
      ...overrides,
    }
  }

  const scopeA = { accountId: 'account-a', productSpaceId: 'organization-a' }

  function wireElectronApi(options: {
    entries: Array<Record<string, unknown>>
    resolveLaunch?: (productSpaceId: string, catalogEntryId: string) => unknown
  }) {
    let saveCalls: Array<{ key: string; apps: Array<{ id: string; addedAt: number }> }> = []
    let resolveCalls: Array<{ productSpaceId: string; catalogEntryId: string }> = []
    let uninstallCalls: Array<{ identity: Record<string, unknown>; options: { preserveData: boolean } }> = []
    // Layer the test-specific RPCs on TOP of the full beforeEach electronAPI
    // stub, so every runtime channel the hook touches stays functional.
    const base = (window.electronAPI ?? {}) as Record<string, any>
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        ...base,
        localApps: {
          ...base.localApps,
          uninstallProductSpaceBundle: async (identity: any, opts: { preserveData: boolean }) => {
            uninstallCalls.push({ identity, options: opts })
          },
        },
        getHomeQuickAccess: async () => [],
        setHomeQuickAccess: async (key: string, apps: Array<{ id: string; addedAt: number }>) => {
          saveCalls.push({ key, apps })
          return apps
        },
        productSpaceResolveLaunch: (productSpaceId: string, catalogEntryId: string) => {
          resolveCalls.push({ productSpaceId, catalogEntryId })
          const launch = options.resolveLaunch?.(productSpaceId, catalogEntryId)
          return launch ?? { success: false as const, errorCode: 'SERVER_ERROR', message: 'not configured' }
        },
        productSpaceGetCatalog: (productSpaceId: string) => ({
          success: true as const,
          notModified: false as const,
          catalogRevision: 'rev-e2e',
          productSpaceId,
          accessMode: 'online' as const,
          entries: options.entries,
        }),
        adminGetStatus: async () => ({ loggedIn: false }),
      },
    })
    return {
      saveCalls,
      resolveCalls,
      uninstallCalls,
      setInstalled(_artifacts: string[]) {
        getProductSpaceInstallStates = async (identities: any[]) =>
          identities.map(identity => ({
            app: identity,
            state: (identity.artifactInstanceId === 'artifact-alpha'
              || identity.artifactInstanceId === 'artifact-beta')
              ? ('installed' as const)
              : ('not_installed' as const),
            currentVersion: identity.version as string,
          }))
      },
    }
  }

  it('R8 renderer consumes cloneable install recovery instead of reporting stale context', async () => {
    wireElectronApi({ entries: [rawEntry()] })
    const denial = { kind: 'circle_entitlement_required', error: { code: 'CIRCLE_ENTITLEMENT_REQUIRED', message: 'Refresh memberships', details: { reason: 'unknown', recovery: 'refresh_membership' } } }
    window.electronAPI.localApps.installProductSpaceBundle = async () => JSON.parse(JSON.stringify(denial))
    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => expect(result.current.state.catalog?.apps).toHaveLength(1))
    await act(async () => { await expect(result.current.installProductSpaceBundle(result.current.state.catalog!.apps[0]!)).rejects.toMatchObject({ code: denial.error.code, details: denial.error.details }) })
    expect(result.current.state.accessMode).toBe('online')
  })

  it('R7 artifact404 only marks that entry unavailable, keeps the space online and refresh recovers it', async () => {
    const entries = [rawEntry(), rawEntry({ catalogEntryId: 'neighbor', artifactInstanceId: 'neighbor-artifact' })]
    wireElectronApi({ entries, resolveLaunch: () => ({ success: false, errorCode: 'NOT_FOUND', status: 404, message: 'missing artifact' }) })
    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => expect(result.current.state.catalog?.apps).toHaveLength(2))
    const target = result.current.state.catalog!.apps[0]!
    await act(async () => { await expect(result.current.resolveLaunch(target)).rejects.toMatchObject({ code: 'NOT_FOUND' }) })
    expect(result.current.state.accessMode).toBe('online')
    expect(result.current.state.catalog!.apps.map(app => app.availability)).toEqual(['unavailable', 'available'])
    await act(async () => { await result.current.sync(true) })
    expect(result.current.state.catalog!.apps.map(app => app.availability)).toEqual(['available', 'available'])
  })

  it('R7 a late artifact404 cannot poison a newer same-scope successful catalog', async () => {
    const delayed = deferred<any>()
    wireElectronApi({ entries: [rawEntry()], resolveLaunch: () => delayed.promise })
    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => expect(result.current.state.catalog?.apps).toHaveLength(1))
    const target = result.current.state.catalog!.apps[0]!
    let pending!: Promise<unknown>
    act(() => { pending = result.current.resolveLaunch(target) })
    await act(async () => { await result.current.sync(true) })
    await act(async () => { delayed.resolve({ success: false, errorCode: 'NOT_FOUND', message: 'old missing artifact' }); await expect(pending).rejects.toMatchObject({ code: 'NOT_FOUND' }) })
    expect(result.current.state.catalog!.apps[0]!.availability).toBe('available')
  })

  it('pin, open and uninstall carry the complete identity through the REAL persistence, resolve-launch and uninstall RPCs (both collision directions)', async () => {
    const react = await import('@testing-library/react')
    const { createElement } = await import('react')
    const { I18nextProvider } = await import('react-i18next')

    // Schema-valid production fixture (ProductSpaceCatalogResponseSchema):
    // same NAME with DISTINCT entry + artifact ids across BOTH collision
    // axes; validated by the real parser boundary. POO-205 Catalog v2: no
    // built_in_app entries anymore (kind is app|skill).
    const { ProductSpaceCatalogResponseSchema } = await import('@polo-ai/shared/product-spaces')
    const entries = [
      rawEntry({
        catalogEntryId: 'entry-alpha',
        artifactInstanceId: 'artifact-alpha',
        version: { versionId: 'version-alpha', version: '1.1.0' },
        name: 'Same Name App',
      }),
      rawEntry({
        catalogEntryId: 'entry-beta',
        artifactInstanceId: 'artifact-beta',
        version: { versionId: 'version-beta', version: '1.2.0' },
        name: 'Same Name App',
      }),
    ]
    expect(ProductSpaceCatalogResponseSchema.safeParse({
      contractVersion: 1,
      productSpaceId: scopeA.productSpaceId,
      catalogRevision: 'rev-e2e',
      entries,
    }).success).toBe(true)

    // POO-538 (Q11-A) re-route: the uninstall leg flips this impl to the
    // entry-level 404 so both rows land in the unavailable section — the
    // ONLY surface that still carries the uninstall (「删除本机份」) outlet.
    let resolveLaunchImpl: (productSpaceId: string, catalogEntryId: string) => unknown
    resolveLaunchImpl = (productSpaceId, catalogEntryId) => {
      const appEntry = entries.find(
        candidate => candidate.catalogEntryId === catalogEntryId,
      ) as { artifactInstanceId: string; version: { versionId: string; version: string } }
      return {
        success: true as const,
        launch: {
          contractVersion: 1,
          productSpaceId,
          catalogEntryId,
          resolvedAt: '2099-01-01T00:00:00.000Z',
          expiresAt: '2099-01-01T00:10:00.000Z',
          subject: {
            kind: 'artifact_instance',
            artifactType: 'app',
            artifactInstanceId: appEntry.artifactInstanceId,
            versionId: appEntry.version.versionId,
            version: appEntry.version.version,
          },
          payer: { kind: 'personal', accountId: scopeA.accountId },
          delivery: { kind: 'web_url', url: 'https://launched.example.com', launchToken: 't' },
        },
      }
    }
    const api = wireElectronApi({
      entries,
      resolveLaunch: (productSpaceId, catalogEntryId) => resolveLaunchImpl(productSpaceId, catalogEntryId),
    })
    api.setInstalled(['artifact-alpha', 'artifact-beta'])
    getProductSpaceWithdrawnInstallStates = mock(async (identities: any[]) =>
      identities.map(identity => ({ app: identity, state: 'not_installed' as const })))

    // H3 mount contract: HomePage consumes the catalog through the App-level
    // MemberCatalogProvider, which here runs its own instance of the REAL
    // hook under test (the committed space comes from the mocked
    // useOptionalProductSpaceContext above).
    const { MemberCatalogProvider } = await import('@/context/MemberCatalogContext')
    const view = react.render(createElement(
      I18nextProvider,
      { i18n },
      createElement(MemberCatalogProvider, null, createElement(HomePage)),
    ))
    // The REAL hook syncs on mount; wait for the mapped catalog.
    // POO-205 Catalog v2: the fixed Polo card is retired from Home — the
    // strip header is the always-present mount marker instead. POO-430 U4:
    // the complete directory (rows + 我的应用 partition) renders inside the
    // EXPANDED view — expand once the hydrated row grows the「全部应用」
    // link.
    await waitFor(() => {
      expect(within(view.container).getByTestId('home-apps-title')).toBeTruthy()
    })
    await waitFor(() => {
      if (within(view.container).queryByTestId('home-apps-open-all')) return true
      throw new Error('open-all link pending')
    })
    react.fireEvent.click(within(view.container).getByTestId('home-apps-open-all'))
    // POO-538 (D6): the 我做的应用 partition lists ONLY unpublished
    // self-made rows — this space has none, so the partition is legitimately
    // absent and the expanded grid's directory cards are the ready marker.
    await waitFor(() => {
      if (view.container.querySelectorAll('[data-testid="home-directory-app"]').length >= 2) {
        return true
      }
      throw new Error('directory rows pending')
    })

    // ---- OPEN through the production resolve-launch RPC ----
    // Pin the subject mapping in CARD ORDER (first resolve per entry wins).
    let resolveDupCursor = 0
    const resolveSeenEntryByCatalogEntryId = new Map<string, Record<string, unknown>>()
    const resolveEntryByCatalogEntryId = (catalogEntryId: string): Record<string, unknown> => {
      const seen = resolveSeenEntryByCatalogEntryId.get(catalogEntryId)
      if (seen) return seen
      const candidates = entries.filter(candidate => candidate.catalogEntryId === catalogEntryId)
      const entry = candidates.length > 1
        ? candidates[resolveDupCursor % candidates.length]!
        : candidates[0]!
      if (candidates.length > 1) resolveDupCursor += 1
      resolveSeenEntryByCatalogEntryId.set(catalogEntryId, entry)
      return entry
    }
    // A background install-state refresh may advance the hook generation
    // mid-open (fail-closed stale-context): keep clicking the still-
    // unpublished rows until every distinct subject has been published.
    const publishedSubjectSet = () => new Set(launchHandoffPublish.mock.calls.map((call: any[]) => {
      const launch = call[1] as { subject: { artifactInstanceId: string; versionId: string; version: string } }
      return `${launch.subject.artifactInstanceId}:${launch.subject.versionId}:${launch.subject.version}`
    }))
    // Production semantics: the schema guarantees unique entry AND artifact
    // ids, so resolve-by-entry is unambiguous — each card's publish subject
    // is its own artifact+version.
    // Bounded, event-driven retry: each round clicks a live card and then
    // waits for the NEXT resolve-launch RPC (a real observable barrier)
    // before re-evaluating the published-subject coverage.
    const resolvesBefore = api.resolveCalls.length
    for (let round = 0; round < 8 && publishedSubjectSet().size < 2; round++) {
      const before = api.resolveCalls.length
      const liveCards = Array.from(
        view.container.querySelectorAll('[data-testid="home-directory-app"]'),
      )
      const target = liveCards[round % Math.max(1, liveCards.length)]
      if (!target) break
      fireEvent.click(target)
      await waitFor(() => {
        if (api.resolveCalls.length <= before) return undefined
        return true
      })
    }
    void resolvesBefore
    // Every entry (all three catalogEntryIds) went through the REAL
    // resolve-launch RPC.
    expect(api.resolveCalls.length).toBeGreaterThanOrEqual(2)
    expect(api.resolveCalls.every(call => call.productSpaceId === scopeA.productSpaceId)).toBe(true)
    expect(new Set(api.resolveCalls.map(call => call.catalogEntryId))).toEqual(new Set([
      'entry-alpha', 'entry-beta',
    ]))
    // The launch handoff carries the account + full subject identity
    // (artifactInstanceId + versionId + version) for every opened row.
    expect(launchHandoffPublish.mock.calls.length).toBeGreaterThanOrEqual(2)
    const publishedAccounts = new Set(launchHandoffPublish.mock.calls.map((call: any[]) => call[0]))
    expect(publishedAccounts).toEqual(new Set([scopeA.accountId]))
    const publishedSubjects = new Set(launchHandoffPublish.mock.calls.map((call: any[]) => {
      const launch = call[1] as { subject: { artifactInstanceId: string; versionId: string; version: string } }
      return `${launch.subject.artifactInstanceId}:${launch.subject.versionId}:${launch.subject.version}`
    }))
    expect(publishedSubjects).toEqual(new Set([
      'artifact-alpha:version-alpha:1.1.0',
      'artifact-beta:version-beta:1.2.0',
    ]))

    // ---- UNINSTALL through the production uninstall RPC (both collision
    // directions) ----
    // POO-538 (Q11-A): an installed + openable card carries NO uninstall
    // outlet anymore — the only page-level uninstall surface is the
    // unavailable section's 「删除本机份」 row outlet. Mark BOTH rows
    // unavailable through the production artifact-404 path (R7 semantics:
    // the entry-level refusal keeps the space online), then drive the
    // outlets the same way a member would.
    resolveLaunchImpl = () => ({
      success: false as const,
      errorCode: 'NOT_FOUND',
      status: 404,
      message: 'marked unavailable for the uninstall leg',
    })
    for (let round = 0; round < 4; round++) {
      if (view.container.querySelectorAll('[data-testid^="home-apps-unavailable-remove-"]').length >= 2) break
      const card = view.container.querySelectorAll('[data-testid="home-directory-app"]')[0]
      if (!card) break
      fireEvent.click(card)
      await waitFor(() => {
        if (view.container.querySelectorAll('[data-testid^="home-apps-unavailable-remove-"]').length < round + 1) {
          throw new Error('unavailable outlet pending')
        }
      }, { timeout: 2000 })
    }
    const uninstallButtons = Array.from(
      view.container.querySelectorAll('[data-testid^="home-apps-unavailable-remove-"]'),
    )
    expect(uninstallButtons).toHaveLength(2)
    for (let index = 0; index < uninstallButtons.length; index++) {
      fireEvent.click(uninstallButtons[index]!)
      // The confirm dialog's destructive action carries the 「删除本机份」
      // copy (the retired 卸载/移除 words never render).
      const confirm = await waitFor(() => {
        const dialog = document.querySelector('[role="dialog"]')
        const buttons = dialog ? Array.from(dialog.querySelectorAll('button')) : []
        const target = buttons.find(candidate => candidate.textContent === i18n.t('home.apps.removeLocalCopy'))
        if (!target) throw new Error('confirm pending')
        return target
      })
      fireEvent.click(confirm)
      await waitFor(() => {
        if (api.uninstallCalls.length <= index) throw new Error('uninstall rpc pending')
      }, { timeout: 2000 })
    }
    await waitFor(() => {
      if (api.uninstallCalls.length < 2) throw new Error('uninstall pending')
    })
    expect(api.uninstallCalls).toHaveLength(2)
    const uninstalledKeys = new Set(api.uninstallCalls.map(call => JSON.stringify([
      call.identity.accountId,
      call.identity.productSpaceId,
      call.identity.catalogEntryId,
      call.identity.artifactInstanceId,
      call.identity.versionId,
      call.identity.version,
    ])))
    expect(uninstalledKeys.size).toBe(2)
    for (const call of api.uninstallCalls) {
      expect(call.identity.accountId).toBe(scopeA.accountId)
      expect(call.identity.productSpaceId).toBe(scopeA.productSpaceId)
      expect(call.options.preserveData).toBe(true)
    }
    const uninstalledPairs = api.uninstallCalls.map(call =>
      `${call.identity.catalogEntryId}:${call.identity.artifactInstanceId}:${call.identity.version}`).sort()
    expect(uninstalledPairs).toEqual([
      'entry-alpha:artifact-alpha:1.1.0',
      'entry-beta:artifact-beta:1.2.0',
    ])

    view.unmount()
  })
})


describe('R3FIX initial Catalog failure classification', () => {
  for (const thrown of [false, true]) {
    it(`uncached 503 is a load error, supports explicit retry, and never starts an App (thrown=${thrown})`, async () => {
      syncCatalog = mock(async () => {
        if (thrown) throw new Error('service unavailable')
        return { success: false as const, errorCode: 'SERVER_ERROR', message: 'unavailable', status: 503 }
      })
      const { result } = renderHook(() => useAppCatalog())
      await waitFor(() => expect(result.current.state.loading).toBe(false))
      expect(result.current.state.catalog).toBeNull()
      expect(result.current.state.accessMode).toBeNull()
      expect(result.current.state.errorCode).not.toBeNull()
      syncCatalog = mock(async id => syncResult(id, 'recovered'))
      await act(async () => { await result.current.sync(true) })
      expect(result.current.state.catalog).not.toBeNull()
      expect(result.current.state.errorCode).toBeNull()
      expect(startLocalApp).not.toHaveBeenCalled()
    })
  }
})

describe('R5FIX-04 denied Catalog recovery ordering', () => {
  it('holds denied projection until trusted Main recovery acknowledges the stop and commit', async () => {
    const { result } = renderHook(() => useAppCatalog())
    await waitFor(() => expect(result.current.state.loading).toBe(false))
    const api = window.electronAPI
    const healthy = api.productSpaceGetCatalog
    api.productSpaceGetCatalog = async () => ({ success: false, errorCode: 'FORBIDDEN', status: 403, message: 'fixture denial' })
    await act(async () => { await result.current.sync(true) })
    expect(result.current.state.accessMode).toBe('denied')
    let release!: (ok: boolean) => void
    let recoveries = 0
    productSpaceContextState.onRecoverActiveProductSpace = () => {
      recoveries++
      return new Promise<boolean>(resolve => { release = resolve })
    }
    api.productSpaceGetCatalog = healthy
    let pending!: Promise<void>
    act(() => { pending = result.current.sync(true) })
    await waitFor(() => expect(recoveries).toBe(1))
    expect(result.current.state.accessMode).toBe('denied')
    await act(async () => { release(true); await pending })
    expect(result.current.state.accessMode).toBe('online')
  })
})

it('R5FIX-04 retries a failed recovery after an initial no-cache denial', async () => {
  const api = window.electronAPI
  const healthy = api.productSpaceGetCatalog
  api.productSpaceGetCatalog = async () => ({ success: false, errorCode: 'FORBIDDEN', status: 403, message: 'fixture denial' })
  const { result } = renderHook(() => useAppCatalog())
  await waitFor(() => expect(result.current.state.accessMode).toBe('denied'))
  expect(result.current.state.catalog).toBeNull()
  let recoveries = 0
  productSpaceContextState.onRecoverActiveProductSpace = async () => { recoveries++; return false }
  api.productSpaceGetCatalog = healthy
  await act(async () => { await result.current.sync(true) })
  expect(recoveries).toBe(1)
  expect(result.current.state.accessMode).toBe('denied')
  expect(result.current.state.errorCode).toBe('PRODUCT_SPACE_CONTEXT_REQUIRED')
  productSpaceContextState.onRecoverActiveProductSpace = async () => { recoveries++; return true }
  await act(async () => { await result.current.sync(true) })
  expect(recoveries).toBe(2)
  expect(result.current.state.accessMode).toBe('online')
})
