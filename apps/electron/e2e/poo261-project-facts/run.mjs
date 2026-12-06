/**
 * Entry point: builds the harness (build.mjs) then spawns Electron against
 * the compiled main.cjs with an isolated profile/evidence dirs. Exit code 0
 * = every check passed. Evidence: $POO261_FACTS_EVIDENCE_DIR
 * (default /tmp/poo261-facts/evidence).
 */
import { createRequire } from 'node:module'
import { spawn, execSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO261_FACTS_BUILD_DIR || '/tmp/poo261-facts/build'
const evidence = process.env.POO261_FACTS_EVIDENCE_DIR || '/tmp/poo261-facts/evidence'
mkdirSync(evidence, { recursive: true })

await import('./build.mjs')

let sourceRef = 'unknown'
try {
  sourceRef = execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
} catch {}

const exe = require('electron')
const child = spawn(exe, [join(build, 'main.cjs')], {
  cwd: build,
  stdio: 'inherit',
  env: {
    ...process.env,
    POO261_FACTS_BUILD_DIR: build,
    POO261_FACTS_EVIDENCE_DIR: evidence,
    POO261_FACTS_SOURCE_REF: sourceRef,
    ELECTRON_ENABLE_LOGGING: '1',
  },
})
child.on('exit', (code, signal) => {
  console.log(`[poo261-project-facts] electron exit code=${code} signal=${signal}`)
  process.exit(code ?? 1)
})
