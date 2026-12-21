/**
 * POO-450 (U10, 裁决 1): the markdown format strip — the editing tool row
 * above the WYSIWYG face. The button set is deliberately narrow: bold toggle
 * + heading level (正文/H1/H2/H3). NO color: Markdown has no color syntax,
 * and hard-writing inline `<span style>` would break 「文件不被改坏」.
 * Plain-text/code files never mount this strip at all (nothing to store).
 *
 * Actions go through the TiptapMarkdownEditor handle's commands; the editor's
 * own onUpdate then feeds the autosave pipeline (setContent → 1s debounce).
 * The handle arrives through a getter — the editor instance mounts after this
 * row renders, and a ref read per action avoids re-render choreography.
 */

import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Bold } from 'lucide-react'
import type { TiptapMarkdownEditorHandle } from '@polo-ai/ui/tiptap'
import { cn } from '@/lib/utils'

export interface FormatStripProps {
  /** Live handle reader (null until the editor has mounted). */
  getHandle: () => TiptapMarkdownEditorHandle | null
  /** Disabled while the surface blocks editing (e.g. lease held elsewhere). */
  disabled?: boolean
  className?: string
}

/** Poll cadence for the active-state reflection (cheap editor reads). */
const ACTIVE_STATE_POLL_MS = 250

export function FormatStrip({ getHandle, disabled, className }: FormatStripProps) {
  const { t } = useTranslation()
  // Reflect the selection's active marks/heading; a light poll keeps the
  // buttons honest without wiring a re-render into every selection change.
  const [boldActive, setBoldActive] = useState(false)
  const [headingLevel, setHeadingLevel] = useState<0 | 1 | 2 | 3>(0)

  useEffect(() => {
    let cancelled = false
    const tick = () => {
      const handle = getHandle()
      if (!handle || cancelled) return
      setBoldActive(handle.isBoldActive())
      setHeadingLevel(handle.activeHeadingLevel())
    }
    tick()
    const timer = window.setInterval(tick, ACTIVE_STATE_POLL_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [getHandle])

  const onBold = useCallback(() => {
    getHandle()?.toggleBold()
  }, [getHandle])

  const onHeading = useCallback((event: React.ChangeEvent<HTMLSelectElement>) => {
    const level = Number(event.target.value) as 0 | 1 | 2 | 3
    getHandle()?.setHeadingLevel(level)
  }, [getHandle])

  return (
    <div
      data-testid="format-strip"
      className={cn('flex items-center gap-1', className)}
      role="toolbar"
      aria-label={t('fileEditor.format.toolbar')}
    >
      <button
        type="button"
        data-testid="format-bold"
        aria-label={t('fileEditor.format.bold')}
        title={t('fileEditor.format.bold')}
        aria-pressed={boldActive}
        disabled={disabled}
        onClick={onBold}
        className={cn(
          'flex h-7 w-7 items-center justify-center rounded-[6px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground',
          boldActive && 'bg-muted text-foreground',
        )}
      >
        <Bold className="h-3.5 w-3.5" />
      </button>
      <select
        data-testid="format-heading"
        aria-label={t('fileEditor.format.heading')}
        title={t('fileEditor.format.heading')}
        disabled={disabled}
        value={headingLevel}
        onChange={onHeading}
        className="h-7 cursor-pointer rounded-[6px] border border-border bg-background px-1.5 text-[12px] text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
      >
        <option value={0}>{t('fileEditor.format.body')}</option>
        <option value={1}>{t('fileEditor.format.h1')}</option>
        <option value={2}>{t('fileEditor.format.h2')}</option>
        <option value={3}>{t('fileEditor.format.h3')}</option>
      </select>
    </div>
  )
}
