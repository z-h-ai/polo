/**
 * Session Working Directory — strict path boundary and IO (POO-286 U1).
 *
 * The main-assistant host tools (image generation, screenshot save, AirDrop
 * publish) are only allowed to touch the session's managed working directory.
 * This module owns that boundary:
 *
 * - `openSessionWorkdir` validates the managed root ONCE per call: it must
 *   already exist and be a directory (realpath'd). It never creates anything —
 *   a missing root fails closed with `working_directory_unavailable`.
 * - `resolveSessionWorkdirPath` implements the strict containment algorithm
 *   from the plan (D7):
 *     1. `~` is expanded with the same rule the agent uses (`~/x` or exactly
 *        `~` → home directory; never `~user`).
 *     2. Relative inputs are joined onto the realpath'd root and must stay
 *        inside it after lexical `..` normalization; absolute inputs are kept
 *        as-is because they may reach the SAME directory through a different
 *        spelling (macOS `/tmp` → `/private/tmp`, Windows casing).
 *     3. The deepest existing ancestor (lstat-based, so symlinks count as
 *        existing) is realpath'd; unresolved (dangling) symlinks fail closed.
 *     4. The realpath'd ancestor must equal the realpath'd root or lie inside
 *        it — separator-aware via path.relative, case-insensitive on win32.
 *        This rejects symlink escapes while letting inside-root symlinks
 *        through.
 * - Reads enforce an explicit byte limit (`path_too_large`); writes create
 *   missing parent directories and replace the target atomically
 *   (same-directory temp file + rename). Both harden against a concurrent
 *   writer swapping a path component mid-call: reads open with `O_NOFOLLOW`
 *   and verify the opened inode (dev/ino) against the resolved `stat`, writes
 *   re-realpath the parent directory before the temp write and the rename
 *   (plan D12 / review P2-4, defense in depth).
 * - `collectSessionWorkdirFiles` walks a directory skipping dotfiles and
 *   symlinks (symlinks are counted, never followed), consults `includeDir`
 *   before descending into any directory, and enforces three independent
 *   limits (file count, per-file bytes, total bytes).
 *
 * Deliberately NOT `validateFilePath` (server-core): that helper allows the
 * whole home directory and /tmp, which is far outside the session working
 * directory contract.
 */

import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';

/**
 * `O_NOFOLLOW` is POSIX-only; on platforms that do not define it the open
 * simply falls back to the fstat identity check below (review P2-4, defense
 * in depth — the containment resolution remains the primary boundary).
 */
const READ_NO_FOLLOW_FLAG = 'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;

// ============================================================
// Errors
// ============================================================

export type SessionWorkdirErrorCode =
  | 'working_directory_unavailable'
  | 'path_outside_working_directory'
  | 'path_not_found'
  | 'path_too_large'
  | 'io_failed';

export class SessionWorkdirError extends Error {
  constructor(
    readonly code: SessionWorkdirErrorCode,
    detail: string,
  ) {
    super(`[${code}] ${detail}`);
    this.name = 'SessionWorkdirError';
  }
}

// ============================================================
// Path containment helpers (pure, exported for win32 coverage)
// ============================================================

export type SessionWorkdirPathPlatform = 'win32' | 'posix';

function platformRelative(from: string, to: string, platform: SessionWorkdirPathPlatform): string {
  return platform === 'win32' ? path.win32.relative(from, to) : path.posix.relative(from, to);
}

/**
 * Separator-aware containment check between two RESOLVED absolute paths.
 *
 * - Uses path.relative instead of string prefix matching, so `/a/b` and
 *   `/a/bc` are never confused.
 * - Case-insensitive on win32 (realpath returns true filesystem casing there);
 *   case-sensitive elsewhere.
 * - `target === root` counts as inside.
 */
export function sessionWorkdirPathContains(
  root: string,
  target: string,
  options?: { platform?: SessionWorkdirPathPlatform },
): boolean {
  const platform = options?.platform ?? (process.platform === 'win32' ? 'win32' : 'posix');
  const normalize = (value: string) => (platform === 'win32' ? value.toLowerCase() : value);
  const rel = platformRelative(normalize(root), normalize(target), platform);
  return rel === '' || (!rel.startsWith('..') && !platformIsAbsolute(rel, platform));
}

function platformIsAbsolute(value: string, platform: SessionWorkdirPathPlatform): boolean {
  return platform === 'win32' ? path.win32.isAbsolute(value) : path.posix.isAbsolute(value);
}

/**
 * Agent-style `~` expansion (same rule as mode-manager's expandHome):
 * `~/…` or exactly `~` expands to the home directory; `~user` does not.
 */
export function expandSessionWorkdirHome(rawPath: string): string {
  if (rawPath === '~' || rawPath.startsWith('~/')) {
    return rawPath.replace(/^~/, homedir());
  }
  return rawPath;
}

// ============================================================
// Open (validate the root once)
// ============================================================

export interface SessionWorkdir {
  /** Realpath'd absolute root — the containment base for every operation. */
  readonly root: string;
}

/**
 * Validate the session's managed working directory. The directory must ALREADY
 * exist and be a directory; nothing is ever created here (a missing root is a
 * configuration problem, not something to paper over with mkdir).
 */
export async function openSessionWorkdir(workingDirectory: string | null | undefined): Promise<SessionWorkdir> {
  if (typeof workingDirectory !== 'string' || workingDirectory.trim() === '') {
    throw new SessionWorkdirError('working_directory_unavailable', 'session has no working directory');
  }
  let root: string;
  try {
    root = await realpath(workingDirectory);
  } catch (error) {
    throw new SessionWorkdirError(
      'working_directory_unavailable',
      `working directory is missing (${(error as NodeJS.ErrnoException).code ?? String(error)})`,
    );
  }
  let rootStat;
  try {
    rootStat = await stat(root);
  } catch (error) {
    throw new SessionWorkdirError(
      'working_directory_unavailable',
      `working directory is not accessible (${(error as NodeJS.ErrnoException).code ?? String(error)})`,
    );
  }
  if (!rootStat.isDirectory()) {
    throw new SessionWorkdirError('working_directory_unavailable', 'working directory path is not a directory');
  }
  return { root };
}

// ============================================================
// Resolve (strict containment)
// ============================================================

export interface SessionWorkdirPathIntent {
  /** Reject (path_not_found) when the final path does not exist. */
  mustExist: boolean;
  /** Expected final entry type; checked via stat (follows inside-root symlinks). */
  kind: 'file' | 'dir';
}

export interface ResolvedSessionWorkdirPath {
  /** Workdir-relative path with forward slashes ('' when the path IS the root). */
  relativePath: string;
  /** Native absolute path, fully realpath-resolved for existing segments. */
  absolutePath: string;
}

interface AncestorResolution {
  absolutePath: string;
}

/**
 * Strictly resolve `rawPath` inside `workdir`. Throws:
 * - `path_outside_working_directory` — lexical `..` escape, root-external
 *   absolute path, or any symlink (existing or dangling) that resolves outside.
 * - `path_not_found` — `intent.mustExist` and the final path is missing or has
 *   the wrong type.
 */
export async function resolveSessionWorkdirPath(
  workdir: SessionWorkdir,
  rawPath: string,
  intent: SessionWorkdirPathIntent,
): Promise<ResolvedSessionWorkdirPath> {
  if (typeof rawPath !== 'string') {
    throw new SessionWorkdirError('path_outside_working_directory', 'path must be a string');
  }
  const expanded = expandSessionWorkdirHome(rawPath);
  const isAbsolute = path.isAbsolute(expanded);
  // Relative inputs (including '' and '.') are anchored at the realpath'd
  // root; path.resolve lexicalizes `..`/`.` segments so any remaining escape
  // is textual and can be rejected outright.
  const candidate = isAbsolute ? path.resolve(expanded) : path.resolve(workdir.root, expanded);
  if (!isAbsolute && !sessionWorkdirPathContains(workdir.root, candidate)) {
    throw new SessionWorkdirError('path_outside_working_directory', `relative path escapes the working directory: ${rawPath}`);
  }

  const resolved = await resolveThroughRealAncestors(workdir, candidate);
  const relativePath = toWorkdirRelativePath(workdir.root, resolved.absolutePath);

  if (intent.mustExist) {
    let entryStat;
    try {
      entryStat = await stat(resolved.absolutePath);
    } catch {
      throw new SessionWorkdirError('path_not_found', `path does not exist: ${relativePath || '(workdir root)'}`);
    }
    const isExpectedKind = intent.kind === 'file' ? entryStat.isFile() : entryStat.isDirectory();
    if (!isExpectedKind) {
      throw new SessionWorkdirError(
        'path_not_found',
        `path is not a ${intent.kind}: ${relativePath || '(workdir root)'}`,
      );
    }
  }

  return { relativePath, absolutePath: resolved.absolutePath };
}

/**
 * Walk from `candidate` up to the deepest ancestor that exists per lstat
 * (symlinks count as existing), realpath it, and re-append the non-existent
 * remainder. Every EXISTING intermediate (including any symlink) is therefore
 * resolved through realpath and forced back under the root — a symlink pointing
 * outside, or a dangling symlink that cannot be proven inside, fails closed.
 */
async function resolveThroughRealAncestors(workdir: SessionWorkdir, candidate: string): Promise<AncestorResolution> {
  const rootReal = workdir.root;
  let walkPath = candidate;
  // The lexical candidate is anchored under the root (relative case) or is an
  // arbitrary spelling of some path (absolute case). Bound the upward walk at
  // the filesystem root; the realpath'd workdir root always exists, so for the
  // anchored case the walk stops there at worst.
  for (;;) {
    let exists = false;
    try {
      await lstat(walkPath);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      let realAncestor: string;
      try {
        realAncestor = await realpath(walkPath);
      } catch {
        // lstat succeeded but realpath failed → dangling symlink somewhere in
        // this segment. Its target cannot be proven to stay inside the root.
        throw new SessionWorkdirError(
          'path_outside_working_directory',
          `path contains a symlink that cannot be resolved inside the working directory: ${walkPath}`,
        );
      }
      if (!sessionWorkdirPathContains(rootReal, realAncestor)) {
        throw new SessionWorkdirError(
          'path_outside_working_directory',
          `path resolves outside the working directory through ${walkPath}`,
        );
      }
      const remainder = path.relative(walkPath, candidate);
      const absolutePath = remainder === '' ? realAncestor : path.join(realAncestor, remainder);
      // The ancestor is proven inside; the remainder was lexicalized before the
      // walk (no `..`), so the join stays inside.
      if (!sessionWorkdirPathContains(rootReal, absolutePath)) {
        throw new SessionWorkdirError('path_outside_working_directory', `path escapes the working directory: ${candidate}`);
      }
      return { absolutePath };
    }
    const parent = path.dirname(walkPath);
    if (parent === walkPath) {
      // Reached the filesystem root without finding any existing ancestor —
      // impossible in practice (the realpath'd root exists), fail closed.
      throw new SessionWorkdirError('path_outside_working_directory', `path has no existing ancestor inside the working directory: ${candidate}`);
    }
    walkPath = parent;
  }
}

function toWorkdirRelativePath(rootReal: string, absolutePath: string): string {
  const rel = path.relative(rootReal, absolutePath);
  if (rel === '') return '';
  return rel.split(path.sep).join('/');
}

// ============================================================
// Read / write
// ============================================================

export interface ReadSessionWorkdirFileResult {
  data: Uint8Array;
  bytes: number;
}

export async function readSessionWorkdirFile(
  workdir: SessionWorkdir,
  rawPath: string,
  maxBytes: number,
): Promise<ReadSessionWorkdirFileResult> {
  const resolved = await resolveSessionWorkdirPath(workdir, rawPath, { mustExist: true, kind: 'file' });
  let entryStat;
  try {
    entryStat = await stat(resolved.absolutePath);
  } catch {
    throw new SessionWorkdirError('path_not_found', `path does not exist: ${resolved.relativePath}`);
  }
  if (!entryStat.isFile()) {
    throw new SessionWorkdirError('path_not_found', `path is not a regular file: ${resolved.relativePath}`);
  }
  if (entryStat.size > maxBytes) {
    throw new SessionWorkdirError(
      'path_too_large',
      `file is ${entryStat.size} bytes, limit is ${maxBytes}: ${resolved.relativePath}`,
    );
  }
  // Defense in depth (plan D12 / review P2-4): resolution verified containment,
  // but a concurrent writer can swap the final path component between that
  // check and the read. Open WITHOUT following a final symlink, then prove the
  // opened inode (fstat dev/ino) is the one that was just verified — otherwise
  // fail closed. Reading through the verified handle also closes the
  // stat→read window.
  try {
    const handle = await open(resolved.absolutePath, fsConstants.O_RDONLY | READ_NO_FOLLOW_FLAG);
    try {
      const handleStat = await handle.stat();
      if (handleStat.dev !== entryStat.dev || handleStat.ino !== entryStat.ino) {
        throw new SessionWorkdirError(
          'path_outside_working_directory',
          `file changed identity while being opened: ${resolved.relativePath}`,
        );
      }
      const data = await handle.readFile();
      return { data: new Uint8Array(data), bytes: data.byteLength };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof SessionWorkdirError) throw error;
    const errorCode = (error as NodeJS.ErrnoException).code;
    if (errorCode === 'ENOENT') {
      throw new SessionWorkdirError('path_not_found', `path does not exist: ${resolved.relativePath}`);
    }
    if (errorCode === 'ELOOP') {
      // O_NOFOLLOW refused a symlink swapped in after resolution.
      throw new SessionWorkdirError(
        'path_outside_working_directory',
        `path was swapped for a symlink while being opened: ${resolved.relativePath}`,
      );
    }
    throw new SessionWorkdirError('io_failed', `failed to read ${resolved.relativePath}: ${String(error)}`);
  }
}

export interface WriteSessionWorkdirFileResult {
  relativePath: string;
  absolutePath: string;
  bytes: number;
}

/**
 * Defense in depth (plan D12 / review P2-4): re-realpath the parent directory
 * and re-prove containment right before bytes land or the rename fires. A
 * concurrent writer that swapped an intermediate directory for a symlink to
 * the outside fails closed instead of leaking writes out of the root.
 */
async function assertParentInsideWorkdir(
  workdir: SessionWorkdir,
  parentDir: string,
  relativePath: string,
): Promise<void> {
  let parentReal: string;
  try {
    parentReal = await realpath(parentDir);
  } catch (error) {
    throw new SessionWorkdirError(
      'path_outside_working_directory',
      `parent directory cannot be resolved inside the working directory (${(error as NodeJS.ErrnoException).code ?? String(error)}): ${relativePath}`,
    );
  }
  if (!sessionWorkdirPathContains(workdir.root, parentReal)) {
    throw new SessionWorkdirError(
      'path_outside_working_directory',
      `parent directory resolves outside the working directory: ${relativePath}`,
    );
  }
}

/**
 * Write bytes into the working directory. Missing parent directories are
 * created; the target is replaced atomically (temp file in the same directory
 * + rename), so a concurrent reader never sees a partial file. An existing
 * target that is a directory fails with io_failed.
 */
export async function writeSessionWorkdirFile(
  workdir: SessionWorkdir,
  rawPath: string,
  bytes: Uint8Array,
  options?: { maxBytes?: number },
): Promise<WriteSessionWorkdirFileResult> {
  if (options?.maxBytes !== undefined && bytes.byteLength > options.maxBytes) {
    throw new SessionWorkdirError(
      'path_too_large',
      `payload is ${bytes.byteLength} bytes, limit is ${options.maxBytes}`,
    );
  }
  const resolved = await resolveSessionWorkdirPath(workdir, rawPath, { mustExist: false, kind: 'file' });
  if (resolved.relativePath === '') {
    throw new SessionWorkdirError('path_outside_working_directory', 'refusing to write the working directory itself');
  }
  try {
    const parentDir = path.dirname(resolved.absolutePath);
    await mkdir(parentDir, { recursive: true });
    // Re-verify the parent AFTER mkdir and AGAIN before the rename: resolution
    // proved containment, but mkdir/temp-write/rename each resolve through
    // whatever the directory chain is at that moment.
    await assertParentInsideWorkdir(workdir, parentDir, resolved.relativePath);
    // Atomic replace: same-directory temp + rename. Rename over an existing
    // file is atomic on POSIX and Windows; readers never observe a partial write.
    const tempPath = `${resolved.absolutePath}.tmp-${randomBytes(8).toString('hex')}`;
    try {
      await writeFile(tempPath, bytes);
      await assertParentInsideWorkdir(workdir, parentDir, resolved.relativePath);
      await rename(tempPath, resolved.absolutePath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => {});
      throw error;
    }
  } catch (error) {
    if (error instanceof SessionWorkdirError) throw error;
    throw new SessionWorkdirError('io_failed', `failed to write ${resolved.relativePath}: ${String(error)}`);
  }
  return {
    relativePath: resolved.relativePath,
    absolutePath: resolved.absolutePath,
    bytes: bytes.byteLength,
  };
}

// ============================================================
// Collect
// ============================================================

export interface CollectedSessionWorkdirFile {
  /** Workdir-relative path with forward slashes. */
  relativePath: string;
  absolutePath: string;
  bytes: number;
}

export interface CollectSessionWorkdirFilesOptions {
  /**
   * Consulted before descending into each directory. `relativeDir` is relative
   * to the COLLECTION root with forward slashes ('' for the root itself);
   * `isTopLevel` is true only for direct children of the collection root.
   * Return false to prune that directory's entire subtree.
   */
  includeDir: (relativeDir: string, isTopLevel: boolean) => boolean;
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export interface CollectSessionWorkdirFilesResult {
  files: CollectedSessionWorkdirFile[];
  /** Symlinks encountered (any type) — counted, never followed. */
  skippedSymlinks: number;
}

/**
 * Collect regular files under `rawDir` (a directory inside the workdir).
 * Dotfiles and dot-directories are skipped silently; symlinks are counted in
 * `skippedSymlinks` and never followed; each of the three limits fails
 * independently with `path_too_large`.
 */
export async function collectSessionWorkdirFiles(
  workdir: SessionWorkdir,
  rawDir: string,
  options: CollectSessionWorkdirFilesOptions,
): Promise<CollectSessionWorkdirFilesResult> {
  const collectionRoot = await resolveSessionWorkdirPath(workdir, rawDir, { mustExist: true, kind: 'dir' });
  const files: CollectedSessionWorkdirFile[] = [];
  let skippedSymlinks = 0;
  let totalBytes = 0;

  // Iterative walk (explicit stack), deterministic order: directories are
  // traversed breadth-first with entries sorted by name at each level.
  const stack: Array<{ absolutePath: string; relativeDir: string; isTopLevel: boolean }> = [
    { absolutePath: collectionRoot.absolutePath, relativeDir: '', isTopLevel: true },
  ];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (!options.includeDir(current.relativeDir, current.isTopLevel)) {
      continue;
    }
    let entries;
    try {
      entries = await readdir(current.absolutePath, { withFileTypes: true });
    } catch (error) {
      throw new SessionWorkdirError(
        'io_failed',
        `failed to list ${current.relativeDir || '(collection root)'}: ${String(error)}`,
      );
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    // Push in reverse so the sorted order pops first (deterministic output).
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if (entry.name.startsWith('.')) {
        continue;
      }
      const childAbsolute = path.join(current.absolutePath, entry.name);
      const childRelativeDir = current.relativeDir === '' ? entry.name : `${current.relativeDir}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        skippedSymlinks++;
        continue;
      }
      if (entry.isDirectory()) {
        stack.push({
          absolutePath: childAbsolute,
          relativeDir: childRelativeDir,
          isTopLevel: current.relativeDir === '',
        });
        continue;
      }
      if (!entry.isFile()) {
        // Sockets, FIFOs, devices etc. are not publishable content.
        continue;
      }
      let fileStat;
      try {
        fileStat = await stat(childAbsolute);
      } catch (error) {
        throw new SessionWorkdirError('io_failed', `failed to stat ${childRelativeDir}: ${String(error)}`);
      }
      if (fileStat.size > options.maxFileBytes) {
        throw new SessionWorkdirError(
          'path_too_large',
          `file is ${fileStat.size} bytes, per-file limit is ${options.maxFileBytes}: ${childRelativeDir}`,
        );
      }
      if (files.length + 1 > options.maxFiles) {
        throw new SessionWorkdirError('path_too_large', `more than ${options.maxFiles} files`);
      }
      if (totalBytes + fileStat.size > options.maxTotalBytes) {
        throw new SessionWorkdirError(
          'path_too_large',
          `total size exceeds ${options.maxTotalBytes} bytes at ${childRelativeDir}`,
        );
      }
      totalBytes += fileStat.size;
      files.push({
        relativePath: toWorkdirRelativePath(workdir.root, childAbsolute),
        absolutePath: childAbsolute,
        bytes: fileStat.size,
      });
    }
  }

  return {
    files,
    skippedSymlinks,
  };
}
