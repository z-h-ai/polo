/**
 * POO-304 修复批 P1-3 — how ChatPage resolves a clicked file path before it
 * reaches the open chain (browserArea.openFile / the sandbox viewer).
 *
 * Absolute path forms pass through UNCHANGED — unix (`/…`), home-relative
 * (`~/…`), Windows drive letters (`C:\…`, `C:/…`) and UNC (`\\server\share`).
 * Before the fix only `/` and `~/` were recognized, so a drive-letter path
 * was glued onto the working directory (`<workdir>/C:\Users\me\setup.cmd`),
 * missing the file and degrading FP-01–FP-03 on Windows.
 *
 * Everything else is a RELATIVE target and resolves against the session
 * working directory (workspace root as fallback) — the D2 base for
 * assistant output.
 */

export interface ResolveChatOpenFilePathOptions {
  /** The session's working directory (preferred base for relative paths). */
  workingDirectory?: string | null
  /** The active workspace root (fallback when no working directory is set). */
  workspaceRoot?: string | null
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/
const WINDOWS_UNC_RE = /^\\\\/

export function resolveChatOpenFilePath(path: string, options: ResolveChatOpenFilePathOptions = {}): string {
  // Absolute forms are already addresses — never prefixed.
  if (path.startsWith('/') || path.startsWith('~/') || WINDOWS_DRIVE_RE.test(path) || WINDOWS_UNC_RE.test(path)) {
    return path
  }

  const baseDir = options.workingDirectory || options.workspaceRoot
  if (!baseDir) return path

  const cleanedBase = baseDir.replace(/\/+$/, '')
  const cleanedPath = path.replace(/^\.\//, '')
  return `${cleanedBase}/${cleanedPath}`
}
