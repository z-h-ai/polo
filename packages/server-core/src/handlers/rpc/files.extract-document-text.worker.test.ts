/**
 * POO-318 — REAL worker_threads integration for `file:extract-document-text`.
 *
 * The closed-status behaviour suite
 * (files.extract-document-text.test.ts) runs against the in-process fake of
 * the `documentTextWorkerFactory` seam; THIS file keeps the REAL default
 * `create` (actual `worker_threads.Worker`) and only points `resolveScript`
 * at a fixture worker written to disk. It proves the three things a fake
 * cannot:
 *
 * 1. the request/reply protocol round-trips through a real thread
 *    (small text file → `ok` + correct body);
 * 2. WT-02 — budget expiry REALLY terminates: status `timeout`, the worker's
 *    `exit` event is observed, and the NEXT conversion still completes (the
 *    serial queue is not left wedged on a zombie thread);
 * 3. WT-01 — split in two (POO-629 final round):
 *    (a) MAIN-LOOP ISOLATION — while the worker burns its own loop in a
 *        SYNCHRONOUS busy-wait (the markitdown-js xlsx shape), a main-process
 *        probe keeps ticking in milliseconds — no multi-second stall. Runs on
 *        EVERY runtime (including non-interrupting ones) — this half never
 *        skips.
 *    (b) PREEMPTION — the budget kill REALLY breaks that synchronous burn.
 *        Whether terminate() can preempt it is bun-version behaviour, not
 *        machine speed, so a direct-Worker calibration probe (no runner)
 *        measures how long terminate() takes to resolve against a long burn,
 *        and the preemption half skips ONLY on empirically verified
 *        non-interrupting versions (bun 1.3.10, the CI-pinned one). Any OTHER
 *        version measuring non-interrupting FAILS the suite (tripwire) with
 *        the evidence line instead of skipping silently.
 *
 * The REAL 27MB+ xlsx measurement belongs to device-level e2e (main session),
 * not to this suite.
 *
 * CNB 校准注记（POO-628）：CNB linux runner（8c 容器）实测 terminate 往返
 * 2009/2011ms（run cnb-2bo-1kb41jlt4／cnb-olc-1kb3uqsm0）——现全平台
 * elapsed<3000 上限覆盖之（历史上曾短暂引入 darwin/linux 平台分支，合并
 * POO-629 重设计时静默丢弃；功能上 3000＞实测已够用）。
 *
 * Run per-file:
 * `bun test ./packages/server-core/src/handlers/rpc/files.extract-document-text.worker.test.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { EXTRACT_DOCUMENT_TEXT_LIMITS, documentTextWorkerFactory } from './files'

// Register the handlers under test (same harness as the behaviour suite).
const routes = new Map<string, (ctx: unknown, ...args: unknown[]) => Promise<unknown>>()
const fakeServer = { handle: (channel: string, handler: (ctx: unknown, ...args: unknown[]) => Promise<unknown>) => { routes.set(channel, handler) } } as unknown as RpcServer
const fakeDeps = {
  platform: { logger: { debug() {}, info() {}, warn() {}, error() {} } },
} as unknown as HandlerDeps

const { registerFilesHandlers } = await import('./files')
registerFilesHandlers(fakeServer, fakeDeps)
const handler = routes.get(RPC_CHANNELS.file.EXTRACT_DOCUMENT_TEXT)!
if (!handler) throw new Error('extractDocumentText handler not registered')

const ctx = { workspaceId: undefined, webContentsId: undefined }
const extract = (path: string) => handler(ctx, path) as Promise<{ status: string; text?: string; truncated?: boolean }>

// validateFilePath containment: use the REAL home spelling (the behaviour
// suite's 修复批五 pattern) so a symlinked macOS $TMPDIR is not rejected.
const dir = join(realpathSync.native(homedir()), `poo318-test-worker-${process.pid}-${Date.now()}`)

/**
 * The fixture worker — real JavaScript, real thread, real module registry.
 * Behaviours are keyed by the file's BASENAME (the protocol carries only the
 * path; the main process has already validated it):
 * - `hang-forever-*`    → never replies (the budget must terminate it);
 * - `busy-wait-probe-*` → SYNCHRONOUS 1 s burn, then a late reply — feeds the
 *                         WT-01a main-loop isolation half only;
 * - `busy-wait-*`       → SYNCHRONOUS busy loop (~10 s, the xlsx parse
 *                         shape), then a late reply that settle() ignores
 *                         once settled (document-text-runner.ts:147);
 * - anything else       → reads the file and replies `{ ok: true, text }`.
 */
const FIXTURE_WORKER = `const { parentPort } = require('node:worker_threads')
const { readFile } = require('node:fs/promises')
parentPort.on('message', (request) => {
  const base = String(request.path).split(/[\\\\/]/).pop() || ''
  if (base.startsWith('hang-forever')) return
  if (base.startsWith('busy-wait-probe')) {
    const end = Date.now() + 1000
    while (Date.now() < end) { /* sync burn, worker loop only */ }
    parentPort.postMessage({ ok: true, text: 'probe late reply' })
    return
  }
  if (base.startsWith('busy-wait')) {
    // 10 s (POO-629): long enough that WT-01b's elapsed < 3000 bound can only
    // be met by the budget kill preempting the burn — a burn running to its
    // natural end can no longer slip under the bound (that was the failure
    // with the old 2 s burn + a 3000 ms bound, on buns whose terminate()
    // cannot break a synchronous loop).
    const end = Date.now() + 10000
    while (Date.now() < end) { /* sync burn, worker loop only */ }
    parentPort.postMessage({ ok: true, text: 'late reply' })
    return
  }
  readFile(request.path, 'utf8').then(
    (text) => parentPort.postMessage({ ok: true, text }),
    (error) => parentPort.postMessage({ ok: false, message: error instanceof Error ? error.message : String(error) }),
  )
})
`

// The REAL default factory pieces this suite must restore after every test.
const realCreate = documentTextWorkerFactory.create
const realResolveScript = documentTextWorkerFactory.resolveScript
const realTimeoutMs = EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs

// exit events observed for every worker the handler created in the current
// test — the observable proof that terminate() really ended the thread
// (WT-02). The exit CODE is runtime-specific (bun: 0, node: 1 for a
// terminated worker), so the tests pin the observation + timing, not the code.
let workerExitCodes: number[] = []

beforeEach(() => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'fixture-document-text-worker.cjs'), FIXTURE_WORKER)
  workerExitCodes = []
  EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs = 20_000
  documentTextWorkerFactory.resolveScript = () => join(dir, 'fixture-document-text-worker.cjs')
  // Keep the REAL create (a real worker_threads.Worker) and attach an exit
  // probe alongside the handler's own listeners.
  documentTextWorkerFactory.create = (workerScript: string) => {
    const worker = realCreate(workerScript)
    worker.on('exit', (exitCode: number) => { workerExitCodes.push(exitCode) })
    return worker
  }
})

afterEach(() => {
  documentTextWorkerFactory.create = realCreate
  documentTextWorkerFactory.resolveScript = realResolveScript
  EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs = realTimeoutMs
  rmSync(dir, { recursive: true, force: true })
})

// ── POO-629 final-round self-calibration (direct Worker, no runner) ──────────
// Whether terminate() can preempt a SYNCHRONOUS busy-wait is bun-version
// behaviour, not machine speed (measured 2026-12-30, darwin-arm64): bun 1.3.14
// and the OFFICIAL 1.4.5 interrupt the burn (1.4.5's kill resolves slower,
// 158-298 ms, but it interrupts), while bun 1.3.10 — the CI-pinned version —
// does not: the worker burns to its own loop's end, terminate resolves only
// at burn end, and the status still lands on `timeout` because settle() is
// one-shot (a late reply is ignored, document-text-runner.ts:147).
//
// The previous probe classified this from a runner-driven 1 s burn with a
// 150 ms budget and a 500 ms halfway threshold; its margin was thinner than
// the measurement noise (under 3× load an interrupting bun measured
// elapsed=503-545 ms; a cold 1.3.10 measured 405 ms) — the classifier itself
// was the flake, and a misclassification printed "terminate() cannot break"
// as fact with no tripwire. This probe measures the kill DIRECTLY instead: a
// dedicated worker posts a "burn started" marker and then burns for
// CALIBRATION_BURN_MS; we call terminate() the moment the marker arrives and
// measure how long terminate() takes to RESOLVE. On an interrupting runtime
// that is the kill latency (ms to a few hundred ms, even loaded); on a
// non-interrupting one the worker must finish its remaining burn first
// (≈ the full 10 s). KILL_RESOLVES_WITHIN_MS separates the outcomes with a
// margin ≥ the 2700 ms tolerance of WT-01b's own bound — no plausible load
// factor closes it. maxGap is deliberately NOT part of the criterion: the
// burn runs on the WORKER's loop, so the main loop never stalls even on
// 1.3.10 (measured maxMainGap=7 ms) — a main-loop gap bound cannot classify
// and would only be a fail-open input.
//
// Tripwire: skipping is allowed ONLY for the empirically verified
// non-interrupting list below. Any other version measuring non-interrupting
// makes WT-01b FAIL with the evidence line (printed for BOTH outcomes so a
// slow-machine red has numbers to compare against) instead of silently
// skipping.
const CALIBRATION_BURN_MS = 10_000
const KILL_RESOLVES_WITHIN_MS = 5_000
const NON_INTERRUPT_KNOWN_VERSIONS = ['1.3.10'] // measured non-interrupting (CI-pinned; darwin + linux CI)
const CALIBRATION_WORKER = `const { parentPort } = require('node:worker_threads')
parentPort.on('message', () => {
  parentPort.postMessage({ started: true })
  const end = Date.now() + ${CALIBRATION_BURN_MS}
  while (Date.now() < end) { /* sync burn, worker loop only */ }
})
`
const CALIBRATION = await (async (): Promise<{ interrupts: boolean; evidence: string }> => {
  mkdirSync(dir, { recursive: true })
  // Own script file: the shared fixture carries no "started" marker (a marker
  // message through the runner would settle it 'failed'), and this probe must
  // not ride the runner or touch its seams at all.
  const script = join(dir, `fixture-calibration-worker-${process.pid}.cjs`)
  writeFileSync(script, CALIBRATION_WORKER)
  const worker = realCreate(script)
  try {
    // Wait for the marker (the burn has begun), bounded so a wedged worker
    // fails the suite loudly at load instead of hanging it forever.
    await new Promise<void>((resolve, reject) => {
      const bound = setTimeout(
        () => reject(new Error(`calibration worker never started its burn (bun ${Bun.version})`)),
        CALIBRATION_BURN_MS,
      )
      worker.on('error', (error) => {
        clearTimeout(bound)
        reject(error instanceof Error ? error : new Error(String(error)))
      })
      worker.on('message', (reply) => {
        if ((reply as { started?: boolean } | null | undefined)?.started === true) {
          clearTimeout(bound)
          resolve()
        }
      })
      // Kick the burn: the worker posts the marker only once a request
      // arrives (listeners are registered above, so nothing is missed).
      worker.postMessage({ path: join(dir, 'calibration.txt') })
    })
    const startedAt = Date.now()
    // Race the resolve against a cap so a runtime that NEVER resolves
    // terminate() on a busy loop is classified non-interrupting (fail loud,
    // tripwire below) instead of hanging module load until the job timeout.
    let capTimer: ReturnType<typeof setTimeout> | undefined
    const resolvedInMs = await Promise.race([
      worker.terminate().then(() => Date.now() - startedAt),
      new Promise<number>((resolve) => {
        capTimer = setTimeout(() => resolve(-1), CALIBRATION_BURN_MS + 5_000)
      }),
    ]).finally(() => clearTimeout(capTimer))
    const interrupts = resolvedInMs >= 0 && resolvedInMs < KILL_RESOLVES_WITHIN_MS
    const measured =
      resolvedInMs >= 0
        ? `terminate-resolved=${resolvedInMs}ms`
        : `terminate-did-not-resolve-within=${CALIBRATION_BURN_MS + 5_000}ms`
    return {
      interrupts,
      evidence: `bun ${Bun.version}: burn=${CALIBRATION_BURN_MS}ms ${measured} threshold=${KILL_RESOLVES_WITHIN_MS}ms`,
    }
  } finally {
    // No-op after the happy path (already terminated); only a cleanup for the
    // bounded-failure paths. Never awaited: if terminate cannot resolve, this
    // must not hang the load either — the process exit reaps the thread.
    void worker.terminate().catch(() => {})
  }
})()
const knownNonInterrupt = NON_INTERRUPT_KNOWN_VERSIONS.some(
  (v) => Bun.version === v || Bun.version.startsWith(`${v}.`),
)
// Evidence line for BOTH outcomes: when WT-01b goes red on a slow machine the
// numbers to compare against are already on stdout.
console.log(
  `[POO-629] WT-01 calibration: ${CALIBRATION.evidence} → terminate ` +
    (CALIBRATION.interrupts
      ? 'measured interrupting — WT-01b preemption assertions run'
      : knownNonInterrupt
        ? `measured NON-interrupting (known list: ${NON_INTERRUPT_KNOWN_VERSIONS.join(', ')}) — WT-01b preemption half skips, isolation half still runs`
        : `measured NON-interrupting and NOT on the known list — WT-01b preemption half FAILS (tripwire)`),
)
if (!CALIBRATION.interrupts && knownNonInterrupt) {
  console.log(
    `[POO-629] WT-01b preemption half skipped on bun ${Bun.version}: measured non-interrupting ` +
      `(${CALIBRATION.evidence}) — an empirically verified non-interrupting release (CI-pinned), ` +
      `NOT a silent pass: the WT-01a isolation half still runs. Re-pin when CI's bun interrupts again.`,
  )
}

describe('file:extract-document-text on a REAL worker thread', () => {
  it('round-trips a small text file through the real worker (ok + correct body)', async () => {
    const path = join(dir, '说明.txt')
    writeFileSync(path, 'worker 正文内容')
    const result = await extract(path)
    expect(result.status).toBe('ok')
    expect(result.text).toBe('worker 正文内容')
    expect(result.truncated).toBe(false)
    // A clean finish also ends the one-shot worker — its exit event lands
    // before the handler resolves (settle awaits terminate). The CODE is a
    // race between terminate and the worker's own natural exit (0 or 1) —
    // only the observation itself is deterministic here.
    expect(workerExitCodes.length).toBe(1)
  })

  it('WT-02: a hung worker hits the budget, is REALLY terminated, and the next conversion still completes', async () => {
    const hung = join(dir, 'hang-forever.docx')
    writeFileSync(hung, 'bytes')
    EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs = 300

    const startedAt = Date.now()
    const result = await extract(hung)
    const elapsed = Date.now() - startedAt
    expect(result.status).toBe('timeout')
    // terminate() genuinely killed the thread: this fixture worker NEVER
    // exits on its own (its parentPort listener keeps the loop alive), so an
    // observed 'exit' event at all — arriving inside the budget window, not
    // minutes later — can only come from the handler's terminate(). (Bun
    // reports 0 for a terminated worker where Node reports 1, so the CODE is
    // not the cross-runtime proof; the event inside the budget window is.)
    expect(workerExitCodes.length).toBe(1)
    expect(elapsed).toBeLessThan(1500)

    // The serial queue recovered: the follow-up conversion runs to completion
    // on a fresh worker — nothing in the main process stayed occupied (WT-02).
    const next = join(dir, 'next.txt')
    writeFileSync(next, '队列已恢复')
    const followUp = await extract(next)
    expect(followUp.status).toBe('ok')
    expect(followUp.text).toBe('队列已恢复')
    expect(workerExitCodes.length).toBe(2)
  })

  // WT-01 split (POO-629 final round) — first half: MAIN-LOOP ISOLATION.
  // Never skips: on every runtime — including non-interrupting ones like CI's
  // 1.3.10 — a synchronous burn on the WORKER thread must leave the main loop
  // ticking in milliseconds. Short burn (the 1 s probe fixture), no kill
  // involved: the budget (20 s default) outlasts the burn, so the natural
  // reply settles it and `ok` itself proves the burn ran to its end.
  it('WT-01a: a worker-thread SYNCHRONOUS busy loop leaves the main loop ticking in milliseconds (every runtime)', async () => {
    const busy = join(dir, 'busy-wait-probe.txt')
    writeFileSync(busy, 'bytes')

    // Main-thread probe: 5 ms ticks; record the largest gap. If the busy loop
    // still ran on the main loop (pre-POO-318), the gap would span the whole
    // 1 s burn; on a worker it stays at timer resolution.
    let last = Date.now()
    let maxGap = 0
    const probe = setInterval(() => {
      const now = Date.now()
      maxGap = Math.max(maxGap, now - last)
      last = now
    }, 5)

    const startedAt = Date.now()
    let result: { status: string }
    try {
      result = await extract(busy)
    } finally {
      clearInterval(probe)
    }
    const elapsed = Date.now() - startedAt

    // Non-vacuous guard for the maxGap assertion: the burn really ran (the
    // burn is Date.now-based, so it takes its full second of wall clock even
    // on a slow machine — this is a floor, not a ceiling, and cannot flake).
    expect(elapsed).toBeGreaterThanOrEqual(800)
    // The burn completed inside the budget and the natural reply settled the
    // conversion — no kill was needed for this half.
    expect(result.status).toBe('ok')
    // No multi-second main-process stall (the in-process era guaranteed ≥2 s).
    expect(maxGap).toBeLessThan(1000)
  })

  // Second half: PREEMPTION, tripwire-guarded. skip is allowed ONLY on the
  // empirically verified non-interrupting list (bun 1.3.10 — CI-pinned —
  // measured 2026-12-30, POO-629); there the elapsed bound below is
  // unrunnable (terminate resolves only at the natural 10 s burn end). bun
  // 1.3.14 and the official darwin-arm64 1.4.5 measured interrupting (1.4.5's
  // kill resolves slower, 158-298 ms, but it interrupts) and run the
  // assertions. Any OTHER version measuring non-interrupting hits the
  // tripwire inside the body and goes RED with the evidence line — an
  // unlisted behaviour change is exactly what this suite must not skip over.
  it.skipIf(!CALIBRATION.interrupts && knownNonInterrupt)(
    'WT-01b: the budget kill preempts a SYNCHRONOUS busy loop and the main loop never stalls (tripwire-guarded)',
    async () => {
      if (!CALIBRATION.interrupts) {
        throw new Error(
          `WT-01b tripwire: bun ${Bun.version} measured NON-interrupting but is not on the ` +
            `verified skip list (${NON_INTERRUPT_KNOWN_VERSIONS.join(', ')}) — the bounds below cannot hold. ` +
            `Evidence: ${CALIBRATION.evidence}`,
        )
      }
      const busy = join(dir, 'busy-wait.txt')
      writeFileSync(busy, 'bytes')
      EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs = 300

      // Main-thread probe: 5 ms ticks; record the largest gap. If the busy loop
      // still ran on the main loop (pre-POO-318), the gap would span the whole
      // 10 s burn; on a worker it stays at timer resolution.
      let last = Date.now()
      let maxGap = 0
      const probe = setInterval(() => {
        const now = Date.now()
        maxGap = Math.max(maxGap, now - last)
        last = now
      }, 5)

      const startedAt = Date.now()
      let result: { status: string }
      try {
        result = await extract(busy)
      } finally {
        clearInterval(probe)
      }
      const elapsed = Date.now() - startedAt

      expect(result.status).toBe('timeout')
      // The budget kill preempted the burn: with a 10 s burn, `elapsed < 3000`
      // is only reachable via the 300 ms budget firing — a burn running to its
      // natural end takes 10× the bound. (The `timeout` status is one-shot:
      // settle() ignores any late reply once settled, document-text-runner.ts
      // :147.) This is the POO-629 redesign of the old `elapsed < 3000` bound
      // that a completed 2 s burn slipped straight through — the root cause
      // was bun-version terminate semantics, not machine speed.
      expect(elapsed).toBeLessThan(3000)
      // No multi-second main-process stall (the in-process era guaranteed ≥2 s).
      expect(maxGap).toBeLessThan(1000)
      // …and the kill was observed on the thread (the exit event fired during
      // the awaited terminate, i.e. long before the worker's natural 10 s end).
      expect(workerExitCodes.length).toBe(1)
    },
  )
})
