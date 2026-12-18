import * as React from 'react'
import { captureException, type ErrorReportingMechanism } from '../lib/error-reporting'
import { CrashFallback } from './CrashFallback'

interface RootErrorBoundaryProps {
  children?: React.ReactNode
}

interface RootErrorBoundaryState {
  hasError: boolean
}

/**
 * POO-420 A2 — the root error boundary, independent of the Sentry SDK.
 *
 * Replaces `<Sentry.ErrorBoundary fallback={...}>` at the React root so the
 * SDK no longer has to be in the first-screen module graph. With only a
 * `fallback` passed, `@sentry/react`'s boundary did two things: render the
 * fallback and capture the error unhandled — this class keeps both, reporting
 * through the facade with the same fields (`componentDidCatch` with
 * `handled: false` and the component stack, which rides as the SDK's `react`
 * context exactly where `captureReactException` puts it). The boundary is
 * permanent — like the Sentry one it replaces it offers no reset, and it
 * stays in place after the SDK loads (the facade replays/forwards, the tree
 * does not change).
 */
export class RootErrorBoundary extends React.Component<RootErrorBoundaryProps, RootErrorBoundaryState> {
  state: RootErrorBoundaryState = { hasError: false }

  static getDerivedStateFromError(): RootErrorBoundaryState {
    return { hasError: true }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    const mechanism: ErrorReportingMechanism = { handled: false, type: 'react.error_boundary' }
    captureException(error, { mechanism, componentStack: info.componentStack })
  }

  render(): React.ReactNode {
    if (this.state.hasError) return <CrashFallback />
    return this.props.children
  }
}
