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
 *
 * The retry helpers are covered here too: `failedChunkUrl` parsing, the
 * per-original-url fallback memoization in `loadChunkWithFreshUrl`,
 * `pickChunkExport` over both namespace shapes (the direct chunk namespace and
 * Rollup's facade `{ a: { X } }`, which the fallback's raw import sees when the
 * chunk also bundles statically-referenced modules), and the full
 * failure → retry → content path through a wrapper-shaped loader.
 * Run per-file: `bun test --isolate ./packages/ui/src/components/lazy/__tests__/LazyBoundary.retry.test.ts`
 */

import { describe, it, expect, afterEach, beforeEach } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const React = await import('react')
const { render, fireEvent, cleanup, waitFor } = await import('@testing-library/react')
const { LazyBoundary, failedChunkUrl, loadChunkWithFreshUrl, pickChunkExport, __resetChunkRetryMemoForTests } = await import('../LazyBoundary')

afterEach(cleanup)

// The fallback memo is keyed by the original failed url only; clear it so the
// cases below do not leak fallback state into each other.
beforeEach(() => {
  __resetChunkRetryMemoForTests()
})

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
    expect(loaderBox.calls).toBe(4) // 2 load attempts + 2 fresh-url imports
  })
})

describe('pickChunkExport (direct vs Rollup facade namespace)', () => {
  const X = (props: { label: string }) => React.createElement('div', null, props.label)

  it('resolves the export from the direct chunk namespace `{ X }`', () => {
    expect(pickChunkExport({ X }, 'X')).toBe(X)
  })

  it('resolves the export from a Rollup facade namespace `{ M, a: { X }, l }`', () => {
    expect(pickChunkExport({ M: {}, a: { X }, l: {} }, 'X')).toBe(X)
  })

  it('throws naming the missing export and the available ones', () => {
    expect(() => pickChunkExport({ M: {}, l: {} }, 'X')).toThrow('lazy chunk has no export "X" (exports: M, l)')
  })
})

describe('lazy wrapper composition (loadChunkWithFreshUrl + pickChunkExport)', () => {
  it('facade-shaped fallback namespace → content renders (the production chunk shape)', async () => {
    const chunkUrl = 'file:///app.asar/assets/MarkdownMermaidBlock-abc123.js'
    let attempts = 0
    const importUrls: string[] = []
    const Content = (props: { label: string }) =>
      React.createElement('div', { 'data-testid': 'lazy-content' }, props.label)
    // The chunk also bundles statically-referenced modules (mermaid's
    // looksLikeMermaidSource), so Rollup rewrites the main-path import to pick
    // its facade export; it fails with the same Chromium message, and the
    // fallback's raw import returns the facade namespace `{ M, a: { X }, l }`.
    const loader = loadChunkWithFreshUrl(() => {
      attempts += 1
      return Promise.reject(new Error(`Failed to fetch dynamically imported module: ${chunkUrl}`))
    }, (url) => {
      importUrls.push(url)
      return Promise.resolve({ M: {}, a: { X: Content }, l: {} })
    })
    const loaderBox = {
      createLazyComponent: () =>
        React.lazy(() => loader().then((m) => ({ default: pickChunkExport(m, 'X') }))),
      get calls() {
        return attempts + importUrls.length
      },
    }
    const { findByTestId, queryByTestId } = renderBoundary(loaderBox)
    // first mount already recovers through the fresh-url fallback + facade pick
    expect((await findByTestId('lazy-content')).textContent).toBe('loaded')
    expect(queryByTestId('lazy-block-failed')).toBeNull()
    expect(attempts).toBe(1)
    expect(importUrls).toHaveLength(1)
    expect(loaderBox.calls).toBe(2)
  })

  it('a main-path load resolving straight to the facade shape also renders', async () => {
    let loadCalls = 0
    const importUrls: string[] = []
    const Content = (props: { label: string }) =>
      React.createElement('div', { 'data-testid': 'lazy-content' }, props.label)
    // No failure at all: Rollup's rewritten main-path import resolves to the
    // facade export `{ a: { X } }` directly; pickChunkExport handles it.
    const loaderBox = {
      createLazyComponent: () =>
        React.lazy(() =>
          loadChunkWithFreshUrl(() => {
            loadCalls += 1
            return Promise.resolve({ M: {}, a: { X: Content }, l: {} })
          }, (url) => {
            importUrls.push(url)
            return Promise.reject(new Error('importByUrl must not be called'))
          })().then((m) => ({ default: pickChunkExport(m, 'X') })),
        ),
      get calls() {
        return loadCalls + importUrls.length
      },
    }
    const { findByTestId, queryByTestId } = renderBoundary(loaderBox)
    expect((await findByTestId('lazy-content')).textContent).toBe('loaded')
    expect(queryByTestId('lazy-block-failed')).toBeNull()
    expect(importUrls).toHaveLength(0)
    expect(loaderBox.calls).toBe(1)
  })
})

describe('loadChunkWithFreshUrl fallback memoization (per original url)', () => {
  it('two loaders failing on the same original url share one fallback import', async () => {
    const chunkUrl = 'file:///app.asar/assets/MemoSharedChunk-abc123.js'
    const failure = new Error(`Failed to fetch dynamically imported module: ${chunkUrl}`)
    const importUrls: string[] = []
    let resolveFallback!: (ns: unknown) => void
    const loader = loadChunkWithFreshUrl(() => Promise.reject(failure), (url) => {
      importUrls.push(url)
      return new Promise((resolve) => {
        resolveFallback = resolve
      })
    })
    const first = loader()
    const second = loader()
    // both loaders are async: drain one macrotask so both catch handlers have
    // reached the memo lookup before asserting
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(importUrls).toHaveLength(1)
    const shared = { default: 'shared' }
    resolveFallback(shared)
    expect(await first).toBe(shared)
    expect(await second).toBe(shared)
  })

  it('a failed fallback is evicted, so the next attempt initiates a new one', async () => {
    const chunkUrl = 'file:///app.asar/assets/MemoFailChunk-def456.js'
    const failure = new Error(`Failed to fetch dynamically imported module: ${chunkUrl}`)
    const importUrls: string[] = []
    const loader = loadChunkWithFreshUrl(() => Promise.reject(failure), (url) => {
      importUrls.push(url)
      return Promise.reject(new Error('fallback failed too'))
    })
    await expect(loader()).rejects.toThrow('fallback failed too')
    await expect(loader()).rejects.toThrow('fallback failed too')
    // each rejected fallback was evicted, so every attempt really initiated a
    // new fallback import (its ?retry= timestamp differs in practice, where a
    // user click separates the attempts; within one millisecond it may not)
    expect(importUrls).toHaveLength(2)
  })

  it('loaders sharing an in-flight fallback all reject when it fails; the next attempt re-initiates', async () => {
    const chunkUrl = 'file:///app.asar/assets/MemoConcurrentChunk-abc123.js'
    const failure = new Error(`Failed to fetch dynamically imported module: ${chunkUrl}`)
    const importUrls: string[] = []
    let rejectFallback!: (reason: Error) => void
    const loader = loadChunkWithFreshUrl(() => Promise.reject(failure), (url) => {
      importUrls.push(url)
      return new Promise((_resolve, reject) => {
        rejectFallback = reject
      })
    })
    // two concurrent attempts: the second shares the first's in-flight fallback.
    // `.catch((e) => e)` attached up front keeps every derived promise handled.
    const first = loader().catch((error) => error)
    const second = loader().catch((error) => error)
    // both loaders are async: drain one macrotask so both catch handlers have
    // reached the memo lookup before asserting
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(importUrls).toHaveLength(1)
    rejectFallback(new Error('shared fallback failed'))
    expect((await first).message).toBe('shared fallback failed')
    expect((await second).message).toBe('shared fallback failed')
    // the shared rejection evicted the memo entry: the next attempt really
    // initiates a new fallback import
    const third = loader().catch((error) => error)
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(importUrls).toHaveLength(2)
    rejectFallback(new Error('re-initiated fallback failed'))
    expect((await third).message).toBe('re-initiated fallback failed')
  })

  it('a successful fallback stays memoized for the document lifetime', async () => {
    const chunkUrl = 'file:///app.asar/assets/MemoOkChunk-ghi789.js'
    const failure = new Error(`Failed to fetch dynamically imported module: ${chunkUrl}`)
    const importUrls: string[] = []
    const loaded = { default: 'chunk' }
    const loader = loadChunkWithFreshUrl(() => Promise.reject(failure), (url) => {
      importUrls.push(url)
      return Promise.resolve(loaded)
    })
    expect(await loader()).toBe(loaded)
    expect(await loader()).toBe(loaded)
    expect(importUrls).toHaveLength(1)
  })
})
