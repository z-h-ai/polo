/**
 * POO-420 item A — the queue replay against the REAL SDK pipeline (no SDK
 * stubs). The stubbed-SDK replay tests in `error-reporting.isolated.ts` pin
 * the facade's queue behavior, but the replay's DELIVERY semantics live in
 * `@sentry/core`, and one of them was invisible to a stub: the replay path
 * pre-builds the event with `eventFromException` and sends it through
 * `captureEvent`, whose hint MUST carry `originalException` — `LinkedErrors`
 * builds the `cause` chain from it (`aggregate-errors.js` returns without
 * it), and the client's "already caught" dedupe only runs when it exists
 * (`client.js`; only `Scope.captureException` adds the field). Without it a
 * queued error lost its cause chain and a later `console.error` replay of
 * the same Error delivered a SECOND event.
 *
 * The harness is the production shape: the real facade, the real
 * `./sentry-lazy`, the real `@sentry/react` (console integration and
 * `captureReactException` included) over the real `@sentry/browser` pipeline,
 * with only the Electron IPC layer replaced — `@sentry/electron/renderer`'s
 * exports are proxied 1:1 to `@sentry/browser` (the same functions the
 * renderer SDK re-exports), its `init` filling in a loopback DSN and an
 * in-memory transport in place of the IPC transport. The console spy is
 * installed BEFORE the SDK initializes (otherwise the SDK's console wrapper
 * would be overwritten and the console integration would silently do
 * nothing), and every test flushes with `close()` before asserting.
 *
 * Harness family: error-reporting.isolated.ts (happy-dom globals +
 * bun mock.module). Run per-file:
 * `bun test ./apps/electron/src/renderer/lib/__tests__/sentry-replay-real-sdk.isolated.ts`
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { fileURLToPath } from 'node:url'
import * as browserSdk from '@sentry/browser'

if (typeof window === 'undefined') GlobalRegistrator.register()

const TEST_DSN = 'http://replaykey@127.0.0.1:1/1'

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
// flight — the load attempt that must NOT complete before the queue is set).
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
 * handlers yield (`getClient() !== client`) and the facade's queue the only
 * capture path again.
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
  // Back to the pre-load state: no current client, so `getClient()` is
  // undefined and the console integration's handlers yield.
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

/** The event's exception values, in order. */
function exceptionValues(event: Record<string, unknown>): string[] {
  return ((event.exception as { values?: Array<{ value?: string }> } | undefined)?.values ?? [])
    .map((value) => value.value ?? '')
}

describe('queue replay against the real SDK pipeline (POO-420 item A)', () => {
  it('a replayed queued error keeps its cause chain (LinkedErrors runs on the replay hint)', async () => {
    // Park the chunk import so the capture provably queues before the SDK exists.
    chunkLoader.parkNext = true
    const cause = new Error('the root cause survives the replay')
    const outer = new Error('the outer error keeps its cause chain', { cause })
    facade.captureException(outer)
    await new Promise((resolve) => setTimeout(resolve, 10)) // the load attempt parks

    chunkLoader.release!()
    await facade.loadErrorReporting()
    await closeSdk()

    const events = eventsMentioning('the outer error keeps its cause chain')
    expect(events).toHaveLength(1)
    // The cause chain: LinkedErrors built the second value from
    // `hint.originalException` — the field `captureEvent` alone would drop.
    // The SDK's aggregate-errors prepends the causes, so the order is
    // [cause, outer] exactly as a post-load `captureException` produces.
    const values = exceptionValues(events[0]!)
    expect(values).toHaveLength(2)
    expect(values[0]).toContain('the root cause survives the replay')
    expect(values[1]).toContain('the outer error keeps its cause chain')
    // Exactly one print: the replay made no console output.
    expect(printSpy).toHaveBeenCalledTimes(0)
  })

  it('an explicitly captured error replayed through console.error delivers exactly ONE event', async () => {
    chunkLoader.parkNext = true
    // The error carries a cause: with the hint's `originalException` missing,
    // the replayed event loses the cause chain while the console capture keeps
    // it, so the two events' first exception values differ and even the SDK's
    // Dedupe integration cannot collapse them — exactly the double report this
    // fix prevents.
    const same = new Error('captured explicitly and then console.error-ed', { cause: new Error('the cause that makes the two events differ') })
    facade.captureException(same, { tags: { errorSource: 'agent' } })
    console.error(same) // queued as a console record; prints once here
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(printSpy).toHaveBeenCalledTimes(1)

    chunkLoader.release!()
    await facade.loadErrorReporting()
    await closeSdk()

    // Without `originalException` on the replay hint the dedupe never ran and
    // the console replay delivered a second event for the same Error.
    const events = eventsMentioning('captured explicitly and then console.error-ed')
    expect(events).toHaveLength(1)
    // The surviving event is the explicit capture's replay: it carries the hints.
    expect((events[0]!.tags as Record<string, string> | undefined)?.errorSource).toBe('agent')
    // And the replay did not print a second time.
    expect(printSpy).toHaveBeenCalledTimes(1)
  })

  it('a replayed queued capture arrives with its original capture time and the generic mechanism', async () => {
    chunkLoader.parkNext = true
    const queued = new Error('queued capture replayed through the real pipeline')
    const queuedAt = Date.now() / 1000
    facade.captureException(queued)
    await new Promise((resolve) => setTimeout(resolve, 10))

    chunkLoader.release!()
    await facade.loadErrorReporting()
    await closeSdk()

    const events = eventsMentioning('queued capture replayed through the real pipeline')
    expect(events).toHaveLength(1)
    // The pre-built event's default mechanism (eventFromUnknownInput) — the
    // SDK's pipeline accepted the replayed event.
    expect(firstMechanism(events[0]!).type).toBe('generic')
    // The ORIGINAL capture time, not the replay time: the replay path
    // pre-builds the event and stamps `event.timestamp` with the queued
    // record's time (sentry-lazy.ts). The park above held the replay at least
    // 10 ms behind the capture, so an event stamped at REPLAY time cannot fall
    // inside this window.
    expect(events[0]!.timestamp).toBeGreaterThanOrEqual(queuedAt)
    expect(events[0]!.timestamp).toBeLessThan(queuedAt + 0.005)
  })
})
