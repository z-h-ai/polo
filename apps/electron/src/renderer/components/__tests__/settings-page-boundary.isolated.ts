/**
 * POO-391 review-C M1/M2 — the settings page error boundary (isolated: the
 * error-reporting facade and i18n are doubles/mocked; the boundary itself is
 * REAL).
 *
 * Proven contracts:
 * - M1: a crashed subtree renders the local fallback (提示 + 重试 button),
 *   and clicking 重试 triggers a FULL window reload — a remount cannot work
 *   because React 18 caches the failed lazy payload and would re-throw the
 *   same chunk error;
 * - M2: the crash is reported through the error-reporting facade with the
 *   boundary mechanism, the `errorSource: settings-page` tag and React's
 *   component stack (the same fields RootErrorBoundary / InputErrorBoundary
 *   hand over);
 * - a healthy subtree stays transparent and captures nothing.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/__tests__/settings-page-boundary.isolated.ts`
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import React, { createElement as h } from 'react'

if (typeof window === 'undefined') GlobalRegistrator.register()

const captureCalls: Array<{ error: unknown; hints: unknown }> = []

// The real mechanism helper, a double for captureException only (same shape
// as the RootErrorBoundary harness).
const realErrorReporting = await import('../../lib/error-reporting')
// '../../lib/error-reporting' from THIS file is the module the boundary
// imports as '../lib/error-reporting'.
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
mock.module('@/components/ui/button', () => ({
  Button: ({
    children,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    h('button', { type: 'button', ...props }, children),
}))

const { SettingsPageBoundary } = await import('../settings-page-boundary')
const { render, cleanup, fireEvent, screen } = await import('@testing-library/react')

/** A child that always throws during render — the boundary's catch target. */
function Thrower(): never {
  throw new Error('lazy settings chunk exploded')
}

const realConsoleError = console.error
const reloadCalls: number[] = []
const realReload = typeof window !== 'undefined' ? window.location.reload.bind(window.location) : () => {}

beforeEach(() => {
  captureCalls.length = 0
  reloadCalls.length = 0
  // Stub the navigation: the retry contract is "reload was requested", the
  // test window must not actually navigate.
  Object.defineProperty(window.location, 'reload', {
    configurable: true,
    value: () => { reloadCalls.push(1) },
  })
  // React logs caught render errors through console.error; keep the output clean.
  console.error = () => {}
})

afterEach(() => {
  cleanup()
  Object.defineProperty(window.location, 'reload', { configurable: true, value: realReload })
  console.error = realConsoleError
})

describe('SettingsPageBoundary (POO-391 review-C M1/M2)', () => {
  it('renders the local fallback with a retry button when the subtree crashes', () => {
    render(h(SettingsPageBoundary, null, h(Thrower)))
    // The mocked translation returns the keys themselves.
    expect(screen.getByTestId('settings-page-error')).toBeTruthy()
    expect(screen.getByText('common.errorLoadingContent')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'common.retry' })).toBeTruthy()
  })

  it('重试 reloads the whole window (a remount would re-throw the cached lazy error)', () => {
    render(h(SettingsPageBoundary, null, h(Thrower)))
    expect(reloadCalls).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))

    expect(reloadCalls).toHaveLength(1)
  })

  it('captures the crash through the facade with mechanism, errorSource tag and component stack', () => {
    render(h(SettingsPageBoundary, null, h(Thrower)))

    expect(captureCalls).toHaveLength(1)
    const { error, hints } = captureCalls[0]!
    expect((error as Error).message).toBe('lazy settings chunk exploded')
    expect(hints).toEqual({
      mechanism: { handled: true, type: 'auto.function.react.error_boundary' },
      tags: { errorSource: 'settings-page' },
      componentStack: expect.stringContaining('Thrower'),
    })
  })

  it('stays transparent while the tree is healthy and captures nothing', () => {
    render(h(SettingsPageBoundary, null, h('p', null, 'healthy settings page')))
    expect(screen.getByText('healthy settings page')).toBeTruthy()
    expect(captureCalls).toHaveLength(0)
    expect(reloadCalls).toHaveLength(0)
  })
})
