/**
 * POO-450 (U7) test helper: a deterministic clock matching the registry's
 * `FileEditorClock` seam. Advance fires due timers in schedule order and
 * picks up timers armed DURING the advance (backoff chains).
 */

import type { FileEditorClock } from '../fileEditorRegistry'

interface ClockJob {
  at: number
  fn: () => void
}

export class ManualClock implements FileEditorClock {
  time = 0
  private seq = 0
  private jobs = new Map<number, ClockJob>()

  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq
    this.jobs.set(id, { at: this.time + ms, fn })
    return id
  }

  clearTimeout(handle: unknown): void {
    this.jobs.delete(handle as number)
  }

  now(): number {
    return this.time
  }

  /** Fire every job due within `ms`, earliest first, in insertion order. */
  advance(ms: number): void {
    const target = this.time + ms
    for (;;) {
      let nextId: number | null = null
      let nextAt = Number.POSITIVE_INFINITY
      for (const [id, job] of this.jobs) {
        if (job.at > target) continue
        if (nextId === null || job.at < nextAt) {
          nextId = id
          nextAt = job.at
        }
      }
      if (nextId === null) break
      const job = this.jobs.get(nextId)
      this.jobs.delete(nextId)
      if (job) {
        this.time = Math.max(this.time, job.at)
        job.fn()
      }
    }
    this.time = target
  }

  pendingCount(): number {
    return this.jobs.size
  }
}

/** A promise + its resolvers, for holding writes in flight mid-test. */
export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
