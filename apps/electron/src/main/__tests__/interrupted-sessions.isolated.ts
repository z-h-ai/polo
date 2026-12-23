/**
 * POO-469 — interrupted-sessions record round trip (isolated).
 *
 * Covers the quit-time → next-launch contract against a throwaway config dir:
 * - record overwrites any previous record (stale entries can never survive)
 *   and skips gracefully on unwritable paths (best-effort, never throws);
 * - consume reads the record back, drops invalid entries, and DELETES the
 *   file (a marker applies at most once — a second consume finds nothing);
 * - an unreadable/corrupt record is discarded, not fatal;
 * - the POO-467 bell seam (lastFresh metadata) is written with kind=failed
 *   and the summary/messageId/at fields, and stays silent for empty input;
 * - the quit-chain snapshot helper (POO-469 acceptance fix) records only
 *   sessions still `processing` at the chain top (manual stops report idle
 *   and are excluded), overwrites with [] when nothing runs, no-ops without
 *   a session manager and never throws on a broken snapshot source; the
 *   cancelled-quit rollback removes the record again.
 *
 * POLO_AI_CONFIG_DIR is pointed at a fresh temp dir BEFORE any config import
 * (paths.ts caches CONFIG_DIR at module load). ../logger is doubled so tests
 * never touch the real log file.
 */

import { describe, it, expect, mock, beforeEach, afterAll } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const configDir = mkdtempSync(join(tmpdir(), 'poo469-interrupted-'))
// Set BEFORE any config import — CONFIG_DIR is cached at module load.
process.env.POLO_AI_CONFIG_DIR = configDir

mock.module('../logger', () => ({
  mainLog: { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} },
  isDebugMode: false,
}))

// Storage double: real file behavior, but writes can be made to explode to
// prove the record path is best-effort (a failed write never throws out of
// the module — shutdown/startup must not be blocked by this feature).
let failWrites = false
mock.module('@polo-ai/shared/utils/files', () => ({
  atomicWriteFileSync: (filePath: string, data: string) => {
    if (failWrites) throw new Error('disk exploded')
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, data, 'utf-8')
  },
  readJsonFileSync: (filePath: string) => JSON.parse(readFileSync(filePath, 'utf-8')),
}))

const {
  recordInterruptedSessions,
  consumeInterruptedSessions,
  writeLastFreshNotifications,
  recordProcessingSessionsForQuit,
  clearInterruptedSessionsRecord,
} = await import('../interrupted-sessions')

type QuitActiveSessionInfo = import('../interrupted-sessions').QuitActiveSessionInfo

const RECORD_FILE = join(configDir, 'interrupted-sessions.json')
const LAST_FRESH_FILE = join(configDir, 'last-fresh-notifications.json')

const RECORDS = [
  { sessionId: 'sess-a', workspaceId: 'ws-1', at: 1700000000000 },
  { sessionId: 'sess-b', workspaceId: 'ws-2', at: 1700000000001 },
]

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, 'utf-8'))
}

afterAll(() => {
  try { rmSync(configDir, { recursive: true, force: true }) } catch {}
})

beforeEach(() => {
  try { rmSync(RECORD_FILE, { force: true }) } catch {}
  try { rmSync(LAST_FRESH_FILE, { force: true }) } catch {}
})

describe('recordInterruptedSessions', () => {
  it('writes the quit-time record', () => {
    recordInterruptedSessions(RECORDS)

    expect(existsSync(RECORD_FILE)).toBe(true)
    const raw = readJson(RECORD_FILE)
    expect(raw.sessions).toEqual(RECORDS)
  })

  it('overwrites a stale record — even with an empty snapshot', () => {
    recordInterruptedSessions([{ sessionId: 'stale', workspaceId: 'ws-old', at: 1 }])
    recordInterruptedSessions(RECORDS)
    expect(readJson(RECORD_FILE).sessions).toEqual(RECORDS)

    recordInterruptedSessions([])
    expect(readJson(RECORD_FILE).sessions).toEqual([])
  })

  it('never throws when the write fails — shutdown is not blocked by the record', () => {
    failWrites = true
    expect(() =>
      recordInterruptedSessions([{ sessionId: 'x', workspaceId: 'ws', at: 1 }]),
    ).not.toThrow()
    expect(existsSync(RECORD_FILE)).toBe(false)
    failWrites = false
  })
})

describe('recordProcessingSessionsForQuit (POO-469 acceptance: quit-time snapshot)', () => {
  /** Structural double of the SessionManager surface the quit chain reads. */
  const fakeSessionManager = (infos: QuitActiveSessionInfo[]) => ({
    getActiveSessionsInfo: () => infos,
  })

  it('records a session still processing at quit (processing × quit → non-empty record)', () => {
    recordProcessingSessionsForQuit(fakeSessionManager([
      { sessionId: 'sess-run', workspaceId: 'ws-1', status: 'processing' },
    ]))

    expect(existsSync(RECORD_FILE)).toBe(true)
    const raw = readJson(RECORD_FILE)
    expect(raw.sessions).toHaveLength(1)
    expect(raw.sessions[0].sessionId).toBe('sess-run')
    expect(raw.sessions[0].workspaceId).toBe('ws-1')
    expect(typeof raw.sessions[0].at).toBe('number')
  })

  it('keeps the manual-stop exclusion: a stopRequested session reports idle and is not recorded', () => {
    recordProcessingSessionsForQuit(fakeSessionManager([
      { sessionId: 'sess-stopped', workspaceId: 'ws-1', status: 'idle' },
      { sessionId: 'sess-run', workspaceId: 'ws-2', status: 'processing' },
    ]))

    expect(readJson(RECORD_FILE).sessions.map((s: { sessionId: string }) => s.sessionId))
      .toEqual(['sess-run'])
  })

  it('overwrites a stale record with an empty snapshot when nothing is processing', () => {
    recordInterruptedSessions([{ sessionId: 'stale', workspaceId: 'ws-old', at: 1 }])

    recordProcessingSessionsForQuit(fakeSessionManager([]))

    expect(readJson(RECORD_FILE).sessions).toEqual([])
  })

  it('no-ops without a session manager — no record file is written', () => {
    recordProcessingSessionsForQuit(null)
    recordProcessingSessionsForQuit(undefined)

    expect(existsSync(RECORD_FILE)).toBe(false)
  })

  it('never throws when the snapshot source throws — shutdown is not blocked by the record', () => {
    expect(() => recordProcessingSessionsForQuit({
      getActiveSessionsInfo: () => { throw new Error('manager already torn down') },
    })).not.toThrow()
  })
})

describe('clearInterruptedSessionsRecord (quit-cancelled rollback)', () => {
  it('removes the record written before the quit was cancelled', () => {
    recordInterruptedSessions(RECORDS)

    clearInterruptedSessionsRecord()

    expect(existsSync(RECORD_FILE)).toBe(false)
  })

  it('no-ops when no record exists', () => {
    expect(() => clearInterruptedSessionsRecord()).not.toThrow()
    expect(existsSync(RECORD_FILE)).toBe(false)
  })
})

describe('consumeInterruptedSessions', () => {
  it('round trips: record → consume → file deleted → consume again finds nothing', () => {
    recordInterruptedSessions(RECORDS)

    expect(consumeInterruptedSessions()).toEqual(RECORDS)
    expect(existsSync(RECORD_FILE)).toBe(false)
    expect(consumeInterruptedSessions()).toEqual([])
  })

  it('drops invalid entries but keeps valid ones', () => {
    writeFileSync(RECORD_FILE, JSON.stringify({
      sessions: [
        ...RECORDS,
        null,
        { sessionId: '', workspaceId: 'ws-1', at: 1 },
        { sessionId: 'no-workspace' },
        'garbage',
      ],
    }), 'utf-8')

    expect(consumeInterruptedSessions()).toEqual(RECORDS)
    expect(existsSync(RECORD_FILE)).toBe(false)
  })

  it('discards a corrupt record without throwing and still removes the file', () => {
    writeFileSync(RECORD_FILE, '{ not json at all', 'utf-8')

    expect(consumeInterruptedSessions()).toEqual([])
    expect(existsSync(RECORD_FILE)).toBe(false)
  })

  it('returns [] when no record exists', () => {
    expect(consumeInterruptedSessions()).toEqual([])
  })
})

describe('writeLastFreshNotifications (POO-467 seam)', () => {
  it('writes kind=failed rows with summary, messageId and at', () => {
    writeLastFreshNotifications([
      {
        sessionId: 'sess-a',
        workspaceId: 'ws-1',
        kind: 'failed',
        summary: '上次这一轮没跑完：退出 Polo 时任务还在运行',
        messageId: 'msg-1',
        at: 1700000000000,
      },
    ])

    const raw = readJson(LAST_FRESH_FILE)
    expect(raw.lastFresh).toEqual([{
      sessionId: 'sess-a',
      workspaceId: 'ws-1',
      kind: 'failed',
      summary: '上次这一轮没跑完：退出 Polo 时任务还在运行',
      messageId: 'msg-1',
      at: 1700000000000,
    }])
  })

  it('stays silent for an empty backfill result', () => {
    writeLastFreshNotifications([])
    expect(existsSync(LAST_FRESH_FILE)).toBe(false)
  })
})
