/**
 * POO-414 review fix — usePinyinMatcherRefresh: the search-entry fallback
 * preload. The startup idle prefetch in main.tsx fires ONCE; when that
 * dynamic import fails, every matcher call-site used to stay in
 * substring-only mode for the whole session, and results shown during a load
 * window never recomputed. The hook retries the preload on each activation
 * (panel open / query typed) and bumps a counter once the module lands —
 * filter memos include the bump and recompute (chronoReadyBump pattern).
 * These cases mock '@polo-ai/shared/search' to control the preload outcome.
 * No JSX on purpose: the standard lane sweep lists `git ls-files '*.test.ts'`,
 * so this file stays extension- and syntax-compatible with it (createElement
 * instead of JSX).
 * Run per-file: `bun test --isolate ./apps/electron/src/renderer/hooks/__tests__/usePinyinMatcherRefresh.test.ts`
 */

import { describe, it, expect, afterEach, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

let preloadCalls = 0
let preloadShouldSucceed = false
mock.module('@polo-ai/shared/search', () => ({
  preloadPinyinMatcher: () => {
    preloadCalls += 1
    return preloadShouldSucceed
      ? Promise.resolve()
      : Promise.reject(new Error('chunk load failed'))
  },
}))

const React = await import('react')
const { render, cleanup, waitFor } = await import('@testing-library/react')
const { usePinyinMatcherRefresh } = await import('../usePinyinMatcherRefresh')

function Probe(props: { active: boolean }) {
  const bump = usePinyinMatcherRefresh(props.active)
  return React.createElement('div', { 'data-testid': 'bump' }, bump)
}

afterEach(cleanup)

describe('usePinyinMatcherRefresh (review item 6)', () => {
  it('a failed fallback preload keeps the bump at 0, and re-activation retries + bumps', async () => {
    preloadCalls = 0
    preloadShouldSucceed = false
    const view = render(React.createElement(Probe, { active: true }))
    expect(preloadCalls).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    // Substring mode keeps working: no bump on failure.
    expect(view.getByTestId('bump').textContent).toBe('0')

    // Panel closed and reopened → the effect re-runs and retries the preload.
    preloadShouldSucceed = true
    view.rerender(React.createElement(Probe, { active: false }))
    view.rerender(React.createElement(Probe, { active: true }))
    expect(preloadCalls).toBe(2)
    await waitFor(() => expect(view.getByTestId('bump').textContent).toBe('1'))
  })

  it('a preload that resolves on activation bumps once (recompute trigger)', async () => {
    preloadCalls = 0
    preloadShouldSucceed = true
    const view = render(React.createElement(Probe, { active: true }))
    expect(preloadCalls).toBe(1)
    await waitFor(() => expect(view.getByTestId('bump').textContent).toBe('1'))
  })

  it('an inactive entry never calls the preload', () => {
    preloadCalls = 0
    render(React.createElement(Probe, { active: false }))
    expect(preloadCalls).toBe(0)
  })
})
