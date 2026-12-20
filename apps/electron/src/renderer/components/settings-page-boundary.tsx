import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { captureException, reactErrorBoundaryMechanism } from '../lib/error-reporting'
import { Button } from '@/components/ui/button'

interface SettingsPageBoundaryProps {
  children: React.ReactNode
}

interface SettingsPageBoundaryState {
  error: Error | null
}

/**
 * POO-391 review-A: keeps a failed lazy settings page local to its panel
 * instead of letting it climb to the root boundary and blank the whole app
 * into the crash page. Deliberately narrower than `RootErrorBoundary` — the
 * same relationship `InputErrorBoundary` has to it.
 *
 * POO-391 review-C M1:「重试」is a full `window.location.reload()`, not a
 * remount. React 18 caches a failed lazy payload, so remounting the lazy
 * page (the old keyed-fragment trick) re-threw the very same chunk error;
 * the chunks are local files and a failed load is rare, so a whole-window
 * reload is the only retry that can actually succeed.
 */
export class SettingsPageBoundary extends React.Component<SettingsPageBoundaryProps, SettingsPageBoundaryState> {
  state: SettingsPageBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): SettingsPageBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[SettingsPageBoundary] settings page failed to load:', error)
    // POO-391 review-C M2: a settings-page crash was only ever console.error'd
    // — report it like RootErrorBoundary does, with the boundary mechanism,
    // an errorSource tag and React's component stack.
    captureException(error, {
      mechanism: reactErrorBoundaryMechanism(),
      tags: { errorSource: 'settings-page' },
      componentStack: info.componentStack,
    })
  }

  private retry = () => {
    window.location.reload()
  }

  render() {
    if (this.state.error) return <SettingsPageFallback onRetry={this.retry} />
    return this.props.children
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
