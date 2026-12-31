/**
 * Entry point: builds the harness (build.mjs), picks ONE free loopback port
 * (the real WsRpcServer — this journey has zero HTTP: no admin stub), writes
 * the isolated config dir (POLO_AI_CONFIG_DIR), then spawns Electron.
 *
 * ONE phase (POO578_PHASE=main): connect → B1/B2/B3/B4 conversation
 * scenarios → C2/C3 → C1 (the bus kill, deliberately LAST — it restarts the
 * channel). Every run starts from a CLEAN slate (fresh build dir profile,
 * connector store, spool, CLI log, bus log), so the whole journey is
 * re-runnable and the scenarios see exactly the state the earlier steps
 * created. Exit code 0 = every check passed.
 *
 * Fake CLI injection (zero real network, zero real scans):
 *   - POLO_TEST_LARK_CLI → <build>/resources/bin/<platformKey>/lark-cli — the
 *     feishu driver's GUARDED E2E seam (a packaged build would refuse it);
 *   - POO578_LARK_STATE names the verdict file the orchestrator flips to
 *     "connected" once the card shows「正在连接」; POO578_CLI_LOG collects one
 *     line per fake-CLI invocation; POO578_LARK_SPOOL is the inbound NDJSON
 *     the fake consumer tails; POO578_LARK_BUS_LOG collects the fake bus
 *     daemon starts (C1's kill target evidence).
 *
 * Evidence: $POO578_EVIDENCE_DIR (default /tmp/poo578-conversation/evidence).
 * The port is picked fresh per run (listen(0)). Never run two instances of
 * this harness concurrently (shared build/profile).
 */
import { createRequire } from 'node:module'
import { spawn, execSync, spawnSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
import { platform, arch } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO578_BUILD_DIR || '/tmp/poo578-conversation/build'
const evidence = process.env.POO578_EVIDENCE_DIR || '/tmp/poo578-conversation/evidence'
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

const rpcPort = await freePort()

// Isolated config dir read by packages/shared config/paths.ts via
// POLO_AI_CONFIG_DIR (the connector store, the driver home dirs and the
// messaging dir all partition inside it).
const configDir = join(build, 'config')
writeFileSync(join(configDir, 'config.json'), JSON.stringify({ workspaces: [] }, null, 2))

// Clean slate every run (fake-CLI verdict + call log + inbound spool +
// bus-daemon log included).
const profileDir = join(build, 'profile')
rmSync(profileDir, { recursive: true, force: true })
rmSync(join(configDir, 'connectors'), { recursive: true, force: true })
rmSync(join(configDir, 'workspaces'), { recursive: true, force: true })
rmSync(join(build, 'lark-auth-state'), { force: true })
rmSync(join(build, 'cli-calls.log'), { force: true })
rmSync(join(build, 'lark-spool.ndjson'), { force: true })
rmSync(join(build, 'lark-dryrun'), { force: true })
rmSync(join(build, 'lark-consume-mode'), { force: true })
rmSync(join(build, 'lark-bus.log'), { force: true })
writeFileSync(join(build, 'lark-spool.ndjson'), '')

// Belt and braces: any bus daemon left over from a PREVIOUS crashed run of
// THIS journey (matched on the build-scoped binary path + the marker arg)
// is killed before the run starts — never another journey's processes.
try {
  const stale = execSync(`pgrep -f "${build}/resources/bin/.*lark-cli __bus_daemon" 2>/dev/null`, { shell: '/bin/zsh' })
    .toString().split('\n').map(s => s.trim()).filter(Boolean)
  for (const pid of stale) {
    try { process.kill(Number(pid), 'SIGKILL') } catch { /* gone */ }
  }
  if (stale.length > 0) console.log(`[poo578-conversation] killed ${stale.length} stale bus daemon(s) from a previous run`)
} catch { /* pgrep found nothing */ }

let sourceRef = process.env.POO578_SOURCE_REF || 'unknown'
try {
  if (!process.env.POO578_SOURCE_REF) sourceRef = execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
} catch {}

const exe = require('electron')
const platformKey = `${platform()}-${arch()}`

/** One Electron phase; resolves { code, signal }. Logs stream through. */
function runPhase(phase) {
  return new Promise((resolve) => {
    const child = spawn(exe, [join(build, 'main.cjs')], {
      cwd: build,
      stdio: 'inherit',
      env: {
        ...process.env,
        POO578_BUILD_DIR: build,
        POO578_EVIDENCE_DIR: evidence,
        POO578_SOURCE_REF: sourceRef,
        POO578_REPO_ROOT: repo,
        POO578_RPC_PORT: String(rpcPort),
        POO578_PHASE: phase,
        // Fake CLI injection (see header). POLO_AI_IS_PACKAGED stays unset —
        // the seam's guard only refuses PACKAGED builds.
        POLO_TEST_LARK_CLI: join(build, 'resources', 'bin', platformKey, 'lark-cli'),
        POO578_LARK_STATE: join(build, 'lark-auth-state'),
        POO578_CLI_LOG: join(build, 'cli-calls.log'),
        // The message-channel fixture seams (the fake lark-cli's dry-run
        // mode / consume mode / event spool / bus-daemon log).
        POO578_LARK_SPOOL: join(build, 'lark-spool.ndjson'),
        POO578_LARK_DRYRUN: join(build, 'lark-dryrun'),
        POO578_LARK_CONSUME_MODE: join(build, 'lark-consume-mode'),
        POO578_LARK_BUS_LOG: join(build, 'lark-bus.log'),
        POLO_AI_CONFIG_DIR: configDir,
        POLO_AI_SHARED_CREDENTIALS_DIR: join(build, 'credentials'),
        ELECTRON_ENABLE_LOGGING: '1',
      },
    })
    child.on('exit', (code, signal) => {
      console.log(`[poo578-conversation] electron (${phase}) exit code=${code} signal=${signal} (rpc :${rpcPort})`)
      resolve({ code: code ?? 1, signal })
    })
  })
}

const mainResult = await runPhase('main')
const mainResults = readPhaseResults('main')

// Post-run sweep: the fake bus daemon is the CONSUMER's child — a hard
// electron exit can orphan it. `event stop` (pidfile kill) handles the
// managed paths; anything left here dies with the journey (build-scoped).
// POO-578 审查修复 (P2-8): the field counts kill ATTEMPTS (one per leftover
// pid, success or not) — named accordingly.
let daemonSweepAttempts = 0
try {
  const leftover = execSync(`pgrep -f "${build}/resources/bin/.*lark-cli __bus_daemon" 2>/dev/null`, { shell: '/bin/zsh' })
    .toString().split('\n').map(s => s.trim()).filter(Boolean)
  for (const pid of leftover) {
    try { spawnSync('kill', ['-9', pid]) } catch { /* gone */ }
    daemonSweepAttempts += 1
  }
} catch { /* pgrep found nothing */ }

// POO-578 审查修复 (P2-4): a MISSING results-main.json (phase crash, harness
// failure) used to degrade to checks=[] → a green exit over zero checks (the
// false-✅ hole again). No results file or a truncated check set is a FAILED
// run — record a failed marker and exit 1.
const mainChecks = mainResults?.checks ?? []
const mainResultsMissing = !mainResults || mainChecks.length < 50
const checks = mainResultsMissing
  ? [...mainChecks, { name: 'main_results_missing_or_truncated', ok: false }]
  : mainChecks

const results = {
  sourceRef,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  exitCode: mainResult.code,
  daemonSweepAttempts,
  ...(mainResults ?? {}),
  phases: {
    main: {
      exitCode: mainResult.code,
      checks: summarize({ checks }),
    },
  },
  checks,
}
writeFileSync(join(evidence, 'results.json'), JSON.stringify(results, null, 2))

const failed = checks.filter(c => !c.ok)
console.log(`[poo578-conversation] total: ${checks.length - failed.length} passed, ${failed.length} failed (main=${mainResult.code}, daemonSweepAttempts=${daemonSweepAttempts}${mainResultsMissing ? ', results-main missing/truncated' : ''}) → ${join(evidence, 'results.json')}`)
// The exit code must reflect the CHECK results — a green electron exit with
// red checks must not answer exit 0 (the false-✅ hole, poo486 P1-11).
process.exit(failed.length === 0 && mainResult.code === 0 ? 0 : 1)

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
