/**
 * 能力直通（POO-667 C0）— extAccess 通道族的本地错误码叶子。
 *
 * 16 个 EXT_ACCESS_* 码（r2 补丁 04：15 码 + CONFLICT）。零 zod 叶子——
 * 先例 protocol/sub-agent-codes.ts：transport 白名单
 * （protocol/types.ts 的 KNOWN_ERROR_CODES）之外的 code 会被改写成
 * HANDLER_ERROR——两个集合必须 lock-step（types.ts 展开本数组）。
 *
 * i18n 文案键 = `externalAccess.error.<kebab>`，kebab 由
 * {@link extAccessErrorI18nKey} 从码推导（去 EXT_ACCESS_ 前缀转 kebab
 * 小写），键面与码面只在这一处换算（POO-383 三件套之一；文案七语归
 * 本卡 C0，映射函数分支归 C1/C2 消费方）。
 *
 * 坏 secret 不在此列：沿用既有 AUTH_FAILED（plan「通道与错误码」）。
 */

export const EXT_ACCESS_ERROR_CODES = [
  /** 未配对（CLI 直调 invoke / send 触发的收窄门）。 */
  'EXT_ACCESS_PAIR_REQUIRED',
  /** 外部访问总开关关闭（拒新配对并暂停全部配对）。 */
  'EXT_ACCESS_DISABLED',
  /** 配对已过期（TTL 到期或审批记录过期）。 */
  'EXT_ACCESS_PAIR_EXPIRED',
  /** 配对已被撤销（设置页撤销后在线连接被关、在途调用被拒）。 */
  'EXT_ACCESS_PAIR_REVOKED',
  /** 配对仍在待确认（pairStatus 轮询 / 提前 invoke）。 */
  'EXT_ACCESS_PAIR_PENDING',
  /** capabilityId 不在清单里（拼错或旧版本 Polo）。 */
  'EXT_ACCESS_CAPABILITY_UNKNOWN',
  /** 能力在清单里但当前不可执行（执行器未装配 / 状态不允许）。 */
  'EXT_ACCESS_CAPABILITY_UNAVAILABLE',
  /** 可信 scope 解析不出（运行时账号/空间事实缺失）。 */
  'EXT_ACCESS_SCOPE_REQUIRED',
  /** workspaceId 缺失或不可解析（CLI 直调未带、pair 记录无记录）。 */
  'EXT_ACCESS_WORKSPACE_REQUIRED',
  /** 渲染方专属通道被非渲染类调用（或窗口解析不出工作区）。 */
  'EXT_ACCESS_RENDERER_REQUIRED',
  /** 通道对当前调用方类别不允许（策略表拒绝行）。 */
  'EXT_ACCESS_CHANNEL_NOT_ALLOWED',
  /** 高危确认被用户拒绝（零副作用）。 */
  'EXT_ACCESS_CONFIRM_DENIED',
  /** 高危确认等待超时（120s 记拒绝）。 */
  'EXT_ACCESS_CONFIRM_TIMEOUT',
  /** 高危确认无法呈现（拉不起窗口 / 呈现器缺失）。 */
  'EXT_ACCESS_CONFIRM_UNAVAILABLE',
  /** 限流（如第 4 条 pending 配对请求不建立记录）。 */
  'EXT_ACCESS_RATE_LIMITED',
  /** library.upload 同名冲突且 onConflict='error'（data.conflicts 带冲突名与 assetId）。 */
  'EXT_ACCESS_CONFLICT',
] as const

export type ExtAccessErrorCode = (typeof EXT_ACCESS_ERROR_CODES)[number]

/** 码的 EXT_ACCESS_ 前缀（kebab 键换算的唯一定义处）。 */
const EXT_ACCESS_CODE_PREFIX = 'EXT_ACCESS_'

/**
 * 错误码 → i18n 文案键（`externalAccess.error.<kebab>`）。
 * EXT_ACCESS_PAIR_REQUIRED → 'externalAccess.error.pair-required'。
 * 只在模块内换算（码面与键面不同大小写纪律的单一换算点）。
 */
export function extAccessErrorI18nKey(code: string): string {
  const bare = code.startsWith(EXT_ACCESS_CODE_PREFIX) ? code.slice(EXT_ACCESS_CODE_PREFIX.length) : code
  const kebab = bare
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/_/g, '-')
    .toLowerCase()
  return `externalAccess.error.${kebab}`
}
