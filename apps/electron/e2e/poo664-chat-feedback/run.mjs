/**
 * Entry point: stages the isolated config dir + the fake lark-cli, then
 * spawns bun running main.ts (the REAL gateway + orchestrator + reactions
 * chain composed in-process — see main.ts' header for the recorded deviation
 * from the poo578 Electron recipe). One phase; exit 0 = every check passed.
 *
 * Evidence: $POO664_EVIDENCE_DIR (default /tmp/poo664-chat-feedback/evidence).
 */
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { join, dirname } from 'node:path'
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO664_BUILD_DIR || '/tmp/poo664-chat-feedback/build'
const evidence = process.env.POO664_EVIDENCE_DIR || '/tmp/poo664-chat-feedback/evidence'
mkdirSync(evidence, { recursive: true })
mkdirSync(build, { recursive: true })
mkdirSync(join(build, 'config'), { recursive: true })

// Clean slate every run (fake-CLI verdict + call log + inbound spool +
// consume-mode + connector store + messaging dir).
rmSync(join(build, 'config', 'connectors'), { recursive: true, force: true })
rmSync(join(build, 'config', 'workspaces'), { recursive: true, force: true })
rmSync(join(build, 'resources-base'), { recursive: true, force: true })
rmSync(join(build, 'messaging'), { recursive: true, force: true })
rmSync(join(build, 'cli-calls.log'), { force: true })
rmSync(join(build, 'lark-spool.ndjson'), { force: true })
rmSync(join(build, 'lark-consume-mode'), { force: true })
rmSync(join(build, 'lark-auth-state'), { force: true })

let sourceRef = process.env.POO664_SOURCE_REF || 'unknown'
try {
  if (!process.env.POO664_SOURCE_REF) sourceRef = require('node:child_process').execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
} catch {}

const result = await new Promise((resolve) => {
  const child = spawn(process.execPath, [join(here, 'main.ts')], {
    cwd: build,
    stdio: 'inherit',
    env: {
      ...process.env,
      POO664_BUILD_DIR: build,
      POO664_EVIDENCE_DIR: evidence,
      POO664_REPO_ROOT: repo,
      POO664_SOURCE_REF: sourceRef,
      POLO_AI_SHARED_CREDENTIALS_DIR: join(build, 'credentials'),
    },
  })
  child.on('exit', (code, signal) => {
    console.log(`[poo664-chat-feedback] journey exit code=${code} signal=${signal}`)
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
const resultsMissing = !mainResults || mainChecks.length < 6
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
console.log(`[poo664-chat-feedback] total: ${checks.length - failed.length} passed, ${failed.length} failed (main=${result.code}) → ${join(evidence, 'results.json')}`)
process.exit(failed.length === 0 && result.code === 0 ? 0 : 1)
