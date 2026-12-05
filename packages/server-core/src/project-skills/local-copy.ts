import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import {
  PROJECT_SKILL_HARD_MAX_FILES,
  PROJECT_SKILL_HARD_MAX_UNCOMPRESSED_BYTES,
} from '@polo-ai/shared/admin/project-skills-contract'
import { isCreatorSkillPackagingNoise } from '@polo-ai/shared/creator-skills'
import type { ProjectSkillLocalStateErrorCode } from '@polo-ai/shared/protocol'

/**
 * POO-253 v2 — machine-local working-copy hashing for project skills.
 *
 * The projection synchronizer and the collaboration services both need to
 * answer "does the projected directory still match what was synced/submitted?"
 * without shipping any bytes anywhere. The hash is a purely local fingerprint:
 * recursive walk (symlinks refused), packaging noise excluded, relative posix
 * paths NFC-normalized and sorted, per-file `sha256(path \0 size \0 bytes)`
 * digests concatenated and hashed once more. Nothing but the digest ever
 * leaves this process.
 *
 * Directories beyond the static package limits (`PROJECT_SKILL_MAX_FILES` /
 * `PROJECT_SKILL_MAX_UNCOMPRESSED_BYTES`) are NOT hashed — the caller receives
 * `hash: null` plus a `localError` so the UI can explain that the copy cannot
 * be evaluated or submitted as-is.
 */

/** The subset of local-state error codes the walk itself can produce. */
export type ProjectSkillWalkErrorCode = Extract<
  ProjectSkillLocalStateErrorCode,
  'read_failed' | 'symlink' | 'over_limit' | 'unknown'
>

export interface ProjectSkillDirHashResult {
  /** `null` when the directory could not be hashed (limits exceeded or unreadable). */
  hash: string | null
  fileCount: number
  totalBytes: number
  /** Human-readable reason when `hash` is `null`; otherwise `null`. */
  localError: string | null
  /** Stable classification of `localError` (render-review R1-4); `null` when clean. */
  localErrorCode: ProjectSkillWalkErrorCode | null
}

export interface ProjectSkillHashableFile {
  path: string
  bytes: Uint8Array
}

interface WalkedFile {
  path: string
  fullPath: string
  sizeBytes: number
}

/**
 * Stable content hash over an in-memory file set (paths must already be
 * posix-relative to the skill root). Used for the "submitted content"
 * fingerprint recorded with a proposal (`submittedHash`) and for hashing the
 * exact byte set read back from disk.
 */
export function computeProjectSkillFilesHash(files: readonly ProjectSkillHashableFile[]): string {
  const perFile = [...files]
    // POO-253 v2 review fix: code-unit ordering (never locale collation) plus
    // NFC-normalized paths keep the fingerprint identical across machines and
    // locales for the same content set.
    .sort((a, b) => {
      const aPath = a.path.normalize('NFC')
      const bPath = b.path.normalize('NFC')
      return aPath < bPath ? -1 : aPath > bPath ? 1 : 0
    })
    .map(file => {
      const digest = createHash('sha256')
      digest.update(file.path.normalize('NFC'), 'utf-8')
      digest.update('\0')
      digest.update(String(file.bytes.byteLength), 'utf-8')
      digest.update('\0')
      digest.update(file.bytes)
      return digest.digest('hex')
    })
  const root = createHash('sha256')
  for (const digest of perFile) root.update(digest, 'utf-8')
  return root.digest('hex')
}

/**
 * Content fingerprint of a projected skill directory. Never throws for
 * content problems: limits violations and unreadable/symlinked entries come
 * back as `localError` so a hostile directory cannot break the UI refresh.
 */
export async function computeProjectSkillDirHash(dirPath: string): Promise<ProjectSkillDirHashResult> {
  const walked = await walkSkillDirectory(dirPath)
  if (walked.localError !== null || walked.files === null) {
    return {
      hash: null,
      fileCount: walked.fileCount,
      totalBytes: walked.totalBytes,
      localError: walked.localError,
      localErrorCode: walked.localErrorCode,
    }
  }
  const files: ProjectSkillHashableFile[] = []
  for (const file of walked.files) {
    let bytes: Buffer
    try {
      bytes = await readFile(file.fullPath)
    } catch (error) {
      // POO-253 v2 review fix: an unreadable file must surface as `localError`
      // like every other content problem, never as a thrown error.
      return {
        hash: null,
        fileCount: walked.fileCount,
        totalBytes: walked.totalBytes,
        localError: `Unable to read '${file.path}': ${error instanceof Error ? error.message : String(error)}`,
        localErrorCode: 'read_failed',
      }
    }
    files.push({ path: file.path, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) })
  }
  return { hash: computeProjectSkillFilesHash(files), fileCount: walked.fileCount, totalBytes: walked.totalBytes, localError: null, localErrorCode: null }
}

interface WalkResult {
  files: WalkedFile[] | null
  fileCount: number
  totalBytes: number
  localError: string | null
  localErrorCode: ProjectSkillWalkErrorCode | null
}

async function walkSkillDirectory(dirPath: string): Promise<WalkResult> {
  const files: WalkedFile[] = []
  let fileCount = 0
  let totalBytes = 0

  const limitError = (message: string): WalkResult => ({
    files: null,
    fileCount,
    totalBytes,
    localError: message,
    localErrorCode: 'over_limit',
  })

  const walk = async (currentDir: string, relativePrefix: string): Promise<WalkResult | null> => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = await readdir(currentDir, { withFileTypes: true })
    } catch (error) {
      return {
        files: null,
        fileCount,
        totalBytes,
        localError: `Unable to read skill directory: ${error instanceof Error ? error.message : String(error)}`,
        localErrorCode: 'read_failed',
      }
    }
    for (const entry of entries) {
      const relPath = relativePrefix
        ? `${relativePrefix}/${entry.name.normalize('NFC')}`
        : entry.name.normalize('NFC')
      if (isCreatorSkillPackagingNoise(relPath)) continue

      const fullPath = path.join(currentDir, entry.name)
      let entryStat: Awaited<ReturnType<typeof lstat>>
      try {
        entryStat = await lstat(fullPath)
      } catch (error) {
        return {
          files: null,
          fileCount,
          totalBytes,
          localError: `Unable to inspect '${relPath}': ${error instanceof Error ? error.message : String(error)}`,
          localErrorCode: 'read_failed',
        }
      }
      if (entryStat.isSymbolicLink()) {
        return { files: null, fileCount, totalBytes, localError: `Symbolic links are not allowed ('${relPath}')`, localErrorCode: 'symlink' }
      }
      if (entryStat.isDirectory()) {
        const nested = await walk(fullPath, relPath)
        if (nested) return nested
        continue
      }
      if (!entryStat.isFile()) {
        return { files: null, fileCount, totalBytes, localError: `Special file '${relPath}' is not allowed`, localErrorCode: 'read_failed' }
      }
      fileCount += 1
      if (fileCount > PROJECT_SKILL_HARD_MAX_FILES) {
        return limitError(`Skill exceeds maximum of ${PROJECT_SKILL_HARD_MAX_FILES} files`)
      }
      totalBytes += entryStat.size
      if (totalBytes > PROJECT_SKILL_HARD_MAX_UNCOMPRESSED_BYTES) {
        return limitError(`Skill exceeds maximum uncompressed size of ${PROJECT_SKILL_HARD_MAX_UNCOMPRESSED_BYTES} bytes`)
      }
      files.push({ path: relPath, fullPath, sizeBytes: entryStat.size })
    }
    return null
  }

  let root: string
  try {
    root = await realpath(dirPath)
  } catch {
    return { files: null, fileCount: 0, totalBytes: 0, localError: 'Skill directory does not exist', localErrorCode: 'read_failed' }
  }

  const failure = await walk(root, '')
  if (failure) return failure
  return { files, fileCount, totalBytes, localError: null, localErrorCode: null }
}
