/**
 * Entry point: builds the harness (build.mjs), picks ONE free loopback port
 * (the real WsRpcServer — this journey has zero HTTP: no admin stub), writes
 * the isolated config dir (POLO_AI_CONFIG_DIR), then spawns Electron.
 *
 * RUN_MODE (default 'after') runs TWO phases against the SAME userData/config
 * (both into the build dir):
 *   POO486_PHASE=main     C1–C5 + the C6 seed (feishu reconnects, stays green)
 *   POO486_PHASE=restore  C6 restart preserve (tab + store state)
 * and merges both phase results into results.json. Exit code 0 = every check
 * of every phase passed.
 *
 * Fake CLI injection (zero real network, zero real scans):
 *   - POLO_TEST_LARK_CLI → <build>/resources/bin/<platformKey>/lark-cli — the
 *     feishu driver's GUARDED E2E seam (a packaged build would refuse it);
 *   - POLO_AI_RESOURCES_BASE → <build> — the dingtalk driver finds the fake
 *     dws there (P1-2 then stages it into the isolated dws-bin root), the
 *     same injection the handlers-level isolated tests use.
 *   - POO486_LARK_STATE names the verdict file the orchestrator flips to
 *     "connected" once the card shows「正在连接」; POO486_CLI_LOG collects one
 *     line per fake-CLI invocation as evidence the REAL driver spawned the
 *     FAKE CLI.
 *
 * Evidence: $POO486_EVIDENCE_DIR (default /tmp/poo486-connectors/evidence).
 * The port is picked fresh per run (listen(0)); the build dir is shared
 * between the two phases on purpose (profile persistence IS the C6 subject).
 * Never run two instances of this harness concurrently.
 */
import { createRequire } from 'node:module'
import { spawn, execSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
import { platform, arch } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO486_BUILD_DIR || '/tmp/poo486-connectors/build'
const evidence = process.env.POO486_EVIDENCE_DIR || '/tmp/poo486-connectors/evidence'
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
// POLO_AI_CONFIG_DIR (the connector store, the driver home dirs and the dws
// staging root all partition inside it).
const configDir = join(build, 'config')
writeFileSync(join(configDir, 'config.json'), JSON.stringify({ workspaces: [] }, null, 2))

// The C6 subject is the persisted profile + store: start the two-phase run
// from a CLEAN slate every time (fake-CLI verdict + call log included).
const profileDir = join(build, 'profile')
rmSync(profileDir, { recursive: true, force: true })
rmSync(join(configDir, 'connectors'), { recursive: true, force: true })
rmSync(join(configDir, 'workspaces'), { recursive: true, force: true })
rmSync(join(build, 'lark-auth-state'), { force: true })
rmSync(join(build, 'cli-calls.log'), { force: true })
// POO-513 U8: the message-channel fixture files (dry-run mode, consume mode,
// event spool) — fresh per journey run.
rmSync(join(build, 'lark-dryrun'), { force: true })
rmSync(join(build, 'lark-consume-mode'), { force: true })
rmSync(join(build, 'lark-spool.ndjson'), { force: true })
rmSync(join(build, 'lark-consume-count'), { force: true })
writeFileSync(join(build, 'lark-spool.ndjson'), '')
// POO-638 card C (评审修订 1 / X3): the loopback MCP mock's behavior modes —
// tianyancha host 'ok' (handshake served), github host 'fast-fail' (oauth
// discovery refused; TC05 parks it with 'hang' mid-flight).
rmSync(join(build, 'mock-mcp-mode'), { force: true })
rmSync(join(build, 'mock-oauth-mode'), { force: true })
writeFileSync(join(build, 'mock-mcp-mode'), 'ok\n')
writeFileSync(join(build, 'mock-oauth-mode'), 'fast-fail\n')

let sourceRef = process.env.POO486_SOURCE_REF || 'unknown'
try {
  if (!process.env.POO486_SOURCE_REF) sourceRef = execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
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
        POO486_BUILD_DIR: build,
        POO486_EVIDENCE_DIR: evidence,
        POO486_SOURCE_REF: sourceRef,
        POO486_REPO_ROOT: repo,
        POO486_RPC_PORT: String(rpcPort),
        POO486_PHASE: phase,
        // Fake CLI injection (see header). POLO_AI_IS_PACKAGED stays unset —
        // the seam's guard only refuses PACKAGED builds.
        POLO_TEST_LARK_CLI: join(build, 'resources', 'bin', platformKey, 'lark-cli'),
        POLO_AI_RESOURCES_BASE: build,
        POO486_LARK_STATE: join(build, 'lark-auth-state'),
        POO486_CLI_LOG: join(build, 'cli-calls.log'),
        // POO-513 U8: the message-channel fixture seams (the fake lark-cli's
        // dry-run mode / consume mode / event spool).
        POO486_LARK_SPOOL: join(build, 'lark-spool.ndjson'),
        POO486_LARK_DRYRUN: join(build, 'lark-dryrun'),
        POO486_LARK_CONSUME_MODE: join(build, 'lark-consume-mode'),
        // POO-638 card C: the loopback MCP mock behavior files (mcp host /
        // oauth host modes, see fixtures/mock-mcp.ts).
        POO486_MOCK_MCP_MODE: join(build, 'mock-mcp-mode'),
        POO486_MOCK_OAUTH_MODE: join(build, 'mock-oauth-mode'),
        POLO_AI_CONFIG_DIR: configDir,
        POLO_AI_SHARED_CREDENTIALS_DIR: join(build, 'credentials'),
        ELECTRON_ENABLE_LOGGING: '1',
      },
    })
    child.on('exit', (code, signal) => {
      console.log(`[poo486-connectors] electron (${phase}) exit code=${code} signal=${signal} (rpc :${rpcPort})`)
      resolve({ code: code ?? 1, signal })
    })
  })
}

const results = { sourceRef, startedAt: new Date().toISOString(), phases: {} }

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
console.log(`[poo486-connectors] total: ${merged.checks.length - failed.length} passed, ${failed.length} failed (main=${mainResult.code}, restore=${restoreCode}) → ${join(evidence, 'results.json')}`)
// P1-11 修复轮: the exit code must reflect the CHECK results — a green
// electron exit with red checks used to answer exit 0 (the false-✅ hole).
process.exit(failed.length === 0 && mainResult.code === 0 && restoreCode === 0 ? 0 : 1)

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
