/**
 * Always-on diagnostic event log (POO-222 K1 · OBS-LOG-01/02/03).
 *
 * A JSONL writer for the desktop main process, deliberately separate from the
 * debug logger: production builds write it too, it records structured events
 * only (never request/response bodies, prompts, passwords, codes or tokens),
 * rotates by size and keeps a fixed total cap.
 *
 * Safety model:
 * - Inert until `enableDiagLog()` runs (Electron main does this at startup, via
 *   `startDiagRun`). Tests, the WebUI server and the CLI never touch the
 *   user's `~/.polo-ai`.
 * - Never throws. A failed write is counted and dropped; it cannot affect any
 *   feature.
 * - Field whitelist per event name plus value scrubbing (`sanitize.ts`): a
 *   field the event does not declare is dropped even if a caller passes it.
 *
 * Main-process only (node:fs). The renderer reaches the tail through IPC.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CONFIG_DIR } from '../config/paths.ts';
import { setAdminRequestObserver, type AdminRequestFailureObservation } from '../admin/client.ts';
import { coerceDiagField, type DiagFieldValue } from './sanitize.ts';
import { recordRecentAdminFailure } from './recent-failures.ts';

export const DIAG_LOG_MAX_FILE_BYTES = 2 * 1024 * 1024;
/** Rotated files kept besides the live one: diag.log.1, diag.log.2 → ≤ 6 MB total. */
export const DIAG_LOG_MAX_ROTATED_FILES = 2;
export const DIAG_LOG_DEFAULT_PATH = join(CONFIG_DIR, 'logs', 'diag.log');
const RUN_MARKER_FILE_NAME = '.diag-running';

/**
 * Field whitelist. Every event may only carry the fields listed here; the
 * writer drops anything else at runtime (the TypeScript input type is derived
 * from this table but callers can still cast around it).
 */
const EVENT_FIELDS = {
  app_start: ['version', 'build', 'os', 'osRelease', 'arch', 'packaged', 'prevRunExit'],
  app_prev_run_abnormal_exit: ['lastStartAt'],
  app_clean_shutdown: ['reason'],
  admin_login_started: ['method'],
  admin_login_server_result: ['method', 'ok', 'errorCode', 'status', 'requestId', 'durationMs'],
  admin_login_local_save: ['ok', 'errorCode'],
  admin_login_finished: ['method', 'ok', 'errorCode', 'status', 'requestId'],
  admin_post_login_sync_failed: ['errorCode', 'status', 'requestId'],
  admin_logout: ['ok', 'errorCode'],
  // POO-227: the signed-in session ended and the tokens are gone — on any
  // path, not only LOGOUT. `reason` is the call site's fixed code only.
  admin_session_ended: ['reason'],
  // POO-224 K5: the injected desktop identity was refused, so no request of
  // this run carries `x-polo-client`. `reason` is a segment category only.
  admin_client_identity_rejected: ['reason'],
  admin_request_failed: ['method', 'pathTemplate', 'status', 'errorCode', 'requestId', 'traceId', 'durationMs'],
  // POO-226 K3: one-click feedback. Counts and codes only — never the
  // description, never attachment content. `anonymous` records whether the
  // stored token was refused and the package went without it.
  support_report_submitted: ['anonymous', 'category', 'attachmentCount', 'attachmentBytes', 'ok', 'errorCode', 'status', 'requestId', 'reportNumber', 'durationMs'],
  // POO-226 OBS-FB-05: the diagnostics page probes the public auth config.
  support_connectivity_check: ['ok', 'status', 'errorCode', 'requestId', 'durationMs'],
  credential_check: ['healthy', 'issueTypes'],
  // POO-222 K4 (OBS-RPT-05): one line at startup recording whether the
  // reporting endpoint is configured and whether the user's toggle is on —
  // answers "why is nothing being reported" without opening a debugger.
  error_reporting_status: ['configured', 'enabled'],
  // POO-222 K4: "back up and reset" outcome. Counts and codes only — never
  // the backup paths or any store content.
  credential_store_reset: ['ok', 'errorCode', 'backupCount'],
  app_update: ['stage', 'currentVersion', 'latestVersion'],
  billing_entry_quarantined: ['kind', 'phase', 'errorCode', 'status'],
} as const;

export type DiagEventName = keyof typeof EVENT_FIELDS;

export type DiagEventInput = {
  [K in DiagEventName]: { event: K } & Partial<Record<(typeof EVENT_FIELDS)[K][number], DiagFieldValue>>;
}[DiagEventName];

export interface DiagLogRecord {
  ts: string;
  event: DiagEventName;
  [field: string]: string | number | boolean | readonly string[] | undefined;
}

export type DiagPrevRunExit = 'first_run' | 'clean' | 'abnormal';

export interface DiagAppInfo {
  version: string;
  build: string;
  os: string;
  osRelease: string;
  arch: string;
  packaged: boolean;
}

export interface DiagLogOptions {
  /** Defaults to `<CONFIG_DIR>/logs/diag.log`. */
  filePath?: string;
  maxFileBytes?: number;
  maxRotatedFiles?: number;
}

interface DiagLogState {
  enabled: boolean;
  filePath: string;
  markerPath: string;
  maxFileBytes: number;
  maxRotatedFiles: number;
  /** Bytes in the live file; `-1` until the first write stats it. */
  currentBytes: number;
  /** Writes dropped because of an I/O or serialization failure. In-memory only. */
  dropped: number;
  listeners: Set<(record: DiagLogRecord) => void>;
}

const state: DiagLogState = {
  enabled: false,
  filePath: DIAG_LOG_DEFAULT_PATH,
  markerPath: join(dirname(DIAG_LOG_DEFAULT_PATH), RUN_MARKER_FILE_NAME),
  maxFileBytes: DIAG_LOG_MAX_FILE_BYTES,
  maxRotatedFiles: DIAG_LOG_MAX_ROTATED_FILES,
  currentBytes: -1,
  dropped: 0,
  listeners: new Set(),
};

export function getDiagLogPath(): string {
  return state.filePath;
}

export function isDiagLogEnabled(): boolean {
  return state.enabled;
}

/** Number of events dropped by a failed write since the log was enabled. */
export function getDiagDroppedCount(): number {
  return state.dropped;
}

/**
 * Subscribe to every record that is actually written. K4 uses this to forward
 * business failures to error reporting without re-deriving them. Returns an
 * unsubscribe function. Listeners are isolated: one throwing listener never
 * affects the write or the other listeners.
 */
export function onDiagEvent(listener: (record: DiagLogRecord) => void): () => void {
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

/**
 * Turn the writer on and install the admin request observer. Idempotent: a
 * second call keeps the first configuration.
 */
export function enableDiagLog(options: DiagLogOptions = {}): void {
  if (state.enabled) return;
  const filePath = options.filePath ?? DIAG_LOG_DEFAULT_PATH;
  const maxRotatedFiles = clampInteger(options.maxRotatedFiles, DIAG_LOG_MAX_ROTATED_FILES, 0, 10);
  state.filePath = filePath;
  state.markerPath = join(dirname(filePath), RUN_MARKER_FILE_NAME);
  state.maxFileBytes = clampInteger(options.maxFileBytes, DIAG_LOG_MAX_FILE_BYTES, 1024, 64 * 1024 * 1024);
  state.maxRotatedFiles = maxRotatedFiles;
  state.currentBytes = -1;
  state.dropped = 0;
  state.enabled = true;
  setAdminRequestObserver(recordAdminRequestFailure);
}

/** Turn the writer off, uninstall the observer and forget the configuration. */
export function disableDiagLog(): void {
  setAdminRequestObserver(null);
  state.enabled = false;
  state.filePath = DIAG_LOG_DEFAULT_PATH;
  state.markerPath = join(dirname(DIAG_LOG_DEFAULT_PATH), RUN_MARKER_FILE_NAME);
  state.maxFileBytes = DIAG_LOG_MAX_FILE_BYTES;
  state.maxRotatedFiles = DIAG_LOG_MAX_ROTATED_FILES;
  state.currentBytes = -1;
  state.dropped = 0;
}

function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function recordAdminRequestFailure(observation: AdminRequestFailureObservation): void {
  try {
    recordRecentAdminFailure(observation);
    writeDiagEvent({ event: 'admin_request_failed', ...observation });
  } catch {
    // Observation is best-effort; it must never surface to the request path.
  }
}

/**
 * Write one event. No-op while disabled; drops the event on any failure.
 */
export function writeDiagEvent(input: DiagEventInput): void {
  if (!state.enabled) return;
  try {
    const record: DiagLogRecord = { ts: new Date().toISOString(), event: input.event };
    for (const field of EVENT_FIELDS[input.event]) {
      const value = coerceDiagField((input as Record<string, unknown>)[field]);
      if (value !== undefined) record[field] = value;
    }
    appendLine(`${JSON.stringify(record)}\n`);
    notify(record);
  } catch {
    state.dropped += 1;
  }
}

function notify(record: DiagLogRecord): void {
  for (const listener of state.listeners) {
    try {
      listener(record);
    } catch {
      // A listener cannot be allowed to break logging.
    }
  }
}

function appendLine(line: string): void {
  mkdirSync(dirname(state.filePath), { recursive: true });
  const bytes = Buffer.byteLength(line, 'utf8');
  if (state.currentBytes < 0) {
    state.currentBytes = existsSync(state.filePath) ? statSync(state.filePath).size : 0;
  }
  if (state.currentBytes > 0 && state.currentBytes + bytes > state.maxFileBytes) {
    rotate();
  }
  appendFileSync(state.filePath, line, 'utf8');
  state.currentBytes += bytes;
}

function rotate(): void {
  const { filePath, maxRotatedFiles } = state;
  if (maxRotatedFiles === 0) {
    // No history kept: the live file is simply started over.
    rmSync(filePath, { force: true });
    state.currentBytes = 0;
    return;
  }
  for (let index = maxRotatedFiles; index >= 1; index -= 1) {
    const source = index === 1 ? filePath : `${filePath}.${index - 1}`;
    if (!existsSync(source)) continue;
    const target = `${filePath}.${index}`;
    rmSync(target, { force: true });
    renameSync(source, target);
  }
  state.currentBytes = 0;
}

/**
 * Last `maxLines` records, oldest first, spanning rotated files when the live
 * file is shorter. Intended for the feedback package (K3) and the diagnostics
 * page. Returns an empty list on any read failure.
 */
export function readDiagTail(maxLines = 200): string[] {
  const limit = clampInteger(maxLines, 200, 1, 10_000);
  const lines: string[] = [];
  try {
    for (let index = 0; index <= state.maxRotatedFiles && lines.length < limit; index += 1) {
      const file = index === 0 ? state.filePath : `${state.filePath}.${index}`;
      if (!existsSync(file)) break;
      const fileLines = readFileSync(file, 'utf8').split('\n').filter(line => line.length > 0);
      if (fileLines.length === 0) continue;
      lines.unshift(...fileLines.slice(-(limit - lines.length)));
    }
  } catch {
    return [];
  }
  return lines;
}

/**
 * Mark this run as started and report how the previous run ended.
 *
 * The marker file survives crashes, force quits and power loss (none of them
 * reach `will-quit`), while `endDiagRun` removes it on a clean exit. The
 * absence of a marker with an existing log therefore means a clean exit.
 */
export function beginDiagRun(): { prevRunExit: DiagPrevRunExit; lastStartAt?: string } {
  if (!state.enabled) return { prevRunExit: 'first_run' };
  try {
    mkdirSync(dirname(state.filePath), { recursive: true });
    let lastStartAt: string | undefined;
    if (existsSync(state.markerPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(state.markerPath, 'utf8'));
        const startedAt = (parsed as { startedAt?: unknown }).startedAt;
        if (typeof startedAt === 'string') lastStartAt = startedAt;
      } catch {
        // An unparsable marker still proves the previous run never ended cleanly.
      }
      writeMarker();
      return { prevRunExit: 'abnormal', ...(lastStartAt ? { lastStartAt } : {}) };
    }
    const prevRunExit: DiagPrevRunExit = existsSync(state.filePath) ? 'clean' : 'first_run';
    writeMarker();
    return { prevRunExit };
  } catch {
    return { prevRunExit: 'first_run' };
  }
}

function writeMarker(): void {
  writeFileSync(state.markerPath, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`, 'utf8');
}

/**
 * Record the clean exit and remove the marker so the next start does not
 * report an abnormal exit. Safe to call more than once.
 */
export function endDiagRun(reason: string): void {
  if (!state.enabled) return;
  try {
    writeDiagEvent({ event: 'app_clean_shutdown', reason });
  } catch {
    // Never surfaces.
  }
  try {
    rmSync(state.markerPath, { force: true });
  } catch {
    // The next run will report a false abnormal exit; harmless.
  }
}

/**
 * Enable the log, write the start record and report an abnormal previous exit.
 * Single entry point for the Electron main process; returns how the previous
 * run ended so the caller can act on it.
 */
export function startDiagRun(app: DiagAppInfo, options: DiagLogOptions = {}): { prevRunExit: DiagPrevRunExit; lastStartAt?: string } {
  enableDiagLog(options);
  const run = beginDiagRun();
  writeDiagEvent({ event: 'app_start', ...app, prevRunExit: run.prevRunExit });
  if (run.prevRunExit === 'abnormal') {
    writeDiagEvent({ event: 'app_prev_run_abnormal_exit', lastStartAt: run.lastStartAt });
  }
  return run;
}
