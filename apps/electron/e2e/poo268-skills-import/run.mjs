/**
 * Entry point: builds the harness (build.mjs) then spawns Electron against
 * the compiled main.cjs with an isolated profile/evidence dirs. Exit code 0 =
 * every capture ok (and, in PHASE=after, every acceptance assertion passed).
 * Evidence: $POO268_EVIDENCE_DIR (default /tmp/poo268-skills-import/evidence).
 */
import { createRequire } from 'node:module'
import { spawn, execSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO268_BUILD_DIR || '/tmp/poo268-skills-import/build'
const evidence = process.env.POO268_EVIDENCE_DIR || '/tmp/poo268-skills-import/evidence'
mkdirSync(evidence, { recursive: true })

await import('./build.mjs')

// An explicit POO268_SOURCE_REF (e.g. a working-tree snapshot hash for the
// "after" side) wins; otherwise the commit under the harness's worktree.
let sourceRef = process.env.POO268_SOURCE_REF || 'unknown'
if (sourceRef === 'unknown') {
  try {
    sourceRef = execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
  } catch {}
}

const exe = require('electron')
const child = spawn(exe, [join(build, 'main.cjs')], {
  cwd: build,
  stdio: 'inherit',
  env: {
    ...process.env,
    POO268_BUILD_DIR: build,
    POO268_EVIDENCE_DIR: evidence,
    POO268_SOURCE_REF: sourceRef,
    POO268_PHASE: process.env.POO268_PHASE || 'before',
    ELECTRON_ENABLE_LOGGING: '1',
  },
})
child.on('exit', (code, signal) => {
  console.log(`[poo268-skills-import] electron exit code=${code} signal=${signal}`)
  process.exit(code ?? 1)
})
