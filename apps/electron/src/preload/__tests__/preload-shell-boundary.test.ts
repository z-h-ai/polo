/**
 * POO-300 — source-level guard for the shell process boundary.
 *
 * This is an intentional source-level guard rather than an import-level unit
 * test: the preload entries have import-time side effects (Sentry preload
 * init, `ipcRenderer.sendSync(...)`, client connection setup), so loading
 * them inside a test would need the Electron runtime.
 *
 * Facts (electron/electron#38540 is specific to one API): calling
 * `shell.showItemInFolder` from the preload (renderer helper process) makes
 * Finder "Not Responding" for ~60s; the main-process call returns
 * immediately. `shell.openPath` is NOT reported to have that problem (it
 * returns instantly from the preload) — it is routed through the main
 * process too only so both shell handlers share one execution context.
 *
 * Assertion C below guards against "someone deletes the registerShellBridge
 * mount line in main/index.ts and the unit tests still pass": without the
 * mount, the preload forwards would invoke channels nobody listens on.
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

/** Token kinds whose text must be masked so strings cannot trip the guard. */
const STRING_LIKE_KINDS = new Set([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
])

/**
 * Strip comments from TypeScript source using the parser's own token stream:
 * only the parser recognizes regex literals, so a `/` that a hand-rolled
 * scanner would misread as the start of a comment can no longer desynchronise
 * the walk and hide a real `shell.` call. String-like token text is masked to
 * `""` (a literal `shell.openPath(` inside a string must not count as a call);
 * the remaining tokens keep their source text, joined with single spaces.
 */
export function codeWithoutComments(source: string): string {
  const sourceFile = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true)
  const tokens: string[] = []
  const visit = (node: ts.Node): void => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) {
      return // JSDoc subtrees: comment content must be dropped like any other comment
    }
    if (node.kind >= ts.SyntaxKind.FirstNode) {
      node.getChildren(sourceFile).forEach(visit)
      return
    }
    if (node.kind !== ts.SyntaxKind.EndOfFileToken) {
      tokens.push(STRING_LIKE_KINDS.has(node.kind) ? '""' : node.getText(sourceFile))
    }
  }
  visit(sourceFile)
  return tokens.join(' ')
}

const PRELOAD_DIR = join(import.meta.dir, '..')
const PRELOAD_ENTRIES = readdirSync(PRELOAD_DIR, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
  .map((entry) => entry.name)
  .sort()
  .map((name) => ({ name, source: readFileSync(join(PRELOAD_DIR, name), 'utf8') }))

const MAIN_INDEX_SOURCE = readFileSync(join(import.meta.dir, '../../main/index.ts'), 'utf8')
const SHELL_BRIDGE_SOURCE = readFileSync(join(import.meta.dir, '../../main/shell-bridge.ts'), 'utf8')

const BOOTSTRAP_SOURCE = PRELOAD_ENTRIES.find((entry) => entry.name === 'bootstrap.ts')!.source
const BOOTSTRAP_STRIPPED = codeWithoutComments(BOOTSTRAP_SOURCE)

// A direct `shell` call to either guarded API, with or without optional
// chaining. Matched against the space-separated token text that
// codeWithoutComments produces from the parser: `?.` is ONE token there and
// every token is separated by a space (`shell ?. openPath (`), so `?` and `.`
// must be allowed to stand apart, and the trailing group also catches the
// optional-call spelling `shell.openPath?.(`. Blind spots a source-level
// guard cannot see: destructuring (`const { openPath } = shell`), import
// aliases (`import { shell as s } from 'electron'`) and taking the method
// out into a variable before calling it.
const DIRECT_SHELL_CALL_RE = /\bshell\s*(?:\?\s*\.\s*|\.)\s*(showItemInFolder|openPath)\s*(?:\?\s*\.\s*)?\(/
const FORWARDED_SHOW_RE = /ipcRenderer\s*\.\s*invoke\s*\(\s*SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL\s*,\s*\w+\s*\)/
const FORWARDED_OPEN_RE = /ipcRenderer\s*\.\s*invoke\s*\(\s*SHELL_OPEN_PATH_CHANNEL\s*,\s*\w+\s*\)/

/**
 * AST-level facts the mount in main/index.ts must satisfy, reported as
 * readable failure messages (an empty array means the guard holds). Exported
 * so the table-driven self-checks below can pin this logic itself.
 * (a) a `registerShellBridge(<object literal>)` call exists;
 * (b) its `handle` property binds `ipcMain.handle` to `ipcMain`, either as
 *     `ipcMain.handle.bind(ipcMain)` or as a two-parameter
 *     `(a, b) => ipcMain.handle(a, b)` wrapper — property order and the two
 *     spellings are both accepted, and both spellings must be written inline:
 *     a pre-bound alias (`const h = ipcMain.handle.bind(ipcMain)`) is
 *     rejected on purpose;
 * (c) no `if` sits between the call and its nearest enclosing function (or
 *     the module) — the call is not made conditional on a run mode. Known
 *     limitations, accepted on purpose: `try`/`catch`/`finally` blocks,
 *     ternaries, `switch` statements, a wrapping helper function and an IIFE
 *     inside an `if` are NOT detected. The real mount lives inside the `try`
 *     of `app.whenReady().then(async () => { try { … } catch { … } })` in
 *     main/index.ts, next to the `__dialog:*` registrations (pre-existing
 *     structure), so a `try`/`catch` wrapper is intentionally allowed here.
 */
export function shellBridgeMountProblems(source: string): string[] {
  const sourceFile = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
  const found: Array<{ call: ts.CallExpression; ancestors: ts.Node[] }> = []
  const visit = (node: ts.Node, ancestors: ts.Node[]): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'registerShellBridge') {
      found.push({ call: node, ancestors })
    }
    ts.forEachChild(node, (child) => visit(child, [...ancestors, node]))
  }
  visit(sourceFile, [])

  const problems: string[] = []
  if (found.length === 0) {
    problems.push('(a) no `registerShellBridge(<object literal>)` call was found in main/index.ts')
    return problems
  }
  for (const { call, ancestors } of found) {
    const literal = call.arguments[0]
    if (!literal || !ts.isObjectLiteralExpression(literal)) {
      problems.push('(a) the registerShellBridge call does not take an object literal argument')
      continue
    }
    const handle = literal.properties.find(
      (property) => ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === 'handle',
    )
    if (!handle || !ts.isPropertyAssignment(handle)) {
      problems.push('(b) the registerShellBridge object literal has no `handle` property')
    } else if (!isIpcMainHandleBind(handle.initializer) && !isIpcMainHandleWrapper(handle.initializer)) {
      problems.push('(b) the `handle` property must be `ipcMain.handle.bind(ipcMain)` or a two-parameter `(a, b) => ipcMain.handle(a, b)` wrapper')
    }
    if (isInsideConditionalBranch(ancestors)) {
      problems.push('(c) the registerShellBridge call sits inside an `if` branch — it is not made conditional on a run mode')
    }
  }
  return problems
}

/** `ipcMain.handle.bind(ipcMain)` — the bound-method form the production mount uses. */
function isIpcMainHandleBind(initializer: ts.Expression): boolean {
  if (!ts.isCallExpression(initializer)) return false
  const { expression, arguments: args } = initializer
  if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== 'bind') return false
  const owner = expression.expression
  return ts.isPropertyAccessExpression(owner)
    && owner.name.text === 'handle'
    && ts.isIdentifier(owner.expression)
    && owner.expression.text === 'ipcMain'
    && args.length === 1
    && ts.isIdentifier(args[0])
    && args[0].text === 'ipcMain'
}

/** A two-parameter `(a, b) => ipcMain.handle(a, b)` wrapper: expression body, or one return of it. */
function isIpcMainHandleWrapper(initializer: ts.Expression): boolean {
  if (!ts.isArrowFunction(initializer) && !ts.isFunctionExpression(initializer)) return false
  if (initializer.parameters.length !== 2) return false
  const [first, second] = initializer.parameters
  if (!ts.isIdentifier(first.name) || !ts.isIdentifier(second.name)) return false
  let call: ts.Expression | undefined
  if (ts.isBlock(initializer.body)) {
    const statements = initializer.body.statements
    if (statements.length !== 1 || !ts.isReturnStatement(statements[0])) return false
    call = statements[0].expression
  } else {
    call = initializer.body
  }
  if (!call || !ts.isCallExpression(call)) return false
  const { expression, arguments: args } = call
  return ts.isPropertyAccessExpression(expression)
    && expression.name.text === 'handle'
    && ts.isIdentifier(expression.expression)
    && expression.expression.text === 'ipcMain'
    && args.length === 2
    && ts.isIdentifier(args[0])
    && args[0].text === first.name.text
    && ts.isIdentifier(args[1])
    && args[1].text === second.name.text
}

/** True when an `if` sits between the call and its nearest enclosing function (or the module). */
function isInsideConditionalBranch(ancestors: ts.Node[]): boolean {
  for (const ancestor of [...ancestors].reverse()) {
    if (
      ts.isArrowFunction(ancestor) || ts.isFunctionExpression(ancestor)
      || ts.isFunctionDeclaration(ancestor) || ts.isSourceFile(ancestor)
    ) {
      return false
    }
    if (ts.isIfStatement(ancestor)) return true
  }
  return false
}

describe('preload shell process boundary (POO-300 / electron#38540)', () => {
  describe('no preload entry calls shell.showItemInFolder / shell.openPath directly', () => {
    test.each(PRELOAD_ENTRIES.map((entry) => [entry.name, entry.source] as const))(
      '%s has no direct shell call (comments/strings masked)',
      (_name, source) => {
        expect(codeWithoutComments(source), `${_name} must route shell calls through the main-process bridge`).not.toMatch(
          DIRECT_SHELL_CALL_RE,
        )
      },
    )
  })

  describe('bootstrap.ts forwards both shell capabilities to the main-process bridge', () => {
    test('forwards show-in-folder via SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL', () => {
      expect(BOOTSTRAP_STRIPPED, 'the forward must be live code, not a commented-out line').toMatch(FORWARDED_SHOW_RE)
    })

    test('forwards open-path via SHELL_OPEN_PATH_CHANNEL', () => {
      expect(BOOTSTRAP_STRIPPED, 'the forward must be live code, not a commented-out line').toMatch(FORWARDED_OPEN_RE)
    })
  })

  describe('bootstrap forward assertion self-check (comment stripping is load-bearing)', () => {
    // The forward assertions above run against codeWithoutComments(bootstrap.ts):
    // a forward that exists only inside a comment must not count as live. These
    // snippets pin that stripping behaviour for every comment shape, plus the
    // wiring (the shared constant really is the stripped source).
    test.each([
      '// ipcRenderer.invoke(SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL, path)',
      '/* ipcRenderer.invoke(SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL, path) */ void noop()',
      '/** ipcRenderer.invoke(SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL, path) */ void noop()',
    ])('a forward written as %s only matches before stripping', (source) => {
      expect(source, 'sanity: the raw text does contain the forward').toMatch(FORWARDED_SHOW_RE)
      expect(codeWithoutComments(source), 'comment stripping must hide the commented-out forward').not.toMatch(
        FORWARDED_SHOW_RE,
      )
    })

    test('the shared bootstrap constant is the comment-stripped source', () => {
      expect(BOOTSTRAP_STRIPPED).toBe(codeWithoutComments(BOOTSTRAP_SOURCE))
    })
  })

  describe('main/index.ts actually mounts the shell bridge', () => {
    test('registers the bridge with ipcMain.handle bound to ipcMain, not inside an `if` branch (AST)', () => {
      const problems = shellBridgeMountProblems(MAIN_INDEX_SOURCE)
      expect(problems, 'the registerShellBridge mount in main/index.ts does not satisfy the guard').toEqual([])
    })

    test('shell-bridge.ts exports registerShellBridge', () => {
      expect(SHELL_BRIDGE_SOURCE.includes('export function registerShellBridge(')).toBe(true)
    })
  })

  describe('shellBridgeMountProblems self-check (table-driven)', () => {
    // The mount guard is plain logic of its own; these minimal snippets pin
    // what it accepts and rejects so that breaking the AST walk (the (c)
    // check, the bind validation, the object-literal requirement) turns the
    // suite red instead of silently passing. `app`, `ipcMain`, `shell`,
    // `registerShellBridge`, `deps`, `h`, `channel` and `listener` below are
    // bare identifiers — the guard only looks at syntax, not at real imports.
    test.each([
      [
        'a minimal module-level mount',
        'app.whenReady().then(async () => { registerShellBridge({ handle: ipcMain.handle.bind(ipcMain), shell }) })',
      ],
      [
        'property order swapped',
        'registerShellBridge({ shell, handle: ipcMain.handle.bind(ipcMain) })',
      ],
      [
        'the two-parameter arrow wrapper spelling',
        'registerShellBridge({ shell, handle: (channel, listener) => ipcMain.handle(channel, listener) })',
      ],
      [
        // The real main/index.ts mount sits inside the `try` of
        // app.whenReady().then(async () => { try { … } catch { … } }) (next to
        // the __dialog:* registrations, pre-existing structure) — try/catch is
        // intentionally allowed; see the (c) known-limitations note above.
        'the real main/index.ts shape: mounted inside a try/catch',
        'app.whenReady().then(async () => { try { registerShellBridge({ handle: ipcMain.handle.bind(ipcMain), shell }) } catch { reportMountFailure() } })',
      ],
    ])('accepts: %s', (_label, source) => {
      expect(shellBridgeMountProblems(source), `${_label} must pass the mount guard`).toEqual([])
    })

    test.each([
      [
        'no registerShellBridge call at all',
        'app.whenReady().then(async () => { registerDialogHandlers() })',
        '(a)',
      ],
      [
        'the argument is not an object literal',
        'registerShellBridge(deps)',
        '(a)',
      ],
      [
        'handle binds the wrong ipcMain method',
        'registerShellBridge({ handle: ipcMain.on.bind(ipcMain), shell })',
        '(b)',
      ],
      [
        'handle is an unbound ipcMain.handle reference',
        'registerShellBridge({ handle: ipcMain.handle, shell })',
        '(b)',
      ],
      [
        'handle is a pre-bound alias, not one of the two inline spellings',
        'const h = ipcMain.handle.bind(ipcMain); registerShellBridge({ handle: h, shell })',
        '(b)',
      ],
      [
        'the call sits inside an `if` branch',
        'if (isDevMode) { registerShellBridge({ handle: ipcMain.handle.bind(ipcMain), shell }) }',
        '(c)',
      ],
    ])('rejects: %s', (_label, source, marker) => {
      const problems = shellBridgeMountProblems(source)
      expect(problems, `${_label} must fail the mount guard`).not.toEqual([])
      expect(problems.join(' | '), `${_label} must name the violated fact`).toContain(marker)
    })
  })

  describe('DIRECT_SHELL_CALL_RE matches direct calls through parser tokens', () => {
    test.each([
      'void shell.openPath(p)',
      'void shell?.openPath(p)',
      'void shell.openPath?.(p)',
      'void shell ?. showItemInFolder(p)',
      'const u = `ws://127.0.0.1:${port}`; shell.showItemInFolder(p)',
      'const u = `a${ { b: 1 }.b }c`; void shell?.openPath(p)',
      "const re = /['\"]/; void shell.openPath(p)",
      'const isHttp = /^https?:\\/\\//; void shell.openPath(p)',
      'const m = x.match(/`/); void shell.openPath(p)',
      'const u = `${x.replace(/[{]/g, \'\')}`; void shell?.openPath(p)',
    ])('matches a direct call: %s', (source) => {
      expect(codeWithoutComments(source)).toMatch(DIRECT_SHELL_CALL_RE)
    })

    test.each([
      '// shell.openPath(p) is forbidden here\nvoid shell.openExternal(u)',
      '/* shell?.showItemInFolder(p) */ void shell.openExternal(u)',
      'const s = "shell.openPath(p)"',
    ])('does not match a comment or string occurrence: %s', (source) => {
      expect(codeWithoutComments(source)).not.toMatch(DIRECT_SHELL_CALL_RE)
    })
  })
})
