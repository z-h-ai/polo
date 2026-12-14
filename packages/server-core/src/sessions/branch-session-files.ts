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
 *   (POO-359 Q1-A/Q2-A). Best effort by decision (Q4-A): over-limit and
 *   per-file failures are skipped with a warning, never blocking the branch.
 * - {@link resolveBranchSessionFileFallback}: the compat path for branches
 *   created BEFORE this fix (Q3-A) — when a read misses inside a branch
 *   session dir, walk the header's `branchFromSessionPath` chain and serve
 *   the same relative file from an ancestor. Strictly read-only; the
 *   candidate always goes back through the caller's full path-safety gate.
 */

import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, normalize, sep } from 'node:path'
import { normalizePath } from '@polo-ai/shared/utils'
import { readSessionHeader } from '@polo-ai/shared/sessions'
import { isPathWithinDirs, isSensitiveFilePath } from '../handlers/utils'

/** The five content subdirectories a session tree owns (storage.ts docs). */
export const BRANCH_COPY_CONTENT_DIRS = ['data', 'attachments', 'plans', 'long_responses', 'downloads'] as const

export type BranchContentDir = (typeof BRANCH_COPY_CONTENT_DIRS)[number]

/** POO-359 Q4-A: total-copy budget for one branch. */
export const BRANCH_COPY_MAX_BYTES = 500 * 1024 * 1024

export interface BranchCopyStats {
  copiedFiles: number
  skippedFiles: number
  totalBytes: number
  /** True once the budget ran out — remaining files were not attempted. */
  truncated: boolean
}

export interface BranchCopyOptions {
  maxBytes?: number
  log?: (message: string, meta?: Record<string, unknown>) => void
}

/**
 * Copy the five content subdirectories from the source session dir into the
 * branch dir. Best effort (POO-359 Q4-A): symbolic links are never followed
 * (neither file nor dir links — no out-of-tree copies), a single failing
 * file or a bust of `maxBytes` skips and warns, and the branch creation is
 * never blocked by copy trouble. Missing source subdirs are simply absent.
 */
export function copySessionContentDirsForBranch(
  sourceDir: string,
  branchDir: string,
  options?: BranchCopyOptions,
): BranchCopyStats {
  const maxBytes = options?.maxBytes ?? BRANCH_COPY_MAX_BYTES
  const log = options?.log
  const stats: BranchCopyStats = { copiedFiles: 0, skippedFiles: 0, totalBytes: 0, truncated: false }

  for (const contentDir of BRANCH_COPY_CONTENT_DIRS) {
    if (stats.truncated) break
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
      log?.('branch content copy skipped non-directory content dir', { contentDir, sourceDir })
      continue
    }
    copyDirInto(srcDir, join(branchDir, contentDir), stats, maxBytes, log, sourceDir, contentDir)
  }
  return stats
}

function copyDirInto(
  srcDir: string,
  dstDir: string,
  stats: BranchCopyStats,
  maxBytes: number,
  log: BranchCopyOptions['log'],
  sourceDir: string,
  contentDir: string,
): void {
  if (stats.truncated) return
  let entries
  try {
    mkdirSync(dstDir, { recursive: true })
    entries = readdirSync(srcDir, { withFileTypes: true })
  } catch (err) {
    stats.skippedFiles++
    log?.('branch content copy could not read dir', { contentDir, srcDir, err: messageOf(err) })
    return
  }
  for (const entry of entries) {
    if (stats.truncated) return
    const src = join(srcDir, entry.name)
    const dst = join(dstDir, entry.name)
    if (entry.isSymbolicLink()) {
      // POO-359 工程边界: never follow symlinks — a link could point anywhere.
      stats.skippedFiles++
      log?.('branch content copy skipped symlink', { contentDir, path: src })
      continue
    }
    if (entry.isDirectory()) {
      copyDirInto(src, dst, stats, maxBytes, log, sourceDir, contentDir)
      continue
    }
    if (!entry.isFile()) {
      stats.skippedFiles++
      continue
    }
    try {
      const size = statSync(src).size
      if (stats.totalBytes + size > maxBytes) {
        stats.truncated = true
        log?.('branch content copy hit size cap', {
          contentDir,
          sourceDir,
          totalBytes: stats.totalBytes,
          maxBytes,
        })
        return
      }
      copyFileSync(src, dst)
      stats.copiedFiles++
      stats.totalBytes += size
    } catch (err) {
      stats.skippedFiles++
      log?.('branch content copy failed for file', { contentDir, path: src, err: messageOf(err) })
    }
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
 * inside `home ∪ temp ∪ allowedDirs` — the same containment shape the read
 * IPC's `validateFilePath` enforces — with loop protection and a hop cap.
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

  const allowed = [homedir(), tmpdir(), ...allowedDirs].filter(Boolean).map(dir => normalize(
    dir.startsWith('~') ? join(homedir(), dir.slice(1)) : dir,
  ))

  const visited = new Set<string>()
  let currentDir = normalizePath(sessionDir)
  for (let hop = 0; hop < BRANCH_FALLBACK_MAX_HOPS; hop++) {
    if (visited.has(currentDir)) return null // loop guard
    visited.add(currentDir)

    const headerFile = join(currentDir, 'session.jsonl')
    if (!existsSync(headerFile)) return null
    const parent = readSessionHeader(headerFile)?.branchFromSessionPath
    if (typeof parent !== 'string' || !parent.trim()) return null // chain end
    const parentDir = normalizePath(parent.startsWith('~') ? join(homedir(), parent.slice(1)) : parent)
    if (!isPathWithinDirs(parentDir, allowed)) return null

    const candidate = join(parentDir, contentDir, relPath)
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
 */
function parseSessionContentShape(absPath: string): SessionContentShape | null {
  const segments = absPath.split(/[/\\]/).filter(Boolean)
  if (segments.length < 3) return null // sessionDir + contentDir + at least one rel segment
  for (let i = 0; i < segments.length - 1; i++) {
    const contentDir = segments[i] as BranchContentDir
    if (!(BRANCH_COPY_CONTENT_DIRS as readonly string[]).includes(contentDir)) continue
    if (i === 0) continue // no room for a session dir segment
    const relSegments = segments.slice(i + 1)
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
