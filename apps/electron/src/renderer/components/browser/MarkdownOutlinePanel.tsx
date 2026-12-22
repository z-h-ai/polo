/**
 * MarkdownOutlinePanel (POO-449 U7) — the LEFT outline column of the markdown
 * file viewer (UEV-08). Presentational: the pane owns the heading collection
 * and the scroll tracking; this panel renders the hierarchy (level-based
 * indent), marks the active heading, and navigates with
 * `scrollIntoView({ block: 'start' })` — each target heading carries a
 * `scroll-margin-top: 8px` so it doesn't clamp against the container's top.
 */

import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import type { MarkdownHeading } from './markdown-outline'

export interface MarkdownOutlinePanelProps {
  headings: MarkdownHeading[]
  /** Index of the currently active heading (−1 = none). */
  activeIndex: number
  onSelect: (index: number) => void
}

/** Indent per outline depth (px). */
const LEVEL_INDENT = 12

export function MarkdownOutlinePanel({ headings, activeIndex, onSelect }: MarkdownOutlinePanelProps) {
  const { t } = useTranslation()
  // The scroll-margin rides the TARGET elements (set while mounted; the
  // click's scrollIntoView then lands the heading 8px below the container's
  // top edge instead of clamped against it).
  useEffect(() => {
    for (const heading of headings) heading.el.style.scrollMarginTop = '8px'
    return () => {
      for (const heading of headings) heading.el.style.scrollMarginTop = ''
    }
  }, [headings])

  return (
    <nav
      data-testid="markdown-outline"
      aria-label={t('viewer.markdown.outlineToggle')}
      className="w-[180px] shrink-0 overflow-y-auto border-r border-foreground/5 py-2"
    >
      {headings.map((heading, index) => {
        const active = index === activeIndex
        return (
          <button
            key={index}
            type="button"
            data-testid={`markdown-outline-item-${index}`}
            onClick={() => onSelect(index)}
            style={{ paddingLeft: 10 + (heading.level - 1) * LEVEL_INDENT }}
            className={cn(
              'flex w-full cursor-pointer items-center py-1 pr-2.5 text-left text-[12px] leading-snug transition-colors hover:bg-foreground/[0.05]',
              'focus:outline-none focus-visible:bg-foreground/[0.05]',
              active && 'bg-foreground/[0.05] font-medium',
              heading.level >= 4 && 'text-muted-foreground',
            )}
          >
            <span className="truncate">{heading.text}</span>
          </button>
        )
      })}
    </nav>
  )
}
