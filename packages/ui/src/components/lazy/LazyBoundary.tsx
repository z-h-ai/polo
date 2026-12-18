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
 *
 * Two limits of that fallback, both load-bearing:
 * - it only refreshes the url of the chunk file the dynamic import ITSELF
 *   fetched. When the failure is in a file that chunk statically imports, the
 *   sub-chunk url is unchanged and stays cache-rejected — this boundary
 *   cannot recover that; it needs a higher-level reset (e.g. app reload).
 * - the fallback imports the raw chunk namespace, but on chunks that ALSO
 *   bundle other statically-referenced modules (mermaid's
 *   `looksLikeMermaidSource`, the PDF overlay's react-pdf Document/Page/pdfjs)
 *   Rollup turns the chunk's own export into a facade and rewrites the
 *   main-path import to pick it (`import(...).then(e => e.a)`) — the main path
 *   then resolves to the facade `{ X }` while the fallback sees the raw
 *   `{ M, a: { X }, l }`. A chunk whose statically-referenced exports are only
 *   its own keeps the direct shape. Consumers must extract the component
 *   through `pickChunkExport`, never read it off the namespace directly.
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '../../lib/utils'

type LazyComponent<TProps> = React.LazyExoticComponent<React.ComponentType<TProps>>

/** Chromium's dynamic-import failure message: prefix + the failed module url. */
const FAILED_FETCH_PATTERN = /^Failed to fetch dynamically imported module: (\S+)/

/**
 * Extracts the failed module url from a dynamic-import rejection, e.g.
 * `Failed to fetch dynamically imported module: file:///…/assets/X-abc123.js`
 * (anchored to the message start; trailing whitespace/quotes stripped).
 * Returns `null` when the error carries no parsable url — non-fetch errors
 * are not retryable this way.
 */
export function failedChunkUrl(error: unknown): string | null {
  if (!(error instanceof Error)) return null
  const match = FAILED_FETCH_PATTERN.exec(error.message)
  const url = match?.[1]?.replace(/[\s'"]+$/, '')
  return url ? url : null
}

/**
 * Per-original-url memo of in-flight/done fallback imports. The original url
 * keeps returning the cached failure for the document lifetime, so every
 * mount/retry of every boundary would otherwise re-fetch and re-evaluate the
 * whole chunk under yet another timestamp; sharing one fallback promise keeps
 * that at most once per url. A failed fallback is evicted so the next attempt
 * really re-initiates.
 */
const freshUrlImports = new Map<string, Promise<unknown>>()

/**
 * Wraps a chunk loader so a failed-fetch retry can actually succeed: the
 * failed url is re-imported with a `?retry=<ts>` query (Chromium caches failed
 * module fetches by url for the document lifetime — see the header comment —
 * so only an unseen url triggers a real fetch). Fallback imports are memoized
 * per original url (see `freshUrlImports`). The fallback resolves to the
 * chunk's RAW namespace, which may differ from the main path's Rollup facade
 * shape — extract the component with `pickChunkExport`. Non-fetch errors
 * rethrow as-is. `importByUrl` exists for test injection only.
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
      let freshImport = freshUrlImports.get(url)
      if (!freshImport) {
        freshImport = importByUrl(url + (url.includes('?') ? '&' : '?') + 'retry=' + Date.now())
        freshUrlImports.set(url, freshImport)
        // Success stays memoized (an imported module never needs refreshing
        // again); failure frees the slot so the next retry picks a new url.
        freshImport.catch(() => {
          if (freshUrlImports.get(url) === freshImport) freshUrlImports.delete(url)
        })
      }
      return freshImport as Promise<TModule>
    }
  }
}

/** Test isolation only: clears the per-url fallback memo between test cases. */
export function __resetChunkRetryMemoForTests(): void {
  freshUrlImports.clear()
}

/**
 * Resolves a named export from either namespace shape the two load paths
 * produce: the direct chunk namespace `{ X }`, or Rollup's facade shape
 * `{ a: { X } }` that the fallback's raw `import()` sees when the chunk also
 * bundles statically-referenced modules and the main-path import was rewritten
 * to `import(...).then(e => e.a)`.
 */
export function pickChunkExport(ns: object, name: string): unknown {
  const direct = (ns as Record<string, unknown>)[name]
  if (direct !== undefined) return direct
  for (const value of Object.values(ns as Record<string, unknown>)) {
    if (typeof value === 'object' && value !== null && name in value) {
      return (value as Record<string, unknown>)[name]
    }
  }
  throw new Error(`lazy chunk has no export "${name}" (exports: ${Object.keys(ns).join(', ')})`)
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
