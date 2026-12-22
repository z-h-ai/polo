/**
 * POO-450 (U7, mechanism 4): the autosave state machine
 * `clean → dirty →(停手 1000ms)→ saving → written(clean) | failed`.
 *
 * The ENGINE lives at module level (timers and writes keep running after the
 * tab unmounts — 页签卸载不丢状态); `useAutoSave` is only the reactive binding
 * that mirrors registry state into React. All timing goes through the
 * registry's clock seam so tests drive it deterministically.
 *
 * Rules implemented here:
 * - 「还没写回的修改」= 当前序列化内容 ≠ 最近成功写回内容（字符串比较）。
 * - At most ONE in-flight write per file; changes typed during a write merge
 *   into the next one (a fresh 1s debounce after the write settles).
 * - Failures keep the content and show 「未保存」, retrying with backoff
 *   1/2/4…≤30s; any new change retries via the normal debounce path instead
 *   of waiting out the timer.
 * - `grant-required` (external location) → failed + grant request recorded
 *   for U12; `conflict` → failed + reported to the caller (no three-option
 *   card here — U13/U9 own it); neither auto-retries.
 * - Success shows 「已保存」 for 3 seconds, then hides it.
 */

import { useCallback, useSyncExternalStore } from 'react'
import type { FileWriteTextInput, FileWriteTextResult } from '@polo-ai/shared/protocol'
import * as fileEditorRegistry from './fileEditorRegistry'
import type { FileEditorRegistrySnapshot } from './fileEditorRegistry'

const SAVE_DEBOUNCE_MS = 1000
const RETRY_BACKOFF_BASE_MS = 1000
const RETRY_BACKOFF_MAX_MS = 30_000
const SAVED_FLASH_MS = 3000

/** Backoff schedule: 1/2/4…≤30s for attempt 1, 2, 3… */
export function backoffDelayMs(attempt: number): number {
  const shift = Math.max(0, attempt - 1)
  return Math.min(RETRY_BACKOFF_BASE_MS * 2 ** shift, RETRY_BACKOFF_MAX_MS)
}

/** The write surface the engine needs (window.electronAPI in production). */
export interface FileEditorWriteBridge {
  fileWriteText(input: FileWriteTextInput): Promise<FileWriteTextResult>
}

let bridgeForTests: FileEditorWriteBridge | null = null

/** Swap the write bridge in tests; null restores window.electronAPI. */
export function setFileEditorBridgeForTests(bridge: FileEditorWriteBridge | null): void {
  bridgeForTests = bridge
}

function writeBridge(): FileEditorWriteBridge {
  if (bridgeForTests) return bridgeForTests
  const electronAPI = (window as unknown as { electronAPI?: FileEditorWriteBridge }).electronAPI
  if (!electronAPI) throw new Error('file-editor: electronAPI.fileWriteText is unavailable')
  return electronAPI
}

/* ------------------------------------------------------------------ */
/* Engine                                                              */
/* ------------------------------------------------------------------ */

function clearTimer(handle: unknown): void {
  fileEditorRegistry.engineTimerClear(handle)
}

function armDebounce(realPath: string): void {
  const timers = fileEditorRegistry.__getTimersForTests(realPath)
  clearTimer(timers.debounce)
  timers.debounce = fileEditorRegistry.engineTimerSet(() => {
    timers.debounce = null
    runWrite(realPath)
  }, SAVE_DEBOUNCE_MS)
}

function armRetry(realPath: string, delayMs: number): void {
  const timers = fileEditorRegistry.__getTimersForTests(realPath)
  clearTimer(timers.retry)
  timers.retry = fileEditorRegistry.engineTimerSet(() => {
    timers.retry = null
    runWrite(realPath)
  }, delayMs)
}

/**
 * The editor reported new serialized content. Marks the file dirty and
 * (re)arms the stop-typing debounce; while a write is in flight the change
 * just waits in the registry and merges into the next write.
 */
export function notifyEditorContentChanged(realPath: string, content: string): void {
  fileEditorRegistry.setPendingContent(realPath, content)
  const snapshot = fileEditorRegistry.getSnapshot(realPath)
  if (!snapshot) return
  if (snapshot.savePhase === 'saving') return
  if (snapshot.savePhase !== 'dirty') {
    fileEditorRegistry.patchEngineState(realPath, { savePhase: 'dirty' })
  }
  const timers = fileEditorRegistry.__getTimersForTests(realPath)
  clearTimer(timers.retry)
  armDebounce(realPath)
}

/** Cancel pending timers and write the current content right now. */
export function flushEditorSave(realPath: string): Promise<void> {
  const timers = fileEditorRegistry.__getTimersForTests(realPath)
  clearTimer(timers.debounce)
  clearTimer(timers.retry)
  timers.debounce = null
  timers.retry = null
  return runWrite(realPath).then(() => undefined)
}

function buildWriteInput(realPath: string, content: string): FileWriteTextInput {
  const meta = fileEditorRegistry.getWriteMeta(realPath)
  const sessionId = fileEditorRegistry.getSessionId(realPath)
  return {
    path: realPath,
    content,
    ...(meta.baseRev ? { baseRev: meta.baseRev } : {}),
    eol: meta.eol,
    bom: meta.bom,
    reason: 'self-save',
    origin: { kind: 'user' },
    // P1-11: the handler ctx carries no session — the session-level location
    // grant lookup (「这次对话都允许」) keys off the request's sessionId.
    ...(sessionId ? { sessionId } : {}),
  }
}

/** Start the single allowed write for this file (no-op while one is in flight). */
function runWrite(realPath: string): Promise<FileWriteTextResult | null> {
  const snapshot = fileEditorRegistry.getSnapshot(realPath)
  const pending = fileEditorRegistry.getPendingContent(realPath)
  if (!snapshot || pending === null) return Promise.resolve(null)

  if (snapshot.savePhase === 'saving') {
    // Single-writer rule: never start a second write for the same file.
    return fileEditorRegistry.getInFlightWrite(realPath) ?? Promise.resolve(null)
  }
  if (snapshot.hasUnwrittenChanges === false) {
    // Nothing unwritten — a stray flush with no edit lands as clean.
    if (snapshot.savePhase === 'dirty') {
      fileEditorRegistry.patchEngineState(realPath, { savePhase: 'clean' })
    }
    return Promise.resolve(null)
  }

  const content = pending
  fileEditorRegistry.patchEngineState(realPath, {
    savePhase: 'saving',
    failure: null,
    savingStartedAt: fileEditorRegistry.engineNow(),
  })
  let promise: Promise<FileWriteTextResult>
  try {
    promise = writeBridge().fileWriteText(buildWriteInput(realPath, content))
  } catch {
    // The bridge itself is broken (programming error): settle as a plain
    // failure without retrying — a retry would just throw inside a timer.
    fileEditorRegistry.releasePendingWrite(realPath)
    fileEditorRegistry.patchEngineState(realPath, {
      savePhase: 'failed',
      failure: { kind: 'write-failed', message: 'bridge unavailable' },
      savingStartedAt: null,
      savedFlashVisible: false,
    })
    return Promise.resolve(null)
  }
  fileEditorRegistry.claimPendingWrite(realPath, promise)
  promise.then(
    (result) => settleWrite(realPath, content, result),
    () => {
      // The structured-result contract means expected outcomes ride the
      // return value; a rejection is a transport fault — surface it as a
      // generic io-error and let the backoff retry.
      settleWrite(realPath, content, { status: 'io-error', operation: 'write', errno: null })
    },
  )
  return promise
}

function settleWrite(realPath: string, writtenContent: string, result: FileWriteTextResult): void {
  fileEditorRegistry.releasePendingWrite(realPath)

  if (result.status === 'written') {
    const pending = fileEditorRegistry.getPendingContent(realPath)
    const merged = pending !== null && pending !== writtenContent
    fileEditorRegistry.patchEngineState(realPath, {
      savePhase: merged ? 'dirty' : 'clean',
      failure: null,
      retryAttempt: 0,
      savingStartedAt: null,
      savedFlashVisible: true,
      lastWrittenContent: writtenContent,
      lastWrittenRev: result.rev,
    })
    if (merged) {
      armDebounce(realPath)
    } else {
      const timers = fileEditorRegistry.__getTimersForTests(realPath)
      clearTimer(timers.flash)
      timers.flash = fileEditorRegistry.engineTimerSet(() => {
        timers.flash = null
        fileEditorRegistry.patchEngineState(realPath, { savedFlashVisible: false })
      }, SAVED_FLASH_MS)
    }
    return
  }

  const failure = failureFromResult(result)
  fileEditorRegistry.patchEngineState(realPath, {
    savePhase: 'failed',
    failure,
    savingStartedAt: null,
    savedFlashVisible: false,
  })
  if (result.status === 'conflict') {
    // 上报给调用方（registry 队列），三选一卡由 U13/U9 接。
    fileEditorRegistry.reportConflict(realPath, result.currentRev)
  }
  if (result.status === 'grant-required') {
    fileEditorRegistry.recordGrantRequired(realPath)
  }
  if (shouldAutoRetry(result)) {
    const attempt = (fileEditorRegistry.getEntryMutable(realPath)?.retryAttempt ?? 0) + 1
    fileEditorRegistry.patchEngineState(realPath, { retryAttempt: attempt })
    armRetry(realPath, backoffDelayMs(attempt))
  }
}

function failureFromResult(result: FileWriteTextResult): fileEditorRegistry.FileEditorSaveFailure {
  switch (result.status) {
    case 'conflict':
      return { kind: 'conflict', currentRev: result.currentRev }
    case 'grant-required':
      return { kind: 'grant-required' }
    case 'refused':
      return { kind: 'refused', reason: result.reason }
    case 'io-error':
      return { kind: 'io-error', operation: result.operation, errno: result.errno }
    default:
      return { kind: 'write-failed', message: 'unknown result' }
  }
}

/**
 * Backoff retries cover transient OS failures (io-error — e.g. a read-only
 * disk recovers, UEE-25). `refused` is a policy verdict on the same content —
 * retrying it verbatim cannot succeed, so it recovers only through a NEW
 * change (the notify path retries immediately). Conflict and grant-required
 * need a USER decision first (U13/U12) and never burn the loop.
 */
function shouldAutoRetry(result: FileWriteTextResult): boolean {
  return result.status === 'io-error'
}

/* ------------------------------------------------------------------ */
/* Reactive binding                                                    */
/* ------------------------------------------------------------------ */

/**
 * Mirror the file's autosave registry state into React. Returns the registry
 * snapshot (null while the file has no entry yet); consumers derive the
 * header status from `savePhase` / `savedFlashVisible` / `failure`.
 */
export function useAutoSave(realPath: string | null): FileEditorRegistrySnapshot | null {
  const subscribe = useCallback(
    (onChange: () => void) => (realPath ? fileEditorRegistry.subscribe(realPath, onChange) : () => {}),
    [realPath],
  )
  const getSnapshot = useCallback(
    () => (realPath ? fileEditorRegistry.getSnapshot(realPath) : null),
    [realPath],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/* ------------------------------------------------------------------ */
/* Test seams                                                          */
/* ------------------------------------------------------------------ */

/** Clear every registry entry + restore the default clock/bridge. */
export function __resetAutoSaveForTests(): void {
  fileEditorRegistry.__resetForTests()
  setFileEditorBridgeForTests(null)
}
