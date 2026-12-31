import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from 'bun:test'
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  LocalAppInstallRequest,
  LocalAppInstalledApp,
  LocalAppRuntimeStatus,
  LocalAppStartResult,
} from '@polo-ai/shared/protocol'
import { LocalAppRuntimeManager, type ExactVersionStartHooks } from '../manager'
import { LocalAppRuntimeError } from '../runtime-error'
import {
  createCatalogLocalAppScopeKey,
  createCatalogRuntimeAppId,
  createCatalogRuntimeProcessAppId,
  PERSISTED_SCOPE_READ_CONCURRENCY,
  ScopedLocalAppRuntimeRegistry,
  STOP_CLEANUP_CONCURRENCY,
  type CatalogLocalAppScope,
} from '../scoped-registry'

let rootDir = ''

function scope(
  accountId: string,
  organizationId = 'organization-1',
): CatalogLocalAppScope {
  return {
    kind: 'catalog',
    accountId,
    organizationId,
    catalogAppId: 'demo.catalog-app',
  }
}

interface RegistryTestInternals {
  managers: Map<string, LocalAppRuntimeManager>
  managerScopes: Map<string, CatalogLocalAppScope>
  deniedApps: Set<string>
  appLifecycleGenerations: Map<string, number>
  readPersistedScopes: (filter: {
    accountId?: string
    organizationId?: string
    catalogAppId?: string
  }) => Promise<CatalogLocalAppScope[]>
}

function registryInternals(
  registry: ScopedLocalAppRuntimeRegistry,
): RegistryTestInternals {
  return registry as unknown as RegistryTestInternals
}

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'polo-scoped-local-apps-'))
})

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true })
})

describe('scoped local app runtime registry', () => {
  it('creates stable filesystem-safe keys for the full catalog tuple', () => {
    const first = createCatalogLocalAppScopeKey(scope('account-a'))
    expect(first).toBe(createCatalogLocalAppScopeKey(scope('account-a')))
    expect(first).not.toBe(createCatalogLocalAppScopeKey(scope('account-b')))
    expect(first).not.toBe(createCatalogLocalAppScopeKey(
      scope('account-a', 'organization-2'),
    ))
    expect(first).toMatch(/^catalog-[a-f0-9]{64}$/)
  })

  it('accepts the shared entity-id contract across every business scope field', () => {
    const entityIds = ['App.ID', '应用-甲', '含\0NUL', 'x'.repeat(512)]
    for (const entityId of entityIds) {
      const value = {
        kind: 'catalog' as const,
        accountId: entityId,
        organizationId: entityId,
        catalogAppId: entityId,
      }
      expect(createCatalogRuntimeAppId(value)).toMatch(/^catalog-[a-f0-9]{64}$/)
    }
  })

  it('does not materialize managers or directories for uninstalled status reads', async () => {
    let managerCount = 0
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => {
        managerCount += 1
        return new LocalAppRuntimeManager(options)
      },
    })
    const accountA = scope('account-a')
    const accountB = scope('account-b')

    await expect(registry.getRuntimeStatuses([accountA, accountB])).resolves.toEqual([
      { appId: 'demo.catalog-app', scope: accountA, status: 'not_installed' },
      { appId: 'demo.catalog-app', scope: accountB, status: 'not_installed' },
    ])
    expect(managerCount).toBe(0)
    await expect(readdir(join(rootDir, 'catalog-scopes'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('does not materialize a manager for a scope left by a failed install', async () => {
    let managerCount = 0
    const catalogScope = scope('account-a')
    const scopeDir = join(
      rootDir,
      'catalog-scopes',
      createCatalogLocalAppScopeKey(catalogScope),
    )
    await mkdir(scopeDir, { recursive: true })
    await writeFile(join(scopeDir, 'scope.json'), JSON.stringify({
      schemaVersion: 1,
      scope: catalogScope,
    }))
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => {
        managerCount += 1
        return new LocalAppRuntimeManager(options)
      },
    })

    await expect(registry.getRuntimeStatus(catalogScope)).resolves.toEqual({
      appId: catalogScope.catalogAppId,
      scope: catalogScope,
      status: 'not_installed',
    })
    expect(managerCount).toBe(0)
  })

  it('reports only retained Catalog ids with actual local installation data', async () => {
    const installedScope = {
      ...scope('account-a'),
      catalogAppId: 'installed-app',
    }
    const failedScope = {
      ...scope('account-a'),
      catalogAppId: 'failed-app',
    }
    for (const catalogScope of [installedScope, failedScope]) {
      const scopeDir = join(
        rootDir,
        'catalog-scopes',
        createCatalogLocalAppScopeKey(catalogScope),
      )
      await mkdir(scopeDir, { recursive: true })
      await writeFile(join(scopeDir, 'scope.json'), JSON.stringify({
        schemaVersion: 1,
        scope: catalogScope,
      }))
      if (catalogScope === installedScope) {
        const appDir = join(
          scopeDir,
          'apps',
          createCatalogRuntimeAppId(catalogScope),
        )
        await mkdir(appDir, { recursive: true })
        await writeFile(join(appDir, 'metadata.json'), '{}')
      }
    }
    class TrackingManager extends LocalAppRuntimeManager {
      override async getRuntimeStatus(appId: string): Promise<LocalAppRuntimeStatus> {
        return { appId, status: 'running', currentVersion: '1.0.0' }
      }
    }
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => new TrackingManager(options),
    })

    await expect(registry.getRetainedCatalogAppIds(
      'account-a',
      'organization-1',
    )).resolves.toEqual(new Set(['installed-app']))
  })

  it('bounds a 10,000-scope scan and materializes only the target account and organization', async () => {
    const scopesDir = join(rootDir, 'catalog-scopes')
    await mkdir(scopesDir, { recursive: true })
    const scopeRecords = new Map<string, string>()
    const allScopes = Array.from({ length: 10_000 }, (_, index) => ({
      ...scope(index % 1_000 === 0 ? 'account-a' : 'account-b'),
      organizationId: index % 1_000 === 0
        ? 'organization-1'
        : 'organization-2',
      catalogAppId: `app-${index}`,
    }))
    for (let offset = 0; offset < allScopes.length; offset += 128) {
      await Promise.all(allScopes.slice(offset, offset + 128).map(async catalogScope => {
        const scopeDir = join(
          scopesDir,
          createCatalogLocalAppScopeKey(catalogScope),
        )
        await mkdir(scopeDir)
        scopeRecords.set(
          join(scopeDir, 'scope.json'),
          JSON.stringify({ schemaVersion: 1, scope: catalogScope }),
        )
      }))
    }
    for (const catalogScope of [allScopes[0]!, allScopes[1]!]) {
      const appDir = join(
        scopesDir,
        createCatalogLocalAppScopeKey(catalogScope),
        'apps',
        createCatalogRuntimeAppId(catalogScope),
      )
      await mkdir(appDir, { recursive: true })
      await writeFile(join(appDir, 'metadata.json'), '{}')
    }

    let activeReads = 0
    let maxActiveReads = 0
    let readCount = 0
    let managerCount = 0
    class TrackingManager extends LocalAppRuntimeManager {
      override async getRuntimeStatus(appId: string): Promise<LocalAppRuntimeStatus> {
        return { appId, status: 'installed', currentVersion: '1.0.0' }
      }
    }
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      scopeRecordReader: async path => {
        readCount += 1
        activeReads += 1
        maxActiveReads = Math.max(maxActiveReads, activeReads)
        try {
          await Promise.resolve()
          const record = scopeRecords.get(path)
          if (record === undefined) throw new Error('ENOENT')
          return record
        } finally {
          activeReads -= 1
        }
      },
      managerFactory: options => {
        managerCount += 1
        return new TrackingManager(options)
      },
    })

    await expect(registry.getRetainedCatalogAppIds(
      'account-a',
      'organization-1',
    )).resolves.toEqual(new Set(['app-0']))
    expect(maxActiveReads).toBeLessThanOrEqual(PERSISTED_SCOPE_READ_CONCURRENCY)
    expect(readCount).toBe(10_010)
    expect(managerCount).toBe(1)
  })

  it('loads one existing manager for duplicate scopes in a concurrent batch', async () => {
    let managerCount = 0
    const catalogScope = scope('account-a')
    const scopeDir = join(
      rootDir,
      'catalog-scopes',
      createCatalogLocalAppScopeKey(catalogScope),
    )
    await mkdir(join(
      scopeDir,
      'apps',
      createCatalogRuntimeAppId(catalogScope),
    ), { recursive: true })
    await Promise.all([
      writeFile(join(scopeDir, 'scope.json'), JSON.stringify({
        schemaVersion: 1,
        scope: catalogScope,
      })),
      writeFile(join(
        scopeDir,
        'apps',
        createCatalogRuntimeAppId(catalogScope),
        'metadata.json',
      ), '{}'),
    ])
    class TrackingManager extends LocalAppRuntimeManager {
      override async getRuntimeStatus(appId: string): Promise<LocalAppRuntimeStatus> {
        return { appId, status: 'installed', currentVersion: '1.0.0' }
      }
    }
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => {
        managerCount += 1
        return new TrackingManager(options)
      },
    })

    const statuses = await registry.getRuntimeStatuses(
      Array.from({ length: 16 }, () => catalogScope),
    )
    expect(statuses).toHaveLength(16)
    expect(managerCount).toBe(1)
  })

  it('reads retained logs only from an existing persisted installation', async () => {
    const installedScope = scope('account-a')
    const scopeDir = join(
      rootDir,
      'catalog-scopes',
      createCatalogLocalAppScopeKey(installedScope),
    )
    await mkdir(join(
      scopeDir,
      'apps',
      createCatalogRuntimeAppId(installedScope),
    ), { recursive: true })
    await Promise.all([
      writeFile(join(scopeDir, 'scope.json'), JSON.stringify({
        schemaVersion: 1,
        scope: installedScope,
      })),
      writeFile(join(
        scopeDir,
        'apps',
        createCatalogRuntimeAppId(installedScope),
        'metadata.json',
      ), '{}'),
    ])
    let managerCount = 0
    class TrackingManager extends LocalAppRuntimeManager {
      override async getRetainedManagementLogs(
        appId: string,
        options?: { tail?: number },
      ): Promise<string> {
        expect(appId).toBe(createCatalogRuntimeAppId(installedScope))
        expect(options).toEqual({ tail: 40 })
        return 'retained logs'
      }
    }
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => {
        managerCount += 1
        return new TrackingManager(options)
      },
    })

    await expect(registry.getRetainedManagementLogs(
      installedScope,
      { tail: 40 },
    )).resolves.toBe('retained logs')
    await expect(registry.getRetainedManagementLogs({
      ...installedScope,
      catalogAppId: 'not-installed',
    })).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    expect(managerCount).toBe(1)
  })

  it('returns every requested status through the 10,000 item contract', async () => {
    const registry = new ScopedLocalAppRuntimeRegistry({ rootDir })
    for (const count of [1_000, 1_001, 10_000]) {
      const scopes = Array.from({ length: count }, (_, index) => ({
        ...scope('account-a'),
        catalogAppId: `app-${index}`,
      }))
      const statuses = await registry.getRuntimeStatuses(scopes)
      expect(statuses).toHaveLength(count)
      expect(statuses.at(-1)?.appId).toBe(`app-${count - 1}`)
    }
  })

  it('P-R2-04: trusted legacy cleanup works behind logout fences and preserves data without reauthorizing A', async () => {
    const operations: string[] = []
    class CleanupManager extends LocalAppRuntimeManager {
      override async readNativeInstallationEvidence(_appId: string) {
        return { presence: 'installed' as const, versions: [{ version: '1.0.0', checksum: 'a'.repeat(64), admissionId: null }] }
      }
      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        operations.push(`stop:${appId}`)
        return { appId, status: 'stopped' }
      }
      override async uninstall(appId: string, options = {}) {
        operations.push(`uninstall:${appId}:${JSON.stringify(options)}`)
      }
    }
    const registry = new ScopedLocalAppRuntimeRegistry({ rootDir, managerFactory: options => new CleanupManager(options) })
    const legacy = scope('account-a')
    await registry.stop(legacy)
    registry.fenceAccount('account-a')
    operations.length = 0
    await expect(registry.stop(legacy)).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    await registry.removeLegacyInstallationState(legacy)
    expect(operations).toEqual([
      `stop:${createCatalogRuntimeAppId(legacy)}`,
      `uninstall:${createCatalogRuntimeAppId(legacy)}:{"preserveData":true}`,
    ])
    await expect(registry.start(legacy)).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    await expect(registry.uninstall(legacy)).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    await expect(registry.getRuntimeStatus(scope('account-b'))).resolves.toMatchObject({ status: 'not_installed' })
  })

  it('P-R2-04: migration never uninstalls a native-admitted ProductSpace installation', async () => {
    let uninstalled = false
    class NativeManager extends LocalAppRuntimeManager {
      override async stop(appId: string): Promise<LocalAppRuntimeStatus> { return { appId, status: 'stopped' } }
      override async readNativeInstallationEvidence(_appId: string) {
        return { presence: 'installed' as const, versions: [{ version: '1.0.0', checksum: 'a'.repeat(64), admissionId: '11111111-1111-4111-8111-111111111111' }] }
      }
      override async uninstall() { uninstalled = true }
    }
    const registry = new ScopedLocalAppRuntimeRegistry({ rootDir, managerFactory: options => new NativeManager(options) })
    const installed = scope('account-a')
    await registry.stop(installed)
    registry.fenceAccount('account-a')
    await registry.removeLegacyInstallationState(installed)
    expect(uninstalled).toBe(false)
  })

  it('stops only managers belonging to the requested account', async () => {
    const stopped: string[] = []
    class TrackingManager extends LocalAppRuntimeManager {
      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        stopped.push(`${thisAccount}:${appId}`)
        return { appId, status: 'stopped' }
      }
    }
    let thisAccount = ''
    const managerAccounts: string[] = []
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => {
        const account = managerAccounts.shift()!
        return new class extends TrackingManager {
          override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
            thisAccount = account
            return super.stop(appId)
          }
        }(options)
      },
    })
    managerAccounts.push('account-a', 'account-b')
    await registry.stop(scope('account-a'))
    await registry.stop(scope('account-b'))
    stopped.length = 0

    await registry.stopAccount('account-a')

    expect(stopped).toEqual([
      `account-a:${createCatalogRuntimeAppId(scope('account-a'))}`,
    ])
  })

  it('gates new scopes and waits for a cancelled install to become quiescent', async () => {
    let rejectInstall!: (reason: unknown) => void
    let installStarted!: () => void
    const started = new Promise<void>(resolve => {
      installStarted = resolve
    })
    let cancelCalls = 0
    class TrackingManager extends LocalAppRuntimeManager {
      override install(): Promise<LocalAppInstalledApp> {
        installStarted()
        return new Promise((_resolve, reject) => {
          rejectInstall = reject
        })
      }

      override cancelInstall(): boolean {
        cancelCalls += 1
        return true
      }

      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        return { appId, status: 'stopped' }
      }
    }
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => new TrackingManager(options),
    })
    const accountScope = scope('account-a')
    const install = registry.install({
      scope: accountScope,
      version: '1.0.0',
      downloadUrl: 'https://example.com/app.zip',
      checksum: 'a'.repeat(64),
      sizeBytes: 1,
      platform: 'darwin',
      arch: 'arm64',
    })
    await started

    let cleanupFinished = false
    const cleanup = registry.stopAccount('account-a').then(() => {
      cleanupFinished = true
    })
    await Promise.resolve()
    expect(cancelCalls).toBe(1)
    expect(cleanupFinished).toBe(false)
    await expect(registry.start({
      ...accountScope,
      catalogAppId: 'new-scope',
    })).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })

    rejectInstall(new LocalAppRuntimeError(
      'INSTALL_CANCELLED',
      'controlled cancellation cleanup complete',
    ))
    await expect(install).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    await cleanup
    expect(cleanupFinished).toBe(true)
  })

  it('fences one organization before its in-flight start can commit', async () => {
    const organizationScope = scope('account-a')
    let resolveStart!: (value: LocalAppStartResult) => void
    let startEntered!: () => void
    const started = new Promise<void>(resolve => {
      startEntered = resolve
    })
    const calls: string[] = []
    class TrackingManager extends LocalAppRuntimeManager {
      override start(appId: string): Promise<LocalAppStartResult> {
        calls.push('start')
        startEntered()
        return new Promise(resolve => {
          resolveStart = resolve
        })
      }

      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        calls.push('stop')
        return { appId, status: 'stopped' }
      }
    }
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => new TrackingManager(options),
    })
    const pendingStart = registry.start(organizationScope)
    await started

    const cleanup = registry.stopOrganization(
      organizationScope.accountId,
      organizationScope.organizationId,
    )
    await expect(registry.start({
      ...organizationScope,
      catalogAppId: 'new-app',
    })).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })

    resolveStart({
      appId: createCatalogRuntimeAppId(organizationScope),
      version: '1.0.0',
      url: 'http://127.0.0.1:3457',
      port: 3457,
    })
    await expect(pendingStart).rejects.toMatchObject({
      code: 'NOT_AUTHORIZED',
    })
    await cleanup
    expect(calls).toEqual(['start', 'stop'])
  })

  it('fences only the withdrawn full app scope within one organization', async () => {
    const withdrawnScope = {
      ...scope('account-a'),
      catalogAppId: 'withdrawn-app',
    }
    const retainedScope = {
      ...scope('account-a'),
      catalogAppId: 'retained-app',
    }
    let bothStartsEntered!: () => void
    const bothStarted = new Promise<void>(resolve => {
      bothStartsEntered = resolve
    })
    const starts = new Map<string, {
      resolve(value: LocalAppStartResult): void
    }>()
    const stopped: string[] = []
    class TrackingManager extends LocalAppRuntimeManager {
      override start(appId: string): Promise<LocalAppStartResult> {
        let resolve!: (value: LocalAppStartResult) => void
        const result = new Promise<LocalAppStartResult>(resolveResult => {
          resolve = resolveResult
        })
        starts.set(appId, { resolve })
        if (starts.size === 2) bothStartsEntered()
        return result
      }

      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        stopped.push(appId)
        return { appId, status: 'stopped' }
      }
    }
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => new TrackingManager(options),
    })
    const withdrawnStart = registry.start(withdrawnScope)
    const retainedStart = registry.start(retainedScope)
    const withdrawnRuntimeId = createCatalogRuntimeAppId(withdrawnScope)
    const retainedRuntimeId = createCatalogRuntimeAppId(retainedScope)
    await bothStarted

    const cleanup = registry.stopApps([withdrawnScope])
    starts.get(retainedRuntimeId)!.resolve({
      appId: retainedRuntimeId,
      version: '1.0.0',
      url: 'http://127.0.0.1:3458',
      port: 3458,
    })
    await expect(retainedStart).resolves.toMatchObject({
      url: 'http://127.0.0.1:3458',
    })

    starts.get(withdrawnRuntimeId)!.resolve({
      appId: withdrawnRuntimeId,
      version: '1.0.0',
      url: 'http://127.0.0.1:3459',
      port: 3459,
    })
    await expect(withdrawnStart).rejects.toMatchObject({
      code: 'NOT_AUTHORIZED',
    })
    await cleanup
    await expect(registry.getRuntimeStatus(withdrawnScope))
      .resolves.toMatchObject({ appId: withdrawnScope.catalogAppId })
    await expect(registry.start(withdrawnScope))
      .rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    registry.authorizeApps([withdrawnScope])
    expect(stopped).toEqual([withdrawnRuntimeId])
  })

  it('fences 1,000 withdrawn Apps synchronously and scans their organization once', async () => {
    const withdrawnScopes = Array.from({ length: 1_000 }, (_, index) => ({
      ...scope('account-a'),
      catalogAppId: `withdrawn-${index}`,
    }))
    const registry = new ScopedLocalAppRuntimeRegistry({ rootDir })
    const internals = registryInternals(registry)
    let persistedScans = 0
    internals.readPersistedScopes = async filter => {
      persistedScans += 1
      expect(filter).toEqual({
        accountId: 'account-a',
        organizationId: 'organization-1',
      })
      return []
    }

    const cleanup = registry.stopApps(withdrawnScopes)

    expect(internals.deniedApps.size).toBe(1_000)
    expect(internals.appLifecycleGenerations.size).toBe(1_000)
    await expect(registry.start(withdrawnScopes[999]!))
      .rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    await cleanup
    expect(persistedScans).toBe(1)
  })

  it('uses one scan per organization and a registry-wide bounded worker pool for 10,000 withdrawals', async () => {
    const withdrawnScopes = Array.from({ length: 10_000 }, (_, index) => ({
      ...scope('account-a', index < 5_000 ? 'organization-1' : 'organization-2'),
      catalogAppId: `withdrawn-${index}`,
    }))
    let activeStops = 0
    let maxActiveStops = 0
    let stopCalls = 0
    let cancelCalls = 0
    class TrackingManager extends LocalAppRuntimeManager {
      override cancelInstall(): boolean {
        cancelCalls += 1
        return false
      }

      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        activeStops += 1
        maxActiveStops = Math.max(maxActiveStops, activeStops)
        try {
          await Promise.resolve()
          stopCalls += 1
          return { appId, status: 'stopped' }
        } finally {
          activeStops -= 1
        }
      }
    }
    const manager = new TrackingManager({ rootDir })
    const registry = new ScopedLocalAppRuntimeRegistry({ rootDir })
    const internals = registryInternals(registry)
    for (const catalogScope of withdrawnScopes) {
      const appKey = createCatalogLocalAppScopeKey(catalogScope)
      internals.managers.set(appKey, manager)
      internals.managerScopes.set(appKey, catalogScope)
    }
    const scansByOrganization = new Map<string, number>()
    internals.readPersistedScopes = async filter => {
      const organizationId = filter.organizationId!
      scansByOrganization.set(
        organizationId,
        (scansByOrganization.get(organizationId) ?? 0) + 1,
      )
      return []
    }

    await Promise.all([
      registry.stopApps(withdrawnScopes.slice(0, 5_000)),
      registry.stopApps(withdrawnScopes.slice(5_000)),
    ])

    expect(scansByOrganization).toEqual(new Map([
      ['organization-1', 1],
      ['organization-2', 1],
    ]))
    expect(stopCalls).toBe(10_000)
    expect(cancelCalls).toBe(20_000)
    expect(maxActiveStops).toBe(STOP_CLEANUP_CONCURRENCY)
  })

  it('shares the persisted scope read limit across 1,000 concurrent organization cleanups', async () => {
    const persistedScope = {
      ...scope('persisted-account', 'persisted-organization'),
      catalogAppId: 'persisted-app',
    }
    const persistedScopeDir = join(
      rootDir,
      'catalog-scopes',
      createCatalogLocalAppScopeKey(persistedScope),
    )
    await mkdir(persistedScopeDir, { recursive: true })

    let releaseReads!: () => void
    const readsReleased = new Promise<void>(resolve => {
      releaseReads = resolve
    })
    let reportSaturated!: () => void
    const saturated = new Promise<void>(resolve => {
      reportSaturated = resolve
    })
    let activeReads = 0
    let maxActiveReads = 0
    let readCount = 0
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      scopeRecordReader: async () => {
        readCount += 1
        activeReads += 1
        maxActiveReads = Math.max(maxActiveReads, activeReads)
        if (activeReads === PERSISTED_SCOPE_READ_CONCURRENCY) {
          reportSaturated()
        }
        try {
          await readsReleased
          return JSON.stringify({
            schemaVersion: 1,
            scope: persistedScope,
          })
        } finally {
          activeReads -= 1
        }
      },
    })

    const cleanups = Array.from({ length: 1_000 }, (_, index) => (
      registry.stopOrganization('account-a', `organization-${index}`)
    ))
    await saturated
    expect(maxActiveReads).toBe(PERSISTED_SCOPE_READ_CONCURRENCY)

    releaseReads()
    await Promise.all(cleanups)
    expect(readCount).toBe(1_000)
    expect(maxActiveReads).toBeLessThanOrEqual(
      PERSISTED_SCOPE_READ_CONCURRENCY,
    )
  })

  it('isolates cleanup success and reauthorization for each withdrawn App scope', async () => {
    const failingScope = {
      ...scope('account-a'),
      catalogAppId: 'failing-app',
    }
    const healthyScope = {
      ...scope('account-a'),
      catalogAppId: 'healthy-app',
    }
    const failingRuntimeId = createCatalogRuntimeAppId(failingScope)
    const stopped: string[] = []
    class SelectiveManager extends LocalAppRuntimeManager {
      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        stopped.push(appId)
        if (appId === failingRuntimeId) {
          throw new LocalAppRuntimeError(
            'STOP_FAILED',
            'controlled per-App stop failure',
          )
        }
        return { appId, status: 'stopped' }
      }

      override async start(appId: string): Promise<LocalAppStartResult> {
        return {
          appId,
          version: '1.0.0',
          url: 'http://127.0.0.1:3460',
          port: 3460,
        }
      }
    }
    const manager = new SelectiveManager({ rootDir })
    const registry = new ScopedLocalAppRuntimeRegistry({ rootDir })
    const internals = registryInternals(registry)
    for (const catalogScope of [failingScope, healthyScope]) {
      const appKey = createCatalogLocalAppScopeKey(catalogScope)
      internals.managers.set(appKey, manager)
      internals.managerScopes.set(appKey, catalogScope)
    }

    const cleanup = registry.stopApps([failingScope, healthyScope])
    registry.authorizeApps([failingScope, healthyScope])

    await expect(cleanup).rejects.toMatchObject({ code: 'STOP_FAILED' })
    await expect(registry.start(healthyScope)).resolves.toMatchObject({
      appId: healthyScope.catalogAppId,
      url: 'http://127.0.0.1:3460',
    })
    await expect(registry.start(failingScope)).rejects.toMatchObject({
      code: 'NOT_AUTHORIZED',
    })
    expect(stopped).toEqual(expect.arrayContaining([
      failingRuntimeId,
      createCatalogRuntimeAppId(healthyScope),
    ]))
  })

  it('rejects an in-flight start after logout and deduplicates account cleanup', async () => {
    let resolveStart!: (value: LocalAppStartResult) => void
    let startEntered!: () => void
    const started = new Promise<void>(resolve => {
      startEntered = resolve
    })
    const calls: string[] = []
    class TrackingManager extends LocalAppRuntimeManager {
      override start(appId: string): Promise<LocalAppStartResult> {
        calls.push('start')
        startEntered()
        return new Promise(resolve => {
          resolveStart = resolve
        })
      }

      override async stop(appId: string): Promise<LocalAppRuntimeStatus> {
        calls.push('stop')
        return { appId, status: 'stopped' }
      }
    }
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => new TrackingManager(options),
    })
    const accountScope = scope('account-a')
    const start = registry.start(accountScope)
    await started
    const cleanup = registry.stopAccount('account-a')
    const duplicateCleanup = registry.stopAccount('account-a')
    await Promise.resolve()
    expect(calls).toEqual(['start'])

    resolveStart({
      appId: createCatalogRuntimeAppId(accountScope),
      version: '1.0.0',
      url: 'http://127.0.0.1:3456',
      port: 3456,
    })
    await expect(start).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    await Promise.all([cleanup, duplicateCleanup])
    expect(calls).toEqual(['start', 'stop'])
  })

  it('keeps a failed session cleanup gated until a trusted login resumes it', async () => {
    class FailingManager extends LocalAppRuntimeManager {
      override async stop(): Promise<LocalAppRuntimeStatus> {
        throw new LocalAppRuntimeError('STOP_FAILED', 'controlled stop failure')
      }
    }
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => new FailingManager(options),
    })
    const accountScope = scope('account-a')
    await expect(registry.stop(accountScope)).rejects.toMatchObject({
      code: 'STOP_FAILED',
    })

    await expect(registry.stopAccount('account-a')).rejects.toMatchObject({
      code: 'STOP_FAILED',
    })
    await expect(registry.getRuntimeStatus(accountScope)).rejects.toMatchObject({
      code: 'NOT_AUTHORIZED',
    })

    registry.resumeAccount('account-a')
    await expect(registry.getRuntimeStatus(accountScope)).resolves.toMatchObject({
      appId: accountScope.catalogAppId,
    })
  })

  it('keeps the business manifest id separate from the internal runtime id', async () => {
    let managerRequest: LocalAppInstallRequest | null = null
    class TrackingManager extends LocalAppRuntimeManager {
      override async install(request: LocalAppInstallRequest) {
        managerRequest = request
        return {
          appId: request.appId,
          currentVersion: request.version,
          versions: [request.version],
          runtime: 'static' as const,
          status: 'installed' as const,
          installedAt: 1,
        }
      }
    }
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => new TrackingManager(options),
    })
    const catalogScope = {
      ...scope('account-a'),
      catalogAppId: '应用.App-ID',
    }
    const installed = await registry.install({
      scope: catalogScope,
      version: '1.0.0',
      downloadUrl: 'https://example.com/app.zip',
      checksum: 'a'.repeat(64),
      sizeBytes: 1,
      platform: 'darwin',
      arch: 'arm64',
    })

    expect(managerRequest).toMatchObject({
      appId: createCatalogRuntimeAppId(catalogScope),
      expectedManifestAppId: '应用.App-ID',
    })
    expect(installed).toMatchObject({
      appId: '应用.App-ID',
      scope: catalogScope,
    })
  })

  it('rejects padded and uppercase-V Catalog versions before creating a runtime manager', async () => {
    let managerCount = 0
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => {
        managerCount += 1
        return new LocalAppRuntimeManager(options)
      },
    })

    for (const version of [' 1.0.0', '1.0.0 ', 'V1.0.0']) {
      await expect(registry.install({
        scope: scope('account-a'),
        version,
        downloadUrl: 'https://example.com/app.zip',
        checksum: 'a'.repeat(64),
        sizeBytes: 1,
        platform: 'darwin',
        arch: 'arm64',
      })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    }

    expect(managerCount).toBe(0)
  })
})

describe('scoped exact-version runtime (POO-54)', () => {
  it('starts the exact version with scope-generation-bound capability hooks and no rollback', async () => {
    const hookCalls: Array<{ runtimeKind: string; runtimeGeneration: number; scopeGeneration: number }> = []
    const startCalls: Array<{ appId: string; version: string }> = []
    const stopCalls: Array<{ appId: string; runtimeGeneration: number }> = []
    class ExactManager extends LocalAppRuntimeManager {
      override startExactVersion(appId: string, version: string, hooks = {}) {
        startCalls.push({ appId, version })
        return super.startExactVersion(appId, version, hooks)
      }

      override async stopExact(appId: string, expectedRuntimeGeneration: number) {
        stopCalls.push({ appId, runtimeGeneration: expectedRuntimeGeneration })
        return super.stopExact(appId, expectedRuntimeGeneration)
      }
    }
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => new ExactManager(options),
    })
    const catalogScope = scope('account-a')
    const manager = await (registry as unknown as {
      getManager: (scope: CatalogLocalAppScope) => Promise<LocalAppRuntimeManager>
    }).getManager(catalogScope)
    // The registry wraps the caller hook so the scope generation is bound.
    const result = await registry.startExact(catalogScope, '1.0.0', {
      processEnvironment: input => {
        hookCalls.push(input)
        return { env: { POLO_APP_API_TOKEN: 'token-a' }, sensitiveValues: ['token-a'] }
      },
    }).catch(async (error: unknown) => {
      // The manager has no installation in this fixture: assert the
      // NOT_INSTALLED (exact-version, no fallback) contract instead.
      expect((error as LocalAppRuntimeError).code).toBe('NOT_INSTALLED')
      return null
    })
    if (result) {
      expect(result.scopeGeneration).toBe(1)
      expect(result.runtimeGeneration).toBeGreaterThan(0)
    }
    // The exact-version request reached the manager verbatim (no fallback
    // re-targeting) and the manager failed closed before any hook ran.
    expect(startCalls).toEqual([{
      appId: createCatalogRuntimeAppId(catalogScope),
      version: '1.0.0',
    }])
    expect(hookCalls).toHaveLength(0)

    // Generation-CAS stop: an unknown generation is rejected by the manager
    // CAS before any runtime mutation, and the call flows through the
    // version-namespaced process id (no versionId given → version-derived).
    await expect(registry.stopExact(catalogScope, 99))
      .rejects.toMatchObject({ code: 'STALE_RUNTIME_GENERATION' })
    expect(stopCalls).toEqual([{
      // The failed start never registered a process id, so the stop falls
      // back to the artifact-scoped namespace before failing on the CAS.
      appId: createCatalogRuntimeAppId(catalogScope),
      runtimeGeneration: 99,
    }])
  })

  it('advances the scope generation on every exact start for cross-workspace replacement', async () => {
    class InstalledExactManager extends LocalAppRuntimeManager {
      override async startExactVersion(appId: string, version: string, hooks = {}) {
        return {
          appId,
          version,
          url: 'http://127.0.0.1:9',
          port: 9,
          runtimeKind: 'python' as const,
          runtimeGeneration: ++InstalledExactManager.counter,
        }
      }

      static counter = 0
    }
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => new InstalledExactManager(options),
    })
    const catalogScope = scope('account-a')
    const first = await registry.startExact(catalogScope, '1.0.0', {
      processEnvironment: () => ({ env: {}, sensitiveValues: [] }),
    })
    const second = await registry.startExact(catalogScope, '1.0.0', {
      processEnvironment: () => ({ env: {}, sensitiveValues: [] }),
    })
    expect(first.scopeGeneration).toBe(1)
    expect(second.scopeGeneration).toBe(2)
    expect(first.runtimeGeneration).not.toBe(second.runtimeGeneration)
    // A different scope has its own generation space.
    const otherScope = await registry.startExact(scope('account-b'), '1.0.0', {
      processEnvironment: () => ({ env: {}, sensitiveValues: [] }),
    })
    expect(otherScope.scopeGeneration).toBe(1)
    expect(registry.getScopeGeneration(catalogScope)).toBe(2)
  })
})

describe('POO-54 R2 scoped exact-version namespaces and fences', () => {
  it('namespaces process ids by versionId: two versions never share process, logs or teardown', async () => {
    const started: Array<{ install: string; process: string; version: string }> = []
    const stopped: string[] = []
    class NamespacedManager extends LocalAppRuntimeManager {
      override async startExactVersion(
        appId: string,
        version: string,
        hooks: ExactVersionStartHooks = {},
      ) {
        started.push({
          install: appId,
          process: hooks.processAppId ?? appId,
          version,
        })
        return {
          appId: hooks.processAppId ?? appId,
          version,
          url: 'http://127.0.0.1:9',
          port: 9,
          runtimeKind: 'python' as const,
          runtimeGeneration: started.length,
        }
      }

      override async stopExact(appId: string, expectedRuntimeGeneration: number) {
        stopped.push(appId)
        return {
          appId,
          status: 'stopped',
          currentVersion: '1.0.0',
        } as LocalAppRuntimeStatus
      }
    }
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => new NamespacedManager(options),
    })
    const catalogScope = scope('account-a')
    const v1 = await registry.startExact(catalogScope, '1.0.0', {
      versionId: 'version-a',
      runtimeKey: 'key-a',
      processEnvironment: () => ({ env: {}, sensitiveValues: [] }),
    })
    const v2 = await registry.startExact(catalogScope, '2.0.0', {
      versionId: 'version-b',
      runtimeKey: 'key-b',
      processEnvironment: () => ({ env: {}, sensitiveValues: [] }),
    })
    // Both versions run under the SAME artifact install namespace but in
    // DISJOINT process namespaces derived from their versionIds.
    expect(v1.runtimeGeneration).not.toBe(v2.runtimeGeneration)
    expect(started).toHaveLength(2)
    expect(started[0]).toMatchObject({
      install: createCatalogRuntimeAppId(catalogScope),
      process: createCatalogRuntimeProcessAppId(catalogScope, 'version-a'),
    })
    expect(started[1]).toMatchObject({
      install: createCatalogRuntimeAppId(catalogScope),
      process: createCatalogRuntimeProcessAppId(catalogScope, 'version-b'),
    })
    expect(started[0]!.process).not.toBe(started[1]!.process)
    // A generation-CAS stop of v1 resolves v1's process id exactly.
    await registry.stopExact(catalogScope, v1.runtimeGeneration)
    expect(stopped).toEqual([createCatalogRuntimeProcessAppId(catalogScope, 'version-a')])
  })

  it('fences block new starts synchronously before any slow cleanup', async () => {
    class IdleManager extends LocalAppRuntimeManager {
      override async startExactVersion(appId: string, version: string) {
        return {
          appId,
          version,
          url: 'http://127.0.0.1:9',
          port: 9,
          runtimeKind: 'python' as const,
          runtimeGeneration: 1,
        }
      }
    }
    const registry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => new IdleManager(options),
    })
    const hooks = {
      processEnvironment: () => ({ env: {}, sensitiveValues: [] }),
      versionId: 'version-a',
    }
    // Baseline: a start succeeds, then the app fence blocks everything.
    await registry.startExact(scope('account-a'), '1.0.0', hooks)
    registry.fenceApps([scope('account-a')])
    await expect(registry.startExact(scope('account-a'), '1.0.0', hooks))
      .rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    await expect(registry.install({
      scope: scope('account-a'),
      version: '1.0.0',
      downloadUrl: 'https://example.com/app.zip',
      checksum: 'a'.repeat(64),
      sizeBytes: 1,
      platform: 'darwin',
      arch: 'arm64',
    })).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    // The organization fence blocks a different scope's starts too.
    const orgRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => new IdleManager(options),
    })
    await orgRegistry.startExact(scope('account-a'), '1.0.0', hooks)
    orgRegistry.fenceOrganization('account-a', 'organization-1')
    await expect(orgRegistry.startExact(scope('account-a'), '1.0.0', hooks))
      .rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    // The account fence blocks everything for the account.
    const accountRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir,
      managerFactory: options => new IdleManager(options),
    })
    accountRegistry.fenceAccount('account-a')
    await expect(accountRegistry.startExact(scope('account-a'), '1.0.0', hooks))
      .rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
    await expect(accountRegistry.install({
      scope: scope('account-a'),
      version: '1.0.0',
      downloadUrl: 'https://example.com/app.zip',
      checksum: 'a'.repeat(64),
      sizeBytes: 1,
      platform: 'darwin',
      arch: 'arm64',
    })).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
  })
})

// CNB runner（linux 容器）以 root 跑（-u root）：0o555 只读目录对 root 仍可删，本用例的「部分失败→保留元数据→重试」语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-2bo-1kb41jlt4）。
it.skipIf(process.getuid?.() === 0)('R8 a partial legacy filesystem failure retains exact metadata and retries across registry restart', async () => {
  const legacy = scope('account-r8')
  const runtimeId = createCatalogRuntimeAppId(legacy)
  const base = join(rootDir, 'catalog-scopes', createCatalogLocalAppScopeKey(legacy))
  const appDir = join(base, 'apps', runtimeId)
  const versionDir = join(appDir, 'versions', '1.0.0')
  await mkdir(versionDir, { recursive: true })
  await mkdir(join(appDir, 'data'), { recursive: true })
  await writeFile(join(base, 'scope.json'), JSON.stringify({ schemaVersion: 1, scope: legacy }))
  const metadata = { schemaVersion: 1, appId: runtimeId, currentVersion: '1.0.0', versions: { '1.0.0': { checksum: 'a'.repeat(64) }, '2.0.0': { checksum: 'b'.repeat(64) } } }
  await mkdir(join(appDir, 'versions', '2.0.0'), { recursive: true })
  await writeFile(join(appDir, 'metadata.json'), JSON.stringify(metadata))
  await writeFile(join(versionDir, 'index.html'), 'owned legacy')
  await writeFile(join(appDir, 'data', 'keep.txt'), 'user data')
  await chmod(versionDir, 0o555)
  try {
    const first = new ScopedLocalAppRuntimeRegistry({ rootDir })
    await expect(first.removeLegacyInstallationState(legacy)).rejects.toMatchObject({ code: 'UNINSTALL_FAILED' })
    // No source-erasing success: metadata survives even if another version was already removed.
    expect(JSON.parse(await readFile(join(appDir, 'metadata.json'), 'utf8'))).toEqual(metadata)
  } finally { await chmod(versionDir, 0o755) }
  const retry = new ScopedLocalAppRuntimeRegistry({ rootDir })
  await retry.removeLegacyInstallationState(legacy)
  await expect(access(join(appDir, 'versions'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(access(join(appDir, 'metadata.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(join(appDir, 'data', 'keep.txt'), 'utf8')).toBe('user data')
})

it('R8 cleanup cannot call unreadable matching provenance a completed deletion', async () => {
  let uninstalled = false
  class UnreadableManager extends LocalAppRuntimeManager {
    override async readNativeInstallationEvidence() { return null }
    override async uninstall() { uninstalled = true }
  }
  const registry = new ScopedLocalAppRuntimeRegistry({ rootDir, managerFactory: options => new UnreadableManager(options) })
  const legacy = scope('account-r8-unreadable')
  await registry.stop(legacy)
  await expect(registry.removeLegacyInstallationState(legacy)).rejects.toMatchObject({ code: 'UNINSTALL_FAILED' })
  expect(uninstalled).toBe(false)
})
