import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import { createProductSpaceContextKey } from '@polo-ai/shared/product-spaces'
import {
  dismissFirstRunSetup,
  dismissInsight,
  dismissFirstRunSuggestion,
  deleteUserNoteEntry,
  removeUserNoteEntryNoLedger,
  FIRST_INSIGHT_MAX_RUNS_PER_SPACE,
  getFirstRunSuggestions,
  getFrontDeskExcludedProjects,
  getSetupEntry,
  getUserNoteEntries,
  getDismissedInsightIds,
  setFirstRunSuggestions,
  setFrontDeskExcludedProjects,
  shouldShowFirstRunSetup,
  updateSetupEntry,
  upsertUserNoteEntry,
} from '@polo-ai/shared/config'
import { pushTyped } from '@polo-ai/server-core/transport'
import { join } from 'node:path'
import type { FirstInsightCancelResult, FirstInsightStartResult } from '@polo-ai/shared/protocol'
import type { HandlerDeps } from './handler-deps'
import { deriveTrustedScopeTriple, type TrustedScopeTriple } from './tab-browser'
import { startFirstInsightRun, type FirstInsightRunHandle } from '../connectors/first-insight-engine'
import { listVisibleProjectsForScope } from '@polo-ai/server-core/project-members/project-context-resolver'
import { applyInsightEntriesToMemory } from '@polo-ai/server-core/memory/insight-reroute'
import { getMemoryAdminSessionFactory } from '@polo-ai/server-core/memory/session-funnel'
import { appendMemoryLog } from '@polo-ai/server-core/memory/internal-log'
import { getAdminPersonalMemory, getMemorySpaceSwitch, resolveLegacyNotesFrozen } from '@polo-ai/shared/config'
import { createFeishuConnectorDataPlane } from '../connectors/feishu-data-plane'
import { createDingtalkConnectorDataPlane } from '../connectors/dingtalk-data-plane'
import { createWecomConnectorDataPlane } from '../connectors/wecom-data-plane'

/**
 * POO-260 U-C9 装配判定：记忆通道对该空间是否接通（与 SessionManager 的
 * memoryChannelScopeFor 同源语义——trusted scope 权威、运营开、用户开关缓存
 * 非关）。缓存无行＝未知：按「未接通」保守处理（省调用且不伪造开）。
 */
function memoryChannelActiveFor(contextKey: string, productSpaceId: string): boolean {
  if (!productSpaceId) return false
  if (!getAdminPersonalMemory()) return false
  return getMemorySpaceSwitch(contextKey)?.enabled === true
}

/** 每次自取新鉴权客户端（工厂每调用重解析令牌；null＝未装配/未登录）。 */
async function resolveMemoryAdminClient(accountId: string, productSpaceId: string) {
  const factory = getMemoryAdminSessionFactory()
  if (!factory) return null
  return await factory({ accountId, productSpaceId })
}

/**
 * POO-260 U-C10（D9 备注处置）：已登录且运营开 → 备注通道冻结（唯一主人
 * 改为记忆管理面）。GET 返回空清单；写类拒绝（coded error）。与迁移是否
 * 完成、每空间开关是否开都无关；未登录旧行为原样（MEM-41）。
 * 批 3 复查 P3：单一来源＝shared 的 resolveLegacyNotesFrozen（判定语义
 * 只写它一处）；本装配面只收敛空值。
 */
function legacyNotesFrozen(accountId: string | null | undefined): boolean {
  return resolveLegacyNotesFrozen({ accountId: accountId ?? null })
}

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.preferences.SHOULD_SHOW_SETUP,
  RPC_CHANNELS.preferences.DISMISS_SETUP,
  RPC_CHANNELS.preferences.GET_USER_NOTE_ENTRIES,
  RPC_CHANNELS.preferences.UPSERT_USER_NOTE_ENTRY,
  RPC_CHANNELS.preferences.DELETE_USER_NOTE_ENTRY,
  RPC_CHANNELS.preferences.GET_FIRST_RUN_SUGGESTIONS,
  RPC_CHANNELS.preferences.DISMISS_FIRST_RUN_SUGGESTION,
  // POO-516 V14 (删除 ledger) — the channel existed since V14; the V16 修复轮
  // adds it to the profile list it was missing from (the handler was live).
  RPC_CHANNELS.preferences.DISMISS_INSIGHT,
  RPC_CHANNELS.preferences.GET_FRONT_DESK_EXCLUDED_PROJECTS,
  RPC_CHANNELS.preferences.SET_FRONT_DESK_EXCLUDED_PROJECTS,
  RPC_CHANNELS.insight.START,
  RPC_CHANNELS.insight.CANCEL,
] as const

/** R2 B1: the module-level run registry shared by the RPC handler and the trigger. */
const sharedInsightRuns = new Map<string, FirstInsightRunHandle>()

export interface FirstRunHandlerDeps {
  windowManager?: HandlerDeps['windowManager']
  /** POO-516 V13: runHeadlessCompletion + the session/project lookups. */
  sessionManager?: HandlerDeps['sessionManager']
}

const FIRST_RUN_SCOPE_REQUIRED = 'FIRST_RUN_SCOPE_REQUIRED'

/**
 * POO-516 V2 — first-run SETUP + 首次认识 handlers (LOCAL_ONLY, GUI group).
 *
 * Scope discipline mirrors the connectors family: the trusted
 * account+ProductSpace pair is derived Main-side on EVERY call
 * (deriveTrustedScopeTriple) and turned into the versioned context key — the
 * renderer never names the scope. A signed-out local-account window has no
 * first-run state: reads answer falsy/empty, writes fail closed
 * (FIRST_RUN_SCOPE_REQUIRED).
 *
 * insight:start is a V2 PLACEHOLDER (the engine arrives with V13): it accepts
 * and reports `{ started: false, unsupported: true }` so an early renderer
 * call degrades honestly instead of hanging; insight:cancel answers
 * `{ cancelled: false }` for the same reason. V13 keeps the channels and the
 * scope discipline, replacing only the bodies.
 */
export function registerFirstRunHandlers(server: RpcServer, deps: FirstRunHandlerDeps = {}): void {
  // 批 3 复查 P3：scope 解析一次带回 key＋accountId（legacyNotesFrozen 单一
  // 来源需要真 accountId，不再拿 contextKey 字符串冒充）。
  const scopeKey = async (webContentsId: number | null | undefined): Promise<{ key: string; accountId: string } | null> => {
    const triple = await deriveTrustedScopeTriple(webContentsId, deps.windowManager)
    if (!triple) return null
    return { key: createProductSpaceContextKey(triple.accountId, triple.productSpaceId), accountId: triple.accountId }
  }

  server.handle(RPC_CHANNELS.preferences.SHOULD_SHOW_SETUP, async (ctx) => {
    const scope = await scopeKey(ctx.webContentsId)
    if (!scope) return false
    return shouldShowFirstRunSetup(scope.key)
  })

  server.handle(RPC_CHANNELS.preferences.DISMISS_SETUP, async (ctx) => {
    const scope = await scopeKey(ctx.webContentsId)
    if (!scope) throw new Error(FIRST_RUN_SCOPE_REQUIRED)
    dismissFirstRunSetup(scope.key)
    return { success: true }
  })

  server.handle(RPC_CHANNELS.preferences.GET_USER_NOTE_ENTRIES, async (ctx) => {
    const scope = await scopeKey(ctx.webContentsId)
    if (!scope) return []
    // POO-260 U-C10：已登录且运营开 → 备注冻结，管理面为唯一查看处（空清单）。
    if (legacyNotesFrozen(scope.accountId)) return []
    return getUserNoteEntries(scope.key)
  })

  server.handle(RPC_CHANNELS.preferences.UPSERT_USER_NOTE_ENTRY, async (ctx, rawEntry: unknown) => {
    const scope = await scopeKey(ctx.webContentsId)
    if (!scope) throw new Error(FIRST_RUN_SCOPE_REQUIRED)
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      throw new Error('FIRST_RUN_NOTE_INVALID')
    }
    const entry = rawEntry as {
      id?: unknown
      text?: unknown
      source?: unknown
      updatedAt?: unknown
      origin?: unknown
    }
    if (typeof entry.id !== 'string' || typeof entry.text !== 'string'
      || (entry.source !== 'insight' && entry.source !== 'user')
      || typeof entry.updatedAt !== 'number' || !Number.isFinite(entry.updatedAt)) {
      throw new Error('FIRST_RUN_NOTE_INVALID')
    }
    // POO-260 U-C10：已登录且运营开 → 备注写通道冻结（管理面取代手写入口）。
    if (legacyNotesFrozen(scope.accountId)) throw new Error('MEMORY_CHANNEL_OWNS_NOTES')
    return upsertUserNoteEntry(scope.key, {
      id: entry.id,
      text: entry.text,
      source: entry.source,
      updatedAt: entry.updatedAt,
      ...(typeof entry.origin === 'string' ? { origin: entry.origin } : {}),
    })
  })

  server.handle(RPC_CHANNELS.preferences.DELETE_USER_NOTE_ENTRY, async (ctx, rawId: unknown) => {
    const scope = await scopeKey(ctx.webContentsId)
    if (!scope) throw new Error(FIRST_RUN_SCOPE_REQUIRED)
    if (typeof rawId !== 'string' || rawId.length === 0) {
      throw new Error('FIRST_RUN_NOTE_INVALID')
    }
    // POO-260 U-C10：已登录且运营开 → 备注删通道冻结（删除走记忆管理面回收站）。
    if (legacyNotesFrozen(scope.accountId)) throw new Error('MEMORY_CHANNEL_OWNS_NOTES')
    return deleteUserNoteEntry(scope.key, rawId)
  })

  server.handle(RPC_CHANNELS.preferences.GET_FIRST_RUN_SUGGESTIONS, async (ctx) => {
    const scope = await scopeKey(ctx.webContentsId)
    if (!scope) return []
    return getFirstRunSuggestions(scope.key)
  })

  server.handle(RPC_CHANNELS.preferences.DISMISS_FIRST_RUN_SUGGESTION, async (ctx, rawId: unknown) => {
    const scope = await scopeKey(ctx.webContentsId)
    if (!scope) throw new Error(FIRST_RUN_SCOPE_REQUIRED)
    if (typeof rawId !== 'string' || rawId.length === 0) {
      throw new Error('FIRST_RUN_SUGGESTION_INVALID')
    }
    return dismissFirstRunSuggestion(scope.key, rawId)
  })

  server.handle(RPC_CHANNELS.preferences.GET_FRONT_DESK_EXCLUDED_PROJECTS, async (ctx) => {
    const scope = await scopeKey(ctx.webContentsId)
    if (!scope) return []
    return getFrontDeskExcludedProjects(scope.key)
  })

  server.handle(RPC_CHANNELS.preferences.SET_FRONT_DESK_EXCLUDED_PROJECTS, async (ctx, rawIds: unknown) => {
    const scope = await scopeKey(ctx.webContentsId)
    if (!scope) throw new Error(FIRST_RUN_SCOPE_REQUIRED)
    if (!Array.isArray(rawIds) || rawIds.some(id => typeof id !== 'string')) {
      throw new Error('FIRST_RUN_EXCLUDED_PROJECTS_INVALID')
    }
    return setFrontDeskExcludedProjects(scope.key, rawIds)
  })

  // POO-516 V13/R2 B1: the REAL insight engine. The scope proof arrives (the
  // run is space-scoped); the run registry is module-level (shared with the
  // connectors' connect-success trigger).
  server.handle(RPC_CHANNELS.insight.START, async (ctx): Promise<FirstInsightStartResult> => {
    const sm = deps.sessionManager
    if (!sm) return { started: false, unsupported: true }
    const triple = await deriveTrustedScopeTriple(ctx.webContentsId, deps.windowManager)
    if (!triple) return { started: false }
    const started = maybeStartFirstInsightRun({
      server,
      sessionManager: sm,
      triple,
      runs: sharedInsightRuns,
    })
    return { started }
  })

  server.handle(RPC_CHANNELS.preferences.DISMISS_INSIGHT, async (ctx, deletedIds: unknown) => {
    const triple = await deriveTrustedScopeTriple(ctx.webContentsId, deps.windowManager)
    if (!triple) throw new Error('FIRST_RUN_SCOPE_REQUIRED')
    const key = createProductSpaceContextKey(triple.accountId, triple.productSpaceId)
    const ids = Array.isArray(deletedIds) ? deletedIds.filter((id): id is string => typeof id === 'string') : []
    dismissInsight(key, ids)
    return { ok: true }
  })

  server.handle(RPC_CHANNELS.insight.CANCEL, async (ctx): Promise<FirstInsightCancelResult> => {
    const triple = await deriveTrustedScopeTriple(ctx.webContentsId, deps.windowManager)
    if (!triple) return { cancelled: false }
    const key = createProductSpaceContextKey(triple.accountId, triple.productSpaceId)
    const run = sharedInsightRuns.get(key)
    if (!run) return { cancelled: false }
    run.cancel()
    return { cancelled: true }
  })

  // V13: the handler needs the server for progress pushes — expose it for
  // the "以后连上再补" trigger in connectors.ts (same registration closure).
  void (server as RpcServer & { __firstRunServerMarker?: boolean })
}

/**
 * POO-516 R2 B1 — the "以后连上再补" trigger, shared by the insight:start RPC
 * and the connectors' connect-success path. Starts the first-insight run for
 * the scope when: not already running for this space AND the per-space run
 * budget (每空间 2 次) has room. ALL other state (insightDoneAt / 删掉不补 /
 * empty-run skipping) lives in the engine. Fire-and-forget safe: returns
 * whether a run actually started; progress rides the same push channel.
 */
export function maybeStartFirstInsightRun(input: {
  server: RpcServer
  sessionManager: HandlerDeps['sessionManager']
  triple: Omit<TrustedScopeTriple, 'workspaceId'> & { workspaceId?: string }
  runs?: Map<string, FirstInsightRunHandle>
}): boolean {
  const sm = input.sessionManager
  if (!sm) return false
  const triple = input.triple
  const key = createProductSpaceContextKey(triple.accountId, triple.productSpaceId)
  const insightRuns = input.runs ?? sharedInsightRuns
  // Already running for this space → dedupe (节流避免并发).
  if (insightRuns.has(key)) return false
  // 删掉不补 / 每空间 2 次 (the budget counter itself; see the engine's
  // reserve-on-first-hit for what actually consumes it).
  if ((getSetupEntry(key).insightRunCount ?? 0) >= FIRST_INSIGHT_MAX_RUNS_PER_SPACE) {
    return false
  }

  // The data planes (only CONNECTED sources join the run).
  const planes = {
    ...createFeishuConnectorDataPlane(),
    ...createDingtalkConnectorDataPlane(),
    ...createWecomConnectorDataPlane(),
  }
  const scopeArg = { accountId: triple.accountId, productSpaceId: triple.productSpaceId }
  const sources = [
    { id: 'feishu', connected: planes.feishuConnected, search: planes.feishuSearch },
    { id: 'dingtalk', connected: planes.dingtalkConnected, search: planes.dingtalkSearch },
    { id: 'wecom', connected: planes.wecomConnected, search: planes.wecomSearch },
  ]
    .filter(source => {
      try { return source.connected(scopeArg) } catch { return false }
    })
    .map(source => ({
      id: source.id,
      search: async (query: string) => {
        const result = await source.search({ accountId: triple.accountId, productSpaceId: triple.productSpaceId, query })
        if (!result.ok) return []
        return (result.hits ?? []).map(hit => ({
          title: hit.title ?? '',
          ...(hit.snippet !== undefined ? { snippet: hit.snippet } : {}),
        }))
      },
    }))
  // R2 P2 (空跑不烧额度): with NOTHING connected there is nothing to learn —
  // don't even start (the run would settle 'empty' without consuming the
  // reserve, but skipping the spawn keeps the log honest too).
  if (sources.length === 0) return false

  // Representative queries: 最近 3 项目名 + 最近 2 会话标题, fallback 空间名.
  const representativeQueries = async (): Promise<string[]> => {
    try {
      const projects = await listVisibleProjectsForScope(scopeArg)
      const projectNames = (projects ?? []).slice(0, 3).map(p => p.name)
      const recentSessions = triple.workspaceId
        ? sm.getSessions(triple.workspaceId)
            .filter(s => s.projectId !== null && s.name)
            .slice(0, 2)
            .map(s => s.name!)
        : []
      const queries = [...projectNames, ...recentSessions]
      if (queries.length > 0) return queries
    } catch {
      // Listing failed → the space-name fallback below.
    }
    return [triple.productSpaceId]
  }

  // 批 3 复查 P1-9：冻结事实（legacyNotesFrozen＝已登录＋运营开，与
  // resolveLegacyNotesFrozen 同一裁决）与「冻结且通道未接通」组合。
  const frozen = legacyNotesFrozen(triple.accountId)
  // 批 3 终轮 P2-b：冻结且通道未接通 → 不启动引擎（额度留给通道接通后）——
  // 此前照常搜连接器＋调 mini＋reserveRun、写入却 no-op，两个自动触发源每
  // 次重试直到 2 次额度耗尽，该空间首识永远不会再经记忆链路入库。
  if (frozen && !memoryChannelActiveFor(key, triple.productSpaceId)) {
    appendMemoryLog({
      v: 1,
      ts: Date.now(),
      kind: 'skip',
      spaceKey: { accountId: triple.accountId, productSpaceId: triple.productSpaceId },
      outcome: 'frozen_channel_inactive',
    })
    return false
  }

  const handle: FirstInsightRunHandle = startFirstInsightRun({
    contextKey: key,
    sources,
    representativeQueries,
    // POO-516 修复轮（P1-6）: the REAL candidate projects — the synthesis
    // prompt lists these ids and the parse strips anything else.
    candidateProjects: async () => {
      try {
        const rows = await listVisibleProjectsForScope(scopeArg)
        return (rows ?? []).map(row => ({ projectId: row.id, name: row.name }))
      } catch {
        return []
      }
    },
    runCompletion: async (prompt) => await sm.runHeadlessCompletion({
      workspaceRootPath: (sm as unknown as { runtimeWorkspace?: { rootPath: string } }).runtimeWorkspace?.rootPath
        ?? join(process.cwd(), '.polo-front-desk'),
      prompt,
      mini: true,
      purpose: 'first-insight',
      // POO-516 修复轮（P1-5b）: the insight calls ride the same scope
      // billing hooks as the front desk (裁决 1 — admin-managed billed).
      billingScope: scopeArg,
    }),
    getDismissedIds: () => getDismissedInsightIds(key),
    // POO-260 U-C9：记忆通道接通（已登录＋运营开＋该空间开关缓存为开）→
    // 产出改道记忆沉淀链路（批量应用、sourceKind='insight'、指纹抑制命中
    // 不入库）。
    // 批 3 复查 P1-9：legacyNotesFrozen（已登录＋运营开）为真时**禁止写
    // notesByContext**——此态下 GET 冻结返回 []、迁移步 1 已按 context 收尾，
    // 引擎写回的条目本机不可见、永不上云＝迁移后孤儿。通道未接通（开关缓存
    // 未知/为关）→ 不写也不 markInsightDone（本轮产出不落任何存储，如实）。
    // 未冻结（未登录/运营未配）→ 原 notesByContext 路径逐字保留（MEM-41）。
    writeToMemory: memoryChannelActiveFor(key, triple.productSpaceId)
      ? async insightEntries => {
          const client = await resolveMemoryAdminClient(triple.accountId, triple.productSpaceId)
          if (!client) throw new Error('memory admin client unavailable')
          return await applyInsightEntriesToMemory({
            client,
            spaceKey: { accountId: triple.accountId, productSpaceId: triple.productSpaceId },
            entries: insightEntries.map(entry => ({ id: entry.id, text: entry.text })),
            // 批 3 复查 P3：kind 'insight' 内部记录（MEM-44 追溯）。
            appendLog: entry => appendMemoryLog(entry),
          })
        }
        : undefined,
    getRunCount: () => getSetupEntry(key).insightRunCount ?? 0,
    reserveRun: () => {
      updateSetupEntry(key, { insightRunCount: (getSetupEntry(key).insightRunCount ?? 0) + 1 })
    },
    markInsightDone: () => {
      updateSetupEntry(key, { insightDoneAt: Date.now() })
    },
    readNotes: () => getUserNoteEntries(key),
    // 批 3 复查 P1-9：冻结态禁止写 notesByContext——到这里必然通道已接通
    // （frozenAndInactive 已在装配口 return false），writeInsightNotes 仅作
    // 改道失败的安全兜底面，照旧 no-op 防孤儿。
    writeInsightNotes: frozen
      ? () => {}
      : (insightEntries) => {
      // 修复轮（P2 replace 语义 + R2 repro c）: REPLACE the insight-sourced
      // set — stale entries from an earlier run that this run did not
      // re-produce are REMOVED via the LEDGER-FREE removal: an entry the
      // ENGINE supersedes is not a USER deletion (ledgering it would make
      // 删掉不补 permanent for the engine's own past output). The user's
      // own notes and real deletions are untouched.
      const newIds = new Set(insightEntries.map(entry => entry.id))
      for (const entry of getUserNoteEntries(key)) {
        if (entry.source === 'insight' && !newIds.has(entry.id)) {
          removeUserNoteEntryNoLedger(key, entry.id)
        }
      }
      for (const entry of insightEntries) {
        upsertUserNoteEntry(key, entry)
      }
    },
    writeSuggestions: (suggestions) => {
      setFirstRunSuggestions(key, suggestions)
    },
    progress: (p) => {
      try {
        if (triple.workspaceId !== undefined) {
          pushTyped(input.server, RPC_CHANNELS.insight.PROGRESS, { to: 'workspace', workspaceId: triple.workspaceId }, p)
        }
      } catch {
        // The renderer may have closed; the run continues.
      }
    },
  })
  insightRuns.set(key, handle)
  void handle.done.finally(() => { insightRuns.delete(key) })
  return true
}

