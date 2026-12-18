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
// ERROR TEXT
// ============================================================

const PERMISSION_ERROR_MARKERS: readonly string[] = [
  'eacces',
  'eperm',
  'permission denied',
  'operation not permitted',
];

function looksLikeSystemPermissionError(errorText: string): boolean {
  const folded = errorText.toLowerCase();
  return PERMISSION_ERROR_MARKERS.some((marker) => folded.includes(marker));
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
 * Candidate paths for a bash outcome, best-first: quoted literals (spaces
 * survive) from the error text then the command line, then bare tokens. A
 * bare token that is a strict prefix of a quoted candidate is just the
 * space-truncated spelling of that same path (`/Volumes/Macintosh` next to
 * `"/Volumes/Macintosh HD/tmp"`) — 认不准 → drop it.
 */
function bashPathCandidates(errorText: string, command: string | null): string[] {
  const fromError = extractPathLiterals(errorText);
  const fromCommand = command !== null ? extractPathLiterals(command) : { quoted: [], bare: [] };
  const allQuoted = [...fromError.quoted, ...fromCommand.quoted];
  const bare = [...fromError.bare, ...fromCommand.bare].filter(
    (token) => !allQuoted.some((q) => q.length > token.length && q.startsWith(token)),
  );
  return [...allQuoted, ...bare];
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
 * appended. ALL of these must hold: darwin; bash/file tool; permission-class
 * error text; and a path that lands in Desktop/Documents/Downloads, an
 * external /Volumes mount, or an app-data catalog location. Internal errors
 * return `null` (the pipeline must never break over a hint).
 */
export function buildSystemPermissionHint(
  toolName: string,
  input: unknown,
  errorText: string,
  ctx: SystemPermissionHintContext,
): string | null {
  try {
    if (ctx.platform !== 'darwin') return null;
    if (!isCandidateTool(toolName)) return null;
    if (typeof errorText !== 'string' || errorText === '') return null;
    if (!looksLikeSystemPermissionError(errorText)) return null;

    const toolKey = normalizeToolKey(toolName);
    const isFileTool = FILE_TOOL_KEYS.has(toolKey);

    const candidates: string[] = [];
    if (isFileTool) {
      // Structured input only: a file tool whose input carries no path is a
      // non-hit (认不准), even if the error text quotes one.
      const rawPath = fileToolInputPath(input);
      if (rawPath !== null) candidates.push(rawPath);
    } else {
      // bash: the error text quotes what actually failed; the command line is
      // the fallback. Quoted literals win over bare tokens (they survive
      // spaces); both sources are scanned.
      let command: string | null = null;
      if (input && typeof input === 'object' && !Array.isArray(input)) {
        const rawCommand = (input as Record<string, unknown>).command;
        if (typeof rawCommand === 'string') command = rawCommand;
      }
      candidates.push(...bashPathCandidates(errorText, command));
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

/**
 * The real-process context (platform, home, home realpath), computed once.
 * Backends use this when they have no injected context.
 */
export function defaultSystemPermissionHintContext(): SystemPermissionHintContext {
  if (defaultHintContext === null) {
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
 * Rule-11 hook output for the Claude backend, extracted so it can be unit
 * tested without the SDK. Hit → `{ continue: true, hookSpecificOutput:
 * { hookEventName, additionalContext } }` (SDK 0.2.123 legal fields —
 * context append only; `updatedToolOutput`/`updatedMCPToolOutput` are never
 * set). Miss → `null` (caller lets the hook pass through untouched).
 */
export function buildSystemPermissionHookOutput(
  toolName: string,
  toolInput: unknown,
  toolResponseOrError: unknown,
  hookEventName: 'PostToolUse' | 'PostToolUseFailure' = 'PostToolUse',
  ctx?: SystemPermissionHintContext,
): SystemPermissionHookOutput | null {
  const hint = buildSystemPermissionHint(
    toolName,
    toolInput,
    toolOutcomeAsText(toolResponseOrError),
    ctx ?? defaultSystemPermissionHintContext(),
  );
  if (!hint) return null;
  return {
    continue: true,
    hookSpecificOutput: { hookEventName, additionalContext: hint },
  };
}
