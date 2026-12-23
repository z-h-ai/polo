/**
 * POO-438: PiAgent.spawnSubprocess × the warm subprocess pool — the adoption
 * boundary, driven end-to-end over REAL child processes (a trivial JSONL stub
 * stands in for the pi-agent-server: init→ready, and every received line
 * recorded into a probe file; the stub still answers a set_auto_compaction
 * ping defensively even though POO-479 unit 2 removed the sender).
 *
 * Pins (review findings + surviving mutations):
 *   - an AUTHORIZED managed-desktop spawn adopts a fingerprint-matching warm
 *     child, sends `init` ON it, and reports agent_warm_adopted: true
 *     (the SND-01 mechanism, killed-by-review HIGH is now impossible again).
 *     The agent config is the PRODUCTION managed shape (final arbitration):
 *     a gateway customEndpoint runtime + managedBilling — the wire shape
 *     Polo Admin actually syncs — and it MUST adopt;
 *   - a spawn WITHOUT the explicit mayAdoptWarmPiSubprocess authorization
 *     never claims — even a fingerprint-perfect slot stays untouched
 *     (kills M9) — and reports adopted: false, reason: unauthorized
 *     (kills M17's always-true);
 *   - an adopted child whose handshake FAILS (silent stub + the shortened
 *     init bound) is killed and cold-started exactly once — the send
 *     completes on a fresh child (SND-03, review medium), reports adopted:
 *     false, reason: handshake_failed (final outcome);
 *   - a USER custom endpoint (no managedBilling) never claims — adopted:
 *     false, reason: custom_endpoint;
 *   - a slot held by a DIFFERENT-fingerprint child is not claimed — reason:
 *     fingerprint_mismatch — and an EMPTY pool reports reason: no_warm_child;
 *   - a teardown (disposeForRestart / destroy) landing DURING the adopted
 *     handshake never cold-restarts: the child is killed, no second child
 *     appears, no prompt is sent and the send rejects (re-review must-fix 1);
 *   - the SAME teardown for a session WITH history (config.session.sdkSessionId
 *     → non-empty piSessionId at construction): chatImpl's resume-retry branch
 *     must honour the teardown generation too — no second child, no prompt,
 *     the send rejects (final re-review must-fix) — while a GENUINE failure
 *     (generation unchanged, no teardown) still gets the existing one-shot
 *     resume-retry and completes the turn;
 *   - the cold-start FALLBACK child failing its own handshake is killed too —
 *     no wedged child lingers as `this.subprocess` (re-review must-fix 2);
 *   - an empty pool spawns cold as usual (zero regression), adopted: false.
 *
 * Credentials are stubbed per instance: the tests never touch the real
 * credential store and never reach the network.
 */
import { afterAll, afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAgent, buildPiSubprocessEnvironment } from '../pi-agent.ts'
import {
  WARM_PI_PROFILE_MANAGED_DESKTOP,
  disposeWarmPiSubprocess,
  hasWarmPiSubprocess,
  prewarmPiSubprocess,
  type WarmPiSpawnSpec,
} from '../pi-warm-process.ts'
import { enableDiagLog, onDiagEvent, type DiagLogRecord } from '../../diagnostics/diag-log.ts'
import type { BackendConfig } from '../backend/types.ts'

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'warm-adopt-agent-')))
const SESSION_DIR = join(ROOT, 'sessions', 'sess-1')
const ENV_OVERRIDES = { POLO_AI_WORKSPACE_PATH: ROOT, ANTHROPIC_DEFAULT_HAIKU_MODEL: 'unit-mini-model' }
// POO-438 final arbitration: the PRODUCTION managed runtime shape — a gateway
// customEndpoint (openai-completions against the admin gateway). The managed
// connection that production actually syncs is this shape, so the adoption
// tests must drive it, not a shape that never exists in production.
const GATEWAY_RUNTIME = {
  customEndpoint: { api: 'openai-completions' } as const,
  baseUrl: 'https://gateway.fixture.invalid/v1',
}

/** JSONL stub that answers every init with ready (set_auto_compaction pings are answered defensively; POO-479 removed the sender). */
const READY_SERVER = join(ROOT, 'ready-server.js')
/** JSONL stub whose FIRST process instance stays silent on init (a wedged
 *  warm child); later instances answer — the marker file tells them apart.
 *  A `prompt` is answered with a bare agent_end so a full `chat()` turn can
 *  complete on a (wrongly) respawned child — the teardown test's mutant must
 *  be observable as a COMPLETED turn, not a hang. */
const SILENT_FIRST_SERVER = join(ROOT, 'silent-first-server.js')
/** JSONL stub where EVERY instance stays silent on init — the warm child AND
 *  its cold-start fallback are both wedged (the fallback-cleanup probe). */
const SILENT_ALWAYS_SERVER = join(ROOT, 'silent-always-server.js')

writeFileSync(READY_SERVER, [
  'const fs = require("node:fs");',
  'const rl = require("node:readline").createInterface({ input: process.stdin });',
  'rl.on("line", (line) => {',
  '  if (process.env.WARM_ADOPT_PROBE) { try { fs.appendFileSync(process.env.WARM_ADOPT_PROBE, line + "\\n"); } catch {} }',
  '  let msg; try { msg = JSON.parse(line); } catch { return; }',
  '  if (msg.type === "init") {',
  '    process.stdout.write(JSON.stringify({ type: "ready", sessionId: "warm-unit" }) + "\\n");',
  '  } else if (msg.type === "set_auto_compaction") {',
  '    process.stdout.write(JSON.stringify({ type: "set_auto_compaction_result", id: msg.id, updated: true }) + "\\n");',
  '  }',
  '});',
].join('\n'))

writeFileSync(SILENT_FIRST_SERVER, [
  'const fs = require("node:fs");',
  'const rl = require("node:readline").createInterface({ input: process.stdin });',
  'rl.on("line", (line) => {',
  '  if (process.env.WARM_ADOPT_PROBE) { try { fs.appendFileSync(process.env.WARM_ADOPT_PROBE, line + "\\n"); } catch {} }',
  '  let msg; try { msg = JSON.parse(line); } catch { return; }',
  '  if (msg.type === "init") {',
  '    if (fs.existsSync(process.env.WARM_ADOPT_MARKER)) {',
  '      process.stdout.write(JSON.stringify({ type: "ready", sessionId: "cold-unit" }) + "\\n");',
  '    } else {',
  '      try { fs.writeFileSync(process.env.WARM_ADOPT_MARKER, "1"); } catch {}',
  '      // silent: the init handshake hangs for THIS child',
  '    }',
  '  } else if (msg.type === "prompt") {',
  '    process.stdout.write(JSON.stringify({ type: "event", canonicalTurnId: msg.canonicalTurnId, event: { type: "agent_end" } }) + "\\n");',
  '  } else if (msg.type === "set_auto_compaction") {',
  '    process.stdout.write(JSON.stringify({ type: "set_auto_compaction_result", id: msg.id, updated: true }) + "\\n");',
  '  }',
  '});',
].join('\n'))

writeFileSync(SILENT_ALWAYS_SERVER, [
  'const fs = require("node:fs");',
  'const rl = require("node:readline").createInterface({ input: process.stdin });',
  'rl.on("line", (line) => {',
  '  if (process.env.WARM_ADOPT_PROBE) { try { fs.appendFileSync(process.env.WARM_ADOPT_PROBE, line + "\\n"); } catch {} }',
  '  let msg; try { msg = JSON.parse(line); } catch { return; }',
  '  if (msg.type === "init") {',
  '    // silent: the init handshake hangs for EVERY child of this stub',
  '  }',
  '});',
].join('\n'))

// ---- diagnostic capture (temp file; never the user's config dir) ----
const diagRecords: DiagLogRecord[] = []
const diagLogPath = join(ROOT, 'diag.log')
enableDiagLog({ filePath: diagLogPath })
const offDiag = onDiagEvent(record => { diagRecords.push(record) })

/** Cursor: the diag stream length BEFORE this test's spawn. */
function diagCursor(): number {
  return diagRecords.length
}

/** The agent_warm_adopted records written SINCE the cursor — this test's own. */
function warmAdoptedSince(cursor: number): Array<{ adopted: boolean | undefined; reason?: string }> {
  return diagRecords
    .slice(cursor)
    .filter(record => record.event === 'agent_warm_adopted')
    .map(record => ({
      adopted: record.adopted as boolean | undefined,
      ...(record.reason !== undefined ? { reason: record.reason as string } : {}),
    }))
}

function makeAgentConfig(stubScript: string, overrides: Partial<BackendConfig> = {}): BackendConfig {
  return {
    provider: 'pi',
    // The production managed connection is pi_compat + api_key_with_endpoint.
    providerType: 'pi_compat',
    authType: 'api_key_with_endpoint',
    workspace: { id: 'ws-unit', name: 'Warm Adopt', rootPath: ROOT } as never,
    session: { id: 'sess-1', workspaceRootPath: ROOT, createdAt: Date.now(), lastUsedAt: Date.now() } as never,
    sessionDir: SESSION_DIR,
    envOverrides: ENV_OVERRIDES,
    // Admin-managed billing shape: stripCredentialEnv true at spawn time, and
    // the adopt gate's managed-gateway authorization context.
    managedBilling: {} as never,
    mayAdoptWarmPiSubprocess: true,
    isHeadless: true,
    runtime: { paths: { node: process.execPath, piServer: stubScript }, ...GATEWAY_RUNTIME },
    ...overrides,
  }
}

/** The warm spec a prewarm would carry for THIS config — built by the REAL
 *  env constructor with the same inputs PiAgent.spawnSubprocess uses. */
function warmSpec(stubScript: string): WarmPiSpawnSpec {
  const debug = process.argv.includes('--debug') || process.env.POLO_AI_DEBUG === '1'
  return {
    nodePath: process.execPath,
    args: [stubScript],
    cwd: ROOT,
    env: buildPiSubprocessEnvironment({
      invocationScoped: false,
      envOverrides: ENV_OVERRIDES,
      awsEnv: {},
      sessionDir: SESSION_DIR,
      debug,
      stripCredentialEnv: true,
    }),
    profile: WARM_PI_PROFILE_MANAGED_DESKTOP,
  }
}

/** Hermetic: the spawn path must never reach the credential store. */
function stubCredentials(agent: PiAgent): void {
  const self = agent as unknown as Record<string, unknown>
  self.getPiAuth = async () => null
  self.getApiKey = async () => null
  self.configureInvocationCredentialProxy = async () => ({ apiKey: '', piAuth: null })
}

function isExited(child: { exitCode: number | null; signalCode: string | null }): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

/** Deterministic exit wait: a synchronous kill (destroy → killSubprocess)
 *  reports `killed` long before the child's exit event dispatches. */
async function waitForChildExit(child: { exitCode: number | null; signalCode: string | null }): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!isExited(child)) {
    if (Date.now() > deadline) throw new Error('timed out waiting for child exit')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function spawnAndWait(config: BackendConfig): Promise<PiAgent> {
  const agent = new PiAgent(config)
  stubCredentials(agent)
  await (agent as unknown as { spawnSubprocess(): Promise<void> }).spawnSubprocess()
  return agent
}

function probeLines(probePath: string): Array<Record<string, unknown>> {
  if (!existsSync(probePath)) return []
  return readFileSync(probePath, 'utf-8')
    .split('\n')
    .filter(line => line.trim())
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

/**
 * Poll the stub child's captured stdin until the `init` line has REACHED it
 * (generous cap). The mid-handshake teardown scenarios must tear down AFTER
 * the handshake is provably pending — a fixed sleep raced the spawn on
 * loaded machines and could land before the init was even sent.
 */
async function waitForInitLine(probePath: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!probeLines(probePath).some(msg => msg.type === 'init')) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the init line on the stub child')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/**
 * POO-438 (re-review must-fix 1): drive the PUBLIC `chat()` on a silent
 * prewarmed child and tear the runtime down MID-HANDSHAKE — via
 * `disposeForRestart()` (session close/delete/refresh) or `destroy()`.
 * The pinned outcome: the send REJECTS, the adopted child is killed, and NO
 * replacement child is spawned (exactly one `init` ever, no `prompt`).
 */
async function teardownMidHandshake(mode: 'dispose' | 'destroy'): Promise<void> {
  const probe = join(ROOT, `probe-teardown-${mode}.log`)
  const marker = join(ROOT, `teardown-${mode}.marker`)
  rmSync(marker, { force: true })
  process.env.WARM_ADOPT_PROBE = probe
  process.env.WARM_ADOPT_MARKER = marker
  const spec = warmSpec(SILENT_FIRST_SERVER)
  const warmChild = prewarmPiSubprocess(spec)
  expect(warmChild).not.toBeNull()

  const previousBound = PiAgent.SUBPROCESS_INIT_TIMEOUT_MS
  // The TEARDOWN — never the init bound — must be what ends this handshake.
  PiAgent.SUBPROCESS_INIT_TIMEOUT_MS = 5_000
  const agent = new PiAgent(makeAgentConfig(SILENT_FIRST_SERVER, {
    // chatImpl merges the per-turn callback lease BEFORE spawning — both
    // teardown variants share ONE owner token so the second variant's merge
    // stays owner-verified against the first one's lease.
    sessionCallbackOwnerToken: 'unit-owner-token',
  }))
  stubCredentials(agent)
  try {
    let chatError: unknown = null
    const events: Array<Record<string, unknown>> = []
    const chatDone = (async (): Promise<void> => {
      try {
        for await (const event of agent.chat('unit prompt')) {
          events.push(event as Record<string, unknown>)
        }
      } catch (error) {
        chatError = error
      }
    })()
    // The adopted child is silent on init: the handshake is PENDING here.
    // Wait until the init line has actually REACHED the adopted child, then
    // tear the runtime down mid-handshake (well inside the 5s bound) — the
    // TEARDOWN, never the init bound, must be what ends the handshake.
    await waitForInitLine(probe)
    expect(chatError).toBeNull()
    if (mode === 'dispose') await agent.disposeForRestart()
    else agent.destroy()
    await chatDone

    // The turn must FAIL. The public chat API surfaces a subprocess failure
    // as an ERROR EVENT (chatImpl's catch converts the spawnSubprocess throw
    // into error + complete) — a completed turn with no error would mean the
    // send ran on a cold-restarted replacement on the discarded runtime.
    const surfacedFailure = chatError !== null
      || events.some(event => event.type === 'error' || event.type === 'typed_error')
    expect(surfacedFailure).toBe(true)
    // NO replacement child: exactly ONE init was ever sent (to the adopted
    // child); the mutant cold-respawns a second child and completes the turn.
    expect(probeLines(probe).filter(msg => msg.type === 'init')).toHaveLength(1)
    // The turn never reached a model: no prompt on the torn-down runtime.
    expect(probeLines(probe).some(msg => msg.type === 'prompt')).toBe(false)
    // The adopted child did not survive as an orphan.
    await waitForChildExit(warmChild!)
    expect(isExited(warmChild!)).toBe(true)
  } finally {
    PiAgent.SUBPROCESS_INIT_TIMEOUT_MS = previousBound
    delete process.env.WARM_ADOPT_PROBE
    delete process.env.WARM_ADOPT_MARKER
  }
}

afterEach(() => {
  disposeWarmPiSubprocess()
  // Environment hygiene for subsequent tests in this isolated process.
  delete process.env.WARM_ADOPT_PROBE
  delete process.env.WARM_ADOPT_MARKER
})

// POO-438 (re-review, adopted suggestion f): the module-level temp root (its
// name starts with the warm-adopt-agent- prefix) is removed once the whole
// isolated run is over — nothing outside this process ever matched it.
afterAll(() => {
  offDiag()
  rmSync(ROOT, { recursive: true, force: true })
})

describe('POO-438: PiAgent.spawnSubprocess adopts (or cold-starts) the warm assistant', () => {
  it('an authorized PRODUCTION-SHAPE (managed gateway customEndpoint) spawn ADOPTS the warm child, sends init on it, and reports adopted:true', async () => {
    const diagStart = diagCursor()
    const probe = join(ROOT, "probe-adopt.log")
    process.env.WARM_ADOPT_PROBE = probe
    const spec = warmSpec(READY_SERVER)
    const warmChild = prewarmPiSubprocess(spec)
    expect(warmChild).not.toBeNull()

    const agent = await spawnAndWait(makeAgentConfig(READY_SERVER))
    try {
      // The subprocess IS the prewarmed child — no second process exists.
      expect((agent as unknown as { subprocess: unknown }).subprocess).toBe(warmChild)
      expect(hasWarmPiSubprocess(spec)).toBe(false)
      // init reached the stub through the adopted child's stdin.
      expect(probeLines(probe).some(msg => msg.type === 'init')).toBe(true)
      // The acceptance mark: started on the prewarmed child. A true adoption
      // carries NO reason — the reason enum is refusal-only.
      expect(warmAdoptedSince(diagStart)).toEqual([{ adopted: true }])
    } finally {
      delete process.env.WARM_ADOPT_PROBE
      agent.destroy()
    }
  })

  // Kills M9 (wider server-side/shape gating) and M17 (adopted always true):
  // without the EXPLICIT authorization a fingerprint-perfect slot is never
  // claimed, and the diagnostic honestly says so.
  it("a spawn WITHOUT the explicit authorization never claims a matching slot (adopted:false)", async () => {
    const diagStart = diagCursor()
    const spec = warmSpec(READY_SERVER)
    const warmChild = prewarmPiSubprocess(spec)
    expect(warmChild).not.toBeNull()

    const agent = await spawnAndWait(makeAgentConfig(READY_SERVER, { mayAdoptWarmPiSubprocess: false }))
    try {
      const subprocess = (agent as unknown as { subprocess: import('node:child_process').ChildProcess }).subprocess
      // Cold child served the spawn…
      expect(subprocess).not.toBe(warmChild)
      // …and the warm child is untouched: alive and still in the slot.
      expect(isExited(warmChild!)).toBe(false)
      expect(hasWarmPiSubprocess(spec)).toBe(true)
      expect(warmAdoptedSince(diagStart)).toEqual([{ adopted: false, reason: 'unauthorized' }])
    } finally {
      agent.destroy()
    }
  })

  // Final arbitration: a USER custom endpoint (the same wire shape but NO
  // managedBilling) never claims a pooled child — the refusal is diagnosed,
  // not silent.
  it("a USER custom endpoint (no managedBilling) never claims a matching slot (adopted:false, custom_endpoint)", async () => {
    const diagStart = diagCursor()
    const spec = warmSpec(READY_SERVER)
    const warmChild = prewarmPiSubprocess(spec)
    expect(warmChild).not.toBeNull()

    const agent = await spawnAndWait(makeAgentConfig(READY_SERVER, { managedBilling: undefined }))
    try {
      const subprocess = (agent as unknown as { subprocess: import('node:child_process').ChildProcess }).subprocess
      // Cold child served the spawn; the warm child is untouched.
      expect(subprocess).not.toBe(warmChild)
      expect(isExited(warmChild!)).toBe(false)
      expect(hasWarmPiSubprocess(spec)).toBe(true)
      expect(warmAdoptedSince(diagStart)).toEqual([{ adopted: false, reason: 'custom_endpoint' }])
    } finally {
      agent.destroy()
    }
  })

  // POO-438 (final review suggestion 4): pin the remaining PiAgent-layer
  // refusal branches BY NAME, in the reviewer's R9c/R9d probe shapes.
  // A BEDROCK runtime (iam credentials, AWS env) never adopts — even in the
  // fully authorized managed shape; the reason enum says `bedrock`.
  it("a BEDROCK runtime never claims a matching slot (adopted:false, bedrock)", async () => {
    const diagStart = diagCursor()
    const spec = warmSpec(READY_SERVER)
    const warmChild = prewarmPiSubprocess(spec)
    expect(warmChild).not.toBeNull()

    // The production Bedrock runtime shape (providerType pi + iam_credentials
    // at the connection): piAuthProvider amazon-bedrock, no gateway endpoint.
    const agent = await spawnAndWait(makeAgentConfig(READY_SERVER, {
      runtime: { paths: { node: process.execPath, piServer: READY_SERVER }, piAuthProvider: 'amazon-bedrock' },
    }))
    try {
      const subprocess = (agent as unknown as { subprocess: import('node:child_process').ChildProcess }).subprocess
      // Cold child served the spawn; the warm child is untouched.
      expect(subprocess).not.toBe(warmChild)
      expect(isExited(warmChild!)).toBe(false)
      expect(hasWarmPiSubprocess(spec)).toBe(true)
      expect(warmAdoptedSince(diagStart)).toEqual([{ adopted: false, reason: 'bedrock' }])
    } finally {
      agent.destroy()
    }
  })

  // A CLI-scoped runtime (sessionStorage.owner === 'cli') is unauthorized even
  // when EVERY other shape would qualify: the CLI one-shot's subprocesses run
  // in another process from this pool. Pins the `|| invocationScoped` half of
  // the gate's first branch (its `!mayAdoptWarmPiSubprocess` half is pinned
  // by the never-authorized test above).
  it("a CLI-scoped (invocationScoped) spawn never claims a matching slot (adopted:false, unauthorized)", async () => {
    const diagStart = diagCursor()
    const spec = warmSpec(READY_SERVER)
    const warmChild = prewarmPiSubprocess(spec)
    expect(warmChild).not.toBeNull()

    const agent = await spawnAndWait(makeAgentConfig(READY_SERVER, {
      // The CLI runtime's rooted storage: owner 'cli' flips the gate's
      // invocationScoped half while the shape stays fully authorized.
      sessionStorage: {
        owner: 'cli',
        getSessionPath: (rootPath: string, sessionId: string) => join(rootPath, sessionId),
        getPlansPath: (rootPath: string, sessionId: string) => join(rootPath, sessionId, 'plans'),
        getDataPath: (rootPath: string, sessionId: string) => join(rootPath, sessionId, 'data'),
      } as unknown as BackendConfig['sessionStorage'],
    }))
    try {
      const subprocess = (agent as unknown as { subprocess: import('node:child_process').ChildProcess }).subprocess
      // Cold child served the spawn; the warm child is untouched.
      expect(subprocess).not.toBe(warmChild)
      expect(isExited(warmChild!)).toBe(false)
      expect(hasWarmPiSubprocess(spec)).toBe(true)
      expect(warmAdoptedSince(diagStart)).toEqual([{ adopted: false, reason: 'unauthorized' }])
    } finally {
      agent.destroy()
    }
  })

  // Final arbitration: a slot held by a DIFFERENT-fingerprint child is a
  // distinct diagnosis from an empty pool — both cold-start, but the reason
  // says which one happened.
  it("a slot held by a DIFFERENT-fingerprint child is not claimed (adopted:false, fingerprint_mismatch)", async () => {
    const diagStart = diagCursor()
    const spec = warmSpec(READY_SERVER)
    const warmChild = prewarmPiSubprocess(spec)
    expect(warmChild).not.toBeNull()

    // The same spawn shape except the connection-derived mini model — the
    // fingerprint (env) splits, so the pool refuses the handover.
    const agent = await spawnAndWait(makeAgentConfig(READY_SERVER, {
      envOverrides: { ...ENV_OVERRIDES, ANTHROPIC_DEFAULT_HAIKU_MODEL: 'other-connection-mini-model' },
    }))
    try {
      const subprocess = (agent as unknown as { subprocess: import('node:child_process').ChildProcess }).subprocess
      expect(subprocess).not.toBe(warmChild)
      // The mismatched warm child STAYS in the slot for its own shape.
      expect(isExited(warmChild!)).toBe(false)
      expect(hasWarmPiSubprocess(spec)).toBe(true)
      expect(warmAdoptedSince(diagStart)).toEqual([{ adopted: false, reason: 'fingerprint_mismatch' }])
    } finally {
      agent.destroy()
    }
  })

  it('an adopted child whose handshake FAILS is killed and cold-started exactly once', async () => {
    const diagStart = diagCursor()
    const probe = join(ROOT, "probe-fallback.log")
    const marker = join(ROOT, 'silent-first.marker')
    rmSync(marker, { force: true })
    // Set BEFORE the spec is built: the pool fingerprint and the agent's
    // childEnv must both carry the stub's env.
    process.env.WARM_ADOPT_PROBE = probe
    process.env.WARM_ADOPT_MARKER = marker
    const spec = warmSpec(SILENT_FIRST_SERVER)
    const warmChild = prewarmPiSubprocess(spec)
    expect(warmChild).not.toBeNull()

    const previousBound = PiAgent.SUBPROCESS_INIT_TIMEOUT_MS
    // Shorten the init bound so the wedged warm child is detected fast —
    // generous enough to survive a loaded machine, still far under the
    // default 25s.
    PiAgent.SUBPROCESS_INIT_TIMEOUT_MS = 2_000
    let agent: PiAgent | null = null
    try {
      agent = await spawnAndWait(makeAgentConfig(SILENT_FIRST_SERVER))
      const subprocess = (agent as unknown as { subprocess: import('node:child_process').ChildProcess }).subprocess
      // The send completed on a FRESH child — the user never sees the hang.
      expect(subprocess).not.toBe(warmChild)
      expect(isExited(subprocess!)).toBe(false)
      // The wedged warm child was killed.
      expect(isExited(warmChild!)).toBe(true)
      // Exactly TWO inits were sent: one consumed by the silent child, one
      // answered by the cold child (which then completed the handshake).
      expect(probeLines(probe).filter(msg => msg.type === 'init')).toHaveLength(2)
      // POO-479 unit 2: the forced set_auto_compaction on every spawn is GONE
      // (engine autonomy pinned OFF on the worker's settings manager) — the
      // probe must see NO such message, cold start included.
      expect(probeLines(probe).some(msg => msg.type === 'set_auto_compaction')).toBe(false)
      // Final-outcome diagnostic: this send did NOT end up on the warm child.
      expect(warmAdoptedSince(diagStart)).toEqual([{ adopted: false, reason: 'handshake_failed' }])
    } finally {
      PiAgent.SUBPROCESS_INIT_TIMEOUT_MS = previousBound
      delete process.env.WARM_ADOPT_PROBE
      delete process.env.WARM_ADOPT_MARKER
      agent?.destroy()
    }
  })

  // POO-438 (re-review must-fix 1): the reviewer's scenario — a teardown
  // (disposeForRestart, and destroy() equivalently) landing while the adopted
  // child's handshake is still pending. Before the fix the catch cold-started
  // a SECOND child and ran the whole turn on the discarded runtime; the pin:
  // reject the send, kill the child, spawn nothing.
  it('a disposeForRestart DURING the adopted handshake rejects the send and never cold-restarts', async () => {
    await teardownMidHandshake('dispose')
  })

  it('a destroy() DURING the adopted handshake rejects the send and never cold-restarts', async () => {
    await teardownMidHandshake('destroy')
  })

  /**
   * POO-438 (final re-review must-fix): the SAME teardown scenario, but the
   * session carries `sdkSessionId` — piSessionId is taken from it at
   * construction, so any session with at least one turn qualifies. The
   * handshake guard itself holds, yet chatImpl's resume-retry branch used to
   * bypass it: the retry's own spawnSubprocess takes a FRESH generation
   * snapshot, sees "unchanged" and cold-starts a replacement — the turn then
   * runs on the disposed runtime and an orphan child lingers. Pinned outcome,
   * identical to the no-history teardown above: the send REJECTS, exactly one
   * init ever, no prompt, no second child.
   */
  async function teardownMidHandshakeWithHistory(mode: 'dispose' | 'destroy'): Promise<void> {
    const probe = join(ROOT, `probe-teardown-history-${mode}.log`)
    const marker = join(ROOT, `teardown-history-${mode}.marker`)
    rmSync(marker, { force: true })
    process.env.WARM_ADOPT_PROBE = probe
    process.env.WARM_ADOPT_MARKER = marker
    const spec = warmSpec(SILENT_FIRST_SERVER)
    const warmChild = prewarmPiSubprocess(spec)
    expect(warmChild).not.toBeNull()

    const previousBound = PiAgent.SUBPROCESS_INIT_TIMEOUT_MS
    // The TEARDOWN — never the init bound — must be what ends this handshake.
    PiAgent.SUBPROCESS_INIT_TIMEOUT_MS = 5_000
    const agent = new PiAgent(makeAgentConfig(SILENT_FIRST_SERVER, {
      // A session with at least one turn: sdkSessionId non-empty →
      // piSessionId non-null → chatImpl's resume-retry branch is reachable.
      session: {
        id: 'sess-1',
        workspaceRootPath: ROOT,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        sdkSessionId: 'sdk-history-session',
      } as never,
      sessionCallbackOwnerToken: 'unit-owner-token',
    }))
    stubCredentials(agent)
    try {
      let chatError: unknown = null
      const events: Array<Record<string, unknown>> = []
      const chatDone = (async (): Promise<void> => {
        try {
          for await (const event of agent.chat('unit prompt')) {
            events.push(event as Record<string, unknown>)
          }
        } catch (error) {
          chatError = error
        }
      })()
      // The adopted child is silent on init: the handshake is PENDING here.
      // Wait until the init line has actually REACHED the adopted child, then
      // tear the runtime down mid-handshake (well inside the 5s bound) — the
      // TEARDOWN, never the init bound, must be what ends the handshake.
      await waitForInitLine(probe)
      expect(chatError).toBeNull()
      if (mode === 'dispose') await agent.disposeForRestart()
      else agent.destroy()
      await chatDone

      // The turn must FAIL (error/typed_error event per the harness above).
      const surfacedFailure = chatError !== null
        || events.some(event => event.type === 'error' || event.type === 'typed_error')
      expect(surfacedFailure).toBe(true)
      // NO second process: the retry branch's fresh generation snapshot must
      // never let a replacement child appear on the disposed runtime.
      expect(probeLines(probe).filter(msg => msg.type === 'init')).toHaveLength(1)
      // The turn never reached a model: no prompt on the torn-down runtime.
      expect(probeLines(probe).some(msg => msg.type === 'prompt')).toBe(false)
      // The adopted child did not survive as an orphan.
      await waitForChildExit(warmChild!)
      expect(isExited(warmChild!)).toBe(true)
    } finally {
      PiAgent.SUBPROCESS_INIT_TIMEOUT_MS = previousBound
      delete process.env.WARM_ADOPT_PROBE
      delete process.env.WARM_ADOPT_MARKER
    }
  }

  it('a disposeForRestart DURING the adopted handshake rejects a session WITH history and never cold-restarts', async () => {
    await teardownMidHandshakeWithHistory('dispose')
  })

  it('a destroy() DURING the adopted handshake rejects a session WITH history and never cold-restarts', async () => {
    await teardownMidHandshakeWithHistory('destroy')
  })

  /**
   * POO-438 (final re-review, control): the generation comparison must NOT
   * kill the LEGITIMATE resume-retry. A session WITH history whose FIRST
   * attempt fails genuinely — a cold child wedged on init, NO teardown, so
   * the generation is unchanged — still retries once and completes the turn
   * on the second child.
   */
  it('a session WITH history still resumes via the existing retry when the failure is genuine (no teardown)', async () => {
    const probe = join(ROOT, 'probe-retry-control.log')
    const marker = join(ROOT, 'retry-control.marker')
    rmSync(marker, { force: true })
    process.env.WARM_ADOPT_PROBE = probe
    process.env.WARM_ADOPT_MARKER = marker
    const previousBound = PiAgent.SUBPROCESS_INIT_TIMEOUT_MS
    // Attempt 1 (cold spawn, no marker → silent) hits the bound; the retry
    // child sees the marker and answers — the turn completes on it. The
    // bound is generous (loaded machines) but still far under the default.
    PiAgent.SUBPROCESS_INIT_TIMEOUT_MS = 1_500
    const agent = new PiAgent(makeAgentConfig(SILENT_FIRST_SERVER, {
      session: {
        id: 'sess-1',
        workspaceRootPath: ROOT,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        sdkSessionId: 'sdk-history-session',
      } as never,
      sessionCallbackOwnerToken: 'unit-owner-token',
    }))
    stubCredentials(agent)
    try {
      let chatError: unknown = null
      const events: Array<Record<string, unknown>> = []
      const chatDone = (async (): Promise<void> => {
        try {
          for await (const event of agent.chat('unit prompt')) {
            events.push(event as Record<string, unknown>)
          }
        } catch (error) {
          chatError = error
        }
      })()
      await chatDone

      // The legitimate retry completed the turn: no failure surfaced.
      expect(chatError).toBeNull()
      expect(events.some(event => event.type === 'error' || event.type === 'typed_error')).toBe(false)
      expect(events.some(event => event.type === 'complete')).toBe(true)
      // TWO children were started — the wedged first attempt (killed at the
      // bound) and the retry — and the turn RAN on the retry child.
      expect(probeLines(probe).filter(msg => msg.type === 'init')).toHaveLength(2)
      expect(probeLines(probe).some(msg => msg.type === 'prompt')).toBe(true)
    } finally {
      PiAgent.SUBPROCESS_INIT_TIMEOUT_MS = previousBound
      delete process.env.WARM_ADOPT_PROBE
      delete process.env.WARM_ADOPT_MARKER
      agent.destroy()
    }
  })

  // POO-438 (re-review must-fix 2): the cold-start FALLBACK child failing its
  // OWN handshake (both children silent) must be killed before the error
  // propagates — no wedged child stays behind as `this.subprocess`.
  it('a fallback child whose own handshake fails is killed and never lingers as subprocess', async () => {
    const probe = join(ROOT, 'probe-fallback-failure.log')
    process.env.WARM_ADOPT_PROBE = probe
    const spec = warmSpec(SILENT_ALWAYS_SERVER)
    const warmChild = prewarmPiSubprocess(spec)
    expect(warmChild).not.toBeNull()

    const previousBound = PiAgent.SUBPROCESS_INIT_TIMEOUT_MS
    // Short bound: BOTH handshakes (adopted, then the cold fallback) must hit
    // the timeout — the scenario is two wedged children in a row. Generous
    // enough for a loaded machine, still far under the default 25s.
    PiAgent.SUBPROCESS_INIT_TIMEOUT_MS = 1_500
    const agent = new PiAgent(makeAgentConfig(SILENT_ALWAYS_SERVER))
    stubCredentials(agent)
    try {
      let spawnError: unknown = null
      try {
        await (agent as unknown as { spawnSubprocess(): Promise<void> }).spawnSubprocess()
      } catch (error) {
        spawnError = error
      }
      expect(spawnError).toBeInstanceOf(Error)
      // NO stuck child remains: the slot is empty after the failed fallback …
      expect((agent as unknown as { subprocess: unknown }).subprocess).toBeNull()
      // … its readline was closed and dropped (no stray line can reach
      // handleLine from the killed child anymore).
      expect((agent as unknown as { readline: unknown }).readline).toBeNull()
      // Exactly TWO children were started — the adopted one and ONE fallback;
      // no third respawn after the fallback failed its handshake too.
      expect(probeLines(probe).filter(msg => msg.type === 'init')).toHaveLength(2)
      // The wedged warm child was killed (the pre-existing behaviour).
      expect(isExited(warmChild!)).toBe(true)
    } finally {
      PiAgent.SUBPROCESS_INIT_TIMEOUT_MS = previousBound
      delete process.env.WARM_ADOPT_PROBE
      agent.destroy()
    }
  })

  it("an EMPTY pool spawns cold as usual and reports adopted:false", async () => {
    const diagStart = diagCursor()
    const agent = await spawnAndWait(makeAgentConfig(READY_SERVER))
    try {
      const subprocess = (agent as unknown as { subprocess: import('node:child_process').ChildProcess | null }).subprocess
      expect(subprocess).not.toBeNull()
      expect(warmAdoptedSince(diagStart)).toEqual([{ adopted: false, reason: 'no_warm_child' }])
    } finally {
      agent.destroy()
    }
  })
})
