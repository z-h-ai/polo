/**
 * Entry point: builds the harness (build.mjs) then spawns Electron against
 * the compiled main.cjs with an isolated profile/evidence dirs. Exit code 0 =
 * every acceptance assertion passed (evaluated entries only). Evidence:
 * $POO398_EVIDENCE_DIR (default /tmp/poo398-left-sidebar/evidence).
 *
 * POO-398 LSB-14: POO398_REDUCED_MOTION=1 runs the reduced-motion leg — the
 * main process appends Chromium's force-prefers-reduced-motion switch BEFORE
 * app ready and executes the LSB-14 scenario subset only (the evidence lands
 * in the same evidence dir, tagged reducedMotion: true).
 */
import { createRequire } from 'node:module'
import { spawn, execSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO398_BUILD_DIR || '/tmp/poo398-left-sidebar/build'
const evidence = process.env.POO398_EVIDENCE_DIR || '/tmp/poo398-left-sidebar/evidence'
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
      POO398_BUILD_DIR: build,
      POO398_EVIDENCE_DIR: evidence,
      POO398_SOURCE_REF: sourceRef,
      POO398_REPO: repo,
      POO398_REDUCED_MOTION: process.env.POO398_REDUCED_MOTION ?? '0',
      ELECTRON_ENABLE_LOGGING: '1',
    }
    const child = spawn(exe, [join(build, 'main.cjs')], { cwd: build, stdio: 'inherit', env })
    child.on('exit', (code, signal) => resolve({ code: code ?? 1, signal }))
  })
}

const leg = await spawnElectron()
console.log(`[poo398-left-sidebar] electron exit code=${leg.code}${leg.signal ? ` signal=${leg.signal}` : ''}`)
process.exit(leg.code)
