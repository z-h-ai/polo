/**
 * Entry point: builds the harness (build.mjs) then spawns Electron against
 * the compiled main.cjs with an isolated profile/evidence dirs. Exit code 0 =
 * every acceptance assertion passed (evaluated entries only). Evidence:
 * $POO402_EVIDENCE_DIR (default ~/reports/2026-12-16-plus-flat-panel/e2e/).
 *
 * POO402_START_W / POO402_START_H (optional): initial content size of the
 * host window; the scenarios themselves drive setViewport per leg.
 * POO402_ONLY=FLAT-05,FLAT-13 (optional): run a subset of scenarios (the ids
 * still all appear in summary.json — skipped ones bookkeep notRun).
 */
import { createRequire } from 'node:module'
import { spawn, execSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO402_BUILD_DIR || '/tmp/poo402-flat-panels/build'
const evidence = process.env.POO402_EVIDENCE_DIR || join(homedir(), 'reports', '2026-12-16-plus-flat-panel', 'e2e')
mkdirSync(evidence, { recursive: true })

await import('./build.mjs')

let sourceRef = 'unknown'
try {
  sourceRef = execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
} catch {}

const exe = require('electron')

function spawnElectron() {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      POO402_BUILD_DIR: build,
      POO402_EVIDENCE_DIR: evidence,
      POO402_SOURCE_REF: sourceRef,
      POO402_REPO: repo,
      POO402_ONLY: process.env.POO402_ONLY ?? '',
      POO402_START_W: process.env.POO402_START_W ?? '1280',
      POO402_START_H: process.env.POO402_START_H ?? '800',
      ELECTRON_ENABLE_LOGGING: '1',
    }
    const child = spawn(exe, [join(build, 'main.cjs')], { cwd: build, stdio: 'inherit', env })
    child.on('exit', (code, signal) => resolve({ code: code ?? 1, signal }))
  })
}

const leg = await spawnElectron()
console.log(`[poo402-flat-panels] electron exit code=${leg.code}${leg.signal ? ` signal=${leg.signal}` : ''}`)
process.exit(leg.code)
