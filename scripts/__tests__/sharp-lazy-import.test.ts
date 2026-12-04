import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { extname, join, relative } from 'node:path'

const root = join(import.meta.dir, '..', '..')
const scanRoots = [join(root, 'packages'), join(root, 'apps', 'electron', 'src', 'main')]
const extensions = new Set(['.ts', '.tsx', '.mts', '.cts'])

// POO-280: a static sharp import hoists native-addon loading to app startup,
// which crashes the Windows build when the addon payload is unavailable. sharp
// must only ever be loaded lazily (`await import('sharp')`).
const staticImportPatterns = [
  /^\s*import\s+(?!type\b)[^;]*?\bfrom\s+['"]sharp['"]/m,
  /\brequire\(\s*['"]sharp['"]\s*\)/,
]

function isSkippedFile(relativePath: string, name: string): boolean {
  if (relativePath.includes('__tests__')) return true
  if (name.endsWith('.test.ts') || name.endsWith('.isolated.ts') || name.endsWith('.d.ts')) return true
  return false
}

function isSkippedDirectory(name: string): boolean {
  return name === 'node_modules' || name === 'dist' || name === '__tests__'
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

function scanTargets(): string[] {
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
  // apps/electron/src/main/**/*.ts
  listSourceFiles(scanRoots[1], targets)
  return targets
}

describe('sharp lazy-import guard', () => {
  it('never statically imports sharp outside test code', () => {
    const offenders: string[] = []
    for (const file of scanTargets()) {
      const content = readFileSync(file, 'utf8')
      const relativePath = relative(root, file)
      for (const pattern of staticImportPatterns) {
        const match = content.match(pattern)
        if (!match) continue
        const lineNumber = content.slice(0, match.index ?? 0).split(/\r?\n/).length
        const label = `${relativePath}:${lineNumber}`
        if (!offenders.includes(label)) offenders.push(label)
      }
    }
    expect(offenders).toEqual([])
  })
})
