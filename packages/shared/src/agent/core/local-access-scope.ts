/**
 * Local File Access Scope Guard (POO-365)
 *
 * Pure lexical classifier that decides whether a tool call touches locations
 * outside the session's own territory:
 *
 * - `own-territory`    — session dir, workspace dir, ~/.polo-ai, the session's
 *                        own project dir under ~/Polo/项目文件, user-selected
 *                        working directory, attachments, user-designated paths
 * - `personal-folders` — Desktop / Documents / Downloads and non-startup
 *                        /Volumes mounts → confirm card on first access,
 *                        but ONLY in ask mode with a user present (POO-412);
 *                        in the other modes an attended session passes
 *                        through without a card, and unattended sessions
 *                        are denied by the agent (the classifier itself
 *                        stays mode-agnostic)
 * - `app-data`         — other apps' containers & cloud drives (macOS only)
 *                        → silent block
 * - `other-project-files` — ~/Polo/项目文件 outside the session's own project
 *                        → silent block
 * - `allowed`          — everything else (~/project, /usr/local, ~/Library/Developer …)
 *
 * Also detects blanket scans (recursive traversal rooted at home, home
 * parents, ~/Library, app data, the project-files root or the startup
 * volume; recursive copy/archive from home; bare `mdfind`) and blocks them.
 *
 * Classification is purely lexical (rule 05): no existence checks, no
 * realpath resolution — except for the home directory itself, which is
 * recognized in both its homedir() and realpath spellings. Comparisons are
 * case-insensitive on macOS and Windows.
 *
 * Design contract: the guard must never break the tool pipeline. Any
 * unexpected internal error results in `allow` plus a debug log (fail-open).
 */

/// <reference path="../bash-parser.d.ts" />
import bashParser from 'bash-parser';
import { homedir } from 'node:os';
import { realpathSync, readdirSync, statSync } from 'node:fs';
import { debug } from '../../utils/debug.ts';

// ============================================================
// CONSTANTS
// ============================================================

/** Root of all local project files on disk: <root>/<space>/<project>/ */
export const LOCAL_PROJECT_FILES_ROOT = '~/Polo/项目文件';

/** Polo's own config/state directory (own territory). */
export const POLO_AI_DIR = '~/.polo-ai';

/** Cap for per-session explicitly designated paths. */
export const MAX_DESIGNATED_PATHS = 200;

const PERSONAL_FOLDER_NAMES = ['Desktop', 'Documents', 'Downloads'] as const;

/** Other apps' data & cloud drive containers (macOS only, rule 02). */
const APP_DATA_LIBRARY_SUFFIXES = [
  'Library/Containers',
  'Library/Group Containers',
  'Library/CloudStorage',
  'Library/Mobile Documents',
  'Library/Mail',
  'Library/Messages',
  'Library/Safari',
  'Library/Cookies',
  'Library/Keychains',
  'Library/Calendars',
  'Library/Application Support/AddressBook',
] as const;

/**
 * Guidance text returned to the model (POO-412: wording kept in sync with
 * the system prompt — no "Polo asks the user once" promise; tests assert
 * `blanketScan` and `unattended` verbatim).
 */
export const LOCAL_ACCESS_GUIDANCE = {
  blanketScan:
    'Blocked by Polo: this command would search the whole home directory ' +
    '(or a whole-disk or app-data location). Do not retry with another broad path. ' +
    "Look inside the session folder, the attached files, the working directory and the project's own files first. " +
    'If the file is probably a personal document, search ONE of ~/Desktop, ~/Documents or ~/Downloads. ' +
    'Otherwise ask the user where the file is.',
  appData: (path: string, operand?: string) =>
    `Blocked by Polo: "${path}" belongs to another app or a cloud drive container. ` +
    'Polo only reads it when the user explicitly provides it. Do not work around this. ' +
    'If you need it, ask the user to attach the folder or paste its full path.' +
    // POO-375: the RAW operand that triggered the block — a relative bare
    // word resolves against the session bases into a path the model never
    // wrote; showing the original token keeps the guidance debuggable.
    (operand ? ` (triggered by operand: '${operand}')` : ''),
  otherProject: (path: string, operand?: string) =>
    `Blocked by Polo: "${path}" belongs to another space or project. ` +
    "Use that project's own tools instead. Do not work around this." +
    // POO-375: the RAW operand that triggered the block (see appData).
    (operand ? ` (triggered by operand: '${operand}')` : ''),
  // POO-365 unit 2: the two deny outcomes of the confirm card (rules 07, 11).
  // Both are agent-side decisions (user clicked Deny, or the session is
  // unattended) — the classifier never produces them itself, so they ride on
  // the same guidance object to keep every model-facing string in one place.
  denied: (folder: string) =>
    `User denied access to ${folder}. Do not access it again in this conversation. ` +
    'Continue with what you have, or ask the user for the file.',
  unattended: (folders: string) =>
    `Unattended session: access to ${folders} needs the user's approval and nobody can answer. ` +
    'Do not retry. Continue without these files. Tell the user how to allow it: put the full path in the automation prompt, or set the workspace\'s default working directory.',
} as const;

/** Commands whose arguments are text, never path operands (rule 04). */
const TEXT_ONLY_COMMANDS = new Set(['echo', 'printf', 'true', 'false', 'pwd', 'export', 'set', 'unset', 'alias']);

/** Value flags whose value is commit-/message-style text, never a path (rule 04). */
const MESSAGE_VALUE_FLAGS = new Set(['-m', '--message']);

/** Command name prefixes that just wrap the real command (rule 04). */
const SIMPLE_WRAPPERS = new Set(['sudo', 'env', 'command', 'exec', 'nohup', 'time', 'nice', 'caffeinate', 'stdbuf']);

/** Wrapper flags that consume a value (not a path operand). */
const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  sudo: new Set(['u', 'g', 'p', 'C', 'r', 't', 'T', 'D']),
  env: new Set(['u', 'S', 'w']),
  nice: new Set(['n']),
  caffeinate: new Set(['t', 'w']),
  stdbuf: new Set(['i', 'o', 'e']),
  time: new Set<string>(),
  command: new Set<string>(),
  exec: new Set<string>(),
  nohup: new Set<string>(),
};

/** Shell/eval wrappers whose `-c` string is re-parsed as a command. */
const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'eval']);

const MAX_PARSE_DEPTH = 8;

// ============================================================
// TYPES
// ============================================================

export type AccessAction = 'allow' | 'block' | 'confirm';

/**
 * Scope of a single path:
 * - own-territory / personal-folders / app-data / other-project-files / allowed
 */
export type LocalAccessScope =
  | 'own-territory'
  | 'personal-folders'
  | 'app-data'
  | 'other-project-files'
  | 'allowed';

/** Classification result for a tool call (rule 07 / design point 7). */
export interface LocalAccessResult {
  action: AccessAction;
  /** Display paths of personal folders involved (for the confirm card). */
  folders?: string[];
  /** English guidance text for blocks. */
  reason?: string;
  /** Raw path values that were classified. */
  targets?: string[];
}

/**
 * Session context supplied by the pipeline (POO-365 unit 2).
 * All fields optional — classification still works with an empty context.
 */
export interface LocalAccessScopeContext {
  /** Session directory (own territory). */
  sessionDir?: string;
  /** Workspace directory (own territory). */
  workspaceDir?: string;
  /** The session's OWN project dir under ~/Polo/项目文件 (own territory). */
  projectLocalDir?: string;
  /** User-selected working directory (own territory). */
  workingDirectory?: string;
  /** Attachment locations (own territory). */
  attachmentPaths?: readonly string[];
  /** Resolved target of the session's last `cd` (rule 04). */
  lastCdTarget?: string;
  /** Startup volume name override (e.g. "Macintosh HD"); auto-detected if absent. */
  startupVolumeName?: string;
  /** Explicitly user-designated paths (rule 01) — store or plain list. */
  designatedPaths?: DesignatedPathStore | readonly string[];
  /** Personal folders remembered for this session (rule 08) — store or plain list. */
  rememberedFolders?: RememberedFolderStore | readonly string[];
  /** Debug sink. */
  onDebug?: (message: string) => void;
}

/** Store of explicitly designated paths for one session (rule 01). */
export interface DesignatedPathStore {
  /** Whether `path` (raw or normalized) is within a designated path. */
  has(path: string): boolean;
}

/** Store of personal folders remembered for one session (rule 08). */
export interface RememberedFolderStore {
  /** Whether the folder (display key like `~/Downloads`) is remembered. */
  has(folderKey: string): boolean;
}

// Internal classification of one target.
interface InternalTarget {
  raw: string;
  /** Expanded path used in reason text. */
  display: string;
  kind: 'blanket' | 'app-data' | 'other-project' | 'personal' | 'allowed';
  folders?: string[];
}

// ============================================================
// PATH NORMALIZATION (design point 1 — purely lexical)
// ============================================================

const CASE_INSENSITIVE_PLATFORM = process.platform === 'darwin' || process.platform === 'win32';

/** Fold a path for comparison (case-insensitive on macOS/Windows, rule 05). */
function foldPath(p: string): string {
  return CASE_INSENSITIVE_PLATFORM ? p.toLowerCase() : p;
}

function foldEqual(a: string, b: string): boolean {
  return foldPath(a) === foldPath(b);
}

/** True for a normalized absolute path (`/…` or `C:/…`). */
function isAbsoluteLike(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:\//.test(p);
}

function stripSurroundingQuotes(token: string): string {
  const t = token.trim();
  if (t.length >= 2) {
    const first = t[0];
    const last = t[t.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === '`' && last === '`')) {
      return t.slice(1, -1).trim();
    }
  }
  return t;
}

function expandHomeVariables(p: string): string {
  let home = '';
  let user = '';
  try {
    home = homedir();
  } catch {
    home = '';
  }
  if (home) {
    const segs = home.split('/');
    user = segs[segs.length - 1] || '';
  }
  let out = p;
  if (home) {
    // %USERPROFILE% — full Windows home
    out = out.replace(/%USERPROFILE%(?![A-Za-z0-9_])/gi, home);
    out = out.replace(/\$\{HOME\}/g, home);
    out = out.replace(/\$HOME(?![A-Za-z0-9_])/g, home);
  }
  if (user) {
    out = out.replace(/\$\{USER\}/g, user);
    out = out.replace(/\$USER(?![A-Za-z0-9_])/g, user);
  }
  return out;
}

function expandTilde(p: string): string {
  if (p === '~') {
    try {
      return homedir();
    } catch {
      return p;
    }
  }
  if (p.startsWith('~/')) {
    try {
      return homedir() + p.slice(1);
    } catch {
      return p;
    }
  }
  return p;
}

/** Collapse `.`/`..` segments and duplicate slashes, lexically. */
function collapsePathSegments(p: string): string {
  const driveMatch = /^([A-Za-z]:)\//.exec(p);
  const drive = driveMatch ? driveMatch[1] + '/' : '';
  const body = drive ? p.slice(drive.length) : p;
  const absolute = body.startsWith('/');
  const segments = body.split('/').filter((s) => s.length > 0);
  const out: string[] = [];
  for (const seg of segments) {
    if (seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') {
        out.pop();
      } else if (!absolute && !drive) {
        out.push('..');
      }
      continue;
    }
    out.push(seg);
  }
  return drive + (absolute ? '/' : '') + out.join('/');
}

function stripTrailingPunctuation(p: string): string {
  // Never touch `.` / `..` navigation segments — they are not punctuation.
  if (p === '.' || p === '..' || p.endsWith('/.') || p.endsWith('/..')) return p;
  const stripped = p.replace(/[.,;:!?)\]}'"]+$/, '');
  if (!stripped) {
    // Never reduce a real path to nothing
    return p === '/' ? p : '';
  }
  return stripped;
}

/**
 * Normalize a raw path token for classification (purely lexical, rule 05):
 * expand `~`, `$HOME`, `${HOME}`, `$USER`, `${USER}`, `%USERPROFILE%`;
 * strip quotes and trailing punctuation; collapse `.`/`..`; unify slashes.
 * Case is preserved — comparisons use `foldPath`.
 */
export function normalizeAccessPath(raw: string): string {
  if (!raw) return '';
  let p = stripSurroundingQuotes(String(raw).trim());
  if (!p) return '';
  p = p.replace(/\\/g, '/');
  p = expandHomeVariables(p);
  p = expandTilde(p);
  if (!p) return '';
  p = collapsePathSegments(p);
  p = stripTrailingPunctuation(p);
  return p;
}

/**
 * Whether `child` equals `ancestor` or lives underneath it.
 * Both inputs should be normalized; comparison is platform-folded.
 */
export function isLocalPathWithin(child: string, ancestor: string): boolean {
  if (!child || !ancestor) return false;
  const c = foldPath(child);
  const a = foldPath(ancestor);
  if (a === '/') return c.startsWith('/');
  return c === a || c.startsWith(a + '/');
}

function lexJoin(base: string, rel: string): string {
  const b = base.endsWith('/') ? base.slice(0, -1) : base;
  return normalizeAccessPath(`${b}/${rel}`);
}

// ============================================================
// HOME / STARTUP VOLUME / SCOPE ROOTS
// ============================================================

let homeRootsCache: string[] | undefined;

/**
 * Home directory in both spellings (rule 05): homedir() and its realpath.
 * realpath is used ONLY for the home directory itself.
 */
function homeRoots(): string[] {
  if (homeRootsCache) return homeRootsCache;
  const roots = new Set<string>();
  try {
    const h = normalizeAccessPath(homedir());
    if (h && h !== '/') roots.add(h);
  } catch {
    /* ignore */
  }
  try {
    const rp = normalizeAccessPath(realpathSync(homedir()));
    if (rp && rp !== '/') roots.add(rp);
  } catch {
    /* ignore */
  }
  homeRootsCache = [...roots];
  return homeRootsCache;
}

let startupVolumeNameCache: string | undefined | null = null;
let volumeNamesCache: string[] | null = null;

function getStartupVolumeName(ctx?: LocalAccessScopeContext): string | undefined {
  if (ctx?.startupVolumeName) return ctx.startupVolumeName;
  if (startupVolumeNameCache !== null) return startupVolumeNameCache;
  startupVolumeNameCache = detectStartupVolumeName();
  return startupVolumeNameCache;
}

/**
 * Identify the startup volume among /Volumes entries. The startup volume is
 * the one whose mount carries the same st_dev as `/`. This is a metadata-only
 * probe of volume mount points (never of protected content).
 */
function detectStartupVolumeName(): string | undefined {
  try {
    const rootDev = statSync('/').dev;
    for (const entry of readdirSync('/Volumes')) {
      try {
        if (statSync(`/Volumes/${entry}`).dev === rootDev) return entry;
      } catch {
        /* skip unreadable mount point */
      }
    }
  } catch {
    /* not macOS or /Volumes unavailable */
  }
  return undefined;
}

function knownVolumeNames(): string[] {
  if (volumeNamesCache) return volumeNamesCache;
  try {
    volumeNamesCache = readdirSync('/Volumes');
  } catch {
    volumeNamesCache = [];
  }
  return volumeNamesCache;
}

/**
 * Unfold synthetic spellings onto their real root:
 * - `/Volumes/<startup volume>/…` → `/…` (startup volume is treated like `/`)
 * - `/System/Volumes/Data/…` → `/…` (the Data-volume spelling of the root,
 *   which is how home directories appear in TCC contexts)
 */
function unfoldStartupVolume(p: string, ctx?: LocalAccessScopeContext): string {
  let out = p;
  const sv = getStartupVolumeName(ctx);
  if (sv) {
    const prefix = `/Volumes/${sv}`;
    const prefixFolded = foldPath(prefix);
    if (foldPath(out) === prefixFolded) return '/';
    if (foldPath(out).startsWith(prefixFolded + '/')) {
      out = `/${out.slice(prefix.length + 1)}`;
    }
  }
  const dataPrefix = '/System/Volumes/Data';
  const dataFolded = foldPath(dataPrefix);
  if (foldPath(out) === dataFolded) return '/';
  if (foldPath(out).startsWith(dataFolded + '/')) {
    return `/${out.slice(dataPrefix.length + 1)}`;
  }
  return out;
}

function isStartupVolumeRoot(p: string, ctx?: LocalAccessScopeContext): boolean {
  if (p === '/') return true;
  const sv = getStartupVolumeName(ctx);
  return sv !== undefined && foldEqual(p, `/Volumes/${sv}`);
}

let appDataRootsCache: string[] | undefined;

function appDataRoots(): string[] {
  if (appDataRootsCache) return appDataRootsCache;
  const roots: string[] = [];
  if (process.platform === 'darwin') {
    for (const h of homeRoots()) {
      for (const suffix of APP_DATA_LIBRARY_SUFFIXES) {
        roots.push(`${h}/${suffix}`);
      }
    }
  }
  appDataRootsCache = roots;
  return roots;
}

interface PersonalFolderRoot {
  root: string;
  display: string;
}

let personalFolderRootsCache: PersonalFolderRoot[] | undefined;

function personalFolderRoots(): PersonalFolderRoot[] {
  if (personalFolderRootsCache) return personalFolderRootsCache;
  const seen = new Set<string>();
  const out: PersonalFolderRoot[] = [];
  for (const h of homeRoots()) {
    for (const name of PERSONAL_FOLDER_NAMES) {
      const root = `${h}/${name}`;
      const key = foldPath(root);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ root, display: `~/${name}` });
    }
  }
  personalFolderRootsCache = out;
  return out;
}

let projectFilesRootsCache: string[] | undefined;

function stripTildePrefix(p: string): string {
  return p.replace(/^~\/?/, '');
}

function projectFilesRoots(): string[] {
  if (projectFilesRootsCache) return projectFilesRootsCache;
  projectFilesRootsCache = homeRoots().map((h) => lexJoin(h, stripTildePrefix(LOCAL_PROJECT_FILES_ROOT)));
  return projectFilesRootsCache;
}

let poloAiRootsCache: string[] | undefined;

function poloAiRoots(): string[] {
  if (poloAiRootsCache) return poloAiRootsCache;
  poloAiRootsCache = homeRoots().map((h) => lexJoin(h, stripTildePrefix(POLO_AI_DIR)));
  return poloAiRootsCache;
}

function isUnderAnyHome(p: string): boolean {
  return homeRoots().some((h) => isLocalPathWithin(p, h));
}

// ============================================================
// SESSION STORES (design point 7 / rules 01, 08)
// ============================================================

/**
 * Per-session set of explicitly user-designated paths (rule 01).
 * Plain in-memory store; persistence is wired in a later unit.
 */
export class DesignationStore implements DesignatedPathStore {
  private roots: string[] = [];
  private foldedKeys = new Set<string>();

  /** Add a path (raw or normalized). Returns false when the cap is reached. */
  add(rawPath: string): boolean {
    const norm = normalizeAccessPath(rawPath);
    if (!norm || !isAbsoluteLike(norm) || norm === '/') return false;
    const key = foldPath(norm);
    if (this.foldedKeys.has(key)) return true;
    if (this.roots.length >= MAX_DESIGNATED_PATHS) return false;
    this.roots.push(norm);
    this.foldedKeys.add(key);
    return true;
  }

  /** All designated roots, normalized. */
  list(): string[] {
    return [...this.roots];
  }

  get size(): number {
    return this.roots.length;
  }

  /** Whether `path` (raw or normalized) is within any designated root. */
  has(path: string): boolean {
    const norm = normalizeAccessPath(path);
    if (!norm) return false;
    return this.roots.some((root) => isLocalPathWithin(norm, root));
  }

  clear(): void {
    this.roots = [];
    this.foldedKeys.clear();
  }
}

/**
 * Per-session memory of confirmed personal folders (rule 08).
 * Keyed by folder display path (e.g. `~/Downloads`, `/Volumes/Backup`).
 */
export class FolderMemory implements RememberedFolderStore {
  private keys = new Set<string>();

  private static keyOf(folderKey: string): string {
    const norm = normalizeAccessPath(folderKey);
    return foldPath(norm || folderKey);
  }

  add(folderKey: string): void {
    if (!folderKey) return;
    this.keys.add(FolderMemory.keyOf(folderKey));
  }

  has(folderKey: string): boolean {
    if (!folderKey) return false;
    return this.keys.has(FolderMemory.keyOf(folderKey));
  }

  clear(): void {
    this.keys.clear();
  }
}

// ============================================================
// SCOPE CLASSIFICATION (design point 3)
// ============================================================

function storeHasDesignation(p: string, ctx?: LocalAccessScopeContext): boolean {
  const store = ctx?.designatedPaths;
  if (!store) return false;
  if (typeof (store as DesignatedPathStore).has === 'function') {
    return (store as DesignatedPathStore).has(p);
  }
  const list = store as readonly string[];
  return list.some((root) => {
    const norm = normalizeAccessPath(root);
    return norm ? isLocalPathWithin(p, norm) : false;
  });
}

function storeHasRememberedFolder(folderKey: string, ctx?: LocalAccessScopeContext): boolean {
  const store = ctx?.rememberedFolders;
  if (!store) return false;
  if (typeof (store as RememberedFolderStore).has === 'function') {
    return (store as RememberedFolderStore).has(folderKey);
  }
  const list = store as readonly string[];
  const want = foldPath(normalizeAccessPath(folderKey) || folderKey);
  return list.some((f) => foldPath(normalizeAccessPath(f) || f) === want);
}

/** Own territory per the 圈层 table (session dir, workspace, ~/.polo-ai, own project dir, working dir, attachments). */
function isOwnTerritory(p: string, ctx?: LocalAccessScopeContext): boolean {
  const roots: string[] = [...poloAiRoots()];
  const single = [ctx?.sessionDir, ctx?.workspaceDir, ctx?.projectLocalDir, ctx?.workingDirectory];
  for (const s of single) {
    if (s) {
      const norm = normalizeAccessPath(s);
      if (norm && isAbsoluteLike(norm)) roots.push(norm);
    }
  }
  for (const a of ctx?.attachmentPaths ?? []) {
    const norm = normalizeAccessPath(a);
    if (norm && isAbsoluteLike(norm)) roots.push(norm);
  }
  return roots.some((root) => isLocalPathWithin(p, root));
}

function matchAppData(p: string): boolean {
  return appDataRoots().some((root) => isLocalPathWithin(p, root));
}

function matchOtherProjectFiles(p: string, ctx?: LocalAccessScopeContext): boolean {
  // The session's own project dir is own territory (checked earlier).
  return projectFilesRoots().some((root) => isLocalPathWithin(p, root));
}

function matchPersonalFolder(p: string, ctx?: LocalAccessScopeContext): string | null {
  for (const { root, display } of personalFolderRoots()) {
    if (isLocalPathWithin(p, root)) return display;
  }
  // Removable / network volumes under /Volumes (startup volume excluded —
  // it is unfolded to `/` before this check).
  const f = foldPath(p);
  if (f.startsWith('/volumes/')) {
    const segs = p.split('/');
    const name = segs[2];
    if (name) {
      const sv = getStartupVolumeName(ctx);
      if (sv === undefined || !foldEqual(name, sv)) return `/Volumes/${name}`;
    }
  }
  return null;
}

/**
 * Classify one normalized base path into a scope (rule order, design point 3):
 * designation → own territory → app-data → other-project-files → personal → allowed.
 */
function classifyScope(base: string, ctx?: LocalAccessScopeContext): { scope: LocalAccessScope; folder?: string } {
  const p = unfoldStartupVolume(base, ctx);
  if (!p || !isAbsoluteLike(p)) return { scope: 'allowed' };
  if (storeHasDesignation(p, ctx)) return { scope: 'own-territory' };
  if (isOwnTerritory(p, ctx)) return { scope: 'own-territory' };
  if (matchAppData(p)) return { scope: 'app-data' };
  if (matchOtherProjectFiles(p, ctx)) return { scope: 'other-project-files' };
  const folder = matchPersonalFolder(p, ctx);
  if (folder) return { scope: 'personal-folders', folder };
  return { scope: 'allowed' };
}

/** Rule 02: locations whose recursive traversal is a blanket scan. */
function isBlanketScanRoot(base: string, ctx?: LocalAccessScopeContext): boolean {
  const p = unfoldStartupVolume(base, ctx);
  if (!p) return false;
  for (const h of homeRoots()) {
    // home itself and all its ancestors (/Users, /, /System/Volumes/Data/Users/…)
    if (isLocalPathWithin(h, p)) return true;
    if (foldEqual(p, lexJoin(h, 'Library'))) return true;
    // any location inside other apps' data / cloud containers
    for (const ad of appDataRoots()) {
      if (isLocalPathWithin(p, ad)) return true;
    }
  }
  for (const root of projectFilesRoots()) {
    if (isLocalPathWithin(p, root) || isLocalPathWithin(root, p)) return true;
  }
  if (isStartupVolumeRoot(p, ctx)) return true;
  return false;
}

// ============================================================
// GLOB HELPERS
// ============================================================

function hasGlobSegment(p: string): boolean {
  return p.split('/').some((seg) => seg.includes('*') || seg.includes('?'));
}

/** Path up to (not including) the first segment containing a glob character. */
function globBase(p: string): string {
  const segs = p.split('/');
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i] ?? '';
    if (seg.includes('*') || seg.includes('?')) {
      const base = segs.slice(0, i).join('/');
      return base || '/';
    }
  }
  return p;
}

function firstGlobSegment(p: string): string {
  return p.split('/').find((seg) => seg.includes('*') || seg.includes('?')) ?? '';
}

/**
 * Whether a glob pattern could match a directory name (prefix match).
 * Conservative: `*` and `?` wildcard, literal chars compared case-folded.
 */
function globCouldMatchDir(pattern: string, name: string): boolean {
  const p = foldPath(pattern);
  const n = foldPath(name);
  // match p against any prefix of n
  const match = (pi: number, ni: number): boolean => {
    if (pi >= p.length) return true; // pattern exhausted → prefix matched
    const pc = p[pi];
    if (pc === '*') {
      for (let k = ni; k <= n.length; k++) {
        if (match(pi + 1, k)) return true;
      }
      return false;
    }
    if (ni >= n.length) return false;
    if (pc === '?' || pc === n[ni]) return match(pi + 1, ni + 1);
    return false;
  };
  return match(0, 0);
}

// ============================================================
// TARGET CLASSIFICATION (recursive / glob aware)
// ============================================================

function allowedTarget(raw: string): InternalTarget {
  return { raw, display: normalizeAccessPath(raw) || raw, kind: 'allowed' };
}

function blanketTarget(raw: string): InternalTarget {
  return { raw, display: normalizeAccessPath(raw) || raw, kind: 'blanket' };
}

function personalFoldersTarget(raw: string, folders: string[], ctx?: LocalAccessScopeContext): InternalTarget {
  const remaining = folders.filter((f) => !storeHasRememberedFolder(f, ctx));
  if (remaining.length === 0) {
    return { raw, display: normalizeAccessPath(raw) || raw, kind: 'allowed' };
  }
  return { raw, display: normalizeAccessPath(raw) || raw, kind: 'personal', folders: remaining };
}

function volumeFolderList(ctx?: LocalAccessScopeContext): string[] {
  const sv = getStartupVolumeName(ctx);
  const names = knownVolumeNames().filter((n) => !sv || !foldEqual(n, sv));
  if (names.length === 0) return ['/Volumes'];
  return names.map((n) => `/Volumes/${n}`);
}

interface ClassifyTargetOptions {
  recursive: boolean;
  copyLike: boolean;
}

/**
 * Classify one raw path token in command/tool context.
 * Globs are classified by their base; recursive roots follow rule 02/03.
 */
function classifyPathToken(
  raw: string,
  ctx: LocalAccessScopeContext | undefined,
  bases: string[],
  opts: ClassifyTargetOptions
): InternalTarget | null {
  const norm = normalizeAccessPath(raw);
  if (!norm || !isAbsoluteLike(norm)) return null;
  const glob = hasGlobSegment(norm);
  const base = unfoldStartupVolume(glob ? globBase(norm) : norm, ctx);
  if (!base || !isAbsoluteLike(base)) return null;

  // 1. Explicit designation / own territory always wins (rule 01).
  if (storeHasDesignation(base, ctx) || isOwnTerritory(base, ctx)) {
    return allowedTarget(raw);
  }

  // 2. Recursive traversal of a blanket root → silent block (rule 02).
  if (opts.recursive && isBlanketScanRoot(base, ctx)) {
    return blanketTarget(raw);
  }
  // Recursive copy/archive/delete sourced anywhere under home → blanket,
  // EXCEPT sources inside a personal folder, which stay on the confirm tier
  // (rule 03 — the user can approve those).
  if (opts.recursive && opts.copyLike && isUnderAnyHome(base)) {
    const scope = classifyScope(base, ctx);
    if (scope.scope === 'personal-folders' && scope.folder) {
      return personalFoldersTarget(raw, [scope.folder], ctx);
    }
    return blanketTarget(raw);
  }

  // 3. Regular scope classification of the base.
  const scope = classifyScope(base, ctx);
  if (scope.scope === 'app-data') {
    return { raw, display: base, kind: 'app-data' };
  }
  if (scope.scope === 'other-project-files') {
    return { raw, display: base, kind: 'other-project' };
  }
  if (scope.scope === 'personal-folders' && scope.folder) {
    return personalFoldersTarget(raw, [scope.folder], ctx);
  }

  // 4. Glob-specific rules (rule 02 bullet 3 + rule 03).
  if (glob) {
    // `~/Library/*` is blocked regardless of recursion (rule 02).
    if (homeRoots().some((h) => foldEqual(base, lexJoin(h, 'Library')))) {
      return blanketTarget(raw);
    }
    // `/Volumes/*` reads the roots of every mounted volume.
    if (foldEqual(base, '/Volumes')) {
      return personalFoldersTarget(raw, volumeFolderList(ctx), ctx);
    }
    // Home-level glob (~/*) in a non-recursive command reads the contents of
    // the personal folders on the first level (rule 03).
    if (!opts.recursive && homeRoots().some((h) => foldEqual(base, h))) {
      const pattern = firstGlobSegment(norm);
      const matched = PERSONAL_FOLDER_NAMES.filter((n) => globCouldMatchDir(pattern, n)).map((n) => `~/${n}`);
      if (matched.length > 0) {
        return personalFoldersTarget(raw, matched, ctx);
      }
    }
  }

  return allowedTarget(raw);
}

/** Severity ranking used to pick the strictest candidate. */
const TARGET_SEVERITY: Record<InternalTarget['kind'], number> = {
  blanket: 5,
  'app-data': 4,
  'other-project': 3,
  personal: 2,
  allowed: 1,
};

function severityOf(t: InternalTarget): number {
  return TARGET_SEVERITY[t.kind];
}

function strictestTarget(a: InternalTarget | null, b: InternalTarget | null): InternalTarget | null {
  if (!a) return b;
  if (!b) return a;
  const sa = severityOf(a);
  const sb = severityOf(b);
  if (sa > sb) return a;
  if (sb > sa) return b;
  // Tie: merge personal folder lists so the confirm card shows everything.
  if (a.kind === 'personal' && b.kind === 'personal') {
    const merged = new Set<string>([...(a.folders ?? []), ...(b.folders ?? [])]);
    return { ...a, folders: [...merged] };
  }
  return a;
}

// ============================================================
// AGGREGATION (design point 7 + rule 04 multi-path)
// ============================================================

function aggregateTargets(targets: InternalTarget[]): LocalAccessResult {
  const rawTargets: string[] = [];
  let blanket: InternalTarget | null = null;
  let appData: InternalTarget | null = null;
  let otherProject: InternalTarget | null = null;
  const folders = new Map<string, string>();

  for (const t of targets) {
    rawTargets.push(t.raw);
    if (t.kind === 'blanket') {
      blanket = blanket ?? t;
    } else if (t.kind === 'app-data') {
      appData = appData ?? t;
    } else if (t.kind === 'other-project') {
      otherProject = otherProject ?? t;
    } else if (t.kind === 'personal') {
      for (const f of t.folders ?? []) {
        const key = foldPath(normalizeAccessPath(f) || f);
        if (!folders.has(key)) folders.set(key, f);
      }
    }
  }

  if (blanket) {
    return { action: 'block', reason: LOCAL_ACCESS_GUIDANCE.blanketScan, targets: rawTargets };
  }
  if (appData) {
    return { action: 'block', reason: LOCAL_ACCESS_GUIDANCE.appData(appData.display, appData.raw), targets: rawTargets };
  }
  if (otherProject) {
    return { action: 'block', reason: LOCAL_ACCESS_GUIDANCE.otherProject(otherProject.display, otherProject.raw), targets: rawTargets };
  }
  if (folders.size > 0) {
    return { action: 'confirm', folders: [...folders.values()], targets: rawTargets };
  }
  return { action: 'allow', targets: rawTargets.length > 0 ? rawTargets : undefined };
}

// ============================================================
// BASH ANALYSIS (design point 4)
// ============================================================

// ---- AST node shapes (mirrors bash-validator.ts usage of bash-parser) ----

interface AstNode {
  type: string;
}

interface AstWord {
  type: 'Word';
  text: string;
  expansion?: Array<{ type: string; command?: string; commandAST?: unknown }>;
}

interface AstRedirect {
  type: 'Redirect';
  op: { text: string };
  file?: { text: string };
}

interface AstCommand {
  type: 'Command';
  name?: AstWord;
  prefix?: AstNode[];
  suffix?: AstNode[];
}

interface AstList {
  type: 'Script' | 'CompoundList';
  commands: AstNode[];
}

interface AstLogical {
  type: 'LogicalExpression';
  left: AstNode;
  right: AstNode;
}

interface AstPipeline {
  type: 'Pipeline';
  commands: AstNode[];
}

interface AstSubshell {
  type: 'Subshell';
  list: AstNode;
}

interface SimpleCommand {
  name: string;
  args: string[];
  redirects: Array<{ op: string; file: string }>;
}

class UnsupportedSyntaxError extends Error {
  constructor(nodeType: string) {
    super(`Unsupported shell construct: ${nodeType}`);
    this.name = 'UnsupportedSyntaxError';
  }
}

// ---- heredoc / herestring text preprocessing ----

/**
 * bash-parser does not understand heredocs: it flattens the body into
 * separate commands. Rule 04 says heredoc bodies never participate, so
 * bodies are removed at the text level before parsing. A `<<DELIM` without
 * a closing line is left untouched (fail-open direction).
 */
function stripHeredocBodies(text: string): string {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const marker = /<<-?\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(lines[i] ?? '');
    if (!marker) continue;
    const delimiter = marker[2] ?? '';
    if (!delimiter) continue;
    let close = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if ((lines[j] ?? '').trim() === delimiter) {
        close = j;
        break;
      }
    }
    if (close === -1) continue;
    const kept = [...lines.slice(0, i + 1), ...lines.slice(close + 1)];
    return stripHeredocBodies(kept.join('\n'));
  }
  return text;
}

/** Herestrings (`<<< word`) feed stdin text, not file paths — remove them. */
function stripHerestrings(text: string): string {
  return text.replace(/<<<\s*(?:"[^"]*"|'[^']*'|\S+)/g, ' ');
}

// ---- AST → flat command list ----

function collectFromNode(node: AstNode, out: SimpleCommand[], depth: number): void {
  if (depth > MAX_PARSE_DEPTH) throw new UnsupportedSyntaxError('depth');
  switch (node.type) {
    case 'Script':
    case 'CompoundList': {
      for (const child of (node as unknown as AstList).commands) collectFromNode(child, out, depth);
      return;
    }
    case 'LogicalExpression': {
      const logical = node as unknown as AstLogical;
      collectFromNode(logical.left, out, depth);
      collectFromNode(logical.right, out, depth);
      return;
    }
    case 'Pipeline': {
      for (const child of (node as unknown as AstPipeline).commands) collectFromNode(child, out, depth);
      return;
    }
    case 'Subshell': {
      collectFromNode((node as unknown as AstSubshell).list, out, depth);
      return;
    }
    case 'Command': {
      const cmd = node as unknown as AstCommand;
      const simple: SimpleCommand = { name: cmd.name?.text ?? '', args: [], redirects: [] };
      const collectWords = (items: AstNode[] | undefined) => {
        if (!items) return;
        for (const item of items) {
          if (item.type === 'Word') {
            simple.args.push((item as unknown as AstWord).text);
            const expansions = (item as unknown as AstWord).expansion;
            if (expansions) {
              for (const exp of expansions) {
                if (exp.type === 'CommandExpansion') {
                  if (exp.commandAST) {
                    collectFromNode(exp.commandAST as AstNode, out, depth + 1);
                  } else if (exp.command) {
                    for (const inner of parseCommandText(exp.command, depth + 1)) out.push(inner);
                  }
                }
              }
            }
          } else if (item.type === 'Redirect') {
            collectRedirect(item as unknown as AstRedirect, simple);
          }
          // AssignmentWord / dless (heredoc marker) / others: ignored.
        }
      };
      collectWords(cmd.prefix);
      collectWords(cmd.suffix);
      out.push(simple);
      return;
    }
    default:
      // For / While / If / Case / Function … → caller falls back to tokens.
      throw new UnsupportedSyntaxError(node.type);
  }
}

function collectRedirect(item: AstRedirect, simple: SimpleCommand): void {
  const op = item.op?.text ?? '';
  const file = item.file?.text ?? '';
  if (!file) return;
  if (op.startsWith('<<')) return; // heredoc markers / bodies never participate
  if (op === '<&' || op === '>&') {
    if (/^\d+$/.test(file)) return; // fd duplication
  }
  simple.redirects.push({ op, file });
}

function parseCommandText(text: string, depth: number): SimpleCommand[] {
  const cleaned = stripHerestrings(stripHeredocBodies(text));
  const ast = bashParser(cleaned) as unknown as AstNode;
  const out: SimpleCommand[] = [];
  collectFromNode(ast, out, depth);
  return out;
}

// ---- wrapper unwrapping (rule 04) ----

function basenameOf(name: string): string {
  const normalized = name.replace(/\\/g, '/');
  const segs = normalized.split('/');
  return segs[segs.length - 1] ?? normalized;
}

function skipWrapperArgs(wrapper: string, args: string[]): string[] {
  const valueFlags = WRAPPER_VALUE_FLAGS[wrapper] ?? new Set<string>();
  let i = 0;
  while (i < args.length) {
    const a = args[i] ?? '';
    if (a.startsWith('-') && a.length > 1) {
      if (a.includes('=')) {
        i++;
        continue;
      }
      const letters = a.slice(1);
      const takesValue = [...letters].some((ch) => valueFlags.has(ch));
      if (takesValue && i + 1 < args.length) {
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    // First non-flag word is the wrapped command.
    return args.slice(i);
  }
  return [];
}

function skipXargsArgs(args: string[]): string[] {
  const valueFlags = new Set(['I', 'L', 'P', 'n', 's', 'S', 'E']);
  let i = 0;
  while (i < args.length) {
    const a = args[i] ?? '';
    if (a.startsWith('-') && a.length > 1) {
      if (a.includes('=')) {
        i++;
        continue;
      }
      const takesValue = [...a.slice(1)].some((ch) => valueFlags.has(ch));
      if (takesValue && i + 1 < args.length) {
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    return args.slice(i);
  }
  return [];
}

function findShellCString(args: string[]): string | null {
  // sh -c 'script' | bash -lc 'script' | eval 'script'
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (/^-[A-Za-z]*c$/.test(a)) {
      const next = i + 1 < args.length ? args[i + 1] : undefined;
      return typeof next === 'string' && !next.startsWith('-') ? next : null;
    }
  }
  // eval form: first word is the script
  for (const a of args) {
    if (!a.startsWith('-')) return a;
  }
  return null;
}

function unwrapCommands(cmds: SimpleCommand[], depth: number): SimpleCommand[] {
  if (depth > MAX_PARSE_DEPTH) return cmds;
  const out: SimpleCommand[] = [];
  for (const cmd of cmds) {
    const name = basenameOf(cmd.name).toLowerCase();
    if (SIMPLE_WRAPPERS.has(name)) {
      const rest = skipWrapperArgs(name, cmd.args);
      if (rest.length === 0) {
        out.push(cmd);
        continue;
      }
      const wrapped = rest[0] ?? '';
      const unwrapped = unwrapCommands([{ name: wrapped, args: rest.slice(1), redirects: cmd.redirects }], depth + 1);
      out.push(...unwrapped);
      continue;
    }
    if (name === 'xargs') {
      const rest = skipXargsArgs(cmd.args);
      const xargsCmd = rest[0] ?? '';
      if (rest.length > 0 && xargsCmd) {
        out.push(...unwrapCommands([{ name: xargsCmd, args: rest.slice(1), redirects: [] }], depth + 1));
      }
      continue;
    }
    if (SHELL_WRAPPERS.has(name)) {
      const inner = findShellCString(cmd.args);
      if (inner) {
        try {
          out.push(...unwrapCommands(parseCommandText(inner, depth + 1), depth + 1));
        } catch {
          // Inner script could not be parsed — scan it as text instead.
          out.push(...tokenizeFallback(inner));
        }
      }
      if (cmd.redirects.length > 0) {
        out.push({ name: '', args: [], redirects: cmd.redirects });
      }
      continue;
    }
    out.push(cmd);
  }
  return out;
}

// ---- operand plans per command (rule 04 operand selection) ----

type CommandMode = 'root-first' | 'pattern-first' | 'script-first' | 'all-bare' | 'archive-first' | 'sources-last' | 'mdfind';

interface CommandProfile {
  mode: CommandMode;
  /** Unconditionally recursive (find, rg, tree, du, tar, ditto…). */
  recursive?: boolean;
  /** Recursive only with specific flags. */
  recursiveShort?: RegExp;
  recursiveLongs?: readonly string[];
  copyLike?: boolean;
  /** Flags that consume a value which is NOT a path operand. */
  valueFlags?: ReadonlySet<string>;
  /** Flags that consume a value which IS a path operand (grep -f, du -X…). */
  targetValueFlags?: ReadonlySet<string>;
  /**
   * POO-375 (P1): SHORT flag letters whose token consumes the next word ONLY
   * when that word is the EMPTY STRING token — sed's BSD separated in-place
   * suffix (`sed -i '' -e 's/x/y/' f`). Bundled spellings that END at the
   * letter match too (`sed -ni '' …`, the /^-[A-Za-z]*i$/ shape); an attached
   * suffix (`-i.bak`) never matches — it does not end at the letter. Either
   * way the following word must not be swallowed: consuming the script
   * leaves the command operand-less (fail-open), consuming `-e` re-creates
   * the script-as-operand misfire POO-375 fixes (fail-closed).
   */
  emptySuffixValueFlags?: ReadonlySet<string>;
}

const GREP_VALUE_FLAGS = new Set(['A', 'B', 'C', 'm', 'e', '--include', '--exclude', '--exclude-dir', '--color', '--context', '--before-context', '--after-context', '--max-count']);
const RG_VALUE_FLAGS = new Set(['A', 'B', 'C', 'm', 'e', 't', 'g', 'M', '--type', '--glob', '--max-count', '--context', '--colors', '--color', '--path-separator', '--max-columns', '--max-filesize', '--threads', '--sort']);
const FD_VALUE_FLAGS = new Set(['e', 't', 'd', 'E', 'c', '--extension', '--type', '--depth', '--exclude', '--color']);

/** Shared by awk/gawk (POO-375): program-text-first operand selection. `-F`
 * consumes its separator ONLY when spelled as the exact token `-F` /
 * `--field-separator` (POO-375 P2): the dominant ATTACHED spellings
 * (`-F,`/`-F:`) are self-contained, and a letter-based entry would
 * over-consume the following program text into a flag value (same as
 * `head -n5`). `-F` is therefore stored as a FULL flag token, which the
 * engine matches exact-token only. `-l` (library) is an ordinary value flag;
 * before the P2 fix the separated `-F ,` form left a stray bare `,` that read
 * as the script and turned the program text into an operand — which joined
 * onto the cd base as a fake path and misfired a fail-closed block. */
const AWK_PROFILE: CommandProfile = {
  mode: 'script-first',
  valueFlags: new Set(['v', 'e', 'W', 'l', '-F', '--field-separator', '--assign', '--source']),
  targetValueFlags: new Set(['f', 'i', '--file', '--include']),
};

const COMMAND_PROFILES: Record<string, CommandProfile> = {
  find: { mode: 'root-first', recursive: true },
  mdfind: { mode: 'mdfind', recursive: true },
  grep: {
    mode: 'pattern-first',
    recursiveShort: /^-[a-zA-Z]*[rR]/,
    recursiveLongs: ['--recursive', '--dereference-recursive'],
    valueFlags: GREP_VALUE_FLAGS,
    targetValueFlags: new Set(['f']),
  },
  rg: { mode: 'pattern-first', recursive: true, valueFlags: RG_VALUE_FLAGS, targetValueFlags: new Set(['f', 'p']) },
  fd: { mode: 'pattern-first', recursive: true, valueFlags: FD_VALUE_FLAGS, targetValueFlags: new Set(['f']) },
  fdfind: { mode: 'pattern-first', recursive: true, valueFlags: FD_VALUE_FLAGS },
  ls: { mode: 'all-bare', recursiveShort: /^-[A-Z]*R/, recursiveLongs: ['--recursive'] },
  tree: { mode: 'all-bare', recursive: true, valueFlags: new Set(['L', '--filelimit', '-L']) },
  du: {
    mode: 'all-bare',
    recursive: true,
    valueFlags: new Set(['B', 'd', '--block-size', '--max-depth', '--exclude']),
    targetValueFlags: new Set(['X', '--exclude-from', 'files0-from']),
  },
  tar: { mode: 'archive-first', recursive: true, copyLike: true },
  zip: { mode: 'archive-first', recursiveShort: /^-[a-zA-Z]*r/, copyLike: true },
  ditto: { mode: 'sources-last', recursive: true, copyLike: true },
  cp: {
    mode: 'sources-last',
    recursiveShort: /^-[a-zA-Z]*[rRa]/,
    recursiveLongs: ['--recursive', '--archive'],
    copyLike: true,
  },
  scp: { mode: 'sources-last', recursiveShort: /^-[a-zA-Z]*[rR]/, copyLike: true },
  rsync: {
    mode: 'sources-last',
    recursiveShort: /^-[a-zA-Z]*[ra]/,
    recursiveLongs: ['--recursive', '--archive'],
    copyLike: true,
    valueFlags: new Set(['--exclude', '--include', '--bwlimit', '--port', '--rsh', '--rsync-path', '--max-size', '--min-size']),
  },
  rm: { mode: 'all-bare', recursiveShort: /^-[a-zA-Z]*[rR]/, recursiveLongs: ['--recursive'], copyLike: true },
  mv: { mode: 'all-bare' },
  // Known read/write commands whose bare operands are path candidates (rule 04).
  cat: { mode: 'all-bare' },
  less: { mode: 'all-bare' },
  more: { mode: 'all-bare' },
  head: { mode: 'all-bare', valueFlags: new Set(['n', 'c']) },
  tail: { mode: 'all-bare', valueFlags: new Set(['n', 'c']) },
  touch: { mode: 'all-bare' },
  tee: { mode: 'all-bare' },
  chmod: { mode: 'all-bare' },
  chown: { mode: 'all-bare' },
  chgrp: { mode: 'all-bare' },
  ln: { mode: 'all-bare' },
  stat: { mode: 'all-bare' },
  wc: { mode: 'all-bare' },
  file: { mode: 'all-bare' },
  diff: { mode: 'all-bare', valueFlags: new Set(['x', '--exclude', 'S', '--from-file', '--to-file']) },
  // POO-375 (D1): sed's first bare word is the SCRIPT (e.g. '10487,10510p'),
  // never a path operand — under `all-bare` it joined the session's last-cd
  // base into a fake path inside ~/Polo/项目文件 and misfired the
  // other-project block. `-e` consumes its value (script text), `-f`
  // consumes a script FILE path (still an operand).
  // POO-375 (P1): `-i` is NOT an ordinary value flag. It consumes the next
  // word ONLY when that word is the empty string — the BSD separated
  // in-place suffix (`sed -i '' -e 's/x/y/' f`); see emptySuffixValueFlags.
  // Bundled spellings ending at the letter (`-ni ''`) match too; GNU `-i`
  // without a following empty string and attached `-i.bak` (its suffix
  // inside the token) are unary. Letting `-i` swallow anything else both
  // fail-opened (`-i` eating the script → the command has no operands at
  // all) and re-created the script-as-operand misfire (`-i` eating `-e` →
  // the script joined onto the cd base as a fake path and blocked).
  sed: { mode: 'script-first', valueFlags: new Set(['e']), emptySuffixValueFlags: new Set(['i']), targetValueFlags: new Set(['f']) },
  // POO-375 (D1): awk/gawk share sed's shape — first bare word is the
  // program text (`/x/ {print}` starts with `/` and would read as an
  // absolute path). `-v`/`-e`/`-W` consume values, `-f`/`-i` consume
  // source-file paths (operands); see AWK_PROFILE for the `-F` note.
  awk: AWK_PROFILE,
  gawk: AWK_PROFILE,
  vim: { mode: 'all-bare' },
  vi: { mode: 'all-bare' },
  nano: { mode: 'all-bare' },
  open: { mode: 'all-bare' },
  code: { mode: 'all-bare' },
  source: { mode: 'all-bare' },
  mkdir: { mode: 'all-bare' },
  rmdir: { mode: 'all-bare' },
  git: {
    mode: 'all-bare',
    valueFlags: new Set(['c']),
    targetValueFlags: new Set(['C', 'F', '--file']),
  },
};

interface Operand {
  token: string;
  scan: boolean;
}

interface OperandPlan {
  operands: Operand[];
  syntheticBlanket?: boolean;
  recursive: boolean;
  copyLike: boolean;
}

function hasRecursiveFlag(args: string[], profile: CommandProfile): boolean {
  if (profile.recursiveLongs?.some((long) => args.includes(long))) return true;
  if (profile.recursiveShort) {
    return args.some((a) => profile.recursiveShort!.test(a));
  }
  return false;
}

/** Split args into bare words and flags, consuming flag values. */
function splitBareArgs(args: string[], profile: CommandProfile | undefined): { bare: string[]; flagValueTargets: string[] } {
  const bare: string[] = [];
  const flagValueTargets: string[] = [];
  let lastFlag = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') {
      bare.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith('-') && a.length > 1 && !/^[A-Za-z]:[\\/]/.test(a)) {
      lastFlag = a;
      if (a.includes('=')) continue; // --flag=value self-contained
      const valueFlags = profile?.valueFlags;
      const targetFlags = profile?.targetValueFlags;
      const emptySuffixFlags = profile?.emptySuffixValueFlags;
      const shortLetters = a.startsWith('--') ? [] : [...a.slice(1)];
      const isValueFlag = valueFlags?.has(a) || (!a.startsWith('--') && (shortLetters.some((ch) => valueFlags?.has(ch)) ?? false));
      const isTargetFlag = targetFlags?.has(a) || (!a.startsWith('--') && (shortLetters.some((ch) => targetFlags?.has(ch)) ?? false));
      const nextArg = i + 1 < args.length ? args[i + 1] : undefined;
      if (isTargetFlag && nextArg !== undefined) {
        flagValueTargets.push(nextArg);
        i++;
        continue;
      }
      if (isValueFlag && i + 1 < args.length) {
        i++;
        continue;
      }
      // POO-375 (P1): a flag letter in emptySuffixValueFlags (sed's `-i`)
      // consumes the next word ONLY when that word is the empty string —
      // the BSD separated in-place suffix (`sed -i '' -e 's/x/y/' f`). The
      // flag may be BUNDLED as long as the token ends at the letter
      // (`sed -ni '' …`, the /^-[A-Za-z]*i$/ shape); attached suffix
      // spellings (`-i.bak`) never match — they do not end at the letter —
      // and bundles ending elsewhere (`-in`) are plain unary. Both parse
      // paths agree: bash-parser strips the quotes into an empty token, and
      // the fallback tokenizer drops empty tokens entirely, which classifies
      // identically to consuming.
      if (emptySuffixFlags && nextArg === '') {
        const emptySuffixLetter = /^-[A-Za-z]*([A-Za-z])$/.exec(a)?.[1]
        if (emptySuffixLetter !== undefined && emptySuffixFlags.has(emptySuffixLetter)) {
          i++;
          continue;
        }
      }
      // Unknown flag: treat as unary. Values of value-flags are consumed
      // above; remaining bare words fall through to operand collection.
      continue;
    }
    // Message-style values (commit messages etc.) are never paths (rule 04).
    if (MESSAGE_VALUE_FLAGS.has(lastFlag) || a.startsWith('--message=')) {
      lastFlag = '';
      continue;
    }
    lastFlag = '';
    bare.push(a);
  }
  return { bare, flagValueTargets };
}

function buildOperandPlan(name: string, args: string[]): OperandPlan {
  const profile = COMMAND_PROFILES[name];
  const recursive =
    profile?.recursive === true || (profile ? hasRecursiveFlag(args, profile) : false);
  const copyLike = profile?.copyLike === true;
  const plan: OperandPlan = { operands: [], recursive, copyLike };

  if (!profile) {
    // Unknown command: only path-shaped words are candidates.
    for (const a of args) {
      if (isPathLikeToken(a)) plan.operands.push({ token: a, scan: false });
    }
    return plan;
  }

  switch (profile.mode) {
    case 'root-first': {
      // find: only the first non-flag word is the traversal root; the rest
      // are predicates (-name/-path values are globs, never real paths).
      const root = args.find((a) => !a.startsWith('-'));
      if (root) plan.operands.push({ token: root, scan: true });
      return plan;
    }
    case 'mdfind': {
      // mdfind without -onlyin searches the whole machine index → blanket.
      let hasOnlyin = false;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i] ?? '';
        if (arg === '-onlyin' || arg.startsWith('--onlyin')) {
          const value = arg.includes('=') ? undefined : i + 1 < args.length ? args[i + 1] : undefined;
          if (value) {
            plan.operands.push({ token: value, scan: true });
            i++;
          }
          hasOnlyin = true;
        }
      }
      const queries = args.filter((a) => !a.startsWith('-'));
      if (!hasOnlyin && queries.length > 0) plan.syntheticBlanket = true;
      return plan;
    }
    case 'pattern-first': {
      const { bare, flagValueTargets } = splitBareArgs(args, profile);
      // With -e/-f patterns given explicitly, every bare word is a path.
      const explicitPattern = args.some((a) => {
        if (a === '-e' || a === '-f' || a === '-p' || a.startsWith('--regexp')) return true;
        return /^-[A-Za-z]*[efp]/.test(a);
      });
      const start = explicitPattern ? 0 : 1; // first bare word is the pattern
      for (const token of bare.slice(start)) {
        plan.operands.push({ token, scan: recursive });
      }
      for (const t of flagValueTargets) {
        plan.operands.push({ token: t, scan: false });
      }
      return plan;
    }
    case 'script-first': {
      // sed/awk (POO-375): the first bare word is the PROGRAM TEXT and never
      // a path operand; the remaining bare words are file operands. When the
      // program arrives via -e/-f/--expression/…, every bare word is a file.
      const { bare, flagValueTargets } = splitBareArgs(args, profile);
      const explicitProgram = args.some((a) => {
        if (a === '-e' || a === '-f' || a.startsWith('--expression') || a.startsWith('--file') || a.startsWith('--source')) return true;
        return /^-[A-Za-z]*[ef]/.test(a);
      });
      const start = explicitProgram ? 0 : 1; // first bare word is the program
      for (const token of bare.slice(start)) {
        plan.operands.push({ token, scan: recursive });
      }
      for (const t of flagValueTargets) {
        plan.operands.push({ token: t, scan: false });
      }
      return plan;
    }
    case 'archive-first': {
      if (profile === COMMAND_PROFILES.tar) {
        const { plain, archiveFromFlag } = splitTarBareArgs(args);
        // Archive given via -f value → every bare word is a member.
        plain.forEach((token, idx) => {
          plan.operands.push({ token, scan: (archiveFromFlag || idx > 0) && recursive });
        });
        return plan;
      }
      const { bare } = splitBareArgs(args, profile);
      // First bare word is the archive (a plain write target), the rest are members.
      bare.forEach((token, idx) => {
        plan.operands.push({ token, scan: idx > 0 && recursive });
      });
      return plan;
    }
    case 'sources-last': {
      const { bare, flagValueTargets } = splitBareArgs(args, profile);
      bare.forEach((token, idx) => {
        const isSource = bare.length > 1 ? idx < bare.length - 1 : true;
        plan.operands.push({ token, scan: isSource && recursive });
      });
      for (const t of flagValueTargets) {
        plan.operands.push({ token: t, scan: false });
      }
      return plan;
    }
    case 'all-bare':
    default: {
      const { bare, flagValueTargets } = splitBareArgs(args, profile);
      for (const token of bare) {
        plan.operands.push({ token, scan: recursive });
      }
      for (const t of flagValueTargets) {
        plan.operands.push({ token: t, scan: false });
      }
      return plan;
    }
  }
}

/** tar-specific bare-word extraction (bundled flags, -f/-C/-T values). */
function splitTarBareArgs(args: string[]): { plain: string[]; archiveFromFlag: boolean } {
  const plain: string[] = [];
  let archiveFromFlag = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') {
      plain.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      if (!a.includes('=') && i + 1 < args.length) {
        i++; // long flag with separate value
        if (/^--file$|^--files-from$|^--directory$|^--to-file$/.test(a)) archiveFromFlag = archiveFromFlag || a === '--file';
      }
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      const letters = a.slice(1);
      const valueLetterIdx = [...letters].findIndex((ch) => 'fCbT'.includes(ch));
      if (valueLetterIdx >= 0) {
        const valueLetter = [...letters][valueLetterIdx] ?? '';
        const attached = letters.slice(valueLetterIdx + 1);
        if (!attached && i + 1 < args.length) {
          i++; // value is the next word
          if (valueLetter === 'f') archiveFromFlag = true;
        } else if (valueLetter === 'f') {
          archiveFromFlag = true; // value attached to the bundle (-fbackup.tgz)
        }
        continue;
      }
      continue;
    }
    plain.push(a);
  }
  return { plain, archiveFromFlag };
}

/** Strict path-shaped token per rule 04: /, ~/~, $HOME, $USER, drive letter. */
function isPathLikeToken(token: string): boolean {
  const t = stripSurroundingQuotes(token);
  if (!t) return false;
  return (
    t === '~' ||
    t.startsWith('~/') ||
    t.startsWith('/') ||
    t.startsWith('$HOME') ||
    t.startsWith('${HOME}') ||
    t.startsWith('$USER') ||
    t.startsWith('${USER}') ||
    t.startsWith('%USERPROFILE%') ||
    /^[A-Za-z]:[\\/]/.test(t)
  );
}

// ---- cd tracking (rule 04: in-call + session last-cd, strictest wins) ----

function computeBases(ctx: LocalAccessScopeContext | undefined, cdCandidates: string[]): string[] {
  const bases: string[] = [];
  const seen = new Set<string>();
  const push = (p: string | undefined) => {
    if (!p) return;
    const norm = normalizeAccessPath(p);
    if (!norm || !isAbsoluteLike(norm)) return;
    const key = foldPath(norm);
    if (seen.has(key)) return;
    seen.add(key);
    bases.push(norm);
  };
  push(ctx?.sessionDir);
  push(ctx?.lastCdTarget);
  for (const c of cdCandidates) push(c);
  return bases;
}

function resolveCandidates(token: string, bases: string[]): string[] {
  const norm = normalizeAccessPath(token);
  if (!norm) {
    // e.g. bare "." or "./" — a relative path that collapses to nothing;
    // joining onto a base turns it into that base itself.
    const trimmed = stripSurroundingQuotes(token).trim();
    if (!trimmed || trimmed.startsWith('~') || trimmed.startsWith('/') || trimmed.startsWith('$')) return [];
    return bases.map((b) => lexJoin(b, trimmed)).filter((p) => p && isAbsoluteLike(p));
  }
  if (isAbsoluteLike(norm)) return [norm];
  return bases.map((b) => lexJoin(b, norm)).filter((p) => p && isAbsoluteLike(p));
}

function updateCdState(args: string[], ctx: LocalAccessScopeContext | undefined, cdCandidates: string[]): void {
  const target = args.find((a) => !a.startsWith('-'));
  if (!target) {
    // bare `cd` goes home
    cdCandidates.length = 0;
    cdCandidates.push(...homeRoots());
    return;
  }
  if (target === '-') return; // `cd -` → unknown OLDPWD, keep current state
  const norm = normalizeAccessPath(target);
  if (norm && isAbsoluteLike(norm)) {
    cdCandidates.length = 0;
    cdCandidates.push(norm);
    return;
  }
  // A relative `cd` chains off the previous in-call cd (e.g. `cd ~/a && cd ..`);
  // without one it resolves against the session bases (rule 04).
  const bases = cdCandidates.length > 0 ? [...cdCandidates] : computeBases(ctx, []);
  const resolved = bases.map((b) => lexJoin(b, norm)).filter((p) => p && isAbsoluteLike(p));
  if (resolved.length > 0) {
    cdCandidates.length = 0;
    cdCandidates.push(...resolved);
  }
}

// ---- conservative blanket-scan regexes (fallback path, rule 04) ----

const FALLBACK_BLANKET_PATTERNS: RegExp[] = [
  /\bfind\s+(?:-{1,2}[\w-]+\s+)*(?:~(?:\s|\/|$)|\/Users(?:\s|\/|$)|\/System\/Volumes|\$HOME|\$\{HOME\}|\/\s|\/$)/,
  /\b(?:rg|fd|fdfind|du|tree)\s[^;&|]{0,120}?(?:~(?:\s|\/|$)|\/Users\/|\/System\/Volumes|\$HOME|\$\{HOME\})/,
  /\bgrep\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*\s+)[^;&|]{0,120}?(?:~(?:\s|\/|$)|\/Users\/|\$HOME|\$\{HOME\})/,
  /\bls\s+(?:-[A-Za-z]*R[A-Za-z]*\s+)[^;&|]{0,80}?(?:~(?:\s|\/|$)|\/Users\/|\$HOME)/,
  /\bmdfind\s+(?![^\n;&|]*-onlyin)/,
  /\b(?:cp|rsync|scp|zip|ditto|rm|tar)\s+(?:-[a-zA-Z]*[rRa][a-zA-Z]*\s+|--recursive\s+|--archive\s+)[^;&|]{0,120}?(?:~(?:\s|\/|$)|\/Users\/|\/System\/Volumes|\$HOME|\$\{HOME\})/,
];

// ---- command sequence analysis ----

function classifyResolved(
  token: string,
  ctx: LocalAccessScopeContext | undefined,
  bases: string[],
  opts: ClassifyTargetOptions
): InternalTarget | null {
  const candidates = resolveCandidates(token, bases);
  if (candidates.length === 0) return null;
  let best: InternalTarget | null = null;
  for (const candidate of candidates) {
    // Relative candidates resolve per-base; absolute candidates classify as-is.
    const target = classifyPathToken(candidate, ctx, [], opts);
    best = strictestTarget(best, target);
  }
  // POO-375: the target's raw value stays the ORIGINAL command token. A
  // relative word resolves against the bases into a path the model never
  // wrote, and a `~/` spelling expands — block reasons must be able to quote
  // what the command actually contained.
  if (best) best.raw = token;
  return best;
}

function analyzeCommandSequence(cmds: SimpleCommand[], ctx: LocalAccessScopeContext): LocalAccessResult {
  const targets: InternalTarget[] = [];
  const cdCandidates: string[] = [];

  for (const cmd of cmds) {
    // Bases are recomputed per command so an in-call `cd` affects the words
    // after it (rule 04); session last-cd stays a base throughout.
    const bases = computeBases(ctx, cdCandidates);

    // Redirect targets always count (rule 04), even for echo/heredoc commands.
    for (const redirect of cmd.redirects) {
      if (/^\d+$/.test(redirect.file)) continue;
      const target = classifyResolved(redirect.file, ctx, bases, { recursive: false, copyLike: false });
      if (target) targets.push(target);
    }

    const rawName = stripSurroundingQuotes(cmd.name ?? '').trim();
    if (!rawName) continue;
    const name = basenameOf(rawName).toLowerCase();

    if (name === 'cd') {
      updateCdState(cmd.args, ctx, cdCandidates);
      continue;
    }
    if (TEXT_ONLY_COMMANDS.has(name)) continue;

    // Executing a path-shaped binary/script is itself an access.
    if (isPathLikeToken(rawName)) {
      const target = classifyResolved(rawName, ctx, bases, { recursive: false, copyLike: false });
      if (target) targets.push(target);
    }

    const plan = buildOperandPlan(name, cmd.args);
    if (plan.syntheticBlanket) {
      targets.push(blanketTarget(cmd.name));
      continue;
    }
    for (const operand of plan.operands) {
      const target = classifyResolved(operand.token, ctx, bases, {
        recursive: plan.recursive && operand.scan,
        copyLike: plan.copyLike && operand.scan,
      });
      if (target) targets.push(target);
    }
  }

  return aggregateTargets(targets);
}

// ---- whitespace-token fallback (rule 04 / design point 4) ----

function tokenizeFallback(command: string): SimpleCommand[] {
  const cmds: SimpleCommand[] = [];
  const segments = command.split(/\n|&&|\|\||;|\|/);
  for (const segment of segments) {
    const tokens = segment
      .trim()
      .split(/\s+/)
      .map(stripSurroundingQuotes)
      .filter((t) => t.length > 0);
    if (tokens.length === 0) continue;
    const name = tokens[0] ?? '';
    const args: string[] = [];
    const redirects: Array<{ op: string; file: string }> = [];
    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i] ?? '';
      const redirectMatch = /^(?:([0-9])?([<>]{1,2})(&?))(.*)$/.exec(token);
      if (redirectMatch && redirectMatch[2]) {
        let file = redirectMatch[4] ?? '';
        if (!file && i + 1 < tokens.length) {
          i++;
          file = tokens[i] ?? '';
        }
        if (file && !/^\d+$/.test(file)) {
          redirects.push({ op: redirectMatch[2], file });
        }
        continue;
      }
      args.push(token);
    }
    cmds.push({ name, args, redirects });
  }
  return cmds;
}

function fallbackBlanketHit(command: string): string | null {
  for (const pattern of FALLBACK_BLANKET_PATTERNS) {
    if (pattern.test(command)) return pattern.source;
  }
  return null;
}

// ============================================================
// TOOL → PATH-KEYS TABLE (design point 5)
// ============================================================

/** File tools with path keys `file_path`, `path`, `notebook_path` (rule 04). */
export const FILE_TOOL_PATH_KEYS: Record<string, readonly string[]> = {
  Read: ['file_path', 'path', 'notebook_path'],
  Write: ['file_path', 'path', 'notebook_path'],
  Edit: ['file_path', 'path', 'notebook_path'],
  MultiEdit: ['file_path', 'path', 'notebook_path'],
  NotebookEdit: ['file_path', 'path', 'notebook_path'],
  Glob: ['file_path', 'path', 'notebook_path'],
  Grep: ['file_path', 'path', 'notebook_path'],
  Find: ['file_path', 'path', 'notebook_path'],
  Ls: ['file_path', 'path', 'notebook_path'],
};

/** Path-carrying session tools (rule 04, five categories). */
export const SESSION_TOOL_PATH_KEYS: Record<string, readonly string[]> = {
  browser_tool: ['action'],
  call_llm: ['attachments'],
  spawn_session: ['workingDirectory', 'attachments'],
  send_agent_message: ['attachments'],
  install_project_skill: ['sourcePath'],
  inspect_project_skill: ['sourcePath'],
  propose_project_skill: ['sourcePath'],
};

function matchesToolName(toolName: string, canonical: string): boolean {
  const lower = toolName.toLowerCase();
  return lower === canonical || lower.endsWith(`__${canonical}`) || lower.endsWith(`_${canonical}`);
}

function isBashTool(toolName: string): boolean {
  return matchesToolName(toolName, 'bash');
}

function collectPathValues(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value.trim()) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPathValues(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.path === 'string') out.push(record.path);
  }
}

/**
 * Extract path operands from a tool input according to the tables above.
 * `browser_tool` upload actions carry the paths inside the `action` string.
 */
export function collectToolPathValues(toolName: string, input: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (FILE_TOOL_PATH_KEYS[toolName]) {
    for (const key of FILE_TOOL_PATH_KEYS[toolName]) {
      collectPathValues(input[key], out);
    }
    return out;
  }
  for (const [canonical, keys] of Object.entries(SESSION_TOOL_PATH_KEYS)) {
    if (!matchesToolName(toolName, canonical)) continue;
    for (const key of keys) {
      const value = input[key];
      if (key === 'action' && typeof value === 'string') {
        // `upload @e3 /path/to/file.pdf [more paths]` — words after the ref.
        const tokens = value.trim().split(/\s+/).map(stripSurroundingQuotes);
        if (tokens[0] === 'upload' && tokens.length > 2) {
          out.push(...tokens.slice(2));
        }
        continue;
      }
      collectPathValues(value, out);
    }
    return out;
  }
  return out;
}

// ============================================================
// PUBLIC ENTRY POINTS (design points 5–7, fail-open)
// ============================================================

function allowResult(): LocalAccessResult {
  return { action: 'allow' };
}

/**
 * Classify a single path (as a non-recursive read/write target).
 * Relative paths are resolved against the context bases.
 */
export function classifySinglePath(path: string, ctx?: LocalAccessScopeContext): LocalAccessResult {
  try {
    if (!path || typeof path !== 'string') return allowResult();
    const bases = computeBases(ctx, []);
    const target = classifyResolved(path, ctx, bases, { recursive: false, copyLike: false });
    if (!target) return allowResult();
    return aggregateTargets([target]);
  } catch (error) {
    debug('[LocalAccessScope] fail-open (single path):', error);
    ctx?.onDebug?.(`local-access-scope fail-open (single path): ${String(error)}`);
    return allowResult();
  }
}

/**
 * Classify a bash command string (rule 02–04).
 * Parse failures fall back to whitespace tokenization plus conservative
 * blanket-scan regexes. Any internal error fails open.
 */
export function classifyBashCommand(command: string, ctx?: LocalAccessScopeContext): LocalAccessResult {
  try {
    if (!command || typeof command !== 'string' || !command.trim()) return allowResult();
    const cleaned = stripHerestrings(stripHeredocBodies(command));
    let result: LocalAccessResult;
    try {
      const cmds = unwrapCommands(parseCommandText(cleaned, 0), 0);
      result = analyzeCommandSequence(cmds, ctx ?? {});
    } catch (parseError) {
      // Parse failure or unsupported node → whitespace tokenization + regexes.
      const cmds = unwrapCommands(tokenizeFallback(cleaned), 0);
      result = analyzeCommandSequence(cmds, ctx ?? {});
      if (result.action !== 'block' && fallbackBlanketHit(cleaned)) {
        return { action: 'block', reason: LOCAL_ACCESS_GUIDANCE.blanketScan, targets: [command.trim()] };
      }
    }
    return result;
  } catch (error) {
    debug('[LocalAccessScope] fail-open (bash):', error);
    ctx?.onDebug?.(`local-access-scope fail-open (bash): ${String(error)}`);
    return allowResult();
  }
}

/**
 * Classify a tool call. `Bash` goes through command analysis; file tools and
 * the five path-carrying session tools go through the path-key tables.
 * Multiple paths → strictest result, all personal folders listed (rule 04).
 */
export function classifyLocalToolCall(
  toolName: string,
  input: Record<string, unknown> | null | undefined,
  ctx?: LocalAccessScopeContext
): LocalAccessResult {
  try {
    if (!toolName || typeof toolName !== 'string') return allowResult();
    if (!input || typeof input !== 'object') return allowResult();

    if (isBashTool(toolName)) {
      const command = input.command;
      if (typeof command !== 'string') return allowResult();
      return classifyBashCommand(command, ctx);
    }

    const paths = collectToolPathValues(toolName, input);
    if (paths.length === 0) return allowResult();

    const bases = computeBases(ctx, []);
    const targets: InternalTarget[] = [];
    for (const path of paths) {
      const target = classifyResolved(path, ctx, bases, { recursive: false, copyLike: false });
      if (target) targets.push(target);
    }
    return aggregateTargets(targets);
  } catch (error) {
    debug('[LocalAccessScope] fail-open (tool call):', error);
    ctx?.onDebug?.(`local-access-scope fail-open (tool call): ${String(error)}`);
    return allowResult();
  }
}

/**
 * Heuristic scan of script text (rule 04, script sandbox): same path
 * literals plus common home-recursive spellings after `~`/home-var expansion.
 */
export function classifyScriptText(script: string, ctx?: LocalAccessScopeContext): LocalAccessResult {
  try {
    if (!script || typeof script !== 'string' || !script.trim()) return allowResult();
    const targets: InternalTarget[] = [];

    for (const pattern of FALLBACK_BLANKET_PATTERNS) {
      if (pattern.test(script)) {
        targets.push({ raw: script.slice(0, 120), display: script.slice(0, 120), kind: 'blanket' });
        break;
      }
    }

    const bases = computeBases(ctx, []);
    const tokens = script.split(/[\s'"`;|&<>()[\]{}]/);
    for (const token of tokens) {
      if (!token || !isPathLikeToken(token)) continue;
      const target = classifyResolved(token, ctx, bases, { recursive: false, copyLike: false });
      if (target) targets.push(target);
    }
    return aggregateTargets(targets);
  } catch (error) {
    debug('[LocalAccessScope] fail-open (script text):', error);
    ctx?.onDebug?.(`local-access-scope fail-open (script text): ${String(error)}`);
    return allowResult();
  }
}

/**
 * Resolve the target of the last `cd` in a command so the session can store
 * it (rule 04 / LAS-25). Returns the normalized absolute path, or undefined
 * when the command contains no usable `cd`.
 */
export function deriveLastCdTarget(command: string, ctx?: LocalAccessScopeContext): string | undefined {
  try {
    if (!command || typeof command !== 'string' || !command.trim()) return undefined;
    const cleaned = stripHerestrings(stripHeredocBodies(command));
    let cmds: SimpleCommand[];
    try {
      cmds = unwrapCommands(parseCommandText(cleaned, 0), 0);
    } catch {
      cmds = unwrapCommands(tokenizeFallback(cleaned), 0);
    }
    const cdCandidates: string[] = [];
    let last: string | undefined;
    for (const cmd of cmds) {
      const name = basenameOf(stripSurroundingQuotes(cmd.name ?? '')).toLowerCase();
      if (name !== 'cd') continue;
      updateCdState(cmd.args, { ...ctx, lastCdTarget: ctx?.lastCdTarget }, cdCandidates);
      last = cdCandidates[0] ?? last;
    }
    return last;
  } catch (error) {
    debug('[LocalAccessScope] deriveLastCdTarget failed:', error);
    return undefined;
  }
}

/**
 * POO-412: ASCII punctuation after which a path spelling may start inside a
 * whitespace token. Fullwidth punctuation and any non-ASCII character are
 * boundaries too (see {@link isDesignationBoundaryChar}). ASCII `:` is
 * deliberately absent — URLs (`https://…`) must not be split into
 * `/`-leading fragments, and `file:/…` stays whole (a known limitation).
 */
const DESIGNATION_START_DELIMITERS = new Set([';', ',', '(', ')', '[', ']', '{', '}', '"', "'", '`']);

/**
 * POO-412 (review R1): whether a character can BEGIN a path spelling —
 * checked on the candidate start BEFORE anything is sliced, so a 50k-char
 * CJK token costs one O(n) scan instead of an O(n²) slice-and-test at every
 * offset. Letters admit drive-letter spellings (`C:/…`); `isPathLikeToken`
 * filters the false positives downstream.
 */
function canBeginAPath(ch: string): boolean {
  return ch === '/' || ch === '~' || ch === '$' || ch === '%' || /^[A-Za-z]$/.test(ch);
}

/**
 * POO-412 (review R1): whether a path may start right AFTER this character
 * inside a whitespace token — after a delimiter punctuation character, or
 * after any non-ASCII character (covers CJK glued directly onto a path,
 * e.g. `帮我看~/Downloads/a.pdf`, with no punctuation at all).
 */
function isDesignationBoundaryChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (code >= 128) return true;
  return DESIGNATION_START_DELIMITERS.has(ch);
}

/**
 * POO-412 (review R3): upper bound for ONE candidate slice. A real path
 * spelling never exceeds PATH_MAX (4096 on Linux, 1024 on macOS). Under the
 * one-path-run scan every start also advances the resume pointer past the
 * consumed run (by the whole window when the run fills it), so a
 * pathological token (`是/否` repeated thousands of times) costs
 * O(window) per start and at most ~n/window starts instead of an O(n²)
 * slice-and-test at every interior offset. Whole path-shaped tokens are
 * exempt (a single candidate, already linear).
 */
const MAX_DESIGNATION_SLICE = 4096;

/**
 * POO-412 (review R4): fullwidth clause punctuation. Review R5 pinned its
 * two roles inside {@link endOfPathRun}: a mark directly followed by a path
 * start (`a.txt，~/Documents/b.txt`) — or met inside a run that has not
 * seen an ASCII letter/digit yet (`是/否的问题，文件在…`) — SEPARATES and
 * ends the path before it, while a mark whose glued prose continues a
 * spelling belongs to the NAME (`移动硬盘：备份/…`, `会议纪要：第3版.docx`,
 * `Backup。旧/…`).
 */
const DESIGNATION_CLAUSE_PUNCTUATION = new Set(['，', '。', '；', '：', '！', '？', '、']);

/**
 * POO-412 (review R4): ASCII brackets stay matched INSIDE a path run — they
 * are filename characters (`~/a[1].pdf`, `a(1).pdf`, `{x}/y`). An UNMATCHED
 * closing bracket belongs to the outer text closing around the path
 * (`(~/Desktop/a.txt)`) and ends the run before it. Fullwidth brackets
 * never participate: they are ordinary non-ASCII run characters.
 */
const DESIGNATION_OPEN_BRACKETS = new Set(['(', '[', '{']);
const DESIGNATION_CLOSE_TO_OPEN: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

/**
 * POO-412 (review R5): the three ASCII characters a path spelling may START
 * with — `/…`, `~/…`, `$HOME/…`. Met directly after a clause mark inside a
 * run, the mark is a separator, not part of the name.
 */
const DESIGNATION_PATH_START_CHARS = new Set(['/', '~', '$']);

/** Whether `ch` (possibly past the end of the slice) can begin a spelling. */
function isDesignationPathStartChar(ch: string | undefined): boolean {
  return ch !== undefined && DESIGNATION_PATH_START_CHARS.has(ch);
}

/**
 * POO-412 (review R5): a character that CONTINUES a path spelling once it
 * has started — `/`, an ASCII letter/digit, `.`, `_` or `-`. Everything
 * else is decided by the rules of {@link endOfPathRun} (clause punctuation,
 * brackets, quotes) or is prose.
 */
const DESIGNATION_PATH_CONTINUATION = /[A-Za-z0-9/._-]/;

/** Whether `ch` (possibly past the end of the slice) continues a spelling. */
function isDesignationPathContinuation(ch: string | undefined): boolean {
  return ch !== undefined && DESIGNATION_PATH_CONTINUATION.test(ch);
}

/**
 * POO-412 (review R5): characters that may appear INSIDE a path name —
 * continuations plus the home spellings (`~`, `$`) and the Windows/URL
 * leftovers (`%`, `:`). {@link endOfPathRun} rule 2 uses this to tell a NEW
 * `~`/`$` spelling from one glued onto a name.
 */
const DESIGNATION_NAME_CHARS = /[A-Za-z0-9/._~$%:-]/;

/**
 * ASCII letters and digits — the only characters that arm the prose cut of
 * {@link endOfPathRun} (a run with none of them seen yet is natural
 * language around a slash, `是/否的问题，…`).
 */
const DESIGNATION_ASCII_ALNUM = /[A-Za-z0-9]/;

/**
 * POO-412 (review R5): a text ending in an EXTENSION — a dot plus 1-8
 * ASCII letters. When the text before a cut position ends like this the
 * file name is already complete and whatever follows is prose
 * (`~/Desktop/a.pdf的内容`).
 */
const DESIGNATION_FILE_EXTENSION = /\.[A-Za-z]{1,8}$/;

/**
 * POO-412 (review R5): skip the prose that starts at `s[i]` and return the
 * index of the first character after it. Prose here means contiguous
 * non-ASCII text that is not clause punctuation, plus any ASCII bracket
 * group or quoted group directly glued to it (the way a Chinese sentence
 * wraps a parenthetical or a quoted word). Reaching the end of `s` inside
 * such a group (unclosed bracket, unclosed quote) consumes the rest.
 */
function skipProse(s: string, i: number): number {
  for (;;) {
    const ch = s[i] ?? '';
    if (ch.charCodeAt(0) >= 128 && !DESIGNATION_CLAUSE_PUNCTUATION.has(ch)) {
      i++;
      continue;
    }
    if (DESIGNATION_OPEN_BRACKETS.has(ch)) {
      let depth = 1;
      i++;
      while (i < s.length && depth > 0) {
        const inner = s[i] ?? '';
        if (DESIGNATION_OPEN_BRACKETS.has(inner)) {
          depth++;
        } else if (DESIGNATION_CLOSE_TO_OPEN[inner] !== undefined) {
          depth--;
        }
        i++;
      }
      // An unclosed group swallows the remainder of the string.
      if (depth > 0) return s.length;
      continue;
    }
    if (DESIGNATION_CLOSE_TO_OPEN[ch] !== undefined) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i++;
      while (i < s.length && s[i] !== quote) i++;
      if (i >= s.length) return s.length;
      i++;
      continue;
    }
    return i;
  }
}

/**
 * POO-412 (review R4, R5): where does the ONE path run that STARTS at
 * `slice[0]` end? Returns `[end, resumeAt)` — `end` is the exclusive index
 * of the run (its clean prefix is `slice.slice(0, end)`), `resumeAt` the
 * index where scanning for the NEXT path may continue (`slice.length` when
 * the run swallowed the whole slice: no further start in this token).
 *
 * The scan walks the slice once and ends the run at PROSE, never inside a
 * name. Per character:
 * - ASCII letters/digits are name characters and arm the prose cut;
 * - a `~`/`$` whose previous character is NOT a name character starts a NEW
 *   path (`~` never sits mid-name in a real spelling: `…a.pdf~/Documents/…`,
 *   `and(~/Documents/b.txt)`);
 * - opening ASCII brackets are filename characters until matched;
 * - a closing bracket that matches the innermost open one is part of the
 *   name (`~/a[1].pdf`, `备份(旧)/x`); with nothing open it closes a group
 *   opened BEFORE the path (`(~/Desktop/a.txt)and…`); mismatched with a
 *   continuation character following, it stays inside the name (`a(1]/…`);
 * - an ASCII quote stays inside a quoted name when a continuation character
 *   follows (`~/Desktop/"a"/x.pdf` — the main loop strips it from the clean
 *   prefix), otherwise it ends the run;
 * - any other ASCII character is a name character;
 * - clause punctuation ends the run when directly followed by a path start
 *   (`a.txt，~/Documents/b.txt`) or when no ASCII letter/digit was seen yet
 *   (`是/否的问题，文件在…`); otherwise {@link skipProse} skips the glued
 *   prose and the mark is part of the name exactly when that prose
 *   continues a spelling (`移动硬盘：备份/…`, `会议纪要：第3版.docx`);
 * - a non-ASCII run preceded by a non-alphanumeric belongs to the name
 *   (`/备份盘/`, `（终稿）`, `【紧急】`); preceded by an ASCII letter/digit
 *   it is the PROSE CUT: an extension ending before the cut (`a.pdf的…`),
 *   a following clause mark (`报告.pdf，谢谢`) or prose that does not
 *   continue a spelling all end the run, while `Desktop旧/`, `备份(旧)/`,
 *   `Backup盘/` continue the name.
 *
 * Reaching the slice end means the entire slice is one run.
 *
 * Returns `[end, resumeAt, endsAtQuoteOrEmptyBracket]`. The third flag is
 * true ONLY for the two cuts that can leave a clean prefix ending in `/`
 * right after a folder whose parent the user never spelled on its own: an
 * ASCII quote with no path continuation after it, or a closing bracket with
 * nothing left open (`~/Desktop/"报告.pdf"` → prefix `~/Desktop/`). The
 * main loop skips registering that bare parent (POO-412 review); every
 * other end reason reports false.
 */
function endOfPathRun(slice: string): [number, number, boolean] {
  // Stack of currently open ASCII brackets inside the run, and whether an
  // ASCII letter/digit has been seen so far (arms the prose cut).
  const openBrackets: string[] = [];
  let seenAlnum = false;
  for (let j = 1; j < slice.length; j++) {
    const ch = slice[j] ?? '';
    const prev = slice[j - 1] ?? '';
    // ASCII letters/digits: name characters.
    if (DESIGNATION_ASCII_ALNUM.test(ch)) {
      seenAlnum = true;
      continue;
    }
    // A home spelling whose previous character is not a name character is
    // the start of a NEW path — the run ends right before it.
    if ((ch === '~' || ch === '$') && !DESIGNATION_NAME_CHARS.test(prev)) return [j, j, false];
    if (DESIGNATION_OPEN_BRACKETS.has(ch)) {
      openBrackets.push(ch);
      continue;
    }
    const matchingOpen = DESIGNATION_CLOSE_TO_OPEN[ch];
    if (matchingOpen !== undefined) {
      // A bracket that closes the innermost open one is part of the name.
      if (openBrackets[openBrackets.length - 1] === matchingOpen) {
        openBrackets.pop();
        continue;
      }
      // With nothing open it closes a group opened before this path — one
      // of the two cuts flagged to the main loop: a folder spelling still
      // open here (`(~/Desktop/)…`) leaves a clean prefix ending in `/`,
      // i.e. exactly the bare parent folder.
      if (openBrackets.length === 0) return [j, j + 1, true];
      // Mismatched but a continuation follows: a name like `a(1]/…`.
      if (isDesignationPathContinuation(slice[j + 1])) continue;
      return [j, j + 1, false];
    }
    // An ASCII quote belongs to a quoted name when a continuation
    // character follows; otherwise it ends the run before the quote — the
    // other cut flagged to the main loop: a folder spelling still open here
    // (`~/Desktop/"报告…`) leaves a clean prefix ending in `/`, i.e.
    // exactly the bare parent folder.
    if (ch === '"' || ch === "'" || ch === '`') {
      if (isDesignationPathContinuation(slice[j + 1])) continue;
      return [j, j + 1, true];
    }
    // Any other ASCII character is a name character.
    if (ch.charCodeAt(0) < 128) continue;
    if (DESIGNATION_CLAUSE_PUNCTUATION.has(ch)) {
      // A mark directly before a spelling separates the sentence.
      if (isDesignationPathStartChar(slice[j + 1])) return [j, j + 1, false];
      // No letter/digit seen yet: natural language around a slash.
      if (!seenAlnum) return [j, j + 1, false];
      // The prose after the mark decides: when the text before the mark
      // already ends in an extension, or the skipped prose does not
      // continue a spelling, the mark separates the sentence.
      const m = skipProse(slice, j + 1);
      if (DESIGNATION_FILE_EXTENSION.test(slice.slice(0, j)) || !isDesignationPathContinuation(slice[m])) return [j, m, false];
      // `移动硬盘：备份/…` — the mark is part of the name.
      j = m - 1;
      continue;
    }
    // A contiguous non-ASCII run that is not clause punctuation. A cut
    // position needs an ASCII letter/digit right before the run — CJK
    // after a slash or punctuation inside a filename is never one.
    let runEnd = j;
    while (runEnd < slice.length) {
      const runChar = slice[runEnd] ?? '';
      if (runChar.charCodeAt(0) < 128 || DESIGNATION_CLAUSE_PUNCTUATION.has(runChar)) break;
      runEnd++;
    }
    if (!DESIGNATION_ASCII_ALNUM.test(prev)) {
      // `/备份盘/`, `（终稿）`, `【紧急】` — part of the name.
      j = runEnd - 1;
      continue;
    }
    // The cut: the file name is already complete (`a.pdf的内容`).
    if (DESIGNATION_FILE_EXTENSION.test(slice.slice(0, j))) return [j, runEnd, false];
    // A separator follows the prose run (`报告.pdf，谢谢`).
    if (DESIGNATION_CLAUSE_PUNCTUATION.has(slice[runEnd] ?? '')) return [j, runEnd, false];
    // Skip any bracket/quote groups glued to the prose run.
    const m = skipProse(slice, runEnd);
    if (!isDesignationPathContinuation(slice[m])) return [j, m, false];
    // `Desktop旧/`, `备份(旧)/`, `Backup盘/` — part of the name.
    j = m - 1;
  }
  return [slice.length, slice.length, false];
}

/**
 * POO-365 unit 2: extract the path-shaped words of a HUMAN-WRITTEN message
 * (rule 01 — "在人写的消息里贴出它的完整路径"). Purely lexical; the caller
 * feeds the result into a session {@link DesignationStore}. Only strict path
 * spellings count (`/…`, `~/…`, `$HOME/…`, `$USER/…`, `%USERPROFILE%…`,
 * drive letters) — natural-language mentions of a folder never match.
 *
 * POO-412 (review R4, R5): the scan is ONE PATH RUN AT A TIME. A run may
 * begin (a) at the start of a whitespace token whose beginning is already a
 * path spelling — that token (quote-stripped) is designated whole — or (b)
 * mid-token after a boundary character ({@link isDesignationBoundaryChar})
 * when the character there can begin a spelling ({@link canBeginAPath}).
 * From its start the run extends to where {@link endOfPathRun} says the
 * spelling ends — at PROSE, not inside the name: glued text after a
 * completed extension (`a.pdf的内容，重点看第1章`) or a separator clause
 * mark ends the run, CJK that continues a name (`备份(旧)/`, `Desktop旧/`)
 * does not, and an earlier `中文/中文` fragment cannot swallow a later
 * spelling (`是/否的问题，文件在~/Desktop/a.pdf`). NO new start is
 * generated inside the consumed range (the resume pointer): one run yields
 * at most two candidates — the whole run (inert when it carries glued
 * prose) and its clean prefix (quotes stripped). Fullwidth brackets inside
 * a filename are filename characters, so a pasted spelling like
 * `~/Desktop/【紧急】报告.pdf` designates the FILE, and a volume-prefixed
 * home spelling (`/Volumes/备份盘/Users/<user>/Desktop`) cannot
 * re-designate `/Users/<user>/Desktop` as a second path.
 *
 * Accepted tradeoffs (conservative direction):
 * - Two absolute spellings glued by a bare CJK conjunction with no space and
 *   no punctuation (`/Users/me/a.pdf和/Users/me/b.pdf`) count as ONE run and
 *   designate nothing usable — literally indistinguishable from a name like
 *   `Backup盘/Users/me/Documents`. `~/` spellings are unaffected (the
 *   conjunction is prose before the next run).
 * - A path followed directly by CJK prose (`检查一下~/Desktop有没有多余文件`)
 *   DOES designate `~/Desktop` — the user wrote that folder's spelling
 *   verbatim, which is exactly what rule 01/17 mean by a designation.
 *
 * The home directory itself and any of its ancestors (`~`, `~/`, `$HOME`,
 * `/Users`, `/`, …) are NEVER returned — such a spelling in a sentence would
 * otherwise designate the whole home territory and silently disable the
 * guard inside it. Concrete paths UNDER home keep designating. Attachments
 * and the selected working directory enter the store through the user's
 * explicit action elsewhere and are unaffected.
 */
export function extractDesignatedPathTokens(text: string): string[] {
  try {
    if (!text || typeof text !== 'string') return [];
    const out: string[] = [];
    const seen = new Set<string>();
    // Trailing delimiters (ASCII and fullwidth) ride along when a message
    // glues punctuation onto the path; the path itself ends before them.
    // Review R2: closing curly quotes, the closing angle quote and the
    // backtick strip too (opening marks are boundaries / pre-split already).
    const trailing = /[.,;:!?)\]}'"`，。；！？、：）】」』》〉”’]+$/u;
    const register = (candidate: string, requireDeep: boolean): void => {
      const token = stripSurroundingQuotes(candidate).replace(trailing, '');
      if (!token || !isPathLikeToken(token)) return;
      // Review R3: cheap pre-filter for LONG candidates before the (more
      // expensive) normalization — a 500+ character run without a single
      // ASCII alphanumeric is prose around slashes (`是/否是/否…`), never a
      // path spelling. Short candidates keep the exact checks below.
      if (token.length > 512 && !/[A-Za-z0-9]/.test(token)) return;
      const norm = normalizeAccessPath(token);
      if (!norm || !isAbsoluteLike(norm) || norm === '/') return;
      // Review O3: a drive root (`C:/`, `C:\`) designates an entire disk.
      if (/^[A-Za-z]:\/$/.test(norm)) return;
      // Review R1: a normalized candidate without a single ASCII
      // alphanumeric (`/否` out of `是/否`) is natural language around a
      // slash, not a path spelling.
      if (!/[A-Za-z0-9]/.test(norm)) return;
      // Review R1: a path may only START mid-token when the fragment is a
      // real location — a root-level remainder cut out of prose (`/baz` out
      // of a URL's `(bar)/baz`, `/否` out of `是/否`) designates nothing.
      // A pasted whole spelling (`/tmp`) keeps designating.
      if (requireDeep && norm.split('/').filter(Boolean).length < 2) return;
      // POO-412: never designate a home root or anything ABOVE it —
      // `isLocalPathWithin(homeRoot, norm)` is true exactly when `norm` is
      // the home root itself or one of its ancestors.
      if (homeRoots().some((h) => isLocalPathWithin(h, norm))) return;
      const key = foldPath(norm);
      if (seen.has(key)) return;
      seen.add(key);
      out.push(norm);
    };
    for (const rawToken of text.split(/\s+/)) {
      if (!rawToken) continue;
      // Review R4: a whitespace token that BEGINS with a path spelling is
      // ONE path run — fullwidth brackets/parentheses are legal filename
      // characters (`~/Desktop/【紧急】报告.pdf`). Its first run works on the
      // quote-stripped text; interior runs continue on the raw token.
      const whole = stripSurroundingQuotes(rawToken);
      const wholeIsPath = !!whole && isPathLikeToken(whole);
      // Positions below `resume` sit inside a run an earlier start already
      // consumed — this is what kills twin paths: one spelling never spawns
      // a second candidate for its home-territory tail.
      let resume = 0;
      for (let i = 0; i < rawToken.length; i++) {
        if (i < resume) continue;
        const atWholeStart = i === 0 && wholeIsPath;
        if (!atWholeStart && !(i > 0 && isDesignationBoundaryChar(rawToken[i - 1] ?? '') && canBeginAPath(rawToken[i] ?? ''))) continue;
        const useWhole = atWholeStart && whole !== rawToken;
        // The whole-token start slices the quote-stripped text; interior
        // starts slice the raw token at their own offset. Either way the
        // slice is windowed — a real spelling never exceeds PATH_MAX and
        // the resume pointer skips what a window drops.
        const base = useWhole ? whole : rawToken;
        const sliceStart = useWhole ? 0 : i;
        const slice = base.slice(sliceStart, Math.min(base.length, sliceStart + MAX_DESIGNATION_SLICE));
        let [end, resumeAt, endsAtQuoteOrEmptyBracket] = endOfPathRun(slice);
        // Review R5: a run that fills the window owns the rest of the
        // token — the tail the window dropped is the inert remainder of
        // the SAME run, so scanning must not resume inside it.
        if (sliceStart + slice.length < base.length && end >= slice.length) {
          resumeAt = base.length - sliceStart;
        }
        // The whole run is designated (a no-op when register's filters
        // reject it); the clean prefix is the actual path spelling — with
        // glued prose cut off (`~/Downloads/a.pdf的内容`) and ASCII quotes
        // stripped out of a quoted name (`~/Desktop/"a"/x.pdf`).
        register(slice, !atWholeStart);
        const clean = slice.slice(0, end).replace(/["'`]/g, '');
        // POO-412 review: ONLY when the run ended at an ASCII quote (no
        // continuation followed) or at an empty-stack closing bracket can
        // `clean` be just the folder spelling with its trailing `/`
        // (`~/Desktop/"报告.pdf"` → `~/Desktop/`). Registering it would
        // designate exactly the PARENT folder, which the user never spelled
        // — fail-open — so the prefix is skipped in exactly that case.
        // Every other end reason keeps it: a clause mark after the folder's
        // `/` (`~/Desktop/，谢谢`) still names the folder the user wrote.
        const cleanIsBareParent = endsAtQuoteOrEmptyBracket && clean.endsWith('/');
        if (!cleanIsBareParent && (end < slice.length || clean !== slice.slice(0, end))) register(clean, !atWholeStart);
        // `resume` stays in RAW-token coordinates: a quote-wrapped whole
        // spelling sits at an offset inside the raw token.
        resume = (useWhole ? rawToken.indexOf(whole) : i) + resumeAt;
      }
    }
    return out;
  } catch (error) {
    debug('[LocalAccessScope] extractDesignatedPathTokens failed:', error);
    return [];
  }
}
