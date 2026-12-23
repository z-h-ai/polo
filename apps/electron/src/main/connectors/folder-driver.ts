/**
 * POO-486 U1 — the local-folder connector driver (Electron main only).
 *
 * The four folder bundles (folder-downloads / folder-desktop /
 * folder-documents / folder-custom) map onto REAL directories: the fixed
 * three re-derive their root from the OS (`getPath`) on every use, the custom
 * folder rides the user-chosen absolute path persisted on its instance row.
 *
 * Connect = ONE reachability probe (open the root + read ONE entry — the
 * smallest fs call that actually trips macOS TCC) inside a 10-second budget:
 * - macOS guards the protected folders (Downloads/Desktop/Documents) with
 *   TCC — the FIRST access puts up the system authorization dialog and the
 *   probe blocks inside it until the user answers; allowing it lets the probe
 *   succeed → connected, refusing it fails the probe with EPERM/EACCES →
 *   user_denied, leaving the dialog open runs out the budget → timeout;
 * - Windows/Linux have no TCC: a passing probe connects immediately.
 * Outcomes enumerate as user_denied | timeout | path_missing (anything that
 * is not ENOENT-family or permission-family reads path_missing — the folder
 * is not reachable where it is expected).
 *
 * Disconnect = state only (the instance row is dropped by the handler); the
 * driver never deletes a single user file.
 *
 * The read/search surface (the connector_folder_* AI tools' backend) walks
 * and reads INSIDE the connected roots only: every path is resolved
 * lexically against the roots (the session-dir containment convention —
 * `..` folding, case-insensitive prefix) and file reads re-check the REAL
 * path so a symlink planted inside the folder cannot smuggle a read outside.
 * Walks are bounded (entry budget, depth, match cap), reads are capped at
 * 50 MB and skip binary content.
 *
 * This module never imports `electron` (fake-double testability, same
 * discipline as feishu-driver): the OS path resolver is injected, and the
 * probe is injectable so the deny/timeout branches run without a real TCC
 * dialog.
 */

import { promises as fsp, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import path from 'node:path'
import { connectorInstanceKey, type ConnectionInstance, type FolderConnectorId } from '@polo-ai/shared/connectors'
import { isPathInsideDirectory } from '@polo-ai/server-core/project-context/session-dir-containment'

/** Spec U1: the authorization probe dies 10 seconds after it started. */
export const FOLDER_PROBE_TIMEOUT_MS = 10_000

/** Every way a folder connect attempt can end without 'connected'. */
export type FolderConnectOutcome =
  | { outcome: 'connected'; rootPath: string; durationMs: number }
  | { outcome: 'cancelled' }
  | { outcome: 'failed'; reason: 'user_denied' | 'timeout' | 'path_missing'; message?: string; durationMs: number }

export interface FolderConnectSession {
  /** Settles exactly once, with the terminal outcome. */
  done: Promise<FolderConnectOutcome>
  /** Idempotent; resolves the done promise with 'cancelled'. */
  cancel(): void
}

/** The OS folder resolver: system folder name → absolute root (electron `app.getPath`). */
export type SystemPathResolver = (name: 'downloads' | 'desktop' | 'documents') => string

export interface FolderDriverOptions {
  /** The OS resolver (production: `app.getPath`; tests inject temp dirs). */
  getPath?: SystemPathResolver
  /** Probe budget override for tests (production: FOLDER_PROBE_TIMEOUT_MS). */
  probeTimeoutMs?: number
  /**
   * The reachability probe itself (production: `opendir` + one entry read —
   * the smallest call that actually trips macOS TCC). Injectable so the
   * deny (EPERM) / timeout branches run without a real TCC dialog.
   */
  probe?: (rootPath: string) => Promise<void>
  now?: () => number
}

// ----------------------------------------------------------------------
// Bounds for the read/search surface (model-facing; every cap keeps a
// runaway tree or a huge file from stalling the main process or blowing
// the tool result).
// ----------------------------------------------------------------------

/** One directory listing returns at most this many entries. */
export const FOLDER_LIST_MAX_ENTRIES = 500
/** One search visits at most this many entries (files + directories). */
export const FOLDER_SEARCH_MAX_VISITED = 2_000
/** One search returns at most this many hits. */
export const FOLDER_SEARCH_MAX_HITS = 20
/** Deepest recursion of a search walk. */
export const FOLDER_SEARCH_MAX_DEPTH = 12
/** Files bigger than this are never read (spec U1: 50 MB ceiling). */
export const FOLDER_READ_MAX_BYTES = 50 * 1024 * 1024
/** Search only opens text files up to this size (content matching budget). */
export const FOLDER_SEARCH_FILE_MAX_BYTES = 1024 * 1024
/** A read result carries at most this much text (the rest is truncated with a note). */
export const FOLDER_READ_OUTPUT_MAX_CHARS = 256 * 1024
/** Snippet length of a content search hit. */
export const FOLDER_SEARCH_SNIPPET_MAX_CHARS = 300

/** Directories a search never descends into (besides dot-prefixed ones). */
const SEARCH_SKIPPED_DIR_NAMES = new Set(['node_modules'])

/** Extensions treated as binary without sniffing (fast path). */
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.heic', '.tiff', '.bmp', '.ico', '.icns', '.svgz',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.pages',
  '.numbers', '.key', '.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.dmg', '.pkg',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.iso', '.mp3', '.m4a', '.wav', '.flac', '.ogg',
  '.mp4', '.mov', '.avi', '.mkv', '.webm', '.sqlite', '.db', '.woff', '.woff2', '.ttf', '.otf',
  '.psd', '.ai', '.sketch', '.fig', '.jar', '.wasm', '.pyc', '.class', '.o', '.a',
])

/** One connected folder root: the containment anchor of every tool path. */
export interface ConnectedFolderRoot {
  connectorId: FolderConnectorId
  /** Absolute, lexically resolved root directory. */
  root: string
  /** The directory's on-disk name (provenance notes, display). */
  dirName: string
}

/** One entry of a directory listing. */
export interface FolderListEntry {
  name: string
  type: 'file' | 'directory' | 'other'
  sizeBytes?: number
  modifiedAt?: string
}

/** One search hit: where it matched and (for content matches) the line. */
export interface FolderSearchHit {
  /** Absolute path of the matched file. */
  path: string
  /** Path relative to the root the search ran in. */
  relativePath: string
  name: string
  matchKind: 'name' | 'content'
  snippet?: string
}

/**
 * The answer of ONE file read. Directories are answered by the caller via
 * `rootDirectoryStat` + `listDirectory` — readFile only ever sees files and
 * THROWS (never a variant) for a non-file path.
 */
export type FolderReadResult =
  | { kind: 'text'; path: string; content: string; sizeBytes: number; truncated: boolean }
  | { kind: 'binary'; path: string; sizeBytes: number }
  | { kind: 'too_large'; path: string; sizeBytes: number }

export class FolderConnectorDriver {
  private readonly options: FolderDriverOptions
  /** 发起白名单 (spec U1): at most ONE live connect probe per instance. */
  private readonly activeSessions = new Map<string, FolderConnectSessionImpl>()

  constructor(options: FolderDriverOptions = {}) {
    this.options = options
  }

  // ----------------------------------------------------------------------
  // Connect flow (probe)
  // ----------------------------------------------------------------------

  /**
   * Start ONE reachability probe for the scope. Throws
   * CONNECT_FOLDER_SESSION_EXISTS when a probe is already live (发起白名单),
   * FOLDER_PATH_REQUIRED when folder-custom is asked to connect without a
   * user-chosen directory.
   */
  startConnect(
    accountId: string,
    productSpaceId: string,
    connectorId: FolderConnectorId,
    chosenPath?: string,
  ): FolderConnectSession {
    const key = connectorInstanceKey(accountId, productSpaceId, connectorId)
    if (this.activeSessions.has(key)) throw new Error('CONNECT_FOLDER_SESSION_EXISTS')

    let rootPath: string
    try {
      rootPath = this.resolveRoot(connectorId, chosenPath)
    } catch (error) {
      const session = new FolderConnectSessionImpl(() => this.activeSessions.delete(key))
      session.finish({
        outcome: 'failed',
        reason: 'path_missing',
        message: error instanceof Error ? error.message : String(error),
        durationMs: 0,
      })
      return session
    }

    const session = new FolderConnectSessionImpl(() => this.activeSessions.delete(key))
    this.activeSessions.set(key, session)
    void this.runProbe(session, rootPath)
    return session
  }

  /** True while a probe is live for the scope. */
  hasActiveSession(accountId: string, productSpaceId: string, connectorId: FolderConnectorId): boolean {
    return this.activeSessions.has(connectorInstanceKey(accountId, productSpaceId, connectorId))
  }

  /** Cancel any live probe for the scope (no-op when none). */
  cancelActiveSession(accountId: string, productSpaceId: string, connectorId: FolderConnectorId): void {
    this.activeSessions.get(connectorInstanceKey(accountId, productSpaceId, connectorId))?.cancel()
  }

  /**
   * The absolute root for ONE folder bundle. Fixed ids map to the OS system
   * folders (re-derived on EVERY call — never cached); folder-custom demands
   * the user-chosen absolute directory. Throws FOLDER_PATH_UNRESOLVABLE when
   * the OS resolver has no answer.
   */
  resolveRoot(connectorId: FolderConnectorId, chosenPath?: string): string {
    if (connectorId === 'folder-custom') {
      if (typeof chosenPath !== 'string' || chosenPath.trim().length === 0) {
        throw new Error('FOLDER_PATH_REQUIRED')
      }
      return path.resolve(chosenPath.trim())
    }
    const getName = (id: FolderConnectorId): 'downloads' | 'desktop' | 'documents' | null =>
      id === 'folder-downloads' ? 'downloads'
      : id === 'folder-desktop' ? 'desktop'
      : id === 'folder-documents' ? 'documents'
      : null
    const name = getName(connectorId)
    const resolved = name && this.options.getPath ? this.options.getPath(name) : undefined
    if (typeof resolved !== 'string' || resolved.trim().length === 0) {
      throw new Error('FOLDER_PATH_UNRESOLVABLE')
    }
    return path.resolve(resolved)
  }

  /**
   * The roots of the CONNECTED folder instances of one scope, in fixed id
   * order (downloads → desktop → documents → custom). Fixed ids prefer the
   * CURRENT OS path (a moved system folder must not strand the old one) and
   * fall back to the stored row path; folder-custom ONLY ever uses the
   * stored user-chosen path. Rows without a resolvable root are skipped —
   * a connected verdict without a usable directory must not offer a tool
   * surface that then fails.
   */
  connectedRoots(instances: readonly ConnectionInstance[]): ConnectedFolderRoot[] {
    const order: FolderConnectorId[] = ['folder-downloads', 'folder-desktop', 'folder-documents', 'folder-custom']
    const roots: ConnectedFolderRoot[] = []
    for (const connectorId of order) {
      const row = instances.find(row => row.connectorId === connectorId && row.status === 'connected')
      if (!row) continue
      let root: string | null = null
      if (connectorId !== 'folder-custom') {
        try {
          root = this.resolveRoot(connectorId)
        } catch {
          root = null
        }
      }
      if (!root && typeof row.path === 'string' && row.path.length > 0) root = path.resolve(row.path)
      if (!root) continue
      roots.push({ connectorId, root, dirName: path.basename(root) || root })
    }
    return roots
  }

  // ----------------------------------------------------------------------
  // Read/search surface (the connector_folder_* tools' backend)
  // ----------------------------------------------------------------------

  /**
   * Resolve a model-supplied path against the connected roots. Absolute paths
   * must land inside ONE of the roots; a relative path resolves against the
   * FIRST connected root. The root ITSELF counts (a directory listing of the
   * connected folder is the natural first call). Null = outside every
   * connected folder (越界) — the caller answers with the containment message
   * and never touches the fs.
   */
  resolveWithinRoots(roots: readonly ConnectedFolderRoot[], rawPath: string | undefined): {
    root: ConnectedFolderRoot
    absolutePath: string
  } | null {
    if (roots.length === 0) return null
    const raw = typeof rawPath === 'string' && rawPath.trim().length > 0 ? rawPath.trim() : '.'
    const absolutePath = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(roots[0]!.root, raw)
    for (const root of roots) {
      if (isInsideOrEqual(absolutePath, root.root)) return { root, absolutePath }
    }
    return null
  }

  /**
   * The REAL path of `absolutePath` with a symlink escape re-check: a link
   * planted inside the folder that points OUTSIDE reads as 越界, never as
   * folder content. The ROOT is realpath'd too before the comparison — on
   * macOS the tmp/system prefixes themselves ride symlinks (/var →
   * /private/var), so comparing the file's real path against the lexical
   * root would wrongly reject every legitimate file. Non-symlink paths pass
   * through (already lexically contained by resolveWithinRoots).
   */
  realpathContained(absolutePath: string, root: string): string | null {
    try {
      const real = realpathSync(absolutePath)
      let rootReal: string
      try {
        rootReal = realpathSync(root)
      } catch {
        rootReal = root
      }
      return isInsideOrEqual(real, rootReal) ? real : null
    } catch {
      // Not resolvable (broken link / vanished) — the caller surfaces 路径不存在.
      return null
    }
  }

  /** List ONE directory inside a connected root (bounded, with entry metadata). */
  listDirectory(absolutePath: string): { entries: FolderListEntry[]; truncated: boolean } {
    const dirents = readdirSync(absolutePath, { withFileTypes: true })
    const truncated = dirents.length > FOLDER_LIST_MAX_ENTRIES
    const entries: FolderListEntry[] = []
    for (const dirent of dirents.slice(0, FOLDER_LIST_MAX_ENTRIES)) {
      const type = dirent.isDirectory() ? 'directory' : dirent.isFile() ? 'file' : 'other'
      const entry: FolderListEntry = { name: dirent.name, type }
      if (type === 'file') {
        try {
          const stat = statSync(path.join(absolutePath, dirent.name))
          entry.sizeBytes = stat.size
          entry.modifiedAt = stat.mtime.toISOString()
        } catch {
          // A vanished entry keeps its listing row without metadata.
        }
      }
      entries.push(entry)
    }
    return { entries, truncated }
  }

  /** Read ONE file inside a connected root (50 MB ceiling, binary skip). */
  readFile(absolutePath: string): FolderReadResult {
    const stat = statSync(absolutePath)
    if (!stat.isFile()) throw new Error('FOLDER_PATH_NOT_A_FILE')
    if (stat.size > FOLDER_READ_MAX_BYTES) {
      return { kind: 'too_large', path: absolutePath, sizeBytes: stat.size }
    }
    if (isBinaryPath(absolutePath)) {
      return { kind: 'binary', path: absolutePath, sizeBytes: stat.size }
    }
    const buffer = readFileSync(absolutePath)
    if (isBinaryBuffer(buffer)) {
      return { kind: 'binary', path: absolutePath, sizeBytes: stat.size }
    }
    const text = buffer.toString('utf-8')
    const truncated = text.length > FOLDER_READ_OUTPUT_MAX_CHARS
    return {
      kind: 'text',
      path: absolutePath,
      content: truncated ? text.slice(0, FOLDER_READ_OUTPUT_MAX_CHARS) : text,
      sizeBytes: stat.size,
      truncated,
    }
  }

  /**
   * Stat a resolved tool path with the REAL-path containment re-check:
   * returns whether it is a directory plus the REAL path to operate on
   * (symlinks resolved, escapes → ENOENT-coded throw → the human「找不到」
   * message, never a read outside the root).
   */
  rootDirectoryStat(absolutePath: string, root: string): { isDirectory: boolean; realPath: string } {
    const real = this.realpathContained(absolutePath, root)
    if (!real) throw Object.assign(new Error('folder path vanished'), { code: 'ENOENT' })
    const stat = statSync(real)
    return { isDirectory: stat.isDirectory(), realPath: real }
  }

  /** Upload pre-check for a REAL (contained) path: regular file + size. */
  uploadFileStat(realPath: string): { fileName: string; sizeBytes: number } | null {
    let stat: ReturnType<typeof statSync>
    try {
      stat = statSync(realPath)
    } catch {
      return null
    }
    if (!stat.isFile()) return null
    return { fileName: path.basename(realPath), sizeBytes: stat.size }
  }

  /**
   * Recursively search ONE subtree of a connected root: filename matches
   * (case-insensitive substring) and text-content matches (first matching
   * line). Dot-directories, node_modules and directory symlinks are skipped;
   * the walk budget, depth and hit cap bound pathological trees.
   */
  searchSubtree(root: ConnectedFolderRoot, startPath: string, query: string): FolderSearchHit[] {
    const needle = query.toLowerCase()
    const hits: FolderSearchHit[] = []
    let visited = 0

    const walk = (dir: string, depth: number): void => {
      if (hits.length >= FOLDER_SEARCH_MAX_HITS) return
      if (depth > FOLDER_SEARCH_MAX_DEPTH) return
      if (visited >= FOLDER_SEARCH_MAX_VISITED) return
      let dirents: Dirent[]
      try {
        dirents = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const dirent of dirents) {
        if (hits.length >= FOLDER_SEARCH_MAX_HITS) return
        if (visited >= FOLDER_SEARCH_MAX_VISITED) return
        visited++
        const child = path.join(dir, dirent.name)
        if (dirent.isDirectory()) {
          if (dirent.name.startsWith('.') || SEARCH_SKIPPED_DIR_NAMES.has(dirent.name)) continue
          // Never follow directory symlinks — a cycle or an escape must not
          // turn into a walk.
          if (dirent.isSymbolicLink()) continue
          walk(child, depth + 1)
          continue
        }
        if (!dirent.isFile()) continue
        const nameMatches = dirent.name.toLowerCase().includes(needle)
        if (nameMatches) {
          hits.push({
            path: child,
            relativePath: path.relative(root.root, child),
            name: dirent.name,
            matchKind: 'name',
          })
          continue
        }
        const contentHit = this.matchFileContent(child, needle)
        if (contentHit) {
          hits.push({
            path: child,
            relativePath: path.relative(root.root, child),
            name: dirent.name,
            matchKind: 'content',
            snippet: contentHit,
          })
        }
      }
    }

    walk(startPath, 0)
    return hits.slice(0, FOLDER_SEARCH_MAX_HITS)
  }

  // ----------------------------------------------------------------------
  // Internals
  // ----------------------------------------------------------------------

  private async runProbe(session: FolderConnectSessionImpl, rootPath: string): Promise<void> {
    const startedAt = this.options.now?.() ?? Date.now()
    const budgetMs = this.options.probeTimeoutMs ?? FOLDER_PROBE_TIMEOUT_MS

    // The probe itself (opendir + one entry read in production): `stat` on a
    // protected macOS folder does NOT put up the TCC dialog — the OS answers
    // it from metadata alone. OPENING the directory and reading ONE entry is
    // the smallest call that actually requests folder access, so the system
    // authorization dialog really appears: allowing it resolves, refusing it
    // rejects with EPERM/EACCES, an empty directory just reads `null`.
    const probeAttempt = (async (): Promise<void> => {
      const probe = this.options.probe ?? (async (target: string) => {
        const dir = await fsp.opendir(target)
        try {
          await dir.read()
        } finally {
          await dir.close()
        }
      })
      await probe(rootPath)
    })()

    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('folder probe timed out'), { code: 'FOLDER_PROBE_TIMEOUT' })), budgetMs)
      timer.unref?.()
    })
    session.onFinish(() => {
      if (timer) clearTimeout(timer)
    })

    try {
      await Promise.race([probeAttempt, timeout])
      if (session.finished) return
      session.finish({ outcome: 'connected', rootPath, durationMs: (this.options.now?.() ?? Date.now()) - startedAt })
    } catch (error) {
      if (session.finished) return
      const code = (error as NodeJS.ErrnoException | { code?: unknown })?.code
      if (code === 'FOLDER_PROBE_TIMEOUT') {
        session.finish({
          outcome: 'failed',
          reason: 'timeout',
          durationMs: (this.options.now?.() ?? Date.now()) - startedAt,
        })
        return
      }
      session.finish({
        outcome: 'failed',
        reason: classifyProbeFailure(error),
        message: error instanceof Error ? error.message : String(error),
        durationMs: (this.options.now?.() ?? Date.now()) - startedAt,
      })
    }
  }

  /** Content match for ONE file (name missed): text files only, ≤1 MB, first matching line. */
  private matchFileContent(filePath: string, needle: string): string | null {
    if (isBinaryPath(filePath)) return null
    let stat: ReturnType<typeof statSync>
    try {
      stat = statSync(filePath)
    } catch {
      return null
    }
    if (!stat.isFile() || stat.size === 0 || stat.size > FOLDER_SEARCH_FILE_MAX_BYTES) return null
    let text: string
    try {
      const buffer = readFileSync(filePath)
      if (isBinaryBuffer(buffer)) return null
      text = buffer.toString('utf-8')
    } catch {
      return null
    }
    for (const line of text.split(/\r?\n/)) {
      if (line.toLowerCase().includes(needle)) {
        const trimmed = line.trim()
        return trimmed.length > FOLDER_SEARCH_SNIPPET_MAX_CHARS
          ? `${trimmed.slice(0, FOLDER_SEARCH_SNIPPET_MAX_CHARS)}…`
          : (trimmed || null)
      }
    }
    return null
  }
}

/**
 * The long-running probe session: exactly one terminal outcome, cancel falls
 * back to「未连接」(the pending probe result is discarded, never applied).
 */
class FolderConnectSessionImpl {
  private _finished = false
  private finishListeners: Array<() => void> = []
  private readonly cleanup: () => void
  readonly done: Promise<FolderConnectOutcome>

  constructor(cleanup: () => void) {
    this.cleanup = cleanup
    let settle: (outcome: FolderConnectOutcome) => void = () => {}
    this.done = new Promise<FolderConnectOutcome>((resolve) => {
      settle = resolve
    })
    this.settle = settle
  }

  private settle: (outcome: FolderConnectOutcome) => void

  get finished(): boolean {
    return this._finished
  }

  onFinish(listener: () => void): () => void {
    if (this._finished) {
      listener()
      return () => {}
    }
    this.finishListeners.push(listener)
    return () => {
      this.finishListeners = this.finishListeners.filter(entry => entry !== listener)
    }
  }

  finish(outcome: FolderConnectOutcome): void {
    if (this._finished) return
    this._finished = true
    for (const listener of this.finishListeners) {
      try {
        listener()
      } catch {
        // Listeners are internal bookkeeping — never rethrow.
      }
    }
    this.finishListeners = []
    this.cleanup()
    this.settle(outcome)
  }

  cancel(): void {
    this.finish({ outcome: 'cancelled' })
  }
}

/** errno → failure enum (unknown codes read path_missing — unreachable is unreachable). */
export function classifyProbeFailure(error: unknown): 'user_denied' | 'timeout' | 'path_missing' {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'EPERM' || code === 'EACCES') return 'user_denied'
  return 'path_missing'
}

/**
 * Containment that ALLOWS the root itself (a directory listing of the
 * connected folder is the natural first call); strictly-inside is the
 * session-dir containment convention (isPathInsideDirectory).
 */
function isInsideOrEqual(candidatePath: string, root: string): boolean {
  const resolvedCandidate = path.resolve(candidatePath)
  const resolvedRoot = path.resolve(root)
  return resolvedCandidate === resolvedRoot || isPathInsideDirectory(resolvedCandidate, resolvedRoot)
}

/** Fast binary verdict by extension. */
function isBinaryPath(filePath: string): boolean {
  return BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase())
}

/** Content sniff: a NUL byte in the head marks binary content. */
function isBinaryBuffer(buffer: Buffer): boolean {
  const head = buffer.subarray(0, 8 * 1024)
  return head.includes(0)
}

/** Test/teardown helper — none needed yet; kept for parity with feishu-driver. */
export const FOLDER_DRIVER_BOUNDS = {
  listMaxEntries: FOLDER_LIST_MAX_ENTRIES,
  searchMaxVisited: FOLDER_SEARCH_MAX_VISITED,
  searchMaxHits: FOLDER_SEARCH_MAX_HITS,
  searchMaxDepth: FOLDER_SEARCH_MAX_DEPTH,
  readMaxBytes: FOLDER_READ_MAX_BYTES,
  readOutputMaxChars: FOLDER_READ_OUTPUT_MAX_CHARS,
} as const
