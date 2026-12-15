import type {
  ChatTransferFailureReason,
  ChatTransferProgressEvent,
  ChatTransferResultPayload,
} from '@polo-ai/session-tools-core'

import {
  createChatTransferProgressThrottle,
  streamFileSizeAndSha256,
  type ChatTransferItem,
  type ChatTransferJob,
} from './chat-transfer-registry'
import type { ChatTransferUploadOneResult } from './service'

/**
 * POO-332 T1 — the internal upload orchestration's serial executor.
 *
 * ONE job = ONE pass over its items, strictly serial (D5). Per item:
 * missing sha256 is computed chunked+async first (the create grant binds the
 * checksum), then grant → streaming PUT (progress + abort) → complete — the
 * permission gate re-runs inside the service call per file. Cancellation is
 * cooperative: the abort signal stops the in-flight request, every remaining
 * item lands `cancelled`, and the job goes terminal.
 *
 * Progress rides `chat_transfer_progress` (session event, transient): one
 * forced emission per status transition plus throttled byte ticks (≥300 ms,
 * D5), at most 200 non-terminal or failed rows per event.
 */

/** The hooks the facade binds — the executor never touches RPC or admin. */
export interface ChatTransferRunHooks {
  /** The invoking tool call — the renderer keys its row snapshot by it. */
  toolUseId: string
  /** One upload — already closed over the authorized service call. */
  uploadOne: (
    item: ChatTransferItem,
    signal: AbortSignal,
    onProgress: (sentBytes: number, totalBytes: number) => void,
  ) => Promise<ChatTransferUploadOneResult>
  /** The session-event sink (facade seam → SessionManager event stream). */
  emitProgress: (event: ChatTransferProgressEvent) => void
  /**
   * POO-332 T4 (P5 mixed batches): item ids THIS pass may run. Absent = every
   * pending item. Items outside the pass stay in their current state — a
   * mixed batch's direct upload runs first while the awaiting-question items
   * keep `pending`, and the post-answer pass runs exactly the decided items.
   * Cancellation finalization also respects the scope (out-of-pass items are
   * never force-cancelled by a pass they were never part of).
   */
  onlyItemIds?: ReadonlySet<string>
}

const ROW_ORDER: Record<string, number> = {
  failed: 0,
  cancelled: 1,
  pending: 2,
  uploading: 3,
  done: 4,
  skipped: 5,
}

/** Terminal payload rows in D7 #8 order: 失败、未传/取消、进行中、已完成、跳过. */
function payloadRowsOf(items: readonly ChatTransferItem[], cap: number): { rows: ChatTransferResultPayload['rows']; truncated: boolean } {
  const ordered = [...items]
    .filter(item => item.status !== 'uploading')
    .sort((a, b) => (ROW_ORDER[a.status] ?? 9) - (ROW_ORDER[b.status] ?? 9) || a.name.localeCompare(b.name))
  const rows = ordered.slice(0, cap).map(item => ({
    n: item.name,
    ...(item.sizeBytes !== undefined ? { s: item.sizeBytes } : {}),
    t: item.status,
    ...(item.reason ? { r: item.reason } : {}),
    ...(item.assetId ? { a: item.assetId } : {}),
    ...(item.version !== undefined ? { av: item.version } : {}),
  }))
  return { rows, truncated: ordered.length > rows.length }
}

/** The live progress snapshot: counts + the at-most-200 non-terminal/failed rows. */
export function progressEventOf(
  job: ChatTransferJob,
  status: ChatTransferProgressEvent['status'],
  isTerminal: boolean,
): ChatTransferProgressEvent {
  const counts = { total: 0, done: 0, failed: 0, skipped: 0 }
  const liveRows: ChatTransferProgressEvent['rows'] = []
  for (const item of job.items) {
    counts.total += 1
    if (item.status === 'done') counts.done += 1
    else if (item.status === 'failed') counts.failed += 1
    else if (item.status === 'skipped') counts.skipped += 1
    const rowLive = item.status === 'pending' || item.status === 'uploading' || item.status === 'failed'
    if (rowLive && liveRows.length < 200) {
      liveRows.push({
        n: item.name,
        ...(item.sizeBytes !== undefined ? { s: item.sizeBytes } : {}),
        t: item.status,
        ...(item.reason ? { r: item.reason } : {}),
        // POO-332 T5: live byte ticks drive the expanded list's per-row
        // percentage; only an actively streaming row carries them.
        ...(item.status === 'uploading' && item.sentBytes !== undefined ? { b: item.sentBytes } : {}),
      })
    }
  }
  return {
    type: 'chat_transfer_progress',
    sessionId: job.sessionId,
    jobId: job.jobId,
    ...(job.transferId ? { transferId: job.transferId } : {}),
    toolUseId: job.toolUseId ?? '',
    status,
    total: counts.total,
    done: counts.done,
    failed: counts.failed,
    skipped: counts.skipped,
    ...(liveRows.length > 0 ? { rows: liveRows } : {}),
    isTerminal,
  }
}

/** Terminal status of a finished pass (cancel wins over the counts). */
export function terminalStatusOf(job: ChatTransferJob): 'done' | 'partial' | 'failed' | 'cancelled' {
  if (job.cancelRequested) return 'cancelled'
  let done = 0
  let failed = 0
  for (const item of job.items) {
    if (item.status === 'done') done += 1
    if (item.status === 'failed') failed += 1
  }
  if (done === 0 && failed > 0) return 'failed'
  if (failed > 0) return 'partial'
  return 'done'
}

/**
 * POO-373 F2: the terminal status a job lands with when the executor is NOT
 * the one finishing it — the question was cancelled and its undecided items
 * were marked out-of-band (any already-uploaded P5 direct item makes the
 * settled job partial, otherwise it is simply cancelled). Deliberately NOT
 * {@link terminalStatusOf}: that one answers `done` for a pass with no
 * failures, which a CANCELLED question never is.
 */
export function settledJobTerminalStatus(job: ChatTransferJob): 'partial' | 'cancelled' {
  return job.items.some(item => item.status === 'done') ? 'partial' : 'cancelled'
}

/**
 * POO-373 (追加3) — the low-level settle: flips the job terminal with the
 * GIVEN status. Callers own the semantics (the facade's empty-manifest
 * branch uses the snapshot's own {@link terminalStatusOf}; abandonment uses
 * {@link settledJobTerminalStatus}). No events, no item changes.
 */
export function settleChatTransferJob(job: ChatTransferJob, status: 'done' | 'partial' | 'failed' | 'cancelled'): void {
  job.state = 'terminal'
  job.terminalStatus = status
}

/**
 * POO-373 (追加3) — the job's holder exits WITHOUT an executor pass: nobody
 * will ever settle the in-flight items or land the terminal state, and the
 * job would hold the per-session upload mutex until its 24h registry TTL
 * (release-verify F2, second trigger: a failed upload locks the session the
 * same way). Aborts the controller and cancels every UNSETTLED item —
 * `pending` AND `uploading`, because there is no executor left to finish an
 * in-flight item — then lands the job terminal via
 * {@link settledJobTerminalStatus} (any already-uploaded item → partial,
 * else cancelled). Synchronous, idempotent, emits nothing: an
 * already-terminal job is returned untouched. Deliberately different from
 * `cancelUndecidedUploadItems` (the "question was cancelled" semantics,
 * which leaves in-flight items to their executor): this is the "holder
 * gave up" semantics.
 */
export function abandonChatTransferJob(job: ChatTransferJob): void {
  if (job.state === 'terminal') return
  job.cancelRequested = true
  job.controller.abort()
  for (const item of job.items) {
    if (item.status === 'pending' || item.status === 'uploading') {
      item.status = 'cancelled'
      item.reason = undefined
      item.sentBytes = undefined
    }
  }
  settleChatTransferJob(job, settledJobTerminalStatus(job))
}

/** Builds the terminal CHAT_TRANSFER_RESULT_V1 payload for a job. */
export function buildUploadResultPayload(
  job: ChatTransferJob,
  options: { choice?: string; maxRows?: number } = {},
): ChatTransferResultPayload {
  const status = terminalStatusOf(job)
  const counts = { total: 0, done: 0, failed: 0, skipped: 0 }
  let retryable = false
  for (const item of job.items) {
    counts.total += 1
    if (item.status === 'done') counts.done += 1
    else if (item.status === 'failed') { counts.failed += 1; retryable = true }
    else if (item.status === 'skipped') counts.skipped += 1
  }
  const { rows, truncated } = payloadRowsOf(job.items, options.maxRows ?? 200)
  return {
    v: 1,
    transferId: job.transferId ?? job.jobId,
    kind: 'upload',
    status,
    ...(options.choice ? { choice: options.choice } : {}),
    total: counts.total,
    done: counts.done,
    failed: counts.failed,
    skipped: counts.skipped,
    retryable,
    rows,
    ...(truncated ? { truncated: true } : {}),
  }
}

/** The model-facing first line for a terminal upload snapshot (D8 — honest, never "Error:"-led). */
export function uploadResultFirstLine(payload: ChatTransferResultPayload): string {
  if (payload.status === 'done') {
    return `已把 ${payload.done} 个文件传入项目文件库${payload.skipped ? `，另有 ${payload.skipped} 个按规则跳过` : ''}。请如实转述结果；不要自动重试。`
  }
  if (payload.status === 'partial') {
    return `上传完成了一部分：成功 ${payload.done} 个，失败 ${payload.failed} 个${payload.skipped ? `，跳过 ${payload.skipped} 个` : ''}。请把每一项的结果如实告诉用户；不要自动重试。`
  }
  if (payload.status === 'cancelled') {
    return `上传已取消：完成 ${payload.done} 个，未再继续。请如实告诉用户。`
  }
  return `这次上传没有成功（失败 ${payload.failed} 个）。请把原因如实告诉用户；不要自动重试。`
}

/** Maps an upload failure onto the row reason vocabulary (fixed words only, D8). */
function reasonOf(result: ChatTransferUploadOneResult, cancelRequested: boolean | undefined): ChatTransferFailureReason | undefined {
  if (result.ok) return undefined
  if (result.cancelled || cancelRequested) return undefined
  return result.reason
}

/**
 * Runs ONE serial pass over the job's pending items. Marks the job terminal
 * at the end and emits the final forced (terminal) progress event. Returns
 * the terminal status. Retry passes call this again after
 * beginChatTransferRetry reset the failed rows — done/skipped/cancelled rows
 * are never re-run.
 */
export async function runChatTransferJob(job: ChatTransferJob, hooks: ChatTransferRunHooks): Promise<'done' | 'partial' | 'failed' | 'cancelled'> {
  // The throttle drives WHEN a non-forced snapshot flies; every snapshot is
  // rebuilt from the live job (fresh counts and rows). Status transitions and
  // the terminal event are forced (immediate).
  const throttle = createChatTransferProgressThrottle(() => {
    hooks.emitProgress(progressEventOf(job, job.cancelRequested ? 'cancelled' : 'executing', false))
  })

  job.state = 'running'
  // D7 #5: the progress rows key on the invoking tool call — the executor
  // records the hook-supplied toolUseId on the job (empty until the app-
  // question landing wires the real id through).
  if (hooks.toolUseId) job.toolUseId = hooks.toolUseId
  const inPass = (item: ChatTransferItem): boolean =>
    !hooks.onlyItemIds || hooks.onlyItemIds.has(item.id)
  // POO-373 (增量复审 P3-2): true when the try body reached its own closing
  // sequence — the finally can then tell a NORMAL exit (keep the existing
  // terminalStatusOf wording) from an EXCEPTION exit (no executor left
  // behind, so the honest wording is settledJobTerminalStatus: any
  // already-uploaded item makes it partial, otherwise cancelled).
  let completed = false
  try {
    hooks.emitProgress(progressEventOf(job, 'executing', false))
    for (const item of job.items) {
      if (job.cancelRequested) break
      if (item.status !== 'pending') continue
      // P5 mixed batches: items awaiting their question are OUT of this pass —
      // they keep `pending` and ride the awaiting snapshot untouched.
      if (!inPass(item)) continue
      item.status = 'uploading'
      item.sentBytes = 0
      hooks.emitProgress(progressEventOf(job, 'executing', false))
      try {
        if (!item.sha256) {
          const hashed = await streamFileSizeAndSha256(item.sourcePath, { signal: job.controller.signal })
          item.sha256 = hashed.sha256
          item.sizeBytes = hashed.size
        }
        const result = await hooks.uploadOne(item, job.controller.signal, (sent) => {
          // Byte ticks ride the ≥300 ms throttle (D5); transitions stay forced.
          item.sentBytes = sent
          throttle.maybeEmit(false)
        })
        if (result.ok) {
          item.status = 'done'
          item.assetId = result.assetId
          item.version = result.version
          item.sentBytes = undefined
        } else if (result.cancelled || job.cancelRequested) {
          item.status = 'cancelled'
          item.sentBytes = undefined
        } else {
          item.status = 'failed'
          item.reason = reasonOf(result, job.cancelRequested) ?? 'unknown'
          item.sentBytes = undefined
        }
      } catch (error) {
        const code = (error as { code?: unknown }).code
        if (code === 'aborted' || job.cancelRequested) {
          item.status = 'cancelled'
          item.sentBytes = undefined
        } else {
          item.status = 'failed'
          item.reason = 'service_unavailable'
          item.sentBytes = undefined
        }
      }
      hooks.emitProgress(progressEventOf(job, job.cancelRequested ? 'cancelled' : 'executing', false))
    }
    // Normal exit: the closing sequence below keeps the terminalStatusOf
    // wording (an EXCEPTION exit reads settledJobTerminalStatus instead).
    completed = true
  } finally {
    // POO-373 (追加3, executor fallback + 增量复审 P3-2): the closing
    // section MUST run under ANY exception — an early exit (e.g. a throwing
    // progress observer) used to leave the job `running` forever, holding
    // the per-session upload mutex until the 24h TTL. The completed flag
    // tells a NORMAL exit (keep the existing terminalStatusOf wording: a
    // fully skipped pass reads `done`, matching its payload) from an
    // EXCEPTION exit (no executor is left behind, so the honest wording is
    // settledJobTerminalStatus — the old shape answered `done` with every
    // row cancelled and pushed an isTerminal done:0 frame).
    // Cancellation finalizes everything THIS pass took on that never ran —
    // out-of-scope (awaiting-question) items are left exactly as they were.
    for (const item of job.items) {
      if (!inPass(item)) continue
      if (item.status === 'pending' || item.status === 'uploading') {
        item.status = 'cancelled'
        item.reason = undefined
        item.sentBytes = undefined
      }
    }
    const terminal = completed ? terminalStatusOf(job) : settledJobTerminalStatus(job)
    settleChatTransferJob(job, terminal)
    hooks.emitProgress(progressEventOf(job, terminal === 'cancelled' ? 'cancelled' : terminal, true))
  }
  return job.terminalStatus as 'done' | 'partial' | 'failed' | 'cancelled'
}
