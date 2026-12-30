// POO-593 U0: release validation-mode capability table + expression evaluator.
//
// Single source of truth for:
//   * which artifact validation modes are legal on a release build leg,
//   * which modes must produce the macOS Developer ID signing audit records,
//   * a small GitHub-Actions-expression evaluator (exactly the subset that
//     `.github/workflows/electron-artifact-full.yml` uses in
//     `POLO_AI_ARTIFACT_VALIDATION_MODE` and the "Require macOS Developer ID
//     signing audit" step `if`) so the release content guard can decide each
//     matrix leg's effective mode without pulling in an expression library.
//
// Consumers: scripts/release-content-guard.ts (检查三 验证档) and its unit
// tests. Pure functions only — no filesystem, no subprocesses.
//
// `smoke` intentionally produces no signing audit records (it skips the
// signed/notarized lifecycle), so a leg covered by the audit step must never
// resolve to `smoke` — that is exactly how v0.116-v0.119's macos-x64 leg
// burned its releases (see the workflow's cross-build comment and
// scripts/__tests__/fixtures/release-content-guard/PROVENANCE.md).

export const LEGAL_MODES = ['smoke', 'signing', 'full', 'bootstrap'] as const
export type ValidationMode = (typeof LEGAL_MODES)[number]

// Modes whose build produces the release-signing-audit jsonl. `smoke` does not.
export const AUDIT_PRODUCING_MODES = ['signing', 'full', 'bootstrap'] as const

export function isLegalMode(value: string): boolean {
  return (LEGAL_MODES as readonly string[]).includes(value)
}

export function isAuditProducingMode(value: string): boolean {
  return (AUDIT_PRODUCING_MODES as readonly string[]).includes(value)
}

/** Values the evaluator can produce: string literals, booleans, null. */
export type ExprValue = string | boolean | null

/**
 * Thrown when an expression uses syntax outside the supported subset. The
 * guard turns this into a red finding — undecidable must mean red, never a
 * guess (fail-closed).
 */
export class ExpressionUnsupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExpressionUnsupportedError'
  }
}

export interface WorkflowInputDecl {
  type: 'boolean' | 'string' | 'other'
  /** For string-typed workflow_call inputs: the declared default ('' when absent). */
  default?: ExprValue
}

export interface ExprEvalContext {
  /** The matrix entry whose fields `matrix.<field>` reads. */
  matrix: Record<string, unknown>
  /** Declarations from `on.workflow_call.inputs`, used to enumerate values. */
  inputDecls: Record<string, WorkflowInputDecl>
}

// ---------------------------------------------------------------------------
// Expression support: `&&` `||` `==` `!=` `(` `)` 'single-quoted literals',
// `matrix.<field>`, `inputs.<field>`. Function calls, numbers, `github.*`,
// `!`, comparisons other than ==/!= and indexing are NOT supported and fail
// red with a message saying what is missing.
// ---------------------------------------------------------------------------

type ExprToken =
  | { kind: 'op'; op: '(' | ')' | '&&' | '||' | '==' | '!=' }
  | { kind: 'str'; value: string }
  | { kind: 'name'; name: string }

const NAME_START = /[A-Za-z_]/
const NAME_CHARS = /[A-Za-z0-9_.-]/

function tokenizeExpression(expr: string): ExprToken[] {
  const tokens: ExprToken[] = []
  let i = 0
  while (i < expr.length) {
    const c = expr[i]
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      i++
      continue
    }
    if (c === '(' || c === ')') {
      tokens.push({ kind: 'op', op: c })
      i++
      continue
    }
    if (c === '&') {
      if (expr[i + 1] === '&') {
        tokens.push({ kind: 'op', op: '&&' })
        i += 2
        continue
      }
      throw new ExpressionUnsupportedError(`不支持的单个「&」（位置 ${i}）：求值器只支持 && 与 ||`)
    }
    if (c === '|') {
      if (expr[i + 1] === '|') {
        tokens.push({ kind: 'op', op: '||' })
        i += 2
        continue
      }
      throw new ExpressionUnsupportedError(`不支持的单个「|」（位置 ${i}）：求值器只支持 && 与 ||`)
    }
    if (c === '=') {
      if (expr[i + 1] === '=') {
        tokens.push({ kind: 'op', op: '==' })
        i += 2
        continue
      }
      throw new ExpressionUnsupportedError(`不支持的单个「=」（位置 ${i}）：相等比较请写 ==`)
    }
    if (c === '!') {
      if (expr[i + 1] === '=') {
        tokens.push({ kind: 'op', op: '!=' })
        i += 2
        continue
      }
      throw new ExpressionUnsupportedError(`不支持的一元「!」（位置 ${i}）：求值器不支持取反，可用 == 与布尔字面量改写`)
    }
    if (c === "'") {
      // GitHub escapes a single quote inside a literal by doubling it ('').
      let raw = ''
      i++
      let closed = false
      while (i < expr.length) {
        if (expr[i] === "'" && expr[i + 1] === "'") {
          raw += "'"
          i += 2
          continue
        }
        if (expr[i] === "'") {
          i++
          closed = true
          break
        }
        raw += expr[i]
        i++
      }
      if (!closed) throw new ExpressionUnsupportedError(`字符串字面量没有闭合（位置 ${i}）`)
      tokens.push({ kind: 'str', value: raw })
      continue
    }
    if (NAME_START.test(c)) {
      let name = ''
      while (i < expr.length && NAME_CHARS.test(expr[i])) {
        name += expr[i]
        i++
      }
      tokens.push({ kind: 'name', name })
      continue
    }
    throw new ExpressionUnsupportedError(`不支持的表达式记号「${c}」（位置 ${i}）：求值器只支持 ( ) && || == != '字面量' matrix.<字段> inputs.<字段>`)
  }
  return tokens
}

type ExprAst =
  | { kind: 'str'; value: string }
  | { kind: 'matrixRef'; field: string }
  | { kind: 'inputRef'; field: string }
  | { kind: 'and'; left: ExprAst; right: ExprAst }
  | { kind: 'or'; left: ExprAst; right: ExprAst }
  | { kind: 'eq'; left: ExprAst; right: ExprAst }
  | { kind: 'ne'; left: ExprAst; right: ExprAst }

class ExprParser {
  private pos = 0

  constructor(private readonly tokens: ExprToken[]) {}

  parse(): ExprAst {
    if (this.tokens.length === 0) throw new ExpressionUnsupportedError('表达式为空')
    const node = this.parseOr()
    if (this.pos < this.tokens.length) {
      throw new ExpressionUnsupportedError(`表达式有剩余记号（第 ${this.pos + 1} 个）：检查括号配对`)
    }
    return node
  }

  private peek(): ExprToken | undefined {
    return this.tokens[this.pos]
  }

  private isOp(op: '&&' | '||' | '==' | '!=' | '(' | ')'): boolean {
    const t = this.peek()
    return t !== undefined && t.kind === 'op' && t.op === op
  }

  private parseOr(): ExprAst {
    let left = this.parseAnd()
    while (this.isOp('||')) {
      this.pos++
      left = { kind: 'or', left, right: this.parseAnd() }
    }
    return left
  }

  private parseAnd(): ExprAst {
    let left = this.parseEquality()
    while (this.isOp('&&')) {
      this.pos++
      left = { kind: 'and', left, right: this.parseEquality() }
    }
    return left
  }

  private parseEquality(): ExprAst {
    let left = this.parsePrimary()
    for (;;) {
      if (this.isOp('==')) {
        this.pos++
        left = { kind: 'eq', left, right: this.parsePrimary() }
        continue
      }
      if (this.isOp('!=')) {
        this.pos++
        left = { kind: 'ne', left, right: this.parsePrimary() }
        continue
      }
      return left
    }
  }

  private parsePrimary(): ExprAst {
    const t = this.peek()
    if (t === undefined) throw new ExpressionUnsupportedError('表达式意外结束')
    if (t.kind === 'op' && t.op === '(') {
      this.pos++
      const inner = this.parseOr()
      if (!this.isOp(')')) throw new ExpressionUnsupportedError('缺少闭合括号 )')
      this.pos++
      return inner
    }
    if (t.kind === 'str') {
      this.pos++
      return { kind: 'str', value: t.value }
    }
    if (t.kind === 'name') {
      this.pos++
      if (t.name.startsWith('matrix.') && t.name.length > 'matrix.'.length) {
        return { kind: 'matrixRef', field: t.name.slice('matrix.'.length) }
      }
      if (t.name.startsWith('inputs.') && t.name.length > 'inputs.'.length) {
        return { kind: 'inputRef', field: t.name.slice('inputs.'.length) }
      }
      throw new ExpressionUnsupportedError(`不支持的记号「${t.name}」：求值器只支持 matrix.<字段> 与 inputs.<字段>（github.*、函数调用等都不支持）`)
    }
    throw new ExpressionUnsupportedError(`不支持的表达式记号（位置 ${this.pos + 1}）`)
  }
}

/** GitHub truthiness: false, null and the empty string are falsy. */
export function isTruthy(value: ExprValue): boolean {
  return !(value === false || value === null || value === '')
}

// GitHub ignores case when comparing strings and coerces loosely across
// string/boolean; null compares equal to ''.
function ghEquals(a: ExprValue, b: ExprValue): boolean {
  if ((a === null && b === '') || (b === null && a === '')) return true
  if (typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase()
  if (typeof a === 'boolean' && typeof b === 'boolean') return a === b
  if (typeof a === 'boolean' && typeof b === 'string') return String(a).toLowerCase() === b.toLowerCase()
  if (typeof a === 'string' && typeof b === 'boolean') return a.toLowerCase() === String(b).toLowerCase()
  return false
}

function evalAst(node: ExprAst, matrix: Record<string, unknown>, inputs: Record<string, ExprValue>): ExprValue {
  switch (node.kind) {
    case 'str':
      return node.value
    case 'matrixRef': {
      // GitHub reads a missing matrix property as the empty string.
      if (!(node.field in matrix)) return ''
      const v = matrix[node.field]
      if (typeof v === 'string' || typeof v === 'boolean') return v
      if (v === null || v === undefined) return ''
      throw new ExpressionUnsupportedError(`matrix.${node.field} 的值类型（${typeof v}）超出求值器支持的字符串/布尔`)
    }
    case 'inputRef':
      return inputs[node.field]
    case 'and': {
      const left = evalAst(node.left, matrix, inputs)
      return isTruthy(left) ? evalAst(node.right, matrix, inputs) : left
    }
    case 'or': {
      const left = evalAst(node.left, matrix, inputs)
      return isTruthy(left) ? left : evalAst(node.right, matrix, inputs)
    }
    case 'eq':
      return ghEquals(evalAst(node.left, matrix, inputs), evalAst(node.right, matrix, inputs))
    case 'ne':
      return !ghEquals(evalAst(node.left, matrix, inputs), evalAst(node.right, matrix, inputs))
  }
}

function collectInputRefs(node: ExprAst, into: Set<string>): void {
  switch (node.kind) {
    case 'inputRef':
      into.add(node.field)
      break
    case 'and':
    case 'or':
    case 'eq':
    case 'ne':
      collectInputRefs(node.left, into)
      collectInputRefs(node.right, into)
      break
    default:
      break
  }
}

function parseExpression(expr: string): ExprAst {
  return new ExprParser(tokenizeExpression(expr)).parse()
}

/**
 * All values the expression can take under every combination of the declared
 * boolean workflow inputs (each boolean input enumerates {true, false}; the
 * plan calls this out explicitly — when the result is not unique, EVERY
 * possible result must land inside the accepted set, otherwise red).
 * Throws ExpressionUnsupportedError on unsupported syntax or undeclared
 * inputs — callers must fail closed on it.
 */
export function evaluatePossible(expr: string, context: ExprEvalContext): ExprValue[] {
  const ast = parseExpression(expr)
  const refs = new Set<string>()
  collectInputRefs(ast, refs)
  const domains: { name: string; values: ExprValue[] }[] = []
  for (const name of refs) {
    const decl = context.inputDecls[name]
    if (!decl) {
      throw new ExpressionUnsupportedError(`inputs.${name} 未在工作流 inputs 段声明，无法枚举它的取值`)
    }
    if (decl.type !== 'boolean') {
      // 设计「不支持即红」（POO-593 U0 review 应修3）：模式表达式只能引用
      // boolean 输入。string／other 型输入（哪怕带 default）一旦被表达式引
      // 用，就无法按 {true,false} 枚举来证明「每个可能结果都落在合法集」，
      // 必须直接抛错走红，不能拿默认值当唯一取值混过去。
      throw new ExpressionUnsupportedError(
        `inputs.${name} 的声明类型不是 boolean（${decl.type}${decl.type === 'string' ? `，default ${JSON.stringify(decl.default ?? '')}` : ''}），无法按 {true,false} 枚举它的取值`,
      )
    }
    domains.push({ name, values: [true, false] })
  }
  const results: ExprValue[] = []
  const seen = new Set<string>()
  const assign: Record<string, ExprValue> = {}
  const walk = (index: number): void => {
    if (index === domains.length) {
      const value = evalAst(ast, context.matrix, assign)
      const key = `${typeof value}:${String(value)}`
      if (!seen.has(key)) {
        seen.add(key)
        results.push(value)
      }
      return
    }
    for (const v of domains[index].values) {
      assign[domains[index].name] = v
      walk(index + 1)
    }
  }
  walk(0)
  return results
}

/**
 * Strip the `${{ ... }}` wrapper GitHub allows around expressions, if present.
 */
export function stripExpressionWrapper(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('${{') && trimmed.endsWith('}}')) {
    return trimmed.slice(3, -2).trim()
  }
  return trimmed
}

/**
 * Turn a GitHub env VALUE into something the expression evaluator can read
 * (POO-593 U0 review 建议8). GitHub only treats an env value as an expression
 * when it is wrapped in `${{ }}`; a plain value like
 * `POLO_AI_ARTIFACT_VALIDATION_MODE: signing` is the literal string "signing"
 * and must not be tokenized (the bare word would fail the tokenizer with
 * 「不支持的记号」 — a false red). `if:` keys are ALWAYS expressions and never
 * go through here.
 */
export function envValueToExpression(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.includes('${{')) return stripExpressionWrapper(trimmed)
  // plain literal: quote it so the evaluator sees a string literal; GitHub
  // escapes an embedded single quote by doubling it
  return `'${trimmed.replace(/'/g, "''")}'`
}

/**
 * A matrix leg's effective validation modes (all possible values, since
 * boolean inputs enumerate): an explicit `validation_mode` wins; otherwise
 * the job env default expression is evaluated with the entry as the matrix
 * context. Throws ExpressionUnsupportedError — the guard fails closed on it.
 */
export function resolveEntryValidationModes(
  entry: Record<string, unknown>,
  defaultExpr: string,
  inputDecls: Record<string, WorkflowInputDecl>,
): ExprValue[] {
  const explicit = entry.validation_mode
  if (typeof explicit === 'string') {
    const v = explicit.trim()
    if (v !== '') return [v]
  } else if (explicit !== undefined && explicit !== null) {
    throw new ExpressionUnsupportedError(`matrix.validation_mode 不是字符串（${typeof explicit}），无法判定有效模式`)
  }
  return evaluatePossible(defaultExpr, { matrix: entry, inputDecls })
}
