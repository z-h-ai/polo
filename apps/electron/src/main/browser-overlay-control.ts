/**
 * POO-265 U3b: the desktop half of the agent overlay capsule's
 * 接管 / 交还 / 停止 buttons.
 *
 * The overlay BrowserView is a native view without the app's RPC bridge, so
 * its buttons come in as plain `ipcMain.handle` invocations (registered by
 * `BrowserPaneManager.registerOverlayIpc`, which validates the sender). This
 * module then routes them into the U3a `sessions.browserControl` RPC over the
 * desktop's EXISTING transports — no new protocol:
 *
 *  - Local sessions (bare session keys): a loopback {@link WsRpcClient} to
 *    this app's own WS server, the same shape as
 *    `validateAdminSessionAfterResume` in main/index.ts. The handshake binds
 *    the session's workspace (L) so the RPC's session-scope assertions
 *    resolve the caller; the client is created per invocation and destroyed
 *    after it (same connect/invoke/destroy pattern as `server:invokeOnServer`).
 *
 *  - Remote sessions (`remote:<ws>:<sid>` owner keys, the spelling BPM keeps
 *    on `boundSessionId`): `connectToRemote` to the owning workspace's remote
 *    server with its mirror workspace id — the same path session transfer
 *    uses. The session lives on that server, so the RPC must run there.
 *    U3b r1 (review M3): `<ws>` is the REMOTE mirror id `R`, which no local
 *    record matches by id/name — it is resolved back to the owning local
 *    workspace via the shared `resolveWorkspaceIds` helper (decision B id
 *    mapping, the same lookup `BrowserAreaManager.resolveAreaIds` uses).
 */

import { RPC_CHANNELS } from '../shared/types'
import type { AgentBrowserControlMode } from '@polo-ai/shared/agent/browser-tools'
import { CodedError } from '@polo-ai/shared/protocol'
import { getWorkspaces } from '@polo-ai/shared/config'
import { parseBrowserOwnerKey } from '@polo-ai/server-core/domain'
import { mainLog } from './logger'
import { resolveWorkspaceIds } from './workspace-id-lookup'

/** Connection details of the app's own embedded WS server. */
export interface LocalServerEndpoint {
  protocol: string
  port: number
  token: string
}

let localServerEndpoint: LocalServerEndpoint | null = null

/**
 * Capture the local server endpoint once the embedded server instance is up
 * (main/index.ts, where the other module-level refs are assigned).
 */
export function setLocalServerEndpoint(endpoint: LocalServerEndpoint | null): void {
  localServerEndpoint = endpoint
}

async function invokeOnLocalServer(input: { sessionId: string; workspaceId: string | null; mode: AgentBrowserControlMode }): Promise<{ mode: AgentBrowserControlMode }> {
  if (!localServerEndpoint) {
    throw new Error('Local server endpoint is not available yet')
  }
  const { WsRpcClient } = await import('../transport/client')
  // Loopback to our own WS server, handshake-bound to the session's workspace
  // so `resolveCallerWorkspaceId` resolves the caller scope (validate-admin
  // resume check uses the same client shape). Loopback TLS is self-signed —
  // skip rejection like every other loopback/remote client here.
  const client = new WsRpcClient(`${localServerEndpoint.protocol}://127.0.0.1:${localServerEndpoint.port}`, {
    token: localServerEndpoint.token,
    workspaceId: input.workspaceId ?? undefined,
    autoReconnect: false,
    mode: 'local',
    tlsRejectUnauthorized: false,
    requestTimeout: 15_000,
    connectTimeout: 10_000,
  })
  const connected = await new Promise<boolean>((resolve) => {
    const timeout = setTimeout(() => resolve(false), 10_000)
    const unsub = client.onConnectionStateChanged((state) => {
      if (state.status === 'connected') {
        clearTimeout(timeout)
        unsub()
        resolve(true)
      } else if (state.status === 'failed') {
        clearTimeout(timeout)
        unsub()
        resolve(false)
      }
    })
    client.connect()
  })
  if (!connected) {
    const error = client.getConnectionState().lastError?.message ?? 'Connection to the local server failed'
    client.destroy()
    throw new Error(error)
  }
  try {
    return (await client.invoke(RPC_CHANNELS.sessions.BROWSER_CONTROL, input.sessionId, input.mode)) as { mode: AgentBrowserControlMode }
  } finally {
    client.destroy()
  }
}

async function invokeOnRemoteServer(input: { workspaceId: string; sessionId: string; mode: AgentBrowserControlMode }): Promise<{ mode: AgentBrowserControlMode }> {
  // U3b r1 (review M3): `input.workspaceId` is the REMOTE mirror id `R` from
  // the `remote:R:<sid>` owner key — no local record matches it by id or name
  // (`getWorkspaceByNameOrId` would always miss). Resolve it back to the
  // local workspace whose remote server hosts the session (decision B id
  // mapping; a local id would match the first branch and work unchanged).
  const resolved = resolveWorkspaceIds(input.workspaceId, getWorkspaces())
  const remoteServer = resolved.workspace?.remoteServer
  if (!remoteServer) {
    throw new CodedError('BROWSER_NO_CAPABLE_CLIENT',
      `No local workspace (or remote server) matches the remote session workspace "${input.workspaceId}"; the browser-control request cannot be routed.`)
  }
  const { connectToRemote } = await import('./handlers/workspace')
  const { client, error } = await connectToRemote(remoteServer.url, remoteServer.token, remoteServer.remoteWorkspaceId)
  if (!client) {
    throw new Error(error ?? 'Connection to the session workspace failed')
  }
  try {
    return (await client.invoke(RPC_CHANNELS.sessions.BROWSER_CONTROL, input.sessionId, input.mode)) as { mode: AgentBrowserControlMode }
  } finally {
    client.destroy()
  }
}

/**
 * Build the invoker injected into `BrowserPaneManager.registerOverlayIpc`.
 * One function instance for the process lifetime; every invocation opens its
 * own (short-lived) client connection.
 */
export function createBrowserControlInvoker(): (input: { sessionKey: string; workspaceId: string | null; mode: AgentBrowserControlMode }) => Promise<{ mode: AgentBrowserControlMode }> {
  return async (input) => {
    // U1b r2 normalization: one owner-key parser for every consumer.
    const remote = parseBrowserOwnerKey(input.sessionKey)
    if (remote) {
      mainLog.info(`[browser-overlay-control] ${input.mode} → remote workspace ${remote.workspaceId} session ${remote.sessionId}`)
      return await invokeOnRemoteServer({ workspaceId: remote.workspaceId, sessionId: remote.sessionId, mode: input.mode })
    }
    mainLog.info(`[browser-overlay-control] ${input.mode} → local server session ${input.sessionKey} (workspace ${input.workspaceId ?? 'none'})`)
    return await invokeOnLocalServer({ sessionId: input.sessionKey, workspaceId: input.workspaceId, mode: input.mode })
  }
}
