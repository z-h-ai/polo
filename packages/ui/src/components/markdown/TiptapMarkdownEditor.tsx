import * as React from 'react'
import { useEditor, EditorContent } from '@tiptap/react'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import Placeholder from '@tiptap/extension-placeholder'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from './extensions/AnimatedTaskItem'
import { Mathematics } from '@tiptap/extension-mathematics'
import Image from '@tiptap/extension-image'
import FileHandler from '@tiptap/extension-file-handler'
import { Markdown as OfficialMarkdown } from '@tiptap/markdown'
import { Markdown as LegacyMarkdown } from 'tiptap-markdown'
import { tiptapCodeBlock } from './TiptapCodeBlockView'
import { TiptapBubbleMenus, INLINE_MATH_EDIT_EVENT } from './TiptapBubbleMenus'
import { TiptapSlashMenu } from './TiptapSlashMenu'
import { MermaidBlock } from './extensions/MermaidBlock'
import { looksLikeMermaidSource } from './mermaid-source'
import { LatexBlock } from './extensions/LatexBlock'
import { RichBlockInteractions } from './extensions/RichBlockInteractions'
import { cn } from '../../lib/utils'
import 'katex/dist/katex.min.css'
import './tiptap-editor.css'
import './extensions/animated-task-item.css'

export type MarkdownEngine = 'legacy' | 'official'

/**
 * POO-450 (U10): the parse/serialize-relevant node set — the editing editor
 * (below) and the guard's headless editor (`createMarkdownGuardEditor`) MUST
 * share it verbatim: a guard that parses with different nodes produces wrong
 * verdicts, and the file surface then either writes content it cannot store
 * or refuses files it could have edited. UI-only extensions (placeholder,
 * slash menu, file handler…) deliberately stay out.
 */
export function markdownCoreNodes() {
  return [
    StarterKit.configure({
      codeBlock: false,
      heading: { levels: [1, 2, 3] },
    }),
    TaskList,
    TaskItem.configure({
      nested: true,
    }),
    tiptapCodeBlock.configure({
      themes: { light: 'github-light', dark: 'github-dark' },
    }),
    MermaidBlock,
    LatexBlock,
    Image.configure({
      inline: false,
      allowBase64: true,
    }),
  ]
}

/** The legacy-engine markdown extension with the editor's exact options. */
function legacyMarkdownExtension() {
  return LegacyMarkdown.configure({
    html: false,
    transformPastedText: true,
    transformCopiedText: true,
  })
}

/**
 * POO-450 (U10): a headless editor with the SAME parse/serialize surface as
 * the legacy-mode editing editor (the file editor's default engine) — the
 * markdown round-trip guard parses and serializes candidate content through
 * it (markdown-editability.ts). No DOM required until ProseMirror parses.
 */
export function createMarkdownGuardEditor(initialContent?: string) {
  return new Editor({
    extensions: [...markdownCoreNodes(), legacyMarkdownExtension()],
    ...(initialContent !== undefined ? { content: initialContent } : {}),
  })
}


function getLegacyMarkdown(editor: { storage: { markdown?: { getMarkdown?: () => string } } }): string {
  return editor.storage.markdown?.getMarkdown?.() ?? ''
}

function getOfficialMarkdown(editor: { getMarkdown?: () => string }): string {
  return editor.getMarkdown?.() ?? ''
}

function forceShikiDecorations(editor: any) {
  try {
    if (editor?.isDestroyed) return
    const tr = editor.view?.state.tr.setMeta('shikiPluginForceDecoration', true)
    if (tr) {
      editor.view?.dispatch(tr)
    }
  } catch {
    // Best-effort refresh only.
  }
}

function scheduleShikiRefresh(editor: any) {
  forceShikiDecorations(editor)

  for (const delay of [80, 220, 450]) {
    setTimeout(() => {
      forceShikiDecorations(editor)
    }, delay)
  }
}

const INLINE_DOUBLE_DOLLAR_REGEX = /\$\$([^\n]+?)\$\$/g
// Currency marker used during official parse to avoid accidental math tokenization.
const CURRENCY_MARKER = '¤'
const CURRENCY_RANGE_REGEX = /\$(\d[\dA-Za-z.,]*\s*[–-]\s*)\$(\d[\dA-Za-z.,]*)/g
const CURRENCY_AMOUNT_REGEX = /\$(\d[\dA-Za-z.,]*)/g

/**
 * Normalize markdown for official TipTap parser:
 * - Keep product policy: users write math with $$...$$
 * - Convert same-line $$...$$ to inline $...$ (TipTap inline math)
 * - Escape currency-like dollars ($100, $2M...) so they don't become inline math nodes
 */
export function preprocessMarkdownForOfficial(markdown: string): string {
  let index = 0
  const placeholders = new Map<string, string>()

  const withPlaceholders = markdown.replace(INLINE_DOUBLE_DOLLAR_REGEX, (_, latex: string) => {
    const key = `@@CA_INLINE_MATH_${index++}@@`
    placeholders.set(key, latex)
    return key
  })

  const rangeProtected = withPlaceholders.replace(
    CURRENCY_RANGE_REGEX,
    (_match, left: string, right: string) => `${CURRENCY_MARKER}${left}${CURRENCY_MARKER}${right}`
  )

  const amountProtected = rangeProtected.replace(
    CURRENCY_AMOUNT_REGEX,
    (_match, amount: string) => `${CURRENCY_MARKER}${amount}`
  )

  return amountProtected.replace(/@@CA_INLINE_MATH_\d+@@/g, (key) => {
    const latex = placeholders.get(key) ?? ''
    return `$${latex}$`
  })
}

/** Undo parser-safety escaping in serialized markdown. */
export function postprocessMarkdownFromOfficial(markdown: string): string {
  return markdown.replaceAll(CURRENCY_MARKER, '$')
}

const MERMAID_FILE_EXTENSIONS = new Set(['mmd', 'mermaid'])

export function isMermaidFilename(fileName: string): boolean {
  const ext = fileName.toLowerCase().split('.').pop()
  return ext != null && MERMAID_FILE_EXTENSIONS.has(ext)
}

export function extractMermaidSource(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed) return null

  const fenced = trimmed.match(/^```mermaid\s*\n([\s\S]*?)\n```$/i)
  if (fenced?.[1]) {
    const source = fenced[1].trim()
    return source.length > 0 ? source : null
  }

  return looksLikeMermaidSource(trimmed) ? trimmed : null
}

/** POO-450 (U10): serialized markdown of the current document (per engine). */
export function serializeEditorMarkdown(
  editor: { getMarkdown?: () => string; storage: { markdown?: { getMarkdown?: () => string } } },
  useOfficial: boolean,
): string {
  return useOfficial
    ? postprocessMarkdownFromOfficial(getOfficialMarkdown(editor as { getMarkdown?: () => string }))
    : getLegacyMarkdown(editor as { storage: { markdown?: { getMarkdown?: () => string } } })
}

/** POO-450 (U10): 1-based line (top-level block index) + col (text offset). */
export function lineColFromSelection(state: {
  doc: { resolve(pos: number): { index(depth: number): number; parentOffset: number } }
  selection: { from: number }
}): { line: number; col: number } {
  try {
    const $pos = state.doc.resolve(state.selection.from)
    return { line: $pos.index(0) + 1, col: $pos.parentOffset + 1 }
  } catch {
    return { line: 1, col: 1 }
  }
}

/** Structural ProseMirror node slice for the flatten walk. */
interface PmLikeNode {
  isText: boolean
  isLeaf: boolean
  isBlock: boolean
  text: string | null
  content: { size: number }
  textBetween(from: number, to: number, blockSeparator?: string, leafText?: string): string
  forEach(cb: (child: PmLikeNode, offset: number, index: number) => void): void
}

type MinimalEditor = {
  state: {
    doc: PmLikeNode
    selection: { from: number; to: number }
  }
  chain(): {
    insertContentAt(range: { from: number; to: number }, value: string): { run(): boolean }
  }
}

/**
 * Rebuild the document text EXACTLY as `doc.textBetween(0, size, '\n', '')`
 * does (same `separated` discipline: a block separator is emitted before a
 * block only when the previous visited node was not a block) while recording
 * the ProseMirror position of every character. Separator characters map to
 * the position before the following block; leaf nodes (images, hard breaks)
 * contribute nothing (leafText '') but still unseparate, matching the engine.
 */
function flattenDocText(doc: PmLikeNode): { text: string; positions: number[] } {
  let text = ''
  const positions: number[] = []
  let separated = true
  const visit = (node: PmLikeNode, nodePos: number): void => {
    node.forEach((child, offset) => {
      const childPos = nodePos + offset + 1
      if (child.isText) {
        const value = child.text ?? ''
        for (let i = 0; i < value.length; i++) {
          text += value.charAt(i)
          positions.push(childPos + i)
        }
        separated = false
      } else if (child.isLeaf) {
        separated = false
      } else if (child.isBlock) {
        if (!separated) {
          text += '\n'
          positions.push(childPos - 1)
        }
        separated = true
        visit(child, childPos)
      }
    })
  }
  visit(doc, 0)
  return { text, positions }
}

/**
 * POO-450 (U10): ONE-transaction text replacement (mechanism 5's editor-side
 * seam). `find` is located in the '\n'-joined document text — searched first
 * within a drift window around the 1-based `line`/`col` anchor, then
 * globally — and the mapped ProseMirror range is replaced with `set.text` in
 * a single (⌘Z-able) transaction. Returns false — document untouched — when
 * the target cannot be found or does not map to a text range.
 */
function applyMarkdownTextChange(
  editor: MinimalEditor,
  input: { find: string; set: { text: string }; line?: number; col?: number },
  useOfficial: boolean,
): boolean {
  void useOfficial
  const { doc } = editor.state
  const size = doc.content.size
  if (size === 0 || !input.find) return false
  const { text: docText, positions } = flattenDocText(doc)
  if (docText.length !== positions.length) return false
  if (!docText.includes(input.find)) return false

  let searchStart = 0
  if (typeof input.line === 'number' && input.line > 0) {
    const lines = docText.split('\n')
    const lineIdx = Math.min(input.line - 1, lines.length - 1)
    let anchor = 0
    for (let i = 0; i < lineIdx; i++) anchor += (lines[i]?.length ?? 0) + 1
    anchor += Math.max(0, (input.col ?? 1) - 1)
    // Drift window (±200 chars ≈ a line of slack): anchor-first matching;
    // falls through to the global search when the anchor has moved.
    const windowStart = Math.max(0, anchor - 200)
    const local = docText.slice(windowStart, anchor + input.find.length + 200).indexOf(input.find)
    if (local >= 0) searchStart = windowStart + local
  }
  const at = docText.indexOf(input.find, searchStart)
  const index = at >= 0 ? at : docText.indexOf(input.find)
  if (index < 0) return false
  const endIndex = index + input.find.length
  if (endIndex > positions.length) return false
  const from = positions[index]
  const last = positions[endIndex - 1]
  if (from === undefined || last === undefined) return false
  const to = last + 1
  if (!(to > from)) return false
  return editor.chain().insertContentAt({ from, to }, input.set.text).run()
}

async function readFileAsDataUrl(file: File): Promise<string> {
  return await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result
      if (typeof result === 'string') resolve(result)
      else reject(new Error('Failed to read file as data URL'))
    }
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'))
    reader.readAsDataURL(file)
  })
}

async function readImageDimensions(src: string): Promise<{ width: number; height: number } | null> {
  return await new Promise((resolve) => {
    const image = new globalThis.Image()
    image.onload = () => {
      if (!image.naturalWidth || !image.naturalHeight) {
        resolve(null)
        return
      }
      resolve({ width: image.naturalWidth, height: image.naturalHeight })
    }
    image.onerror = () => resolve(null)
    image.src = src
  })
}

function insertMermaidBlock(editor: NonNullable<ReturnType<typeof useEditor>>, source: string, pos?: number) {
  const payload = {
    type: 'mermaidBlock',
    attrs: { code: source },
  }

  const chain = editor.chain().focus()
  if (typeof pos === 'number') chain.setTextSelection(pos)
  chain.insertContent(payload).run()
}

function insertImageNode(
  editor: NonNullable<ReturnType<typeof useEditor>>,
  src: string,
  pos?: number,
  dimensions?: { width: number; height: number } | null,
) {
  const chain = editor.chain().focus()
  if (typeof pos === 'number') chain.setTextSelection(pos)
  chain.setImage({
    src,
    ...(dimensions?.width && dimensions?.height
      ? { width: dimensions.width, height: dimensions.height }
      : {}),
  }).run()
}

async function handleDroppedOrPastedFiles(
  editor: NonNullable<ReturnType<typeof useEditor>>,
  files: File[],
  pos?: number,
): Promise<void> {
  for (const file of files) {
    if (file.type.startsWith('image/')) {
      const src = await readFileAsDataUrl(file)
      const dimensions = await readImageDimensions(src)
      insertImageNode(editor, src, pos, dimensions)
      continue
    }

    if (!isMermaidFilename(file.name)) continue
    const text = await file.text()
    const source = extractMermaidSource(text) ?? text.trim()
    if (!source) continue
    insertMermaidBlock(editor, source, pos)
  }
}

export interface TiptapMarkdownEditorProps {
  /** Markdown string content */
  content: string
  /** Called when content changes */
  onUpdate?: (markdown: string) => void
  /** Placeholder text when empty */
  placeholder?: string
  className?: string
  /** Whether the editor is editable */
  editable?: boolean
  /**
   * Migration flag for markdown engine foundations.
   * - `legacy`: tiptap-markdown (default for safe rollout)
   * - `official`: @tiptap/markdown + mathematics extension
   */
  markdownEngine?: MarkdownEngine
  /**
   * POO-450 (U10): fired whenever the editor selection moves. `line`/`col`
   * are 1-based; `line` counts top-level blocks, `col` is the text offset
   * inside the containing text parent; `text` is the selected plain text
   * (empty string when the selection is collapsed).
   */
  onSelectionUpdate?: (info: { line: number; col: number; text: string }) => void
  /**
   * POO-450 (U10): Escape is never consumed by the editor — the event keeps
   * ProseMirror's default handling and the surface (file editor) blurs focus
   * itself. Called when Escape is pressed while the editor has focus.
   */
  onEscape?: () => void
}

/**
 * POO-450 (U10): the imperative handle the file editor surface drives. All
 * methods are null-safe no-ops once the editor is destroyed. The legacy
 * props (content/onUpdate/…) stay untouched so existing playground mounts
 * behave exactly as before.
 */
export interface TiptapMarkdownEditorHandle {
  /** The current serialized markdown (the same string onUpdate receives). */
  getMarkdown(): string
  /** Replace the whole document with `text` (parsed as markdown, ONE transaction → ⌘Z-able). */
  setMarkdown(text: string): void
  /**
   * Apply ONE text replacement as a single transaction: the first occurrence
   * of `find` (searched near the `line`/`col` 1-based anchor first, then
   * globally in the '\n'-joined document text) becomes `set.text`.
   * Returns false (document untouched) when the target text is not found.
   */
  applyTextChange(input: { find: string; set: { text: string }; line?: number; col?: number }): boolean
  focus(): void
  blur(): void
  /** The editor's own history — ⌘Z inside the editor stays editor-local. */
  undo(): boolean
  canUndo(): boolean
  /** Select a ProseMirror position range (reveal/selection flows). */
  selectRange(from: number, to?: number): void
  /** Format-strip actions (POO-450 裁决 1: bold + heading level only). */
  toggleBold(): boolean
  setHeadingLevel(level: 1 | 2 | 3 | 0): boolean
  isBoldActive(): boolean
  /** 0 = body text (not a heading). */
  activeHeadingLevel(): 0 | 1 | 2 | 3
  /** Selection→anchor helper for the file editor surface. */
  lineCol(): { line: number; col: number }
}

export const TiptapMarkdownEditor = React.forwardRef<TiptapMarkdownEditorHandle, TiptapMarkdownEditorProps>(
  function TiptapMarkdownEditor({
    content,
    onUpdate,
    placeholder = 'Write something...',
    className,
    editable = true,
    markdownEngine = 'legacy',
    onSelectionUpdate,
    onEscape,
  }, ref) {
  const onUpdateRef = React.useRef(onUpdate)
  onUpdateRef.current = onUpdate
  const onSelectionUpdateRef = React.useRef(onSelectionUpdate)
  onSelectionUpdateRef.current = onSelectionUpdate
  const onEscapeRef = React.useRef(onEscape)
  onEscapeRef.current = onEscape

  // Ref for the editor instance — used by the Mathematics onClick callback
  // which is created at extension-configure time (before useEditor returns).
  const editorRef = React.useRef<ReturnType<typeof useEditor>>(null!)

  const useOfficialMarkdown = markdownEngine === 'official'

  const extensions = React.useMemo(() => {
    const base = [
      ...markdownCoreNodes(),
      Placeholder.configure({ placeholder }),
      FileHandler.configure({
        onPaste: async (editor, files) => {
          if (!editable || files.length === 0) return
          await handleDroppedOrPastedFiles(editor as NonNullable<ReturnType<typeof useEditor>>, files)
        },
        onDrop: async (editor, files, pos) => {
          if (!editable || files.length === 0) return
          await handleDroppedOrPastedFiles(editor as NonNullable<ReturnType<typeof useEditor>>, files, pos)
        },
      }),
      RichBlockInteractions,
      ...(editable ? [TiptapSlashMenu] : []),
    ]

    if (useOfficialMarkdown) {
      return [
        ...base,
        Mathematics.configure({
          inlineOptions: {
            onClick: (_node, pos) => {
              const e = editorRef.current
              if (!e) return
              e.chain().focus().setNodeSelection(pos).run()
              // Emit after selection so BubbleMenu mounts, then the event activates the input
              queueMicrotask(() => (e as any).emit(INLINE_MATH_EDIT_EVENT))
            },
          },
          katexOptions: {
            throwOnError: false,
            strict: false,
          },
        }),
        OfficialMarkdown.configure({
          markedOptions: {
            gfm: true,
          },
        }),
      ]
    }

    return [...base, legacyMarkdownExtension()]
  }, [placeholder, useOfficialMarkdown])

  const initialContent = useOfficialMarkdown
    ? preprocessMarkdownForOfficial(content)
    : content

  const editor = useEditor({
    extensions,
    content: initialContent,
    ...(useOfficialMarkdown ? { contentType: 'markdown' as const } : {}),
    editable,
    editorProps: {
      attributes: {
        class: 'tiptap-prose outline-none',
      },
      // POO-450 (U10): Escape is reported and NEVER consumed (return false) —
      // the file editor surface blurs focus on it (退出编辑，不关宿主); ⌘Z
      // keeps the editor's own history (the U9 file-level capture already
      // steps aside for contentEditable targets).
      handleKeyDown: (_view, event) => {
        if (event.key === 'Escape') onEscapeRef.current?.()
        return false
      },
      handlePaste: (_view, event) => {
        if (!editable) return false
        if (event.clipboardData?.files?.length) return false

        const text = event.clipboardData?.getData('text/plain') ?? ''
        const source = extractMermaidSource(text)
        if (!source) return false

        const activeEditor = editorRef.current
        if (!activeEditor) return false
        insertMermaidBlock(activeEditor, source)
        return true
      },
      handleDrop: (view, event) => {
        if (!editable) return false
        if (event.dataTransfer?.files?.length) return false

        const text = event.dataTransfer?.getData('text/plain') ?? ''
        const source = extractMermaidSource(text)
        if (!source) return false

        const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos
        const activeEditor = editorRef.current
        if (!activeEditor) return false
        insertMermaidBlock(activeEditor, source, pos)
        return true
      },
    },
    onCreate: ({ editor }) => {
      queueMicrotask(() => {
        scheduleShikiRefresh(editor)
      })
    },
    onUpdate: ({ editor }) => {
      const md = useOfficialMarkdown
        ? postprocessMarkdownFromOfficial(getOfficialMarkdown(editor as { getMarkdown?: () => string }))
        : getLegacyMarkdown(editor as { storage: { markdown?: { getMarkdown?: () => string } } })
      onUpdateRef.current?.(md)
    },
    onSelectionUpdate: ({ editor }) => {
      const handler = onSelectionUpdateRef.current
      if (!handler) return
      const { state } = editor
      const { line, col } = lineColFromSelection(state)
      const { from, to } = state.selection
      const text = from === to
        ? ''
        : state.doc.textBetween(from, to, '\n', '')
      handler({ line, col, text })
    },
  }, [useOfficialMarkdown, extensions])

  // POO-450 (U10): the imperative handle. The editor instance swaps when the
  // engine/extensions memo changes; useImperativeHandle re-runs with it.
  React.useImperativeHandle(ref, () => {
    const live = (): ReturnType<typeof useEditor> | null => (editor && !editor.isDestroyed ? editor : null)
    return {
      getMarkdown(): string {
        const e = live()
        if (!e) return ''
        return serializeEditorMarkdown(e as unknown as Parameters<typeof serializeEditorMarkdown>[0], useOfficialMarkdown)
      },
      setMarkdown(text: string): void {
        const e = live()
        if (!e) return
        if (useOfficialMarkdown) {
          e.commands.setContent(preprocessMarkdownForOfficial(text), { contentType: 'markdown' } as never)
        } else {
          e.commands.setContent(text)
        }
      },
      applyTextChange(input: { find: string; set: { text: string }; line?: number; col?: number }): boolean {
        const e = live()
        if (!e) return false
        return applyMarkdownTextChange(e as unknown as MinimalEditor, input, useOfficialMarkdown)
      },
      focus(): void {
        live()?.commands.focus()
      },
      blur(): void {
        const e = live()
        if (!e) return
        e.view.dom.blur()
      },
      undo(): boolean {
        const e = live()
        return e ? e.chain().focus().undo().run() : false
      },
      canUndo(): boolean {
        const e = live()
        return e ? e.can().undo() : false
      },
      selectRange(from: number, to?: number): void {
        const e = live()
        if (!e) return
        if (to === undefined) {
          e.chain().setTextSelection(from).run()
        } else {
          e.chain().setTextSelection({ from, to }).run()
        }
      },
      toggleBold(): boolean {
        const e = live()
        return e ? e.chain().focus().toggleBold().run() : false
      },
      setHeadingLevel(level: 1 | 2 | 3 | 0): boolean {
        const e = live()
        if (!e) return false
        return level === 0
          ? e.chain().focus().setNode('paragraph').run()
          : e.chain().focus().setNode('heading', { level }).run()
      },
      isBoldActive(): boolean {
        const e = live()
        return e ? e.isActive('bold') : false
      },
      activeHeadingLevel(): 0 | 1 | 2 | 3 {
        const e = live()
        if (!e) return 0
        for (const level of [1, 2, 3] as const) {
          if (e.isActive('heading', { level })) return level
        }
        return 0
      },
      lineCol(): { line: number; col: number } {
        const e = live()
        return e ? lineColFromSelection(e.state as unknown as Parameters<typeof lineColFromSelection>[0]) : { line: 1, col: 1 }
      },
    }
  }, [editor, useOfficialMarkdown])

  // Keep editorRef in sync for the Mathematics onClick callback
  editorRef.current = editor


  // Sync editable prop
  React.useEffect(() => {
    if (editor && editor.isEditable !== editable) {
      editor.setEditable(editable)
    }
  }, [editor, editable])

  // Sync content when the selected task changes (key prop handles this,
  // but as a safety net for direct content prop changes)
  const prevContentRef = React.useRef(content)
  React.useEffect(() => {
    if (editor && content !== prevContentRef.current) {
      prevContentRef.current = content

      // Important: when this editor is currently focused, treat incoming content as
      // local controlled echo and avoid setContent resets that can collapse transient
      // block states (e.g. slash-inserted code blocks) and jump selection.
      if (editor.isFocused) return

      const currentMd = useOfficialMarkdown
        ? postprocessMarkdownFromOfficial(getOfficialMarkdown(editor as { getMarkdown?: () => string }))
        : getLegacyMarkdown(editor as { storage: { markdown?: { getMarkdown?: () => string } } })

      if (currentMd !== content) {
        if (useOfficialMarkdown) {
          const normalized = preprocessMarkdownForOfficial(content)
          editor.commands.setContent(normalized, { contentType: 'markdown' } as never)
        } else {
          editor.commands.setContent(content)
        }

        queueMicrotask(() => {
          if (!editor.isDestroyed) {
            scheduleShikiRefresh(editor)
          }
        })
      }
    }
  }, [editor, content, useOfficialMarkdown])

  return (
    <div className={cn('tiptap-editor', className)}>
      <EditorContent editor={editor} />
      {editor && editable && <TiptapBubbleMenus editor={editor} />}
    </div>
  )
})
