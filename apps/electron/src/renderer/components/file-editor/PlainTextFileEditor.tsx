/**
 * POO-450 (U10): the plain-text direct-edit face (txt/json/csv/code). One
 * monospace textarea — no format strip (plain text stores no formatting, 裁
 * 决 1) — feeding the SAME U7 autosave pipeline as the markdown face
 * (setContent → 1s debounce → file:writeText). Tab indents (stays in the
 * textarea); Esc blurs focus (退出编辑，不关宿主); selections emit into the
 * U8 context ({kind:'text', line, col} in 1-based SOURCE coordinates).
 *
 * No line numbers: the value is a plain textarea (a synced gutter is visual
 * chrome the capability matrix does not require). Files past the read-only
 * cap or non-UTF-8 never mount this face — the read-only viewer stays.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FullscreenOverlayBaseHeader, ViewerChromePortal, useViewerChrome, useViewerChromeCapabilities, useViewerChromeLayout, type ViewerChromeCapabilities } from '@polo-ai/ui'
import { truncateFileSelectionText } from '@polo-ai/ui/file-editor'
import { useFileEditorContext } from './FileEditorContext'
import { AiQuietMarker } from './AiQuietMarker'
import { countActiveChangeRecords } from './ai-change-model'
import { SaveStatusChip } from './SaveStatusChip'
import { SyncStatusChip } from './ProjectFileSyncCards'
import * as fileEditorRegistry from './fileEditorRegistry'
import {
  lineColFromOffset,
} from './markdown-editability'

export interface PlainTextFileEditorProps {
  /** The tab/surface close (the pane's onClose — closing never saves data loss: autosave flushed on demand by the engine's debounce). */
  onClose: () => void
  /** The file's absolute path (header badge with open/reveal menu). */
  filePath: string
  /** Name-only badge that wins over the path badge (project copies). */
  badgeTitle?: string
}

export function PlainTextFileEditor({ onClose, filePath, badgeTitle }: PlainTextFileEditorProps) {
  const { t } = useTranslation()
  const editor = useFileEditorContext()
  const realPath = editor.realPath
  const { getContent, setContent, setSelection, clearSelection, selectionAllowed } = editor
  const requestForDirectEdit = editor.lease.requestForDirectEdit

  const editableNow = editor.policy.directEdit
  const [value, setValue] = useState(() => getContent() ?? '')
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const phaseRef = useRef({ value, realPath })
  phaseRef.current = { value, realPath }

  // POO-585 (U9): inside a tabbed host the header (quiet marker + save/sync
  // chips) portals into the host's second row and this face PUBLISHES the
  // row caps (editChips true, editToggle false — plain text has no mode
  // toggle; plan §2.1). Outside a host (null) the own header stays. The save
  // chip answers to the host's ladder too (review P2-6, same gate as the
  // markdown face): stage 4+ hides it; a null layout keeps it.
  const viewerChrome = useViewerChrome()
  const viewerChromeLayout = useViewerChromeLayout()
  const markerPresent = countActiveChangeRecords(editor.snapshot?.changeSets ?? []) > 0
  const chromeCaps = useMemo<ViewerChromeCapabilities>(() => ({
    marker: markerPresent,
    toggleCount: 0,
    toggleLabeled: false,
    pageNav: false,
    zoom: false,
    editChips: true,
    editToggle: false,
  }), [markerPresent])
  useViewerChromeCapabilities(chromeCaps)

  // Adopt the baseline once the registry holds it (the pane gate normally
  // mounts this face post-load; direct mounts land while it is in flight).
  const adoptedRef = useRef(false)
  const loaded = editor.snapshot?.loaded ?? false
  useEffect(() => {
    if (adoptedRef.current || !loaded) return
    const content = getContent()
    if (content === null) return
    adoptedRef.current = true
    setValue((current) => (current.length === 0 ? content : current))
  }, [loaded, getContent])

  /* ── External disk changes re-sync the face (assistant edit / undo / restore) ── */
  const lastSyncedRevisionRef = useRef<number | null>(null)
  const contentRevision = editor.snapshot?.contentRevision ?? 0
  useEffect(() => {
    if (lastSyncedRevisionRef.current === null) {
      lastSyncedRevisionRef.current = contentRevision
      return
    }
    if (contentRevision === lastSyncedRevisionRef.current) return
    lastSyncedRevisionRef.current = contentRevision
    if (fileEditorRegistry.getSnapshot(realPath)?.hasUnwrittenChanges) return
    let cancelled = false
    void (async () => {
      try {
        const api = (window as unknown as {
          electronAPI?: { fileEdit?: (request: { op: 'readText'; path: string }) => Promise<unknown> }
        }).electronAPI
        if (!api?.fileEdit) return
        const read = (await api.fileEdit({ op: 'readText', path: realPath })) as {
          result?: { status?: string; content?: string; rev?: string; eol?: 'lf' | 'crlf'; bom?: boolean }
        }
        if (cancelled) return
        const result = read.result
        if (!result || result.status !== 'ok' || typeof result.content !== 'string') return
        fileEditorRegistry.resyncWrittenBaseline(realPath, {
          content: result.content,
          rev: result.rev ?? null,
          eol: result.eol ?? 'lf',
          bom: result.bom ?? false,
        })
        setValue(result.content)
      } catch {
        // Structured contract: read failures surface through the load path.
      }
    })()
    return () => { cancelled = true }
  }, [contentRevision, realPath])

  /* ── P1-8: a baseline refreshed OUTSIDE the contentRevision path re-seeds ──
   * The remount resync (useFileEditor's describe/re-read after tryRestore)
   * swaps the clean baseline without a contentRevision bump — the face may
   * have seeded the STALE baseline in the same commit. When the clean
   * baseline content moves underneath a clean face, adopt it. */
  const baselineContent = editor.snapshot?.lastWrittenContent ?? null
  const snapshotUnwritten = editor.snapshot?.hasUnwrittenChanges ?? false
  useEffect(() => {
    if (!loaded || baselineContent === null || snapshotUnwritten) return
    setValue((current) => (current === baselineContent ? current : baselineContent))
  }, [loaded, baselineContent, snapshotUnwritten])

  const handleChange = useCallback((event: React.ChangeEvent<HTMLTextAreaElement>) => {
    setValue(event.target.value)
    setContent(event.target.value)
  }, [setContent])

  /* ── Tab indents without leaving the textarea ───────────────────────── */
  const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') {
      const active = document.activeElement
      if (active instanceof HTMLElement) active.blur()
      return
    }
    if (event.key !== 'Tab') return
    event.preventDefault()
    const el = event.currentTarget
    const { selectionStart, selectionEnd, value: current } = el
    const next = `${current.slice(0, selectionStart)}\t${current.slice(selectionEnd)}`
    setValue(next)
    setContent(next)
    const caret = selectionStart + 1
    requestAnimationFrame(() => {
      el.setSelectionRange(caret, caret)
    })
  }, [setContent])

  /* ── First edit intent acquires the project edit lease (U12) ────────── */
  const handleFocus = useCallback(() => {
    requestForDirectEdit()
  }, [requestForDirectEdit])

  /* ── The status chips (review P2-6): the save chip yields at ladder stage 4+ ── */
  const statusChips = (
    <>
      {(viewerChromeLayout?.showSaveStatus ?? true) && <SaveStatusChip realPath={realPath} />}
      <SyncStatusChip realPath={realPath} />
    </>
  )

  /* ── Selection → U8 context ({kind:'text', line, col}) ──────────────── */
  const handleSelect = useCallback((event: React.SyntheticEvent<HTMLTextAreaElement>) => {
    if (!selectionAllowed) return
    const el = event.currentTarget
    const text = el.value.slice(el.selectionStart, el.selectionEnd)
    if (!text.trim()) {
      clearSelection()
      return
    }
    const clipped = truncateFileSelectionText(text)
    const { line, col } = lineColFromOffset(el.value, el.selectionStart)
    const rect = el.getBoundingClientRect()
    setSelection({
      realPath: editor.realPath,
      fileName: editor.fileName,
      format: 'text',
      anchor: { kind: 'text', line, col },
      text: clipped.text,
      truncated: clipped.truncated,
      locate: { line },
    }, { element: null, rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } })
  }, [selectionAllowed, setSelection, clearSelection, editor.realPath, editor.fileName])

  return (
    <div
      data-file-editor-plain-text-face=""
      data-testid="plain-text-file-editor"
      className="flex h-full min-h-0 flex-1 flex-col"
      onFocusCapture={handleFocus}
    >
      {viewerChrome ? (
        <ViewerChromePortal>
          <div className="flex items-center gap-1.5">
            <AiQuietMarker />
            {statusChips}
          </div>
        </ViewerChromePortal>
      ) : (
        <FullscreenOverlayBaseHeader
          onClose={onClose}
          {...(badgeTitle ? { badgeTitle } : { filePath })}
          headerActions={<>
            <AiQuietMarker />
            {statusChips}
          </>}
        />
      )}
      <textarea
        ref={textareaRef}
        data-testid="plain-text-editor-area"
        value={value}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onSelect={handleSelect}
        disabled={!editableNow}
        spellCheck={false}
        className="min-h-0 w-full flex-1 resize-none bg-background p-3 font-mono text-[12.5px] leading-5 text-foreground outline-none disabled:opacity-70"
      />
    </div>
  )
}
