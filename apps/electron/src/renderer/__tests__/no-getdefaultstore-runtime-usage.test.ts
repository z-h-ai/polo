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
 * The scan covers every .ts/.tsx file under src/renderer and EXCLUDES
 * `__tests__/`, `*.test.*`, `*.isolated.*` and `playground/` (so this file
 * never trips itself and test doubles stay free to pin the default store).
 * Comments are stripped before matching — the repo deliberately KEEPS prose
 * like "NOT getDefaultStore()" as the discipline reminder (RightSidebarPane,
 * use-browser-pane-events, …). What remains must contain:
 * - NO runtime CALL `getDefaultStore(`; and
 * - NO non-type value import of it from jotai — `import type` and pure type
 *   positions (`ReturnType<typeof getDefaultStore>`, `typeof import('jotai')
 *   .getDefaultStore`) carry no runtime footprint and are allowed.
 * The allow-list is empty: no file is exempt.
 * Run per-file: `bun test ./apps/electron/src/renderer/__tests__/no-getdefaultstore-runtime-usage.test.ts`
 */

import { describe, it, expect } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const RENDERER_DIR = join(import.meta.dir, '..')

// Assembled from fragments in the repo's source-scan style.
const CALLED_DEFAULT_STORE = ['getDefault', 'Store('].join('')
const VALUE_IMPORT_DEFAULT_STORE = new RegExp(
  [
    String.raw`import\s*\{[^}]*\b`,
    'getDefault',
    String.raw`Store\b[^}]*\}\s*from\s*['"]jotai['"]`,
  ].join(''),
)
const TYPEOF_DEFAULT_STORE = ['typeof', ' getDefault'].join('')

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

describe('POO-391 真机验收缺陷①: renderer production source never uses the jotai default store', () => {
  it('no production renderer source calls or runtime-imports getDefaultStore', () => {
    const files = walk(RENDERER_DIR).filter(file => !isExcluded(file))
    expect(files.length).toBeGreaterThan(100)

    const offenders: string[] = []
    for (const file of files) {
      const stripped = stripComments(readFileSync(file, 'utf8'))
      const calls = stripped.includes(CALLED_DEFAULT_STORE)
      const valueImport = VALUE_IMPORT_DEFAULT_STORE.test(stripped)
      // A value import whose ONLY remaining use sits in a `typeof` type
      // position is runtime-inert (App.tsx / useStaleSessionRecovery keep
      // their JotaiStore alias that way) — only flag a live runtime import.
      const typeOnly = stripped.includes(TYPEOF_DEFAULT_STORE)
      if (calls || (valueImport && !typeOnly)) {
        offenders.push(`${relative(RENDERER_DIR, file)}${calls ? ' :: call' : ' :: runtime import'}`)
      }
    }

    expect(offenders).toEqual([])
  })
})
