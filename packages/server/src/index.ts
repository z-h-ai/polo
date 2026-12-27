#!/usr/bin/env bun
import { attachDesktopManagedRuntime } from '@polo-ai/server-core/runtime/cli-managed-client'
/**
 * @polo-ai/server — standalone headless Polo AI server.
 *
 * Usage:
 *   POLO_AI_SERVER_TOKEN=<secret> bun run packages/server/src/index.ts
 *
 * Environment:
 *   POLO_AI_SERVER_TOKEN         — required bearer token for client auth
 *   POLO_AI_RPC_HOST             — bind address (default: 127.0.0.1)
 *   POLO_AI_RPC_PORT             — bind port (default: 9100)
 *   POLO_AI_RPC_TLS_CERT         — path to PEM certificate file (enables TLS/wss)
 *   POLO_AI_RPC_TLS_KEY          — path to PEM private key file (required with cert)
 *   POLO_AI_RPC_TLS_CA           — path to PEM CA chain file (optional)
 *   POLO_AI_APP_ROOT             — app root path (default: cwd)
 *   POLO_AI_RESOURCES_PATH       — resources path (default: cwd/resources)
 *   POLO_AI_IS_PACKAGED          — 'true' for production (default: false)
 *   POLO_AI_VERSION              — app version (default: 0.0.0-dev)
 *   POLO_AI_DEBUG                — 'true' for debug logging
 *   POLO_AI_WEBUI_DIR            — path to built web UI assets (enables web UI on RPC port)
 *   POLO_AI_WEBUI_PASSWORD       — optional shorter password for web login (falls back to POLO_AI_SERVER_TOKEN)
 *   POLO_AI_WEBUI_SECURE_COOKIE  — optional true/false override for the session cookie Secure flag
 *   POLO_AI_WEBUI_WS_URL         — optional browser-facing ws:// or wss:// URL returned by /api/config
 *   POLO_AI_MESSAGING_WA_WORKER  — absolute path to worker.cjs (default: packages/messaging-whatsapp-worker/dist/worker.cjs)
 *   POLO_AI_MESSAGING_NODE_BIN   — Node binary used to spawn the WhatsApp worker (default: node)
 */

import { join } from 'node:path'
import { readFileSync, existsSync } from 'node:fs'
import { version as packageVersion } from '../package.json'
import { enableDebug } from '@polo-ai/shared/utils/debug'
import { bootstrapServer, startHealthHttpServer, generateServerToken } from '@polo-ai/server-core/bootstrap'
import { validateSession, createWebuiHandler, nodeHttpAdapter } from '@polo-ai/server-core/webui'
import type { WebuiHandler } from '@polo-ai/server-core/webui'
import {
  getCredentialManager,
  setInvocationCredential,
  type StoredCredential,
} from '@polo-ai/shared/credentials'
import {
  getWorkspaces,
  setInvocationLlmConnections,
} from '@polo-ai/shared/config'
import { CONFIG_DIR } from '@polo-ai/shared/config/paths'
import { RootedSessionStorage } from '@polo-ai/shared/sessions'
import { processIdentityMatches } from '@polo-ai/shared/utils'
import { createMessagingBootstrap, type MessagingBootstrapHandle } from '@polo-ai/messaging-gateway'

// --generate-token: print a crypto-random token and exit
if (process.argv.includes('--generate-token')) {
  console.log(generateServerToken())
  process.exit(0)
}
import type { WsRpcTlsOptions } from '@polo-ai/server-core/transport'
import { registerCoreRpcHandlers, registerCliExecutionHandlers, cleanupSessionFileWatchForClient } from '@polo-ai/server-core/handlers/rpc'
import { CliExecutionAuthority, ownedCliExecutionBroker, type CliExecutionBootstrap, SessionManager, setSessionPlatform, setSessionRuntimeHooks } from '@polo-ai/server-core/sessions'
import { initModelRefreshService, setFetcherPlatform } from '@polo-ai/server-core/model-fetchers'
import { setSearchPlatform, setImageProcessor } from '@polo-ai/server-core/services'
import type { HandlerDeps } from '@polo-ai/server-core/handlers'

process.env.POLO_AI_IS_PACKAGED ??= 'false'

type CliRuntimeConfig = CliExecutionBootstrap
let cliAuthority: CliExecutionAuthority | undefined
let managedRuntimeLink: Awaited<ReturnType<typeof attachDesktopManagedRuntime>> | undefined

const isCliOneShot = process.env.POLO_AI_RUNTIME_PROFILE === 'cli-one-shot'
if (isCliOneShot && process.platform !== 'win32') {
  process.umask(0o077)
}
let cliRuntimeConfig: CliRuntimeConfig | undefined
let cliInvocationCredential: StoredCredential | undefined
let cliOwnerConfig: {
  pid: number
  ownerFile: string
  leaseId: string
  processIdentity: string
} | undefined
let cliParentDeath: Promise<void> | undefined

async function readCliBootstrapFromParentPipe(): Promise<void> {
  const reader = Bun.stdin.stream().getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (!buffer.includes('\n')) {
    const { done, value } = await reader.read()
    if (done) throw new Error('CLI parent pipe closed before runtime bootstrap')
    buffer += decoder.decode(value, { stream: true })
    if (buffer.length > 1024 * 1024) throw new Error('CLI runtime bootstrap payload is too large')
  }
  const line = buffer.slice(0, buffer.indexOf('\n'))
  const parsed = JSON.parse(line) as {
    runtimeConfig?: CliRuntimeConfig
    credential?: StoredCredential
    owner?: typeof cliOwnerConfig
  }
  if (!parsed.runtimeConfig || !parsed.owner) {
    throw new Error('Incomplete CLI runtime bootstrap payload')
  }
  cliRuntimeConfig = parsed.runtimeConfig
  cliInvocationCredential = parsed.credential
  cliOwnerConfig = parsed.owner
  cliParentDeath = (async () => {
    while (true) {
      const { done } = await reader.read()
      if (done) return
    }
  })()
}

if (isCliOneShot) {
  try {
    await readCliBootstrapFromParentPipe()
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid CLI runtime bootstrap payload')
    process.exit(1)
  }
  const runtimeConfig = cliRuntimeConfig
  if (
    !runtimeConfig?.sessionsRoot
    || !runtimeConfig.controlledRoot
    || !runtimeConfig.workspace?.id
    || !runtimeConfig.workspace?.rootPath
  ) {
    console.error('Incomplete CLI runtime configuration')
    process.exit(1)
  }
  cliRuntimeConfig = runtimeConfig
  try {
    if (runtimeConfig.desktopManaged) {
      managedRuntimeLink = await attachDesktopManagedRuntime(runtimeConfig.desktopManaged)
      cliAuthority = CliExecutionAuthority.fromDesktopBroker(runtimeConfig, cliOwnerConfig!, managedRuntimeLink)
      cliInvocationCredential = { value: managedRuntimeLink.descriptor.capability }
    } else cliAuthority = ownedCliExecutionBroker.admit(runtimeConfig, cliOwnerConfig!)
    void cliParentDeath?.then(() => cliAuthority?.revoke(), () => cliAuthority?.revoke())
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid CLI authority')
    process.exit(1)
  }
  if (runtimeConfig.connection) {
    setInvocationLlmConnections([runtimeConfig.connection], runtimeConfig.connection.slug)
    if (cliInvocationCredential) {
      setInvocationCredential(
        {
          type: runtimeConfig.connection.authType === 'oauth' ? 'llm_oauth' : 'llm_api_key',
          connectionSlug: runtimeConfig.connection.slug,
        },
        cliInvocationCredential,
      )
    }
  }
}

// Prevent unhandled rejections from crashing the server.
// SDK subprocess abort can reject promises that propagate up unhandled;
// Bun (unlike Node) terminates the process on unhandled rejections by default.
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason)
  console.error(`[server] Unhandled rejection (caught, not crashing): ${msg}`)
})

if (process.env.POLO_AI_DEBUG === 'true' || process.env.POLO_AI_DEBUG === '1') {
  enableDebug()
}

function parseOptionalBooleanEnv(name: string, value: string | undefined): boolean | undefined {
  if (value == null || value.trim() === '') return undefined

  const normalized = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false

  console.error(`Invalid ${name}: expected one of true/false/1/0/yes/no/on/off.`)
  process.exit(1)
}

function parseOptionalWebSocketUrl(name: string, value: string | undefined): string | undefined {
  if (value == null || value.trim() === '') return undefined

  try {
    const url = new URL(value)
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
      throw new Error('must use ws:// or wss://')
    }
    return value
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`Invalid ${name}: ${message}`)
    process.exit(1)
  }
}

// In dev (monorepo), bundled assets root is the repo root (4 levels up from this file).
// In packaged mode, use POLO_AI_BUNDLED_ASSETS_ROOT env or cwd.
const bundledAssetsRoot = process.env.POLO_AI_BUNDLED_ASSETS_ROOT
  ?? join(import.meta.dir, '..', '..', '..', '..')

// TLS configuration — when cert + key paths are provided, server listens on wss://
let tls: WsRpcTlsOptions | undefined
const tlsCertPath = process.env.POLO_AI_RPC_TLS_CERT
const tlsKeyPath = process.env.POLO_AI_RPC_TLS_KEY
if (tlsCertPath || tlsKeyPath) {
  if (!tlsCertPath || !tlsKeyPath) {
    console.error('TLS requires both POLO_AI_RPC_TLS_CERT and POLO_AI_RPC_TLS_KEY.')
    process.exit(1)
  }
  tls = {
    cert: readFileSync(tlsCertPath),
    key: readFileSync(tlsKeyPath),
    ...(process.env.POLO_AI_RPC_TLS_CA ? { ca: readFileSync(process.env.POLO_AI_RPC_TLS_CA) } : {}),
  }
}

// Web UI configuration
const webuiDir = process.env.POLO_AI_WEBUI_DIR || undefined
const webuiEnabled = webuiDir && existsSync(webuiDir)
const webuiSecureCookies = parseOptionalBooleanEnv('POLO_AI_WEBUI_SECURE_COOKIE', process.env.POLO_AI_WEBUI_SECURE_COOKIE)
const webuiWsUrl = parseOptionalWebSocketUrl('POLO_AI_WEBUI_WS_URL', process.env.POLO_AI_WEBUI_WS_URL)
const serverToken = process.env.POLO_AI_SERVER_TOKEN

// ---------------------------------------------------------------------------
// Create WebUI handler early so it can be embedded in the WsRpcServer.
// The handler is a pure function — it doesn't need the session manager yet
// because health checks are injected lazily via getHealthCheck().
// ---------------------------------------------------------------------------

let webuiHandler: WebuiHandler | null = null
let webuiNodeHandler: ReturnType<typeof nodeHttpAdapter> | undefined

// Health check is injected lazily — the session manager isn't ready until
// after bootstrap completes, but the handler captures the closure.
let healthCheckFn: (() => { status: string }) | null = null

if (!isCliOneShot && webuiEnabled && serverToken) {
  const rpcPort = parseInt(process.env.POLO_AI_RPC_PORT ?? '9100', 10)
  const rpcProtocol = tls ? 'wss' as const : 'ws' as const

  webuiHandler = createWebuiHandler({
    webuiDir: webuiDir!,
    secret: serverToken,
    password: process.env.POLO_AI_WEBUI_PASSWORD || undefined,
    secureCookies: webuiSecureCookies,
    publicWsUrl: webuiWsUrl,
    wsProtocol: rpcProtocol,
    // WebUI is served on the same port as WS — wsPort matches the RPC port
    wsPort: rpcPort,
    getHealthCheck: () => healthCheckFn?.() ?? { status: 'starting' },
    logger: { info: console.log, warn: console.warn, error: console.error } as any,
  })

  webuiNodeHandler = nodeHttpAdapter(webuiHandler.fetch)
}

// Resolve WhatsApp worker paths up-front so the helper + Docker env stay in sync.
// The worker is a Node subprocess — Bun cannot run it directly — so we must
// pass an explicit `nodeBin` (Electron defaults nodeBin to process.execPath
// which is correct there but wrong under Bun).
const waWorkerEntry = process.env.POLO_AI_MESSAGING_WA_WORKER
  ?? join(bundledAssetsRoot, 'packages', 'messaging-whatsapp-worker', 'dist', 'worker.cjs')
const waNodeBin = process.env.POLO_AI_MESSAGING_NODE_BIN ?? 'node'

// Built inside createHandlerDeps (needs sessionManager), populated with the WS
// publisher after bootstrapServer resolves.
let messagingHandle: MessagingBootstrapHandle | null = null

const instance = await (async () => {
  try {
    return await bootstrapServer<SessionManager, HandlerDeps>({
      bundledAssetsRoot,
      serverVersion: process.env.POLO_AI_VERSION ?? packageVersion,
      tls,
      bootstrapSharedConfig: !isCliOneShot,
      useServerLock: !isCliOneShot,
      startModelRefresh: !isCliOneShot,
      shutdownDrainMs: isCliOneShot ? 0 : undefined,
      // When web UI is enabled, accept JWT session cookies on WebSocket upgrade
      validateSessionCookie: webuiEnabled && serverToken
        ? async (cookieHeader) => {
            const session = await validateSession(cookieHeader, serverToken)
            return session !== null
          }
        : undefined,
      // Embed the WebUI HTTP handler on the WS server's port
      httpHandler: webuiNodeHandler,
      applyPlatformToSubsystems: (platform) => {
        setFetcherPlatform(platform)
        setSessionPlatform(platform)
        setSessionRuntimeHooks({
          updateBadgeCount: () => {},
          captureException: (error) => {
            const err = error instanceof Error ? error : new Error(String(error))
            platform.captureError?.(err)
          },
        })
        setSearchPlatform(platform)
        setImageProcessor(platform.imageProcessor)
      },
      initModelRefreshService: () => isCliOneShot ? {
        startAll: () => {},
        stopAll: () => {},
      } : initModelRefreshService(async (slug: string) => {
        const manager = getCredentialManager()
        const [apiKey, oauth] = await Promise.all([
          manager.getLlmApiKey(slug).catch(() => null),
          manager.getLlmOAuth(slug).catch(() => null),
        ])
        return {
          apiKey: apiKey ?? undefined,
          oauthAccessToken: oauth?.accessToken,
          oauthRefreshToken: oauth?.refreshToken,
          oauthIdToken: oauth?.idToken,
        }
      }),
      createSessionManager: () => isCliOneShot
        ? new SessionManager({
            profile: 'cli-one-shot',
            cliAuthority,
            sessionStorage: new RootedSessionStorage(cliRuntimeConfig!.sessionsRoot, {
              secrets: cliInvocationCredential
                ? [
                    cliInvocationCredential.value,
                    cliInvocationCredential.refreshToken,
                    cliInvocationCredential.clientSecret,
                    cliInvocationCredential.idToken,
                    cliInvocationCredential.awsSessionToken,
                  ]
                : [],
              controlledRoot: cliRuntimeConfig!.controlledRoot,
            }),
            workspace: cliRuntimeConfig!.workspace,
          })
        : new SessionManager(),
      bindRpcServer: (sm, server) => sm.setRpcServer(server),
      createHandlerDeps: ({ sessionManager, platform, oauthFlowStore }) => {
        if (!isCliOneShot) {
          messagingHandle = createMessagingBootstrap({
            sessionManager,
            credentialManager: getCredentialManager(),
            getMessagingDir: (wsId: string) =>
              // 跟随配置目录（POO-551），未设置时仍是 ~/.polo-ai
              join(CONFIG_DIR, 'workspaces', wsId, 'messaging'),
            // Headless has no legacy messaging dir — workspaces start clean.
            whatsapp: {
              workerEntry: waWorkerEntry,
              nodeBin: waNodeBin,
              pairingMode: 'qr',
            },
          })
        }
        return {
          sessionManager,
          sessionStorage: sessionManager.sessionStorage,
          platform,
          oauthFlowStore,
          messagingRegistry: messagingHandle?.registry,
        }
      },
      registerAllRpcHandlers: isCliOneShot
        ? (server, deps) => registerCliExecutionHandlers(server, deps, cliAuthority!)
        : registerCoreRpcHandlers,
      setSessionEventSink: (sessionManager, sink) => {
        if (!messagingHandle) {
          // createHandlerDeps always runs before setSessionEventSink, but be
          // defensive in case bootstrapServer's ordering ever changes.
          sessionManager.setEventSink(sink)
          return
        }
        sessionManager.setEventSink(messagingHandle.wrapSink(sink))
      },
      initializeSessionManager: async (sessionManager) => {
        await sessionManager.initialize()
      },
      cleanupSessionManager: async (sessionManager) => {
        try {
          if (isCliOneShot) {
            await sessionManager.cancelAllProcessing()
          }
          await sessionManager.flushAllSessions()
        } finally {
          await sessionManager.cleanup()
        }
      },
      cleanupClientResources: cleanupSessionFileWatchForClient,
    })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
})()

// ---------------------------------------------------------------------------
// Messaging post-bootstrap: bind the WS publisher and initialize local
// workspaces. Remote-owned workspaces are skipped because their messaging
// runs on the remote server.
// ---------------------------------------------------------------------------
if (messagingHandle !== null) {
  const handle: MessagingBootstrapHandle = messagingHandle
  handle.setPublisher(instance.wsServer.push.bind(instance.wsServer))
  try {
    const localWorkspaceIds = getWorkspaces()
      .filter((ws) => !ws.remoteServer)
      .map((ws) => ws.id)
    await handle.initializeWorkspaces(localWorkspaceIds)
  } catch (error) {
    console.error('[messaging] Workspace initialization failed:', error)
  }
}

// Wire up the lazy health check now that the session manager is ready
if (webuiHandler) {
  const { getHealthCheck } = await import('@polo-ai/server-core/handlers/rpc/server')
  const depsLike = { sessionManager: instance.sessionManager } as any
  healthCheckFn = () => getHealthCheck(depsLike)

  // Wire up OAuth callback deps so /api/oauth/callback works
  const { getSourceCredentialManager, loadWorkspaceSources } = await import('@polo-ai/shared/sources')
  const { getWorkspaceByNameOrId } = await import('@polo-ai/shared/config')
  const { pushTyped } = await import('@polo-ai/server-core/transport')
  const { RPC_CHANNELS } = await import('@polo-ai/shared/protocol')

  webuiHandler.setOAuthCallbackDeps({
    flowStore: instance.oauthFlowStore,
    credManager: getSourceCredentialManager(),
    sessionManager: instance.sessionManager,
    pushSourcesChanged: (workspaceId: string) => {
      const ws = getWorkspaceByNameOrId(workspaceId)
      const sources = ws ? loadWorkspaceSources(ws.rootPath) : []
      pushTyped(instance.wsServer, RPC_CHANNELS.sources.CHANGED, { to: 'workspace', workspaceId }, workspaceId, sources)
    },
  })
}

// Start HTTP health endpoint if POLO_AI_HEALTH_PORT is set
const healthPort = parseInt(process.env.POLO_AI_HEALTH_PORT ?? '0', 10)
const healthServer = await startHealthHttpServer({
  port: healthPort,
  deps: { sessionManager: instance.sessionManager },
  wsServer: instance.wsServer,
  platform: instance.platform,
})

const serverProto = instance.protocol === 'wss' ? 'https' : 'http'
console.log(`POLO_AI_SERVER_URL=${instance.protocol}://${instance.host}:${instance.port}`)
console.log(`POLO_AI_SERVER_TOKEN=${instance.token}`)
if (webuiHandler) {
  console.log(`POLO_AI_WEBUI_URL=${serverProto}://0.0.0.0:${instance.port}`)
}

// Block binding to a non-localhost address without TLS — tokens would be sent in cleartext.
// Override with --allow-insecure-bind for explicitly trusted networks.
const isLocalBind = instance.host === '127.0.0.1' || instance.host === 'localhost' || instance.host === '::1'
if (!isLocalBind && instance.protocol === 'ws') {
  if (process.argv.includes('--allow-insecure-bind')) {
    console.warn(
      '\n⚠️  WARNING: Server is listening on a network address without TLS.\n' +
      '   Authentication tokens will be sent in cleartext.\n' +
      '   Set POLO_AI_RPC_TLS_CERT and POLO_AI_RPC_TLS_KEY to enable wss://.\n'
    )
  } else {
    console.error(
      '\n❌  Refusing to bind to a network address without TLS.\n' +
      '   Authentication tokens would be sent in cleartext.\n\n' +
      '   Options:\n' +
      '     1. Set POLO_AI_RPC_TLS_CERT and POLO_AI_RPC_TLS_KEY to enable wss://\n' +
      '     2. Pass --allow-insecure-bind to override (NOT recommended for production)\n'
    )
    await instance.stop()
    process.exit(1)
  }
}

let shutdownPromise: Promise<void> | null = null
const shutdown = (): Promise<void> => {
  if (shutdownPromise) return shutdownPromise
  cliAuthority?.revoke()
  shutdownPromise = (async () => {
    webuiHandler?.dispose()
    healthServer?.stop()
    if (messagingHandle) {
      try {
        await messagingHandle.dispose()
      } catch (error) {
        console.error('[messaging] dispose failed:', error)
      }
    }
    await instance.stop()
    managedRuntimeLink?.close()
  })()
  return shutdownPromise
}

const shutdownAndExit = async () => {
  try {
    await shutdown()
    process.exit(0)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}

process.on('SIGINT', shutdownAndExit)
process.on('SIGTERM', shutdownAndExit)

if (isCliOneShot) {
  const ownerPid = cliOwnerConfig?.pid
  const ownerFile = cliOwnerConfig?.ownerFile
  const leaseId = cliOwnerConfig?.leaseId
  const ownerProcessIdentity = cliOwnerConfig?.processIdentity

  if (
    typeof ownerPid !== 'number'
    || !Number.isInteger(ownerPid)
    || ownerPid <= 0
    || !ownerFile
    || !leaseId
    || !ownerProcessIdentity
  ) {
    console.error('Incomplete CLI owner supervision configuration')
    await shutdown()
    process.exit(1)
  }

  let ownerLossHandled = false
  const handleOwnerLoss = async () => {
    if (ownerLossHandled) return
    cliAuthority?.revoke()
    ownerLossHandled = true
    clearInterval(ownerMonitor)
    try {
      await instance.sessionManager.cancelAllProcessing()
      await shutdown()
      process.exit(0)
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      process.exit(1)
    }
  }

  const ownerMonitor = setInterval(async () => {
    try { cliAuthority!.assertActive() } catch { await handleOwnerLoss(); return }
    const ownerAlive = process.ppid === ownerPid
      && processIdentityMatches(ownerPid, ownerProcessIdentity)

    let leaseMatches = false
    try {
      const owner = JSON.parse(readFileSync(ownerFile, 'utf-8')) as { leaseId?: string }
      leaseMatches = owner.leaseId === leaseId
    } catch {
      leaseMatches = false
    }

    if (!ownerAlive || !leaseMatches) {
      await handleOwnerLoss()
    }
  }, 1000)
  ownerMonitor.unref()
  void cliParentDeath?.then(handleOwnerLoss, handleOwnerLoss)
}
