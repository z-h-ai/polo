/**
 * POO-425 (U7, spec rule 11, design point f): when macOS itself refuses
 * access (TCC — the system permission for Desktop/Documents/Downloads, an
 * external volume, or an app's data location is off or was denied), append
 * ONE sentence of context telling the model to explain the refusal to the
 * user in plain language and point at System Settings → Privacy & Security.
 *
 * APPEND-ONLY BY DESIGN: callers never rewrite the tool output, never change
 * exit codes, and never retry — the original error/result stays exactly as
 * the tool produced it and the hint travels alongside it as extra context.
 *
 * Both backends share this module:
 * - Pi (`session-server.ts`) appends to the thrown error message / result
 *   content inside `wrapSingleTool`;
 * - Claude (`claude-agent.ts`) returns it as `additionalContext` from the
 *   internal PostToolUse / PostToolUseFailure hooks (context append only —
 *   `updatedToolOutput`/`updatedMCPToolOutput` are deliberately NOT used).
 *
 * Pure decision logic: platform/home are explicit parameters (never read
 * inside the matcher), so all three platforms are testable on any machine.
 * Anything uncertain — relative paths, unrecognizable literals, unknown
 * locations — is a NON-hit (no hint), matching the repo's「认不准就不命中」
 * posture; this hint is explanatory only and misses are harmless.
 *
 * Review r2 中-2: the trigger surface is narrowed to FAILED outcomes judged
 * against STRUCTURED permission-error shapes (same-line path + phrase, Node/
 * Python errno style, shell `<cmd>: <operand>: <phrase>`), with the path
 * taken from the error text and the command line / tool input only as a
 * fallback. Success output that merely mentions "permission denied", SSH
 * auth failures, and denials on unprotected paths never hint.
 */

import { readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { matchAppDataLocation, type AppDataPlatform } from './app-data-locations.ts';

// ============================================================
// TYPES
// ============================================================

export type SystemPermissionHintPlatform = AppDataPlatform;

export interface SystemPermissionHintContext {
  platform: SystemPermissionHintPlatform;
  /** The user's home directory (absolute). */
  home: string;
  /** Optional realpath of home; candidates entering through it are rewritten to `home`. */
  homeReal?: string;
  /**
   * Optional name of the boot volume among the /Volumes entries. Callers may
   * pin it for determinism; when omitted it is detected once, best-effort.
   */
  startupVolumeName?: string;
}

/** The exact shape Claude SDK hooks may return to inject context (SDK 0.2.123). */
export interface SystemPermissionHookOutput {
  continue: true;
  hookSpecificOutput: {
    hookEventName: 'PostToolUse' | 'PostToolUseFailure';
    additionalContext: string;
  };
}

// ============================================================
// TOOL CLASSIFICATION
// ============================================================

/** Bash-like tools (Pi's lowercase spelling folds into the same key). */
const BASH_TOOL_KEYS: ReadonlySet<string> = new Set(['bash']);

/** File tools that carry a single path argument. Case- and separator-insensitive keys. */
const FILE_TOOL_KEYS: ReadonlySet<string> = new Set([
  'read',
  'write',
  'edit',
  'multiedit',
  'notebookedit',
  'glob',
  'grep',
  'find',
  'ls',
]);

function normalizeToolKey(toolName: string): string {
  return toolName.toLowerCase().replace(/[_-]/g, '');
}

function isCandidateTool(toolName: string): boolean {
  const key = normalizeToolKey(toolName);
  return BASH_TOOL_KEYS.has(key) || FILE_TOOL_KEYS.has(key);
}

// ============================================================
// STRUCTURED PERMISSION-ERROR MATCHING (review r2 中-2)
// ============================================================

/**
 * Cheap prefilter: every accepted shape below contains one of these tokens,
 * so output that has nothing to do with permissions bails out before the
 * per-line scan. A bare token inside a word (`steperm`) passes this gate but
 * never matches a shape — the gate is only a fast reject.
 */
const PERMISSION_ERROR_GATE = /permission denied|operation not permitted|eacces|eperm/i;

/**
 * Lines naming a NON-filesystem refusal never match even when they carry the
 * phrase: SSH auth, sudo prompts, host-key failures. Cloud-service wording
 * (`HTTP 403`, `Forbidden`, `Access Denied`) carries neither the phrase nor a
 * path, so it cannot match any shape below to begin with.
 */
const EXCLUDED_ERROR_LINE_FRAGMENTS: readonly string[] = [
  'permission denied (publickey)',
  'permission denied (password)',
  'authentication failed',
  'host key verification failed',
  'sudo: a password is required',
  'sudo: not in the sudoers file',
  'user is not in the sudoers file',
];

/** The two phrases, never followed by an SSH parenthetical. */
const PHRASE_NO_SSH_SRC =
  '(?:permission denied|operation not permitted)\\b(?!\\s*\\((?:publickey|password))';

/** Absolute-ish spellings: `/…`, `~/…`, `$HOME…`, `${HOME}…`. */
const ABSOLUTEISH_PREFIX_SRC = '(?:~|\\$HOME|\\$\\{HOME\\}|/)';
/** Bare path token: absolute-ish start; stops at whitespace, colons, quotes, shell metachars. */
const BARE_PATH_SRC = ABSOLUTEISH_PREFIX_SRC + '[^\\s:,;\'"`&|;<>(){}\\[\\]]*';
/** Quoted path content starting with an absolute-ish spelling. */
const QUOTED_PATH_SRC =
  '(?:"((?:~|\\$HOME|\\$\\{HOME\\}|/)[^"]*)"|\'((?:~|\\$HOME|\\$\\{HOME\\}|/)[^\']*)\')';
/** Glue allowed between a path and the phrase on one line（少量字符）. */
const GLUE_SRC = '(?:\\s*[\\s:,.]\\s*){1,3}';

// Node errno: `EACCES: permission denied, open '/path'` — with and without
// the `, syscall 'operand'` tail. The quoted operand names the path even when
// it is relative (`open 'x'`), so both spellings block the command fallback.
const NODE_ERRNO_ERROR = /\b(?:EACCES\s*:\s*permission denied|EPERM\s*:\s*operation not permitted)\b/i;
const NODE_ERRNO_PATH =
  /\b(?:EACCES\s*:\s*permission denied|EPERM\s*:\s*operation not permitted)\s*,\s*\w+\s+(["'])([^"']+)\1/i;

// Python errno: `PermissionError: [Errno 1] Operation not permitted: '/path'`.
const PYTHON_ERRNO_ERROR = /\[Errno\s*(?:1|13)\]\s*(?:operation not permitted|permission denied)/i;
const PYTHON_ERRNO_PATH =
  /\[Errno\s*(?:1|13)\]\s*(?:operation not permitted|permission denied)\s*:\s*(["'])([^"']+)\1/i;

/**
 * Shell error line: `<cmd>: <operand>: <phrase>` (rm/cat/ls/mkdir/cp/touch/cd/
 * open …). The operand is matched loosely so unquoted paths with spaces
 * survive (`ls: /Users/u/Documents/项目 资料: Operation not permitted`);
 * whether it names a usable path literal is decided per operand below.
 */
const SHELL_ERROR_COMMANDS: readonly string[] = [
  'cat', 'ls', 'rm', 'cp', 'mv', 'mkdir', 'rmdir', 'touch', 'cd', 'open',
  'head', 'tail', 'stat', 'file', 'chmod', 'chown', 'dd', 'tee',
  'grep', 'find', 'node', 'npm', 'npx', 'python', 'python3', 'pip', 'pip3',
  'sh', 'bash', 'zsh',
];
const SHELL_ERROR_LINE = new RegExp(
  '^\\s*(?:' + SHELL_ERROR_COMMANDS.join('|') + ')\\s*:\\s*("[^"]*"|\'[^\']*\'|[^:\\s][^:]*?)\\s*:\\s*'
    + PHRASE_NO_SSH_SRC + '\\s*\\.?\\s*$',
  'i',
);

// Generic same-line pairing (either order): a path literal and the phrase with
// a little glue between them (`: `, `, open `, `. `, `: `).
const PATH_BEFORE_PHRASE = new RegExp(
  '(?:' + QUOTED_PATH_SRC + '|(' + BARE_PATH_SRC + '))' + GLUE_SRC + PHRASE_NO_SSH_SRC,
  'gi',
);
const PHRASE_BEFORE_PATH = new RegExp(
  PHRASE_NO_SSH_SRC + GLUE_SRC + '(?:\\w+\\s+)?(?:' + QUOTED_PATH_SRC + '|(' + BARE_PATH_SRC + '))',
  'gi',
);

/** Result of scanning one error text for the structured shapes. */
interface StructuredPermissionScan {
  /** At least one line matched an accepted shape. */
  matched: boolean;
  /**
   * The matched lines NAME a path: an absolute-ish literal, or a quoted
   * operand (quoted even when relative — the error is pointing at it). When
   * false, the command line / tool input is the path fallback.
   */
  errorNamesPath: boolean;
  /** Absolute-ish path literals captured from the matched lines, in order. */
  pathLiterals: string[];
}

function isAbsoluteishPathLiteral(raw: string): boolean {
  return /^(?:~|\/|\$HOME|\$\{HOME\})/.test(raw);
}

/** Push a literal only when it is absolute-ish; reports whether it was. */
function pushPathLiteral(literals: string[], raw: string | undefined | null): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed === '' || !isAbsoluteishPathLiteral(trimmed)) return false;
  literals.push(trimmed);
  return true;
}

/** Scan one accepted line for the generic path+phrase pairing (both orders). */
function collectSameLinePairMatches(line: string, scan: StructuredPermissionScan): void {
  for (const pattern of [PATH_BEFORE_PHRASE, PHRASE_BEFORE_PATH]) {
    pattern.lastIndex = 0;
    for (const match of line.matchAll(pattern)) {
      scan.matched = true;
      if (pushPathLiteral(scan.pathLiterals, match[1] ?? match[2] ?? match[3])) {
        scan.errorNamesPath = true;
      }
    }
  }
}

/**
 * Review r2 中-2: permission-class errors are recognized by SHAPE, never by
 * substring — same-line path + phrase, Node errno style, Python errno style,
 * or a shell `<cmd>: <operand>: <phrase>` line. A matched scan always says
 * whether the matched lines name a usable path (`errorNamesPath`).
 */
function matchStructuredPermissionError(errorText: string): StructuredPermissionScan {
  const scan: StructuredPermissionScan = { matched: false, errorNamesPath: false, pathLiterals: [] };
  if (typeof errorText !== 'string' || !PERMISSION_ERROR_GATE.test(errorText)) return scan;

  for (const line of errorText.split('\n')) {
    if (!PERMISSION_ERROR_GATE.test(line)) continue;
    const folded = line.toLowerCase();
    if (EXCLUDED_ERROR_LINE_FRAGMENTS.some((fragment) => folded.includes(fragment))) continue;

    const nodePath = NODE_ERRNO_PATH.exec(line);
    if (nodePath !== null) {
      scan.matched = true;
      scan.errorNamesPath = true;
      pushPathLiteral(scan.pathLiterals, nodePath[2]);
      continue;
    }
    if (NODE_ERRNO_ERROR.test(line)) {
      scan.matched = true;
      continue;
    }

    const pythonPath = PYTHON_ERRNO_PATH.exec(line);
    if (pythonPath !== null) {
      scan.matched = true;
      scan.errorNamesPath = true;
      pushPathLiteral(scan.pathLiterals, pythonPath[2]);
      continue;
    }
    if (PYTHON_ERRNO_ERROR.test(line)) {
      scan.matched = true;
      continue;
    }

    const shell = SHELL_ERROR_LINE.exec(line);
    if (shell !== null) {
      scan.matched = true;
      const operandRaw = shell[1] ?? '';
      const operand = stripSurroundingQuotes(operandRaw);
      if (/^["']/.test(operandRaw)) {
        // A quoted operand names a path even when it is relative (`cat: 'x': …`).
        scan.errorNamesPath = true;
        pushPathLiteral(scan.pathLiterals, operand);
      } else if (pushPathLiteral(scan.pathLiterals, operand)) {
        scan.errorNamesPath = true;
      } else {
        // A non-path operand sentence may still quote absolute literals
        // (`mv: rename /Users/u/Desktop/a.txt to /System/x: …`).
        const inner = extractPathLiterals(operand);
        for (const literal of [...inner.quoted, ...inner.bare]) {
          if (pushPathLiteral(scan.pathLiterals, literal)) scan.errorNamesPath = true;
        }
      }
      continue;
    }

    collectSameLinePairMatches(line, scan);
  }
  return scan;
}

// ============================================================
// PATH LITERALS
// ============================================================

/** Trailing punctuation that error/command text glues onto path literals. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>」』）"'`]+$/;

/**
 * Path-like literals from free text (a bash command line or an error body).
 * Best-effort by design: quoted segments keep spaces/colons, bare tokens stop
 * at whitespace and shell metacharacters. Unrecognizable spellings simply
 * never hit the protected-location check downstream.
 */
function extractPathLiterals(text: string): { quoted: string[]; bare: string[] } {
  const quoted: string[] = [];
  const bare: string[] = [];
  if (typeof text !== 'string' || text === '') return { quoted, bare };

  // Quoted segments: macOS error output and shell commands quote paths
  // containing spaces ('/Users/a/Down loads/x'). Keep the inner content raw.
  for (const m of text.matchAll(/"([^"]+)"|'([^']+)'/g)) {
    const inner = m[1] ?? m[2] ?? '';
    if (inner !== '' && /^\s*(?:~(?:\/|$)|\/|\$HOME|\$\{HOME\})/.test(inner)) quoted.push(inner);
  }

  // Bare tokens (quotes blanked so quoted paths are caught here as well).
  // The class greedily stops at whitespace and shell metacharacters; trailing
  // sentence punctuation is trimmed later by normalizePathLiteral.
  const stripped = text.replace(/['"`]/g, ' ');
  for (const m of stripped.matchAll(/(?:\$HOME|\$\{HOME\}|~|\/)[^\s&|;<>(){}[\],'"`:]+/g)) {
    bare.push(m[0]);
  }
  return { quoted, bare };
}

/**
 * Candidate paths from the bash command line alone, quoted first (spaces
 * survive), then bare tokens. A bare token that is a strict prefix of a
 * quoted candidate is just the space-truncated spelling of that same path
 * (`/Volumes/Macintosh` next to `"/Volumes/Macintosh HD/tmp"`) — 认不准 →
 * drop it. Only a FALLBACK: used when the structured error matched without
 * naming a usable path (review r2 中-2, 报错路径优先).
 */
function commandPathCandidates(command: string | null): string[] {
  if (command === null) return [];
  const fromCommand = extractPathLiterals(command);
  const bare = fromCommand.bare.filter(
    (token) => !fromCommand.quoted.some((q) => q.length > token.length && q.startsWith(token)),
  );
  return [...fromCommand.quoted, ...bare];
}

/** Strip symmetric surrounding quotes (up to two layers) and whitespace. */
function stripSurroundingQuotes(raw: string): string {
  let p = raw.trim();
  for (let i = 0; i < 2; i += 1) {
    if (p.length >= 2 && ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'")))) {
      p = p.slice(1, -1).trim();
    }
  }
  return p;
}

/** Expand `~`, `$HOME`, `${HOME}`; reject anything not absolute afterwards. */
function expandPathLiteral(p: string, home: string): string | null {
  const homeNorm = home.replace(/\/+$/, '') || '/';
  if (p === '~') return homeNorm;
  if (p.startsWith('~/')) return `${homeNorm}/${p.slice(2)}`;
  if (p === '$HOME') return homeNorm;
  if (p.startsWith('$HOME/')) return `${homeNorm}/${p.slice(6)}`;
  if (p === '${HOME}') return homeNorm;
  if (p.startsWith('${HOME}/')) return `${homeNorm}/${p.slice(8)}`;
  // `~user/…` and relative paths: 认不准 → no candidate.
  if (!p.startsWith('/')) return null;
  return p;
}

/** Normalize one literal: quotes → trailing punctuation (optional) → expansion → realpath rewrite. */
function normalizePathLiteral(raw: string, ctx: SystemPermissionHintContext, trimTrailing: boolean): string | null {
  if (typeof raw !== 'string') return null;
  let p = stripSurroundingQuotes(raw);
  if (trimTrailing) {
    p = p.replace(TRAILING_PUNCTUATION, '').trim();
  }
  if (p === '') return null;
  const expanded = expandPathLiteral(p, ctx.home);
  if (expanded === null) return null;
  let normalized = expanded === '/' ? '/' : expanded.replace(/\/+$/, '');

  // Paths entering through the home realpath are rewritten to `home` so both
  // spellings of the same directory hit the same rules.
  if (ctx.homeReal) {
    const realNorm = ctx.homeReal.replace(/\/+$/, '');
    if (realNorm !== '' && realNorm !== '/') {
      if (normalized === realNorm || normalized.startsWith(`${realNorm}/`)) {
        const homeNorm = ctx.home.replace(/\/+$/, '') || '/';
        normalized = `${homeNorm}${normalized.slice(realNorm.length)}`;
      }
    }
  }
  return normalized;
}

/** Path argument of a file tool from its structured input, if any. */
function fileToolInputPath(input: unknown): string | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  const raw = record.file_path ?? record.path ?? record.notebook_path;
  return typeof raw === 'string' ? raw : null;
}

// ============================================================
// PROTECTED LOCATIONS (darwin)
// ============================================================

const PERSONAL_FOLDER_NAMES: readonly string[] = ['Desktop', 'Documents', 'Downloads'];

/**
 * Boot-volume detection among /Volumes entries (same technique as
 * local-access-scope.ts): the entry whose device id equals `/`'s. Cached;
 * failures leave it undefined — every /Volumes/<vol> then counts as external,
 * which only risks one extra explanatory sentence and is harmless.
 */
let startupVolumeNameCache: string | undefined | null = null;
function detectStartupVolumeName(): string | undefined {
  if (startupVolumeNameCache !== null) return startupVolumeNameCache;
  let detected: string | undefined;
  try {
    const rootDev = statSync('/').dev;
    for (const entry of readdirSync('/Volumes')) {
      try {
        if (statSync(`/Volumes/${entry}`).dev === rootDev) {
          detected = entry;
          break;
        }
      } catch {
        // entry vanished between readdir and stat — skip it
      }
    }
  } catch {
    // not macOS or /Volumes unavailable — leave undefined
  }
  startupVolumeNameCache = detected;
  return detected;
}

function isExternalVolumePath(normalized: string, ctx: SystemPermissionHintContext): boolean {
  if (normalized !== '/Volumes' && !normalized.startsWith('/Volumes/')) return false;
  const volumeName = normalized.slice('/Volumes/'.length).split('/')[0];
  if (volumeName === undefined || volumeName === '') return false;
  const bootVolume = ctx.startupVolumeName ?? detectStartupVolumeName();
  // Unknown boot volume → treat every mount as external (fail-open toward the hint).
  if (bootVolume === undefined) return true;
  return volumeName.toLowerCase() !== bootVolume.toLowerCase();
}

function hitsProtectedLocation(normalized: string, ctx: SystemPermissionHintContext): boolean {
  const homeNorm = ctx.home.replace(/\/+$/, '') || '/';
  const fold = ctx.platform === 'linux' ? (s: string) => s : (s: string) => s.toLowerCase();

  // Personal folders under home (the directory itself or anything inside).
  for (const name of PERSONAL_FOLDER_NAMES) {
    const rootCompare = fold(`${homeNorm}/${name}`);
    const candidateCompare = fold(normalized);
    if (candidateCompare === rootCompare || candidateCompare.startsWith(`${rootCompare}/`)) return true;
  }

  if (isExternalVolumePath(normalized, ctx)) return true;

  // 「别的软件的资料」 and the other ask-first locations from the static catalog.
  return matchAppDataLocation(normalized, { platform: ctx.platform, home: ctx.home, homeReal: ctx.homeReal }) !== null;
}

// ============================================================
// PUBLIC: THE HINT
// ============================================================

function formatHint(path: string): string {
  return (
    `macOS did not allow Polo to access "${path}": the system permission for this location is off or was denied. ` +
    'Tell the user in plain language that the system has not let Polo access this location, and that they can allow it ' +
    'in System Settings → Privacy & Security (系统设置 → 隐私与安全性) by finding Polo and turning on the matching switch. ' +
    'Do not retry, do not try another path, and do not work around it.'
  );
}

/**
 * Build the rule-11 hint for one tool outcome, or `null` when it must not be
 * appended. ALL of these must hold: darwin; a known context; bash/file tool;
 * a STRUCTURED permission-class error (review r2 中-2 — same-line path +
 * phrase, Node/Python errno style, or a shell `<cmd>: <operand>: <phrase>`
 * line); and a path that lands in Desktop/Documents/Downloads, an external
 * /Volumes mount, or an app-data catalog location. The path comes from the
 * matched error lines whenever they name one; the command line / tool input
 * is only the fallback for matched errors that name no usable path
 * (`ls: .: …`). A `null` context (homedir unavailable) never hints. Internal
 * errors return `null` (the pipeline must never break over a hint).
 */
export function buildSystemPermissionHint(
  toolName: string,
  input: unknown,
  errorText: string,
  ctx: SystemPermissionHintContext | null,
): string | null {
  try {
    if (ctx === null || ctx.platform !== 'darwin') return null;
    if (!isCandidateTool(toolName)) return null;
    if (typeof errorText !== 'string' || errorText === '') return null;

    const scan = matchStructuredPermissionError(errorText);
    if (!scan.matched) return null;

    const toolKey = normalizeToolKey(toolName);
    const isFileTool = FILE_TOOL_KEYS.has(toolKey);

    // 路径取自报错文本：when the matched error lines name a path, ONLY those
    // literals decide — the command line / tool input is not consulted, so a
    // denial elsewhere (`cp … /usr/local/...`, npm on /usr/local, ssh auth)
    // can't be blamed on a protected path that merely appears in the command.
    let candidates: string[];
    if (scan.errorNamesPath) {
      candidates = scan.pathLiterals;
    } else if (isFileTool) {
      // Fallback only: a matched error that names NO path relies on the file
      // tool's structured input; with no input path it is a non-hit (认不准).
      const rawPath = fileToolInputPath(input);
      candidates = rawPath !== null ? [rawPath] : [];
    } else {
      // bash: the error matched but named no usable path (`ls: .: …`) — the
      // command line's literals decide.
      let command: string | null = null;
      if (input && typeof input === 'object' && !Array.isArray(input)) {
        const rawCommand = (input as Record<string, unknown>).command;
        if (typeof rawCommand === 'string') command = rawCommand;
      }
      candidates = commandPathCandidates(command);
    }

    for (const raw of candidates) {
      const normalized = normalizePathLiteral(raw, ctx, true);
      if (normalized !== null && hitsProtectedLocation(normalized, ctx)) {
        return formatHint(normalized);
      }
    }
    return null;
  } catch {
    return null;
  }
}

// ============================================================
// PUBLIC: DEFAULT CONTEXT + CLAUDE HOOK OUTPUT
// ============================================================

let defaultHintContext: SystemPermissionHintContext | null = null;
let defaultHintContextResolved = false;

/**
 * The real-process context (platform, home, home realpath), computed once.
 * Backends use this when they have no injected context. Review r2 低-10:
 * `homedir()` etc. throwing (broken env, permissions) yields `null` — no
 * hint, and the hook never throws. The `null` result is cached too.
 */
export function defaultSystemPermissionHintContext(): SystemPermissionHintContext | null {
  if (!defaultHintContextResolved) {
    defaultHintContextResolved = true;
    try {
      const home = homedir();
      let homeReal: string | undefined;
      try {
        homeReal = realpathSync(home);
      } catch {
        homeReal = undefined;
      }
      defaultHintContext = {
        platform: process.platform as SystemPermissionHintPlatform,
        home,
        homeReal,
      };
    } catch {
      defaultHintContext = null;
    }
  }
  return defaultHintContext;
}

function toolOutcomeAsText(outcome: unknown): string {
  if (typeof outcome === 'string') return outcome;
  if (outcome === null || outcome === undefined) return '';
  try {
    return JSON.stringify(outcome);
  } catch {
    return String(outcome);
  }
}

/**
 * Output that OPENS with an error marker — an errno code (`EACCES: …`), an
 * `…Error:` class, a Python traceback header, or a shell `cmd: … ` prefix.
 * Review r2 中-2: a bare-string PostToolUse response is the whole output with
 * no stdout/stderr split, so it is judged only when it opens like a failure
 * (宁可漏触发); anything else is not judged at all.
 */
const ERROR_OUTPUT_START =
  /^(?:E[A-Z0-9]+\s*:|(?:[A-Za-z]+\.)?[A-Za-z]+Error\s*:|[A-Za-z]+Exception\s*:|Traceback\s*\(|[A-Za-z0-9_.+-]{1,40}\s*:\s)/;

/**
 * Review r2 中-2: Claude's PostToolUse `tool_response` carries BOTH output
 * streams (Bash: `{ stdout, stderr, … }`) — only a failure signal is judged,
 * and only its stderr part; stdout is never scanned. Objects without a
 * stderr field (file-tool/Grep results, MCP payloads) carry no trustworthy
 * failure signal → no judgment. A string response is judged only when it
 * opens with an error marker. Returns `null` when the response must not be
 * judged.
 */
function claudePostToolUseErrorText(toolResponse: unknown): string | null {
  if (typeof toolResponse === 'string') {
    const trimmed = toolResponse.trim();
    if (trimmed === '' || !ERROR_OUTPUT_START.test(trimmed)) return null;
    return toolResponse;
  }
  if (toolResponse !== null && typeof toolResponse === 'object' && !Array.isArray(toolResponse)) {
    const stderr = (toolResponse as Record<string, unknown>).stderr;
    if (typeof stderr !== 'string' || stderr.trim() === '') return null;
    return stderr;
  }
  return null;
}

/**
 * Rule-11 hook output for the Claude backend, extracted so it can be unit
 * tested without the SDK. Hit → `{ continue: true, hookSpecificOutput:
 * { hookEventName, additionalContext } }` (SDK 0.2.123 legal fields —
 * context append only; `updatedToolOutput`/`updatedMCPToolOutput` are never
 * set). Miss → `null` (caller lets the hook pass through untouched).
 *
 * Review r2 中-2: PostToolUse judges only a FAILURE signal (the stderr half
 * of a Bash-shaped response, or a string that opens with an error marker);
 * PostToolUseFailure judges the error string as-is. A null default context
 * (homedir unavailable) yields null — the hook never throws.
 */
export function buildSystemPermissionHookOutput(
  toolName: string,
  toolInput: unknown,
  toolResponseOrError: unknown,
  hookEventName: 'PostToolUse' | 'PostToolUseFailure' = 'PostToolUse',
  ctx?: SystemPermissionHintContext,
): SystemPermissionHookOutput | null {
  const errorText = hookEventName === 'PostToolUseFailure'
    ? toolOutcomeAsText(toolResponseOrError)
    : claudePostToolUseErrorText(toolResponseOrError);
  if (errorText === null || errorText === '') return null;
  const hint = buildSystemPermissionHint(
    toolName,
    toolInput,
    errorText,
    ctx ?? defaultSystemPermissionHintContext(),
  );
  if (!hint) return null;
  return {
    continue: true,
    hookSpecificOutput: { hookEventName, additionalContext: hint },
  };
}
