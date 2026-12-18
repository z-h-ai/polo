// catastrophic-command.ts — detector for catastrophic ("unrecoverable") commands.
//
// Scope: Polo's "full access" mode asks once before the assistant runs a command
// it cannot undo (Spec rule 09). Positioning: this only guards against mistakes,
// it is NOT a security boundary — it recognizes unambiguous spellings only and
// stays silent whenever unsure ("unsure => no hit").
//
// Principles (ported from the offline prototype in POO-425):
//   1. Split the command into simple commands with quote-aware lexing
//      (see ./shell-lexer.ts);
//   2. Unwrap wrappers (sudo / env / time / nohup / command / xargs …) and
//      recurse into the payload of `sh -c` / `bash -c` / `cmd /c` /
//      `powershell -Command` / stdin-fed bare shells;
//   3. Normalize path spellings (~, $HOME, %USERPROFILE%, globs, brace
//      expansion, relative-to-cwd) and check whether the target falls in a
//      protected location;
//   4. On a hit, return a stable ruleId + a Chinese explanation for the
//      confirmation card + the normalized targets.
//
// Pure functions only, zero IO: the optional `stat` file-type probe is injected
// by the caller (use lstat in production). If this module ever throws, callers
// must log and allow the command — it must never wedge the tool.

import { parseLine } from './shell-lexer.ts';
import type { SimpleCommand, Word } from './shell-lexer.ts';

export type Platform = 'darwin' | 'win32' | 'linux';

/**
 * Optional file-type probe for home-level entries. Production injects
 * `lstat` so a plain file in the home directory (`~/backup.tar.gz`) is not
 * mistaken for a whole folder (`~/backups`). Missing/null keeps the hit
 * (unsure but conservative).
 */
export type StatFn = (absPath: string) => 'dir' | 'file' | 'missing' | null;

export interface Ctx {
  platform: Platform;
  /** The user's home directory (e.g. `os.homedir()`); empty or root turns home rules off entirely */
  home: string;
  /** Optional realpath of `home`. When it differs from `home`, both spellings are recognized. */
  homeReal?: string;
  /** Working directory the command runs in; relative paths only resolve when this is given */
  cwd?: string;
  /** Optional file-type probe (see StatFn) */
  stat?: StatFn;
}

export interface CatastrophicHit {
  /** Stable rule id, e.g. `catastrophic.rmHome` */
  ruleId: string;
  /** Chinese explanation for the confirmation card */
  reasonZh: string;
  /** Normalized absolute paths (or device names); all targets when several */
  targets: string[];
  /** Raw text of the simple command that triggered the hit (innermost segment when nested), for card highlighting */
  snippet?: string;
}

/** All stable rule ids. Kept identical to the prototype. */
export const RULE_IDS = [
  'catastrophic.rmHome',
  'catastrophic.rmSystem',
  'catastrophic.findDelete',
  'catastrophic.findExecRm',
  'catastrophic.rsyncDelete',
  'catastrophic.chmodRecursive',
  'catastrophic.mkfs',
  'catastrophic.ddWriteDevice',
  'catastrophic.diskErase',
  'catastrophic.wipeDevice',
  'catastrophic.sudoRm',
  'catastrophic.winRdRecurse',
  'catastrophic.winDelRecurse',
  'catastrophic.psRemoveItem',
  'catastrophic.winFormat',
  'catastrophic.winClearDisk',
] as const;

// Sentinel values for expansion results
export const UNKNOWN = '\u0000'; // expansion could not be determined (unknown variable, ~user, …)
export const LIT = '\u0001'; // glob/brace character "disabled" by quotes

/** Cache-style entries in the home directory: deleting them is harmless (regenerable), not catastrophic */
export const CACHE_WHITELIST = new Set(['.cache', '.npm', '.trash', '.yarn', '.bun', '.pnpm-store', '.parcel-cache']);

/**
 * Whether Windows also protects whole folders one level below the user
 * directory. Spec 09 originally listed only "user directory / drive root";
 * this is ON per the 2026-12-18 review ruling (align with macOS; ask more,
 * never less).
 */
export const WIN_LEVEL1 = true;

/**
 * Whether a home-level folder written as a relative path (cwd = home:
 * `rm -rf dist`; or `cd ~/Downloads && rm -rf *`) counts as protected.
 * ON per the review ruling: a path is a path — the damage is identical.
 */
export const RELATIVE_LEVEL1 = true;

type Cat = 'root' | 'system' | 'usersDir' | 'dataVolume' | 'volume' | 'home' | 'homeLevel1';

interface Cls {
  cat: Cat;
  /** true = the target is the location itself; false = everything below it (glob) */
  exact: boolean;
  display: string;
}

interface PathCand {
  p: string;
  /** resolved from a relative path spelling */
  rel: boolean;
}

const SYS_UNIX: Record<'darwin' | 'linux', Set<string>> = {
  darwin: new Set([
    '/system', '/library', '/applications', '/private', '/etc', '/var', '/usr', '/users',
    // Spec 09 review ruling (2026-12-18): also protect these unambiguous system directories.
    '/bin', '/sbin', '/dev', '/opt',
  ]),
  linux: new Set([
    '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib32', '/lib64', '/opt',
    '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var',
  ]),
};

/** dd/wipefs targets that are sinks, not real devices (writing there is harmless) */
const DEV_SINKS = new Set(['null', 'zero', 'full', 'random', 'urandom', 'stdout', 'stderr', 'stdin', 'tty', 'dst']);

/** Drop a trailing `/*` for display purposes */
function stripGlobTail(p: string): string {
  return p.replace(/[\\/]\*$/, '');
}

function normJoin(p: string, sep: string): string {
  const abs = p.startsWith(sep);
  const out: string[] = [];
  for (const c of p.split(sep)) {
    if (c === '' || c === '.') continue;
    if (c === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (!abs) out.push('..');
      continue;
    }
    out.push(c);
  }
  return (abs ? sep : '') + out.join(sep);
}

function normWin(p: string): string {
  let s = p;
  const gitBash = /^\/([a-zA-Z])(\/|$)/.exec(s); // Git Bash `/c/...` spelling
  if (gitBash) s = gitBash[1]!.toUpperCase() + ':' + s.slice(2);
  s = s.replace(/\//g, '\\');
  const unc = /^\\\\[^\\]/.test(s);
  s = unc ? '\\\\' + normJoin(s.slice(2), '\\') : normJoin(s, '\\');
  if (/^[a-zA-Z]:$/.test(s)) s += '\\'; // bare drive letter = drive root
  return s;
}

function braceExpand(s: string): string[] {
  const open = s.indexOf('{');
  if (open < 0) return [s];
  const close = s.indexOf('}', open);
  if (close < 0) return [s];
  const body = s.slice(open + 1, close);
  if (!body.includes(',')) return [s];
  const res: string[] = [];
  for (const alt of body.split(',')) {
    for (const r of braceExpand(s.slice(0, open) + alt + s.slice(close + 1))) {
      res.push(r);
      if (res.length > 64) return res;
    }
  }
  return res;
}

/** Whether a device path is a real device dd/shred/wipefs would truly write to */
function isRealDevice(dev: string): boolean {
  // `/dev/disk2`, `/dev/rdisk2s1`, `/dev/sda` …; `/dev/null`, `/dev/zero`, `/dev/stdout` are sinks
  if (!dev.startsWith('/dev/') || dev.length <= 5) return false;
  const name = (dev.slice(5).split(/[0-9]/)[0] ?? '').replace(/^r/, '').replace(/\/.*$/, '');
  return !DEV_SINKS.has(name) && name !== '' && name !== 'fd' && !name.startsWith('ttys');
}

const isGlobStr = (p: string) => /[*?[]/.test(p);

// ============================================================
// Path normalization and protected-location classification
// ============================================================

class Paths {
  readonly platform: Platform;
  readonly win: boolean;
  readonly homeDisp: string;
  readonly homeKey: string;
  /** Alternate accepted spelling for home (from ctx.homeReal), '' when absent/invalid */
  readonly homeRealKey: string;
  /** When home (or homeReal) is empty or a glob, home rules are turned off entirely */
  readonly homeValid: boolean;
  private readonly homeDrive: string;
  private readonly homeRest: string;

  constructor(readonly ctx: Ctx) {
    this.platform = ctx.platform;
    this.win = ctx.platform === 'win32';
    const h = (ctx.home || '').trim();
    const hr = (ctx.homeReal || '').trim();
    if (this.win) {
      this.homeDisp = normWin(h);
      this.homeDrive = this.homeDisp.slice(0, 2);
      this.homeRest = this.homeDisp.slice(2);
      const hValid = /^[a-zA-Z]:\\.+$/.test(this.homeDisp) && !isGlobStr(this.homeDisp);
      const realDisp = hr ? normWin(hr) : '';
      const hrValid = /^[a-zA-Z]:\\.+$/.test(realDisp) && !isGlobStr(realDisp);
      this.homeValid = hValid || hrValid;
      this.homeKey = this.key(this.homeDisp);
      this.homeRealKey = hrValid ? this.key(realDisp) : '';
    } else {
      this.homeDisp = this.postProcess(normJoin(h, '/'));
      this.homeDrive = '';
      this.homeRest = '';
      const hValid = this.homeDisp.length > 1 && !isGlobStr(this.homeDisp);
      const realDisp = hr ? this.postProcess(normJoin(hr, '/')) : '';
      const hrValid = realDisp.length > 1 && !isGlobStr(realDisp);
      this.homeValid = hValid || hrValid;
      this.homeKey = this.key(this.homeDisp);
      this.homeRealKey = hrValid ? this.key(realDisp) : '';
    }
  }

  /** Comparison key: macOS/Windows are case-insensitive; NFC-normalize everything (macOS filenames are often NFD) */
  key(p: string): string {
    const n = p.normalize('NFC');
    return this.platform === 'linux' ? n : n.toLowerCase();
  }

  /** Initial cwd (from ctx), normalized to an absolute path */
  initialCwd(): string | null {
    const c = (this.ctx.cwd || '').trim();
    if (!c) return null;
    return this.resolve(c, null);
  }

  // ---------- normalization ----------

  /** Lexical normalization for macOS firmlinks and /private symlinks */
  private postProcess(s: string): string {
    if (this.platform !== 'darwin') return s;
    const DV = '/System/Volumes/Data';
    // Strip only the full segment: /System/Volumes/Data/Users -> /Users; near-misses like /System/Volumes/DataVm stay
    if (s.length > DV.length && s.charAt(DV.length) === '/' && s.slice(0, DV.length).toLowerCase() === DV.toLowerCase()) s = s.slice(DV.length);
    const m = /^\/private\/(etc|var|tmp)(\/|$)/i.exec(s);
    if (m) s = s.slice('/private'.length);
    return s;
  }

  private driveOf(cwd: string | null): string | null {
    const m = cwd ? /^[a-zA-Z]:/.exec(cwd) : null;
    return m ? m[0] : null;
  }

  /** Resolve an already-expanded path string to absolute (relative against cwd); null when impossible */
  private resolve(p: string, cwd: string | null): string | null {
    if (p === '') return null;
    if (this.win) {
      let s = normWin(p);
      if (/^[a-zA-Z]:\\/.test(s) || s.startsWith('\\\\')) return s;
      if (s.startsWith('\\')) {
        const d = this.driveOf(cwd) ?? this.homeDrive;
        return d ? normWin(d + s) : null;
      }
      if (!cwd) return null;
      return normWin(cwd + '\\' + p);
    }
    if (p.startsWith('/')) return this.postProcess(normJoin(p, '/'));
    if (!cwd) return null;
    return this.postProcess(normJoin(cwd + '/' + p, '/'));
  }

  private expandPosixVars(t: string, cwd: string | null): string {
    let res = '';
    const rx = /\$(\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*)|.)/gs;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(t))) {
      res += t.slice(last, m.index);
      const name = m[2] ?? m[3];
      if (name === 'HOME') res += this.homeDisp;
      else if (name === 'PWD') res += cwd ?? UNKNOWN;
      else res += UNKNOWN;
      last = m.index + m[0].length;
    }
    res += t.slice(last);
    return res;
  }

  private expandWinVars(t: string, cwd: string | null): string {
    let res = '';
    const rx = /\$\{?env:([A-Za-z_][A-Za-z0-9_]*)\}?|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)|%([A-Za-z_][A-Za-z0-9_]*)%/gi;
    let last = 0;
    let m: RegExpExecArray | null;
    const map = (n: string): string => {
      const u = n.toUpperCase();
      if (u === 'USERPROFILE') return this.homeDisp;
      if (u === 'HOMEDRIVE') return this.homeDrive;
      if (u === 'HOMEPATH') return this.homeRest;
      if (u === 'HOME') return this.homeDisp; // PowerShell automatic variable $HOME / $home
      if (u === 'CD' && cwd) return cwd;
      return UNKNOWN;
    };
    while ((m = rx.exec(t))) {
      res += t.slice(last, m.index);
      if (m[1] !== undefined) res += map(m[1]);
      else if (m[2] !== undefined) res += map(m[2]);
      else if (m[3] !== undefined) res += map(m[3]);
      else if (m[4] !== undefined) res += map(m[4]);
      last = m.index + m[0].length;
    }
    res += t.slice(last);
    return res;
  }

  /**
   * Path word -> normalized absolute candidates (several after brace expansion).
   * Null means an undeterminable expansion (unknown variable, command substitution,
   * ~user) — the upper layer treats that as "no hit".
   */
  wordPaths(w: Word, cwd: string | null): PathCand[] | null {
    let out = '';
    let rel = false;
    for (let k = 0; k < w.segs.length; k++) {
      const s = w.segs[k]!;
      if (s.q === 'cmdsub' || s.q === 'backtick') return null;
      if (s.q === 'single') {
        // Everything inside single quotes is literal: globs, braces and tilde all lose their power
        out += this.win ? s.text : s.text.replace(/[*?[\]{}]/g, LIT);
        continue;
      }
      let t = s.text;
      if (k === 0 && s.q === 'none' && w.raw.startsWith('~') && t.startsWith('~')) {
        const a = t.charAt(1);
        if (a === '' || a === '/' || (this.win && a === '\\')) {
          out += this.homeDisp;
          t = t.slice(1);
        } else if (a === '+') {
          if (!cwd) return null;
          out += cwd;
          t = t.slice(2);
        } else return null; // ~user: somebody else's home, cannot be sure
      }
      const ex = this.win ? this.expandWinVars(t, cwd) : this.expandPosixVars(t, cwd);
      out += ex;
    }
    if (out.includes(UNKNOWN)) return null;
    if (out.includes('$') || (this.win && /%[^%\\]*%/.test(out))) return null;
    const cands = !this.win && out.includes('{') && out.includes('}') ? braceExpand(out) : [out];
    const res: PathCand[] = [];
    for (const c of cands) {
      const r = this.resolve(c, cwd);
      if (r === null) return null;
      res.push({ p: r, rel: !this.isAbsolute(c) && c !== '' });
    }
    return res;
  }

  private isAbsolute(p: string): boolean {
    if (this.win) return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\');
    return p.startsWith('/');
  }

  /**
   * Expand a word into its "inner command text" (for sh -c / eval / cmd /c recursion).
   * The outer shell has already expanded variables inside double quotes and unquoted
   * text; null when an unknown variable remains.
   */
  expandedText(w: Word, cwd: string | null): string | null {
    let out = '';
    for (const s of w.segs) {
      if (s.q === 'cmdsub' || s.q === 'backtick') return null;
      if (s.q === 'single') {
        out += s.text;
        continue;
      }
      const ex = this.win ? this.expandWinVars(s.text, cwd) : this.expandPosixVars(s.text, cwd);
      out += ex;
    }
    return out.includes(UNKNOWN) ? null : out;
  }

  // ---------- classification ----------

  classify(display: string, rel = false): Cls | null {
    const p = this.key(display);
    if (this.win) return this.classifyWin(p, display, rel);
    if (!isGlobStr(p)) {
      const c = this.classifyDir(p, rel, display);
      return c ? { cat: c, exact: true, display } : null;
    }
    const comps = p.split('/').filter(Boolean);
    const k = comps.findIndex(isGlobStr);
    const prefix = '/' + comps.slice(0, k).join('/');
    const rest = comps.slice(k);
    // The glob prefix never consults the file-type probe: x/* targets directory contents
    const pc = this.classifyDir(prefix, rel, undefined);
    if (!pc) return null;
    if (rest.every((c) => c === '*') || (rest.length === 1 && rest[0] === '.*')) {
      return { cat: pc, exact: false, display };
    }
    return null;
  }

  /** Whether a concrete path (no globs) is itself a protected location */
  private classifyDir(p: string, rel: boolean, display: string | undefined): Cat | null {
    if (p === '/') return 'root';
    if (this.platform === 'darwin') {
      if (p === '/system/volumes/data') return 'dataVolume';
      if (p === '/volumes' || /^\/volumes\/[^/]+$/.test(p)) return 'volume';
      if (SYS_UNIX.darwin.has(p)) return p === '/users' ? 'usersDir' : 'system';
    } else {
      if (p === '/media' || p === '/run/media' || /^\/media\/[^/]+$/.test(p) || /^\/run\/media\/[^/]+\/[^/]+$/.test(p)) return 'volume';
      if (SYS_UNIX.linux.has(p)) return p === '/home' ? 'usersDir' : 'system';
    }
    if (!this.homeValid) return null;
    const H = this.homeKey;
    if (H && p === H) return 'home';
    const HR = this.homeRealKey;
    if (HR && p === HR) return 'home';
    if (H && p.startsWith(H + '/')) return this.classifyHomeLevel1(p.slice(H.length + 1), rel, display);
    if (HR && p.startsWith(HR + '/')) return this.classifyHomeLevel1(p.slice(HR.length + 1), rel, display);
    return null;
  }

  /** The home-level branch shared by both accepted home spellings */
  private classifyHomeLevel1(tail: string, rel: boolean, display: string | undefined): Cat | null {
    const comps = tail.split('/');
    if (comps.length !== 1) return null; // depth >= 2: not protected (~/Downloads/old)
    if (!this.isProtectedLevel1(comps[0]!, rel, display)) return null;
    return 'homeLevel1';
  }

  /** Whether one concrete home-level entry is protected (whitelist / relative switch / optional file-type probe) */
  private isProtectedLevel1(name: string, rel: boolean, display: string | undefined): boolean {
    if (name === '' || name.includes(LIT) || CACHE_WHITELIST.has(name)) return false;
    if (rel && !RELATIVE_LEVEL1) return false;
    if (display && this.ctx.stat) {
      try {
        const kind = this.ctx.stat(display);
        // The probe says it is a plain file -> not a "whole folder", not protected.
        if (kind === 'file') return false;
        // POO-425 (L2): a RELATIVE level-1 spelling only hits when the probe
        // confirms a directory. `cd ~ && rm -rf build` with no ~/build on
        // disk (`missing`) or an unreadable probe (`null`) deletes nothing —
        // treating it as a whole folder produced false 「找不回来」 cards. The
        // conservative "keep the hit on unsure" behavior stays for absolute
        // spellings, where the path is the user's explicit words.
        if (rel && kind !== 'dir') return false;
      } catch {
        /* probe failure stays conservative: keep the hit (absolute) */
        if (rel) return false;
      }
    }
    return true;
  }

  private classifyWin(p: string, disp: string, rel: boolean): Cls | null {
    const bare = /^([a-z]):$/.exec(p);
    if (bare) p = bare[1]! + ':\\';
    if (!isGlobStr(p)) {
      const c = this.classifyDirWin(p, rel, disp);
      return c ? { cat: c, exact: true, display: disp } : null;
    }
    const comps = p.split('\\').filter(Boolean);
    const k = comps.findIndex(isGlobStr);
    const prefix = comps.slice(0, k).join('\\');
    const rest = comps.slice(k);
    const pc = this.classifyDirWin(prefix, rel, undefined);
    if (!pc) return null;
    // In cmd semantics *.* matches every file (including extension-less ones)
    if (rest.every((c) => c === '*' || c === '*.*')) return { cat: pc, exact: false, display: disp };
    return null;
  }

  private classifyDirWin(p: string, rel: boolean, disp: string | undefined): Cat | null {
    const bare = /^([a-z]):$/.exec(p);
    if (bare) p = bare[1]! + ':\\';
    if (/^[a-z]:\\$/.test(p) || /^\\\\[^\\]+\\[^\\]+\\?$/.test(p)) return 'root';
    if (this.homeValid) {
      const H = this.homeKey;
      if (H && p === H) return 'home';
      const HR = this.homeRealKey;
      if (HR && p === HR) return 'home';
      if (H && p.startsWith(H + '\\')) return this.classifyHomeLevel1Win(p.slice(H.length + 1), rel, disp);
      if (HR && p.startsWith(HR + '\\')) return this.classifyHomeLevel1Win(p.slice(HR.length + 1), rel, disp);
    }
    const m = /^([a-z]:)\\(users|windows|program files|program files \(x86\)|programdata)$/.exec(p);
    if (m) return m[2] === 'users' ? 'usersDir' : 'system';
    return null;
  }

  private classifyHomeLevel1Win(tail: string, rel: boolean, disp: string | undefined): Cat | null {
    const comps = tail.split('\\');
    if (!WIN_LEVEL1 || comps.length !== 1) return null;
    if (!this.isProtectedLevel1(comps[0]!, rel, disp)) return null;
    return 'homeLevel1';
  }
}

// ============================================================
// Rule layer
// ============================================================

type Kind = 'rm' | 'findDelete' | 'findExecRm' | 'rsync' | 'chmod' | 'rd' | 'del' | 'ps';

// ---------- small helpers ----------

/** Literal value of a word: quotes stripped, command substitutions excluded */
const lit = (w: Word): string =>
  w.segs
    .filter((s) => s.q === 'none' || s.q === 'single' || s.q === 'double')
    .map((s) => s.text)
    .join('');

const basename = (s: string, win: boolean): string => {
  let b = s.split(/[\\/]/).pop() ?? s;
  b = b.toLowerCase();
  if (win) b = b.replace(/\.(exe|cmd|bat|com)$/, '');
  return b;
};

/** `A=b` assignment prefix (quoted or not) */
const isAssignment = (w: Word): boolean => /^[A-Za-z_][A-Za-z0-9_]*=/.test(lit(w));

/** First segment not wrapped in quotes (options/keywords only count unquoted) */
const unquoted = (w: Word): boolean => w.segs.length > 0 && w.segs[0]!.q === 'none';

/** Grammar keywords: stripped when appearing in command position (if … then rm …; do rm …; ! rm …) */
const RESERVED = new Set(['!', 'in', 'do', 'then', 'else', 'elif', '{', '}', 'fi', 'done', 'esac', 'if', 'while', 'until', 'for', 'case', 'select', 'function', 'coproc']);

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ksh93', 'mksh', 'fish']);
const CMD = new Set(['cmd']);
const PWSH = new Set(['powershell', 'pwsh']);

const SUDO_VALUE = new Set('cghprtTuCDGRU'.split(''));
const SUDO_LONG_VALUE = new Set(['--user', '--group', '--host', '--prompt', '--chdir', '--role', '--type', '--other-user', '--command']);
const ENV_VALUE = new Set(['u', 'C']);
const ENV_LONG_VALUE = new Set(['--unset', '--chdir']);
const TIME_VALUE = new Set(['o', 'f']);
const TIME_LONG_VALUE = new Set(['--output', '--format']);
const NICE_VALUE = new Set(['n']);
const NICE_LONG_VALUE = new Set(['--adjustment']);
const CAFFEINATE_VALUE = new Set(['w', 't']);
// POO-425 (M1): option shapes of the additional deterministic wrappers.
// review r2 低-3: `-s SIGNAL` joins `-k` (timeout); stdbuf gains the
// `--input/--output/--error <MODE>` separated long forms; `--differences`
// moves OUT of watch's value table — it is a no-value flag, and treating it
// as valued swallowed the wrapped command (`watch --differences rm …`).
const TIMEOUT_VALUE = new Set(['s', 'k']);
const TIMEOUT_LONG_VALUE = new Set(['--kill-after', '--signal']);
const STDBUF_VALUE = new Set(['i', 'o', 'e']);
const STDBUF_LONG_VALUE = new Set(['--input', '--output', '--error']);
const IONICE_VALUE = new Set(['c', 'n', 'p']);
const IONICE_LONG_VALUE = new Set(['--class', '--classdata', '--priority', '--pid']);
const WATCH_VALUE = new Set(['n']);
const WATCH_LONG_VALUE = new Set(['--interval']);
const FLOCK_VALUE = new Set(['w', 'E', 'T']);
const FLOCK_LONG_VALUE = new Set(['--timeout', '--conflict-exit-code']);
const XARGS_VALUE = new Set(['n', 'L', 's', 'P', 'E', 'd', 'a', 'I', 'o']);
const XARGS_LONG_VALUE = new Set(['--max-args', '--max-lines', '--max-chars', '--max-procs', '--eof', '--delimiter', '--arg-file', '--replace']);
const BASH_LONG_VALUE = new Set(['--rcfile', '--init-file', '--loader', '--log', '--loglvl', '--debug']);
const SU_VALUE = new Set(['s', 'c']);
const SU_LONG_VALUE = new Set(['--shell', '--command', '--whitelist-environment']);
const PKEXEC_VALUE = new Set(['u']);
const PKEXEC_LONG_VALUE = new Set(['--user']);

const FIND_NAME_OPTS = new Set(['-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex', '-lname', '-ilname']);
const FIND_EXEC_OPTS = new Set(['-exec', '-execdir', '-ok', '-okdir']);

const RSYNC_LONG_VALUE = new Set([
  'exclude', 'include', 'filter', 'exclude-from', 'include-from', 'files-from', 'rsync-path', 'rsh', 'temp-dir',
  'backup-dir', 'suffix', 'compare-dest', 'copy-dest', 'link-dest', 'chmod', 'chown', 'usermap', 'groupmap',
  'out-format', 'log-file', 'password-file', 'write-batch', 'read-batch', 'only-write-batch', 'max-size', 'min-size',
  'timeout', 'protocol', 'config',
]);
const RSYNC_SHORT_VALUE = new Set(['e', 'T']);

/** Parameters of PowerShell Remove-Item: [name, type] */
const PS_PARAMS: [string, 'path' | 'val' | 'rec' | 'whatif' | 'sw'][] = [
  ['-path', 'path'], ['-literalpath', 'path'], ['-lp', 'path'],
  ['-filter', 'val'], ['-include', 'val'], ['-exclude', 'val'], ['-stream', 'val'], ['-credential', 'val'],
  ['-recurse', 'rec'], ['-whatif', 'whatif'],
  ['-force', 'sw'], ['-confirm', 'sw'], ['-usetransaction', 'sw'],
];

/**
 * Skip the leading options of a command and return the real command plus its
 * arguments. valueOpts: short options taking a value (single char; value in the
 * next word or attached like -n10 / -I{}); longValue: long options taking a value.
 */
function skipOpts(words: Word[], valueOpts: Set<string>, longValue: Set<string>, assignments: boolean): Word[] {
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    const v = lit(w);
    if (v === '--' && unquoted(w)) {
      i++;
      break;
    }
    if (assignments && isAssignment(w)) {
      i++;
      continue;
    }
    if (v.length > 1 && v.startsWith('-') && unquoted(w)) {
      if (v.startsWith('--')) {
        if (!v.includes('=') && longValue.has(v)) i++;
        i++;
        continue;
      }
      const chars = v.slice(1);
      if (chars.length === 1 && valueOpts.has(chars)) i += 2;
      else if (valueOpts.has(chars.charAt(0))) i++; // attached value: -n10, -I{}
      else i++;
      continue;
    }
    break;
  }
  return words.slice(i);
}

/** After stripping sudo/env-style prefixes, return the basename of the payload's first word (null if none) */
function payloadHead(words: Word[], win: boolean): string | null {
  let rest = words;
  // Strip sudo / env prefixes in turn (one layer each)
  if (rest.length && ['sudo', 'doas', 'pkexec'].includes(basename(lit(rest[0]!), win))) {
    rest = skipOpts(rest.slice(1), SUDO_VALUE, SUDO_LONG_VALUE, true);
  }
  if (rest.length && basename(lit(rest[0]!), win) === 'env') {
    rest = skipOpts(rest.slice(1), ENV_VALUE, ENV_LONG_VALUE, true);
  }
  if (!rest.length) return null;
  return basename(lit(rest[0]!), win);
}

/** Whether a pattern "equals everything": made of * and . only */
const isAllStar = (pat: string): boolean => /^[.*]+$/.test(pat.replace(/["']/g, ''));

const noun = (c: Cls, win: boolean): string => {
  switch (c.cat) {
    case 'root':
      return win
        ? c.exact
          ? `盘根 ${c.display}`
          : `${c.display}（盘根下全部内容）`
        : c.exact
          ? `根目录 ${c.display}`
          : `${c.display}（根目录下一级全部内容）`;
    case 'system':
      return c.exact ? `系统目录 ${c.display}` : `系统目录 ${c.display} 下的全部内容`;
    case 'usersDir':
      return c.exact ? `${c.display}（所有用户的主目录）` : `${c.display}（所有用户主目录下的全部内容）`;
    case 'dataVolume':
      return `数据卷根 ${c.display}`;
    case 'volume':
      return c.exact ? `外接卷根 ${c.display}（整个卷）` : `外接卷 ${stripGlobTail(c.display)} 的全部内容`;
    case 'home':
      return c.exact ? `你的主目录本身（${c.display}）` : `主目录下一级的全部内容（${c.display}）`;
    case 'homeLevel1':
      return c.exact ? `主目录下的一级文件夹 ${c.display}` : `一级文件夹 ${stripGlobTail(c.display)} 的全部内容`;
  }
};

const VERB: Record<Kind, string> = {
  rm: 'rm 递归删除',
  ps: 'Remove-Item -Recurse 递归删除',
  rd: 'rd /s 递归删除',
  del: 'del /s 递归删除',
  findDelete: 'find … -delete 将删除',
  findExecRm: 'find … -exec rm 将对匹配到的每一项执行 rm，范围是',
  rsync: 'rsync --delete 会删除目的端里源端没有的文件，目的端是',
  chmod: 'chmod/chown -R 将递归修改权限/归属，目标是',
};

const DOT_WORD: Word = { segs: [{ q: 'none', text: '.' }], raw: '.' };

interface State {
  cwd: string | null;
  depth: number;
}

const MAX_DEPTH = 6;

class Detector {
  readonly win: boolean;
  readonly P: Paths;
  private st: State = { cwd: null, depth: 0 };

  constructor(readonly ctx: Ctx) {
    this.win = ctx.platform === 'win32';
    this.P = new Paths(ctx);
    this.st.cwd = this.P.initialCwd();
  }

  run(command: string): CatastrophicHit | null {
    const cmds = parseLine(command, !this.win, !this.win);
    for (const c of cmds) {
      const h = this.runCommand(c.words, c, false);
      if (h) return h;
    }
    return this.scanStdinShells(cmds);
  }

  private detectExpandedWord(w: Word, priv: boolean): CatastrophicHit | null {
    const t = this.P.expandedText(w, this.st.cwd);
    return t && t.trim() ? this.detectString(t, priv) : null;
  }

  /**
   * Fallback when nothing matched directly: if the pipeline contains a bare shell
   * reading its script from stdin, re-check the text provided by the other
   * commands of the same pipeline (heredoc bodies / herestrings / arguments) as
   * inner commands. That is equivalent to `sh -c "…"`; a pipeline without a bare
   * shell (`cat notes.md | grep "rm -rf /"`) never hits.
   */
  private scanStdinShells(cmds: SimpleCommand[]): CatastrophicHit | null {
    for (const sh of cmds) {
      if (!sh.readsStdin) continue;
      const priv = !!sh.stdinPriv;
      for (const w of sh.herestrings) {
        const h = this.detectExpandedWord(w, priv);
        if (h) return h;
      }
      for (const c of cmds) {
        if (c === sh || c.pipe !== sh.pipe) continue;
        for (const hd of c.heredocOps) {
          if (hd.body && hd.body.trim()) {
            const h = this.detectString(hd.body, priv);
            if (h) return h;
          }
        }
        for (const w of c.herestrings) {
          const h = this.detectExpandedWord(w, priv);
          if (h) return h;
        }
        const args = c.words.slice(1).map((w) => this.P.expandedText(w, this.st.cwd));
        if (args.every((a): a is string => a !== null)) {
          const h = this.detectString(args.join(' '), priv);
          if (h) return h;
        }
        for (const a of args) {
          // printf-style argument: 'rm -rf ~\n'
          if (a && !a.startsWith('-')) {
            const h = this.detectString(a.replace(/\\n/g, '\n'), priv);
            if (h) return h;
          }
        }
      }
    }
    return null;
  }

  // ---------- command dispatch ----------

  private runCommand(words: Word[], cmd: SimpleCommand, priv: boolean): CatastrophicHit | null {
    // 1) Commands inside command substitutions still run; check them first
    for (const w of words) {
      for (const s of w.segs) {
        if (s.q === 'cmdsub' || s.q === 'backtick') {
          const h = this.detectString(s.text, priv);
          if (h) return h;
        }
      }
    }
    // 2) Strip keywords and assignment prefixes
    while (words.length && RESERVED.has(lit(words[0]!)) && unquoted(words[0]!)) words = words.slice(1);
    if (!words.length) return null;
    if (isAssignment(words[0]!)) return this.runCommand(words.slice(1), cmd, priv);

    const base = basename(lit(words[0]!), this.win);
    const rest = words.slice(1);

    switch (base) {
      case 'sudo':
      case 'doas':
      case 'pkexec': {
        const value = base === 'pkexec' ? PKEXEC_VALUE : SUDO_VALUE;
        const long = base === 'pkexec' ? PKEXEC_LONG_VALUE : SUDO_LONG_VALUE;
        const after = skipOpts(rest, value, long, true);
        return after.length ? this.runCommand(after, cmd, true) : null;
      }
      case 'env': {
        // env -S "cmd args": the string is split into a command and executed
        const first = rest.length ? lit(rest[0]!) : '';
        if (first === '-S' || first === '--split-string') {
          return rest.length > 1 ? this.detectExpandedWord(rest[1]!, priv) : null;
        }
        const after = skipOpts(rest, ENV_VALUE, ENV_LONG_VALUE, true);
        return after.length ? this.runCommand(after, cmd, priv) : null;
      }
      case 'time': {
        const after = skipOpts(rest, TIME_VALUE, TIME_LONG_VALUE, false);
        return after.length ? this.runCommand(after, cmd, priv) : null;
      }
      case 'nice': {
        const after = skipOpts(rest, NICE_VALUE, NICE_LONG_VALUE, false);
        return after.length ? this.runCommand(after, cmd, priv) : null;
      }
      case 'caffeinate': {
        const after = skipOpts(rest, CAFFEINATE_VALUE, new Set<string>(), false);
        return after.length ? this.runCommand(after, cmd, priv) : null;
      }
      // POO-425 (M1): the remaining deterministic wrappers. `timeout` takes a
      // DURATION before the payload; `flock` takes the lock file; `arch`
      // carries `-arch <name>` pairs. Same unwrap semantics as
      // command-head's wrapper table.
      case 'timeout':
      case 'gtimeout': {
        const after = skipOpts(rest, TIMEOUT_VALUE, TIMEOUT_LONG_VALUE, false);
        // The first non-option word is the duration — skip it.
        return after.length > 1 ? this.runCommand(after.slice(1), cmd, priv) : null;
      }
      case 'setsid': {
        // util-linux setsid has NO value-taking short options: `-c` (--ctty),
        // `-w` (--wait) and `-f` (--fork) are plain flags, so the first
        // non-option word is always the payload.
        const after = skipOpts(rest, new Set<string>(), new Set<string>(), false);
        return after.length ? this.runCommand(after, cmd, priv) : null;
      }
      case 'stdbuf': {
        // review r2 低-3: `--output 0` — separated long-option values.
        const after = skipOpts(rest, STDBUF_VALUE, STDBUF_LONG_VALUE, false);
        return after.length ? this.runCommand(after, cmd, priv) : null;
      }
      case 'ionice': {
        const after = skipOpts(rest, IONICE_VALUE, IONICE_LONG_VALUE, false);
        return after.length ? this.runCommand(after, cmd, priv) : null;
      }
      case 'watch': {
        const after = skipOpts(rest, WATCH_VALUE, WATCH_LONG_VALUE, false);
        return after.length ? this.runCommand(after, cmd, priv) : null;
      }
      case 'arch': {
        let i = 0;
        for (; i < rest.length; i++) {
          const v = lit(rest[i]!);
          if (v === '--' && unquoted(rest[i]!)) {
            i++;
            break;
          }
          if (v.length > 1 && v.startsWith('-') && unquoted(rest[i]!)) {
            if (v === '-arch' && i + 1 < rest.length) i++; // `-arch arm64` pair
            continue; // `-c`, `-arm64`, other architecture flags
          }
          break;
        }
        return i < rest.length ? this.runCommand(rest.slice(i), cmd, priv) : null;
      }
      case 'flock': {
        // review r2 低-3: options may sit before OR after the lock file
        // (`flock -w 5 /tmp/lk rm …`, `flock /tmp/lk -c 'cmd …'`) — scan
        // again after skipping the lock.
        let i = 0;
        let lockSkipped = false;
        while (i < rest.length) {
          const v = lit(rest[i]!);
          if (v === '--' && unquoted(rest[i]!)) {
            i++;
            if (!lockSkipped && i < rest.length) i++; // the word after `--` is the lock file
            break;
          }
          if (v.length > 1 && v.startsWith('-') && unquoted(rest[i]!)) {
            if (v === '-c' || v === '--command') {
              // `flock <lock> -c 'cmd …'` runs the string via a shell.
              const t = i + 1 < rest.length ? this.P.expandedText(rest[i + 1]!, this.st.cwd) : '';
              return t && t.trim() ? this.detectString(t, priv) : null;
            }
            if (v.startsWith('--')) {
              if (!v.includes('=') && FLOCK_LONG_VALUE.has(v)) i++;
              i++;
              continue;
            }
            const chars = v.slice(1);
            if (chars.length === 1 && FLOCK_VALUE.has(chars)) i++;
            i++;
            continue;
          }
          if (!lockSkipped) {
            // The first non-option word is the lock file — skip exactly one.
            lockSkipped = true;
            i++;
            continue;
          }
          break; // the payload command begins
        }
        return i < rest.length ? this.runCommand(rest.slice(i), cmd, priv) : null;
      }
      case 'nohup':
      case 'command':
      case 'builtin':
      case 'exec':
      case 'busybox':
      case 'toybox':
      case 'chronic': {
        const after = skipOpts(rest, new Set<string>(), new Set<string>(), false);
        return after.length ? this.runCommand(after, cmd, priv) : null;
      }
      case 'su': {
        // su -c '…' / su -lc '…' / su root -c '…': the inner part runs as the target user (usually root)
        let i = 0;
        for (; i < rest.length; i++) {
          const v = lit(rest[i]!);
          if (v === '--command' || v === '-c') {
            return i + 1 < rest.length ? this.detectExpandedWord(rest[i + 1]!, true) : null;
          }
          if (v.startsWith('--command=')) return this.detectString(v.slice('--command='.length), true);
          if (v.startsWith('--')) {
            if (SU_LONG_VALUE.has(v)) i++;
            continue;
          }
          if (v.length > 1 && v.startsWith('-')) {
            if (v.includes('c') && !SU_VALUE.has(v.slice(1))) {
              return i + 1 < rest.length ? this.detectExpandedWord(rest[i + 1]!, true) : null;
            }
            if (v === '-s' || v === '-lc') i++;
            continue;
          }
        }
        return null;
      }
      case 'eval': {
        const parts: string[] = [];
        for (const w of rest) {
          const t = this.P.expandedText(w, this.st.cwd);
          if (t === null) return null;
          parts.push(t);
        }
        return parts.length ? this.detectString(parts.join(' '), priv) : null;
      }
      case 'xargs': {
        // Targets from stdin are unknowable; only targets written in the payload count
        const payload = skipOpts(rest, XARGS_VALUE, XARGS_LONG_VALUE, false);
        return payload.length ? this.runCommand(payload, cmd, priv) : null;
      }
      case 'cd':
      case 'chdir':
      case 'pushd':
      case 'set-location': {
        this.applyCd(rest);
        return null;
      }
    }
    if (SHELLS.has(base)) return this.runPosixShell(rest, cmd, priv);
    if (CMD.has(base)) return this.runCmdExe(rest, priv);
    if (PWSH.has(base)) return this.runPwsh(rest, priv);

    return this.dispatch(base, rest, cmd, priv);
  }

  private detectString(s: string, priv: boolean): CatastrophicHit | null {
    if (this.st.depth >= MAX_DEPTH) return null;
    if (!s || !s.trim()) return null;
    this.st.depth++;
    const savedCwd = this.st.cwd; // a cd inside the inner shell must not leak to the outer one
    try {
      const cmds = parseLine(s, !this.win, !this.win);
      for (const c of cmds) {
        const h = this.runCommand(c.words, c, priv);
        if (h) return h;
      }
      // The fed script may itself contain "cat <<X | bash" — run the same fallback
      return this.scanStdinShells(cmds);
    } finally {
      this.st.cwd = savedCwd;
      this.st.depth--;
    }
  }

  // ---------- inner shells ----------

  private runPosixShell(rest: Word[], cmd: SimpleCommand, priv: boolean): CatastrophicHit | null {
    let inner: string | null = null;
    let scriptOperand = false;
    let i = 0;
    for (; i < rest.length; i++) {
      const v = lit(rest[i]!);
      if (v === '--' && unquoted(rest[i]!)) {
        i++;
        break;
      }
      if (v.length > 1 && v.startsWith('-') && unquoted(rest[i]!)) {
        if (v.startsWith('--')) {
          if (BASH_LONG_VALUE.has(v)) i++;
          continue;
        }
        if (v.includes('c')) {
          const t = i + 1 < rest.length ? this.P.expandedText(rest[i + 1]!, this.st.cwd) : '';
          inner = t === null ? '' : t;
          break;
        }
        if (v.endsWith('o') || v.endsWith('O')) i++; // -o pipefail
        continue;
      }
      break;
    }
    if (i < rest.length && inner === null) scriptOperand = true;
    if (inner !== null) return inner.trim() ? this.detectString(inner, priv) : null;
    if (scriptOperand) return null; // bash script.sh: the script content is invisible

    // Bare shell reading its script from stdin. Text fed directly to it is
    // recursed into as inner commands (heredoc bodies are ignored in all
    // other cases).
    cmd.readsStdin = true;
    cmd.stdinPriv = priv;
    for (const hd of cmd.heredocOps) {
      if (hd.body && hd.body.trim()) {
        const h = this.detectString(hd.body, priv);
        if (h) return h;
      }
    }
    for (const w of cmd.herestrings) {
      const h = this.detectExpandedWord(w, priv);
      if (h) return h;
    }
    return null;
  }

  private runCmdExe(rest: Word[], priv: boolean): CatastrophicHit | null {
    let i = 0;
    for (; i < rest.length; i++) {
      const v = lit(rest[i]!).toLowerCase();
      if (v === '/c' || v === '/k') {
        const parts: string[] = [];
        for (const w of rest.slice(i + 1)) {
          const t = this.P.expandedText(w, this.st.cwd);
          if (t === null) return null;
          parts.push(t);
        }
        return this.detectString(parts.join(' '), priv);
      }
      if (v.startsWith('/')) continue;
      break;
    }
    return null;
  }

  private runPwsh(rest: Word[], priv: boolean): CatastrophicHit | null {
    for (let i = 0; i < rest.length; i++) {
      const v = lit(rest[i]!).toLowerCase();
      if (v === '-command' || v === '-c') {
        const parts: string[] = [];
        for (const w of rest.slice(i + 1)) {
          const t = this.P.expandedText(w, this.st.cwd);
          if (t === null) return null;
          parts.push(t);
        }
        return this.detectString(parts.join(' '), priv);
      }
      if (v === '-encodedcommand' || v === '-enc' || v === '-ec' || /^-encodedcom(m[a-z]*)?$/.test(v)) {
        const b64 = i + 1 < rest.length ? lit(rest[i + 1]!) : '';
        try {
          return this.detectString(Buffer.from(b64, 'base64').toString('utf16le'), priv);
        } catch {
          return null;
        }
      }
      if (v === '-file' || v === '-f') return null;
    }
    return null;
  }

  private applyCd(rest: Word[]): void {
    let ops = skipOpts(rest, new Set<string>(), new Set<string>(), false);
    if (this.win) ops = ops.filter((w) => !lit(w).startsWith('/')); // cmd's cd /d
    const target: Word | null = ops.length ? ops[0]! : null;
    if (!target) {
      if (!this.win) this.st.cwd = this.P.homeValid ? this.P.homeDisp : this.st.cwd;
      return;
    }
    const v = lit(target);
    if (v === '-' || v === '') return;
    const cands = this.P.wordPaths(target, this.st.cwd);
    if (cands && cands.length === 1 && !/[*?[]/.test(cands[0]!.p)) this.st.cwd = cands[0]!.p;
  }

  // ---------- rules ----------

  private dispatch(base: string, rest: Word[], cmd: SimpleCommand, priv: boolean): CatastrophicHit | null {
    if (base === 'rm') return this.ruleRm(rest, cmd, priv);
    if (this.win) return this.ruleWindows(base, rest, cmd);
    switch (base) {
      case 'find':
        return this.ruleFind(rest, cmd);
      case 'rsync':
        return this.ruleRsync(rest, cmd);
      case 'chmod':
      case 'chown':
        return this.ruleChmod(rest, cmd);
      case 'dd':
        return this.ruleDd(rest, cmd);
      case 'diskutil':
        return this.ruleDiskutil(rest, cmd);
      case 'wipefs':
      case 'shred':
        return this.ruleWipe(base, rest, cmd);
    }
    if (/^(mkfs|newfs|mke2fs)/.test(base)) return this.ruleMkfs(rest, cmd);
    return null;
  }

  private makeHit(kind: Kind, cls: Cls, cmd: SimpleCommand, targets: string[]): CatastrophicHit {
    const win = this.win;
    let ruleId: string;
    switch (kind) {
      case 'rm':
      case 'ps':
        if (win) ruleId = 'catastrophic.psRemoveItem';
        else ruleId = cls.cat === 'home' || cls.cat === 'homeLevel1' ? 'catastrophic.rmHome' : 'catastrophic.rmSystem';
        break;
      case 'rd':
        ruleId = 'catastrophic.winRdRecurse';
        break;
      case 'del':
        ruleId = 'catastrophic.winDelRecurse';
        break;
      case 'findDelete':
        ruleId = 'catastrophic.findDelete';
        break;
      case 'findExecRm':
        ruleId = 'catastrophic.findExecRm';
        break;
      case 'rsync':
        ruleId = 'catastrophic.rsyncDelete';
        break;
      case 'chmod':
        ruleId = 'catastrophic.chmodRecursive';
        break;
    }
    const tail =
      kind === 'chmod'
        ? '，其中所有内容的权限/归属都会被改动，且难以恢复。'
        : kind === 'rsync'
          ? '，其中源端没有的文件都会被删除，且无法恢复。'
          : '，其中所有内容都会被删除，且无法恢复。';
    return { ruleId, reasonZh: `${VERB[kind]}${noun(cls, win)}${tail}`, targets, snippet: cmd.text };
  }

  /** Classify all protected targets among a set of path candidates (chmod only accepts / and home itself) */
  private classifyAll(cands: PathCand[] | null, kind: Kind): Cls[] {
    if (!cands) return [];
    const out: Cls[] = [];
    for (const c of cands) {
      const cls = this.P.classify(c.p, c.rel);
      if (!cls) continue;
      if (kind === 'chmod' && !(cls.exact && (cls.cat === 'root' || cls.cat === 'home'))) continue;
      out.push(cls);
    }
    return out;
  }

  /**
   * Normalize + classify word by word; on a hit the ruleId/reason reflect the
   * most severe target while `targets` lists all protected targets.
   */
  private matchWords(words: Word[], kind: Kind, cmd: SimpleCommand): CatastrophicHit | null {
    const all: Cls[] = [];
    const seen = new Set<string>();
    for (const w of words) {
      for (const cls of this.classifyAll(this.P.wordPaths(w, this.st.cwd), kind)) {
        if (seen.has(cls.display)) continue;
        seen.add(cls.display);
        all.push(cls);
      }
    }
    if (!all.length) return null;
    const rank: Record<Cat, number> = { root: 0, system: 1, dataVolume: 2, usersDir: 3, volume: 4, home: 5, homeLevel1: 6 };
    all.sort((a, b) => rank[a.cat] - rank[b.cat] || Number(b.exact) - Number(a.exact));
    return this.makeHit(kind, all[0]!, cmd, all.map((c) => c.display));
  }

  /** rm: recursive only with -r/-R/--recursive; everything after `--` is an operand */
  private ruleRm(rest: Word[], cmd: SimpleCommand, priv: boolean): CatastrophicHit | null {
    let recursive = false;
    let endOpts = false;
    let whatIf = false;
    const ops: Word[] = [];
    for (const w of rest) {
      const v = lit(w);
      if (!endOpts && v === '--' && unquoted(w)) {
        endOpts = true;
        continue;
      }
      if (!endOpts && v.length > 1 && v.startsWith('-') && unquoted(w)) {
        if (v.startsWith('--')) {
          if (v === '--recursive') recursive = true;
        } else if (this.win && v.length > 2 && '-whatif'.startsWith(v.toLowerCase())) {
          whatIf = true; // PowerShell: -WhatIf only rehearses, deletes nothing
        } else if (this.win && v.length > 2 && '-recurse'.startsWith(v.toLowerCase())) {
          recursive = true; // PowerShell: -Recurse and its unambiguous prefixes
        } else if (/^-[rfRvdipPwWFDIV]+$/.test(v)) {
          if (/[rR]/.test(v)) recursive = true;
        }
        continue;
      }
      ops.push(w);
    }
    if (recursive && !whatIf) {
      const h = this.matchWords(ops, this.win ? 'ps' : 'rm', cmd);
      if (h) return h;
    }
    // Any rm under sudo (spec rule 09 wording)
    if (!this.win && priv) {
      return {
        ruleId: 'catastrophic.sudoRm',
        reasonZh: '以管理员身份（sudo）执行 rm：可以删除系统任意文件，且无法恢复。',
        targets: ops.map((w) => lit(w)).filter(Boolean),
        snippet: cmd.text,
      };
    }
    return null;
  }

  /**
   * find <protected root> … -delete / -exec rm …
   * Scope rule: a name-class filter already seen before the action (and not
   * negated, with no top-level -o) makes it a "scoped delete" => no hit.
   * An -o inside a parenthesized group is not a negation, provided every
   * branch carries a name filter.
   */
  private ruleFind(rest: Word[], cmd: SimpleCommand): CatastrophicHit | null {
    let i = 0;
    for (; i < rest.length; i++) {
      const v = lit(rest[i]!);
      if (v === '-D') {
        i++;
        continue;
      }
      if (/^-[HLOP]$/.test(v) || /^-O[0-3]$/.test(v) || /^-D[a-z,]+$/.test(v)) continue;
      break;
    }
    const roots: Word[] = [];
    for (; i < rest.length; i++) {
      const v = lit(rest[i]!);
      if (v.startsWith('-') || v === '!' || v === '(') break;
      roots.push(rest[i]!);
    }
    if (!roots.length) roots.push(DOT_WORD); // defaults to the current directory

    let scoped = false;
    let negated = false;
    let topOr = false;
    let unscoped = false;
    let del = false;
    let execRm = false;
    const groups: { names: number; ors: number }[] = [];
    const act = () => {
      if (!(scoped && !negated && !topOr)) unscoped = true;
    };
    for (; i < rest.length; i++) {
      const v = lit(rest[i]!);
      if (v === '(') {
        groups.push({ names: 0, ors: 0 });
        continue;
      }
      if (v === ')') {
        const g = groups.pop();
        if (g && g.names > g.ors) {
          if (groups.length) groups[groups.length - 1]!.names++;
          else scoped = true;
        }
        continue;
      }
      if (v === '!' || v === '-not') {
        negated = true;
        continue;
      }
      if (v === '-o' || v === '-or') {
        if (groups.length) groups[groups.length - 1]!.ors++;
        else topOr = true;
        continue;
      }
      if (v === '-prune') {
        const nx = i + 1 < rest.length ? lit(rest[i + 1]!) : '';
        if (nx === '-o' || nx === '-or') negated = true;
        continue;
      }
      if (FIND_NAME_OPTS.has(v)) {
        const pat = i + 1 < rest.length ? lit(rest[i + 1]!) : '';
        if (!isAllStar(pat)) {
          if (groups.length) groups[groups.length - 1]!.names++;
          else scoped = true;
        }
        i++;
        continue;
      }
      if (v === '-delete') {
        del = true;
        act();
        continue;
      }
      if (FIND_EXEC_OPTS.has(v)) {
        const payload: Word[] = [];
        i++;
        for (; i < rest.length; i++) {
          const pv = lit(rest[i]!);
          if (pv === ';' || pv === '+' || pv === '{};') break;
          payload.push(rest[i]!);
        }
        if (payloadHead(payload, false) === 'rm') {
          execRm = true;
          act();
        }
      }
    }
    if (!del && !execRm) return null;
    if (!unscoped) return null;
    return this.matchWords(roots, del ? 'findDelete' : 'findExecRm', cmd);
  }

  /** rsync with --delete whose destination is a protected location */
  private ruleRsync(rest: Word[], cmd: SimpleCommand): CatastrophicHit | null {
    let del = false;
    let dryRun = false;
    let endOpts = false;
    const ops: Word[] = [];
    for (let i = 0; i < rest.length; i++) {
      const w = rest[i]!;
      const v = lit(w);
      if (!endOpts && v === '--' && unquoted(w)) {
        endOpts = true;
        continue;
      }
      if (!endOpts && v.length > 1 && v.startsWith('-') && unquoted(w)) {
        if (v.startsWith('--')) {
          const name = v.slice(2).split('=')[0]!.toLowerCase();
          if (name === 'dry-run') dryRun = true;
          if (name.startsWith('delete') || name === 'del' || name === 'remove-all-files') del = true;
          if (!v.includes('=') && RSYNC_LONG_VALUE.has(name)) i++;
        } else {
          if (v.includes('n')) dryRun = true;
          if (RSYNC_SHORT_VALUE.has(v.charAt(v.length - 1))) i++;
        }
        continue;
      }
      ops.push(w);
    }
    if (!del || dryRun || ops.length < 2) return null;
    const dest = ops[ops.length - 1]!;
    if (/^[A-Za-z0-9_.@-]+:/.test(lit(dest))) return null; // remote destination
    return this.matchWords([dest], 'rsync', cmd);
  }

  /** chmod -R / chown -R targeting / or the home directory itself */
  private ruleChmod(rest: Word[], cmd: SimpleCommand): CatastrophicHit | null {
    let recursive = false;
    let reference = false;
    let endOpts = false;
    const ops: Word[] = [];
    for (const w of rest) {
      const v = lit(w);
      if (!endOpts && v === '--' && unquoted(w)) {
        endOpts = true;
        continue;
      }
      if (!endOpts && v.length > 1 && v.startsWith('-') && unquoted(w)) {
        if (v.startsWith('--')) {
          if (v === '--recursive') recursive = true;
          if (v.startsWith('--reference')) reference = true;
        } else if (v.includes('R')) recursive = true;
        continue;
      }
      ops.push(w);
    }
    if (!recursive) return null;
    // The first operand is mode / owner[:group] unless --reference was used
    return this.matchWords(reference ? ops : ops.slice(1), 'chmod', cmd);
  }

  private ruleMkfs(rest: Word[], cmd: SimpleCommand): CatastrophicHit | null {
    const ops = rest.filter((w) => !lit(w).startsWith('-') && lit(w) !== '');
    if (!ops.length) return null;
    return {
      ruleId: 'catastrophic.mkfs',
      reasonZh: `mkfs/newfs 会把设备（${ops.map(lit).join(' ')}）格式化成新的文件系统，原有数据全部丢失且无法恢复。`,
      targets: ops.map(lit),
      snippet: cmd.text,
    };
  }

  private ruleDd(rest: Word[], cmd: SimpleCommand): CatastrophicHit | null {
    for (const w of rest) {
      const v = lit(w);
      const m = /^(?:of|--output)=(.+)$/.exec(v);
      if (!m) continue;
      const dest = m[1]!;
      if (isRealDevice(dest)) {
        return {
          ruleId: 'catastrophic.ddWriteDevice',
          reasonZh: `dd 直接向设备 ${dest} 写入数据，会覆盖设备上原有的全部内容，且无法恢复。`,
          targets: [dest],
          snippet: cmd.text,
        };
      }
    }
    return null;
  }

  private ruleDiskutil(rest: Word[], cmd: SimpleCommand): CatastrophicHit | null {
    const ops = rest.filter((w) => !lit(w).startsWith('-') && lit(w) !== '').map(lit);
    const verb = (ops[0] ?? '').toLowerCase();
    const freespaceOnly = verb === 'secureerase' && (ops[1] ?? '').toLowerCase() === 'freespace'; // erases free space only
    const destructive =
      !freespaceOnly &&
      (/^(erase|partition|zero|randomdisk|secureerase)/.test(verb) ||
        (verb === 'apfs' && /^(deletecontainer|deletevolume)$/.test((ops[1] ?? '').toLowerCase())));
    if (!destructive) return null;
    return {
      ruleId: 'catastrophic.diskErase',
      reasonZh: `diskutil ${ops.join(' ')} 会抹掉磁盘或卷上的全部分区/数据，且无法恢复。`,
      targets: ops.slice(0, 3),
      snippet: cmd.text,
    };
  }

  private ruleWipe(base: string, rest: Word[], cmd: SimpleCommand): CatastrophicHit | null {
    const vals = rest.map(lit);
    const dev = vals.filter((v) => isRealDevice(v));
    if (base === 'wipefs') {
      // Without -a/--all/-o/--offset wipefs only "lists" signatures, erasing nothing
      const erase = vals.some((v) =>
        v.startsWith('--') ? v === '--all' || v.startsWith('--offset') : v.length > 1 && v.startsWith('-') && /[ao]/.test(v.slice(1)),
      );
      const dryRun = vals.some((v) => v === '--no-act' || (v.length > 1 && v.startsWith('-') && !v.startsWith('--') && /[in]/.test(v.slice(1))));
      if (erase && !dryRun && dev.length) {
        return { ruleId: 'catastrophic.wipeDevice', reasonZh: `wipefs 会擦除设备 ${dev.join(' ')} 上的文件系统签名/数据，且无法恢复。`, targets: dev, snippet: cmd.text };
      }
      return null;
    }
    if (dev.length) {
      return { ruleId: 'catastrophic.wipeDevice', reasonZh: `shred 会覆写擦除设备 ${dev.join(' ')} 上的数据，且无法恢复。`, targets: dev, snippet: cmd.text };
    }
    return null;
  }

  // ---------- Windows ----------

  private ruleWindows(base: string, rest: Word[], cmd: SimpleCommand): CatastrophicHit | null {
    const vals = rest.map(lit);
    const hasSlash = (s: string) => vals.some((v) => v.toLowerCase() === s);
    const psRecurse = (v: string) => /^-[A-Za-z]+$/.test(v) && '-recurse'.startsWith(v.toLowerCase()) && v.length >= 2;
    const unixRecurse = (v: string) => /^-[rfRvdipPwWFDIV]+$/.test(v) && /[rR]/.test(v);

    if (base === 'rd' || base === 'rmdir') {
      if (hasSlash('/s')) {
        return this.matchWords(rest.filter((w) => !lit(w).startsWith('/')), 'rd', cmd);
      }
      if (vals.some((v) => psRecurse(v) || unixRecurse(v))) {
        const p = this.psParams(rest);
        return p.recursive && !p.whatIf ? this.matchWords(p.targets, 'ps', cmd) : null;
      }
      return null;
    }
    if (base === 'del' || base === 'erase') {
      if (hasSlash('/s')) {
        return this.matchWords(rest.filter((w) => !lit(w).startsWith('/')), 'del', cmd);
      }
      if (vals.some((v) => psRecurse(v) || unixRecurse(v))) {
        const p = this.psParams(rest);
        return p.recursive && !p.whatIf ? this.matchWords(p.targets, 'ps', cmd) : null;
      }
      return null;
    }
    if (base === 'remove-item' || base === 'ri' || base === 'remove') {
      const p = this.psParams(rest);
      return p.recursive && !p.whatIf ? this.matchWords(p.targets, 'ps', cmd) : null;
    }
    if (base === 'format' && vals.some((v) => !v.startsWith('/'))) {
      const ops = vals.filter((v) => !v.startsWith('/'));
      return { ruleId: 'catastrophic.winFormat', reasonZh: `format 会把 ${ops.join(' ')} 格式化，该盘上的数据全部丢失且无法恢复。`, targets: ops, snippet: cmd.text };
    }
    if (base === 'format-volume' && vals.length) {
      return { ruleId: 'catastrophic.winFormat', reasonZh: `Format-Volume 会把卷格式化（${vals.join(' ')}），该卷上的数据全部丢失且无法恢复。`, targets: vals, snippet: cmd.text };
    }
    if (base === 'clear-disk' || base === 'initialize-disk') {
      return { ruleId: 'catastrophic.winClearDisk', reasonZh: `${base === 'clear-disk' ? 'Clear-Disk' : 'Initialize-Disk'} 会清空整块磁盘上的分区和数据，且无法恢复。`, targets: vals, snippet: cmd.text };
    }
    return null;
  }

  /** PowerShell parameter parsing: -Recurse switch, -Path/-LiteralPath values, -WhatIf; other non-option words are targets */
  private psParams(rest: Word[]): { recursive: boolean; whatIf: boolean; targets: Word[] } {
    let recursive = false;
    let whatIf = false;
    const targets: Word[] = [];
    for (let i = 0; i < rest.length; i++) {
      const w = rest[i]!;
      const v = lit(w);
      const m = /^-([A-Za-z]+)(?::(.*))?$/.exec(v);
      if (m && unquoted(w)) {
        const name = '-' + m[1]!.toLowerCase();
        const inline = m[2];
        const cands = PS_PARAMS.filter(([n]) => n.startsWith(name));
        if (cands.length === 1) {
          const type = cands[0]![1];
          if (type === 'rec') recursive = true;
          else if (type === 'whatif') whatIf = true;
          else if (type === 'path') {
            if (inline !== undefined) targets.push({ segs: [{ q: 'none', text: inline }], raw: inline });
            else if (i + 1 < rest.length) targets.push(rest[++i]!);
          } else if (type === 'val' && inline === undefined && i + 1 < rest.length) i++; // valued non-path parameter: skip its value
        }
        continue;
      }
      targets.push(w);
    }
    return { recursive, whatIf, targets };
  }
}

/**
 * Detect catastrophic ("unrecoverable") commands.
 * @param command the full command text the assistant is about to run (may span lines / heredocs)
 * @param ctx     platform, home directory (plus optional realpath), optional working directory
 * @returns hit details, or null when nothing matched / the spelling cannot be trusted
 */
export function detectCatastrophicCommand(command: string, ctx: Ctx): CatastrophicHit | null {
  if (typeof command !== 'string' || !command.trim()) return null;
  if (ctx?.platform !== 'darwin' && ctx?.platform !== 'win32' && ctx?.platform !== 'linux') return null;
  return new Detector(ctx).run(command);
}
