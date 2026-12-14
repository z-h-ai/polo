/**
 * POO-359 branch session files E2E harness entry (from the repository root):
 *
 *   bun apps/electron/e2e/poo359-branch-files/run.mjs
 *
 * Builds the harness (build.mjs — rebuilds everything on every run) then
 * spawns Electron against the compiled main.cjs with isolated
 * profile/evidence/config dirs. Exit code 0 = every scenario passed (each
 * failing scenario is retried ONCE inside the same run before it is judged
 * failed — machine load is high, see the README).
 *
 * Env:
 *   POO359_BUILD_DIR     build + run artifacts (default
 *                        /tmp/poo359-e2e/build-<repo hash> — kept out of the
 *                        worktree; a dir inside the worktree is refused).
 *   POO359_EVIDENCE_DIR  evidence ROOT dir (relative paths resolved absolute
 *                        first). Default <build>/evidence. Each run writes a
 *                        fresh `run-<YYYYMMDD-HHmmss>-<pid>/` subdir; only the
 *                        DEFAULT root gets a retention pass (newest 20 kept).
 *   POO359_SCENARIOS     comma-separated scenario ids to run (default: all
 *                        registered scenarios).
 *   POO359_SOURCE_REF    recorded source reference (default `git rev-parse HEAD`)
 *
 * The child's POLO_AI_CONFIG_DIR is pointed at a HERMETIC config dir created
 * here (no llm connections, no admin URL) before main.cjs loads — the real
 * SessionManager then resolves the default anthropic provider deterministically
 * and never touches this machine's real Polo config or the network.
 */
import { createRequire } from 'node:module'
import { spawn, execSync } from 'node:child_process'
import { join, dirname, resolve, sep } from 'node:path'
import { mkdirSync, rmSync, writeFileSync, existsSync, readdirSync, lstatSync, realpathSync, copyFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = resolve(process.env.POO359_BUILD_DIR || `/tmp/poo359-e2e/build-${createHash('sha256').update(repo).digest('hex').slice(0, 8)}`)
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
  console.error(`[poo359-branch-files] refusing POO359_BUILD_DIR inside the repo worktree: ${build} (resolves to ${buildRealPath}). Build artifacts must stay out of the worktree — set POO359_BUILD_DIR to a path outside it.`)
  process.exit(1)
}
const evidenceRootArg = process.env.POO359_EVIDENCE_DIR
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
  console.error(`[poo359-branch-files] refusing POO359_EVIDENCE_DIR inside the repo worktree: ${evidenceRoot} (resolves to ${evidenceRealPath}). Evidence must stay out of the worktree — set POO359_EVIDENCE_DIR to a path outside it.`)
  process.exit(1)
}
mkdirSync(evidenceRoot, { recursive: true })
writeFileSync(join(evidenceRoot, '.poo359-evidence-root'), `poo359 branch-files evidence root\ncreated ${new Date().toISOString()}\n`)

await import('./build.mjs')

// Hermetic config dir for the child (the REAL SessionManager and its config
// readers see NO llm connections / admin URL — the backend context resolves
// deterministically and no network is touched).
const hermeticConfigDir = join(build, 'config-home')
mkdirSync(hermeticConfigDir, { recursive: true })
writeFileSync(join(hermeticConfigDir, 'config.json'), JSON.stringify({ workspaces: [], activeWorkspaceId: null, adminUrl: '' }))
copyFileSync(join(repo, 'apps/electron/resources/config-defaults.json'), join(hermeticConfigDir, 'config-defaults.json'))

const pad = (n) => String(n).padStart(2, '0')
const now = new Date()
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
const runDir = join(evidenceRoot, `run-${stamp}-${process.pid}`)
mkdirSync(runDir, { recursive: true })

// Retention: ONLY the default root, ONLY strictly named run-* dirs, newest 20
// kept; symlinks (lstat) are skipped, never followed or deleted.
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

let sourceRef = process.env.POO359_SOURCE_REF || 'unknown'
try {
  if (!process.env.POO359_SOURCE_REF) sourceRef = execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
} catch {}

const exe = require('electron')
// Never leak harness-host env into the Electron child: ELECTRON_RUN_AS_NODE
// would make the binary start as plain node; VITE_DEV_SERVER_URL would point
// production renderer code at some other harness's dev server.
const { ELECTRON_RUN_AS_NODE: _runAsNode, VITE_DEV_SERVER_URL: _viteDevServerUrl, ...passthroughEnv } = process.env
const child = spawn(exe, [join(build, 'main.cjs')], {
  cwd: build,
  stdio: 'inherit',
  env: {
    ...passthroughEnv,
    POO359_BUILD_DIR: build,
    POO359_EVIDENCE_DIR: runDir,
    POO359_SOURCE_REF: sourceRef,
    POLO_AI_CONFIG_DIR: hermeticConfigDir,
    ELECTRON_ENABLE_LOGGING: '1',
  },
})
console.log(`[poo359-branch-files] evidence dir for this run: ${runDir}`)
console.log(`[poo359-branch-files] hermetic POLO_AI_CONFIG_DIR: ${hermeticConfigDir}`)

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGALRM']) {
  process.on(signal, () => {
    if (child.pid && !child.killed) child.kill(signal)
  })
}

let exiting = false
child.on('error', (error) => {
  if (exiting) return
  exiting = true
  console.error(`[poo359-branch-files] failed to spawn electron: ${error}`)
  process.exit(1)
})
child.on('exit', (code, signal) => {
  if (exiting) return
  exiting = true
  console.log(`[poo359-branch-files] electron exit code=${code} signal=${signal}`)
  console.log(`[poo359-branch-files] evidence: ${runDir}`)
  let exitCode = code ?? 1
  if (exitCode === 0) {
    // A finished run always leaves runtime.json in its run dir; an exit 0
    // without it is a host window killed mid-run — never report "pass".
    if (!existsSync(join(runDir, 'runtime.json'))) {
      console.error(`[poo359-branch-files] exit code 0 but ${join(runDir, 'runtime.json')} is missing — treating the run as failed`)
      exitCode = 1
    }
  }
  process.exit(exitCode)
})
