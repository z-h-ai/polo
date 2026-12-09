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
 * wasm (Vite's ONE emitted copy, `?url`) as BYTES for `setWasmSource` —
 * before the viewer mounts. Under `file://` both are same-origin relative
 * fetches (verified in the spike).
 *
 * The workbook bytes over 25 MiB never reach this component: the host checks
 * `sizeBytes > 26_214_400` (the library's real rejection threshold) and goes
 * straight to the text version (rule: 大 Excel 直接文字版).
 */

import { useEffect, useRef } from 'react'
import {
  XlsxViewer,
  setWasmSource,
  useXlsxViewerController,
  type XlsxViewerController,
} from '@extend-ai/react-xlsx'
import wasmUrl from '@extend-ai/react-xlsx/duke_sheets_wasm_bg.wasm?url'
import { installLinkGuard, safeDocumentLink } from './office-link-guard'
import { cn } from '../../lib/utils'
import type { OfficeContentProps } from './OfficePreview'

let engineReady: Promise<void> | null = null

/** Worker text → Blob URL → the global the rewritten library reads; wasm
 * bytes → `setWasmSource`. Runs once per renderer lifetime. */
function prepareXlsxEngine(): Promise<void> {
  return (engineReady ??= (async () => {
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
  })())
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

export default function OfficeXlsxContent({ bytes, fileName, isDark, onOpenLink, onReady, onFailed }: OfficeContentProps) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const callbacks = useRef({ onOpenLink, onReady, onFailed })
  callbacks.current = { onOpenLink, onReady, onFailed }
  const readyRef = useRef(false)

  const controller = useXlsxViewerController({
    // The controller's `file` option wants an ArrayBuffer — copy the view so
    // an offset Uint8Array (IPC payloads) is passed whole.
    file: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    fileName,
    readOnly: true,
  })

  // Engine first, then the controller can parse; either stage failing (worker
  // blocked, wasm undecodable) continues the host's fallback chain.
  useEffect(() => {
    void prepareXlsxEngine().catch((error: unknown) => callbacks.current.onFailed(error))
  }, [])

  useEffect(() => {
    if (controller.error) callbacks.current.onFailed(controller.error)
    else if (!controller.isLoading && controller.sheets.length && !readyRef.current) {
      readyRef.current = true
      callbacks.current.onReady()
    }
  }, [controller.error, controller.isLoading, controller.sheets.length])

  // The grid is canvas — anchors are rare but the guard is free insurance;
  // the REAL link surface is the patched `onOpenLink`, gated by the same
  // allow-list before anything reaches the host's url branch.
  useEffect(() => {
    const root = rootRef.current
    return root ? installLinkGuard(root, (url) => callbacks.current.onOpenLink(url)) : undefined
  }, [])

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
