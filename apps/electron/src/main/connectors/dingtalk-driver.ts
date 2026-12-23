/**
 * POO-486 U3 — the DingTalk connector driver (Electron main only).
 *
 * Everything DingTalk rides the BUNDLED dws binary (resources/bin/<platformKey>/dws,
 * downloaded by scripts/build/common.ts downloadDwsCli from the official
 * `dingtalk-workspace-cli` npm package). The CLI is spawned with an
 * INSTANCE-ISOLATED environment: HOME and XDG_CONFIG_HOME point into
 * `~/.polo-ai/connectors/dingtalk-home/<instanceKey>/`, so two spaces never
 * share tokens and a user-installed CLI's login is never touched.
 *
 * Connect flow (official dws `auth login --device`, the device-code mode for
 * headless environments — README「开始使用」):
 *   1. `auth login --device` runs in the foreground; the verification URL is
 *      lifted off its stdout and handed to the caller (the system browser
 *      opens it; the user confirms on their phone/desktop DingTalk).
 *   2. While it runs, `auth status --readonly --format json` is polled every
 *      2.5s (the documented concurrent-polling mode: no auth lock, no network
 *      validation, no credential writes) until `authenticated` is true.
 *   3. 审批卡住态: when the org hasn't enabled CLI access the flow parks on
 *      「立即申请 → 管理员卡片一键审批」. The driver recognizes that state
 *      from the CLI's stream (keyword scan, tolerant) and fires the
 *      onAdminPending hook — the card shows an explicit「等待管理员确认」
 *      state line with forwardable copy text, and the polling CONTINUES so
 *      an approval flips the card green WITHOUT any user action in Polo.
 *   4. Outcomes are enumerated: 'connected' | 'cancelled' (user) | 'failed'
 *      (admin_pending / cli_error / spawn_failed / timeout). Cancellation and
 *      the 45-minute hard deadline both end with the CLI child killed and the
 *      instance back to「未连接」— the handler owns the row/push updates and
 *      the diag analytics (start/finish/duration).
 *
 * The CLI subprocess is the ONLY state carrier: there is no daemon to leak.
 * Every entry point kills its child on exit, and disconnect removes the whole
 * instance config directory (scorched earth — tokens live only there; dws
 * additionally persists into the OS keychain, which is per-user device state).
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_DIR } from '@polo-ai/shared/config/paths'
import { connectorInstanceKey } from '@polo-ai/shared/connectors'

/** One-shot CLI invocations (auth status / doc search / doc read) get this long. */
const CLI_RUN_TIMEOUT_MS = 60_000
/** Same cadence as the Feishu driver: poll authorization status every 2–3 seconds. */
export const DINGTALK_AUTH_POLL_INTERVAL_MS = 2_500
/** Same hard deadline as the Feishu driver (spec §5.1): 45 minutes per session. */
export const DINGTALK_CONNECT_HARD_DEADLINE_MS = 45 * 60 * 1_000

/** Every way a connect attempt can end without 'connected'. */
export type DingtalkConnectFailure =
  | 'user_cancelled'
  | 'timeout'
  | 'admin_pending'
  | 'cli_error'
  | 'spawn_failed'

export type DingtalkConnectOutcome =
  | { outcome: 'connected'; durationMs: number }
  | { outcome: 'cancelled'; reason: Extract<DingtalkConnectFailure, 'user_cancelled'>; durationMs: number }
  | { outcome: 'failed'; reason: Exclude<DingtalkConnectFailure, 'user_cancelled'>; message?: string; durationMs: number }

export interface DingtalkConnectHooks {
  /** Fired once, when `auth login --device` surfaces the verification URL. */
  onVerificationUrl?: (url: string) => void
  /**
   * Fired when the stream shows the「待管理员审批」state. May fire again on
   * later polls; the handler keeps the card's wait line up while it holds.
   */
  onAdminPending?: () => void
}

export interface DingtalkConnectSession {
  /** Settles exactly once, with the terminal outcome. */
  done: Promise<DingtalkConnectOutcome>
  /** Idempotent; resolves the done promise with 'cancelled'. */
  cancel(): void
}

export interface DingtalkSearchHit {
  title: string
  url?: string
  snippet?: string
}

export interface DingtalkSearchResult {
  hits: DingtalkSearchHit[]
}

export interface DingtalkFetchResult {
  title?: string
  url?: string
  markdown: string
}

export interface DingtalkDriverOptions {
  /**
   * Directory that contains `resources/bin/<platformKey>/dws`. Defaults to
   * the main-process resources base (POLO_AI_RESOURCES_BASE, set at boot);
   * tests inject a temp dir and a fake CLI through `cliPathOverride`.
   */
  resourcesBase?: string
  /** Absolute CLI path override (tests point this at fake shell scripts). */
  cliPathOverride?: string
  /** Poll cadence override for tests (production: DINGTALK_AUTH_POLL_INTERVAL_MS). */
  authPollIntervalMs?: number
  now?: () => number
}

const PLATFORM_KEY = `${process.platform}-${process.arch}`

/** `~/.polo-ai/connectors/dingtalk-home/<fs-safe instanceKey>/`. */
const DINGTALK_HOME_ROOT = join(CONFIG_DIR, 'connectors', 'dingtalk-home')

/**
 * Instance keys contain '::' (accountId::productSpaceId::dingtalk) — same
 * filesystem-safety discipline as the Feishu driver: the URI-encoded key when
 * it fits, a hash otherwise. Both are injective.
 */
export function dingtalkHomeDirName(instanceKey: string): string {
  const encoded = encodeURIComponent(instanceKey)
  if (encoded.length <= 200 && !encoded.includes('/')) return encoded
  return `h-${Buffer.from(instanceKey, 'utf-8').toString('base64url').slice(0, 43)}`
}

export class DingtalkConnectorDriver {
  private readonly options: DingtalkDriverOptions
  /** 发起白名单: at most ONE live connect session per instance. */
  private readonly activeSessions = new Map<string, DingtalkConnectSessionImpl>()

  constructor(options: DingtalkDriverOptions = {}) {
    this.options = options
  }

  /** Absolute path of the bundled CLI (overridable for fakes). */
  resolveCliPath(): string {
    if (this.options.cliPathOverride) return this.options.cliPathOverride
    const resourcesBase = this.options.resourcesBase
      ?? process.env.POLO_AI_RESOURCES_BASE
      ?? join(process.cwd(), 'apps', 'electron')
    return join(resourcesBase, 'resources', 'bin', PLATFORM_KEY, process.platform === 'win32' ? 'dws.exe' : 'dws')
  }

  /** The instance-isolated HOME/XDG_CONFIG_HOME directory for one scope. */
  instanceHomeDir(accountId: string, productSpaceId: string): string {
    const key = connectorInstanceKey(accountId, productSpaceId, 'dingtalk')
    return join(DINGTALK_HOME_ROOT, dingtalkHomeDirName(key))
  }

  /**
   * Start ONE device-code connect session for the scope. Throws
   * CONNECT_SESSION_EXISTS when a session is already live (发起白名单).
   */
  startConnect(
    accountId: string,
    productSpaceId: string,
    hooks: DingtalkConnectHooks = {},
  ): DingtalkConnectSession {
    const key = connectorInstanceKey(accountId, productSpaceId, 'dingtalk')
    const existing = this.activeSessions.get(key)
    if (existing) throw new Error('CONNECT_SESSION_EXISTS')

    const cliPath = this.resolveCliPath()
    if (!existsSync(cliPath)) {
      throw new Error('CONNECT_CLI_MISSING')
    }

    const session = new DingtalkConnectSessionImpl(() => this.activeSessions.delete(key))
    this.activeSessions.set(key, session)
    void this.runConnectFlow(session, cliPath, accountId, productSpaceId, hooks)
    return session
  }

  /** True while a device-code session is live for the scope. */
  hasActiveSession(accountId: string, productSpaceId: string): boolean {
    const key = connectorInstanceKey(accountId, productSpaceId, 'dingtalk')
    return this.activeSessions.has(key)
  }

  /** Cancel any live session for the scope (no-op when none). */
  cancelActiveSession(accountId: string, productSpaceId: string): void {
    const key = connectorInstanceKey(accountId, productSpaceId, 'dingtalk')
    this.activeSessions.get(key)?.cancel()
  }

  /** Remove the instance config directory (disconnect = scorched earth). */
  removeInstanceHome(accountId: string, productSpaceId: string): void {
    this.cancelActiveSession(accountId, productSpaceId)
    const home = this.instanceHomeDir(accountId, productSpaceId)
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      // Best-effort: a locked dir must not fail the disconnect itself.
    }
  }

  /** `auth status --readonly --format json` against the instance's own config. */
  async isAuthorized(accountId: string, productSpaceId: string): Promise<boolean> {
    const result = await this.runCli(accountId, productSpaceId, ['auth', 'status', '--readonly', '--format', 'json'])
    if (!result.ok) return false
    return parseDingtalkAuthStatusAuthorized(result.stdout)
  }

  /** `doc search --query <q> --format json` — the user's own readable docs. */
  async search(accountId: string, productSpaceId: string, query: string): Promise<DingtalkSearchResult> {
    const result = await this.runCli(accountId, productSpaceId, ['doc', 'search', '--query', query, '--format', 'json'])
    if (!result.ok) throw new Error('CONNECT_FETCH_FAILED')
    return { hits: parseDingtalkSearchEnvelope(result.stdout) }
  }

  /** `doc read --node <url|id> --format json` (tolerant content extraction). */
  async fetchDocument(accountId: string, productSpaceId: string, urlOrToken: string): Promise<DingtalkFetchResult> {
    const result = await this.runCli(
      accountId,
      productSpaceId,
      ['doc', 'read', '--node', urlOrToken, '--format', 'json'],
    )
    if (!result.ok) throw new Error('CONNECT_FETCH_FAILED')
    return parseDingtalkFetchEnvelope(result.stdout)
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  private async runConnectFlow(
    session: DingtalkConnectSessionImpl,
    cliPath: string,
    accountId: string,
    productSpaceId: string,
    hooks: DingtalkConnectHooks,
  ): Promise<void> {
    const home = this.instanceHomeDir(accountId, productSpaceId)
    try {
      // HOME and XDG_CONFIG_HOME both point INTO the isolated home; the dirs
      // must exist before the CLI writes its config.
      mkdirSync(join(home, '.config'), { recursive: true, mode: 0o700 })
    } catch (error) {
      session.finish({
        outcome: 'failed',
        reason: 'spawn_failed',
        message: error instanceof Error ? error.message : String(error),
        durationMs: 0,
      })
      return
    }

    let child: ChildProcess
    try {
      child = spawn(cliPath, ['auth', 'login', '--device'], {
        env: instanceCliEnv(home),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      session.finish({
        outcome: 'failed',
        reason: 'spawn_failed',
        message: error instanceof Error ? error.message : String(error),
        durationMs: 0,
      })
      return
    }
    session.attachLoginChild(child)

    const startedAt = this.options.now?.() ?? Date.now()

    // 45-minute hard deadline: kill the CLI, report timeout.
    const deadline = setTimeout(() => {
      session.finish({
        outcome: 'failed',
        reason: 'timeout',
        durationMs: (this.options.now?.() ?? Date.now()) - startedAt,
      })
    }, DINGTALK_CONNECT_HARD_DEADLINE_MS)
    deadline.unref?.()
    session.onFinish(() => clearTimeout(deadline))

    child.on('error', (error) => {
      session.finish({
        outcome: 'failed',
        reason: 'spawn_failed',
        message: error.message,
        durationMs: (this.options.now?.() ?? Date.now()) - startedAt,
      })
    })

    // The raw stream is buffered: event delivery can lose the race against a
    // fast first poll, and the loop below re-extracts BOTH signals (URL and
    // admin-pending) from the buffer so each hook always fires exactly once
    // no matter which ordering wins.
    let verificationUrl: string | null = null
    let stdoutBuffer = ''
    const admitVerificationUrl = (found: string | null): void => {
      if (!found || verificationUrl) return
      verificationUrl = found
      try {
        hooks.onVerificationUrl?.(found)
      } catch {
        // A broken browser-open hook must not fail the connect itself.
      }
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      if (session.finished) return
      stdoutBuffer += String(chunk)
      admitVerificationUrl(extractDingtalkVerificationUrl(stdoutBuffer))
      admitAdminPending(session, stdoutBuffer, hooks)
    })

    child.on('close', (code) => {
      if (session.finished) return
      // The device-code window ended before authorization. When we were (or
      // still are) waiting on the admin's approval the outcome names THAT
      // stall — the card's wait line already told the user what happened —
      // otherwise it's a plain CLI failure.
      session.finish({
        outcome: 'failed',
        reason: session.adminPendingSeen ? 'admin_pending' : 'cli_error',
        message: `auth login --device exited ${code ?? 'unknown'}`,
        durationMs: (this.options.now?.() ?? Date.now()) - startedAt,
      })
    })

    // Poll authorization status until connected / cancelled / deadline.
    while (!session.finished) {
      // Ordering-proof signal pickup from the buffered stream.
      if (!verificationUrl) admitVerificationUrl(extractDingtalkVerificationUrl(stdoutBuffer))
      admitAdminPending(session, stdoutBuffer, hooks)
      const authorized = await this.pollAuthorizedSafe(session, accountId, productSpaceId)
      if (session.finished) break
      if (authorized) {
        session.finish({ outcome: 'connected', durationMs: (this.options.now?.() ?? Date.now()) - startedAt })
        break
      }
      await sleep(session, this.options.authPollIntervalMs ?? DINGTALK_AUTH_POLL_INTERVAL_MS)
    }
  }

  private async pollAuthorizedSafe(
    session: DingtalkConnectSessionImpl,
    accountId: string,
    productSpaceId: string,
  ): Promise<boolean> {
    try {
      const result = await this.runCliIn(
        this.instanceHomeDir(accountId, productSpaceId),
        ['auth', 'status', '--readonly', '--format', 'json'],
        session,
      )
      if (session.finished) return false
      if (!result.ok) return false
      return parseDingtalkAuthStatusAuthorized(result.stdout)
    } catch {
      return false
    }
  }

  /** One-shot CLI run against the scope's isolated home. */
  private async runCli(
    accountId: string,
    productSpaceId: string,
    args: string[],
  ): Promise<{ ok: boolean; stdout: string }> {
    const home = this.instanceHomeDir(accountId, productSpaceId)
    mkdirSync(join(home, '.config'), { recursive: true, mode: 0o700 })
    return this.runCliIn(home, args)
  }

  private runCliIn(
    home: string,
    args: string[],
    session?: DingtalkConnectSessionImpl,
  ): Promise<{ ok: boolean; stdout: string }> {
    const cliPath = this.resolveCliPath()
    return new Promise((resolve) => {
      let child: ChildProcess
      try {
        child = spawn(cliPath, args, { env: instanceCliEnv(home), stdio: ['ignore', 'pipe', 'pipe'] })
      } catch {
        resolve({ ok: false, stdout: '' })
        return
      }
      if (session) session.attachTransientChild(child)
      let stdout = ''
      const timer = setTimeout(() => child.kill('SIGKILL'), CLI_RUN_TIMEOUT_MS)
      timer.unref?.()
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += String(chunk)
        if (stdout.length > 8 * 1024 * 1024) child.kill('SIGKILL')
      })
      child.on('error', () => {
        clearTimeout(timer)
        resolve({ ok: false, stdout })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({ ok: code === 0, stdout })
      })
    })
  }
}

/**
 * The long-running connect session: exactly one terminal outcome, child kills
 * on every exit path (user cancel, deadline, app quit), idempotent cancel().
 */
class DingtalkConnectSessionImpl {
  /** The long-running `auth login --device` process — killed on every exit path. */
  private loginChild: ChildProcess | null = null
  /** The latest one-shot poll child (short-lived; killing it is best-effort). */
  private currentChild: ChildProcess | null = null
  private _finished = false
  private _adminPendingSeen = false
  private finishListeners: Array<() => void> = []
  private readonly cleanup: () => void
  readonly done: Promise<DingtalkConnectOutcome>

  constructor(cleanup: () => void) {
    this.cleanup = cleanup
    let settle: (outcome: DingtalkConnectOutcome) => void = () => {}
    this.done = new Promise<DingtalkConnectOutcome>((resolve) => {
      settle = resolve
    })
    this.settle = settle
  }

  private settle: (outcome: DingtalkConnectOutcome) => void

  get finished(): boolean {
    return this._finished
  }

  /** True once the「待管理员审批」state has been seen on the CLI stream. */
  get adminPendingSeen(): boolean {
    return this._adminPendingSeen
  }

  markAdminPending(hooks: DingtalkConnectHooks): void {
    const first = !this._adminPendingSeen
    this._adminPendingSeen = true
    if (first) {
      try {
        hooks.onAdminPending?.()
      } catch {
        // A broken hook must not fail the connect itself.
      }
    }
  }

  /** Register the connect-flow child (the one that MUST die with the session). */
  attachLoginChild(child: ChildProcess): void {
    this.loginChild = child
  }

  /** Register the current one-shot child (polls; replaced on every poll). */
  attachTransientChild(child: ChildProcess): void {
    this.currentChild = child
  }

  /** Register a finish listener; returns its unsubscribe handle. */
  onFinish(listener: () => void): () => void {
    if (this._finished) {
      listener()
      return () => {}
    }
    this.finishListeners.push(listener)
    return () => {
      this.finishListeners = this.finishListeners.filter(entry => entry !== listener)
    }
  }

  finish(outcome: DingtalkConnectOutcome): void {
    if (this._finished) return
    this._finished = true
    this.killChild()
    for (const listener of this.finishListeners) {
      try {
        listener()
      } catch {
        // Listeners are internal bookkeeping — never rethrow.
      }
    }
    this.finishListeners = []
    this.cleanup()
    this.settle(outcome)
  }

  cancel(): void {
    this.finish({ outcome: 'cancelled', reason: 'user_cancelled', durationMs: 0 })
  }

  private killChild(): void {
    // Both the long-running login process AND the latest one-shot die with
    // the session — the login reference is kept separately so the poll
    // children replacing each other can never orphan it.
    for (const child of [this.loginChild, this.currentChild]) {
      this.killOne(child)
    }
    this.loginChild = null
    this.currentChild = null
  }

  private killOne(child: ChildProcess | null): void {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    try {
      child.kill('SIGTERM')
      // A wedged CLI must not outlive the session — SIGKILL backstop.
      const backstop = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Already gone.
        }
      }, 3_000)
      backstop.unref?.()
    } catch {
      // Already gone.
    }
  }
}

/** The spawn environment: the ONLY special part is the isolated HOME pair. */
function instanceCliEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
  }
}

function sleep(session: DingtalkConnectSessionImpl, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false
    const settle = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsubscribe()
      resolve()
    }
    const timer = setTimeout(settle, ms)
    timer.unref?.()
    const unsubscribe = session.onFinish(settle)
  })
}

/**
 * Fire the admin-pending hook when the buffered stream first shows the
 * 「待管理员审批」state. Tolerant keyword scan (English + Chinese forms the
 * real CLI prints); the acceptance run pins the real envelope, the fake
 * doubles pin THIS parser.
 */
function admitAdminPending(
  session: DingtalkConnectSessionImpl,
  text: string,
  hooks: DingtalkConnectHooks,
): void {
  if (session.finished || session.adminPendingSeen) return
  if (extractDingtalkAdminPending(text)) session.markAdminPending(hooks)
}

const ADMIN_PENDING_PATTERN = new RegExp(
  [
    'pending[\\s_-]?(?:for[\\s_-]?)?admin[\\s_-]?approval',
    'admin[\\s_-]?approval[\\s_-]?pending',
    'awaiting[\\s_-]?admin',
    'waiting[\\s_-]?for[\\s_-]?admin',
    'access[\\s_-]?request[\\s_-]?pending',
    'pending[\\s_-]?admin[\\s_-]?confirmation',
    '待管理员(?:审批|确认)',
    '等待管理员(?:审批|确认)',
    '管理员审批中',
    '管理员确认后',
  ].join('|'),
  'i',
)

/**
 * Whether the CLI stream shows the「待管理员审批」state: a JSON line carrying
 * an explicit status/reason field that matches, or a keyword anywhere in the
 * human-readable stream.
 */
export function extractDingtalkAdminPending(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      const fields = [parsed, parsed['data']].filter(
        (value): value is Record<string, unknown> => !!value && typeof value === 'object',
      )
      for (const record of fields) {
        for (const field of ['status', 'state', 'reason', 'message', 'msg']) {
          const value = record[field]
          if (typeof value === 'string' && ADMIN_PENDING_PATTERN.test(value)) return true
        }
      }
    } catch {
      // Not JSON — fall through to the plain-text scan below.
    }
  }
  return ADMIN_PENDING_PATTERN.test(text)
}

/**
 * Lift the verification URL off `auth login --device` stdout. Tolerant: a
 * JSON line carrying a verification_url/verificationUrl/url field wins;
 * otherwise the first http(s) URL anywhere in the stream. Device-code flows
 * may also print a code separately — the URL alone opens the confirm page.
 */
export function extractDingtalkVerificationUrl(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      for (const field of ['verification_url', 'verificationUrl', 'verification-url', 'url', 'login_url', 'loginUrl']) {
        const value = parsed[field]
        if (typeof value === 'string' && /^https?:\/\//.test(value)) return value
      }
      const data = parsed['data']
      if (data && typeof data === 'object') {
        for (const field of ['verification_url', 'verificationUrl', 'url', 'login_url']) {
          const value = (data as Record<string, unknown>)[field]
          if (typeof value === 'string' && /^https?:\/\//.test(value)) return value
        }
      }
    } catch {
      // Not JSON — fall through to the plain-URL scan.
    }
  }
  const plain = text.match(/https?:\/\/[^\s"'<>]+/)
  return plain ? plain[0] : null
}

/**
 * Whether an `auth status --readonly --format json` envelope says authorized.
 * The documented readonly semantics: `authenticated` is the verdict; a
 * non-empty `reason` marks the result INCONCLUSIVE (repair/read trouble) and
 * must never flip the card green on its own. Unknown shapes answer FALSE —
 * an unknown envelope can never turn a card green by itself.
 */
export function parseDingtalkAuthStatusAuthorized(stdout: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim())
  } catch {
    const start = stdout.indexOf('{')
    const end = stdout.lastIndexOf('}')
    if (start === -1 || end <= start) return false
    try {
      parsed = JSON.parse(stdout.slice(start, end + 1))
    } catch {
      return false
    }
  }
  const authenticated = findFirstField(parsed, ['authenticated'], 0)
  if (typeof authenticated !== 'boolean') return false
  if (!authenticated) return false
  const reason = findFirstField(parsed, ['reason'], 0)
  if (typeof reason === 'string' && reason.trim()) return false
  return true
}

function findFirstField(value: unknown, fields: string[], depth: number): unknown {
  if (depth > 6 || !value || typeof value !== 'object') return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findFirstField(item, fields, depth + 1)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  const record = value as Record<string, unknown>
  for (const field of fields) {
    if (record[field] !== undefined) return record[field]
  }
  for (const nested of Object.values(record)) {
    const hit = findFirstField(nested, fields, depth + 1)
    if (hit !== undefined) return hit
  }
  return undefined
}

/** First JSON object found anywhere in the stream (CLI may print log lines first). */
function parseFirstJsonObject(stdout: string): Record<string, unknown> | null {
  const start = stdout.indexOf('{')
  if (start === -1) return null
  // Walk to the matching closing brace.
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < stdout.length; i++) {
    const ch = stdout[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(stdout.slice(start, i + 1)) as Record<string, unknown>
        } catch {
          return null
        }
      }
    }
  }
  return null
}

/**
 * Search envelope: hits ride `items`/`results`/`docs`/`data`; each hit's
 * title/url/snippet field names are resolved tolerantly (title|name|doc_name,
 * url|link|doc_url, summary|snippet|description|content). Empty/foreign
 * output degrades to zero hits — the model sees "nothing found" instead of
 * an error.
 */
export function parseDingtalkSearchEnvelope(stdout: string): DingtalkSearchHit[] {
  const first = (obj: Record<string, unknown>, fields: string[]): string | undefined => {
    for (const field of fields) {
      const value = obj[field]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
    return undefined
  }
  const collect = (obj: Record<string, unknown>): DingtalkSearchHit[] => {
    for (const field of ['items', 'results', 'docs', 'data', 'list']) {
      const value = obj[field]
      if (!Array.isArray(value)) continue
      return value.flatMap((item): DingtalkSearchHit[] => {
        if (!item || typeof item !== 'object') return []
        const record = item as Record<string, unknown>
        const title = first(record, ['title', 'name', 'doc_name'])
        if (!title) return []
        const url = first(record, ['url', 'link', 'doc_url', 'node_url'])
        const snippetRaw = first(record, ['snippet', 'summary', 'description', 'content'])
        return [{
          title,
          ...(url ? { url } : {}),
          ...(snippetRaw ? { snippet: snippetRaw.slice(0, 300) } : {}),
        }]
      }).slice(0, 20)
    }
    return []
  }
  const envelope = parseFirstJsonObject(stdout)
  if (envelope) {
    const direct = collect(envelope)
    if (direct.length > 0) return direct
    const data = envelope['data']
    if (data && typeof data === 'object' && !Array.isArray(data)) return collect(data as Record<string, unknown>)
    return []
  }
  return []
}

/**
 * Fetch envelope: content rides `content`/`markdown`/`text` (nested `data`
 * included; a JSONML tree degrades to its raw text). When the CLI prints
 * plain text without a JSON envelope, the whole stream IS the document.
 */
export function parseDingtalkFetchEnvelope(stdout: string): DingtalkFetchResult {
  const envelope = parseFirstJsonObject(stdout)
  const pickContent = (obj: Record<string, unknown>): string | undefined => {
    for (const field of ['content', 'markdown', 'text', 'body']) {
      const value = obj[field]
      if (typeof value === 'string' && value.trim()) return value
    }
    return undefined
  }
  if (envelope) {
    let markdown = pickContent(envelope)
    let title = typeof envelope['title'] === 'string' ? envelope['title'] : undefined
    let url = typeof envelope['url'] === 'string' ? envelope['url'] : undefined
    const data = envelope['data']
    if ((!markdown || !title) && data && typeof data === 'object' && !Array.isArray(data)) {
      const dataRecord = data as Record<string, unknown>
      markdown = markdown ?? pickContent(dataRecord)
      title = title ?? (typeof dataRecord['title'] === 'string' ? dataRecord['title'] : undefined)
      url = url ?? (typeof dataRecord['url'] === 'string' ? dataRecord['url'] : undefined)
    }
    if (markdown) return { ...(title ? { title } : {}), ...(url ? { url } : {}), markdown }
  }
  const trimmed = stdout.trim()
  return trimmed ? { markdown: trimmed } : { markdown: '' }
}

/** Test/teardown helper: the dingtalk-home root the driver partitions (tests only). */
export function dingtalkHomeRootForTests(): string {
  return DINGTALK_HOME_ROOT
}
