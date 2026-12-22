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
import {
  parseWebsiteGrantScopeKey,
  scopeKeyOf,
  websiteGrantOriginPattern,
  websiteScopeKeyOf,
  type RememberedGrantScope,
  type WebsiteGrantCategory,
} from '../remembered-grants.ts';
import { ALWAYS_ASK_ITEMS, RECORDABLE_ITEMS } from '../../browser-authorization-model.ts';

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

    it('routes website grants to addWebsiteGrant (AUTHZ-GRANT-04: the generic path cannot bypass category validation)', () => {
      const store = createRememberedGrantsStore({ filePath });
      expect(() =>
        store.add(SCOPE, { kind: 'website', pattern: 'https://x.test', label: 'x' } as never),
      ).toThrow(/addWebsiteGrant/);
      expect(() =>
        store.remove(SCOPE, { kind: 'website', pattern: 'https://x.test' }),
      ).toThrow(/removeWebsiteGrant/);
      expect(store.listWebsiteGrants(SCOPE.productSpaceId)).toEqual([]);
    });

    it('routes localSite grants to the dedicated paths too (POO-473)', () => {
      const store = createRememberedGrantsStore({ filePath });
      expect(() =>
        store.add(SCOPE, { kind: 'localSite', pattern: 'http://127.0.0.1:8080', label: 'x' } as never),
      ).toThrow(/addLocalSiteGrant/);
      expect(() =>
        store.remove(SCOPE, { kind: 'localSite', pattern: 'http://127.0.0.1:8080' }),
      ).toThrow(/removeLocalSiteGrant/);
      expect(store.listWebsiteGrants(SCOPE.productSpaceId)).toEqual([]);
    });
  });

  // ------------------------------------------------------------
  // POO-473: the 本机预览页 long-lived level — 账号 + loopback origin, no
  // category dimension (covers every clean local action on the origin).
  // ------------------------------------------------------------
  describe('localSite grants (POO-473)', () => {
    const ACCOUNT = 'account-a';
    const LOOPBACK = 'http://127.0.0.1:8080';

    it('keeps the record across a fresh store instance and matches the exact origin (跨重启)', () => {
      const writer = createRememberedGrantsStore({ filePath });
      writer.addLocalSiteGrant(ACCOUNT, LOOPBACK);

      // "Restart": a brand-new instance over the same file.
      const reader = createRememberedGrantsStore({ filePath });
      expect(reader.hasLocalSiteGrant(ACCOUNT, LOOPBACK)).toBe(true);
      // A full page URL of the same loopback origin normalizes to the origin.
      expect(reader.hasLocalSiteGrant(ACCOUNT, LOOPBACK + '/preview')).toBe(true);
      // Another loopback origin (different port / host) still asks.
      expect(reader.hasLocalSiteGrant(ACCOUNT, 'http://127.0.0.1:5173')).toBe(false);
      expect(reader.hasLocalSiteGrant(ACCOUNT, 'http://localhost:8080')).toBe(false);
      // Another account never inherits the grant.
      expect(reader.hasLocalSiteGrant('account-b', LOOPBACK)).toBe(false);
    });

    it('rejects invalid writes and never stores a half grant (fail-safe direction: 问)', () => {
      const store = createRememberedGrantsStore({ filePath });
      expect(() => store.addLocalSiteGrant('', LOOPBACK)).toThrow(/account/);
      expect(() => store.addLocalSiteGrant(ACCOUNT, 'file:///etc/passwd')).toThrow(/http\(s\) origin/);
      expect(() => store.addLocalSiteGrant(ACCOUNT, 'not a url')).toThrow();
      expect(store.hasLocalSiteGrant(ACCOUNT, LOOPBACK)).toBe(false);
      expect(store.listWebsiteGrants(ACCOUNT)).toEqual([]);
    });

    it('lists localSite rows beside website rows (category-less) and revokes them', () => {
      const store = createRememberedGrantsStore({ filePath });
      store.addWebsiteGrant(ACCOUNT, 'https://app.example.test', 'script');
      store.addLocalSiteGrant(ACCOUNT, LOOPBACK);

      const records = store.listWebsiteGrants(ACCOUNT);
      expect(records).toHaveLength(2);
      // POO-474: each row names its tier explicitly (the settings page keys
      // the delete call and the 本机页面 badge off `kind`).
      expect(records[0]).toMatchObject({ kind: 'website', origin: 'https://app.example.test', category: 'script' });
      expect(records[1]).toMatchObject({ kind: 'localSite', origin: LOOPBACK });
      expect(records[1]?.category).toBeUndefined();

      // The dedicated revoke path removes exactly the localSite record.
      expect(store.removeLocalSiteGrant(ACCOUNT, LOOPBACK)).toEqual({ removed: true });
      expect(store.removeLocalSiteGrant(ACCOUNT, LOOPBACK)).toEqual({ removed: false });
      expect(store.hasLocalSiteGrant(ACCOUNT, LOOPBACK)).toBe(false);
      // The website record is untouched.
      expect(store.hasWebsiteGrant(ACCOUNT, 'https://app.example.test', 'script')).toBe(true);
    });

    it('drops hand-edited localSite entries that break the shape (unknown category / bad origin)', () => {
      const handEdited: unknown = {
        version: 1,
        scopes: {
          [websiteScopeKeyOf(ACCOUNT)]: {
            label: ACCOUNT,
            grants: [
              { kind: 'localSite', pattern: LOOPBACK, label: LOOPBACK, createdAt: 1000 },
              { kind: 'localSite', pattern: 'file:///etc', label: 'x', createdAt: 1001 },
              { kind: 'localSite', pattern: LOOPBACK, label: 'x', createdAt: 1002, category: 'script' },
            ],
          },
        },
      };
      writeFileSync(filePath, JSON.stringify(handEdited), { mode: 0o600 });
      const store = createRememberedGrantsStore({ filePath });
      // Only the well-shaped entry survives validation.
      expect(store.hasLocalSiteGrant(ACCOUNT, LOOPBACK)).toBe(true);
      expect(store.listWebsiteGrants(ACCOUNT)).toHaveLength(1);
    });
  });

  // ------------------------------------------------------------
  // POO-472: the 「网站」 category — 账号 + 网站 origin + 动作类别 (spec §4).
  // ------------------------------------------------------------
  describe('website grants (POO-472)', () => {
    const ACCOUNT = 'account-a';
    const ORIGIN = 'https://app.example.test';

    it('keeps the record across a fresh store instance (forever: 跨重启免问, AUTHZ-GRANT-01)', () => {
      const writer = createRememberedGrantsStore({ filePath });
      writer.addWebsiteGrant(ACCOUNT, ORIGIN, 'script');

      // "Restart": a brand-new instance over the same file.
      const reader = createRememberedGrantsStore({ filePath });
      expect(reader.hasWebsiteGrant(ACCOUNT, ORIGIN, 'script')).toBe(true);
      // A full page URL of the same site normalizes to the same origin.
      expect(reader.hasWebsiteGrant(ACCOUNT, ORIGIN + '/inbox', 'script')).toBe(true);
      // Other categories of the same site still ask.
      expect(reader.hasWebsiteGrant(ACCOUNT, ORIGIN, 'outbound')).toBe(false);
      expect(reader.hasWebsiteGrant(ACCOUNT, ORIGIN, 'upload')).toBe(false);

      const records = reader.listWebsiteGrants(ACCOUNT);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ kind: 'website', origin: ORIGIN, category: 'script', label: ORIGIN });
      expect(typeof records[0]?.createdAt).toBe('number');
    });

    it('coexists with the old scopes in one version-1 file and old records keep working (AUTHZ-GRANT-03)', () => {
      // An OLD install's file: project/workspace scopes only.
      const oldFile: unknown = {
        version: 1,
        scopes: {
          [scopeKeyOf(SCOPE)]: {
            label: '项目一',
            grants: [{ kind: 'app_folder', pattern: '/Users/a/Library/Mail', label: '邮件', createdAt: 1000 }],
          },
        },
      };
      writeFileSync(filePath, JSON.stringify(oldFile), { mode: 0o600 });

      const store = createRememberedGrantsStore({ filePath });
      // Old records keep working...
      expect(store.hasLocation(SCOPE, '/Users/a/Library/Mail/Inbox')).toBe(true);
      // ...and a new website record can be written beside them.
      store.addWebsiteGrant(ACCOUNT, ORIGIN, 'outbound');

      const raw = JSON.parse(readFileSync(filePath, 'utf8')) as { version: number; scopes: Record<string, unknown> };
      expect(raw.version).toBe(1);
      expect(raw.scopes[scopeKeyOf(SCOPE)]).toBeDefined();
      expect(parseWebsiteGrantScopeKey(Object.keys(raw.scopes).find((key) => key !== scopeKeyOf(SCOPE))!)).toBe(ACCOUNT);
      const fresh = createRememberedGrantsStore({ filePath });
      expect(fresh.hasLocation(SCOPE, '/Users/a/Library/Mail')).toBe(true);
      expect(fresh.hasWebsiteGrant(ACCOUNT, ORIGIN, 'outbound')).toBe(true);
      // The project/workspace listing stays untouched by website scopes.
      expect(store.list().map((group) => group.scopeKind)).toEqual(['project']);
    });

    it('drops malformed website entries on read but keeps valid ones', () => {
      const file: unknown = {
        version: 1,
        scopes: {
          [websiteScopeKeyOf(ACCOUNT)]: {
            label: ACCOUNT,
            grants: [
              { kind: 'website', pattern: ORIGIN, label: ORIGIN, createdAt: 1, category: 'script' },
              { kind: 'website', pattern: ORIGIN, label: ORIGIN, createdAt: 1, category: 'funds' }, // always-ask item
              { kind: 'website', pattern: 'ftp://x.test', label: 'x', createdAt: 1, category: 'script' }, // not http(s)
              { kind: 'website', pattern: 'not a url', label: 'x', createdAt: 1, category: 'upload' },
              { kind: 'website', pattern: ORIGIN, label: ORIGIN, createdAt: 1 }, // no category
              { kind: 'file', pattern: '/ok.txt', label: 'ok', createdAt: 1, category: 'script' }, // category on a non-website kind
            ],
          },
        },
      };
      writeFileSync(filePath, JSON.stringify(file), { mode: 0o600 });

      const store = createRememberedGrantsStore({ filePath });
      expect(store.hasWebsiteGrant(ACCOUNT, ORIGIN, 'script')).toBe(true);
      expect(store.listWebsiteGrants(ACCOUNT)).toHaveLength(1);
      expect(store.hasFile(SCOPE, '/ok.txt')).toBe(false);
    });

    it('rejects an illegal category or origin BEFORE writing (AUTHZ-GRANT-04: 拒收且不提示已记住)', () => {
      const store = createRememberedGrantsStore({ filePath });
      store.addWebsiteGrant(ACCOUNT, ORIGIN, 'script');
      const before = readFileSync(filePath, 'utf8');

      // Every always-ask black-list item is unrememberable.
      for (const item of ALWAYS_ASK_ITEMS) {
        expect(() => store.addWebsiteGrant(ACCOUNT, ORIGIN, item as WebsiteGrantCategory)).toThrow(/category/);
      }
      // Only the model's recordable categories are accepted.
      for (const category of RECORDABLE_ITEMS) {
        expect(store.hasWebsiteGrant(ACCOUNT, ORIGIN, category)).toBe(category === 'script');
      }
      expect(() => store.addWebsiteGrant(ACCOUNT, ORIGIN, 'not-a-category' as WebsiteGrantCategory)).toThrow(/category/);
      // Origins must be http(s).
      for (const bad of ['', 'not a url', 'ftp://x.test', 'file:///etc/passwd', 'chrome://settings']) {
        expect(() => store.addWebsiteGrant(ACCOUNT, bad, 'script')).toThrow(/origin/);
      }
      expect(() => store.addWebsiteGrant('', ORIGIN, 'script')).toThrow(/account/);

      // The rejections must not have written anything.
      expect(readFileSync(filePath, 'utf8')).toBe(before);
      expect(store.listWebsiteGrants(ACCOUNT)).toHaveLength(1);
    });

    it('isolates grants per account (AUTHZ-GRANT-05: 换账号不继承)', () => {
      const store = createRememberedGrantsStore({ filePath });
      store.addWebsiteGrant('account-a', ORIGIN, 'outbound');

      expect(store.hasWebsiteGrant('account-b', ORIGIN, 'outbound')).toBe(false);
      expect(store.listWebsiteGrants('account-b')).toEqual([]);
      // Same account, different site: not covered.
      expect(store.hasWebsiteGrant('account-a', 'https://other.example.test', 'outbound')).toBe(false);
      expect(store.listWebsiteGrants('account-a')).toHaveLength(1);
    });

    it('upserts on (account, origin, category): re-granting only refreshes createdAt', () => {
      let clock = 1_000;
      const store = createRememberedGrantsStore({ filePath, now: () => clock });
      store.addWebsiteGrant(ACCOUNT, ORIGIN, 'upload');

      clock = 5_000;
      store.addWebsiteGrant(ACCOUNT, ORIGIN, 'upload');
      // A different category of the same origin is a separate record.
      store.addWebsiteGrant(ACCOUNT, ORIGIN, 'outbound');

      const records = store.listWebsiteGrants(ACCOUNT);
      expect(records).toHaveLength(2);
      expect(records.find((record) => record.category === 'upload')?.createdAt).toBe(5_000);
    });

    it('revokes a grant and then asks again (AUTHZ-GRANT-06 有人在场部分)', () => {
      const store = createRememberedGrantsStore({ filePath });
      store.addWebsiteGrant(ACCOUNT, ORIGIN, 'script');

      expect(store.removeWebsiteGrant(ACCOUNT, ORIGIN, 'script')).toEqual({ removed: true });
      expect(store.hasWebsiteGrant(ACCOUNT, ORIGIN, 'script')).toBe(false);
      // Removing an absent grant is a no-op, and other accounts/categories survive.
      expect(store.removeWebsiteGrant(ACCOUNT, ORIGIN, 'script')).toEqual({ removed: false });
      store.addWebsiteGrant(ACCOUNT, ORIGIN, 'outbound');
      store.removeWebsiteGrant('account-b', ORIGIN, 'outbound');
      expect(store.hasWebsiteGrant(ACCOUNT, ORIGIN, 'outbound')).toBe(true);
      expect(store.listWebsiteGrants(ACCOUNT)).toHaveLength(1);
    });

    it('ignores malformed queries instead of answering them', () => {
      const store = createRememberedGrantsStore({ filePath });
      store.addWebsiteGrant(ACCOUNT, ORIGIN, 'script');
      expect(store.hasWebsiteGrant(ACCOUNT, 'not a url', 'script')).toBe(false);
      expect(store.hasWebsiteGrant(ACCOUNT, 'ftp://x.test', 'script')).toBe(false);
      expect(store.hasWebsiteGrant(ACCOUNT, ORIGIN, 'funds' as WebsiteGrantCategory)).toBe(false);
      expect(store.removeWebsiteGrant(ACCOUNT, 'not a url', 'script')).toEqual({ removed: false });
    });

    it('derives the origin pattern the same way on write and query', () => {
      expect(websiteGrantOriginPattern('https://app.example.test')).toBe('https://app.example.test');
      expect(websiteGrantOriginPattern('https://app.example.test/page?x=1')).toBe('https://app.example.test');
      expect(websiteGrantOriginPattern('HTTP://APP.EXAMPLE.TEST')).toBe('http://app.example.test');
      expect(websiteGrantOriginPattern('https://app.example.test:8443')).toBe('https://app.example.test:8443');
      expect(websiteGrantOriginPattern('ftp://app.example.test')).toBeNull();
      expect(websiteGrantOriginPattern('garbage')).toBeNull();
    });
  });
});
