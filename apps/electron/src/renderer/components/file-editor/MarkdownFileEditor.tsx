/**
 * POO-450 (U10): the markdown direct-edit face — WYSIWYG (Tiptap) with a
 * one-click source (textarea) mode, both feeding the SAME U7 autosave
 * pipeline (setContent → 1s debounce → file:writeText).
 *
 * Guard first (守门先于第一次写): before the WYSIWYG face seeds — and before
 * a source→WYSIWYG toggle or a paste — the candidate markdown goes through
 * the markdown-editability guard (construct whitelist + round-trip stability
 * + visible-text reconciliation). Any failure keeps the file in SOURCE mode,
 * records the per-file downgrade and leaves the bytes untouched. The
 * WYSIWYG baseline is `ser(parse(src))` — a file opened and left alone never
 * writes back (rebaseWrittenBaseline).
 *
 * Beyond the policy's source-only cap (>512KB) the face is source-only with
 * a notice. Esc blurs focus (退出编辑，不关宿主); ⌘Z stays inside the editor
 * (the U9 file-level capture steps aside for contentEditable targets).
 * Selections emit into the U8 context ({kind:'text', line, col}, find =
 * selected words) so point-and-say works on a file being edited — WYSIWYG
 * and source alike.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Eye, FileCode2 } from 'lucide-react'
import { TiptapMarkdownEditor } from '@polo-ai/ui/tiptap'
import type { TiptapMarkdownEditorHandle } from '@polo-ai/ui/tiptap'
import { truncateFileSelectionText } from '@polo-ai/ui/file-editor'
import type { FileSelectionAnchorHint } from '@polo-ai/ui/file-editor'
import { ViewerChromePortal, useViewerChrome, useViewerChromeLayout } from '@polo-ai/ui'
import { useFileEditorContext } from './FileEditorContext'
import { SaveStatusChip } from './SaveStatusChip'
import { SyncStatusChip } from './ProjectFileSyncCards'
import * as fileEditorRegistry from './fileEditorRegistry'
import type { FileEditorRegistrySnapshot } from './fileEditorRegistry'
import {
  isMarkdownDowngraded,
  lineColFromOffset,
  markdownRoundTrip,
  markMarkdownDowngraded,
  runMarkdownGuard,
  scanPasteConstructs,
} from './markdown-editability'
import { cn } from '@/lib/utils'

type EditorPhase = 'loading' | 'wysiwyg' | 'source'

/** Why the guard notices row is visible (null = hidden). */
type GuardNotice = 'downgraded' | 'paste' | null

export interface MarkdownFileEditorProps {
  /**
   * Optional observer for the mounted editor handle (this lets a host surface
   * — and the isolated tests — drive real editor transactions). Called with
   * null on unmount/mode swap.
   */
  onEditorHandle?: (handle: TiptapMarkdownEditorHandle | null) => void
}

/**
 * P2: map the WYSIWYG caret ({line: 1-based top-level BLOCK index, col:
 * 1-based offset in the block — lineColFromSelection, NOT source lines}) onto
 * the serialized source: the serializer emits contiguous chunks per block
 * (paragraph/heading = one line, fenced code and tight lists stay whole
 * chunks), blank lines between them. Block N maps to chunk N's start +
 * (col-1); anything the chunking cannot represent falls back to that chunk's
 * end — the paste is placed at the mapped position, never blindly appended.
 */
export function caretSourceOffset(serialized: string, caret: { line: number; col: number }): number {
  if (serialized.length === 0) return 0
  const chunks: Array<{ start: number; end: number }> = []
  let fence: { char: string; length: number } | null = null
  let chunkStart = -1
  let cursor = 0
  for (const line of serialized.split('\n')) {
    const lineStart = cursor
    const lineEnd = lineStart + line.length
    cursor = lineEnd + 1
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/)
    if (fence) {
      const marker = fenceMatch?.[1]
      if (marker && marker.charAt(0) === fence.char && marker.length >= fence.length) {
        // Fence closes: the whole fenced block is ONE chunk.
        if (chunkStart >= 0) chunks.push({ start: chunkStart, end: lineEnd })
        chunkStart = -1
        fence = null
      }
      continue // fence interior (incl. blank lines) stays in its chunk
    }
    if (fenceMatch && fenceMatch[1]) {
      if (chunkStart >= 0) chunks.push({ start: chunkStart, end: lineStart })
      fence = { char: fenceMatch[1].charAt(0), length: fenceMatch[1].length }
      chunkStart = lineStart // the fence block starts at its opening line
      continue
    }
    if (line.trim().length === 0) {
      if (chunkStart >= 0) chunks.push({ start: chunkStart, end: lineStart })
      chunkStart = -1
      continue
    }
    if (chunkStart < 0) chunkStart = lineStart
  }
  if (chunkStart >= 0) chunks.push({ start: chunkStart, end: serialized.length })
  if (chunks.length === 0) return serialized.length
  const chunk = chunks[Math.min(Math.max(caret.line, 1), chunks.length) - 1]!
  const relative = Math.min(Math.max(caret.col - 1, 0), Math.max(0, chunk.end - chunk.start))
  return Math.min(chunk.start + relative, serialized.length)
}

export function MarkdownFileEditor({ onEditorHandle }: MarkdownFileEditorProps) {
  const { t } = useTranslation()
  const editor = useFileEditorContext()
  const realPath = editor.realPath
  // The controller object is fresh per host render; its members below are
  // stable callbacks/fields the callbacks here can safely depend on.
  const { getContent, setContent, setSelection, clearSelection, selectionAllowed } = editor
  const requestForDirectEdit = editor.lease.requestForDirectEdit

  const policy = editor.policy
  /** >512KB — the capability matrix already answers source-only. */
  const sourceOnly = policy.directEditMode === 'source'
  const editableNow = policy.directEdit

  const [phase, setPhase] = useState<EditorPhase>('loading')
  const [seed, setSeed] = useState<{ content: string; generation: number }>({ content: '', generation: 0 })
  const [sourceDraft, setSourceDraft] = useState('')
  const [notice, setNotice] = useState<GuardNotice>(null)
  const handleRef = useRef<TiptapMarkdownEditorHandle | null>(null)
  const sourceTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const onEditorHandleRef = useRef(onEditorHandle)
  onEditorHandleRef.current = onEditorHandle

  // POO-585 (U9): inside a tabbed host the status row (save/sync chips +
  // WYSIWYG/source toggle) portals into the host's second row instead of
  // rendering inline; the layout ladder drives its compact forms. Outside a
  // host (null) the inline row stays byte-identical.
  const viewerChrome = useViewerChrome()
  const viewerChromeLayout = useViewerChromeLayout()

  // Refs mirroring state for the (non-reactive) paste/update handlers.
  const phaseRef = useRef(phase)
  phaseRef.current = phase
  const lastGoodRef = useRef('')
  const generationRef = useRef(0)

  /* ── Seed helpers ───────────────────────────────────────────────────── */

  const enterSource = useCallback((markdown: string, noticeKind: GuardNotice) => {
    setSourceDraft(markdown)
    lastGoodRef.current = markdown
    setNotice(noticeKind)
    setPhase('source')
  }, [])

  const seedWysiwygFrom = useCallback((markdown: string, origin: 'load' | 'toggle' | 'resync') => {
    const guard = runMarkdownGuard(markdown)
    if (!guard.ok) {
      // 存不回去 → 源码方式，记住降级；文件一个字节都没动。
      markMarkdownDowngraded(realPath)
      enterSource(markdown, 'downgraded')
      void origin
      return
    }
    lastGoodRef.current = guard.normalized
    if (origin !== 'toggle') {
      // 基线 = 载入时的 ser(parse(src))；未编辑不写回。
      fileEditorRegistry.rebaseWrittenBaseline(realPath, guard.normalized)
    }
    generationRef.current += 1
    setSeed({ content: guard.normalized, generation: generationRef.current })
    setNotice(null)
    setPhase('wysiwyg')
  }, [realPath, enterSource])

  /* ── Initial seed: the guard runs BEFORE the first write ────────────── */
  const seededRef = useRef(false)
  // P1-8: the RAW content this face seeded from — the baseline-watch compares
  // against it so a canonicalization difference (raw vs ser(parse)) does not
  // read as an external change.
  const seededFromRef = useRef<string | null>(null)
  // P1-8: whether the USER typed/pasted since the last seed — only the
  // face's own mount echo (never user-typed) may be dropped by the watch.
  const userEditedSinceSeedRef = useRef(false)
  const loaded = (editor.snapshot as FileEditorRegistrySnapshot | null)?.loaded ?? false
  useEffect(() => {
    if (!loaded || seededRef.current) return
    const raw = getContent()
    if (raw === null) return
    seededRef.current = true
    seededFromRef.current = raw
    userEditedSinceSeedRef.current = false
    if (sourceOnly) {
      enterSource(raw, 'downgraded')
      return
    }
    if (isMarkdownDowngraded(realPath)) {
      // 该文件记住降级 — mount straight into source, no re-guard.
      enterSource(raw, null)
      return
    }
    seedWysiwygFrom(raw, 'load')
  }, [loaded, getContent, realPath, sourceOnly, seedWysiwygFrom, enterSource])

  /* ── External disk changes re-sync the face (assistant edit / undo / restore) ── */
  const lastSyncedRevisionRef = useRef<number | null>(null)
  const contentRevision: number = (editor.snapshot as FileEditorRegistrySnapshot | null)?.contentRevision ?? 0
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
        seededFromRef.current = result.content
        userEditedSinceSeedRef.current = false
        if (phaseRef.current === 'wysiwyg') {
          seedWysiwygFrom(result.content, 'resync')
        } else {
          enterSource(result.content, null)
        }
      } catch {
        // Structured contract: read failures surface through the load path;
        // the face keeps its current content.
      }
    })()
    return () => { cancelled = true }
  }, [contentRevision, realPath, seedWysiwygFrom, enterSource])

  /* ── P1-8: a baseline refreshed OUTSIDE the contentRevision path re-seeds ──
   * The remount resync (useFileEditor's describe/re-read after tryRestore)
   * swaps the clean baseline without a contentRevision bump — the face may
   * have seeded the STALE baseline in the same commit. When the clean
   * baseline content moves underneath a clean face, re-seed from it. */
  const baselineContent: string | null = (editor.snapshot as FileEditorRegistrySnapshot | null)?.lastWrittenContent ?? null
  const snapshotUnwritten = (editor.snapshot as FileEditorRegistrySnapshot | null)?.hasUnwrittenChanges ?? false
  useEffect(() => {
    if (!loaded || baselineContent === null) return
    // Equal to what the face already shows (canonical form) or to what it
    // seeded from (raw form) — either way this is not an external change.
    if (baselineContent === lastGoodRef.current || baselineContent === seededFromRef.current) return
    // A REAL unwritten edit blocks the re-seed (the stale rev → conflict
    // three-option, UEE-20). The face's own late Tiptap echo of the
    // pre-resync seed is not a user edit — the resynced baseline wins.
    if (snapshotUnwritten && userEditedSinceSeedRef.current) return
    // Drop the echo and reset the autosave machine to the new baseline
    // (idempotent: the registry already holds the fresh rev).
    fileEditorRegistry.resyncWrittenBaseline(realPath, {
      content: baselineContent,
      rev: fileEditorRegistry.getSnapshot(realPath)?.lastWrittenRev ?? null,
      eol: fileEditorRegistry.getWriteMeta(realPath).eol,
      bom: fileEditorRegistry.getWriteMeta(realPath).bom,
    })
    seededFromRef.current = baselineContent
    userEditedSinceSeedRef.current = false
    if (phaseRef.current === 'wysiwyg') {
      seedWysiwygFrom(baselineContent, 'resync')
    } else if (phaseRef.current === 'source') {
      enterSource(baselineContent, null)
    }
  }, [loaded, baselineContent, snapshotUnwritten, realPath, seedWysiwygFrom, enterSource])

  /* ── WYSIWYG updates: stability gate before the content reaches autosave ── */
  const handleUpdate = useCallback((markdown: string) => {
    // Saving-time stability check (保存前只做稳定性校验): a value already
    // adopted as last-good was checked when it became last-good.
    if (markdown !== lastGoodRef.current) {
      // P1-8: a real user edit — the baseline-watch must never drop it.
      userEditedSinceSeedRef.current = true
      let stable = false
      try {
        stable = markdownRoundTrip(markdown) === markdown
      } catch {
        stable = false
      }
      if (!stable) {
        // 校验不过 → 不写，切源码（假设 19）。
        markMarkdownDowngraded(realPath)
        const good = lastGoodRef.current
        handleRef.current?.setMarkdown(good)
        enterSource(good, 'downgraded')
        return
      }
      lastGoodRef.current = markdown
    }
    // Even a revert-to-last-good must flow through: the registry's pending
    // content may hold the unstable intermediate (⌘Z paths).
    setContent(markdown)
  }, [setContent, realPath, enterSource])

  /* ── Paste guard: 存不回去的写法 → 切源码并在光标处原样插入 ───────────── */
  const handlePasteCapture = useCallback((event: React.ClipboardEvent<HTMLDivElement>) => {
    if (phaseRef.current !== 'wysiwyg') return
    const clipboard = event.clipboardData
    if (!clipboard || clipboard.files.length > 0) return
    const text = clipboard.getData('text/plain')
    if (!text) return
    if (scanPasteConstructs(text).length === 0) return
    // The editor must never canonicalize a construct it cannot store:
    // intercept, downgrade, insert verbatim in the source face. P2: at the
    // CARET, not the file end — the WYSIWYG face cannot map its caret onto
    // source coordinates reliably (lineCol() is a top-level block index), so
    // the face switches to SOURCE and inserts at the best-effort mapped
    // position, caret placed after the pasted text.
    event.preventDefault()
    event.stopPropagation()
    markMarkdownDowngraded(realPath)
    userEditedSinceSeedRef.current = true
    const current = getContent() ?? ''
    const handle = handleRef.current
    const caret = handle?.lineCol() ?? { line: 1, col: 1 }
    const offset = caretSourceOffset(current, caret)
    const joined = current.length === 0
      ? text
      : `${current.slice(0, offset)}${text}${current.slice(offset)}`
    enterSource(joined, 'paste')
    setContent(joined)
    const caretAfter = offset + text.length
    requestAnimationFrame(() => {
      const area = sourceTextareaRef.current
      if (!area) return
      area.focus()
      area.setSelectionRange(caretAfter, caretAfter)
    })
  }, [getContent, setContent, realPath, enterSource])

  /* ── Mode toggle ────────────────────────────────────────────────────── */
  const toggleToSource = useCallback(() => {
    // 双向一致：the source face opens on the editor truth (unsaved keystrokes
    // already flowed through onUpdate → setContent).
    enterSource(getContent() ?? '', null)
  }, [getContent, enterSource])

  const toggleToWysiwyg = useCallback(() => {
    if (sourceOnly) return
    // POO-585 复查 (SBH-13 首跑实录): `sourceDraft` is only the editor truth
    // while the SOURCE face owns it — outside source phase it holds the stale
    // initial '' (the load seed never populates it), and re-seeding from it
    // passed the guard (empty is trivially stable) to remount the face as an
    // EMPTY document. The WYSIWYG button is aria-pressed in WYSIWYG: the
    // click is an idempotent no-op there; only the source→WYSIWYG direction
    // consumes `sourceDraft`.
    if (phaseRef.current !== 'source') return
    seedWysiwygFrom(sourceDraft, 'toggle')
  }, [seedWysiwygFrom, sourceDraft, sourceOnly])

  /* ── Esc 退出编辑（焦点移出，不关宿主） ─────────────────────────────── */
  const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return
    const active = document.activeElement
    const container = event.currentTarget
    if (active instanceof HTMLElement && container.contains(active)) {
      active.blur()
    }
  }, [])

  /* ── First edit intent acquires the project edit lease (U12) ────────── */
  const handleFocusCapture = useCallback(() => {
    requestForDirectEdit()
  }, [requestForDirectEdit])

  /* ── Selection → U8 context ({kind:'text', line, col}) ──────────────── */
  const handleSelectionUpdate = useCallback((info: { line: number; col: number; text: string }) => {
    if (!selectionAllowed) return
    if (!info.text.trim()) {
      clearSelection()
      return
    }
    const clipped = truncateFileSelectionText(info.text)
    const hint: FileSelectionAnchorHint = { element: null, rect: selectionRect() }
    setSelection({
      realPath: editor.realPath,
      fileName: editor.fileName,
      format: 'markdown',
      anchor: { kind: 'text', line: info.line, col: info.col },
      text: clipped.text,
      truncated: clipped.truncated,
      locate: { line: info.line },
    }, hint)
  }, [selectionAllowed, setSelection, clearSelection, editor.realPath, editor.fileName])

  const onSourceChange = useCallback((event: React.ChangeEvent<HTMLTextAreaElement>) => {
    userEditedSinceSeedRef.current = true
    // Review R3 #4: the source face's good content FOLLOWS the typed text
    // (a textarea stores markdown verbatim — no canonicalization guard
    // applies). Without this the post-save baseline always differed from
    // `lastGoodRef`, so EVERY source-mode save was judged an external
    // change: the baseline watch resynced (clearing the 「已保存」 flash)
    // and re-seeded the textarea.
    setSourceDraft(event.target.value)
    lastGoodRef.current = event.target.value
    setContent(event.target.value)
  }, [setContent])

  const onSourceSelect = useCallback((event: React.SyntheticEvent<HTMLTextAreaElement>) => {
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
      format: 'markdown',
      anchor: { kind: 'text', line, col },
      text: clipped.text,
      truncated: clipped.truncated,
      locate: { line },
    }, { element: null, rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } })
  }, [selectionAllowed, setSelection, clearSelection, editor.realPath, editor.fileName])

  const canToggle = !sourceOnly
  const noticeText = notice === 'paste'
    ? t('fileEditor.md.pasteDowngraded')
    : notice === 'downgraded'
      ? (sourceOnly ? t('fileEditor.md.sourceOnlySize') : t('fileEditor.md.guardDowngraded'))
      : null

  // POO-585 (plan §1-⑪): the WYSIWYG/source toggle — full (labeled) form
  // inline and at roomy row widths, icon-only at the ladder's narrow stages.
  const editToggleIconForm = viewerChromeLayout?.editToggleForm === 'icon'
  const modeToggle = canToggle && (
    <div className="flex items-center overflow-hidden rounded-[6px] border border-border" role="group" aria-label={t('fileEditor.md.modeToggle')}>
      <button
        type="button"
        data-testid="markdown-mode-wysiwyg"
        aria-label={t('fileEditor.md.modeWysiwyg')}
        aria-pressed={phase === 'wysiwyg'}
        disabled={!editableNow}
        title={t('fileEditor.md.modeWysiwyg')}
        onClick={toggleToWysiwyg}
        className={cn(
          'flex h-6 items-center gap-1 px-1.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground',
          phase === 'wysiwyg' && 'bg-muted text-foreground',
        )}
      >
        <Eye className="h-3 w-3" />
        {!editToggleIconForm && t('fileEditor.md.modeWysiwyg')}
      </button>
      <button
        type="button"
        data-testid="markdown-mode-source"
        aria-label={t('fileEditor.md.modeSource')}
        aria-pressed={phase === 'source'}
        disabled={!editableNow}
        title={t('fileEditor.md.modeSource')}
        onClick={toggleToSource}
        className={cn(
          'flex h-6 items-center gap-1 border-l border-border px-1.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground',
          phase === 'source' && 'bg-muted text-foreground',
        )}
      >
        <FileCode2 className="h-3 w-3" />
        {!editToggleIconForm && t('fileEditor.md.modeSource')}
      </button>
    </div>
  )
  const statusChips = (
    <>
      {(viewerChromeLayout?.showSaveStatus ?? true) && <SaveStatusChip realPath={realPath} />}
      <SyncStatusChip realPath={realPath} />
    </>
  )

  if (phase === 'loading') {
    return (
      <div
        data-file-editor-markdown-face=""
        data-testid="markdown-file-editor-loading"
        className="flex min-h-0 flex-1 items-center justify-center text-[12px] text-muted-foreground"
      >
        {t('common.loading')}
      </div>
    )
  }

  return (
    <div
      data-file-editor-markdown-face=""
      data-testid="markdown-file-editor"
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={handleKeyDown}
      onPasteCapture={handlePasteCapture}
      onFocusCapture={handleFocusCapture}
    >
      {viewerChrome ? (
        // POO-585 (U9): the row-2 cluster — chips + edit toggle; caps are the
        // HOSTING PANE's publication (it also carries the outline toggle and
        // the quiet marker, so it owns the single-slot registry caps).
        // Review P3-f: the cluster rides the outlet's own gap-1 rhythm.
        <ViewerChromePortal>
          <div className="flex items-center gap-1">
            {statusChips}
            {modeToggle}
          </div>
        </ViewerChromePortal>
      ) : (
        // POO-450 (U10) row minus the POO-585 format strip (计划 §1-⑪: the
        // selection bubble covers bold/headings) and the redundant「源码」
        // text beside the toggle.
        <div className="flex min-h-[32px] flex-wrap items-center justify-end gap-2 pb-1.5">
          {statusChips}
          {modeToggle}
        </div>
      )}
      {noticeText && (
        <div role="status" data-testid="markdown-guard-notice" className="pb-1.5 text-[11px] text-amber-600 dark:text-amber-400">
          {noticeText}
        </div>
      )}
      {phase === 'wysiwyg' ? (
        <TiptapMarkdownEditor
          key={seed.generation}
          ref={(instance) => {
            handleRef.current = instance
            onEditorHandleRef.current?.(instance)
          }}
          content={seed.content}
          editable={editableNow}
          placeholder={t('fileEditor.md.placeholder')}
          onUpdate={handleUpdate}
          onSelectionUpdate={handleSelectionUpdate}
          className="min-h-0 flex-1 overflow-auto"
        />
      ) : (
        <textarea
          ref={sourceTextareaRef}
          data-testid="markdown-source-editor"
          value={sourceDraft}
          onChange={onSourceChange}
          onSelect={onSourceSelect}
          // D8 review: `readOnly`, not `disabled` — a disabled control does not
          // dispatch select events, so the >512KB source-only capture state had
          // NO selection capture (指着说 with a marked range). readOnly keeps
          // the non-editable semantics while the select path stays live.
          readOnly={!editableNow}
          spellCheck={false}
          className="min-h-0 w-full flex-1 resize-none rounded-[6px] border border-border bg-background p-3 font-mono text-[12.5px] leading-5 text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring read-only:opacity-70"
        />
      )}
    </div>
  )
}

/** Viewport rect of the current DOM selection (mini-input anchoring). */
function selectionRect(): FileSelectionAnchorHint['rect'] {
  const domSelection = window.getSelection()
  if (!domSelection || domSelection.rangeCount === 0) return null
  const rect = domSelection.getRangeAt(0).getBoundingClientRect()
  if (rect.width <= 0 && rect.height <= 0) return null
  return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
}
