/**
 * POO-223 K1 · OBS-LOG-01/02/03 — diagnostic log writer, rotation, run
 * marker, admin request observer wiring and the secret scan.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resetDeviceIdentityForTests } from '../../device-identity.ts';
import { ADMIN_TRACE_ID_HEADER_NAME, ADMIN_TRACE_ID_PATTERN, AdminClient, setAdminRequestObserver } from '../../admin/client.ts';
import { AdminError } from '../../admin/types.ts';
import {
  DIAG_LOG_MAX_FILE_BYTES,
  DIAG_LOG_MAX_ROTATED_FILES,
  COALESCE_GLOBAL_BUDGET,
  COALESCE_PASS_THROUGH,
  COALESCE_WINDOW_MS,
  beginDiagRun,
  disableDiagLog,
  enableDiagLog,
  endDiagRun,
  flushCoalescedDiagEvents,
  getDiagCoalesceStatsForTests,
  getDiagDroppedCount,
  getDiagLogPath,
  isDiagLogEnabled,
  onDiagEvent,
  readDiagTail,
  resetDiagCoalesceStateForTests,
  startDiagRun,
  TURN_TIMING_STOP_REASONS,
  writeDiagEvent,
  normalizeTurnTimingRecord,
  TURN_TIMING_VERSION,
} from '../diag-log.ts';
import { clearRecentAdminFailures, getRecentAdminFailures, RECENT_ADMIN_FAILURE_LIMIT } from '../recent-failures.ts';
import { pathlessDiagSummary, redactDeep, scrubDiagString, toAdminPathTemplate } from '../sanitize.ts';

const tempDirs: string[] = [];

function tempLogPath(prefix = 'polo-diag-log-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return join(dir, 'logs', 'diag.log');
}

function readAllLines(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

const originalFetch = globalThis.fetch;

// POO-314 review F4: the observer-wiring tests drive the real client through
// the refresh boundary, which mints and persists the device identity. Sandbox
// POLO_AI_CONFIG_DIR at a per-test mkdtemp dir so the suite never writes
// device-identity.json into the real ~/.polo-ai.
let configDirSandbox: string;
let previousConfigDir: string | undefined;

beforeEach(() => {
  previousConfigDir = process.env.POLO_AI_CONFIG_DIR;
  configDirSandbox = mkdtempSync(join(tmpdir(), 'polo-diag-log-config-'));
  process.env.POLO_AI_CONFIG_DIR = configDirSandbox;
  resetDeviceIdentityForTests();
});

afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
  else process.env.POLO_AI_CONFIG_DIR = previousConfigDir;
  resetDeviceIdentityForTests();
  rmSync(configDirSandbox, { recursive: true, force: true });
});

afterEach(() => {
  // OBS-LOG-01 guard, checked before the teardown clears the configuration: an
  // enabled writer must point inside a temp dir made by `tempLogPath`, never
  // at the real ~/.polo-ai.
  const enabledPath = isDiagLogEnabled() ? getDiagLogPath() : null;
  disableDiagLog();
  clearRecentAdminFailures();
  setAdminRequestObserver(null);
  globalThis.fetch = originalFetch;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (enabledPath !== null) {
    expect(enabledPath.startsWith(join(tmpdir(), 'polo-diag-log-'))).toBe(true);
  }
});

// Fixtures that must never survive into the log (OBS-LOG-03). `knownSecrets`
// are exact values; `secretPatterns` catch anything shaped like a secret even
// if a caller passes it under an innocent-looking field.
const knownSecrets = {
  password: 'CorrectHorseBattery!',
  verificationCode: '739104',
  accessToken: 'access-token-zq8w7y6x5v4u3t2s1r0q',
  refreshToken: 'refresh-token-0o9i8u7y6t5r4e3w2q1p',
  apiKey: 'sk-ant-api03-QwErTyUiOpAsDfGhJkLzXcVbNm1234567890',
  phone: '13812345678',
  conversation: 'Please summarize the quarterly pricing table I pasted earlier',
} as const;

const secretPatterns: ReadonlyArray<[string, RegExp]> = [
  ['mainland mobile number', /(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/],
  ['bearer credential', /\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]+/],
  ['vendor API key', /\b(?:sk|pk|rk)[-_](?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/],
  ['long hex digest', /\b[A-Fa-f0-9]{32,}\b/],
  ['email address', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
];

function scanForSecrets(text: string): string[] {
  const findings: string[] = [];
  for (const [label, value] of Object.entries(knownSecrets)) {
    if (text.includes(value)) findings.push(`known ${label} present`);
  }
  for (const [label, pattern] of secretPatterns) {
    if (pattern.test(text)) findings.push(`${label} pattern present`);
  }
  return findings;
}

/** What the real default target looks like, so a test can prove it changed nothing. */
function snapshotFile(path: string): { exists: boolean; size?: number; mtimeMs?: number } {
  if (!existsSync(path)) return { exists: false };
  const stat = statSync(path);
  return { exists: true, size: stat.size, mtimeMs: stat.mtimeMs };
}

describe('diagnostic log writer (OBS-LOG-01)', () => {
  it('is inert until enabled so tests and non-desktop runtimes never touch ~/.polo-ai', () => {
    expect(isDiagLogEnabled()).toBe(false);
    // Snapshot the real default target instead of asserting it is absent: on a
    // machine whose desktop app already wrote it, the guarantee is still that
    // an inert writer changes nothing there.
    const before = snapshotFile(getDiagLogPath());
    writeDiagEvent({ event: 'app_start', version: '0.0.0', build: 'dev', os: 'test', osRelease: '0', arch: 'test', packaged: false, prevRunExit: 'first_run' });
    expect(snapshotFile(getDiagLogPath())).toEqual(before);
    expect(beginDiagRun()).toEqual({ prevRunExit: 'first_run' });
    expect(snapshotFile(getDiagLogPath())).toEqual(before);
  });

  it('writes one JSON object per line with a timestamp and the event name', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({ event: 'credential_check', healthy: false, issueTypes: ['file_corrupted'] });
    writeDiagEvent({ event: 'admin_login_started', method: 'password' });

    const lines = readAllLines(filePath);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual({
      ts: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      event: 'credential_check',
      healthy: false,
      issueTypes: ['file_corrupted'],
    });
    expect(lines[1]).toEqual({ ts: expect.any(String), event: 'admin_login_started', method: 'password' });
  });

  it('drops fields the event does not declare, including credentials passed by mistake', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'admin_login_finished',
      method: 'password',
      ok: false,
      errorCode: 'UNKNOWN_ERROR',
      // Everything below is NOT in the admin_login_finished whitelist.
      identifier: knownSecrets.phone,
      password: knownSecrets.password,
      code: knownSecrets.verificationCode,
      accessToken: knownSecrets.accessToken,
      body: { identifier: knownSecrets.phone, password: knownSecrets.password },
      message: knownSecrets.conversation,
      headers: { Authorization: `Bearer ${knownSecrets.accessToken}` },
    } as never);

    const lines = readAllLines(filePath);
    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0]!).sort()).toEqual(['errorCode', 'event', 'method', 'ok', 'ts']);
    expect(scanForSecrets(readFileSync(filePath, 'utf8'))).toEqual([]);
  });

  it('scrubs declared string fields that carry secret-shaped values', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'admin_request_failed',
      method: 'POST',
      pathTemplate: `/api/auth/phone/verify?phone=${knownSecrets.phone}&code=${knownSecrets.verificationCode}`,
      errorCode: `Bearer ${knownSecrets.accessToken}`,
      requestId: `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c`,
      durationMs: 12,
    });

    const [line] = readAllLines(filePath);
    expect(line).toEqual({
      ts: expect.any(String),
      event: 'admin_request_failed',
      method: 'POST',
      pathTemplate: '/api/auth/phone/verify',
      errorCode: 'Bearer [REDACTED]',
      requestId: '[REDACTED_TOKEN]',
      durationMs: 12,
    });
    expect(scanForSecrets(readFileSync(filePath, 'utf8'))).toEqual([]);
  });

  it('keeps legitimate request ids, versions and durations intact', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    const requestId = 'req_5f2c9d1e-8a4b-4c3d-9e7f-0a1b2c3d4e5f';
    writeDiagEvent({ event: 'admin_request_failed', method: 'GET', pathTemplate: '/api/me', errorCode: 'SERVER_ERROR', status: 503, requestId, durationMs: 1500 });
    writeDiagEvent({ event: 'app_update', stage: 'available', currentVersion: '0.33.2', latestVersion: '0.34.0' });
    writeDiagEvent({ event: 'app_start', version: '0.33.2', build: '1042', os: 'darwin', osRelease: '25.6.0', arch: 'arm64', packaged: true, prevRunExit: 'clean' });

    const lines = readAllLines(filePath);
    expect(lines[0]).toMatchObject({ requestId, status: 503, durationMs: 1500, pathTemplate: '/api/me' });
    expect(lines[1]).toMatchObject({ currentVersion: '0.33.2', latestVersion: '0.34.0' });
    expect(lines[2]).toMatchObject({ version: '0.33.2', build: '1042', osRelease: '25.6.0', arch: 'arm64', prevRunExit: 'clean' });
  });

  it('persists error_reporting_status with configured/enabled only (POO-222 K4, OBS-RPT-05)', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'error_reporting_status',
      configured: true,
      enabled: false,
      // Not whitelisted: the ingest URL itself and anything else.
      ingestUrl: 'http://key@reporting.example.test/1',
      reason: knownSecrets.conversation,
    } as never);

    const lines = readAllLines(filePath);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({ ts: expect.any(String), event: 'error_reporting_status', configured: true, enabled: false });
    expect(scanForSecrets(readFileSync(filePath, 'utf8'))).toEqual([]);
  });

  it('persists credential_store_reset with outcome fields only, never paths or content (POO-222 K4)', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'credential_store_reset',
      ok: false,
      errorCode: 'CREDENTIAL_BACKUP_FAILED',
      backupCount: 2,
      // Not whitelisted: where the backups went or what was in the store.
      backupPath: `/Users/x/.polo-ai/backups/credentials.enc.${knownSecrets.phone}.bak`,
      content: knownSecrets.password,
    } as never);

    const lines = readAllLines(filePath);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({ ts: expect.any(String), event: 'credential_store_reset', ok: false, errorCode: 'CREDENTIAL_BACKUP_FAILED', backupCount: 2 });
    expect(scanForSecrets(readFileSync(filePath, 'utf8'))).toEqual([]);
  });

  it('persists one config_recovered per recovery outcome with the correct source (POO-579 WSID-11, review 10)', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    // The three recovery outcomes, each landing exactly one record:
    // backup restore and anchor claims are silent to the user but diagnosed;
    // `created` (nothing recoverable, e.g. a deliberate reset marker guarding
    // the remnants) carries the fixed reason token.
    writeDiagEvent({ event: 'config_recovered', source: 'recovered_backup' });
    writeDiagEvent({ event: 'config_recovered', source: 'claimed_anchors' });
    writeDiagEvent({ event: 'config_recovered', source: 'created', reason: 'reset-marker' });
    // Not whitelisted: any path or identity detail a caller might slip in.
    writeDiagEvent({
      event: 'config_recovered',
      source: 'claimed_unique',
      reason: 'lone-unanchored-data-dir',
      workspaceId: `secret-${knownSecrets.phone}`,
      configPath: `/Users/x/.polo-ai/config.json`,
    } as never);

    const lines = readAllLines(filePath);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toEqual({ ts: expect.any(String), event: 'config_recovered', source: 'recovered_backup' });
    expect(lines[1]).toEqual({ ts: expect.any(String), event: 'config_recovered', source: 'claimed_anchors' });
    expect(lines[2]).toEqual({ ts: expect.any(String), event: 'config_recovered', source: 'created', reason: 'reset-marker' });
    expect(lines[3]).toEqual({ ts: expect.any(String), event: 'config_recovered', source: 'claimed_unique', reason: 'lone-unanchored-data-dir' });
    expect(scanForSecrets(readFileSync(filePath, 'utf8'))).toEqual([]);
  });

  it('persists default_project_ensure with outcome fields only, never the project name or id (POO-240 P7)', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'default_project_ensure',
      spaceKind: 'enterprise',
      outcome: 'aborted',
      reason: 'create-failed',
      errorCode: 'prj_validation_error',
      status: 409,
      durationMs: 812,
      // Not whitelisted: the project name and the target project id.
      name: `默认项目 ${knownSecrets.phone}`,
      targetProjectId: 'proj-secret',
    } as never);

    const lines = readAllLines(filePath);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({
      ts: expect.any(String),
      event: 'default_project_ensure',
      spaceKind: 'enterprise',
      outcome: 'aborted',
      reason: 'create-failed',
      errorCode: 'prj_validation_error',
      status: 409,
      durationMs: 812,
    });
    expect(scanForSecrets(readFileSync(filePath, 'utf8'))).toEqual([]);
  });

  it('persists agent_warm_adopted with the outcome and the fixed reason token only (POO-438)', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    // A true adoption carries NO reason — the reason enum is refusal-only.
    writeDiagEvent({ event: 'agent_warm_adopted', adopted: true });
    writeDiagEvent({ event: 'agent_warm_adopted', adopted: false, reason: 'fingerprint_mismatch' });
    // Not whitelisted: anything beyond `adopted` + the fixed `reason` token —
    // the slot fingerprint, the cwd, a free-text excuse, a secret by mistake.
    writeDiagEvent({
      event: 'agent_warm_adopted',
      adopted: false,
      reason: 'no_warm_child',
      fingerprint: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b822cd15d6c15b0f00a08',
      cwd: '/Users/alice/Projects/secret-roadmap',
      detail: `Bearer ${knownSecrets.accessToken}`,
    } as never);

    const lines = readAllLines(filePath);
    expect(lines).toEqual([
      { ts: expect.any(String), event: 'agent_warm_adopted', adopted: true },
      { ts: expect.any(String), event: 'agent_warm_adopted', adopted: false, reason: 'fingerprint_mismatch' },
      { ts: expect.any(String), event: 'agent_warm_adopted', adopted: false, reason: 'no_warm_child' },
    ]);
    expect(scanForSecrets(readFileSync(filePath, 'utf8'))).toEqual([]);
  });

  it('persists admin_client_identity_rejected with its reason category only (POO-224 K5)', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    // A caller that smuggles the refused value, a platform string or a secret
    // next to the category: none of it is in the whitelist, so none of it
    // reaches disk.
    writeDiagEvent({
      event: 'admin_client_identity_rejected',
      reason: 'version',
      version: '0.33.2-beta+dirty.7f3a9c2',
      os: 'darwin',
      arch: 'arm64',
      message: `Bearer ${knownSecrets.accessToken}`,
    } as never);
    writeDiagEvent({ event: 'admin_client_identity_rejected', reason: 'platform_or_arch' });

    const lines = readAllLines(filePath);
    expect(lines).toEqual([
      { ts: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/), event: 'admin_client_identity_rejected', reason: 'version' },
      { ts: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/), event: 'admin_client_identity_rejected', reason: 'platform_or_arch' },
    ]);
    const raw = readFileSync(filePath, 'utf8');
    expect(raw).not.toContain('0.33.2');
    expect(raw).not.toContain('darwin');
    expect(scanForSecrets(raw)).toEqual([]);
  });

  it('drops non-finite numbers, nested objects and over-long arrays', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'admin_request_failed',
      method: 'GET',
      pathTemplate: '/api/me',
      errorCode: 'TIMEOUT',
      durationMs: Number.NaN,
      status: Number.POSITIVE_INFINITY,
    } as never);
    writeDiagEvent({ event: 'credential_check', healthy: true, issueTypes: Array.from({ length: 40 }, (_, index) => `issue_${index}`) });

    const lines = readAllLines(filePath);
    expect(lines[0]).toEqual({ ts: expect.any(String), event: 'admin_request_failed', method: 'GET', pathTemplate: '/api/me', errorCode: 'TIMEOUT' });
    expect((lines[1]!.issueTypes as string[]).length).toBeLessThanOrEqual(20);
  });

  it('never throws when the log cannot be written and counts the drop', () => {
    // A regular file where the log directory should be: every write fails on
    // mkdir, and the path still lives under this test's temp dir.
    const tempRoot = dirname(dirname(tempLogPath()));
    writeFileSync(join(tempRoot, 'blocker'), 'not a directory');
    enableDiagLog({ filePath: join(tempRoot, 'blocker', 'diag.log') });
    expect(() => writeDiagEvent({ event: 'admin_login_started', method: 'password' })).not.toThrow();
    expect(getDiagDroppedCount()).toBe(1);
    expect(() => beginDiagRun()).not.toThrow();
    expect(() => endDiagRun('test')).not.toThrow();
  });

  it('notifies listeners with the written record and isolates a throwing listener', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    const seen: string[] = [];
    const unsubscribe = onDiagEvent(record => {
      seen.push(record.event);
      throw new Error('listener blew up');
    });
    onDiagEvent(record => seen.push(`second:${record.event}`));
    writeDiagEvent({ event: 'admin_login_started', method: 'password' });
    unsubscribe();
    writeDiagEvent({ event: 'admin_logout', ok: true });

    expect(seen).toEqual(['admin_login_started', 'second:admin_login_started', 'second:admin_logout']);
    expect(readAllLines(filePath)).toHaveLength(2);
    expect(getDiagDroppedCount()).toBe(0);
  });
});

describe('diagnostic log rotation and total cap (OBS-LOG-01)', () => {
  const line = () => JSON.stringify({ ts: new Date().toISOString(), event: 'admin_login_started', method: 'password' }) + '\n';

  it('rotates by size, keeps the configured number of rotated files and never exceeds the cap', () => {
    const filePath = tempLogPath();
    const maxFileBytes = 1024;
    enableDiagLog({ filePath, maxFileBytes, maxRotatedFiles: 2 });
    // ~90 bytes per line → 12 lines ≈ 1.1 KB, 3 files hold ~34 lines.
    for (let index = 0; index < 60; index += 1) writeDiagEvent({ event: 'admin_login_started', method: 'password' });

    const dir = join(filePath, '..');
    expect(readdirSync(dir).sort()).toEqual(['.diag-running', 'diag.log', 'diag.log.1', 'diag.log.2'].sort().filter(name => name !== '.diag-running' || existsSync(join(dir, '.diag-running'))));
    for (const name of ['diag.log', 'diag.log.1', 'diag.log.2']) {
      const size = statSync(join(dir, name)).size;
      expect(size).toBeGreaterThan(0);
      expect(size).toBeLessThanOrEqual(maxFileBytes + Buffer.byteLength(line()));
    }
    const total = ['diag.log', 'diag.log.1', 'diag.log.2']
      .reduce((sum, name) => sum + statSync(join(dir, name)).size, 0);
    expect(total).toBeLessThanOrEqual(3 * (maxFileBytes + Buffer.byteLength(line())));
    // Newest lines are in the live file; the oldest surviving line is in .2.
    expect(readAllLines(join(dir, 'diag.log')).length).toBeGreaterThan(0);
    expect(readAllLines(join(dir, 'diag.log.2')).length).toBeGreaterThan(0);
  });

  it('starts the live file over when no rotated files are kept', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath, maxFileBytes: 1024, maxRotatedFiles: 0 });
    for (let index = 0; index < 60; index += 1) writeDiagEvent({ event: 'admin_login_started', method: 'password' });

    const dir = join(filePath, '..');
    expect(readdirSync(dir).filter(name => name.startsWith('diag.log'))).toEqual(['diag.log']);
    expect(statSync(filePath).size).toBeLessThanOrEqual(1024 + Buffer.byteLength(line()));
  });

  it('exposes defaults that bound the log to a few megabytes', () => {
    expect(DIAG_LOG_MAX_FILE_BYTES).toBe(2 * 1024 * 1024);
    expect(DIAG_LOG_MAX_ROTATED_FILES).toBe(2);
  });

  it('readDiagTail returns the newest lines oldest-first across rotated files', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath, maxFileBytes: 1024, maxRotatedFiles: 2 });
    // method is the only varying field; use it as a sequence marker. 20 lines
    // (~80 bytes each) span the live file and one rotated file at a 1 KB cap.
    for (let index = 0; index < 20; index += 1) {
      writeDiagEvent({ event: 'admin_login_started', method: `seq${String(index).padStart(3, '0')}` });
    }
    expect(existsSync(`${filePath}.1`)).toBe(true);
    const all = readDiagTail(1000).map(l => JSON.parse(l) as { method?: string });
    expect(all.map(line => line.method)).toEqual(Array.from({ length: 20 }, (_, index) => `seq${String(index).padStart(3, '0')}`));

    const tail = readDiagTail(5).map(l => (JSON.parse(l) as { method?: string }).method);
    expect(tail).toEqual(['seq015', 'seq016', 'seq017', 'seq018', 'seq019']);
  });

  it('readDiagTail never returns more than the files that survived rotation', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath, maxFileBytes: 1024, maxRotatedFiles: 1 });
    for (let index = 0; index < 40; index += 1) {
      writeDiagEvent({ event: 'admin_login_started', method: `seq${String(index).padStart(3, '0')}` });
    }
    const methods = readDiagTail(1000).map(l => (JSON.parse(l) as { method?: string }).method!);
    expect(methods.length).toBeLessThan(40);
    expect(methods.at(-1)).toBe('seq039');
    // Oldest first, no gaps in what survived.
    expect(methods).toEqual(methods.slice().sort());
  });

  it('readDiagTail returns an empty list when nothing was written', () => {
    enableDiagLog({ filePath: tempLogPath() });
    expect(readDiagTail()).toEqual([]);
  });
});

describe('previous-run exit signal (OBS-LOG-02)', () => {
  const appInfo = { version: '0.33.2', build: '1042', os: 'darwin', osRelease: '25.6.0', arch: 'arm64', packaged: true };

  it('reports first_run, then clean while the marker is removed on exit', () => {
    const filePath = tempLogPath();
    expect(startDiagRun(appInfo, { filePath })).toEqual({ prevRunExit: 'first_run' });
    endDiagRun('test');
    disableDiagLog();

    expect(startDiagRun(appInfo, { filePath })).toEqual({ prevRunExit: 'clean' });
    const lines = readAllLines(filePath);
    expect(lines.map(line => line.event)).toEqual(['app_start', 'app_clean_shutdown', 'app_start']);
    expect(lines[2]!.prevRunExit).toBe('clean');
    expect(lines.some(line => line.event === 'app_prev_run_abnormal_exit')).toBe(false);
  });

  it('reports abnormal with the previous start time when the marker was never cleared', () => {
    const filePath = tempLogPath();
    startDiagRun(appInfo, { filePath });
    // Simulate a crash: the process goes away without endDiagRun.
    disableDiagLog();

    const second = startDiagRun(appInfo, { filePath });
    expect(second.prevRunExit).toBe('abnormal');
    expect(typeof second.lastStartAt).toBe('string');

    const lines = readAllLines(filePath);
    expect(lines.map(line => line.event)).toEqual(['app_start', 'app_start', 'app_prev_run_abnormal_exit']);
    expect(lines[2]).toEqual({ ts: expect.any(String), event: 'app_prev_run_abnormal_exit', lastStartAt: second.lastStartAt });
  });

  it('treats an unparsable marker as an abnormal exit without a start time', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    mkdirSync(join(filePath, '..'), { recursive: true });
    writeFileSync(join(filePath, '..', '.diag-running'), 'not json', 'utf8');
    expect(beginDiagRun()).toEqual({ prevRunExit: 'abnormal' });
  });

  it('does not report an abnormal exit on the very first run', () => {
    const filePath = tempLogPath();
    startDiagRun(appInfo, { filePath });
    expect(readAllLines(filePath).some(line => line.event === 'app_prev_run_abnormal_exit')).toBe(false);
  });
});

describe('admin request observer wiring (OBS-LOG-02 / OBS-SRV-05)', () => {
  type FetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

  function installFetch(impl: FetchImpl): void {
    globalThis.fetch = impl as typeof globalThis.fetch;
  }

  function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', ...headers },
    });
  }

  function mockFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
    installFetch(async () => jsonResponse(status, body, headers));
  }

  it('records a failed request with route template, status, error code, request id, client trace id and duration', async () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    const requestId = 'req_5f2c9d1e-8a4b-4c3d-9e7f-0a1b2c3d4e5f';
    let sentTraceId: string | undefined;
    installFetch(async (_input: string | URL | Request, init?: RequestInit) => {
      sentTraceId = (init?.headers as Record<string, string> | undefined)?.[ADMIN_TRACE_ID_HEADER_NAME];
      return jsonResponse(503, { errorCode: 'SERVER_ERROR', message: 'upstream detail with token abc', requestId });
    });

    const client = new AdminClient('https://admin.example.com');
    await expect(client.getAuthConfig()).rejects.toBeInstanceOf(AdminError);

    // POO-224 K5: the client trace id that went out on the wire is the one recorded.
    expect(sentTraceId).toMatch(ADMIN_TRACE_ID_PATTERN);
    const [line] = readAllLines(filePath);
    expect(line).toEqual({
      ts: expect.any(String),
      event: 'admin_request_failed',
      method: 'GET',
      pathTemplate: '/api/auth/config',
      errorCode: 'SERVER_ERROR',
      status: 503,
      requestId,
      traceId: sentTraceId,
      durationMs: expect.any(Number),
    });
    expect(getRecentAdminFailures()).toEqual([{
      at: expect.any(String),
      method: 'GET',
      pathTemplate: '/api/auth/config',
      errorCode: 'SERVER_ERROR',
      status: 503,
      requestId,
      traceId: sentTraceId,
      durationMs: expect.any(Number),
    }]);
    expect(scanForSecrets(readFileSync(filePath, 'utf8'))).toEqual([]);
  });

  it('keeps client-error mirror refusals out of the ring and off admin_request_failed (POO-343 review P1-1)', async () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    mockFetch(404, { errorCode: 'NOT_FOUND', requestId: 'req_mirror_404' });

    // The mirror's own POST: refused by a polo-admin that predates POL-360.
    await expect(new AdminClient('https://admin.example.com').submitClientErrors([
      { occurredAt: new Date().toISOString(), level: 'error', kind: 'uncaught_exception', message: 'mirror probe' },
    ])).rejects.toMatchObject({ errorCode: 'NOT_FOUND', status: 404 });

    // No ring entry (50 mirror refusals must not evict real failures) and no
    // admin_request_failed record (the sink writes its own dedicated
    // error_event_sink_failed family per dropped batch).
    expect(getRecentAdminFailures()).toEqual([]);
    expect(existsSync(filePath)).toBe(false);

    // A real user request failing right after still lands — the ring stays
    // the user's, not the mirror's.
    mockFetch(500, { errorCode: 'SERVER_ERROR' });
    await expect(new AdminClient('https://admin.example.com').listOrganizations('token')).rejects.toBeInstanceOf(AdminError);
    expect(getRecentAdminFailures().map(entry => entry.pathTemplate)).toEqual(['/api/me/organizations']);
    expect(readAllLines(filePath).map(line => line.event)).toEqual(['admin_request_failed']);
  });

  it('keeps timing-upload failures out of the ring and off admin_request_failed (POO-437 review)', async () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    mockFetch(404, { errorCode: 'NOT_FOUND', requestId: 'req_timings_404' });

    // The timings upload's own POST: refused by a polo-admin that predates
    // the endpoint. Offline, one of these would otherwise fire per turn.
    await expect(new AdminClient('https://admin.example.com').submitClientTimings([
      {
        v: 1, appVersion: '0.83.0', platform: 'darwin-arm64', sessionKind: 'desktop', billing: 'none',
        newSession: false, modelFamily: 'unknown', stopReason: 'end_turn',
        sendToAgentReadyMs: null, agentReadyToChatStartingMs: null,
        chatStartingToFirstActivityMs: null, chatStartingToFirstTextMs: null,
        totalMs: 5, steps: 0, retries: 0, httpErrors: 0,
      },
    ])).rejects.toMatchObject({ errorCode: 'NOT_FOUND', status: 404 });

    // No ring entry and no admin_request_failed record: the upload is
    // background statistics traffic whose failures the sink swallows by
    // design — a 50-entry ring must keep the user's real failures.
    expect(getRecentAdminFailures()).toEqual([]);
    expect(existsSync(filePath)).toBe(false);

    // A real user request failing right after still lands.
    mockFetch(500, { errorCode: 'SERVER_ERROR' });
    await expect(new AdminClient('https://admin.example.com').listOrganizations('token')).rejects.toBeInstanceOf(AdminError);
    expect(getRecentAdminFailures().map(entry => entry.pathTemplate)).toEqual(['/api/me/organizations']);
    expect(readAllLines(filePath).map(line => line.event)).toEqual(['admin_request_failed']);
  });

  it('keeps the client trace id when the server echoes a different request id (OBS-SRV-05)', async () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    // The proxy did not pick up the trace header and minted its own id.
    const serverRequestId = 'req_00000000-0000-4000-8000-000000000000';
    let sentTraceId: string | undefined;
    installFetch(async (_input: string | URL | Request, init?: RequestInit) => {
      sentTraceId = (init?.headers as Record<string, string> | undefined)?.[ADMIN_TRACE_ID_HEADER_NAME];
      return jsonResponse(500, { errorCode: 'SERVER_ERROR' }, { 'x-request-id': serverRequestId });
    });

    await expect(new AdminClient('https://admin.example.com').getAuthConfig()).rejects.toBeInstanceOf(AdminError);

    expect(sentTraceId).not.toBe(serverRequestId);
    const [line] = readAllLines(filePath);
    expect(line).toMatchObject({ requestId: serverRequestId, traceId: sentTraceId });
    expect(getRecentAdminFailures()[0]).toMatchObject({ requestId: serverRequestId, traceId: sentTraceId });
    // Both survive the scrub verbatim — no redaction marker between them.
    const serialized = JSON.stringify(getRecentAdminFailures()[0]);
    expect(serialized).toContain(serverRequestId);
    expect(serialized).toContain(sentTraceId!);
    expect(serialized).not.toContain('[REDACTED');
  });

  it('prefers the proxy request-id header over the body and collapses ids in the path', async () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    mockFetch(404, { errorCode: 'NOT_FOUND', requestId: 'req_from_body' }, { 'x-request-id': 'req_from_header' });

    const client = new AdminClient('https://admin.example.com');
    await expect(client.listOrganizationMembers('expired', '11111111-2222-4333-8444-555555555555')).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });

    const [line] = readAllLines(filePath);
    expect(line).toMatchObject({ status: 404, requestId: 'req_from_header', pathTemplate: '/api/organizations/:id/members' });
    expect(readFileSync(filePath, 'utf8')).not.toContain('11111111-2222');
  });

  it('records transport failures without inventing a status or request id', async () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    installFetch(async () => { throw new TypeError('fetch failed'); });

    await expect(new AdminClient('https://admin.example.com').getAuthConfig()).rejects.toMatchObject({ errorCode: 'NETWORK_ERROR' });

    const [line] = readAllLines(filePath);
    expect(line).toEqual({
      ts: expect.any(String),
      event: 'admin_request_failed',
      method: 'GET',
      pathTemplate: '/api/auth/config',
      errorCode: 'NETWORK_ERROR',
      // Never reached the server, so no request id — but the client trace is kept.
      traceId: expect.stringMatching(ADMIN_TRACE_ID_PATTERN),
      durationMs: expect.any(Number),
    });
  });

  it('does not record a request that succeeds after a token refresh', async () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    let calls = 0;
    installFetch(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/auth/refresh')) {
        return jsonResponse(200, { accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 3600 });
      }
      calls += 1;
      return calls === 1
        ? jsonResponse(401, { errorCode: 'unauthorized' })
        : jsonResponse(200, { organizations: [] });
    });

    const refreshed: string[] = [];
    const client = new AdminClient('https://admin.example.com', {
      tokenStore: { getRefreshToken: () => 'refresh-1', onTokensRefreshed: tokens => { refreshed.push(tokens.accessToken); } },
    });
    await expect(client.listOrganizations('expired')).resolves.toEqual({ organizations: [] });
    expect(refreshed).toEqual(['new-access']);

    // Nothing failed, so not even the file is created.
    expect(existsSync(filePath)).toBe(false);
    expect(getRecentAdminFailures()).toEqual([]);
  });

  it('records both the failed refresh and the original request when refresh itself fails', async () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    installFetch(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return url.endsWith('/api/auth/refresh')
        ? jsonResponse(401, { errorCode: 'TOKEN_EXPIRED' })
        : jsonResponse(401, { errorCode: 'UNAUTHORIZED' });
    });

    const client = new AdminClient('https://admin.example.com', { tokenStore: { getRefreshToken: () => 'refresh-1' } });
    await expect(client.listOrganizations('expired')).rejects.toMatchObject({ errorCode: 'UNAUTHORIZED' });

    const lines = readAllLines(filePath);
    expect(lines.map(line => [line.pathTemplate, line.errorCode])).toEqual([
      ['/api/auth/refresh', 'TOKEN_EXPIRED'],
      ['/api/me/organizations', 'UNAUTHORIZED'],
    ]);
  });

  it('stops observing once the log is disabled', async () => {
    enableDiagLog({ filePath: tempLogPath() });
    disableDiagLog();
    mockFetch(500, { errorCode: 'SERVER_ERROR' });
    await expect(new AdminClient('https://admin.example.com').getAuthConfig()).rejects.toBeInstanceOf(AdminError);
    expect(getRecentAdminFailures()).toEqual([]);
  });

  it('keeps only the most recent failures in the ring', async () => {
    enableDiagLog({ filePath: tempLogPath(), maxFileBytes: 1024 * 1024 });
    mockFetch(500, { errorCode: 'SERVER_ERROR' });
    const client = new AdminClient('https://admin.example.com');
    for (let index = 0; index < RECENT_ADMIN_FAILURE_LIMIT + 10; index += 1) {
      await client.getAuthConfig().catch(() => undefined);
    }
    const failures = getRecentAdminFailures();
    expect(failures).toHaveLength(RECENT_ADMIN_FAILURE_LIMIT);
    expect(failures.every(failure => failure.errorCode === 'SERVER_ERROR' && failure.status === 500)).toBe(true);
  });
});

describe('sanitize helpers', () => {
  it('collapses identifier-like path segments into :id and drops the query string', () => {
    expect(toAdminPathTemplate('/api/organizations/11111111-2222-4333-8444-555555555555/members?phone=13812345678'))
      .toBe('/api/organizations/:id/members');
    expect(toAdminPathTemplate('/api/me/devices/DEV-7f3b9c2d1e4a6b8c0d2f4e6a8b1c3d5e/installations'))
      .toBe('/api/me/devices/:id/installations');
    expect(toAdminPathTemplate('/api/creator/artifacts/507f1f77bcf86cd799439011/versions/12'))
      .toBe('/api/creator/artifacts/:id/versions/:id');
    expect(toAdminPathTemplate('/api/auth/login')).toBe('/api/auth/login');
    expect(toAdminPathTemplate('/api/auth/phone/verify')).toBe('/api/auth/phone/verify');
  });

  it('scrubs every secret shape it knows', () => {
    // The +86 prefix is consumed together with the number.
    expect(scrubDiagString('user 13812345678 and +86 13987654321')).toBe('user [REDACTED_PHONE] and [REDACTED_PHONE]');
    expect(scrubDiagString('Authorization: Bearer abc.def.ghi')).toBe('Authorization: Bearer [REDACTED]');
    expect(scrubDiagString('token=sk-ant-api03-QwErTyUiOpAsDfGhJkLzXcVbNm1234567890;')).toBe('token=[REDACTED_KEY];');
    expect(scrubDiagString('sha=9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 end')).toBe('sha=[REDACTED] end');
    expect(scrubDiagString('contact some.one+tag@example.com here')).toBe('contact [REDACTED_EMAIL] here');
    expect(scrubDiagString('/api/x?code=123456&token=abc')).toBe('/api/x');
    expect(scrubDiagString('word '.repeat(100))).toHaveLength(201);
    expect(scrubDiagString('GET /api/auth/login 503 1500ms')).toBe('GET /api/auth/login 503 1500ms');
  });

  it('keeps correlation ids but not opaque tokens of the same length', () => {
    const requestId = 'req_5f2c9d1e-8a4b-4c3d-9e7f-0a1b2c3d4e5f';
    expect(scrubDiagString(requestId)).toBe(requestId);
    expect(scrubDiagString(`req ${requestId}`)).toBe(`req ${requestId}`);
    // 40+ chars without the prefixed-UUID shape: still redacted.
    expect(scrubDiagString('ghp_16C7e42F29rC6cT32z2F1B5v8yQ3nL9aX7dK4mJ6')).toBe('[REDACTED]');
    // Glued to anything else the whole opaque run goes, id included.
    expect(scrubDiagString(`token=${requestId}`)).toBe('[REDACTED]');
    expect(scrubDiagString('11111111-2222-4333-8444-555555555555')).toBe('11111111-2222-4333-8444-555555555555');
  });

  it('exempts only the exact req_ correlation id shape; other prefixed UUID runs are redacted', () => {
    // Same UUID body and length as a request id, different prefix: an opaque
    // credential run, not a correlation id.
    expect(scrubDiagString('token_550e8400-e29b-41d4-a716-446655440000')).toBe('[REDACTED]');
    expect(scrubDiagString('sess_550e8400-e29b-41d4-a716-446655440000')).toBe('[REDACTED]');
    // Uppercase prefix or uppercase hex is not the polo-admin shape either.
    expect(scrubDiagString('REQ_550E8400-E29B-41D4-A716-446655440000')).toBe('[REDACTED]');
    expect(scrubDiagString('req_550E8400-E29B-41D4-A716-446655440000')).toBe('[REDACTED]');
  });

  it('strips every query string, not only a trailing one', () => {
    expect(scrubDiagString('GET https://x/api?token=abcdef123 503')).toBe('GET https://x/api 503');
    expect(scrubDiagString('/a?x=1 and /b?y=2#frag')).toBe('/a and /b');
    expect(scrubDiagString('done? next')).toBe('done next');
  });

  it('redacts mobile numbers split by spaces or hyphens, with or without the +86 prefix', () => {
    expect(scrubDiagString('call 138 1234 5678 or 138-1234-5678')).toBe('call [REDACTED_PHONE] or [REDACTED_PHONE]');
    expect(scrubDiagString('+86 138 1234 5678 / +86-138-1234-5678 / 86 13812345678')).toBe('[REDACTED_PHONE] / [REDACTED_PHONE] / [REDACTED_PHONE]');
    // Dates and digit runs that are not 11 digits starting with 1[3-9] stay.
    expect(scrubDiagString('at 2024-01-15 and 1234567890123')).toBe('at 2024-01-15 and 1234567890123');
  });

  it('redacts credentials behind Chinese labels, bare key/pin names and credential headers, and leaves ordinary prose alone (POO-226 fix1)', () => {
    const shapes: ReadonlyArray<[string, string]> = [
      ['密码是 abc123456', '密码是 [REDACTED]'],
      ['验证码：123456', '验证码：[REDACTED]'],
      ['口令为 hunter2', '口令为 [REDACTED]'],
      ['key=shortsecretvalue pin=123456 passcode=654321 private_key=zq8w7y6x5v4u3t2s', 'key=[REDACTED] pin=[REDACTED] passcode=[REDACTED] private_key=[REDACTED]'],
      // A credential header: the scheme stays, the credentials go — to the
      // end of the line, or to the closing quote.
      ['Authorization: Basic dXNlcjpwYXNz', 'Authorization: Basic [REDACTED]'],
      ['Cookie: session=abc123def; sid=xyz', 'Cookie: [REDACTED]'],
      ['{"cookie":"sid=abc"}', '{"cookie":"[REDACTED]"}'],
      // …or quoted as one shell argument: it ends at the argument's closing
      // quote, so the rest of the command stays readable.
      ['curl -H "Authorization: Basic dXNlcjpwYXNz" https://api.test/v1/me', 'curl -H "Authorization: Basic [REDACTED]" https://api.test/v1/me'],
      ["curl -H 'Cookie: sid=abc; theme=dark' -H 'Accept: json' https://api.test/", "curl -H 'Cookie: [REDACTED]' -H 'Accept: json' https://api.test/"],
    ];
    for (const [input, expected] of shapes) {
      expect(scrubDiagString(input)).toBe(expected);
      // Idempotent: a second pass over the output changes nothing.
      expect(scrubDiagString(expected)).toBe(expected);
    }
    // Prose that merely mentions a password or a code stays readable: the
    // Chinese rules only mask the ASCII value right behind the label.
    const prose = [
      '我改了密码之后就不能登录了',
      '验证码为6位数字',
      '密钥和证书都配好了',
      '密码是否正确我也确定不了',
    ];
    for (const line of prose) expect(scrubDiagString(line)).toBe(line);
    // Words that merely contain a label are not labels.
    expect(scrubDiagString('keyboard=x keychain_locked spinning=1 pinned:1')).toBe('keyboard=x keychain_locked spinning=1 pinned:1');
    // The quoted header inside a JSON string: the closing quote keeps its own
    // escape, so the line is still one the reader can parse.
    const jsonLine = JSON.stringify({ event: 'raw', note: 'curl -H "Authorization: Basic dXNlcjpwYXNz" https://api.test/v1/me' });
    expect(JSON.parse(scrubDiagString(jsonLine))).toEqual({ event: 'raw', note: 'curl -H "Authorization: Basic [REDACTED]" https://api.test/v1/me' });
  });

  it('redacts quoted values behind labeled keys, snake_case names ending in a label and PIN码, and is idempotent (POO-226 fix2)', () => {
    const shapes: ReadonlyArray<[string, string]> = [
      // A quoted value keeps both quotes, so the JSON stays parseable.
      ['{"token":"abc"}', '{"token":"[REDACTED]"}'],
      ['{"password": "abc"}', '{"password": "[REDACTED]"}'],
      ['"otp":"482913"', '"otp":"[REDACTED]"'],
      // The whole quoted value goes, spaces included.
      ['password: "hunter2 hunter3"', 'password: "[REDACTED]"'],
      ["otp: '482913'", "otp: '[REDACTED]'"],
      // An empty string or a lone quote has no content to mask.
      ['{"password":""}', '{"password":""}'],
      ['password: "', 'password: "'],
      // An unclosed quote masks to the end of the line.
      ['"otp":"482913', '"otp":"[REDACTED]'],
      // A label at the end of a snake_case name is a label.
      ['login_pin=123456', 'login_pin=[REDACTED]'],
      ['secret_key=abc', 'secret_key=[REDACTED]'],
      ['access_key=abc', 'access_key=[REDACTED]'],
      ['user_password=hunter2', 'user_password=[REDACTED]'],
      // PIN码 behaves like the other Chinese labels, any pin casing.
      ['PIN码：123456', 'PIN码：[REDACTED]'],
      ['pin码：123456', 'pin码：[REDACTED]'],
      // Already-redacted quoted values are not rewritten a second time.
      ['{"token":"[REDACTED]"}', '{"token":"[REDACTED]"}'],
      ['password: "[REDACTED_KEY]"', 'password: "[REDACTED_KEY]"'],
    ];
    for (const [input, expected] of shapes) {
      expect(scrubDiagString(input)).toBe(expected);
      // Idempotent: a second pass over the output changes nothing.
      expect(scrubDiagString(expected)).toBe(expected);
    }
    // Prose that merely mentions a password or a code, or contains a
    // label-shaped fragment, stays readable.
    const prose = [
      '我改了密码之后就不能登录了',
      '密码是对的但是登不上',
      '验证码为6位数字',
      '输入验证码后页面白屏',
      '键盘上的 return 键没反应',
      'This is the key issue',
      'monkey business',
      'pinned tab is gone',
      '请把 secret 模式打开',
      '口令是什么',
      '密钥轮换之后',
    ];
    for (const line of prose) expect(scrubDiagString(line)).toBe(line);
    // Fragments are not labels behind the new snake_case rule either when
    // nothing label-like ends the name: error codes and identifiers stay.
    expect(scrubDiagString('error_code=1001 statusCode=404 user_id=42 the_password_is_wrong'))
      .toBe('error_code=1001 statusCode=404 user_id=42 the_password_is_wrong');
  });

  it('redacts full-width connectors, 令牌-labeled values and bare numeric verification codes, and keeps prefixed/camelCase code fields readable (POO-226 fix3)', () => {
    const shapes: ReadonlyArray<[string, string]> = [
      // A full-width colon or equals connects an ASCII label to its value too.
      ['token：abc123', 'token：[REDACTED]'],
      ['password＝hunter2', 'password＝[REDACTED]'],
      ['api_key：plainsecretvalue123', 'api_key：[REDACTED]'],
      // 令牌 behaves like the other Chinese labels, any connector.
      ['令牌: abcdef123456', '令牌: [REDACTED]'],
      ['令牌：ab12cd34', '令牌：[REDACTED]'],
      ['令牌是 ab12cd34', '令牌是 [REDACTED]'],
      // A quoted value behind a Chinese label keeps both quotes: the connector
      // no longer swallows the opening one.
      ['密码："abc123"', '密码："[REDACTED]"'],
      // A standalone code label followed by 3–8 digits is a verification code;
      // label and connector stay, the digits go.
      ['code=482913', 'code=[REDACTED]'],
      ['Code: 482913', 'Code: [REDACTED]'],
      ['code：482913', 'code：[REDACTED]'],
      ['code = 482913 accepted', 'code = [REDACTED] accepted'],
      ['{"code":482913}', '{"code":[REDACTED]}'],
      // POO-227: the same as a phrase — the space is all that separates the
      // label from the digits, and the underscore/camelCase spellings
      // already matched above without a separator being required.
      ['verification code 482913', 'verification code [REDACTED]'],
      ['verification code: 482913', 'verification code: [REDACTED]'],
      ['Your verification code = 482913 expires soon', 'Your verification code = [REDACTED] expires soon'],
      ['your_verification code 482913', 'your_verification code [REDACTED]'],
    ];
    for (const [input, expected] of shapes) {
      expect(scrubDiagString(input)).toBe(expected);
      // Idempotent: a second pass over the output changes nothing.
      expect(scrubDiagString(expected)).toBe(expected);
    }
    // Prefixed and camelCase names ending in code are not a standalone code
    // label, and a non-numeric or out-of-range value is not masked either.
    const readable = [
      'errorCode=invalid_credentials',
      'error_code=SERVER_ERROR',
      'statusCode=500',
      'error_code=401',
      'status_code=200',
      'code=123456789',
      'code=42',
      'code=timeout',
    ];
    for (const line of readable) expect(scrubDiagString(line)).toBe(line);
    // POO-227: `code` must stand alone as the label. Behind a space or a
    // hyphen it is the tail of another term — a status, an exit code, a
    // postal code, a dialling prefix — and that number is diagnostics, not
    // a credential; the K3 rule used to turn each of these into
    // `code: [REDACTED]` in the log, the feedback attachments and the
    // error report alike.
    const statusLike = [
      'Request failed, HTTP status code: 404',
      'Command failed with exit code: 127',
      'child exited, exit code: 137 (OOM)',
      'upstream error-code: 401',
      'invalid zip code: 90210',
      'dialing country code: 862',
      'Request failed with status code 503',
      'Unhandled error code: 500',
    ];
    for (const line of statusLike) {
      expect(scrubDiagString(line)).toBe(line);
      expect(scrubDiagString(line)).toContain('code');
    }
    // Still a label at line start and behind an opening parenthesis or a quote.
    expect(scrubDiagString('code: 482913\nretrying')).toBe('code: [REDACTED]\nretrying');
    expect(scrubDiagString('(code: 482913)')).toBe('(code: [REDACTED])');
    expect(scrubDiagString("'code: 482913'")).toBe("'code: [REDACTED]'");
    // A phrase without a code-shaped number is prose.
    expect(scrubDiagString('verification code is invalid')).toBe('verification code is invalid');
  });

  it('replaces a home directory with ~ so a path keeps its tail without the login name, and is idempotent (POO-227)', () => {
    // K2's CredentialStorageError carries its backup paths as own properties;
    // an Error's own properties reach `extra` as-is. The shape of the user
    // directory is the leak, the rest of the path is the diagnostic.
    const shapes: ReadonlyArray<[string, string]> = [
      ['/Users/alice/.polo-ai/credentials.json.bak', '~/.polo-ai/credentials.json.bak'],
      ['/Users/alice/.polo-ai/credentials.enc', '~/.polo-ai/credentials.enc'],
      ['Tool failed in /home/bob/work/clients/acme: exit code 2', 'Tool failed in ~/work/clients/acme: exit code 2'],
      ['C:\\Users\\alice\\Documents\\taxes.pdf: EBUSY', '~\\Documents\\taxes.pdf: EBUSY'],
      // Case-insensitive, any drive letter, forward slashes too.
      ['c:/users/alice/AppData/Roaming/x', '~/AppData/Roaming/x'],
      // Quoted, and in a line that ends with the directory.
      ["ENOENT: no such file or directory, open '/Users/alice/Projects/secret-roadmap/brief.md'", "ENOENT: no such file or directory, open '~/Projects/secret-roadmap/brief.md'"],
      ['配置文件在 /Users/alice/.polo-ai/ 下', '配置文件在 ~/.polo-ai/ 下'],
      // POO-227 (third round): a path starts at more places than the very
      // beginning — behind a scheme's `://` or an assignment — and the home
      // still loses its name there (the match takes the leading slash, as
      // it always did).
      ['file:///Users/alice/Documents/x.pdf', 'file://~/Documents/x.pdf'],
      ['cwd=/home/bob/project', 'cwd=~/project'],
      // A `/home/<segment>` inside a URL's path is a route, not a login
      // name: the URL stays whole (it used to end in `/v1~`). The query
      // string goes as always.
      ['GET https://api.example.com/v1/home/settings?x=1 503', 'GET https://api.example.com/v1/home/settings 503'],
      // POO-227 (review follow-up): the longer path that is a home directory
      // after all — Fedora Atomic's `/var/home/<user>`, where `/home` points,
      // and the same layout under `/usr`. Exactly those two prefixes are let
      // through the look-behind; the name goes, the prefix and the tail stay.
      ['/var/home/bob/Projects/x', '/var~/Projects/x'],
      ['/usr/home/alice/.polo-ai/credentials.enc', '/usr~/.polo-ai/credentials.enc'],
      ["ENOENT: no such file or directory, open '/var/home/bob/.polo-ai/config.json'", "ENOENT: no such file or directory, open '/var~/.polo-ai/config.json'"],
      ['file:///var/home/bob/Documents/x.pdf', 'file:///var~/Documents/x.pdf'],
    ];
    for (const [input, expected] of shapes) {
      expect(scrubDiagString(input)).toBe(expected);
      // Idempotent: a second pass over the output changes nothing.
      expect(scrubDiagString(expected)).toBe(expected);
    }
    // The rule runs before the opaque-run rule, so the path is shortened
    // first and its tail stays readable instead of being shredded.
    expect(scrubDiagString('/Users/alice/Projects/secret-roadmap/brief.md')).toBe('~/Projects/secret-roadmap/brief.md');
    expect(JSON.stringify(redactDeep({ backups: ['/Users/alice/.polo-ai/credentials.json.bak'] })))
      .toBe(JSON.stringify({ backups: ['~/.polo-ai/credentials.json.bak'] }));
    // Not a home directory: system paths, the app bundle, app URLs and an
    // already-redacted path are untouched.
    const untouched = [
      '/usr/local/bin/node',
      '/Applications/Polo.app/Contents/MacOS/Polo',
      'app:///dist/main.js',
      '~/.polo-ai/config.json',
      '/homeless/shelter',
      '/Users/',
      '/home/',
      // POO-227 (third round): a route segment is not a home directory.
      'https://api.example.com/v1/home/settings',
      'https://cdn.example.com/static/Users/alice/avatar.png',
      // POO-227 (review follow-up): and only `/var` and `/usr` in front make
      // it one — any other segment is a route still.
      'https://api.example.com/svc/home/settings',
    ];
    for (const line of untouched) expect(scrubDiagString(line)).toBe(line);
  });

  it('redacts a value wrapped in Chinese or full-width brackets behind a Chinese label, and leaves Chinese prose alone (POO-227)', () => {
    const shapes: ReadonlyArray<[string, string]> = [
      // The bracket stays around the mask; the value stops in front of the
      // closing bracket.
      ['密码：「abc123」', '密码：「[REDACTED]」'],
      ['密码：【abc123】', '密码：【[REDACTED]】'],
      ['验证码：（123456）', '验证码：（[REDACTED]）'],
      ['验证码：（123456）已失效，请重新获取', '验证码：（[REDACTED]）已失效，请重新获取'],
      ['密码：(abc123)', '密码：([REDACTED])'],
      // An unclosed bracket stays unclosed.
      ['密码：「abc123', '密码：「[REDACTED]'],
    ];
    for (const [input, expected] of shapes) {
      expect(scrubDiagString(input)).toBe(expected);
      // Idempotent: a second pass over the output changes nothing.
      expect(scrubDiagString(expected)).toBe(expected);
    }
    // Reverse: a bracket that holds Chinese text is prose, not a value.
    const prose = [
      '密码：请输入',
      '密码：「请输入」',
      '验证码：（请输入）',
      '密码（至少 8 位）',
      '登录令牌过期，请重新登录',
    ];
    for (const line of prose) expect(scrubDiagString(line)).toBe(line);
  });

  it('redactDeep: redacts every string at any depth, replaces a credential-named key whole, and is idempotent (POO-227)', () => {
    // Obvious fixtures only; the JWT shape is a fake with a readable payload.
    const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJlMmUtZmFrZSJ9.c2lnbmF0dXJlLWZha2U';
    const input = {
      arguments: ['x token=e2e-fake-token-0123456789abcdef', fakeJwt],
      nested: { refresh_token: { deep: 'hunter2-e2e' }, note: 'call 13900000000', count: 3 },
      errorCode: 'invalid_credentials',
    };
    const output = redactDeep(input);
    // Rebuilt, never edited in place. (The result is compared as data: the
    // return type still names the input's shape, while a credential-named
    // field has become a string.)
    expect(output).not.toBe(input);
    expect(output as unknown).toEqual({
      arguments: ['x token=[REDACTED]', '[REDACTED_TOKEN]'],
      nested: { refresh_token: '[REDACTED]', note: 'call [REDACTED_PHONE]', count: 3 },
      errorCode: 'invalid_credentials',
    });
    // Idempotent: a second pass over the output changes nothing.
    expect(redactDeep(output)).toEqual(output);
    expect(input.arguments[0]).toBe('x token=e2e-fake-token-0123456789abcdef');
    expect(input.nested.refresh_token).toEqual({ deep: 'hunter2-e2e' });
  });

  it('redactDeep: replaces code-shaped keys by word segment — verification, sms code, otp, pin, passcode — and leaves error codes and label-like words alone (POO-227)', () => {
    // The shapes a `console.error('login failed', payload)` lands in
    // `extra.arguments` with (after the SDK's own normalize): the text rules
    // knew every one of these labels, the key rule knew none of them.
    const input = {
      arguments: [
        'login failed',
        { verificationCode: '482913' },
        { smsCode: 482913 },
        { otp: 482913 },
        { pin: '482913' },
        { passcode: 'abc123' },
      ],
    };
    const output = redactDeep(input) as unknown as { arguments: unknown[] };
    expect(output.arguments.slice(1)).toEqual([
      { verificationCode: '[REDACTED]' },
      { smsCode: '[REDACTED]' },
      { otp: '[REDACTED]' },
      { pin: '[REDACTED]' },
      { passcode: '[REDACTED]' },
    ]);
    // A numeric value is replaced whole, like any value under such a key.
    expect(JSON.stringify(output)).not.toContain('482913');
    expect(JSON.stringify(output)).not.toContain('abc123');
    // Word segments, not substrings: camelCase and non-alphanumerics cut the
    // key (`userPin` → user, pin; `verificationCode` → verification, code),
    // and the segments must equal the label, start with `verif`, or read
    // `sms code`.
    expect(redactDeep({
      userPin: 'x', pin_code: 'x', SMS_CODE: 'x', smscode: 'x', SMSCode: 'x', otpCode: 'x', verifyCode: 'x', verifyToken: 'x',
    })).toEqual({
      userPin: '[REDACTED]', pin_code: '[REDACTED]', SMS_CODE: '[REDACTED]', smscode: '[REDACTED]', SMSCode: '[REDACTED]', otpCode: '[REDACTED]', verifyCode: '[REDACTED]', verifyToken: '[REDACTED]',
    });
    // POO-227 (third round): the pair `sms` + `code` matches wherever it
    // sits in the name, not only as the whole key.
    expect(redactDeep({
      userSmsCode: 'x', login_sms_code: 'x', smsCodeValue: 'x', SMSCodeInput: 'x',
    })).toEqual({
      userSmsCode: '[REDACTED]', login_sms_code: '[REDACTED]', smsCodeValue: '[REDACTED]', SMSCodeInput: '[REDACTED]',
    });
    // Reverse: `code` alone is not a label — these are diagnostic codes that
    // must stay readable — a word that merely contains a label is a word,
    // and the two words apart are not the pair.
    const untouched = { errorCode: 'TIMEOUT', error_code: 401, statusCode: 500, pipeline: 3, pinned: true, spinner: 'x', mapping: 'x', pins: 'x', smsGate: 'x', codeReview: 'x' };
    expect(redactDeep(untouched)).toEqual(untouched);
  });

  it('redactDeep: a cyclic reference ends in a marker and a value reached twice is rebuilt once', () => {
    const shared = { note: 'password=hunter2-e2e' };
    const root: Record<string, unknown> = { shared, again: shared };
    root.self = root;
    const output = redactDeep(root) as Record<string, unknown>;
    expect(output.self).toBe('[Circular]');
    expect(output.shared).toBe(output.again);
    expect(output.shared).toEqual({ note: 'password=[REDACTED]' });
    // The result is what an error report needs: serializable.
    expect(() => JSON.stringify(output)).not.toThrow();
    // The cycle in the input is untouched.
    expect(root.self).toBe(root);
    expect(shared.note).toBe('password=hunter2-e2e');
  });

  it('redactDeep: an Error becomes plain data; other non-plain values are given back as-is', () => {
    const date = new Date(0);
    class Payload { constructor(public value = 'token=e2e-fake-token-0123456789abcdef') {} }
    const instance = new Payload();
    const fn = () => 'token=e2e-fake-token-0123456789abcdef';
    const error = new TypeError('boom password=hunter2-e2e');
    const input = { date, instance, fn, error, n: 7, flag: false, nothing: null, missing: undefined };
    const output = redactDeep(input);
    expect(output).not.toBe(input);
    expect(output.date).toBe(date);
    expect(output.instance).toBe(instance);
    expect(output.fn).toBe(fn);
    expect(output.n).toBe(7);
    expect(output.flag).toBe(false);
    expect(output.nothing).toBeNull();
    expect(output.missing).toBeUndefined();
    expect(output.error).not.toBeInstanceOf(Error);
    expect(output.error).toEqual({
      name: 'TypeError',
      message: 'boom password=[REDACTED]',
      stack: expect.stringContaining('boom password=[REDACTED]'),
    });
    expect(error.message).toBe('boom password=hunter2-e2e');
  });
});

describe('coalescing of high-frequency failure events (POO-255)', () => {
  function adminFailureLine(index: number, pathTemplate = '/api/me/organizations'): Record<string, unknown> {
    return {
      event: 'admin_request_failed',
      method: 'GET',
      pathTemplate,
      errorCode: 'SERVER_ERROR',
      status: 503,
      requestId: `req_5f2c9d1e-8a4b-4c3d-9e7f-${String(index).padStart(12, '0')}`,
      durationMs: index,
    };
  }

  it('passes the first 3 same-signature events through, suppresses the rest and flushes one closure record', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    const notified: Array<Record<string, unknown>> = [];
    onDiagEvent(record => notified.push(record as unknown as Record<string, unknown>));
    for (let index = 1; index <= 10; index += 1) {
      writeDiagEvent(adminFailureLine(index) as never);
    }

    // Only the 3 pass-through records are on disk so far.
    expect(readAllLines(filePath)).toHaveLength(3);
    expect(getDiagCoalesceStatsForTests()).toEqual({
      buckets: 1,
      suppressed: 7,
      budgetUsed: 3,
      budgetUsedByEvent: { admin_request_failed: 3 },
    });

    flushCoalescedDiagEvents();
    const lines = readAllLines(filePath);
    expect(lines).toHaveLength(4);
    const closure = lines[3]!;
    expect(closure.suppressedCount).toBe(7);
    // The closure record is the LATEST representative (the 10th) plus the count.
    expect(closure).toEqual({ ...adminFailureLine(10), ts: expect.any(String), suppressedCount: 7 });
    // The closure record is delivered to subscribers (Sentry forwarding) too.
    expect(notified).toHaveLength(4);
    expect(notified[3]).toEqual({ ...adminFailureLine(10), ts: expect.any(String), suppressedCount: 7 });

    // A second flush adds nothing: the bucket was reset.
    flushCoalescedDiagEvents();
    expect(readAllLines(filePath)).toHaveLength(4);
    expect(getDiagCoalesceStatsForTests().suppressed).toBe(0);
  });

  it('keeps distinct signatures in distinct buckets (no cross-signature merging)', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    for (let index = 1; index <= 4; index += 1) writeDiagEvent(adminFailureLine(index, '/api/a') as never);
    for (let index = 1; index <= 4; index += 1) writeDiagEvent(adminFailureLine(index, '/api/b') as never);

    const lines = readAllLines(filePath);
    expect(lines).toHaveLength(6);
    expect(lines.filter(line => line.pathTemplate === '/api/a')).toHaveLength(3);
    expect(lines.filter(line => line.pathTemplate === '/api/b')).toHaveLength(3);
    expect(getDiagCoalesceStatsForTests()).toEqual({
      buckets: 2,
      suppressed: 2,
      budgetUsed: 6,
      budgetUsedByEvent: { admin_request_failed: 6 },
    });

    flushCoalescedDiagEvents();
    const flushed = readAllLines(filePath);
    expect(flushed).toHaveLength(8);
    const closures = flushed.filter(line => typeof line.suppressedCount === 'number');
    expect(closures).toHaveLength(2);
    expect(closures.map(line => line.pathTemplate).sort()).toEqual(['/api/a', '/api/b']);
    expect(closures.every(line => line.suppressedCount === 1)).toBe(true);
  });

  it('flushes pending closures at readDiagTail entry', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    for (let index = 1; index <= 5; index += 1) writeDiagEvent(adminFailureLine(index) as never);

    const tail = readDiagTail().map(line => JSON.parse(line) as Record<string, unknown>);
    expect(tail).toHaveLength(4);
    expect(tail[3]!.suppressedCount).toBe(2);
    // Reading again does not duplicate the closure.
    expect(readDiagTail()).toHaveLength(4);
  });

  it('flushes pending closures at endDiagRun entry, before the shutdown record', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    for (let index = 1; index <= 5; index += 1) writeDiagEvent(adminFailureLine(index) as never);

    endDiagRun('test');
    const lines = readAllLines(filePath);
    expect(lines.map(line => line.event)).toEqual([
      'admin_request_failed',
      'admin_request_failed',
      'admin_request_failed',
      'admin_request_failed',
      'app_clean_shutdown',
    ]);
    expect(lines[3]!.suppressedCount).toBe(2);
  });

  // POO-409 review M1: the admission family folds only its `ok:true` records —
  // a long agent session must not push failure history out of the diag tail,
  // so a rejection is never sampled away.
  it('coalesces credential_proxy_admission successes while failures land verbatim', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    for (let index = 0; index < 6; index += 1) {
      writeDiagEvent({ event: 'credential_proxy_admission', ok: true, durationMs: index + 1 } as never);
    }
    writeDiagEvent({ event: 'credential_proxy_admission', ok: false, durationMs: 2, errorCode: 'insufficient_credit' } as never);

    const lines = readAllLines(filePath);
    const successes = lines.filter(line => line.ok === true);
    expect(successes).toHaveLength(3); // pass-through allowance, 3 suppressed pending
    const failures = lines.filter(line => line.ok === false);
    expect(failures).toEqual([{ ts: expect.any(String), event: 'credential_proxy_admission', ok: false, durationMs: 2, errorCode: 'insufficient_credit' }]);

    flushCoalescedDiagEvents();
    const flushed = readAllLines(filePath);
    expect(flushed.filter(line => line.ok === true)).toHaveLength(4);
    const closures = flushed.filter(line => typeof line.suppressedCount === 'number');
    expect(closures).toEqual([{ ts: expect.any(String), event: 'credential_proxy_admission', ok: true, durationMs: 6, suppressedCount: 3 }]);
  });

  // POO-409 re-review N3: in one coalescing window, EVERY ok:false admission
  // record lands verbatim — a failure burst is the history the support-report
  // tail must keep, so ≥4 identical rejections are never folded into one
  // closure and never consume the family budget the ok:true records share.
  it('writes every ok:false admission record verbatim in one window while ok:true ones coalesce', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    for (let index = 0; index < 4; index += 1) {
      writeDiagEvent({ event: 'credential_proxy_admission', ok: false, durationMs: 10 + index, errorCode: 'insufficient_credit' } as never);
    }
    // The identical ok:true flood next to it still folds.
    for (let index = 0; index < 6; index += 1) {
      writeDiagEvent({ event: 'credential_proxy_admission', ok: true, durationMs: index + 1 } as never);
    }

    const lines = readAllLines(filePath);
    const failures = lines.filter(line => line.ok === false);
    expect(failures).toHaveLength(4);
    expect(failures).toEqual([0, 1, 2, 3].map(index => ({ ts: expect.any(String), event: 'credential_proxy_admission', ok: false, durationMs: 10 + index, errorCode: 'insufficient_credit' })));
    const successes = lines.filter(line => line.ok === true);
    expect(successes).toHaveLength(3); // pass-through allowance, 3 suppressed pending

    flushCoalescedDiagEvents();
    const flushed = readAllLines(filePath);
    expect(flushed.filter(line => line.ok === false)).toHaveLength(4);
    // Failures never enter the coalescing gate: the only bucket/suppression
    // and the family's whole budget consumption come from the ok:true records
    // (3 pass-through), and the flush's closure closed out the suppression.
    expect(getDiagCoalesceStatsForTests()).toEqual({ buckets: 1, suppressed: 0, budgetUsed: 3, budgetUsedByEvent: { credential_proxy_admission: 3 } });
  });

  it('never coalesces events outside COALESCE_KEY_FIELDS (admin_login_started)', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath, maxFileBytes: 1024 * 1024 });
    for (let index = 0; index < 60; index += 1) {
      writeDiagEvent({ event: 'admin_login_started', method: `seq${String(index).padStart(3, '0')}` });
    }
    expect(readAllLines(filePath)).toHaveLength(60);
    expect(getDiagCoalesceStatsForTests()).toEqual({ buckets: 0, suppressed: 0, budgetUsed: 0, budgetUsedByEvent: {} });
  });

  it('coalesces credential_proxy_rejected by (status, reason) and keeps distinct reasons separate (POO-288)', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    for (let index = 0; index < 5; index += 1) {
      writeDiagEvent({ event: 'credential_proxy_rejected', status: 502, reason: 'Managed request is not valid JSON' });
    }
    writeDiagEvent({ event: 'credential_proxy_rejected', status: 402, reason: 'POLO_INSUFFICIENT_CREDIT: 余额不足' });

    const lines = readAllLines(filePath);
    // First 3 of the identical signature pass through, the distinct one is its own bucket.
    expect(lines.filter(line => line.reason === 'Managed request is not valid JSON')).toHaveLength(3);
    expect(lines.filter(line => line.reason === 'POLO_INSUFFICIENT_CREDIT: 余额不足')).toHaveLength(1);
    expect(getDiagCoalesceStatsForTests()).toEqual({
      buckets: 2,
      suppressed: 2,
      budgetUsed: 4,
      budgetUsedByEvent: { credential_proxy_rejected: 4 },
    });

    flushCoalescedDiagEvents();
    const flushed = readAllLines(filePath);
    const closures = flushed.filter(line => typeof line.suppressedCount === 'number');
    expect(closures).toHaveLength(1);
    expect(closures[0]).toEqual({
      ts: expect.any(String),
      event: 'credential_proxy_rejected',
      status: 502,
      reason: 'Managed request is not valid JSON',
      suppressedCount: 2,
    });
  });

  it('enforces the per-family 60s budget across distinct signatures and folds the overflow into one closure record', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath, maxFileBytes: 1024 * 1024 });
    // COALESCE_GLOBAL_BUDGET + 5 distinct signatures of ONE family: the first
    // 30 pass through; the budget-exceeded ones are folded into that family's
    // `__budget_overflow__:<event>` bucket, which flushes as ONE closure
    // record carrying the latest overflow representative + the overflow count.
    const overflowCount = 5;
    for (let index = 1; index <= COALESCE_GLOBAL_BUDGET + overflowCount; index += 1) {
      writeDiagEvent(adminFailureLine(index, `/api/route-${index}`) as never);
    }

    expect(readAllLines(filePath)).toHaveLength(COALESCE_GLOBAL_BUDGET);
    expect(getDiagCoalesceStatsForTests().budgetUsed).toBe(COALESCE_GLOBAL_BUDGET);
    expect(getDiagCoalesceStatsForTests().budgetUsedByEvent).toEqual({ admin_request_failed: COALESCE_GLOBAL_BUDGET });

    flushCoalescedDiagEvents();
    const lines = readAllLines(filePath);
    expect(lines).toHaveLength(COALESCE_GLOBAL_BUDGET + 1);
    const closure = lines.at(-1)!;
    expect(closure.suppressedCount).toBe(overflowCount);
    // The closure record is the LAST overflow representative (the 35th).
    expect(closure.pathTemplate).toBe(`/api/route-${COALESCE_GLOBAL_BUDGET + overflowCount}`);
  });

  it('resets every bucket and the budget on disableDiagLog (and via resetDiagCoalesceStateForTests)', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    for (let index = 1; index <= 10; index += 1) writeDiagEvent(adminFailureLine(index) as never);
    expect(getDiagCoalesceStatsForTests().suppressed).toBe(7);

    disableDiagLog();
    expect(getDiagCoalesceStatsForTests()).toEqual({ buckets: 0, suppressed: 0, budgetUsed: 0, budgetUsedByEvent: {} });

    // A fresh enable starts with clean coalescing state; the previous
    // suppressed records are gone (never flushed to the old file).
    const secondPath = tempLogPath();
    enableDiagLog({ filePath: secondPath });
    expect(readDiagTail()).toEqual([]);
    for (let index = 1; index <= 10; index += 1) writeDiagEvent(adminFailureLine(index) as never);
    expect(readAllLines(secondPath)).toHaveLength(3);

    resetDiagCoalesceStateForTests();
    expect(getDiagCoalesceStatsForTests()).toEqual({ buckets: 0, suppressed: 0, budgetUsed: 0, budgetUsedByEvent: {} });
    flushCoalescedDiagEvents();
    expect(readAllLines(secondPath)).toHaveLength(3);
  });

  it('does not write coalescable events while disabled', () => {
    expect(isDiagLogEnabled()).toBe(false);
    writeDiagEvent(adminFailureLine(1) as never);
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    expect(existsSync(filePath)).toBe(false);
    expect(getDiagCoalesceStatsForTests()).toEqual({ buckets: 0, suppressed: 0, budgetUsed: 0, budgetUsedByEvent: {} });
  });
});

describe('coalescing budget families, explicit flush and eviction (POO-255 review)', () => {
  function adminFailureLine(index: number, pathTemplate = '/api/me/organizations'): Record<string, unknown> {
    return {
      event: 'admin_request_failed',
      method: 'GET',
      pathTemplate,
      errorCode: 'SERVER_ERROR',
      status: 503,
      requestId: `req_5f2c9d1e-8a4b-4c3d-9e7f-${String(index).padStart(12, '0')}`,
      durationMs: index,
    };
  }

  const CLOCK_START = 1_700_000_000_000;
  let clockNow: number;
  let restoreClock: (() => void) | null = null;

  function useControlledClock(): void {
    clockNow = CLOCK_START;
    const spy = spyOn(Date, 'now').mockImplementation(() => clockNow);
    restoreClock = () => {
      spy.mockRestore();
      restoreClock = null;
    };
  }

  function advanceClock(ms: number): void {
    clockNow += ms;
  }

  afterEach(() => {
    restoreClock?.();
  });

  /** One family's budget needs 30 PASS-THROUGH records; with pass-through 3
   * per signature that takes 30 distinct signatures (as in the budget test
   * above). Pacing 30 per window across clock advances keeps the overflow
   * bucket empty so tests below observe one mechanism at a time. */
  function writeDistinctSignatureWave(startIndex: number, count: number, prefix: string): void {
    for (let index = startIndex; index < startIndex + count; index += 1) {
      writeDiagEvent(adminFailureLine(index, `${prefix}-${index}`) as never);
    }
  }

  it('(a) an attachment failure still lands verbatim once the admin family has exhausted its own budget', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath, maxFileBytes: 1024 * 1024 });
    useControlledClock();
    writeDistinctSignatureWave(1, COALESCE_GLOBAL_BUDGET, '/api/route');
    expect(getDiagCoalesceStatsForTests().budgetUsedByEvent).toEqual({ admin_request_failed: COALESCE_GLOBAL_BUDGET });

    writeDiagEvent({
      event: 'attachment_store_failed',
      stage: 'write_file',
      errorCode: 'write_failed',
      errorSummary: '[omitted errno=EACCES syscall=open]',
      isProjectSession: false,
      attachmentType: 'text',
    } as never);

    const lines = readAllLines(filePath);
    expect(lines).toHaveLength(COALESCE_GLOBAL_BUDGET + 1);
    const attachment = lines.at(-1)!;
    expect(attachment).toMatchObject({
      event: 'attachment_store_failed',
      stage: 'write_file',
      errorCode: 'write_failed',
      isProjectSession: false,
      attachmentType: 'text',
    });
    expect(getDiagCoalesceStatsForTests().budgetUsedByEvent).toEqual({
      admin_request_failed: COALESCE_GLOBAL_BUDGET,
      attachment_store_failed: 1,
    });
  });

  it('(b) an explicit flush neither resets the window nor the budget, so later same-window arrivals still fold', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath, maxFileBytes: 1024 * 1024 });
    useControlledClock();
    for (let index = 1; index <= 3; index += 1) writeDiagEvent(adminFailureLine(index) as never);
    const statsAfterPassThrough = getDiagCoalesceStatsForTests();
    expect(statsAfterPassThrough).toEqual({
      buckets: 1,
      suppressed: 0,
      budgetUsed: 3,
      budgetUsedByEvent: { admin_request_failed: 3 },
    });

    readDiagTail();

    // The read flushed nothing (nothing suppressed) and reset NOTHING: the
    // window, the bucket and the family budget are exactly as before.
    expect(getDiagCoalesceStatsForTests()).toEqual(statsAfterPassThrough);

    // Same window, same signature: no new pass-through lines land.
    for (let index = 4; index <= 6; index += 1) writeDiagEvent(adminFailureLine(index) as never);
    expect(readAllLines(filePath)).toHaveLength(3);
    expect(getDiagCoalesceStatsForTests().budgetUsed).toBe(3);

    flushCoalescedDiagEvents();
    const lines = readAllLines(filePath);
    expect(lines).toHaveLength(4);
    expect(lines.at(-1)!.suppressedCount).toBe(3);
  });

  it('(c) rolling the budget window writes the overflow closure before the new record is processed', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath, maxFileBytes: 1024 * 1024 });
    useControlledClock();
    writeDistinctSignatureWave(1, COALESCE_GLOBAL_BUDGET, '/api/route');
    // Budget exhausted: the next 5 arrivals of the same family overflow.
    writeDistinctSignatureWave(COALESCE_GLOBAL_BUDGET + 1, 5, '/api/route');
    expect(readAllLines(filePath)).toHaveLength(COALESCE_GLOBAL_BUDGET);
    expect(getDiagCoalesceStatsForTests().suppressed).toBe(5);

    advanceClock(COALESCE_WINDOW_MS + 1_000);
    writeDiagEvent(adminFailureLine(99, '/api/route-99') as never);

    const lines = readAllLines(filePath);
    // 30 pass-through, then the overflow closure (5), then the new record.
    expect(lines).toHaveLength(COALESCE_GLOBAL_BUDGET + 2);
    const closure = lines[COALESCE_GLOBAL_BUDGET]!;
    expect(closure.event).toBe('admin_request_failed');
    expect(closure.suppressedCount).toBe(5);
    expect(closure.pathTemplate).toBe('/api/route-35');
    expect(lines.at(-1)!.pathTemplate).toBe('/api/route-99');
    // The rolled window starts empty and admits the new record directly.
    expect(getDiagCoalesceStatsForTests().budgetUsedByEvent).toEqual({ admin_request_failed: 1 });
  });

  it('(d) buckets past the sweep threshold are evicted once their windows expire', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath, maxFileBytes: 1024 * 1024 });
    useControlledClock();
    // 17 waves of 30 distinct signatures = 510 buckets, deliberately below
    // the 512 sweep threshold: the family budget (not the overflow bucket)
    // absorbs each wave, and the buckets of past windows stay in the map.
    for (let wave = 0; wave < 17; wave += 1) {
      if (wave > 0) advanceClock(COALESCE_WINDOW_MS + 1_000);
      writeDistinctSignatureWave(wave * COALESCE_GLOBAL_BUDGET + 1, COALESCE_GLOBAL_BUDGET, `/api/sweep-${wave}`);
    }
    expect(getDiagCoalesceStatsForTests().buckets).toBe(510);

    // Every one of those windows is expired now. Three further signatures
    // push the map one past the threshold without tripping the sweep (the
    // sweep is checked BEFORE a record is processed), and the fourth record
    // is the one that sweeps the 510 dead buckets before opening its own.
    advanceClock(COALESCE_WINDOW_MS + 1_000);
    for (let index = 1; index <= 4; index += 1) {
      writeDiagEvent(adminFailureLine(index, `/api/after-sweep-${index}`) as never);
      if (index < 4) expect(getDiagCoalesceStatsForTests().buckets).toBe(510 + index);
    }
    expect(getDiagCoalesceStatsForTests().buckets).toBe(4);
  });

  it('(d2) an explicit flush after the windows expire leaves no buckets behind', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath, maxFileBytes: 1024 * 1024 });
    useControlledClock();
    // 40 waves = 1200 distinct signatures. The sweep keeps the map bounded
    // while they accumulate (each wave's buckets expire behind it), so the
    // exact count before the flush is bounded well under the raw 1200.
    for (let wave = 0; wave < 40; wave += 1) {
      if (wave > 0) advanceClock(COALESCE_WINDOW_MS + 1_000);
      writeDistinctSignatureWave(wave * COALESCE_GLOBAL_BUDGET + 1, COALESCE_GLOBAL_BUDGET, `/api/flush-${wave}`);
    }
    const beforeFlush = getDiagCoalesceStatsForTests().buckets;
    expect(beforeFlush).toBeGreaterThan(0);
    expect(beforeFlush).toBeLessThanOrEqual(512);

    advanceClock(COALESCE_WINDOW_MS + 1_000);
    flushCoalescedDiagEvents();
    expect(getDiagCoalesceStatsForTests().buckets).toBe(0);
  });

  it('(e) admin_request_failed keeps suppressedCount through the field whitelist', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      ...adminFailureLine(1),
      suppressedCount: 4,
    } as never);
    const lines = readAllLines(filePath);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.suppressedCount).toBe(4);
  });

  it('(f) an attachment event lands verbatim during admin overflow and the admin closure counts admin records only', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath, maxFileBytes: 1024 * 1024 });
    useControlledClock();
    writeDistinctSignatureWave(1, COALESCE_GLOBAL_BUDGET, '/api/route');
    // Two further admin records overflow into the admin family's bucket.
    writeDistinctSignatureWave(COALESCE_GLOBAL_BUDGET + 1, 2, '/api/route');

    writeDiagEvent({
      event: 'attachment_store_failed',
      stage: 'prepare_dir',
      errorCode: 'mkdir_failed',
      errorSummary: '[omitted errno=EACCES syscall=mkdir]',
      isProjectSession: true,
      attachmentType: 'image',
    } as never);

    // The attachment record is on disk verbatim right away (its own family
    // still had budget), before any closure was written.
    const beforeFlush = readAllLines(filePath);
    expect(beforeFlush).toHaveLength(COALESCE_GLOBAL_BUDGET + 1);
    expect(beforeFlush.at(-1)).toMatchObject({ event: 'attachment_store_failed', stage: 'prepare_dir' });

    flushCoalescedDiagEvents();
    const lines = readAllLines(filePath);
    expect(lines).toHaveLength(COALESCE_GLOBAL_BUDGET + 2);
    const closure = lines.at(-1)!;
    expect(closure.event).toBe('admin_request_failed');
    expect(closure.suppressedCount).toBe(2);
    expect(closure.pathTemplate).toBe(`/api/route-${COALESCE_GLOBAL_BUDGET + 2}`);
    // The attachment record is not part of the admin closure count.
    expect(lines.filter(line => line.event === 'attachment_store_failed')).toHaveLength(1);
  });
});

describe('pathlessDiagSummary — failure summaries never carry a path (POO-255)', () => {
  it('omits a POSIX-path message entirely, keeping only errno/syscall tokens', () => {
    const error = Object.assign(
      new Error("EACCES: permission denied, open '/tmp/sessions/s1/attachments/9f2_Q3 final.xlsx'"),
      { code: 'EACCES', syscall: 'open' },
    );
    const summary = pathlessDiagSummary(error.message, error);
    expect(summary).toBe('[omitted errno=EACCES syscall=open]');
    expect(summary).not.toContain('/tmp');
    expect(summary).not.toContain('Q3');
    expect(summary).not.toContain('xlsx');
  });

  it('omits a Windows-path message (backslash separator)', () => {
    const error = Object.assign(
      new Error("EPERM: operation not permitted, open 'C:\\Users\\alice\\Client A\\report.docx'"),
      { code: 'EPERM', syscall: 'open' },
    );
    const summary = pathlessDiagSummary(error.message, error);
    expect(summary).toBe('[omitted errno=EPERM syscall=open]');
    expect(summary).not.toContain('alice');
    expect(summary).not.toContain('report');
  });

  it('keeps no fragment of a path with spaces and a rewritten file name', () => {
    const message = "EACCES: permission denied, open '/Volumes/USB/Client A/Alice Zhang 2024-11.xlsx'";
    const summary = pathlessDiagSummary(message, Object.assign(new Error(message), { code: 'EACCES', syscall: 'open' }));
    expect(summary).toBe('[omitted errno=EACCES syscall=open]');
    for (const fragment of ['Volumes', 'USB', 'Client A', 'Alice', 'Zhang', '2024-11', 'xlsx']) {
      expect(summary).not.toContain(fragment);
    }
  });

  it('degrades to [omitted] when the error carries no usable errno/syscall', () => {
    expect(pathlessDiagSummary('Refusing attachment path outside session storage: /tmp/x', null)).toBe('[omitted]');
    expect(pathlessDiagSummary('Not a file: /tmp/x', { code: 'not_a_file' })).toBe('[omitted]');
    expect(pathlessDiagSummary('/plain/path', new Error('opaque'))).toBe('[omitted]');
  });

  it('ignores code/syscall values that are not errno/syscall shaped', () => {
    const summary = pathlessDiagSummary('Failed to convert "/x/Q3 final.xlsx": boom', {
      code: 'not_a_file', // lowercase — not an errno token
      syscall: 'Open', // not lowercase syscall vocabulary
    });
    expect(summary).toBe('[omitted]');

    const overlong = pathlessDiagSummary('EIO: i/o error, open /x', {
      code: `E${'A'.repeat(32)}`, // 33 chars — over the 2..32 token bound
      syscall: 'open',
    });
    expect(overlong).toBe('[omitted syscall=open]');
  });

  it('leaves a path-free message untouched so caller replacements still apply', () => {
    expect(pathlessDiagSummary('Cannot attach empty file', { code: 'EACCES', syscall: 'open' })).toBe('Cannot attach empty file');
    expect(pathlessDiagSummary('Session storage identity mismatch: session-1', null)).toBe('Session storage identity mismatch: session-1');
  });
});

describe('client-error mirror and logged-error families (POO-343)', () => {
  it('persists error_event_sink_failed with its code, status and dropped count only', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'error_event_sink_failed',
      errorCode: 'rate_limited',
      status: 429,
      droppedEvents: 7,
      // Not whitelisted: the dropped batch itself, the admin URL, anything else.
      batch: knownSecrets.conversation,
      adminUrl: 'https://admin.example.test',
    } as never);

    const lines = readAllLines(filePath);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({
      ts: expect.any(String),
      event: 'error_event_sink_failed',
      errorCode: 'rate_limited',
      status: 429,
      droppedEvents: 7,
    });
    expect(scanForSecrets(readFileSync(filePath, 'utf8'))).toEqual([]);
  });

  it('keeps suppressedCount reserved for the coalescer: the sink cannot write it (POO-343 review P3)', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    // The old field name the sink used to set is not on the whitelist any
    // more — a record that carries only the 202 receipt's refusals keeps
    // `rejected`, and a caller-cast `suppressedCount` is dropped.
    writeDiagEvent({ event: 'error_event_sink_failed', rejected: 3 } as never);
    writeDiagEvent({ event: 'error_event_sink_failed', errorCode: 'NETWORK_ERROR', droppedEvents: 5, suppressedCount: 5 } as never);

    const lines = readAllLines(filePath);
    expect(lines[0]).toEqual({ ts: expect.any(String), event: 'error_event_sink_failed', rejected: 3 });
    expect(lines[1]).toEqual({ ts: expect.any(String), event: 'error_event_sink_failed', errorCode: 'NETWORK_ERROR', droppedEvents: 5 });
    expect(lines[1]).not.toHaveProperty('suppressedCount');
  });

  it('scrubs the error_event_sink_failed code when it carries a secret-shaped value', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'error_event_sink_failed',
      errorCode: `Bearer ${knownSecrets.accessToken}`,
      status: 502,
      droppedEvents: 10,
    } as never);

    const [line] = readAllLines(filePath);
    expect(line).toMatchObject({ event: 'error_event_sink_failed', errorCode: 'Bearer [REDACTED]', status: 502 });
    expect(scanForSecrets(readFileSync(filePath, 'utf8'))).toEqual([]);
  });

  it('persists logged_error with scope, code and a scrubbed summary only (CERR-07)', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'logged_error',
      scope: 'session',
      errorCode: 'EACCES',
      errorSummary: `GET https://x/api?token=abcdef123456 failed for ${knownSecrets.phone}`,
      suppressedCount: 2,
      // Not whitelisted: the stack and every other field the log entry had.
      stack: knownSecrets.accessToken,
      message: knownSecrets.conversation,
    } as never);

    const [line] = readAllLines(filePath);
    expect(line).toEqual({
      ts: expect.any(String),
      event: 'logged_error',
      scope: 'session',
      errorCode: 'EACCES',
      errorSummary: `GET https://x/api failed for [REDACTED_PHONE]`,
      suppressedCount: 2,
    });
    expect(scanForSecrets(readFileSync(filePath, 'utf8'))).toEqual([]);
  });

  it('error_reporting_status carries the sink state and nothing else (POO-343)', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'error_reporting_status',
      configured: true,
      enabled: true,
      sink: 'configured',
      ingestUrl: 'http://key@reporting.example.test/1',
    } as never);
    writeDiagEvent({ event: 'error_reporting_status', configured: false, enabled: true, sink: 'unconfigured' } as never);
    // POO-343 review (P3): a config that could not be read yet at startup is
    // `pending`, not `unconfigured` — the sink queues for a lazy
    // re-resolution instead of staying inert.
    writeDiagEvent({ event: 'error_reporting_status', configured: true, enabled: true, sink: 'pending' } as never);

    const lines = readAllLines(filePath);
    expect(lines).toEqual([
      { ts: expect.any(String), event: 'error_reporting_status', configured: true, enabled: true, sink: 'configured' },
      { ts: expect.any(String), event: 'error_reporting_status', configured: false, enabled: true, sink: 'unconfigured' },
      { ts: expect.any(String), event: 'error_reporting_status', configured: true, enabled: true, sink: 'pending' },
    ]);
    expect(scanForSecrets(readFileSync(filePath, 'utf8'))).toEqual([]);
  });

  it('coalesces error_event_sink_failed by (errorCode, status) and keeps refusals apart', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    for (let index = 0; index < 5; index += 1) {
      writeDiagEvent({ event: 'error_event_sink_failed', errorCode: 'rate_limited', status: 429, droppedEvents: 1 } as never);
    }
    writeDiagEvent({ event: 'error_event_sink_failed', errorCode: 'NETWORK_ERROR', droppedEvents: 3 } as never);

    const lines = readAllLines(filePath);
    // First 3 of the identical signature pass through; the distinct
    // (code, no status) signature is its own bucket.
    expect(lines.filter(line => line.status === 429)).toHaveLength(3);
    expect(lines.filter(line => line.errorCode === 'NETWORK_ERROR')).toHaveLength(1);
    expect(getDiagCoalesceStatsForTests()).toEqual({
      buckets: 2,
      suppressed: 2,
      budgetUsed: 4,
      budgetUsedByEvent: { error_event_sink_failed: 4 },
    });

    flushCoalescedDiagEvents();
    const flushed = readAllLines(filePath);
    expect(flushed).toHaveLength(5);
    // The closure carries the LATEST representative plus the coalescer's
    // suppressedCount (the count of folded identical records — the sink's
    // own batch size rides `droppedEvents` instead).
    const closure = flushed.filter(line => line.status === 429 && line.suppressedCount === 2);
    expect(closure).toHaveLength(1);
    expect(closure[0]).toEqual({
      ts: expect.any(String),
      event: 'error_event_sink_failed',
      errorCode: 'rate_limited',
      status: 429,
      droppedEvents: 1,
      suppressedCount: 2,
    });
  });

  it('coalesces logged_error by (scope, errorSummary) and keeps different errors apart', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    for (let index = 0; index < 5; index += 1) {
      writeDiagEvent({ event: 'logged_error', scope: 'main', errorSummary: 'recurring scheduler failure alpha' } as never);
    }
    writeDiagEvent({ event: 'logged_error', scope: 'main', errorSummary: 'recurring scheduler failure beta' } as never);

    const lines = readAllLines(filePath);
    expect(lines.filter(line => line.errorSummary === 'recurring scheduler failure alpha')).toHaveLength(3);
    expect(lines.filter(line => line.errorSummary === 'recurring scheduler failure beta')).toHaveLength(1);
    expect(getDiagCoalesceStatsForTests()).toEqual({
      buckets: 2,
      suppressed: 2,
      budgetUsed: 4,
      budgetUsedByEvent: { logged_error: 4 },
    });

    flushCoalescedDiagEvents();
    const flushed = readAllLines(filePath);
    const closures = flushed.filter(line => line.errorSummary === 'recurring scheduler failure alpha' && typeof line.suppressedCount === 'number');
    expect(closures).toHaveLength(1);
    expect(closures[0]!.suppressedCount).toBe(2);
  });

  it('coalesces session_tool_args_rejected by (toolName, kind) — a retry loop folds into one closure (POO-361)', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    // FB-RQZB-Y2D7 shape: the model retries the SAME rejected call in a tight
    // loop — same tool, same failure category, the unknown-key names may
    // differ but they are not part of the signature.
    for (let index = 0; index < 6; index += 1) {
      writeDiagEvent({
        event: 'session_tool_args_rejected',
        toolName: 'project_context_search',
        kind: 'unknown_keys',
        unknownKeys: index % 2 === 0 ? ['displayName', 'intent'] : ['intent'],
        issues: ['args: Unrecognized key(s) in object: \'intent\''],
        model: 'deepseek-chat',
      } as never);
    }
    // A different tool keeps its own bucket, and so does a different failure
    // category of the SAME tool.
    writeDiagEvent({ event: 'session_tool_args_rejected', toolName: 'request_user_input', kind: 'unknown_keys', unknownKeys: ['meta'], issues: ['args: bad'] } as never);
    writeDiagEvent({ event: 'session_tool_args_rejected', toolName: 'project_context_search', kind: 'invalid', issues: ['args.scope: required'] } as never);

    const lines = readAllLines(filePath);
    expect(lines.filter(line => line.toolName === 'project_context_search' && line.kind === 'unknown_keys')).toHaveLength(3);
    expect(lines.filter(line => line.toolName === 'request_user_input')).toHaveLength(1);
    expect(lines.filter(line => line.kind === 'invalid')).toHaveLength(1);
    expect(getDiagCoalesceStatsForTests()).toEqual({
      buckets: 3,
      suppressed: 3,
      budgetUsed: 5,
      budgetUsedByEvent: { session_tool_args_rejected: 5 },
    });

    flushCoalescedDiagEvents();
    const flushed = readAllLines(filePath);
    expect(flushed).toHaveLength(6);
    // One closure for the retry loop: the latest representative (array
    // fields included) plus the count of folded records.
    const closure = flushed.find(line => line.toolName === 'project_context_search' && typeof line.suppressedCount === 'number');
    expect(closure).toEqual({
      ts: expect.any(String),
      event: 'session_tool_args_rejected',
      toolName: 'project_context_search',
      kind: 'unknown_keys',
      unknownKeys: ['intent'],
      issues: ['args: Unrecognized key(s) in object: \'intent\''],
      model: 'deepseek-chat',
      suppressedCount: 3,
    });
  });
});

describe('session_tool_args_rejected field whitelist (POO-361 rule 05)', () => {
  it('lands with its names-only fields, truncates arrays and scrubs field values', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'session_tool_args_rejected',
      toolName: 'project_context_search',
      kind: 'unknown_keys',
      // 25 unknown keys: the writer caps arrays at 20 items.
      unknownKeys: Array.from({ length: 25 }, (_, index) => `key_${String(index).padStart(2, '0')}`),
      // One issue over the string cap (a CJK filler the run-based redaction
      // rules leave alone, so truncation is what actually gets asserted):
      // scrubbed to 200 chars + ellipsis; one credential-shaped issue: scrubbed.
      issues: [
        `args: ${'字段'.repeat(200)}`,
        'args: password=CorrectHorseBattery! is not a string',
      ],
      model: 'glm-5.3-flash',
      // Not whitelisted: the model's actual arguments never enter the log.
      args: { query: 'Build Hour 活动卡', displayName: 'Search Documents' },
    } as never);

    const lines = readAllLines(filePath);
    expect(lines).toHaveLength(1);
    const record = lines[0]!;
    expect(record.event).toBe('session_tool_args_rejected');
    expect(record.toolName).toBe('project_context_search');
    expect(record.kind).toBe('unknown_keys');
    expect(record.model).toBe('glm-5.3-flash');
    // The array arrived whole at the API boundary and is capped at 20 items.
    const unknownKeys = record.unknownKeys as string[];
    expect(unknownKeys).toHaveLength(20);
    expect(unknownKeys[0]).toBe('key_00');
    expect(unknownKeys[19]).toBe('key_19');
    const issues = record.issues as string[];
    expect(issues).toHaveLength(2);
    expect(issues[0]!.length).toBeLessThanOrEqual(201);
    expect(issues[0]!.endsWith('…')).toBe(true);
    expect(issues[1]).toContain('[REDACTED]');
    // The non-whitelisted `args` field (the model's actual parameter values)
    // was dropped by the field whitelist, not just scrubbed.
    expect(record.args).toBeUndefined();
    expect(JSON.stringify(record)).not.toContain('Build Hour');
    expect(JSON.stringify(record)).not.toContain('CorrectHorseBattery!');
  });

  it('is a pass-through record for subscribers (error mirror) exactly as written', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    const notified: Array<Record<string, unknown>> = [];
    onDiagEvent(record => notified.push(record as unknown as Record<string, unknown>));
    writeDiagEvent({
      event: 'session_tool_args_rejected',
      toolName: 'project_context_read',
      kind: 'invalid',
      unknownKeys: [],
      issues: ['args.scope: Required'],
    } as never);
    // First record of a fresh signature lands verbatim and reaches the
    // forwarding listener (forwardDiagRecord) in the same shape. An empty
    // array field is kept as an empty array; an omitted field (model here)
    // is dropped.
    expect(notified).toHaveLength(1);
    expect(notified[0]).toEqual({
      ts: expect.any(String),
      event: 'session_tool_args_rejected',
      toolName: 'project_context_read',
      kind: 'invalid',
      unknownKeys: [],
      issues: ['args.scope: Required'],
    });
    expect(notified[0]!.model).toBeUndefined();
    expect(readAllLines(filePath)).toHaveLength(1);
  });
});

describe('compile_cache_status field whitelist (POO-413 PERF-M1)', () => {
  it('lands with status, dir and the errno reason code', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'compile_cache_status',
      status: 'failed',
      dir: 'node-compile-cache/v22.21.1-x',
      reason: 'ENOTDIR',
    });

    expect(readAllLines(filePath)).toEqual([
      {
        ts: expect.any(String),
        event: 'compile_cache_status',
        status: 'failed',
        dir: 'node-compile-cache/v22.21.1-x',
        reason: 'ENOTDIR',
      },
    ]);
  });

  it('still drops its OWN unknown fields — the raw failure message has no route in', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'compile_cache_status',
      status: 'failed',
      reason: 'ENOTDIR',
      // Not whitelisted: the API's free-text message can carry absolute paths.
      message: "ENOTDIR: not a directory, open '/Users/alice/Library/Polo AI/node-compile-cache'",
    } as never);

    const [record] = readAllLines(filePath);
    expect(record).toEqual({
      ts: expect.any(String),
      event: 'compile_cache_status',
      status: 'failed',
      reason: 'ENOTDIR',
    });
    expect(JSON.stringify(record)).not.toContain('/Users/alice');
  });

  it('keeps refusing unknown fields on OTHER events — `reason` there is not whitelisted', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'admin_login_finished',
      method: 'password',
      ok: true,
      // Not whitelisted on this event: adding it to compile_cache_status must
      // not loosen any other family.
      reason: 'ENOTDIR',
    } as never);

    const [record] = readAllLines(filePath);
    expect(Object.keys(record!).sort()).toEqual(['event', 'method', 'ok', 'ts']);
    expect(record!.reason).toBeUndefined();
  });
});

describe('POO-437 turn_timing — the per-turn timing record family', () => {
  /** One valid record; individual fields are overridden per test. */
  function validTurnTiming(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
    return {
      v: TURN_TIMING_VERSION,
      appVersion: '0.83.0',
      platform: 'darwin-arm64',
      sessionKind: 'desktop',
      billing: 'v2',
      newSession: false,
      modelFamily: 'deepseek',
      stopReason: 'end_turn',
      sendToAgentReadyMs: 120,
      agentReadyToChatStartingMs: 80,
      chatStartingToFirstActivityMs: 610,
      chatStartingToFirstTextMs: 1400,
      totalMs: 5200,
      steps: 3,
      retries: 0,
      httpErrors: 0,
      ...overrides,
    };
  }

  it('passes a fully valid record through unchanged', () => {
    const record = validTurnTiming();
    expect(normalizeTurnTimingRecord(record)).toEqual(record as never);
  });

  it('discards the whole record when any field is missing, unknown, or off-contract', () => {
    const base = validTurnTiming();
    // Each key missing one at a time — every field is required.
    for (const key of Object.keys(base)) {
      const partial = { ...base };
      delete partial[key];
      expect(normalizeTurnTimingRecord(partial)).toBeNull();
    }
    // An extra field must reject the record: no free-text channel may ride along.
    expect(normalizeTurnTimingRecord({ ...base, note: 'hello' })).toBeNull();
    expect(normalizeTurnTimingRecord({ ...base, prompt: 'summarize this file' })).toBeNull();
  });

  it('accepts only enum values for sessionKind, billing, modelFamily and stopReason', () => {
    const base = validTurnTiming();
    for (const [field, rejected] of [
      ['sessionKind', 'Desktop'],
      ['billing', 'managed'],
      ['modelFamily', 'claude'],
      ['stopReason', 'user_left'],
    ] as const) {
      expect(normalizeTurnTimingRecord({ ...base, [field]: rejected })).toBeNull();
    }
  });

  it('accepts only bounded identifier-shaped strings — no free text, no paths', () => {
    const base = validTurnTiming();
    for (const [field, rejected] of [
      ['appVersion', '0.83.0 with a whole sentence in it'],
      ['appVersion', '/Users/alice/secret-roadmap/brief.md'],
      ['appVersion', '0.83.0; rm -rf /'],
      ['appVersion', ''],
      ['appVersion', '0'.repeat(33)],
      // The platform pattern IS the contract's identifierPattern (one
      // hyphen-joined `<os>-<arch>` shape is what the client produces; the
      // parser enforces the same bounded identifier charset the backend
      // does). The slash shapes are the REJECTED history here.
      ['platform', 'darwin/arm64'],
      ['platform', 'darwin/arm64/extra'],
      ['platform', 'Darwin/ARM64'],
      ['platform', 'darwin/arm 64'],
      ['platform', 'darwin//arm64'],
      ['platform', 'a'.repeat(65)],
    ] as const) {
      expect(normalizeTurnTimingRecord({ ...base, [field]: rejected })).toBeNull();
    }
  });

  it('accepts the contract bounds: durations to one day, steps to 1000, failure counts to 50', () => {
    const base = validTurnTiming();
    for (const field of ['sendToAgentReadyMs', 'agentReadyToChatStartingMs', 'chatStartingToFirstActivityMs', 'chatStartingToFirstTextMs', 'totalMs'] as const) {
      expect(normalizeTurnTimingRecord({ ...base, [field]: -1 })).toBeNull();
      expect(normalizeTurnTimingRecord({ ...base, [field]: 1.5 })).toBeNull();
      expect(normalizeTurnTimingRecord({ ...base, [field]: Number.NaN })).toBeNull();
      expect(normalizeTurnTimingRecord({ ...base, [field]: Number.POSITIVE_INFINITY })).toBeNull();
      expect(normalizeTurnTimingRecord({ ...base, [field]: 86_400_000 })).not.toBeNull();
      expect(normalizeTurnTimingRecord({ ...base, [field]: 86_400_001 })).toBeNull();
      expect(normalizeTurnTimingRecord({ ...base, [field]: 2_147_483_648 })).toBeNull();
    }
    expect(normalizeTurnTimingRecord({ ...base, steps: 1_000 })).not.toBeNull();
    expect(normalizeTurnTimingRecord({ ...base, steps: 1_001 })).toBeNull();
    expect(normalizeTurnTimingRecord({ ...base, retries: 50 })).not.toBeNull();
    expect(normalizeTurnTimingRecord({ ...base, retries: 51 })).toBeNull();
    expect(normalizeTurnTimingRecord({ ...base, httpErrors: 50 })).not.toBeNull();
    expect(normalizeTurnTimingRecord({ ...base, httpErrors: 51 })).toBeNull();
    for (const field of ['steps', 'retries', 'httpErrors'] as const) {
      expect(normalizeTurnTimingRecord({ ...base, [field]: -3 })).toBeNull();
      expect(normalizeTurnTimingRecord({ ...base, [field]: 2.2 })).toBeNull();
      expect(normalizeTurnTimingRecord({ ...base, [field]: 1_000_001 })).toBeNull();
    }
    expect(normalizeTurnTimingRecord({ ...base, v: 2 })).toBeNull();
    expect(normalizeTurnTimingRecord({ ...base, newSession: 'yes' })).toBeNull();
    expect(normalizeTurnTimingRecord(null)).toBeNull();
    expect(normalizeTurnTimingRecord('turn_timing')).toBeNull();
  });

  it('accepts null for the four phase fields (not reached) and never for totalMs or the counts', () => {
    const base = validTurnTiming();
    for (const field of ['sendToAgentReadyMs', 'agentReadyToChatStartingMs', 'chatStartingToFirstActivityMs', 'chatStartingToFirstTextMs'] as const) {
      expect(normalizeTurnTimingRecord({ ...base, [field]: null })).not.toBeNull();
    }
    expect(normalizeTurnTimingRecord({ ...base, totalMs: null })).toBeNull();
    expect(normalizeTurnTimingRecord({ ...base, steps: null })).toBeNull();
    expect(normalizeTurnTimingRecord({ ...base, retries: null })).toBeNull();
    expect(normalizeTurnTimingRecord({ ...base, httpErrors: null })).toBeNull();
  });

  it('timing_upload_rejected lands as counts only and folds by its (accepted, rejected) signature', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    for (let index = 0; index < COALESCE_PASS_THROUGH + 4; index += 1) {
      writeDiagEvent({ event: 'timing_upload_rejected', accepted: 0, rejected: 3 } as never);
    }
    // A different (accepted, rejected) split keeps its own bucket.
    writeDiagEvent({ event: 'timing_upload_rejected', accepted: 1, rejected: 2 } as never);
    flushCoalescedDiagEvents();

    const lines = readAllLines(filePath);
    const foldeds = lines.filter(line => line.event === 'timing_upload_rejected');
    // Pass-through verbatim + ONE closure for the folded run + the distinct
    // signature verbatim.
    const closures = foldeds.filter(line => typeof line.suppressedCount === 'number');
    expect(foldeds.every(line => line.accepted !== undefined && line.rejected !== undefined)).toBe(true);
    expect(closures.length).toBe(1);
    expect(closures[0]!.accepted).toBe(0);
    expect(closures[0]!.rejected).toBe(3);
  });

  it('lands verbatim past the coalescing pass-through and per-family budget — one record per turn is never sampled away', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    // Far beyond COALESCE_PASS_THROUGH (3) and COALESCE_GLOBAL_BUDGET (30):
    // turn_timing is NOT a coalescable family, so identical records must all
    // land, with no suppressedCount closure anywhere.
    const total = COALESCE_GLOBAL_BUDGET + COALESCE_PASS_THROUGH + 7;
    for (let index = 0; index < total; index += 1) {
      writeDiagEvent({ event: 'turn_timing', ...validTurnTiming({ totalMs: 1000 + index }) } as never);
    }

    const lines = readAllLines(filePath);
    expect(lines).toHaveLength(total);
    expect(lines.every(line => line.event === 'turn_timing')).toBe(true);
    expect(lines.some(line => 'suppressedCount' in line)).toBe(false);
    // Durations arrive as numbers, not strings: aggregates read them directly.
    expect(lines[0]!.totalMs).toBe(1000);
    expect(lines[total - 1]!.totalMs).toBe(1000 + total - 1);
    // Every string field stays inside the enum/identifier vocabulary.
    for (const line of lines) {
      expect(line.sessionKind).toBe('desktop');
      expect(line.billing).toBe('v2');
      expect(line.modelFamily).toBe('deepseek');
      expect(line.stopReason).toBe('end_turn');
      expect(typeof line.appVersion).toBe('string');
      expect((line.appVersion as string).length).toBeLessThanOrEqual(32);
    }
  });

  it('keeps the four nullable phase keys as explicit nulls in the local log (not reached ≠ absent)', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'turn_timing',
      ...validTurnTiming({
        sendToAgentReadyMs: null,
        agentReadyToChatStartingMs: null,
        chatStartingToFirstActivityMs: null,
        chatStartingToFirstTextMs: null,
      }),
    } as never);

    const [line] = readAllLines(filePath);
    expect(line!.sendToAgentReadyMs).toBeNull();
    expect(line!.agentReadyToChatStartingMs).toBeNull();
    expect(line!.chatStartingToFirstActivityMs).toBeNull();
    expect(line!.chatStartingToFirstTextMs).toBeNull();
    expect(line!.totalMs).toBe(5200);
  });

  it('drops fields outside the turn_timing whitelist at the writer, even when cast past the types', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'turn_timing',
      ...validTurnTiming(),
      // Not whitelisted: a caller's mistake must never reach the log, and the
      // sanitizer must not be what stands between a message and the file.
      message: knownSecrets.conversation,
    } as never);

    const [line] = readAllLines(filePath);
    expect(Object.keys(line!).sort()).not.toContain('message');
    expect(scanForSecrets(readFileSync(filePath, 'utf8'))).toEqual([]);
  });
});

describe('POO-479 unit 4 — turn_outcome / turn_no_motion_resend diag events and the widened stopReason enum', () => {
  function validTurnTiming(): Record<string, unknown> {
    return {
      v: TURN_TIMING_VERSION,
      appVersion: '0.88.0',
      platform: 'darwin-arm64',
      sessionKind: 'desktop',
      billing: 'v2',
      newSession: false,
      modelFamily: 'deepseek',
      stopReason: 'end_turn',
      sendToAgentReadyMs: 120,
      agentReadyToChatStartingMs: 80,
      chatStartingToFirstActivityMs: 610,
      chatStartingToFirstTextMs: 1400,
      totalMs: 5200,
      steps: 3,
      retries: 0,
      httpErrors: 0,
    };
  }

  it('the stopReason enum grew to the 11-value worker terminal vocabulary — every value passes', () => {
    expect(TURN_TIMING_STOP_REASONS).toEqual([
      'end_turn', 'tool_use', 'aborted', 'error', 'unknown',
      'output_limit', 'thinking_only', 'empty_response', 'stalled', 'no_response', 'compaction_failed',
    ]);
    for (const reason of TURN_TIMING_STOP_REASONS) {
      expect(normalizeTurnTimingRecord({ ...validTurnTiming(), stopReason: reason })).not.toBeNull();
    }
    // The invented vocabulary stays rejected (fail closed, as before).
    expect(normalizeTurnTimingRecord({ ...validTurnTiming(), stopReason: 'turn_incomplete' })).toBeNull();
    expect(normalizeTurnTimingRecord({ ...validTurnTiming(), stopReason: 'context_overflow' })).toBeNull();
  });

  it('turn_outcome lands with outcome/reasons/counters only — free text is dropped', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'turn_outcome',
      outcome: 'incomplete',
      reasons: ['output_limit_text', 'compaction_failed_presend'],
      continuations: 1,
      thinkingRetries: 0,
      emptyRetries: 0,
      toolBlocks: 0,
      limitDowngrades: 2,
      overflowResends: 0,
      compactions: 1,
      segments: 0,
      // Not whitelisted: reply text and turn correlation must never ride along.
      message: 'the reply body',
      turnId: 'pi-turn-3',
    } as never);

    const [record] = readAllLines(filePath);
    expect(record!.event).toBe('turn_outcome');
    expect(record!.outcome).toBe('incomplete');
    expect(record!.reasons).toEqual(['output_limit_text', 'compaction_failed_presend']);
    expect(record!.continuations).toBe(1);
    expect(record!.limitDowngrades).toBe(2);
    expect(record!.compactions).toBe(1);
    expect(Object.keys(record!).sort()).not.toContain('message');
    expect(Object.keys(record!).sort()).not.toContain('turnId');
  });

  it('turn_no_motion_resend lands with the machine id and attempt only — never the message text', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({
      event: 'turn_no_motion_resend',
      messageId: 'msg-1770000000-abc123',
      attempt: 1,
      // Not whitelisted: the silent replay must leave no content trace.
      message: 'please write the annual report',
    } as never);

    const [record] = readAllLines(filePath);
    expect(record!.event).toBe('turn_no_motion_resend');
    expect(record!.messageId).toBe('msg-1770000000-abc123');
    expect(record!.attempt).toBe(1);
    expect(Object.keys(record!).sort()).not.toContain('message');
    expect(JSON.stringify(record)).not.toContain('annual report');
  });
});

// ---------------------------------------------------------------------------
// POO-664: the nine new chat-feedback / channel-honesty event names accept
// ONLY their whitelisted fields — message text and ids never land.
// ---------------------------------------------------------------------------
describe('POO-664 diag events (whitelist only)', () => {
  it('chat_feedback_* carry counts/categories/durations only', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({ event: 'chat_feedback_started', platform: 'lark', batchSize: 3 });
    writeDiagEvent({
      event: 'chat_feedback_settled',
      platform: 'lark',
      outcome: 'failed',
      category: 'network',
      batchSize: 1,
      durationMs: 4321,
    });
    writeDiagEvent({ event: 'chat_feedback_nudge', platform: 'lark', nudge: 2, durationMs: 1_200_000 });
    writeDiagEvent({ event: 'chat_feedback_retry_offered', platform: 'wecom', category: 'network' });
    writeDiagEvent({ event: 'chat_feedback_retry_accepted', platform: 'wecom', category: 'network' });
    // Not whitelisted: message ids and text must never ride.
    writeDiagEvent({
      event: 'chat_feedback_settled',
      platform: 'lark',
      outcome: 'succeeded',
      messageId: 'om-secret',
      text: '原始消息内容',
    } as never);

    const records = readAllLines(filePath);
    const started = records.find(r => r.event === 'chat_feedback_started')!;
    expect(started).toMatchObject({ platform: 'lark', batchSize: 3 });
    const settled = records.filter(r => r.event === 'chat_feedback_settled');
    expect(settled).toHaveLength(2);
    expect(settled[0]).toMatchObject({ outcome: 'failed', category: 'network' });
    expect(Object.keys(settled[1]!).sort()).not.toContain('messageId');
    expect(JSON.stringify(records)).not.toContain('原始消息内容');
    expect(JSON.stringify(records)).not.toContain('om-secret');
    const nudge = records.find(r => r.event === 'chat_feedback_nudge')!;
    expect(nudge).toMatchObject({ nudge: 2 });
    disableDiagLog();
  });

  it('chat_reaction_failed / connector_channel_* accept only machine codes', () => {
    const filePath = tempLogPath();
    enableDiagLog({ filePath });
    writeDiagEvent({ event: 'chat_reaction_failed', platform: 'lark', op: 'create', errorCode: 'nonzero_exit' });
    writeDiagEvent({ event: 'connector_channel_reconnecting', connector: 'feishu', reason: 'consumer_transient_exit' });
    writeDiagEvent({ event: 'connector_channel_recovered', connector: 'feishu', durationMs: 42_000, noticeSent: true });
    writeDiagEvent({ event: 'connector_worker_respawn', connector: 'wechat', ok: true, attempt: 1, reason: 'worker_exit' });
    writeDiagEvent({ event: 'connector_worker_respawn', connector: 'wechat', ok: false, attempt: 5, reason: 'crash_loop' });

    const records = readAllLines(filePath);
    expect(records.find(r => r.event === 'chat_reaction_failed')).toMatchObject({ op: 'create', errorCode: 'nonzero_exit' });
    expect(records.find(r => r.event === 'connector_channel_reconnecting')).toMatchObject({ reason: 'consumer_transient_exit' });
    expect(records.find(r => r.event === 'connector_channel_recovered')).toMatchObject({ noticeSent: true });
    const respawns = records.filter(r => r.event === 'connector_worker_respawn');
    expect(respawns).toHaveLength(2);
    expect(respawns[1]).toMatchObject({ ok: false, reason: 'crash_loop' });
    disableDiagLog();
  });
});
