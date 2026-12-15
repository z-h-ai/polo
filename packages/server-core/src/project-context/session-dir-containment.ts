import path from 'node:path'

/**
 * POO-367 (PFU-14, 业务规则 4) — the confirm-exemption boundary judgment for
 * the upload tool. POO-373 restores the exemption to the WHOLE session
 * directory: the Agent's own scratch area is the session dir (real sessions
 * write plan files at the ROOT — e.g. sessions/<id>/方案R1.md — and the
 * POO-367 review round's narrowing to `data/` alone kept bouncing those off
 * the confirm card). What must NEVER ride the exemption is the session's
 * RUNTIME-INTERNAL state — the positions the HOST ITSELF writes (review
 * round 2 P1-2; every writer below is registered in
 * `session-dir-containment.test.ts` — a new session-directory writer MUST
 * register there):
 * - the transcript `session.jsonl` and any sidecar/temp (`session.jsonl*`),
 * - `api-error.json` / `tool-metadata.json` and their atomic-write temps
 *   (`*` prefixes cover the `<pid>.<uuid>.tmp` shapes),
 * - the exact top-level host files `notes.md`, `audit.jsonl`,
 *   `browser-action-audit.jsonl`,
 * - the whole host-owned subtrees `meta/`, `attachments/`,
 *   `long_responses/`, `downloads/`, `tmp/` (thumbnails, resized copies,
 *   Office conversions, browser downloads — and real user-attachment COPIES,
 *   which stay safe anyway: attachment items ride `isUserAttachment` with a
 *   content-hash re-check, never this exemption),
 * - any hidden (dot-prefixed) segment anywhere in the path (`.pi-agent/`,
 *   `.pi-sessions/`, dotfiles).
 * Agent-authored positions stay EXEMPT — root-level plan documents, `data/`,
 * `plans/`, and any other self-made subdirectory (this is NOT a whitelist of
 * allowed locations; only the runtime writes above are subtracted). Files
 * outside the session directory still confirm.
 *
 * The judgment is deliberately LEXICAL:
 * - `../` and `.` segments are folded with `path.resolve` (no FS access), so
 *   an escape attempt never pretends to be inside;
 * - symlinks are NOT followed HERE — no stat/realpath in this module. The
 *   facade feeds this judgment REAL paths on both sides (items are
 *   symlink-resolved by the tool path boundary; the session directory is
 *   realpath'd by the facade), so a link that lands in the session dir but
 *   points outside still confirms;
 * - comparison is CASE-INSENSITIVE (macOS's default filesystem folds case;
 *   the cost of a false "inside" is only a skipped confirmation, never a
 *   permission grant);
 * - the session directory ITSELF is not contained (only files inside it).
 */

/** Top-level transcript + runtime bookkeeping files, WITH sidecars/temps. */
const INTERNAL_TOP_FILE_PREFIXES: readonly string[] = ['session.jsonl', 'api-error.json', 'tool-metadata.json']

/** Exact top-level host files (no sidecars in their write protocol). */
const INTERNAL_TOP_FILE_NAMES: readonly string[] = ['notes.md', 'audit.jsonl', 'browser-action-audit.jsonl']

/** Whole host-owned subtrees (any depth beneath the top-level root). */
const INTERNAL_SUBTREE_ROOTS = new Set(['meta', 'attachments', 'long_responses', 'downloads', 'tmp'])

/**
 * True when `candidatePath` lexically resolves to a location INSIDE
 * `directory`. Null/empty inputs fail closed to false. Exported for tests
 * and reused by the runtime-internal judgment below.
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
 * POO-373 — true when `candidatePath` is inside the session directory AND is
 * one of its runtime-internal positions (see the module header for the full
 * registered set; the registration test is the authoritative list). Top
 * level means a DIRECT child of the session directory — the same name deeper
 * down under an Agent-owned directory (e.g. `data/meta/notes.md`) is the
 * Agent's artifact, not runtime state, EXCEPT beneath the host subtree roots
 * (`attachments/…/meta/x` is still host state). False for anything outside
 * the session directory. Pure lexical judgment, case-insensitive, no FS.
 */
export function isSessionRuntimeInternalFile(candidatePath: string, sessionDirectory: string | null | undefined): boolean {
  if (!sessionDirectory || sessionDirectory.length === 0) return false
  const resolvedSession = path.resolve(sessionDirectory)
  const sessionPrefix = resolvedSession.endsWith(path.sep) ? resolvedSession : resolvedSession + path.sep
  const resolvedCandidate = path.resolve(candidatePath)
  if (!resolvedCandidate.toLowerCase().startsWith(sessionPrefix.toLowerCase())) return false
  // Containment is already established case-insensitively, so the relative
  // path is computed over case-FOLDED strings — `path.relative` itself is
  // case-sensitive and would answer `..`-led segments for a spelling that
  // only differs in case, which would both poison the hidden-segment check
  // and miss the internal-file names.
  const relative = path.relative(resolvedSession.toLowerCase(), resolvedCandidate.toLowerCase())
  const segments = relative.split(path.sep)
  // The session directory itself is not a file inside it.
  if (segments.length === 0 || segments[0] === '') return false
  // A hidden directory/file anywhere under the session dir is runtime state.
  if (segments.some(segment => segment.startsWith('.'))) return true
  const top = segments[0]
  if (segments.length === 1) {
    // Top-level transcript + sidecars/temps, bookkeeping files, host notes.
    return INTERNAL_TOP_FILE_PREFIXES.some(prefix => top.startsWith(prefix)) || INTERNAL_TOP_FILE_NAMES.includes(top)
  }
  // The whole host-owned subtree roots.
  return INTERNAL_SUBTREE_ROOTS.has(top)
}

/**
 * The confirm-exemption judgment (POO-373): true for a file INSIDE the
 * session directory (the Agent's scratch area — root level included) that is
 * NOT one of the session's runtime-internal positions. Outside paths and the
 * session directory itself fail closed to false.
 */
export function isSessionLocalArtifact(candidatePath: string, sessionDirectory: string | null | undefined): boolean {
  return isPathInsideDirectory(candidatePath, sessionDirectory) && !isSessionRuntimeInternalFile(candidatePath, sessionDirectory)
}
