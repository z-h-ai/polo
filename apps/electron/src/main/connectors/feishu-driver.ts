/**
 * POO-486 U2 — the Feishu connector driver (Electron main only).
 *
 * Everything Feishu rides the BUNDLED lark-cli binary (resources/bin/<platformKey>/lark-cli,
 * downloaded by scripts/build/common.ts downloadLarkCli). The CLI is spawned with an
 * INSTANCE-ISOLATED environment: HOME and XDG_CONFIG_HOME point into
 * `~/.polo-ai/connectors/feishu-home/<instanceKey>/`, so a Polo connection can never
 * read or overwrite a user-installed CLI's login (and two spaces never share tokens).
 *
 * Connect flow (spec §5.1/§5.2):
 *   1. `config init --new` runs in the background; the verification URL is lifted
 *      off its stdout and handed to the caller (the system browser opens it).
 *   2. `auth status --json` is polled every 2.5s until it reports authorized —
 *      the browser window closing does NOT affect the polling.
 *   3. Outcomes are enumerated: 'connected' | 'cancelled' (user) | 'failed'
 *      (cli_exit / cli_error / spawn_failed / timeout). Cancellation and the
 *      45-minute hard deadline both end with the CLI child killed and the
 *      instance back to「未连接」— the handler owns the row/push updates and
 *      the diag analytics (start/finish/duration).
 *
 * The CLI subprocess is the ONLY state carrier: there is no daemon to leak.
 * Every entry point kills its child on exit, and disconnect removes the whole
 * instance config directory (scorched earth — tokens live only there).
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_DIR } from '@polo-ai/shared/config/paths'
import { connectorInstanceKey } from '@polo-ai/shared/connectors'

/** One-shot CLI invocations (auth status / docs search / fetch) get this long. */
const CLI_RUN_TIMEOUT_MS = 60_000
/** Spec §5.2: poll authorization status every 2–3 seconds. */
export const AUTH_POLL_INTERVAL_MS = 2_500
/** Spec §5.1: the authorization session dies 45 minutes after it started. */
export const CONNECT_HARD_DEADLINE_MS = 45 * 60 * 1_000

/** Every way a connect attempt can end without 'connected'. */
export type FeishuConnectFailureReason =
  | 'user_cancelled'
  | 'timeout'
  | 'cli_exit'
  | 'cli_error'
  | 'spawn_failed'

export type FeishuConnectOutcome =
  | { outcome: 'connected'; durationMs: number }
  | { outcome: 'cancelled'; reason: Extract<FeishuConnectFailureReason, 'user_cancelled'>; durationMs: number }
  | { outcome: 'failed'; reason: Exclude<FeishuConnectFailureReason, 'user_cancelled'>; message?: string; durationMs: number }

export interface FeishuConnectHooks {
  /** Fired once, when `config init --new` surfaces the authorization URL. */
  onVerificationUrl?: (url: string) => void
}

export interface FeishuConnectSession {
  /** Settles exactly once, with the terminal outcome. */
  done: Promise<FeishuConnectOutcome>
  /** Idempotent; resolves the done promise with 'cancelled'. */
  cancel(): void
}

export interface FeishuSearchHit {
  title: string
  url?: string
  snippet?: string
}

export interface FeishuSearchResult {
  hits: FeishuSearchHit[]
}

export interface FeishuFetchResult {
  title?: string
  url?: string
  markdown: string
}

export interface FeishuDriverOptions {
  /**
   * Directory that contains `resources/bin/<platformKey>/lark-cli`. Defaults to
   * the main-process resources base (POLO_AI_RESOURCES_BASE, set at boot);
   * tests inject a temp dir and a fake CLI through `cliPathOverride`.
   */
  resourcesBase?: string
  /** Absolute CLI path override (tests point this at fake shell scripts). */
  cliPathOverride?: string
  /** Poll cadence override for tests (production: AUTH_POLL_INTERVAL_MS). */
  authPollIntervalMs?: number
  now?: () => number
}

const PLATFORM_KEY = `${process.platform}-${process.arch}`

/**
 * POO-486 E2E seam — `POLO_TEST_LARK_CLI` points the driver at a FAKE
 * lark-cli executable (the poo486-connectors journey harness sets it before
 * boot; zero real network, zero real authorization). GUARD (打包产物强制随包):
 * the injection is honored ONLY outside a packaged build — main/index.ts sets
 * `POLO_AI_IS_PACKAGED` from `app.isPackaged` at boot ('1'/'0', older builds
 * 'true'/'false'), and a packaged app never honors a planted CLI path, so a
 * tampered env var can never swap the bundled binary (the bundled CLI is the
 * only thing production runs). Dev, unit and E2E runs (flag unset or falsy)
 * honor the injection.
 */
export function testInjectedLarkCliPath(): string | null {
  const injected = process.env.POLO_TEST_LARK_CLI?.trim()
  if (!injected) return null
  const packaged = process.env.POLO_AI_IS_PACKAGED
  if (packaged === '1' || packaged === 'true') return null
  return injected
}

/** `~/.polo-ai/connectors/feishu-home/<fs-safe instanceKey>/`. */
const FEISHU_HOME_ROOT = join(CONFIG_DIR, 'connectors', 'feishu-home')

/**
 * Instance keys contain '::' (accountId::productSpaceId::feishu) — same
 * filesystem-safety discipline as the connector store filenames: the
 * URI-encoded key when it fits, a hash otherwise. Both are injective, so two
 * instances can never collide into one config dir.
 */
export function feishuHomeDirName(instanceKey: string): string {
  const encoded = encodeURIComponent(instanceKey)
  if (encoded.length <= 200 && !encoded.includes('/')) return encoded
  return `h-${Buffer.from(instanceKey, 'utf-8').toString('base64url').slice(0, 43)}`
}

export class FeishuConnectorDriver {
  private readonly options: FeishuDriverOptions
  /** 发起白名单 (spec §5.1): at most ONE live connect session per instance. */
  private readonly activeSessions = new Map<string, FeishuConnectSessionImpl>()

  constructor(options: FeishuConnectorDriver['options'] = {}) {
    this.options = options
  }

  /**
   * Absolute path of the CLI every spawn runs. Resolution order:
   * 1. `options.cliPathOverride` — explicit constructor injection (unit tests).
   * 2. `POLO_TEST_LARK_CLI` — E2E/journey injection, GUARDED (see
   *    testInjectedLarkCliPath: non-packaged runs only; a packaged build
   *    ALWAYS runs the bundled binary).
   * 3. the bundled `resources/bin/<platformKey>/lark-cli`.
   */
  resolveCliPath(): string {
    if (this.options.cliPathOverride) return this.options.cliPathOverride
    const testInjected = testInjectedLarkCliPath()
    if (testInjected) return testInjected
    const resourcesBase = this.options.resourcesBase
      ?? process.env.POLO_AI_RESOURCES_BASE
      ?? join(process.cwd(), 'apps', 'electron')
    return join(resourcesBase, 'resources', 'bin', PLATFORM_KEY, process.platform === 'win32' ? 'lark-cli.exe' : 'lark-cli')
  }

  /** The instance-isolated HOME/XDG_CONFIG_HOME directory for one scope. */
  instanceHomeDir(accountId: string, productSpaceId: string): string {
    const key = connectorInstanceKey(accountId, productSpaceId, 'feishu')
    return join(FEISHU_HOME_ROOT, feishuHomeDirName(key))
  }

  /**
   * Start ONE device-code connect session for the scope. Throws
   * CONNECT_SESSION_EXISTS when a session is already live (发起白名单).
   */
  startConnect(
    accountId: string,
    productSpaceId: string,
    hooks: FeishuConnectHooks = {},
  ): FeishuConnectSession {
    const key = connectorInstanceKey(accountId, productSpaceId, 'feishu')
    const existing = this.activeSessions.get(key)
    if (existing) throw new Error('CONNECT_SESSION_EXISTS')

    const cliPath = this.resolveCliPath()
    if (!existsSync(cliPath)) {
      throw new Error('CONNECT_CLI_MISSING')
    }

    const session = new FeishuConnectSessionImpl(() => this.activeSessions.delete(key))
    this.activeSessions.set(key, session)
    void this.runConnectFlow(session, cliPath, accountId, productSpaceId, hooks)
    return session
  }

  /** True while a device-code session is live for the scope. */
  hasActiveSession(accountId: string, productSpaceId: string): boolean {
    const key = connectorInstanceKey(accountId, productSpaceId, 'feishu')
    return this.activeSessions.has(key)
  }

  /** Cancel any live session for the scope (no-op when none). */
  cancelActiveSession(accountId: string, productSpaceId: string): void {
    const key = connectorInstanceKey(accountId, productSpaceId, 'feishu')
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

  /** `auth status --json` against the instance's own config directory. */
  async isAuthorized(accountId: string, productSpaceId: string): Promise<boolean> {
    const result = await this.runCli(accountId, productSpaceId, ['auth', 'status', '--json'])
    if (!result.ok) return false
    return parseAuthStatusAuthorized(result.stdout)
  }

  /**
   * `docs +search --query <q> --as user` — `--as user` is ALWAYS explicit and
   * the query rides the `--query` FLAG: the real CLI rejects a bare positional
   * (exit 5, "positional not supported"), so the query is never a free token.
   */
  async search(accountId: string, productSpaceId: string, query: string): Promise<FeishuSearchResult> {
    const result = await this.runCli(accountId, productSpaceId, ['docs', '+search', '--query', query, '--as', 'user'])
    // 成败按信封的 `ok` 字段判 (falls back to the exit code): the real CLI
    // answers `{"ok":false,...}` on a refused search even with exit 0.
    if (!result.ok || !isFeishuEnvelopeOk(result.stdout)) throw new Error('CONNECT_FETCH_FAILED')
    return { hits: parseSearchEnvelope(result.stdout) }
  }

  /** `docs +fetch --doc <url|token> --doc-format markdown --as user`. */
  async fetchDocument(accountId: string, productSpaceId: string, urlOrToken: string): Promise<FeishuFetchResult> {
    const result = await this.runCli(
      accountId,
      productSpaceId,
      ['docs', '+fetch', '--doc', urlOrToken, '--doc-format', 'markdown', '--as', 'user'],
    )
    if (!result.ok || !isFeishuEnvelopeOk(result.stdout)) throw new Error('CONNECT_FETCH_FAILED')
    return parseFetchEnvelope(result.stdout)
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  private async runConnectFlow(
    session: FeishuConnectSessionImpl,
    cliPath: string,
    accountId: string,
    productSpaceId: string,
    hooks: FeishuConnectHooks,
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
      child = spawn(cliPath, ['config', 'init', '--new'], {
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
    session.attachInitChild(child)

    const startedAt = this.options.now?.() ?? Date.now()

    // 45-minute hard deadline (spec §5.1): kill the CLI, report timeout.
    const deadline = setTimeout(() => {
      session.finish({
        outcome: 'failed',
        reason: 'timeout',
        durationMs: (this.options.now?.() ?? Date.now()) - startedAt,
      })
    }, CONNECT_HARD_DEADLINE_MS)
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

    // verification_url comes off stdout (tolerant parser — the acceptance run
    // pins the real envelope; the fake-double tests pin this parser). The raw
    // stream is ALSO buffered: event delivery can lose the race against a
    // fast first poll, and the loop below re-extracts from the buffer so the
    // hook always fires exactly once no matter which ordering wins.
    let verificationUrl: string | null = null
    let stdoutBuffer = ''
    const admitVerificationUrl = (found: string | null): void => {
      if (!found || verificationUrl) return
      // 授权 URL 白名单: only the official domains ever reach the system
      // browser. A rejected URL does NOT consume the slot — a later
      // whitelisted one (e.g. from the JSON line after a chatty log) still
      // opens the flow.
      if (!isAllowedFeishuAuthUrl(found)) return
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
      admitVerificationUrl(extractVerificationUrl(stdoutBuffer))
    })

    child.on('close', (code) => {
      if (session.finished) return
      // config init exiting before authorization just means the device-code
      // window ended (expired/denied); the outcome wording stays 'cli_exit'.
      session.finish({
        outcome: 'failed',
        reason: 'cli_exit',
        message: `config init exited ${code ?? 'unknown'}`,
        durationMs: (this.options.now?.() ?? Date.now()) - startedAt,
      })
    })

    // Poll authorization status until connected / cancelled / deadline.
    while (!session.finished) {
      // Ordering-proof URL pickup: if the poll result landed before the
      // stdout 'data' event, the buffered stream still yields the URL.
      if (!verificationUrl) admitVerificationUrl(extractVerificationUrl(stdoutBuffer))
      const authorized = await this.pollAuthorizedSafe(session, accountId, productSpaceId, home)
      if (session.finished) break
      if (authorized) {
        session.finish({ outcome: 'connected', durationMs: (this.options.now?.() ?? Date.now()) - startedAt })
        break
      }
      await sleep(session, this.options.authPollIntervalMs ?? AUTH_POLL_INTERVAL_MS)
    }
  }

  private async pollAuthorizedSafe(
    session: FeishuConnectSessionImpl,
    accountId: string,
    productSpaceId: string,
    home: string,
  ): Promise<boolean> {
    try {
      const result = await this.runCliIn(home, ['auth', 'status', '--json'], session)
      if (session.finished) return false
      if (!result.ok) return false
      return parseAuthStatusAuthorized(result.stdout)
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
    session?: FeishuConnectSessionImpl,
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
class FeishuConnectSessionImpl {
  /** The long-running `config init --new` process — killed on every exit path. */
  private initChild: ChildProcess | null = null
  /** The latest one-shot poll child (short-lived; killing it is best-effort). */
  private currentChild: ChildProcess | null = null
  private _finished = false
  private finishListeners: Array<() => void> = []
  private readonly cleanup: () => void
  readonly done: Promise<FeishuConnectOutcome>

  constructor(cleanup: () => void) {
    this.cleanup = cleanup
    let settle: (outcome: FeishuConnectOutcome) => void = () => {}
    this.done = new Promise<FeishuConnectOutcome>((resolve) => {
      settle = resolve
    })
    this.settle = settle
  }

  private settle: (outcome: FeishuConnectOutcome) => void

  get finished(): boolean {
    return this._finished
  }

  /** Register the connect-flow child (the one that MUST die with the session). */
  attachInitChild(child: ChildProcess): void {
    this.initChild = child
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

  finish(outcome: FeishuConnectOutcome): void {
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
    // Both the long-running init process AND the latest one-shot die with the
    // session — the init reference is kept separately so the poll children
    // replacing each other can never orphan it.
    for (const child of [this.initChild, this.currentChild]) {
      this.killOne(child)
    }
    this.initChild = null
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

function sleep(session: FeishuConnectSessionImpl, ms: number): Promise<void> {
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
 * 授权 URL 白名单: the system browser may ONLY ever open the official
 * authorization domains (feishu.cn / larksuite, https only). A tolerant
 * stdout scan can in principle lift any URL — this gate keeps a planted or
 * chatty-CLI URL from driving the user's browser.
 */
const FEISHU_AUTH_URL_DOMAINS = ['feishu.cn', 'larksuite.com', 'larksuite.cn']

export function isAllowedFeishuAuthUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return FEISHU_AUTH_URL_DOMAINS.some(domain => host === domain || host.endsWith(`.${domain}`))
  } catch {
    return false
  }
}

/**
 * Lift the verification URL off `config init --new` stdout. Tolerant: a JSON
 * line carrying a verification_url/verificationUrl/url field wins; otherwise
 * the first http(s) URL anywhere in the stream.
 */
export function extractVerificationUrl(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      for (const field of ['verification_url', 'verificationUrl', 'verification-url', 'url']) {
        const value = parsed[field]
        if (typeof value === 'string' && /^https?:\/\//.test(value)) return value
      }
      const data = parsed['data']
      if (data && typeof data === 'object') {
        for (const field of ['verification_url', 'verificationUrl', 'url']) {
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
 * Whether an `auth status --json` envelope says authorized. The real CLI
 * envelope gets pinned during acceptance; this parser accepts the obvious
 * boolean fields first (authorized/logged_in/loggedIn/authenticated — deep
 * search), then an explicit status string, and otherwise answers FALSE so an
 * unknown shape can never flip the card green on its own.
 */
export function parseAuthStatusAuthorized(stdout: string): boolean {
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
  const deep = findFirstField(parsed, ['authorized', 'logged_in', 'loggedIn', 'authenticated'], 0)
  if (typeof deep === 'boolean') return deep
  const status = findFirstField(parsed, ['status', 'state'], 0)
  if (typeof status === 'string') {
    return ['authorized', 'authenticated', 'logged_in', 'connected'].includes(status)
  }
  return false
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

/**
 * Whether the CLI's answer envelope agrees the call succeeded. The real CLI
 * prints `{"ok":true,...}` (or omits ok entirely on success forms like a
 * plain markdown fetch): an EXPLICIT `ok:false` means the call failed even
 * when the process exited 0 — that verdict must never be flattened into
 * "zero hits". Garbage / envelope-less output (plain markdown) counts as
 * success here; the exit code owns that verdict.
 */
export function isFeishuEnvelopeOk(stdout: string): boolean {
  const envelope = parseFirstJsonObject(stdout)
  if (!envelope) return true
  const ok = envelope['ok']
  if (ok === false) return false
  if (typeof ok !== 'boolean') {
    const data = envelope['data']
    if (data && typeof data === 'object' && !Array.isArray(data) && (data as Record<string, unknown>)['ok'] === false) {
      return false
    }
  }
  return true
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
 * Search envelope: hits ride `items`/`results`/`data`; each hit's title/url/
 * snippet field names are resolved tolerantly (name|title, link|url,
 * summary|snippet|description). Empty/foreign output degrades to zero hits —
 * the model sees "nothing found" instead of an error.
 */
export function parseSearchEnvelope(stdout: string): FeishuSearchHit[] {
  const first = (obj: Record<string, unknown>, fields: string[]): string | undefined => {
    for (const field of fields) {
      const value = obj[field]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
    return undefined
  }
  const collect = (obj: Record<string, unknown>): FeishuSearchHit[] => {
    for (const field of ['items', 'results', 'docs', 'data']) {
      const value = obj[field]
      if (!Array.isArray(value)) continue
      return value.flatMap((item): FeishuSearchHit[] => {
        if (!item || typeof item !== 'object') return []
        const record = item as Record<string, unknown>
        const title = first(record, ['title', 'name', 'doc_name'])
        if (!title) return []
        const url = first(record, ['url', 'link', 'doc_url'])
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
 * included). When the CLI prints plain markdown without a JSON envelope, the
 * whole stream IS the document.
 */
export function parseFetchEnvelope(stdout: string): FeishuFetchResult {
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

/** Test/teardown helper: the feishu-home root the driver partitions (tests only). */
export function feishuHomeRootForTests(): string {
  return FEISHU_HOME_ROOT
}
