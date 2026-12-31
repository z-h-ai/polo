/**
 * Entry point: stages the isolated config dir + the fake lark-cli, then
 * spawns bun running main.ts (the REAL gateway + orchestrator + media port +
 * front desk chain composed in-process — the poo664 recorded deviation from
 * the poo578 Electron recipe). One phase; exit 0 = every check passed.
 *
 * Evidence: $POO665_EVIDENCE_DIR (default /tmp/poo665-chat-smooth/evidence).
 */
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { join, dirname } from 'node:path'
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO665_BUILD_DIR || '/tmp/poo665-chat-smooth/build'
const evidence = process.env.POO665_EVIDENCE_DIR || '/tmp/poo665-chat-smooth/evidence'
mkdirSync(evidence, { recursive: true })
mkdirSync(build, { recursive: true })
mkdirSync(join(build, 'config'), { recursive: true })

// Clean slate every run (fake-CLI verdict + call log + inbound spool +
// consume-mode + connector store + messaging dir + fixture/mget state).
rmSync(join(build, 'config', 'connectors'), { recursive: true, force: true })
rmSync(join(build, 'config', 'workspaces'), { recursive: true, force: true })
rmSync(join(build, 'resources-base'), { recursive: true, force: true })
rmSync(join(build, 'messaging'), { recursive: true, force: true })
rmSync(join(build, 'fixtures'), { recursive: true, force: true })
rmSync(join(build, 'cli-calls.log'), { force: true })
rmSync(join(build, 'lark-spool.ndjson'), { force: true })
rmSync(join(build, 'lark-consume-mode'), { force: true })
rmSync(join(build, 'lark-auth-state'), { force: true })
rmSync(join(build, 'mget.json'), { force: true })
rmSync(join(build, 'download-mode'), { force: true })

let sourceRef = process.env.POO665_SOURCE_REF || 'unknown'
try {
  if (!process.env.POO665_SOURCE_REF) sourceRef = require('node:child_process').execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
} catch {}

const result = await new Promise((resolve) => {
  const child = spawn(process.execPath, [join(here, 'main.ts')], {
    cwd: build,
    stdio: 'inherit',
    env: {
      ...process.env,
      POO665_BUILD_DIR: build,
      POO665_EVIDENCE_DIR: evidence,
      POO665_REPO_ROOT: repo,
      POO665_SOURCE_REF: sourceRef,
      POLO_AI_SHARED_CREDENTIALS_DIR: join(build, 'credentials'),
    },
  })
  child.on('exit', (code, signal) => {
    console.log(`[poo665-chat-smooth] journey exit code=${code} signal=${signal}`)
    resolve({ code: code ?? 1, signal })
  })
})

// No results file (phase crash) is a FAILED run — never a green exit over
// zero checks (the false-✅ hole).
const resultsFile = join(evidence, 'results-main.json')
let mainResults = null
if (existsSync(resultsFile)) {
  try { mainResults = JSON.parse(readFileSync(resultsFile, 'utf-8')) } catch { mainResults = null }
}
const mainChecks = mainResults?.checks ?? []
const resultsMissing = !mainResults || mainChecks.length < 10
const checks = resultsMissing
  ? [...mainChecks, { name: 'main_results_missing_or_truncated', ok: false }]
  : mainChecks

const results = {
  sourceRef,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  exitCode: result.code,
  ...(mainResults ?? {}),
  checks,
}
writeFileSync(join(evidence, 'results.json'), JSON.stringify(results, null, 2))

const failed = checks.filter(c => !c.ok)
console.log(`[poo665-chat-smooth] total: ${checks.length - failed.length} passed, ${failed.length} failed (main=${result.code}) → ${join(evidence, 'results.json')}`)
process.exit(failed.length === 0 && result.code === 0 ? 0 : 1)
