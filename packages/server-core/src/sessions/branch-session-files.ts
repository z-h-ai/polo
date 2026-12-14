/**
 * POO-359: session branch content files.
 *
 * Branching used to rewrite every message-embedded path from the source
 * session dir to the branch dir (SessionManager) while copying ONLY
 * session.jsonl and the Pi anchor sidecar — the five content subdirectories
 * stayed behind, so every file reference in the cloned conversation
 * (markdown/HTML doc blocks, datatable/spreadsheet blocks, attachments,
 * plans, downloads) ENOENTed on first read in the branch.
 *
 * Two halves, both production entries:
 * - {@link copySessionContentDirsForBranch}: the fix for NEW branches — copy
 *   the five content dirs so the branch owns an independent snapshot
 *   (POO-359 Q1-A/Q2-A). Best effort by decision (Q4-A): an over-budget file
 *   or a failing file is skipped and the copy continues — the branch
 *   creation is never blocked by copy trouble.
 * - {@link resolveBranchSessionFileFallback}: the compat path for branches
 *   created BEFORE this fix (Q3-A) — when a read misses inside a branch
 *   session dir, walk the header's `branchFromSessionPath` chain and serve
 *   the same relative file from an ancestor. Strictly read-only; the
 *   candidate always goes back through the caller's full path-safety gate.
 */

import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, normalize, resolve, sep } from 'node:path'
import { normalizePath } from '@polo-ai/shared/utils'
import { readSessionHeader } from '@polo-ai/shared/sessions'
import { isRealPathWithinAllowedDirs, isSensitiveFilePath } from '../handlers/utils'

/** The five content subdirectories a session tree owns (storage.ts docs). */
export const BRANCH_COPY_CONTENT_DIRS = ['data', 'attachments', 'plans', 'long_responses', 'downloads'] as const

export type BranchContentDir = (typeof BRANCH_COPY_CONTENT_DIRS)[number]

/** POO-359 Q4-A: total-copy budget for one branch. */
export const BRANCH_COPY_MAX_BYTES = 500 * 1024 * 1024

/** Fix-1: yield the event loop every this many entries so a large source tree
 * cannot stall branch creation for other RPC traffic. */
const BRANCH_COPY_YIELD_EVERY = 64

/** Fix-3: chunk size for the fd-based file copy. */
const BRANCH_COPY_CHUNK_BYTES = 1024 * 1024

export interface BranchCopyStats {
  copiedFiles: number
  skippedFiles: number
  totalBytes: number
  /** True when the budget actually refused at least one file (fix 2). */
  truncated: boolean
}

export interface BranchCopyOptions {
  maxBytes?: number
  /** Summary + truncated events only (SessionManager wires sessionLog.warn). */
  log?: (message: string, meta?: Record<string, unknown>) => void
  /** Per-item skip/failure detail (SessionManager wires sessionLog.debug). */
  debug?: (message: string, meta?: Record<string, unknown>) => void
}

/**
 * Copy the five content subdirectories from the source session dir into the
 * branch dir. Best effort (POO-359 Q4-A, fix-2 wording): symbolic links are
 * never followed (neither file nor dir links — no out-of-tree copies); a
 * single file whose size would bust the remaining `maxBytes` budget is
 * SKIPPED and the walk CONTINUES with the remaining entries; `truncated`
 * only turns true when the budget actually refused at least one file — an
 * over-budget first file in `data/` never stops later content dirs from
 * copying. Per-file failures skip that file only. Missing source subdirs are
 * simply absent.
 *
 * Async (fix-1): the walk yields the event loop every
 * {@link BRANCH_COPY_YIELD_EVERY} entries, so a big source tree cannot stall
 * the session RPC loop while the branch is created. Each file is copied
 * through an `O_NOFOLLOW` fd (fix-3): the budget is judged on the fd's real
 * size, the bytes accounted are the bytes actually written, and a source
 * swapped for a symlink mid-walk fails the open (ELOOP) and is skipped.
 */
export async function copySessionContentDirsForBranch(
  sourceDir: string,
  branchDir: string,
  options?: BranchCopyOptions,
): Promise<BranchCopyStats> {
  const maxBytes = options?.maxBytes ?? BRANCH_COPY_MAX_BYTES
  const stats: BranchCopyStats = { copiedFiles: 0, skippedFiles: 0, totalBytes: 0, truncated: false }
  const walk: CopyWalk = { stats, maxBytes, log: options?.log, debug: options?.debug, entriesSinceYield: 0 }

  for (const contentDir of BRANCH_COPY_CONTENT_DIRS) {
    const srcDir = join(sourceDir, contentDir)
    let srcStat
    try {
      srcStat = lstatSync(srcDir)
    } catch {
      continue // subdir absent in the source session — nothing to copy
    }
    if (!srcStat.isDirectory()) {
      // A symlinked (or otherwise non-directory) content dir is skipped whole:
      // following it could copy material that is not session-owned.
      stats.skippedFiles++
      walk.debug?.('branch content copy skipped non-directory content dir', { contentDir, sourceDir })
      continue
    }
    await copyDirInto(srcDir, join(branchDir, contentDir), walk, sourceDir, contentDir)
  }
  return stats
}

interface CopyWalk {
  stats: BranchCopyStats
  maxBytes: number
  log?: BranchCopyOptions['log']
  debug?: BranchCopyOptions['debug']
  entriesSinceYield: number
}

/** Fix-1: cooperative yield — keep branch creation off the RPC loop's critical path. */
async function maybeYield(walk: CopyWalk): Promise<void> {
  walk.entriesSinceYield++
  if (walk.entriesSinceYield % BRANCH_COPY_YIELD_EVERY === 0) {
    await new Promise(r => setImmediate(r))
  }
}

async function copyDirInto(srcDir: string, dstDir: string, walk: CopyWalk, sourceDir: string, contentDir: string): Promise<void> {
  const { stats } = walk
  let entries
  try {
    mkdirSync(dstDir, { recursive: true })
    entries = readdirSync(srcDir, { withFileTypes: true })
  } catch (err) {
    stats.skippedFiles++
    walk.debug?.('branch content copy could not read dir', { contentDir, srcDir, err: messageOf(err) })
    return
  }
  for (const entry of entries) {
    await maybeYield(walk)
    const src = join(srcDir, entry.name)
    const dst = join(dstDir, entry.name)
    if (entry.isSymbolicLink()) {
      // POO-359 工程边界: never follow symlinks — a link could point anywhere.
      stats.skippedFiles++
      walk.debug?.('branch content copy skipped symlink', { contentDir, path: src })
      continue
    }
    if (entry.isDirectory()) {
      await copyDirInto(src, dst, walk, sourceDir, contentDir)
      continue
    }
    if (!entry.isFile()) {
      stats.skippedFiles++
      continue
    }
    copyRegularFile(src, dst, walk, sourceDir, contentDir)
  }
}

/**
 * Fix-3: one file, copied through fds. `O_NOFOLLOW` on the source open means
 * a source swapped for a symlink after readdir fails outright (ELOOP) and is
 * skipped; the budget is judged on `fstatSync`'s real size (fix 2: an
 * over-budget file is skipped, the walk goes on), and `totalBytes` accounts
 * the bytes ACTUALLY written in chunks. The destination is opened `wx`
 * (fresh branch dir — an EEXIST retry unlinks first) so a pre-existing
 * destination symlink can never be written through.
 */
function copyRegularFile(src: string, dst: string, walk: CopyWalk, sourceDir: string, contentDir: string): void {
  const { stats, maxBytes } = walk
  let inFd = -1
  let outFd = -1
  try {
    inFd = openSync(src, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
    const size = fstatSync(inFd).size
    if (stats.totalBytes + size > maxBytes) {
      // Fix 2 (POO-359 Q4-A 原意): skip THIS file, keep scanning the rest.
      stats.skippedFiles++
      if (!stats.truncated) {
        stats.truncated = true
        walk.log?.('branch content copy hit size cap', {
          contentDir,
          sourceDir,
          totalBytes: stats.totalBytes,
          maxBytes,
        })
      }
      walk.debug?.('branch content copy skipped file over budget', {
        contentDir,
        path: src,
        size,
        totalBytes: stats.totalBytes,
        maxBytes,
      })
      return
    }
    try {
      outFd = openSync(dst, 'wx')
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
      unlinkSync(dst) // fresh branch dir; a leftover is stale, never ours to keep
      outFd = openSync(dst, 'wx')
    }
    const chunk = Buffer.alloc(Math.min(Math.max(size, 1), BRANCH_COPY_CHUNK_BYTES))
    let copied = 0
    let read = 0
    while ((read = readSync(inFd, chunk, 0, chunk.byteLength, null)) > 0) {
      writeSync(outFd, chunk, 0, read)
      copied += read
    }
    stats.copiedFiles++
    // Budget accounting uses the bytes actually copied, not the pre-copy stat.
    stats.totalBytes += copied
  } catch (err) {
    stats.skippedFiles++
    walk.debug?.('branch content copy failed for file', { contentDir, path: src, err: messageOf(err) })
  } finally {
    if (outFd >= 0) closeSync(outFd)
    if (inFd >= 0) closeSync(inFd)
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Safety cap for ancestor-chain walks (POO-359 Q3-A). */
const BRANCH_FALLBACK_MAX_HOPS = 10

/**
 * Read-only fallback for branches created before content copying existed
 * (POO-359 Q3-A).
 *
 * `requestedPath` must be MISSING and shaped `<sessionDir>/<contentDir>/<rel>`
 * with `<contentDir>` one of {@link BRANCH_COPY_CONTENT_DIRS}; the session dir
 * is verified by `<sessionDir>/session.jsonl` existing. Each hop reads the
 * header's `branchFromSessionPath` (the ancestor session dir), which must stay
 * inside `home ∪ temp ∪ allowedDirs` — the SHARED containment helper
 * (`isRealPathWithinAllowedDirs`, fix 5: POO-359 起三处共用) the read IPC's
 * `validateFilePath` judges with — with loop protection and a hop cap.
 * The assembled candidate is additionally required to resolve INSIDE the
 * ancestor's content dir (fix 4: a backslash traversal spelling can never
 * escape the content dir).
 *
 * Returns the ancestor candidate's absolute path, or null when no fallback
 * applies (path exists, shape mismatch, chain exhausted, loop, out-of-scope,
 * candidate not a regular file, or sensitive). Never touches the filesystem
 * beyond reads; the CALLER re-validates the candidate through its own gate
 * (`validateFilePath` / `resolvePreviewableFilePath`) before any read.
 */
export function resolveBranchSessionFileFallback(
  requestedPath: string,
  allowedDirs: readonly string[],
): string | null {
  let normalized = normalize(requestedPath ?? '')
  if (normalized.startsWith('~')) normalized = join(homedir(), normalized.slice(1))
  if (!isAbsolute(normalized)) return null
  // Only a MISSING path may fall back — an existing one fails (or succeeds)
  // on its own merits through the caller's gate.
  if (existsSync(normalized)) return null

  const shape = parseSessionContentShape(normalized)
  if (!shape) return null
  const { sessionDir, contentDir, relPath } = shape

  const visited = new Set<string>()
  let currentDir = normalizePath(sessionDir)
  for (let hop = 0; hop < BRANCH_FALLBACK_MAX_HOPS; hop++) {
    if (visited.has(currentDir)) return null // loop guard
    visited.add(currentDir)

    const headerFile = join(currentDir, 'session.jsonl')
    if (!existsSync(headerFile)) return null
    const parent = readSessionHeader(headerFile)?.branchFromSessionPath
    if (typeof parent !== 'string' || !parent.trim()) return null // chain end
    // The header's `~` form is expanded (the header may store `~`-relative
    // spellings); the allowedDirs are used RAW, exactly the wording the shared
    // helper (fix 5) applies for validateFilePath.
    const parentDir = normalizePath(parent.startsWith('~') ? join(homedir(), parent.slice(1)) : parent)
    if (!isRealPathWithinAllowedDirs(parentDir, allowedDirs)) return null

    const candidate = join(parentDir, contentDir, relPath)
    // Fix 4 double guard: the assembled candidate must resolve INSIDE the
    // ancestor's content dir. On POSIX a backslash-spelled relPath is one
    // literal filename and cannot traverse; on Windows `\` IS a separator, so
    // `..` segments would escape here without this check (defense in depth
    // alongside parseSessionContentShape's segment rejection).
    const contentRoot = resolve(join(parentDir, contentDir))
    if (resolve(candidate) !== contentRoot && !resolve(candidate).startsWith(contentRoot + sep)) return null
    let candidateStat
    try {
      candidateStat = lstatSync(candidate)
    } catch {
      currentDir = parentDir // not on this ancestor — keep walking
      continue
    }
    // Only a real (non-symlink) regular file is a valid fallback target.
    if (!candidateStat.isFile()) return null
    let realCandidate = candidate
    try {
      realCandidate = realpathSync.native(candidate)
    } catch {
      // keep the walked spelling; the caller's gate re-resolves anyway
    }
    if (isSensitiveFilePath(realCandidate)) return null
    return realCandidate
  }
  return null
}

interface SessionContentShape {
  sessionDir: string
  contentDir: BranchContentDir
  relPath: string
}

/**
 * Parse `<sessionDir>/<contentDir>/<relPath>` out of an absolute path,
 * verifying the session dir by its `session.jsonl`. Scans content-dir-named
 * segments left to right so nested dirs named like a content dir
 * (`data/sub/data/x.md`) resolve to the OUTERMOST owning session.
 *
 * Fix 4: only the PLATFORM separator splits segments — on POSIX `\` is a
 * legal filename character, so `data/a\b.md` names ONE file, while on
 * Windows `\` is a path separator. A relPath segment that is `.` or `..`
 * is a traversal spelling the caller failed to normalize — judged null
 * outright (the resolve-containment double guard in
 * {@link resolveBranchSessionFileFallback} backs this up).
 */
function parseSessionContentShape(absPath: string): SessionContentShape | null {
  const separatorPattern = process.platform === 'win32' ? /[/\\]/ : /\//
  const segments = absPath.split(separatorPattern).filter(Boolean)
  if (segments.length < 3) return null // sessionDir + contentDir + at least one rel segment
  for (let i = 0; i < segments.length - 1; i++) {
    const contentDir = segments[i] as BranchContentDir
    if (!(BRANCH_COPY_CONTENT_DIRS as readonly string[]).includes(contentDir)) continue
    if (i === 0) continue // no room for a session dir segment
    const relSegments = segments.slice(i + 1)
    if (relSegments.some(segment => segment === '.' || segment === '..')) return null
    // Rebuild the prefix with the platform separator (readdir/spelling may
    // mix separators on Windows; normalize() alone cannot rebuild segments).
    // filter(Boolean) dropped the leading empty segment of POSIX absolute
    // paths — restore the leading separator so the session dir stays
    // absolute (Windows drive segments like `C:` need no restore).
    const sessionDir = normalize((isAbsolute(absPath) && absPath.startsWith(sep) ? sep : '') + segments.slice(0, i).join(sep))
    if (!existsSync(join(sessionDir, 'session.jsonl'))) continue
    return { sessionDir, contentDir, relPath: relSegments.join(sep) }
  }
  return null
}
