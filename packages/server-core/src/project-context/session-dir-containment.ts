import path from 'node:path'

/**
 * POO-367 (PFU-14, 业务规则 4) — the session-directory containment judgment
 * behind the upload tool's confirm exemption.
 *
 * Business rule: files the Agent generated INSIDE the current session's
 * directory (including its `data/` subdirectory) upload into the project
 * library WITHOUT the extra confirm card; any path outside the session
 * directory still asks. The confirm card only exists to bless uploads the
 * model reached for OUTSIDE its own working area.
 *
 * The judgment is deliberately LEXICAL:
 * - `../` and `.` segments are folded with `path.resolve` (no FS access), so
 *   an escape attempt never pretends to be inside;
 * - symlinks are NOT followed — no stat/realpath anywhere. A symlink that
 *   lives inside the session dir but points outside still counts as inside;
 *   the actual upload keeps riding the standard tool-path validation and the
 *   sensitive-file filter, so this is a UX gate, not a security boundary;
 * - comparison is CASE-INSENSITIVE (macOS's default filesystem folds case;
 *   the cost of a false "inside" is only a skipped confirmation, never a
 *   permission grant);
 * - the session directory ITSELF is NOT contained (only files inside it are).
 */

/**
 * True when `candidatePath` lexically resolves to a location INSIDE
 * `sessionDirectory` (which may carry `data/` or deeper subdirectories).
 * Null/empty inputs fail closed to false.
 */
export function isPathInsideSessionDirectory(candidatePath: string, sessionDirectory: string | null | undefined): boolean {
  if (candidatePath.length === 0 || !sessionDirectory || sessionDirectory.length === 0) return false
  const resolvedCandidate = path.resolve(candidatePath)
  const resolvedDirectory = path.resolve(sessionDirectory)
  // The directory itself is not a FILE inside it.
  if (resolvedCandidate === resolvedDirectory) return false
  const directoryPrefix = resolvedDirectory.endsWith(path.sep)
    ? resolvedDirectory
    : resolvedDirectory + path.sep
  return resolvedCandidate.toLowerCase().startsWith(directoryPrefix.toLowerCase())
}

/**
 * The batch shape the upload tool asks: true only when EVERY path sits
 * inside the session directory (the all-or-nothing face of the rule).
 * An empty list is vacuously true — callers gate on it before this.
 */
export function allPathsInsideSessionDirectory(paths: readonly string[], sessionDirectory: string | null | undefined): boolean {
  return paths.every(candidatePath => isPathInsideSessionDirectory(candidatePath, sessionDirectory))
}
