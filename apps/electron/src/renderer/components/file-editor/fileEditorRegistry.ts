/**
 * POO-450 (U7): the module-level file editor registry.
 *
 * One entry per realPath, living OUTSIDE React: closing a tab (or going back
 * home) unregisters the live editor but keeps every piece of state — the
 * unsaved content, the autosave machine, the in-flight write, the assistant
 * change sets, the conflict report and the queued session events — so
 * remounting the same file restores exactly where it left off. All timers
 * (debounce, backoff, saved-flash) are hosted here, never inside components.
 *
 * Snapshots are immutable and rebuilt on change so hooks can consume them via
 * useSyncExternalStore. High-frequency pendingContent updates intentionally do
 * NOT emit unless the derived `hasUnwrittenChanges` flag flips.
 */

import type { FileEditChangeSet, FileWriteTextResult } from '@polo-ai/shared/protocol'
import type { FileEditorQueuedEvent } from './session-events'

/* ------------------------------------------------------------------ */
/* Clock seam (timers must stay outside components AND be testable)    */
/* ------------------------------------------------------------------ */

export interface FileEditorClock {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  now(): number
}

const defaultClock: FileEditorClock = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  now: () => Date.now(),
}

let clock: FileEditorClock = defaultClock

/** Swap the clock for a manual one in tests; null restores the default. */
export function setFileEditorClockForTests(next: FileEditorClock | null): void {
  clock = next ?? defaultClock
}

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

export type FileEditorSavePhase = 'clean' | 'dirty' | 'saving' | 'failed'

export type FileEditorSaveFailure =
  | { kind: 'conflict'; currentRev: string }
  | { kind: 'grant-required' }
  | { kind: 'refused'; reason: string }
  | { kind: 'io-error'; operation: string; errno: string | null }
  | { kind: 'write-failed'; message: string }

export interface FileEditorDescribeInfo {
  kind: 'text' | 'binary' | 'missing'
  textEditable: boolean
  notEditableReason?: 'too-large' | 'not-utf8' | 'missing' | 'binary'
  writeScope: 'own' | 'external' | 'blocked'
  sizeBytes: number
  rev: string | null
}

/** What the pending card needs while waiting for the assistant's result event. */
export interface FileEditorPendingInstruction {
  point: string
  sentAt: number
}

export interface FileEditorGrantRequest {
  path: string
  requestedAt: number
}

export interface FileEditorRegistrySnapshot {
  realPath: string
  /** A live editor mount exists (unmount clears this; state stays). */
  hosted: boolean
  /** Initial load (or restore) finished — content baseline is available. */
  loaded: boolean
  loadError: string | null
  describe: FileEditorDescribeInfo | null
  savePhase: FileEditorSavePhase
  failure: FileEditorSaveFailure | null
  /** Consecutive failed writes driving the backoff (1/2/4…≤30s). */
  retryAttempt: number
  /** 「已保存」 flash — the engine hides it again after 3s. */
  savedFlashVisible: boolean
  savingStartedAt: number | null
  /** Editor's current serialized content ≠ last successfully written content. */
  hasUnwrittenChanges: boolean
  /** rev (sha256) of the content currently on disk per the last known write. */
  lastWrittenRev: string | null
  changeSets: readonly FileEditChangeSet[]
  /** Change sets not yet seen by the UI (quiet header badge). */
  quietBadgeCount: number
  queuedEvents: readonly FileEditorQueuedEvent[]
  grantRequests: readonly FileEditorGrantRequest[]
  /** Rev conflict reported to the caller (U13/U9 own the three-option card). */
  conflict: { currentRev: string; reportedAt: number } | null
  pendingInstruction: FileEditorPendingInstruction | null
}

interface FileEditorEntry {
  realPath: string
  hosted: boolean
  loaded: boolean
  loadError: string | null
  describe: FileEditorDescribeInfo | null
  savePhase: FileEditorSavePhase
  failure: FileEditorSaveFailure | null
  retryAttempt: number
  savedFlashVisible: boolean
  savingStartedAt: number | null
  /** Latest serialized editor content; null = no edit since load. */
  pendingContent: string | null
  lastWrittenContent: string | null
  lastWrittenRev: string | null
  /** rev observed at load — the write's baseRev before our first write. */
  initialRev: string | null
  eol: 'lf' | 'crlf'
  bom: boolean
  pendingWrite: Promise<FileWriteTextResult> | null
  changeSets: FileEditChangeSet[]
  changeSetSeq: number
  quietBadgeCount: number
  queuedEvents: FileEditorQueuedEvent[]
  grantRequests: FileEditorGrantRequest[]
  conflict: { currentRev: string; reportedAt: number } | null
  pendingInstruction: FileEditorPendingInstruction | null
  timers: { debounce: unknown; retry: unknown; flash: unknown }
  snapshot: FileEditorRegistrySnapshot | null
}

/* ------------------------------------------------------------------ */
/* Bounds — queued events survive only until their consumer lands      */
/* ------------------------------------------------------------------ */

const MAX_QUEUED_EVENTS_PER_PATH = 50
const MAX_QUEUE_ONLY_PATHS = 64

const entries = new Map<string, FileEditorEntry>()
const listeners = new Map<string, Set<() => void>>()
/** Insertion order of entries that exist ONLY as event queues (bounded). */
const queueOnlyOrder: string[] = []

function newEntry(realPath: string): FileEditorEntry {
  return {
    realPath,
    hosted: false,
    loaded: false,
    loadError: null,
    describe: null,
    savePhase: 'clean',
    failure: null,
    retryAttempt: 0,
    savedFlashVisible: false,
    savingStartedAt: null,
    pendingContent: null,
    lastWrittenContent: null,
    lastWrittenRev: null,
    initialRev: null,
    eol: 'lf',
    bom: false,
    pendingWrite: null,
    changeSets: [],
    changeSetSeq: 0,
    quietBadgeCount: 0,
    queuedEvents: [],
    grantRequests: [],
    conflict: null,
    pendingInstruction: null,
    timers: { debounce: null, retry: null, flash: null },
    snapshot: null,
  }
}

function ensureEntry(realPath: string): FileEditorEntry {
  let entry = entries.get(realPath)
  if (!entry) {
    entry = newEntry(realPath)
    entries.set(realPath, entry)
  }
  return entry
}

function clearEntryTimers(entry: FileEditorEntry): void {
  clock.clearTimeout(entry.timers.debounce)
  clock.clearTimeout(entry.timers.retry)
  clock.clearTimeout(entry.timers.flash)
  entry.timers.debounce = null
  entry.timers.retry = null
  entry.timers.flash = null
}

function buildSnapshot(entry: FileEditorEntry): FileEditorRegistrySnapshot {
  return {
    realPath: entry.realPath,
    hosted: entry.hosted,
    loaded: entry.loaded,
    loadError: entry.loadError,
    describe: entry.describe,
    savePhase: entry.savePhase,
    failure: entry.failure,
    retryAttempt: entry.retryAttempt,
    savedFlashVisible: entry.savedFlashVisible,
    savingStartedAt: entry.savingStartedAt,
    hasUnwrittenChanges: hasUnwrittenChanges(entry.lastWrittenContent, entry.pendingContent),
    lastWrittenRev: entry.lastWrittenRev,
    changeSets: entry.changeSets,
    quietBadgeCount: entry.quietBadgeCount,
    queuedEvents: entry.queuedEvents,
    grantRequests: entry.grantRequests,
    conflict: entry.conflict,
    pendingInstruction: entry.pendingInstruction,
  }
}

function emit(realPath: string): void {
  const entry = entries.get(realPath)
  if (!entry) return
  entry.snapshot = buildSnapshot(entry)
  const set = listeners.get(realPath)
  if (set) for (const listener of [...set]) listener()
}

/** Merge mutable fields and re-emit (the engine's single write path). */
function patchEntry(realPath: string, patch: Partial<FileEditorEntry>): void {
  const entry = ensureEntry(realPath)
  Object.assign(entry, patch)
  emit(realPath)
}

/* ------------------------------------------------------------------ */
/* Dirty definition (mechanism 4) — pure string comparison             */
/* ------------------------------------------------------------------ */

/**
 * 「还没写回的修改」= 编辑器当前序列化内容 ≠ 最近成功写回内容（字符串比较）。
 * null pendingContent means the editor never reported an edit since load.
 */
export function hasUnwrittenChanges(
  lastWrittenContent: string | null,
  pendingContent: string | null,
): boolean {
  if (pendingContent === null) return false
  return pendingContent !== (lastWrittenContent ?? null)
}

/* ------------------------------------------------------------------ */
/* Public registry API                                                 */
/* ------------------------------------------------------------------ */

/** Mark a live editor mount (Host effect). Creates the entry if needed. */
export function register(realPath: string): void {
  const entry = ensureEntry(realPath)
  entry.hosted = true
  emit(realPath)
}

/**
 * Mark the editor mount gone. State, timers, queues and the in-flight write
 * all survive; remounting restores them (页签卸载不丢状态).
 */
export function unregister(realPath: string): void {
  const entry = entries.get(realPath)
  if (!entry) return
  entry.hosted = false
  emit(realPath)
}

export function subscribe(realPath: string, listener: () => void): () => void {
  let set = listeners.get(realPath)
  if (!set) {
    set = new Set()
    listeners.set(realPath, set)
  }
  set.add(listener)
  return () => {
    const current = listeners.get(realPath)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) listeners.delete(realPath)
  }
}

export function getSnapshot(realPath: string): FileEditorRegistrySnapshot | null {
  const entry = entries.get(realPath)
  if (!entry) return null
  if (!entry.snapshot) entry.snapshot = buildSnapshot(entry)
  return entry.snapshot
}

/** Latest serialized editor content (what a write would persist). */
export function getPendingContent(realPath: string): string | null {
  return entries.get(realPath)?.pendingContent ?? null
}

/**
 * Record the editor's latest serialized content. Emits only when the derived
 * `hasUnwrittenChanges` flag flips — keystroke-frequency updates must not
 * re-render unrelated consumers.
 */
export function setPendingContent(realPath: string, content: string): void {
  const entry = ensureEntry(realPath)
  entry.pendingContent = content
  const snapshot = entry.snapshot
  const unwritten = hasUnwrittenChanges(entry.lastWrittenContent, content)
  if (snapshot && snapshot.hasUnwrittenChanges === unwritten) return
  emit(realPath)
}

/** Content + rev the last successful write (or initial load) produced. */
export function getWrittenBaseline(realPath: string): {
  content: string
  rev: string | null
} | null {
  const entry = entries.get(realPath)
  if (!entry || entry.lastWrittenContent === null) return null
  return { content: entry.lastWrittenContent, rev: entry.lastWrittenRev }
}

/** Write metadata the engine restores per write (EOL/BOM/baseRev). */
export function getWriteMeta(realPath: string): {
  eol: 'lf' | 'crlf'
  bom: boolean
  baseRev: string | null
} {
  const entry = ensureEntry(realPath)
  return { eol: entry.eol, bom: entry.bom, baseRev: entry.lastWrittenRev ?? entry.initialRev }
}

export function markLoaded(realPath: string, info: {
  content: string
  rev: string | null
  eol: 'lf' | 'crlf'
  bom: boolean
  describe: FileEditorDescribeInfo | null
}): void {
  patchEntry(realPath, {
    loaded: true,
    loadError: null,
    lastWrittenContent: info.content,
    lastWrittenRev: info.rev,
    initialRev: info.rev,
    eol: info.eol,
    bom: info.bom,
    describe: info.describe,
  })
}

/** Non-text files (office/pdf/other) complete the load without a content baseline. */
export function markLoadedWithoutContent(realPath: string, describe: FileEditorDescribeInfo): void {
  patchEntry(realPath, {
    loaded: true,
    loadError: null,
    describe,
    initialRev: describe.rev,
  })
}

export function markLoadFailed(realPath: string, message: string): void {
  patchEntry(realPath, { loaded: true, loadError: message })
}

/**
 * Resolve from an existing entry (remount path): when the registry already
 * holds a content baseline the editor restores it WITHOUT re-reading the
 * file, preserving any unsaved state across unmount/remount.
 */
export function tryRestore(realPath: string): {
  content: string
  rev: string | null
  eol: 'lf' | 'crlf'
  bom: boolean
} | null {
  const entry = entries.get(realPath)
  if (!entry || entry.lastWrittenContent === null) return null
  return {
    content: entry.lastWrittenContent,
    rev: entry.lastWrittenRev,
    eol: entry.eol,
    bom: entry.bom,
  }
}

/**
 * Resolve once no write is in flight (chained: a merged successor write
 * counts too). The initial read must queue behind the per-file write lock.
 * Re-entry only continues when the claim CHANGED — a promise that settled
 * without being replaced means nothing new is coming.
 */
export function whenIdle(realPath: string): Promise<void> {
  const pending = entries.get(realPath)?.pendingWrite ?? null
  if (!pending) return Promise.resolve()
  const settle = () => {
    const next = entries.get(realPath)?.pendingWrite ?? null
    if (!next || next === pending) return Promise.resolve()
    return whenIdle(realPath)
  }
  return pending.then(settle, settle)
}

/* ------------------------------------------------------------------ */
/* Assistant change sets + session event queues (U6/U9 consume)        */
/* ------------------------------------------------------------------ */

/** 沉默标记 + change-set 记账。Statuses that imply real changes grow the badge. */
function deriveChangeSet(event: Extract<FileEditorQueuedEvent, { type: 'file_edit_result' }>): FileEditChangeSet | null {
  if (event.status !== 'applied' && event.status !== 'partial') return null
  const entry = ensureEntry(event.path)
  entry.changeSetSeq += 1
  return {
    id: `evt-${event.toolUseId}-${entry.changeSetSeq}`,
    toolUseId: event.toolUseId,
    createdAt: clock.now(),
    path: event.path,
    records: event.changes ?? [],
    undoneIds: [],
    ...(event.note !== undefined ? { note: event.note } : {}),
    ...(event.needsReply !== undefined ? { needsReply: event.needsReply } : {}),
    ...(event.points !== undefined ? { points: event.points } : {}),
  }
}

/**
 * Queue a `file_edit_result` for the file. The event is kept verbatim for the
 * result card (U9); applied/partial runs also append an assembled change set
 * and grow the quiet badge. A settled result closes the pending instruction;
 * `deferred` keeps it (the assistant will still apply after the courtesy
 * wait — the 「正在改…」 card must survive until `appliedAfterWait`).
 */
export function queueFileEditResult(event: Extract<FileEditorQueuedEvent, { type: 'file_edit_result' }>): void {
  const entry = ensureEntry(event.path)
  const queued = [...entry.queuedEvents, event].slice(-MAX_QUEUED_EVENTS_PER_PATH)
  const changeSet = deriveChangeSet(event)
  const patch: Partial<FileEditorEntry> = {
    queuedEvents: queued,
    ...(event.status === 'deferred' ? {} : { pendingInstruction: null }),
  }
  if (changeSet) {
    patch.changeSets = [...entry.changeSets, changeSet].slice(-MAX_QUEUED_EVENTS_PER_PATH)
    patch.quietBadgeCount = entry.quietBadgeCount + 1
  }
  patchEntry(event.path, patch)
}

/** Queue `open_file_in_sidebar` until U8 wires `browserArea.openFile`. */
export function queueOpenFileRequest(event: Extract<FileEditorQueuedEvent, { type: 'open_file_in_sidebar' }>): void {
  const entry = ensureEntry(event.path)
  const wasQueueOnly = !entry.hosted && entry.snapshot === null
  if (wasQueueOnly) trackQueueOnlyPath(event.path)
  const queued = [...entry.queuedEvents, event].slice(-MAX_QUEUED_EVENTS_PER_PATH)
  patchEntry(event.path, { queuedEvents: queued })
}

function trackQueueOnlyPath(realPath: string): void {
  queueOnlyOrder.push(realPath)
  while (queueOnlyOrder.length > MAX_QUEUE_ONLY_PATHS) {
    const oldest = queueOnlyOrder.shift()
    if (oldest === undefined) break
    const entry = entries.get(oldest)
    if (entry && !entry.hosted && entry.queuedEvents.length === 0) {
      clearEntryTimers(entry)
      entries.delete(oldest)
    }
  }
}

/** The quiet header badge resets when the consumer opens the list (U9). */
export function markChangeSetsSeen(realPath: string): void {
  const entry = entries.get(realPath)
  if (!entry || entry.quietBadgeCount === 0) return
  patchEntry(realPath, { quietBadgeCount: 0 })
}

/**
 * baseRev conflict — REPORTED ONLY here (U13/U9 own the three-option card).
 * The autosave machine never auto-retries past a conflict.
 */
export function reportConflict(realPath: string, currentRev: string): void {
  patchEntry(realPath, { conflict: { currentRev, reportedAt: clock.now() } })
}

/** The card's outcome clears the report (U13). */
export function clearConflict(realPath: string): void {
  const entry = entries.get(realPath)
  if (!entry || !entry.conflict) return
  patchEntry(realPath, { conflict: null })
}

/** External-location grant needed — recorded for the U12 authorization card. */
export function recordGrantRequired(realPath: string): void {
  const entry = ensureEntry(realPath)
  patchEntry(realPath, { grantRequests: [...entry.grantRequests, { path: realPath, requestedAt: clock.now() }] })
}

export function clearGrantRequests(realPath: string): void {
  const entry = entries.get(realPath)
  if (!entry || entry.grantRequests.length === 0) return
  patchEntry(realPath, { grantRequests: [] })
}

/** A mini-input send is waiting for its result event (pending card, U9). */
export function setPendingInstruction(realPath: string, instruction: FileEditorPendingInstruction): void {
  patchEntry(realPath, { pendingInstruction: instruction })
}

/* ------------------------------------------------------------------ */
/* Engine-visible write lifecycle                                      */
/* ------------------------------------------------------------------ */

/** The engine claims the in-flight slot (guarded by `pendingWrite`). */
export function claimPendingWrite(realPath: string, promise: Promise<FileWriteTextResult>): void {
  const entry = ensureEntry(realPath)
  entry.pendingWrite = promise
}

export function releasePendingWrite(realPath: string): void {
  const entry = entries.get(realPath)
  if (entry) entry.pendingWrite = null
}

/* ------------------------------------------------------------------ */
/* Engine-only seams — useAutoSave.ts is the sole caller               */
/* ------------------------------------------------------------------ */

/** Engine timers run on the registry's clock (module-hosted, testable). */
export function engineTimerSet(fn: () => void, ms: number): unknown {
  return clock.setTimeout(fn, ms)
}

export function engineTimerClear(handle: unknown): void {
  if (handle !== null && handle !== undefined) clock.clearTimeout(handle)
}

export function engineNow(): number {
  return clock.now()
}

/** Mutate entry fields and re-emit (the engine's single state-write path). */
export function patchEngineState(realPath: string, patch: Partial<FileEditorEntry>): void {
  patchEntry(realPath, patch)
}

/** The in-flight write promise, when one exists (single-writer rule). */
export function getInFlightWrite(realPath: string): Promise<FileWriteTextResult> | null {
  return entries.get(realPath)?.pendingWrite ?? null
}

/** Mutable entry access for the engine's settle paths. */
export function getEntryMutable(realPath: string): FileEditorEntry | null {
  return entries.get(realPath) ?? null
}

/* ------------------------------------------------------------------ */
/* Test seams                                                          */
/* ------------------------------------------------------------------ */

/** Drop every entry, listener and timer (per-test isolation). */
export function __resetForTests(): void {
  for (const entry of entries.values()) clearEntryTimers(entry)
  entries.clear()
  listeners.clear()
  queueOnlyOrder.length = 0
}

/** Timer handles live on the entry — exposed so tests can assert them. */
export function __getTimersForTests(realPath: string): { debounce: unknown; retry: unknown; flash: unknown } {
  return ensureEntry(realPath).timers
}
