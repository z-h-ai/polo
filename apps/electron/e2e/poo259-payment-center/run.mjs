/**
 * Entry point: builds the harness (build.mjs), picks THREE free loopback ports
 * (stub admin + outside origin + the real WsRpcServer), writes the isolated
 * config dir with config.json { adminUrl: http://127.0.0.1:<adminPort> }, then
 * spawns Electron.
 *
 * RUN_MODE=after (default) runs TWO phases against the SAME userData/config
 * (both into the build dir):
 *   POO259_PHASE=main     S01–S05, S07–S11 (+ S12 unit-test reference)
 *   POO259_PHASE=restore  S06 restart restore + ticket-free persistence scan
 * and merges both phase results into results.json. Exit code 0 = every check
 * of every phase passed.
 *
 * RUN_MODE=before (baseline tree 949e1b473) runs ONE phase: the entry falls
 * back to the browser flow; results record openUrl(handoffUrl), no tab.
 *
 * Evidence: $POO259_EVIDENCE_DIR (default /tmp/poo259-payment-center/evidence).
 * Ports are picked fresh per run (listen(0)) so runs never clash; the build
 * dir is shared between the two phases on purpose (profile persistence IS
 * the S06 subject). Never run two instances of this harness concurrently.
 */
import { createRequire } from 'node:module'
import { spawn, execSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import net from 'node:net'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO259_BUILD_DIR || '/tmp/poo259-payment-center/build'
const evidence = process.env.POO259_EVIDENCE_DIR || '/tmp/poo259-payment-center/evidence'
const runMode = process.env.POO259_RUN_MODE || 'after'
mkdirSync(evidence, { recursive: true })

await import('./build.mjs')

/** Dynamically pick a free loopback port (never clash with other harnesses). */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

const adminPort = await freePort()
const outsidePort = await freePort()
const rpcPort = await freePort()
if (new Set([adminPort, outsidePort, rpcPort]).size !== 3) throw new Error('port collision inside harness')

// Isolated config dir read by packages/shared config/paths.ts via
// POLO_AI_CONFIG_DIR; config.adminUrl is read by getAdminUrl() (config/storage.ts).
// config-defaults.json must carry the workspaceDefaults shape loadConfigDefaults()
// normalizes (it writes permissionMode unconditionally).
const configDir = join(build, 'config')
// `workspaces` must be an array — loadStoredConfigFromDisk() refuses configs
// without it, which would silently no-op every updateStoredConfig (the
// payment partition index persist).
writeFileSync(join(configDir, 'config.json'), JSON.stringify({ adminUrl: `http://127.0.0.1:${adminPort}`, workspaces: [] }, null, 2))
writeFileSync(join(configDir, 'config-defaults.json'), JSON.stringify({
  defaults: { adminUrl: `http://127.0.0.1:${adminPort}` },
  workspaceDefaults: { permissionMode: 'ask' },
}, null, 2))

// The S06 subject is the persisted profile: start the two-phase run from a
// CLEAN slate every time (stub-state.json included).
const profileDir = join(build, 'profile')
rmSync(profileDir, { recursive: true, force: true })
rmSync(join(build, 'stub-state.json'), { force: true })

let sourceRef = process.env.POO259_SOURCE_REF || 'unknown'
try {
  if (!process.env.POO259_SOURCE_REF) sourceRef = execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
} catch {}

const exe = require('electron')

/** One Electron phase; resolves { code, signal }. Logs stream through. */
function runPhase(phase) {
  return new Promise((resolve) => {
    const child = spawn(exe, [join(build, 'main.cjs')], {
      cwd: build,
      stdio: 'inherit',
      env: {
        ...process.env,
        POO259_BUILD_DIR: build,
        POO259_EVIDENCE_DIR: evidence,
        POO259_SOURCE_REF: sourceRef,
        POO259_REPO_ROOT: repo,
        POO259_ADMIN_PORT: String(adminPort),
        POO259_OUTSIDE_PORT: String(outsidePort),
        POO259_RPC_PORT: String(rpcPort),
        POO259_RUN_MODE: runMode,
        POO259_PHASE: phase,
        POLO_AI_CONFIG_DIR: configDir,
        POLO_AI_SHARED_CREDENTIALS_DIR: join(build, 'credentials'),
        ELECTRON_ENABLE_LOGGING: '1',
      },
    })
    child.on('exit', (code, signal) => {
      console.log(`[poo259-payment-center] electron (${runMode}/${phase}) exit code=${code} signal=${signal} (admin :${adminPort}, outside :${outsidePort}, rpc :${rpcPort})`)
      resolve({ code: code ?? 1, signal })
    })
  })
}

const results = { runMode, sourceRef, startedAt: new Date().toISOString(), phases: {} }

if (runMode === 'before') {
  const { code } = await runPhase('main')
  const phaseResults = readPhaseResults('before')
  results.phases.before = { exitCode: code, checks: summarize(phaseResults) }
  results.finishedAt = new Date().toISOString()
  writeFileSync(join(evidence, 'results.json'), JSON.stringify({ ...results, ...phaseResults }, null, 2))
  console.log(`[poo259-payment-center] before-run exit=${code}`)
  process.exit(code)
}

// ── receipts mode (POO259_RECEIPTS=1): ONE phase, diff-summary capture
// receipts (<name>.png + <name>.capture.json) instead of the matrix ─────────
if (process.env.POO259_RECEIPTS === '1') {
  const { code } = await runPhase('main')
  const phaseResults = readPhaseResults('main')
  results.phases.receipts = { exitCode: code, checks: summarize(phaseResults) }
  results.finishedAt = new Date().toISOString()
  writeFileSync(join(evidence, 'results.json'), JSON.stringify({ ...results, ...(phaseResults ?? {}) }, null, 2))
  console.log(`[poo259-payment-center] receipts run exit=${code}`)
  process.exit(code)
}

// ── after: phase main → phase restore (SAME profile/config) ────────────────
const mainResult = await runPhase('main')
const mainResults = readPhaseResults('main')
results.phases.main = { exitCode: mainResult.code, checks: summarize(mainResults) }

let restoreCode = 1
let restoreResults = null
if (mainResult.code === 0) {
  const r = await runPhase('restore')
  restoreCode = r.code
  restoreResults = readPhaseResults('restore')
  results.phases.restore = { exitCode: restoreCode, checks: summarize(restoreResults) }
} else {
  results.phases.restore = { exitCode: null, skipped: 'main phase failed' }
}

results.finishedAt = new Date().toISOString()
const merged = {
  ...results,
  ...(mainResults ?? {}),
  phases: results.phases,
  checks: [...(mainResults?.checks ?? []), ...(restoreResults?.checks ?? [])],
}
writeFileSync(join(evidence, 'results.json'), JSON.stringify(merged, null, 2))

const failed = merged.checks.filter(c => !c.ok)
console.log(`[poo259-payment-center] total: ${merged.checks.length - failed.length} passed, ${failed.length} failed (main=${mainResult.code}, restore=${restoreCode}) → ${join(evidence, 'results.json')}`)
process.exit(mainResult.code === 0 && restoreCode === 0 ? 0 : 1)

function readPhaseResults(name) {
  const file = join(evidence, `results-${name}.json`)
  if (!existsSync(file)) return null
  try { return JSON.parse(readFileSync(file, 'utf-8')) } catch { return null }
}
function summarize(phaseResults) {
  if (!phaseResults) return null
  const checks = phaseResults.checks ?? []
  const failed = checks.filter(c => !c.ok)
  return { total: checks.length, passed: checks.length - failed.length, failed: failed.map(c => c.name) }
}
