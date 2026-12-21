/**
 * POO-391 真机验收缺陷① — production renderer source never touches the jotai
 * DEFAULT store.
 *
 * Source-scan (the no-blocked-url-copy / pfu16 pattern): the real-device
 * defect shipped because three spots (settings pages + the composer's module
 * loader) wrote `inputSettingsAtom` into `getDefaultStore()` while the
 * production root <JotaiProvider> creates its OWN store — the write landed
 * somewhere every useAtomValue reader could never see, so saves persisted
 * while the UI and the composer stayed on their initial defaults forever.
 *
 * Review fix-F D-2 tightened this guard (review found five shapes the earlier
 * call/import-shape matching let through, e.g. a bare `const d =
 * getDefaultStore` alias, non-'jotai' import shapes, re-exports). The rule is
 * now shape-agnostic: after stripping comments and the two RUNTIME-INERT type
 * positions, ANY remaining `getDefaultStore` mention is an offender — no
 * file-level exemptions, no `from 'jotai'` shape matching. A VALUE import
 * (even one used only in a `typeof` position) must be rewritten as `import
 * type` or it is reported.
 *
 * Strips, kept deliberately conservative:
 * - comments (block, full-line and trailing `//`; a `//` after `:` — URLs —
 *   is left intact): the repo deliberately KEEPS prose like "NOT
 *   getDefaultStore()" as the discipline reminder (RightSidebarPane,
 *   use-browser-pane-events, …);
 * - whole lines that START with `import type` and contain the name (the
 *   runtime-inert form, see lib/send-failure-apply.ts); a MULTI-LINE type
 *   import's continuation line carrying the bare name stays visible and is
 *   reported — expected: write it on the `import type` line;
 * - `typeof getDefaultStore` type positions, including the
 *   `typeof import('jotai').getDefaultStore` form (atoms/*`JotaiStore`
 *   aliases) — typecheck proves these carry no runtime footprint; anything
 *   else surviving the strips is code.
 *
 * The scan covers every .ts/.tsx file under src/renderer and EXCLUDES
 * `__tests__/`, `*.test.*`, `*.isolated.*` and `playground/` (so this file
 * never trips itself and test doubles stay free to pin the default store).
 * The allow-list is empty: no file is exempt.
 * Run per-file: `bun test ./apps/electron/src/renderer/__tests__/no-getdefaultstore-runtime-usage.test.ts`
 */

import { describe, it, expect } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const RENDERER_DIR = join(import.meta.dir, '..')

const RUNTIME_MENTION = /\bgetDefaultStore\b/
/** Whole-line strip ONLY: starts with `import type` AND carries the name. */
const TYPE_IMPORT_LINE = /^[ \t]*import[ \t]+type\b[^\n]*getDefaultStore[^\n]*$/gm
/** Type positions: `typeof getDefaultStore` and `typeof import('jotai').getDefaultStore`. */
const TYPEOF_DEFAULT_STORE = /typeof[ \t]+(?:import\([^)]*\)[ \t]*\.[ \t]*)?getDefaultStore\b/g

function walk(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) {
      walk(full, acc)
    } else if (/\.(ts|tsx)$/.test(entry)) {
      acc.push(full)
    }
  }
  return acc
}

function isExcluded(file: string): boolean {
  const base = file.split('/').pop() ?? file
  return file.includes('__tests__/') || file.includes('/playground/') || /\.test\./.test(base) || /\.isolated\./.test(base)
}

/** Block + line comments only; a `//` after `:` (URLs) is left intact. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/[ \t]\/\/.*$/gm, '')
}

function runtimeMentions(source: string): string {
  return stripComments(source)
    .replace(TYPE_IMPORT_LINE, '')
    .replace(TYPEOF_DEFAULT_STORE, '')
}

describe('POO-391 真机验收缺陷①: renderer production source never uses the jotai default store', () => {
  it('no production renderer source mentions getDefaultStore outside comments and inert type positions', () => {
    const files = walk(RENDERER_DIR).filter(file => !isExcluded(file))
    expect(files.length).toBeGreaterThan(100)

    const offenders: string[] = []
    for (const file of files) {
      if (RUNTIME_MENTION.test(runtimeMentions(readFileSync(file, 'utf8')))) {
        offenders.push(relative(RENDERER_DIR, file))
      }
    }

    expect(offenders).toEqual([])
  })
})
