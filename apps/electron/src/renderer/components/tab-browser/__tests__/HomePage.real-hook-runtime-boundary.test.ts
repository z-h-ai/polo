import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type {
  CatalogLocalAppScope,
  LocalAppBatchStatusRequest,
  LocalAppRuntimeStatus,
} from '@polo-ai/shared/protocol'
import type {
  ElectronAPI,
  ProductSpaceAppInstallState,
  ProductSpaceAppIdentity,
} from '../../../../shared/types'
import {
  BUILTIN_APP_DEFINITIONS,
} from '../../../../shared/tab-browser-types'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))


// Register only when no window exists yet (shared bun test process): another
// test file may have registered Happy DOM first — see
// TopBar.registry-poller.test.ts for the same shared-process pattern.
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

// The runtime-status spies are typed from the REAL Electron API members —
// the production contracts `ElectronAPI['localApps']['getRuntimeStatuses']`
// and `ElectronAPI['localApps']['getRuntimeStatus']` — so a signature drift
// or an `any`-erased stub can never mask a boundary breach. BOTH the plural
// and the singular member are counted: neither may be an uncounted stub.
type GetRuntimeStatuses = ElectronAPI['localApps']['getRuntimeStatuses']
type GetRuntimeStatus = ElectronAPI['localApps']['getRuntimeStatus']
let runtimeStatusesCalls = 0
let runtimeStatusCalls = 0
const getRuntimeStatusesSpy: GetRuntimeStatuses = (request: LocalAppBatchStatusRequest) => {
  runtimeStatusesCalls += 1
  void request
  return Promise.resolve<LocalAppRuntimeStatus[]>([])
}
const getRuntimeStatusSpy: GetRuntimeStatus = (scope: CatalogLocalAppScope) => {
  runtimeStatusCalls += 1
  void scope
  return Promise.resolve<LocalAppRuntimeStatus>({
    appId: scope.catalogAppId,
    scope,
    status: 'not_installed',
  })
}

const openApp = jest.fn()
const adminGetStatus = jest.fn(async () => ({
  expiresAt: Date.now() + 3_600_000,
  userId: 'account-a',
  username: 'account-a',
}))
const openUrl = jest.fn()

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(resolvePromise => { resolve = resolvePromise })
  return { promise, resolve }
}

// Explicit barriers: the gated catalog response and the gated install-state
// IPC make hydration deterministic (event-driven, never elapsed-time waits).
let releaseCatalog!: (response: unknown) => void
let releaseInstallStates!: (states: ProductSpaceAppInstallState[]) => void
let lastInstallStatesRequest: ProductSpaceAppIdentity[] | null = null

function rawCatalogResponse() {
  return {
    success: true as const,
    notModified: false as const,
    catalogRevision: 'rev-real-hook-boundary',
    productSpaceId: 'organization-a',
    accessMode: 'online' as const,
    entries: [{
      kind: 'app' as const,
      catalogEntryId: 'catalog-entry-real',
      artifactInstanceId: 'artifact-instance-real',
      version: { versionId: 'version-real', version: '1.2.3' },
      name: 'Real Hook Boundary App',
      description: '',
      availability: 'available' as const,
      sources: [{ kind: 'enterprise_import' as const, name: 'Organization A' }],
      permissions: ['camera'],
    }],
    withdrawnEntries: [],
  }
}

beforeEach(() => {
  runtimeStatusesCalls = 0
  runtimeStatusCalls = 0
  openApp.mockClear()
  adminGetStatus.mockClear()
  openUrl.mockClear()
  lastInstallStatesRequest = null
  const catalogGate = deferred<unknown>()
  releaseCatalog = catalogGate.resolve
  const installStatesGate = deferred<ProductSpaceAppInstallState[]>()
  releaseInstallStates = installStatesGate.resolve

  const localAppsApi: Partial<ElectronAPI['localApps']> = {
    getHostInfo: async () => ({ platform: 'darwin' as const, arch: 'arm64' as const }),
    // The production hook compares the echoed identity against its own
    // sealed identity verbatim — echoing `app` unchanged is REQUIRED.
    getProductSpaceInstallStates: (apps: ProductSpaceAppIdentity[]) => {
      lastInstallStatesRequest = apps
      return installStatesGate.promise.then(() => apps.map(app => ({
        app,
        state: 'installed' as const,
        currentVersion: '1.2.3',
      })))
    },
    getProductSpaceWithdrawnInstallStates: async (
      apps: ProductSpaceAppIdentity[],
    ): Promise<ProductSpaceAppInstallState[]> => apps.map(app => ({
      app,
      state: 'not_installed' as const,
    })),
    getRuntimeStatuses: getRuntimeStatusesSpy,
    getRuntimeStatus: getRuntimeStatusSpy,
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getHomeQuickAccess: async () => [],
      setHomeQuickAccess: async (_contextKey: string, apps: unknown[]) => apps,
      adminGetStatus,
      openUrl,
      productSpaceGetCatalog: () => catalogGate.promise,
      localApps: localAppsApi,
    },
  })
  return i18n.changeLanguage('en')
})

afterEach(() => {
  cleanup()
})

mock.module('@/context/TabShellContext', () => ({
  useTabShell: () => ({
    installedApps: [...BUILTIN_APP_DEFINITIONS],
    openApp,
    removeApp: async () => {},
  }),
}))

mock.module('@/lib/product-space-app-launch-handoff', () => ({
  createProductSpaceLaunchHandoffStore: () => ({
    publish: () => ({ handoffId: 'test-handoff' }),
    take: () => null,
    onLaunch: () => () => {},
    commitContext: () => {},
    dispose: () => {},
  }),
}))

mock.module('sonner', () => ({
  toast: {
    error: () => {},
    success: () => {},
  },
}))

const {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} = await import('@testing-library/react')
const { HomePage } = await import('../HomePage')
// POO-205 C12: the 我的应用 partition gates on the hook's committed scope,
// whose workspace leg comes from the REAL AppShellContext — mount the REAL
// provider with a minimal shell value (same fixture pattern as
// HomePage.projects.interaction.isolated.ts). The electronAPI stub below has
// no `myAppsList` member, so the real hook idles honestly (empty, no error).
const { AppShellProvider } = await import('@/context/AppShellContext')

describe('HomePage × production useAppCatalog runtime boundary (POO-43 / POO-47)', () => {
  it('mounts Home on the REAL useAppCatalog hook and never issues localApps.getRuntimeStatuses', async () => {
    const contextValue = {
      accountId: 'account-a',
      activeProductSpaceId: 'organization-a',
      activeProductSpace: { id: 'organization-a', kind: 'enterprise', name: 'Organization A' },
      productSpaces: [],
      allProductSpaces: [],
      personalProductSpaceId: 'organization-a',
      productSpaceContextKey: 'account-a|organization-a',
      contextVersion: 7,
      pendingSwitch: null,
      onSelectProductSpace: () => {},
      onConfirmStopAndSwitch: () => {},
      onRetryFailedStops: () => {},
      onRetryTargetLoad: () => {},
      onCancelSwitch: () => {},
      onDismissTargetAccessLost: () => {},
      onStopSwitchExecution: () => {},
    }
    // H3 mount contract: HomePage consumes the catalog through the App-level
    // MemberCatalogProvider, which runs its own instance of the REAL hook.
    const { MemberCatalogProvider } = await import('@/context/MemberCatalogContext')
    const tree = createElement(
      ProductSpaceProvider,
      {
        value: contextValue as never,
        children: createElement(
          I18nextProvider,
          { i18n },
          createElement(MemberCatalogProvider, null, createElement(
            AppShellProvider,
            {
              value: {
                activeWorkspaceId: 'workspace-real-hook',
                workspaces: [{ id: 'workspace-real-hook' }],
              } as never,
              // AppShellProvider's props type requires `children`; passing it
              // inside props (same shape as the ProductSpaceProvider leg above)
              // keeps createElement's overload happy.
              children: createElement(HomePage),
            },
          )),
        ),
      },
    )

    render(tree)
    // Home rendered on the production hook (POO-205: the app region mounts
    // instead of the retired Polo assistant card; POO-430 U5: while the
    // gated catalog read is still in flight the app region's face is the
    // SHARED loading tile — the strip header stays out over an unverified
    // directory — and the 我的应用 partition is expanded-view content,
    // asserted after the catalog hydration + expansion below).
    await waitFor(() => {
      if (!screen.getByTestId('home-directory-loading')) throw new Error('Home not mounted')
    })
    // Zero runtime-status IPC so far (mount + activation).
    expectRuntimeBoundaryIntact()

    // Explicit CATALOG barrier: release the gated real productSpaceGetCatalog
    // response and wait until the production hook hydrated the page — since
    // H3 the home IS the complete directory; POO-430 U4 mounts it expanded
    // (「全部应用」appears once the hydrated row exists).
    releaseCatalog!(rawCatalogResponse())
    await waitFor(() => {
      if (!screen.getByTestId('home-apps-open-all')) throw new Error('open-all link pending')
    })
    fireEvent.click(screen.getByTestId('home-apps-open-all'))
    await waitFor(() => {
      if (!screen.getByTestId('home-directory-app')) throw new Error('catalog not hydrated')
    })
    // POO-538 (M-04): the 我做的应用 section renders only with content or a
    // phase face — this scenario holds no member rows, so the section is
    // absent (its presence-with-rows shape is covered by the partition
    // suites).
    if (screen.queryByTestId('home-my-apps')) throw new Error('empty my-apps section should stay hidden')
    expectRuntimeBoundaryIntact()

    // The directory row's identity comes from the REAL mapper's stable UI
    // identity tuple (never the display name).
    expect(screen.getByTestId('home-directory-app').getAttribute('data-identity-key'))
      .toBe(JSON.stringify([
        'catalog-app-identity',
        'account-a',
        'organization-a',
        'catalog-entry-real',
        'artifact-instance-real',
      ]))

    // Explicit INSTALL-STATE barrier: the production hook issued the
    // install-state IPC with a sealed identity, the gated IPC resolves.
    // (The H3 home card is a work card, not an install-state surface — the
    // reconciled states flow through the hook, the label lives in the
    // withdrawn/uninstall management UI.)
    await waitFor(() => {
      if (lastInstallStatesRequest !== null) return undefined
      throw new Error('install-state IPC not requested')
    })
    expect((lastInstallStatesRequest as ProductSpaceAppIdentity[]).length).toBe(1)
    expect((lastInstallStatesRequest as ProductSpaceAppIdentity[])[0]!.sources).toEqual([
      { kind: 'enterprise_import', name: 'Organization A', circleId: null },
    ])
    expect((lastInstallStatesRequest as ProductSpaceAppIdentity[])[0]!.availability).toBe('available')
    releaseInstallStates!([])
    await act(async () => {})
    expectRuntimeBoundaryIntact()

    // Interaction: the view toggle (collapse → re-expand → the directory
    // vacuum via a search that matches nothing would need the >9 toolbar, so
    // the no-match face is exercised through collapse instead) — the point
    // here is that page interactions never trip the runtime boundary.
    fireEvent.click(screen.getByTestId('home-apps-collapse'))
    await waitFor(() => {
      if (!screen.getByTestId('home-apps-strip')) throw new Error('strip pending')
    })
    fireEvent.click(screen.getByTestId('home-apps-open-all'))
    await waitFor(() => {
      if (!screen.getByTestId('home-directory-app')) throw new Error('row lost by toggle')
    })

    // THE BOUNDARY, asserted at EVERY stage: NEITHER production
    // runtime-status IPC member (plural batch NOR singular per-scope) was
    // ever called through any render, barrier or interaction, and no
    // running badge exists.
    expectRuntimeBoundaryIntact()
    expect(screen.queryByText('Running')).toBeNull()
  })
})

function expectRuntimeBoundaryIntact(): void {
  expect(runtimeStatusesCalls).toBe(0)
  expect(runtimeStatusCalls).toBe(0)
}
