/**
 * POO-229: per-App UTF-8 text sandbox behind the SDK bridge (`polo.storage`).
 *
 * Electron-free and identity-free: the bridge decides which App is asking and
 * hands over one root directory plus an app-relative path. This module only
 * validates that path, resolves it strictly inside the root, and performs the
 * operation. Writes are atomic (temp file + rename) and never partially
 * replace a file.
 *
 * Security rule: no component of a path may be a symlink. The SDK never
 * creates one, so any symlink inside a sandbox was planted from outside and
 * is refused (`storage_path_invalid`) rather than followed, even when its
 * target would still be inside the root. The final component is additionally
 * opened with O_NOFOLLOW where the platform has it. What remains is a
 * directory component swapped for a symlink after its check and before the
 * operation: only a local process that can already write the App's own data
 * directory could do that, and no App page can.
 *
 * Errors are `AppSdkStorageError` with a stable `PoloErrorCode`. Messages carry
 * at most the app-relative path and an errno symbol, never an absolute path.
 */
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import * as nodeFs from 'node:fs/promises'
import { join } from 'node:path'
import {
  STORAGE_BINARY_MAX_BYTES, validStorageListingPath, validStoragePath, validStorageWriteInput,
} from '../../../../packages/sdk/src/protocol'
import type {
  PoloErrorCode, StorageBinaryMimeType, StorageEntry, StorageInfo, StorageList, StorageRead, StorageReadBytes,
  StorageWriteResult,
} from '../../../../packages/sdk/src/protocol'

/** One write is at most 32 MiB of UTF-8. */
export const STORAGE_MAX_WRITE_BYTES = 32 * 1024 * 1024
/** All files under one App sandbox sum to at most 20 GiB. */
export const STORAGE_MAX_TOTAL_BYTES = 20 * 1024 * 1024 * 1024
/** Defensive IPC guard: a longer JS string is over the limit before its UTF-8 size is measured. */
export const STORAGE_MAX_PAYLOAD_CHARS = 48 * 1024 * 1024
/** Temp files are dot-prefixed, so no valid app path can address them. */
const TEMP_PREFIX = '.polo-tmp-'
const TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000
/** Win32 resolves these names to devices and drops trailing dots/spaces, so they cannot address a file. */
const WIN32_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const READ_ONLY_NOFOLLOW = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)

export class AppSdkStorageError extends Error {
  constructor(readonly code: PoloErrorCode, detail: string) {
    super(`${code}: ${detail}`)
    this.name = 'AppSdkStorageError'
  }
}
export interface StorageStats { size: number; mtimeMs: number; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }
export interface StorageDirent { name: string; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }
export interface StorageHandle { readFile(): Promise<Uint8Array>; writeFile(data: Uint8Array): Promise<void>; sync(): Promise<void>; close(): Promise<void> }
/** The `node:fs/promises` surface this module uses; injectable for tests. */
export interface StorageIo {
  lstat(path: string): Promise<StorageStats>
  mkdir(path: string, options: { recursive?: boolean; mode?: number }): Promise<unknown>
  readdir(path: string, options: { withFileTypes: true }): Promise<StorageDirent[]>
  open(path: string, flags: string | number, mode?: number): Promise<StorageHandle>
  rename(from: string, to: string): Promise<void>
  unlink(path: string): Promise<void>
  rm(path: string, options: { recursive: true; force: false; maxRetries?: number; retryDelay?: number }): Promise<void>
  realpath(path: string): Promise<string>
}
export interface AppSdkStorageOptions {
  root: string
  limits?: Partial<{ maxWriteBytes: number; maxTotalBytes: number; maxPayloadChars: number }>
  /** Defaults to `process.platform`; only `win32` adds the reserved-name rule. */
  platform?: string
  /** Test seam; defaults to `node:fs/promises`. */
  io?: Partial<StorageIo>
  now?: () => number
}

const errno = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}
const modifiedAt = (stats: StorageStats): number => Number.isFinite(stats.mtimeMs) ? Math.floor(stats.mtimeMs) : 0

/** Detects supported image MIME types strictly from magic bytes (never from file extensions). */
export function detectImageMimeType(bytes: Uint8Array): StorageBinaryMimeType | undefined {
  if (bytes.byteLength >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png'
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (bytes.byteLength >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return 'image/gif'
  }
  if (bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp'
  }
  if (bytes.byteLength >= 4) {
    const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, Math.min(bytes.byteLength, 512)))
      .replace(/^\ufeff/, '')
      .trimStart()
    if (/^<svg[\s>]/i.test(head) || (/^<\?xml\b/i.test(head) && /<svg[\s>]/i.test(head))) {
      return 'image/svg+xml'
    }
  }
  return undefined
}

export class AppSdkStorage {
  private readonly maxWriteBytes: number
  private readonly maxTotalBytes: number
  private readonly maxPayloadChars: number
  private readonly io: StorageIo
  private readonly win32: boolean
  private readonly now: () => number
  /** Serializes mutations so the quota check and the write of one call are not interleaved with another. */
  private tail: Promise<unknown> = Promise.resolve()
  private cache: { key: unknown; info: StorageInfo } | undefined

  constructor(private readonly options: { root: string } & AppSdkStorageOptions) {
    this.maxWriteBytes = options.limits?.maxWriteBytes ?? STORAGE_MAX_WRITE_BYTES
    this.maxTotalBytes = options.limits?.maxTotalBytes ?? STORAGE_MAX_TOTAL_BYTES
    this.maxPayloadChars = options.limits?.maxPayloadChars ?? STORAGE_MAX_PAYLOAD_CHARS
    this.win32 = (options.platform ?? process.platform) === 'win32'
    this.now = options.now ?? Date.now
    this.io = { ...nodeFs, ...options.io } as StorageIo
  }

  private fail(code: PoloErrorCode, detail: string, path?: string): never {
    throw new AppSdkStorageError(code, `${detail}${path === undefined ? '' : ` [${path}]`}`)
  }
  /** Maps a filesystem failure without echoing its message (it contains absolute paths). */
  private fsError(error: unknown, mutation: boolean, path?: string): never {
    const code = errno(error)
    // A path that vanished is "not found" for a mutation too; a file in the middle of a write path is invalid.
    if (code === 'ENOENT' || code === 'ENOTDIR' && !mutation) this.fail('storage_not_found', code!, path)
    if (code === 'ENOSPC' || code === 'EDQUOT') this.fail('storage_limit_exceeded', code!, path)
    if (code === 'ENOTDIR' || code === 'EISDIR' || code === 'ELOOP') this.fail('storage_path_invalid', code!, path)
    this.fail('storage_io_failed', code ?? 'UNKNOWN', path)
  }
  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.tail.catch(() => {}).then(operation)
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  /** Authoritative syntax check; the SDK and preload already rejected these shapes. */
  private segments(path: string, allowRoot: boolean): string[] {
    if (!(allowRoot ? validStorageListingPath(path) : validStoragePath(path))) this.fail('storage_path_invalid', 'not a valid sandbox path')
    if (path === '') return []
    const segments = path.split('/')
    if (this.win32 && segments.some(segment => WIN32_RESERVED.test(segment) || /[. ]$/.test(segment))) {
      this.fail('storage_path_invalid', 'segment is reserved on Windows', path)
    }
    return segments
  }

  /** Resolves the root before every operation: it may have been removed (or replaced) since the last one. */
  private async root(): Promise<string> {
    try {
      await this.io.mkdir(this.options.root, { recursive: true, mode: 0o700 })
      // Ancestors may be symlinks (that is the platform's business), but the sandbox itself must be a real directory.
      const stats = await this.io.lstat(this.options.root)
      if (stats.isSymbolicLink() || !stats.isDirectory()) this.fail('storage_unavailable', 'sandbox root is not a directory')
      return await this.io.realpath(this.options.root)
    } catch (error) {
      if (error instanceof AppSdkStorageError) throw error
      return this.fail('storage_unavailable', errno(error) ?? 'UNKNOWN')
    }
  }

  /**
   * Resolves an app-relative path to a physical path under the real root. A
   * non-directory in the middle of the path, or a missing component, is
   * "not found"; only a write may create the missing directory chain.
   */
  private async locate(path: string, options: { allowRoot: boolean; create?: boolean }): Promise<{ target: string; parent: string; stats: StorageStats | undefined }> {
    const segments = this.segments(path, options.allowRoot)
    const create = options.create === true
    let current = await this.root()
    let stats: StorageStats = await this.io.lstat(current).catch(() => this.fail('storage_unavailable', 'sandbox root is unreadable'))
    for (const [index, segment] of segments.entries()) {
      const last = index === segments.length - 1
      if (!stats.isDirectory()) {
        if (create) this.fail('storage_path_invalid', 'a file occupies the parent path', path)
        this.fail('storage_not_found', 'ENOTDIR', path)
      }
      const parent = current
      current = join(current, segment)
      try { stats = await this.io.lstat(current) } catch (error) {
        if (errno(error) !== 'ENOENT') this.fsError(error, create, path)
        if (!create) this.fail('storage_not_found', 'ENOENT', path)
        if (last) return { target: current, parent, stats: undefined }
        try { await this.io.mkdir(current, { mode: 0o700 }) } catch (mkdirError) { if (errno(mkdirError) !== 'EEXIST') this.fsError(mkdirError, true, path) }
        stats = await this.io.lstat(current).catch(mkdirError => this.fsError(mkdirError, true, path))
        continue
      }
      if (stats.isSymbolicLink()) this.fail('storage_path_invalid', 'symlinks are not sandbox paths', path)
    }
    return { target: current, parent: segments.length ? join(current, '..') : current, stats }
  }

  /** Sum of file sizes and file count under the root. Dot entries and symlinks are not App data. */
  private async usage(): Promise<{ usedBytes: number; fileCount: number }> {
    let usedBytes = 0, fileCount = 0
    const stale: string[] = []
    const walk = async (dir: string): Promise<void> => {
      let entries: StorageDirent[]
      try { entries = await this.io.readdir(dir, { withFileTypes: true }) } catch (error) { return this.fsError(error, false) }
      for (const entry of entries) {
        const child = join(dir, entry.name)
        if (entry.name.startsWith('.')) {
          // A crash can strand a temp file; it is invisible to the App and swept here once it is old.
          if (entry.name.startsWith(TEMP_PREFIX) && this.now() - await this.io.lstat(child).then(modifiedAt, () => this.now()) > TEMP_MAX_AGE_MS) stale.push(child)
          continue
        }
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) await walk(child)
        else if (entry.isFile()) { usedBytes += (await this.io.lstat(child)).size; fileCount++ }
      }
    }
    await walk(await this.root())
    for (const file of stale) await this.io.unlink(file).catch(() => {})
    return { usedBytes, fileCount }
  }

  /** `cacheKey` is the bridge's document generation: a cached total is reused only within it. */
  async info(cacheKey?: unknown): Promise<StorageInfo> {
    if (cacheKey !== undefined && this.cache?.key === cacheKey) return this.cache.info
    const { usedBytes, fileCount } = await this.usage()
    const info: StorageInfo = { usedBytes, fileCount, limits: { maxWriteBytes: this.maxWriteBytes, maxTotalBytes: this.maxTotalBytes } }
    if (cacheKey !== undefined) this.cache = { key: cacheKey, info }
    return info
  }

  async list(path: string): Promise<StorageList> {
    const { target, stats } = await this.locate(path, { allowRoot: true })
    // Only `write` can return without stats; a path that is not a directory cannot be listed.
    if (!stats?.isDirectory()) this.fail('storage_not_found', 'ENOTDIR', path)
    let entries: StorageDirent[]
    try { entries = await this.io.readdir(target, { withFileTypes: true }) } catch (error) { return this.fsError(error, false, path) }
    const list: StorageEntry[] = []
    for (const entry of entries) {
      // Dot entries (including temp files) and symlinks are not addressable, so they are not listed.
      if (entry.name.startsWith('.') || entry.isSymbolicLink() || !(entry.isFile() || entry.isDirectory())) continue
      const stats = await this.io.lstat(join(target, entry.name)).catch(error => this.fsError(error, false, path))
      list.push({ path: entry.name, kind: stats.isDirectory() ? 'dir' : 'file', bytes: stats.isDirectory() ? 0 : stats.size, modifiedAt: modifiedAt(stats) })
    }
    return { entries: list.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) }
  }

  async read(path: string): Promise<StorageRead> {
    const { target, stats } = await this.locate(path, { allowRoot: false })
    // Only `write` can return without stats; anything that is not a regular file reads as missing.
    if (!stats?.isFile()) this.fail('storage_not_found', stats?.isDirectory() ? 'EISDIR' : 'ENOENT', path)
    if (stats.size > this.maxWriteBytes) this.fail('storage_too_large', 'file exceeds the read limit', path)
    let bytes: Uint8Array
    try {
      const handle = await this.io.open(target, READ_ONLY_NOFOLLOW)
      try { bytes = await handle.readFile() } finally { await handle.close() }
    } catch (error) { return this.fsError(error, false, path) }
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) } catch { return this.fail('storage_io_failed', 'NOT_UTF8', path) }
    // A byte-order mark written by an external editor is not part of the text.
    return { text: text.charAt(0) === '\ufeff' ? text.slice(1) : text, modifiedAt: modifiedAt(stats), bytes: bytes.byteLength }
  }

  /** Reads raw file bytes under the sandbox with full path/symlink protection and magic-bytes MIME detection. */
  async readRawBytes(
    path: string,
    maxBytes = this.maxWriteBytes,
  ): Promise<{ data: Uint8Array; mimeType?: StorageBinaryMimeType; modifiedAt: number; bytes: number }> {
    const { target, stats } = await this.locate(path, { allowRoot: false })
    if (!stats?.isFile()) this.fail('storage_not_found', stats?.isDirectory() ? 'EISDIR' : 'ENOENT', path)
    const effectiveLimit = Math.min(maxBytes, this.maxWriteBytes)
    if (stats.size > effectiveLimit) this.fail('storage_too_large', 'file exceeds the binary read limit', path)
    let data: Uint8Array
    try {
      const handle = await this.io.open(target, READ_ONLY_NOFOLLOW)
      try { data = await handle.readFile() } finally { await handle.close() }
    } catch (error) { return this.fsError(error, false, path) }
    if (data.byteLength > effectiveLimit) this.fail('storage_too_large', 'file exceeds the binary read limit', path)
    const mimeType = detectImageMimeType(data)
    return { data, ...(mimeType ? { mimeType } : {}), modifiedAt: modifiedAt(stats), bytes: data.byteLength }
  }

  /** Reads binary file bytes as base64 (capped at 8 MiB by default) with magic-bytes MIME detection. */
  async readBytes(path: string, options?: { maxBytes?: number }): Promise<StorageReadBytes> {
    const { data, mimeType, modifiedAt: mtime, bytes } = await this.readRawBytes(path, options?.maxBytes ?? STORAGE_BINARY_MAX_BYTES)
    const base64 = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64')
    return { base64, ...(mimeType ? { mimeType } : {}), modifiedAt: mtime, bytes }
  }

  /** Atomically writes binary bytes into the sandbox (symlink-safe, counted against sandbox quota). */
  async writeBytes(
    path: unknown,
    bytes: Uint8Array,
    options?: { maxBytes?: number; requireImageMagic?: boolean; expectedMimeType?: StorageBinaryMimeType },
  ): Promise<StorageWriteResult> {
    if (typeof path !== 'string' || !validStoragePath(path)) this.fail('storage_path_invalid', 'not a valid sandbox path')
    if (!(bytes instanceof Uint8Array)) this.fail('invalid_request', 'bytes must be a Uint8Array', path)
    const effectiveLimit = Math.min(options?.maxBytes ?? STORAGE_BINARY_MAX_BYTES, this.maxWriteBytes)
    if (bytes.byteLength > effectiveLimit) this.fail('storage_too_large', `write exceeds ${effectiveLimit} bytes`, path)
    if (options?.requireImageMagic) {
      const detected = detectImageMimeType(bytes)
      if (!detected) this.fail('invalid_request', 'binary payload must match an allowed image signature', path)
      if (options.expectedMimeType !== undefined) {
        const normalizedExpected = options.expectedMimeType === 'image/jpg' ? 'image/jpeg' : options.expectedMimeType
        if (detected !== normalizedExpected) {
          this.fail('invalid_request', 'declared mimeType does not match image magic bytes', path)
        }
      }
    }
    const copy = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return this.exclusive(() => this.commit(path, copy))
  }

  async write(path: unknown, content: unknown): Promise<StorageWriteResult> {
    if (typeof path !== 'string' || !validStoragePath(path)) this.fail('storage_path_invalid', 'not a valid sandbox path')
    if (typeof content !== 'string' || !validStorageWriteInput({ path, content })) this.fail('invalid_request', 'content must be a UTF-8 string', path)
    // Cheapest guard first: a string this long is over the limit whatever its bytes are.
    if (content.length > this.maxPayloadChars) this.fail('storage_too_large', 'payload exceeds the write limit', path)
    const bytes = Buffer.byteLength(content, 'utf8')
    if (bytes > this.maxWriteBytes) this.fail('storage_too_large', `write exceeds ${this.maxWriteBytes} bytes`, path)
    return this.exclusive(() => this.commit(path, Buffer.from(content, 'utf8')))
  }

  private async commit(path: string, bytes: Buffer): Promise<StorageWriteResult> {
    const { target, parent, stats } = await this.locate(path, { allowRoot: false, create: true })
    if (stats && !stats.isFile()) this.fail('storage_path_invalid', 'target is a directory', path)
    const { usedBytes } = await this.usage()
    // The quota is recomputed on every write; the replaced file's old size does not count twice.
    if (usedBytes - (stats?.size ?? 0) + bytes.byteLength > this.maxTotalBytes) this.fail('storage_limit_exceeded', `sandbox exceeds ${this.maxTotalBytes} bytes`, path)
    // Same-directory temp file: exclusive create, flushed, then an atomic rename over the target.
    const temp = join(parent, `${TEMP_PREFIX}${randomUUID()}`)
    try {
      const handle = await this.io.open(temp, 'wx', 0o600)
      try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
      await this.io.rename(temp, target)
    } catch (error) {
      await this.io.unlink(temp).catch(() => {})
      return this.fsError(error, true, path)
    }
    this.cache = undefined
    const written = await this.io.lstat(target).catch(() => undefined)
    return { path, bytes: bytes.byteLength, modifiedAt: written ? modifiedAt(written) : Math.floor(this.now()) }
  }

  async remove(path: string): Promise<{ path: string }> {
    const { target } = await this.locate(path, { allowRoot: false })
    return this.exclusive(async () => {
      // `rm` never follows a symlink, and the sandbox root itself is not an addressable path.
      try { await this.io.rm(target, { recursive: true, force: false, maxRetries: 2, retryDelay: 20 }) } catch (error) { return this.fsError(error, true, path) }
      this.cache = undefined
      return { path }
    })
  }

  /** Verifies the path, then hands the physical path to the desktop file manager. */
  async reveal(path: string, showItem: (absolutePath: string) => void): Promise<{ path: string }> {
    const { target } = await this.locate(path, { allowRoot: false })
    showItem(target)
    return { path }
  }
}
