/**
 * POO-318 / POO-376 — the SHARED document-text conversion runner.
 *
 * Extracted verbatim from `./files.ts` (POO-376) so the SECOND consumer — the
 * project file line tools' facade (`project-context/line-text.ts`) — can ride
 * the exact same pipeline instead of growing a diverging copy: one
 * worker-chunk resolution, one worker lifecycle, one process-wide serial
 * queue. The RPC channel (`files.ts`) re-exports the moved names, so its
 * tests and callers keep their import paths.
 *
 * Keep this file a LEAF module (same isolation contract as
 * `./document-text-worker.ts`): node built-ins and types only — importing
 * transport/sessions/diagnostics would drag the rest of server-core into
 * every importer of the runner.
 *
 * - the conversion runs inside a `worker_threads` worker against the chunk
 *   beside the bundled main (`document-text-worker.cjs`); markitdown-js'
 *   synchronous parse segments block the WORKER's loop, and a budget expiry
 *   ends in `worker.terminate()` — a REAL kill;
 * - there is deliberately NO in-process fallback: the point of POO-318 is to
 *   keep heavy parses off the main loop (a missing chunk converts nothing);
 * - ONE conversion at a time across the whole process (the queue below is
 *   shared by the RPC channel and the line tools).
 */

import { Worker } from 'node:worker_threads'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { ExtractDocumentTextResult } from '@polo-ai/shared/utils'
import type { HandlerDeps } from '../handler-deps'
// Type-only on purpose: the VALUE side of the worker entry (and its
// markitdown-js bundle) must stay out of the main bundle — the worker is a
// separately built chunk (POO-318).
import type { DocumentTextWorkerReply, DocumentTextWorkerRequest } from './document-text-worker'

/**
 * POO-304 (D8): bounds of document-text conversion — 100 MB in bytes
 * (decimal, rule 15's wording), a 20 s conversion budget, a 2 M character cap
 * on the returned body. Mutable bundle so the unit test can shrink the budget;
 * production always runs the values below.
 */
export const EXTRACT_DOCUMENT_TEXT_LIMITS = {
  maxBytes: 100_000_000,
  timeoutMs: 20_000,
  maxChars: 2_000_000,
}

/**
 * POO-318 — the worker chunk the electron main build emits NEXT to main.cjs
 * (`apps/electron/dist/document-text-worker.cjs`), so `__dirname` resolves it
 * identically in dev and in packaged apps (asar is disabled; electron-builder
 * ships the whole dist directory via its files rules).
 */
const DOCUMENT_TEXT_WORKER_CHUNK = 'document-text-worker.cjs'

/**
 * The minimal Worker surface the conversion runner uses — structural so the
 * unit tests can substitute an in-process fake for the real thread (the
 * narrow test seam: markitdown-js runs in the worker's OWN module registry,
 * where a `mock.module` in the test registry cannot reach it).
 */
export interface DocumentTextWorkerHandle {
  postMessage(message: DocumentTextWorkerRequest): void
  on(event: 'message', listener: (reply: DocumentTextWorkerReply) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'exit', listener: (exitCode: number) => void): unknown
  terminate(): Promise<number>
}

/**
 * POO-318 — the ONE place a document-text conversion worker comes into
 * existence. Production uses the real `worker_threads.Worker` against the
 * chunk beside the bundled main; tests replace `create` (in-process fake) and
 * `resolveScript` (fixture path). Both are mutable bundle properties on
 * purpose — the same pattern as EXTRACT_DOCUMENT_TEXT_LIMITS.
 */
export const documentTextWorkerFactory = {
  create: (workerScript: string): DocumentTextWorkerHandle => new Worker(workerScript),
  resolveScript: (): string => {
    // __dirname inside the BUNDLED main.cjs is the dist directory; under bun
    // test (source context) it is this source dir, where the chunk does not
    // exist — callers must inject a path through this seam.
    const candidate = join(__dirname, DOCUMENT_TEXT_WORKER_CHUNK)
    if (!existsSync(candidate)) {
      throw new Error(
        `document text worker chunk not found at ${candidate} — build the electron main bundle (bun run electron:build:main). Refusing to convert in-process (POO-318).`,
      )
    }
    return candidate
  },
}

/**
 * POO-413 review (M3): caller-opted failure diagnostics for LOCAL consumers.
 * The `file:extract-document-text` RPC channel must NEVER pass this (its
 * closed status set is the interface contract — the raw converter error never
 * crosses the wire); the office attachment conversion opts in.
 *
 * POO-413 review (N2) — what an opted-in reason is worth downstream: a
 * reason WITHOUT a path separator (the worker's error, the timeout wording,
 * a path-free converter message) survives into the diagnostic
 * `errorSummary` verbatim; markitdown's own no-converter failure carries the
 * file path (`Cannot convert <path>. No suitable converter found.`), so the
 * POO-255 pathless summary still scrubs that whole reason to `[omitted]`.
 */
export interface ConvertDocumentTextOptions {
  /** Attach the raw failure message to `failed` / `timeout` results. */
  includeFailureReason?: boolean
}

/**
 * POO-413 review (N4): the caller-opted failure-reason extension, LOCAL to
 * this runner on purpose. `ExtractDocumentTextResult` itself is the RPC wire
 * DTO (re-exported toward the renderer) and must stay closed — its contract
 * comment promises the raw error never crosses the wire, and only callers
 * that explicitly opt in via {@link ConvertDocumentTextOptions} ever see a
 * `reason`.
 */
export type LocalDocumentTextResult = ExtractDocumentTextResult & { reason?: string }

/**
 * POO-318 — one conversion on one one-shot worker, against the wall-clock
 * budget. Every outcome terminates the thread:
 * - reply `{ ok: true }` → the body is truncated to the char cap HERE (the
 *   single truncation decision; empty → 'unsupported');
 * - reply `{ ok: false }` → the raw converter error text goes to the log only
 *   → 'failed' (with `reason` attached when the caller opted in, M3);
 * - worker 'error' / abnormal 'exit' → 'failed' (opted-in `reason` likewise);
 * - budget expiry → `worker.terminate()` — a REAL kill (markitdown-js'
 *   synchronous xlsx parse cannot be interrupted by a timer in-process, but
 *   terminate() stops the worker's loop) → 'timeout'. `terminate()` resolves
 *   only after the worker's 'exit' event, so a settled result implies the
 *   thread is gone and the serial queue's next conversion starts clean.
 */
export function convertDocumentTextInWorker(
  workerScript: string,
  safePath: string,
  logger: HandlerDeps['platform']['logger'],
  options?: ConvertDocumentTextOptions,
): Promise<LocalDocumentTextResult> {
  return new Promise<LocalDocumentTextResult>((resolveResult) => {
    const worker = documentTextWorkerFactory.create(workerScript)
    let settled = false
    let budgetTimer: ReturnType<typeof setTimeout> | undefined

    const settle = (result: LocalDocumentTextResult): Promise<void> => {
      if (settled) return Promise.resolve()
      settled = true
      if (budgetTimer !== undefined) clearTimeout(budgetTimer)
      // One-shot lifecycle — the worker never answers twice. Await terminate
      // so the 'exit' event lands BEFORE the caller's promise resolves.
      return Promise.resolve(worker.terminate()).catch(() => {}).then(() => resolveResult(result))
    }

    // M3: the raw failure message rides the result ONLY for callers that
    // opted in — everyone else keeps the bare status.
    const reason = (message: string): { reason: string } | Record<string, never> =>
      options?.includeFailureReason ? { reason: message } : {}

    budgetTimer = setTimeout(
      () => void settle({ status: 'timeout', ...reason(`Conversion timed out after ${EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs} ms`) }),
      EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs,
    )

    worker.on('message', (reply) => {
      if (!reply || reply.ok !== true) {
        const message = reply && reply.ok === false ? reply.message : 'malformed worker reply'
        logger.error('extractDocumentText: worker conversion failed:', message)
        void settle({ status: 'failed', ...reason(message) })
        return
      }
      if (!reply.text) {
        void settle({ status: 'unsupported' })
        return
      }
      const truncated = reply.text.length > EXTRACT_DOCUMENT_TEXT_LIMITS.maxChars
      void settle({
        status: 'ok',
        text: truncated ? reply.text.slice(0, EXTRACT_DOCUMENT_TEXT_LIMITS.maxChars) : reply.text,
        truncated,
      })
    })
    worker.on('error', (error) => {
      logger.error('extractDocumentText: worker errored:', error instanceof Error ? error.message : error)
      void settle({ status: 'failed', ...reason(error instanceof Error ? error.message : String(error)) })
    })
    worker.on('exit', (exitCode) => {
      // Died without a reply and without the budget firing (crash / kill).
      if (!settled) {
        logger.error(`extractDocumentText: worker exited unexpectedly (code ${exitCode})`)
        void settle({ status: 'failed', ...reason(`worker exited unexpectedly (code ${exitCode})`) })
      }
    })

    worker.postMessage({ path: safePath })
  })
}

/**
 * ONE conversion at a time (U4 review P1) — kept from the pre-POO-318 shape.
 * What changed in POO-318: the conversion itself now runs on a
 * `worker_threads` worker, so the OLD honest limitation is GONE —
 * markitdown-js' synchronous parse segments (the xlsx branch's sync
 * `XLSX.readFile`, measured in the U4 review at ~3.45 s of main-loop stall
 * for a 27.84 MiB xlsx) now block the WORKER's loop, and the budget expires
 * into a real `worker.terminate()` instead of abandoning a hung async tail
 * while the main loop stayed wedged. The queue remains: concurrent
 * conversions never STACK, now on worker threads.
 *
 * POO-376: process-wide and SHARED — the project file line tools enqueue
 * through the same chain as the `file:extract-document-text` RPC channel, so
 * a tool-call conversion and a preview conversion can never run (or stack)
 * concurrently.
 */
let documentTextConversion: Promise<unknown> = Promise.resolve()
export function enqueueDocumentTextConversion<T>(task: () => Promise<T>): Promise<T> {
  // Whichever way the previous conversion settled, the next one starts fresh.
  const run = documentTextConversion.then(task, task)
  documentTextConversion = run.catch(() => undefined)
  return run
}
