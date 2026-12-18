/**
 * POO-420 A2 — the error-reporting facade (queue → replay) against a stubbed
 * SDK loader. The real `./sentry-lazy` is replaced by a stub that mimics the
 * two facts the replay depends on: it runs AFTER the facade wrapped
 * `console.error` (so the stub can wrap on top of it the way
 * `captureConsoleIntegration`'s instrumentation does), and it registers the
 * SDK capture back through `registerErrorReportingSdk`. The console-print
 * suppression is observable through a print spy standing in for the real
 * console sink.
 *
 * `@polo-ai/ui` is stubbed too (POO-420 review item 1): the facade loads the
 * OUTER `./sentry-lazy` chunk through `loadChunkWithFreshUrl` /
 * `pickChunkExport`, and the stub models the helper's contract — a failed
 * fetch of the chunk url is re-imported under a fresh `?retry=` url (a second
 * loader invocation, which the module map has never seen) — so the
 * outermost-chunk-failure recovery is testable without Chromium.
 *
 * Harness family: components/app-shell/__tests__/ChatDisplay.stream-render-count.isolated.ts
 * (happy-dom globals + bun mock.module). Run per-file:
 * `bun test ./apps/electron/src/renderer/lib/__tests__/error-reporting.isolated.ts`
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ErrorReportingHints, SdkCaptureHints } from '../error-reporting'

if (typeof window === 'undefined') GlobalRegistrator.register()

/** Controllable stub of `loadChunkWithFreshUrl`'s fresh-url behavior. */
const freshUrlChunk = {
  /** Arm: the chunk's FIRST fetch fails with Chromium's cached-failure error;
   * the helper then re-imports under a fresh url (loader call 2). */
  failNextFirstFetch: false,
  loaderCalls: 0,
}

// The specifier resolves from THIS file: the facade imports '@polo-ai/ui' by
// the package name; stubbing by the same name intercepts that import.
mock.module('@polo-ai/ui', () => ({
  loadChunkWithFreshUrl: (load: () => Promise<unknown>) => async () => {
    freshUrlChunk.loaderCalls += 1
    if (freshUrlChunk.failNextFirstFetch) {
      freshUrlChunk.failNextFirstFetch = false
      // Chromium's message for a failed (and now module-map-cached) fetch —
      // exactly the shape the real helper parses for the fresh-url re-import.
      throw new Error('Failed to fetch dynamically imported module: file:///…/assets/sentry-lazy-abc123.js')
    }
    return await load()
  },
  pickChunkExport: (ns: object, name: string) => (ns as Record<string, unknown>)[name],
}))

const facade = await import('../error-reporting')

/** The real console sink, restored after every case. */
const realConsoleError = console.error

/**
 * Controllable stub for the lazy SDK module. `wrapsConsoleLikeSentry` makes
 * its init wrap the CURRENT console.error (the facade's wrapper) the way the
 * SDK's console instrumentation does — the replay then goes through that
 * wrapper and prints through the facade's.
 */
const sentryLazy = {
  shouldFail: false,
  initCalls: 0,
  wrapsConsoleLikeSentry: false,
  /** Held open by a test to keep the stub's init from finishing (simulating a
   * chunk still in flight), released by resolving it. */
  releaseInit: null as null | (() => void),
  sdkCaptures: [] as Array<{ error: unknown; hints: SdkCaptureHints }>,
  consoleCaptures: [] as Array<unknown[]>,
}

mock.module('../sentry-lazy', () => ({
  initErrorReportingSdk: async () => {
    sentryLazy.initCalls += 1
    if (sentryLazy.releaseInit) await new Promise<void>((resolve) => { sentryLazy.releaseInit = resolve })
    if (sentryLazy.shouldFail) throw new Error('sentry chunk fetch failed (stub)')
    if (sentryLazy.wrapsConsoleLikeSentry) {
      const previous = console.error
      console.error = (...args: unknown[]) => {
        sentryLazy.consoleCaptures.push(args)
        previous.apply(console, args)
      }
    }
    facade.registerErrorReportingSdk((error, hints) => {
      sentryLazy.sdkCaptures.push({ error, hints })
    })
  },
}))

beforeEach(() => {
  sentryLazy.shouldFail = false
  sentryLazy.initCalls = 0
  sentryLazy.wrapsConsoleLikeSentry = false
  sentryLazy.releaseInit = null
  sentryLazy.sdkCaptures = []
  sentryLazy.consoleCaptures = []
  freshUrlChunk.failNextFirstFetch = false
  freshUrlChunk.loaderCalls = 0
  facade.__resetErrorReportingForTests()
})

afterEach(() => {
  facade.__resetErrorReportingForTests()
  console.error = realConsoleError
})

/** Dispatch a script-error-shaped window error event (happy-dom's ErrorEvent). */
function dispatchWindowError(message: string, error: unknown): void {
  window.dispatchEvent(new ErrorEvent('error', { message, error }))
}

/** Dispatch a rejection event; happy-dom has no PromiseRejectionEvent, so the
 * shape the facade reads (`.reason`) is attached to a plain event. */
function dispatchUnhandledRejection(reason: unknown): void {
  const event = new Event('unhandledrejection') as PromiseRejectionEvent
  Object.defineProperty(event, 'reason', { value: reason })
  window.dispatchEvent(event)
}

describe('error-reporting facade (POO-420 A2)', () => {
  it('queues explicit captures before the load and replays them once, in order, with the original capture times', async () => {
    const printSpy = mock((..._args: unknown[]) => {})
    console.error = printSpy as unknown as typeof console.error
    facade.installEarlyErrorHooks()

    // Hold the stub's init open so both captures really queue before the load.
    sentryLazy.releaseInit = () => {} // replaced by the stub's inner resolve once init starts

    const early: Error = new Error('first before load')
    const late: Error = new Error('second before load')
    facade.captureException(early, { tags: { errorSource: 'agent' }, extra: { sessionId: 's1' } })
    const firstTimestamp = Date.now() / 1000
    await new Promise((resolve) => setTimeout(resolve, 15))
    facade.captureException(late)
    const secondTimestamp = Date.now() / 1000
    expect(sentryLazy.sdkCaptures).toHaveLength(0) // both are still queued

    // By now (15ms in) the stub's init is parked on `releaseInit`; the call
    // below resolves the parked await and lets the SDK register.
    sentryLazy.releaseInit!()
    await facade.loadErrorReporting()
    expect(sentryLazy.initCalls).toBe(1) // the first capture already started it — nothing else did

    expect(sentryLazy.sdkCaptures).toHaveLength(2)
    const [first, second] = sentryLazy.sdkCaptures
    // Order preserved.
    expect(first!.error).toBe(early)
    expect(second!.error).toBe(late)
    // tags/extra ride as the capture context, mechanism untouched — the same
    // shape the flat `{ tags, extra }` hints produced before this facade.
    expect(first!.hints.captureContext).toEqual({ tags: { errorSource: 'agent' }, extra: { sessionId: 's1' } })
    expect(first!.hints.mechanism).toBeUndefined()
    // Original capture times in seconds, monotonic, not the replay time.
    expect(first!.hints.timestamp).toBeGreaterThanOrEqual(firstTimestamp - 1)
    expect(first!.hints.timestamp).toBeLessThan(firstTimestamp + 1)
    expect(second!.hints.timestamp!).toBeGreaterThan(first!.hints.timestamp!)
    expect(second!.hints.timestamp!).toBeLessThanOrEqual(secondTimestamp + 1)
    // Replayed exactly once: a second load does not replay again.
    const afterFirstReplay = sentryLazy.sdkCaptures.length
    await facade.loadErrorReporting()
    expect(sentryLazy.sdkCaptures).toHaveLength(afterFirstReplay)
  })

  it('records an uncaught window error with the onerror mechanism (handled: false)', async () => {
    facade.installEarlyErrorHooks()
    dispatchWindowError('script error marker', new Error('script error marker'))
    await facade.loadErrorReporting()

    expect(sentryLazy.sdkCaptures).toHaveLength(1)
    expect((sentryLazy.sdkCaptures[0]!.error as Error).message).toBe('script error marker')
    expect(sentryLazy.sdkCaptures[0]!.hints.mechanism).toEqual({ handled: false, type: 'onerror' })
  })

  it('records an unhandled rejection with the onunhandledrejection mechanism and skips resource-load shaped events', async () => {
    facade.installEarlyErrorHooks()
    dispatchUnhandledRejection(new Error('rejection marker'))
    // A plain (non-ErrorEvent) `error` dispatch — the shape of a resource
    // load failure — must NOT queue anything.
    window.dispatchEvent(new Event('error'))
    await facade.loadErrorReporting()

    expect(sentryLazy.sdkCaptures).toHaveLength(1)
    expect((sentryLazy.sdkCaptures[0]!.error as Error).message).toBe('rejection marker')
    expect(sentryLazy.sdkCaptures[0]!.hints.mechanism).toEqual({ handled: false, type: 'onunhandledrejection' })
  })

  it('replays recorded console.error through the SDK-wrapped console exactly once and does not print a second time', async () => {
    const printSpy = mock((..._args: unknown[]) => {})
    console.error = printSpy as unknown as typeof console.error
    facade.installEarlyErrorHooks()

    console.error('early console marker token=secret-value')
    expect(printSpy).toHaveBeenCalledTimes(1) // the early call still printed
    expect(sentryLazy.consoleCaptures).toHaveLength(0) // nothing captured yet: the SDK is absent

    // The SDK loads and wraps the console ON TOP of the facade's wrapper.
    sentryLazy.wrapsConsoleLikeSentry = true
    await facade.loadErrorReporting()

    // The replay reached the console integration (the stubbed wrapper)…
    expect(sentryLazy.consoleCaptures).toHaveLength(1)
    expect(sentryLazy.consoleCaptures[0]![0]).toBe('early console marker token=secret-value')
    // …and did NOT print again.
    expect(printSpy).toHaveBeenCalledTimes(1)
    // Post-load calls go through the SDK wrapper (captured, like the real
    // integration) and print normally again.
    console.error('post-load line')
    expect(sentryLazy.consoleCaptures).toHaveLength(2)
    expect(sentryLazy.consoleCaptures[1]![0]).toBe('post-load line')
    expect(printSpy).toHaveBeenCalledTimes(2)
  })

  it('captures direct through the SDK once loaded and yields uncaught events to it (no double capture)', async () => {
    facade.installEarlyErrorHooks()
    await facade.loadErrorReporting()
    expect(sentryLazy.sdkCaptures).toHaveLength(0)

    facade.captureException(new Error('direct after load'), { tags: { errorSource: 'agent' } })
    expect(sentryLazy.sdkCaptures).toHaveLength(1)
    expect(sentryLazy.sdkCaptures[0]!.hints.captureContext).toEqual({ tags: { errorSource: 'agent' } })
    expect(sentryLazy.sdkCaptures[0]!.hints.timestamp).toBeUndefined() // no replay timestamp on live captures

    // The global handlers belong to the SDK now — the facade must stay silent.
    dispatchWindowError('after load', new Error('after load'))
    dispatchUnhandledRejection(new Error('after load rejection'))
    expect(sentryLazy.sdkCaptures).toHaveLength(1)
    expect(sentryLazy.initCalls).toBe(1)
  })

  it('the component stack rides as the SDK react context with the boundary mechanism', async () => {
    facade.installEarlyErrorHooks()
    facade.captureException(new Error('boundary crash'), {
      mechanism: { handled: false, type: 'react.error_boundary' },
      componentStack: '\n    at Thrower',
    })
    await facade.loadErrorReporting()

    expect(sentryLazy.sdkCaptures).toHaveLength(1)
    expect(sentryLazy.sdkCaptures[0]!.hints.mechanism).toEqual({ handled: false, type: 'react.error_boundary' })
    expect(sentryLazy.sdkCaptures[0]!.hints.captureContext?.contexts).toEqual({
      react: { componentStack: '\n    at Thrower' },
    })
  })

  it('the first queued capture of any kind triggers the load immediately', async () => {
    facade.installEarlyErrorHooks()
    expect(sentryLazy.initCalls).toBe(0)

    sentryLazy.wrapsConsoleLikeSentry = true // so the replay is observable on the stub wrapper
    console.error('triggering console line')
    // Awaiting the shared promise: only the queued console line could have
    // started this load.
    await facade.loadErrorReporting()
    expect(sentryLazy.initCalls).toBe(1)
    expect(sentryLazy.sdkCaptures).toHaveLength(0) // replayed into the console integration, not the exception queue
    expect(sentryLazy.consoleCaptures).toHaveLength(1)

    // Error and rejection triggers after a failed→reset load also fire it.
    facade.__resetErrorReportingForTests()
    sentryLazy.initCalls = 0
    sentryLazy.consoleCaptures = []
    facade.installEarlyErrorHooks()
    dispatchWindowError('trigger', new Error('trigger'))
    await facade.loadErrorReporting()
    expect(sentryLazy.initCalls).toBe(1)
    expect((sentryLazy.sdkCaptures[0]!.error as Error).message).toBe('trigger')

    facade.__resetErrorReportingForTests()
    sentryLazy.initCalls = 0
    sentryLazy.sdkCaptures = []
    facade.installEarlyErrorHooks()
    dispatchUnhandledRejection(new Error('trigger rejection'))
    await facade.loadErrorReporting()
    expect(sentryLazy.initCalls).toBe(1)
    expect((sentryLazy.sdkCaptures[0]!.error as Error).message).toBe('trigger rejection')
  })

  it('concurrent load callers share one promise', async () => {
    const [a, b, c] = [facade.loadErrorReporting(), facade.loadErrorReporting(), facade.loadErrorReporting()]
    expect(a).toBe(b)
    expect(b).toBe(c)
    await Promise.all([a, b, c])
    expect(sentryLazy.initCalls).toBe(1)
    facade.captureException(new Error('while loaded'))
    expect(sentryLazy.initCalls).toBe(1)
  })

  it('caps the queue at 20 FIFO and replays the newest 20', async () => {
    facade.installEarlyErrorHooks()
    for (let index = 0; index < 25; index += 1) {
      facade.captureException(new Error(`queued ${index}`))
    }
    await facade.loadErrorReporting()

    expect(sentryLazy.sdkCaptures).toHaveLength(20)
    expect((sentryLazy.sdkCaptures[0]!.error as Error).message).toBe('queued 5')
    expect((sentryLazy.sdkCaptures[19]!.error as Error).message).toBe('queued 24')
  })

  it('a failed load keeps the queue, resolves without throwing, and retries on the next trigger', async () => {
    facade.installEarlyErrorHooks()
    sentryLazy.shouldFail = true
    facade.captureException(new Error('kept while the load fails'))
    await facade.loadErrorReporting() // must not reject
    expect(sentryLazy.sdkCaptures).toHaveLength(0)

    // The failed attempt must not have cached itself: the next trigger loads again.
    sentryLazy.shouldFail = false
    await facade.loadErrorReporting()
    expect(sentryLazy.initCalls).toBe(2)
    expect(sentryLazy.sdkCaptures).toHaveLength(1)
    expect((sentryLazy.sdkCaptures[0]!.error as Error).message).toBe('kept while the load fails')
  })

  // POO-420 review item 1: the OUTERMOST `sentry-lazy` chunk goes through
  // `loadChunkWithFreshUrl` as well — when its fetch fails, the load attempt
  // resolves empty (queue kept, promise not cached) and the NEXT trigger
  // imports the chunk through the fresh-url loader and reaches the SDK. With
  // a bare `import()` Chromium would fail every such retry instantly (the
  // failed fetch stays in its module map for the document lifetime).
  it('recovers a failed fetch of the outermost sentry-lazy chunk through the fresh-url loader', async () => {
    facade.installEarlyErrorHooks()
    freshUrlChunk.failNextFirstFetch = true
    const earlyError = new Error('queued while the outermost chunk fetch fails')
    facade.captureException(earlyError) // also starts the first load attempt

    // Attempt 1 (the one the capture triggered): the chunk fetch fails.
    await facade.loadErrorReporting()
    expect(freshUrlChunk.loaderCalls).toBe(1)
    expect(sentryLazy.initCalls).toBe(0)
    expect(sentryLazy.sdkCaptures).toHaveLength(0) // the queue kept the capture

    // Attempt 2 (the next trigger): the helper imports the chunk again and
    // the SDK initializes; the queue replays.
    await facade.loadErrorReporting()
    expect(freshUrlChunk.loaderCalls).toBe(2)
    expect(sentryLazy.initCalls).toBe(1)
    expect(sentryLazy.sdkCaptures).toHaveLength(1)
    expect(sentryLazy.sdkCaptures[0]!.error).toBe(earlyError)

    // A later load reuses the settled promise (no third chunk import, no
    // second init) — the retry loaded the SAME chunk path, once more.
    await facade.loadErrorReporting()
    expect(freshUrlChunk.loaderCalls).toBe(2)
    expect(sentryLazy.initCalls).toBe(1)
  })
})
