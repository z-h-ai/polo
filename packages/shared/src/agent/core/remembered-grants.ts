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
import { commandHead, commandHeads, isWrapperWord, splitCommandSegments } from './command-head.ts';
// POO-472: the recordable website action categories are the black-list
// model's RECORDABLE_ITEMS verbatim — one shared constant, no second copy
// that could drift from the 判定模型 (card body 交付物 1).
import { RECORDABLE_ITEMS } from '../browser-authorization-model.ts';

// ============================================================
// TYPES
// ============================================================

/** What a remembered grant remembers (spec rule 04). */
export type RememberedGrantKind =
  | 'app_folder'
  | 'project_files'
  | 'file'
  | 'command_prefix'
  | 'mcp_tool'
  | 'website'
  | 'localSite';

export const REMEMBERED_GRANT_KINDS: readonly RememberedGrantKind[] = [
  'app_folder',
  'project_files',
  'file',
  'command_prefix',
  'mcp_tool',
  'website',
  'localSite',
];

/**
 * POO-472: the action category a `website` grant remembers — one record is
 * 账号 + 网站 origin + 动作类别 (spec §4). The category set IS the model's
 * RECORDABLE_ITEMS (发消息与发布 / 任意脚本 / 上传文件); the always-ask
 * first six items can never be remembered.
 */
export type WebsiteGrantCategory = (typeof RECORDABLE_ITEMS)[number];

/** Runtime guard set for `WebsiteGrantCategory` (same array as the model's). */
export const WEBSITE_GRANT_CATEGORIES: readonly WebsiteGrantCategory[] = RECORDABLE_ITEMS;

/** Narrow a raw value to a `WebsiteGrantCategory`, or null. */
export function asWebsiteGrantCategory(value: unknown): WebsiteGrantCategory | null {
  return (WEBSITE_GRANT_CATEGORIES as readonly unknown[]).includes(value) ? value as WebsiteGrantCategory : null;
}

/**
 * One persisted grant entry.
 * - `pattern`: `app_folder` → app folder root (normalized absolute path);
 *   `project_files` → the other project's directory root; `file` → normalized
 *   absolute file path; `mcp_tool` → tool name; `command_prefix` → first word
 *   (or first two words for multi-subcommand tools), or the WHOLE command with
 *   `match: 'exact'` for multi-segment commands; `website` (POO-472) → the
 *   site's http(s) ORIGIN (the trusted top-level origin); `localSite`
 *   (POO-473) → the loopback preview page's http(s) ORIGIN.
 * - `label`: human-readable text fixed at write time (card / settings display).
 * - `match`: `'prefix'` (default) = pattern is a class key matched by
 *   equality; `'exact'` = only the identical full command matches. `website`
 *   grants never set it — the origin matches exactly.
 * - `category`: `website` grants ONLY — the remembered action category
 *   (`outbound` / `script` / `upload`); absent on every other kind.
 */
export interface RememberedGrant {
  kind: RememberedGrantKind;
  pattern: string;
  label: string;
  createdAt: number;
  match?: 'prefix' | 'exact';
  category?: WebsiteGrantCategory;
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
// WEBSITE GRANT SCOPE + ORIGIN (POO-472, spec §4)
// ============================================================

/**
 * Stable persisted scope key of one account's website grants. A DEDICATED
 * tuple tag (`remembered-grant-website-scope`, distinct from the
 * `remembered-grant-scope` of project/workspace scopes) keeps the two worlds
 * apart inside the SAME version-1 file: `parseRememberedGrantScopeKey`
 * answers null for website scopes, so the existing project/workspace
 * `list()` consumers never see them (AUTHZ-GRANT-03: an old install's file
 * keeps parsing; a new file keeps every old record verbatim).
 */
export function websiteScopeKeyOf(accountId: string): string {
  return JSON.stringify([
    'remembered-grant-website-scope', REMEMBERED_GRANT_SCOPE_KEY_VERSION, accountId,
  ]);
}

/** Inverse of `websiteScopeKeyOf`: the accountId, or null for any other key. */
export function parseWebsiteGrantScopeKey(scopeKey: string): string | null {
  try {
    const value: unknown = JSON.parse(scopeKey);
    if (!Array.isArray(value) || value.length !== 3) return null;
    if (value[0] !== 'remembered-grant-website-scope') return null;
    if (value[1] !== REMEMBERED_GRANT_SCOPE_KEY_VERSION) return null;
    if (typeof value[2] !== 'string' || value[2] === '') return null;
    return value[2];
  } catch {
    return null;
  }
}

/**
 * POO-472 (AUTHZ-GRANT-04): the persisted pattern of a website grant is the
 * http(s) ORIGIN — `scheme://host:port`, lowercased host per the URL parser
 * (the same trust anchor the authorization layer keys loopback origins by).
 * A full page URL normalizes to its origin; anything without an http(s)
 * origin (`ftp:`, `file:`, unparseable text) is rejected — the caller must
 * treat null as 拒收, never store it.
 */
export function websiteGrantOriginPattern(urlOrOrigin: string): string | null {
  try {
    const parsed = new URL(urlOrOrigin);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null;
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
  // 中-5: `git -C /p status` keys `git status`, not the option-blocked `git` —
  // the two-word class is taken AFTER the global option block. A form we
  // cannot resolve (`git -x status`) matches nothing.
  if (base === 'git') {
    const git = gitSubcommand(head.words);
    if (git.ambiguous) return { pattern: '', match: 'exact' };
    if (git.sub !== undefined) {
      return { pattern: `git ${git.sub}`, match: 'prefix' };
    }
    return { pattern: base, match: 'prefix' };
  }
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
 * Commands whose first word never gets the 「始终允许」 button: the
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
  // POO-425 review r2 中-6 / 低-11 / Q-B: Windows cmd; script interpreters
  // like `sh`; overwrite-to-file and destructive-edit classes.
  'cmd', 'source', '.',
  'tee', 'truncate', 'shred', 'sqlite3', 'psql',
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

// ============================================================
// GIT GLOBAL OPTIONS (POO-425 review r2 中-5: the subcommand sits AFTER the
// global option block — `git -C /p push --force` must hit the push rule and
// key `git push`, `git -x …` is not resolvable at all)
// ============================================================

/** `git` global short options taking a separate value word (exact `-C` / `-c`). */
const GIT_GLOBAL_VALUE_SHORT: ReadonlySet<string> = new Set(['C', 'c']);

/** `git` global short flags. */
const GIT_GLOBAL_SHORT_FLAGS: ReadonlySet<string> = new Set(['p']);

/** `git` global long options that take `--name <value>` (two-token form). */
const GIT_GLOBAL_VALUE_LONG: ReadonlySet<string> = new Set(['git-dir']);

/** `git` global long options seen only as `--name=<value>`. */
const GIT_GLOBAL_VALUE_LONG_EQ: ReadonlySet<string> = new Set(['work-tree', 'namespace', 'exec-path']);

/** `git` global long flags. */
const GIT_GLOBAL_LONG_FLAGS: ReadonlySet<string> = new Set([
  'no-pager', 'paginate', 'bare', 'literal-pathspecs', 'no-optional-locks', 'no-replace-objects',
]);

interface GitSubcommand {
  /** The subcommand word (`push`), `undefined` when none follows. */
  sub: string | undefined;
  /** The words after the subcommand. */
  rest: readonly string[];
  /** A `-`-token outside the global table — the form is not resolvable. */
  ambiguous: boolean;
}

/**
 * Skip the `git` global option block, then read the subcommand. Any option
 * outside the documented global table (short or long, abbreviated or not) is
 * ambiguous — the ask-again direction.
 */
function gitSubcommand(words: readonly string[]): GitSubcommand {
  const n = words.length;
  let i = 1;
  while (i < n) {
    const token = words[i]!;
    if (!token.startsWith('-')) {
      return { sub: token, rest: words.slice(i + 1), ambiguous: false };
    }
    if (token === '--') {
      break;
    }
    if (token.startsWith('--')) {
      const name = token.slice(2).split('=')[0] ?? '';
      if (token.includes('=')) {
        if (GIT_GLOBAL_VALUE_LONG.has(name) || GIT_GLOBAL_VALUE_LONG_EQ.has(name)) {
          i++;
          continue;
        }
        return { sub: undefined, rest: [], ambiguous: true };
      }
      if (GIT_GLOBAL_VALUE_LONG.has(name)) {
        if (i + 1 >= n) return { sub: undefined, rest: [], ambiguous: true };
        i += 2;
        continue;
      }
      if (GIT_GLOBAL_LONG_FLAGS.has(name)) {
        i++;
        continue;
      }
      return { sub: undefined, rest: [], ambiguous: true };
    }
    // Short cluster: all-flag clusters skip; an exact value option eats the
    // next word; anything else is outside the table.
    const letters = token.slice(1);
    if (letters.length > 0 && [...letters].every((ch) => GIT_GLOBAL_SHORT_FLAGS.has(ch))) {
      i++;
      continue;
    }
    if (GIT_GLOBAL_VALUE_SHORT.has(letters)) {
      if (i + 1 >= n) return { sub: undefined, rest: [], ambiguous: true };
      i += 2;
      continue;
    }
    return { sub: undefined, rest: [], ambiguous: true };
  }
  return { sub: undefined, rest: [], ambiguous: false };
}

// ============================================================
// GIT SUBCOMMAND-OPTION TABLES (review r2 中-5: abbreviations like `--har`
// really execute as `--hard`, so any long option outside the known-harmless
// table counts destructive)
// ============================================================

const GIT_PUSH_DESTRUCTIVE_LONG: ReadonlySet<string> = new Set([
  '--force', '--force-with-lease', '--prune', '--mirror', '--delete', '--all',
]);

const GIT_PUSH_HARMLESS_LONG: ReadonlySet<string> = new Set([
  '--dry-run', '--follow-tags', '--porcelain', '--thin', '--atomic', '--no-atomic',
  '--quiet', '--verbose', '--progress', '--no-verify', '--verify',
  '--set-upstream', '--no-set-upstream', '--push-option', '--repo', '--receive-pack',
  '--exec', '--tags', '--no-tags', '--signed', '--no-signed', '--force-if-includes',
  '--ipv4', '--ipv6', '--recurse-submodules', '--no-recurse-submodules',
]);

const GIT_RESET_HARMLESS_LONG: ReadonlySet<string> = new Set([
  '--soft', '--mixed', '--merge', '--keep', '--quiet', '--no-quiet', '--patch',
  '--pathspec-from-file', '--pathspec-file-nul', '--recurse-submodules',
  '--no-recurse-submodules', '--intent-to-add', '--no-intent-to-add', '--refresh',
  '--no-refresh', '--output',
]);

const GIT_CLEAN_HARMLESS_LONG: ReadonlySet<string> = new Set([
  '--dry-run', '--interactive', '--exclude', '--quiet',
]);

/** Long-option name with any `=value` stripped (`--push-option=x` → `--push-option`). */
function longOptionName(word: string): string {
  return word.split('=')[0] ?? word;
}

/** The push rule: flags, short clusters, long options and refspecs. */
function gitPushDestructiveReason(rest: readonly string[]): string | undefined {
  for (const word of rest) {
    if (word === '--') continue;
    if (word.startsWith('--')) {
      const name = longOptionName(word);
      if (GIT_PUSH_DESTRUCTIVE_LONG.has(name)) return 'git push with a destructive flag';
      // Anything outside the harmless table — abbreviations (`--forc`),
      // unknown options — may shorten to a destructive form.
      if (!GIT_PUSH_HARMLESS_LONG.has(word) && !GIT_PUSH_HARMLESS_LONG.has(name)) {
        return 'git push with an unrecognized long option';
      }
      continue;
    }
    if (word.startsWith('-')) {
      // 中-5: a short cluster (`-fv`, `-df`) is destructive when it carries
      // the f or d of --force/--delete.
      const letters = word.slice(1).toLowerCase();
      if ([...letters].some((ch) => ch === 'f' || ch === 'd')) {
        return 'git push with a destructive flag';
      }
      continue;
    }
    // 中-5: delete refspecs — `:main`, `+:main` (also caught by `+`), and the
    // `<src>:` colon-terminated form.
    if (word.startsWith(':') || word.startsWith('+')) return 'git push of a delete/forced refspec';
    if (word.endsWith(':') && word.length > 1) return 'git push of a delete/forced refspec';
  }
  return undefined;
}

function gitResetDestructiveReason(rest: readonly string[]): string | undefined {
  for (const word of rest) {
    if (word === '--' || !word.startsWith('--')) continue;
    if (word === '--hard') return 'git reset --hard';
    if (!GIT_RESET_HARMLESS_LONG.has(word) && !GIT_RESET_HARMLESS_LONG.has(longOptionName(word))) {
      return 'git reset with an unrecognized long option';
    }
  }
  return undefined;
}

function gitCleanDestructiveReason(rest: readonly string[]): string | undefined {
  for (const word of rest) {
    if (word === '--') continue;
    if (word.startsWith('--')) {
      if (word === '--force') return 'git clean with force flags';
      if (!GIT_CLEAN_HARMLESS_LONG.has(word) && !GIT_CLEAN_HARMLESS_LONG.has(longOptionName(word))) {
        return 'git clean with an unrecognized long option';
      }
      continue;
    }
    if (/^-[fdx]+$/.test(word)) return 'git clean with force flags';
  }
  return undefined;
}

const DESTRUCTIVE_COMMAND_RULES: readonly DestructiveCommandRule[] = [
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
  // ------------------------------------------------------------
  // POO-425 review r2 中-6/Q-B: same-class publish / delete / prune /
  // overwrite actions — no remember button on any spelling of the class.
  // ------------------------------------------------------------
  { head: ['npm', 'publish'], reason: 'npm publish publishes a package', has: () => true },
  { head: ['npm', 'unpublish'], reason: 'npm unpublish removes a published package', has: () => true },
  { head: ['npm', 'deprecate'], reason: 'npm deprecate changes a published package', has: () => true },
  { head: ['kubectl', 'delete'], reason: 'kubectl delete removes resources', has: () => true },
  { head: ['kubectl', 'drain'], reason: 'kubectl drain evicts a node', has: () => true },
  { head: ['docker', 'rm'], reason: 'docker rm removes containers', has: () => true },
  { head: ['docker', 'rmi'], reason: 'docker rmi removes images', has: () => true },
  { head: ['docker', 'system'], reason: 'docker system prune deletes unused data', has: (words) => words.some((word) => word.toLowerCase() === 'prune') },
  { head: ['docker', 'container'], reason: 'docker container prune deletes stopped containers', has: (words) => words.some((word) => word.toLowerCase() === 'prune') },
  { head: ['docker', 'image'], reason: 'docker image prune deletes dangling images', has: (words) => words.some((word) => word.toLowerCase() === 'prune') },
  { head: ['docker', 'volume'], reason: 'docker volume prune deletes unused volumes', has: (words) => words.some((word) => word.toLowerCase() === 'prune') },
  { head: ['docker', 'network'], reason: 'docker network prune deletes unused networks', has: (words) => words.some((word) => word.toLowerCase() === 'prune') },
  { head: ['docker', 'builder'], reason: 'docker builder prune deletes build cache', has: (words) => words.some((word) => word.toLowerCase() === 'prune') },
  { head: ['defaults', 'write'], reason: 'defaults write changes system preferences', has: () => true },
  { head: ['defaults', 'delete'], reason: 'defaults delete removes system preferences', has: () => true },
  ...['pr', 'issue', 'repo', 'release', 'gist', 'api'].map(
    (group): DestructiveCommandRule => ({
      head: ['gh', group],
      reason: `gh ${group} mutation (merge/close/delete/edit/comment/create)`,
      has: (words) => words.some((word) => GH_ACTION_WORDS.has(word.toLowerCase())),
    }),
  ),
];

const GH_ACTION_WORDS: ReadonlySet<string> = new Set(['merge', 'close', 'delete', 'edit', 'comment', 'create']);

/**
 * Why a command's real head carries destructive flags, or undefined. The git
 * family resolves its subcommand AFTER skipping the global option block
 * (review r2 中-5); an option outside that table makes the whole command
 * unresolvable — which the rememberability gate refuses.
 */
function destructiveCommandReason(words: readonly string[]): string | undefined {
  if (words.length < 2) return undefined;
  const first = (words[0]!.split(/[\\/]/).pop() ?? words[0]!).toLowerCase();
  const second = words[1]!.toLowerCase();
  if (first === 'git') {
    const git = gitSubcommand(words);
    if (git.ambiguous) return 'git command with an option outside the global table';
    if (git.sub === undefined) return undefined;
    switch (git.sub.toLowerCase()) {
      case 'push':
        return gitPushDestructiveReason(git.rest);
      case 'reset':
        return gitResetDestructiveReason(git.rest);
      case 'clean':
        return gitCleanDestructiveReason(git.rest);
      default: {
        const sub = git.sub.toLowerCase();
        for (const rule of DESTRUCTIVE_COMMAND_RULES) {
          if (rule.head[0] === 'git' && rule.head[1] === sub && rule.has(git.rest)) {
            return rule.reason;
          }
        }
        return undefined;
      }
    }
  }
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
  /** Whether the card may offer 「始终允许」 (the project level). */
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
 * c. any segment's head is a WRAPPER word that survived the strip (an
 *    unstripped spelling of `/usr/bin/env …`, review r2 高-1) → neither
 *    level;
 * d. any segment is a destructive two-word command (force push, hard reset,
 *    forced clean, `checkout --`, non-staged `restore`, `stash drop/clear`,
 *    `branch -D`, and the r2 publish/prune/gh classes — see
 *    `DESTRUCTIVE_COMMAND_RULES`) → neither level; plain `git push` /
 *    `git reset` / `git checkout <branch>` stay rememberable;
 * e. the inner text of any balanced `$(…)` / backtick substitution fails
 *    this same gate (`echo $(rm -rf x)`, review r2 低-1) → neither level;
 * f. otherwise both levels may be offered.
 *
 * Purely lexical;认不准一律不给记忆按钮.
 */
export function commandRememberability(command: string): CommandRememberability {
  return rememberabilityOf(command, 0);
}

/** Recursion cap for substitution inner texts (低-1). Beyond it: refuse. */
const MAX_SUBSTITUTION_DEPTH = 3;

function rememberabilityOf(command: string, depth: number): CommandRememberability {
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
    // 高-1: the head itself is a wrapper word that survived the strip — a
    // spelling of `/usr/bin/env …` we failed to unwrap never remembers.
    if (isWrapperWord(base)) {
      return { session: false, project: false, reason: `wrapper word "${base}" is not a command class` };
    }
    const destructive = destructiveCommandReason(head.words);
    if (destructive) {
      return { session: false, project: false, reason: destructive };
    }
  }
  // 低-1: a balanced substitution no longer trips the head parser, so its
  // inner command text passes the same gate itself.
  if (depth < MAX_SUBSTITUTION_DEPTH) {
    for (const segment of splitCommandSegments(trimmed)) {
      for (const inner of commandHead(segment).subs) {
        const innerResult = rememberabilityOf(inner, depth + 1);
        if (!innerResult.session) {
          return {
            session: false,
            project: false,
            reason: `substitution "${inner}" is not rememberable`,
          };
        }
      }
    }
  }
  return { session: true, project: true };
}

// ============================================================
// GRANT LEVEL NORMALIZATION (plan design point a)
// ============================================================

export interface PermissionLevelOptions {
  /** 「始终允许」 from the renderer. Honored only when the card offered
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
