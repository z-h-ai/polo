/**
 * POO-450 (U13): the renderer Worker wrapper for the three-way merge — files
 * over 256KB merge OFF the main thread (Plan: >256KB 合并走渲染层 Worker).
 * The pure algorithm lives in @polo-ai/shared/utils/merge-three-way (loaded
 * inside the worker module); this client falls back to the synchronous call
 * when Workers are unavailable (tests, degraded environments).
 */

// subpath import: the utils barrel drags node:fs into the renderer graph
// (vite browser-externalizes it — see merge-three-way.worker.ts).
import { mergeThreeWay } from '@polo-ai/shared/utils/merge-three-way'
import type { MergeThreeWayResult } from '@polo-ai/shared/utils'

export const MERGE_WORKER_THRESHOLD_BYTES = 256 * 1024

interface MergeRequest {
  kind: 'merge-three-way'
  id: number
  base: string
  mine: string
  theirs: string
}

interface MergeResponse {
  id: number
  result: MergeThreeWayResult
}

type MergeRunner = (base: string, mine: string, theirs: string) => Promise<MergeThreeWayResult>

let worker: Worker | null = null
let workerBroken = false
let seq = 0
const pending = new Map<number, (response: MergeResponse) => void>()

function ensureWorker(): Worker | null {
  if (workerBroken) return null
  if (worker) return worker
  try {
    worker = new Worker(new URL('./merge-three-way.worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = (event: MessageEvent<MergeResponse>) => {
      const resolve = pending.get(event.data.id)
      if (!resolve) return
      pending.delete(event.data.id)
      resolve(event.data)
    }
    worker.onerror = () => {
      // A broken worker must never wedge a merge — fail everything queued
      // and stop using the worker for the rest of the session.
      workerBroken = true
      worker = null
      for (const resolve of pending.values()) resolve({ id: -1, result: { status: 'not-mergeable' } })
      pending.clear()
    }
    return worker
  } catch {
    workerBroken = true
    return null
  }
}

function workerMerge(base: string, mine: string, theirs: string): Promise<MergeThreeWayResult> {
  return new Promise<MergeThreeWayResult>((resolve, reject) => {
    const active = ensureWorker()
    if (!active) {
      reject(new Error('merge worker unavailable'))
      return
    }
    const id = ++seq
    pending.set(id, (response) => {
      if (response.id !== id) {
        reject(new Error('merge worker failed'))
        return
      }
      resolve(response.result)
    })
    const request: MergeRequest = { kind: 'merge-three-way', id, base, mine, theirs }
    active.postMessage(request)
  })
}

let runnerForTests: MergeRunner | null = null

/** Swap the merge runner in tests (null restores the worker/sync default). */
export function setMergeRunnerForTests(runner: MergeRunner | null): void {
  runnerForTests = runner
}

/**
 * Merge on a Worker when the payload is large, synchronously otherwise
 * (and whenever the Worker path is unavailable).
 */
export async function runThreeWayMerge(base: string, mine: string, theirs: string): Promise<MergeThreeWayResult> {
  if (runnerForTests) return runnerForTests(base, mine, theirs)
  const payloadBytes = Buffer.byteLength(base, 'utf-8')
    + Buffer.byteLength(mine, 'utf-8')
    + Buffer.byteLength(theirs, 'utf-8')
  if (payloadBytes > MERGE_WORKER_THRESHOLD_BYTES) {
    try {
      return await workerMerge(base, mine, theirs)
    } catch {
      // Fall through to the synchronous merge — correctness over offload.
    }
  }
  return mergeThreeWay(base, mine, theirs)
}
