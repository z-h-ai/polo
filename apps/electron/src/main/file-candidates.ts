/**
 * POO-304 (D3) — same-name candidate lookup inside the CURRENT session
 * directory (Spec 第五节 / 规则 08: 「按文件名查找只在当前会话目录内进行，
 * 不扩大到整个磁盘」).
 *
 * Main-process ONLY (the renderer cannot see the session dir path, and a
 * capped renderer-side walk would miss exact matches beyond its budget —
 * Plan D3 放弃 record). Synchronous by design: the caller runs inside the
 * `openFile` RPC turn, the cap (5000 entries) bounds the walk, and an async
 * API would add re-entrancy for no user-visible benefit.
 *
 * Semantics:
 * - exact same-name matches WIN; case-insensitive matches are the fallback
 *   when no exact hit exists (collected in the SAME capped walk — two passes
 *   would spend the budget twice);
 * - symbolic links are never followed (a symlinked directory may point
 *   anywhere; only PLAIN files inside the session dir are candidates);
 * - the sensitive list (`isSensitiveFilePath`) excludes hits — the lookup
 *   exists to serve a click, and a click may never open a sensitive file;
 * - deterministic output: candidates are ordered by their absolute path.
 */

import { readdirSync, statSync, type Dirent } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { isSensitiveFilePath } from '@polo-ai/server-core/handlers'

export interface FileCandidate {
  /** Absolute path of the candidate file. */
  path: string
  /** Containing folder relative to the session dir ('' = directly inside). */
  dir: string
}

export interface FindFileCandidatesOptions {
  /** Cap on RETURNED candidates (both passes together). Default 20. */
  maxResults?: number
  /** Cap on VISITED entries — the walk stops once reached. Default 5000. */
  maxEntries?: number
}

export function findFileCandidates(
  sessionDir: string,
  fileName: string,
  options: FindFileCandidatesOptions = {},
): FileCandidate[] {
  const maxResults = options.maxResults ?? 20
  const maxEntries = options.maxEntries ?? 5000
  const trimmed = typeof fileName === 'string' ? fileName.trim() : ''
  if (!trimmed || !sessionDir) return []
  const lowered = trimmed.toLowerCase()

  const exact: FileCandidate[] = []
  const loose: FileCandidate[] = []
  let visited = 0

  const walk = (dir: string): void => {
    if (visited >= maxEntries) return
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      // Unreadable subtree — skip it, keep walking the rest.
      return
    }
    for (const entry of entries) {
      if (visited >= maxEntries) return
      visited += 1
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        // Symbolic links are never followed (D3) — a plain directory only.
        if (entry.isSymbolicLink()) continue
        walk(full)
        continue
      }
      if (!entry.isFile() || entry.isSymbolicLink()) continue
      if (entry.name !== trimmed && entry.name.toLowerCase() !== lowered) continue
      // Only REGULAR files (readdirSync's dirent already says file — a device
      // node or fifo would not) and never a sensitive path: the lookup feeds
      // a click, and a click may never open a sensitive file.
      try {
        if (!statSync(full).isFile()) continue
      } catch {
        continue
      }
      if (isSensitiveFilePath(full)) continue
      const candidate: FileCandidate = {
        path: full,
        dir: relative(sessionDir, dir),
      }
      if (entry.name === trimmed) exact.push(candidate)
      else loose.push(candidate)
    }
  }

  try {
    walk(sessionDir)
  } catch {
    return []
  }

  const chosen = exact.length > 0 ? exact : loose
  // Deterministic order regardless of the OS directory-listing order.
  chosen.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  if (chosen.length > maxResults) chosen.length = maxResults
  return chosen
}

/** The display name for a candidate — its file name (`basename`). */
export function candidateName(candidate: FileCandidate): string {
  return basename(candidate.path)
}
