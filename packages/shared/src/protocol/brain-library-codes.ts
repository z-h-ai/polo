/**
 * POO-561 脑库卡 F — 管理面 RPC（brain-library:list / :delete）的本地错误码。
 *
 * 全部是 Main 侧自己抛的门禁/数据态码（无远端来源）：transport 白名单
 * （protocol/types.ts 的 KNOWN_ERROR_CODES）之外的 code 会被改写成
 * HANDLER_ERROR——两个集合必须 lock-step（见 types.ts 的 lock-step 注释）。
 */

export const BRAIN_LIBRARY_ERROR_CODES = [
  /** 无可信窗口 scope / 项目层工作区根无法映射（scope fail-closed）。 */
  'BRAIN_LIBRARY_SCOPE_REQUIRED',
  /** 离线只读视图不可写（同 pskill 的 OFFLINE_READ_ONLY 姿态）。 */
  'BRAIN_LIBRARY_OFFLINE_READ_ONLY',
  /** 活动空间处于只读/受限态（运行时受限栅，R32-3）。 */
  'BRAIN_LIBRARY_SPACE_READ_ONLY',
  /** 内置条目不可删（产品裁决：内置不可删、恒排前）。 */
  'BRAIN_LIBRARY_BUILTIN_UNDELETABLE',
  /** 通用参数错误——请求载荷形状不合法（含 projectId 形状校验）；调用方输入，不产生 diag。 */
  'BRAIN_LIBRARY_INVALID_REQUEST',
  /** 条目不存在（含损坏档——与不存在同码，store 读侧三态折叠）。 */
  'BRAIN_LIBRARY_NOT_FOUND',
  /** store 写失败（受控包装已落 delete_failed diag）。 */
  'BRAIN_LIBRARY_DELETE_FAILED',
] as const

export type BrainLibraryErrorCode = (typeof BRAIN_LIBRARY_ERROR_CODES)[number]
