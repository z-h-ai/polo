/**
 * POO-467 — notification-center seen ledger (「看过的」留底).
 *
 * One JSON document per trusted account × local workspace root (the
 * `managed-skill-enablement.ts` layout):
 * `<notificationCenterRoot>/<sha256(accountId)>/<sha256(workspaceRoot)>.json`.
 *
 * The ledger records the sessions whose latest fresh event the user has
 * ALREADY seen (K4-A: seen rows stay in the panel, dimmed; K5-A: at most the
 * 20 most recently seen are kept, older ones are dropped). Entries are keyed
 * by sessionId; a session's entry is REPLACED when its newer event is seen,
 * and REMOVED when the session is deleted or archived (K-rules: the panel
 * never lists a conversation that is gone).
 *
 * Writes run under the cross-process file lock and land through the atomic
 * writer — same durability contract as the enablement store. The desktop
 * host can retarget the root via setNotificationCenterRoot; server-core falls
 * back to the shared CONFIG_DIR for headless hosts and tests.
 */

import { existsSync, mkdirSync, readFileSync } from 'fs'
import { createHash } from 'crypto'
import { dirname, join, resolve } from 'path'
import { CONFIG_DIR } from '@polo-ai/shared/config'
import {
  atomicWriteFileSync,
  withCrossProcessFileLockSync,
} from '@polo-ai/shared/utils/files'
import type { NotificationCenterItemKind } from '@polo-ai/shared/protocol'

export const NOTIFICATION_CENTER_DIRNAME = 'notification-center'

/** K5-A: how many seen rows the ledger keeps per account × workspace. */
export const SEEN_LEDGER_CAP = 20

/** Schema version of the on-disk document. Bump only for breaking changes. */
const SCHEMA_VERSION = 1

/** One seen entry — what the row showed when it was marked seen. */
export interface SeenLedgerEntry {
  sessionId: string
  kind: NotificationCenterItemKind
  summary: string
  messageId?: string
  /** When the event happened (ms epoch). */
  at: number
  /** When the user saw it (ms epoch) — the ledger's sort/trim key. */
  seenAt: number
  /** Session title at seen time (panel line 1). */
  title?: string
  /** Owning project id at seen time. */
  projectId?: string
  /**
   * POO-467 (M5 review): owning product space at seen time. The ledger file
   * is keyed by account × workspace root, which a shared root can span
   * spaces — the aggregate filters the merged rows by the reading scope.
   */
  productSpaceId?: string
}

interface SeenLedgerDocument {
  schemaVersion: number
  updatedAt: string
  entries: SeenLedgerEntry[]
}

function createEmptyDocument(): SeenLedgerDocument {
  return { schemaVersion: SCHEMA_VERSION, updatedAt: new Date(0).toISOString(), entries: [] }
}

function hashSegment(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Storage root override; the desktop host points this at its userData dir. */
let notificationCenterRootOverride: string | null = null
export function setNotificationCenterRoot(root: string | null): void {
  notificationCenterRootOverride = root
}

export function getNotificationCenterRoot(): string {
  return notificationCenterRootOverride ?? join(CONFIG_DIR, NOTIFICATION_CENTER_DIRNAME)
}

export function seenLedgerFilePath(accountId: string, workspaceRoot: string): string {
  return join(
    getNotificationCenterRoot(),
    hashSegment(accountId),
    `${hashSegment(resolve(workspaceRoot))}.json`,
  )
}

/** K5-A: keep the NEWEST `SEEN_LEDGER_CAP` entries by seenAt (ties: stable). */
function capEntries(entries: SeenLedgerEntry[]): SeenLedgerEntry[] {
  if (entries.length <= SEEN_LEDGER_CAP) return entries
  const sorted = [...entries].sort((a, b) => b.seenAt - a.seenAt)
  return sorted.slice(0, SEEN_LEDGER_CAP)
}

/** Read the raw document for a scope. Any absent/unreadable file → empty. */
export function readSeenLedgerDocument(accountId: string, workspaceRoot: string): SeenLedgerDocument {
  const filePath = seenLedgerFilePath(accountId, workspaceRoot)
  if (!existsSync(filePath)) return createEmptyDocument()
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as Partial<SeenLedgerDocument>
    if (parsed?.schemaVersion !== SCHEMA_VERSION || !Array.isArray(parsed.entries)) {
      return createEmptyDocument()
    }
    const entries = parsed.entries
      .filter((entry): entry is SeenLedgerEntry =>
        !!entry && typeof entry === 'object' && typeof entry.sessionId === 'string')
      .map(entry => ({
        ...entry,
        at: typeof entry.at === 'number' ? entry.at : 0,
        seenAt: typeof entry.seenAt === 'number' ? entry.seenAt : 0,
        summary: typeof entry.summary === 'string' ? entry.summary : '',
      }))
    return { schemaVersion: SCHEMA_VERSION, updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(), entries }
  } catch {
    return createEmptyDocument()
  }
}

/** Read the seen entries for a scope, newest seen first (same-ms ties: the
 *  NEWER event first — deterministic, two writes in one millisecond stay
 *  ordered). */
export function readSeenEntries(accountId: string, workspaceRoot: string): SeenLedgerEntry[] {
  return capEntries(readSeenLedgerDocument(accountId, workspaceRoot).entries)
    .sort((a, b) => b.seenAt - a.seenAt || b.at - a.at || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0))
}

/** Write the entries for a scope under the cross-process file lock. */
function writeSeenEntries(accountId: string, workspaceRoot: string, entries: SeenLedgerEntry[]): void {
  const filePath = seenLedgerFilePath(accountId, workspaceRoot)
  const lockDir = `${filePath}.lock`
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  withCrossProcessFileLockSync(lockDir, () => {
    // Re-read INSIDE the lock so a concurrent writer's entries survive.
    const document = readSeenLedgerDocument(accountId, workspaceRoot)
    const byId = new Map(document.entries.map(entry => [entry.sessionId, entry]))
    for (const entry of entries) byId.set(entry.sessionId, entry)
    const next: SeenLedgerDocument = {
      schemaVersion: SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      entries: capEntries([...byId.values()]),
    }
    atomicWriteFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, 0o600)
  })
}

/**
 * Mark sessions as seen (K4-A): one entry per session — a NEWER event for an
 * already-seen session replaces its entry (one conversation = one row).
 * Trimmed to the 20 most recently seen.
 */
export function markSeen(input: {
  accountId: string
  workspaceRoot: string
  entries: SeenLedgerEntry[]
}): SeenLedgerEntry[] {
  if (input.entries.length === 0) return readSeenEntries(input.accountId, input.workspaceRoot)
  writeSeenEntries(input.accountId, input.workspaceRoot, input.entries)
  return readSeenEntries(input.accountId, input.workspaceRoot)
}

/**
 * Remove the entries of the given sessions (K-rules: a deleted/archived
 * conversation never stays in the panel). Returns the remaining entries.
 */
export function removeSeenEntries(input: {
  accountId: string
  workspaceRoot: string
  sessionIds: string[]
}): SeenLedgerEntry[] {
  if (input.sessionIds.length === 0) return readSeenEntries(input.accountId, input.workspaceRoot)
  const ids = new Set(input.sessionIds)
  const current = readSeenLedgerDocument(input.accountId, input.workspaceRoot)
  const remaining = current.entries.filter(entry => !ids.has(entry.sessionId))
  const filePath = seenLedgerFilePath(input.accountId, input.workspaceRoot)
  const lockDir = `${filePath}.lock`
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  withCrossProcessFileLockSync(lockDir, () => {
    // Re-read INSIDE the lock so a concurrent writer's entries survive.
    const document = readSeenLedgerDocument(input.accountId, input.workspaceRoot)
    const next: SeenLedgerDocument = {
      schemaVersion: SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      entries: document.entries.filter(entry => !ids.has(entry.sessionId)),
    }
    if (next.entries.length === document.entries.length) return
    if (next.entries.length === 0 && !existsSync(filePath)) return
    atomicWriteFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, 0o600)
  })
  return capEntries(remaining).sort((a, b) => b.seenAt - a.seenAt)
}
