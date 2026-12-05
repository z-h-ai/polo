/**
 * POO-286 addendum B1 — bounded startup retry for browser fact probes.
 *
 * A lazily created background window's first fact probe can fail with the raw
 * CDP "Either nodeId, backendNodeId or objectId must be specified" error while
 * the blank page is still loading. The helper must retry exactly that startup
 * window (plus the authorization layer's own "Cannot verify browser target"
 * guard), give up on anything else immediately, and rethrow the LAST startup
 * error when the attempts run out.
 */

import { describe, expect, test } from 'bun:test'
import { retryWhileBrowserPageStarting } from '../browser-page-startup'

const CDP_STARTUP_ERROR = 'Either nodeId, backendNodeId or objectId must be specified'
const GUARD_STARTUP_ERROR = 'Cannot verify browser target before dispatch'

describe('retryWhileBrowserPageStarting', () => {
  test('retries a startup-period error and returns the first successful probe (exactly 2 probes)', async () => {
    let calls = 0
    const result = await retryWhileBrowserPageStarting(async () => {
      calls += 1
      if (calls === 1) throw new Error(CDP_STARTUP_ERROR)
      return { name: '计算' }
    }, { attempts: 5, intervalMs: 0 })
    expect(result).toEqual({ name: '计算' })
    expect(calls).toBe(2)
  })

  test('retries the authorization guard startup message too', async () => {
    let calls = 0
    const result = await retryWhileBrowserPageStarting(async () => {
      calls += 1
      if (calls === 1) throw new Error(GUARD_STARTUP_ERROR)
      return 'ok'
    }, { attempts: 5, intervalMs: 0 })
    expect(result).toBe('ok')
    expect(calls).toBe(2)
  })

  test('rethrows a non-startup error immediately (exactly 1 probe)', async () => {
    const boom = new Error('browser closed unexpectedly')
    let calls = 0
    await expect(retryWhileBrowserPageStarting(async () => {
      calls += 1
      throw boom
    }, { attempts: 5, intervalMs: 0 })).rejects.toThrow('browser closed unexpectedly')
    expect(calls).toBe(1)
  })

  test('exhausts the attempts on a persistent startup error and throws the LAST one', async () => {
    let calls = 0
    const run = retryWhileBrowserPageStarting(async () => {
      calls += 1
      throw new Error(`${CDP_STARTUP_ERROR} (attempt ${calls})`)
    }, { attempts: 4, intervalMs: 0 })
    await expect(run).rejects.toThrow('attempt 4')
    expect(calls).toBe(4)
  })

  test('defaults probe once and rethrows when attempts is 1', async () => {
    let calls = 0
    await expect(retryWhileBrowserPageStarting(async () => {
      calls += 1
      throw new Error(CDP_STARTUP_ERROR)
    }, { attempts: 1, intervalMs: 0 })).rejects.toThrow(CDP_STARTUP_ERROR)
    expect(calls).toBe(1)
  })

  test('a this-dependent probe method must be invoked through its receiver (extraction regression)', async () => {
    // Regression canary for e36bbad96: the real
    // BrowserPaneManager.prototype.inspectBrowserAction reads `this` first
    // (this.requireAliveInstance(id)). SessionManager's facts callback once
    // extracted the method into a local and called it bare, so every probe
    // threw "Cannot read properties of undefined (reading
    // 'requireAliveInstance')". This fake reproduces that shape: an instance
    // method whose FIRST statement hard-depends on `this`.
    class FakePaneManager {
      probes = 0
      inspectBrowserAction(_id: string, _parts: string[]): { name: string } {
        return this.requireAliveInstance(_id)
      }
      private requireAliveInstance(_id: string): { name: string } {
        this.probes += 1
        return { name: '计算' }
      }
    }

    const bpm = new FakePaneManager()

    // The WRONG shape is genuinely broken — proves the fake can catch it.
    // (JSC and V8 word the `this === undefined` TypeError differently; both
    // name the member that failed to resolve.)
    const extracted: (id: string, parts: string[]) => { name: string } = bpm.inspectBrowserAction
    expect(() => extracted('id', ['click'])).toThrow(/requireAliveInstance/)

    // The RIGHT shape (what SessionManager's facts callback must do): call
    // through the receiver inside the retry closure.
    const result = await retryWhileBrowserPageStarting(async () => bpm.inspectBrowserAction('id', ['click']), { attempts: 2, intervalMs: 0 })
    expect(result).toEqual({ name: '计算' })
    expect(bpm.probes).toBe(1)
  })
})

// Coverage boundary (stated per dispatch): this file pins the BINDING
// semantics at the retry seam and proves the fake depends on `this`, but it
// does not execute the real SessionManager wiring — the authorization facts
// callback is constructed inline inside the session-start block (gated by
// runtimeProfile/local BPM) and has no injectable harness in server-core
// today (the existing browser-action-authorization.test.ts only covers
// respondToPermission). The call-site guard is the `bpm.inspectBrowserAction!`
// receiver call + the NEVER-extract comment in SessionManager.ts.
