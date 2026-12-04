/**
 * POO-265 unified-browser E2E harness entry (from the repository root):
 *
 *   bun apps/electron/e2e/poo265-browser-unify/run.mjs
 *
 * Builds the harness (build.mjs — invalidates the build dir by source
 * fingerprint) then spawns Electron against the compiled main.cjs with
 * isolated profile/evidence dirs. Exit code 0 = every registered
 * status:'implemented' scenario passed.
 *
 * Env:
 *   POO265_BUILD_DIR     build + run artifacts (default /tmp/poo265-browser-unify)
 *   POO265_EVIDENCE_DIR  evidence output   (default <build>/evidence)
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
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO265_BUILD_DIR || '/tmp/poo265-browser-unify'
const evidence = process.env.POO265_EVIDENCE_DIR || join(build, 'evidence')
mkdirSync(evidence, { recursive: true })

await import('./build.mjs')

let sourceRef = process.env.POO265_SOURCE_REF || 'unknown'
try {
  if (!process.env.POO265_SOURCE_REF) sourceRef = execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
} catch {}

const exe = require('electron')
const child = spawn(exe, [join(build, 'main.cjs')], {
  cwd: build,
  stdio: 'inherit',
  env: {
    ...process.env,
    POO265_BUILD_DIR: build,
    POO265_EVIDENCE_DIR: evidence,
    POO265_SOURCE_REF: sourceRef,
    ELECTRON_ENABLE_LOGGING: '1',
  },
})
child.on('exit', (code, signal) => {
  console.log(`[poo265-browser-unify] electron exit code=${code} signal=${signal}`)
  process.exit(code ?? 1)
})
