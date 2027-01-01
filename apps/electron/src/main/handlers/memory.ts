import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import {
  MemoryApiError,
  MemoryDisabledError,
  MemoryFeatureDisabledError,
  MemoryUnavailable,
} from '@polo-ai/shared/admin/memory-admin-client'
import { getMemoryAdminSessionFactory } from '@polo-ai/server-core/memory/session-funnel'
import { getAdminPersonalMemory } from '@polo-ai/shared/config'
import type { HandlerDeps } from './handler-deps'
import { deriveTrustedScopeTriple } from './tab-browser'

/**
 * POO-260 U-C11 — the personal-memory manage page's RPC family (LOCAL_ONLY;
 * see routing.ts).
 *
 * Scope discipline mirrors the first-run family: the trusted account＋
 * ProductSpace pair is derived Main-side on EVERY call
 * (deriveTrustedScopeTriple) — the renderer never names the scope and never
 * sees tokens. The MemoryAdminClient is resolved through the memory admin
 * session factory (the same factory the extraction/recall/organize funnel
 * uses) so the bearer rides the trusted Admin session.
 *
 * EVERY reply is a STRUCTURED outcome — {ok:true,data} | {ok:false,code,
 * message} — so pm_* codes survive the bridge and the renderer maps them to
 * copy. 失败三分铁律 applies here too: 基础设施故障（pm_unavailable）绝不折叠
 * 成空列表——每个 data-carrying handler wraps the client call so a fault
 * ALWAYS answers ok:false with a code (never an empty array), and the manage
 * page renders an explicit error face with retry.
 */

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.memory.VISIBILITY,
  RPC_CHANNELS.memory.CAPABILITIES,
  RPC_CHANNELS.memory.GET_SETTINGS,
  RPC_CHANNELS.memory.UPDATE_SETTINGS,
  RPC_CHANNELS.memory.LIST_ENTRIES,
  RPC_CHANNELS.memory.ENTRY_DETAIL,
  RPC_CHANNELS.memory.UPDATE_ENTRY,
  RPC_CHANNELS.memory.TRASH_ENTRY,
  RPC_CHANNELS.memory.RESTORE_ENTRY,
  RPC_CHANNELS.memory.RESTORE_ENTRY_VERSION,
  RPC_CHANNELS.memory.LIST_HISTORY,
  RPC_CHANNELS.memory.TRASH_HISTORY,
  RPC_CHANNELS.memory.RESTORE_HISTORY,
  RPC_CHANNELS.memory.LIST_SUPPRESSIONS,
  RPC_CHANNELS.memory.RELEASE_SUPPRESSION,
  RPC_CHANNELS.memory.LIST_ORGANIZE_RUNS,
] as const

export type MemoryOutcome<T> = { ok: true; data: T } | { ok: false; code: string; message: string }

const NOT_SIGNED_IN: MemoryOutcome<never> = { ok: false, code: 'not_signed_in', message: 'not signed in' }

/** 失败三分→结构化码（§4：任何 catch 不得把故障折叠成空列表/成功形状）。 */
export function memoryErrorToOutcome(error: unknown): { ok: false; code: string; message: string } {
  if (error instanceof MemoryDisabledError) return { ok: false, code: 'pm_disabled', message: error.message }
  if (error instanceof MemoryFeatureDisabledError) return { ok: false, code: 'pm_feature_disabled', message: error.message }
  if (error instanceof MemoryUnavailable) return { ok: false, code: 'pm_unavailable', message: error.message }
  if (error instanceof MemoryApiError) return { ok: false, code: error.code, message: error.message }
  return { ok: false, code: 'pm_unknown', message: error instanceof Error ? error.message : String(error) }
}

export interface MemoryHandlerDeps {
  windowManager?: HandlerDeps['windowManager']
}

export function registerMemoryHandlers(server: RpcServer, deps: MemoryHandlerDeps = {}): void {
  const scopeOf = async (webContentsId: number | null | undefined) => {
    const triple = await deriveTrustedScopeTriple(webContentsId, deps.windowManager)
    return triple ? { accountId: triple.accountId, productSpaceId: triple.productSpaceId } : null
  }

  const clientOf = async (webContentsId: number | null | undefined) => {
    const scope = await scopeOf(webContentsId)
    if (!scope) return { scope: null, client: null } as const
    const factory = getMemoryAdminSessionFactory()
    if (!factory) return { scope, client: null } as const
    const client = await factory(scope)
    return { scope, client } as const
  }

  const withClient = async <T>(
    webContentsId: number | null | undefined,
    run: (client: NonNullable<Awaited<ReturnType<typeof clientOf>>['client']>, scope: { accountId: string; productSpaceId: string }) => Promise<T>,
  ): Promise<MemoryOutcome<T>> => {
    try {
      const { scope, client } = await clientOf(webContentsId)
      if (!scope || !client) return NOT_SIGNED_IN
      return { ok: true, data: await run(client, scope) }
    } catch (error) {
      return memoryErrorToOutcome(error)
    }
  }

  // Cheap LOCAL gate（不发网络）：已登录＋运营开。管理面在用户开关关闭的
  // 冻结态仍然可达（MEM-29：可看、可删）——visible 不读开关。
  server.handle(RPC_CHANNELS.memory.VISIBILITY, async (ctx) => {
    const scope = await scopeOf(ctx.webContentsId)
    return { visible: scope !== null && getAdminPersonalMemory() }
  })

  server.handle(RPC_CHANNELS.memory.CAPABILITIES, async (ctx) => {
    return await withClient(ctx.webContentsId, (client, scope) => client.getCapabilities(scope.productSpaceId))
  })

  server.handle(RPC_CHANNELS.memory.GET_SETTINGS, async (ctx) => {
    return await withClient(ctx.webContentsId, (client, scope) => client.getSettings(scope.productSpaceId))
  })

  server.handle(RPC_CHANNELS.memory.UPDATE_SETTINGS, async (ctx, input: { enabled?: unknown }) => {
    if (typeof input?.enabled !== 'boolean') {
      return { ok: false as const, code: 'pm_validation_error', message: 'enabled must be a boolean' }
    }
    return await withClient(ctx.webContentsId, (client, scope) => client.updateSettings(scope.productSpaceId, input.enabled as boolean))
  })

  server.handle(RPC_CHANNELS.memory.LIST_ENTRIES, async (ctx, input: {
    q?: unknown
    category?: unknown
    layer?: unknown
    status?: unknown
    cursor?: unknown
    limit?: unknown
  }) => {
    return await withClient(ctx.webContentsId, (client, scope) => client.listEntries(scope.productSpaceId, {
      ...(typeof input?.q === 'string' && input.q.length > 0 ? { q: input.q } : {}),
      ...(input?.category === 'preference' || input?.category === 'ongoing' || input?.category === 'lesson' || input?.category === 'background'
        ? { category: input.category }
        : {}),
      ...(input?.layer === 'global' || input?.layer === 'project' ? { layer: input.layer } : {}),
      ...(input?.status === 'active' || input?.status === 'archived' || input?.status === 'trashed' ? { status: input.status } : {}),
      ...(typeof input?.cursor === 'string' && input.cursor.length > 0 ? { cursor: input.cursor } : {}),
      ...(typeof input?.limit === 'number' && Number.isFinite(input.limit) ? { limit: Math.min(Math.max(Math.trunc(input.limit), 1), 100) } : {}),
    }))
  })

  server.handle(RPC_CHANNELS.memory.ENTRY_DETAIL, async (ctx, input: { entryId?: unknown }) => {
    if (typeof input?.entryId !== 'string' || input.entryId.length === 0) {
      return { ok: false as const, code: 'pm_validation_error', message: 'entryId is required' }
    }
    return await withClient(ctx.webContentsId, async (client, scope) => {
      // 三个读合一次往返（详情抽屉：条目＋历史版本＋相关的 N 条默认展开）。
      // 批 3 复查 P1-7：不折叠故障——503/网络故障走 ok:false 错误面（同文件
      // 头注铁律：任何 catch 不得把故障折叠成空列表），绝不伪装成空版本/空相关。
      const [entry, versions, related] = await Promise.all([
        client.getEntry(scope.productSpaceId, input.entryId as string),
        client.listEntryVersions(scope.productSpaceId, input.entryId as string),
        client.listRelatedEntries(scope.productSpaceId, input.entryId as string),
      ])
      return { entry, versions, related }
    })
  })

  server.handle(RPC_CHANNELS.memory.UPDATE_ENTRY, async (ctx, input: {
    entryId?: unknown
    title?: unknown
    body?: unknown
    expectedRevision?: unknown
  }) => {
    if (typeof input?.entryId !== 'string' || typeof input?.expectedRevision !== 'number') {
      return { ok: false as const, code: 'pm_validation_error', message: 'entryId and expectedRevision are required' }
    }
    return await withClient(ctx.webContentsId, (client, scope) => client.updateEntry(scope.productSpaceId, input.entryId as string, {
      ...(typeof input.title === 'string' ? { title: input.title } : {}),
      ...(typeof input.body === 'string' ? { body: input.body } : {}),
      expectedRevision: input.expectedRevision as number,
    }))
  })

  server.handle(RPC_CHANNELS.memory.TRASH_ENTRY, async (ctx, input: { entryId?: unknown; expectedRevision?: unknown }) => {
    if (typeof input?.entryId !== 'string' || typeof input?.expectedRevision !== 'number') {
      return { ok: false as const, code: 'pm_validation_error', message: 'entryId and expectedRevision are required' }
    }
    return await withClient(ctx.webContentsId, (client, scope) => client.trashEntry(scope.productSpaceId, input.entryId as string, input.expectedRevision as number))
  })

  server.handle(RPC_CHANNELS.memory.RESTORE_ENTRY, async (ctx, input: { entryId?: unknown; expectedRevision?: unknown }) => {
    if (typeof input?.entryId !== 'string' || typeof input?.expectedRevision !== 'number') {
      return { ok: false as const, code: 'pm_validation_error', message: 'entryId and expectedRevision are required' }
    }
    return await withClient(ctx.webContentsId, (client, scope) => client.restoreEntry(scope.productSpaceId, input.entryId as string, input.expectedRevision as number))
  })

  server.handle(RPC_CHANNELS.memory.RESTORE_ENTRY_VERSION, async (ctx, input: {
    entryId?: unknown
    version?: unknown
    expectedRevision?: unknown
  }) => {
    if (typeof input?.entryId !== 'string' || typeof input?.version !== 'number' || typeof input?.expectedRevision !== 'number') {
      return { ok: false as const, code: 'pm_validation_error', message: 'entryId, version and expectedRevision are required' }
    }
    return await withClient(ctx.webContentsId, (client, scope) => client.restoreEntryVersion(scope.productSpaceId, input.entryId as string, input.version as number, input.expectedRevision as number))
  })

  server.handle(RPC_CHANNELS.memory.LIST_HISTORY, async (ctx, input: {
    q?: unknown
    sinceDays?: unknown
    cursor?: unknown
    limit?: unknown
  }) => {
    return await withClient(ctx.webContentsId, (client, scope) => client.listHistory(scope.productSpaceId, {
      ...(typeof input?.q === 'string' && input.q.length > 0 ? { q: input.q } : {}),
      ...(typeof input?.sinceDays === 'number' && Number.isFinite(input.sinceDays) && input.sinceDays > 0 ? { sinceDays: input.sinceDays } : {}),
      ...(typeof input?.cursor === 'string' && input.cursor.length > 0 ? { cursor: input.cursor } : {}),
      ...(typeof input?.limit === 'number' && Number.isFinite(input.limit) ? { limit: Math.min(Math.max(Math.trunc(input.limit), 1), 100) } : {}),
    }))
  })

  server.handle(RPC_CHANNELS.memory.TRASH_HISTORY, async (ctx, input: { digestId?: unknown }) => {
    if (typeof input?.digestId !== 'string' || input.digestId.length === 0) {
      return { ok: false as const, code: 'pm_validation_error', message: 'digestId is required' }
    }
    return await withClient(ctx.webContentsId, (client, scope) => client.trashHistoryItem(scope.productSpaceId, input.digestId as string))
  })

  server.handle(RPC_CHANNELS.memory.RESTORE_HISTORY, async (ctx, input: { digestId?: unknown }) => {
    if (typeof input?.digestId !== 'string' || input.digestId.length === 0) {
      return { ok: false as const, code: 'pm_validation_error', message: 'digestId is required' }
    }
    // 批 3 复查 P2-j：恢复历史提炼＝重新进入检索范围（客户端 restoreHistoryItem
    // 批 3 已备；admin 路由上线即通——此前该动作根本没有 RPC 面）。
    return await withClient(ctx.webContentsId, (client, scope) => client.restoreHistoryItem(scope.productSpaceId, input.digestId as string))
  })

  server.handle(RPC_CHANNELS.memory.LIST_SUPPRESSIONS, async (ctx) => {
    return await withClient(ctx.webContentsId, (client, scope) => client.listSuppressions(scope.productSpaceId, false))
  })

  server.handle(RPC_CHANNELS.memory.RELEASE_SUPPRESSION, async (ctx, input: { suppressionId?: unknown }) => {
    if (typeof input?.suppressionId !== 'string' || input.suppressionId.length === 0) {
      return { ok: false as const, code: 'pm_validation_error', message: 'suppressionId is required' }
    }
    return await withClient(ctx.webContentsId, (client, scope) => client.releaseSuppression(scope.productSpaceId, input.suppressionId as string))
  })

  server.handle(RPC_CHANNELS.memory.LIST_ORGANIZE_RUNS, async (ctx) => {
    return await withClient(ctx.webContentsId, (client, scope) => client.listOrganizeRuns(scope.productSpaceId))
  })
}
