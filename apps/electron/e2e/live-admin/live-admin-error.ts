// POO-546 审查修复（P3-5）：LiveAdminError 从 launch.ts 抽到独立模块。
// 动机：connector-identity-fixture.ts 复用这个错误类型时被迫反向引用 launch.ts，
// 形成 launch.ts ⇄ connector-identity-fixture.ts 的双向引用。本模块零依赖，
// launch.ts 原样再导出，既有导入方（login.ts、browser-login*、各测试）不受影响。

/** live-admin 工具链的统一失败类型：code 分类 + 退出码 + 可选处置提示。 */
export class LiveAdminError extends Error {
  readonly code: string
  readonly hint?: string
  /** 客户端标准错误末若干行（已脱敏）；只有客户端已经起过的失败才带（Plan 失败字段）。 */
  readonly stderrTail?: string
  readonly exitCode: 1 | 2

  constructor(code: string, message: string, exitCode: 1 | 2, hint?: string, stderrTail?: string) {
    super(message)
    this.name = 'LiveAdminError'
    this.code = code
    this.exitCode = exitCode
    this.hint = hint
    this.stderrTail = stderrTail
  }
}
