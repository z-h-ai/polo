/**
 * POO-265 unified-browser E2E harness entry (from the repository root):
 *
 *   bun apps/electron/e2e/poo265-browser-unify/run.mjs
 *
 * Builds the harness (build.mjs — rebuilds the host page and production
 * renderer pages on every run) then spawns Electron against the compiled
 * main.cjs with isolated profile/evidence dirs. Exit code 0 = every
 * status:'implemented' scenario passed.
 *
 * Env:
 *   POO265_BUILD_DIR     build + run artifacts (default
 *                        /tmp/poo265-browser-unify-<repo hash>, so parallel
 *                        worktrees cannot delete each other's builds)
 *   POO265_EVIDENCE_DIR  evidence output   (default <build>/evidence; CLEARED
 *                        at the start of every run — never mix old evidence)
 *   POO265_SOURCE_REF    recorded source reference (default `git rev-parse HEAD`)
 *   POO265_SCENARIOS     comma-separated scenario ids to run (default: all
 *                        registered scenarios with status 'implemented')
 *
 * Build/profile/evidence paths are task-owned: keep them out of the worktree.
 * The caller archives evidence and removes reproducible builds afterwards.
 */
import { createRequire } from 'node:module'
import { spawn, execSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { mkdirSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
// m6: the default build dir is unique per worktree — a fixed /tmp path made
// parallel worktrees wipe each other's build.
const build = process.env.POO265_BUILD_DIR || `/tmp/poo265-browser-unify-${createHash('sha256').update(repo).digest('hex').slice(0, 8)}`
const evidence = process.env.POO265_EVIDENCE_DIR || join(build, 'evidence')
// m6: the evidence dir belongs to exactly one run — clear it before spawning.
rmSync(evidence, { recursive: true, force: true })
mkdirSync(evidence, { recursive: true })

await import('./build.mjs')

let sourceRef = process.env.POO265_SOURCE_REF || 'unknown'
try {
  if (!process.env.POO265_SOURCE_REF) sourceRef = execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
} catch {}

const exe = require('electron')
// m5: never leak harness-host env into the Electron child.
// ELECTRON_RUN_AS_NODE would make the Electron binary start as plain node
// (no app, immediate silent wrong behavior); VITE_DEV_SERVER_URL would point
// production renderer code at some other harness's dev server.
const { ELECTRON_RUN_AS_NODE: _runAsNode, VITE_DEV_SERVER_URL: _viteDevServerUrl, ...passthroughEnv } = process.env
const child = spawn(exe, [join(build, 'main.cjs')], {
  cwd: build,
  stdio: 'inherit',
  env: {
    ...passthroughEnv,
    POO265_BUILD_DIR: build,
    POO265_EVIDENCE_DIR: evidence,
    POO265_SOURCE_REF: sourceRef,
    ELECTRON_ENABLE_LOGGING: '1',
  },
})

// m5: if the outer caller kills run.mjs (perl alarm → SIGALRM, CI → SIGTERM,
// Ctrl-C → SIGINT), forward to the child — otherwise Electron is orphaned.
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGALRM']) {
  process.on(signal, () => {
    if (child.pid && !child.killed) child.kill(signal)
  })
}

let exiting = false
child.on('error', (error) => {
  if (exiting) return
  exiting = true
  console.error(`[poo265-browser-unify] failed to spawn electron: ${error}`)
  process.exit(1)
})
child.on('exit', (code, signal) => {
  if (exiting) return
  exiting = true
  console.log(`[poo265-browser-unify] electron exit code=${code} signal=${signal}`)
  process.exit(code ?? 1)
})
