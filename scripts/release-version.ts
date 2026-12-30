import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

export const VERSION_FILES = [
  'package.json',
  'apps/electron/package.json',
  'apps/cli/package.json',
  'packages/server/package.json',
  // packages/shared exposes APP_VERSION (settings About page, User-Agent,
  // system-prompt version tag); keeping it out of this list let it drift and
  // made the About page show a different version than the app identity (POO-160).
  'packages/shared/package.json',
  // Ruling (POO-160 review): the remaining workspace packages (apps/webui,
  // apps/viewer, apps/public-api, packages/core/ui/server-core/pi-agent-server,
  // sdk, messaging-*, session-tools-core) are independently versioned and
  // intentionally NOT synced by a client release — none of them exposes a
  // version string to users today. If a new package ever starts surfacing its
  // version to users, it MUST be added to this list in the same change.
] as const

const LOCKFILE = 'bun.lock'
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

type PackageJson = {
  name?: string
  version?: unknown
  [key: string]: unknown
}

export type LockfileVersions = Partial<Record<(typeof VERSION_FILES)[number], string>>

export type VersionCommandOptions = {
  refreshLockfile?: (root: string) => void
}

function fail(message: string): never {
  throw new Error(message)
}

export function normalizeTag(input: string): { tag: string; version: string } {
  const value = input.trim()
  if (value !== input || value.length === 0) fail('Version is required')
  const version = value.startsWith('v') ? value.slice(1) : value
  if (!SEMVER.test(version)) fail(`Invalid strict SemVer: ${input}`)
  return { tag: `v${version}`, version }
}

function packagePath(root: string, relativePath: string): string {
  return join(root, relativePath)
}

function readPackage(root: string, relativePath: string): PackageJson {
  const path = packagePath(root, relativePath)
  if (!existsSync(path)) fail(`Required version file is missing: ${relativePath}`)
  let value: unknown
  try {
    value = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    fail(`Invalid JSON in ${relativePath}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${relativePath} must contain a JSON object`)
  return value as PackageJson
}

function packageVersions(root: string): Record<(typeof VERSION_FILES)[number], string> {
  return Object.fromEntries(VERSION_FILES.map((relativePath) => {
    const pkg = readPackage(root, relativePath)
    if (typeof pkg.version !== 'string' || !SEMVER.test(pkg.version)) {
      fail(`${relativePath} has an invalid strict SemVer: ${String(pkg.version)}`)
    }
    return [relativePath, pkg.version]
  })) as Record<(typeof VERSION_FILES)[number], string>
}

function lockWorkspaceBlock(lockfile: string, workspace: string): string {
  const marker = `    "${workspace}": {`
  const start = lockfile.indexOf(marker)
  if (start < 0) fail(`bun.lock is missing workspace: ${workspace}`)
  const next = lockfile.indexOf('\n    "', start + marker.length)
  return lockfile.slice(start, next < 0 ? lockfile.length : next)
}

function setLockWorkspaceVersion(lockfile: string, workspace: string, version: string): string {
  const marker = `    "${workspace}": {`
  const start = lockfile.indexOf(marker)
  if (start < 0) fail(`bun.lock is missing workspace: ${workspace}`)
  const block = lockWorkspaceBlock(lockfile, workspace)
  const match = block.match(/^\s{6}"version":\s*"([^"]+)"/m)
  if (!match || match.index === undefined) fail(`bun.lock workspace ${workspace} is missing a version`)
  const absolute = start + match.index + match[0].indexOf(match[1])
  return `${lockfile.slice(0, absolute)}${version}${lockfile.slice(absolute + match[1].length)}`
}

function synchronizeLockfileWorkspaceVersions(root: string, version: string): void {
  const path = packagePath(root, LOCKFILE)
  let lockfile = readFileSync(path, 'utf8')
  for (const relativePath of VERSION_FILES) {
    if (relativePath === 'package.json') continue
    lockfile = setLockWorkspaceVersion(lockfile, dirname(relativePath), version)
  }
  writeFileSync(path, lockfile)
}

export function readLockfileVersions(root: string): LockfileVersions {
  const path = packagePath(root, LOCKFILE)
  if (!existsSync(path)) fail('bun.lock is missing')
  const lockfile = readFileSync(path, 'utf8')
  return Object.fromEntries(VERSION_FILES.map((relativePath) => {
    // Bun does not record the root package's version in bun.lock; the
    // non-root workspace entries do carry it and are checked below.
    if (relativePath === 'package.json') return undefined
    const workspace = dirname(relativePath)
    const block = lockWorkspaceBlock(lockfile, workspace)
    const match = block.match(/^\s{6}"version":\s*"([^"]+)"/m)
    if (!match) fail(`bun.lock workspace ${workspace || '(root)'} is missing a version`)
    return [relativePath, match[1]]
  }).filter((entry): entry is [string, string] => entry !== undefined)) as LockfileVersions
}

function assertVersionsMatch(expectedTag: string, versions: Record<string, string>): void {
  const { tag, version } = normalizeTag(expectedTag)
  const entries = Object.entries(versions)
  const invalid = entries.filter(([, value]) => !SEMVER.test(value))
  if (invalid.length > 0) {
    fail(`Invalid package version(s): ${invalid.map(([path, value]) => `${path}=${value}`).join(', ')}`)
  }
  const mismatched = entries.filter(([, value]) => value !== version)
  if (mismatched.length > 0) {
    fail(`Version mismatch for ${tag}: expected ${version}; ${mismatched.map(([path, value]) => `${path}=${value}`).join(', ')}`)
  }
}

export function checkReleaseVersion(root: string, expectedTag: string): void {
  const packages = packageVersions(root)
  assertVersionsMatch(expectedTag, packages)
  const lockfile = readLockfileVersions(root)
  assertVersionsMatch(expectedTag, lockfile)
  console.log(`Release version check passed: ${normalizeTag(expectedTag).tag}`)
}

// POO-593 U2: the CLI `check` subcommand runs the pre-release content guard
// (index tree) after the version numbers match. The guard runner is injectable
// so unit tests never spawn a real subprocess; the default inherits the
// child's stdout/stderr so guard findings render above the verdict lines.
// This deliberately runs with no node_modules-existence guard of its own: the
// version dispatcher (发号器) calls this from a detached worktree that has no
// node_modules, and `bun` auto-installs the guard's named imports (js-yaml)
// in that situation — verified working, keep it that way. Auto-install leans
// on the network or the global ~/.bun/install/cache, and takes the registry's
// latest matching version (not the repo lockfile's ^4.1.1).
export type ContentGuardOutcome =
  | { ran: true; status: number }
  | { ran: false; reason: string }

export type ContentGuardSpawnResult = {
  status: number | null
  error?: Error
  signal?: string | null
}

export type ContentGuardSpawnSync = (
  file: string,
  args: readonly string[],
  options: { cwd: string; stdio: ['ignore', 'inherit', 'inherit'] },
) => ContentGuardSpawnResult

export type ContentGuardRunner = (root: string) => number | ContentGuardOutcome

export type ReleaseCheckOptions = {
  runContentGuard?: ContentGuardRunner
}

// POO-593 U2/U3 review: a spawn-level failure (missing `bun` binary, child
// killed by a signal) must not be reported as a guard finding. `error` /
// `signal` present or `status === null` mean the guard never ran to
// completion, so the outcome carries the reason instead of collapsing it into
// a fake exit code. The spawn function is injectable so tests pin the
// production call contract — notably that no `env` key is passed (the guard
// must inherit the dispatcher's exported variables).
export function defaultRunContentGuard(root: string, spawn: ContentGuardSpawnSync = spawnSync): ContentGuardOutcome {
  const result = spawn('bun', ['scripts/release-content-guard.ts', 'check'], {
    cwd: root,
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  if (result.error) return { ran: false, reason: result.error.message }
  if (result.signal) return { ran: false, reason: `signal ${result.signal}` }
  if (result.status === null) return { ran: false, reason: 'spawn status null' }
  return { ran: true, status: result.status }
}

/**
 * POO-593 U2: the CLI `check` branch = version sync first, then the release
 * content guard. Ordering is deliberate: a red version check must not run the
 * guard at all (cheap local check first). The `set` path — and therefore the
 * version dispatcher's renumbering — never runs the guard; only this check
 * branch does.
 */
export function runReleaseCheck(root: string, expectedTag: string, options: ReleaseCheckOptions = {}): void {
  checkReleaseVersion(root, expectedTag)
  const outcome = (options.runContentGuard ?? defaultRunContentGuard)(root)
  // Bare-number results come from injected runners (tests) and mean "ran".
  const guard = typeof outcome === 'number' ? { ran: true, status: outcome } : outcome
  if (!guard.ran) {
    // Spawn-level failure: there is no per-item report above, so this verdict
    // must say so instead of pointing at findings that do not exist.
    console.error(`发车前守卫未能运行（${guard.reason}）——同样按红处理`)
    throw new Error(`release content guard did not run (${guard.reason})`)
  }
  if (guard.status !== 0) {
    // The guard prints its findings itself (inherited stdio) when it gets that
    // far — but exit non-zero can also mean it crashed before reporting (e.g.
    // a failed dependency auto-install on the detached worktree), which looks
    // identical to real findings from out here. The wording must stay true in
    // both cases (POO-593 U2/U3 review).
    console.error(`发车前守卫未通过（exit ${guard.status}）；上方若无逐条报告，说明守卫自身没跑起来，同样按红处理`)
    throw new Error(`release content guard failed (exit ${guard.status})`)
  }
}

function writePackageVersion(path: string, version: string): void {
  const pkg = JSON.parse(readFileSync(path, 'utf8')) as PackageJson
  pkg.version = version
  writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`)
}

function defaultRefreshLockfile(root: string): void {
  execFileSync('bun', ['install', '--lockfile-only'], {
    cwd: root,
    stdio: 'inherit',
  })
}

function restoreFiles(backups: Map<string, string>, root: string, lockBackup: string | undefined): void {
  for (const [relativePath, backupPath] of backups) {
    copyFileSync(backupPath, packagePath(root, relativePath))
    rmSync(backupPath, { force: true })
  }
  if (lockBackup !== undefined) {
    copyFileSync(lockBackup, packagePath(root, LOCKFILE))
    rmSync(lockBackup, { force: true })
  }
}

export function setReleaseVersion(rootInput: string, expectedTag: string, options: VersionCommandOptions = {}): void {
  const root = resolve(rootInput)
  const { tag, version } = normalizeTag(expectedTag)
  const backups = new Map<string, string>()
  const tempDir = mkdtempSync(join(tmpdir(), 'polo-release-version-'))
  let lockBackup: string | undefined
  try {
    for (const relativePath of VERSION_FILES) {
      const path = packagePath(root, relativePath)
      readPackage(root, relativePath)
      const backupPath = join(tempDir, relativePath.replaceAll('/', '__'))
      copyFileSync(path, backupPath)
      backups.set(relativePath, backupPath)
    }
    const lockPath = packagePath(root, LOCKFILE)
    if (!existsSync(lockPath)) fail('bun.lock is missing')
    lockBackup = join(tempDir, 'bun.lock')
    copyFileSync(lockPath, lockBackup)

    for (const relativePath of VERSION_FILES) writePackageVersion(packagePath(root, relativePath), version)
    ;(options.refreshLockfile ?? defaultRefreshLockfile)(root)
    // Bun regenerates dependency data but may retain stale workspace metadata;
    // synchronize the workspace version records before the final check.
    synchronizeLockfileWorkspaceVersions(root, version)
    checkReleaseVersion(root, tag)
  } catch (error) {
    restoreFiles(backups, root, lockBackup)
    throw error
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
  console.log(`Release version set: ${tag}`)
}

function usage(): never {
  console.error('Usage: bun run scripts/release-version.ts <set|check> -- <vX.Y.Z>')
  process.exit(2)
}

if (import.meta.main) {
  const command = process.argv[2]
  const input = process.argv[3] === '--' ? process.argv[4] : process.argv[3]
  if ((command !== 'set' && command !== 'check') || !input) usage()
  try {
    if (command === 'set') setReleaseVersion(join(import.meta.dir, '..'), input)
    else runReleaseCheck(join(import.meta.dir, '..'), input)
  } catch (error) {
    console.error(`Release version check failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
