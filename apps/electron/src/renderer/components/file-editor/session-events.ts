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
import * as projectFileSync from './useProjectFileSync'

/** Interface D: the assistant finished an `edit_file_at` turn on this file. */
export interface FileEditResultEvent {
  type: 'file_edit_result'
  sessionId: string
  toolUseId: string
  /** Realpath — the tool refuses anything but the named file, so this IS the key. */
  path: string
  status: 'applied' | 'partial' | 'nothing-to-do' | 'deferred' | 'blocked' | 'failed'
  /** P2: WHY blocked/failed — the failure card maps it to the specific copy
   * (非点名文件 / 需位置授权 / 仅管理员可改 / lease-timeout). */
  reason?: string
  changes?: FileEditChangeRecord[]
  notDone?: FileEditNotDone[]
  note?: string
  needsReply?: boolean
  points?: { point: string; done: number; notDone: number }[]
  rev?: string
  heldBy?: string
  appliedAfterWait?: boolean
  forkedPath?: string
  /** R5 H4 (G4-b): the trusted-side fire-and-forget publish's settled
   * outcome as a pure RECEIPT — status is reused 'applied' and NO card
   * payload rides along (changes/notDone/note/needsReply/points/rev absent).
   * The intake below advances ONLY the sync knowledge: never queued, never
   * re-opens the result card, never clears the queue. */
  publishOutcome?: 'published' | 'retry' | 'conflict'
  /** R7 H4: a 'published' receipt carries the sha256 of the bytes the
   * trusted side ACTUALLY uploaded — the receipt's knowledge advances are
   * gated on the registry's writtenRev EQUALING it. Absent on
   * retry/conflict (nothing landed) — and an absent checksum on 'published'
   * never advances the publish knowledge (fail-safe: the 60s recheck's
   * confirmServerBytes chain owns the verdict instead). */
  publishedChecksumSha256?: string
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

/**
 * The `browserArea.openFile` the interface-D contract names. Best-effort: the
 * API is absent in hosts without the browser area (older builds) — the event
 * stays queued for a later-mounted editor either way.
 */
function openInSidebar(event: { sessionId?: string; path: string; title?: string }): void {
  if (!event.sessionId) return
  const api = (window as unknown as {
    electronAPI?: { browserArea?: { openFile?: (input: { sessionId: string; path: string; title?: string }) => Promise<unknown> } }
  }).electronAPI
  void api?.browserArea?.openFile?.({
    sessionId: event.sessionId,
    path: event.path,
    ...(event.title ? { title: event.title } : {}),
  })?.catch((error: unknown) => {
    console.error('file-editor: open_file_in_sidebar rejected:', error)
  })
}

/** Route one bridge event into the registry (pure apart from registry state). */
export function dispatchFileEditorSessionEvent(event: FileEditorQueuedEvent): void {
  if (event.type === 'file_edit_result') {
    // R5 H4 (G4-b): a publish receipt is NOT a result event — it carries no
    // card payload and must not touch the result surface at all (不重开结果
    // 卡、不清队列、不动 pending 语义). It only advances the sync knowledge.
    if (event.publishOutcome) {
      projectFileSync.noteTrustedPublishReceipt(event.path, event.publishOutcome, event.publishedChecksumSha256)
      return
    }
    fileEditorRegistry.queueFileEditResult(event)
    // R5 H2 (S2): an applied/partial ai-edit's bytes are the TRUSTED side's
    // upload job — mark the sync entry assistant-owned so no renderer publish
    // path (leave-file detach / pagehide flush / debounce / retry chip)
    // CASes them with the stale pre-edit revision while the trusted upload
    // may still be in flight (the journal is a single namespace; a renderer
    // entry would overwrite the trusted one). A fork event wrote a DIFFERENT
    // file — the named file's bytes did not move, so its entry is not marked.
    // The flag flips back on the next user-source write (self-save settle /
    // undo / restore / merge / revert / retry) and clears on the server's
    // confirmation.
    if ((event.status === 'applied' || event.status === 'partial') && event.forkedPath === undefined) {
      projectFileSync.markAssistantOwnedWrite(event.path)
    }
    // F-B redesign (P1-1): the event's `rev` is NOT adopted as publish
    // knowledge anymore. The trusted-side project publish is fire-and-forget
    // (file-edit-grant.ts): on conflict the journal keeps the entry and the
    // renderer is NEVER told — an unconditional adoption asserted 「已发布」
    // that could be false, and the recheck then judged clean and silently
    // re-fetched over the assistant's unpublished bytes (UEE-26 三选一不
    // 出现). Publish knowledge now advances ONLY on the server's own
    // confirmation (runRecheck's confirmServerBytes / the publish probe's
    // dedupe), which re-decides this exact case correctly both ways.
    // U9 rule 3 (fork): the applied turn wrote a FORK — the original file the
    // user asked on must hear about it (its pending card closes and the
    // 「已另出一份新文件」 notice takes its place) and the fork opens as its
    // own tab. The event itself routes to the fork's path (a different
    // registry entry), so the notice rides this explicit side-channel.
    if (event.forkedPath) {
      fileEditorRegistry.notifyForkOpenRequest({ sessionId: event.sessionId, path: event.forkedPath })
      openInSidebar({ sessionId: event.sessionId, path: event.forkedPath })
    }
    return
  }
  // open_file_in_sidebar (interface D): the renderer opens the file via the
  // existing browserArea.openFile — a fork-named file additionally closes the
  // asking file's pending card with the fork notice (U9 rule 3).
  fileEditorRegistry.queueOpenFileRequest(event)
  if (isOpenFileEventFork(event)) {
    fileEditorRegistry.notifyForkOpenRequest({ sessionId: event.sessionId, path: event.path })
  }
  openInSidebar(event)
}

/**
 * The fork marker the trusted side bakes into fork file names
 * (`<stem>（助手的版本）<ext>`). The `open_file_in_sidebar` event carries no
 * explicit fork flag, so the NAME is the signal.
 */
export function isOpenFileEventFork(event: { path: string }): boolean {
  const name = event.path.replaceAll('\\', '/').split('/').pop() ?? event.path
  return name.includes('（助手的版本）')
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
