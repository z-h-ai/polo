/**
 * Resolve `@polo-ai/<workspace package>` imports to the sources of a given
 * repository root, honoring each package's own exports map.
 *
 * node_modules may be a symlink to another worktree (the polo worktree
 * convention for sharing installed dependencies), in which case its
 * `@polo-ai/*` links point at THAT worktree's packages and a build would
 * silently mix two commits. Regular installs resolve to the same files, so
 * using this resolver changes nothing there.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const WORKSPACE_PACKAGE_PATTERN = /^@polo-ai\/([^/]+)(?:\/(.*))?$/

function pickExportCondition(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const conditions = value as Record<string, unknown>
    // The `bun` condition is the only one that points at src/ for the
    // packages that also ship a dist/ build.
    return pickExportCondition(conditions.bun)
      ?? pickExportCondition(conditions.import)
      ?? pickExportCondition(conditions.default)
      ?? pickExportCondition(conditions.node)
  }
  return undefined
}

function directoryIndex(directory: string): string | undefined {
  return ['index.ts', 'index.tsx'].map(name => join(directory, name)).find(existsSync)
}

/**
 * Absolute file path for a workspace package import, or undefined when the
 * import is not a workspace package of this tree (or cannot be mapped to a
 * source file), in which case the caller falls back to default resolution.
 */
export function resolveWorkspacePackage(rootDirectory: string, source: string): string | undefined {
  const match = WORKSPACE_PACKAGE_PATTERN.exec(source)
  if (!match) return undefined
  const [, name, subpath] = match
  const packageDirectory = ['packages', 'apps']
    .map(base => join(rootDirectory, base, name))
    .find(directory => existsSync(join(directory, 'package.json')))
  if (!packageDirectory) return undefined

  const exports: Record<string, unknown> = JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8')).exports ?? {}
  const key = subpath === undefined ? '.' : `./${subpath}`
  let target = pickExportCondition(exports[key])
  if (target?.startsWith('./dist/')) {
    // Source equivalent of a dist-only entry; the tree may have no dist.
    const withoutExtension = target.replace(/^\.\/dist\//, './src/').replace(/\.(c|m)?js$/, '')
    target = [`${withoutExtension}.ts`, `${withoutExtension}.tsx`, `${withoutExtension}/index.ts`].find(existsSync) ?? target
  }
  if (!target && subpath !== undefined) {
    // Not an exported subpath: fall back to the source tree layout.
    const candidate = join(packageDirectory, 'src', subpath)
    target = [candidate, `${candidate}.ts`, `${candidate}.tsx`, join(candidate, 'index.ts')].find(existsSync)
  }
  if (!target) return undefined

  const resolved = isAbsolute(target) ? target : join(packageDirectory, target)
  if (existsSync(resolved) && statSync(resolved).isDirectory()) return directoryIndex(resolved)
  return resolved
}
