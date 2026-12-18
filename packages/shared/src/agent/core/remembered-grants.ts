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
import { commandHead, commandHeads, splitCommandSegments } from './command-head.ts';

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

/** Any of these make the command multi-segment: only exact matching allowed. */
const MULTI_SEGMENT_MARKERS: readonly string[] = ['&&', '||', ';', '|', '\n', '\r', '`', '$(', '<', '>'];

export interface CommandGrantKey {
  /** Class key (`prefix`) or the whole command (`exact`). */
  pattern: string;
  match: 'prefix' | 'exact';
}

/**
 * The persistent-grant key of a bash command (spec rule 04), POO-425 review
 * B1: the key is derived from the REAL head word (the shared `commandHead`
 * parser strips all wrapper words and assignment prefixes — `sudo -u deploy
 * git pull` keys as `git pull`, `env FOO=1 npm test` as `npm test`), never
 * from a wrapper's name:
 * - multi-segment (more than one `splitCommandSegments` segment, or any of
 *   the raw markers `<`, `>`, `$(`, backtick) → the WHOLE command,
 *   `match: 'exact'`;
 * - otherwise the head word (strip path, lowercase); when it is a
 *   multi-subcommand tool and the second word does not start with `-`, take
 *   the first TWO words;
 * - head word unresolvable (`sudo -i`, `env`, `FOO=bar`, `exec > file`) →
 *   `{ pattern: '', match: 'exact' }` — matches nothing.
 */
export function commandGrantKey(command: string): CommandGrantKey {
  const trimmed = command.trim();
  if (trimmed === '') return { pattern: '', match: 'exact' };
  const multiSegment =
    MULTI_SEGMENT_MARKERS.some((marker) => trimmed.includes(marker))
    || splitCommandSegments(trimmed).length > 1;
  if (multiSegment) {
    return { pattern: trimmed, match: 'exact' };
  }
  const head = commandHead(trimmed);
  if (head.word === undefined) {
    return { pattern: '', match: 'exact' };
  }
  // 去路径: basename after `/` or `\`, then lowercase (spec rule 04).
  const base = (head.word.split(/[\\/]/).pop() ?? head.word).toLowerCase();
  const secondWord = head.words[1];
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
  'parallel', 'expect', 'script',
]);

// ============================================================
// DESTRUCTIVE TWO-WORD COMMANDS (POO-425 review L6)
// ============================================================

/**
 * L6: the two-word `DANGEROUS_COMMANDS` entries (`git push`, `git reset`,
 * `git rebase`, `git checkout`) can never equal a single head word, so the
 * class-level NO_PERSIST gate never sees them — and spec rule 04 / product
 * ruling keeps PLAIN `git push` / `git reset` rememberable anyway (industry
 * precedent: a normal push may be remembered, a force-push may not). This
 * table carries the DESTRUCTIVE forms only: a command whose head matches one
 * of these prefixes AND carries the listed flags/args gets NO remember
 * button at all. `DANGEROUS_COMMANDS` itself is untouched.
 */
interface DestructiveCommandRule {
  /** The head's first two words (compared path-stripped, lowercased). */
  head: readonly [string, string];
  reason: string;
  /** The words after the head pair. */
  has(words: readonly string[]): boolean;
}

const GIT_PUSH_DESTRUCTIVE_FLAGS: ReadonlySet<string> = new Set([
  '--force', '--force-with-lease', '-f', '--delete', '-d', '--all', '--mirror',
]);

const DESTRUCTIVE_COMMAND_RULES: readonly DestructiveCommandRule[] = [
  {
    head: ['git', 'push'],
    reason: 'git push with a destructive flag or forced refspec',
    has: (words) => words.some((word) => GIT_PUSH_DESTRUCTIVE_FLAGS.has(word) || word.startsWith('+')),
  },
  {
    head: ['git', 'reset'],
    reason: 'git reset --hard',
    has: (words) => words.includes('--hard'),
  },
  {
    head: ['git', 'clean'],
    reason: 'git clean with force flags',
    has: (words) => words.some((word) => /^-[fdx]+$/.test(word) || word === '--force'),
  },
  {
    // Same damage class as `git reset --hard`: uncommitted work is gone and
    // the reflog does not bring it back (found while re-running the B1 probes).
    head: ['git', 'checkout'],
    reason: 'git checkout -- <path> discards uncommitted changes',
    has: (words) => words.includes('--'),
  },
  {
    head: ['git', 'restore'],
    reason: 'git restore without --staged discards uncommitted changes',
    has: (words) => {
      const stagedOnly = (words.includes('--staged') || words.includes('-S'))
        && !words.includes('--worktree')
        && !words.includes('-W');
      return !stagedOnly;
    },
  },
  {
    head: ['git', 'stash'],
    reason: 'git stash drop/clear discards stashed changes',
    has: (words) => words.some((word) => word === 'drop' || word === 'clear'),
  },
  {
    head: ['git', 'branch'],
    reason: 'git branch -D / --force deletes a branch',
    has: (words) => words.some((word) => word === '-D' || word === '--force' || /^-[a-z]*[dD][a-z]*$/.test(word) && word.includes('f')),
  },
];

/** Why a command's real head carries destructive flags, or undefined. */
function destructiveCommandReason(words: readonly string[]): string | undefined {
  if (words.length < 2) return undefined;
  const first = (words[0]!.split(/[\\/]/).pop() ?? words[0]!).toLowerCase();
  const second = words[1]!.toLowerCase();
  for (const rule of DESTRUCTIVE_COMMAND_RULES) {
    if (first === rule.head[0] && second === rule.head[1] && rule.has(words.slice(2))) {
      return rule.reason;
    }
  }
  return undefined;
}

// ============================================================
// REMEMBERABILITY (POO-425 review B1/M2/L6: one gate for the card buttons)
// ============================================================

export interface CommandRememberability {
  /** Whether the card may offer 「这次对话都允许」 (the session level). */
  session: boolean;
  /** Whether the card may offer 「以后都不再问」 (the project level). */
  project: boolean;
  /** Why rememberability was refused (debug/diagnostics only). */
  reason?: string;
}

/**
 * Whether a bash command may be remembered AT ALL (POO-425 review B1/M2/L6,
 * spec rules 03/04). Evaluated per SEGMENT on the real head word from the
 * shared `commandHead` parser:
 *
 * a. any segment's head is unresolvable or ambiguous → neither level;
 * b. any segment's real head word is in `NO_PERSIST_COMMAND_WORDS` →
 *    neither level (covers every dangerous-word class AND any dangerous
 *    segment of a multi-segment command — `ls && rm -rf x` remembers
 *    nothing);
 * c. any segment is a destructive two-word command (force push, hard reset,
 *    forced clean, `checkout --`, non-staged `restore`, `stash drop/clear`,
 *    `branch -D` — see `DESTRUCTIVE_COMMAND_RULES`) → neither level;
 *    plain `git push` / `git reset` / `git checkout <branch>` stay rememberable;
 * d. otherwise both levels may be offered.
 *
 * Purely lexical;认不准一律不给记忆按钮.
 */
export function commandRememberability(command: string): CommandRememberability {
  const trimmed = command.trim();
  if (trimmed === '') {
    return { session: false, project: false, reason: 'empty command' };
  }
  const heads = commandHeads(trimmed);
  if (heads.length === 0) {
    return { session: false, project: false, reason: 'unresolvable command head' };
  }
  for (const head of heads) {
    if (head.word === undefined || head.ambiguous) {
      return { session: false, project: false, reason: 'unresolvable command head' };
    }
    // 去路径 + 小写, same convention as the grant key and the old gate.
    const base = (head.word.split(/[\\/]/).pop() ?? head.word).toLowerCase();
    if (NO_PERSIST_COMMAND_WORDS.has(base)) {
      return { session: false, project: false, reason: `first word "${base}" never persists` };
    }
    const destructive = destructiveCommandReason(head.words);
    if (destructive) {
      return { session: false, project: false, reason: destructive };
    }
  }
  return { session: true, project: true };
}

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
