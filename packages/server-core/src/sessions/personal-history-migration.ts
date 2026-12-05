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
  realpathSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import {
  SESSION_PATH_TOKEN,
  ensureSessionDirectoryPrivate,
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
  /**
   * 执行期修订（2026-12-04，U2 独立审查）: recorded at `planned`, BEFORE the
   * copy — the legacy tail as of step 3. Resume verification compares the old
   * root AND the target against THIS baseline (never equality against the
   * target), so a copy that legitimately moved on after a crash is never
   * treated as "corrupt".
   */
  baselineTailBytes?: number
  baselineTailHash?: string
  /**
   * The baseline tail's message-id sequence. The app's own persistence
   * REWRITES the whole record, so a legit "moved on" copy is recognized by its
   * id sequence extending this list — byte equality is only the fast path.
   */
  baselineMessageIds?: string[]
  /**
   * Recorded at step 7: the top-level entries this migration moved into the
   * project store — the manifest `undo` walks to bring them back.
   */
  movedEntries?: string[]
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
  /**
   * TEST-ONLY: fires after the temp record file is written + fsynced and
   * BEFORE the rename — lets a regression test assert the on-disk temp name
   * mid-write (the temp name must never collide with `session.jsonl.tmp`).
   */
  beforeRecordRename?: (toDir: string, tempName: string) => void
}

export interface MigrationFilesOutcome {
  outcome: 'copied' | 'already-copied' | 'skip'
  conflicts: string[]
  reason?: 'target-exists-no-journal' | 'source-vanished' | 'diverged-kept-for-human' | 'target-record-unreadable' | 'journal-target-mismatch'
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
  // Atomic: temp name + fsync + rename — a torn journal line must never be
  // readable as a valid state (执行期修订: journal writes are atomic).
  const dir = migrationDirFor(workspaceRootPath)
  mkdirSync(dir, { recursive: true })
  const finalPath = personalHistoryMigrationJournalPathFor(workspaceRootPath, journal.sessionId)
  const tempPath = join(dir, `${journal.sessionId}.json.${process.pid}.${randomUUID()}.tmp`)
  writeFileSync(tempPath, JSON.stringify({ ...journal, updatedAt: new Date().toISOString() }, null, 2), 'utf-8')
  fsyncFile(tempPath)
  renameSync(tempPath, finalPath)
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

// ---------------------------------------------------------------------------
// baseline comparison (执行期修订: resume verification is a three-way compare)
// ---------------------------------------------------------------------------

interface RecordTailFingerprint {
  tail: Buffer
  tailHash: string
}

/** Tail + hash of a record, or null when the record cannot be read. */
function fingerprintRecordTail(recordPath: string): RecordTailFingerprint | null {
  try {
    const { tail } = splitRecord(readFileSync(recordPath))
    return { tail, tailHash: tailHashOf(tail) }
  } catch {
    return null
  }
}

/** True when the record's FIRST LINE parses as JSON — the minimum a copy must satisfy to be preserved. */
function recordFirstLineParseable(recordPath: string): boolean {
  try {
    const { firstLine } = splitRecord(readFileSync(recordPath))
    JSON.parse(firstLine)
    return true
  } catch {
    return false
  }
}

/**
 * Message ids of a tail, in order — or null when any line is not parseable
 * JSON with a string id. The app's own persistence REWRITES the whole record
 * (header + re-serialized messages), so "the copy moved on" must be judged on
 * the message-id SEQUENCE, not on raw bytes.
 */
function messageIdsOfTail(tail: Buffer): string[] | null {
  try {
    const ids: string[] = []
    for (const line of tail.toString('utf-8').split('\n')) {
      if (!line) continue
      const parsed = JSON.parse(line) as { id?: unknown }
      if (typeof parsed.id !== 'string') return null
      ids.push(parsed.id)
    }
    return ids
  } catch {
    return null
  }
}

interface BaselineFingerprint {
  bytes?: number
  hash?: string
  ids?: string[]
}

/**
 * The comparison baseline of a journal: what was recorded at `planned`
 * (preferred) with a fallback to the values stamped at `copied` (journals
 * from before the baseline fields existed — both describe the legacy tail as
 * of the copy).
 */
function baselineOf(journal: PersonalHistoryMigrationJournal): BaselineFingerprint {
  return {
    bytes: journal.baselineTailBytes ?? journal.tailBytes,
    hash: journal.baselineTailHash ?? journal.tailHash,
    ids: journal.baselineMessageIds,
  }
}

/** Exact byte match: the tail equals the baseline tail (length AND hash). */
function tailMatchesBaseline(fingerprint: RecordTailFingerprint, baseline: BaselineFingerprint): boolean {
  return baseline.bytes !== undefined
    && baseline.hash !== undefined
    && fingerprint.tail.length === baseline.bytes
    && fingerprint.tailHash === baseline.hash
}

type TailState = 'same' | 'extended' | 'diverged'

/**
 * Compare a tail against the baseline. Byte equality is the fast path; a
 * re-serialized record (the app's own persistence rewrites header + messages)
 * still counts as `same` when its message-id SEQUENCE is identical, and as
 * `extended` when it strictly appends to that sequence. Anything else —
 * removed/reordered/edited messages, unparseable lines — is `diverged`.
 */
function compareTailToBaseline(fingerprint: RecordTailFingerprint, baseline: BaselineFingerprint): TailState {
  if (tailMatchesBaseline(fingerprint, baseline)) return 'same'
  if (!baseline.ids) return 'diverged' // no structural basis recorded — keep both
  const actual = messageIdsOfTail(fingerprint.tail)
  if (!actual) return 'diverged'
  if (actual.length === baseline.ids.length && baseline.ids.every((id, index) => actual[index] === id)) return 'same'
  if (actual.length > baseline.ids.length && baseline.ids.every((id, index) => actual[index] === id)) return 'extended'
  return 'diverged'
}

/** True when `a` is a prefix of `b` (id sequences) — `b` carries everything `a` does. */
function idSequenceIsPrefixOf(a: string[] | null, b: string[] | null): boolean {
  if (!a || !b || b.length < a.length) return false
  return a.every((id, index) => b[index] === id)
}

/**
 * N2 (U2 review round 3): the legacy tail may only be CONVERGED AWAY — its
 * content treated as already carried by the verified copy — when its id
 * sequence is an ordered PREFIX OF THE BASELINE id sequence. Byte equality is
 * the fast path; id equality is "unchanged"; a strict prefix is a STALE
 * snapshot with FEWER messages (re-materialized by a drained in-flight write —
 * the step-8 drain exists exactly so this may converge away). Anything else —
 * a baseline EXTENSION (the old root kept chatting, B1) or a DIVERGED sequence
 * (cleared + re-asked, re-imported, reordered) — may hold content the copy
 * lacks: 任何首行可解析的副本都不得因「不相等」被删除.
 */
function legacyTailConvergesWithCopy(fingerprint: RecordTailFingerprint, baseline: BaselineFingerprint): boolean {
  if (tailMatchesBaseline(fingerprint, baseline)) return true
  if (!baseline.ids) return false
  const actual = messageIdsOfTail(fingerprint.tail)
  if (!actual) return false
  return idSequenceIsPrefixOf(actual, baseline.ids)
}

/**
 * The resume verdict (执行期修订 four cases). `fromRecord` is the old root,
 * `toRecord` the target; both are compared against the journal's baseline:
 * - `accept-target`  old unchanged & target unchanged → first-verification pass;
 *                     old unchanged & target an extension of the baseline (the
 *                     post-restart chat landed in the project store) → the
 *                     target wins; old root gone → only the first line had to
 *                     be readable; both moved on but the target is a strict
 *                     id-superset of the old root → accepting it is lossless;
 *                     the old root a STALE snapshot whose ids are a prefix of
 *                     the baseline (nothing the target lacks) → it converges
 *                     away (N2 round 3).
 * - `recopy-from-old` old CHANGED & target unchanged → the old root is
 *                     authoritative; re-copy over the stale target (atomic
 *                     rename, no delete window).
 * - `diverged`        both sides changed without an id-superset relation → keep
 *                     BOTH copies, journal untouched, hand the session to a
 *                     human.
 * - `corrupt-target`  the target's first line is not parseable (真损坏) — the
 *                     ONLY case where a target may be deleted and re-copied.
 */
type ResumeVerdict = 'accept-target' | 'recopy-from-old' | 'diverged' | 'corrupt-target'

interface ResumeDecision {
  verdict: ResumeVerdict
  /**
   * Set on a superset-accept: the old root moved on, but the target provably
   * carries every legacy message — the deletion baseline is refreshed to the
   * old root's CURRENT tail so step 9 can safely converge.
   */
  refreshBaselineTo?: RecordTailFingerprint
}

function decideResumeVerdict(
  journal: PersonalHistoryMigrationJournal,
  fromRecord: string,
  toRecord: string,
): ResumeDecision {
  if (!recordFirstLineParseable(toRecord)) return { verdict: 'corrupt-target' }
  const legacy = existsSync(fromRecord) ? fingerprintRecordTail(fromRecord) : null
  if (!legacy) return { verdict: 'accept-target' } // old root gone: residue-like, first line readable is enough
  const baseline = baselineOf(journal)
  const target = fingerprintRecordTail(toRecord)
  if (!target) return { verdict: 'diverged' } // transiently unreadable: touch nothing, the next scan retries
  const legacyState = compareTailToBaseline(legacy, baseline)
  const targetState = compareTailToBaseline(target, baseline)
  if (targetState === 'diverged') return { verdict: 'diverged' }
  if (legacyState === 'same') return { verdict: 'accept-target' }
  if (legacyState === 'extended') {
    if (targetState === 'same') return { verdict: 'recopy-from-old' }
    if (idSequenceIsPrefixOf(messageIdsOfTail(legacy.tail), messageIdsOfTail(target.tail))) {
      // The target carries every legacy message — accepting it is lossless, and
      // the deletion baseline moves up to the legacy's current tail.
      return { verdict: 'accept-target', refreshBaselineTo: legacy }
    }
    return { verdict: 'diverged' }
  }
  // legacy 'diverged': split by whether the legacy could hold anything the
  // verified target provably lacks (N2, U2 review round 3).
  if (legacyTailConvergesWithCopy(legacy, baseline)) {
    // It does not: a STALE snapshot re-materialized after a crash (fewer
    // messages than the baseline) — the baseline-backed target is a superset,
    // so it wins and the stale legacy converges away in step 9 (where the
    // same prefix judgement deletes it).
    return { verdict: 'accept-target' }
  }
  // It may: the legacy root changed in a way its id sequence does NOT vouch
  // for — cleared + re-asked, re-imported, reordered. Keep BOTH copies per
  // the conflict rule: a parseable copy is never deleted for mere inequality;
  // only an unparseable target (above) may be deleted.
  return { verdict: 'diverged' }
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

/**
 * Step 5: compose → temp write → fsync → rename. Any ENOENT means the source
 * vanished → skip this round. The target dir is created with the repo's
 * session-directory convention (`0o700` + the symlink defense of the existing
 * storage helper — U2 review minor 6). The rename atomically REPLACES an
 * existing target (the resume "recopy-from-old" path relies on that: a stale
 * copy is superseded without ever being deleted first).
 */
function writeTargetRecord(
  toDir: string,
  toRecord: string,
  newFirstLine: string,
  tail: Buffer,
  testHooks?: PersonalHistoryMigrationTestHooks,
): boolean {
  try {
    ensureSessionDirectoryPrivate(toDir)
    cleanStaleRecordTemps(toDir)
    const tempPath = join(toDir, `session.jsonl.${process.pid}.${randomUUID()}.tmp`)
    writeFileSync(tempPath, Buffer.concat([Buffer.from(`${newFirstLine}\n`, 'utf-8'), tail]))
    fsyncFile(tempPath)
    testHooks?.beforeRecordRename?.(toDir, tempPath.slice(toDir.length + 1))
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
  /**
   * Top-level entries FULLY moved into the project store (renamed, or merged
   * until the legacy source dir became empty) — the manifest `undo` walks.
   * Partially merged dirs are NOT listed (moving the top-level name back
   * would take target-side files with it).
   */
  moved: string[]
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
  const moved: string[] = []
  let entries: Array<{ name: string; isDirectory: boolean; isSymbolicLink: boolean }>
  try {
    entries = readdirSync(fromDir, { withFileTypes: true }).map(entry => ({
      name: entry.name,
      isDirectory: entry.isDirectory(),
      isSymbolicLink: entry.isSymbolicLink(),
    }))
  } catch {
    return { conflicts, moved }
  }
  ensureSessionDirectoryPrivate(toDir)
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
        moved.push(entry.name)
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
        if (readdirSync(sourcePath).length === 0) {
          rmdirSync(sourcePath)
          moved.push(entry.name) // fully merged: undo can rename the whole dir back
        }
      } catch {
        // Non-empty (conflict residue) or unreadable: the parent keeps it.
      }
      continue
    }
    conflicts.push(entry.name)
  }
  return { conflicts, moved }
}

export interface MigrateSessionFilesInput {
  workspaceRootPath: string
  classification: MigrateClassification | ResidueClassification
  projectId: string
  projectContext?: { name: string; purpose?: string; instructions?: string }
}

/** First-line byte length of a record on disk (the composed header + its newline). */
function firstLineBytesOf(recordPath: string): number | null {
  try {
    const { firstLine } = splitRecord(readFileSync(recordPath))
    return Buffer.byteLength(firstLine, 'utf-8')
  } catch {
    return null
  }
}

/**
 * Stamp `copied`: the copy-verification basis (length + hash) AND the step-9
 * deletion baseline move together — the baseline always describes the tail
 * that was actually copied (or, on a superset-accept, the legacy tail proven
 * contained in the target), so step 9 may delete the old root exactly when it
 * still equals that copy.
 */
function stampJournalCopied(
  workspaceRootPath: string,
  journal: PersonalHistoryMigrationJournal,
  newHeaderBytes: number,
  tailBytes: number,
  tailHash: string,
  tailIds?: string[],
): void {
  journal.state = 'copied'
  journal.newHeaderBytes = newHeaderBytes
  journal.tailBytes = tailBytes
  journal.tailHash = tailHash
  journal.baselineTailBytes = tailBytes
  journal.baselineTailHash = tailHash
  journal.baselineMessageIds = tailIds
  writeJournal(workspaceRootPath, journal)
}

/**
 * Steps 3-7 for one session, including the crash-resume table (执行期修订:
 * resume verification is a THREE-WAY compare against the baseline recorded at
 * step 3 — never equality against the target):
 * - no journal + target exists → skip (`target-exists-no-journal`), NEVER overwrite;
 * - a target WITH a journal → `decideResumeVerdict`: accept (unchanged or a
 *   legitimate post-restart extension), re-copy from a grown old root,
 *   keep BOTH copies on divergence (human), delete-and-recopy ONLY an
 *   unparseable (truly corrupt) target;
 * - a `residue` classification (legacy record gone) verifies the target's
 *   first line is readable, then runs step 7 only.
 */
export function migratePersonalHistorySessionFiles(
  input: MigrateSessionFilesInput,
  testHooks?: PersonalHistoryMigrationTestHooks,
): MigrationFilesOutcome {
  const { workspaceRootPath, classification, projectId, projectContext } = input
  const afterStep = (step: number): void | Promise<void> => testHooks?.afterStep?.(step)

  if (classification.kind === 'residue') {
    // Conflict residue: the copy was verified long ago; converge the remaining
    // entries only. The old root is gone, so verification is limited to the
    // target's first line being readable (no deletion either way).
    const toRecord = join(classification.toDir, RECORD_FILE_NAME)
    if (!recordFirstLineParseable(toRecord)) {
      return { outcome: 'skip', conflicts: [], reason: 'target-record-unreadable' }
    }
    const { conflicts } = moveRemainingEntries(classification.fromDir, classification.toDir)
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
    // Step 3: declare BEFORE anything is moved (crash window). The baseline —
    // the legacy tail hash as of THIS moment — is part of the declaration: it
    // is the comparison basis every crash resume and the step-9 deletion
    // check are measured against.
    let baseline: BaselineFingerprint = {}
    try {
      const legacy = fingerprintRecordTail(fromRecord)
      if (legacy) baseline = { bytes: legacy.tail.length, hash: legacy.tailHash, ids: messageIdsOfTail(legacy.tail) ?? undefined }
    } catch {
      // Unreadable legacy: the journal carries no baseline; resume comparisons
      // then conservatively keep both copies.
    }
    writeJournal(workspaceRootPath, {
      sessionId: classification.sessionId,
      from: classification.fromDir,
      to: toDir,
      projectId,
      cwdClass: classification.cwdClass,
      state: 'planned',
      conflicts: [],
      originalHeaderLine: classification.originalHeaderLine,
      baselineTailBytes: baseline.bytes,
      baselineTailHash: baseline.hash,
      baselineMessageIds: baseline.ids,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
  }
  const currentJournal = readPersonalHistoryMigrationJournal(workspaceRootPath, classification.sessionId)
  if (!currentJournal) throw new Error(`POO-240 migration journal for ${classification.sessionId} disappeared after step 3`)
  void afterStep(3)

  // POO-240 U4a (U2 review R2): a journal written by an EARLIER round may
  // target a DIFFERENT project (two rounds with distinct targets race over the
  // same candidate). This round's resume compare, copy and step-9 deletion are
  // all measured against the journal's baseline — pointing them at another
  // project's store would corrupt it. Skip the copy, leave the journal (and
  // the other round's baseline) untouched; the diag event names the reason.
  if (!sameDirectory(currentJournal.to, toDir)) {
    return { outcome: 'skip', conflicts: [], reason: 'journal-target-mismatch' }
  }

  let wroteNow = false
  let recopyRequested = false

  if (existsSync(toRecord)) {
    // Crash continuation with a target on disk: three-way compare.
    const decision = decideResumeVerdict(currentJournal, fromRecord, toRecord)
    const refreshIds = decision.refreshBaselineTo ? messageIdsOfTail(decision.refreshBaselineTo.tail) ?? undefined : undefined
    if (decision.verdict === 'accept-target') {
      // The target is the authoritative copy (unchanged, or it legitimately
      // grew after a restart). A `planned` journal still needs its `copied`
      // stamp — recorded against the comparison basis, refreshed upward when
      // the accept was a superset of a grown old root.
      if (currentJournal.state === 'planned') {
        const baseline = decision.refreshBaselineTo
          ? { bytes: decision.refreshBaselineTo.tail.length, hash: decision.refreshBaselineTo.tailHash }
          : baselineOf(currentJournal)
        const headerBytes = firstLineBytesOf(toRecord)
        if (headerBytes === null || baseline.bytes === undefined || baseline.hash === undefined) {
          return { outcome: 'skip', conflicts: [], reason: 'diverged-kept-for-human' }
        }
        // N1 (U2 review round 3): on a NON-refresh accept `refreshIds` is
        // undefined — stamping it as-is would wipe the id baseline recorded at
        // step 3, and a second interruption before step 9 would then judge the
        // re-serialized target "diverged" forever. Keep the recorded ids.
        stampJournalCopied(workspaceRootPath, currentJournal, headerBytes, baseline.bytes, baseline.hash, refreshIds ?? currentJournal.baselineMessageIds)
      } else if (decision.refreshBaselineTo) {
        currentJournal.baselineTailBytes = decision.refreshBaselineTo.tail.length
        currentJournal.baselineTailHash = decision.refreshBaselineTo.tailHash
        currentJournal.baselineMessageIds = refreshIds
        writeJournal(workspaceRootPath, currentJournal)
      }
      void afterStep(6)
    } else if (decision.verdict === 'corrupt-target') {
      // 真损坏 (unparseable first line): the only deletable target.
      try {
        unlinkSync(toRecord)
      } catch {
        // ignore
      }
      void afterStep(6)
    } else if (decision.verdict === 'recopy-from-old') {
      // The old root moved on while the copy stood still: the old root is
      // authoritative. The copy below REPLACES the target via temp + rename —
      // no delete window, the parseable copy is never merely "deleted".
      recopyRequested = true
      void afterStep(6)
    } else {
      // diverged: both sides changed. Keep BOTH copies, journal untouched,
      // hand the session to a human.
      void afterStep(6)
      return { outcome: 'skip', conflicts: [], reason: 'diverged-kept-for-human' }
    }
  }

  const needCopy = recopyRequested || !existsSync(toRecord)

  if (needCopy) {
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
    if (!writeTargetRecord(toDir, toRecord, newFirstLine, tail, testHooks)) {
      return { outcome: 'skip', conflicts: [], reason: 'source-vanished' }
    }
    wroteNow = true
    void afterStep(5)

    // Step 6: verify, then stamp `copied` with the verification basis (which
    // is also the new step-9 deletion baseline — it describes the tail that
    // was actually copied).
    if (!verifyTargetRecord(toRecord, Buffer.byteLength(newFirstLine, 'utf-8'), tail)) {
      throw new Error(`POO-240 migration verification failed for ${classification.sessionId}`)
    }
    stampJournalCopied(workspaceRootPath, currentJournal, Buffer.byteLength(newFirstLine, 'utf-8'), tail.length, tailHashOf(tail), messageIdsOfTail(tail) ?? undefined)
    void afterStep(6)
  }

  // Step 7: move the remaining entries under the relocation rules.
  const { conflicts, moved } = moveRemainingEntries(classification.fromDir, toDir)
  currentJournal.conflicts = conflicts
  currentJournal.movedEntries = [...(currentJournal.movedEntries ?? []), ...moved]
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

/** Pseudo conflict entry recorded when the legacy record outgrew the baseline at step-9 time. */
const LEGACY_RECORD_CONFLICT_ENTRY = RECORD_FILE_NAME

/**
 * Step 9: delete the legacy `session.jsonl`, then remove the legacy dir ONLY
 * when it is completely empty (POSIX rmdir — never a recursive delete, so
 * conflict residue and the K-class marker always survive). The journal
 * reaches `done` only without conflicts; a conflicted session stays `copied`
 * for the next idempotent rescan while the session itself is already usable.
 *
 * 执行期修订 (U2 review B1, narrowed by N2 round 3): before deleting, the
 * legacy record's id sequence is checked against the journal's baseline. Only
 * a legacy whose id sequence is an ordered PREFIX of the baseline (byte-equal
 * fast path, id-equal "unchanged", or a shorter stale snapshot) may be
 * deleted — the verified target provably carries everything it has. Anything
 * else — an id-sequence EXTENSION (the user kept chatting into the old root,
 * B1) or a DIVERGED sequence (cleared + re-asked, re-imported, reordered —
 * N2) — may hold NEW CONTENT: the conflict rule keeps both copies, the
 * journal stays `copied` with the pseudo conflict recorded, and the next scan
 * / a human resolves it. 不变量: 任何首行可解析的副本都不得因「不相等」被删除.
 */
export function finalizePersonalHistoryMigration(input: FinalizeMigrationInput): FinalizeMigrationOutcome {
  const { classification, workspaceRootPath } = input
  const fromDir = classification.fromDir
  const fromRecord = join(fromDir, RECORD_FILE_NAME)

  const journal = readPersonalHistoryMigrationJournal(workspaceRootPath, classification.sessionId)
  const conflicts = [...(journal?.conflicts ?? [])]

  let oldRecordRemoved = false
  let legacyChanged = false
  if (existsSync(fromRecord)) {
    const baseline = journal ? baselineOf(journal) : {}
    const legacy = fingerprintRecordTail(fromRecord)
    // N2 (U2 review round 3): only a legacy whose id sequence is an ordered
    // PREFIX of the baseline may be deleted (unchanged, or a shorter stale
    // snapshot — the target provably carries everything it has). An EXTENSION
    // (B1) and a DIVERGED sequence (cleared + re-asked, re-imported…) alike
    // are treated as new content: ids cannot vouch for what the old root
    // holds beyond the baseline, so it is never deleted for mere inequality.
    legacyChanged = legacy !== null && !legacyTailConvergesWithCopy(legacy, baseline)
    if (legacyChanged) {
      // The old root may carry content the copy does not have: deleting it
      // could lose messages. Keep both copies per the conflict rule.
      if (!conflicts.includes(LEGACY_RECORD_CONFLICT_ENTRY)) conflicts.push(LEGACY_RECORD_CONFLICT_ENTRY)
    } else {
      try {
        unlinkSync(fromRecord)
        oldRecordRemoved = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }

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
  if (journal) {
    if (conflicts.length === 0 && journal.state !== 'done') {
      journal.state = 'done'
      writeJournal(workspaceRootPath, journal)
      journalDone = true
    } else if (legacyChanged && !arraysEqual(journal.conflicts, conflicts)) {
      // Persist the pseudo conflict so the next scan (and a human reading the
      // journal) sees why the old record was kept.
      journal.conflicts = conflicts
      writeJournal(workspaceRootPath, journal)
    }
  }

  return { oldRecordRemoved, dirKept, journalDone, conflicts }
}

function arraysEqual(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (!a || a.length !== b.length) return false
  return a.every((value, index) => value === b[index])
}

// ---------------------------------------------------------------------------
// undo — support/test tool only, no UI
// ---------------------------------------------------------------------------

/**
 * Undo a migration (support/test tool only, no UI). Restores what the
 * migration took (U2 review minor 7, N2 round 3):
 * - the record: the original first line + the target's message tail — ONLY
 *   when the old root has no record, or its id sequence is an ordered PREFIX
 *   of the baseline (unchanged, or a shorter stale snapshot the target
 *   subsumes). A legacy record that CHANGED beyond the baseline (an
 *   extension, or a diverged id sequence — cleared + re-asked, re-imported)
 *   is a conflict: both copies are kept (no overwrite, no deletion), the
 *   journal survives for a later attempt or a human decision.
 * - the entries step 7 moved, walked from the journal's `movedEntries`
 *   manifest; an entry that already exists in the old root stays (conflict).
 * The keep marker, the (now empty) target dir and the journal are removed
 * only when the record came back; the manifest-driven moves always run.
 * Returns false when there is no journal to undo.
 */
export function undoPersonalHistoryMigration(workspaceRootPath: string, sessionId: string): boolean {
  const journal = readPersonalHistoryMigrationJournal(workspaceRootPath, sessionId)
  if (!journal) return false

  const toRecord = join(journal.to, RECORD_FILE_NAME)
  const fromRecord = join(journal.from, RECORD_FILE_NAME)

  let recordRestored = false
  if (existsSync(toRecord)) {
    const baseline = baselineOf(journal)
    const legacyNow = existsSync(fromRecord) ? fingerprintRecordTail(fromRecord) : null
    // Same judgement as step 9 (N2 round 3): a legacy whose id sequence is
    // NOT an ordered prefix of the baseline — an extension OR a diverged
    // sequence — may hold content the target lacks, so undo must not
    // overwrite it.
    const legacyChanged = legacyNow !== null && !legacyTailConvergesWithCopy(legacyNow, baseline)
    if (!legacyChanged) {
      const targetBytes = readFileSync(toRecord)
      const { tail } = splitRecord(targetBytes)
      mkdirSync(journal.from, { recursive: true })
      writeFileSync(fromRecord, Buffer.concat([Buffer.from(`${journal.originalHeaderLine}\n`, 'utf-8'), tail]))
      try {
        unlinkSync(toRecord)
      } catch {
        // ignore
      }
      recordRestored = true
    }
    // legacyChanged: keep BOTH copies — the target stays, the old record stays.
  }

  // Bring back the entries step 7 moved (manifest recorded at the step-7
  // journal write). An entry missing from the target (already undone) or
  // still present in the old root (conflict) is skipped.
  for (const name of journal.movedEntries ?? []) {
    if (name === RECORD_FILE_NAME || name === POO240_CWD_KEEP_MARKER) continue
    const sourcePath = join(journal.to, name)
    const destPath = join(journal.from, name)
    if (!existsSync(sourcePath) || existsSync(destPath)) continue
    try {
      mkdirSync(dirname(destPath), { recursive: true })
      renameSync(sourcePath, destPath)
    } catch {
      // best-effort: a failing entry is left in the project store
    }
  }

  if (recordRestored) {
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
  }
  return true
}
