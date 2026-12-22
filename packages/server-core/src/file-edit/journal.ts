/**
 * POO-450 (U5): the pending-upload journal — project-file writes that have
 * not reached the cloud yet, persisted so a crash or a closed window never
 * silently drops them.
 *
 * File: `{CONFIG_DIR}/file-edit/pending-uploads.json`, shape
 * `{ version: 1, entries: PendingUpload[] }`. Every mutation runs under
 * `withCrossProcessFileLockSync` and lands via `atomicWriteFileSync(…, 0o600)`;
 * a corrupt file reads as empty (the failure direction is 「upload again when
 * the renderer next syncs」, never a wrong asset id).
 */

import { readFileSync } from 'fs'
import { join } from 'path'
import { CONFIG_DIR } from '@polo-ai/shared/config'
import { atomicWriteFileSync, withCrossProcessFileLockSync } from '@polo-ai/shared/utils'

const JOURNAL_PATH = join(CONFIG_DIR, 'file-edit', 'pending-uploads.json')
const LOCK_DIR = join(CONFIG_DIR, 'file-edit', '.pending-uploads.lock')
const VERSION = 1

export const PENDING_UPLOAD_LIMITS = {
  maxEntries: 200,
  maxAttemptsBeforeSlowRetry: 5,
} as const

export interface PendingUpload {
  id: string
  realPath: string
  productSpaceId: string
  projectId: string
  assetId: string
  /** The revision the editor last saw; absent = publish resolves it (P1-6). */
  expectedRevision?: number
  /**
   * Review R3 #2: the sha256 of the bytes the change was applied ON TOP OF —
   * the no-CAS publish validates the server's CURRENT checksum against it
   * (mismatch → conflict, three-option). Rides the entry so a journal-wide
   * flush can re-validate without inventing knowledge it never had.
   */
  baselineChecksumSha256?: string
  /**
   * POO-450 review P1-7: the workspace the entry was queued under — the
   * journal-wide flush builds the publish ctx from THIS so the upload can
   * resolve its workspace (a null-workspace ctx refused every entry).
   */
  workspaceId?: string
  name: string
  mime: string
  sizeBytes: number
  checksumSha256: string
  reason: 'self-save' | 'ai-edit' | 'undo' | 'restore' | 'merge' | 'revert'
  queuedAt: number
  attempts: number
  lastError?: string
}

interface JournalFile {
  version: number
  entries: PendingUpload[]
}

function emptyJournal(): JournalFile {
  return { version: VERSION, entries: [] }
}

function isValidEntry(value: unknown): value is PendingUpload {
  if (typeof value !== 'object' || value === null) return false
  const e = value as Record<string, unknown>
  return (
    typeof e.id === 'string' && e.id.length > 0 &&
    typeof e.realPath === 'string' && e.realPath.length > 0 &&
    typeof e.productSpaceId === 'string' && typeof e.projectId === 'string' &&
    typeof e.assetId === 'string' && e.assetId.length > 0 &&
    (e.workspaceId === undefined || typeof e.workspaceId === 'string') &&
    (e.baselineChecksumSha256 === undefined || (typeof e.baselineChecksumSha256 === 'string' && /^[0-9a-f]{64}$/.test(e.baselineChecksumSha256))) &&
    typeof e.name === 'string' && typeof e.mime === 'string' &&
    typeof e.sizeBytes === 'number' &&
    typeof e.checksumSha256 === 'string' && /^[0-9a-f]{64}$/.test(e.checksumSha256) &&
    typeof e.reason === 'string' &&
    typeof e.queuedAt === 'number' && typeof e.attempts === 'number'
  )
}

function readJournal(): JournalFile {
  try {
    const parsed: unknown = JSON.parse(readFileSync(JOURNAL_PATH, 'utf-8'))
    if (typeof parsed !== 'object' || parsed === null) return emptyJournal()
    const candidate = parsed as Record<string, unknown>
    if (candidate.version !== VERSION || !Array.isArray(candidate.entries)) return emptyJournal()
    return { version: VERSION, entries: candidate.entries.filter(isValidEntry) }
  } catch {
    return emptyJournal()
  }
}

function writeJournal(journal: JournalFile): void {
  atomicWriteFileSync(JOURNAL_PATH, JSON.stringify(journal, null, 1), 0o600)
}

export function listPendingUploads(): PendingUpload[] {
  return readJournal().entries
}

/** Upsert by (realPath, assetId): a newer write replaces the queued one. */
export function enqueuePendingUpload(entry: Omit<PendingUpload, 'id' | 'queuedAt' | 'attempts'>): PendingUpload {
  const run = (): PendingUpload => {
    const journal = readJournal()
    const existing = journal.entries.findIndex((e) => e.realPath === entry.realPath && e.assetId === entry.assetId)
    const stored: PendingUpload = existing >= 0
      ? { ...journal.entries[existing], ...entry, id: journal.entries[existing].id, queuedAt: journal.entries[existing].queuedAt, attempts: journal.entries[existing].attempts }
      : { ...entry, id: `${Date.now().toString(36)}-${entry.assetId.slice(0, 8)}`, queuedAt: Date.now(), attempts: 0 }
    if (existing >= 0) journal.entries[existing] = stored
    else journal.entries.unshift(stored)
    if (journal.entries.length > PENDING_UPLOAD_LIMITS.maxEntries) {
      journal.entries = journal.entries.slice(0, PENDING_UPLOAD_LIMITS.maxEntries)
    }
    writeJournal(journal)
    return stored
  }
  return withCrossProcessFileLockSync(LOCK_DIR, run)
}

export function markPendingUploadAttempt(id: string, lastError?: string): void {
  withCrossProcessFileLockSync(LOCK_DIR, () => {
    const journal = readJournal()
    const entry = journal.entries.find((e) => e.id === id)
    if (!entry) return
    entry.attempts += 1
    entry.lastError = lastError
    writeJournal(journal)
  })
}

export function removePendingUpload(id: string): void {
  withCrossProcessFileLockSync(LOCK_DIR, () => {
    const journal = readJournal()
    const next = journal.entries.filter((e) => e.id !== id)
    if (next.length !== journal.entries.length) {
      writeJournal({ version: VERSION, entries: next })
    }
  })
}

export function resetPendingUploadsForTests(): void {
  withCrossProcessFileLockSync(LOCK_DIR, () => {
    writeJournal(emptyJournal())
  })
}
