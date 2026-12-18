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
import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { fileURLToPath } from 'node:url'
import type { ErrorReportingHints, SdkCaptureHints } from '../error-reporting'

if (typeof window === 'undefined') GlobalRegistrator.register()

/** Controllable stub of `loadChunkWithFreshUrl`'s fresh-url behavior. */
const freshUrlChunk = {
  /** Arm: the chunk's FIRST fetch fails with Chromium's cached-failure error;
   * the real helper then re-imports under a fresh url (loader call 2). */
  failNextFirstFetch: false,
  loaderCalls: 0,
  /** The urls the simulated dynamic import actually received — the fresh-url
   * retry must carry a `?retry=` suffix (review item 9). */
  importUrls: [] as string[],
}

// The REAL chunk-recovery helpers from packages/ui, exercised against the
// facade without any network (review item 9): `loadChunkWithFreshUrl` runs
// with only the actual dynamic import simulated — the injected `importByUrl`
// stands in for the browser's real import of the fresh url (the chunk is
// really there; the original fetch failure was transient). Everything else —
// `failedChunkUrl`'s message parsing, the per-url memo, the `?retry=` suffix,
// `pickChunkExport`'s namespace shapes — is the production code. The deep
// source import of a sibling workspace package is the established test-only
// pattern (see FileTabContent.isolated.ts).
const realLazyBoundary = await import(
  fileURLToPath(new URL('../../../../../../packages/ui/src/components/lazy/LazyBoundary.tsx', import.meta.url))
)

// The specifier resolves from THIS file: the facade imports '@polo-ai/ui' by
// the package name; stubbing by the same name intercepts that import.
mock.module('@polo-ai/ui', () => ({
  loadChunkWithFreshUrl: (load: () => Promise<unknown>) => {
    // One simulated dynamic import: the armed first fetch fails with
    // Chromium's cached-failure message (the REAL failedChunkUrl must parse
    // it for the retry to happen); every later import succeeds.
    const importOnce = (): Promise<unknown> => {
      freshUrlChunk.loaderCalls += 1
      if (freshUrlChunk.failNextFirstFetch) {
        freshUrlChunk.failNextFirstFetch = false
        return Promise.reject(
          new Error('Failed to fetch dynamically imported module: file:///…/assets/sentry-lazy-abc123.js'),
        )
      }
      return load()
    }
    return realLazyBoundary.loadChunkWithFreshUrl(importOnce, (url: string) => {
      freshUrlChunk.importUrls.push(url)
      // The fresh url re-fetches the SAME chunk file, which now imports fine.
      return importOnce()
    })
  },
  pickChunkExport: realLazyBoundary.pickChunkExport,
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
      // Round 2 B4: mimic a capture path that console.errors while it works
      // (e.g. an integration's deprecation notice) — the replay's print
      // suppression must not swallow it. Goes through the CURRENT console
      // chain (the stub wrapper → the facade wrapper).
      if (error instanceof Error && error.message.includes('prints during capture')) {
        console.error('printed from the capture path')
      }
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
  freshUrlChunk.importUrls = []
  realLazyBoundary.__resetChunkRetryMemoForTests()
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
    expect(sentryLazy.sdkCaptures[0]!.hints.mechanism).toEqual({ handled: false, type: 'auto.browser.global_handlers.onerror' })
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
    expect(sentryLazy.sdkCaptures[0]!.hints.mechanism).toEqual({ handled: false, type: 'auto.browser.global_handlers.onunhandledrejection' })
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
      mechanism: { handled: true, type: 'auto.function.react.error_boundary' },
      componentStack: '\n    at Thrower',
    })
    await facade.loadErrorReporting()

    expect(sentryLazy.sdkCaptures).toHaveLength(1)
    // Round 2 A1: the values @sentry/react's ErrorBoundary produces with only
    // a fallback (handled:true, its own mechanism type) — ./sentry-lazy routes
    // this shape through the SDK's captureReactException.
    expect(sentryLazy.sdkCaptures[0]!.hints.mechanism).toEqual({
      handled: true,
      type: 'auto.function.react.error_boundary',
    })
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

    // 20 replayed + the one eviction-count diagnostic capture (round 2 A2).
    expect(sentryLazy.sdkCaptures).toHaveLength(21)
    expect((sentryLazy.sdkCaptures[0]!.error as Error).message).toBe('queued 5')
    expect((sentryLazy.sdkCaptures[19]!.error as Error).message).toBe('queued 24')
    expect((sentryLazy.sdkCaptures[20]!.error as Error).message).toContain('queue overflowed')
    expect(sentryLazy.sdkCaptures[20]!.hints.captureContext?.extra).toEqual({ droppedExceptions: 5, droppedConsoleRecords: 0 })
  })

  // Round 2 A2: exception records and console records have SEPARATE caps — a
  // console burst can never evict the uncaught exception (usually the root
  // cause), and vice versa. The evictions are counted and surface as one
  // diagnostic capture at the next successful load.
  it('a console burst cannot evict queued exceptions, and the eviction counts surface at the load', async () => {
    facade.installEarlyErrorHooks()
    const earlyException = new Error('the root cause must survive the console burst')
    facade.captureException(earlyException)
    for (let index = 0; index < 25; index += 1) {
      console.error(`console flood ${index}`)
    }
    // The replayed console lines go through the SDK-wrapped console.error.
    sentryLazy.wrapsConsoleLikeSentry = true
    await facade.loadErrorReporting()

    // The exception is STILL first in capture order — it was never evicted by
    // the console flood.
    const replayed = sentryLazy.sdkCaptures
    expect((replayed[0]!.error as Error).message).toBe('the root cause must survive the console burst')
    expect((replayed[replayed.length - 1]!.error as Error).message).toContain('queue overflowed')
    // The console records replayed through the console integration: the
    // newest 20 of the 25 lines, the 5 oldest evicted by the console cap.
    expect(sentryLazy.consoleCaptures).toHaveLength(20)
    expect(sentryLazy.consoleCaptures[0]![0]).toBe('console flood 5')
    expect(sentryLazy.consoleCaptures[19]![0]).toBe('console flood 24')
    expect((replayed[replayed.length - 1]!.hints.captureContext?.extra)).toEqual({
      droppedExceptions: 0,
      droppedConsoleRecords: 5,
    })
  })

  it('evicted exceptions are counted and reported once at the load', async () => {
    facade.installEarlyErrorHooks()
    for (let index = 0; index < 25; index += 1) {
      facade.captureException(new Error(`evictor ${index}`))
    }
    await facade.loadErrorReporting()

    expect(sentryLazy.sdkCaptures).toHaveLength(21) // 20 replayed + 1 diagnostic
    expect((sentryLazy.sdkCaptures[0]!.error as Error).message).toBe('evictor 5')
    const diagnostic = sentryLazy.sdkCaptures[20]!
    expect((diagnostic.error as Error).message).toContain('queue overflowed')
    expect(diagnostic.hints.captureContext?.extra).toEqual({ droppedExceptions: 5, droppedConsoleRecords: 0 })
  })

  it('a failed load keeps the queue, resolves without throwing, and retries after the backoff', async () => {
    facade.installEarlyErrorHooks()
    sentryLazy.shouldFail = true
    facade.captureException(new Error('kept while the load fails'))
    await facade.loadErrorReporting() // must not reject
    expect(sentryLazy.sdkCaptures).toHaveLength(0)

    // Round 2 B4: an IMMEDIATE retry is suppressed by the backoff — a capture
    // arriving right after a failure does not re-fire the chunk fetch.
    sentryLazy.shouldFail = false
    facade.captureException(new Error('while backoff is open'))
    await facade.loadErrorReporting()
    expect(sentryLazy.initCalls).toBe(1)

    // Once the backoff window is over (pinned by the test hook), the next
    // trigger really retries — the failed attempt never cached itself.
    facade.__setNextLoadAllowedAtForTests(0)
    await facade.loadErrorReporting()
    expect(sentryLazy.initCalls).toBe(2)
    expect(sentryLazy.sdkCaptures).toHaveLength(2)
    expect((sentryLazy.sdkCaptures[0]!.error as Error).message).toBe('kept while the load fails')
  })

  // POO-420 review item 1: the OUTERMOST `sentry-lazy` chunk goes through
  // `loadChunkWithFreshUrl` as well — when its fetch fails, the REAL helper
  // parses Chromium's failure message and re-imports under a fresh `?retry=`
  // url WITHIN the same load attempt (with a bare `import()` Chromium would
  // fail every such retry instantly — the failed fetch stays in its module
  // map for the document lifetime). Exercised against the production helper
  // now; only the actual dynamic import is simulated (review item 9).
  it('recovers a failed fetch of the outermost sentry-lazy chunk through the fresh-url loader', async () => {
    facade.installEarlyErrorHooks()
    freshUrlChunk.failNextFirstFetch = true
    const earlyError = new Error('queued while the outermost chunk fetch fails')
    facade.captureException(earlyError) // also starts the load attempt

    // ONE attempt: the primary import fails, the fresh-url re-import succeeds
    // and the SDK initializes; the queued capture replays.
    await facade.loadErrorReporting()
    expect(freshUrlChunk.loaderCalls).toBe(2) // the primary import + the fresh-url re-import
    expect(freshUrlChunk.importUrls).toHaveLength(1)
    expect(freshUrlChunk.importUrls[0]).toContain('sentry-lazy-abc123.js?retry=')
    expect(sentryLazy.initCalls).toBe(1)
    expect(sentryLazy.sdkCaptures).toHaveLength(1)
    expect(sentryLazy.sdkCaptures[0]!.error).toBe(earlyError)

    // A later load reuses the settled promise (no second chunk import, no
    // second init) — the retry loaded the SAME chunk path, once more.
    await facade.loadErrorReporting()
    expect(freshUrlChunk.loaderCalls).toBe(2)
    expect(sentryLazy.initCalls).toBe(1)
  })

  // Round 2 A4: the persisted "发送错误报告" toggle gates the pre-SDK queue.
  // A known-OFF toggle means nothing queues, nothing starts the load, and a
  // toggle-off drops what had already queued — matching the OBS-RPT-02
  // promise that off-window captures are never sent.
  it('with the persisted toggle off, captures do not queue and do not start the load', async () => {
    window.electronAPI = { getErrorReportingEnabled: async () => false } as unknown as typeof window.electronAPI
    try {
      facade.installEarlyErrorHooks()
      await new Promise((resolve) => setTimeout(resolve, 5)) // the boot-time toggle read resolves
      facade.captureException(new Error('captured while reporting is off'))
      dispatchWindowError('off-window script error', new Error('off-window script error'))
      console.error('off-window console line')
      await new Promise((resolve) => setTimeout(resolve, 5))

      expect(sentryLazy.sdkCaptures).toHaveLength(0)
      expect(sentryLazy.consoleCaptures).toHaveLength(0)
      expect(sentryLazy.initCalls).toBe(0) // no pointless chunk fetch while off
    } finally {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI
    }
  })

  it('syncErrorReportingToggle(false) drops the queued reports; on re-enables queueing again', async () => {
    facade.installEarlyErrorHooks()
    facade.captureException(new Error('queued while on'))
    console.error('queued console line while on')

    facade.syncErrorReportingToggle(false)
    await facade.loadErrorReporting() // the SDK loads (e.g. the idle trigger)
    expect(sentryLazy.sdkCaptures).toHaveLength(0) // the queued reports never replayed
    expect(sentryLazy.consoleCaptures).toHaveLength(0)

    // While off, nothing new queues; the live SDK path still captures — that
    // event goes out over IPC only to hit the main process's transport gate
    // (reportingToggledOn is off there), which is exactly the OBS-RPT-02
    // contract the facade's queue is now aligned with.
    facade.captureException(new Error('captured while off'))
    expect(sentryLazy.sdkCaptures).toHaveLength(1)
    expect((sentryLazy.sdkCaptures[0]!.error as Error).message).toBe('captured while off')

    // Re-enabling re-opens the queue.
    facade.syncErrorReportingToggle(true)
    await facade.loadErrorReporting()
    expect(sentryLazy.sdkCaptures).toHaveLength(1) // registerErrorReportingSdk replays only once
    facade.captureException(new Error('queued again while on'))
    expect(sentryLazy.sdkCaptures).toHaveLength(2)
    expect((sentryLazy.sdkCaptures[1]!.error as Error).message).toBe('queued again while on')
  })

  // C3: the eviction counts exist to report CAPACITY evictions of records
  // that replay at the load. The toggle-off purge drops the queue — and the
  // counts with it — so records discarded by the toggle can never be
  // misreported as capacity evictions at the next load.
  it('the toggle-off purge resets the eviction counts: no diagnostic at the next load', async () => {
    facade.installEarlyErrorHooks()
    for (let index = 0; index < 25; index += 1) {
      facade.captureException(new Error(`evicted before the purge ${index}`))
    }
    facade.syncErrorReportingToggle(false) // purge + counter reset
    facade.syncErrorReportingToggle(true)
    await facade.loadErrorReporting()

    // The replay fired with an empty queue and zero counts — no eviction
    // diagnostic may ride on it.
    expect(sentryLazy.sdkCaptures).toHaveLength(0)
  })

  it('an unknown toggle state (no electronAPI) keeps the old queueing behavior', async () => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
    facade.installEarlyErrorHooks()
    await new Promise((resolve) => setTimeout(resolve, 5))
    facade.captureException(new Error('queueing while the toggle is unknown'))
    await facade.loadErrorReporting()
    expect(sentryLazy.sdkCaptures).toHaveLength(1)
  })

  // Round 2 B4: without `event.error` the synthesized Error keeps the script
  // location in `Mechanism.data`.
  it('a script error event without an error object keeps filename:lineno:colno in the mechanism', async () => {
    facade.installEarlyErrorHooks()
    const event = new ErrorEvent('error', { message: 'synthetic failure', filename: 'app.js', lineno: 7, colno: 42 })
    window.dispatchEvent(event)
    await facade.loadErrorReporting()

    expect(sentryLazy.sdkCaptures).toHaveLength(1)
    const { error, hints } = sentryLazy.sdkCaptures[0]!
    expect((error as Error).message).toBe('synthetic failure')
    expect(hints.mechanism).toEqual({
      handled: false,
      type: 'auto.browser.global_handlers.onerror',
      data: { filename: 'app.js', lineno: '7', colno: '42' },
    })
    // C1: the synthetic stack pins the FIRST frame to the real script
    // location — the single frame the SDK's own `onerror` handler reads into
    // the event's frames (`_enhanceEventWithInitialFrame`) — instead of this
    // facade's own stack.
    expect((error as Error).stack).toBe('Error: synthetic failure\n    at ? (app.js:7:42)')
  })

  // Round 2 B4: the replay silences EXACTLY the replayed console calls — a
  // console.error fired by another replayed capture (here: the stub SDK
  // capture's side effect) still prints.
  it('replay suppresses only the replayed console calls, not console.error from other replays', async () => {
    const printSpy = mock((..._args: unknown[]) => {})
    console.error = printSpy as unknown as typeof console.error
    facade.installEarlyErrorHooks()

    console.error('replayed line one')
    facade.captureException(new Error('a capture that prints during capture'))
    console.error('replayed line two')
    // The two early calls printed at queue time (the console keeps working).
    expect(printSpy).toHaveBeenCalledTimes(2)

    sentryLazy.wrapsConsoleLikeSentry = true
    await facade.loadErrorReporting()

    // Both replayed console lines reached the (stub) console integration…
    expect(sentryLazy.consoleCaptures).toHaveLength(3) // two replayed + the capture path's own line
    expect(sentryLazy.consoleCaptures[0]![0]).toBe('replayed line one')
    expect(sentryLazy.consoleCaptures[1]![0]).toBe('printed from the capture path')
    expect(sentryLazy.consoleCaptures[2]![0]).toBe('replayed line two')
    // …but the replay did NOT print a second time: the only new print is the
    // capture path's own line (the two replayed lines stayed silent).
    expect(printSpy).toHaveBeenCalledTimes(3)
    expect((printSpy.mock.calls[2] as unknown[])[0]).toBe('printed from the capture path')

    // Post-load calls print normally again.
    console.error('post-replay line')
    expect(printSpy).toHaveBeenCalledTimes(4)
  })

  // C2: while the backoff window is open AND the queue is non-empty, exactly
  // one retry timer is armed for the end of the window; a failed attempt arms
  // the next one; the toggle-off purge and the SDK registration cancel it.
  describe('load backoff windows and the retry timer (POO-420 C2)', () => {
    /** Settle the async attempt chain a fired timer started (no timers left to wait on). */
    async function drainMicrotasks(): Promise<void> {
      for (let tick = 0; tick < 50; tick += 1) await Promise.resolve()
    }

    afterEach(() => {
      jest.useRealTimers()
    })

    it('retries through 5→10→20→40 and caps the window at 60s', async () => {
      jest.useFakeTimers()
      facade.installEarlyErrorHooks()
      sentryLazy.shouldFail = true
      facade.captureException(new Error('queued through the backoff ladder'))
      await facade.loadErrorReporting()
      expect(sentryLazy.initCalls).toBe(1) // the first attempt failed

      // Each window: no attempt just before its end, exactly one at it — the
      // retry comes from the armed timer alone (no explicit load call here).
      for (const window of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) {
        jest.advanceTimersByTime(window - 1)
        await drainMicrotasks()
        const before = sentryLazy.initCalls
        jest.advanceTimersByTime(1)
        await drainMicrotasks()
        expect(sentryLazy.initCalls).toBe(before + 1)
      }
      // 6 attempts total: the initial one plus five timer retries — the last
      // two windows were both the 60s cap (the uncapped doubling is 80s).
    })

    it('retries at the end of the window WITHOUT any new capture, exactly once per declined load', async () => {
      jest.useFakeTimers()
      facade.installEarlyErrorHooks()
      sentryLazy.shouldFail = true
      facade.captureException(new Error('queued before the failure'))
      await facade.loadErrorReporting()
      expect(sentryLazy.initCalls).toBe(1)

      // Several declined loads while the window is open: still exactly one
      // retry timer (a leaked timer per decline would fire one attempt each).
      facade.captureException(new Error('queued while the window is open'))
      void facade.loadErrorReporting()
      void facade.loadErrorReporting()
      void facade.loadErrorReporting()

      // No new capture happens before the window ends; the queued records
      // alone must trigger the retry at its end — through the timer, with no
      // explicit load call in between.
      sentryLazy.shouldFail = false
      jest.advanceTimersByTime(5_000)
      await drainMicrotasks()
      expect(sentryLazy.initCalls).toBe(2)
      // The queue survived the failure and replays into the successful load.
      expect(sentryLazy.sdkCaptures).toHaveLength(2)
    })

    it('arms the retry when a capture arrives mid-window after an EMPTY-queue failed load', async () => {
      jest.useFakeTimers()
      facade.installEarlyErrorHooks()
      sentryLazy.shouldFail = true
      // The IDLE load fails while the queue is empty: the failure itself arms
      // nothing — there is no record to retry.
      await facade.loadErrorReporting()
      expect(sentryLazy.initCalls).toBe(1)

      // A capture arrives mid-window WITHOUT any explicit load call: the
      // declined trigger (and nothing else) must arm the one retry timer for
      // the end of the window — otherwise this capture waits for a next
      // capture that may never come.
      sentryLazy.shouldFail = false
      facade.captureException(new Error('mid-window capture after an idle failure'))
      jest.advanceTimersByTime(5_000)
      await drainMicrotasks()

      // Exactly ONE further attempt (the timer's) and the mid-window capture
      // replayed into it.
      expect(sentryLazy.initCalls).toBe(2)
      expect(sentryLazy.sdkCaptures).toHaveLength(1)
      expect((sentryLazy.sdkCaptures[0]!.error as Error).message).toBe('mid-window capture after an idle failure')
    })

    it('cancels the pending retry when the toggle goes off', async () => {
      jest.useFakeTimers()
      facade.installEarlyErrorHooks()
      sentryLazy.shouldFail = true
      facade.captureException(new Error('queued then purged with the toggle'))
      await facade.loadErrorReporting()
      expect(sentryLazy.initCalls).toBe(1) // failed; retry timer armed

      facade.syncErrorReportingToggle(false) // purge + cancel
      jest.advanceTimersByTime(60_000)
      // Drain microtasks (no new load call here — it would be an attempt of
      // its own) and check that no timer-driven attempt fired.
      for (let tick = 0; tick < 25; tick += 1) await Promise.resolve()
      expect(sentryLazy.initCalls).toBe(1)
    })

    it('a retry timer left armed by a past failure does not disturb the registered SDK', async () => {
      jest.useFakeTimers()
      facade.installEarlyErrorHooks()
      sentryLazy.shouldFail = true
      facade.captureException(new Error('queued, load fails once'))
      await facade.loadErrorReporting()
      expect(sentryLazy.initCalls).toBe(1) // failed; retry timer armed

      // The SDK recovers within the window (the test hook opens it).
      sentryLazy.shouldFail = false
      facade.__setNextLoadAllowedAtForTests(0)
      facade.captureException(new Error('captured into the successful load'))
      await facade.loadErrorReporting()
      expect(sentryLazy.initCalls).toBe(2)

      // The timer left armed by the failed attempt fires into the registered
      // SDK — and must not start a second init attempt. (What this pins is the
      // no-second-init, not the timer's cancellation: the registration does
      // cancel the timer, but a late fire would only reach the memoized load
      // promise, so the cancellation itself has no separately observable
      // effect.)
      jest.advanceTimersByTime(60_000)
      await facade.loadErrorReporting()
      expect(sentryLazy.initCalls).toBe(2)
    })
  })
})
