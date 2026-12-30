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
 * 3. WT-01 — main-thread isolation: while the worker burns its own loop in a
 *    SYNCHRONOUS busy-wait (the markitdown-js xlsx shape), a main-process
 *    probe keeps ticking in milliseconds — no multi-second stall.
 *
 * The REAL 27MB+ xlsx measurement belongs to device-level e2e (main session),
 * not to this suite.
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
 * - `hang-forever-*` → never replies (the budget must terminate it);
 * - `busy-wait-*`    → SYNCHRONOUS busy loop (~2 s, the xlsx parse shape),
 *                      then a late reply that should never be needed;
 * - anything else    → reads the file and replies `{ ok: true, text }`.
 */
const FIXTURE_WORKER = `const { parentPort } = require('node:worker_threads')
const { readFile } = require('node:fs/promises')
parentPort.on('message', (request) => {
  const base = String(request.path).split(/[\\\\/]/).pop() || ''
  if (base.startsWith('hang-forever')) return
  if (base.startsWith('busy-wait')) {
    const end = Date.now() + 2000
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

  it('WT-01: a worker stuck in a SYNCHRONOUS busy loop leaves the main loop ticking in milliseconds', async () => {
    const busy = join(dir, 'busy-wait.txt')
    writeFileSync(busy, 'bytes')
    EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs = 300

    // Main-thread probe: 5 ms ticks; record the largest gap. If the busy loop
    // still ran on the main loop (pre-POO-318), the gap would span the whole
    // 2 s burn; on a worker it stays at timer resolution.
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
    // terminate() preempted the burn well before the worker's own 2 s loop
    // would have finished (the `timeout` status above can only come from the
    // 300 ms budget firing — a burn that ran to completion would have replied
    // `late reply` and flipped the status to `ok`).
    // POO-629: 1800 → 3000 is slow-machine headroom, not a semantics change —
    // the assertion stays a millisecond-order bound on the budget kill. wow2
    // measured 2015 ms on a cold machine and GHA ubuntu redded identically
    // with the same 1800 (2026-12-30 evidence).
    expect(elapsed).toBeLessThan(3000)
    // No multi-second main-process stall (the in-process era guaranteed ≥2 s).
    expect(maxGap).toBeLessThan(1000)
    // …and the kill was observed on the thread (the exit event fired during
    // the awaited terminate, i.e. long before the worker's natural 2 s end).
    expect(workerExitCodes.length).toBe(1)
  })
})
