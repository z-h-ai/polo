/**
 * POO-240 U2 — physical personal-history migration (P8).
 *
 * Moves a personal-space session from the legacy root
 * (`{ws}/sessions/{id}/`) into its project store
 * (`{ws}/project-sessions/{projectId}/sessions/{id}/`), rewriting ONLY the
 * first line (project binding + sdkCwd + the `historyMigration` stamp) and
 * copying every remaining byte verbatim. Each session advances through a
 * per-session journal (`{ws}/.migrations/personal-history-migration/{id}.json`,
 * states `planned → copied → done`) written BEFORE anything is moved, so a
 * crash at any point resumes idempotently on the next scan.
 *
 * Two cwd classes (P8):
 * - `keep`: the session carries an `sdkSessionId` and its on-disk `sdkCwd`
 *   (after token + tilde expansion — the same expansion the loader applies)
 *   equals the session's own legacy root directory. The cwd stays anchored on
 *   the old dir (native resume for the SDK bucket); the dir survives with a
 *   `.poo240-cwd-keep` marker and `session-store-relocation` skips it.
 * - `rewrite`: everything else. `sdkCwd` becomes the `{{SESSION_PATH}}` token,
 *   which resolves to the project store dir on load. When the original first
 *   line carried an `sdkSessionId`, the first resume is a LOSSY recovery, so
 *   the new first line also carries
 *   `historyMigration: { class: 'rewrite', resumeNoticePending: true }` —
 *   the session layer turns that into one localized notice (P11) and clears it.
 *
 * This module owns ONLY local file state (steps 0 and 3-7 and 9 plus undo).
 * The session-layer mutex around it (declaration/busy — step 1, queue
 * flush/cancel — step 2, memory swap-in — step 8) lives in SessionManager.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  fsyncSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  SESSION_PATH_TOKEN,
  projectSessionStoreRoot,
  readSessionHeader,
  type SessionHeader,
} from '@polo-ai/shared/sessions'
import { expandPath, normalizePathForComparison } from '@polo-ai/shared/utils'

/**
 * The persisted first line carries the space/account/project stamps through
 * `pickSessionFields` (the `SessionHeader` interface itself never declared
 * them — they ride the `as` casts in `createSessionHeader`/`readSessionJsonl`).
 * This module reads them explicitly, so it names the widened shape once.
 */
type PersistedSessionHeader = SessionHeader & {
  productSpaceId?: string
  accountId?: string
  projectId?: string
}

/** Marker left in a K-class legacy dir so relocation (C5) skips it. */
export const POO240_CWD_KEEP_MARKER = '.poo240-cwd-keep'

const MIGRATION_DIRNAME = 'personal-history-migration'
const RECORD_FILE_NAME = 'session.jsonl'

export type HistoryMigrationCwdClass = 'keep' | 'rewrite'
export type HistoryMigrationJournalState = 'planned' | 'copied' | 'done'

export interface PersonalHistoryMigrationJournal {
  sessionId: string
  from: string
  to: string
  projectId: string
  cwdClass: HistoryMigrationCwdClass
  state: HistoryMigrationJournalState
  conflicts: string[]
  /** The legacy first line exactly as read from disk (token/tilde forms intact) — the undo basis. */
  originalHeaderLine: string
  startedAt: string
  updatedAt: string
  /** Recorded at `copied`: the verification basis for a resumed run (step 6). */
  newHeaderBytes?: number
  tailBytes?: number
  tailHash?: string
}

export type HistoryMigrationSkipReason =
  | 'journal-done'
  | 'no-record'
  | 'corrupt-header'
  | 'no-space-stamp'
  | 'space-mismatch'
  | 'account-mismatch'
  | 'has-project'

export interface MigrateClassification {
  kind: 'migrate'
  sessionId: string
  fromDir: string
  toDir: string
  cwdClass: HistoryMigrationCwdClass
  /** The expanded absolute cwd read from the header — the K-class write-back value. Null when the header has no sdkCwd. */
  expandedSdkCwd: string | null
  originalHeaderLine: string
  /** R class with an original sdkSessionId: the first resume is lossy → one-shot localized notice. */
  resumeNoticePending: boolean
  journalState: 'none' | 'planned' | 'copied'
}

export interface ResidueClassification {
  kind: 'residue'
  sessionId: string
  fromDir: string
  toDir: string
  cwdClass: HistoryMigrationCwdClass
  journal: PersonalHistoryMigrationJournal
}

export type HistoryMigrationClassification =
  | MigrateClassification
  | ResidueClassification
  | { kind: 'skip'; reason: HistoryMigrationSkipReason }

/** TEST-ONLY injection points for "crash after step N". Production never passes them. */
export interface PersonalHistoryMigrationTestHooks {
  afterStep?: (step: number) => void | Promise<void>
}

export interface MigrationFilesOutcome {
  outcome: 'copied' | 'already-copied' | 'skip'
  conflicts: string[]
  reason?: 'target-exists-no-journal' | 'source-vanished'
}

// ---------------------------------------------------------------------------
// paths + journal
// ---------------------------------------------------------------------------

function migrationDirFor(workspaceRootPath: string): string {
  return join(workspaceRootPath, '.migrations', MIGRATION_DIRNAME)
}

export function personalHistoryMigrationJournalPathFor(workspaceRootPath: string, sessionId: string): string {
  return join(migrationDirFor(workspaceRootPath), `${sessionId}.json`)
}

function readJournal(path: string): PersonalHistoryMigrationJournal | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<PersonalHistoryMigrationJournal>
    if (typeof parsed.sessionId !== 'string' || typeof parsed.from !== 'string' || typeof parsed.to !== 'string') return null
    if (parsed.state !== 'planned' && parsed.state !== 'copied' && parsed.state !== 'done') return null
    return parsed as PersonalHistoryMigrationJournal
  } catch {
    return null
  }
}

export function readPersonalHistoryMigrationJournal(workspaceRootPath: string, sessionId: string): PersonalHistoryMigrationJournal | null {
  return readJournal(personalHistoryMigrationJournalPathFor(workspaceRootPath, sessionId))
}

function writeJournal(workspaceRootPath: string, journal: PersonalHistoryMigrationJournal): void {
  mkdirSync(migrationDirFor(workspaceRootPath), { recursive: true })
  writeFileSync(
    personalHistoryMigrationJournalPathFor(workspaceRootPath, journal.sessionId),
    JSON.stringify({ ...journal, updatedAt: new Date().toISOString() }, null, 2),
    'utf-8',
  )
}

// ---------------------------------------------------------------------------
// step 0 — classification
// ---------------------------------------------------------------------------

/** Read the raw first line exactly as stored (token/tilde forms intact). */
function readRawFirstLine(recordPath: string): string | null {
  try {
    const bytes = readFileSync(recordPath)
    const firstNewline = bytes.indexOf(0x0a)
    return (firstNewline === -1 ? bytes : bytes.slice(0, firstNewline)).toString('utf-8')
  } catch {
    return null
  }
}

/**
 * The loader-equivalent expansion of a stored sdkCwd: `readSessionHeader`
 * expands `{{SESSION_PATH}}` tokens against the record's own directory, this
 * adds the `~` expansion. Comparing a RAW value against the old root would
 * silently turn every K-class session into R (the disk keeps two forms).
 */
function readExpandedSdkCwd(header: { sdkCwd?: string }): string | null {
  if (!header.sdkCwd) return null
  try {
    return expandPath(header.sdkCwd)
  } catch {
    return null
  }
}

/** Compare two absolute dirs; realpath when both exist (macOS /tmp symlink), normalized strings otherwise. */
function sameDirectory(a: string, b: string): boolean {
  if (normalizePathForComparison(a) === normalizePathForComparison(b)) return true
  try {
    if (existsSync(a) && existsSync(b)) {
      const { realpathSync } = require('node:fs') as typeof import('node:fs')
      return realpathSync(a) === realpathSync(b)
    }
  } catch {
    // fall back to the normalized comparison above
  }
  return false
}

export interface ClassifySessionForHistoryMigrationInput {
  workspaceRootPath: string
  sessionId: string
  accountId: string
  productSpaceId: string
  /** The migration target (P9: the default project). Decides the computed `toDir`. */
  projectId: string
}

/**
 * Step 0: read the journal and the legacy-root header and classify the
 * session. The legacy header wins when both sources exist; a journal-recovered
 * conflict residue (legacy record already removed in step 9, conflicts kept
 * the dir) falls back to the journal's `cwdClass`. A `done` journal skips.
 */
export function classifySessionForHistoryMigration(
  input: ClassifySessionForHistoryMigrationInput,
): HistoryMigrationClassification {
  const { workspaceRootPath, sessionId, accountId, productSpaceId, projectId } = input
  const journal = readPersonalHistoryMigrationJournal(workspaceRootPath, sessionId)
  if (journal?.state === 'done') return { kind: 'skip', reason: 'journal-done' }

  const fromDir = join(workspaceRootPath, 'sessions', sessionId)
  const legacyRecord = join(fromDir, RECORD_FILE_NAME)
  if (!existsSync(legacyRecord)) {
    // Journal-recovered conflict residue: the copy was already verified, only
    // the cleanup never converged.
    if (journal?.state === 'copied' && existsSync(join(journal.to, RECORD_FILE_NAME))) {
      return {
        kind: 'residue',
        sessionId,
        fromDir: journal.from,
        toDir: journal.to,
        cwdClass: journal.cwdClass,
        journal,
      }
    }
    return { kind: 'skip', reason: 'no-record' }
  }

  const header = readSessionHeader(legacyRecord) as PersistedSessionHeader | null
  if (!header) return { kind: 'skip', reason: 'corrupt-header' }

  // The predicate (P8): current personal space + current account + no project.
  if (!header.productSpaceId) return { kind: 'skip', reason: 'no-space-stamp' }
  if (header.productSpaceId !== productSpaceId) return { kind: 'skip', reason: 'space-mismatch' }
  if (header.accountId !== accountId) return { kind: 'skip', reason: 'account-mismatch' }
  if (header.projectId) return { kind: 'skip', reason: 'has-project' }

  // K/R determination (P8): expand tokens, then `~`, THEN compare against the old root dir.
  const expandedSdkCwd = readExpandedSdkCwd(header)
  const cwdClass: HistoryMigrationCwdClass =
    !!header.sdkSessionId && !!expandedSdkCwd && sameDirectory(expandedSdkCwd, fromDir)
      ? 'keep'
      : 'rewrite'

  return {
    kind: 'migrate',
    sessionId,
    fromDir,
    toDir: join(projectSessionStoreRoot(workspaceRootPath, projectId), 'sessions', sessionId),
    cwdClass,
    expandedSdkCwd,
    originalHeaderLine: readRawFirstLine(legacyRecord) ?? '',
    resumeNoticePending: cwdClass === 'rewrite' && !!header.sdkSessionId,
    journalState: journal?.state ?? 'none',
  }
}

/**
 * The rescan candidate list (P9): legacy-root session dirs plus journals in
 * the `copied` state (conflict residues whose legacy record is already gone),
 * deduped by sessionId. `planned`/`done` journals are not sources.
 */
export function listPersonalHistoryMigrationCandidates(workspaceRootPath: string): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()
  const legacyRoot = join(workspaceRootPath, 'sessions')
  try {
    for (const entry of readdirSync(legacyRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (!existsSync(join(legacyRoot, entry.name, RECORD_FILE_NAME))) continue
      candidates.push(entry.name)
      seen.add(entry.name)
    }
  } catch {
    // No legacy root: journals may still carry residues.
  }
  try {
    const journalDir = migrationDirFor(workspaceRootPath)
    for (const entry of readdirSync(journalDir, { withFileTypes: true })) {
      if (entry.isDirectory() || !entry.name.endsWith('.json')) continue
      const journal = readJournal(join(journalDir, entry.name))
      if (journal?.state !== 'copied') continue
      if (!seen.has(journal.sessionId)) {
        candidates.push(journal.sessionId)
        seen.add(journal.sessionId)
      }
    }
  } catch {
    // No journal dir yet.
  }
  return candidates
}

// ---------------------------------------------------------------------------
// steps 3-7 — journal, keep marker, copy+verify, remaining entries
// ---------------------------------------------------------------------------

function fsyncFile(path: string): void {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r+')
    fsyncSync(fd)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function fsyncDirectory(path: string): void {
  // Windows refuses to open directories — the plan says to ignore that error.
  try {
    const fd = openSync(path, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
    // ignore
  }
}

function tailHashOf(tail: Buffer): string {
  return createHash('sha256').update(tail).digest('hex')
}

function splitRecord(bytes: Buffer): { firstLine: string; tail: Buffer } {
  const firstNewline = bytes.indexOf(0x0a)
  if (firstNewline === -1) return { firstLine: bytes.toString('utf-8'), tail: Buffer.alloc(0) }
  return {
    firstLine: bytes.slice(0, firstNewline).toString('utf-8'),
    tail: bytes.slice(firstNewline + 1),
  }
}

interface ComposeInput {
  originalHeaderLine: string
  cwdClass: HistoryMigrationCwdClass
  expandedSdkCwd: string | null
  resumeNoticePending: boolean
}

/**
 * Step 5 header composition: the raw first line with ONLY the migration
 * fields changed — `projectId` (+ optional `projectContext` snapshot), the
 * per-class `sdkCwd` (K: the expanded value read at classification time —
 * never the raw disk form, never a normalized variant; R: the
 * `{{SESSION_PATH}}` token that resolves to the project store on load) and
 * the `historyMigration` stamp. Every other field keeps its original
 * serialized form; the header schema gains only this one optional field.
 */
function composeMigratedFirstLine(
  input: ComposeInput,
  projectId: string,
  projectContext?: { name: string; purpose?: string; instructions?: string },
): string {
  const raw = JSON.parse(input.originalHeaderLine) as Record<string, unknown>
  raw.projectId = projectId
  if (projectContext) raw.projectContext = projectContext
  raw.sdkCwd = input.cwdClass === 'keep'
    ? input.expandedSdkCwd ?? raw.sdkCwd
    : SESSION_PATH_TOKEN
  raw.historyMigration = input.resumeNoticePending
    ? { class: input.cwdClass, resumeNoticePending: true }
    : { class: input.cwdClass }
  return JSON.stringify(raw)
}

function isRecordTempName(name: string): boolean {
  return /^session\.jsonl\.\d+\.[0-9a-f-]{36}\.tmp$/i.test(name)
}

function cleanStaleRecordTemps(dir: string): void {
  try {
    for (const name of readdirSync(dir)) {
      if (!isRecordTempName(name)) continue
      try {
        unlinkSync(join(dir, name))
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

/** Step 5: compose → temp write → fsync → rename. Any ENOENT means the source vanished → skip this round. */
function writeTargetRecord(
  toDir: string,
  toRecord: string,
  newFirstLine: string,
  tail: Buffer,
): boolean {
  try {
    mkdirSync(toDir, { recursive: true })
    cleanStaleRecordTemps(toDir)
    const tempPath = join(toDir, `session.jsonl.${process.pid}.${randomUUID()}.tmp`)
    writeFileSync(tempPath, Buffer.concat([Buffer.from(`${newFirstLine}\n`, 'utf-8'), tail]))
    fsyncFile(tempPath)
    renameSync(tempPath, toRecord)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** Step 6: size == new header + tail, tail hash matches, and the header reads back with the three stamps. */
function verifyTargetRecord(
  toRecord: string,
  expectedNewHeaderBytes: number,
  expectedTail: Buffer,
): boolean {
  try {
    const actual = readFileSync(toRecord)
    if (actual.length !== expectedNewHeaderBytes + 1 + expectedTail.length) return false
    const { tail: actualTail } = splitRecord(actual)
    if (actualTail.length !== expectedTail.length) return false
    if (expectedTail.length > 0 && !actualTail.equals(expectedTail)) return false
    const header = readSessionHeader(toRecord) as PersistedSessionHeader | null
    return !!header
      && !!header.productSpaceId
      && !!header.accountId
      && !!header.projectId
  } catch {
    return false
  }
}

interface MoveResult {
  conflicts: string[]
}

/**
 * Step 7: move every remaining legacy entry into the project store under the
 * relocation rules (POO-205 C5): missing target → rename, dir+dir → recursive
 * merge, conflicting file → KEPT IN PLACE (never overwritten), symlinked
 * entry → never moved. `session.jsonl` (removed in step 9) and the K-class
 * keep marker stay behind.
 */
function moveRemainingEntries(fromDir: string, toDir: string): MoveResult {
  const conflicts: string[] = []
  let entries: Array<{ name: string; isDirectory: boolean; isSymbolicLink: boolean }>
  try {
    entries = readdirSync(fromDir, { withFileTypes: true }).map(entry => ({
      name: entry.name,
      isDirectory: entry.isDirectory(),
      isSymbolicLink: entry.isSymbolicLink(),
    }))
  } catch {
    return { conflicts }
  }
  mkdirSync(toDir, { recursive: true })
  for (const entry of entries) {
    if (entry.name === RECORD_FILE_NAME) continue
    if (entry.name === POO240_CWD_KEEP_MARKER) continue
    const sourcePath = join(fromDir, entry.name)
    const targetPath = join(toDir, entry.name)
    if (entry.isSymbolicLink) {
      conflicts.push(entry.name)
      continue
    }
    if (!existsSync(targetPath)) {
      try {
        renameSync(sourcePath, targetPath)
        continue
      } catch {
        conflicts.push(entry.name)
        continue
      }
    }
    let targetIsDir = false
    try {
      targetIsDir = lstatSync(targetPath).isDirectory()
    } catch {
      targetIsDir = false
    }
    if (entry.isDirectory && targetIsDir) {
      const nested = moveRemainingEntries(sourcePath, targetPath)
      conflicts.push(...nested.conflicts.map(name => join(entry.name, name)))
      try {
        if (readdirSync(sourcePath).length === 0) rmdirSync(sourcePath)
      } catch {
        // Non-empty (conflict residue) or unreadable: the parent keeps it.
      }
      continue
    }
    conflicts.push(entry.name)
  }
  return { conflicts }
}

export interface MigrateSessionFilesInput {
  workspaceRootPath: string
  classification: MigrateClassification | ResidueClassification
  projectId: string
  projectContext?: { name: string; purpose?: string; instructions?: string }
}

/** Recompute the expected copy against the legacy root (step-6 basis for a `planned` journal). */
function recomputeExpectedCopyAgainstOldRoot(
  classification: MigrateClassification,
  projectId: string,
  projectContext: MigrateSessionFilesInput['projectContext'],
): { newHeaderBytes: number; tail: Buffer } | null {
  try {
    const sourceBytes = readFileSync(join(classification.fromDir, RECORD_FILE_NAME))
    const { tail } = splitRecord(sourceBytes)
    const newFirstLine = composeMigratedFirstLine(classification, projectId, projectContext)
    return { newHeaderBytes: Buffer.byteLength(newFirstLine, 'utf-8'), tail }
  } catch {
    return null
  }
}

/** Step-6 basis for a `copied` journal: the recorded length + hash + readable stamps. */
function verifyAgainstCopiedJournal(journal: PersonalHistoryMigrationJournal, toRecord: string): boolean {
  try {
    if (journal.newHeaderBytes === undefined || journal.tailBytes === undefined || journal.tailHash === undefined) return false
    const actual = readFileSync(toRecord)
    if (actual.length !== journal.newHeaderBytes + 1 + journal.tailBytes) return false
    const { tail: actualTail } = splitRecord(actual)
    if (actualTail.length !== journal.tailBytes) return false
    if (journal.tailBytes > 0 && tailHashOf(actualTail) !== journal.tailHash) return false
    const header = readSessionHeader(toRecord) as PersistedSessionHeader | null
    return !!header?.productSpaceId && !!header.accountId && !!header.projectId
  } catch {
    return false
  }
}

function stampJournalCopied(
  workspaceRootPath: string,
  journal: PersonalHistoryMigrationJournal,
  newHeaderBytes: number,
  tail: Buffer,
): void {
  journal.state = 'copied'
  journal.newHeaderBytes = newHeaderBytes
  journal.tailBytes = tail.length
  journal.tailHash = tailHashOf(tail)
  writeJournal(workspaceRootPath, journal)
}

/**
 * Steps 3-7 for one session, including the crash-resume table:
 * - no journal + target exists → skip (`target-exists-no-journal`), NEVER overwrite;
 * - `planned` journal + target exists → recompute the expected copy against
 *   the legacy root (step 6 basis), accept or delete-and-rewrite;
 * - `copied` journal + target exists → verify against the journal's recorded
 *   length/hash, accept or delete-and-rewrite;
 * - a `residue` classification (legacy record gone) runs step 7 only.
 */
export function migratePersonalHistorySessionFiles(
  input: MigrateSessionFilesInput,
  testHooks?: PersonalHistoryMigrationTestHooks,
): MigrationFilesOutcome {
  const { workspaceRootPath, classification, projectId, projectContext } = input
  const afterStep = (step: number): void | Promise<void> => testHooks?.afterStep?.(step)

  if (classification.kind === 'residue') {
    // Conflict residue: the copy was verified long ago; converge the remaining entries only.
    const conflicts = moveRemainingEntries(classification.fromDir, classification.toDir).conflicts
    classification.journal.conflicts = conflicts
    writeJournal(workspaceRootPath, classification.journal)
    void afterStep(7)
    return { outcome: 'already-copied', conflicts }
  }

  const toDir = classification.toDir
  const toRecord = join(toDir, RECORD_FILE_NAME)
  const fromRecord = join(classification.fromDir, RECORD_FILE_NAME)

  const journal = readPersonalHistoryMigrationJournal(workspaceRootPath, classification.sessionId)

  // Step 4 guard (fresh run): a target without a journal was not written by
  // this migration — never overwrite it.
  if (!journal && existsSync(toRecord)) {
    return { outcome: 'skip', conflicts: [], reason: 'target-exists-no-journal' }
  }

  if (!journal) {
    // Step 3: declare BEFORE anything is moved (crash window).
    writeJournal(workspaceRootPath, {
      sessionId: classification.sessionId,
      from: classification.fromDir,
      to: toDir,
      projectId,
      cwdClass: classification.cwdClass,
      state: 'planned',
      conflicts: [],
      originalHeaderLine: classification.originalHeaderLine,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
  }
  const currentJournal = readPersonalHistoryMigrationJournal(workspaceRootPath, classification.sessionId)
  if (!currentJournal) throw new Error(`POO-240 migration journal for ${classification.sessionId} disappeared after step 3`)
  void afterStep(3)

  let wroteNow = false

  if (existsSync(toRecord)) {
    // Crash continuation with a target on disk: verify per the step-6 basis.
    if (currentJournal.state === 'copied') {
      if (verifyAgainstCopiedJournal(currentJournal, toRecord)) {
        void afterStep(6)
      } else {
        try {
          unlinkSync(toRecord) // corrupt target: delete, never overwrite blindly
        } catch {
          // ignore
        }
        void afterStep(6)
      }
    } else {
      const expected = recomputeExpectedCopyAgainstOldRoot(classification, projectId, projectContext)
      if (expected && verifyTargetRecord(toRecord, expected.newHeaderBytes, expected.tail)) {
        stampJournalCopied(workspaceRootPath, currentJournal, expected.newHeaderBytes, expected.tail)
        void afterStep(6)
      } else {
        try {
          unlinkSync(toRecord)
        } catch {
          // ignore
        }
        void afterStep(6)
      }
    }
  }

  if (!existsSync(toRecord)) {
    // Step 4.5: K class writes the keep marker BEFORE the record moves
    // (crash window: `session.jsonl` moved without a marker would let C5
    // delete the dir). The hook fires for both classes.
    if (classification.cwdClass === 'keep') {
      try {
        writeFileSync(join(classification.fromDir, POO240_CWD_KEEP_MARKER), new Date().toISOString(), 'utf-8')
        fsyncDirectory(classification.fromDir)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { outcome: 'skip', conflicts: [], reason: 'source-vanished' }
        }
        throw error
      }
    }
    void afterStep(4.5)

    // Step 5: copy header+tail via temp + fsync + rename.
    let sourceBytes: Buffer
    try {
      sourceBytes = readFileSync(fromRecord)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { outcome: 'skip', conflicts: [], reason: 'source-vanished' }
      }
      throw error
    }
    const { tail } = splitRecord(sourceBytes)
    const newFirstLine = composeMigratedFirstLine(classification, projectId, projectContext)
    if (!writeTargetRecord(toDir, toRecord, newFirstLine, tail)) {
      return { outcome: 'skip', conflicts: [], reason: 'source-vanished' }
    }
    wroteNow = true
    void afterStep(5)

    // Step 6: verify, then stamp `copied` with the verification basis.
    if (!verifyTargetRecord(toRecord, Buffer.byteLength(newFirstLine, 'utf-8'), tail)) {
      throw new Error(`POO-240 migration verification failed for ${classification.sessionId}`)
    }
    stampJournalCopied(workspaceRootPath, currentJournal, Buffer.byteLength(newFirstLine, 'utf-8'), tail)
    void afterStep(6)
  }

  // Step 7: move the remaining entries under the relocation rules.
  const { conflicts } = moveRemainingEntries(classification.fromDir, toDir)
  currentJournal.conflicts = conflicts
  writeJournal(workspaceRootPath, currentJournal)
  void afterStep(7)

  return { outcome: wroteNow ? 'copied' : 'already-copied', conflicts }
}

// ---------------------------------------------------------------------------
// step 9 — finalize
// ---------------------------------------------------------------------------

export interface FinalizeMigrationInput {
  workspaceRootPath: string
  classification: MigrateClassification | ResidueClassification
}

export interface FinalizeMigrationOutcome {
  oldRecordRemoved: boolean
  dirKept: boolean
  journalDone: boolean
  conflicts: string[]
}

/**
 * Step 9: delete the legacy `session.jsonl`, then remove the legacy dir ONLY
 * when it is completely empty (POSIX rmdir — never a recursive delete, so
 * conflict residue and the K-class marker always survive). The journal
 * reaches `done` only without conflicts; a conflicted session stays `copied`
 * for the next idempotent rescan while the session itself is already usable.
 */
export function finalizePersonalHistoryMigration(input: FinalizeMigrationInput): FinalizeMigrationOutcome {
  const { classification, workspaceRootPath } = input
  const fromDir = classification.fromDir
  const fromRecord = join(fromDir, RECORD_FILE_NAME)

  let oldRecordRemoved = false
  if (existsSync(fromRecord)) {
    try {
      unlinkSync(fromRecord)
      oldRecordRemoved = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  const journal = readPersonalHistoryMigrationJournal(workspaceRootPath, classification.sessionId)
  const conflicts = journal?.conflicts ?? []

  let dirKept = false
  let empty = false
  try {
    empty = readdirSync(fromDir).length === 0
  } catch {
    empty = false
  }
  if (!empty) {
    dirKept = true
  } else {
    try {
      rmdirSync(fromDir)
    } catch {
      dirKept = true
    }
  }

  let journalDone = false
  if (journal && conflicts.length === 0 && journal.state !== 'done') {
    journal.state = 'done'
    writeJournal(workspaceRootPath, journal)
    journalDone = true
  }

  return { oldRecordRemoved, dirKept, journalDone, conflicts }
}

// ---------------------------------------------------------------------------
// undo — support/test tool only, no UI
// ---------------------------------------------------------------------------

/**
 * Restore the legacy record from the migrated copy: original first line
 * (original `sdkCwd` value included) + the target's message tail. Leaves
 * other entries where the migration put them, removes the keep marker and
 * the journal. Returns false when there is no journal to undo.
 */
export function undoPersonalHistoryMigration(workspaceRootPath: string, sessionId: string): boolean {
  const journal = readPersonalHistoryMigrationJournal(workspaceRootPath, sessionId)
  if (!journal) return false

  const toRecord = join(journal.to, RECORD_FILE_NAME)
  const fromRecord = join(journal.from, RECORD_FILE_NAME)
  if (existsSync(toRecord)) {
    const targetBytes = readFileSync(toRecord)
    const { tail } = splitRecord(targetBytes)
    mkdirSync(journal.from, { recursive: true })
    writeFileSync(fromRecord, Buffer.concat([Buffer.from(`${journal.originalHeaderLine}\n`, 'utf-8'), tail]))
    try {
      unlinkSync(toRecord)
    } catch {
      // ignore
    }
  }
  try {
    unlinkSync(join(journal.from, POO240_CWD_KEEP_MARKER))
  } catch {
    // not a keep-class session, or the marker is already gone
  }
  try {
    if (readdirSync(journal.to).length === 0) rmdirSync(journal.to)
  } catch {
    // ignore
  }
  try {
    unlinkSync(personalHistoryMigrationJournalPathFor(workspaceRootPath, sessionId))
  } catch {
    // ignore
  }
  return true
}
