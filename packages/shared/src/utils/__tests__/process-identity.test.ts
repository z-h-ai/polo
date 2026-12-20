/**
 * POO-407: process birth identity under the managed admission chain.
 *
 * The broker's `current()` runs six times per model request and every one of
 * those used to re-spawn `ps`. The contract pinned here:
 * - one model request costs at most TWO OS birth-marker queries (PPI-01);
 * - inside the ≤1s in-process memo window a repeated check costs no OS query;
 * - once the memo expires the marker is re-read from the OS, so pid reuse is
 *   still distinguished by the marker value and never by the pid alone;
 * - a dead pid invalidates immediately — liveness is re-checked on every call,
 *   so the memo can never resurrect a process that is gone (PPI-02).
 */
import { describe, expect, it } from 'bun:test'
import {
  getProcessBirthIdentity,
  processIdentityMatches,
  processIdentityQueryCount,
} from '../process-identity.ts'

/** POO-407 memo budget: ≤1s. Pinned here as a literal (not imported) so that
 * widening the memo window fails this suite instead of silently passing. */
const MEMO_WINDOW_MS = 1000

const spawnLiveProcess = (): ReturnType<typeof Bun.spawn> => Bun.spawn(['/bin/sleep', '5'])

describe('process birth identity memo', () => {
  it('PPI-01: a full model-request admission chain (six identity checks) costs at most 2 OS queries', async () => {
    const child = spawnLiveProcess()
    try {
      const marker = getProcessBirthIdentity(child.pid)
      expect(marker).toBeTruthy()
      // Start the measured chain cold, exactly like a fresh model request.
      await new Promise(resolve => setTimeout(resolve, MEMO_WINDOW_MS + 100))
      const before = processIdentityQueryCount()
      for (let i = 0; i < 6; i++) expect(processIdentityMatches(child.pid, marker!)).toBe(true)
      expect(processIdentityQueryCount() - before).toBeLessThanOrEqual(2)
    } finally {
      child.kill()
      await child.exited
    }
  })

  it('repeated checks inside the memo window cost no OS query, and the marker is re-read once it expires', async () => {
    const child = spawnLiveProcess()
    try {
      const marker = getProcessBirthIdentity(child.pid)
      expect(marker).toBeTruthy()
      const afterFirstRead = processIdentityQueryCount()
      for (let i = 0; i < 5; i++) expect(getProcessBirthIdentity(child.pid)).toBe(marker)
      expect(processIdentityQueryCount()).toBe(afterFirstRead)
      // Past the memo window the OS is consulted again — and answers with the
      // same marker, so a reused pid still cannot inherit the old identity.
      await new Promise(resolve => setTimeout(resolve, MEMO_WINDOW_MS + 100))
      expect(getProcessBirthIdentity(child.pid)).toBe(marker)
      expect(processIdentityQueryCount()).toBeGreaterThan(afterFirstRead)
    } finally {
      child.kill()
      await child.exited
    }
  })

  it('PPI-02: a dead pid invalidates immediately even though the memo still holds its marker', async () => {
    const child = spawnLiveProcess()
    const marker = getProcessBirthIdentity(child.pid)
    expect(marker).toBeTruthy()
    child.kill()
    await child.exited
    const before = processIdentityQueryCount()
    expect(getProcessBirthIdentity(child.pid)).toBeNull()
    expect(processIdentityMatches(child.pid, marker!)).toBe(false)
    // The stale entry must not resurrect the dead process on later calls either.
    expect(getProcessBirthIdentity(child.pid)).toBeNull()
    // Liveness costs no OS marker query, so a dead pid is answered for free.
    expect(processIdentityQueryCount()).toBe(before)
  })

  it('keeps per-pid memo entries independent while both processes are alive', async () => {
    const first = spawnLiveProcess(), second = spawnLiveProcess()
    try {
      const firstMarker = getProcessBirthIdentity(first.pid), secondMarker = getProcessBirthIdentity(second.pid)
      expect(firstMarker).toBeTruthy()
      expect(secondMarker).toBeTruthy()
      // Alternating pids must never serve one process the other's identity.
      for (let i = 0; i < 3; i++) {
        expect(processIdentityMatches(first.pid, firstMarker!)).toBe(true)
        expect(processIdentityMatches(second.pid, secondMarker!)).toBe(true)
      }
    } finally {
      first.kill()
      second.kill()
      await first.exited
      await second.exited
    }
  })

  // POO-409 review L5: the memo TTL runs on the monotonic clock. A backward
  // wall-clock step (NTP correction) must not extend the stale-marker window
  // of a reused pid past the documented ≤1s memo: once the real elapsed time
  // passes the window, the OS is re-consulted even though the stepped-back
  // wall clock claims far less than a second has passed.
  it('a backward wall-clock step does not extend the memo window', async () => {
    const child = spawnLiveProcess()
    try {
      const marker = getProcessBirthIdentity(child.pid)
      expect(marker).toBeTruthy()
      const realNow = Date.now
      Date.now = () => realNow() - 3_600_000
      try {
        // Still inside the memo window measured in real time: a memo hit, no
        // OS query — the wall clock plays no role in the TTL decision.
        expect(getProcessBirthIdentity(child.pid)).toBe(marker)
        const afterSteppedRead = processIdentityQueryCount()
        await new Promise(resolve => setTimeout(resolve, MEMO_WINDOW_MS + 150))
        expect(getProcessBirthIdentity(child.pid)).toBe(marker)
        // The memo expired in real (monotonic) time: the OS was re-consulted
        // even though the mocked wall clock only advanced ~1.15s of its own
        // shifted scale — under the old Date.now-based TTL this read would
        // have been served stale for another hour of wall-clock offset.
        expect(processIdentityQueryCount()).toBeGreaterThan(afterSteppedRead)
      } finally {
        Date.now = realNow
      }
    } finally {
      child.kill()
      await child.exited
    }
  })
})
