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
import { scrubDiagString } from '@polo-ai/shared/diagnostics/sanitize'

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
 * The mirror is installed at `processMessage`, not through `log.hooks.push`:
 * hooks run inside electron-log's per-transport loop
 * (`node_modules/electron-log/src/core/logger.js`, the `hooks.reduce` sits in
 * the `for (const [transName, transFn] of this.transportEntries(...))` loop),
 * and in production every transport of the main logger is disabled above
 * (`file.level = false`, `console.level = false`, the ipc transport resolves
 * to `false` when packaged, remote ships disabled) — a hook would never
 * fire. `processMessage` is the single entry every scoped and unscoped call
 * funnels through (`logData`), regardless of transports. One wrapper, once.
 *
 * The mirror never throws and never recurses: the diagnostic writer does not
 * call electron-log, and a guard flag breaks any accidental re-entry. Every
 * failure inside the mirror is silent — it must not change the log call.
 */
let loggedErrorMirrorInstalled = false
let mirroringLoggedError = false

/** The shape electron-log hands a hook (a subset of `LogMessage`). */
interface ElectronLogMessageLike {
  data?: unknown[]
  level?: string
  scope?: string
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
        parts.push(`${item.name}: ${item.message}`)
        continue
      }
      if (typeof item === 'string') {
        parts.push(item)
        continue
      }
      if (item !== undefined && item !== null) {
        try { parts.push(JSON.stringify(item)) } catch { parts.push('[unserializable]') }
      }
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
 * Install the mirror exactly once, wrapping `processMessage`. Exported so
 * the test can install it against a mocked logger; the module scope installs
 * it at import time in non-debug mode only.
 */
export function installLoggedErrorMirror(target: { processMessage: (message: ElectronLogMessageLike, options?: unknown) => void }): void {
  if (loggedErrorMirrorInstalled) return
  loggedErrorMirrorInstalled = true
  const previousProcessMessage = target.processMessage.bind(target)
  target.processMessage = (message: ElectronLogMessageLike, options?: unknown) => {
    mirrorLoggedError(message)
    previousProcessMessage(message, options)
  }
}

if (!isDebugMode) {
  installLoggedErrorMirror(log as unknown as { processMessage: (message: ElectronLogMessageLike, options?: unknown) => void })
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
