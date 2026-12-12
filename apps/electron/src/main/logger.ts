import log from 'electron-log/main'
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import type {
  MessagingLogContext,
  MessagingLogMeta,
  MessagingLogger,
} from '@polo-ai/messaging-gateway'
// POO-343: the production error-log mirror writes into the diagnostic log.
import { writeDiagEvent } from '@polo-ai/shared/diagnostics'
import {
  pathlessDiagSummary,
  redactDeep,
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
 *   directly and never reaches `logData`. Wrapping `logData` mirrors exactly
 *   the main process's own calls and makes forged IPC traffic invisible to
 *   the mirror by construction.
 *
 * The mirror never throws and never recurses: the diagnostic writer does not
 * call electron-log, and a guard flag breaks any accidental re-entry. Every
 * failure inside the mirror is silent — it must not change the log call.
 */
let loggedErrorMirrorInstalled = false
let mirroringLoggedError = false

/** A subset of the electron-log `LogMessage` the mirror reads. */
interface ElectronLogMessageLike {
  data?: unknown[]
  level?: string
  scope?: string
}

/**
 * POO-343 review (P1-2): a UUID-shaped run — session ids, workspace ids, pane
 * ids ride main-process error lines (`[browser-pane] navigate failed for
 * <id>: …`). Masked before the scrub; the opaque-run rules cannot see them
 * (the hyphens break every run).
 */
const LOGGED_ERROR_UUID_PATTERN = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g

/**
 * The most a non-Error object argument may contribute to the summary before
 * the final scrub, and the most own enumerable entries of it that are read —
 * the stringify input is bounded before stringifying (POO-343 review P1-2),
 * so a huge payload argument costs neither the stringify nor the log.
 */
const MAX_OBJECT_SUMMARY_CHARS = 300
const MAX_OBJECT_SUMMARY_KEYS = 8

function maskUuids(value: string): string {
  return value.replace(LOGGED_ERROR_UUID_PATTERN, '[UUID]')
}

/**
 * A shallow, bounded projection of a non-Error object argument. Plain objects
 * and arrays keep their first entries; anything else (a promise, a class
 * instance) is handed to `JSON.stringify` as-is — a promise serializes to
 * `{}`, so the arbitrary rejection-reason argument stays a bounded stub.
 */
function boundedSummaryObject(item: object): unknown {
  if (Array.isArray(item)) return item.slice(0, MAX_OBJECT_SUMMARY_KEYS)
  const out: Record<string, unknown> = {}
  let kept = 0
  for (const [key, value] of Object.entries(item)) {
    if (kept >= MAX_OBJECT_SUMMARY_KEYS) break
    out[key] = value
    kept += 1
  }
  return out
}

/**
 * One summary part for one log argument, built only from shapes the
 * diagnostic log may hold (POO-222):
 * - an `Error` contributes `name: message` through the path rule — an fs
 *   failure's message keeps the errno/syscall vocabulary and loses the file
 *   path (`packages/server-core`'s readFile failures);
 * - a string argument goes through the path rule, UUID masking and the
 *   scrub — a browsed URL or a path argument cannot survive (`[omitted]`);
 * - any other non-null argument is stringified through `redactDeep` —
 *   a key that names a credential (`userPassword`, `botToken`) is replaced
 *   whole, whatever its value — from a bounded input into a bounded output.
 * Returns `undefined` when the argument contributes nothing.
 */
function summaryPartOf(item: unknown): string | undefined {
  if (item instanceof Error) {
    return pathlessDiagSummary(`${item.name}: ${item.message}`, item)
  }
  if (typeof item === 'string') {
    const pathless = pathlessDiagSummary(item, undefined)
    return pathless.length > 0 ? maskUuids(pathless) : undefined
  }
  if (item === null || item === undefined) return undefined
  try {
    const json = JSON.stringify(redactDeep(boundedSummaryObject(item as object)))
    if (typeof json !== 'string' || json.length === 0) return undefined
    return maskUuids(json.length > MAX_OBJECT_SUMMARY_CHARS ? `${json.slice(0, MAX_OBJECT_SUMMARY_CHARS)}…` : json)
  } catch {
    return '[unserializable]'
  }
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
 */
export interface LoggedErrorMirrorTarget {
  logData?: (data: unknown[], options?: { level?: string; scope?: string }) => void
}

/**
 * Install the mirror exactly once, wrapping `logData` — the seam the IPC
 * handler never calls (see the module comment). Exported so the test can
 * install it against a mocked logger; the module scope installs it at import
 * time in non-debug mode only.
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
  target.logData = (data, options) => {
    mirrorLoggedError({ data, level: options?.level, scope: options?.scope })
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
export const messagingGatewayLogPath = join(homedir(), '.polo-ai', 'logs', 'messaging-gateway.log')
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
