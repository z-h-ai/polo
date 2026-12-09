import * as React from 'react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Code, RotateCw } from 'lucide-react'
import { CodeBlock, FullscreenOverlayBaseHeader } from '@polo-ai/ui'
import { useRegisterModal } from '@/context/ModalContext'
import type { FilePreviewState } from '@/hooks/useLinkInterceptor'
// POO-304 (D10 / 拍板点 1): the hardening moved to lib/harden-project-preview-html
// so the TAB path runs the SAME protection — this overlay keeps its behavior
// unchanged (the functions moved verbatim).
import { hardenProjectPreviewHtml } from '@/lib/harden-project-preview-html'

/**
 * The project file HTML preview overlay (POO-196, consensus S-10 + X20).
 *
 * Isolation contract (adjudication D3.1.7): a shared project file is
 * UNTRUSTED content — the document renders from `srcDoc` into a frame whose
 * sandbox keeps only `allow-scripts`, with a non-relaxable CSP `<meta>` and a
 * bootstrap guard script injected ahead of it (see
 * `lib/harden-project-preview-html.ts`, shared with the U3 file-tab path).
 *
 * Chrome (consensus X20): Esc closes (via useRegisterModal + a keydown
 * listener), focus moves into the overlay on open and returns to the trigger
 * on close, and the overlay floats on the z-modal token instead of a raw
 * z-40 absolute layer.
 */

export interface ProjectAssetPreviewOverlayProps {
  state: FilePreviewState
  isDark: boolean
  onClose: () => void
  onRetry: () => void
}

export function ProjectAssetPreviewOverlay({ state, isDark, onClose, onRetry }: ProjectAssetPreviewOverlayProps) {
  const { t } = useTranslation()
  const [source, setSource] = useState(false)
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  const restoreRef = React.useRef<HTMLElement | null>(null)
  const theme = isDark ? 'dark' : 'light'
  // This overlay is only ever fed the surface's own html preview state; the
  // union narrows here so the other preview kinds cannot reach srcDoc.
  const html = state.type === 'html' ? state : null
  const text = html?.content ?? null

  // Esc + layered close (consensus X20), same contract as ConfirmDialog.
  useRegisterModal(true, onClose)

  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('keydown', handleKeyDown, true)
    return () => document.removeEventListener('keydown', handleKeyDown, true)
  }, [onClose])

  // Focus enters the overlay on open and returns to the trigger on close.
  React.useEffect(() => {
    restoreRef.current = document.activeElement as HTMLElement | null
    containerRef.current?.focus()
    return () => {
      restoreRef.current?.focus?.()
    }
  }, [])

  return (
    <div
      ref={containerRef}
      // Fixed to the pane's viewport with the z-modal token (consensus X20):
      // the previous `absolute inset-0 z-40` resolved against whatever ancestor
      // happened to be positioned and stacked below real modals.
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={t('projectContext.preview.ariaLabel')}
      className="fixed inset-0 z-modal flex min-h-0 flex-col bg-background outline-none"
      data-testid="pc-preview-overlay"
    >
      <FullscreenOverlayBaseHeader
        onClose={onClose}
        filePath={state.filePath}
        headerActions={(
          <button
            type="button"
            title={t('browserPane.sidebar.viewSource')}
            aria-pressed={source}
            onClick={() => setSource(!source)}
            className="rounded p-1 hover:bg-muted"
            data-testid="pc-preview-source-toggle"
          >
            <Code className="h-3.5 w-3.5" />
          </button>
        )}
      />
      {text === null ? (
        <div role="status" className="p-4 text-xs text-muted-foreground">{t('common.loading')}</div>
      ) : html?.error ? (
        <div role="alert" className="p-4 text-xs">
          <p>{html.error}</p>
          <button
            type="button"
            onClick={onRetry}
            title={t('browserPane.sidebar.reload')}
            className="mt-2 rounded p-1 hover:bg-muted"
            data-testid="pc-preview-retry"
          >
            <RotateCw className="h-4 w-4" />
          </button>
        </div>
      ) : (
        <div className="relative min-h-0 flex-1">
          <iframe
            title={state.filePath}
            // Sandboxing keeps scripts only: no same-origin access, no popups,
            // no top navigation, no forms (consensus S-10).
            sandbox="allow-scripts"
            srcDoc={hardenProjectPreviewHtml(text)}
            className="h-full w-full border-0 bg-white"
            style={{ visibility: source ? 'hidden' : undefined }}
            data-testid="pc-preview-frame"
          />
          {source && (
            <div className="absolute inset-0 overflow-auto p-3" data-testid="pc-preview-source">
              <CodeBlock code={text} language="html" forcedTheme={theme} />
            </div>
          )}
        </div>
      )}
    </div>
  )
}
