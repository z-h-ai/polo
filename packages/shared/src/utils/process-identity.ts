import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * POO-407 W0: monotonic count of the OS birth-marker queries THIS process has
 * actually performed — one `ps` spawn per query on macOS/Windows, one `/proc`
 * read on Linux. The counter ticks at the OS call itself, so a bounded-retry
 * round counts each attempt it makes; it is the per-request subprocess cost the
 * managed broker attributes to a model request.
 *
 * Counts only. Nothing about the target process beyond its pid is ever
 * recorded, and no argv, path, output or credential is logged anywhere.
 */
let birthIdentityQueryCount = 0

/**
 * Read the counter. Measure a code path as `after - before` — the counter is
 * deliberately never resettable, so concurrent readers cannot lose each
 * other's samples.
 */
export function processIdentityQueryCount(): number {
  return birthIdentityQueryCount
}

/**
 * POO-407: in-process memo of the OS birth marker, keyed by pid. The managed
 * admission chain runs `current()` six times per model request and every one
 * of those used to re-spawn `ps`; the memo cuts that to at most one query per
 * second per pid. The marker of a live process is stable for its whole
 * lifetime, so a ≤1s memo cannot observe a change — only a stale answer for a
 * process that is no longer there, and that case is handled below.
 */
const PROCESS_IDENTITY_MEMO_TTL_MS = 1000
/** Bounded memo: the broker observes a handful of pids (CLI owner, runtime,
 * server); 32 keeps even hostile call patterns from growing it unbounded. */
const PROCESS_IDENTITY_MEMO_MAX_ENTRIES = 32

interface ProcessIdentityMemo { marker: string; readAt: number }
const memoByPid = new Map<number, ProcessIdentityMemo>()

function readMemo(pid: number, now: number): string | null {
  const memo = memoByPid.get(pid)
  if (!memo) return null
  if (now - memo.readAt >= PROCESS_IDENTITY_MEMO_TTL_MS) {
    memoByPid.delete(pid)
    return null
  }
  return memo.marker
}

function rememberMemo(pid: number, marker: string, now: number): void {
  // Re-insert so refreshes keep an entry young for the eviction order below.
  memoByPid.delete(pid)
  memoByPid.set(pid, { marker, readAt: now })
  if (memoByPid.size > PROCESS_IDENTITY_MEMO_MAX_ENTRIES) {
    const oldest = memoByPid.keys().next().value
    if (oldest !== undefined) memoByPid.delete(oldest)
  }
}

/**
 * One OS birth-marker query for a pid that has just been observed alive,
 * wrapped in a BOUNDED RETRY: under heavy parallel test/load pressure the
 * `ps` subprocess can transiently fail (non-zero exit, spawn hiccup) even
 * though the target process is alive — a single miss would misclassify a live
 * process as ownerless and silently skip cleanup work. The marker itself is
 * stable for the process's lifetime, so re-querying is always safe.
 */
function queryBirthMarker(pid: number): string | null {
  for (let attempt = 0; attempt < 3; attempt++) {
    let marker: string | null = null
    try {
      if (process.platform === 'linux') {
        birthIdentityQueryCount++
        const statText = readFileSync(`/proc/${pid}/stat`, 'utf-8')
        const endOfCommand = statText.lastIndexOf(')')
        if (endOfCommand < 0) marker = null
        else {
          const fieldsAfterCommand = statText.slice(endOfCommand + 2).trim().split(/\s+/)
          const startTicks = fieldsAfterCommand[19]
          marker = startTicks ? `linux-proc-start:${startTicks}` : null
        }
      } else {
        const command = process.platform === 'win32'
          ? [
              'powershell',
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
            ]
          : ['ps', '-o', 'lstart=', '-p', String(pid)]
        const [executable, ...args] = command
        if (!executable) marker = null
        else {
          birthIdentityQueryCount++
          const result = spawnSync(executable, args, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
          })
          const stdout = result.status === 0 ? result.stdout.trim().replace(/\s+/g, ' ') : ''
          marker = stdout ? `${process.platform}-process-start:${stdout}` : null
        }
      }
    } catch {
      // Transient — retried below while the process is alive.
    }
    if (marker) return marker
    if (attempt < 2) {
      if (!isProcessAlive(pid)) return null
      sleepSync(20)
    }
  }
  return null
}

/**
 * Return a stable, OS-observed birth marker for a currently running process.
 * A PID alone is deliberately not accepted as an identity because PIDs are
 * reused after process exit.
 *
 * POO-407: served from the in-process ≤1s memo when possible, so one model
 * request costs at most one OS query per pid. Liveness is re-checked FIRST on
 * EVERY call — it is a signal, not a subprocess — so a dead pid invalidates
 * immediately and the memo can never resurrect a process that is gone. Past
 * the memo window the marker is re-read from the OS, so a reused pid is still
 * distinguished by its marker value. The residual POO-407 exposure is a pid
 * that dies and is recreated inside the same second: for at most the remaining
 * window such a call may serve the previous marker — accepted by POO-407
 * (memo ≤1s, liveness re-checked every call) and bounded to that second.
 */
export function getProcessBirthIdentity(pid: number): string | null {
  if (!isProcessAlive(pid)) {
    memoByPid.delete(pid)
    return null
  }
  // POO-409 review L5: the memo TTL runs on the MONOTONIC clock, never the
  // wall clock — a backward NTP/clock step must not extend the stale-marker
  // window of a reused pid past the documented ≤1s memo.
  const now = performance.now()
  const memo = readMemo(pid, now)
  if (memo) return memo
  const marker = queryBirthMarker(pid)
  if (!marker) {
    memoByPid.delete(pid)
    return null
  }
  rememberMemo(pid, marker, now)
  return marker
}

export function processIdentityMatches(pid: number, expected?: string): boolean {
  return !!expected && getProcessBirthIdentity(pid) === expected
}
