/**
 * POO-450 (U7): the editor-facing orchestration hook behind FileEditorHost.
 *
 * Mount lifecycle:
 * 1. register the realPath in the file editor registry (state survives
 *    unmount — a remount restores instead of re-reading);
 * 2. hold a reference on the session-event bridge while mounted;
 * 3. load the baseline — when a write is already in flight the initial read
 *    WAITS for it (挂载时在途写等待：读排队在锁后) — and records content,
 *    rev, EOL/BOM and the describe verdict in the registry;
 * 4. resolve the capability policy (mechanism 1) from format × describe ×
 *    mount-provided project/lease inputs.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FileEditRequest, FileEditResponse, PcEditLeaseDto } from '@polo-ai/shared/protocol'
import { resolveFileEditorPolicy } from './editability'
import type { FileEditorPolicy, FileEditorPolicyInput } from './editability'
import { notifyEditorContentChanged, flushEditorSave } from './useAutoSave'
import * as fileEditorRegistry from './fileEditorRegistry'
import type { FileEditorDescribeInfo, FileEditorRegistrySnapshot } from './fileEditorRegistry'
import { useEditLease } from './useEditLease'
import type { EditLeaseController, EditLeaseScope, EditLeaseState } from './useEditLease'
import { ensureFileEditorEventBridge } from './session-events'
import { useProjectFileSync, getSnapshot as getSyncSnapshot } from './useProjectFileSync'
import type { ProjectFileSyncController } from './useProjectFileSync'
import { sendFileEditInstruction } from './send-instruction'
import type { FileEditorSendBridge } from './send-instruction'
import type { FileEditInstructionTarget } from './build-instruction'
import type { FileEditorFormat, FileSelection } from './file-selection'
import type { FileSelectionAnchorHint } from '@polo-ai/ui/file-editor'
import { useAiResultSurface } from './useAiResultSurface'
import type { AiResultSurfaceController } from './useAiResultSurface'

/** What a mount point (U8) provides to FileEditorHost. */
export interface FileEditorMountOptions {
  realPath: string
  fileName: string
  format: FileEditorFormat
  project?: { productSpaceId: string; projectId: string; assetId: string }
  sessionId?: string
  workspaceId?: string
  /**
   * Capability-matrix inputs a mount knows better than the describe call —
   * U8/U12 wire them. The lease itself is U12's `useEditLease` controller
   * driven by the U3 `pc:editLease` outcomes; mounts do not pass it in.
   */
  projectPolicy?: {
    fileEditPolicy?: 'everyone' | 'managers'
    myRole?: 'owner' | 'manager' | 'member'
    assetStatus?: string
    trashedAt?: string | null
  }
  /** Session is in plan (safe) mode — sends go out, the assistant writes nothing. */
  planMode?: boolean
  /** The office viewer fell back to the extracted-text version. */
  officeRenderFallback?: boolean
  /**
   * U13: the hosting tab's id (the project tab passes it) — feeds the
   * appliedAfterWait attention flash; absent mounts skip the flash.
   */
  tabId?: string
  /**
   * D6 (staging acceptance): the tab recheck's OWN `pcGetAsset
   * includeEditLease` read — fed INTO the lease controller so its state
   * stays the single source (the controller's mount refresh answers the same
   * call once; the recheck re-reads every 60s while the tab lives). Absent
   * mounts (session/local files, the overlay) run on the controller's own
   * reads as before.
   */
  observedEditLease?: PcEditLeaseDto | null
  /**
   * D6: the lease state published UP to the host surface (the project tab's
   * 「XX 正在编辑」 banner reads it in the top notice slot). Optional —
   * mounts without it behave exactly as before.
   */
  onLeaseStateChange?: (state: EditLeaseState) => void
}

export interface FileEditorController {
  options: FileEditorMountOptions
  /** Capability matrix verdict (mechanism 1). */
  policy: FileEditorPolicy
  /** Registry snapshot — autosave state, change sets, conflict, queues. */
  snapshot: FileEditorRegistrySnapshot | null
  /** 'loading' until the baseline (read or restore) is available. */
  status: 'loading' | 'ready'
  /**
   * U12: the edit-lease controller for project files (`dormant` on session /
   * local files — every call is a no-op there). Direct-edit focus calls
   * `requestForDirectEdit()`, point-and-say acquires inside `sendInstruction`.
   */
  lease: EditLeaseController
  /** U8: mount identity — the FileSelection every adapter emits carries it. */
  realPath: string
  fileName: string
  /** U8: the capability verdict the viewer adapters gate on. */
  selectionAllowed: boolean
  /**
   * U8: the live captured selection (null = none). The viewer adapters write
   * it through `setSelection`; the mini input renders from it and sends with
   * it; Esc clears it.
   */
  currentSelection: FileSelection | null
  /** Bumped on every selection set/clear — stale-closure guard for adapters. */
  selectionVersion: number
  /** The anchor hint of the live selection (where the card sits). */
  selectionAnchor: FileSelectionAnchorHint | null
  /** Capture a selection (viewer adapters; opt-in — no context, no writes). */
  setSelection(selection: FileSelection, hint?: FileSelectionAnchorHint): void
  /** Drop the live selection (adapter teardown / Esc / after handoff). */
  clearSelection(): void
  /** Current serialized editor content (registry truth, not React state). */
  getContent(): string | null
  /** Feed new serialized content — dirties the file and drives autosave. */
  setContent(content: string): void
  /** Write immediately (bypasses the 1s debounce). */
  flushSave(): Promise<void>
  /**
   * Point-and-say send. With no bound session, the mount's `resolveSessionId`
   * hook (U8: the project-file overlay's onCreateSession flow) binds one
   * first; without either, this throws.
   */
  sendInstruction(input: { userText: string; selection?: FileSelection | null; forkOnWrite?: boolean }): Promise<void>
  /**
   * U9: the transient result-surface controller — the result/compare/failure/
   * plan-mode cards and the review checklist state machine, the change
   * highlight lifecycle, the undo actions and the ⌘Z gate.
   */
  ai: AiResultSurfaceController
  /**
   * U13: the project-file sync controller — debounced/ immediate publishes,
   * the CAS-conflict three-option state and its resolutions. Non-project
   * mounts get an inert snapshot (hasProject false).
   */
  sync: ProjectFileSyncController
  /**
   * U9: the active assistant-change highlight (the UI viewer slice's optional
   * member) — adapters reveal + mark from it; null when nothing is marked.
   */
  changeHighlight: AiResultSurfaceController['highlight']
}

interface FileEditorLoadBridge {
  fileEdit(request: FileEditRequest): Promise<FileEditResponse>
}

function loadBridge(): FileEditorLoadBridge {
  const electronAPI = (window as unknown as { electronAPI?: unknown }).electronAPI
  if (!electronAPI || typeof (electronAPI as FileEditorLoadBridge).fileEdit !== 'function') {
    throw new Error('file-editor: electronAPI.fileEdit is unavailable')
  }
  return electronAPI as FileEditorLoadBridge
}

function describeToInfo(result: Extract<FileEditResponse, { op: 'describe' }>['result']): FileEditorDescribeInfo {
  return {
    kind: result.kind,
    textEditable: result.textEditable,
    ...(result.notEditableReason ? { notEditableReason: result.notEditableReason } : {}),
    writeScope: result.writeScope,
    sizeBytes: result.sizeBytes,
    rev: result.rev,
  }
}

export interface UseFileEditorHooks {
  /** Send bridge from the mount point (U8 wires the shell context). */
  onSendInstruction?: FileEditorSendBridge
  /**
   * U8: resolve a session at SEND time — the project-file overlay mounts with
   * no conversation and creates one through the shell's onCreateSession on
   * the first point-and-say (the new session is a visible ordinary session).
   */
  resolveSessionId?: () => Promise<string | null> | string | null
}

export function useFileEditor(options: FileEditorMountOptions, hooks: UseFileEditorHooks = {}): FileEditorController {
  const { realPath, fileName, format, project, projectPolicy, planMode, officeRenderFallback } = options
  const onSendInstructionRef = useRef(hooks.onSendInstruction)
  onSendInstructionRef.current = hooks.onSendInstruction
  const resolveSessionIdRef = useRef(hooks.resolveSessionId)
  resolveSessionIdRef.current = hooks.resolveSessionId

  // Register + bridge + initial load. realPath is the only dependency that
  // re-runs this: the rest of the options are stable per mount point.
  useEffect(() => {
    fileEditorRegistry.register(realPath, { ...(options.sessionId ? { sessionId: options.sessionId } : {}) })
    const releaseBridge = ensureFileEditorEventBridge()
    let cancelled = false

    const run = async () => {
      try {
        const restored = fileEditorRegistry.tryRestore(realPath)
        if (restored) {
          // 页签卸载不丢状态 — the registry already holds a baseline; restore
          // it instead of re-reading blindly. P1-8: the file may have changed
          // while the tab was closed (a deferred assistant edit landed), so a
          // CLEAN file compares the registry rev against the disk (one
          // describe): a mismatch re-reads the disk and resyncs. With
          // unwritten changes the stale rev is KEPT — the next self-save
          // fails its CAS check and lands in the three-option conflict
          // (UEE-20), never silently overwriting the newer bytes.
          const hasUnwritten = fileEditorRegistry.hasUnwrittenChanges(
            restored.content,
            fileEditorRegistry.getPendingContent(realPath),
          )
          if (hasUnwritten) {
            fileEditorRegistry.markLoaded(realPath, {
              content: restored.content,
              rev: restored.rev,
              eol: restored.eol,
              bom: restored.bom,
              describe: fileEditorRegistry.getSnapshot(realPath)?.describe ?? null,
            })
            return
          }
          let diskRev: string | null = null
          try {
            const describeResponse = await loadBridge().fileEdit({ op: 'describe', path: realPath })
            if (cancelled) return
            if (describeResponse.op === 'describe') {
              diskRev = describeResponse.result.rev
            }
          } catch {
            // A failed describe keeps the restored baseline verbatim.
          }
          if (cancelled) return
          if (diskRev && diskRev !== restored.rev) {
            try {
              const read = await loadBridge().fileEdit({ op: 'readText', path: realPath })
              if (cancelled) return
              if (read.op === 'readText' && read.result.status === 'ok') {
                fileEditorRegistry.resyncWrittenBaseline(realPath, {
                  content: read.result.content,
                  rev: read.result.rev,
                  eol: read.result.eol,
                  bom: read.result.bom,
                })
              }
            } catch {
              // A failed re-read keeps the restored baseline verbatim.
            }
          }
          if (cancelled) return
          const baseline = fileEditorRegistry.getWrittenBaseline(realPath)
          const meta = fileEditorRegistry.getWriteMeta(realPath)
          fileEditorRegistry.markLoaded(realPath, {
            content: baseline?.content ?? restored.content,
            rev: baseline?.rev ?? restored.rev,
            eol: meta.eol,
            bom: meta.bom,
            describe: fileEditorRegistry.getSnapshot(realPath)?.describe ?? null,
          })
          return
        }
        // 挂载时在途写等待 — the read must queue behind the per-file write
        // lock, so a pending write settles first.
        await fileEditorRegistry.whenIdle(realPath)
        if (cancelled) return
        const describeResponse = await loadBridge().fileEdit({ op: 'describe', path: realPath })
        if (cancelled) return
        if (describeResponse.op !== 'describe') return
        const describe = describeResponse.result
        if (describe.kind === 'text' && describe.textEditable) {
          const read = await loadBridge().fileEdit({ op: 'readText', path: realPath })
          if (cancelled) return
          if (read.op !== 'readText') return
          if (read.result.status === 'ok') {
            fileEditorRegistry.markLoaded(realPath, {
              content: read.result.content,
              rev: read.result.rev,
              eol: read.result.eol,
              bom: read.result.bom,
              describe: { ...describeToInfo(describe), rev: read.result.rev },
            })
          } else {
            fileEditorRegistry.markLoadFailed(realPath, read.result.reason)
          }
        } else {
          fileEditorRegistry.markLoadedWithoutContent(realPath, describeToInfo(describe))
        }
      } catch (error) {
        if (cancelled) return
        fileEditorRegistry.markLoadFailed(realPath, error instanceof Error ? error.message : String(error))
      }
    }
    void run()

    return () => {
      cancelled = true
      releaseBridge()
      fileEditorRegistry.unregister(realPath)
    }
    // options.sessionId is stable per mount point (the mount-point contract);
    // the load effect re-runs on the realPath only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [realPath])

  const snapshot = useRegistrySnapshot(realPath)

  // 机制 6 renew probes, read from the registry truth at call time.
  const leaseHasUnwrittenChanges = useCallback(() => fileEditorRegistry.hasUnwrittenChanges(
    fileEditorRegistry.getWrittenBaseline(realPath)?.content ?? null,
    fileEditorRegistry.getPendingContent(realPath),
  ), [realPath])
  // U13 (并入项 B): a project publish IN FLIGHT keeps the lease renewing —
  // the sync controller flips the flag when the publish starts and when it
  // settles (完成/失败置 false).
  const leaseUploadPending = useCallback(() => getSyncSnapshot(realPath)?.uploadPending === true, [realPath])
  const leaseAssistantEditInFlight = useCallback(() => (
    fileEditorRegistry.getInFlightWrite(realPath) !== null
    || fileEditorRegistry.getSnapshot(realPath)?.pendingInstruction != null
  ), [realPath])

  // U12: the lease controller lives ONLY on project-file mounts (scope null =
  // dormant on session/local files — requests no-op, the policy input degrades
  // open per UEE-34).
  const leaseScope = useMemo<EditLeaseScope | null>(() => (
    project && options.workspaceId
      ? {
          workspaceId: options.workspaceId,
          productSpaceId: project.productSpaceId,
          projectId: project.projectId,
          assetId: project.assetId,
        }
      : null
  ), [project, options.workspaceId])
  const lease = useEditLease(leaseScope, {
    hasUnwrittenChanges: leaseHasUnwrittenChanges,
    uploadPending: leaseUploadPending,
    assistantEditInFlight: leaseAssistantEditInFlight,
  })

  // ── D6: the recheck lease channel in, the lease state out ─────────────
  // The tab recheck's pcGetAsset includeEditLease read lands here (the ONE
  // lease state source); the controller's state publishes up for the tab's
  // banner. Both channels are optional per mount.
  const onLeaseStateChangeRef = useRef(options.onLeaseStateChange)
  onLeaseStateChangeRef.current = options.onLeaseStateChange
  useEffect(() => {
    onLeaseStateChangeRef.current?.(lease.state)
  }, [lease.state])
  useEffect(() => {
    lease.noteObservedLease(options.observedEditLease)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.observedEditLease])

  const policy = useMemo(
    () => resolveFileEditorPolicy(buildPolicyInput(
      { realPath, format, project, projectPolicy, planMode, officeRenderFallback },
      snapshot?.describe ?? null,
      lease.leaseInput,
    )),
    [realPath, format, project, projectPolicy, planMode, officeRenderFallback, snapshot?.describe, lease.leaseInput],
  )

  const getContent = useCallback(() => {
    const pending = fileEditorRegistry.getPendingContent(realPath)
    if (pending !== null) return pending
    return fileEditorRegistry.getWrittenBaseline(realPath)?.content ?? null
  }, [realPath])

  const setContent = useCallback((content: string) => {
    lease.noteInteraction()
    notifyEditorContentChanged(realPath, content)
  }, [realPath, lease])

  const flushSave = useCallback(() => flushEditorSave(realPath), [realPath])

  // ── U8: the live selection ────────────────────────────────────────────
  const [selectionState, setSelectionState] = useState<{
    selection: FileSelection | null
    hint: FileSelectionAnchorHint | null
    version: number
  }>(() => ({ selection: null, hint: null, version: 0 }))
  const setSelection = useCallback((selection: FileSelection, hint?: FileSelectionAnchorHint) => {
    setSelectionState((previous) => ({
      selection,
      hint: hint ?? null,
      version: previous.version + 1,
    }))
  }, [])
  const clearSelection = useCallback(() => {
    setSelectionState((previous) => (
      previous.selection === null
        ? previous
        : { selection: null, hint: null, version: previous.version + 1 }
    ))
  }, [])

  const sendInstructionBase = useCallback(async (input: { userText: string; selection?: FileSelection | null; forkOnWrite?: boolean }) => {
    const send = onSendInstructionRef.current
    if (!send) throw new Error('file-editor: no send bridge wired on this FileEditorHost')
    // U12: 发出指着说前获取租约 — best-effort (degrade open, UEE-34), never
    // blocks or delays the send.
    lease.requestForInstruction()
    lease.noteInteraction()
    const target: FileEditInstructionTarget = {
      path: options.realPath,
      fileName: options.fileName,
      ...(options.project ? { project: options.project } : {}),
    }
    // U8: no bound conversation (the project-file overlay) — the mount's
    // resolveSessionId binds one (shell onCreateSession) before the send.
    let sessionId = options.sessionId ?? ''
    if (!sessionId && resolveSessionIdRef.current) {
      sessionId = (await resolveSessionIdRef.current()) ?? ''
    }
    await sendFileEditInstruction({
      sessionId,
      target,
      selection: input.selection ?? null,
      userText: input.userText,
      forkOnWrite: input.forkOnWrite,
    }, send)
  }, [options.realPath, options.fileName, options.project, options.sessionId, lease])

  // ── U9: the transient result surfaces (cards / checklist / highlight) ──
  // The surface hook's retry re-sends through the WRAPPED sendInstruction —
  // a proxy ref breaks the sendInstruction ↔ surface cycle.
  const sendProxyRef = useRef<(input: { userText: string; selection?: FileSelection | null }) => Promise<void>>(async () => {})
  const ai = useAiResultSurface({
    realPath: options.realPath,
    format,
    planMode: !!planMode,
    snapshot,
    sendInstruction: useCallback((input: { userText: string; selection?: FileSelection | null }) => sendProxyRef.current(input), []),
  })

  const sendInstruction = useCallback(async (input: { userText: string; selection?: FileSelection | null; forkOnWrite?: boolean }) => {
    await sendInstructionBase(input)
    // U9: the send is out — remember it for the failure card's 重试 and swap
    // the pending card for the plan-mode card when nothing will be written.
    ai.noteInstructionSent(input.userText, input.selection ?? null)
  }, [sendInstructionBase, ai])
  sendProxyRef.current = sendInstruction

  // ── U13: the project-file sync controller ─────────────────────────────
  // Non-project mounts pass project undefined — the engine stays inert.
  const sync = useProjectFileSync({
    realPath: options.realPath,
    format,
    project: options.project,
    workspaceId: options.workspaceId,
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
  })

  const status: FileEditorController['status'] = snapshot?.loaded ? 'ready' : 'loading'
  return {
    options,
    policy,
    snapshot,
    status,
    lease,
    // U8 adapter identity (the FileSelection every adapter emits carries it).
    realPath: options.realPath,
    fileName: options.fileName,
    selectionAllowed: policy.selectionAllowed,
    currentSelection: selectionState.selection,
    selectionVersion: selectionState.version,
    selectionAnchor: selectionState.hint,
    setSelection,
    clearSelection,
    getContent,
    setContent,
    flushSave,
    sendInstruction,
    // U9: the viewer adapters read the highlight through the SAME slice; the
    // cards read the surface controller.
    changeHighlight: ai.highlight,
    ai,
    sync,
  }
}

function useRegistrySnapshot(realPath: string): FileEditorRegistrySnapshot | null {
  const [snapshot, setSnapshot] = useState(() => fileEditorRegistry.getSnapshot(realPath))
  useEffect(() => {
    setSnapshot(fileEditorRegistry.getSnapshot(realPath))
    return fileEditorRegistry.subscribe(realPath, () => {
      setSnapshot(fileEditorRegistry.getSnapshot(realPath))
    })
  }, [realPath])
  return snapshot
}

function buildPolicyInput(
  options: Pick<FileEditorMountOptions, 'realPath' | 'format' | 'project' | 'projectPolicy' | 'planMode' | 'officeRenderFallback'>,
  describe: FileEditorDescribeInfo | null,
  leaseInput: FileEditorPolicyInput['lease'],
): FileEditorPolicyInput {
  return {
    format: options.format,
    sizeBytes: describe?.sizeBytes,
    notUtf8: describe?.notEditableReason === 'not-utf8',
    officeRenderFallback: options.officeRenderFallback,
    // Policy fields ride the project input; the identity (productSpaceId /
    // projectId / assetId) is only consumed by the send bridge.
    ...(options.project ? { project: options.projectPolicy ?? {} } : {}),
    planMode: options.planMode,
    // U12 wiring: the live lease state (null = dormant/unwired — degrades
    // open; unavailable/forbidden never block, UEE-34).
    lease: leaseInput,
    ...(describe ? { writeScope: describe.writeScope } : {}),
  }
}
