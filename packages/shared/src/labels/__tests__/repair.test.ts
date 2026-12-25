import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { repairLegacyLabelIds } from '../repair.ts';
import { loadLabelConfig, saveLabelConfig, isValidLabelIdFormat } from '../storage.ts';
import { flattenLabels } from '../tree.ts';
import { createSession, listSessions } from '../../sessions/storage.ts';
import { readSessionHeader } from '../../sessions/jsonl.ts';
import { deriveLabelIdBase } from '../id.ts';
import type { LabelConfig } from '../types.ts';

/**
 * POO-510: repair of pre-POO-510 EMPTY label ids. The legacy slug rule gave
 * non-English names id '' (and '-2' for the second one); this pins the
 * rename-first-node, sessions-before-config, idempotent behavior.
 */

let workspaceRoot: string;

beforeEach(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'labels-repair-test-'));
});

afterEach(() => {
  rmSync(workspaceRoot, { recursive: true, force: true });
});

function seedConfig(labels: LabelConfig[]): void {
  saveLabelConfig(workspaceRoot, { version: 1, labels });
}

describe('repairLegacyLabelIds (POO-510)', () => {
  it('renames the empty-id node and rewrites session entries (bare + ::value preserved)', async () => {
    seedConfig([
      { id: 'bug', name: 'Bug' },
      { id: '', name: '已完成' },
    ]);
    await createSession(workspaceRoot, { name: 's1', labels: ['', '::重要', 'bug'] });

    const result = await repairLegacyLabelIds(workspaceRoot);
    expect(result).toEqual({ repaired: 1, sessionsUpdated: 1 });

    const expectedId = deriveLabelIdBase('已完成');
    const flat = flattenLabels(loadLabelConfig(workspaceRoot).labels);
    const renamed = flat.find(l => l.name === '已完成');
    expect(renamed!.id).toBe(expectedId);
    expect(isValidLabelIdFormat(expectedId)).toBe(true);

    const session = listSessions(workspaceRoot)[0]!;
    expect(session.labels).toEqual([expectedId, `${expectedId}::重要`, 'bug']);

    // The full session record on disk carries the new entries too.
    const header = readSessionHeader(join(workspaceRoot, 'sessions', session.id, 'session.jsonl'));
    expect(header!.labels).toEqual([expectedId, `${expectedId}::重要`, 'bug']);
  });

  it('is idempotent — the second run repairs nothing and rewrites nothing', async () => {
    seedConfig([{ id: '', name: '待跟进' }]);
    await createSession(workspaceRoot, { name: 's1', labels: ['', '::3'] });

    const first = await repairLegacyLabelIds(workspaceRoot);
    expect(first).toEqual({ repaired: 1, sessionsUpdated: 1 });
    const configAfterFirst = readFileSync(join(workspaceRoot, 'labels/config.json'), 'utf-8');
    const headerAfterFirst = readSessionHeader(
      join(workspaceRoot, 'sessions', listSessions(workspaceRoot)[0]!.id, 'session.jsonl'),
    );

    const second = await repairLegacyLabelIds(workspaceRoot);
    expect(second).toEqual({ repaired: 0, sessionsUpdated: 0 });
    expect(readFileSync(join(workspaceRoot, 'labels/config.json'), 'utf-8')).toBe(configAfterFirst);
    expect(readSessionHeader(join(workspaceRoot, 'sessions', listSessions(workspaceRoot)[0]!.id, 'session.jsonl')))
      .toEqual(headerAfterFirst);
  });

  it('no empty id → true no-op: config.json is not rewritten', async () => {
    seedConfig([{ id: 'bug', name: 'Bug' }]);
    await createSession(workspaceRoot, { name: 's1', labels: ['bug'] });
    const configPath = join(workspaceRoot, 'labels/config.json');
    const before = { content: readFileSync(configPath, 'utf-8'), mtimeMs: statSync(configPath).mtimeMs };

    const result = await repairLegacyLabelIds(workspaceRoot);
    expect(result).toEqual({ repaired: 0, sessionsUpdated: 0 });

    expect(readFileSync(configPath, 'utf-8')).toBe(before.content);
    expect(statSync(configPath).mtimeMs).toBe(before.mtimeMs);
  });

  it('two empty-id nodes: only the FIRST in tree order is repaired', async () => {
    seedConfig([
      { id: '', name: '已完成' },
      { id: 'parent', name: 'Parent', children: [{ id: '', name: '待跟进' }] },
    ]);

    const result = await repairLegacyLabelIds(workspaceRoot);
    expect(result).toEqual({ repaired: 1, sessionsUpdated: 0 });

    const flat = flattenLabels(loadLabelConfig(workspaceRoot).labels);
    // Root layer comes first in the depth-first walk, so the root node wins.
    expect(flat.find(l => l.name === '已完成')!.id).toBe(deriveLabelIdBase('已完成'));
    expect(flat.find(l => l.name === '待跟进')!.id).toBe('');
  });

  it('empty-id node with NO referencing sessions: config renamed, sessions untouched', async () => {
    seedConfig([{ id: '', name: '已完成' }]);
    await createSession(workspaceRoot, { name: 'bystander', labels: ['bug'] });
    // Give the bystander an unrelated entry; its record must not be rewritten.
    const session = listSessions(workspaceRoot)[0]!;
    const sessionPath = join(workspaceRoot, 'sessions', session.id, 'session.jsonl');
    const before = { content: readFileSync(sessionPath, 'utf-8'), mtimeMs: statSync(sessionPath).mtimeMs };

    const result = await repairLegacyLabelIds(workspaceRoot);
    expect(result).toEqual({ repaired: 1, sessionsUpdated: 0 });
    expect(readFileSync(sessionPath, 'utf-8')).toBe(before.content);
    expect(statSync(sessionPath).mtimeMs).toBe(before.mtimeMs);
  });

  it('no sessions directory at all: still repairs the config', async () => {
    seedConfig([{ id: '', name: '已完成' }]);
    expect(existsSync(join(workspaceRoot, 'sessions'))).toBe(false);

    const result = await repairLegacyLabelIds(workspaceRoot);
    expect(result).toEqual({ repaired: 1, sessionsUpdated: 0 });
    expect(flattenLabels(loadLabelConfig(workspaceRoot).labels)[0]!.id).toBe(deriveLabelIdBase('已完成'));
  });

  it('session write failure → config.json untouched and repair REJECTS (sessions-before-config order)', async () => {
    seedConfig([{ id: 'bug', name: 'Bug' }, { id: '', name: '已完成' }]);
    const created = await createSession(workspaceRoot, { name: 's1', labels: ['', 'bug'] });

    // Sabotage the session WRITE for real: the persistence queue writes a
    // temp file inside the session dir and renames it over session.jsonl —
    // a read-only session dir makes that fail with EACCES, and flush()
    // rethrows the persisted error, so updateSessionMetadata rejects.
    const sessionDir = join(workspaceRoot, 'sessions', created.id);
    chmodSync(sessionDir, 0o500);
    try {
      const configPath = join(workspaceRoot, 'labels/config.json');
      const before = { content: readFileSync(configPath, 'utf-8'), mtimeMs: statSync(configPath).mtimeMs };

      // The repair must refuse, not half-apply: the rename must never reach
      // the config when a session step fails — the next boot recomputes the
      // SAME new id (deterministic algorithm + unchanged config) and redoes it.
      await expect(repairLegacyLabelIds(workspaceRoot)).rejects.toThrow();

      const config = loadLabelConfig(workspaceRoot);
      expect(config.labels.find(l => l.name === '已完成')!.id).toBe('');
      expect(readFileSync(configPath, 'utf-8')).toBe(before.content);
      expect(statSync(configPath).mtimeMs).toBe(before.mtimeMs);
    } finally {
      chmodSync(sessionDir, 0o700); // let afterEach's rmSync work
    }
  });
});
