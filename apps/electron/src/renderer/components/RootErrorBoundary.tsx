import * as React from 'react'
import { captureException, reactErrorBoundaryMechanism } from '../lib/error-reporting'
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
 * `fallback` passed, `@sentry/react`'s boundary renders the fallback and
 * captures the error through `captureReactException` — a HANDLED capture
 * (`handled = !!props.fallback`, mechanism type
 * `auto.function.react.error_boundary`; `errorboundary.js`) whose event
 * carries a synthesized `React ErrorBoundary <name>` cause error with the
 * component stack as its own stack. This class reports the same fields
 * through the facade: the boundary mechanism plus the component stack, which
 * `./sentry-lazy` hands to the SDK's own `captureReactException` on (or
 * after) the load, reproducing the cause error and the `react` context
 * exactly (POO-420 round 2 A1 — the first round reported `handled: false`
 * with a bespoke mechanism type, which moved root crashes into Sentry's
 * unhandled-alert filter). The boundary is permanent — like the Sentry one it
 * replaces it offers no reset, and it stays in place after the SDK loads (the
 * facade replays/forwards, the tree does not change).
 */
export class RootErrorBoundary extends React.Component<RootErrorBoundaryProps, RootErrorBoundaryState> {
  state: RootErrorBoundaryState = { hasError: false }

  static getDerivedStateFromError(): RootErrorBoundaryState {
    return { hasError: true }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    captureException(error, {
      mechanism: reactErrorBoundaryMechanism(),
      componentStack: info.componentStack,
    })
  }

  render(): React.ReactNode {
    if (this.state.hasError) return <CrashFallback />
    return this.props.children
  }
}
