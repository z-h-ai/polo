/**
 * POO-420 A2 — the renderer Sentry SDK initialization, loaded OFF the first
 * screen. Everything here moved verbatim from `main.tsx` (same options, same
 * comments): only the import style changed — the two `@sentry/*` packages are
 * dynamic imports inside {@link initErrorReportingSdk}, so the SDK's ~1.8 MB
 * no longer sit in the first-screen static closure and its evaluation is no
 * longer part of the startup long task (card PERF2-A, rule 08).
 *
 * `initErrorReportingSdk` is called by the facade (`./error-reporting`) when
 * the shell is fully ready and idle, or as soon as anything wants to report.
 * On success it registers the SDK's capture back into the facade, which
 * replays what it queued before the load. A chunk-fetch failure retries once
 * under a fresh `?retry=` url through the repo's shared lazy-chunk helper
 * (`loadChunkWithFreshUrl`, POO-414) — Chromium caches a failed module fetch
 * in its module map for the document lifetime, so only an unseen url really
 * re-fetches.
 */
import { loadChunkWithFreshUrl, pickChunkExport } from '@polo-ai/ui'
import { redactDeep, redactDiagText } from '@polo-ai/shared/diagnostics/sanitize'
import { registerErrorReportingSdk } from './error-reporting'

type SentryRendererModule = typeof import('@sentry/electron/renderer')
type SentryReactModule = typeof import('@sentry/react')

// Known-harmless console messages that should NOT be sent to Sentry.
// These are dev-mode noise or expected warnings that aren't actionable.
const IGNORED_CONSOLE_PATTERNS = [
  // React StrictMode dev warnings about non-boolean DOM attributes
  'Received `true` for a non-boolean attribute',
  'Received `false` for a non-boolean attribute',
  // Duplicate Shiki theme registration (expected on HMR reload)
  'theme name already registered',
]

/**
 * Console levels whose calls become breadcrumbs (POO-227). The browser SDK's
 * `Breadcrumbs` integration takes every level and has no `levels` option in
 * this SDK version (`@sentry/browser` `integrations/breadcrumbs.js`), and
 * `@sentry/react` exports no `consoleIntegration` to swap in — so the filter
 * sits in `beforeBreadcrumb`, which the SDK calls for every breadcrumb with
 * the console handler's own hint (`{ input, level }`, `level` being the
 * console method). The main process applies the same list through its own
 * console integration (`main/error-reporting.ts`).
 */
const CONSOLE_BREADCRUMB_LEVELS: ReadonlyArray<string> = ['warn', 'error']

/**
 * Dynamically import both SDK packages (each with the fresh-url retry),
 * initialize with the dual-init pattern, and hand the SDK's capture back to
 * the facade. Resolves only when the client is actually up — the facade
 * replays its queue on this resolution.
 */
export async function initErrorReportingSdk(): Promise<void> {
  const [rendererModule, reactModule] = await Promise.all([
    loadChunkWithFreshUrl(() => import('@sentry/electron/renderer'))(),
    loadChunkWithFreshUrl(() => import('@sentry/react'))(),
  ])
  // Chunk namespaces may arrive as Rollup facades depending on the load path
  // (see `pickChunkExport`) — every export is resolved through it.
  const sentryInit = pickChunkExport(rendererModule, 'init') as SentryRendererModule['init']
  const captureConsoleIntegration = pickChunkExport(reactModule, 'captureConsoleIntegration') as SentryReactModule['captureConsoleIntegration']
  const reactInit = pickChunkExport(reactModule, 'init') as SentryReactModule['init']
  const captureException = pickChunkExport(rendererModule, 'captureException') as SentryRendererModule['captureException']

  // Initialize Sentry in the renderer process using the dual-init pattern.
  // Combines Electron IPC transport (sentryInit) with React error boundary support (sentryReactInit).
  // DSN and config are inherited from the main process init.
  //
  // captureConsoleIntegration promotes console.error calls into Sentry events,
  // giving Sentry the same rich context visible in DevTools without needing sourcemaps.
  //
  // NOTE: Source map upload is intentionally disabled — see main/index.ts for details.
  sentryInit(
    {
      integrations: [captureConsoleIntegration({ levels: ['error'] })],

      beforeBreadcrumb(breadcrumb, hint) {
        // POO-227: a console breadcrumb only for warnings and errors. The
        // log/info lines this renderer prints are chatter, and each used to
        // ride along with the next event although the settings copy promises
        // the report carries no conversation content.
        if (breadcrumb.category === 'console' && !CONSOLE_BREADCRUMB_LEVELS.includes(String((hint as { level?: unknown } | undefined)?.level))) {
          return null
        }
        return breadcrumb
      },

      beforeSend(event) {
        // Drop events matching known-harmless console patterns to avoid Sentry quota waste
        const message = event.message || event.exception?.values?.[0]?.value || ''
        if (IGNORED_CONSOLE_PATTERNS.some((pattern) => message.includes(pattern))) {
          return null
        }

        // POO-222 K4 (OBS-RPT-03): scrub free text with the diagnostic log's
        // redaction rules — exception and message text whole-line (they must
        // not be truncated), breadcrumb messages likewise. The main process's
        // transport is the final gate for these envelopes (they arrive over
        // IPC, past this beforeSend).
        if (event.message) event.message = redactDiagText(event.message)
        for (const exception of event.exception?.values ?? []) {
          if (exception.value) exception.value = redactDiagText(exception.value)
        }

        // POO-227 (P1): `extra` and the breadcrumb `data` are structured — a
        // `console.error('… token=… password=…')` lands here verbatim as its
        // `arguments` array, nested objects ride along in both. `redactDeep`
        // redacts every string at any depth and replaces a field whose key
        // names a credential, whatever its value (POO-227). The main process
        // re-captures these events through its own beforeSend, which scrubs the
        // same fields again; this pass is what keeps the text from crossing the
        // IPC at all.
        if (event.extra) event.extra = redactDeep(event.extra)
        if (event.breadcrumbs) {
          for (const breadcrumb of event.breadcrumbs) {
            if (breadcrumb.message) breadcrumb.message = redactDiagText(breadcrumb.message)
            if (breadcrumb.data) breadcrumb.data = redactDeep(breadcrumb.data)
          }
        }

        return event
      },
    },
    reactInit,
  )

  // The client is up: the facade may hand captures straight to the SDK and
  // replay whatever it queued while this chunk was loading.
  registerErrorReportingSdk((error, hints) => captureException(error, hints))
}
