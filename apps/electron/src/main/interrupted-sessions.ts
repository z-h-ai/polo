import { existsSync, unlinkSync } from 'fs'
import { join } from 'path'
import { atomicWriteFileSync, readJsonFileSync } from '@polo-ai/shared/utils/files'
import { CONFIG_DIR } from '@polo-ai/shared/config/paths'
import { mainLog } from './logger'

/**
 * POO-469 — record of sessions that were still processing when the app quit.
 *
 * Written at the TOP of the before-quit cleanup chain (right after the quit
 * passes the confirm gate — an unconfirmed quit never reaches the cleanup),
 * BEFORE any runtime teardown step. Acceptance fix (真机 E2E NT-LIFE-02): the
 * snapshot previously ran just before `flushAllSessions()`, AFTER
 * `shutdownLocalAppRuntime` / `shutdownCliManagedBrokers` — teardown steps
 * that stop the runtimes a turn may be running on, settling its processing
 * state before the snapshot ever read it, so the record was written empty
 * (`{"sessions":[]}`) even with a task running. Early is the contract: the
 * only cost is a task that completes by itself during the remaining chain
 * being marked interrupted (cosmetic), while the late position silently lost
 * every task the teardown steps themselves killed.
 *
 * On the next launch the file is consumed: every recorded session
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
 * One entry of the structural view below — mirrors ActiveSessionInfo's
 * status union (SessionProcessingStatus) without importing server-core.
 */
export interface QuitActiveSessionInfo {
  sessionId: string
  workspaceId: string
  status: 'idle' | 'processing' | 'waiting_input' | 'error' | 'completed'
}

/**
 * Structural view of the SessionManager surface the quit chain needs — keeps
 * this module decoupled from the SessionManager class (tests use a fake).
 * `status` follows getActiveSessionsInfo's contract: `processing` while the
 * turn is live, `idle` once the user requested a stop (manual stops must not
 * be recorded).
 */
export interface QuitActiveSessionsSource {
  getActiveSessionsInfo(): ReadonlyArray<QuitActiveSessionInfo>
}

/**
 * Snapshot the still-processing sessions for a quit that is GOING TO happen.
 * Called at the TOP of the before-quit cleanup chain — before any runtime
 * teardown can settle a turn out from under the snapshot (see the module
 * header). No session manager (degenerate boot) → nothing to record. A
 * throwing snapshot source is logged and skipped: best-effort, the chain must
 * keep running. Still overwrites the file with an empty list when nothing was
 * processing (stale records never survive a completed quit).
 */
export function recordProcessingSessionsForQuit(sessionManager: QuitActiveSessionsSource | null | undefined): void {
  if (!sessionManager) return
  let infos: ReturnType<QuitActiveSessionsSource['getActiveSessionsInfo']>
  try {
    infos = sessionManager.getActiveSessionsInfo()
  } catch (error) {
    mainLog.error('[interrupted-sessions] failed to snapshot active sessions at quit:', error)
    return
  }
  recordInterruptedSessions(
    infos
      .filter(info => info.status === 'processing')
      .map(info => ({
        sessionId: info.sessionId,
        workspaceId: info.workspaceId,
        at: Date.now(),
      })),
  )
}

/**
 * Roll the record back when the quit ends up NOT happening (local-app-runtime
 * / cli-broker cancel, cleanup-chain failure — the app keeps running). The
 * record must only describe a quit that actually stopped the tasks; a
 * cancelled quit that kept the file would mark sessions interrupted that are
 * still alive. Best-effort, never throws.
 */
export function clearInterruptedSessionsRecord(): void {
  try {
    if (existsSync(INTERRUPTED_SESSIONS_FILE)) unlinkSync(INTERRUPTED_SESSIONS_FILE)
  } catch (error) {
    mainLog.error('[interrupted-sessions] failed to clear record:', error)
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
