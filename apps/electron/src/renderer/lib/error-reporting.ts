/**
 * POO-420 A2 — the renderer's error-reporting facade, independent of the
 * Sentry SDK.
 *
 * The SDK used to initialize at `main.tsx` module scope, which put ~1.8 MB of
 * `@sentry/*` into the first-screen static closure (28% of it) and made its
 * evaluation part of the startup long task. It now loads LAZILY
 * (`./sentry-lazy`, dynamic import) on the first idle callback after the app
 * is fully ready — or immediately, if anything wants to report before that.
 *
 * Until the SDK is there, this module owns capturing — the guarantee being
 * that nothing captured before the load is ever dropped (rule 06/07):
 * - explicit `captureException` calls queue;
 * - `window` `error` events (script errors only — resource-load failures do
 *   not bubble to a window listener and are skipped by their event type) and
 *   `unhandledrejection` queue with the mechanisms the SDK's own global
 *   handlers would have used (`onerror` / `onunhandledrejection`,
 *   `handled: false`);
 * - `console.error` calls queue (the console.error the facade wraps at hook
 *   time still prints — the console keeps working exactly as before);
 * - the first queued capture of ANY kind triggers the load at once;
 * - once the SDK reports itself ready (rule 08: `./sentry-lazy` registers its
 *   capture back here), the queue replays ONCE, in capture order: exceptions
 *   through the SDK's `captureException` with their original capture time,
 *   console calls through the SDK-wrapped `console.error` so the console
 *   integration and the whole `beforeSend` pipeline (including the ignored
 *   patterns) treat them exactly like a call made after the load — the
 *   suppression flag below keeps the replay from printing a second time.
 *
 * The cap keeps a permanently-failing SDK load from growing the queue without
 * bound (rule 10: on failure the queue stays, one diagnostic line is logged,
 * the failure is never rethrown — the app must not notice). A failed load
 * resets the cached promise, so a later trigger really retries, the same
 * precedent as `preloadPinyinMatcher` (POO-414 R5).
 *
 * Known trade-off (card A2, 已知取舍): captures replayed after the load carry
 * no breadcrumbs from before it — clicks, navigation, earlier console lines.
 * Events captured after the load are unaffected.
 */
import { loadChunkWithFreshUrl, pickChunkExport } from '@polo-ai/ui'

/** Hints accepted by {@link captureException} — a superset of what the two
 * explicit call sites pass today (`tags` / `extra`, unchanged) plus the
 * mechanism / React component stack the boundaries hand over. */
export interface ErrorReportingHints {
  tags?: Record<string, string>
  extra?: Record<string, unknown>
  /** React's `info.componentStack`; sent as the SDK's `react` context, the
   * same place `@sentry/react`'s ErrorBoundary puts it. */
  componentStack?: string | null
  /** Override of the capture mechanism (uncaught handlers, error boundaries). */
  mechanism?: ErrorReportingMechanism
}

export interface ErrorReportingMechanism {
  handled?: boolean
  type?: string
  /** The SDK's `Mechanism.data` shape (string/boolean values only). */
  data?: Record<string, string | boolean>
}

/**
 * The hints shape handed to the SDK capture: `mechanism`/`timestamp` must be
 * EventHint fields, while `tags`/`extra`/`contexts` only apply as a capture
 * context — mixing them flat would make the SDK read the whole object as a
 * CaptureContext (it checks the keys `tags`/`extra`/…) and silently DROP the
 * mechanism. This module therefore always separates the two.
 */
export interface SdkCaptureHints {
  mechanism?: ErrorReportingMechanism
  /** Original capture time in seconds (queued replays); the SDK version in
   * use stamps its own time when it does not honor this — passing it keeps
   * the intent on the record. */
  timestamp?: number
  captureContext?: {
    tags?: Record<string, string>
    extra?: Record<string, unknown>
    /** The SDK's `Contexts` shape (named context → its fields). */
    contexts?: Record<string, Record<string, unknown>>
  }
}

/** The SDK-side capture this facade delegates to once the SDK is ready. */
export type SdkCapture = (error: unknown, hints: SdkCaptureHints) => unknown

/** One queued pre-load capture, in capture order. */
type QueuedCapture =
  | { kind: 'exception'; error: unknown; hints: ErrorReportingHints | undefined; timestamp: number }
  | { kind: 'console-error'; args: unknown[] }

/** Rule 06: the pre-load queue is bounded — the oldest captures give way. */
const QUEUE_CAP = 20

const queue: QueuedCapture[] = []
let sdkCapture: SdkCapture | null = null
let loadPromise: Promise<void> | null = null
let hooksInstalled = false
let queueReplayed = false
/** True only inside the replay, so the replayed `console.error` calls do not
 * print a second time (the SDK wrapper prints through this module's wrapper —
 * see `instrumentConsole`'s `originalConsoleMethods` chain). */
let suppressConsolePrinting = false

/** Capture time in seconds — the unit the SDK's event timestamps use. */
function nowSeconds(): number {
  return Date.now() / 1000
}

function enqueue(record: QueuedCapture): void {
  queue.push(record)
  if (queue.length > QUEUE_CAP) queue.shift()
}

/** Any queued capture starts the load immediately (rule 05). */
function triggerLoad(): void {
  void loadErrorReporting()
}

/**
 * Convert facade hints into the SDK's EventHint shape, separating the
 * mechanism from the capture context (see the type comment for why).
 */
function toSdkHints(hints: ErrorReportingHints | undefined, timestamp: number | undefined): SdkCaptureHints {
  const sdk: SdkCaptureHints = {}
  if (hints?.mechanism) sdk.mechanism = hints.mechanism
  if (timestamp !== undefined) sdk.timestamp = timestamp
  const captureContext: NonNullable<SdkCaptureHints['captureContext']> = {}
  if (hints?.tags) captureContext.tags = hints.tags
  if (hints?.extra) captureContext.extra = hints.extra
  if (hints?.componentStack) captureContext.contexts = { react: { componentStack: hints.componentStack } }
  if (captureContext.tags || captureContext.extra || captureContext.contexts) sdk.captureContext = captureContext
  return sdk
}

/**
 * Report an exception. Before the SDK is loaded the call queues (with its
 * capture time) and triggers the load; afterwards it goes straight to the
 * SDK. Never throws.
 */
export function captureException(error: unknown, hints?: ErrorReportingHints): void {
  try {
    if (sdkCapture) {
      sdkCapture(error, toSdkHints(hints, undefined))
      return
    }
    enqueue({ kind: 'exception', error, hints, timestamp: nowSeconds() })
    triggerLoad()
  } catch {
    // Reporting must never break the caller.
  }
}

function onErrorEvent(event: Event): void {
  // Script errors only. Resource-load failures dispatch plain `Event`s that
  // do not bubble, and the SDK's own global handlers own them after the load.
  if (!(event instanceof ErrorEvent)) return
  if (sdkCapture) return
  captureException(
    event.error ?? new Error(event.message || 'Uncaught script error'),
    { mechanism: { handled: false, type: 'onerror' } },
  )
}

function onUnhandledRejection(event: PromiseRejectionEvent): void {
  // The SDK's own global handlers own rejections after the load.
  if (sdkCapture) return
  captureException(event.reason, { mechanism: { handled: false, type: 'onunhandledrejection' } })
}

/** The `console.error` present at hook time — the facade wrapper stays in the
 * print chain even after the SDK wraps on top of it (the SDK's closure keeps
 * calling this wrapper), so it must keep printing and stop recording once the
 * SDK is capturing. */
let originalConsoleError: ((...args: unknown[]) => void) | null = null

function patchConsoleError(): void {
  if (originalConsoleError) return
  originalConsoleError = console.error.bind(console)
  console.error = (...args: unknown[]) => {
    if (!sdkCapture) recordConsoleError(args)
    if (!suppressConsolePrinting) originalConsoleError?.apply(console, args)
  }
}

function recordConsoleError(args: unknown[]): void {
  enqueue({ kind: 'console-error', args })
  triggerLoad()
}

/**
 * Install the pre-load capture paths: the `window` `error` /
 * `unhandledrejection` listeners and the temporary `console.error` wrapper.
 * Called once from `main.tsx` before the first render; idempotent. The
 * listeners stay installed for the process lifetime — once the SDK is
 * capturing they deliberately yield to it (its global handlers and console
 * integration produce the same events this module queued before the load),
 * so no capture is ever double-reported.
 */
export function installEarlyErrorHooks(): void {
  if (hooksInstalled) return
  hooksInstalled = true
  // POO-420 review item 3: the SDK used to raise `Error.stackTraceLimit` to 50
  // (its `setupOnce`) at `main.tsx` module scope, so every capture had deep
  // stacks. With the SDK now lazy, captures made before its load would carry
  // only V8's default 10 frames — raise it here, at hook time, so early
  // captures keep the same stack depth the in-process SDK produced.
  Error.stackTraceLimit = Math.max(Error.stackTraceLimit, 50)
  window.addEventListener('error', onErrorEvent)
  window.addEventListener('unhandledrejection', onUnhandledRejection)
  patchConsoleError()
}

/**
 * Load and initialize the SDK (`./sentry-lazy`). Idempotent: concurrent
 * callers share one promise. Resolves (never rejects) even when the load
 * failed — the queue stays and the next trigger retries (rule 10).
 *
 * The OUTER chunk (`sentry-lazy-*.js`) is loaded through
 * `loadChunkWithFreshUrl` too — POO-420 review item 1: a bare
 * `import('./sentry-lazy')` cannot recover within the page lifetime once its
 * fetch has failed, because Chromium caches a FAILED module fetch by url in
 * its module map (only an unseen `?retry=` url really re-fetches — see
 * `LazyBoundary`). The fresh-url fallback imports the chunk's RAW namespace,
 * which on this chunk may arrive as a Rollup facade (`{ a: { … } }`), so the
 * init function is resolved through `pickChunkExport`. Both helpers are
 * already part of the first-screen closure (same bundle unit as the rest of
 * `@polo-ai/ui` the entry already carries), so the budget is unchanged.
 */
export function loadErrorReporting(): Promise<void> {
  loadPromise ??= loadChunkWithFreshUrl(() => import('./sentry-lazy'))()
    .then((module) => (pickChunkExport(module, 'initErrorReportingSdk') as () => Promise<void>)())
    .catch((error: unknown) => {
      // One diagnostic line per failed attempt; the queue stays in memory.
      console.warn('[error-reporting] the Sentry chunk failed to load; captures stay queued:', error)
      // A failed attempt must not cache itself — a later trigger (or idle
      // load) retries, exactly like `preloadPinyinMatcher`.
      loadPromise = null
    })
  return loadPromise
}

/**
 * The load path's completion hook: `./sentry-lazy` calls this once the SDK is
 * initialized, handing over its `captureException`. Replays the queue once,
 * in capture order (rule 07). The console entries go through the CURRENT
 * `console.error` — the SDK's wrapper, which sits on top of the facade's —
 * with printing suppressed, so the console integration and the whole
 * `beforeSend` pipeline treat them exactly like post-load calls.
 */
export function registerErrorReportingSdk(capture: SdkCapture): void {
  if (queueReplayed) return
  queueReplayed = true
  sdkCapture = capture
  const pending = queue.splice(0, queue.length)
  suppressConsolePrinting = true
  try {
    for (const record of pending) {
      try {
        if (record.kind === 'exception') {
          sdkCapture(record.error, toSdkHints(record.hints, record.timestamp))
        } else {
          // The SDK-wrapped console.error — it captures through the console
          // integration and prints through the facade's wrapper, which
          // suppresses while the replay runs.
          console.error(...record.args)
        }
      } catch {
        // One bad record must not stop the rest of the replay.
      }
    }
  } finally {
    suppressConsolePrinting = false
  }
}

/**
 * Test isolation only: clears the queue, the registered SDK, the load memo,
 * the replay-once flag and the early hooks between test cases (the same
 * precedent as `__resetChunkRetryMemoForTests`).
 */
export function __resetErrorReportingForTests(): void {
  queue.length = 0
  sdkCapture = null
  loadPromise = null
  queueReplayed = false
  suppressConsolePrinting = false
  if (hooksInstalled) {
    hooksInstalled = false
    window.removeEventListener('error', onErrorEvent)
    window.removeEventListener('unhandledrejection', onUnhandledRejection)
  }
  if (originalConsoleError) {
    console.error = originalConsoleError
    originalConsoleError = null
  }
}
