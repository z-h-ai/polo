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
import { useFileEditorContext } from './FileEditorContext'
import { FormatStrip } from './FormatStrip'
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
  scanMarkdownConstructs,
} from './markdown-editability'
import { cn } from '@/lib/utils'

type EditorPhase = 'loading' | 'wysiwyg' | 'source'

/** Why the guard notices row is visible (null = hidden). */
type GuardNotice = 'downgraded' | 'paste' | null

export interface MarkdownFileEditorProps {
  /**
   * Optional observer for the mounted editor handle (FormatStrip uses the
   * internal ref; this lets a host surface — and the isolated tests — drive
   * real editor transactions). Called with null on unmount/mode swap.
   */
  onEditorHandle?: (handle: TiptapMarkdownEditorHandle | null) => void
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
  const getHandle = useCallback(() => handleRef.current, [])
  const onEditorHandleRef = useRef(onEditorHandle)
  onEditorHandleRef.current = onEditorHandle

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
  const loaded = (editor.snapshot as FileEditorRegistrySnapshot | null)?.loaded ?? false
  useEffect(() => {
    if (!loaded || seededRef.current) return
    const raw = getContent()
    if (raw === null) return
    seededRef.current = true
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

  /* ── WYSIWYG updates: stability gate before the content reaches autosave ── */
  const handleUpdate = useCallback((markdown: string) => {
    // Saving-time stability check (保存前只做稳定性校验): a value already
    // adopted as last-good was checked when it became last-good.
    if (markdown !== lastGoodRef.current) {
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

  /* ── Paste guard: 存不回去的写法 → 切源码并原样插入 ─────────────────── */
  const handlePasteCapture = useCallback((event: React.ClipboardEvent<HTMLDivElement>) => {
    if (phaseRef.current !== 'wysiwyg') return
    const clipboard = event.clipboardData
    if (!clipboard || clipboard.files.length > 0) return
    const text = clipboard.getData('text/plain')
    if (!text) return
    if (scanMarkdownConstructs(text).length === 0) return
    // The editor must never canonicalize a construct it cannot store:
    // intercept, downgrade, insert verbatim in the source face.
    event.preventDefault()
    event.stopPropagation()
    markMarkdownDowngraded(realPath)
    const current = getContent() ?? ''
    const joined = current.length > 0
      ? `${current}${current.endsWith('\n') ? '\n' : '\n\n'}${text}`
      : text
    enterSource(joined, 'paste')
    setContent(joined)
  }, [getContent, setContent, realPath, enterSource])

  /* ── Mode toggle ────────────────────────────────────────────────────── */
  const toggleToSource = useCallback(() => {
    // 双向一致：the source face opens on the editor truth (unsaved keystrokes
    // already flowed through onUpdate → setContent).
    enterSource(getContent() ?? '', null)
  }, [getContent, enterSource])

  const toggleToWysiwyg = useCallback(() => {
    if (sourceOnly) return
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
    setSourceDraft(event.target.value)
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
      <div className="flex min-h-[32px] flex-wrap items-center justify-between gap-2 pb-1.5">
        {phase === 'wysiwyg' ? (
          <FormatStrip getHandle={getHandle} disabled={!editableNow} />
        ) : (
          <span className="text-[11px] text-muted-foreground">{t('fileEditor.md.modeSource')}</span>
        )}
        <div className="flex items-center gap-1.5">
          <SaveStatusChip realPath={realPath} />
          <SyncStatusChip realPath={realPath} />
          {canToggle && (
            <div className="flex items-center overflow-hidden rounded-[6px] border border-border" role="group" aria-label={t('fileEditor.md.modeToggle')}>
              <button
                type="button"
                data-testid="markdown-mode-wysiwyg"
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
                {t('fileEditor.md.modeWysiwyg')}
              </button>
              <button
                type="button"
                data-testid="markdown-mode-source"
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
                {t('fileEditor.md.modeSource')}
              </button>
            </div>
          )}
        </div>
      </div>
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
          data-testid="markdown-source-editor"
          value={sourceDraft}
          onChange={onSourceChange}
          onSelect={onSourceSelect}
          disabled={!editableNow}
          spellCheck={false}
          className="min-h-0 w-full flex-1 resize-none rounded-[6px] border border-border bg-background p-3 font-mono text-[12.5px] leading-5 text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-70"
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
