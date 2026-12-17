/**
 * LazyBoundary (POO-414 R5) — Suspense + per-boundary failure state with retry
 * for lazily loaded content chunks.
 *
 * Every lazy content boundary on this card wraps its async component here:
 * - `placeholder` shows while the chunk loads AND forms the base of the
 *   failure state (rule 02: size the placeholder like the final content);
 * - a chunk load failure or renderer error inside the chunk shows the
 *   placeholder with a retry affordance — scoped to exactly this boundary,
 *   the rest of the page keeps working (PERFR-04);
 * - the boundary OWNS the loader (`createLazyComponent`) and re-executes
 *   `React.lazy(loader)` on every retry. Each `React.lazy()` call carries its
 *   OWN load-state payload: once a payload is `Rejected` it is terminal —
 *   that instance re-throws the cached error on every render and never calls
 *   the loader again, and remounting an element (a new key, a different
 *   parent) reuses the same instance, so it cannot recover. The old code kept
 *   its single lazy instance at module level, which is why every retry shared
 *   one terminal payload. Building a fresh lazy instance per attempt hands the
 *   retry a clean payload and genuinely re-runs the dynamic import.
 *
 * But re-running `import()` alone is NOT enough: Chromium caches a FAILED
 * module fetch in its module map for the document lifetime (verified on
 * Electron 39 / Chromium 142 — after a chunk file disappears and is restored,
 * `import('<same url>')` still rejects instantly while a query-string variant
 * of the same file imports fine). So every loader goes through
 * `loadChunkWithFreshUrl`: on a failed-fetch error it re-imports the SAME
 * chunk path under a fresh `?retry=<ts>` url, which the module map has never
 * seen and therefore actually fetches. `failedChunkUrl` parses that url out
 * of Chromium's "Failed to fetch dynamically imported module: <url>" message;
 * non-fetch errors (renderer errors, other browsers' shapes) carry no url and
 * propagate untouched.
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '../../lib/utils'

type LazyComponent<TProps> = React.LazyExoticComponent<React.ComponentType<TProps>>

/** Prefix of Chromium's dynamic-import failure message, before the module url. */
const FAILED_FETCH_PREFIX = 'Failed to fetch dynamically imported module:'

/**
 * Extracts the failed module url from a dynamic-import rejection, e.g.
 * `Failed to fetch dynamically imported module: file:///…/assets/X-abc123.js`
 * (trailing whitespace/quotes stripped). Returns `null` when the error carries
 * no parsable url — non-fetch errors are not retryable this way.
 */
export function failedChunkUrl(error: unknown): string | null {
  if (!(error instanceof Error)) return null
  const prefixIndex = error.message.indexOf(FAILED_FETCH_PREFIX)
  if (prefixIndex === -1) return null
  const url = error.message
    .slice(prefixIndex + FAILED_FETCH_PREFIX.length)
    .trimStart()
    .replace(/[\s'"]+$/, '')
  return url.length > 0 ? url : null
}

/**
 * Wraps a chunk loader so a failed-fetch retry can actually succeed: the
 * failed url is re-imported with a `?retry=<ts>` query (Chromium caches failed
 * module fetches by url for the document lifetime — see the header comment —
 * so only an unseen url triggers a real fetch). Non-fetch errors rethrow as-is.
 * `importByUrl` exists for test injection only.
 */
export function loadChunkWithFreshUrl<TModule>(
  load: () => Promise<TModule>,
  importByUrl: (url: string) => Promise<TModule> = (url) => import(/* @vite-ignore */ url),
): () => Promise<TModule> {
  return async () => {
    try {
      return await load()
    } catch (error) {
      const url = failedChunkUrl(error)
      if (!url) throw error
      return importByUrl(url + (url.includes('?') ? '&' : '?') + 'retry=' + Date.now())
    }
  }
}

export interface LazyBoundaryProps<TProps> {
  /** Same-size placeholder shown while loading and behind the failure state. */
  placeholder: React.ReactNode
  /**
   * Builds a fresh lazy component. Called once on mount and once per retry —
   * must return a NEW `React.lazy(...)` instance each call.
   */
  createLazyComponent: () => LazyComponent<TProps>
  /** Renders the current lazy component instance with its props. */
  children: (lazyComponent: LazyComponent<TProps>) => React.ReactNode
}

interface BoundaryState<TProps> {
  failed: boolean
  lazyComponent: LazyComponent<TProps>
}

/** Visible only while failed: retry affordance layered over the placeholder. */
function LazyFailureState({ placeholder, onRetry }: { placeholder: React.ReactNode; onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <div className="relative" data-testid="lazy-block-failed">
      {placeholder}
      <div className="absolute inset-0 flex items-center justify-center bg-background/60">
        <button
          type="button"
          onClick={onRetry}
          data-testid="lazy-block-retry"
          className={cn(
            'px-3 py-1.5 rounded-[6px] text-[13px]',
            'bg-background border border-border shadow-minimal',
            'text-foreground hover:bg-foreground/[0.03] cursor-pointer',
            'focus:outline-none focus-visible:ring-1 focus-visible:ring-ring',
          )}
        >
          {t('common.retry')}
        </button>
      </div>
    </div>
  )
}

/**
 * Class boundary owning the failure state and the current lazy instance
 * (function components cannot reset cleanly from getDerivedStateFromError
 * across retries).
 */
class LazyBoundaryClass<TProps> extends React.Component<
  LazyBoundaryProps<TProps>,
  BoundaryState<TProps>
> {
  state: BoundaryState<TProps> = { failed: false, lazyComponent: this.props.createLazyComponent() }

  // Static members cannot reference the class type parameter, so the success
  // case is spelled out; it is assignable to Partial<BoundaryState<TProps>>.
  static getDerivedStateFromError(): { failed: true } {
    return { failed: true }
  }

  retry = () => {
    // A rejected lazy payload is terminal; the only recovery is a new lazy
    // instance that re-runs the loader (see header comment).
    const freshLazyComponent = this.props.createLazyComponent()
    this.setState({ failed: false, lazyComponent: freshLazyComponent })
  }

  render() {
    if (this.state.failed) {
      return <LazyFailureState placeholder={this.props.placeholder} onRetry={this.retry} />
    }
    return (
      <React.Suspense fallback={this.props.placeholder}>
        {this.props.children(this.state.lazyComponent)}
      </React.Suspense>
    )
  }
}

export function LazyBoundary<TProps>(props: LazyBoundaryProps<TProps>) {
  return <LazyBoundaryClass {...props} />
}
