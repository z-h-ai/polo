/**
 * POO-450 universal-editor E2E harness entry (from the repository root):
 *
 *   bun apps/electron/e2e/poo450-universal-editor/run.mjs
 *
 * Builds the harness (build.mjs — rebuilds the host page and production
 * renderer pages on every run) then spawns Electron against the compiled
 * main.cjs with isolated profile/evidence dirs. Exit code 0 = every
 * status:'implemented' scenario passed.
 *
 * Env (POO450_ prefix, poo449 discipline):
 *   POO450_BUILD_DIR     build + run artifacts (default
 *                        /tmp/poo450-universal-editor-<repo hash>, so parallel
 *                        worktrees cannot delete each other's builds).
 *                        Resolved to an absolute path; a dir inside the repo
 *                        worktree is refused before anything is written.
 *   POO450_EVIDENCE_DIR  evidence ROOT dir (relative paths are resolved to
 *                        absolute first). Default <build>/evidence. NOTHING
 *                        is ever deleted from a user-specified root: each run
 *                        writes into a fresh `run-<YYYYMMDD-HHmmss>-<pid>/`
 *                        subdirectory (printed at the end of the run). Only
 *                        the DEFAULT root gets a retention pass, and only for
 *                        subdirs strictly matching `run-<timestamp>-<pid>`
 *                        (newest 20 kept). A `.poo304-evidence-root` marker
 *                        file is written into the root (the retention contract
 *                        poo304 introduced and poo368/poo449 kept).
 *   POO450_SOURCE_REF    recorded source reference (default `git rev-parse HEAD`)
 *   POO450_SCENARIOS     comma-separated scenario ids to run (default: all
 *                        registered scenarios with status 'implemented')
 *
 * Electron real runs are the ACCEPTANCE lane (POO-450 U14 dispatch): this
 * machine only verifies `tsc -p tsconfig.harness.json --noEmit` and a full
 * `node --check` of the built bundles. The harness itself is built to run.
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
// The default build dir is unique per worktree — a fixed /tmp path made
// parallel worktrees wipe each other's build (poo449 m6).
const build = resolve(process.env.POO450_BUILD_DIR || `/tmp/poo450-universal-editor-${createHash('sha256').update(repo).digest('hex').slice(0, 8)}`)
const repoRealPath = (() => { try { return realpathSync(repo) } catch { return repo } })()
const buildRealPath = (() => {
  const parts = build.split(sep)
  for (let i = parts.length; i >= 1; i--) {
    const head = parts.slice(0, i).join(sep) || sep
    try { return join(realpathSync(head), ...parts.slice(i)) } catch { /* keep walking up */ }
  }
  return build
})()
const insideWorktree = (p) => [repo, repoRealPath].some(root => p === root || p.startsWith(root + sep))
if (insideWorktree(build) || insideWorktree(buildRealPath)) {
  console.error(`[poo450-universal-editor] refusing POO450_BUILD_DIR inside the repo worktree: ${build} (resolves to ${buildRealPath}). Build artifacts must stay out of the worktree — set POO450_BUILD_DIR to a path outside it.`)
  process.exit(1)
}
// The evidence root gets the same guard as the build dir (poo449 H0 r4 N2).
const evidenceRootArg = process.env.POO450_EVIDENCE_DIR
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
  console.error(`[poo450-universal-editor] refusing POO450_EVIDENCE_DIR inside the repo worktree: ${evidenceRoot} (resolves to ${evidenceRealPath}). Evidence must stay out of the worktree — set POO450_EVIDENCE_DIR to a path outside it.`)
  process.exit(1)
}
mkdirSync(evidenceRoot, { recursive: true })
writeFileSync(join(evidenceRoot, '.poo304-evidence-root'), `poo450 universal-editor evidence root\ncreated ${new Date().toISOString()}\n`)

// The global timeout is computed in main.cjs from the ACTUAL selected scenario
// count (180s × scenarios + 120s) — poo449 N3 discipline.
await import('./build.mjs')

// Create this run's evidence subdirectory only AFTER the build succeeded —
// a failed build leaves no misleading empty run dir behind (poo449 N1).
const pad = (n) => String(n).padStart(2, '0')
const now = new Date()
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
const runDir = join(evidenceRoot, `run-${stamp}-${process.pid}`)
mkdirSync(runDir, { recursive: true })

// Retention pass (poo449 N1+R7): AFTER the new run dir exists, ONLY the
// default root, ONLY strictly named run-* dirs, symlinks skipped.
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

let sourceRef = process.env.POO450_SOURCE_REF || 'unknown'
try {
  if (!process.env.POO450_SOURCE_REF) sourceRef = execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
} catch {}

const exe = require('electron')
// Never leak harness-host env into the Electron child (poo449 m5):
// ELECTRON_RUN_AS_NODE would start Electron as plain node;
// VITE_DEV_SERVER_URL would point production renderer code at some other
// harness's dev server.
const { ELECTRON_RUN_AS_NODE: _runAsNode, VITE_DEV_SERVER_URL: _viteDevServerUrl, ...passthroughEnv } = process.env
const child = spawn(exe, [join(build, 'main.cjs')], {
  cwd: build,
  stdio: 'inherit',
  env: {
    ...passthroughEnv,
    POO450_BUILD_DIR: build,
    POO450_EVIDENCE_DIR: runDir,
    POO450_SOURCE_REF: sourceRef,
    ELECTRON_ENABLE_LOGGING: '1',
  },
})
console.log(`[poo450-universal-editor] evidence dir for this run: ${runDir}`)

// Forward outer kill signals to the child (poo449 m5) — otherwise Electron
// is orphaned.
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGALRM']) {
  process.on(signal, () => {
    if (child.pid && !child.killed) child.kill(signal)
  })
}

let exiting = false
child.on('error', (error) => {
  if (exiting) return
  exiting = true
  console.error(`[poo450-universal-editor] failed to spawn electron: ${error}`)
  process.exit(1)
})
child.on('exit', (code, signal) => {
  if (exiting) return
  exiting = true
  console.log(`[poo450-universal-editor] electron exit code=${code} signal=${signal}`)
  console.log(`[poo450-universal-editor] evidence: ${runDir}`)
  let exitCode = code ?? 1
  if (exitCode === 0) {
    // Electron 39 quits with exit code 0 when its last window closes; a host
    // window killed mid-run must not report "pass" (poo449 N5).
    if (!existsSync(join(runDir, 'runtime.json'))) {
      console.error(`[poo450-universal-editor] exit code 0 but ${join(runDir, 'runtime.json')} is missing — treating the run as failed`)
      exitCode = 1
    }
  }
  process.exit(exitCode)
})
