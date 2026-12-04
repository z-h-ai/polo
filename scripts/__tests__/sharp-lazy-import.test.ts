import { describe, expect, it } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { extname, join, relative } from 'node:path'

const root = join(import.meta.dir, '..', '..')
const scanRoots = [join(root, 'packages'), join(root, 'apps', 'electron', 'src')]
const extensions = new Set(['.ts', '.tsx', '.mts', '.cts'])

// Conservative floors: they only fail when a scan root goes missing or stops
// matching any source file (e.g. a directory rename silently turning the guard
// into a no-op), not on ordinary repository growth. Actual counts when this
// floor was set: packages 729 files, apps/electron/src 106 files.
const minFilesPerRoot: Array<[string, number]> = [
  [scanRoots[0], 300],
  [scanRoots[1], 50],
]

// POO-280: a static sharp import hoists native-addon loading to app startup,
// which crashes the Windows build when the addon payload is unavailable. sharp
// must only ever be loaded lazily (`await import('sharp')`).

// From-clause import: the tempered middle cannot run past an earlier
// `from '…'` or a `;`, so a sharp mention inside a later comment, string, or
// different statement no longer produces a false hit.
const importFromPattern = /^[ \t]*import\b(?:(?!\bfrom\s+['"]|;)[\s\S])*?\bfrom\s+['"]sharp['"]/gm
// Re-export: the middle may only contain clause-shaped characters, so
// `export * from 'sharp'` / `export { x } from 'sharp'` hit while arbitrary
// `export const …` lines never reach across.
const reExportPattern = /^[ \t]*export\b[\w\s*,{}]*?\bfrom\s+['"]sharp['"]/gm
// Bare side-effect import: `import 'sharp'`.
const sideEffectPattern = /^[ \t]*import\s+['"]sharp['"]/mg
// CommonJS require.
const requirePattern = /\brequire\(\s*['"]sharp['"]\s*\)/g

const staticSharpPatterns: Array<{ pattern: RegExp, typeOnlyCheck: boolean }> = [
  { pattern: importFromPattern, typeOnlyCheck: true },
  { pattern: reExportPattern, typeOnlyCheck: true },
  { pattern: sideEffectPattern, typeOnlyCheck: false },
  { pattern: requirePattern, typeOnlyCheck: false },
]

// True when the matched clause can never load the addon at runtime: a
// compile-time-only clause (`import type { X } from 'sharp'`,
// `export type { X } from 'sharp'`) or a brace group whose specifiers are all
// `type `-prefixed with no default binding (`import { type X } from 'sharp'`).
function isTypeOnlySharpClause(clause: string): boolean {
  const body = clause.replace(/\bfrom\s+['"][^'"]*['"]\s*/g, '')
  const clauseLevelType = /\b(?:import|export)\s+type\b/.test(body)
  const withoutKeywords = body.replace(/^\s*(?:import|export)\b\s*(?:type\b)?/, '')
  const braceGroup = withoutKeywords.match(/\{[^}]*\}/)?.[0]
  if (braceGroup === undefined) return clauseLevelType
  const outsideBraces = withoutKeywords.replace(braceGroup, '')
  if (clauseLevelType) {
    // Every specifier is type-only by construction; a default binding outside
    // the braces is still a value import.
    return !/[\w$*]/.test(outsideBraces)
  }
  const strippedGroup = braceGroup.replace(/\btype\s+[\w$]+/g, '')
  return !/[\w$*]/.test(outsideBraces + strippedGroup)
}

// Returns the 1-based line numbers of every static sharp import/re-export in
// `source`, sorted ascending.
export function findStaticSharpImports(source: string): number[] {
  const lines: number[] = []
  for (const { pattern, typeOnlyCheck } of staticSharpPatterns) {
    pattern.lastIndex = 0
    for (const match of source.matchAll(pattern)) {
      if (typeOnlyCheck && isTypeOnlySharpClause(match[0])) continue
      const line = source.slice(0, match.index ?? 0).split(/\r?\n/).length
      if (!lines.includes(line)) lines.push(line)
    }
  }
  return lines.sort((a, b) => a - b)
}

function isSkippedFile(relativePath: string, name: string): boolean {
  if (relativePath.includes('__tests__')) return true
  if (name.endsWith('.test.ts') || name.endsWith('.isolated.ts') || name.endsWith('.d.ts')) return true
  return false
}

function isSkippedDirectory(name: string): boolean {
  return name === 'node_modules' || name === 'dist' || name === '__tests__' || name === 'renderer'
}

function listSourceFiles(dir: string, out: string[] = []): string[] {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (isSkippedDirectory(entry.name)) continue
      listSourceFiles(fullPath, out)
    } else if (entry.isFile() && extensions.has(extname(entry.name))) {
      const relativePath = relative(root, fullPath)
      if (!isSkippedFile(relativePath, entry.name)) out.push(fullPath)
    }
  }
  return out
}

function packageSources(): string[] {
  const targets: string[] = []
  // packages/*/src/**/*.{ts,tsx,mts,cts}
  for (const entry of readdirSync(scanRoots[0], { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const srcDir = join(scanRoots[0], entry.name, 'src')
    try {
      readdirSync(srcDir)
      listSourceFiles(srcDir, targets)
    } catch {
      // Packages without a src/ directory contribute no sources.
    }
  }
  return targets
}

function scanTargets(): string[] {
  // apps/electron/src/**/*.ts (renderer and tests excluded via skips)
  return [...packageSources(), ...listSourceFiles(scanRoots[1])]
}

// Self-check of the guard itself: each form must be classified exactly as
// listed, so the patterns cannot silently rot (an over-greedy middle, a lost
// type-only allowance, or a dropped hit form all fail this table).
const guardSamples: Array<{ source: string, expectHit: boolean, why: string }> = [
  { source: "import sharp from 'sharp'", expectHit: true, why: 'default import' },
  { source: "import {\n  a,\n  b\n} from 'sharp'", expectHit: true, why: 'multiline named import' },
  { source: "import 'sharp'", expectHit: true, why: 'side-effect import' },
  { source: "export * from 'sharp'", expectHit: true, why: 'star re-export' },
  { source: "export { x } from 'sharp'", expectHit: true, why: 'named re-export' },
  { source: "require('sharp')", expectHit: true, why: 'CommonJS require' },
  { source: "import type { X } from 'sharp'", expectHit: false, why: 'clause-level type import' },
  { source: "export type { X } from 'sharp'", expectHit: false, why: 'clause-level type re-export' },
  { source: "import { type X } from 'sharp'", expectHit: false, why: 'type-prefixed specifier only' },
  { source: "const sharp = (await import('sharp')).default", expectHit: false, why: 'allowed lazy dynamic import' },
  { source: "import x from 'foo'\n// note: from 'sharp'", expectHit: false, why: 'comment after another module import' },
]

describe('sharp lazy-import guard', () => {
  it('scans real repository trees and never silently no-ops', () => {
    let total = 0
    for (const [scanRoot, minFiles] of minFilesPerRoot) {
      expect(existsSync(scanRoot), `scan root missing: ${scanRoot}`).toBe(true)
      const scanned = scanRoot === scanRoots[0] ? packageSources() : listSourceFiles(scanRoot)
      expect(scanned.length, `scanned files under ${relative(root, scanRoot)}`).toBeGreaterThan(minFiles)
      total += scanned.length
    }
    expect(total).toBeGreaterThan(200)
  })

  it('classifies the guard sample table exactly', () => {
    for (const sample of guardSamples) {
      const hits = findStaticSharpImports(sample.source)
      if (sample.expectHit) {
        expect(hits.length > 0, `${sample.why} should hit: ${JSON.stringify(sample.source)}`).toBe(true)
      } else {
        expect(hits, `${sample.why} should not hit: ${JSON.stringify(sample.source)}`).toEqual([])
      }
    }
  })

  it('reports the line number of each offender', () => {
    const source = "import a from 'other'\nconst b = 1\nimport sharp from 'sharp'"
    expect(findStaticSharpImports(source)).toEqual([3])
  })

  it('never statically imports sharp outside test code', () => {
    const offenders: string[] = []
    for (const file of scanTargets()) {
      const content = readFileSync(file, 'utf8')
      const relativePath = relative(root, file)
      for (const line of findStaticSharpImports(content)) {
        offenders.push(`${relativePath}:${line}`)
      }
    }
    expect(offenders).toEqual([])
  })
})
