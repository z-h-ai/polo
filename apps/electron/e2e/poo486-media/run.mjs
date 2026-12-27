/**
 * POO-552 (U7) — E2E skeleton for the connector-media wave (Plan §6).
 *
 * REUSES the poo486-connectors harness build (same build dir, same Electron
 * entry contract: <build>/main.cjs reads POO486_* env). The media journey's
 * own main.ts legs (the in-app assertions for the five scenarios) are NOT
 * in this skeleton yet — the orchestrator below already wires phases,
 * preflight, evidence and exit-code discipline so the scenario legs land
 * without touching the runner again.
 *
 * Plan §6 five scenarios (each becomes a `check` row in results.json):
 *   ① 入站图片/文件应用内可见可开、tmp 无残留
 *   ② 项目文件区出现 + 同名(2) + 来源备注 + 归档回执
 *   ③ 无项目会话不归档有说明
 *   ④ 「把 X 发我」→ 飞书收到文件 + 文本回复 + 应用内工具行 (send_chat_file)
 *   ⑤ 重启后附件仍在
 *
 * 真机项 (需用户在场，不进本骨架的自动判定): 飞书发图/发文件/收文件往返
 * (限值内/超 1 档两样本)、超资料库上限样本、断网重连再发 — 见
 * `.agents/skills/polo-acceptance-facts/SKILL.md` 的起跑自检六项。
 *
 * Exit codes: 0 = all recorded checks green (skeleton exits 2 — see
 * SKELTON note; nothing here fakes a green it did not earn).
 */
import { createRequire } from 'node:module'
import { spawn, execSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
import { platform, arch } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const connectorsE2e = join(here, '..', 'poo486-connectors')
const build = process.env.POO486_BUILD_DIR || '/tmp/poo486-connectors/build'
const evidence = process.env.POO486_EVIDENCE_DIR || '/tmp/poo486-media/evidence'
mkdirSync(evidence, { recursive: true })

// ---------------------------------------------------------------------------
// Preflight (六项起跑自检 — 全过才起跑；任一失败直接红，不进 Electron)
// ---------------------------------------------------------------------------

const preflight = []

function check(name, ok, detail) {
  preflight.push({ name, ok, ...(detail ? { detail } : {}) })
  console.log(`[poo486-media] preflight ${ok ? 'PASS' : 'FAIL'} — ${name}${detail ? ` (${detail})` : ''}`)
  return ok
}

// 1. Build: the connectors build dir (main.cjs + resources) must exist —
//    build it through the connectors journey's own build.mjs when missing.
if (!existsSync(join(build, 'main.cjs'))) {
  console.log('[poo486-media] build dir missing — running poo486-connectors build.mjs')
  await import(join(connectorsE2e, 'build.mjs'))
}
check('build/main.cjs present', existsSync(join(build, 'main.cjs')), build)

// 2. Electron binary resolvable from the repo.
let electronOk = false
let electronPath = ''
try {
  electronPath = require('electron')
  electronOk = typeof electronPath === 'string'
} catch {}
check('electron binary resolvable', electronOk, electronPath)

// 3. Free loopback port for the real WsRpcServer.
const rpcPort = await new Promise((resolve) => {
  const server = net.createServer()
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address()
    server.close(() => resolve(port))
  })
})
check('free loopback port picked', Number.isInteger(rpcPort) && rpcPort > 0, String(rpcPort))

// 4. Isolated config dir writable (the media journey partitions its stores
//    inside it, same discipline as the connectors journey).
const configDir = join(build, 'config')
try {
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, '.poo486-media-probe'), 'ok')
  check('config dir writable', existsSync(join(configDir, '.poo486-media-probe')), configDir)
} catch (err) {
  check('config dir writable', false, String(err))
}

// 5. Evidence dir writable.
check('evidence dir writable', existsSync(evidence), evidence)

// 6. Source ref recorded (git HEAD) — every evidence bundle names its tree.
let sourceRef = process.env.POO486_SOURCE_REF || 'unknown'
try {
  if (!process.env.POO486_SOURCE_REF) {
    sourceRef = execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
  }
} catch {}
check('source ref recorded', sourceRef !== 'unknown', sourceRef.slice(0, 12))

const preflightFailed = preflight.filter((c) => !c.ok)

// ---------------------------------------------------------------------------
// Scenario registry (Plan §6) — the orchestrator's contract with the media
// main.ts legs. `manual: true` rows are the 真机 items and never count as
// failures here; they exist so the results.json records what still needs a
// human.
// ---------------------------------------------------------------------------

const scenarios = [
  { id: 'S1', manual: false, name: '入站图片/文件应用内可见可开、tmp 无残留' },
  { id: 'S2', manual: false, name: '项目文件区出现 + 同名(2) + 来源备注 + 归档回执' },
  { id: 'S3', manual: false, name: '无项目会话不归档有说明' },
  { id: 'S4', manual: false, name: '「把 X 发我」→飞书收到文件+文本回复+应用内工具行' },
  { id: 'S5', manual: false, name: '重启后附件仍在' },
  { id: 'REAL', manual: true, name: '真机：飞书发图/发文件/收文件往返（限值内/超 1 档）、超资料库上限样本、断网重连' },
]

// ---------------------------------------------------------------------------
// Skeleton note — the scenario legs live in the media main.ts, which is NOT
// part of this skeleton. The runner records them as pending (NOT green) and
// exits 2: the orchestrator is usable, the journey is not yet automated.
// ---------------------------------------------------------------------------

const SKELETON = process.env.POO486_MEDIA_AUTOMATED !== '1'

const results = {
  sourceRef,
  startedAt: new Date().toISOString(),
  skeleton: SKELETON,
  preflight,
  scenarios: scenarios.map((s) => ({
    ...s,
    status: s.manual ? 'manual' : SKELETON ? 'pending-harness' : 'unknown',
  })),
  phases: {},
}

if (preflightFailed.length > 0) {
  results.finishedAt = new Date().toISOString()
  results.conclusion = 'preflight-failed'
  writeFileSync(join(evidence, 'results.json'), JSON.stringify(results, null, 2))
  console.log(`[poo486-media] preflight failed (${preflightFailed.length}/6) → ${join(evidence, 'results.json')}`)
  process.exit(1)
}

if (SKELETON) {
  results.finishedAt = new Date().toISOString()
  results.conclusion = 'skeleton-pending-harness'
  writeFileSync(join(evidence, 'results.json'), JSON.stringify(results, null, 2))
  console.log('[poo486-media] skeleton: preflight green, scenario legs pending the media main.ts harness')
  console.log('[poo486-media] five scenarios registered; 真机 items stay with the acceptance pass (user present)')
  console.log(`[poo486-media] → ${join(evidence, 'results.json')} (exit 2 = pending-harness, not a green)`)
  process.exit(2)
}

// --- Wired runner (activates with POO486_MEDIA_AUTOMATED=1 once the media
// --- main.ts legs exist; mirrors the connectors journey's phase runner). ---
const exe = electronPath
const platformKey = `${platform()}-${arch()}`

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
        POLO_TEST_LARK_CLI: join(build, 'resources', 'bin', platformKey, 'lark-cli'),
        POLO_AI_RESOURCES_BASE: build,
        POLO_AI_CONFIG_DIR: configDir,
        POLO_AI_SHARED_CREDENTIALS_DIR: join(build, 'credentials'),
        ELECTRON_ENABLE_LOGGING: '1',
      },
    })
    child.on('exit', (code, signal) => {
      console.log(`[poo486-media] electron (${phase}) exit code=${code} signal=${signal} (rpc :${rpcPort})`)
      resolve({ code: code ?? 1, signal })
    })
  })
}

const mainResult = await runPhase('media')
results.phases.media = { exitCode: mainResult.code }
results.finishedAt = new Date().toISOString()
results.conclusion = mainResult.code === 0 ? 'green' : 'red'
writeFileSync(join(evidence, 'results.json'), JSON.stringify(results, null, 2))
process.exit(mainResult.code === 0 ? 0 : 1)
