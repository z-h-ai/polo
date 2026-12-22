/**
 * POO-450 (U8) — the mount wrapper the three host surfaces use. It wraps a
 * viewer in a FileEditorHost, renders the file-area anchored layer (mini
 * input card / 「正在改…」 pending card — inside this DOM, never a body
 * portal), and owns the send routing:
 *
 * - main window: the shell context's `onSendMessage` — App.handleSendMessage
 *   carries the assembled `fileEditSend` as its trailing 8th parameter;
 * - popout window (no shell provider): the same assembled params go straight
 *   to `electronAPI.sendMessage` (interface C: plain text only);
 * - no conversation bound (the project-file no-session overlay): the first
 *   send creates a visible ordinary session through the shell's
 *   `onCreateSession(workspaceId)` and sends into it.
 *
 * Without this wrapper (or with the capability matrix refusing), nothing
 * renders: idle viewer DOM stays byte-identical (UEE-33).
 */

import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { ReactNode, RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { useSetAtom, useStore } from 'jotai'
import { toast } from 'sonner'
import { classifyFile } from '@polo-ai/ui'
import { fileSelectionDraftRefsAtomFamily, fileSelectionDraftTargetAtomFamily } from '@/atoms/file-selection-draft'
import { clearBrowserAreaFlashAtom, flashBrowserAreaTabAtom, areaKey } from '@/atoms/browser-area'
import { BROWSER_AREA_FLASH_MS } from '@/hooks/use-browser-area-sync'
import { useOptionalAppShellContext } from '@/context/AppShellContext'
import { FileEditorHost } from './FileEditorHost'
import { useFileEditorContext } from './FileEditorContext'
import { AnchoredLayer } from './AnchoredLayer'
import { MiniInputCard, computeMiniInputPosition } from './MiniInputCard'
import { PendingCard } from './PendingCard'
import { AiResultLayer } from './AiResultLayer'
import { ProjectFileSyncCards } from './ProjectFileSyncCards'
import { FileWriteGrantCards } from './FileWriteGrantCards'
import { countActiveChangeRecords } from './ai-change-model'
import * as fileEditorRegistry from './fileEditorRegistry'
import type { FileEditorMountOptions, UseFileEditorHooks } from './useFileEditor'
import type { FileEditorSendBridge } from './send-instruction'
import type { FileEditorFormat } from './file-selection'
import { consumeFileSelectionHandoff, offerFileSelectionHandoff, clearFileSelectionHandoff } from './pending-handoff'
import { toFileSelectionReference } from './file-selection'

/**
 * The FileEditorFormat for a non-office preview path — markdown edits as
 * markdown, pdf references only, the text family (code/text/json) edits as
 * plain text, everything else (image/html) is out of scope ('other').
 */
export function localPreviewFormat(path: string): FileEditorFormat {
  const classification = /\.html?$/i.test(path) ? { type: null } : classifyFile(path)
  switch (classification.type) {
    case 'markdown': return 'markdown'
    case 'pdf': return 'pdf'
    case 'text':
    case 'code':
    case 'json': return 'text'
    default: return 'other'
  }
}

export interface FileEditorMountProps {
  /** Mount options (realPath/fileName/format/project?/projectPolicy?/planMode?). */
  options: FileEditorMountOptions
  /** The conversation this surface belongs to (absent on the overlay). */
  sessionId?: string
  /** The workspace for the no-session creation path + lease scope. */
  workspaceId?: string | null
  children: ReactNode
}

/**
 * Assemble the send bridge (interface C). The mount wires the shell's
 * onSendMessage (8th trailing parameter) or the popout's direct
 * electronAPI.sendMessage; `resolveSessionId` binds a NEW visible session on
 * the first send when none is bound.
 */
function useFileEditorSendBridge(sessionId: string | undefined, workspaceId: string | null | undefined): {
  onSendInstruction: FileEditorSendBridge
  resolveSessionId: () => Promise<string | null>
} {
  const shell = useOptionalAppShellContext()
  const createdSessionIdRef = useRef<string | null>(null)

  const resolveSessionId = useCallback(async (): Promise<string | null> => {
    if (sessionId) return sessionId
    if (createdSessionIdRef.current) return createdSessionIdRef.current
    if (!shell?.onCreateSession || !workspaceId) return null
    // 新建可见普通会话 — the shell path adds it to the sessions list; the
    // window's active conversation does not switch (the send lands there and
    // the user sees it in the list/area).
    const session = await shell.onCreateSession(workspaceId)
    createdSessionIdRef.current = session.id
    return session.id
  }, [sessionId, shell, workspaceId])

  const onSendInstruction = useCallback<FileEditorSendBridge>(async (request) => {
    if (shell?.onSendMessage) {
      // Main window: the 7 legacy positional params stay untouched; the
      // fileEditSend rides the trailing 8th (interface C).
      await shell.onSendMessage(
        request.sessionId,
        request.message,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        request.fileEditSend,
      )
      return
    }
    // Popout window (no shell provider): the same assembled params, direct
    // plain-text send.
    const api = (window as unknown as {
      electronAPI?: {
        sendMessage?: (sessionId: string, message: string, attachments?: unknown[], stored?: unknown[], options?: unknown) => Promise<void>
      }
    }).electronAPI
    if (!api?.sendMessage) throw new Error('file-editor: no send channel in this window')
    await api.sendMessage(request.sessionId, request.message, [], [], {
      ...(request.fileEditSend.fileEdit ? { fileEdit: request.fileEditSend.fileEdit } : {}),
      ...(request.fileEditSend.fileSelectionReferences
        ? { fileSelectionReferences: request.fileEditSend.fileSelectionReferences }
        : {}),
    })
  }, [shell])

  return { onSendInstruction, resolveSessionId }
}

/** The anchored layer content: the mini input while a selection is live, the
 * 「正在改…」 card while its result event is pending (发送后原地变). U9: both
 * yield to the result-position surfaces (result/compare/failure/plan-mode/
 * review cards, the fork notice and the no-result notice). */
function FileEditorCards({ containerRef }: { containerRef: RefObject<HTMLElement | null> }) {
  const editor = useFileEditorContext()
  const pending = editor.snapshot?.pendingInstruction ?? null
  const anchor = editor.selectionAnchor
  const surfaceUp = editor.ai.surface.kind !== 'none'
    || (editor.snapshot?.forkNotice ?? null) !== null
    || (editor.snapshot?.noResultNotice ?? null) !== null
  const showInput = editor.currentSelection !== null && editor.policy.pointAndSay && pending === null && !surfaceUp
  const showPending = pending !== null && anchor !== null && !surfaceUp
  // P3: the typed instruction survives the pending-card round-trip — a
  // FAILED send clears the pending card and remounts this input with the
  // draft (保留输入); a successful send or an explicit close drops it.
  const draftRef = useRef('')
  const handleDraftChange = useCallback((draft: string) => {
    draftRef.current = draft
  }, [])

  const handleSend = useCallback((userText: string) => {
    void editor.sendInstruction({ userText, selection: editor.currentSelection })
      .then(() => { draftRef.current = '' })
      .catch((error) => {
        console.error('file-editor: send failed:', error)
        // The pending card is cleared by the send entry; the mini input
        // remounts with the kept draft — the user can retry or hand off.
      })
  }, [editor])

  const handleClose = useCallback(() => {
    draftRef.current = ''
    editor.clearSelection()
  }, [editor])

  // The handoff offer: while the mini input is open, the live selection is
  // consumable by the composer's focus watcher (点击主输入框带入引用).
  const store = useStore()
  const setDraftRefs = useSetAtom(fileSelectionDraftRefsAtomFamily(editor.options.sessionId ?? ''))
  useEffect(() => {
    if (!showInput || !editor.currentSelection) {
      clearFileSelectionHandoff()
      return
    }
    offerFileSelectionHandoff({
      sessionId: editor.options.sessionId ?? null,
      reference: toFileSelectionReference(editor.currentSelection),
      target: {
        path: editor.options.realPath,
        fileName: editor.options.fileName,
        ...(editor.options.project ? { project: editor.options.project } : {}),
      },
      userText: '',
    })
    return () => { clearFileSelectionHandoff() }
  }, [showInput, editor.currentSelection, editor.options, store, setDraftRefs])

  // The composer focus watcher: focusing the main input consumes the offer —
  // the reference joins the composer's draft chips, the target joins the
  // send target draft, and the mini input closes (selection clears; what the
  // user typed follows via craft:insert-text when there is text).
  useEffect(() => {
    if (!showInput) return
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as HTMLElement | null
      if (!target || !target.closest('[data-composer-input]')) return
      const handoff = consumeFileSelectionHandoff()
      if (!handoff) return
      const draftSessionId = editor.options.sessionId ?? handoff.sessionId
      if (draftSessionId) {
        const family = fileSelectionDraftRefsAtomFamily(draftSessionId)
        store.set(family, [...store.get(family), handoff.reference])
        store.set(fileSelectionDraftTargetAtomFamily(draftSessionId), handoff.target)
        if (handoff.userText.trim()) {
          window.dispatchEvent(new CustomEvent('craft:insert-text', { detail: { text: handoff.userText, sessionId: draftSessionId } }))
        }
      }
      editor.clearSelection()
    }
    window.addEventListener('focusin', onFocusIn, true)
    return () => { window.removeEventListener('focusin', onFocusIn, true) }
  }, [showInput, editor, store])

  if (!showInput && !showPending) return null
  return (
    <AnchoredLayer containerRef={containerRef}>
      {(layerRect) => (showPending
        ? (
            <div
              className="pointer-events-auto absolute"
              style={pendingCardStyle(containerRef.current, anchor, layerRect)}
            >
              <PendingCard point={pending?.point} />
            </div>
          )
        : (
            <MiniInputCard
              containerRef={containerRef}
              areaRect={layerRect}
              anchor={anchor}
              onSend={handleSend}
              onClose={handleClose}
              initialValue={draftRef.current}
              onDraftChange={handleDraftChange}
            />
          ))}
    </AnchoredLayer>
  )
}

/** Position the pending card the same way the MiniInputCard positions itself
 * (below the anchor → flip above → clamp into the file area). */
function pendingCardStyle(
  container: HTMLElement | null,
  anchor: { element?: HTMLElement | null; rect?: { left: number; right: number; top: number; bottom: number } | null } | null,
  layerRect: { width: number; height: number } | null,
): React.CSSProperties {
  const position = computeMiniInputPosition(container, anchor, 320, 40)
  if (!position || !layerRect) return { visibility: 'hidden' }
  return { left: position.left, top: Math.min(position.top, Math.max(8, layerRect.height - 48)) }
}

/**
 * U9 (mechanism 5): the file-area root's ⌘Z capture — undo the most recent
 * assistant change set through the inverse-op engine, NOT the editor's own
 * undo. Capture-phase keydown on the area container; it stays out of the way
 * whenever focus sits in an element that manages its own undo (inputs,
 * textareas, contentEditable — the U10 editors) and, until those editors
 * exist, only intercepts for the office/pdf formats at all.
 */
function CmdZCapture({ containerRef }: { containerRef: RefObject<HTMLElement | null> }) {
  const { t } = useTranslation()
  const editor = useFileEditorContext()
  const editorRef = useRef(editor)
  editorRef.current = editor

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey) return
      if (event.key.toLowerCase() !== 'z') return
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      const current = editorRef.current
      if (!current.ai.cmdZEligible) return
      const changeSets = fileEditorRegistry.getSnapshot(current.realPath)?.changeSets ?? []
      if (countActiveChangeRecords(changeSets) === 0) return
      event.preventDefault()
      event.stopPropagation()
      void current.ai.undoLatestChangeSet().then((performed) => {
        if (!performed) toast.error(t('fileEditor.undo.failed'))
      })
    }
    container.addEventListener('keydown', onKeyDown, true)
    return () => container.removeEventListener('keydown', onKeyDown, true)
  }, [containerRef, t])

  return null
}

export function FileEditorMount({ options, sessionId, workspaceId, children }: FileEditorMountProps) {
  const areaRef = useRef<HTMLDivElement | null>(null)
  const { onSendInstruction, resolveSessionId } = useFileEditorSendBridge(sessionId, workspaceId)
  // The mount-point options gain the surface's session/workspace ids (U7's
  // FileEditorMountOptions shape); memoized so the controller's
  // realPath-only effect deps stay stable.
  const hostOptions = useMemo<FileEditorMountOptions>(() => ({
    ...options,
    ...(sessionId ? { sessionId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  }), [options, sessionId, workspaceId])
  return (
    <FileEditorHost options={hostOptions} onSendInstruction={onSendInstruction} resolveSessionId={resolveSessionId}>
      <div className="relative h-full min-h-0 w-full" ref={areaRef}>
        {children}
        <FileEditorCards containerRef={areaRef} />
        <AiResultLayer containerRef={areaRef} />
        <ProjectFileSyncCards containerRef={areaRef} />
        <FileWriteGrantCards containerRef={areaRef} />
        <CmdZCapture containerRef={areaRef} />
        <AppliedAfterWaitNotice sessionId={sessionId} workspaceId={workspaceId} />
      </div>
    </FileEditorHost>
  )
}

/**
 * U13 礼让收口: when a deferred assistant write APPLIES (the lease freed),
 * the result card opens through the normal event path — this adds the
 * SYSTEM notification (showNotification, the useNotifications precedent)
 * and the hosting tab's attention flash (the FLASH_TAB mark, best-effort:
 * absent tabId/area mirror = no flash).
 */
function AppliedAfterWaitNotice({ sessionId, workspaceId }: { sessionId?: string; workspaceId?: string | null }) {
  const { t } = useTranslation()
  const editor = useFileEditorContext()
  const snapshot = editor.snapshot
  const store = useStore()
  const flashTab = useSetAtom(flashBrowserAreaTabAtom)
  const clearFlash = useSetAtom(clearBrowserAreaFlashAtom)
  const seenRef = useRef<string | null>(null)

  useEffect(() => {
    const events = snapshot?.queuedEvents ?? []
    const newest = events.length > 0 ? events[events.length - 1] : null
    if (!newest || newest.type !== 'file_edit_result') return
    if (!newest.appliedAfterWait) return
    const marker = `${newest.toolUseId}:${newest.path}`
    if (seenRef.current === marker) return
    seenRef.current = marker
    const name = newest.path.replaceAll('\\', '/').split('/').pop() ?? newest.path
    const api = (window as unknown as {
      electronAPI?: { showNotification?: (title: string, body: string, workspaceId: string, sessionId: string) => Promise<void> }
    }).electronAPI
    if (api?.showNotification && workspaceId && sessionId) {
      void api.showNotification(
        t('fileEditor.notify.appliedTitle'),
        t('fileEditor.notify.appliedBody', { name }),
        workspaceId,
        sessionId,
      ).catch(() => { /* best-effort */ })
    }
    // 页签闪烁 — the tab id rides only mounts that know it (the project tab;
    // the no-session overlay skips). The mark expires like Main's own pings.
    const tabId = editor.options.tabId
    if (tabId && sessionId) {
      const payloadWorkspaceId = workspaceId ?? null
      try {
        flashTab({ workspaceId: payloadWorkspaceId, remoteWorkspaceId: null, sessionId, tabId })
        const areaKeyOfFlash = areaKey(payloadWorkspaceId, sessionId)
        window.setTimeout(() => {
          clearFlash({ key: areaKeyOfFlash, tabId })
        }, BROWSER_AREA_FLASH_MS)
      } catch {
        // No area mirror in this root — the flash is best-effort.
      }
    }
  }, [snapshot, t, workspaceId, sessionId, flashTab, clearFlash, editor.options.tabId])
  return null
}
