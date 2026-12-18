/**
 * POO-425 (U1): pure base types and pure functions for remembered grants.
 *
 * Four grant levels (spec rule 05): `once` / `session` / `project` / `deny`.
 * `session` keeps living in the existing per-session whitelists and folder
 * memory; `project` is the new persistent store (see
 * `remembered-grants-store.ts`). This module has no I/O and no behavior —
 * storage lives in the store module, application lives in the pipeline units.
 *
 * Scope keys follow the versioned JSON tuple precedent of
 * `product-spaces/context-key.ts`.
 */

import { DANGEROUS_COMMANDS } from './permission-manager.ts';

// ============================================================
// TYPES
// ============================================================

/** What a remembered grant remembers (spec rule 04). */
export type RememberedGrantKind =
  | 'app_folder'
  | 'project_files'
  | 'file'
  | 'command_prefix'
  | 'mcp_tool';

export const REMEMBERED_GRANT_KINDS: readonly RememberedGrantKind[] = [
  'app_folder',
  'project_files',
  'file',
  'command_prefix',
  'mcp_tool',
];

/**
 * One persisted grant entry.
 * - `pattern`: `app_folder` → app folder root (normalized absolute path);
 *   `project_files` → the other project's directory root; `file` → normalized
 *   absolute file path; `mcp_tool` → tool name; `command_prefix` → first word
 *   (or first two words for multi-subcommand tools), or the WHOLE command with
 *   `match: 'exact'` for multi-segment commands.
 * - `label`: human-readable text fixed at write time (card / settings display).
 * - `match`: `'prefix'` (default) = pattern is a class key matched by
 *   equality; `'exact'` = only the identical full command matches.
 */
export interface RememberedGrant {
  kind: RememberedGrantKind;
  pattern: string;
  label: string;
  createdAt: number;
  match?: 'prefix' | 'exact';
}

/** Which project/workspace a persistent grant belongs to (spec rule 05). */
export type RememberedGrantScope =
  | { kind: 'project'; productSpaceId: string; projectId: string; label: string }
  | { kind: 'workspace'; workspaceId: string; label: string };

/** One settings-page group (spec rule 08). */
export interface RememberedGrantGroup {
  scopeKey: string;
  scopeKind: 'project' | 'workspace';
  label: string;
  grants: RememberedGrant[];
}

/** Four grant levels (spec rule 05 / plan design point a). */
export type PermissionGrantLevel = 'once' | 'session' | 'project' | 'deny';

// ============================================================
// SCOPE KEYS (versioned JSON tuples, per context-key.ts precedent)
// ============================================================

export const REMEMBERED_GRANT_SCOPE_KEY_VERSION = 1 as const;

/** Stable persisted key for one scope. Space IDs are globally unique, so the
 * key carries no accountId (spec: 「空间+项目」 / workspace). */
export function scopeKeyOf(scope: RememberedGrantScope): string {
  if (scope.kind === 'project') {
    return JSON.stringify([
      'remembered-grant-scope', REMEMBERED_GRANT_SCOPE_KEY_VERSION,
      'project', scope.productSpaceId, scope.projectId,
    ]);
  }
  return JSON.stringify([
    'remembered-grant-scope', REMEMBERED_GRANT_SCOPE_KEY_VERSION,
    'workspace', scope.workspaceId,
  ]);
}

/** Inverse of `scopeKeyOf` (kind only; label lives in the file entry). */
export function parseRememberedGrantScopeKey(scopeKey: string): 'project' | 'workspace' | null {
  try {
    const value: unknown = JSON.parse(scopeKey);
    if (!Array.isArray(value) || value.length < 4) return null;
    if (value[0] !== 'remembered-grant-scope') return null;
    if (value[1] !== REMEMBERED_GRANT_SCOPE_KEY_VERSION) return null;
    if (value[2] === 'project' && value.length === 5) return 'project';
    if (value[2] === 'workspace' && value.length === 4) return 'workspace';
    return null;
  } catch {
    return null;
  }
}

// ============================================================
// COMMAND GRANT KEYS (spec rule 04 / plan design point i)
// ============================================================

/**
 * Multi-subcommand tools whose grants take the first TWO words
 * (`git status` ≠ `git commit`).
 */
export const MULTI_SUBCOMMAND_TOOLS: ReadonlySet<string> = new Set([
  'git', 'npm', 'pnpm', 'yarn', 'bun', 'npx', 'cargo', 'docker',
  'pip', 'pip3', 'brew', 'gh', 'kubectl',
]);

/** Leading wrappers stripped before taking the grant key's first word. */
const COMMAND_WRAPPER_WORDS: ReadonlySet<string> = new Set(['sudo', 'command', 'nohup', 'time']);

/** Any of these make the command multi-segment: only exact matching allowed. */
const MULTI_SEGMENT_MARKERS: readonly string[] = ['&&', '||', ';', '|', '\n', '\r', '`', '$(', '<', '>'];

export interface CommandGrantKey {
  /** Class key (`prefix`) or the whole command (`exact`). */
  pattern: string;
  match: 'prefix' | 'exact';
}

/**
 * The persistent-grant key of a bash command (spec rule 04):
 * - contains any multi-segment marker (`&&`, `||`, `;`, `|`, newline,
 *   backtick, `$(`, `<`, `>`) → the WHOLE command, `match: 'exact'`;
 * - otherwise strip leading `sudo`/`command`/`nohup`/`time`, take the first
 *   word (strip path, lowercase); when that word is a multi-subcommand tool
 *   and the second word does not start with `-`, take the first TWO words.
 *
 * Purely lexical by design —认不准就按普通首词处理.
 */
export function commandGrantKey(command: string): CommandGrantKey {
  const trimmed = command.trim();
  if (trimmed === '') return { pattern: '', match: 'exact' };
  if (MULTI_SEGMENT_MARKERS.some((marker) => trimmed.includes(marker))) {
    return { pattern: trimmed, match: 'exact' };
  }
  const words = trimmed.split(/\s+/);
  while (words.length > 1 && COMMAND_WRAPPER_WORDS.has(words[0] ?? '')) {
    words.shift();
  }
  const firstWord = words[0] ?? '';
  // 去路径: basename after `/` or `\`, then lowercase (spec rule 04).
  const base = (firstWord.split(/[\\/]/).pop() ?? firstWord).toLowerCase();
  const secondWord = words[1];
  if (
    MULTI_SUBCOMMAND_TOOLS.has(base)
    && typeof secondWord === 'string'
    && !secondWord.startsWith('-')
  ) {
    return { pattern: `${base} ${secondWord}`, match: 'prefix' };
  }
  return { pattern: base, match: 'prefix' };
}

// ============================================================
// NO-PERSIST FIRST WORDS (spec rule 03 / plan design point i)
// ============================================================

/**
 * Commands whose first word never gets the 「以后都不再问」 button: the
 * PermissionManager's always-dangerous list (single source of truth,
 * `DANGEROUS_COMMANDS`) plus shells/interpreters and other whole-class
 * hazards named by spec rule 03.
 */
export const NO_PERSIST_COMMAND_WORDS: ReadonlySet<string> = new Set([
  ...DANGEROUS_COMMANDS,
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish',
  'eval', 'exec',
  'diskutil', 'diskpart', 'format', 'rd', 'del', 'launchctl',
  'node', 'python', 'python3', 'perl', 'ruby', 'osascript',
  'powershell', 'pwsh', 'xargs', 'find',
]);

// ============================================================
// GRANT LEVEL NORMALIZATION (plan design point a)
// ============================================================

export interface PermissionLevelOptions {
  /** 「以后都不再问」 from the renderer. Honored only when the card offered
   * the project level (host drops it otherwise). */
  persistent?: boolean;
}

/**
 * Normalize the wire pair `(allowed, alwaysAllow, options.persistent)` into
 * one of the four grant levels. Cross-version safe: an old renderer sends no
 * `persistent` and degrades to `session`; a new renderer against an old
 * server has its `persistent` ignored there and also degrades to `session`.
 */
export function toGrantLevel(
  allowed: boolean,
  alwaysAllow: boolean,
  options?: PermissionLevelOptions,
): PermissionGrantLevel {
  if (!allowed) return 'deny';
  if (options?.persistent === true && alwaysAllow) return 'project';
  if (alwaysAllow) return 'session';
  return 'once';
}
