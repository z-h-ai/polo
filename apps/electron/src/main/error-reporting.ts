/**
 * POO-222 K4 (OBS-RPT-01..05): automatic error reporting.
 *
 * The ingest endpoint (Alibaba Cloud RUM, Sentry Envelope protocol) is baked
 * in at build time via the SENTRY_ELECTRON_INGEST_URL define. Without it
 * nothing here initializes — no Sentry client, no transport, zero network.
 *
 * Safety model:
 * - Sessions, screenshots and local variables are explicitly off; the
 *   MainProcessSession integration is filtered out (this SDK version has no
 *   autoSessionTracking option) and so is SentryMinidump, which would start the
 *   native crash reporter and upload dumps — the spec rules them out.
 * - Event text (exception messages, event message, request URLs, breadcrumb
 *   messages) goes through `redactDiagText` — the same rules as the diagnostic
 *   log (OBS-LOG-03): credentials, codes, phone numbers and query strings do
 *   not leave the machine. The structured fields (`extra` and breadcrumb
 *   `data`, where a `console.error('… token=…')` lands as its `arguments`
 *   array) go through `redactDeep` (POO-227): every string at any depth, and
 *   a whole-value replacement for a key that names a credential.
 * - The "发送错误报告" settings toggle (default on, persisted in config) gates
 *   at the transport: `beforeSend` drops events captured in this process — the
 *   renderer's events included, which the SDK re-captures here after IPC —
 *   and the transport's shouldSend/shouldStore refuse (and drain) everything
 *   queued, the envelope kinds that bypass beforeSend included. Toggling off
 *   also purges the offline queue directory, so already-queued envelopes are
 *   never sent.
 * - Business failures (login failures, credential check failures, post-login
 *   sync failures) and the abnormal-exit signal are forwarded from the
 *   diagnostic event stream via `onDiagEvent` as tagged events — they are
 *   never re-derived and carry no message content.
 * - The account tag is a SHA-256 of the signed-in account's user ID (a random
 *   UUID) — never the phone number or username, nothing reversible. It
 *   follows the session, not only the explicit sign-out (POO-227): the
 *   `admin_session_ended` record — written wherever the tokens are deleted —
 *   clears it, and the two login-failure events never carry it at all (see
 *   `UNATTRIBUTED_AUTH_STAGES`), so a refused attempt is never attributed to
 *   the account still stored. The value lives here and is put on each event
 *   in `beforeSend` (see `accountHash` for why it is not a scope tag).
 * - Console breadcrumbs keep warnings and errors only (POO-227): a
 *   `console.log`/`info` line is chatter, and it rode along with every later
 *   event although the copy promises "no conversation content".
 *
 * Everything here is best-effort: a reporting failure must not affect any
 * feature.
 */
import { createHash } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import * as Sentry from '@sentry/electron/main'
import { loadConfigDefaults, loadStoredConfigReadonly } from '@polo-ai/shared/config/storage'
// POO-343 review (P3): the sink only runs in a packaged build — the same
// signal the logger module resolves for debug mode (`./logger` imports no
// module of this file, so there is no cycle).
import { isDebugMode } from './logger'
import {
  clearTimingQueue,
  initTimingSink,
  onDiagEvent,
  writeDiagEvent,
  type DiagLogRecord,
} from '@polo-ai/shared/diagnostics'
import { redactDeep, redactDiagText } from '@polo-ai/shared/diagnostics/sanitize'
// POO-343: the polo-admin mirror of already-scrubbed events; the sink itself
// never imports this module (the toggle gate is injected), so there is no cycle.
import {
  clearErrorEventSinkQueue,
  enqueueErrorEvent,
  initErrorEventSink,
  isErrorEventSinkConfigured,
} from './error-event-sink'

/** Whether Sentry was initialized with a real ingest endpoint. */
let reportingConfigured = false
/** The "发送错误报告" toggle; config storage is the source of truth. */
let reportingToggledOn = true
/**
 * The SDK's offline queue directory, resolved once at init by the SDK's own
 * rule (`<userData>/sentry/queue` — `getSentryCachePath()` in
 * `@sentry/electron/main/electron-normalize.js`, joined with `queue` in
 * `transports/offline-store.js`) and handed to the transport explicitly.
 * The SDK computes its path at init too, so the two agree by construction —
 * which reading `app.getPath('userData')` again at toggle time did not
 * guarantee: the multi-instance development mode rewrites `userData` after
 * init (`index.ts`), and the purge then cleared a directory nothing used.
 */
let offlineQueuePath: string | null = null

export interface ErrorReportingInit {
  /** The build-time ingest URL; `undefined` disables everything. */
  ingestUrl: string | undefined
  release: string
  environment: string
  /** Build number / git sha from the build-time defines, for the tags. */
  build?: string
}

/**
 * SDK integrations this app refuses, by name. `MainProcessSession` is the
 * only opt-out for session tracking this SDK version offers (it has no
 * `autoSessionTracking` option). `SentryMinidump` starts the native crash
 * reporter and uploads a minidump with every native crash (POO-227): the
 * spec rules dumps out — the abnormal exit is reported as a plain tagged
 * event instead (OBS-RPT-04).
 */
const REFUSED_INTEGRATIONS: ReadonlySet<string> = new Set(['MainProcessSession', 'SentryMinidump'])

/**
 * Whether a default SDK integration stays in the set `Sentry.init` sets up.
 * Exported so the refusal list is asserted by name, not by effect.
 */
export function isAllowedErrorReportingIntegration(name: string): boolean {
  return !REFUSED_INTEGRATIONS.has(name)
}

/**
 * Console levels whose calls become breadcrumbs (POO-227). The default
 * integration takes every level; the renderer has a few hundred
 * `console.*` calls and production builds keep them, so each event carried
 * the log and info lines that preceded it. The renderer applies the same
 * list in `renderer/main.tsx` (through `beforeBreadcrumb` — its console
 * breadcrumbs come from the browser SDK's `Breadcrumbs` integration, which
 * has no `levels` option in this SDK version).
 */
export const ERROR_REPORTING_CONSOLE_LEVELS: ReadonlyArray<'warn' | 'error'> = ['warn', 'error']

/** One entry of the default integration list the `integrations` callback receives. */
type DefaultIntegration = ReturnType<typeof Sentry.getDefaultIntegrations>[number]

/**
 * The default integrations this app keeps: the refused ones go (by name),
 * and the console integration is swapped for one that keeps warnings and
 * errors only. The default is named `Console` (`@sentry/core/build/cjs/integrations/console.js`,
 * `INTEGRATION_NAME`) and the replacement carries the same name, so the SDK
 * installs exactly one console integration (`filterDuplicates` keeps the
 * last instance per name). Exported so the policy is asserted by name and
 * by effect in the unit test, not only by the init options.
 */
export function selectErrorReportingIntegrations(integrations: DefaultIntegration[]): DefaultIntegration[] {
  return integrations
    .filter((integration) => isAllowedErrorReportingIntegration(integration.name))
    .map((integration) => (
      integration.name === 'Console'
        ? Sentry.consoleIntegration({ levels: [...ERROR_REPORTING_CONSOLE_LEVELS] })
        : integration
    ))
}

/**
 * An ingest URL this SDK can talk to: parseable, and http(s). Anything else
 * (a typo in the build define, a leftover placeholder) is "not configured"
 * rather than a client whose every event piles up in the offline queue for
 * a retry that can never succeed while the status record says
 * `configured:true` (POO-227).
 */
export function isErrorReportingIngestUrl(value: string | undefined): value is string {
  if (!value) return false
  try {
    const { protocol } = new URL(value)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * The persisted toggle, read the way `getErrorReportingEnabled()` reads it
 * — the config value, else the bundled default, else on — but through the
 * side-effect-free loader: this runs before `ensureConfigDir()`, and the
 * regular loader repairs missing workspace directories on the way
 * (`loadStoredConfig` → `createWorkspaceAtPath`). A failed read falls back
 * to the same default, and the status record reports that value — the one
 * the transport gate then applies, so the two cannot disagree.
 */
function readErrorReportingEnabled(): boolean {
  const config = loadStoredConfigReadonly()
  if (config?.errorReportingEnabled !== undefined) return config.errorReportingEnabled
  return loadConfigDefaults().defaults.errorReportingEnabled ?? true
}

/**
 * POO-343: `getAdminUrl()` through the side-effect-free loader — the sink's
 * enqueue-time inertness check and the `error_reporting_status` `sink` value
 * run at init/startup, where the regular loader's workspace repair must not
 * be triggered early. The value is the config entry, else the bundled
 * default — exactly what `getAdminUrl()` answers at flush time.
 */
function getAdminUrlReadonly(): string | undefined {
  const config = loadStoredConfigReadonly()
  if (config?.adminUrl !== undefined) return config.adminUrl
  return loadConfigDefaults().defaults.adminUrl
}

/**
 * Initialize Sentry for the main process. Called once at startup, before any
 * other module can fail. When `ingestUrl` is missing or unusable nothing is
 * initialized (OBS-RPT-05): `Sentry.capture*` calls elsewhere in the app
 * degrade to no-ops and the renderer's envelopes fall through an IPC bridge
 * that was never registered — no network traffic either way.
 */
export function initErrorReporting(init: ErrorReportingInit): void {
  // The toggle read happens before the config dir may exist (Sentry.init runs
  // earlier than config startup); a failed read leaves the default (on).
  try {
    reportingToggledOn = readErrorReportingEnabled()
  } catch {
    reportingToggledOn = true
  }
  // Resolved while `userData` is still the single-instance path, whether or
  // not a client follows: the purge on toggle-off must target the directory
  // the transport of this — or of an earlier, configured — build filled.
  offlineQueuePath = join(app.getPath('userData'), 'sentry', 'queue')
  if (!isErrorReportingIngestUrl(init.ingestUrl)) {
    if (init.ingestUrl) console.warn('[error-reporting] The build-time ingest URL is not a valid http(s) URL; error reporting stays off.')
    return
  }
  reportingConfigured = true
  // POO-343: the polo-admin mirror rides on the same configured-ness as RUM —
  // without a build-time ingest URL neither channel starts ("not configured ⇒
  // everything off"). The toggle gate is the live value, read at enqueue and
  // flush time, so turning the toggle off stops both channels at once. The
  // enqueue-time/status admin URL goes through the read-only loader (the
  // init read discipline above); the actual send resolves through the same
  // `getAdminUrl` the one-click feedback flow uses. POO-343 review (P3): a
  // dev (non-packaged) build must not mirror its errors to the bundled
  // production admin URL — the sink only runs when this is a packaged build,
  // the same signal `logger.ts` uses for debug mode.
  initErrorEventSink({
    isReportingEnabled: () => reportingToggledOn,
    resolveAdminUrlReadonly: getAdminUrlReadonly,
    isPackagedBuild: () => !isDebugMode,
  })
  // POO-437: the per-turn timing upload rides the same gates as the error
  // mirror — the "错误报告" toggle (read live), the read-only admin URL
  // loader and the packaged-build signal — and the same configured-ness: a
  // build without the ingest URL never reaches this line, so only the LOCAL
  // diagnostic log receives timing records there.
  initTimingSink({
    isReportingEnabled: () => reportingToggledOn,
    resolveAdminUrl: getAdminUrlReadonly,
    isPackagedBuild: () => !isDebugMode,
  })

  Sentry.init({
    dsn: init.ingestUrl,
    environment: init.environment,
    release: init.release,

    // Sessions are opt-out by filtering the integration (no
    // autoSessionTracking option in this SDK version), and so are native
    // dumps (POO-227); screenshots and local variables are declared off even
    // though the defaults already are.
    attachScreenshot: false,
    includeLocalVariables: false,
    integrations: selectErrorReportingIntegrations,

    // The toggle's transport-level gate. Applies to every envelope this
    // client would put on the wire, the renderer's forwarded ones included.
    // A queued envelope drained while the toggle is off is shifted off the
    // offline queue and dropped.
    transportOptions: {
      queuePath: offlineQueuePath,
      shouldSend: () => reportingToggledOn === true,
      shouldStore: () => reportingToggledOn === true,
    },

    beforeSend(event) {
      if (!reportingToggledOn) return null
      // Fail closed (POO-227): if the scrubber throws on an event, the SDK
      // would otherwise re-capture that as an internal exception and skip
      // beforeSend altogether — sending the scope's unredacted breadcrumbs.
      // One lost event is the better outcome.
      try {
        const scrubbed = applyAccountHash(scrubErrorEvent(event))
        // POO-343: the polo-admin mirror sees only events that passed the
        // toggle gate, the scrubber and the account tag — its input is the
        // exact object this send puts on the RUM wire. Its own failure is
        // swallowed here: the mirror must never affect the RUM report.
        try {
          enqueueErrorEvent(scrubbed)
        } catch {
          // Mirror failure is silent.
        }
        return scrubbed
      } catch {
        return null
      }
    },
  })

  // Fixed tags: version rides on `release`, the platform pair and the build
  // provenance are set once for the whole process.
  Sentry.setTag('os', process.platform)
  Sentry.setTag('arch', process.arch)
  if (init.build) Sentry.setTag('build', init.build)

  // Hook the diagnostic stream here, BEFORE the diagnostic log starts: the
  // `app_prev_run_abnormal_exit` record is written by `startDiagRun` during
  // startup, and a listener attached only after that would miss it. Events
  // are only *written* once the log is enabled, so nothing is forwarded
  // before then (writeDiagEvent no-ops while disabled).
  onDiagEvent(forwardDiagRecord)
  // A previously signed-in account restores its hash right away.
  void refreshErrorReportingAccountHash()
}

/**
 * Record the startup reporting status in the diagnostic log. Called right
 * after the diagnostic log starts (before then, `writeDiagEvent` is inert).
 * POO-343: `sink` says whether the polo-admin client-error mirror has
 * somewhere to send to — answers "why does the server see no client errors"
 * without opening a debugger. POO-343 review (P3): a config that cannot be
 * READ at startup (`config-defaults.json` missing before `ensureConfigDir()`)
 * is reported as `pending`, not `unconfigured` — the sink queues for a lazy
 * re-resolution and mirrors once the config exists, so claiming a permanent
 * "unconfigured" would mislead the diagnostics page.
 */
export function startErrorReportingForwarding(): void {
  const sinkState = (() => {
    try {
      return isErrorEventSinkConfigured() ? 'configured' as const : 'unconfigured' as const
    } catch {
      return 'pending' as const
    }
  })()
  writeDiagEvent({
    event: 'error_reporting_status',
    configured: reportingConfigured,
    enabled: reportingToggledOn,
    sink: sinkState,
  })
}

/** Whether the ingest endpoint was configured at build time. */
export function isErrorReportingConfigured(): boolean {
  return reportingConfigured
}

/** Current state of the "发送错误报告" toggle. */
export function isErrorReportingEnabled(): boolean {
  return reportingToggledOn
}

/**
 * Apply a toggle change from the settings channel: the gate takes effect
 * immediately, and turning off purges the offline queue so envelopes that
 * failed to send earlier (and are queued for a retry) never leave the machine.
 * POO-343: the mirror's queued events are dropped with it — turning the
 * toggle off stops both channels, nothing already queued is sent later.
 */
export function applyErrorReportingToggle(enabled: boolean): void {
  reportingToggledOn = enabled
  if (enabled || offlineQueuePath === null) return
  try {
    // The directory the transport was told to use at init (see
    // `offlineQueuePath`); the SDK's store root is not exported.
    rmSync(offlineQueuePath, { recursive: true, force: true })
  } catch {
    // Best effort: the transport gate alone already refuses every send.
  }
  try {
    clearErrorEventSinkQueue()
  } catch {
    // Best effort: the flush gate alone already refuses every send.
  }
  // POO-437 review: the timing queue clears with the error queue — already
  // recorded but unsent timings never leave the machine once the toggle is
  // off, so a quick off/on cycle cannot flush the pre-toggle records.
  try {
    clearTimingQueue()
  } catch {
    // Best effort: the flush gate alone already refuses every send.
  }
}

/**
 * Redact an event's free-text and structured fields (OBS-RPT-03 / OBS-LOG-03).
 * Exception messages and event messages go through the whole-line redaction
 * rules — `scrubDiagString` would truncate at 200 characters, which must not
 * happen to a stack trace's message — request URLs lose their query strings.
 * Breadcrumb `data` and `extra` go through `redactDeep` (POO-227): the
 * `console.error('… token=… password=…')` an event is about also sits in
 * `extra.arguments` and in the console breadcrumb's `data.arguments` as a
 * string array, and a nested payload rides along in either — a value-wise
 * pass over the top level let exactly those through. Every string at any
 * depth is redacted, and a field whose key names a credential is replaced
 * whole, whatever its value (the net integration's `url` breadcrumb is the
 * reason the text rule still has to run: `url` is a normal word for a key,
 * so key-name matching alone would let `?token=…` through).
 */
export function scrubErrorEvent(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  if (event.message) event.message = redactDiagText(event.message)
  for (const exception of event.exception?.values ?? []) {
    if (exception.value) exception.value = redactDiagText(exception.value)
  }

  if (event.request) {
    if (event.request.url) event.request.url = redactDiagText(event.request.url)
    // The query string never leaves: credentials ride on queries too often.
    delete event.request.query_string
    if (event.request.headers) {
      for (const header of ['authorization', 'cookie', 'x-api-key'] as const) {
        if (event.request.headers[header]) event.request.headers[header] = '[REDACTED]'
      }
    }
  }

  for (const breadcrumb of event.breadcrumbs ?? []) {
    if (breadcrumb.message) breadcrumb.message = redactDiagText(breadcrumb.message)
    if (breadcrumb.data) breadcrumb.data = redactDeep(breadcrumb.data)
  }
  if (event.extra) event.extra = redactDeep(event.extra)
  return event
}

/** A UUID v4-shape guard: only this may become the account tag. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * SHA-256 of the account's user ID (a random UUID), truncated for a tag.
 * Deliberately refuses anything that is not UUID-shaped so a username or a
 * phone number can never end up hashed onto an event by mistake.
 */
export function hashAccountUserId(userId: string): string | null {
  if (!UUID_PATTERN.test(userId)) return null
  return createHash('sha256').update(userId).digest('hex').slice(0, 32)
}

/**
 * The signed-in account's tag value for the next event, `null` when nobody
 * is signed in. Applied to each event in `beforeSend` (`applyAccountHash`)
 * rather than kept on the Sentry scope (POO-227): this SDK version cannot
 * take a tag off a scope again — `Scope.removeAttribute`
 * (`@sentry/core/build/cjs/scope.js`) deletes from the attributes that go
 * to logs and metrics, not from the scope's tags, and there is no
 * `removeTag`. The first round cleared with `removeAttribute('account_hash')`
 * and the tag simply outlived the sign-out it was set for. Every event this
 * process sends goes through `beforeSend`, the renderer's forwarded ones
 * included, so nothing loses the tag by not having it on the scope.
 */
let accountHash: string | null = null

/**
 * Re-read the signed-in account from the credential store and set (or clear)
 * the account tag value. Best-effort: a failure leaves the previous value.
 */
export async function refreshErrorReportingAccountHash(): Promise<void> {
  if (!reportingConfigured) return
  try {
    const { getCredentialManager } = await import('@polo-ai/shared/credentials')
    const tokens = await getCredentialManager().getAdminTokens()
    accountHash = tokens ? hashAccountUserId(tokens.userId) : null
  } catch {
    // Reporting must never break or be broken by the credential store.
  }
}

/**
 * Drop the account tag at once, without reading the store: a sign-in
 * attempt starts as nobody's, and no event captured while it runs carries
 * the hash of the account that happens to be stored still (POO-227).
 * Synchronous on purpose — the next capture, however soon, sees no account.
 * The attempt's own failure events are kept unattributed by their stage tag
 * instead (`UNATTRIBUTED_AUTH_STAGES`), because the stored account's value
 * is restored right after them.
 */
export function clearErrorReportingAccountHash(): void {
  accountHash = null
}

/**
 * The `auth_stage` values of the two login-failure events that belong to no
 * account (POO-227): `server` — the server refused the attempt — and
 * `local_save` — the tokens could not be persisted. The attempt started as
 * nobody's and the account being tried never signed in, while the account
 * still stored is the one the user is moving away from; neither may be
 * attributed.
 *
 * The opt-out is the stage tag itself, put on the event by
 * `reportLoginFailure` — the only way such an event is captured — and read
 * back in `applyAccountHash`. It rides on the event with the capture's own
 * options, so it reaches `beforeSend` with the event and depends on no
 * ordering. That is the point: the second round relied on
 * `admin_login_started` clearing the value and on the refresh in
 * `reportLoginFailure` being slower than the capture pipeline. In the
 * bundled build (`import()` becomes `Promise.resolve().then(…)`) the refresh
 * finished first and every one of 300 failure events went out with the
 * stored account's hash; the unit test passed only because module loading
 * takes more microtasks under bun. `post_login_sync` is deliberately not
 * here: that failure is written after the new tokens were persisted, and
 * its event is that account's.
 */
const UNATTRIBUTED_AUTH_STAGES = ['server', 'local_save'] as const
type UnattributedAuthStage = (typeof UNATTRIBUTED_AUTH_STAGES)[number]
const UNATTRIBUTED_AUTH_STAGE_SET: ReadonlySet<string> = new Set(UNATTRIBUTED_AUTH_STAGES)

/** Whether the event is one of the login failures that belong to no account. */
function isUnattributedLoginFailure(event: Sentry.ErrorEvent): boolean {
  const stage = event.tags?.auth_stage
  return typeof stage === 'string' && UNATTRIBUTED_AUTH_STAGE_SET.has(stage)
}

/**
 * Put the current account tag on the event — or make sure none rides along.
 * A login failure of an attempt that signed nobody in never gets the tag,
 * whatever `accountHash` holds at this moment: the stored account's value
 * is restored right after the capture (the user is in fact still signed in),
 * and in the bundled build that has already happened by now.
 */
function applyAccountHash(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  if (accountHash && !isUnattributedLoginFailure(event)) {
    event.tags = { ...event.tags, account_hash: accountHash }
  } else if (event.tags) {
    delete event.tags.account_hash
  }
  return event
}

/** One business failure, reported as a tagged message (no stack, no payload). */
function reportBusinessFailure(message: string, tags: Record<string, string>): void {
  Sentry.captureMessage(message, { level: 'error', tags })
}

/**
 * The same, for a capture that is deferred past the diagnostic record's own
 * try/catch (it runs from a promise continuation, where a throw would only
 * surface as an unhandled rejection).
 */
function reportBusinessFailureDeferred(message: string, tags: Record<string, string>): void {
  try {
    reportBusinessFailure(message, tags)
  } catch {
    // A forwarding failure must not break the diagnostic stream.
  }
}

/**
 * One failed sign-in attempt, reported as a tagged message (no stack, no
 * payload) whose `auth_stage` marks it as belonging to no account — the
 * stage is this function's to set, so the opt-out cannot be forgotten at a
 * call site — and, only once it is captured, followed by a re-read of the
 * account (POO-227). Afterwards the stored account's tag is put back: the
 * user is in fact still signed in and the next event is theirs. The order of
 * that refresh against this event's `beforeSend` is irrelevant; see
 * `UNATTRIBUTED_AUTH_STAGES`.
 */
function reportLoginFailure(message: string, stage: UnattributedAuthStage, tags: Record<string, string>): void {
  try {
    reportBusinessFailure(message, { ...tags, auth_stage: stage })
  } finally {
    void refreshErrorReportingAccountHash()
  }
}

function errorCodeOf(record: DiagLogRecord): string | null {
  const value = record.errorCode
  return typeof value === 'string' ? value : null
}

/**
 * Forward the designated business failures (OBS-RPT-01) and the abnormal
 * exit signal (OBS-RPT-04) from the diagnostic stream. The record already
 * passed the log's field whitelist and value scrubbing.
 */
export function forwardDiagRecord(record: DiagLogRecord): void {
  if (!reportingConfigured) return
  try {
    switch (record.event) {
      case 'admin_login_started': {
        // A sign-in attempt is nobody's yet: whatever account is still
        // stored, its tag is not the attempt's while it runs. (The failure
        // events need more than this — see `UNATTRIBUTED_AUTH_STAGES`.)
        clearErrorReportingAccountHash()
        return
      }
      case 'admin_login_server_result': {
        if (record.ok !== false) return
        reportLoginFailure('Login failed (server check)', 'server', {
          error_code: errorCodeOf(record) ?? 'unknown',
          method: typeof record.method === 'string' ? record.method : 'unknown',
        })
        return
      }
      case 'admin_login_local_save': {
        if (record.ok !== false) return
        reportLoginFailure('Login failed (local save)', 'local_save', {
          error_code: errorCodeOf(record) ?? 'unknown',
        })
        return
      }
      case 'admin_post_login_sync_failed': {
        const tags: Record<string, string> = {
          error_code: errorCodeOf(record) ?? 'unknown',
          auth_stage: 'post_login_sync',
        }
        if (typeof record.status === 'number') tags.status = String(record.status)
        if (typeof record.requestId === 'string') tags.request_id = record.requestId
        // POO-227 (P2): the login handler writes this record after the new
        // tokens were persisted but before `admin_login_finished` — the
        // record the account hash refresh hangs on — so an event captured
        // here went out without the `account_hash` tag. Re-read the account
        // first: the store already holds it (the sync runs after the save),
        // the refresh never rejects, and a failed read keeps the old tag.
        void refreshErrorReportingAccountHash().then(() => reportBusinessFailureDeferred('Post-login sync failed', tags))
        return
      }
      case 'credential_check': {
        if (record.healthy !== false) return
        const issueTypes = Array.isArray(record.issueTypes) ? record.issueTypes.join(',') : 'unknown'
        reportBusinessFailure('Credential check failed', { issue_types: issueTypes.slice(0, 200) })
        return
      }
      // OBS-RPT-04: the marker survived, so the previous run crashed, was
      // force-quit or lost power. Reported as a plain tagged event — never
      // with a dump.
      case 'app_prev_run_abnormal_exit': {
        reportBusinessFailure('Previous run exited abnormally', { signal: 'prev_run_exit' })
        return
      }
      // The attempt ended, either way: re-read the account, so the tag is the
      // store's real state (POO-227, review follow-up). `admin_login_started`
      // cleared the tag in front of the attempt; a failure record re-reads it
      // on its own, but an attempt that ended refused without one used to
      // leave the tag off while the user was in fact still signed in. Whoever
      // is stored is restored (A, on a refused switch); a store without tokens
      // clears it.
      case 'admin_login_finished': {
        void refreshErrorReportingAccountHash()
        return
      }
      // The session ended — by the explicit sign-out, or by any other path
      // that deleted the tokens (POO-227: a dead refresh token, a refused
      // validation, a password change, …). The store is empty by now, so
      // the refresh clears the tag; until this record existed those paths
      // left the previous account's hash on every later event.
      case 'admin_logout':
      case 'admin_session_ended': {
        void refreshErrorReportingAccountHash()
        return
      }
      // POO-361 (rule 06): a session tool rejected its arguments, mirrored as
      // the existing business_failure category. The polo-admin error grouping
      // signature is (kind | name | normalized message), so carrying the tool
      // name AND the reason kind in the message groups rejections per tool
      // per reason — the observability table's "grouped by tool name". The
      // only tag is `error_code` (an existing TAG_ALLOWLIST name) with the
      // reason kind; the record's names-only fields carry no argument values,
      // and the local diagnostic log stays the always-on record when the
      // reporting toggle is off.
      case 'session_tool_args_rejected': {
        if (typeof record.toolName !== 'string') return
        const kind = record.kind === 'unknown_keys' ? 'unknown_keys' : 'invalid'
        reportBusinessFailure(`Session tool arguments rejected: ${record.toolName} (${kind})`, { error_code: kind })
        return
      }
      default:
        return
    }
  } catch {
    // A forwarding failure must not break the diagnostic stream.
  }
}
