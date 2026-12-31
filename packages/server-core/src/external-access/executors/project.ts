/**
 * 能力直通（POO-671 C4）— 域A：项目生命周期 10 执行器。
 *
 * 清单 project.* 十条（executor: 'server-core'）的执行器本体。服务层直调
 * project-members/service.ts 的 pm* 函数——scope 组装（补丁 31）只负责把
 * CapabilityExecutorContext.scope + 运行时围栏拼成 pm 通道的入参形状：
 * - getRuntimeActiveProductSpaceKind() 判分支；个人分支不带
 *   organizationEnterpriseId（个人空间没有组织，塞假 id 会被服务层拒）；
 * - 企业分支的 organizationEnterpriseId 从
 *   getProductSpaceContextStorage(accountId).verifiedContext 的清单里按
 *   scope.productSpaceId 现查——解析不出（无 verified 快照 / 空间不在清单 /
 *   kind 不符）一律 EXT_ACCESS_SCOPE_REQUIRED，不把猜测值递给服务层；
 * - accountId / productSpaceId 原样透传（一致性断言）：服务层每次进门都
 *   用可信会话复核，被改写过的 accountId 得 pm_scope_changed（AC-C4-10）。
 *
 * 入参先过共享 zod（补丁 38 ⑳；schema 三处同源，见 capability-types.ts）；
 * project.update 的 fileEditPolicy 仅企业空间合法——个人分支在解析之后、
 * 服务层之前显式 validation_error（补丁 31 四修 1，AC-C4-11）。
 *
 * 变更执行器成功后恰发一次 projectMembers:changed（补丁 32 载荷；读 side
 * 只读不推）。审计由总闸落（C1），执行器不重复落。
 *
 * colleague_search 是本地投影：pmListOrganizationColleagues 只回整份名册，
 * q 的 displayName 包含匹配与 limit/cursor 截断在本执行器做（补丁 31）。
 * project_list 归一 ProjectSummary：企业行（r1/r3/r4/r5）与个人行（r2/r4）
 * 的公共投影，个人行不携带也不伪造组织归属字段。
 */

import type { RpcServer } from '@polo-ai/server-core/transport'
import { getProductSpaceContextStorage } from '@polo-ai/shared/config'
import type {
  ListPersonalProjectsResponseR4Negotiated,
  ListProjectsResponseR5Negotiated,
  PmListOrganizationColleaguesInput,
  PmOrganizationScopeInput,
} from '@polo-ai/shared/protocol'
import type { CapabilityInvokeResult } from '@polo-ai/session-tools-core'
import {
  ProjectArchiveArgsSchema,
  ProjectColleagueSearchArgsSchema,
  ProjectCreateArgsSchema,
  ProjectListArgsSchema,
  ProjectMemberAddArgsSchema,
  ProjectMemberListArgsSchema,
  ProjectMemberRemoveArgsSchema,
  ProjectMemberUpdateRoleArgsSchema,
  ProjectRestoreArgsSchema,
  ProjectUpdateArgsSchema,
} from '@polo-ai/session-tools-core'
import type { HandlerDeps } from '../../handlers/handler-deps'
import {
  pmAddProjectMembers,
  pmArchiveProject,
  pmCreateProject,
  pmListArchivedProjects,
  pmListOrganizationColleagues,
  pmListProjectMembers,
  pmListProjects,
  pmRemoveProjectMember,
  pmRestoreProject,
  pmUpdateProject,
  pmUpdateProjectMember,
} from '../../project-members/service'
import { getRuntimeActiveProductSpaceKind } from '../../runtime/product-space-executions'
import { pushTyped } from '../../transport/push'
import { registerCapabilityExecutor } from '../capability-registry'
import type { CapabilityExecutor, CapabilityExecutorContext } from '../types'
import { parseCapabilityArgs } from './args'

// ---------------------------------------------------------------------------
// scope 组装（补丁 31）
// ---------------------------------------------------------------------------

/** pm 通道两种作用域入参的执行器侧形状（组织分支多一个一致性断言键）。 */
export type CapabilityPmScope =
  | { accountId: string; productSpaceId: string }
  | { accountId: string; productSpaceId: string; organizationEnterpriseId: string }

type ScopeResolution =
  | { ok: true; scope: CapabilityPmScope }
  | { ok: false; error: string; message: string }

/**
 * 从执行器上下文与运行时围栏拼出 pm 通道入参。分支判据是围栏 kind：
 * 无已提交空间（kind null）或企业 id 解析不出 → EXT_ACCESS_SCOPE_REQUIRED
 * （fail closed——执行器不向服务层递不可信的猜测形状）。
 */
export function resolveCapabilityPmScope(execCtx: CapabilityExecutorContext): ScopeResolution {
  const kind = getRuntimeActiveProductSpaceKind()
  if (kind === null) {
    return {
      ok: false,
      error: 'EXT_ACCESS_SCOPE_REQUIRED',
      message: '当前没有已提交的 ProductSpace：请先进入个人或企业空间再调用项目能力',
    }
  }
  if (kind === 'personal') {
    return {
      ok: true,
      scope: { accountId: execCtx.scope.accountId, productSpaceId: execCtx.scope.productSpaceId },
    }
  }
  const verified = getProductSpaceContextStorage(execCtx.scope.accountId)?.verifiedContext
  const space = verified?.list.productSpaces.find(candidate => candidate.id === execCtx.scope.productSpaceId)
  const organizationEnterpriseId = space?.kind === 'enterprise' ? space.enterpriseId : undefined
  if (!organizationEnterpriseId) {
    return {
      ok: false,
      error: 'EXT_ACCESS_SCOPE_REQUIRED',
      message: `无法从已验证的空间清单解析空间 ${execCtx.scope.productSpaceId} 的组织 id`,
    }
  }
  return {
    ok: true,
    scope: {
      accountId: execCtx.scope.accountId,
      productSpaceId: execCtx.scope.productSpaceId,
      organizationEnterpriseId,
    },
  }
}

// ---------------------------------------------------------------------------
// 归一 ProjectSummary
// ---------------------------------------------------------------------------

/** 归一后的项目行：企业 r1/r3/r4/r5 行与个人 r2/r4 行的公共投影。 */
export interface CapabilityProjectSummary {
  id: string
  name: string
  purpose?: string
  instructions?: string
  createdByAccountId: string
  createdAt: string
  updatedAt: string
  /** 企业行=真实角色；个人行='owner'。 */
  myRole: string
  memberCount: number
  /** r4/r5 行才有：ISO 串（已归档）或 null（未归档）。 */
  archivedAt?: string | null
  /** 仅企业行（r3+ 协商应答）携带。 */
  fileEditPolicy?: 'everyone' | 'managers'
}

type EnterpriseRow = ListProjectsResponseR5Negotiated['projects'][number]
type PersonalRow = ListPersonalProjectsResponseR4Negotiated['projects'][number]
type CapabilityProjectRow = EnterpriseRow | PersonalRow

/** 企业/个人两类行取公共投影；个人行绝不伪造组织归属字段。 */
export function normalizeProjectRow(row: CapabilityProjectRow): CapabilityProjectSummary {
  const base: CapabilityProjectSummary = {
    id: row.id,
    name: row.name,
    ...(row.purpose !== undefined ? { purpose: row.purpose } : {}),
    ...(row.instructions !== undefined ? { instructions: row.instructions } : {}),
    createdByAccountId: row.createdByAccountId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    myRole: row.myRole,
    memberCount: row.memberCount,
  }
  if ('archivedAt' in row) base.archivedAt = row.archivedAt ?? null
  if ('fileEditPolicy' in row && row.fileEditPolicy !== undefined) {
    base.fileEditPolicy = row.fileEditPolicy
  }
  return base
}

// ---------------------------------------------------------------------------
// 失败映射、变更应答与推送（补丁 32）
// ---------------------------------------------------------------------------

/** 服务层已按冻结词表抛出的业务失败 → ok:false（不带码的意外异常重抛，
 * 由 registry 兜成 failed 审计 + ok:false）。 */
export function pmFailureOf(error: unknown): CapabilityInvokeResult | null {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && code.length > 0) {
    return {
      ok: false,
      error: code,
      message: error instanceof Error ? error.message : code,
    }
  }
  return null
}

function validationFailure(message: string): CapabilityInvokeResult {
  return { ok: false, error: 'validation_error', message }
}

function scopeFailureOf(scope: Extract<ScopeResolution, { ok: false }>): CapabilityInvokeResult {
  return { ok: false, error: scope.error, message: scope.message }
}

/** 变更执行的内部应答：result 之外附一条推送事实（不进 wire 结果）。 */
interface ChangeRun {
  result: CapabilityInvokeResult
  /** 有值且 result.ok 时，包装器恰发一次 projectMembers:changed。 */
  change?: {
    kind: 'project' | 'member'
    reason: 'create' | 'update' | 'archive' | 'restore' | 'member_add' | 'member_update_role' | 'member_remove'
    projectIds: string[]
  }
}

/** 变更执行器成功后恰发一次的渲染端刷新推送（补丁 32 载荷）。 */
function pushProjectMembersChanged(
  server: RpcServer,
  execCtx: CapabilityExecutorContext,
  scope: CapabilityPmScope,
  change: NonNullable<ChangeRun['change']>,
): void {
  pushTyped(server, 'projectMembers:changed', { to: 'all' }, {
    v: 1 as const,
    scope: { accountId: scope.accountId, productSpaceId: scope.productSpaceId },
    kind: change.kind,
    reason: change.reason,
    projectIds: change.projectIds,
    source: execCtx.source ?? 'cli-direct',
  })
}

// ---------------------------------------------------------------------------
// 执行器工厂
// ---------------------------------------------------------------------------

type ProjectRun = (args: unknown, execCtx: CapabilityExecutorContext) => Promise<ChangeRun>

function projectExecutor(id: string, server: RpcServer, run: ProjectRun): CapabilityExecutor {
  return async (rawArgs, execCtx) => {
    try {
      const { result, change } = await run(rawArgs, execCtx)
      // 推送挂点：变更执行器成功恰发一次（读 side 的 run 不带 change）。
      if (result.ok && change) {
        const scope = resolveCapabilityPmScope(execCtx)
        if (scope.ok) pushProjectMembersChanged(server, execCtx, scope.scope, change)
      }
      return result
    } catch (error) {
      const failure = pmFailureOf(error)
      if (failure) return failure
      throw error
    }
  }
}

/**
 * 十个执行器（id → executor）。独立导出为测试面（注册表只收不吐——
 * 聚合器遍历本表 registerCapabilityExecutor）。
 */
export function buildProjectCapabilityExecutors(
  _deps: HandlerDeps,
  server: RpcServer,
): ReadonlyMap<string, CapabilityExecutor> {
  const executors = new Map<string, CapabilityExecutor>()
  const scopeOrFailure = (execCtx: CapabilityExecutorContext): ScopeResolution =>
    resolveCapabilityPmScope(execCtx)

  // ---- project.list（AC-C4-13：不带 includeArchived 只调一次 pmListProjects）----
  executors.set('project.list', projectExecutor('project.list', server, async (rawArgs, execCtx) => {
    const parsed = parseCapabilityArgs(ProjectListArgsSchema, rawArgs)
    if (!parsed.ok) return { result: validationFailure(parsed.message) }
    const scope = scopeOrFailure(execCtx)
    if (!scope.ok) return { result: scopeFailureOf(scope) }
    const active = await pmListProjects(scope.scope)
    const projects = active.projects.map(normalizeProjectRow)
    let archived: CapabilityProjectSummary[] = []
    if (parsed.args.includeArchived === true) {
      const archivedResponse = await pmListArchivedProjects(scope.scope)
      archived = archivedResponse.projects.map(normalizeProjectRow)
    }
    return {
      result: {
        ok: true,
        data: { projects, archived },
        message: `共 ${projects.length} 个项目${archived.length > 0 ? `，另有 ${archived.length} 个已归档` : ''}`,
      },
    }
  }))

  // ---- project.create ----
  executors.set('project.create', projectExecutor('project.create', server, async (rawArgs, execCtx) => {
    const parsed = parseCapabilityArgs(ProjectCreateArgsSchema, rawArgs)
    if (!parsed.ok) return { result: validationFailure(parsed.message) }
    const scope = scopeOrFailure(execCtx)
    if (!scope.ok) return { result: scopeFailureOf(scope) }
    const command = {
      name: parsed.args.name,
      ...(parsed.args.purpose !== undefined ? { purpose: parsed.args.purpose } : {}),
      ...(parsed.args.instructions !== undefined ? { instructions: parsed.args.instructions } : {}),
    }
    const response = await pmCreateProject(
      'organizationEnterpriseId' in scope.scope
        ? { ...scope.scope, command }
        : { accountId: scope.scope.accountId, productSpaceId: scope.scope.productSpaceId, command },
    )
    const project = normalizeProjectRow(response.project)
    return {
      result: {
        ok: true,
        data: { project },
        message: `已创建项目「${project.name}」`,
      },
      change: { kind: 'project', reason: 'create', projectIds: [project.id] },
    }
  }))

  // ---- project.update（补丁 31 四修 1：fileEditPolicy 个人分支解析后即拒）----
  executors.set('project.update', projectExecutor('project.update', server, async (rawArgs, execCtx) => {
    const parsed = parseCapabilityArgs(ProjectUpdateArgsSchema, rawArgs)
    if (!parsed.ok) return { result: validationFailure(parsed.message) }
    const scope = scopeOrFailure(execCtx)
    if (!scope.ok) return { result: scopeFailureOf(scope) }
    if (!('organizationEnterpriseId' in scope.scope) && parsed.args.fileEditPolicy !== undefined) {
      // 个人分支在服务层之前显式拒绝——message 带字段路径（AC-C4-11）。
      return {
        result: validationFailure(
          'fileEditPolicy: 文件编辑策略仅企业空间的项目支持（个人空间不携带该字段）',
        ),
      }
    }
    const command = {
      ...(parsed.args.name !== undefined ? { name: parsed.args.name } : {}),
      ...(parsed.args.purpose !== undefined ? { purpose: parsed.args.purpose } : {}),
      ...(parsed.args.instructions !== undefined ? { instructions: parsed.args.instructions } : {}),
      ...('organizationEnterpriseId' in scope.scope && parsed.args.fileEditPolicy !== undefined
        ? { fileEditPolicy: parsed.args.fileEditPolicy }
        : {}),
    }
    const response = await pmUpdateProject(
      'organizationEnterpriseId' in scope.scope
        ? { ...scope.scope, projectId: parsed.args.projectId, command }
        : {
          accountId: scope.scope.accountId,
          productSpaceId: scope.scope.productSpaceId,
          projectId: parsed.args.projectId,
          command,
        },
    )
    const project = normalizeProjectRow(response.project)
    return {
      result: {
        ok: true,
        data: { project },
        message: `已更新项目「${project.name}」`,
      },
      change: { kind: 'project', reason: 'update', projectIds: [project.id] },
    }
  }))

  // ---- project.archive / project.restore ----
  const archiveLike = (
    id: string,
    reason: 'archive' | 'restore',
    run: typeof pmArchiveProject,
  ) => {
    executors.set(id, projectExecutor(id, server, async (rawArgs, execCtx) => {
      const parsed = parseCapabilityArgs(ProjectArchiveArgsSchema, rawArgs)
      if (!parsed.ok) return { result: validationFailure(parsed.message) }
      const scope = scopeOrFailure(execCtx)
      if (!scope.ok) return { result: scopeFailureOf(scope) }
      const response = await run(
        'organizationEnterpriseId' in scope.scope
          ? { ...scope.scope, projectId: parsed.args.projectId }
          : { accountId: scope.scope.accountId, productSpaceId: scope.scope.productSpaceId, projectId: parsed.args.projectId },
      )
      const project = normalizeProjectRow(response.project)
      return {
        result: {
          ok: true,
          data: { project },
          message: reason === 'archive' ? `已归档项目「${project.name}」` : `已恢复项目「${project.name}」`,
        },
        change: { kind: 'project', reason, projectIds: [project.id] },
      }
    }))
  }
  archiveLike('project.archive', 'archive', pmArchiveProject)
  archiveLike('project.restore', 'restore', pmRestoreProject)

  // ---- project.memberList（五个成员/同事命令：仅企业空间可达）----
  executors.set('project.memberList', projectExecutor('project.memberList', server, async (rawArgs, execCtx) => {
    const parsed = parseCapabilityArgs(ProjectMemberListArgsSchema, rawArgs)
    if (!parsed.ok) return { result: validationFailure(parsed.message) }
    const scope = scopeOrFailure(execCtx)
    if (!scope.ok) return { result: scopeFailureOf(scope) }
    // 个人已提交空间下服务层的 requireOrganizationScope 以
    // pm_unavailable_in_personal 先拒（kind 门在 organizationEnterpriseId
    // 复核之前）——这里不改写 scope、不塞假 id（AC-C4-6）。
    const response = await pmListProjectMembers({
      ...(scope.scope as PmOrganizationScopeInput),
      projectId: parsed.args.projectId,
    })
    return {
      result: {
        ok: true,
        data: { contractVersion: response.contractVersion, projectId: response.projectId, members: response.members },
        message: `项目 ${parsed.args.projectId} 共 ${response.members.length} 名成员`,
      },
    }
  }))

  // ---- project.colleagueSearch（本地 displayName 包含匹配 + limit 截断）----
  executors.set('project.colleagueSearch', projectExecutor('project.colleagueSearch', server, async (rawArgs, execCtx) => {
    const parsed = parseCapabilityArgs(ProjectColleagueSearchArgsSchema, rawArgs)
    if (!parsed.ok) return { result: validationFailure(parsed.message) }
    const scope = scopeOrFailure(execCtx)
    if (!scope.ok) return { result: scopeFailureOf(scope) }
    const roster = await pmListOrganizationColleagues(scope.scope as PmListOrganizationColleaguesInput)
    // 本地匹配：displayName 包含（两侧 toLocaleLowerCase 不分大小写，对齐
    // 渲染侧 useProjectColleagues 的过滤口径——补丁 31 四修 2；null 显示名
    // 不命中 q），随后按游标切片。
    const needle = parsed.args.q !== undefined ? parsed.args.q.toLocaleLowerCase() : null
    const matched = needle !== null
      ? roster.colleagues.filter(candidate => (candidate.displayName ?? '').toLocaleLowerCase().includes(needle))
      : roster.colleagues
    let offset = 0
    if (parsed.args.cursor !== undefined) {
      const decoded = Number.parseInt(Buffer.from(parsed.args.cursor, 'base64url').toString('utf8'), 10)
      if (!Number.isInteger(decoded) || decoded < 0) {
        return { result: validationFailure('args.cursor: 无效的分页游标') }
      }
      offset = decoded
    }
    const page = matched.slice(offset, offset + parsed.args.limit)
    const nextOffset = offset + parsed.args.limit
    const nextCursor = nextOffset < matched.length
      ? Buffer.from(String(nextOffset)).toString('base64url')
      : null
    return {
      result: {
        ok: true,
        data: { colleagues: page, nextCursor, total: matched.length },
        message: `命中 ${matched.length} 名同事，本页 ${page.length} 条`,
      },
    }
  }))

  // ---- project.memberAdd ----
  executors.set('project.memberAdd', projectExecutor('project.memberAdd', server, async (rawArgs, execCtx) => {
    const parsed = parseCapabilityArgs(ProjectMemberAddArgsSchema, rawArgs)
    if (!parsed.ok) return { result: validationFailure(parsed.message) }
    const scope = scopeOrFailure(execCtx)
    if (!scope.ok) return { result: scopeFailureOf(scope) }
    const response = await pmAddProjectMembers({
      ...(scope.scope as PmOrganizationScopeInput),
      projectId: parsed.args.projectId,
      command: { accountIds: parsed.args.accountIds, role: parsed.args.role },
    })
    return {
      result: {
        ok: true,
        data: { contractVersion: response.contractVersion, projectId: response.projectId, members: response.members },
        message: `已向项目 ${parsed.args.projectId} 添加 ${parsed.args.accountIds.length} 名成员（${parsed.args.role}）`,
      },
      change: { kind: 'member', reason: 'member_add', projectIds: [parsed.args.projectId] },
    }
  }))

  // ---- project.memberUpdateRole ----
  executors.set('project.memberUpdateRole', projectExecutor('project.memberUpdateRole', server, async (rawArgs, execCtx) => {
    const parsed = parseCapabilityArgs(ProjectMemberUpdateRoleArgsSchema, rawArgs)
    if (!parsed.ok) return { result: validationFailure(parsed.message) }
    const scope = scopeOrFailure(execCtx)
    if (!scope.ok) return { result: scopeFailureOf(scope) }
    const response = await pmUpdateProjectMember({
      ...(scope.scope as PmOrganizationScopeInput),
      projectId: parsed.args.projectId,
      targetAccountId: parsed.args.targetAccountId,
      role: parsed.args.role,
    })
    return {
      result: {
        ok: true,
        data: { contractVersion: response.contractVersion, member: response.member },
        message: `已把 ${response.member.displayName ?? parsed.args.targetAccountId} 调整为 ${parsed.args.role}`,
      },
      change: { kind: 'member', reason: 'member_update_role', projectIds: [parsed.args.projectId] },
    }
  }))

  // ---- project.memberRemove ----
  executors.set('project.memberRemove', projectExecutor('project.memberRemove', server, async (rawArgs, execCtx) => {
    const parsed = parseCapabilityArgs(ProjectMemberRemoveArgsSchema, rawArgs)
    if (!parsed.ok) return { result: validationFailure(parsed.message) }
    const scope = scopeOrFailure(execCtx)
    if (!scope.ok) return { result: scopeFailureOf(scope) }
    const response = await pmRemoveProjectMember({
      ...(scope.scope as PmOrganizationScopeInput),
      projectId: parsed.args.projectId,
      targetAccountId: parsed.args.targetAccountId,
    })
    return {
      result: {
        ok: true,
        data: { contractVersion: response.contractVersion, projectId: response.projectId, members: response.members },
        message: `已把 ${parsed.args.targetAccountId} 移出项目 ${parsed.args.projectId}`,
      },
      change: { kind: 'member', reason: 'member_remove', projectIds: [parsed.args.projectId] },
    }
  }))

  return executors
}

/** 聚合器装配点：把十个执行器注册进全局注册表。 */
export function registerProjectCapabilityExecutors(deps: HandlerDeps, server: RpcServer): void {
  for (const [id, executor] of buildProjectCapabilityExecutors(deps, server)) {
    registerCapabilityExecutor(id, executor)
  }
}
