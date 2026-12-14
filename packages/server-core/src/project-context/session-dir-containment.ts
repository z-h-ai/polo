import path from 'node:path'

/**
 * POO-367 (PFU-14, 业务规则 4) — the confirm-exemption boundary judgment for
 * the upload tool, narrowed in the review round (P2-6) to the POO-325
 * posture: the Agent's OWN artifact area is the session directory's `data/`
 * subdirectory — files THERE upload into the project library without the
 * confirm card. The session ROOT, `attachments/` and every other location
 * still ask (the confirm card only exists to bless uploads the model
 * reached for outside its designated scratch area; `session.jsonl` lives at
 * the root and stays naturally outside the exemption).
 *
 * The judgment is deliberately LEXICAL:
 * - `../` and `.` segments are folded with `path.resolve` (no FS access), so
 *   an escape attempt never pretends to be inside;
 * - symlinks are NOT followed HERE — no stat/realpath in this module. The
 *   facade feeds this judgment the item's REAL path (the tool path boundary
 *   already symlink-resolves before items are built), so a link that lands
 *   in `data/` but points outside still confirms;
 * - comparison is CASE-INSENSITIVE (macOS's default filesystem folds case;
 *   the cost of a false "inside" is only a skipped confirmation, never a
 *   permission grant);
 * - the `data/` directory ITSELF is not contained (only files inside it).
 */

/**
 * True when `candidatePath` lexically resolves to a location INSIDE
 * `directory`. Null/empty inputs fail closed to false. Exported for tests
 * and the data/ wrapper below.
 */
export function isPathInsideDirectory(candidatePath: string, directory: string | null | undefined): boolean {
  if (candidatePath.length === 0 || !directory || directory.length === 0) return false
  const resolvedCandidate = path.resolve(candidatePath)
  const resolvedDirectory = path.resolve(directory)
  // The directory itself is not a FILE inside it.
  if (resolvedCandidate === resolvedDirectory) return false
  const directoryPrefix = resolvedDirectory.endsWith(path.sep)
    ? resolvedDirectory
    : resolvedDirectory + path.sep
  return resolvedCandidate.toLowerCase().startsWith(directoryPrefix.toLowerCase())
}

/**
 * The confirm-exemption judgment: true only for files inside the session
 * directory's `data/` subdirectory (POO-325 — the Agent's artifact area).
 */
export function isPathInsideSessionDataDirectory(candidatePath: string, sessionDirectory: string | null | undefined): boolean {
  if (!sessionDirectory || sessionDirectory.length === 0) return false
  return isPathInsideDirectory(candidatePath, path.join(sessionDirectory, 'data'))
}
