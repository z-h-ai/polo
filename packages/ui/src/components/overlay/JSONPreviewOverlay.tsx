/**
 * JSONPreviewOverlay - Interactive JSON tree viewer overlay
 *
 * Uses @uiw/react-json-view for expand/collapse tree navigation.
 * Wraps PreviewOverlay for consistent presentation with other overlays.
 *
 * POO-585 (plan §1-⑩): inside a tabbed host (`useViewerChrome()` non-null,
 * embedded) the header is suppressed by PreviewOverlay and a 「全部复制」
 * entry (the whole document, 2-space stringify — the same shape the tree's
 * per-node copy writes) is PUBLISHED into the host's merged 「⋯」 menu.
 * Outside a host the hook pair no-ops.
 */

import * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import JsonView from '@uiw/react-json-view'
import { ContentFrame } from './ContentFrame'
import { useViewerChromeCapabilities, useViewerChromeMenuActions, type ViewerChromeCapabilities, type ViewerChromeMenuAction } from './viewer-chrome'
import { copyTextWithFeedback } from '../../lib/clipboard'

/**
 * Recursively parse stringified JSON within JSON values.
 * Handles nested patterns like {"result": "{\"nested\": \"value\"}"}
 * so they display as expandable tree nodes instead of plain strings.
 */
function deepParseJson(value: unknown): unknown {
  // Handle null/undefined
  if (value === null || value === undefined) return value

  // If it's a string, try to parse it as JSON
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        // Recursively parse the result in case of multiple nesting levels
        return deepParseJson(JSON.parse(trimmed))
      } catch {
        // Not valid JSON, return original string
        return value
      }
    }
    return value
  }

  // If it's an array, recursively process each element
  if (Array.isArray(value)) {
    return value.map(deepParseJson)
  }

  // If it's an object, recursively process each property
  if (typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value)) {
      result[key] = deepParseJson(val)
    }
    return result
  }

  // Primitives (number, boolean) - return as-is
  return value
}
import { vscodeTheme } from '@uiw/react-json-view/vscode'
import { githubLightTheme } from '@uiw/react-json-view/githubLight'
import { Braces, Copy, Check } from 'lucide-react'
import { PreviewOverlay } from './PreviewOverlay'

export interface JSONPreviewOverlayProps {
  /** Whether the overlay is visible */
  isOpen: boolean
  /** Callback when the overlay should close */
  onClose: () => void
  /** Parsed JSON data to display */
  data: unknown
  /** File path — shows dual-trigger menu badge with "Open" + "Reveal in {file manager}" */
  filePath?: string
  /** POO-304 (FP-09): name-only header badge that wins over the path badge (no menu, no path). */
  badgeTitle?: string
  /** Title to display in header (fallback when no filePath) */
  title?: string
  /** Theme mode */
  theme?: 'light' | 'dark'
  /** Optional error message */
  error?: string
  /** Render inline without dialog (for playground) */
  embedded?: boolean
}

/** POO-585: the read-only embedded JSON viewer offers the row no controls. */
const JSON_EMBEDDED_CHROME_CAPS: ViewerChromeCapabilities = {
  marker: false,
  toggleCount: 0,
  toggleLabeled: false,
  pageNav: false,
  zoom: false,
  editChips: false,
  editToggle: false,
}

/**
 * Custom theme that adapts to our app's CSS variables.
 * Falls back to VS Code dark theme colors for JSON-specific styling.
 */
const poloAiDarkTheme = {
  ...vscodeTheme,
  '--w-rjv-font-family': 'var(--font-mono, ui-monospace, monospace)',
  '--w-rjv-background-color': 'transparent',
}

const poloAiLightTheme = {
  ...githubLightTheme,
  '--w-rjv-font-family': 'var(--font-mono, ui-monospace, monospace)',
  '--w-rjv-background-color': 'transparent',
}

/**
 * POO-449 (U8): the tree's per-node copy rides the unified clipboard helper
 * (the library's own click handler fails silently). The JSON values come
 * from `JSON.parse`, so the default 2-space stringify reproduces exactly
 * what the library's handler would have copied.
 */
function JsonNodeCopyButton({ value }: { value: unknown }) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current)
  }, [])

  const handleClick = useCallback((event: React.MouseEvent) => {
    // Keep the tree's own click semantics (no node toggle under the icon).
    event.stopPropagation()
    void copyTextWithFeedback(JSON.stringify(value, null, 2)).then((ok) => {
      if (!ok) return
      setCopied(true)
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => setCopied(false), 2000)
    })
  }, [value])

  return copied ? (
    <Check
      className="ml-1.5 inline-flex cursor-pointer text-success"
      size={10}
      onClick={handleClick}
      aria-label={t('common.copied')}
    />
  ) : (
    <Copy
      className="ml-1.5 inline-flex cursor-pointer text-muted-foreground hover:text-foreground"
      size={10}
      onClick={handleClick}
      aria-label={t('common.copyJson')}
    />
  )
}

export function JSONPreviewOverlay({
  isOpen,
  onClose,
  data,
  filePath,
  badgeTitle,
  title = 'JSON',
  theme = 'dark',
  error,
  embedded,
}: JSONPreviewOverlayProps) {
  const { t } = useTranslation()
  // POO-585 复查 fix (P0 ping-pong): parents like FilePreviewPane parse the
  // file text INLINE every render, so `data` gets a fresh identity per render.
  // The action memo keyed on [data] then republished every render and, with
  // the id-only cleanup ownership check, ping-ponged the host to React's
  // #185 nested-update limit within seconds on ANY read-only json tab. The
  // action is now built ONCE per mount and its `run` reads the latest parsed
  // document through the ref (updated by an effect, so a menu click always
  // copies what the tree currently shows).
  const dataRef = useRef(data)
  useEffect(() => {
    dataRef.current = data
  })
  // POO-585 (plan §1-⑩): the whole-document copy rides the merged 「⋯」 menu
  // inside a tabbed host (no-op outside one) — 2-space stringify, matching
  // the tree's per-node copy shape. Review P2-3: the publishing requires
  // `embedded` — a MODAL overlay mounted inside a tabbed host's provider
  // (embedded=false) must leave the tab's registry (caps + published menu)
  // exactly as the tab's own viewer wrote it.
  const copyAllActions = useMemo<ViewerChromeMenuAction[]>(() => [{
    id: 'copy-all',
    i18nKey: 'common.copyAll',
    icon: 'copy',
    run: () => { void copyTextWithFeedback(JSON.stringify(dataRef.current ?? null, null, 2)) },
  }], [])
  useViewerChromeCapabilities(JSON_EMBEDDED_CHROME_CAPS, embedded === true)
  useViewerChromeMenuActions(copyAllActions, embedded === true)
  // Select theme based on mode
  const jsonTheme = useMemo(() => {
    return theme === 'dark' ? poloAiDarkTheme : poloAiLightTheme
  }, [theme])

  // Recursively parse any stringified JSON within the data for better display.
  // Guard: @uiw/react-json-view crashes on null/undefined/primitive values — wrap them
  // in an object so the viewer can render them safely.
  const processedData = useMemo(() => {
    const parsed = deepParseJson(data)
    if (parsed === null || parsed === undefined) return { '(empty)': null }
    if (typeof parsed !== 'object') return { '(root)': parsed }
    return parsed as object
  }, [data])

  return (
    <PreviewOverlay
      isOpen={isOpen}
      onClose={onClose}
      typeBadge={{
        icon: Braces,
        label: 'JSON',
        variant: 'blue',
      }}
      filePath={filePath}
      badgeTitle={badgeTitle}
      title={title}
      theme={theme}
      error={error ? { label: t('preview.parseError'), message: error } : undefined}
      embedded={embedded}
      className="bg-foreground-3"
    >
      <ContentFrame title="JSON">
        <div className="flex-1 overflow-y-auto min-h-0 p-4">
          <div className="p-4">
            <JsonView
              value={processedData}
              style={jsonTheme}
              collapsed={false}
              enableClipboard={true}
              displayDataTypes={false}
              shortenTextAfterLength={100}
            >
              {/* Custom copy icon — unified clipboard feedback (POO-449 U8) */}
              <JsonView.Copied
                render={(_props, result) => <JsonNodeCopyButton value={result.value} />}
              />
            </JsonView>
          </div>
        </div>
      </ContentFrame>
    </PreviewOverlay>
  )
}
