/**
 * Entry point: builds the harness (build.mjs), picks THREE free loopback
 * ports (stub admin + outside origin + the real WsRpcServer), writes the
 * isolated config dir with config.json { adminUrl: http://127.0.0.1:<port> },
 * then spawns Electron.
 *
 * POO326 runs ONE phase: every scenario drives the LIVE app (tab open /
 * renewal / creation / fallback are all reachable without a restart). The
 * restart-restore subject (AMN-18) is covered by the TabShell.admin-console
 * isolated suite; the ticket-free persistence scan runs INSIDE the main
 * phase over the profile dir. Exit code 0 = every check passed.
 *
 * Evidence: $POO326_EVIDENCE_DIR (default /tmp/poo326-account-menu/evidence).
 * Ports are picked fresh per run (listen(0)) so runs never clash. Never run
 * two instances of this harness concurrently.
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
const build = process.env.POO326_BUILD_DIR || '/tmp/poo326-account-menu/build'
const evidence = process.env.POO326_EVIDENCE_DIR || '/tmp/poo326-account-menu/evidence'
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
const configDir = join(build, 'config')
writeFileSync(join(configDir, 'config.json'), JSON.stringify({ adminUrl: `http://127.0.0.1:${adminPort}`, workspaces: [] }, null, 2))
writeFileSync(join(configDir, 'config-defaults.json'), JSON.stringify({
  defaults: { adminUrl: `http://127.0.0.1:${adminPort}` },
  workspaceDefaults: { permissionMode: 'ask' },
}, null, 2))

// Every run starts from a CLEAN slate (profile + stub state).
const profileDir = join(build, 'profile')
rmSync(profileDir, { recursive: true, force: true })
rmSync(join(build, 'stub-state.json'), { force: true })

let sourceRef = process.env.POO326_SOURCE_REF || 'unknown'
try {
  if (!process.env.POO326_SOURCE_REF) sourceRef = execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
} catch {}

const exe = require('electron')

function runPhase(phase) {
  return new Promise((resolve) => {
    const child = spawn(exe, [join(build, 'main.cjs')], {
      cwd: build,
      stdio: 'inherit',
      env: {
        ...process.env,
        POO326_BUILD_DIR: build,
        POO326_EVIDENCE_DIR: evidence,
        POO326_SOURCE_REF: sourceRef,
        POO326_REPO_ROOT: repo,
        POO326_ADMIN_PORT: String(adminPort),
        POO326_OUTSIDE_PORT: String(outsidePort),
        POO326_RPC_PORT: String(rpcPort),
        POO326_PHASE: phase,
        POLO_AI_CONFIG_DIR: configDir,
        POLO_AI_SHARED_CREDENTIALS_DIR: join(build, 'credentials'),
        ELECTRON_ENABLE_LOGGING: '1',
      },
    })
    child.on('exit', (code, signal) => {
      console.log(`[poo326-account-menu] electron (${phase}) exit code=${code} signal=${signal} (admin :${adminPort}, outside :${outsidePort}, rpc :${rpcPort})`)
      resolve({ code: code ?? 1, signal })
    })
  })
}

const results = { runMode: 'main', sourceRef, startedAt: new Date().toISOString(), phases: {} }

const mainResult = await runPhase('main')
const mainResults = readPhaseResults('main')
results.phases.main = { exitCode: mainResult.code, checks: summarize(mainResults) }

results.finishedAt = new Date().toISOString()
const merged = {
  ...results,
  ...(mainResults ?? {}),
  phases: results.phases,
  checks: mainResults?.checks ?? [],
}
writeFileSync(join(evidence, 'results.json'), JSON.stringify(merged, null, 2))

const failed = merged.checks.filter(c => !c.ok)
console.log(`[poo326-account-menu] total: ${merged.checks.length - failed.length} passed, ${failed.length} failed → ${join(evidence, 'results.json')}`)
process.exit(mainResult.code === 0 ? 0 : 1)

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
