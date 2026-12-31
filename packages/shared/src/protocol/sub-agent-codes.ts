/**
 * POO-612 (C5a) — 设置页子智能体 RPC（sub-agents:list / :save / :set-enabled
 * / :delete）的本地错误码。
 *
 * 全部是 Main 侧自己抛的系统类码（无远端来源）：transport 白名单
 * （protocol/types.ts 的 KNOWN_ERROR_CODES）之外的 code 会被改写成
 * HANDLER_ERROR——两个集合必须 lock-step（见 types.ts 的 lock-step 注释）。
 *
 * 字段级校验失败**不走错误码**：save / set-enabled 的草稿尺失败（含撞官方
 * 名、重名）作为 `ok:false` 结果体里的 `issues[{field, reason}]` 返回
 * （CodedError 没有 details，字段路径塞 message 不可靠）；错误码只留系统类。
 */

export const SUB_AGENTS_ERROR_CODES = [
  /** 请求载荷形状不合法（字段缺省/类型不符）；调用方输入，不产生 diag。 */
  'SUB_AGENTS_INVALID_REQUEST',
  /** 条目不存在（停用/删除的 id 在自建存储里找不到）。 */
  'SUB_AGENTS_NOT_FOUND',
  /** 乐观并发戳不符（expectedRevision 与磁盘现值不等；界面刷新后重试）。 */
  'SUB_AGENTS_REVISION_CONFLICT',
  /** 存储档不可写（损坏 / 版本不符 / 含解析不过的坏行）——拒写、不重建、字节不变。 */
  'SUB_AGENTS_STORE_UNUSABLE',
  /** store 写失败（原子写或跨进程锁获取失败；磁盘语义见 user-store.ts）。 */
  'SUB_AGENTS_WRITE_FAILED',
  /** 离线只读视图不可写（写侧唯一门禁——登出不设门、不查空间受限栅）。 */
  'SUB_AGENTS_OFFLINE_READ_ONLY',
] as const

export type SubAgentErrorCode = (typeof SUB_AGENTS_ERROR_CODES)[number]
