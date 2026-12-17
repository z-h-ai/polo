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
 *   retry a clean payload and genuinely re-runs the dynamic import; modern
 *   Chromium does not cache failed module fetches.
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '../../lib/utils'

type LazyComponent<TProps> = React.LazyExoticComponent<React.ComponentType<TProps>>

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
