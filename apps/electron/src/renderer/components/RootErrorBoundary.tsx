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
 * `auto.function.react.error_boundary`; `errorboundary.js`) that also links a
 * synthesized `React ErrorBoundary <name>` cause error (the component stack
 * as its stack) onto the error object via `error.cause`. This class reports
 * the same fields through the facade: the boundary mechanism plus the
 * component stack, which `./sentry-lazy` hands to the SDK's own
 * `captureReactException` on (or after) the load (POO-420 round 2 A1 — the
 * first round reported `handled: false` with a bespoke mechanism type, which
 * moved root crashes into Sentry's unhandled-alert filter).
 *
 * What the pipeline DELIVERS for a root crash is not that capture: React
 * logs the error through `console.error` BEFORE `componentDidCatch`, so the
 * console integration captures it first (marking it "already caught") and the
 * explicit `captureReactException` capture is deduplicated — its only
 * surviving effect is the `error.cause` link above. The delivered event is
 * the console capture, rescued by `./sentry-lazy`'s `beforeSend` merge into
 * ONE event whose only exception is the crash itself, carrying the boundary
 * mechanism and the component stack (verified against the real SDK pipeline
 * in `sentry-boundary-merge-real-sdk.isolated.ts`).
 *
 * The boundary is permanent — like the Sentry one it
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
