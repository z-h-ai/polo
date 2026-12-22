/**
 * POO-450 (U6, mechanism 6): the courtesy (deferred) queue for `edit_file_at`.
 *
 * When the tool's write hits a conflict (someone else is editing — the lease
 * 409 / rev-conflict result), the tool returns `deferred(heldBy, retryAt)`
 * and the edit lands HERE: an in-memory queue that retries every 60 seconds,
 * for at most 2 hours, then gives up.
 *
 * Memory-state ONLY (plan decision): a restart drops the queue — the
 * conversation still holds the assistant's deferred answer, so the user is
 * never silently left hanging without a trace; they can simply ask again.
 *
 * Every retry RE-RUNS the U4/U2 dispatcher (拉最新 revision 后重跑
 * applyEdits): by then the other holder's lease has expired, the read picks
 * up the latest bytes and the anchor validation (先校验再改) decides which
 * places still match — the queue never replays a stale baseRev.
 *
 * Outcomes while queued:
 * - applied / partial → `file_edit_result` with `appliedAfterWait: true`;
 * - past the 2h window → `file_edit_result(failed, lease-timeout)`;
 * - a terminal refusal (blocked / refused) → `file_edit_result(failed)`
 *   with the reason and the entry is dropped (retrying cannot fix it);
 * - `nothing-to-do` (anchors gone after the other edit) → reported and
 *   dropped the same way.
 */

import type { FileEditOp } from '@polo-ai/shared/protocol'
import type { FileEditAtOutcome } from '@polo-ai/session-tools-core'

/** Retry cadence and total patience (plan mechanism 6). */
export const DEFERRED_FILE_EDIT_LIMITS = {
  retryIntervalMs: 60_000,
  maxWaitMs: 2 * 60 * 60 * 1000,
} as const

export interface DeferredFileEditEntry {
  id: string
  /** The session that asked (the event channel to answer on). */
  sessionId: string
  workspaceId: string
  /** Realpath of the target — the queue retries by REAL path. */
  realPath: string
  project?: { productSpaceId: string; projectId: string; assetId: string }
  edits: FileEditOp[]
  scope: 'selection' | 'rule'
  note?: string
  needsReply?: boolean
  forkOnWrite?: boolean
  /**
   * POO-450 review P1-6: the fork path the retry CLONED (set once, reused
   * by later ticks so repeated retries never stack extra copies). A
   * forkOnWrite entry is queued with the ORIGINAL path — the clone happens
   * at retry time, never an in-place edit of the original.
   */
  forkedPath?: string
  /** Correlation id carried onto the eventual result event. */
  toolUseId: string
  /** Who held the file when we deferred (best effort — may be absent). */
  heldBy?: string
  queuedAt: number
  lastAttemptAt?: number
}

/**
 * The host-provided retry bridge. `retry` re-runs the applyEdits dispatch
 * WITHOUT a baseRev (the lease-expiry success path); `emit` fans the outcome
 * out as the transient `file_edit_result` session event. Both are owned by
 * the session layer (sessions/file-edit-grant.ts) — this module stays
 * free of SessionManager imports.
 */
export interface DeferredFileEditRunner {
  retry(entry: DeferredFileEditEntry): Promise<FileEditAtOutcome>
  emit(entry: DeferredFileEditEntry, outcome: FileEditAtOutcome & { appliedAfterWait?: boolean }): void
}

/** Module-level in-memory state (process-local; a restart drops it). */
const queue = new Map<string, DeferredFileEditEntry>()
let seq = 0

function nextId(): string {
  seq = (seq + 1) % 1_000_000
  return `dfe-${Date.now().toString(36)}-${seq.toString(36)}`
}

export function enqueueDeferredFileEdit(
  input: Omit<DeferredFileEditEntry, 'id' | 'queuedAt'> & { queuedAt?: number },
): DeferredFileEditEntry {
  const entry: DeferredFileEditEntry = {
    ...input,
    id: nextId(),
    queuedAt: input.queuedAt ?? Date.now(),
  }
  queue.set(entry.id, entry)
  return entry
}

export function listDeferredFileEdits(): readonly DeferredFileEditEntry[] {
  return [...queue.values()]
}

export function deferredFileEditQueueSize(): number {
  return queue.size
}

/** Test isolation seam (the queue is module-level by design). */
export function resetDeferredFileEditQueueForTests(): void {
  queue.clear()
  seq = 0
}

function remove(id: string): void {
  queue.delete(id)
}

/**
 * One queue tick — process every entry whose retry is due. Returns the
 * number of entries still queued after the pass. Exported for the clock
 * seam: tests drive ticks directly with a fake `now` and never wait 60s.
 */
export async function pollDeferredFileEdits(
  runner: DeferredFileEditRunner,
  options: { now?: number; intervalMs?: number; maxWaitMs?: number } = {},
): Promise<number> {
  const now = options.now ?? Date.now()
  const intervalMs = options.intervalMs ?? DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs
  const maxWaitMs = options.maxWaitMs ?? DEFERRED_FILE_EDIT_LIMITS.maxWaitMs

  for (const entry of [...queue.values()]) {
    // A due entry: never attempted, or its backoff has elapsed.
    if (entry.lastAttemptAt !== undefined && now - entry.lastAttemptAt < intervalMs) continue

    // Patience window: past 2h since queueing — give up with the
    // lease-timeout failure the plan prescribes.
    if (now - entry.queuedAt >= maxWaitMs) {
      remove(entry.id)
      runner.emit(entry, { status: 'failed', reason: 'lease-timeout' })
      continue
    }

    entry.lastAttemptAt = now
    let outcome: FileEditAtOutcome
    try {
      outcome = await runner.retry(entry)
    } catch {
      // A throwing runner (engine crash, transient python cold start) is
      // RETRIED on the next tick until patience runs out — the emit path
      // must stay the only outcome publisher.
      continue
    }

    if (outcome.status === 'applied' || outcome.status === 'partial') {
      remove(entry.id)
      runner.emit(entry, { ...outcome, appliedAfterWait: true })
      continue
    }
    if (outcome.status === 'nothing-to-do') {
      // The other edit removed the anchors — the courtesy edit is moot.
      remove(entry.id)
      runner.emit(entry, { ...outcome, appliedAfterWait: true })
      continue
    }
    if (outcome.status === 'blocked' || outcome.status === 'failed') {
      // Terminal under retry (file deleted, out of scope, engine refuses
      // deterministically): stop burning the window, report honestly.
      remove(entry.id)
      runner.emit(entry, outcome)
      continue
    }
    // conflict / deferred: keep queued for the next tick (within patience).
  }
  return queue.size
}

/* ------------------------------------------------------------------ */
/* the real timer                                                      */
/* ------------------------------------------------------------------ */

let timer: ReturnType<typeof setInterval> | null = null
let timerRunner: DeferredFileEditRunner | null = null

function clearTimer(): void {
  if (timer !== null) {
    clearInterval(timer)
    timer = null
    timerRunner = null
  }
}

/**
 * Start the module-level 60s retry loop. Idempotent for the SAME runner;
 * a DIFFERENT runner (a fresh SessionManager after the old one was torn
 * down — review P3) REPLACES the loop, so the stale closure can no longer
 * hold — or answer on — a dead manager. The interval is unref'd so it never
 * keeps the process alive by itself. The returned stopper truly clears the
 * interval and lets a later `start` run again.
 */
export function startDeferredFileEditQueue(runner: DeferredFileEditRunner): () => void {
  if (timer !== null) {
    if (timerRunner === runner) return stopCurrentLoop
    clearTimer()
  }
  timerRunner = runner
  timer = setInterval(() => {
    void pollDeferredFileEdits(runner).catch(() => {
      /* the tick already funnels errors through the runner */
    })
  }, DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs)
  timer.unref?.()

  let stopped = false
  function stopCurrentLoop(): void {
    if (stopped) return
    stopped = true
    clearTimer()
  }
  return stopCurrentLoop
}

/** POO-450 review P3: stop the module-level loop (manager teardown seam). */
export function stopDeferredFileEditQueue(): void {
  clearTimer()
}

/** Test seam: stop the module-level loop. */
export function stopDeferredFileEditQueueForTests(): void {
  clearTimer()
}
