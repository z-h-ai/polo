/**
 * POO-420 A2 — the renderer's error-reporting facade, independent of the
 * Sentry SDK.
 *
 * The SDK used to initialize at `main.tsx` module scope, which put ~125 KB of
 * `@sentry/*` into the first-screen static closure (about 1.9% of it) and made
 * its evaluation part of the startup long task. It now loads LAZILY
 * (`./sentry-lazy`, dynamic import) on the first idle callback after the app
 * is fully ready — or immediately, if anything wants to report before that.
 *
 * Until the SDK is there, this module owns capturing:
 * - explicit `captureException` calls queue;
 * - `window` `error` events (script errors only — resource-load failures do
 *   not bubble to a window listener and are skipped by their event type) and
 *   `unhandledrejection` queue with the mechanism type strings the SDK's own
 *   global handlers use (`auto.browser.global_handlers.onerror` /
 *   `auto.browser.global_handlers.onunhandledrejection`, `handled: false`);
 * - `console.error` calls queue (the console.error the facade wraps at hook
 *   time still prints — the console keeps working exactly as before);
 * - the first queued capture of ANY kind triggers the load at once;
 * - once the SDK reports itself ready (rule 08: `./sentry-lazy` registers its
 *   capture back here), the queue replays ONCE, in capture order: exceptions
 *   through the SDK's capture pipeline with their original capture time
 *   (replayed exceptions are pre-built with `eventFromException` so
 *   `event.timestamp` can carry the queued capture moment — POO-420 round 2
 *   A3), React boundary captures through the SDK's own `captureReactException`
 *   (round 2 A1), console calls through the SDK-wrapped `console.error` so the
 *   console integration and the whole `beforeSend` pipeline (including the
 *   ignored patterns) treat them exactly like a call made after the load —
 *   only the replayed console call itself is kept from printing a second time
 *   (a one-shot flag, so a `console.error` firing inside some other replayed
 *   capture still prints).
 *
 * The queue is bounded with SEPARATE caps for exception records and console
 * records (round 2 A2): a burst of console lines can no longer evict the
 * uncaught exceptions — usually the root cause. Records a cap evicts are
 * counted, and the counts ride on one diagnostic event at the next successful
 * load, so "dropped" is observable instead of silent. A permanently-failing
 * SDK load retries under a growing backoff (round 2 B4): the queue stays, one
 * diagnostic line is logged per attempt (never rethrown — the app must not
 * notice), and a failed attempt resets the cached promise, so a later trigger
 * really retries once the backoff has passed (rule 10; the same precedent as
 * `preloadPinyinMatcher`, POO-414 R5).
 *
 * The "发送错误报告" toggle gates this QUEUE (round 2 A4) — it does not gate
 * sends by itself: while the persisted toggle is OFF nothing queues and
 * nothing starts the SDK load, and turning the toggle off clears whatever was
 * already queued (the settings page syncs the change), so off-window captures
 * never leave (OBS-RPT-02). Once the SDK is up, captures go straight to it —
 * the toggle then has no say here, and the main process's transport gate
 * (`apps/electron/src/main/error-reporting.ts`: `shouldSend`/`shouldStore`/
 * `beforeSend`) is the final gate every envelope must pass.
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
  /** The SDK's `Mechanism.data` shape (string/boolean values only) — used by
   * the `onerror` path to keep a synthetic error's `filename:lineno:colno`
   * (round 2 B4). */
  data?: Record<string, string | boolean>
}

/**
 * Round 2 A1 — the mechanism `@sentry/react`'s ErrorBoundary reports with
 * when a fallback is shown (`errorboundary.js`: `handled = !!props.fallback`,
 * type `auto.function.react.error_boundary`). The root boundary reports the
 * same values, and `./sentry-lazy` routes captures carrying this type through
 * the SDK's own `captureReactException`, which synthesizes the
 * `React ErrorBoundary <name>` cause error the real boundary produces.
 */
export const REACT_ERROR_BOUNDARY_MECHANISM_TYPE = 'auto.function.react.error_boundary'

/** The ready-made mechanism the boundaries hand to {@link captureException}. */
export function reactErrorBoundaryMechanism(): ErrorReportingMechanism {
  return { handled: true, type: REACT_ERROR_BOUNDARY_MECHANISM_TYPE }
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
  /** Original capture time in seconds (queued replays); the replay path in
   * `./sentry-lazy` pre-builds the event with `eventFromException` so this
   * lands in `event.timestamp` — the field `prepareEvent` actually reads. */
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

/**
 * Rule 06 / round 2 A2: the pre-load queue is bounded with SEPARATE caps per
 * record kind — exception records can only give way to newer exception
 * records, console records to newer console records, so a console burst can
 * never evict an uncaught exception (usually the root cause).
 */
const EXCEPTION_QUEUE_CAP = 20
const CONSOLE_QUEUE_CAP = 20

const queue: QueuedCapture[] = []
/** How many records each cap has evicted so far (reported once, at the first
 * successful load — round 2 A2). */
let droppedExceptionCount = 0
let droppedConsoleCount = 0

let sdkCapture: SdkCapture | null = null
let loadPromise: Promise<void> | null = null
let hooksInstalled = false
let queueReplayed = false
/**
 * Round 2 B4: a ONE-SHOT print suppression for the replayed console calls.
 * The old module-wide flag also swallowed unrelated `console.error` calls
 * that happened to run while the replay loop was on the stack; this one is
 * consumed by the very next wrapper invocation, so only the replayed call
 * itself stays silent.
 */
let suppressNextConsoleErrorPrint = false

/**
 * POO-420 item B — the capture hints remembered PER ERROR OBJECT.
 *
 * React logs a boundary-caught error through `console.error` BEFORE it calls
 * the boundary's `componentDidCatch` (react-dom production,
 * `initializeClassErrorUpdate`: `logCaughtError(...)` runs first). With
 * `captureConsoleIntegration({ levels: ['error'] })` active, that
 * `console.error` is captured by the SDK first and marks the error object
 * "already caught", so the boundary's own tagged capture right afterwards is
 * dropped as a duplicate. `./sentry-lazy`'s `beforeSend` rescues the hints:
 * its merge branch waits one macrotask (by then `componentDidCatch` has run
 * synchronously) and reads the hints recorded here off the error object. Both
 * capture paths funnel through {@link captureException}'s top — the live path
 * directly, the replay path because the hints were recorded when the record
 * was queued — so the merge sees them either way.
 */
let hintsByError = new WeakMap<object, ErrorReportingHints>()

/** Whether {@link captureException} should remember `hints` for this error. */
function isRememberableError(error: unknown): error is object {
  return error !== null && typeof error === 'object'
}

/**
 * The hints {@link captureException} remembered for `error`, if any. Read by
 * `./sentry-lazy`'s `beforeSend` merge branch (POO-420 item B).
 */
export function errorReportingHintsFor(error: unknown): ErrorReportingHints | undefined {
  return isRememberableError(error) ? hintsByError.get(error) : undefined
}

/**
 * Round 2 A4 — the persisted "发送错误报告" toggle, as the facade sees it.
 * Unknown until the first read resolves; while unknown, captures queue (fail
 * open — the main process's transport gate still applies). Once known OFF,
 * nothing queues and nothing starts the SDK load; a transition to OFF clears
 * whatever had already queued.
 */
let reportingToggleKnown = false
let reportingToggleEnabled = true

/**
 * Capture time in seconds — the unit the SDK's event timestamps use.
 */
function nowSeconds(): number {
  return Date.now() / 1000
}

/** Whether a pre-SDK capture may queue right now (round 2 A4). */
function queueingAllowed(): boolean {
  return !(reportingToggleKnown && !reportingToggleEnabled)
}

/** Count one record the caps evicted (kind-aware, round 2 A2). */
function countDropped(record: QueuedCapture): void {
  if (record.kind === 'exception') droppedExceptionCount += 1
  else droppedConsoleCount += 1
}

function enqueue(record: QueuedCapture): void {
  queue.push(record)
  const cap = record.kind === 'exception' ? EXCEPTION_QUEUE_CAP : CONSOLE_QUEUE_CAP
  const sameKind = queue.filter((queued) => queued.kind === record.kind)
  if (sameKind.length > cap) {
    // The OLDEST record of the SAME kind gives way; the other kind's records
    // are untouched (round 2 A2).
    const at = queue.indexOf(sameKind[0]!)
    queue.splice(at, 1)
    countDropped(record)
  }
}

/**
 * Round 2 A4 — discard everything queued before the SDK loaded. The settings
 * page's toggle-off path calls this (through {@link syncErrorReportingToggle})
 * so reports captured while reporting was on can never leave after the user
 * turned reporting off.
 */
export function clearQueuedEarlyErrorReports(): void {
  queue.length = 0
  // C3: the counts exist to report CAPACITY evictions of records that still
  // replay at the load. With the queue purged by the toggle nothing here
  // replays, so counting the earlier evictions would misreport the
  // toggle-discarded records as capacity evictions — drop the counts with
  // the records they describe.
  droppedExceptionCount = 0
  droppedConsoleCount = 0
  // C2: nothing is queued any more, so the pending backoff retry timer has
  // nothing to retry — cancel it. A capture while reporting is off does not
  // re-arm it (nothing queues, and the timer is only armed for a queue).
  cancelBackoffRetryTimer()
}

/**
 * Round 2 A4 — sync the persisted toggle state into the facade. Called with
 * the boot-time persisted value (from `installEarlyErrorHooks`) and on every
 * settings-page change. Turning reporting OFF also drops the queued reports:
 * after the toggle nothing queued here may ever be sent.
 */
export function syncErrorReportingToggle(enabled: boolean): void {
  reportingToggleKnown = true
  reportingToggleEnabled = enabled
  if (!enabled) clearQueuedEarlyErrorReports()
}

/** Read the persisted toggle once at hook time; best-effort, fail open. */
async function readPersistedErrorReportingToggle(): Promise<void> {
  try {
    const api = (window as unknown as { electronAPI?: { getErrorReportingEnabled?: () => Promise<boolean> } }).electronAPI
    const enabled = await api?.getErrorReportingEnabled?.()
    if (typeof enabled === 'boolean') syncErrorReportingToggle(enabled)
  } catch {
    // Unknown state — keep queueing; the main process's transport gate still
    // applies to everything this renderer sends.
  }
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
 * SDK. The toggle only gates the QUEUE (round 2 A4): while it is off nothing
 * queues here — a capture made while the SDK is up goes to it regardless, and
 * the main process's transport gate is what keeps it from being sent. The
 * hints are remembered per error object FIRST, whatever happens after
 * (POO-420 item B — `./sentry-lazy`'s `beforeSend` merge reads them even when
 * this capture itself is deduped). Never throws.
 */
export function captureException(error: unknown, hints?: ErrorReportingHints): void {
  try {
    if (isRememberableError(error)) hintsByError.set(error, hints ?? {})
    if (sdkCapture) {
      sdkCapture(error, toSdkHints(hints, undefined))
      return
    }
    if (!queueingAllowed()) return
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
  // The mechanism type string the SDK's own global handlers use
  // (`@sentry/browser` `integrations/globalhandlers.js`).
  if (event.error) {
    captureException(event.error, {
      mechanism: { handled: false, type: 'auto.browser.global_handlers.onerror' },
    })
    return
  }
  // Round 2 B4: without `event.error`, the synthesized Error must not lose
  // the script location — it rides in `Mechanism.data`, where the SDK keeps
  // such mechanism facts.
  const location: Record<string, string | boolean> = {}
  if (event.filename) location.filename = event.filename
  if (typeof event.lineno === 'number') location.lineno = String(event.lineno)
  if (typeof event.colno === 'number') location.colno = String(event.colno)
  const synthetic = new Error(event.message || 'Uncaught script error')
  // C1: the SDK's own `onerror` handler pins the FIRST stack frame of such a
  // cross-origin event ("Script error.") to the real script location
  // (`_enhanceEventWithInitialFrame`, globalhandlers.js) — every such error
  // would otherwise share this facade's own stack and merge into one issue
  // in reporting. The synthetic stack carries exactly that single frame,
  // which the SDK's stack parser reads into the event's frames.
  synthetic.stack = [
    `Error: ${synthetic.message}`,
    `    at ? (${event.filename || window.location.href}:${event.lineno ?? 0}:${event.colno ?? 0})`,
  ].join('\n')
  captureException(synthetic, {
    mechanism: { handled: false, type: 'auto.browser.global_handlers.onerror', data: location },
  })
}

function onUnhandledRejection(event: PromiseRejectionEvent): void {
  // The SDK's own global handlers own rejections after the load.
  if (sdkCapture) return
  captureException(event.reason, {
    mechanism: { handled: false, type: 'auto.browser.global_handlers.onunhandledrejection' },
  })
}

/** The `console.error` present at hook time — the facade wrapper stays in the
 * print chain even after the SDK wraps on top of it (the SDK's closure keeps
 * calling this wrapper), so it must keep printing and stop recording once the
 * SDK is capturing. */
let originalConsoleError: ((...args: unknown[]) => void) | null = null

function patchConsoleError(): void {
  if (originalConsoleError) return
  const original = console.error.bind(console)
  try {
    console.error = (...args: unknown[]) => {
      if (!sdkCapture) recordConsoleError(args)
      if (suppressNextConsoleErrorPrint) {
        suppressNextConsoleErrorPrint = false
      } else {
        original.apply(console, args)
      }
    }
  } catch {
    // Round 2 B4: a read-only `console.error` (hardened environment) must not
    // break startup — the console simply keeps its original behavior and the
    // facade stays out of the print chain.
    return
  }
  originalConsoleError = original
}

function recordConsoleError(args: unknown[]): void {
  if (!queueingAllowed()) return
  // The args ARRAY is fresh per call (rest parameter); its ELEMENTS stay by
  // reference on purpose — the SDK's own console integration records
  // `hint.input` by reference too, so a pre-load replay reports the same
  // mutated objects a post-load capture would (round 2 B4 evaluation).
  enqueue({ kind: 'console-error', args })
  triggerLoad()
}

/**
 * Install the pre-load capture paths: the `window` `error` /
 * `unhandledrejection` listeners and the temporary `console.error` wrapper,
 * plus the one-time read of the persisted reporting toggle (round 2 A4).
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
  void readPersistedErrorReportingToggle()
}

/**
 * Round 2 B4 — the backoff between load attempts after a failure. Each failed
 * attempt fires up to two failed requests and one diagnostic line; without a
 * backoff, every queued capture during a permanent chunk failure re-fires
 * them. 5 s doubling to 60 s.
 */
const LOAD_RETRY_BACKOFF_BASE_MS = 5_000
const LOAD_RETRY_BACKOFF_MAX_MS = 60_000
let loadFailures = 0
let nextLoadAllowedAt = 0
/**
 * C2 — the ONE retry timer armed while the backoff window is open with a
 * non-empty queue. Without it a capture arriving mid-window would only
 * re-arm the load at the NEXT capture (or never, if it was the last one);
 * with it the load is retried exactly once, at the end of the window. A
 * failed attempt arms the next timer for its own (doubled) window.
 */
let backoffRetryTimer: ReturnType<typeof setTimeout> | null = null

/** Cancel the pending backoff retry timer (toggle-off purge, SDK register, test reset). */
function cancelBackoffRetryTimer(): void {
  if (backoffRetryTimer !== null) {
    clearTimeout(backoffRetryTimer)
    backoffRetryTimer = null
  }
}

/**
 * Arm the retry timer for the end of the current backoff window — exactly
 * one, however many declined loads fire while it is pending. The callback
 * goes through {@link loadErrorReporting}, so a window that meanwhile moved
 * (another failure) simply declines again and re-arms for the new end.
 */
function scheduleBackoffRetry(): void {
  if (backoffRetryTimer !== null) return
  backoffRetryTimer = setTimeout(() => {
    backoffRetryTimer = null
    void loadErrorReporting()
  }, Math.max(nextLoadAllowedAt - Date.now(), 0))
  // Test processes and app shutdown must not be held open by the retry.
  backoffRetryTimer.unref?.()
}

function loadRetryBackoffMs(): number {
  const delay = LOAD_RETRY_BACKOFF_BASE_MS * 2 ** Math.min(Math.max(loadFailures - 1, 0), 4)
  return Math.min(delay, LOAD_RETRY_BACKOFF_MAX_MS)
}

/**
 * Load and initialize the SDK (`./sentry-lazy`). Idempotent: concurrent
 * callers share one promise. Resolves (never rejects) even when the load
 * failed — the queue stays and the next trigger after the backoff retries
 * (rule 10). While the backoff window is open this resolves without starting
 * a new attempt (round 2 B4); with a non-empty queue it also arms the one
 * retry timer for the end of the window (C2).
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
  if (loadPromise) return loadPromise
  if (Date.now() < nextLoadAllowedAt) {
    // C2: a declined attempt must not stall the queue until the NEXT capture
    // — with records waiting, the load is retried once at the end of the
    // window instead.
    if (queue.length > 0) scheduleBackoffRetry()
    return Promise.resolve()
  }
  loadPromise = loadChunkWithFreshUrl(() => import('./sentry-lazy'))()
    .then((module) => (pickChunkExport(module, 'initErrorReportingSdk') as () => Promise<void>)())
    .catch((error: unknown) => {
      // One diagnostic line per failed attempt; the queue stays in memory.
      console.warn('[error-reporting] the Sentry chunk failed to load; captures stay queued:', error)
      // A failed attempt must not cache itself — a later trigger (or idle
      // load) retries after the backoff, exactly like `preloadPinyinMatcher`.
      loadFailures += 1
      nextLoadAllowedAt = Date.now() + loadRetryBackoffMs()
      loadPromise = null
      // C2: the queue survives the failure, so the retry timer arms for the
      // new window — the records do not wait for a capture that may never come.
      if (queue.length > 0) scheduleBackoffRetry()
    })
  return loadPromise
}

/**
 * The load path's completion hook: `./sentry-lazy` calls this once the SDK is
 * initialized, handing over its `captureException`. Replays the queue once,
 * in capture order (rule 07). The console entries go through the CURRENT
 * `console.error` — the SDK's wrapper, which sits on top of the facade's —
 * with only that call's printing suppressed, so the console integration and
 * the whole `beforeSend` pipeline treat them exactly like post-load calls.
 *
 * With the persisted toggle OFF at this moment the queue is discarded instead
 * of replayed (round 2 A4): nothing captured while reporting was on may leave
 * after the user turned reporting off. Capacity-evicted records are reported
 * once, as one diagnostic event after the replay (round 2 A2).
 */
export function registerErrorReportingSdk(capture: SdkCapture): void {
  if (queueReplayed) return
  queueReplayed = true
  // C2: the SDK is up — a pending backoff retry has nothing left to load.
  cancelBackoffRetryTimer()
  sdkCapture = capture
  const pending = queue.splice(0, queue.length)
  const droppedExceptions = droppedExceptionCount
  const droppedConsoleRecords = droppedConsoleCount
  droppedExceptionCount = 0
  droppedConsoleCount = 0
  if (!queueingAllowed()) return // the queue was discarded with the toggle
  try {
    for (const record of pending) {
      try {
        if (record.kind === 'exception') {
          sdkCapture(record.error, toSdkHints(record.hints, record.timestamp))
        } else {
          // The SDK-wrapped console.error — it captures through the console
          // integration and prints through the facade's wrapper, whose
          // one-shot suppression keeps exactly this call silent.
          suppressNextConsoleErrorPrint = true
          console.error(...record.args)
        }
      } catch {
        // One bad record must not stop the rest of the replay.
        suppressNextConsoleErrorPrint = false
      }
    }
    if (droppedExceptions > 0 || droppedConsoleRecords > 0) {
      // Round 2 A2: the eviction counts surface as one diagnostic event
      // after the replay, so a queue that overflowed before the load is
      // observable in reporting instead of silently lossy.
      captureException(
        new Error('[error-reporting] the pre-SDK capture queue overflowed; oldest records were dropped'),
        {
          extra: { droppedExceptions, droppedConsoleRecords },
          tags: { errorSource: 'error-reporting-queue' },
        },
      )
    }
  } finally {
    suppressNextConsoleErrorPrint = false
  }
}

/**
 * Test isolation only: clears the queue, the registered SDK, the load memo,
 * the backoff state, the replay-once flag, the toggle gate and the early
 * hooks between test cases (the same precedent as
 * `__resetChunkRetryMemoForTests`).
 */
export function __resetErrorReportingForTests(): void {
  queue.length = 0
  droppedExceptionCount = 0
  droppedConsoleCount = 0
  cancelBackoffRetryTimer()
  hintsByError = new WeakMap()
  sdkCapture = null
  loadPromise = null
  loadFailures = 0
  nextLoadAllowedAt = 0
  queueReplayed = false
  suppressNextConsoleErrorPrint = false
  reportingToggleKnown = false
  reportingToggleEnabled = true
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

/**
 * Test hook only (round 2 B4): pins when the next load attempt may start, so
 * the backoff window is testable without real 5 s waits. Passing a past
 * timestamp allows an immediate retry.
 */
export function __setNextLoadAllowedAtForTests(timestamp: number): void {
  nextLoadAllowedAt = timestamp
}
