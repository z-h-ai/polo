/**
 * 能力直通（POO-669 C2）— 错误码 → 退出码映射与 stderr 错误输出。
 *
 * 映射表 = 补丁 24 + r2.1 修正 3（收窄后）+ 审查 P2-2：
 * - 0 成功；1 非表内传输或内部错误；2 用法；3 需配对；4 Polo 不可用；
 *   5 拒绝或策略类（含客户端 REQUEST_TIMEOUT）；6 业务失败（CONFLICT 与
 *   pm_*、prj_*、pc_* 透传）。
 * - 握手 AUTH_FAILED 的逐命令差异（r2.1 修正 3）不进本表：
 *   cap<id>（pair token）→ 3 且删本地 pair 文件；unpair → 删本地 + 注明 +
 *   退 0；send → 删本地 pair 文件 + 回退 discovery 按结果退出；cap list
 *   与其余既有命令（discovery token）→ 今日行为不变。
 *
 * 失败输出纪律（补丁 24）：stdout 仅成功时输出结果 JSON；失败只有
 * stderr 一行 JSON {"error":{"code","message","hint","data"?}}。
 */

import { i18n } from '@polo-ai/shared/i18n'
import { extAccessErrorI18nKey } from '@polo-ai/shared/protocol'

/** 退出码（补丁 07/24）。 */
export const EXT_ACCESS_EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  pairing: 3,
  unavailable: 4,
  denied: 5,
  failed: 6,
} as const

/** 3 家族：需要（重新）配对。 */
const PAIRING_CODES = new Set([
  'EXT_ACCESS_PAIR_REQUIRED',
  'EXT_ACCESS_PAIR_EXPIRED',
  'EXT_ACCESS_PAIR_REVOKED',
  'EXT_ACCESS_PAIR_PENDING',
])

/** 4 家族：Polo 不可用。 */
const UNAVAILABLE_CODES = new Set([
  'POLO_NOT_RUNNING',
  'POLO_STARTING',
  'LAUNCH_UNAVAILABLE',
  'VERSION_INCOMPATIBLE',
  'PROTOCOL_VERSION_UNSUPPORTED',
  'SERVER_VERSION_UNVERIFIED',
  // 旧版本 Polo 没有 extAccess 通道族（补丁 24：按升级处理）。
  'CHANNEL_NOT_FOUND',
])

/** 2 家族：用法/未知能力。 */
const USAGE_CODES = new Set([
  'EXT_ACCESS_CAPABILITY_UNKNOWN',
  'validation_error',
  'USAGE_ERROR',
])

/** 5 家族：拒绝或策略类（补丁 24 第五行）。 */
const DENIED_CODES = new Set([
  'EXT_ACCESS_DISABLED',
  'EXT_ACCESS_RENDERER_REQUIRED',
  'EXT_ACCESS_CHANNEL_NOT_ALLOWED',
  'EXT_ACCESS_SCOPE_REQUIRED',
  'EXT_ACCESS_WORKSPACE_REQUIRED',
  'EXT_ACCESS_CONFIRM_DENIED',
  'EXT_ACCESS_CONFIRM_TIMEOUT',
  'EXT_ACCESS_CONFIRM_UNAVAILABLE',
  'EXT_ACCESS_RATE_LIMITED',
  'EXT_ACCESS_CAPABILITY_UNAVAILABLE',
  // 客户端单次请求超时（审查 P2-2）：与补丁 24 的超时族同退 5，不再
  // 无码落 INTERNAL_ERROR 退 1。
  'REQUEST_TIMEOUT',
])

/** 错误码 → 退出码（补丁 24 + r2.1 修正 3；AUTH_FAILED 由命令层决定，
 * 本表按 pair-token 语义收 3——unpair 与 send 在各自命令内先行处理）。 */
export function extAccessExitForCode(code: string): number {
  if (PAIRING_CODES.has(code) || code === 'AUTH_FAILED') return EXT_ACCESS_EXIT.pairing
  if (UNAVAILABLE_CODES.has(code)) return EXT_ACCESS_EXIT.unavailable
  if (USAGE_CODES.has(code)) return EXT_ACCESS_EXIT.usage
  if (DENIED_CODES.has(code)) return EXT_ACCESS_EXIT.denied
  // EXT_ACCESS_CONFLICT 与 pm_* / prj_* / pc_* 等服务层透传码 → 6。
  return EXT_ACCESS_EXIT.failed
}

/** 4 家族各自的 stderr hint（补丁 24 第二三行：各自 cli.externalAccess.* 文案）。 */
const UNAVAILABLE_HINT_KEYS: Record<string, string> = {
  POLO_NOT_RUNNING: 'cli.externalAccess.notRunning',
  POLO_STARTING: 'cli.externalAccess.starting',
  LAUNCH_UNAVAILABLE: 'cli.externalAccess.launchUnavailable',
  VERSION_INCOMPATIBLE: 'cli.externalAccess.versionIncompatible',
  PROTOCOL_VERSION_UNSUPPORTED: 'cli.externalAccess.serverUnverified',
  SERVER_VERSION_UNVERIFIED: 'cli.externalAccess.serverUnverified',
  CHANNEL_NOT_FOUND: 'cli.externalAccess.upgradeRequired',
}

/** 错误码 → stderr hint（i18n 已解析；空串 = 不带 hint 字段）。 */
export function extAccessHintForCode(code: string, fallbackMessage?: string): string {
  if (PAIRING_CODES.has(code) || code === 'AUTH_FAILED') {
    return i18n.t('cli.externalAccess.hint.pair')
  }
  const unavailableKey = UNAVAILABLE_HINT_KEYS[code]
  if (unavailableKey) return i18n.t(unavailableKey)
  if (USAGE_CODES.has(code)) return i18n.t('cli.externalAccess.hint.capList')
  if (DENIED_CODES.has(code)) {
    // 5 家族：externalAccess.error.<code> 七语键（C0 落的文案）。
    const text = i18n.t(extAccessErrorI18nKey(code))
    return text === extAccessErrorI18nKey(code) ? '' : text
  }
  if (code === 'EXT_ACCESS_CONFLICT') return i18n.t('cli.externalAccess.hint.conflict')
  // 服务层透传码：hint = 服务层 message 原样（补丁 24 末行）。
  return fallbackMessage ?? ''
}

/** stderr 单行错误 JSON（补丁 26/24 形状）。 */
export interface CliErrorFields {
  code: string
  message: string
  hint?: string
  data?: unknown
}

export function emitCliError(fields: CliErrorFields): void {
  const error: Record<string, unknown> = {
    code: fields.code,
    message: fields.message,
  }
  if (fields.hint) error.hint = fields.hint
  if (fields.data !== undefined) error.data = fields.data
  process.stderr.write(`${JSON.stringify({ error })}\n`)
}

/** 本地用法错误（1..600、坏 JSON、缺 id 等；不经网络）。 */
export class CliUsageError extends Error {
  readonly code = 'USAGE_ERROR'

  constructor(message: string) {
    super(message)
    this.name = 'CliUsageError'
  }
}

/** Polo 不可用三态与版本族（补丁 22）；命令层映射退出码 4。 */
export class PoloUnavailableError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'PoloUnavailableError'
    this.code = code
  }
}

export function isAuthFailedError(error: unknown): boolean {
  return (error as { code?: string } | undefined)?.code === 'AUTH_FAILED'
}

export function errorCodeOf(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code
}
