import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * POO-343 review round 2 (N1/N2) — the logged_error mirror driven through
 * the REAL electron-log module.
 *
 * The electron build of electron-log cannot be imported headless (its import
 * never settles under plain bun), so this drives the NODE build — the same
 * Logger core, the same `createDefaultLogger` (ErrorHandler included), the
 * same scope factory and `logData` seam; only the external API wrapper
 * differs, and none of the mirrored paths touch it. `mock.module` maps
 * 'electron-log/main' onto that real logger, so `installLoggedErrorMirror`
 * wraps the REAL `logData` and the REAL `errorHandler.handle` — the two
 * seams the review identified:
 * - N1: a non-Error object argument renders as a SHALLOW projection (key
 *   names plus primitives; `Error` values pathless; nested containers as
 *   `[object]`/`[array]`) — no path, no home fragment, no stack, bounded
 *   time even for a 200,000-item payload;
 * - N2: the `{ cmd: 'errorHandler', … }` IPC command (what a page sends and
 *   electron-log's main handler feeds `processMessage`) reaches `logData`
 *   through `errorHandler.handle` — the bracketed handler must keep it out
 *   of the diagnostic log while a main-process `log.error` still mirrors.
 *
 * The real logger's own transports are disabled so nothing is written
 * outside the throwaway diagnostic log.
 */

const configDirectory = mkdtempSync(join(tmpdir(), 'poo343-mirror-real-'))
process.env.POLO_AI_CONFIG_DIR = configDirectory

// The specifier sits in a variable on purpose: the node build ships no type
// declarations, and a literal deep import would fail `noImplicitAny` (TS7016).
const realElectronLogModule = 'electron-log/src/node/index.js'
const realElectronLog = (await import(realElectronLogModule)).default as {
  transports: { file: { level: string | boolean }; console: { level: string | boolean } }
  errorHandler: { handle: (error: unknown, details?: unknown) => void }
  logData: (data: unknown[], options?: { level?: string; scope?: string }) => void
  processMessage: (message: Record<string, unknown>) => void
}

mock.module('electron-log/main', () => ({ default: realElectronLog }))

const { installLoggedErrorMirror } = await import('../logger')
const { enableDiagLog, disableDiagLog, readDiagTail, resetDiagCoalesceStateForTests } = await import('@polo-ai/shared/diagnostics')

// AFTER the logger import: its debug branch re-enables the console transport,
// and this test must not write anywhere outside the throwaway diagnostic log.
realElectronLog.transports.file.level = false
realElectronLog.transports.console.level = false

expect(installLoggedErrorMirror(realElectronLog)).toBe(true)

let DIAG_LOG_PATH = ''

beforeEach(() => {
  disableDiagLog()
  resetDiagCoalesceStateForTests()
  DIAG_LOG_PATH = join(mkdtempSync(join(tmpdir(), 'poo343-mirror-real-log-')), 'diag.log')
  enableDiagLog({ filePath: DIAG_LOG_PATH, maxFileBytes: 1024 * 1024 })
})

afterEach(() => {
  disableDiagLog()
  resetDiagCoalesceStateForTests()
})

function loggedErrorRecords(): Array<Record<string, unknown>> {
  return readDiagTail(500)
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(record => record.event === 'logged_error')
}

describe('the mirror against the real electron-log module (POO-343 review round 2)', () => {
  it('renders { source, error } (new-window-launch call-site shape) without path, home or stack (N1)', () => {
    const nestedError = new Error("EACCES: permission denied, open '/Users/alice/Projects/secret/notes.md'")
    ;(nestedError as { code?: string }).code = 'EACCES'
    realElectronLog.logData(['window launch failed', { source: 'new-window-launch', error: nestedError }], { level: 'error', scope: 'main' })

    const records = loggedErrorRecords()
    const record = records.find(entry => (entry.errorSummary as string).includes('window launch failed'))!
    expect(record).toBeDefined()
    const summary = record.errorSummary as string
    // The shallow projection: key=value with the Error rendered pathless.
    expect(summary).toContain('window launch failed {source=new-window-launch error=[omitted errno=EACCES]}')
    expect(summary).not.toContain('/Users/alice')
    expect(summary).not.toContain('notes.md')
    expect(summary).not.toContain('stack')
    expect(JSON.stringify(record)).not.toContain('/Users/alice')
    expect(JSON.stringify(record)).not.toContain('notes.md')
  })

  it('renders { path, cwd } (unhandledRejection call-site shape) without any path fragment (N1)', () => {
    realElectronLog.logData(
      ['Unhandled rejection at:', Promise.resolve('x'), 'reason:', { path: '/Volumes/USB/client-docs/q4-plan.pdf', cwd: '/Users/alice/work/x' }],
      { level: 'error', scope: 'main' },
    )

    const record = loggedErrorRecords().find(entry => (entry.errorSummary as string).includes('Unhandled rejection at:'))!
    expect(record).toBeDefined()
    const summary = record.errorSummary as string
    expect(summary).toContain('reason: {path=[omitted] cwd=[omitted]}')
    expect(summary).not.toContain('/Volumes/USB')
    expect(summary).not.toContain('q4-plan.pdf')
    expect(JSON.stringify(record)).not.toContain('/Volumes/USB')
    expect(JSON.stringify(record)).not.toContain('/Users/alice')
  })

  it('renders a deep nested payload in bounded time, walking nothing (N1/N3)', () => {
    const payload = {
      deep: { nested: { items: Array.from({ length: 200_000 }, (_, index) => ({ id: index, label: `item-${index}` })) } },
    }
    const startedAt = performance.now()
    realElectronLog.logData(['deep payload probe', payload], { level: 'error', scope: 'main' })
    const elapsedMs = performance.now() - startedAt
    // The round-1 implementation spent ~490 ms synchronously on this shape
    // (redactDeep walked, JSON.stringify serialized the whole array). The
    // shallow projection touches one key.
    expect(elapsedMs).toBeLessThan(200)
    const record = loggedErrorRecords().find(entry => (entry.errorSummary as string).includes('deep payload probe'))!
    expect(record).toBeDefined()
    expect(record.errorSummary).toContain('deep=[object]')
    expect(JSON.stringify(record)).not.toContain('item-199999')
    expect(JSON.stringify(record)).not.toContain('label')
  })

  it('keeps the credential-key rule at the shallow boundary (N1)', () => {
    realElectronLog.logData(
      ['login failed with', { userPassword: 'CorrectHorseBattery!', attempts: 2 }],
      { level: 'error', scope: 'main' },
    )
    const record = loggedErrorRecords().find(entry => (entry.errorSummary as string).includes('login failed with'))!
    expect(record).toBeDefined()
    expect(record.errorSummary).toContain('userPassword=[REDACTED] attempts=2')
    expect(JSON.stringify(record)).not.toContain('CorrectHorseBattery!')
  })

  it('keeps the forged errorHandler IPC command out of the diagnostic log (N2)', () => {
    // Exactly what electron-log's main IPC handler feeds processMessage when
    // a page reports through its error handler.
    realElectronLog.processMessage({
      cmd: 'errorHandler',
      error: { message: 'forged renderer error token=e2e-forged-token-0123456789', code: 'E2E_FORGED' },
      errorName: 'E2EForged',
    })

    const records = loggedErrorRecords()
    expect(records.filter(record => JSON.stringify(record).includes('E2E_FORGED'))).toEqual([])
    expect(records.filter(record => (record.errorSummary as string).includes('forged renderer error'))).toEqual([])
  })

  it('still mirrors a main-process error caught through errorHandler.handle (round 3, R3)', () => {
    // The MAIN-process catcher shape: electron-log's own handleError /
    // handleRejection call handle(error, { errorName }) with no processType
    // — it defaults to 'browser' inside handle (node/ErrorHandler.js). Only
    // the IPC `{ cmd: 'errorHandler', … }` command arrives with
    // `details.processType === 'renderer'`, and only that stays out of the
    // diagnostic log; a main-process error caught here is exactly what the
    // mirror exists for. (showDialog is a no-op in the node build.)
    realElectronLog.errorHandler.handle(new Error('main catcher probe password=hunter2'), { errorName: 'Unhandled' })

    const records = loggedErrorRecords().filter(record => (record.errorSummary as string).includes('main catcher probe'))
    expect(records).toHaveLength(1)
    expect(records[0]!.errorSummary).toContain('main catcher probe password=[REDACTED]')
  })

  it('still mirrors exactly one record for a main-process error after the forged command (N2)', () => {
    const mainError = new Error('main probe after forged password=hunter2')
    realElectronLog.logData(['main probe after forged', mainError], { level: 'error', scope: 'main' })

    const records = loggedErrorRecords().filter(record => (record.errorSummary as string).includes('main probe after forged'))
    expect(records).toHaveLength(1)
    expect(records[0]!.errorSummary).toContain('main probe after forged password=[REDACTED]')
    // The scope rode along (the wrap delegates to the original logData).
    expect(records[0]!.scope).toBe('main')
  })
})
