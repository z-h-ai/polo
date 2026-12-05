import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  realpath,
  readFile,
  readdir,
  stat,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import type { Readable } from 'node:stream'
import { createInflateRaw, inflateSync } from 'node:zlib'
import yauzl, { type Entry, type ZipFile, type ZipFileOptions } from 'yauzl'
import {
  DEFAULT_SKILL_ARCHIVE_POLICY,
  HARD_SKILL_ARCHIVE_POLICY,
  type CreatorSkillManifestEntry,
  type SkillArchivePolicy,
  type SkillValidationIssue,
  type SkillVersionMetadata,
} from './types.ts'
import {
  CreatorSkillMetadataError,
  isCreatorSkillPackagingNoise,
  parseCreatorSkillMetadata,
  resolveCreatorSkillRoot,
} from './metadata.ts'

const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const MAX_ICON_DIMENSION = 4_096
const MAX_ICON_PIXELS = 16_777_216
const MAX_ICON_DECODED_BYTES = 64 * 1024 * 1024
const MAX_PNG_CHUNKS = 1_024
const PNG_CHANNELS = new Map([
  [0, 1],
  [2, 3],
  [3, 1],
  [4, 2],
  [6, 4],
])
const PNG_ALLOWED_BIT_DEPTHS = new Map<number, ReadonlySet<number>>([
  [0, new Set([1, 2, 4, 8, 16])],
  [2, new Set([8, 16])],
  [3, new Set([1, 2, 4, 8])],
  [4, new Set([8, 16])],
  [6, new Set([8, 16])],
])
const CRC32_TABLE = Array.from({ length: 256 }, (_, value) => {
  let crc = value
  for (let bit = 0; bit < 8; bit += 1) {
    crc = (crc & 1) === 1
      ? 0xedb88320 ^ (crc >>> 1)
      : crc >>> 1
  }
  return crc >>> 0
})
const EXECUTABLE_MAGICS = [
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]), // ELF
  Buffer.from([0x4d, 0x5a]), // PE / DOS
  Buffer.from([0xfe, 0xed, 0xfa, 0xce]),
  Buffer.from([0xce, 0xfa, 0xed, 0xfe]),
  Buffer.from([0xfe, 0xed, 0xfa, 0xcf]),
  Buffer.from([0xcf, 0xfa, 0xed, 0xfe]),
  Buffer.from([0xca, 0xfe, 0xba, 0xbe]),
  Buffer.from([0xbe, 0xba, 0xfe, 0xca]),
]
const NESTED_ARCHIVE_EXTENSIONS = ['.zip', '.tar', '.tgz', '.tar.gz']
const PROJECT_SKILL_NESTED_ARCHIVE_EXTENSIONS = ['.zip', '.tar', '.tgz', '.tar.gz', '.7z', '.rar']
// maxFileCount limits regular files. This separate absolute bound also counts
// directory and packaging-noise entries so a ZIP cannot exhaust memory through
// an oversized central directory made up of empty directories.
const HARD_MAX_ARCHIVE_ENTRIES = HARD_SKILL_ARCHIVE_POLICY.maxFileCount

interface NormalizedArchiveEntry {
  entry: Entry
  normalizedPath: string
  directory: boolean
  ignored: boolean
}

export interface CreatorSkillArchiveValidation {
  archiveChecksum: string
  contentDigest: string
  manifest: CreatorSkillManifestEntry[]
  metadata: SkillVersionMetadata
  slug: string
  warnings: SkillValidationIssue[]
  expandedBytes: number
}

export class CreatorSkillArchiveError extends Error {
  readonly code:
    | 'invalid_skill_archive'
    | 'skill_validation_failed'
    | 'archive_policy_exceeded'
    | 'checksum_mismatch'
    | 'content_digest_mismatch'
  readonly issues: SkillValidationIssue[]

  constructor(
    code: CreatorSkillArchiveError['code'],
    message: string,
    issues: SkillValidationIssue[] = [],
  ) {
    super(message)
    this.name = 'CreatorSkillArchiveError'
    this.code = code
    this.issues = issues
  }
}

function issue(
  code: string,
  path: string,
  message: string,
  field?: string,
  suggestion?: string,
  severity: 'error' | 'warning' = 'error',
  measured?: { actual: number; limit?: number },
): SkillValidationIssue {
  return {
    code,
    severity,
    path,
    ...(field ? { field } : {}),
    message,
    ...(suggestion ? { suggestion } : {}),
    ...(measured ? measured : {}),
  }
}

async function prepareSafeExtractionPath(
  destination: string,
  outputPath: string,
  archivePath: string,
): Promise<void> {
  const destinationStat = await lstat(destination).catch(() => undefined)
  if (!destinationStat?.isDirectory() || destinationStat.isSymbolicLink()) {
    throw new CreatorSkillArchiveError(
      'invalid_skill_archive',
      'Archive extraction staging directory is unsafe',
      [issue('unsafe_extraction_target', archivePath, 'Extraction staging directory must be a real directory')],
    )
  }

  const parent = dirname(outputPath)
  await mkdir(parent, { recursive: true, mode: 0o755 })
  const canonicalDestination = await realpath(destination)
  const canonicalParent = await realpath(parent)
  const outsideDestination = relative(canonicalDestination, canonicalParent)
  if (
    outsideDestination === '..'
    || outsideDestination.startsWith(`..${sep}`)
    || resolve(canonicalDestination, outsideDestination) !== canonicalParent
  ) {
    throw new CreatorSkillArchiveError(
      'invalid_skill_archive',
      'Archive extraction escaped the staging directory',
      [issue('path_traversal', archivePath, 'Unsafe extraction target')],
    )
  }

  // `mkdir(..., { recursive })` follows symlinks. Inspect every component
  // after it has been created so a local replacement cannot redirect a ZIP
  // entry outside the isolated staging directory.
  const relativeParent = relative(destination, parent)
  let current = destination
  for (const segment of relativeParent.split(sep).filter(Boolean)) {
    current = join(current, segment)
    const currentStat = await lstat(current).catch(() => undefined)
    if (!currentStat?.isDirectory() || currentStat.isSymbolicLink()) {
      throw new CreatorSkillArchiveError(
        'invalid_skill_archive',
        'Archive extraction encountered a link or non-directory ancestor',
        [issue('unsafe_extraction_target', archivePath, 'Extraction target contains an unsafe ancestor')],
      )
    }
  }
}

function effectivePolicy(policy?: SkillArchivePolicy): SkillArchivePolicy {
  const candidate = policy ?? DEFAULT_SKILL_ARCHIVE_POLICY
  const positive = (value: number, fallback: number) => (
    Number.isSafeInteger(value) && value > 0 ? value : fallback
  )
  return {
    version: candidate.version || DEFAULT_SKILL_ARCHIVE_POLICY.version,
    maxArchiveBytes: Math.min(
      positive(candidate.maxArchiveBytes, DEFAULT_SKILL_ARCHIVE_POLICY.maxArchiveBytes),
      HARD_SKILL_ARCHIVE_POLICY.maxArchiveBytes,
    ),
    maxFileCount: Math.min(
      positive(candidate.maxFileCount, DEFAULT_SKILL_ARCHIVE_POLICY.maxFileCount),
      HARD_SKILL_ARCHIVE_POLICY.maxFileCount,
    ),
    maxFileBytes: Math.min(
      positive(candidate.maxFileBytes, DEFAULT_SKILL_ARCHIVE_POLICY.maxFileBytes),
      HARD_SKILL_ARCHIVE_POLICY.maxFileBytes,
    ),
    maxExpandedBytes: Math.min(
      positive(candidate.maxExpandedBytes, DEFAULT_SKILL_ARCHIVE_POLICY.maxExpandedBytes),
      HARD_SKILL_ARCHIVE_POLICY.maxExpandedBytes,
    ),
  }
}

function normalizeArchivePath(rawPath: string): string {
  if (!rawPath || rawPath.includes('\0')) {
    throw new CreatorSkillArchiveError(
      'invalid_skill_archive',
      'Archive contains an empty or NUL path',
      [issue('invalid_path', '', 'Archive path is empty or contains a NUL byte')],
    )
  }
  const separated = rawPath.replace(/\\/g, '/').replace(/\/+/g, '/')
  if (
    separated.startsWith('/')
    || separated.startsWith('//')
    || /^[a-zA-Z]:/.test(separated)
  ) {
    throw new CreatorSkillArchiveError(
      'invalid_skill_archive',
      'Archive contains an absolute path',
      [issue('absolute_path', rawPath, 'Absolute archive paths are not allowed')],
    )
  }
  const trailingSlash = separated.endsWith('/')
  const parts = separated.split('/').filter((part, index, all) => (
    !(part === '' && index === all.length - 1)
  ))
  for (const part of parts) {
    if (part === '.' || part === '..') {
      throw new CreatorSkillArchiveError(
        'invalid_skill_archive',
        'Archive contains path traversal',
        [issue('path_traversal', rawPath, "Archive paths cannot contain '.' or '..' segments")],
      )
    }
    if (part.endsWith(' ') || part.endsWith('.')) {
      throw new CreatorSkillArchiveError(
        'invalid_skill_archive',
        'Archive contains an ambiguous path',
        [issue('ambiguous_path', rawPath, 'Path segments cannot end with a space or dot')],
      )
    }
    if (/[<>:"|?*\u0001-\u001F]/u.test(part)) {
      throw new CreatorSkillArchiveError(
        'invalid_skill_archive',
        'Archive contains a path that is invalid on Windows',
        [issue('invalid_windows_path', rawPath, 'Path segments cannot contain Windows-invalid characters')],
      )
    }
    if (WINDOWS_RESERVED_NAME.test(part)) {
      throw new CreatorSkillArchiveError(
        'invalid_skill_archive',
        'Archive contains a Windows reserved path',
        [issue('windows_reserved_name', rawPath, `'${part}' is a Windows reserved name`)],
      )
    }
  }
  const normalized = parts.map(part => part.normalize('NFC')).join('/')
  return trailingSlash ? `${normalized}/` : normalized
}

function entryKind(entry: Entry): 'file' | 'directory' | 'link' | 'special' {
  const mode = (entry.externalFileAttributes >>> 16) & 0xffff
  const unixType = mode & 0o170000
  if (unixType === 0o120000) return 'link'
  if (unixType !== 0 && unixType !== 0o100000 && unixType !== 0o040000) {
    return 'special'
  }
  if (
    entry.fileName.endsWith('/')
    || unixType === 0o040000
    || (entry.externalFileAttributes & 0x10) === 0x10
  ) {
    return 'directory'
  }
  return 'file'
}

function inspectArchiveDirectory(
  rawEntries: Entry[],
  policy: SkillArchivePolicy,
  slug?: string,
): {
  normalizedEntries: NormalizedArchiveEntry[]
  warnings: SkillValidationIssue[]
} {
  let fileCount = 0
  let declaredExpandedBytes = 0
  const warnings: SkillValidationIssue[] = []
  const normalizedEntries: NormalizedArchiveEntry[] = []
  const exactPaths = new Map<string, string>()
  const portablePaths = new Map<string, string>()
  const pathKinds = new Map<string, 'file' | 'directory'>()

  for (const entry of rawEntries) {
    const normalizedPath = normalizeArchivePath(entry.fileName)
    const kind = entryKind(entry)
    if (kind === 'link' || kind === 'special') {
      throw new CreatorSkillArchiveError(
        'invalid_skill_archive',
        'Archive contains a link or special file',
        [issue('unsupported_entry_type', normalizedPath, 'Only regular files and directories are allowed')],
      )
    }
    const directory = kind === 'directory'
    const ignored = isCreatorSkillPackagingNoise(normalizedPath)
    if (ignored) {
      warnings.push(issue(
        'packaging_noise_removed',
        normalizedPath.replace(/\/$/, ''),
        'Known packaging noise was ignored',
        undefined,
        undefined,
        'warning',
      ))
      normalizedEntries.push({ entry, normalizedPath, directory, ignored })
      continue
    }
    if (!directory) {
      fileCount += 1
      declaredExpandedBytes += entry.uncompressedSize
      if (fileCount > policy.maxFileCount) {
        throw new CreatorSkillArchiveError(
          'archive_policy_exceeded',
          'ZIP contains too many files',
          [issue('max_file_count_exceeded', normalizedPath, `Archive must contain at most ${policy.maxFileCount} files`)],
        )
      }
      if (entry.uncompressedSize > policy.maxFileBytes) {
        throw new CreatorSkillArchiveError(
          'archive_policy_exceeded',
          'ZIP contains a file over the size limit',
          [issue('max_file_bytes_exceeded', normalizedPath, `File must be at most ${policy.maxFileBytes} bytes`)],
        )
      }
      if (declaredExpandedBytes > policy.maxExpandedBytes) {
        throw new CreatorSkillArchiveError(
          'archive_policy_exceeded',
          'ZIP expands beyond the size policy',
          [issue('max_expanded_bytes_exceeded', normalizedPath, `Expanded archive must be at most ${policy.maxExpandedBytes} bytes`)],
        )
      }
    }

    const comparable = normalizedPath.replace(/\/$/, '')
    const exactPrevious = exactPaths.get(comparable)
    if (exactPrevious) {
      throw new CreatorSkillArchiveError(
        'invalid_skill_archive',
        'ZIP contains duplicate normalized paths',
        [issue('duplicate_path', comparable, `Conflicts with '${exactPrevious}'`)],
      )
    }
    exactPaths.set(comparable, entry.fileName)
    pathKinds.set(comparable, directory ? 'directory' : 'file')
    const portable = comparable.toLocaleLowerCase('en-US')
    const portablePrevious = portablePaths.get(portable)
    if (portablePrevious) {
      throw new CreatorSkillArchiveError(
        'invalid_skill_archive',
        'ZIP contains case or Unicode normalization conflicts',
        [issue('portable_path_conflict', comparable, `Conflicts with '${portablePrevious}'`)],
      )
    }
    portablePaths.set(portable, comparable)
    normalizedEntries.push({ entry, normalizedPath, directory, ignored })
  }

  for (const [normalizedPath] of pathKinds) {
    const parts = normalizedPath.split('/')
    for (let index = 1; index < parts.length; index += 1) {
      const parent = parts.slice(0, index).join('/')
      if (pathKinds.get(parent) === 'file') {
        throw new CreatorSkillArchiveError(
          'invalid_skill_archive',
          'ZIP contains a file and directory type conflict',
          [issue(
            'path_type_conflict',
            normalizedPath,
            `'${parent}' is a file but is also used as a directory`,
          )],
        )
      }
    }
  }

  const businessEntries = normalizedEntries.filter(entry => !entry.ignored)
  try {
    slug = resolveCreatorSkillRoot(businessEntries.map(entry => ({
      path: entry.normalizedPath,
      directory: entry.directory,
    })), slug)
  } catch (error) {
    if (!(error instanceof CreatorSkillMetadataError)) throw error
    throw new CreatorSkillArchiveError(
      'invalid_skill_archive',
      error.message,
      error.issues.map(metadataIssue => issue(
        metadataIssue.code,
        metadataIssue.path,
        metadataIssue.message,
        metadataIssue.field,
        metadataIssue.suggestion,
      )),
    )
  }

  for (const archiveEntry of businessEntries) {
    const relative = archiveEntry.normalizedPath
      .replace(/\/$/, '')
      .slice(slug.length + 1)
    if (!relative) continue
    if (relative === 'icon.png' && archiveEntry.directory) {
      throw new CreatorSkillArchiveError(
        'invalid_skill_archive',
        'ZIP contains a file or directory with the wrong type',
        [issue(
          'skill_structure_type_mismatch',
          archiveEntry.normalizedPath,
          'icon.png must be a regular file',
        )],
      )
    }
  }

  return { normalizedEntries, warnings }
}

// CP437 high-half glyph table, identical to yauzl's own `cp437` string: the
// fallback decoder below must produce the same names yauzl's built-in
// `decodeStrings: true` produced for legacy 8-bit archives.
const CP437 = '\u0000☺☻♥♦♣♠•◘○◙♂♀♪♫☼►◄↕‼¶§▬↨↑↓→←∟↔▲▼ !"#$%&\'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~⌂ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0'

/**
 * Decode a ZIP entry name from its raw bytes.
 *
 * yauzl's `decodeStrings: true` honours the UTF-8 flag (general purpose bit
 * 11) and otherwise decodes as CP437 — an archive whose writer stored UTF-8
 * names WITHOUT the flag (the POO-268 user package: 77 entries, 0 flagged, 52
 * CJK names) lands as mojibake and the skill installs under garbled paths.
 * Rule (same as Info-ZIP / p7zip): flag set → UTF-8; otherwise strict UTF-8
 * when the bytes are valid UTF-8 (ASCII-only names decode identically either
 * way), CP437 only as the last resort for legacy 8-bit names.
 */
export function decodeZipEntryName(raw: Buffer, utf8Flag: boolean): string {
  if (utf8Flag || raw.length === 0) return raw.toString('utf8')
  let asciiOnly = true
  for (const byte of raw) {
    if (byte >= 0x80) { asciiOnly = false; break }
  }
  if (asciiOnly) return raw.toString('latin1')
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(raw)
  } catch {
    let decoded = ''
    for (const byte of raw) decoded += CP437[byte]
    return decoded
  }
}

/**
 * Opens ZIP entries with `decodeStrings: false` and resolves the entry name
 * through {@link resolveEntryFileName} in place, so every downstream consumer
 * keeps reading `entry.fileName` as a string. `fileComment`/`comment` stay as
 * raw buffers (never read by this module).
 *
 * `validateEntrySizes: false` is deliberate: yauzl 2.10.0 routes entry data
 * through its `AssertByteCountStream`, whose errors never reach the client —
 * its custom `destroy` override discards the error and emits nothing, so a
 * size-mismatched entry would leave our reader promise pending forever. The
 * size assertions are re-implemented ourselves in {@link readEntries} and
 * {@link readEntry}.
 */
const ZIP_OPEN_OPTIONS = {
  lazyEntries: true,
  autoClose: false,
  decodeStrings: false,
  strictFileNames: false,
  validateEntrySizes: false,
} as const

function crc32OfBuffer(buffer: Buffer): number {
  let crc = 0xffffffff
  for (const byte of buffer) crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

const UNICODE_PATH_EXTRA_FIELD_ID = 0x7075

/**
 * Info-ZIP Unicode Path extra field (0x7075): 1-byte version + 4-byte CRC32
 * of the primary name bytes + the UTF-8 name. yauzl only consults this field
 * inside its `decodeStrings: true` branch (yauzl/index.js:379-405), which we
 * disable, so the lookup is re-implemented here. The length, version, and
 * CRC guards match yauzl's (unknown version or a CRC mismatch means the
 * field is ignored); one deliberate deviation from yauzl: the field is
 * skipped when general purpose bit 11 is already set, since the primary
 * name is then decoded as UTF-8 anyway.
 */
function unicodePathExtraFieldName(entry: Entry, rawName: Buffer): string | undefined {
  for (const extraField of entry.extraFields) {
    if (extraField.id !== UNICODE_PATH_EXTRA_FIELD_ID) continue
    if (extraField.data.length < 6) continue
    if (extraField.data.readUInt8(0) !== 1) continue
    if (crc32OfBuffer(rawName) !== extraField.data.readUInt32LE(1)) continue
    return extraField.data.subarray(5).toString('utf8')
  }
  return undefined
}

function resolveEntryFileName(entry: Entry): string {
  const rawName = entry.fileName as unknown as Buffer
  const utf8Flag = (entry.generalPurposeBitFlag & 0x800) !== 0
  let fileName = decodeZipEntryName(rawName, utf8Flag)
  const unicodeName = utf8Flag ? undefined : unicodePathExtraFieldName(entry, rawName)
  if (unicodeName !== undefined) fileName = unicodeName
  // yauzl applies this rule only under `decodeStrings: true` with
  // `strictFileNames: false` (yauzl/index.js:420-424); mirror it so a
  // `skill\refs\`-style backslash directory entry still resolves as a
  // directory instead of a single exotic file name.
  entry.fileName = fileName.replace(/\\/g, '/')
  return entry.fileName
}

function openZip(archivePath: string): Promise<ZipFile> {
  return new Promise((resolvePromise, reject) => {
    yauzl.open(archivePath, {
      ...ZIP_OPEN_OPTIONS,
    }, (error, zipFile) => {
      if (error || !zipFile) {
        reject(new CreatorSkillArchiveError(
          'invalid_skill_archive',
          'Archive is not a valid ZIP',
          [issue('invalid_zip', '', error?.message ?? 'Unable to open ZIP archive')],
        ))
      } else {
        resolvePromise(zipFile)
      }
    })
  })
}

function readEntries(
  zipFile: ZipFile,
  maxEntries = HARD_MAX_ARCHIVE_ENTRIES,
): Promise<Entry[]> {
  return new Promise((resolvePromise, reject) => {
    const entries: Entry[] = []
    let settled = false
    const rejectOnce = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const fail = (error: Error) => {
      const traversalRejected = /invalid relative path|absolute path|\.\./i.test(error.message)
      rejectOnce(new CreatorSkillArchiveError(
        'invalid_skill_archive',
        traversalRejected
          ? 'Archive contains path traversal'
          : 'Unable to read ZIP directory',
        [issue(
          traversalRejected ? 'path_traversal' : 'invalid_zip',
          '',
          traversalRejected
            ? "Archive paths cannot contain '.' or '..' segments"
            : error.message,
        )],
      ))
    }
    zipFile.once('error', fail)
    zipFile.on('entry', (entry: Entry) => {
      if (settled) return
      resolveEntryFileName(entry)
      if (entries.length >= maxEntries) {
        zipFile.removeListener('error', fail)
        rejectOnce(new CreatorSkillArchiveError(
          'archive_policy_exceeded',
          'ZIP contains too many central-directory entries',
          [issue(
            'max_entry_count_exceeded',
            entry.fileName,
            `Archive must contain at most ${maxEntries} total files and directories`,
          )],
        ))
        return
      }
      // With `validateEntrySizes: false` yauzl skips its stored-entry size
      // assertion (yauzl/index.js:407-424). Mirror it here: a stored entry
      // whose two size fields disagree would silently read the wrong bytes.
      if (entry.compressionMethod === 0) {
        const expectedCompressedSize = entry.uncompressedSize + (entry.isEncrypted() ? 12 : 0)
        if (entry.compressedSize !== expectedCompressedSize) {
          zipFile.removeListener('error', fail)
          rejectOnce(new CreatorSkillArchiveError(
            'invalid_skill_archive',
            'Archive entry declares inconsistent stored sizes',
            [issue(
              'entry_read_failed',
              entry.fileName,
              `Stored entry declares compressed size ${entry.compressedSize} but uncompressed size ${entry.uncompressedSize}`,
              undefined,
              undefined,
              'error',
              { actual: entry.compressedSize, limit: entry.uncompressedSize },
            )],
          ))
          return
        }
      }
      entries.push(entry)
      zipFile.readEntry()
    })
    zipFile.once('end', () => {
      if (settled) return
      settled = true
      zipFile.removeListener('error', fail)
      resolvePromise(entries)
    })
    if (zipFile.entryCount > maxEntries) {
      rejectOnce(new CreatorSkillArchiveError(
        'archive_policy_exceeded',
        'ZIP contains too many central-directory entries',
        [issue(
          'max_entry_count_exceeded',
          '',
          `Archive must contain at most ${maxEntries} total files and directories`,
        )],
      ))
      return
    }
    zipFile.readEntry()
  })
}

/**
 * Wraps a raw entry-stream failure (e.g. a zlib "invalid distance too far
 * back") into a coded `CreatorSkillArchiveError` so the caller's failure
 * mapping can name the reason instead of surfacing a generic import error.
 */
function wrapEntryReadError(error: unknown, entry: Entry): CreatorSkillArchiveError {
  if (error instanceof CreatorSkillArchiveError) return error
  const message = error instanceof Error ? error.message : String(error)
  return new CreatorSkillArchiveError(
    'invalid_skill_archive',
    'Unable to decompress archive entry',
    [issue('entry_read_failed', entry.fileName, message)],
  )
}

function readEntry(zipFile: ZipFile, entry: Entry, maxBytes: number): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    let settled = false
    const rejectOnce = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    // Deflated entries are requested raw (`decompress: false`) and inflated
    // by our own `createInflateRaw`: yauzl's decompress pipeline replaces the
    // client stream's `destroy` with a function that discards the error and
    // emits nothing (yauzl/index.js:539-554), so a corrupt or truncated
    // deflate stream would never surface an error and this promise would
    // hang forever. A raw stream plus our own zlib transform keeps error and
    // end events observable; stored entries keep yauzl's plain read stream.
    // Both shapes of `rawStream` are fd-slicer ReadStreams whose `destroy`
    // emits the error and releases the fd (not a Node-native destroy);
    // calling it from the upper-limit branch and the error handler below is
    // safe because fd-slicer's and Node's destroy are both idempotent.
    const openOptions: ZipFileOptions = entry.isCompressed()
      ? { decompress: false, decrypt: null, start: null, end: null }
      : { decompress: null, decrypt: null, start: null, end: null }
    zipFile.openReadStream(entry, openOptions, (openError, rawStream) => {
      if (openError || !rawStream) {
        rejectOnce(new CreatorSkillArchiveError(
          'invalid_skill_archive',
          'Unable to decompress archive entry',
          [issue('entry_read_failed', entry.fileName, openError?.message ?? 'No entry stream')],
        ))
        return
      }
      let stream: Readable = rawStream
      if (entry.isCompressed()) {
        const inflate = createInflateRaw()
        rawStream.once('error', (error: Error) => {
          // Forward a raw-read failure into the inflate stream; its native
          // destroy emits it on the shared error listener below.
          if (!settled) inflate.destroy(error)
        })
        rawStream.pipe(inflate)
        stream = inflate
      }
      const chunks: Buffer[] = []
      let size = 0
      stream.on('data', (chunk: Buffer) => {
        if (settled) return
        size += chunk.length
        if (size > maxBytes) {
          // Reject explicitly: destroying alone settles nothing, and yauzl's
          // streams are under no obligation to emit an error afterwards.
          const error = new CreatorSkillArchiveError(
            'archive_policy_exceeded',
            'Archive entry exceeds the size policy',
            [issue('max_file_bytes_exceeded', entry.fileName, 'File exceeds the configured size limit', undefined, undefined, 'error', { actual: size, limit: maxBytes })],
          )
          rawStream.destroy()
          stream.destroy()
          rejectOnce(error)
          return
        }
        chunks.push(chunk)
      })
      stream.once('error', (error: unknown) => {
        rejectOnce(wrapEntryReadError(error, entry))
        // Reject first, then release the fd-slicer read stream: a zlib
        // failure ends the inflate transform but can leave the piped raw
        // stream paused mid-entry, and yauzl's close() only releases its own
        // reference — the archive fd would stay open for the rest of the
        // process. Rejecting first means the destroy-emitted error lands on
        // a settled read; destroy() is idempotent, mirroring the maxBytes
        // path above.
        rawStream.destroy()
      })
      stream.once('end', () => {
        if (settled) return
        // Re-implementation of yauzl's `validateEntrySizes` end check
        // (AssertByteCountStream._flush), whose error never reaches the
        // client through its custom destroy: the entry is only complete when
        // the actual byte count equals the declared uncompressed size.
        if (size !== entry.uncompressedSize) {
          rejectOnce(new CreatorSkillArchiveError(
            'invalid_skill_archive',
            'Archive entry size does not match its declared size',
            [issue(
              'entry_read_failed',
              entry.fileName,
              `Declared ${entry.uncompressedSize} bytes but read ${size}`,
              undefined,
              undefined,
              'error',
              { actual: size, limit: entry.uncompressedSize },
            )],
          ))
          return
        }
        settled = true
        resolvePromise(Buffer.concat(chunks, size))
      })
    })
  })
}

function startsWith(buffer: Buffer, prefix: Buffer): boolean {
  return buffer.length >= prefix.length && buffer.subarray(0, prefix.length).equals(prefix)
}

function isNestedArchive(path: string, data: Buffer): boolean {
  const lower = path.toLowerCase()
  if (NESTED_ARCHIVE_EXTENSIONS.some(extension => lower.endsWith(extension))) return true
  if (
    startsWith(data, Buffer.from([0x50, 0x4b, 0x03, 0x04]))
    || startsWith(data, Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    || startsWith(data, Buffer.from([0x50, 0x4b, 0x07, 0x08]))
  ) {
    return true
  }
  return data.length >= 262 && data.subarray(257, 262).toString('ascii') === 'ustar'
}

/**
 * Project skills allow common ZIP-container asset formats (.docx, .xlsx, .pptx,
 * .epub, etc.) while still rejecting explicit nested archive formats and TAR
 * streams.
 */
function isProjectSkillNestedArchive(path: string, data: Buffer): boolean {
  const lower = path.toLowerCase()
  if (PROJECT_SKILL_NESTED_ARCHIVE_EXTENSIONS.some(extension => lower.endsWith(extension))) return true
  return data.length >= 262 && data.subarray(257, 262).toString('ascii') === 'ustar'
}

function isExecutableBinary(data: Buffer): boolean {
  return EXECUTABLE_MAGICS.some(magic => startsWith(data, magic))
}

function pngCrc32(type: Buffer, data: Buffer): number {
  let crc = 0xffffffff
  for (const part of [type, data]) {
    for (const byte of part) {
      crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function invalidPngIcon(path: string, message: string): CreatorSkillArchiveError {
  return new CreatorSkillArchiveError(
    'invalid_skill_archive',
    'icon.png is not a valid PNG image',
    [issue('invalid_icon_format', path, message)],
  )
}

function pngPasses(
  width: number,
  height: number,
  interlace: number,
): Array<{ width: number; height: number }> {
  if (interlace === 0) return [{ width, height }]
  const adam7Passes: Array<readonly [number, number, number, number]> = [
    [0, 0, 8, 8],
    [4, 0, 8, 8],
    [0, 4, 4, 8],
    [2, 0, 4, 4],
    [0, 2, 2, 4],
    [1, 0, 2, 2],
    [0, 1, 1, 2],
  ]
  return adam7Passes.map(([startX, startY, stepX, stepY]) => ({
    width: width <= startX ? 0 : Math.ceil((width - startX) / stepX),
    height: height <= startY ? 0 : Math.ceil((height - startY) / stepY),
  })).filter(pass => pass.width > 0 && pass.height > 0)
}

function validatePngIcon(data: Buffer, path: string): void {
  if (!startsWith(data, PNG_SIGNATURE)) {
    throw invalidPngIcon(path, 'The package icon must be a PNG file')
  }

  let offset = PNG_SIGNATURE.length
  let chunkCount = 0
  let seenHeader = false
  let seenPalette = false
  let seenImageData = false
  let imageDataEnded = false
  let seenEnd = false
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  let paletteEntries = 0
  const imageData: Buffer[] = []

  while (offset < data.length) {
    chunkCount += 1
    if (chunkCount > MAX_PNG_CHUNKS) {
      throw invalidPngIcon(path, `PNG must contain at most ${MAX_PNG_CHUNKS} chunks`)
    }
    if (seenEnd || data.length - offset < 12) {
      throw invalidPngIcon(path, 'PNG contains trailing or truncated chunk data')
    }
    const length = data.readUInt32BE(offset)
    const chunkEnd = offset + 12 + length
    if (chunkEnd > data.length) {
      throw invalidPngIcon(path, 'PNG contains a truncated chunk')
    }
    const type = data.subarray(offset + 4, offset + 8)
    const typeName = type.toString('ascii')
    if (!/^[A-Za-z]{4}$/.test(typeName)) {
      throw invalidPngIcon(path, 'PNG contains an invalid chunk type')
    }
    const chunkData = data.subarray(offset + 8, offset + 8 + length)
    const expectedCrc = data.readUInt32BE(offset + 8 + length)
    if (pngCrc32(type, chunkData) !== expectedCrc) {
      throw invalidPngIcon(path, `PNG chunk ${typeName} failed its CRC check`)
    }
    if (!seenHeader && typeName !== 'IHDR') {
      throw invalidPngIcon(path, 'PNG must start with an IHDR chunk')
    }

    if (typeName === 'IHDR') {
      if (seenHeader || length !== 13) {
        throw invalidPngIcon(path, 'PNG must contain one 13-byte IHDR chunk')
      }
      seenHeader = true
      width = chunkData.readUInt32BE(0)
      height = chunkData.readUInt32BE(4)
      bitDepth = chunkData[8]!
      colorType = chunkData[9]!
      const compression = chunkData[10]!
      const filter = chunkData[11]!
      interlace = chunkData[12]!
      const allowedDepths = PNG_ALLOWED_BIT_DEPTHS.get(colorType)
      if (
        width === 0
        || height === 0
        || width > MAX_ICON_DIMENSION
        || height > MAX_ICON_DIMENSION
        || width * height > MAX_ICON_PIXELS
      ) {
        throw invalidPngIcon(
          path,
          `PNG dimensions must be within ${MAX_ICON_DIMENSION}×${MAX_ICON_DIMENSION} and ${MAX_ICON_PIXELS} pixels`,
        )
      }
      if (
        !allowedDepths?.has(bitDepth)
        || compression !== 0
        || filter !== 0
        || (interlace !== 0 && interlace !== 1)
      ) {
        throw invalidPngIcon(path, 'PNG uses unsupported or invalid image parameters')
      }
    } else if (typeName === 'PLTE') {
      if (seenPalette || seenImageData || length === 0 || length > 768 || length % 3 !== 0) {
        throw invalidPngIcon(path, 'PNG contains an invalid PLTE chunk')
      }
      seenPalette = true
      paletteEntries = length / 3
    } else if (typeName === 'IDAT') {
      if (imageDataEnded) {
        throw invalidPngIcon(path, 'PNG IDAT chunks must be consecutive')
      }
      seenImageData = true
      imageData.push(chunkData)
    } else if (typeName === 'IEND') {
      if (!seenImageData || length !== 0) {
        throw invalidPngIcon(path, 'PNG must end with an empty IEND chunk after image data')
      }
      seenEnd = true
    } else {
      if (seenImageData) imageDataEnded = true
      if ((type[0]! & 0x20) === 0) {
        throw invalidPngIcon(path, `PNG contains unsupported critical chunk ${typeName}`)
      }
    }
    offset = chunkEnd
  }

  if (!seenHeader || !seenImageData || !seenEnd || offset !== data.length) {
    throw invalidPngIcon(path, 'PNG is incomplete or missing its IEND chunk')
  }
  if (colorType === 3 && (!seenPalette || paletteEntries > 2 ** bitDepth)) {
    throw invalidPngIcon(path, 'Indexed PNG images require a valid palette')
  }
  if ((colorType === 0 || colorType === 4) && seenPalette) {
    throw invalidPngIcon(path, 'Grayscale PNG images cannot contain a palette')
  }

  const channels = PNG_CHANNELS.get(colorType)!
  const bitsPerPixel = channels * bitDepth
  const passes = pngPasses(width, height, interlace)
  const decodedBytes = passes.reduce((total, pass) => (
    total + pass.height * (1 + Math.ceil((pass.width * bitsPerPixel) / 8))
  ), 0)
  if (decodedBytes > MAX_ICON_DECODED_BYTES) {
    throw invalidPngIcon(path, 'PNG decoded data exceeds the resource limit')
  }

  let decoded: Buffer
  try {
    decoded = inflateSync(Buffer.concat(imageData), {
      maxOutputLength: decodedBytes,
    })
  } catch {
    throw invalidPngIcon(path, 'PNG image data could not be decoded safely')
  }
  if (decoded.length !== decodedBytes) {
    throw invalidPngIcon(path, 'PNG decoded data length does not match its dimensions')
  }
  let decodedOffset = 0
  for (const pass of passes) {
    const rowBytes = Math.ceil((pass.width * bitsPerPixel) / 8)
    for (let row = 0; row < pass.height; row += 1) {
      if (decoded[decodedOffset]! > 4) {
        throw invalidPngIcon(path, 'PNG contains an invalid scanline filter')
      }
      decodedOffset += 1 + rowBytes
    }
  }
}

export function canonicalManifestJson(manifest: CreatorSkillManifestEntry[]): string {
  return JSON.stringify(manifest.map(entry => ({
    path: entry.path,
    size: entry.size,
    sha256: entry.sha256,
  })))
}

export function calculateContentDigest(manifest: CreatorSkillManifestEntry[]): string {
  return createHash('sha256').update(canonicalManifestJson(manifest), 'utf8').digest('hex')
}

function sortManifest(
  entries: CreatorSkillManifestEntry[],
): CreatorSkillManifestEntry[] {
  return entries.sort((left, right) => Buffer
    .from(left.path, 'utf8')
    .compare(Buffer.from(right.path, 'utf8')))
}

function compareExpectedManifest(
  actual: CreatorSkillManifestEntry[],
  expected?: CreatorSkillManifestEntry[],
): void {
  if (!expected) return
  const normalizedExpected = sortManifest(expected.map(entry => ({
    path: entry.path.normalize('NFC').replace(/\\/g, '/'),
    size: entry.size,
    sha256: entry.sha256.toLowerCase(),
  })))
  if (canonicalManifestJson(actual) !== canonicalManifestJson(normalizedExpected)) {
    throw new CreatorSkillArchiveError(
      'content_digest_mismatch',
      'Extracted files do not match the published manifest',
      [issue('manifest_mismatch', '', 'File paths, sizes, or hashes differ from the published manifest')],
    )
  }
}

async function sha256File(path: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('data', chunk => hash.update(chunk))
    stream.once('error', reject)
    stream.once('end', () => resolvePromise(hash.digest('hex')))
  })
}

/**
 * Fast renderer/server-core preflight. It reads the ZIP directory only, so it
 * can reject obvious size, path, entry-type, root, and structure problems
 * before upload without pretending to replace the Admin service validation.
 */
export async function preflightCreatorSkillArchive(args: {
  archivePath: string
  slug: string
  policy?: SkillArchivePolicy
}): Promise<{
  archiveChecksum: string
  warnings: SkillValidationIssue[]
}> {
  const policy = effectivePolicy(args.policy)
  const archiveStats = await stat(args.archivePath)
  if (!archiveStats.isFile() || archiveStats.size > policy.maxArchiveBytes) {
    throw new CreatorSkillArchiveError(
      'archive_policy_exceeded',
      'ZIP exceeds the archive size policy',
      [issue('max_archive_bytes_exceeded', '', `Archive must be at most ${policy.maxArchiveBytes} bytes`)],
    )
  }
  const archiveChecksum = await sha256File(args.archivePath)
  const zipFile = await openZip(args.archivePath)
  try {
    const rawEntries = await readEntries(zipFile)
    const { warnings } = inspectArchiveDirectory(rawEntries, policy, args.slug)
    return { archiveChecksum, warnings }
  } finally {
    zipFile.close()
  }
}

export async function validateCreatorSkillArchive(args: {
  archivePath: string
  slug?: string
  destinationRoot?: string
  policy?: SkillArchivePolicy
  expectedArchiveChecksum?: string
  expectedContentDigest?: string
  expectedManifest?: CreatorSkillManifestEntry[]
}): Promise<CreatorSkillArchiveValidation> {
  const policy = effectivePolicy(args.policy)
  const archiveStats = await stat(args.archivePath)
  if (!archiveStats.isFile() || archiveStats.size > policy.maxArchiveBytes) {
    throw new CreatorSkillArchiveError(
      'archive_policy_exceeded',
      'ZIP exceeds the archive size policy',
      [issue('max_archive_bytes_exceeded', '', `Archive must be at most ${policy.maxArchiveBytes} bytes`)],
    )
  }
  const archiveChecksum = await sha256File(args.archivePath)
  if (
    args.expectedArchiveChecksum
    && archiveChecksum !== args.expectedArchiveChecksum.toLowerCase()
  ) {
    throw new CreatorSkillArchiveError(
      'checksum_mismatch',
      'Downloaded ZIP checksum does not match the published version',
      [issue('archive_checksum_mismatch', '', 'The downloaded object failed its SHA-256 check')],
    )
  }

  const zipFile = await openZip(args.archivePath)
  try {
    const rawEntries = await readEntries(zipFile)
    const { normalizedEntries, warnings } = inspectArchiveDirectory(
      rawEntries,
      policy,
      args.slug,
    )
    const slug = resolveCreatorSkillRoot(normalizedEntries.map(entry => ({ path: entry.normalizedPath, directory: entry.directory })), args.slug)
    const businessEntries = normalizedEntries.filter(entry => !entry.ignored)

    const manifest: CreatorSkillManifestEntry[] = []
    let metadata: SkillVersionMetadata | undefined
    let skillContent: Uint8Array | undefined
    let expandedBytes = 0
    const destination = args.destinationRoot
      ? resolve(args.destinationRoot)
      : undefined
    if (destination) await mkdir(destination, { recursive: true })

    for (const archiveEntry of businessEntries) {
      if (archiveEntry.directory) {
        if (destination) {
          const outputDir = resolve(destination, archiveEntry.normalizedPath.replace(/\/$/, ''))
          if (!outputDir.startsWith(`${destination}${sep}`) && outputDir !== destination) {
            throw new CreatorSkillArchiveError(
              'invalid_skill_archive',
              'Archive extraction escaped the staging directory',
              [issue('path_traversal', archiveEntry.normalizedPath, 'Unsafe extraction target')],
            )
          }
          await prepareSafeExtractionPath(destination, outputDir, archiveEntry.normalizedPath)
          await mkdir(outputDir, { recursive: true, mode: 0o755 })
          const outputDirStat = await lstat(outputDir).catch(() => undefined)
          if (!outputDirStat?.isDirectory() || outputDirStat.isSymbolicLink()) {
            throw new CreatorSkillArchiveError(
              'invalid_skill_archive',
              'Archive extraction encountered an unsafe directory',
              [issue('unsafe_extraction_target', archiveEntry.normalizedPath, 'Extraction target must be a real directory')],
            )
          }
          await chmod(outputDir, 0o755)
        }
        continue
      }
      const data = await readEntry(zipFile, archiveEntry.entry, policy.maxFileBytes)
      expandedBytes += data.length
      if (expandedBytes > policy.maxExpandedBytes) {
        throw new CreatorSkillArchiveError(
          'archive_policy_exceeded',
          'ZIP expands beyond the size policy',
          [issue('max_expanded_bytes_exceeded', archiveEntry.normalizedPath, 'Expanded data exceeded the configured limit')],
        )
      }
      if (isNestedArchive(archiveEntry.normalizedPath, data)) {
        throw new CreatorSkillArchiveError(
          'invalid_skill_archive',
          'Nested archives are not allowed',
          [issue('nested_archive', archiveEntry.normalizedPath, 'ZIP and TAR payloads cannot be bundled inside a Creator Skill')],
        )
      }
      if (isExecutableBinary(data)) {
        throw new CreatorSkillArchiveError(
          'invalid_skill_archive',
          'Executable binaries are not allowed',
          [issue('executable_binary', archiveEntry.normalizedPath, 'ELF, PE, and Mach-O binaries are rejected')],
        )
      }
      if (archiveEntry.normalizedPath === `${slug}/icon.png`) {
        validatePngIcon(data, archiveEntry.normalizedPath)
      }
      if (archiveEntry.normalizedPath === `${slug}/SKILL.md`) {
        skillContent = data
      }

      const relativePath = archiveEntry.normalizedPath.slice(slug.length + 1)
      manifest.push({
        path: relativePath,
        size: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
      })
      if (destination) {
        const outputPath = resolve(destination, archiveEntry.normalizedPath)
        if (!outputPath.startsWith(`${destination}${sep}`)) {
          throw new CreatorSkillArchiveError(
            'invalid_skill_archive',
            'Archive extraction escaped the staging directory',
            [issue('path_traversal', archiveEntry.normalizedPath, 'Unsafe extraction target')],
          )
        }
        await prepareSafeExtractionPath(destination, outputPath, archiveEntry.normalizedPath)
        await writeFile(outputPath, data, { mode: 0o644, flag: 'wx' })
        const outputStat = await lstat(outputPath).catch(() => undefined)
        if (!outputStat?.isFile() || outputStat.isSymbolicLink()) {
          throw new CreatorSkillArchiveError(
            'invalid_skill_archive',
            'Archive extraction encountered an unsafe file',
            [issue('unsafe_extraction_target', archiveEntry.normalizedPath, 'Extraction target must be a regular file')],
          )
        }
        await chmod(outputPath, 0o644)
      }
    }

    try {
      const parsed = parseCreatorSkillMetadata(businessEntries.map(archiveEntry => ({
        path: archiveEntry.normalizedPath,
        directory: archiveEntry.directory,
        ...(archiveEntry.normalizedPath === `${slug}/SKILL.md` && skillContent !== undefined
          ? { content: skillContent }
          : {}),
      })), slug)
      metadata = parsed.metadata
    } catch (error) {
      if (!(error instanceof CreatorSkillMetadataError)) throw error
      throw new CreatorSkillArchiveError(
        'skill_validation_failed',
        error.message,
        error.issues.map(metadataIssue => issue(
          metadataIssue.code,
          metadataIssue.path || 'SKILL.md',
          metadataIssue.message,
          metadataIssue.field,
          metadataIssue.suggestion,
        )),
      )
    }
    if (!metadata) {
      throw new CreatorSkillArchiveError(
        'skill_validation_failed',
        'SKILL.md metadata was not produced',
      )
    }
    sortManifest(manifest)
    compareExpectedManifest(manifest, args.expectedManifest)
    const contentDigest = calculateContentDigest(manifest)
    if (
      args.expectedContentDigest
      && contentDigest !== args.expectedContentDigest.toLowerCase()
    ) {
      throw new CreatorSkillArchiveError(
        'content_digest_mismatch',
        'Extracted content digest does not match the published version',
        [issue('content_digest_mismatch', '', 'Canonical manifest digest differs from the published digest')],
      )
    }
    return {
      slug,
      archiveChecksum,
      contentDigest,
      manifest,
      metadata,
      warnings,
      expandedBytes,
    }
  } finally {
    zipFile.close()
  }
}

export async function scanCreatorSkillDirectory(
  skillDirectory: string,
): Promise<{ manifest: CreatorSkillManifestEntry[]; contentDigest: string }> {
  const root = resolve(skillDirectory)
  const manifest: CreatorSkillManifestEntry[] = []
  let fileCount = 0
  let totalBytes = 0

  const scan = async (directory: string, relativeDirectory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      const relative = relativeDirectory
        ? `${relativeDirectory}/${entry.name.normalize('NFC')}`
        : entry.name.normalize('NFC')
      const fullPath = join(directory, entry.name)
      const fileStat = await lstat(fullPath)
      if (fileStat.isSymbolicLink() || (!fileStat.isDirectory() && !fileStat.isFile())) {
        throw new CreatorSkillArchiveError(
          'content_digest_mismatch',
          'Installed Skill contains a link or special file',
          [issue('local_type_mismatch', relative, 'Only regular files and directories are expected')],
        )
      }
      if (fileStat.isDirectory()) {
        await scan(fullPath, relative)
      } else {
        fileCount += 1
        totalBytes += fileStat.size
        if (
          fileCount > HARD_SKILL_ARCHIVE_POLICY.maxFileCount
          || fileStat.size > HARD_SKILL_ARCHIVE_POLICY.maxFileBytes
          || totalBytes > HARD_SKILL_ARCHIVE_POLICY.maxExpandedBytes
        ) {
          throw new CreatorSkillArchiveError(
            'content_digest_mismatch',
            'Installed Skill exceeds the local integrity scan limits',
            [issue(
              'local_policy_exceeded',
              relative,
              'The installed Skill exceeds an absolute file count or size limit',
            )],
          )
        }
        const fileHash = await sha256File(fullPath)
        const afterHashStat = await lstat(fullPath)
        if (
          !afterHashStat.isFile()
          || afterHashStat.size !== fileStat.size
          || afterHashStat.mtimeMs !== fileStat.mtimeMs
        ) {
          throw new CreatorSkillArchiveError(
            'content_digest_mismatch',
            'Installed Skill changed during the integrity scan',
            [issue('local_scan_race', relative, 'The file changed while it was being checked')],
          )
        }
        manifest.push({
          path: relative,
          size: fileStat.size,
          sha256: fileHash,
        })
      }
    }
  }

  await scan(root, '')
  sortManifest(manifest)
  return { manifest, contentDigest: calculateContentDigest(manifest) }
}

export async function directorySize(path: string): Promise<number> {
  const pathStat = await lstat(path)
  if (pathStat.isFile()) return pathStat.size
  if (!pathStat.isDirectory()) return 0
  const entries = await readdir(path)
  let total = 0
  for (const entry of entries) total += await directorySize(join(path, entry))
  return total
}

export function creatorSkillBackupTimestamp(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, '-')
}

export function inferBackupCreatedAt(path: string): string {
  const name = basename(path)
  const candidate = name.replace(
    /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3}Z)$/,
    '$1:$2:$3.$4',
  )
  return Number.isNaN(Date.parse(candidate)) ? new Date(0).toISOString() : candidate
}

export function hasArchiveLikeExtension(path: string): boolean {
  const lower = path.toLowerCase()
  return NESTED_ARCHIVE_EXTENSIONS.some(extension => lower.endsWith(extension))
    || extname(lower) === '.gz'
}

// ============================================================================
// Project Skills (POO-253) — package validation and safe archive extraction.
// Reuses the Creator Skill path/binary/symlink defenses while honoring
// configurable project-skills-contract limits (default 50MiB archive, 100MiB
// expanded, 20MiB file, 200 files; relaxed asset support for scripts/images/
// fonts/JSON/Office docs; case-insensitive root SKILL.md; flat or single-root
// ZIP layout).
// ============================================================================

export interface ProjectSkillArchivePolicy {
  maxArchiveBytes: number
  maxFiles: number
  maxFileBytes: number
  maxUncompressedBytes: number
}

export const DEFAULT_PROJECT_SKILL_ARCHIVE_POLICY: ProjectSkillArchivePolicy = {
  maxArchiveBytes: 50 * 1024 * 1024,
  maxFiles: 200,
  maxFileBytes: 20 * 1024 * 1024,
  maxUncompressedBytes: 100 * 1024 * 1024,
}

export const HARD_PROJECT_SKILL_ARCHIVE_POLICY: ProjectSkillArchivePolicy = {
  maxArchiveBytes: 100 * 1024 * 1024,
  maxFiles: 2_000,
  maxFileBytes: 50 * 1024 * 1024,
  maxUncompressedBytes: 200 * 1024 * 1024,
}

export interface ProjectSkillValidatedFile {
  path: string
  bytes: Uint8Array
  sizeBytes: number
  sha256: string
}

export interface ProjectSkillFilesValidationResult {
  files: ProjectSkillValidatedFile[]
  manifest: CreatorSkillManifestEntry[]
  expandedBytes: number
  skillMdContent: string
}

export interface ProjectSkillArchiveExtractionResult extends ProjectSkillFilesValidationResult {
  archiveChecksum: string
  inferredSlug?: string
}

function openZipFromBuffer(buffer: Buffer): Promise<ZipFile> {
  return new Promise((resolvePromise, reject) => {
    yauzl.fromBuffer(buffer, {
      ...ZIP_OPEN_OPTIONS,
    }, (error, zipFile) => {
      if (error || !zipFile) {
        reject(new CreatorSkillArchiveError(
          'invalid_skill_archive',
          'Archive is not a valid ZIP file',
          [issue('invalid_zip', '', error?.message || 'Unable to open ZIP archive')],
        ))
        return
      }
      resolvePromise(zipFile)
    })
  })
}

/**
 * Validates an in-memory set of relative skill files against the POO-253/POO-268
 * project skill package rules: safe normalized paths, no duplicates or
 * case/type conflicts, bounded file count/sizes, no nested archives or
 * executable binaries, and a non-empty valid UTF-8 root SKILL.md (accepting
 * case variants like Skill.md / skill.md and normalizing to SKILL.md).
 */
export function validateProjectSkillFiles(
  rawFiles: readonly { path: string; bytes: Uint8Array }[],
  policyOverrides?: Partial<ProjectSkillArchivePolicy>,
): ProjectSkillFilesValidationResult {
  const policy: ProjectSkillArchivePolicy = {
    ...DEFAULT_PROJECT_SKILL_ARCHIVE_POLICY,
    ...policyOverrides,
  }
  if (rawFiles.length === 0) {
    throw new CreatorSkillArchiveError(
      'skill_validation_failed',
      'Project skill package must contain at least SKILL.md',
      [issue('missing_skill_md', 'SKILL.md', 'SKILL.md is required at the root of the skill package')],
    )
  }
  if (rawFiles.length > policy.maxFiles) {
    throw new CreatorSkillArchiveError(
      'archive_policy_exceeded',
      'Project skill contains too many files',
      [issue('max_file_count_exceeded', '', `Skill must contain at most ${policy.maxFiles} files`, undefined, undefined, 'error', { actual: rawFiles.length, limit: policy.maxFiles })],
    )
  }

  const exactPaths = new Map<string, string>()
  const portablePaths = new Map<string, string>()
  const pathKinds = new Map<string, 'file' | 'directory'>()
  const files: ProjectSkillValidatedFile[] = []
  const manifest: CreatorSkillManifestEntry[] = []
  let expandedBytes = 0
  let skillMdBytes: Uint8Array | undefined

  for (const entry of rawFiles) {
    const normalized = normalizeArchivePath(entry.path)
    if (normalized.endsWith('/')) {
      throw new CreatorSkillArchiveError(
        'invalid_skill_archive',
        'Skill file path must not end with a slash',
        [issue('invalid_path', entry.path, 'File path cannot be a directory')],
      )
    }
    if (normalized.length > 256) {
      throw new CreatorSkillArchiveError(
        'invalid_skill_archive',
        'Skill file path exceeds 256 characters',
        [issue('path_too_long', normalized, 'File path must be at most 256 characters')],
      )
    }
    const previousExact = exactPaths.get(normalized)
    if (previousExact) {
      throw new CreatorSkillArchiveError(
        'invalid_skill_archive',
        'Project skill contains duplicate normalized paths',
        [issue('duplicate_path', normalized, `Conflicts with '${previousExact}'`)],
      )
    }
    exactPaths.set(normalized, entry.path)
    const portable = normalized.toLocaleLowerCase('en-US')
    const previousPortable = portablePaths.get(portable)
    if (previousPortable) {
      throw new CreatorSkillArchiveError(
        'invalid_skill_archive',
        'Project skill contains case or Unicode path conflicts',
        [issue('portable_path_conflict', normalized, `Conflicts with '${previousPortable}'`)],
      )
    }
    const canonicalPath = portable === 'skill.md' ? 'SKILL.md' : normalized
    portablePaths.set(portable, canonicalPath)
    pathKinds.set(canonicalPath, 'file')

    const bytes = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes)
    if (bytes.byteLength > policy.maxFileBytes) {
      throw new CreatorSkillArchiveError(
        'archive_policy_exceeded',
        'Project skill file exceeds the maximum file size',
        [issue('max_file_bytes_exceeded', canonicalPath, `File must be at most ${policy.maxFileBytes} bytes`, undefined, undefined, 'error', { actual: bytes.byteLength, limit: policy.maxFileBytes })],
      )
    }
    expandedBytes += bytes.byteLength
    if (expandedBytes > policy.maxUncompressedBytes) {
      throw new CreatorSkillArchiveError(
        'archive_policy_exceeded',
        'Project skill exceeds the maximum uncompressed size',
        [issue('max_expanded_bytes_exceeded', canonicalPath, `Skill must be at most ${policy.maxUncompressedBytes} bytes uncompressed`, undefined, undefined, 'error', { actual: expandedBytes, limit: policy.maxUncompressedBytes })],
      )
    }
    const dataBuf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (isProjectSkillNestedArchive(canonicalPath, dataBuf)) {
      throw new CreatorSkillArchiveError(
        'invalid_skill_archive',
        'Nested archives are not allowed in project skills',
        [issue('nested_archive', canonicalPath, 'Archive files (.zip, .tar, .tgz, .tar.gz, .7z, .rar) cannot be bundled inside a project skill')],
      )
    }
    if (isExecutableBinary(dataBuf)) {
      throw new CreatorSkillArchiveError(
        'invalid_skill_archive',
        'Executable binaries are not allowed in project skills',
        [issue('executable_binary', canonicalPath, 'ELF, PE, and Mach-O binaries are rejected')],
      )
    }
    if (canonicalPath === 'SKILL.md') {
      skillMdBytes = bytes
    }

    const sha256 = createHash('sha256').update(bytes).digest('hex')
    files.push({ path: canonicalPath, bytes, sizeBytes: bytes.byteLength, sha256 })
    manifest.push({ path: canonicalPath, size: bytes.byteLength, sha256 })
  }

  for (const [normalizedPath] of pathKinds) {
    const parts = normalizedPath.split('/')
    for (let index = 1; index < parts.length; index += 1) {
      const parent = parts.slice(0, index).join('/')
      if (pathKinds.get(parent) === 'file') {
        throw new CreatorSkillArchiveError(
          'invalid_skill_archive',
          'Project skill contains a file and directory path conflict',
          [issue('path_type_conflict', normalizedPath, `'${parent}' is used as both a file and a directory`)],
        )
      }
    }
  }

  if (!skillMdBytes || skillMdBytes.byteLength === 0) {
    throw new CreatorSkillArchiveError(
      'skill_validation_failed',
      'Project skill package must include a non-empty SKILL.md',
      [issue('missing_skill_md', 'SKILL.md', 'SKILL.md is required at the root of the skill package')],
    )
  }

  let skillMdContent: string
  try {
    skillMdContent = new TextDecoder('utf-8', { fatal: true }).decode(skillMdBytes)
  } catch {
    throw new CreatorSkillArchiveError(
      'skill_validation_failed',
      'SKILL.md must be valid UTF-8 text',
      [issue('skill_md_invalid', 'SKILL.md', 'SKILL.md must contain valid UTF-8 text')],
    )
  }
  if (skillMdContent.trim().length === 0) {
    throw new CreatorSkillArchiveError(
      'skill_validation_failed',
      'SKILL.md cannot be blank',
      [issue('empty_skill_md', 'SKILL.md', 'SKILL.md must contain non-blank instructions')],
    )
  }

  files.sort((a, b) => a.path.localeCompare(b.path))
  sortManifest(manifest)
  return { files, manifest, expandedBytes, skillMdContent }
}

/**
 * Validates and optionally extracts a project skill ZIP archive into
 * `destinationDir` (the skill's root directory, e.g. `skills/<slug>`).
 * Supports both single-root (`<slug>/SKILL.md`) and flat (`SKILL.md`) ZIP
 * layouts, ignoring macOS/packaging noise (`__MACOSX`, `.DS_Store`).
 */
export async function extractAndValidateProjectSkillArchive(args: {
  archiveBytes: Uint8Array
  slug?: string
  destinationDir?: string
  expectedArchiveChecksum?: string
  policy?: Partial<ProjectSkillArchivePolicy>
}): Promise<ProjectSkillArchiveExtractionResult> {
  const policy: ProjectSkillArchivePolicy = {
    ...DEFAULT_PROJECT_SKILL_ARCHIVE_POLICY,
    ...args.policy,
  }
  const archiveBuffer = Buffer.from(
    args.archiveBytes.buffer,
    args.archiveBytes.byteOffset,
    args.archiveBytes.byteLength,
  )
  if (archiveBuffer.byteLength === 0 || archiveBuffer.byteLength > policy.maxArchiveBytes) {
    throw new CreatorSkillArchiveError(
      'archive_policy_exceeded',
      'Project skill ZIP exceeds the archive size policy',
      [issue(
        'max_archive_bytes_exceeded',
        '',
        `Archive must be between 1 and ${policy.maxArchiveBytes} bytes`,
        undefined,
        undefined,
        'error',
        { actual: archiveBuffer.byteLength, limit: policy.maxArchiveBytes },
      )],
    )
  }

  const archiveChecksum = createHash('sha256').update(archiveBuffer).digest('hex')
  if (args.expectedArchiveChecksum) {
    const expected = args.expectedArchiveChecksum.replace(/^sha256:/i, '').toLowerCase()
    if (archiveChecksum !== expected) {
      throw new CreatorSkillArchiveError(
        'checksum_mismatch',
        'Downloaded project skill ZIP checksum does not match',
        [issue('archive_checksum_mismatch', '', 'Archive SHA-256 check failed')],
      )
    }
  }

  const zipFile = await openZipFromBuffer(archiveBuffer)
  try {
    const rawEntries = await readEntries(zipFile, Math.max(HARD_MAX_ARCHIVE_ENTRIES, policy.maxFiles * 4))
    const normalizedEntries: NormalizedArchiveEntry[] = []
    let declaredExpandedBytes = 0
    let fileCount = 0

    for (const entry of rawEntries) {
      const normalizedPath = normalizeArchivePath(entry.fileName)
      const kind = entryKind(entry)
      if (kind === 'link' || kind === 'special') {
        throw new CreatorSkillArchiveError(
          'invalid_skill_archive',
          'Archive contains a link or special file',
          [issue('unsupported_entry_type', normalizedPath, 'Only regular files and directories are allowed')],
        )
      }
      const directory = kind === 'directory'
      const ignored = isCreatorSkillPackagingNoise(normalizedPath)
      if (!ignored && !directory) {
        fileCount += 1
        declaredExpandedBytes += entry.uncompressedSize
        if (fileCount > policy.maxFiles) {
          throw new CreatorSkillArchiveError(
            'archive_policy_exceeded',
            'Project skill ZIP contains too many files',
            [issue('max_file_count_exceeded', normalizedPath, `Archive must contain at most ${policy.maxFiles} files`, undefined, undefined, 'error', { actual: fileCount, limit: policy.maxFiles })],
          )
        }
        if (entry.uncompressedSize > policy.maxFileBytes) {
          throw new CreatorSkillArchiveError(
            'archive_policy_exceeded',
            'Project skill ZIP contains a file over the size limit',
            [issue('max_file_bytes_exceeded', normalizedPath, `File must be at most ${policy.maxFileBytes} bytes`, undefined, undefined, 'error', { actual: entry.uncompressedSize, limit: policy.maxFileBytes })],
          )
        }
        if (declaredExpandedBytes > policy.maxUncompressedBytes) {
          throw new CreatorSkillArchiveError(
            'archive_policy_exceeded',
            'Project skill ZIP expands beyond the size policy',
            [issue('max_expanded_bytes_exceeded', normalizedPath, `Expanded archive must be at most ${policy.maxUncompressedBytes} bytes`, undefined, undefined, 'error', { actual: declaredExpandedBytes, limit: policy.maxUncompressedBytes })],
          )
        }
      }
      normalizedEntries.push({ entry, normalizedPath, directory, ignored })
    }

    const businessEntries = normalizedEntries.filter(entry => !entry.ignored)
    const fileEntries = businessEntries.filter(entry => !entry.directory)
    if (fileEntries.length === 0) {
      throw new CreatorSkillArchiveError(
        'skill_validation_failed',
        'Project skill ZIP contains no files',
        [issue('empty_archive', '', 'ZIP must contain SKILL.md')],
      )
    }

    // Determine layout: flat (`SKILL.md` at root) vs single top-level root dir (`<slug>/SKILL.md`).
    const hasFlatSkillMd = fileEntries.some(entry => entry.normalizedPath.toLocaleLowerCase('en-US') === 'skill.md')
    let stripPrefix = ''
    let inferredSlug: string | undefined
    if (!hasFlatSkillMd) {
      const topLevels = new Set<string>()
      for (const entry of businessEntries) {
        const parts = entry.normalizedPath.replace(/\/$/, '').split('/').filter(Boolean)
        if (parts.length < 2) {
          if (parts.length === 1 && entry.directory) {
            topLevels.add(parts[0]!)
            continue
          }
          topLevels.add('')
          break
        }
        topLevels.add(parts[0]!)
      }
      if (topLevels.size === 1) {
        const onlyRoot = [...topLevels][0]!
        const rootSkillMdLower = `${onlyRoot.toLocaleLowerCase('en-US')}/skill.md`
        if (onlyRoot && (!args.slug || onlyRoot === args.slug || fileEntries.some(e => e.normalizedPath.toLocaleLowerCase('en-US') === rootSkillMdLower))) {
          stripPrefix = `${onlyRoot}/`
          inferredSlug = onlyRoot
        }
      }
    }

    const extractedRaw: { path: string; bytes: Uint8Array }[] = []
    let actualExpandedBytes = 0
    for (const entry of fileEntries) {
      const relativePath = stripPrefix && entry.normalizedPath.startsWith(stripPrefix)
        ? entry.normalizedPath.slice(stripPrefix.length)
        : entry.normalizedPath
      const data = await readEntry(zipFile, entry.entry, policy.maxFileBytes)
      actualExpandedBytes += data.length
      if (actualExpandedBytes > policy.maxUncompressedBytes) {
        throw new CreatorSkillArchiveError(
          'archive_policy_exceeded',
          'Project skill ZIP expands beyond the size policy',
          [issue('max_expanded_bytes_exceeded', relativePath, `Expanded archive must be at most ${policy.maxUncompressedBytes} bytes`, undefined, undefined, 'error', { actual: actualExpandedBytes, limit: policy.maxUncompressedBytes })],
        )
      }
      extractedRaw.push({ path: relativePath, bytes: data })
    }

    const validated = validateProjectSkillFiles(extractedRaw, policy)

    if (args.destinationDir) {
      const destination = resolve(args.destinationDir)
      await mkdir(destination, { recursive: true, mode: 0o755 })
      for (const file of validated.files) {
        const outputPath = resolve(destination, file.path)
        if (!outputPath.startsWith(`${destination}${sep}`)) {
          throw new CreatorSkillArchiveError(
            'invalid_skill_archive',
            'Archive extraction escaped the destination directory',
            [issue('path_traversal', file.path, 'Unsafe extraction target')],
          )
        }
        await prepareSafeExtractionPath(destination, outputPath, file.path)
        await writeFile(outputPath, file.bytes, { mode: 0o644, flag: 'wx' })
        const outputStat = await lstat(outputPath).catch(() => undefined)
        if (!outputStat?.isFile() || outputStat.isSymbolicLink()) {
          throw new CreatorSkillArchiveError(
            'invalid_skill_archive',
            'Archive extraction encountered an unsafe file',
            [issue('unsafe_extraction_target', file.path, 'Extraction target must be a regular file')],
          )
        }
        await chmod(outputPath, 0o644)
      }
    }

    return {
      ...validated,
      archiveChecksum,
      ...(inferredSlug ? { inferredSlug } : {}),
    }
  } finally {
    zipFile.close()
  }
}
