/**
 * POO-450 (U1): local version history for the right-sidebar file editor.
 *
 * Layout (content-addressed, deduped by blob):
 *   `{CONFIG_DIR}/file-history/<sha(realPath)[0:2]>/<sha(realPath)>/`
 *     ├─ `index.json`   `{ version: 1, entries: FileHistoryEntryInternal[], currentId }`
 *     └─ `blobs/<sha256(content)>`
 *
 * Durability rules (POO-450 plan mechanism 4): every mutation runs under
 * `withCrossProcessFileLockSync` on a single transaction lock, writes the
 * index with `atomicWriteFileSync(…, 0o600)` and never leaves a stale blob
 * behind (prune removes unreferenced blobs only after the new index is on
 * disk). A corrupt index reads as an EMPTY set — the failure direction is
 * 「no history shown」, never a wrong entry — and reads never write back.
 *
 * Retention (plan §接口约定 F): keep the latest 50 entries per file; outside
 * a 30-day window keep only the latest 10; per-file blob total stays under
 * FILE_HISTORY_LIMITS.totalBytes (prune oldest-first, never the newest);
 * files larger than largeFileBytes keep only their initial snapshot.
 */

import { createHash } from 'crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync } from 'fs'
import { join } from 'path'
import { CONFIG_DIR } from '@polo-ai/shared/config'
import { atomicWriteFileSync, withCrossProcessFileLockSync } from '@polo-ai/shared/utils'
import type { FileEditOrigin, FileEditReason, FileHistoryEntry } from '@polo-ai/shared/protocol'

export const FILE_HISTORY_LIMITS = {
  /** Keep the newest N entries per file. */
  maxEntries: 50,
  /** Entries older than this keep only the newest keepOutsideWindow entries. */
  windowMs: 30 * 24 * 60 * 60 * 1000,
  keepOutsideWindow: 10,
  /** Per-file total blob budget; prune drops oldest referenced blobs beyond it. */
  totalBytes: 200 * 1024 * 1024,
  /** Files above this size keep only their initial snapshot. */
  largeFileBytes: 25 * 1024 * 1024,
  /** Read cap for `read(id)` — bigger blobs exist but are not served as text. */
  readCapBytes: 10 * 1024 * 1024,
} as const

/**
 * POO-450 review P3: the GLOBAL budget. The per-file caps left the store
 * root itself unbounded (10k files × 200MB each is still unbounded); the
 * oldest-touched files are shrunk to their newest snapshot until the root
 * is back under `totalBytes`. Checked at most once per `checkIntervalMs`
 * (a full walk is O(files), never on the write hot path more than that).
 */
export const FILE_HISTORY_GLOBAL_LIMITS = {
  totalBytes: 1024 * 1024 * 1024,
  checkIntervalMs: 60 * 60 * 1000,
} as const

let lastGlobalPruneAt = 0

function globalHistoryTotals(): Array<{ dir: string; totalBytes: number; lastSavedAt: number }> {
  const totals: Array<{ dir: string; totalBytes: number; lastSavedAt: number }> = []
  let shards: string[]
  try {
    shards = readdirSync(HISTORY_ROOT)
  } catch {
    return totals
  }
  for (const shard of shards) {
    let dirs: string[]
    try {
      dirs = readdirSync(join(HISTORY_ROOT, shard))
    } catch {
      continue
    }
    for (const name of dirs) {
      const dir = join(HISTORY_ROOT, shard, name)
      const index = readIndex(dir)
      if (index.entries.length === 0) continue
      totals.push({
        dir,
        totalBytes: index.entries.reduce((sum, e) => sum + e.sizeBytes, 0),
        lastSavedAt: index.entries[index.entries.length - 1]!.savedAt,
      })
    }
  }
  return totals
}

/**
 * POO-450 review P3: the global prune — oldest-touched file histories are
 * reduced to their NEWEST snapshot only (the change-before-first-write and
 * the current bytes are what restore needs least-badly), until the whole
 * store is back under the cap. Best-effort and throttled; `options` lets
 * tests force a run with a tiny cap.
 */
export function pruneFileHistoryGlobalIfDue(
  now = Date.now(),
  options: { force?: boolean; capBytes?: number } = {},
): boolean {
  if (!options.force && now - lastGlobalPruneAt < FILE_HISTORY_GLOBAL_LIMITS.checkIntervalMs) return false
  lastGlobalPruneAt = now
  const cap = options.capBytes ?? FILE_HISTORY_GLOBAL_LIMITS.totalBytes
  try {
    const totals = globalHistoryTotals()
    let total = totals.reduce((sum, t) => sum + t.totalBytes, 0)
    if (total <= cap) return true
    const victims = [...totals].filter((t) => t.totalBytes > 0).sort((a, b) => a.lastSavedAt - b.lastSavedAt)
    for (const victim of victims) {
      if (total <= cap) break
      withCrossProcessFileLockSync(LOCK_DIR, () => {
        const index = readIndex(victim.dir)
        if (index.entries.length <= 1) return
        const newest = index.entries[index.entries.length - 1]!
        const next: FileHistoryIndex = { version: INDEX_VERSION, entries: [newest], currentId: newest.id }
        total -= index.entries.reduce((sum, e) => sum + e.sizeBytes, 0) - newest.sizeBytes
        writeIndex(victim.dir, next)
        pruneUnreferencedBlobs(victim.dir, next)
      })
    }
    return true
  } catch {
    // The budget is best-effort — never fail a history write for it.
    return false
  }
}

const HISTORY_ROOT = join(CONFIG_DIR, 'file-history')
const LOCK_DIR = join(HISTORY_ROOT, '.transaction.lock')
const INDEX_VERSION = 1

interface FileHistoryEntryInternal extends FileHistoryEntry {
  blob: string
}

interface FileHistoryIndex {
  version: number
  entries: FileHistoryEntryInternal[]
  currentId: string | null
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function fileDir(realPath: string): string {
  const key = sha256Hex(realPath)
  return join(HISTORY_ROOT, key.slice(0, 2), key)
}

function blobPath(dir: string, blob: string): string {
  return join(dir, 'blobs', blob)
}

function emptyIndex(): FileHistoryIndex {
  return { version: INDEX_VERSION, entries: [], currentId: null }
}

function isValidEntry(value: unknown): value is FileHistoryEntryInternal {
  if (typeof value !== 'object' || value === null) return false
  const e = value as Record<string, unknown>
  return (
    typeof e.id === 'string' && e.id.length > 0 &&
    typeof e.savedAt === 'number' && Number.isFinite(e.savedAt) &&
    typeof e.reason === 'string' &&
    typeof e.sizeBytes === 'number' && Number.isFinite(e.sizeBytes) &&
    typeof e.blob === 'string' && /^[0-9a-f]{64}$/.test(e.blob)
  )
}

/** Any read failure (missing / non-JSON / wrong shape) is an EMPTY set. */
function readIndex(dir: string): FileHistoryIndex {
  try {
    const raw = readFileSync(join(dir, 'index.json'), 'utf-8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return emptyIndex()
    const candidate = parsed as Record<string, unknown>
    if (candidate.version !== INDEX_VERSION || !Array.isArray(candidate.entries)) return emptyIndex()
    const entries = candidate.entries.filter(isValidEntry)
    const currentId = typeof candidate.currentId === 'string' ? candidate.currentId : null
    return { version: INDEX_VERSION, entries, currentId: entries.some((e) => e.id === currentId) ? currentId : null }
  } catch {
    return emptyIndex()
  }
}

function writeIndex(dir: string, index: FileHistoryIndex): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  atomicWriteFileSync(join(dir, 'index.json'), JSON.stringify(index), 0o600)
}

/** Entries the retention policy keeps, oldest-first input, newest always kept. */
export function applyRetention(entries: FileHistoryEntryInternal[], nowMs: number): FileHistoryEntryInternal[] {
  const ordered = [...entries].sort((a, b) => a.savedAt - b.savedAt)
  // Keep the newest maxEntries.
  let kept = ordered.slice(-FILE_HISTORY_LIMITS.maxEntries)
  // Outside the window keep only the newest keepOutsideWindow.
  const cutoff = nowMs - FILE_HISTORY_LIMITS.windowMs
  const inWindow = kept.filter((e) => e.savedAt >= cutoff)
  const outside = kept.filter((e) => e.savedAt < cutoff)
  if (outside.length > FILE_HISTORY_LIMITS.keepOutsideWindow) {
    kept = [...outside.slice(-FILE_HISTORY_LIMITS.keepOutsideWindow), ...inWindow]
  }
  // Total blob budget: drop oldest (referenced) blobs beyond it, newest always kept.
  const sizes = kept.map((e) => e.sizeBytes)
  let total = sizes.reduce((sum, n) => sum + n, 0)
  while (kept.length > 1 && total > FILE_HISTORY_LIMITS.totalBytes) {
    total -= kept[0].sizeBytes
    kept = kept.slice(1)
  }
  return kept
}

export interface RecordFileHistoryInput {
  realPath: string
  content: Buffer
  reason: FileEditReason
  /** POO-450 review P3: the caller marks the file's FIRST snapshot (the
   * write pipeline checks the index before the pre-change snapshot). */
  initial?: boolean
  savedAt?: number
  origin?: FileEditOrigin
  toolUseId?: string
}

export interface RecordFileHistoryResult {
  id: string | null
  blob: string
  /** True when an identical newest blob already existed and no entry was added. */
  deduped: boolean
}

/**
 * Record one snapshot. Returns the existing newest entry's id when the blob
 * already matches (the pipeline's "pre-change snapshot" call dedupes this
 * way). Files above `largeFileBytes` keep only their initial snapshot —
 * further records return `id: null` (the blob is NOT written).
 */
export function recordFileHistory(input: RecordFileHistoryInput): RecordFileHistoryResult {
  const dir = fileDir(input.realPath)
  const blob = sha256Hex(input.content)
  const sizeBytes = input.content.byteLength
  const run = (): RecordFileHistoryResult => {
    const index = readIndex(dir)
    const newest = index.entries[index.entries.length - 1]
    if (newest && newest.blob === blob) {
      return { id: newest.id, blob, deduped: true }
    }
    const isInitial = index.entries.length === 0
    if (sizeBytes > FILE_HISTORY_LIMITS.largeFileBytes && !isInitial) {
      return { id: null, blob, deduped: false }
    }
    const savedAt = input.savedAt ?? Date.now()
    const id = `${savedAt.toString(36)}-${blob.slice(0, 12)}`
    const entry: FileHistoryEntryInternal = {
      id, savedAt, blob, sizeBytes, reason: input.reason,
      ...(input.initial ? { initial: true } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.toolUseId ? { toolUseId: input.toolUseId } : {}),
    }
    if (!existsSync(blobPath(dir, blob))) {
      mkdirSync(join(dir, 'blobs'), { recursive: true, mode: 0o700 })
      atomicWriteFileSync(blobPath(dir, blob), input.content, 0o600)
    }
    // The new entry is the latest — retention never drops the newest.
    const entries = applyRetention([...index.entries, entry], savedAt)
    const next: FileHistoryIndex = { version: INDEX_VERSION, entries, currentId: entry.id }
    writeIndex(dir, next)
    pruneUnreferencedBlobs(dir, next)
    return { id: entry.id, blob, deduped: false }
  }
  const result = withCrossProcessFileLockSync(LOCK_DIR, run)
  // POO-450 review P3: the GLOBAL budget check rides after the per-file
  // write (throttled to once/hour; runs OUTSIDE this file's transaction
  // lock so it can take the lock per victim).
  pruneFileHistoryGlobalIfDue()
  return result
}

export interface FileHistoryListResult {
  entries: FileHistoryEntry[]
  currentId: string | null
}

export function listFileHistory(realPath: string): FileHistoryListResult {
  const dir = fileDir(realPath)
  const index = readIndex(dir)
  return {
    entries: index.entries.map(({ blob: _blob, ...rest }) => rest),
    currentId: index.currentId,
  }
}

export function latestFileHistoryBlob(realPath: string): string | null {
  const index = readIndex(fileDir(realPath))
  const newest = index.entries[index.entries.length - 1]
  return newest ? newest.blob : null
}

export interface ReadFileHistoryResult {
  entry: FileHistoryEntry
  content: Buffer | null
  /** Set when the blob exists but cannot be served as text. */
  notServedReason?: 'too-large' | 'not-utf8'
  truncatedRecord?: boolean
}

export function readFileHistory(realPath: string, id: string): ReadFileHistoryResult | null {
  const dir = fileDir(realPath)
  const index = readIndex(dir)
  const entry = index.entries.find((e) => e.id === id)
  if (!entry) return null
  const { blob: _blob, ...rest } = entry
  const path = blobPath(dir, entry.blob)
  if (!existsSync(path)) return null
  if (entry.sizeBytes > FILE_HISTORY_LIMITS.readCapBytes) {
    return { entry: rest, content: null, notServedReason: 'too-large' }
  }
  const content = readFileSync(path)
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(content)
  } catch {
    return { entry: rest, content: null, notServedReason: 'not-utf8' }
  }
  return { entry: rest, content }
}

/** Delete unreferenced blobs; runs inside the caller's lock or on a fresh index. */
function pruneUnreferencedBlobs(dir: string, index: FileHistoryIndex): void {
  const blobsDir = join(dir, 'blobs')
  if (!existsSync(blobsDir)) return
  const referenced = new Set(index.entries.map((e) => e.blob))
  let names: string[]
  try {
    names = readdirSync(blobsDir)
  } catch {
    return
  }
  for (const name of names) {
    if (!/^[0-9a-f]{64}$/.test(name) || referenced.has(name)) continue
    try {
      unlinkSync(join(blobsDir, name))
    } catch {
      // best-effort; the next prune retries
    }
  }
}

/** Apply the retention policy now and drop orphaned blobs. */
export function pruneFileHistory(realPath: string): FileHistoryListResult {
  const dir = fileDir(realPath)
  const run = (): FileHistoryListResult => {
    const index = readIndex(dir)
    const entries = applyRetention(index.entries, Date.now())
    const currentId = entries.some((e) => e.id === index.currentId) ? index.currentId : (entries[entries.length - 1]?.id ?? null)
    const next: FileHistoryIndex = { version: INDEX_VERSION, entries, currentId }
    if (entries.length !== index.entries.length || currentId !== index.currentId) {
      writeIndex(dir, next)
    }
    pruneUnreferencedBlobs(dir, next)
    return { entries: entries.map(({ blob: _blob, ...rest }) => rest), currentId: next.currentId }
  }
  return withCrossProcessFileLockSync(LOCK_DIR, run)
}

/** Remove the whole per-file history directory (used by tests). */
export function resetFileHistoryForTests(realPath: string): void {
  const dir = fileDir(realPath)
  try {
    statSync(dir)
  } catch {
    return
  }
  withCrossProcessFileLockSync(LOCK_DIR, () => {
    rmSync(dir, { recursive: true, force: true })
  })
}

export const __testHooks = { fileDir, readIndex, HISTORY_ROOT }
