import { app } from 'electron'
import { join } from 'path'
import { AdminClient } from '@polo-ai/shared/admin'
import type { AdminAdmitAppRequestInput } from '@polo-ai/shared/admin'
import {
  getDefaultLlmConnection,
  getAdminUrl,
  getWorkspaceByNameOrId,
} from '@polo-ai/shared/config'
import { loadWorkspaceConfig } from '@polo-ai/shared/workspaces'
import { getCredentialManager } from '@polo-ai/shared/credentials'
import { createElectronAppLlmExecutor } from './host-executor'
import { createElectronAppImageExecutor } from '../app-sdk-image'
import {
  refreshAppRuntimeAdminSession,
  resolveProductSpaceAppConnection,
} from '@polo-ai/server-core/handlers/rpc/admin'
import { mainLog } from '../logger'
import { wrapAdminAdapterWithSessionRefresh } from './admin-session-refresh'
import { AppBillingOutbox } from './app-billing-outbox'
import { LocalAppRuntimeManager } from './manager'
import { ScopedLocalAppRuntimeRegistry } from './scoped-registry'
import { shutdownLocalAppRuntimeOwners } from './shutdown-orchestration'
import {
  catalogRuntimeScopeTupleKey,
  LocalAppRuntimeCoordinator,
  type RuntimeCoordinatorAdapters,
} from './runtime-coordinator'

let manager: LocalAppRuntimeManager | null = null
let scopedRegistry: ScopedLocalAppRuntimeRegistry | null = null
let coordinator: LocalAppRuntimeCoordinator | null = null

const runtimeLogger = {
  info: (message: string, details?: unknown) => mainLog.info(message, details),
  warn: (message: string, details?: unknown) => mainLog.warn(message, details),
  error: (message: string, details?: unknown) => mainLog.error(message, details),
}

function localAppsRoot(): string {
  return join(app.getPath('userData'), 'local-apps')
}

/**
 * Per-App data directory shared by every version of one App identity. It lives
 * outside version directories and survives a normal uninstall; the App SDK's
 * storage sandbox sits inside it (`sdk-storage`).
 */
export function getLocalAppDataDir(appId: string): string {
  return join(localAppsRoot(), 'apps', appId, 'data')
}

/**
 * Installed version directory for one App version (`apps/<appId>/versions/<version>`).
 * Used to locate read-only bundled resources such as `<bundleDir>/skills/`.
 */
export function getLocalAppVersionDir(appId: string, version: string): string {
  return join(localAppsRoot(), 'apps', appId, 'versions', version)
}

export function getLocalAppRuntimeManager(): LocalAppRuntimeManager {
  if (!manager) {
    manager = new LocalAppRuntimeManager({
      rootDir: localAppsRoot(),
      uvPath: process.env.POLO_AI_UV,
      bunPath: process.env.POLO_AI_BUN,
      logger: runtimeLogger,
    })
  }
  return manager
}

export function getScopedLocalAppRuntimeRegistry(): ScopedLocalAppRuntimeRegistry {
  if (!scopedRegistry) {
    scopedRegistry = new ScopedLocalAppRuntimeRegistry({
      rootDir: localAppsRoot(),
      uvPath: process.env.POLO_AI_UV,
      bunPath: process.env.POLO_AI_BUN,
      logger: runtimeLogger,
      onUnexpectedExit: event => {
        void getLocalAppRuntimeCoordinator().handleUnexpectedExit(event)
          .catch(error => mainLog.error('[local-apps] unexpected exit teardown failed', error))
      },
    })
  }
  return scopedRegistry
}

/**
 * Production runtime coordinator: wires the trusted POL-102 AdminClient
 * boundary, the sessionless Host LLM executor factory and the workspace
 * root/connection resolution into the shared coordinator. The stopRuntime
 * adapter routes teardown process stops through the scoped registry's
 * exact-generation CAS so every stop entry keeps the unified
 * revoke→abort→cleanup→stop→CAS-clear order.
 */
export function getLocalAppRuntimeCoordinator(): LocalAppRuntimeCoordinator {
  if (!coordinator) {
    const adapters: RuntimeCoordinatorAdapters = {
      billingOutbox: new AppBillingOutbox(join(localAppsRoot(), 'billing-outbox')),
      getAdminOrigin: () => getAdminUrl() ?? '',
      getBillingSession: async () => {
        const tokens = await getCredentialManager().getAdminTokens()
        const adminOrigin = getAdminUrl()
        return tokens && adminOrigin ? { accountId: tokens.userId, adminOrigin } : null
      },
      isScopeCurrent: async identity => (await getCredentialManager().getAdminTokens())?.userId === identity.accountId,
      admin: wrapAdminAdapterWithSessionRefresh({
        admitAppRequest: async (runId, input, options) => {
          const client = await createTrustedAdminClient(options?.adminOrigin)
          // POO-488: the in-memory admission carries the widened search bounds
          // ahead of the generated admin contract copy regen; the AdminClient
          // wire type stays strict and the server schema remains the authority.
          return client.admitAppRequest(await trustedAccessToken(options?.accountId, options?.adminOrigin), runId, input as AdminAdmitAppRequestInput, options)
        },
        getAppRequest: async (runId, requestId, options) => {
          const client = await createTrustedAdminClient(options?.adminOrigin)
          return client.getAppRequest(await trustedAccessToken(options?.accountId, options?.adminOrigin), runId, requestId, options)
        },
        startAppRun: async (input, options) => {
          const client = await createTrustedAdminClient(options?.adminOrigin)
          return client.startAppRun(await trustedAccessToken(options?.accountId, options?.adminOrigin), input, options)
        },
        recordAppUsage: async (input, options) => {
          const client = await createTrustedAdminClient(options?.adminOrigin)
          return client.recordAppUsage(await trustedAccessToken(options?.accountId, options?.adminOrigin), input, options)
        },
        finishAppRun: async (runId, input, options) => {
          const client = await createTrustedAdminClient(options?.adminOrigin)
          return client.finishAppRun(await trustedAccessToken(options?.accountId, options?.adminOrigin), runId, input, options)
        },
      }, refreshAppRuntimeAdminSession),
      resolveRuntimeConnection: identity => resolveProductSpaceAppConnection(identity),
      createExecutor: ({ connectionSlug, model, beforeSend }) => createElectronAppLlmExecutor({
        connectionSlug,
        ...(beforeSend ? { beforeSend } : {}),
        ...(model ? { model } : {}),
      }),
      createImageExecutor: ({ connectionSlug, model, beforeSend }) => createElectronAppImageExecutor({
        connectionSlug,
        ...(beforeSend ? { beforeSend } : {}),
        ...(model ? { model } : {}),
      }),
      resolveWorkspaceRoot: workspaceId =>
        getWorkspaceByNameOrId(workspaceId)?.rootPath ?? null,
      loadWorkspaceConfig: rootPath => loadWorkspaceConfig(rootPath),
      getDefaultLlmConnection: () => getDefaultLlmConnection(),
      stopRuntime: async runtime => {
        await getScopedLocalAppRuntimeRegistry().stopExact(
          {
            kind: 'catalog',
            accountId: runtime.identity.accountId,
            organizationId: runtime.identity.productSpaceId,
            catalogAppId: runtime.identity.artifactInstanceId,
          },
          runtime.runtimeGeneration,
        )
      },
    }
    coordinator = new LocalAppRuntimeCoordinator(adapters)
  }
  return coordinator
}

export function hasLocalAppRuntimeCoordinator(): boolean {
  return coordinator !== null
}

/** A fresh admin session (re-login / deliberate account switch) reopens the billing recovery channel (POO-256). */
export function resetLocalAppBillingChannel(): void {
  if (hasLocalAppRuntimeCoordinator()) getLocalAppRuntimeCoordinator().resetBillingChannel()
}

const runtimeScopeKey = (accountId: string, productSpaceId: string, artifactInstanceId: string): string =>
  catalogRuntimeScopeTupleKey({ accountId, productSpaceId, artifactInstanceId })

/**
 * Unified coordinator-aware teardown for scope withdrawals: revokes the
 * capability, aborts in-flight work, runs the bounded cleanup lane, stops
 * the exact process generation, clears the projection and releases state —
 * before any registry-level stop runs.
 */
export function teardownCoordinatorRuntimesForCatalogScopes(
  scopes: ReadonlyArray<{
    accountId: string
    organizationId: string
    catalogAppId: string
  }>,
  finalStatus: 'cancelled' | 'failed' | 'unknown' = 'cancelled',
): Promise<void> {
  if (!hasLocalAppRuntimeCoordinator()) return Promise.resolve()
  const keys = new Set(scopes.map(scope =>
    runtimeScopeKey(scope.accountId, scope.organizationId, scope.catalogAppId)))
  return getLocalAppRuntimeCoordinator().teardownRuntimesFor(
    runtime => keys.has(runtimeScopeKey(
      runtime.identity.accountId,
      runtime.identity.productSpaceId,
      runtime.identity.artifactInstanceId,
    )),
    finalStatus,
  )
}

export function teardownCoordinatorRuntimesForOrganization(
  accountId: string,
  organizationId: string,
  finalStatus: 'cancelled' | 'failed' | 'unknown' = 'cancelled',
): Promise<void> {
  if (!hasLocalAppRuntimeCoordinator()) return Promise.resolve()
  return getLocalAppRuntimeCoordinator().teardownRuntimesFor(
    runtime => runtime.identity.accountId === accountId
      && runtime.identity.productSpaceId === organizationId,
    finalStatus,
  )
}

export function teardownCoordinatorRuntimesForAccount(
  accountId: string,
  finalStatus: 'cancelled' | 'failed' | 'unknown' = 'cancelled',
): Promise<void> {
  if (!hasLocalAppRuntimeCoordinator()) return Promise.resolve()
  return getLocalAppRuntimeCoordinator().teardownRuntimesFor(
    runtime => runtime.identity.accountId === accountId,
    finalStatus,
  )
}

async function trustedAccessToken(accountId?: string, adminOrigin?: string): Promise<string> {
  if (!accountId || !adminOrigin || getAdminUrl() !== adminOrigin) throw new Error('Original billing context is unavailable')
  const tokens = await getCredentialManager().getAdminTokens()
  if (!tokens || tokens.userId !== accountId || getAdminUrl() !== adminOrigin) throw new Error('Original billing session was withdrawn')
  const current = await getCredentialManager().getAdminTokens()
  if (!current || current.userId !== accountId || current.accessToken !== tokens.accessToken || getAdminUrl() !== adminOrigin) throw new Error('Original billing session changed')
  return tokens.accessToken
}

async function createTrustedAdminClient(expectedOrigin?: string): Promise<AdminClient> {
  const adminUrl = getAdminUrl()
  if (!adminUrl || !expectedOrigin || adminUrl !== expectedOrigin) throw new Error('Original Polo Admin is not configured')
  return new AdminClient(adminUrl)
}

export function hasLocalAppRuntimeManager(): boolean {
  return manager !== null || scopedRegistry !== null
}

export async function shutdownLocalAppRuntime(): Promise<void> {
  // Strict order: the coordinator first revokes every capability, aborts
  // App-owned work, runs the bounded cleanup lane and stops the exact
  // process generations; the manager/registry forced cleanup then ALWAYS
  // runs — a coordinator exact-stop failure is captured and aggregated, it
  // must never skip the SIGKILL/managed-process retry paths or poison a
  // before-quit retry (see shutdownLocalAppRuntimeOwners).
  await shutdownLocalAppRuntimeOwners({
    ...(coordinator ? { coordinator } : {}),
    ...(manager ? { manager } : {}),
    ...(scopedRegistry ? { scopedRegistry } : {}),
  })
}

export { LocalAppRuntimeManager } from './manager'
export { LocalAppRuntimeError } from './runtime-error'
export { validatePoloAppManifest } from './manifest'
export {
  createCatalogLocalAppScopeKey,
  createCatalogRuntimeAppId,
  MAX_CATALOG_STATUS_SCOPES,
  PERSISTED_SCOPE_READ_CONCURRENCY,
  ScopedLocalAppRuntimeRegistry,
  validateCatalogLocalAppScope,
} from './scoped-registry'
export { catalogRuntimeScopeTupleKey } from './runtime-coordinator'
export { LocalAppRuntimeCoordinator } from './runtime-coordinator'
export type { RuntimeCoordinatorAdapters } from './runtime-coordinator'
export { AppApiCapabilityRegistry } from './app-api-capabilities'
export { AppApiRunState } from './app-api-run-state'
export { AppApiGateway } from './app-api-gateway'
