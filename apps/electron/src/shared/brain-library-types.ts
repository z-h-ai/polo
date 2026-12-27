/**
 * POO-561 脑库卡 F — 管理面 RPC（brain-library:list / :delete）的线型。
 *
 * 叶子文件（同 tab-browser-types.ts 的姿态）：只放类型，无值导入——
 * preload 启动路径经 shared/types.ts 引到这里时不拖 zod schema 链。
 *
 * 管理面约束（Plan §3）：SubAgentSummary 只到「名字 + 能力徽标粒度」——
 * 不含 tier / 具体型号 / 费用（任何 tier / 型号文案都不得出现在脑库相关
 * 界面上）；证据快照是「为什么沉淀了它」的展示数据源，内置条目没有。
 */

import type { DelegateCapability } from '@polo-ai/shared/agent/delegate/contract'
import type { SubAgentEvidence } from '@polo-ai/shared/agent/delegate/library/types'

/** 落盘层（管理面 delete 的 layer 入参；内置不可删，不在取值内）。 */
export type BrainLibraryLayer = 'personal' | 'project'

/** 内置条目的管理面摘要（恒排前展示；不可删——BUILTIN_UNDELETABLE）。 */
export interface BrainLibraryBuiltinSummary {
  id: string
  name: string
  layer: 'builtin'
  capability: DelegateCapability
  /** 内置恒 0（不参与时间排序）——出参照带，渲染端按 layer 分支处理。 */
  createdAt: number
  /** 内置条目的 i18n 标签键（沉淀条目没有——名字即展示名）。 */
  labelKey: string
}

/** 沉淀条目的管理面摘要（两层库文件的行投影）。 */
export interface BrainLibraryDepositSummary {
  id: string
  name: string
  layer: BrainLibraryLayer
  capability: DelegateCapability
  /** 创建时间（epoch ms；管理面排序按层内 createdAt 降序）。 */
  createdAt: number
  /** 「为什么沉淀了它」的证据快照（读侧宽容后可能缺——坏形状证据被剥）。 */
  evidence?: SubAgentEvidence
}

export type BrainLibraryAgentSummary = BrainLibraryBuiltinSummary | BrainLibraryDepositSummary

/** brain-library:list 入参。projectId 是项目会话管理面的项目标识；省略即非项目会话（出参 project 为 null）。 */
export interface BrainLibraryListRequest {
  projectId?: string
}

/** brain-library:list 出参：scope 由 Main 从窗口信任三元组现推，渲染进程永不指名。 */
export interface BrainLibraryListResult {
  /** 沉淀开关的当前生效值（只影响展示口径；list 本身不门控——开关关后管理面可查可删）。 */
  depositEnabled: boolean
  builtin: BrainLibraryBuiltinSummary[]
  personal: BrainLibraryDepositSummary[]
  /** 非项目会话（无可信项目层）时 null；项目会话给项目层条目（可空数组）。 */
  project: BrainLibraryDepositSummary[] | null
}

/** brain-library:delete 入参。layer==='project' 时 projectId 必填（prj_<uuid>）。 */
export interface BrainLibraryDeleteRequest {
  layer: BrainLibraryLayer
  /** 要删除的沉淀条目 id（dep_<10位随机>）。 */
  id: string
  projectId?: string
}

/**
 * brain-library:delete 的错误码（codedErrors 桥接后渲染端可分类）：
 * - BRAIN_LIBRARY_SCOPE_REQUIRED — 无可信窗口 scope / 项目层工作区根无法映射
 * - BRAIN_LIBRARY_OFFLINE_READ_ONLY — 离线只读视图不可写
 * - BRAIN_LIBRARY_SPACE_READ_ONLY — 活动空间处于只读/受限态
 * - BRAIN_LIBRARY_BUILTIN_UNDELETABLE — 内置条目不可删
 * - BRAIN_LIBRARY_INVALID_REQUEST — 请求载荷形状不合法（含 projectId 形状校验；参数错误，不产生 diag）
 * - BRAIN_LIBRARY_NOT_FOUND — 条目不存在（含损坏档——与不存在同码）
 * - BRAIN_LIBRARY_DELETE_FAILED — store 写失败（受控包装已落 delete_failed diag）
 */
