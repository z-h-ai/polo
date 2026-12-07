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
 * Strip comments and whitespace from TypeScript source using the compiler's
 * own scanner: trivia is skipped, string-like token text is masked to `""`
 * (a literal `shell.openPath(` inside a string must not count as a call),
 * and the remaining tokens are joined with spaces.
 *
 * Template substitutions need the scanner's own rescan hook: a plain scan()
 * loop treats the `}` that closes a `${...}` substitution as an ordinary
 * brace, so the template's closing backtick is misread as the START of a new
 * template that swallows the following code (it never reaches EndOfFile
 * correctly). Track substitution nesting and call reScanTemplateToken() on
 * the terminating `}` to emit TemplateMiddle/TemplateTail instead.
 */
export function codeWithoutComments(source: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, /* skipTrivia */ true, ts.LanguageVariant.Standard, source)
  const tokens: string[] = []
  // Per open substitution: the remaining brace depth until its `}` closes it.
  const templateSubstitutions: number[] = []
  let kind = scanner.scan()
  while (kind !== ts.SyntaxKind.EndOfFileToken) {
    if (kind === ts.SyntaxKind.TemplateHead || kind === ts.SyntaxKind.TemplateMiddle) {
      templateSubstitutions.push(1)
    } else if (kind === ts.SyntaxKind.TemplateTail) {
      if (templateSubstitutions.length > 0) templateSubstitutions.pop()
    } else if (kind === ts.SyntaxKind.OpenBraceToken && templateSubstitutions.length > 0) {
      templateSubstitutions[templateSubstitutions.length - 1]++
    } else if (kind === ts.SyntaxKind.CloseBraceToken && templateSubstitutions.length > 0) {
      const top = templateSubstitutions.length - 1
      templateSubstitutions[top]--
      if (templateSubstitutions[top] === 0) {
        templateSubstitutions.pop()
        kind = scanner.reScanTemplateToken(false) // TemplateMiddle or TemplateTail
        tokens.push('""')
        if (kind === ts.SyntaxKind.TemplateMiddle) templateSubstitutions.push(1)
        kind = scanner.scan()
        continue
      }
    }
    tokens.push(STRING_LIKE_KINDS.has(kind) ? '""' : scanner.getTokenText())
    kind = scanner.scan()
  }
  return tokens.join(' ')
}

const PRELOAD_DIR = join(import.meta.dir, '..')
const PRELOAD_ENTRIES = readdirSync(PRELOAD_DIR, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
  .map((entry) => entry.name)
  .sort()
  .map((name) => ({ name, source: readFileSync(join(PRELOAD_DIR, name), 'utf8') }))

const MAIN_INDEX_SOURCE = readFileSync(join(import.meta.dir, '../../main/index.ts'), 'utf8')
const MAIN_INDEX_STRIPPED = codeWithoutComments(MAIN_INDEX_SOURCE)
const SHELL_BRIDGE_SOURCE = readFileSync(join(import.meta.dir, '../../main/shell-bridge.ts'), 'utf8')

const BOOTSTRAP_SOURCE = PRELOAD_ENTRIES.find((entry) => entry.name === 'bootstrap.ts')!.source

// A direct `shell` call to either guarded API, with or without optional
// chaining. Matched against scanner tokens, where `?.` is ONE token and every
// token is space-separated (`shell ?. openPath (`), so `?` and `.` must be
// allowed to stand apart. Destructuring (`const { openPath } = shell`) is a
// known blind spot of a source-level guard.
const DIRECT_SHELL_CALL_RE = /\bshell\s*(?:\?\s*\.\s*|\.)\s*(showItemInFolder|openPath)\s*\(/
const FORWARDED_SHOW_RE = /ipcRenderer\s*\.\s*invoke\s*\(\s*SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL\s*,\s*\w+\s*\)/
const FORWARDED_OPEN_RE = /ipcRenderer\s*\.\s*invoke\s*\(\s*SHELL_OPEN_PATH_CHANNEL\s*,\s*\w+\s*\)/
// Matched against the comment-stripped index.ts, so commenting the mount line
// out fails this test. Dots are token-tolerant because the stripped text
// separates every token with a space.
const BRIDGE_MOUNT_RE = /registerShellBridge\s*\(\s*\{\s*handle\s*:\s*ipcMain\s*\.\s*handle\s*\.\s*bind\s*\(\s*ipcMain\s*\)/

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
      expect(BOOTSTRAP_SOURCE).toMatch(FORWARDED_SHOW_RE)
    })

    test('forwards open-path via SHELL_OPEN_PATH_CHANNEL', () => {
      expect(BOOTSTRAP_SOURCE).toMatch(FORWARDED_OPEN_RE)
    })
  })

  describe('main/index.ts actually mounts the shell bridge', () => {
    test('registers the bridge with ipcMain.handle bound to ipcMain (comment-aware)', () => {
      expect(MAIN_INDEX_STRIPPED, 'the registerShellBridge mount line in main/index.ts was removed or commented out').toMatch(
        BRIDGE_MOUNT_RE,
      )
    })

    test('shell-bridge.ts exports registerShellBridge', () => {
      expect(SHELL_BRIDGE_SOURCE.includes('export function registerShellBridge(')).toBe(true)
    })
  })

  describe('DIRECT_SHELL_CALL_RE matches direct calls through scanner tokens', () => {
    test.each([
      'void shell.openPath(p)',
      'void shell?.openPath(p)',
      'void shell ?. showItemInFolder(p)',
      'const u = `ws://127.0.0.1:${port}`; shell.showItemInFolder(p)',
      'const u = `a${ { b: 1 }.b }c`; void shell?.openPath(p)',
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
