/**
 * Local File Access Scope Guard (POO-365 / POO-425)
 *
 * Pure lexical classifier that decides whether a tool call touches locations
 * outside the session's own territory. Every result is `allow`, or `confirm`
 * carrying ONE `target` that names what the user must approve. The classifier
 * is mode-agnostic and never blocks: the pipeline shows a card for confirms
 * in attended sessions, and unattended sessions (automations, sub-sessions)
 * turn the same confirm into a refusal upstream.
 *
 * 不用问 (allow):
 * - own territory — session dir, workspace dir, ~/.polo-ai, the session's own
 *   project dir under ~/Polo/项目文件, the user-selected working directory,
 *   attachment locations, explicitly designated paths (structural sources;
 *   a source equal to home or one of its ancestors never counts)
 * - personal folders — ~/Desktop, ~/Documents, ~/Downloads and non-startup
 *   /Volumes mounts; the attended pipeline passes these through without a
 *   card in every mode (macOS shows its own TCC prompt on first touch), the
 *   classifier still reports them so unattended sessions can refuse
 * - remembered grant roots (session-level and project-level, merged by the
 *   caller) — the target sits at or under a remembered root
 * - literal designations — the target itself or one of its ancestors is
 *   spelled verbatim in one of the user's own recent messages; applied to
 *   app folders and other projects only (「用户亲手给的」的位置不问)
 *
 * 先问 (confirm + target):
 * - `personal_folder` — one of the folders above
 * - `app_folder`      — one app's data folder (chat apps, mail, browsers,
 *   cloud drives, credential stores; catalog in `app-data-locations.ts`)
 * - `other_project`   — another project's directory under ~/Polo/项目文件
 * - `computer_search` — recursive traversal rooted at home or any of its
 *   ancestors, ~/Library, an app-data catalog parent, the project-files root
 *   or the startup volume; `mdfind` without `-onlyin`; recursive copy /
 *   archive / delete sourced at one of those roots. Never skipped by
 *   designations or remembered grants — searching the whole machine always
 *   asks.
 *
 * 免问 never applies to home itself or anything above it, so a whole-home
 * sweep always asks even when home is the working directory.
 *
 * 无人值守: unattended sessions do not consult remembered grants and turn
 * every confirm into a refusal with a reason (agent side + host defense);
 * this file stays unattended-agnostic.
 *
 * Classification is purely lexical: no existence checks, no realpath
 * resolution — except for the home directory itself, which is recognized in
 * both its homedir() and realpath spellings. Comparisons are case-insensitive
 * on macOS and Windows.
 *
 * Design contract: the guard must never break the tool pipeline. Any
 * unexpected internal error results in `allow` plus a debug log (fail-open).
 */

/// <reference path="../bash-parser.d.ts" />
import bashParser from 'bash-parser';
import { homedir } from 'node:os';
import { realpathSync, readdirSync, statSync } from 'node:fs';
import { debug } from '../../utils/debug.ts';
import { matchAppDataLocation, APP_DATA_LOCATIONS, type AppDataPlatform, type AppDataMatch } from './app-data-locations.ts';
import { defaultLooseAncestors, isDesignated, prepareContext, type PreparedDesignationContext } from './literal-designation.ts';
import { commandHead, splitCommandSegments } from './command-head.ts';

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

/** Plain-language display name of each personal folder (card / refusal copy). */
const PERSONAL_FOLDER_LABELS: Record<string, string> = {
  Desktop: '桌面',
  Documents: '文稿',
  Downloads: '下载',
};

/** Card label for a whole-machine search (spec: 「搜整台电脑」). */
const COMPUTER_SEARCH_LABEL = '整台电脑';

/**
 * Guidance text for the model. POO-425: every model-facing refusal is
 * target-aware. The legacy `blanketScan` / `appData` / `otherProject` /
 * `denied` / `unattended` fields are gone — U6 migrated the Pi / Claude call
 * sites (and their tests) to these two fields.
 */
export const LOCAL_ACCESS_GUIDANCE = {
  /** POO-425: target-aware refusal after the user chose 不允许 (one conversation long). */
  requestDenied: (target: string) =>
    `User did not allow this. Do not access ${target} again in this conversation. ` +
    'Continue with what you have, or ask the user where the file probably is. ' +
    'Do not ask the user to attach or drag the file into the chat, or to paste its path.',
  /** POO-425: refusal of a catastrophic command after 不允许 — nothing was run. */
  catastrophicDenied: () =>
    'User did not allow this command, so it was not run. ' +
    'Do not run it again in this conversation and do not work around it with another command. ' +
    'Tell the user in plain words that nothing was deleted or changed, then continue with what you have.',
  /** POO-425: a catastrophic command in an unattended session (nobody can approve). */
  catastrophicUnattended: () =>
    'Unattended session: this command looks like an irreversible operation and nobody can approve it, so it was not run. ' +
    'Do not retry and do not work around it. Continue without it and say what was skipped.',
  /** POO-425: target-aware refusal for unattended sessions (nobody can answer). */
  unattendedRequest: (target: string) =>
    `Unattended session: ${target} needs the user's approval and nobody can answer. ` +
    'Do not retry and do not work around it. Continue without it and say what was skipped.',
} as const;

/** Commands whose arguments are text, never path operands (rule 04). */
const TEXT_ONLY_COMMANDS = new Set(['echo', 'printf', 'true', 'false', 'pwd', 'export', 'set', 'unset', 'alias']);

/** Value flags whose value is commit-/message-style text, never a path (rule 04). */
const MESSAGE_VALUE_FLAGS = new Set(['-m', '--message']);

/** Shell/eval wrappers whose `-c` string is re-parsed as a command. */
const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'eval']);

const MAX_PARSE_DEPTH = 8;

// ============================================================
// TYPES
// ============================================================

export type AccessAction = 'allow' | 'block' | 'confirm';

/**
 * What the user must approve (POO-425). Restricted results are always
 * `confirm` + one target; the classifier never produces `block` anymore —
 * unattended sessions convert the confirm into a refusal upstream.
 */
export interface LocalAccessTarget {
  kind: 'personal_folder' | 'app_folder' | 'other_project' | 'computer_search';
  /** Normalized absolute path of the grant / scan root. */
  root: string;
  /** Plain-language display name for the card (「微信」「项目「预算」」「整台电脑」「下载」). */
  label: string;
  /** `app_folder` only: the app's display name (e.g. 微信). */
  app?: string;
  /** `other_project` only: the other project's name. */
  project?: string;
  /** POO-425 (M5): `app_folder` only — stable display-name ID (renderers resolve localized names from it); absent for unknown containers. */
  appId?: string;
  /**
   * POO-425 (H1): the grant root is a SHARED parent directory (an app-data
   * catalog parent, the project-files root or one space directory) — the card
   * stays session-scoped, never persistable (「以后都不再问」一次会覆盖所有应用
   * /所有项目). Session memory still applies: its keys are exact paths.
   */
  parentDir?: boolean;
}

/**
 * Classification result for a tool call (POO-425 shape). `reason` and the
 * `block` action are legacy: the classifier no longer produces blocks, the
 * pipeline turns unattended confirms into refusals instead.
 */
export interface LocalAccessResult {
  action: AccessAction;
  /** Restricted target the user must approve (confirm results only). */
  target?: LocalAccessTarget;
  /**
   * POO-425 (L8): every restricted target of the same kind as `target` —
   * `cp -r ~/Library/Mail/V9 ~/Library/Messages/backup` touches TWO apps, and
   * the card names them all. Memory-side decisions keep per-root granularity.
   */
  sameKindTargets?: LocalAccessTarget[];
  /**
   * POO-425 (review r3 高): EVERY restricted `app_folder` / `other_project`
   * target of this call — including the kind that lost the strictest-kind
   * race — deduped by folded root, the primary kind (＝ `target.kind`) first,
   * the other kind after. The pipeline decides location memory PER ROOT
   * against this list, so a mixed-kind command
   * (`diff -rq <已允许的应用资料> <从未批准的别的项目>`) can no longer
   * pass whole on the covered kind's memory. Absent for `computer_search`
   * (搜盘卡优先、不吃任何记忆) and allow / personal results. `target` /
   * `sameKindTargets` keep their existing semantics.
   */
  locationTargets?: LocalAccessTarget[];
  /** Display paths of personal folders involved (legacy confirm-card field). */
  folders?: string[];
  /** English guidance text (legacy block field, no longer produced). */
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
  /** POO-425: last ~20 user-authored messages, verbatim — literal-path designation (「用户亲手给的」). */
  recentUserMessages?: string[];
  /** POO-425: caller-held designation cache (a `prepareContext` result); reused as the `previous` argument so message normalization is memoized across turns. */
  designationCache?: PreparedDesignationContext;
  /** POO-425: remembered grant roots (session-level + project-level merged by the caller), normalized absolute paths. A target at or under a remembered root is allowed — never for computer_search. */
  rememberedLocations?: string[];
  /** POO-425: platform override for the app-data catalog and literal designation (test seam; defaults to `process.platform`). */
  platform?: AppDataPlatform;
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
  kind: 'computer_search' | 'app_folder' | 'other_project' | 'personal' | 'allowed';
  /** Fully-formed approve target (computer_search / app_folder / other_project). */
  target?: LocalAccessTarget;
  /** Personal-folder display keys (~/Downloads, /Volumes/Backup …). */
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

/** Normalized homedir() spelling, cached. */
function homeDirPath(): string {
  try {
    return normalizeAccessPath(homedir());
  } catch {
    return '';
  }
}

/**
 * Realpath of the home directory (POO-425): computed once, falling back to
 * homedir() itself when realpath fails. `homeRoots` carries both spellings.
 */
let homeRealCache: string | undefined;

function homeRealPath(): string {
  if (homeRealCache !== undefined) return homeRealCache;
  try {
    homeRealCache = normalizeAccessPath(realpathSync(homedir()));
  } catch {
    homeRealCache = homeDirPath();
  }
  return homeRealCache;
}

/**
 * Home directory in both spellings: homedir() and its realpath.
 * realpath is used ONLY for the home directory itself.
 */
function homeRoots(): string[] {
  if (homeRootsCache) return homeRootsCache;
  const roots = new Set<string>();
  const h = homeDirPath();
  if (h && h !== '/') roots.add(h);
  const rp = homeRealPath();
  if (rp && rp !== '/') roots.add(rp);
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

/** Platform for catalog / designation decisions (explicit override, test seam). */
function activePlatform(ctx?: LocalAccessScopeContext): AppDataPlatform {
  return ctx?.platform ?? (process.platform as AppDataPlatform);
}

/** Expand one catalog entry's `~/…` root against the home directory. */
function expandCatalogRoot(root: string, home: string): string {
  if (root === '~') return home;
  if (root.startsWith('~/')) return `${home}/${root.slice(2)}`;
  return root;
}

/**
 * Match a path against the 「别的软件的资料」 catalog (POO-425 design point h,
 * `app-data-locations.ts`). perChild entries grant at the child directory, so
 * a whole catalog parent (~/Library/Containers …) matches nothing here —
 * `catalogParentRoots` covers that case for the whole-disk scan tier.
 */
function appDataMatch(p: string, ctx?: LocalAccessScopeContext): AppDataMatch | null {
  const home = homeDirPath();
  if (!home) return null;
  const homeReal = homeRealPath();
  return matchAppDataLocation(p, { platform: activePlatform(ctx), home, homeReal: homeReal || undefined });
}

/**
 * Exact catalog parent roots (per-child entries only): ~/Library/Containers,
 * ~/Library/Group Containers, … A recursive traversal rooted AT one of them
 * sweeps every app at once → computer_search; a root inside one app's own
 * folder is that app's card instead.
 */
const catalogParentRootsCache = new Map<string, { key: string; root: string; label: string; id?: string }[]>();

function catalogParentRoots(ctx?: LocalAccessScopeContext): { key: string; root: string; label: string; id?: string }[] {
  const platform = activePlatform(ctx);
  const home = homeDirPath();
  if (!home) return [];
  const cacheKey = `${platform}\n${home}`;
  const cached = catalogParentRootsCache.get(cacheKey);
  if (cached) return cached;
  const out: { key: string; root: string; label: string; id?: string }[] = [];
  for (const entry of APP_DATA_LOCATIONS) {
    if (entry.platform !== platform || !entry.perChild) continue;
    const root = expandCatalogRoot(entry.root, home);
    out.push({ key: foldPath(root), root, label: entry.label['zh-Hans'], ...(entry.id ? { id: entry.id } : {}) });
  }
  catalogParentRootsCache.set(cacheKey, out);
  return out;
}

interface PersonalFolderRoot {
  root: string;
  display: string;
  /** Plain-language name (桌面 / 文稿 / 下载). */
  label: string;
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
      out.push({ root, display: `~/${name}`, label: PERSONAL_FOLDER_LABELS[name] ?? name });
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

/** Whether `p` IS the home directory or one of its ancestors (/Users, / …). */
function isHomeOrAbove(p: string): boolean {
  return homeRoots().some((h) => isLocalPathWithin(h, p));
}

/**
 * Structural designations (rule 01): the session's DesignationStore. Roots
 * equal to home or one of its ancestors are ignored — making home the
 * working directory (or designating it) must never hand out the whole home
 * territory, so a whole-home sweep keeps asking.
 */
function storeHasDesignation(p: string, ctx?: LocalAccessScopeContext): boolean {
  const store = ctx?.designatedPaths;
  if (!store) return false;
  if (typeof (store as DesignatedPathStore).has === 'function') {
    if (!(store as DesignatedPathStore).has(p)) return false;
    // When the store can enumerate its roots, re-check without the
    // home-or-above ones; opaque stores are trusted (the collector never
    // stores home roots).
    if (typeof (store as DesignationStore).list === 'function') {
      const roots = (store as DesignationStore).list().map((r) => normalizeAccessPath(r)).filter((r) => r && !isHomeOrAbove(r));
      return roots.some((root) => isLocalPathWithin(p, root));
    }
    return true;
  }
  const list = store as readonly string[];
  return list.some((root) => {
    const norm = normalizeAccessPath(root);
    return norm && !isHomeOrAbove(norm) ? isLocalPathWithin(p, norm) : false;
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

/** Own territory (session dir, workspace, ~/.polo-ai, own project dir, working dir, attachments). */
function isOwnTerritory(p: string, ctx?: LocalAccessScopeContext): boolean {
  const roots: string[] = [...poloAiRoots()];
  const single = [ctx?.sessionDir, ctx?.workspaceDir, ctx?.projectLocalDir, ctx?.workingDirectory];
  for (const s of single) {
    if (s) {
      const norm = normalizeAccessPath(s);
      // POO-425: a structural source equal to home or above it is ignored —
      // workingDirectory=~ must not re-designate the home territory.
      if (norm && isAbsoluteLike(norm) && !isHomeOrAbove(norm)) roots.push(norm);
    }
  }
  for (const a of ctx?.attachmentPaths ?? []) {
    const norm = normalizeAccessPath(a);
    if (norm && isAbsoluteLike(norm) && !isHomeOrAbove(norm)) roots.push(norm);
  }
  return roots.some((root) => isLocalPathWithin(p, root));
}

/**
 * Remembered grant roots (POO-425): session-level and project-level grants,
 * merged into one list by the caller. A target at or under a remembered root
 * is allowed. The caller decides what enters the list — unattended sessions
 * pass nothing.
 */
function isWithinRememberedLocation(p: string, ctx?: LocalAccessScopeContext): boolean {
  const list = ctx?.rememberedLocations;
  if (!list || list.length === 0) return false;
  return list.some((root) => {
    const norm = normalizeAccessPath(root);
    return norm ? isLocalPathWithin(p, norm) : false;
  });
}

/** Loose ancestors for the literal designation: personal folders + non-startup volumes. */
function designationLooseAncestors(ctx?: LocalAccessScopeContext): string[] {
  const home = homeDirPath();
  if (!home) return [];
  const out = defaultLooseAncestors({ platform: activePlatform(ctx), home });
  const sv = getStartupVolumeName(ctx);
  for (const name of knownVolumeNames()) {
    if (!sv || !foldEqual(name, sv)) out.push(`/Volumes/${name}`);
  }
  return out;
}

/**
 * Literal-path designation (POO-425 design point g, rule 10): the target or
 * one of its ancestors is spelled verbatim in one of the user's own recent
 * messages. Purely lexical string containment with boundary checks via
 * `literal-designation.ts`; no tokenization, no natural-language guessing.
 * Structural sources are NOT passed — own territory is decided by
 * `isOwnTerritory`/`storeHasDesignation` before this runs. Errors inside the
 * designation module resolve to "not designated" (ask again) on its own.
 *
 * POO-425 (Q1 ruling, revised 2026-12-18): `floor` truncates the ancestor
 * chain. The floor follows the NATURE of the location (see
 * `designationFloor`): system-managed app data keeps the app root, so naming
 * `~/Library` / `~/Library/Containers` / `~/Library/Application Support`
 * never exempts ONE app under it, while chat-app folders INSIDE a personal
 * folder take that personal folder as the floor — naming `~/Documents` frees
 * exactly the entries under it (「~/Documents里面的企业微信文件」). Projects
 * keep the project directory. Personal folders and non-ask tiers don't reach
 * this check at all; their behavior is unchanged.
 */
function literalDesignated(p: string, ctx: LocalAccessScopeContext | undefined, floor?: string): boolean {
  const texts = ctx?.recentUserMessages;
  if (!texts || texts.length === 0) return false;
  const home = homeDirPath();
  if (!home) return false;
  const designationCtx = {
    platform: activePlatform(ctx),
    home,
    homeReal: homeRealPath() || undefined,
    texts,
    structuralRoots: [],
  };
  const opts = {
    looseAncestors: designationLooseAncestors(ctx),
    ...(floor ? { floor } : {}),
  };
  const prepared = ctx?.designationCache
    ? prepareContext(designationCtx, opts, ctx.designationCache)
    : prepareContext(designationCtx, opts);
  // POO-425 (L1): pass the SAME `opts` the context was prepared with —
  // `isDesignated` re-prepares with default options otherwise, dropping
  // `looseAncestors` (and now `floor`) on the floor.
  return isDesignated(p, prepared, opts).designated;
}

/**
 * POO-425 (Q1 ruling, revised): the designation floor by nature of the
 * location —
 * - app data under system-managed trees (`~/Library/…`, Windows
 *   `%APPDATA%`/`%LOCALAPPDATA%`/`~/AppData/…`, Linux dotfiles): the app root
 *   itself. Naming the catalog parent frees nothing beneath it.
 * - ask-tier entries INSIDE a personal folder (`~/Documents/WXWork`,
 *   Windows `Documents\WeChat Files` …): that personal folder root, so
 *   naming `~/Documents` frees exactly the entries under it. Reuses the
 *   classifier's own personal-folder match (`matchPersonalFolder`, incl.
 *   non-startup volumes) — no second path table.
 * - other projects: the project directory. H1's space / files-root targets
 *   keep their own root (their ancestors stay unmatchable).
 */
function designationFloor(target: LocalAccessTarget, ctx?: LocalAccessScopeContext): string {
  if (target.kind === 'app_folder') {
    const personal = matchPersonalFolder(target.root, ctx);
    if (personal) return personal.root;
  }
  return target.root;
}

/**
 * The other-project confirm target for a path under ~/Polo/项目文件: the
 * project directory (<root>/<space>/<project>) is the grant root. The root
 * itself and a space directory are SHARED parents (POO-425 H1): they grant at
 * their own directory — the space directory for a space-level hit, never a
 * pseudo "project" — with a generic display name and `parentDir` set, so the
 * card stays session-scoped (`rm -rf ~/Polo/项目文件/<space>` says what it
 * touches and its session key is that space directory, not the files root).
 */
function otherProjectTarget(p: string, ctx?: LocalAccessScopeContext): LocalAccessTarget | null {
  for (const root of projectFilesRoots()) {
    if (!isLocalPathWithin(p, root)) continue;
    const rest = p.slice(root.length).replace(/^\//, '');
    const segs = rest.length > 0 ? rest.split('/') : [];
    if (segs.length >= 2) {
      const project = segs[1] ?? '';
      return { kind: 'other_project', root: `${root}/${segs[0]}/${project}`, label: `项目「${project}」`, project };
    }
    if (segs.length === 1) {
      const space = segs[0] ?? '';
      return { kind: 'other_project', root: `${root}/${space}`, label: `空间 ${space} 的项目文件`, project: `空间 ${space} 的项目文件`, parentDir: true };
    }
    return { kind: 'other_project', root, label: '项目文件', project: '项目文件', parentDir: true };
  }
  return null;
}

/** The personal-folder target pieces for a matched path (display key for the legacy card, label for the new one). */
interface PersonalMatch {
  display: string;
  root: string;
  label: string;
}

function matchPersonalFolder(p: string, ctx?: LocalAccessScopeContext): PersonalMatch | null {
  for (const { root, display, label } of personalFolderRoots()) {
    if (isLocalPathWithin(p, root)) return { display, root, label };
  }
  // Removable / network volumes under /Volumes (startup volume excluded —
  // it is unfolded to `/` before this check).
  const f = foldPath(p);
  if (f.startsWith('/volumes/')) {
    const segs = p.split('/');
    const name = segs[2];
    if (name) {
      const sv = getStartupVolumeName(ctx);
      if (sv === undefined || !foldEqual(name, sv)) return { display: `/Volumes/${name}`, root: `/Volumes/${name}`, label: name };
    }
  }
  return null;
}

/**
 * The location tier of one normalized, startup-volume-unfolded base path —
 * WITHOUT the designation / remembered checks (those wrap this in
 * `classifyPathToken`). Order: app data → other project → personal → allowed.
 */
function classifyBaseLocation(p: string, ctx?: LocalAccessScopeContext): { target: LocalAccessTarget | null; personal?: PersonalMatch } {
  if (!p || !isAbsoluteLike(p)) return { target: null };
  const ad = appDataMatch(p, ctx);
  if (ad) {
    const label = ad.label['zh-Hans'];
    return { target: { kind: 'app_folder', root: ad.root, label, app: label, ...(ad.id ? { appId: ad.id } : {}) } };
  }
  // A per-child catalog parent hit directly (~/Library/Containers itself)
  // has no single owner app, but listing it still sweeps every app's names.
  // POO-425 (H1): this is a shared parent directory — the card names the
  // CATEGORY (「应用容器」) and stays session-scoped (`parentDir`).
  const home = homeDirPath();
  if (home) {
    for (const parent of catalogParentRoots(ctx)) {
      if (foldEqual(p, parent.root)) {
        return {
          target: {
            kind: 'app_folder',
            root: parent.root,
            label: parent.label,
            ...(parent.id ? { appId: parent.id } : {}),
            parentDir: true,
          },
        };
      }
    }
  }
  const other = otherProjectTarget(p, ctx);
  if (other) return { target: other };
  const personal = matchPersonalFolder(p, ctx);
  if (personal) {
    return {
      target: { kind: 'personal_folder', root: personal.root, label: personal.label },
      personal,
    };
  }
  return { target: null };
}

/**
 * POO-425: roots whose recursive traversal reads the whole machine's layout —
 * home ancestors, ~/Library, an app-data catalog parent, the project-files
 * root (or anything above it), the startup volume. A root inside ONE app's
 * folder or ONE other project is that location's own card, not this tier.
 */
function isComputerSearchRoot(base: string, ctx?: LocalAccessScopeContext): boolean {
  const p = unfoldStartupVolume(base, ctx);
  if (!p) return false;
  if (isHomeOrAbove(p)) return true;
  for (const h of homeRoots()) {
    if (foldEqual(p, lexJoin(h, 'Library'))) return true;
  }
  for (const parent of catalogParentRoots(ctx)) {
    if (foldEqual(p, parent.root)) return true;
  }
  for (const root of projectFilesRoots()) {
    if (foldEqual(p, root) || isLocalPathWithin(root, p)) return true;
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

/** Whole-machine search target; `root` is the enumerated root being swept (or `/` when unbound, e.g. bare mdfind). */
function computerSearchTarget(raw: string, root = '/'): InternalTarget {
  return {
    raw,
    display: normalizeAccessPath(raw) || raw,
    kind: 'computer_search',
    target: { kind: 'computer_search', root, label: COMPUTER_SEARCH_LABEL },
  };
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
 * Classify one raw path token in command/tool context (POO-425 decision
 * order): ① recursive traversal of home or above → computer_search (never
 * skippable) → ② structural sources → allow → location tier with ③ literal
 * designation (app folders & other projects only) and remembered grant roots
 * (never for computer_search) → ④ any other whole-disk root under recursion →
 * computer_search → ⑤ the location's own confirm target.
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

  // ① Recursive traversal rooted at home or any of its ancestors always
  // asks — designations, memories and working directories never cover the
  // home territory itself.
  if (opts.recursive && isHomeOrAbove(base)) {
    return computerSearchTarget(raw, base);
  }

  // ② Structural sources (explicit designations + own territory) → allow.
  if (storeHasDesignation(base, ctx) || isOwnTerritory(base, ctx)) {
    return allowedTarget(raw);
  }

  // Location tier of the base path (app data → other project → personal).
  const location = classifyBaseLocation(base, ctx);
  const wholeDiskScan = opts.recursive && isComputerSearchRoot(base, ctx);

  // ③ Literal-path designation applies to the two ask-tier location kinds:
  // a path the user spelled in their own messages is 「用户亲手给的」. It is
  // skipped for whole-disk scan roots — a recursive sweep of a catalog
  // parent stays a computer search even when the user named that folder.
  // POO-425 (Q1, revised): the ancestor chain stops at the designation floor
  // — the app root under system-managed trees, the hosting personal folder
  // for entries inside ~/Desktop|Documents|Downloads|volumes, the project
  // directory for other projects (see `designationFloor`).
  if (
    !wholeDiskScan &&
    (location.target?.kind === 'app_folder' || location.target?.kind === 'other_project') &&
    literalDesignated(base, ctx, designationFloor(location.target, ctx))
  ) {
    return allowedTarget(raw);
  }

  // Remembered grant roots (session + project, merged by the caller) allow
  // the ask-tier locations; a whole-disk scan never consults them.
  if (!wholeDiskScan && location.target && isWithinRememberedLocation(location.target.root, ctx)) {
    return allowedTarget(raw);
  }

  // ④ Any other whole-disk root under recursive traversal → computer_search.
  if (wholeDiskScan) {
    return computerSearchTarget(raw, base);
  }

  // ⑤ Restricted locations → their own confirm target.
  if (location.target?.kind === 'app_folder' || location.target?.kind === 'other_project') {
    return { raw, display: base, kind: location.target.kind, target: location.target };
  }
  if (location.personal) {
    return personalFoldersTarget(raw, [location.personal.display], ctx);
  }

  // Glob-specific rules (unchanged behavior, retargeted to the new tiers).
  if (glob) {
    // `~/Library/*` sweeps every library location regardless of recursion.
    if (homeRoots().some((h) => foldEqual(base, lexJoin(h, 'Library')))) {
      return computerSearchTarget(raw, base);
    }
    // `/Volumes/*` reads the roots of every mounted volume.
    if (foldEqual(base, '/Volumes')) {
      return personalFoldersTarget(raw, volumeFolderList(ctx), ctx);
    }
    // Home-level glob (~/*) in a non-recursive command reads the contents of
    // the personal folders on the first level.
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
  computer_search: 5,
  app_folder: 4,
  other_project: 3,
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

/** The personal-folder approve target for a legacy display key (`~/Downloads`). */
function personalTargetOfDisplay(display: string): LocalAccessTarget {
  const root = normalizeAccessPath(display) || display;
  const name = root.split('/').filter(Boolean).pop() ?? display;
  const known = personalFolderRoots().find((pf) => foldEqual(pf.root, root));
  return { kind: 'personal_folder', root, label: known?.label ?? name };
}

function aggregateTargets(targets: InternalTarget[]): LocalAccessResult {
  const rawTargets: string[] = [];
  let computerSearch: InternalTarget | null = null;
  const appFolders: InternalTarget[] = [];
  const otherProjects: InternalTarget[] = [];
  const folders = new Map<string, string>();

  for (const t of targets) {
    rawTargets.push(t.raw);
    if (t.kind === 'computer_search') {
      computerSearch = computerSearch ?? t;
    } else if (t.kind === 'app_folder') {
      appFolders.push(t);
    } else if (t.kind === 'other_project') {
      otherProjects.push(t);
    } else if (t.kind === 'personal') {
      for (const f of t.folders ?? []) {
        const key = foldPath(normalizeAccessPath(f) || f);
        if (!folders.has(key)) folders.set(key, f);
      }
    }
  }

  // POO-425 (review r3 高): every restricted location of the call — the
  // primary kind first, the other kind after, deduped by folded root. Only
  // targets that SURVIVED classification land in the two lists; allowed ones
  // (own territory, designated, remembered) were never collected here.
  const locationTargetsOf = (primary: 'app_folder' | 'other_project'): LocalAccessTarget[] => {
    const primaryList = primary === 'app_folder' ? appFolders : otherProjects;
    const secondaryList = primary === 'app_folder' ? otherProjects : appFolders;
    const out: LocalAccessTarget[] = [];
    const seen = new Set<string>();
    for (const t of [...primaryList, ...secondaryList]) {
      const target = t.target;
      if (!target) continue;
      const key = foldPath(normalizeAccessPath(target.root) || target.root);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(target);
    }
    return out;
  };

  // Restricted results are always `confirm` + one target; the pipeline turns
  // them into cards (attended) or refusals (unattended). POO-425 (L8): the
  // card also carries EVERY target of the same kind — `cp -r ~/Library/Mail
  // ~/Library/Messages` touches two apps and the main sentence names both.
  if (computerSearch?.target) {
    return { action: 'confirm', target: computerSearch.target, targets: rawTargets };
  }
  if (appFolders.length > 0) {
    const group = appFolders.map((t) => t.target).filter((t): t is LocalAccessTarget => Boolean(t));
    return { action: 'confirm', target: group[0], sameKindTargets: group, locationTargets: locationTargetsOf('app_folder'), targets: rawTargets };
  }
  if (otherProjects.length > 0) {
    const group = otherProjects.map((t) => t.target).filter((t): t is LocalAccessTarget => Boolean(t));
    return { action: 'confirm', target: group[0], sameKindTargets: group, locationTargets: locationTargetsOf('other_project'), targets: rawTargets };
  }
  if (folders.size > 0) {
    const list = [...folders.values()];
    return {
      action: 'confirm',
      target: personalTargetOfDisplay(list[0] ?? ''),
      folders: list,
      targets: rawTargets,
    };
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

export interface SimpleCommand {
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

/**
 * POO-425 (H2②): heredoc bodies fed to a POSIX shell's stdin ARE the script
 * (`bash <<'EOF'`, `bash -s <<EOF`, `sh <<EOF` …). bash-parser does not
 * understand heredocs and the bodies are stripped before parsing, so this
 * returns the bodies of heredocs whose marker line feeds a shell — each body
 * is then analyzed like a directly written command. Nested heredocs are
 * followed at most ONE level (`MAX_HEREDOC_DEPTH`).
 */
const STDIN_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);

const MAX_HEREDOC_DEPTH = 1;

/**
 * POO-425 (review r2 中-4): whether one marker-line segment's REAL head word
 * is a shell that reads the heredoc body from stdin. The head comes from the
 * shared resolver, so `sudo bash <<EOF` and the `bash` segment of
 * `cd /tmp && bash <<'EOF'` are recognized. A `-c` string or a script
 * operand means the shell does NOT read stdin.
 */
function isStdinShellSegment(segment: string): boolean {
  const head = commandHead(segment);
  if (head.ambiguous || head.word === undefined) return false;
  const name = basenameOf(head.word).toLowerCase();
  if (!STDIN_SHELLS.has(name)) return false;
  for (const word of head.words.slice(1)) {
    if (!word.startsWith('-')) return false; // script operand — stdin not read
    if (/^-[A-Za-z]*c/.test(word)) return false; // `-c 'string'` — stdin not read
  }
  return true;
}

function shellFedHeredocBodies(text: string): string[] {
  const lines = text.split('\n');
  const bodies: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const marker = /<<-?\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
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
    // POO-425 (review r2 中-4): the marker line's REAL head word decides —
    // `sudo bash <<EOF`, `cd /tmp && bash <<'EOF'`. A bare shell LATER on the
    // same line reads the body through the pipe (`cat <<'EOF' | bash`); a
    // shell BEFORE the marker segment does not (`bash | cat <<'EOF'`).
    const segments = splitCommandSegments(line);
    const markerSegIdx = segments.findIndex((seg) => /<<-?\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/.test(seg));
    const markerIdx = markerSegIdx >= 0 ? markerSegIdx : 0;
    const fed = segments.some((seg, idx) => idx >= markerIdx && isStdinShellSegment(seg));
    if (fed) {
      const body = lines.slice(i + 1, close).join('\n');
      if (body.trim()) bodies.push(body);
    }
  }
  return bodies;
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

/**
 * POO-425 (review r2 中-3): strip a command's wrapper words with the ONE
 * shared resolver in `command-head.ts` — the same table that feeds the grant
 * keys — instead of a second drifting copy. The shared table knows the extra
 * wrapper shapes (`timeout`/`gtimeout` durations, `setsid`, `ionice`, `watch`,
 * `arch`, `flock` lock files, `stdbuf` attached values `-o0`) that the old
 * local table missed, and its option tables no longer swallow the wrapped
 * command on attached-value spellings.
 *
 * Returns the payload command (real head + words after it) when the head
 * actually changed — i.e. the command WAS wrapped; null otherwise, so
 * non-wrapped commands keep their parsed shape untouched (original quoting,
 * redirects).
 */
function unwrapViaSharedHead(cmd: SimpleCommand): SimpleCommand[] | null {
  const rawName = cmd.name ?? '';
  const name = basenameOf(rawName).toLowerCase();
  if (!name) return null;
  const head = sharedHeadOf(rawName, cmd.args);
  if (head === null) return null;
  const [wrapped, ...rest] = head.words;
  if (!wrapped) return null;
  return [{ name: wrapped, args: rest, redirects: cmd.redirects }];
}

/**
 * Re-quote ONE dequoted token for re-lexing. bash-parser strips quotes, so
 * a quoted `-c` script string arrives as one word CONTAINING spaces; joining
 * tokens with plain spaces splits it back apart and guts the payload
 * (review r3-2 高-R2: `time bash -c 'cat ~/x'` classified only `cat`).
 * Single-quoting with the `'\''` escape is lexically exact for any content,
 * and whitespace-free tokens are passed through untouched so every existing
 * spelling re-lexes identically.
 */
function requoteForRelex(token: string): string {
  if (token === '') return "''";
  if (!/\s/.test(token)) return token;
  return `'${token.replace(/'/g, `'\\''`)}'`;
}

/**
 * Real head of one parsed command via `commandHead`. The resolver looks
 * wrapper words up by their exact token, so a full-path wrapper
 * (`/usr/bin/env find …`) misses the table; like the grant-key side (review
 * r2 高-1), it is retried with the dequoted lowercase basename, which is
 * the same shared table — no local wrapper list. Tokens are re-quoted for
 * the re-lex so quoting-level word boundaries survive the round trip
 * (review r3-2 高-R2).
 */
function sharedHeadOf(rawName: string, args: string[]): ReturnType<typeof commandHead> | null {
  const text = [rawName, ...args].filter((w) => w.length > 0).map(requoteForRelex).join(' ');
  if (!text.trim()) return null;
  const head = commandHead(text);
  if (!head.ambiguous && head.word !== undefined) {
    const name = basenameOf(rawName).toLowerCase();
    if (basenameOf(head.word).toLowerCase() !== name) return head;
  }
  // Nothing stripped: retry plain-name spellings only when the parsed name
  // was written with a path, quotes or case difference (`/usr/bin/env`).
  const plain = basenameOf(stripSurroundingQuotes(rawName)).toLowerCase();
  if (plain && plain !== rawName) {
    const retry = commandHead([plain, ...args].filter((w) => w.length > 0).map(requoteForRelex).join(' '));
    if (!retry.ambiguous && retry.word !== undefined && basenameOf(retry.word).toLowerCase() !== plain) {
      return retry;
    }
  }
  return null;
}

function skipXargsArgs(args: string[]): string[] {
  const valueFlags = new Set(['I', 'L', 'P', 'n', 's', 'S', 'E']);
  // POO-425 (review r3c): GNU xargs long options that TAKE a separate value
  // (the `=` spelling is handled by the self-contained check below).
  const valueLongFlags = new Set(['--max-args', '--max-procs', '--max-lines', '--max-chars', '--size', '--arg-file', '--replace']);
  let i = 0;
  while (i < args.length) {
    const a = args[i] ?? '';
    if (a.startsWith('-') && a.length > 1) {
      if (a === '--') {
        // End-of-options marker: everything after it is the payload.
        i++;
        continue;
      }
      if (a.includes('=')) {
        // `--x=y` is lexically self-contained.
        i++;
        continue;
      }
      // POO-425 (review r3-2 中-R1): the EXACT flag token consumes the next
      // word (`-I {}`). Attached-value spellings (`-I{}`, `-n1`, `-P4`,
      // `-s200`) are self-contained — the letter scan used to swallow the
      // next word too, which was usually the payload command (`xargs -I{}
      // rm -rf {}` lost its `rm`).
      if (a.length === 2 && valueFlags.has(a[1] ?? '') && i + 1 < args.length) {
        i += 2;
        continue;
      }
      // POO-425 (review r3c): a long option from the value table consumes
      // the next word (`--max-args 1`); anything else long is unary.
      if (valueLongFlags.has(a) && i + 1 < args.length) {
        i += 2;
        continue;
      }
      // POO-425 (review r3c): a CLUSTERED short-flag group whose LAST letter
      // is a value flag and whose earlier letters are all no-value flags
      // consumes the next word too (`-rn 1`, `-0n 1`, `-tn 1`, `-rI {}`,
      // `-0P 4`, `-rs 200` — the value word is often followed by the payload
      // command). Anything else stays self-contained: attached values
      // (`-n1`, `-0I{}` — any non-letter suffix), earlier value letters
      // (`-EI {}` parses as -E with an attached value), or a no-value last
      // letter (`-0r`, `-tr`).
      const cluster = /^-([0-9A-Za-z]{2,})$/.exec(a);
      if (cluster) {
        const letters = cluster[1] ?? '';
        const last = letters.charAt(letters.length - 1);
        const restAllNoValue = [...letters.slice(0, -1)].every((ch) => !valueFlags.has(ch));
        if (valueFlags.has(last) && restAllNoValue && i + 1 < args.length) {
          i += 2;
          continue;
        }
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
    // POO-425 (review r2 中-3): wrapper words come from the shared command-head
    // table (timeout / setsid / ionice / watch / arch / flock / stdbuf and the
    // classic sudo / env / time / nohup …) — see unwrapViaSharedHead.
    const unwrappedPayload = unwrapViaSharedHead(cmd);
    if (unwrappedPayload) {
      out.push(...unwrapCommands(unwrappedPayload, depth + 1));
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
      // review r3-2 低: a POSIX shell running a SCRIPT FILE operand
      // (`sh clean.sh`, `bash ~/x/build.sh`) KEEPS its leaf — the leaf-level
      // memory check must see 「shell + script path」 (a script's content is
      // not statically decidable, so it never eats location memory), and the
      // classifier still scans the leaf's path-like operands. A bare
      // stdin-reading shell (`bash <<EOF`, piped `curl … | sh`) is unwrapped
      // as before — its heredoc/piped body is analyzed separately; with no
      // body at all it vanishes from the leaf list (fail-open).
      const hasCFlag = cmd.args.some((a) => /^-[A-Za-z]*c$/.test(a));
      const inner = hasCFlag || name === 'eval' ? findShellCString(cmd.args) : null;
      if (inner) {
        try {
          out.push(...unwrapCommands(parseCommandText(inner, depth + 1), depth + 1));
        } catch {
          // Inner script could not be parsed — scan it as text instead.
          out.push(...tokenizeFallback(inner));
        }
        if (cmd.redirects.length > 0) {
          out.push({ name: '', args: [], redirects: cmd.redirects });
        }
      } else {
        // No `-c` script (and not eval): keep the leaf with its operands and
        // redirects — duplicates would double-scan the redirect targets.
        out.push(cmd);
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
   * POO-425 (H2③): the first bare word is a SUBCOMMAND selector (`7z a`, `borg
   * create`) — drop it so `archive-first` sees the archive in its expected
   * position.
   */
  skipSubcommand?: boolean;
  /**
   * POO-425 (H2③): `targetValueFlags` values are scanned as (recursive)
   * operands — `hdiutil create -srcfolder ~` sweeps the home directory.
   */
  scanFlagValues?: boolean;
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
  // POO-425 (H2③): common recursive tools outside the profile table let whole
  // -machine sweeps through — the catalog below is best-effort, not exhaustive.
  rclone: {
    mode: 'all-bare',
    recursive: true,
    valueFlags: new Set([
      '--max-age', '--min-age', '--max-size', '--min-size', '--max-depth', '--transfers', '--checkers',
      '--buffer-size', '--bwlimit', '--tpslimit', '--retries', '--timeout', '--contimeout', '--expect-timeout',
      '--log-file', '--files-from', '--exclude', '--exclude-from', '--include', '--include-from', '--filter',
      '--filter-from', '--log-level', '--header', '--drive-id', '--size-only',
    ]),
  },
  '7z': { mode: 'archive-first', recursive: true, copyLike: true, skipSubcommand: true, valueFlags: new Set(['p']) },
  '7zz': { mode: 'archive-first', recursive: true, copyLike: true, skipSubcommand: true, valueFlags: new Set(['p']) },
  '7za': { mode: 'archive-first', recursive: true, copyLike: true, skipSubcommand: true, valueFlags: new Set(['p']) },
  hdiutil: {
    mode: 'all-bare',
    recursive: true,
    valueFlags: new Set(['-volname', '-size', '-format', '-encryption', '-stdinpass', '-passphrase']),
    targetValueFlags: new Set(['-srcfolder', '-srcdevice']),
    scanFlagValues: true,
  },
  restic: {
    mode: 'all-bare',
    recursive: true,
    copyLike: true,
    valueFlags: new Set(['-r', '--repo', '--repository', '--password-file', '--tag', '--exclude', '--exclude-file', '--include', '--files-from', '--host', '-H', '--parent', '-o', '--option', '--password-command']),
  },
  borg: {
    mode: 'archive-first',
    recursive: true,
    copyLike: true,
    skipSubcommand: true,
    valueFlags: new Set(['e', '--exclude', '--exclude-from', '--include-from', '--prefix', '--filter', '--compression', '--paths-from', '--timestamp', '--comment']),
  },
  ag: {
    mode: 'pattern-first',
    recursive: true,
    valueFlags: new Set(['A', 'B', 'C', 'G', '--pager', '--ignore-dir', '--ignore', '--output', '--type', '--type-add', '--lines-before', '--lines-after', '--context']),
  },
  ack: {
    mode: 'pattern-first',
    recursive: true,
    valueFlags: new Set(['A', 'B', 'C', 'G', 'g', '--pager', '--ignore-dir', '--ignore-file', '--output', '--type', '--type-add', '--type-del', '--lines-before', '--lines-after', '--context']),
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
      // find: the LEADING non-flag words are the traversal roots (POSIX find
      // accepts several starting points — `find A B -name y` walks both);
      // everything after the first flag is a predicate (-name/-path values
      // are globs, never real paths). POO-425 (review r3 高): scanning only
      // the first root let `find <已允许的根> <从未批准的根> -name x` hide
      // the second root from the card and the memory decision entirely.
      // review r3-2 低: the POSIX leading traversal options -H/-L/-X/-P come
      // BEFORE the roots — strip them instead of falling back to the single-
      // root spelling, so `find -L <a> <b> -name x` scans both.
      const findLeadingOptions = new Set(['-H', '-L', '-P', '-X']);
      const roots: string[] = [];
      let idx = 0;
      while (idx < args.length && findLeadingOptions.has(args[idx] ?? '')) idx++;
      for (; idx < args.length; idx++) {
        const a = args[idx] ?? '';
        if (a.startsWith('-') && a.length > 1) break;
        roots.push(a);
      }
      if (roots.length === 0) {
        // All-options head (`find -H …` with no root at all): the legacy
        // single-root fallback keeps those spellings classified.
        const root = args.find((a) => !a.startsWith('-'));
        if (root) roots.push(root);
      }
      for (const token of roots) {
        plan.operands.push({ token, scan: true });
      }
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
      // POO-425 (H2③): `7z a …` / `borg create …` carry a subcommand selector
      // in the first bare word — drop it so the archive takes its position.
      const operands = profile.skipSubcommand ? bare.slice(1) : bare;
      // First bare word is the archive (a plain write target), the rest are members.
      operands.forEach((token, idx) => {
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
      // POO-425 (H2③): profiles that ask for it scan their target-value flags
      // (`hdiutil create -srcfolder ~` sweeps the folder recursively).
      const scanFlagValues = profile?.scanFlagValues === true;
      for (const t of flagValueTargets) {
        plan.operands.push({ token: t, scan: scanFlagValues && recursive });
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
      // Bare `mdfind` searches the whole machine index → computer_search.
      targets.push(computerSearchTarget(cmd.name));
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
  return collectToolPathEntries(toolName, input).map((entry) => entry.value);
}

/** One extracted path value plus the input key it came from. */
interface ToolPathEntry {
  key: string;
  value: string;
}

function collectToolPathEntries(toolName: string, input: Record<string, unknown>): ToolPathEntry[] {
  const out: ToolPathEntry[] = [];
  const push = (key: string, value: unknown): void => {
    if (typeof value === 'string') {
      if (value.trim()) out.push({ key, value });
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) push(key, item);
      return;
    }
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (typeof record.path === 'string') out.push({ key, value: record.path });
    }
  };
  if (FILE_TOOL_PATH_KEYS[toolName]) {
    for (const key of FILE_TOOL_PATH_KEYS[toolName]) {
      push(key, input[key]);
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
          for (const token of tokens.slice(2)) out.push({ key, value: token });
        }
        continue;
      }
      push(key, value);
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
function classifySinglePathInner(path: string, ctx?: LocalAccessScopeContext): LocalAccessResult {
  if (!path || typeof path !== 'string') return allowResult();
  const bases = computeBases(ctx, []);
  const target = classifyResolved(path, ctx, bases, { recursive: false, copyLike: false });
  if (!target) return allowResult();
  return aggregateTargets([target]);
}

export function classifySinglePath(path: string, ctx?: LocalAccessScopeContext): LocalAccessResult {
  try {
    return classifySinglePathInner(path, ctx);
  } catch (error) {
    debug('[LocalAccessScope] fail-open (single path):', error);
    ctx?.onDebug?.(`local-access-scope fail-open (single path): ${String(error)}`);
    return allowResult();
  }
}

/**
 * POO-450 review P1-1: the WRITE-side entry. Identical classification to
 * {@link classifySinglePath}, but an internal classifier error THROWS
 * instead of answering the fail-open `allow` — the write scope guard
 * (server-core write-scope.ts) catches it and answers `blocked`, so a
 * broken classifier can never open a write path.
 */
export function classifySinglePathStrict(path: string, ctx?: LocalAccessScopeContext): LocalAccessResult {
  return classifySinglePathInner(path, ctx);
}

/** Final-result severity (POO-425 H2② merging); personal folders rank lowest. */
const RESULT_TARGET_SEVERITY: Record<LocalAccessTarget['kind'], number> = {
  computer_search: 5,
  app_folder: 4,
  other_project: 3,
  personal_folder: 2,
};

/**
 * Union of two target lists: the PRIMARY (stricter) side first, deduped by
 * folded root.
 */
function mergeTargetLists(primary: LocalAccessTarget[], secondary: LocalAccessTarget[]): LocalAccessTarget[] {
  const out: LocalAccessTarget[] = [];
  const seen = new Set<string>();
  for (const t of [...primary, ...secondary]) {
    const key = foldPath(normalizeAccessPath(t.root) || t.root);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

/**
 * Strictest of two finished results; personal-folder lists merge on ties.
 *
 * POO-425 (review r3-2 高-R1): this merge runs when a shell-fed heredoc
 * body's result folds into the top-level command's result — the winner used
 * to carry ONLY its own targets, so `ls <已允许的微信资料> && bash <<EOF
 * cat <从未批准的别的项目> EOF` passed whole on the top kind's memory. Both
 * sides' `locationTargets` now union here (stricter side first), and the
 * loose side's SAME-KIND cousins merge into `sameKindTargets`.
 */
function strictestResult(a: LocalAccessResult, b: LocalAccessResult): LocalAccessResult {
  const sa = a.target ? RESULT_TARGET_SEVERITY[a.target.kind] : 0;
  const sb = b.target ? RESULT_TARGET_SEVERITY[b.target.kind] : 0;
  if (sa === sb && a.target?.kind === 'personal_folder' && b.target?.kind === 'personal_folder') {
    const merged = new Set<string>([...(a.folders ?? []), ...(b.folders ?? [])]);
    return { ...a, folders: [...merged] };
  }
  const strict = sa >= sb ? a : b;
  const loose = sa >= sb ? b : a;
  const merged: LocalAccessResult = { ...strict };
  const strictLocations = strict.locationTargets ?? [];
  const looseLocations = loose.locationTargets ?? [];
  if (strictLocations.length > 0 || looseLocations.length > 0) {
    merged.locationTargets = mergeTargetLists(strictLocations, looseLocations);
  }
  if (strict.target) {
    const strictSame = strict.sameKindTargets ?? [strict.target];
    const looseSame = (loose.sameKindTargets ?? (loose.target ? [loose.target] : [])).filter(
      (t) => t.kind === strict.target!.kind,
    );
    if (looseSame.length > 0) {
      merged.sameKindTargets = mergeTargetLists(strictSame, looseSame);
    }
  }
  return merged;
}

/**
 * Classify a bash command string (rule 02–04).
 * Parse failures fall back to whitespace tokenization plus conservative
 * blanket-scan regexes. Heredoc bodies fed to a POSIX shell's stdin run the
 * SAME command analysis as a directly written command (POO-425 H2②, review
 * r2 中-4: full command profiles instead of the loose script scan), with
 * nested heredocs followed at most ONE level. Any internal error fails open.
 */
export function classifyBashCommand(command: string, ctx?: LocalAccessScopeContext, heredocDepth = 0): LocalAccessResult {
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
      // Conservative blanket-scan regexes: a whole-disk sweep the tokenizer
      // missed still asks (computer_search dominates every other tier).
      const alreadyComputerSearch = result.target?.kind === 'computer_search';
      if (!alreadyComputerSearch && fallbackBlanketHit(cleaned)) {
        result = { action: 'confirm', target: { kind: 'computer_search', root: '/', label: COMPUTER_SEARCH_LABEL }, targets: [command.trim()] };
      }
    }
    // POO-425 (H2②): `bash <<'EOF' … EOF` runs the body as a script — the
    // parser strips it, so each shell-fed body is classified on its own,
    // through the same profiles as the outer command (review r2 中-4).
    if (heredocDepth < MAX_HEREDOC_DEPTH) {
      for (const body of shellFedHeredocBodies(command)) {
        result = strictestResult(result, classifyBashCommand(body, ctx, heredocDepth + 1));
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
 * POO-425 (review r3 中): the LEAF COMMANDS of a bash command, through the
 * classifier's own syntax stack — `sh -c`/`bash -c` strings, heredoc bodies
 * fed to a stdin shell, `$(…)`/backtick substitutions, `xargs` payloads and
 * wrapper words are all unwrapped, so the consumer sees the REAL heads plus
 * each leaf's redirects. Built for `bashCommandForbidsLocationMemory`
 * (pre-tool-use.ts): the delete/move-class verdict used to read only the
 * TOP-LEVEL segment heads, so `bash -c "rm -rf …"`, `find … -delete`,
 * `find … | xargs rm`, `busybox rm`, `echo $(rm …)` and `tee`/`sed -i`
 * slipped past it.
 *
 * - `unparseable` is true when a segment starts with a shell keyword
 *   (`if`/`for`/`while`/…) or blows the parse-depth cap — the same
 *   「不可解析 → 多问」 direction the old head resolver took; consumers must
 *   NOT grant memory on it.
 * - Shell leaves (`sh`/`bash`/…, the ones NOT unwrapped — `fish`, `csh`,
 *   `tcsh`) keep their own args; a bare stdin-reading shell (heredoc / pipe
 *   fed) yields no leaf at all because its body is parsed separately (it is
 *   ALSO returned in `leaves` through the body texts).
 * - Interpreters (python3 / node / perl …) are deliberately NOT special-
 *   cased here — out of scope for this round, unchanged behavior.
 */
export function commandLeavesForLocationMemory(command: string): { leaves: SimpleCommand[]; unparseable: boolean } {
  const leaves: SimpleCommand[] = [];
  let unparseable = false;
  if (!command || !command.trim()) return { leaves, unparseable };
  // Heredoc bodies fed to a shell's stdin ARE the script — analyze each like
  // a directly written command (same seam `classifyBashCommand` uses).
  for (const text of [command, ...shellFedHeredocBodies(command)]) {
    let cmds: SimpleCommand[];
    try {
      cmds = unwrapCommands(parseCommandText(text, 0), 0);
    } catch (error) {
      if (error instanceof UnsupportedSyntaxError) {
        // 关键字开头（if/for/while/…）或深度超限：不静默放过，按不可解析记。
        unparseable = true;
        continue;
      }
      // 其它解析失败（引号不闭合等）：与分类器同款退化——按词切。
      cmds = unwrapCommands(tokenizeFallback(text), 0);
    }
    leaves.push(...cmds);
  }
  return { leaves, unparseable };
}

/**
 * POO-425 (H2②): file SEARCH tools whose `path` parameter names the traversal
 * root — a `path` of `~` or `~/Library` reads whole trees, not one file. Both
 * backends use these canonical names (Pi's `grep` / `find` / `glob` map to
 * `Grep` / `Find` / `Glob` upstream); `ls` / `Read` stay non-recursive.
 */
const RECURSIVE_SEARCH_TOOLS = new Set(['glob', 'grep', 'find']);

function isRecursiveSearchTool(toolName: string): boolean {
  return RECURSIVE_SEARCH_TOOLS.has(toolName.toLowerCase());
}

/**
 * Classify a tool call. `Bash` goes through command analysis; file tools and
 * the five path-carrying session tools go through the path-key tables.
 * Multiple paths → strictest result, all personal folders listed (rule 04).
 * Search tools classify their `path` parameter as a RECURSIVE traversal
 * (POO-425 H2②) — the two-button 「搜整台电脑」 card fires for `~`, `~/Library`
 * and friends; their other keys stay non-recursive.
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

    const entries = collectToolPathEntries(toolName, input);
    if (entries.length === 0) return allowResult();

    const searchRecursive = isRecursiveSearchTool(toolName);
    const bases = computeBases(ctx, []);
    const targets: InternalTarget[] = [];
    for (const entry of entries) {
      const recursive = searchRecursive && entry.key === 'path';
      const target = classifyResolved(entry.value, ctx, bases, { recursive, copyLike: false });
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
        const snippet = script.slice(0, 120);
        targets.push({ raw: snippet, display: snippet, kind: 'computer_search', target: { kind: 'computer_search', root: '/', label: COMPUTER_SEARCH_LABEL } });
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
