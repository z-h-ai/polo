/**
 * POO-420 A2 — the root error boundary: the CrashFallback renders after a
 * crash, and the capture goes through the error-reporting facade exactly once
 * with the boundary mechanism and the component stack (the values
 * `@sentry/react`'s ErrorBoundary produces when only a `fallback` was passed:
 * `handled: true`, type `auto.function.react.error_boundary` — round 2 A1).
 *
 * The facade is mocked at the module boundary; the REAL CrashFallback renders
 * (its i18n boundary is mocked like the other component harnesses, e.g.
 * app-shell/__tests__/ChatDisplay.stream-render-count.isolated.ts).
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/__tests__/RootErrorBoundary.isolated.ts`
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import React, { createElement as h } from 'react'

if (typeof window === 'undefined') GlobalRegistrator.register()

const captureCalls: Array<{ error: unknown; hints: unknown }> = []

// The REAL mechanism helper: POO-420 item B (vi) — a hand-written mock of
// `reactErrorBoundaryMechanism` would make the boundary test's mechanism
// assertion prove nothing, so the real implementation is wired through and
// only `captureException` is a test double. (The REAL value itself is pinned
// independently in lib/__tests__/sentry-boundary-merge-real-sdk.isolated.ts.)
const realErrorReporting = await import('../../lib/error-reporting')

// The specifier resolves from THIS file: '../../lib/error-reporting' here is
// the same module the boundary imports as '../lib/error-reporting'.
mock.module('../../lib/error-reporting', () => ({
  captureException: (error: unknown, hints: unknown) => {
    captureCalls.push({ error, hints })
  },
  reactErrorBoundaryMechanism: realErrorReporting.reactErrorBoundaryMechanism,
}))
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  I18nextProvider: ({ children }: { children?: React.ReactNode }) => children,
}))

const { RootErrorBoundary } = await import('../RootErrorBoundary')
const { render, cleanup } = await import('@testing-library/react')

/** A child that always throws during render — the boundary's catch target. */
function Thrower(): never {
  throw new Error('workbench crash marker')
}

const realConsoleError = console.error
beforeEach(() => {
  captureCalls.length = 0
  // React logs caught render errors through console.error; keep the output clean.
  console.error = () => {}
})

afterEach(() => {
  cleanup()
  console.error = realConsoleError
})

describe('RootErrorBoundary (POO-420 A2)', () => {
  it('renders CrashFallback when the tree crashes', () => {
    const { getByText } = render(h(RootErrorBoundary, null, h(Thrower)))
    // The mocked translation returns the keys themselves.
    expect(getByText('errors.crash.title')).toBeTruthy()
    expect(getByText('common.reload')).toBeTruthy()
  })

  it('captures once through the facade with the boundary mechanism and the component stack', () => {
    render(h(RootErrorBoundary, null, h(Thrower)))

    expect(captureCalls).toHaveLength(1)
    const { error, hints } = captureCalls[0]!
    expect((error as Error).message).toBe('workbench crash marker')
    // Round 2 A1: the values @sentry/react's ErrorBoundary produces with only
    // a fallback — handled:true (the fallback IS the handling) and the SDK's
    // own mechanism type, so root crashes keep their handled classification
    // and the sentry-lazy routing through captureReactException.
    expect(hints).toEqual({
      mechanism: { handled: true, type: 'auto.function.react.error_boundary' },
      componentStack: expect.stringContaining('Thrower'),
    })
  })

  it('stays transparent while the tree is healthy and captures nothing', () => {
    const { getByText } = render(
      h(RootErrorBoundary, null, h('p', null, 'healthy tree marker')),
    )
    expect(getByText('healthy tree marker')).toBeTruthy()
    expect(captureCalls).toHaveLength(0)
  })
})
