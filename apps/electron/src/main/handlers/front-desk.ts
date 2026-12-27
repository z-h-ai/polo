import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from './handler-deps'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.messaging.PIN_CONNECTOR_CHANNEL,
  RPC_CHANNELS.messaging.UNPIN_CONNECTOR_CHANNEL,
  RPC_CHANNELS.messaging.LIST_CONNECTOR_PINS,
] as const

export interface FrontDeskHandlerDeps {
  messagingRegistry?: HandlerDeps['messagingRegistry']
}

interface BindingStoreAccess {
  bind(workspaceId: string, sessionId: string, platform: string, channelId: string, channelName?: string, config?: Record<string, unknown>, threadId?: number, pinned?: boolean): unknown
  unbind(platform: string, channelId: string, threadId?: number): boolean
  findByChannel(platform: string, channelId: string, threadId?: number): { sessionId: string; pinned?: boolean; channelName?: string } | undefined
  findBySession(sessionId: string): Array<{ platform: string; channelId: string; pinned?: boolean; sessionId: string }>
}

const CONNECTOR_NOT_CONNECTED = 'CONNECTOR_NOT_CONNECTED'

/** Structural narrowing to the binding store (the registry owns the gateway). */
function bindingStore(deps: FrontDeskHandlerDeps, workspaceId: string): BindingStoreAccess | null {
  const concrete = deps.messagingRegistry as {
    getBindingStore?: (ws: string) => BindingStoreAccess
  } | undefined
  return concrete?.getBindingStore?.(workspaceId) ?? null
}

function readRow(scope: { accountId: string; productSpaceId: string }, platform: string) {
  try {
    const connectorId = platform === 'lark' ? 'feishu' : platform
    const { readConnectorInstances } = require('@polo-ai/shared/connectors/storage') as typeof import('@polo-ai/shared/connectors/storage')
    return readConnectorInstances(scope.accountId, scope.productSpaceId)
      .find(row => row.connectorId === connectorId) ?? null
  } catch {
    return null
  }
}

/**
 * POO-514 V8 — the session menu's 钉住/解除钉住/列表 handlers.
 *
 * pin: reads the channel id from the CONNECTED connector row's owner.ids[0]
 * (the claimed master's platform-side id), writes a binding with
 * `pinned: true` + final_only (钉住=以后这个聊天软件发的消息都进这个会话).
 * Not connected → CONNECTOR_NOT_CONNECTED (renderer turns it into「去连接」).
 *
 * unpin: unbinds by (platform, channelId). The channelId is resolved the
 * same way (from the row), so the caller only passes sessionId+platform.
 *
 * listPins: reads the binding store for pinned===true bindings.
 */
export function registerFrontDeskHandlers(server: RpcServer, deps: FrontDeskHandlerDeps = {}): void {
  const resolveWorkspace = (): string | null => {
    // The front desk pins target the ACTIVE workspace. The messaging
    // registry's workspaces map has one gateway per workspace; the active
    // fence's workspace is the routing target.
    try {
      const { getRuntimeActiveProductSpace } = require('@polo-ai/server-core/runtime/product-space-executions') as typeof import('@polo-ai/server-core/runtime/product-space-executions')
      void getRuntimeActiveProductSpace()
    } catch {
      // Ignore.
    }
    // The workspace id comes from the request's webContents mapping. The
    // handlers' deps.windowManager can resolve it; the pin RPC carries it.
    return null
  }

  const workspaceFromCtx = (webContentsId: number | null | undefined, deps2: { windowManager?: { getWorkspaceForWindow(webContentsId: number): string | null } }): string | null => {
    return deps2.windowManager?.getWorkspaceForWindow?.(webContentsId ?? 0) ?? null
  }

  server.handle(RPC_CHANNELS.messaging.PIN_CONNECTOR_CHANNEL, async (ctx, sessionId: unknown, platform: unknown) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('FRONT_DESK_SESSION_INVALID')
    if (typeof platform !== 'string' || !['lark', 'wechat', 'wecom'].includes(platform)) {
      throw new Error('FRONT_DESK_PLATFORM_INVALID')
    }
    const workspaceId = workspaceFromCtx(ctx.webContentsId, deps as unknown as { windowManager?: { getWorkspaceForWindow(webContentsId: number): string | null } })
    if (!workspaceId) throw new Error(CONNECTOR_NOT_CONNECTED)
    const store = bindingStore(deps, workspaceId)
    if (!store) throw new Error(CONNECTOR_NOT_CONNECTED)

    // The scope: the connector row's owner.ids[0] is the channelId.
    // We derive the scope from the connector store's own scope chain —
    // the ACTIVE workspace maps to exactly one (account, space) pair.
    const { getRuntimeActiveProductSpaceScope } = require('@polo-ai/server-core/runtime/product-space-executions') as typeof import('@polo-ai/server-core/runtime/product-space-executions')
    const scope = getRuntimeActiveProductSpaceScope()
    if (!scope) throw new Error(CONNECTOR_NOT_CONNECTED)
    const row = readRow(scope, platform)
    if (!row || row.status !== 'connected') throw new Error(CONNECTOR_NOT_CONNECTED)
    const channelId = row.owner?.ids[0]
    if (!channelId) throw new Error(CONNECTOR_NOT_CONNECTED)

    store.bind(workspaceId, sessionId, platform, channelId, undefined, { responseMode: 'final_only' }, undefined, true)
    return { ok: true, channelId }
  })

  server.handle(RPC_CHANNELS.messaging.UNPIN_CONNECTOR_CHANNEL, async (ctx, platform: unknown) => {
    if (typeof platform !== 'string' || !['lark', 'wechat', 'wecom'].includes(platform)) {
      throw new Error('FRONT_DESK_PLATFORM_INVALID')
    }
    const workspaceId = workspaceFromCtx(ctx.webContentsId, deps as unknown as { windowManager?: { getWorkspaceForWindow(webContentsId: number): string | null } })
    if (!workspaceId) throw new Error(CONNECTOR_NOT_CONNECTED)
    const store = bindingStore(deps, workspaceId)
    if (!store) throw new Error(CONNECTOR_NOT_CONNECTED)
    const { getRuntimeActiveProductSpaceScope } = require('@polo-ai/server-core/runtime/product-space-executions') as typeof import('@polo-ai/server-core/runtime/product-space-executions')
    const scope = getRuntimeActiveProductSpaceScope()
    if (!scope) throw new Error(CONNECTOR_NOT_CONNECTED)
    const row = readRow(scope, platform)
    if (!row?.owner?.ids[0]) throw new Error(CONNECTOR_NOT_CONNECTED)

    store.unbind(platform, row.owner.ids[0])
    return { ok: true }
  })

  server.handle(RPC_CHANNELS.messaging.LIST_CONNECTOR_PINS, async (ctx) => {
    const workspaceId = workspaceFromCtx(ctx.webContentsId, deps as unknown as { windowManager?: { getWorkspaceForWindow(webContentsId: number): string | null } })
    if (!workspaceId) return { pins: [] }
    const store = bindingStore(deps, workspaceId)
    if (!store) return { pins: [] }
    const pinned = store.findBySession('').filter(() => false) // findBySession only searches by session; we need all bindings
    void pinned
    // The binding store doesn't expose "all pinned" — enumerate via the
    // active space's connector rows and check each channel for pinned.
    const { getRuntimeActiveProductSpaceScope } = require('@polo-ai/server-core/runtime/product-space-executions') as typeof import('@polo-ai/server-core/runtime/product-space-executions')
    const scope = getRuntimeActiveProductSpaceScope()
    if (!scope) return { pins: [] }
    const pins: Array<{ sessionId: string; platform: string; channelName?: string; pinnedAt: number }> = []
    for (const platform of ['lark', 'wechat', 'wecom'] as const) {
      const row = readRow(scope, platform)
      if (!row?.owner?.ids[0]) continue
      const binding = store.findByChannel(platform, row.owner.ids[0])
      if (binding?.pinned === true) {
        pins.push({ sessionId: binding.sessionId, platform, channelName: row.owner.ids[0], pinnedAt: Date.now() })
      }
    }
    return { pins }
  })

  void resolveWorkspace
}
