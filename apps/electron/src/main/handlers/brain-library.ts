import { BRAIN_LIBRARY_ERROR_CODES, CodedError, RPC_CHANNELS, type BrainLibraryErrorCode } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import { BUILTIN_SUB_AGENTS } from '@polo-ai/shared/agent/delegate/library/builtin-agents'
import { BRAIN_LIBRARY_PROJECT_ID_PATTERN } from '@polo-ai/shared/agent/delegate/library/store'
import type { SubAgentDefinition } from '@polo-ai/shared/agent/delegate/library/types'
import { getAdminDelegatePolicy } from '@polo-ai/shared/config'
import {
  deleteLibraryAgent,
  deriveTrustedBrainLibraryScope,
  listBrainLibraryEntriesForManagement,
} from '@polo-ai/server-core/sessions/brain-library-service'
import {
  isRuntimeOfflineReadOnly,
  isRuntimeProductSpaceRestricted,
} from '@polo-ai/server-core/runtime/product-space-executions'
import { deriveTrustedScopeTriple, type TrustedScopeWorkspaceResolver } from './tab-browser'
import type {
  BrainLibraryBuiltinSummary,
  BrainLibraryDeleteRequest,
  BrainLibraryDepositSummary,
  BrainLibraryLayer,
  BrainLibraryListRequest,
  BrainLibraryListResult,
} from '../../shared/brain-library-types'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.brainLibrary.LIST,
  RPC_CHANNELS.brainLibrary.DELETE,
] as const

export interface BrainLibraryHandlerDeps {
  windowManager?: TrustedScopeWorkspaceResolver
  /** 只用 getWorkspaces()（workspaceId → rootPath 映射；项目层读写必需）。 */
  sessionManager?: { getWorkspaces(): Array<{ id: string; rootPath: string }> }
}

/**
 * 内置条目的 i18n 标签键。渲染端映射与七份 locale 的 brainLibrary.* 文案
 * 已随 POO-582（脑库页下线）删除——labelKey 目前不可解析，仅为保持管理
 * RPC 出参形状稳定而保留；若日后有界面消费需重新补键。沉淀条目没有键
 * ——名字即展示名。
 */
const BUILTIN_LABEL_KEYS: ReadonlyMap<string, string> = new Map([
  ['builtin:scout', 'brainLibrary.builtin.scout'],
  ['builtin:general', 'brainLibrary.builtin.general'],
])

function brainLibraryError(code: BrainLibraryErrorCode, message: string): CodedError {
  return new CodedError(code, message)
}

/** 入参形状的参数错误（调用方输入，不产生 diag 噪声——E 审查移交）。 */
function invalidRequest(message: string): CodedError {
  return brainLibraryError('BRAIN_LIBRARY_INVALID_REQUEST', message)
}

/** projectId 形状校验（与 store 的路径守卫同一模式）：非法 → 参数错误。 */
function assertValidProjectId(projectId: unknown): string {
  if (typeof projectId !== 'string' || !BRAIN_LIBRARY_PROJECT_ID_PATTERN.test(projectId)) {
    throw invalidRequest('A valid projectId (prj_<uuid>) is required for the project brain library')
  }
  return projectId
}

function parseListRequest(rawInput: unknown): BrainLibraryListRequest {
  if (rawInput === undefined || rawInput === null) return {}
  if (typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw invalidRequest('Invalid brain library list request payload')
  }
  const request = rawInput as Record<string, unknown>
  if (request.projectId === undefined) return {}
  return { projectId: assertValidProjectId(request.projectId) }
}

function parseDeleteRequest(rawInput: unknown): BrainLibraryDeleteRequest {
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
    throw invalidRequest('Invalid brain library delete request payload')
  }
  const request = rawInput as Record<string, unknown>
  if (request.layer !== 'personal' && request.layer !== 'project') {
    throw invalidRequest("layer must be 'personal' | 'project'")
  }
  if (typeof request.id !== 'string' || !request.id) {
    throw invalidRequest('id (the deposit entry id) is required')
  }
  if (request.projectId === undefined) {
    if (request.layer === 'project') {
      throw invalidRequest('projectId is required for a project-layer delete')
    }
    return { layer: request.layer, id: request.id }
  }
  // projectId 出现即校验形状：非法形状若放进 store 的路径守卫会抛错 →
  // delete_failed diag——先在参数层挡住，避免调用方输入制造 diag 噪声。
  // 个人层请求带的 projectId 不进戳（两层戳口径不同：个人层戳无 projectId）。
  return { layer: request.layer, id: request.id, projectId: assertValidProjectId(request.projectId) }
}

function builtinSummaries(): BrainLibraryBuiltinSummary[] {
  return BUILTIN_SUB_AGENTS.map(def => ({
    id: def.id,
    name: def.name,
    layer: 'builtin' as const,
    capability: def.capability,
    createdAt: def.createdAt,
    labelKey: BUILTIN_LABEL_KEYS.get(def.id) ?? `brainLibrary.builtin.${def.id.replace(/^builtin:/, '')}`,
  }))
}

/** 沉淀条目 → 管理面摘要（不含 tier/型号——Plan §3 管理面约束）。 */
function toDepositSummaries(entries: readonly SubAgentDefinition[], layer: BrainLibraryLayer): BrainLibraryDepositSummary[] {
  return entries
    .filter(def => def.layer === layer)
    .map(def => ({
      id: def.id,
      name: def.name,
      layer,
      capability: def.capability,
      createdAt: def.createdAt,
      // F 审查收口（P3）：浅拷贝证据——store 读缓存的对象引用不外泄（出参
      // 是跨进程序列化边界，但 Main 侧持有者不得能改到缓存对象）。
      ...(def.evidence !== undefined ? { evidence: { ...def.evidence } } : {}),
    }))
}

/**
 * workspaceId → 工作区根（项目层读写必需）。窗口三元组只给 id；root 用
 * SessionManager 的运行时工作区表映射。远程工作区的 rootPath 是**本地元数
 * 据目录**（会话/库文件都在本机投影），list/delete 用同一 root 即可，无
 * 需特殊处理。映射不到 → scope 问题（fail-closed，不给默认根）。
 */
function resolveWorkspaceRoot(deps: BrainLibraryHandlerDeps, workspaceId: string): string {
  const root = deps.sessionManager?.getWorkspaces().find(workspace => workspace.id === workspaceId)?.rootPath
  if (typeof root !== 'string' || !root) {
    throw brainLibraryError('BRAIN_LIBRARY_SCOPE_REQUIRED', `No workspace root is mapped for the calling window's workspace (${workspaceId})`)
  }
  return root
}

/**
 * 窗口三元组 → 可信 scope（卡 E 的推导，输入换成窗口三元组——管理面与
 * 会话戳不同源：这里用调用窗口，SessionManager 用会话不可变绑定）。
 * null（真正登出的本地账号窗口）→ null（调用方只回内置）；抛错（栅未提
 * 交/绑到别的账号/窗口无工作区）→ BRAIN_LIBRARY_SCOPE_REQUIRED。
 */
async function deriveScopeFromWindow(
  webContentsId: number | null | undefined,
  deps: BrainLibraryHandlerDeps,
  projectId?: string,
) {
  let triple
  try {
    triple = await deriveTrustedScopeTriple(webContentsId, deps.windowManager)
  } catch {
    throw brainLibraryError('BRAIN_LIBRARY_SCOPE_REQUIRED', 'No trusted window scope is available for the brain library')
  }
  if (!triple) return null
  return deriveTrustedBrainLibraryScope({
    accountId: triple.accountId,
    productSpaceId: triple.productSpaceId,
    workspaceId: triple.workspaceId,
    ...(projectId !== undefined ? { projectId } : {}),
  })
}

/**
 * POO-561 脑库卡 F — 管理面 RPC（两层沉淀条目的只读列表与受控删除）。
 *
 * scope 姿态（tab-browser 同款）：从 Main 可信状态推窗口三元组，渲染进程
 * 永不指名 scope；projectId 是**请求参数**（项目会话管理面声明自己），过
 * 形状校验后才进 scope/store。数据都在本机（个人层 ~/.polo-ai、项目层工
 * 作区的 project-sessions），两通道 LOCAL_ONLY。
 *
 * list：读三层（内置 + 可见的两层沉淀），排序/去重与 resolver 同一把尺
 * （listBrainLibraryEntriesForManagement——项目层前、层内 createdAt 降序、
 * 跨层同名项目层遮个人层；被遮蔽的个人层条目本就不可引用，管理面同样不
 * 展示）。list 不被开关门控（产品裁决 4：开关关后管理面可查可删），只把
 * 生效开关值报给出参供展示口径。
 *
 * delete：卡 E 的 deleteLibraryAgent 受控包装（store 写墓碑，写后刷读缓
 * 存——删除对活读即时生效；损坏档 not-found 与不存在同码）。写侧门禁在
 * RPC 层补齐（store 不管离线只读/空间受限——assertWritable 姿态，先例
 * project-skills/service.ts 的 assertWritable）：离线只读拒、活动空间受限
 * 拒、内置不可删。与 pskill 先例的差异（F 审查收口 P3）：pskill 的 scope
 * 带 space 快照，除运行时栅外还查 `scope.space.accessMode !== 'active'`；
 * 本通道的窗口三元组 scope 不携带空间快照（无 accessMode 字段可查），只
 * 查运行时栅——isRuntimeProductSpaceRestricted 就是 accessMode 只读态在
 * Main 侧的**镜像写入点**：verified 刷新把空间转 read_only 时由
 * product-space/admin RPC handler 调 setRuntimeProductSpaceRestricted 记
 * 下的运行时栅（server 侧真相的本地投影，两处写入点同一函数），查它即查
 * 镜像，不需要再带一份可过期的快照字段。
 *
 * 已知形态备案（换账号）：同工作区同项目的库文件路径只按 projectId、戳含
 * accountId——第二个账号读侧当不存在（list 空），写侧（删除）戳不符抛错
 * → delete_failed diag + BRAIN_LIBRARY_DELETE_FAILED。管理面如实显示即可。
 */
export function registerBrainLibraryHandlers(server: RpcServer, deps: BrainLibraryHandlerDeps = {}): void {
  server.handle(RPC_CHANNELS.brainLibrary.LIST, async (ctx, rawInput: unknown): Promise<BrainLibraryListResult> => {
    const request = parseListRequest(rawInput)
    const depositEnabled = getAdminDelegatePolicy()?.brainLibrary?.deposit === true
    const trusted = await deriveScopeFromWindow(ctx.webContentsId, deps, request.projectId)
    // 真正登出的本地账号窗口：两层库文件都需要可信戳，只回内置。
    if (!trusted) {
      return { depositEnabled, builtin: builtinSummaries(), personal: [], project: null }
    }
    if (trusted.layer === 'personal') {
      const entries = listBrainLibraryEntriesForManagement(trusted, undefined)
      return { depositEnabled, builtin: builtinSummaries(), personal: toDepositSummaries(entries, 'personal'), project: null }
    }
    const workspaceRoot = resolveWorkspaceRoot(deps, trusted.scope.workspaceId)
    const entries = listBrainLibraryEntriesForManagement(trusted, workspaceRoot)
    return {
      depositEnabled,
      builtin: builtinSummaries(),
      personal: toDepositSummaries(entries, 'personal'),
      project: toDepositSummaries(entries, 'project'),
    }
  })

  server.handle(RPC_CHANNELS.brainLibrary.DELETE, async (ctx, rawInput: unknown): Promise<void> => {
    const request = parseDeleteRequest(rawInput)
    const trusted = await deriveScopeFromWindow(
      ctx.webContentsId,
      deps,
      request.layer === 'project' ? request.projectId : undefined,
    )
    if (!trusted || trusted.layer !== request.layer) {
      // 防御分支（parse 已保证项目层必带合法 projectId，派生层恒一致）：
      // 层与请求不一致即 scope/参数矛盾，按 scope 拒。
      throw brainLibraryError('BRAIN_LIBRARY_SCOPE_REQUIRED', 'No trusted window scope is available for the brain library')
    }
    // 写侧门禁（store 不管这些——RPC 层补齐，先例 pskill assertWritable）。
    if (isRuntimeOfflineReadOnly()) {
      throw brainLibraryError('BRAIN_LIBRARY_OFFLINE_READ_ONLY', 'The offline read-only view cannot modify the brain library')
    }
    if (isRuntimeProductSpaceRestricted(trusted.scope.productSpaceId)) {
      throw brainLibraryError('BRAIN_LIBRARY_SPACE_READ_ONLY', 'The active ProductSpace is read-only right now')
    }
    // 内置不落盘、天然不在两层库里；这里仍显式拒（渲染端拿到内置行的 id
    // 误发删除时给可分类的码，而不是落一条 not-found）。
    if (BUILTIN_SUB_AGENTS.some(def => def.id === request.id)) {
      throw brainLibraryError('BRAIN_LIBRARY_BUILTIN_UNDELETABLE', 'Built-in sub-agents cannot be deleted')
    }
    const outcome = deleteLibraryAgent({
      layer: request.layer,
      scope: trusted.scope,
      ...(request.layer === 'project' ? { workspaceRoot: resolveWorkspaceRoot(deps, trusted.scope.workspaceId) } : {}),
      id: request.id,
    })
    if (outcome.status === 'not-found') {
      // 损坏档与不存在同码（store 读三态折叠为不存在——数据态不是错误）。
      throw brainLibraryError('BRAIN_LIBRARY_NOT_FOUND', `Brain library entry not found: ${request.id}`)
    }
    if (outcome.status === 'failed') {
      // 受控包装已落 delete_failed diag（pathless 摘要）。
      throw brainLibraryError('BRAIN_LIBRARY_DELETE_FAILED', 'The brain library entry could not be deleted')
    }
    // deleted：store 写后刷缓存——下一次 list（与 resolver 活读）即时生效。
  })
}
