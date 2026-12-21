/**
 * PptxSearchPanel (POO-449 U6b) — the pptx find receiver (UEV-07/11). Docks
 * INLINE under the Office header — NOT a portal and NOT a body-layer entry:
 * it lives inside the viewer chrome and unmounts with it (leaving the polo
 * surface tears the whole viewer down anyway).
 *
 * - the 200ms input debounce lives HERE (the chrome layer, §U6a); the search
 *   itself is the view API's `searchPresentation` (model-level, grouped per
 *   slide ascending);
 * - a hit row reads 「第 N 页 · k 处」 plus the first match's snippet; clicking
 *   it jumps to the slide (`goToSlide` — indicator flips at once) and draws
 *   the highlight overlays for EVERY hit on that page, the clicked row's
 *   first hit marked `.is-active`;
 * - no matches → 「没有找到「…」」; closing (the header toggle or Esc) hands
 *   to the parent, which clears the highlights.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Search, X } from 'lucide-react'
import type { PptxSearchHit, PptxViewApi } from './pptx-view-api'
import { cn } from '../../lib/utils'

/** The chrome-layer input debounce (§U6a 定案: 200ms). */
const SEARCH_DEBOUNCE_MS = 200

export interface PptxSearchPanelProps {
  /** The running pptx view API (absent until the content built the deck). */
  api: PptxViewApi | null
  /**
   * A bump opens focus on the input — OfficePreview forwards the tab's ⌘F
   * request nonce; the initial mount focuses too when a nonce arrived.
   */
  focusSignal?: number
  onClose: () => void
}

export function PptxSearchPanel({ api, focusSignal, onClose }: PptxSearchPanelProps) {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<PptxSearchHit[]>([])

  // ⌘F / initial mount: focus the input.
  useEffect(() => {
    inputRef.current?.focus()
  }, [focusSignal])

  // Escape closes (the parent clears the highlights); the stop keeps the
  // viewer/page-level Escape handlers out of the way.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      onClose()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  // The debounced search. The latest api wins (the deck may still be building
  // when the panel opens) — review P2-4: `api` is a DEPENDENCY, so a query
  // typed before the deck finished building re-runs the moment the api lands
  // (otherwise the panel stuck on 「没有找到」 until retyping).
  const apiRef = useRef(api)
  apiRef.current = api
  useEffect(() => {
    const timer = setTimeout(() => {
      setHits(apiRef.current?.search(query) ?? [])
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query, api])

  const selectHit = useCallback((hit: PptxSearchHit) => {
    const current = apiRef.current
    if (!current) return
    current.clearHighlights()
    current.goToSlide(hit.slideIndex)
    // Draw EVERY hit on the page; the clicked row's first match is the active
    // one (`.is-active` outline).
    for (const [index, result] of hit.results.entries()) {
      void current.highlight(result, { active: index === 0 })
    }
  }, [])

  const trimmed = query.trim()

  return (
    <div
      className="flex min-h-0 shrink-0 flex-col border-b border-border/50 bg-background"
      data-testid="office-search-panel"
    >
      <div className="flex items-center gap-2 px-3 py-1.5">
        <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          ref={inputRef}
          data-testid="office-search-input"
          value={query}
          placeholder={t('viewer.pptx.searchPlaceholder')}
          aria-label={t('viewer.pptx.searchPlaceholder')}
          onChange={(event) => setQuery(event.target.value)}
          className="h-6 min-w-0 flex-1 bg-transparent text-[12px] outline-none placeholder:text-muted-foreground/70"
        />
        <button
          type="button"
          aria-label={t('common.closeEsc')}
          title={t('common.closeEsc')}
          data-testid="office-search-close"
          onClick={onClose}
          className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[4px] text-muted-foreground/70 transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
      {trimmed !== '' && (
        <div
          data-testid="office-search-results"
          className="max-h-[180px] min-h-0 overflow-y-auto px-1.5 pb-1.5"
        >
          {hits.length === 0 ? (
            <div className="px-2 py-1.5 text-[12px] text-muted-foreground">
              {t('viewer.pptx.searchNoResults', { query: trimmed })}
            </div>
          ) : (
            hits.map((hit) => (
              <button
                key={hit.slideIndex}
                type="button"
                data-testid={`office-search-hit-${hit.slideIndex}`}
                data-slide={hit.slideIndex}
                onClick={() => selectHit(hit)}
                className={cn(
                  'flex w-full cursor-pointer flex-col gap-0.5 rounded-[6px] px-2 py-1.5 text-left transition-colors hover:bg-foreground/[0.05]',
                  'focus:outline-none focus-visible:bg-foreground/[0.05]',
                )}
              >
                <span className="text-[12px] font-medium">
                  {t('viewer.pptx.searchHitItem', { page: hit.slideIndex + 1, count: hit.count })}
                </span>
                {hit.snippet && (
                  <span className="truncate text-[11px] text-muted-foreground">{hit.snippet}</span>
                )}
              </button>
            ))
          )}
        </div>
      )}
    </div>
  )
}
