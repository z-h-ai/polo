import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'

interface SettingsPageBoundaryProps {
  children: React.ReactNode
}

interface SettingsPageBoundaryState {
  error: Error | null
  /** Bumped on retry so the subtree (the lazy settings page) remounts. */
  attempt: number
}

/**
 * POO-391 review-A: keeps a failed lazy settings page local to its panel
 * instead of letting it climb to the root boundary and blank the whole app
 * into the crash page. Deliberately narrower than `RootErrorBoundary` — the
 * same relationship `InputErrorBoundary` has to it. Retry = remount the lazy
 * page (keyed fragment), not just re-render the crashed subtree.
 */
export class SettingsPageBoundary extends React.Component<SettingsPageBoundaryProps, SettingsPageBoundaryState> {
  state: SettingsPageBoundaryState = { error: null, attempt: 0 }

  static getDerivedStateFromError(error: Error): SettingsPageBoundaryState {
    return { error, attempt: 0 }
  }

  componentDidCatch(error: Error) {
    console.error('[SettingsPageBoundary] settings page failed to load:', error)
  }

  private retry = () => {
    this.setState((prev) => ({ error: null, attempt: prev.attempt + 1 }))
  }

  render() {
    if (this.state.error) return <SettingsPageFallback onRetry={this.retry} />
    return <React.Fragment key={this.state.attempt}>{this.props.children}</React.Fragment>
  }
}

function SettingsPageFallback({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation()

  return (
    <div data-testid="settings-page-error" className="h-full flex flex-col items-center justify-center gap-3">
      <p className="text-sm text-muted-foreground">{t('common.errorLoadingContent')}</p>
      <Button type="button" size="sm" variant="outline" onClick={onRetry}>
        {t('common.retry')}
      </Button>
    </div>
  )
}
