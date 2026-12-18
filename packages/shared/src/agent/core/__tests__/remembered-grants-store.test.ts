/**
 * POO-425 (U1): persistent remembered-grants store — file persistence across
 * instances, corrupt-file tolerance, entry validation, upsert semantics and
 * cross-instance (sequential) write safety. Every test injects its own temp
 * file path; the real CONFIG_DIR is never touched.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createRememberedGrantsStore, type RememberedGrantsStore } from '../remembered-grants-store.ts';
import { scopeKeyOf, type RememberedGrantScope } from '../remembered-grants.ts';

const SCOPE: RememberedGrantScope = {
  kind: 'project',
  productSpaceId: 'sp-1',
  projectId: 'proj-1',
  label: '项目一',
};
const OTHER_SCOPE: RememberedGrantScope = {
  kind: 'workspace',
  workspaceId: 'ws-9',
  label: '工作区九',
};

let dir: string;
let filePath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'remembered-grants-'));
  filePath = join(dir, 'remembered-grants.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('remembered grants store', () => {
  it('writes grants another instance can read', () => {
    const writer = createRememberedGrantsStore({ filePath });
    writer.add(SCOPE, { kind: 'app_folder', pattern: '/Users/a/Library/Containers/com.tencent.xinWeChat', label: '微信' });
    writer.add(SCOPE, { kind: 'command_prefix', pattern: 'git status', label: 'git status' });

    const reader = createRememberedGrantsStore({ filePath });
    expect(reader.hasLocation(SCOPE, '/Users/a/Library/Containers/com.tencent.xinWeChat/Data/x')).toBe(true);
    expect(reader.hasCommand(SCOPE, 'git status')).toBe(true);
    expect(reader.hasCommand(SCOPE, 'git commit')).toBe(false);
    expect(reader.hasCommand(OTHER_SCOPE, 'git status')).toBe(false);

    const groups = reader.list();
    expect(groups).toHaveLength(1);
    const group = groups[0];
    expect(group?.scopeKey).toBe(scopeKeyOf(SCOPE));
    expect(group?.scopeKind).toBe('project');
    expect(group?.label).toBe('项目一');
    expect(group?.grants).toHaveLength(2);
    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath, 'utf8').includes('"version": 1')).toBe(true);
  });

  it('treats a corrupt file as an empty set and never writes it back from reads', () => {
    const garbage = 'THIS IS NOT JSON {{{';
    writeFileSync(filePath, garbage, { mode: 0o600 });

    const store = createRememberedGrantsStore({ filePath });
    expect(store.hasLocation(SCOPE, '/Users/a/Library/Containers/com.tencent.xinWeChat')).toBe(false);
    expect(store.hasFile(SCOPE, '/Users/a/x.txt')).toBe(false);
    expect(store.hasCommand(SCOPE, 'git status')).toBe(false);
    expect(store.hasTool(SCOPE, 'mcp__srv__tool')).toBe(false);
    expect(store.list()).toEqual([]);
    // Read path must not repair or replace the file.
    expect(readFileSync(filePath, 'utf8')).toBe(garbage);
  });

  it('drops entries that fail field-by-field validation but keeps good ones', () => {
    const file: unknown = {
      version: 1,
      scopes: {
        [scopeKeyOf(SCOPE)]: {
          label: '项目一',
          grants: [
            { kind: 'app_folder', pattern: '/Users/a/Library/Containers/com.apple.mail', label: '邮件', createdAt: 1000 },
            { kind: 'not-a-kind', pattern: '/x', label: 'x', createdAt: 1 },
            { kind: 'file', pattern: '', label: 'empty pattern', createdAt: 1 },
            { kind: 'file', pattern: `/${'a'.repeat(4097)}`, label: 'too long', createdAt: 1 },
            { kind: 'file', pattern: '/ok.txt', label: 'bad createdAt', createdAt: 'not-a-number' },
            { kind: 'file', pattern: '/ok2.txt', label: 'bad match', createdAt: 1, match: 'sometimes' },
            { kind: 'command_prefix', pattern: 'git status', label: 'ok prefix', createdAt: 2000 },
          ],
        },
      },
    };
    writeFileSync(filePath, JSON.stringify(file), { mode: 0o600 });

    const store = createRememberedGrantsStore({ filePath });
    expect(store.hasLocation(SCOPE, '/Users/a/Library/Containers/com.apple.mail')).toBe(true);
    expect(store.hasCommand(SCOPE, 'git status')).toBe(true);
    expect(store.hasFile(SCOPE, '/ok.txt')).toBe(false);
    expect(store.hasFile(SCOPE, '/ok2.txt')).toBe(false);
    expect(store.list()[0]?.grants).toHaveLength(2);
  });

  it('renames an unparseable original aside before writing the new file', () => {
    writeFileSync(filePath, '{{{ not json', { mode: 0o600 });

    const store = createRememberedGrantsStore({ filePath });
    store.add(SCOPE, { kind: 'file', pattern: '/Users/a/report.docx', label: 'report.docx' });

    const backups = readdirSync(dir).filter((name) => /^remembered-grants\.corrupt-.*\.json$/.test(name));
    expect(backups).toHaveLength(1);
    const backupName = backups[0] ?? '';
    expect(readFileSync(join(dir, backupName), 'utf8')).toBe('{{{ not json');
    // The live file is now valid and carries the new grant.
    const fresh = createRememberedGrantsStore({ filePath });
    expect(fresh.hasFile(SCOPE, '/Users/a/report.docx')).toBe(true);
  });

  it('removes grants and reports removed:false for missing entries', () => {
    const store = createRememberedGrantsStore({ filePath });
    const added = store.add(SCOPE, { kind: 'mcp_tool', pattern: 'mcp__srv__write', label: '写工具' });
    expect(added.kind).toBe('mcp_tool');

    expect(store.remove(SCOPE, { kind: 'mcp_tool', pattern: 'mcp__srv__write' })).toEqual({ removed: true });
    expect(store.hasTool(SCOPE, 'mcp__srv__write')).toBe(false);
    expect(store.remove(SCOPE, { kind: 'mcp_tool', pattern: 'mcp__srv__write' })).toEqual({ removed: false });
    expect(store.remove(SCOPE, { kind: 'app_folder', pattern: '/nowhere' })).toEqual({ removed: false });
    // Removing the last grant drops the empty scope group.
    expect(store.list()).toEqual([]);
  });

  it('sequential adds from two store instances do not lose data', () => {
    const storeA = createRememberedGrantsStore({ filePath });
    const storeB = createRememberedGrantsStore({ filePath });
    storeA.add(SCOPE, { kind: 'app_folder', pattern: '/Users/a/Library/Mail', label: '邮件' });
    storeB.add(SCOPE, { kind: 'file', pattern: '/Users/a/笔记.md', label: '笔记.md' });
    storeB.add(OTHER_SCOPE, { kind: 'command_prefix', pattern: 'kubectl get', label: 'kubectl get' });

    // A fresh third instance sees everything written by both.
    const reader = createRememberedGrantsStore({ filePath });
    expect(reader.hasLocation(SCOPE, '/Users/a/Library/Mail')).toBe(true);
    expect(reader.hasFile(SCOPE, '/Users/a/笔记.md')).toBe(true);
    expect(reader.hasCommand(OTHER_SCOPE, 'kubectl get pods')).toBe(true);
    expect(reader.list()).toHaveLength(2);
    expect(reader.list().flatMap((group) => group.grants)).toHaveLength(3);
  });

  it('upserts on (kind, pattern) and only refreshes createdAt', () => {
    let clock = 1_000;
    const store = createRememberedGrantsStore({ filePath, now: () => clock });
    store.add(SCOPE, { kind: 'app_folder', pattern: '/Users/a/Library/Mail', label: '邮件' });

    clock = 5_000;
    store.add(SCOPE, { kind: 'app_folder', pattern: '/Users/a/Library/Mail', label: '邮件（改名）' });

    const groups = store.list();
    expect(groups[0]?.grants).toHaveLength(1);
    expect(groups[0]?.grants[0]?.createdAt).toBe(5_000);
    expect(groups[0]?.grants[0]?.label).toBe('邮件');
  });

  it('distinguishes exact command grants from prefix classes', () => {
    const store = createRememberedGrantsStore({ filePath });
    store.add(SCOPE, { kind: 'command_prefix', pattern: 'rm -rf ./build && echo done', label: 'rm -rf ./build && echo done', match: 'exact' });
    // The identical multi-segment command matches; no prefix class does.
    expect(store.hasCommand(SCOPE, 'rm -rf ./build && echo done')).toBe(true);
    expect(store.hasCommand(SCOPE, "rm -rf ./build && echo 'done'")).toBe(false);
    expect(store.hasCommand(SCOPE, 'rm')).toBe(false);
  });

  it('stores the file with owner-only permissions', () => {
    const store = createRememberedGrantsStore({ filePath });
    store.add(SCOPE, { kind: 'file', pattern: '/Users/a/x.txt', label: 'x.txt' });
    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
    }
  });

  // POO-425 review L5: `add` rejects entries the reader would drop.
  describe('add input validation (L5)', () => {
    it('rejects an unknown kind', () => {
      const store = createRememberedGrantsStore({ filePath });
      expect(() =>
        store.add(SCOPE, { kind: 'not-a-kind' as never, pattern: '/x', label: 'x' })
      ).toThrow(/kind/);
    });

    it('rejects an empty pattern', () => {
      const store = createRememberedGrantsStore({ filePath });
      expect(() => store.add(SCOPE, { kind: 'file', pattern: '', label: 'x' })).toThrow(/pattern/);
    });

    it('rejects a pattern longer than 4096 characters', () => {
      const store = createRememberedGrantsStore({ filePath });
      expect(() =>
        store.add(SCOPE, { kind: 'command_prefix', pattern: `/${'a'.repeat(4097)}`, label: 'x' })
      ).toThrow(/pattern/);
      // 4096 exactly is fine.
      expect(() =>
        store.add(SCOPE, { kind: 'command_prefix', pattern: `/${'a'.repeat(4095)}`, label: 'x' })
      ).not.toThrow();
    });

    it('rejects a non-string label', () => {
      const store = createRememberedGrantsStore({ filePath });
      expect(() =>
        store.add(SCOPE, { kind: 'file', pattern: '/x', label: 123 as unknown as string })
      ).toThrow(/label/);
    });

    it('rejects an unknown match value', () => {
      const store = createRememberedGrantsStore({ filePath });
      expect(() =>
        store.add(SCOPE, { kind: 'file', pattern: '/x', label: 'x', match: 'sometimes' as never })
      ).toThrow(/match/);
    });

    it('accepts every legal combination and never writes the rejected ones', () => {
      const store = createRememberedGrantsStore({ filePath });
      store.add(SCOPE, { kind: 'file', pattern: '/ok.txt', label: 'ok' });
      expect(store.hasFile(SCOPE, '/ok.txt')).toBe(true);
      expect(() => store.add(SCOPE, { kind: 'file', pattern: '', label: 'bad' })).toThrow();
      expect(store.hasFile(SCOPE, '/ok.txt')).toBe(true);
      expect(store.list()[0]?.grants).toHaveLength(1);
    });
  });
});
