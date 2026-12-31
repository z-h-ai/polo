/**
 * POO-612 (C5a) — 设置页子智能体 RPC（sub-agents:list / :save / :set-enabled
 * / :delete）的线型。
 *
 * 叶子文件：只放类型，无值导入——
 * preload 启动路径经 shared/types.ts 引到这里时不拖 zod schema 链。
 *
 * 出参投影 SubAgentSummary 与存储层定义形状（library/types 的
 * SubAgentDefinition）刻意分离：`enabled` 在线上恒为具体 boolean（定义里是
 * 缺省＝启用的可选位）、官方条目的 `enabled` 恒 `true`、`shadowed` 恒
 * `false`、`createdAt` 恒具体 number；`capability` / `layer` 不上线（可由
 * tools / source 派生，③契约 G 的「不存两份真相」同口径）。
 *
 * issues[].reason 是闭合词表（13 词），单源在
 * `@polo-ai/shared/agent/delegate/library/normalize` 的 SubAgentDraftIssue
 * （C3 审查 R3 扩到 tools_unknown / tier_unknown，field 随之含 'tier'）——
 * 这里按线型别名引用同一形状，防两处词表漂移。
 *
 * 四通道的错误码（codedErrors 桥接后渲染端可分类，C5b 落文案映射；成员
 * 级权威文档在 `@polo-ai/shared/protocol/sub-agent-codes`）：
 * - SUB_AGENTS_INVALID_REQUEST — 请求载荷形状不合法（参数错误，不产生 diag）
 * - SUB_AGENTS_NOT_FOUND — 自建条目不存在
 * - SUB_AGENTS_REVISION_CONFLICT — expectedRevision 与磁盘现值不等
 * - SUB_AGENTS_STORE_UNUSABLE — 存储档损坏/版本不符/含坏行（拒写、字节不变）
 * - SUB_AGENTS_WRITE_FAILED — store 写失败（原子写或锁获取失败）
 * - SUB_AGENTS_OFFLINE_READ_ONLY — 离线只读视图不可写（写侧唯一门禁）
 */

import type { DelegateTier } from '@polo-ai/shared/agent/delegate/contract'
import type { SubAgentSource, SubAgentToolSelection } from '@polo-ai/shared/agent/delegate/library/types'
import type { SubAgentDraftIssue } from '@polo-ai/shared/agent/delegate/library/normalize'

/** 字段级校验失败的结果条目（field + 闭合 reason；走 ok:false 结果体，不走错误码）。 */
export type SubAgentIssue = SubAgentDraftIssue

/** 设置页列表的条目摘要（官方段与自建段共用形状）。 */
export interface SubAgentSummary {
  /** 官方：ag-<10位hex>（回落时 builtin:*）；自建：usr_<10位随机>。 */
  id: string
  name: string
  /** 一句话说明（官方与自建必有；定义形状的可选位在投影时补空串）。 */
  description: string
  /** 模型档位（只存档名）。 */
  tier: DelegateTier
  /** 工具面（显式二选一；运行面按清单装配）。 */
  tools: SubAgentToolSelection
  /** 做法/固定模板说明。 */
  brief: string
  /** 官方条目恒 true（停用不下发）；自建条目为落盘的启用位。 */
  enabled: boolean
  /** 来源（可见性只看 source；official 段只会是 'builtin' | 'delivered'）。 */
  source: SubAgentSource
  /** 创建时间（epoch ms；官方恒 0——顺序即下发顺序，不参与时间排序）。 */
  createdAt: number
  /**
   * 同名遮蔽（③方案 §5.2：解析官方在前、自建在后取首个命中——存量同名让
   * 位官方）。仅对自建条目有意义：名字与生效官方清单同名（归一键比较）时
   * true，保存时必须改名；官方条目恒 false。
   */
  shadowed: boolean
}

/**
 * 存储三态（list 出参 storeState）：ok ＝ 文件缺失（首写前）或形状合法；
 * corrupt / unusable ＝ 文件不属于本模块 schema。非 ok 拒写；但 **`ok` 不
 * 保证可写**——文件含解析不过的坏行时 list 照报 `ok`（读侧宽容丢坏行、
 * 好行照回），写口抛 `SUB_AGENTS_STORE_UNUSABLE`（拒写防静默删坏行）。
 * C5b 除「非 ok 才整页只读」外，写失败仍要接该错误码的错误横幅。
 */
export type SubAgentStoreState = 'ok' | 'corrupt' | 'unusable'

/** sub-agents:list 出参（官方段＝生效官方清单——未配置/回落时即内置两条）。 */
export interface SubAgentListResult {
  official: SubAgentSummary[]
  /** 全部自建条目（含停用——停用与否是界面状态，不进目录由解析侧过滤）。 */
  user: SubAgentSummary[]
  /** 自建存储的乐观并发戳（写侧 expectedRevision 的比对基准；无文件时 0）。 */
  revision: number
  storeState: SubAgentStoreState
}

/** sub-agents:save 入参。id 缺省＝新建（revision 从 0 起）；带值＝改写既有条目。 */
export interface SubAgentSaveRequest {
  id?: string
  name: string
  description: string
  tier: DelegateTier
  tools: SubAgentToolSelection
  brief: string
  enabled: boolean
  /** 乐观并发戳：与磁盘现值不等 → SUB_AGENTS_REVISION_CONFLICT；首次写入要求 0。 */
  expectedRevision: number
}

/**
 * sub-agents:save / :set-enabled 出参。字段级校验失败走 `ok:false` 的
 * `issues[]`（带回当前 revision，界面刷新后重填），不走错误码；系统类失败
 * （offline read-only / store unusable / revision conflict / not found /
 * write failed）抛 SUB_AGENTS_* 错误码。
 */
export type SubAgentSaveResult =
  | { ok: true; agent: SubAgentSummary; revision: number }
  | { ok: false; issues: SubAgentIssue[]; revision: number }

/** sub-agents:set-enabled 入参（不跑草稿尺——名字等字段不动，无新校验面）。 */
export interface SubAgentSetEnabledRequest {
  id: string
  enabled: boolean
  expectedRevision: number
}

/** sub-agents:delete 入参。 */
export interface SubAgentDeleteRequest {
  id: string
  expectedRevision: number
}

/** sub-agents:delete 出参（硬删后的新 revision）。 */
export interface SubAgentDeleteResult {
  revision: number
}
