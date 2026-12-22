/**
 * POO-484 — DMG 双击自动安装：错误分类（纯函数）。
 *
 * 安装链路里的每个失败都归一成 (phase, reasonCode)，上层据此查 locale 文案表
 * 生成用户可懂的失败对话框（facts.md §7 的错误模型，文案全部自写）。
 * 本文件不 import electron / child_process，保持纯逻辑，单测直接覆盖全矩阵。
 */

/** 安装五阶段（进度窗副标题与失败归属）。 */
export type InstallPhase =
  | 'preparing'
  | 'copying'
  | 'verifying'
  | 'replacing'
  | 'launching'

/** 失败原因码（十类，语义对齐 facts.md §7，文字自写）。 */
export type InstallReasonCode =
  | 'source_missing'
  | 'disk_full'
  | 'permission_denied'
  | 'admin_cancelled'
  | 'copy_failed'
  | 'verify_failed'
  | 'stop_running_failed'
  | 'replace_failed'
  | 'launch_failed'
  | 'unknown_error'

/** 安装链路的统一错误：phase + reasonCode，可在任意一层抛出/接住。 */
export class DmgInstallError extends Error {
  readonly phase: InstallPhase
  readonly reasonCode: InstallReasonCode

  constructor(phase: InstallPhase, reasonCode: InstallReasonCode, message?: string) {
    super(message ?? `${phase}: ${reasonCode}`)
    this.name = 'DmgInstallError'
    this.phase = phase
    this.reasonCode = reasonCode
  }
}

/**
 * Node 的 fs 类错误 → 原因码。errno 优先，其次文本匹配（提权 shell / ditto
 * 的 stderr 没有 code 字段）；其余归 unknown_error，由调用方在必要时改判为
 * 更具体的阶段码（如 copying → copy_failed）。
 */
export function classifyNodeError(phase: InstallPhase, error: unknown): InstallReasonCode {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'ENOSPC') return 'disk_full'
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'permission_denied'
  if (code === 'ENOENT') return 'source_missing'
  const text = errorText(error)
  if (/operation not permitted|permission denied|not permitted|read-only/i.test(text)) {
    return 'permission_denied'
  }
  if (/no space left|disk full/i.test(text)) return 'disk_full'
  if (/no such file/i.test(text)) return 'source_missing'
  return 'unknown_error'
}

/**
 * osascript（提权安装）的失败 → 是否「用户取消」。facts.md §4：AppleScript
 * 以错误 -128 结束表示用户点了取消（stderr 文本形如
 * "execution error: User canceled. (-128)"，stdout 兜底匹配）。
 */
export function isOsascriptUserCancel(result: { stdout?: string; stderr?: string }): boolean {
  const text = `${result.stderr ?? ''}\n${result.stdout ?? ''}`.replace(/\r/g, '')
  return text.includes('-128') || /user\s+cancell?ed/i.test(text)
}

/** 通用兜底：把任意抛出物归成原因码（保留 DmgInstallError 的原分类）。 */
export function classifyInstallError(phase: InstallPhase, error: unknown): InstallReasonCode {
  if (error instanceof DmgInstallError) return error.reasonCode
  // execFile 的错误对象按 child_process 惯例携带 stdout/stderr（取消文本在这）。
  const carried = error as { stdout?: unknown; stderr?: unknown } | null
  const stdout = typeof carried?.stdout === 'string' ? carried.stdout : undefined
  const stderr = typeof carried?.stderr === 'string' ? carried.stderr : undefined
  if (isOsascriptUserCancel({ stdout, stderr }) || isOsascriptUserCancel({ stderr: errorText(error) })) {
    return 'admin_cancelled'
  }
  return classifyNodeError(phase, error)
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return ''
}
