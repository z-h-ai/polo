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
})
