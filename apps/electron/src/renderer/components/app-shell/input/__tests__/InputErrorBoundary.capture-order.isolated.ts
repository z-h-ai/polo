/**
 * POO-420 review item 4 — InputErrorBoundary must capture the crash with the
 * `errorSource: chat-input` tag BEFORE it console.errors the failure.
 *
 * Sentry's console integration promotes every `console.error` into its own
 * exception event; a capture issued after the console call is dropped by the
 * SDK as "already captured", so the tagged event would never reach reporting.
 * The order is pinned on a shared sequence counter across the mocked facade
 * and a spied console — React's own internal error logging (which also rides
 * console.error) is filtered out by the boundary's message prefix.
 *
 * Harness family: components/__tests__/RootErrorBoundary.isolated.ts
 * (happy-dom globals + bun mock.module). Run per-file:
 * `bun test ./apps/electron/src/renderer/components/app-shell/input/__tests__/InputErrorBoundary.capture-order.isolated.ts`
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import React, { createElement as h } from 'react'

if (typeof window === 'undefined') GlobalRegistrator.register()

/** One recorded facade or console call, in a shared monotonic order. */
interface RecordedCall {
  seq: number
  kind: 'capture' | 'console'
  tags?: Record<string, string>
  args?: unknown[]
}

const calls: RecordedCall[] = []
let seqCounter = 0

mock.module('@/lib/error-reporting', () => ({
  captureException: (error: unknown, hints?: { tags?: Record<string, string> }) => {
    calls.push({ seq: seqCounter++, kind: 'capture', tags: hints?.tags })
    return error
  },
}))
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  I18nextProvider: ({ children }: { children?: React.ReactNode }) => children,
}))

const { InputErrorBoundary } = await import('../InputErrorBoundary')
const { render, cleanup } = await import('@testing-library/react')

/** A child that always throws during render — the boundary's catch target. */
function Thrower(): never {
  throw new Error('composer crash marker')
}

const realConsoleError = console.error
beforeEach(() => {
  calls.length = 0
  seqCounter = 0
  console.error = (...args: unknown[]) => {
    calls.push({ seq: seqCounter++, kind: 'console', args })
  }
})

afterEach(() => {
  cleanup()
  console.error = realConsoleError
})

/** The boundary's own console line — React's internal error logs are filtered out. */
function boundaryConsoleCall(): RecordedCall | undefined {
  return calls.find(call =>
    call.kind === 'console'
    && String(call.args?.[0]).includes('[InputErrorBoundary] Composer crashed'))
}

describe('InputErrorBoundary capture order (POO-420 review item 4)', () => {
  it('captures with the errorSource: chat-input tag BEFORE the console call', () => {
    render(h(InputErrorBoundary, { resetKey: 'r1', children: h(Thrower) }))

    const capture = calls.find(call => call.kind === 'capture')
    const consoleLine = boundaryConsoleCall()
    expect(capture).toBeDefined()
    expect(consoleLine).toBeDefined()
    expect(capture!.tags).toEqual({ errorSource: 'chat-input' })
    expect(capture!.seq).toBeLessThan(consoleLine!.seq)
  })

  it('still prints the console line once and renders the local composer fallback', () => {
    const { getByText } = render(h(InputErrorBoundary, { resetKey: 'r2', children: h(Thrower) }))

    expect(calls.filter(call => call.kind === 'capture')).toHaveLength(1)
    expect(boundaryConsoleCall()).toBeDefined()
    // The fallback is shown (the mocked translation returns the keys themselves).
    expect(getByText('chat.inputFailedTitle')).toBeTruthy()
    expect(getByText('common.retry')).toBeTruthy()
  })
})
