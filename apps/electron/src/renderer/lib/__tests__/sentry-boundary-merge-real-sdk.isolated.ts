/**
 * POO-420 item B — the React boundary rescue against the REAL SDK pipeline
 * (no SDK stubs — the stubbed tests are exactly why item A went unnoticed).
 *
 * The production fact being tested: React logs a boundary-caught error
 * through `console.error` BEFORE it calls `componentDidCatch` (react-dom
 * production 18.3.1, `initializeClassErrorUpdate` — `logCaughtError` runs
 * first), so with `captureConsoleIntegration({ levels: ['error'] })` active
 * the console integration captures the error first and the boundary's own
 * tagged capture is dropped as "already caught". The rescue: the facade
 * remembers its hints per error object (a WeakMap), and `./sentry-lazy`'s
 * `beforeSend` — seeing a console-mechanism event whose
 * `hint.originalException` has hints waiting — waits ONE macrotask (by then
 * `componentDidCatch` has run synchronously) and merges the hints into the
 * event. The tests drive exactly that: a `console.error(err)` (the React
 * `logCaughtError` stand-in) followed by a facade capture (the
 * `componentDidCatch` stand-in), and assert on the events the REAL pipeline
 * delivers.
 *
 * The harness is the production shape: the real facade, the real
 * `./sentry-lazy`, the real `@sentry/react` (console integration and
 * `captureReactException` included) over the real `@sentry/browser` pipeline,
 * with only the Electron IPC layer replaced — `@sentry/electron/renderer`'s
 * exports are proxied 1:1 to `@sentry/browser` (the same functions the
 * renderer SDK re-exports), its `init` filling in a loopback DSN and an
 * in-memory transport in place of the IPC transport. The console spy is
 * installed BEFORE the SDK initializes (otherwise the SDK's console wrapper
 * would be overwritten and the integration would silently do nothing), and
 * every test flushes with `close()` before asserting.
 *
 * Harness family: error-reporting.isolated.ts (happy-dom globals +
 * bun mock.module). Run per-file:
 * `bun test ./apps/electron/src/renderer/lib/__tests__/sentry-boundary-merge-real-sdk.isolated.ts`
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { fileURLToPath } from 'node:url'
import * as browserSdk from '@sentry/browser'

if (typeof window === 'undefined') GlobalRegistrator.register()

const TEST_DSN = 'http://boundarykey@127.0.0.1:1/1'

/** Every event payload the in-memory transport delivered, in send order. */
const delivered: Array<Record<string, unknown>> = []

function recordEnvelopeBody(body: unknown): void {
  const text = typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array)
  for (const line of text.split('\n')) {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>
      if (parsed.exception || parsed.message || parsed.tags) delivered.push(parsed)
    } catch { /* envelope header line */ }
  }
}

// The real chunk-recovery helpers from packages/ui, with the loader's actual
// dynamic import wrapped so a test can park it (simulating a chunk still in
// flight — the queue-replay scenario's "SDK not loaded" premise).
const realLazyBoundary = await import(
  fileURLToPath(new URL('../../../../../../packages/ui/src/components/lazy/LazyBoundary.tsx', import.meta.url))
)

/** Controllable loader: `parkNext` holds the NEXT chunk import open. */
const chunkLoader = {
  parkNext: false,
  release: null as null | (() => void),
}

mock.module('@polo-ai/ui', () => ({
  loadChunkWithFreshUrl: (load: () => Promise<unknown>) => {
    const importOnce = (): Promise<unknown> => {
      if (chunkLoader.parkNext) {
        chunkLoader.parkNext = false
        return new Promise<unknown>((resolve) => {
          chunkLoader.release = () => resolve(load())
        })
      }
      return load()
    }
    return realLazyBoundary.loadChunkWithFreshUrl(importOnce, () => importOnce())
  },
  pickChunkExport: realLazyBoundary.pickChunkExport,
}))

// The Electron IPC layer stands in for itself 1:1 over @sentry/browser — the
// same re-exports the renderer SDK makes — plus the loopback DSN and the
// in-memory transport its `init` would otherwise take from the IPC transport.
mock.module('@sentry/electron/renderer', () => ({
  init: (options: Record<string, unknown> = {}, originalInit?: (options: Record<string, unknown>) => void) => {
    options.sendClientReports = false
    if (options.dsn === undefined) options.dsn = TEST_DSN
    if (options.transport === undefined) {
      options.transport = (transportOptions: Parameters<typeof browserSdk.createTransport>[0]) =>
        browserSdk.createTransport(transportOptions, async (request) => {
          recordEnvelopeBody(request.body)
          return { statusCode: 200 }
        })
    }
    return (originalInit ?? browserSdk.init)(options)
  },
  captureException: browserSdk.captureException,
  captureEvent: browserSdk.captureEvent,
  eventFromException: browserSdk.eventFromException,
  defaultStackParser: browserSdk.defaultStackParser,
}))

const facade = await import('../error-reporting')

/**
 * The console.error print sink, installed BEFORE any SDK initialization.
 * The SDK's console instrumentation wraps `console.error` ONCE per process
 * (`maybeInstrument` memoizes the fill), so the wrapper it installs can never
 * be re-created — while the facade's test reset keeps restoring
 * `console.error`, which would drop the wrapper and silently disable the
 * console integration from the second test on. The whole chain therefore gets
 * installed exactly once here — sdkWrapper → facade wrapper → printSpy, the
 * production order — and {@link sdkConsoleChain} puts it back verbatim after
 * every reset. The (stale) facade layer inside it reads only module state
 * (`sdkCapture`, the suppression flag), so it behaves like a freshly
 * installed one.
 */
const printSpy = mock((..._args: unknown[]) => {})
console.error = printSpy as unknown as typeof console.error

/** The console chain captured right after the first SDK initialization. */
let sdkConsoleChain: ((...args: unknown[]) => void) | null = null

/**
 * The current scope's client, typed for the test's use: the SDK has no
 * public "unload", so each test sets it back to `undefined` — the state the
 * renderer is in before the chunk loads — to make the console integration's
 * handlers yield and the facade's queue the only capture path again.
 */
type TestScope = { setClient: (client: unknown) => void }

beforeAll(async () => {
  // Hooks first (the facade wraps the spy — the production boot order), then
  // the one initialization whose side effect this file depends on: the
  // memoized console fill installing the SDK wrapper on top of it.
  facade.installEarlyErrorHooks()
  await facade.loadErrorReporting()
  sdkConsoleChain = console.error
})

beforeEach(() => {
  delivered.length = 0
  chunkLoader.parkNext = false
  chunkLoader.release = null
  realLazyBoundary.__resetChunkRetryMemoForTests()
  facade.__resetErrorReportingForTests()
  // Restore the full production console chain the reset has unwound.
  console.error = sdkConsoleChain as unknown as typeof console.error
  printSpy.mockClear()
  // Back to the pre-load state: no current client.
  ;(browserSdk.getCurrentScope() as unknown as TestScope).setClient(undefined)
})

afterEach(async () => {
  // Drain whatever the test left in flight. The console chain is restored by
  // the next beforeEach (the facade reset here puts the spy back).
  await browserSdk.close(2_000)
  facade.__resetErrorReportingForTests()
})

/** Flush the SDK after a run: one macrotask (the item-B merge wait) plus close. */
async function closeSdk(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25))
  await browserSdk.close(2_000)
}

/** The events whose message or exception VALUES carry the fragment (breadcrumbs excluded). */
function eventsMentioning(fragment: string): Array<Record<string, unknown>> {
  return delivered.filter((event) => {
    const values = ((event.exception as { values?: Array<{ value?: string }> } | undefined)?.values ?? [])
      .map((value) => value.value ?? '')
    return values.some((value) => value.includes(fragment)) || String(event.message ?? '').includes(fragment)
  })
}

/** The first exception value's mechanism of an event. */
function firstMechanism(event: Record<string, unknown>): { type?: string; handled?: boolean } {
  return ((event.exception as { values?: Array<{ mechanism?: { type?: string; handled?: boolean } }> } | undefined)
    ?.values?.[0]?.mechanism) ?? {}
}

describe('the React boundary rescue against the real SDK (POO-420 item B)', () => {
  it('(i) console.error then the boundary capture: ONE event carrying the tag and extra, console mechanism replaced', async () => {
    // SDK up (the live path): load, then React's logCaughtError stand-in and
    // the boundary's componentDidCatch stand-in, in that order.
    await facade.loadErrorReporting()
    const error = new Error('chat input crash for the merge test')
    console.error(error)
    facade.captureException(error, {
      tags: { errorSource: 'chat-input' },
      extra: { sessionId: 's1' },
    })
    await closeSdk()

    const events = eventsMentioning('chat input crash for the merge test')
    expect(events).toHaveLength(1)
    expect((events[0]!.tags as Record<string, string>).errorSource).toBe('chat-input')
    expect((events[0]!.extra as Record<string, unknown>).sessionId).toBe('s1')
    // The console mechanism was replaced by the capture's own (default generic).
    expect(firstMechanism(events[0]!).type).toBe('generic')
    expect(firstMechanism(events[0]!).type).not.toBe('auto.core.capture_console')
    expect(firstMechanism(events[0]!).handled).toBe(true)
    // The boundary's console line below the merge still printed exactly once.
    expect(printSpy).toHaveBeenCalledTimes(1)
  })

  it('(ii) control: console.error with no later explicit capture goes out unchanged', async () => {
    await facade.loadErrorReporting()
    const error = new Error('plain console crash with no boundary around')
    console.error(error)
    await closeSdk()

    const events = eventsMentioning('plain console crash with no boundary around')
    expect(events).toHaveLength(1)
    // Untouched: still the console integration's own capture.
    expect(firstMechanism(events[0]!).type).toBe('auto.core.capture_console')
    expect(firstMechanism(events[0]!).handled).toBe(true)
    expect((events[0]!.tags as Record<string, string> | undefined)?.errorSource).toBeUndefined()
  })

  it('(iii) replay path: queued console record + explicit capture deliver ONE event carrying the hints', async () => {
    // Both captures happen while the SDK is not loaded (the import parked,
    // the client unset) — exactly the pre-load state the replay exists for.
    chunkLoader.parkNext = true
    const error = new Error('queued boundary crash replayed with hints')
    console.error(error)
    facade.captureException(error, {
      tags: { errorSource: 'chat-input' },
      extra: { sessionId: 's2' },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(printSpy).toHaveBeenCalledTimes(1) // the console line printed at queue time

    chunkLoader.release!()
    await facade.loadErrorReporting()
    await closeSdk()

    const events = eventsMentioning('queued boundary crash replayed with hints')
    expect(events).toHaveLength(1)
    expect((events[0]!.tags as Record<string, string>).errorSource).toBe('chat-input')
    expect((events[0]!.extra as Record<string, unknown>).sessionId).toBe('s2')
    expect(firstMechanism(events[0]!).type).toBe('generic')
    // The replay printed nothing a second time.
    expect(printSpy).toHaveBeenCalledTimes(1)
  })

  it('(iv) the merged tags and extra go through the same redaction as the rest of the event', async () => {
    await facade.loadErrorReporting()
    const error = new Error('redaction probe on the merged event')
    console.error(error)
    facade.captureException(error, {
      tags: { errorSource: 'chat-input', apiKey: 'sk-live-abcdef123456' },
      extra: { sessionId: 's3', note: 'password=hunter2-secret-value' },
    })
    await closeSdk()

    const events = eventsMentioning('redaction probe on the merged event')
    expect(events).toHaveLength(1)
    const tags = events[0]!.tags as Record<string, string>
    expect(tags.errorSource).toBe('chat-input') // harmless values survive
    expect(tags.apiKey).toBe('[REDACTED]') // credential-named keys are replaced whole
    const extra = events[0]!.extra as Record<string, unknown>
    expect(extra.sessionId).toBe('s3')
    expect(extra.note).toBe('password=[REDACTED]') // the same labeled-secret rule
    expect(JSON.stringify(events[0])).not.toContain('hunter2-secret-value')
    expect(JSON.stringify(events[0])).not.toContain('sk-live-abcdef123456')
  })

  it('(v) the boundary mechanism route: the event carries the error-boundary mechanism and the component stack', async () => {
    await facade.loadErrorReporting()
    const error = new Error('root boundary crash through captureReactException routing')
    console.error(error)
    facade.captureException(error, {
      mechanism: facade.reactErrorBoundaryMechanism(),
      componentStack: '\n    at RootShell\n    at Workbench',
    })
    await closeSdk()

    const events = eventsMentioning('root boundary crash through captureReactException routing')
    expect(events).toHaveLength(1)
    // The hints' mechanism replaced the console one, and the component stack
    // rides where @sentry/react's ErrorBoundary puts it.
    expect(firstMechanism(events[0]!)).toEqual({ type: 'auto.function.react.error_boundary', handled: true })
    const reactContext = ((events[0]!.contexts as Record<string, Record<string, unknown>> | undefined)?.react ?? {}) as Record<string, unknown>
    expect(reactContext.componentStack).toContain('at RootShell')
    expect(reactContext.componentStack).toContain('at Workbench')
  })

  it('(vi) pins the REAL reactErrorBoundaryMechanism() value (RootErrorBoundary.isolated.ts mocks it)', () => {
    expect(facade.reactErrorBoundaryMechanism()).toEqual({
      handled: true,
      type: 'auto.function.react.error_boundary',
    })
    expect(facade.REACT_ERROR_BOUNDARY_MECHANISM_TYPE).toBe('auto.function.react.error_boundary')
  })
})
