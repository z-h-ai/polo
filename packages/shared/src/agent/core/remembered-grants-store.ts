/**
 * POO-425 (U1): persistent project-level remembered grants storage.
 *
 * File: `{CONFIG_DIR}/remembered-grants.json`, shape
 * `{ version: 1, scopes: { [scopeKey]: { label, grants: RememberedGrant[] } } }`.
 * 「以后都不再问」 lives here per project/workspace (spec rule 05); it stays on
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
 */

import { readFileSync, renameSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { CONFIG_DIR } from '../../config/paths.ts';
import { atomicWriteFileSync, withCrossProcessFileLockSync } from '../../utils/files.ts';
import {
  parseRememberedGrantScopeKey,
  REMEMBERED_GRANT_KINDS,
  REMEMBERED_GRANT_SCOPE_KEY_VERSION,
  commandGrantKey,
  scopeKeyOf,
  type RememberedGrant,
  type RememberedGrantGroup,
  type RememberedGrantKind,
  type RememberedGrantScope,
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

    remove(scope, key) {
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
