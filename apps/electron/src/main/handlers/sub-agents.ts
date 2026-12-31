import {
  CodedError,
  RPC_CHANNELS,
  type SubAgentErrorCode,
} from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import {
  deleteUserSubAgent,
  listUserSubAgents,
  saveUserSubAgent,
  setUserSubAgentEnabled,
  UserSubAgentStoreError,
} from '@polo-ai/shared/agent/delegate/library/user-store'
import { listEffectiveOfficialSubAgents } from '@polo-ai/shared/agent/delegate/library/official'
import { isReservedSubAgentName } from '@polo-ai/shared/agent/delegate/library/normalize'
import type { SubAgentDefinition, SubAgentToolSelection } from '@polo-ai/shared/agent/delegate/library/types'
import { SUB_AGENT_TOOL_NAMES } from '@polo-ai/shared/agent/delegate/library/types'
import { pathlessDiagSummary } from '@polo-ai/shared/diagnostics/sanitize'
import { isRuntimeOfflineReadOnly } from '@polo-ai/server-core/runtime/product-space-executions'
import { handlerLog } from '../logger'
import type {
  SubAgentDeleteRequest,
  SubAgentDeleteResult,
  SubAgentIssue,
  SubAgentListResult,
  SubAgentSaveRequest,
  SubAgentSaveResult,
  SubAgentSetEnabledRequest,
  SubAgentSummary,
} from '../../shared/sub-agent-types'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.subAgents.LIST,
  RPC_CHANNELS.subAgents.SAVE,
  RPC_CHANNELS.subAgents.SET_ENABLED,
  RPC_CHANNELS.subAgents.DELETE,
] as const

/**
 * POO-612 (C5a) — 设置页子智能体 RPC（list / save / set-enabled / delete）。
 *
 * scope 姿态：自建档是**设备级**单文件
 * （~/.polo-ai/user-sub-agents.json，跨账号/跨空间/跨项目可用、登出窗口照
 * 读——POO-583 Q21＝A），生效官方清单同样设备级（C4 缓存文件）——所以
 * handler 不调 deriveTrustedScopeTriple、不查空间受限栅，`webContentsId`
 * 为 null（登出窗口）时四通道照常可用；写侧门禁只保留离线只读。
 *
 * 数据面全部落在 C3 的 user-store 与 C4 的 official 读取面：list 读侧永不
 * 抛（损坏/不可用降级为 storeState 出参）；save/set-enabled 的字段级校验
 * 失败作为 `ok:false` 的 issues[] 结果返回（不走错误码——CodedError 没有
 * details，字段路径塞 message 不可靠），系统类失败经 UserSubAgentStoreError
 * 抛出、在这里映射成 SUB_AGENTS_* 码族。载荷形状不合法在参数层挡住
 * （INVALID_REQUEST，调用方输入不产生 diag）。
 */

/** 参数错误（调用方输入，不产生 diag）。 */
function invalidRequest(message: string): CodedError {
  return new CodedError('SUB_AGENTS_INVALID_REQUEST', message)
}

function subAgentsError(code: SubAgentErrorCode, message: string): CodedError {
  return new CodedError(code, message)
}

/**
 * UserSubAgentStoreError 的 reason → SUB_AGENTS_* 码（受控抛错的唯一出口）；
 * 其余错误（参数层的 CodedError、意外异常）原样穿透。
 *
 * C5a 审查 R2：对外文案恒固定（detail 不上线），映射前 best-effort 留痕
 * 一条——reason ＋ pathless 摘要。`write_failed` 的 detail 内嵌完整文件
 * 路径，含分隔符的 message 按 pathless 规则整体省略、只留 errno/syscall
 * 机器词，路径绝不落日志；error 级在生产包经 logged_error 镜像进 diag
 * （mirrorLoggedError 的 pathless 规则双保险），debug 包落本机调试日志。
 */
function mapStoreError(error: unknown): unknown {
  if (error instanceof UserSubAgentStoreError) {
    handlerLog.error(`[sub-agents] user store ${error.reason}:`, pathlessDiagSummary(error.message, error))
    switch (error.reason) {
      case 'revision_conflict':
        return subAgentsError('SUB_AGENTS_REVISION_CONFLICT', 'The sub-agent store changed elsewhere; refresh the list and retry')
      case 'store_unusable':
        return subAgentsError('SUB_AGENTS_STORE_UNUSABLE', 'The sub-agent store file is unusable; writes are refused without rebuilding it')
      case 'not_found':
        return subAgentsError('SUB_AGENTS_NOT_FOUND', 'The sub-agent entry does not exist')
      case 'write_failed':
        return subAgentsError('SUB_AGENTS_WRITE_FAILED', 'The sub-agent store could not be written')
      default: {
        // C5a 审查 R7：never 兜底——UserSubAgentStoreFailureReason 扩员而
        // 映射没跟上时编译期在此炸出。运行时不可达；万一命中（类型绕过）
        // 原样穿透，transport 把未知 code 改写为 HANDLER_ERROR（既有兜底）。
        const _exhaustive: never = error.reason
        void _exhaustive
        return error
      }
    }
  }
  return error
}

/** 写通道体的统一包装：受控 store 错误映射成 SUB_AGENTS_* 码。 */
async function withStoreErrorMapping<T>(operation: () => T): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    throw mapStoreError(error)
  }
}

/** 写侧唯一门禁：离线只读视图不可写（登出不设门、不查空间受限栅）。 */
function assertWritable(): void {
  if (isRuntimeOfflineReadOnly()) {
    throw subAgentsError('SUB_AGENTS_OFFLINE_READ_ONLY', 'The offline read-only view cannot modify user sub-agents')
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 非负整数 revision（乐观并发戳；形状层挡住，内容比对归 store）。 */
function assertExpectedRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw invalidRequest('expectedRevision must be a non-negative integer')
  }
  return value
}

function assertStringField(record: Record<string, unknown>, field: string): string {
  if (typeof record[field] !== 'string') {
    throw invalidRequest(`${field} must be a string`)
  }
  return record[field] as string
}

/**
 * tools 的形状层校验（mode 二选一；custom 必带数组）。清单内容（空/未知名
 * → tools_empty、重复名 → tools_unknown）不在这里判——那是草稿尺与落盘
 * 前往返的事（issues 语义），形状不合法才是 INVALID_REQUEST。
 */
function assertToolsShape(value: unknown): void {
  if (!isPlainObject(value)) throw invalidRequest('tools must be an object')
  if (value.mode === 'all') return
  if (value.mode === 'custom') {
    if (!Array.isArray(value.names)) throw invalidRequest('tools.names must be an array when tools.mode is custom')
    return
  }
  throw invalidRequest("tools.mode must be 'all' | 'custom'")
}

function parseListRequest(rawInput: unknown): void {
  if (rawInput === undefined || rawInput === null) return
  if (!isPlainObject(rawInput)) throw invalidRequest('Invalid sub-agents list request payload')
  // list 入参无字段（出参全量）；多余键忽略（向前兼容）。
}

/**
 * tools 的落 store 前归一（C5a 审查 R4）：`all` 只留 `{mode:'all'}`（线上
 * 多带的 names 键不落盘——save 响应、list 读回、盘面三处形状恒一致）；
 * `custom` 只按规范序（SUB_AGENT_TOOL_NAMES——读侧 parseUserAgentTools 的
 * 同一把尺）稳定排序、**不去重**——重复名仍由 store 的往返尺报
 * `tools_unknown`（词表语义保持现状）；词表外的名字排尾原样保留（成员
 * 判定归 store 的草稿尺，本函数不改成员集）。
 */
function normalizeToolsSelection(tools: SubAgentToolSelection): SubAgentToolSelection {
  if (tools.mode === 'all') return { mode: 'all' }
  const order = new Map(SUB_AGENT_TOOL_NAMES.map((name, index) => [name, index] as const))
  const fallbackIndex = SUB_AGENT_TOOL_NAMES.length
  return {
    mode: 'custom',
    names: [...tools.names].sort((a, b) => (order.get(a) ?? fallbackIndex) - (order.get(b) ?? fallbackIndex)),
  }
}

function parseSaveRequest(rawInput: unknown): SubAgentSaveRequest {
  if (!isPlainObject(rawInput)) throw invalidRequest('Invalid sub-agents save request payload')
  if (rawInput.id !== undefined && (typeof rawInput.id !== 'string' || !rawInput.id)) {
    throw invalidRequest('id must be a non-empty string when present')
  }
  assertToolsShape(rawInput.tools)
  if (typeof rawInput.enabled !== 'boolean') throw invalidRequest('enabled must be a boolean')
  return {
    ...(rawInput.id !== undefined ? { id: rawInput.id as string } : {}),
    name: assertStringField(rawInput, 'name'),
    description: assertStringField(rawInput, 'description'),
    // tier 形状只要求 string——非法档位值照常下传，由 store 落盘前的读侧
    // 同款往返判成 issues[{field:'tier', reason:'tier_unknown'}]（C3 审查
    // R3 的闭合词表语义，不走错误码）。
    tier: assertStringField(rawInput, 'tier') as SubAgentSaveRequest['tier'],
    tools: normalizeToolsSelection(rawInput.tools as SubAgentToolSelection),
    brief: assertStringField(rawInput, 'brief'),
    enabled: rawInput.enabled,
    expectedRevision: assertExpectedRevision(rawInput.expectedRevision),
  }
}

function parseSetEnabledRequest(rawInput: unknown): SubAgentSetEnabledRequest {
  if (!isPlainObject(rawInput)) throw invalidRequest('Invalid sub-agents set-enabled request payload')
  if (typeof rawInput.id !== 'string' || !rawInput.id) throw invalidRequest('id is required')
  if (typeof rawInput.enabled !== 'boolean') throw invalidRequest('enabled must be a boolean')
  return {
    id: rawInput.id,
    enabled: rawInput.enabled,
    expectedRevision: assertExpectedRevision(rawInput.expectedRevision),
  }
}

function parseDeleteRequest(rawInput: unknown): SubAgentDeleteRequest {
  if (!isPlainObject(rawInput)) throw invalidRequest('Invalid sub-agents delete request payload')
  if (typeof rawInput.id !== 'string' || !rawInput.id) throw invalidRequest('id is required')
  return {
    id: rawInput.id,
    expectedRevision: assertExpectedRevision(rawInput.expectedRevision),
  }
}

/** 定义 → 线上摘要（tools 浅拷贝断开与调用方对象的共享；enabled 缺省＝启用）。 */
function toSummary(def: SubAgentDefinition, officialNameKeys: readonly string[]): SubAgentSummary {
  return {
    id: def.id,
    name: def.name,
    // 定义形状的可选位（旧沉淀行缺省）投影为空串——线上恒具体 string。
    description: def.description ?? '',
    tier: def.tier,
    tools: def.tools.mode === 'all' ? { mode: 'all' } : { mode: 'custom', names: [...def.tools.names] },
    brief: def.brief,
    enabled: def.enabled !== false,
    source: def.source,
    createdAt: def.createdAt,
    // 官方条目恒 false（解析官方在前，官方永远不被遮）；自建条目按生效官
    // 方清单的名字面判（归一键比较——与保存侧 reserved_name 同一把尺，
    // 被遮蔽条目再保存必报 reserved_name，界面据此要求改名）。
    shadowed: def.source === 'user' ? isReservedSubAgentName(def.name, officialNameKeys) : false,
  }
}

/** 生效官方清单的摘要段（未配置/回落时即内置两条）＋它的名字面。 */
function officialSection(): { summaries: SubAgentSummary[]; nameKeys: readonly string[] } {
  const official = listEffectiveOfficialSubAgents()
  const nameKeys = official.map(def => def.name)
  return { summaries: official.map(def => toSummary(def, nameKeys)), nameKeys }
}

/**
 * 注册四个通道。list 读侧永不抛（storeState 报数据态）；三个写通道共用
 * 「形状校验 → 离线只读门禁 → store → 系统类错误映射」一条路，字段级失败
 * 走 ok:false 结果体。
 */
export function registerSubAgentsHandlers(server: RpcServer): void {
  server.handle(RPC_CHANNELS.subAgents.LIST, async (_ctx, rawInput: unknown): Promise<SubAgentListResult> => {
    parseListRequest(rawInput)
    const { summaries, nameKeys } = officialSection()
    const read = listUserSubAgents()
    return {
      official: summaries,
      // 全部自建条目（含停用）；corrupt/unusable 时 store 恒回空列表＋对应状态。
      user: read.agents.map(def => toSummary(def, nameKeys)),
      revision: read.revision,
      storeState: read.storeState,
    }
  })

  server.handle(RPC_CHANNELS.subAgents.SAVE, async (_ctx, rawInput: unknown): Promise<SubAgentSaveResult> => {
    const request = parseSaveRequest(rawInput)
    return withStoreErrorMapping(async () => {
      assertWritable()
      const { nameKeys } = officialSection()
      const outcome = saveUserSubAgent({
        ...(request.id !== undefined ? { id: request.id } : {}),
        name: request.name,
        description: request.description,
        tier: request.tier,
        tools: request.tools,
        brief: request.brief,
        enabled: request.enabled,
        expectedRevision: request.expectedRevision,
        // 保留名比对面＝生效官方清单（下发条目生效时是官方名，回落时是内
        // 置两条名——C4 officialSubAgentNameKeys 同源语义）。
        officialNames: nameKeys,
      })
      if (!outcome.ok) {
        const issues: SubAgentIssue[] = outcome.issues
        return { ok: false, issues, revision: outcome.revision }
      }
      return { ok: true, agent: toSummary(outcome.agent, nameKeys), revision: outcome.revision }
    })
  })

  server.handle(RPC_CHANNELS.subAgents.SET_ENABLED, async (_ctx, rawInput: unknown): Promise<SubAgentSaveResult> => {
    const request = parseSetEnabledRequest(rawInput)
    return withStoreErrorMapping(async () => {
      assertWritable()
      const { nameKeys } = officialSection()
      const outcome = setUserSubAgentEnabled(request)
      return { ok: true, agent: toSummary(outcome.agent, nameKeys), revision: outcome.revision }
    })
  })

  server.handle(RPC_CHANNELS.subAgents.DELETE, async (_ctx, rawInput: unknown): Promise<SubAgentDeleteResult> => {
    const request = parseDeleteRequest(rawInput)
    return withStoreErrorMapping(async () => {
      assertWritable()
      return { revision: deleteUserSubAgent(request).revision }
    })
  })
}
