import { normalize, isAbsolute, sep } from 'path'
import { homedir, tmpdir } from 'os'
import { existsSync, realpathSync, statSync } from 'fs'
import { getWorkspaceByNameOrId, type Workspace } from '@polo-ai/shared/config'
import { loadWorkspaceConfig } from '@polo-ai/shared/workspaces'
import type { PlatformServices } from '../runtime/platform'

/**
 * Get workspace by ID or name, throwing if not found.
 * Use this when a workspace must exist for the operation to proceed.
 */
export function getWorkspaceOrThrow(workspaceId: string): Workspace {
  const workspace = getWorkspaceByNameOrId(workspaceId)
  if (!workspace) {
    throw new Error(`Workspace not found: ${workspaceId}`)
  }
  return workspace
}

export function buildBackendHostRuntimeContext(platform: PlatformServices) {
  return {
    appRootPath: platform.appRootPath,
    resourcesPath: platform.resourcesPath,
    isPackaged: platform.isPackaged,
  }
}

/**
 * Sanitizes a filename to prevent path traversal and filesystem issues.
 * Removes dangerous characters and limits length.
 */
export function sanitizeFilename(name: string): string {
  return name
    // Remove path separators and traversal patterns
    .replace(/[/\\]/g, '_')
    // Remove Windows-forbidden characters: < > : " | ? *
    .replace(/[<>:"|?*]/g, '_')
    // Remove control characters (ASCII 0-31)
    .replace(/[\x00-\x1f]/g, '')
    // Collapse multiple dots (prevent hidden files and extension tricks)
    .replace(/\.{2,}/g, '.')
    // Remove leading/trailing dots and spaces (Windows issues)
    .replace(/^[.\s]+|[.\s]+$/g, '')
    // Limit length (200 chars is safe for all filesystems)
    .slice(0, 200)
    // Fallback if name is empty after sanitization
    || 'unnamed'
}

/**
 * Resolve allowed directories for a workspace: its root path and configured
 * working directory (if set). Returns an empty array if the workspace is
 * unknown or has no relevant paths.
 */
export function getWorkspaceAllowedDirs(workspaceId?: string | null): string[] {
  if (!workspaceId) return []
  const workspace = getWorkspaceByNameOrId(workspaceId)
  if (!workspace) return []

  const dirs: string[] = [workspace.rootPath]
  const config = loadWorkspaceConfig(workspace.rootPath)
  if (config?.defaults?.workingDirectory) {
    dirs.push(config.defaults.workingDirectory)
  }
  return dirs
}

/**
 * Validates that a file path is within allowed directories to prevent path traversal attacks.
 * Allowed directories: user's home directory, /tmp, and any additional dirs passed by the caller
 * (e.g. workspace root, workspace working directory).
 */
export async function validateFilePath(
  filePath: string,
  additionalAllowedDirs?: string[],
): Promise<string> {
  // Normalize the path to resolve . and .. components
  let normalizedPath = normalize(filePath)

  // Expand ~ to home directory
  if (normalizedPath.startsWith('~')) {
    normalizedPath = normalizedPath.replace(/^~/, homedir())
  }

  // Must be an absolute path
  if (!isAbsolute(normalizedPath)) {
    throw new Error('Only absolute file paths are allowed')
  }

  // Resolve symlinks to get the real path. `.native` (POO-265 U8 r2, review
  // A-M1): the plain form keeps the requester's spelling on a
  // case-insensitive filesystem, which the sensitive match must not depend on.
  let realFilePath: string
  try {
    realFilePath = realpathSync.native(normalizedPath)
  } catch {
    // File doesn't exist or can't be resolved - use normalized path
    realFilePath = normalizedPath
  }

  // Define allowed base directories — inside the shared containment helper
  // (home ∪ temp ∪ caller dirs); see {@link isRealPathWithinAllowedDirs}.

  // Check if the real path is within an allowed directory (cross-platform) —
  // the SHARED preview containment (清理批收口): the exact wording
  // `resolvePreviewableFilePath` judges with, so the read IPC and the tab
  // boundary cannot drift apart.
  if (!isRealPathWithinAllowedDirs(realFilePath, additionalAllowedDirs ?? [])) {
    throw new Error('Access denied: file path is outside allowed directories')
  }

  if (isSensitiveFilePath(realFilePath)) {
    throw new Error('Access denied: cannot read sensitive files')
  }

  return realFilePath
}

/**
 * Block list for sensitive files even within allowed directories.
 * POO-265 U8: exported so the `openFile` scope decision (file tabs) reuses
 * the exact same patterns as {@link validateFilePath} — one list, two
 * consumers. Use [\\/] to match both Unix / and Windows \ separators.
 */
export const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /\.ssh[\\/]/,
  /\.gnupg[\\/]/,
  /\.aws[\\/]credentials/,
  /\.env$/,
  /\.env\./,
  /credentials\.json$/,
  /secrets?\./i,
  /\.pem$/,
  /\.key$/,
]

/**
 * POO-265 U8 r2 (review A-M1, same mechanism as the file-tab boundary): the
 * shared list re-compiled with case-insensitive (and Unicode case-folding,
 * `u`) flags, compiled once. On a case-insensitive + Unicode-folding
 * filesystem (APFS) a `.ENV` / `.Git/config` / `.ſsh` spelling resolves to
 * the same file the plain `realpathSync` kept verbatim — the verdict must
 * not depend on how the requester spelled the path. The exported constant
 * keeps its own (case-sensitive) semantics; the folding lives here, so BOTH
 * consumers ({@link validateFilePath} and {@link resolvePreviewableFilePath})
 * are closed by the same change.
 */
const SENSITIVE_PATH_MATCHERS: readonly RegExp[] = SENSITIVE_PATH_PATTERNS.map(pattern => {
  const flags = pattern.flags.includes('i') ? pattern.flags : `${pattern.flags}i`
  return new RegExp(pattern.source, flags.includes('u') ? flags : `${flags}u`)
})

/** True when the (real) path matches the sensitive file block list (case-insensitive). */
export function isSensitiveFilePath(realPath: string): boolean {
  return SENSITIVE_PATH_MATCHERS.some(pattern => pattern.test(realPath))
}

/**
 * Cross-platform containment check: true when `candidate` (already
 * normalized) is `root` itself or lives below it. Used by
 * {@link validateFilePath} and by the POO-265 U8 `openFile` scope decision.
 */
export function isPathWithinDirs(candidate: string, dirs: readonly string[]): boolean {
  const normalizedCandidate = normalize(candidate)
  return dirs.some(dir => {
    const normalizedDir = normalize(dir)
    return normalizedCandidate.startsWith(normalizedDir + sep) || normalizedCandidate === normalizedDir
  })
}

/**
 * The shared PREVIEW containment (清理批收口): the 「真实文件路径 × 允许目录」
 * check that BOTH entries must answer IDENTICALLY — {@link validateFilePath}
 * (the read IPC) and {@link resolvePreviewableFilePath} (the tab-open
 * boundary). One literal for the base-dir set (home ∪ temp ∪ caller dirs,
 * falsy entries filtered) and the boundary test, so the consumers share
 * one definition instead of duplicating it (review P2-C, 方案 b: same
 * comparison, same verdict, no drift).
 *
 * POO-359 起三处共用: the legacy-branch fallback
 * (`resolveBranchSessionFileFallback`) judges its header-chain ancestors with
 * this same helper, so a session dir the read IPC would refuse can never
 * become a fallback source.
 */
export function isRealPathWithinAllowedDirs(realFilePath: string, extraDirs: readonly string[]): boolean {
  const allowedDirs = [homedir(), tmpdir(), ...extraDirs].filter(Boolean)
  return isPathWithinDirs(realFilePath, allowedDirs)
}

/**
 * Outcome of the POO-304 (D2) preview-scope decision. `renderScope` keeps the
 * WEB-RENDER boundary (session dir ∪ workspace allowed dirs) separate from the
 * wider preview scope: HTML-family files outside it must never become
 * `polo-file:` tabs — they open as read-only source tabs instead.
 */
export type PreviewableFilePathResolution =
  | { ok: true; realPath: string; renderScope: boolean }
  | { ok: false; reason: 'invalid-path' | 'missing' | 'outside-scope' | 'sensitive' }

/**
 * POO-304 (D2) — the preview-scope decision for `browserArea.openFile`.
 *
 * Two layers, judged in ONE pass (对 POO-265 D9 的修订, Plan D2):
 * - PREVIEW scope (a built-in-viewer tab may open): session dir ∪ workspace
 *   allowed dirs ∪ home ∪ temp. POO-304 U2 (review P2-C, ruling 方案 b): the
 *   containment compares the RAW dirs — the shared helper below is verbatim
 *   the comparison {@link validateFilePath} makes, which does NOT realpath
 *   its allowed dirs either. One wording, two entries: a path the read IPC
 *   rejects (e.g. under a symlinked ancestor like macOS `$TMPDIR` →
 *   `/private/var/…`) can no longer open a tab whose read then fails — both
 *   refuse together and the click falls back to the localized toast.
 * - RENDER scope (`renderScope`, the tab may execute content as a
 *   `polo-file:` page): session dir ∪ workspace allowed dirs ONLY — exactly
 *   the POO-265 D9 set (`open-file-scope.ts`'s resolver output). HTML-family
 *   files outside it open as read-only source tabs, never as pages.
 *
 * Order of checks: shape → existence → realpath (`.native`) → containment →
 * regular file → sensitive list, with the sensitive verdict unchanged
 * ({@link SENSITIVE_PATH_PATTERNS} / {@link isSensitiveFilePath}).
 *
 * `scopeDirs` is the session dir plus the workspace allowed dirs (the same
 * array `open-file-scope.ts`'s resolver returns). Production callers pass
 * the RAW config spellings — `SessionManager.getSessionPath` and
 * `getWorkspaceAllowedDirs` are not realpathed and nothing in the wiring
 * guarantees symlink-free dirs — so the raw comparison here is exactly the
 * read IPC's wording (清理批: the previous claim that callers hand over
 * realpathed dirs was wrong, and the old "the read IPC is the stricter of
 * the two" remark stopped holding once the comparison was unified; the two
 * entries now refuse together BY CONSTRUCTION).
 */
export function resolvePreviewableFilePath(
  requestedPath: string,
  scopeDirs: readonly string[],
): PreviewableFilePathResolution {
  let normalizedPath = normalize(requestedPath)

  if (normalizedPath.startsWith('~')) {
    normalizedPath = normalizedPath.replace(/^~/, homedir())
  }

  if (!isAbsolute(normalizedPath)) {
    return { ok: false, reason: 'invalid-path' }
  }

  if (!existsSync(normalizedPath)) {
    return { ok: false, reason: 'missing' }
  }

  let realFilePath: string
  try {
    // `.native` — canonical on-disk spelling (POO-265 U8 r2, review A-M1).
    realFilePath = realpathSync.native(normalizedPath)
  } catch {
    return { ok: false, reason: 'missing' }
  }

  // Review P2-C (方案 b): RAW preview dirs — the SHARED containment, verbatim
  // the `validateFilePath` wording, so the tab boundary and the read
  // boundary can never diverge on a symlinked allowed dir.
  if (!isRealPathWithinAllowedDirs(realFilePath, scopeDirs)) {
    return { ok: false, reason: 'outside-scope' }
  }

  // Only regular files are openable — a directory hit is a caller bug
  // (checked after containment so out-of-scope paths report the boundary).
  if (!statSync(realFilePath).isFile()) {
    return { ok: false, reason: 'invalid-path' }
  }

  if (isSensitiveFilePath(realFilePath)) {
    return { ok: false, reason: 'sensitive' }
  }

  const renderScope = isPathWithinDirs(realFilePath, realpathDirs(scopeDirs))
  return { ok: true, realPath: realFilePath, renderScope }
}

/**
 * Realpath the allowed dirs (best effort) so containment is judged against
 * the same symlink-resolved spelling as the file: a macOS /tmp or /var style
 * symlinked ancestor would otherwise compare `/private/var/…` (the file's
 * realpath) against `/var/…` (the raw dir) and wrongly reject in-scope files.
 *
 * POO-332: exported for the POO-330 attachment channels (describeAttachment /
 * storeAttachmentByPath in handlers/rpc/files.ts) — both entries must judge
 * containment with the SAME dir spellings or a staged-by-position attachment
 * can be allowed at attach time and rejected at send time (the describe/store
 * verdict drift the真机 E2E zip drop rode on). Same normalization the preview
 * boundary (resolvePreviewableFilePath) already applies.
 */
export function realpathDirs(dirs: readonly string[]): string[] {
  return dirs.map(dir => {
    try {
      // `.native` (POO-265 U8 r2, review A-M1) — same resolver as the
      // candidates, or a case-variant dir spelling breaks `startsWith`.
      return realpathSync.native(dir)
    } catch {
      return normalize(dir)
    }
  })
}
