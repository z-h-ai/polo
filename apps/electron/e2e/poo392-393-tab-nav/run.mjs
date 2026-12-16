/**
 * POO-392/393 tab-nav E2E harness entry (from the repository root):
 *
 *   bun apps/electron/e2e/poo392-393-tab-nav/run.mjs
 *
 * Builds the harness (build.mjs — rebuilds the host page every run) then
 * spawns Electron against the compiled main.cjs with isolated
 * profile/evidence dirs. Exit code 0 = every status:'implemented' scenario
 * passed.
 *
 * Structure mirrors e2e/poo368-sidebar-ux/run.mjs (same R5/N1/m5 guard
 * discipline); only the task-owned names differ.
 *
 * Env:
 *   POO392_BUILD_DIR     build + run artifacts (default
 *                        /tmp/poo392-393-tab-nav-<repo hash>, so parallel
 *                        worktrees cannot delete each other's builds).
 *                        Resolved to an absolute path; a dir inside the repo
 *                        worktree is refused before anything is written.
 *   POO392_EVIDENCE_DIR  evidence ROOT dir (relative paths are resolved to
 *                        absolute first). Default <build>/evidence. NOTHING
 *                        is ever deleted from a user-specified root: each run
 *                        writes into a fresh `run-<YYYYMMDD-HHmmss>-<pid>/`
 *                        subdirectory (printed at the end of the run). Only
 *                        the DEFAULT root gets a retention pass, and only for
 *                        subdirs strictly matching `run-<timestamp>-<pid>`
 *                        (newest 20 kept). A `.poo392-evidence-root` marker
 *                        file is written into the root.
 *   POO392_SOURCE_REF    recorded source reference (default `git rev-parse HEAD`)
 *   POO392_SCENARIOS     comma-separated scenario ids to run (default: all
 *                        registered scenarios with status 'implemented')
 *
 * Build/profile/evidence paths are task-owned: keep them out of the worktree.
 * The caller archives evidence and removes reproducible builds afterwards.
 */
import { createRequire } from 'node:module'
import { spawn, execSync } from 'node:child_process'
import { join, dirname, resolve, sep } from 'node:path'
import { mkdirSync, rmSync, writeFileSync, existsSync, readdirSync, lstatSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
// m6: the default build dir is unique per worktree — a fixed /tmp path made
// parallel worktrees wipe each other's build.
// R5: a relative POO392_BUILD_DIR used to resolve against the caller's cwd and
// write build artifacts into the worktree. Resolve first, then refuse any
// build dir inside the repo worktree — nothing is created before this guard.
const build = resolve(process.env.POO392_BUILD_DIR || `/tmp/poo392-393-tab-nav-${createHash('sha256').update(repo).digest('hex').slice(0, 8)}`)
const repoRealPath = (() => { try { return realpathSync(repo) } catch { return repo } })()
const buildRealPath = (() => {
  // The build dir itself may not exist yet (and /tmp is a symlink on macOS),
  // so realpath the closest existing ancestor and re-join the remainder.
  const parts = build.split(sep)
  for (let i = parts.length; i >= 1; i--) {
    const head = parts.slice(0, i).join(sep) || sep
    try { return join(realpathSync(head), ...parts.slice(i)) } catch { /* keep walking up */ }
  }
  return build
})()
const insideWorktree = (p) => [repo, repoRealPath].some(root => p === root || p.startsWith(root + sep))
if (insideWorktree(build) || insideWorktree(buildRealPath)) {
  console.error(`[poo392-393-tab-nav] refusing POO392_BUILD_DIR inside the repo worktree: ${build} (resolves to ${buildRealPath}). Build artifacts must stay out of the worktree — set POO392_BUILD_DIR to a path outside it.`)
  process.exit(1)
}
// N1: POO392_EVIDENCE_DIR is an evidence ROOT, never a directory that gets
// cleared. Resolve it to an absolute path before use.
const evidenceRootArg = process.env.POO392_EVIDENCE_DIR
const evidenceRoot = resolve(evidenceRootArg || join(build, 'evidence'))
const evidenceRootIsDefault = !evidenceRootArg
const evidenceRealPath = (() => {
  const parts = evidenceRoot.split(sep)
  for (let i = parts.length; i >= 1; i--) {
    const head = parts.slice(0, i).join(sep) || sep
    try { return join(realpathSync(head), ...parts.slice(i)) } catch { /* keep walking up */ }
  }
  return evidenceRoot
})()
if (insideWorktree(evidenceRoot) || insideWorktree(evidenceRealPath)) {
  console.error(`[poo392-393-tab-nav] refusing POO392_EVIDENCE_DIR inside the repo worktree: ${evidenceRoot} (resolves to ${evidenceRealPath}). Evidence must stay out of the worktree — set POO392_EVIDENCE_DIR to a path outside it.`)
  process.exit(1)
}
mkdirSync(evidenceRoot, { recursive: true })
writeFileSync(join(evidenceRoot, '.poo392-evidence-root'), `poo392-393 tab-nav evidence root\ncreated ${new Date().toISOString()}\n`)

// The global timeout is computed in main.cjs from the ACTUAL selected
// scenario count (60s × scenarios + 120s).

await import('./build.mjs')

// N1: create this run's evidence subdirectory only AFTER the build succeeded —
// a failed build leaves no misleading empty run dir behind.
const pad = (n) => String(n).padStart(2, '0')
const now = new Date()
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
const runDir = join(evidenceRoot, `run-${stamp}-${process.pid}`)
mkdirSync(runDir, { recursive: true })

// Retention pass runs AFTER the new run dir exists, so a finished run leaves
// exactly 20 run-* dirs. ONLY the default root, ONLY strictly named run-*
// dirs, and symlinks (lstat) are skipped, never followed or deleted. A
// user-specified root may hold unrelated data — it is never cleaned.
const RUN_DIR_RE = /^run-\d{8}-\d{6}-\d+$/
if (evidenceRootIsDefault) {
  const runDirs = readdirSync(evidenceRoot)
    .filter(name => RUN_DIR_RE.test(name))
    .map(name => join(evidenceRoot, name))
    .filter(p => { try { return lstatSync(p).isDirectory() } catch { return false } })
    .sort()
  for (const stale of runDirs.slice(0, Math.max(0, runDirs.length - 20))) {
    rmSync(stale, { recursive: true, force: true })
  }
}

let sourceRef = process.env.POO392_SOURCE_REF || 'unknown'
try {
  if (!process.env.POO392_SOURCE_REF) sourceRef = execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
} catch {}

const exe = require('electron')
// m5: never leak harness-host env into the Electron child.
const { ELECTRON_RUN_AS_NODE: _runAsNode, VITE_DEV_SERVER_URL: _viteDevServerUrl, ...passthroughEnv } = process.env
const child = spawn(exe, [join(build, 'main.cjs')], {
  cwd: build,
  stdio: 'inherit',
  env: {
    ...passthroughEnv,
    POO392_BUILD_DIR: build,
    POO392_EVIDENCE_DIR: runDir,
    POO392_SOURCE_REF: sourceRef,
    ELECTRON_ENABLE_LOGGING: '1',
  },
})
console.log(`[poo392-393-tab-nav] evidence dir for this run: ${runDir}`)

// m5: if the outer caller kills run.mjs, forward to the child — otherwise
// Electron is orphaned.
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGALRM']) {
  process.on(signal, () => {
    if (child.pid && !child.killed) child.kill(signal)
  })
}

let exiting = false
child.on('error', (error) => {
  if (exiting) return
  exiting = true
  console.error(`[poo392-393-tab-nav] failed to spawn electron: ${error}`)
  process.exit(1)
})
child.on('exit', (code, signal) => {
  if (exiting) return
  exiting = true
  console.log(`[poo392-393-tab-nav] electron exit code=${code} signal=${signal}`)
  console.log(`[poo392-393-tab-nav] evidence: ${runDir}`)
  let exitCode = code ?? 1
  if (exitCode === 0) {
    // A finished run always leaves runtime.json in its run dir.
    if (!existsSync(join(runDir, 'runtime.json'))) {
      console.error(`[poo392-393-tab-nav] exit code 0 but ${join(runDir, 'runtime.json')} is missing — treating the run as failed`)
      exitCode = 1
    }
  }
  process.exit(exitCode)
})
