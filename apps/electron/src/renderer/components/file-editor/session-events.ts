/**
 * POO-450 (U7, interface D): the renderer-side bridge for the two TRANSIENT
 * session events the assistant side emits. The shared `SessionEvent` union
 * grows these members in U6 — until then the shapes live here as local types
 * and the bridge narrows runtime events with a type guard, dispatching by
 * realPath into the file editor registry.
 *
 * The bridge is reference-counted (each mounted FileEditorHost holds one
 * reference) so the two React roots never double-subscribe. Dispatch targets
 * that are not mounted yet simply find their events queued in the registry —
 * U6/U8 consume the queues.
 */

import type { FileEditChangeRecord, FileEditNotDone } from '@polo-ai/shared/protocol'
import * as fileEditorRegistry from './fileEditorRegistry'

/** Interface D: the assistant finished an `edit_file_at` turn on this file. */
export interface FileEditResultEvent {
  type: 'file_edit_result'
  sessionId: string
  toolUseId: string
  /** Realpath — the tool refuses anything but the named file, so this IS the key. */
  path: string
  status: 'applied' | 'partial' | 'nothing-to-do' | 'deferred' | 'blocked' | 'failed'
  changes?: FileEditChangeRecord[]
  notDone?: FileEditNotDone[]
  note?: string
  needsReply?: boolean
  points?: { point: string; done: number; notDone: number }[]
  rev?: string
  heldBy?: string
  appliedAfterWait?: boolean
  forkedPath?: string
}

/** Interface D: the assistant asks the sidebar to open a file. */
export interface OpenFileInSidebarEvent {
  type: 'open_file_in_sidebar'
  sessionId: string
  path: string
  title?: string
  toolUseId?: string
}

export type FileEditorQueuedEvent = FileEditResultEvent | OpenFileInSidebarEvent

/** Local narrowing guard — the shared union learns these types in U6. */
export function isFileEditorSessionEvent(event: unknown): event is FileEditorQueuedEvent {
  if (typeof event !== 'object' || event === null) return false
  const type = (event as { type?: unknown }).type
  return type === 'file_edit_result' || type === 'open_file_in_sidebar'
}

/** Route one bridge event into the registry (pure apart from registry state). */
export function dispatchFileEditorSessionEvent(event: FileEditorQueuedEvent): void {
  if (event.type === 'file_edit_result') {
    fileEditorRegistry.queueFileEditResult(event)
    return
  }
  // open_file_in_sidebar: the actual `browserArea.openFile({ sessionId, path,
  // title })` call is U8's wiring — until then the request is queued on the
  // target path so a later-mounted editor sees it.
  fileEditorRegistry.queueOpenFileRequest(event)
}

let activeUnsubscribe: (() => void) | null = null
let refCount = 0

/**
 * Subscribe to `onSessionEvent` for the two file-editor events. Returns a
 * release function; the subscription stays alive while any reference is held
 * and tears down with the last one.
 */
export function ensureFileEditorEventBridge(): () => void {
  refCount += 1
  if (!activeUnsubscribe) {
    const electronAPI = (window as unknown as { electronAPI?: { onSessionEvent?: (cb: (event: unknown) => void) => (() => void) | void } }).electronAPI
    const subscribe = electronAPI?.onSessionEvent
    if (typeof subscribe === 'function') {
      const teardown = subscribe((event: unknown) => {
        if (isFileEditorSessionEvent(event)) dispatchFileEditorSessionEvent(event)
      })
      activeUnsubscribe = typeof teardown === 'function' ? teardown : null
    }
  }
  let released = false
  return () => {
    if (released) return
    released = true
    refCount = Math.max(0, refCount - 1)
    if (refCount === 0) {
      activeUnsubscribe?.()
      activeUnsubscribe = null
    }
  }
}

/** Test seam: bridge subscription state (asserted via the release function). */
export function __bridgeRefCountForTests(): number {
  return refCount
}
