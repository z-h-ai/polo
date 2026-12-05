/**
 * Entry point: builds the harness (build.mjs) then spawns Electron against
 * the compiled main.cjs with an isolated profile/evidence dirs. Exit code 0 =
 * every capture ok (and, in PHASE=after, every acceptance assertion passed).
 * Evidence: $POO221_EVIDENCE_DIR (default /tmp/poo221-chat-layout/evidence).
 *
 * POO-240 U5 restart flow: POO221_RESTART=1 runs the 首进 → 退出 → 再进 pair
 * as TWO consecutive Electron spawns over ONE shared profile dir — leg
 * "first" captures the first-entry landing and persists the fixture marker
 * into the profile, leg "reentry" reloads from the SAME profile (the TabShell
 * tab snapshot restores from localStorage, the fixture marker answers
 * none/marked) and deletes the profile afterwards. Without POO221_RESTART the
 * single spawn's per-run profile is deleted by main.ts at exit (D11).
 */
import { createRequire } from 'node:module'
import { spawn, execSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { mkdirSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO221_BUILD_DIR || '/tmp/poo221-chat-layout/build'
const evidence = process.env.POO221_EVIDENCE_DIR || '/tmp/poo221-chat-layout/evidence'
mkdirSync(evidence, { recursive: true })

await import('./build.mjs')

let sourceRef = 'unknown'
try {
  sourceRef = execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
} catch {}

const exe = require('electron')
const restart = process.env.POO221_RESTART === '1'
const restartProfileDir = join(build, 'profiles', `restart-${process.env.POO221_PHASE || 'before'}`)

/** Spawns Electron once. `step` is '' for plain runs, 'first'/'reentry' for
 * the restart legs. Resolves with the electron exit code. */
function spawnElectron(step) {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      POO221_BUILD_DIR: build,
      POO221_EVIDENCE_DIR: evidence,
      POO221_SOURCE_REF: sourceRef,
      POO221_PHASE: process.env.POO221_PHASE || 'before',
      POO221_RESTART_STEP: step,
      ELECTRON_ENABLE_LOGGING: '1',
    }
    if (restart) {
      // The restart legs share one profile and keep it alive between the two
      // spawns (the profile IS the restart premise; deleted after leg two).
      env.POO221_PROFILE_DIR = restartProfileDir
      env.POO221_KEEP_PROFILE = '1'
    }
    const child = spawn(exe, [join(build, 'main.cjs')], { cwd: build, stdio: 'inherit', env })
    child.on('exit', (code, signal) => resolve({ code: code ?? 1, signal }))
  })
}

if (restart) {
  // POO-240 U5 review (item 7.1): the restart profile is REUSED across runs
  // and only cleaned after leg two — a previous run killed by a timeout
  // leaves stale fixture markers and localStorage tab snapshots behind, and
  // leg "reentry" would then restore a strip / answer none/marked WITHOUT
  // leg "first" having run in this invocation (fake green). Wipe the profile
  // BEFORE the first spawn so both legs start from a clean premise.
  // Review-2 follow-up (item 6): a FAILED pre-clean aborts the whole run —
  // spawning legs over an uncontrolled stale profile is exactly the fake
  // green this wipe exists to prevent, so no leg is started (exit 1).
  try {
    rmSync(restartProfileDir, { recursive: true, force: true })
  } catch (error) {
    console.error(`[poo221-chat-layout] restart profile pre-clean failed (${restartProfileDir}): ${String(error)} — aborting before any leg spawns`)
    process.exit(1)
  }
}

let first = await spawnElectron(restart ? 'first' : '')
let second = { code: 0, signal: null }
if (restart) {
  console.log(`[poo221-chat-layout] restart leg 'first' exit=${first.code}; spawning reentry leg on the same profile`)
  second = await spawnElectron('reentry')
  try {
    rmSync(restartProfileDir, { recursive: true, force: true })
  } catch (error) {
    console.warn(`[poo221-chat-layout] restart profile cleanup failed: ${String(error)}`)
  }
}
const code = first.code !== 0 ? first.code : second.code
console.log(`[poo221-chat-layout] electron exit code=${code}${first.signal ? ` firstSignal=${first.signal}` : ''}${second.signal ? ` secondSignal=${second.signal}` : ''}`)
process.exit(code)
