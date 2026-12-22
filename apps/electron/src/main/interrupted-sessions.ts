import { existsSync, unlinkSync } from 'fs'
import { join } from 'path'
import { atomicWriteFileSync, readJsonFileSync } from '@polo-ai/shared/utils/files'
import { CONFIG_DIR } from '@polo-ai/shared/config/paths'
import { mainLog } from './logger'

/**
 * POO-469 — record of sessions that were still processing when the app quit.
 *
 * Written in the before-quit cleanup chain right before `flushAllSessions()`
 * (after the user confirmed the quit — an unconfirmed quit never reaches the
 * cleanup). On the next launch the file is consumed: every recorded session
 * gets a `response_interrupted` info message with `interruptReason: 'app-quit'`
 * pushed (SessionManager.markSessionsInterruptedByAppQuit) so the chat shows
 * 「上次这一轮没跑完」 with a 「让它接着做」 affordance, and the POO-467 bell
 * seam metadata is written (see writeLastFreshNotifications). The file is
 * deleted right after it is read — a marker must apply exactly once.
 *
 * Storage follows the window-state.ts pattern: one instance-scoped JSON file
 * under the shared multi-instance-aware CONFIG_DIR (honors POLO_AI_CONFIG_DIR),
 * best-effort — every failure is logged and swallowed so shutdown/startup is
 * never blocked by this feature.
 */

export interface InterruptedSessionRecord {
  sessionId: string
  workspaceId: string
  /** Quit-time wall clock (ms) — m5④: authoritative for the backfilled marker
   * message timestamp and the POO-467 bell seam `at` (the bell must show WHEN
   * the app quit, not when the restart backfill ran). */
  at: number
}

interface InterruptedSessionsFile {
  sessions: InterruptedSessionRecord[]
}

const INTERRUPTED_SESSIONS_FILE = join(CONFIG_DIR, 'interrupted-sessions.json')

function isValidRecord(value: unknown): value is InterruptedSessionRecord {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.sessionId === 'string' && record.sessionId.length > 0
    && typeof record.workspaceId === 'string' && record.workspaceId.length > 0
    && typeof record.at === 'number'
}

/**
 * Snapshot the still-processing sessions at quit time. Always overwrites the
 * file (with an empty list when nothing was running) so a stale record can
 * never survive into a later launch. Never throws.
 */
export function recordInterruptedSessions(entries: readonly InterruptedSessionRecord[]): void {
  const payload: InterruptedSessionsFile = { sessions: [...entries] }
  try {
    atomicWriteFileSync(INTERRUPTED_SESSIONS_FILE, JSON.stringify(payload, null, 2))
    mainLog.info('[interrupted-sessions] recorded', { count: entries.length })
  } catch (error) {
    mainLog.error('[interrupted-sessions] failed to write record:', error)
  }
}

/**
 * Read and CLEAR the quit-time record (startup only). Invalid entries are
 * dropped; the file is removed even when unreadable so one broken write can
 * never wedge every later launch. Returns [] when there is no record.
 */
export function consumeInterruptedSessions(): InterruptedSessionRecord[] {
  try {
    if (!existsSync(INTERRUPTED_SESSIONS_FILE)) return []
    let entries: unknown = []
    try {
      const raw = readJsonFileSync<InterruptedSessionsFile>(INTERRUPTED_SESSIONS_FILE)
      entries = raw?.sessions
    } catch (parseError) {
      mainLog.error('[interrupted-sessions] record unreadable, discarding:', parseError)
    }
    const records = Array.isArray(entries) ? entries.filter(isValidRecord) : []
    try {
      unlinkSync(INTERRUPTED_SESSIONS_FILE)
    } catch (unlinkError) {
      mainLog.error('[interrupted-sessions] failed to remove record file:', unlinkError)
    }
    if (records.length > 0) {
      mainLog.info('[interrupted-sessions] consumed record', { count: records.length })
    }
    return records
  } catch (error) {
    mainLog.error('[interrupted-sessions] failed to consume record:', error)
    return []
  }
}

// ---------------------------------------------------------------------------
// POO-467 seam — bell「新动态 · 没跑成」metadata
// ---------------------------------------------------------------------------
// The interrupted markers above land in the chat transcripts; the bell needs
// a cross-session view. Until POO-467's own notification store lands, we
// persist ONE thing here: the freshest kind=failed dynamic per interrupted
// session, keyed `lastFresh`, with exactly the fields the bell row consumes
// (summary = the localized marker text, messageId, at). If POO-467's field
// names or storage layout differ at merge time, adapt THAT inside
// writeLastFreshNotifications below — the rest of this module and the
// before-quit/startup wiring must not change.

export interface LastFreshNotification {
  sessionId: string
  workspaceId: string
  kind: 'failed'
  /** Localized「上次这一轮没跑完：退出 Polo 时任务还在运行」text. */
  summary: string
  messageId: string
  at: number
}

interface LastFreshFile {
  lastFresh: LastFreshNotification[]
}

const LAST_FRESH_FILE = join(CONFIG_DIR, 'last-fresh-notifications.json')

/**
 * Persist the lastFresh metadata produced by the restart backfill.
 * Isolated POO-467 seam: replace the storage shape here when the bell lands.
 */
export function writeLastFreshNotifications(entries: readonly LastFreshNotification[]): void {
  if (entries.length === 0) return
  const payload: LastFreshFile = { lastFresh: [...entries] }
  try {
    atomicWriteFileSync(LAST_FRESH_FILE, JSON.stringify(payload, null, 2))
    mainLog.info('[interrupted-sessions] wrote lastFresh metadata', { count: entries.length })
  } catch (error) {
    mainLog.error('[interrupted-sessions] failed to write lastFresh metadata:', error)
  }
}
