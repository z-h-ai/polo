import { app, ipcMain, shell } from 'electron'
import { join } from 'node:path'
import { deflateRaw } from 'node:zlib'
import { SDK_CHANNEL } from '../../../../packages/sdk/src/protocol'
import { AppSdkBridge } from './app-sdk-bridge'
import { AppSdkImageService } from './app-sdk-image'
import { AppSdkPublish, PUBLISH_PROVIDER, type PublishTokenStore } from './app-sdk-publish'
import { AppSdkSessionManager, createPiSandboxBackendFactory } from './app-sdk-session'
import {
  createCatalogRuntimeAppId, getLocalAppDataDir, getLocalAppRuntimeCoordinator, getLocalAppVersionDir,
  getScopedLocalAppRuntimeRegistry,
} from './local-app-runtime'
import { issuePublishTicket } from '@polo-ai/server-core/runtime/publish-binding'
import { getRuntimeActiveProductSpace, isRuntimeFenceBoundToAccount, isRuntimeOfflineReadOnly, isRuntimeProductSpaceRestricted, isSwitchInProgress } from '@polo-ai/server-core/runtime/product-space-executions'
import { getCredentialManager } from '@polo-ai/shared/credentials'
import { mainLog } from './logger'
let bridge: AppSdkBridge | undefined
let workspaceForHost: (id: number) => string | null = () => null
export function setAppSdkWorkspaceResolver(resolver: typeof workspaceForHost): void { workspaceForHost = resolver }

/** AirDrop tokens live in the encrypted credential store, one record per Polo account. */
function createPublishTokenStore(): PublishTokenStore {
  const manager = getCredentialManager()
  const id = (accountId: string) => ({ type: 'publish_token' as const, accountId, name: PUBLISH_PROVIDER })
  return {
    async get(accountId) {
      const credential = await manager.get(id(accountId))
      if (!credential || typeof credential.value !== 'string' || !credential.value || !credential.publishAccountId) return null
      return {
        token: credential.value,
        account: { id: credential.publishAccountId, name: credential.publishAccountName ?? 'AirDrop user' },
        ...(credential.publishTokenId ? { tokenId: credential.publishTokenId } : {}),
      }
    },
    async set(accountId, record) {
      await manager.set(id(accountId), {
        value: record.token,
        publishAccountId: record.account.id,
        publishAccountName: record.account.name,
        ...(record.tokenId ? { publishTokenId: record.tokenId } : {}),
      })
    },
    async delete(accountId) {
      // The general delete is best-effort; a binding that survives "forget" must not be reported as gone.
      await manager.delete(id(accountId))
      if (await manager.get(id(accountId))) throw new Error('Publish token remains after deletion')
    },
  }
}

let publish: AppSdkPublish | undefined
/**
 * POO-286 U5: the process-wide `AppSdkPublish` singleton. The App bridge and
 * the main-assistant host tool executor share one token store and one ticket
 * issuer, so a binding made through either surface works for both.
 */
export function getAppSdkPublish(): AppSdkPublish {
  if (!publish) {
    publish = new AppSdkPublish({
      tokenStore: createPublishTokenStore(),
      // The Admin session owner issues the single sign-on ticket for the signed-in account.
      ticketIssuer: accountId => issuePublishTicket(accountId),
      // Main's outbound HTTP is the global fetch (proxy-aware), as for every other Admin call.
      // Node's fetch takes a byte array as a body; the DOM lib's `BodyInit` is narrower on paper only.
      fetch: (url, request) => fetch(url, request as RequestInit),
      deflate: data => new Promise((resolve, reject) => deflateRaw(data, (error, result) => error ? reject(error) : resolve(result))),
      log: message => mainLog.info(message),
    })
  }
  return publish
}

export function getAppSdkBridge(): AppSdkBridge {
  if (!bridge) {
    const coordinator = getLocalAppRuntimeCoordinator()
    const imageService = new AppSdkImageService()
    const sessionManager = new AppSdkSessionManager({
      imageService,
      backendFactory: createPiSandboxBackendFactory({
        coordinator,
        hostRuntime: {
          appRootPath: app.isPackaged ? app.getAppPath() : process.cwd(),
          resourcesPath: process.resourcesPath,
          isPackaged: app.isPackaged,
        },
      }),
    })
    bridge = new AppSdkBridge({
      coordinator,
      dispatchBrowserImage: (runtime, body, signal, current) => coordinator.dispatchBrowserImage(runtime, body, signal, current),
      imageService,
      sessionManager,
      preloadPath: join(__dirname, 'app-sdk-preload.cjs'),
      workspaceForHost: id => workspaceForHost(id),
      scopeCurrent: runtime => !isSwitchInProgress() && !isRuntimeOfflineReadOnly() && !isRuntimeProductSpaceRestricted(runtime.identity.productSpaceId)
        && isRuntimeFenceBoundToAccount(runtime.identity.accountId) && getRuntimeActiveProductSpace() === runtime.identity.productSpaceId
        && getScopedLocalAppRuntimeRegistry().getScopeGeneration({ kind: 'catalog', accountId: runtime.identity.accountId, organizationId: runtime.identity.productSpaceId, catalogAppId: runtime.identity.artifactInstanceId }) === runtime.scopeGeneration,
      // Isolated by App instance × space × account, without the version: upgrades and re-login keep the data.
      storageRoot: identity => join(getLocalAppDataDir(createCatalogRuntimeAppId({
        kind: 'catalog', accountId: identity.accountId, organizationId: identity.productSpaceId, catalogAppId: identity.artifactInstanceId,
      })), 'sdk-storage'),
      // Read-only installed version directory for bundled `<bundleDir>/skills/`.
      bundleRoot: identity => getLocalAppVersionDir(createCatalogRuntimeAppId({
        kind: 'catalog', accountId: identity.accountId, organizationId: identity.productSpaceId, catalogAppId: identity.artifactInstanceId,
      }), identity.version),
      showItemInFolder: path => shell.showItemInFolder(path),
      publish: getAppSdkPublish(),
    })
    ipcMain.handle(SDK_CHANNEL, (event, request, attachNonce) => bridge!.invoke(event, request, attachNonce).catch((error: unknown) => {
      // POO-252: never swallow bridge crashes silently — log before mapping to host_failed.
      console.error('[app-sdk] bridge invoke crashed', error instanceof Error ? (error.stack ?? error.message) : String(error))
      return { ok: false, error: { code: 'host_failed' } }
    }))
  }
  return bridge
}
