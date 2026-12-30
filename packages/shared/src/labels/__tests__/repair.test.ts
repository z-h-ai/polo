import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  statSync,
  chmodSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { repairLegacyLabelIds } from '../repair.ts';
import { atomicWriteFileSync } from '../../utils/files.ts';
import { loadLabelConfigReadOnly, saveLabelConfig } from '../storage.ts';
import { generateLabelId } from '../id.ts';
import { readSessionHeader } from '../../sessions/jsonl.ts';

/**
 * POO-523: repairLegacyLabelIds must fix the pre-POO-510 EMPTY label id
 * across BOTH session stores (personal {workspace}/sessions/ AND
 * {workspace}/project-sessions/{projectId}/sessions/), rewrite only the
 * labels array of the first header line, and stay zero-write when there is
 * nothing to repair. Scenarios = LREPAIR-01..06 from the card.
 */

const LEGACY_NAME = '已完成';
const PERSONAL_FILE = join('sessions', 'personal-1', 'session.jsonl');
const PROJECT_FILE = join('project-sessions', 'proj-1', 'sessions', 'project-1', 'session.jsonl');

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'labels-repair-test-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

/** Write a session file exactly like writeSessionJsonl: compact header line, then message lines. */
function writeSessionFile(relPath: string, header: Record<string, unknown>, messageLines: string[]): string {
  const sessionFile = join(root, relPath);
  mkdirSync(join(sessionFile, '..'), { recursive: true });
  const body = JSON.stringify(header) + '\n' + messageLines.join('\n') + '\n';
  writeFileSync(sessionFile, body, 'utf-8');
  return sessionFile;
}

/** Seed a workspace whose second label carries the legacy empty id, in both stores. */
function seedLegacyWorkspace(): string {
  saveLabelConfig(root, {
    version: 1,
    labels: [
      { id: 'bug', name: 'Bug' },
      { id: '', name: LEGACY_NAME },
    ],
  });
  // labels placed mid-header so byte-suffix preservation is actually exercised
  writeSessionFile(PERSONAL_FILE, {
    id: 'personal-1',
    name: 'Personal',
    createdAt: 1700000000000,
    lastUsedAt: 1700000000000,
    labels: ['', '::重要', 'bug'],
    hidden: false,
    isFlagged: false,
  }, [
    JSON.stringify({ type: 'user', content: 'hello' }),
    '{"type":"assistant","content":"trunca', // crashed/truncated line — must survive verbatim
  ]);
  writeSessionFile(PROJECT_FILE, {
    id: 'project-1',
    name: 'Project',
    createdAt: 1700000000001,
    lastUsedAt: 1700000000001,
    labels: ['', 'bug'],
    hidden: false,
  }, [
    JSON.stringify({ type: 'user', content: 'world' }),
  ]);
  return generateLabelId(LEGACY_NAME, new Set(['bug']));
}

/** Rewrite ONLY the labels array of a session header (used to simulate an interrupted run). */
function rewriteHeaderLabels(relPath: string, newLabels: string[]): void {
  const sessionFile = join(root, relPath);
  const content = readFileSync(sessionFile, 'utf-8');
  const firstNewline = content.indexOf('\n');
  const header = JSON.parse(content.slice(0, firstNewline)) as Record<string, unknown>;
  header.labels = newLabels;
  writeFileSync(
    sessionFile,
    JSON.stringify(header) + content.slice(firstNewline),
    'utf-8',
  );
}

interface TreeSnapshot {
  files: Map<string, Buffer>;
  dirs: string[];
}

function snapshotTree(base: string): TreeSnapshot {
  const files = new Map<string, Buffer>();
  const dirs: string[] = [];
  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        dirs.push(p);
        walk(p);
      } else {
        files.set(p, readFileSync(p));
      }
    }
  }
  walk(base);
  dirs.sort();
  return { files, dirs };
}

function expectTreesIdentical(before: TreeSnapshot, after: TreeSnapshot): void {
  expect(after.dirs).toEqual(before.dirs);
  expect([...after.files.keys()].sort()).toEqual([...before.files.keys()].sort());
  for (const [p, content] of before.files) {
    expect(after.files.get(p)!.equals(content)).toBe(true);
  }
}

// ------------------------------------------------------------
// LREPAIR-01..06
// ------------------------------------------------------------

describe('repairLegacyLabelIds', () => {
  it('LREPAIR-01: migrates the empty id in personal AND project session stores', () => {
    const newId = seedLegacyWorkspace();
    expect(newId.startsWith('u-')).toBe(true);

    const result = repairLegacyLabelIds(root);
    expect(result.ok).toBe(true);
    expect(result.repaired).toBe(1);
    expect(result.sessionsUpdated).toBe(2);

    // config: the empty-id node now carries the new id; the other label untouched
    const config = loadLabelConfigReadOnly(root)!;
    expect(config.labels.find(l => l.name === LEGACY_NAME)!.id).toBe(newId);
    expect(config.labels.find(l => l.id === 'bug')).toBeDefined();

    // both stores migrated (id-equality matching → labels visible in the UI again)
    expect(readSessionHeader(join(root, PERSONAL_FILE))!.labels)
      .toEqual([newId, `${newId}::重要`, 'bug']);
    expect(readSessionHeader(join(root, PROJECT_FILE))!.labels)
      .toEqual([newId, 'bug']);

    // message lines (including the crashed one) still present
    const body = readFileSync(join(root, PERSONAL_FILE), 'utf-8').split('\n');
    expect(body[1]).toBe(JSON.stringify({ type: 'user', content: 'hello' }));
    expect(body[2]).toBe('{"type":"assistant","content":"trunca');
  });

  // CNB runner（linux 容器）以 root 跑（-u root）：chmod 权限位对 root 不生效，本用例的「权限位失效→可读/可写」语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-2bo-1kb41jlt4）。
  it.skipIf(process.getuid?.() === 0)('LREPAIR-02: on a session write failure rolls back rewritten sessions, leaves config, converges on retry', () => {
    seedLegacyWorkspace();
    const personalFile = join(root, PERSONAL_FILE);
    const projectFile = join(root, PROJECT_FILE);
    const projectDir = join(projectFile, '..');
    const configPath = join(root, 'labels', 'config.json');

    const configBefore = readFileSync(configPath);
    const personalBefore = readFileSync(personalFile);
    const projectBefore = readFileSync(projectFile);

    // project session dir becomes unwritable AFTER the personal one is rewritten
    chmodSync(projectDir, 0o500);
    try {
      const result = repairLegacyLabelIds(root);
      expect(result.ok).toBe(false);
      expect(result.failedSessionPath).toBe(projectFile);
      expect(result.repaired).toBe(0);
      expect(result.sessionsUpdated).toBe(0);

      // config untouched
      expect(readFileSync(configPath).equals(configBefore)).toBe(true);
      expect(loadLabelConfigReadOnly(root)!.labels.find(l => l.name === LEGACY_NAME)!.id).toBe('');
      // rewritten personal session restored to its original bytes (not dangling)
      expect(readFileSync(personalFile).equals(personalBefore)).toBe(true);
      expect(readFileSync(projectFile).equals(projectBefore)).toBe(true);

      // no stray temp files
      expect(readdirSync(projectDir).some(f => f.includes('.tmp'))).toBe(false);
    } finally {
      chmodSync(projectDir, 0o755);
    }

    // recovered → next boot converges to the same deterministic id
    const retry = repairLegacyLabelIds(root);
    expect(retry.ok).toBe(true);
    expect(retry.sessionsUpdated).toBe(2);
    const newId = generateLabelId(LEGACY_NAME, new Set(['bug']));
    expect(readSessionHeader(projectFile)!.labels).toEqual([newId, 'bug']);
    expect(loadLabelConfigReadOnly(root)!.labels.find(l => l.name === LEGACY_NAME)!.id).toBe(newId);
  });

  it('LREPAIR-03: rewrites only the labels array — every other byte stays identical', () => {
    const newId = seedLegacyWorkspace();
    const personalFile = join(root, PERSONAL_FILE);

    const before = readFileSync(personalFile);
    repairLegacyLabelIds(root);
    const after = readFileSync(personalFile);

    const beforeFirstNewline = before.indexOf(0x0a);
    const afterFirstNewline = after.indexOf(0x0a);

    // everything after the first line: byte-identical
    expect(after.subarray(afterFirstNewline + 1).equals(before.subarray(beforeFirstNewline + 1))).toBe(true);

    // within the first line: bytes before "labels" and after the old array are identical
    const beforeLine = before.toString('utf8', 0, beforeFirstNewline);
    const afterLine = after.toString('utf8', 0, afterFirstNewline);
    const oldSegment = '"labels":' + JSON.stringify(['', '::重要', 'bug']);
    const newSegment = '"labels":' + JSON.stringify([newId, `${newId}::重要`, 'bug']);
    const start = beforeLine.indexOf(oldSegment);
    expect(start).toBeGreaterThan(0);
    const end = start + oldSegment.length;
    expect(afterLine.slice(0, start)).toBe(beforeLine.slice(0, start));
    expect(afterLine.slice(start)).toBe(newSegment + beforeLine.slice(end));

    // header metadata not refreshed, header still parses with migrated labels
    const header = JSON.parse(afterLine) as Record<string, unknown>;
    expect(header.lastUsedAt).toBe(1700000000000);
    expect(header.createdAt).toBe(1700000000000);
    expect(header.hidden).toBe(false);
    expect(header.isFlagged).toBe(false);
    expect(readSessionHeader(personalFile)!.labels).toEqual([newId, `${newId}::重要`, 'bug']);
  });

  it('LREPAIR-04: a workspace without an empty id is a zero-write no-op', () => {
    // no labels/ directory at all, plus healthy sessions without empty ids
    writeSessionFile(PERSONAL_FILE, {
      id: 'personal-1',
      name: 'Personal',
      labels: ['bug', 'priority::3'],
    }, [JSON.stringify({ type: 'user', content: 'hi' })]);
    writeSessionFile(PROJECT_FILE, {
      id: 'project-1',
      name: 'Project',
      labels: ['bug'],
    }, [JSON.stringify({ type: 'user', content: 'yo' })]);

    const before = snapshotTree(root);
    expect(before.dirs.some(d => d === join(root, 'labels'))).toBe(false);

    const result = repairLegacyLabelIds(root);
    expect(result).toEqual({ repaired: 0, sessionsUpdated: 0, ok: true });

    // no file created, no directory created, no content touched
    expectTreesIdentical(before, snapshotTree(root));
    expect(before.files.has(join(root, 'labels', 'config.json'))).toBe(false);
  });

  it('LREPAIR-05: after an interrupted run (sessions migrated, config not saved) the next run recomputes the same id and converges', () => {
    const newId = seedLegacyWorkspace();

    // simulate the crash: sessions already rewritten, config still holds ''
    rewriteHeaderLabels(PERSONAL_FILE, [newId, `${newId}::重要`, 'bug']);
    rewriteHeaderLabels(PROJECT_FILE, [newId, 'bug']);
    expect(loadLabelConfigReadOnly(root)!.labels.find(l => l.name === LEGACY_NAME)!.id).toBe('');

    const projectFile = join(root, PROJECT_FILE);
    const projectMtime = statSync(projectFile).mtimeMs;

    const result = repairLegacyLabelIds(root);
    expect(result.ok).toBe(true);
    expect(result.repaired).toBe(1);
    expect(result.sessionsUpdated).toBe(0); // sessions already migrated — no rewrite

    // same id recomputed, config converged, sessions untouched
    expect(loadLabelConfigReadOnly(root)!.labels.find(l => l.name === LEGACY_NAME)!.id).toBe(newId);
    expect(readSessionHeader(projectFile)!.labels).toEqual([newId, 'bug']);
    expect(statSync(projectFile).mtimeMs).toBe(projectMtime);
  });

  it('LREPAIR-06: a second run after a successful repair writes nothing', () => {
    seedLegacyWorkspace();
    expect(repairLegacyLabelIds(root).ok).toBe(true);

    const before = snapshotTree(root);
    const mtimes = new Map([...before.files.keys()].map(p => [p, statSync(p).mtimeMs]));

    const second = repairLegacyLabelIds(root);
    expect(second).toEqual({ repaired: 0, sessionsUpdated: 0, ok: true });

    expectTreesIdentical(before, snapshotTree(root));
    for (const [p, mtime] of mtimes) {
      expect(statSync(p).mtimeMs).toBe(mtime);
    }
    // no stray temp files anywhere
    for (const p of snapshotTree(root).files.keys()) {
      expect(p.endsWith('.tmp')).toBe(false);
    }
  });

  it('a corrupt config is reported as no-op and the file on disk is never rewritten', () => {
    seedLegacyWorkspace();
    const configPath = join(root, 'labels', 'config.json');
    writeFileSync(configPath, '{not-json', 'utf-8');

    const before = snapshotTree(root);
    const result = repairLegacyLabelIds(root);
    expect(result).toEqual({ repaired: 0, sessionsUpdated: 0, ok: true });
    expectTreesIdentical(before, snapshotTree(root));
    expect(readFileSync(configPath, 'utf-8')).toBe('{not-json');
  });

  it('reports rollbackFailed (after one retry) when a rollback write fails, and still leaves the config unsaved', () => {
    seedLegacyWorkspace();
    const personalFile = join(root, PERSONAL_FILE);
    const projectFile = join(root, PROJECT_FILE);
    const configPath = join(root, 'labels', 'config.json');
    const configBefore = readFileSync(configPath);
    const personalBefore = readFileSync(personalFile);
    const projectBefore = readFileSync(projectFile);
    const newId = generateLabelId(LEGACY_NAME, new Set(['bug']));

    // Personal forward write succeeds; its rollback writes then fail twice.
    // The project forward write fails the run (its file is never changed), so
    // its rollbacks succeed. The seam delegates to the real atomic write when
    // it does not throw, so the on-disk state matches production semantics.
    const writes: Array<{ path: string; data: Buffer }> = [];
    const failingWrite = (path: string, data: Buffer): void => {
      const attemptForPath = writes.filter(w => w.path === path).length + 1;
      writes.push({ path, data });
      if (path === personalFile && attemptForPath >= 2) throw new Error('EIO: rollback disk gone');
      if (path === projectFile && attemptForPath === 1) throw new Error('EIO: disk full');
      atomicWriteFileSync(path, data);
    };

    const result = repairLegacyLabelIds(root, failingWrite);
    expect(result.ok).toBe(false);
    expect(result.failedSessionPath).toBe(projectFile);
    expect(result.rollbackFailed).toEqual([personalFile]);
    expect(result.repaired).toBe(0);
    expect(result.sessionsUpdated).toBe(0);

    // exactly ONE synchronous retry: personal = 1 forward + 2 rollback attempts
    const personalWrites = writes.filter(w => w.path === personalFile);
    expect(personalWrites).toHaveLength(3);
    expect(personalWrites[0]!.data.equals(personalBefore)).toBe(false); // forward: repaired header
    expect(personalWrites[1]!.data.equals(personalBefore)).toBe(true); // rollback attempt
    expect(personalWrites[2]!.data.equals(personalBefore)).toBe(true); // retry attempt

    // the rolled-back-but-failed file KEEPS THE NEW id (it is NOT "untouched" —
    // its forward write had succeeded), the never-rewritten file keeps its bytes
    expect(readFileSync(personalFile).equals(personalBefore)).toBe(false);
    expect(readSessionHeader(personalFile)!.labels).toEqual([newId, `${newId}::重要`, 'bug']);
    expect(readFileSync(projectFile).equals(projectBefore)).toBe(true);

    // config NOT saved despite the rollback failure
    expect(readFileSync(configPath).equals(configBefore)).toBe(true);
    expect(loadLabelConfigReadOnly(root)!.labels.find(l => l.name === LEGACY_NAME)!.id).toBe('');
  });

  it('repairs a session whose header carries a UTF-8 BOM and keeps the BOM bytes in place', () => {
    const newId = seedLegacyWorkspace();
    const personalFile = join(root, PERSONAL_FILE);

    // A BOM-adding editor produces exactly this: UTF-8 BOM bytes before an
    // otherwise canonical header. Bare JSON.parse chokes on it; safeJsonParse
    // must let the repair through instead of skipping the session forever.
    const before = readFileSync(personalFile);
    writeFileSync(personalFile, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), before]));

    const result = repairLegacyLabelIds(root);
    expect(result.ok).toBe(true);
    expect(result.repaired).toBe(1);
    expect(result.sessionsUpdated).toBe(2); // the BOM file is repaired too, not skipped

    const after = readFileSync(personalFile);
    // BOM bytes survive verbatim at the file head (they sit before the "labels" needle)
    expect(after.subarray(0, 3).equals(Buffer.from([0xEF, 0xBB, 0xBF]))).toBe(true);

    const headerEnd = after.indexOf(0x0a);
    const header = JSON.parse(after.toString('utf8', 3, headerEnd)) as { labels: string[] };
    expect(header.labels).toEqual([newId, `${newId}::重要`, 'bug']);

    // everything after the header line is still byte-identical
    const beforeFirstNewline = before.indexOf(0x0a);
    expect(after.subarray(headerEnd + 1).equals(before.subarray(beforeFirstNewline + 1))).toBe(true);
  });
});
