/**
 * POO-304 (D8) — the Excel (.xlsx) renderer, `@extend-ai/react-xlsx@0.16.0`
 * (pinned, patched — `onOpenLink` is the patch's host callback).
 *
 * Engine hand-off (the office-spike REPORT Q2 wiring, mirrored from ZCode's
 * `office-runtime/ui/viewers/XlsxView.tsx:29-36`): the library finds its
 * parsing worker via `new URL("./xlsx-worker.js", import.meta.url)`; the Vite
 * plugin (apps/electron/vite.office-xlsx-plugin.ts) rewrote that expression to
 * `globalThis.__officeXlsxWorkerUrl`, so this component fetches the
 * self-contained worker asset as TEXT, wraps it in a Blob URL, and fetches the
 * wasm (Vite's ONE emitted copy, `?url`) as BYTES for `setWasmSource`.
 * Under `file://` both are same-origin relative fetches (verified in the spike).
 *
 * U4 review (P1): the engine prepares BEFORE the viewer mounts. The library's
 * load effect runs on mount and reads `globalThis.__officeXlsxWorkerUrl` one
 * microtask later — with the old prepare-in-a-sibling-effect ordering the
 * first Worker got `undefined` and the first open of an Excel file fell back
 * to the text version. The controller hook only runs inside the inner view,
 * which mounts once the engine promise has SETTLED.
 *
 * The workbook bytes over 25 MiB never reach this component: the host checks
 * `sizeBytes > 26_214_400` (the library's real rejection threshold) and goes
 * straight to the text version (rule: 大 Excel 直接文字版).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  XlsxViewer,
  setWasmSource,
  useXlsxViewerController,
  type XlsxCellStyleContext,
  type XlsxViewerController,
} from '@extend-ai/react-xlsx'
import wasmUrl from '@extend-ai/react-xlsx/duke_sheets_wasm_bg.wasm?url'
import { installLinkGuard, safeDocumentLink } from './office-link-guard'
import { truncateFileSelectionText, useOptionalFileEditorViewerContext } from '../file-editor'
import { cn } from '../../lib/utils'
import type { OfficeContentProps } from './OfficePreview'

/** The selection text cap in CELLS (plan 机制 2: text = 各格显示值 ≤50 格). */
const XLSX_SELECTION_MAX_CELLS = 50

/* ── POO-450 U9: the assistant-change highlight (mechanism 6) ──────────────
 * The canvas grid exposes no per-cell DOM — the marks go through the viewer's
 * `getCellStyle` (pale yellow on the changed cells of the ACTIVE sheet) and
 * the reveal rides the controller's `setActiveTabIndex + selectRange` (plan
 * 机制 2's jump recipe). Canvas styles cannot transition — when the shared
 * fade-out starts the marks drop at once (the card itself still fades). */

/** A1 / A1:C5 → 0-based cell range; null on garbage. */
export function parseXlsxRangeText(rangeText: string): { start: { row: number; col: number }; end: { row: number; col: number } } | null {
  const match = /^\$?([A-Z]{1,3})\$?(\d{1,7})(?::\$?([A-Z]{1,3})\$?(\d{1,7}))?$/i.exec(rangeText.trim())
  if (!match) return null
  const columnOf = (letters: string): number => {
    let col = 0
    for (const char of letters.toUpperCase()) col = col * 26 + (char.charCodeAt(0) - 64)
    return col - 1
  }
  const startCol = columnOf(match[1]!)
  const startRow = Number(match[2]) - 1
  const endCol = match[3] ? columnOf(match[3]) : startCol
  const endRow = match[4] ? Number(match[4]) - 1 : startRow
  if (startRow < 0 || startCol < 0 || endRow < startRow || endCol < startCol) return null
  return { start: { row: startRow, col: startCol }, end: { row: endRow, col: endCol } }
}

/** The cell keys (row:col) a highlight batch marks on the given sheet. */
export function xlsxHighlightCellKeys(
  records: readonly import('@polo-ai/shared/protocol').FileEditChangeRecord[],
  sheetName: string,
): Set<string> {
  const keys = new Set<string>()
  for (const record of records) {
    if (record.anchor.kind !== 'xlsx' || record.anchor.sheetName !== sheetName) continue
    const range = parseXlsxRangeText(record.anchor.range)
    if (!range) continue
    for (let row = range.start.row; row <= range.end.row; row++) {
      for (let col = range.start.col; col <= range.end.col; col++) keys.add(`${row}:${col}`)
    }
  }
  return keys
}

let engineReady: Promise<void> | null = null

/** Worker text → Blob URL → the global the rewritten library reads; wasm
 * bytes → `setWasmSource`. Runs once per renderer lifetime — but a FAILED
 * preparation is not cached forever (U4 review P3): the promise is released
 * on rejection, so a later mount of the renderer retries (the host's fallback
 * chain can re-enter this component within the same session). */
function prepareXlsxEngine(): Promise<void> {
  engineReady ??= (async () => {
    const [workerText, wasmBytes] = await Promise.all([
      fetch('./assets/xlsx-worker.js').then((response) => {
        if (!response.ok) throw new Error(`xlsx worker request failed (${response.status})`)
        return response.text()
      }),
      fetch(wasmUrl).then((response) => {
        if (!response.ok) throw new Error(`xlsx wasm request failed (${response.status})`)
        return response.arrayBuffer()
      }),
    ])
    ;(globalThis as { __officeXlsxWorkerUrl?: string }).__officeXlsxWorkerUrl = URL.createObjectURL(
      new Blob([workerText], { type: 'text/javascript' }),
    )
    setWasmSource(new Uint8Array(wasmBytes))
  })()
  // Release the cache when the attempt fails — the NEXT mount retries.
  engineReady.catch(() => {
    if (engineReady !== null) engineReady = null
  })
  return engineReady
}

export default function OfficeXlsxContent(props: OfficeContentProps) {
  // The controller hook (and its library load effect) must not run before the
  // worker URL + wasm are in place — mount the real view only on a settled
  // engine. Anything else (blocked worker fetch, undecodable wasm) fails the
  // preparation and continues the host's fallback chain via onFailed.
  const [engineSettled, setEngineSettled] = useState(false)
  const callbacks = useRef(props)
  callbacks.current = props

  useEffect(() => {
    let active = true
    prepareXlsxEngine().then(
      () => {
        if (active) setEngineSettled(true)
      },
      (error: unknown) => {
        if (active) callbacks.current.onFailed(error)
      },
    )
    return () => {
      active = false
    }
  }, [])

  if (!engineSettled) {
    // Same look as the library's pending placeholder — the host is showing
    // the spinner-level surface while the engine assets load.
    return (
      <div
        role="status"
        aria-busy="true"
        data-testid="office-xlsx-engine-pending"
        className="h-full min-h-0 w-full bg-background"
      />
    )
  }
  return <XlsxDocumentView {...props} />
}

/** Read-only sheet tabs — the default toolbar is hidden, so the tabs come
 * back through the toolbar render prop (ZCode's preview-pane approach). */
function SheetTabs({ controller }: { controller: XlsxViewerController }) {
  if (controller.tabs.length <= 1) return null
  return (
    <div
      role="tablist"
      data-testid="office-xlsx-sheet-tabs"
      className="flex min-h-0 shrink-0 gap-1 overflow-x-auto border-b border-border px-2 py-1"
    >
      {controller.tabs.map((tab, index) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          aria-selected={index === controller.activeTabIndex}
          title={tab.name}
          onClick={() => controller.setActiveTabIndex(index)}
          className={cn(
            'h-7 max-w-48 shrink-0 truncate rounded-md px-2 text-xs transition-colors',
            index === controller.activeTabIndex
              ? 'bg-muted text-foreground'
              : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
          )}
        >
          {tab.name}
        </button>
      ))}
    </div>
  )
}

function XlsxDocumentView({ bytes, fileName, isDark, onOpenLink, onReady, onFailed }: OfficeContentProps) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const callbacks = useRef({ onOpenLink, onReady, onFailed })
  callbacks.current = { onOpenLink, onReady, onFailed }
  const readyRef = useRef(false)

  // ── POO-450 U8: the selection adapter (opt-in) ──────────────────────────
  // The library has no onSelectionChange callback — the adapter WATCHES
  // `selectedRangeAddress` / `activeTabIndex` / `revision` through effects
  // and reduces the parsed `selection` range to a FileSelection (text =
  // each cell's display value, ≤50 cells). Without a FileEditorHost above
  // this stays inert — zero extra DOM (UEE-33).
  const editorContext = useOptionalFileEditorViewerContext()
  const selectionEnabled = !!editorContext && editorContext.selectionAllowed
  const editorContextRef = useRef(editorContext)
  editorContextRef.current = editorContext

  // U4 review (P0): the buffer identity MUST be stable across renders —
  // react-xlsx's load effect keys on `file`, so a fresh ArrayBuffer per
  // render re-ran the effect forever (699 Workers in 4 s, never ready, no
  // fallback). Memoize on `bytes`; a re-render with the SAME bytes reuses
  // the buffer, new bytes (a re-read) get a fresh copy and a real reload.
  const file = useMemo(
    () =>
      // The controller's `file` option wants an ArrayBuffer — copy the view so
      // an offset Uint8Array (IPC payloads) is passed whole.
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    [bytes],
  )

  const controller = useXlsxViewerController({
    file,
    fileName,
    readOnly: true,
  })

  // Either stage failing (worker blocked, wasm undecodable) continues the
  // host's fallback chain.
  useEffect(() => {
    if (controller.error) callbacks.current.onFailed(controller.error)
    else if (!controller.isLoading && controller.sheets.length && !readyRef.current) {
      readyRef.current = true
      callbacks.current.onReady()
    }
  }, [controller.error, controller.isLoading, controller.sheets.length])

  // The grid is canvas — anchors are rare but the guard is free insurance;
  // the REAL link surface is the patched `onOpenLink`, gated by the same
  // allow-list before anything reaches the host's url branch. A `#` anchor
  // has no in-document target here (the workbook is canvas) — the guard keeps
  // those clicks cancelled (U4 review P2: xlsx/pptx 无对应物则 cancel).
  useEffect(() => {
    const root = rootRef.current
    return root ? installLinkGuard(root, (url) => callbacks.current.onOpenLink(url)) : undefined
  }, [])

  // ── POO-450 U8: watch the controller's selection (mechanism 2) ──────────
  // Deselecting the grid (null) clears the live selection — 无选区、无输入框.
  // The canvas exposes no per-cell DOM, so the anchor hint is the grid
  // element itself; the card clamps into the file area.
  useEffect(() => {
    const editor = editorContextRef.current
    if (!selectionEnabled || !editor) return
    const range = controller.selection
    if (!range || !controller.selectedRangeAddress) {
      editor.clearSelection()
      return
    }
    const sheetName = controller.activeTab?.name ?? controller.tabs[controller.activeTabIndex]?.name ?? ''
    const cells: string[] = []
    const total = (range.end.row - range.start.row + 1) * (range.end.col - range.start.col + 1)
    const cap = Math.min(XLSX_SELECTION_MAX_CELLS, total)
    outer: for (let row = range.start.row; row <= range.end.row; row++) {
      for (let col = range.start.col; col <= range.end.col; col++) {
        const display = controller.getCellDisplayValue({ row, col })
        cells.push(display)
        if (cells.length >= cap) break outer
      }
    }
    const clipped = truncateFileSelectionText(cells.join('\n'))
    // Re-render loop guard: a controller identity change with the SAME
    // selection (this effect's own setSelection re-renders the viewer) must
    // not re-emit and bump the selection version forever.
    const previous = editor.currentSelection
    if (
      previous
      && previous.format === 'xlsx'
      && previous.anchor.kind === 'xlsx'
      && previous.anchor.range === controller.selectedRangeAddress
      && previous.anchor.sheetName === sheetName
      && previous.text === clipped.text
      && !clipped.truncated === !previous.truncated
    ) return
    editor.setSelection({
      realPath: editor.realPath,
      fileName: editor.fileName,
      format: 'xlsx',
      anchor: { kind: 'xlsx', sheetName, range: controller.selectedRangeAddress },
      text: clipped.text,
      truncated: clipped.truncated,
      locate: { sheet: sheetName, range: controller.selectedRangeAddress },
    }, { element: rootRef.current?.querySelector('canvas') ?? rootRef.current, rect: null })
    // The library mutates `selection` in place on interactions; watching the
    // address + revision + tab re-runs this reduction.
  }, [controller, selectionEnabled])

  // Adapter teardown — the file fell back / swapped / unmounted.
  useEffect(() => {
    if (!selectionEnabled) return
    return () => { editorContextRef.current?.clearSelection() }
  }, [selectionEnabled])

  // ── POO-450 U9: the assistant-change highlight + reveal ─────────────────
  const changeHighlight = editorContext?.changeHighlight ?? null
  const [highlightKeys, setHighlightKeys] = useState<ReadonlySet<string>>(() => new Set())
  const activeSheetName = controller.activeTab?.name ?? controller.tabs[controller.activeTabIndex]?.name ?? ''

  useEffect(() => {
    if (!changeHighlight || changeHighlight.records.length === 0 || changeHighlight.fading) {
      setHighlightKeys((current) => (current.size === 0 ? current : new Set()))
      return
    }
    const keys = xlsxHighlightCellKeys(changeHighlight.records, activeSheetName)
    setHighlightKeys((current) => {
      if (current.size === keys.size && [...keys].every((key) => current.has(key))) return current
      return keys
    })
  }, [changeHighlight, activeSheetName])

  // Reveal: switch to the record's sheet and select its range.
  const revealedRef = useRef<string>('')
  useEffect(() => {
    if (!changeHighlight || changeHighlight.records.length === 0) return
    const active = changeHighlight.records[changeHighlight.activeIndex]
    if (!active || active.anchor.kind !== 'xlsx') return
    const signature = `${changeHighlight.seq}:${changeHighlight.activeIndex}:${active.id}`
    if (revealedRef.current === signature) return
    revealedRef.current = signature
    const target = active.anchor
    const tabIndex = controller.tabs.findIndex((tab) => tab.name === target.sheetName)
    if (tabIndex >= 0 && tabIndex !== controller.activeTabIndex) controller.setActiveTabIndex(tabIndex)
    const range = parseXlsxRangeText(target.range)
    if (range) controller.selectRange(range)
  }, [changeHighlight, controller])

  const getCellStyle = useCallback((context: XlsxCellStyleContext) => {
    if (highlightKeys.size === 0) return null
    if (!highlightKeys.has(`${context.cell.row}:${context.cell.col}`)) return null
    return { backgroundColor: 'rgba(250, 204, 21, 0.35)' }
  }, [highlightKeys])

  const handleOpenLink = (href: string) => {
    const safe = safeDocumentLink(href)
    if (!safe) return
    callbacks.current.onOpenLink(safe)
  }

  return (
    <div
      ref={rootRef}
      data-office-preview-kind="xlsx"
      data-testid="office-xlsx-content"
      className="flex h-full min-h-0 w-full min-w-0 flex-col"
    >
      <div className="min-h-0 flex-1">
        <XlsxViewer
          controller={controller}
          height="100%"
          isDark={isDark}
          readOnly
          rounded={false}
          showDefaultToolbar={false}
          toolbar={(toolbarController: XlsxViewerController) => <SheetTabs controller={toolbarController} />}
          getCellStyle={getCellStyle}
          onOpenLink={handleOpenLink}
          loadingState={
            <div
              role="status"
              aria-busy="true"
              data-testid="office-xlsx-pending"
              className="h-full min-h-0 w-full bg-background"
            />
          }
        />
      </div>
    </div>
  )
}
