import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * POO-343 (CERR-07) — the production error-log mirror, configured branch.
 *
 * Production mode is forced with POLO_AI_IS_PACKAGED=true BEFORE the logger
 * module loads (its `isDebugMode` is decided at import), and electron-log is
 * mocked with a fake shaped like the real logger: the scope factory calls
 * `logData(data, { level, scope })` — exactly what the real
 * `electron-log/src/core/scope.js` does — and `logData` delegates to
 * `processMessage`, which records what it was given. The mirror wraps
 * `logData`, the seam the IPC handler never calls (see logger.ts: the hook
 * table never fires in production where every transport is disabled, and
 * `processMessage` is fed by the IPC handler with renderer-chosen input).
 * The diagnostic log is pointed at a throwaway directory; nothing touches
 * the real ~/.polo-ai.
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
    scopeFake[level] = (...data: unknown[]) => { electronLogFake.logData!(data, { level, scope: label }) }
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
  // The real Logger.logData: normalize the options into the message and hand
  // it to processMessage. The mirror replaces this own property once.
  logData(data: unknown[], options?: { level?: string; scope?: string }): void {
    this.processMessage({ data, level: options?.level ?? 'info', scope: options?.scope })
  },
  processMessage: (message: { data: unknown[]; level: string; scope?: string; variables?: unknown }) => {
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
    electronLogFake.logData!(['identical summary text'], { level: 'error', scope: 'handler' })
    const records = loggedErrorRecords()
    expect(records).toHaveLength(2)
    expect(records[0]!.scope).toBe('main')
    expect(records[1]!.scope).toBe('handler')
  })

  it('never breaks the original log call when the mirror cannot read the message', () => {
    // An argument the summary builder cannot even enumerate (a throwing
    // getter on the object) must not surface, let alone break the call.
    const poisonedElement = Object.defineProperty({}, 'x', { get() { throw new Error('unreadable entry') } })
    expect(() => electronLogFake.logData!(['entry with', poisonedElement], { level: 'error', scope: 'main' })).not.toThrow()
    // The pipeline still saw the entry (the wrapper delegates afterwards).
    expect(logCalls.at(-1)?.level).toBe('error')
    expect(() => mainLog.error('still logging normally')).not.toThrow()
    expect(loggedErrorRecords().some(record => record.errorSummary === 'still logging normally')).toBe(true)
  })

  it('is a single wrap: installing twice does not double-mirror', () => {
    const before = logCalls.length
    installLoggedErrorMirror(electronLogFake)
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

describe('the mirrored summary stays inside the POO-222 boundary (POO-343 review P1-2)', () => {
  it('never persists a file-path argument (server-core readFile call-site shape)', () => {
    mainLog.error('readFile error:', '/Users/alice/Documents/roadmap/secret-notes/automations.json', 'ENOENT-ish boom')
    const record = loggedErrorRecords().at(-1)!
    expect(record).toBeDefined()
    const summary = record.errorSummary as string
    // The plain text survives; the path (and the user's login name in it) does not.
    expect(summary).toContain('readFile error:')
    expect(summary).not.toContain('/Users/alice')
    expect(summary).not.toContain('automations.json')
    expect(JSON.stringify(record)).not.toContain('/Users/alice')
  })

  it('masks UUID-shaped identifiers (workspace/session/pane id call-site shapes)', () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440000'
    mainLog.error(`[browser-pane] navigate failed for ${sessionId}:`, new Error('proxy refused'))
    const record = loggedErrorRecords().at(-1)!
    const summary = record.errorSummary as string
    expect(summary).toContain('[browser-pane] navigate failed for [UUID]:')
    expect(summary).toContain('Error: proxy refused')
    expect(JSON.stringify(record)).not.toContain(sessionId)
    // The first Error's code still becomes errorCode.
    const coded = new Error('store write refused')
    ;(coded as { code?: string }).code = 'EACCES'
    mainLog.error('session store', sessionId, coded)
    const codedRecord = loggedErrorRecords().at(-1)!
    expect(codedRecord.errorCode).toBe('EACCES')
    expect(JSON.stringify(codedRecord)).not.toContain(sessionId)
  })

  it('never persists a browsed URL (browser-pane navigate call-site shape)', () => {
    mainLog.error('navigate failed for 9b1deb4d-3d7d-4bad-9bdd-2b0d7b3dcb6d:', 'https://dashboard.example.test/settings?token=abc123def456ghi789')
    const record = loggedErrorRecords().at(-1)!
    const text = JSON.stringify(record)
    expect(text).not.toContain('https://dashboard.example.test')
    expect(text).not.toContain('abc123def456ghi789')
  })

  it('redacts a credential-named object argument whole ({"userPassword":…,"botToken":…})', () => {
    mainLog.error('login failed with', { userPassword: 'CorrectHorseBattery!', botToken: 'bot-token-zq8w7y6x5v4u3t2s1r0q', attempts: 2 })
    const record = loggedErrorRecords().at(-1)!
    const text = JSON.stringify(record)
    expect(text).not.toContain('CorrectHorseBattery!')
    expect(text).not.toContain('bot-token-zq8w7y6x5v4u3t2s1r0q')
    // The redacted key names stay (they carry no secret) — the summary keeps
    // its troubleshooting value around them.
    expect(record.errorSummary).toContain('[REDACTED]')
    expect(record.errorSummary).toContain('attempts')
  })

  it('bounds an arbitrary rejection-reason object argument (unhandledRejection call-site shape)', () => {
    const unserializable = { get reason(): unknown { throw new Error('nope') } }
    const oversized = { blob: 'x'.repeat(5000), password: 'CorrectHorseBattery!' }
    mainLog.error('Unhandled rejection at:', Promise.resolve('x'), 'reason:', unserializable)
    mainLog.error('Unhandled rejection at:', Promise.resolve('x'), 'reason:', oversized)
    const records = loggedErrorRecords().slice(-2)
    for (const record of records) {
      expect((record.errorSummary as string).length).toBeLessThanOrEqual(201)
      expect(JSON.stringify(record)).not.toContain('CorrectHorseBattery!')
      expect(JSON.stringify(record)).not.toContain('x'.repeat(500))
    }
    // A promise argument serializes to an empty stub, never its resolved value.
    expect(records[0]!.errorSummary).toContain('Unhandled rejection at:')
  })

  it('never persists a non-identifier object key (path-fragment and dotted person-name key shapes, round 3 R2)', () => {
    // The KEYS are constructed fakes: a home-path fragment and a person's
    // name with a dot — both ride object arguments at real call sites.
    mainLog.error('object keys probe', {
      '/Users/alice/Documents/roadmap/secret-notes/automations.json': 'entry',
      'Alice B. Cooper': 1,
      ok: true,
    })
    const record = loggedErrorRecords().at(-1)!
    const summary = record.errorSummary as string
    // Identifier-shaped keys stay; every other own key collapses to [key]
    // (the path key's VALUE additionally hits the pre-existing sensitive-key
    // rule — a credential-looking key replaces its value whole — which is
    // unchanged here; only the KEY text is pinned by this test).
    expect(summary.startsWith('object keys probe {[key]=')).toBe(true)
    expect(summary.match(/\[key\]/g)).toHaveLength(2)
    expect(summary).toContain('[key]=1 ok=true')
    expect(JSON.stringify(record)).not.toContain('/Users/alice')
    expect(JSON.stringify(record)).not.toContain('Alice')
  })

  it('keeps array indices as positions in an array-argument summary (round 3 array-index follow-up)', () => {
    // A pure string array argument: the rendered keys are the loop's own
    // `String(index)` — generated at the projection's call site, never user
    // data — so they keep their positions instead of collapsing to [key].
    mainLog.error('array probe', ['alpha', 'beta'])
    const record = loggedErrorRecords().at(-1)!
    const summary = record.errorSummary as string
    expect(summary).toContain('array probe [0=alpha 1=beta]')
    expect(summary).not.toContain('[key]')
    // The object branch is unchanged: non-identifier keys (a constructed
    // home-path fragment, a dotted person name) still collapse to [key] and
    // neither the path nor the name leaks.
    mainLog.error('object keys probe', { '/Users/alice/notes/list.txt': 'entry', 'Alice B. Cooper': 1 })
    const objectSummary = loggedErrorRecords().at(-1)!.errorSummary as string
    expect(objectSummary).toContain('[key]')
    expect(objectSummary).not.toContain('/Users/alice')
    expect(objectSummary).not.toContain('Alice')
  })

  it('renders top-level number and boolean arguments verbatim (round 3 R4)', () => {
    mainLog.error('exit code', 137, true)
    const record = loggedErrorRecords().at(-1)!
    expect(record.errorSummary).toContain('exit code 137 true')
    // A non-finite number contributes nothing — the same rule
    // `summaryValueOf` applies to number values.
    mainLog.error('exit code', Number.NaN)
    expect(loggedErrorRecords().at(-1)!.errorSummary).toBe('exit code')
  })
})

// The forged renderer-originated entries (plain IPC log message and the
// `{ cmd: 'errorHandler', … }` command) are covered against the REAL
// electron-log module in logged-error-mirror-real-module.isolated.ts — the
// round-2 review (N2) showed a fake `processMessage` cannot prove them,
// because the errorHandler path runs through `errorHandler.handle`, which a
// fake without that branch lets straight into `logData`.

