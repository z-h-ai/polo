import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * POO-343 (CERR-07) — the production error-log mirror, configured branch.
 *
 * Production mode is forced with POLO_AI_IS_PACKAGED=true BEFORE the logger
 * module loads (its `isDebugMode` is decided at import), and electron-log is
 * mocked with a fake whose `processMessage` records what it was given — the
 * mirror wraps exactly that seam (see logger.ts for why the hook table is
 * not the seam in production: every transport is disabled there, and hooks
 * only run per active transport). The diagnostic log is pointed at a
 * throwaway directory; nothing touches the real ~/.polo-ai.
 *
 * The debug-mode branch (no hook installed) is a different process and lives
 * in logged-error-mirror-debug.isolated.ts.
 */

const configDirectory = mkdtempSync(join(tmpdir(), 'poo343-logged-error-'))
process.env.POLO_AI_CONFIG_DIR = configDirectory
// Production mode: resolveDebugMode reads this before the Electron heuristic.
process.env.POLO_AI_IS_PACKAGED = 'true'

/** What reached the (mocked) logger pipeline, in order. */
const logCalls: Array<{ level: string; scope?: string; data: unknown[] }> = []

const LOG_LEVELS = ['error', 'warn', 'info', 'verbose', 'debug', 'silly'] as const

function makeScopeFake(label: string): Record<string, (...data: unknown[]) => void> {
  const scopeFake: Record<string, (...data: unknown[]) => void> = {}
  for (const level of LOG_LEVELS) {
    scopeFake[level] = (...data: unknown[]) => { electronLogFake.processMessage({ data, level, scope: label }) }
  }
  return scopeFake
}

/** The fake `electron-log/main` default export, shaped like the real logger. */
const electronLogFake = {
  transports: {
    file: {
      level: 'info' as string | boolean,
      format: undefined as unknown,
      maxSize: undefined as unknown,
      getFile: () => ({ path: join(configDirectory, 'logs', 'main.log') }),
    },
    console: {
      level: 'info' as string | boolean,
      format: undefined as unknown,
    },
  },
  hooks: [] as unknown[],
  scope: makeScopeFake,
  processMessage: (message: { data: unknown[]; level: string; scope?: string }) => {
    logCalls.push(message)
  },
}

mock.module('electron-log/main', () => ({ default: electronLogFake }))

const { mainLog, installLoggedErrorMirror } = await import('../logger')
const { enableDiagLog, disableDiagLog, readDiagTail, resetDiagCoalesceStateForTests } = await import('@polo-ai/shared/diagnostics')

let DIAG_LOG_PATH = ''

beforeEach(() => {
  disableDiagLog()
  resetDiagCoalesceStateForTests()
  DIAG_LOG_PATH = join(mkdtempSync(join(tmpdir(), 'poo343-logged-error-log-')), 'diag.log')
  enableDiagLog({ filePath: DIAG_LOG_PATH, maxFileBytes: 1024 * 1024 })
})

afterEach(() => {
  disableDiagLog()
  resetDiagCoalesceStateForTests()
})

/** The `logged_error` records currently in the diagnostic tail, parsed. */
function loggedErrorRecords(): Array<Record<string, unknown>> {
  return readDiagTail(500)
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(record => record.event === 'logged_error')
}

describe('the production error-log mirror (POO-343, CERR-07)', () => {
  it('mirrors an error-level entry as a scrubbed logged_error record with its scope', () => {
    mainLog.error(`ingest failed token=abc123def456ghi789 for 13812345678`)
    const [record] = loggedErrorRecords()
    expect(record).toBeDefined()
    expect(record.scope).toBe('main')
    expect(record.errorSummary).toContain('ingest failed')
    expect(record.errorSummary).toContain('[REDACTED]')
    expect(JSON.stringify(record)).not.toContain('abc123def456ghi789')
    expect(JSON.stringify(record)).not.toContain('13812345678')
    // The original call still reached the logger pipeline untouched.
    expect(logCalls.at(-1)?.level).toBe('error')
    expect(logCalls.at(-1)?.scope).toBe('main')
    // The record is really on disk.
    expect(readFileSync(DIAG_LOG_PATH, 'utf8')).toContain('"event":"logged_error"')
  })

  it('carries an Error code as errorCode and its name+message as the summary', () => {
    const error = new Error('store write failed password=hunter2')
    ;(error as { code?: string }).code = 'EACCES'
    mainLog.error('attach store broken', error)
    const records = loggedErrorRecords()
    const record = records.at(-1)!
    expect(record.errorCode).toBe('EACCES')
    expect(record.errorSummary).toContain('Error: store write failed')
    expect(record.errorSummary).toContain('[REDACTED]')
    expect(JSON.stringify(record)).not.toContain('hunter2')
  })

  it('caps the summary at 200 characters (the scrub truncates with an ellipsis)', () => {
    mainLog.error('long failure '.repeat(60))
    const [record] = loggedErrorRecords()
    expect(typeof record.errorSummary).toBe('string')
    expect((record.errorSummary as string).length).toBeLessThanOrEqual(201)
    expect((record.errorSummary as string).endsWith('…')).toBe(true)
  })

  it('never mirrors warn or info entries', () => {
    mainLog.warn('warn probe must not mirror')
    mainLog.info('info probe must not mirror')
    expect(loggedErrorRecords()).toEqual([])
  })

  it('folds identical same-scope errors into one closure record', () => {
    for (let index = 0; index < 6; index += 1) mainLog.error('recurring scheduler failure alpha')
    // Reading the tail closes the coalescing window: of the 6 identical
    // errors, 3 pass through verbatim and ONE closure record covers the rest.
    const records = loggedErrorRecords()
    const alpha = records.filter(record => record.errorSummary === 'recurring scheduler failure alpha')
    expect(alpha).toHaveLength(4)
    const closures = alpha.filter(record => typeof record.suppressedCount === 'number')
    expect(closures).toHaveLength(1)
    expect(closures[0]!.suppressedCount).toBe(3)
    expect(closures[0]!.scope).toBe('main')
    // A different summary in the same scope keeps its own bucket.
    mainLog.error('recurring scheduler failure beta')
    const fresh = loggedErrorRecords().filter(record => record.errorSummary === 'recurring scheduler failure beta')
    expect(fresh).toHaveLength(1)
    expect(fresh[0]).not.toHaveProperty('suppressedCount')
  })

  it('keeps distinct scopes apart even with an identical summary', () => {
    mainLog.error('identical summary text')
    // A second scope through the same fake pipeline: this file only imports
    // mainLog, and the coalescing key is scope + summary.
    electronLogFake.processMessage({ data: ['identical summary text'], level: 'error', scope: 'handler' })
    const records = loggedErrorRecords()
    expect(records).toHaveLength(2)
    expect(records[0]!.scope).toBe('main')
    expect(records[1]!.scope).toBe('handler')
  })

  it('never breaks the original log call when the mirror cannot read the message', () => {
    const poisoned = { level: 'error', scope: 'main', get data(): unknown[] { throw new Error('unreadable entry') } }
    expect(() => electronLogFake.processMessage(poisoned as { data: unknown[]; level: string; scope?: string })).not.toThrow()
    // The pipeline still saw the entry (the wrapper delegates afterwards).
    expect(logCalls.at(-1)?.level).toBe('error')
    expect(() => mainLog.error('still logging normally')).not.toThrow()
    expect(loggedErrorRecords().some(record => record.errorSummary === 'still logging normally')).toBe(true)
  })

  it('is a single wrap: installing twice does not double-mirror', () => {
    const before = logCalls.length
    installLoggedErrorMirror(electronLogFake as unknown as { processMessage: (message: unknown, options?: unknown) => void })
    mainLog.error('exactly one mirror probe')
    // One record for the call, and the pipeline saw it exactly once.
    expect(logCalls.slice(before).filter(call => call.level === 'error')).toHaveLength(1)
    expect(loggedErrorRecords().filter(record => record.errorSummary === 'exactly one mirror probe')).toHaveLength(1)
  })

  it('the mirrored record exists in the feedback tail path (diag-tail picks it up)', () => {
    mainLog.error('tail visibility probe delta')
    const tail = readDiagTail(50).filter(line => line.includes('logged_error'))
    expect(tail.some(line => JSON.parse(line).errorSummary === 'tail visibility probe delta')).toBe(true)
    expect(existsSync(DIAG_LOG_PATH)).toBe(true)
  })
})

