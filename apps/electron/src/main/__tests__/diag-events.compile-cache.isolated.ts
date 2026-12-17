/**
 * POO-413 (PERF-M1) — the compile-cache diag record's enforcement point.
 *
 * The bootstrap entry (dist/entry.cjs) enables the V8 compile cache before
 * the main bundle can load and hands the outcome over an in-process
 * handoff (a Symbol.for slot — see compile-cache.ts) because the diag-log
 * writer cannot fit the entry's size budget. `diag-events
 * .recordStartupCompileCacheStatus()` — called from main/index.ts right
 * after initDiagEvents() — turns the handoff into the whitelisted
 * `compile_cache_status` record: status code, directory, and on a failure
 * the bare errno reason code ONLY (never the raw message, N4).
 *
 * Run per-file: `bun test ./apps/electron/src/main/__tests__/diag-events.compile-cache.isolated.ts`
 * (isolated: `mock.module` pollutes the process registry — never run in the
 * shared parallel lane).
 */

import { expect, it, mock } from 'bun:test'

const writtenEvents: Array<Record<string, unknown>> = []
mock.module('@polo-ai/shared/diagnostics', () => ({
  startDiagRun: () => ({ prevRunExit: 'first_run' }),
  endDiagRun: () => {},
  writeDiagEvent: (input: Record<string, unknown>) => writtenEvents.push(input),
}))
mock.module('@polo-ai/shared/admin', () => ({
  setAdminClientIdentity: () => true,
  classifyAdminClientIdentity: () => null,
}))
mock.module('electron', () => ({
  app: { getVersion: () => '0.0.0-test', isPackaged: false, getPath: () => '/data/Polo AI' },
}))

const { recordStartupCompileCacheStatus } = await import('../diag-events')
const { setCompileCacheHandoff } = await import('../compile-cache')

it('writes nothing when no handoff is present (main bundle without the entry)', () => {
  const before = writtenEvents.length
  recordStartupCompileCacheStatus()
  expect(writtenEvents.length).toBe(before)
})

it('records exactly status and dir — the dir RELATIVE to userData, no username (L10)', () => {
  setCompileCacheHandoff({ status: 'enabled', dir: '/data/Polo AI/node-compile-cache/v22.21.1-x' })
  recordStartupCompileCacheStatus()
  expect(writtenEvents).toEqual([
    {
      event: 'compile_cache_status',
      status: 'enabled',
      dir: 'node-compile-cache/v22.21.1-x',
    },
  ])
})

it('keeps the instance suffix visible in the relative dir (L10)', () => {
  setCompileCacheHandoff({ status: 'enabled', dir: '/data/Polo AI/instance-2/node-compile-cache/v22.21.1-x' })
  recordStartupCompileCacheStatus()
  expect(writtenEvents.at(-1)).toEqual({
    event: 'compile_cache_status',
    status: 'enabled',
    dir: 'instance-2/node-compile-cache/v22.21.1-x',
  })
})

it('drops the dir when it is NOT under userData — no absolute path can leak (L10)', () => {
  setCompileCacheHandoff({ status: 'enabled', dir: '/elsewhere/username/cache' })
  recordStartupCompileCacheStatus()
  expect(writtenEvents.at(-1)).toEqual({
    event: 'compile_cache_status',
    status: 'enabled',
  })
})

it('consumes the handoff — a second call cannot double-write the record', () => {
  recordStartupCompileCacheStatus()
  expect(writtenEvents.length).toBe(3)
})

it('records the no-data-dir fallback without a dir field', () => {
  setCompileCacheHandoff({ status: 'no-data-dir' })
  recordStartupCompileCacheStatus()
  expect(writtenEvents.at(-1)).toEqual({
    event: 'compile_cache_status',
    status: 'no-data-dir',
  })
})

it('passes the handoff\'s errno reason through to the record (N4: a code, not text)', () => {
  setCompileCacheHandoff({ status: 'failed', dir: '/data/Polo AI/node-compile-cache', reason: 'ENOTDIR' })
  recordStartupCompileCacheStatus()
  expect(writtenEvents.at(-1)).toEqual({
    event: 'compile_cache_status',
    status: 'failed',
    dir: 'node-compile-cache',
    reason: 'ENOTDIR',
  })
})

it('omits the reason KEY entirely when the handoff carries none', () => {
  setCompileCacheHandoff({ status: 'failed', dir: '/data/Polo AI/node-compile-cache' })
  recordStartupCompileCacheStatus()
  const event = writtenEvents.at(-1)!
  expect('reason' in event).toBe(false)
  expect(event).toEqual({
    event: 'compile_cache_status',
    status: 'failed',
    dir: 'node-compile-cache',
  })
})
