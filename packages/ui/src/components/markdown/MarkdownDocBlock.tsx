/**
 * MarkdownDocBlock - Renders ```markdown-preview code blocks as inline rendered markdown.
 *
 * Loads markdown content from file(s) (via `src` or `items` field) and renders
 * it through the shared `Markdown` component. Supports multiple items with a
 * tab bar for switching between them.
 *
 * Expected JSON shapes:
 * Single item:
 * {
 *   "src": "/absolute/path/to/file.md",
 *   "title": "Optional title"
 * }
 *
 * Multiple items:
 * {
 *   "title": "Spec drafts",
 *   "items": [
 *     { "src": "/path/to/v1.md", "label": "v1" },
 *     { "src": "/path/to/v2.md", "label": "v2" }
 *   ]
 * }
 *
 * Recursion guard: the inner `Markdown` invocation passes
 * `disablePreviewBlocks={new Set(['markdown-preview'])}` so a nested
 * `markdown-preview` fence falls through to a regular code block instead of
 * recursing forever. Other preview blocks (datatable, mermaid, …) still work.
 */

import * as React from 'react'
import { useSyncExternalStore } from 'react'
import { Check, FileText, Loader2, Maximize2, Upload } from 'lucide-react'
import { cn } from '../../lib/utils'
import { CodeBlock } from './CodeBlock'
import { ItemNavigator } from '../overlay/ItemNavigator'
import { usePlatform } from '../../context/PlatformContext'
import { useSaveToProject } from '../../context/SaveToProjectContext'
import { useTranslation } from 'react-i18next'
import { Markdown } from './Markdown'
import {
  parseMarkdownPreviewSpec,
  normalizePreviewItems,
  type MarkdownPreviewItem,
} from './markdown-preview-helpers'

class MarkdownDocBlockErrorBoundary extends React.Component<
  { children: React.ReactNode; fallback: React.ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false }
  static getDerivedStateFromError() { return { hasError: true } }
  componentDidCatch(error: Error) {
    console.warn('[MarkdownDocBlock] Render failed, falling back to CodeBlock:', error)
  }
  render() {
    if (this.state.hasError) return this.props.fallback
    return this.props.children
  }
}

const DISABLE_INNER_MARKDOWN_PREVIEW: ReadonlySet<'markdown-preview'> = new Set(['markdown-preview'])

export interface MarkdownDocBlockProps {
  code: string
  className?: string
  onUrlClick?: (url: string) => void
  onFileClick?: (path: string, opts?: { relativeToSession: boolean; rawPath?: string }) => void
  /** POO-304 (D1): `polo-file://` reference routing for nested content. */
  onProjectFileClick?: (assetId: string, version: string | null, title?: string) => void
  onFactEntryClick?: (entryId: string, version: string | null, title?: string) => void
  /** POO-367 Q2-C: the block identity from the renderer (`blk-…`), the
   * upload entry's green-state originKey (`block:<id>`). Absent → no entry. */
  blockId?: string
}

/** Stable no-ops so useSyncExternalStore stays legal while gated off. */
const noopSubscribe = () => () => {}
const noopVersion = () => 0

export function MarkdownDocBlock({ code, className, onUrlClick, onFileClick, onProjectFileClick, onFactEntryClick, blockId }: MarkdownDocBlockProps) {
  const { t } = useTranslation()
  const { onReadFile } = usePlatform()
  const saveActions = useSaveToProject()

  const spec = React.useMemo(() => parseMarkdownPreviewSpec(code), [code])
  const items = React.useMemo<MarkdownPreviewItem[]>(() => normalizePreviewItems(spec), [spec])

  const [activeIndex, setActiveIndex] = React.useState(0)
  const [isFullscreen, setIsFullscreen] = React.useState(false)

  const [contentCache, setContentCache] = React.useState<Record<string, string>>({})
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const activeItem = items[activeIndex]
  const activeContent = activeItem ? contentCache[activeItem.src] : undefined

  // POO-367 Q2-C upload entry state. The store subscription is unconditional
  // (hooks before the early fallback return); the entry itself only renders
  // when a controller is mounted AND the block identity exists.
  const statusVersion = useSyncExternalStore(
    saveActions ? saveActions.subscribeStatus : noopSubscribe,
    saveActions ? saveActions.getStatusVersion : noopVersion,
  )
  void statusVersion
  const uploadOriginKey = blockId ? `block:${blockId}` : null
  const uploadStatus = saveActions && uploadOriginKey ? saveActions.statusOf(uploadOriginKey) : null
  const uploadUploading = uploadStatus?.phase === 'uploading'
  const uploadDone = uploadStatus?.phase === 'done'
  const uploadTarget = activeItem?.src ?? null
  const uploadLabel = uploadDone
    ? t('projectContext.saveToProject.uploaded')
    : t('projectContext.saveToProject.entryCard')
  const handleUploadClick = React.useCallback(() => {
    if (!saveActions || !uploadOriginKey || !uploadTarget) return
    if (uploadDone && uploadStatus?.assetId) {
      saveActions.onViewAsset(uploadStatus.assetId)
      return
    }
    if (uploadUploading) return
    saveActions.uploadFile(uploadTarget, uploadOriginKey)
  }, [saveActions, uploadOriginKey, uploadTarget, uploadDone, uploadStatus?.assetId, uploadUploading])

  React.useEffect(() => {
    if (!activeItem) {
      setActiveIndex(0)
      return
    }
    if (activeIndex > items.length - 1) {
      setActiveIndex(0)
    }
  }, [activeIndex, activeItem, items.length])

  React.useEffect(() => {
    if (!activeItem?.src || !onReadFile) return
    if (contentCache[activeItem.src] !== undefined) {
      setError(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    onReadFile(activeItem.src)
      .then((content) => {
        if (cancelled) return
        setContentCache((prev) => ({ ...prev, [activeItem.src]: content }))
      })
      .catch((err) => {
        if (cancelled) return
        setError(err instanceof Error ? err.message : 'Failed to read markdown file')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [activeItem?.src, onReadFile, contentCache])

  const fallback = <CodeBlock code={code} language="json" mode="full" className={className} />

  if (!spec || items.length === 0) {
    return fallback
  }

  const hasMultiple = items.length > 1
  const headerTitle = spec.title || t('preview.markdownPreview')

  return (
    <MarkdownDocBlockErrorBoundary fallback={fallback}>
      <div className={cn('relative group rounded-[8px] overflow-hidden border bg-muted/10', className)}>
        <div className="px-3 py-2 bg-muted/50 border-b flex items-center gap-2">
          <FileText className="w-3.5 h-3.5 text-muted-foreground/50" />
          <span className="text-[14px] text-muted-foreground font-medium flex-1">{headerTitle}</span>
          <div className="flex items-center gap-1">
            <ItemNavigator items={items} activeIndex={activeIndex} onSelect={setActiveIndex} />
            {/* POO-367 Q2-C: 上传到项目文件 — fades in with the zoom button
                (same group-hover mechanism), uploads the visible item's file. */}
            {saveActions && blockId && uploadTarget && (
              <button
                type="button"
                onClick={handleUploadClick}
                aria-label={uploadLabel}
                title={uploadLabel}
                data-testid="save-to-project-block-entry"
                data-state={uploadDone ? 'uploaded' : uploadUploading ? 'uploading' : 'idle'}
                className={cn(
                  "p-1 rounded-[6px] transition-all select-none",
                  "bg-background shadow-minimal",
                  "focus:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:opacity-100",
                  // P2-5: a DONE upload stays VISIBLE without hover (the green
                  // ✓ is the persistent Q6-B face); the idle entry fades in
                  // with the zoom button like before.
                  uploadDone || hasMultiple ? "opacity-100" : "opacity-0 group-hover:opacity-100",
                  uploadDone
                    ? "text-success"
                    : "text-muted-foreground/50 hover:text-foreground",
                  uploadUploading && "cursor-default",
                )}
              >
                {uploadUploading
                  ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  : uploadDone
                    ? <Check className="w-3.5 h-3.5" aria-hidden="true" />
                    : <Upload className="w-3.5 h-3.5" aria-hidden="true" />}
              </button>
            )}
            <button
              onClick={() => setIsFullscreen((v) => !v)}
              className={cn(
                "p-1 rounded-[6px] transition-all select-none",
                "bg-background shadow-minimal",
                "text-muted-foreground/50 hover:text-foreground",
                "focus:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:opacity-100",
                hasMultiple ? "opacity-100" : "opacity-0 group-hover:opacity-100"
              )}
              title={isFullscreen ? t('common.close') : t('preview.expandPreview')}
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <div
          className={cn(
            'relative px-3 py-2 overflow-auto',
            isFullscreen ? 'max-h-[80vh]' : 'max-h-[400px]'
          )}
        >
          {activeContent !== undefined && (
            <Markdown
              mode="minimal"
              disablePreviewBlocks={DISABLE_INNER_MARKDOWN_PREVIEW}
              onUrlClick={onUrlClick}
              onFileClick={onFileClick}
              onProjectFileClick={onProjectFileClick}
              onFactEntryClick={onFactEntryClick}
            >
              {activeContent}
            </Markdown>
          )}

          {activeContent === undefined && loading && (
            <div className="py-8 text-center text-muted-foreground text-[14px]">{t('common.loading')}</div>
          )}

          {activeContent === undefined && !loading && error && (
            <div className="py-6 text-center text-destructive/70 text-[14px]">{error}</div>
          )}

          {!isFullscreen && activeContent !== undefined && (
            <div
              className="absolute bottom-0 left-0 right-0 h-8 pointer-events-none"
              style={{
                background: 'linear-gradient(to bottom, transparent, var(--muted))',
              }}
            />
          )}
        </div>
      </div>
    </MarkdownDocBlockErrorBoundary>
  )
}
