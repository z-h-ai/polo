/**
 * POO-343 — the client-error mirror sink (POL-358 contract).
 *
 * The desktop already reports scrubbed errors to Alibaba Cloud RUM through
 * the Sentry SDK (`error-reporting.ts`); this module mirrors a compact copy
 * of those same events to our own backend (`POST /api/client-errors`,
 * polo-admin POL-360) so errors can be aggregated by version and alerted on
 * server-side. It mirrors ONLY what `beforeSend` already approved: an event
 * arrives here after the "发送错误报告" toggle gate and after
 * `scrubErrorEvent` + `applyAccountHash`, so the privacy posture is exactly
 * the RUM one — no breadcrumbs, no URLs with query strings, no extra
 * telemetry. The message and stack are scrubbed once more with
 * `redactDiagText` (OBS-LOG-03 rules) before anything is compacted.
 *
 * Bounds (CERR-04):
 * - queue cap 100, oldest dropped on overflow;
 * - a flush fires at 10 queued events or every 10 seconds while events wait;
 * - at most 5 events per signature per hour per process, the rest dropped;
 * - message at most 300 characters, stack at most 600 characters and its
 *   head 5 frames (the caps include the truncation ellipsis, exactly);
 * - tags pass a fixed allowlist, values at most 200 characters.
 *
 * The signature is `kind|name|normalized message`, with the same
 * normalization the server applies before hashing (digits, hex runs, UUIDs
 * and quoted strings become placeholders) — the client side counts raw
 * signatures, the server hashes them, and they group the same way.
 *
 * Everything here is best-effort and silent: enqueue never throws, a failed
 * flush drops its batch (never retries) and writes one coalescable
 * `error_event_sink_failed` diagnostic record. Without an admin URL (the
 * same source the one-click feedback flow uses) the whole sink is inert —
 * with one POO-343 review exception: a config that cannot be READ yet (the
 * startup order can enqueue events before `ensureConfigDir()` has produced
 * `config-defaults.json`, which makes the loader throw) is treated as
 * "not known yet", not "unconfigured": those events are queued (bounded by
 * the cap) and the flush re-resolves the URL lazily, so first-launch events
 * are mirrored once the config exists. A readable "no admin URL" stays
 * inert, exactly as the card specifies — and a config that stays unreadable
 * gives up after 60 failed passes with one record (round 2, N10).
 */
import { AdminClient } from '@polo-ai/shared/admin'
import type { ClientErrorEventPayload, ClientErrorsReceipt } from '@polo-ai/shared/admin'
import { writeDiagEvent } from '@polo-ai/shared/diagnostics'
import { redactDiagText } from '@polo-ai/shared/diagnostics/sanitize'
import { getAdminUrl } from '@polo-ai/shared/config'

/** Queue cap; the oldest event leaves first on overflow (CERR-04). */
export const ERROR_EVENT_SINK_QUEUE_LIMIT = 100
/** A queue this long flushes at once instead of waiting for the timer. */
export const ERROR_EVENT_SINK_FLUSH_AT = 10
/** How long a non-empty queue waits before flushing anyway. */
export const ERROR_EVENT_SINK_FLUSH_INTERVAL_MS = 10_000
/** Per signature per hour per process; the rest are dropped (CERR-04). */
export const ERROR_EVENT_SINK_MAX_PER_SIGNATURE_PER_HOUR = 5
/** How long one signature's hourly window lasts. */
const SIGNATURE_WINDOW_MS = 60 * 60 * 1000
/**
 * The hard cap on LIVE signature windows (POO-343 review round 2, N8): past
 * it, a further NEW signature's event is dropped and counted in
 * `droppedEvents` — 200,000 distinct signatures would otherwise grow the
 * map to ~252 MB and make every enqueue scan it. Events whose window
 * already exists keep flowing (up to their hourly allowance). The same
 * number is the sweep trigger: at the cap the enqueue sweeps the expired
 * windows first, so they make room instead of locking the cap shut.
 */
const SIGNATURE_WINDOW_LIVE_CAP = 512
/** The diagnostic code for an event dropped by that cap. */
const SIGNATURE_WINDOW_CAP_CODE = 'signature_window_cap'
/** The mirror keeps the first N frames of the stack. */
export const ERROR_EVENT_SINK_MAX_STACK_FRAMES = 5
/** The mirrored stack is capped at this many characters. */
export const ERROR_EVENT_SINK_MAX_STACK_LENGTH = 600
/** The mirrored message is capped at this many characters (CERR-04). */
export const ERROR_EVENT_SINK_MAX_MESSAGE_LENGTH = 300
/** Server contract (POL-358): a tag value is at most 200 characters. */
const MAX_TAG_VALUE_LENGTH = 200
/** One admin request carries at most this many events (POL-358: 1..20). */
const MAX_EVENTS_PER_REQUEST = 20

/**
 * The tags that may ride on a mirrored event. `account_hash` is on the list
 * because `applyAccountHash` has already put it on the event before the sink
 * sees it (CERR-02: the mirror carries the same account tag the RUM report
 * does — a SHA-256 prefix, never the account itself). Everything else on a
 * Sentry event (`build`, `os`, the renderer's tags, …) stays RUM-only.
 */
const TAG_ALLOWLIST: ReadonlySet<string> = new Set([
  'error_code',
  'auth_stage',
  'issue_types',
  'signal',
  'status',
  'request_id',
  'account_hash',
])

/** One failure of the sink's own flush, for the diagnostic log. */
const SINK_LOCAL_FAILURE_CODE = 'NETWORK_ERROR'
/** A background mirror waits less than the feedback package's 30 s. */
const DEFAULT_SINK_REQUEST_TIMEOUT_MS = 15_000

/**
 * POO-343 review round 2 (N10): a permanently unreadable config used to
 * retry every 10 s for the life of the process, silently. One coalesced
 * record the first time the resolver throws; after this many failed passes
 * (≈ 10 minutes at the flush cadence) the queue is dropped with one record
 * and the sink stays inert for unreadable configs until a resolver read
 * succeeds again.
 */
const UNREADABLE_URL_GIVE_UP_AFTER = 60
const UNREADABLE_URL_FAILURE_CODE = 'admin_url_unreadable'

/**
 * The flush/enqueue-time URL resolution (POO-343 review P3): `ready` carries
 * a URL, `unconfigured` is a readable "no admin URL" (the sink is inert), and
 * `unreadable` is a config that cannot be read at all — a transient first-
 * launch state before `ensureConfigDir()`, which the sink rides out instead
 * of treating as "off".
 */
type SinkAdminUrlResolution =
  | { kind: 'ready'; url: string }
  | { kind: 'unconfigured' }
  | { kind: 'unreadable' }

function resolveSinkAdminUrl(resolve: () => string | undefined | null): SinkAdminUrlResolution {
  try {
    const url = normalizeSinkAdminUrl(resolve())
    return url !== null ? { kind: 'ready', url } : { kind: 'unconfigured' }
  } catch {
    return { kind: 'unreadable' }
  }
}

/**
 * The part of a Sentry `ErrorEvent` this sink reads. Structural on purpose:
 * the real type lives behind `@sentry/electron/main`, and tests build plain
 * objects against this shape.
 */
export interface SinkErrorEvent {
  level?: string
  message?: string
  /** Sentry event timestamps are epoch seconds (or a Date). */
  timestamp?: number | Date
  tags?: Record<string, unknown>
  extra?: Record<string, unknown>
  exception?: {
    values?: Array<{
      type?: string
      value?: string
      mechanism?: { type?: string }
      stacktrace?: {
        frames?: Array<{
          filename?: string
          abs_path?: string
          function?: string
          lineno?: number
          colno?: number
        }>
      }
    }>
  }
}

/** The same admin URL the one-click feedback flow resolves at submit time. */
export type ResolveSinkAdminUrl = () => string | undefined | null
/**
 * The same URL through a side-effect-free read. Enqueue and the status record
 * can run before the config startup has done its migrations; the regular
 * loader repairs workspace directories on the way, which this must not
 * trigger early (the same discipline as the toggle's init read). Both reads
 * see the same config file, so the value cannot disagree.
 */
export type ResolveSinkAdminUrlReadonly = () => string | undefined | null
/** The "发送错误报告" toggle, read live at enqueue and flush time. */
export type IsSinkReportingEnabled = () => boolean
/**
 * POO-343 review (P3): whether this is a packaged (production) build — the
 * same signal `logger.ts` uses for debug mode (`POLO_AI_IS_PACKAGED` env, the
 * Electron `process.defaultApp` heuristic). A dev build must not mirror its
 * errors to the bundled production admin URL, so a dev build never queues,
 * never sends and reports `unconfigured`. The default answers "packaged" so
 * unit tests behave as the production wiring does; the real signal comes
 * from `initErrorReporting`.
 */
export type IsSinkPackagedBuild = () => boolean
/** The POST itself; the default goes through `AdminClient.submitClientErrors`. */
export type SubmitSinkClientErrors = (adminUrl: string, events: readonly ClientErrorEventPayload[]) => Promise<ClientErrorsReceipt>

export interface ErrorEventSinkPorts {
  resolveAdminUrl: ResolveSinkAdminUrl
  resolveAdminUrlReadonly: ResolveSinkAdminUrlReadonly
  isReportingEnabled: IsSinkReportingEnabled
  isPackagedBuild: IsSinkPackagedBuild
  submitClientErrors: SubmitSinkClientErrors
}

const defaultPorts: ErrorEventSinkPorts = {
  resolveAdminUrl: () => getAdminUrl(),
  // Defaults to the same source; the Electron wiring passes the read-only
  // loader variant so an early enqueue/status record cannot repair anything.
  resolveAdminUrlReadonly: () => getAdminUrl(),
  // The real gate is injected by `initErrorReporting`; without an injection
  // (tests) the sink behaves as enabled — enqueue-time gating is redundant
  // there anyway, because only `beforeSend` feeds this sink.
  isReportingEnabled: () => true,
  // The real packaged-build signal is injected by `initErrorReporting`; the
  // default keeps unit tests on the production path.
  isPackagedBuild: () => true,
  async submitClientErrors(adminUrl, events) {
    const client = new AdminClient(adminUrl, { requestTimeoutMs: DEFAULT_SINK_REQUEST_TIMEOUT_MS })
    return await client.submitClientErrors(events)
  },
}

/** Whether the sink was initialized (i.e. the RUM ingest URL was configured). */
let sinkInitialized = false
let ports: ErrorEventSinkPorts = defaultPorts
/** The compacted events waiting for the next flush. */
let queue: ClientErrorEventPayload[] = []
/** Per-signature hourly window: window start (ms epoch) and events seen. */
let signatureWindows = new Map<string, { windowStart: number; count: number }>()
let flushTimer: ReturnType<typeof setTimeout> | undefined
let flushing = false
/** Consecutive flush passes whose admin-URL resolver threw (round 2, N10). */
let unreadableUrlAttempts = 0
/** Whether the sink gave up on an unreadable config for this run (N10). */
let adminUrlUnreadable = false

export function initErrorEventSink(overrides: Partial<ErrorEventSinkPorts> = {}): void {
  // The spread of a `Partial` leaves `| undefined` on each property; the
  // defaults above make every one of them present.
  ports = { ...defaultPorts, ...overrides } as ErrorEventSinkPorts
  // Without an explicit read-only resolver, the enqueue/status read follows
  // whatever URL resolver is in effect — one source, two load disciplines.
  if (overrides.resolveAdminUrlReadonly === undefined) ports.resolveAdminUrlReadonly = ports.resolveAdminUrl
  sinkInitialized = true
}

/**
 * Whether the sink can actually send right now: initialized, a packaged
 * build, and the admin URL resolves — the value the `error_reporting_status`
 * record reports as `sink` (configured / unconfigured / pending), so the
 * diagnostics page can answer "why does the server see no client errors".
 * Read through the read-only loader: this runs at startup, before config
 * migrations are due. A config that cannot be READ throws through — the
 * status record reports `pending` for that (POO-343 review P3), since the
 * sink queues for a lazy re-resolution instead of staying inert.
 */
export function isErrorEventSinkConfigured(): boolean {
  return sinkInitialized && ports.isPackagedBuild() && normalizeSinkAdminUrl(ports.resolveAdminUrlReadonly()) !== null
}

/**
 * Drop everything queued and disarm the timer: the toggle-off path calls
 * this so already-mirrored-but-unsent events never leave the machine, the
 * same decision the offline envelope purge implements for RUM.
 */
export function clearErrorEventSinkQueue(): void {
  queue = []
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer)
    flushTimer = undefined
  }
}

/** Test seam: forget the queue, the timers and the per-signature windows. */
export function resetErrorEventSinkForTests(initialized = false, overrides: Partial<ErrorEventSinkPorts> = {}): void {
  clearErrorEventSinkQueue()
  signatureWindows = new Map()
  flushing = false
  unreadableUrlAttempts = 0
  adminUrlUnreadable = false
  sinkInitialized = initialized
  ports = { ...defaultPorts, ...overrides }
}

/** Test seam: how many signature windows are live right now (post-sweep). */
export function getSinkSignatureWindowCountForTests(): number {
  return signatureWindows.size
}

function normalizeSinkAdminUrl(value: string | undefined | null): string | null {
  const normalized = typeof value === 'string' ? value.trim().replace(/\/+$/, '') : ''
  return normalized || null
}

/**
 * `redactDiagText` once more, then cap — the order keeps the ellipsis honest,
 * and the ellipsis is PART of the cap: the result is at most `maxLength`
 * characters exactly (POO-343 review P3: the old off-by-one produced 301/601).
 */
function sinkText(value: string, maxLength: number): string {
  const redacted = redactDiagText(value)
  if (redacted.length <= maxLength) return redacted
  return `${redacted.slice(0, maxLength - 1)}…`
}

/**
 * The server's signature vocabulary (POL-358): `kind|name|归一化 message`,
 * where digits, hex runs, UUIDs and quoted strings are placeholders. The
 * sink only COUNTS signatures, it never hashes them.
 */
function signatureOf(payload: ClientErrorEventPayload): string {
  const normalized = payload.message
    .replace(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g, 'U')
    .replace(/\b[0-9a-fA-F]{8,}\b/g, 'H')
    .replace(/"[^"]*"/g, 'S')
    .replace(/'[^']*'/g, 'S')
    .replace(/\d+/g, 'N')
  return `${payload.kind}|${payload.name ?? ''}|${normalized}`
}

/** Whether this signature still has allowance in its hourly window. */
function hasSignatureAllowance(signature: string, now: number): boolean {
  const window = signatureWindows.get(signature)
  if (!window || now - window.windowStart >= SIGNATURE_WINDOW_MS) return true
  return window.count < ERROR_EVENT_SINK_MAX_PER_SIGNATURE_PER_HOUR
}

/**
 * Delete the expired signature windows once the map is at the live cap
 * (round 2, N8). A dropped window only reopens a fresh allowance — the
 * hourly ceilings still hold for every window that has not expired — and
 * there is nothing to close out (dropped events carry no record, unlike the
 * diagnostic log's coalescer). Below the cap the scan would cost more than
 * the leak it prevents; at the cap the scan is bounded (≤ 512 entries) and
 * the expired windows it deletes make room for fresh signatures, so a cap
 * full of dead windows can never lock new signatures out for good.
 */
function sweepExpiredSignatureWindows(now: number): void {
  if (signatureWindows.size < SIGNATURE_WINDOW_LIVE_CAP) return
  for (const [signature, window] of signatureWindows) {
    if (now - window.windowStart >= SIGNATURE_WINDOW_MS) signatureWindows.delete(signature)
  }
}

function countSignature(signature: string, now: number): void {
  const window = signatureWindows.get(signature)
  if (!window || now - window.windowStart >= SIGNATURE_WINDOW_MS) {
    signatureWindows.set(signature, { windowStart: now, count: 1 })
    return
  }
  window.count += 1
}

/**
 * What produced the event, in the server's kind vocabulary (POL-358).
 * The mechanism names the global handlers of the two processes — the
 * renderer's browser SDK (`auto.browser.global_handlers.*`) and this
 * process's node SDK (`auto.node.*`); a message-only capture is a forwarded
 * business failure (`forwardDiagRecord` reports those and nothing else as
 * messages); a `console.error` capture carries its arguments in `extra`.
 * A renderer exception is re-captured in this process without any origin
 * marker and lands as `uncaught_exception` — the server groups by signature,
 * so the kind only needs to be truthful, not exhaustive.
 */
function kindOf(event: SinkErrorEvent): ClientErrorEventPayload['kind'] {
  const first = event.exception?.values?.[0]
  const mechanism = first?.mechanism?.type
  if (mechanism === 'auto.browser.global_handlers.onunhandledrejection' || mechanism === 'auto.node.onunhandledrejection') {
    return 'unhandled_rejection'
  }
  if (mechanism === 'onuncaughtexception' || mechanism === 'auto.node.onuncaughtexception' || mechanism === 'auto.browser.global_handlers.onerror') {
    return 'uncaught_exception'
  }
  if (first) {
    const extra = event.extra as { arguments?: unknown } | undefined
    if (Array.isArray(extra?.arguments)) return 'console_error'
    return 'uncaught_exception'
  }
  return 'business_failure'
}

/**
 * The mirrored message: the exception's own value when there is one, else
 * the event message, else — a message-less exception (a bare `new
 * TypeError()`, a coded error with an empty message) still says something
 * the server could group — the exception's TYPE (round 3, R1). Only an
 * event with neither a message nor an exception type comes back empty, and
 * enqueue drops exactly that.
 */
function messageOf(event: SinkErrorEvent): string {
  const value = event.exception?.values?.[0]?.value
  if (typeof value === 'string' && value.length > 0) return value
  if (typeof event.message === 'string' && event.message.length > 0) return event.message
  const type = event.exception?.values?.[0]?.type
  return typeof type === 'string' && type.length > 0 ? type : ''
}

/** The head of the first exception's stack: ≤ 5 frames, ≤ 600 characters. */
function stackOf(event: SinkErrorEvent): string | undefined {
  const frames = event.exception?.values?.[0]?.stacktrace?.frames
  if (!Array.isArray(frames) || frames.length === 0) return undefined
  const lines: string[] = []
  for (const frame of frames.slice(0, ERROR_EVENT_SINK_MAX_STACK_FRAMES)) {
    const file = frame.filename ?? frame.abs_path ?? '<unknown>'
    const location = typeof frame.lineno === 'number'
      ? `${file}:${frame.lineno}${typeof frame.colno === 'number' ? `:${frame.colno}` : ''}`
      : file
    lines.push(typeof frame.function === 'string' && frame.function.length > 0 ? `${location} (${frame.function})` : location)
  }
  if (lines.length === 0) return undefined
  return sinkText(lines.join('\n'), ERROR_EVENT_SINK_MAX_STACK_LENGTH)
}

/** The account tag this client minted: exactly 32 lowercase hex characters. */
const ACCOUNT_HASH_PATTERN = /^[0-9a-f]{32}$/

/** The allowlisted tags only, values scrubbed and capped. */
function tagsOf(event: SinkErrorEvent): Record<string, string> | undefined {
  const tags = event.tags
  if (!tags || typeof tags !== 'object') return undefined
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(tags)) {
    if (!TAG_ALLOWLIST.has(key)) continue
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue
    // The account hash is a value this client minted (a SHA-256 prefix, the
    // same one the RUM event carried); a 32-hex run would otherwise be
    // rewritten to [REDACTED] by the opaque-run rule and become useless
    // server-side. Every other tag value goes through the text rules.
    const scrubbed = key === 'account_hash' && ACCOUNT_HASH_PATTERN.test(String(value))
      ? String(value)
      : sinkText(String(value), MAX_TAG_VALUE_LENGTH)
    if (scrubbed.length > 0) out[key] = scrubbed
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function occurredAtOf(event: SinkErrorEvent): string {
  const timestamp = event.timestamp
  if (typeof timestamp === 'number' && Number.isFinite(timestamp)) {
    const ms = timestamp < 1e12 ? timestamp * 1000 : timestamp
    const parsed = new Date(ms)
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString()
  }
  if (timestamp instanceof Date && !Number.isNaN(timestamp.getTime())) return timestamp.toISOString()
  return new Date().toISOString()
}

function levelOf(event: SinkErrorEvent): ClientErrorEventPayload['level'] {
  return event.level === 'fatal' || event.level === 'warning' || event.level === 'info' ? event.level : 'error'
}

/**
 * Compact one already-scrubbed Sentry event into the wire shape. Pure:
 * no state, no queueing, so the tests can pin the limits exactly.
 */
export function compactSinkErrorEvent(event: SinkErrorEvent): ClientErrorEventPayload {
  const kind = kindOf(event)
  const name = event.exception?.values?.[0]?.type
  const payload: ClientErrorEventPayload = {
    occurredAt: occurredAtOf(event),
    level: levelOf(event),
    kind,
    message: sinkText(messageOf(event), ERROR_EVENT_SINK_MAX_MESSAGE_LENGTH),
  }
  if (typeof name === 'string' && name.length > 0) payload.name = sinkText(name, MAX_TAG_VALUE_LENGTH)
  const stack = stackOf(event)
  if (stack) payload.stack = stack
  const tags = tagsOf(event)
  if (tags) payload.tags = tags
  // `request_id` rides the tag allowlist; when it is there the server gets
  // it as a tag, never as a separate field — the events carry no request
  // context of their own.
  return payload
}

/**
 * Queue one event that `beforeSend` has already scrubbed and approved.
 * Synchronous and silent: nothing here may delay or break the capture
 * pipeline. Without an admin URL the whole sink is inert (CERR-03/06), and
 * while the reporting toggle is off nothing is queued either — with the
 * POO-343 review exception: a config that cannot be READ yet (the loader
 * throws before `ensureConfigDir()`) is "not known yet", so the event is
 * queued anyway (the cap bounds it) and the flush resolves the URL lazily.
 */
export function enqueueErrorEvent(event: SinkErrorEvent): void {
  if (!sinkInitialized || !ports.isPackagedBuild()) return
  try {
    // The mirror is error-level by definition, and the RAW level decides
    // (round 2, N9): `levelOf` maps unknown levels onto 'error' for the wire
    // shape, which must not widen what the mirror admits — an event carrying
    // some other level (or none) stays RUM-only.
    const rawLevel = typeof event.level === 'string' ? event.level : undefined
    if (rawLevel !== 'error' && rawLevel !== 'fatal') return
    if (!ports.isReportingEnabled()) return
    // The same resolution the feedback flow uses — through the read-only
    // loader (an early capture must not repair config state). A readable
    // "no admin URL" ⇒ inert; an unreadable config ⇒ queue for the flush's
    // lazy re-resolution — unless that run already gave up on it (N10).
    const resolution = resolveSinkAdminUrl(ports.resolveAdminUrlReadonly)
    if (resolution.kind === 'unconfigured') return
    if (resolution.kind === 'unreadable' && adminUrlUnreadable) return
    if (resolution.kind === 'ready') {
      // A resolver that reads again re-arms the lazy retry (round 2, N10).
      unreadableUrlAttempts = 0
      adminUrlUnreadable = false
    }

    const payload = compactSinkErrorEvent(event)
    // An event that says nothing the server could group is not queued: no
    // message AND no exception type (round 3, R1 — a message-less exception
    // rides its type name, e.g. `TypeError`).
    if (payload.message.length === 0) return
    const now = Date.now()
    sweepExpiredSignatureWindows(now)
    const signature = signatureOf(payload)
    const window = signatureWindows.get(signature)
    const opensNewWindow = !window || now - window.windowStart >= SIGNATURE_WINDOW_MS
    if (opensNewWindow && signatureWindows.size >= SIGNATURE_WINDOW_LIVE_CAP) {
      // Round 2 (N8): the sweep above made room where it could; the rest is
      // the hard cap on live windows. Dropped here, counted in the record.
      recordSinkFailure({ errorCode: SIGNATURE_WINDOW_CAP_CODE, droppedEvents: 1 })
      return
    }
    if (!hasSignatureAllowance(signature, now)) return
    countSignature(signature, now)

    queue.push(payload)
    if (queue.length > ERROR_EVENT_SINK_QUEUE_LIMIT) queue.shift()
    if (queue.length >= ERROR_EVENT_SINK_FLUSH_AT) void flushErrorEventQueue()
    else armFlushTimer()
  } catch {
    // A mirror failure must never break error reporting.
  }
}

function armFlushTimer(): void {
  if (flushTimer !== undefined || queue.length === 0) return
  flushTimer = setTimeout(() => {
    flushTimer = undefined
    void flushErrorEventQueue()
  }, ERROR_EVENT_SINK_FLUSH_INTERVAL_MS)
  // A background timer must never keep the process alive past quit.
  flushTimer.unref?.()
}

/**
 * Send the queued events. Never throws, never retries a refused batch: a
 * failure drops the batch (CERR-06) and writes ONE coalescable
 * `error_event_sink_failed` record — errorCode and status from the AdminError
 * when there was one, `droppedEvents` for the batch that was lost, `rejected`
 * for events the server refused per its 202 receipt. While the toggle is off
 * the queue is dropped instead of sent (CERR-03).
 *
 * POO-343 review (P2-1): the admin-URL resolver itself is guarded — it throws
 * while the config is unreadable (`config-defaults.json` missing before
 * `ensureConfigDir()`), and an unguarded throw used to reject this promise
 * into the unhandledRejection handler, which captures (and mirrors) it again.
 * A thrown resolver rides the batch out instead: the batch goes back to the
 * front of the queue and the next timer pass retries — the first-launch
 * events are mirrored once the config exists (POO-343 review P3). Round 2
 * (N10): one `admin_url_unreadable` record when the throwing starts, and
 * after 60 failed passes the queue is dropped and the sink goes inert for
 * unreadable configs instead of retrying silently forever.
 */
export async function flushErrorEventQueue(): Promise<void> {
  if (flushing || !sinkInitialized || !ports.isPackagedBuild()) return
  flushing = true
  try {
    if (!ports.isReportingEnabled()) {
      clearErrorEventSinkQueue()
      return
    }
    while (queue.length > 0) {
      const batch = queue.splice(0, Math.min(MAX_EVENTS_PER_REQUEST, ERROR_EVENT_SINK_FLUSH_AT))
      const resolution = resolveSinkAdminUrl(ports.resolveAdminUrl)
      if (resolution.kind === 'unreadable') {
        // Config not readable yet (or broken): the batch goes back to the
        // front and this flush stops — the next timer pass retries lazily.
        // Round 2 (N10): ONE coalesced record the first time the resolver
        // throws; after 60 failed passes (≈ 10 minutes at the flush cadence)
        // the config is not coming back this run — the queue is dropped with
        // one record and the sink goes inert for unreadable configs (enqueue
        // re-arms it the moment a resolver read succeeds again).
        queue.unshift(...batch)
        unreadableUrlAttempts += 1
        if (unreadableUrlAttempts === 1) {
          recordSinkFailure({ errorCode: UNREADABLE_URL_FAILURE_CODE })
        }
        if (unreadableUrlAttempts >= UNREADABLE_URL_GIVE_UP_AFTER) {
          const dropped = queue.length
          queue = []
          adminUrlUnreadable = true
          recordSinkFailure({ errorCode: UNREADABLE_URL_FAILURE_CODE, droppedEvents: dropped })
        }
        return
      }
      unreadableUrlAttempts = 0
      if (resolution.kind === 'unconfigured') {
        // Went inert between enqueue and flush: the batch is dropped, the
        // diagnostic record explains why nothing reached the server.
        recordSinkFailure({ errorCode: 'VALIDATION_ERROR', droppedEvents: batch.length })
        continue
      }
      try {
        const receipt = await ports.submitClientErrors(resolution.url, batch)
        // The 202 receipt counts events the server refused; they are lost
        // too (never retried) and get their own record with their own field.
        if (receipt.rejected > 0) recordSinkFailure({ rejected: receipt.rejected })
      } catch (error) {
        const adminError = error as { errorCode?: unknown; status?: unknown }
        const errorCode = typeof adminError?.errorCode === 'string' ? adminError.errorCode : SINK_LOCAL_FAILURE_CODE
        const status = typeof adminError?.status === 'number' ? adminError.status : undefined
        recordSinkFailure({ errorCode, status, droppedEvents: batch.length })
      }
    }
  } finally {
    flushing = false
    armFlushTimer()
  }
}

/**
 * One record per dropped or refused batch, through the coalescing gate. The
 * field names are the sink's own (POO-343 review P3): `droppedEvents` is the
 * batch that was lost with a failed flush, `rejected` the events the server
 * refused per its 202 receipt. `suppressedCount` stays reserved for the
 * diagnostic log's coalescer closure records (the count of folded identical
 * records) — the sink never writes it.
 */
function recordSinkFailure(fields: { errorCode?: string; status?: number; rejected?: number; droppedEvents?: number }): void {
  try {
    writeDiagEvent({
      event: 'error_event_sink_failed',
      ...(fields.errorCode !== undefined ? { errorCode: fields.errorCode } : {}),
      ...(typeof fields.status === 'number' ? { status: fields.status } : {}),
      ...(typeof fields.rejected === 'number' && fields.rejected > 0 ? { rejected: fields.rejected } : {}),
      ...(typeof fields.droppedEvents === 'number' && fields.droppedEvents > 0 ? { droppedEvents: fields.droppedEvents } : {}),
    })
  } catch {
    // The diagnostic log is best-effort too.
  }
}
