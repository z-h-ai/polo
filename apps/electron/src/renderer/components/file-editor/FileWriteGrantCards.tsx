/**
 * POO-450 review P1-10 (UEE-31) — the LOCAL-file card layer in the file
 * area's anchored DOM (never a body portal), rendering the two cards the
 * registry already records but nothing mounted before:
 *
 * - LocalFileEditPermissionCard — the external-location write authorization.
 *   Driven by the registry's `grantRequests` (the autosave engine records
 *   one on a `grant-required` failure) or a `failure.kind === 'grant-required'
   * save state. Four keys ride U12's useFileWriteGrant; a successful grant
 *   clears the request AND retries the pending save (授权成功→重试保存).
 *   「不允许」 closes the card for this session and never issues a grant
 *   call (拒绝→不改).
 *
 * - The local-file write-conflict three-option (mechanism 4's conflict):
 *   the registry `conflict` report for a NON-project file (project files
 *   own the U13 sync cards). assistant-version variant — 保留我的并合并
 *   (磁盘为准重放我的 op) / 用助手的版本 / 两份都留 — resolved through
 *   local-file-conflict.ts.
 */

import { useCallback, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { AnchoredLayer } from './AnchoredLayer'
import { ThreeOptionCard } from './ThreeOptionCard'
import { LocalFileEditPermissionCard, useFileWriteGrant } from './LocalFileEditPermissionCard'
import {
  resolveLocalConflictKeepBoth,
  resolveLocalConflictKeepMineAndMerge,
  resolveLocalConflictUseTheirs,
} from './local-file-conflict'
import type { LocalConflictResolution } from './local-file-conflict'
import { useFileEditorContext } from './FileEditorContext'
import { flushEditorSave } from './useAutoSave'
import * as fileEditorRegistry from './fileEditorRegistry'
import type { FileEditorFormat } from './file-selection'

export function FileWriteGrantCards({ containerRef }: { containerRef: RefObject<HTMLElement | null> }) {
  const editor = useFileEditorContext()
  const snapshot = editor.snapshot
  const realPath = editor.realPath
  // The grant gate: a recorded request OR a failed save answering
  // grant-required (both come from the engine's settle path).
  const needsGrant = (snapshot?.grantRequests.length ?? 0) > 0
    || snapshot?.failure?.kind === 'grant-required'
  const conflict = snapshot?.conflict ?? null
  const isProjectFile = editor.options.project !== undefined
  if (!needsGrant && !(conflict !== null && !isProjectFile)) return null

  return (
    <AnchoredLayer containerRef={containerRef}>
      {() => (
        <div
          data-file-editor-grant-layer=""
          className="pointer-events-auto absolute right-2 top-2 z-10 flex w-[min(420px,calc(100%-16px))] flex-col gap-2"
          style={{ top: 8, right: 8 }}
        >
          {needsGrant ? <LocalWriteGrantCard realPath={realPath} /> : null}
          {conflict !== null && !isProjectFile ? <LocalConflictCard realPath={realPath} format={editor.options.format} /> : null}
        </div>
      )}
    </AnchoredLayer>
  )
}

/** The U12 authorization card wired to the registry's grant requests: grant
 * success clears the requests and retries the pending save; deny hides the
 * card for this session (and clears the recorded requests — 拒绝→不改). */
function LocalWriteGrantCard({ realPath }: { realPath: string }) {
  const editor = useFileEditorContext()
  // Paths the user DENIED this session — the card stays hidden (拒绝→不改;
  // the save keeps failing with its 未保存 chip instead of re-nagging).
  const deniedRef = useRef<Set<string>>(new Set())
  // Bumped when a deny happens so the re-render actually hides the card.
  const [deniedTick, setDeniedTick] = useState(0)

  const onSettled = useCallback((phase: 'granted' | 'not-needed' | 'denied') => {
    if (phase === 'denied') {
      deniedRef.current.add(realPath)
      fileEditorRegistry.clearGrantRequests(realPath)
      setDeniedTick((tick) => tick + 1)
      return
    }
    // granted / not-needed: the recorded requests are answered — clear them
    // and retry the save that failed with grant-required.
    fileEditorRegistry.clearGrantRequests(realPath)
    void flushEditorSave(realPath)
  }, [realPath])

  if (deniedRef.current.has(realPath)) return null
  void deniedTick // deny re-render trigger

  return (
    <GrantCardMount
      realPath={realPath}
      fileName={editor.fileName}
      sessionId={editor.options.sessionId}
      onSettled={onSettled}
      onDeny={() => onSettled('denied')}
    />
  )
}

/** Isolated mount so the grant gate's lifecycle follows the card, not the
 * layer (the check re-runs when the card (re)mounts). */
function GrantCardMount({ realPath, fileName, sessionId, onSettled, onDeny }: {
  realPath: string
  fileName?: string
  sessionId?: string
  onSettled: (phase: 'granted' | 'not-needed' | 'denied') => void
  onDeny: () => void
}) {
  const controller = useFileWriteGrant(realPath, { sessionId, onSettled })
  return (
    <LocalFileEditPermissionCard
      path={realPath}
      fileName={fileName}
      controller={controller}
      onDeny={onDeny}
    />
  )
}

/** The local write-conflict three-option (mechanism 4). A failed resolution
 * keeps the card up with the error line so the user can pick another option. */
function LocalConflictCard({ realPath, format }: { realPath: string; format: FileEditorFormat }) {
  const { t } = useTranslation()
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)

  const run = useCallback(async (action: () => Promise<LocalConflictResolution>) => {
    if (busy) return
    setBusy(true)
    setFailed(false)
    try {
      const outcome = await action()
      if (outcome.status === 'failed') setFailed(true)
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }, [busy])

  return (
    <div data-testid="file-editor-local-conflict-card">
      <ThreeOptionCard
        variant="assistant-version"
        actions={{
          onKeepMineAndMerge: () => { void run(() => resolveLocalConflictKeepMineAndMerge(realPath, format)) },
          onUseTheirs: () => { void run(() => resolveLocalConflictUseTheirs(realPath)) },
          onInspect: () => { void run(() => resolveLocalConflictKeepBoth(realPath)) },
        }}
      />
      {failed ? (
        <div className="px-1 pt-1 text-[12px] text-destructive" data-testid="file-editor-local-conflict-error">
          {t('fileEditor.sync.actionFailed')}
        </div>
      ) : null}
    </div>
  )
}
