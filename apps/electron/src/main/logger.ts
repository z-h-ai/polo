import log from 'electron-log/main'
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  MessagingLogContext,
  MessagingLogMeta,
  MessagingLogger,
} from '@polo-ai/messaging-gateway'
// POO-343: the production error-log mirror writes into the diagnostic log.
import { writeDiagEvent } from '@polo-ai/shared/diagnostics'
import { CONFIG_DIR } from '@polo-ai/shared/config/paths'
import {
  isSensitiveKey,
  pathlessDiagSummary,
  scrubDiagString,
} from '@polo-ai/shared/diagnostics/sanitize'

/**
 * Resolve debug mode deterministically across runtimes.
 *
 * Priority:
 * 1) --debug flag always enables debug mode
 * 2) POLO_AI_IS_PACKAGED env (when explicitly set)
 * 3) Electron runtime heuristic (defaultApp => dev, otherwise packaged)
 * 4) Non-Electron runtimes default to debug mode (headless Bun / node --check)
 */
function resolveDebugMode(): boolean {
  if (process.argv.includes('--debug')) return true

  const packagedEnv = process.env.POLO_AI_IS_PACKAGED
  if (packagedEnv === 'true') return false
  if (packagedEnv === 'false') return true

  const isElectronRuntime = typeof process.versions?.electron === 'string'
  if (isElectronRuntime) {
    if (process.defaultApp) return true
    return false
  }

  return true
}

export const isDebugMode = resolveDebugMode()

// Configure transports based on debug mode
if (isDebugMode) {
  // JSON format for file (agent-parseable)
  // Note: format expects (params: FormatParams) => any[], where params.message has the LogMessage fields
  log.transports.file.format = ({ message }) => [
    JSON.stringify({
      timestamp: message.date.toISOString(),
      level: message.level,
      scope: message.scope,
      message: message.data,
    }),
  ]

  log.transports.file.maxSize = 5 * 1024 * 1024 // 5MB

  // Console output in debug mode with readable format
  // Note: format must return an array - electron-log's transformStyles calls .reduce() on it
  log.transports.console.format = ({ message }) => {
    const scope = message.scope ? `[${message.scope}]` : ''
    const level = message.level.toUpperCase().padEnd(5)
    const data = message.data
      .map((d: unknown) => (typeof d === 'object' ? JSON.stringify(d) : String(d)))
      .join(' ')
    return [`${message.date.toISOString()} ${level} ${scope} ${data}`]
  }
  log.transports.console.level = 'debug'
} else {
  // Disable file and console transports in production
  log.transports.file.level = false
  log.transports.console.level = false
}

// Export scoped loggers for different modules
export const mainLog = log.scope('main')
export const sessionLog = log.scope('session')
export const handlerLog = log.scope('handler')
export const windowLog = log.scope('window')
export const agentLog = log.scope('agent')
export const searchLog = log.scope('search')

/**
 * POO-343: mirror error-level main-process log entries into the diagnostic
 * log, production builds only (CERR-07). POO-222 keeps production from
 * writing the debug file log, so an `error` line would otherwise vanish with
 * the process; the diagnostic log is the one log production keeps. warn and
 * info are never mirrored, and in debug mode the debug log already holds
 * everything — there the behavior is unchanged.
 *
 * The mirror is installed at `logData`, not through `log.hooks.push` and not
 * at `processMessage`:
 * - hooks run inside electron-log's per-transport loop
 *   (`node_modules/electron-log/src/core/logger.js`, the `hooks.reduce` sits
 *   in the `for (const [transName, transFn] of this.transportEntries(...))`
 *   loop), and in production every transport of the main logger is disabled
 *   above (`file.level = false`, `console.level = false`, the ipc transport
 *   resolves to `false` when packaged, remote ships disabled) — a hook would
 *   never fire.
 * - `processMessage` is fed by electron-log's IPC handler
 *   (`node_modules/electron-log/src/main/index.js`) with whatever a renderer
 *   page chose to send — level, scope and all — so a page could mint
 *   `logged_error` records with a forged scope (POO-343 review P2-2). Every
 *   MAIN-origin call funnels through `logData` (the scope factory calls
 *   `logger.logData(d, { level, scope })`, the error handler calls
 *   `this.error` → `logData`); the IPC handler calls `processMessage`
 *   directly. Wrapping `logData` mirrors exactly the main process's own
 *   calls — with one exception the round-2 review found (N2): the
 *   `{ cmd: 'errorHandler', … }` IPC command reaches `logData` through
 *   `errorHandler.handle`, so the install brackets that handler too and the
 *   mirror skips what it emits from the RENDERER process (round 3, R3: the
 *   handler also serves electron-log's own main-process catchers — those
 *   must keep mirroring, so the skip keys on `details.processType`).
 *
 * The mirror never throws and never recurses: the diagnostic writer does not
 * call electron-log, and a guard flag breaks any accidental re-entry. Every
 * failure inside the mirror is silent — it must not change the log call.
 */
let loggedErrorMirrorInstalled = false
let mirroringLoggedError = false

/**
 * POO-343 review round 2 (N2): electron-log's IPC `errorHandler` command —
 * the `{ cmd: 'errorHandler', error, errorName }` message a page sends —
 * runs `processMessage` → `errorHandler.handle` → `logFn` → `this.error` →
 * `logData`, so a page-crafted error object minted a `logged_error` record
 * through the `logData` seam. While the wrapped `handle` runs a
 * RENDERER-originated error, this flag holds and the mirror skips; round 3
 * (R3): the same `handle` also serves electron-log's own main-process
 * catchers (`handleError`/`handleRejection` call it with no `processType`,
 * which defaults to 'browser' inside handle), and those MUST mirror — so
 * the flag is keyed on `details.processType === 'renderer'`, the value
 * electron-log's Logger sets only on the IPC command path
 * (`core/Logger.js` processMessage). electron-log's own error-dialog
 * behaviour is untouched (the original handle is kept and called).
 */
let mirroringRendererError = false

/** A subset of the electron-log `LogMessage` the mirror reads. */
interface ElectronLogMessageLike {
  data?: unknown[]
  level?: string
  scope?: string
}

/**
 * The electron-log error handler the mirror must not mirror through (round 2,
 * N2). Present on every Logger `createDefaultLogger` builds.
 */
interface ElectronLogErrorHandlerLike {
  handle?: (error: unknown, details?: unknown) => void
}

/**
 * POO-343 review (P1-2): a UUID-shaped run — session ids, workspace ids, pane
 * ids ride main-process error lines (`[browser-pane] navigate failed for
 * <id>: …`). Masked before the scrub; the opaque-run rules cannot see them
 * (the hyphens break every run).
 */
const LOGGED_ERROR_UUID_PATTERN = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g

/**
 * The most own enumerable entries a non-Error object argument contributes —
 * the projection stops there, and enumeration is lazy, so a huge payload is
 * never walked (POO-343 review round 2, N3: the round-1 `redactDeep` +
 * `JSON.stringify` pass walked and serialized whole nested values — 200,000
 * items took ~490 ms synchronously on the main process).
 */
const MAX_OBJECT_SUMMARY_KEYS = 8

/**
 * Round 3 (R2): a KEY is not trusted either — it may be a file path or a
 * person's name, and keys are printed verbatim today. Only identifier-shaped
 * keys are printed as-is; every other own key collapses to the `[key]`
 * placeholder. Sensitive key NAMES keep the whole-value `[REDACTED]` rule
 * (`isSensitiveKey`) unchanged.
 */
const OBJECT_KEY_IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/

function renderObjectKey(key: string): string {
  return OBJECT_KEY_IDENTIFIER_PATTERN.test(key) ? key : '[key]'
}

function maskUuids(value: string): string {
  return value.replace(LOGGED_ERROR_UUID_PATTERN, '[UUID]')
}

/**
 * One value of a projected object argument, rendered from shapes the
 * diagnostic log may hold only: an `Error` keeps its pathless `name:
 * message` (errno vocabulary, no path, no stack), a string goes through the
 * path rule, the UUID mask and the scrub, primitives render verbatim, and
 * every nested container renders as its kind — no walk, no serialization
 * (round 2, N1/N3). A credential-named KEY replaces its value whole before
 * this runs (`isSensitiveKey`, the rule `redactDeep` applies at depth).
 */
function summaryValueOf(value: unknown): string | undefined {
  if (value === null) return 'null'
  if (typeof value === 'string') {
    const pathless = pathlessDiagSummary(value, undefined)
    return pathless.length > 0 ? scrubDiagString(maskUuids(pathless)) : undefined
  }
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : undefined
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  if (value instanceof Error) {
    return pathlessDiagSummary(`${value.name}: ${value.message}`, value)
  }
  return Array.isArray(value) ? '[array]' : '[object]'
}

/**
 * The shallow projection of a non-Error object argument (round 2, N1): key
 * names plus primitive values only, enumerated lazily and stopped at the
 * bound. `{ path, cwd }`, `{ source, error }` and a deep nested payload all
 * render without any path, home fragment or stack, in bounded time.
 */
function renderObjectSummary(item: object): string {
  const parts: string[] = []
  // `isIndex` marks the array branch: an array's key is this loop's own
  // `String(index)` — generated at this call site, never user data, so it can
  // carry no path or person name and the round-3 R2 identifier-shape rule
  // (`renderObjectKey`) does not apply to it. Collapsing indices to `[key]`
  // would lose the positional information (`[[key]=alpha]` vs `[0=alpha]`).
  const push = (key: string, value: unknown, isIndex: boolean = false): void => {
    try {
      const rendered = isSensitiveKey(key) ? '[REDACTED]' : summaryValueOf(value)
      if (rendered !== undefined) parts.push(`${isIndex ? key : renderObjectKey(key)}=${rendered}`)
    } catch {
      // A throwing getter contributes nothing.
    }
  }
  if (Array.isArray(item)) {
    const limit = Math.min(item.length, MAX_OBJECT_SUMMARY_KEYS)
    for (let index = 0; index < limit; index += 1) push(String(index), item[index], true)
  } else {
    for (const key in item) {
      if (parts.length >= MAX_OBJECT_SUMMARY_KEYS) break
      if (!Object.prototype.hasOwnProperty.call(item, key)) continue
      push(key, (item as Record<string, unknown>)[key])
    }
  }
  if (parts.length === 0) return Array.isArray(item) ? '[array]' : '[object]'
  return Array.isArray(item) ? `[${parts.join(' ')}]` : `{${parts.join(' ')}}`
}

/**
 * One summary part for one log argument, built only from shapes the
 * diagnostic log may hold (POO-222):
 * - an `Error` contributes `name: message` through the path rule — an fs
 *   failure's message keeps the errno/syscall vocabulary and loses the file
 *   path (`packages/server-core`'s readFile failures);
 * - a string argument goes through the path rule, UUID masking and the
 *   scrub — a browsed URL or a path argument cannot survive (`[omitted]`);
 * - any other non-null argument renders through the shallow projection
 *   (`renderObjectSummary`) — key names plus primitives, never a walk.
 * Returns `undefined` when the argument contributes nothing.
 */
function summaryPartOf(item: unknown): string | undefined {
  if (item instanceof Error) {
    return pathlessDiagSummary(`${item.name}: ${item.message}`, item)
  }
  if (typeof item === 'string') {
    const pathless = pathlessDiagSummary(item, undefined)
    return pathless.length > 0 ? scrubDiagString(maskUuids(pathless)) : undefined
  }
  if (item === null || item === undefined) return undefined
  // Round 3 (R4): a top-level number or boolean is a shape the diagnostic
  // log may hold verbatim (`mainLog.error('exit code', 137, true)` used to
  // render both as `[object]`) — the same rule `summaryValueOf` applies to
  // primitive values, and a non-finite number contributes nothing. The
  // scrub's cap still bounds the summary it lands in.
  if (typeof item === 'number') return Number.isFinite(item) ? String(item) : undefined
  if (typeof item === 'boolean') return String(item)
  return renderObjectSummary(item)
}

/**
 * One `logged_error` diagnostic record for an error-level entry: the scope,
 * the first `Error`'s `code` when it carries one, and a scrubbed, truncated
 * summary (`scrubDiagString` redacts and caps at 200 characters — the same
 * bound the diagnostic log applies to every string field). Never throws.
 */
function mirrorLoggedError(message: ElectronLogMessageLike): void {
  if (mirroringLoggedError) return
  mirroringLoggedError = true
  try {
    if (message.level !== 'error') return
    const data = Array.isArray(message.data) ? message.data : []
    let errorCode: string | undefined
    const parts: string[] = []
    for (const item of data) {
      if (item instanceof Error) {
        const code = (item as { code?: unknown }).code
        if (!errorCode && typeof code === 'string' && code.length > 0) errorCode = code
      }
      const part = summaryPartOf(item)
      if (part !== undefined) parts.push(part)
    }
    // `scrubDiagString` is the ≤ 200-character bound (it redacts first, then
    // truncates with an ellipsis); an empty entry mirrors nothing.
    const errorSummary = scrubDiagString(parts.join(' ').slice(0, 2000))
    if (errorSummary.length === 0) return
    writeDiagEvent({
      event: 'logged_error',
      ...(typeof message.scope === 'string' && message.scope.length > 0 ? { scope: message.scope } : {}),
      ...(errorCode !== undefined ? { errorCode: scrubDiagString(errorCode) } : {}),
      errorSummary,
    })
  } catch {
    // A mirror failure must never surface, let alone break the log call.
  } finally {
    mirroringLoggedError = false
  }
}

/**
 * The shape the mirror wraps: electron-log's Logger exposes `logData` (bound
 * in its constructor), and the scope factory plus every level method call it.
 * `errorHandler` is the error handler every `createDefaultLogger` builds —
 * the IPC `errorHandler` command funnels through its `handle` into `logData`
 * (round 2, N2).
 */
export interface LoggedErrorMirrorTarget {
  logData?: (data: unknown[], options?: { level?: string; scope?: string }) => void
  errorHandler?: ElectronLogErrorHandlerLike
}

/**
 * Install the mirror exactly once, wrapping `logData` — the seam the plain
 * IPC log message never calls (see the module comment) — and bracketing
 * `errorHandler.handle`, the one IPC path that DOES reach `logData`, with the
 * renderer-originated flag. Exported so the test can install it against a
 * mocked or real logger; the module scope installs it at import time in
 * non-debug mode only.
 *
 * POO-343 review (P3): a missing seam — electron-log's shape changed — must
 * disable the mirror, never crash the import that runs at startup. Returns
 * whether the mirror was installed.
 */
export function installLoggedErrorMirror(target: LoggedErrorMirrorTarget): boolean {
  if (loggedErrorMirrorInstalled) return true
  const previousLogData = target.logData
  if (typeof previousLogData !== 'function') return false
  loggedErrorMirrorInstalled = true
  // Round 2 (N2): the `{ cmd: 'errorHandler', … }` IPC command runs
  // `errorHandler.handle` → `logFn` → `this.error` → `logData`. Bracket the
  // original handle (dialog behaviour included) so nothing a RENDERER
  // reports through it is mirrored — keyed on `details.processType`, which
  // electron-log's Logger sets to 'renderer' only on that IPC path (round 3,
  // R3): the main-process catchers call the same handle without a
  // processType and keep mirroring. A logger without the handler simply has
  // no such path.
  const errorHandler = target.errorHandler
  if (errorHandler && typeof errorHandler.handle === 'function') {
    const previousHandle = errorHandler.handle.bind(errorHandler)
    errorHandler.handle = (error, details) => {
      const detailsShape = details as { processType?: unknown } | null | undefined
      if (detailsShape?.processType !== 'renderer') {
        previousHandle(error, details)
        return
      }
      mirroringRendererError = true
      try {
        previousHandle(error, details)
      } finally {
        mirroringRendererError = false
      }
    }
  }
  target.logData = (data, options) => {
    if (!mirroringRendererError) {
      mirrorLoggedError({ data, level: options?.level, scope: options?.scope })
    }
    previousLogData.call(target, data, options)
  }
  return true
}

if (!isDebugMode) {
  installLoggedErrorMirror(log as unknown as LoggedErrorMirrorTarget)
}

/**
 * Dedicated messaging gateway log.
 *
 * Kept outside the Electron-managed logs folder so messaging issues can be
 * inspected independently at a stable path across debug and production builds.
 */
// 跟随配置目录（POO-551），未设置时仍是 ~/.polo-ai
export const messagingGatewayLogPath = join(CONFIG_DIR, 'logs', 'messaging-gateway.log')
const messagingGatewayBackupPath = `${messagingGatewayLogPath}.1`
const MESSAGING_LOG_MAX_BYTES = 5 * 1024 * 1024 // 5MB

function ensureMessagingLogDir(): void {
  mkdirSync(dirname(messagingGatewayLogPath), { recursive: true })
}

function rotateMessagingLogIfNeeded(nextLineBytes: number): void {
  if (!existsSync(messagingGatewayLogPath)) return
  try {
    const currentSize = statSync(messagingGatewayLogPath).size
    if (currentSize + nextLineBytes <= MESSAGING_LOG_MAX_BYTES) return
    if (existsSync(messagingGatewayBackupPath)) {
      rmSync(messagingGatewayBackupPath, { force: true })
    }
    renameSync(messagingGatewayLogPath, messagingGatewayBackupPath)
  } catch (error) {
    mainLog.warn('[messaging-gateway] failed to rotate dedicated log file', normalizeLogValue(error))
  }
}

function normalizeLogValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[truncated]'
  if (value instanceof Error) {
    const out: Record<string, unknown> = {
      name: value.name,
      message: value.message,
    }
    const code = (value as { code?: unknown }).code
    if (code !== undefined) out.code = code
    const cause = (value as { cause?: unknown }).cause
    if (cause !== undefined) out.cause = normalizeLogValue(cause, depth + 1)
    if (value.stack) out.stack = value.stack
    return out
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeLogValue(item, depth + 1))
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, inner] of Object.entries(value)) {
      out[key] = normalizeLogValue(inner, depth + 1)
    }
    return out
  }
  return value
}

function normalizeMeta(meta?: MessagingLogMeta): Record<string, unknown> {
  if (!meta) return {}
  const normalized = normalizeLogValue(meta)
  return normalized && typeof normalized === 'object' && !Array.isArray(normalized)
    ? normalized as Record<string, unknown>
    : { meta: normalized }
}

function writeMessagingGatewayLog(
  level: 'info' | 'warn' | 'error',
  context: MessagingLogContext,
  message: string,
  meta?: MessagingLogMeta,
): void {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    scope: 'messaging-gateway',
    ...context,
    ...normalizeMeta(meta),
    message,
  }

  const line = JSON.stringify(entry) + '\n'
  try {
    ensureMessagingLogDir()
    rotateMessagingLogIfNeeded(Buffer.byteLength(line))
    appendFileSync(messagingGatewayLogPath, line, 'utf8')
  } catch (error) {
    mainLog.warn('[messaging-gateway] failed to write dedicated log entry', {
      error: normalizeLogValue(error),
      attemptedEntry: entry,
    })
  }

  if (level === 'error') {
    mainLog.error('[messaging-gateway]', message, entry)
  } else if (level === 'warn') {
    mainLog.warn('[messaging-gateway]', message, entry)
  } else if (isDebugMode) {
    mainLog.info('[messaging-gateway]', message, entry)
  }
}

class StructuredMessagingGatewayLogger implements MessagingLogger {
  constructor(private readonly context: MessagingLogContext = {}) {}

  child(context: MessagingLogContext): MessagingLogger {
    return new StructuredMessagingGatewayLogger({
      ...this.context,
      ...context,
    })
  }

  info(message: string, meta?: MessagingLogMeta): void {
    writeMessagingGatewayLog('info', this.context, message, meta)
  }

  warn(message: string, meta?: MessagingLogMeta): void {
    writeMessagingGatewayLog('warn', this.context, message, meta)
  }

  error(message: string, meta?: MessagingLogMeta): void {
    writeMessagingGatewayLog('error', this.context, message, meta)
  }
}

export const messagingGatewayLog: MessagingLogger = new StructuredMessagingGatewayLogger({
  component: 'root',
})

/**
 * Get the path to the current Electron main log file.
 * Returns undefined if file logging is disabled.
 */
export function getLogFilePath(): string | undefined {
  if (!isDebugMode) return undefined
  return log.transports.file.getFile()?.path
}

export function getMessagingGatewayLogFilePath(): string {
  return messagingGatewayLogPath
}

export default log
