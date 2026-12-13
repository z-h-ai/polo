import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * POO-343 (CERR-07) — the debug-mode branch of the error-log mirror: in
 * debug mode NO hook is installed and the debug log behavior is unchanged,
 * so an error entry leaves no `logged_error` diagnostic record. This is its
 * own process: `isDebugMode` (and the install decision) happen at module
 * import, and POO_AI_IS_PACKAGED=false forces the debug branch — the mirror
 * file forces the production branch, so the two cannot share a runtime.
 */

const configDirectory = mkdtempSync(join(tmpdir(), 'poo343-logged-error-debug-'))
process.env.POLO_AI_CONFIG_DIR = configDirectory
process.env.POLO_AI_IS_PACKAGED = 'false'

const logCalls: Array<{ level: string; scope?: string; data: unknown[] }> = []

const LOG_LEVELS = ['error', 'warn', 'info', 'verbose', 'debug', 'silly'] as const

function makeScopeFake(label: string): Record<string, (...data: unknown[]) => void> {
  const scopeFake: Record<string, (...data: unknown[]) => void> = {}
  for (const level of LOG_LEVELS) {
    scopeFake[level] = (...data: unknown[]) => { electronLogFake.logData!(data, { level, scope: label }) }
  }
  return scopeFake
}

const electronLogFake = {
  transports: {
    file: { level: 'silly' as string | boolean, format: undefined as unknown, maxSize: undefined as unknown, getFile: () => ({ path: join(configDirectory, 'logs', 'main.log') }) },
    console: { level: 'debug' as string | boolean, format: undefined as unknown },
  },
  hooks: [] as unknown[],
  scope: makeScopeFake,
  logData(data: unknown[], options?: { level?: string; scope?: string }): void {
    this.processMessage({ data, level: options?.level ?? 'info', scope: options?.scope })
  },
  processMessage: (message: { data: unknown[]; level: string; scope?: string }) => {
    logCalls.push({ level: message.level, scope: message.scope, data: [...message.data] })
  },
}

mock.module('electron-log/main', () => ({ default: electronLogFake }))

const { mainLog, installLoggedErrorMirror, isDebugMode } = await import('../logger')
const { enableDiagLog, disableDiagLog, readDiagTail, resetDiagCoalesceStateForTests } = await import('@polo-ai/shared/diagnostics')

const DIAG_LOG_PATH = join(configDirectory, 'logs', 'diag.log')

beforeEach(() => {
  resetDiagCoalesceStateForTests()
  enableDiagLog({ filePath: DIAG_LOG_PATH, maxFileBytes: 1024 * 1024 })
})

afterEach(() => {
  disableDiagLog()
  resetDiagCoalesceStateForTests()
  rmSync(join(DIAG_LOG_PATH, '..'), { recursive: true, force: true })
})

describe('debug mode installs no mirror (POO-343, CERR-07)', () => {
  it('resolved debug mode and skipped the install', () => {
    expect(isDebugMode).toBe(true)
  })

  it('an error entry reaches the logger pipeline but leaves no logged_error record', () => {
    mainLog.error('debug mode probe token=abc123def456ghi789')
    expect(logCalls.at(-1)?.level).toBe('error')
    const loggedErrors = readDiagTail(200)
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(record => record.event === 'logged_error')
    expect(loggedErrors).toEqual([])
  })

  it('warn and info behave as always (no diagnostic mirror either way)', () => {
    mainLog.warn('debug warn probe')
    mainLog.info('debug info probe')
    expect(logCalls.at(-2)?.level).toBe('warn')
    expect(logCalls.at(-1)?.level).toBe('info')
    expect(readDiagTail(200).some(line => line.includes('logged_error'))).toBe(false)
  })

  it('a target without the logData seam is refused, not crashed (POO-343 review P3)', () => {
    // electron-log changing shape must disable the mirror at startup, never
    // throw from the import. (Debug mode never installs at import, so the
    // install guard is reachable here — the mirror file's install already
    // happened in its own process.)
    expect(() => installLoggedErrorMirror({})).not.toThrow()
    expect(installLoggedErrorMirror({})).toBe(false)
    // A stub with the seam still installs (and mirrors through it).
    const stubCalls: unknown[][] = []
    const stub: { logData: (data: unknown[], options?: { level?: string; scope?: string }) => void } = {
      logData(data, options) {
        stubCalls.push(data)
        void options
      },
    }
    expect(installLoggedErrorMirror(stub)).toBe(true)
    stub.logData(['stub probe'], { level: 'error' })
    expect(stubCalls).toHaveLength(1)
  })
})
