/**
 * POO-414 review fix — LazyBoundary retry must actually re-run the loader.
 * Each `React.lazy()` call carries its OWN load-state payload: once a payload
 * is `Rejected` it is terminal — that instance re-throws the cached error on
 * every render and never calls the loader again. The old code created one
 * lazy instance at module level and reused it for every retry, so all retries
 * shared one terminal payload and the "remount children with a new key"
 * approach left the loader call count at 1 forever. The boundary now owns the
 * loader and builds a fresh lazy instance per attempt; these tests pin
 * failure → retry → loader called twice → content renders (PERFR-04).
 * No JSX on purpose: the standard lane sweep lists `git ls-files '*.test.ts'`,
 * so this file stays extension- and syntax-compatible with it (createElement
 * instead of JSX).
 * Run per-file: `bun test --isolate ./packages/ui/src/components/lazy/__tests__/LazyBoundary.retry.test.ts`
 */

import { describe, it, expect, afterEach } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const React = await import('react')
const { render, fireEvent, cleanup, waitFor } = await import('@testing-library/react')
const { LazyBoundary } = await import('../LazyBoundary')

afterEach(cleanup)

/** Loader failing on the first `failures` calls, succeeding afterwards. */
function makeLoader(failures: number) {
  let calls = 0
  const loader = () => {
    calls += 1
    if (calls <= failures) {
      return Promise.reject(new Error(`chunk load failed (attempt ${calls})`))
    }
    const Content = (props: { label: string }) =>
      React.createElement('div', { 'data-testid': 'lazy-content' }, props.label)
    return Promise.resolve({ default: Content })
  }
  return {
    createLazyComponent: () => React.lazy(loader),
    get calls() {
      return calls
    },
  }
}

function renderBoundary(loaderBox: ReturnType<typeof makeLoader>) {
  return render(
    React.createElement(LazyBoundary, {
      placeholder: React.createElement('div', { 'data-testid': 'lazy-placeholder' }, 'placeholder'),
      createLazyComponent: loaderBox.createLazyComponent,
      children: (LazyComp: Parameters<Parameters<typeof LazyBoundary>[0]['children']>[0]) =>
        React.createElement(LazyComp, { label: 'loaded' }),
    }),
  )
}

describe('LazyBoundary retry (review item 1)', () => {
  it('renders the placeholder while loading, then the content', async () => {
    const loaderBox = makeLoader(0)
    const { findByTestId, queryByTestId } = renderBoundary(loaderBox)
    expect(queryByTestId('lazy-placeholder')).not.toBeNull()
    expect((await findByTestId('lazy-content')).textContent).toBe('loaded')
    expect(queryByTestId('lazy-block-failed')).toBeNull()
    expect(loaderBox.calls).toBe(1)
  })

  it('failure → retry re-executes the loader (2 calls) → content renders', async () => {
    const loaderBox = makeLoader(1)
    const { getByTestId, findByTestId, queryByTestId } = renderBoundary(loaderBox)
    // first attempt fails, scoped to this boundary
    await waitFor(() => {
      if (queryByTestId('lazy-block-failed') === null) throw new Error('failure state not shown yet')
    })
    expect(loaderBox.calls).toBe(1)
    // retry must build a fresh lazy instance and re-run the loader
    fireEvent.click(getByTestId('lazy-block-retry'))
    expect(loaderBox.calls).toBe(2)
    expect((await findByTestId('lazy-content')).textContent).toBe('loaded')
    expect(queryByTestId('lazy-block-failed')).toBeNull()
    expect(queryByTestId('lazy-placeholder')).toBeNull()
  })

  it('a retry that fails again returns to the scoped failure state; a later retry recovers', async () => {
    const loaderBox = makeLoader(2)
    const { getByTestId, findByTestId, queryByTestId } = renderBoundary(loaderBox)
    await waitFor(() => {
      if (queryByTestId('lazy-block-failed') === null) throw new Error('failure state not shown yet')
    })
    fireEvent.click(getByTestId('lazy-block-retry'))
    await waitFor(() => {
      // loader ran a second time and failed again → failure state with the
      // placeholder still underneath
      if (queryByTestId('lazy-block-failed') === null || loaderBox.calls !== 2) {
        throw new Error('second failure not shown yet')
      }
    })
    expect(queryByTestId('lazy-placeholder')).not.toBeNull()
    fireEvent.click(getByTestId('lazy-block-retry'))
    expect(loaderBox.calls).toBe(3)
    expect((await findByTestId('lazy-content')).textContent).toBe('loaded')
    expect(queryByTestId('lazy-block-failed')).toBeNull()
  })
})
