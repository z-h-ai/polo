/**
 * POO-425 (U1): persistent project-level remembered grants storage.
 *
 * File: `{CONFIG_DIR}/remembered-grants.json`, shape
 * `{ version: 1, scopes: { [scopeKey]: { label, grants: RememberedGrant[] } } }`.
 * 「始终允许」 lives here per project/workspace (spec rule 05); it stays on
 * the machine and never travels with project files or shares.
 *
 * Durability rules (plan design point b):
 * - every write runs under `withCrossProcessFileLockSync` on
 *   `.remembered-grants.transaction.lock` as read → validate → modify →
 *   `atomicWriteFileSync(…, 0o600)`;
 * - any read failure (missing / non-JSON / wrong shape) is an EMPTY set — the
 *   failure direction is 「ask again」, never 「allow silently」 — and the read
 *   path never writes the file back;
 * - grant entries are validated field by field, bad entries are dropped;
 * - when a write finds the original file unparseable, it is first renamed to
 *   `remembered-grants.corrupt-<ISO time>.json` before the new file is written;
 * - reads are cached by `(mtimeMs, size)` with at most one `stat` per call.
 *
 * Same `(scopeKey, kind, pattern)` is an upsert: re-granting only refreshes
 * `createdAt`. Unattended sessions must never consult this store (spec rule 06
 * — enforced by the callers, not here).
 *
 * POO-472 (spec §4 记住的授权): the same file gains the 「网站」 category —
 * one record = 账号 + 网站 origin + 动作类别 (`outbound`/`script`/`upload`,
 * the 判定模型's RECORDABLE_ITEMS). Website records live in dedicated
 * `remembered-grant-website-scope` scope tuples (one per account) so old v1
 * files keep parsing and the project/workspace `list()` consumers never see
 * them; see `hasWebsiteGrant` / `addWebsiteGrant` / `removeWebsiteGrant` /
 * `listWebsiteGrants`. The always-ask first six black-list items can never be
 * remembered — the category validation rejects them at the write path.
 */

import { readFileSync, renameSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { CONFIG_DIR } from '../../config/paths.ts';
import { atomicWriteFileSync, withCrossProcessFileLockSync } from '../../utils/files.ts';
import {
  asWebsiteGrantCategory,
  parseRememberedGrantScopeKey,
  REMEMBERED_GRANT_KINDS,
  REMEMBERED_GRANT_SCOPE_KEY_VERSION,
  commandGrantKey,
  scopeKeyOf,
  websiteGrantOriginPattern,
  websiteScopeKeyOf,
  type RememberedGrant,
  type RememberedGrantGroup,
  type RememberedGrantKind,
  type RememberedGrantScope,
  type WebsiteGrantCategory,
} from './remembered-grants.ts';

// ============================================================
// FILE SHAPE + VALIDATION
// ============================================================

const FILE_VERSION = REMEMBERED_GRANT_SCOPE_KEY_VERSION;

/**
 * POO-425 review r2 低-5: exported so the CARD can withhold the project
 * level for a key this store would silently refuse — a click must never
 * degrade to the session level without feedback.
 */
export const PATTERN_MAX_LENGTH = 4096;

interface ScopeFileEntry {
  label: string;
  grants: RememberedGrant[];
}

interface RememberedGrantsFile {
  version: 1;
  scopes: Record<string, ScopeFileEntry>;
}

/** Field-by-field entry validation (plan design point b). */
function isValidRememberedGrant(value: unknown): value is RememberedGrant {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (!(REMEMBERED_GRANT_KINDS as readonly unknown[]).includes(candidate.kind)) return false;
  if (typeof candidate.pattern !== 'string' || candidate.pattern === '' || candidate.pattern.length > PATTERN_MAX_LENGTH) return false;
  if (typeof candidate.label !== 'string') return false;
  if (typeof candidate.createdAt !== 'number' || !Number.isFinite(candidate.createdAt)) return false;
  if (candidate.match !== undefined && candidate.match !== 'prefix' && candidate.match !== 'exact') return false;
  // POO-472: a `website` entry additionally carries a legal action category
  // and its pattern must BE an http(s) origin — a hand-edited or truncated
  // file drops such entries instead of silently honoring them.
  // POO-473: a `localSite` entry is origin-shaped the same way (the loopback
  // preview page's origin) but carries NO category — it covers every clean
  // local-page action on that origin.
  if (candidate.kind === 'website') {
    if (asWebsiteGrantCategory(candidate.category) === null) return false;
    if (websiteGrantOriginPattern(candidate.pattern) === null) return false;
  } else if (candidate.kind === 'localSite') {
    if (candidate.category !== undefined) return false;
    if (websiteGrantOriginPattern(candidate.pattern) === null) return false;
  } else if (candidate.category !== undefined) {
    return false;
  }
  return true;
}

/**
 * Parse the file text into scope entries. Returns `null` when the FILE itself
 * is unusable (non-JSON / wrong top-level shape); a usable file with bad
 * entries returns the entries that survived validation.
 */
function parseRememberedGrantsFile(text: string): Map<string, ScopeFileEntry> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const file = parsed as Partial<RememberedGrantsFile>;
  if (file.version !== FILE_VERSION) return null;
  if (typeof file.scopes !== 'object' || file.scopes === null || Array.isArray(file.scopes)) return null;
  const scopes = new Map<string, ScopeFileEntry>();
  for (const [scopeKey, rawEntry] of Object.entries(file.scopes)) {
    if (typeof rawEntry !== 'object' || rawEntry === null) continue;
    const entry = rawEntry as Partial<ScopeFileEntry>;
    if (typeof entry.label !== 'string' || !Array.isArray(entry.grants)) continue;
    const grants: RememberedGrant[] = [];
    for (const rawGrant of entry.grants) {
      if (isValidRememberedGrant(rawGrant)) grants.push(rawGrant);
    }
    scopes.set(scopeKey, { label: entry.label, grants });
  }
  return scopes;
}

interface FreshRead {
  /** File exists on disk. */
  exists: boolean;
  /** Existing file parsed into a usable shape. */
  ok: boolean;
  scopes: Map<string, ScopeFileEntry>;
}

function readFresh(filePath: string): FreshRead {
  let text: string;
  try {
    text = readTextSync(filePath);
  } catch {
    return { exists: false, ok: false, scopes: new Map() };
  }
  const scopes = parseRememberedGrantsFile(text);
  if (scopes === null) return { exists: true, ok: false, scopes: new Map() };
  return { exists: true, ok: true, scopes };
}

function readTextSync(filePath: string): string {
  return readFileSync(filePath, 'utf8');
}

function serializeScopes(scopes: Map<string, ScopeFileEntry>): string {
  const file: RememberedGrantsFile = { version: FILE_VERSION, scopes: {} };
  for (const [scopeKey, entry] of scopes) {
    file.scopes[scopeKey] = { label: entry.label, grants: entry.grants };
  }
  return JSON.stringify(file, null, 2);
}

// ============================================================
// PATH COMPARISON HELPERS
// ============================================================

// Same convention as local-access-scope.ts: darwin and win32 compare paths
// case-insensitively; linux compares exactly.
const GRANT_PATHS_CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';

function normalizeGrantPath(p: string): string {
  let out = p.replace(/\\/g, '/');
  out = out.replace(/\/+$/, '');
  if (out === '') out = '/';
  return GRANT_PATHS_CASE_INSENSITIVE ? out.toLowerCase() : out;
}

function isSameOrUnder(target: string, root: string): boolean {
  return target === root || target.startsWith(root + '/');
}

// ============================================================
// STORE
// ============================================================

export interface RememberedGrantInput {
  kind: RememberedGrantKind;
  pattern: string;
  label: string;
  match?: 'prefix' | 'exact';
}

/**
 * POO-425 review L5: validate a grant BEFORE the write transaction. An
 * entry that the reader would silently DROP (unknown kind, empty/oversized
 * pattern, non-string label, unknown `match`) must never reach the file —
 * the caller would show 「已记住」 while the grant never takes effect.
 * Throws with the store's plain-Error style so the caller can fall back.
 */
function assertValidGrantInput(grant: RememberedGrantInput): void {
  if (!(REMEMBERED_GRANT_KINDS as readonly string[]).includes(grant.kind)) {
    throw new Error(`Invalid remembered grant kind: ${String(grant.kind)}`);
  }
  // POO-472: the generic add() cannot carry a website record's action
  // category — a `website` entry written through this path would bypass the
  // AUTHZ-GRANT-04 validation. The dedicated addWebsiteGrant() is the only
  // write path.
  if (grant.kind === 'website') {
    throw new Error('Website grants must be written through addWebsiteGrant');
  }
  // POO-473: same isolation for `localSite` — the dedicated addLocalSiteGrant()
  // validates the origin before the write.
  if (grant.kind === 'localSite') {
    throw new Error('Local-site grants must be written through addLocalSiteGrant');
  }
  if (typeof grant.pattern !== 'string' || grant.pattern === '' || grant.pattern.length > PATTERN_MAX_LENGTH) {
    throw new Error(`Invalid remembered grant pattern: empty or longer than ${PATTERN_MAX_LENGTH} characters`);
  }
  if (typeof grant.label !== 'string') {
    throw new Error(`Invalid remembered grant label: expected a string, got ${typeof grant.label}`);
  }
  if (grant.match !== undefined && grant.match !== 'prefix' && grant.match !== 'exact') {
    throw new Error(`Invalid remembered grant match: ${String(grant.match)}`);
  }
}

export interface RemoveGrantKey {
  kind: RememberedGrantKind;
  pattern: string;
}

/** One settings-page website record (POO-474 consumes the listing). */
export interface WebsiteGrantRecord {
  /**
   * Which persistent tier the row came from (POO-474: the settings page
   * keys its delete call and its「本机页面」badge off this instead of
   * inferring from `category` presence). `website` = 账号+网站+类别 forever
   * grant; `localSite` = 账号+loopback origin, no category.
   */
  kind: 'website' | 'localSite';
  /** The site's http(s) origin (the persisted pattern). */
  origin: string;
  /**
   * The remembered action category (`outbound` / `script` / `upload`).
   * POO-473: `undefined` on a `localSite` record — that grant covers EVERY
   * clean local-page action on the origin (no category dimension).
   */
  category?: WebsiteGrantCategory;
  /** Display text fixed at write time (the origin). */
  label: string;
  createdAt: number;
}

export interface CreateRememberedGrantsStoreOptions {
  /** Test seam: override the storage file (defaults to `{CONFIG_DIR}/remembered-grants.json`). */
  filePath?: string;
  /** Test seam: override the transaction lock (defaults next to the file). */
  lockPath?: string;
  /** Test seam: clock for `createdAt`. */
  now?: () => number;
}

export interface RememberedGrantsStore {
  /** An `app_folder` / `project_files` grant covers this location (grant root equals it or is an ancestor). */
  hasLocation(scope: RememberedGrantScope, absPath: string): boolean;
  /** A `file` grant covers exactly this file. */
  hasFile(scope: RememberedGrantScope, absPath: string): boolean;
  /** A command grant covers this command (`commandGrantKey` semantics; multi-segment commands match exact entries only). */
  hasCommand(scope: RememberedGrantScope, command: string): boolean;
  /** An `mcp_tool` grant covers this tool name. */
  hasTool(scope: RememberedGrantScope, toolName: string): boolean;
  /** Upsert on `(scopeKey, kind, pattern)`; re-granting only refreshes `createdAt`. */
  add(scope: RememberedGrantScope, grant: RememberedGrantInput): RememberedGrant;
  /**
   * POO-472: a `website` grant covers this 账号+网站 origin+动作类别 (spec
   * §4 remember dimension; exact origin match). The FOREVER level lives
   * here; the session level is in-memory on the session host (see
   * `BrowserAuthorizationGrants`) — this store never answers for it.
   */
  hasWebsiteGrant(accountId: string, origin: string, category: WebsiteGrantCategory): boolean;
  /**
   * Upsert on `(accountId, origin, category)`; re-granting only refreshes
   * `createdAt`. Validates before the write transaction (AUTHZ-GRANT-04):
   * the category must be one of the model's RECORDABLE_ITEMS and the origin
   * must carry an http(s) origin — anything else is rejected with an error
   * so the caller never reports 「已记住」 for a grant that was not stored.
   */
  addWebsiteGrant(accountId: string, origin: string, category: WebsiteGrantCategory): RememberedGrant;
  /** Remove one website grant (settings-page revoke); `{ removed: false }` when absent. */
  removeWebsiteGrant(accountId: string, origin: string, category: WebsiteGrantCategory): { removed: boolean };
  /** All website grants of one account (settings page 「网站」分组, POO-474). */
  listWebsiteGrants(accountId: string): WebsiteGrantRecord[];
  /**
   * POO-473: a `localSite` grant covers every CLEAN local-page action on this
   * loopback preview origin (账号+origin, no category dimension — the local
   * card's 始终允许 answer writes here; dangerous-word actions are never
   * covered, the authorization core keeps its own guard). Exact origin match, same
   * http(s) origin validation as website grants.
   */
  hasLocalSiteGrant(accountId: string, origin: string): boolean;
  /**
   * Upsert on `(accountId, origin)`; re-granting only refreshes `createdAt`.
   * Validates before the write transaction: the origin must be http(s) —
   * anything else is rejected with an error.
   */
  addLocalSiteGrant(accountId: string, origin: string): RememberedGrant;
  /** Remove one local-site grant (settings-page revoke); `{ removed: false }` when absent. */
  removeLocalSiteGrant(accountId: string, origin: string): { removed: boolean };
  /** Remove one grant; `{ removed: false }` when it does not exist. */
  remove(scope: RememberedGrantScope, key: RemoveGrantKey): { removed: boolean };
  /** All groups in the file (every project/workspace, for the settings page). */
  list(): RememberedGrantGroup[];
}

export function createRememberedGrantsStore(options: CreateRememberedGrantsStoreOptions = {}): RememberedGrantsStore {
  const filePath = options.filePath ?? join(CONFIG_DIR, 'remembered-grants.json');
  const lockPath = options.lockPath ?? join(dirname(filePath), '.remembered-grants.transaction.lock');
  const now = options.now ?? (() => Date.now());

  // Cache keyed by (mtimeMs, size); at most one stat per read call.
  let cacheKey: string | null = null;
  let cachedScopes: Map<string, ScopeFileEntry> = new Map();

  function readCached(): Map<string, ScopeFileEntry> {
    let mtimeMs: number;
    let size: number;
    try {
      const stats = statSync(filePath);
      mtimeMs = stats.mtimeMs;
      size = stats.size;
    } catch {
      cacheKey = null;
      cachedScopes = new Map();
      return cachedScopes;
    }
    const key = `${mtimeMs}:${size}`;
    if (cacheKey === key) return cachedScopes;
    const read = readFresh(filePath);
    cacheKey = read.ok ? key : null;
    cachedScopes = read.scopes;
    return cachedScopes;
  }

  function invalidateCache(): void {
    cacheKey = null;
    cachedScopes = new Map();
  }

  /**
   * Locked read-modify-write transaction. Corrupt originals are renamed aside
   * before the new file is written; unchanged data is not rewritten.
   */
  function transact<T>(mutate: (scopes: Map<string, ScopeFileEntry>) => { changed: boolean; result: T }): T {
    return withCrossProcessFileLockSync(lockPath, () => {
      const fresh = readFresh(filePath);
      const scopes = fresh.scopes;
      if (fresh.exists && !fresh.ok) {
        // Preserve the unusable original for forensics, then start over.
        const backupPath = join(
          dirname(filePath),
          `remembered-grants.corrupt-${new Date().toISOString()}.json`,
        );
        try {
          renameSync(filePath, backupPath);
        } catch {
          // Rename failure is non-fatal: the atomic write below still replaces it.
        }
      }
      const { changed, result } = mutate(scopes);
      if (changed) {
        atomicWriteFileSync(filePath, serializeScopes(scopes), 0o600);
      }
      invalidateCache();
      return result;
    });
  }

  function findGrant(entry: ScopeFileEntry, key: RemoveGrantKey): RememberedGrant | undefined {
    // Pattern text is unique per kind within a scope (upsert key).
    return entry.grants.find((candidate) => candidate.kind === key.kind && candidate.pattern === key.pattern);
  }

  return {
    hasLocation(scope, absPath) {
      const scopeKey = scopeKeyOf(scope);
      const entry = readCached().get(scopeKey);
      if (!entry) return false;
      const target = normalizeGrantPath(absPath);
      return entry.grants.some((grant) => {
        if (grant.kind !== 'app_folder' && grant.kind !== 'project_files') return false;
        return isSameOrUnder(target, normalizeGrantPath(grant.pattern));
      });
    },

    hasFile(scope, absPath) {
      const scopeKey = scopeKeyOf(scope);
      const entry = readCached().get(scopeKey);
      if (!entry) return false;
      const target = normalizeGrantPath(absPath);
      return entry.grants.some(
        (grant) => grant.kind === 'file' && normalizeGrantPath(grant.pattern) === target,
      );
    },

    hasCommand(scope, command) {
      const scopeKey = scopeKeyOf(scope);
      const entry = readCached().get(scopeKey);
      if (!entry) return false;
      const key = commandGrantKey(command);
      if (key.pattern === '') return false;
      if (key.match === 'exact') {
        // Multi-segment commands can only ever match an exact entry.
        return entry.grants.some(
          (grant) => grant.kind === 'command_prefix' && grant.match === 'exact' && grant.pattern === key.pattern,
        );
      }
      return entry.grants.some(
        (grant) =>
          grant.kind === 'command_prefix'
          && (grant.match === undefined || grant.match === 'prefix')
          && grant.pattern === key.pattern,
      );
    },

    hasTool(scope, toolName) {
      const scopeKey = scopeKeyOf(scope);
      const entry = readCached().get(scopeKey);
      if (!entry) return false;
      return entry.grants.some((grant) => grant.kind === 'mcp_tool' && grant.pattern === toolName);
    },

    add(scope, grant) {
      assertValidGrantInput(grant);
      const scopeKey = scopeKeyOf(scope);
      return transact(scopes => {
        let entry = scopes.get(scopeKey);
        if (!entry) {
          entry = { label: scope.label, grants: [] };
          scopes.set(scopeKey, entry);
        }
        const createdAt = now();
        const existing = entry.grants.find(
          (candidate) => candidate.kind === grant.kind && candidate.pattern === grant.pattern,
        );
        let stored: RememberedGrant;
        if (existing) {
          // Upsert: only createdAt refreshes; label/match stay as first written.
          existing.createdAt = createdAt;
          stored = existing;
        } else {
          stored = {
            kind: grant.kind,
            pattern: grant.pattern,
            label: grant.label,
            createdAt,
            ...(grant.match !== undefined ? { match: grant.match } : {}),
          };
          entry.grants.push(stored);
        }
        return { changed: true, result: stored };
      });
    },

    // ----------------------------------------------------------
    // POO-472: website grants (账号 + 网站 origin + 动作类别, spec §4).
    // Same file, same transaction lock, same upsert semantics — a dedicated
    // scope tuple per account keeps them isolated from the project/workspace
    // scopes, and validation runs BEFORE the write (AUTHZ-GRANT-04).
    // ----------------------------------------------------------

    hasWebsiteGrant(accountId, origin, category) {
      if (asWebsiteGrantCategory(category) === null) return false;
      const pattern = websiteGrantOriginPattern(origin);
      if (pattern === null) return false;
      const entry = readCached().get(websiteScopeKeyOf(accountId));
      if (!entry) return false;
      return entry.grants.some(
        (grant) => grant.kind === 'website' && grant.category === category && grant.pattern === pattern,
      );
    },

    addWebsiteGrant(accountId, origin, category) {
      if (typeof accountId !== 'string' || accountId === '') {
        throw new Error('Invalid website grant account: expected a non-empty string');
      }
      if (asWebsiteGrantCategory(category) === null) {
        throw new Error(`Invalid website grant category: ${String(category)} is not a recordable action category`);
      }
      const pattern = websiteGrantOriginPattern(origin);
      if (pattern === null) {
        throw new Error(`Invalid website grant origin: ${String(origin)} is not an http(s) origin`);
      }
      const scopeKey = websiteScopeKeyOf(accountId);
      return transact(scopes => {
        let entry = scopes.get(scopeKey);
        if (!entry) {
          // The scope label is the account the grants belong to; the settings
          // page reads the records themselves (listWebsiteGrants).
          entry = { label: accountId, grants: [] };
          scopes.set(scopeKey, entry);
        }
        const createdAt = now();
        const existing = entry.grants.find(
          (candidate) => candidate.kind === 'website' && candidate.category === category && candidate.pattern === pattern,
        );
        let stored: RememberedGrant;
        if (existing) {
          // Upsert: only createdAt refreshes; the label stays as first written.
          existing.createdAt = createdAt;
          stored = existing;
        } else {
          stored = { kind: 'website', pattern, label: pattern, createdAt, category };
          entry.grants.push(stored);
        }
        return { changed: true, result: stored };
      });
    },

    removeWebsiteGrant(accountId, origin, category) {
      if (asWebsiteGrantCategory(category) === null) return { removed: false };
      const pattern = websiteGrantOriginPattern(origin);
      if (pattern === null) return { removed: false };
      const scopeKey = websiteScopeKeyOf(accountId);
      return transact<{ removed: boolean }>(scopes => {
        const entry = scopes.get(scopeKey);
        if (!entry) return { changed: false, result: { removed: false } };
        const target = entry.grants.find(
          (candidate) => candidate.kind === 'website' && candidate.category === category && candidate.pattern === pattern,
        );
        if (!target) return { changed: false, result: { removed: false } };
        entry.grants = entry.grants.filter((candidate) => candidate !== target);
        if (entry.grants.length === 0) scopes.delete(scopeKey);
        return { changed: true, result: { removed: true } };
      });
    },

    listWebsiteGrants(accountId) {
      const entry = readCached().get(websiteScopeKeyOf(accountId));
      if (!entry) return [];
      const records: WebsiteGrantRecord[] = [];
      for (const grant of entry.grants) {
        // POO-473: `localSite` records ride the same account scope tuple and
        // the same settings-page listing (category-less rows).
        if (grant.kind === 'localSite') {
          if (websiteGrantOriginPattern(grant.pattern) === null) continue;
          records.push({ kind: 'localSite', origin: grant.pattern, label: grant.label, createdAt: grant.createdAt });
          continue;
        }
        if (grant.kind !== 'website' || grant.category === undefined) continue;
        records.push({ kind: 'website', origin: grant.pattern, category: grant.category, label: grant.label, createdAt: grant.createdAt });
      }
      return records;
    },

    // ----------------------------------------------------------
    // POO-473: localSite grants (本机预览页的长期档, spec §7 统一四键).
    // Same account scope tuple, same transaction lock, same upsert semantics
    // and origin validation as website grants — the record just carries no
    // action category: the grant covers every CLEAN local-page action on the
    // origin (dangerous-word actions re-ask; enforced by the authorization
    // core's own localAlwaysConfirm guard, never by the store).
    // ----------------------------------------------------------

    hasLocalSiteGrant(accountId, origin) {
      const pattern = websiteGrantOriginPattern(origin);
      if (pattern === null) return false;
      const entry = readCached().get(websiteScopeKeyOf(accountId));
      if (!entry) return false;
      return entry.grants.some((grant) => grant.kind === 'localSite' && grant.pattern === pattern);
    },

    addLocalSiteGrant(accountId, origin) {
      if (typeof accountId !== 'string' || accountId === '') {
        throw new Error('Invalid local-site grant account: expected a non-empty string');
      }
      const pattern = websiteGrantOriginPattern(origin);
      if (pattern === null) {
        throw new Error(`Invalid local-site grant origin: ${String(origin)} is not an http(s) origin`);
      }
      const scopeKey = websiteScopeKeyOf(accountId);
      return transact(scopes => {
        let entry = scopes.get(scopeKey);
        if (!entry) {
          entry = { label: accountId, grants: [] };
          scopes.set(scopeKey, entry);
        }
        const createdAt = now();
        const existing = entry.grants.find(
          (candidate) => candidate.kind === 'localSite' && candidate.pattern === pattern,
        );
        let stored: RememberedGrant;
        if (existing) {
          // Upsert: only createdAt refreshes; the label stays as first written.
          existing.createdAt = createdAt;
          stored = existing;
        } else {
          stored = { kind: 'localSite', pattern, label: pattern, createdAt };
          entry.grants.push(stored);
        }
        return { changed: true, result: stored };
      });
    },

    removeLocalSiteGrant(accountId, origin) {
      const pattern = websiteGrantOriginPattern(origin);
      if (pattern === null) return { removed: false };
      const scopeKey = websiteScopeKeyOf(accountId);
      return transact<{ removed: boolean }>(scopes => {
        const entry = scopes.get(scopeKey);
        if (!entry) return { changed: false, result: { removed: false } };
        const target = entry.grants.find(
          (candidate) => candidate.kind === 'localSite' && candidate.pattern === pattern,
        );
        if (!target) return { changed: false, result: { removed: false } };
        entry.grants = entry.grants.filter((candidate) => candidate !== target);
        if (entry.grants.length === 0) scopes.delete(scopeKey);
        return { changed: true, result: { removed: true } };
      });
    },

    remove(scope, key) {
      // POO-472: the generic remove key carries no category — removing a
      // `website` entry through it could hit the wrong category of the same
      // origin. The dedicated removeWebsiteGrant() is the only removal path.
      if (key.kind === 'website') {
        throw new Error('Website grants must be removed through removeWebsiteGrant');
      }
      // POO-473: same isolation for `localSite` (the generic scope path cannot
      // even address the account tuple; the dedicated removeLocalSiteGrant()
      // is the only removal path).
      if (key.kind === 'localSite') {
        throw new Error('Local-site grants must be removed through removeLocalSiteGrant');
      }
      const scopeKey = scopeKeyOf(scope);
      return transact<{ removed: boolean }>(scopes => {
        const entry = scopes.get(scopeKey);
        if (!entry) return { changed: false, result: { removed: false } };
        const target = findGrant(entry, key);
        if (!target) return { changed: false, result: { removed: false } };
        entry.grants = entry.grants.filter((candidate) => candidate !== target);
        if (entry.grants.length === 0) scopes.delete(scopeKey);
        return { changed: true, result: { removed: true } };
      });
    },

    list() {
      const scopes = readCached();
      const groups: RememberedGrantGroup[] = [];
      for (const [scopeKey, entry] of scopes) {
        const scopeKind = parseRememberedGrantScopeKey(scopeKey);
        if (scopeKind === null) continue;
        groups.push({
          scopeKey,
          scopeKind,
          label: entry.label,
          grants: entry.grants.slice(),
        });
      }
      groups.sort((a, b) => (a.scopeKey < b.scopeKey ? -1 : a.scopeKey > b.scopeKey ? 1 : 0));
      return groups;
    },
  };
}

/** Process-wide default store (real CONFIG_DIR paths). */
export const rememberedGrantsStore = createRememberedGrantsStore();
