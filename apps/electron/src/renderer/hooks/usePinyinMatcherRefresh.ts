import { useEffect, useState } from 'react'
import { preloadPinyinMatcher } from '@polo-ai/shared/search'

/**
 * POO-414 review fix — fallback prefetch at the pinyin search entries.
 *
 * The startup idle prefetch (main.tsx) fires ONCE: if that dynamic import
 * fails, every matcher call-site stays in substring-only mode for the whole
 * session even though a later load would succeed — `preloadPinyinMatcher`
 * resets its cached promise on failure precisely so a later call retries, but
 * nothing ever called it again. And while the module is still loading, the
 * results a user already sees were computed by the substring tiers and would
 * never refresh once the pinyin tiers arrive.
 *
 * When a search entry is active (panel open / query typed), this hook retries
 * the preload and bumps a counter once the module lands. Include the bump in
 * the filter memo's dependency array so in-flight results upgrade to the
 * pinyin tiers without retyping the query (same pattern as chronoReadyBump in
 * label-value-popover.tsx). Non-memoized call-sites just call the hook: the
 * state change itself re-renders and recomputes.
 */
export function usePinyinMatcherRefresh(active: boolean): number {
  const [pinyinReadyBump, setPinyinReadyBump] = useState(0)

  useEffect(() => {
    if (!active) return
    let cancelled = false
    void preloadPinyinMatcher()
      .then(() => {
        if (!cancelled) setPinyinReadyBump((bump) => bump + 1)
      })
      .catch(() => {
        // Substring mode keeps working; the next activation retries.
      })
    return () => {
      cancelled = true
    }
  }, [active])

  return pinyinReadyBump
}
