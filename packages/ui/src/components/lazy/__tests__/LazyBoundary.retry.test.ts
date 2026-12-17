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
const { LazyBoundary, failedChunkUrl, loadChunkWithFreshUrl } = await import('../LazyBoundary')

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

describe('failedChunkUrl', () => {
  it('extracts the chunk url from a Chromium failed-fetch message', () => {
    const url = 'file:///app.asar/assets/MarkdownMermaidBlock-abc123.js'
    expect(failedChunkUrl(new Error(`Failed to fetch dynamically imported module: ${url}`))).toBe(url)
  })

  it('strips trailing whitespace and quotes from the parsed url', () => {
    expect(failedChunkUrl(new Error('Failed to fetch dynamically imported module: file:///a.js '))).toBe('file:///a.js')
    expect(failedChunkUrl(new Error("Failed to fetch dynamically imported module: file:///a.js '"))).toBe('file:///a.js')
    expect(failedChunkUrl(new Error('Failed to fetch dynamically imported module: '))).toBeNull()
  })

  it('returns null for errors without a url and for non-Error values', () => {
    expect(failedChunkUrl(new Error('boom'))).toBeNull()
    expect(failedChunkUrl('boom')).toBeNull()
    expect(failedChunkUrl(undefined)).toBeNull()
  })
})

describe('loadChunkWithFreshUrl', () => {
  it('passes a successful load straight through; importByUrl is untouched', async () => {
    const result = { default: 'chunk' }
    const importUrls: string[] = []
    const loader = loadChunkWithFreshUrl(
      () => Promise.resolve(result),
      (url) => {
        importUrls.push(url)
        return Promise.reject(new Error('importByUrl must not be called'))
      },
    )
    expect(await loader()).toBe(result)
    expect(importUrls).toHaveLength(0)
  })

  it('re-imports the failed url once with a ?retry=<timestamp> suffix', async () => {
    const chunkUrl = 'file:///app.asar/assets/MarkdownMermaidBlock-abc123.js'
    const failure = new Error(`Failed to fetch dynamically imported module: ${chunkUrl}`)
    const recovered = { default: 'chunk' }
    const importUrls: string[] = []
    const loader = loadChunkWithFreshUrl(
      () => Promise.reject(failure),
      (url) => {
        importUrls.push(url)
        return Promise.resolve(recovered)
      },
    )
    expect(await loader()).toBe(recovered)
    expect(importUrls).toHaveLength(1)
    expect(importUrls[0].startsWith(`${chunkUrl}?retry=`)).toBe(true)
    expect(/\?retry=\d+$/.test(importUrls[0])).toBe(true)
  })

  it('joins the retry marker with & when the failed url already has a query string', async () => {
    const chunkUrl = 'http://localhost:5173/src/components/X.tsx?foo=bar'
    const failure = new Error(`Failed to fetch dynamically imported module: ${chunkUrl}`)
    const importUrls: string[] = []
    const loader = loadChunkWithFreshUrl(() => Promise.reject(failure), (url) => {
      importUrls.push(url)
      return Promise.reject(failure)
    })
    await expect(loader()).rejects.toBe(failure)
    expect(importUrls).toHaveLength(1)
    expect(importUrls[0].startsWith(`${chunkUrl}&retry=`)).toBe(true)
    expect(/\?retry=\d+$/.test(importUrls[0])).toBe(false)
  })

  it('rethrows the original error when no url can be parsed', async () => {
    const failure = new Error('boom')
    const loader = loadChunkWithFreshUrl(() => Promise.reject(failure), () => {
      throw new Error('importByUrl must not be called')
    })
    await expect(loader()).rejects.toBe(failure)
  })
})

describe('LazyBoundary retry through loadChunkWithFreshUrl (Chromium failed-fetch cache)', () => {
  it('failure → retry re-imports the chunk under a fresh url → content renders', async () => {
    const chunkUrl = 'file:///app.asar/assets/LazyChunk-abc123.js'
    let attempts = 0
    const importUrls: string[] = []
    const Content = (props: { label: string }) =>
      React.createElement('div', { 'data-testid': 'lazy-content' }, props.label)
    // Chromium caches a failed module fetch by url for the document lifetime:
    // re-running import() with the same url rejects again with the same
    // message, so every attempt must go through the fresh-url fallback. The
    // first fresh-url fetch fails too (chunk truly unreachable), which is what
    // surfaces the failure state; the boundary's retry gets a NEW retry= url
    // and recovers.
    const loader = loadChunkWithFreshUrl(() => {
      attempts += 1
      return Promise.reject(new Error(`Failed to fetch dynamically imported module: ${chunkUrl}`))
    }, (url) => {
      importUrls.push(url)
      if (importUrls.length === 1) {
        return Promise.reject(new Error(`Failed to fetch dynamically imported module: ${url}`))
      }
      return Promise.resolve({ default: Content })
    })
    const loaderBox = {
      createLazyComponent: () => React.lazy(loader),
      get calls() {
        return attempts + importUrls.length
      },
    }
    const { getByTestId, findByTestId, queryByTestId } = renderBoundary(loaderBox)
    await waitFor(() => {
      if (queryByTestId('lazy-block-failed') === null) throw new Error('failure state not shown yet')
    })
    expect(attempts).toBe(1)
    expect(importUrls).toHaveLength(1)
    expect(importUrls[0]?.startsWith(`${chunkUrl}?retry=`)).toBe(true)
    // retry builds a fresh lazy instance; the cached-url import fails again,
    // and this time the fresh-url fallback fetch recovers the chunk
    fireEvent.click(getByTestId('lazy-block-retry'))
    expect(attempts).toBe(2)
    expect((await findByTestId('lazy-content')).textContent).toBe('loaded')
    expect(importUrls).toHaveLength(2)
    expect(importUrls[1]?.startsWith(`${chunkUrl}?retry=`)).toBe(true)
    expect(queryByTestId('lazy-block-failed')).toBeNull()
    expect(queryByTestId('lazy-placeholder')).toBeNull()
  })
})
