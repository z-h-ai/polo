/**
 * 能力直通（POO-671 C4）— 执行器入参 zod 解析助手。
 *
 * 补丁 38 ⑳：执行器先过共享 zod——schema 与 manifest 同源（三处共用
 * session-tools-core/capability-types.ts 一份，禁再抄副本）。业务失败走
 * ok:false 不抛（types.ts 执行器契约），所以解析失败按结构化结果返回：
 * `validation_error` + 首个 issue 的字段路径与文案（POO-361——字段路径与
 * 允许值随 message 出走，AC-C4-11/12 的判据）。
 *
 * schema 参数取结构化 safeParse 面（handlers/rpc/project-members.ts 的
 * parseOrThrow 同款），不绑 zod 泛型签名。
 */

/** zod issue 的最小结构面（path + message）。 */
interface ValidationIssue {
  path: ReadonlyArray<PropertyKey>
  message: string
}

interface SafeParseShape<T> {
  safeParse(input: unknown): { success: true; data: T } | { success: false; error: { issues: ReadonlyArray<ValidationIssue> } }
}

export type ParsedCapabilityArgs<T> =
  | { ok: true; args: T }
  | { ok: false; message: string }

/** 解析一份能力入参；失败时给出带字段路径的 validation_error 文案。 */
export function parseCapabilityArgs<T>(schema: SafeParseShape<T>, raw: unknown): ParsedCapabilityArgs<T> {
  const parsed = schema.safeParse(raw)
  if (parsed.success) return { ok: true, args: parsed.data }
  const issue = parsed.error.issues[0]
  const path = issue ? issue.path.map(part => String(part)).join('.') : ''
  const head = issue ? `${path || '(root)'}: ${issue.message}` : '入参校验失败'
  const more = parsed.error.issues.length > 1 ? `（共 ${parsed.error.issues.length} 处校验失败）` : ''
  return { ok: false, message: `${head}${more}` }
}
