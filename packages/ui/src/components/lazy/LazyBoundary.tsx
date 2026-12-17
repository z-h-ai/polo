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
 * - retry remounts the children with a fresh lazy instance, which re-runs the
 *   dynamic import. Modern Chromium does not cache failed module fetches, so
 *   a retry genuinely refetches the chunk.
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '../../lib/utils'

interface LazyBoundaryProps {
  /** Same-size placeholder shown while loading and behind the failure state. */
  placeholder: React.ReactNode
  /** The lazily loaded content. */
  children: React.ReactNode
}

interface BoundaryState {
  failed: boolean
  attempt: number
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
 * Class boundary owning the failure/attempt state (function components cannot
 * reset cleanly from getDerivedStateFromError across retries).
 */
class LazyBoundaryClass extends React.Component<
  LazyBoundaryProps,
  BoundaryState
> {
  state: BoundaryState = { failed: false, attempt: 0 }

  static getDerivedStateFromError(): Partial<BoundaryState> {
    return { failed: true }
  }

  retry = () => {
    this.setState((previous) => ({ failed: false, attempt: previous.attempt + 1 }))
  }

  render() {
    if (this.state.failed) {
      return <LazyFailureState placeholder={this.props.placeholder} onRetry={this.retry} />
    }
    return (
      <React.Suspense fallback={this.props.placeholder}>
        {/* attempt key: remount on retry so React.lazy re-runs its loader */}
        <React.Fragment key={this.state.attempt}>
          {this.props.children}
        </React.Fragment>
      </React.Suspense>
    )
  }
}

export function LazyBoundary({ placeholder, children }: LazyBoundaryProps) {
  return <LazyBoundaryClass placeholder={placeholder}>{children}</LazyBoundaryClass>
}
