/**
 * POO-469 acceptance fix — interrupted-sessions snapshot ordering in the
 * before-quit cleanup chain (source-order pin).
 *
 * The real-machine E2E (NT-LIFE-02) showed the record written EMPTY even with
 * a session confirmed processing: the old code snapshotted
 * `getActiveSessionsInfo()` AFTER `shutdownLocalAppRuntime` and
 * `shutdownCliManagedBrokers` — teardown steps that stop the runtimes a turn
 * may be running on, settling its processing state before the snapshot. The
 * snapshot must therefore be taken at the TOP of the cleanup chain, before
 * ANY teardown step, and rolled back on every quit-cancelled path.
 *
 * main/index.ts is the Electron entry (not importable in tests), so the
 * wiring is pinned the same way terminal-integration-command.test.ts pins
 * its entrypoints: by asserting on the source text.
 */

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const mainSource = readFileSync(join(import.meta.dir, '..', 'index.ts'), 'utf8')

describe('POO-469 acceptance fix: interrupted-sessions snapshot ordering', () => {
  it('snapshots processing sessions at the TOP of the cleanup chain — before every runtime teardown', () => {
    const recordCall = mainSource.indexOf('recordProcessingSessionsForQuit(sessionManager)')
    expect(recordCall).toBeGreaterThan(-1)
    // Both teardown steps that can settle a turn (and with it the very state
    // the snapshot reads) must run strictly AFTER the snapshot.
    expect(mainSource.indexOf('canQuitAfterLocalAppShutdown(')).toBeGreaterThan(recordCall)
    expect(mainSource.indexOf('await shutdownCliManagedBrokers()')).toBeGreaterThan(recordCall)
    // ...and the flush that tears the sessions down stays after the snapshot too.
    expect(mainSource.indexOf('await sessionManager.flushAllSessions()')).toBeGreaterThan(recordCall)
  })

  it('no longer snapshots after the teardowns (old late position removed)', () => {
    // The old inline snapshot lived inside the `if (sessionManager)` flush
    // block, AFTER both teardown steps. Both the call and its filter moved
    // into interrupted-sessions.ts.
    expect(mainSource).not.toContain('recordInterruptedSessions(')
    expect(mainSource).not.toContain("filter(info => info.status === 'processing')")
  })

  it('rolls the record back on every quit-cancelled path', () => {
    // local-app-runtime cancel + cli-managed-broker cancel + cleanup-chain
    // failure catch — a quit that did not happen must not leave a record
    // marking sessions interrupted that kept running.
    const clears = mainSource.match(/clearInterruptedSessionsRecord\(\)/g) ?? []
    expect(clears.length).toBeGreaterThanOrEqual(3)
  })
})
